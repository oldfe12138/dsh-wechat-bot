import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

// `$DSH_HOME` is read when the paths module loads, so it has to be set first.
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-settings-'))
process.env.DSH_HOME = home

const settingsModule = await import('../src/state/settings.js')
const {
  ensureSettingsFile,
  filterSettings,
  loadSettings,
  parseSettings,
  renderSettings,
  stripJsonComments,
  writeSettings,
  LEGACY_SETTINGS_FILE,
  SETTINGS_FILE,
} = settingsModule
const { Config } = await import('../src/config.js')

const reset = async () => {
  await fs.rm(SETTINGS_FILE, { force: true })
  await fs.rm(`${LEGACY_SETTINGS_FILE}.bak`, { force: true })
  await fs.rm(LEGACY_SETTINGS_FILE, { force: true })
}

test('comments and trailing commas are stripped without touching strings', () => {
  const text = `{
    // a line comment
    "approvalMode": "ask", /* a block comment */
    "cwd": "C:\\\\a//b",
    "sendFiles": true,
  }`
  const value = parseSettings(text)
  assert.equal(value.approvalMode, 'ask')
  assert.equal(value.cwd, 'C:\\a//b', 'a // inside a string is data, not a comment')
  assert.equal(value.sendFiles, true)
  assert.equal(stripJsonComments('{"a": "x/*y*/"}').includes('/*'), true)
})

test('a non-object document is rejected rather than half-read', () => {
  assert.throws(() => parseSettings('[1, 2]'), /JSON object/)
  assert.throws(() => parseSettings('42'), /JSON object/)
})

test('the rendered file explains every key, including the ones with a note', () => {
  const text = renderSettings(Config({}))
  assert.match(text, /^\/\/ DSH 微信插件配置/m)
  assert.ok(text.includes(SETTINGS_FILE), 'the header states the path it lives at')
  for (const key of Object.keys(Config.dict)) {
    assert.ok(text.includes(`"${key}"`), `${key} is present`)
    assert.ok(new RegExp(`^\\s*// .*${key}`, 'm').test(text), `${key} has a heading`)
  }
  assert.match(text, /\/\/ 审批策略/, 'the approval key carries a Chinese explanation')
  assert.match(text, /\/\/ 默认：/, 'and its default')
})

test('a wrong type or an unknown key is dropped, with the reason kept', async () => {
  await reset()
  const { values, problems } = filterSettings({ approvalMode: 'sometimes', sendFiles: 'yes', nope: 1, cwd: 'C:\\x' })
  assert.deepEqual(values, { cwd: 'C:\\x' })
  assert.equal(problems.length, 3)
  assert.ok(problems.some((problem) => problem.includes('approvalMode')))
  assert.ok(problems.some((problem) => problem.includes('sendFiles')))
  assert.ok(problems.some((problem) => problem.includes('nope')))
})

test('a corrupt file degrades to defaults instead of failing the plugin', async () => {
  await reset()
  await fs.mkdir(path.dirname(SETTINGS_FILE), { recursive: true })
  await fs.writeFile(SETTINGS_FILE, '{ this is not json', 'utf8')
  const values = await loadSettings()
  assert.deepEqual(values, {}, 'nothing is trusted from a file that does not parse')
  // `lastProblems` is a live binding: a destructured copy would be the empty array from
  // import time, so it is read off the namespace.
  assert.equal(settingsModule.lastProblems.length, 1)
  assert.match(settingsModule.lastProblems[0], /could not be parsed/)
})

test('hand edits survive a rewrite, and comments are re-emitted', async () => {
  await reset()
  await writeSettings({ approvalMode: 'all' })
  const first = await fs.readFile(SETTINGS_FILE, 'utf8')

  // The operator edits the file by hand: a new value, a comment of their own, a new key.
  const edited = first
    .replace('"approvalMode": "all"', '"approvalMode": "ask"')
    .replace('//\n// 文件路径', '// my own note\n//\n// 文件路径')
    .replace('"maxMessageLength": 1500', '"maxMessageLength": 900')
  await fs.writeFile(SETTINGS_FILE, edited, 'utf8')

  const loaded = await loadSettings()
  assert.equal(loaded.approvalMode, 'ask')
  assert.equal(loaded.maxMessageLength, 900)

  await writeSettings({ sendFiles: false })
  const second = await fs.readFile(SETTINGS_FILE, 'utf8')
  assert.equal(second.includes('my own note'), false, 'the file is re-rendered from the schema, so ad-hoc notes go')
  assert.match(second, /\/\/ 审批策略/, 'the generated notes are still there')
  assert.ok(second.includes('"approvalMode": "ask"'), 'hand-edited values are kept')
  assert.ok(second.includes('"maxMessageLength": 900'))
  assert.ok(second.includes('"sendFiles": false'))
  assert.equal(JSON.parse(stripJsonComments(second)).sendFiles, false)
})

test('a legacy config.json is read once and moved aside', async () => {
  await reset()
  await fs.writeFile(LEGACY_SETTINGS_FILE, JSON.stringify({ approvalMode: 'allow-readonly' }), 'utf8')
  const values = await loadSettings()
  assert.equal(values.approvalMode, 'allow-readonly', 'a 0.5 file keeps working')

  await writeSettings({ sendFiles: false })
  assert.equal(
    await fs.access(LEGACY_SETTINGS_FILE).then(() => true, () => false),
    false,
    'the old file is renamed so it cannot shadow the new one',
  )
  assert.equal(await fs.access(`${LEGACY_SETTINGS_FILE}.bak`).then(() => true, () => false), true)
  const merged = await loadSettings()
  assert.equal(merged.sendFiles, false)
  assert.equal(merged.approvalMode, 'allow-readonly', 'writing does not lose what the old file said')
})

test('the first start seeds the file from the config the profile passed', async () => {
  await reset()
  const created = await ensureSettingsFile(Config({ enabled: false, approvalSurface: 'wechat' }))
  assert.equal(created, true)
  const values = await loadSettings()
  assert.equal(values.enabled, false, 'a loader-level `enabled: false` is not undone by writing the file')
  assert.equal(values.approvalSurface, 'wechat')

  const again = await ensureSettingsFile(Config({ enabled: true }))
  assert.equal(again, false, 'an existing file is never rewritten')
  assert.equal((await loadSettings()).enabled, false)
})
