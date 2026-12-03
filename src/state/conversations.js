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
import { readSessionCache } from './session-cache.js'
import { appendLine, journalLines, recoveredLines } from './line-journal.js'

/**
 * @typedef {object} ConversationWorkspace
 * @property {string} [id] registry id, when the host knows this directory
 * @property {string} [path] absolute directory
 * @property {string} [title] what `/ws` shows the user
 */

/**
 * @typedef {object} LineInfo
 * @property {string} [title] what the host calls this session
 * @property {number} [turns] completed turns, the proof that it holds a conversation
 * @property {number} [at] last time this line was used
 */

/**
 * @typedef {object} ConversationRecord
 * @property {string} [sessionId]
 * @property {string} [title]
 * @property {number} [createdAt]
 * @property {number} [lastUsedAt]
 * @property {string[]} [lines] sessions this chat used before `sessionId`, newest first
 * @property {string[]} [forgotten] sessions `/forget` removed, which must stay removed
 * @property {string[]} [removed] sessions `/rm` deleted, which must not be listed again
 * @property {Record<string, LineInfo>} [info] per-session title/turn bookkeeping
 * @property {ConversationWorkspace} [workspace] where this chat's sessions live
 */

/** How many past lines one chat may keep. */
const MAX_LINES = 20

/**
 * A line is worth showing only if something happened in it.
 *
 * Switching workspace or starting a new line before the first message used to leave
 * an empty session behind, and `/list` then counted lines the user never talked to.
 * @param {ConversationRecord} record
 * @param {string} sessionId
 */
function holdsConversation(record, sessionId) {
  const info = record.info?.[sessionId]
  return typeof info?.title === 'string' || (info?.turns ?? 0) > 0
}

/**
 * Remember something about one session line.
 * @param {string} conversationId
 * @param {string} sessionId
 * @param {{ title?: string, turn?: boolean, turns?: number, at?: number }} patch
 */
export function noteLine(conversationId, sessionId, patch) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const { conversations } = loadConversations()
  const record = conversations[conversationId] ?? { createdAt: Date.now() }
  const info = { ...(record.info?.[sessionId] ?? {}) }
  if (patch.title !== undefined) info.title = patch.title
  if (patch.turn === true) info.turns = (info.turns ?? 0) + 1
  // Backfilled counts come from the host cache and may be larger than what this
  // process observed; they must never go backwards.
  if (patch.turns !== undefined && patch.turns > (info.turns ?? 0)) info.turns = patch.turns
  // A backfilled timestamp is the session's real last activity, which is more
  // useful in `/list` than the moment the backfill ran.
  info.at = patch.at ?? Date.now()
  record.info = { ...(record.info ?? {}), [sessionId]: info }
  conversations[conversationId] = record
  // The line list is replaced wholesale on every write, so one bad write loses it;
  // the journal is the copy that cannot be lost that way.
  appendLine(conversationId, sessionId, info.at)
  saveConversations(conversations)
  return info
}

/**
 * What we know about one line.
 * @param {string} conversationId
 * @param {string} sessionId
 * @returns {LineInfo | undefined}
 */
export function lineInfoOf(conversationId, sessionId) {
  return loadConversations().conversations[conversationId]?.info?.[sessionId]
}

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
    // A chat that only remembers deletions (`/rm`, `/forget`) still owns state: dropping
    // that record would let the deleted sessions and workspaces come back on the next
    // `/list`, because nothing would be left to say "these are gone".
    const hasMarks =
      (Array.isArray(record?.removed) && record.removed.length > 0) ||
      (Array.isArray(record?.forgotten) && record.forgotten.length > 0)
    if (hasSession || hasWorkspace || hasLines || hasMarks) clean[conversationId] = record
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
  // (or a title) without ever having opened a session, and a line in which nothing
  // was ever said would only clutter `/list`.
  const keepPrevious = previousSession !== undefined && previous !== undefined && holdsLine(previous, previousSession)
  if (keepPrevious && previousSession !== sessionId && lines.includes(previousSession) === false) {
    lines.unshift(previousSession)
  }
  const kept = lines.slice(0, MAX_LINES)
  // Coming back to a line the user asked us to forget is not a resurrection: only
  // `/forget` writes this list, and it is cleared by the same chat's next use.
  const forgotten = (previous?.forgotten ?? []).filter((id) => id !== sessionId)
  conversations[conversationId] = {
    sessionId,
    ...(kept.length === 0 ? {} : { lines: kept }),
    ...(forgotten.length === 0 ? {} : { forgotten }),
    ...trimInfo(previous?.info, [sessionId, ...kept]),
    ...(title === undefined ? (previous?.title === undefined ? {} : { title: previous.title }) : { title }),
    ...(previous?.workspace === undefined ? {} : { workspace: previous.workspace }),
    createdAt: previous?.createdAt ?? Date.now(),
    lastUsedAt: Date.now(),
  }
  appendLine(conversationId, sessionId)
  saveConversations(conversations)
  return conversations[conversationId]
}

