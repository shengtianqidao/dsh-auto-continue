/**
 * dsh-auto-continue — Host half.
 *
 * When a model request fails with a rate-limit failure (HTTP 429 / `RATE_LIMIT`),
 * this plugin waits a configured delay (default five minutes) and returns
 * `{ kind: "retry" }` from the `agent/request-error` waterfall, so the agent
 * loop re-runs the current step without any user input.
 *
 * The shipped `@deepseek-ai/dsh-llm-retry` plugin handles the quick retries
 * (exponential backoff, ~seconds). It declines with `next()` once its policy is
 * exhausted, which is when this listener takes over for the long cooldown.
 * Failures that are not rate limits fall through to `next()` so the default
 * failure behavior is unchanged.
 *
 * The retry counter counts **consecutive** cooldown retries without model
 * output: any durable `assistant/message`, `tool/result`, or clean `turn/end`
 * resets it, so a session that keeps making progress never exhausts the cap.
 *
 * The plugin also owns a small loopback-only HTTP surface
 * (`/api/auto-continue/*`) that the Web half polls for the waiting banner
 * (status, cancel, retry-now) and that the settings page uses to read and edit
 * this row's config through the config editor.
 *
 * This plugin intentionally declares no runtime dependencies: the row's
 * `config` is read with the defaults below instead of a Loader-validated
 * schema, so the bundle installs without package resolution.
 */

/** Terminal failure codes that must never trigger an automatic retry. */
const TERMINAL_CODES = Object.freeze(["QUOTA", "AUTH", "INVALID_REQUEST", "CONTEXT_WINDOW_EXCEEDED"]);

/**
 * Provider wording that identifies an exhausted account quota rather than a
 * transient rate limit. Aligned with the harness's own `isQuotaExceededError`
 * wording (which misses "token plan entitlement exhausted") plus entitlement
 * and Chinese phrases seen on OpenAI-compatible gateways. A quota match always
 * wins over every other signal: the auto-continue must stop, never wait out a
 * billing condition.
 */
const QUOTA_TEXT_RE = /(?:insufficient[\s_-]*(?:quota|balance|credits?|funds?)|(?:quota|usage[\s_-]*limit|entitlement)[\s_-]*(?:exceed(?:ed|s)?|exhaust(?:ed|s)?|reach(?:ed)?|deplet(?:ed)?)|exceed(?:ed|s)?[\s_-]*(?:(?:your|the|current)[\s_-]*)*quota|(?:balance|credits?|entitlement)[\s_-]*(?:exhausted|depleted)|out[\s_-]*of[\s_-]*(?:credits?|budget|tokens?)|额度|配额|余额|余量|用尽|耗尽|欠费)/i;

/**
 * Provider wording that identifies a transient request-rate limit: the tpm/rpm
 * wording gateways use ("inference exceeds tpm/rpm limit") plus the classic
 * rate-limit phrases.
 */
const RATE_TEXT_RE = /(?:rate[\s_-]?limit|too[\s_-]+many[\s_-]+requests|tpm|rpm|throttl|RateLimitExceeded|限流|速率限制|频率限制)/i;

/** Defaults applied to any field the profile patch leaves unset. */
export const CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  delaySeconds: 300,
  maxAttempts: 10,
  // OpenAI-compatible gateways classify failures purely from the error message and
  // set no `status`; a message such as "inference exceeds tpm/rpm limit" would
  // otherwise never be recognized as a rate limit.
  messagePattern: "rate.?limit|too many requests|tpm|rpms?",
});

/** POST body cap for the mutating routes. */
const BODY_LIMIT = 64 * 1024;
/** Session ids look like `session-<uuid>`; keep the route surface simple. */
const SESSION_ID_RE = /^[\w:-]{1,128}$/;
/** Upper bounds the settings page and the config route both enforce. */
const DELAY_BOUNDS = { min: 10, max: 3600 };
const ATTEMPTS_BOUNDS = { min: 0, max: 100 };

/**
 * Merge the row's config with the documented defaults.
 * @param {Record<string, unknown>} config - raw `config` from the patch row.
 * @returns the effective configuration.
 */
