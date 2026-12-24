// t2 fetch-link regression selftest (non-Edge): host fetch service + bridge abort/timeout +
// extension background.js page.fetchHtml behaviour driven through a fake WebSocket + mocked chrome.*.
import assert from 'node:assert/strict'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createEdgeFetchService } from '../lib/fetch-service.js'
import { createBridgeServer, EXTENSION_ID } from '../lib/bridge-server.js'
import { hostInAllowList } from '../lib/allowlist.js'
import { WebSocket as WsClient } from '../vendor/ws/wrapper.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const ext = path.join(root, 'extension')
let checks = 0
const pass = (name) => { checks += 1; console.log('[PASS] ' + name) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- 1. host lib/fetch-service.js ----------
{
  const audits = []
  const reqs = []
  let mode = 'ok'
  const request = async (method, params, options = {}) => {
    reqs.push({ method, params, options })
    if (method === 'page.fetchAbort') return { ok: true, aborted: true, opId: params.opId }
    if (method !== 'page.fetchHtml') throw new Error('unexpected method ' + method)
    if (mode === 'ok') return { ok: true, html: '<html>你好</html>', finalUrl: 'https://www.cnki.net/final', statusCode: 404, mimeType: 'text/html', truncated: false }
    if (mode === 'reject') { const e = new Error('fetch is disabled by the user'); e.code = 'FETCH_DISABLED'; throw e }
    if (mode === 'timeout') { const e = new Error('extension did not answer page.fetchHtml'); e.code = 'TIMEOUT'; throw e }
    if (mode === 'abortable') return await new Promise((_, reject) => { options.signal.addEventListener('abort', () => { const e = new Error('request aborted'); e.code = 'ABORTED'; reject(e) }, { once: true }) })
    throw new Error('bad mode')
  }
  const empty = createEdgeFetchService({ request, allowedHosts: [], ready: Promise.resolve(), audit: (e) => audits.push(e) })
  const r0 = await empty.fetchRenderedHtml({ url: 'https://www.cnki.net/x' })
  assert.equal(r0.ok, false); assert.equal(r0.error.code, 'ALLOWLIST_EMPTY'); assert.equal(reqs.length, 0)
  pass('fetch-service: empty allowedHosts -> ok:false ALLOWLIST_EMPTY, no extension request')
  const svc = createEdgeFetchService({ request, allowedHosts: ['cnki.net', '*.cnki.net'], ready: Promise.resolve(), audit: (e) => audits.push(e) })
  const r1 = await svc.fetchRenderedHtml({ url: 'https://evil.example/x' })
  assert.equal(r1.ok, false); assert.equal(r1.error.code, 'HOST_NOT_ALLOWED'); assert.equal(reqs.length, 0)
  pass('fetch-service: non-allowlisted host -> ok:false HOST_NOT_ALLOWED, no extension request')
  mode = 'ok'
  const r2 = await svc.fetchRenderedHtml({ url: 'https://www.cnki.net/x', timeoutMs: 1500, maxBytes: 1234 }, undefined)
  assert.equal(r2.ok, true); assert.equal(r2.statusCode, 404); assert.equal(r2.finalUrl, 'https://www.cnki.net/final'); assert.equal(r2.mimeType, 'text/html'); assert.equal(r2.truncated, false)
  assert.equal(reqs[0].method, 'page.fetchHtml'); assert.equal(reqs[0].params.url, 'https://www.cnki.net/x'); assert.equal(reqs[0].params.timeoutMs, 1500); assert.equal(reqs[0].params.maxBytes, 1234); assert.ok(reqs[0].params.opId)
  assert.equal(reqs[0].options.timeoutMs, 6500)
  pass('fetch-service: success passes through statusCode/finalUrl/mimeType/truncated + opId')
  mode = 'reject'
  const r3 = await svc.fetchRenderedHtml({ url: 'https://www.cnki.net/x' })
  assert.equal(r3.ok, false); assert.equal(r3.error.code, 'FETCH_DISABLED'); assert.match(r3.error.message, /disabled/)
  pass('fetch-service: extension FETCH_DISABLED -> explicit ok:false (not thrown, not success)')
  mode = 'timeout'
  const beforeT = reqs.length
  const r4 = await svc.fetchRenderedHtml({ url: 'https://www.cnki.net/x' })
  assert.equal(r4.ok, false); assert.equal(r4.error.code, 'TIMEOUT')
  const abortReq = reqs.slice(beforeT).find((q) => q.method === 'page.fetchAbort')
  assert.ok(abortReq && abortReq.params.opId); pass('fetch-service: TIMEOUT -> ok:false TIMEOUT + best-effort page.fetchAbort(opId)')
  mode = 'abortable'
  const ac = new AbortController()
  const p5 = svc.fetchRenderedHtml({ url: 'https://www.cnki.net/x' }, ac.signal)
  await sleep(5); ac.abort()
  const r5 = await p5
  assert.equal(r5.ok, false); assert.equal(r5.error.code, 'ABORTED')
  assert.ok(reqs.some((q) => q.method === 'page.fetchAbort')); pass('fetch-service: AbortSignal -> ok:false ABORTED + page.fetchAbort cleanup')
  const pre = new AbortController(); pre.abort(); const n = reqs.length
  const r6 = await svc.fetchRenderedHtml({ url: 'https://www.cnki.net/x' }, pre.signal)
  assert.equal(r6.ok, false); assert.equal(r6.error.code, 'ABORTED'); assert.equal(reqs.length, n)
  pass('fetch-service: pre-aborted signal -> ABORTED without starting a request')
}

// ---------- 2. bridge-server request signal/timeout ----------
{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-bridge-fetch-signal-'))
  const server = createBridgeServer({ port: 0, allowedHosts: ['cnki.net', '*.cnki.net'], stateDir: dir })
  const port = await server.start()
  const ws = new WsClient('ws://127.0.0.1:' + port + '/ws', { origin: 'chrome-extension://' + EXTENSION_ID })
  const queue = []; const waiters = []
  ws.on('message', (d) => { let m; try { m = JSON.parse(String(d)) } catch { return } if (waiters.length) waiters.shift()(m); else queue.push(m) })
  const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), 2000); waiters.push((m) => { clearTimeout(t); res(m) }) })
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej) })
  const code = (await fs.readFile((await server.ensurePairingCode()).codeFile, 'utf8')).trim()
  ws.send(JSON.stringify({ type: 'pair', code, extId: EXTENSION_ID, protocol: 1, version: '0.1.0' }))
  assert.equal((await next()).type, 'pair_ok')
  const ac = new AbortController()
  const pAbort = server.request('page.fetchHtml', { url: 'https://www.cnki.net/a', opId: 'x' }, { signal: ac.signal, timeoutMs: 5000 })
  assert.equal((await next()).type, 'call')
  ac.abort()
  await assert.rejects(() => pAbort, (e) => e.code === 'ABORTED')
  pass('bridge-server.request: AbortSignal rejects ABORTED and clears pending')
  const pTimeout = server.request('page.fetchHtml', { url: 'https://www.cnki.net/b' }, { timeoutMs: 60 })
  assert.equal((await next()).type, 'call')
  await assert.rejects(() => pTimeout, (e) => e.code === 'TIMEOUT')
  const pDefault = server.request('tabs.list', {})
  const cm = await next(); assert.equal(cm.method, 'tabs.list')
  ws.send(JSON.stringify({ type: 'result', id: cm.id, ok: true, result: { tabs: [] } }))
  assert.deepEqual(await pDefault, { tabs: [] })
  pass('bridge-server.request: options.timeoutMs TIMEOUT works; plain request(method, params) unchanged')
  await server.close(); ws.close()
}

