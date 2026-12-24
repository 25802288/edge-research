// Derive the Chrome/Edge extension ID from a manifest 'key' (base64 SPKI DER).
// ID = first 32 hex digits of sha256(DER), with hex 0-f mapped to a-p.
import { createHash } from 'node:crypto'

export function extensionIdFromManifestKey(keyBase64) {
  const der = Buffer.from(String(keyBase64 || '').trim(), 'base64')
  if (!der.length) return ''
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32)
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
}
