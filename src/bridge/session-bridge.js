/**
 * Bridge a WeChat conversation to one DSH session.
 *
 * The contract is deliberately narrow: a message goes in, one reply comes out.
 * Everything else (approval, progress, files) hangs off the same session, so this
 * module owns the session lifecycle and nothing about WeChat transport.
 *
 * Two invariants matter:
 *  - one WeChat conversation owns at most one live agent, resolved through the
 *    persisted `conversations` map, so a restart resumes instead of forking;
 *  - messages from one conversation are serialized, because a second followup while
 *    a turn is running would queue behind the first and answer the wrong question.
 * @module dsh-wechat-remote/bridge/session-bridge
 */

import { randomUUID } from 'node:crypto'
import { readReply, describePending } from './session-reader.js'
import {
  adoptSession,
  clearSession,
  forgetConversation,
  forgetLine as forgetLineState,
  noteLine,
  rememberConversation,
  sessionFor,
  setWorkspace,
  workspaceOf,
} from '../state/conversations.js'
import { safeSegment } from '../state/paths.js'
import { readSessionCache } from '../state/session-cache.js'

/**
 * What a user reads when `/ws` or a log line names a workspace.
 * @param {{ title?: string, path?: string, id?: string } | null | undefined} workspace
 * @returns {string}
 */
export function describeWorkspace(workspace) {
  if (workspace === null || workspace === undefined) return 'the host default folder'
  const title = typeof workspace.title === 'string' && workspace.title !== '' ? workspace.title : undefined
  const path = typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : undefined
  if (title !== undefined && path !== undefined) return `「${title}」（${path}）`
  if (path !== undefined) return path
  if (title !== undefined) return `「${title}」`
  return 'the host default folder'
}

/**
 * @typedef {object} BridgeOptions
 * @property {any} agents        `ctx.agents` from the Host.
 * @property {object} config     Normalized plugin config.
 * @property {any} logger
 * @property {(text: string, conversationId: string) => Promise<void>} sendText Only used for
 *   progress hints ("running: bash (45s)"); the final reply travels through the return value.
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => number} [now]
 * @property {number} [pollIntervalMs]
 * @property {number} [progressAfterMs]
 * @property {number} [maxTurnWaitMs]
 * @property {(ms: number) => void} [onTick]
 * @property {() => ({ provider: string, model: string, reasoningEffort?: string } | undefined)} [resolveAgentOptions]
 * @property {() => any} [sessionTitle] Host title service; `/list` shows these titles.
 */

export class SessionBridge {
  /**
   * @param {BridgeOptions} options
   */
  constructor(options) {
    this.agents = options.agents
    this.config = options.config
    this.logger = options.logger
    this.sendText = options.sendText
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.now = options.now ?? (() => Date.now())
    this.pollIntervalMs = options.pollIntervalMs ?? 700
    this.progressAfterMs = options.progressAfterMs ?? 45000
    this.maxTurnWaitMs = options.maxTurnWaitMs ?? 1200000
    this.startupGraceMs = options.startupGraceMs ?? 20000
    this.resolveAgentOptions = options.resolveAgentOptions ?? (() => undefined)
    this.onAgentError = options.onAgentError
    // Preferred seam. `sessionController` is the path the Web GUI itself uses:
    // it assembles the agent preset, resolves the per-session model selection and
    // admits the prompt content before appending the user message. A hand-built
    // `agents.create()` + `followup({content})` bypasses all of that, which is how
    // a turn came to die with "DeepSeek Messages transport failed" while the GUI
    // worked — see docs/07-模型路由与传输失败.md.
    this.controller = options.controller
    this.sessions = options.sessions
    /** Working directory new sessions open in; empty means the host default. */
    this.cwd = options.cwd
    /** Workspace id new sessions attach to, when the host has one. */
    this.workspaceId = options.workspaceId
    /** Host workspace registry, resolved lazily like the other services. */
    this.workspaceRegistry = options.workspaceRegistry
    /** Host session-title service; titles are what `/list` has to show. */
    this.sessionTitle = options.sessionTitle
    /** @type {{ provider: string, model: string } | undefined} */
    this.lastRoute = undefined
    /** @type {Map<string, { agent: any, handle: any, lastSeq: number }>} */
    this.live = new Map()
    /** @type {Map<string, Promise<unknown>>} */
    this.chains = new Map()
    /** @type {Set<string>} */
    this.busy = new Set()
    /**
     * What the current turn is doing, so a second message can say "still working on
     * X, 2m10s in" instead of hanging silently.
     * @type {Map<string, { startedAt: number, lastSeq: number }>}
     */
    this.turns = new Map()
  }

