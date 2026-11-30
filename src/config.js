/**
 * Plugin configuration.
 *
 * Declared as a `schemastery` schema so the DSH settings UI can render it and the
 * loader can validate `cordis.patch.yml` without this module being applied: the
 * schema is the contract, `apply()` only ever sees an already-validated object.
 *
 * Defaults encode the product decisions from `docs/01-开发计划.md`:
 * an empty allowlist denies everybody (pairing is explicit), sends are paced to
 * stay clear of WeChat's ban heuristics, and approvals default to "ask".
 * @module dsh-wechat-remote/config
 */
import z from '@deepseek-ai/schemastery'

/** Measured floor between two outbound messages; see `core/reply.js`. */
export const DEFAULT_SEND_INTERVAL_MS = 1_200

/** Rolling-window budget: at most this many sends per window, per account. */
export const DEFAULT_SEND_WINDOW = { messages: 15, ms: 120_000 }

/** How long a turn may stay silent before one progress line is sent. */
export const DEFAULT_PROGRESS_AFTER_MS = 45_000

/** Hard ceiling on how long one turn may run before the waiter gives up. */
export const DEFAULT_MAX_TURN_WAIT_MS = 1_200_000

/** How long a pending approval waits for a reply before it fails closed. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 900_000

/** Ceiling on messages sent to one account per local day; a loop-guard, not a budget. */
export const DEFAULT_DAILY_MESSAGE_LIMIT = 400

/**
 * How long "queue it behind the running turn?" waits for a 1 or a 2. Silence means
 * the message is queued: losing what somebody typed is worse than one extra turn.
 */
export const DEFAULT_QUEUE_ASK_TIMEOUT_MS = 30_000

/**
 * How long after the last inbound message a proactive push (a completion notice,
 * not a reply) is still allowed. The bot API's reply token is per conversation and
 * goes stale; pushing long after the user wrote is also the pattern that looks
 * least like a conversation.
 */
export const DEFAULT_PROACTIVE_WINDOW_MS = 86_400_000

