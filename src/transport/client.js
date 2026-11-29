/**
 * The WeChat iLink client: one account, one long-poll loop, one send queue.
 *
 * Everything protocol-shaped lives in `vendor/openclaw-weixin` (the vendored
 * Tencent implementation); this module owns the parts that are *policy*:
 *
 * - **It never awaits a handler.** The loop's only job is to poll, normalise and
 *   hand off (see `createInboundScheduler`). A turn that runs for minutes must
 *   not stop `/cancel` from arriving.
 * - **It treats `errcode` as a failure even when `ret` is absent.** An expired
 *   session comes back as `{ errcode: -14 }` with no `ret`; a loop that only
 *   checks `ret` spins forever, silently, while the user sees no replies.
 * - **It persists the cursor after every poll** that advances it, so a host
 *   restart resumes from the same place instead of replaying an hour of chat.
 * - **It paces every send** through the shared pacer.
 * @module dsh-wechat-remote/transport/client
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createPacer } from '../bridge/pacer.js'
import { createDedupe } from './dedupe.js'
import { normalizeInbound } from './inbound.js'
import { syncFile } from '../state/paths.js'
import * as defaultApi from '../../vendor/openclaw-weixin/api/api.js'
import { MessageItemType, MessageState, MessageType, TypingStatus } from '../../vendor/openclaw-weixin/api/types.js'
import { CDN_BASE_URL as DEFAULT_CDN_BASE_URL } from '../../vendor/openclaw-weixin/auth/accounts.js'
import { sendWeixinMediaFile as defaultSendMediaFile } from '../../vendor/openclaw-weixin/messaging/send-media.js'

/** Session timeout from the server; see the module comment. */
export const SESSION_EXPIRED_ERRCODE = -14

/** Polls to fail in a row before the loop gives up and asks for a human. */
const MAX_CONSECUTIVE_FAILURES = 8

/** First backoff step; each further failure doubles it. */
const BACKOFF_DELAY_MS = 30_000

/** Pause after an ordinary failure (DNS blip, 502). */
const RETRY_DELAY_MS = 2_000

/** The server refused this session; the user has to scan again. */
export class SessionRejectedError extends Error {
  /** @param {string} message @param {{ errcode?: number }} [meta] */
  constructor(message, { errcode } = {}) {
    super(message)
    this.name = 'SessionRejectedError'
    this.sessionExpired = errcode === SESSION_EXPIRED_ERRCODE
    this.errcode = errcode
  }
}

/** The server answered, and said no. Distinct from a network failure. */
export class ServerRefusedError extends Error {
  /** @param {string} message @param {{ ret?: number }} [meta] */
  constructor(message, { ret } = {}) {
    super(message)
    this.name = 'ServerRefusedError'
    this.ret = ret
  }
}

/**
 * @typedef {import('../state/accounts.js').WeixinAccount} WeixinAccount
 * @typedef {import('./inbound.js').InboundMessage} InboundMessage
 */

export class ILinkClient {
  /**
   * @param {object} options
   * @param {WeixinAccount} options.account
   * @param {(message: InboundMessage) => Promise<void> | void} options.onMessage
   * @param {import('../state/logger.js').HostLogger} options.logger
   * @param {typeof defaultApi} [options.api] Injectable for tests.
   * @param {number} [options.longPollTimeoutMs]
   * @param {number} [options.sendIntervalMs]
   * @param {{ messages: number, ms: number }} [options.sendWindow]
   * @param {number} [options.dailyCap] Hard ceiling of sends per local day.
   * @param {number} [options.sendJitter] Fraction of the interval to spread by.
   * @param {boolean} [options.typingIndicator]
   * @param {(ms: number) => Promise<void>} [options.sleep] Injectable for tests.
   */
  constructor({
    account,
    onMessage,
    logger,
    api = defaultApi,
    longPollTimeoutMs = 35_000,
    sendIntervalMs = 1_200,
    sendWindow = { messages: 15, ms: 120_000 },
    dailyCap = 0,
    sendJitter = 0.25,
    typingIndicator = true,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    sendMediaFile = defaultSendMediaFile,
  }) {
    this.account = account
    this.api = api
    this.logger = logger
    this.onMessage = onMessage
    this.longPollTimeoutMs = longPollTimeoutMs
    this.typingEnabled = typingIndicator
    this.options = { sleep }
    this.sendMediaFile = sendMediaFile

    this.baseUrl = account.baseUrl || 'https://ilinkai.weixin.qq.com'
    this.dedupe = createDedupe()
    this.pacer = createPacer({ intervalMs: sendIntervalMs, window: sendWindow, jitter: sendJitter, dailyCap })

    /** @type {'stopped' | 'running' | 'stopping' | 'expired' | 'stalled'} */
    this.state = 'stopped'
    /** Cursor for `getUpdates`; persisted so a restart does not replay. */
    this.cursor = ''
    /** @type {import('./inbound.js').InboundMessage[]} not yet handed to the bridge */
    this.pending = []
    this.failures = 0
    this.lastError = /** @type {string | null} */ (null)
    /** @type {AbortController | null} */
    this.pollAbort = null
    /** @type {Promise<void> | null} */
    this.loopPromise = null
    /** @type {Map<string, string>} conversationId → typing ticket */
    this.typingTickets = new Map()
  }

