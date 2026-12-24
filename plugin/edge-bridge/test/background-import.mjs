// Phase 0 regression: import background.js with a mocked chrome.* API to prove the
// top-level module evaluation no longer throws the ASI-caused TypeError
// (chrome.debugger.onDetach.addListener(...) is not a function).
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'

const here = path.dirname(fileURLToPath(import.meta.url))
const ext = path.join(here, '../extension')
const manifest = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'))
const extId = JSON.parse(readFileSync(path.join(ext, 'manifest-key.json'), 'utf8')).extensionId

const counts = { onMessage: 0, onInstalled: 0, onStartup: 0, onAlarm: 0, onDetach: 0, onEvent: 0, onActionClicked: 0 }
const calls = []
let messageListener = null
let detachListener = null
let eventListener = null
let alarmListener = null
let actionListener = null

const alarm = { name: 'bridge-reconnect', scheduledTime: Date.now() + 60000, periodInMinutes: 1, persistAcrossSessions: null }
const storage = {}
const controlUrl = 'chrome-extension://' + extId + '/sidepanel.html'
const tabsState = []

globalThis.chrome = {
  runtime: {
    id: extId,
    getManifest: () => manifest,
    getURL: (p) => 'chrome-extension://' + extId + '/' + p,
    onMessage: { addListener: (f) => { messageListener = f; counts.onMessage += 1 } },
    onInstalled: { addListener: () => { counts.onInstalled += 1 } },
    onStartup: { addListener: () => { counts.onStartup += 1 } },
  },
  sidePanel: {
    setPanelBehavior: async (o) => { calls.push(['setPanelBehavior', o]) },
    getPanelBehavior: async () => ({ openPanelOnActionClick: false }),
    setOptions: async (o) => { calls.push(['sidePanel.setOptions', o]) },
    getOptions: async (q) => { calls.push(['sidePanel.getOptions', q]); return { path: 'sidepanel.html', enabled: true } },
    open: async (opts) => { calls.push(['sidePanel.open', opts]) },
  },
  action: { onClicked: { addListener: (f) => { actionListener = f; counts.onActionClicked += 1 } } },
  tabs: {
    get: async (id) => ({ id, url: 'https://www.cnki.net/', title: 'CNKI' }),
    onUpdated: { addListener: (f) => { counts.onTabUpdated = (counts.onTabUpdated || 0) + 1 } },
    onRemoved: { addListener: (f) => { counts.onTabRemoved = (counts.onTabRemoved || 0) + 1 } },
    query: async (q) => { calls.push(['tabs.query', q]); return tabsState.slice() },
    update: async (id, props) => { calls.push(['tabs.update', id, props]); return { id } },
    create: async (opts) => { calls.push(['tabs.create', opts]); const t = { id: 900 + tabsState.length, windowId: 5, url: opts.url, active: !!opts.active }; tabsState.push(t); return t },
    remove: async (id) => { calls.push(['tabs.remove', id]) },
  },
  windows: { update: async (id, info) => { calls.push(['windows.update', id, info]) } },
  alarms: {
    get: async (n) => (n === 'bridge-reconnect' ? alarm : undefined),
    create: async (n, info) => { calls.push(['alarms.create', n, info]) },
    onAlarm: { addListener: (f) => { alarmListener = f; counts.onAlarm += 1 } },
  },
  storage: {
    local: {
      get: async (keys) => {
        if (typeof keys === 'string') return { [keys]: keys === 'probeLog' ? [] : storage[keys] }
        if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, k === 'probeLog' ? [] : storage[k]]))
        return {}
      },
      set: async (obj) => { Object.assign(storage, obj) },
      remove: async (k) => { delete storage[k] },
    },
  },
  debugger: {
    onDetach: { addListener: (f) => { detachListener = f; counts.onDetach += 1 } },
    onEvent: { addListener: (f) => { eventListener = f; counts.onEvent += 1 } },
    attach: async (target, version) => { calls.push(['debugger.attach', target, version]) },
    sendCommand: async (target, method, params) => { calls.push(['debugger.sendCommand', target, method]); return { result: { value: 'Example Domain' } } },
    detach: async (target) => { calls.push(['debugger.detach', target]) },
  },
}

