/**
 * Approval and question relay: turn the two host waterfalls into a numbered
 * WeChat prompt, and turn the user's reply back into a decision.
 *
 * The host gives us no `approval.answer()` / `userQuestions.pending()`, so the
 * only way in is the `approval/request` and `user-questions/request` waterfalls:
 * a listener returns the outcome instead of resolving a promise somebody else
 * holds. Everything here is therefore per-conversation state plus a resolver.
 *
 * @module dsh-wechat-remote/interactions
 */

/** Words that grant one execution. `1` is the numbered form we print. */
export const ALLOW_WORDS = ['1', '允许', '同意', '可以', '好', '行', 'yes', 'y', 'allow', 'ok', 'okay']

/** Words that refuse. Longer forms come first in matching so "不允许" cannot read as "允许". */
export const DENY_WORDS = ['2', '拒绝', '不允许', '不行', '不要', '不用', '否', 'no', 'n', 'deny', 'reject', 'cancel', '取消']

const isWord = (text, word) => {
  if (text === word) return true
  // "1 因为…" and "允许，这次是只读的" both count: the decision leads the message.
  return text.startsWith(`${word} `) || text.startsWith(`${word}，`) || text.startsWith(`${word},`)
}

/**
 * Read a yes/no reply.
 *
 * Denial is checked first: "不允许" contains "允许", so a naive scan would grant
 * the one decision the user most wanted to refuse.
 *
 * @param {string} raw - the message body.
 * @returns {'allow' | 'deny' | undefined} the decision, or `undefined` when the text is not an answer.
 */
export function parseDecision(raw) {
  const text = String(raw ?? '').trim().toLowerCase()
  if (text === '') return undefined
  for (const word of DENY_WORDS) if (isWord(text, word)) return 'deny'
  for (const word of ALLOW_WORDS) if (isWord(text, word)) return 'allow'
  return undefined
}

/**
 * Read an answer to one question: `2`, `1,3`, `1 3`, or free text.
 *
 * @param {string} raw - the message body.
 * @param {{ options?: { label: string }[], multi_select?: boolean }} question - the question being answered.
 * @returns {{ selected: string[], custom?: string } | undefined} the answer.
 */
export function parseChoices(raw, question) {
  const text = String(raw ?? '').trim()
  if (text === '') return undefined
  const options = question?.options ?? []
  if (options.length === 0) return { selected: [], custom: text }
  const tokens = text
    .replace(/[，、]/g, ',')
    .replace(/\s+/g, ',')
    .split(',')
    .filter((token) => token !== '')
  const picked = []
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return { selected: [], custom: text }
    const index = Number(token) - 1
    const option = options[index]
    if (option === undefined) return { selected: [], custom: text }
    picked.push(option.label)
  }
  if (picked.length === 0) return undefined
  if (question?.multi_select !== true && picked.length > 1) return { selected: [picked[0]] }
  return { selected: [...new Set(picked)] }
}

const APPROVAL_HINT = '回复 1 允许一次，2 拒绝。'

/**
 * Render an approval request as a phone-sized prompt.
 *
 * @param {{ toolName: string, reason?: string, command?: string }} request
 * @param {number} timeoutMs
 * @returns {string}
 */
export function formatApproval(request, timeoutMs) {
  const lines = ['🔐 需要你确认', `工具：${request.toolName ?? '(unknown)'}`]
  const reason = request.reason ?? request.displayReason
  if (reason !== undefined && reason !== '') lines.push(`原因：${trim(reason, 300)}`)
  if (request.command !== undefined && request.command !== '') lines.push(`命令：${trim(request.command, 300)}`)
  lines.push('', APPROVAL_HINT, `（${Math.round(timeoutMs / 1000)} 秒内没有回复就按拒绝处理）`)
  return lines.join('\n')
}

/**
 * Render one question (WeChat has no multi-step form, so questions are asked in order).
 *
 * @param {{ question: string, header?: string, options?: { label: string, description?: string }[], multi_select?: boolean }} question
 * @param {{ index: number, total: number }} position
 * @returns {string}
 */
export function formatQuestion(question, { index, total }) {
  const lines = []
  const prefix = total > 1 ? `❓ 问题 ${index + 1}/${total}` : '❓ 需要你选择'
  lines.push(question.header === undefined ? prefix : `${prefix} · ${question.header}`)
  lines.push(trim(question.question ?? '', 500))
  const options = question.options ?? []
  options.forEach((option, optionIndex) => {
    const suffix = option.description === undefined ? '' : ` — ${trim(option.description, 120)}`
    lines.push(`${optionIndex + 1}. ${option.label}${suffix}`)
  })
  if (options.length === 0) {
    lines.push('', '直接回复文字即可。')
  } else if (question.multi_select === true) {
    lines.push('', '回复编号选择，多个用逗号分隔（如 1,3）；也可以直接回复文字说明。')
  } else {
    lines.push('', '回复编号选择，或直接回复文字说明。')
  }
  return lines.join('\n')
}

