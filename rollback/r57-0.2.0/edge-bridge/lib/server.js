// DSH Edge Bridge — Phase 0 minimal loopback WebSocket probe server.
// Binds ONLY 127.0.0.1, random port by default (port 0).
// Accepts chrome-extension://<id> Origins only and RECORDS the exact Origin header seen.
// Protocol v1 (probe subset): hello -> hello_ok, ping -> pong, server ping, event -> log.
import { WebSocketServer } from '../vendor/ws/wrapper.mjs'
import { PROTOCOL_VERSION, MSG, parseMessage, errorMessage } from './protocol.js'

const ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}\/?$/

function defaultLog(line) { process.stdout.write(line + '\n') }

/**
 * @param {{port?: number, log?: (line: string) => void, pingIntervalMs?: number}} opts
 * @returns {Promise<{wss: any, state: any, close: () => Promise<void>}>}
 */
export function startProbeServer({ port = 0, log = defaultLog, pingIntervalMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port, path: '/ws', maxPayload: 256 * 1024 })
    const state = {
      host: '127.0.0.1', port: null, connections: 0,
      origins: [], rejectedOrigins: [], lastOrigin: null, lastHello: null,
      messages: 0, connectionsOpen: 0, startedAt: new Date().toISOString(),
    }
    let keepalive = null
    let closed = false
    const emit = (kind, detail = {}) => log(JSON.stringify({ t: new Date().toISOString(), kind, ...detail }))

    wss.on('listening', () => {
      const addr = wss.address()
      state.port = typeof addr === 'object' && addr ? addr.port : port
      emit('listening', { host: '127.0.0.1', port: state.port, path: '/ws', protocol: PROTOCOL_VERSION })
      keepalive = setInterval(() => {
        for (const client of wss.clients) {
          if (client.readyState === 1) { try { client.send(JSON.stringify({ type: MSG.PING, t: Date.now() })) } catch {} }
        }
      }, pingIntervalMs)
      if (typeof keepalive.unref === 'function') keepalive.unref()
      resolve({
        wss, state,
        close: async () => {
          if (closed) return
          closed = true
          if (keepalive) clearInterval(keepalive)
          for (const c of wss.clients) { try { c.terminate() } catch {} }
          await new Promise((res) => wss.close(() => res()))
          emit('closed', { port: state.port })
        },
      })
    })
    wss.on('error', (err) => { emit('server_error', { message: String(err && err.message || err) }); reject(err) })

    wss.on('connection', (ws, req) => {
      const origin = req.headers.origin
      state.connections += 1
      state.connectionsOpen += 1
      state.lastOrigin = origin ?? null
      state.origins.push(origin ?? null)
      emit('connection', { origin: origin ?? null, remote: req.socket.remoteAddress, n: state.connections })
      const originOk = typeof origin === 'string' && ORIGIN_RE.test(origin)
      if (!originOk) {
        state.rejectedOrigins.push(origin ?? null)
        emit('origin_rejected', { origin: origin ?? null })
        ws.close(1008, 'ORIGIN_REJECTED')
        return
      }
      let helloSeen = false
      ws.on('message', (data) => {
        state.messages += 1
        const msg = parseMessage(data)
        if (!msg) {
          try { ws.send(JSON.stringify(errorMessage('BAD_JSON', 'expected JSON object with a string type'))) } catch {}
          return
        }
        if (msg.type === MSG.HELLO) {
          helloSeen = true
          state.lastHello = {
            extId: msg.extId ?? null, version: msg.version ?? null, protocol: msg.protocol ?? null,
            at: new Date().toISOString(),
          }
          emit('hello', { extId: msg.extId ?? null, version: msg.version ?? null, protocol: msg.protocol ?? null })
          try { ws.send(JSON.stringify({ type: MSG.HELLO_OK, protocol: PROTOCOL_VERSION, server: 'dsh-edge-bridge-phase0', port: state.port })) } catch {}
          return
        }
        if (!helloSeen) {
          try { ws.send(JSON.stringify(errorMessage('HELLO_REQUIRED', 'send hello first'))) } catch {}
          return
        }
        if (msg.type === MSG.PING) {
          emit('ping', { id: msg.id ?? null })
          try { ws.send(JSON.stringify({ type: MSG.PONG, id: msg.id ?? null, t: Date.now() })) } catch {}
          return
        }
        if (msg.type === MSG.PONG) { return }
        if (msg.type === MSG.EVENT) {
          emit('extension_event', { name: msg.name ?? null, detail: msg.detail ?? null })
          return
        }
        try { ws.send(JSON.stringify(errorMessage('E_METHOD', 'unknown message type: ' + msg.type))) } catch {}
      })
      ws.on('close', (code, reason) => {
        state.connectionsOpen = Math.max(0, state.connectionsOpen - 1)
        emit('closed', { code, reason: String(reason || ''), origin: origin ?? null, extId: state.lastHello?.extId ?? null })
      })
      ws.on('error', (err) => emit('ws_error', { message: String(err && err.message || err), origin: origin ?? null }))
    })
  })
}