let importError = null
let bgmod = null
try { bgmod = await import(pathToFileURL(path.join(ext, 'background.js')).href + '?t=' + Date.now()) }
catch (e) { importError = e }
assert.equal(importError, null, 'background.js top-level import must not throw: ' + (importError && importError.message))
await new Promise((r) => setTimeout(r, 30))
assert.equal(counts.onMessage, 1)
assert.equal(counts.onInstalled, 1)
assert.equal(counts.onStartup, 1)
assert.equal(counts.onAlarm, 1)
assert.equal(counts.onDetach, 1, 'debugger.onDetach.addListener must be called exactly once as a function')
assert.equal(counts.onEvent, 1, 'debugger.onEvent.addListener must be called exactly once as a function')
assert.equal(typeof eventListener, 'function')
assert.ok(calls.some((c) => c[0] === 'setPanelBehavior' && c[1] && c[1].openPanelOnActionClick === false), 'setPanelBehavior openPanelOnActionClick:false called (t23 workaround)')

// The onMessage handler must still work (probe/getState → snapshot ok).
assert.equal(typeof messageListener, 'function')
const state = await new Promise((resolve) => messageListener({ type: 'probe/getState' }, {}, resolve))
assert.equal(state.ok, true)
assert.equal(state.extId, extId)
assert.equal(state.connected, false)

// The onDetach listener can be invoked with a Debuggee object and a reason.
detachListener({ tabId: 7 }, 'canceled_by_user')
await new Promise((r) => setTimeout(r, 20))

// t25: action.onClicked opens sidepanel.html as an independent control tab (no sidePanel.open).
assert.equal(counts.onActionClicked, 1, 'chrome.action.onClicked listener registered once')
assert.equal(typeof actionListener, 'function')
assert.ok(calls.some((c) => c[0] === 'sidePanel.setOptions' && c[1] && c[1].path === 'sidepanel.html' && c[1].enabled === true), 'global sidePanel.setOptions path set to sidepanel.html')
actionListener({ id: 123, windowId: 5 })
await new Promise((r) => setTimeout(r, 20))
const createCalls = calls.filter((c) => c[0] === 'tabs.create')
assert.equal(createCalls.length, 1, 'first click creates exactly one control tab')
assert.equal(createCalls[0][1].url, controlUrl)
assert.equal(createCalls[0][1].active, true)
assert.ok(calls.some((c) => c[0] === 'windows.update' && c[1] === 5 && c[2] && c[2].focused === true), 'new control tab window focused')
assert.equal(calls.some((c) => c[0] === 'sidePanel.open'), false, 't25 no longer calls sidePanel.open')
assert.ok(calls.some((c) => c[0] === 'sidePanel.getOptions' && c[1] && Object.keys(c[1]).length === 0), 'getOptions called with {} (t25: no windowId)')
// Second click reuses the existing control tab (first of multiple), no duplicate create.
tabsState.push({ id: 901, windowId: 7, url: controlUrl })
const before = calls.length
actionListener({ id: 123, windowId: 5 })
await new Promise((r) => setTimeout(r, 20))
const after = calls.slice(before)
assert.equal(after.filter((c) => c[0] === 'tabs.create').length, 0, 'existing control tab reused, no duplicate create')
assert.ok(after.some((c) => c[0] === 'tabs.update' && c[1] === tabsState[0].id && c[2] && c[2].active === true), 'existing control tab activated (first of multiple)')
assert.ok(after.some((c) => c[0] === 'windows.update' && c[1] === 5 && c[2] && c[2].focused === true), 'existing control tab window focused')

console.log('PHASE0_BG_IMPORT_OK ' + JSON.stringify({ extId, counts, setPanelBehavior: true, actionOnClicked: true, getStateOk: true }))