export const Config = z.object({
  enabled: z.boolean().default(true).description('Start the WeChat long-poll loop when the plugin loads.'),
  accountId: z.string().default('').description('WeChat account id to use; empty means every saved account.'),
  allowedSenders: z
    .array(z.string())
    .default([])
    .description('WeChat user ids allowed to drive the agent. Empty denies everyone until the pairing code is accepted.'),
  pairingCode: z
    .string()
    .default('')
    .description('When set, the first message of an unknown sender must carry this code to be admitted. Empty disables pairing.'),
  cwd: z.string().default('').description('Working directory the agent operates in; empty inherits the session default.'),
  workspaceId: z.string().default('').description('Registered workspace id to open sessions in; empty uses cwd.'),
  provider: z
    .string()
    .default('')
    .description('LLM provider route for WeChat sessions, e.g. deepseek-account. Empty picks a provider the host can actually list models for.'),
  model: z
    .string()
    .default('')
    .description('Model id inside that provider; empty takes the provider default or the host selection.'),
  maxMessageLength: z.number().min(100).default(1_500).description('Maximum characters per outbound message.'),
  sendIntervalMs: z.number().min(1).default(DEFAULT_SEND_INTERVAL_MS).description('Minimum interval between two outbound messages.'),
  sendJitter: z.number().min(0).max(1).default(0.25).description('Spread each send interval by this fraction, so gaps are not metronomic.'),
  dailyMessageLimit: z
    .number()
    .min(0)
    .default(DEFAULT_DAILY_MESSAGE_LIMIT)
    .description('Hard ceiling on messages sent per local day; 0 disables it. Stops a reply loop from flooding the chat.'),
  proactiveWindowMs: z
    .number()
    .min(0)
    .default(DEFAULT_PROACTIVE_WINDOW_MS)
    .description('A non-reply push is only sent if the user wrote within this window; 0 disables proactive pushes entirely.'),
  progressAfterMs: z.number().min(1_000).default(DEFAULT_PROGRESS_AFTER_MS).description('Silence allowed before one progress line is sent.'),
  queueAsk: z
    .boolean()
    .default(true)
    .description('While a turn is running, ask before queueing the next message (yes: reply 1 to queue, 2 to drop). Off: queue it straight away.'),
  queueAskTimeoutMs: z
    .number()
    .min(5_000)
    .default(DEFAULT_QUEUE_ASK_TIMEOUT_MS)
    .description('How long the "queue it?" question waits for 1 or 2; no answer means queue it rather than lose it.'),
  maxTurnWaitMs: z.number().min(10_000).default(DEFAULT_MAX_TURN_WAIT_MS).description('How long to wait for a turn before answering "still running".'),
  typingIndicator: z.boolean().default(true).description('Show "typing" in WeChat while the agent works.'),
  approvalTimeoutMs: z.number().min(1_000).default(DEFAULT_APPROVAL_TIMEOUT_MS).description('How long an approval waits before it is rejected.'),
  approvalSurface: z
    .union([z.const('both'), z.const('wechat'), z.const('desktop')])
    .default('both')
    .description(
      'both: the prompt shows in the desktop window and in WeChat, first answer wins. wechat: phone only. desktop: never claim it, the window handles every prompt.',
    ),
  approvalMode: z
    .union([z.const('ask'), z.const('allow-readonly'), z.const('all')])
    .default('ask')
    .description('ask: every tool needs a reply. allow-readonly: read-only tools pass. all: never ask (dangerous).'),
  quietHours: z.string().default('').description('No-push window such as "23:00-08:00"; approvals still break through.'),
  sendFiles: z.boolean().default(true).description('Send local files referenced by an absolute path in the reply.'),
  codeBlockAsFile: z
    .boolean()
    .default(true)
    .description('Turn a long fenced code block into a file message instead of pasting it into the chat.'),
  codeFileMinChars: z
    .number()
    .min(200)
    .default(900)
    .description('A code block at least this many characters long becomes a file; shorter ones stay inline.'),
  toolNotices: z.boolean().default(true).description('Announce destructive tools after they ran.'),
  hiddenSettings: z
    .array(z.string())
    .default([])
    .description(
      'Setting keys the settings tab should not render (they stay editable through /config). Example: ["enabled", "pairingCode"].',
    ),
})

/**
 * Keys `/config` may show, in a stable order, with the label a person would use.
 * @type {{ key: string, label: string }[]}
 */
export const SETTING_KEYS = [
  { key: 'enabled', label: '启用插件' },
  { key: 'approvalMode', label: '审批模式' },
  { key: 'approvalSurface', label: '审批出现在哪' },
  { key: 'approvalTimeoutMs', label: '审批等待上限' },
  { key: 'allowedSenders', label: '允许的微信 id' },
  { key: 'pairingCode', label: '配对码' },
  { key: 'queueAsk', label: '忙时先问再排队' },
  { key: 'queueAskTimeoutMs', label: '排队问题超时' },
  { key: 'maxMessageLength', label: '单条字数上限' },
  { key: 'sendFiles', label: '回传文件' },
  { key: 'codeBlockAsFile', label: '长代码转文件' },
  { key: 'codeFileMinChars', label: '代码转文件的阈值' },
  { key: 'typingIndicator', label: '打字提示' },
  { key: 'proactiveWindowMs', label: '主动推送窗口' },
  { key: 'provider', label: '模型 provider' },
  { key: 'model', label: '模型' },
]

/**
 * Keys that change how the settings tab itself behaves. They are editable from the chat
 * (`/config hiddenSettings enabled,pairingCode`) but never rendered as a field, because a
 * "hide this key" field could only hide itself.
 * @type {{ key: string, label: string }[]}
 */
