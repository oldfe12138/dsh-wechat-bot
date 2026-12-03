import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

// `$DSH_HOME` is read when the paths module loads, so it has to be set first.
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-web-'))
process.env.DSH_HOME = home

const { registerWebRoutes, WEB_HEADER, WEB_PREFIX } = await import('../src/web/routes.js')
const { apply } = await import('../src/index.js')
const { Config } = await import('../src/config.js')
const { loadSettings, SETTINGS_FILE } = await import('../src/state/settings.js')

/** A response double that records what the route wrote. */
function fakeResponse() {
  const state = { status: 0, headers: {}, body: null }
  return {
    state,
    headersSent: false,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers ?? {}
      this.headersSent = true
    },
    end(body) {
      state.body = body === undefined ? null : body
    },
    json() {
      return JSON.parse(String(state.body ?? 'null'))
    },
  }
}

/** @param {object} options */
function fakeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
}

/** @param {string} method */
function request(method, { body, headers } = {}) {
  return { method, headers: { [WEB_HEADER]: '1', ...(headers ?? {}) }, body }
}

/** Let a route's promise chain run. */
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

test('the status route answers the settings page and refuses strangers', async () => {
  const webServer = fakeWebServer()
  const runtime = { webStatus: () => ({ version: '0.0.0-test', settingsFile: '/tmp/config.jsonc' }) }
  const dispose = registerWebRoutes({ webServer, runtime, logger: {} })
  assert.deepEqual(
    [...webServer.routes.keys()],
    [`${WEB_PREFIX}/status`, `${WEB_PREFIX}/qr.png`, `${WEB_PREFIX}/pair`, `${WEB_PREFIX}/logout`],
    'the page has exactly: a snapshot, the image, pairing and sign-out — no config write',
  )

  const route = webServer.routes.get(`${WEB_PREFIX}/status`)
  const ok = fakeResponse()
  route.handler(request('GET'), ok)
  await tick()
  assert.equal(ok.state.status, 200)
  assert.equal(ok.json().version, '0.0.0-test')

  const noHeader = fakeResponse()
  route.handler({ method: 'GET', headers: {} }, noHeader)
  assert.equal(noHeader.state.status, 403, 'a request without the plugin header is refused')

  const crossSite = fakeResponse()
  route.handler(request('GET', { headers: { 'sec-fetch-site': 'cross-site' } }), crossSite)
  assert.equal(crossSite.state.status, 403)

  dispose()
  assert.equal(webServer.routes.size, 0, 'the disposer removes every route, so a reload cannot collide')
})

test('pairing reports the PNG, rotates on request, and explains a failed start', async () => {
  const webServer = fakeWebServer()
  const asked = []
  let fail = false
  const runtime = {
    webQrPath: () => null,
    async webPair(options = {}) {
      asked.push(options)
      if (fail) throw new Error('微信没有返回二维码，稍后再试。')
      return { pngPath: `C:\\tmp\\qr-${asked.length}.png`, expiresInMs: 90000 }
    },
  }
  registerWebRoutes({ webServer, runtime, logger: {} })
  const route = webServer.routes.get(`${WEB_PREFIX}/pair`)

  const first = fakeResponse()
  route.handler(request('POST'), first)
  await tick()
  assert.equal(first.state.status, 200)
  assert.equal(first.json().pngPath, 'C:\\tmp\\qr-1.png')
  assert.deepEqual(asked[0], { rotate: false }, 'a plain POST keeps the code on screen')

  // The button on the page asks for a replacement, and that request has to reach the
  // runtime — refusing it was the bug this route change fixes.
  const rotated = fakeResponse()
  route.handler(request('POST', { body: { rotate: true } }), rotated)
  await tick()
  assert.equal(rotated.state.status, 200)
  assert.deepEqual(asked[1], { rotate: true })

  fail = true
  const failed = fakeResponse()
  route.handler(request('POST', { body: {} }), failed)
  await tick()
  assert.equal(failed.state.status, 409)
  assert.match(failed.json().error, /二维码/)

  const wrongMethod = fakeResponse()
  route.handler(request('GET'), wrongMethod)
  assert.equal(wrongMethod.state.status, 405)
})

test('the QR route serves the pending image and 404s without one', async () => {
  const webServer = fakeWebServer()
  const dir = path.join(home, 'pairing')
  await fs.mkdir(dir, { recursive: true })
  const png = path.join(dir, 'qr.png')
  await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

  const runtime = { webQrPath: () => png }
  registerWebRoutes({ webServer, runtime, logger: {} })
  const route = webServer.routes.get(`${WEB_PREFIX}/qr.png`)

  const found = fakeResponse()
  route.handler(request('GET'), found)
  await tick(10)
  assert.equal(found.state.status, 200)
  assert.equal(found.state.headers['content-type'], 'image/png')

  const empty = fakeResponse()
  const other = fakeWebServer()
  registerWebRoutes({ webServer: other, runtime: { webQrPath: () => null }, logger: {} })
  other.routes.get(`${WEB_PREFIX}/qr.png`).handler(request('GET'), empty)
  await tick()
  assert.equal(empty.state.status, 404)
})

