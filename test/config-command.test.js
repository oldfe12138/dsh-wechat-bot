import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-config-'))
process.env.DSH_HOME = home

const { Runtime, formatSettingValue } = await import('../src/runtime.js')
const { Config } = await import('../src/config.js')
const { createAllowlist } = await import('../src/security/allowlist.js')
const { SETTINGS_FILE, loadSettings } = await import('../src/state/settings.js')

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** @param {Record<string, any>} [overrides] */
function makeRuntime(overrides = {}) {
  const runtime = new Runtime({ ctx: {}, config: Config({ ...overrides }), logger: silent })
  runtime.allowlist = createAllowlist({ allowed: runtime.config.allowedSenders })
  return runtime
}

test('the list shows every key with its value and marks what is not default', async () => {
  const runtime = makeRuntime({ approvalMode: 'all', maxMessageLength: 2_000 })
  const text = await runtime.configCommand('wx-1', '')
  assert.ok(text.includes('approvalMode = all *'), 'a changed value is starred')
  assert.ok(text.includes('maxMessageLength = 2000 *'))
  assert.ok(text.includes('sendFiles = true · 回传文件'), 'defaults are listed without a star')
  assert.ok(text.includes('/config <键> <值>'))
})

test('one key shows its description, default and whether it applies live', async () => {
  const runtime = makeRuntime()
  const text = await runtime.configCommand('wx-1', 'approvalMode')
  assert.ok(text.includes('默认：ask'))
  assert.ok(text.includes('ask: every tool needs a reply'))
  assert.ok(text.includes('改完立即生效。'))
  const slow = await runtime.configCommand('wx-1', 'sendIntervalMs')
  assert.ok(slow.includes('改完要重载插件才生效。'))
})

test('a write reaches the instance and the settings file', async () => {
  const runtime = makeRuntime()
  const reply = await runtime.configCommand('wx-1', 'approvalMode allow-readonly')
  assert.equal(runtime.config.approvalMode, 'allow-readonly')
  assert.ok(reply.includes('已生效'))
  const saved = await loadSettings()
  assert.equal(saved.approvalMode, 'allow-readonly')
  // The file keeps its comments, so it is JSONC: read it back through the same parser.
  const text = await fs.readFile(SETTINGS_FILE, 'utf8')
  assert.match(text, /\/\/ 审批策略/, 'the rewritten file still documents each key')
  assert.ok(text.includes('"approvalMode": "allow-readonly"'))
})

test('numbers keep their schema bounds and a bad value changes nothing', async () => {
  const runtime = makeRuntime()
  const tooSmall = await runtime.configCommand('wx-1', 'maxMessageLength 50')
  assert.ok(tooSmall.startsWith('改不了：'), tooSmall)
  assert.equal(runtime.config.maxMessageLength, 1_500)
  const notANumber = await runtime.configCommand('wx-1', 'maxMessageLength much')
  assert.ok(notANumber.includes('要一个数字'))
})

test('a union only accepts the values the schema lists', async () => {
  const runtime = makeRuntime()
  const reply = await runtime.configCommand('wx-1', 'approvalSurface sometimes')
  assert.ok(reply.includes('只能是：both / wechat / desktop'), reply)
  assert.equal(runtime.config.approvalSurface, 'both')
})

test('booleans accept the words people actually type', async () => {
  const runtime = makeRuntime()
  await runtime.configCommand('wx-1', 'queueAsk 关')
  assert.equal(runtime.config.queueAsk, false)
  await runtime.configCommand('wx-1', 'queueAsk 开')
  assert.equal(runtime.config.queueAsk, true)
  const wrong = await runtime.configCommand('wx-1', 'queueAsk maybe')
  assert.ok(wrong.includes('要 true 或 false'))
})

test('the allowlist in force follows an edit instead of waiting for a reload', async () => {
  const runtime = makeRuntime()
  await runtime.configCommand('wx-1', 'allowedSenders a@im.wechat，b@im.wechat')
  assert.deepEqual(runtime.config.allowedSenders, ['b@im.wechat'], 'a second id replaces the first')
  assert.equal(runtime.allowlist.has('a@im.wechat'), false, 'the old owner loses access')
  assert.equal(runtime.allowlist.has('b@im.wechat'), true)
  await runtime.configCommand('wx-1', 'allowedSenders c@im.wechat')
  assert.equal(runtime.allowlist.has('b@im.wechat'), false, 'changing hands takes effect too')
  assert.equal(runtime.allowlist.has('c@im.wechat'), true)
})

test('a pairing code with spaces survives, and an unknown key is refused', async () => {
  const runtime = makeRuntime()
  const reply = await runtime.configCommand('wx-1', 'pairingCode hello there')
  assert.ok(reply.includes('已生效'))
  assert.equal(runtime.config.pairingCode, 'hello there')
  const unknown = await runtime.configCommand('wx-1', 'nonsense 1')
  assert.ok(unknown.includes('没有「nonsense」这个配置项'))
  const typo = await runtime.configCommand('wx-1', 'approveMode all')
  assert.ok(typo.includes('没有「approveMode」这个配置项'), 'a near miss is reported, not guessed')
})

test('a new pairing code arms the live allowlist, not just the file', async () => {
  const runtime = makeRuntime()
  await runtime.configCommand('wx-1', 'pairingCode 42')
  const admission = await runtime.allowlist.admit('stranger@im.wechat', '42 你好')
  assert.equal(admission.allowed, true, 'the code set through /config must work without a reload')
  assert.equal(admission.text, '你好')
  await runtime.configCommand('wx-1', 'pairingCode')
  assert.equal(runtime.config.pairingCode, '42')
})

test('millisecond settings read in both units', () => {
  assert.equal(formatSettingValue('approvalTimeoutMs', 900_000), '900000（15m00s）')
  assert.equal(formatSettingValue('sendIntervalMs', 1_200), '1200（1s）')
  assert.equal(formatSettingValue('maxMessageLength', 1_500), '1500', 'only *Ms keys get a duration')
  assert.equal(formatSettingValue('allowedSenders', []), '（空）')
  assert.equal(formatSettingValue('typingIndicator', false), 'false')
})
