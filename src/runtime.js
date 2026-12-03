/**
 * Plugin runtime: owns everything that lives longer than one message.
 *
 * Lifecycle, and why it is shaped this way:
 *
 * - `start()` is called from `ctx.effect` and must be safe to call twice (a live
 *   config reload re-applies the plugin). Duplicate poll loops are the single
 *   worst failure mode here: two loops over one account consume every message
 *   twice and send every reply twice.
 * - `stop()` closes the transport and waits for in-flight dispatches, so a reload
 *   does not leave a turn running against a disposed runtime.
 *
 * M1 scope: transport + allowlist + a connectivity acknowledgement. The session
 * bridge (M3) replaces `handleMessage`'s reply; nothing else moves.
 * @module dsh-wechat-remote/runtime
 */
import { applySetting, coerceSetting, describeSetting, LIVE_SETTING_KEYS, SETTING_KEYS } from './config.js'
import fs from 'node:fs/promises'
import { PLUGIN_VERSION } from './version.js'
import { ILinkClient } from './transport/client.js'
import { createInboundScheduler } from './transport/inbound.js'
import { createAllowlist } from './security/allowlist.js'
import { pickAccount, removeAccount } from './state/accounts.js'
import { ACCOUNTS_DIR, INBOX_DIR, LOGS_DIR, STATE_ROOT, SYNC_DIR, inboxDir } from './state/paths.js'
import {
  ensureSettingsFile,
  lastProblems,
  loadSettings,
  mergeSettings,
  SETTINGS_FILE,
  writeSettings,
} from './state/settings.js'
import { SessionBridge } from './bridge/session-bridge.js'
import { createAgentRouteResolver } from './bridge/model-route.js'
import { InteractionRouter, parseDecision } from './bridge/interactions.js'
import { findPendingApproval, withdrawPendingApproval } from './bridge/desktop-prompt.js'
import { CommandRouter } from './bridge/commands.js'
import { conversationForSession } from './state/conversations.js'
import { chunkText, balanceFence } from './bridge/chunker.js'
import { toPlainText } from './bridge/markdown.js'
import { formatBytes, MAX_OUTBOUND_FILE_BYTES, planCodeFiles, resolveSendPath, timestamp } from './bridge/outbox.js'
import { createInboundMedia, describeAttachment } from './media/inbound.js'
import { createPairing, MAX_QR_ROUNDS, QR_TTL_MS } from './pairing.js'
import { registerWeChatTools, sessionIdOf } from './tools.js'
import { registerWebRoutes } from './web/routes.js'
import { CDN_BASE_URL } from '../vendor/openclaw-weixin/auth/accounts.js'
import path from 'node:path'

/**
 * Tools that cannot change anything outside the conversation. They are the only
 * ones `approvalMode: 'allow-readonly'` lets through without asking.
 * @type {Set<string>}
 */
export const READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'list', 'ls', 'search', 'webfetch', 'web_fetch', 'websearch', 'web_search'])

/**
 * Keep the allowlist at exactly one person.
 *
 * The plugin is meant to be one person's remote control: a second id in the list means a
 * second person can drive this machine, which is not a feature we want to offer by
 * accident. Everything downstream therefore stores at most one id — the last one the user
 * typed, because that is the one they just asked for.
 *
 * @param {unknown} value
 * @returns {string[]} zero or one id
 */
export function singleOwner(value) {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  const cleaned = list.map((entry) => String(entry ?? '').trim()).filter((entry) => entry !== '')
  return cleaned.length === 0 ? [] : [cleaned[cleaned.length - 1]]
}

/**
 * @typedef {import('./state/logger.js').HostLogger} Logger
 * @typedef {import('./transport/inbound.js').InboundMessage} InboundMessage
 */

/**
 * Whether a message reads as an answer to a parked prompt.
 *
 * Used to decide what may jump the inbound queue while an approval or a question is
 * waiting: `1`, `2`, `允许`, `拒绝`, and numbered choices. Anything else is treated as
 * ordinary chat and keeps its place behind the running turn.
 *
 * @param {string} text
 */
export function isPromptAnswer(text) {
  const value = String(text ?? '')
  if (parseDecision(value) !== undefined) return true
  return /^\s*\d+(\s*[,，、]\s*\d+|\s+\d+)*\s*$/.test(value)
}

/**
 * `45s`, `2m10s`, `1h02m` — short enough for a progress line.
 * @param {number} ms
 */
export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

/**
 * One-line excerpt of a message, for queue listings.
 * @param {string} text
 * @param {number} [max]
 */
export function preview(text, max = 40) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/**
 * Render a setting for the chat: milliseconds in both units, arrays joined, empty
 * spelled out. `900000` alone tells nobody that approvals wait fifteen minutes.
 * @param {string} key
 * @param {unknown} value
 * @returns {string}
 */
export function formatSettingValue(key, value) {
  if (Array.isArray(value)) return value.length === 0 ? '（空）' : value.join(', ')
  if (value === '' || value === undefined || value === null) return '（空）'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' && /Ms$/.test(key) === true && Math.abs(value) >= 1_000) {
    return `${value}（${formatDuration(value)}）`
  }
  return String(value)
}

/**
 * What the agent reads for one message: the words, then one line per attachment.
 *
 * Attachment lines carry absolute paths because the agent's `read` tool takes a path
 * and a relative one would resolve against a working directory it has to guess.
 * @param {InboundMessage} message
 * @param {import('./media/inbound.js').InboundMediaResult} media
 * @returns {string}
 */
export function composePrompt(message, media) {
  const files = media.files ?? []
  const lines = []
  if (message.text !== '') lines.push(message.text)
  for (const file of files) lines.push(describeAttachment(file))
  if (lines.length === 0) return ''
  // Notes only matter next to something the agent can act on; alone they would start a
  // turn whose whole content is "the attachment failed", which the runtime says instead.
  for (const note of media.notes ?? []) lines.push(note)
  return lines.join('\n')
}

export class Runtime {
  /**
   * @param {object} options
   * @param {any} options.ctx Cordis context of the plugin.
   * @param {Record<string, any>} options.config Validated `Config` value.
   * @param {Logger} options.logger
   */
  constructor({ ctx, config, logger }) {
    this.ctx = ctx
    this.config = config
    this.logger = logger
    /** @type {'stopped' | 'running'} */
    this.state = 'stopped'
    this.lastError = /** @type {string | null} */ (null)
    /** @type {{ provider: string, model: string } | undefined} */
    this.lastRoute = undefined
    /** @type {ILinkClient | null} */
    this.client = null
    /** @type {ReturnType<typeof createInboundScheduler> | null} */
    this.scheduler = null
    /** @type {ReturnType<typeof createAllowlist> | null} */
    this.allowlist = null
    /** @type {SessionBridge | null} */
    this.bridge = null
    /** @type {InteractionRouter | null} */
    this.interactions = null
    /** @type {CommandRouter | null} */
    this.commands = null
    /** @type {(() => void)[]} */
    this.disposers = []
    /** @type {(() => void)[]} tool registrations live apart: they must not be
     * mistaken for the approval listeners' `interactionsJoined` probe. */
    this.toolDisposers = []
    /** @type {boolean} whether the approval/question waterfalls were joined at all. */
    this.interactionsJoined = false
    /** @type {Map<string, string | undefined>} */
    this.contextTokens = new Map()
    /** @type {Map<string, number>} conversationId → when the user last wrote. */
    this.lastInboundAt = new Map()
    /**
     * Messages waiting behind the running turn, oldest first. Kept here rather than in
     * the transport scheduler so `/queue` and `/drop` can see and edit it.
     * @type {Map<string, { text: string, at: number }[]>}
     */
    this.queues = new Map()
    /**
     * A message the user sent while a turn was running, parked until they say whether
     * to queue it. Silence would otherwise look like the plugin lost it.
     * @type {Map<string, { text: string, at: number, timer: ReturnType<typeof setTimeout> }>}
     */
    this.waiting = new Map()
    /** @type {Set<string>} conversations whose queue is being drained right now. */
    this.draining = new Set()
    /** @type {Set<string>} conversations with a turn accepted but not yet reported busy. */
    this.inflight = new Set()
    /** @type {ReturnType<typeof setTimeout> | null} pending retry that waits for the web server. */
    this.webRetry = null
  }

