// DSH Edge Bridge — dsh-edge-fetch service used by union-search's browserFetchTier.
// Contract: fetchRenderedHtml(opts, signal) ALWAYS resolves to an object:
//   { ok: true, html, finalUrl, statusCode, mimeType, truncated }
//   { ok: false, error: { code, message } }
// Never guesses a status code and never silently swallows an extension failure.
import { hostFromUrl, urlAllowedInScope } from './allowlist.js'

function err(code, message) { return { ok: false, error: { code, message } } }

export function createEdgeFetchService({ request, allowedHosts, ready, audit = () => {} } = {}) {
  const hosts = Array.isArray(allowedHosts) ? allowedHosts.filter((h) => typeof h === 'string' && h.trim() !== '') : []
  let seq = 0
  return {
    async fetchRenderedHtml(opts = {}, signal) {
      try { if (ready && typeof ready.then === 'function') await ready } catch (e) { return err('BRIDGE_NOT_READY', String(e && e.message || e)) }
      const url = String(opts && opts.url || '')
      let u = null
      try { u = new URL(url) } catch {}
      if (!u) return err('INVALID_URL', 'invalid url')
      if (!/^https?:$/.test(u.protocol)) return err('INVALID_URL', 'only http/https urls are allowed')
      const host = hostFromUrl(url)
      if (hosts.length === 0) {
        audit({ action: 'edge_fetch', host, ok: false, code: 'ALLOWLIST_EMPTY' })
        return err('ALLOWLIST_EMPTY', 'allowedHosts is empty: fetch requires a non-empty allowlist')
      }
      if (!urlAllowedInScope(url, hosts)) {
        audit({ action: 'edge_fetch', host, ok: false, code: 'HOST_NOT_ALLOWED' })
        return err('HOST_NOT_ALLOWED', 'url is not allowed by allowedHosts (in "*" mode only public HTTP(S) pages on ports 80/443, without login/account/payment-like paths or sensitive query keys): ' + host)
      }
      if (signal && signal.aborted) return err('ABORTED', 'aborted before start')
      const timeoutMs = Math.max(200, Math.min(Number(opts.timeoutMs) || 30000, 60000))
      const maxBytes = Math.max(1, Math.min(Number(opts.maxBytes) || 2000000, 16 * 1024 * 1024))
      const opId = 'fetch-' + (++seq) + '-' + Date.now().toString(36)
      let r
      try {
        r = await request('page.fetchHtml', { url, maxBytes, timeoutMs, opId }, { signal, timeoutMs: timeoutMs + 5000 })
      } catch (e) {
        const code = (e && e.code) || 'FETCH_FAILED'
        const message = String(e && e.message || e)
        if (code === 'ABORTED' || code === 'TIMEOUT') {
          try { await request('page.fetchAbort', { opId }, { timeoutMs: 3000 }) } catch {}
        }
        audit({ action: 'edge_fetch', host, ok: false, code })
        return err(code, message)
      }
      if (!r || r.ok !== true) {
        const e = r && r.error || {}
        const code = e.code || 'FETCH_FAILED'
        audit({ action: 'edge_fetch', host, ok: false, code })
        return err(code, e.message || 'extension returned no result')
      }
      audit({ action: 'edge_fetch', host, ok: true, statusCode: r.statusCode, truncated: !!r.truncated })
      return r
    },
  }
}
