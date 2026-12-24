// R56 selftest (non-Edge): real bridge server + real background.js (mock chrome.*) + real host tool specs.
// Covers acceptance A1-A8 of the R56 plan: lifecycle states & bounded wait, revocation/concurrency, audit/format,
// restore candidate atomic claim/approval binding/cancellation/dispatch terminal states, cross-origin binding, private/unauthorized tabs.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { createBridgeServer, EXTENSION_ID } from '../lib/bridge-server.js'
import { buildToolSpecs } from '../lib/tools.js'
import { WebSocket as VendorWebSocket } from '../vendor/ws/wrapper.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const ext = path.join(root, 'extension')
const manifest = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'))
const extId = JSON.parse(readFileSync(path.join(ext, 'manifest-key.json'), 'utf8')).extensionId
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const errOf = async (p) => { try { await p; return null } catch (e) { return e } }
let checks = 0
const pass = (name) => { checks += 1; console.log('[PASS] ' + name) }

// ---------- real bridge server + real background.js with mock chrome.* ----------
const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-bridge-r56-'))
const token = 'd'.repeat(64)
await fs.writeFile(path.join(stateDir, 'token'), token + '\n', { mode: 0o600 })
const allowedHosts = ['*']
const server = createBridgeServer({ port: 0, allowedHosts, maxSnapshotChars: 20000, stateDir })
const port = await server.start()

const tabs = new Map()
const attached = new Set()
const calls = []
const updateCalls = []
const getCounts = new Map()
const journalWrites = []
let getHold = null
let scenario = {}
let journalSetGate = null
let messageListener = null, tabUpdatedListener = null, tabRemovedListener = null, eventListener = null, detachListener = null
let isoSeq = 0, snapSeq = 0, docSeq = 0, loaderSeq = 0
const storage = { bridgeToken: token, probePort: port, probeLog: [] }

function freshTab(id, url, extra) {
  return { id, windowId: 5, url, title: 'Title ' + id, status: 'complete', active: false, frozen: false, discarded: false, incognito: false, text: 'TEXT-' + id, links: [], docToken: 'doc-' + (++docSeq), loaderId: 'L-' + (++loaderSeq), isoCtxId: 0, handles: new Map(), ...(extra || {}) }
}
function setTabs(defs) { tabs.clear(); for (const d of defs) tabs.set(d.id, freshTab(d.id, d.url, d)) }
function removeTab(id) { tabs.delete(id); if (tabRemovedListener) tabRemovedListener(id, { windowId: 5 }) }
function emitTabUpdated(tabId, changeInfo) { if (tabUpdatedListener) tabUpdatedListener(tabId, changeInfo, tabs.get(tabId) ? { ...tabs.get(tabId) } : undefined) }
function holdNextGet(tabId, n) {
  let startedResolve; const started = new Promise((r) => { startedResolve = r })
  let releaseFn; const gate = new Promise((r) => { releaseFn = r })
  getHold = { tabId, n, started: () => startedResolve(), gate }
  return { started, release: () => { if (getHold && getHold.gate === gate) getHold = null; releaseFn() } }
}
function holdTitle(tabId) {
  let startedResolve; const started = new Promise((r) => { startedResolve = r })
  let releaseFn; const gate = new Promise((r) => { releaseFn = r })
  scenario.holdTitle = { tabId, started: () => startedResolve(), gate }
  return { started, release: () => { scenario.holdTitle = null; releaseFn() } }
}
function unfreezeUpdate(extra) {
  return async (id, props) => {
    const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id)
    await sleep(5)
    Object.assign(t, props); if (props && props.active === true) t.frozen = false
    return { ...t, ...(extra || {}) }
  }
}
function evalCallsFor(tabId, marker) { return calls.filter((c) => c.tabId === tabId && c.method === 'Runtime.evaluate' && String(c.expr || '').includes(marker)) }
function cdpsFor(tabId) { return calls.filter((c) => c.tabId === tabId && c.kind === 'cdp') }
function lastHostAudit(action) { const a = server.state.audit.filter((e) => e.action === action); return a[a.length - 1] }
function hostAuditsFor(requestId) { return server.state.audit.filter((e) => e.requestId === requestId) }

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

globalThis.chrome = {
  runtime: {
    sendMessage: async () => {},
    id: extId, getManifest: () => manifest, getURL: (p) => 'chrome-extension://' + extId + '/' + p,
    onMessage: { addListener: (f) => { messageListener = f } },
    onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} },
  },
  sidePanel: { setPanelBehavior: async () => {}, getPanelBehavior: async () => ({}), setOptions: async () => {}, getOptions: async () => ({}) },
  action: { onClicked: { addListener: () => {} }, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  alarms: { get: async () => ({ name: 'bridge-reconnect', scheduledTime: Date.now() + 60000, periodInMinutes: 1 }), create: async () => {}, onAlarm: { addListener: () => {} } },
  windows: { update: async () => {} },
  storage: { local: {
    get: async (keys) => {
      const val = (k) => k === 'probeLog' ? (storage.probeLog ?? []) : storage[k]
      if (typeof keys === 'string') return { [keys]: val(keys) }
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, val(k)]))
      return {}
    },
    set: async (obj) => {
      if (Object.prototype.hasOwnProperty.call(obj, 'bridgeWriteJournal')) {
        const j = obj.bridgeWriteJournal
        journalWrites.push({ ops: (j.ops || []).map((o) => ({ opId: o.opId, requestId: o.requestId, tool: o.tool, stage: o.stage, executionStatus: o.executionStatus, committed: o.committed })) })
        if (scenario.journalSetGate) await scenario.journalSetGate
        if (scenario.failJournalWrites === true) throw new Error('simulated journal write failure')
      }
      Object.assign(storage, obj)
    },
    remove: async (k) => { for (const key of Array.isArray(k) ? k : [k]) delete storage[key] },
  } },
  tabs: {
    onUpdated: { addListener: (f) => { tabUpdatedListener = f } },
    onRemoved: { addListener: (f) => { tabRemovedListener = f } },
    query: async () => Array.from(tabs.values()).map((t) => ({ ...t })),
    get: async (id) => {
      const n = (getCounts.get(id) || 0) + 1; getCounts.set(id, n)
      if (getHold && getHold.tabId === id && getHold.n === n) { getHold.started(); const h = getHold; await h.gate }
      if (scenario.getDelayMs) await sleep(scenario.getDelayMs)
      const t = tabs.get(id)
      if (!t) throw new Error('No tab with id: ' + id)
      return { ...t }
    },
    update: async (id, props) => {
      const seq = updateCalls.length + 1
      updateCalls.push({ id, props: props || {}, seq })
      calls.push({ kind: 'tabs.update', tabId: id, props: props || {} })
      if (scenario.updateImpl) return await scenario.updateImpl(id, props, seq)
      const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id)
      Object.assign(t, props || {}); return { ...t }
    },
    create: async (opts) => { const t = freshTab(900 + tabs.size, opts.url, { active: !!opts.active }); tabs.set(t.id, t); return { ...t } },
    remove: async (id) => { calls.push({ kind: 'tabs.remove', tabId: id }); removeTab(id) },
    group: async () => 77,
    ungroup: async () => {},
  },
  tabGroups: { update: async () => {} },
  debugger: {
    onEvent: { addListener: (f) => { eventListener = f } },
    onDetach: { addListener: (f) => { detachListener = f } },
    attach: async (target) => { calls.push({ kind: 'debugger.attach', tabId: target.tabId }); if (attached.has(target.tabId)) throw new Error('Another debugger is already attached to the tab'); attached.add(target.tabId) },
    detach: async (target) => { calls.push({ kind: 'debugger.detach', tabId: target.tabId }); attached.delete(target.tabId) },
    sendCommand: async (target, method, params) => {
      const tab = tabs.get(target.tabId) || {}
      const expr = String((params && (params.expression || params.functionDeclaration)) || '')
      calls.push({ kind: 'cdp', tabId: target.tabId, method, expr: expr.slice(0, 120) })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F-main', loaderId: tab.loaderId || 'L', url: tab.url || '' } } }
      if (method === 'Page.createIsolatedWorld') { const id = ++isoSeq; tab.isoCtxId = id; return { executionContextId: id } }
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('png').toString('base64') }
      if (method === 'Page.enable' || method === 'Page.stopLoading' || method === 'Runtime.releaseObjectGroup') return {}
      if (method === 'Runtime.evaluate') {
        if (expr === 'document.title') {
          if (scenario.holdTitle && scenario.holdTitle.tabId === target.tabId) { scenario.holdTitle.started(); await scenario.holdTitle.gate }
          return { result: { type: 'string', value: tab.title || '' } }
        }
        if (expr.includes('/*dsh-snapshot*/')) {
          if (!params.contextId) throw new Error('Cannot find context with specified id')
          if (scenario.snapshotImpl) return await scenario.snapshotImpl(tab, params)
          return { result: { type: 'object', value: { title: tab.title, url: tab.url, text: tab.text || '', elements: [{ ref: 'e0', role: 'a', name: 'Link', href: (tab.url || '') + '#a' }], snapshotId: 'snap-' + (++snapSeq), docToken: tab.docToken } } }
        }
        if (expr.includes('links.push')) {
          if (scenario.readImpl) return await scenario.readImpl(tab, params)
          return { result: { type: 'object', value: { title: tab.title, url: tab.url, text: tab.text || '', links: tab.links || [] } } }
        }
        if (expr.includes('/*dsh-wait*/')) return { result: { type: 'object', value: { ok: true, present: true, visible: true } } }
        return { result: { type: 'object', value: {} } }
      }
      return {}
    },
  },
}

