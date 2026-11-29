/**
 * Choosing the provider/model route a WeChat session runs on.
 *
 * `agentDefaultModel.currentSelection()` is what the host itself uses when it
 * builds an agent (the session controller reads it the same way), but it can
 * point at a provider this machine has no credentials for: on the dev box it
 * reports `deepseek-official/deepseek-flash` while `llm.listModels` returns an
 * empty catalog for that provider and the real sessions all ran
 * `deepseek-account/deepseek-flash`. An agent created on the empty route fails
 * inside the transport with `DeepSeek Messages transport failed` — a message
 * that names neither the route nor the missing credential.
 *
 * So we resolve the route against the catalog the `llm` service actually
 * offers, and only fall back to the raw selection when nothing else is known.
 */

const CATALOG_TTL_MS = 60_000

/**
 * @typedef {{ provider: string, model: string }} AgentRoute
 */

/**
 * @typedef {object} RouteResolverOptions
 * @property {() => any} [llm] Reads the `llm` service lazily.
 * @property {() => any} [defaultModel] Reads `agentDefaultModel` lazily.
 * @property {{ provider?: string, model?: string }} [config] Explicit override.
 * @property {{ info: (message: string) => void, warn: (message: string) => void }} [logger]
 * @property {() => number} [now]
 */

/**
 * @param {RouteResolverOptions} options
 */
export function createAgentRouteResolver({ llm, defaultModel, config, logger, now = Date.now } = {}) {
  /** @type {{ at: number, catalog: Map<string, string[] | null> } | undefined} */
  let cached

  const readCatalog = async () => {
    const at = now()
    if (cached !== undefined && at - cached.at < CATALOG_TTL_MS) return cached.catalog

    /** @type {Map<string, string[] | null>} */
    const catalog = new Map()
    const service = llm?.()
    let providers = []
    try {
      providers = service?.listProviders?.() ?? []
    } catch (error) {
      logger?.warn(`llm.listProviders failed while resolving the model route: ${String(error?.message ?? error)}`)
      providers = []
    }
    for (const provider of providers) {
      const id = String(provider?.id ?? '')
      if (id === '') continue
      try {
        const models = await service.listModels(id)
        catalog.set(id, Array.isArray(models) ? models.map((model) => String(model?.id ?? '')).filter(Boolean) : null)
      } catch (error) {
        // A provider that cannot list models cannot run a turn either; remember
        // that instead of retrying it for every message.
        catalog.set(id, null)
        logger?.info(`provider ${id} lists no models (${String(error?.message ?? error).slice(0, 160)})`)
      }
    }
    cached = { at, catalog }
    return catalog
  }

  const selection = () => {
    try {
      const picked = defaultModel?.()?.currentSelection?.()
      if (typeof picked?.provider !== 'string' || picked.provider === '') return undefined
      if (typeof picked?.model !== 'string' || picked.model === '') return undefined
      return picked
    } catch {
      return undefined
    }
  }

  const usable = (catalog, provider, model) => {
    const models = catalog.get(provider)
    if (models === undefined || models === null || models.length === 0) return undefined
    if (typeof model === 'string' && model !== '' && models.includes(model)) return { provider, model }
    return { provider, model: models[0] }
  }

  /**
   * The route a new session should run on, or undefined to let the host decide.
   * @returns {Promise<AgentRoute | undefined>}
   */
  const resolve = async () => {
    const picked = selection()
    const override = config ?? {}
    let catalog
    try {
      catalog = await readCatalog()
    } catch (error) {
      logger?.warn(`resolving the model route failed: ${String(error?.message ?? error)}`)
      return picked === undefined ? undefined : { provider: picked.provider, model: picked.model }
    }

    if (override.provider !== undefined && override.provider !== '') {
      const explicit = usable(catalog, override.provider, override.model)
      if (explicit !== undefined) return explicit
      logger?.warn(`configured provider "${override.provider}" has no usable model; falling back to the host selection`)
    }

    if (picked !== undefined) {
      const chosen = usable(catalog, picked.provider, picked.model)
      if (chosen !== undefined) return chosen
      logger?.info(`the host selection ${picked.provider}/${picked.model} is not usable here (no models); picking another provider`)
    }

    for (const preferred of ['deepseek-account', 'deepseek-official']) {
      const chosen = usable(catalog, preferred, override.model ?? picked?.model)
      if (chosen !== undefined) return chosen
    }

    for (const [provider, models] of catalog) {
      if (models === null || models.length === 0) continue
      return { provider, model: models[0] }
    }

    return picked === undefined ? undefined : { provider: picked.provider, model: picked.model }
  }

  return {
    resolve,
    /** Test seam: forget the cached catalog. */
    reset() {
      cached = undefined
    },
  }
}
