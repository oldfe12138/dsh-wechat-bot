import fs from 'node:fs/promises'
import path from 'node:path'

import { startWeixinLoginWithQr, waitForWeixinLogin } from '../vendor/openclaw-weixin/auth/login-qr.js'
import { saveAccount } from './state/accounts.js'
import { PAIRING_DIR } from './state/paths.js'

/**
 * How long one code stays useful.
 *
 * WeChat refuses a freshly drawn code after roughly two minutes, which is also why
 * `waitForWeixinLogin` quietly swaps in a new one behind the caller's back. That swap is
 * the reason this module draws its own rounds with a shorter deadline: a code we stopped
 * watching would go stale in the picture while the page still claimed seven minutes.
 */
export const QR_TTL_MS = 90_000

/** How long the page keeps rotating codes before it asks the person to start over. */
export const PAIRING_BUDGET_MS = 10 * 60_000

/** How many codes one `begin()` may spend inside that budget. */
export const MAX_QR_ROUNDS = 6

/**
 * Pairing without a terminal.
 *
 * Pairing used to be `node bin/login.mjs`, which prints an ASCII QR into a shell. That
 * works for someone who installed the package by hand, but a plugin installed from the
 * market may never see a terminal — so the same flow is exposed as a slash command and as
 * a settings tab, both of which need a PNG.
 *
 * The loop is ours rather than the vendor's on purpose: each round draws a fresh code with
 * `force: true`, renders it, and waits no longer than one code lives. When nobody scans in
 * time the next round replaces the picture, so the tab always shows a code that works, and
 * the countdown it displays is the truth about the code currently on screen.
 *
 * @param {object} options
 * @param {typeof startWeixinLoginWithQr} [options.startLogin]
 * @param {typeof waitForWeixinLogin} [options.waitLogin]
 * @param {(text: string, file: string) => Promise<void>} [options.writeQr]
 * @param {(account: {accountId: string, token: string, baseUrl: string, userId: string}) => Promise<void>} [options.onPaired]
 * @param {{info?: Function, warn?: Function, error?: Function}} options.logger
 * @param {string} [options.dir]
 * @param {number} [options.budgetMs]
 */
