import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wechat-bridge-'))
process.env.DSH_HOME = home

const { SessionBridge } = await import('../src/bridge/session-bridge.js')
const { loadConversations, linesFor, noteLine, rememberConversation } = await import('../src/state/conversations.js')

const silent = { info: () => {}, warn: () => {}, error: () => {} }

/**
 * A scripted stand-in for `ctx.agents`: enough of the real shape to exercise the
 * bridge without booting a model. Each followup appends the reply events the way the
 * agent loop would, one step per poll so the busy path is covered too.
 */
function createFakeAgents({ reply = 'ok', fail = null, steps = 1, title = null } = {}) {
  const sessions = new Map()
  const created = []
  const agentOptionsSeen = []
  const resumed = []
  const cancelled = []

  const makeAgent = (sessionId) => {
    const events = []
    const agent = {
      session: {
        id: sessionId,
        get seq() {
          return events.length === 0 ? 0 : events.at(-1).seq + 1
        },
        snapshotEvents(fromSeq = 0) {
          return events.filter((event) => event.seq >= fromSeq)
        },
      },
      followup() {
        events.push({ type: 'turn/start', seq: events.length, time: 0, data: {} })
        let left = steps
        const tick = () => {
          if (left > 0) {
            left -= 1
            events.push({ type: 'tool/call', seq: events.length, time: 0, data: { callId: `c${left}`, name: 'bash' } })
            setImmediate(tick)
            return
          }
          if (fail !== null) {
            events.push({ type: 'turn/end', seq: events.length, time: 0, data: { reason: { kind: 'error', error: { message: fail } } } })
            return
          }
          // The host appends its title projection once a turn gives it something to
          // name, which is the event `/list` has to pick up.
          if (title !== null) {
            events.push({ type: 'session/title', seq: events.length, time: 0, data: { title, messageSeqs: [], source: { kind: 'fallback' } } })
          }
          events.push({ type: 'assistant/message', seq: events.length, time: 0, data: { message: { content: [{ type: 'text', text: reply }] } } })
          events.push({ type: 'turn/end', seq: events.length, time: 0, data: { reason: { kind: 'completed' } } })
        }
        setImmediate(tick)
      },
      async cancel(cause) {
        cancelled.push(cause)
      },
    }
    sessions.set(sessionId, agent)
    return agent
  }

  return {
    sessions,
    created,
    agentOptionsSeen,
    resumed,
    cancelled,
    get(id) {
      return undefined
    },
    async resume(id) {
      resumed.push(id)
      return { agent: makeAgent(id), dispose: async () => {} }
    },
    async create({ sessionId, agentOptions }) {
      created.push(sessionId)
      agentOptionsSeen.push(agentOptions)
      return { agent: makeAgent(sessionId), dispose: async () => {} }
    },
  }
}

const fastSleep = () => new Promise((resolve) => setImmediate(resolve))

test('a message creates a session, sends its text and returns the reply', async () => {
  const agents = createFakeAgents({ reply: 'hello from DSH' })
  const sent = []
  const bridge = new SessionBridge({
    agents,
    config: { maxMessageLength: 1500 },
    logger: silent,
    sleep: fastSleep,
    sendText: async (text, conversationId) => sent.push({ text, conversationId }),
  })

  const result = await bridge.submit({ conversationId: 'wx-1', text: 'hi' })
  assert.equal(result.text, 'hello from DSH')
  assert.equal(agents.created.length, 1)
  // Delivery belongs to the runtime (one place does flatten/chunk/attach), so the
  // bridge must not send the reply itself or every answer arrives twice.
  assert.deepEqual(sent, [])
  // The mapping is durable, which is what lets a restart resume instead of fork.
  assert.equal(loadConversations().conversations['wx-1'].sessionId, agents.created[0])
  await bridge.dispose()
})

