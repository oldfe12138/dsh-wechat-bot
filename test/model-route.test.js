import assert from 'node:assert/strict'
import test from 'node:test'

import { createAgentRouteResolver } from '../src/bridge/model-route.js'

/** A fake `llm` service: providers map to either a model list or a thrown error. */
const fakeLlm = (providers) => ({
  listProviders: () => Object.keys(providers).map((id) => ({ id, name: id })),
  listModels: async (id) => {
    const entry = providers[id]
    if (entry instanceof Error) throw entry
    return entry.map((model) => ({ id: model }))
  },
})

test('a host selection whose provider has no models is replaced by a usable one', async () => {
  const calls = []
  const resolver = createAgentRouteResolver({
    llm: () => fakeLlm({ 'deepseek-official': [], 'deepseek-account': ['deepseek-flash', 'deepseek-v4-pro'] }),
    defaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }),
    logger: { info: (message) => calls.push(message), warn: (message) => calls.push(message) },
  })

  assert.deepEqual(await resolver.resolve(), { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.match(calls.join('\n'), /not usable here/)
})

test('a usable host selection is kept', async () => {
  const resolver = createAgentRouteResolver({
    llm: () => fakeLlm({ 'deepseek-official': [], 'deepseek-account': ['deepseek-flash'] }),
    defaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }),
  })

  assert.deepEqual(await resolver.resolve(), { provider: 'deepseek-account', model: 'deepseek-flash' })
})

test('a model the provider does not list falls back to its first model', async () => {
  const resolver = createAgentRouteResolver({
    llm: () => fakeLlm({ 'deepseek-account': ['deepseek-v4-pro', 'deepseek-flash'] }),
    defaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-account', model: 'gone' }) }),
  })

  assert.deepEqual(await resolver.resolve(), { provider: 'deepseek-account', model: 'deepseek-v4-pro' })
})

test('an explicit configuration wins when the provider can list models', async () => {
  const resolver = createAgentRouteResolver({
    llm: () => fakeLlm({ 'deepseek-official': [], 'deepseek-account': ['deepseek-flash', 'deepseek-v4-pro'] }),
    defaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }),
    config: { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  })

  assert.deepEqual(await resolver.resolve(), { provider: 'deepseek-account', model: 'deepseek-v4-pro' })
})

test('an explicit provider that cannot list models falls back instead of failing', async () => {
  const resolver = createAgentRouteResolver({
    llm: () => fakeLlm({ 'deepseek-official': [], 'deepseek-account': ['deepseek-flash'] }),
    defaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }),
    config: { provider: 'typo-route', model: 'x' },
  })

  assert.deepEqual(await resolver.resolve(), { provider: 'deepseek-account', model: 'deepseek-flash' })
})

test('without an llm service the raw selection is used', async () => {
  const resolver = createAgentRouteResolver({
    llm: () => undefined,
    defaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }),
  })

  assert.deepEqual(await resolver.resolve(), { provider: 'deepseek-official', model: 'deepseek-flash' })
})

test('without any signal the resolver returns undefined so the host decides', async () => {
  const resolver = createAgentRouteResolver({ llm: () => undefined, defaultModel: () => undefined })
  assert.equal(await resolver.resolve(), undefined)
})

test('providers that throw while listing are skipped', async () => {
  const resolver = createAgentRouteResolver({
    llm: () =>
      fakeLlm({
        'deepseek-official': new Error('MISSING_CREDENTIAL'),
        'deepseek-account': ['deepseek-flash'],
      }),
    defaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }),
  })

  assert.deepEqual(await resolver.resolve(), { provider: 'deepseek-account', model: 'deepseek-flash' })
})

test('the catalog is cached so many sessions do not re-list models', async () => {
  let listed = 0
  const resolver = createAgentRouteResolver({
    llm: () => ({
      listProviders: () => [{ id: 'deepseek-account' }],
      listModels: async (id) => {
        listed += 1
        assert.equal(id, 'deepseek-account')
        return [{ id: 'deepseek-flash' }]
      },
    }),
    defaultModel: () => ({ currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }),
    now: () => 1_000,
  })

  await resolver.resolve()
  await resolver.resolve()
  assert.equal(listed, 1)

  resolver.reset()
  await resolver.resolve()
  assert.equal(listed, 2)
})
