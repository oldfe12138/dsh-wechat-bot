/**
 * Remember, for good, which sessions a chat has used.
 *
 * `conversations.js` keeps one current session plus a bounded list of past lines, and
 * every write replaces that list wholesale. A line vanishes whenever the write that
 * carried it decided the session held nothing — a fresh install, a re-pair, a
 * host cache that has not been written yet, a race between two writes. Once it is
 * gone the mapping cannot be rebuilt from scratch: the session itself survives under
 * `~/.dsh/sessions`, but nothing says which chat it belonged to.
 *
 * So this module records the same fact twice more, in forms that cannot be rewritten
 * by a bug in the list bookkeeping:
 *
 * - an append-only journal (`lines.jsonl`) written on every turn, never pruned;
 * - a recovery pass over evidence the plugin already produced: its own logs
 *   (`created session X for conversation Y`) and the legacy `wechat-<conversation>-…`
 *   session directories the first builds created inside their own bucket.
 *
 * Anything recovered here is a hint, not a promise: `conversations.js` still checks
 * the host cache before showing a line, and `/forget` still wins.
 * @module dsh-wechat-remote/state/line-journal
 */

import fs from 'node:fs'
import path from 'node:path'
import { DSH_HOME, LOGS_DIR, STATE_ROOT, safeSegment } from './paths.js'

/**
 * @typedef {object} JournalEntry
 * @property {string} sessionId
 * @property {number} [at] when the session was last used, when known
 */

/** One JSON object per line, appended and never rewritten. */
const JOURNAL_FILE = path.join(STATE_ROOT, 'lines.jsonl')

/**
 * Record that a chat used a session.
 *
 * Failing to write is not worth an error: this is a safety net under state that is
 * already saved, and the plugin must keep answering messages on a read-only disk.
 * @param {string} conversationId
 * @param {string} sessionId
 * @param {number} [at]
 */
export function appendLine(conversationId, sessionId, at) {
  if (typeof conversationId !== 'string' || conversationId === '') return
  if (typeof sessionId !== 'string' || sessionId === '') return
  try {
    fs.mkdirSync(STATE_ROOT, { recursive: true })
    const row = { conversationId, sessionId, ...(typeof at === 'number' ? { at } : {}) }
    fs.appendFileSync(JOURNAL_FILE, `${JSON.stringify(row)}\n`, { mode: 0o600 })
  } catch {
    // Best effort by design.
  }
}

/**
 * The journaled sessions of one chat, in the order they were first written.
 * @param {string} conversationId
 * @returns {JournalEntry[]}
 */
export function journalLines(conversationId) {
  let raw
  try {
    raw = fs.readFileSync(JOURNAL_FILE, 'utf8')
  } catch {
    return []
  }
  /** @type {Map<string, JournalEntry>} */
  const found = new Map()
  for (const row of raw.split('\n')) {
    if (row.trim() === '') continue
    let parsed
    try {
      parsed = JSON.parse(row)
    } catch {
      continue
    }
    if (parsed?.conversationId !== conversationId) continue
    if (typeof parsed?.sessionId !== 'string' || parsed.sessionId === '') continue
    const previous = found.get(parsed.sessionId)
    const at = typeof parsed.at === 'number' ? parsed.at : undefined
    if (previous === undefined) found.set(parsed.sessionId, { sessionId: parsed.sessionId, ...(at === undefined ? {} : { at }) })
    else if (at !== undefined && (previous.at === undefined || at > previous.at)) previous.at = at
  }
  return [...found.values()]
}

/**
 * Sessions of one chat found in evidence the plugin wrote earlier.
 *
 * Cached for the lifetime of the process: both sources are append-only history, and
 * a session created after startup goes through the journal anyway.
 * @param {string} conversationId
 * @returns {JournalEntry[]}
 */