/**
 * Whether an earlier session should stay in `lines`.
 *
 * Records written before `info` existed carry no turn counts; keeping those lines is
 * the only way their context stays reachable, so unknown means keep. A session this
 * process created but never used can still be a real conversation — the desktop GUI
 * may have talked in it — so the host cache gets the last word before a line is
 * dropped for good.
 * @param {ConversationRecord} record
 * @param {string} sessionId
 */
function holdsLine(record, sessionId) {
  const info = record.info?.[sessionId]
  if (info === undefined) return true
  if (holdsConversation(record, sessionId)) return true
  const cached = readSessionCache(sessionId)
  return cached !== null && ((cached.turns ?? 0) > 0 || cached.title !== undefined)
}

/**
 * @typedef {object} KnownSession
 * @property {string | undefined} current
 * @property {string[]} ids current first, then the past lines newest first
 * @property {Map<string, 'state' | 'history'>} origins
 */

/**
 * Every session this chat is known to have used, current first.
 *
 * `lines` only carries what the last write happened to remember: a re-pair or a write
 * landing before the host cache exists can drop a session that definitely held a
 * conversation. The journal and the recovery pass re-add those, so history the user
 * can still resume from the desktop GUI stays visible on the phone.
 * @param {ConversationRecord | undefined} record
 * @param {string} conversationId
 * @returns {KnownSession}
 */
function knownSessions(record, conversationId) {
  const current = typeof record?.sessionId === 'string' && record.sessionId !== '' ? record.sessionId : undefined
  /** @type {Map<string, 'state' | 'history'>} */
  const origins = new Map()
  /** @type {string[]} */
  const ids = []
  const push = (id, origin) => {
    if (origins.has(id)) return
    origins.set(id, origin)
    ids.push(id)
  }
  if (current !== undefined) push(current, 'state')
  for (const id of record?.lines ?? []) if (typeof id === 'string' && id !== '') push(id, 'state')
  /** @type {{ sessionId: string, at?: number }[]} */
  const extra = []
  for (const entry of [...journalLines(conversationId), ...recoveredLines(conversationId)]) {
    if (origins.has(entry.sessionId)) continue
    origins.set(entry.sessionId, 'history')
    extra.push(entry)
  }
  extra.sort((left, right) => (right.at ?? 0) - (left.at ?? 0))
  for (const entry of extra) ids.push(entry.sessionId)
  const forgotten = new Set(record?.forgotten ?? [])
  return { current, ids: ids.filter((id) => forgotten.has(id) === false), origins }
}

/**
 * Whether a known session may be listed.
 *
 * A line the record already listed was trusted by a build that knew more than the
 * cache does now; a line recovered from the logs is only a claim that the session
 * was created, so the host cache gets to veto it.
 * @param {ConversationRecord} record
 * @param {string} sessionId
 * @param {'state' | 'history'} origin
 */
function keepsLine(record, sessionId, origin) {
  if (origin === 'state') return holdsLine(record, sessionId)
  if (record.info?.[sessionId] !== undefined) return holdsLine(record, sessionId)
  const cached = readSessionCache(sessionId)
  return cached !== null && ((cached.turns ?? 0) > 0 || cached.title !== undefined)
}

/**
 * The lines worth showing: current first, at most `cap` of them.
 * @param {KnownSession} known
 * @param {ConversationRecord} record
 * @param {number} [cap]
 */
function listedIds(known, record, cap = MAX_LINES) {
  const ids = known.ids.filter((id) => keepsLine(record, id, known.origins.get(id) ?? 'history'))
  const current = known.current !== undefined && ids.includes(known.current) ? [known.current] : []
  const past = ids.filter((id) => current.includes(id) === false)
  return [...current, ...past.slice(0, cap)]
}

/**
 * Keep only the bookkeeping entries of sessions that are still listed.
 * @param {Record<string, LineInfo> | undefined} info
 * @param {string[]} ids
 */
