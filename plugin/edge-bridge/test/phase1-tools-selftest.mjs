// Phase 1 tools selftest: six edge_* tool specs against a live bridge server + fake extension client.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBridgeServer, EXTENSION_ID } from '../lib/bridge-server.js'
import { buildToolSpecs, safeAuditErrorCode } from '../lib/tools.js'
import { WebSocket } from '../vendor/ws/wrapper.mjs'

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-bridge-tools-'))
const cfg = { allowedHosts: ['cnki.net', '*.cnki.net'], maxSnapshotChars: 20000 }
const server = createBridgeServer({ port: 0, allowedHosts: cfg.allowedHosts, maxSnapshotChars: cfg.maxSnapshotChars, stateDir: dir })
const port = await server.start()
const specs = buildToolSpecs(server, cfg, Promise.resolve())
const names = specs.map((s) => s.name).sort()
const phase1Names = ['edge_read', 'edge_revoke', 'edge_screenshot', 'edge_snapshot', 'edge_status', 'edge_tabs']
const phase2Names = ['edge_click', 'edge_navigate', 'edge_select', 'edge_type', 'edge_wait_for']
assert.deepEqual(names, [...phase1Names, ...phase2Names].sort())
for (const n of phase1Names) assert.ok(names.includes(n), 'phase1 tool still registered: ' + n)
assert.equal(names.includes('edge_restore'), false, 'R56: edge_restore candidate is NOT registered by default')
const restoreCandidateSpecs = buildToolSpecs(server, { ...cfg, enableRestore: true }, Promise.resolve())
assert.equal(restoreCandidateSpecs.length, 12, 'R56: restore candidate only appears with explicit enableRestore config')
assert.ok(restoreCandidateSpecs.some((s) => s.name === 'edge_restore'))
console.log('[PASS] 11 default tools (6 phase1 + 5 phase2; edge_restore default OFF, 12 only with explicit enableRestore): ' + names.join(', '))
const byName = Object.fromEntries(specs.map((s) => [s.name, s]))

const code = (await fs.readFile((await server.ensurePairingCode()).codeFile, 'utf8')).trim()
const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws', { origin: 'chrome-extension://' + EXTENSION_ID })
const queue = []; const waiters = []
ws.on('message', (d) => { const m = JSON.parse(String(d)); if (waiters.length) waiters.shift()(m); else queue.push(m) })
const next = (t = 2000) => queue.length ? Promise.resolve(queue.shift()) : new Promise((res, rej) => { const tm = setTimeout(() => rej(new Error('timeout')), t); waiters.push((m) => { clearTimeout(tm); res(m) }) })
await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej) })
ws.send(JSON.stringify({ type: 'pair', code, extId: EXTENSION_ID, protocol: 1, version: '0.1.0' }))
const paired = await next(); assert.equal(paired.type, 'pair_ok')
const token = paired.token
ws.send(JSON.stringify({ type: 'hello', token, extId: EXTENSION_ID, protocol: 1, version: '0.1.0' }))
assert.equal((await next()).type, 'hello_ok')

ws.on('message', (d) => {
  const m = JSON.parse(String(d))
  if (m.type !== 'call') return
  let result
  if (m.method === 'tabs.list') result = { tabs: [ { tabId: 11, url: 'https://www.cnki.net/kns', title: 'CNKI', frozen: false, discarded: false, status: 'complete', active: true, pageState: 'READY' }, { tabId: 12, url: 'https://evil.example/x', title: 'Evil' }, { tabId: 13, url: 'https://www.cnki.net/unknown', title: 'CNKI-unknown' } ] }
  else if (m.method === 'page.read') result = { title: 'CNKI', url: 'https://www.cnki.net/kns', text: 'hello world', links: [{ text: 'l', href: 'https://www.cnki.net/a' }] }
  else if (m.method === 'page.snapshot') result = { title: 'CNKI', url: 'https://www.cnki.net/kns', text: 'hello world', elements: [{ ref: 'e0', role: 'a', name: 'link' }] }
  else if (m.method === 'page.screenshot') result = { data: Buffer.from('fake-png-bytes').toString('base64'), mime: 'image/png' }
  else result = {}
  ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, result }))
})

