#!/usr/bin/env node
/**
 * Install this plugin into a DSH profile.
 *
 * A DSH bundle is two things: a package that resolves from the profile, and an
 * entry in `dsh.profile.bundles` so the loader applies the package's
 * `cordis.patch.yml` as a patch layer. `dsh plugin add` does both — it runs pnpm
 * and appends the bundle row — but it refuses to touch the `desktop` profile
 * ("profile \"desktop\" is managed exclusively by the Electron application"), so
 * the app-managed profile needs the same two steps done by hand.
 *
 * There are therefore two modes:
 *
 *   --tarball <file>   real install: write `dependencies["dsh-wechat-remote"] =
 *                      "file:<abs path>"` and run the pnpm that ships inside the
 *                      DSH app. The package then resolves from the profile like
 *                      any other plugin, its own dependencies come from the pnpm
 *                      store, and DSH's plugin inventory lists it.
 *
 *   (default)          copy mode: copy the files into the profile's node_modules
 *                      and add the bundle row. No pnpm, no network, no dependency
 *                      entry — it mounts and runs, but the plugin inventory shows
 *                      it as not installed, because it is not a dependency.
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
 *   node bin/install.mjs [--profile <name>] [--tarball <file>] [--uninstall] [--purge]
 *
 * `--profile` defaults to `$DSH_PROFILE` or `desktop`, the profile the Electron
 * app boots.
 * @module dsh-wechat-remote/install
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const PKG_NAME = 'dsh-wechat-remote'
const ROW_ID = 'dsh-wechat-remote'

const argv = process.argv.slice(2)
/** @param {string} name */
function flag(name) {
  const at = argv.indexOf(`--${name}`)
  return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
}

const uninstall = argv.includes('--uninstall')
const purge = argv.includes('--purge')
const help = argv.includes('--help') || argv.includes('-h')
const forceCopy = argv.includes('--copy')
const strict = argv.includes('--strict')
const tarball = flag('tarball')
const sourceRoot = path.resolve(import.meta.dirname, '..')
const profileName = flag('profile') ?? process.env.DSH_PROFILE ?? 'desktop'
const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const profileDir = path.join(dshHome, 'profiles', profileName)
const profilePkgPath = path.join(profileDir, 'package.json')
const profilePatchPath = path.join(profileDir, 'cordis.patch.yml')
const targetDir = path.join(profileDir, 'node_modules', PKG_NAME)
const stateDir = path.join(dshHome, 'dsh-wechat')

if (help) {
  process.stdout.write(
    `用法: node bin/install.mjs [选项]\n\n` +
      `  --profile <name>    要装进哪个 profile（默认 $DSH_PROFILE 或 desktop）\n` +
      `  --tarball <file>    真实安装：写进 profile 的 dependencies 并用 DSH 自带的 pnpm 安装\n` +
      `                      （插件清单可见；不加这个参数就是复制模式，能跑但清单里显示未安装）\n` +
      `  --copy              强制复制模式：完全不调用 pnpm（pnpm 崩了就加这个）\n` +
      `  --strict            真实安装失败时直接退出，不回退到复制模式\n` +
      `  --uninstall         移除插件（依赖项、bundle 行、node_modules 副本）\n` +
      `  --purge             卸载时把状态目录改名备份（要从零验证配对就带上）\n` +
      `  --help              显示这一段\n`,
  )
  process.exit(0)
}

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

/** @returns {Record<string, unknown>} */
function readProfile() {
  return JSON.parse(fs.readFileSync(profilePkgPath, 'utf8'))
}

