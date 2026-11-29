import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { accountFile, inboxDir, safeSegment, syncFile } from '../src/state/paths.js'

test('safeSegment refuses to let a network-supplied id escape its directory', () => {
  assert.equal(safeSegment('../../etc/passwd'), '______etc_passwd')
  assert.equal(safeSegment('a/b\\c'), 'a_b_c')
  assert.equal(safeSegment('wxid_abc-123'), 'wxid_abc-123')
  assert.equal(safeSegment(''), '_')
})

test('account and cursor files stay inside the state root', () => {
  const account = accountFile('wxid_123')
  assert.ok(account.endsWith(path.join('accounts', 'wxid_123.json')))
  assert.ok(syncFile('wxid_123').endsWith(path.join('sync', 'wxid_123.buf')))
  assert.ok(account.includes(`${path.sep}dsh-wechat${path.sep}`))
})

test('inbound media lands in the agent working directory, not the state root', () => {
  const cwd = path.join(os.tmpdir(), 'some-workspace')
  assert.equal(inboxDir(cwd), path.join(cwd, '.wechat-inbox'))
})
