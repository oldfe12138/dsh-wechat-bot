/**
 * Duplicate suppression for inbound messages.
 *
 * The long poll replays: after a reconnect the server hands back the same
 * messages from the last cursor, and a network retry can deliver one twice. Each
 * duplicate costs a full agent turn (and, if it carried a tool call, a duplicate
 * tool invocation), so the check has to happen before dispatch.
 *
 * A bounded set is enough — duplicates arrive within minutes, not days — and it
 * bounds memory without a timer.
 * @module dsh-wechat-remote/transport/dedupe
 */

/**
 * @param {object} [options]
 * @param {number} [options.limit] How many ids to remember.
 */
export function createDedupe({ limit = 10_000 } = {}) {
  /** Insertion order == recency, because `Set` keeps insertion order. */
  const seen = new Set()

  return {
    /**
     * @param {string} id
     * @returns {boolean} `true` when this id was already handled.
     */
    check(id) {
      if (seen.has(id)) return true
      seen.add(id)
      if (seen.size > limit) {
        // Evict the oldest quarter at once instead of one per insert, so the
        // common path stays O(1) amortised.
        const drop = Math.floor(limit / 4)
        let removed = 0
        for (const oldest of seen) {
          seen.delete(oldest)
          if (++removed >= drop) break
        }
      }
      return false
    },

    get size() {
      return seen.size
    },
  }
}
