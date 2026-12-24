// R47 Phase 2 selftest (non-Edge): real bridge server + real background.js (mock chrome.*) + host tool specs.
// Keeps the original 33 phase2 checks (updated where semantics changed in R47: executionStatus, reason codes,
// same-unit page writes, snapshot-bound refs, isolation) and adds R47 A/B/C cases.
import assert from 'node:assert/strict'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createBridgeServer, EXTENSION_ID } from '../lib/bridge-server.js'
import { buildToolSpecs } from '../lib/tools.js'
import { WebSocket as VendorWebSocket } from '../vendor/ws/wrapper.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const ext = path.join(root, 'extension')
let checks = 0
const pass = (name) => { checks += 1; console.log('[PASS] ' + name) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 2500) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(10) } return await fn() }
const errOf = async (p) => { try { await p; return null } catch (e) { return e } }
const stats = () => (scenario.stats || (scenario.stats = { click: 0, type: 0, select: 0, typed: null, selected: null }))

const manifest = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'))
const extId = JSON.parse(readFileSync(path.join(ext, 'manifest-key.json'), 'utf8')).extensionId

// ---------- bridge server + real extension background with mocked chrome.* ----------
const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-bridge-phase2-'))
const token = 'c'.repeat(64)
await fs.writeFile(path.join(stateDir, 'token'), token + '\n', { mode: 0o600 })
const allowedHosts = ['cnki.net', '*.cnki.net']
const server = createBridgeServer({ port: 0, allowedHosts, maxSnapshotChars: 20000, stateDir })
const port = await server.start()

let docSeq = 0
let snapSeq = 0
let loaderSeq = 0
let ctxSeq = 0
let handleSeq = 0
const calls = []
function freshTab(id, url, extra) { return { id, windowId: 5, url, title: 'CNKI', status: 'complete', active: true, frozen: false, discarded: false, docToken: 'doc-token-' + (++docSeq), loaderId: 'L-' + (++loaderSeq), isoCtxId: 0, handles: new Map(), ...(extra || {}) } }
const tabs = new Map([[11, freshTab(11, 'https://www.cnki.net/kns')]])
const attached = new Set()
let badgeText = ''
let messageListener = null, tabUpdatedListener = null, tabRemovedListener = null, eventListener = null, detachListener = null
let scenario = {}
const storage = { bridgeToken: token, probePort: port, probeLog: [] }
const writeStats = { lastA: null, lastQ: null }

function emitTabUpdated(tabId, changeInfo, tab) { if (tabUpdatedListener) tabUpdatedListener(tabId, changeInfo, tab || { ...tabs.get(tabId) }) }
function simulateNavigation(tabId, url, { finalUrl = url, title = 'Next' } = {}) {
  const t = tabs.get(tabId); if (!t) return
  t.url = url; t.pendingUrl = url; t.status = 'loading'
  t.loaderId = 'L-' + (++loaderSeq); t.isoCtxId = 0; t.handles = new Map(); t.docToken = 'doc-token-' + (++docSeq)
  emitTabUpdated(tabId, { status: 'loading', url }, { ...t })
  setTimeout(() => {
    const t2 = tabs.get(tabId); if (!t2) return
    t2.url = finalUrl; delete t2.pendingUrl; t2.status = 'complete'; t2.title = title
    emitTabUpdated(tabId, { status: 'complete' }, { ...t2 })
  }, 20)
}
// Extract "const <name> = { ...json... };" payload embedded by background.js in an isolated-world expression.
function extractJson(expr, name) {
  const key = 'const ' + name + ' = '
  const i = expr.indexOf(key)
  if (i < 0) return null
  const start = expr.indexOf('{', i + key.length)
  if (start < 0) return null
  let depth = 0, inStr = false, esc = false
  for (let k = start; k < expr.length; k++) {
    const c = expr.charCodeAt(k)
    if (inStr) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) inStr = false; continue }
    if (c === 34) { inStr = true; continue }
    if (c === 123) depth++
    else if (c === 125) { depth--; if (depth === 0) return JSON.parse(expr.slice(start, k + 1)) }
  }
  return null
}
async function simulateWrite(tabId, sc, tab, kind, A, params) {
  writeStats.lastA = A
  const st = sc.stats || (sc.stats = { click: 0, type: 0, select: 0, typed: null, selected: null })
  if (sc.actionGate) await sc.actionGate
  if (sc.slowClickMs) await sleep(sc.slowClickMs)
  if (sc.actionResult) {
    const r = typeof sc.actionResult === 'function' ? sc.actionResult(A, kind) : { ...sc.actionResult }
    if (r.ok === true) {
      st[kind] += 1
      if (kind === 'type' && r.length === undefined) r.length = String(A.text).length
      if (kind === 'click' && sc.clickNavigatesTo) { const to = sc.clickNavigatesTo; sc.clickNavigatesTo = null; setTimeout(() => simulateNavigation(tabId, to), 0) }
    }
    return { result: { type: 'object', value: r } }
  }
  if (kind === 'click') {
    st.click += 1
    if (sc.clickNavigatesTo) { const to = sc.clickNavigatesTo; sc.clickNavigatesTo = null; setTimeout(() => simulateNavigation(tabId, to), 0) }
    return { result: { type: 'object', value: { ok: true, tag: 'a', role: 'a', name: 'Link', href: tab.url, stage: 'DISPATCHED', actionTaken: true, preliminary: ['scroll'] } } }
  }
  if (kind === 'type') {
    st.type += 1; st.typed = A.text
    return { result: { type: 'object', value: { ok: true, tag: 'input', type: 'text', length: String(A.text).length, href: tab.url, stage: 'DISPATCHED', actionTaken: true, preliminary: ['scroll', 'focus'] } } }
  }
  st.select += 1; st.selected = A.wantValue !== null && A.wantValue !== undefined ? A.wantValue : A.wantLabel
  return { result: { type: 'object', value: { ok: true, value: 'opt1', label: 'Option 1', selectedIndex: 0, href: tab.url, stage: 'DISPATCHED', actionTaken: true, preliminary: [] } } }
}
async function handleCommand(tabId, method, params) {
  const sc = scenario
  const tab = tabs.get(tabId) || {}
  if (!tab.handles) tab.handles = new Map()
  const ctxOk = () => params.contextId === tab.isoCtxId && tab.isoCtxId
  if (method === 'Page.getFrameTree') {
    if (sc.isolatedWorldUnsupported) throw new Error('Page.getFrameTree is not available')
    return { frameTree: { frame: { id: 'F-main', loaderId: tab.loaderId || 'L-0', url: tab.url || '' } } }
  }
  if (method === 'Page.createIsolatedWorld') {
    if (sc.isolatedWorldUnsupported) throw new Error('Page.createIsolatedWorld is not supported')
    if (sc.isolatedWorldCreateFail) throw new Error('Cannot create isolated world')
    const id = ++ctxSeq
    tab.isoCtxId = id; tab.handles = new Map()
    return { executionContextId: id }
  }
  if (method === 'Runtime.evaluate') {
    const expression = String(params.expression || '')
    if (expression === 'document.title') return { result: { type: 'string', value: tab.title || 'CNKI' } }
    if (expression.includes('/*dsh-snapshot*/')) {
      if (!ctxOk()) throw new Error('Cannot find context with specified id')
      if (sc.snapshotFail) return { exceptionDetails: { text: 'snapshot failure' } }
      return { result: { type: 'object', value: { title: tab.title || 'CNKI', url: tab.url || '', text: 'Hello CNKI', elements: [{ ref: 'e0', role: 'a', name: 'Link 0', href: 'https://www.cnki.net/a' }, { ref: 'e1', role: 'input', name: 'Query' }], snapshotId: 'snap-' + (++snapSeq), docToken: tab.docToken || 'doc-missing' } } }
    }
    if (expression.includes('/*dsh-wait*/')) return { result: { type: 'object', value: typeof sc.waitResult === 'function' ? sc.waitResult() : (sc.waitResult || { ok: true, present: true, visible: true }) } }
    if (expression.includes('/*dsh-bind-node*/')) {
      if (!ctxOk()) throw new Error('Cannot find context with specified id')
      if (!params.objectGroup) throw new Error('an objectGroup is required for the node handle')
      const Q = extractJson(expression, 'Q')
      const id = 'obj-' + (++handleSeq)
      tab.handles.set(id, { tabId, contextId: tab.isoCtxId, token: Q && Q.elementToken, stale: sc.bindMismatch === true })
      return { result: { type: 'object', objectId: id, description: 'Node' } }
    }
    if (expression.includes('/*dsh-resolve*/')) {
      if (!ctxOk()) throw new Error('Cannot find context with specified id')
      const Q = extractJson(expression, 'Q'); writeStats.lastQ = Q
      if (sc.resolveGate) await sc.resolveGate
      if (sc.resolveResult) return { result: { type: 'object', value: sc.resolveResult } }
      const isInput = Q.action === 'type' || (Q.mode === 'ref' && Q.refIndex === 1 && Q.action !== 'select')
      const target = Q.action === 'select' ? { tag: 'select', role: 'select', type: '', name: 'Choice' } : isInput ? { tag: 'input', role: 'input', type: 'text', name: 'Query' } : { tag: 'a', role: 'a', type: '', name: 'Link' }
      const tok = Q.mode === 'ref' ? 'el-ref' + Q.refIndex : 'el-sel-' + Q.selector
      const out = { ok: true, url: tab.url, docToken: tab.docToken || 'doc-missing', elementToken: sc.resolveToken || tok, target }
      if (Q.action === 'select') out.option = sc.selectOption || { index: 0, value: 'opt1', label: 'Option 1' }
      return { result: { type: 'object', value: out } }
    }
    if (expression.includes('/*dsh-write-click*/') || expression.includes('/*dsh-write-type*/') || expression.includes('/*dsh-write-select*/')) throw new Error('R48 write actions must use Runtime.callFunctionOn on a bound node handle, never Runtime.evaluate')
    if (expression.includes('elements:els') || expression.includes('/*dsh-click*/') || expression.includes('/*dsh-type-focus*/') || expression.includes('/*dsh-select*/')) throw new Error('legacy R44 expression marker must not be produced anymore')
    return { result: { type: 'object', value: {} } }
  }
  if (method === 'Runtime.callFunctionOn') {
    const fn = String(params.functionDeclaration || '')
    const kind = fn.includes('/*dsh-write-click*/') ? 'click' : fn.includes('/*dsh-write-type*/') ? 'type' : fn.includes('/*dsh-write-select*/') ? 'select' : ''
    if (!kind) throw new Error('unexpected callFunctionOn without write marker')
    if (!sc.inIsoWorld) { /* evaluated on a bound node handle regardless of context; keep simple */ }
    if (!params.objectGroup) throw new Error('an objectGroup is required')
    if (!params.objectId || !tab.handles || !tab.handles.has(params.objectId)) throw new Error('No node with given id')
    const h = tab.handles.get(params.objectId)
    if (h.contextId !== tab.isoCtxId || !tab.isoCtxId) throw new Error('Cannot find context with specified id')
    if (sc.callFunctionThrowsContext) throw new Error('Cannot find context with specified id')
    if (sc.callFunctionException) return { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: simulated page exception' } } }
    const A = params.arguments && params.arguments[0] ? JSON.parse(String(params.arguments[0].value)) : null
    if (!A) throw new Error('missing bound payload')
    if (h.stale || sc.detachHandle || sc.nodeReplaced) {
      const prelim = kind === 'click' ? ['scroll'] : kind === 'type' ? ['scroll', 'focus'] : []
      return { result: { type: 'object', value: { ok: false, error: 'TARGET_CHANGED', stage: 'PRECHECK', actionTaken: false, preliminary: prelim } } }
    }
    return await simulateWrite(tabId, sc, tab, kind, A, params)
  }
  if (method === 'Runtime.releaseObjectGroup') return {}
  if (method === 'Input.insertText') { calls.push({ op: 'debugger.sendCommand', tabId, method, params }); throw new Error('Input.insertText must not be used by the R47/R48 write path') }
  if (method === 'Page.enable' || method === 'Page.stopLoading') return {}
  if (method === 'Page.navigate') {
    if (sc.navigateError) return { errorText: sc.navigateError }
    const url = params.url
    if (sc.navigateEvent) {
      const ev = sc.navigateEvent; sc.navigateEvent = null
      tab.status = 'loading'; tab.pendingUrl = url
      setTimeout(() => { if (eventListener) eventListener({ tabId }, ev.method, ev.params) }, ev.afterMs || 20)
      return { frameId: 'MAIN', loaderId: 'L1' }
    }
    const finalUrl = sc.navigateRedirect || url
    setTimeout(() => simulateNavigation(tabId, url, { finalUrl, title: 'Navigated' }), 0)
    return { frameId: 'MAIN', loaderId: 'L1' }
  }
  if (method === 'Page.captureScreenshot') return { data: Buffer.from('png').toString('base64') }
  return {}
}

class BrowserStyleWebSocket {
  constructor(url) {
    this.readyState = 0
    this._ws = new VendorWebSocket(url, { origin: 'chrome-extension://' + extId })
    this._ws.on('open', () => { this.readyState = 1; if (this.onopen) this.onopen({}) })
    this._ws.on('message', (data) => { if (this.onmessage) this.onmessage({ data: String(data) }) })
    this._ws.on('close', (code, reason) => { this.readyState = 3; if (this.onclose) this.onclose({ code, reason: String(reason || '') }) })
    this._ws.on('error', (err) => { if (this.onerror) this.onerror(err) })
  }
  send(data) { this._ws.send(data) }
  close(code, reason) { this.readyState = 2; try { this._ws.close(code, reason) } catch {} }
}
globalThis.WebSocket = BrowserStyleWebSocket

const reviewEvents = []
globalThis.chrome = {
  runtime: {
    sendMessage: async m => { reviewEvents.push(m) },
    id: extId, getManifest: () => manifest, getURL: (p) => 'chrome-extension://' + extId + '/' + p,
    onMessage: { addListener: (f) => { messageListener = f } },
    onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} },
  },
  sidePanel: { setPanelBehavior: async () => {}, getPanelBehavior: async () => ({}), setOptions: async () => {}, getOptions: async () => ({}) },
  action: {
    onClicked: { addListener: () => {} },
    setBadgeText: async (o) => { badgeText = String(o.text || ''); calls.push({ op: 'action.setBadgeText', text: badgeText }) },
    setBadgeBackgroundColor: async (o) => { calls.push({ op: 'action.setBadgeBackgroundColor', color: o.color }) },
  },
  alarms: { get: async () => ({ name: 'bridge-reconnect', scheduledTime: Date.now() + 60000, periodInMinutes: 1 }), create: async () => {}, onAlarm: { addListener: () => {} } },
  windows: { update: async () => {} },
  storage: { local: {
    get: async (keys) => {
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : []
      if (list.includes('bridgeWriteJournal') && scenario.journalGetDelayMs) await sleep(scenario.journalGetDelayMs)
      const val = (k) => k === 'probeLog' ? (storage.probeLog ?? []) : storage[k]
      if (typeof keys === 'string') return { [keys]: val(keys) }
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, val(k)]))
      return {}
    },
    set: async (obj) => { if (Object.prototype.hasOwnProperty.call(obj, 'bridgeWriteJournal')) { if (scenario.failJournalWrites === true) throw new Error('simulated storage write failure'); const j = obj.bridgeWriteJournal; calls.push({ op: 'storage.set.journal', ops: (j.ops || []).map((o) => ({ opId: o.opId, stage: o.stage, executionStatus: o.executionStatus, committed: o.committed })), released: j.released || [] }) } Object.assign(storage, obj) },
    remove: async (k) => { for (const key of Array.isArray(k) ? k : [k]) delete storage[key] },
  } },
  tabs: {
    onUpdated: { addListener: (f) => { tabUpdatedListener = f } },
    onRemoved: { addListener: (f) => { tabRemovedListener = f } },
    query: async () => Array.from(tabs.values()).map((t) => ({ ...t })),
    get: async (id) => { const t = tabs.get(id); if (!t) throw new Error('no tab ' + id); const copy = { ...t }; if (scenario.getUrlOnce) { copy.url = scenario.getUrlOnce; scenario.getUrlOnce = null } return copy },
    create: async (opts) => { calls.push({ op: 'tabs.create', opts }); const t = { id: 900 + tabs.size, windowId: 5, url: opts.url, title: '', status: 'complete', active: !!opts.active, docToken: 'doc-token-' + (++docSeq) }; tabs.set(t.id, t); return { ...t } },
    update: async (id, props) => { const t = tabs.get(id); if (!t) throw new Error('no tab'); Object.assign(t, props); return { ...t } },
    remove: async (id) => { calls.push({ op: 'tabs.remove', id }); const had = tabs.delete(id); if (had && tabRemovedListener) tabRemovedListener(id, { windowId: 5 }) },
    group: async (opts) => { calls.push({ op: 'tabs.group', opts }); return 77 },
    ungroup: async (ids) => { calls.push({ op: 'tabs.ungroup', ids }) },
  },
  tabGroups: { update: async (id, props) => { calls.push({ op: 'tabGroups.update', id, props }) } },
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
function sendBg(msg) { return new Promise((resolve) => { messageListener(msg, {}, resolve) }) }
assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true && s.allowedHosts.length === 2 }, 3000), 'background connected to real bridge server')
pass('background.js connected over loopback WS with Origin chrome-extension://' + extId)
let addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' })
assert.equal(addLease.actionResult.ok, true, 'lease/add ok: ' + JSON.stringify(addLease.actionResult))
pass('control page lease/add: tab 11 shared read lease')

const baseCfg = { allowedHosts, maxSnapshotChars: 20000, approvalTimeoutMs: 60000 }
const fixtureCaps = { type: true, click: true, navigate: true, select: true }
const cfg = { ...baseCfg, writeCapabilities: fixtureCaps }
const specs = buildToolSpecs(server, cfg, Promise.resolve())
const byName = Object.fromEntries(specs.map((s) => [s.name, s]))
const fastSpecs = buildToolSpecs(server, { ...cfg, approvalTimeoutMs: 200 }, Promise.resolve())
const fastByName = Object.fromEntries(fastSpecs.map((s) => [s.name, s]))
const writeNames = ['edge_navigate', 'edge_click', 'edge_type', 'edge_select', 'edge_wait_for']
for (const n of writeNames) assert.equal(typeof byName[n]?.execute, 'function', 'tool registered: ' + n)
assert.equal(specs.length, 11)
assert.equal(byName.edge_restore, undefined, 'R56: edge_restore candidate is default OFF')
const restoreCandidateSpecs = buildToolSpecs(server, { ...cfg, enableRestore: true }, Promise.resolve())
assert.equal(restoreCandidateSpecs.length, 12)
assert.ok(restoreCandidateSpecs.some((s) => s.name === 'edge_restore'))
pass('registered 11 default tools including edge_navigate/edge_click/edge_type/edge_select/edge_wait_for; edge_restore candidate only with explicit enableRestore (12)')

function cdpCalls(marker) { return calls.filter((c) => c.op === 'debugger.sendCommand' && (c.method === 'Runtime.evaluate' || c.method === 'Runtime.callFunctionOn') && String(c.params && (c.params.expression || c.params.functionDeclaration) || '').includes(marker)) }
function actionCalls(marker) { return calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.callFunctionOn' && String(c.params && c.params.functionDeclaration || '').includes(marker)) }
function payloadOf(call) { try { return JSON.parse(String(call.params.arguments[0].value)) } catch (e) { return null } }
function isoWorldCalls() { return calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Page.createIsolatedWorld') }
function insertCalls() { return calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Input.insertText') }
function pageNavCalls() { return calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Page.navigate') }
function lastAudit(tool) { const a = server.state.audit.filter((e) => e.tool === tool); return a[a.length - 1] }
function lastExtAudit(tool, opId) { return null }
async function currentPending() { const s = await sendBg({ type: 'probe/getState' }); return s.pendingApprovals[0] || null }
async function approveNext(tool) {
  assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && (!tool || p.tool === tool)) }), 'pending for ' + tool)
  const p = await currentPending()
  const r = await sendBg({ type: 'write/approve', id: p.id })
  assert.equal(r.actionResult.ok, true)
  return p
}
async function denyNext(tool) {
  assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && (!tool || p.tool === tool)) }), 'pending for ' + tool)
  const p = await currentPending()
  const r = await sendBg({ type: 'write/deny', id: p.id })
  assert.equal(r.actionResult.ok, true)
  return p
}
async function extAuditFor(opId) { const s = await sendBg({ type: 'probe/getState' }); return s.writeAudit.filter((e) => e.opId === opId) }
async function releaseIso(tabId, opId) {
  const r = await sendBg({ type: 'write/releaseIsolation', tabId, opId, confirm: true })
  assert.equal(r.actionResult.ok, true, 'release isolation: ' + JSON.stringify(r.actionResult))
}
async function freshSnapshot() { await byName.edge_snapshot.execute({ tabId: 11 }) }

