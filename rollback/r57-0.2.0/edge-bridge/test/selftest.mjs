// Phase 0 probe — non-Edge loopback protocol self-test (uses the vendored ws client + server).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { startProbeServer } from '../lib/server.js'
import { WebSocket } from '../vendor/ws/wrapper.mjs'
import { extensionIdFromManifestKey } from '../lib/extension-id.js'
import { hostInAllowList } from '../lib/allowlist.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(path.join(here, '../extension/manifest.json'), 'utf8'))
const extId = extensionIdFromManifestKey(manifest.key)
const logs = []
const srv = await startProbeServer({ port: 0, pingIntervalMs: 60000, log: (line) => logs.push(line) })
const port = srv.state.port
const url = 'ws://127.0.0.1:' + port + '/ws'

function messageQueue(ws) {
  const queue = []
  const waiters = []
  ws.on('message', (data) => {
    let m; try { m = JSON.parse(String(data)) } catch { return }
    if (waiters.length) waiters.shift()(m); else queue.push(m)
  })
  return (timeoutMs = 2000) => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting for WS message')), timeoutMs)
    waiters.push((m) => { clearTimeout(t); resolve(m) })
  })
}

function open(url, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options)
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

function closeCode(ws) { return new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('timeout waiting for close')), 2000); ws.once('close', (code) => { clearTimeout(t); resolve(code) }); ws.once('error', () => {}) }) }

function rejected(options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options)
    const t = setTimeout(() => reject(new Error('timeout waiting for rejection')), 2000)
    ws.once('close', (code) => { clearTimeout(t); resolve(code) })
    ws.once('error', () => {})
  })
}

let checks = 0
const passed = (name) => { checks += 1; console.log('[PASS] ' + name) }

assert.equal(srv.wss.address().address, '127.0.0.1')
passed('server bound to 127.0.0.1')
assert.ok(Number.isInteger(port) && port > 0 && port < 65536)
passed('random port assigned: ' + port)

// --- positive: chrome-extension://<id> Origin, hello -> hello_ok, ping -> pong, unknown -> E_METHOD
const good = await open(url, { origin: 'chrome-extension://' + extId })
passed('WS with chrome-extension origin connected')
const next = messageQueue(good)
good.send(JSON.stringify({ type: 'hello', protocol: 1, extId, version: '0.1.0' }))
const hello = await next()
assert.equal(hello.type, 'hello_ok')
assert.equal(hello.protocol, 1)
assert.equal(hello.port, port)
passed('hello -> hello_ok (protocol 1, port echoed)')
good.send(JSON.stringify({ type: 'ping', id: 'p1', t: Date.now() }))
const pong = await next()
assert.equal(pong.type, 'pong'); assert.equal(pong.id, 'p1')
passed('ping -> pong (id echoed)')
good.send(JSON.stringify({ type: 'bogus' }))
const err = await next()
assert.equal(err.type, 'error'); assert.equal(err.code, 'E_METHOD')
passed('unknown message type -> error E_METHOD')
const closedGood = closeCode(good)
good.close(1000, 'selftest done')
assert.equal(await closedGood, 1000)
passed('client close code 1000')

// --- negative: no Origin / http Origin / malformed chrome-extension Origin -> 1008
assert.equal(await rejected(undefined), 1008)
passed('no Origin -> close 1008')
assert.equal(await rejected({ origin: 'https://evil.example' }), 1008)
passed('http(s) Origin -> close 1008')
assert.equal(await rejected({ origin: 'chrome-extension://abc' }), 1008)
passed('malformed chrome-extension Origin -> close 1008')

// --- server state recorded the exact Origin and hello
assert.equal(srv.state.lastHello.extId, extId)
assert.ok(srv.state.origins.includes('chrome-extension://' + extId))
assert.ok(srv.state.rejectedOrigins.includes(null))
assert.ok(srv.state.rejectedOrigins.includes('https://evil.example'))
assert.ok(srv.state.connections >= 4)
passed('server recorded exact Origin (' + ('chrome-extension://' + extId) + ') and rejected origins')
const kinds = logs.map(l => { try { return JSON.parse(l).kind } catch { return null } })
assert.ok(kinds.includes('listening') && kinds.includes('connection') && kinds.includes('hello') && kinds.includes('origin_rejected'))
passed('structured server log lines include listening/connection/hello/origin_rejected')

// --- allowlist helper sanity
assert.equal(hostInAllowList('cnki.net', ['cnki.net', '*.cnki.net']), true)
assert.equal(hostInAllowList('www.cnki.net', ['cnki.net', '*.cnki.net']), true)
assert.equal(hostInAllowList('evilcnki.net', ['cnki.net', '*.cnki.net']), false)
passed('allowlist helper: exact + subdomain match; lookalike rejected')

await srv.close()
console.log('PHASE0_SELFTEST_OK ' + JSON.stringify({ port, extId, checks, connections: srv.state.connections, origins: srv.state.origins.length, rejected: srv.state.rejectedOrigins.length }))
