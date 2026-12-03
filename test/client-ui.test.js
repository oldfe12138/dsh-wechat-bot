import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const BUNDLE = path.join(import.meta.dirname, '..', 'src', 'client', 'client.js')

/**
 * The client bundle is served to the browser exactly as it sits on disk: it is not built,
 * bundled or transpiled. That makes "does it still parse and register the tab" a real test
 * rather than a formality — a syntax error here would break the whole settings page.
 */
function loadBundle() {
  const source = fs.readFileSync(BUNDLE, 'utf8')
  /** @type {{id: string, factory: Function} | null} */
  let captured = null
  const window = {
    __ModuleLoader__: {
      load(entry) {
        captured = entry
      },
    },
  }
  // A tiny React stand-in: the factory only stores it, so the components never run here.
  const react = {
    createElement() {
      return null
    },
    useState(initial) {
      return [initial, () => {}]
    },
    useEffect() {},
    useCallback(fn) {
      return fn
    },
  }
  const require = (name) => {
    if (name === 'react') return react
    throw new Error(`the bundle must not require ${name}`)
  }
  const sandbox = {
    window,
    navigator: undefined,
    fetch: () => Promise.reject(new Error('no network in this test')),
    setInterval,
    clearInterval,
    Date,
    JSON,
    Array,
    String,
    Number,
    Boolean,
    Object,
    Math,
    Error,
  }
  vm.runInNewContext(source, sandbox)
  assert.ok(captured !== null, 'the bundle must register itself with the module loader')
  return { entry: captured, exports: captured.factory(require) }
}

test('the client bundle parses and registers itself under the package name', () => {
  const { entry, exports: face } = loadBundle()
  assert.equal(entry.id, 'dsh-wechat-remote')
  // The array comes from the sandbox realm, so compare its contents rather than its
  // prototype: `deepStrictEqual` would fail on the foreign Array constructor.
  assert.deepEqual(Array.from(face.inject), ['slots'])
  assert.equal(typeof face.apply, 'function')
})

test('applying the client bundle claims the settings tab', () => {
  const { exports: face } = loadBundle()
  const registered = []
  const ctx = {
    slots: {
      inject(name, callback) {
        assert.equal(name, 'settings.section')
        return callback()
      },
      register(meta, component) {
        registered.push({ meta, component })
        return () => {}
      },
    },
  }
  face.apply(ctx)
  assert.equal(registered.length, 1)
  const [{ meta, component }] = registered
  assert.equal(meta.name, 'settings.section')
  assert.equal(meta.id, 'dsh-wechat-remote-settings')
  assert.equal(meta.order, 22)
  assert.equal(typeof component, 'function')
  // No `navigator` in this sandbox, so the page defaults to Chinese.
  assert.equal(meta.label(), '微信')
})

test('the bundle talks to the routes the host actually serves', () => {
  const source = fs.readFileSync(BUNDLE, 'utf8')
  for (const route of ['/dsh-wechat/status', '/dsh-wechat/pair', '/dsh-wechat/qr.png', '/dsh-wechat/logout']) {
    assert.ok(source.includes(route), `the page should call ${route}`)
  }
  assert.ok(source.includes('x-dsh-wechat'), 'every request carries the header the routes require')
  assert.equal(source.includes('/dsh-wechat/config'), false, 'configuration is a file now, so nothing posts to /config')
})

test('the QR pixels come through fetch, because an <img src> cannot send the guard header', () => {
  const source = fs.readFileSync(BUNDLE, 'utf8')
  assert.ok(source.includes('function useQrImage('), 'the page needs a QR loader of its own')
  const loader = source.slice(source.indexOf('function useQrImage('))
  assert.ok(loader.includes('`/dsh-wechat/qr.png?ts=${encodeURIComponent(qrPath)}`'), 'the loader asks the route')
  assert.ok(loader.includes('"x-dsh-wechat": "1"'), 'the loader sends the header the route requires')
  assert.ok(loader.includes('URL.createObjectURL(blob)'), 'the response becomes a blob URL')
  assert.ok(loader.includes('URL.revokeObjectURL(objectUrl)'), 'and the blob URL is released')
  // The <img> must never point at the guarded route directly again: that is what rendered
  // an empty box in 0.4.1 (the request arrived without the header and got a 403).
  assert.equal(/h\("img",\s*\{\s*src:\s*`\/dsh-wechat\/qr\.png/.test(source), false)
})

test('the page points at the commented file instead of rendering a form', () => {
  const source = fs.readFileSync(BUNDLE, 'utf8')
  assert.ok(source.includes('function ConfigFileCard('), 'one card names the file')
  assert.ok(source.includes('status.settingsFile'), 'the path comes from the host, not from a guess')
  assert.ok(source.includes('config.jsonc'), 'the file name is spelled out')
  assert.ok(source.includes('/config'), 'the chat command is still offered as the alternative')
  // The 27-field form is gone on purpose: half the keys need a sentence, and a form cannot
  // carry one. Comments in the file do.
  assert.equal(source.includes('function SettingField('), false, 'no per-key form controls')
  assert.equal(source.includes('function OwnerCard('), false, 'the owner is set by scanning, not by typing')
  assert.equal(source.includes('settings.map('), false, 'the settings grid is gone')
})

test('the page offers a way to sign out', () => {
  const source = fs.readFileSync(BUNDLE, 'utf8')
  assert.ok(source.includes('t("退出登录", "sign out")'), 'the status card needs a sign-out button')
  assert.ok(source.includes('api("/dsh-wechat/logout", {})'), 'signing out must reach the route that deletes the credential')
  assert.ok(source.includes('window.confirm('), 'signing out asks first, because it deletes the credential')
  assert.ok(source.includes('onLogout: logout'), 'the page wires the button to the handler')
  const routes = source.slice(source.indexOf('function StatusCard('))
  assert.ok(routes.includes('onLogout'), 'the status card receives the handler')
})

test('opening the tab asks for a QR by itself, and renews an expired one', () => {
  const source = fs.readFileSync(BUNDLE, 'utf8')
  // The mount effect posts /pair without a click; the throttle keeps a failing host from
  // being hammered while a code is still pending.
  const effect = source.slice(source.indexOf('const autoAt = React.useRef(0)'))
  assert.ok(effect.includes('api("/dsh-wechat/pair", {})'), 'the page must pair on open')
  // The renewal keys off the countdown, not `inFlight`: the host keeps one pairing alive
  // across rotations, so a code that ran out is exactly the case that needs a new one.
  assert.ok(effect.includes('Number(pairing.expiresInMs) > 0'), 'a usable code is left alone')
  assert.ok(effect.includes('status.account !== null'), 'stop pairing once an account is bound')
  assert.ok(effect.includes('< 5000'), 'a failed attempt must not loop')
  assert.ok(source.includes('{ rotate: true }'), 'the button asks for a replacement')
  // The image is keyed by the served file, so a 2s poll does not reload (and flicker) the
  // same PNG; a new code changes qrPath and the image refreshes with it.
  assert.ok(source.includes('useQrImage(pairing.inFlight ? pairing.qrPath : null)'))
})