// ---------- R55a-fix: real background leaseList lifecycle mock tests ----------
{
  const rt = bgmod.runtime
  const origGet = chrome.tabs.get
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const mkLease = (tabId, url = 'https://example.com/') => ({ tabId, url, title: 'T', grantedAt: new Date().toISOString(), leaseId: 'L-' + tabId, targetId: 'T-' + tabId, fingerprint: url })
  const baseTab = (id) => ({ id, url: 'https://example.com/', title: 'T', frozen: false, discarded: false, status: 'complete', active: true })
  rt.helloOk = true; rt.ws = { readyState: 1 }; rt.allowedHosts = ['*']; rt.leases.clear()
  let out
  rt.leases.set(11, mkLease(11)); chrome.tabs.get = async (id) => ({ ...baseTab(id), frozen: true })
  out = await bgmod.leaseList(); assert.equal(out.length, 1); assert.equal(out[0].pageState, 'TAB_FROZEN'); assert.equal(out[0].frozen, true)
  rt.leases.clear(); rt.leases.set(12, mkLease(12)); chrome.tabs.get = async (id) => ({ ...baseTab(id), discarded: true })
  out = await bgmod.leaseList(); assert.equal(out[0].pageState, 'TAB_DISCARDED'); assert.equal(out[0].discarded, true)
  rt.leases.clear(); rt.leases.set(13, mkLease(13)); chrome.tabs.get = async (id) => ({ ...baseTab(id), status: 'loading' })
  out = await bgmod.leaseList(); assert.equal(out[0].pageState, 'TAB_LOADING'); assert.equal(out[0].status, 'loading')
  rt.leases.clear(); rt.leases.set(14, mkLease(14)); chrome.tabs.get = async (id) => ({ id, url: 'https://example.com/' })
  out = await bgmod.leaseList(); assert.equal(out.length, 1); assert.equal(out[0].pageState, 'unknown'); assert.equal(out[0].frozen, 'unknown'); assert.equal(out[0].discarded, 'unknown'); assert.equal(out[0].status, 'unknown'); assert.equal(out[0].active, 'unknown')
  rt.leases.clear(); rt.leases.set(15, mkLease(15)); chrome.tabs.get = async (id) => { await sleep(10); rt.leases.delete(15); return baseTab(id) }
  out = await bgmod.leaseList(); assert.equal(out.length, 0)
  rt.leases.clear(); rt.leases.set(16, mkLease(16)); chrome.tabs.get = async (id) => { await sleep(10); rt.leases.set(16, mkLease(16)); return baseTab(id) }
  out = await bgmod.leaseList(); assert.equal(out.length, 0)
  rt.leases.clear(); rt.leases.set(17, mkLease(17)); chrome.tabs.get = async () => { throw new Error('tab closed') }
  out = await bgmod.leaseList(); assert.equal(out.length, 0)
  rt.leases.clear(); rt.leases.set(18, mkLease(18)); chrome.tabs.get = async (id) => { await sleep(10); rt.helloOk = false; return baseTab(id) }
  out = await bgmod.leaseList(); assert.equal(out.length, 0); rt.helloOk = true
  rt.leases.clear(); rt.leases.set(19, mkLease(19)); chrome.tabs.get = async (id) => ({ ...baseTab(id), url: 'https://changed.example/' })
  out = await bgmod.leaseList(); assert.equal(out.length, 0)
  rt.leases.clear(); rt.leases.set(20, mkLease(20)); chrome.tabs.get = () => new Promise(() => {})
  const t0 = Date.now(); out = await bgmod.leaseList(); const dt = Date.now() - t0; assert.equal(out.length, 0); assert.ok(dt < 2500, 'leaseList diagnostic timeout bound (' + dt + 'ms)')
  rt.leases.clear(); rt.leases.set(21, mkLease(21)); chrome.tabs.get = async (id) => { rt.leases.set(22, mkLease(22)); return baseTab(id) }
  out = await bgmod.leaseList(); assert.equal(out.length, 1); assert.equal(out[0].tabId, 21)
  rt.leases.clear(); rt.helloOk = false; rt.ws = null; rt.allowedHosts = []; chrome.tabs.get = origGet
  console.log('[PASS] R55a-fix leaseList lifecycle: frozen/discarded/loading/unknown/revoked/replaced/closed/disconnected/url-changed/timeout/fixed-snapshot')
}