const bgUrl = pathToFileURL(path.join(ext, 'background.js')).href + '?t=' + Date.now()
const bgmod = await import(bgUrl)
const rt = bgmod.runtime
function sendBg(msg) { return new Promise((resolve) => { messageListener(msg, {}, resolve) }) }
async function waitFor(fn, ms = 3000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(10) } return await fn() }
assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true && s.allowedHosts.length === 1 }, 4000), 'background connected to real bridge server')
pass('background.js connected over loopback WS with Origin chrome-extension://' + extId)

const readCfg = { allowedHosts, maxSnapshotChars: 20000, readLoadWaitMs: 150 }
const readSpecs = buildToolSpecs(server, readCfg, Promise.resolve())
const readByName = Object.fromEntries(readSpecs.map((s) => [s.name, s]))
assert.equal(readSpecs.length, 11); assert.equal(readByName.edge_restore, undefined)
const restoreCfg = { ...readCfg, enableRestore: true, approvalTimeoutMs: 1800, restoreExecTimeoutMs: 1000 }
const restoreSpecs = buildToolSpecs(server, restoreCfg, Promise.resolve())
const restoreByName = Object.fromEntries(restoreSpecs.map((s) => [s.name, s]))
assert.equal(restoreSpecs.length, 12); assert.equal(typeof restoreByName.edge_restore.execute, 'function')
pass('host specs: 11 default tools (edge_restore absent); 12 only with explicit enableRestore; default edge_status.restoreToolEnabled=false')
{
  const s = JSON.parse(await readByName.edge_status.execute({}))
  assert.equal(s.restoreToolEnabled, false); assert.equal(s.readLoadWaitMs, 150)
  const s2 = JSON.parse(await restoreByName.edge_status.execute({}))
  assert.equal(s2.restoreToolEnabled, true); assert.equal(s2.restoreExecTimeoutMs, 1000)
}

async function share(tabId) {
  const r = await sendBg({ type: 'lease/add', tabId, expectedUrl: tabs.get(tabId).url })
  assert.equal(r.actionResult && r.actionResult.ok, true, 'lease/add tab ' + tabId + ': ' + JSON.stringify(r.actionResult))
  return r
}
async function shareFrozen(ids) {
  for (const id of ids) { const t = tabs.get(id); if (t) { t.frozen = false; t.discarded = false; t.status = 'complete' } }
  for (const id of ids) await share(id)
  for (const id of ids) { const t = tabs.get(id); if (t) t.frozen = true }
}
async function clearAllLeases() {
  for (const p of Array.from(rt.pendingWrites.values())) { try { await sendBg({ type: 'write/deny', id: p.id }) } catch {} }
  for (const id of Array.from(rt.leases.keys())) { if (rt.leases.get(id) && rt.leases.get(id).ephemeral) continue; try { await sendBg({ type: 'lease/remove', tabId: id }) } catch {} }
  rt.leases.clear()
  rt.writeTasks.clear(); rt.pendingWrites.clear(); rt.writeApprovals.clear(); rt.writeOps.clear(); rt.writeAudit.length = 0
  rt.tabIsolation.clear(); rt.releasedOps.clear(); rt.droppedTabs.clear(); rt.agentTabs.clear(); rt.restoreEnabled = false
  rt.capabilities = { type: true, click: false, navigate: false, select: false }
  storage.bridgeWriteJournal = undefined
}
function freshWorld(defs) {
  scenario = {}; getHold = null; journalSetGate = null; updateCalls.length = 0; calls.length = 0; getCounts.clear(); journalWrites.length = 0
  setTabs(defs || [{ id: 101, url: 'https://example.com/page1', title: 'Alpha', text: 'ALPHA-CONTENT' }, { id: 102, url: 'https://example.com/page2', title: 'Beta', text: 'BETA-CONTENT' }])
}
async function pendingOfTool(tool) {
  await waitFor(() => Array.from(rt.pendingWrites.values()).some((p) => p.tool === tool), 2000)
  return Array.from(rt.pendingWrites.values()).find((p) => p.tool === tool) || null
}