// ================= R48a preflight (offline): default-deny capabilities & control-page fixture opt-in =================
{
  const st0 = await sendBg({ type: 'probe/getState' })
  assert.equal(st0.lifecycle, 'READY', 'lifecycle READY after recovery'); assert.ok(/^ext-/.test(st0.sessionId), 'extension session id')
  assert.deepEqual(st0.capabilities, { type: true, click: false, navigate: false, select: false }, 'default capabilities: only type enabled')
  const defByName = Object.fromEntries(buildToolSpecs(server, baseCfg, Promise.resolve()).map((s) => [s.name, s]))
  scenario = {}; calls.length = 0
  for (const [tool, args] of [['edge_click', { tabId: 11, ref: 'e0' }], ['edge_click', { tabId: 11, selector: '#btn' }], ['edge_navigate', { tabId: 11, url: 'https://www.cnki.net/next' }], ['edge_select', { tabId: 11, selector: '#sel', value: 'opt1' }]]) {
    const e = await errOf(defByName[tool].execute(args))
    assert.ok(e, tool + ' must be refused by default'); assert.equal(e.code, 'CAPABILITY_DISABLED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.transportStatus, 'NOT_SENT'); assert.equal(e.reasonCode, 'CAPABILITY_DISABLED'); assert.equal(e.retryAllowed, false); assert.equal(e.outcome, 'NOT_EXECUTED')
  }
  assert.equal((await currentPending()), null, 'no pending approval for disabled capabilities')
  assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand').length, 0, 'host capability gate sends no CDP')
  // direct WS calls are refused by the extension runtime itself (before resolve/bind/approval)
  for (const method of ['page.click', 'page.navigate', 'page.select']) {
    const params = method === 'page.navigate' ? { tabId: 11, url: 'https://www.cnki.net/next' } : method === 'page.select' ? { tabId: 11, selector: '#sel', value: 'opt1' } : { tabId: 11, ref: 'e0' }
    const e = await errOf(server.request(method, params))
    assert.ok(e, method + ' extension default-deny'); assert.equal(e.code, 'CAPABILITY_DISABLED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.retryAllowed, false)
  }
  assert.equal((await currentPending()), null)
  assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand').length, 0, 'extension capability gate sends no CDP at all for disabled capabilities')
  // WS call path cannot enable capabilities
  const wsEnable = await errOf(server.request('write/testCapabilities', { confirm: true, capabilities: { click: true } }))
  assert.equal(wsEnable.code, 'E_METHOD')
  // control page requires explicit confirm:true
  assert.equal((await sendBg({ type: 'write/testCapabilities', capabilities: { click: true, navigate: true, select: true } })).actionResult.error, 'CONFIRM_REQUIRED')
  assert.deepEqual((await sendBg({ type: 'probe/getState' })).capabilities, { type: true, click: false, navigate: false, select: false })
  const en = await sendBg({ type: 'write/testCapabilities', confirm: true, capabilities: { click: true, navigate: true, select: true }, note: 'isolated-fixture-selftest' })
  assert.equal(en.actionResult.ok, true); assert.deepEqual(en.actionResult.capabilities, { type: true, click: true, navigate: true, select: true })
  const stF = await sendBg({ type: 'probe/getState' })
  assert.deepEqual(stF.capabilities, { type: true, click: true, navigate: true, select: true })
  assert.ok(stF.logs.some((l) => l.kind === 'write.capabilities.fixtureEnabled' && l.detail.includes('isolated-fixture-selftest')))
  pass('R48-01 default-deny capabilities: click/navigate/select refused CAPABILITY_DISABLED by host tools and extension runtime (zero CDP, no pending, retryAllowed=false); WS cannot enable (E_METHOD); control-page fixture enable requires confirm:true and is session-only')
}


// ---------- 1. registration, argument validation, ref/snapshot relation ----------
await assert.rejects(() => byName.edge_click.execute({ tabId: 11 }), /INVALID_ARGS/)
await assert.rejects(() => byName.edge_click.execute({ tabId: 11, ref: 'x1' }), /INVALID_REF/)
await assert.rejects(() => byName.edge_click.execute({ tabId: 11, ref: 'e0', selector: '#a' }), /INVALID_ARGS/)
await assert.rejects(() => byName.edge_type.execute({ tabId: 11, ref: 'e0' }), /INVALID_ARGS/)
await assert.rejects(() => byName.edge_select.execute({ tabId: 11, ref: 'e0' }), /INVALID_ARGS/)
await assert.rejects(() => byName.edge_wait_for.execute({ tabId: 11, ref: 'e0', state: 'bogus' }), /INVALID_ARGS/)
await assert.rejects(() => byName.edge_navigate.execute({ tabId: 11, url: 'https://evil.example/x' }), /HOST_NOT_ALLOWED/)
await assert.rejects(() => byName.edge_navigate.execute({ tabId: 11, url: 'javascript:alert(1)' }), /INVALID_ARGS/)
await assert.rejects(() => byName.edge_click.execute({ tabId: 999, ref: 'e0' }), /TAB_NOT_SHARED/)
pass('argument validation: ref/selector exactly one, ref format, text/value/state/url/tabId errors are explicit')
const snapOut = await byName.edge_snapshot.execute({ tabId: 11 })
assert.ok(snapOut.includes('"ref": "e0"') && snapOut.includes('"ref": "e1"'))
pass('edge_snapshot returns refs e0/e1 used by Phase 2 write tools')
assert.equal((await currentPending()), null)

// ---------- 2. approval pending + badge + allow -> executes (one-time action-bound) ----------
scenario = {}; calls.length = 0
const pClick1 = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
assert.ok(await waitFor(async () => (await currentPending()) !== null), 'pending appears')
const pend1 = await currentPending()
assert.equal(pend1.tool, 'edge_click'); assert.equal(pend1.action, 'click'); assert.equal(pend1.tabId, 11); assert.equal(pend1.host, 'www.cnki.net'); assert.equal(pend1.origin, 'https://www.cnki.net'); assert.equal(pend1.targetUrl, null)
assert.ok(/^wop-[0-9a-f-]+$/.test(pend1.opId), 'opId bound to pending: ' + pend1.opId); assert.equal(pend1.approvalId, pend1.id)
assert.equal(pend1.target.tag, 'a'); assert.equal(pend1.target.name, 'Link'); assert.ok(pend1.detail.includes('点击') && pend1.detail.includes('Link'))
assert.ok(/^[0-9a-f]{64}$/.test(pend1.descriptorDigest), 'descriptor digest bound to approval')
assert.equal(badgeText, '1', 'action badge shows pending count 1')
assert.equal(cdpCalls('/*dsh-resolve*/').length, 1, 'read-only resolve happened before approval')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0, 'no mutating click expression before approval')
const expMs = new Date(pend1.expiresAt).getTime() - new Date(pend1.requestedAt).getTime()
assert.ok(expMs >= 59900 && expMs <= 60100, 'default approval timeout ~60000ms, got ' + expMs)
pass('write approval: read-only resolve first; pending lists tool/action/opId/approvalId/safe target; badge=1; default timeout ~60000ms; no mutating CDP before approval')
const ap1 = await sendBg({ type: 'write/approve', id: pend1.id }); assert.equal(ap1.actionResult.ok, true)
const out1 = JSON.parse(await pClick1)
assert.equal(out1.ok, true); assert.equal(out1.tool, 'edge_click'); assert.equal(out1.target, 'e0'); assert.equal(out1.tag, 'a'); assert.equal(out1.url, 'https://www.cnki.net/kns')
assert.equal(out1.executionStatus, 'SUCCEEDED'); assert.equal(out1.stage, 'SUCCEEDED'); assert.equal(out1.opId, pend1.opId); assert.equal(out1.approvalId, pend1.id)
const click1 = cdpCalls('/*dsh-write-click*/')
assert.equal(click1.length, 1)
const A1 = payloadOf(click1[0])
assert.equal(A1.mode, 'ref'); assert.equal(A1.refIndex, 0); assert.equal(A1.elementToken, 'el-ref0', 'action bound to resolved element identity token'); assert.equal(A1.docToken, tabs.get(11).docToken); assert.equal(A1.urlFull, 'https://www.cnki.net/kns')
assert.equal(badgeText, '')
let st = await sendBg({ type: 'probe/getState' })
assert.equal(st.pendingApprovals.length, 0); assert.equal(st.writeApprovals.length, 0, 'one-time approval consumed by execution'); assert.ok(st.agentTabs.includes(11))
assert.ok(calls.some((c) => c.op === 'tabs.group' && JSON.stringify(c.opts.tabIds) === '[11]'), 'tabs.group called for agent tab')
assert.ok(calls.some((c) => c.op === 'tabGroups.update' && c.props && c.props.title === 'DSH Agent'), 'tab group titled DSH Agent')
const a1 = lastAudit('edge_click'); assert.equal(a1.allowed, true); assert.equal(a1.denied, null); assert.equal(a1.reason, null); assert.equal(a1.executionStatus, 'SUCCEEDED'); assert.equal(a1.stage, 'SUCCEEDED'); assert.equal(a1.opId, pend1.opId); assert.equal(a1.approvalId, pend1.id); assert.equal(a1.tabId, 11); assert.equal(a1.host, 'www.cnki.net'); assert.equal(a1.action, 'click'); assert.equal(a1.cdpMethod, 'Runtime.evaluate'); assert.ok(a1.time && a1.at)
const wa1 = st.writeAudit[st.writeAudit.length - 1]; assert.equal(wa1.tool, 'edge_click'); assert.equal(wa1.allowed, true); assert.equal(wa1.denied, null); assert.equal(wa1.reason, null); assert.equal(wa1.executionStatus, 'SUCCEEDED'); assert.equal(wa1.stage, 'SUCCEEDED'); assert.equal(wa1.opId, pend1.opId); assert.equal(wa1.approvalId, pend1.id); assert.equal(wa1.cdpMethod, 'Runtime.evaluate'); assert.ok(wa1.time)
pass('approve: single-page-unit click executes via Runtime.evaluate bound to element token; approval consumed; badge cleared; tabGroups marked; host+extension audit include opId/approvalId/stage/reason/executionStatus')

// ---------- 2b. cancellation while pending: receipt NOT_DISPATCHED / NOT_EXECUTED (old #9) ----------
{
  scenario = {}; calls.length = 0
  const p = server.request('page.type', { tabId: 11, ref: 'e1', text: 'test', opId: 'cancel-pending', approvalTimeoutMs: 5000 }).then(() => null, (e) => e)
  assert.ok(await waitFor(async () => { const x = await currentPending(); return !!(x && x.opId === 'cancel-pending') }), 'pending for cancel-pending')
  const old = await currentPending()
  const rcpt = await server.request('page.writeAbort', { opId: 'cancel-pending', reason: 'HOST_TIMEOUT' })
  assert.equal(rcpt.aborted, true); assert.equal(rcpt.receipt, 'NOT_DISPATCHED'); assert.equal(rcpt.executionStatus, 'NOT_EXECUTED'); assert.equal(rcpt.stage, 'PENDING'); assert.equal(rcpt.reason, 'HOST_TIMEOUT')
  const e = await p
  assert.equal(e.code, 'HOST_TIMEOUT'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.reason, 'HOST_TIMEOUT'); assert.equal(e.stage, 'PENDING')
  assert.equal(await currentPending(), null)
  assert.equal((await sendBg({ type: 'write/approve', id: old.id })).actionResult.ok, false, 'late approve for cancelled pending rejected')
  assert.equal(cdpCalls('/*dsh-write-type*/').length, 0, 'no type CDP dispatched for pending cancel')
  assert.equal(stats().type, 0)
  const ea = (await extAuditFor('cancel-pending')).slice(-1)[0]; assert.equal(ea.reason, 'HOST_TIMEOUT'); assert.equal(ea.executionStatus, 'NOT_EXECUTED'); assert.equal(ea.stage, 'PENDING'); assert.equal(ea.allowed, false)
  pass('cancel during approval: receipt NOT_DISPATCHED, HOST_TIMEOUT/NOT_EXECUTED, no stale pending or late approve, zero page action')
}

// ---------- 2c. page-side refusal before commit: preliminary focus/scroll recorded, NOT_EXECUTED, zero value change (old #8) ----------
{
  scenario = { actionResult: { ok: false, error: 'FOCUS_MISMATCH', stage: 'PRECHECK', actionTaken: false, preliminary: ['scroll', 'focus'] } }; calls.length = 0; stats().type = 0; stats().typed = null
  const p = byName.edge_type.execute({ tabId: 11, ref: 'e1', text: 'should-not-be-typed' })
  await approveNext('edge_type')
  const e = await errOf(p)
  assert.ok(e, 'type must be rejected'); assert.equal(e.code, 'FOCUS_MISMATCH'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.reason, 'FOCUS_MISMATCH')
  assert.equal(stats().typed, null, 'no value was written when activeElement verification failed')
  assert.equal(stats().type, 0)
  assert.equal(insertCalls().length, 0, 'separate Input.insertText is never used')
  assert.equal(cdpCalls('/*dsh-write-type*/').length, 1, 'single synchronous page unit was dispatched and refused before commit')
  const ea = (await extAuditFor(e.opId)).slice(-1)[0]
  assert.equal(ea.executionStatus, 'NOT_EXECUTED'); assert.equal(ea.reason, 'FOCUS_MISMATCH'); assert.equal(ea.allowed, false); assert.deepEqual(ea.preliminary, ['scroll', 'focus'], 'preliminary focus/scroll side effects recorded separately')
  const hs = await sendBg({ type: 'probe/getState' }); assert.equal(hs.isolatedTabs.length, 0, 'proven pre-action refusal does not isolate the tab')
  assert.equal((await extAuditFor(e.opId)).length, 1, 'single audit record for the rejected op')
  scenario = {}
  pass('cancel before type commit (focus mismatch in same synchronous unit): NOT_EXECUTED, zero value change, preliminary focus/scroll recorded, tab not isolated')
}

// ---------- 3. F1: action-bound one-time approval; cross-action must re-pending; D2 navigation ----------
calls.length = 0; scenario = {}
const pClick2 = byName.edge_click.execute({ tabId: 11, selector: '#btn' })
assert.ok(await waitFor(async () => (await currentPending()) !== null), 'second click must create new pending (no per-origin reuse)')
const pendClick2 = await currentPending()
assert.equal(pendClick2.tool, 'edge_click'); assert.equal(pendClick2.action, 'click'); assert.notEqual(pendClick2.opId, pend1.opId)
assert.ok(!JSON.stringify(pendClick2).includes('#btn'), 'CSS selector is not exposed in the pending item')
assert.ok(pendClick2.detail.includes('点击') && pendClick2.detail.includes('Link'))
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0, 'second click not executed before its own approval')
await approveNext('edge_click')
const out2 = JSON.parse(await pClick2)
assert.equal(out2.ok, true); assert.equal(out2.url, 'https://www.cnki.net/kns'); assert.equal(out2.executionStatus, 'SUCCEEDED')
const click2 = cdpCalls('/*dsh-write-click*/'); assert.equal(click2.length, 1)
const A2 = payloadOf(click2[0])
assert.equal(A2.mode, 'selector'); assert.equal(A2.selector, '#btn'); assert.equal(A2.elementToken, 'el-sel-#btn')
st = await sendBg({ type: 'probe/getState' }); assert.equal(st.writeApprovals.length, 0)
pass('F1 action-bound one-time: second click on same origin/page MUST re-pending; no per-origin reuse; approval consumed after execution')
// cross-action: click approval cannot authorize navigate; navigate gets its own pending with targetUrl
calls.length = 0
const pNav1 = byName.edge_navigate.execute({ tabId: 11, url: 'https://www.cnki.net/next' })
assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && p.tool === 'edge_navigate') }), 'navigate pending after click approval')
const pendNav1 = await currentPending()
assert.equal(pendNav1.tool, 'edge_navigate'); assert.equal(pendNav1.action, 'navigate'); assert.equal(pendNav1.url, 'https://www.cnki.net/kns'); assert.equal(pendNav1.targetUrl, 'https://www.cnki.net/next')
assert.ok(pendNav1.detail.includes('导航到 https://www.cnki.net/next'))
assert.equal(pageNavCalls().length, 0, 'no Page.navigate before navigate approval')
await approveNext('edge_navigate')
const outNav1 = JSON.parse(await pNav1)
assert.equal(outNav1.ok, true); assert.equal(outNav1.url, 'https://www.cnki.net/next'); assert.equal(outNav1.host, 'www.cnki.net'); assert.equal(outNav1.executionStatus, 'SUCCEEDED'); assert.equal(outNav1.stage, 'SUCCEEDED')
assert.equal(pageNavCalls().length, 1)
st = await sendBg({ type: 'probe/getState' }); assert.equal(st.writeApprovals.length, 0); assert.equal(st.leases.length, 1); assert.equal(st.leases[0].url, 'https://www.cnki.net/next')
const an1 = lastAudit('edge_navigate'); assert.equal(an1.allowed, true); assert.equal(an1.cdpMethod, 'Page.navigate'); assert.equal(an1.executionStatus, 'SUCCEEDED'); assert.equal(an1.stage, 'SUCCEEDED')
pass('F1 cross-action: click approval cannot be reused by edge_navigate; navigate creates its own pending (shows targetUrl) and executes only after user approves')
// navigation invalidates old snapshot: ref write rejected STALE_SNAPSHOT with zero CDP; fresh snapshot + fresh pending required
await sleep(80); calls.length = 0; scenario = {}
const staleErr = await errOf(byName.edge_click.execute({ tabId: 11, ref: 'e0' }))
assert.ok(staleErr); assert.equal(staleErr.code, 'STALE_SNAPSHOT'); assert.equal(staleErr.executionStatus, 'NOT_EXECUTED')
assert.equal((await currentPending()), null, 'no pending without a fresh snapshot')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0)
await freshSnapshot()
const pClick3 = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
assert.ok(await waitFor(async () => (await currentPending()) !== null), 're-confirm pending after navigation')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0, 'nothing executed before re-confirm')
const ap3 = await approveNext('edge_click'); const out3 = JSON.parse(await pClick3); assert.equal(out3.ok, true); assert.equal(out3.target, 'e0'); assert.equal(out3.url, 'https://www.cnki.net/next'); assert.equal(out3.executionStatus, 'SUCCEEDED')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 1)
pass('D2 re-confirm: after navigation the old snapshot ref is rejected STALE_SNAPSHOT/NOT_EXECUTED (no pending); after a fresh edge_snapshot the next write hangs pending again and executes only after user approves')
// approved click itself navigates -> approval already consumed; lease kept at new allowlisted url
scenario = { clickNavigatesTo: 'https://www.cnki.net/after-click' }; calls.length = 0
const pClick4 = byName.edge_click.execute({ tabId: 11, selector: '#go' })
await approveNext('edge_click')
const out4 = JSON.parse(await pClick4)
assert.equal(out4.ok, true); assert.equal(out4.url, 'https://www.cnki.net/next'); assert.equal(out4.executionStatus, 'SUCCEEDED')
assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.writeApprovals.length === 0 && s.leases.length === 1 && s.leases[0].url === 'https://www.cnki.net/after-click' }), 'approved click navigation kept lease at new url')
await sleep(80) // let loading -> complete finish
pass('D2 approved click causes navigation: one-time approval consumed; lease kept at new allowlisted url; next write must re-pending')

// ---------- 4. D1 deny -> USER_DENIED, not executed ----------
scenario = {}; calls.length = 0; await freshSnapshot()
const pDeny = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
const pendDeny = await denyNext('edge_click')
const denyErr = await errOf(pDeny)
assert.equal(denyErr.code, 'USER_DENIED'); assert.equal(denyErr.executionStatus, 'NOT_EXECUTED'); assert.equal(denyErr.stage, 'PENDING'); assert.equal(denyErr.opId, pendDeny.opId); assert.equal(denyErr.approvalId, pendDeny.id)
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0, 'denied click not executed')
assert.equal(badgeText, ''); st = await sendBg({ type: 'probe/getState' }); assert.equal(st.pendingApprovals.length, 0); assert.equal(st.writeApprovals.length, 0); assert.equal(st.isolatedTabs.length, 0)
const ad = lastAudit('edge_click'); assert.equal(ad.allowed, false); assert.equal(ad.denied, 'USER_DENIED'); assert.equal(ad.reason, 'USER_DENIED'); assert.equal(ad.executionStatus, 'NOT_EXECUTED'); assert.equal(ad.stage, 'PENDING'); assert.equal(ad.opId, pendDeny.opId); assert.equal(ad.approvalId, pendDeny.id); assert.equal(ad.cdpMethod, 'Runtime.evaluate')
pass('D1 deny: pending -> USER_DENIED/NOT_EXECUTED, no CDP write executed, badge cleared, audit allowed=false denied=USER_DENIED executionStatus=NOT_EXECUTED')

