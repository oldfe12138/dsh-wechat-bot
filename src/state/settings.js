/**
 * Operator settings, kept in a self-documenting file.
 *
 * Why not the loader patch? Because a bundle's `cordis.patch.yml` is copied in with the
 * package: editing it means editing installed files, and an upgrade overwrites it. Worse,
 * writing a second `- insert:` row that mounts this plugin makes the host mount it twice —
 * two poll loops over one account.
 *
 * Why `config.jsonc` and not `config.json`? Because the file is the only interface left
 * (the settings page is just pairing now), so it has to explain itself. Comments are
 * stripped before parsing; the writer re-emits the whole file with one commented line per
 * key, which is why editing by hand and editing through `/config` cannot drift apart.
 * @module dsh-wechat-remote/state/settings
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { Config, SETTING_KEYS, describeSetting } from '../config.js'
import { STATE_ROOT } from './paths.js'

/** `~/.dsh/dsh-wechat/config.jsonc` — the file a person edits. */
export const SETTINGS_FILE = path.join(STATE_ROOT, 'config.jsonc')

/** The pre-0.6 plain-JSON file, read once and then renamed to `config.json.bak`. */
export const LEGACY_SETTINGS_FILE = path.join(STATE_ROOT, 'config.json')

/**
 * Keys written in this order: the ones `/config` shows first (the order people scan),
 * then everything else the schema knows about.
 * @type {string[]}
 */
const FILE_ORDER = [
  ...SETTING_KEYS.map((entry) => entry.key),
  ...Object.keys(Config.dict).filter((key) => SETTING_KEYS.some((entry) => entry.key === key) === false),
]

/**
 * One Chinese line per key, next to the schema's own description.
 *
 * The schema descriptions are English (they double as the `description` a client renders),
 * and the file is read by the operator, so each key gets a plain sentence here.
 * @type {Record<string, string>}
 */
const NOTES = {
  enabled: '加载插件时是否启动微信长轮询。false 等于让它静默。',
  accountId: '指定用哪个已保存的微信账号；留空表示用最近保存的那个。',
  allowedSenders: '唯一允许使用它的人（一个微信 id）。留空表示谁都不理；扫码登录的人会自动写进来。',
  pairingCode: '配对码。设置后，陌生人的第一条消息必须带这个码才会被放行，并被设为使用者。',
  cwd: 'agent 的工作目录；留空用宿主的默认工作区。',
  workspaceId: '宿主里已登记的工作区 id；留空用 cwd。',
  provider: '模型路由，例如 deepseek-account；留空会挑一个能列出模型的。',
  model: '该 provider 下的模型 id；留空取默认。',
  maxMessageLength: '单条消息最大字数，超过会被切开分条发。',
  sendIntervalMs: '两条消息之间的最小间隔（毫秒）。',
  sendJitter: '在间隔上再加随机上浮的比例（0–1），让节奏不像机器。',
  dailyMessageLimit: '每天最多发多少条；0 表示不限。防止回复循环刷屏。',
  proactiveWindowMs: '用户这么久没说话（毫秒）就不再主动推送；0 表示完全关掉主动推送。',
  progressAfterMs: '一轮多久没动静就发一条进度提示（毫秒）。',
  queueAsk: '上一轮还没跑完时，先问「要不要排队」。false 表示直接排上。',
  queueAskTimeoutMs: '排队提问等多久（毫秒）；没人回答就先排上，丢字比多跑一轮更糟。',
  maxTurnWaitMs: '单轮最长等多久（毫秒），超时就先回一句「还在跑」。',
  typingIndicator: '在微信里显示「正在输入」。',
  approvalTimeoutMs: '审批等多久（毫秒）没人答就按拒绝处理。',
  approvalSurface: '审批提示出现在哪：both 桌面和手机都问（先答者算）、wechat 只问手机、desktop 只走桌面。',
  approvalMode: '审批策略：ask 每个工具都要答、allow-readonly 只读工具放行、all 从不问（危险）。',
  quietHours: '免打扰时段，例如 "23:00-08:00"；审批不受影响。',
  sendFiles: '回复里提到本机绝对路径的文件时，顺手把文件发过来。',
  codeBlockAsFile: '长代码块转成文件发送，而不是把聊天刷满。',
  codeFileMinChars: '代码块至少多少字符才转文件。',
  toolNotices: '危险工具执行完之后补一条告知。',
}

/**
 * Strip `//` and block comments and trailing commas, the way a JSONC reader would.
 *
 * Hand-rolled because the alternative is a dependency for one function, and because the
 * only writer of this file is `renderSettings()` below, so the dialect stays small.
 * @param {string} text
 * @returns {string}
 */
export function stripJsonComments(text) {
  let out = ''
  let index = 0
  let inString = false
  const source = text.replace(/^\uFEFF/, '')
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (inString) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        index += 2
        continue
      }
      if (char === '"') inString = false
      index += 1
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      index += 1
      continue
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < source.length && (source[index] !== '*' || source[index + 1] !== '/')) index += 1
      index += 2
      continue
    }
    out += char
    index += 1
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

/**
 * Parse a settings file. Bad input throws; `loadSettings()` is what softens it.
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
export function parseSettings(text) {
  const value = JSON.parse(stripJsonComments(text))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('the settings file must hold a JSON object')
  }
  return value
}

/**
 * Render the whole settings file: a header, then one commented entry per key.
 *
 * The output is valid JSONC and re-readable by `parseSettings()`, so a hand edit that the
 * plugin later re-writes keeps every key and every comment.
 * @param {Record<string, unknown>} values
 * @returns {string}
 */