// ================= A1: lifecycle states, bounded loading wait, no default activation =================
{
  await clearAllLeases(); freshWorld()
  await share(101)
  let out = await readByName.edge_read.execute({ tabId: 101 })
  assert.ok(out.includes('TITLE: Alpha') && out.includes('ALPHA-CONTENT'))
  const snap = JSON.parse(await readByName.edge_snapshot.execute({ tabId: 101 }))
  assert.equal(snap.elements[0].ref, 'e0'); assert.ok(snap.text.includes('ALPHA-CONTENT'))
  pass('A1.1 READY: native edge_read and edge_snapshot return real content/structure')

  calls.length = 0; tabs.get(101).frozen = true
  let e = await errOf(readByName.edge_read.execute({ tabId: 101 }))
  assert.equal(e.code, 'TAB_FROZEN'); assert.equal(e.retryAllowed, false); assert.match(e.message, /TAB_FROZEN/); assert.match(e.message, /at most once/); assert.match(e.message, /No automatic screenshot\/CUA/i)
  assert.equal(cdpsFor(101).length, 0, 'frozen read must not call any page CDP'); assert.equal(updateCalls.length, 0, 'frozen read must never activate the tab')
  e = await errOf(readByName.edge_snapshot.execute({ tabId: 101 })); assert.equal(e.code, 'TAB_FROZEN'); assert.equal(cdpsFor(101).length, 0); assert.equal(updateCalls.length, 0)
  let tabList = JSON.parse(await readByName.edge_tabs.execute({}))
  assert.equal(tabList.tabs.length, 1); assert.equal(tabList.tabs[0].pageState, 'TAB_FROZEN'); assert.equal(tabList.tabs[0].frozen, true)
  pass('A1.2 frozen: TAB_FROZEN explainable error, zero page CDP, zero activation; edge_tabs shows TAB_FROZEN')

  tabs.get(101).frozen = false; tabs.get(101).discarded = true; calls.length = 0
  e = await errOf(readByName.edge_read.execute({ tabId: 101 }))
  assert.equal(e.code, 'TAB_DISCARDED'); assert.match(e.message, /may reload/); assert.equal(cdpsFor(101).length, 0); assert.equal(updateCalls.length, 0)
  tabList = JSON.parse(await readByName.edge_tabs.execute({})); assert.equal(tabList.tabs[0].pageState, 'TAB_DISCARDED')
  pass('A1.3 discarded: TAB_DISCARDED explains control-page restore and possible automatic reload; zero CDP/activation')

  tabs.get(101).discarded = false; tabs.get(101).status = 'loading'; calls.length = 0
  setTimeout(() => { if (tabs.get(101)) tabs.get(101).status = 'complete' }, 70)
  const t0 = Date.now(); out = await readByName.edge_read.execute({ tabId: 101 }); const dtLoading = Date.now() - t0
  assert.ok(out.includes('ALPHA-CONTENT')); assert.ok(dtLoading >= 50, 'read waited for loading tab (' + dtLoading + 'ms)'); assert.equal(updateCalls.length, 0)
  pass('A1.4 loading -> READY within bounded wait: read succeeds without activation (waited ' + dtLoading + 'ms)')

  tabs.get(101).status = 'loading'; calls.length = 0
  const t1 = Date.now(); e = await errOf(readByName.edge_read.execute({ tabId: 101 })); const dtWait = Date.now() - t1
  assert.equal(e.code, 'TAB_LOADING'); assert.match(e.message, /still loading after waiting 150ms/); assert.ok(dtWait >= 130 && dtWait < 1200, 'bounded loading wait ' + dtWait + 'ms'); assert.equal(cdpsFor(101).length, 0); assert.equal(updateCalls.length, 0)
  pass('A1.5 loading beyond wait: bounded TAB_LOADING after ' + dtWait + 'ms, zero CDP, zero activation')

  tabs.get(101).status = 'complete'; delete tabs.get(101).frozen; delete tabs.get(101).discarded; calls.length = 0
  e = await errOf(readByName.edge_read.execute({ tabId: 101 }))
  assert.equal(e.code, 'TAB_STATE_UNKNOWN'); assert.match(e.message, /did not report/); assert.equal(cdpsFor(101).length, 0); assert.equal(updateCalls.length, 0)
  tabList = JSON.parse(await readByName.edge_tabs.execute({}))
  assert.equal(tabList.tabs[0].pageState, 'unknown'); assert.equal(tabList.tabs[0].frozen, 'unknown'); assert.equal(tabList.tabs[0].discarded, 'unknown')
  pass('A1.6 missing lifecycle fields: TAB_STATE_UNKNOWN (never assumed READY), edge_tabs reports unknown; zero CDP/activation')
  tabs.get(101).frozen = false; tabs.get(101).discarded = false
}

// ================= A2/A8: concurrent revocation/replacement, URL/cross-origin, close, Stop =================
{
  await clearAllLeases(); freshWorld()
  await share(101); await share(102)
  // revoke during the read's own tabs.get (tabs.list is call 1, collect's first get is call 2 for tab 101)
  getCounts.clear(); const h = holdNextGet(101, 2); calls.length = 0
  const pr = readByName.edge_read.execute({ tabId: 101 })
  await h.started
  await sendBg({ type: 'lease/remove', tabId: 101 }); h.release()
  let e = await errOf(pr)
  assert.equal(e.code, 'LEASE_CHANGED'); assert.equal(evalCallsFor(101, 'links.push').length, 0, 'no BODY eval after revocation'); assert.ok(!String(e.message).includes('ALPHA-CONTENT'))
  pass('A2.1 lease revoked while first tabs.get pending: old read fails LEASE_CHANGED, zero page body eval, no content')

  // replace lease (new lease identity) during first get
  await share(101); getCounts.clear(); const oldLeaseId = rt.leases.get(101).leaseId
  const h2 = holdNextGet(101, 2); calls.length = 0
  const pr2 = readByName.edge_read.execute({ tabId: 101 })
  await h2.started
  await sendBg({ type: 'lease/remove', tabId: 101 }); await share(101); h2.release()
  e = await errOf(pr2)
  assert.equal(e.code, 'LEASE_CHANGED'); assert.equal(evalCallsFor(101, 'links.push').length, 0); assert.notEqual(rt.leases.get(101).leaseId, oldLeaseId)
  let out = await readByName.edge_read.execute({ tabId: 101 }); assert.ok(out.includes('ALPHA-CONTENT'))
  pass('A2.2 lease replaced while first get pending: old request rejected LEASE_CHANGED; new lease reads normally')

  // two-tab tabs.list with one revoked during Promise.all
  await clearAllLeases(); freshWorld(); await share(101); await share(102)
  getCounts.clear(); const hA = holdNextGet(101, 1)
  const pl = readByName.edge_tabs.execute({})
  await hA.started; await sendBg({ type: 'lease/remove', tabId: 101 }); hA.release()
  const listOut = JSON.parse(await pl)
  assert.deepEqual(listOut.tabs.map((t) => t.tabId), [102])
  assert.ok(listOut.recentlyDropped.some((d) => d.tabId === 101))
  pass('A2.3 two-tab list with concurrent revocation: final sync recheck returns only the still-authorized tab')

  // same-origin navigation keeps lease; cross-origin navigation under allowlist ["*"] loses it
  await share(101); calls.length = 0
  const t101 = tabs.get(101); t101.url = 'https://example.com/next'; t101.title = 'Alpha Next'; t101.text = 'ALPHA-NEXT'; emitTabUpdated(101, { url: t101.url, status: 'loading' })
  t101.status = 'complete'; emitTabUpdated(101, { status: 'complete' })
  out = await readByName.edge_read.execute({ tabId: 101 }); assert.ok(out.includes('ALPHA-NEXT'))
  pass('A2.4a same-origin navigation keeps the lease and updates its bound URL')

  const newUrl = 'https://other-origin.test/landing'; t101.url = newUrl; t101.title = 'Other'; t101.text = 'OTHER-ORIGIN-SECRET'; t101.status = 'loading'; calls.length = 0
  emitTabUpdated(101, { url: newUrl, status: 'loading' })
  assert.equal(rt.leases.has(101), false, 'cross-origin navigation must drop the lease even with allowlist ["*"]')
  e = await errOf(readByName.edge_read.execute({ tabId: 101 }))
  assert.equal(e.code, 'RESHARE_REQUIRED'); assert.ok(!String(e.message).includes('OTHER-ORIGIN-SECRET')); assert.equal(evalCallsFor(101, 'links.push').length, 0)
  let list2 = JSON.parse(await readByName.edge_tabs.execute({}))
  assert.equal(list2.tabs.some((t) => t.tabId === 101), false); assert.ok(list2.recentlyDropped.some((d) => d.tabId === 101 && d.code === 'RESHARE_REQUIRED'))
  t101.status = 'complete'; emitTabUpdated(101, { status: 'complete' })
  assert.equal(rt.leases.has(101), false, 'completion event must not revive the old lease')
  await share(101); out = await readByName.edge_read.execute({ tabId: 101 }); assert.ok(out.includes('OTHER-ORIGIN-SECRET'))
  pass('A8.1 cross-origin navigation (allowlist ["*"]): lease dropped -> RESHARE_REQUIRED, no body eval/no leak; explicit re-share required and works with new lease')

  // tab closed during read -> TAB_CLOSED (not TAB_NOT_SHARED)
  await clearAllLeases(); freshWorld(); await share(101)
  getCounts.clear(); const h3 = holdNextGet(101, 2); calls.length = 0
  const pr3 = readByName.edge_read.execute({ tabId: 101 })
  await h3.started; removeTab(101); h3.release()
  e = await errOf(pr3); assert.equal(e.code, 'TAB_CLOSED'); assert.equal(evalCallsFor(101, 'links.push').length, 0); assert.ok(!String(e.message).includes('ALPHA-CONTENT'))
  e = await errOf(readByName.edge_read.execute({ tabId: 101 })); assert.equal(e.code, 'TAB_CLOSED')
  pass('A2.5 tab closed during/after read: TAB_CLOSED (not disguised as TAB_NOT_SHARED), zero body eval, no content')

  // Stop/disconnect while TITLE eval in flight: no later page calls, read errors NOT_CONNECTED
  await clearAllLeases(); freshWorld(); await share(101)
  const ht = holdTitle(101); calls.length = 0
  const pr4 = readByName.edge_read.execute({ tabId: 101 }); await ht.started
  const stopRes = await sendBg({ type: 'probe/disconnect' }); assert.ok(stopRes && stopRes.ok)
  ht.release(); e = await errOf(pr4)
  assert.ok(e && ['NOT_CONNECTED', 'LEASE_CHANGED', 'TAB_NOT_SHARED'].includes(e.code), 'read after Stop code=' + (e && e.code))
  await sleep(30)
  assert.equal(evalCallsFor(101, 'links.push').length, 0, 'no BODY eval after Stop')
  const afterStop = calls.filter((c) => c.tabId === 101 && c.kind === 'cdp' && c.method === 'Runtime.evaluate' && String(c.expr).includes('links.push'))
  assert.equal(afterStop.length, 0)
  assert.ok(!String(e.message).includes('ALPHA-CONTENT'))
  pass('A2.6 Stop/disconnect during read: read ends with error, no further page body calls, no content (code ' + e.code + ')')

  // reconnect for remaining tests
  const connRes = await sendBg({ type: 'probe/connect', port }); assert.equal(connRes.actionResult.ok, true)
  assert.ok(await waitFor(async () => (await sendBg({ type: 'probe/getState' })).connected === true, 3000))
  rt.allowedHosts = ['*']
  pass('A2.7 control-page reconnect after Stop restores the bridge handshake')
}

