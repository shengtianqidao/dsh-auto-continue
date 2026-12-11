# dsh-auto-continue

当模型请求因 429 速率限制（tpm/rpm limit）失败时，自动等待一段时间后重试当前步骤，无需手动输入 `continue`。

## 工作原理

- 监听 agent 循环的 `agent/request-error` 事件（模型请求失败的瀑布事件）。
- 判定为**速率限制**时，等待 `delaySeconds` 秒后返回 `{ kind: "retry" }`，agent 循环会自动重跑当前步骤。
- 内置的 `dsh-llm-retry` 插件先做快速重试（指数退避，秒级）；它的策略耗尽后才轮到本插件的长等待。两者通过瀑布的 `next()` 自然衔接，互不干扰。
- **配额耗尽的失败一律不重试**（自动暂停），让运行按正常失败结束——避免对着计费类错误空等。

### 判定规则（按优先级）

部分 OpenAI 兼容网关会把**临时的资源池限流**（`resource pool tpm exhausted`）也套上 `quota_exceeded_error` 的外壳——信封上的 `type` 标签不可信，**判定以信封里 `message` 字段的措辞为准**：

| 优先级 | 条件 | 结果 |
|---|---|---|
| 1 | 错误码为 `QUOTA`/`AUTH`/`INVALID_REQUEST`/`CONTEXT_WINDOW_EXCEEDED` | 不重试 |
| 2 | **内部 `message` 字段**匹配限流措辞：`tpm`、`rpm`、`rate.?limit`、`too many requests`、`throttl`、`RateLimitExceeded`、中文 限流/速率限制/频率限制 | 重试 |
| 3 | **内部 `message` 字段**匹配配额措辞：`insufficient quota/balance/credits`、`quota/usage-limit/entitlement exceeded/exhausted/reached/depleted`、`balance/credits/entitlement exhausted`、`out of credits/budget/tokens`、中文 额度/配额/余额/余量/用尽/耗尽/欠费 | **不重试（自动暂停）** |
| 4 | 完整消息文本（含 JSON 信封）重复上面的措辞判定 | 同上 |
| 5 | 错误码 `RATE_LIMIT`，或 `messagePattern` 用户自定义正则 | 重试 |
| 6 | 仅 `status` 为 429 且以上全部不命中 | 兜底按限流重试 |

三条真实样例（均取自实际会话日志）：

- `429: {"message":"inference exceeds tpm/rpm limit","type":"rate_limit_error"}` → 内部消息含 `tpm`/`rpm` → **自动重试**
- `429: {"message":"resource pool tpm exhausted","type":"quota_exceeded_error"}` → 内部消息含 `tpm`（资源池每分钟配额，会自动回满），虽然信封写着 quota_exceeded → **自动重试**
- `429: {"message":"token plan entitlement exhausted","type":"quota_exceeded_error"}` → 内部消息是 `entitlement exhausted`（套餐额度）→ **自动暂停**

## 设置（插件设置页）

在 DSH 的**插件设置**里会多出一页 `dsh-auto-continue`，可直接修改并保存：

| 设置 | 默认值 | 说明 |
|---|---|---|
| 等待时间（秒） | `300` | 检测到速率限制后等待的秒数（范围 10–3600，默认 5 分钟） |
| 最大尝试轮次 | `10` | **连续**自动重试的上限；**填 0 = 无限次**。只要模型有任何输出（assistant 消息或工具结果），计数立即清零——一直有进展的会话永远不会触发上限 |
| 失败消息匹配正则 | `rate.?limit\|too many requests\|tpm\|rpms?` | 匹配失败消息文本的正则（大小写不敏感）。默认开启以覆盖 OpenAI 兼容网关（它们只按消息文本分类错误、不携带 `status`）。设为空字符串则只用 code/status 判定 |

设置通过 config editor 写回 profile，**保存时插件会自动重启一次**；如果当时正好有等待中的重试，该等待会被取消。

这些值也可以直接写在 profile 的 `cordis.patch.yml` 里：

```yaml
- id: dsh-auto-continue
  name: 'dsh-auto-continue'
  config:
    enabled: true
    delaySeconds: 300
    maxAttempts: 10
    messagePattern: 'rate.?limit|too many requests|tpm|rpms?'
```

## 提示框

- 提示条注入在输入框卡片**上方**的 `conversation.input.dock` 槽位（整宽条目，不遮挡输入框，会话级，随当前会话渲染）。注意旧版 DSH 没有这个槽位，必须升级到带该槽位的版本才能显示。
- 检测到速率限制并进入等待时，出现倒计时提示条：`⏱ 遇到速率限制（429），M:SS 后自动重试（第 n/N 次，模型有输出后重新计数）`。
- 两个按钮：**立即重试**（立即重发请求）和**取消等待**（放弃自动重试，按正常失败处理）。
- 等待期间用户点停止/中断也会立即取消等待。
- **暂停提示**：当插件决定不重试时（额度耗尽 / 非速率限制 / 达到尝试上限），等待界面不会出现，但会在 10 分钟内显示一条提示条说明原因，例如`⚠ 报错显示账户额度已耗尽（不是临时限流），dsh-auto-continue 已自动暂停重试。请充值、切换模型或换服务商后手动继续。`，可点「知道了」关闭。插件的后端日志（`[auto-continue]` 前缀）也记录了每次决策，避免「看起来像没工作」的误判。

## 注意事项

- 等待期间该步骤处于阻塞状态（agent 显示为运行中）。
- 若禁用了内置 `llm-retry` 插件，每个 429 会直接命中本插件并等满 `delaySeconds`。
- 本插件不在会话日志里写入任何新事件类型；重试用的是框架原生的 step 重试，不会伪造用户消息。
- 额度类报错（如 `token plan entitlement exhausted` / `quota_exceeded_error`）**只会暂停、不会重试**——这是有意设计：账单类故障等多久都不会自己恢复。暂停期间请充值或切换模型。