test('logout is a POST that reports what it removed', async () => {
  const webServer = fakeWebServer()
  const runtime = {
    async webLogout() {
      return { paired: false, removed: 'acc-1', clearedOwners: ['a@im.wechat'] }
    },
  }
  registerWebRoutes({ webServer, runtime, logger: {} })
  const route = webServer.routes.get(`${WEB_PREFIX}/logout`)

  const ok = fakeResponse()
  route.handler(request('POST'), ok)
  await tick()
  assert.equal(ok.state.status, 200)
  assert.equal(ok.json().removed, 'acc-1')
  assert.deepEqual(ok.json().clearedOwners, ['a@im.wechat'])

  const wrongMethod = fakeResponse()
  route.handler(request('GET'), wrongMethod)
  assert.equal(wrongMethod.state.status, 405)
})

/**
 * A Cordis stand-in for the Host services this plugin looks up. `webServer` is the one
 * under test here; the rest either do not exist without a login or are static.
 */
function fakeContext() {
  const routes = new Map()
  const lines = []
  const record = (level) => (message) => lines.push(`${level}:${message}`)
  return {
    lines,
    routes,
    ctx: {
      logger: { info: record('info'), warn: record('warn'), error: record('error') },
      get(name) {
        if (name === 'webServer') {
          return {
            register(route) {
              routes.set(route.path, route)
              return () => routes.delete(route.path)
            },
          }
        }
        if (name === 'commands') return { register: () => () => {} }
        return undefined
      },
      effect(factory) {
        const disposer = factory()
        return () => disposer?.()
      },
      on() {
        return () => {}
      },
    },
  }
}

test('a running plugin serves the tab, writes a documented file, and shows no form', async () => {
  const { ctx, routes, lines } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await tick(120)

  assert.ok(routes.has(`${WEB_PREFIX}/status`), 'the settings tab needs its status route')
  assert.ok(
    lines.some((line) => line.includes('settings tab')),
    'the journal should say the tab is being served',
  )

  const status = runtime.webStatus()
  assert.equal(status.version, runtime.status().version)
  assert.equal(status.settingsFile, SETTINGS_FILE, 'the page needs the path to the commented file')
  assert.equal(status.settings, undefined, 'the page no longer renders a form for every key')

  const text = await fs.readFile(SETTINGS_FILE, 'utf8')
  assert.match(text, /config\.jsonc/, 'the file explains its own path')
  assert.match(text, /approvalMode/, 'every key is present')
  assert.match(text, /\/\/ 审批策略/, 'each key carries a Chinese note')
  assert.match(text, /allowedSenders/, 'the owner key is documented too')

  // The file round-trips: what the plugin wrote is what it reads back.
  const values = await loadSettings()
  assert.equal(values.approvalMode, 'ask')

  await runtime.stop()
  assert.equal(routes.size, 0, 'stopping removes the routes')
})

test('the allowlist keeps exactly one owner, whichever door it comes through', async () => {
  const { ctx } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await tick(120)

  await runtime.configCommand('wx-owner', 'allowedSenders a@im.wechat')
  assert.deepEqual(runtime.config.allowedSenders, ['a@im.wechat'])
  await runtime.configCommand('wx-owner', 'allowedSenders c@im.wechat，d@im.wechat')
  assert.deepEqual(runtime.config.allowedSenders, ['d@im.wechat'], 'the id typed last wins — one owner, not a list')

  const saved = await loadSettings()
  assert.deepEqual(saved.allowedSenders, ['d@im.wechat'], 'the file on disk agrees')

  await runtime.stop()
})

test('signing out deletes the credential and hands the plugin to nobody', async () => {
  const { ctx, lines } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await tick(120)

  const accounts = path.join(home, 'dsh-wechat', 'accounts')
  await fs.mkdir(accounts, { recursive: true })
  const credential = path.join(accounts, 'acc-1.json')
  await fs.writeFile(credential, JSON.stringify({ token: 't', baseUrl: 'https://x', userId: 'u' }))

  // A stand-in for the live client: `stop()` is what throws the real one away, which is
  // exactly why the account id has to be read before it.
  runtime.config.allowedSenders = ['old@im.wechat']
  runtime.client = { account: { accountId: 'acc-1' }, async stop() {} }

  const result = await runtime.webLogout()
  assert.deepEqual(result, { paired: false, removed: 'acc-1', clearedOwners: ['old@im.wechat'] })
  await assert.rejects(() => fs.stat(credential), 'the credential file is gone, so a restart cannot re-pair it')
  assert.deepEqual(runtime.config.allowedSenders, [], 'the next person to scan becomes the owner')
  assert.equal(runtime.client, null, 'signing out stops the transport')

  const saved = await loadSettings()
  assert.deepEqual(saved.allowedSenders, [], 'the file on disk agrees')
  assert.ok(lines.some((line) => line.includes('signed out acc-1')), 'the journal records the sign-out')

  await runtime.stop()
})
