/**
 * dsh-auto-continue — Web (browser) half.
 *
 * Two contributions:
 * 1. A banner above the composer while a rate-limit cooldown is running: live
 *    countdown, "retry now", and "cancel". Polls the Host half once a second.
 * 2. A page inside the Plugins settings section exposing the two editable
 *    settings (cooldown time and max attempts) through the config editor.
 */
window.__ModuleLoader__.load({
  id: "dsh-auto-continue",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const API = "/api/auto-continue";
    const SESSION_ID_RE = /^[\w:-]{1,128}$/;

    const DICT = {
      zh: {
        waiting: "遇到速率限制（429），{time} 后自动重试（第 {count}/{max} 次，模型有输出后重新计数）",
        waitingUnlimited: "遇到速率限制（429），{time} 后自动重试（第 {count} 次，无上限，模型有输出后重新计数）",
        waitingShort: "遇到速率限制（429），{time} 后自动重试",
        retryNow: "立即重试",
        cancel: "取消等待",
        pausedQuota: "⚠ 报错显示账户额度已耗尽（不是临时限流），dsh-auto-continue 已自动暂停重试（{time}）。请充值、切换模型或换服务商后手动继续。",
        pausedDeclined: "ℹ 该报错不属于速率限制，未自动重试（{time}）：{message}",
        pausedCapped: "⚠ 连续重试已达上限，已停止自动重试（{time}）。模型恢复输出后计数会归零。",
        dismiss: "知道了",
        settingsTitle: "dsh-auto-continue",
        delayLabel: "等待时间（秒）",
        maxAttemptsLabel: "最大尝试轮次（模型有输出后重新计数；0 = 无限次）",
        messagePatternLabel: "失败消息匹配正则（留空则只用错误码/状态码判定）",
        save: "保存",
        saving: "保存中…",
        saved: "已保存，插件已自动重载",
        saveFailed: "保存失败：{reason}",
        hint: "保存时插件会重启一次；若有正在进行的等待，该等待会被取消。",
        reload: "重新加载",
      },
      en: {
        waiting: "Rate limit hit (429) — auto-retry in {time} (attempt {count}/{max}; resets after model output)",
        waitingUnlimited: "Rate limit hit (429) — auto-retry in {time} (attempt {count}, unlimited; resets after model output)",
        waitingShort: "Rate limit hit (429) — auto-retry in {time}",
        retryNow: "Retry now",
        cancel: "Cancel wait",
        pausedQuota: "⚠ The account quota is exhausted (not a transient rate limit) — dsh-auto-continue paused retries at {time}. Top up, switch model or provider, then continue manually.",
        pausedDeclined: "ℹ This failure is not a rate limit, so it was not retried ({time}): {message}",
        pausedCapped: "⚠ Consecutive retries reached the cap; auto-retry stopped at {time}. The counter resets after model output.",
        dismiss: "Got it",
        settingsTitle: "dsh-auto-continue",
        delayLabel: "Cooldown time (seconds)",
        maxAttemptsLabel: "Max attempts (0 = unlimited; resets after model output)",
        messagePatternLabel: "Failure message regex (empty = code/status only)",
        save: "Save",
        saving: "Saving…",
        saved: "Saved — the plugin reloaded automatically",
        saveFailed: "Save failed: {reason}",
        hint: "Saving restarts the plugin; any wait in progress is cancelled.",
        reload: "Reload",
      },
    };

    function substitute(text, params) {
      if (!params) return String(text);
      return String(text).replace(/\{(\w+)\}/g, (m, key) => (params[key] !== undefined ? String(params[key]) : m));
    }

    function formatCountdown(ms) {
      const total = Math.max(0, Math.ceil(ms / 1000));
      const minutes = Math.floor(total / 60);
      const seconds = total % 60;
      return `${minutes}:${String(seconds).padStart(2, "0")}`;
    }

    function formatClock(ts) {
      try {
        return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      } catch { return ""; }
    }

    const buttonBase = {
      flex: "0 0 auto",
      cursor: "pointer",
      fontSize: "12px",
      padding: "4px 10px",
      borderRadius: "8px",
    };
    const bannerStyle = {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "10px",
      padding: "8px 12px",
      borderRadius: "10px",
      border: "1px solid var(--dsw-alias-state-warn-primary, #d97706)",
      background: "var(--dsw-alias-bg-layer-1, #ffffff)",
      color: "var(--dsw-alias-label-primary, #111827)",
      fontSize: "13px",
      lineHeight: "1.4",
    };
    const iconStyle = { fontSize: "16px", flex: "0 0 auto" };
    const textStyle = { flex: "1 1 auto", minWidth: "0" };
    // Fixed, theme-independent colors: the buttons must stay readable in both
    // light and dark themes regardless of how the theme tokens resolve.
    const primaryButtonStyle = {
      ...buttonBase,
      background: "#247bbf",
      color: "#ffffff",
      border: "1px solid #1b5f92",
    };
    const ghostButtonStyle = {
      ...buttonBase,
      background: "transparent",
      color: "inherit",
      border: "1px solid var(--dsw-alias-border-l2, #8a919e)",
    };

    function AutoContinueBanner(props) {
      const sessionId = String(props?.sessionId ?? "");
      const t = typeof props?.t === "function" ? props.t : (k, p) => substitute(DICT.zh[k] ?? k, p);
      const [status, setStatus] = React.useState(null);
      const [now, setNow] = React.useState(Date.now());
      const [posting, setPosting] = React.useState(false);
      const [dismissedKey, setDismissedKey] = React.useState(null);

      const refresh = async () => {
        try {
          const res = await fetch(`${API}/status?sessionId=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
          return res.ok ? await res.json() : null;
        } catch {
          return null;
        }
      };

      React.useEffect(() => {
        if (!SESSION_ID_RE.test(sessionId)) return undefined;
        let stopped = false;
        const poll = async () => {
          const next = await refresh();
          if (!stopped) setStatus(next);
        };
        void poll();
        const pollTimer = setInterval(poll, 1000);
        const clockTimer = setInterval(() => { if (!stopped) setNow(Date.now()); }, 1000);
        return () => {
          stopped = true;
          clearInterval(pollTimer);
          clearInterval(clockTimer);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [sessionId]);

      const post = async (sub) => {
        if (posting) return;
        setPosting(true);
        try {
          await fetch(`${API}/${sub}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId }),
          });
        } catch { /* the immediate refresh resyncs the truth */ }
        setPosting(false);
        setStatus(await refresh());
      };

      const last = status?.lastDecision;
      if (status?.waiting !== true) {
        // Explain a pause instead of vanishing: the plugin declined to retry,
        // and the most common case (quota exhausted) must not look like a bug.
        if (!last || typeof last.at !== "number") return null;
        const key = `${last.at}:${last.kind}`;
        if (dismissedKey === key) return null;
        const age = now - last.at;
        if (!Number.isFinite(age) || age < 0 || age > 10 * 60 * 1000) return null;
        const time = formatClock(last.at);
        const line = last.kind === "quota"
          ? t("pausedQuota", { time })
          : last.kind === "capped"
            ? t("pausedCapped", { time })
            : t("pausedDeclined", { time, message: String(last.message ?? "").slice(0, 160) });
        return h("div", { style: bannerStyle, role: "status" },
          h("span", { style: textStyle }, line),
          h("button", {
            type: "button",
            style: ghostButtonStyle,
            onClick: () => setDismissedKey(key),
          }, t("dismiss")),
        );
      }

      const left = Math.max(0, (status.retryAt ?? Date.now()) - now);
      const time = formatCountdown(left);
      const line = status.max > 0
        ? t("waiting", { time, count: status.count, max: status.max })
        : status.count > 0
          ? t("waitingUnlimited", { time, count: status.count })
          : t("waitingShort", { time });

      return h("div", { style: bannerStyle, role: "status" },
        h("span", { style: iconStyle, "aria-hidden": "true" }, "⏱"),
        h("span", { style: textStyle }, line),
        h("button", {
          type: "button",
          style: primaryButtonStyle,
          disabled: posting,
          onClick: () => void post("retry-now"),
        }, t("retryNow")),
        h("button", {
          type: "button",
          style: ghostButtonStyle,
          disabled: posting,
          onClick: () => void post("cancel"),
        }, t("cancel")),
      );
    }

    const settingsWrapStyle = {
      display: "flex",
      flexDirection: "column",
      gap: "14px",
      padding: "16px",
      maxWidth: "560px",
      color: "var(--dsw-alias-label-primary, #111827)",
      fontSize: "13px",
    };
    const settingsTitleStyle = { fontSize: "15px", fontWeight: 600 };
    const fieldRowStyle = { display: "flex", flexDirection: "column", gap: "4px" };
    const labelStyle = { fontWeight: 500 };
    const inputStyle = {
      padding: "5px 8px",
      borderRadius: "8px",
      border: "1px solid var(--dsw-alias-border-l2, #8a919e)",
      background: "var(--dsw-alias-bg-base, transparent)",
      color: "var(--dsw-alias-label-primary, inherit)",
      fontSize: "13px",
      width: "160px",
    };
    const hintStyle = { color: "var(--dsw-alias-label-secondary, #6b7280)", fontSize: "12px" };
    const saveButtonStyle = {
      ...buttonBase,
      fontSize: "13px",
      padding: "6px 16px",
      background: "#247bbf",
      color: "#ffffff",
      border: "1px solid #1b5f92",
      alignSelf: "flex-start",
    };
    const resultStyle = { fontSize: "12px" };

    function AutoContinueSettings() {
      const [config, setConfig] = React.useState(null);
      const [draft, setDraft] = React.useState({});
      const [saving, setSaving] = React.useState(false);
      const [result, setResult] = React.useState(null);

      React.useEffect(() => {
        let stopped = false;
        const load = async () => {
          try {
            const res = await fetch(`${API}/config`, { cache: "no-store" });
            const data = res.ok ? await res.json() : null;
            if (!stopped && data?.ok) {
              setConfig(data.config);
              setDraft(data.config);
            }
          } catch { /* keep the loading state */ }
        };
        void load();
        return () => { stopped = true; };
      }, []);

      const t = (k, p) => substitute(DICT.zh[k] ?? k, p);

      const save = async () => {
        if (saving) return;
        setSaving(true);
        setResult(null);
        let data = null;
        try {
          const res = await fetch(`${API}/config`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              delaySeconds: Number(draft.delaySeconds),
              maxAttempts: Number(draft.maxAttempts),
              messagePattern: draft.messagePattern ?? "",
            }),
          });
          data = await res.json().catch(() => null);
        } catch (error) {
          data = { ok: false, message: String(error?.message ?? error) };
        }
        setSaving(false);
        setResult(data);
        if (data?.ok) setConfig(data.applied ? { ...config, ...data.applied } : config);
      };

      if (config === null) {
        return h("div", { style: settingsWrapStyle }, t("settingsTitle"), " · …");
      }

      const okStyle = { ...resultStyle, color: "var(--dsw-alias-state-success-primary, #15803d)" };
      const errStyle = { ...resultStyle, color: "var(--dsw-alias-state-error-primary, #b91c1c)" };

      return h("div", { style: settingsWrapStyle },
        h("div", { style: settingsTitleStyle }, t("settingsTitle")),
        h("div", { style: fieldRowStyle },
          h("label", { style: labelStyle, htmlFor: "dsh-auto-continue-delay" }, t("delayLabel")),
          h("input", {
            id: "dsh-auto-continue-delay",
            type: "number",
            min: "10",
            max: "3600",
            step: "1",
            style: inputStyle,
            value: Number(draft.delaySeconds ?? 300),
            onChange: (e) => setDraft((d) => ({ ...d, delaySeconds: Number(e.target.value) })),
          }),
        ),
        h("div", { style: fieldRowStyle },
          h("label", { style: labelStyle, htmlFor: "dsh-auto-continue-max" }, t("maxAttemptsLabel")),
          h("input", {
            id: "dsh-auto-continue-max",
            type: "number",
            min: "0",
            max: "100",
            step: "1",
            style: inputStyle,
            value: Number(draft.maxAttempts ?? 10),
            onChange: (e) => setDraft((d) => ({ ...d, maxAttempts: Number(e.target.value) })),
          }),
        ),
        h("div", { style: fieldRowStyle },
          h("label", { style: labelStyle, htmlFor: "dsh-auto-continue-pattern" }, t("messagePatternLabel")),
          h("input", {
            id: "dsh-auto-continue-pattern",
            type: "text",
            style: { ...inputStyle, width: "100%" },
            value: String(draft.messagePattern ?? ""),
            onChange: (e) => setDraft((d) => ({ ...d, messagePattern: e.target.value })),
          }),
        ),
        h("button", {
          type: "button",
          style: saveButtonStyle,
          disabled: saving,
          onClick: () => void save(),
        }, saving ? t("saving") : t("save")),
        result
          ? h("div", { style: result?.ok ? okStyle : errStyle },
              result.ok ? t("saved") : t("saveFailed", { reason: result.message ?? result.code ?? "unknown" }))
          : null,
        h("div", { style: hintStyle }, t("hint")),
      );
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        const slots = ctx?.slots ?? ctx?.get?.("slots");
        if (!slots || typeof slots.inject !== "function") {
          console.warn("[dsh-auto-continue] slots service unavailable; banner and settings disabled");
          return undefined;
        }

        let localeService = null;
        try { localeService = ctx?.get?.("locale") ?? ctx?.locale ?? null; } catch { localeService = null; }

        const t = (key, params) => {
          let active = "zh";
          try {
            const snap = localeService?.getLocale?.();
            active = String(snap?.id ?? snap?.locale ?? "zh");
          } catch { /* keep the default */ }
          const dict = active.startsWith("zh") ? DICT.zh : DICT.en;
          return substitute(dict[key] ?? DICT.zh[key] ?? key, params);
        };

        if (localeService && typeof localeService.register === "function") {
          try {
            ctx.effect(() => localeService.register("auto-continue", { zh: DICT.zh, en: DICT.en }));
          } catch { /* fall back to the built-in dictionary */ }
        }

        try {
          const disposeBanner = ctx.effect(() => slots.inject("conversation.input.dock", () => slots.register(
            { name: "conversation.input.dock", id: "dsh-auto-continue", order: 90 },
            (props) => h(AutoContinueBanner, { ...props, t }),
          )));
          const disposeSettings = ctx.effect(() => slots.inject("settings.plugins.tab", () => slots.register(
            { name: "settings.plugins.tab", id: "dsh-auto-continue", order: 100, label: "dsh-auto-continue" },
            () => h(AutoContinueSettings),
          )));
          return () => { disposeBanner?.(); disposeSettings?.(); };
        } catch (error) {
          console.warn("[dsh-auto-continue] slot registration failed:", error?.message ?? error);
          return undefined;
        }
      },
    };
  },
});
