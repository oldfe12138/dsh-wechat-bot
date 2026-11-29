import test from 'node:test'
import assert from 'node:assert/strict'
import {
  InteractionRouter,
  formatApproval,
  formatQuestion,
  parseChoices,
  parseDecision,
} from '../src/bridge/interactions.js'

const silent = { debug() {}, info() {}, warn() {}, error() {} }

test('a refusal is never read as a grant', () => {
  // "不允许" contains "允许": scanning for grants first would approve the one
  // decision the user most wanted to refuse.
  assert.equal(parseDecision('不允许'), 'deny')
  assert.equal(parseDecision('不要'), 'deny')
  assert.equal(parseDecision('拒绝'), 'deny')
})

test('short answers, numbered answers and leading words all count', () => {
  assert.equal(parseDecision('1'), 'allow')
  assert.equal(parseDecision('2'), 'deny')
  assert.equal(parseDecision('允许'), 'allow')
  assert.equal(parseDecision('可以，这次只读'), 'allow')
  assert.equal(parseDecision('拒绝，别动生产库'), 'deny')
  assert.equal(parseDecision('y'), 'allow')
  assert.equal(parseDecision('no'), 'deny')
})

test('a normal request is not mistaken for a decision', () => {
  assert.equal(parseDecision('帮我看一下 build 为什么挂了'), undefined)
  assert.equal(parseDecision(''), undefined)
  assert.equal(parseDecision(undefined), undefined)
})

test('question answers accept numbering, several picks, and free text', () => {
  const question = { id: 'q', question: '选一个', options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] }
  assert.deepEqual(parseChoices('2', question), { selected: ['b'] })
  assert.deepEqual(parseChoices('1,3', question), { selected: ['a'] })
  assert.deepEqual(parseChoices('2，3', { ...question, multi_select: true }), { selected: ['b', 'c'] })
  assert.deepEqual(parseChoices('都行，你决定', question), { selected: [], custom: '都行，你决定' })
  assert.deepEqual(parseChoices('9', question), { selected: [], custom: '9' })
  assert.deepEqual(parseChoices('随便说点什么', { id: 'q2', question: '?' }), { selected: [], custom: '随便说点什么' })
})

test('the approval prompt names the tool, the reason and how to answer', () => {
  const text = formatApproval({ toolName: 'bash', reason: 'git push to origin', command: 'git push' }, 600000)
  assert.match(text, /bash/)
  assert.match(text, /git push to origin/)
  assert.match(text, /回复 1 允许一次，2 拒绝/)
  assert.match(text, /600 秒/)
})

test('the question prompt numbers the options and respects multi-select', () => {
  const text = formatQuestion(
    { id: 'q', question: '用哪个模型？', options: [{ label: 'flash' }, { label: 'pro', description: '更慢更贵' }] },
    { index: 0, total: 1 },
  )
  assert.match(text, /用哪个模型？/)
  assert.match(text, /1\. flash/)
  assert.match(text, /2\. pro — 更慢更贵/)
  assert.match(text, /回复编号/)
})