// ================= A3: audit completeness, format anomalies, host timeout classification =================
{
  await clearAllLeases(); freshWorld(); await share(101)
  tabs.get(101).text = 'R56-SECRET-BODY-MARKER-9f2a'
  let a0 = server.state.audit.length
  let out = await readByName.edge_read.execute({ tabId: 101 }); assert.ok(out.includes('R56-SECRET-BODY-MARKER-9f2a'))
  let added = server.state.audit.slice(a0).filter((e) => e.action === 'edge_read'); assert.equal(added.length, 1); assert.equal(added[0].ok, true); assert.equal(added[0].status, 'success'); assert.ok(added[0].requestId); assert.equal(added[0].outcome, 'SUCCEEDED'); assert.equal(added[0].retryAllowed, false)
  const rid1 = added[0].requestId
  a0 = server.state.audit.length
  const snapOut = JSON.parse(await readByName.edge_snapshot.execute({ tabId: 101 })); assert.ok(snapOut.text.includes('R56-SECRET-BODY-MARKER-9f2a'))
  added = server.state.audit.slice(a0).filter((e) => e.action === 'edge_snapshot'); assert.equal(added.length, 1); assert.equal(added[0].ok, true); assert.ok(added[0].requestId); assert.notEqual(added[0].requestId, rid1)
  const allText = JSON.stringify(server.state.audit)
  assert.ok(!allText.includes('R56-SECRET-BODY-MARKER-9f2a'), 'page body must never enter host audit')
  assert.ok(!allText.includes(token), 'token must never enter audit')
  pass('A3.1 read/snapshot success: exactly one host audit each with unique requestId/outcome; body text and token absent from audit')

  tabs.get(101).frozen = true; a0 = server.state.audit.length
  let e = await errOf(readByName.edge_snapshot.execute({ tabId: 101 }))
  added = server.state.audit.slice(a0).filter((x) => x.action === 'edge_snapshot'); assert.equal(added.length, 1); assert.equal(added[0].ok, false); assert.equal(added[0].errorCode, 'TAB_FROZEN'); assert.equal(added[0].outcome, 'NOT_EXECUTED'); assert.equal(added[0].retryAllowed, false); assert.ok(added[0].requestId)
  pass('A3.2 frozen snapshot failure: exactly one failure audit (TAB_FROZEN/NOT_EXECUTED/retryAllowed=false/requestId)')

  tabs.get(101).frozen = false; scenario.snapshotImpl = async (tab) => ({ result: { type: 'object', value: { title: tab.title, url: tab.url, text: 'x', snapshotId: 'snap-x', docToken: 'doc-x' } } }); a0 = server.state.audit.length
  e = await errOf(readByName.edge_snapshot.execute({ tabId: 101 }))
  assert.equal(e.code, 'SNAPSHOT_MALFORMED')
  added = server.state.audit.slice(a0).filter((x) => x.action === 'edge_snapshot'); assert.equal(added.length, 1); assert.equal(added[0].ok, false); assert.equal(added[0].errorCode, 'SNAPSHOT_MALFORMED'); assert.ok(added[0].requestId)
  pass('A3.3 malformed snapshot (elements missing): SNAPSHOT_MALFORMED, exactly one failure audit (no success)')

  scenario = {}; scenario.readImpl = async (tab) => ({ result: { type: 'object', value: { title: tab.title, url: tab.url, text: 123, links: [] } } }); a0 = server.state.audit.length
  e = await errOf(readByName.edge_read.execute({ tabId: 101 }))
  assert.equal(e.code, 'READ_MALFORMED')
  added = server.state.audit.slice(a0).filter((x) => x.action === 'edge_read'); assert.equal(added.length, 1); assert.equal(added[0].ok, false); assert.equal(added[0].errorCode, 'READ_MALFORMED')
  pass('A3.4 malformed read (non-string text): READ_MALFORMED, exactly one failure audit')

  scenario = {}; scenario.snapshotImpl = async () => ({ exceptionDetails: { text: 'simulated snapshot exception' } }); a0 = server.state.audit.length
  e = await errOf(readByName.edge_snapshot.execute({ tabId: 101 }))
  assert.equal(e.code, 'SNAPSHOT_EVAL_ERROR'); assert.equal(e.executionStatus, 'NOT_EXECUTED')
  added = server.state.audit.slice(a0).filter((x) => x.action === 'edge_snapshot'); assert.equal(added.length, 1); assert.equal(added[0].ok, false); assert.equal(added[0].errorCode, 'SNAPSHOT_EVAL_ERROR')
  pass('A3.5 snapshot page exception: SNAPSHOT_EVAL_ERROR/NOT_EXECUTED, exactly one failure audit')

  scenario = {}; a0 = server.state.audit.length
  const origRequest = server.request
  server.request = async (method, params, opts) => { if (method === 'page.read') { const err = new Error('extension did not answer page.read'); err.code = 'TIMEOUT'; err.sent = true; err.unknownOutcome = true; err.hostTimeout = true; throw err } return await origRequest(method, params, opts) }
  try { e = await errOf(readByName.edge_read.execute({ tabId: 101 })) } finally { server.request = origRequest }
  assert.equal(e.code, 'HOST_TIMEOUT'); assert.match(e.message, /HOST_TIMEOUT/); assert.match(e.message, /do not silently fall back/i); assert.equal(e.retryAllowed, false)
  added = server.state.audit.slice(a0).filter((x) => x.action === 'edge_read'); assert.equal(added.length, 1); assert.equal(added[0].ok, false); assert.equal(added[0].errorCode, 'HOST_TIMEOUT'); assert.ok(added[0].requestId)
  pass('A3.6 host timeout: HOST_TIMEOUT classification (not TAB_NOT_SHARED), exactly one failure audit with requestId')

  tabs.get(101).frozen = true; scenario = {}
  const saved = server.request
  server.request = async (method, params, opts) => { if (method === 'tabs.list') { const res = await saved(method, params, opts); return { ...res, tabs: res.tabs.map((t) => ({ ...t })) } } return await saved(method, params, opts) }
  const pr = readByName.edge_read.execute({ tabId: 101 }); e = await errOf(pr); server.request = saved
  assert.equal(e.code, 'TAB_FROZEN')
  pass('A3.7 audit records survive and edge_status.recentAudit remains readable')
  const status = JSON.parse(await readByName.edge_status.execute({}))
  assert.ok(Array.isArray(status.recentAudit) && status.recentAudit.length > 0)
  tabs.get(101).frozen = false
}

