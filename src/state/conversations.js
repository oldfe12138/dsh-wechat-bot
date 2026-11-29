/**
 * Persist which DSH session belongs to which WeChat conversation.
 *
 * This is the one piece of state that must survive a restart: the iLink side keeps
 * delivering messages to a conversation id it invented, and the DSH side keeps a
 * session under an id we invented. Without the mapping, every restart would silently
 * start a fresh session and the user's context would evaporate.
 * @module dsh-wechat-remote/state/conversations
 */

import { readJsonSync, writeJsonAtomicSync } from './store.js'
import { STATE_FILE } from './paths.js'

/**
 * @typedef {object} ConversationWorkspace
 * @property {string} [id] registry id, when the host knows this directory
 * @property {string} [path] absolute directory
 * @property {string} [title] what `/ws` shows the user
 */

/**
 * @typedef {object} ConversationRecord
 * @property {string} [sessionId]
 * @property {string} [title]
 * @property {number} [createdAt]
 * @property {number} [lastUsedAt]
 * @property {string[]} [lines] sessions this chat used before `sessionId`, newest first
 * @property {ConversationWorkspace} [workspace] where this chat's sessions live
 */

/** @returns {{ conversations: Record<string, ConversationRecord> }} */
export function loadConversations() {
  const raw = readJsonSync(STATE_FILE, { conversations: {} })
  const conversations = raw?.conversations && typeof raw.conversations === 'object' ? raw.conversations : {}
  /** @type {Record<string, ConversationRecord>} */
  const clean = {}
  for (const [conversationId, record] of Object.entries(conversations)) {
    // A chat may remember where it works before it has a session: `/ws` on a fresh
    // conversation only stores the directory, and dropping that record would send the
    // next message back to the host's default folder. The same goes for a chat that
    // was just moved to another folder — its earlier sessions stay in `lines` so
    // `/use` can return to them.
    const hasSession = typeof record?.sessionId === 'string' && record.sessionId !== ''
    const hasWorkspace = record?.workspace !== undefined && record.workspace !== null
    const hasLines = Array.isArray(record?.lines) && record.lines.length > 0
    if (hasSession || hasWorkspace || hasLines) clean[conversationId] = record
  }
  return { conversations: clean }
}

/**
 * @param {Record<string, ConversationRecord>} conversations
 */
export function saveConversations(conversations) {
  writeJsonAtomicSync(STATE_FILE, { conversations }, { mode: 0o600 })
}

/**
 * @param {string} conversationId
 * @param {string} sessionId
 * @param {string} [title]
 */
export function rememberConversation(conversationId, sessionId, title) {
  const { conversations } = loadConversations()
  const previous = conversations[conversationId]
  const lines = (previous?.lines ?? []).filter((id) => id !== sessionId)
  const previousSession = typeof previous?.sessionId === 'string' && previous.sessionId !== '' ? previous.sessionId : undefined
  // Only a real earlier session becomes a line: a chat may already have a workspace
  // (or a title) without ever having opened a session.
  if (previousSession !== undefined && previousSession !== sessionId && lines.includes(previousSession) === false) {
    lines.unshift(previousSession)
  }
  conversations[conversationId] = {
    sessionId,
    ...(lines.length === 0 ? {} : { lines: lines.slice(0, 20) }),
    ...(title === undefined ? (previous?.title === undefined ? {} : { title: previous.title }) : { title }),
    ...(previous?.workspace === undefined ? {} : { workspace: previous.workspace }),
    createdAt: previous?.createdAt ?? Date.now(),
    lastUsedAt: Date.now(),
  }
  saveConversations(conversations)
  return conversations[conversationId]
}

/**
 * Remember where one chat works.
 *
 * The workspace is a property of the chat, not of the plugin: two conversations can
 * point at different projects, and switching one must not move the other. A session's
 * directory is fixed when the host creates it, so switching takes effect on the next
 * new session (`/ws` drops the live one).
 * @param {string} conversationId
 * @param {ConversationWorkspace | null} workspace
 */