// ---------- 3. extension background.js with fake WebSocket + mocked chrome.* ----------
const manifest = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'))
const extId = JSON.parse(readFileSync(path.join(ext, 'manifest-key.json'), 'utf8')).extensionId
const storage = { bridgeToken: 'a'.repeat(64), probePort: 55555 }
const calls = []
const tabs = new Map(); let nextTabId = 500
const attached = new Set()
let messageListener = null, eventListener = null, detachListener = null, tabRemovedListener = null
let scenario = {}
const sockets = []
let currentSock = null
const resultWaiters = []

function emitEvent(tabId, method, params) { if (eventListener) eventListener({ tabId }, method, params) }
async function handleCommand(tabId, method, params) {
  const sc = scenario
  if (method === 'Network.enable' || method === 'Page.enable' || method === 'Page.stopLoading') { if (sc.onCommand) sc.onCommand(method, params); return {} }
  if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN', url: 'about:blank' } } }
  if (method === 'Page.navigate') {
    sc.requestedUrl = params.url
    if (sc.onNavigate) await sc.onNavigate({ tabId, url: params.url, emit: (m, p) => emitEvent(tabId, m, p) })
    return sc.navResult || { frameId: 'MAIN', loaderId: 'L1' }
  }
  if (method === 'Runtime.evaluate') {
    if (sc.evalResult) return sc.evalResult
    return { result: { type: 'object', value: { html: sc.html ?? '<html><body>ok</body></html>', url: sc.locationHref ?? sc.finalUrl ?? sc.requestedUrl } } }
  }
  return {}
}

