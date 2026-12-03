import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wechat-journal-'))
process.env.DSH_HOME = home

const STATE_ROOT = path.join(home, 'dsh-wechat')
const CACHE_DIR = path.join(home, 'storages', 'session_projcache', 'sessions')

/**
 * Write a host projection cache so a recovered line looks like a real conversation.
 * @param {string} sessionId
 * @param {{ title?: string, turns?: number }} meta
 */
function writeCache(sessionId, meta) {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  const rows = {
    ...(meta.title === undefined ? {} : { title: { val: meta.title } }),
    ...(meta.turns === undefined ? {} : { sessionStats: { val: { turns: meta.turns } } }),
  }
  fs.writeFileSync(path.join(CACHE_DIR, `${sessionId}.json`), JSON.stringify({ record: { rows } }))
}

/** @param {string[]} msgs */
function writeLog(msgs) {
  const dir = path.join(STATE_ROOT, 'logs')
  fs.mkdirSync(dir, { recursive: true })
  const rows = msgs.map((msg, index) => JSON.stringify({ time: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), msg }))
  fs.writeFileSync(path.join(dir, '2026-01-01.jsonl'), `${rows.join('\n')}\n`)
}

/** @param {Record<string, unknown>} state */
function writeState(state) {
  fs.mkdirSync(STATE_ROOT, { recursive: true })
  fs.writeFileSync(path.join(STATE_ROOT, 'state.json'), JSON.stringify(state))
}

// Every fixture is written before the modules read them: the recovery pass is
// memoized for the process, exactly like it is in the running plugin.
writeLog([
  'created session session-from-log for conversation wx_rec_log (preset default, C:\\work)',
  'created session session-other-chat for conversation wx_not_mine (preset default, C:\\work)',
])
writeCache('session-from-log', { title: '日志里那次的会话', turns: 6 })
writeCache('session-other-chat', { title: '别人的会话', turns: 2 })
fs.mkdirSync(path.join(home, 'sessions', '_no-cwd', 'wechat-wx_dir_test-0123abcd'), { recursive: true })
writeCache('wechat-wx_dir_test-0123abcd', { title: '第一次问候', turns: 2 })
writeCache('wechat-old-2', { title: '被写丢的旧线', turns: 3 })

const { rememberConversation, noteLine, linesFor, forgetLine, clearSession } = await import('../src/state/conversations.js')

test('a session the logs remember comes back even though the record never kept it', () => {
  rememberConversation('wx_rec_log', 'wechat-now-1')
  noteLine('wx_rec_log', 'wechat-now-1', { turn: true })
  const ids = linesFor('wx_rec_log').map((line) => line.sessionId)
  assert.deepEqual(ids, ['wechat-now-1', 'session-from-log'])
  // Another chat's session must never leak in: the conversation id is the key.
  assert.equal(ids.includes('session-other-chat'), false)
})

test('a recovered line keeps the title the host cache knows', () => {
  const line = linesFor('wx_rec_log').find((entry) => entry.sessionId === 'session-from-log')
  assert.equal(line?.title, '日志里那次的会话')
  assert.equal(line?.turns, 6)
  assert.equal(line?.current, false)
})

test('a legacy wechat-<conversation>-<suffix> session folder is recovered too', () => {
  rememberConversation('wx_dir_test', 'wechat-now-3')
  noteLine('wx_dir_test', 'wechat-now-3', { turn: true })
  const ids = linesFor('wx_dir_test').map((line) => line.sessionId)
  assert.deepEqual(ids, ['wechat-now-3', 'wechat-wx_dir_test-0123abcd'])
})

test('the journal restores a line a later state write dropped', () => {
  rememberConversation('wx_journal', 'wechat-old-2')
  noteLine('wx_journal', 'wechat-old-2', { turn: true })
  // A newer build wrote the record without the line list: the state says one session,
  // the journal and the host cache still know about the earlier one.
  writeState({
    conversations: {
      ...JSON.parse(fs.readFileSync(path.join(STATE_ROOT, 'state.json'), 'utf8')).conversations,
      wx_journal: { sessionId: 'wechat-now-2', createdAt: 1, lastUsedAt: 2 },
    },
  })
  const ids = linesFor('wx_journal').map((line) => line.sessionId)
  assert.deepEqual(ids, ['wechat-now-2', 'wechat-old-2'])
})

test('/forget keeps a recovered line gone', () => {
  assert.equal(forgetLine('wx_rec_log', 'session-from-log'), true)
  const ids = linesFor('wx_rec_log').map((line) => line.sessionId)
  assert.deepEqual(ids, ['wechat-now-1'])
  // Forgetting it again is not a known line any more.
  assert.equal(forgetLine('wx_rec_log', 'session-from-log'), false)
})

test('switching workspace keeps the recovered history instead of pruning it', () => {
  writeCache('wechat-kept-1', { title: '切换前的会话', turns: 4 })
  rememberConversation('wx_switch', 'wechat-kept-1')
  noteLine('wx_switch', 'wechat-kept-1', { turn: true })
  rememberConversation('wx_switch', 'wechat-kept-2')
  noteLine('wx_switch', 'wechat-kept-2', { turn: true })
  assert.equal(clearSession('wx_switch'), true)
  const ids = linesFor('wx_switch').map((line) => line.sessionId)
  assert.deepEqual(ids, ['wechat-kept-2', 'wechat-kept-1'])
})