  /**
   * Whether the host exposed the controller seam this bridge prefers.
   *
   * Resolved on every use, not once in the constructor: the plugin's `apply()`
   * runs before the host has finished registering its services, so a captured
   * `ctx.get('sessionController')` is `undefined` during the first moments — which
   * is exactly when the first WeChat message arrives.
   */
  get usesController() {
    return this.#controller() !== undefined
  }

  /** @returns {any} */
  #controller() {
    const value = typeof this.controller === 'function' ? this.controller() : this.controller
    return value ?? undefined
  }

  /** @returns {any} */
  #sessionsService() {
    const value = typeof this.sessions === 'function' ? this.sessions() : this.sessions
    return value ?? undefined
  }

  /**
   * Resolve or create the session behind one conversation.
   * @param {string} conversationId
   */
  async ensureAgent(conversationId) {
    const existing = this.live.get(conversationId)
    if (existing !== undefined) return existing

    const known = sessionFor(conversationId)
    const entry = this.usesController
      ? await this.#ensureControllerEntry(conversationId, known)
      : await this.#ensureAgentEntry(conversationId, known)
    this.live.set(conversationId, entry)
    return entry
  }

  /**
   * Controller path: the host owns agent assembly, so a session is just an id.
   * @param {string} conversationId
   * @param {string | null} known
   */
  async #ensureControllerEntry(conversationId, known) {
    let sessionId = known
    if (sessionId === null) {
      const request = this.#workspaceRequest(conversationId)
      const created = await this.#controller().create(request)
      sessionId = String(created?.sessionId ?? '')
      if (sessionId === '') throw new Error('the host did not report the id of the session it created')
      rememberConversation(conversationId, sessionId)
      // Bookkeeping from the very first moment: a line whose `info` exists is a line
      // we can judge, and one without a title or a turn is pruned when the chat moves
      // on instead of lingering in `/list`.
      noteLine(conversationId, sessionId, {})
      const where = describeWorkspace(this.#workspaceOf(conversationId))
      this.logger.info?.(
        `created session ${sessionId} for conversation ${conversationId} (preset ${String(created?.agentPreset ?? 'default')}, ${where})`,
      )
    } else {
      this.logger.info?.(`continuing session ${sessionId} for conversation ${conversationId}`)
    }
    await this.#pinModel(sessionId, conversationId)
    return this.#observeEntry(sessionId, conversationId)
  }

  /**
   * Which directory a new session should open in.
   *
   * Resolution order is chat → plugin config → the host's first registered workspace.
   * The chat wins because `/ws` is a decision the user made about *this* conversation.
   * The last step matters: without it the host puts the session in whatever directory
   * the app happens to run from (for the desktop build that is the profile folder),
   * which is never where the user's work lives.
   * @param {string} conversationId
   * @returns {{ workspaceId: string } | { cwd: string } | {}}
   */
  #workspaceRequest(conversationId) {
    const workspace = this.#workspaceOf(conversationId)
    if (workspace?.id !== undefined && workspace.id !== '') return { workspaceId: workspace.id }
    if (workspace?.path !== undefined && workspace.path !== '') return { cwd: workspace.path }
    return {}
  }

  /**
   * The workspace this chat has chosen, falling back to the plugin default and then to
   * the host's first registered workspace, so `/ws` can show where the next session
   * will actually open before the first switch.
   * @param {string} conversationId
   * @returns {{ id?: string, path?: string, title?: string } | null}
   */
  #workspaceOf(conversationId) {
    const chosen = workspaceOf(conversationId)
    if (chosen !== null) return chosen
    if (this.workspaceId !== undefined && this.workspaceId !== '') {
      const known = this.#registry()?.get?.(this.workspaceId)
      return { id: this.workspaceId, path: known?.path, title: known?.title }
    }
    if (this.cwd !== undefined && this.cwd !== '') return { path: this.cwd, title: undefined }
    return this.#hostWorkspace()
  }

  /**
   * The host's own default folder, as far as the registry can tell.
   *
   * Workspaces are listed in durable creation order and the default one is created
   * first, so the earliest registration is the closest thing to "where the user works".
   * @returns {{ id: string, path: string, title: string } | null}
   */
  #hostWorkspace() {
    const rows = this.listWorkspaces().filter((row) => row.path !== '')
    return rows.length === 0 ? null : rows[0]
  }

  /** @returns {any} */
  #registry() {
    const value = typeof this.workspaceRegistry === 'function' ? this.workspaceRegistry() : this.workspaceRegistry
    return value ?? undefined
  }

  /**
   * Registered workspaces, as `/ws` shows them.
   * @returns {{ id: string, path: string, title: string }[]}
   */
  listWorkspaces() {
    const registry = this.#registry()
    const list = registry?.list?.()
    const rows = Array.isArray(list) ? list : []
    return rows
      .map((row) => ({
        id: String(row?.id ?? ''),
        path: String(row?.path ?? ''),
        title: String(row?.title ?? row?.path ?? ''),
      }))
      .filter((row) => row.id !== '')
  }

  /**
   * Where this chat currently works, as `/ws` and `/status` report it.
   * @param {string} conversationId
   * @returns {{ id?: string, path?: string, title?: string } | null}
   */
  workspaceFor(conversationId) {
    return this.#workspaceOf(conversationId)
  }

  /**
   * Move one chat to another directory.
   *
   * The host fixes a session's cwd when it creates it, so switching cannot move the
   * current session — it drops the live one and lets the next message open a new
   * session there. The old session stays on disk for `/use`.
   * @param {string} conversationId
   * @param {{ id?: string, path?: string, title?: string } | null} workspace `null` restores the default
   * @returns {Promise<{ title: string, path: string }>}
   */
  async switchWorkspace(conversationId, workspace) {
    const current = this.live.get(conversationId)
    this.live.delete(conversationId)
    try {
      current?.unwatch?.()
    } catch {}
    try {
      if (current?.handle?.dispose !== undefined) await current.handle.dispose()
    } catch (error) {
      this.logger.warn?.(`failed to detach the old session after switching workspace: ${String(error)}`)
    }
    // The old session belongs to the old directory, so it must stop being "current"
    // here — otherwise the next message resumes it and nothing appears to change.
    clearSession(conversationId)
    setWorkspace(conversationId, workspace === null ? null : workspace)
    const effective = this.#workspaceOf(conversationId)
    this.logger.info?.(`conversation ${conversationId} now works in ${describeWorkspace(effective)}`)
    return { title: effective?.title ?? '', path: effective?.path ?? '' }
  }

  /**
   * Pin the model route this host can actually reach.
   *
   * A controller-created session inherits the host's default selection, and on this
   * machine that default is a provider with no credentials (see
   * docs/07-模型路由与传输失败.md). `selectModel` validates availability before it
   * installs the selection, so a wrong guess fails here — loudly, and before a turn
   * is wasted — instead of at request time.
   * @param {string} sessionId
   * @param {string} conversationId
   */
  async #pinModel(sessionId, conversationId) {
    const controller = this.#controller()
    if (typeof controller?.selectModel !== 'function') return
    let route
    try {
      route = await this.resolveAgentOptions()
    } catch (error) {
      this.logger.warn?.(`could not resolve a model route for ${conversationId}: ${String(error)}`)
      return
    }
    if (route === undefined || route === null) return
    this.lastRoute = { provider: route.provider, model: route.model }
    try {
      const selected = await controller.selectModel({ sessionId, provider: route.provider, model: route.model })
      const provider = String(selected?.provider ?? route.provider)
      const model = String(selected?.model ?? route.model)
      this.lastRoute = { provider, model }
      this.logger.info?.(`session ${sessionId} runs on ${provider}/${model}`)
    } catch (error) {
      this.logger.warn?.(
        `session ${sessionId} keeps the host's model selection: ${String(error?.message ?? error)} (wanted ${route.provider}/${route.model})`,
      )
    }
  }

  /**
   * Describe one session the controller created, without taking ownership of the
   * agent: the controller disposes that itself.
   * @param {string} sessionId
   * @param {string} conversationId
   */
  #observeEntry(sessionId, conversationId) {
    const handle = this.agents?.get?.(sessionId)
    const agent = handle?.agent ?? handle
    const session = this.#sessionsService()?.get?.(sessionId) ?? agent?.session
    this.#captureTitle(conversationId, sessionId, session)
    return {
      sessionId,
      session,
      agent,
      handle: handle?.agent === undefined ? undefined : handle,
      ...(agent === undefined ? {} : this.#watchErrors(agent, conversationId)),
      lastSeq: -1,
    }
  }

  /**
   * Legacy path for hosts without `sessionController`.
   * @param {string} conversationId
   * @param {string | null} known
   */
  async #ensureAgentEntry(conversationId, known) {
    if (known !== null) {
      const live = this.agents.get?.(known)
      if (live !== undefined && live !== null) {
        const agent = live.agent ?? live
        return {
          sessionId: known,
          session: agent.session,
          agent,
          handle: live.agent === undefined ? undefined : live,
          ...this.#watchErrors(agent, conversationId),
          lastSeq: -1,
        }
      }
      try {
        const handle = await this.agents.resume(known)
        this.logger.info?.(`resumed session ${known} for conversation ${conversationId}`)
        return { sessionId: known, session: handle.agent?.session, agent: handle.agent, handle, ...this.#watchErrors(handle.agent, conversationId), lastSeq: -1 }
      } catch (error) {
        this.logger.warn?.(`could not resume session ${known} for conversation ${conversationId}: ${String(error)}; starting a new one`)
      }
    }

    const freshId = `wechat-${safeSegment(conversationId).slice(0, 40)}-${randomUUID().slice(0, 8)}`
    const entry = await this.#createAgent(freshId, conversationId)
    rememberConversation(conversationId, freshId)
    noteLine(conversationId, freshId, {})
    this.logger.info?.(`created session ${freshId} for conversation ${conversationId}`)
    return entry
  }

  /**
   * @param {string} sessionId
   * @param {string} conversationId
   */
  async #createAgent(sessionId, conversationId) {
    // The deployment's default model must be handed over explicitly. An agent
    // created without it assembles a prompt where `{{model}}` has no value, and the
    // turn dies before the first request — verified on the running host, see
    // docs/02-技术选型笔记.md.
    const agentOptions = await this.resolveAgentOptions()
    if (agentOptions !== undefined) {
      this.lastRoute = { provider: agentOptions.provider, model: agentOptions.model }
      this.logger.info?.(`session ${sessionId} runs on ${agentOptions.provider}/${agentOptions.model}`)
    }
    const handle = await this.agents.create({
      sessionId,
      ...(agentOptions === undefined ? {} : { agentOptions }),
    })
    return { sessionId, session: handle.agent?.session, agent: handle.agent, handle, ...this.#watchErrors(handle.agent, conversationId), lastSeq: -1 }
  }

  /**
   * Surface the agent loop's own errors.
   *
   * `kick()` contains its failures (`catch (_error) {}`), so an agent that dies
   * before its first append is invisible from the outside: no event, no log. The
   * loop does announce them on its scoped `agent/error` event, which is the only
   * place a bridge can learn that the turn never started.
   * @param {any} agent
   * @param {string} conversationId
   */
  #watchErrors(agent, conversationId) {
    const on = agent?.ctx?.on
    if (typeof on !== 'function') return {}
    try {
      const dispose = on.call(agent.ctx, 'agent/error', (payload) => {
        const detail = payload?.error instanceof Error ? payload.error.message : String(payload?.error ?? 'unknown agent error')
        this.logger.warn?.(`agent error for ${conversationId}: ${detail}`)
        this.onAgentError?.(conversationId, detail)
      })
      return { unwatch: typeof dispose === 'function' ? dispose : undefined }
    } catch (error) {
      this.logger.warn?.(`could not watch agent errors for ${conversationId}: ${String(error)}`)
      return {}
    }
  }

  /**
   * End the current line and start a new session for this chat (`/new`).
   *
   * The previous session is disposed but not deleted: it stays on disk and in the
   * conversation's `lines`, so `/use 2` can bring its context back.
   * @param {string} conversationId
   */
  async startNew(conversationId) {
    const entry = this.live.get(conversationId)
    this.live.delete(conversationId)
    if (entry?.handle?.dispose !== undefined) await entry.handle.dispose().catch(() => {})
    const created = this.usesController
      ? await this.#ensureControllerEntry(conversationId, null)
      : await this.#ensureAgentEntry(conversationId, null)
    this.live.set(conversationId, created)
    return created.sessionId
  }

  /**
   * Make an earlier session current again (`/use <n>`), resuming it lazily.
   * @param {string} conversationId
   * @param {string} sessionId
   */
  async adopt(conversationId, sessionId) {
    const entry = this.live.get(conversationId)
    this.live.delete(conversationId)
    if (entry?.handle?.dispose !== undefined) await entry.handle.dispose().catch(() => {})
    return adoptSession(conversationId, sessionId)
  }

  /**
   * Queue one message and wait for its reply.
   *
   * Serialization is per conversation: the chain maps a conversation to the tail of
   * its own work, so a slow turn in chat A never blocks chat B — but two messages in
   * chat A cannot interleave into one turn.
   * @param {{ conversationId: string, text: string }} message
   */
  submit({ conversationId, text }) {
    const previous = this.chains.get(conversationId) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(() => this.#submitOne(conversationId, text))
    const tail = run.catch(() => {})
    this.chains.set(conversationId, tail)
    void tail.then(() => {
      if (this.chains.get(conversationId) === tail) this.chains.delete(conversationId)
    })
    return run
  }

  /**
   * @param {string} conversationId
   * @param {string} text
   * @returns {Promise<{ sessionId: string, text: string, turnError: string | null, timedOut: boolean }>}
   */
  async #submitOne(conversationId, text) {
    let entry = await this.ensureAgent(conversationId)
    this.busy.add(conversationId)
    this.turns.set(conversationId, { startedAt: this.now(), lastSeq: -1 })
    try {
      let fromSeq = this.#currentSeq(entry)
      try {
        await this.#deliver(entry, conversationId, text)
      } catch (error) {
        // A remembered session can be unloadable: sessions written by an earlier
        // build of this plugin are rejected by the host's own validation ("session
        // event at seq N lacks an identified message"), and a deleted one is simply
        // gone. Neither is the user's problem — forget the mapping and open a new
        // line instead of refusing every message from now on.
        if (!isBrokenSessionFailure(error)) throw error
        this.logger.warn?.(`the remembered session for ${conversationId} cannot be reopened (${error.message}); opening a new one`)
        entry = await this.#replaceSession(conversationId, entry)
        fromSeq = this.#currentSeq(entry)
        await this.#deliver(entry, conversationId, text)
      }
      const sessionId = entry.sessionId
      const afterSubmit = this.#currentSeq(entry)
      this.logger.info?.(
        `queued a turn for ${conversationId} (session ${sessionId}, seq ${fromSeq} -> ${afterSubmit}, status=${String(entry.agent?.status ?? 'unknown')})`,
      )
      const result = await this.#awaitReply(conversationId, entry, fromSeq)
      // One finished turn is the proof that this line holds a conversation; without
      // it `/list` would keep showing sessions the user never talked to.
      noteLine(conversationId, sessionId, { turn: true })
      this.#captureTitle(conversationId, sessionId, this.#sessionOf(entry))
      // The reply is returned, not sent: the runtime owns delivery so that
      // markdown flattening, chunking and code-block attachments happen once,
      // in one place. sendText here is only for progress hints.
      return { sessionId, ...result }
    } finally {
      this.busy.delete(conversationId)
      this.turns.delete(conversationId)
    }
  }

  /**
   * Drop one conversation's session mapping and open a fresh line.
   * @param {string} conversationId
   * @param {any} entry
   */
  async #replaceSession(conversationId, entry) {
    this.live.delete(conversationId)
    try {
      entry.unwatch?.()
    } catch {}
    if (entry?.handle?.dispose !== undefined) await entry.handle.dispose().catch(() => {})
    const created = this.usesController
      ? await this.#ensureControllerEntry(conversationId, null)
      : await this.#ensureAgentEntry(conversationId, null)
    this.live.set(conversationId, created)
    return created
  }

  /**
   * Hand one message to the host.
   *
   * The controller path is the GUI's own: it resumes the session, assembles the
   * preset, admits the content and stamps `source = {kind:'user', rpcId}`, which
   * is what the `agent/pre-step` hooks read. Rolling our own message means one
   * hook sees a message without a `source` and the whole turn dies before the
   * model call.
   * @param {any} entry
   * @param {string} conversationId
   * @param {string} text
   */
  async #deliver(entry, conversationId, text) {
    if (this.usesController) {
      const abort = new AbortController()
      entry.abort = abort
      try {
        await this.#controller().prompt(
          { sessionId: entry.sessionId, requestId: `wechat-${randomUUID()}`, content: [{ type: 'text', text }] },
          abort.signal,
        )
      } catch (error) {
        // Keep the code and the original error reachable: the caller decides whether
        // this is a dead session to replace or a real failure to report.
        const explained = new Error(explainSubmitFailure(error), { cause: error })
        explained.code = /** @type {any} */ (error)?.code
        throw explained
      } finally {
        entry.abort = undefined
      }
      entry.session = this.#sessionsService()?.get?.(entry.sessionId) ?? entry.session
      entry.agent = this.agents?.get?.(entry.sessionId)?.agent ?? this.agents?.get?.(entry.sessionId) ?? entry.agent
      return
    }

    const agent = entry.agent
    if (typeof agent?.followup !== 'function') {
      throw new Error(`the agent for ${conversationId} has no followup(); this host version exposes: ${Object.keys(agent ?? {}).join(',')}`)
    }
    agent.followup({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
  }

  /**
   * Whether a turn is in flight for this chat. `/status` reports it so a user can
   * tell "the model is thinking" from "my message went nowhere".
   * @param {string} conversationId
   */
  isBusy(conversationId) {
    return this.busy.has(conversationId)
  }

  /**
   * Elapsed time and running tools for the turn in flight.
   *
   * The phone has no other way to tell a long `npm test` from a wedged turn, and the
   * turn can be minutes long, so the second message answers with this instead of
   * silence.
   * @param {string} conversationId
   * @returns {{ elapsedMs: number, pendingTools: string[] } | undefined}
   */
  progressOf(conversationId) {
    const turn = this.turns.get(conversationId)
    if (turn === undefined) return undefined
    const entry = this.live.get(conversationId)
    const pendingTools = entry === undefined ? [] : this.#pendingFromLog(entry, turn.lastSeq)
    return { elapsedMs: Math.max(0, this.now() - turn.startedAt), pendingTools }
  }

  /**
   * Poll the durable log until the turn ends.
   *
   * Polling — not a stream subscription — because the log is the only authority that
   * a reloaded plugin can read, and because a subscription would double-count after a
   * hot reload. Progress is emitted at most once, at `progressAfterMs`, so a long turn
   * reassures the phone without spamming it.
   * @param {string} conversationId
   * @param {any} agent
   * @param {number} fromSeq
   */
  async #awaitReply(conversationId, entry, fromSeq) {
    const started = this.now()
    let lastSeq = fromSeq - 1
    let progressSent = false
    let text = ''
    let turnError = null
    let timedOut = false
    let sawAnyEvent = false

    for (;;) {
      const session = this.#sessionOf(entry)
      const events = session?.snapshotEvents?.(lastSeq + 1) ?? []
      if (events.length > 0) sawAnyEvent = true
      const read = readReply(events, { afterSeq: lastSeq })
      if (read.lastSeq > lastSeq) lastSeq = read.lastSeq
      const turn = this.turns.get(conversationId)
      if (turn !== undefined) turn.lastSeq = lastSeq
      if (read.text !== '') text = read.text
      if (read.turnError !== null) turnError = read.turnError

      if (read.sawTurnEnd) break

      // A turn that never opens is the one failure mode this loop cannot see: the
      // agent loop contains its own errors (`kick()` swallows them), so an agent that
      // dies before its first append leaves no event, no error, and a hung bridge.
      // Report it once instead of waiting out the full timeout in silence.
      if (!sawAnyEvent && this.startupGraceMs > 0 && this.now() - started >= this.startupGraceMs) {
        this.#reportSilentStart(conversationId, entry, fromSeq)
        text = '消息收到了，但会话没有启动（既没有回合开始、也没有报错）。诊断已写进日志，发 /diag 可以看到状态。'
        break
      }

      const elapsed = this.now() - started
      if (!progressSent && this.progressAfterMs > 0 && elapsed >= this.progressAfterMs) {
        progressSent = true
        const pending = read.pendingTools.length > 0 ? read.pendingTools : this.#pendingFromLog(entry, lastSeq)
        await this.sendText(describePending(pending, elapsed), conversationId).catch(() => {})
      }
      if (elapsed >= this.maxTurnWaitMs) {
        timedOut = true
        text = text === '' ? `回合超过 ${Math.round(this.maxTurnWaitMs / 60000)} 分钟仍未结束，已放弃等待。发 /cancel 可以中止。` : `${text}\n\n（回合仍在运行，已超过等待上限）`
        break
      }
      await this.sleep(this.pollIntervalMs)
    }

    if (turnError !== null && text === '') {
      // The transport errors name no route, and the route is the thing most likely
      // to be wrong on a host whose default selection has no credentials.
      const route = this.lastRoute
      const suffix = route === undefined ? '' : `（本次用的模型路由：${route.provider}/${route.model}）`
      text = `回合失败：${turnError}${suffix}`
    }
    return { text, turnError, timedOut }
  }

  /**
   * Explain a turn that never opened, with enough detail to tell "the host refused
   * the message" from "the agent died on the way to its first append".
   * @param {string} conversationId
   * @param {any} agent
   * @param {number} fromSeq
   */
  #reportSilentStart(conversationId, entry, fromSeq) {
    const agent = entry.agent
    const shape = ['followup', 'steer', 'cancel', 'status', 'session'].map((key) => `${key}:${typeof agent?.[key]}`).join(' ')
    const now = this.#currentSeq(entry)
    this.logger.warn?.(
      `no turn activity for ${conversationId} after ${this.startupGraceMs}ms: seq went ${fromSeq} -> ${now}, ` +
        `status=${String(agent?.status)}, sessionId=${entry.sessionId}, attach=${this.#sessionOf(entry) === undefined ? 'none' : 'ok'}, ${shape}`,
    )
  }

  /**
   * The session log, refreshed lazily: a controller-created session is only
   * attached once the first prompt resumes it.
   * @param {any} entry
   */
  #sessionOf(entry) {
    if (entry.session === undefined || entry.session === null) {
      entry.session = this.#sessionsService()?.get?.(entry.sessionId) ?? entry.agent?.session
    }
    return entry.session
  }

  /**
   * Remember what the host calls this session, so `/list` can name it.
   *
   * The title is a host projection (`session/title` events, folded by the host's own
   * `sessionTitle` service). Reading it costs a `findLast` over the in-memory log, so
   * it is safe to do after every turn; a host without that service gets the same fold
   * done locally.
   * @param {string} conversationId
   * @param {string} sessionId
   * @param {any} session
   */
  #captureTitle(conversationId, sessionId, session) {
    if (session === undefined || session === null) return
    let title
    try {
      const snapshot = this.sessionTitle?.()?.get?.(session)
      if (typeof snapshot?.title === 'string') title = snapshot.title
    } catch {}
    if (title === undefined) {
      try {
        const events = session.snapshotEvents?.() ?? []
        for (const event of events) {
          if (event?.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title
        }
      } catch {}
    }
    if (typeof title !== 'string') return
    const trimmed = title.trim()
    if (trimmed === '') return
    noteLine(conversationId, sessionId, { title: trimmed })
  }

  /**
   * Tools still running, read fresh from the tail of the log.
   * @param {any} entry
   * @param {number} lastSeq
   */
  #pendingFromLog(entry, lastSeq) {
    try {
      const events = this.#sessionOf(entry)?.snapshotEvents?.(0) ?? []
      return readReply(events, { afterSeq: -1 }).pendingTools
    } catch {
      return []
    }
  }

  /**
   * @param {any} entry
   */
  #currentSeq(entry) {
    const seq = this.#sessionOf(entry)?.seq
    return typeof seq === 'number' ? seq : -1
  }

  /**
   * Abort the running turn, if any.
   * @param {string} conversationId
   * @param {string} [reason]
   */
  async cancel(conversationId, reason = 'cancelled from WeChat') {
    const entry = this.live.get(conversationId)
    if (entry === undefined) return false
    try {
      if (this.usesController) {
        await this.#controller().cancel({ sessionId: entry.sessionId })
      } else {
        await Promise.resolve(entry.agent?.cancel?.({ kind: 'user', message: reason }))
      }
      return true
    } catch (error) {
      this.logger.warn?.(`cancel failed for ${conversationId}: ${String(error)}`)
      return false
    }
  }

  /**
   * Start a fresh session for one conversation, disposing the old agent.
   * @param {string} conversationId
   */
  async reset(conversationId) {
    const entry = this.live.get(conversationId)
    this.live.delete(conversationId)
    forgetConversation(conversationId)
    if (entry?.handle?.dispose !== undefined) await entry.handle.dispose().catch(() => {})
    return true
  }

  /**
   * Drop one remembered line, disposing it first if it is the live one.
   * @param {string} conversationId
   * @param {string} sessionId
   */
  async forgetLine(conversationId, sessionId) {
    const entry = this.live.get(conversationId)
    if (entry?.sessionId === sessionId) {
      this.live.delete(conversationId)
      if (entry?.handle?.dispose !== undefined) await entry.handle.dispose().catch(() => {})
    }
    return forgetLineState(conversationId, sessionId)
  }

  /**
   * Best available title/turn count for one remembered session.
   *
   * Two sources, cheapest first: the live session's own title projection, then the
   * host's on-disk projection cache (which also covers sessions created before this
   * plugin existed, e.g. by the desktop GUI). Whatever is found is persisted, so the
   * next `/list` is a pure state read.
   * @param {string} conversationId
   * @param {string} sessionId
   * @returns {{ title?: string, turns?: number, at?: number }}
   */
  lineMetaFor(conversationId, sessionId) {
    /** @type {{ title?: string, turns?: number, at?: number }} */
    const meta = {}
    const live = this.#sessionsService()?.get?.(sessionId)
    if (live !== undefined && live !== null) {
      let title
      try {
        const snapshot = this.sessionTitle?.()?.get?.(live)
        if (typeof snapshot?.title === 'string') title = snapshot.title
      } catch {}
      if (typeof title === 'string' && title.trim() !== '') meta.title = title.trim()
    }
    const cached = readSessionCache(sessionId)
    if (cached !== null) {
      if (meta.title === undefined && cached.title !== undefined) meta.title = cached.title
      if (cached.turns !== undefined) meta.turns = cached.turns
      if (cached.at !== undefined) meta.at = cached.at
    }
    if (meta.title !== undefined || meta.turns !== undefined) {
      noteLine(conversationId, sessionId, {
        ...(meta.title === undefined ? {} : { title: meta.title }),
        ...(meta.turns === undefined ? {} : { turns: meta.turns }),
        ...(meta.at === undefined ? {} : { at: meta.at }),
      })
    }
    return meta
  }

  /**
   * @param {string} conversationId
   */
  sessionIdFor(conversationId) {
    return this.live.get(conversationId)?.sessionId ?? sessionFor(conversationId)
  }

  /** Dispose every live agent; used on plugin unload. */
  async dispose() {
    const entries = [...this.live.values()]
    this.live.clear()
    this.chains.clear()
    this.busy.clear()
    for (const entry of entries) {
      try {
        entry.abort?.abort()
      } catch {}
      try {
        entry.unwatch?.()
      } catch (error) {
        this.logger.warn?.(`failed to detach the agent error watcher: ${String(error)}`)
      }
      try {
        await entry.handle?.dispose?.()
      } catch (error) {
        this.logger.warn?.(`failed to dispose agent: ${String(error)}`)
      }
    }
  }
}