function effectiveConfig(config) {
  const merged = { ...CONFIG_DEFAULTS, ...(config ?? {}) };
  const clampInt = (value, bounds, fallback) => (
    Number.isFinite(value) && value >= bounds.min && value <= bounds.max
      ? Math.trunc(value)
      : fallback
  );
  return {
    enabled: merged.enabled !== false,
    delaySeconds: clampInt(merged.delaySeconds, DELAY_BOUNDS, CONFIG_DEFAULTS.delaySeconds),
    maxAttempts: clampInt(merged.maxAttempts, ATTEMPTS_BOUNDS, undefined)
      ?? clampInt(merged.maxContinuesPerTurn, ATTEMPTS_BOUNDS, CONFIG_DEFAULTS.maxAttempts),
    messagePattern: typeof merged.messagePattern === "string" ? merged.messagePattern : "",
  };
}

/**
 * Pull the provider's own `message` field out of a JSON error envelope.
 * Some OpenAI-compatible gateways wrap transient pool throttling
 * ("resource pool tpm exhausted") in the same `quota_exceeded_error` envelope
 * they use for a genuinely exhausted plan, so the type tag is not trustworthy:
 * the inner message wording is.
 * @param {string} text - failure message, possibly a JSON envelope.
 * @returns the inner message text, or "" when there is none.
 */
function innerMessage(text) {
  const match = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(String(text ?? ""));
  return match === null ? "" : match[1].replace(/\\(.)/g, "$1");
}

/**
 * Decide whether one failure is a transient rate limit worth waiting out.
 * Classification precedence (each level only runs when the previous one is
 * inconclusive):
 * 1. terminal codes (QUOTA/AUTH/…) — never retried;
 * 2. the inner provider `message`: rate wording (tpm/rpm/rate limit) wins over
 *    quota wording (entitlement/plan exhausted), because gateways reuse the
 *    quota envelope for pool throttling;
 * 3. the full failure text: same wording test;
 * 4. `RATE_LIMIT` code, then the user's `messagePattern`;
 * 5. bare HTTP 429 as the last resort.
 * @param {LlmFailure} failure - serialized failure from the agent loop.
 * @param {string} messagePattern - extra regex source for rate-limit matching.
 * @returns whether this failure should trigger the cooldown retry.
 */
function isRateLimit(failure, messagePattern) {
  const code = typeof failure?.code === "string" ? failure.code : "";
  const status = Number.isInteger(failure?.status) ? failure.status : undefined;
  const text = String(failure?.message ?? "");
  if (TERMINAL_CODES.includes(code)) return false;
  const inner = innerMessage(text);
  if (RATE_TEXT_RE.test(inner)) return true;
  if (QUOTA_TEXT_RE.test(inner)) return false;
  if (RATE_TEXT_RE.test(text)) return true;
  if (QUOTA_TEXT_RE.test(text)) return false;
  if (code === "RATE_LIMIT") return true;
  if (messagePattern) {
    try {
      if (new RegExp(messagePattern, "i").test(text)) return true;
    } catch { /* invalid user pattern ignored */ }
  }
  return status === 429;
}

/** Write one JSON response. */
function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

/** Reject cross-site callers: official /api routes sit behind a trust fence. */
function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = String(hostname).split(".");
  return parts.length === 4 && parts[0] === "127"
    && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}
function headerOf(headers, name) {
  if (!headers) return undefined;
  const v = headers[name] !== undefined ? headers[name] : headers[name.toLowerCase()];
  if (typeof v === "string") return v;
  if (Array.isArray(v) && typeof v[0] === "string") return v[0];
  return undefined;
}
/**
 * 0 = allow, 403 = reject. Same policy the other plugin routes use: only
 * loopback Host plus a same-origin Origin when one is present.
 * @param {object} req - incoming request.
 * @returns 0 when the caller is allowed.
 */
