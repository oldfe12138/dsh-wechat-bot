/**
 * Structured logging for the plugin.
 *
 * Two sinks, on purpose:
 * - The DSH log (`ctx.logger`) so an operator reading the host console sees the
 *   same lines the plugin wrote.
 * - A per-day JSONL journal under `~/.dsh/dsh-wechat/logs`, which survives a host
 *   restart and is what `/diag` exports when something "silently stopped".
 *
 * Never throws: a journal write must not be the reason a reply fails.
 * @module dsh-wechat-remote/state/logger
 */
import { appendJsonLine } from './store.js'
import { logFile } from './paths.js'

/**
 * @typedef {{ info: (m: string) => void, warn: (m: string) => void, error: (m: string) => void }} HostLogger
 */

/**
 * @param {object} options
 * @param {HostLogger} [options.host] DSH logger to mirror lines into.
 * @param {boolean} [options.journal] Whether to also write the JSONL journal.
 */
export function createLogger({ host, journal = true } = {}) {
  /** @param {string} level @param {string} message @param {Record<string, unknown>} [fields] */
  const write = (level, message, fields) => {
    const line = `[dsh-wechat] ${message}`
    try {
      if (level === 'error') host?.error(line)
      else if (level === 'warn') host?.warn(line)
      else host?.info(line)
    } catch {
      // A missing host logger is not an error worth propagating.
    }
    if (!journal) return
    // Fire-and-forget: the journal is diagnostics, never a prerequisite.
    void appendJsonLine(logFile(), { time: new Date().toISOString(), level, message, ...fields }).catch(() => {})
  }

  return {
    /** @param {string} message @param {Record<string, unknown>} [fields] */
    info: (message, fields) => write('info', message, fields),
    /** @param {string} message @param {Record<string, unknown>} [fields] */
    warn: (message, fields) => write('warn', message, fields),
    /** @param {string} message @param {Record<string, unknown>} [fields] */
    error: (message, fields) => write('error', message, fields),
  }
}

/** A logger that writes nowhere; handy in tests. */
export const silentLogger = createLogger({ journal: false })