/**
 * Does this rejection mean the remembered session can no longer be opened?
 *
 * Two shapes matter. The host's own store validation refuses sessions written by an
 * older build of this plugin ("session event at seq N lacks an identified message",
 * code `gateway/internal`), and a session deleted from disk reports `session/not-found`
 * or `resume failed for session "…"`. Both are the mapping's problem, not the user's:
 * open a new line and deliver the message again.
 * @param {unknown} error
 */
export function isBrokenSessionFailure(error) {
  const code = String(/** @type {any} */ (error)?.code ?? '')
  const message = String(/** @type {any} */ (error)?.message ?? error)
  if (code === 'session/not-found' || code === 'gateway/internal') return true
  return /is corrupt|failed validation|lacks an identified message|resume failed for session|no such session|session .* not found/i.test(
    message,
  )
}

/**
 * Turn a controller rejection into something a phone can act on. The controller
 * reports stable codes (`session/model-unavailable`, `session/attachment-invalid`,
 * …); the raw message alone reads like a stack trace.
 * @param {unknown} error
 */
function explainSubmitFailure(error) {
  const code = String(/** @type {any} */ (error)?.code ?? '')
  const message = String(/** @type {any} */ (error)?.message ?? error)
  if (code === 'session/model-unavailable') return `当前模型不可用，请在 DSH 里换一个模型再发（${message}）`
  if (code === 'session/agent-busy') return `会话忙，这条消息没有送进去：${message}`
  if (code === 'session/not-found') return `会话已不存在，发 /new 开一条新的（${message}）`
  return code === '' ? `消息没能送进 DSH 会话：${message}` : `消息没能送进 DSH 会话：${message}（${code}）`
}
