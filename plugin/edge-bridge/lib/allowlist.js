// DSH Edge Bridge — host allowlist helpers.
// Rules: exact host match, '*.example.com' for subdomains only, or '*' for
// any public HTTP(S) host. '*' still blocks local/private names, IP literals,
// non-standard ports, URL userinfo, and login/account/payment-like targets.

export function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '')
}

const PUBLIC_BLOCKED_SUFFIXES = [
  'local', 'localhost', 'localdomain', 'internal', 'intranet', 'lan', 'home',
  'arpa', 'corp', 'private',
]
const SENSITIVE_PATH_RE = /(?:^|\/)(?:login|log-in|signin|sign-in|signout|sign-out|logout|log-out|register|signup|sign-up|account|accounts|account-settings|user|users|profile|profiles|settings|preferences|password|passwd|reset-password|forgot-password|security|privacy|wallet|billing|payment|payments|checkout|cart|orders|messages|inbox|notifications|oauth|oauth2|authorize|auth|sso|passport|member|members|personal|admin|console|dashboard|my)(?:\/|$|\.)/i
const SENSITIVE_QUERY_KEYS = new Set(['password','passwd','pwd','token','access_token','id_token','refresh_token','auth','authorization','ticket','sso','oauth','session','sessionid','jsessionid','phpsessid','signature','sig','secret','client_secret','code'])

// A pragmatic public-DNS check for the '*' scope. It deliberately rejects
// single-label names, IP literals (including IPv6), and common private/reserved
// suffixes so opening up public research does not open the local network.
export function isPublicHost(host) {
  const h = normalizeHost(host)
  if (!h || h.length > 253 || h.includes(':') || h.startsWith('.') || h.endsWith('.')) return false
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return false
  if (PUBLIC_BLOCKED_SUFFIXES.some((s) => h === s || h.endsWith('.' + s))) return false
  const labels = h.split('.')
  if (labels.length < 2) return false
  if (!labels.every((l) => l.length >= 1 && l.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l))) return false
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(labels[labels.length - 1])) return false
  return true
}

export function hostInAllowList(host, allowList) {
  const h = normalizeHost(host)
  if (!h || !Array.isArray(allowList)) return false
  for (const raw of allowList) {
    const pat = normalizeHost(raw)
    if (!pat) continue
    if (pat === '*') return isPublicHost(h)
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

export function sensitiveTargetReason(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''))
    if (SENSITIVE_PATH_RE.test(u.pathname)) return 'path'
    for (const k of u.searchParams.keys()) { if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) return 'query:' + k }
    return ''
  } catch { return 'invalid' }
}

// Host-side URL policy shared by the personal-tab tools and the browser-fetch
// service. Explicit allowlists keep their historical host-only behaviour;
// once '*' is present, the strict public-web rules apply.
export function urlAllowedInScope(rawUrl, allowList) {
  try {
    const u = new URL(String(rawUrl || ''))
    if (!/^https?:$/.test(u.protocol)) return false
    const wildcard = Array.isArray(allowList) && allowList.some((raw) => normalizeHost(raw) === '*')
    if (wildcard) {
      if (!isPublicHost(u.hostname)) return false
      if (u.username || u.password) return false
      if (u.port && u.port !== '80' && u.port !== '443') return false
      if (sensitiveTargetReason(rawUrl)) return false
    }
    return hostInAllowList(u.hostname, allowList)
  } catch { return false }
}