function trimInfo(info, ids) {
  if (info === undefined) return {}
  /** @type {Record<string, LineInfo>} */
  const kept = {}
  for (const id of ids) if (info[id] !== undefined) kept[id] = info[id]
  return Object.keys(kept).length === 0 ? {} : { info: kept }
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
  const known = knownSessions(record, conversationId).ids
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
  // A line that never held a message is not worth returning to: `/ws` and `/new`
  // both land here, and keeping empty sessions made `/list` show phantom entries.
  // The merged view is what gets stored, so dropping the current session can no
  // longer take a line the record had forgotten along with it.
  const lines = listedIds(knownSessions(record, conversationId), record)
  delete record.sessionId
  if (lines.length === 0) delete record.lines
  else record.lines = lines
  const trimmed = trimInfo(record.info, lines)
  if (trimmed.info === undefined) delete record.info
  else record.info = trimmed.info
  record.lastUsedAt = Date.now()
  conversations[conversationId] = record
  saveConversations(conversations)
  return true
}

/**
 * Drop one line from the history, current or past.
 *
 * `linesFor` prunes empty sessions on its own, but a line left over from an older
 * build (no title, no turn count) cannot be judged, and `/list` would keep counting
 * it forever. `/forget` is the deliberate removal for exactly that case.
 * @param {string} conversationId
 * @param {string} sessionId
 * @returns {boolean} whether the chat knew this session
 */
export function forgetLine(conversationId, sessionId) {
  const { conversations } = loadConversations()
  const record = conversations[conversationId]
  if (record === undefined) return false
  const known = knownSessions(record, conversationId).ids.includes(sessionId)
  if (known === false) return false
  const wasCurrent = record.sessionId === sessionId
  const lines = (record.lines ?? []).filter((id) => id !== sessionId)
  if (wasCurrent) delete record.sessionId
  if (lines.length === 0) delete record.lines
  else record.lines = lines
  // History recovered from the journal must not reappear after the user removed it,
  // so the removal itself is remembered instead of the line.
  record.forgotten = [...(record.forgotten ?? []).filter((id) => id !== sessionId), sessionId].slice(-MAX_LINES)
  // The current session keeps its bookkeeping even though it is not in `lines`.
  const living = [record.sessionId, ...lines].filter((id) => typeof id === 'string' && id !== '')
  const trimmed = trimInfo(record.info, living)
  if (trimmed.info === undefined) delete record.info
  else record.info = trimmed.info
  record.lastUsedAt = Date.now()
  conversations[conversationId] = record
  saveConversations(conversations)
  return true
}

/**
 * Every session this chat has used, current first.
 * @param {string} conversationId
 * @returns {{ sessionId: string, current: boolean, title?: string, turns?: number, at?: number }[]}
 */
export function linesFor(conversationId) {
  const record = loadConversations().conversations[conversationId]
  if (record === undefined) return []
  const known = knownSessions(record, conversationId)
  const ids = listedIds(known, record)
  return ids.map((sessionId) => {
    const info = record.info?.[sessionId]
    const line = { sessionId, current: known.current !== undefined && sessionId === known.current }
    if (typeof info?.title === 'string' && info.title !== '') line.title = info.title
    if (info?.turns !== undefined) line.turns = info.turns
    if (info?.at !== undefined) line.at = info.at
    // A recovered line has no bookkeeping of its own; the host cache is what makes it
    // show a name instead of a UUID.
    if (line.title === undefined || line.turns === undefined) {
      const cached = readSessionCache(sessionId)
      if (cached !== null) {
        if (line.title === undefined && cached.title !== undefined) line.title = cached.title
        if (line.turns === undefined && cached.turns !== undefined) line.turns = cached.turns
        if (line.at === undefined && cached.at !== undefined) line.at = cached.at
      }
    }
    return line
  })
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
 * Sessions this chat deleted outright (`/rm`), which must not come back into `/list`.
 *
 * `/list` no longer lists only this chat's own lines: it lists the workspace, so a
 * session deleted here would reappear on the next read unless the deletion itself is
 * remembered. `forgotten` is not enough — it means "stop counting this as one of my
 * lines", while a removed session must also disappear from the workspace catalog.
 * @param {string} conversationId
 * @returns {Set<string>}
 */
export function removedSessions(conversationId) {
  const record = loadConversations().conversations[conversationId]
  const ids = record?.removed
  return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id !== '') : [])
}

/**
 * Remember that a session was deleted from this chat.
 * @param {string} conversationId
 * @param {string} sessionId
 */
export function markRemoved(conversationId, sessionId) {
  const { conversations } = loadConversations()
  const record = conversations[conversationId] ?? { createdAt: Date.now() }
  const removed = (record.removed ?? []).filter((id) => id !== sessionId)
  removed.push(sessionId)
  record.removed = removed.slice(-MAX_LINES)
  record.lastUsedAt = Date.now()
  conversations[conversationId] = record
  saveConversations(conversations)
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
