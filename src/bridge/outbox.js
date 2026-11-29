/**
 * Deliverables: turning a wall of code into a file, and pushing files back.
 *
 * WeChat is a poor reader for 200 lines of code on a phone, and a worse one for a
 * diff. Two rules keep a reply readable without hiding anything:
 *
 * 1. a fenced block longer than `minChars` becomes a real file, sent as a WeChat
 *    file message, with a one-line placeholder left where it was;
 * 2. a path the user asks for explicitly (`/send <path>`) is sent as-is.
 *
 * The splitting lives here rather than in `runtime.js` so it can be tested without a
 * client, a host, or a socket.
 * @module dsh-wechat-remote/bridge/outbox
 */
import path from 'node:path'

/**
 * WeChat's file message carries `len` as a string and the server rejects very large
 * uploads; the same ceiling other DSH WeChat plugins settled on is 25 MiB.
 */
export const MAX_OUTBOUND_FILE_BYTES = 25 * 1024 * 1024

const EXTENSIONS = new Map([
  ['js', 'js'],
  ['javascript', 'js'],
  ['mjs', 'mjs'],
  ['cjs', 'cjs'],
  ['jsx', 'jsx'],
  ['ts', 'ts'],
  ['typescript', 'ts'],
  ['tsx', 'tsx'],
  ['python', 'py'],
  ['py', 'py'],
  ['bash', 'sh'],
  ['sh', 'sh'],
  ['shell', 'sh'],
  ['zsh', 'sh'],
  ['console', 'sh'],
  ['powershell', 'ps1'],
  ['ps1', 'ps1'],
  ['pwsh', 'ps1'],
  ['json', 'json'],
  ['jsonc', 'json'],
  ['yaml', 'yml'],
  ['yml', 'yml'],
  ['toml', 'toml'],
  ['html', 'html'],
  ['xml', 'xml'],
  ['css', 'css'],
  ['scss', 'scss'],
  ['sql', 'sql'],
  ['md', 'md'],
  ['markdown', 'md'],
  ['diff', 'diff'],
  ['patch', 'patch'],
  ['text', 'txt'],
  ['txt', 'txt'],
])

/**
 * @param {string} language the fence info string, e.g. `js` or `bash title=x`
 * @returns {string} file extension without the dot
 */
export function extensionFor(language) {
  const head = language.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  return EXTENSIONS.get(head) ?? 'txt'
}

/**
 * Find fenced blocks. An unterminated fence is treated as plain text on purpose:
 * half a block converted to a file loses the fact that it was never finished.
 * @param {string} text
 * @returns {{ kind: 'text' | 'code', text: string, language?: string }[]}
 */
export function splitFences(text) {
  /** @type {{ kind: 'text' | 'code', text: string, language?: string }[]} */
  const parts = []
  const pattern = /```([^\n`]*)\n([\s\S]*?)```/g
  let last = 0
  for (;;) {
    const match = pattern.exec(text)
    if (match === null) break
    if (match.index > last) parts.push({ kind: 'text', text: text.slice(last, match.index) })
    parts.push({ kind: 'code', language: match[1] ?? '', text: match[2] ?? '' })
    last = match.index + match[0].length
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) })
  if (parts.length === 0) parts.push({ kind: 'text', text })
  return parts
}

/**
 * Pull long code blocks out of a reply.
 *
 * Returns the rewritten text plus the files to send. `stamp` is passed in so tests
 * can pin the file names; in production it is the local time of the reply.
 * @param {string} text the assistant's reply, already Markdown
 * @param {{ minChars?: number, stamp?: string }} [options]
 * @returns {{ text: string, files: { name: string, language: string, body: string, bytes: number }[] }}
 */
export function planCodeFiles(text, options = {}) {
  const minChars = options.minChars ?? 900
  const stamp = options.stamp ?? timestamp(new Date())
  /** @type {{ name: string, language: string, body: string, bytes: number }[]} */
  const files = []
  if (minChars <= 0) return { text, files }
  let index = 0
  const rewritten = splitFences(text)
    .map((part) => {
      if (part.kind === 'text') return part.text
      const body = part.text
      if (Buffer.byteLength(body, 'utf8') < minChars) return `\`\`\`${part.language}\n${body}\`\`\``
      index += 1
      const name = `${stamp}-${String(index).padStart(2, '0')}.${extensionFor(part.language)}`
      files.push({ name, language: part.language, body, bytes: Buffer.byteLength(body, 'utf8') })
      const lines = body.replace(/\n$/, '').split('\n').length
      return `📎 代码已转成文件：${name}（${lines} 行）\n`
    })
    .join('')
  return { text: rewritten.trim(), files }
}

/**
 * `2026-11-29-2234` — sortable, filesystem-safe, and short enough to read on a phone.
 * @param {Date} date
 */
export function timestamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-') + '-' + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds())
}

/**
 * Resolve what the user typed after `/send`.
 *
 * Relative paths are resolved against the chat's work folder, because that is what
 * the agent was told to write into; absolute paths are honoured as typed.
 * @param {string} raw
 * @param {string} workdir
 * @returns {{ ok: true, path: string } | { ok: false, message: string }}
 */
export function resolveSendPath(raw, workdir) {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '')
  if (trimmed === '') return { ok: false, message: '用法：/send <文件路径>（相对路径按当前工作区算）' }
  return { ok: true, path: path.isAbsolute(trimmed) ? trimmed : path.resolve(workdir, trimmed) }
}

/**
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