// ---------- 5. D1 approval timeout -> APPROVAL_TIMEOUT, not executed (fast config 200ms) ----------
calls.length = 0; const t0 = Date.now()
const pTimeout = fastByName.edge_click.execute({ tabId: 11, ref: 'e0' })
const toErr = await errOf(pTimeout)
assert.equal(toErr.code, 'APPROVAL_TIMEOUT'); assert.equal(toErr.executionStatus, 'NOT_EXECUTED'); assert.equal(toErr.stage, 'PENDING')
const elapsed = Date.now() - t0
assert.ok(elapsed >= 150 && elapsed < 3000, 'timeout elapsed ' + elapsed)
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0, 'timed-out click not executed')
st = await sendBg({ type: 'probe/getState' }); assert.equal(st.pendingApprovals.length, 0); assert.equal(st.writeApprovals.length, 0); assert.equal(badgeText, ''); assert.equal(st.isolatedTabs.length, 0)
const at = lastAudit('edge_click'); assert.equal(at.allowed, false); assert.equal(at.denied, 'APPROVAL_TIMEOUT'); assert.equal(at.reason, 'APPROVAL_TIMEOUT'); assert.equal(at.executionStatus, 'NOT_EXECUTED'); assert.equal(at.stage, 'PENDING'); assert.equal(at.cdpMethod, 'Runtime.evaluate')
pass('D1 timeout: pending auto-expires -> APPROVAL_TIMEOUT/NOT_EXECUTED (~' + elapsed + 'ms with cfg 200ms; default constant 60000), no CDP write executed, audit reason=APPROVAL_TIMEOUT')

// ---------- 5b. F2: near-timeout approval (cfg 800ms, approve at ~650ms) must succeed on BOTH sides ----------
const lateByName = Object.fromEntries(buildToolSpecs(server, { ...cfg, approvalTimeoutMs: 800 }, Promise.resolve()).map((s) => [s.name, s]))
scenario = {}; calls.length = 0; const lateAuditStart = server.state.audit.length
const pLate = lateByName.edge_click.execute({ tabId: 11, ref: 'e0' })
assert.ok(await waitFor(async () => (await currentPending()) !== null), 'late pending appears')
await sleep(650)
await approveNext('edge_click')
const outLate = JSON.parse(await pLate)
assert.equal(outLate.ok, true); assert.equal(outLate.tool, 'edge_click'); assert.equal(outLate.url, 'https://www.cnki.net/after-click'); assert.equal(outLate.executionStatus, 'SUCCEEDED')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 1)
const lateHostAudit = server.state.audit.slice(lateAuditStart).filter((e) => e.tool === 'edge_click')
assert.equal(lateHostAudit.length, 1); assert.equal(lateHostAudit[0].allowed, true); assert.equal(lateHostAudit[0].denied, null); assert.equal(lateHostAudit[0].executionStatus, 'SUCCEEDED'); assert.ok(lateHostAudit[0].opId); assert.ok(lateHostAudit[0].approvalId)
st = await sendBg({ type: 'probe/getState' }); const lateExtAudit = st.writeAudit.filter((e) => e.opId === outLate.opId).slice(-1)[0]
assert.equal(lateExtAudit.allowed, true); assert.equal(lateExtAudit.denied, null); assert.equal(lateExtAudit.executionStatus, 'SUCCEEDED'); assert.equal(st.writeApprovals.length, 0)
pass('F2 near-timeout approval: approved at ~650ms of 800ms timeout -> host timeout covers execution; host and extension both audit allowed=true executionStatus=SUCCEEDED (no denied/allowed split)')

// ---------- 6. type: approval + no sensitive text in audit/logs/output ----------
scenario = {}; calls.length = 0
const SECRET = 's3cr3t-P@ssw0rd-你好'
tabs.get(11).frozen = true
const frozenErr = await errOf(byName.edge_type.execute({ tabId: 11, ref: 'e1', text: SECRET }))
assert.equal(frozenErr.code, 'TAB_FROZEN'); assert.equal(frozenErr.executionStatus, 'NOT_EXECUTED')
assert.equal((await sendBg({ type: 'review/state' })).pendingApprovals.length, 0)
assert.equal(cdpCalls('/*dsh-write-type*/').length, 0)
tabs.get(11).frozen = false
pass('frozen target: no approval pending, no page write dispatched (TAB_FROZEN/NOT_EXECUTED)')
reviewEvents.length = 0
const pType = byName.edge_type.execute({ tabId: 11, ref: 'e1', text: SECRET })
assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && p.tool === 'edge_type') }), 'type pending')
const pendType = await currentPending()
assert.ok(reviewEvents.some(m => m.type === 'review/changed'))
assert.ok(reviewEvents.every(m => Object.keys(m).length === 1))
const review = await sendBg({ type: 'review/state' })
assert.equal(review.pendingApprovals[0].id, pendType.id)
assert.equal(review.pendingApprovals[0].opId, pendType.opId)
assert.equal(review.pendingApprovals[0].intent, 'replace-value'); assert.equal(review.pendingApprovals[0].textLength, SECRET.length)
assert.ok(review.pendingApprovals[0].detail.includes('替换输入') && review.pendingApprovals[0].detail.includes(String(SECRET.length) + ' 字符'))
assert.ok(review.pendingApprovals[0].detail.includes('Query'))
assert.ok(!JSON.stringify(review).includes(SECRET))
pass('review notification and dedicated type queue without input text (shows intent=replace-value, text length and safe target only)')
const seen = { type: 'review/viewport', id: pendType.id, view: 'control' }
assert.equal((await sendBg(seen)).ok, true)
assert.equal((await sendBg(seen)).ok, true)
assert.equal((await currentPending()).id, pendType.id)
assert.equal(cdpCalls('/*dsh-write-type*/').length, 0)
assert.equal((await sendBg({ ...seen, id: 'missing' })).ok, false)
pass('viewport receipt is diagnostic only; stale id rejected, no write')
assert.ok(!JSON.stringify(pendType).includes(SECRET), 'pending item has no text')
assert.equal(cdpCalls('/*dsh-write-type*/').length, 0, 'no type CDP before approval')
await approveNext('edge_type')
const outType = JSON.parse(await pType)
assert.equal((await sendBg(seen)).ok, false)
pass('completed approval cannot receive new viewport receipt')
assert.equal(outType.ok, true); assert.equal(outType.tool, 'edge_type'); assert.equal(outType.length, SECRET.length); assert.equal(outType.url, 'https://www.cnki.net/after-click'); assert.equal(outType.executionStatus, 'SUCCEEDED'); assert.ok(!JSON.stringify(outType).includes(SECRET), 'tool output has no text')
const typeCalls = cdpCalls('/*dsh-write-type*/'); assert.equal(typeCalls.length, 1)
const AT = payloadOf(typeCalls[0])
assert.equal(AT.text, SECRET); assert.equal(AT.mode, 'ref'); assert.equal(AT.refIndex, 1); assert.equal(AT.elementToken, 'el-ref1'); assert.equal(AT.docToken, tabs.get(11).docToken); assert.equal(AT.urlFull, 'https://www.cnki.net/after-click')
assert.equal(stats().typed, SECRET, 'value replaced in the same synchronous page unit bound to the approved element')
assert.equal(stats().type, 1)
assert.equal(insertCalls().length, 0, 'separate Input.insertText is no longer used')
st = await sendBg({ type: 'probe/getState' })
assert.equal(st.writeApprovals.length, 0)
assert.ok(!JSON.stringify(st.writeAudit).includes(SECRET), 'extension writeAudit has no text')
assert.ok(!JSON.stringify(st.logs).includes(SECRET), 'extension logs have no text')
assert.ok(!JSON.stringify(server.state.audit).includes(SECRET), 'host audit has no text')
const atype = lastAudit('edge_type'); assert.equal(atype.allowed, true); assert.equal(atype.cdpMethod, 'Runtime.evaluate'); assert.equal(atype.executionStatus, 'SUCCEEDED'); assert.equal(atype.stage, 'SUCCEEDED')
pass('edge_type: approval required; value replaced in-page via Runtime.evaluate after same-unit focus/activeElement check; Input.insertText not used; text never in pending/output/audit/logs')

// ---------- 7. select: approval -> option set ----------
scenario = {}; calls.length = 0
const pSel = byName.edge_select.execute({ tabId: 11, selector: '#sel', value: 'opt1' })
assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && p.tool === 'edge_select') }), 'select pending')
const pendSel = await currentPending()
assert.equal(pendSel.intent, 'choose-option'); assert.equal(pendSel.optionLabel, 'Option 1'); assert.equal(pendSel.target.tag, 'select')
assert.ok(pendSel.detail.includes('选择选项「Option 1」')); assert.ok(!JSON.stringify(pendSel).includes('#sel'), 'selector not exposed')
assert.equal(cdpCalls('/*dsh-write-select*/').length, 0)
await approveNext('edge_select')
const outSel = JSON.parse(await pSel)
assert.equal(outSel.ok, true); assert.equal(outSel.value, 'opt1'); assert.equal(outSel.label, 'Option 1'); assert.equal(outSel.url, 'https://www.cnki.net/after-click'); assert.equal(outSel.executionStatus, 'SUCCEEDED')
const selCalls = cdpCalls('/*dsh-write-select*/'); assert.equal(selCalls.length, 1)
const AS = payloadOf(selCalls[0])
assert.equal(AS.mode, 'selector'); assert.equal(AS.selector, '#sel'); assert.equal(AS.wantValue, 'opt1'); assert.equal(AS.wantLabel, null); assert.equal(AS.elementToken, 'el-sel-#sel')
assert.equal(stats().selected, 'opt1')
const asel = lastAudit('edge_select'); assert.equal(asel.allowed, true); assert.equal(asel.cdpMethod, 'Runtime.evaluate'); assert.equal(asel.executionStatus, 'SUCCEEDED'); assert.equal(asel.stage, 'SUCCEEDED')
pass('edge_select: approval shows option label; same-unit verify+set selected value via Runtime.evaluate; audit allowed/executionStatus=SUCCEEDED')

// ---------- 8. wait_for: read-only wait, no write approval needed ----------
scenario = { waitResult: { ok: true, present: true, visible: true } }; calls.length = 0; const badgeBefore = calls.filter((c) => c.op === 'action.setBadgeText').length
const outWait = JSON.parse(await byName.edge_wait_for.execute({ tabId: 11, selector: '#ready', state: 'visible', timeoutMs: 1000 }))
assert.equal(outWait.ok, true); assert.equal(outWait.found, true); assert.equal(outWait.state, 'visible')
assert.equal((await currentPending()), null, 'wait_for never creates pending approval')
assert.equal(calls.filter((c) => c.op === 'action.setBadgeText').length, badgeBefore, 'wait_for never sets pending badge')
assert.equal(cdpCalls('/*dsh-wait*/').length, 1)
const aw = lastAudit('edge_wait_for'); assert.equal(aw.allowed, true); assert.equal(aw.cdpMethod, 'Runtime.evaluate'); assert.equal(aw.executionStatus, 'SUCCEEDED')
pass('edge_wait_for: read-only visibility wait executes with lease only (no pending approval/badge); audit allowed/executionStatus=SUCCEEDED')
scenario = { waitResult: { ok: true, present: false, visible: false } }; calls.length = 0
await assert.rejects(() => byName.edge_wait_for.execute({ tabId: 11, selector: '#never', state: 'visible', timeoutMs: 150 }), (e) => e.code === 'WAIT_TIMEOUT' || /WAIT_TIMEOUT/.test(String(e.message)))
assert.equal(lastAudit('edge_wait_for').denied, 'WAIT_TIMEOUT'); assert.equal(lastAudit('edge_wait_for').executionStatus, 'NOT_EXECUTED')
pass('edge_wait_for timeout: WAIT_TIMEOUT, audit denied=WAIT_TIMEOUT executionStatus=NOT_EXECUTED')

