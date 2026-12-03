import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wechat-cmd-'))
process.env.DSH_HOME = home

const { CommandRouter, parseCommand, HELP_TEXT } = await import('../src/bridge/commands.js')
const { rememberConversation, linesFor, adoptSession, noteLine, forgetLine } = await import('../src/state/conversations.js')

/** @param {Partial<{ busy: boolean, cancelled: boolean, starts: number, workspace: { path: string, title: string }, queueCount: number }>} state */
function makeRouter(state = /** @type {any} */ ({})) {
  const calls = { new: 0, adopt: [], forget: [], cancel: 0, switch: [], deleted: [], workspaceDeleted: 0 }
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
    forgetLine: async (conversationId, sessionId) => {
      calls.forget.push(sessionId)
      return forgetLine(conversationId, sessionId)
    },
    cancel: async () => {
      calls.cancel += 1
      return state.cancelled !== false
    },
    workspaceFor: () => state.workspace ?? null,
    ...(state.lineMeta === undefined ? {} : { lineMetaFor: () => state.lineMeta }),
    // The bridge's workspace catalog is optional: without it `/list` falls back to the
    // chat's own record, which is exactly what a host without a session query needs.
    ...(state.workspaceRows === undefined
      ? {}
      : {
          listWorkspaceSessions: async () => ({ rows: state.workspaceRows, workspace: state.workspace ?? null }),
        }),
    ...(state.deleteSession === undefined
      ? {}
      : {
          deleteSession: async (conversationId, sessionId) => {
            calls.deleted.push(sessionId)
            return state.deleteSession
          },
        }),
    ...(state.deleteWorkspace === undefined
      ? {}
      : {
          deleteWorkspace: async () => {
            calls.workspaceDeleted += 1
            return state.deleteWorkspace
          },
        }),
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

test('/list names the lines by title, current first', async () => {
  rememberConversation('dm_list', 'wechat-one')
  rememberConversation('dm_list', 'wechat-two')
  noteLine('dm_list', 'wechat-one', { title: '重构登录', turn: true })
  noteLine('dm_list', 'wechat-two', { title: '查一下工作区', turn: true })
  const { router } = makeRouter()
  const reply = await router.handle({ conversationId: 'dm_list', text: '/list' })
  const rows = reply.split('\n').filter((line) => /^\d\./.test(line))
  assert.equal(rows.length, 2)
  // The title is the identity a human recognises; the session id never leads the row.
  assert.match(rows[0], /▶ 查一下工作区/)
  assert.doesNotMatch(rows[0], /wechat-two/)
  assert.match(rows[1], /重构登录/)
  assert.doesNotMatch(rows[1], /wechat-one/)
  // Counts in the header must match the number of rows.
  assert.match(reply, /共 2 条/)
})

test('/list falls back to the id only when the host never titled the session', async () => {
  rememberConversation('dm_untitled', 'wechat-quiet')
  const { router } = makeRouter()
  const reply = await router.handle({ conversationId: 'dm_untitled', text: '/list' })
  assert.match(reply, /（未命名）/)
  assert.match(reply, /wechat-quiet/)
})

test('a line in which nothing was said is pruned instead of counted', async () => {
  rememberConversation('dm_prune', 'wechat-real')
  noteLine('dm_prune', 'wechat-real', { title: '真聊过', turn: true })
  // A second session was created (workspace switch, `/new`, broken-session retry)
  // but no message ever reached it, and the chat then moved on again.
  rememberConversation('dm_prune', 'wechat-empty')
  noteLine('dm_prune', 'wechat-empty', {})
  rememberConversation('dm_prune', 'wechat-next')
  noteLine('dm_prune', 'wechat-next', {})
  const lines = linesFor('dm_prune')
  // `wechat-next` is current but empty, so it is not a line either: `/list` must not
  // offer a session that has nothing to resume.
  assert.deepEqual(lines.map((line) => line.sessionId), ['wechat-real'])
})

test('/status counts only lines that hold a conversation', async () => {
  rememberConversation('dm_count', 'wechat-kept')
  noteLine('dm_count', 'wechat-kept', { turn: true })
  rememberConversation('dm_count', 'wechat-phantom')
  noteLine('dm_count', 'wechat-phantom', {})
  rememberConversation('dm_count', 'wechat-live')
  noteLine('dm_count', 'wechat-live', { turn: true })
  const { router } = makeRouter()
  const reply = await router.handle({ conversationId: 'dm_count', text: '/status' })
  assert.match(reply, /会话线：2 条/)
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

test('/use names a legacy line from the host cache too', async () => {
  rememberConversation('dm_use_legacy', 'session-legacy')
  rememberConversation('dm_use_legacy', 'wechat-now')
  noteLine('dm_use_legacy', 'wechat-now', { turn: true })
  const { router, calls } = makeRouter({ lineMeta: { title: '桌面里起的标题', turns: 4 } })
  const reply = await router.handle({ conversationId: 'dm_use_legacy', text: '/use 2' })
  assert.match(reply, /桌面里起的标题/)
  assert.doesNotMatch(reply, /session-legacy/)
  assert.deepEqual(calls.adopt, ['session-legacy'])
})

test('line history is deduplicated and capped', () => {
  for (let index = 0; index < 25; index += 1) rememberConversation('dm_cap', `wechat-${index}`)
  const lines = linesFor('dm_cap')
  assert.equal(lines[0].current, true)
  assert.equal(lines[0].sessionId, 'wechat-24')
  assert.equal(lines.length <= 21, true, 'history must stay bounded')
})

test('/list backfills a title from the host cache for a legacy line', async () => {
  rememberConversation('dm_backfill', 'session-legacy')
  // No noteLine: this chat was recorded by an older build that kept no bookkeeping.
  const { router } = makeRouter({ lineMeta: { title: '宿主里聊过的标题', turns: 5, at: Date.now() - 3 * 60_000 } })
  const reply = await router.handle({ conversationId: 'dm_backfill', text: '/list' })
  assert.match(reply, /宿主里聊过的标题/)
  assert.match(reply, /5 轮 · 3 分钟前/)
  assert.doesNotMatch(reply, /session-legacy/)
})

test('/forget removes a line and renumbers the rest', async () => {
  rememberConversation('dm_forget', 'wechat-first')
  noteLine('dm_forget', 'wechat-first', { title: '旧会话', turn: true })
  rememberConversation('dm_forget', 'wechat-second')
  noteLine('dm_forget', 'wechat-second', { title: '当前会话', turn: true })
  const { router, calls } = makeRouter()
  const reply = await router.handle({ conversationId: 'dm_forget', text: '/forget 2' })
  assert.match(reply, /已删掉第 2 条/)
  assert.match(reply, /旧会话/)
  assert.deepEqual(calls.forget, ['wechat-first'])
  const rows = (await router.handle({ conversationId: 'dm_forget', text: '/list' })).split('\n').filter((line) => /^\d\./.test(line))
  assert.equal(rows.length, 1)
  assert.match(rows[0], /当前会话/)
})

test('/forget on the current line leaves the chat ready for a new one', async () => {
  rememberConversation('dm_forget_cur', 'wechat-only')
  noteLine('dm_forget_cur', 'wechat-only', { title: '要删的', turn: true })
  const { router } = makeRouter()
  const reply = await router.handle({ conversationId: 'dm_forget_cur', text: '/forget 1' })
  assert.match(reply, /下一条消息会开新的会话线/)
  assert.deepEqual(linesFor('dm_forget_cur'), [])
  assert.match(await router.handle({ conversationId: 'dm_forget_cur', text: '/forget 7' }), /没有第 7 条/)
  assert.match(await router.handle({ conversationId: 'dm_forget_cur', text: '/forget x' }), /用法/)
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

test('/list enumerates the whole workspace and marks the current session', async () => {
  const now = Date.now()
  const { router } = makeRouter({
    workspace: { id: 'ws-1', path: 'C:\\CODE\\WorkSpace\\dsh-wechat', title: 'dsh-wechat' },
    workspaceRows: [
      { sessionId: 'session-now', current: true, used: true, here: true, title: '现在的会话', turns: 3, at: now },
      { sessionId: 'session-old', current: false, used: true, here: true, title: '以前的会话', turns: 5, at: now - 3_600_000 },
      { sessionId: 'session-far', current: false, used: true, here: false, title: '别的目录', turns: 1, at: now - 7_200_000 },
    ],
  })

  const reply = await router.handle({ conversationId: 'dm_ws_list', text: '/list' })
  assert.match(reply, /工作区「dsh-wechat」的会话（共 3 条，最新在前）：/)
  assert.match(reply, /^1\. ▶ 现在的会话（3 轮 · 刚刚）$/m)
  assert.match(reply, /^2\.\s+以前的会话（5 轮 · 1 小时前）$/m)
  assert.match(reply, /其它目录里本聊天用过的会话：/)
  assert.match(reply, /^3\.\s+别的目录（1 轮 · 2 小时前）$/m)
  assert.match(reply, /\/rm <序号> 删除/)
})

test('/use switches to a workspace session this chat never opened', async () => {
  const { router, calls } = makeRouter({
    workspace: { id: 'ws-1', path: 'C:\\CODE\\WorkSpace\\dsh-wechat', title: 'dsh-wechat' },
    workspaceRows: [
      { sessionId: 'session-now', current: true, used: true, here: true, title: '现在', turns: 1 },
      { sessionId: 'session-other', current: false, used: false, here: true, title: '别人的会话', turns: 2 },
    ],
  })
  // The real bridge adopts first and records after; the fake only has to accept a known id.
  rememberConversation('dm_ws_use', 'session-other', '别人的会话')

  const reply = await router.handle({ conversationId: 'dm_ws_use', text: '/use 2' })
  assert.deepEqual(calls.adopt, ['session-other'])
  assert.match(reply, /已切到第 2 条：别人的会话/)
})

test('/rm deletes a session through the bridge and says what stays on disk', async () => {
  const { router, calls } = makeRouter({
    workspace: { id: 'ws-1', path: 'C:\\CODE\\WorkSpace\\dsh-wechat', title: 'dsh-wechat' },
    workspaceRows: [
      { sessionId: 'session-now', current: true, used: true, here: true, title: '现在', turns: 1 },
      { sessionId: 'session-doomed', current: false, used: false, here: true, title: '要删的会话', turns: 2 },
    ],
    deleteSession: { deleted: true, archived: true },
  })

  const reply = await router.handle({ conversationId: 'dm_rm', text: '/rm 2' })
  assert.deepEqual(calls.deleted, ['session-doomed'])
  assert.match(reply, /已删除第 2 条：要删的会话/)
  assert.match(reply, /磁盘上的会话文件还在/)
  assert.match(await router.handle({ conversationId: 'dm_rm', text: '/rm x' }), /用法：\/rm/)
  assert.match(await router.handle({ conversationId: 'dm_rm', text: '/rm 9' }), /没有第 9 条会话/)
})

test('/rmws asks for confirmation before dropping the workspace registration', async () => {
  const { router, calls } = makeRouter({
    workspace: { id: 'ws-2', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn', title: 'yu-ai-learn' },
    deleteWorkspace: { deleted: true, title: 'yu-ai-learn', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn' },
  })

  const ask = await router.handle({ conversationId: 'dm_rmws', text: '/rmws' })
  assert.equal(calls.workspaceDeleted, 0, 'nothing is deleted before the user says yes')
  assert.match(ask, /目录、文件、会话历史都留在磁盘上/)
  assert.match(ask, /\/rmws yes/)

  const done = await router.handle({ conversationId: 'dm_rmws', text: '/rmws yes' })
  assert.equal(calls.workspaceDeleted, 1)
  assert.match(done, /已删掉工作区登记：/)
})

test('/rm and /rmws say so when the host offers no seam', async () => {
  const { router } = makeRouter({
    workspace: { id: 'ws-2', path: 'C:\\CODE\\WorkSpace\\yu-ai-learn', title: 'yu-ai-learn' },
    workspaceRows: [{ sessionId: 'session-x', current: true, used: true, here: true, title: '现在', turns: 1 }],
  })
  assert.match(await router.handle({ conversationId: 'dm_bare', text: '/rm 1' }), /没有提供删除会话的接口/)
  assert.match(await router.handle({ conversationId: 'dm_bare', text: '/rmws yes' }), /没有提供删除工作区的接口/)
})
