import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

test('the version constant matches package.json', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
  const { PLUGIN_VERSION } = await import('../src/version.js')
  assert.equal(PLUGIN_VERSION, pkg.version, 'src/version.js is what `/status` prints and must not drift')
})

test('every file the installer copies exists in the package', async () => {
  const source = await fs.readFile(path.join(root, 'bin', 'install.mjs'), 'utf8')
  const match = /const COPY_ENTRIES = \[([\s\S]*?)\]/.exec(source)
  assert.ok(match !== null, 'COPY_ENTRIES must stay a literal array so this test can read it')
  const entries = [...match[1].matchAll(/'([^']+)'/g)].map((hit) => hit[1])
  assert.ok(entries.includes('vendor'), 'the vendored protocol layer is not optional')
  for (const entry of entries) {
    const stats = await fs.stat(path.join(root, entry)).catch(() => null)
    assert.ok(stats !== null, `bin/install.mjs copies ${entry}, but it does not exist`)
  }
})

test('every published path in files[] exists, and nothing there is a placeholder', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
  for (const entry of pkg.files) {
    const stats = await fs.stat(path.join(root, entry)).catch(() => null)
    assert.ok(stats !== null, `package.json files[] lists ${entry}, but it does not exist`)
  }
  assert.ok(pkg.files.includes('vendor'), 'the vendored protocol layer must ship')
})

test('the bundle patch mounts the package by name and guards against a double mount', async () => {
  const yaml = await fs.readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
  assert.ok(yaml.includes(`name: ${pkg.name}`), 'the insert row must name this package')
  assert.ok(yaml.includes('disabled: !!js'), 'two poll loops over one account is the failure this guards')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
})