const st = await byName.edge_status.execute({})
assert.ok(st.includes('"connected": true') && st.includes('allowedHosts') && !st.includes(token))
console.log('[PASS] edge_status: connected true, no token in output')
const tabsOut = await byName.edge_tabs.execute({})
assert.ok(tabsOut.includes('11') && tabsOut.includes('cnki.net') && !tabsOut.includes('evil.example'))
const tabsParsed = JSON.parse(tabsOut)
const t11 = tabsParsed.tabs.find((t) => t.tabId === 11)
const t13 = tabsParsed.tabs.find((t) => t.tabId === 13)
assert.equal(t11.frozen, false); assert.equal(t11.discarded, false); assert.equal(t11.status, 'complete'); assert.equal(t11.active, true); assert.equal(t11.pageState, 'READY')
for (const k of ['frozen', 'discarded', 'status', 'active', 'pageState']) assert.equal(t13[k], 'unknown')
console.log('[PASS] edge_tabs: lifecycle fields exposed; missing fields are unknown')
const readOut = await byName.edge_read.execute({ tabId: 11 })
assert.ok(readOut.includes('CNKI') && readOut.includes('hello world'))
console.log('[PASS] edge_read: returns title/url/text')
const readAuditOk = server.state.audit.filter((a) => a.action === 'edge_read').slice(-1)[0]
assert.equal(readAuditOk.ok, true); assert.equal(readAuditOk.status, 'success'); assert.ok(readAuditOk.requestId); assert.ok(readAuditOk.time); assert.ok(!JSON.stringify(readAuditOk).includes('hello world'))
await assert.rejects(() => byName.edge_read.execute({ tabId: 12 }), /HOST_NOT_ALLOWED/)
await assert.rejects(() => byName.edge_read.execute({ tabId: 999 }), /TAB_NOT_SHARED/)
const readAuditErr = server.state.audit.filter((a) => a.action === 'edge_read').slice(-1)[0]
assert.equal(readAuditErr.ok, false); assert.equal(readAuditErr.status, 'error'); assert.equal(readAuditErr.errorCode, 'TAB_NOT_SHARED'); assert.ok(readAuditErr.requestId)
console.log('[PASS] edge_read rejects HOST_NOT_ALLOWED / TAB_NOT_SHARED; success+failure audited with requestId/errorCode')
const snapOut = await byName.edge_snapshot.execute({ tabId: 11 })
assert.ok(snapOut.includes('"ref": "e0"'))
const snapAuditOk = server.state.audit.filter((a) => a.action === 'edge_snapshot').slice(-1)[0]
assert.equal(snapAuditOk.ok, true); assert.equal(snapAuditOk.status, 'success'); assert.ok(snapAuditOk.requestId)
await assert.rejects(() => byName.edge_snapshot.execute({ tabId: 999 }), /TAB_NOT_SHARED/)
const snapAuditErr = server.state.audit.filter((a) => a.action === 'edge_snapshot').slice(-1)[0]
assert.equal(snapAuditErr.ok, false); assert.equal(snapAuditErr.status, 'error'); assert.equal(snapAuditErr.errorCode, 'TAB_NOT_SHARED'); assert.ok(snapAuditErr.requestId)
const ids = server.state.audit.filter((a) => a.requestId).map((a) => a.requestId); assert.equal(new Set(ids).size, ids.length)
console.log('[PASS] edge_snapshot success/failure audited; requestIds unique')
assert.equal(safeAuditErrorCode({ message: 'TAB_FROZEN: x' }), 'TAB_FROZEN')
assert.equal(safeAuditErrorCode({ code: 'x'.repeat(500) }), 'ERROR')
{
  const origStringify = JSON.stringify
  JSON.stringify = function (value, ...rest) {
    if (value && value.title === 'CNKI' && Array.isArray(value.elements)) throw new Error('FORMAT_BOOM: snapshot serialization failed')
    return origStringify(value, ...rest)
  }
  const beforeAudit = server.state.audit.length
  try { await assert.rejects(() => byName.edge_snapshot.execute({ tabId: 11 }), /FORMAT_BOOM/) }
  finally { JSON.stringify = origStringify }
  const added = server.state.audit.slice(beforeAudit)
  assert.equal(added.length, 1)
  assert.equal(added[0].action, 'edge_snapshot'); assert.equal(added[0].ok, false); assert.equal(added[0].status, 'error'); assert.equal(added[0].errorCode, 'FORMAT_BOOM')
  console.log('[PASS] R55a-fix: snapshot formatting exception logs exactly one failure audit (no success audit); errorCode sanitized')
}
const shot = await byName.edge_screenshot.execute({ tabId: 11 })
const m = shot.match(/Screenshot saved: (\S+)/); assert.ok(m)
await fs.access(m[1]); await fs.unlink(m[1])
console.log('[PASS] edge_screenshot: png written and path returned')
const rv = await byName.edge_revoke.execute({})
assert.ok(rv.includes('revoked')); assert.equal(server.getStatus().tokenPresent, false)
console.log('[PASS] edge_revoke: token cleared')
await server.close(); ws.close()
console.log('PHASE1_TOOLS_SELFTEST_OK ' + JSON.stringify({ port, tools: names.length, restoreCandidateWithConfig: restoreCandidateSpecs.length }))
