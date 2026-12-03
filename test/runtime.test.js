import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

// The state root is resolved from `$DSH_HOME` at import time, so the variable has
// to be set before the plugin modules are loaded. A dedicated test process per
// file makes that safe.
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wechat-runtime-'))
process.env.DSH_HOME = home

const { apply } = await import('../src/index.js')
const { Config } = await import('../src/config.js')
const { isPromptAnswer } = await import('../src/runtime.js')
const { SETTINGS_FILE } = await import('../src/state/settings.js')

/**
 * Forget the settings file this profile created.
 *
 * `config.jsonc` is authoritative once it exists (that is what makes it worth commenting),
 * so a test that wants to prove what a loader-level `Config({...})` does has to start from
 * no file at all — otherwise it would be testing the seed the previous test wrote.
 */
async function forgetSettingsFile() {
  await fs.rm(SETTINGS_FILE, { force: true })
}

// Every case starts from "no file": the seed one test writes would otherwise decide what
// the next test's loader-level Config means.
test.beforeEach(forgetSettingsFile)

// The approval prompt is sent from inside the turn that is waiting for the answer, so
// its reply has to jump that conversation's queue (see `Runtime#shouldBypass`).
test('numbered and worded answers are recognised, ordinary chat is not', () => {
  for (const text of ['1', '2', ' 1 ', '1,3', '1 3', '1，3', '允许', '拒绝', 'ok', 'yes', '不允许']) {
    assert.equal(isPromptAnswer(text), true, text)
  }
  for (const text of ['', '看一下这个 bug', '帮我改一下 /ws 的输出', '/status', '1.5']) {
    assert.equal(isPromptAnswer(text), false, text)
  }
})

/**
 * A stand-in for the Cordis context: only the members this plugin touches.
 * `effect` is the one that matters — it is where a long-lived resource is opened,
 * and the disposer it returns is what a real unload would call.
 */
function fakeContext() {
  const disposers = []
  const lines = []
  const listeners = []
  const commands = []
  const tools = []
  const record = (level) => (message) => lines.push(`${level}:${message}`)
  return {
    lines,
    disposers,
    listeners,
    commands,
    tools,
    ctx: {
      logger: { info: record('info'), warn: record('warn'), error: record('error') },
      /**
       * Services are looked up late on purpose; the host registers them after `apply()`.
       * @param {string} name
       */
      get(name) {
        if (name === 'commands') {
          return {
            /** @param {any} definition */
            register(definition) {
              commands.push(definition)
              return () => {}
            },
          }
        }
        if (name === 'tools') {
          return {
            /** @param {any} definition */
            register(definition) {
              tools.push(definition)
              return () => {
                const index = tools.indexOf(definition)
                if (index >= 0) tools.splice(index, 1)
              }
            },
          }
        }
        return undefined
      },
      /** @param {() => (() => void) | void} factory */
      effect(factory) {
        const disposer = factory()
        if (typeof disposer === 'function') disposers.push(disposer)
        return () => disposer?.()
      },
      /**
       * @param {string} event
       * @param {Function} listener
       * @param {{ prepend?: boolean }} [options]
       */
      on(event, listener, options) {
        listeners.push({ event, listener, options })
        return () => {}
      },
    },
  }
}

test('apply creates the state directories and reports running', async () => {
  const { ctx } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(runtime.status().state, 'running')
  for (const dir of ['accounts', 'sync', 'logs', 'inbox']) {
    const stat = await fs.stat(path.join(home, 'dsh-wechat', dir))
    assert.ok(stat.isDirectory(), `${dir} should exist`)
  }
})

test('a disabled config mounts without claiming to be connected', async () => {
  const { ctx, lines } = fakeContext()
  const runtime = apply(ctx, Config({ enabled: false }))
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(runtime.status().enabled, false)
  assert.equal(runtime.status().account, null)
  assert.ok(lines.some((line) => line.includes('disabled')), 'the operator should be told why nothing happens')
})

test('the disposer returned by ctx.effect stops the runtime', async () => {
  const { ctx, disposers } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(disposers.length, 1, 'exactly one disposer, so a reload cannot stack loops')
  disposers[0]()
  assert.equal(runtime.status().state, 'stopped')
})

test('stopping twice is a no-op', async () => {
  const { ctx } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await runtime.stop()
  await runtime.stop()
  assert.equal(runtime.status().state, 'stopped')
})

test('the journal is written where /diag will look for it', async () => {
  const { ctx } = fakeContext()
  apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 120))

  const logDir = path.join(home, 'dsh-wechat', 'logs')
  const files = await fs.readdir(logDir)
  assert.equal(files.length, 1)
  const body = await fs.readFile(path.join(logDir, files[0]), 'utf8')
  assert.ok(body.includes('ready'))
})

