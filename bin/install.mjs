#!/usr/bin/env node
/**
 * Install this plugin into a DSH profile.
 *
 * A DSH bundle is two things: a package that resolves from the profile, and an
 * entry in `dsh.profile.bundles` so the loader applies the package's
 * `cordis.patch.yml` as a patch layer. `dsh plugin add` only does the first half
 * (it runs pnpm), which is why a package added that way never mounts — and why
 * this script exists instead of a one-line shell alias.
 *
 * There is a second, sharper hazard. If the profile's own `cordis.patch.yml`
 * also carries a manual `- insert:` row for this plugin, DSH applies both layers
 * and the plugin mounts twice: two long-poll loops against one WeChat account,
 * every message consumed twice, every reply sent twice. An `insert:` without a
 * top-level `id` appends rather than overrides, so even an identical row
 * duplicates. This script therefore *removes* such a row instead of writing one,
 * and the settings live in the plugin's own state file where no reinstall can
 * clobber them.
 *
 * Usage:
 *   node bin/install.mjs [--profile <name>] [--uninstall]
 *
 * `--profile` defaults to `$DSH_PROFILE` or `desktop`, the profile the Electron
 * app boots.
 * @module dsh-wechat-remote/install
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PKG_NAME = 'dsh-wechat-remote'
const ROW_ID = 'dsh-wechat-remote'

const argv = process.argv.slice(2)
/** @param {string} name */
function flag(name) {
  const at = argv.indexOf(`--${name}`)
  return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
}

const uninstall = argv.includes('--uninstall')
const sourceRoot = path.resolve(import.meta.dirname, '..')
const profileName = flag('profile') ?? process.env.DSH_PROFILE ?? 'desktop'
const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const profileDir = path.join(dshHome, 'profiles', profileName)
const profilePkgPath = path.join(profileDir, 'package.json')
const profilePatchPath = path.join(profileDir, 'cordis.patch.yml')
const targetDir = path.join(profileDir, 'node_modules', PKG_NAME)

/** @param {string} message */
function fail(message) {
  process.stderr.write(`dsh-wechat-remote install: ${message}\n`)
  process.exit(1)
}

/** @param {string} message */
function log(message) {
  process.stdout.write(`${message}\n`)
}

if (!fs.existsSync(profileDir)) fail(`profile not found: ${profileDir}`)
if (!fs.existsSync(profilePkgPath)) fail(`profile has no package.json: ${profilePkgPath}`)

// ------------------------------------------------------------------ uninstall --

if (uninstall) {
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true })
    log(`removed ${targetDir}`)
  }
  const pkg = JSON.parse(fs.readFileSync(profilePkgPath, 'utf8'))
  const bundles = pkg.dsh?.profile?.bundles
  if (Array.isArray(bundles) && bundles.includes(PKG_NAME)) {
    pkg.dsh.profile.bundles = bundles.filter((/** @type {string} */ name) => name !== PKG_NAME)
    fs.writeFileSync(profilePkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
    log(`removed ${PKG_NAME} from dsh.profile.bundles`)
  }
  log(`\n已卸载。微信凭据和设置仍留在 ${path.join(dshHome, 'dsh-wechat')}（要彻底清除就删掉这个目录），然后重启 DSH。`)
  process.exit(0)
}

// -------------------------------------------------------------------- install --

// 1. Copy the files the host reads. Everything, not a filtered list: a missing
//    `cordis.patch.yml` fails silently (the bundle simply never mounts), and a
//    missing `src/client/client.js` breaks the settings card while the backend
//    keeps working — both are much harder to diagnose than a big copy.
// `vendor` is not optional: src/transport imports the vendored iLink protocol
// layer at runtime, and a copy without it fails to import inside the host with
// ERR_MODULE_NOT_FOUND (found the hard way while smoke-testing a real profile).
const COPY_ENTRIES = [
  'src',
  'vendor',
  'bin',
  'cordis.patch.yml',
  'package.json',
  'README.md',
  'CHANGELOG.md',
  'THIRD-PARTY-NOTICES.md',
  'LICENSE',
]
const IGNORE = new Set(['node_modules', '.git', 'test', 'docs', '.refs'])

/** @param {string} from @param {string} to */
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (IGNORE.has(entry.name)) continue
    const src = path.join(from, entry.name)
    const dst = path.join(to, entry.name)
    if (entry.isDirectory()) copyTree(src, dst)
    else fs.copyFileSync(src, dst)
  }
}