  /** Load settings, create state directories, connect if paired. Idempotent. */
  async start() {
    if (this.state === 'running') return
    this.state = 'running'
    try {
      await Promise.all([ACCOUNTS_DIR, SYNC_DIR, LOGS_DIR, INBOX_DIR].map((dir) => fs.mkdir(dir, { recursive: true, mode: 0o700 })))
    } catch (error) {
      this.lastError = `cannot create state directories under ${STATE_ROOT}: ${String(error)}`
      this.logger.error(this.lastError)
      return
    }

    // The file is the only settings interface now, so a fresh install gets a documented
    // one instead of nothing: people open it, and comments are where the explanation lives.
    await ensureSettingsFile(this.config).catch((error) => {
      this.logger.warn?.(`could not create the settings file: ${String(error)}`)
    })
    const settings = await loadSettings()
    for (const problem of lastProblems) this.logger.warn?.(`ignored settings entry — ${problem}`)
    this.config = mergeSettings(this.config, settings)
    if (!this.config.enabled) {
      this.logger.info(`v${PLUGIN_VERSION} loaded but disabled; set enabled to start the WeChat long-poll loop`)
      return
    }

    // Join the approval/question waterfalls before anything else can fail. Without a
    // transport the handlers fall through to the host (see #listenForInteractions), but
    // registration must not depend on the login having succeeded: a stale pairing must
    // not silently change who answers approvals.
    this.interactions = new InteractionRouter({
      sendText: async (text, conversationId) => {
        await this.#sendChunked(text, conversationId)
      },
      logger: this.logger,
    })
    this.#listenForInteractions()
    this.interactionsJoined = this.disposers.length > 0
    // Pairing has to be reachable without a terminal: a plugin installed from the
    // market may never get one. Registered before the account check, because the whole
    // point is to run when no account exists yet.
    this.pairing = createPairing({ logger: this.logger })
    this.#registerHostCommands()
    this.#registerWebRoutes()
    await this.#registerTools()

    const account = await pickAccount(this.config.accountId)
    if (account === null) {
      this.logger.info(`v${PLUGIN_VERSION} ready, but no WeChat account is paired yet — run \`node bin/login.mjs\``)
      return
    }

    this.allowlist = createAllowlist({
      allowed: this.config.allowedSenders,
      pairingCode: this.config.pairingCode,
      onAdmit: async (senderId) => {
        // Who just proved they hold the code takes over: one owner, not a list.
        const allowed = singleOwner([...(this.config.allowedSenders ?? []), senderId])
        this.config.allowedSenders = allowed
        await writeSettings({ allowedSenders: allowed })
        this.logger.info(`admitted ${senderId} by pairing code and made them the owner`)
      },
    })
    if (this.config.allowedSenders.length === 0 && this.config.pairingCode === '') {
      this.logger.warn('the allowlist is empty and no pairing code is set: every message will be ignored (fill allowedSenders in ~/.dsh/dsh-wechat/config.jsonc)')
    }

    this.bridge = new SessionBridge({
      agents: this.ctx.agents,
      // The controller is the seam the GUI uses: it assembles the preset, resolves
      // the per-session model and admits the prompt content, so the user message it
      // appends carries the `source` every `agent/pre-step` hook expects. The raw
      // agents registry stays as the fallback for hosts without it. Both are passed
      // as resolvers: `apply()` runs before the host registers its services, so a
      // value captured here would be `undefined` for the first message.
      controller: () => this.ctx.get?.('sessionController'),
      sessions: () => this.ctx.get?.('sessions'),
      workspaceRegistry: () => this.ctx.get?.('workspaceRegistry'),
      // `/list` enumerates the whole workspace, so the bridge needs the host's session
      // catalog (headers only: `cwd` decides which workspace a session belongs to).
      sessionQuery: () => this.ctx.get?.('sessionQuery'),
      // `/rmws` and `/rm` write through the controller, which owns the durable
      // remove/archive semantics; the registry above is only the fallback.
      workspaceController: () => this.ctx.get?.('workspaceController'),
      // `/list` must show titles, not session ids; the host folds them from
      // `session/title` events and exposes them through this service.
      sessionTitle: () => this.ctx.get?.('sessionTitle'),
      cwd: this.config.cwd,
      workspaceId: this.config.workspaceId,
      config: this.config,
      logger: this.logger,
      progressAfterMs: this.config.progressAfterMs,
      maxTurnWaitMs: this.config.maxTurnWaitMs,
      sendText: (text, conversationId) => this.#sendChunked(text, conversationId),
      // The bridge already reports a failed turn to the chat ("回合失败: …") when it
      // reads `turn/end`, and the watchdog covers a turn that never opened. Pushing
      // this one too would send the same failure twice, so it stays a log line.
      onAgentError: (conversationId, detail) => {
        this.logger.warn?.(`agent error reported for ${conversationId}: ${detail}`)
      },
      resolveAgentOptions: async () => {
        const route = await (this.agentRoute?.resolve() ?? undefined)
        this.lastRoute = route
        return route
      },
    })

    this.agentRoute = createAgentRouteResolver({
      llm: () => this.ctx.get?.('llm'),
      defaultModel: () => this.ctx.get?.('agentDefaultModel'),
      config: { provider: this.config.provider, model: this.config.model },
      logger: this.logger,
    })

    this.commands = new CommandRouter({
      bridge: this.bridge,
      config: this.config,
      logger: this.logger,
      diagnostics: (conversationId) => this.#diagnostics(conversationId),
      workspaces: async () => this.bridge?.listWorkspaces() ?? [],
      queue: {
        summary: (conversationId) => this.queueSummary(conversationId),
        drop: (conversationId, rest) => this.dropQueued(conversationId, rest),
        count: (conversationId) => (this.queues.get(conversationId)?.length ?? 0) + (this.waiting.has(conversationId) ? 1 : 0),
      },
      files: { send: (conversationId, rest) => this.sendLocalFile(conversationId, rest) },
      settings: (conversationId, rest) => this.configCommand(conversationId, rest),
    })

    this.scheduler = createInboundScheduler({
      handler: (message) => this.handleMessage(message),
      onError: (error, message) => this.logger.error(`handler failed for ${message.conversationId}: ${String(error)}`),
      isBypass: (message) => this.shouldBypass(message),
    })
    // Attachments land in the chat's own workspace, so the agent's `read`/`glob` see
    // them without a lookup table. The CDN base comes from the pairing (the protocol
    // can hand out a per-IDC host); the vendored default is the fallback.
    this.inboundMedia = createInboundMedia({
      cdnBaseUrl: account.cdnBaseUrl ?? CDN_BASE_URL,
      dirFor: (conversationId) => inboxDir(this.#workdir(conversationId)),
      logger: this.logger,
    })
    this.client = new ILinkClient({
      account,
      logger: this.logger,
      typingIndicator: this.config.typingIndicator,
      sendIntervalMs: this.config.sendIntervalMs,
      sendJitter: this.config.sendJitter,
      dailyCap: this.config.dailyMessageLimit,
      onMessage: (message) => this.scheduler?.dispatch(message),
    })
    // Deliberately not awaited: the loop runs until `stop()`.
    void this.client.start().catch((error) => {
      this.lastError = String(error)
      this.logger.error(`transport failed to start: ${String(error)}`)
    })
    this.logger.info(`v${PLUGIN_VERSION} ready; polling as ${account.accountId} (state in ${STATE_ROOT})`)
  }

  /**
   * The one command this plugin owns on the DSH side.
   *
   * `/wechat-pair` runs in the Harness UI (no model turn, no tokens): it asks WeChat for
   * a QR, writes it to a PNG and keeps waiting in the background. When the scan lands the
   * runtime restarts itself on the new account, so nothing needs a terminal.
   */
  #registerHostCommands() {
    const commands = this.ctx.get?.('commands')
    if (typeof commands?.register !== 'function') {
      this.logger.warn?.('this host has no command registry: pair with `node bin/login.mjs` instead of /wechat-pair')
      return
    }
    try {
      this.disposers.push(
        commands.register({
          name: 'wechat-pair',
          description: '生成二维码，把个人微信绑定到这个 DSH（扫码后自动开始收发，不需要终端）',
          // The host rejects an empty hint (`command "wechat-pair" input hint must not be
          // empty`), which silently cost us the command once. Keep it short but real.
          input: { hint: '回车即可生成二维码' },
          handler: async () => {
            try {
              const { pngPath, seconds } = await this.pairWithWeChat()
              return {
                kind: 'success',
                text: `二维码已生成：${pngPath}\n用手机微信「扫一扫」这张图（每张约 ${seconds} 秒，过期会自动换一张，最多换 ${MAX_QR_ROUNDS} 张）。绑定成功后这里会自动开始收发，不用重启 DSH。`,
              }
            } catch (error) {
              return { kind: 'error', text: `配对没成功：${String(error?.message ?? error)}` }
            }
          },
        }),
      )
      this.logger.info('exposed /wechat-pair for pairing without a terminal')
    } catch (error) {
      this.logger.warn?.(`could not register /wechat-pair: ${String(error)}`)
    }
  }