export function createPairing({
  startLogin = startWeixinLoginWithQr,
  waitLogin = waitForWeixinLogin,
  writeQr = writeQrPng,
  onPaired = storeAccount,
  logger,
  dir = PAIRING_DIR,
  budgetMs = PAIRING_BUDGET_MS,
} = {}) {
  /** Bumped on every `begin()`; a loop that sees a different value stops quietly. */
  let generation = 0
  /** @type {Promise<{accountId: string}> | null} */
  let running = null
  /** @type {string | null} the PNG currently on screen. */
  let latestPng = null
  let latestUrl = ''
  let roundStartedAt = 0
  let expiresAt = 0

  /**
   * Draw one code and render it.
   * @param {string} myGeneration
   * @returns {Promise<{sessionKey: string, qrcodeUrl: string, pngPath: string}>}
   */
  async function drawQr(myGeneration) {
    // `force: true` asks WeChat for a new code even when the vendor still remembers the
    // previous one; without it a "refresh" would hand back the same, already-scanning code.
    const login = await startLogin({ force: true })
    const qrcodeUrl = login?.qrcodeUrl
    const sessionKey = login?.sessionKey
    if (typeof qrcodeUrl !== 'string' || qrcodeUrl === '') throw new Error('微信没有返回二维码，稍后再试。')
    if (typeof sessionKey !== 'string' || sessionKey === '') throw new Error('微信没有返回登录会话，稍后再试。')

    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const pngPath = path.join(dir, `qr-${stamp()}-${myGeneration}.png`)
    await writeQr(qrcodeUrl, pngPath)
    return { sessionKey, qrcodeUrl, pngPath }
  }

  /**
   * Rotate codes until somebody scans one or the budget runs out.
   * @param {number} myGeneration
   * @param {(value: {qrcodeUrl: string, pngPath: string} | Error) => void} firstQr
   * @returns {Promise<{accountId: string, userId?: string, baseUrl?: string}>}
   */
  async function runLoop(myGeneration, firstQr) {
    const deadline = Date.now() + budgetMs
    let announced = false
    let lastMessage = ''
    for (let round = 1; round <= MAX_QR_ROUNDS; round += 1) {
      if (myGeneration !== generation) throw new Error('pairing was restarted')
      if (Date.now() >= deadline) throw new Error(lastMessage || '二维码一直没被扫描，稍后再试。')

      const qr = await drawQr(myGeneration)
      latestPng = qr.pngPath
      latestUrl = qr.qrcodeUrl
      roundStartedAt = Date.now()
      expiresAt = roundStartedAt + QR_TTL_MS
      logger.info?.(
        `pairing: wrote a QR to ${qr.pngPath}; waiting ${Math.round(QR_TTL_MS / 1000)}s for a scan (round ${round}/${MAX_QR_ROUNDS})`,
      )
      if (!announced) {
        announced = true
        firstQr(qr)
      }

      const result = await waitLogin({ sessionKey: qr.sessionKey, timeoutMs: QR_TTL_MS })
      if (myGeneration !== generation) throw new Error('pairing was restarted')
      if (result?.connected) {
        const account = {
          accountId: result.accountId,
          token: result.botToken ?? result.token,
          baseUrl: result.baseUrl,
          userId: result.userId,
        }
        if (!account.accountId || !account.token) throw new Error('绑定成功了，但微信没有返回凭据。')
        await onPaired(account)
        logger.info?.(`paired ${account.accountId} — the transport will restart on it`)
        // Keep the last PNG: it is the only record of what was scanned, and it lives in the
        // 0700 state directory anyway.
        return { accountId: account.accountId, userId: account.userId, baseUrl: account.baseUrl }
      }
      lastMessage = String(result?.message ?? '')
      logger.info?.(`pairing: code ${round} was not scanned${lastMessage === '' ? '' : ` (${lastMessage})`}; drawing another`)
    }
    throw new Error(lastMessage || '二维码一直没有被扫描，稍后再试。')
  }

  /**
   * Put a code on screen.
   *
   * Calling this while a usable code is already waiting returns that code instead of
   * complaining: the tab auto-starts pairing on every open, and a person pressing the
   * button twice should not be told to wait for something they cannot see. Pass
   * `{ rotate: true }` to replace the code on purpose (the button does), or rely on the
   * round timeout, which rotates an unscanned code by itself.
   *
   * @param {{rotate?: boolean}} [options]
   * @returns {Promise<{qrcodeUrl: string, pngPath: string, accountIdPromise: Promise<{accountId: string}>}>}
   */
  async function begin({ rotate = false } = {}) {
    if (running !== null && !rotate && expiresAt > Date.now()) {
      return { qrcodeUrl: latestUrl, pngPath: latestPng ?? '', accountIdPromise: running }
    }

    generation += 1
    const myGeneration = generation

    /** @type {(value: any) => void} */
    let resolveFirst
    /** @type {(error: Error) => void} */
    let rejectFirst
    const firstRound = new Promise((resolve, reject) => {
      resolveFirst = resolve
      rejectFirst = reject
    })

    const accountIdPromise = runLoop(myGeneration, (qr) => resolveFirst(qr))
      .then((account) => {
        // A loop that finished without a first QR (budget already spent) must not leave
        // `begin()` hanging forever.
        rejectFirst(new Error('二维码还没生成出来就结束了，稍后再试。'))
        return account
      })
      .catch((error) => {
        rejectFirst(error instanceof Error ? error : new Error(String(error)))
        throw error
      })
      .finally(() => {
        if (myGeneration === generation) {
          running = null
          expiresAt = 0
        }
      })
    // Nobody awaits this until the command returns; a failed pairing must not become an
    // unhandled rejection that takes the host process down.
    accountIdPromise.catch((error) => logger.warn?.(`pairing did not finish: ${String(error?.message ?? error)}`))
    running = accountIdPromise

    const qr = await firstRound
    return { qrcodeUrl: qr.qrcodeUrl, pngPath: qr.pngPath, accountIdPromise }
  }

  /** Stop waiting on whatever code is on screen. */
  function cancel() {
    if (running === null) return false
    generation += 1
    running = null
    expiresAt = 0
    return true
  }

  return {
    begin,
    cancel,
    /** True while a code is on screen and still worth scanning. */
    get inFlight() {
      return running !== null && expiresAt > Date.now()
    },
    /**
     * The PNG currently waiting for a scan, or null once it is spent.
     *
     * The settings page asks for this on every poll, so a finished pairing stops showing an
     * image nobody can use any more.
     */
    get qrPath() {
      return running === null ? null : latestPng
    },
    /** Milliseconds left before WeChat refuses the code on screen. */
    get expiresInMs() {
      if (running === null) return 0
      return Math.max(0, expiresAt - Date.now())
    },
    /** How long the current round has been on screen, for the page's "waiting" text. */
    get ageMs() {
      return running === null ? 0 : Math.max(0, Date.now() - roundStartedAt)
    },
  }
}

/**
 * Default `onPaired`: persist the fresh credential.
 *
 * `saveAccount` takes `(accountId, update)`, while pairing hands over one object —
 * adapting here keeps the storage API unchanged and stops a successful scan from
 * dying on `update.token` of `undefined`.
 * @param {{accountId: string, token: string, baseUrl?: string, userId?: string}} account
 */
async function storeAccount(account) {
  await saveAccount(account.accountId, {
    token: account.token,
    baseUrl: account.baseUrl,
    userId: account.userId,
  })
}

/** `2026-11-29-2320` — second resolution is plenty, and it keeps old QRs apart. */
function stamp(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * Render the QR as a PNG so the image can be opened from the file manager or dragged
 * into the chat. `qrcode` is a dependency rather than a devDependency: this is the only
 * way a market-installed plugin can show a scannable code.
 */
async function writeQrPng(text, file) {
  const { default: QRCode } = await import('qrcode')
  await QRCode.toFile(file, text, { width: 512, margin: 2, errorCorrectionLevel: 'M' })
  await fs.chmod(file, 0o600).catch(() => {})
}
