import test from 'node:test'
import assert from 'node:assert/strict'
import { chunkText, balanceFence } from '../src/bridge/chunker.js'

test('short text stays one chunk', () => {
  assert.deepEqual(chunkText('hello', 100), ['hello'])
})

test('empty text produces no chunks', () => {
  assert.deepEqual(chunkText('   \n ', 100), [])
})

test('long text is split on paragraph boundaries and stays under the limit', () => {
  const paragraph = 'a'.repeat(40)
  const text = Array.from({ length: 10 }, () => paragraph).join('\n\n')
  const chunks = chunkText(text, 100)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) assert.ok(chunk.length <= 100, `chunk too long: ${chunk.length}`)
  assert.equal(chunks.join('\n\n').replace(/\s+/g, ''), text.replace(/\s+/g, ''))
})

test('a single unbroken run is cut at the limit rather than dropped', () => {
  const chunks = chunkText('x'.repeat(250), 100)
  assert.equal(chunks.length, 3)
  assert.equal(chunks.join('').length, 250)
})

test('a cut code fence is closed so the bubble stays monospace', () => {
  assert.equal(balanceFence('```js\nconsole.log(1)'), '```js\nconsole.log(1)\n```')
  assert.equal(balanceFence('```js\nx\n```'), '```js\nx\n```')
})
