import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const { createPairing, QR_TTL_MS } = await import('../src/pairing.js')

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-pairing-'))
const silent = { info() {}, warn() {}, error() {} }

/** @param {{connected?: boolean, message?: string}} [result] */
function harness(result = { connected: true, accountId: 'acc_1', botToken: 'tok', baseUrl: 'https://example', userId: 'u1' }) {
  const written = []
  const paired = []
  const warnings = []
  const pairing = createPairing({
    startLogin: async () => ({ qrcodeUrl: 'https://liteapp.weixin.qq.com/q/x?qrcode=y', sessionKey: 'sk-1' }),
    waitLogin: async () => result,
    writeQr: async (text, file) => {
      written.push({ text, file })
      await fs.writeFile(file, 'png', 'utf8')
    },
    onPaired: async (account) => void paired.push(account),
    logger: { ...silent, warn: (message) => warnings.push(String(message)) },
    dir,
  })
  return { pairing, written, paired, warnings }
}

test('pairing writes a PNG and records the account once the scan lands', async () => {
  const { pairing, written, paired } = harness()
  const begun = await pairing.begin()
  assert.equal(written.length, 1, 'the QR is rendered to a file')
  assert.ok(begun.pngPath.startsWith(dir))
  assert.match(path.basename(begun.pngPath), /^qr-\d{4}-\d{2}-\d{2}-\d{6}\.png$/)
  assert.equal(written[0].text, 'https://liteapp.weixin.qq.com/q/x?qrcode=y')

  const account = await begun.accountIdPromise
  assert.equal(account.accountId, 'acc_1')
  assert.deepEqual(paired, [{ accountId: 'acc_1', token: 'tok', baseUrl: 'https://example', userId: 'u1' }])
  assert.equal(pairing.inFlight, false, 'the slot frees up once the waiter settles')
})

test('a second /wechat-pair while one is waiting is refused with words a person can act on', async () => {
  const { pairing } = harness({
    connected: true,
    accountId: 'acc_2',
    botToken: 'tok',
    baseUrl: 'https://example',
    userId: 'u2',
  })
  const first = await pairing.begin()
  await assert.rejects(() => pairing.begin(), /已经有一个二维码/)
  await first.accountIdPromise
})

test('an expired scan becomes a warning, not an unhandled rejection', async () => {
  const { pairing, warnings } = harness({ connected: false, message: '二维码已过期' })
  const begun = await pairing.begin()
  await assert.rejects(() => begun.accountIdPromise, /二维码已过期/)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pairing.inFlight, false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /pairing did not finish: 二维码已过期/)
})

test('a connected scan without credentials does not write a half account', async () => {
  const { pairing, paired } = harness({ connected: true, accountId: '', botToken: '' })
  const begun = await pairing.begin()
  await assert.rejects(() => begun.accountIdPromise, /没有返回凭据/)
  assert.deepEqual(paired, [])
})

test('the QR lifetime is short enough to be safe and long enough to scan', () => {
  assert.equal(QR_TTL_MS, 8 * 60_000)
})
