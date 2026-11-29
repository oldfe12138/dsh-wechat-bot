import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

// `paths.js` resolves the state root when it is imported, so the temporary home
// has to exist first.
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-client-'))
process.env.DSH_HOME = home

const { ILinkClient, SessionRejectedError, ServerRefusedError } = await import('../src/transport/client.js')
const { MessageItemType, MessageState, MessageType } = await import('../vendor/openclaw-weixin/api/types.js')

const account = { accountId: 'acc_1', token: 'secret-token', baseUrl: 'https://example.test', userId: 'bot_1' }

/** A transport double: records calls, replays scripted responses. */
function fakeApi(responses = {}) {
  const calls = []
  const queue = responses.getUpdates ?? []
  return {
    calls,
    async getUpdates(params) {
      calls.push(['getUpdates', params])
      const next = queue.length > 1 ? queue.shift() : queue[0]
      return next ?? { ret: 0, msgs: [], get_updates_buf: '' }
    },
    async sendMessage(params) {
      calls.push(['sendMessage', params])
      return { ret: 0, message_id: 'srv_1' }
    },
    async notifyStart() {
      calls.push(['notifyStart'])
      return {}
    },
    async notifyStop() {
      calls.push(['notifyStop'])
      return {}
    },
    async getConfig() {
      calls.push(['getConfig'])
      return { typing_ticket: 'ticket_1' }
    },
    async sendTyping(params) {
      calls.push(['sendTyping', params])
    },
  }
}

/** @param {string} text */
function textMessage(id, text) {
  return {
    message_id: id,
    from_user_id: 'wxid_human',
    message_type: MessageType.USER,
    message_state: MessageState.FINISH,
    group_id: '',
    context_token: 'ctx',
    item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
  }
}

test('a poll hands normalised messages over and persists the cursor', async () => {
  const api = fakeApi({ getUpdates: [{ ret: 0, msgs: [textMessage('m1', 'hello')], get_updates_buf: 'cursor-1' }] })
  const received = []
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: (m) => received.push(m) })

  const count = await client.pollOnce()
  assert.equal(count, 1)
  assert.equal(received[0].text, 'hello')
  assert.equal(await fs.readFile(path.join(home, 'dsh-wechat', 'sync', 'acc_1.buf'), 'utf8'), 'cursor-1')
})

test('the same message id is only delivered once', async () => {
  const api = fakeApi({ getUpdates: [{ ret: 0, msgs: [textMessage('m1', 'hello')], get_updates_buf: 'c' }] })
  const received = []
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: (m) => received.push(m) })
  await client.pollOnce()
  await client.pollOnce()
  assert.equal(received.length, 1)
})

test('an expired session is fatal, and is detected without a ret field', async () => {
  const api = fakeApi({ getUpdates: [{ errcode: -14, errmsg: 'session timeout' }] })
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: () => {} })
  await assert.rejects(() => client.pollOnce(), (error) => {
    assert.ok(error instanceof SessionRejectedError)
    assert.equal(error.sessionExpired, true)
    return true
  })
})

test('a non-zero ret is a refusal, not a network error', async () => {
  const api = fakeApi({ getUpdates: [{ ret: 1001, errmsg: 'nope' }] })
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: () => {} })
  await assert.rejects(() => client.pollOnce(), (error) => error instanceof ServerRefusedError)
})

test('an outbound message carries the bot identity and the context token', async () => {
  const api = fakeApi()
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: () => {} })
  await client.sendText({ conversationId: 'wxid_human', text: 'reply', contextToken: 'ctx' })

  const [, params] = api.calls.find(([name]) => name === 'sendMessage')
  assert.equal(params.token, 'secret-token')
  assert.equal(params.body.msg.to_user_id, 'wxid_human')
  assert.equal(params.body.msg.message_type, MessageType.BOT)
  assert.equal(params.body.msg.message_state, MessageState.FINISH)
  assert.equal(params.body.msg.context_token, 'ctx')
  assert.deepEqual(params.body.msg.item_list, [{ type: MessageItemType.TEXT, text_item: { text: 'reply' } }])
  assert.ok(params.body.msg.client_id.startsWith('dsh-'))
})

test('a send failure surfaces instead of being swallowed', async () => {
  const api = fakeApi()
  api.sendMessage = async () => ({ errcode: -14, errmsg: 'session timeout' })
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: () => {} })
  await assert.rejects(() => client.sendText({ conversationId: 'x', text: 'y' }), SessionRejectedError)
})