// ---------- 9. navigate: its own approval -> Page.navigate, approval consumed, lease updated ----------
scenario = {}; calls.length = 0
const pNav2 = byName.edge_navigate.execute({ tabId: 11, url: 'https://www.cnki.net/page2' })
assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && p.tool === 'edge_navigate' && p.action === 'navigate') }), 'navigate pending')
const pendNav2 = await currentPending(); assert.equal(pendNav2.targetUrl, 'https://www.cnki.net/page2'); assert.equal(pendNav2.url, 'https://www.cnki.net/after-click')
assert.ok(!calls.some((c) => c.op === 'debugger.sendCommand' && c.method === 'Page.navigate'), 'no Page.navigate before approval')
await approveNext('edge_navigate')
const outNav2 = JSON.parse(await pNav2)
assert.equal(outNav2.ok, true); assert.equal(outNav2.url, 'https://www.cnki.net/page2'); assert.equal(outNav2.host, 'www.cnki.net'); assert.equal(outNav2.executionStatus, 'SUCCEEDED'); assert.equal(outNav2.stage, 'SUCCEEDED')
assert.equal(pageNavCalls().length, 1)
st = await sendBg({ type: 'probe/getState' }); assert.equal(st.writeApprovals.length, 0, 'navigation approval consumed/invalidated'); assert.equal(st.leases.length, 1); assert.equal(st.leases[0].url, 'https://www.cnki.net/page2')
const an2 = lastAudit('edge_navigate'); assert.equal(an2.allowed, true); assert.equal(an2.cdpMethod, 'Page.navigate'); assert.equal(an2.executionStatus, 'SUCCEEDED'); assert.equal(an2.stage, 'SUCCEEDED')
pass('edge_navigate: own pending+approval required; Page.navigate executed; approval consumed; lease kept at new allowlisted url')
// navigate to allowed url that ends on disallowed final URL -> abort/cleanup + EXECUTION_UNKNOWN + isolation
scenario = { navigateRedirect: 'https://evil.example/landing' }; calls.length = 0
const pNavBad = byName.edge_navigate.execute({ tabId: 11, url: 'https://www.cnki.net/redir' })
await approveNext('edge_navigate')
const navBadErr = await errOf(pNavBad)
assert.equal(navBadErr.code, 'FINAL_URL_NOT_ALLOWED'); assert.equal(navBadErr.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(navBadErr.stage, 'DISPATCHED')
await sleep(60)
st = await sendBg({ type: 'probe/getState' }); assert.equal(st.leases.length, 0, 'lease dropped after off-allowlist final url')
const ab = lastAudit('edge_navigate'); assert.equal(ab.allowed, false); assert.equal(ab.denied, 'FINAL_URL_NOT_ALLOWED'); assert.equal(ab.reason, 'FINAL_URL_NOT_ALLOWED'); assert.equal(ab.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(ab.stage, 'DISPATCHED')
assert.ok(calls.some((c) => c.op === 'tabs.ungroup' && JSON.stringify(c.ids) === '[11]'), 'agent tab ungrouped when lease is lost')
const isoNav = st.isolatedTabs.find((i) => i.tabId === 11); assert.ok(isoNav, 'tab isolated after dispatched navigation left allowlist'); assert.equal(isoNav.opId, navBadErr.opId); assert.equal(isoNav.executionStatus, 'EXECUTION_UNKNOWN')
const extAb = (await extAuditFor(navBadErr.opId)).slice(-1)[0]; assert.equal(extAb.allowed, false); assert.equal(extAb.reason, 'FINAL_URL_NOT_ALLOWED'); assert.equal(extAb.executionStatus, 'EXECUTION_UNKNOWN')
assert.equal(st.recentOps.find((o) => o.opId === navBadErr.opId).executionStatus, 'EXECUTION_UNKNOWN')
await releaseIso(11, navBadErr.opId)
pass('edge_navigate final URL guard: off-allowlist final URL -> FINAL_URL_NOT_ALLOWED with EXECUTION_UNKNOWN (not NOT_EXECUTED), lease dropped immediately, agent tab ungrouped, tab isolated until human release')
// restore tab/lease for F3/D3 tests
scenario = {}; await sleep(60)
const tab11 = tabs.get(11); tab11.url = 'https://www.cnki.net/kns'; tab11.title = 'CNKI'; tab11.status = 'complete'; delete tab11.pendingUrl
addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
await freshSnapshot()

// ---------- 9b. F3: post-action URL differs -> EXECUTION_UNKNOWN, tab isolated, no allowed audit ----------
scenario = { actionResult: { ok: true, tag: 'a', role: 'a', name: 'Link', href: 'https://evil.example/other', stage: 'DISPATCHED', actionTaken: true, preliminary: ['scroll'] } }; calls.length = 0
const pBadHref = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
await approveNext('edge_click')
const badHrefErr = await errOf(pBadHref)
assert.equal(badHrefErr.code, 'LEASE_CHANGED'); assert.equal(badHrefErr.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(badHrefErr.reason, 'LEASE_CHANGED'); assert.equal(badHrefErr.stage, 'DISPATCHED')
assert.equal(lastAudit('edge_click').allowed, false); assert.equal(lastAudit('edge_click').denied, 'LEASE_CHANGED'); assert.equal(lastAudit('edge_click').executionStatus, 'EXECUTION_UNKNOWN')
st = await sendBg({ type: 'probe/getState' }); const badExt = (await extAuditFor(badHrefErr.opId)).slice(-1)[0]; assert.equal(badExt.allowed, false); assert.equal(badExt.reason, 'LEASE_CHANGED'); assert.equal(badExt.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(st.writeApprovals.length, 0)
assert.ok(st.isolatedTabs.some((i) => i.tabId === 11 && i.opId === badHrefErr.opId), 'post-action URL mismatch isolates tab')
await releaseIso(11, badHrefErr.opId)
scenario = {}
pass('F3 post-action URL check: expression location.href differs from approved URL -> host+extension audit allowed=false reason=LEASE_CHANGED executionStatus=EXECUTION_UNKNOWN (action had been dispatched), tab isolated until release, no approval retained')

// ---------- 9c. F3 pre-CDP revalidation: URL/lease changed between approval and CDP -> LEASE_CHANGED, no write command ----------
scenario = {}; calls.length = 0
const pPreCdp = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
assert.ok(await waitFor(async () => (await currentPending()) !== null), 'pending for pre-CDP check')
scenario.getUrlOnce = 'https://evil.example/pre-cdp'
await approveNext('edge_click')
const preErr = await errOf(pPreCdp)
assert.equal(preErr.code, 'LEASE_CHANGED'); assert.equal(preErr.executionStatus, 'NOT_EXECUTED'); assert.equal(preErr.stage, 'PRECHECK')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0, 'no click expression sent after pre-CDP lease/url mismatch')
assert.equal(lastAudit('edge_click').allowed, false); assert.equal(lastAudit('edge_click').denied, 'LEASE_CHANGED'); assert.equal(lastAudit('edge_click').executionStatus, 'NOT_EXECUTED')
st = await sendBg({ type: 'probe/getState' }); const preExt = (await extAuditFor(preErr.opId)).slice(-1)[0]; assert.equal(preExt.allowed, false); assert.equal(preExt.reason, 'LEASE_CHANGED'); assert.equal(preExt.executionStatus, 'NOT_EXECUTED'); assert.equal(st.writeApprovals.length, 0); assert.equal(st.isolatedTabs.length, 0, 'pre-dispatch refusal does not isolate')
pass('F3 pre-CDP revalidation: tab URL changed after approval -> LEASE_CHANGED/NOT_EXECUTED, host+extension audit recorded, no mutating CDP sent, approval consumed, tab not isolated')

// ---------- 10. F3/D3: debugger detach & Stop abort in-flight approved writes; Stop/disconnect rejects writes ----------
scenario = { slowClickMs: 500 }; calls.length = 0
const pDet = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
await approveNext('edge_click')
assert.ok(await waitFor(() => cdpCalls('/*dsh-write-click*/').length === 1), 'click expression sent (slow response)')
attached.delete(11); detachListener({ tabId: 11 }, 'canceled_by_user')
const detErr = await errOf(pDet)
assert.equal(detErr.code, 'DEBUGGER_DETACHED'); assert.equal(detErr.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(detErr.stage, 'DISPATCHED')
assert.ok(await waitFor(() => { const a = lastAudit('edge_click'); return a.allowed === false && a.denied === 'DEBUGGER_DETACHED' && a.executionStatus === 'EXECUTION_UNKNOWN' }), 'host audit DEBUGGER_DETACHED/EXECUTION_UNKNOWN')
st = await sendBg({ type: 'probe/getState' })
const detExt = (await extAuditFor(detErr.opId)).slice(-1)[0]; assert.equal(detExt.allowed, false); assert.equal(detExt.reason, 'DEBUGGER_DETACHED'); assert.equal(detExt.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(detExt.stage, 'DISPATCHED')
assert.equal(st.leases.length, 0); assert.equal(st.writeApprovals.length, 0); assert.ok(st.isolatedTabs.some((i) => i.tabId === 11 && i.opId === detErr.opId), 'detach during dispatched write isolates tab')
await releaseIso(11, detErr.opId)
pass('F3 debugger detach aborts in-flight approved write: host+extension audit denied DEBUGGER_DETACHED with EXECUTION_UNKNOWN (dispatched), no allowed:true, lease/approval cleared, tab isolated until release')
// restore lease (socket still connected)
scenario = {}; addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
await freshSnapshot()
scenario = { slowClickMs: 500 }; calls.length = 0; const stopStart = server.state.audit.length
const pStopIn = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
const pendStop = await approveNext('edge_click')
assert.ok(await waitFor(() => cdpCalls('/*dsh-write-click*/').length === 1), 'click expression sent before Stop')
const stopRes = await sendBg({ type: 'probe/disconnect' })
assert.equal(stopRes.action, 'disconnect')
const stopErr = await errOf(pStopIn)
assert.equal(stopErr.code, 'NOT_CONNECTED'); assert.equal(stopErr.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(stopErr.stage, 'DISPATCHED')
assert.ok(await waitFor(() => { const a = lastAudit('edge_click'); return a.allowed === false && a.denied === 'NOT_CONNECTED' && a.executionStatus === 'EXECUTION_UNKNOWN' }), 'host audit records conservative EXECUTION_UNKNOWN when connection drops (NOT_CONNECTED)')
st = await sendBg({ type: 'probe/getState' })
const stopExt = (await extAuditFor(pendStop.opId)).slice(-1)[0]; assert.equal(stopExt.allowed, false); assert.equal(stopExt.reason, 'STOPPED', 'extension knows the real cancel cause STOPPED'); assert.equal(stopExt.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(stopExt.stage, 'DISPATCHED')
assert.equal(st.pendingApprovals.length, 0); assert.equal(st.leases.length, 0); assert.equal(st.writeApprovals.length, 0); assert.equal(badgeText, '')
assert.ok(st.isolatedTabs.some((i) => i.tabId === 11 && i.opId === pendStop.opId), 'Stop during dispatched write isolates tab')
assert.equal(server.state.audit.slice(stopStart).filter((e) => e.tool === 'edge_click' && e.allowed === true).length, 0, 'no allowed:true after Stop')
await releaseIso(11, pendStop.opId)
pass('F3/D3 Stop aborts in-flight approved write: extension reason STOPPED + EXECUTION_UNKNOWN, host conservative NOT_CONNECTED + EXECUTION_UNKNOWN, no allowed:true, pending/lease/approval/badge cleared, tab isolated until release')
calls.length = 0; scenario = {}
const discErr = await errOf(byName.edge_click.execute({ tabId: 11, ref: 'e0' }))
assert.equal(discErr.code, 'NOT_CONNECTED'); assert.equal(discErr.executionStatus, 'NOT_EXECUTED'); assert.equal(discErr.stage, 'VALIDATE')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0)
assert.equal(lastAudit('edge_click').denied, 'NOT_CONNECTED'); assert.equal(lastAudit('edge_click').executionStatus, 'NOT_EXECUTED')
pass('D3 disconnected: subsequent write rejected NOT_CONNECTED/NOT_EXECUTED on the host before sending, no CDP, audit recorded')
const recon = await sendBg({ type: 'probe/connect', port })
assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true }, 3000), 'reconnected')
calls.length = 0
const noLeaseErr = await errOf(byName.edge_click.execute({ tabId: 11, ref: 'e0' }))
assert.equal(noLeaseErr.code, 'TAB_NOT_SHARED'); assert.equal(noLeaseErr.executionStatus, 'NOT_EXECUTED')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0)
assert.equal(lastAudit('edge_click').denied, 'TAB_NOT_SHARED'); assert.equal(lastAudit('edge_click').executionStatus, 'NOT_EXECUTED')
pass('D3 after reconnect: leases still empty; write rejected TAB_NOT_SHARED/NOT_EXECUTED, no CDP, audit denied=TAB_NOT_SHARED')

// ---------- 11. static checks: UI/control messages/approval cannot be self-approved via WS ----------
{
  const html = readFileSync(path.join(ext, 'sidepanel.html'), 'utf8')
  const js = readFileSync(path.join(ext, 'sidepanel.js'), 'utf8')
  const bg = readFileSync(path.join(ext, 'background.js'), 'utf8')
  const toolsSrc = readFileSync(path.join(root, 'lib/tools.js'), 'utf8')
  assert.ok(html.includes('id="pendingWrites"') && html.includes('id="writeApprovals"') && html.includes('允许本次') && html.includes('拒绝'))
  assert.ok(html.includes('每次批准只绑定到这一条具体的 tool/action'))
  assert.ok(html.includes('id="writeResults"') && html.includes('解除隔离') && html.includes('EXECUTION_UNKNOWN'))
  assert.ok(js.includes("'write/approve'") && js.includes("'write/deny'") && js.includes("'write/revoke'") && js.includes("'write/releaseIsolation'") && js.includes('renderWrites') && js.includes('renderResults') && js.includes('targetUrl'))
  assert.ok(bg.includes('const APPROVAL_TIMEOUT_MS = 60000') && toolsSrc.includes('const WRITE_DEFAULT_APPROVAL_MS = 60000'))
  assert.ok(bg.includes('chrome.action.setBadgeText') && bg.includes('chrome.tabs.group') && bg.includes('DSH Agent'))
  assert.ok(bg.includes('approval.action !== action') && bg.includes('validWriteApproval(tabId, approvalId, opId, action, tool)') && bg.includes('a.id !== approvalId || a.opId !== opId'), 'approval bound to opId/approvalId/action/tool')
  assert.ok(bg.includes('runtime.writeApprovals.delete(tabId)') && bg.includes('assertWriteContext') && bg.includes('v.href !== approval.urlFull') && bg.includes('paramDigest'), 'one-time consume + pre/post URL/lease revalidation + param digest')
  assert.ok(bg.includes("method === 'page.writeAbort'") && bg.includes('abortAllWriteTasks') && bg.includes('abortWriteTaskForTab') && bg.includes('runtime.writeTasks') && bg.includes('cancelWriteOp') && bg.includes('TAB_ISOLATED') && bg.includes('bridgeWriteJournal'), 'write task abort/cancel receipt/isolation/journal')
  assert.ok(toolsSrc.includes('requestTimeoutMs = approvalTimeoutMs + budget + 5000') && toolsSrc.includes("server.request('page.writeAbort'") && toolsSrc.includes('data.url !== requestedUrl') && toolsSrc.includes('EXECUTION_UNKNOWN') && toolsSrc.includes("opId = 'wop-' + crypto.randomUUID()"), 'host timeout budget + cancel receipt + URL recheck + opId')
  assert.ok(!bg.includes("method === 'write/approve'") && !bg.includes("method === 'write/deny'"), 'WS call handler cannot approve/deny')
  const callSection = bg.slice(bg.indexOf('async function handleCall(msg) {'), bg.indexOf('async function snapshot() {'))
  assert.ok(callSection.length > 100 && !callSection.includes('releaseIsolation') && !callSection.includes('write/approve') && !callSection.includes('write/releaseIsolation'), 'WS call handler cannot approve/deny/release isolation')
  assert.ok(!bg.includes('chrome.cookies') && !bg.includes('document.cookie'))
  const stFinal = await sendBg({ type: 'probe/getState' })
  assert.ok(Array.isArray(stFinal.writeAudit) && stFinal.writeAudit.length > 0)
  for (const key of ['time', 'opId', 'approvalId', 'tool', 'tabId', 'host', 'action', 'stage', 'allowed', 'denied', 'reason', 'executionStatus', 'cdpMethod']) assert.ok(key in stFinal.writeAudit[0], 'extension audit has ' + key)
  const status = JSON.parse(await byName.edge_status.execute({}))
  assert.ok(Array.isArray(status.recentAudit) && status.recentAudit.length > 0)
  const wa = status.recentAudit.find((e) => e.tool === 'edge_click')
  assert.ok(wa && 'time' in wa && 'tabId' in wa && 'host' in wa && 'action' in wa && 'allowed' in wa && 'denied' in wa && 'reason' in wa && 'cdpMethod' in wa && 'opId' in wa && 'approvalId' in wa && 'stage' in wa && 'executionStatus' in wa)
  assert.ok(!JSON.stringify(status).includes(token), 'edge_status never exposes token')
  assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'debugger', 'sidePanel', 'storage', 'tabGroups', 'tabs'])
  pass('static+audit: control page pending UI/allow-deny buttons, 60s default, badge/tabGroups, WS cannot self-approve/release, host/extension audit fields complete (opId/approvalId/stage/reason/executionStatus), no token')
}

// ================= R47 new cases: A = write outcome / cancellation semantics =================
tab11.url = 'https://www.cnki.net/kns'; tab11.title = 'CNKI'; tab11.status = 'complete'; delete tab11.pendingUrl
addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
await freshSnapshot()

// A1: duplicate opId rejected, never replayed
scenario = {}; calls.length = 0; stats().click = 0
let stA = await sendBg({ type: 'probe/getState' }); assert.equal(stA.isolatedTabs.length, 0)
const pDup = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
assert.ok(await waitFor(async () => (await currentPending()) !== null))
const pendDup = await currentPending()
assert.ok(/^wop-[0-9a-f-]+$/.test(pendDup.opId)); assert.notEqual(pendDup.opId, pend1.opId)
const dupP = server.request('page.click', { tabId: 11, ref: 'e0', opId: pendDup.opId, approvalTimeoutMs: 5000 }).then(() => null, (e) => e)
await sleep(80)
assert.equal((await sendBg({ type: 'probe/getState' })).pendingApprovals.length, 1, 'duplicate waits behind the per-tab write lock and never creates a second pending')
await sendBg({ type: 'write/approve', id: pendDup.id })
const outDup1 = JSON.parse(await pDup); assert.equal(outDup1.ok, true); assert.equal(outDup1.executionStatus, 'SUCCEEDED')
const dupErr = await dupP
assert.ok(dupErr); assert.equal(dupErr.code, 'DUPLICATE_OPERATION'); assert.equal(dupErr.executionStatus, 'NOT_EXECUTED'); assert.equal(dupErr.reason, 'DUPLICATE_OPERATION')
assert.equal(stats().click, 1, 'duplicate opId never replayed on the page'); assert.equal(cdpCalls('/*dsh-write-click*/').length, 1)
stA = await sendBg({ type: 'probe/getState' }); assert.equal(stA.recentOps.filter((o) => o.opId === pendDup.opId).length, 1)
pass('A1 opId binding/dedupe: duplicate opId rejected DUPLICATE_OPERATION/NOT_EXECUTED (no second pending, no replay); one page action only')

// A2: per-tab serial writes
scenario = {}; calls.length = 0; stats().click = 0
const s1 = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
const s2 = byName.edge_click.execute({ tabId: 11, selector: '#second' })
assert.ok(await waitFor(async () => (await currentPending()) !== null))
const firstP = await currentPending()
await sleep(80)
const stA2 = await sendBg({ type: 'probe/getState' })
assert.deepEqual(stA2.pendingApprovals.map((p) => p.opId), [firstP.opId], 'second write waits for the first (per-tab serial queue)')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 0)
await sendBg({ type: 'write/approve', id: firstP.id })
const o1 = JSON.parse(await s1); assert.equal(o1.ok, true); assert.equal(o1.executionStatus, 'SUCCEEDED')
assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && p.opId !== firstP.opId && p.tool === 'edge_click') }), 'second write becomes pending only after the first finished')
const secondP = await currentPending(); assert.equal(cdpCalls('/*dsh-write-click*/').length, 1, 'second not dispatched while waiting')
await sendBg({ type: 'write/approve', id: secondP.id })
const o2 = JSON.parse(await s2); assert.equal(o2.ok, true); assert.equal(o2.executionStatus, 'SUCCEEDED')
assert.equal(cdpCalls('/*dsh-write-click*/').length, 2); assert.equal(stats().click, 2)
pass('A2 per-tab serial writes: concurrent writes on one tab run strictly one after another, each with its own approval; the second never becomes pending or dispatches before the first reaches a terminal state')

// A3: host timeout before dispatch -> cancel receipt NOT_DISPATCHED -> NOT_EXECUTED
let hostTimeoutMs = 100000
const timeoutServer = {
  request(method, params, opts) {
    if (method === 'page.click' || method === 'page.type') return server.request(method, params, { ...(opts || {}), timeoutMs: Math.min(opts && opts.timeoutMs ? opts.timeoutMs : 30000, hostTimeoutMs) })
    return server.request(method, params, opts)
  },
  audit(entry) { server.audit(entry) },
}
const htByName = Object.fromEntries(buildToolSpecs(timeoutServer, { ...cfg, approvalTimeoutMs: 5000 }, Promise.resolve()).map((s) => [s.name, s]))
scenario = {}; calls.length = 0; stats().click = 0; hostTimeoutMs = 200
const htBefore = server.state.audit.length
const htErr = await errOf(htByName.edge_click.execute({ tabId: 11, ref: 'e0' }))
assert.ok(htErr); assert.equal(htErr.code, 'HOST_TIMEOUT'); assert.equal(htErr.executionStatus, 'NOT_EXECUTED'); assert.equal(htErr.stage, 'PENDING'); assert.equal(htErr.receipt, 'NOT_DISPATCHED')
assert.equal(stats().click, 0); assert.equal(cdpCalls('/*dsh-write-click*/').length, 0)
assert.equal((await sendBg({ type: 'probe/getState' })).pendingApprovals.length, 0, 'host timeout cancellation cleared the pending approval')
const htAud = server.state.audit.slice(htBefore).filter((e) => e.tool === 'edge_click').slice(-1)[0]
assert.equal(htAud.allowed, false); assert.equal(htAud.denied, 'HOST_TIMEOUT'); assert.equal(htAud.reason, 'HOST_TIMEOUT'); assert.equal(htAud.executionStatus, 'NOT_EXECUTED'); assert.equal(htAud.stage, 'PENDING'); assert.ok(htAud.opId && htAud.approvalId)
const htExt = (await extAuditFor(htAud.opId)).slice(-1)[0]; assert.equal(htExt.reason, 'HOST_TIMEOUT'); assert.equal(htExt.executionStatus, 'NOT_EXECUTED'); assert.equal(htExt.allowed, false); assert.equal(htExt.stage, 'PENDING')
const unknownRcpt = await server.request('page.writeAbort', { opId: 'never-existed-op', reason: 'HOST_TIMEOUT' })
assert.equal(unknownRcpt.receipt, 'UNKNOWN'); assert.equal(unknownRcpt.aborted, false); assert.equal(unknownRcpt.executionStatus, 'EXECUTION_UNKNOWN')
hostTimeoutMs = 100000
pass('A3 host timeout before dispatch: real cancel reason HOST_TIMEOUT sent; receipt NOT_DISPATCHED -> host+extension audit reason HOST_TIMEOUT + executionStatus NOT_EXECUTED, pending cleared, zero page action; abort for unknown opId returns receipt UNKNOWN/EXECUTION_UNKNOWN')

