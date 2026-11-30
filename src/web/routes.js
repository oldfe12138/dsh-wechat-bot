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

/** Body limit for the small JSON payloads we accept; anything larger is a bug. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * Publish the plugin's state to the settings page in the web GUI.
 *
 * The page needs three things the slash commands already do — pairing, a status snapshot,
 * and config writes — so each route is a thin wrapper over the same runtime methods
 * `/wechat-pair`, `/diag` and `/config` call. Nothing here talks to WeChat itself.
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
      sendJson(res, 404, { error: '没有等待扫码的二维码，先在页面上点「生成二维码」。' })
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
      const started = await runtime.webPair()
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

  add('config', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'POST only' })
      return
    }
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: messageOf(error) })
      return
    }
    try {
      const result = await runtime.webConfigure(body?.key, body?.value)
      sendJson(res, 200, { ok: true, ...result })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: messageOf(error) })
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
function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Read a small JSON body. Test doubles may hand the payload over directly, which keeps the
 * tests free of stream plumbing.
 *
 * @param {any} req
 * @returns {Promise<any>}
 */
async function readJson(req) {
  if (typeof req.body === 'string') return parseBody(req.body)
  if (req.body !== undefined) return req.body
  if (typeof req.on !== 'function') return {}
  const chunks = []
  let size = 0
  await new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体太大'))
        req.destroy?.()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', resolve)
    req.on('error', reject)
  })
  return parseBody(Buffer.concat(chunks).toString('utf8'))
}

/** @param {string} text */
function parseBody(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return {}
  try {
    return JSON.parse(trimmed)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Absolute path of the state directory, exported for tests that assert on it. */
export function webRoutePath(name) {
  return path.posix.join(WEB_PREFIX, name)
}
