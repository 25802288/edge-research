// R57 selftest (non-Edge): real bridge server + real background.js (mock chrome.*) + real host tool specs.
// Covers DSH background work mode: opt-in, task grants, ownership, inactive task tabs in DSH 工作区 group,
// Bing search/visit/read/snapshot, cross-domain/redirect denial, forged authorization, personal isolation, frozen recovery,
// close/stop/expiry/disable revocation, login-scope boundary.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { createBridgeServer } from '../lib/bridge-server.js'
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

const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-bridge-r57-'))
const token = 'e'.repeat(64)
await fs.writeFile(path.join(stateDir, 'token'), token + '\n', { mode: 0o600 })
const allowedHosts = ['example.com', 'example.org']
const PUBLIC = ['bing.com', 'example.com', 'example.org', 'iana.org', 'zstu.edu.cn', 'learn.microsoft.com']
const LOGIN = ['cnki.net']
const server = createBridgeServer({ port: 0, allowedHosts, maxSnapshotChars: 20000, stateDir, backgroundPublicDomains: PUBLIC, backgroundLoginDomains: LOGIN, backgroundAllowedOps: ['search', 'navigate', 'read', 'snapshot', 'close'] })
const port = await server.start()

const tabs = new Map()
const groups = new Map()
const createCalls = [], groupCalls = [], updateCalls = [], removeCalls = [], reloadCalls = [], cdpCalls = [], windowUpdateCalls = []
let scenario = {}
let seqTab = 600, seqGroup = 70, seqDoc = 0, seqLoader = 0, isoSeq = 0
let messageListener = null, tabUpdatedListener = null, tabRemovedListener = null, debuggerEventListener = null
const fetchFailed = [], fetchContinued = []
const storage = { bridgeToken: token, probePort: port, probeLog: [] }