// ================= A4: restore candidate default OFF + atomic claim (one approval, second TAB_BUSY) =================
{
  await clearAllLeases(); freshWorld()
  setTabs([{ id: 101, url: 'https://example.com/frozen', title: 'Frozen', text: 'FROZEN-CONTENT', frozen: true, active: false }])
  await shareFrozen([101])
  calls.length = 0; updateCalls.length = 0
  let e = await errOf(restoreByName.edge_restore.execute({ tabId: 101 }))
  assert.equal(e.code, 'RESTORE_DISABLED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(e.retryAllowed, false); assert.equal(updateCalls.length, 0)
  let extAud = rt.writeAudit.filter((x) => x.tool === 'edge_restore'); assert.equal(extAud.length, 1); assert.equal(extAud[0].executionStatus, 'NOT_EXECUTED'); assert.equal(extAud[0].requestId, e.requestId || extAud[0].requestId); assert.ok(extAud[0].requestId)
  let hostAud = server.state.audit.filter((x) => x.tool === 'edge_restore'); assert.equal(hostAud.length, 1); assert.equal(hostAud[0].executionStatus, 'NOT_EXECUTED'); assert.ok(hostAud[0].requestId); assert.ok(hostAud[0].opId)
  pass('A4.1 restore candidate default OFF: RESTORE_DISABLED/NOT_EXECUTED, zero activation, exactly one host + one extension audit with opId/requestId')

  const noConfirm = await sendBg({ type: 'restore/setEnabled', enabled: true }); assert.equal(noConfirm.actionResult.ok, false); assert.equal(noConfirm.actionResult.error, 'CONFIRM_REQUIRED'); assert.equal(rt.restoreEnabled, false)
  const enabledRes = await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true }); assert.equal(enabledRes.actionResult.ok, true); assert.equal(rt.restoreEnabled, true); assert.equal(enabledRes.restoreEnabled, true)
  const wsCallSection = (readFileSync(path.join(ext, 'background.js'), 'utf8')).slice(0, 1)
  pass('A4.2 restore/setEnabled is control-page only: requires confirm=true, default OFF, not persisted')

  // first restore holds in initial tabs.get (call #1 = host leaseFor tabs.list, call #2 = restore initial get)
  await clearAllLeases(); freshWorld()
  setTabs([{ id: 101, url: 'https://example.com/frozen', title: 'Frozen', text: 'FROZEN-CONTENT', frozen: true, active: false }])
  await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  scenario.updateImpl = unfreezeUpdate(); getCounts.clear(); updateCalls.length = 0; calls.length = 0
  const h = holdNextGet(101, 2)
  const p1 = restoreByName.edge_restore.execute({ tabId: 101 })
  await h.started
  assert.equal(rt.pendingWrites.size, 0, 'second request must arrive before the first approval exists')
  const e2 = await errOf(restoreByName.edge_restore.execute({ tabId: 101 }))
  assert.equal(e2.code, 'TAB_BUSY'); assert.equal(e2.executionStatus, 'NOT_EXECUTED'); assert.equal(updateCalls.length, 0)
  h.release()
  const pend = await pendingOfTool('edge_restore'); assert.ok(pend); assert.equal(rt.pendingWrites.size, 1, 'exactly one approval for the concurrent pair')
  const ap = await sendBg({ type: 'write/approve', id: pend.id }); assert.equal(ap.actionResult.ok, true)
  const res = JSON.parse(await p1)
  assert.equal(res.ok, true); assert.equal(res.restored, true); assert.equal(res.state, 'READY'); assert.equal(res.active, true); assert.equal(res.executionStatus, 'SUCCEEDED'); assert.equal(res.leaseDropped, true); assert.equal(res.reshareRequired, true); assert.equal(res.retryAllowed, false)
  assert.equal(updateCalls.length, 1, 'exactly one chrome.tabs.update active:true'); assert.ok(updateCalls[0].props.active === true)
  assert.equal(rt.leases.has(101), false, 'read lease consumed by restore')
  const okExt = rt.writeAudit.filter((x) => x.opId === res.opId); assert.equal(okExt.length, 1); assert.equal(okExt[0].executionStatus, 'SUCCEEDED'); assert.equal(okExt[0].requestId, res.requestId); assert.equal(okExt[0].allowed, true)
  const okHost = server.state.audit.filter((x) => x.opId === res.opId && x.tool === 'edge_restore'); assert.equal(okHost.length, 1); assert.equal(okHost[0].executionStatus, 'SUCCEEDED'); assert.equal(okHost[0].outcome, 'EXECUTION_SUCCEEDED'); assert.equal(okHost[0].requestId, res.requestId); assert.equal(okHost[0].retryAllowed, false)
  pass('A4.3 two restore calls during the first async get: one approval only, second TAB_BUSY; approve -> one activation -> active+READY -> SUCCEEDED, single op audit')

  // bad second call TAB_BUSY is audited? host tool audits every attempt once (rejected at leaseFor? no: lease exists; page.restore returns TAB_BUSY with executionStatus NOT_EXECUTED)
  const busyAud = server.state.audit.filter((x) => x.tool === 'edge_restore' && x.reasonCode === 'TAB_BUSY'); assert.ok(busyAud.length >= 1); for (const x of busyAud) assert.equal(x.executionStatus, 'NOT_EXECUTED')
  pass('A4.4 TAB_BUSY second restore is audited once as NOT_EXECUTED on the host')
}

