/**
 * Turn one raw `getUpdates` message into the shape the bridge works with.
 *
 * Two rules matter more than the parsing itself:
 *
 * 1. **Never echo our own output back.** The endpoint returns messages the bot
 *    sent too (`message_type: BOT`); feeding one to the agent would make it
 *    answer itself forever.
 * 2. **A group id that is an empty string is a private chat.** The protocol
 *    writes `group_id: ""` rather than omitting it, so `??` is wrong here and
 *    `||`/explicit emptiness checks are right.
 * @module dsh-wechat-remote/transport/inbound
 */
import { MessageItemType, MessageState, MessageType } from '../../vendor/openclaw-weixin/api/types.js'

/** Item kinds we know how to carry; anything else is reported as unsupported. */
const MEDIA_KINDS = new Map([
  [MessageItemType.IMAGE, 'image'],
  [MessageItemType.VOICE, 'voice'],
  [MessageItemType.FILE, 'file'],
  [MessageItemType.VIDEO, 'video'],
])

/**
 * @typedef {object} InboundItem
 * @property {'text' | 'image' | 'voice' | 'file' | 'video'} kind
 * @property {string} [text] Present for text items.
 * @property {object} [media] Raw media descriptor, decrypted later.
 */

/**
 * @typedef {object} InboundMessage
 * @property {string} id        Server message id; the dedupe key.
 * @property {string} senderId  WeChat id of the human, `from_user_id`.
 * @property {string} conversationId Where the reply must go.
 * @property {string} [contextToken] Opaque token the reply must echo.
 * @property {'dm' | 'group'} chat
 * @property {InboundItem[]} items
 * @property {string} text      Concatenated text items, trimmed.
 * @property {number} timestamp Server timestamp in ms, 0 when absent.
 */

/**
 * @param {any} raw One entry of `resp.msgs`.
 * @returns {InboundMessage | null} `null` when the message must be dropped.
 */
export function normalizeInbound(raw) {
  if (!raw || typeof raw !== 'object') return null
  // Our own sends come back through the same feed.
  if (raw.message_type === MessageType.BOT) return null
  // GENERATING means the sender is still composing; only finished messages are real.
  if (raw.message_state !== undefined && raw.message_state !== MessageState.FINISH && raw.message_state !== MessageState.NEW) return null

  const senderId = String(raw.from_user_id ?? '')
  const groupId = typeof raw.group_id === 'string' ? raw.group_id : ''
  const isGroup = groupId !== ''
  const conversationId = isGroup ? groupId : senderId
  if (conversationId === '') return null

  /** @type {InboundItem[]} */
  const items = []
  for (const item of Array.isArray(raw.item_list) ? raw.item_list : []) {
    if (item?.type === MessageItemType.TEXT) {
      const text = item.text_item?.text
      if (typeof text === 'string' && text !== '') items.push({ kind: 'text', text })
      continue
    }
    const kind = MEDIA_KINDS.get(item?.type)
    if (kind === undefined) continue
    items.push({ kind, media: item })
  }

  const text = items.filter((item) => item.kind === 'text').map((item) => item.text).join('\n').trim()
  if (items.length === 0) return null

  return {
    id: String(raw.message_id ?? raw.msg_id ?? `${senderId}:${raw.create_time ?? ''}`),
    senderId,
    conversationId,
    contextToken: typeof raw.context_token === 'string' ? raw.context_token : undefined,
    chat: isGroup ? 'group' : 'dm',
    items,
    text,
    timestamp: Number(raw.create_time ?? 0) || 0,
  }
}

/**
 * Serialise work per conversation while never blocking the long poll.
 *
 * The failure this prevents is specific and expensive: if the poll loop awaited
 * the handler, one 180-second turn would hold every later message behind it —
 * including the `/cancel` the user sends precisely because that turn is too
 * slow. So `dispatch()` returns a promise the caller ignores, and the loop keeps
 * polling; ordering is enforced only between messages of the same conversation.
 *
 * @param {object} options
 * @param {(message: InboundMessage) => Promise<void> | void} options.handler
 * @param {(error: unknown, message: InboundMessage) => void} [options.onError]
 * @param {(message: InboundMessage) => boolean} [options.isBypass] Interrupting
 *   commands (`/cancel`, `/stop`) skip the queue for that conversation.
 * @param {number} [options.maxQueuePerConversation]
 * @param {(conversationId: string, depth: number) => void} [options.onQueueFull]
 */
export function createInboundScheduler({ handler, onError, isBypass, maxQueuePerConversation = 20, onQueueFull } = {}) {
  /** @type {Map<string, Promise<void>>} Tail of each conversation's chain. */
  const chains = new Map()
  /** @type {Map<string, number>} Depth of each conversation's chain. */
  const depth = new Map()

  /** @param {InboundMessage} message */
  const run = async (message) => {
    try {
      await handler(message)
    } catch (error) {
      onError?.(error, message)
    }
  }

  /**
   * @param {InboundMessage} message
   * @returns {Promise<void>} Resolves when this message finished (or was dropped).
   */
  function dispatch(message) {
    const key = message.conversationId
    const pending = depth.get(key) ?? 0

    if (isBypass?.(message)) {
      // Run immediately: the queued turn is the thing being interrupted.
      return run(message)
    }

    if (pending >= maxQueuePerConversation) {
      onQueueFull?.(key, pending)
      return Promise.resolve()
    }

    const tail = chains.get(key) ?? Promise.resolve()
    depth.set(key, pending + 1)
    // `.then(run, run)`: a rejected tail must not poison every later message.
    const next = tail.then(() => run(message), () => run(message)).finally(() => {
      const left = (depth.get(key) ?? 1) - 1
      if (left <= 0) {
        depth.delete(key)
        chains.delete(key)
      } else {
        depth.set(key, left)
      }
    })
    chains.set(key, next)
    return next
  }

  return {
    dispatch,
    /** Messages queued (not counting the one running) for a conversation. */
    queuedFor: (conversationId) => Math.max(0, (depth.get(conversationId) ?? 0) - 1),
    /** Wait for every chain to settle; used on shutdown and in tests. */
    async drain() {
      while (chains.size > 0) await Promise.allSettled([...chains.values()])
    },
  }
}