function requestRejection(req) {
  const headers = (req && req.headers) || {};
  let hostUrl;
  try { hostUrl = new URL(`http://${headerOf(headers, "host") ?? ""}`); } catch { hostUrl = undefined; }
  if (hostUrl === undefined || !isLoopbackHostname(hostUrl.hostname)) return 403;
  if (headerOf(headers, "sec-fetch-site") === "cross-site") return 403;
  const origin = headerOf(headers, "origin");
  if (origin === undefined) return 0;
  try { return new URL(origin).host === hostUrl.host ? 0 : 403; } catch { return 403; }
}

/** Read a capped JSON body; resolves to the parsed object or undefined. */
async function readJsonBody(req) {
  let raw = "";
  try {
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > BODY_LIMIT) return undefined;
    }
  } catch {
    return undefined;
  }
  try { return JSON.parse(raw); } catch { return undefined; }
}

/**
 * Register the auto-continue listener, its web surface, and their cleanup.
 * @param {import("@deepseek-ai/cordis").Context} ctx - plugin fiber context.
 * @param {Record<string, unknown>} [config] - raw config from the patch row.
 * @returns cleanup that cancels every pending wait and removes listeners.
 */
export function apply(ctx, config = {}) {
  const cfg = effectiveConfig(config);
  /** Consecutive cooldown retries without model output, per agent. */
  const counters = new Map();
  /** Per-agent plugin-owned abort controllers, used for disposal. */
  const aborters = new Map();
  /** Per-session active waits: the Web banner polls these. */
  const waits = new Map();
  /** Per-session last pause decision: surfaced in /status so the banner can say why it stopped. */
  const lastDecisions = new Map();
  /** How long a recorded decision stays visible in the banner. */
  const LAST_DECISION_TTL_MS = 30 * 60 * 1000;

  /**
   * Remember one decline so the banner can explain the pause instead of
   * looking like the plugin did nothing.
   * @param {string} sessionId - agent (session) identity.
   * @param {"quota"|"declined"|"capped"} kind - why the plugin did not retry.
   * @param {string} message - the failure message, shown trimmed.
   */
  function recordDecision(sessionId, kind, message) {
    if (!sessionId) return;
    lastDecisions.set(sessionId, { kind, message: String(message ?? "").slice(0, 240), at: Date.now() });
    if (lastDecisions.size > 32) {
      for (const key of [...lastDecisions.keys()].slice(0, lastDecisions.size - 32)) lastDecisions.delete(key);
    }
  }

  /** Read one session's decision while it is still fresh enough to show. */
  function decisionFor(sessionId) {
    const entry = lastDecisions.get(sessionId);
    if (entry === undefined) return undefined;
    if (Date.now() - entry.at > LAST_DECISION_TTL_MS) {
      lastDecisions.delete(sessionId);
      return undefined;
    }
    return { kind: entry.kind, message: entry.message, at: entry.at };
  }

  /**
   * Record one decision in the Host log.
   * @param {"info"|"warn"} level - severity.
   * @param {string} message - human-readable decision text.
   */
  function log(level, message) {
    const safeLevel = level === "warn" ? "warn" : "info";
    try { ctx.logger?.[safeLevel]?.(`[auto-continue] ${message}`); } catch { /* logging must never break the loop */ }
  }

  /**
   * Start one cooldown wait for a session.
   * @param {string} sessionId - agent (session) identity.
   * @param {object} input - reason, delay and counter metadata.
   * @returns the wait entry, settled by timeout, retry-now, or cancel.
   */
  function startWait(sessionId, input) {
    rejectWait(sessionId);
    const entry = {
      sessionId,
      kind: "rate-limit",
      reason: input.reason,
      delayMs: input.delayMs,
      delaySeconds: Math.round(input.delayMs / 1000),
      retryAt: Date.now() + input.delayMs,
      count: input.count,
      max: input.max,
    };
    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    entry.timer = setTimeout(() => settleWait(sessionId, "timeout"), input.delayMs);
    waits.set(sessionId, entry);
    return entry;
  }

  /**
   * Resolve one wait (timeout or retry-now).
   * @param {string} sessionId - agent (session) identity.
   * @returns the settled entry, or undefined when none was active.
   */
  function settleWait(sessionId) {
    const entry = waits.get(sessionId);
    if (entry === undefined) return undefined;
    clearTimeout(entry.timer);
    waits.delete(sessionId);
    entry.resolve();
    return entry;
  }

  /**
   * Reject one wait (cancel or abort).
   * @param {string} sessionId - agent (session) identity.
   * @returns the settled entry, or undefined when none was active.
   */
  function rejectWait(sessionId) {
    const entry = waits.get(sessionId);
    if (entry === undefined) return undefined;
    clearTimeout(entry.timer);
    waits.delete(sessionId);
    entry.reject(new Error("auto-continue wait cancelled"));
    return entry;
  }

  /** Drop every resource held for one agent. */
  function forget(agentId) {
    rejectWait(agentId);
    aborters.get(agentId)?.abort();
    aborters.delete(agentId);
    counters.delete(agentId);
  }

  /**
   * Await one wait entry, racing against loop and disposal abort signals.
   * @param {object} entry - wait entry from `startWait`.
   * @param {AbortSignal} [signal] - agent-loop signal.
   * @param {AbortSignal} [pluginSignal] - plugin-owned disposal signal.
   */
  function waitFor(entry, signal, pluginSignal) {
    const onAbort = () => rejectWait(entry.sessionId);
    const detach = [
      signal?.addEventListener ? [signal, onAbort] : undefined,
      pluginSignal?.addEventListener ? [pluginSignal, onAbort] : undefined,
    ];
    for (const item of detach) if (item) item[0].addEventListener("abort", item[1], { once: true });
    return entry.promise.finally(() => {
      for (const item of detach) if (item) item[0].removeEventListener("abort", item[1]);
    });
  }

  const offRequestError = ctx.on("agent/request-error", async (payload, next) => {
    const { agent, turn, failure, signal } = payload ?? {};
    const agentId = String(agent?.id ?? "");
    if (!cfg.enabled) return next();
    if (!isRateLimit(failure, cfg.messagePattern)) {
      const quota = QUOTA_TEXT_RE.test(innerMessage(String(failure?.message ?? "")));
      log(
        quota ? "warn" : "info",
        `${quota ? "quota-exhausted failure — auto-continue paused" : "declining non-rate-limit failure"} (code=${failure?.code ?? "?"}, status=${failure?.status ?? "?"}): ${String(failure?.message ?? "").slice(0, 160)}`,
      );
      recordDecision(agentId, quota ? "quota" : "declined", failure?.message);
      // The waterfall dispatches newest-first, so this listener runs before
      // dsh-llm-retry: a quota failure must end the turn here, not fall
      // through to llm-retry's own RATE_LIMIT retries.
      if (quota) return { kind: "fail" };
      return next();
    }

    const turnNo = Number.isFinite(turn) ? turn : -1;
    const count = (counters.get(agentId) ?? 0) + 1;
    if (cfg.maxAttempts > 0 && count > cfg.maxAttempts) {
      log("warn", `turn ${turnNo}: attempt cap (${cfg.maxAttempts}) reached without model output, declining`);
      recordDecision(agentId, "capped", `attempt cap (${cfg.maxAttempts}) reached without model output`);
      return next();
    }
    counters.set(agentId, count);

    let aborter = aborters.get(agentId);
    if (aborter === undefined) {
      aborter = new AbortController();
      aborters.set(agentId, aborter);
    }

    const entry = startWait(agentId, {
      reason: String(failure?.message ?? ""),
      delayMs: cfg.delaySeconds * 1000,
      count,
      max: cfg.maxAttempts,
    });
    log("info", `turn ${turnNo}: rate-limit failure (code=${failure?.code ?? "?"}, status=${failure?.status ?? "?"}), attempt ${count}/${cfg.maxAttempts} without output, waiting ${cfg.delaySeconds}s: ${String(failure?.message ?? "").slice(0, 200)}`);
    try {
      await waitFor(entry, signal, aborter.signal);
      log("info", `turn ${turnNo}: cooldown finished, retrying the step`);
      return { kind: "retry" };
    } catch {
      // Cancel must actually stop the turn. `next()` would hand control to
      // dsh-llm-retry (registered earlier, so dispatched after this listener),
      // which would burn its own retry budget and keep the turn churning.
      log("info", `turn ${turnNo}: wait cancelled, ending the turn`);
      return { kind: "fail" };
    }
  });

  // Any model output resets the consecutive-attempt counter: a session that
  // keeps making progress never exhausts the cap.
  const offSessionEvent = ctx.on("session/event", (session, event) => {
    const sessionId = String(session?.id ?? "");
    if (!sessionId || !counters.has(sessionId)) return;
    const type = event?.type;
    if (type === "assistant/message" || type === "tool/result") {
      counters.delete(sessionId);
      lastDecisions.delete(sessionId);
      return;
    }
    if (type === "turn/end") {
      const kind = event?.data?.reason?.kind;
      if (kind !== "error" && kind !== "aborted") {
        counters.delete(sessionId);
        lastDecisions.delete(sessionId);
      }
    }
  });

  const offDisposed = ctx.on("agent/disposed", (payload) => {
    const agentId = String(payload?.agent?.id ?? "");
    if (agentId !== "") forget(agentId);
  });

  /**
   * Normalize a config edit posted from the settings page.
   * @param {object} body - posted edit.
   * @returns the validated subset, or undefined when nothing applied.
   */
  function configEditFromBody(body) {
    const next = {};
    if (typeof body?.enabled === "boolean") next.enabled = body.enabled;
    if (Number.isFinite(body?.delaySeconds)) {
      const value = Number(body.delaySeconds);
      if (value >= DELAY_BOUNDS.min && value <= DELAY_BOUNDS.max) next.delaySeconds = Math.trunc(value);
    }
    if (Number.isFinite(body?.maxAttempts)) {
      const value = Number(body.maxAttempts);
      if (value >= ATTEMPTS_BOUNDS.min && value <= ATTEMPTS_BOUNDS.max) next.maxAttempts = Math.trunc(value);
    }
    if (typeof body?.messagePattern === "string" && body.messagePattern.length <= 200) {
      try { new RegExp(body.messagePattern, "i"); next.messagePattern = body.messagePattern; } catch { /* invalid regex ignored */ }
    }
    return Object.keys(next).length === 0 ? undefined : next;
  }

  // The web surface is optional: without a webServer the banner simply does
  // not exist, while the waterfall retry keeps working.
  const offWeb = typeof ctx.inject === "function"
    ? ctx.inject(["webServer"], (webCtx) => {
      const webServer = webCtx?.webServer ?? webCtx?.get?.("webServer");
      if (!webServer || typeof webServer.register !== "function") return;
      webCtx.effect(() => {
        const offStatus = webServer.register({
          kind: "exact",
          path: "/api/auto-continue/status",
          handler: async (req, res) => {
            if (requestRejection(req) !== 0) return json(res, 403, { ok: false, code: "E_LOOPBACK_ONLY" });
            let url;
            try { url = new URL(req.url ?? "/", "http://127.0.0.1"); } catch { return json(res, 400, { ok: false, code: "E_BAD_URL" }); }
            const sessionId = String(url.searchParams.get("sessionId") ?? "");
            const entry = waits.get(sessionId);
            if (entry === undefined) {
              const last = decisionFor(sessionId);
              return json(res, 200, last === undefined ? { ok: true, waiting: false } : { ok: true, waiting: false, lastDecision: last });
            }
            const last = decisionFor(sessionId);
            return json(res, 200, {
              ok: true,
              waiting: true,
              kind: entry.kind,
              reason: entry.reason,
              retryAt: entry.retryAt,
              delaySeconds: entry.delaySeconds,
              count: entry.count,
              max: entry.max,
              now: Date.now(),
              ...(last === undefined ? {} : { lastDecision: last }),
            });
          },
        });
        const offCancel = webServer.register({
          kind: "exact",
          path: "/api/auto-continue/cancel",
          handler: async (req, res) => {
            if (requestRejection(req) !== 0) return json(res, 403, { ok: false, code: "E_LOOPBACK_ONLY" });
            if (req.method !== "POST") return json(res, 405, { ok: false, code: "E_POST_ONLY" });
            const body = await readJsonBody(req);
            const sessionId = String(body?.sessionId ?? "");
            if (!SESSION_ID_RE.test(sessionId)) return json(res, 400, { ok: false, code: "E_SESSION_ID_INVALID" });
            const had = rejectWait(sessionId) !== undefined;
            if (had) log("info", `${sessionId}: wait cancelled from the banner`);
            return json(res, 200, { ok: true, cancelled: had });
          },
        });
        const offRetryNow = webServer.register({
          kind: "exact",
          path: "/api/auto-continue/retry-now",
          handler: async (req, res) => {
            if (requestRejection(req) !== 0) return json(res, 403, { ok: false, code: "E_LOOPBACK_ONLY" });
            if (req.method !== "POST") return json(res, 405, { ok: false, code: "E_POST_ONLY" });
            const body = await readJsonBody(req);
            const sessionId = String(body?.sessionId ?? "");
            if (!SESSION_ID_RE.test(sessionId)) return json(res, 400, { ok: false, code: "E_SESSION_ID_INVALID" });
            const had = settleWait(sessionId) !== undefined;
            if (had) log("info", `${sessionId}: retry triggered manually from the banner`);
            return json(res, 200, { ok: true, retried: had });
          },
        });
        const offConfig = webServer.register({
          kind: "exact",
          path: "/api/auto-continue/config",
          handler: async (req, res) => {
            if (requestRejection(req) !== 0) return json(res, 403, { ok: false, code: "E_LOOPBACK_ONLY" });
            if (req.method === "GET") {
              return json(res, 200, {
                ok: true,
                config: {
                  enabled: cfg.enabled,
                  delaySeconds: cfg.delaySeconds,
                  maxAttempts: cfg.maxAttempts,
                  messagePattern: cfg.messagePattern,
                },
              });
            }
            if (req.method !== "POST") return json(res, 405, { ok: false, code: "E_POST_ONLY" });
            const body = await readJsonBody(req);
            if (!body || typeof body !== "object") return json(res, 400, { ok: false, code: "E_BAD_BODY" });
            const entry = ctx?.fiber?.entry;
            let editor;
            try { editor = ctx?.get?.("configEditor"); } catch { editor = undefined; }
            if (entry === undefined || !editor || typeof editor.edit !== "function") {
              return json(res, 503, { ok: false, code: "E_CONFIG_EDITOR_UNAVAILABLE" });
            }
            const next = configEditFromBody(body);
            if (next === undefined) return json(res, 400, { ok: false, code: "E_NOTHING_TO_CHANGE" });
            try {
              await editor.edit(entry, (current) => ({ ...(current ?? {}), ...next }));
            } catch (error) {
              log("warn", `config edit rejected: ${String(error?.message ?? error)}`);
              return json(res, 500, { ok: false, code: "E_CONFIG_REJECTED", message: String(error?.message ?? error) });
            }
            log("info", `config updated from the settings page: ${JSON.stringify(next)} (plugin reloads)`);
            return json(res, 200, { ok: true, applied: next });
          },
        });
        return () => { offStatus(); offCancel(); offRetryNow(); offConfig(); };
      });
    })
    : undefined;

  log("info", `enabled (delay ${cfg.delaySeconds}s, max attempts ${cfg.maxAttempts === 0 ? "unlimited" : `${cfg.maxAttempts} without output`}, messagePattern ${cfg.messagePattern ? JSON.stringify(cfg.messagePattern) : "off"})`);

  return () => {
    offRequestError();
    offSessionEvent();
    offDisposed();
    offWeb?.();
    for (const agentId of [...aborters.keys()]) forget(agentId);
    for (const sessionId of [...waits.keys()]) rejectWait(sessionId);
    counters.clear();
    lastDecisions.clear();
  };
}