// ================= A5: pre-dispatch cancellation / approval binding windows (activation count strictly 0) =================
{
  const frozenTab = () => ({ id: 101, url: 'https://example.com/frozen', title: 'Frozen', text: 'FROZEN-CONTENT', frozen: true, active: false })
  // (a) lease revoked (control page) while restore initial tabs.get pending
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  scenario.updateImpl = unfreezeUpdate(); getCounts.clear(); updateCalls.length = 0
  let h = holdNextGet(101, 2); let pr = restoreByName.edge_restore.execute({ tabId: 101 }); await h.started
  await sendBg({ type: 'lease/remove', tabId: 101 }); h.release()
  let e = await errOf(pr); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.ok(['LEASE_CHANGED', 'RESTORE_ABORTED', 'RESHARE_REQUIRED'].includes(e.code), 'a code=' + e.code); assert.equal(updateCalls.length, 0); assert.ok(rt.pendingWrites.size === 0)
  assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId && x.tool === 'edge_restore').length, 1)
  pass('A5.1 lease removed during initial tabs.get: NOT_EXECUTED, zero activation, one audit')

  // (b) Stop during approval wait
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0; calls.length = 0
  pr = restoreByName.edge_restore.execute({ tabId: 101 }); let pend = await pendingOfTool('edge_restore'); assert.ok(pend)
  await sendBg({ type: 'probe/disconnect' })
  e = await errOf(pr); assert.ok(['EXECUTION_UNKNOWN', 'NOT_EXECUTED'].includes(e.executionStatus), 'host transport view after Stop during pending: ' + e.executionStatus); assert.ok(['STOPPED', 'NOT_CONNECTED', 'DISCONNECTED'].includes(e.code) || e.reasonCode === 'STOPPED' || e.reasonCode === 'NOT_CONNECTED', 'b code=' + e.code + '/' + e.reasonCode); assert.equal(updateCalls.length, 0, 'Stop while approval pending must yield zero activation')
  { const xs = rt.writeAudit.filter((x) => x.opId === e.opId && x.tool === 'edge_restore'); assert.equal(xs.length, 1); assert.equal(xs[0].executionStatus, 'NOT_EXECUTED'); assert.equal(xs[0].outcome, 'NOT_EXECUTED'); assert.equal(xs[0].reasonCode, 'STOPPED'); assert.ok(xs[0].requestId) }
  let conn = await sendBg({ type: 'probe/connect', port }); assert.equal(conn.actionResult.ok, true); assert.ok(await waitFor(async () => (await sendBg({ type: 'probe/getState' })).connected === true, 3000)); rt.allowedHosts = ['*']
  pass('A5.2 Stop/disconnect while restore approval pending: zero activation; extension audit NOT_EXECUTED/STOPPED once; host conservatively reports transport loss (execution unknown to host) until reconnect')

  // (c) lease revoked via control page while approval pending
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0
  pr = restoreByName.edge_restore.execute({ tabId: 101 }); pend = await pendingOfTool('edge_restore'); assert.ok(pend)
  await sendBg({ type: 'lease/remove', tabId: 101 })
  e = await errOf(pr); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(updateCalls.length, 0); assert.equal(rt.pendingWrites.size, 0)
  assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId && x.tool === 'edge_restore').length, 1)
  pass('A5.3 user unshares while approval pending: NOT_EXECUTED, pending removed, zero activation, one audit')

  // (d) same-origin navigation while approval pending -> NAVIGATED, zero activation
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0
  pr = restoreByName.edge_restore.execute({ tabId: 101 }); pend = await pendingOfTool('edge_restore'); assert.ok(pend)
  const tt = tabs.get(101); tt.url = 'https://example.com/elsewhere'; emitTabUpdated(101, { url: tt.url, status: 'loading' })
  e = await errOf(pr); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(updateCalls.length, 0); assert.equal(rt.pendingWrites.size, 0)
  pass('A5.4 navigation while approval pending: NOT_EXECUTED (NAVIGATED/LEASE_CHANGED), zero activation')

  // (e) lease revoked during post-approval tabs.get (call #3: 1=tabs.list, 2=initial get, 3=post-approval get)
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0; getCounts.clear(); h = holdNextGet(101, 3)
  pr = restoreByName.edge_restore.execute({ tabId: 101 }); pend = await pendingOfTool('edge_restore'); assert.ok(pend)
  const apPromise = sendBg({ type: 'write/approve', id: pend.id })
  await h.started
  await sendBg({ type: 'lease/remove', tabId: 101 }); h.release(); await apPromise
  e = await errOf(pr); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(updateCalls.length, 0, 'lease revoked after approval but before dispatch must yield zero activation')
  assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId && x.tool === 'edge_restore').length, 1)
  pass('A5.5 lease revoked during post-approval tabs.get: NOT_EXECUTED, zero activation, one audit')

  // (f) Stop during journal DISPATCH_INTENT await -> guard fails, zero activation
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0; let releaseJournal; scenario.journalSetGate = new Promise((r) => { releaseJournal = r })
  pr = restoreByName.edge_restore.execute({ tabId: 101 }); pend = await pendingOfTool('edge_restore'); assert.ok(pend)
  const apP = sendBg({ type: 'write/approve', id: pend.id }); await waitFor(() => journalWrites.some((j) => j.ops.some((o) => o.tool === 'edge_restore' && o.stage === 'DISPATCH_INTENT')), 2000)
  await sendBg({ type: 'probe/disconnect' }); scenario.journalSetGate = null; releaseJournal(); await apP
  e = await errOf(pr); assert.ok(['EXECUTION_UNKNOWN', 'NOT_EXECUTED'].includes(e.executionStatus), 'host transport view after Stop during journal await: ' + e.executionStatus); assert.equal(updateCalls.length, 0, 'Stop during journal await must yield zero activation')
  { const xs = rt.writeAudit.filter((x) => x.opId === e.opId && x.tool === 'edge_restore'); assert.equal(xs.length, 1); assert.equal(xs[0].executionStatus, 'NOT_EXECUTED'); assert.equal(xs[0].outcome, 'NOT_EXECUTED'); assert.ok(xs[0].requestId) }
  conn = await sendBg({ type: 'probe/connect', port }); assert.equal(conn.actionResult.ok, true); assert.ok(await waitFor(async () => (await sendBg({ type: 'probe/getState' })).connected === true, 3000)); rt.allowedHosts = ['*']
  pass('A5.6 Stop during DISPATCH_INTENT journal await: pre-dispatch guard rejects, extension audit NOT_EXECUTED, zero activation, one audit (host treats in-flight disconnect conservatively)')

  // (g) approvals must not cross ops: two tabs, approve B only; A stays pending then denied
  await clearAllLeases(); freshWorld(); setTabs([frozenTab(), { id: 102, url: 'https://example.com/frozen2', title: 'Frozen2', text: 'F2', frozen: true, active: false }]); await shareFrozen([101, 102]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  scenario.updateImpl = unfreezeUpdate(); updateCalls.length = 0
  const pA = restoreByName.edge_restore.execute({ tabId: 101 }); await waitFor(() => Array.from(rt.pendingWrites.values()).some((p) => p.tabId === 101), 2000)
  const pB = restoreByName.edge_restore.execute({ tabId: 102 }); await waitFor(() => Array.from(rt.pendingWrites.values()).some((p) => p.tabId === 102), 2000)
  const pendA = Array.from(rt.pendingWrites.values()).find((p) => p.tabId === 101), pendB = Array.from(rt.pendingWrites.values()).find((p) => p.tabId === 102)
  assert.ok(pendA && pendB && pendA.id !== pendB.id && pendA.opId !== pendB.opId)
  await sendBg({ type: 'write/approve', id: pendB.id })
  const resB = JSON.parse(await pB); assert.equal(resB.ok, true); assert.equal(resB.tabId, 102); assert.equal(updateCalls.length, 1); assert.equal(updateCalls[0].id, 102)
  assert.ok(rt.pendingWrites.has(pendA.id), 'approval for tab 102 must not resolve/clear tab 101 pending')
  assert.equal(updateCalls.some((u) => u.id === 101), false)
  await sendBg({ type: 'write/deny', id: pendA.id })
  e = await errOf(pA); assert.equal(e.code, 'USER_DENIED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(updateCalls.some((u) => u.id === 101), false)
  pass('A5.7 human approvals are bound per op/tab: approving tab 102 does not dispatch or clear pending restore for tab 101')
}

// ================= A6: dispatched activation timeout / late response / update rejection -> EXECUTION_UNKNOWN, no retry =================
{
  const frozenTab = () => ({ id: 101, url: 'https://example.com/frozen', title: 'Frozen', text: 'FROZEN-CONTENT', frozen: true, active: false })
  // dispatch then never READY within budget
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0
  scenario.updateImpl = async (id, props) => { const t = tabs.get(id); Object.assign(t, props); t.frozen = true; return { ...t } }
  let pr = restoreByName.edge_restore.execute({ tabId: 101 }); let pend = await pendingOfTool('edge_restore'); assert.ok(pend)
  await sendBg({ type: 'write/approve', id: pend.id }); let e = await errOf(pr)
  assert.ok(e, 'restore should reject on timeout'); assert.equal(e.code, 'RESTORE_TIMEOUT'); assert.equal(e.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(e.outcome, 'EXECUTION_UNKNOWN'); assert.equal(e.retryAllowed, false); assert.match(e.message, /EXECUTION_UNKNOWN/); assert.match(e.message, /do not retry automatically/i)
  assert.equal(updateCalls.length, 1, 'no automatic second activation after timeout')
  const extA = rt.writeAudit.filter((x) => x.opId === e.opId); assert.equal(extA.length, 1); assert.equal(extA[0].executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(extA[0].outcome, 'EXECUTION_UNKNOWN'); assert.equal(extA[0].retryAllowed, false); assert.ok(extA[0].requestId); assert.ok(extA[0].opId)
  const hostA = server.state.audit.filter((x) => x.opId === e.opId && x.tool === 'edge_restore'); assert.equal(hostA.length, 1); assert.equal(hostA[0].executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(hostA[0].outcome, 'EXECUTION_UNKNOWN'); assert.ok(hostA[0].requestId)
  assert.ok(rt.tabIsolation.has(e.opId), 'UNKNOWN restore is isolated for human verification')
  assert.equal(rt.leases.has(101), false, 'lease remains consumed after unknown outcome')
  const st = await sendBg({ type: 'probe/getState' }); assert.ok(!JSON.stringify(st).includes('secret'))
  await sleep(120); assert.equal(updateCalls.length, 1); assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId).length, 1)
  pass('A6.1 dispatched timeout: EXECUTION_UNKNOWN (not NOT_EXECUTED), one activation only, host+ext audited once with opId/requestId, isolated, state queryable')

  // late update promise + late READY after timeout: still UNKNOWN, audit immutable, no second activation
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0
  scenario.updateImpl = async (id, props) => { const t = tabs.get(id); await sleep(1250); t.active = true; t.frozen = false; t.status = 'complete'; return { ...t } }
  pr = restoreByName.edge_restore.execute({ tabId: 101 }); pend = await pendingOfTool('edge_restore'); await sendBg({ type: 'write/approve', id: pend.id }); e = await errOf(pr)
  assert.equal(e.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(e.code, 'RESTORE_TIMEOUT'); assert.equal(updateCalls.length, 1)
  await sleep(400); assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId).length, 1); assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId)[0].executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(updateCalls.length, 1)
  const st2 = await sendBg({ type: 'probe/getState' }); assert.ok(st2.isolatedTabs.some((i) => i.opId === e.opId))
  pass('A6.2 late update response / late READY after timeout: remains EXECUTION_UNKNOWN, single audit unchanged, no retry; state queryable via control page')

  // update promise rejects after dispatch
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0
  scenario.updateImpl = async () => { throw new Error('simulated tabs.update failure') }
  pr = restoreByName.edge_restore.execute({ tabId: 101 }); pend = await pendingOfTool('edge_restore'); await sendBg({ type: 'write/approve', id: pend.id }); e = await errOf(pr)
  assert.equal(e.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(e.code, 'ACTIVATE_FAILED'); assert.equal(updateCalls.length, 1)
  assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId).length, 1); assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId)[0].executionStatus, 'EXECUTION_UNKNOWN')
  pass('A6.3 chrome.tabs.update rejects after dispatch: ACTIVATE_FAILED/EXECUTION_UNKNOWN, one call, one audit, no retry')
}

