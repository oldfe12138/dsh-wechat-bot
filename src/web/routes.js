import fs from 'node:fs/promises'
import path from 'node:path'

/** Every route this plugin owns lives under this prefix on the Host's web server. */
export const WEB_PREFIX = '/dsh-wechat'

/**
 * The one request header the settings page sets.
 *
 * The GUI is served from the same origin as these routes, but "same origin" is not the
 * same thing as "same site": any other page in the browser could POST to `127.0.0.1`
 * without this header. A custom header forces a CORS preflight for cross-site callers, and
 * these routes answer no preflight, so a hostile page cannot reach a write.
 */
export const WEB_HEADER = 'x-dsh-wechat'

/**
 * Publish the plugin's state to the settings page in the web GUI.
 *
 * The page only shows the QR and the account, so the routes are: a status snapshot, the QR
 * image, "start a pairing", and "sign out". Configuration is not here on purpose — it lives
 * in a commented `config.jsonc`, and the page links to it instead of re-implementing a form.
 * Nothing here talks to WeChat itself.
 *
 * @param {object} options
 * @param {{ register: (route: { kind: string, path: string, handler: (req: any, res: any) => void }) => (() => void) | undefined }} options.webServer
 * @param {import('../runtime.js').Runtime} options.runtime
 * @param {{ warn?: Function, error?: Function }} options.logger
 * @returns {() => void} disposer removing every route
 */
export function registerWebRoutes({ webServer, runtime, logger }) {
  /** @type {(() => void)[]} */
  const disposers = []
  const add = (pathname, handler) => {
    const dispose = webServer.register({
      kind: 'exact',
      path: `${WEB_PREFIX}/${pathname}`,
      handler: guard(handler, logger),
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  add('status', async (req, res) => {
    sendJson(res, 200, runtime.webStatus())
  })

  add('qr.png', async (req, res) => {
    const file = runtime.webQrPath()
    if (file === null) {
      sendJson(res, 404, { error: '还没有二维码：页面会自动生成一张，稍等一下再刷新。' })
      return
    }
    const bytes = await fs.readFile(file)
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(bytes.length),
      'cache-control': 'no-store',
    })
    res.end(bytes)
  })

  add('pair', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'POST only' })
      return
    }
    try {
      // `{"rotate": true}` asks for a fresh code even when the current one still works —
      // that is what the button on the page sends. A plain body keeps the code on screen.
      const body = await readJson(req)
      const started = await runtime.webPair({ rotate: body?.rotate === true })
      sendJson(res, 200, { ok: true, pngPath: started.pngPath, expiresInMs: started.expiresInMs })
    } catch (error) {
      sendJson(res, 409, { ok: false, error: messageOf(error) })
    }
  })

  add('logout', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'POST only' })
      return
    }
    try {
      const result = await runtime.webLogout()
      sendJson(res, 200, { ok: true, ...result })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: messageOf(error) })
    }
  })

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch (error) {
        logger.warn?.(`could not remove a web route: ${messageOf(error)}`)
      }
    }
  }
}

/**
 * Reject strangers before the handler runs, and turn a handler crash into a 500 instead of
 * an unhandled rejection inside the Host's request lifecycle.
 *
 * @param {(req: any, res: any) => Promise<void>} handler
 * @param {{ warn?: Function, error?: Function }} logger
 */
function guard(handler, logger) {
  return (req, res) => {
    if (req?.headers?.[WEB_HEADER] !== '1') {
      sendJson(res, 403, { error: 'this route only answers the DSH settings page' })
      return
    }
    const site = req?.headers?.['sec-fetch-site']
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      sendJson(res, 403, { error: 'cross-site requests are refused' })
      return
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      logger.warn?.(`web route failed: ${messageOf(error)}`)
      if (res.headersSent !== true) sendJson(res, 500, { error: messageOf(error) })
      else res.end?.()
    })
  }
}

/** @param {any} res @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** The only write body this plugin accepts is `{rotate?: boolean}`, so keep it tiny. */
const MAX_BODY_BYTES = 4 * 1024

/**
 * Read a small JSON body, tolerating an empty one.
 *
 * A `POST` from the page always sends `{}` or `{"rotate":true}`; an empty body is treated
 * as `{}` because a caller that just wants a QR should not have to invent a payload.
 *
 * @param {any} req
 * @returns {Promise<any>}
 */
async function readJson(req) {
  if (req?.body !== undefined) return req.body
  // A plain object stands in for the request in tests, and a caller that only wants a code
  // has nothing to send — both mean "no options".
  if (typeof req?.[Symbol.asyncIterator] !== 'function') return {}
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体太大')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('请求体不是合法的 JSON')
  }
}

/** Absolute path of the state directory, exported for tests that assert on it. */
export function webRoutePath(name) {
  return path.posix.join(WEB_PREFIX, name)
}