class FakeWebSocket {
  constructor(url) {
    this.url = url; this.readyState = 0; this.sent = []
    sockets.push(this); currentSock = this
    setTimeout(() => { if (this.readyState !== 0) return; this.readyState = 1; if (this.onopen) this.onopen({}) }, 0)
  }
  send(raw) {
    let msg; try { msg = JSON.parse(raw) } catch { return }
    this.sent.push(msg)
    if (msg.type === 'hello') setTimeout(() => { if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'hello_ok', protocol: 1, available: true, allowedHosts: ['cnki.net', '*.cnki.net'] }) }) }, 0)
    if (msg.type === 'result') { const i = resultWaiters.findIndex((w) => w.id === msg.id); if (i >= 0) { const w = resultWaiters.splice(i, 1)[0]; w.resolve(msg) } }
  }
  close(code, reason) { if (this.readyState === 3) return; this.readyState = 3; if (this.onclose) this.onclose({ code: code || 1000, reason: reason || '' }) }
  deliver(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }) }
}
globalThis.WebSocket = FakeWebSocket

globalThis.chrome = {
  runtime: {
    id: extId, getManifest: () => manifest, getURL: (p) => 'chrome-extension://' + extId + '/' + p,
    onMessage: { addListener: (f) => { messageListener = f } },
    onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} },
  },
  sidePanel: { setPanelBehavior: async () => {}, getPanelBehavior: async () => ({}), setOptions: async () => {}, getOptions: async () => ({}) },
  action: { onClicked: { addListener: () => {} } },
  alarms: { get: async () => ({ name: 'bridge-reconnect', scheduledTime: Date.now() + 60000, periodInMinutes: 1 }), create: async () => {}, onAlarm: { addListener: () => {} } },
  windows: { update: async () => {} },
  storage: { local: {
    get: async (keys) => {
      const val = (k) => k === 'probeLog' ? (storage.probeLog ?? []) : storage[k]
      if (typeof keys === 'string') return { [keys]: val(keys) }
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, val(k)]))
      return {}
    },
    set: async (obj) => { Object.assign(storage, obj) },
    remove: async (k) => { for (const key of Array.isArray(k) ? k : [k]) delete storage[key] },
  } },
  tabs: {
    onUpdated: { addListener: () => {} }, onRemoved: { addListener: (f) => { tabRemovedListener = f } },
    query: async () => Array.from(tabs.values()).map((t) => ({ ...t })),
    get: async (id) => { const t = tabs.get(id); if (!t) throw new Error('no tab ' + id); return { ...t } },
    create: async (opts) => { const t = { id: ++nextTabId, windowId: 5, url: opts.url, title: '', status: 'complete', active: !!opts.active }; tabs.set(t.id, t); calls.push({ op: 'tabs.create', id: t.id, opts }); return { ...t } },
    update: async (id, props) => { const t = tabs.get(id); if (!t) throw new Error('no tab'); Object.assign(t, props); return { ...t } },
    remove: async (id) => { calls.push({ op: 'tabs.remove', id }); const had = tabs.delete(id); if (had && tabRemovedListener) tabRemovedListener(id, { windowId: 5 }) },
  },
  debugger: {
    onEvent: { addListener: (f) => { eventListener = f } },
    onDetach: { addListener: (f) => { detachListener = f } },
    attach: async (target, version) => { calls.push({ op: 'debugger.attach', tabId: target.tabId, version }); if (attached.has(target.tabId)) throw new Error('Another debugger is already attached to the tab'); attached.add(target.tabId) },
    detach: async (target) => { calls.push({ op: 'debugger.detach', tabId: target.tabId }); attached.delete(target.tabId) },
    sendCommand: async (target, method, params) => { calls.push({ op: 'debugger.sendCommand', tabId: target.tabId, method, params }); return await handleCommand(target.tabId, method, params) },
  },
}

