// Wildcard ("all public websites") regression: real bridge server + real background.js (mock chrome.*) + host tool specs.
// Covers config normalization, public-host policy, personal fetch/lease, background scope expansion,
// sensitive/local/private/port denials, arbitrary-domain search/visit/read, and host/extension dual validation.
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
const allowedHosts = ['*']
const PUBLIC = ['*']
const LOGIN = []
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
assert.ok(await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.connected === true && s.bgMode && Array.isArray(s.bgMode.catalog.publicDomains) && s.bgMode.catalog.publicDomains.includes('*') }, 4000), 'background connected and wildcard bg catalog received')
pass('background.js connected; wildcard public catalog (*) received from host; login scope empty')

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
await waitFor(async () => { const s = await sendBg({ type: 'probe/getState' }); return s.bgMode && s.bgMode.catalog.publicDomains.includes('*') }, 2000)
// ---------- wildcard ("all public websites") regression ----------
const { normalizeConfig } = await import('../lib/config.js')
const { isPublicHost, urlAllowedInScope } = await import('../lib/allowlist.js')
const { createEdgeFetchService } = await import('../lib/fetch-service.js')

{
  const nc = normalizeConfig({ allowedHosts: ['*'], backgroundPublicDomains: ['*'], backgroundLoginDomains: ['*'] })
  assert.deepEqual(nc.allowedHosts, ['*'])
  assert.deepEqual(nc.backgroundPublicDomains, ['*'])
  assert.deepEqual(nc.backgroundLoginDomains, [])
  for (const h of ['news.ycombinator.com', 'www.nature.com', 'sub.domain.co.uk', 'a-b.example.com']) assert.equal(isPublicHost(h), true, 'public host: ' + h)
  for (const h of ['localhost', '127.0.0.1', 'printer.local', 'router.home', 'intranet.corp', 'a.internal', 'singlelabel', 'bad_host.com']) assert.equal(isPublicHost(h), false, 'blocked host: ' + h)
  for (const u of ['https://news.ycombinator.com/item?id=1', 'http://www.nature.com/', 'https://www.theguardian.com/world/article', 'https://www.bbc.com:443/news']) assert.equal(urlAllowedInScope(u, ['*']), true, 'allowed url: ' + u)
  for (const u of ['https://example.com/login', 'https://example.com/account', 'https://example.com/?token=abc', 'https://example.com/settings', 'http://localhost/', 'http://127.0.0.1/', 'http://[::1]/', 'https://printer.local/', 'https://example.com:8443/', 'https://user:pass@example.com/', 'chrome://settings/', 'ftp://news.ycombinator.com/']) assert.equal(urlAllowedInScope(u, ['*']), false, 'blocked url: ' + u)
  assert.equal(urlAllowedInScope('https://example.com/a', ['example.com']), true, 'explicit allowlist still works')
  assert.equal(urlAllowedInScope('https://example.com/login', ['example.com']), true, 'explicit legacy allowlist keeps historical behavior')
  pass('W1 config/allowlist: wildcard preserved for public domains only; explicit allowlist compatibility kept; local/IP/private/userinfo/non-80-443/sensitive targets blocked')
}

