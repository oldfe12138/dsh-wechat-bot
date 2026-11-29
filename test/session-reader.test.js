import test from 'node:test'
import assert from 'node:assert/strict'
import { readReply, messageText, describePending } from '../src/bridge/session-reader.js'

const event = (seq, type, data = {}) => ({ type, seq, time: 0, data })

test('a finished turn yields its assistant message', () => {
  const events = [
    event(0, 'turn/start'),
    event(1, 'assistant/message', { message: { content: [{ type: 'text', text: 'done.' }] } }),
    event(2, 'turn/end', { reason: { kind: 'completed' } }),
  ]
  const read = readReply(events)
  assert.equal(read.text, 'done.')
  assert.equal(read.sawTurnEnd, true)
  assert.equal(read.turnError, null)
  assert.equal(read.lastSeq, 2)
})

test('reasoning blocks never leak into the reply', () => {
  const events = [
    event(0, 'turn/start'),
    event(1, 'assistant/message', {
      message: {
        content: [
          { type: 'reasoning', text: 'the user probably means X' },
          { type: 'text', text: 'X.' },
        ],
      },
    }),
    event(2, 'turn/end', { reason: { kind: 'completed' } }),
  ]
  assert.equal(readReply(events).text, 'X.')
})

test('a new turn resets the previous reply instead of concatenating', () => {
  const events = [
    event(0, 'turn/start'),
    event(1, 'assistant/message', { message: { content: [{ type: 'text', text: 'first' }] } }),
    event(2, 'turn/end', { reason: { kind: 'completed' } }),
    event(3, 'turn/start'),
    event(4, 'assistant/message', { message: { content: [{ type: 'text', text: 'second' }] } }),
  ]
  const read = readReply(events)
  assert.equal(read.text, 'second')
  assert.equal(read.sawTurnEnd, false)
})

test('an error turn reports its message and settles', () => {
  const events = [
    event(0, 'turn/start'),
    event(1, 'turn/end', { reason: { kind: 'error', error: { message: 'model exploded' } } }),
  ]
  const read = readReply(events)
  assert.equal(read.turnError, 'model exploded')
  assert.equal(read.settledSeq, 1)
  assert.equal(read.sawTurnEnd, true)
})

test('running tools are tracked until their result lands', () => {
  const events = [
    event(0, 'turn/start'),
    event(1, 'tool/call', { callId: 'c1', name: 'bash' }),
    event(2, 'tool/call', { callId: 'c2', name: 'read' }),
  ]
  assert.deepEqual(readReply(events).pendingTools, ['bash', 'read'])
  events.push(event(3, 'tool/result', { message: { source: { callId: 'c1' } } }))
  assert.deepEqual(readReply(events).pendingTools, ['read'])
})

test('afterSeq skips events the caller already consumed', () => {
  const events = [
    event(0, 'turn/start'),
    event(1, 'assistant/message', { message: { content: [{ type: 'text', text: 'old' }] } }),
    event(2, 'turn/end', { reason: { kind: 'completed' } }),
    event(3, 'turn/start'),
    event(4, 'assistant/message', { message: { content: [{ type: 'text', text: 'new' }] } }),
  ]
  const read = readReply(events, { afterSeq: 2 })
  assert.equal(read.text, 'new')
  assert.equal(read.lastSeq, 4)
})

test('messageText ignores non-text content and trims', () => {
  assert.equal(messageText({ content: [{ type: 'text', text: '  hi  ' }] }), 'hi')
  assert.equal(messageText({ content: [{ type: 'image', data: 'x' }] }), '')
  assert.equal(messageText(undefined), '')
})

test('describePending names the tools and the elapsed time', () => {
  assert.equal(describePending([], 42_000), 'thinking… (42s)')
  assert.equal(describePending(['bash'], 65_000), 'running: bash (1m05s)')
  assert.equal(describePending(['a', 'b', 'c', 'd'], 1000), 'running: a, b, c +1 (1s)')
})