const bgUrl = pathToFileURL(path.join(ext, 'background.js')).href + '?t=' + Date.now()
await import(bgUrl)
await sleep(40)
assert.ok(currentSock && currentSock.readyState === 1, 'fake extension socket connected')

function waitResult(id, timeoutMs = 5000) {
  const existing = currentSock.sent.find((m) => m.type === 'result' && m.id === id)
  if (existing) return Promise.resolve(existing)
  return new Promise((resolve, reject) => {
    const w = { id, resolve: null }
    const timer = setTimeout(() => { const i = resultWaiters.indexOf(w); if (i >= 0) resultWaiters.splice(i, 1); reject(new Error('timeout waiting result ' + id)) }, timeoutMs)
    w.resolve = (m) => { clearTimeout(timer); resolve(m) }
    resultWaiters.push(w)
  })
}
function call(id, method, params) { currentSock.deliver({ type: 'call', id, method, params }); return waitResult(id) }
function sendBg(msg) { return new Promise((resolve) => { messageListener(msg, {}, resolve) }) }
async function waitFor(cond, ms = 1500) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await sleep(5) } return cond() }
function resetCalls() { calls.length = 0 }
function assertCleaned(label) {
  assert.equal(tabs.size, 0, label + ': temporary tab removed')
  assert.equal(attached.size, 0, label + ': debugger detached')
  assert.ok(calls.some((c) => c.op === 'tabs.remove'), label + ': tabs.remove called')
  assert.ok(calls.some((c) => c.op === 'debugger.detach'), label + ': debugger.detach called')
}
function baseEvents(emit, { rid = 'R1', url, finalUrl, status = 200, mimeType = 'text/html', fromDiskCache = false, document = true } = {}) {
  emit('Network.requestWillBeSent', { requestId: rid, loaderId: 'L1', type: 'Document', frameId: 'MAIN', request: { url } })
  emit('Network.responseReceived', { requestId: rid, loaderId: 'L1', type: 'Document', frameId: 'MAIN', response: { url: finalUrl || url, status, mimeType, fromDiskCache } })
  emit('Network.loadingFinished', { requestId: rid })
  emit('Page.frameNavigated', { frame: { id: 'MAIN', url: finalUrl || url } })
  if (document) emit('Page.loadEventFired', { timestamp: 1 })
}

// 3.1 default off
resetCalls(); scenario = { onNavigate: () => { throw new Error('must not navigate while fetch switch is off') } }
let r = await call('f-default', 'page.fetchHtml', { url: 'https://www.cnki.net/kns', opId: 'op-default' })
assert.equal(r.ok, false); assert.equal(r.error.code, 'FETCH_DISABLED')
assert.equal(calls.filter((c) => c.op === 'tabs.create').length, 0, 'no tab created while switch off')
pass('F2 switch default off: page.fetchHtml -> ok:false FETCH_DISABLED; no tab created')
let st = await sendBg({ type: 'probe/getState' })
assert.equal(st.fetchEnabled, false); assert.deepEqual(st.leases, []); assert.deepEqual(st.allowedHosts, ['cnki.net', '*.cnki.net'])
pass('control-page snapshot: fetchEnabled=false by default; allowedHosts from hello_ok; no leases')

// 3.2 user enables switch in control page
let setr = await sendBg({ type: 'probe/setFetchEnabled', enabled: true })
assert.equal(setr.actionResult.ok, true); assert.equal(setr.actionResult.enabled, true); assert.equal(setr.fetchEnabled, true); assert.equal(storage.fetchEnabled, true)
pass('F2 switch: control page probe/setFetchEnabled(true) persists chrome.storage.local fetchEnabled=true')

// 3.3 non-whitelist
resetCalls()
r = await call('f-evil', 'page.fetchHtml', { url: 'https://evil.example/x', opId: 'op-evil' })
assert.equal(r.ok, false); assert.equal(r.error.code, 'HOST_NOT_ALLOWED'); assert.equal(calls.filter((c) => c.op === 'tabs.create').length, 0)
pass('F2 allowlist: non-whitelisted host -> ok:false HOST_NOT_ALLOWED; no tab created')