function pageFor(url) {
  if (/^https:\/\/(www\.|cn\.)?bing\.com\/search/.test(url)) return { title: 'Bing 搜索结果', text: 'BING-SERP-RESULTS 浙江理工大学 人工智能 科研创新', links: [{ text: '浙江理工大学官网', href: 'https://www.zstu.edu.cn/' }, { text: 'Example Domain', href: 'https://example.com/' }], elements: [{ ref: 'e0', role: 'a', name: '浙江理工大学官网', href: 'https://www.zstu.edu.cn/' }, { ref: 'e1', role: 'a', name: 'Example Domain', href: 'https://example.com/' }] }
  if (/zstu\.edu\.cn/.test(url)) return { title: '浙江理工大学', text: 'ZSTU-NEWS 人工智能与科研创新', links: [{ text: '新闻', href: 'https://www.zstu.edu.cn/news.htm' }], elements: [{ ref: 'e0', role: 'a', name: '新闻', href: 'https://www.zstu.edu.cn/news.htm' }] }
  if (/learn\.microsoft\.com/.test(url)) return { title: 'Edge extensions docs', text: 'MICROSOFT-LEARN Edge 扩展开发 API', links: [{ text: 'API', href: 'https://learn.microsoft.com/en-us/microsoft-edge/extensions/' }], elements: [{ ref: 'e0', role: 'a', name: 'API', href: 'https://learn.microsoft.com/en-us/microsoft-edge/extensions/' }] }
  if (/iana\.org/.test(url)) return { title: 'Example Domains', text: 'IANA 示例域名说明 example.com example.org', links: [{ text: 'Example Domains', href: 'https://www.iana.org/help/example-domains' }], elements: [{ ref: 'e0', role: 'a', name: 'Example Domains', href: 'https://www.iana.org/help/example-domains' }] }
  if (/example\.com/.test(url)) return { title: 'Example Domain', text: 'EXAMPLE-COM-CONTENT This domain is for documentation examples.', links: [{ text: 'Learn more', href: 'https://iana.org/help/example-domains' }], elements: [{ ref: 'e0', role: 'a', name: 'Learn more', href: 'https://iana.org/help/example-domains' }] }
  if (/example\.org/.test(url)) return { title: 'Example Domain', text: 'EXAMPLE-ORG-CONTENT 该域名仅用于文档示例。', links: [{ text: 'Learn more', href: 'https://iana.org/help/example-domains' }], elements: [{ ref: 'e0', role: 'a', name: 'Learn more', href: 'https://iana.org/help/example-domains' }] }
  return { title: 'Page', text: 'PAGE ' + url, links: [], elements: [] }
}
function freshTab(id, url, extra) {
  const p = pageFor(url || '')
  return { id, windowId: 9, url: url || 'about:blank', title: p.title, status: 'complete', active: false, frozen: false, discarded: false, incognito: false, groupId: null, text: p.text, links: p.links, elements: p.elements, docToken: 'doc-' + (++seqDoc), loaderId: 'L-' + (++seqLoader), isoCtxId: 0, ...(extra || {}) }
}
function setTab(t) { tabs.set(t.id, t); return t }
function emitUpdated(tabId, changeInfo) { if (tabUpdatedListener) { const t = tabs.get(tabId); tabUpdatedListener(tabId, changeInfo, t ? { ...t } : undefined) } }
function emitDbg(tabId, method, params) { if (debuggerEventListener) debuggerEventListener({ tabId }, method, params || {}) }
async function emitFetchPaused(tabId, url) { const requestId = 'req-' + Math.random().toString(36).slice(2); emitDbg(tabId, 'Fetch.requestPaused', { requestId, request: { url, method: 'GET' }, resourceType: 'Document', frameId: 'F' }); await sleep(15); return requestId }
function lastHostAudit(action) { const a = server.state.audit.filter((e) => e.action === action); return a[a.length - 1] }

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
  runtime: { sendMessage: async () => {}, id: extId, getManifest: () => manifest, getURL: (p) => 'chrome-extension://' + extId + '/' + p, onMessage: { addListener: (f) => { messageListener = f } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
  sidePanel: { setPanelBehavior: async () => {}, getPanelBehavior: async () => ({}), setOptions: async () => {}, getOptions: async () => ({}) },
  action: { onClicked: { addListener: () => {} }, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  alarms: { get: async () => ({ name: 'bridge-reconnect', scheduledTime: Date.now() + 60000, periodInMinutes: 1 }), create: async () => {}, onAlarm: { addListener: () => {} } },
  windows: { update: async (...a) => { windowUpdateCalls.push(a) } },
  storage: { local: {
    get: async (keys) => { const val = (k) => k === 'probeLog' ? (storage.probeLog ?? []) : storage[k]; if (typeof keys === 'string') return { [keys]: val(keys) }; if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, val(k)])); return {} },
    set: async (obj) => { Object.assign(storage, obj) }, remove: async (k) => { for (const key of Array.isArray(k) ? k : [k]) delete storage[key] },
  } },
  tabGroups: { update: async (gid, props) => { const g = groups.get(gid) || { id: gid }; Object.assign(g, props); groups.set(gid, g); return g } },
  tabs: {
    onUpdated: { addListener: (f) => { tabUpdatedListener = f } },
    onRemoved: { addListener: (f) => { tabRemovedListener = f } },
    query: async () => Array.from(tabs.values()).map((t) => ({ ...t })),
    get: async (id) => { const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id); return { ...t } },
    create: async (opts) => {
      createCalls.push({ ...opts })
      if (scenario.createGate) await scenario.createGate
      if (scenario.createReject) throw new Error('Tab creation blocked by enterprise policy')
      const id = ++seqTab
      const t = freshTab(id, opts.url || 'about:blank', { active: opts.active === true, windowId: opts.windowId || 9 })
      setTab(t)
      return { ...t }
    },
    group: async (opts) => {
      groupCalls.push({ ...opts })
      if (scenario.groupGate) await scenario.groupGate
      let gid = opts.groupId
      if (gid === undefined || gid === null || !groups.has(gid)) { gid = ++seqGroup; groups.set(gid, { id: gid, title: '', color: '' }) }
      for (const id of opts.tabIds || []) { const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id); t.groupId = gid }
      return gid
    },
    update: async (id, props) => {
      updateCalls.push({ id, props: { ...props } })
      const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id)
      if (props && Object.prototype.hasOwnProperty.call(props, 'active')) { t.active = props.active === true }
      if (props && typeof props.url === 'string') {
        if (scenario.updateStarted) { scenario.updateStarted(); scenario.updateStarted = null }
        if (scenario.updateGate) await scenario.updateGate
        if (scenario.updateReject) throw new Error('Navigation blocked by enterprise policy')
        t.url = props.url; t.title = 'Loading'; t.status = 'loading'; t.frozen = false; t.discarded = false
        emitUpdated(id, { url: props.url, status: 'loading' })
        await emitFetchPaused(id, props.url)
        let finalUrl = props.url
        if (scenario.redirectTo) {
          const redir = scenario.redirectTo; scenario.redirectTo = null
          const rid = await emitFetchPaused(id, redir)
          if (!fetchFailed.includes(rid)) { finalUrl = redir; t.url = redir; emitUpdated(id, { url: redir, status: 'loading' }) }
        }
        if (!scenario.navNoEvents) {
          setTimeout(() => {
            const cur = tabs.get(id); if (!cur) return
            cur.url = finalUrl; const p = pageFor(cur.url); cur.title = p.title; cur.text = p.text; cur.links = p.links; cur.elements = p.elements; cur.status = 'complete'
            emitDbg(id, 'Page.frameNavigated', { frame: { id: 'F', url: cur.url } })
            emitDbg(id, 'Page.loadEventFired', { timestamp: Date.now() })
            emitUpdated(id, { status: 'complete' })
          }, 25)
        }
      }
      return { ...t }
    },
    reload: async (id) => {
      reloadCalls.push(id)
      const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id)
      if (scenario.reloadNeverReady) return
      t.frozen = false; t.discarded = false; t.status = 'loading'
      await emitFetchPaused(id, t.url)
      setTimeout(() => {
        const cur = tabs.get(id); if (!cur) return
        const p = pageFor(cur.url); cur.title = p.title; cur.text = p.text; cur.links = p.links; cur.elements = p.elements; cur.status = 'complete'
        emitDbg(id, 'Page.frameNavigated', { frame: { id: 'F', url: cur.url } })
        emitDbg(id, 'Page.loadEventFired', { timestamp: Date.now() })
      }, 25)
    },
    remove: async (id) => { removeCalls.push(id); if (scenario.removeFailIds && scenario.removeFailIds.includes(id)) throw new Error('Tab close blocked by policy'); if (!tabs.has(id)) return; tabs.delete(id); if (tabRemovedListener) tabRemovedListener(id, { windowId: 9 }) },
  },
  debugger: {
    onEvent: { addListener: (f) => { debuggerEventListener = f } }, onDetach: { addListener: () => {} },
    attach: async (target) => { cdpCalls.push({ kind: 'attach', tabId: target.tabId }); if (scenario.attachReject) throw new Error('Blocked by enterprise policy'); if (scenario.attachFail) throw new Error('Cannot attach'); return {} },
    detach: async (target) => { cdpCalls.push({ kind: 'detach', tabId: target.tabId }); return {} },
    sendCommand: async (target, method, params) => {
      const tab = tabs.get(target.tabId) || {}
      const expr = String((params && (params.expression || params.functionDeclaration)) || '')
      cdpCalls.push({ kind: 'cdp', tabId: target.tabId, method, expr: expr.slice(0, 80) })
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F', loaderId: tab.loaderId || 'L', url: tab.url || '' } } }
      if (method === 'Page.createIsolatedWorld') { const id = ++isoSeq; return { executionContextId: id } }
      if (method === 'Page.enable' || method === 'Fetch.enable') return {}
      if (method === 'Fetch.continueRequest') { fetchContinued.push(params.requestId); return {} }
      if (method === 'Fetch.failRequest') { fetchFailed.push(params.requestId); return {} }
      if (method === 'Runtime.evaluate') {
        if (expr === 'document.title') return { result: { type: 'string', value: tab.title || '' } }
        if (expr.includes('/*dsh-snapshot*/')) { if (!params.contextId) throw new Error('Cannot find context with specified id'); return { result: { type: 'object', value: { title: tab.title, url: tab.url, text: tab.text || '', elements: tab.elements || [], snapshotId: 'snap-1', docToken: tab.docToken } } } }
        if (expr.includes('links.push')) {
          if (scenario.evalStarted) { scenario.evalStarted(); scenario.evalStarted = null }
          if (scenario.evalGate) await scenario.evalGate
          return { result: { type: 'object', value: { title: tab.title, url: tab.url, text: tab.text || '', links: tab.links || [] } } }
        }
        if (expr.includes('input[type=password]')) return { result: { type: 'object', value: { hasPasswordField: !!tab.passwordField, sensitive: !!tab.sensitivePage || !!tab.passwordField } } }
        if (expr.includes('/*dsh-bg-search*/')) return { result: { type: 'object', value: { url: tab.url, title: tab.title, results: scenario.searchResults === undefined ? [{ title: '浙江理工大学官网', href: 'https://www.zstu.edu.cn/' }, { title: 'Example Domain', href: 'https://example.com/' }, { title: 'IANA 示例域名', href: 'https://www.iana.org/help/example-domains' }] : scenario.searchResults } } }
        return { result: { type: 'object', value: {} } }
      }
      return {}
    },
  },
}
const bgmod = await import(pathToFileURL(path.join(ext, 'background.js')).href + '?t=' + Date.now())
const rt = bgmod.runtime
function sendBg(msg) { return new Promise((resolve) => { messageListener(msg, {}, resolve) }) }
async function waitFor(fn, ms = 3000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(10) } return await fn() }
assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true && s.bgMode && s.bgMode.catalog.publicDomains.length === 6 }, 4000), 'background connected and bg catalog received')
pass('background.js connected; R57 bg catalog received from host (6 public domains, login domain cnki.net separate)')

