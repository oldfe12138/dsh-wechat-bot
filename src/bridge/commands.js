/**
 * Slash commands: the parts of the phone's UI that are not conversation.
 *
 * Two rules shape this module:
 *
 * - A command never reaches the model. `/status` typed 40 times must cost zero
 *   tokens, and must answer in milliseconds even while a turn is running.
 * - `null` means "not a command" and the message goes to the agent. A typo like
 *   `/stauts` must not silently vanish, so only known names are intercepted.
 * @module dsh-wechat-remote/bridge/commands
 */

import { linesFor } from '../state/conversations.js'

/**
 * @typedef {object} CommandReply
 * @property {string} text
 */

export const HELP_TEXT = [
  '可用命令（直接发消息就是聊天）：',
  '/new [标题] — 另起一条会话线（旧会话可用 /use 切回）',
  '/list — 列出这条聊天用过的会话线',
  '/use <序号> — 切回某条会话线',
  '/forget <序号> — 删掉某条会话线（不影响磁盘上的会话）',
  '/status — 当前会话、工作区、忙碌状态',
  '/queue — 看正在跑的回合和排队中的消息',
  '/drop <序号> — 撤掉一条排队中的消息',
  '/cancel — 中断正在跑的回合',
  '/send <路径> — 把本机文件发给你（相对路径按当前工作区）',
  '/ws — 列出工作区；/ws <序号> 切换，/ws 0 恢复默认',
  '/config — 看配置；/config <键> 看一项，/config <键> <值> 改一项',
  '/diag — 自检：登录、轮询、白名单、审批策略',
  '/help — 这条帮助',
  '',
  '一轮还没跑完时再发消息：会先告诉你进度，回 1 排队、2 丢掉。',
  '审批：收到「🔐 需要你确认」时回 1 允许一次，回 2 拒绝。',
  '问答：收到「❓ 问题 1/N」时回选项编号（多选用 1,3）。',
].join('\n')

/**
 * @param {string} text
 * @returns {{ name: string, rest: string } | null}
 */
export function parseCommand(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed.startsWith('/') === false) return null
  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (match === null) return null
  return { name: match[1].toLowerCase(), rest: (match[2] ?? '').trim() }
}

const KNOWN = new Set([
  'help',
  'status',
  'new',
  'list',
  'use',
  'forget',
  'cancel',
  'ws',
  'diag',
  'send',
  'cd',
  'remind',
  'task',
  'queue',
  'q',
  'drop',
  'config',
  'settings',
])

/**
 * @param {string} command
 */
export function isKnownCommand(command) {
  return KNOWN.has(command)
}

export class CommandRouter {
  /**
   * @param {object} options
   * @param {any} options.bridge
   * @param {Record<string, any>} options.config
   * @param {any} options.logger
   * @param {(conversationId: string) => Promise<string>} options.diagnostics produces the `/diag` block
   * @param {() => Promise<{ title: string, path?: string }[]>} [options.workspaces]
   * @param {{ summary?: (conversationId: string) => string, drop?: (conversationId: string, rest: string) => string, count?: (conversationId: string) => number }} [options.queue]
   * @param {{ send?: (conversationId: string, rest: string) => Promise<string> }} [options.files]
   * @param {(conversationId: string, rest: string) => Promise<string>} [options.settings] `/config`
   */
  constructor({ bridge, config, logger, diagnostics, workspaces, queue, files, settings }) {
    this.bridge = bridge
    this.config = config
    this.logger = logger
    this.diagnostics = diagnostics
    this.workspaces = workspaces ?? (async () => [])
    this.queue = queue ?? {}
    this.files = files ?? {}
    this.settings = settings
  }