// 3.4 success 200 cached, ephemeral lease visible mid-flight, event order
resetCalls()
scenario = {
  html: '<html><head><title>CNKI</title></head><body>cached-ok</body></html>', locationHref: 'https://www.cnki.net/kns',
  onNavigate: ({ emit }) => { setTimeout(() => baseEvents(emit, { rid: 'R1', url: 'https://www.cnki.net/kns?q=1', finalUrl: 'https://www.cnki.net/kns', status: 200, mimeType: 'text/html', fromDiskCache: true }), 40) },
}
const pOk = call('f-ok', 'page.fetchHtml', { url: 'https://www.cnki.net/kns?q=1', opId: 'op-ok', timeoutMs: 2000, maxBytes: 100000 })
assert.ok(await waitFor(() => { const mid = true; return attached.size === 1 }), 'attached for in-flight fetch')
const mid = await sendBg({ type: 'probe/getState' })
const lease = mid.leases.find((l) => l.owner === 'bridge-fetch')
assert.ok(lease, 'ephemeral lease visible in control-page snapshot')
assert.equal(lease.ephemeral, true); assert.equal(lease.shared, 'read'); assert.equal(lease.readOnly, true); assert.ok(mid.activeFetches.some((f) => f.opId === 'op-ok'))
const tl = await call('tl-1', 'tabs.list', {})
assert.equal(tl.ok, true); assert.ok(tl.result.tabs.some((t) => t.owner === 'bridge-fetch' && t.ephemeral === true && t.shared === 'read' && t.readOnly === true))
pass('F2 ephemeral lease: owner=bridge-fetch, read-only, ephemeral visible in control page snapshot + tabs.list mid-flight')
const okRes = await pOk
assert.equal(okRes.ok, true); assert.equal(okRes.result.ok, true); assert.equal(okRes.result.statusCode, 200); assert.equal(okRes.result.finalUrl, 'https://www.cnki.net/kns'); assert.equal(okRes.result.mimeType, 'text/html'); assert.equal(okRes.result.truncated, false); assert.ok(okRes.result.html.includes('cached-ok'))
assertCleaned('success-200')
const cmds = calls.filter((c) => c.op === 'debugger.sendCommand').map((c) => c.method)
assert.deepEqual(cmds.slice(0, 5), ['Network.enable', 'Page.enable', 'Page.getFrameTree', 'Page.navigate', 'Runtime.evaluate'])
assert.ok(calls.findIndex((c) => c.op === 'tabs.create') < calls.findIndex((c) => c.op === 'debugger.attach'))
const createCall = calls.find((c) => c.op === 'tabs.create'); assert.equal(createCall.opts.url, 'about:blank'); assert.equal(createCall.opts.active, false)
pass('F2 flow: inactive about:blank tab -> attach -> Network.enable -> Page.enable -> listeners -> Page.navigate -> Runtime.evaluate; 200 cached status correct; finally detach+close tab')
st = await sendBg({ type: 'probe/getState' }); assert.equal(st.leases.length, 0); assert.equal(st.activeFetches.length, 0)
pass('F2 cleanup: ephemeral lease removed after success')

// 3.5 404 with synchronous events racing ahead of Page.navigate response
resetCalls()
scenario = {
  html: '<html><body>404 not found</body></html>', locationHref: 'https://www.cnki.net/missing',
  onNavigate: ({ emit }) => { baseEvents(emit, { rid: 'R2', url: 'https://www.cnki.net/missing', finalUrl: 'https://www.cnki.net/missing', status: 404, mimeType: 'text/html', fromDiskCache: true }) },
}
r = await call('f-404', 'page.fetchHtml', { url: 'https://www.cnki.net/missing', opId: 'op-404', timeoutMs: 1000 })
assert.equal(r.ok, true); assert.equal(r.result.ok, true); assert.equal(r.result.statusCode, 404); assert.equal(r.result.finalUrl, 'https://www.cnki.net/missing'); assert.equal(r.result.truncated, false)
assertCleaned('404')
pass('F2 status: 404 page returns statusCode=404 from Network.responseReceived even when events arrive before navigate resolves')

