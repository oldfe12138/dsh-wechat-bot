import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wechat-cache-'))
process.env.DSH_HOME = home

const { readSessionCache, firstWords } = await import('../src/state/session-cache.js')

const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
fs.mkdirSync(dir, { recursive: true })

/** @param {string} id @param {any} rows */
function writeCache(id, rows) {
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ version: 4, record: { identity: {}, rows } }), 'utf8')
}

test('the host cache names a session and counts its turns', () => {
  writeCache('session-abc', {
    title: { ver: 1, seq: 9, val: '查一下明天的天气' },
    sessionStats: { ver: 1, seq: 9, val: { turns: 4 } },
    sessionListMetadata: { ver: 1, seq: 9, val: { lastPromptAt: 1796225066931 } },
  })
  assert.deepEqual(readSessionCache('session-abc'), { title: '查一下明天的天气', turns: 4, at: 1796225066931 })
})

test('an untitled session is named after its first prompt', () => {
  writeCache('session-no-title', {
    turnOutline: { ver: 2, seq: 3, val: { turns: [{ turn: 1, prompt: '帮我看看这个仓库有多大\n顺便看看依赖' }] } },
  })
  const meta = readSessionCache('session-no-title')
  assert.match(meta.title, /^帮我看看这个仓库有多大/)
  assert.equal(meta.turns, undefined)
})

test('a missing or unreadable cache is simply no metadata', () => {
  assert.equal(readSessionCache('session-nope'), null)
  fs.writeFileSync(path.join(dir, 'session-bad.json'), '{not json', 'utf8')
  assert.equal(readSessionCache('session-bad'), null)
  // A traversal attempt must never touch the filesystem.
  assert.equal(readSessionCache('../../etc/passwd'), null)
  assert.equal(readSessionCache(''), null)
})

test('firstWords keeps a label short enough for one line', () => {
  assert.equal(firstWords('  你好  '), '你好')
  assert.equal(firstWords('a'.repeat(40)), `${'a'.repeat(16)}…`)
})