// A live approval request sat in the desktop window unanswered while WeChat stayed
// silent: the host's own answerer is registered at boot and a waterfall runs in
// registration order, so an ordinary listener behind it never runs. Prepending is the
// whole fix, so it is asserted directly rather than inferred from a passing turn.
test('the interaction listeners are prepended ahead of the host answerer', async () => {
  const { ctx, listeners } = fakeContext()
  apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 50))

  const approvals = listeners.find((entry) => entry.event === 'approval/request')
  const questions = listeners.find((entry) => entry.event === 'user-questions/request')
  assert.ok(approvals !== undefined, 'the approval waterfall must be joined')
  assert.ok(questions !== undefined, 'the question waterfall must be joined')
  assert.equal(approvals.options?.prepend, true)
  assert.equal(questions.options?.prepend, true)
})

// Being in front of the host must not turn into taking other people's prompts: an
// approval that is not running inside a WeChat turn has to fall through untouched,
// or a session continued in the desktop window would wait for a phone that is idle.
test('an approval outside a WeChat turn is left to the host', async () => {
  const { ctx, listeners, lines } = fakeContext()
  apply(ctx, Config({ approvalMode: 'all' }))
  await new Promise((resolve) => setTimeout(resolve, 50))

  const approvals = listeners.find((entry) => entry.event === 'approval/request')
  const agent = { session: { id: 'session-not-ours' } }
  const outcome = await approvals.listener({ agent, toolName: 'bash' }, async () => 'host-outcome')

  assert.equal(outcome, 'host-outcome')
  assert.ok(
    lines.some((line) => line.includes('belongs to another session')),
    'the journal should say why the prompt was not claimed',
  )
})

// `approvalSurface: 'both'` restores the desktop dialog while keeping the phone prompt:
// whoever answers first decides, and the losing side is cleaned up.
test('in both mode the desktop answer wins and the phone prompt is dropped', async () => {
  const { rememberConversation } = await import('../src/state/conversations.js')
  rememberConversation('wx-both', 'session-both')
  const { ctx, listeners, lines } = fakeContext()
  const runtime = apply(ctx, Config({ approvalSurface: 'both' }))
  runtime.bridge = { isBusy: () => true }
  await new Promise((resolve) => setTimeout(resolve, 50))

  const approvals = listeners.find((entry) => entry.event === 'approval/request')
  const agent = { session: { id: 'session-both' } }
  const outcome = await approvals.listener({ agent, toolName: 'bash' }, async () => 'allowed-once')

  assert.equal(outcome, 'allowed-once')
  assert.equal(runtime.interactions.pendingFor('wx-both'), undefined, 'the phone prompt must not stay parked')
  assert.ok(lines.some((line) => line.includes('answered on the desktop')))
})
test('approvalSurface desktop never claims a prompt', async () => {
  const { rememberConversation } = await import('../src/state/conversations.js')
  rememberConversation('wx-desktop', 'session-desktop')
  const { ctx, listeners, lines } = fakeContext()
  apply(ctx, Config({ approvalMode: 'all', approvalSurface: 'desktop' }))
  await new Promise((resolve) => setTimeout(resolve, 50))

  const approvals = listeners.find((entry) => entry.event === 'approval/request')
  const agent = { session: { id: 'session-desktop' } }
  const outcome = await approvals.listener({ agent, toolName: 'bash' }, async () => 'host-outcome')

  assert.equal(outcome, 'host-outcome')
  assert.ok(lines.some((line) => line.includes('stays on the desktop')))
})

// A plugin installed from the market may never see a terminal, so pairing has to be
// reachable from the Harness UI. The command runs no model turn and its failure has to
// come back as text the user can act on, not as an exception in the composer.
test('pairing is exposed as a host command with a readable failure', async () => {
  const { ctx, commands, lines } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 50))

  const pair = commands.find((entry) => entry.name === 'wechat-pair')
  assert.ok(pair, '/wechat-pair must be registered before any account exists')
  assert.ok(lines.some((line) => line.includes('/wechat-pair')), 'the journal should say the command exists')

  runtime.pairWithWeChat = async () => {
    throw new Error('微信没有返回二维码，稍后再试。')
  }
  const failed = await pair.handler({ agent: null, rawInput: '' })
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /微信没有返回二维码/)

  runtime.pairWithWeChat = async () => ({ pngPath: 'C:\\state\\pairing\\qr-1.png', qrcodeUrl: 'https://x', seconds: 90, expiresInMs: 90000 })
  const ok = await pair.handler({ agent: null, rawInput: '' })
  assert.equal(ok.kind, 'success')
  assert.match(ok.text, /qr-1\.png/)
  assert.match(ok.text, /90 秒/)
  assert.match(ok.text, /自动换一张/)
  await runtime.stop()
})

// Without this tool the only way to hand a file over is `/send <path>`, which needs
// somebody to type it — so a chat like "把报告发我" ended in prose.
test('the file tool is registered before pairing and removed on stop', async () => {
  const { ctx, tools, lines } = fakeContext()
  const runtime = apply(ctx, Config({}))
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(tools.length, 1, 'exactly one tool, registered even with no account')
  assert.equal(tools[0].name, 'wechat_send_file')
  assert.deepEqual(tools[0].parameters.required, ['path'])
  assert.ok(lines.some((line) => line.includes('registered the wechat_send_file tool')))

  await runtime.stop()
  assert.equal(tools.length, 0, 'the disposer has to unregister the tool on unload')
})