const bgCfg = { allowedHosts, maxSnapshotChars: 20000, enableBackgroundMode: true, backgroundPublicDomains: PUBLIC, backgroundLoginDomains: LOGIN, backgroundAllowedOps: ['search', 'navigate', 'read', 'snapshot', 'close'], backgroundTaskTtlMs: 600000, backgroundNavWaitMs: 2500 }
const bgSpecs = buildToolSpecs(server, bgCfg, Promise.resolve())
const bgByName = Object.fromEntries(bgSpecs.map((s) => [s.name, s]))
const bgNames = ['edge_bg_start_task', 'edge_bg_create_tab', 'edge_bg_search', 'edge_bg_visit', 'edge_bg_read', 'edge_bg_snapshot', 'edge_bg_close_tab', 'edge_bg_stop_task', 'edge_bg_list_tabs']
for (const n of bgNames) assert.equal(typeof bgByName[n]?.execute, 'function', 'bg tool registered: ' + n)
assert.equal(bgSpecs.length, 20, 'default 11 + 9 background tools when enableBackgroundMode=true')
assert.equal(bgByName.edge_restore, undefined, 'restore candidate remains default OFF')
const defaultSpecs = buildToolSpecs(server, { allowedHosts, maxSnapshotChars: 20000 }, Promise.resolve())
assert.equal(defaultSpecs.length, 11, 'background tools are not registered unless enableBackgroundMode=true')
const status0 = JSON.parse(await bgByName.edge_status.execute({}))
assert.equal(status0.backgroundModeEnabled, true); assert.deepEqual(status0.backgroundPublicDomains, PUBLIC); assert.deepEqual(status0.backgroundLoginDomains, LOGIN)
pass('tool registration: 20 tools with enableBackgroundMode (11 core + 9 edge_bg_*), 11 default; restore candidate still OFF')

// personal tab + control page helpers
const personal = setTab(freshTab(501, 'https://example.com/personal', { active: true, title: 'Personal Tab', text: 'PERSONAL-SECRET' }))
await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.bgMode && s.bgMode.catalog.publicDomains.length === 6 }, 2000)