  /**
   * Give the model a way to hand files over.
   *
   * `/send <path>` needs somebody to type it, so "把报告发我" used to produce prose
   * instead of a file. The tool closes that gap; it is registered even before an
   * account exists, because a tool that appears after pairing is a tool nobody finds.
   */
  async #registerTools() {
    const tools = this.ctx.get?.('tools')
    const dispose = await registerWeChatTools({
      tools,
      logger: this.logger,
      sessionIdOf,
      workdirOf: (conversationId) => this.#workdir(conversationId),
      conversationOf: (sessionId) => (typeof sessionId === 'string' ? conversationForSession(sessionId) : null),
      send: (conversationId, rawPath, caption) => this.sendFileForTool(conversationId, rawPath, caption),
    }).catch((error) => {
      this.logger.warn?.(`could not register the wechat_send_file tool: ${String(error)}`)
      return null
    })
    if (typeof dispose === 'function') this.toolDisposers.push(dispose)
  }

  /**
   * Ask WeChat for a QR and wait for the scan in the background.
   *
   * The pairing object rotates an unscanned code on its own, so this only has to hand back
   * the code that is on screen right now and restart the transport when a scan lands.
   *
   * @param {{rotate?: boolean}} [options]
   * @returns {Promise<{pngPath: string, qrcodeUrl: string, seconds: number, expiresInMs: number}>}
   */
  async pairWithWeChat({ rotate = false } = {}) {
    this.pairing ??= createPairing({ logger: this.logger })
    const { pngPath, qrcodeUrl, accountIdPromise } = await this.pairing.begin({ rotate })
    const expiresInMs = this.pairing.expiresInMs
    const seconds = Math.round(QR_TTL_MS / 1000)
    // Restart on the new account once the scan lands. `stop()` then `start()` re-reads the
    // account list, rebuilds the transport and registers the listeners again.
    void accountIdPromise
      .then(async (paired) => {
        // Whoever proves they hold the WeChat account becomes the one person this plugin
        // listens to. Doing it here — not only when the first message arrives — means the
        // allowlist is correct even if nobody writes before a restart.
        const owner = typeof paired?.userId === 'string' ? paired.userId.trim() : ''
        if (owner !== '') {
          this.config.allowedSenders = [owner]
          await writeSettings({ allowedSenders: [owner] }).catch((error) => {
            this.logger.warn?.(`could not record ${owner} as the owner: ${String(error)}`)
          })
          this.logger.info(`${owner} scanned the code and is now the only user`)
        }
        this.logger.info('pairing finished; restarting the transport on the new account')
        await this.stop()
        await this.start()
      })
      .catch((error) => this.logger.warn?.(`pairing was not completed: ${String(error?.message ?? error)}`))
    return { pngPath, qrcodeUrl, seconds, expiresInMs }
  }

  /**
   * Publish the settings page routes, waiting briefly for the host's web server.
   *
   * The Web composition registers `webServer` while the plugin tree boots, so the first
   * attempt can legitimately find nothing. A profile without a web server (headless, tui)
   * never provides one, which is why this gives up quietly instead of failing the plugin.
   *
   * @param {number} [attempt]
   */
  #registerWebRoutes(attempt = 0) {
    const webServer = this.ctx.get?.('webServer')
    if (typeof webServer?.register !== 'function') {
      if (attempt >= 20) {
        this.logger.info('this host has no web server: the WeChat settings tab stays hidden (slash commands still work)')
        return
      }
      const timer = setTimeout(() => {
        if (this.state === 'running') this.#registerWebRoutes(attempt + 1)
      }, 250)
      timer.unref?.()
      this.webRetry = timer
      return
    }
    try {
      this.disposers.push(registerWebRoutes({ webServer, runtime: this, logger: this.logger }))
      this.logger.info('served the WeChat settings tab routes under /dsh-wechat')
    } catch (error) {
      this.logger.warn?.(`could not serve the settings tab: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Everything the settings page shows, as JSON.
   *
   * Deliberately excludes the bot token and the cookie cursor: the page only needs to know
   * whether it is paired, on which account, and who is allowed to talk to it. The settings
   * themselves are not here — they live in a commented file, and the page points at it
   * instead of rendering a form for 27 keys nobody changes twice.
   */
  webStatus() {
    return {
      version: PLUGIN_VERSION,
      state: this.state,
      enabled: this.config.enabled,
      stateRoot: STATE_ROOT,
      settingsFile: SETTINGS_FILE,
      account: this.client?.status() ?? null,
      allowedSenders: this.config.allowedSenders,
      lastError: this.lastError,
      route: this.lastRoute ?? null,
      pairing: {
        inFlight: this.pairing?.inFlight === true,
        qrPath: this.webQrPath(),
        expiresInMs: this.pairing?.expiresInMs ?? 0,
        ageMs: this.pairing?.ageMs ?? 0,
      },
    }
  }

  /** The QR waiting for a scan, or null when nothing is pending. */
  webQrPath() {
    return this.pairing?.qrPath ?? null
  }

  /**
   * Start (or refresh) a pairing from the settings page.
   *
   * `rotate` replaces the code on screen; without it a still-usable code is returned as is,
   * because the tab asks for one every time it opens.
   *
   * @param {{rotate?: boolean}} [options]
   * @returns {Promise<{pngPath: string, expiresInMs: number}>}
   */
  async webPair({ rotate = false } = {}) {
    const { pngPath, expiresInMs } = await this.pairWithWeChat({ rotate })
    return { pngPath, expiresInMs }
  }

  /**
   * Forget the paired bot and the one person allowed to drive it.
   *
   * Signing out has to happen in this order: the client owns the account id, and `stop()`
   * throws the client away. Deleting the credential file is what makes the sign-out
   * durable — otherwise the next start would pair the same bot again from disk. The owner
   * is cleared too, so the next person who scans the QR becomes the owner instead of
   * inheriting the old one.
   *
   * @returns {Promise<{ paired: false, removed: string | null, clearedOwners: string[] }>}
   */
  async webLogout() {
    const accountId = this.client?.account?.accountId ?? null
    const clearedOwners = [...(this.config.allowedSenders ?? [])]
    await this.stop()
    if (accountId !== null) {
      await removeAccount(accountId).catch((error) => {
        this.logger.warn(`could not delete the stored account ${accountId}: ${String(error)}`)
      })
    }
    if (this.config.accountId === accountId) {
      this.config.accountId = ''
      await writeSettings({ accountId: '' }).catch((error) => {
        this.logger.error(`could not clear accountId: ${String(error)}`)
      })
    }
    if (clearedOwners.length > 0) {
      this.config.allowedSenders = []
      await writeSettings({ allowedSenders: [] }).catch((error) => {
        this.logger.error(`could not clear allowedSenders: ${String(error)}`)
      })
    }
    this.logger.info(
      accountId === null
        ? 'signed out; nothing was paired'
        : `signed out ${accountId}; scan the next QR to bind a bot again`,
    )
    await this.start()
    return { paired: false, removed: accountId, clearedOwners }
  }

  /** Close the transport and let queued work finish. Safe to call twice. */
  async stop() {
    if (this.state === 'stopped') return
    this.state = 'stopped'
    if (this.webRetry !== null) {
      clearTimeout(this.webRetry)
      this.webRetry = null
    }
    await this.client?.stop().catch(() => {})
    await this.scheduler?.drain().catch(() => {})
    this.interactions?.cancelAll()
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose()
      } catch {}
    }
    await this.bridge?.dispose().catch(() => {})
    for (const dispose of this.toolDisposers.splice(0)) {
      try {
        dispose()
      } catch {}
    }
    for (const held of this.waiting.values()) clearTimeout(held.timer)
    this.waiting.clear()
    this.queues.clear()
    this.inflight.clear()
    this.client = null
    this.scheduler = null
    this.bridge = null
    this.interactions = null
    this.commands = null
    this.inboundMedia = null
    this.logger.info('stopped')
  }

  /**
   * Messages that must not wait behind the conversation's running turn.
   *
   * `/cancel` and `/stop` interrupt that turn, so queueing them defeats their purpose.
   * An answer to a parked prompt is the same: the turn is *blocked* on the answer, and
   * the prompt was sent from inside it — queueing the reply waits for the turn that is
   * waiting for the reply.
   *
   * @param {InboundMessage} message
   */
  shouldBypass(message) {
    if (/^\s*\/(cancel|stop)\b/i.test(message.text ?? '')) return true
    // A message that arrives while a turn is running has to be answered *now* — with
    // progress and a "queue it?" question. Left to the transport's per-conversation
    // chain it would sit there until the turn ended, which is exactly the silence this
    // feature removes.
    if (this.#turnActive(message.conversationId)) return true
    if (this.waiting.has(message.conversationId)) return true
    if (this.interactions?.hasPending(message.conversationId) !== true) return false
    // Only an actual answer jumps the queue. A task sent while a prompt is parked stays
    // queued behind the turn: swallowing it as "没看懂" would lose the user's words.
    return isPromptAnswer(message.text)
  }

  /**
   * One inbound message, after authorisation.
   * @param {InboundMessage} message
   */
  async handleMessage(message) {
    const admission = await this.allowlist?.admit(message.senderId, message.text)
    if (admission === undefined) return
    if (!admission.allowed) {
      // Log the id but answer nothing: replying would confirm the bot exists to
      // whoever guessed the code, and the operator needs the id to allowlist it.
      this.logger.warn(
        `ignored a message from ${message.senderId} (${admission.reason}); add that id to allowedSenders to let it through`,
      )
      return
    }

    this.logger.info(`inbound ${message.conversationId} from ${message.senderId} (${message.items.length} item(s), ${message.text.length} chars)`)
    // Remembered so approval prompts, which are sent outside the turn that carried a
    // message, can reuse the conversation's context token.
    this.contextTokens.set(message.conversationId, message.contextToken)
    // The freshness of this timestamp decides whether a *proactive* push later is
    // still within a plausible conversation; see `#sendChunked`.
    this.lastInboundAt.set(message.conversationId, Date.now())

    if (message.text !== '' && this.interactions?.answer(message.conversationId, message.text) === true) {
      this.logger.info(`answered the pending prompt for ${message.conversationId}`)
      return
    }

    // A message that arrives while the turn is running must not wait in the transport
    // scheduler in silence: it is acknowledged, parked, and only then queued.
    const queueReply = message.text === '' ? null : this.#answerQueuePrompt(message.conversationId, message.text)
    if (queueReply !== null) {
      await this.#sendChunked(queueReply, message.conversationId)
      return
    }

    // A bare "1" with nothing parked is not a prompt for the agent: it is an answer to
    // a prompt that already ended (timed out, or answered on the desktop). Saying so
    // beats starting a turn whose only content is the digit.
    const staleHint = message.text === '' ? null : this.interactions?.noPendingHint(message.conversationId, message.text) ?? null
    if (staleHint !== null) {
      this.logger.info(`no prompt is waiting for "${message.text.trim()}" in ${message.conversationId}; saying so instead of starting a turn`)
      await this.#sendChunked(staleHint, message.conversationId)
      return
    }

    // Commands win over the agent: `/cancel` must work while a turn is running, and
    // `/status` must not cost a model call.
    const commandReply = message.text === '' ? null : await this.commands?.handle({ conversationId: message.conversationId, text: message.text })
    if (typeof commandReply === 'string') {
      await this.#sendChunked(commandReply, message.conversationId)
      return
    }

    const media = await this.#collectMedia(message)
    const prompt = composePrompt(message, media)
    if (prompt === '') {
      await this.#sendChunked('收到，但这条消息里没有能处理的内容（附件没能取下来，发 /diag 看日志位置）。', message.conversationId)
      return
    }

    await this.#dispatchTurn(prompt === message.text ? message : { ...message, prompt })
  }

  /**
   * Pull the attachments of one message onto disk.
   *
   * A failure to download is a note in the prompt, not an error: the user's words still
   * deserve an answer, and they need to know the picture did not arrive.
   * @param {InboundMessage} message
   * @returns {Promise<import('./media/inbound.js').InboundMediaResult>}
   */
  async #collectMedia(message) {
    if (this.inboundMedia === undefined || this.inboundMedia === null) return { files: [], notes: [] }
    if (!message.items.some((item) => item.kind !== 'text')) return { files: [], notes: [] }
    try {
      return await this.inboundMedia.collect(message)
    } catch (error) {
      this.logger.error(`could not collect the attachments of ${message.conversationId}: ${String(error)}`)
      return { files: [], notes: ['（对方发来的附件没能取下来）'] }
    }
  }

  /**
   * Run this message now, or park it behind the running turn.
   *
   * `inflight` covers the window between "a turn was accepted" and "the bridge reports
   * busy": opening a session and pinning its model take a moment, and a second message
   * arriving in that gap must still be acknowledged instead of jumping ahead.
   * @param {InboundMessage} message
   */
  async #dispatchTurn(message) {
    const conversationId = message.conversationId
    if (this.#turnActive(conversationId)) {
      await this.#parkMessage(message)
      return
    }
    this.inflight.add(conversationId)
    try {
      await this.#runTurn(conversationId, message.text, message.prompt)
      await this.#drainQueue(conversationId)
    } finally {
      this.inflight.delete(conversationId)
    }
  }

  /**
   * @param {string} conversationId
   */
  #turnActive(conversationId) {
    return this.inflight.has(conversationId) || this.bridge?.isBusy(conversationId) === true
  }

  /**
   * One turn, start to finish, with typing and failure text.
   * @param {string} conversationId
   * @param {string} text Shown in listings and previews.
   * @param {string} [prompt] What the agent actually reads, when it differs (attachments).
   */
  async #runTurn(conversationId, text, prompt) {
    const contextToken = this.contextTokens.get(conversationId)
    await this.client?.setTyping({ conversationId, contextToken, typing: true })
    try {
      const result = await this.bridge.submit({ conversationId, text: prompt ?? text })
      if (result.text === '') await this.#sendChunked('（这一轮没有输出文字）', conversationId)
      else await this.#deliverReply(result.text, conversationId)
    } catch (error) {
      const failure = `回合失败：${error instanceof Error ? error.message : String(error)}`
      this.logger.error(failure)
      await this.#sendChunked(failure, conversationId)
    } finally {
      await this.client?.setTyping({ conversationId, contextToken, typing: false })
    }
  }

  /**
   * The folder this chat writes into: its own workspace, else the configured folder.
   * Relative `/send` paths resolve here, and generated code files are parked here so
   * the agent's own tools can read them later.
   * @param {string} conversationId
   */
  #workdir(conversationId) {
    const workspace = this.bridge?.workspaceFor?.(conversationId)
    if (typeof workspace?.path === 'string' && workspace.path !== '') return workspace.path
    if (this.config.cwd !== '') return this.config.cwd
    return process.cwd()
  }

  /**
   * Deliver one reply: long code blocks become files, the rest becomes text.
   *
   * The placeholder stays in the text on purpose — a reply that says "sent a file"
   * and then sends nothing is worse than a long message.
   * @param {string} text
   * @param {string} conversationId
   */
  async #deliverReply(text, conversationId) {
    let body = text
    if (this.config.sendFiles === true && this.config.codeBlockAsFile === true) {
      const plan = planCodeFiles(body, { minChars: this.config.codeFileMinChars, stamp: timestamp(new Date()) })
      body = plan.text
      if (plan.files.length > 0) {
        const dir = path.join(this.#workdir(conversationId), '.wechat-outbox')
        await fs.mkdir(dir, { recursive: true }).catch(() => {})
        for (const file of plan.files) {
          const target = path.join(dir, file.name)
          try {
            await fs.writeFile(target, file.body, 'utf8')
            await this.client?.sendMedia({
              filePath: target,
              conversationId,
              contextToken: this.contextTokens.get(conversationId),
              caption: `代码文件：${file.name}`,
            })
          } catch (error) {
            this.logger.error(`could not deliver ${file.name}: ${String(error)}`)
            body += `\n（${file.name} 没能发出去，文件在 ${target}）`
          }
        }
      }
    }
    await this.#sendChunked(body, conversationId)
  }

  /**
   * `/send <path>`: push one local file into the chat.
   * @param {string} conversationId
   * @param {string} rest
   * @returns {Promise<string>} the reply to show in WeChat
   */
  async sendLocalFile(conversationId, rest) {
    const resolved = resolveSendPath(rest, this.#workdir(conversationId))
    if (!resolved.ok) return resolved.message
    try {
      const sent = await this.#pushFile(conversationId, resolved.path, undefined)
      this.logger.info(`sent <${resolved.path}> to ${conversationId} on request`)
      return `已发送 ${sent.name}（${formatBytes(sent.bytes)}）。`
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  /**
   * The `wechat_send_file` tool: same delivery, but failures are thrown so the
   * model sees why instead of a friendly string nobody parses.
   * @param {string} conversationId
   * @param {string} rawPath
   * @param {string} [caption]
   * @returns {Promise<{ path: string, name: string, bytes: number }>}
   */
  async sendFileForTool(conversationId, rawPath, caption) {
    const resolved = resolveSendPath(rawPath, this.#workdir(conversationId))
    if (!resolved.ok) throw new Error(resolved.message)
    return this.#pushFile(conversationId, resolved.path, caption)
  }

  /**
   * Validate one path and hand it to the transport.
   * @param {string} conversationId
   * @param {string} filePath absolute path
   * @param {string} [caption]
   * @returns {Promise<{ path: string, name: string, bytes: number }>}
   */
  async #pushFile(conversationId, filePath, caption) {
    const stats = await fs.stat(filePath).catch(() => null)
    if (stats === null) throw new Error(`找不到这个文件：${filePath}`)
    if (!stats.isFile()) throw new Error(`这不是文件：${filePath}`)
    if (stats.size === 0) throw new Error(`这个文件是空的：${filePath}`)
    if (stats.size > MAX_OUTBOUND_FILE_BYTES) {
      throw new Error(`文件太大（${formatBytes(stats.size)}），微信这边最多 ${formatBytes(MAX_OUTBOUND_FILE_BYTES)}。`)
    }
    if (this.client === null || this.client === undefined) throw new Error('传输层还没起来，发不了文件。')
    const name = path.basename(filePath)
    try {
      await this.client.sendMedia({
        filePath,
        conversationId,
        contextToken: this.contextTokens.get(conversationId),
        caption: caption && caption.trim() !== '' ? caption : `文件：${name}`,
      })
    } catch (error) {
      this.logger.error(`sending <${filePath}> failed: ${String(error)}`)
      throw new Error(`发送失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return { path: filePath, name, bytes: stats.size }
  }

  /**
   * Read or edit the operator settings from the chat.
   *
   * This is the settings page that costs nothing to ship: the same
   * `~/.dsh/dsh-wechat/config.json` a Web card would write, edited with the same
   * schemastery schema, from the phone that is already open. Keys a live component
   * captured at construction are still persisted, but the reply says plainly that
   * they need a reload — a silent no-op would be worse than a slow one.
   * @param {string} conversationId
   * @param {string} rest
   * @returns {Promise<string>}
   */
  async configCommand(conversationId, rest) {
    const text = String(rest ?? '').trim()
    if (text === '') return this.#configList()
    const space = text.search(/\s/)
    const key = space === -1 ? text : text.slice(0, space)
    const raw = space === -1 ? '' : text.slice(space).trim()
    const described = describeSetting(key)
    if (described === undefined) return `没有「${key}」这个配置项。发 /config 看全部键。`
    if (raw === '') return this.#configShow(key, described)

    let value
    try {
      value = coerceSetting(key, raw)
      // Single-user by design: `/config allowedSenders a,b` keeps only the last id.
      if (key === 'allowedSenders') value = singleOwner(value)
    } catch (error) {
      return `改不了：${error instanceof Error ? error.message : String(error)}`
    }
    let next
    try {
      next = applySetting(this.config, key, value)
    } catch (error) {
      return `改不了：${error instanceof Error ? error.message : String(error)}`
    }

    const applied = next[key]
    this.config[key] = applied
    await writeSettings({ [key]: applied }).catch((error) => {
      this.logger.error(`could not persist ${key}: ${String(error)}`)
    })

    if (key === 'allowedSenders') this.allowlist?.setAll(applied)
    if (key === 'pairingCode') this.allowlist?.setPairingCode(applied)

    const suffix = LIVE_SETTING_KEYS.has(key)
      ? '已生效。'
      : '已写进 config.jsonc；这一项要重载插件（重启 App）才生效。'
    return `已把「${key}」改成 ${formatSettingValue(key, applied)}。${suffix}`
  }

  /** @returns {string} */
  #configList() {
    const lines = SETTING_KEYS.map(({ key, label }) => {
      const described = describeSetting(key)
      const value = formatSettingValue(key, this.config[key])
      const changed = JSON.stringify(this.config[key]) === JSON.stringify(described?.default) ? '' : ' *'
      return `${key} = ${value}${changed} · ${label}`
    })
    return [
      '配置（* = 和默认值不同；/config <键> 看说明，/config <键> <值> 修改）：',
      ...lines,
      '',
      '改完立即生效的项会直接应用到当前实例；其余需要重启 App。',
      '同样的内容在 ~/.dsh/dsh-wechat/config.jsonc 里，每一项都带注释。',
    ].join('\n')
  }

  /**
   * @param {string} key
   * @param {{ type: string, default: unknown, description: string }} described
   * @returns {string}
   */
  #configShow(key, described) {
    const live = LIVE_SETTING_KEYS.has(key)
    return [
      `${key} = ${formatSettingValue(key, this.config[key])}`,
      `默认：${formatSettingValue(key, described.default)}`,
      `类型：${described.type}`,
      described.description,
      live ? '改完立即生效。' : '改完要重载插件才生效。',
      `用法：/config ${key} <值>`,
    ]
      .filter((line) => line !== '')
      .join('\n')
  }

  /**
   * Heed a reply to the "queue it?" question.
   * @param {string} conversationId
   * @param {string} text
   * @returns {string | null} reply text, or null when this message is not that answer
   */
  #answerQueuePrompt(conversationId, text) {
    const held = this.waiting.get(conversationId)
    if (held === undefined) return null
    const decision = parseDecision(text)
    if (decision === undefined) return null
    clearTimeout(held.timer)
    this.waiting.delete(conversationId)
    if (decision === 'deny') {
      this.logger.info(`dropped the held message for ${conversationId} on request`)
      return '已丢掉这条。'
    }
    const position = this.#enqueue(conversationId, held.text, held.prompt)
    this.logger.info(`queued the held message for ${conversationId} (position ${position})`)
    return `✅ 已排队（第 ${position} 条）。前一条结束就接着做；发 /queue 看队列，/drop ${position} 可以撤。`
  }

  /**
   * Park a message sent while a turn is running: either ask first, or queue at once.
   * @param {InboundMessage} message
   */
  async #parkMessage(message) {
    const conversationId = message.conversationId
    if (this.config.queueAsk !== true) {
      const position = this.#enqueue(conversationId, message.text, message.prompt)
      this.logger.info(`queued a message for ${conversationId} while a turn was running (position ${position})`)
      await this.#sendChunked(`${this.#progressLine(conversationId)}\n这条已排队（第 ${position} 条），前一条结束就接着做。发 /queue 看队列。`, conversationId)
      return
    }
    // A second message while the first is still waiting for an answer: queue the older
    // one instead of replacing it. Replacing would drop words the user typed, and the
    // queue is the safer default the whole feature is built around.
    let carry = ''
    const earlier = this.waiting.get(conversationId)
    if (earlier !== undefined) {
      clearTimeout(earlier.timer)
      this.waiting.delete(conversationId)
      const parked = this.#enqueue(conversationId, earlier.text, earlier.prompt)
      carry = `刚才那条先排上了（第 ${parked} 条）。`
      this.logger.info(`queued the earlier held message for ${conversationId} (position ${parked}) when another message arrived`)
    }
    this.#hold(conversationId, message.text, message.prompt)
    const position = (this.queues.get(conversationId)?.length ?? 0) + 1
    const seconds = Math.round((this.config.queueAskTimeoutMs ?? 30000) / 1000)
    this.logger.info(`holding a message for ${conversationId} until the user says whether to queue it`)
    await this.#sendChunked(
      `${this.#progressLine(conversationId)}\n${carry}这条排到它后面吗？回 1 排队（第 ${position} 条），2 丢掉；${seconds} 秒不答就先排上。`,
      conversationId,
    )
  }

  /**
   * @param {string} conversationId
   * @param {string} text
   * @param {string} [prompt]
   */
  #hold(conversationId, text, prompt) {
    const previous = this.waiting.get(conversationId)
    if (previous !== undefined) clearTimeout(previous.timer)
    const at = Date.now()
    const timeoutMs = this.config.queueAskTimeoutMs ?? 30000
    const timer = setTimeout(() => {
      const current = this.waiting.get(conversationId)
      if (current === undefined || current.at !== at) return
      this.waiting.delete(conversationId)
      const position = this.#enqueue(conversationId, current.text, current.prompt)
      this.logger.info(`queued the held message for ${conversationId} after ${timeoutMs}ms of silence (position ${position})`)
      void this.#sendChunked(`没等到答复，先把它排上了（第 ${position} 条）。`, conversationId).catch(() => {})
    }, timeoutMs)
    timer.unref?.()
    this.waiting.set(conversationId, { text, at, timer, prompt })
  }

  /**
   * @param {string} conversationId
   * @param {string} text
   * @param {string} [prompt]
   * @returns {number} 1-based position
   */
  #enqueue(conversationId, text, prompt) {
    const queue = this.queues.get(conversationId) ?? []
    queue.push({ text, at: Date.now(), prompt })
    this.queues.set(conversationId, queue)
    return queue.length
  }

  /**
   * Run whatever queued up while the last turn was running, one turn at a time.
   * @param {string} conversationId
   */
  async #drainQueue(conversationId) {
    if (this.draining.has(conversationId)) return
    this.draining.add(conversationId)
    try {
      for (;;) {
        const queue = this.queues.get(conversationId)
        if (queue === undefined || queue.length === 0) break
        const next = queue.shift()
        if (queue.length === 0) this.queues.delete(conversationId)
        if (next === undefined) break
        this.logger.info(`starting the queued message for ${conversationId} (${queue.length} left)`)
        await this.#sendChunked(`▶ 接着做排队中的这条：${preview(next.text)}`, conversationId)
        await this.#runTurn(conversationId, next.text, next.prompt)
      }
    } finally {
      this.draining.delete(conversationId)
    }
  }

  /**
   * One line describing the running turn, for the "still busy" acknowledgement.
   * @param {string} conversationId
   */
  #progressLine(conversationId) {
    const progress = this.bridge?.progressOf?.(conversationId)
    if (progress === undefined) return '上一条还在跑'
    const tools = progress.pendingTools.length === 0 ? '' : `，正在跑 ${progress.pendingTools.slice(0, 2).join('、')}`
    return `上一条还在跑（已 ${formatDuration(progress.elapsedMs)}${tools}）`
  }

  /**
   * `/queue`: what is running, what is parked, what is waiting behind it.
   * @param {string} conversationId
   */
  queueSummary(conversationId) {
    const lines = []
    if (this.#turnActive(conversationId)) lines.push(this.#progressLine(conversationId))
    const held = this.waiting.get(conversationId)
    if (held !== undefined) lines.push(`待确认（回 1 排队 / 2 丢掉）：${preview(held.text)}`)
    const queue = this.queues.get(conversationId) ?? []
    if (queue.length === 0) {
      lines.push('队列是空的。')
      return lines.join('\n')
    }
    lines.push(`排队中（${queue.length} 条）：`, ...queue.map((item, index) => `${index + 1}. ${preview(item.text)}`))
    lines.push('', '发 /drop <序号> 撤掉一条。')
    return lines.join('\n')
  }

  /**
   * `/drop <n>`: forget one queued message.
   * @param {string} conversationId
   * @param {string} rest
   */
  dropQueued(conversationId, rest) {
    const index = Number.parseInt(rest, 10)
    if (Number.isFinite(index) === false) return '用法：/drop <序号>，序号来自 /queue。'
    const queue = this.queues.get(conversationId) ?? []
    const target = queue[index - 1]
    if (target === undefined) return `队列里没有第 ${index} 条。发 /queue 看现有编号。`
    queue.splice(index - 1, 1)
    if (queue.length === 0) this.queues.delete(conversationId)
    this.logger.info(`dropped queued message ${index} for ${conversationId}`)
    return `已撤掉第 ${index} 条：${preview(target.text)}`
  }

  /**
   * Join the two host waterfalls that ask a human a question.
   *
   * There is no `approval.answer()` on this host: the only seam is the
   * `approval/request` waterfall, where a listener *returns* the outcome. Both
   * listeners therefore have to recognise "this is one of mine" and otherwise call
   * `next()`, or the desktop UI would stop seeing its own prompts.
   *
   * They must also be **prepended**. The host's own answerer is registered when the
   * app boots, and a waterfall runs listeners in registration order: it takes the
   * request, waits for a click in the GUI and never calls `next()`, so an ordinary
   * listener placed behind it is never reached (a live approval request showed
   * "等待审批" in the window while WeChat stayed silent). Prepending puts us in front;
   * every request that is not ours still falls through with `next()`.
   */
  #listenForInteractions() {
    const on = (/** @type {string} */ event, /** @type {(request: any, next: () => Promise<any>) => Promise<any>} */ listener) => {
      const dispose = this.ctx.on?.(event, listener, { prepend: true })
      if (typeof dispose === 'function') this.disposers.push(dispose)
      this.logger.info?.(`listening for ${event} ahead of the host answerer`)
    }

    on('approval/request', async (request, next) => {
      const conversationId = this.#conversationOf(request?.agent)
      if (conversationId === null) {
        this.logger.info?.(`approval for ${String(request?.toolName)} belongs to another session; leaving it to the host`)
        return await next()
      }
      if (this.config.approvalSurface === 'desktop') {
        this.logger.info?.(`approval for ${String(request?.toolName)} stays on the desktop (approvalSurface is "desktop")`)
        return await next()
      }
      // The chat maps to a session, but that session may be running a turn the GUI
      // started (the user can continue a WeChat-created session in the window). Only
      // claim the prompt while a WeChat turn is actually in flight, otherwise the
      // desktop user would sit in front of a dialog nobody answers.
      if (this.bridge?.isBusy(conversationId) !== true) {
        this.logger.info?.(`approval for ${String(request?.toolName)} in ${conversationId} is not from a live WeChat turn; leaving it to the host`)
        return await next()
      }
      const mode = this.config.approvalMode
      if (mode === 'all') {
        this.logger.warn(`auto-approved ${request.toolName} for ${conversationId} because approvalMode is "all"`)
        return 'allowed-once'
      }
      if (mode === 'allow-readonly' && READ_ONLY_TOOLS.has(String(request.toolName ?? '').toLowerCase())) {
        return 'allowed-once'
      }
      const ask = this.interactions.requestApproval({
        conversationId,
        toolName: request.toolName,
        reason: request.reason ?? request.displayReason,
        command: request.command,
        timeoutMs: this.config.approvalTimeoutMs,
        signal: request.signal,
      })
      const winner =
        this.config.approvalSurface === 'both'
          ? await this.#raceDesktop(conversationId, request, next, ask)
          : { from: 'wechat', outcome: await ask }
      if (winner.from === 'wechat') this.#withdrawDesktopPrompt(request, winner.outcome)
      this.logger.info(`approval for ${request.toolName} in ${conversationId}: ${winner.outcome}`)
      return winner.outcome
    })

    on('user-questions/request', async (request, next) => {
      const conversationId = this.#conversationOf(request?.agent)
      if (conversationId === null) {
        this.logger.info?.(`a question belongs to another session; leaving it to the host`)
        return await next()
      }
      if (this.bridge?.isBusy(conversationId) !== true) {
        this.logger.info?.(`a question for ${conversationId} is not from a live WeChat turn; leaving it to the host`)
        return await next()
      }
      const questions = Array.isArray(request.questions) ? request.questions : []
      if (questions.length === 0) return await next()
      return await this.interactions.requestQuestions({
        conversationId,
        questions,
        timeoutMs: this.config.approvalTimeoutMs,
        signal: request.signal,
      })
    })
  }

  /**
   * Let the desktop dialog and the WeChat prompt race, and take the first answer.
   *
   * `next()` continues the host's own chain, which is where the window's answerer
   * sits. When no answerer is registered the chain resolves `'unavailable'`
   * immediately — that is "nobody is watching the desktop", not an answer, so it is
   * turned into a promise that never settles and the phone keeps the floor.
   *
   * @param {string} conversationId
   * @param {{ toolName?: string }} request
   * @param {() => Promise<any>} next
   * @param {Promise<'allowed-once' | 'rejected'>} ask
   * @returns {Promise<'allowed-once' | 'rejected' | string>}
   */
  async #raceDesktop(conversationId, request, next, ask) {
    const desktop = Promise.resolve()
      .then(() => next())
      .then(
        (outcome) => (typeof outcome === 'string' && outcome !== 'unavailable' ? { from: 'desktop', outcome } : new Promise(() => {})),
        () => new Promise(() => {}),
      )
    const winner = await Promise.race([desktop, ask.then((outcome) => ({ from: 'wechat', outcome }))])
    if (winner.from === 'desktop') {
      // Drop the phone prompt: leaving it parked would swallow the user's next "1".
      this.interactions?.cancel(conversationId, 'answered on the desktop')
      this.logger.info?.(`approval for ${String(request?.toolName)} was answered on the desktop: ${winner.outcome}`)
    }
    return winner
  }

  /**
   * Close the window's dialog after the phone answered first.
   *
   * The window is a second `approval/request` listener bridged to the browser. Its
   * card disappears when the forwarded event is ended and the gateway pushes the
   * matching `cancel` frame — see `src/bridge/desktop-prompt.js`. Without this the
   * card keeps sitting there until someone clicks it, which reads as "the approval
   * never finished" even though the tool already ran.
   *
   * The forwarded event is registered a moment after `next()` starts the host chain,
   * so a miss is retried a couple of times before giving up.
   *
   * @param {any} request
   * @param {string} outcome
   * @param {number} [attempt]
   */
  #withdrawDesktopPrompt(request, outcome, attempt = 0) {
    const gateway = this.ctx.get?.('typertGateway')
    const pending = findPendingApproval(gateway?.pendingRemoteEvents, {
      agentId: request?.agent?.id,
      toolName: request?.toolName,
      callId: request?.callId,
    })
    if (pending === undefined) {
      if (attempt < 3) {
        const timer = setTimeout(() => this.#withdrawDesktopPrompt(request, outcome, attempt + 1), 400)
        timer.unref?.()
        return
      }
      // Nothing to withdraw: either the window has no answerer, or this host version
      // does not expose the forwarded-event registry.
      this.logger.info?.(`no desktop prompt was waiting for ${String(request?.toolName)} to withdraw`)
      return
    }
    const notified = withdrawPendingApproval(gateway, pending, outcome)
    this.logger.info?.(`withdrew the desktop prompt for ${String(request?.toolName)} (answered on WeChat, notified=${notified})`)
  }

  /**
   * Map an approval's agent back to the WeChat chat it belongs to.
   * @param {any} agent
   * @returns {string | null}
   */
  #conversationOf(agent) {
    const sessionId = agent?.session?.id ?? agent?.sessionId ?? agent?.id
    return conversationForSession(sessionId)
  }

  /**
   * Send one agent reply as a series of WeChat-sized messages.
   *
   * Chunking exists because the iLink endpoint caps a text item, and because a
   * 1500-character wall on a phone is unreadable. Each chunk re-passes the
   * conversation's context token: the token authorises the reply, not the message.
   * @param {string} text
   * @param {string} conversationId
   * @param {{ proactive?: boolean }} [options] `proactive` marks a push the user did
   *   not just ask for (a completion notice). Those are held back unless the user
   *   wrote recently: a bot that messages first, hours later, is both useless to the
   *   user and the least conversation-shaped traffic we could produce.
   */
  async #sendChunked(text, conversationId, { proactive = false } = {}) {
    // Flatten before chunking: markers change line widths, so chunking first would
    // cut on a boundary that no longer exists once the markers are gone.
    const plain = toPlainText(text)
    if (plain === '') return
    if (proactive && !this.#proactiveAllowed(conversationId)) {
      this.logger.warn(`held back a proactive message to ${conversationId}: the user has not written within ${this.config.proactiveWindowMs} ms`)
      return
    }
    const chunks = chunkText(plain, this.config.maxMessageLength)
    const contextToken = this.contextTokens.get(conversationId)
    for (const chunk of chunks) {
      try {
        await this.client?.sendText({ conversationId, contextToken, text: balanceFence(chunk) })
      } catch (error) {
        // A daily-limit refusal or a server refusal must end the whole reply, not be
        // retried chunk by chunk into a flood.
        this.logger.error(`send to ${conversationId} failed, dropping the rest of this reply: ${String(error)}`)
        return
      }
    }
  }

  /** @param {string} conversationId */
  #proactiveAllowed(conversationId) {
    const window = this.config.proactiveWindowMs
    if (window <= 0) return false
    const last = this.lastInboundAt.get(conversationId)
    return typeof last === 'number' && Date.now() - last <= window
  }

  /**
   * The `/diag` block.
   *
   * Its job is to answer one question without a log dive: *why is nothing arriving?*
   * The three causes seen in practice are an expired login, a dead poll loop, and
   * an allowlist that does not contain the sender — so all three are stated
   * explicitly, plus the one silent killer (`approval/policy: never`).
   * @param {string} [conversationId] whose session's approval policy to report
   */
  async #diagnostics(conversationId) {
    const account = this.client?.status() ?? null
    const policy = this.#hostApprovalPolicy(conversationId)
    const lines = [
      `dsh-wechat-remote v${PLUGIN_VERSION}`,
      `运行状态：${this.state}${this.config.enabled ? '' : '（插件被禁用）'}`,
      account === null
        ? '登录：没有可用账号 —— 运行 `node bin/login.mjs` 扫码'
        : `登录：${account.accountId}，轮询 ${account.state}，游标 ${account.cursor ?? '（空）'}`,
      account === null ? '' : `最近失败：${account.failures} 次${account.lastError === null ? '' : `，最后一条：${account.lastError}`}`,
      `白名单：${this.config.allowedSenders.length === 0 ? '空（除配对码外谁都进不来）' : this.config.allowedSenders.join(', ')}`,
      `配对码：${this.config.pairingCode === '' ? '未设置' : '已设置'}`,
      `审批模式：${this.config.approvalMode}（超时 ${Math.round(this.config.approvalTimeoutMs / 1000)}s）`,
      `审批监听：${this.interactionsJoined ? '已挂在宿主 answerer 之前（prepend）' : '未注册 —— 审批只会出现在电脑上'}`,
      `宿主审批策略：${policy === null ? '未读到' : policy}`,
      `模型路由：${this.lastRoute === undefined ? '未解析（用宿主的默认选择）' : `${this.lastRoute.provider}/${this.lastRoute.model}`}${this.config.provider === '' ? '' : `（配置指定 ${this.config.provider}${this.config.model === '' ? '' : `/${this.config.model}`}）`}`,
      `去重窗口：${account?.dedupeSize ?? 0} 条；本分钟已发 ${account?.sendBudgetUsed ?? 0} 条；今日已发 ${account?.sentToday ?? 0} 条${this.config.dailyMessageLimit > 0 ? `（上限 ${this.config.dailyMessageLimit}）` : ''}`,
      `状态目录：${STATE_ROOT}`,
    ]
    if (account?.needsRelogin === true) {
      lines.push('⚠️ 服务端已判定这个 bot 会话失效（errcode -14）：重新跑 `node bin/login.mjs` 扫码，然后重载插件。')
    }
    if (account?.stalled === true) {
      lines.push('⚠️ 轮询在连续失败后停下了：先修网络，然后重载插件（自动重试过密只会让情况更糟）。')
    }
    if (policy === 'never') {
      lines.push('⚠️ 这个会话的审批策略是 never：所有需要确认的工具调用会被直接拒绝，插件收不到请求。把宿主策略改成 ask 才能用微信审批。')
    }
    if (this.lastError !== null) lines.push(`插件错误：${this.lastError}`)
    return lines.filter((line) => line !== '').join('\n')
  }

  /**
   * The approval policy the host will apply to this chat's session.
   *
   * Reading any session would be misleading: the policy is per session, and the one
   * that matters is the one our own turns run under. `null` means it could not be read
   * (no session yet, or the host does not log the event).
   * @param {string} [conversationId]
   * @returns {string | null}
   */
  #hostApprovalPolicy(conversationId) {
    try {
      const registry = this.ctx.get?.('sessions')
      const live = registry?.list?.()
      const sessions = Array.isArray(live) ? live : []
      const mine = conversationId === undefined ? null : (this.bridge?.sessionIdFor?.(conversationId) ?? null)
      /** @param {any} session */
      const policyOf = (session) => {
        const events = session?.snapshotEvents?.(0)
        if (!Array.isArray(events)) return null
        for (let index = events.length - 1; index >= 0; index -= 1) {
          if (events[index]?.type === 'approval/policy') return String(events[index].data?.policy ?? '')
        }
        return null
      }
      if (typeof mine === 'string' && mine !== '') {
        const found = sessions.find((session) => session?.id === mine)
        const policy = found === undefined ? null : policyOf(found)
        if (policy !== null) return policy
      }
      for (const session of sessions) {
        const policy = policyOf(session)
        if (policy !== null) return policy
      }
    } catch {}
    return null
  }

  /** A JSON-safe snapshot for `/diag` and the settings card. */
  status() {
    return {
      version: PLUGIN_VERSION,
      state: this.state,
      enabled: this.config.enabled,
      stateRoot: STATE_ROOT,
      account: this.client?.status() ?? null,
      allowedSenders: this.config.allowedSenders,
      lastError: this.lastError,
    }
  }
}
