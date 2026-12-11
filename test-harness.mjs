// End-to-end harness test for dsh-auto-continue (Host half).
// Drives apply() with a fake Cordis ctx and exercises the failure paths with
// error strings copied verbatim from the user's session log.
import { apply } from "./index.js";

const handlers = new Map();
const eventHandlers = new Map();
const logs = [];

const fakeCtx = {
  on: (event, handler) => {
    const list = eventHandlers.get(event) ?? [];
    list.push(handler);
    eventHandlers.set(event, list);
    return () => {};
  },
  inject: (deps, cb) => {
    if (!deps.includes("webServer")) return undefined;
    const webCtx = {
      effect: (fn) => fn(),
      get: (name) => (name === "webServer"
        ? { register: (spec) => { handlers.set(spec.path, spec.handler); return () => {}; } }
        : undefined),
    };
    return cb(webCtx);
  },
  effect: (fn) => { const d = fn(); return () => { typeof d === "function" && d(); }; },
  fiber: { entry: "test-entry" },
  get: (name) => (name === "configEditor"
    ? { edit: async (_entry, fn) => { logs.push(["config-edit", JSON.stringify(fn({}))]); } }
    : undefined),
  logger: {
    info: (...a) => logs.push(["info", a.join(" ")]),
    warn: (...a) => logs.push(["warn", a.join(" ")]),
  },
};

const cleanup = apply(fakeCtx, { enabled: true, delaySeconds: 1, maxAttempts: 0 });
const requestError = eventHandlers.get("agent/request-error")[0];

function makeRes() {
  return {
    code: 0,
    body: null,
    writeHead(code) { this.code = code; },
    end(b) { this.body = b; },
  };
}
async function status(sessionId) {
  const handler = handlers.get("/api/auto-continue/status");
  const res = makeRes();
  await handler(
    { headers: { host: "127.0.0.1:52930" }, url: `/api/auto-continue/status?sessionId=${sessionId}` },
    res,
  );
  return { code: res.code, json: JSON.parse(res.body) };
}
async function post(path, body) {
  const handler = handlers.get(path);
  const res = makeRes();
  await handler(
    {
      method: "POST",
      headers: { host: "127.0.0.1:52930" },
      url: path,
      async *[Symbol.asyncIterator]() { yield JSON.stringify(body); },
    },
    res,
  );
  return { code: res.code, json: JSON.parse(res.body) };
}
async function fire(failure) {
  let nextCalls = 0;
  const next = async () => { nextCalls += 1; return undefined; };
  const action = await requestError(
    { agent: { id: "session-test" }, turn: 1, failure, signal: undefined },
    next,
  );
  return { nextCalls, action };
}
async function firePending(failure) {
  const next = async () => undefined;
  return requestError({ agent: { id: "session-test" }, turn: 1, failure, signal: undefined }, next);
}

// Verbatim from a real session log: transient pool throttling wrapped in the
// quota envelope — must be retried (this is the case that regressed).
const POOL_TPM = {
  message: '429: {"message":"resource pool tpm exhausted","type":"quota_exceeded_error"}',
  code: "RATE_LIMIT",
};
const POOL_TPM_INSTANCE = {
  message: '429: {"message":"resource pool instance tpm exhausted","type":"quota_exceeded_error"}',
  code: "RATE_LIMIT",
};
// Verbatim: a genuinely exhausted plan — must pause.
const ENTITLEMENT = {
  message: '429: {"message":"token plan entitlement exhausted","type":"quota_exceeded_error"}',
  code: "RATE_LIMIT",
};
// A rate_limit_error envelope on a generic gateway — must be retried.
const RPM_LIMIT = {
  message: '{"message":"inference exceeds tpm/rpm limit","type":"rate_limit_error"}',
  code: "RATE_LIMIT",
};

// --- case 1: pool tpm throttling → wait (retry), cancel returns terminal fail
{
  const p = firePending(POOL_TPM);
  await new Promise((r) => setTimeout(r, 30));
  const s = await status("session-test");
  console.log("case1 pool-tpm waiting:", s.json.waiting === true, "count:", s.json.count);
  const cancel = await post("/api/auto-continue/cancel", { sessionId: "session-test" });
  const action = await p;
  console.log("case1 cancelled:", cancel.json.cancelled === true,
    "terminal {kind:fail}:", JSON.stringify(action) === JSON.stringify({ kind: "fail" }));
}

// --- case 2: pool instance tpm throttling → wait again
{
  const p = firePending(POOL_TPM_INSTANCE);
  await new Promise((r) => setTimeout(r, 30));
  const s = await status("session-test");
  console.log("case2 pool-instance-tpm waiting:", s.json.waiting === true);
  await post("/api/auto-continue/cancel", { sessionId: "session-test" });
  await p;
}

// --- case 3: entitlement exhausted → terminal fail + quota decision recorded,
// without handing control to llm-retry (next must not be called)
{
  const r = await fire(ENTITLEMENT);
  const s = await status("session-test");
  console.log("case3 entitlement terminal {kind:fail}:", JSON.stringify(r.action) === JSON.stringify({ kind: "fail" }),
    "next untouched:", r.nextCalls === 0, "lastDecision:", s.json.lastDecision?.kind === "quota");
}

// --- case 4: rpm limit (user's original) → retry-now returns {kind:retry}
{
  const p = firePending(RPM_LIMIT);
  await new Promise((r) => setTimeout(r, 30));
  const s = await status("session-test");
  const retry = await post("/api/auto-continue/retry-now", { sessionId: "session-test" });
  const action = await p;
  console.log("case4 rpm waiting:", s.json.waiting === true, "retry-now:", retry.json.retried === true,
    "action:", JSON.stringify(action) === JSON.stringify({ kind: "retry" }));
}

// --- case 4b: a non-rate, non-quota failure still yields to downstream (next)
{
  const r = await fire({ message: "500: internal server error", code: "SERVER" });
  console.log("case4b server error yields via next:", r.nextCalls === 1 && r.action === undefined);
}

// --- case 5: loopback guard rejects a foreign host
{
  const res = makeRes();
  await handlers.get("/api/auto-continue/status")(
    { headers: { host: "evil.example.com" }, url: "/api/auto-continue/status?sessionId=x" },
    res,
  );
  console.log("case5 foreign host rejected:", res.code === 403);
}

// --- case 6: config route returns effective config
{
  const r = makeRes();
  await handlers.get("/api/auto-continue/config")(
    { method: "GET", headers: { host: "127.0.0.1:52930" }, url: "/api/auto-continue/config" },
    r,
  );
  console.log("case6 config:", JSON.parse(r.body).config.maxAttempts === 0);
}

cleanup();
console.log("cleanup ok");
