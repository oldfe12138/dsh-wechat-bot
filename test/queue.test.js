import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-queue-'))
process.env.DSH_HOME = home

const { Runtime, formatDuration, preview } = await import('../src/runtime.js')
const { Config } = await import('../src/config.js')

/**
 * A bridge whose turns finish only when the test says so.
 *
 * The point of this file is what the runtime does *while* a turn is running, so the
 * turn has to be controllable from outside: `finish()` resolves the pending submit.
 */
function fakeBridge() {
  /** @type {(() => void)[]} */
  const pending = []
  const submitted = []
  return {
    submitted,
    busy: false,
    isBusy() {
      return this.busy
    },
    progressOf() {
      return { elapsedMs: 130_000, pendingTools: ['pwsh'] }
    },
    sessionIdFor() {
      return 'session-queue-1'
    },
    submit({ text }) {
      submitted.push(text)
      this.busy = true
      return new Promise((resolve) => {
        pending.push(() => {
          this.busy = false
          resolve({ sessionId: 'session-queue-1', text: `答：${text}`, turnError: null, timedOut: false })
        })
      })
    },
    finish() {
      const next = pending.shift()
      if (next === undefined) throw new Error('no turn is pending')
      next()
    },
    pendingCount() {
      return pending.length
    },
  }
}

/** @param {Record<string, any>} [overrides] */
function makeRuntime(overrides = {}) {
  const logger = { info() {}, warn() {}, error() {} }
  const runtime = new Runtime({ ctx: { logger, get: () => undefined }, config: Config(overrides), logger })
  const sent = []
  runtime.client = {
    async sendText({ text }) {
      sent.push(text)
    },
    async setTyping() {},
  }
  runtime.bridge = fakeBridge()
  runtime.allowlist = { admit: async () => ({ allowed: true, reason: 'listed' }) }
  runtime.interactions = null
  runtime.commands = null
  return { runtime, sent, bridge: runtime.bridge }
}

