/**
 * Read a session's host-side projection cache, for history we did not witness.
 *
 * `/list` has to name sessions the plugin did not create in this process: the user
 * may have opened them in the desktop GUI, or the plugin may have restarted. The host
 * keeps a per-session projection cache under `~/.dsh/storages/session_projcache` and
 * the `title` / `sessionStats` / `turnOutline` rows hold exactly what a phone wants to
 * see. It is read-only, best-effort and never fatal: any change to the cache format
 * only costs the title, not the command.
 * @module dsh-wechat-remote/state/session-cache
 */

import fs from 'node:fs'
import path from 'node:path'
import { DSH_HOME } from './paths.js'

/**
 * @typedef {object} CachedSessionMeta
 * @property {string} [title]
 * @property {number} [turns]
 * @property {number} [at]
 */

/** Directory the host writes one JSON file per session into. */
const CACHE_DIR = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions')

/**
 * @param {string} sessionId
 * @returns {CachedSessionMeta | null}
 */
export function readSessionCache(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  // Session ids are host-generated (`session-<uuid>` or our own `wechat-…`); a value
  // that could traverse directories must never reach the filesystem.
  if (/^[A-Za-z0-9._-]+$/.test(sessionId) === false) return null
  let raw
  try {
    raw = fs.readFileSync(path.join(CACHE_DIR, `${sessionId}.json`), 'utf8')
  } catch {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const rows = parsed?.record?.rows
  if (rows === undefined || rows === null || typeof rows !== 'object') return null
  /** @type {CachedSessionMeta} */
  const meta = {}
  const title = rows.title?.val
  if (typeof title === 'string' && title.trim() !== '') meta.title = title.trim()
  const turns = rows.sessionStats?.val?.turns
  if (typeof turns === 'number' && Number.isFinite(turns)) meta.turns = turns
  const lastPromptAt = rows.sessionListMetadata?.val?.lastPromptAt
  if (typeof lastPromptAt === 'number' && Number.isFinite(lastPromptAt)) meta.at = lastPromptAt
  if (meta.title === undefined) {
    // Sessions whose title provider never ran still have their first prompt in the
    // turn outline; the opening words are a better label than a UUID.
    const firstPrompt = rows.turnOutline?.val?.turns?.[0]?.prompt
    if (typeof firstPrompt === 'string' && firstPrompt.trim() !== '') meta.title = firstWords(firstPrompt)
  }
  return Object.keys(meta).length === 0 ? null : meta
}

/**
 * @param {string} text
 * @param {number} [max]
 */
export function firstWords(text, max = 16) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}
