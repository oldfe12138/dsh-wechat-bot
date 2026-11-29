/**
 * dsh-wechat-remote — drive a DeepSeek Harness agent from personal WeChat.
 *
 * Cordis plugin entry. The shape is fixed by the loader:
 * - `name`   stable module identity,
 * - `inject` services that must exist before `apply()` runs,
 * - `Config` the schemastery schema the settings UI renders,
 * - `apply`  wiring, whose registrations are undone on unload because everything
 *   that outlives the call is created inside `ctx.effect`.
 * @module dsh-wechat-remote
 */
import { Config } from './config.js'
import { Runtime } from './runtime.js'
import { createLogger } from './state/logger.js'

export const name = 'dsh-wechat-remote'

/**
 * Services this plugin cannot work without. `agents` is the session bridge
 * (`create`/`resume`/`followup`/`cancel`); `tools` is how the agent gets
 * `wechat_send*` back into the chat.
 */
export const inject = ['agents']

export { Config }

/**
 * @param {any} ctx
 * @param {import('./config.js').Config} config
 */
export function apply(ctx, config) {
  const logger = createLogger({ host: ctx.logger })
  const runtime = new Runtime({ ctx, config, logger })

  // `ctx.effect` is the only place a long-lived resource may be opened: the
  // returned disposer runs on unload and on config reload, which is what keeps a
  // second long-poll loop from starting on top of the first.
  ctx.effect(() => {
    void runtime.start()
    return () => runtime.stop()
  })

  return runtime
}