export function setWorkspace(conversationId, workspace) {
  const { conversations } = loadConversations()
  const previous = conversations[conversationId] ?? { createdAt: Date.now() }
  /** @type {ConversationRecord} */
  const next = { ...previous, lastUsedAt: Date.now() }
  if (workspace === null) delete next.workspace
  else next.workspace = workspace
  conversations[conversationId] = next
  saveConversations(conversations)
  return next.workspace ?? null
}

/**
 * @param {string} conversationId
 * @returns {ConversationWorkspace | null}
 */
export function workspaceOf(conversationId) {
  return loadConversations().conversations[conversationId]?.workspace ?? null
}

/**
 * Make an already-known session current again, without creating anything.
 *
 * `/use 2` must not fork a session: the whole point is to get the earlier context
 * back. The session is cold until the next message, and `ensureAgent` resumes it
 * then, so switching costs no model tokens.
 * @param {string} conversationId
 * @param {string} sessionId
 * @returns {boolean} whether the conversation has that session.
 */
export function adoptSession(conversationId, sessionId) {
  const { conversations } = loadConversations()
  const record = conversations[conversationId]
  if (record === undefined) return false
  const known = [record.sessionId, ...(record.lines ?? [])].filter((id) => typeof id === 'string' && id !== '')
  if (known.includes(sessionId) === false) return false
  rememberConversation(conversationId, sessionId)
  return true
}

/**
 * Forget which session is current, keeping it as a past line.
 *
 * Switching workspace needs this: a session's directory is fixed at creation, so
 * "move this chat to another folder" means "stop resuming that session here". The
 * old session stays in `lines` and `/use` can bring it back.
 * @param {string} conversationId
 */
export function clearSession(conversationId) {
  const { conversations } = loadConversations()
  const record = conversations[conversationId]
  if (record === undefined) return false
  const known = [record.sessionId, ...(record.lines ?? [])].filter((id) => typeof id === 'string' && id !== '')
  const lines = known.filter((id, index) => known.indexOf(id) === index)
  delete record.sessionId
  if (lines.length === 0) delete record.lines
  else record.lines = lines.slice(0, 20)
  record.lastUsedAt = Date.now()
  conversations[conversationId] = record
  saveConversations(conversations)
  return true
}

/**
 * Every session this chat has used, current first.
 * @param {string} conversationId
 * @returns {{ sessionId: string, current: boolean }[]}
 */
export function linesFor(conversationId) {
  const record = loadConversations().conversations[conversationId]
  if (record === undefined) return []
  const current = typeof record.sessionId === 'string' && record.sessionId !== '' ? record.sessionId : undefined
  const past = (record.lines ?? []).filter((id) => id !== current)
  const ids = current === undefined ? past : [current, ...past]
  return ids.map((sessionId, index) => ({ sessionId, current: index === 0 && current !== undefined }))
}

/**
 * @param {string} conversationId
 */
export function forgetConversation(conversationId) {
  const { conversations } = loadConversations()
  if (conversations[conversationId] === undefined) return false
  delete conversations[conversationId]
  saveConversations(conversations)
  return true
}

/**
 * @param {string} conversationId
 * @returns {string | null}
 */
export function sessionFor(conversationId) {
  return loadConversations().conversations[conversationId]?.sessionId ?? null
}

/**
 * The reverse lookup, used to decide whether an approval belongs to us.
 *
 * The approval waterfall hands over an agent, not a conversation, so every
 * incoming decision has to be mapped back before we may answer it. A session we
 * do not own must fall through to the next answerer (the desktop UI).
 * @param {string} sessionId
 * @returns {string | null} the conversation that owns the session.
 */
export function conversationForSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  for (const [conversationId, record] of Object.entries(loadConversations().conversations)) {
    if (record.sessionId === sessionId) return conversationId
  }
  return null
}
