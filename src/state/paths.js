/**
 * Every path this plugin owns, in one place.
 *
 * The plugin never writes outside `~/.dsh/dsh-wechat` except into the agent's own
 * working directory (`.wechat-inbox/` for inbound media). Keeping the mapping in
 * one module means the settings card, `/diag`, the tests and the login script
 * cannot disagree about where the credentials live.
 * @module dsh-wechat-remote/state/paths
 */
import os from 'node:os'
import path from 'node:path'

/** DSH home, honouring the same override the host uses. */
export const DSH_HOME = process.env.DSH_HOME?.trim() ? path.resolve(process.env.DSH_HOME.trim()) : path.join(os.homedir(), '.dsh')

/** Root of everything this plugin persists. */
export const STATE_ROOT = path.join(DSH_HOME, 'dsh-wechat')

/** Saved accounts, one JSON per WeChat account id. */
export const ACCOUNTS_DIR = path.join(STATE_ROOT, 'accounts')

/** Long-poll cursors, one file per account. */
export const SYNC_DIR = path.join(STATE_ROOT, 'sync')

/** Structured logs, one JSONL file per day. */
export const LOGS_DIR = path.join(STATE_ROOT, 'logs')

/** Fallback location for media that cannot be attributed to a workspace. */
export const INBOX_DIR = path.join(STATE_ROOT, 'inbox')

/** QR codes written while pairing from inside DSH (see `src/pairing.js`). */
export const PAIRING_DIR = path.join(STATE_ROOT, 'pairing')

/** Conversation mapping, dedupe window and interaction state. */
export const STATE_FILE = path.join(STATE_ROOT, 'state.json')

/**
 * Credential file for one account.
 * @param {string} accountId
 */
export function accountFile(accountId) {
  return path.join(ACCOUNTS_DIR, `${safeSegment(accountId)}.json`)
}

/**
 * Long-poll cursor file for one account.
 * @param {string} accountId
 */
export function syncFile(accountId) {
  return path.join(SYNC_DIR, `${safeSegment(accountId)}.buf`)
}

/**
 * Log file for one day (local time).
 * @param {Date} [when]
 */
export function logFile(when = new Date()) {
  const day = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`
  return path.join(LOGS_DIR, `${day}.jsonl`)
}

/**
 * Inbound media directory inside a working directory.
 * @param {string} cwd
 */
export function inboxDir(cwd) {
  return path.join(cwd, '.wechat-inbox')
}

/**
 * Reduce anything to one safe path segment.
 *
 * Account ids arrive from the network, so they must never be able to escape the
 * directory they name: everything but letters, digits, `-` and `_` is replaced.
 * @param {string} value
 */
export function safeSegment(value) {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_')
  return cleaned === '' ? '_' : cleaned
}