test('typing is skipped when the account has no ticket, and never throws', async () => {
  const api = fakeApi()
  api.getConfig = async () => ({})
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: () => {} })
  await client.setTyping({ conversationId: 'x', contextToken: 'ctx', typing: true })
  assert.equal(api.calls.filter(([name]) => name === 'sendTyping').length, 0)
  assert.ok(client.status().lastError === null)
})

test('typing uses the fetched ticket', async () => {
  const api = fakeApi()
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: () => {} })
  await client.setTyping({ conversationId: 'x', contextToken: 'ctx', typing: true })
  const [, params] = api.calls.find(([name]) => name === 'sendTyping')
  assert.equal(params.body.typing_ticket, 'ticket_1')
  assert.equal(params.body.status, 1)
})

test('a handler that throws does not stop polling', async () => {
  const api = fakeApi({ getUpdates: [{ ret: 0, msgs: [textMessage('m1', 'a')], get_updates_buf: 'c1' }, { ret: 0, msgs: [textMessage('m2', 'b')], get_updates_buf: 'c2' }] })
  const seen = []
  const client = new ILinkClient({
    account,
    api,
    logger: silent(),
    onMessage: (m) => {
      seen.push(m.text)
      throw new Error('handler exploded')
    },
  })
  await client.pollOnce()
  await client.pollOnce()
  assert.deepEqual(seen, ['a', 'b'])
})

test('a dead session stops the loop instead of retrying forever', async () => {
  const api = fakeApi({ getUpdates: [{ errcode: -14, errmsg: 'session timeout' }] })
  const client = new ILinkClient({ account, api, logger: silent(), onMessage: () => {}, sleep: async () => {} })
  await client.start()
  assert.equal(client.state, 'expired')
  assert.equal(client.status().needsRelogin, true)
  // Exactly one poll: a dead token must not be hammered.
  assert.equal(api.calls.filter(([name]) => name === 'getUpdates').length, 1)
})

test('repeated network failures back off and then stall with a reason', async () => {
  const api = fakeApi()
  api.getUpdates = async () => {
    throw new Error('getUpdates: fetch failed')
  }
  const waits = []
  const client = new ILinkClient({
    account,
    api,
    logger: silent(),
    onMessage: () => {},
    sleep: async (ms) => {
      waits.push(ms)
    },
  })
  await client.start()
  assert.equal(client.state, 'stalled')
  assert.equal(client.status().stalled, true)
  assert.match(client.status().lastError ?? '', /fetch failed/)
  // Quick retries first, then growing waits — never a tight loop.
  assert.equal(waits.length, 7)
  assert.ok(waits[0] <= waits[waits.length - 1], 'the wait grows')
  assert.ok(waits[0] < 5_000, 'the first retry is quick')
})

test('a file send goes through the vendored uploader with the account token', async () => {
  const api = fakeApi()
  /** @type {any[]} */
  const uploaded = []
  const client = new ILinkClient({
    account,
    api,
    logger: silent(),
    onMessage: () => {},
    sendIntervalMs: 1,
    sendJitter: 0,
    sendMediaFile: async (params) => {
      uploaded.push(params)
      return { messageId: 'client_1' }
    },
  })
  await client.sendMedia({ filePath: 'C:\\tmp\\a.txt', conversationId: 'wx-1', contextToken: 'ct-1', caption: '文件：a.txt' })
  const [call] = uploaded
  assert.equal(call.filePath, 'C:\\tmp\\a.txt')
  assert.equal(call.to, 'wx-1')
  assert.equal(call.text, '文件：a.txt')
  assert.equal(call.opts.token, 'secret-token')
  assert.equal(call.opts.baseUrl, 'https://example.test')
  assert.equal(call.opts.contextToken, 'ct-1', 'the reply token keeps the file inside the chat')
  assert.match(call.cdnBaseUrl, /cdn\.weixin\.qq\.com/)
  assert.equal(client.pacer.used, 1, 'a file counts against the send budget')

  // An empty caption is dropped rather than sent as a blank line above the file.
  await client.sendMedia({ filePath: 'C:\\tmp\\b.txt', conversationId: 'wx-1', caption: '  ' })
  assert.equal(uploaded[1].text, undefined)
})

/** A logger that keeps the output quiet. */
function silent() {
  return { info: () => {}, warn: () => {}, error: () => {} }
}
