// Phase 1 bridge-server selftest (non-Edge): origin strictness, pairing, token, rotate, revoke, request/audit.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBridgeServer, EXTENSION_ID } from '../lib/bridge-server.js'
import { WebSocket } from '../vendor/ws/wrapper.mjs'

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-bridge-phase1-'))
const server = createBridgeServer({ port: 0, allowedHosts: ['cnki.net', '*.cnki.net'], stateDir: dir })
const port = await server.start()
const url = 'ws://127.0.0.1:' + port + '/ws'
const origin = 'chrome-extension://' + EXTENSION_ID
let checks = 0
const pass = (name) => { checks += 1; console.log('[PASS] ' + name) }

function q(ws) {
  const queue = []; const waiters = []
  ws.on('message', (d) => { let m; try { m = JSON.parse(String(d)) } catch { return } if (waiters.length) waiters.shift()(m); else queue.push(m) })
  return (t = 2000) => queue.length ? Promise.resolve(queue.shift()) : new Promise((res, rej) => { const tm = setTimeout(() => rej(new Error('timeout')), t); waiters.push((m) => { clearTimeout(tm); res(m) }) })
}
function open(o) { return new Promise((res, rej) => { const ws = new WebSocket(url, { origin: o }); ws.once('open', () => res(ws)); ws.once('error', rej) }) }
function closed(ws) { return new Promise((res) => ws.once('close', (code) => res(code))) }
function rejected(o) { return new Promise((res, rej) => { const ws = new WebSocket(url, { origin: o }); const t = setTimeout(() => rej(new Error('timeout')), 2000); ws.once('close', (c) => { clearTimeout(t); res(c) }); ws.once('error', () => {}) }) }

assert.equal(server.state.wss.address().address, '127.0.0.1'); pass('server bound to 127.0.0.1')
const pi = await server.ensurePairingCode()
assert.equal(pi.codeFile, path.join(dir, 'pairing-code'))
const code = (await fs.readFile(pi.codeFile, 'utf8')).trim()
assert.ok(/^\d{6}$/.test(code)); assert.equal((await fs.stat(pi.codeFile)).mode & 0o777, 0o600)
pass('pairing code file 0600, 6 digits, TTL ' + pi.expiresAt)

assert.equal(await rejected(origin + '/'), 1008); pass('origin with trailing slash rejected (strict Origin)')
assert.equal(await rejected('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 1008); pass('wrong extension id rejected')
assert.equal(await rejected('https://evil.example'), 1008); pass('https origin rejected')

// hello without valid token -> AUTH_FAILED
let ws = await open(origin); let next = q(ws)
ws.send(JSON.stringify({ type: 'hello', token: 'x', extId: EXTENSION_ID, protocol: 1, version: '0.1.0' }))
let m = await next(); assert.equal(m.type, 'error'); assert.equal(m.code, 'AUTH_FAILED'); await closed(ws)
pass('hello with bad token -> AUTH_FAILED')

// wrong pair code then right code
ws = await open(origin); next = q(ws)
const wrong = code === '000000' ? '000001' : '000000'
ws.send(JSON.stringify({ type: 'pair', code: wrong, extId: EXTENSION_ID, protocol: 1, version: '0.1.0' }))
m = await next(); assert.equal(m.type, 'error'); assert.equal(m.code, 'PAIR_INVALID')
ws.send(JSON.stringify({ type: 'pair', code, extId: EXTENSION_ID, protocol: 1, version: '0.1.0' }))
m = await next(); assert.equal(m.type, 'pair_ok'); assert.ok(/^[0-9a-f]{64}$/.test(m.token))
const token1 = m.token
const tf = path.join(dir, 'token'); assert.equal((await fs.readFile(tf, 'utf8')).trim(), token1); assert.equal((await fs.stat(tf)).mode & 0o777, 0o600)
assert.equal(server.getStatus().connected, true)
pass('pair wrong -> PAIR_INVALID; right code -> pair_ok token (0600) + connected')

// request/response roundtrip
const rp = server.request('tabs.list', {})
m = await next(); assert.equal(m.type, 'call'); assert.equal(m.method, 'tabs.list')
ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, result: { tabs: [{ tabId: 5, url: 'https://www.cnki.net/', title: 'CNKI' }] } }))
const r = await rp; assert.equal(r.tabs[0].tabId, 5); pass('request/response roundtrip (tabs.list)')

// rotate -> old token invalid, new token valid
ws.send(JSON.stringify({ type: 'rotate', token: token1 }))
m = await next(); assert.equal(m.type, 'rotate_ok'); assert.notEqual(m.token, token1); const token2 = m.token
let ws2 = await open(origin); let next2 = q(ws2)
ws2.send(JSON.stringify({ type: 'hello', token: token1, extId: EXTENSION_ID, protocol: 1, version: '0.1.0' }))
m = await next2(); assert.equal(m.type, 'error'); assert.equal(m.code, 'AUTH_FAILED'); await closed(ws2)
ws2 = await open(origin); next2 = q(ws2)
ws2.send(JSON.stringify({ type: 'hello', token: token2, extId: EXTENSION_ID, protocol: 1, version: '0.1.0' }))
m = await next2(); assert.equal(m.type, 'hello_ok'); pass('rotate -> old token AUTH_FAILED; new token hello_ok')

// revoke -> token gone, connection closed
ws2.send(JSON.stringify({ type: 'revoke', token: token2 }))
m = await next2(); assert.equal(m.type, 'revoke_ok')
assert.equal(server.getStatus().tokenPresent, false)
let gone = false; try { await fs.access(tf) } catch { gone = true } ; assert.equal(gone, true)
pass('revoke -> revoke_ok, token file removed, tokenPresent false')

const auditActions = server.state.audit.map((a) => a.action)
assert.ok(auditActions.includes('pair_ok') && auditActions.includes('hello_ok') && auditActions.includes('rotate_ok') && auditActions.includes('revoke_ok') && auditActions.includes('origin_rejected'))
pass('audit contains origin_rejected/pair_ok/hello_ok/rotate_ok/revoke_ok')

await server.close()
console.log('PHASE1_BRIDGE_SELFTEST_OK ' + JSON.stringify({ port, checks }))