test('approval resolves to allowed-once when the user answers 1', async () => {
  const sent = []
  const router = new InteractionRouter({ sendText: async (text, conversationId) => void sent.push([conversationId, text]), logger: silent })
  const pending = router.requestApproval({ conversationId: 'wx-1', toolName: 'bash', reason: 'rm -rf build', timeoutMs: 5000 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(router.answer('wx-1', '1'), true)
  assert.equal(await pending, 'allowed-once')
  assert.equal(sent.length, 1)
})

test('an unrecognised reply re-asks instead of being swallowed', async () => {
  const sent = []
  const router = new InteractionRouter({ sendText: async (text, conversationId) => void sent.push([conversationId, text]), logger: silent })
  const pending = router.requestApproval({ conversationId: 'wx-2', toolName: 'bash', timeoutMs: 5000 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(router.answer('wx-2', '这是给我自己看的一条备忘'), true)
  assert.equal(sent.length, 2)
  assert.match(sent[1][1], /没看懂/)
  router.answer('wx-2', '2')
  assert.equal(await pending, 'rejected')
})

test('a prompt that nobody answers fails closed', async () => {
  const router = new InteractionRouter({ sendText: async () => {}, logger: silent })
  const outcome = await router.requestApproval({ conversationId: 'wx-3', toolName: 'bash', timeoutMs: 20 })
  assert.equal(outcome, 'rejected')
})

test('a newer prompt replaces the parked one, and the old one is refused', async () => {
  const router = new InteractionRouter({ sendText: async () => {}, logger: silent })
  const first = router.requestApproval({ conversationId: 'wx-4', toolName: 'bash', timeoutMs: 5000 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const second = router.requestApproval({ conversationId: 'wx-4', toolName: 'write', timeoutMs: 5000 })
  assert.equal(await first, 'rejected')
  await new Promise((resolve) => setTimeout(resolve, 10))
  router.answer('wx-4', '1')
  assert.equal(await second, 'allowed-once')
})

test('an aborted request settles immediately so the turn can be cancelled', async () => {
  const router = new InteractionRouter({ sendText: async () => {}, logger: silent })
  const controller = new AbortController()
  const pending = router.requestApproval({ conversationId: 'wx-5', toolName: 'bash', timeoutMs: 60000, signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort()
  assert.equal(await pending, 'rejected')
})

test('questions are asked in order and collected by id', async () => {
  const sent = []
  const router = new InteractionRouter({ sendText: async (text, conversationId) => void sent.push(text), logger: silent })
  const pending = router.requestQuestions({
    conversationId: 'wx-6',
    timeoutMs: 5000,
    questions: [
      { id: 'mode', question: '选模式', options: [{ label: '快' }, { label: '稳' }] },
      { id: 'note', question: '还有别的要求吗' },
    ],
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  router.answer('wx-6', '2')
  await new Promise((resolve) => setTimeout(resolve, 10))
  router.answer('wx-6', '顺便跑一下测试')
  const result = await pending
  assert.deepEqual(result, {
    answers: [
      { id: 'mode', selected: ['稳'] },
      { id: 'note', selected: [], custom: '顺便跑一下测试' },
    ],
  })
  assert.equal(sent.length, 2)
  assert.match(sent[0], /问题 1\/2/)
  assert.match(sent[1], /问题 2\/2/)
})

test('a question nobody answers rejects so the tool call errors out', async () => {
  const router = new InteractionRouter({ sendText: async () => {}, logger: silent })
  await assert.rejects(
    () => router.requestQuestions({ conversationId: 'wx-7', timeoutMs: 20, questions: [{ id: 'q', question: '?' }] }),
    /did not answer in time/,
  )
})

test('stopping the plugin resolves every parked prompt', async () => {
  const router = new InteractionRouter({ sendText: async () => {}, logger: silent })
  const pending = router.requestApproval({ conversationId: 'wx-8', toolName: 'bash', timeoutMs: 60000 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  router.cancelAll()
  assert.equal(await pending, 'rejected')
})

// The host races the decision against the request signal, so an already-aborted signal
// means the turn is gone. Sending the prompt anyway is what put a dead question on the
// phone and made the user's "1" look ignored.
test('a request that was cancelled before it started never reaches the phone', async () => {
  const sent = []
  const router = new InteractionRouter({ sendText: async (text) => void sent.push(text), logger: silent })
  const controller = new AbortController()
  controller.abort()
  const outcome = await router.requestApproval({ conversationId: 'wx-9', toolName: 'bash', timeoutMs: 60000, signal: controller.signal })
  assert.equal(outcome, 'rejected')
  assert.equal(sent.length, 0)
  assert.equal(router.pendingFor('wx-9'), undefined)
})

// The scheduler uses this to let the answer jump ahead of the turn that asked: the
// prompt is sent from inside that turn, so waiting for it to finish means waiting for
// the thing that is waiting for the answer.
test('a parked prompt is visible to the queue, and gone once answered', async () => {
  const router = new InteractionRouter({ sendText: async () => {}, logger: silent })
  assert.equal(router.hasPending('wx-13'), false)
  const pending = router.requestApproval({ conversationId: 'wx-13', toolName: 'pwsh', timeoutMs: 60000 })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(router.hasPending('wx-13'), true)
  assert.equal(router.hasPending('wx-other'), false)
  router.answer('wx-13', '1')
  assert.equal(await pending, 'allowed-once')
  assert.equal(router.hasPending('wx-13'), false)
})

test('a bare 1 after the prompt ended is explained, not posted to the agent', async () => {
  let now = 1_000
  const router = new InteractionRouter({ sendText: async () => {}, logger: silent, now: () => now })
  const pending = router.requestApproval({ conversationId: 'wx-10', toolName: 'pwsh', timeoutMs: 60000 })
  await new Promise((resolve) => setTimeout(resolve, 5))
  router.answer('wx-10', '2')
  assert.equal(await pending, 'rejected')

  now = 31_000
  const hint = router.noPendingHint('wx-10', '1')
  assert.match(hint, /没有等待确认的请求/)
  assert.match(hint, /拒绝/)
  assert.match(hint, /30 秒前/)
  // Only the numbered forms are intercepted: "好" and "ok" are ordinary chat words.
  assert.equal(router.noPendingHint('wx-10', '好'), null)
  assert.equal(router.noPendingHint('wx-10', '看一下这个 bug'), null)
})

test('a prompt answered on the desktop stops swallowing the phone reply', async () => {
  const router = new InteractionRouter({ sendText: async () => {}, logger: silent })
  const pending = router.requestApproval({ conversationId: 'wx-11', toolName: 'bash', timeoutMs: 60000 })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(router.cancel('wx-11', 'answered on the desktop'), true)
  assert.equal(await pending, 'rejected')
  assert.equal(router.answer('wx-11', '1'), false)
  assert.equal(router.cancel('wx-11'), false)
})