{
  const rt = bgmod.runtime
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const mkLease = (tabId) => ({ tabId, url: 'https://example.com/', title: 'T', grantedAt: new Date().toISOString(), leaseId: 'L-' + tabId, targetId: 'T-' + tabId, fingerprint: 'https://example.com/' })
  const baseTab = (id) => ({ id, url: 'https://example.com/', title: 'T', frozen: false, discarded: false, status: 'complete', active: false })
  const origGet = chrome.tabs.get; const origAll = Promise.all
  rt.helloOk = true; rt.ws = { readyState: 1 }; rt.allowedHosts = ['*']; rt.leases.clear()
  rt.leases.set(31, mkLease(31)); rt.leases.set(32, mkLease(32)); chrome.tabs.get = async (id) => baseTab(id)
  Promise.all = function (ps) { return origAll.call(Promise, ps).then((arr) => { rt.leases.delete(31); return arr }) }
  let out; try { out = await bgmod.leaseList() } finally { Promise.all = origAll }
  assert.equal(out.length, 1); assert.equal(out[0].tabId, 32)
  rt.leases.set(31, mkLease(31)); rt.leases.set(32, mkLease(32))
  Promise.all = function (ps) { return origAll.call(Promise, ps).then((arr) => { rt.leases.delete(31); rt.leases.delete(32); return arr }) }
  try { out = await bgmod.leaseList() } finally { Promise.all = origAll }
  assert.equal(out.length, 0)
  rt.leases.clear(); rt.helloOk = false; rt.ws = null; rt.allowedHosts = []; chrome.tabs.get = origGet
  console.log('[PASS] R55a-fix: two-tab concurrent revocation after Promise.all is filtered by final synchronous recheck')
}

