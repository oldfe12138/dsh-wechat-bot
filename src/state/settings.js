/**
 * Operator settings, layered over the loader config.
 *
 * Why not just the loader patch? Because a bundle's `cordis.patch.yml` is copied
 * in with the package: editing it means editing installed files, and an upgrade
 * overwrites it. Worse, writing a second `- insert:` row that mounts this plugin
 * makes the host mount it twice — two poll loops over one account.
 *
 * So the loader config stays minimal (`enabled`, `allowedSenders` for first-run),
 * and everything the operator tunes lives here, next to the credentials.
 * @module dsh-wechat-remote/state/settings
 */
import path from 'node:path'
import { STATE_ROOT } from './paths.js'
import { readJson, writeJsonAtomic } from './store.js'

/** `~/.dsh/dsh-wechat/config.json` */
export const SETTINGS_FILE = path.join(STATE_ROOT, 'config.json')

/**
 * Read the operator's settings. A corrupt file yields `{}` — the schema defaults
 * then apply, which is always a safe configuration.
 * @returns {Promise<Record<string, unknown>>}
 */
export async function loadSettings() {
  const data = await readJson(SETTINGS_FILE, {})
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
}

/**
 * Merge settings over the validated loader config.
 *
 * Only keys the schema knows are allowed through: a typo in `config.json` must
 * not introduce an unknown field the code later trusts.
 * @param {Record<string, any>} config Validated `Config` value.
 * @param {Record<string, unknown>} settings
 */
export function mergeSettings(config, settings) {
  const merged = { ...config }
  for (const key of Object.keys(config)) {
    if (Object.prototype.hasOwnProperty.call(settings, key)) merged[key] = settings[key]
  }
  return merged
}

/**
 * Persist one settings patch (used by the settings card and `/diag`).
 * @param {Record<string, unknown>} patch
 */
export async function writeSettings(patch) {
  const current = await loadSettings()
  const next = { ...current, ...patch }
  await writeJsonAtomic(SETTINGS_FILE, next, { mode: 0o600 })
  return next
}
