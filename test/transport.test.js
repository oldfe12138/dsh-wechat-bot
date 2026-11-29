import assert from 'node:assert/strict'
import test from 'node:test'
import { createDedupe } from '../src/transport/dedupe.js'
import { createInboundScheduler, normalizeInbound } from '../src/transport/inbound.js'

const { MessageItemType, MessageState, MessageType } = await import('../vendor/openclaw-weixin/api/types.js')

/** A raw text message as the endpoint returns it. */
function rawText({ id = 'm1', from = 'wxid_a', text = 'hi', group = '', state = MessageState.FINISH, type = MessageType.USER } = {}) {
  return {
    message_id: id,
    from_user_id: from,
    message_type: type,
    message_state: state,
    group_id: group,
    context_token: 'ctx-1',
    create_time: 1_700_000_000_000,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
  }
}

test('a private text message normalises with the sender as the conversation', () => {
  const message = normalizeInbound(rawText())
  assert.equal(message.conversationId, 'wxid_a')
  assert.equal(message.chat, 'dm')
  assert.equal(message.text, 'hi')
  assert.equal(message.contextToken, 'ctx-1')
})

test('our own bot messages are dropped, so the agent cannot answer itself', () => {
  assert.equal(normalizeInbound(rawText({ type: MessageType.BOT })), null)
})

test('a message still being generated is not treated as complete', () => {
  assert.equal(normalizeInbound(rawText({ state: MessageState.GENERATING })), null)
})

test('an empty group id is a private chat, not a group named ""', () => {
  assert.equal(normalizeInbound(rawText({ group: '' })).chat, 'dm')
})

test('a real group id routes the reply to the group', () => {
  const message = normalizeInbound(rawText({ group: 'group_1' }))
  assert.equal(message.chat, 'group')
  assert.equal(message.conversationId, 'group_1')
  assert.equal(message.senderId, 'wxid_a')
})

test('a message with no usable item is dropped rather than sent on empty', () => {
  assert.equal(normalizeInbound({ ...rawText(), item_list: [] }), null)
  assert.equal(normalizeInbound({ ...rawText(), item_list: [{ type: MessageItemType.IMAGE, image_item: {} }] }).text, '')
})

test('media items are carried through next to the text', () => {
  const message = normalizeInbound({
    ...rawText({ text: '看这个' }),
    item_list: [
      { type: MessageItemType.TEXT, text_item: { text: '看这个' } },
      { type: MessageItemType.IMAGE, image_item: { media: { full_url: 'https://x/y.png' } } },
    ],
  })
  assert.equal(message.items.length, 2)
  assert.equal(message.items[1].kind, 'image')
  assert.equal(message.text, '看这个')
})

test('the scheduler keeps per-conversation order', async () => {
  const order = []
  const scheduler = createInboundScheduler({
    handler: async (message) => {
      order.push(`start:${message.text}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
      order.push(`end:${message.text}`)
    },
  })
  scheduler.dispatch({ conversationId: 'a', text: '1' })
  scheduler.dispatch({ conversationId: 'a', text: '2' })
  await scheduler.drain()
  assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2'])
})

test('different conversations run concurrently', async () => {
  const started = []
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const scheduler = createInboundScheduler({
    handler: async (message) => {
      started.push(message.conversationId)
      if (message.conversationId === 'slow') await gate
    },
  })
  scheduler.dispatch({ conversationId: 'slow', text: 'a' })
  scheduler.dispatch({ conversationId: 'fast', text: 'b' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(started.sort(), ['fast', 'slow'])
  release()
  await scheduler.drain()
})

test('a failing handler does not poison the queue', async () => {
  const seen = []
  const errors = []
  const scheduler = createInboundScheduler({
    handler: (message) => {
      seen.push(message.text)
      if (message.text === 'boom') throw new Error('boom')
    },
    onError: (error) => errors.push(String(error)),
  })
  scheduler.dispatch({ conversationId: 'a', text: 'boom' })
  scheduler.dispatch({ conversationId: 'a', text: 'after' })
  await scheduler.drain()
  assert.deepEqual(seen, ['boom', 'after'])
  assert.equal(errors.length, 1)
})

test('a bypass message skips the queue', async () => {
  const order = []
  const scheduler = createInboundScheduler({
    handler: async (message) => {
      if (message.text === 'slow') await new Promise((resolve) => setTimeout(resolve, 20))
      order.push(message.text)
    },
    isBypass: (message) => message.text === '/cancel',
  })
  scheduler.dispatch({ conversationId: 'a', text: 'slow' })
  await scheduler.dispatch({ conversationId: 'a', text: '/cancel' })
  assert.deepEqual(order, ['/cancel'])
  await scheduler.drain()
  assert.deepEqual(order, ['/cancel', 'slow'])
})

test('an answer to a parked prompt is delivered while the turn that asked is still running', async () => {
  // The real shape of the bug: `submit()` holds the conversation's chain while it
  // awaits the reply, and the approval prompt is sent from inside that turn. If the
  // reply is queued, it is only read after the turn ends — the prompt is long gone.
  const order = []
  let parked = false
  const scheduler = createInboundScheduler({
    handler: async (message) => {
      if (message.text === 'ask') {
        parked = true
        await new Promise((resolve) => {
          // Stands in for `InteractionRouter.answer()` settling the prompt.
          setTimeout(() => {
            parked = false
            resolve()
          }, 30)
        })
        order.push('turn finished')
        return
      }
      order.push(`answer:${message.text}`)
    },
    isBypass: (message) => parked && message.text === '1',
  })
  scheduler.dispatch({ conversationId: 'a', text: 'ask' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  await scheduler.dispatch({ conversationId: 'a', text: '1' })
  await scheduler.drain()
  assert.deepEqual(order, ['answer:1', 'turn finished'])
})

test('a full queue drops the message and reports it instead of growing forever', async () => {
  const full = []
  const scheduler = createInboundScheduler({
    handler: () => new Promise(() => {}),
    maxQueuePerConversation: 1,
    onQueueFull: (key, depth) => full.push([key, depth]),
  })
  scheduler.dispatch({ conversationId: 'a', text: '1' })
  scheduler.dispatch({ conversationId: 'a', text: '2' })
  await scheduler.dispatch({ conversationId: 'a', text: '3' })
  // Both later messages are refused, and each refusal is reported once.
  assert.equal(full.length, 2)
  assert.deepEqual(full[0], ['a', 1])
})

test('the dedupe window forgets the oldest ids once it is full', () => {
  const dedupe = createDedupe({ limit: 8 })
  for (let i = 0; i < 8; i += 1) assert.equal(dedupe.check(`m${i}`), false)
  assert.equal(dedupe.check('m7'), true)
  assert.equal(dedupe.check('new'), false)
  assert.ok(dedupe.size <= 8)
  // The oldest quarter was evicted, so m0 may legitimately arrive again.
  assert.equal(dedupe.check('m0'), false)
})
