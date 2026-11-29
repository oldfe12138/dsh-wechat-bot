/**
 * Withdrawing the desktop dialog once the phone has answered.
 *
 * The window does not show approvals itself: it is one more `approval/request`
 * waterfall listener, bridged to the browser by `@deepseek-ai/dsh-api-remotes` and
 * `@deepseek-ai/dsh-api-gateway`. The gateway keeps every pending forwarded event in
 * `pendingRemoteEvents` and hands each browser client a `{ type: 'cancel', eventId }`
 * frame when that event ends — a frame the browser turns into an abort of the
 * listener's `signal`. The dialog's pending entry is bound to that signal
 * (`dsh-client-ui-approval/lib/client.js`, `PendingApproval` constructor), so the
 * abort is what makes the card disappear.
 *
 * The catch: a forwarded event only ends when the *client* answers it, or when its
 * agent context is released. When we answer first, nothing ends it — the host's
 * waterfall is already settled with our value, so the gateway keeps the pending event
 * (and the browser keeps the card) forever. That is the bug this file fixes: end the
 * forwarded event ourselves, exactly the way the gateway would, and push the cancel
 * frame.
 *
 * Everything here touches another package's internals, so every access is guarded: a
 * missing field means "this version does not expose that seam", and the prompt simply
 * stays on the desktop (the old behaviour) instead of throwing into the approval path.
 */

/**
 * @typedef {object} PendingRemoteEvent
 * @property {string} id
 * @property {{ type: string, event: string, eventId: string, agentId: string, request: Record<string, any> }} frame
 * @property {Set<any>} deliveries
 * @property {(outcome: unknown) => void} [resolve]
 * @property {() => void} [releaseSignal]
 * @property {() => void} [releaseContext]
 */

/**
 * Find the forwarded `approval/request` that belongs to one specific ask.
 *
 * Matching is deliberately narrow — one agent, one tool name, and the tool call id
 * when both sides have one. Approving tool A must never withdraw the dialog for an
 * unrelated tool B that happens to be waiting in another session.
 *
 * @param {Map<string, PendingRemoteEvent> | undefined | null} pendingRemoteEvents
 * @param {object} match
 * @param {string | undefined} [match.agentId]
 * @param {string | undefined} [match.toolName]
 * @param {string | undefined} [match.callId]
 * @returns {PendingRemoteEvent | undefined}
 */
export function findPendingApproval(pendingRemoteEvents, { agentId, toolName, callId } = {}) {
  if (!(pendingRemoteEvents instanceof Map)) return undefined
  for (const pending of pendingRemoteEvents.values()) {
    if (pending?.frame?.event !== 'approval/request') continue
    if (agentId !== undefined && pending.frame.agentId !== agentId) continue
    const request = pending.frame.request ?? {}
    if (toolName !== undefined && request.toolName !== toolName) continue
    // `callId` only appears when the asking tool supplied one. Comparing it when both
    // sides have it is the only way to tell two `bash` calls apart.
    if (callId !== undefined && request.callId !== undefined && request.callId !== callId) continue
    return pending
  }
  return undefined
}

/**
 * End one forwarded event the way the gateway does, minus the rejection.
 *
 * `cancelRemoteEvent()` would also reject the forwarding listener's promise. That
 * promise has nobody waiting on it any more (our listener already settled the
 * waterfall), so rejecting it turns a cosmetic cleanup into an unhandled rejection in
 * the host. Resolving it with the decision we already returned is both harmless and
 * truthful.
 *
 * @param {any} gateway `ctx.get('typertGateway')`
 * @param {PendingRemoteEvent} pending
 * @param {string} outcome the decision our listener returned
 * @returns {boolean} whether the browser was told to close the dialog
 */
export function withdrawPendingApproval(gateway, pending, outcome) {
  const pendingRemoteEvents = gateway?.pendingRemoteEvents
  if (!(pendingRemoteEvents instanceof Map)) return false
  if (pendingRemoteEvents.get(pending.id) !== pending) return false

  pendingRemoteEvents.delete(pending.id)
  try {
    pending.releaseSignal?.()
  } catch {}
  try {
    pending.releaseContext?.()
  } catch {}

  let notified = 0
  const deliveries = [...(pending.deliveries ?? [])]
  pending.deliveries?.clear?.()
  for (const client of deliveries) {
    try {
      client?.deliveries?.delete?.(pending.id)
    } catch {}
    try {
      client?.queue?.push?.({ type: 'cancel', eventId: pending.id })
      notified += 1
    } catch {}
  }

  try {
    pending.source?.resolve?.({ kind: 'result', value: outcome })
  } catch {}

  return notified > 0
}
