#!/usr/bin/env node
/**
 * Pair one WeChat account by scanning a QR code, then save the bot token.
 *
 * This is a terminal program on purpose. The scan must happen on the phone, so
 * the only thing this machine has to do is print a QR and wait; doing that from
 * the settings card would require a QR renderer in the browser and a login
 * session the host keeps alive across reloads — for no benefit.
 *
 * Usage:
 *   node bin/login.mjs [--account <id>] [--timeout <seconds>]
 * @module dsh-wechat-remote/login
 */
import { displayQRCode, startWeixinLoginWithQr, waitForWeixinLogin } from '../vendor/openclaw-weixin/auth/login-qr.js'
import { saveAccount } from '../src/state/accounts.js'
import { ACCOUNTS_DIR, STATE_ROOT } from '../src/state/paths.js'
import { SETTINGS_FILE, loadSettings, writeSettings } from '../src/state/settings.js'

const argv = process.argv.slice(2)
/** @param {string} name */
function flag(name) {
  const at = argv.indexOf(`--${name}`)
  return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
}

const timeoutSeconds = Number(flag('timeout') ?? 480)
const timeoutMs = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds * 1_000 : 480_000

/** @param {string} message */
const say = (message) => process.stdout.write(`${message}\n`)

say(`dsh-wechat-remote · 扫码绑定微信`)
say(`状态目录：${STATE_ROOT}`)
say(`凭据目录：${ACCOUNTS_DIR}`)
say('')

const started = await startWeixinLoginWithQr({ accountId: flag('account') })
if (!started.qrcodeUrl) {
  say(`无法获取二维码：${started.message}`)
  process.exit(1)
}
say(started.message ?? '用手机微信扫描以下二维码：')
say('')
await displayQRCode(started.qrcodeUrl)

const outcome = await waitForWeixinLogin({ sessionKey: started.sessionKey, timeoutMs })
if (!outcome.connected) {
  say('')
  say(outcome.alreadyConnected ? '这个微信已经绑定过本程序，无需重复扫码。' : `绑定未完成：${outcome.message}`)
  process.exit(outcome.alreadyConnected ? 0 : 1)
}

const accountId = String(outcome.accountId)
await saveAccount(accountId, { token: outcome.botToken, baseUrl: outcome.baseUrl, userId: outcome.userId })

say('')
say(`✅ 已保存账号 ${accountId}`)
say(`凭据：${ACCOUNTS_DIR}\\${accountId}.json（权限 0600）`)

// Admit the person who just scanned. Combined with an allowlist that denies by
// default, a fresh install would otherwise ignore its own owner — the most
// confusing possible first experience. They can remove themselves again; the
// config stays a plain list of wxids.
const settings = await loadSettings()
const allowed = Array.isArray(settings.allowedSenders) ? [...settings.allowedSenders] : []
if (outcome.userId && !allowed.includes(outcome.userId)) {
  allowed.push(String(outcome.userId))
  await writeSettings({ allowedSenders: allowed })
  say('')
  say(`✅ 已把你自己（${outcome.userId}）加入 allowedSenders，扫码即可直接对话。`)
} else if (allowed.length === 0) {
  say('')
  say('注意：白名单还是空的，插件会拒绝所有人。给机器人发一条消息，日志里会打印你的 wxid，')
  say(`把它填进 ${SETTINGS_FILE} 的 allowedSenders，或设一个 pairingCode。`)
}

say('')
say('然后重启 DSH，插件会开始长轮询。')
