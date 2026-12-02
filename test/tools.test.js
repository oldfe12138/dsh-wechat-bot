import assert from 'node:assert/strict'
import test from 'node:test'
import { registerWeChatTools, SEND_FILE_TOOL, sessionIdOf, toJsonSchema } from '../src/tools.js'

/** A registry that keeps whatever was registered, like the host's. */
function fakeTools() {
  const registered = []
  return {
    registered,
    register(tool) {
      registered.push(tool)
      return () => {
        const index = registered.indexOf(tool)
        if (index >= 0) registered.splice(index, 1)
      }
    },
  }
}

function harness({ conversation = 'wx-1', session = 'session-1', send } = {}) {
  const tools = fakeTools()
  const calls = []
  return {
    tools,
    calls,
    register: registerWeChatTools({
      tools,
      sessionIdOf,
      // No defineTool: exercise the local conversion, which is what a profile
      // install without @deepseek-ai/dsh-tools would use.
      defineTool: null,
      conversationOf: (sessionId) => (sessionId === session ? conversation : null),
      send: async (conversationId, rawPath, caption) => {
        calls.push({ conversationId, rawPath, caption })
        if (send) return send({ conversationId, rawPath, caption })
        return { path: 'C:\\work\\report.md', name: 'report.md', bytes: 1234 }
      },
      logger: { info: () => {}, warn: () => {} },
    }),
  }
}

test('one tool is registered with a required path and an optional caption', async () => {
  const { tools, register } = harness()
  const dispose = await register
  assert.equal(typeof dispose, 'function')
  assert.equal(tools.registered.length, 1)
  const tool = tools.registered[0]
  assert.equal(tool.name, SEND_FILE_TOOL)
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['path'])
  assert.equal(tool.parameters.properties.path.type, 'string')
  assert.equal(tool.parameters.properties.caption.type, 'string')
  assert.deepEqual(tool.output.schema.required, ['sent', 'path', 'name', 'bytes'])
  dispose()
  assert.equal(tools.registered.length, 0)
})

test('the tool maps the agent session onto the WeChat conversation', async () => {
  const { tools, calls, register } = harness({ conversation: 'wx-9', session: 'session-9' })
  await register
  const registered = tools.registered[0]
  const result = await registered.execute({ path: 'report.md', caption: '报告' }, { agent: { session: { id: 'session-9' } } })
  assert.deepEqual(result, { sent: true, path: 'C:\\work\\report.md', name: 'report.md', bytes: 1234 })
  assert.deepEqual(calls, [{ conversationId: 'wx-9', rawPath: 'report.md', caption: '报告' }])
})

test('a session that never came from WeChat never reaches the transport', async () => {
  const { register, tools, calls } = harness({ session: 'session-1' })
  await register
  const tool = tools.registered[0]
  await assert.rejects(() => tool.execute({ path: 'report.md' }, { agent: { session: { id: 'session-from-the-gui' } } }))
  assert.deepEqual(calls, [])
})

test('a failing send surfaces as a tool error, not a silent success', async () => {
  const { register, tools } = harness({
    send: () => {
      throw new Error('missing file')
    },
  })
  await register
  const tool = tools.registered[0]
  await assert.rejects(() => tool.execute({ path: 'missing.md' }, { agent: { session: { id: 'session-1' } } }), /missing file/)
})

test('without a tool registry the plugin still starts, just without the tool', async () => {
  const warnings = []
  const dispose = await registerWeChatTools({
    tools: undefined,
    sessionIdOf,
    conversationOf: () => null,
    send: async () => ({ path: '', name: '', bytes: 0 }),
    logger: { info: () => {}, warn: (message) => warnings.push(message) },
  })
  assert.equal(dispose, null)
  assert.match(warnings.join('\n'), /no tool registry/)
})

test('the shorthand becomes the JSON schema the registry expects', () => {
  const schema = toJsonSchema({ path: { type: 'string', required: true, description: 'a file' }, caption: { type: 'string' } })
  assert.deepEqual(schema, {
    type: 'object',
    additionalProperties: false,
    properties: { path: { type: 'string', description: 'a file' }, caption: { type: 'string' } },
    required: ['path'],
  })
})

test('the session id is read from whichever shape the host passes', () => {
  assert.equal(sessionIdOf({ agent: { session: { id: 'a' } } }), 'a')
  assert.equal(sessionIdOf({ agent: { sessionId: 'b' } }), 'b')
  assert.equal(sessionIdOf({ agent: { id: 'c' } }), 'c')
  assert.equal(sessionIdOf({ sessionId: 'd' }), 'd')
  assert.equal(sessionIdOf({}), undefined)
})
