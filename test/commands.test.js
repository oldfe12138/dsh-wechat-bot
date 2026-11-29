import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wechat-cmd-'))
process.env.DSH_HOME = home

const { CommandRouter, parseCommand, HELP_TEXT } = await import('../src/bridge/commands.js')
const { rememberConversation, linesFor, adoptSession } = await import('../src/state/conversations.js')

/** @param {Partial<{ busy: boolean, cancelled: boolean, starts: number, workspace: { path: string, title: string }, queueCount: number }>} state */
function makeRouter(state = /** @type {any} */ ({})) {
  const calls = { new: 0, adopt: [], cancel: 0, switch: [] }
  const bridge = {
    sessionIdFor: () => 'wechat-dm_abc-1234',
    isBusy: () => state.busy === true,
    startNew: async () => {
      calls.new += 1
      return 'wechat-dm_abc-new1'
    },
    adopt: async (conversationId, sessionId) => {
      calls.adopt.push(sessionId)
      return adoptSession(conversationId, sessionId)
    },
    cancel: async () => {
      calls.cancel += 1
      return state.cancelled !== false
    },
    workspaceFor: () => state.workspace ?? null,
    switchWorkspace: async (conversationId, target) => {
      calls.switch.push(target)
      if (target === null) return { title: '', path: '' }
      return { title: target.title ?? '', path: target.path ?? '' }
    },
  }
  const router = new CommandRouter({
    bridge,
    config: { approvalMode: 'ask', typingIndicator: true },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    diagnostics: async () => 'DIAG BLOCK',
    workspaces: async () => [
      { id: 'ws-1', title: 'dsh-wechat', path: 'C:\\CODE\\WorkSpace\\dsh-wechat' },
      { id: 'ws-2', title: 'yu-ai-learn', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn' },
    ],
    queue: {
      summary: () => 'QUEUE BLOCK',
      drop: (conversationId, rest) => `DROPPED ${rest}`,
      count: () => state.queueCount ?? 0,
    },
  })
  if (state.files !== undefined) router.files = state.files
  if (state.settings !== undefined) router.settings = state.settings
  return { router, calls }
}

test('only a leading slash plus a known or unknown name is a command', () => {
  assert.deepEqual(parseCommand('/status'), { name: 'status', rest: '' })
  assert.deepEqual(parseCommand('  /use 2  '), { name: 'use', rest: '2' })
  assert.deepEqual(parseCommand('/new 修复登录'), { name: 'new', rest: '修复登录' })
  assert.equal(parseCommand('帮我看看 /status 这个命令'), null)
  assert.equal(parseCommand('/'), null)
  assert.equal(parseCommand('你好'), null)
})

test('a plain message is not intercepted', async () => {
  const { router } = makeRouter()
  assert.equal(await router.handle({ conversationId: 'c1', text: '帮我看一下这个 bug' }), null)
})

test('/help lists the commands that actually exist', async () => {
  const { router } = makeRouter()
  const reply = await router.handle({ conversationId: 'c1', text: '/help' })
  assert.equal(reply, HELP_TEXT)
  for (const name of ['/new', '/list', '/use', '/status', '/cancel', '/ws', '/diag', '/queue', '/drop']) assert.match(reply, new RegExp(name.replace('/', '\\/')))
})

// The queue is the phone's answer to "did my second message get anywhere": the
// summary and the drop go through the command router, not straight to the runtime.
test('/queue and /drop delegate to the runtime queue', async () => {
  const { router } = makeRouter()
  assert.equal(await router.handle({ conversationId: 'c1', text: '/queue' }), 'QUEUE BLOCK')
  assert.equal(await router.handle({ conversationId: 'c1', text: '/q' }), 'QUEUE BLOCK')
  assert.equal(await router.handle({ conversationId: 'c1', text: '/drop 2' }), 'DROPPED 2')
})

test('/status mentions the queue only when something is waiting', async () => {
  const quiet = makeRouter()
  assert.doesNotMatch(await quiet.router.handle({ conversationId: 'c1', text: '/status' }), /排队/)
  const busy = makeRouter({ queueCount: 2 })
  assert.match(await busy.router.handle({ conversationId: 'c1', text: '/status' }), /排队：2 条/)
})

test('an unknown command says so instead of being swallowed', async () => {
  const { router } = makeRouter()
  const reply = await router.handle({ conversationId: 'c1', text: '/stauts' })
  assert.match(reply, /未知命令 \/stauts/)
})

test('/status reports idle vs running', async () => {
  const idle = makeRouter()
  assert.match(await idle.router.handle({ conversationId: 'c1', text: '/status' }), /空闲/)
  const busy = makeRouter({ busy: true })
  assert.match(await busy.router.handle({ conversationId: 'c1', text: '/status' }), /正在跑一个回合/)
})

test('/new starts a session and keeps the old one addressable', async () => {
  const { router, calls } = makeRouter()
  const reply = await router.handle({ conversationId: 'dm_abc', text: '/new 重构登录' })
  assert.equal(calls.new, 1)
  assert.match(reply, /已新开会话线/)
  assert.match(reply, /标题：重构登录/)
})

test('/list numbers the lines, current first', async () => {
  rememberConversation('dm_list', 'wechat-one')
  rememberConversation('dm_list', 'wechat-two')
  const { router } = makeRouter()
  const reply = await router.handle({ conversationId: 'dm_list', text: '/list' })
  const rows = reply.split('\n').filter((line) => /^\d\./.test(line))
  assert.equal(rows.length, 2)
  assert.match(rows[0], /wechat-two/)
  assert.match(rows[0], /当前/)
  assert.match(rows[1], /wechat-one/)
})

test('/use switches to a numbered line and refuses nonsense', async () => {
  rememberConversation('dm_use', 'wechat-a')
  rememberConversation('dm_use', 'wechat-b')
  const { router, calls } = makeRouter()
  assert.match(await router.handle({ conversationId: 'dm_use', text: '/use 2' }), /已切到第 2 条/)
  assert.deepEqual(calls.adopt, ['wechat-a'])
  // After the switch the same number means the other line, so the *current* slot is 1.
  assert.match(await router.handle({ conversationId: 'dm_use', text: '/use 1' }), /已经是当前会话线/)
  rememberConversation('dm_use', 'wechat-c')
  assert.match(await router.handle({ conversationId: 'dm_use', text: '/use 9' }), /没有第 9 条/)
  assert.match(await router.handle({ conversationId: 'dm_use', text: '/use 第二' }), /用法/)
})

test('line history is deduplicated and capped', () => {
  for (let index = 0; index < 25; index += 1) rememberConversation('dm_cap', `wechat-${index}`)
  const lines = linesFor('dm_cap')
  assert.equal(lines[0].current, true)
  assert.equal(lines[0].sessionId, 'wechat-24')
  assert.equal(lines.length <= 21, true, 'history must stay bounded')
})

test('/cancel reports whether anything was running', async () => {
  const running = makeRouter({ cancelled: true })
  assert.match(await running.router.handle({ conversationId: 'c1', text: '/cancel' }), /已请求中断/)
  const idle = makeRouter({ cancelled: false })
  assert.match(await idle.router.handle({ conversationId: 'c1', text: '/cancel' }), /没有在跑的回合/)
})

test('/ws lists workspaces, marks the current one and explains how to switch', async () => {
  const { router } = makeRouter({ workspace: { title: 'yu-ai-learn', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn' } })
  const reply = await router.handle({ conversationId: 'c1', text: '/ws' })
  assert.match(reply, /当前工作区：yu-ai-learn（C:\\CODE\\WorkSpace\\yu-ai-learn）/)
  assert.match(reply, /1\. {3}dsh-wechat — C:\\CODE\\WorkSpace\\dsh-wechat/)
  assert.match(reply, /2\. ▶ yu-ai-learn — C:\\CODE\\WorkSpace\\yu-ai-learn/)
  assert.match(reply, /\/ws <序号> 切换/)
  assert.equal(await router.handle({ conversationId: 'c1', text: '/diag' }), 'DIAG BLOCK')
})

test('/ws <n> switches this chat and says the session starts fresh', async () => {
  const { router, calls } = makeRouter()
  const reply = await router.handle({ conversationId: 'c1', text: '/ws 2' })
  assert.deepEqual(calls.switch, [{ id: 'ws-2', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn', title: 'yu-ai-learn' }])
  assert.match(reply, /已切到：yu-ai-learn — C:\\CODE\\WorkSpace\\yu-ai-learn/)
  assert.match(reply, /下一条消息会在新工作区开一条会话线/)
})

test('/ws takes an absolute path, rejects nonsense, and /ws 0 restores the default', async () => {
  const { router, calls } = makeRouter()
  assert.match(await router.handle({ conversationId: 'c1', text: '/ws D:\\scratch\\demo' }), /已切到：D:\\scratch\\demo/)
  assert.deepEqual(calls.switch.at(-1), { path: 'D:\\scratch\\demo' })
  assert.match(await router.handle({ conversationId: 'c1', text: '/ws 9' }), /没有第 9 个工作区/)
  assert.match(await router.handle({ conversationId: 'c1', text: '/ws nope' }), /用法：\/ws/)
  assert.match(await router.handle({ conversationId: 'c1', text: '/ws 0' }), /已恢复默认：宿主默认目录/)
  assert.deepEqual(calls.switch.at(-1), null)
})

test('/status reports the workspace the chat is bound to', async () => {
  const { router } = makeRouter({ workspace: { title: 'yu-ai-learn', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn' } })
  assert.match(await router.handle({ conversationId: 'c1', text: '/status' }), /工作区：C:\\CODE\\WorkSpace\\yu-ai-learn/)
})

test('/send is delegated to the runtime, and unimplemented commands say so', async () => {
  const sentToFiles = []
  const { router } = makeRouter({ files: { send: async (conversationId, rest) => (sentToFiles.push([conversationId, rest]), '已发送 a.png（5 B）。') } })
  assert.equal(await router.handle({ conversationId: 'c1', text: '/send a.png' }), '已发送 a.png（5 B）。')
  assert.deepEqual(sentToFiles, [['c1', 'a.png']])

  const { router: bare } = makeRouter()
  assert.match(await bare.handle({ conversationId: 'c1', text: '/send a.png' }), /运行时/)
  assert.match(await bare.handle({ conversationId: 'c1', text: '/remind 9:00' }), /尚未实现/)
})

test('/config and /settings reach the runtime, and say so when it is not running', async () => {
  const seen = []
  const { router } = makeRouter({
    settings: async (conversationId, rest) => {
      seen.push([conversationId, rest])
      return `CONFIG ${rest}`
    },
  })
  assert.equal(await router.handle({ conversationId: 'c1', text: '/config' }), 'CONFIG ')
  assert.equal(await router.handle({ conversationId: 'c1', text: '/config approvalMode all' }), 'CONFIG approvalMode all')
  assert.equal(await router.handle({ conversationId: 'c1', text: '/settings approvalMode' }), 'CONFIG approvalMode')
  assert.deepEqual(seen, [
    ['c1', ''],
    ['c1', 'approvalMode all'],
    ['c1', 'approvalMode'],
  ])

  const { router: bare } = makeRouter()
  assert.match(await bare.handle({ conversationId: 'c1', text: '/config' }), /运行时/)
})