export function renderSettings(values) {
  const lines = [
    '// DSH 微信插件配置',
    '//',
    '// 这就是插件的全部配置，改完保存，重启 DSH 生效。',
    '// 这是带注释的 JSON（JSONC）：// 之后的内容会被忽略，所以每一行都写了说明。',
    '// 删掉某一项等于用默认值；类型写错的那一项会被忽略，插件照默认值跑，并在日志里留一行。',
    '//',
    `// 文件路径：${SETTINGS_FILE}`,
    '// 也可以在微信里用 /config 查看、修改（部分项即时生效），/diag 会给出当前取值。',
    '{',
  ]
  const entries = FILE_ORDER.filter((key) => key in Config.dict)
  entries.forEach((key, index) => {
    const described = describeSetting(key)
    const label = SETTING_KEYS.find((entry) => entry.key === key)?.label
    const note = NOTES[key]
    const suffix = index === entries.length - 1 ? '' : ','
    if (described === undefined) return
    lines.push('')
    lines.push(`  // ${label === undefined ? key : `${label}（${key}）`}`)
    if (note !== undefined) lines.push(`  // ${note}`)
    if (described.description !== '') lines.push(`  // ${described.description}`)
    lines.push(`  // 默认：${JSON.stringify(described.default)}`)
    lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(values[key] ?? described.default)}${suffix}`)
  })
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

/**
 * Values the schema accepts, with the entries that do not fit reported separately.
 *
 * The file is hand-edited, so a typo must not reach the running plugin: an unknown key or a
 * wrong type is dropped here, the default applies, and the caller logs one line about it.
 * @param {Record<string, unknown>} raw
 * @returns {{ values: Record<string, unknown>, problems: string[] }}
 */
export function filterSettings(raw) {
  /** @type {Record<string, unknown>} */
  const values = {}
  /** @type {string[]} */
  const problems = []
  for (const [key, value] of Object.entries(raw)) {
    const described = describeSetting(key)
    if (described === undefined) {
      problems.push(`unknown key ${key}`)
      continue
    }
    const ok = (() => {
      if (described.type === 'boolean') return typeof value === 'boolean'
      if (described.type === 'number') return typeof value === 'number' && Number.isFinite(value)
      if (described.type === 'string') return typeof value === 'string'
      if (described.type === 'array') return Array.isArray(value) && value.every((item) => typeof item === 'string')
      if (described.type === 'union') return typeof value === 'string' && (described.options ?? []).includes(value)
      return false
    })()
    if (ok === false) {
      problems.push(`${key} has the wrong type (${JSON.stringify(value)})`)
      continue
    }
    values[key] = value
  }
  return { values, problems }
}

/** Problems found by the last `loadSettings()` call, for the caller to log once. */
export let lastProblems = []

/**
 * Read the operator's settings.
 *
 * A corrupt file yields `{}` — the schema defaults then apply, which is always a safe
 * configuration. A pre-0.6 `config.json` is migrated on first read and kept as `.bak`.
 * @returns {Promise<Record<string, unknown>>}
 */
export async function loadSettings() {
  lastProblems = []
  const text = await readFirstExisting()
  if (text === null) return {}
  let raw
  try {
    raw = parseSettings(text)
  } catch (error) {
    lastProblems = [`the settings file could not be parsed: ${String(error?.message ?? error)}`]
    return {}
  }
  const { values, problems } = filterSettings(raw)
  lastProblems = problems
  return values
}

/**
 * The first readable settings file: the JSONC one, else the legacy JSON one.
 * @returns {Promise<string | null>}
 */
async function readFirstExisting() {
  for (const file of [SETTINGS_FILE, LEGACY_SETTINGS_FILE]) {
    try {
      return await fs.readFile(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return null
}

/**
 * Merge settings over the validated loader config.
 *
 * Only keys the schema knows are allowed through: a typo in the file must not introduce an
 * unknown field the code later trusts.
 * @param {Record<string, any>} config Validated `Config` value.
 * @param {Record<string, unknown>} settings
 */
export function mergeSettings(config, settings) {
  const merged = { ...config }
  for (const key of Object.keys(config)) {
    if (Object.prototype.hasOwnProperty.call(settings, key)) merged[key] = settings[key]
  }
  return merged
}

/**
 * Persist one settings patch, re-rendering the commented file.
 * @param {Record<string, unknown>} patch
 * @returns {Promise<Record<string, unknown>>}
 */
export async function writeSettings(patch) {
  const current = await loadSettings()
  const next = { ...current, ...patch }
  for (const key of Object.keys(next)) {
    if (key in Config.dict === false) delete next[key]
  }
  const values = { ...Config({}), ...next }
  await fs.mkdir(STATE_ROOT, { recursive: true, mode: 0o700 })
  await fs.writeFile(SETTINGS_FILE, renderSettings(values), { mode: 0o600 })
  await fs.chmod(SETTINGS_FILE, 0o600).catch(() => {})
  await retireLegacyFile()
  return next
}

/**
 * Write the documented file when the operator has none yet, so there is always something
 * to read (and to copy defaults from). An existing file is never touched.
 *
 * `seed` is the config the plugin was built with: a profile may pass `enabled: false` or a
 * fixed `approvalSurface`, and materialising the defaults would silently undo it.
 * @param {Record<string, unknown>} [seed]
 * @returns {Promise<boolean>} whether a file was created
 */
export async function ensureSettingsFile(seed = {}) {
  const exists = await fs.access(SETTINGS_FILE).then(() => true, () => false)
  if (exists) return false
  await writeSettings(seed)
  return true
}

/** Rename a pre-0.6 `config.json` out of the way, once. */
async function retireLegacyFile() {
  try {
    await fs.rename(LEGACY_SETTINGS_FILE, `${LEGACY_SETTINGS_FILE}.bak`)
  } catch {
    // no legacy file, or it is already gone
  }
}