// A4: host timeout after dispatch -> receipt DISPATCHED -> EXECUTION_UNKNOWN + isolation blocks next write
let gate4; scenario = { actionGate: new Promise((r) => { gate4 = r }) }; calls.length = 0; stats().click = 0; hostTimeoutMs = 450
const htBefore4 = server.state.audit.length
const htP = htByName.edge_click.execute({ tabId: 11, ref: 'e0' })
const pendHT = await approveNext('edge_click')
const htErr4 = await errOf(htP)
assert.ok(htErr4); assert.equal(htErr4.code, 'HOST_TIMEOUT'); assert.equal(htErr4.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(htErr4.stage, 'DISPATCHED'); assert.equal(htErr4.receipt, 'DISPATCHED')
gate4(); await sleep(150)
const htAud4 = server.state.audit.slice(htBefore4).filter((e) => e.tool === 'edge_click').slice(-1)[0]
assert.equal(htAud4.allowed, false); assert.equal(htAud4.denied, 'HOST_TIMEOUT'); assert.equal(htAud4.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(htAud4.stage, 'DISPATCHED')
let st4 = await sendBg({ type: 'probe/getState' })
assert.ok(st4.isolatedTabs.some((i) => i.tabId === 11 && i.opId === pendHT.opId), 'host timeout after dispatch isolates the tab')
const ext4 = st4.writeAudit.filter((e) => e.opId === pendHT.opId)
assert.equal(ext4.length, 1, 'single terminal extension audit record (late ok response does not add SUCCEEDED)')
assert.equal(ext4[0].executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(ext4[0].reason, 'HOST_TIMEOUT'); assert.equal(ext4[0].allowed, false)
assert.equal(stats().click, 1, 'late page action happened, but the outcome stays EXECUTION_UNKNOWN and is not retried')
assert.ok(st4.logs.some((l) => l.kind === 'write.lateResult'), 'late response observed and logged without upgrading status')
hostTimeoutMs = 100000; scenario = {}
calls.length = 0; stats().click = 1
const blockedErr = await errOf(byName.edge_click.execute({ tabId: 11, ref: 'e0' }))
assert.equal(blockedErr.code, 'TAB_ISOLATED'); assert.equal(blockedErr.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(blockedErr.reason, 'TAB_ISOLATED')
assert.equal(stats().click, 1, 'no page action while isolated'); assert.equal(cdpCalls('/*dsh-resolve*/').length, 0, 'isolated tab rejects before resolve/approval'); assert.equal((await currentPending()), null)
assert.equal(lastAudit('edge_click').executionStatus, 'EXECUTION_UNKNOWN')
await releaseIso(11, pendHT.opId)
pass('A4 host timeout after dispatch: cancel receipt DISPATCHED -> EXECUTION_UNKNOWN; late ok response logged but never upgrades status; next write blocked TAB_ISOLATED (EXECUTION_UNKNOWN) with zero page action until explicit human release')

// A6: USER_CANCELLED cause before dispatch + allowed:false vs EXECUTION_UNKNOWN contrast
scenario = {}; calls.length = 0; stats().click = 0
const ucP = server.request('page.click', { tabId: 11, ref: 'e0', opId: 'cancel-user-op', approvalTimeoutMs: 5000 }).then(() => null, (e) => e)
assert.ok(await waitFor(async () => { const x = await currentPending(); return !!(x && x.opId === 'cancel-user-op') }))
const ucR = await server.request('page.writeAbort', { opId: 'cancel-user-op', reason: 'USER_CANCELLED' })
assert.equal(ucR.receipt, 'NOT_DISPATCHED'); assert.equal(ucR.executionStatus, 'NOT_EXECUTED'); assert.equal(ucR.reason, 'USER_CANCELLED'); assert.equal(ucR.aborted, true)
const ucE = await ucP; assert.equal(ucE.code, 'USER_CANCELLED'); assert.equal(ucE.executionStatus, 'NOT_EXECUTED')
const ucExt = (await extAuditFor('cancel-user-op')).slice(-1)[0]; assert.equal(ucExt.reason, 'USER_CANCELLED'); assert.equal(ucExt.executionStatus, 'NOT_EXECUTED'); assert.equal(ucExt.allowed, false)
assert.equal(stats().click, 0)
const anyUnknown = (await sendBg({ type: 'probe/getState' })).writeAudit.some((e) => e.allowed === false && e.executionStatus === 'EXECUTION_UNKNOWN')
assert.ok(anyUnknown, 'earlier dispatched unknowns are recorded as allowed:false with executionStatus=EXECUTION_UNKNOWN')
pass('A6 cause vs executionStatus: USER_CANCELLED before dispatch -> receipt NOT_DISPATCHED + NOT_EXECUTED; earlier EXECUTION_UNKNOWN records prove allowed:false is not evidence that nothing changed')

// A5: service restart restores UNKNOWN op + isolation from the persisted journal (no downgrade)
let gate5; scenario = { actionGate: new Promise((r) => { gate5 = r }) }; calls.length = 0
const pRestart = server.request('page.click', { tabId: 11, ref: 'e0', opId: 'restart-unknown-op', approvalTimeoutMs: 5000 }).then(() => null, (e) => e)
assert.ok(await waitFor(async () => { const x = await currentPending(); return !!(x && x.opId === 'restart-unknown-op') }))
await sendBg({ type: 'write/approve', id: (await currentPending()).id })
assert.ok(await waitFor(() => cdpCalls('/*dsh-write-click*/').length === 1), 'restart op dispatched')
const rcpt5 = await server.request('page.writeAbort', { opId: 'restart-unknown-op', reason: 'HOST_TIMEOUT' })
assert.equal(rcpt5.receipt, 'DISPATCHED'); assert.equal(rcpt5.executionStatus, 'EXECUTION_UNKNOWN')
const e5 = await pRestart; assert.equal(e5.code, 'HOST_TIMEOUT'); assert.equal(e5.executionStatus, 'EXECUTION_UNKNOWN')
gate5(); await sleep(120); scenario = {}
assert.ok(await waitFor(() => { const j = storage.bridgeWriteJournal; return !!(j && Array.isArray(j.ops) && j.ops.some((o) => o.opId === 'restart-unknown-op' && o.executionStatus === 'EXECUTION_UNKNOWN') && Array.isArray(j.isolation) && j.isolation.some((i) => i.opId === 'restart-unknown-op')) }), 'journal persisted UNKNOWN + isolation')
assert.ok(!JSON.stringify(storage.bridgeWriteJournal).includes('TERMINAL-SECRET-MARKER'))
const oldExtSessionId = (await sendBg({ type: 'probe/getState' })).sessionId
// graceful stop of the old instance (prevents its reconnect loop from stealing the new connection)
await sendBg({ type: 'probe/disconnect' })
storage.probePort = port
await import(pathToFileURL(path.join(ext, 'background.js')).href + '?restart=' + Date.now())
assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true }, 3000), 'restarted background connected')
let stR = await sendBg({ type: 'probe/getState' })
assert.deepEqual(stR.capabilities, { type: true, click: false, navigate: false, select: false }, 'fixture capabilities are session-only: restart returns to default-deny')
assert.ok(/^ext-/.test(stR.sessionId) && stR.sessionId !== oldExtSessionId, 'new extension session id after restart')
const reEnable = await sendBg({ type: 'write/testCapabilities', confirm: true, capabilities: { click: true, navigate: true, select: true }, note: 'isolated-fixture-selftest-restart' })
assert.equal(reEnable.actionResult.ok, true)
assert.ok(stR.isolatedTabs.some((i) => i.tabId === 11 && i.opId === 'restart-unknown-op' && i.executionStatus === 'EXECUTION_UNKNOWN'), 'isolation restored after restart')
const recR = stR.recentOps.find((o) => o.opId === 'restart-unknown-op'); assert.ok(recR); assert.equal(recR.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(recR.committed, true)
assert.equal(stR.leases.length, 0, 'leases are never restored across a restart')
addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: tabs.get(11).url }); assert.equal(addLease.actionResult.ok, true)
await freshSnapshot()
calls.length = 0
const isoErr = await errOf(byName.edge_click.execute({ tabId: 11, ref: 'e0' }))
assert.equal(isoErr.code, 'TAB_ISOLATED'); assert.equal(isoErr.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(cdpCalls('/*dsh-write-click*/').length, 0)
const stillIso = await sendBg({ type: 'write/releaseIsolation', tabId: 11, opId: 'restart-unknown-op' })
assert.equal(stillIso.actionResult.ok, false); assert.equal(stillIso.actionResult.error, 'CONFIRM_REQUIRED')
await releaseIso(11, 'restart-unknown-op')
const dupR = await errOf(server.request('page.click', { tabId: 11, ref: 'e0', opId: 'restart-unknown-op', approvalTimeoutMs: 1000 }))
assert.equal(dupR.code, 'DUPLICATE_OPERATION'); assert.equal(dupR.executionStatus, 'NOT_EXECUTED'); assert.equal(cdpCalls('/*dsh-write-click*/').length, 0, 'persisted record still rejects duplicate opId after restart')
const pR = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
await approveNext('edge_click')
const outR = JSON.parse(await pR); assert.equal(outR.ok, true); assert.equal(outR.executionStatus, 'SUCCEEDED')
pass('A5 service restart: persisted journal restores UNKNOWN op and tab isolation (never downgraded to NOT_EXECUTED); write still blocked TAB_ISOLATED; after explicit release the persisted opId is rejected DUPLICATE_OPERATION and a fresh op succeeds once')

// ================= R47 new cases: B = approval bound to the actual target/action =================
// B1: pre-approval read-only target/policy checks fail closed
await sleep(30); scenario = {}
const rejectCases = [
  ['edge_click', { tabId: 11, selector: '.dup' }, 'SELECTOR_NOT_UNIQUE', 'click'],
  ['edge_click', { tabId: 11, selector: '#hidden' }, 'TARGET_HIDDEN', 'click'],
  ['edge_click', { tabId: 11, selector: '#disabled' }, 'ELEMENT_DISABLED', 'click'],
  ['edge_click', { tabId: 11, selector: '#delete' }, 'CONSEQUENTIAL_CONTROL', 'click'],
  ['edge_click', { tabId: 11, selector: '#submit', }, 'CONSEQUENTIAL_CONTROL', 'click'],
  ['edge_click', { tabId: 11, selector: '#framebtn' }, 'FRAME_NOT_ALLOWED', 'click'],
  ['edge_type', { tabId: 11, selector: '#pwd', text: 'harmless-marker' }, 'SENSITIVE_FIELD', 'type'],
  ['edge_type', { tabId: 11, selector: '#otp', text: 'harmless-marker' }, 'SENSITIVE_AUTOCOMPLETE', 'type'],
  ['edge_type', { tabId: 11, selector: '#hidden', text: 'harmless-marker' }, 'TARGET_HIDDEN', 'type'],
  ['edge_type', { tabId: 11, selector: '#ro', text: 'harmless-marker' }, 'ELEMENT_DISABLED', 'type'],
  ['edge_type', { tabId: 11, selector: '#num', text: 'harmless-marker' }, 'INPUT_TYPE_NOT_ALLOWED', 'type'],
  ['edge_select', { tabId: 11, selector: '#sel', value: 'x' }, 'OPTION_DISABLED', 'select'],
  ['edge_select', { tabId: 11, selector: '#sel', label: 'Same' }, 'OPTION_AMBIGUOUS', 'select'],
  ['edge_select', { tabId: 11, selector: '#sel', value: 'missing' }, 'OPTION_NOT_FOUND', 'select'],
  ['edge_select', { tabId: 11, selector: '#sel', value: 'x' }, 'SENSITIVE_FIELD', 'select'],
]
for (const [tool, args, code, kind] of rejectCases) {
  scenario = { resolveResult: { ok: false, error: code, count: 2 } }
  calls.length = 0
  const before = writeStats[kind]
  const err = await errOf(byName[tool].execute(args))
  assert.ok(err, tool + ' should reject ' + code)
  assert.equal(err.code, code); assert.equal(err.executionStatus, 'NOT_EXECUTED'); assert.equal(err.reason, code)
  assert.equal((await currentPending()), null, 'no pending for ' + code)
  assert.equal(cdpCalls('/*dsh-write-' + kind + '*/').length, 0, 'no mutating CDP for ' + code)
  assert.equal(writeStats[kind], before, 'page action count unchanged for ' + code)
  assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0)
  const ha = lastAudit(tool); assert.equal(ha.allowed, false); assert.equal(ha.denied, code); assert.equal(ha.executionStatus, 'NOT_EXECUTED'); assert.equal(ha.stage, 'PRECHECK')
  const ea = (await extAuditFor(err.opId)).slice(-1)[0]; assert.equal(ea.reason, code); assert.equal(ea.executionStatus, 'NOT_EXECUTED')
}
scenario = {}
pass('B1 pre-approval read-only policy: multi-match selector, hidden/disabled/consequential/frame controls, sensitive field/autocomplete/input type, disabled/duplicate/missing/sensitive options all fail closed (NOT_EXECUTED) with no pending approval and zero page actions')

// B2: in-page same-synchronous-unit refusals before commit
await freshSnapshot()
const refusals = [
  ['edge_click', { tabId: 11, ref: 'e0' }, 'TARGET_CHANGED', ['scroll'], 'click'],
  ['edge_click', { tabId: 11, ref: 'e0' }, 'URL_CHANGED', ['scroll'], 'click'],
  ['edge_click', { tabId: 11, ref: 'e0' }, 'DOCUMENT_CHANGED', ['scroll'], 'click'],
  ['edge_click', { tabId: 11, ref: 'e0' }, 'STALE_SNAPSHOT', ['scroll'], 'click'],
  ['edge_type', { tabId: 11, ref: 'e1', text: 'never-typed-marker' }, 'FOCUS_MISMATCH', ['scroll', 'focus'], 'type'],
]
for (const [tool, args, code, prelim, kind] of refusals) {
  scenario = { actionResult: { ok: false, error: code, stage: 'PRECHECK', actionTaken: false, preliminary: prelim } }; calls.length = 0
  const before = writeStats[kind]; const typedBefore = stats().typed
  const p = byName[tool].execute(args)
  await approveNext(tool)
  const err = await errOf(p)
  assert.ok(err); assert.equal(err.code, code); assert.equal(err.executionStatus, 'NOT_EXECUTED'); assert.equal(err.stage, 'DISPATCHED'); assert.equal(err.reason, code)
  assert.equal(writeStats[kind], before, 'zero committed page actions for ' + code)
  if (kind === 'type') assert.equal(stats().typed, typedBefore)
  const ea = (await extAuditFor(err.opId)).slice(-1)[0]
  assert.equal(ea.executionStatus, 'NOT_EXECUTED'); assert.equal(ea.reason, code); assert.equal(ea.allowed, false); assert.deepEqual(ea.preliminary, prelim, 'preliminary side effects recorded for ' + code)
  assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0)
  scenario = {}
}
await freshSnapshot()
pass('B2 in-page pre-action verification (same synchronous unit): TARGET_CHANGED/URL_CHANGED/DOCUMENT_CHANGED/STALE_SNAPSHOT and type FOCUS_MISMATCH -> NOT_EXECUTED at stage DISPATCHED, zero page action, preliminary scroll/focus recorded separately, tab not isolated')

// B3: same-URL reload invalidates snapshot; action carries element identity token (not just eN index)
scenario = {}; calls.length = 0; stats().click = 0
simulateNavigation(11, 'https://www.cnki.net/kns')
await sleep(80)
const reloadErr = await errOf(byName.edge_click.execute({ tabId: 11, ref: 'e0' }))
assert.equal(reloadErr.code, 'STALE_SNAPSHOT'); assert.equal(reloadErr.executionStatus, 'NOT_EXECUTED')
assert.equal((await currentPending()), null); assert.equal(stats().click, 0); assert.equal(cdpCalls('/*dsh-write-click*/').length, 0)
await freshSnapshot()
scenario = { resolveToken: 'el-identity-42' }; calls.length = 0
const pTok = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
assert.ok(await waitFor(async () => (await currentPending()) !== null))
const pendTok = await currentPending(); assert.equal(pendTok.target.name, 'Link')
await approveNext('edge_click')
const outTok = JSON.parse(await pTok); assert.equal(outTok.ok, true); assert.equal(outTok.executionStatus, 'SUCCEEDED')
const A3 = payloadOf(cdpCalls('/*dsh-write-click*/')[0])
assert.equal(A3.elementToken, 'el-identity-42', 'action verifies the resolved element identity token'); assert.equal(A3.refIndex, 0); assert.equal(A3.docToken, tabs.get(11).docToken)
assert.equal(A3.urlFull, 'https://www.cnki.net/kns')
scenario = {}
pass('B3 same-URL reload invalidates the snapshot (STALE_SNAPSHOT/NOT_EXECUTED, no pending, zero action); the approved action carries the resolved element token (not just eN index) plus document token and URL')

// B4: selector approval view never exposes selector / sensitive selector attributes
scenario = {}; calls.length = 0
const pB4 = byName.edge_click.execute({ tabId: 11, selector: 'button.primary[data-secret="SELMARKER"]' })
assert.ok(await waitFor(async () => (await currentPending()) !== null))
const pendB4 = await currentPending()
assert.ok(!JSON.stringify(pendB4).includes('SELMARKER') && !JSON.stringify(pendB4).includes('button.primary'), 'selector text is never exposed in the pending item')
assert.equal(pendB4.target.name, 'Link'); assert.ok(pendB4.detail.includes('点击 a「Link」')); assert.equal(pendB4.descriptorDigest.length, 64)
await approveNext('edge_click'); const outB4 = JSON.parse(await pB4); assert.equal(outB4.ok, true)
assert.equal(writeStats.lastA.selector, 'button.primary[data-secret="SELMARKER"]', 'selector is only sent to the page inside the bound action payload')
await sleep(40)
const stB4 = await sendBg({ type: 'probe/getState' })
for (const blob of [JSON.stringify(stB4.writeAudit), JSON.stringify(stB4.logs), JSON.stringify(server.state.audit), JSON.stringify(pendB4)]) assert.ok(!blob.includes('SELMARKER'), 'selector must not appear in audit/logs/pending')
pass('B4 selector approval view: safe role/name/digest shown in the pending item; CSS selector and sensitive selector attributes never appear in pending item, audit or logs')

// B5: navigation redirect guard via Page.frameNavigated -> immediate lease revocation + read/write blocked
scenario = { navigateEvent: { afterMs: 20, method: 'Page.frameNavigated', params: { frame: { id: 'F1', url: 'https://evil.example/redirected?secret=REDIRECTMARKER' } } } }; calls.length = 0
const pB5 = byName.edge_navigate.execute({ tabId: 11, url: 'https://www.cnki.net/redir-evt' })
await approveNext('edge_navigate')
const b5Err = await errOf(pB5)
assert.equal(b5Err.code, 'FINAL_URL_NOT_ALLOWED'); assert.equal(b5Err.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(b5Err.stage, 'DISPATCHED')
assert.ok(!String(b5Err.message).includes('REDIRECTMARKER'), 'error message redacts query')
assert.ok(calls.some((c) => c.op === 'debugger.sendCommand' && c.method === 'Page.stopLoading'), 'best-effort Page.stopLoading issued')
let stB5 = await sendBg({ type: 'probe/getState' })
assert.equal(stB5.leases.length, 0, 'lease dropped immediately when main-frame navigation leaves allowlist')
assert.ok(!JSON.stringify(stB5).includes('REDIRECTMARKER'), 'extension state/logs redact redirected URL query')
assert.ok(!JSON.stringify(server.state.audit).includes('REDIRECTMARKER'), 'host audit redacts redirected URL query')
const readAfter = await errOf(byName.edge_read.execute({ tabId: 11 }))
assert.ok(readAfter && /TAB_NOT_SHARED/.test(String(readAfter.message)), 'read rejected after lease revoked')
assert.ok(stB5.isolatedTabs.some((i) => i.tabId === 11 && i.opId === b5Err.opId))
await releaseIso(11, b5Err.opId)
scenario = {}; tab11.status = 'complete'; delete tab11.pendingUrl; tab11.url = 'https://www.cnki.net/kns'
addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
await freshSnapshot()
pass('B5 navigation redirect guard: Page.frameNavigated leaving allowlist immediately revokes sharing (stopLoading best-effort, lease 0, read rejected TAB_NOT_SHARED), redirect URL query redacted, outcome EXECUTION_UNKNOWN + isolation; subresource requests are not blocked by this check')

// B6: expired approval cannot be approved late
scenario = {}; calls.length = 0; stats().click = 0
const pB6 = fastByName.edge_click.execute({ tabId: 11, ref: 'e0' }).then((v) => ({ ok: true, v }), (e) => e)
assert.ok(await waitFor(async () => (await currentPending()) !== null))
const pendB6 = await currentPending()
await sleep(260)
const lateApprove = await sendBg({ type: 'write/approve', id: pendB6.id })
assert.equal(lateApprove.actionResult.ok, false)
const b6Err = await pB6; assert.equal(b6Err.ok, undefined); assert.equal(b6Err.code, 'APPROVAL_TIMEOUT'); assert.equal(b6Err.executionStatus, 'NOT_EXECUTED')
assert.equal(stats().click, 0); assert.equal(cdpCalls('/*dsh-write-click*/').length, 0)
assert.ok((await extAuditFor(pendB6.opId)).every((e) => e.executionStatus === 'NOT_EXECUTED'))
pass('B6 expired approval: approving an expired pending id is rejected (NO_PENDING), APPROVAL_TIMEOUT/NOT_EXECUTED, zero page action')

// ================= R47 new cases: C = redaction & observability =================
// C1: sensitive URL markers never leak
scenario = {}; calls.length = 0
const SENS_TAB_URL = 'https://user:sup3rsecret@www.cnki.net/kns?token=TOPSECRETTOKEN123&q=private#frag-SECRET'
const SENS_NAV_URL = 'https://www.cnki.net/next?author=SECRETAUTHOR&session=SECRETSESSION#SECRETFRAG'
const MARKERS = ['TOPSECRETTOKEN123', 'SECRETSESSION', 'SECRETFRAG', 'SECRETAUTHOR', 'sup3rsecret', 'ERRORMARKER999', 'REDIRECTMARKER']
const tabS = tabs.get(11); tabS.url = SENS_TAB_URL; tabS.docToken = 'doc-token-secret'
addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: SENS_TAB_URL }); assert.equal(addLease.actionResult.ok, true)
const pC1 = byName.edge_navigate.execute({ tabId: 11, url: SENS_NAV_URL })
assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && p.tool === 'edge_navigate') }))
const pendC1 = await currentPending()
assert.equal(pendC1.url, 'https://www.cnki.net/kns', 'pending url shows only origin+pathname')
assert.equal(pendC1.targetUrl, 'https://www.cnki.net/next', 'pending target shows only origin+pathname')
assert.equal(pendC1.origin, 'https://www.cnki.net')
for (const mk of MARKERS) assert.ok(!JSON.stringify(pendC1).includes(mk), 'pending item must not leak ' + mk)
let stC1 = await sendBg({ type: 'probe/getState' })
for (const mk of MARKERS) assert.ok(!JSON.stringify(stC1).includes(mk), 'extension state/logs must not leak ' + mk)
await sendBg({ type: 'write/approve', id: pendC1.id })
const outC1 = JSON.parse(await pC1)
assert.equal(outC1.ok, true); assert.equal(outC1.executionStatus, 'SUCCEEDED'); assert.equal(outC1.url, 'https://www.cnki.net/next', 'tool output url is display-safe')
await sleep(80)
stC1 = await sendBg({ type: 'probe/getState' })
for (const mk of MARKERS) {
  assert.ok(!JSON.stringify(stC1).includes(mk), 'extension state/logs leak ' + mk)
  assert.ok(!JSON.stringify(server.state.audit).includes(mk), 'host audit leak ' + mk)
}
assert.equal(stC1.leases[0].url, 'https://www.cnki.net/next', 'control-page lease view strips query/fragment/userinfo')
const errC1a = await errOf(byName.edge_navigate.execute({ tabId: 11, url: 'https://evil.example/x?token=ERRORMARKER999#frag' }))
assert.ok(errC1a && errC1a.code === 'HOST_NOT_ALLOWED'); assert.ok(!String(errC1a.message).includes('ERRORMARKER999'), 'error message redacts query')
await sleep(60)
const errC1b = await errOf(byName.edge_click.execute({ tabId: 11, ref: 'e0' }))
assert.equal(errC1b.code, 'STALE_SNAPSHOT')
scenario = { navigateRedirect: 'https://evil.example/land?token=REDIRECTMARKER#frag' }
const pC1r = byName.edge_navigate.execute({ tabId: 11, url: 'https://www.cnki.net/redirect-secret' })
await approveNext('edge_navigate')
const redirErr = await errOf(pC1r)
assert.equal(redirErr.code, 'FINAL_URL_NOT_ALLOWED'); assert.ok(!String(redirErr.message).includes('REDIRECTMARKER'))
await sleep(80)
stC1 = await sendBg({ type: 'probe/getState' })
for (const mk of MARKERS) { assert.ok(!JSON.stringify(stC1).includes(mk), 'after redirect error extension state leaks ' + mk); assert.ok(!JSON.stringify(server.state.audit).includes(mk), 'after redirect error host audit leaks ' + mk) }
const isoC1 = stC1.isolatedTabs.find((i) => i.tabId === 11); assert.ok(isoC1); await releaseIso(11, isoC1.opId)
scenario = {}; tabS.url = 'https://www.cnki.net/kns'; tabS.status = 'complete'; tabS.docToken = 'doc-token-' + (++docSeq); delete tabS.pendingUrl
addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
pass('C1 redaction: full approval URL stays internal; pending item, tool output URL, control-page lease view, host+extension audit, logs and error messages carry only origin+path/host (no query/fragment/userinfo markers), including error and redirect paths')