  /** Load the cursor and start polling. Resolves once the loop is running. */
  async start() {
    if (this.state !== 'stopped') return
    this.state = 'running'
    this.cursor = await fs.readFile(syncFile(this.account.accountId), 'utf8').catch(() => '')
    // Best effort: the server uses this to tell the user the desktop went away.
    void Promise.resolve()
      .then(() => this.api.notifyStart({ baseUrl: this.baseUrl, token: this.account.token, timeoutMs: 8_000 }))
      .catch((error) => this.logger.warn(`notifyStart failed: ${String(error)}`))
    this.loopPromise = this.#loop()
    return this.loopPromise
  }

  /** Stop polling and wait for the loop to unwind. Idempotent. */
  async stop() {
    if (this.state === 'stopped') return
    this.state = 'stopping'
    this.pollAbort?.abort()
    await this.loopPromise?.catch(() => {})
    this.state = 'stopped'
    void Promise.resolve()
      .then(() => this.api.notifyStop({ baseUrl: this.baseUrl, token: this.account.token, timeoutMs: 5_000 }))
      .catch(() => {})
  }

  /**
   * Send one text message.
   *
   * The reply deliberately carries no `from_user_id`: the server fills the bot
   * identity in from the token, and sending a made-up value gets the message
   * dropped on some accounts.
   * @param {{ conversationId: string, text: string, contextToken?: string }} message
   */
  async sendText({ conversationId, text, contextToken }) {
    await this.pacer.acquire()
    const body = {
      msg: {
        from_user_id: '',
        to_user_id: conversationId,
        client_id: `dsh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        message_type: MessageType.BOT,
        message_state: MessageState.FINISH,
        item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
        ...(contextToken ? { context_token: contextToken } : {}),
      },
    }
    const response = await this.api.sendMessage({ baseUrl: this.baseUrl, token: this.account.token, body, timeoutMs: 20_000 })
    this.#assertOk(response, 'sendMessage')
    return response
  }

  /**
   * Send one local file as a WeChat file message.
   *
   * The upload + AES-128-ECB envelope is the vendored Tencent code path (the same one
   * the official OpenClaw channel uses); this method only adds pacing, the account's
   * token, and the conversation's context token, which the server needs to attach the
   * message to an existing chat instead of opening a new one.
   * @param {{ filePath: string, conversationId: string, contextToken?: string, caption?: string }} options
   */
  async sendMedia({ filePath, conversationId, contextToken, caption }) {
    await this.pacer.acquire()
    const response = await this.sendMediaFile({
      filePath,
      to: conversationId,
      text: caption && caption.trim() !== '' ? caption : undefined,
      opts: {
        baseUrl: this.baseUrl,
        token: this.account.token,
        contextToken,
        timeoutMs: 120_000,
      },
      cdnBaseUrl: this.account.cdnBaseUrl || DEFAULT_CDN_BASE_URL,
    })
    this.logger.info(`sent <${filePath}> to ${conversationId}`)
    return response
  }

  /**
   * Show or clear "typing…" in one conversation. Cosmetic: a failure is dropped,
   * never retried, because a missing indicator must not delay a reply.
   * @param {{ conversationId: string, contextToken?: string, typing: boolean }} options
   */
  async setTyping({ conversationId, contextToken, typing }) {
    if (!this.typingEnabled || !contextToken) return
    try {
      let ticket = this.typingTickets.get(conversationId)
      if (ticket === undefined) {
        const config = await this.api.getConfig({
          baseUrl: this.baseUrl,
          token: this.account.token,
          ilinkUserId: this.account.userId,
          contextToken,
          timeoutMs: 8_000,
        })
        ticket = typeof config?.typing_ticket === 'string' ? config.typing_ticket : ''
        if (!ticket) {
          this.logger.warn('getConfig returned no typing_ticket; the typing indicator is unavailable for this account')
          this.typingTickets.set(conversationId, '')
          return
        }
        this.typingTickets.set(conversationId, ticket)
      }
      if (!ticket) return
      await this.api.sendTyping({
        baseUrl: this.baseUrl,
        token: this.account.token,
        body: {
          ilink_user_id: this.account.userId,
          typing_ticket: ticket,
          context_token: contextToken,
          status: typing ? TypingStatus.TYPING : TypingStatus.CANCEL,
        },
        timeoutMs: 8_000,
      })
    } catch (error) {
      this.logger.warn(`typing indicator failed: ${String(error)}`)
    }
  }

  /** One poll's worth of work, separated so the loop stays readable. */
  async pollOnce() {
    this.pollAbort = new AbortController()
    // A watchdog on top of the SDK's own timeout: if headers arrive but the body
    // never does, the request would otherwise hang until the socket dies.
    const watchdog = setTimeout(() => this.pollAbort?.abort(), this.longPollTimeoutMs * 2 + 10_000)
    let response
    try {
      response = await this.api.getUpdates({
        baseUrl: this.baseUrl,
        token: this.account.token,
        get_updates_buf: this.cursor,
        timeoutMs: this.longPollTimeoutMs,
        abortSignal: this.pollAbort.signal,
      })
    } finally {
      clearTimeout(watchdog)
    }
    this.#assertOk(response, 'getUpdates')

    if (typeof response.get_updates_buf === 'string' && response.get_updates_buf !== this.cursor) {
      this.cursor = response.get_updates_buf
      const file = syncFile(this.account.accountId)
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }).catch(() => {})
      await fs.writeFile(file, this.cursor, 'utf8').catch((error) => this.logger.warn(`cannot persist the poll cursor: ${String(error)}`))
    }
    if (typeof response.longpolling_timeout_ms === 'number' && response.longpolling_timeout_ms > 0) {
      // The server knows better than our default when it wants longer holds.
      this.longPollTimeoutMs = Math.min(Math.max(response.longpolling_timeout_ms, 5_000), 120_000)
    }

    /** @type {InboundMessage[]} */
    const accepted = []
    for (const raw of Array.isArray(response.msgs) ? response.msgs : []) {
      const message = normalizeInbound(raw)
      if (message === null) continue
      if (this.dedupe.check(message.id)) continue
      accepted.push(message)
    }
    for (const message of accepted) {
      // Not awaited: see the module comment. The scheduler enforces order, and a
      // handler failure is logged rather than allowed to kill the poll loop.
      try {
        const pending = this.onMessage(message)
        if (pending && typeof pending.catch === 'function') {
          pending.catch((error) => this.logger.error(`dispatch of ${message.id} failed: ${String(error)}`))
        }
      } catch (error) {
        this.logger.error(`dispatch of ${message.id} failed: ${String(error)}`)
      }
    }
    return accepted.length
  }

  async #loop() {
    while (this.state === 'running') {
      try {
        await this.pollOnce()
        this.failures = 0
      } catch (error) {
        if (this.state !== 'running') break
        this.failures += 1
        this.lastError = String(error)
        const fatal = error instanceof SessionRejectedError
        this.logger.error(`poll failed (${this.failures}/${MAX_CONSECUTIVE_FAILURES}): ${this.lastError}`)
        if (fatal) {
          // Retrying cannot help: the token is dead and the user must scan again.
          // The official client pauses this account for an hour in the same case;
          // hammering a dead token is exactly what a risk model would look for.
          this.logger.error('session rejected by the server; run `node bin/login.mjs` to re-pair this account')
          this.state = 'expired'
          break
        }
        if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
          // A retry storm is worse than a stalled loop: stop and say why, rather
          // than polling a broken endpoint every two seconds until the user notices.
          this.logger.error(`giving up after ${this.failures} consecutive poll failures; fix the network or re-pair, then reload the plugin`)
          this.state = 'stalled'
          break
        }
        await this.options.sleep(this.#backoffDelay())
        if (this.state !== 'running') break
      }
    }
  }

  /**
   * How long to wait before the next poll attempt: two quick retries for a blip,
   * then exponential backoff with jitter so a hundred installs do not resynchronise.
   */
  #backoffDelay() {
    if (this.failures < 3) return RETRY_DELAY_MS
    const step = 2 ** (this.failures - 3)
    const base = Math.min(BACKOFF_DELAY_MS * step, 10 * 60_000)
    return Math.round(base * (1 + Math.random() * 0.2))
  }

  /**
   * Reject a response the server meant as a refusal.
   *
   * Both fields are checked, and `errcode` is checked *first*: an expired session
   * omits `ret` entirely, so testing only `ret` turns a dead token into an
   * infinite silent loop.
   * @param {any} response
   * @param {string} label
   */
  #assertOk(response, label) {
    if (response === null || typeof response !== 'object') {
      throw new Error(`${label}: empty response`)
    }
    if (typeof response.errcode === 'number' && response.errcode !== 0) {
      throw new SessionRejectedError(`${label} errcode=${response.errcode} ${response.errmsg ?? ''}`.trim(), { errcode: response.errcode })
    }
    if (typeof response.ret === 'number' && response.ret !== 0) {
      throw new ServerRefusedError(`${label} ret=${response.ret} ${response.errmsg ?? ''}`.trim(), { ret: response.ret })
    }
  }

  /** A JSON-safe snapshot for `/diag`. */
  status() {
    return {
      accountId: this.account.accountId,
      state: this.state,
      baseUrl: this.baseUrl,
      cursor: this.cursor === '' ? null : `${this.cursor.slice(0, 8)}…`,
      failures: this.failures,
      lastError: this.lastError,
      sendBudgetUsed: this.pacer.used,
      sentToday: this.pacer.sentToday,
      dedupeSize: this.dedupe.size,
      needsRelogin: this.state === 'expired',
      stalled: this.state === 'stalled',
    }
  }
}
