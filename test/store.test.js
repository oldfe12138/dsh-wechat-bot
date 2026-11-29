import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { appendJsonLine, readJson, writeJsonAtomic } from '../src/state/store.js'

/** A throwaway directory per test. */
async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-store-'))
}

test('readJson returns the fallback for a missing file', async () => {
  const dir = await tempDir()
  assert.deepEqual(await readJson(path.join(dir, 'nope.json'), { a: 1 }), { a: 1 })
})

test('readJson returns the fallback for a truncated file', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'broken.json')
  await fs.writeFile(file, '{"version": 1, "conversations": {', 'utf8')
  assert.deepEqual(await readJson(file, 'fallback'), 'fallback')
})

test('writeJsonAtomic creates parents and leaves no temp file behind', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'nested', 'state.json')
  await writeJsonAtomic(file, { version: 1 })
  assert.deepEqual(await readJson(file, null), { version: 1 })
  const leftovers = (await fs.readdir(path.dirname(file))).filter((name) => name.includes('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('writeJsonAtomic replaces the previous contents in one step', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'state.json')
  await writeJsonAtomic(file, { step: 1 })
  await writeJsonAtomic(file, { step: 2 })
  assert.deepEqual(await readJson(file, null), { step: 2 })
})

test('writeJsonAtomic applies the requested mode where the platform honours it', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'account.json')
  await writeJsonAtomic(file, { token: 'secret' }, { mode: 0o600 })
  const mode = (await fs.stat(file)).mode & 0o777
  if (process.platform === 'win32') {
    // Windows reports a synthetic mode; the write must still succeed.
    assert.ok(mode !== 0)
  } else {
    assert.equal(mode, 0o600)
  }
})

test('appendJsonLine appends one record per call without rewriting', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'logs', 'day.jsonl')
  await appendJsonLine(file, { n: 1 })
  await appendJsonLine(file, { n: 2 })
  const lines = (await fs.readFile(file, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 2)
  assert.deepEqual(JSON.parse(lines[1]), { n: 2 })
})
