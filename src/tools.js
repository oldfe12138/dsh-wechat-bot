/**
 * The model-facing half of file delivery.
 *
 * `/send <path>` only works while somebody types a command, which means a chat
 * like "把那份报告发我" used to end in prose. This registers a tool so the agent
 * can hand over the file it just produced.
 *
 * The host ships `defineTool` in `@deepseek-ai/dsh-tools`, but a plugin installed
 * into a profile cannot count on resolving it (it lives in the app bundle). So the
 * definition is written in the host's shorthand and converted here when the
 * helper is missing: the registry only needs a plain descriptor.
 */

/** Public tool name, also used by the docs and tests. */
export const SEND_FILE_TOOL = 'wechat_send_file'

/**
 * Load `defineTool` from the host, or null when this copy cannot see it.
 * @param {{ warn?: Function }} [logger]
 * @returns {Promise<Function | null>}
 */
export async function loadDefineTool(logger) {
  try {
    const module = await import('@deepseek-ai/dsh-tools')
    if (typeof module.defineTool === 'function') return module.defineTool
  } catch (error) {
    logger?.info?.(`converting the wechat_send_file definition locally: @deepseek-ai/dsh-tools is not resolvable (${String(error?.message ?? error)})`)
    return null
  }
  logger?.info?.('converting the wechat_send_file definition locally: @deepseek-ai/dsh-tools exposes no defineTool')
  return null
}

/**
 * Turn the host's shorthand into the JSON schema the registry hands to the model.
 *
 * `{ path: { type: 'string', required: true } }` becomes
 * `{ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }`.
 * Nested `items`/`properties` are converted the same way, which covers every shape
 * this plugin uses.
 * @param {Record<string, any>} spec
 * @returns {Record<string, any>}
 */
export function toJsonSchema(spec) {
  if (spec === null || typeof spec !== 'object') return spec
  if (spec.type !== undefined || spec.oneOf !== undefined || spec.enum !== undefined) {
    const copy = { ...spec }
    delete copy.required
    if (copy.items !== undefined) copy.items = toJsonSchema(copy.items)
    if (copy.properties !== undefined) {
      const nested = toJsonSchema({ properties: copy.properties })
      copy.properties = nested.properties
      if (nested.required !== undefined) copy.required = nested.required
    }
    return copy
  }
  const properties = {}
  const required = []
  for (const [key, value] of Object.entries(spec)) {
    properties[key] = toJsonSchema(value)
    if (value?.required === true) required.push(key)
  }
  const schema = { type: 'object', additionalProperties: false, properties }
  if (required.length > 0) schema.required = required
  return schema
}

/**
 * The definition, in the host's shorthand.
 * @param {{ conversationOf: (sessionId: string | undefined) => string | null, send: Function, sessionIdOf: Function }} options
 */
function describeTool({ conversationOf, send, sessionIdOf }) {
  return {
    name: SEND_FILE_TOOL,
    description:
      'Send a file from this machine to the WeChat chat that is talking to you. Use it whenever the user asks for the actual file — a report, a script, a picture, an archive — instead of describing where it lives. Limits: 25 MB per file; relative paths resolve against the chat workspace.',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Path of an existing regular file. Relative paths resolve against the chat workspace, e.g. "report.md" or ".wechat-outbox/2026-12-02-221500-01.js".',
      },
      caption: {
        type: 'string',
        description: 'Optional one-line note shown above the file in WeChat.',
      },
    },
    output: {
      // `defineTool` compiles this as a *value* schema: it needs a root `type`
      // and it rejects `required` (the value DSL has no per-field requiredness).
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sent: { type: 'boolean' },
          path: { type: 'string' },
          name: { type: 'string' },
          bytes: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Sent ${value.name} (${value.bytes} bytes) to WeChat` }],
    },
    async execute(args, exec) {
      const conversationId = conversationOf(sessionIdOf(exec))
      if (conversationId === null) throw new Error('这个会话不是从微信发起的，没有可以发送的微信会话。')
      const sent = await send(conversationId, args.path, args.caption)
      return { sent: true, path: sent.path, name: sent.name, bytes: sent.bytes }
    },
  }
}

/**
 * Register `wechat_send_file` on the host tool registry.
 * @param {{ tools?: { register: Function }, sessionIdOf: Function, conversationOf: Function, send: Function, defineTool?: Function | null, logger?: { info?: Function, warn?: Function } }} options
 * @returns {Promise<(() => void) | null>} disposer, or null when there is no registry
 */
export async function registerWeChatTools({ tools, sessionIdOf, conversationOf, send, defineTool, logger }) {
  if (!tools || typeof tools.register !== 'function') {
    logger?.warn?.('wechat_send_file is unavailable: this host exposes no tool registry')
    return null
  }
  const define = defineTool === undefined ? await loadDefineTool(logger) : defineTool
  const spec = describeTool({ conversationOf, send, sessionIdOf })
  const tool =
    typeof define === 'function'
      ? define(spec)
      : {
          name: spec.name,
          description: spec.description,
          parameters: toJsonSchema(spec.parameters),
          output: { schema: spec.output.schema, render: spec.output.render },
          execute: spec.execute,
        }
  let dispose
  try {
    dispose = tools.register(tool)
  } catch (error) {
    // A registry that rejects our schema must not take the whole plugin down:
    // pairing, chat and /send keep working without the tool.
    logger?.warn?.(`could not register the ${SEND_FILE_TOOL} tool: ${String(error?.message ?? error)}`)
    return null
  }
  logger?.info?.(`registered the ${SEND_FILE_TOOL} tool`)
  return typeof dispose === 'function' ? dispose : () => {}
}

/**
 * Pull the session id out of whatever shape the host hands a tool.
 * @param {any} exec
 * @returns {string | undefined}
 */
export function sessionIdOf(exec) {
  const agent = exec?.agent
  return agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? exec?.sessionId ?? undefined
}
