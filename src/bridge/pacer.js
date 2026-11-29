/**
 * Outbound pacing.
 *
 * On the iLink bot channel the risk is not "looking human" — it is flooding one
 * conversation, and turning a temporary server hiccup into a retry storm. So every
 * send passes through three limits, per account:
 *
 * - a floor between consecutive messages (`intervalMs`), jittered so a 12-chunk
 *   reply does not arrive on metronome-perfect 1200 ms boundaries,
 * - a rolling budget (`window`), so a long reply cannot spend a whole minute's
 *   allowance at once, and
 * - a daily ceiling (`dailyCap`), the backstop for a bug that replies in a loop.
 *
 * The clock, the sleep and the randomness are injectable so tests can assert on
 * scheduling decisions without waiting in real time.
 * @module dsh-wechat-remote/bridge/pacer
 */

/** The daily ceiling was reached; the caller must decide what to do about it. */
export class PacerLimitError extends Error {
  /** @param {string} message @param {{ used: number, cap: number }} meta */
  constructor(message, { used, cap }) {
    super(message)
    this.name = 'PacerLimitError'
    this.used = used
    this.cap = cap
  }
}

/**
 * @param {object} [options]
 * @param {number} [options.intervalMs] Floor between two sends.
 * @param {{ messages: number, ms: number }} [options.window] Rolling budget.
 * @param {number} [options.jitter] Fraction of `intervalMs` to spread each wait by.
 * @param {number} [options.dailyCap] Hard ceiling per local day; 0 disables it.
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {() => number} [options.random]
 */
export function createPacer({
  intervalMs = 1_200,
  window = { messages: 15, ms: 120_000 },
  jitter = 0.25,
  dailyCap = 0,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
} = {}) {
  /** Send timestamps still inside the window, oldest first. */
  const recent = []
  // `-Infinity` rather than 0: the first send must not be mistaken for "nothing
  // sent yet" when the injected clock legitimately starts at zero.
  let lastSend = Number.NEGATIVE_INFINITY
  let day = dayKey(now())
  let sentToday = 0

  /** Drop timestamps that fell out of the trailing window. */
  const prune = (at) => {
    while (recent.length > 0 && at - recent[0] >= window.ms) recent.shift()
  }

  /** Roll the daily counter over at local midnight. */
  const rollDay = (at) => {
    const key = dayKey(at)
    if (key !== day) {
      day = key
      sentToday = 0
    }
  }

  /** @param {number} base */
  const spread = (base) => {
    if (jitter <= 0) return base
    // Always wait at least the floor: jitter may only stretch it.
    return Math.round(base * (1 + random() * jitter))
  }

  return {
    /**
     * Wait until one more send is allowed, then reserve its slot.
     *
     * Reserving *before* the network call (not after) is deliberate: the budget
     * is about how fast we hand messages to WeChat, and a slow upload must not
     * let the next send jump the queue.
     * @throws {PacerLimitError} when the daily ceiling is reached.
     */
    async acquire() {
      for (;;) {
        const at = now()
        rollDay(at)
        if (dailyCap > 0 && sentToday >= dailyCap) {
          throw new PacerLimitError(`daily send limit reached (${sentToday}/${dailyCap})`, { used: sentToday, cap: dailyCap })
        }
        prune(at)
        const untilInterval = lastSend === Number.NEGATIVE_INFINITY ? 0 : spread(lastSend + intervalMs - at)
        const untilWindow = recent.length >= window.messages ? recent[0] + window.ms - at + 1 : 0
        const wait = Math.max(untilInterval, untilWindow)
        if (wait <= 0) {
          lastSend = at
          sentToday += 1
          recent.push(at)
          return
        }
        await sleep(wait)
      }
    },

    /** How many sends are currently counted against the rolling window. */
    get used() {
      return recent.length
    },

    /** How many sends this account has made today (local time). */
    get sentToday() {
      rollDay(now())
      return sentToday
    },
  }
}

/** @param {number} at */
function dayKey(at) {
  const date = new Date(at)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}