test('a finished turn records the session title for /list', async () => {
  const agents = createFakeAgents({ title: '写个周报脚本' })
  const bridge = new SessionBridge({ agents, config: {}, logger: silent, sleep: fastSleep, sendText: async () => {} })
  await bridge.submit({ conversationId: 'wx-title', text: '帮我写个周报脚本' })
  const line = linesFor('wx-title')[0]
  assert.equal(line.title, '写个周报脚本')
  assert.equal(line.turns, 1)
  await bridge.dispose()
})

test('the title comes from the host service when it exposes one', async () => {
  const agents = createFakeAgents()
  const bridge = new SessionBridge({
    agents,
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
    sessionTitle: () => ({ get: () => ({ title: '宿主给的名字' }) }),
  })
  await bridge.submit({ conversationId: 'wx-title-svc', text: 'hi' })
  assert.equal(linesFor('wx-title-svc')[0].title, '宿主给的名字')
  await bridge.dispose()
})

test('a session that never ran a turn is not counted as a line', async () => {
  const agents = createFakeAgents({ title: '真聊过' })
  const bridge = new SessionBridge({ agents, config: {}, logger: silent, sleep: fastSleep, sendText: async () => {} })
  await bridge.submit({ conversationId: 'wx-prune', text: 'hi' })
  // Starting a new line before saying anything leaves an empty session behind: it
  // must not appear in `/list` as if it were a conversation the user could return to.
  await bridge.startNew('wx-prune')
  const lines = linesFor('wx-prune')
  assert.equal(lines.length, 1, `expected one line, got ${JSON.stringify(lines)}`)
  assert.equal(lines[0].title, '真聊过')
  await bridge.dispose()
})

test('the second message in the same conversation reuses the live session', async () => {  const agents = createFakeAgents()
  const bridge = new SessionBridge({
    agents,
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })
  await bridge.submit({ conversationId: 'wx-2', text: 'one' })
  await bridge.submit({ conversationId: 'wx-2', text: 'two' })
  assert.equal(agents.created.length, 1)
  await bridge.dispose()
})

test('two conversations run on separate sessions', async () => {
  const agents = createFakeAgents()
  const bridge = new SessionBridge({ agents, config: {}, logger: silent, sleep: fastSleep, sendText: async () => {} })
  await Promise.all([
    bridge.submit({ conversationId: 'a', text: 'one' }),
    bridge.submit({ conversationId: 'b', text: 'two' }),
  ])
  assert.equal(agents.created.length, 2)
  await bridge.dispose()
})

test('a restart resumes the remembered session', async () => {
  const agents = createFakeAgents()
  const bridge = new SessionBridge({ agents, config: {}, logger: silent, sleep: fastSleep, sendText: async () => {} })
  await bridge.submit({ conversationId: 'wx-3', text: 'first' })
  const sessionId = agents.created[0]
  await bridge.dispose()

  const agents2 = createFakeAgents()
  const bridge2 = new SessionBridge({ agents: agents2, config: {}, logger: silent, sleep: fastSleep, sendText: async () => {} })
  await bridge2.submit({ conversationId: 'wx-3', text: 'second' })
  assert.deepEqual(agents2.resumed, [sessionId])
  assert.equal(agents2.created.length, 0)
  await bridge2.dispose()
})

test('a failed resume falls back to a fresh session instead of losing the message', async () => {
  const agents = createFakeAgents()
  agents.resume = async (id) => {
    throw new Error(`session ${id} is gone`)
  }
  const bridge = new SessionBridge({ agents, config: {}, logger: silent, sleep: fastSleep, sendText: async () => {} })
  await bridge.submit({ conversationId: 'wx-4', text: 'first' })
  const before = agents.created.length
  await bridge.dispose()
  const bridge2 = new SessionBridge({ agents, config: {}, logger: silent, sleep: fastSleep, sendText: async () => {} })
  const result = await bridge2.submit({ conversationId: 'wx-4', text: 'second' })
  assert.equal(agents.created.length, before + 1)
  assert.equal(result.text, 'ok')
  await bridge2.dispose()
})

