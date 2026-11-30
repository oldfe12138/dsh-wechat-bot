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

test('the status route answers the settings page and refuses strangers', async () => {
  const webServer = fakeWebServer()
  const runtime = { webStatus: () => ({ version: '0.0.0-test', settings: [] }) }
  const dispose = registerWebRoutes({ webServer, runtime, logger: {} })
  assert.deepEqual([...webServer.routes.keys()], [`${WEB_PREFIX}/status`, `${WEB_PREFIX}/qr.png`, `${WEB_PREFIX}/pair`, `${WEB_PREFIX}/logout`, `${WEB_PREFIX}/config`])

  const route = webServer.routes.get(`${WEB_PREFIX}/status`)
  const ok = fakeResponse()
  route.handler(request('GET'), ok)
  await new Promise((resolve) => setTimeout(resolve, 0))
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

test('pairing reports the PNG or the reason it did not start', async () => {
  const webServer = fakeWebServer()
  let calls = 0
  const runtime = {
    webQrPath: () => null,
    async webPair() {
      calls += 1
      if (calls === 1) return { pngPath: 'C:\\tmp\\qr.png', expiresInMs: 480000 }
      throw new Error('已经有一个二维码在等扫码了')
    },
  }
  registerWebRoutes({ webServer, runtime, logger: {} })
  const route = webServer.routes.get(`${WEB_PREFIX}/pair`)

  const first = fakeResponse()
  route.handler(request('POST'), first)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(first.state.status, 200)
  assert.equal(first.json().pngPath, 'C:\\tmp\\qr.png')

  const second = fakeResponse()
  route.handler(request('POST'), second)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(second.state.status, 409)
  assert.match(second.json().error, /二维码/)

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
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(found.state.status, 200)
  assert.equal(found.state.headers['content-type'], 'image/png')

  const empty = fakeResponse()
  const other = fakeWebServer()
  registerWebRoutes({ webServer: other, runtime: { webQrPath: () => null }, logger: {} })
  other.routes.get(`${WEB_PREFIX}/qr.png`).handler(request('GET'), empty)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(empty.state.status, 404)
})

test('config writes go through the runtime and report failures as 400', async () => {
  const webServer = fakeWebServer()
  const saved = []
  const runtime = {
    async webConfigure(key, value) {
      if (key === 'bogus') throw new Error('没有「bogus」这个配置项')
      saved.push({ key, value })
      return { key, value, live: true }
    },
  }
  registerWebRoutes({ webServer, runtime, logger: {} })
  const route = webServer.routes.get(`${WEB_PREFIX}/config`)

  const ok = fakeResponse()
  route.handler(request('POST', { body: JSON.stringify({ key: 'maxMessageLength', value: 900 }) }), ok)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(ok.state.status, 200)
  assert.deepEqual(saved, [{ key: 'maxMessageLength', value: 900 }])

  const refused = fakeResponse()
  route.handler(request('POST', { body: JSON.stringify({ key: 'bogus', value: 1 }) }), refused)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(refused.state.status, 400)
  assert.match(refused.json().error, /bogus/)

  const malformed = fakeResponse()
  route.handler(request('POST', { body: '{not json' }), malformed)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(malformed.state.status, 400)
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

test('a running plugin serves the tab and reflects config writes', async () => {
  const { ctx, routes, lines } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 120))

  assert.ok(routes.has(`${WEB_PREFIX}/status`), 'the settings tab needs its status route')
  assert.ok(
    lines.some((line) => line.includes('settings tab')),
    'the journal should say the tab is being served',
  )

  const status = runtime.webStatus()
  assert.equal(status.version, runtime.status().version)
  const keys = status.settings.map((setting) => setting.key)
  assert.ok(keys.includes('approvalMode'))
  const mode = status.settings.find((setting) => setting.key === 'approvalMode')
  assert.deepEqual(mode.options, ['ask', 'allow-readonly', 'all'], 'a union is rendered as a dropdown')
  assert.equal(mode.live, true)

  const result = await runtime.webConfigure('maxMessageLength', 900)
  assert.equal(result.value, 900)
  assert.equal(runtime.config.maxMessageLength, 900)
  const saved = JSON.parse(await fs.readFile(path.join(home, 'dsh-wechat', 'config.json'), 'utf8'))
  assert.equal(saved.maxMessageLength, 900, 'the write reaches the same file /config writes')

  await assert.rejects(() => runtime.webConfigure('nope', 1), /没有/)
  await assert.rejects(() => runtime.webConfigure('approvalMode', 'sometimes'), /approvalMode/)

  await runtime.stop()
  assert.equal(routes.size, 0, 'stopping removes the routes')
})

test('hiddenSettings keeps a key off the page without disabling it', async () => {
  const { ctx } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 120))

  const result = await runtime.webConfigure('hiddenSettings', ['enabled', 'pairingCode'])
  assert.deepEqual(result.value, ['enabled', 'pairingCode'], 'an array is accepted from the page or /config')

  const status = runtime.webStatus()
  const keys = status.settings.map((setting) => setting.key)
  assert.ok(!keys.includes('enabled'), 'a hidden key must not be rendered')
  assert.ok(!keys.includes('pairingCode'))
  assert.ok(keys.includes('approvalMode'), 'everything else stays')
  assert.deepEqual(status.hiddenSettings, ['enabled', 'pairingCode'])

  // Hiding is presentation only: the value is still in the config and still writable.
  assert.equal(runtime.config.enabled, true)
  await runtime.webConfigure('enabled', false)
  assert.equal(runtime.config.enabled, false)

  const text = await runtime.configCommand('wx-hidden', '')
  assert.match(text, /enabled = .*设置页已隐藏/)
  assert.ok(!/approvalMode = .*设置页已隐藏/.test(text), 'only the hidden ones are marked')

  await runtime.stop()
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
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(ok.state.status, 200)
  assert.equal(ok.json().removed, 'acc-1')
  assert.deepEqual(ok.json().clearedOwners, ['a@im.wechat'])

  const wrongMethod = fakeResponse()
  route.handler(request('GET'), wrongMethod)
  assert.equal(wrongMethod.state.status, 405)
})

test('the allowlist keeps exactly one owner, whichever door it comes through', async () => {
  const { ctx } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 120))

  const result = await runtime.webConfigure('allowedSenders', ['a@im.wechat', 'b@im.wechat'])
  assert.deepEqual(result.value, ['b@im.wechat'], 'the id typed last wins')
  assert.deepEqual(runtime.config.allowedSenders, ['b@im.wechat'])

  await runtime.configCommand('wx-owner', 'allowedSenders c@im.wechat，d@im.wechat')
  assert.deepEqual(runtime.config.allowedSenders, ['d@im.wechat'], '/config clamps too')

  await runtime.stop()
})

test('signing out deletes the credential and hands the plugin to nobody', async () => {
  const { ctx, lines } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 120))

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

  const saved = JSON.parse(await fs.readFile(path.join(home, 'dsh-wechat', 'config.json'), 'utf8'))
  assert.deepEqual(saved.allowedSenders, [], 'the file on disk agrees')
  assert.ok(lines.some((line) => line.includes('signed out acc-1')), 'the journal records the sign-out')

  await runtime.stop()
})