/** @param {string} text */
function message(text) {
  return { id: `m-${Math.random()}`, senderId: 'wx-user', conversationId: 'wx-user', text, items: [{}], contextToken: 'ct' }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('short and long durations are readable', () => {
  assert.equal(formatDuration(0), '0s')
  assert.equal(formatDuration(44_400), '44s')
  assert.equal(formatDuration(130_000), '2m10s')
  assert.equal(formatDuration(3_720_000), '1h02m')
})

test('preview collapses whitespace and truncates', () => {
  assert.equal(preview('hello   world'), 'hello world')
  assert.equal(preview('x'.repeat(60), 10), 'xxxxxxxxx…')
})

// The complaint this feature answers: a second message while the first turn ran was
// invisible until that turn finished. Now it must be acknowledged with progress and a
// question, and nothing may be submitted twice.
test('a message sent during a turn is acknowledged with progress and parked', async () => {
  const { runtime, sent, bridge } = makeRuntime()
  const first = runtime.handleMessage(message('检查一下仓库大小'))
  await sleep(20)
  assert.equal(bridge.submitted.length, 1)

  await runtime.handleMessage(message('再帮我看一下测试'))
  await sleep(20)

  const ack = sent.find((text) => text.includes('上一条还在跑'))
  assert.ok(ack, 'the second message must not be silent')
  assert.ok(ack.includes('2m10s'), 'the progress line carries the elapsed time')
  assert.ok(ack.includes('pwsh'), 'and what is running')
  assert.ok(ack.includes('回 1 排队'), 'and how to answer')
  assert.equal(bridge.submitted.length, 1, 'nothing is submitted before the answer')

  bridge.finish()
  await first
})

test('answering 1 queues the held message and runs it after the turn', async () => {
  const { runtime, sent, bridge } = makeRuntime()
  const first = runtime.handleMessage(message('任务一'))
  await sleep(20)
  await runtime.handleMessage(message('任务二'))
  await sleep(20)

  await runtime.handleMessage(message('1'))
  assert.ok(sent.some((text) => text.includes('已排队（第 1 条）')))

  bridge.finish()
  await sleep(20)
  assert.deepEqual(bridge.submitted, ['任务一', '任务二'], 'the queued message runs next, in order')
  bridge.finish()
  await first
})

test('a queued message keeps the prompt its attachments produced', async () => {
  const { runtime, bridge } = makeRuntime()
  const first = runtime.handleMessage(message('任务一'))
  await sleep(20)
  // A message with an attachment: the text shown in listings stays short, while the
  // turn itself has to carry the file path.
  await runtime.handleMessage({ ...message('看图'), prompt: '看图\n[对方发来一个图片，已保存到 C:\\work\\a.jpg]' })
  await sleep(20)
  await runtime.handleMessage(message('1'))

  bridge.finish()
  await sleep(20)
  assert.equal(bridge.submitted[1], '看图\n[对方发来一个图片，已保存到 C:\\work\\a.jpg]', 'the queued turn submits the prompt, not the caption')
  bridge.finish()
  await first
})

test('answering 2 drops the held message', async () => {  const { runtime, sent, bridge } = makeRuntime()
  const first = runtime.handleMessage(message('任务一'))
  await sleep(20)
  await runtime.handleMessage(message('任务二'))
  await sleep(20)

  await runtime.handleMessage(message('2'))
  assert.ok(sent.some((text) => text.includes('已丢掉这条')))

  bridge.finish()
  await first
  await sleep(20)
  assert.deepEqual(bridge.submitted, ['任务一'])
})

// Silence is not consent to lose the words: the question times out into the queue.
test('an unanswered question queues the message when it expires', async () => {
  const { runtime, sent, bridge } = makeRuntime({ queueAskTimeoutMs: 5_000 })
  runtime.config = { ...runtime.config, queueAskTimeoutMs: 20 }
  const first = runtime.handleMessage(message('任务一'))
  await sleep(20)
  await runtime.handleMessage(message('任务二'))
  await sleep(60)
  assert.ok(sent.some((text) => text.includes('没等到答复')))

  bridge.finish()
  await sleep(20)
  assert.deepEqual(bridge.submitted, ['任务一', '任务二'])
  bridge.finish()
  await first
})

test('queueAsk off queues straight away with an acknowledgement', async () => {
  const { runtime, sent, bridge } = makeRuntime({ queueAsk: false })
  const first = runtime.handleMessage(message('任务一'))
  await sleep(20)
  await runtime.handleMessage(message('任务二'))
  await sleep(20)

  const ack = sent.find((text) => text.includes('这条已排队'))
  assert.ok(ack, 'no question is asked, but the message is acknowledged')
  assert.ok(!ack.includes('回 1 排队'))
  assert.equal(runtime.waiting.size, 0)

  bridge.finish()
  await sleep(20)
  assert.deepEqual(bridge.submitted, ['任务一', '任务二'])
  bridge.finish()
  await first
})

test('/queue lists the queue and /drop removes one entry', async () => {
  const { runtime, bridge } = makeRuntime({ queueAsk: false })
  const first = runtime.handleMessage(message('任务一'))
  await sleep(20)
  await runtime.handleMessage(message('任务二'))
  await runtime.handleMessage(message('任务三'))
  await sleep(20)

  const summary = runtime.queueSummary('wx-user')
  assert.ok(summary.includes('排队中（2 条）'))
  assert.ok(summary.includes('1. 任务二'))
  assert.ok(summary.includes('2. 任务三'))

  assert.ok(runtime.dropQueued('wx-user', '1').includes('已撤掉第 1 条'))
  assert.equal(runtime.dropQueued('wx-user', '5').includes('没有第 5 条'), true)

  bridge.finish()
  await sleep(20)
  assert.deepEqual(bridge.submitted, ['任务一', '任务三'])
  bridge.finish()
  await first
})

// Typing a second thought while the first question is still open must not erase the
// first one: the older message is queued, the newer one takes its turn being asked about.
test('a second message during the question queues the earlier one instead of losing it', async () => {
  const { runtime, sent, bridge } = makeRuntime()
  const first = runtime.handleMessage(message('任务一'))
  await sleep(20)
  await runtime.handleMessage(message('任务二'))
  await sleep(10)
  await runtime.handleMessage(message('任务三'))
  await sleep(10)

  const carry = sent.find((text) => text.includes('刚才那条先排上了'))
  assert.ok(carry, 'the earlier message is parked, not dropped')
  assert.ok(carry.includes('第 1 条'))
  assert.ok(carry.includes('回 1 排队（第 2 条）'), 'the new message gets its own position')

  await runtime.handleMessage(message('1'))
  assert.ok(sent.some((text) => text.includes('已排队（第 2 条）')))

  bridge.finish()
  await sleep(20)
  assert.deepEqual(bridge.submitted, ['任务一', '任务二'], 'the queue drains one message at a time, in order')
  bridge.finish()
  await sleep(20)
  assert.deepEqual(bridge.submitted, ['任务一', '任务二', '任务三'])
  bridge.finish()
  await first
})

// A parked approval blocks the turn, so its answer must jump the queue; an ordinary
// task typed in the meantime must not be swallowed as "did not understand".
test('bypass covers busy chats, held messages, and prompt answers only', async () => {
  const { runtime } = makeRuntime()
  assert.equal(runtime.shouldBypass(message('/cancel')), true)
  assert.equal(runtime.shouldBypass(message('普通任务')), false, 'an idle chat keeps its place')

  runtime.inflight.add('wx-user')
  assert.equal(runtime.shouldBypass(message('普通任务')), true, 'busy chats are answered immediately')
  runtime.inflight.delete('wx-user')

  runtime.waiting.set('wx-user', { text: 'x', at: Date.now(), timer: setTimeout(() => {}, 1_000) })
  assert.equal(runtime.shouldBypass(message('随口的另一句话')), true, 'a reply to the queue question is not queued behind it')
  runtime.waiting.clear()
})