test('a turn error surfaces as the reply text', async () => {
  const agents = createFakeAgents({ fail: 'model exploded' })
  const sent = []
  const bridge = new SessionBridge({
    agents,
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async (text) => sent.push(text),
  })
  const result = await bridge.submit({ conversationId: 'wx-5', text: 'go' })
  assert.equal(result.turnError, 'model exploded')
  assert.match(result.text, /model exploded/)
  assert.deepEqual(sent, [])
  await bridge.dispose()
})

test('the wait limit turns an endless turn into a message instead of hanging', async () => {
  const agents = createFakeAgents()
  // A turn that never ends: followup is recorded but produces no events.
  agents.create = async ({ sessionId }) => ({
    agent: {
      session: { id: sessionId, seq: 0, snapshotEvents: () => [] },
      followup() {},
      async cancel() {},
    },
    dispose: async () => {},
  })
  let clock = 0
  const bridge = new SessionBridge({
    agents,
    config: {},
    logger: silent,
    now: () => clock,
    sleep: async () => {
      clock += 60_000
    },
    maxTurnWaitMs: 120_000,
    progressAfterMs: 0,
    startupGraceMs: 0,
    sendText: async () => {},
  })
  const result = await bridge.submit({ conversationId: 'wx-6', text: 'go' })
  assert.equal(result.timedOut, true)
  assert.match(result.text, /已放弃等待/)
  await bridge.dispose()
})

test('a turn that never opens is reported instead of waiting out the timeout', async () => {
  // The host contains its own loop errors, so an agent that dies before its first
  // append leaves no event and no error: without this watchdog the bridge would sit
  // silently until maxTurnWaitMs.
  const agents = createFakeAgents()
  agents.create = async ({ sessionId }) => ({
    agent: {
      session: { id: sessionId, seq: 0, snapshotEvents: () => [] },
      followup() {},
      async cancel() {},
      status: 'idle',
    },
    dispose: async () => {},
  })
  const warnings = []
  let clock = 0
  const bridge = new SessionBridge({
    agents,
    config: {},
    logger: { ...silent, warn: (line) => warnings.push(line) },
    now: () => clock,
    sleep: async () => {
      clock += 1000
    },
    startupGraceMs: 5000,
    maxTurnWaitMs: 600_000,
    progressAfterMs: 0,
    sendText: async () => {},
  })
  const result = await bridge.submit({ conversationId: 'wx-7', text: 'go' })
  assert.equal(result.timedOut, false)
  assert.match(result.text, /会话没有启动/)
  assert.ok(warnings.some((line) => /no turn activity for wx-7/.test(line) && /status=idle/.test(line)))
  await bridge.dispose()
})

test('the deployment default model is handed to the new agent', async () => {
  // Verified on the running host: creating an agent without agentOptions makes the
  // persona prompt assembly fail with `prompt variable "{{model}}" has no value`.
  const agents = createFakeAgents()
  const bridge = new SessionBridge({
    agents,
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
    resolveAgentOptions: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
  })
  await bridge.submit({ conversationId: 'wx-8', text: 'go' })
  assert.deepEqual(agents.agentOptionsSeen, [{ provider: 'deepseek-official', model: 'deepseek-flash' }])
  await bridge.dispose()
})

test('cancel reaches the live agent and reset forgets the mapping', async () => {
  const agents = createFakeAgents()
  const bridge = new SessionBridge({ agents, config: {}, logger: silent, sleep: fastSleep, sendText: async () => {} })
  await bridge.submit({ conversationId: 'wx-7', text: 'go' })
  assert.equal(await bridge.cancel('wx-7'), true)
  assert.equal(agents.cancelled.length, 1)
  await bridge.reset('wx-7')
  assert.equal(loadConversations().conversations['wx-7'], undefined)
  await bridge.dispose()
})

/**
 * The controller seam is the one the real host uses. It differs from the raw
 * agents path in three ways that all matter: the host picks the session id, the
 * host assembles the agent (preset + model selection), and the prompt goes
 * through `prompt(request, signal)` so the appended user message carries a
 * `source` — without which an `agent/pre-step` hook throws and the turn dies
 * before the model call.
 */