  /**
   * @param {{ conversationId: string, text: string }} message
   * @returns {Promise<string | null>} reply text, or null when this is not a command
   */
  async handle({ conversationId, text }) {
    const parsed = parseCommand(text)
    if (parsed === null) return null
    if (isKnownCommand(parsed.name) === false) {
      return `未知命令 /${parsed.name}。发 /help 看全部命令；如果这句是给模型的，删掉开头的斜杠再发。`
    }
    /** @type {Record<string, (rest: string) => Promise<string>>} */
    const handlers = {
      help: async () => HELP_TEXT,
      status: async () => this.#status(conversationId),
      new: async (rest) => this.#new(conversationId, rest),
      list: async () => this.#list(conversationId),
      use: async (rest) => this.#use(conversationId, rest),
      forget: async (rest) => this.#forget(conversationId, rest),
      cancel: async () => this.#cancel(conversationId),
      queue: async () => this.queue.summary?.(conversationId) ?? '队列状态不可用。',
      q: async () => this.queue.summary?.(conversationId) ?? '队列状态不可用。',
      drop: async (rest) => this.queue.drop?.(conversationId, rest) ?? '撤队列需要插件运行时在跑。',
      ws: async (rest) => this.#workspaces(conversationId, rest),
      diag: async () => this.diagnostics(conversationId),
      send: async (rest) => this.files.send?.(conversationId, rest) ?? '发文件需要插件运行时在跑。',
      config: async (rest) => this.settings?.(conversationId, rest) ?? '配置需要插件运行时在跑。',
      settings: async (rest) => this.settings?.(conversationId, rest) ?? '配置需要插件运行时在跑。',
      cd: async (rest) => this.#workspaces(conversationId, rest),
      remind: async () => '定时提醒属于任务编排，V1 只留接口，尚未实现。',
      task: async () => '任务编排属于 V1 之后的差异化模块，尚未实现。',
    }
    return await handlers[parsed.name](parsed.rest)
  }

  /**
   * @param {string} conversationId
   */
  async #status(conversationId) {
    const sessionId = this.bridge.sessionIdFor(conversationId)
    const busy = this.bridge.isBusy?.(conversationId) === true
    const workspace = this.bridge.workspaceFor?.(conversationId) ?? null
    const lines = [
      `状态：${busy ? '正在跑一个回合' : '空闲'}`,
      `会话：${sessionId ?? '（还没有，发第一条消息时创建）'}`,
      `工作区：${workspace?.path ?? '宿主默认目录'}`,
      `会话线：${linesFor(conversationId).length} 条`,
      `审批模式：${this.config.approvalMode}`,
      `打字提示：${this.config.typingIndicator ? '开' : '关'}`,
    ]
    const queued = this.queue.count?.(conversationId) ?? 0
    if (queued > 0) lines.push(`排队：${queued} 条（发 /queue 查看）`)
    return lines.join('\n')
  }

  /**
   * @param {string} conversationId
   * @param {string} rest
   */
  async #new(conversationId, rest) {
    const sessionId = await this.bridge.startNew(conversationId)
    return [`已新开会话线：${sessionId}`, rest === '' ? '' : `标题：${rest}`].filter((line) => line !== '').join('\n')
  }

  /**
   * Adds a name to a line recorded before this plugin kept titles. The host cache
   * can still name it, and the bridge persists whatever it finds.
   * @param {string} conversationId
   * @param {ReturnType<typeof linesFor>[number]} line
   */
  #nameLine(conversationId, line) {
    if (line.title !== undefined || typeof this.bridge.lineMetaFor !== 'function') return line
    const meta = this.bridge.lineMetaFor(conversationId, line.sessionId) ?? {}
    return {
      ...line,
      ...(meta.title === undefined ? {} : { title: meta.title }),
      ...(line.turns === undefined && meta.turns !== undefined ? { turns: meta.turns } : {}),
      ...(line.at === undefined && meta.at !== undefined ? { at: meta.at } : {}),
    }
  }

  /**
   * @param {string} conversationId
   */
  async #list(conversationId) {
    const lines = linesFor(conversationId).map((line) => this.#nameLine(conversationId, line))
    if (lines.length === 0) return '这条聊天还没有会话线。发一条消息就会创建第一条。'
    return [
      `会话线（共 ${lines.length} 条，最新在前）：`,
      ...lines.map((line, index) => {
        const marker = line.current ? '▶ ' : '   '
        return `${index + 1}. ${marker}${describeLine(line)}`
      }),
      '',
      '发 /use <序号> 切回某条。',
    ].join('\n')
  }

  /**
   * @param {string} conversationId
   * @param {string} rest
   */
  async #use(conversationId, rest) {
    const index = Number.parseInt(rest, 10)
    if (Number.isFinite(index) === false) return '用法：/use <序号>，序号来自 /list。'
    const raw = linesFor(conversationId)[index - 1]
    if (raw === undefined) return `没有第 ${index} 条会话线。发 /list 看现有编号。`
    const target = this.#nameLine(conversationId, raw)
    if (target.current) return `第 ${index} 条已经是当前会话线了。`
    const ok = await this.bridge.adopt(conversationId, target.sessionId)
    return ok ? `已切到第 ${index} 条：${describeLine(target)}。下次消息会恢复它的上下文。` : '切换失败：这条会话线不在记录里。'
  }

  /**
   * @param {string} conversationId
   * @param {string} rest
   */
  async #forget(conversationId, rest) {
    const index = Number.parseInt(rest, 10)
    if (Number.isFinite(index) === false) return '用法：/forget <序号>，序号来自 /list。'
    const raw = linesFor(conversationId)[index - 1]
    if (raw === undefined) return `没有第 ${index} 条会话线。发 /list 看现有编号。`
    const target = this.#nameLine(conversationId, raw)
    const removed = await this.bridge.forgetLine?.(conversationId, target.sessionId)
    if (removed === false) return '删除失败：这条会话线不在记录里。'
    return target.current
      ? `已删掉第 ${index} 条：${describeLine(target)}。下一条消息会开新的会话线。`
      : `已删掉第 ${index} 条：${describeLine(target)}。`
  }

  /**
   * @param {string} conversationId
   */
  async #cancel(conversationId) {
    const cancelled = await this.bridge.cancel(conversationId)
    return cancelled ? '已请求中断当前回合。' : '当前没有在跑的回合。'
  }

  async #workspaces(conversationId, rest) {
    const list = await this.workspaces()
    const current = this.bridge.workspaceFor?.(conversationId) ?? null
    const currentPath = current?.path ?? ''
    if (list.length === 0 && rest === '') return 'DSH 里还没有登记的工作区。'
    if (rest === '') {
      const rows = list.map((item, index) => {
        const here = currentPath !== '' && item.path === currentPath
        return `${index + 1}. ${here ? '▶ ' : '  '}${item.title}${item.path === undefined ? '' : ` — ${item.path}`}`
      })
      return [
        currentPath === '' ? '当前工作区：宿主默认目录' : `当前工作区：${current?.title ?? ''}（${currentPath}）`,
        '',
        '已登记的工作区：',
        ...rows,
        '',
        '发 /ws <序号> 切换（会新开一条会话线）；/ws 0 恢复默认。',
      ].join('\n')
    }

    let target
    if (rest === '0') {
      target = null
    } else {
      const index = Number.parseInt(rest, 10)
      if (Number.isFinite(index) && String(index) === rest) {
        const chosen = list[index - 1]
        if (chosen === undefined) return `没有第 ${index} 个工作区。发 /ws 看现有编号。`
        target = { id: chosen.id, path: chosen.path, title: chosen.title }
      } else if (/[\\/:]/.test(rest)) {
        // A bare path is accepted because the user may work somewhere the host has
        // never opened; `sessionController.create({cwd})` registers it on the spot.
        target = { path: rest }
      } else {
        return '用法：/ws 看列表，/ws <序号> 切换，/ws 0 恢复默认，或者 /ws <绝对路径>。'
      }
    }

    const applied = await this.bridge.switchWorkspace(conversationId, target)
    const where = applied.path === '' ? '宿主默认目录' : `${applied.title === '' ? '' : `${applied.title} — `}${applied.path}`
    return [
      rest === '0' ? `已恢复默认：${where}` : `已切到：${where}`,
      '下一条消息会在新工作区开一条会话线；旧会话还在 /list 里，/use 可以切回去。',
    ].join('\n')
  }
}