// A fresh copy every time: a stale build must never shadow new source, and a
// leftover file from an older version could hide one that was deleted upstream.
fs.rmSync(targetDir, { recursive: true, force: true })
for (const entry of COPY_ENTRIES) {
  const src = path.join(sourceRoot, entry)
  if (!fs.existsSync(src)) fail(`missing ${src} (run this from the package root)`)
  const dst = path.join(targetDir, entry)
  if (fs.statSync(src).isDirectory()) copyTree(src, dst)
  else fs.copyFileSync(src, dst)
}
log(`installed package → ${targetDir}`)

// Runtime dependencies the profile's own graph does not contain. They live in
// the package's *own* node_modules so that Node's resolution finds them from
// src/*.js and a different copy of the same package in the profile cannot be
// shadowed or clobbered. Nested dependencies are followed so a deploy never
// depends on what the profile happens to have installed (`qrcode` needs pngjs
// and friends at runtime; missing them surfaced as
// "Cannot find package 'qrcode' imported from .../src/pairing.js").
const RUNTIME_DEPS = ['qrcode', 'qrcode-terminal']

/** @param {string[]} names */
function installRuntimeDeps(names) {
  const destRoot = path.join(targetDir, 'node_modules')
  const seen = new Set()
  const queue = [...names]
  while (queue.length > 0) {
    const name = queue.shift()
    if (seen.has(name)) continue
    seen.add(name)
    const src = path.join(sourceRoot, 'node_modules', name)
    if (!fs.existsSync(src)) {
      log(`note: ${name} is not installed here; \`npm install\` in the source tree fixes that.`)
      continue
    }
    const dst = path.join(destRoot, name)
    if (!fs.existsSync(dst)) {
      copyTree(src, dst)
      log(`installed ${name} → ${dst}`)
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'))
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      if (!seen.has(dep)) queue.push(dep)
    }
  }
}

installRuntimeDeps(RUNTIME_DEPS)

// 2. Register the bundle so its patch layer is applied.
const pkg = JSON.parse(fs.readFileSync(profilePkgPath, 'utf8'))
const dshNode = pkg.dsh ?? (pkg.dsh = {})
const profileNode = dshNode.profile ?? (dshNode.profile = {})
const bundles = Array.isArray(profileNode.bundles) ? profileNode.bundles : (profileNode.bundles = [])
if (!bundles.includes(PKG_NAME)) {
  bundles.push(PKG_NAME)
  fs.writeFileSync(profilePkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  log(`added ${PKG_NAME} to dsh.profile.bundles`)
} else {
  log(`${PKG_NAME} already in dsh.profile.bundles`)
}

// 3. Remove a manual mount row left by an earlier install — see the module
//    comment: two layers inserting the same row means two long-poll loops.
if (fs.existsSync(profilePatchPath)) {
  const text = fs.readFileSync(profilePatchPath, 'utf8')
  const lines = text.split('\n')
  const at = lines.findIndex((line, index) => (
    /^\s*-\s*insert:\s*$/.test(line) && new RegExp(`^\\s*-\\s*id:\\s*${ROW_ID}\\s*$`).test((lines[index + 1] ?? '').trimEnd())
  ))
  if (at !== -1) {
    let end = at + 2
    while (end < lines.length && !/^\s*-\s*insert:\s*$/.test(lines[end])) end += 1
    const next = [...lines.slice(0, at), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
    fs.writeFileSync(profilePatchPath, `${next}\n`)
    log(`removed the duplicate ${ROW_ID} mount row from ${profilePatchPath}`)
  }
}

// 4. Settings. They are never written into the loader patch: the patch is owned
//    by whichever bundle mounted the row, and a reinstall would rewrite it. The
//    plugin reads operator settings from its own state file (see src/config.js).
const settingsPath = path.join(dshHome, 'dsh-wechat', 'config.json')
if (!fs.existsSync(settingsPath)) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, `${JSON.stringify({ allowedSenders: [] }, null, 2)}\n`, { mode: 0o600 })
  log(`wrote settings template → ${settingsPath}`)
}

log(
  `\n完成。接下来：\n` +
    `  1. node ${path.join(targetDir, 'bin', 'login.mjs')}   # 扫码绑定微信\n` +
    `  2. 重启 DSH\n` +
    `\n注意：这一步只是复制文件。如果 profile 的依赖里还写着已发布版本，\n` +
    `DSH 下次启动执行 pnpm install 时可能把这份副本换回去。\n` +
    `设置与凭据在 ${path.join(dshHome, 'dsh-wechat')}，重装不会丢。\n` +
    `allowedSenders 为空表示谁都不允许（含扫码的本人），先跑 login.mjs 或填上自己的 wxid。\n`,
)
