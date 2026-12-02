/**
 * The default `onPaired` is the only piece of pairing the other tests stub out, and it
 * is exactly where a successful scan used to die: `saveAccount` takes
 * `(accountId, update)` while pairing hands over one object, so the credential file was
 * never written and the phone showed "scan succeeded" with nothing happening on the
 * desktop. This file keeps the real writer in the loop.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-pairing-home-'))
process.env.DSH_HOME = home

const { createPairing } = await import('../src/pairing.js')
const { accountFile } = await import('../src/state/paths.js')

test('a scan lands as a credential file on disk', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-pairing-qr-'))
  const pairing = createPairing({
    startLogin: async () => ({ qrcodeUrl: 'https://liteapp.weixin.qq.com/q/x?qrcode=y', sessionKey: 'sk' }),
    waitLogin: async () => ({
      connected: true,
      accountId: 'acc-real@im.bot',
      botToken: 'tok-real',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      userId: 'owner@im.wechat',
    }),
    writeQr: async (_text, file) => fs.writeFile(file, 'png'),
    logger: { info() {}, warn() {}, error() {} },
    dir,
  })

  const begun = await pairing.begin()
  const paired = await begun.accountIdPromise

  assert.equal(paired.accountId, 'acc-real@im.bot')
  const saved = JSON.parse(await fs.readFile(accountFile('acc-real@im.bot'), 'utf8'))
  assert.equal(saved.token, 'tok-real')
  assert.equal(saved.userId, 'owner@im.wechat')
  assert.equal(saved.baseUrl, 'https://ilinkai.weixin.qq.com')
})