export const META_SETTING_KEYS = [{ key: 'hiddenSettings', label: '设置页隐藏项' }]

/**
 * Whether `/config` and the settings route may write this key. Presentation keys are
 * included on purpose: hiding happens through the chat, not through the page.
 * @param {string} key
 * @returns {boolean}
 */
export function isSettingKey(key) {
  return SETTING_KEYS.some((entry) => entry.key === key) || META_SETTING_KEYS.some((entry) => entry.key === key)
}

/**
 * Keys that take effect on the running instance the moment `/config` writes them.
 *
 * Everything else is still written to `config.json`, but the value was read when a
 * component was constructed (the transport's pacer, the bridge's timeouts), so it only
 * matters after a reload — saying so beats pretending the change is live.
 * @type {Set<string>}
 */
export const LIVE_SETTING_KEYS = new Set([
  'approvalMode',
  'approvalSurface',
  'approvalTimeoutMs',
  'hiddenSettings',
  'queueAsk',
  'queueAskTimeoutMs',
  'maxMessageLength',
  'sendFiles',
  'codeBlockAsFile',
  'codeFileMinChars',
  'typingIndicator',
  'proactiveWindowMs',
  'pairingCode',
  'allowedSenders',
])

/**
 * Description and default for one key, or `undefined` when the key is not ours.
 * @param {string} key
 */
export function describeSetting(key) {
  const schema = Config.dict[key]
  if (schema === undefined) return undefined
  // A union of consts is a dropdown, not a free-text field: hand the allowed values to any
  // client that renders this setting (the settings tab does exactly that).
  const options = schema.type === 'union' && Array.isArray(schema.list) ? schema.list.map((entry) => entry?.value).filter((value) => value !== undefined) : undefined
  return {
    type: schema.type,
    default: schema.meta?.default,
    description: schema.meta?.description ?? '',
    ...(options === undefined ? {} : { options }),
  }
}

/**
 * Turn what somebody typed in WeChat into the value the schema expects.
 *
 * Deliberately generous on input and strict on meaning: `on`/`开`/`true` all mean true,
 * but `approvalMode: sometimes` is rejected by the schema, not guessed at.
 * @param {string} key
 * @param {string} raw
 * @returns {unknown}
 */
export function coerceSetting(key, raw) {
  const schema = Config.dict[key]
  if (schema === undefined) throw new Error(`没有这个配置项：${key}`)
  const text = String(raw ?? '').trim()
  if (schema.type === 'boolean') {
    const lowered = text.toLowerCase()
    if (['true', 'on', 'yes', 'y', '1', '开', '是'].includes(lowered) === false && ['false', 'off', 'no', 'n', '0', '关', '否'].includes(lowered) === false) {
      throw new Error(`「${key}」要 true 或 false，收到「${text}」`)
    }
    return ['true', 'on', 'yes', 'y', '1', '开', '是'].includes(lowered)
  }
  if (schema.type === 'number') {
    const value = Number(text)
    if (Number.isFinite(value) === false) throw new Error(`「${key}」要一个数字，收到「${text}」`)
    return value
  }
  if (schema.type === 'array') {
    if (text === '') return []
    return text
      .split(/[,，\s]+/)
      .map((part) => part.trim())
      .filter((part) => part !== '')
  }
  if (schema.type === 'union') {
    const allowed = (schema.list ?? []).map((item) => (item.type === 'const' ? item.value : undefined)).filter((value) => value !== undefined)
    if (allowed.length > 0 && allowed.includes(text) === false) throw new Error(`「${key}」只能是：${allowed.join(' / ')}`)
    return text
  }
  return text
}

/**
 * Validate one key against the whole schema, so cross-field rules are not skipped.
 * @param {Record<string, any>} current
 * @param {string} key
 * @param {unknown} value
 * @returns {Record<string, any>} the normalised configuration
 */
export function applySetting(current, key, value) {
  const next = Config({ ...current, [key]: value })
  return next
}
