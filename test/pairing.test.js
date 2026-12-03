import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const { createPairing, QR_TTL_MS, MAX_QR_ROUNDS, PAIRING_BUDGET_MS } = await import('../src/pairing.js')

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-pairing-'))
const silent = { info() {}, warn() {}, error() {} }

/**
 * A pairing whose WeChat side is fully scripted.
 *
 * `waits` is consumed one entry per round, so a test can say "the first code is not
 * scanned, the second one is" without touching timers.
 *
 * @param {{waits?: Array<{connected: boolean, message?: string, accountId?: string}>}} [options]
 */
function harness({ waits = [{ connected: true, accountId: 'acc_1', botToken: 'tok', baseUrl: 'https://example', userId: 'u1' }] } = {}) {
  const written = []
  const paired = []
  const warnings = []
  const started = []
  let round = 0
  const pairing = createPairing({
    startLogin: async (options) => {
      started.push(options)
      round += 1
      return { qrcodeUrl: `https://liteapp.weixin.qq.com/q/x?qrcode=${round}`, sessionKey: `sk-${round}` }
    },
    waitLogin: async ({ sessionKey }) => {
      const next = waits[Math.min(started.length, waits.length) - 1] ?? waits[waits.length - 1]
      return { ...next, botToken: next.botToken ?? 'tok', baseUrl: 'https://example', userId: next.userId ?? 'u1', sessionKey }
    },
    writeQr: async (text, file) => {
      written.push({ text, file })
      await fs.writeFile(file, 'png', 'utf8')
    },
    onPaired: async (account) => void paired.push(account),
    logger: { ...silent, warn: (message) => warnings.push(String(message)) },
    dir,
  })
  return { pairing, written, paired, warnings, started }
}

test('pairing writes a PNG and records the account once the scan lands', async () => {
  const { pairing, written, paired, started } = harness()
  const begun = await pairing.begin()
  assert.equal(written.length, 1, 'the QR is rendered to a file')
  assert.ok(begun.pngPath.startsWith(dir))
  assert.equal(started[0].force, true, 'a drawn code is always freshly fetched')
  assert.equal(written[0].text, 'https://liteapp.weixin.qq.com/q/x?qrcode=1')

  const account = await begun.accountIdPromise
  assert.equal(account.accountId, 'acc_1')
  assert.deepEqual(paired, [{ accountId: 'acc_1', token: 'tok', baseUrl: 'https://example', userId: 'u1' }])
  assert.equal(pairing.inFlight, false, 'the slot frees up once the waiter settles')
  assert.equal(pairing.qrPath, null)
})

test('calling begin again while a code is usable hands back that code instead of refusing', async () => {
  const { pairing, written } = harness()
  const first = await pairing.begin()
  const again = await pairing.begin()
  assert.equal(written.length, 1, 'nothing new was drawn')
  assert.equal(again.pngPath, first.pngPath)
  assert.equal(again.qrcodeUrl, first.qrcodeUrl)
  await first.accountIdPromise
})

test('rotate replaces the code even while the previous one still works', async () => {
  const { pairing, written } = harness()
  const first = await pairing.begin()
  const second = await pairing.begin({ rotate: true })
  assert.equal(written.length, 2, 'a second code was drawn')
  assert.notEqual(second.pngPath, first.pngPath)
  assert.match(second.qrcodeUrl, /qrcode=2$/)
  await second.accountIdPromise
  await first.accountIdPromise.catch(() => {})
})

test('an unscanned code is replaced by the next round instead of failing', async () => {
  const { pairing, written, paired } = harness({
    waits: [
      { connected: false, message: '二维码已过期' },
      { connected: true, accountId: 'acc_2', userId: 'u2' },
    ],
  })
  const begun = await pairing.begin()
  const account = await begun.accountIdPromise
  assert.equal(account.accountId, 'acc_2')
  assert.equal(written.length, 2, 'the second round rendered its own PNG')
  assert.deepEqual(paired.map((entry) => entry.accountId), ['acc_2'])
})

test('when every round goes unscanned the failure is one warning', async () => {
  const { pairing, warnings, written } = harness({ waits: [{ connected: false, message: '二维码已过期' }] })
  const begun = await pairing.begin()
  await assert.rejects(() => begun.accountIdPromise, /二维码/)
  assert.equal(written.length, MAX_QR_ROUNDS, 'it spent the whole allowance')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /pairing did not finish/)
})

test('a connected scan without credentials does not write a half account', async () => {
  const { pairing, paired } = harness({ waits: [{ connected: true, accountId: '', botToken: '' }] })
  const begun = await pairing.begin()
  await assert.rejects(() => begun.accountIdPromise, /没有返回凭据/)
  assert.deepEqual(paired, [])
})

test('the advertised lifetime matches the code WeChat actually draws', () => {
  assert.equal(QR_TTL_MS, 90_000)
  assert.ok(MAX_QR_ROUNDS * QR_TTL_MS <= PAIRING_BUDGET_MS + QR_TTL_MS)
})

test('expiresInMs counts the current round, not the whole budget', async () => {
  const { pairing } = harness({
    waits: [{ connected: false, message: '二维码已过期' }, { connected: false, message: '二维码已过期' }],
  })
  const begun = await pairing.begin()
  assert.ok(pairing.expiresInMs > 0 && pairing.expiresInMs <= QR_TTL_MS)
  await begun.accountIdPromise.catch(() => {})
})

test('cancel abandons the pending code without waiting out the rounds', async () => {
  /** @type {(value: any) => void} */
  let release
  const hanging = new Promise((resolve) => {
    release = resolve
  })
  const written = []
  const pairing = createPairing({
    startLogin: async () => ({ qrcodeUrl: 'https://liteapp.weixin.qq.com/q/x?qrcode=1', sessionKey: 'sk-1' }),
    waitLogin: () => hanging,
    writeQr: async (text, file) => {
      written.push({ text, file })
      await fs.writeFile(file, 'png', 'utf8')
    },
    logger: silent,
    dir,
  })
  const begun = await pairing.begin()
  assert.equal(pairing.cancel(), true)
  assert.equal(pairing.inFlight, false)
  assert.equal(pairing.qrPath, null)
  release({ connected: false, message: '二维码已过期' })
  await begun.accountIdPromise.catch(() => {})
  assert.equal(written.length, 1, 'cancelling does not draw more codes')
})
