/**
 * Credential storage for WeChat accounts.
 *
 * The token in one of these files is a live session for a personal WeChat
 * account — it can send messages as that person. So: written `0600`, kept under
 * the plugin's own state root, and never logged (see `redactToken` usage in the
 * transport).
 *
 * We store accounts ourselves rather than reusing the vendored `auth/accounts.js`
 * because that module resolves `~/.openclaw` through a process-wide environment
 * variable. A plugin must not reconfigure global state to find its own files, and
 * the settings card needs a layout it can explain.
 * @module dsh-wechat-remote/state/accounts
 */
import fs from 'node:fs/promises'
import { ACCOUNTS_DIR, accountFile } from './paths.js'
import { readJson, writeJsonAtomic } from './store.js'

/**
 * @typedef {object} WeixinAccount
 * @property {string} accountId  `ilink_bot_id` as returned by the QR login.
 * @property {string} token      Bot token; secret.
 * @property {string} [baseUrl]  API base, when the server redirected us.
 * @property {string} [userId]   `ilink_user_id` of the account owner.
 * @property {string} [savedAt]  ISO timestamp of the last write.
 */

/**
 * Every saved account, newest first. Unreadable files are skipped: one corrupt
 * credential must not hide the others.
 * @returns {Promise<WeixinAccount[]>}
 */
export async function listAccounts() {
  let names = []
  try {
    names = await fs.readdir(ACCOUNTS_DIR)
  } catch {
    return []
  }
  const accounts = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const data = await readJson(accountFile(name.slice(0, -'.json'.length)), null)
    if (!data?.token) continue
    accounts.push({ accountId: name.slice(0, -'.json'.length), ...data })
  }
  return accounts.sort((a, b) => String(b.savedAt ?? '').localeCompare(String(a.savedAt ?? '')))
}

/**
 * @param {string} accountId
 * @returns {Promise<WeixinAccount | null>}
 */
export async function loadAccount(accountId) {
  const data = await readJson(accountFile(accountId), null)
  if (!data?.token) return null
  return { accountId, ...data }
}

/**
 * Merge new values into an existing account file.
 * @param {string} accountId
 * @param {{ token?: string, baseUrl?: string, userId?: string }} update
 */
export async function saveAccount(accountId, update) {
  const existing = (await readJson(accountFile(accountId), null)) ?? {}
  const next = {
    ...existing,
    ...(String(update.token ?? '').trim() ? { token: String(update.token).trim() } : {}),
    ...(String(update.baseUrl ?? '').trim() ? { baseUrl: String(update.baseUrl).trim() } : {}),
    ...(update.userId !== undefined ? { userId: String(update.userId).trim() } : {}),
    savedAt: new Date().toISOString(),
  }
  if (!next.token) throw new Error('refusing to save an account without a token')
  await writeJsonAtomic(accountFile(accountId), next, { mode: 0o600 })
  return next
}

/**
 * @param {string} accountId
 */
export async function removeAccount(accountId) {
  await fs.rm(accountFile(accountId), { force: true })
}

/**
 * Resolve which account to run.
 *
 * `configured` wins when it names a saved account; otherwise the most recently
 * saved one is used, so a fresh QR login starts working without touching config.
 * @param {string} configured
 * @returns {Promise<WeixinAccount | null>}
 */
export async function pickAccount(configured) {
  if (configured) {
    const exact = await loadAccount(configured)
    if (exact) return exact
  }
  return (await listAccounts())[0] ?? null
}
