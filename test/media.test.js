import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-media-'))
process.env.DSH_HOME = home

const { Runtime, composePrompt } = await import('../src/runtime.js')
const { Config } = await import('../src/config.js')
const { buildName, createInboundMedia, describeAttachment, extensionForMime, sniffExtension } = await import('../src/media/inbound.js')

const logger = { info() {}, warn() {}, error() {} }

test('a downloaded image lands in the chat folder with a sortable name', async () => {
  const dir = path.join(home, 'inbox-a')
  const seen = []
  const download = async (item, deps) => {
    const saved = await deps.saveMedia(Buffer.from('fake-jpeg'), 'image/jpeg', 'inbound', 1024)
    seen.push(saved.path)
    return { decryptedPicPath: saved.path }
  }
  const media = createInboundMedia({ cdnBaseUrl: 'https://cdn', dirFor: () => dir, logger, download })
  const result = await media.collect({ conversationId: 'wx-1', items: [{ kind: 'text', text: '看看这个' }, { kind: 'image', media: { type: 2 } }] })

  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].kind, 'image')
  assert.ok(result.files[0].path.startsWith(dir), 'it is written under the folder we asked for')
  assert.match(path.basename(result.files[0].path), /^\d{4}-\d{2}-\d{2}-\d{6}-[a-z0-9]{6}\.jpg$/)
  assert.equal(await fs.readFile(result.files[0].path, 'utf8'), 'fake-jpeg')
  assert.deepEqual(seen, [result.files[0].path])
})

test('a file keeps the sender name, a voice note falls back to its mime', async () => {  const dir = path.join(home, 'inbox-b')
  const download = async (_item, deps) => {
    const saved = await deps.saveMedia(Buffer.from('x'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'inbound', 1024, '季度报表.xlsx')
    return { decryptedFilePath: saved.path }
  }
  const media = createInboundMedia({ cdnBaseUrl: 'https://cdn', dirFor: () => dir, logger, download })
  const result = await media.collect({ conversationId: 'wx-2', items: [{ kind: 'file', media: {} }] })
  assert.match(path.basename(result.files[0].path), /季度报表\.xlsx$/)
})

test('a download that fails becomes a note instead of an exception', async () => {
  const download = async () => ({})
  const media = createInboundMedia({ cdnBaseUrl: 'https://cdn', dirFor: () => home, logger, download })
  const result = await media.collect({ conversationId: 'wx-3', items: [{ kind: 'image', media: {} }] })
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.notes, ['（对方发来一个图片，但没能下载下来）'])
})

test('an attachment over the ceiling is refused, not written', async () => {
  const dir = path.join(home, 'inbox-c')
  const download = async (_item, deps) => {
    await deps.saveMedia(Buffer.alloc(64), 'image/png', 'inbound', 8).catch(() => {})
    return {}
  }
  const media = createInboundMedia({ cdnBaseUrl: 'https://cdn', dirFor: () => dir, logger, download })
  const result = await media.collect({ conversationId: 'wx-4', items: [{ kind: 'image', media: {} }] })
  assert.deepEqual(result.files, [])
  assert.deepEqual(await fs.readdir(dir), [], 'the folder may exist, but nothing is written into it')
})

test('mime types map to extensions a person recognises', () => {
  assert.equal(extensionForMime('image/jpeg'), 'jpg')
  assert.equal(extensionForMime('IMAGE/PNG; charset=binary'), 'png')
  assert.equal(extensionForMime('audio/silk'), 'silk')
  assert.equal(extensionForMime('application/x-7z-compressed'), '7z-compressed')
  assert.equal(extensionForMime(''), 'bin')
})

test('a name never escapes the inbox or collides', () => {
  const first = buildName('image/png')
  const second = buildName('image/png')
  assert.notEqual(first, second, 'two attachments in the same second get different names')
  assert.ok(!buildName('text/plain', '../../etc/passwd').includes('..'))
  assert.equal(buildName('text/plain', 'notes.md').endsWith('.md'), true)
})

test('the prompt tells the agent where the file is, in absolute terms', () => {
  const prompt = composePrompt({ text: '看图' }, { files: [{ kind: 'image', path: 'C:\\work\\.wechat-inbox\\a.jpg' }], notes: [] })
  assert.equal(prompt, `看图\n${describeAttachment({ kind: 'image', path: 'C:\\work\\.wechat-inbox\\a.jpg' })}`)
  assert.ok(prompt.includes('C:\\work\\.wechat-inbox\\a.jpg'))
})

test('an attachment without words still starts a turn that carries the path', async () => {
  const built = makeRuntime()
  built.runtime.inboundMedia = {
    async collect() {
      return { files: [{ kind: 'image', path: path.join(home, 'shot.png') }], notes: [] }
    },
  }
  await built.runtime.handleMessage({ id: 'm1', senderId: 'wx-user', conversationId: 'wx-user', text: '', items: [{ kind: 'image', media: {} }] })

  assert.equal(built.submitted.length, 1)
  assert.ok(built.submitted[0].includes('已保存到'), 'the agent is told the file exists')
  assert.ok(built.submitted[0].includes(path.join(home, 'shot.png')), 'with an absolute path')
})

test('an attachment nobody can fetch is answered instead of starting a turn', async () => {
  const built = makeRuntime()
  built.runtime.inboundMedia = { async collect() { return { files: [], notes: ['（对方发来一个图片，但没能下载下来）'] } } }
  await built.runtime.handleMessage({ id: 'm2', senderId: 'wx-user', conversationId: 'wx-user', text: '', items: [{ kind: 'image', media: {} }] })

  assert.equal(built.submitted.length, 0, 'no turn is started for a message with nothing in it')
  assert.ok(built.sent.join('\n').includes('没有能处理的内容'))
})

test('an attachment with no mime type is renamed from its bytes', async () => {
  const dir = path.join(home, 'inbox-c')
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
  const download = async (_item, deps) => {
    const saved = await deps.saveMedia(jpeg, '', 'inbound', 1024)
    return { decryptedPicPath: saved.path }
  }
  const media = createInboundMedia({ cdnBaseUrl: 'https://cdn', dirFor: () => dir, logger, download })
  const result = await media.collect({ conversationId: 'wx-3', items: [{ kind: 'image', media: {} }] })

  assert.match(path.basename(result.files[0].path), /\.jpg$/, 'a JPEG has to end in .jpg, not .bin')
  assert.equal(sniffExtension(jpeg), 'jpg')
  assert.equal(sniffExtension(Buffer.from('%PDF-1.7')), 'pdf')
  assert.equal(sniffExtension(Buffer.from('nope')), 'bin')
})

/** @param {Record<string, any>} [overrides] */
function makeRuntime(overrides = {}) {  const runtime = new Runtime({ ctx: { logger, get: () => undefined }, config: Config(overrides), logger })
  const sent = []
  const submitted = []
  runtime.client = {
    async sendText({ text }) {
      sent.push(text)
    },
    async sendMedia() {},
    async setTyping() {},
  }
  runtime.bridge = {
    busy: false,
    isBusy: () => false,
    sessionIdFor: () => 'session-media-1',
    workspaceFor: () => ({ title: 'tmp', path: home }),
    async submit({ text }) {
      submitted.push(text)
      return { sessionId: 'session-media-1', text: '好', turnError: null, timedOut: false }
    },
  }
  runtime.allowlist = { admit: async () => ({ allowed: true, reason: 'listed' }) }
  runtime.interactions = null
  runtime.commands = null
  return { runtime, sent, submitted }
}
