import assert from 'node:assert/strict'
import test from 'node:test'

import { findPendingApproval, withdrawPendingApproval } from '../src/bridge/desktop-prompt.js'

/** One forwarded event the way the gateway stores it. */
function pending(id, { event = 'approval/request', agentId = 'agent-1', toolName = 'pwsh', callId } = {}) {
  /** @type {string[]} */
  const released = []
  /** @type {any[]} */
  const resolutions = []
  return {
    id,
    frame: {
      type: 'waterfall',
      event,
      eventId: id,
      agentId,
      request: { toolName, ...(callId === undefined ? {} : { callId }) },
    },
    deliveries: new Set(),
    released,
    resolutions,
    source: { resolve: (outcome) => resolutions.push(outcome) },
    releaseSignal: () => released.push('signal'),
    releaseContext: () => released.push('context'),
  }
}

test('the matching forwarded approval is found, and unrelated ones are not', () => {
  const mine = pending('evt-1', { callId: 'call-1' })
  const otherTool = pending('evt-2', { toolName: 'bash' })
  const otherCall = pending('evt-3', { callId: 'call-2' })
  const otherAgent = pending('evt-4', { agentId: 'agent-2' })
  const notApproval = pending('evt-5', { event: 'user-questions/request' })
  const map = new Map([mine, otherTool, otherCall, otherAgent, notApproval].map((entry) => [entry.id, entry]))

  assert.equal(findPendingApproval(map, { agentId: 'agent-1', toolName: 'pwsh', callId: 'call-1' }), mine)
  assert.equal(findPendingApproval(map, { agentId: 'agent-9', toolName: 'pwsh' }), undefined)
  // Without a call id on our side, the first `pwsh` for that agent is the one.
  assert.equal(findPendingApproval(map, { agentId: 'agent-1', toolName: 'pwsh' })?.id, 'evt-1')
  assert.equal(findPendingApproval(new Map(), { agentId: 'agent-1', toolName: 'pwsh' }), undefined)
  assert.equal(findPendingApproval(undefined, { agentId: 'agent-1' }), undefined)
  assert.equal(findPendingApproval({}, { agentId: 'agent-1' }), undefined)
})

test('withdrawing ends the forwarded event and hands the browser a cancel frame', () => {
  const frames = []
  const client = { deliveries: new Map([['evt-1', {}]]), queue: { push: (frame) => frames.push(frame) } }
  const entry = pending('evt-1')
  entry.deliveries.add(client)
  const gateway = { pendingRemoteEvents: new Map([['evt-1', entry]]) }

  assert.equal(withdrawPendingApproval(gateway, entry, 'allowed-once'), true)
  assert.deepEqual(frames, [{ type: 'cancel', eventId: 'evt-1' }])
  assert.equal(gateway.pendingRemoteEvents.size, 0)
  assert.equal(client.deliveries.size, 0)
  assert.deepEqual(entry.released, ['signal', 'context'])
  // The forwarding listener is resolved with the decision we already returned, not
  // rejected: rejecting it would be an unhandled rejection in the host.
  assert.deepEqual(entry.resolutions, [{ kind: 'result', value: 'allowed-once' }])
})

test('a host without the forwarded-event registry is left alone instead of throwing', () => {
  const entry = pending('evt-1')
  assert.equal(withdrawPendingApproval(undefined, entry, 'allowed-once'), false)
  assert.equal(withdrawPendingApproval({}, entry, 'allowed-once'), false)
  // Already settled elsewhere: withdrawing twice must not resurrect or double-resolve.
  const gateway = { pendingRemoteEvents: new Map() }
  assert.equal(withdrawPendingApproval(gateway, entry, 'allowed-once'), false)
})
