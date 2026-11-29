/**
 * Split one long reply into WeChat-sized messages.
 *
 * WeChat's text bubble is not a document view: a 1500-character wall arrives as an
 * unreadable block, and the iLink API starts refusing bursts. So we cut on paragraph
 * boundaries, keep code fences balanced when a fence has to be split, and never emit
 * an empty chunk.
 * @module dsh-wechat-remote/bridge/chunker
 */

const FENCE = '```'

/**
 * @param {string} text
 * @param {number} limit Maximum characters per chunk.
 * @returns {string[]}
 */
export function chunkText(text, limit = 1500) {
  const source = String(text ?? '').replace(/\r\n/g, '\n').trim()
  if (source === '') return []
  if (limit <= 0) return [source]

  const chunks = []
  let rest = source
  while (rest.length > limit) {
    const cut = findCut(rest, limit)
    chunks.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest.trim() !== '') chunks.push(rest.trimEnd())
  return chunks
}

/**
 * Prefer a paragraph break, then a line break, then a space, then a hard cut.
 * @param {string} text
 * @param {number} limit
 */
function findCut(text, limit) {
  const window = text.slice(0, limit)
  const floor = Math.floor(limit * 0.6)
  const candidates = [
    window.lastIndexOf('\n\n'),
    window.lastIndexOf('\n'),
    window.lastIndexOf(' '),
  ]
  for (const index of candidates) {
    if (index >= floor) return index
  }
  return limit
}

/**
 * Re-open a code fence that was cut in half, so the reader never sees an unbalanced
 * ``` block — the message keeps its monospace look instead of turning into prose.
 * @param {string} chunk
 * @returns {string}
 */
export function balanceFence(chunk) {
  const fences = chunk.split(FENCE).length - 1
  if (fences % 2 === 0) return chunk
  return `${chunk}\n${FENCE}`
}
