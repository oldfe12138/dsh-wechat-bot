import test from 'node:test'
import assert from 'node:assert/strict'
import { splitFences, toPlainText } from '../src/bridge/markdown.js'

test('emphasis and inline code lose their markers', () => {
  assert.equal(toPlainText('这是 **重点** 和 `code`，还有 *斜体*。'), '这是 重点 和 code，还有 斜体。')
  assert.equal(toPlainText('~~删除线~~'), '删除线')
  assert.equal(toPlainText('__粗__'), '粗')
})

test('headings, quotes and bullets become readable lines', () => {
  const text = '# 标题\n\n> 引用\n\n- 一\n- 二\n\n---'
  assert.equal(toPlainText(text), '标题\n\n引用\n\n· 一\n· 二')
})

test('links keep the url, because a markdown link is not tappable in chat', () => {
  assert.equal(toPlainText('看 [文档](https://example.com/a) 了解'), '看 文档（https://example.com/a） 了解')
})

test('code fences survive untouched, marker language hint removed', () => {
  const text = '跑一下：\n```js\nconst a = 1 * 2 // **不是粗体**\n```\n好了'
  const out = toPlainText(text)
  assert.match(out, /```\nconst a = 1 \* 2 \/\/ \*\*不是粗体\*\*\n```/)
  assert.match(out, /跑一下：/)
})

test('star emphasis inside code is never stripped', () => {
  const out = toPlainText('```\n*a* **b**\n```')
  assert.match(out, /\*a\* \*\*b\*\*/)
})

test('empty and non-string input are safe', () => {
  assert.equal(toPlainText(''), '')
  assert.equal(toPlainText(undefined), '')
})

test('excessive blank lines collapse, so one chunk is not a wall of gaps', () => {
  assert.equal(toPlainText('a\n\n\n\nb'), 'a\n\nb')
})

test('fences split into prose and code segments in order', () => {
  const segments = splitFences('a\n```\nb\n```\nc')
  assert.deepEqual(segments.map((segment) => segment.code), [false, true, false])
  assert.deepEqual(segments.map((segment) => segment.text), ['a\n', '```\nb\n```', '\nc'])
})
