/**
 * Markdown → the plain text WeChat actually renders.
 *
 * iLink delivers text items verbatim: `**bold**` shows up as literal asterisks on
 * the phone. So the reply is flattened before sending — but only lightly. Code
 * blocks keep their indentation and fences, because a half-rendered diff is worse
 * than no formatting at all.
 * @module dsh-wechat-remote/bridge/markdown
 */

/**
 * @param {string} text
 * @returns {string}
 */
export function toPlainText(text) {
  if (typeof text !== 'string' || text === '') return ''

  const segments = splitFences(text)
  return segments
    .map((segment) => (segment.code ? segment.text : flattenInline(segment.text)))
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Split on ``` fences so prose can be flattened while code is left alone.
 * @param {string} text
 * @returns {{ text: string, code: boolean }[]}
 */
export function splitFences(text) {
  /** @type {{ text: string, code: boolean }[]} */
  const segments = []
  const pattern = /```[^\n]*\n([\s\S]*?)```/g
  let lastIndex = 0
  for (;;) {
    const match = pattern.exec(text)
    if (match === null) break
    if (match.index > lastIndex) segments.push({ text: text.slice(lastIndex, match.index), code: false })
    segments.push({ text: `\`\`\`\n${match[1]}\`\`\``, code: true })
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) segments.push({ text: text.slice(lastIndex), code: false })
  return segments
}

/**
 * Flatten one prose run.
 * @param {string} text
 */
function flattenInline(text) {
  return (
    text
      // Fenced-language hints and tables are the two things that read worst as raw
      // characters on a phone; headings and bullets become plain lines.
      .replace(/^#{1,6}\s+/gm, '')
      // `[ \t]*`, never `\s*`: a greedy `\s` would eat the newline that separates
      // this line from the previous paragraph and glue two paragraphs together.
      .replace(/^[ \t]*>[ \t]?/gm, '')
      .replace(/^([ \t]*)[-*+][ \t]+/gm, '$1· ')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/__([^_\n]+)__/g, '$1')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
      .replace(/~~([^~\n]+)~~/g, '$1')
      // [label](url) → label (url): a bare URL is still tappable, a markdown link is not.
      .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '$1（$2）')
      .replace(/`([^`\n]+)`/g, '$1')
      // Horizontal rules carry no meaning in chat.
      .replace(/^[ \t]*(?:---+|___+|\*\*\*+)[ \t]*$/gm, '')
  )
}
