// DSH Edge Bridge — Phase 1 read-only MVP host plugin.
// NOTE: no import of the dsh-tools package (not resolvable from a linked workspace
// bundle in DSH 0.3.0-rc.4); register plain tool spec objects via ctx.tools.register(spec),
// matching the shape used by the working @local/dsh-agnes-image plugin.
import { createBridgeServer } from './lib/bridge-server.js'
import { normalizeConfig } from './lib/config.js'
import { createEdgeFetchService } from './lib/fetch-service.js'
import { buildToolSpecs } from './lib/tools.js'

export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const server = createBridgeServer({
    port: cfg.port, allowedHosts: cfg.allowedHosts, maxSnapshotChars: cfg.maxSnapshotChars,
    backgroundPublicDomains: cfg.backgroundPublicDomains,
    backgroundLoginDomains: cfg.backgroundLoginDomains,
    backgroundAllowedOps: cfg.backgroundAllowedOps,
  })
  const ready = server.start()
  ready.catch(() => {})
  ctx.effect(() => () => { void server.close() })
  for (const spec of buildToolSpecs(server, cfg, ready)) ctx.tools.register(spec)
  // dsh-edge-fetch: used only when union-search's browserFetchService is set to it.
  // Always resolves {ok:true,...} or {ok:false,error}; never guesses a status code.
  const fetchService = createEdgeFetchService({
    request: (method, params, options) => server.request(method, params, options),
    allowedHosts: cfg.allowedHosts,
    ready,
    audit: (entry) => server.audit(entry),
  })
  ctx.provide('dsh-edge-fetch', fetchService)
}