/** @param {Record<string, any>} pkg */
function writeProfile(pkg) {
  fs.writeFileSync(profilePkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
}

// ------------------------------------------------------------------ uninstall --

if (uninstall) {
  const pkg = readProfile()
  const bundles = pkg.dsh?.profile?.bundles
  let changed = false
  if (Array.isArray(bundles) && bundles.includes(PKG_NAME)) {
    pkg.dsh.profile.bundles = bundles.filter((/** @type {string} */ name) => name !== PKG_NAME)
    changed = true
    log(`removed ${PKG_NAME} from dsh.profile.bundles`)
  }
  if (pkg.dependencies && PKG_NAME in pkg.dependencies) {
    delete pkg.dependencies[PKG_NAME]
    changed = true
    log(`removed ${PKG_NAME} from dependencies`)
  }
  if (changed) writeProfile(pkg)
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true })
    log(`removed ${targetDir}`)
  }
  // A real install left the package in the pnpm store and in the lockfile; prune
  // it, otherwise the next `pnpm install` (which DSH runs on startup) puts the
  // package straight back and the plugin looks un-uninstallable.
  const store = path.join(profileDir, 'node_modules', '.pnpm')
  const inStore = fs.existsSync(store)
    && fs.readdirSync(store).some((entry) => entry.startsWith(`${PKG_NAME}@`))
  if (inStore) {
    const pnpm = findPnpm()
    if (pnpm) {
      log('pruning the pnpm store…')
      const pruned = spawnSync(pnpm.exe, [...pnpm.args, 'install'], { cwd: profileDir, stdio: 'inherit' })
      if (pruned.status !== 0) log(`note: pnpm install exited with ${pruned.status}; the store may keep a stale entry`)
    } else {
      log('note: pnpm not found, so the store entry stays until DSH prunes it')
    }
  }
  if (purge && fs.existsSync(stateDir)) {
    const backup = `${stateDir}.bak-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`
    fs.renameSync(stateDir, backup)
    log(`moved state aside → ${backup}`)
  }
  log(
    `\n已卸载${purge ? '（状态目录已改名备份）' : ''}。` +
      (purge ? '' : `微信凭据与配置仍在 ${stateDir}；要从零验证配对，加 --purge 先把它改名备份。`) +
      `\n完全退出 DSH（含托盘）再启动，插件才会从宿主里消失。`,
  )
  process.exit(0)
}

// -------------------------------------------------------------------- install --

// Runtime files the host reads. `vendor` is not optional: src/transport imports the
// vendored iLink protocol layer at runtime, and a copy without it fails to import
// inside the host with ERR_MODULE_NOT_FOUND (found the hard way while smoke-testing).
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
/** How the files got here; printed at the end so the message matches what happened. */
let installMode = 'copy'
const IGNORE = new Set(['node_modules', '.git', 'test', 'docs', '.refs'])
// Dependencies the profile's own graph does not contain. They go into the package's
// *own* node_modules so Node's resolution finds them from src/*.js.
const RUNTIME_DEPS = ['qrcode', 'qrcode-terminal']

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

/**
 * Copy the package (and its runtime dependencies) into the profile.
 *
 * This is the path that needs neither pnpm nor a working package manager. It is
 * what `--copy` forces, and what a failed `--tarball` install falls back to: on
 * Node 24 pnpm can die inside zlib with `ERR_MEMORY_ALLOCATION_FAILED`, and a
 * plugin that copied its own files is still a plugin that works.
 */
function installByCopy() {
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
  log(`copied package → ${targetDir}`)
  installRuntimeDeps(RUNTIME_DEPS)
}

/**
 * Drop the `file:` dependency a failed real install pinned, so the next DSH start
 * does not re-run the same pnpm command that just crashed.
 * @param {string} spec
 */
function dropPinnedDependency(spec) {
  const pkg = readProfile()
  if (pkg.dependencies?.[PKG_NAME] !== `file:${spec}`) return
  delete pkg.dependencies[PKG_NAME]
  writeProfile(pkg)
  log(`removed the ${PKG_NAME} dependency entry again`)
}

