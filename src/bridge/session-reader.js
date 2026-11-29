/**
 * Read one assistant reply out of a session's durable event log.
 *
 * Why the log and not a stream: `assistant/chunk` is a transient projection, not a
 * durable event (since DSH 0.1.5). The only thing that survives a reload — and the
 * only thing a second client can depend on — is `session.snapshotEvents()`, where a
 * finished reply appears as `assistant/message` and a finished turn as `turn/end`.
 *
 * So the reader is a fold over new events since the last observed seq, answering
 * three questions at once: what did it say, is the turn over, and what is it doing
 * right now (for the progress bubble).
 * @module dsh-wechat-remote/bridge/session-reader
 */

/** Events that carry a complete reply body. */
const SETTLED_TYPES = new Set(['assistant/message', 'assistant/attempt'])

/**
 * @typedef {object} ReplyRead
 * @property {string} text       Assistant text, empty when nothing was said.
 * @property {number} settledSeq Seq of the last settled event, `-1` when none.
 * @property {string[]} pendingTools Tools still running.
 * @property {boolean} sawTurnEnd Whether a `turn/end` was seen.
 * @property {string | null} turnError Set when the turn ended in failure.
 * @property {number} lastSeq    Highest seq seen.
 */

/**
 * @param {any[]} events Events from `snapshotEvents()`, ascending by seq.
 * @param {{ afterSeq?: number }} [options]
 * @returns {ReplyRead}
 */
export function readReply(events, { afterSeq = -1 } = {}) {
  let text = ''
  let settledSeq = -1
  let lastSeq = afterSeq
  let sawTurnEnd = false
  let turnError = null
  /** @type {Map<string, string>} callId → tool name */
  const tools = new Map()

  for (const event of events) {
    if (typeof event?.seq === 'number' && event.seq <= afterSeq) continue
    if (typeof event?.seq === 'number') lastSeq = Math.max(lastSeq, event.seq)

    switch (event?.type) {
      case 'turn/start':
        // A new turn invalidates the previous reply, so a retry does not concatenate.
        text = ''
        settledSeq = -1
        sawTurnEnd = false
        turnError = null
        tools.clear()
        break

      case 'turn/end': {
        sawTurnEnd = true
        const reason = event.data?.reason
        if (reason?.kind === 'error') {
          turnError = reason.error?.message ?? 'unknown error'
          settledSeq = event.seq
        }
        break
      }

      case 'tool/call':
        if (event.data?.callId) tools.set(String(event.data.callId), String(event.data.name ?? 'tool'))
        break

      case 'tool/result': {
        const callId = event.data?.message?.source?.callId ?? event.data?.callId
        if (callId !== undefined) tools.delete(String(callId))
        break
      }

      case 'approval/asked':
        // An approval prompt means the turn is parked, not finished; nothing to add.
        break

      case 'approval/decided':
        break

      default:
        break
    }

    if (SETTLED_TYPES.has(event?.type)) {
      const body = messageText(event.data?.message)
      if (body !== '') {
        text = body
        settledSeq = event.seq
      }
    }
  }

  return { text, settledSeq, pendingTools: [...tools.values()], sawTurnEnd, turnError, lastSeq }
}

/**
 * Concatenate the text blocks of one message.
 *
 * Reasoning blocks are deliberately excluded: they are model scratch work, and
 * sending them to WeChat would leak half-formed thinking to whoever holds the phone.
 * @param {any} message
 * @returns {string}
 */
export function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('').trim()
}

/**
 * One line describing what the agent is doing, for the progress bubble.
 *
 * The elapsed time is the point: "thinking… (42s)" tells the reader the turn is
 * alive and how long it has been, which is exactly what a phone user needs before
 * deciding to wait or cancel.
 * @param {string[]} pendingTools
 * @param {number} elapsedMs
 */
export function describePending(pendingTools, elapsedMs) {
  const seconds = Math.max(1, Math.round(elapsedMs / 1000))
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
  if (pendingTools.length === 0) return `thinking… (${elapsed})`
  const shown = pendingTools.slice(0, 3).join(', ')
  const rest = pendingTools.length > 3 ? ` +${pendingTools.length - 3}` : ''
  return `running: ${shown}${rest} (${elapsed})`
}
