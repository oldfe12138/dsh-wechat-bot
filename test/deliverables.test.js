import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-files-'))
process.env.DSH_HOME = home

const { Runtime } = await import('../src/runtime.js')
const { Config } = await import('../src/config.js')
const { extensionFor, formatBytes, planCodeFiles, resolveSendPath, splitFences } = await import('../src/bridge/outbox.js')

const longBody = Array.from({ length: 40 }, (_, index) => `const line${index} = ${index}`).join('\n')

test('a long fenced block becomes a file, a short one stays inline', () => {
  const reply = ['先看这一段：', '```js', longBody, '```', '再看这一小段：', '```sh', 'node -v', '```'].join('\n')
  const plan = planCodeFiles(reply, { minChars: 400, stamp: '2026-11-29-2230' })
  assert.equal(plan.files.length, 1)
  assert.equal(plan.files[0].name, '2026-11-29-2230-01.js')
  assert.equal(plan.files[0].bytes, Buffer.byteLength(`${longBody}\n`, 'utf8'), 'the block keeps the newline before the closing fence')
  assert.ok(plan.text.includes('📎 代码已转成文件：2026-11-29-2230-01.js'))
  assert.ok(!plan.text.includes('line39'), 'the long body is not pasted into the chat')
  assert.ok(plan.text.includes('node -v'), 'the short block is still readable inline')
})

test('a block under the threshold is left alone even with a minChars of one', () => {
  const reply = '```py\nprint(1)\n```'
  assert.deepEqual(planCodeFiles(reply, { minChars: 0 }).files, [], 'zero disables the feature')
  assert.equal(planCodeFiles(reply, { minChars: 200 }).text, reply)
})

test('an unterminated fence stays text instead of becoming half a file', () => {
  const parts = splitFences('开口了：\n```js\nconst a = 1\n')
  assert.equal(parts.length, 1)
  assert.equal(parts[0].kind, 'text')
})

test('the fence language picks the extension', () => {
  assert.equal(extensionFor('js'), 'js')
  assert.equal(extensionFor('TypeScript title=src/a.ts'), 'ts')
  assert.equal(extensionFor('bash'), 'sh')
  assert.equal(extensionFor('powershell'), 'ps1')
  assert.equal(extensionFor(''), 'txt')
  assert.equal(extensionFor('wat'), 'txt')
})

test('/send resolves relative paths against the chat workspace', () => {
  assert.deepEqual(resolveSendPath('  ""  ', '/work'), { ok: false, message: '用法：/send <文件路径>（相对路径按当前工作区算）' })
  assert.deepEqual(resolveSendPath('out/report.md', '/work'), { ok: true, path: path.resolve('/work/out/report.md') })
  assert.deepEqual(resolveSendPath('"C:\\tmp\\a.txt"', '/work'), { ok: true, path: 'C:\\tmp\\a.txt' })
})

test('sizes read the way a person would say them', () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2 KB')
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB')
})

/** @param {Record<string, any>} [overrides] */
function makeRuntime(overrides = {}, { reply = '好' } = {}) {
  const logger = { info() {}, warn() {}, error() {} }
  const runtime = new Runtime({ ctx: { logger, get: () => undefined }, config: Config(overrides), logger })
  const sent = []
  /** @type {any[]} */
  const media = []
  runtime.client = {
    async sendText({ text }) {
      sent.push(text)
    },
    async sendMedia(options) {
      media.push(options)
    },
    async setTyping() {},
  }
  runtime.bridge = {
    busy: false,
    isBusy: () => false,
    sessionIdFor: () => 'session-files-1',
    workspaceFor: () => ({ title: 'tmp', path: home }),
    async submit() {
      return { sessionId: 'session-files-1', text: reply, turnError: null, timedOut: false }
    },
  }
  runtime.allowlist = { admit: async () => ({ allowed: true, reason: 'listed' }) }
  runtime.interactions = null
  runtime.commands = null
  return { runtime, sent, media }
}

const message = (text) => ({ id: `m-${Math.random()}`, senderId: 'wx-user', conversationId: 'wx-user', text, items: [{}], contextToken: 'ct' })

test('a reply with a wall of code delivers a real file and keeps the placeholder', async () => {
  const reply = ['这一段太长了：', '```js', longBody, '```', '就这些。'].join('\n')
  const { runtime, sent, media } = makeRuntime({ codeFileMinChars: 200 }, { reply })
  await runtime.handleMessage(message('给我一段代码'))

  assert.equal(media.length, 1, 'the file is sent as a media message')
  assert.ok(media[0].filePath.startsWith(path.join(home, '.wechat-outbox')), 'it is parked in the workspace outbox')
  assert.equal(media[0].caption.startsWith('代码文件：'), true)

  const onDisk = await fs.readFile(media[0].filePath, 'utf8')
  assert.equal(onDisk, `${longBody}\n`, 'the file carries the untouched block')
  const text = sent.join('\n')
  assert.ok(text.includes('代码已转成文件'), 'the chat still says where the code went')
  assert.ok(!text.includes('line39'), 'and does not paste the body as well')
})

test('a short code block never leaves the chat', async () => {
  const reply = '```sh\nnode -v\n```'
  const { runtime, sent, media } = makeRuntime({ codeFileMinChars: 200 }, { reply })
  await runtime.handleMessage(message('跑一下'))
  assert.equal(media.length, 0)
  assert.ok(sent.join('\n').includes('node -v'))
})

test('a plain reply is sent exactly once', async () => {
  // The bridge used to send the reply and the runtime sent it again, so every
  // answer arrived twice in the chat. Only the runtime delivers.
  const { runtime, sent } = makeRuntime({}, { reply: 'ok' })
  await runtime.handleMessage(message('say ok'))
  assert.deepEqual(sent, ['ok'])
})

test('/send pushes an existing file, and explains a missing one', async () => {
  const file = path.join(home, 'report.md')
  await fs.writeFile(file, '# hi\n', 'utf8')
  const { runtime, media } = makeRuntime()

  const ok = await runtime.sendLocalFile('wx-user', 'report.md')
  assert.equal(ok, '已发送 report.md（5 B）。')
  assert.equal(media[0].filePath, file)

  const missing = await runtime.sendLocalFile('wx-user', 'nope.md')
  assert.ok(missing.startsWith('找不到这个文件：'))
  assert.equal(media.length, 1)

  const usage = await runtime.sendLocalFile('wx-user', '   ')
  assert.ok(usage.startsWith('用法：/send'))
})

test('/send refuses a file we should not push through WeChat', async () => {
  const empty = path.join(home, 'empty.txt')
  await fs.writeFile(empty, '', 'utf8')
  const { runtime } = makeRuntime()
  assert.ok((await runtime.sendLocalFile('wx-user', 'empty.txt')).startsWith('这个文件是空的'))
  assert.ok((await runtime.sendLocalFile('wx-user', home)).startsWith('这不是文件'))
})
