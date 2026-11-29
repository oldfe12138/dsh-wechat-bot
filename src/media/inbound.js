/**
 * Inbound attachments: pull a WeChat image, file, voice note or video onto disk.
 *
 * The download, the AES-128-ECB decryption and the SILK→WAV attempt are the
 * vendored Tencent code (`vendor/openclaw-weixin/media/media-download.js`); what
 * lives here is the policy that file does not want to own:
 *
 * - **where** files land: `<workspace>/.wechat-inbox/`, next to the code the agent
 *   is working on, so `read .wechat-inbox/shot.jpg` works without a lookup table;
 * - **how they are named**: a sortable stamp plus a random suffix, never the sender's
 *   filename alone, so two `report.xlsx` from two days do not overwrite each other;
 * - **what the agent is told**: a one-line absolute path, because a path the model
 *   cannot resolve is the same as no attachment at all.
 * @module dsh-wechat-remote/media/inbound
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { downloadMediaFromItem } from '../../vendor/openclaw-weixin/media/media-download.js'
import { timestamp } from '../bridge/outbox.js'

/** Hard ceiling for one attachment; the vendored downloader enforces it too. */
export const MAX_INBOUND_BYTES = 100 * 1024 * 1024

const EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/bmp', 'bmp'],
  ['audio/wav', 'wav'],
  ['audio/silk', 'silk'],
  ['audio/mpeg', 'mp3'],
  ['video/mp4', 'mp4'],
  ['application/pdf', 'pdf'],
])

/**
 * @param {string} mime
 * @returns {string}
 */
export function extensionForMime(mime) {
  const clean = String(mime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  const known = EXTENSIONS.get(clean)
  if (known !== undefined) return known
  const subtype = clean.split('/')[1]
  if (subtype !== undefined && /^[a-z0-9.+-]+$/.test(subtype)) return subtype.replace(/^x-/, '')
  return 'bin'
}

/**
 * Keep a filename usable on Windows and readable on a phone.
 * @param {string} name
 */
function safeBaseName(name) {
  const base = path.basename(String(name ?? '')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  return base === '' ? '' : base
}

const LABELS = { image: '图片', file: '文件', voice: '语音', video: '视频' }

/**
 * @typedef {object} InboundAttachment
 * @property {'image' | 'file' | 'voice' | 'video'} kind
 * @property {string} path
 */

/**
 * @typedef {object} InboundMediaResult
 * @property {InboundAttachment[]} files
 * @property {string[]} notes Sentences to add to the prompt when something went wrong.
 */

/**
 * Build the collector for one runtime.
 * @param {object} options
 * @param {string} options.cdnBaseUrl
 * @param {(conversationId: string) => string} options.dirFor Where to write for this chat.
 * @param {{ info: Function, warn: Function, error: Function }} options.logger
 * @param {typeof downloadMediaFromItem} [options.download] Injectable for tests.
 * @param {number} [options.maxBytes]
 */
export function createInboundMedia({ cdnBaseUrl, dirFor, logger, download = downloadMediaFromItem, maxBytes = MAX_INBOUND_BYTES }) {
  /**
   * @param {import('../transport/inbound.js').InboundMessage} message
   * @returns {Promise<InboundMediaResult>}
   */
  async function collect(message) {
    const wanted = message.items.filter((item) => item.kind !== 'text' && item.media !== undefined)
    /** @type {InboundAttachment[]} */
    const files = []
    /** @type {string[]} */
    const notes = []
    if (wanted.length === 0) return { files, notes }

    const dir = dirFor(message.conversationId)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch((error) => {
      logger.warn(`cannot create the inbox ${dir}: ${String(error)}`)
    })

    for (const item of wanted) {
      const kind = /** @type {'image' | 'file' | 'voice' | 'video'} */ (item.kind)
      let written = ''
      const result = await download(item.media, {
        cdnBaseUrl,
        mediaSubdir: 'inbound',
        log: (...args) => logger.info(args.join(' ')),
        errLog: (line) => logger.error(line),
        saveMedia: async (buffer, mime, _subdir, limit, originalName) => {
          if (buffer.length > (limit ?? maxBytes)) {
            throw new Error(`attachment is ${buffer.length} bytes, over the ${limit ?? maxBytes} byte ceiling`)
          }
          const name = buildName(mime, originalName)
          const target = path.join(dir, name)
          await fs.writeFile(target, buffer, { mode: 0o600 })
          written = target
          return { path: target }
        },
      })
      const saved =
        result.decryptedPicPath ?? result.decryptedFilePath ?? result.decryptedVoicePath ?? result.decryptedVideoPath ?? written
      if (typeof saved === 'string' && saved !== '') {
        files.push({ kind, path: saved })
        logger.info(`saved an inbound ${kind} from ${message.conversationId} to ${saved}`)
      } else {
        const label = LABELS[kind] ?? '附件'
        notes.push(`（对方发来一个${label}，但没能下载下来）`)
        logger.warn(`could not download the inbound ${kind} from ${message.conversationId}`)
      }
    }
    return { files, notes }
  }

  return { collect }
}

/**
 * `2026-11-29-223456-a1b2c3.jpg` — sortable, unique, and still recognisable.
 * @param {string} mime
 * @param {string} [originalName]
 */
export function buildName(mime, originalName) {
  const stamp = timestamp(new Date())
  const random = Math.random().toString(36).slice(2, 8)
  const original = safeBaseName(originalName ?? '')
  const ext = extensionForMime(mime)
  if (original === '') return `${stamp}-${random}.${ext}`
  const stem = original.includes('.') ? original.slice(0, original.lastIndexOf('.')) : original
  const originalExt = original.includes('.') ? original.slice(original.lastIndexOf('.') + 1) : ext
  return `${stamp}-${random}-${stem}.${originalExt}`
}

/**
 * The prompt line for one attachment.
 *
 * Absolute paths are deliberate: the agent's `read` tool takes a path, and a
 * relative one would resolve against a working directory the model has to guess.
 * @param {InboundAttachment} file
 */
export function describeAttachment(file) {
  const label = LABELS[file.kind] ?? '附件'
  return `[对方发来一个${label}，已保存到 ${file.path}，需要时用 read 打开]`
}