export function recoveredLines(conversationId) {
  const cached = recoveryCache.get(conversationId)
  if (cached !== undefined) return cached
  /** @type {Map<string, JournalEntry>} */
  const found = new Map()
  const record = (sessionId, at) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const previous = found.get(sessionId)
    if (previous === undefined) {
      found.set(sessionId, { sessionId, ...(at === undefined ? {} : { at }) })
      return
    }
    if (at !== undefined && (previous.at === undefined || at > previous.at)) previous.at = at
  }
  for (const entry of logSessions()) if (entry.conversationId === conversationId) record(entry.sessionId, entry.at)
  const prefix = `wechat-${safeSegment(conversationId)}-`
  for (const entry of sessionDirectories()) if (entry.sessionId.startsWith(prefix)) record(entry.sessionId, entry.at)
  const lines = [...found.values()]
  recoveryCache.set(conversationId, lines)
  return lines
}

/** @type {Map<string, JournalEntry[]>} */
const recoveryCache = new Map()

/**
 * @typedef {object} LoggedSession
 * @property {string} sessionId
 * @property {string} conversationId
 * @property {number} [at]
 */

/**
 * Every `created/continuing session` line the plugin ever logged, this and older
 * installs (a re-install moves the state root to `dsh-wechat.bak-<stamp>`).
 * @returns {LoggedSession[]}
 */
function logSessions() {
  if (logCache !== undefined) return logCache
  /** @type {LoggedSession[]} */
  const entries = []
  for (const dir of logDirectories()) {
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    names.sort()
    for (const name of names) {
      if (name.endsWith('.jsonl') === false) continue
      let raw
      try {
        raw = fs.readFileSync(path.join(dir, name), 'utf8')
      } catch {
        continue
      }
      for (const row of raw.split('\n')) {
        const entry = parseLogRow(row)
        if (entry !== null) entries.push(entry)
      }
    }
  }
  logCache = entries
  return entries
}

/** @type {LoggedSession[] | undefined} */
let logCache

/**
 * @param {string} row
 * @returns {LoggedSession | null}
 */
function parseLogRow(row) {
  if (row.trim() === '') return null
  let msg = row
  /** @type {number | undefined} */
  let at
  try {
    const parsed = JSON.parse(row)
    // Current builds log under `msg`, the first ones under `message`.
    const text = typeof parsed?.msg === 'string' ? parsed.msg : parsed?.message
    if (typeof text === 'string') msg = text
    const time = parsed.time ?? parsed.timestamp
    if (typeof time === 'string') {
      const stamp = Date.parse(time)
      if (Number.isFinite(stamp)) at = stamp
    } else if (typeof time === 'number' && Number.isFinite(time)) {
      at = time
    }
  } catch {
    // Not JSON: an older build may have written plain text, and the message regex
    // still finds the ids.
  }
  const match = /^(?:created|continuing) session (\S+) for conversation (\S+)/.exec(msg)
  if (match === null) return null
  return { sessionId: match[1], conversationId: match[2], ...(at === undefined ? {} : { at }) }
}

/** @returns {string[]} */
function logDirectories() {
  /** @type {string[]} */
  const dirs = [LOGS_DIR]
  let names = []
  try {
    names = fs.readdirSync(path.dirname(STATE_ROOT))
  } catch {
    names = []
  }
  for (const name of names) {
    if (name.startsWith('dsh-wechat.') === false) continue
    if (name.endsWith('.bak') === false && /\.bak-/.test(name) === false && /\.old$/.test(name) === false) continue
    dirs.push(path.join(path.dirname(STATE_ROOT), name, 'logs'))
  }
  return dirs
}

/**
 * Session folders on disk, whatever bucket the host put them in.
 * @returns {{ sessionId: string, at?: number }[]}
 */
function sessionDirectories() {
  /** @type {{ sessionId: string, at?: number }[]} */
  const found = []
  const root = path.join(DSH_HOME, 'sessions')
  let buckets = []
  try {
    buckets = fs.readdirSync(root)
  } catch {
    return found
  }
  for (const bucket of buckets) {
    let names = []
    try {
      names = fs.readdirSync(path.join(root, bucket))
    } catch {
      continue
    }
    for (const name of names) {
      const full = path.join(root, bucket, name)
      let stat
      try {
        stat = fs.statSync(full)
      } catch {
        continue
      }
      if (stat.isDirectory() === false) continue
      found.push({ sessionId: name, at: stat.mtimeMs })
    }
  }
  return found
}