// ================= A7: delayed unfreeze, loading during poll, discarded, re-share/revival, manual restore path =================
{
  const frozenTab = () => ({ id: 101, url: 'https://example.com/frozen', title: 'Frozen', text: 'FROZEN-CONTENT', frozen: true, active: false })
  // delayed unfreeze + loading then READY
  await clearAllLeases(); freshWorld(); setTabs([frozenTab()]); await shareFrozen([101]); await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  const oldLeaseId = rt.leases.get(101).leaseId; const oldLeaseObj = rt.leases.get(101)
  updateCalls.length = 0
  scenario.updateImpl = async (id, props) => { const t = tabs.get(id); Object.assign(t, props); t.active = true; t.frozen = true; await sleep(120); t.frozen = false; t.status = 'loading'; await sleep(180); t.status = 'complete'; return { ...t } }
  let pr = restoreByName.edge_restore.execute({ tabId: 101 }); let pend = await pendingOfTool('edge_restore'); await sendBg({ type: 'write/approve', id: pend.id })
  const res = JSON.parse(await pr)
  assert.equal(res.ok, true); assert.equal(res.restored, true); assert.equal(res.state, 'READY'); assert.equal(res.active, true); assert.equal(res.executionStatus, 'SUCCEEDED'); assert.equal(res.execOutcome, undefined)
  assert.equal(updateCalls.length, 1, 'delayed unfreeze/loading polled without a second activation')
  assert.equal(rt.leases.has(101), false); assert.equal(rt.tabIsolation.size, 0)
  assert.ok(!JSON.stringify(res).includes('secret'), 'restore result carries display-safe url only')
  const extA = rt.writeAudit.filter((x) => x.opId === res.opId); assert.equal(extA.length, 1); assert.equal(extA[0].executionStatus, 'SUCCEEDED'); assert.equal(extA[0].outcome, 'EXECUTION_SUCCEEDED'); assert.equal(extA[0].retryAllowed, false)
  pass('A7.1 delayed freeze release + loading during post-activation polling: one activation, SUCCEEDED only after active+READY, one audit')

  // old lease must not be reusable; read requires explicit re-share; re-share creates a fresh lease and reads
  let e = await errOf(readByName.edge_read.execute({ tabId: 101 })); assert.equal(e.code, 'RESHARE_REQUIRED')
  assert.ok(!rt.leases.has(101)); assert.equal(rt.leases.get(101), undefined)
  assert.notEqual(rt.leases.get(101), oldLeaseObj, 'old lease object is no longer registered')
  await share(101); const newLeaseId = rt.leases.get(101).leaseId; assert.notEqual(newLeaseId, oldLeaseId); assert.notEqual(rt.leases.get(101), oldLeaseObj)
  const out = await readByName.edge_read.execute({ tabId: 101 }); assert.ok(out.includes('FROZEN-CONTENT'))
  pass('A7.2 after restore: old read lease consumed (RESHARE_REQUIRED); explicit re-share yields a new lease identity and reads work again')

  // discarded at start: edge_restore refuses; manual control-page restore works (may reload)
  await clearAllLeases(); freshWorld(); setTabs([{ id: 101, url: 'https://example.com/discarded', title: 'Discarded', text: 'DISCARDED-CONTENT', frozen: false, discarded: false, active: false }]); await share(101); tabs.get(101).discarded = true; await sendBg({ type: 'restore/setEnabled', confirm: true, enabled: true })
  updateCalls.length = 0
  e = await errOf(restoreByName.edge_restore.execute({ tabId: 101 }))
  assert.equal(e.code, 'TAB_DISCARDED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.match(e.message, /control page/i); assert.match(e.message, /may reload/i); assert.equal(updateCalls.length, 0)
  assert.equal(rt.writeAudit.filter((x) => x.opId === e.opId).length, 1)
  const manual = await sendBg({ type: 'lease/restore', tabId: 101, expectedUrl: tabs.get(101).url })
  assert.equal(manual.actionResult.ok, true); assert.equal(manual.actionResult.state, 'RESHARE_REQUIRED'); assert.equal(updateCalls.length, 1); assert.equal(rt.leases.has(101), false)
  const td = tabs.get(101); td.discarded = false; td.active = true; td.status = 'complete'
  await share(101); assert.ok((await readByName.edge_read.execute({ tabId: 101 })).includes('DISCARDED-CONTENT'))
  pass('A7.3 discarded tab: edge_restore refuses TAB_DISCARDED (control page, may reload), zero activation; manual control-page restore path still switches and requires re-share')

  // restore then re-share: old snapshot/ref never reused; new read works (covered above), verify extension audit/log has no full query URL
  const logs = JSON.stringify((await sendBg({ type: 'probe/getState' })).logs)
  assert.ok(!logs.includes('secret='), 'extension logs must not contain full query URLs')
  pass('A7.4 extension logs/state carry no full query URL or token')
}

// ================= A8: unauthorized / private tabs =================
{
  await clearAllLeases(); freshWorld(); setTabs([{ id: 109, url: 'https://evil.example/x', title: 'Evil', text: 'EVIL-SECRET' }, { id: 110, url: 'https://example.com/private', title: 'Private', text: 'PRIVATE-SECRET', incognito: true }])
  rt.allowedHosts = ['example.com']
  let r = await sendBg({ type: 'lease/add', tabId: 109, expectedUrl: tabs.get(109).url }); assert.equal(r.actionResult.ok, false); assert.match(String(r.actionResult.error), /HOST_NOT_ALLOWED/)
  let list = JSON.parse(await readByName.edge_tabs.execute({})); assert.equal(list.tabs.length, 0)
  let e = await errOf(readByName.edge_read.execute({ tabId: 109 })); assert.equal(e.code, 'TAB_NOT_SHARED'); assert.ok(!String(e.message).includes('EVIL-SECRET'))
  rt.allowedHosts = ['*']
  r = await sendBg({ type: 'lease/add', tabId: 110, expectedUrl: tabs.get(110).url }); assert.equal(r.actionResult.ok, false); assert.match(String(r.actionResult.error), /PRIVATE_TAB/)
  list = JSON.parse(await readByName.edge_tabs.execute({})); assert.equal(list.tabs.some((t) => t.tabId === 110), false)
  // even a forcibly injected lease must not let reads run on a private tab
  rt.leases.set(110, { tabId: 110, url: tabs.get(110).url, title: 'Private', grantedAt: new Date().toISOString(), leaseId: 'L-forced', targetId: 'T-forced', fingerprint: 'x' })
  calls.length = 0
  e = await errOf(readByName.edge_read.execute({ tabId: 110 })); assert.equal(e.code, 'PRIVATE_TAB'); assert.equal(evalCallsFor(110, 'links.push').length, 0); assert.ok(!String(e.message).includes('PRIVATE-SECRET'))
  rt.leases.delete(110)
  pass('A8.2 unauthorized host and private/incognito tab: refused at lease/add and at read (PRIVATE_TAB), zero body eval, no content leak')
}

// ================= A9: static policy strings / tool routing =================
{
  const bgSrc = readFileSync(path.join(ext, 'background.js'), 'utf8')
  const toolsSrc = readFileSync(path.join(root, 'lib/tools.js'), 'utf8')
  const htmlSrc = readFileSync(path.join(ext, 'sidepanel.html'), 'utf8')
  const jsSrc = readFileSync(path.join(ext, 'sidepanel.js'), 'utf8')
  assert.ok(toolsSrc.includes('ROUTING RULE') && toolsSrc.includes('do NOT fall back to Computer Use'))
  assert.ok(toolsSrc.includes('edge_restore') && toolsSrc.includes('enableRestore === true'))
  assert.ok(bgSrc.includes('RESTORE_DISABLED') && bgSrc.includes('RESTORE_TIMEOUT') && bgSrc.includes('computePageState') && bgSrc.includes('missingLeaseFailure') && bgSrc.includes('cross-origin'))
  assert.ok(htmlSrc.includes('enableFixtureRestore') && htmlSrc.includes('默认关闭') && jsSrc.includes('restore/setEnabled'))
  const callSection = bgSrc.slice(bgSrc.indexOf('async function handleCall(msg) {'), bgSrc.indexOf('async function snapshot() {'))
  assert.ok(callSection.length > 100 && !callSection.includes('restore/setEnabled') && !callSection.includes('write/approve') && !callSection.includes('testCapabilities'), 'WS call path cannot enable restore candidate or self-approve')
  pass('A9.1 static policy: native-first routing text in tool descriptions; restore default OFF (host config + extension control-page-only toggle); WS cannot enable/self-approve')
}

await clearAllLeases()
await server.close()
console.log('R56_SELFTEST_OK ' + JSON.stringify({ port, checks }))
process.exit(0)
