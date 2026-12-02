import fs from 'node:fs/promises'
import path from 'node:path'

import { startWeixinLoginWithQr, waitForWeixinLogin } from '../vendor/openclaw-weixin/auth/login-qr.js'
import { saveAccount } from './state/accounts.js'
import { PAIRING_DIR } from './state/paths.js'

/** How long a single QR code stays useful before WeChat refuses it. */
export const QR_TTL_MS = 8 * 60_000

/**
 * Pairing without a terminal.
 *
 * Pairing used to be `node bin/login.mjs`, which prints an ASCII QR into a shell. That
 * works for someone who installed the package by hand, but a plugin installed from the
 * market may never see a terminal — so the same flow is exposed as a slash command that
 * writes the QR to a PNG and reports the path.
 *
 * @param {object} options
 * @param {typeof startWeixinLoginWithQr} [options.startLogin]
 * @param {typeof waitForWeixinLogin} [options.waitLogin]
 * @param {(text: string, file: string) => Promise<void>} [options.writeQr]
 * @param {(account: {accountId: string, token: string, baseUrl: string, userId: string}) => Promise<void>} [options.onPaired]
 * @param {{info?: Function, warn?: Function, error?: Function}} options.logger
 * @param {string} [options.dir]
 */
export function createPairing({ startLogin = startWeixinLoginWithQr, waitLogin = waitForWeixinLogin, writeQr = writeQrPng, onPaired = storeAccount, logger, dir = PAIRING_DIR } = {}) {
  /** @type {Promise<{accountId: string}> | null} */
  let running = null
  let startedAt = 0
  /** @type {string | null} the PNG the settings page shows while a scan is pending. */
  let latestPng = null

  /**
   * Ask WeChat for a QR, write it to a PNG and wait for the scan in the background.
   * @returns {Promise<{qrcodeUrl: string, pngPath: string, accountIdPromise: Promise<{accountId: string}>}>}
   */
  async function begin() {
    if (running !== null && Date.now() - startedAt < QR_TTL_MS) {
      throw new Error('已经有一个二维码在等扫码了，先用那一个；它过期后可以再发一次。')
    }
    const login = await startLogin({})
    const qrcodeUrl = login?.qrcodeUrl
    const sessionKey = login?.sessionKey
    if (typeof qrcodeUrl !== 'string' || qrcodeUrl === '') throw new Error('微信没有返回二维码，稍后再试。')

    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const pngPath = path.join(dir, `qr-${stamp()}.png`)
    await writeQr(qrcodeUrl, pngPath)
    logger.info?.(`pairing: wrote a QR to ${pngPath}; waiting ${Math.round(QR_TTL_MS / 1000)}s for a scan`)

    startedAt = Date.now()
    latestPng = pngPath
    const accountIdPromise = (async () => {
      const result = await waitLogin({ sessionKey, timeoutMs: QR_TTL_MS })
      if (!result?.connected) {
        throw new Error(result?.message ?? '二维码过期了，再发一次。')
      }
      const account = {
        accountId: result.accountId,
        token: result.botToken ?? result.token,
        baseUrl: result.baseUrl,
        userId: result.userId,
      }
      if (!account.accountId || !account.token) throw new Error('绑定成功了，但微信没有返回凭据。')
      await onPaired(account)
      logger.info?.(`paired ${account.accountId} — the transport will restart on it`)
      // Keep the QR around: it is the only record of what the user scanned, and the
      // file is in the 0700 state directory anyway.
      return { accountId: account.accountId, userId: account.userId, baseUrl: account.baseUrl }
    })().finally(() => {
      running = null
    })
    // Nobody awaits this until the command returns; a failed pairing must not become an
    // unhandled rejection that takes the host process down.
    accountIdPromise.catch((error) => logger.warn?.(`pairing did not finish: ${String(error?.message ?? error)}`))
    running = accountIdPromise
    return { qrcodeUrl, pngPath, accountIdPromise }
  }

  return {
    begin,
    /** True while a QR is on screen, so a second `/wechat-pair` can say so. */
    get inFlight() {
      return running !== null
    },
    /**
     * The PNG of the QR that is waiting for a scan, or null once it is spent.
     *
     * The settings page asks for this on every poll, so a finished pairing stops showing an
     * image nobody can use any more.
     */
    get qrPath() {
      return running === null ? null : latestPng
    },
    /** Milliseconds left before WeChat refuses the current code. */
    get expiresInMs() {
      if (running === null) return 0
      return Math.max(0, QR_TTL_MS - (Date.now() - startedAt))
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