// ---------- R56: restore candidate safety (mock chrome) ----------
{
  const rt = bgmod.runtime
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const mkLease = () => ({ tabId: 51, url: 'https://example.com/page?secret=1', title: 'Example', grantedAt: new Date().toISOString(), leaseId: 'L-51', targetId: 'T-51', fingerprint: 'https://example.com/page' })
  const baseTab = () => ({ id: 51, url: 'https://example.com/page?secret=1', title: 'Example', frozen: true, discarded: false, status: 'complete', active: false })
  let tab = baseTab()
  const origGet = chrome.tabs.get, origUpdate = chrome.tabs.update
  let actCalls = [], getGate = null, getCalls = 0
  chrome.tabs.get = async (id) => { getCalls += 1; if (getGate) await getGate; return { ...tab } }
  chrome.tabs.update = async (id, p) => { actCalls.push({ id, p }); if (id === 51 && p && p.active === true) tab = { ...tab, frozen: false, active: true, status: 'complete' }; return { ...tab } }
  const reset = () => { rt.helloOk = true; rt.ws = { readyState: 1 }; rt.allowedHosts = ['*']; rt.leases.clear(); rt.writeTasks.clear(); rt.pendingWrites.clear(); rt.writeApprovals.clear(); rt.writeOps.clear(); rt.writeAudit.length = 0; rt.tabIsolation.clear(); rt.releasedOps.clear(); rt.droppedTabs.clear(); rt.busy?.clear?.(); tab = baseTab(); actCalls = []; getGate = null; getCalls = 0 }
  for (let i = 0; i < 100 && rt.lifecycle !== 'READY'; i++) await sleep(5)
  const waitPending = async () => { for (let i = 0; i < 400 && (rt.pendingWrites.size === 0 || rt.writeTasks.size === 0); i++) await sleep(5); return [...rt.pendingWrites.values()][0] }
  const auditOnce = (opId) => rt.writeAudit.filter((e) => e.opId === opId)

  // default OFF: no update, audited once with requestId
  reset(); rt.leases.set(51, mkLease()); rt.restoreEnabled = false
  let e = await bgmod.restoreFrozenTab({ tabId: 51, requestId: 'req-disabled' }).catch((x) => x)
  assert.equal(e.code, 'RESTORE_DISABLED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(actCalls.length, 0)
  assert.equal(auditOnce(e.opId).length, 1); assert.equal(auditOnce(e.opId)[0].requestId, 'req-disabled'); assert.equal(auditOnce(e.opId)[0].executionStatus, 'NOT_EXECUTED')
  rt.restoreEnabled = true

  // success: pending -> duplicate TAB_BUSY -> approve -> active+READY once, lease consumed, audit once
  reset(); rt.leases.set(51, mkLease()); const lease51 = rt.leases.get(51)
  let p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000, requestId: 'req-ok' })
  let pend = await waitPending(); assert.ok(pend); assert.equal(pend.tool, 'edge_restore'); assert.equal(pend.action, 'restore'); assert.ok(String(pend.descriptor.summary || '').includes('切换')); assert.equal(pend.descriptor.requestId, 'req-ok')
  e = await bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000 }).catch((x) => x); assert.equal(e.code, 'TAB_BUSY'); assert.equal(actCalls.length, 0)
  bgmod.resolvePendingWrite([...rt.pendingWrites.keys()][0], true)
  let res = await p
  assert.equal(res.ok, true); assert.equal(res.state, 'READY'); assert.equal(res.active, true); assert.equal(res.reshareRequired, true); assert.equal(res.leaseDropped, true); assert.equal(res.opId && typeof res.opId, 'string'); assert.equal(res.requestId, 'req-ok'); assert.equal(res.executionStatus, 'SUCCEEDED')
  assert.equal(rt.leases.has(51), false); assert.equal(actCalls.length, 1); assert.ok(actCalls[0].p && actCalls[0].p.active === true)
  const okAudits = auditOnce(res.opId); assert.equal(okAudits.length, 1); assert.equal(okAudits[0].executionStatus, 'SUCCEEDED'); assert.equal(okAudits[0].requestId, 'req-ok'); assert.equal(okAudits[0].outcome, 'EXECUTION_SUCCEEDED')
  for (const blob of [JSON.stringify(okAudits), JSON.stringify(rt.writeAudit), JSON.stringify(rt.writeOps), JSON.stringify(rt.writtenJournal || {})]) assert.ok(!blob.includes('secret=1'), 'full query URL must not appear in restore audit/journal')
  assert.ok(rt.writeOps.has(res.opId)); assert.equal(rt.writeOps.get(res.opId).finishedAt != null, true)

  // deny -> USER_DENIED, lease retained, zero update; audit once
  reset(); rt.leases.set(51, mkLease())
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }); await waitPending(); bgmod.resolvePendingWrite([...rt.pendingWrites.keys()][0], false)
  e = await p.catch((x) => x); assert.equal(e.code, 'USER_DENIED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.ok(rt.leases.has(51)); assert.equal(actCalls.length, 0); assert.equal(auditOnce(e.opId).length, 1)

  // approval timeout -> APPROVAL_TIMEOUT, zero update
  reset(); rt.leases.set(51, mkLease())
  e = await bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 100 }).catch((x) => x); assert.equal(e.code, 'APPROVAL_TIMEOUT'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(actCalls.length, 0); assert.equal(auditOnce(e.opId).length, 1)

  // revoke lease while pending -> NOT_EXECUTED, zero update
  reset(); rt.leases.set(51, mkLease())
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }); await waitPending(); rt.leases.delete(51); bgmod.resolvePendingWrite([...rt.pendingWrites.keys()][0], true)
  e = await p.catch((x) => x); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.ok(['LEASE_CHANGED', 'RESTORE_ABORTED'].includes(e.code), 'revoked lease pre-dispatch code=' + e.code); assert.equal(actCalls.length, 0); assert.equal(auditOnce(e.opId).length, 1); assert.equal(auditOnce(e.opId)[0].executionStatus, 'NOT_EXECUTED')

  // disconnect while pending -> NOT_EXECUTED, zero update
  reset(); rt.leases.set(51, mkLease())
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }); await waitPending(); rt.helloOk = false; bgmod.resolvePendingWrite([...rt.pendingWrites.keys()][0], true)
  e = await p.catch((x) => x); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(actCalls.length, 0); rt.helloOk = true; assert.equal(auditOnce(e.opId).length, 1)

  // url change while pending -> URL_CHANGED, zero update
  reset(); rt.leases.set(51, mkLease())
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }); await waitPending(); tab = { ...tab, url: 'https://evil.example/' }; bgmod.resolvePendingWrite([...rt.pendingWrites.keys()][0], true)
  e = await p.catch((x) => x); assert.equal(e.code, 'URL_CHANGED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(actCalls.length, 0)

  // tab closed before dispatch -> TAB_CLOSED, zero update
  reset(); rt.leases.set(51, mkLease())
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }); await waitPending(); tab = null; bgmod.resolvePendingWrite([...rt.pendingWrites.keys()][0], true)
  e = await p.catch((x) => x); assert.equal(e.code, 'TAB_CLOSED'); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(actCalls.length, 0)

  // discarded at start -> TAB_DISCARDED via control page; zero update
  reset(); rt.leases.set(51, mkLease()); tab = { ...tab, discarded: true, frozen: false }
  e = await bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }).catch((x) => x); assert.equal(e.code, 'TAB_DISCARDED'); assert.match(e.message, /control page/); assert.equal(actCalls.length, 0); assert.equal(auditOnce(e.opId).length, 1)

  // approval binding: an approval for another opId is rejected, zero update
  reset(); rt.leases.set(51, mkLease())
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }); pend = await waitPending(); rt.writeApprovals.set(51, { ...pend.descriptor, id: 'wrong', opId: 'other-op', tool: 'edge_restore', action: 'restore', tabId: 51, approvedAt: new Date().toISOString(), expiresAt: pend.expiresAt }); const pk = [...rt.pendingWrites.keys()][0]; rt.pendingWrites.delete(pk); clearTimeout(pend.timer); pend.resolve({ approved: true });
  e = await p.catch((x) => x); assert.ok(['APPROVAL_INVALID', 'RESTORE_ABORTED'].includes(e.code)); assert.equal(e.executionStatus, 'NOT_EXECUTED'); assert.equal(actCalls.length, 0)

  // atomic per-tab claim: second call during first async tabs.get is TAB_BUSY (no second approval)
  reset(); rt.leases.set(51, mkLease()); let releaseGate; getGate = new Promise((r) => { releaseGate = r })
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }); await sleep(10); assert.equal(rt.pendingWrites.size, 0)
  e = await bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1000 }).catch((x) => x); assert.equal(e.code, 'TAB_BUSY'); getGate = null; releaseGate(); await sleep(10);
  pend = await waitPending(); assert.equal(pend.tool, 'edge_restore'); assert.equal(actCalls.length, 0); bgmod.resolvePendingWrite(pend.id, false); e = await p.catch((x) => x); assert.equal(e.code, 'USER_DENIED')

  // dispatched then never READY -> EXECUTION_UNKNOWN, update called exactly once, isolated, retryAllowed=false
  reset(); rt.leases.set(51, mkLease()); chrome.tabs.update = async (id, prop) => { actCalls.push({ id, p: prop }); tab = { ...tab, active: true, frozen: true }; return { ...tab } }
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 150, requestId: 'req-unknown' }); pend = await waitPending(); bgmod.resolvePendingWrite(pend.id, true); e = await p.catch((x) => x)
  assert.equal(e.executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(e.code, 'RESTORE_TIMEOUT'); assert.equal(e.reasonCode, 'RESTORE_TIMEOUT'); assert.equal(e.retryAllowed, false); assert.equal(actCalls.length, 1); assert.equal(auditOnce(e.opId).length, 1); assert.equal(auditOnce(e.opId)[0].executionStatus, 'EXECUTION_UNKNOWN'); assert.equal(auditOnce(e.opId)[0].requestId, 'req-unknown'); assert.ok(rt.tabIsolation.has(e.opId))
  chrome.tabs.update = async (id, prop) => { actCalls.push({ id, p: prop }); if (id === 51 && prop && prop.active === true) tab = { ...tab, frozen: false, active: true, status: 'complete' }; return { ...tab } }

  // delayed freeze release: remains frozen for a few polls then READY -> SUCCEEDED with ONE update
  reset(); rt.leases.set(51, mkLease()); let polls = 0; const realGet = chrome.tabs.get; chrome.tabs.get = async (id) => { polls += 1; if (polls > 6 && polls < 20) return { ...tab, active: true, frozen: true }; if (polls >= 20) return { ...tab, active: true, frozen: false }; return { ...tab } }
  p = bgmod.restoreFrozenTab({ tabId: 51, approvalTimeoutMs: 1000, execTimeoutMs: 1500 }); pend = await waitPending(); bgmod.resolvePendingWrite(pend.id, true); res = await p; assert.equal(res.ok, true); assert.equal(res.executionStatus, 'SUCCEEDED'); assert.equal(actCalls.length, 1); assert.equal(rt.leases.has(51), false)
  chrome.tabs.get = origGet; chrome.tabs.update = origUpdate
  rt.leases.clear(); rt.helloOk = false; rt.ws = null; rt.allowedHosts = []; rt.restoreEnabled = false; rt.writeTasks.clear(); rt.pendingWrites.clear(); rt.writeApprovals.clear(); rt.writeOps.clear(); rt.writeAudit.length = 0; rt.tabIsolation.clear(); rt.releasedOps.clear(); rt.droppedTabs.clear()
  console.log('[PASS] R56 restore candidate (mock): default-OFF; atomic per-tab claim; one op/approval; deny/timeout/revoke/disconnect/URL/closed/discarded/approval-binding pre-dispatch NOT_EXECUTED with zero activation; dispatched timeout EXECUTION_UNKNOWN audited once (requestId/opId) with isolation; delayed READY succeeds once')
}