const W_OPS = ['search', 'navigate', 'read', 'snapshot', 'close']
const tabsTool = bgByName.edge_tabs
let wTaskId = ''
{
  const r = await sendBg({ type: 'bgmode/enable', confirm: true, domains: ['*'], ops: W_OPS })
  assert.equal(r.actionResult.ok, true, 'wildcard bgmode enable: ' + JSON.stringify(r.actionResult))
  assert.equal(rt.bgMode.enabled, true)
  assert.deepEqual(rt.bgMode.allowedDomains, ['*'])
  const badR = await sendBg({ type: 'bgmode/enable', confirm: true, domains: ['localhost'], ops: ['read'] })
  assert.equal(badR.actionResult.ok, false, 'non-public enable request should not pass wildcard policy: ' + JSON.stringify(badR.actionResult))
  pass('W2 control-page enable: domains=["*"] accepted with wildcard host catalog; mode scope recorded as ["*"]')
}
{
  const started = JSON.parse(await bgByName.edge_bg_start_task.execute({ purpose: 'wildcard test', domains: ['example.com'], ops: ['read'], ttlMs: 60000 }))
  wTaskId = started.taskId
  assert.deepEqual(started.scope.allowedDomains, ['*'], 'model-supplied domains cannot narrow or widen wildcard task scope')
  assert.deepEqual(started.scope.allowedOps, W_OPS)
  const created = JSON.parse(await bgByName.edge_bg_create_tab.execute({ taskId: wTaskId }))
  const tabId = created.tabId
  const visited = JSON.parse(await bgByName.edge_bg_visit.execute({ taskId: wTaskId, tabId, url: 'https://news.ycombinator.com/item?id=1' }))
  assert.equal(visited.url, 'https://news.ycombinator.com/item?id=1')
  assert.equal(visited.state, 'READY')
  const rd = await bgByName.edge_bg_read.execute({ taskId: wTaskId, tabId })
  assert.ok(rd.includes('news.ycombinator.com/item?id=1'), 'arbitrary public site readable')
  assert.equal(tabs.get(tabId).active, false, 'task tab still inactive')
  scenario.searchResults = [
    { title: 'Hacker News', href: 'https://news.ycombinator.com/', snippet: 'news' },
    { title: 'Nature', href: 'https://www.nature.com/', snippet: 'science' },
    { title: 'The Guardian', href: 'https://www.theguardian.com/international', snippet: 'world' },
    { title: 'Local blocked', href: 'http://localhost/', snippet: 'local' },
  ]
  const sr = JSON.parse(await bgByName.edge_bg_search.execute({ taskId: wTaskId, query: 'wildcard e2e' }))
  for (const u of ['https://news.ycombinator.com/', 'https://www.nature.com/', 'https://www.theguardian.com/international']) assert.ok(sr.results.some((r) => r.url === u && r.allowed === true), 'allowed search result: ' + u)
  const loc = sr.results.find((r) => r.url === 'http://localhost/')
  assert.ok(loc && loc.allowed === false, 'localhost search result marked not allowed')
  assert.ok(sr.links.every((l) => !String(l.href).includes('localhost')), 'links omit blocked result')
  pass('W3 wildcard background: task scope ["*"], arbitrary public visit/read works, search returns arbitrary public domains as allowed and localhost as not allowed')
  const denied = [
    ['https://example.com/login', 'BG_SENSITIVE_TARGET_DENIED'],
    ['https://example.com/account', 'BG_SENSITIVE_TARGET_DENIED'],
    ['https://example.com/?token=abc', 'BG_SENSITIVE_TARGET_DENIED'],
    ['http://localhost/', 'BG_NAV_TARGET_DENIED'],
    ['http://127.0.0.1/', 'BG_NAV_TARGET_DENIED'],
    ['http://[::1]/', 'BG_NAV_TARGET_DENIED'],
    ['https://printer.local/', 'BG_NAV_TARGET_DENIED'],
    ['https://example.com:8443/', 'BG_NAV_TARGET_DENIED'],
    ['https://user:pass@example.com/', 'BG_NAV_TARGET_DENIED'],
    ['chrome://settings/', 'BG_NAV_TARGET_DENIED'],
  ]
  for (const [url, code] of denied) {
    const e = await errOf(bgByName.edge_bg_visit.execute({ taskId: wTaskId, tabId, url }))
    assert.equal(e && e.code, code, 'host denial for ' + url + ' got ' + (e && e.code))
  }
  const extTask = rt.bgTasks.get(wTaskId)
  assert.ok(extTask, 'extension task exists')
  let e = await errOf(server.request('bg.visit', { taskId: wTaskId, hostSessionId: extTask.hostSessionId, tabId, url: 'https://example.com/login' }, { timeoutMs: 3000 }))
  assert.equal(e && e.code, 'BG_SENSITIVE_TARGET_DENIED', 'extension re-checks sensitive target: ' + (e && e.code))
  e = await errOf(server.request('bg.visit', { taskId: wTaskId, hostSessionId: extTask.hostSessionId, tabId, url: 'http://localhost/' }, { timeoutMs: 3000 }))
  assert.equal(e && e.code, 'BG_NAV_TARGET_DENIED', 'extension re-checks private target: ' + (e && e.code))
  pass('W4 wildcard denials at host and extension: login/account/query token -> BG_SENSITIVE_TARGET_DENIED; localhost/IP/private/port/userinfo/internal scheme -> BG_NAV_TARGET_DENIED; direct extension RPC cannot bypass')
}

