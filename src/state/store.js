/**
 * Crash-safe JSON persistence.
 *
 * Two invariants, both learned from the failure modes of the plugins this one is
 * compared against:
 *
 * 1. **Never leave half a file.** A turn can be interrupted by a host restart at
 *    any moment; a truncated `state.json` means the conversation mapping (and
 *    therefore every session id) is lost. Writes go to a sibling `.tmp` file and
 *    are then renamed over the target, which is atomic on NTFS and POSIX alike.
 * 2. **Credentials are 0600.** The token in an account file is a live session for
 *    someone's personal WeChat account. On Windows the mode is advisory, but the
 *    call is cheap and correct on every other platform.
 * @module dsh-wechat-remote/state/store
 */
import fs from 'node:fs/promises'
import syncFs from 'node:fs'
import path from 'node:path'

/**
 * Read JSON, returning `fallback` for anything unreadable.
 *
 * A corrupt file is deliberately not fatal: losing the mapping is annoying, but
 * refusing to boot means the user cannot even reach `/diag` to see why.
 * @template T
 * @param {string} file
 * @param {T} fallback
 * @returns {Promise<T>}
 */
export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * Write JSON atomically, creating parent directories as needed.
 * @param {string} file
 * @param {unknown} value
 * @param {{ mode?: number, indent?: number }} [options] `mode` applies to a
 *   secret-bearing file; `indent` defaults to 2 for anything human-inspectable.
 */
export async function writeJsonAtomic(file, value, options = {}) {
  const { mode, indent = 2 } = options
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const body = `${JSON.stringify(value, null, indent)}\n`
  await fs.writeFile(tmp, body, { encoding: 'utf8', mode: mode ?? 0o644 })
  try {
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true })
    throw error
  }
  if (mode !== undefined) {
    // Some filesystems (and Windows) ignore the creation mode; enforce it once
    // the file is in place so the intent survives regardless.
    await fs.chmod(file, mode).catch(() => {})
  }
}

/**
 * Sync twin of {@link readJson} for state that is consulted inside a getter.
 *
 * The conversation map is read on every inbound message and on `/status`, both of
 * which are synchronous call sites. Keeping one small sync reader beats colouring
 * the whole bridge async for four lines of JSON.
 * @template T
 * @param {string} file
 * @param {T} fallback
 * @returns {T}
 */
export function readJsonSync(file, fallback) {
  try {
    return JSON.parse(syncFs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * Sync twin of {@link writeJsonAtomic}: same tmp+rename dance, no promises.
 * @param {string} file
 * @param {unknown} value
 * @param {{ mode?: number, indent?: number }} [options]
 */
export function writeJsonAtomicSync(file, value, options = {}) {
  const { mode, indent = 2 } = options
  syncFs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    syncFs.writeFileSync(tmp, `${JSON.stringify(value, null, indent)}\n`, { encoding: 'utf8', mode: mode ?? 0o644 })
    syncFs.renameSync(tmp, file)
    if (mode !== undefined) {
      try {
        syncFs.chmodSync(file, mode)
      } catch {}
    }
  } catch (error) {
    try {
      syncFs.rmSync(tmp, { force: true })
    } catch {}
    throw error
  }
}

/**
 * Append one JSON line, creating the file and its directory if needed.
 * @param {string} file
 * @param {unknown} record
 */
export async function appendJsonLine(file, record) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
}