function createFakeController({ reply = 'from the controller', reject = null } = {}) {
  const log = { created: 0, prompts: [], cancelled: [] }
  const sessions = new Map()
  let counter = 0

  const makeSession = (sessionId) => {
    const events = []
    const agent = {
      session: {
        id: sessionId,
        get seq() {
          return events.length === 0 ? 0 : events.at(-1).seq + 1
        },
        snapshotEvents(fromSeq = 0) {
          return events.filter((event) => event.seq >= fromSeq)
        },
      },
    }
    events.push({ type: 'turn/start', seq: 0, time: 0, data: {} })
    const session = { id: sessionId, agent, get seq() { return events.length }, snapshotEvents(fromSeq = 0) { return events.filter((event) => event.seq >= fromSeq) } }
    sessions.set(sessionId, { session, events, agent })
    return sessions.get(sessionId)
  }

  return {
    log,
    sessionsService: {
      get(id) {
        return sessions.get(id)?.session
      },
    },
    controller: {
      async create(request) {
        log.created += 1
        log.createRequest = request
        counter += 1
        const sessionId = `session-probe-${counter}`
        makeSession(sessionId)
        return { sessionId, agentPreset: 'standard' }
      },
      async prompt(request, signal) {
        log.prompts.push({ request, signal })
        signal.throwIfAborted()
        if (reject !== null) throw reject
        const record = sessions.get(request.sessionId)
        record.events.push({ type: 'assistant/message', seq: record.events.length, time: 0, data: { message: { content: [{ type: 'text', text: reply }] } } })
        record.events.push({ type: 'turn/end', seq: record.events.length, time: 0, data: { reason: { kind: 'completed' } } })
        return { accepted: true }
      },
      async cancel(request) {
        log.cancelled.push(request.sessionId)
      },
    },
  }
}

test('the controller path creates the session through the host and prompts with a signal', async () => {
  const fake = createFakeController()
  const sent = []
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: fake.controller,
    sessions: fake.sessionsService,
    cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat',
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async (text, conversationId) => sent.push({ text, conversationId }),
  })

  const result = await bridge.submit({ conversationId: 'wx-9', text: 'hello' })
  assert.equal(result.text, 'from the controller')
  assert.equal(fake.log.created, 1)
  assert.deepEqual(fake.log.createRequest, { cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat' })

  const [{ request, signal }] = fake.log.prompts
  assert.equal(request.sessionId, 'session-probe-1')
  assert.match(request.requestId, /^wechat-/)
  assert.deepEqual(request.content, [{ type: 'text', text: 'hello' }])
  assert.equal(typeof signal.throwIfAborted, 'function')
  assert.deepEqual(sent, [])
  assert.equal(loadConversations().conversations['wx-9'].sessionId, 'session-probe-1')
  await bridge.dispose()
})

test('a controller rejection is explained instead of thrown raw', async () => {
  const fake = createFakeController()
  const error = Object.assign(new Error('Select an available model before sending a message.'), { code: 'session/model-unavailable' })
  fake.controller.prompt = async () => {
    throw error
  }
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: fake.controller,
    sessions: fake.sessionsService,
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })
  await assert.rejects(bridge.submit({ conversationId: 'wx-10', text: 'hi' }), /当前模型不可用/)
  await bridge.dispose()
})

test('a fresh chat opens in the host workspace instead of the app folder', async () => {
  const fake = createFakeController()
  const rows = [
    { id: 'ws-1', path: 'C:\\Users\\fe\\Documents\\deepseek-harness\\default-workspace', title: 'default-workspace' },
    { id: 'ws-2', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn', title: 'yu-ai-learn' },
  ]
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: fake.controller,
    sessions: fake.sessionsService,
    workspaceRegistry: () => ({ list: () => rows, get: (id) => rows.find((row) => row.id === id) }),
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })

  await bridge.submit({ conversationId: 'wx-14', text: 'hello' })
  assert.deepEqual(fake.log.createRequest, { workspaceId: 'ws-1' })
  assert.equal(bridge.workspaceFor('wx-14').title, 'default-workspace')
  await bridge.dispose()
})