// C2: typed text never persisted/logged/audited
scenario = {}; calls.length = 0; stats().type = 0; stats().typed = null
await freshSnapshot()
const TEXT_SECRET = 'r47-marker-not-a-real-secret-你好'
const pC2 = byName.edge_type.execute({ tabId: 11, ref: 'e1', text: TEXT_SECRET })
assert.ok(await waitFor(async () => { const p = await currentPending(); return !!(p && p.tool === 'edge_type') }))
const pendC2 = await currentPending(); assert.ok(!JSON.stringify(pendC2).includes(TEXT_SECRET)); assert.ok(!String(pendC2.detail).includes(TEXT_SECRET))
await sendBg({ type: 'write/approve', id: pendC2.id })
const outC2 = JSON.parse(await pC2); assert.equal(outC2.ok, true); assert.equal(outC2.length, TEXT_SECRET.length); assert.ok(!JSON.stringify(outC2).includes(TEXT_SECRET))
assert.equal(stats().typed, TEXT_SECRET)
await sleep(80)
const stC2 = await sendBg({ type: 'probe/getState' })
for (const blob of [JSON.stringify(stC2), JSON.stringify(stC2.writeAudit), JSON.stringify(stC2.logs), JSON.stringify(stC2.recentOps), JSON.stringify(stC2.pendingApprovals), JSON.stringify(stC2.writeApprovals), JSON.stringify(server.state.audit), JSON.stringify(storage.bridgeWriteJournal || {})]) {
  assert.ok(!blob.includes(TEXT_SECRET), 'typed text must never be persisted/logged/audited')
}
const recC2 = stC2.recentOps.find((o) => o.opId === outC2.opId); assert.ok(recC2); assert.equal(recC2.executionStatus, 'SUCCEEDED'); assert.equal(recC2.stage, 'SUCCEEDED')
pass('C2 text redaction: typed text appears only in the in-flight page payload; never in pending item, tool output, host/extension audit, logs, ops/state or persisted journal (only length is recorded)')

// C3: audit field whitelist + bounded retention
const HOST_AUDIT_KEYS = ['at', 'time', 'opId', 'requestId', 'approvalId', 'tool', 'tabId', 'host', 'action', 'stage', 'allowed', 'denied', 'reason', 'reasonCode', 'executionStatus', 'transportStatus', 'outcome', 'retryAllowed', 'hostSessionId', 'extSessionId', 'cdpMethod', 'evidence']
const EXT_AUDIT_KEYS = ['time', 'opId', 'requestId', 'approvalId', 'tool', 'tabId', 'host', 'action', 'stage', 'allowed', 'denied', 'reason', 'reasonCode', 'executionStatus', 'outcome', 'transportStatus', 'retryAllowed', 'hostSessionId', 'extSessionId', 'cdpMethod', 'preliminary']
let stC3 = await sendBg({ type: 'probe/getState' })
for (const e of server.state.audit.filter((x) => x.tool)) for (const k of Object.keys(e)) assert.ok(HOST_AUDIT_KEYS.includes(k), 'unexpected host audit key: ' + k)
for (const e of stC3.writeAudit) for (const k of Object.keys(e)) assert.ok(EXT_AUDIT_KEYS.includes(k), 'unexpected extension audit key: ' + k)
for (const e of stC3.writeAudit) { assert.ok('opId' in e && 'approvalId' in e && 'stage' in e && 'reason' in e && 'reasonCode' in e && 'transportStatus' in e && 'outcome' in e && 'executionStatus' in e && 'time' in e); assert.ok(['NOT_EXECUTED', 'SUCCEEDED', 'EXECUTION_UNKNOWN'].includes(e.executionStatus)); assert.equal(e.retryAllowed, false) }
for (const e of server.state.audit.filter((x) => x.tool)) assert.equal(e.retryAllowed, false, 'host audit retryAllowed is always false')
const hostWriteAudits = server.state.audit.filter((e) => e.tool && e.tool !== 'edge_wait_for')
const sentWriteAudits = hostWriteAudits.filter((e) => e.stage !== 'VALIDATE')
assert.ok(sentWriteAudits.length >= 10)
assert.ok(sentWriteAudits.every((e) => typeof e.opId === 'string' && e.opId.length > 0 && typeof e.approvalId === 'string' && typeof e.stage === 'string' && typeof e.executionStatus === 'string' && typeof e.reason !== 'undefined'))
assert.ok(hostWriteAudits.every((e) => 'opId' in e && 'approvalId' in e && 'stage' in e && 'reason' in e && 'executionStatus' in e))
assert.ok(server.state.audit.length <= 500 && stC3.writeAudit.length <= 100 && stC3.recentOps.length <= 150)
assert.ok(!('url' in stC3.writeAudit[0]) && !('targetUrl' in stC3.writeAudit[0]) && !('selector' in stC3.writeAudit[0]))
pass('C3 audit whitelist & bounded retention: host/extension write audit records use only whitelisted keys (incl. reasonCode/transportStatus/outcome/retryAllowed=false/hostSessionId/extSessionId/evidence); all sent host write audits carry opId+approvalId+stage+reason+executionStatus; retention bounds hold')

// C4: isolation is sticky; WS calls cannot approve/release; control-page release needs confirm + matching opId
scenario = { actionResult: { ok: true, tag: 'a', role: 'a', name: 'Link', href: 'https://www.cnki.net/other', stage: 'DISPATCHED', actionTaken: true, preliminary: ['scroll'] } }; calls.length = 0
const pC4 = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
await approveNext('edge_click')
const c4Err = await errOf(pC4); assert.equal(c4Err.code, 'LEASE_CHANGED'); assert.equal(c4Err.executionStatus, 'EXECUTION_UNKNOWN')
let stC4 = await sendBg({ type: 'probe/getState' })
assert.ok(stC4.isolatedTabs.some((i) => i.tabId === 11 && i.opId === c4Err.opId))
const wsApprove = await errOf(server.request('write/approve', { id: 'anything', tabId: 11, opId: c4Err.opId, confirm: true }))
const wsRelease = await errOf(server.request('write/releaseIsolation', { tabId: 11, opId: c4Err.opId, confirm: true }))
assert.equal(wsApprove.code, 'E_METHOD'); assert.equal(wsRelease.code, 'E_METHOD')
assert.ok((await sendBg({ type: 'probe/getState' })).isolatedTabs.some((i) => i.tabId === 11 && i.opId === c4Err.opId), 'WS cannot release isolation')
const noConfirm = await sendBg({ type: 'write/releaseIsolation', tabId: 11, opId: c4Err.opId })
assert.equal(noConfirm.actionResult.ok, false); assert.equal(noConfirm.actionResult.error, 'CONFIRM_REQUIRED')
const wrongOp = await sendBg({ type: 'write/releaseIsolation', tabId: 11, opId: 'some-other-op', confirm: true })
assert.equal(wrongOp.actionResult.ok, false); assert.equal(wrongOp.actionResult.error, 'NO_ISOLATION')
await releaseIso(11, c4Err.opId)
assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0)
scenario = {}
pass('C4 isolation is sticky: WS calls cannot approve or release isolation (E_METHOD); control-page release requires confirm:true and the exact persistent opId (unknown/mismatched opId -> NO_ISOLATION); only then is the tab writable again')

// C5: review/state observability + control-page UI renders per-op results and human release
const rs = await sendBg({ type: 'review/state' })
assert.ok(Array.isArray(rs.recentOps) && rs.recentOps.length > 0 && rs.recentOps.every((o) => typeof o.opId === 'string' && o.opId && 'executionStatus' in o && 'stage' in o))
assert.ok(rs.last && typeof rs.last.opId === 'string' && 'executionStatus' in rs.last && 'stage' in rs.last)
assert.ok(Array.isArray(rs.isolatedTabs))
const htmlC = readFileSync(path.join(ext, 'sidepanel.html'), 'utf8'); const jsC = readFileSync(path.join(ext, 'sidepanel.js'), 'utf8')
assert.ok(htmlC.includes('id="writeResults"') && htmlC.includes('解除隔离') && htmlC.includes('批准只表示授权'))
assert.ok(jsC.includes('write/releaseIsolation') && jsC.includes('renderResults') && jsC.includes('已授权（不代表已执行）') && jsC.includes('人工核对页面内容后解除隔离'))
pass('C5 observability/UI: review/state exposes opId-keyed recentOps + isolation; control page renders per-op final status and a two-step human release button; approval label states authorization != execution success')


// ================= R48a offline preflight: P0-1 late receipts / unknown, P0-2 lifecycle, P0-3 isolated world, P0-4 limits =================
await freshSnapshot()

// R48-02: host timeout AFTER extension terminal SUCCEEDED -> explicit success outcome, never a retryable HOST_TIMEOUT
{
  let lossyTimeoutMs = 300
  const lossyServer = {
    request(method, params, opts) {
      if (method === 'page.click' || method === 'page.type') {
        // The request really reaches the extension and completes; the host loses the response and times out.
        const real = server.request(method, params, { ...(opts || {}), timeoutMs: 10000 })
        real.then(() => {}, () => {})
        const e = new Error('extension did not answer ' + method); e.code = 'TIMEOUT'; e.sent = true; e.unknownOutcome = true; e.hostTimeout = true; e.reason = 'HOST_TIMEOUT'
        return new Promise((_, reject) => setTimeout(() => reject(e), lossyTimeoutMs))
      }
      return server.request(method, params, opts)
    },
    audit(entry) { server.audit(entry) },
  }
  const lossyByName = Object.fromEntries(buildToolSpecs(lossyServer, cfg, Promise.resolve()).map((s) => [s.name, s]))
  scenario = {}; calls.length = 0; const auditStart = server.state.audit.length
  const pLate = lossyByName.edge_click.execute({ tabId: 11, selector: '#late-ok' })
  await approveNext('edge_click')
  const out = await pLate
  const parsed = JSON.parse(out)
  assert.equal(parsed.ok, true); assert.equal(parsed.outcome, 'EXECUTION_SUCCEEDED_AFTER_HOST_TIMEOUT'); assert.equal(parsed.transportStatus, 'HOST_TIMEOUT'); assert.equal(parsed.executionStatus, 'SUCCEEDED'); assert.equal(parsed.reasonCode, null); assert.equal(parsed.retryAllowed, false); assert.equal(parsed.stage, 'SUCCEEDED')
  assert.ok(/^wop-/.test(parsed.opId)); assert.ok(/^w[0-9]+-/.test(parsed.approvalId)); assert.ok(/^hs-/.test(parsed.hostSessionId)); assert.ok(/^ext-/.test(parsed.extSessionId))
  assert.equal(parsed.evidence.source, 'extension_receipt'); assert.equal(parsed.evidence.receipt, 'TERMINAL_SUCCEEDED'); assert.ok(String(parsed.note).includes('do not retry'))
  assert.equal(stats().click, 1, 'exactly one page action for the late-confirmed op')
  const ha = server.state.audit.slice(auditStart).filter((e) => e.tool === 'edge_click').slice(-1)[0]
  assert.equal(ha.allowed, true); assert.equal(ha.executionStatus, 'SUCCEEDED'); assert.equal(ha.transportStatus, 'HOST_TIMEOUT'); assert.equal(ha.outcome, 'EXECUTION_SUCCEEDED_AFTER_HOST_TIMEOUT'); assert.equal(ha.reasonCode, null); assert.equal(ha.retryAllowed, false); assert.equal(ha.opId, parsed.opId); assert.equal(ha.approvalId, parsed.approvalId); assert.equal(ha.hostSessionId, parsed.hostSessionId)
  const extA = (await extAuditFor(parsed.opId)).slice(-1)[0]
  assert.equal(extA.allowed, true); assert.equal(extA.executionStatus, 'SUCCEEDED'); assert.equal(extA.transportStatus, 'OK'); assert.equal(extA.outcome, 'EXECUTION_SUCCEEDED'); assert.equal(extA.opId, parsed.opId); assert.equal(extA.approvalId, parsed.approvalId); assert.equal(extA.retryAllowed, false)
  const st = await sendBg({ type: 'probe/getState' })
  const ro = st.recentOps.find((o) => o.opId === parsed.opId); assert.ok(ro); assert.equal(ro.executionStatus, 'SUCCEEDED'); assert.equal(ro.outcome, 'EXECUTION_SUCCEEDED'); assert.equal(ro.retryAllowed, false); assert.equal(ro.opId, parsed.opId)
  const rs = await sendBg({ type: 'review/state' }); assert.ok(rs.recentOps.some((o) => o.opId === parsed.opId && o.executionStatus === 'SUCCEEDED' && o.retryAllowed === false))
  // the late receipt does not authorize a second execution: duplicate opId is rejected, page action count stays 1
  const dup = await errOf(server.request('page.click', { tabId: 11, selector: '#late-ok', opId: parsed.opId, approvalTimeoutMs: 1000, sessionId: parsed.hostSessionId }))
  assert.equal(dup.code, 'DUPLICATE_OPERATION'); assert.equal(dup.executionStatus, 'NOT_EXECUTED'); assert.equal(stats().click, 1, 'late success + duplicate never re-executes')
  globalThis.__r48LateOk = parsed
  pass('R48-02 P0-1 late success after host timeout: tool returns ok outcome=EXECUTION_SUCCEEDED_AFTER_HOST_TIMEOUT (transportStatus=HOST_TIMEOUT, executionStatus=SUCCEEDED, reasonCode=null, retryAllowed=false, evidence TERMINAL_SUCCEEDED) instead of throwing HOST_TIMEOUT; host/extension audit + recentOps agree on opId; exactly one page action; duplicate opId rejected, never re-executed')
}

// R48-03: host timeout while the extension later/independently rejects (late denial) -> NOT_EXECUTED with the real reason preserved
{
  let lossyTimeoutMs = 260
  const lossyServer = {
    request(method, params, opts) {
      if (method === 'page.click') {
        const real = server.request(method, params, { ...(opts || {}), timeoutMs: 10000 })
        real.then(() => {}, () => {})
        const e = new Error('extension did not answer ' + method); e.code = 'TIMEOUT'; e.sent = true; e.unknownOutcome = true; e.hostTimeout = true; e.reason = 'HOST_TIMEOUT'
        return new Promise((_, reject) => setTimeout(() => reject(e), lossyTimeoutMs))
      }
      return server.request(method, params, opts)
    },
    audit(entry) { server.audit(entry) },
  }
  const lossyByName = Object.fromEntries(buildToolSpecs(lossyServer, cfg, Promise.resolve()).map((s) => [s.name, s]))
  scenario = {}; calls.length = 0; const auditStart = server.state.audit.length
  const p = lossyByName.edge_click.execute({ tabId: 11, selector: '#late-deny' })
  assert.ok(await waitFor(async () => (await currentPending()) !== null), 'pending for late denial')
  const pend = await currentPending()
  const denied = await sendBg({ type: 'write/deny', id: pend.id }); assert.equal(denied.actionResult.ok, true)
  const e = await errOf(p)
  assert.ok(e); assert.equal(e.code, 'USER_DENIED'); assert.equal(e.reasonCode, 'USER_DENIED'); assert.equal(e.transportStatus, 'HOST_TIMEOUT'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.outcome, 'NOT_EXECUTED'); assert.equal(e.retryAllowed, false); assert.equal(e.evidence.receipt, 'TERMINAL_NOT_EXECUTED')
  assert.equal(stats().click, 0, 'denied op never touched the page')
  const ha = server.state.audit.slice(auditStart).filter((e2) => e2.tool === 'edge_click').slice(-1)[0]
  assert.equal(ha.allowed, false); assert.equal(ha.denied, 'USER_DENIED'); assert.equal(ha.reasonCode, 'USER_DENIED'); assert.equal(ha.transportStatus, 'HOST_TIMEOUT'); assert.equal(ha.executionStatus, 'NOT_EXECUTED'); assert.equal(ha.outcome, 'NOT_EXECUTED'); assert.equal(ha.retryAllowed, false)
  const extA = (await extAuditFor(ha.opId)).slice(-1)[0]; assert.equal(extA.reasonCode, 'USER_DENIED'); assert.equal(extA.executionStatus, 'NOT_EXECUTED'); assert.equal(extA.allowed, false)
  assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0, 'proven NOT_EXECUTED does not isolate')
  pass('R48-03 P0-1 late rejection during host timeout: user deny resolves first; host receipt-bound classification returns USER_DENIED with transportStatus=HOST_TIMEOUT, executionStatus=NOT_EXECUTED, outcome=NOT_EXECUTED, retryAllowed=false, zero page action, no isolation; host+extension audit agree on opId')
}

