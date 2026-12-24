// DSH Edge Bridge — Phase 0 host allowlist helper (used by Phase 1 tools).
// Rules: exact host match, or '*.example.com' which matches subdomains only.
// No arbitrary wildcard; normalise case and a single trailing dot.

export function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '')
}

export function hostInAllowList(host, allowList) {
  const h = normalizeHost(host)
  if (!h || !Array.isArray(allowList)) return false
  for (const raw of allowList) {
    const pat = normalizeHost(raw)
    if (!pat) continue
    if (pat === '*') return true
    if (pat.startsWith('*.')) {
      const suffix = pat.slice(1) // e.g. '.cnki.net'
      if (h.endsWith(suffix) && h.length > suffix.length) return true
    } else if (h === pat) {
      return true
    }
  }
  return false
}

export function hostFromUrl(url) {
  try { return normalizeHost(new URL(String(url)).hostname) } catch { return '' }
}