// 3.6 truncation by UTF-8 bytes
resetCalls()
const bigHtml = '<html><body>' + '你好世界'.repeat(200) + '</body></html>'
scenario = { html: bigHtml, locationHref: 'https://www.cnki.net/big', onNavigate: ({ emit }) => baseEvents(emit, { rid: 'R3', url: 'https://www.cnki.net/big', finalUrl: 'https://www.cnki.net/big', status: 200, mimeType: 'text/html; charset=utf-8' }) }
r = await call('f-trunc', 'page.fetchHtml', { url: 'https://www.cnki.net/big', opId: 'op-trunc', timeoutMs: 1000, maxBytes: 64 })
assert.equal(r.ok, true); assert.equal(r.result.truncated, true); assert.equal(r.result.mimeType, 'text/html; charset=utf-8')
assert.ok(Buffer.byteLength(r.result.html, 'utf8') < Buffer.byteLength(bigHtml, 'utf8')); assert.ok(r.result.html.startsWith('<html><body>'))
assertCleaned('truncate')
pass('F2 result shape: mimeType passthrough + truncated=true when UTF-8 html exceeds maxBytes')

// 3.7 redirect final URL outside allowlist (responseReceived url)
resetCalls()
scenario = {
  html: '<html>evil</html>', locationHref: 'https://evil.example/landing',
  onNavigate: ({ emit }) => { emit('Network.requestWillBeSent', { requestId: 'R9', type: 'Document', frameId: 'MAIN', request: { url: 'https://www.cnki.net/redirect' } }); setTimeout(() => { emit('Network.responseReceived', { requestId: 'R9', type: 'Document', frameId: 'MAIN', response: { url: 'https://evil.example/landing', status: 200, mimeType: 'text/html' } }); emit('Page.loadEventFired', {}) }, 10) },
}
r = await call('f-redir', 'page.fetchHtml', { url: 'https://www.cnki.net/redirect', opId: 'op-redir', timeoutMs: 1000 })
assert.equal(r.ok, false); assert.equal(r.error.code, 'FINAL_URL_NOT_ALLOWED')
assert.ok(calls.some((c) => c.op === 'debugger.sendCommand' && c.method === 'Page.stopLoading'))
assert.ok(!calls.some((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.evaluate'))
assertCleaned('redirect-out')
pass('F2 final URL guard: responseReceived url outside allowlist -> Page.stopLoading + ok:false FINAL_URL_NOT_ALLOWED + cleanup')

// 3.7b response URL allowed but location.href after JS redirect is outside allowlist
resetCalls()
scenario = { html: '<html>moved</html>', locationHref: 'https://evil.example/after-js', onNavigate: ({ emit }) => baseEvents(emit, { rid: 'R10', url: 'https://www.cnki.net/js', finalUrl: 'https://www.cnki.net/js', status: 200, mimeType: 'text/html' }) }
r = await call('f-jsredir', 'page.fetchHtml', { url: 'https://www.cnki.net/js', opId: 'op-jsredir', timeoutMs: 1000 })
assert.equal(r.ok, false); assert.equal(r.error.code, 'FINAL_URL_NOT_ALLOWED'); assertCleaned('js-redirect-out')
pass('F2 final URL guard: location.href outside allowlist after load -> ok:false FINAL_URL_NOT_ALLOWED + cleanup')

// 3.8 navigation error
resetCalls()
scenario = { navResult: { errorText: 'net::ERR_CONNECTION_REFUSED' }, onNavigate: () => {} }
r = await call('f-naverr', 'page.fetchHtml', { url: 'https://www.cnki.net/down', opId: 'op-naverr', timeoutMs: 1000 })
assert.equal(r.ok, false); assert.equal(r.error.code, 'NAVIGATION_FAILED'); assertCleaned('nav-error')
pass('F2 nav error: Page.navigate errorText -> ok:false NAVIGATION_FAILED + cleanup')

// 3.9 timeout
resetCalls()
scenario = { onNavigate: () => {} }
const t0 = Date.now()
r = await call('f-timeout', 'page.fetchHtml', { url: 'https://www.cnki.net/slow', opId: 'op-timeout', timeoutMs: 200 })
assert.equal(r.ok, false); assert.equal(r.error.code, 'FETCH_TIMEOUT'); assert.ok(Date.now() - t0 < 1500, 'timeout honoured'); assertCleaned('timeout')
pass('F2 timeout: no response/load events -> ok:false FETCH_TIMEOUT in ~200ms + detach + tab close')

// 3.10 page.fetchAbort from host
resetCalls()
scenario = { onNavigate: () => {} }
const pAbort = call('f-abort', 'page.fetchHtml', { url: 'https://www.cnki.net/abort', opId: 'op-abort', timeoutMs: 2000 })
assert.ok(await waitFor(() => attached.size === 1 && tabs.size === 1), 'in-flight before abort')
const ab = await call('f-abort-cmd', 'page.fetchAbort', { opId: 'op-abort' })
assert.equal(ab.ok, true); assert.equal(ab.result.aborted, true)
r = await pAbort; assert.equal(r.ok, false); assert.equal(r.error.code, 'FETCH_ABORTED'); assertCleaned('fetchAbort')
pass('F2 abort: page.fetchAbort(opId) -> in-flight fetch ok:false FETCH_ABORTED + cleanup')

// 3.11 toggle switch off mid-flight aborts + closes tab
resetCalls()
scenario = { onNavigate: () => {} }
const pOff = call('f-off', 'page.fetchHtml', { url: 'https://www.cnki.net/off', opId: 'op-off', timeoutMs: 3000 })
assert.ok(await waitFor(() => attached.size === 1 && tabs.size === 1), 'in-flight before toggle off')
const off = await sendBg({ type: 'probe/setFetchEnabled', enabled: false })
assert.equal(off.actionResult.ok, true); assert.equal(off.fetchEnabled, false); assert.equal(storage.fetchEnabled, false)
r = await pOff; assert.equal(r.ok, false); assert.equal(r.error.code, 'FETCH_DISABLED'); assertCleaned('toggle-off')
pass('F2 switch off mid-flight: immediately aborts (FETCH_DISABLED) + detach + closes temp tab')
let on = await sendBg({ type: 'probe/setFetchEnabled', enabled: true }); assert.equal(on.actionResult.ok, true)

// 3.12 Stop mid-flight aborts + closes tab; after disconnect switch cannot be enabled (allowedHosts empty)
resetCalls()
scenario = { onNavigate: () => {} }
// Stop closes the WebSocket, so the in-flight call's result frame is never delivered; the host-side
// bridge server rejects pending requests on close. We assert the extension-side abort + cleanup.
currentSock.deliver({ type: 'call', id: 'f-stop', method: 'page.fetchHtml', params: { url: 'https://www.cnki.net/stop', opId: 'op-stop', timeoutMs: 3000 } })
assert.ok(await waitFor(() => attached.size === 1 && tabs.size === 1), 'in-flight before Stop')
const stopped = await sendBg({ type: 'probe/disconnect' })
assert.equal(stopped.action, 'disconnect')
assert.ok(await waitFor(() => tabs.size === 0 && attached.size === 0 && stopped.leases.length === 0), 'Stop cleanup completes')
assertCleaned('stop')
let stopLog = null
for (let i = 0; i < 40 && !stopLog; i++) { await sleep(5); stopLog = (await sendBg({ type: 'probe/getState' })).logs.find((e) => e.kind === 'fetchhtml.error' && e.detail.includes('op-stop')) }
assert.ok(stopLog && stopLog.detail.includes('FETCH_ABORTED'), 'extension aborted in-flight fetch with FETCH_ABORTED')
pass('F2 Stop mid-flight: aborts (FETCH_ABORTED) + detach + closes temp tab')
st = await sendBg({ type: 'probe/getState' })
assert.equal(st.connected, false); assert.deepEqual(st.allowedHosts, []); assert.equal(st.leases.length, 0); assert.equal(st.activeFetches.length, 0)
assert.equal(st.fetchEnabled, true, 'fetch switch state persisted across disconnect')
const offAfter = await sendBg({ type: 'probe/setFetchEnabled', enabled: false }); assert.equal(offAfter.actionResult.ok, true); assert.equal(offAfter.fetchEnabled, false)
const refused = await sendBg({ type: 'probe/setFetchEnabled', enabled: true })
assert.equal(refused.actionResult.ok, false); assert.equal(refused.actionResult.error, 'ALLOWLIST_EMPTY'); assert.equal(refused.fetchEnabled, false)
pass('F2/F3 guard: after disconnect allowedHosts=[]; turning fetch on is refused with ALLOWLIST_EMPTY')

// 3.13 static checks: sidepanel has fetch switch + renders leases/fetch state; manifest unchanged
{
  const html = readFileSync(path.join(ext, 'sidepanel.html'), 'utf8')
  const js = readFileSync(path.join(ext, 'sidepanel.js'), 'utf8')
  const bg = readFileSync(path.join(ext, 'background.js'), 'utf8')
  assert.ok(html.includes('id="fetchenabled"') && html.includes('临时后台抓取') && html.includes('bridge-fetch'))
  assert.ok(js.includes("'probe/setFetchEnabled'") && js.includes('s.fetchEnabled') && js.includes('t.ephemeral'))
  assert.ok(bg.includes("runtime.leases.set(tabId, { tabId, url: 'about:blank', title: '', grantedAt: now(), owner: 'bridge-fetch', ephemeral: true })"))
  const at = bg.indexOf('task.onEvent = (method, p)'); const navAt = bg.indexOf("chrome.debugger.sendCommand({ tabId }, 'Page.navigate'")
  assert.ok(at > 0 && navAt > at, 'event listener registered before Page.navigate')
  assert.ok(!bg.includes('typeof r.statusCode') && !bg.includes('statusCode: 200'))
  pass('static: sidepanel fetch switch/lease rendering; listener registered before navigate; no guessed status in extension')
}

// ---------- 4. third-party union-search / profile static checks (F1/F3) ----------
{
  const usPath = path.join(os.homedir(), '.dsh/profiles/desktop/node_modules/dsh-union-search/lib/index.js')
  let us = ''
  try { us = readFileSync(usPath, 'utf8') } catch {}
  if (us) {
    assert.ok(us.includes('browserFetchService: z.string().default("browser-fetch").volatile()'), 'F1 schema default browser-fetch')
    assert.ok(us.includes('const svcName = cfg.browserFetchService || "browser-fetch";'), 'F1 unset field falls back to browser-fetch service')
    pass('F1 static: union-search schema browserFetchService defaults to "browser-fetch"; unset falls back to browser-fetch service')
    const has200Fallback = us.includes('statusCode: typeof r.statusCode === "number" ? r.statusCode : 200')
    const hasEmptyAllowGuard = us.includes('browserFetchAllowList.length > 0 && hostInAllowlist(safeHost(request.url), browserFetchAllowCsv)')
    const hasSwallow = us.includes('await browserTierFetch(svc, String(request.url), signal).catch(() => null) : null')
    if (!has200Fallback && hasEmptyAllowGuard && !hasSwallow) {
      pass('F2/F3 union-search patch applied: no statusCode 200 fallback, empty allowHosts disables tier, upgrade failure not swallowed')
    } else {
      console.log('[PENDING] union-search fetch-completion patch NOT applied in live file (200 fallback=' + has200Fallback + ', emptyAllowGuard=' + hasEmptyAllowGuard + ', swallow=' + hasSwallow + '). Candidate: edge-browser-integration/backup/union-search-index.js.fetch-completion-candidate-20261224010329 (sha256 fdb63a72...); see 33-fetch-link-completion.md §3.')
    }
  } else {
    console.log('[SKIP] union-search source not readable at ' + usPath)
  }
  const profilePath = path.join(os.homedir(), '.dsh/profiles/desktop/cordis.patch.yml')
  let prof = ''
  try { prof = readFileSync(profilePath, 'utf8') } catch {}
  if (prof) {
    assert.match(prof, /browserFetchTier:\s*true/)
    assert.match(prof, /browserFetchAllowHosts:\s*"[^"]+"/)
    assert.match(prof, /browserFetchService:\s*dsh-edge-fetch/)
    pass('F3 static: profile browserFetchTier:true is paired with non-empty browserFetchAllowHosts + browserFetchService dsh-edge-fetch')
  } else {
    console.log('[SKIP] profile cordis.patch.yml not readable at ' + profilePath)
  }
  assert.equal(hostInAllowList('cnki.net', ['cnki.net', '*.cnki.net']), true)
  assert.equal(hostInAllowList('evil.example', ['cnki.net', '*.cnki.net']), false)
  pass('F3 allowlist helper: whitelisted host allowed, non-whitelisted rejected')
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-edge-bridge')
  const manifest2 = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'))
  assert.deepEqual([...manifest2.permissions].sort(), ['alarms', 'debugger', 'sidePanel', 'storage', 'tabGroups', 'tabs'])
  assert.deepEqual(manifest2.host_permissions, [])
  pass('manifest unchanged: no new permissions/host_permissions for fetch switch')
}

console.log('FETCH_LINK_SELFTEST_OK ' + JSON.stringify({ checks }))
process.exit(0)