const trim = (text, limit) => {
  const value = String(text)
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
}

/**
 * Park one pending interaction per conversation.
 *
 * Only one prompt can be live per chat: two approvals racing would make "1"
 * ambiguous, and WeChat has no way to address a specific message back. A newer
 * prompt therefore replaces the older one, which is resolved as cancelled.
 */
export class InteractionRouter {
  #pending = new Map()

  /**
   * @param {object} options
   * @param {(text: string, conversationId: string) => Promise<void>} options.sendText
   * @param {{ warn: Function, info?: Function, error?: Function }} options.logger
   * @param {() => number} [options.now]
   */
  constructor({ sendText, logger, now = () => Date.now() }) {
    this.sendText = sendText
    this.logger = logger
    this.now = now
    /** @type {Map<string, { kind: string, at: number, outcome: string }>} last prompt that ended. */
    this.lastSettled = new Map()
  }

  /**
   * Ask for one approval decision.
   *
   * @param {object} options
   * @param {string} options.conversationId
   * @param {string} options.toolName
   * @param {string} [options.reason]
   * @param {string} [options.command]
   * @param {number} options.timeoutMs
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<'allowed-once' | 'rejected'>} fails closed on timeout.
   */
  async requestApproval({ conversationId, toolName, reason, command, timeoutMs, signal }) {
    const startedAt = this.now()
    // The host races its own decision against the request signal, so a signal that is
    // already aborted means "the turn this belonged to is gone". Sending the prompt
    // anyway would put a question on the phone that nothing is waiting for.
    if (signal?.aborted === true) {
      this.logger.warn(`approval for ${toolName} was already cancelled before the prompt went out; not asking`)
      return 'rejected'
    }
    const text = formatApproval({ toolName, reason, command }, timeoutMs)
    let settle
    const decision = new Promise((resolve) => {
      settle = resolve
    })
    const entry = {
      kind: 'approval',
      text,
      toolName,
      startedAt,
      /** @type {'allowed-once' | 'rejected' | undefined} */
      result: undefined,
      settle: (outcome) => {
        entry.result = outcome === 'allow' ? 'allowed-once' : 'rejected'
        settle(entry.result)
      },
    }
    this.#open(conversationId, entry)
    const timer = setTimeout(() => {
      this.logger.warn(`approval for ${toolName} timed out after ${timeoutMs}ms; failing closed`)
      this.#close(conversationId, entry, () => settle('rejected'))
      void this.sendText('⌛️ 确认超时，按拒绝处理。', conversationId).catch(() => {})
    }, timeoutMs)
    const onAbort = () => {
      this.logger.warn(`approval for ${toolName} was cancelled by the host after ${this.now() - startedAt}ms`)
      this.#close(conversationId, entry, () => settle('rejected'))
    }
    if (signal !== undefined) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      await this.sendText(text, conversationId)
      this.logger.info?.(`asked ${conversationId} to approve ${toolName} (${Math.round(timeoutMs / 1000)}s to answer)`)
      return await decision
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      this.#forget(conversationId, entry)
      this.lastSettled.set(conversationId, { kind: 'approval', at: this.now(), outcome: entry.result ?? 'rejected' })
    }
  }

  /**
   * Ask every question in order and collect the answers.
   *
   * @param {object} options
   * @param {string} options.conversationId
   * @param {{ id: string, question: string, header?: string, options?: { label: string, description?: string }[], multi_select?: boolean }[]} options.questions
   * @param {number} options.timeoutMs
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ answers: { id: string, selected: string[], custom?: string }[] }>}
   */
  async requestQuestions({ conversationId, questions, timeoutMs, signal }) {
    const answers = []
    for (const [index, question] of questions.entries()) {
      const text = formatQuestion(question, { index, total: questions.length })
      let settle
      const waiting = new Promise((resolve, reject) => {
        settle = { resolve, reject }
      })
      const entry = {
        kind: 'question',
        question,
        text,
        settle: (answer) => {
          if (answer === undefined) return
          answers.push({ id: question.id, ...answer })
          settle.resolve()
        },
      }
      this.#open(conversationId, entry)
      const timer = setTimeout(() => {
        this.logger.warn(`question ${question.id} timed out after ${timeoutMs}ms`)
        this.#close(conversationId, entry, () => settle.reject(new Error('WeChat did not answer in time')))
      }, timeoutMs)
      const onAbort = () => this.#close(conversationId, entry, () => settle.reject(new Error('cancelled')))
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort()
          break
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        await this.sendText(text, conversationId)
        await waiting
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        this.#forget(conversationId, entry)
      }
    }
    return { answers }
  }

  /**
   * Offer a user message to the pending prompt.
   *
   * @param {string} conversationId
   * @param {string} text
   * @returns {boolean} whether the message was consumed. `false` means it is a normal turn request.
   */
  answer(conversationId, text) {
    const entry = this.#pending.get(conversationId)
    if (entry === undefined) return false
    if (entry.kind === 'approval') {
      const decision = parseDecision(text)
      if (decision === undefined) {
        // Do not swallow a message the user meant for the agent; re-send the prompt instead.
        void this.sendText(`没看懂「${trim(text, 40)}」。${APPROVAL_HINT}`, conversationId).catch(() => {})
        return true
      }
      this.#pending.delete(conversationId)
      entry.settle(decision)
      this.logger.info?.(
        `answered the approval for ${entry.toolName}: ${decision === 'allow' ? 'allowed-once' : 'rejected'} (${Math.round((this.now() - (entry.startedAt ?? this.now())) / 1000)}s)`,
      )
      return true
    }
    const answer = parseChoices(text, entry.question)
    if (answer === undefined) {
      void this.sendText('请回复编号，或直接回复文字。', conversationId).catch(() => {})
      return true
    }
    this.#pending.delete(conversationId)
    entry.settle(answer)
    return true
  }

  /**
   * Explain a bare `1` / `2` that arrived when nothing was waiting for it.
   *
   * Without this the message becomes a new turn ("1" as a prompt), which reads as if
   * the plugin ignored the answer: the prompt the user is looking at was already
   * settled (timed out, or answered on the desktop) before their reply came back.
   *
   * @param {string} conversationId
   * @param {string} text
   * @returns {string | null} a reply to send, or `null` when the text is not an answer.
   */
  noPendingHint(conversationId, text) {
    const value = String(text ?? '').trim()
    // Only the numbered form: "好" and "ok" are ordinary words in a chat.
    if (value !== '1' && value !== '2') return null
    const last = this.lastSettled.get(conversationId)
    if (last === undefined) return '现在没有等待确认的请求。要做的事直接发一遍就行。'
    const seconds = Math.max(0, Math.round((this.now() - last.at) / 1000))
    const how = last.outcome === 'allowed-once' ? '已经允许过了' : '已经按拒绝/取消结束了'
    return `现在没有等待确认的请求：上一条确认${how}（${seconds} 秒前）。要重试就把要做的事再发一遍。`
  }

  /**
   * Drop a parked prompt without waiting for an answer, e.g. when the desktop window
   * answered first.
   *
   * @param {string} conversationId
   * @param {string} reason
   * @returns {boolean} whether something was parked.
   */
  cancel(conversationId, reason = 'answered elsewhere') {
    const entry = this.#pending.get(conversationId)
    if (entry === undefined) return false
    this.#pending.delete(conversationId)
    this.logger.info?.(`dropping the prompt for ${conversationId}: ${reason}`)
    try {
      entry.settle(entry.kind === 'approval' ? 'deny' : undefined)
    } catch {}
    return true
  }

  /** @param {string} conversationId */
  pendingFor(conversationId) {
    const entry = this.#pending.get(conversationId)
    return entry === undefined ? undefined : { kind: entry.kind, text: entry.text }
  }

  /**
   * Whether this chat is blocked on an answer from the user.
   *
   * Used to let the answer jump the inbound queue: the prompt is sent from inside a
   * turn, so the turn is holding that conversation's chain. Queueing the reply behind
   * it means the answer is only read after the turn ends — which is exactly the
   * symptom "I sent 1 and nothing happened".
   *
   * @param {string} conversationId
   */
  hasPending(conversationId) {
    return this.#pending.has(conversationId)
  }

  /** Resolve every parked prompt, e.g. on unload. */
  cancelAll(reason = 'plugin stopped') {
    for (const [conversationId, entry] of this.#pending) {
      this.logger.warn(`resolving pending ${entry.kind} for ${conversationId}: ${reason}`)
      this.#pending.delete(conversationId)
      try {
        entry.settle(entry.kind === 'approval' ? 'deny' : undefined)
      } catch {}
    }
  }

  #open(conversationId, entry) {
    const previous = this.#pending.get(conversationId)
    if (previous !== undefined) {
      this.logger.warn(`replacing a pending ${previous.kind} for ${conversationId}`)
      this.#pending.delete(conversationId)
      try {
        previous.settle(previous.kind === 'approval' ? 'deny' : undefined)
      } catch {}
    }
    this.#pending.set(conversationId, entry)
  }

  #close(conversationId, entry, resolveIt) {
    if (this.#pending.get(conversationId) !== entry) return
    this.#pending.delete(conversationId)
    resolveIt()
  }

  #forget(conversationId, entry) {
    if (this.#pending.get(conversationId) === entry) this.#pending.delete(conversationId)
  }
}
