// DSH Edge Bridge — Phase 1 read-only MVP: loopback WebSocket bridge server.
// - Binds only 127.0.0.1 (random port by default); vendored ws (../vendor/ws/wrapper.mjs).
// - Strict Origin check: chrome-extension://ndhnmjglleinekooelcncoeoiboimiid (no trailing slash).
// - Pairing code file (0600, TTL 5 min, 5 attempts) -> token (0600) -> hello.
// - pair / hello / rotate / revoke + request/response call + audit.
import { WebSocketServer } from '../vendor/ws/wrapper.mjs'
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const EXTENSION_ID = 'ndhnmjglleinekooelcncoeoiboimiid'
export const PROTOCOL_VERSION = 1
export const PAIRING_TTL_MS = 5 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

function fail(code, message, details) { const e = new Error(message || code); e.code = code; if (details) Object.assign(e, details); return e }
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const A = Buffer.from(a), B = Buffer.from(b)
  if (A.length !== B.length) return false
  return timingSafeEqual(A, B)
}

export function createBridgeServer(options = {}) {
  const allowedHosts = Array.isArray(options.allowedHosts) ? [...options.allowedHosts] : []
  const backgroundPublicDomains = Array.isArray(options.backgroundPublicDomains) ? [...options.backgroundPublicDomains] : []
  const backgroundLoginDomains = Array.isArray(options.backgroundLoginDomains) ? [...options.backgroundLoginDomains] : []
  const backgroundAllowedOps = Array.isArray(options.backgroundAllowedOps) ? [...options.backgroundAllowedOps] : []
  const maxSnapshotChars = Number.isInteger(options.maxSnapshotChars) ? options.maxSnapshotChars : 20000
  const stateDir = options.stateDir || path.join(os.homedir(), '.dsh', 'cache', 'dsh-edge-bridge')
  const tokenPath = path.join(stateDir, 'token')
  const codePath = path.join(stateDir, 'pairing-code')
  const serverPath = path.join(stateDir, 'server.json')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const log = typeof options.log === 'function' ? options.log : () => {}

  const state = {
    token: '', wss: null, port: null, conn: null, helloOk: false,
    extensionVersion: null, lastHelloAt: null, lastDisconnect: null, lastError: null,
    pairing: null, audit: [], connectionCount: 0,
  }
  const pending = new Map()
  let nextId = 1
  let heartbeatTimer = null

  async function ensureDir() { await fs.mkdir(stateDir, { recursive: true, mode: 0o700 }); try { await fs.chmod(stateDir, 0o700) } catch {} }
  async function writePrivate(file, content) { await ensureDir(); await fs.writeFile(file, content, { mode: 0o600 }); try { await fs.chmod(file, 0o600) } catch {} }
  async function readTokenFile() { try { const t = (await fs.readFile(tokenPath, 'utf8')).trim(); if (/^[0-9a-f]{64}$/.test(t)) state.token = t } catch {} }
  async function setToken(t) {
    state.token = t || ''
    if (t) await writePrivate(tokenPath, t + '\n')
    else { try { await fs.unlink(tokenPath) } catch {} }
  }
  function audit(entry) {
    state.audit.push({ at: new Date(now()).toISOString(), ...entry })
    if (state.audit.length > 500) state.audit.splice(0, state.audit.length - 500)
  }
  function pairingInfo() {
    if (!state.pairing) return null
    return { active: true, expiresAt: new Date(state.pairing.expiresAt).toISOString(), codeFile: codePath }
  }
  async function ensurePairingCode() {
    const t = now()
    if (state.pairing && state.pairing.expiresAt > t && state.pairing.attempts < PAIRING_MAX_ATTEMPTS) return pairingInfo()
    const code = String(randomInt(0, 1000000)).padStart(6, '0')
    state.pairing = { code, expiresAt: t + PAIRING_TTL_MS, attempts: 0 }
    await writePrivate(codePath, code + '\n')
    audit({ action: 'pairing_code_created', expiresAt: new Date(state.pairing.expiresAt).toISOString() })
    return pairingInfo()
  }
  function getStatus() {
    const connOpen = !!(state.conn && state.conn.readyState === 1)
    return {
      connected: !!(state.helloOk && connOpen),
      host: '127.0.0.1', port: state.port,
      allowedHosts: [...allowedHosts],
      backgroundPublicDomains: [...backgroundPublicDomains],
      backgroundLoginDomains: [...backgroundLoginDomains],
      backgroundAllowedOps: [...backgroundAllowedOps],
      extensionVersion: state.extensionVersion, lastHelloAt: state.lastHelloAt,
      lastDisconnect: state.lastDisconnect, lastError: state.lastError,
      tokenPresent: !!state.token,
      pairing: pairingInfo(),
      connectionCount: state.connectionCount,
      auditCount: state.audit.length,
    }
  }
  function rejectPending(code) {
    // Requests already on the wire have no trustworthy outcome after a disconnect: mark them unknownOutcome.
    for (const [id, p] of pending) { clearTimeout(p.timer); pending.delete(id); p.reject(fail(code, 'connection closed', { sent: true, unknownOutcome: true, remote: false })) }
  }
  function send(ws, obj) { try { ws.send(JSON.stringify(obj)) } catch {} }

  function onConnection(ws, req) {
    const origin = req.headers.origin
    state.connectionCount += 1
    if (origin !== 'chrome-extension://' + EXTENSION_ID) {
      audit({ action: 'origin_rejected', origin: origin ?? null })
      ws.close(1008, 'ORIGIN_REJECTED')
      return
    }
    if (state.conn && state.conn !== ws) { try { state.conn.close(1008, 'replaced') } catch {}; rejectPending('REPLACED') }
    state.conn = ws
    state.helloOk = false
    state.lastError = null
    audit({ action: 'connection', origin })

    ws.on('message', (data) => { void (async () => {
      let msg; try { msg = JSON.parse(String(data)) } catch { return }
      if (!msg || typeof msg.type !== 'string') return
      if (msg.type === 'hello') {
        if (!state.token || !safeEqual(msg.token, state.token)) {
          state.lastError = 'AUTH_FAILED'; audit({ action: 'hello_failed' })
          send(ws, { type: 'error', code: 'AUTH_FAILED', message: 'invalid or missing token' })
          try { ws.close(1008, 'AUTH_FAILED') } catch {}
          return
        }
        state.helloOk = true; state.extensionVersion = msg.version || null
        state.lastHelloAt = new Date(now()).toISOString()
        send(ws, { type: 'hello_ok', protocol: PROTOCOL_VERSION, allowedHosts, backgroundPublicDomains, backgroundLoginDomains, backgroundAllowedOps })
        audit({ action: 'hello_ok', version: state.extensionVersion })
        return
      }
      if (msg.type === 'pair') {
        const p = state.pairing
        if (!p || p.expiresAt <= now()) { send(ws, { type: 'error', code: 'PAIR_EXPIRED', message: 'pairing code expired' }); return }
        if (p.attempts >= PAIRING_MAX_ATTEMPTS) { send(ws, { type: 'error', code: 'PAIR_LOCKED', message: 'too many attempts' }); return }
        if (!safeEqual(String(msg.code || ''), p.code)) {
          p.attempts += 1; audit({ action: 'pair_failed', attempts: p.attempts })
          send(ws, { type: 'error', code: 'PAIR_INVALID', message: 'invalid pairing code' })
          if (p.attempts >= PAIRING_MAX_ATTEMPTS) { try { ws.close(1008, 'PAIR_LOCKED') } catch {} }
          return
        }
        const token = randomBytes(32).toString('hex')
        await setToken(token)
        state.pairing = null; try { await fs.unlink(codePath) } catch {}
        state.helloOk = true; state.extensionVersion = msg.version || null
        state.lastHelloAt = new Date(now()).toISOString()
        send(ws, { type: 'pair_ok', protocol: PROTOCOL_VERSION, token, allowedHosts, backgroundPublicDomains, backgroundLoginDomains, backgroundAllowedOps })
        audit({ action: 'pair_ok' })
        return
      }
      if (msg.type === 'rotate') {
        if (!state.helloOk || !safeEqual(msg.token, state.token)) { send(ws, { type: 'error', code: 'AUTH_FAILED', message: 'invalid token' }); return }
        const token = randomBytes(32).toString('hex'); await setToken(token)
        send(ws, { type: 'rotate_ok', token }); audit({ action: 'rotate_ok' }); return
      }
      if (msg.type === 'revoke') {
        if (state.token && safeEqual(msg.token, state.token)) { await setToken(''); audit({ action: 'revoke_ok' }); send(ws, { type: 'revoke_ok' }) }
        else send(ws, { type: 'error', code: 'AUTH_FAILED', message: 'invalid token' })
        state.helloOk = false; try { ws.close(1000, 'revoked') } catch {}
        return
      }
      if (msg.type === 'result') {
        const p = pending.get(msg.id)
        if (!p) return
        pending.delete(msg.id); clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.result); else {
          const err = msg.error && typeof msg.error === 'object' ? msg.error : {}
          const details = {}
          for (const k of ['executionStatus', 'reason', 'reasonCode', 'stage', 'opId', 'approvalId', 'receipt', 'aborted', 'dispatched', 'transportStatus', 'outcome', 'retryAllowed', 'terminal', 'hostSessionId', 'extSessionId', 'paramDigest']) { if (err[k] !== undefined) details[k] = err[k] }
          p.reject(fail(err.code || 'REMOTE_ERROR', err.message || 'extension error', { ...details, remote: true, sent: true, unknownOutcome: false }))
        }
        return
      }
      if (msg.type === 'ping') { send(ws, { type: 'pong', id: msg.id ?? null, t: now() }); return }
      if (msg.type === 'pong') return
      if (msg.type === 'event') { audit({ action: 'extension_event', name: msg.name || 'unknown' }); return }
      if (!state.helloOk) { send(ws, { type: 'error', code: 'HELLO_REQUIRED', message: 'authenticate first' }); return }
      send(ws, { type: 'error', code: 'E_METHOD', message: 'unknown message type: ' + msg.type })
    })().catch((e) => { state.lastError = String(e && e.message || e) }) })

    ws.on('close', (code, reason) => {
      if (state.conn === ws) {
        state.conn = null; state.helloOk = false
        state.lastDisconnect = { at: new Date(now()).toISOString(), code, reason: String(reason || '') }
        rejectPending('NOT_CONNECTED')
        audit({ action: 'disconnected', code })
      }
    })
    ws.on('error', (e) => { state.lastError = String(e && e.message || e) })
  }

  async function readPersistedPort() {
    try {
      const j = JSON.parse(await fs.readFile(serverPath, 'utf8'))
      const p = Number(j && j.port)
      return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 0
    } catch { return 0 }
  }
  async function listenOn(port) {
    const wss = new WebSocketServer({ host: '127.0.0.1', port, path: '/ws', maxPayload: 16 * 1024 * 1024 })
    await new Promise((resolve, reject) => { wss.once('listening', resolve); wss.once('error', reject) })
    return wss
  }

  async function start() {
    await ensureDir()
    await readTokenFile()
    const explicit = Number.isInteger(options.port) && options.port > 0 ? options.port : 0
    let wss = null
    if (explicit) {
      wss = await listenOn(explicit)
    } else {
      const persisted = await readPersistedPort()
      if (persisted) {
        for (let attempt = 0; attempt < 8 && !wss; attempt += 1) {
          try {
            wss = await listenOn(persisted)
            log('bridge reusing persisted port ' + persisted)
          } catch (e) {
            log('bridge bind failed on persisted port ' + persisted + ' attempt ' + (attempt + 1) + ': ' + String(e && e.message || e))
            if (e && e.code === 'EADDRINUSE' && attempt < 7) await new Promise((r) => setTimeout(r, 250))
            else break
          }
        }
      }
      if (!wss) {
        wss = await listenOn(0)
        log('bridge fell back to ephemeral port')
      }
    }
    state.wss = wss
    state.port = wss.address().port
    await writePrivate(serverPath, JSON.stringify({ host: '127.0.0.1', port: state.port, pid: process.pid, protocol: PROTOCOL_VERSION, extId: EXTENSION_ID }) + '\n')
    wss.on('connection', onConnection)
    heartbeatTimer = setInterval(() => { if (state.conn && state.conn.readyState === 1) send(state.conn, { type: 'ping', t: now() }) }, 20000)
    if (heartbeatTimer.unref) heartbeatTimer.unref()
    log('bridge listening ' + state.port)
    return state.port
  }

  function request(method, params = {}, options = {}) {
    if (!state.conn || !state.helloOk) return Promise.reject(fail('NOT_CONNECTED', 'extension bridge is not connected; call edge_status and pair/connect first', { sent: false, unknownOutcome: false, remote: false, reason: 'NOT_CONNECTED' }))
    const id = 'r' + (nextId++)
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000
    const signal = options.signal
    return new Promise((resolve, reject) => {
      let settled = false
      const onAbort = () => finish(fail('ABORTED', 'request aborted: ' + method, { sent: true, unknownOutcome: true, remote: false, reason: options.abortReason || 'USER_CANCELLED' }))
      const cleanup = () => {
        clearTimeout(timer)
        if (signal) { try { signal.removeEventListener('abort', onAbort) } catch {} }
      }
      const finish = (error, value) => {
        if (settled) return
        settled = true; cleanup(); pending.delete(id)
        if (error) reject(error); else resolve(value)
      }
      const timer = setTimeout(() => finish(fail('TIMEOUT', 'extension did not answer ' + method, { sent: true, unknownOutcome: true, hostTimeout: true, remote: false, reason: 'HOST_TIMEOUT' })), timeoutMs)
      if (signal) {
        if (signal.aborted) { finish(fail('ABORTED', 'request aborted before send: ' + method, { sent: false, unknownOutcome: false, remote: false, reason: 'USER_CANCELLED' })); return }
        try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
      }
      pending.set(id, { resolve: (v) => finish(null, v), reject: (e) => finish(e), timer })
      try { state.conn.send(JSON.stringify({ type: 'call', id, method, params })) } catch (e) { finish(fail('SEND_FAILED', 'could not send ' + method + ': ' + String(e && e.message || e), { sent: false, unknownOutcome: true, remote: false, reason: 'SEND_FAILED' })) }
    })
  }

  async function revoke() {
    const had = !!state.token
    await setToken('')
    state.helloOk = false
    state.pairing = null
    try { await fs.unlink(codePath) } catch {}
    if (state.conn && state.conn.readyState === 1) {
      send(state.conn, { type: 'event', name: 'revoked' })
      try { state.conn.close(1000, 'revoked') } catch {}
    }
    audit({ action: 'revoke', hadToken: had })
    return { ok: true, hadToken: had }
  }

  async function close() {
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    rejectPending('CLOSED')
    if (state.conn) { try { state.conn.terminate() } catch {} }
    if (state.wss) await new Promise((res) => state.wss.close(() => res()))
    state.conn = null; state.helloOk = false; state.wss = null
  }

  return {
    start, close, request, revoke, getStatus, ensurePairingCode, pairingInfo, audit,
    get state() { return state }, allowedHosts, maxSnapshotChars, stateDir, codePath, tokenPath,
    async getConnection() { return state.conn },
  }
}