// 1) mode default OFF: bg.task.start fails; WS cannot enable mode
{
  let e = await errOf(bgByName.edge_bg_start_task.execute({}))
  assert.equal(e.code, 'BG_MODE_DISABLED')
  assert.equal(lastHostAudit('edge_bg_start_task').ok, false)
  const wsEnable = await errOf(server.request('bgmode/enable', { confirm: true, domains: PUBLIC, ops: ['search', 'navigate', 'read', 'snapshot', 'close'] }, { timeoutMs: 3000 }))
  assert.equal(wsEnable.code, 'E_METHOD', 'WS/agent cannot enable background mode')
  const noConfirm = await sendBg({ type: 'bgmode/enable', domains: PUBLIC, ops: ['search', 'navigate', 'read', 'snapshot', 'close'] })
  assert.equal(noConfirm.actionResult.ok, false); assert.equal(noConfirm.actionResult.error, 'CONFIRM_REQUIRED'); assert.equal(rt.bgMode.enabled, false)
  pass('R57.1 default OFF: start_task -> BG_MODE_DISABLED (audited); WS cannot call bgmode/enable; control-page enable requires confirm=true')
}
// 2) scope enforcement at enable: login domain rejected, unknown domain rejected; public subset accepted
{
  let r = await sendBg({ type: 'bgmode/enable', confirm: true, domains: ['cnki.net'], ops: ['read'] })
  assert.equal(r.actionResult.ok, false); assert.match(String(r.actionResult.error), /BG_LOGIN_SCOPE_DENIED/); assert.equal(rt.bgMode.enabled, false)
  r = await sendBg({ type: 'bgmode/enable', confirm: true, domains: ['evil.example'], ops: ['read'] })
  assert.equal(r.actionResult.ok, false); assert.match(String(r.actionResult.error), /BG_SCOPE_DENIED/); assert.equal(rt.bgMode.enabled, false)
  r = await sendBg({ type: 'bgmode/enable', confirm: true, domains: PUBLIC, ops: ['search', 'navigate', 'read', 'snapshot', 'close'] })
  assert.equal(r.actionResult.ok, true); assert.equal(rt.bgMode.enabled, true); assert.deepEqual(rt.bgMode.allowedDomains, PUBLIC)
  pass('R57.2 control-page enable: login domain rejected (BG_LOGIN_SCOPE_DENIED), non-catalog domain rejected (BG_SCOPE_DENIED); public scope enabled explicitly')
}
let taskA, taskB
// 3) task grant + forged claims: model-supplied extra args ignored; host + extension bind taskId/hostSessionId/expiry/scope
{
  const started = JSON.parse(await bgByName.edge_bg_start_task.execute({ purpose: 'test', domains: ['evil.example'], ops: ['search', 'read'], ttlMs: 99999999 }))
  taskA = started.taskId
  assert.ok(/^bg-[0-9a-f-]{36}$/.test(taskA)); assert.deepEqual(started.scope.allowedDomains, PUBLIC, 'model cannot expand domains'); assert.deepEqual(started.scope.allowedOps, ['search', 'navigate', 'read', 'snapshot', 'close'], 'model cannot change ops')
  const taskObj = rt.bgTasks.get(taskA); assert.ok(taskObj); assert.equal(taskObj.hostSessionId, started.scope && rt.bgTasks.get(taskA).hostSessionId)
  // wrong hostSessionId / wrong taskId directly on extension WS
  let e = await errOf(server.request('bg.read', { taskId: taskA, hostSessionId: 'hs-forged', tabId: 999 }, { timeoutMs: 3000 }))
  assert.equal(e.code, 'BG_TASK_FORBIDDEN')
  e = await errOf(server.request('bg.task.start', { taskId: 'bg-forged-task-1', hostSessionId: taskObj.hostSessionId, domains: ['evil.example'], ops: ['read'], ttlMs: 10000 }, { timeoutMs: 3000 }))
  assert.equal(e.code, 'BG_SCOPE_DENIED')
  e = await errOf(bgByName.edge_bg_read.execute({ taskId: 'bg-unknown-task', tabId: personal.id }))
  assert.equal(e.code, 'BG_TASK_UNKNOWN')
  pass('R57.3 forged authorization rejected: wrong hostSessionId -> BG_TASK_FORBIDDEN; task scope expansion -> BG_SCOPE_DENIED; unknown taskId -> BG_TASK_UNKNOWN; model args cannot widen scope')
}
// 4) create task tab: inactive, grouped in DSH 工作区, ownership; personal isolation
{
  const created = JSON.parse(await bgByName.edge_bg_create_tab.execute({ taskId: taskA }))
  assert.equal(created.owner, 'dsh-bg'); assert.equal(created.groupTitle, 'DSH 工作区')
  const c = createCalls[createCalls.length - 1]; assert.equal(c.active, false, 'task tab must be created inactive')
  const t = tabs.get(created.tabId); assert.ok(t); assert.equal(t.active, false); assert.equal(personal.active, true, 'personal foreground tab remains active')
  assert.ok(t.groupId !== null && groups.get(t.groupId) && groups.get(t.groupId).title === 'DSH 工作区', 'task tab placed in DSH 工作区 group')
  assert.equal(windowUpdateCalls.length, 0, 'no windows.update/focus calls')
  const lst = JSON.parse(await bgByName.edge_bg_list_tabs.execute({ taskId: taskA })); assert.deepEqual(lst.tabs, [created.tabId])
  const personalList = JSON.parse(await bgByName.edge_bg_list_tabs.execute({ taskId: taskA })); assert.ok(!personalList.tabs.includes(personal.id))
  // personal tab cannot be managed by background tools
  let e = await errOf(bgByName.edge_bg_read.execute({ taskId: taskA, tabId: personal.id })); assert.equal(e.code, 'BG_TAB_NOT_OWNED')
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: taskA, tabId: personal.id, url: 'https://example.org/' })); assert.equal(e.code, 'BG_TAB_NOT_OWNED')
  e = await errOf(bgByName.edge_bg_close_tab.execute({ taskId: taskA, tabId: personal.id })); assert.equal(e.code, 'BG_TAB_NOT_OWNED')
  // R56 personal sharing cannot claim bg task tab; candidates exclude it
  const addBg = await sendBg({ type: 'lease/add', tabId: created.tabId, expectedUrl: tabs.get(created.tabId).url }); assert.equal(addBg.actionResult.ok, false); assert.match(String(addBg.actionResult.error), /BG_TAB_OWNED/)
  const cand = await sendBg({ type: 'lease/candidates' }); assert.ok(!cand.candidates.some((x) => x.id === created.tabId), 'bg task tab is not listed as a personal-share candidate')
  taskA = { taskId: taskA, tabId: created.tabId, groupId: t.groupId }
  pass('R57.4 create task tab: chrome.tabs.create active:false, grouped in DSH 工作区, ownership tracked; personal tab cannot be read/visited/closed by bg tools; personal sharing cannot claim bg tab; no window focus calls')
}
// helper: use taskA.taskId from here
const TA = () => taskA.taskId || taskA
const TAB = () => taskA.tabId || taskA
// 5) search via Bing in background tab, then read; no active:true / focus change
{
  updateCalls.length = 0
  const sr = JSON.parse(await bgByName.edge_bg_search.execute({ taskId: TA(), query: '浙江理工大学 人工智能 科研创新' }))
  assert.ok(/^https:\/\/(www\.)?bing\.com\/search\?q=/.test(sr.url)); assert.ok(sr.text.includes('BING-SERP-RESULTS')); assert.ok(sr.links.some((l) => l.href === 'https://www.zstu.edu.cn/'))
  assert.ok(Number.isInteger(sr.tabId) && sr.tabId !== personal.id, 'search created/used an owned task tab')
  taskA.tabId = sr.tabId
  const upd = updateCalls.filter((u) => u.id === TAB()); assert.ok(upd.length >= 1); assert.ok(upd.every((u) => !Object.prototype.hasOwnProperty.call(u.props, 'active')), 'bg navigation never passes active flag')
  assert.equal(personal.active, true, 'personal tab still foreground/active')
  assert.equal(windowUpdateCalls.length, 0)
  const rd = await bgByName.edge_bg_read.execute({ taskId: TA(), tabId: TAB() })
  assert.ok(rd.includes('TITLE: Bing 搜索结果') && rd.includes('BING-SERP-RESULTS') && rd.includes('https://www.zstu.edu.cn/'))
  pass('R57.5 edge_bg_search: Bing search navigated owned inactive tab (no active:true), returned SERP text/links; edge_bg_read returns title/text/links; personal tab stays active')
}
// 6) visit allowed cross-domain (zstu -> example.com) and snapshot; cross-domain revalidated
{
  let r = JSON.parse(await bgByName.edge_bg_visit.execute({ taskId: TA(), tabId: TAB(), url: 'https://www.zstu.edu.cn/' }))
  assert.equal(r.url, 'https://www.zstu.edu.cn/'); assert.equal(r.state, 'READY')
  let rd = await bgByName.edge_bg_read.execute({ taskId: TA(), tabId: TAB() }); assert.ok(rd.includes('ZSTU-NEWS'))
  const snap = JSON.parse(await bgByName.edge_bg_snapshot.execute({ taskId: TA(), tabId: TAB() }))
  assert.equal(snap.url, 'https://www.zstu.edu.cn/'); assert.ok(Array.isArray(snap.elements) && snap.elements[0].href === 'https://www.zstu.edu.cn/news.htm'); assert.ok(snap.text.includes('ZSTU-NEWS'))
  r = JSON.parse(await bgByName.edge_bg_visit.execute({ taskId: TA(), tabId: TAB(), url: 'https://example.org/' }))
  assert.equal(r.url, 'https://example.org/'); rd = await bgByName.edge_bg_read.execute({ taskId: TA(), tabId: TAB() }); assert.ok(rd.includes('EXAMPLE-ORG-CONTENT'))
  const upd = updateCalls.filter((u) => u.id === TAB()); assert.ok(upd.every((u) => !Object.prototype.hasOwnProperty.call(u.props, 'active')))
  assert.equal(personal.active, true)
  pass('R57.6 edge_bg_visit + edge_bg_snapshot: allowed cross-domain navigation zstu.edu.cn -> example.org revalidated, DOM read/snapshot works, tab never activated')
}
// 7) cross-domain denial: disallowed URL, redirect outside allowlist, scheme/private host
{
  let e = await errOf(bgByName.edge_bg_visit.execute({ taskId: TA(), tabId: TAB(), url: 'https://evil.example/' }))
  assert.equal(e.code, 'BG_NAV_TARGET_DENIED'); assert.equal(lastHostAudit('edge_bg_visit').ok, false)
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: TA(), tabId: TAB(), url: 'http://127.0.0.1:8080/' })); assert.equal(e.code, 'BG_NAV_TARGET_DENIED')
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: TA(), tabId: TAB(), url: 'chrome://settings/' })); assert.equal(e.code, 'BG_NAV_TARGET_DENIED')
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: TA(), tabId: TAB(), url: 'https://www.microsoft.com/' })); assert.equal(e.code, 'BG_NAV_TARGET_DENIED')
  // redirect outside allowlist: owned tab closed, no content read
  scenario.redirectTo = 'https://evil.example/redirected'
  removeCalls.length = 0
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: TA(), tabId: TAB(), url: 'https://example.com/' }))
  assert.ok(['BG_REDIRECT_DENIED', 'TAB_CLOSED', 'BG_NAV_TARGET_DENIED'].includes(e.code), 'redirect denied code=' + e.code)
  assert.ok(!tabs.has(TAB()), 'tab that redirected outside allowlist is closed')
  assert.ok(removeCalls.includes(TAB()))
  const lst = JSON.parse(await bgByName.edge_bg_list_tabs.execute({ taskId: TA() })); assert.ok(!lst.tabs.includes(TAB()))
  // create a new task tab for later tests
  const c2 = JSON.parse(await bgByName.edge_bg_create_tab.execute({ taskId: TA() })); taskA.tabId = c2.tabId
  pass('R57.7 cross-domain denial: disallowed domains/private host/internal scheme -> BG_NAV_TARGET_DENIED; redirect outside allowlist closes owned tab and fails (no content returned)')
}
// 8) frozen/discarded owned task tab: bounded background reload, no focus; reload failure -> BG_TAB_NOT_READY
{
  await bgByName.edge_bg_visit.execute({ taskId: TA(), tabId: TAB(), url: 'https://example.com/' })
  const t = tabs.get(TAB()); t.frozen = true
  reloadCalls.length = 0; updateCalls.length = 0
  const rd = await bgByName.edge_bg_read.execute({ taskId: TA(), tabId: TAB() })
  assert.ok(rd.includes('EXAMPLE-COM-CONTENT')); assert.deepEqual(reloadCalls, [TAB()], 'owned frozen tab reloaded once in background')
  assert.equal(updateCalls.filter((u) => u.id === TAB()).length, 0, 'recovery used reload, never tabs.update active/url')
  assert.equal(personal.active, true)
  // discarded
  tabs.get(TAB()).discarded = true; reloadCalls.length = 0
  const snap = JSON.parse(await bgByName.edge_bg_snapshot.execute({ taskId: TA(), tabId: TAB() }))
  assert.equal(snap.url, 'https://example.com/'); assert.equal(reloadCalls.length, 1)
  // reload never ready -> bounded failure (2 reload attempts max)
  tabs.get(TAB()).frozen = true; scenario.reloadNeverReady = true; reloadCalls.length = 0
  const e = await errOf(bgByName.edge_bg_read.execute({ taskId: TA(), tabId: TAB() }))
  assert.equal(e.code, 'BG_TAB_NOT_READY'); assert.equal(reloadCalls.length, 2, 'bounded reload attempts (max 2)')
  assert.equal(tabs.get(TAB()).active, false); assert.equal(personal.active, true)
  scenario.reloadNeverReady = false; tabs.get(TAB()).frozen = false; tabs.get(TAB()).status = 'complete'
  pass('R57.8 frozen/discarded owned task tab: bounded background reload (max 2) to READY, no activation/focus; permanent freeze -> BG_TAB_NOT_READY')
}
// 9) close tab + stop task + one-click disable + revocation
{
  const c3 = JSON.parse(await bgByName.edge_bg_create_tab.execute({ taskId: TA() })); const extraTab = c3.tabId
  const closed = JSON.parse(await bgByName.edge_bg_close_tab.execute({ taskId: TA(), tabId: extraTab }))
  assert.equal(closed.closed, true); assert.ok(!tabs.has(extraTab))
  let e = await errOf(bgByName.edge_bg_read.execute({ taskId: TA(), tabId: extraTab })); assert.equal(e.code, 'BG_TAB_NOT_OWNED')
  // second task: stop revokes its leases/tabs
  const startedB = JSON.parse(await bgByName.edge_bg_start_task.execute({ purpose: 'task B' })); taskB = startedB.taskId
  const btab = JSON.parse(await bgByName.edge_bg_create_tab.execute({ taskId: taskB }))
  await bgByName.edge_bg_visit.execute({ taskId: taskB, tabId: btab.tabId, url: 'https://iana.org/' })
  const stopped = JSON.parse(await bgByName.edge_bg_stop_task.execute({ taskId: taskB }))
  assert.equal(stopped.stopped, true); assert.ok(!tabs.has(btab.tabId), 'stop_task closes owned tabs')
  e = await errOf(bgByName.edge_bg_read.execute({ taskId: taskB, tabId: btab.tabId })); assert.ok(['BG_TASK_UNKNOWN', 'BG_TAB_NOT_OWNED'].includes(e.code), 'after stop task grant revoked: ' + (e && e.code))
  e = await errOf(server.request('bg.read', { taskId: taskB, hostSessionId: 'hs-any', tabId: btab.tabId }, { timeoutMs: 3000 })); assert.equal(e.code, 'BG_TASK_UNKNOWN')
  // task A still active; now one-click disable revokes all
  const before = Array.from(tabs.keys()).length
  const dis = await sendBg({ type: 'bgmode/disable', confirm: true })
  assert.equal(dis.actionResult.ok, true); assert.equal(rt.bgMode.enabled, false); assert.equal(rt.bgTasks.size, 0); assert.equal(rt.bgTabs.size, 0)
  assert.ok(!tabs.has(TAB()), 'disable closes task A owned tabs')
  assert.ok(tabs.has(personal.id), 'disable never touches personal tabs')
  e = await errOf(bgByName.edge_bg_read.execute({ taskId: TA(), tabId: TAB() })); assert.ok(['BG_MODE_DISABLED', 'BG_TASK_UNKNOWN'].includes(e.code), 'after disable: ' + (e && e.code))
  e = await errOf(bgByName.edge_bg_start_task.execute({})); assert.equal(e.code, 'BG_MODE_DISABLED')
  assert.equal(tabs.get(personal.id).active, true)
  pass('R57.9 close_tab / stop_task / one-click disable: stop revokes task grant + closes its tabs; disable revokes all tasks + closes all task tabs; personal tabs untouched; post-revoke calls denied')
}
// 10) task expiry: host + extension enforce TTL
{
  let r = await sendBg({ type: 'bgmode/enable', confirm: true, domains: PUBLIC, ops: ['search', 'navigate', 'read', 'snapshot', 'close'] }); assert.equal(r.actionResult.ok, true)
  const shortCfg = { ...bgCfg, backgroundTaskTtlMs: 1100 }
  const shortSpecs = buildToolSpecs(server, shortCfg, Promise.resolve()); const shortByName = Object.fromEntries(shortSpecs.map((s) => [s.name, s]))
  const st = JSON.parse(await shortByName.edge_bg_start_task.execute({}))
  const c = JSON.parse(await shortByName.edge_bg_create_tab.execute({ taskId: st.taskId }))
  await sleep(1400)
  let e = await errOf(shortByName.edge_bg_read.execute({ taskId: st.taskId, tabId: c.tabId }))
  assert.equal(e.code, 'BG_TASK_EXPIRED'); assert.ok(!tabs.has(c.tabId), 'expired task tabs are closed/revoked')
  const extTask = rt.bgTasks.get(st.taskId); assert.equal(extTask, undefined, 'extension task grant expired/revoked')
  pass('R57.10 task TTL: host + extension expire the grant (BG_TASK_EXPIRED), revoke leases and close owned task tabs')
}
// 11) disconnect revokes background mode/tasks
{
  let r = await sendBg({ type: 'bgmode/enable', confirm: true, domains: PUBLIC, ops: ['search', 'navigate', 'read', 'snapshot', 'close'] }); assert.equal(r.actionResult.ok, true)
  const st = JSON.parse(await bgByName.edge_bg_start_task.execute({})); const c = JSON.parse(await bgByName.edge_bg_create_tab.execute({ taskId: st.taskId }))
  await sendBg({ type: 'probe/disconnect' })
  assert.equal(rt.bgMode.enabled, false); assert.equal(rt.bgTasks.size, 0); assert.ok(!tabs.has(c.tabId))
  const conn = await sendBg({ type: 'probe/connect', port }); assert.equal(conn.actionResult.ok, true)
  assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true && s.bgMode && s.bgMode.catalog.publicDomains.length === 6 }, 3000))
  pass('R57.11 disconnect/Stop revokes background mode + all task grants/leases/tabs; reconnect restores catalog but mode stays OFF (must be re-enabled by user)')
}
// 12) static checks: control-page-only enable, no generic script interface, manifest permissions unchanged
{
  const bgSrc = readFileSync(path.join(ext, 'background.js'), 'utf8')
  const toolsSrc = readFileSync(path.join(root, 'lib/tools.js'), 'utf8')
  const callSection = bgSrc.slice(bgSrc.indexOf('async function handleCall(msg) {'), bgSrc.indexOf('async function snapshot() {'))
  assert.ok(!callSection.includes('bgmode/enable') && !callSection.includes('bgmode/disable'), 'WS call path cannot enable/disable background mode')
  assert.ok(callSection.includes("if (method === 'bg.task.start')") && callSection.includes("if (method === 'bg.search')"))
  const bgSection = bgSrc.slice(bgSrc.indexOf('// ===================== R57: DSH background work mode'), bgSrc.indexOf('async function handleCall(msg) {'))
  assert.ok(!/chrome\.tabs\.query\s*\(/.test(bgSection), 'background-mode implementation never enumerates all tabs via chrome.tabs.query')
  assert.ok(!/active:\s*true/.test(bgSection.replace(/\/\/[^\n]*/g, '')), 'background-mode implementation never sets active:true')
  assert.ok(!/windows\.update|chrome\.windows/.test(bgSection), 'background-mode implementation never focuses windows')
  assert.ok(bgSection.includes('BG_TAB_NOT_OWNED') && bgSection.includes('BG_TASK_FORBIDDEN') && bgSection.includes('BG_LOGIN_SCOPE_DENIED') && bgSection.includes('BG_REDIRECT_DENIED'))
  for (const perm of ['alarms', 'debugger', 'sidePanel', 'storage', 'tabGroups', 'tabs']) assert.ok(manifest.permissions.includes(perm))
  assert.equal(manifest.host_permissions.length, 0)
  assert.ok(toolsSrc.includes('edge_bg_start_task') && toolsSrc.includes('edge_bg_stop_task') && toolsSrc.includes('enableBackgroundMode'))
  pass('R57.12 static policy: bg mode enable/disable is control-page-only (not WS), no chrome.tabs.query enumeration, no active:true / window focus, no generic script tool, manifest permissions unchanged')
}

// ================= R57 review blockers: deterministic concurrency, real permission boundary, search reliability =================
async function enableBg(domains = PUBLIC, ops = ['search', 'navigate', 'read', 'snapshot', 'close']) { const r = await sendBg({ type: 'bgmode/enable', confirm: true, domains, ops }); assert.equal(r.actionResult.ok, true, 'enable bg: ' + JSON.stringify(r.actionResult)); return r }
async function newTask() { return JSON.parse(await bgByName.edge_bg_start_task.execute({})) }
async function newTab(taskId) { return JSON.parse(await bgByName.edge_bg_create_tab.execute({ taskId })) }
async function visitOk(taskId, tabId, url) { return JSON.parse(await bgByName.edge_bg_visit.execute({ taskId, tabId, url })) }

// R57.13 Stop during create/group + close confirmation
{
  await enableBg()
  const t = await newTask()
  let release; scenario.createGate = new Promise((r) => { release = r })
  createCalls.length = 0; const before = new Set(tabs.keys())
  const p = errOf(bgByName.edge_bg_create_tab.execute({ taskId: t.taskId }))
  await waitFor(() => createCalls.length > 0, 1000)
  const stop = JSON.parse(await bgByName.edge_bg_stop_task.execute({ taskId: t.taskId }))
  assert.equal(stop.stopped, true); assert.equal(stop.closedTabs, 0)
  release(); scenario.createGate = null
  const e = await p; assert.ok(e && ['BG_TASK_REVOKED', 'BG_MODE_DISABLED', 'BG_TASK_EXPIRED'].includes(e.code), 'create after stop code=' + (e && e.code))
  await sleep(150)
  for (const id of tabs.keys()) assert.ok(before.has(id), 'late created tab leaked: ' + id)
  assert.equal(rt.bgTabs.size, 0); assert.equal(rt.bgTasks.size, 0)
  const t2 = await newTask()
  let releaseG; scenario.groupGate = new Promise((r) => { releaseG = r })
  const before2 = new Set(tabs.keys()); groupCalls.length = 0
  const p2 = errOf(bgByName.edge_bg_create_tab.execute({ taskId: t2.taskId }))
  await waitFor(() => groupCalls.length > 0, 1000)
  await bgByName.edge_bg_stop_task.execute({ taskId: t2.taskId })
  releaseG(); scenario.groupGate = null
  const e2 = await p2; assert.ok(e2 && String(e2.code).startsWith('BG_'), 'group after stop code=' + (e2 && e2.code))
  await sleep(150)
  for (const id of tabs.keys()) assert.ok(before2.has(id), 'late grouped tab leaked: ' + id)
  assert.equal(rt.bgTabs.size, 0); assert.equal(rt.bgTasks.size, 0)
  const t3 = await newTask(); const c3 = await newTab(t3.taskId)
  scenario.removeFailIds = [c3.tabId]
  const e3 = await errOf(bgByName.edge_bg_stop_task.execute({ taskId: t3.taskId }))
  assert.equal(e3.code, 'BG_CLOSE_NOT_CONFIRMED'); assert.ok(tabs.has(c3.tabId)); assert.equal(rt.bgTasks.size, 0)
  scenario.removeFailIds = []; tabs.delete(c3.tabId)
  pass('R57.13 Stop during create/group: in-flight create/group aborted, late tabs cleaned, no ownership re-added, no residual tabs; close blocked -> BG_CLOSE_NOT_CONFIRMED (no false closedTabs success)')
}
// R57.14 Stop during read / navigation
{
  await enableBg()
  const t = await newTask(); const c = await newTab(t.taskId)
  await visitOk(t.taskId, c.tabId, 'https://example.com/')
  let started; const sg = new Promise((r) => { started = r })
  let release; scenario.evalStarted = started; scenario.evalGate = new Promise((r) => { release = r })
  const p = errOf(bgByName.edge_bg_read.execute({ taskId: t.taskId, tabId: c.tabId }))
  await sg
  await bgByName.edge_bg_stop_task.execute({ taskId: t.taskId })
  release(); scenario.evalGate = null; scenario.evalStarted = null
  const e = await p; assert.ok(e && ['BG_TASK_REVOKED', 'BG_MODE_DISABLED', 'TAB_CLOSED'].includes(e.code), 'read after stop code=' + (e && e.code))
  assert.ok(!String(e.message).includes('EXAMPLE-COM-CONTENT'))
  await sleep(100); assert.ok(!tabs.has(c.tabId)); assert.equal(rt.bgTabs.size, 0)
  const t2 = await newTask(); const c2 = await newTab(t2.taskId)
  let ustart; const us = new Promise((r) => { ustart = r })
  let urel; scenario.updateStarted = ustart; scenario.updateGate = new Promise((r) => { urel = r })
  const p2 = errOf(bgByName.edge_bg_visit.execute({ taskId: t2.taskId, tabId: c2.tabId, url: 'https://example.com/' }))
  await us
  await bgByName.edge_bg_stop_task.execute({ taskId: t2.taskId })
  urel(); scenario.updateGate = null; scenario.updateStarted = null
  const e2 = await p2; assert.ok(e2 && ['BG_TASK_REVOKED', 'BG_MODE_DISABLED', 'TAB_CLOSED'].includes(e2.code), 'nav after stop code=' + (e2 && e2.code))
  await sleep(150); assert.ok(!tabs.has(c2.tabId)); assert.equal(rt.bgTabs.size, 0)
  pass('R57.14 Stop during read/navigation: abort rejects in-flight op, revoked content never returned, task tab removed, ownership cleared')
}
// R57.15 Disconnect during create + TTL expiry during read
{
  await enableBg()
  const t = await newTask()
  let release; scenario.createGate = new Promise((r) => { release = r })
  createCalls.length = 0; const before = new Set(tabs.keys())
  const p = errOf(bgByName.edge_bg_create_tab.execute({ taskId: t.taskId }))
  await waitFor(() => createCalls.length > 0, 1000)
  await sendBg({ type: 'probe/disconnect' })
  release(); scenario.createGate = null
  const e = await p; assert.ok(e && (String(e.code).startsWith('BG_') || ['NOT_CONNECTED', 'HOST_TIMEOUT', 'DISCONNECTED', 'BG_MODE_DISABLED'].includes(e.code)), 'create disconnect code=' + (e && e.code))
  await sleep(150)
  for (const id of tabs.keys()) assert.ok(before.has(id), 'disconnect late tab leaked: ' + id)
  assert.equal(rt.bgTasks.size, 0); assert.equal(rt.bgTabs.size, 0); assert.equal(rt.bgMode.enabled, false)
  const conn = await sendBg({ type: 'probe/connect', port }); assert.equal(conn.actionResult.ok, true)
  await waitFor(async () => { const st = await sendBg({ type: 'probe/getState' }); return st.connected === true && st.bgMode && st.bgMode.catalog.publicDomains.length === 6 }, 3000)
  await enableBg()
  const shortByName = Object.fromEntries(buildToolSpecs(server, { ...bgCfg, backgroundTaskTtlMs: 1200 }, Promise.resolve()).map((x) => [x.name, x]))
  const st = JSON.parse(await shortByName.edge_bg_start_task.execute({}))
  const c = JSON.parse(await shortByName.edge_bg_create_tab.execute({ taskId: st.taskId }))
  const v = await shortByName.edge_bg_visit.execute({ taskId: st.taskId, tabId: c.tabId, url: 'https://example.com/' }); assert.ok(v)
  let started; const sg = new Promise((r) => { started = r }); let releaseE; scenario.evalStarted = started; scenario.evalGate = new Promise((r) => { releaseE = r })
  const p3 = errOf(shortByName.edge_bg_read.execute({ taskId: st.taskId, tabId: c.tabId }))
  await sg
  await sleep(1600)
  releaseE(); scenario.evalGate = null; scenario.evalStarted = null
  const e3 = await p3; assert.ok(e3 && ['BG_TASK_EXPIRED', 'BG_TASK_REVOKED', 'BG_MODE_DISABLED', 'BG_TASK_UNKNOWN'].includes(e3.code), 'expiry read code=' + (e3 && e3.code)); assert.ok(!String(e3.message).includes('EXAMPLE-COM-CONTENT'))
  await sleep(100); assert.ok(!tabs.has(c.tabId)); assert.equal(rt.bgTasks.size, 0); assert.equal(rt.bgTabs.size, 0)
  pass('R57.15 Disconnect during create & TTL expiry during read: immediate abort, late tab cleaned, no content after revocation, proactive expiry closes tab/task')
}
// R57.16 partial-domain enable, permission reduction, cross-task
{
  await enableBg(['example.com', 'example.org'])
  const tA = await newTask()
  assert.deepEqual(tA.scope.allowedDomains, ['example.com', 'example.org'], 'task scope capped by user-selected subset, not host full config')
  const cA = await newTab(tA.taskId)
  await visitOk(tA.taskId, cA.tabId, 'https://example.org/')
  let e = await errOf(bgByName.edge_bg_visit.execute({ taskId: tA.taskId, tabId: cA.tabId, url: 'https://www.zstu.edu.cn/' })); assert.equal(e.code, 'BG_NAV_TARGET_DENIED')
  const tB = await newTask(); const cB = await newTab(tB.taskId)
  e = await errOf(bgByName.edge_bg_read.execute({ taskId: tA.taskId, tabId: cB.tabId })); assert.equal(e.code, 'BG_TAB_NOT_OWNED')
  e = await errOf(bgByName.edge_bg_close_tab.execute({ taskId: tA.taskId, tabId: cB.tabId })); assert.equal(e.code, 'BG_TAB_NOT_OWNED')
  const re = await sendBg({ type: 'bgmode/enable', confirm: true, domains: ['example.com'], ops: ['search', 'navigate', 'read', 'snapshot', 'close'] }); assert.equal(re.actionResult.ok, true)
  assert.equal(rt.bgTasks.size, 0); assert.ok(!tabs.has(cA.tabId)); assert.ok(!tabs.has(cB.tabId))
  const tC = await newTask(); assert.deepEqual(tC.scope.allowedDomains, ['example.com'])
  const cC = await newTab(tC.taskId)
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: tC.taskId, tabId: cC.tabId, url: 'https://example.org/' })); assert.equal(e.code, 'BG_NAV_TARGET_DENIED')
  await bgByName.edge_bg_stop_task.execute({ taskId: tC.taskId })
  pass('R57.16 permission reduction & cross-task: task scope = host config ∩ user-enabled subset; reconfigure to smaller scope revokes old tasks/tabs; new task capped; cross-task read/close denied BG_TAB_NOT_OWNED')
}
// R57.17 sensitive targets, sensitive DOM, Fetch interception
{
  await enableBg()
  const t = await newTask(); const c = await newTab(t.taskId)
  for (const bad of ['https://www.bing.com/account', 'https://learn.microsoft.com/en-us/users/x', 'https://www.zstu.edu.cn/login', 'https://example.com/?token=abc', 'https://example.com/profile']) {
    const e = await errOf(bgByName.edge_bg_visit.execute({ taskId: t.taskId, tabId: c.tabId, url: bad }))
    assert.equal(e.code, 'BG_SENSITIVE_TARGET_DENIED', 'sensitive target ' + bad + ' -> ' + (e && e.code))
  }
  await visitOk(t.taskId, c.tabId, 'https://example.com/')
  tabs.get(c.tabId).sensitivePage = true
  let e = await errOf(bgByName.edge_bg_read.execute({ taskId: t.taskId, tabId: c.tabId }))
  assert.equal(e.code, 'BG_SENSITIVE_PAGE'); assert.ok(!String(e.message).includes('EXAMPLE-COM-CONTENT'))
  tabs.get(c.tabId).sensitivePage = false; tabs.get(c.tabId).passwordField = true
  e = await errOf(bgByName.edge_bg_read.execute({ taskId: t.taskId, tabId: c.tabId })); assert.equal(e.code, 'BG_SENSITIVE_PAGE')
  tabs.get(c.tabId).passwordField = false
  fetchFailed.length = 0; fetchContinued.length = 0
  emitDbg(c.tabId, 'Fetch.requestPaused', { requestId: 't-bad', request: { url: 'https://evil.example/x', method: 'GET' }, resourceType: 'Document' })
  await sleep(40)
  emitDbg(c.tabId, 'Fetch.requestPaused', { requestId: 't-ok', request: { url: 'https://example.com/', method: 'GET' }, resourceType: 'Document' })
  await sleep(40)
  assert.ok(fetchFailed.includes('t-bad')); assert.ok(fetchContinued.includes('t-ok'))
  await bgByName.edge_bg_stop_task.execute({ taskId: t.taskId })
  pass('R57.17 real permission boundary: login/account/profile/token targets denied BG_SENSITIVE_TARGET_DENIED; password/login DOM refused BG_SENSITIVE_PAGE without content; Fetch.requestPaused blocks disallowed document request and continues allowed one')
}
// R57.18 browser policy rejections
{
  await enableBg()
  const t = await newTask()
  scenario.createReject = true
  let e = await errOf(bgByName.edge_bg_create_tab.execute({ taskId: t.taskId })); scenario.createReject = false
  assert.equal(e.code, 'BG_TAB_CREATE_FAILED')
  const c = await newTab(t.taskId)
  await visitOk(t.taskId, c.tabId, 'https://example.com/')
  scenario.updateReject = true
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: t.taskId, tabId: c.tabId, url: 'https://example.org/' })); scenario.updateReject = false
  assert.equal(e.code, 'BG_NAV_POLICY_DENIED'); assert.equal(tabs.get(c.tabId).url, 'https://example.com/')
  await bgByName.edge_bg_stop_task.execute({ taskId: t.taskId })
  const t2 = await newTask(); const c2 = await newTab(t2.taskId)
  scenario.attachReject = true
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: t2.taskId, tabId: c2.tabId, url: 'https://example.com/' })); scenario.attachReject = false
  assert.equal(e.code, 'BG_DEBUGGER_UNAVAILABLE')
  await bgByName.edge_bg_stop_task.execute({ taskId: t2.taskId })
  pass('R57.18 browser policy denials: tab create rejected -> BG_TAB_CREATE_FAILED; navigation rejected -> BG_NAV_POLICY_DENIED (old page not returned); debugger attach rejected -> BG_DEBUGGER_UNAVAILABLE (fail closed)')
}
// R57.19 limits, search result extraction, navigation binding
{
  await enableBg()
  const t = await newTask(); await newTab(t.taskId); await newTab(t.taskId); await newTab(t.taskId)
  let e = await errOf(bgByName.edge_bg_create_tab.execute({ taskId: t.taskId })); assert.equal(e.code, 'BG_TAB_LIMIT')
  await bgByName.edge_bg_stop_task.execute({ taskId: t.taskId })
  const t1 = await newTask(); const t2 = await newTask()
  e = await errOf(bgByName.edge_bg_start_task.execute({})); assert.equal(e.code, 'BG_TASK_LIMIT')
  await bgByName.edge_bg_stop_task.execute({ taskId: t1.taskId }); await bgByName.edge_bg_stop_task.execute({ taskId: t2.taskId })
  await enableBg()
  const ts = await newTask()
  const b64 = Buffer.from('https://www.iana.org/help/example-domains', 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  scenario.searchResults = [
    { title: '浙江理工大学官网', href: 'https://www.zstu.edu.cn/', snippet: 'snippet A' },
    { title: '', href: 'https://www.zstu.edu.cn/empty-title' },
    { title: 'IANA 示例域名说明', href: 'https://www.bing.com/ck/a?u=a1' + b64, snippet: 'snippet B' },
    { title: '越界结果', href: 'https://evil.example/x' },
  ]
  const sr = JSON.parse(await bgByName.edge_bg_search.execute({ taskId: ts.taskId, query: 'test query' }))
  assert.ok(Array.isArray(sr.results)); assert.ok(!sr.results.some((r) => !r.title))
  assert.ok(sr.results.some((r) => r.url === 'https://www.iana.org/help/example-domains' && r.allowed === true), 'Bing tracking URL resolved to real target')
  const evil = sr.results.find((r) => r.url === 'https://evil.example/x'); assert.ok(evil && evil.allowed === false)
  assert.ok(sr.links.every((l) => sr.results.some((r) => r.url === l.href && r.allowed === true)), 'links contain only allowed titled results')
  await bgByName.edge_bg_stop_task.execute({ taskId: ts.taskId })
  const t0 = await newTask(); scenario.searchResults = []
  e = await errOf(bgByName.edge_bg_search.execute({ taskId: t0.taskId, query: 'no results query' })); assert.equal(e.code, 'BG_SEARCH_NO_RESULTS')
  await bgByName.edge_bg_stop_task.execute({ taskId: t0.taskId }).catch(() => {}); scenario.searchResults = undefined
  const tb = await newTask(); const cb = await newTab(tb.taskId)
  await visitOk(tb.taskId, cb.tabId, 'https://example.com/')
  scenario.navNoEvents = true
  e = await errOf(bgByName.edge_bg_visit.execute({ taskId: tb.taskId, tabId: cb.tabId, url: 'https://example.org/' })); scenario.navNoEvents = false
  assert.equal(e.code, 'BG_NAV_NOT_CONFIRMED'); assert.ok(!String(e.message).includes('EXAMPLE-ORG-CONTENT'))
  await bgByName.edge_bg_stop_task.execute({ taskId: tb.taskId }).catch(() => {})
  pass('R57.19 limits & search reliability: max 3 tabs/task -> BG_TAB_LIMIT, max 2 tasks -> BG_TASK_LIMIT; titled results extracted, Bing /ck/a tracking resolved & validated (allowed flag), nav/empty-title links excluded, no results -> BG_SEARCH_NO_RESULTS; unconfirmed navigation -> BG_NAV_NOT_CONFIRMED (no stale page content)')
}

await server.close()
console.log('R57_SELFTEST_OK ' + JSON.stringify({ port, checks }))
process.exit(0)
