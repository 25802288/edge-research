// DSH Edge Bridge — Phase 0 probe protocol constants (host side)
export const PROTOCOL_VERSION = 1

export const MSG = Object.freeze({
  HELLO: 'hello',
  HELLO_OK: 'hello_ok',
  PING: 'ping',
  PONG: 'pong',
  EVENT: 'event',
  ERROR: 'error',
})

/** Parse a JSON text frame; return null for malformed / non-object messages. */
export function parseMessage(data) {
  try {
    const m = JSON.parse(String(data))
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return null
    return m
  } catch {
    return null
  }
}

export function errorMessage(code, message) {
  return { type: MSG.ERROR, code, message }
}