// R48-04: lost receipt -> EXECUTION_UNKNOWN + retryAllowed=false + host quarantine blocks next write; two ends stay conservative
{
  let lostOpId = '', lostHostSession = ''
  let dropClickTimeouts = 1
  const dropServer = {
    request(method, params, opts) {
      if (method === 'page.click' && dropClickTimeouts > 0) {
        dropClickTimeouts -= 1
        const real = server.request(method, params, { ...(opts || {}), timeoutMs: 10000 })
        real.then(() => {}, () => {})
        const e = new Error('extension did not answer ' + method); e.code = 'TIMEOUT'; e.sent = true; e.unknownOutcome = true; e.hostTimeout = true; e.reason = 'HOST_TIMEOUT'
        return new Promise((_, reject) => setTimeout(() => reject(e), 180))
      }
      if (method === 'page.writeAbort') {
        // receipt query itself is lost
        const e = new Error('receipt lost'); e.code = 'TIMEOUT'; e.sent = true; e.unknownOutcome = true; e.hostTimeout = true
        return Promise.reject(e)
      }
      return server.request(method, params, opts)
    },
    audit(entry) { server.audit(entry) },
  }
  const dropByName = Object.fromEntries(buildToolSpecs(dropServer, cfg, Promise.resolve()).map((s) => [s.name, s]))
  scenario = {}; calls.length = 0; const auditStart = server.state.audit.length
  const p = dropByName.edge_click.execute({ tabId: 11, selector: '#lost-receipt' })
  const e = await errOf(p)
  assert.ok(e); assert.equal(e.code, 'HOST_TIMEOUT'); assert.equal(e.transportStatus, 'HOST_TIMEOUT'); assert.equal(e.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(e.outcome, 'EXECUTION_UNKNOWN'); assert.equal(e.retryAllowed, false); assert.equal(e.evidence.source, 'no_receipt'); assert.equal(e.evidence.receipt, 'NO_RECEIPT')
  lostOpId = e.opId; lostHostSession = e.hostSessionId
  assert.equal(stats().click, 0)
  const ha = server.state.audit.slice(auditStart).filter((e2) => e2.tool === 'edge_click').slice(-1)[0]
  assert.equal(ha.allowed, false); assert.equal(ha.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(ha.outcome, 'EXECUTION_UNKNOWN'); assert.equal(ha.transportStatus, 'HOST_TIMEOUT'); assert.equal(ha.retryAllowed, false); assert.equal(ha.opId, lostOpId)
  // host quarantine: the same host tool session cannot write again without a human release
  calls.length = 0
  const blocked = await errOf(dropByName.edge_click.execute({ tabId: 11, selector: '#after-lost' }))
  assert.equal(blocked.code, 'HOST_QUARANTINED'); assert.equal(blocked.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(blocked.outcome, 'EXECUTION_UNKNOWN'); assert.equal(blocked.transportStatus, 'NOT_SENT'); assert.equal(blocked.retryAllowed, false); assert.deepEqual(blocked.evidence.blockingOpIds, [lostOpId])
  assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand').length, 0, 'host quarantine blocks before any CDP')
  assert.equal(stats().click, 0)
  // cleanup: deliver the cancel that was "lost" directly to the extension; extension proves NOT_EXECUTED + committed=false
  const rcpt = await server.request('page.writeAbort', { opId: lostOpId, reason: 'HOST_TIMEOUT', sessionId: lostHostSession })
  assert.equal(rcpt.receipt, 'NOT_DISPATCHED'); assert.equal(rcpt.executionStatus, 'NOT_EXECUTED'); assert.equal(rcpt.terminal, true); assert.equal(rcpt.aborted, true)
  const extA = (await extAuditFor(lostOpId)).slice(-1)[0]; assert.equal(extA.executionStatus, 'NOT_EXECUTED'); assert.equal(extA.reasonCode, 'HOST_TIMEOUT'); assert.equal(extA.allowed, false)
  // R48c fix: the host keeps its original UNKNOWN audit entry unchanged, but the next write consults the extension and clears the
  // over-conservative quarantine only because the extension now reports authoritative terminal NOT_EXECUTED with committed=false (never dispatched).
  const clearedBefore = server.state.audit.filter((x) => x.action === 'host_quarantine_cleared' && x.opId === lostOpId).length
  const pAfterClear = dropByName.edge_click.execute({ tabId: 11, selector: '#after-clear' })
  assert.ok(await waitFor(async () => (await currentPending()) !== null), 'quarantine cleared on terminal NOT_EXECUTED+committed=false evidence; write reaches pending')
  const pendingClear = await currentPending()
  assert.equal(server.state.audit.filter((x) => x.action === 'host_quarantine_cleared' && x.opId === lostOpId).length, clearedBefore + 1, 'host_quarantine_cleared audit event appended')
  const clearedEvt = server.state.audit.filter((x) => x.action === 'host_quarantine_cleared' && x.opId === lostOpId).slice(-1)[0]
  assert.equal(clearedEvt.executionStatus, 'NOT_EXECUTED'); assert.equal(clearedEvt.committed, false); assert.equal(clearedEvt.source, 'extension_terminal_state')
  assert.equal(server.state.audit.filter((x) => x.tool === 'edge_click' && x.opId === lostOpId).slice(-1)[0].executionStatus, 'EXECUTION_UNKNOWN', 'original host UNKNOWN audit entry is not rewritten')
  const deniedAfter = await sendBg({ type: 'write/deny', id: pendingClear.id }); assert.equal(deniedAfter.actionResult.ok, true)
  const afterClearErr = await errOf(pAfterClear); assert.equal(afterClearErr.code, 'USER_DENIED'); assert.equal(afterClearErr.executionStatus, 'NOT_EXECUTED')
  assert.equal(stats().click, 0, 'no page action for the lost op or the denied follow-up')
  pass('R48-04 P0-1 lost receipt: host classifies EXECUTION_UNKNOWN + retryAllowed=false (evidence no_receipt/NO_RECEIPT) and quarantines its session; subsequent write blocked HOST_QUARANTINED with zero CDP; after the extension later proves terminal NOT_EXECUTED with committed=false (never dispatched), the next write clears the over-conservative quarantine (host_quarantine_cleared audit, original UNKNOWN entry unchanged) and reaches pending, zero page action')
}

// R48-05: session-bound receipts; late/foreign receipts cannot read or overwrite another session/op
{
  const okOp = globalThis.__r48LateOk
  const before = (await extAuditFor(okOp.opId)).length
  const foreign = await server.request('page.writeAbort', { opId: okOp.opId, reason: 'HOST_TIMEOUT', sessionId: 'hs-foreign-session' })
  assert.equal(foreign.ok, false); assert.equal(foreign.receipt, 'SESSION_MISMATCH'); assert.equal(foreign.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(foreign.terminal, true)
  const still = await server.request('page.writeAbort', { opId: okOp.opId, reason: 'HOST_TIMEOUT', sessionId: okOp.hostSessionId })
  assert.equal(still.ok, true); assert.equal(still.receipt, 'DISPATCHED'); assert.equal(still.alreadyFinished, true); assert.equal(still.terminal, true); assert.equal(still.executionStatus, 'SUCCEEDED'); assert.equal(still.outcome, 'EXECUTION_SUCCEEDED'); assert.equal(still.approvalId, okOp.approvalId); assert.equal(still.retryAllowed, false)
  assert.equal((await extAuditFor(okOp.opId)).length, before, 'foreign/late receipts append no audit and never overwrite the terminal record')
  const st = await sendBg({ type: 'probe/getState' }); const rec = st.recentOps.find((o) => o.opId === okOp.opId)
  assert.equal(rec.executionStatus, 'SUCCEEDED'); assert.equal(rec.hostSessionId, okOp.hostSessionId); assert.equal(rec.approvalId, okOp.approvalId)
  // a new host session reusing the opId is rejected, never overwrites the old record
  const clicksBefore = stats().click
  const reuse = await errOf(server.request('page.click', { tabId: 11, selector: '#foreign-reuse', opId: okOp.opId, approvalTimeoutMs: 1000, sessionId: 'hs-new-session' }))
  assert.equal(reuse.code, 'DUPLICATE_OPERATION'); assert.equal(reuse.executionStatus, 'NOT_EXECUTED'); assert.equal(reuse.retryAllowed, false)
  assert.equal(stats().click, clicksBefore, 'foreign duplicate never re-executes')
  const st2 = await sendBg({ type: 'probe/getState' }); assert.equal(st2.recentOps.find((o) => o.opId === okOp.opId).executionStatus, 'SUCCEEDED')
  pass('R48-05 P0-1 receipt/session binding: receipt for another host session returns SESSION_MISMATCH without mutating the op; the original session gets the terminal SUCCEEDED receipt; late/foreign/duplicate requests append no audit, never overwrite the record or re-execute')
}

// R48-06: durable DISPATCH_INTENT barrier — journal failure means NO dispatch; journal write ordering precedes callFunctionOn
{
  scenario = { failJournalWrites: true }; calls.length = 0
  const pNoIntent = byName.edge_click.execute({ tabId: 11, selector: '#no-intent' })
  await approveNext('edge_click')
  const e = await errOf(pNoIntent)
  assert.ok(e); assert.equal(e.code, 'JOURNAL_PERSIST_FAILED'); assert.equal(e.reasonCode, 'JOURNAL_PERSIST_FAILED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.outcome, 'NOT_EXECUTED'); assert.equal(e.stage, 'PRECHECK'); assert.equal(e.retryAllowed, false)
  assert.equal(stats().click, 0, 'no page action when DISPATCH_INTENT persistence failed'); assert.equal(actionCalls('/*dsh-write-click*/').length, 0, 'Runtime.callFunctionOn never sent')
  assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.callFunctionOn').length, 0)
  assert.equal((await currentPending()), null); assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0)
  const ha = lastAudit('edge_click'); assert.equal(ha.allowed, false); assert.equal(ha.denied, 'JOURNAL_PERSIST_FAILED'); assert.equal(ha.reasonCode, 'JOURNAL_PERSIST_FAILED'); assert.equal(ha.executionStatus, 'NOT_EXECUTED'); assert.equal(ha.retryAllowed, false); assert.equal(ha.transportStatus, 'OK')
  const extA = (await extAuditFor(ha.opId)).slice(-1)[0]; assert.equal(extA.reasonCode, 'JOURNAL_PERSIST_FAILED'); assert.equal(extA.executionStatus, 'NOT_EXECUTED'); assert.equal(extA.stage, 'PRECHECK'); assert.equal(extA.allowed, false)
  // storage recovers: next write persists DISPATCH_INTENT (awaited) BEFORE the bound callFunctionOn is sent
  scenario = {}; calls.length = 0
  const p = byName.edge_click.execute({ tabId: 11, selector: '#with-intent' })
  const pend = await approveNext('edge_click')
  const out = JSON.parse(await p); assert.equal(out.ok, true); assert.equal(out.outcome, 'EXECUTION_SUCCEEDED'); assert.equal(out.transportStatus, 'OK'); assert.equal(out.executionStatus, 'SUCCEEDED'); assert.equal(out.retryAllowed, false)
  assert.equal(stats().click, 1)
  const cfIdx = calls.findIndex((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.callFunctionOn' && String(c.params.functionDeclaration).includes('/*dsh-write-click*/'))
  const intentIdx = calls.findIndex((c, i) => i < cfIdx && c.op === 'storage.set.journal' && Array.isArray(c.ops) && c.ops.some((o) => o.opId === pend.opId && o.committed === true && (o.stage === 'DISPATCH_INTENT' || o.stage === 'DISPATCHED')))
  assert.ok(cfIdx > 0, 'bound callFunctionOn was sent'); assert.ok(intentIdx >= 0 && intentIdx < cfIdx, 'durable DISPATCH_INTENT journal write completed before the mutating command was dispatched')
  pass('R48-06 P0-2 durable DISPATCH_INTENT: when the awaited journal write fails the command is NOT dispatched (JOURNAL_PERSIST_FAILED/NOT_EXECUTED, zero callFunctionOn, zero page action, not isolated); once storage works the journal snapshot with committed=true/DISPATCH_INTENT is recorded before Runtime.callFunctionOn is sent')
}

// R48-07: RECOVERING gate after worker restart — new writes refused until persisted state is recovered; reads/status stay available
{
  const stBefore = await sendBg({ type: 'probe/getState' })
  const oldSession = stBefore.sessionId
  await sendBg({ type: 'probe/disconnect' })
  scenario = { journalGetDelayMs: 500 }
  storage.probePort = port
  await import(pathToFileURL(path.join(ext, 'background.js')).href + '?recovering=' + Date.now())
  // the new worker connects while its journal recovery is still pending (delayed storage read)
  assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true }, 1500), 'new worker connected while still recovering')
  const stRec = await sendBg({ type: 'probe/getState' })
  assert.equal(stRec.lifecycle, 'RECOVERING', 'new worker starts in RECOVERING while the journal is still loading'); assert.notEqual(stRec.sessionId, oldSession, 'new extension session id')
  assert.deepEqual(stRec.capabilities, { type: true, click: false, navigate: false, select: false }, 'capabilities reset to default-deny after restart')
  calls.length = 0
  const recErr = await errOf(server.request('page.click', { tabId: 11, selector: '#recovering', approvalTimeoutMs: 1000 }))
  assert.equal(recErr.code, 'LIFECYCLE_RECOVERING'); assert.equal(recErr.executionStatus, 'NOT_EXECUTED'); assert.equal(recErr.reasonCode, 'LIFECYCLE_RECOVERING'); assert.equal(recErr.retryAllowed, false)
  assert.equal((await currentPending()), null, 'no pending approval while recovering'); assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand').length, 0, 'no CDP while recovering')
  assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.lifecycle === 'READY' && s.connected === true }, 4000), 'recovered to READY')
  scenario = {}
  const en = await sendBg({ type: 'write/testCapabilities', confirm: true, capabilities: { click: true, navigate: true, select: true }, note: 'isolated-fixture-selftest-after-recovering' }); assert.equal(en.actionResult.ok, true)
  addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
  await freshSnapshot()
  pass('R48-07 P0-2 lifecycle gate: restarted worker reports lifecycle=RECOVERING with a new sessionId and default-deny capabilities; new writes are refused LIFECYCLE_RECOVERING/NOT_EXECUTED with zero pending/CDP while status stays readable; after journal recovery lifecycle=READY and writes resume only after fixture opt-in + fresh lease/snapshot')
}