test('switching workspace drops the session and opens the next one in the new folder', async () => {
  const fake = createFakeController()
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: fake.controller,
    sessions: fake.sessionsService,
    cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat',
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })

  await bridge.submit({ conversationId: 'wx-13', text: 'first' })
  assert.equal(fake.log.createRequest.cwd, 'C:\\CODE\\WorkSpace\\dsh-wechat')

  const applied = await bridge.switchWorkspace('wx-13', { id: 'ws-2', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn', title: 'yu-ai-learn' })
  assert.deepEqual(applied, { title: 'yu-ai-learn', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn' })
  assert.equal(bridge.sessionIdFor('wx-13'), null, 'the old session must not stay current')

  const result = await bridge.submit({ conversationId: 'wx-13', text: 'second' })
  assert.deepEqual(fake.log.createRequest, { workspaceId: 'ws-2' })
  assert.equal(result.sessionId, 'session-probe-2')
  assert.equal(bridge.workspaceFor('wx-13').path, 'C:\\CODE\\WorkSpace\\yu-ai-learn')
  // The old line stays reachable, so `/use` can go back to it.
  assert.equal(linesFor('wx-13').length, 2)
  await bridge.dispose()
})

test('cancel goes through the controller when it is present', async () => {
  const fake = createFakeController()
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: fake.controller,
    sessions: fake.sessionsService,
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })
  await bridge.submit({ conversationId: 'wx-11', text: 'go' })
  assert.equal(await bridge.cancel('wx-11'), true)
  assert.deepEqual(fake.log.cancelled, ['session-probe-1'])
  await bridge.dispose()
})

test('a session the host refuses to reopen is replaced and the message still goes through', async () => {
  const fake = createFakeController({ reply: 'second try' })
  const original = fake.controller.prompt.bind(fake.controller)
  let attempts = 0
  fake.controller.prompt = async (request, signal) => {
    attempts += 1
    if (attempts === 1) {
      // Exactly what the host says about a session written by an older build:
      // the store validates the log on resume and refuses the whole session.
      const error = new Error(
        'resume failed for session "wechat-wx-12": SessionQueryError: stored session "wechat-wx-12" is corrupt: failed validation: Error: session event at seq 9 lacks an identified message',
      )
      error.code = 'gateway/internal'
      throw error
    }
    return original(request, signal)
  }
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: fake.controller,
    sessions: fake.sessionsService,
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })

  const result = await bridge.submit({ conversationId: 'wx-12', text: 'hello' })
  assert.equal(result.text, 'second try')
  assert.equal(attempts, 2, 'the message is delivered again instead of failing')
  assert.equal(fake.log.created, 2, 'a fresh session replaces the broken one')
  assert.equal(result.sessionId, 'session-probe-2')
  assert.equal(loadConversations().conversations['wx-12'].sessionId, 'session-probe-2')
  await bridge.dispose()
})