{
  const gUrl = 'https://www.theguardian.com/world/article'
  const gTab = setTab(freshTab(778, gUrl, { active: false, title: 'Guardian', text: 'GUARDIAN-BODY' }))
  const add = await sendBg({ type: 'lease/add', tabId: gTab.id, expectedUrl: gUrl })
  assert.equal(add.actionResult.ok, true, 'wildcard personal lease/add: ' + JSON.stringify(add.actionResult))
  assert.ok(await waitFor(async () => { const l = JSON.parse(await tabsTool.execute({})); return l.tabs.some((t) => t.tabId === gTab.id) }, 1500), 'wildcard personal tab appears in edge_tabs')
  const rd = await tabsTool.execute({})
  assert.ok(JSON.parse(rd).tabs.some((t) => t.tabId === gTab.id && t.url === gUrl))
  const body = await bgByName.edge_read.execute({ tabId: gTab.id })
  assert.ok(body.includes('GUARDIAN-BODY'), 'wildcard personal tab readable')
  for (const [id, url] of [[779, 'https://example.com/login'], [781, 'https://printer.local/']]) {
    setTab(freshTab(id, url, { active: false, title: 'Blocked', text: 'BLOCKED' }))
    const r = await sendBg({ type: 'lease/add', tabId: id, expectedUrl: url })
    assert.equal(r.actionResult.ok, false, 'blocked personal tab should not be shareable: ' + url)
    assert.match(String(r.actionResult.error), /HOST_NOT_ALLOWED/)
  }
  const sneaky = setTab(freshTab(782, 'https://example.com/login', { active: false, title: 'Sneaky', text: 'SNEAKY' }))
  rt.leases.set(782, { tabId: 782, url: sneaky.url, title: sneaky.title, grantedAt: Date.now(), leaseId: 'L-sneaky', targetId: 'T-sneaky', fingerprint: 'example.com/login' })
  const leaked = JSON.parse(await tabsTool.execute({}))
  assert.ok(!leaked.tabs.some((t) => t.tabId === 782), 'extension leaseList filters sensitive injected lease')
  rt.leases.delete(782)
  const narrow = Object.fromEntries(buildToolSpecs(server, { allowedHosts: ['example.com'], maxSnapshotChars: 20000 }, Promise.resolve()).map((s) => [s.name, s]))
  const narrowTabs = JSON.parse(await narrow.edge_tabs.execute({}))
  assert.ok(!narrowTabs.tabs.some((t) => t.tabId === gTab.id), 'host edge_tabs filters wildcard-shared tab outside explicit allowedHosts')
  const narrowErr = await errOf(narrow.edge_read.execute({ tabId: gTab.id }))
  assert.match(String(narrowErr && (narrowErr.message || narrowErr)), /HOST_NOT_ALLOWED/, 'host edge_read re-checks its allowedHosts scope')
  pass('W5 wildcard personal tabs: arbitrary public tab can be shared, listed and read; login/private tabs cannot be shared even if a lease is injected; host filters and re-validates against allowedHosts')
  await bgByName.edge_bg_stop_task.execute({ taskId: wTaskId }).catch(() => {})
}

{
  const calls = []
  const svc = createEdgeFetchService({
    allowedHosts: ['*'],
    ready: Promise.resolve(),
    request: async (method, params) => { calls.push({ method, params }); return { ok: true, html: '<html>OK</html>', finalUrl: params.url, statusCode: 200, mimeType: 'text/html', truncated: false } },
  })
  const ok = await svc.fetchRenderedHtml({ url: 'https://www.bbc.com/news/world' })
  assert.equal(ok.ok, true, 'wildcard fetch ok')
  assert.equal(calls.length, 1)
  for (const u of ['https://www.bbc.com/account', 'https://www.bbc.com/?token=x', 'http://localhost/', 'http://127.0.0.1/', 'https://printer.local/', 'https://www.bbc.com:8443/', 'https://user:pass@www.bbc.com/']) {
    const r = await svc.fetchRenderedHtml({ url: u })
    assert.equal(r.ok, false, 'wildcard fetch deny: ' + u)
    assert.match(String(r.error && r.error.code), /^(HOST_NOT_ALLOWED|INVALID_URL)$/, 'wildcard fetch error code: ' + u)
  }
  assert.equal(calls.length, 1, 'denied fetch URLs never reach extension')
  pass('W6 edge-fetch service: wildcard allows arbitrary public http(s) 80/443; login/account/token/local/IP/private/nonstandard-port/userinfo denied before extension request')
}

await server.close()
console.log('WILDCARD_SELFTEST_OK ' + JSON.stringify({ port, checks }))
process.exit(0)
