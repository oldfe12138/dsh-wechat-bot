import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Config, DEFAULT_MAX_TURN_WAIT_MS, DEFAULT_SEND_INTERVAL_MS } from '../src/config.js'

/** Parse a config object the way the loader does before `apply()` sees it. */
function parsed(value) {
  return Config(value)
}

test('defaults deny every sender until pairing happens', () => {
  const config = parsed({})
  assert.deepEqual(config.allowedSenders, [])
  assert.equal(config.enabled, true)
  assert.equal(config.sendIntervalMs, DEFAULT_SEND_INTERVAL_MS)
  assert.equal(config.maxTurnWaitMs, DEFAULT_MAX_TURN_WAIT_MS)
  assert.equal(config.approvalMode, 'ask')
})

test('an unknown approval mode is rejected', () => {
  assert.throws(() => parsed({ approvalMode: 'yolo' }))
})

test('the three documented approval modes are accepted', () => {
  for (const mode of ['ask', 'allow-readonly', 'all']) {
    assert.equal(parsed({ approvalMode: mode }).approvalMode, mode)
  }
})

test('an absurd message length is rejected rather than silently clamped', () => {
  assert.throws(() => parsed({ maxMessageLength: 10 }))
})