/**
 * One line as the phone should see it: the host's title, not an opaque id.
 *
 * A session id means nothing to a human holding a phone, and the number in front of
 * the line already identifies it for `/use`. The id only appears when the host never
 * titled the session, so the entry is still traceable in `/status` and the logs.
 * @param {{ sessionId: string, title?: string, turns?: number, at?: number, current: boolean }} line
 */
function describeLine(line) {
  const title = typeof line.title === 'string' && line.title !== '' ? line.title : '（未命名）'
  const facts = []
  if (typeof line.turns === 'number' && line.turns > 0) facts.push(`${line.turns} 轮`)
  if (typeof line.at === 'number') facts.push(formatAge(line.at))
  if (line.title === undefined) facts.push(shortId(line.sessionId))
  return facts.length === 0 ? title : `${title}（${facts.join(' · ')}）`
}

/**
 * @param {number} at epoch milliseconds
 * @param {number} [now]
 */
export function formatAge(at, now = Date.now()) {
  const minutes = Math.floor((now - at) / 60_000)
  if (Number.isFinite(minutes) === false || minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

/**
 * A session id is a UUID-ish string; the phone only needs the distinguishing tail.
 * @param {string} sessionId
 */
function shortId(sessionId) {
  return sessionId.length <= 44 ? sessionId : `…${sessionId.slice(-20)}`
}