if (tarball && !forceCopy) {
  const spec = path.resolve(tarball)
  if (!fs.existsSync(spec)) fail(`tarball not found: ${spec}`)
  let installedBy = 'copy'
  installMode = 'pnpm'

  // Real install: the profile depends on the tarball, pnpm does the rest.
  const pkg = readProfile()
  pkg.dependencies = pkg.dependencies ?? {}
  pkg.dependencies[PKG_NAME] = `file:${spec}`
  writeProfile(pkg)
  log(`pinned ${PKG_NAME} → file:${spec}`)

  const pnpm = findPnpm()
  let installed = false
  if (!pnpm) {
    log(
      'note: could not find the pnpm that ships with DSH, so this is a copy install. ' +
        'Set DSH_PNPM=<path to pnpm.mjs> (and DSH_NODE=<App or node.exe>) for a real install.',
    )
  } else {
    const result = spawnSync(pnpm.exe, [...pnpm.args, 'install'], { cwd: profileDir, stdio: 'inherit' })
    if (result.error) log(`note: pnpm failed to start: ${result.error.message}`)
    // pnpm owns `node_modules/dsh-wechat-remote` from here on: for a `file:` spec it
    // materialises a real directory (not a link), so touching that path after the
    // install deletes the package that was just installed.
    installed = result.status === 0 && fs.existsSync(targetDir)
    if (result.status !== 0) {
      log(`note: pnpm install exited with ${result.status}`)
      if (result.status === null) {
        log(
          'note: that usually means Node ran out of memory while inflating a tarball ' +
            '(ERR_MEMORY_ALLOCATION_FAILED on Node 24). It is not a problem with this package: ' +
            'its tarball is ~150 KB.',
        )
      }
    }
  }
  if (installed) {
    log(`installed by pnpm → ${targetDir}`)
    installedBy = 'pnpm'
  } else if (strict) {
    fail('the real install did not produce node_modules/' + PKG_NAME)
  } else {
    log('falling back to a copy install (the plugin will work; the plugin list will show it as not installed)')
    dropPinnedDependency(spec)
    installByCopy()
    installedBy = 'copy after a failed pnpm install'
  }
  installMode = installedBy
} else {
  installByCopy()
  installMode = forceCopy ? 'copy (--copy)' : 'copy'
}

// 2. Register the bundle so its patch layer is applied.
const pkg = readProfile()
const dshNode = pkg.dsh ?? (pkg.dsh = {})
const profileNode = dshNode.profile ?? (dshNode.profile = {})
const bundles = Array.isArray(profileNode.bundles) ? profileNode.bundles : (profileNode.bundles = [])
if (!bundles.includes(PKG_NAME)) {
  bundles.push(PKG_NAME)
  writeProfile(pkg)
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
    while (end < lines.length && !/^\s*-\s*insert:\s*$/.test(lines[end] ?? '')) end += 1
    const next = [...lines.slice(0, at), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
    fs.writeFileSync(profilePatchPath, `${next}\n`)
    log(`removed the duplicate ${ROW_ID} mount row from ${profilePatchPath}`)
  }
}

// 4. Settings. They are never written into the loader patch: the patch is owned
//    by whichever bundle mounted the row, and a reinstall would rewrite it. The
//    plugin reads operator settings from its own commented file (see
//    src/state/settings.js) and writes the file itself on first start, so the
//    installer only reports where it will be.
const settingsPath = path.join(stateDir, 'config.jsonc')

log(
  `\n完成（${installMode === 'pnpm' ? 'pnpm 安装，插件清单可见' : `复制安装：${installMode}；能挂载，但插件清单里显示为未安装`}）。接下来：\n` +
    `  1. 完全退出 DSH（含托盘）再启动\n` +
    `  2. 设置 → 微信：未绑定会自动出二维码；也可以跑 node ${path.join(targetDir, 'bin', 'login.mjs')}\n` +
    `\n设置与凭据在 ${stateDir}，重装不会丢。\n` +
    `配置在 ${settingsPath}，每一项都带注释；第一次启动时自动生成。\n`,
)

// ------------------------------------------------------------------- pnpm find --

/**
 * The DSH app ships pnpm inside its own runtime; running it with the app binary
 * is exactly what `dsh plugin add` does for a profile it is allowed to touch.
 * @returns {{ exe: string, args: string[] } | null}
 */
function findPnpm() {
  const explicit = process.env.DSH_PNPM
  const node = process.env.DSH_NODE
  if (explicit) return { exe: node ?? process.execPath, args: node ? ['--expose-internals', explicit] : [explicit] }

  const localAppData = process.env.LOCALAPPDATA
  const candidates = []
  if (localAppData) {
    const appRoot = path.join(localAppData, 'Programs', 'DeepSeek Harness')
    candidates.push({
      exe: path.join(appRoot, 'DeepSeek Harness.exe'),
      args: ['--expose-internals', path.join(appRoot, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')],
    })
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate.exe) && fs.existsSync(candidate.args[1])) return candidate
  }
  const onPath = spawnSync('pnpm', ['--version'], { stdio: 'ignore', shell: true })
  if (onPath.status === 0) return { exe: 'pnpm', args: [] }
  return null
}