test('listing a workspace shows its sessions, newest first, and leaves subagents out', async () => {
  const fake = createFakeController()
  const catalog = [
    { header: { id: 'session-old', cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat', createdAt: 100 } },
    { header: { id: 'session-new', cwd: 'c:\\code\\workspace\\dsh-wechat', createdAt: 300 } },
    { header: { id: 'session-sub', cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat', createdAt: 200, origin: 'subagent' } },
    { header: { id: 'session-elsewhere', cwd: 'C:\\somewhere\\else', createdAt: 400 } },
    { header: { id: 'session-child', cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat', createdAt: 250, parentSession: 'session-old' } },
  ]
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: fake.controller,
    sessions: fake.sessionsService,
    sessionQuery: () => ({ listSessions: async () => catalog }),
    cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat',
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })

  const listed = await bridge.listWorkspaceSessions('wx-30')
  assert.equal(listed.workspace?.path, 'C:\\CODE\\WorkSpace\\dsh-wechat')
  assert.deepEqual(
    listed.rows.map((row) => row.sessionId),
    ['session-new', 'session-old'],
    'the catalog wins: subagents, children and other directories stay out',
  )
  assert.equal(listed.rows[0].turns, undefined)
  assert.equal(listed.rows[0].current, false)
  await bridge.dispose()
})

test('a line from another directory is still listed after the chat moves workspace', async () => {
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: createFakeController().controller,
    sessions: createFakeController().sessionsService,
    sessionQuery: () => ({
      listSessions: async () => [{ header: { id: 'session-elsewhere', cwd: 'C:\\somewhere\\else', createdAt: 400 } }],
    }),
    cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat',
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })
  rememberConversation('wx-31', 'session-home', 'home')
  noteLine('wx-31', 'session-home', { title: 'home', turn: true, at: 100 })
  rememberConversation('wx-31', 'session-elsewhere', 'elsewhere')
  noteLine('wx-31', 'session-elsewhere', { title: 'elsewhere', turn: true, at: 400 })

  const listed = await bridge.listWorkspaceSessions('wx-31')
  assert.deepEqual(
    listed.rows.map((row) => [row.sessionId, row.here, row.used]),
    [
      ['session-elsewhere', false, true],
      ['session-home', false, true],
    ],
    'the chat keeps its own history reachable, marked as living elsewhere',
  )
  await bridge.dispose()
})

test('deleting a session archives it in the host and stops listing it here', async () => {
  const archived = []
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: createFakeController().controller,
    sessions: createFakeController().sessionsService,
    workspaceController: () => ({ archiveSession: async (request) => archived.push(request) }),
    sessionQuery: () => ({
      listSessions: async () => [{ header: { id: 'session-x', cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat', createdAt: 5 } }],
    }),
    cwd: 'C:\\CODE\\WorkSpace\\dsh-wechat',
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })
  rememberConversation('wx-32', 'session-x', 'x')
  noteLine('wx-32', 'session-x', { title: 'x', turn: true })

  assert.deepEqual(await bridge.deleteSession('wx-32', 'session-x'), { deleted: true, archived: true })
  assert.deepEqual(archived, [{ sessionId: 'session-x', stopActivity: true }])
  assert.deepEqual(linesFor('wx-32'), [])
  const listed = await bridge.listWorkspaceSessions('wx-32')
  assert.deepEqual(listed.rows.map((row) => row.sessionId), [], 'the catalog must not resurrect it')
  await bridge.dispose()
})

test('deleting the workspace removes only the registration', async () => {
  const removed = []
  const bridge = new SessionBridge({
    agents: { get: () => undefined },
    controller: createFakeController().controller,
    sessions: createFakeController().sessionsService,
    workspaceController: () => ({ delete: async (request) => removed.push(request) }),
    workspaceRegistry: () => ({ list: () => [], get: () => undefined }),
    config: {},
    logger: silent,
    sleep: fastSleep,
    sendText: async () => {},
  })
  await bridge.switchWorkspace('wx-33', { id: 'ws-9', path: 'C:\\CODE\\WorkSpace\\work', title: 'work' })
  rememberConversation('wx-33', 'session-y', 'y')
  noteLine('wx-33', 'session-y', { title: 'y', turn: true })

  const result = await bridge.deleteWorkspace('wx-33')
  assert.equal(result.deleted, true)
  assert.equal(result.title, 'work')
  assert.deepEqual(removed, [{ workspaceId: 'ws-9' }])
  assert.equal(bridge.workspaceFor('wx-33'), null, 'the chat falls back to the host default')
  assert.deepEqual(
    linesFor('wx-33').map((line) => [line.sessionId, line.current]),
    [['session-y', false]],
    'the old session is still on disk, so the chat keeps it reachable but not current',
  )
  await bridge.dispose()
})