// R48-08: persistent isolation identity (leaseId/targetId/fingerprint), never tabId alone; unmatched isolation locks bridge writes
{
  scenario = { actionResult: { ok: true, tag: 'a', role: 'a', name: 'Link', href: 'https://www.cnki.net/other', stage: 'DISPATCHED', actionTaken: true, preliminary: ['scroll'] } }; calls.length = 0
  const p = byName.edge_click.execute({ tabId: 11, ref: 'e0' })
  await approveNext('edge_click')
  const e = await errOf(p); assert.equal(e.code, 'LEASE_CHANGED'); assert.equal(e.executionStatus, 'EXECUTION_UNKNOWN'); const isoOp = e.opId
  scenario = {}
  const st = await sendBg({ type: 'probe/getState' }); const iso = st.isolatedTabs.find((i) => i.opId === isoOp)
  assert.ok(iso); assert.ok(/^L-/.test(iso.leaseId) && /^T-/.test(iso.targetId) && iso.fingerprint === 'https://www.cnki.net/kns', 'isolation persisted with leaseId/targetId/fingerprint')
  // 1) same lease/target: extension refuses TAB_ISOLATED
  const same = await errOf(server.request('page.click', { tabId: 11, selector: '#iso-same', approvalTimeoutMs: 1000 }))
  assert.equal(same.code, 'TAB_ISOLATED'); assert.equal(same.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(same.retryAllowed, false)
  // 2) re-sharing the same tab gives a NEW leaseId/targetId: fingerprint match still refuses (tabId/lease reuse cannot bypass)
  await sendBg({ type: 'lease/remove', tabId: 11 })
  addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
  const st2 = await sendBg({ type: 'probe/getState' }); const lease2 = st2.leases[0]
  assert.ok(/^L-/.test(lease2.leaseId || '') && lease2.leaseId !== iso.leaseId, 'new lease identity on re-share')
  const reused = await errOf(server.request('page.click', { tabId: 11, selector: '#iso-reused', approvalTimeoutMs: 1000 }))
  assert.equal(reused.code, 'TAB_ISOLATED'); assert.equal(reused.executionStatus, 'EXECUTION_UNKNOWN')
  // 3) a new tab id on the same page fingerprint cannot bypass either
  const tab13 = freshTab(13, 'https://www.cnki.net/kns'); tabs.set(13, tab13)
  let r13 = await sendBg({ type: 'lease/add', tabId: 13, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(r13.actionResult.ok, true)
  const other13 = await errOf(server.request('page.click', { tabId: 13, selector: '#iso-newtab', approvalTimeoutMs: 1000 }))
  assert.equal(other13.code, 'TAB_ISOLATED'); assert.equal(other13.executionStatus, 'EXECUTION_UNKNOWN')
  // 4) when the isolated target is no longer matched by any live lease, the WHOLE bridge write path is locked (no bypass via another page/tab)
  await sendBg({ type: 'lease/remove', tabId: 11 }); await sendBg({ type: 'lease/remove', tabId: 13 })
  const tab12 = freshTab(12, 'https://www.cnki.net/other-page'); tabs.set(12, tab12)
  const r12 = await sendBg({ type: 'lease/add', tabId: 12, expectedUrl: 'https://www.cnki.net/other-page' }); assert.equal(r12.actionResult.ok, true)
  calls.length = 0
  const locked = await errOf(server.request('page.click', { tabId: 12, selector: '#iso-othertab', approvalTimeoutMs: 1000 }))
  assert.equal(locked.code, 'BRIDGE_LOCKED_ISOLATION'); assert.equal(locked.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(locked.retryAllowed, false)
  assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand').length, 0, 'bridge lock refuses before any CDP'); assert.equal((await currentPending()), null)
  // host tools are blocked too (quarantine or extension lock)
  const hostLocked = await errOf(byName.edge_click.execute({ tabId: 12, selector: '#iso-othertab' }))
  assert.ok(['HOST_QUARANTINED', 'BRIDGE_LOCKED_ISOLATION'].includes(hostLocked.code)); assert.equal(hostLocked.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(hostLocked.retryAllowed, false)
  // 5) human release by exact opId (control page) unlocks; then a fresh write succeeds once
  await releaseIso(null, isoOp)
  await sendBg({ type: 'lease/remove', tabId: 12 })
  addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
  await freshSnapshot()
  const afterP = server.request('page.click', { tabId: 11, selector: '#iso-after-release', approvalTimeoutMs: 5000 }).then((v) => ({ ok: true, v }), (e) => e)
  assert.ok(await waitFor(async () => (await currentPending()) !== null), 'write accepted again after explicit release')
  const st3 = await sendBg({ type: 'probe/getState' }); assert.equal(st3.pendingApprovals.length, 1); assert.equal(st3.isolatedTabs.length, 0)
  const deniedAfter = await sendBg({ type: 'write/deny', id: st3.pendingApprovals[0].id }); assert.equal(deniedAfter.actionResult.ok, true)
  const after = await afterP; assert.equal(after.ok, undefined); assert.equal(after.code, 'USER_DENIED'); assert.equal(after.executionStatus, 'NOT_EXECUTED')
  pass('R48-08 P0-2 persistent isolation identity: isolation bound to leaseId/targetId/page fingerprint (not tabId); same lease -> TAB_ISOLATED; re-shared tab (new lease) and new tabId on the same page still TAB_ISOLATED; unmatched isolation locks the whole bridge (BRIDGE_LOCKED_ISOLATION, zero CDP, host also blocked) until human release by exact opId')
}

// R48-09: P0-3 isolated execution world unavailable -> fail closed, no main-world fallback
{
  scenario = { isolatedWorldUnsupported: true }; calls.length = 0
  const e = await errOf(byName.edge_type.execute({ tabId: 11, selector: '#q', text: 'x' }))
  assert.ok(e); assert.equal(e.code, 'ISOLATED_WORLD_UNAVAILABLE'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.outcome, 'NOT_EXECUTED'); assert.equal(e.retryAllowed, false)
  assert.equal((await currentPending()), null); assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.callFunctionOn').length, 0, 'no bound action attempted')
  assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.evaluate' && /dsh-write/.test(String(c.params.expression))).length, 0, 'no main-world write evaluate attempted')
  assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0)
  const ha = lastAudit('edge_type'); assert.equal(ha.denied, 'ISOLATED_WORLD_UNAVAILABLE'); assert.equal(ha.executionStatus, 'NOT_EXECUTED'); assert.equal(ha.retryAllowed, false)
  const snapErr = await errOf(byName.edge_snapshot.execute({ tabId: 11 }))
  assert.ok(snapErr && snapErr.code === 'ISOLATED_WORLD_UNAVAILABLE', 'snapshot also fails closed without the isolated world: ' + (snapErr && (snapErr.code + ' / ' + snapErr.message)))
  scenario = {}; await freshSnapshot()
  pass('R48-09 P0-3 isolated world mandatory: when Page.createIsolatedWorld/Page.getFrameTree is unavailable, snapshot and type fail closed ISOLATED_WORLD_UNAVAILABLE/NOT_EXECUTED with no pending, no Runtime.callFunctionOn and no main-world write evaluate (no fallback to page globals)')
}

// R48-10: P0-3 context/handle invalidation and CDP exceptions; consistent status across response/audit/UI/logs
{
  await freshSnapshot()
  // a) context destroyed between approval and dispatch -> proven NOT_EXECUTED, re-approval required, not isolated
  scenario = { callFunctionThrowsContext: true }; calls.length = 0; const aStart = server.state.audit.length
  const p1 = byName.edge_type.execute({ tabId: 11, selector: '#q', text: 'hello' })
  await approveNext('edge_type')
  const e1 = await errOf(p1); assert.ok(e1); assert.equal(e1.code, 'DOCUMENT_CHANGED'); assert.equal(e1.executionStatus, 'NOT_EXECUTED'); assert.equal(e1.outcome, 'NOT_EXECUTED'); assert.equal(e1.stage, 'DISPATCHED'); assert.equal(e1.retryAllowed, false)
  assert.equal(stats().type, 0, 'destroyed context: zero value change')
  assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0, 'context invalidation is proven NOT_EXECUTED, not isolated')
  const ha1 = server.state.audit.slice(aStart).filter((x) => x.tool === 'edge_type').slice(-1)[0]; assert.equal(ha1.opId, e1.opId); assert.equal(ha1.executionStatus, 'NOT_EXECUTED'); assert.equal(ha1.reasonCode, 'DOCUMENT_CHANGED')
  const ea1 = (await extAuditFor(e1.opId)).slice(-1)[0]; assert.equal(ea1.executionStatus, 'NOT_EXECUTED'); assert.equal(ea1.reasonCode, 'DOCUMENT_CHANGED'); assert.equal(ea1.allowed, false)
  // b) node replaced/detached before dispatch -> page-side TARGET_CHANGED refusal, zero action
  scenario = { detachHandle: true }; calls.length = 0
  const p2 = byName.edge_click.execute({ tabId: 11, selector: '#btn' })
  await approveNext('edge_click')
  const e2 = await errOf(p2); assert.equal(e2.code, 'TARGET_CHANGED'); assert.equal(e2.executionStatus, 'NOT_EXECUTED'); assert.equal(e2.stage, 'DISPATCHED'); assert.equal(stats().click, 0, 'replaced node: zero click'); assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0)
  const ea2 = (await extAuditFor(e2.opId)).slice(-1)[0]; assert.equal(ea2.reasonCode, 'TARGET_CHANGED'); assert.equal(ea2.executionStatus, 'NOT_EXECUTED'); assert.deepEqual(ea2.preliminary, ['scroll'])
  // c) CDP exceptionDetails with unknown effect -> EXECUTION_UNKNOWN + isolation; same status in tool error, audits, recentOps and write.audit logs
  scenario = { callFunctionException: true }; calls.length = 0; const cStart = server.state.audit.length
  const p3 = byName.edge_click.execute({ tabId: 11, selector: '#btn' })
  await approveNext('edge_click')
  const e3 = await errOf(p3); assert.ok(e3); assert.equal(e3.code, 'CLICK_FAILED'); assert.equal(e3.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(e3.outcome, 'EXECUTION_UNKNOWN'); assert.equal(e3.transportStatus, 'OK'); assert.equal(e3.stage, 'DISPATCHED'); assert.equal(e3.retryAllowed, false)
  const st3 = await sendBg({ type: 'probe/getState' })
  assert.ok(st3.isolatedTabs.some((i) => i.opId === e3.opId && i.executionStatus === 'EXECUTION_UNKNOWN'))
  const ha3 = server.state.audit.slice(cStart).filter((x) => x.tool === 'edge_click').slice(-1)[0]; assert.equal(ha3.opId, e3.opId); assert.equal(ha3.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(ha3.outcome, 'EXECUTION_UNKNOWN'); assert.equal(ha3.retryAllowed, false)
  const ea3 = (await extAuditFor(e3.opId)).slice(-1)[0]; assert.equal(ea3.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(ea3.outcome, 'EXECUTION_UNKNOWN'); assert.equal(ea3.allowed, false); assert.equal(ea3.retryAllowed, false)
  const ro3 = st3.recentOps.find((o) => o.opId === e3.opId); assert.equal(ro3.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(ro3.outcome, 'EXECUTION_UNKNOWN'); assert.equal(ro3.retryAllowed, false)
  const logAudit = st3.logs.filter((l) => l.kind === 'write.audit' && String(l.detail).includes(e3.opId))
  assert.ok(logAudit.length >= 1, 'write.audit log line exists for the opId'); assert.ok(logAudit.every((l) => String(l.detail).includes('"executionStatus":"EXECUTION_UNKNOWN"') && String(l.detail).includes('"retryAllowed":false')), 'write.audit log line agrees on executionStatus/retryAllowed')
  const rs3 = await sendBg({ type: 'review/state' }); assert.ok(rs3.recentOps.some((o) => o.opId === e3.opId && o.executionStatus === 'EXECUTION_UNKNOWN')); assert.ok(rs3.isolatedTabs.some((i) => i.opId === e3.opId))
  await releaseIso(11, e3.opId)
  scenario = {}; await freshSnapshot()
  pass('R48-10 P0-3 context/handle invalidation: destroyed context -> DOCUMENT_CHANGED/NOT_EXECUTED (zero value change, no isolation, re-approval needed); detached/replaced node -> page TARGET_CHANGED refusal with preliminary scroll recorded and zero click; unknown CDP exception -> EXECUTION_UNKNOWN + isolation; tool error, host/extension audit, recentOps, review/state and write.audit log agree on the same opId/executionStatus/outcome/retryAllowed=false')
}

// R48-11: type stays default-enabled for an ordinary search field through the isolated world + bound node handle (no Input.insertText)
{
  const defTypeByName = Object.fromEntries(buildToolSpecs(server, baseCfg, Promise.resolve()).map((s) => [s.name, s]))
  scenario = {}; calls.length = 0; await freshSnapshot()
  const before = actionCalls('/*dsh-write-type*/').length
  const p = defTypeByName.edge_type.execute({ tabId: 11, selector: '#q', text: '创新质量测试' })
  await approveNext('edge_type')
  const out = JSON.parse(await p)
  assert.equal(out.ok, true); assert.equal(out.outcome, 'EXECUTION_SUCCEEDED'); assert.equal(out.transportStatus, 'OK'); assert.equal(out.executionStatus, 'SUCCEEDED'); assert.equal(out.reasonCode, null); assert.equal(out.retryAllowed, false); assert.equal(out.length, 6)
  assert.equal(stats().typed, '创新质量测试', 'ordinary search box value replaced in-page')
  const cf = actionCalls('/*dsh-write-type*/'); assert.equal(cf.length - before, 1)
  const last = cf[cf.length - 1]
  assert.ok(/^obj-/.test(last.params.objectId), 'bound node handle (objectId) used'); assert.ok(last.params.functionDeclaration.includes('pageTypeBound') && last.params.functionDeclaration.includes('JSON.parse(AJson)'))
  assert.equal(last.params.objectGroup, 'dsh-approval-' + out.approvalId)
  assert.equal(insertCalls().length, 0, 'Input.insertText still never used')
  const isoEvals = calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.evaluate' && ['/*dsh-snapshot*/', '/*dsh-resolve*/', '/*dsh-bind-node*/'].some((m) => String(c.params.expression).includes(m)))
  assert.ok(isoEvals.length >= 3); assert.ok(isoEvals.every((c) => Number.isInteger(c.params.contextId)), 'snapshot/resolve/bind all executed inside an isolated world contextId')
  assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.evaluate' && /dsh-write/.test(String(c.params.expression))).length, 0, 'no write function evaluated in the main world')
  // type policy still fails closed for sensitive fields under default capabilities
  scenario = { resolveResult: { ok: false, error: 'SENSITIVE_FIELD' } }
  const sens = await errOf(defTypeByName.edge_type.execute({ tabId: 11, selector: '#pwd', text: 'x' }))
  assert.equal(sens.code, 'SENSITIVE_FIELD'); assert.equal(sens.executionStatus, 'NOT_EXECUTED'); assert.equal(sens.retryAllowed, false)
  scenario = {}
  pass('R48-11 P0-3 default-enabled type: ordinary search field replaced through isolated-world snapshot/resolve/bind (objectId node handle + objectGroup) and Runtime.callFunctionOn pageTypeBound; no Runtime.evaluate write function in the main world; Input.insertText never used; sensitive fields still rejected SENSITIVE_FIELD/NOT_EXECUTED')
}

// R48-12: static policy/UI/log checks for R48a (default-deny capabilities, transport/execution fields, isolated world, quarantine)
{
  const html = readFileSync(path.join(ext, 'sidepanel.html'), 'utf8')
  const js = readFileSync(path.join(ext, 'sidepanel.js'), 'utf8')
  const bg = readFileSync(path.join(ext, 'background.js'), 'utf8')
  const toolsSrc = readFileSync(path.join(root, 'lib/tools.js'), 'utf8')
  assert.ok(html.includes('id="enableFixtureCaps"') && html.includes('id="capabilityState"') && html.includes('默认禁用') && html.includes('隔离 fixture'))
  assert.ok(js.includes('write/testCapabilities') && js.includes('enableFixtureCaps') && js.includes('capabilityState') && js.includes('transportStatus=') && js.includes('outcome=') && js.includes('retryAllowed=false'))
  assert.ok(bg.includes('Page.createIsolatedWorld') && bg.includes('Runtime.callFunctionOn') && bg.includes('DISPATCH_INTENT') && bg.includes('JOURNAL_PERSIST_FAILED') && bg.includes('ISOLATED_WORLD_UNAVAILABLE') && bg.includes('BRIDGE_LOCKED_ISOLATION') && bg.includes('LIFECYCLE_RECOVERING') && bg.includes('CAPABILITY_DISABLED') && bg.includes('write/testCapabilities') && bg.includes('SESSION_MISMATCH') && bg.includes('page.isolationState'))
  assert.ok(bg.includes('dsh-edge-bridge-isolated') && bg.includes('objectGroup') && bg.includes('beginDispatchIntent'))
  assert.ok(bg.includes('.call(this, this, A)'), 'bound page function receives the node as both this and the el parameter (real-Edge R48b finding)')
  assert.ok(bg.includes('payment|credit.?card|card.?number|bank.?account|iban|cc[-_]?num|billing'), 'type/select sensitive-name policy includes English payment/card keywords (real-Edge R48b finding)')
  assert.ok(toolsSrc.includes('EXECUTION_SUCCEEDED_AFTER_HOST_TIMEOUT') && toolsSrc.includes('HOST_QUARANTINED') && toolsSrc.includes('SESSION_MISMATCH') && toolsSrc.includes('page.isolationState') && toolsSrc.includes("retryAllowed: false"))
  assert.ok(toolsSrc.includes('host_quarantine_cleared') && toolsSrc.includes('terminalNotDispatched') && bg.includes('terminal: !!(opRec') && bg.includes('committed: opRec ? opRec.commitDispatched === true : false'), 'R48c quarantine recovery evidence fields present')
  const callSection = bg.slice(bg.indexOf('async function handleCall(msg) {'), bg.indexOf('async function snapshot() {'))
  assert.ok(callSection.length > 100 && !callSection.includes('testCapabilities') && !callSection.includes('releaseIsolation') && !callSection.includes('write/approve'), 'WS call path cannot enable capabilities, approve or release isolation')
  const st = await sendBg({ type: 'probe/getState' }); const rs = await sendBg({ type: 'review/state' })
  assert.equal(st.lifecycle, 'READY'); assert.equal(rs.lifecycle, 'READY'); assert.ok(rs.sessionId === st.sessionId && /^ext-/.test(rs.sessionId)); assert.deepEqual(rs.capabilities, st.capabilities)
  const blob = JSON.stringify([st, rs, server.state.audit])
  for (const marker of ['TOPSECRETTOKEN123', 'SECRETSESSION', 'SECRETFRAG', 'SECRETAUTHOR', 'sup3rsecret', 'ERRORMARKER999', 'REDIRECTMARKER', 'SELMARKER', 'r47-marker-not-a-real-secret', 's3cr3t-P@ssw0rd']) assert.ok(!blob.includes(marker), 'no sensitive marker in state/review/audit: ' + marker)
  pass('R48-12 P0-4 policy/UI/static: click/navigate/select default-disabled and fixture opt-in is control-page-only (two-step confirm, WS cannot reach it); UI exposes capabilityState/lifecycle/transportStatus/outcome/retryAllowed; isolated world + DISPATCH_INTENT + quarantine/status strings present; no sensitive markers in state/review/audit')
}


// R48-13: crash window after DISPATCH_INTENT persisted but before isolation persisted -> recovery must still isolate the UNKNOWN op by its persisted target identity
{
  await sendBg({ type: 'probe/disconnect' }); await sleep(40)
  const nowIso = new Date().toISOString()
  storage.bridgeWriteJournal = { v: 2, savedAt: nowIso, sessionId: 'ext-crashed-session', released: [], isolation: [],
    ops: [{ opId: 'crash-intent-op', approvalId: 'w-crash-1', tool: 'edge_click', action: 'click', tabId: 11, host: 'www.cnki.net', stage: 'DISPATCH_INTENT', executionStatus: 'NOT_EXECUTED', reason: null, reasonCode: null, outcome: 'NOT_EXECUTED', transportStatus: 'OK', retryAllowed: false, hostSessionId: 'hs-crashed', extSessionId: 'ext-crashed-session', paramDigest: 'abc', leaseId: 'L-crashed-lease', targetId: 'T-crashed-target', fingerprint: 'https://www.cnki.net/kns', committed: true, requestedAt: nowIso, approvedAt: nowIso, dispatchedAt: nowIso, finishedAt: null }] }
  scenario = {}; storage.probePort = port
  await import(pathToFileURL(path.join(ext, 'background.js')).href + '?crashed=' + Date.now())
  assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.lifecycle === 'READY' && s.connected === true }, 3000), 'recovered after simulated crash')
  const st = await sendBg({ type: 'probe/getState' })
  const iso = st.isolatedTabs.find((i) => i.opId === 'crash-intent-op')
  assert.ok(iso, 'UNKNOWN op from crash window is isolated after recovery even though isolation[] was empty'); assert.equal(iso.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(iso.leaseId, 'L-crashed-lease'); assert.equal(iso.targetId, 'T-crashed-target'); assert.equal(iso.fingerprint, 'https://www.cnki.net/kns'); assert.equal(iso.tabId, 11)
  const rec = st.recentOps.find((o) => o.opId === 'crash-intent-op'); assert.ok(rec); assert.equal(rec.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(rec.stage, 'DISPATCHED'); assert.equal(rec.committed, true); assert.equal(rec.reasonCode, 'SERVICE_RESTARTED')
  assert.equal(st.capabilities.click, false, 'restart returns to default-deny')
  // unmatched isolation locks the whole bridge: another page/tab lease cannot write
  const tab12 = freshTab(12, 'https://www.cnki.net/other-page'); tabs.set(12, tab12)
  const r12 = await sendBg({ type: 'lease/add', tabId: 12, expectedUrl: 'https://www.cnki.net/other-page' }); assert.equal(r12.actionResult.ok, true)
  calls.length = 0
  const locked = await errOf(server.request('page.type', { tabId: 12, selector: '#q', text: 'x', approvalTimeoutMs: 1000 }))
  assert.equal(locked.code, 'BRIDGE_LOCKED_ISOLATION'); assert.equal(locked.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(locked.retryAllowed, false)
  assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand').length, 0, 'bridge lock refuses before any CDP')
  // re-sharing the isolated page (new lease identity) is still blocked by fingerprint match
  await sendBg({ type: 'lease/remove', tabId: 12 })
  addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
  calls.length = 0
  const isoErr = await errOf(server.request('page.type', { tabId: 11, selector: '#q', text: 'x', approvalTimeoutMs: 1000 }))
  assert.equal(isoErr.code, 'TAB_ISOLATED'); assert.equal(isoErr.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(calls.filter((c) => c.op === 'debugger.sendCommand' && c.method === 'Runtime.callFunctionOn').length, 0, 'no bound action while isolated')
  // explicit human release by opId is persisted and unlocks
  const rel = await sendBg({ type: 'write/releaseIsolation', tabId: 11, opId: 'crash-intent-op', confirm: true }); assert.equal(rel.actionResult.ok, true)
  assert.ok(await waitFor(() => Array.isArray(storage.bridgeWriteJournal.released) && storage.bridgeWriteJournal.released.includes('crash-intent-op')), 'human release persisted in journal.released')
  assert.equal((await sendBg({ type: 'probe/getState' })).isolatedTabs.length, 0)
  pass('R48-13 P0-2 crash window: journal with committed DISPATCH_INTENT UNKNOWN op but empty isolation[] recovers as EXECUTION_UNKNOWN (stage DISPATCHED, reason SERVICE_RESTARTED) and isolates its persisted target (leaseId/targetId/fingerprint); BRIDGE_LOCKED_ISOLATION for another page/tab, TAB_ISOLATED after re-sharing the same page, unlocked only after human release by opId which is persisted in journal.released')
}


// R48-14: real-Edge finding — the debugger may not be attached yet when resolve creates the isolated world (first write before any read/snapshot)
{
  attached.delete(11)
  const r48_14ByName = Object.fromEntries(buildToolSpecs(server, cfg, Promise.resolve()).map((x) => [x.name, x]))
  scenario = {}; calls.length = 0
  const p = r48_14ByName.edge_type.execute({ tabId: 11, selector: '#q', text: 'attach-test' })
  assert.ok(await waitFor(async () => (await currentPending()) !== null), 'pending after auto-attach + isolated resolve')
  const attachIdx = calls.findIndex((c) => c.op === 'debugger.attach' && c.tabId === 11)
  const frameIdx = calls.findIndex((c) => c.op === 'debugger.sendCommand' && c.method === 'Page.getFrameTree')
  const isoIdx = calls.findIndex((c) => c.op === 'debugger.sendCommand' && c.method === 'Page.createIsolatedWorld')
  assert.ok(attachIdx >= 0, 'debugger.attach was called during resolve'); assert.ok(frameIdx > attachIdx && isoIdx > attachIdx, 'attach happens before Page.getFrameTree/createIsolatedWorld')
  const st = await sendBg({ type: 'probe/getState' }); const pend = st.pendingApprovals[0]
  await sendBg({ type: 'write/deny', id: pend.id })
  const e = await errOf(p); assert.equal(e.code, 'USER_DENIED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.stage, 'PENDING')
  assert.equal(stats().type, 0, 'denied op never touched the page')
  scenario = {}
  pass('R48-14 P0-3 real-Edge finding: with no debugger attached yet (first write before any read/snapshot), resolve attaches the debugger BEFORE Page.getFrameTree/Page.createIsolatedWorld, reaches pending approval, and denial is USER_DENIED/NOT_EXECUTED with zero page action')
}


// R48-15: Stop while pending (real-Edge R48b finding) — extension cancels pending as STOPPED/NOT_EXECUTED without isolation; host conservatively UNKNOWN + HOST_QUARANTINED; after the extension state is authoritative terminal NOT_EXECUTED/committed=false the quarantine clears on the next write; non-terminal records stay blocked.
{
  const cap15 = await sendBg({ type: 'write/testCapabilities', confirm: true, capabilities: { click: true, navigate: true, select: true }, note: 'r48-15-offline' }); assert.equal(cap15.actionResult.ok, true)
  const stopByName = Object.fromEntries(buildToolSpecs(server, cfg, Promise.resolve()).map((s) => [s.name, s]))
  scenario = {}; calls.length = 0; const auditStart15 = server.state.audit.length
  const pStop = stopByName.edge_click.execute({ tabId: 11, selector: '#stop-pending' })
  assert.ok(await waitFor(async () => (await currentPending()) !== null), 'pending before Stop')
  await sendBg({ type: 'probe/disconnect' })
  const eStop = await errOf(pStop)
  assert.ok(eStop); assert.equal(eStop.code, 'NOT_CONNECTED'); assert.equal(eStop.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(eStop.transportStatus, 'NOT_CONNECTED'); assert.equal(eStop.outcome, 'EXECUTION_UNKNOWN'); assert.equal(eStop.retryAllowed, false); assert.equal(eStop.evidence.source, 'no_receipt')
  assert.equal(stats().click, 0, 'Stop while pending: zero page action')
  const extStop = (await extAuditFor(eStop.opId)).slice(-1)[0]
  assert.equal(extStop.executionStatus, 'NOT_EXECUTED'); assert.equal(extStop.reasonCode, 'STOPPED'); assert.equal(extStop.allowed, false); assert.equal(extStop.retryAllowed, false)
  // While disconnected the next write is rejected NOT_CONNECTED before anything is sent (no HOST_QUARANTINED masking).
  const disc = await errOf(stopByName.edge_click.execute({ tabId: 11, selector: '#after-stop' }))
  assert.equal(disc.code, 'NOT_CONNECTED'); assert.equal(disc.executionStatus, 'NOT_EXECUTED')
  // Reconnect (token retained) and re-share the tab; leases were cleared by Stop.
  await sendBg({ type: 'probe/connect', port })
  assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true }, 3000), 'reconnected')
  addLease = await sendBg({ type: 'lease/add', tabId: 11, expectedUrl: 'https://www.cnki.net/kns' }); assert.equal(addLease.actionResult.ok, true)
  const iso0 = await server.request('page.isolationState', { opId: eStop.opId })
  assert.equal(iso0.terminal, true); assert.equal(iso0.executionStatus, 'NOT_EXECUTED'); assert.equal(iso0.committed, false); assert.equal(iso0.isolated, false); assert.equal(iso0.released, false)
  calls.length = 0
  const pNext = stopByName.edge_click.execute({ tabId: 11, selector: '#after-stop' })
  assert.ok(await waitFor(async () => (await currentPending()) !== null), 'Stop-pending over-block fixed: next write reaches pending after authoritative terminal NOT_EXECUTED evidence')
  const pend15 = await currentPending()
  const cleared15 = server.state.audit.slice(auditStart15).filter((x) => x.action === 'host_quarantine_cleared' && x.opId === eStop.opId)
  assert.equal(cleared15.length, 1); assert.equal(cleared15[0].executionStatus, 'NOT_EXECUTED'); assert.equal(cleared15[0].committed, false); assert.equal(cleared15[0].source, 'extension_terminal_state')
  const ho = server.state.audit.slice(auditStart15).filter((x) => x.tool === 'edge_click' && x.opId === eStop.opId).slice(-1)[0]
  assert.equal(ho.executionStatus, 'EXECUTION_UNKNOWN', 'original host UNKNOWN audit entry remains conservative and is not rewritten')
  const dn = await sendBg({ type: 'write/deny', id: pend15.id }); assert.equal(dn.actionResult.ok, true)
  const nextErr = await errOf(pNext); assert.equal(nextErr.code, 'USER_DENIED'); assert.equal(nextErr.executionStatus, 'NOT_EXECUTED')
  assert.equal(stats().click, 0, 'neither the stopped op nor the denied follow-up touched the page')
  // Negative control: a non-terminal pending op is still unknown and must NOT clear quarantine (page.isolationState terminal=false).
  const negP = server.request('page.click', { tabId: 11, selector: '#unknown-in-flight', opId: 'r4815-unknown-op', approvalTimeoutMs: 5000 }).then(() => null, (e) => e)
  assert.ok(await waitFor(async () => (await currentPending()) !== null), 'dummy pending exists for non-terminal control')
  const negIso = await server.request('page.isolationState', { opId: 'r4815-unknown-op' })
  assert.equal(negIso.terminal, false); assert.equal(negIso.committed, false)
  const negPend = await currentPending(); await sendBg({ type: 'write/deny', id: negPend.id }); const negErr = await negP
  assert.equal(negErr.code, 'USER_DENIED'); assert.equal(negErr.executionStatus, 'NOT_EXECUTED')
  pass('R48-15 Stop-pending over-block fix: Stop while pending cancels the op as STOPPED/NOT_EXECUTED (no isolation, zero page action) while host stays conservative EXECUTION_UNKNOWN; after reconnect the next write clears the over-conservative host quarantine only on authoritative terminal NOT_EXECUTED+committed=false evidence (host_quarantine_cleared audit appended, original UNKNOWN entry unchanged) and reaches pending; denied follow-up leaves the page untouched; non-terminal records are never treated as terminal')
}

await server.close()
console.log('PHASE2_SELFTEST_OK ' + JSON.stringify({ port, checks }))
process.exit(0)
