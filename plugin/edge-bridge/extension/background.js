// DSH Edge Bridge — Phase 1 read-only MVP service worker (MV3, module).
// Protocol: hello/pair/hello_ok/pair_ok/rotate/revoke/ping/pong/call/result/event.
// WS connection is driven by alarm + storage (independent of the control page).
// The toolbar action opens/reuses sidepanel.html as an independent CONTROL TAB (t25).

const RECONNECT_ALARM = 'bridge-reconnect'
const LOG_LIMIT = 300
const KEEPALIVE_MS = 20000
const APPROVAL_TIMEOUT_MS = 60000
const WRITE_AUDIT_LIMIT = 100
const SNAP_SELECTOR = 'a,button,input,select,textarea,[role=button]'
// R47: write outcome semantics. allowed:false no longer implies "nothing happened".
const EXEC_STATUS = Object.freeze({ NOT_EXECUTED: 'NOT_EXECUTED', SUCCEEDED: 'SUCCEEDED', UNKNOWN: 'EXECUTION_UNKNOWN' })
const WRITE_OPS_LIMIT = 150
const WRITE_JOURNAL_KEY = 'bridgeWriteJournal'
const CANCEL_REASON_ALIASES = Object.freeze({ TIMEOUT: 'HOST_TIMEOUT', ABORTED: 'USER_CANCELLED' })
const CANCEL_REASONS = ['APPROVAL_TIMEOUT', 'HOST_TIMEOUT', 'USER_CANCELLED', 'USER_DENIED', 'STOPPED', 'DISCONNECTED', 'USER_REVOKED', 'NAVIGATED', 'LEASE_CHANGED']
// R48: transport vs execution status, lifecycle gate, default-deny capabilities, session identity.
const DEFAULT_CAPABILITIES = Object.freeze({ type: true, click: false, navigate: false, select: false })
const ISOLATED_WORLD_NAME = 'dsh-edge-bridge-isolated'
// R56: bounded lifecycle/read/diagnostic limits and restore candidate budget limits.
const DROPPED_TABS_TTL_MS = 10 * 60 * 1000
const DROPPED_TABS_LIMIT = 50
const RESTORE_EXEC_DEFAULT_MS = 15000
const RESTORE_EXEC_MAX_MS = 30000
const READ_WAIT_DEFAULT_MS = 3000
const READ_WAIT_MAX_MS = 5000
// R57 background work mode
const BG_GROUP_TITLE = 'DSH 工作区'
const BG_READY_WAIT_MS = 8000
const BG_RELOAD_WAIT_MS = 6000
const BG_TASK_TTL_MIN_MS = 1000
const BG_TASK_TTL_MAX_MS = 1800000

const runtime = {
  ws: null, helloOk: false, lastHelloOk: null, lastClose: null, lastDetach: null,
  lastAttach: null, lastError: '', lastPongAt: null,
  keepaliveTimer: null, reconnectTimer: null, reconnectAttempts: 0,
  connectPromise: null, connectPort: null,
  token: null, pairingCode: null, allowedHosts: [],
  leases: new Map(), attached: new Set(),
  fetchEnabled: false, fetchTasks: new Map(), fetchSeq: 0,
  writeSeq: 0, pendingWrites: new Map(), writeApprovals: new Map(), writeAudit: [], agentTabs: new Set(), writeTasks: new Map(),
  writeOps: new Map(), tabIsolation: new Map(), tabWriteChains: new Map(), lastSnapshotByTab: new Map(), docKeys: new Map(), navWatchers: new Map(),
  sessionId: 'ext-' + crypto.randomUUID(), lifecycle: 'RECOVERING', journalLoaded: false, releasedOps: new Set(), tabContexts: new Map(),
  capabilities: { ...DEFAULT_CAPABILITIES }, cancelTransport: 'OK',
  lastReadAt: null, lastSnapshotAt: null, lastScreenshotAt: null,
  restoreEnabled: false, droppedTabs: new Map(),
  bgMode: { enabled: false, allowedDomains: [], allowedOps: [], enabledAt: null },
  bgCatalog: { publicDomains: [], loginDomains: [], allowedOps: [] },
  bgTasks: new Map(), bgTabs: new Map(), bgGroupByWindow: new Map(), bgNavState: new Map(), bgNavWaitMs: 12000, bgLastRevoke: null,
}

function now() { return new Date().toISOString() }

let logQueue = Promise.resolve()
function addLog(...args) {
  logQueue = logQueue.catch(() => {}).then(() => writeLog(...args))
  return logQueue
}
async function writeLog(kind, detail = '') {
  const entry = { t: now(), kind, detail: String(detail).slice(0, 500) }
  try {
    const { probeLog = [] } = await chrome.storage.local.get('probeLog')
    probeLog.push(entry)
    if (probeLog.length > LOG_LIMIT) probeLog.splice(0, probeLog.length - LOG_LIMIT)
    await chrome.storage.local.set({ probeLog })
  } catch {}
  return entry
}

async function loadToken() {
  if (runtime.token) return runtime.token
  try { const { bridgeToken } = await chrome.storage.local.get('bridgeToken'); if (typeof bridgeToken === 'string' && bridgeToken) runtime.token = bridgeToken } catch {}
  return runtime.token
}

async function loadFetchEnabled() {
  try { const { fetchEnabled } = await chrome.storage.local.get('fetchEnabled'); runtime.fetchEnabled = fetchEnabled === true } catch {}
  return runtime.fetchEnabled
}

async function ensureAlarm() {
  let alarm = null
  try { alarm = await chrome.alarms.get(RECONNECT_ALARM) } catch (e) { await addLog('alarm.get.error', String(e?.message || e)) }
  if (!alarm) {
    try { await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 }) } catch (e) { await addLog('alarm.create.error', String(e?.message || e)) }
    try { alarm = await chrome.alarms.get(RECONNECT_ALARM) } catch {}
  }
  return alarm || null
}

async function ensurePanelBehavior() {
  // Gate 2: Edge side panel opened empty via sidePanel API -> downgraded; the toolbar
  // action opens the control tab. Keep manifest default_path + global setOptions for the
  // Edge menu 'Open in sidebar'.
  try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }) }
  catch (e) { await addLog('sidePanel.setPanelBehavior.error', String(e?.message || e)) }
  try { await chrome.sidePanel.setOptions({ path: 'sidepanel.html', enabled: true }) }
  catch (e) { await addLog('sidePanel.setOptions.error', String(e?.message || e)) }
}

function logPanelOptions(label, query) {
  try {
    chrome.sidePanel.getOptions(query).then(
      (o) => { void addLog('sidePanel.getOptions.' + label, JSON.stringify(o)) },
      (e) => { void addLog('sidePanel.getOptions.error', label + ': ' + String(e && e.message || e)) }
    )
  } catch (e) { void addLog('sidePanel.getOptions.error', label + ': ' + String(e && e.message || e)) }
}

// t25 control tab: toolbar click opens sidepanel.html as an independent tab; reuse existing.
chrome.action.onClicked.addListener((tab) => {
  void addLog('action.onClicked', 'tabId=' + (tab && tab.id) + ' windowId=' + (tab && tab.windowId) + ' active=' + (tab && tab.active))
  logPanelOptions('before.window', {})
  void (async () => {
    try {
      const controlUrl = chrome.runtime.getURL('sidepanel.html')
      const tabs = await chrome.tabs.query({})
      const existing = Array.isArray(tabs) ? tabs.find((t) => t && (t.url === controlUrl || t.pendingUrl === controlUrl)) : null
      if (existing) {
        await chrome.tabs.update(existing.id, { active: true })
        if (typeof existing.windowId === 'number') await chrome.windows.update(existing.windowId, { focused: true })
        await addLog('controlTab.reuse', 'tabId=' + existing.id + ' windowId=' + existing.windowId)
      } else {
        const created = await chrome.tabs.create({ url: controlUrl, active: true })
        if (created && typeof created.windowId === 'number') await chrome.windows.update(created.windowId, { focused: true })
        await addLog('controlTab.create', 'tabId=' + (created && created.id) + ' windowId=' + (created && created.windowId))
      }
      logPanelOptions('after.window', {})
    } catch (e) { await addLog('controlTab.error', String(e && e.message || e)) }
  })()
})

function stopKeepalive() { if (runtime.keepaliveTimer) { clearInterval(runtime.keepaliveTimer); runtime.keepaliveTimer = null } }
function startKeepalive(sock) {
  stopKeepalive()
  runtime.keepaliveTimer = setInterval(() => { if (sock.readyState === 1) { try { sock.send(JSON.stringify({ type: 'ping', id: 'ka-' + Date.now(), t: Date.now() })) } catch {} } }, KEEPALIVE_MS)
}
function sendWs(obj) { if (runtime.ws && runtime.ws.readyState === 1) { try { runtime.ws.send(JSON.stringify(obj)) } catch {} } }
function closeSocket(reason = 'replace') {
  stopKeepalive()
  if (runtime.ws) { const old = runtime.ws; runtime.ws = null; runtime.helloOk = false; try { old.close(1000, reason) } catch {} }
}

const LEASE_DIAG_TIMEOUT_MS = 400

function leaseAuthorized(l) {
  if (!l || runtime.leases.get(l.tabId) !== l) return false
  if (!runtime.helloOk || !runtime.ws || runtime.ws.readyState !== 1) return false
  try { const u = new URL(l.url); if (l.ephemeral === true && u.protocol === 'about:') return true; return allowedFetchUrl(l.url) } catch { return false }
}

async function leaseList() {
  const snapshot = Array.from(runtime.leases.values())
  const entries = await Promise.all(snapshot.map(async (l) => {
    if (!leaseAuthorized(l)) return null
    let t
    try { t = await timed('LEASE_DIAG', chrome.tabs.get(l.tabId), LEASE_DIAG_TIMEOUT_MS) } catch { return null }
    if (!leaseAuthorized(l)) return null
    if (!t || t.url !== l.url) return null
    let frozen = 'unknown', discarded = 'unknown', status = 'unknown', active = 'unknown', pageState = 'unknown'
    if (typeof t.frozen === 'boolean') frozen = t.frozen
    if (typeof t.discarded === 'boolean') discarded = t.discarded
    if (typeof t.status === 'string') status = t.status
    if (typeof t.active === 'boolean') active = t.active
    const ps = computePageState(t)
    if (ps !== 'unknown') pageState = ps
    return { l, entry: { tabId: l.tabId, title: l.title || '', url: l.url || '', shared: 'read', owner: l.owner || 'user', ephemeral: l.ephemeral === true, readOnly: true, frozen, discarded, status, active, pageState } }
  }))
  const live = entries.filter((x) => x && leaseAuthorized(x.l) && x.entry.url === x.l.url)
  return live.map((x) => x.entry)
}
function isTabClosedError(e) { return /no tab with id|invalid tab id|tab was closed|tab not found|no tab/i.test(String(e && e.message || e || '')) }
function restoreSleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
// R56 restore candidate: single per-tab claim acquired synchronously BEFORE any await; one opId/approvalId per call;
// bound to lease identity/leaseEpoch/tabId/url/origin/hostSessionId/approval expiry; every await is followed by a synchronous guard;
// the final guard -> consume read lease (without aborting this task) -> chrome.tabs.update happens in one synchronous unit.
async function restoreFrozenTab(params) {
  const tabId = Number(params && params.tabId)
  if (!Number.isInteger(tabId)) throw failure('INVALID_ARGS', 'tabId must be an integer')
  const opId = typeof params.opId === 'string' && params.opId ? String(params.opId).slice(0, 100) : 'rop-' + crypto.randomUUID()
  const requestId = typeof params.requestId === 'string' && params.requestId ? String(params.requestId).slice(0, 100) : 'req-' + crypto.randomUUID()
  const hostSessionId = hostSessionOf(params)
  const approvalId = 'r' + (++runtime.writeSeq) + '-' + crypto.randomUUID()
  let task = null, record = null, dispatched = false
  try {
    if (runtime.restoreEnabled !== true) throw failClosed('RESTORE_DISABLED', 'RESTORE_DISABLED: edge_restore is disabled by default (R56). Enable it only for an isolated fixture test from the control page; the manual control-page restore path is unchanged.', EXEC_STATUS.NOT_EXECUTED, 'NOT_SENT', { stage: 'PRECHECK' })
    if (runtime.lifecycle !== 'READY') throw failClosed('LIFECYCLE_RECOVERING', 'extension is recovering persisted write state; restore is not accepted yet', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PENDING' })
    const lease = runtime.leases.get(tabId)
    if (!lease || lease.ephemeral || !runtime.helloOk || !runtime.ws || runtime.ws.readyState !== 1) { rememberDropped(tabId, 'TAB_NOT_SHARED', 'restore requested without a live read lease'); throw failure('TAB_NOT_SHARED', 'TAB_NOT_SHARED: tab ' + tabId + ' has no live read lease') }
    if (busy.has(tabId)) throw failure('TAB_BUSY', 'TAB_BUSY: tab ' + tabId + ' already has an in-flight operation')
    // Atomic per-tab claim: from here on no other read/write/restore can start on this tab until finally.
    busy.add(tabId)
    const socket = runtime.ws
    const epoch = lease.writeEpoch || 0
    const originalUrl = lease.url
    const originalOrigin = originOfUrl(originalUrl)
    if (runtime.writeOps.has(opId) || runtime.writeTasks.has(opId)) throw failClosed('DUPLICATE_OPERATION', 'opId was already used; duplicate requests are rejected and never replayed', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PENDING' })
    const iso = isolationForLease(lease)
    if (iso) throw failClosed('TAB_ISOLATED', 'restore blocked: target is isolated after EXECUTION_UNKNOWN op ' + iso.opId + '; a human must verify the page and release isolation in the control page first', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' })
    const locked = bridgeWriteLockReason()
    if (locked) throw failClosed('BRIDGE_LOCKED_ISOLATION', 'restore blocked: unresolved EXECUTION_UNKNOWN op ' + locked.opId + ' cannot be matched to a live shared target; a human must release isolation in the control page', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' })
    record = newOpRecord({ opId, approvalId, tool: 'edge_restore', action: 'restore', cdpMethod: 'tabs.update', tabId, host: hostOfUrl(originalUrl), hostSessionId, leaseId: lease.leaseId || '', targetId: lease.targetId || '', fingerprint: sanitizeDisplayUrl(originalUrl) })
    record.requestId = requestId
    runtime.writeOps.set(opId, record)
    trimWriteOps()
    persistWriteJournal()
    task = newWriteTask(opId, tabId, record)
    runtime.writeTasks.set(opId, task)
    const race = (p) => Promise.race([p, task.abortPromise])
    const failNotExec = (code, message, extra) => failClosed(code, message, EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK', ...(extra || {}) })
    const guard = () => {
      if (task.aborted) throw task.err || failure('RESTORE_ABORTED', 'restore cancelled before dispatch')
      if (runtime.writeTasks.get(opId) !== task || !runtime.helloOk || runtime.ws !== socket || socket.readyState !== 1) throw failure('RESTORE_ABORTED', 'restore cancelled before dispatch: bridge connection or task identity changed')
      if (runtime.leases.get(tabId) !== lease) throw failure('LEASE_CHANGED', 'restore cancelled before dispatch: read lease was revoked or replaced')
      if ((lease.writeEpoch || 0) !== epoch || lease.url !== originalUrl) throw failure('LEASE_CHANGED', 'restore cancelled before dispatch: tab url/epoch changed')
      if (!allowedFetchUrl(originalUrl)) throw failure('HOST_NOT_ALLOWED', 'restore cancelled before dispatch: url is no longer in allowedHosts')
    }
    const readTabChecked = async () => {
      let t
      try { t = await race(timed('TAB', chrome.tabs.get(tabId), 1500)) }
      catch (e) {
        if (e && e.code === 'TAB_TIMEOUT') throw failNotExec('TAB_TIMEOUT', 'could not read tab state within 1500ms before restore')
        if (isTabClosedError(e)) { dropLease(tabId, 'tab closed', true, { exceptOpId: opId, code: 'TAB_CLOSED' }); throw failNotExec('TAB_CLOSED', 'tab ' + tabId + ' was closed before restore') }
        throw e
      }
      guard()
      if (!t || t.id !== tabId) throw failNotExec('TAB_CLOSED', 'tab ' + tabId + ' is gone before restore')
      if (t.url !== originalUrl || originOfUrl(t.url) !== originalOrigin) throw failNotExec('URL_CHANGED', 'tab url/origin changed before restore')
      return t
    }
    const t0 = await readTabChecked()
    const st0 = computePageState(t0)
    if (st0 === 'TAB_DISCARDED') throw failNotExec('TAB_DISCARDED', 'tab was discarded by Edge: edge_restore only handles a frozen tab. Use the control page (恢复并切换) for a discarded tab; the browser may reload it automatically, then share it read-only again.')
    if (st0 !== 'TAB_FROZEN') throw failNotExec('NOT_FROZEN', 'restore only applies to TAB_FROZEN (current state ' + st0 + ')')
    const descriptor = {
      origin: originalOrigin, urlFull: originalUrl, urlDisplay: sanitizeDisplayUrl(originalUrl),
      leaseId: lease.leaseId || '', targetId: lease.targetId || '', leaseEpoch: epoch, hostSessionId, requestId, opId, approvalId,
      summary: '会切换到该标签页（切换当前焦点）；不会 reload，不会重放 click/type。恢复后旧只读共享失效，需要重新在控制页只读共享。',
      actionLabel: '恢复并切换标签页', intent: '切换到已冻结的已授权标签页并等待 READY',
    }
    const approvalTimeoutMs = Math.max(100, Math.min(Number(params.approvalTimeoutMs) || APPROVAL_TIMEOUT_MS, APPROVAL_TIMEOUT_MS))
    const execTimeoutMs = Math.max(1000, Math.min(Number(params.execTimeoutMs) || RESTORE_EXEC_DEFAULT_MS, RESTORE_EXEC_MAX_MS))
    record.stage = 'PENDING'
    await race(requestWriteApproval({ task, record, descriptor, timeoutMs: approvalTimeoutMs }))
    guard()
    const approval = validWriteApproval(tabId, approvalId, opId, 'restore', 'edge_restore')
    runtime.writeApprovals.delete(tabId)
    if (!approval) throw failNotExec('APPROVAL_INVALID', 'approval missing or does not match this op/action/tool')
    if (approval.leaseId !== (lease.leaseId || '') || approval.targetId !== (lease.targetId || '') || approval.leaseEpoch !== epoch || approval.urlFull !== originalUrl || approval.origin !== originalOrigin || approval.hostSessionId !== hostSessionId) throw failNotExec('APPROVAL_INVALID', 'approval does not match the bound lease/tab/url/origin/session')
    const approvedAtMs = Date.now()
    if (!(Date.parse(approval.expiresAt) > approvedAtMs)) throw failNotExec('APPROVAL_EXPIRED', 'approval expired before dispatch')
    record.approvedAt = approval.approvedAt || now()
    record.stage = 'APPROVED'
    const t1 = await readTabChecked()
    const st1 = computePageState(t1)
    if (st1 === 'TAB_DISCARDED') throw failNotExec('TAB_DISCARDED', 'tab was discarded before restore: use the control page (恢复并切换); the browser may reload it automatically')
    if (st1 !== 'TAB_FROZEN') throw failNotExec('NOT_FROZEN', 'tab state changed before restore: ' + st1)
    record.stage = 'PRECHECK'
    guard()
    await race(beginDispatchIntent(record))
    guard()
    if (!(Date.parse(approval.expiresAt) > Date.now())) throw failNotExec('APPROVAL_EXPIRED', 'approval expired before dispatch')
    // ---- final synchronous dispatch unit: NO await between the final guard and chrome.tabs.update ----
    guard()
    runtime.writeApprovals.delete(tabId)
    dropLease(tabId, 'explicit restore', false, { exceptOpId: opId, code: 'RESHARE_REQUIRED' })
    record.stage = 'DISPATCHED'
    record.dispatchedAt = now()
    let updatePromise
    try { dispatched = true; updatePromise = chrome.tabs.update(tabId, { active: true }) }
    catch (e) { dispatched = false; throw failNotExec('ACTIVATE_FAILED', 'chrome.tabs.update could not be invoked: ' + String(e && e.message || e).slice(0, 120)) }
    void addLog('restore.dispatch', JSON.stringify({ opId, tabId, host: hostOfUrl(originalUrl), execTimeoutMs }))
    let updateError = null
    Promise.resolve(updatePromise).then(() => {}, (e) => { updateError = e })
    const execDeadline = approvedAtMs + execTimeoutMs
    let cur = null
    let lastState = st1
    while (Date.now() < execDeadline) {
      if (updateError) break
      let t = null
      try {
        const remaining = Math.max(50, execDeadline - Date.now())
        t = await timed('TAB', chrome.tabs.get(tabId), Math.min(1500, remaining))
      } catch (e) {
        if (isTabClosedError(e)) { lastState = 'TAB_CLOSED'; break }
        if (Date.now() >= execDeadline) break
        await restoreSleep(Math.min(100, Math.max(10, execDeadline - Date.now())))
        continue
      }
      if (!t || t.id !== tabId) { lastState = 'TAB_CLOSED'; break }
      if (t.url !== originalUrl || originOfUrl(t.url) !== originalOrigin) { lastState = 'URL_CHANGED'; break }
      const st = computePageState(t)
      lastState = st
      if (t.active === true && st === 'READY') { cur = t; break }
      if (st === 'TAB_DISCARDED') { lastState = 'TAB_DISCARDED'; break }
      const waitMs = Math.min(100, execDeadline - Date.now())
      if (waitMs > 0) await restoreSleep(waitMs)
    }
    if (!cur) {
      let reason = 'RESTORE_TIMEOUT'
      let detail = 'activation was dispatched but the target was not observed active+READY within ' + execTimeoutMs + 'ms (last state ' + String(lastState) + ')'
      if (lastState === 'TAB_CLOSED') { reason = 'TAB_CLOSED'; detail = 'tab closed after activation was dispatched' }
      else if (lastState === 'URL_CHANGED') { reason = 'URL_CHANGED'; detail = 'tab url/origin changed after activation was dispatched' }
      else if (lastState === 'TAB_DISCARDED') { reason = 'TAB_DISCARDED'; detail = 'tab was discarded after activation was dispatched; use the control page (恢复并切换), the browser may reload it' }
      else if (updateError) { reason = 'ACTIVATE_FAILED'; detail = 'chrome.tabs.update rejected after dispatch: ' + String(updateError && updateError.message || updateError).slice(0, 120) }
      void addLog('restore.unknown', JSON.stringify({ opId, tabId, reason, lastState: String(lastState) }))
      throw failClosed(reason, detail + '; outcome is EXECUTION_UNKNOWN; do not retry automatically. Check edge_tabs/control page and wait for the user to verify the tab.', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' })
    }
    record.stage = 'SUCCEEDED'
    finalizeWrite(record, EXEC_STATUS.SUCCEEDED, null, true)
    void addLog('restore.done', JSON.stringify({ opId, tabId, host: hostOfUrl(cur.url), execTimeoutMs }))
    return { ok: true, tabId, restored: true, active: true, state: 'READY', url: sanitizeDisplayUrl(cur.url), origin: originOfUrl(cur.url), host: hostOfUrl(cur.url), leaseDropped: true, reshareRequired: true, opId, approvalId, requestId, hostSessionId, extSessionId: runtime.sessionId, executionStatus: EXEC_STATUS.SUCCEEDED, outcome: 'EXECUTION_SUCCEEDED', transportStatus: 'OK', stage: 'SUCCEEDED', retryAllowed: false, note: 'the tab is active and READY; the old read lease was consumed. Share the tab read-only again in the control page before edge_read/edge_snapshot; retry reads at most once after re-sharing.' }
  } catch (e) {
    if (!record) {
      const code = (e && (e.reasonCode || e.reason || e.code)) || 'RESTORE_FAILED'
      const st = EXEC_STATUS.NOT_EXECUTED
      const ts = (e && e.transportStatus) || 'OK'
      writeAudit({ opId, requestId, approvalId, tool: 'edge_restore', tabId: Number.isInteger(tabId) ? tabId : null, host: '', action: 'restore', stage: 'PRECHECK', allowed: false, reason: code, reasonCode: code, executionStatus: st, transportStatus: ts, outcome: outcomeOf(st, ts), cdpMethod: 'tabs.update', hostSessionId })
      if (e && typeof e === 'object') { if (!e.reason) e.reason = code; if (!e.reasonCode) e.reasonCode = code; if (!e.opId) e.opId = opId; if (!e.approvalId) e.approvalId = approvalId; if (!e.hostSessionId) e.hostSessionId = hostSessionId; if (!e.requestId) e.requestId = requestId; if (!e.executionStatus) e.executionStatus = st; if (!e.transportStatus) e.transportStatus = ts; if (!e.outcome) e.outcome = outcomeOf(st, ts); if (!e.stage) e.stage = 'PRECHECK'; e.retryAllowed = false; e.extSessionId = e.extSessionId || runtime.sessionId }
      void addLog('restore.fail', JSON.stringify({ opId, tabId, status: st, reason: code, stage: 'PRECHECK', dispatched: false }))
    } else if (record && !record.finishedAt) {
      let status, reason, transportStatus
      if (!dispatched) {
        status = EXEC_STATUS.NOT_EXECUTED
        reason = (e && (e.reasonCode || e.reason || e.code)) || 'RESTORE_FAILED'
        transportStatus = (e && e.transportStatus) || 'OK'
      } else {
        status = (e && e.executionStatus) || EXEC_STATUS.UNKNOWN
        if (status === EXEC_STATUS.NOT_EXECUTED) status = EXEC_STATUS.UNKNOWN
        reason = (e && (e.reasonCode || e.reason || e.code)) || 'RESTORE_FAILED'
        transportStatus = (e && e.transportStatus) || 'OK'
      }
      finalizeWrite(record, status, reason, false, { transportStatus })
      if (e && typeof e === 'object') {
        if (!e.executionStatus) e.executionStatus = status
        if (!e.reason) e.reason = reason
        if (!e.reasonCode) e.reasonCode = reason
        if (!e.stage) e.stage = record.stage
        if (!e.opId) e.opId = opId
        if (!e.approvalId) e.approvalId = approvalId
        if (!e.hostSessionId) e.hostSessionId = hostSessionId
        if (!e.requestId) e.requestId = requestId
        if (!e.transportStatus) e.transportStatus = transportStatus
        if (!e.outcome) e.outcome = outcomeOf(status, transportStatus)
        e.retryAllowed = false
        e.extSessionId = e.extSessionId || runtime.sessionId
      }
      void addLog('restore.fail', JSON.stringify({ opId, tabId, status, reason, stage: record.stage, dispatched }))
    } else if (e && typeof e === 'object') {
      if (!e.requestId) e.requestId = requestId
      if (!e.executionStatus) e.executionStatus = EXEC_STATUS.NOT_EXECUTED
      if (!e.reasonCode) e.reasonCode = (e && (e.reason || e.code)) || 'RESTORE_FAILED'
      e.retryAllowed = false
    }
    throw e
  } finally {
    runtime.writeApprovals.delete(tabId)
    if (task && runtime.writeTasks.get(opId) === task) runtime.writeTasks.delete(opId)
    signalReview()
    busy.delete(tabId)
  }
}

function rememberDropped(tabId, code, reason) {
  if (!Number.isInteger(tabId)) return
  runtime.droppedTabs.set(tabId, { tabId, code: String(code || 'TAB_NOT_SHARED'), reason: String(reason || '').slice(0, 80), at: Date.now() })
  while (runtime.droppedTabs.size > DROPPED_TABS_LIMIT) runtime.droppedTabs.delete(runtime.droppedTabs.keys().next().value)
}
function droppedInfo(tabId) {
  const d = runtime.droppedTabs.get(tabId)
  if (!d) return null
  if (Date.now() - d.at > DROPPED_TABS_TTL_MS) { runtime.droppedTabs.delete(tabId); return null }
  return d
}
function droppedList() {
  const nowMs = Date.now()
  const out = []
  for (const [tabId, d] of runtime.droppedTabs) {
    if (nowMs - d.at > DROPPED_TABS_TTL_MS) { runtime.droppedTabs.delete(tabId); continue }
    out.push({ tabId, code: d.code, at: new Date(d.at).toISOString() })
  }
  return out
}
// R56: closed/lost-lease tabs must not be reported as merely "not shared"; classify the real reason.
function missingLeaseFailure(tabId) {
  const d = droppedInfo(tabId)
  if (d) {
    if (d.code === 'TAB_CLOSED') return failure('TAB_CLOSED', 'TAB_CLOSED: tab ' + tabId + ' was closed; it is no longer available (not a sharing problem).')
    if (d.code === 'RESHARE_REQUIRED') return failure('RESHARE_REQUIRED', 'RESHARE_REQUIRED: tab ' + tabId + ' lost its read lease (cross-origin navigation or manual restore). Open the control page, verify the tab, and share it read-only again; retry at most once after re-sharing.')
    if (d.code === 'TAB_DISCARDED') return failure('TAB_DISCARDED', 'TAB_DISCARDED: tab ' + tabId + ' was discarded by Edge. Use the control page to restore it (the browser may reload it), then share it read-only again; retry at most once.')
    if (d.code === 'DEBUGGER_DETACHED') return failure('DEBUGGER_DETACHED', 'DEBUGGER_DETACHED: tab ' + tabId + ' lost its read lease because the debugger was detached; share it read-only again.')
    if (d.code === 'HOST_NOT_ALLOWED') return failure('HOST_NOT_ALLOWED', 'HOST_NOT_ALLOWED: tab ' + tabId + ' navigated to a host outside allowedHosts; sharing was revoked.')
  }
  return failure('TAB_NOT_SHARED', 'TAB_NOT_SHARED: tab ' + tabId + ' is not shared; share it read-only in the control page.')
}
function dropLease(tabId, reason, skipDetach = false, opts = {}) {
  const had = runtime.leases.delete(tabId)
  const owned = runtime.attached.delete(tabId)
  runtime.lastSnapshotByTab.delete(tabId)
  runtime.tabContexts.delete(tabId)
  invalidateWriteStateForTab(tabId, 'LEASE_CHANGED', 'lease dropped: ' + reason, false, (opts && opts.exceptOpId) || '')
  unmarkAgentTab(tabId)
  if (had) {
    rememberDropped(tabId, (opts && opts.code) || 'TAB_NOT_SHARED', reason)
    if (!skipDetach && owned) { try { const p = chrome.debugger.detach({ tabId }); if (p && p.catch) p.catch(() => {}) } catch {} }
    void addLog('lease.drop', 'tabId=' + tabId + ' ' + reason)
    sendWs({ type: 'event', name: 'lease_changed' })
  }
  return had
}
function abortAllFetchTasks(code, reason) {
  let n = 0
  for (const task of Array.from(runtime.fetchTasks.values())) { try { task.abort(failure(code || 'FETCH_ABORTED', reason || code || 'aborted')) } catch {} ; n += 1 }
  if (n) void addLog('fetch.abortAll', String(n) + ' ' + String(code || '') + ' ' + String(reason || ''))
  return n
}
function clearLeases(reason) {
  try { runtime.bgLastRevoke = bgDisableMode('connection cleared: ' + reason) } catch {}
  const writeCode = reason === 'STOPPED' ? 'STOPPED' : (reason === 'revoked' || reason === 'revoke') ? 'USER_REVOKED' : 'DISCONNECTED'
  abortAllFetchTasks('FETCH_ABORTED', 'connection cleared: ' + reason)
  abortAllWriteTasks(writeCode, 'connection cleared: ' + reason)
  abortAllWritePending(writeCode, 'connection cleared: ' + reason)
  const ids = Array.from(runtime.leases.keys())
  for (const tabId of ids) dropLease(tabId, reason)
  runtime.leases.clear(); runtime.attached.clear()
  runtime.lastSnapshotByTab.clear()
  runtime.allowedHosts = []
  runtime.tabContexts.clear()
  void refreshBadge()
  if (ids.length) void addLog('lease.clearAll', reason)
}

// ---------- R48: write op ledger, redacted audit, persistent isolation, approval descriptors ----------
function newDocKey(tabId) {
  let k = runtime.docKeys.get(tabId);
  if (!k) { k = 'd' + crypto.randomUUID().replace(/-/g, ''); runtime.docKeys.set(tabId, k); }
  return k;
}
// Safe for UI/audit/model: origin + pathname only. Drops userinfo, query and fragment.
function sanitizeDisplayUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (!/^https?:$/.test(u.protocol)) return '';
    return u.origin + u.pathname;
  } catch (e) { return ''; }
}
// Safe for log lines / error messages: host + truncated pathname only (no query/fragment/userinfo).
function auditSafeUrlForLog(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (!/^https?:$/.test(u.protocol)) return '<non-http-url>';
    return u.host + u.pathname.slice(0, 120);
  } catch (e) { return '<invalid-url>'; }
}
function redactText(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 60);
}
function hostSessionOf(params) { return params && typeof params.sessionId === 'string' ? params.sessionId.slice(0, 100) : ''; }
function outcomeOf(executionStatus, transportStatus) {
  if (executionStatus === EXEC_STATUS.SUCCEEDED) return transportStatus === 'HOST_TIMEOUT' ? 'EXECUTION_SUCCEEDED_AFTER_HOST_TIMEOUT' : 'EXECUTION_SUCCEEDED';
  if (executionStatus === EXEC_STATUS.UNKNOWN) return 'EXECUTION_UNKNOWN';
  return 'NOT_EXECUTED';
}
function writeAudit(entry) {
  const reason = entry.reason || entry.reasonCode || entry.denied || null;
  const executionStatus = String(entry.executionStatus || (entry.allowed === true ? EXEC_STATUS.SUCCEEDED : EXEC_STATUS.NOT_EXECUTED));
  const transportStatus = String(entry.transportStatus || 'OK');
  const e = {
    time: now(), opId: String(entry.opId || ''), requestId: String(entry.requestId || ''), approvalId: String(entry.approvalId || ''),
    tool: String(entry.tool || ''), tabId: entry.tabId ?? null, host: String(entry.host || ''),
    action: String(entry.action || ''), stage: String(entry.stage || ''), allowed: entry.allowed === true,
    denied: reason, reason, reasonCode: reason,
    executionStatus, outcome: String(entry.outcome || outcomeOf(executionStatus, transportStatus)), transportStatus,
    retryAllowed: false, hostSessionId: String(entry.hostSessionId || ''), extSessionId: String(entry.extSessionId || runtime.sessionId),
    cdpMethod: String(entry.cdpMethod || ''),
    preliminary: Array.isArray(entry.preliminary) ? entry.preliminary.filter((x) => x === 'scroll' || x === 'focus') : [],
  };
  runtime.writeAudit.push(e);
  if (runtime.writeAudit.length > WRITE_AUDIT_LIMIT) runtime.writeAudit.splice(0, runtime.writeAudit.length - WRITE_AUDIT_LIMIT);
  void addLog('write.audit', JSON.stringify(e));
  return e;
}
// Public (control page / model-visible) view of a pending or approved write: safe summary only.
function approvalView(p) {
  const d = p.descriptor || {};
  const t = d.target || {};
  const urlDisplay = p.urlDisplay || sanitizeDisplayUrl(p.urlFull);
  return {
    id: p.id, approvalId: p.id, opId: p.opId || '', tabId: p.tabId, tool: p.tool, action: p.action, host: p.host, origin: p.origin,
    url: urlDisplay, targetUrl: p.targetDisplay || null, urlDisplay,
    target: { tag: String(t.tag || ''), role: String(t.role || ''), name: String(t.name || ''), type: String(t.type || ''), kind: String(t.kind || '') },
    actionLabel: d.actionLabel || p.action, intent: d.intent || '', textLength: Number.isInteger(d.textLength) ? d.textLength : null,
    optionLabel: d.optionLabel || null, summary: d.summary || p.detail || '', detail: p.detail || d.summary || '',
    descriptorDigest: d.paramDigest || '', hostSessionId: d.hostSessionId || '', extSessionId: runtime.sessionId,
    retryAllowed: false, requestedAt: p.requestedAt, expiresAt: p.expiresAt,
  };
}
function pendingList() { return Array.from(runtime.pendingWrites.values()).map(approvalView); }
function approvalList() { return Array.from(runtime.writeApprovals.values()).map((a) => ({ ...approvalView(a), approvedAt: a.approvedAt })); }
function isolationList() {
  return Array.from(runtime.tabIsolation.values()).map((i) => ({ tabId: i.tabId, opId: i.opId, approvalId: i.approvalId || '', tool: i.tool || '', action: i.action || '', reason: i.reason || '', since: i.since,
    executionStatus: EXEC_STATUS.UNKNOWN, leaseId: i.leaseId || '', targetId: i.targetId || '', fingerprint: i.fingerprint || '', retryAllowed: false }));
}
function opJournalEntry(r) {
  return { opId: r.opId, requestId: r.requestId || '', approvalId: r.approvalId || '', tool: r.tool || '', action: r.action || '', tabId: Number.isInteger(r.tabId) ? r.tabId : null, host: r.host || '',
    stage: r.stage || '', executionStatus: r.executionStatus || EXEC_STATUS.NOT_EXECUTED, reason: r.reason || null, reasonCode: r.reason || null,
    outcome: outcomeOf(r.executionStatus || EXEC_STATUS.NOT_EXECUTED, r.transportStatus || 'OK'), transportStatus: r.transportStatus || 'OK', retryAllowed: false,
    hostSessionId: r.hostSessionId || '', extSessionId: r.extSessionId || runtime.sessionId, paramDigest: r.paramDigest || '',
    leaseId: r.leaseId || '', targetId: r.targetId || '', fingerprint: r.fingerprint || '', committed: r.commitDispatched === true,
    requestedAt: r.requestedAt || null, approvedAt: r.approvedAt || null, dispatchedAt: r.dispatchedAt || null, finishedAt: r.finishedAt || null };
}
function recentOpsList(limit) {
  const all = Array.from(runtime.writeOps.values()).map(opJournalEntry);
  return all.slice(-(limit || 30));
}
function trimWriteOps() {
  while (runtime.writeOps.size > WRITE_OPS_LIMIT) {
    let victim = null;
    for (const [k, r] of runtime.writeOps) { if (r.finishedAt && !runtime.tabIsolation.has(r.opId)) { victim = k; break; } }
    if (!victim) victim = runtime.writeOps.keys().next().value;
    runtime.writeOps.delete(victim);
  }
}
let journalQueue = Promise.resolve();
// Awaitable journal write used for the pre-dispatch DISPATCH_INTENT barrier. Resolves false when persistence failed.
function persistWriteJournalNow() {
  const run = journalQueue.catch(() => {}).then(async () => {
    try {
      const ops = Array.from(runtime.writeOps.values()).slice(-WRITE_OPS_LIMIT).map(opJournalEntry);
      const isolation = isolationList();
      const released = Array.from(runtime.releasedOps || []).slice(-WRITE_OPS_LIMIT);
      await chrome.storage.local.set({ [WRITE_JOURNAL_KEY]: { v: 2, savedAt: now(), sessionId: runtime.sessionId, ops, isolation, released } });
      runtime.journalFailCount = 0;
      return true;
    } catch (e) {
      runtime.journalFailCount = (runtime.journalFailCount || 0) + 1;
      return false;
    }
  });
  journalQueue = run.then(() => {});
  return run;
}
function persistWriteJournal() { return persistWriteJournalNow(); }
async function loadWriteJournal() {
  if (runtime.journalLoaded) return;
  runtime.journalLoaded = true;
  try {
    const got = await chrome.storage.local.get(WRITE_JOURNAL_KEY);
    const j = got && got[WRITE_JOURNAL_KEY];
    if (!j || typeof j !== 'object') return;
    for (const raw of Array.isArray(j.ops) ? j.ops : []) {
      if (!raw || typeof raw.opId !== 'string' || !raw.opId) continue;
      const rec = { ...opJournalEntry(raw), allowed: false, preliminarySideEffects: [], commitDispatched: raw.committed === true, transportStatus: raw.transportStatus || 'OK' };
      if (!rec.requestedAt) rec.requestedAt = now();
      if (rec.executionStatus === EXEC_STATUS.UNKNOWN || (rec.stage === 'DISPATCHED' && !rec.finishedAt) || (rec.stage === 'DISPATCH_INTENT' && !rec.finishedAt) || (rec.commitDispatched === true && !rec.finishedAt)) {
        // A durable dispatch intent (or a non-terminal dispatched record) survived the restart: conservative UNKNOWN, never NOT_EXECUTED.
        rec.executionStatus = EXEC_STATUS.UNKNOWN;
        rec.reason = rec.reason || 'SERVICE_RESTARTED';
        rec.reasonCode = rec.reason;
        rec.finishedAt = rec.finishedAt || now();
        if (!rec.dispatchedAt) rec.dispatchedAt = rec.finishedAt;
        rec.commitDispatched = true;
        rec.stage = 'DISPATCHED';
        rec.outcome = 'EXECUTION_UNKNOWN';
      } else if (!rec.finishedAt) {
        // An approval or precheck in progress could not have dispatched: NOT_EXECUTED.
        rec.executionStatus = EXEC_STATUS.NOT_EXECUTED;
        rec.reason = rec.reason || 'SERVICE_RESTARTED';
        rec.reasonCode = rec.reason;
        rec.finishedAt = now();
        rec.outcome = 'NOT_EXECUTED';
      }
      if (!runtime.writeOps.has(rec.opId)) runtime.writeOps.set(rec.opId, rec);
    }
    // Human releases are recorded explicitly in j.released. Any UNKNOWN op that was NOT human-released must be isolated after recovery,
    // even when the worker died after persisting DISPATCH_INTENT but before it could persist the isolation list (crash window).
    for (const op of Array.isArray(j.released) ? j.released : []) { if (typeof op === 'string' && op) runtime.releasedOps.add(op); }
    const persistedIsolation = new Map();
    if (Array.isArray(j.isolation)) { for (const iso of j.isolation) { if (iso && typeof iso.opId === 'string') persistedIsolation.set(iso.opId, iso); } }
    for (const rec of runtime.writeOps.values()) {
      if (rec.executionStatus !== EXEC_STATUS.UNKNOWN) continue;
      if (runtime.releasedOps.has(rec.opId)) continue;
      const iso = persistedIsolation.get(rec.opId) || {};
      runtime.tabIsolation.set(rec.opId, { tabId: Number.isInteger(iso.tabId) ? iso.tabId : rec.tabId, leaseId: iso.leaseId || rec.leaseId || '', targetId: iso.targetId || rec.targetId || '',
        fingerprint: iso.fingerprint || rec.fingerprint || '', opId: rec.opId, approvalId: rec.approvalId || '', tool: rec.tool || '', action: rec.action || '', reason: rec.reason || 'SERVICE_RESTARTED', since: iso.since || now() });
    }
    const keep = new Set(Array.from(runtime.writeOps.keys()));
    for (const op of Array.from(runtime.releasedOps)) { if (!keep.has(op)) runtime.releasedOps.delete(op); }
    trimWriteOps();
  } catch (e) {}
}
// Recovery gate: writes are refused until persisted state has been fully loaded into RECOVERING -> READY.
const writeJournalReady = (async () => {
  try { await loadWriteJournal(); } catch (e) {}
  runtime.lifecycle = 'READY';
  void addLog('sw.recovered', JSON.stringify({ sessionId: runtime.sessionId, ops: runtime.writeOps.size, isolation: runtime.tabIsolation.size }));
})();
function fingerprintOfLease(lease) { return lease && (lease.fingerprint || sanitizeDisplayUrl(lease.url || '')) || ''; }
// Persistent isolation is bound to leaseId/targetId (random per lease grant) and a safe page fingerprint, never to tabId alone.
function isolationForLease(lease) {
  const fp = fingerprintOfLease(lease);
  for (const iso of runtime.tabIsolation.values()) {
    if (iso.leaseId && lease.leaseId && iso.leaseId === lease.leaseId) return iso;
    if (iso.targetId && lease.targetId && iso.targetId === lease.targetId) return iso;
  }
  for (const iso of runtime.tabIsolation.values()) { if (iso.fingerprint && fp && iso.fingerprint === fp) return iso; }
  return null;
}
// Any unresolved isolation that cannot be matched to a currently live shared target locks the whole bridge write path.
function bridgeWriteLockReason() {
  const live = Array.from(runtime.leases.values()).filter((l) => !l.ephemeral);
  for (const iso of runtime.tabIsolation.values()) {
    const matched = live.some((l) => (iso.leaseId && l.leaseId === iso.leaseId) || (iso.targetId && l.targetId === iso.targetId) || (iso.fingerprint && fingerprintOfLease(l) === iso.fingerprint));
    if (!matched) return iso;
  }
  return null;
}
function isolateTab(record) {
  const entry = { tabId: record.tabId, opId: record.opId, approvalId: record.approvalId || '', tool: record.tool || '', action: record.action || '', reason: record.reason || 'EXECUTION_UNKNOWN',
    since: now(), leaseId: record.leaseId || '', targetId: record.targetId || '', fingerprint: record.fingerprint || '' };
  runtime.tabIsolation.set(record.opId, entry);
  void addLog('write.isolation.set', JSON.stringify({ tabId: record.tabId, opId: record.opId, reason: entry.reason }));
}
// Only the control page (chrome.runtime message) can release isolation; WS calls cannot. Release is by opId (persistent identity), not tabId alone.
function releaseIsolation(tabId, opId) {
  let iso = null;
  if (opId) {
    iso = runtime.tabIsolation.get(String(opId));
    if (!iso) return { ok: false, error: 'NO_ISOLATION' };
    if (Number.isInteger(tabId) && iso.tabId !== tabId) return { ok: false, error: 'ISOLATION_TARGET_MISMATCH' };
  } else {
    for (const i of runtime.tabIsolation.values()) { if (i.tabId === tabId) { iso = i; break; } }
    if (!iso) return { ok: false, error: 'NO_ISOLATION' };
  }
  runtime.tabIsolation.delete(iso.opId);
  runtime.releasedOps.add(iso.opId);
  while (runtime.releasedOps.size > WRITE_OPS_LIMIT) runtime.releasedOps.delete(runtime.releasedOps.values().next().value);
  void addLog('write.isolation.released', JSON.stringify({ tabId: iso.tabId, opId: iso.opId }));
  persistWriteJournal();
  return { ok: true, tabId: iso.tabId, opId: iso.opId, releasedOps: runtime.releasedOps.size };
}
function signalReview() {
  // Never broadcast the approval, target or input. Views fetch current state.
  try { chrome.runtime.sendMessage({ type:'review/changed' }).catch(() => {}) } catch (e) {}
}
async function refreshBadge() {
  signalReview();
  const n = runtime.pendingWrites.size;
  try {
    if (chrome.action && typeof chrome.action.setBadgeText === 'function') await chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
    if (n > 0 && chrome.action && typeof chrome.action.setBadgeBackgroundColor === 'function') { try { await chrome.action.setBadgeBackgroundColor({ color: '#d93025' }) } catch (e) {} }
  } catch (e) {}
}
function invalidateWriteApprovals(tabId) {
  const had = runtime.writeApprovals.delete(tabId);
  if (had) void addLog('write.approval.invalidated', 'tabId=' + tabId);
  return had;
}
function failure(code, detail) {
  return Object.assign(new Error(detail || code), { code });
}
function failureWith(code, message, extra) {
  const e = failure(code, message);
  if (extra) Object.assign(e, extra);
  return e;
}
// Uniform fail-closed error: explicit transport/execution split, retryAllowed always false for writes.
function failClosed(code, message, executionStatus, transportStatus, extra) {
  const st = executionStatus || EXEC_STATUS.NOT_EXECUTED;
  const ts = transportStatus || 'OK';
  return failureWith(code, message, { executionStatus: st, reason: code, reasonCode: code, transportStatus: ts, outcome: outcomeOf(st, ts), retryAllowed: false, ...(extra || {}) });
}
function normalizeCancelReason(raw) {
  const r = String(raw || '').trim().toUpperCase();
  if (CANCEL_REASON_ALIASES[r]) return CANCEL_REASON_ALIASES[r];
  if (CANCEL_REASONS.includes(r)) return r;
  if (/^[A-Z][A-Z0-9_]{2,40}$/.test(r)) return r;
  return 'USER_CANCELLED';
}
function cancelInfoFor(task, reason) {
  const rec = task.record;
  const dispatched = !!(rec && (rec.commitDispatched === true || rec.stage === 'DISPATCHED' || rec.stage === 'DISPATCH_INTENT'));
  return { reason, executionStatus: dispatched ? EXEC_STATUS.UNKNOWN : EXEC_STATUS.NOT_EXECUTED, stage: rec ? rec.stage : 'PENDING' };
}
function newOpRecord(fields) {
  return { opId: fields.opId, approvalId: fields.approvalId, tool: fields.tool, action: fields.action, cdpMethod: fields.cdpMethod || '', tabId: fields.tabId, host: fields.host,
    requestId: fields.requestId || '',
    stage: 'PENDING', executionStatus: EXEC_STATUS.NOT_EXECUTED, reason: null, allowed: false, transportStatus: 'OK', retryAllowed: false,
    hostSessionId: fields.hostSessionId || '', extSessionId: runtime.sessionId, paramDigest: '', leaseId: fields.leaseId || '', targetId: fields.targetId || '', fingerprint: fields.fingerprint || '',
    requestedAt: now(), approvedAt: null, dispatchedAt: null, finishedAt: null, commitDispatched: false, preliminarySideEffects: [] };
}
function finalizeWrite(record, executionStatus, reason, allowed, extra) {
  if (record.finishedAt) return record;
  record.executionStatus = executionStatus;
  record.reason = reason || null;
  record.allowed = allowed === true && executionStatus === EXEC_STATUS.SUCCEEDED;
  if (executionStatus === EXEC_STATUS.SUCCEEDED) record.stage = 'SUCCEEDED';
  if (extra && extra.transportStatus && (!record.transportStatus || record.transportStatus === 'OK')) record.transportStatus = extra.transportStatus;
  record.retryAllowed = false;
  record.finishedAt = now();
  writeAudit({ opId: record.opId, approvalId: record.approvalId, tool: record.tool, tabId: record.tabId, host: record.host, action: record.action,
    requestId: record.requestId || '',
    stage: record.stage, allowed: record.allowed, reason: record.reason, executionStatus, transportStatus: record.transportStatus || 'OK', cdpMethod: record.cdpMethod,
    hostSessionId: record.hostSessionId || '', extSessionId: record.extSessionId || runtime.sessionId, preliminary: record.preliminarySideEffects });
  if (executionStatus === EXEC_STATUS.UNKNOWN) isolateTab(record);
  trimWriteOps();
  persistWriteJournal();
  return record;
}
function cancelPendingForTab(tabId, code, message, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  let n = 0;
  for (const task of Array.from(runtime.writeTasks.values())) {
    if (task.tabId !== tabId) continue;
    if (o.exceptOpId && task.opId === o.exceptOpId) continue;
    if (task.abort(code || 'NAVIGATED', message || code || 'write pending cancelled', { pendingOnly: o.pendingOnly === true })) n += 1;
  }
  if (n) { void refreshBadge(); void addLog('write.pending.cancelled', 'tabId=' + tabId + ' n=' + n + ' ' + String(code || '')); }
  return n;
}
function invalidateWriteStateForTab(tabId, code, message, pendingOnly, exceptOpId) {
  invalidateWriteApprovals(tabId);
  cancelPendingForTab(tabId, code, message, { pendingOnly: pendingOnly === true, exceptOpId: exceptOpId || '' });
}
function abortAllWritePending(code, reason) {
  let n = 0;
  for (const p of Array.from(runtime.pendingWrites.values())) {
    runtime.pendingWrites.delete(p.id);
    clearTimeout(p.timer);
    const err = failureWith(code || 'DISCONNECTED', reason || code || 'write pending aborted', { reason: code || 'DISCONNECTED', executionStatus: EXEC_STATUS.NOT_EXECUTED, stage: 'PENDING', opId: p.opId || '', approvalId: p.id, retryAllowed: false });
    if (p.task && !p.task.cancelInfo) { p.task.cancelInfo = { reason: code || 'DISCONNECTED', executionStatus: EXEC_STATUS.NOT_EXECUTED, stage: 'PENDING' }; p.task.aborted = true; p.task.err = err; try { if (p.task.rejectAbort) p.task.rejectAbort(err) } catch (e) {} }
    try { p.reject(err) } catch (e) {}
    n += 1;
  }
  runtime.writeApprovals.clear();
  if (n) void addLog('write.pending.aborted', 'n=' + n + ' ' + String(code || ''));
  void refreshBadge();
  return n;
}
function requestWriteApproval({ task, record, descriptor, timeoutMs }) {
  const id = record.approvalId;
  const ms = Math.max(100, Math.min(Number(timeoutMs) || APPROVAL_TIMEOUT_MS, APPROVAL_TIMEOUT_MS));
  return new Promise((resolve, reject) => {
    const expiresAt = new Date(Date.now() + ms).toISOString();
    const timer = setTimeout(() => {
      const p = runtime.pendingWrites.get(id);
      if (!p) return;
      runtime.pendingWrites.delete(id);
      void refreshBadge();
      const err = failureWith('APPROVAL_TIMEOUT', 'write approval timed out after ' + ms + 'ms; action was NOT executed', { reason: 'APPROVAL_TIMEOUT', reasonCode: 'APPROVAL_TIMEOUT', executionStatus: EXEC_STATUS.NOT_EXECUTED, stage: 'PENDING', opId: record.opId, approvalId: id, retryAllowed: false });
      task.cancelInfo = { reason: 'APPROVAL_TIMEOUT', executionStatus: EXEC_STATUS.NOT_EXECUTED, stage: 'PENDING' };
      task.aborted = true; task.err = err;
      void addLog('write.pending.timeout', JSON.stringify({ id, opId: record.opId, tabId: record.tabId, tool: record.tool, action: record.action, host: record.host }));
      try { if (task.rejectAbort) task.rejectAbort(err) } catch (e) {}
      reject(err);
    }, ms);
    runtime.pendingWrites.set(id, {
      id, opId: record.opId, task, record, detail: descriptor.summary || '', tabId: record.tabId, tool: record.tool, action: record.action,
      host: record.host, origin: descriptor.origin, urlFull: descriptor.urlFull, urlDisplay: descriptor.urlDisplay,
      targetUrlFull: descriptor.targetUrlFull || null, targetDisplay: descriptor.targetDisplay || null, descriptor,
      requestedAt: record.requestedAt, expiresAt, timer, resolve, reject,
    });
    void refreshBadge();
    void addLog('write.pending', JSON.stringify({ id, opId: record.opId, tabId: record.tabId, tool: record.tool, action: record.action, host: record.host }));
  });
}
function newWriteTask(opId, tabId, record) {
  let rejectAbort = null;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject });
  abortPromise.catch(() => {});
  const task = { opId, tabId, record, aborted: false, err: null, cancelInfo: null, abortPromise, rejectAbort, cancelTransport: '' ,
    abort(reason, message, opts) {
      const code = normalizeCancelReason(reason && reason.code ? reason.code : reason);
      if (!record || record.finishedAt || record.stage === 'SUCCEEDED') return false;
      if (opts && opts.pendingOnly && (record.commitDispatched === true || record.stage === 'DISPATCHED' || record.stage === 'DISPATCH_INTENT')) return false;
      if (task.cancelInfo) return true;
      const info = cancelInfoFor(task, code);
      task.cancelInfo = info;
      if (opts && opts.transportStatus) task.cancelTransport = opts.transportStatus;
      task.aborted = true;
      task.err = failureWith(code, message || ('write cancelled: ' + code), { reason: code, reasonCode: code, executionStatus: info.executionStatus, stage: info.stage, opId, approvalId: record.approvalId, retryAllowed: false, transportStatus: task.cancelTransport || 'OK' });
      try { rejectAbort(task.err) } catch (e) {}
      for (const p of runtime.pendingWrites.values()) {
        if (p.task !== task) continue;
        runtime.pendingWrites.delete(p.id);
        clearTimeout(p.timer);
        try { p.reject(task.err) } catch (e) {}
        void refreshBadge();
      }
      return true;
    },
  };
  return task;
}
function abortWriteTaskForTab(tabId, code, message) {
  let n = 0;
  for (const task of Array.from(runtime.writeTasks.values())) {
    if (task.tabId !== tabId) continue;
    if (task.abort(code || 'WRITE_ABORTED', message || code || 'write aborted')) n += 1;
  }
  if (n) void addLog('write.task.abortTab', 'tabId=' + tabId + ' n=' + n + ' ' + String(code || ''));
  return n;
}
function abortAllWriteTasks(code, reason) {
  let n = 0;
  for (const task of Array.from(runtime.writeTasks.values())) {
    if (task.abort(code || 'NOT_CONNECTED', reason || code || 'write aborted')) n += 1;
  }
  if (n) void addLog('write.task.abortAll', 'n=' + n + ' ' + String(code || ''));
  return n;
}
// Best-effort cancel / terminal status receipt. Bound to opId + hostSessionId; a mismatched session can never read or alter another session's op.
function cancelWriteOp(opId, rawReason, hostSessionId) {
  const reason = normalizeCancelReason(rawReason);
  const hs = typeof hostSessionId === 'string' ? hostSessionId : '';
  const task = runtime.writeTasks.get(opId);
  const rec = runtime.writeOps.get(opId);
  if (rec && hs && rec.hostSessionId && hs !== rec.hostSessionId) {
    return { ok: false, opId, approvalId: rec.approvalId || '', hostSessionId: rec.hostSessionId || '', extSessionId: runtime.sessionId, reason: 'SESSION_MISMATCH', receipt: 'SESSION_MISMATCH', executionStatus: EXEC_STATUS.UNKNOWN, stage: rec.stage || 'UNKNOWN', terminal: !!rec.finishedAt, retryAllowed: false };
  }
  if (task && rec && !rec.finishedAt) {
    const wasAborted = !!task.cancelInfo;
    if (!wasAborted) task.abort(reason, 'aborted by host: ' + reason, { transportStatus: (reason === 'HOST_TIMEOUT' || reason === 'USER_CANCELLED' || reason === 'STOPPED') ? reason : 'OK' });
    const info = task.cancelInfo || cancelInfoFor(task, reason);
    const dispatched = info.executionStatus === EXEC_STATUS.UNKNOWN;
    return { ok: true, opId, approvalId: rec.approvalId || '', hostSessionId: rec.hostSessionId || '', extSessionId: runtime.sessionId, paramDigest: rec.paramDigest || '', retryAllowed: false,
      reason: info.reason, reasonCode: info.reason, aborted: !wasAborted, receipt: dispatched ? 'DISPATCHED' : 'NOT_DISPATCHED', executionStatus: info.executionStatus, outcome: outcomeOf(info.executionStatus, 'OK'), stage: info.stage, terminal: !dispatched };
  }
  if (rec) {
    const dispatched = rec.commitDispatched === true || rec.stage === 'DISPATCHED' || rec.stage === 'DISPATCH_INTENT';
    return { ok: true, opId, approvalId: rec.approvalId || '', hostSessionId: rec.hostSessionId || '', extSessionId: runtime.sessionId, paramDigest: rec.paramDigest || '', retryAllowed: false,
      reason: rec.reason || reason, reasonCode: rec.reason || reason, aborted: false, alreadyFinished: true, receipt: rec.executionStatus === EXEC_STATUS.UNKNOWN ? 'UNKNOWN' : (dispatched ? 'DISPATCHED' : 'NOT_DISPATCHED'),
      executionStatus: rec.executionStatus, outcome: outcomeOf(rec.executionStatus, rec.transportStatus || 'OK'), stage: rec.stage, terminal: true };
  }
  // No record: conservative receipt; caller must treat the outcome as EXECUTION_UNKNOWN.
  return { ok: false, opId, approvalId: '', extSessionId: runtime.sessionId, reason, reasonCode: reason, aborted: false, receipt: 'UNKNOWN', executionStatus: EXEC_STATUS.UNKNOWN, outcome: 'EXECUTION_UNKNOWN', stage: 'UNKNOWN', terminal: false, retryAllowed: false };
}
async function markAgentTab(tabId) {
  if (runtime.agentTabs.has(tabId)) return;
  try {
    if (chrome.tabs && typeof chrome.tabs.group === 'function') {
      const groupId = await chrome.tabs.group({ tabIds: [tabId] });
      if (chrome.tabGroups && typeof chrome.tabGroups.update === 'function' && groupId !== undefined && groupId !== null) {
        try { await chrome.tabGroups.update(groupId, { title: 'DSH Agent', color: 'blue' }) } catch (e) {}
      }
      runtime.agentTabs.add(tabId);
      void addLog('tabgroup.mark', 'tabId=' + tabId + ' groupId=' + String(groupId));
    }
  } catch (e) { void addLog('tabgroup.unavailable', 'tabId=' + tabId + ' ' + String(e && e.message || e)); }
}
function unmarkAgentTab(tabId) {
  if (!runtime.agentTabs.has(tabId)) return;
  runtime.agentTabs.delete(tabId);
  try { if (chrome.tabs && typeof chrome.tabs.ungroup === 'function') { const p = chrome.tabs.ungroup([tabId]); if (p && p.catch) p.catch(() => {}); } } catch (e) {}
  void addLog('tabgroup.unmark', 'tabId=' + tabId);
}
function denyOrExpirePending(p, reasonCode, message) {
  const task = p.task; const rec = p.record;
  const err = failureWith(reasonCode, message, { reason: reasonCode, reasonCode, executionStatus: EXEC_STATUS.NOT_EXECUTED, stage: rec.stage || 'PENDING', opId: rec.opId, approvalId: p.id, retryAllowed: false });
  task.cancelInfo = { reason: reasonCode, executionStatus: EXEC_STATUS.NOT_EXECUTED, stage: rec.stage || 'PENDING' };
  task.aborted = true; task.err = err;
  try { if (task.rejectAbort) task.rejectAbort(err) } catch (e) {}
  try { p.reject(err) } catch (e) {}
}
function resolvePendingWrite(id, approve) {
  const p = runtime.pendingWrites.get(id);
  if (!p) return { ok: false, error: 'NO_PENDING' };
  runtime.pendingWrites.delete(id);
  clearTimeout(p.timer);
  void refreshBadge();
  if (p.task.aborted || runtime.writeTasks.get(p.task.opId) !== p.task || Date.now() >= Date.parse(p.expiresAt)) {
    if (!p.task.cancelInfo) denyOrExpirePending(p, 'APPROVAL_TIMEOUT', 'approval expired');
    return { ok: false, error: 'EXPIRED_OR_CANCELLED' };
  }
  if (approve) {
    const approvedAt = now();
    const approval = Object.freeze({
      ...p.descriptor,
      id, opId: p.opId, tabId: p.tabId, tool: p.tool, action: p.action, host: p.host, origin: p.origin, urlFull: p.urlFull,
      urlDisplay: p.urlDisplay, targetUrlFull: p.targetUrlFull, targetDisplay: p.targetDisplay, descriptor: p.descriptor,
      detail: p.detail, requestedAt: p.requestedAt, expiresAt: p.expiresAt, approvedAt,
    });
    runtime.writeApprovals.set(p.tabId, approval);
    void addLog('write.approved', JSON.stringify({ id, opId: p.opId, tabId: p.tabId, tool: p.tool, action: p.action, host: p.host }));
    void markAgentTab(p.tabId);
    p.resolve({ approved: true, id, opId: p.opId });
  } else {
    void addLog('write.denied', JSON.stringify({ id, opId: p.opId, tabId: p.tabId, tool: p.tool, action: p.action, host: p.host }));
    denyOrExpirePending(p, 'USER_DENIED', 'user denied the write action');
  }
  return { ok: true, id, approved: !!approve };
}
function validWriteApproval(tabId, approvalId, opId, action, tool) {
  const a = runtime.writeApprovals.get(tabId);
  if (!a) return null;
  if (a.id !== approvalId || a.opId !== opId) return null;
  if (a.action !== action || (tool && a.tool !== tool)) return null;
  if (a.tabId !== tabId) return null;
  return a;
}
function withTabWriteLock(tabId, fn) {
  // Per-tab serial write queue: a second write waits for the first to reach a terminal state.
  const prev = runtime.tabWriteChains.get(tabId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  runtime.tabWriteChains.set(tabId, tail);
  tail.then(() => { if (runtime.tabWriteChains.get(tabId) === tail) runtime.tabWriteChains.delete(tabId); });
  return run;
}

function scheduleReconnect() {
  if (runtime.reconnectTimer) return
  runtime.reconnectAttempts += 1
  if (runtime.reconnectAttempts > 5) { addLog('reconnect.giveup', 'attempts > 5; relying on alarms'); return }
  const attempt = runtime.reconnectAttempts
  const delay = Math.min(30000, 1000 * Math.pow(2, attempt))
  runtime.reconnectTimer = setTimeout(async () => {
    runtime.reconnectTimer = null
    const { probePort } = await chrome.storage.local.get('probePort')
    if (!probePort) return
    if (runtime.ws && runtime.ws.readyState <= 1) return
    await addLog('reconnect.attempt', 'n=' + attempt + ' port=' + probePort)
    await connectToPort(Number(probePort))
  }, delay)
}

// Single-flight connect (t22). On open: pair with pairingCode when present, else hello with token.
function connectToPort(port) {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 1 || p > 65535) return Promise.resolve({ ok: false, error: 'invalid port' })
  if (runtime.connectPromise) return runtime.connectPromise
  if (runtime.ws && runtime.connectPort === p && (runtime.ws.readyState === 0 || runtime.ws.readyState === 1)) {
    return Promise.resolve(runtime.helloOk ? { ok: true, reused: true, state: 1 } : { ok: false, reused: true, state: 0, error: 'connection already in progress' })
  }
  closeSocket('replace')
  runtime.helloOk = false
  runtime.lastError = ''
  runtime.connectPort = p
  let settle = null
  const promise = new Promise((resolve) => { settle = resolve })
  runtime.connectPromise = promise
  let settled = false
  let timer = null
  const finish = (r) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); if (runtime.connectPromise === promise) runtime.connectPromise = null; settle(r) }
  const sock = new WebSocket('ws://127.0.0.1:' + p + '/ws')
  runtime.ws = sock
  chrome.storage.local.set({ probePort: p }).catch(() => {})
  timer = setTimeout(() => { finish({ ok: false, error: 'hello timeout' }); try { sock.close() } catch {} }, 5000)
  sock.onopen = () => {
    try {
      void addLog('ws.onopen.debug', 'pairingCode=' + (runtime.pairingCode ? 'set' : 'null') + ' token=' + (runtime.token ? 'set' : 'null'))
      if (runtime.pairingCode) { void addLog('ws.pair.sent', ''); sock.send(JSON.stringify({ type: 'pair', code: runtime.pairingCode, extId: chrome.runtime.id, protocol: 1, version: chrome.runtime.getManifest().version })) }
      else if (runtime.token) sock.send(JSON.stringify({ type: 'hello', token: runtime.token, extId: chrome.runtime.id, protocol: 1, version: chrome.runtime.getManifest().version }))
      else { finish({ ok: false, error: 'no token: enter the pairing code from the pairing-code file' }); try { sock.close(1000, 'no token') } catch {} }
    } catch (e) { finish({ ok: false, error: String(e) }) }
  }
  sock.onmessage = (ev) => {
    let msg = null
    try { msg = JSON.parse(String(ev.data)) } catch { return }
    if (!msg || typeof msg.type !== 'string') return
    if (msg.type === 'hello_ok' || msg.type === 'pair_ok') {
      runtime.helloOk = true; runtime.reconnectAttempts = 0
      runtime.allowedHosts = Array.isArray(msg.allowedHosts) ? msg.allowedHosts : []
      runtime.bgCatalog = { publicDomains: Array.isArray(msg.backgroundPublicDomains) ? msg.backgroundPublicDomains : [], loginDomains: Array.isArray(msg.backgroundLoginDomains) ? msg.backgroundLoginDomains : [], allowedOps: Array.isArray(msg.backgroundAllowedOps) ? msg.backgroundAllowedOps : [] }
      runtime.lastHelloOk = { protocol: msg.protocol ?? null, server: msg.server ?? 'dsh-edge-bridge', port: msg.port ?? null, at: now() }
      if (msg.type === 'pair_ok' && msg.token) { runtime.token = msg.token; runtime.pairingCode = null; chrome.storage.local.set({ bridgeToken: msg.token }).catch(() => {}) }
      startKeepalive(sock)
      void addLog(msg.type === 'pair_ok' ? 'ws.pair_ok' : 'ws.hello_ok', JSON.stringify(runtime.lastHelloOk))
      finish({ ok: true })
    } else if (msg.type === 'rotate_ok' && msg.token) {
      runtime.token = msg.token; chrome.storage.local.set({ bridgeToken: msg.token }).catch(() => {}); void addLog('ws.rotate_ok', '')
    } else if (msg.type === 'revoke_ok') {
      runtime.token = null; runtime.helloOk = false; chrome.storage.local.remove(['bridgeToken', 'probePort']).catch(() => {}); clearLeases('revoked'); void addLog('ws.revoke_ok', ''); try { sock.close(1000, 'revoked') } catch {}
    } else if (msg.type === 'event' && msg.name === 'revoked') {
      runtime.token = null; runtime.helloOk = false; chrome.storage.local.remove(['bridgeToken', 'probePort']).catch(() => {}); clearLeases('revoked'); void addLog('ws.revoked_event', ''); try { sock.close(1000, 'revoked') } catch {}
    } else if (msg.type === 'ping') {
      try { sock.send(JSON.stringify({ type: 'pong', id: msg.id ?? null, t: Date.now() })) } catch {}
    } else if (msg.type === 'pong') { runtime.lastPongAt = now()
    } else if (msg.type === 'error') {
      runtime.lastError = String(msg.code || '') + ': ' + String(msg.message || '')
      void addLog('ws.error_message', runtime.lastError)
      if (!settled) finish({ ok: false, error: runtime.lastError })
    } else if (msg.type === 'call') {
      void handleCall(msg).then((result) => { if (sock.readyState === 1) { try { sock.send(JSON.stringify({ type: 'result', id: msg.id, ...result })) } catch {} } })
    }
  }
  sock.onclose = (ev) => {
    if (runtime.ws === sock) {
      runtime.ws = null; runtime.helloOk = false; stopKeepalive()
      runtime.lastClose = { code: ev.code, reason: String(ev.reason || ''), at: now() }
      void addLog('ws.close', 'code=' + ev.code + ' reason=' + String(ev.reason || ''))
      clearLeases('disconnect')
      scheduleReconnect()
    }
    finish({ ok: false, error: 'closed ' + ev.code })
  }
  sock.onerror = () => { runtime.lastError = 'websocket error'; if (!settled) finish({ ok: false, error: 'websocket error' }) }
  return promise
}

const READ_EXPR = "(() => { const T=(document.body&&document.body.innerText)||''; const seen=new Set(); const links=[]; for (const a of document.querySelectorAll('a[href]')) { const href=a.href; if(!href||seen.has(href)) continue; seen.add(href); links.push({text:((a.textContent||'').trim()).slice(0,200), href}); if(links.length>=20) break; } return {title:document.title, url:location.href, text:T.slice(0,80000), links}; })()"
const SNAP_EXPR = "(() => { const T=(document.body&&document.body.innerText)||''; const els=Array.from(document.querySelectorAll('a,button,input,select,textarea,[role=button]')).slice(0,200).map((e,i)=>({ref:'e'+i, role:(e.getAttribute('role')||e.tagName.toLowerCase()), name:((e.innerText||e.getAttribute('aria-label')||e.getAttribute('placeholder')||e.getAttribute('name')||'').trim()).slice(0,120), href:(e.tagName==='A'?e.href:undefined)})); return {title:document.title,url:location.href,text:T.slice(0,80000),elements:els}; })()"

function snapshotExpr(tabId) {
  return '(() => { /*dsh-snapshot*/ const RK = ' + JSON.stringify(newDocKey(tabId)) + '; ' + PAGE_FNS + '; return pageSnapshotEntry(RK); })()'
}

const busy = new Set()
async function timed(stage, promise, ms) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(failure(stage + '_TIMEOUT')), ms)
    })])
  } finally { clearTimeout(timer) }
}
async function releaseOwned(tabId) {
  runtime.tabContexts.delete(tabId)
  if (!runtime.attached.has(tabId)) return
  await timed('DETACH', chrome.debugger.detach({tabId}), 2000)
  runtime.attached.delete(tabId)
}
async function ensureAttached(tabId) {
  if (runtime.attached.has(tabId)) return
  try {
    await chrome.debugger.attach({ tabId }, '1.3')
    runtime.attached.add(tabId)
    runtime.tabContexts.delete(tabId)
    void addLog('debug.attached', 'tabId=' + tabId)
  } catch (e) {
    if (/already attached/i.test(String(e))) throw failure('DEBUGGER_BUSY', String(e))
    throw e
  }
}
async function evaluate(tabId, stage, expression, ms) {
  void addLog('debug.' + stage + '.begin', 'tabId=' + tabId)
  const r = await timed(stage, chrome.debugger.sendCommand({tabId}, 'Runtime.evaluate',
    {expression, returnByValue:true, awaitPromise:false}), ms)
  if (r?.exceptionDetails || !r?.result || !('value' in r.result)) throw failure(stage + '_EVAL_ERROR')
  void addLog('debug.' + stage + '.done', 'tabId=' + tabId)
  return r.result.value
}
function checkSite(t) {
    if (!allowedFetchUrl(t.url)) throw failure('HOST_NOT_ALLOWED')
    if (t.incognito) throw failure('PRIVATE_TAB')
}
// R56: lifecycle states are READY / TAB_FROZEN / TAB_DISCARDED / TAB_LOADING, or 'unknown' when the browser omits fields.
function computePageState(t) {
  if (!t || typeof t !== 'object') return 'unknown'
  const hasDiscarded = typeof t.discarded === 'boolean'
  const hasFrozen = typeof t.frozen === 'boolean'
  const hasStatus = typeof t.status === 'string'
  if ((hasDiscarded && t.discarded === true) || (hasStatus && t.status === 'unloaded')) return 'TAB_DISCARDED'
  if (hasFrozen && t.frozen === true) return 'TAB_FROZEN'
  if (t.pendingUrl || (hasStatus && t.status !== 'complete')) return 'TAB_LOADING'
  if (hasDiscarded && t.discarded === false && hasFrozen && t.frozen === false && hasStatus && t.status === 'complete') return 'READY'
  return 'unknown'
}
function pageState(t) { return computePageState(t) }
function stateFailure(state, waitedMs) {
  if (state === 'TAB_FROZEN') return failure('TAB_FROZEN', 'TAB_FROZEN: the tab is frozen by Edge, so page scripts cannot run. In the control page click 恢复并切换 for this tab, wait until it is READY, share it read-only again, then retry at most once. No automatic screenshot/CUA/keyboard-mouse fallback.')
  if (state === 'TAB_DISCARDED') return failure('TAB_DISCARDED', 'TAB_DISCARDED: the tab was discarded by Edge. Restore it from the control page (恢复并切换); the browser may reload the page automatically. Then share it read-only again and retry at most once.')
  if (state === 'TAB_LOADING') return failure('TAB_LOADING', 'TAB_LOADING: the tab is still loading' + (waitedMs ? ' after waiting ' + waitedMs + 'ms' : '') + '; wait for it to finish and retry at most once (no automatic reload/activation).')
  if (state === 'unknown') return failure('TAB_STATE_UNKNOWN', 'TAB_STATE_UNKNOWN: the browser did not report discarded/frozen/status for this tab, so READY cannot be assumed. Check the tab in Edge or re-share it; no page script was run.')
  return failure(String(state || 'TAB_STATE_UNKNOWN'), String(state || 'TAB_STATE_UNKNOWN'))
}

async function collect(tabId, method, params) {
  const lease = runtime.leases.get(tabId)
  if (!lease || !leaseAuthorized(lease)) throw missingLeaseFailure(tabId)
  if (busy.has(tabId)) throw failure('TAB_BUSY', 'TAB_BUSY: tab ' + tabId + ' already has an in-flight operation; wait for it to finish')
  busy.add(tabId)
  const wantedWait = params && Number.isFinite(Number(params.waitMs)) ? Number(params.waitMs) : READ_WAIT_DEFAULT_MS
  const waitMs = Math.max(0, Math.min(wantedWait, READ_WAIT_MAX_MS))
  const waitDeadline = Date.now() + waitMs
  const getTab = async () => {
    let t
    try { t = await timed('TAB', chrome.tabs.get(tabId), 1500) }
    catch (e) {
      if (e && e.code === 'TAB_TIMEOUT') throw failure('TAB_TIMEOUT', 'TAB_TIMEOUT: could not read the tab lifecycle within 1500ms; no content was read.')
      if (isTabClosedError(e)) { dropLease(tabId, 'tab closed', true, { code: 'TAB_CLOSED' }); throw missingLeaseFailure(tabId) }
      throw failure('TAB_GET_FAILED', 'TAB_GET_FAILED: could not read tab state: ' + String(e && e.message || e).slice(0, 120))
    }
    return t
  }
  const check = async (allowLoadingWait) => {
    const t = await getTab()
    if (runtime.leases.get(tabId) !== lease || !leaseAuthorized(lease) || !t || t.url !== lease.url || t.pendingUrl)
      throw failure('LEASE_CHANGED', 'LEASE_CHANGED: the read lease or tab URL changed while reading; share the tab again if needed.')
    checkSite(t)
    const state = pageState(t)
    if (state === 'READY') return t
    if (state === 'TAB_LOADING' && allowLoadingWait && Date.now() < waitDeadline) return null
    void addLog('debug.tabstate', JSON.stringify({ tabId, state, status: t.status, frozen: t.frozen, discarded: t.discarded, active: t.active }))
    throw stateFailure(state, allowLoadingWait && state === 'TAB_LOADING' ? waitMs : 0)
  }
  const waitReady = async () => {
    while (true) {
      const t = await check(true)
      if (t) return t
      await restoreSleep(Math.min(120, Math.max(10, waitDeadline - Date.now())))
    }
  }
  try {
    await waitReady()
    await ensureAttached(tabId)
    await check(false)
    let result
    if (method === 'page.screenshot') {
      const r = await timed('SCREENSHOT', chrome.debugger.sendCommand({tabId}, 'Page.captureScreenshot', {format:'png'}), 8000)
      if (!r?.data) throw failure('EMPTY_SCREENSHOT')
      result = {data:r.data, mime:'image/png'}
    } else {
      await evaluate(tabId, 'TITLE', 'document.title', 3000)
      await check(false)
      const read = method === 'page.read'
      if (read) {
        result = await evaluate(tabId, 'BODY', READ_EXPR, 8000)
        if (!result || result.url !== lease.url) throw failure('LEASE_CHANGED')
      } else {
        // R48: snapshots and element identities are created inside the isolated execution world (private from page scripts).
        const isoCtx = await ensureIsolatedContext(tabId)
        result = await isoEval(tabId, 'SNAPSHOT', snapshotExpr(tabId), 8000, isoCtx)
        if (!result || result.url !== lease.url) throw failure('LEASE_CHANGED')
        if (typeof result.snapshotId !== 'string' || !result.snapshotId || typeof result.docToken !== 'string' || !result.docToken) throw failure('SNAPSHOT_FAILED')
        result = { ...result, frameId: isoCtx.frameId, loaderId: isoCtx.loaderId, contextId: isoCtx.contextId }
      }
    }
    await check(false)
    if (method === 'page.snapshot') runtime.lastSnapshotByTab.set(tabId, { snapshotId: result.snapshotId, docToken: result.docToken, url: result.url, frameId: result.frameId, loaderId: result.loaderId, contextId: result.contextId, at: now() })
    runtime[method === 'page.read' ? 'lastReadAt' : method === 'page.snapshot' ? 'lastSnapshotAt' : 'lastScreenshotAt'] = now()
    return {ok:true, result}
  } catch (e) {
    void addLog('debug.failed', 'tabId=' + tabId + ' ' + (e.code || e.message))
    if (runtime.attached.has(tabId)) {
      try { await releaseOwned(tabId) }
      catch { dropLease(tabId, 'cleanup failed', true); void addLog('debug.cleanup.failed', String(tabId)) }
    }
    throw e
  } finally { busy.delete(tabId) }
}

function isPublicHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/\.$/, '')
  if (!h || h.length > 253 || h.includes(':') || h.startsWith('.') || h.endsWith('.')) return false
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return false
  const blocked = ['local', 'localhost', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'arpa', 'corp', 'private']
  if (blocked.some((s) => h === s || h.endsWith('.' + s))) return false
  const labels = h.split('.')
  if (labels.length < 2) return false
  if (!labels.every((l) => l.length >= 1 && l.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l))) return false
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(labels[labels.length - 1])) return false
  return true
}
function sensitiveTargetReason(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''))
    if (BG_SENSITIVE_PATH_RE.test(u.pathname)) return 'path'
    for (const k of u.searchParams.keys()) { if (BG_SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) return 'query:' + k }
    return ''
  } catch { return 'invalid' }
}
function hostAllowed(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '')
  if (!h) return false
  return runtime.allowedHosts.some(raw => {
    const p = String(raw).trim().toLowerCase().replace(/\.$/, '')
    if (!p) return false
    if (p === '*') return isPublicHost(h)
    if (p.startsWith('*.')) { const suffix = p.slice(1); return h.endsWith(suffix) && h.length > suffix.length }
    return h === p
  })
}
function allowedFetchUrl(u) {
  try {
    const x = new URL(u)
    if (!/^https?:$/.test(x.protocol)) return false
    const wildcard = runtime.allowedHosts.some((raw) => String(raw).trim().toLowerCase().replace(/\.$/, '') === '*')
    if (!wildcard) return hostAllowed(x.hostname)
    if (x.username || x.password) return false
    if (x.port && x.port !== '80' && x.port !== '443') return false
    const h = x.hostname.toLowerCase().replace(/\.$/, '')
    if (!isPublicHost(h)) return false
    return !sensitiveTargetReason(u)
  } catch { return false }
}
function abortFetchTaskForTab(tabId, code, detail) {
  for (const task of Array.from(runtime.fetchTasks.values())) {
    if (task.tabId === tabId) { try { task.abort(failure(code || 'FETCH_ABORTED', detail || code || 'aborted')) } catch {} }
  }
}
function onDebuggerEvent(source, method, params) {
  const tabId = source && source.tabId
  if (tabId === undefined || tabId === null) return
  if (runtime.bgTabs.has(tabId)) {
    if (method === 'Fetch.requestPaused') { void handleBgFetchPaused(tabId, params || {}); return }
    const bgNs = runtime.bgNavState.get(tabId)
    if (bgNs) {
      if (method === 'Page.frameNavigated' && params && params.frame && !params.frame.parentId) bgNs.frames.push(String(params.frame.url || ''))
      if (method === 'Page.loadEventFired') bgNs.loads += 1
    }
    if (method === 'Page.frameNavigated' || method === 'Page.loadEventFired' || method === 'Fetch.requestPaused') return
  }
  for (const task of Array.from(runtime.fetchTasks.values())) {
    if (task.tabId === tabId && typeof task.onEvent === 'function') { try { task.onEvent(method, params || {}) } catch {} }
  }
  const watchers = runtime.navWatchers.get(tabId)
  if (watchers) { for (const w of Array.from(watchers)) { try { if (typeof w.onEvent === 'function') w.onEvent(method, params || {}) } catch {} } }
}

// page.fetchHtml: ephemeral read-only browser fetch for allowlisted sites, ONLY while the user's
// fetch switch is on. Flow: inactive about:blank tab -> attach -> Network/Page enable -> register
// listeners -> Page.navigate -> wait for real main-document responseReceived + loadEventFired ->
// evaluate outerHTML/location -> validate final URL. finally always detach + drop lease + close tab.
async function fetchHtmlForUrl(params) {
  const url = String(params.url || '')
  const opId = typeof params.opId === 'string' && params.opId ? params.opId : 'local-' + (++runtime.fetchSeq)
  void addLog('fetchhtml.begin', opId + ' ' + auditSafeUrlForLog(url))
  if (runtime.fetchEnabled !== true) throw failure('FETCH_DISABLED', 'fetch is disabled by the user in the DSH Edge Bridge control page')
  if (!Array.isArray(runtime.allowedHosts) || runtime.allowedHosts.length === 0) throw failure('ALLOWLIST_EMPTY', 'allowedHosts is empty; fetch requires a non-empty allowlist')
  let u
  try { u = new URL(url) } catch { throw failure('INVALID_URL', 'invalid url') }
  if (!allowedFetchUrl(url)) throw failure('HOST_NOT_ALLOWED', 'url is not allowed by allowedHosts: ' + u.hostname)
  const timeoutMs = Math.max(200, Math.min(Number(params.timeoutMs) || 30000, 60000))
  const maxBytes = Math.max(1, Math.min(Number(params.maxBytes) || 2000000, 16 * 1024 * 1024))
  const deadline = Date.now() + timeoutMs
  let aborted = false
  let abortErr = null
  let waiter = null
  const task = { opId, tabId: null, attached: false, state: null, onEvent: null,
    abort(err) {
      if (aborted) return
      aborted = true
      abortErr = err || failure('FETCH_ABORTED')
      if (waiter) waiter.reject(abortErr)
    },
  }
  const notify = () => { if (waiter) waiter.resolve() }
  const waitNext = (ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiter = null; reject(failure('FETCH_TIMEOUT', 'timed out waiting for the page (status/load)')) }, Math.max(1, ms))
    waiter = {
      resolve: () => { clearTimeout(timer); waiter = null; resolve() },
      reject: (e) => { clearTimeout(timer); waiter = null; reject(e) },
    }
  })
  runtime.fetchTasks.set(opId, task)
  try {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false })
    if (!tab || !Number.isInteger(tab.id)) throw failure('TAB_CREATE_FAILED', 'could not create temporary tab')
    const tabId = tab.id
    task.tabId = tabId
    if (aborted) throw abortErr
    runtime.leases.set(tabId, { tabId, url: 'about:blank', title: '', grantedAt: now(), owner: 'bridge-fetch', ephemeral: true })
    busy.add(tabId)
    sendWs({ type: 'event', name: 'lease_changed' })
    void addLog('fetchhtml.lease', 'op=' + opId + ' tabId=' + tabId + ' owner=bridge-fetch ephemeral=true')
    await ensureAttached(tabId)
    task.attached = true
    if (aborted) throw abortErr
    await timed('FETCH_ENABLE', chrome.debugger.sendCommand({ tabId }, 'Network.enable', {}), 3000)
    await timed('FETCH_ENABLE', chrome.debugger.sendCommand({ tabId }, 'Page.enable', {}), 3000)
    const ft = await timed('FETCH_FRAMES', chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree', {}), 3000)
    const mainFrameId = (ft && ft.frameTree && ft.frameTree.frame && ft.frameTree.frame.id) || null
    const s = { mainFrameId, mainReqId: null, response: null, loadFired: false, navError: null, blockedUrl: '', lastUrl: url }
    task.state = s
    task.onEvent = (method, p) => {
      if (method === 'Network.requestWillBeSent') {
        if (p.type === 'Document' && (!s.mainFrameId || p.frameId === s.mainFrameId)) {
          s.mainReqId = p.requestId
          s.response = null
          s.loadFired = false
          const reqUrl = p.request && p.request.url
          if (reqUrl && reqUrl !== 'about:blank' && !allowedFetchUrl(reqUrl)) s.blockedUrl = String(reqUrl)
        }
      } else if (method === 'Network.responseReceived') {
        const main = p.type === 'Document' && (s.mainReqId ? p.requestId === s.mainReqId : (!s.mainFrameId || p.frameId === s.mainFrameId))
        if (main) {
          const r = p.response || {}
          const ru = String(r.url || '')
          if (!allowedFetchUrl(ru)) { if (ru) s.blockedUrl = ru }
          else {
            const st = Number(r.status)
            if (Number.isFinite(st)) s.response = { status: st, mimeType: String(r.mimeType || ''), url: ru }
          }
        }
      } else if (method === 'Network.loadingFailed') {
        if (s.mainReqId && p.requestId === s.mainReqId) s.navError = String(p.errorText || 'loading failed')
      } else if (method === 'Page.loadEventFired') {
        s.loadFired = true
      } else if (method === 'Page.frameNavigated') {
        const f = p.frame || {}
        if (!f.parentId && (!s.mainFrameId || f.id === s.mainFrameId)) {
          if (!s.mainFrameId && f.id) s.mainFrameId = f.id
          const fu = String(f.url || '')
          if (fu && fu !== 'about:blank') { if (!allowedFetchUrl(fu)) s.blockedUrl = fu; else s.lastUrl = fu }
        }
      } else if (method === 'Page.navigatedWithinDocument') {
        const nu = String(p.url || '')
        if (nu && !allowedFetchUrl(nu)) s.blockedUrl = nu
      }
      notify()
    }
    if (aborted) throw abortErr
    const nav = await timed('FETCH_NAV', chrome.debugger.sendCommand({ tabId }, 'Page.navigate', { url }), 5000)
    if (nav && nav.errorText) throw failure('NAVIGATION_FAILED', String(nav.errorText))
    while (true) {
      if (aborted) throw abortErr
      if (s.navError) throw failure('NAVIGATION_FAILED', s.navError)
      if (s.blockedUrl) {
        try { await timed('FETCH_STOP', chrome.debugger.sendCommand({ tabId }, 'Page.stopLoading', {}), 1500) } catch {}
        throw failure('FINAL_URL_NOT_ALLOWED', 'navigation url is not in allowedHosts: ' + auditSafeUrlForLog(s.blockedUrl))
      }
      if (s.response && s.loadFired) break
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw failure('FETCH_TIMEOUT', 'timed out waiting for the page (status/load)')
      await waitNext(remaining)
    }
    if (aborted) throw abortErr
    const ev = await timed('FETCH', chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: "(() => ({ html: document.documentElement ? document.documentElement.outerHTML : '', url: location.href }))()", returnByValue: true, awaitPromise: false }), 8000)
    if (!ev || ev.exceptionDetails || !ev.result || !ev.result.value) throw failure('FETCH_EVAL_ERROR', 'could not read rendered html')
    const val = ev.result.value
    const html = typeof val.html === 'string' ? val.html : ''
    const finalUrl = String(val.url || s.response.url || url)
    if (!allowedFetchUrl(finalUrl)) throw failure('FINAL_URL_NOT_ALLOWED', 'final url is not in allowedHosts: ' + auditSafeUrlForLog(finalUrl))
    if (!html) throw failure('EMPTY_HTML', 'rendered document is empty')
    const statusCode = s.response.status
    if (typeof statusCode !== 'number' || !Number.isFinite(statusCode)) throw failure('NO_STATUS', 'no main-document HTTP status observed')
    const mimeType = s.response.mimeType || ''
    const bytes = new TextEncoder().encode(html)
    const truncated = bytes.length > maxBytes
    const outHtml = truncated ? new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, maxBytes)) : html
    void addLog('fetchhtml.done', 'op=' + opId + ' tabId=' + tabId + ' status=' + statusCode + ' mime=' + mimeType + ' len=' + outHtml.length + ' truncated=' + truncated)
    return { ok: true, html: outHtml, finalUrl, statusCode, mimeType, truncated }
  } catch (e) {
    const err = e && e.code ? e : failure('FETCH_FAILED', String(e && e.message || e))
    void addLog('fetchhtml.error', 'op=' + opId + ' ' + String(err.code || 'FETCH_FAILED') + ' ' + String(err.message || '').replace(/\?[^\s]*/g, '').slice(0, 200))
    throw err
  } finally {
    task.onEvent = null
    waiter = null
    runtime.fetchTasks.delete(opId)
    const tabId = task.tabId
    if (tabId !== null && tabId !== undefined) {
      busy.delete(tabId)
      if (task.attached || runtime.attached.has(tabId)) {
        try { await timed('DETACH', chrome.debugger.detach({ tabId }), 2000) } catch {}
      }
      runtime.attached.delete(tabId)
      dropLease(tabId, 'fetch finished', true)
      try { await timed('TAB_REMOVE', chrome.tabs.remove(tabId), 2000) } catch {}
      void addLog('fetchhtml.cleanup', 'op=' + opId + ' tabId=' + tabId)
    }
  }
}

function writeLeaseFor(tabId) {
  const lease = runtime.leases.get(tabId);
  if (!lease || !runtime.helloOk) throw failure('TAB_NOT_SHARED');
  if (lease.ephemeral) throw failure('TAB_NOT_SHARED', 'temporary fetch tab cannot be written');
  return lease;
}
function hostOfUrl(url) { try { return new URL(url).hostname.toLowerCase() } catch (e) { return ''; } }
function originOfUrl(url) { try { return new URL(url).origin } catch (e) { return ''; } }
async function checkWriteLease(tabId, lease) {
  const t = await timed('TAB', chrome.tabs.get(tabId), 1500);
  if (runtime.leases.get(tabId) !== lease || !runtime.helloOk || t.url !== lease.url || t.pendingUrl) throw failure('LEASE_CHANGED');
  checkSite(t);
  const state = pageState(t);
  if (state !== 'READY') throw stateFailure(state);
  return t;
}

// ---------- R48: isolated execution world (private to the extension, page scripts cannot read or monkey-patch its registry) ----------
async function ensureIsolatedContext(tabId) {
  const t = await timed('TAB', chrome.tabs.get(tabId), 1500);
  // R48b real-Edge finding: resolve runs before the old post-approval attach step, so the debugger must be attached here first.
  try { await ensureAttached(tabId); } catch (e) {
    runtime.tabContexts.delete(tabId);
    throw failClosed('ISOLATED_WORLD_UNAVAILABLE', 'debugger could not be attached for an isolated execution world; write path fails closed', EXEC_STATUS.NOT_EXECUTED);
  }
  let ft;
  try {
    ft = await timed('FRAME_TREE', chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree', {}), 2500);
  } catch (e) {
    runtime.tabContexts.delete(tabId);
    throw failClosed('ISOLATED_WORLD_UNAVAILABLE', 'could not read the main-frame identity for an isolated execution world; write path fails closed', EXEC_STATUS.NOT_EXECUTED);
  }
  const frame = ft && ft.frameTree && ft.frameTree.frame;
  if (!frame || !frame.id) throw failClosed('ISOLATED_WORLD_UNAVAILABLE', 'no main frame for an isolated execution world; write path fails closed', EXEC_STATUS.NOT_EXECUTED);
  const loaderId = String(frame.loaderId || '');
  const url = String(frame.url || t.url || '');
  let c = runtime.tabContexts.get(tabId);
  if (c && c.frameId === frame.id && c.loaderId === loaderId && c.url === url) return c;
  let created;
  try {
    try { await timed('PAGE_ENABLE', chrome.debugger.sendCommand({ tabId }, 'Page.enable', {}), 1500); } catch (e) {}
    created = await timed('ISOLATED_WORLD', chrome.debugger.sendCommand({ tabId }, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: ISOLATED_WORLD_NAME, grantUniveralAccess: false }), 2500);
  } catch (e) {
    runtime.tabContexts.delete(tabId);
    throw failClosed('ISOLATED_WORLD_UNAVAILABLE', 'isolated execution world is not available in this browser; write path fails closed (no main-world fallback)', EXEC_STATUS.NOT_EXECUTED);
  }
  const contextId = created && created.executionContextId;
  if (!Number.isInteger(contextId)) {
    runtime.tabContexts.delete(tabId);
    throw failClosed('ISOLATED_WORLD_UNAVAILABLE', 'isolated execution world returned no contextId; write path fails closed', EXEC_STATUS.NOT_EXECUTED);
  }
  c = { tabId, frameId: frame.id, loaderId, url, contextId, worldName: ISOLATED_WORLD_NAME };
  runtime.tabContexts.set(tabId, c);
  void addLog('isolated.world.created', 'tabId=' + tabId + ' frame=' + String(frame.id) + ' loader=' + loaderId.slice(0, 16));
  return c;
}
function isContextGoneError(e) { const m = String(e && e.message || e || ''); return /cannot find context|execution context was destroyed|context was destroyed|no node with given id|node with given id does not belong|target closed|could not find object|invalid remote object|cannot find object|object with given id|inspected target navigated|navigated or closed/i.test(m); }
async function isoEval(tabId, stage, expression, ms, ctx) {
  const c = ctx || await ensureIsolatedContext(tabId);
  let r;
  try {
    r = await timed(stage, chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression, contextId: c.contextId, returnByValue: true, awaitPromise: false }), ms);
  } catch (e) {
    if (isContextGoneError(e)) { runtime.tabContexts.delete(tabId); throw failClosed('DOCUMENT_CHANGED', 'isolated execution context was destroyed; take a fresh snapshot and re-approve', EXEC_STATUS.NOT_EXECUTED); }
    throw e;
  }
  if (r && r.exceptionDetails) throw failClosed(stage + '_EVAL_ERROR', 'isolated world evaluation raised an exception', EXEC_STATUS.NOT_EXECUTED);
  if (!r || !r.result || !('value' in r.result)) throw failClosed(stage + '_EVAL_ERROR', 'isolated world evaluation returned no value', EXEC_STATUS.NOT_EXECUTED);
  return r.result.value;
}
async function bindNodeHandle(tabId, q, ctx, approvalId) {
  const objectGroup = 'dsh-approval-' + approvalId;
  const expr = '(() => { /*dsh-bind-node*/ const Q = ' + JSON.stringify({ rk: newDocKey(tabId), ...q }) + '; ' + PAGE_FNS + '; return pageBindNode(Q); })()';
  let r;
  try {
    r = await timed('BIND_NODE', chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: expr, contextId: ctx.contextId, returnByValue: false, awaitPromise: false, objectGroup }), 2500);
  } catch (e) {
    if (isContextGoneError(e)) { runtime.tabContexts.delete(tabId); throw failClosed('DOCUMENT_CHANGED', 'isolated execution context was destroyed while binding the target', EXEC_STATUS.NOT_EXECUTED); }
    throw e;
  }
  if (!r || r.exceptionDetails || !r.result || !r.result.objectId) throw failClosed('TARGET_CHANGED', 'could not bind a node handle for the approved element; take a fresh snapshot and re-approve', EXEC_STATUS.NOT_EXECUTED);
  return { objectId: r.result.objectId, objectGroup };
}

// ---------- R48 page-side helpers, evaluated ONLY inside the isolated world ----------
function pageNonce() {
  try { const a = new Uint8Array(8); (globalThis.crypto || {}).getRandomValues(a); return Array.from(a).map((b) => b.toString(16).padStart(2, '0')).join(''); }
  catch (e) { return String(Math.random()).slice(2) + String(Date.now()); }
}
function pageEnsureRegistry(RK) {
  let R = globalThis[RK];
  if (!R || typeof R !== 'object') {
    R = { nonce: pageNonce(), seq: 0, snapSeq: 0, els: new Map(), etok: new WeakMap(), snaps: new Map() };
    try { Object.defineProperty(globalThis, RK, { value: R, configurable: true, enumerable: false, writable: false }); } catch (e) { globalThis[RK] = R; }
  }
  return R;
}
function pageLookupRegistry(RK) {
  const R = globalThis[RK];
  return R && typeof R === 'object' ? R : null;
}
function pageToken(R, el) {
  let t = R.etok.get(el);
  if (!t) {
    R.seq += 1;
    t = 'el-' + R.seq.toString(36) + '-' + R.nonce.slice(0, 6);
    R.etok.set(el, t);
    R.els.set(t, el);
    if (R.els.size > 800) {
      for (const [k, v] of R.els) { if (!v || !v.isConnected) R.els.delete(k); }
      while (R.els.size > 800) { const first = R.els.keys().next().value; R.els.delete(first); }
    }
  }
  return t;
}
function pageVisible(el) {
  try {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    if (el.closest && el.closest('[hidden],[aria-hidden="true"]')) return false;
    return true;
  } catch (e) { return false; }
}
function pageDisabled(el) {
  try { return !!(el.disabled === true || el.getAttribute('aria-disabled') === 'true' || (el.matches && el.matches(':disabled'))); } catch (e) { return true; }
}
function pageSafeName(el) {
  try {
    const tag = String(el.tagName || '').toLowerCase();
    let raw = el.getAttribute('aria-label') || el.getAttribute('title') || '';
    if (!raw && tag !== 'input' && tag !== 'textarea' && tag !== 'select') raw = el.innerText || el.textContent || '';
    if (!raw) raw = el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '';
    return String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  } catch (e) { return ''; }
}
function pageDescribe(el) {
  const tag = String(el.tagName || '').toLowerCase();
  const role = String((el.getAttribute && el.getAttribute('role')) || tag).toLowerCase();
  const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
  return { tag, role, type, name: pageSafeName(el) };
}
function pageClickPolicy(el) {
  const tag = String(el.tagName || '').toUpperCase();
  const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
  try { if (window.top !== window.self) return 'FRAME_NOT_ALLOWED'; } catch (e) { return 'FRAME_NOT_ALLOWED'; }
  if (el.ownerDocument !== document) return 'FRAME_NOT_ALLOWED';
  if (pageDisabled(el)) return 'ELEMENT_DISABLED';
  if (!pageVisible(el)) return 'TARGET_HIDDEN';
  const name = pageSafeName(el);
  if (/(支付|付款|下单|购买|删除|注销|退出|登录|注册|确认支付|delete|remove|checkout|purchase|pay\b|login|log\s?in|sign\s?in|sign\s?up|register|logout|log\s?out|submit)/i.test(name)) return 'CONSEQUENTIAL_CONTROL';
  if (tag === 'A') {
    if (el.hasAttribute('download')) return 'CONSEQUENTIAL_CONTROL';
    const href = String(el.getAttribute('href') || '');
    if (!href || href.startsWith('#')) return 'UNSUPPORTED_HREF';
    let u = null;
    try { u = new URL(el.href, location.href); } catch (e) { return 'UNSUPPORTED_HREF'; }
    if (!/^https?:$/.test(u.protocol)) return 'UNSUPPORTED_HREF';
    return '';
  }
  if (tag === 'BUTTON') {
    const type = String(el.getAttribute('type') || 'submit').toLowerCase();
    if (type !== 'button') return 'CONSEQUENTIAL_CONTROL';
    return '';
  }
  if (tag === 'INPUT') {
    const type = String(el.type || '').toLowerCase();
    if (type === 'button') return '';
    if (type === 'submit' || type === 'reset' || type === 'image' || type === 'file') return 'CONSEQUENTIAL_CONTROL';
    return 'UNSUPPORTED_CLICK_CONTROL';
  }
  if (role === 'button') return '';
  return 'UNSUPPORTED_CLICK_CONTROL';
}
function pageTypePolicy(el) {
  const tag = String(el.tagName || '').toUpperCase();
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return 'NOT_EDITABLE';
  if (tag === 'INPUT') {
    const type = String(el.type || el.getAttribute('type') || 'text').toLowerCase();
    if (type !== 'text' && type !== 'search') return 'INPUT_TYPE_NOT_ALLOWED';
  }
  try { if (window.top !== window.self) return 'FRAME_NOT_ALLOWED'; } catch (e) { return 'FRAME_NOT_ALLOWED'; }
  if (el.ownerDocument !== document) return 'FRAME_NOT_ALLOWED';
  if (el.isContentEditable === true || el.hasAttribute('contenteditable')) return 'NOT_EDITABLE';
  if (pageDisabled(el) || el.readOnly === true) return 'ELEMENT_DISABLED';
  if (!pageVisible(el)) return 'TARGET_HIDDEN';
  const ac = String(el.getAttribute('autocomplete') || '').trim().toLowerCase();
  if (ac && ac !== 'off' && ac !== 'on' && ac !== 'search') return 'SENSITIVE_AUTOCOMPLETE';
  const im = String(el.getAttribute('inputmode') || '').toLowerCase();
  if (im === 'numeric' || im === 'tel' || im === 'decimal') return 'SENSITIVE_FIELD';
  const meta = [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('title')].join(' ');
  if (/(pass(word|wd)?|pwd|otp|one.?time|passcode|verification|verify.?code|captcha|密码|口令|验证码|校验码|支付|银行卡|卡号|身份证|cvv|cvc|安全码|payment|credit.?card|card.?number|bank.?account|iban|cc[-_]?num|billing|secret|token|手机号|邮箱|e-?mail|phone|tel\b|user(name)?|账号|用户名)/i.test(meta)) return 'SENSITIVE_FIELD';
  return '';
}
function pageSelectPolicy(el) {
  const tag = String(el.tagName || '').toUpperCase();
  if (tag !== 'SELECT') return 'NOT_SELECT';
  try { if (window.top !== window.self) return 'FRAME_NOT_ALLOWED'; } catch (e) { return 'FRAME_NOT_ALLOWED'; }
  if (el.ownerDocument !== document) return 'FRAME_NOT_ALLOWED';
  if (pageDisabled(el)) return 'ELEMENT_DISABLED';
  if (!pageVisible(el)) return 'TARGET_HIDDEN';
  const meta = [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('autocomplete')].join(' ');
  if (/(pass(word|wd)?|pwd|otp|passcode|verification|verify.?code|密码|验证码|支付|银行卡|卡号|cvv|cvc|安全码|payment|credit.?card|card.?number|bank.?account|iban|cc[-_]?num|billing)/i.test(meta)) return 'SENSITIVE_FIELD';
  return '';
}
function pageResolveTarget(R, Q) {
  if (Q.mode === 'ref') {
    const snap = R.snaps.get(Q.snapshotId);
    if (!snap) return { error: 'STALE_SNAPSHOT' };
    if (snap.url !== String(location.href)) return { error: 'STALE_SNAPSHOT' };
    const token = snap.refs['e' + Q.refIndex];
    if (!token) return { error: 'REF_NOT_FOUND' };
    const el = R.els.get(token);
    if (!el || !el.isConnected || el.ownerDocument !== document) return { error: 'STALE_SNAPSHOT' };
    return { el, token };
  }
  if (Q.mode === 'selector') {
    let list;
    try { list = document.querySelectorAll(Q.selector); } catch (e) { return { error: 'INVALID_SELECTOR' }; }
    if (!list || list.length === 0) return { error: 'SELECTOR_NOT_FOUND' };
    if (list.length > 1) return { error: 'SELECTOR_NOT_UNIQUE', count: list.length };
    const el = list[0];
    if (!el || el.ownerDocument !== document) return { error: 'FRAME_NOT_ALLOWED' };
    return { el, token: pageToken(R, el) };
  }
  return { error: 'INVALID_ARGS' };
}
function pageFindOption(el, A) {
  const opts = Array.from(el.options || []);
  let matches = [];
  if (A.wantValue !== null && A.wantValue !== undefined) matches = opts.filter((o) => String(o.value) === String(A.wantValue));
  else matches = opts.filter((o) => String(o.label || o.textContent || '').trim() === String(A.wantLabel) || String(o.textContent || '').trim() === String(A.wantLabel));
  return { opts, matches };
}
function pageOptionSummary(opt, opts) {
  return { index: typeof opt.index === 'number' ? opt.index : opts.indexOf(opt), value: String(opt.value), label: String(opt.label || opt.textContent || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) };
}
// Read-only resolve used BEFORE approval (isolated world).
function pageResolveEntry(Q) {
  try {
    if (window.top !== window.self) return { ok: false, error: 'FRAME_NOT_ALLOWED' };
    const R = pageEnsureRegistry(Q.rk);
    const got = pageResolveTarget(R, Q);
    if (got.error) return { ok: false, error: got.error, count: got.count || 0 };
    const el = got.el;
    const desc = pageDescribe(el);
    let mainframe = false;
    try { mainframe = el.ownerDocument === document && (!el.ownerDocument.defaultView || el.ownerDocument.defaultView === window.top); } catch (e) { mainframe = false; }
    if (!mainframe) return { ok: false, error: 'FRAME_NOT_ALLOWED' };
    const out = { ok: true, url: String(location.href), docToken: R.nonce, elementToken: got.token, target: desc };
    if (Q.action === 'click') {
      const err = pageClickPolicy(el);
      if (err) return { ok: false, error: err, target: desc };
      return out;
    }
    if (Q.action === 'type') {
      const err = pageTypePolicy(el);
      if (err) return { ok: false, error: err, target: desc };
      return out;
    }
    if (Q.action === 'select') {
      const err = pageSelectPolicy(el);
      if (err) return { ok: false, error: err, target: desc };
      const found = pageFindOption(el, Q);
      if (!found.matches.length) return { ok: false, error: 'OPTION_NOT_FOUND', target: desc };
      if (found.matches.length > 1) return { ok: false, error: 'OPTION_AMBIGUOUS', count: found.matches.length, target: desc };
      const opt = found.matches[0];
      if (opt.disabled === true) return { ok: false, error: 'OPTION_DISABLED', target: desc };
      out.option = pageOptionSummary(opt, found.opts);
      return out;
    }
    return out;
  } catch (e) { return { ok: false, error: 'RESOLVE_FAILED' }; }
}
// Binds a specific DOM node at approval time; the returned node is the CDP node handle kept only in extension memory.
function pageBindNode(Q) {
  try {
    if (window.top !== window.self) return null;
    const R = pageLookupRegistry(Q.rk);
    if (!R) return null;
    const got = pageResolveTarget(R, Q);
    if (got.error) return null;
    if (got.token !== Q.elementToken) return null;
    return got.el;
  } catch (e) { return null; }
}
// Final synchronous execution unit, bound to the approved node via Runtime.callFunctionOn(this === node).
// Verifies approved URL, document nonce, same node, connectivity, uniqueness (selector mode), policy & preliminary side effects before committing.
function pageBoundCommon(el, A) {
  try {
    if (window.top !== window.self) return { error: 'FRAME_NOT_ALLOWED' };
    const R = pageLookupRegistry(A.rk);
    if (!R) return { error: 'DOCUMENT_CHANGED' };
    if (R.nonce !== A.docToken) return { error: 'DOCUMENT_CHANGED' };
    if (String(location.href) !== A.urlFull) return { error: 'URL_CHANGED' };
    let token = A.elementToken;
    if (A.mode === 'ref') {
      const snap = R.snaps.get(A.snapshotId);
      if (!snap || snap.url !== String(location.href)) return { error: 'STALE_SNAPSHOT' };
      token = snap.refs['e' + A.refIndex] || null;
    }
    if (!token || token !== A.elementToken) return { error: 'TARGET_CHANGED' };
    if (!el || !el.isConnected || !document.contains(el) || el.ownerDocument !== document) return { error: 'TARGET_CHANGED' };
    if (R.els.get(A.elementToken) !== el) return { error: 'TARGET_CHANGED' };
    if (A.mode === 'selector') {
      let list;
      try { list = document.querySelectorAll(A.selector); } catch (e) { return { error: 'INVALID_SELECTOR' }; }
      if (!list || list.length === 0) return { error: 'SELECTOR_NOT_FOUND' };
      if (list.length > 1) return { error: 'SELECTOR_NOT_UNIQUE' };
      if (list[0] !== el) return { error: 'TARGET_CHANGED' };
    }
    return { R };
  } catch (e) { return { error: 'TARGET_CHANGED' }; }
}
function pageClickBound(el, A) {
  try {
    const pre = pageBoundCommon(el, A);
    if (pre.error) return { ok: false, error: pre.error, stage: 'PRECHECK', actionTaken: false };
    let err = pageClickPolicy(el);
    if (err) return { ok: false, error: err, stage: 'PRECHECK', actionTaken: false };
    const preliminary = [];
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); preliminary.push('scroll'); } catch (e) {}
    const re1 = pageBoundCommon(el, A);
    if (re1.error) return { ok: false, error: re1.error, stage: 'PRECHECK', actionTaken: false, preliminary };
    err = pageClickPolicy(el);
    if (err) return { ok: false, error: err, stage: 'PRECHECK', actionTaken: false, preliminary };
    try { el.click(); } catch (e) { return { ok: false, error: 'CLICK_FAILED', stage: 'DISPATCHED', actionTaken: null, preliminary }; }
    return { ok: true, tag: String(el.tagName || '').toLowerCase(), role: String((el.getAttribute && el.getAttribute('role')) || el.tagName || '').toLowerCase(), name: pageSafeName(el), href: String(location.href), stage: 'DISPATCHED', actionTaken: true, preliminary };
  } catch (e) { return { ok: false, error: 'CLICK_FAILED', stage: 'DISPATCHED', actionTaken: null }; }
}
function pageTypeBound(el, A) {
  try {
    const pre = pageBoundCommon(el, A);
    if (pre.error) return { ok: false, error: pre.error, stage: 'PRECHECK', actionTaken: false };
    let err = pageTypePolicy(el);
    if (err) return { ok: false, error: err, stage: 'PRECHECK', actionTaken: false };
    const preliminary = [];
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); preliminary.push('scroll'); } catch (e) {}
    const re1 = pageBoundCommon(el, A);
    if (re1.error) return { ok: false, error: re1.error, stage: 'PRECHECK', actionTaken: false, preliminary };
    try { el.focus(); preliminary.push('focus'); } catch (e) { return { ok: false, error: 'FOCUS_FAILED', stage: 'PRECHECK', actionTaken: false, preliminary }; }
    if (document.activeElement !== el) return { ok: false, error: 'FOCUS_MISMATCH', stage: 'PRECHECK', actionTaken: false, preliminary };
    const re2 = pageBoundCommon(el, A);
    if (re2.error) return { ok: false, error: re2.error, stage: 'PRECHECK', actionTaken: false, preliminary };
    err = pageTypePolicy(el);
    if (err) return { ok: false, error: err, stage: 'PRECHECK', actionTaken: false, preliminary };
    const text = String(A.text);
    try {
      const tag = String(el.tagName || '').toUpperCase();
      const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && typeof desc.set === 'function') desc.set.call(el, text); else el.value = text;
      if (String(el.value) !== text) { try { el.value = text; } catch (e) {} }
      if (String(el.value) !== text) return { ok: false, error: 'TYPE_FAILED', stage: 'DISPATCHED', actionTaken: false, preliminary };
      try { el.dispatchEvent(new Event('input', { bubbles: true, composed: true })); } catch (e) {}
      return { ok: true, tag: String(el.tagName || '').toLowerCase(), type: String(el.type || ''), length: text.length, href: String(location.href), stage: 'DISPATCHED', actionTaken: true, preliminary };
    } catch (e) { return { ok: false, error: 'TYPE_FAILED', stage: 'DISPATCHED', actionTaken: null, preliminary }; }
  } catch (e) { return { ok: false, error: 'TYPE_FAILED', stage: 'DISPATCHED', actionTaken: null }; }
}
function pageSelectBound(el, A) {
  try {
    const pre = pageBoundCommon(el, A);
    if (pre.error) return { ok: false, error: pre.error, stage: 'PRECHECK', actionTaken: false };
    let err = pageSelectPolicy(el);
    if (err) return { ok: false, error: err, stage: 'PRECHECK', actionTaken: false };
    const found = pageFindOption(el, A);
    if (!found.matches.length) return { ok: false, error: 'OPTION_NOT_FOUND', stage: 'PRECHECK', actionTaken: false };
    if (found.matches.length > 1) return { ok: false, error: 'OPTION_AMBIGUOUS', stage: 'PRECHECK', actionTaken: false };
    const opt = found.matches[0];
    if (opt.disabled === true) return { ok: false, error: 'OPTION_DISABLED', stage: 'PRECHECK', actionTaken: false };
    const re = pageBoundCommon(el, A);
    if (re.error) return { ok: false, error: re.error, stage: 'PRECHECK', actionTaken: false };
    err = pageSelectPolicy(el);
    if (err) return { ok: false, error: err, stage: 'PRECHECK', actionTaken: false };
    const before = String(el.value);
    try { el.value = String(opt.value); } catch (e) { return { ok: false, error: 'SELECT_FAILED', stage: 'DISPATCHED', actionTaken: null }; }
    if (String(el.value) !== String(opt.value)) return { ok: false, error: 'SELECT_FAILED', stage: 'DISPATCHED', actionTaken: false };
    try { el.dispatchEvent(new Event('input', { bubbles: true, composed: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
    return { ok: true, value: String(el.value), label: String(opt.label || opt.textContent || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80), selectedIndex: typeof opt.index === 'number' ? opt.index : found.opts.indexOf(opt), previousValue: before, href: String(location.href), stage: 'DISPATCHED', actionTaken: true };
  } catch (e) { return { ok: false, error: 'SELECT_FAILED', stage: 'DISPATCHED', actionTaken: null }; }
}
function pageSnapshotEntry(RK) {
  const R = pageEnsureRegistry(RK);
  const T = (document.body && document.body.innerText) || '';
  const nodes = Array.from(document.querySelectorAll('a,button,input,select,textarea,[role=button]')).slice(0, 200);
  R.snapSeq += 1;
  const sid = 'snap-' + R.snapSeq.toString(36) + '-' + R.nonce.slice(0, 6);
  const refs = {};
  const els = nodes.map((e, i) => {
    const ref = 'e' + i;
    try { refs[ref] = pageToken(R, e); } catch (err) {}
    return { ref, role: (e.getAttribute('role') || e.tagName.toLowerCase()), name: ((e.innerText || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('name') || '').trim()).slice(0, 120), href: (e.tagName === 'A' ? e.href : undefined) };
  });
  R.snaps.set(sid, { refs, url: String(location.href), at: Date.now() });
  while (R.snaps.size > 8) { R.snaps.delete(R.snaps.keys().next().value); }
  return { title: document.title, url: location.href, text: T.slice(0, 80000), elements: els, snapshotId: sid, docToken: R.nonce };
}
const PAGE_FNS = [pageNonce, pageEnsureRegistry, pageLookupRegistry, pageToken, pageVisible, pageDisabled, pageSafeName, pageDescribe, pageClickPolicy, pageTypePolicy, pageSelectPolicy, pageResolveTarget, pageFindOption, pageOptionSummary, pageResolveEntry, pageBindNode, pageBoundCommon, pageClickBound, pageTypeBound, pageSelectBound, pageSnapshotEntry].map((f) => f.toString()).join('\n');
function buildResolveExpr(tabId, action, q) {
  const payload = { rk: newDocKey(tabId), action, mode: q.mode, refIndex: q.refIndex, snapshotId: q.snapshotId || null, selector: q.selector || '', wantValue: q.wantValue === undefined ? null : q.wantValue, wantLabel: q.wantLabel === undefined ? null : q.wantLabel };
  return '(() => { /*dsh-resolve*/ const Q = ' + JSON.stringify(payload) + '; ' + PAGE_FNS + '; return pageResolveEntry(Q); })()';
}
// Builds the Runtime.callFunctionOn function bound to the approved node (this === node). Returns { functionDeclaration, payloadJson }.
function buildBoundFunction(action, approval, params) {
  const payload = { rk: newDocKey(approval.tabId), action, urlFull: approval.urlFull, docToken: approval.docToken, elementToken: approval.elementToken, mode: approval.mode, refIndex: approval.refIndex, snapshotId: approval.snapshotId || null, selector: approval.selector || '' };
  if (action === 'type') payload.text = String(params.text);
  if (action === 'select') { payload.wantValue = approval.digestExtra ? approval.digestExtra.value : null; payload.wantLabel = approval.digestExtra ? approval.digestExtra.label : null; }
  const fnName = action === 'click' ? 'pageClickBound' : action === 'type' ? 'pageTypeBound' : 'pageSelectBound';
  const functionDeclaration = 'function(AJson) { /*dsh-write-' + action + '*/ const A = JSON.parse(AJson); ' + PAGE_FNS + '; return ' + fnName + '.call(this, this, A); }';
  return { functionDeclaration, payloadJson: JSON.stringify(payload) };
}
function buildWaitExpr(params) {
  let expr = 'null';
  if (params.ref !== undefined && params.ref !== null && params.ref !== '') {
    const m = /^e(\d+)$/.exec(String(params.ref));
    if (!m) throw failure('INVALID_REF', 'ref must be an element ref from edge_snapshot (e.g. e0)');
    expr = '(document.querySelectorAll(' + JSON.stringify(SNAP_SELECTOR) + ')[' + Number(m[1]) + '] || null)';
  } else {
    const sel = typeof params.selector === 'string' ? params.selector : '';
    if (!sel) throw failure('INVALID_ARGS', 'ref or selector is required');
    if (sel.length > 1000) throw failure('INVALID_ARGS', 'selector is too long');
    expr = 'document.querySelector(' + JSON.stringify(sel) + ')';
  }
  return '(() => { /*dsh-wait*/ let el = null; try { el = ' + expr + ' } catch (e) { return { ok:false, error:"INVALID_SELECTOR" } } if (!el) return { ok:true, present:false, visible:false }; let visible = false; try { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); visible = r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; } catch (e) {} return { ok:true, present:true, visible }; })()';
}
async function writeEval(tabId, stage, expression, ms) {
  const r = await timed(stage, chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false }), ms);
  if (r && r.exceptionDetails) throw failure(stage + '_EVAL_ERROR');
  if (!r || !r.result || !('value' in r.result)) throw failure(stage + '_EVAL_ERROR');
  return r.result.value;
}
async function sha256Hex(str) {
  try {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    const s = String(str);
    for (let i = 0; i < s.length; i++) { h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0; h2 = Math.imul(h2 ^ s.charCodeAt(s.length - 1 - i), 0x85ebca6b) >>> 0; }
    return 'fnv-' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }
}
function digestParamsFor(action, params, extra) {
  if (action === 'type') return { text: String(params.text ?? '') };
  if (action === 'select') {
    const value = extra && extra.value !== undefined ? extra.value : (params.value !== undefined && params.value !== null && params.value !== '' ? String(params.value) : null);
    const label = extra && extra.label !== undefined ? extra.label : (params.label !== undefined && params.label !== null && params.label !== '' ? String(params.label) : null);
    return { value, label };
  }
  if (action === 'navigate') return { url: String(params.url || ''), timeoutMs: Math.max(1000, Math.min(Number(params.timeoutMs) || 15000, 60000)) };
  return {};
}
function digestExtraOf(d) {
  if (d && d.descriptor && d.descriptor.digestExtra) return d.descriptor.digestExtra;
  if (d && d.digestExtra) return d.digestExtra;
  return null;
}
function digestInputs(d, params, extra) {
  return { tool: d.tool, action: d.action, opId: d.opId, approvalId: d.approvalId, tabId: d.tabId, host: d.host, origin: d.origin, leaseEpoch: d.leaseEpoch,
    urlFull: d.urlFull, targetUrlFull: d.targetUrlFull || null, targetDisplay: d.targetDisplay || null, docToken: d.docToken || null, elementToken: d.elementToken || null,
    target: d.target || null, mode: d.mode || '', refIndex: d.refIndex ?? null, snapshotId: d.snapshotId || null, selector: d.selector || '', optionIndex: d.optionIndex ?? null,
    params: digestParamsFor(d.action, params, extra) };
}
async function assertWriteContext(tabId, lease, approval, action) {
  if (!runtime.helloOk) throw failClosed('NOT_CONNECTED', 'bridge is not connected', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  if (runtime.leases.get(tabId) !== lease) throw failClosed('LEASE_CHANGED', 'lease is no longer active', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  if (!approval || approval.action !== action || approval.tool !== ('edge_' + action)) throw failClosed('APPROVAL_INVALID', 'approval does not match this action', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  if ((lease.writeEpoch || 0) !== approval.leaseEpoch) throw failClosed('LEASE_CHANGED', 'lease epoch changed since approval', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  if (lease.url !== approval.urlFull) throw failClosed('LEASE_CHANGED', 'lease url no longer matches approved url', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  const t = await checkWriteLease(tabId, lease);
  if (t.url !== approval.urlFull) throw failClosed('LEASE_CHANGED', 'tab url no longer matches approved url', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  return t;
}
async function assertApprovedContext(tabId, approval) {
  const ctx = await ensureIsolatedContext(tabId);
  if (ctx.frameId !== approval.frameId || ctx.loaderId !== approval.loaderId || ctx.contextId !== approval.contextId || ctx.url !== approval.urlFull) {
    throw failClosed('DOCUMENT_CHANGED', 'frame, document or isolated context changed since approval; action was NOT executed; take a fresh snapshot and re-approve', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  }
  return ctx;
}
// P0-2: durable DISPATCH_INTENT barrier. The command is dispatched only after the awaited journal write succeeded.
async function beginDispatchIntent(record) {
  record.stage = 'DISPATCH_INTENT';
  record.commitDispatched = true;
  if (!record.dispatchedAt) record.dispatchedAt = now();
  const ok = await persistWriteJournalNow();
  if (!ok) {
    record.commitDispatched = false;
    record.stage = 'PRECHECK';
    throw failClosed('JOURNAL_PERSIST_FAILED', 'DISPATCH_INTENT could not be durably persisted; the command was NOT dispatched', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  }
  return true;
}
async function resolveWriteDescriptor(action, ctx) {
  const { tabId, lease, params, tool, opId, approvalId, record } = ctx;
  const host = hostOfUrl(lease.url);
  const origin = originOfUrl(lease.url);
  const leaseEpoch = lease.writeEpoch || 0;
  const hostSessionId = hostSessionOf(params);
  const base = { tool, action, opId, approvalId, tabId, host, origin, leaseEpoch, hostSessionId };
  if (action === 'navigate') {
    const targetUrlFull = String(params.url || '');
    if (!allowedFetchUrl(targetUrlFull)) throw failClosed('HOST_NOT_ALLOWED', 'target url is not in allowedHosts: ' + auditSafeUrlForLog(targetUrlFull), EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
    const targetDisplay = sanitizeDisplayUrl(targetUrlFull);
    const desc = { ...base, urlFull: lease.url, urlDisplay: sanitizeDisplayUrl(lease.url), targetUrlFull, targetDisplay, docToken: null, elementToken: null,
      target: { tag: 'document', role: 'page', type: '', name: hostOfUrl(targetUrlFull), kind: 'navigate' }, mode: 'navigate', refIndex: null, snapshotId: null, selector: '', optionIndex: null,
      actionLabel: '导航', intent: 'navigate', textLength: null, optionLabel: null, digestExtra: null,
      summary: '导航到 ' + targetDisplay + '（主机 ' + hostOfUrl(targetUrlFull) + '）' };
    desc.paramDigest = await sha256Hex(JSON.stringify(digestInputs(desc, params, null)));
    record.paramDigest = desc.paramDigest;
    return { descriptor: Object.freeze(desc) };
  }
  // P0-3: isolated execution world is mandatory; no main-world fallback.
  const isoCtx = await ensureIsolatedContext(tabId);
  let target;
  if (params.ref !== undefined && params.ref !== null && params.ref !== '') {
    const m = /^e(\d+)$/.exec(String(params.ref));
    if (!m) throw failure('INVALID_REF', 'ref must be an element ref from edge_snapshot (e.g. e0)');
    const snap = runtime.lastSnapshotByTab.get(tabId);
    if (!snap) throw failClosed('STALE_SNAPSHOT', 'no valid snapshot for this tab; call edge_snapshot again and ask the user to re-approve', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
    if (snap.url !== lease.url || snap.loaderId !== isoCtx.loaderId || snap.contextId !== isoCtx.contextId || snap.frameId !== isoCtx.frameId) throw failClosed('STALE_SNAPSHOT', 'snapshot does not match the current document; call edge_snapshot again', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
    target = { mode: 'ref', refIndex: Number(m[1]), snapshotId: snap.snapshotId, selector: '' };
  } else {
    const sel = typeof params.selector === 'string' ? params.selector : '';
    if (!sel) throw failure('INVALID_ARGS', 'ref or selector is required');
    if (sel.length > 1000) throw failure('INVALID_ARGS', 'selector is too long');
    target = { mode: 'selector', refIndex: null, snapshotId: null, selector: sel };
  }
  let wantValue = null, wantLabel = null;
  if (action === 'select') {
    wantValue = params.value !== undefined && params.value !== null && params.value !== '' ? String(params.value) : null;
    wantLabel = params.label !== undefined && params.label !== null && params.label !== '' ? String(params.label) : null;
  }
  let v;
  try {
    v = await isoEval(tabId, 'RESOLVE', buildResolveExpr(tabId, action, { ...target, wantValue, wantLabel }), 5000, isoCtx);
  } catch (e) {
    const code = (e && e.code) || 'RESOLVE_FAILED';
    throw failClosed(code, 'could not resolve target before approval: ' + code, EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  }
  if (!v || v.ok !== true) {
    const code = (v && typeof v.error === 'string' && v.error) || 'RESOLVE_FAILED';
    throw failClosed(code, 'target rejected before approval: ' + code, EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  }
  if (v.url !== lease.url) throw failClosed('LEASE_CHANGED', 'page url changed while resolving target', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  if (typeof v.docToken !== 'string' || !v.docToken || typeof v.elementToken !== 'string' || !v.elementToken) throw failClosed('RESOLVE_FAILED', 'page returned no element identity', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  // Bind the actual DOM node handle now (held only in extension memory / pending record); page scripts cannot forge or swap it.
  const handle = await bindNodeHandle(tabId, { mode: target.mode, refIndex: target.refIndex, snapshotId: target.snapshotId, selector: target.selector, elementToken: v.elementToken }, isoCtx, approvalId);
  const rawT = v.target || {};
  const targetSafe = { tag: redactText(rawT.tag, 20), role: redactText(rawT.role, 20), type: redactText(rawT.type, 20), name: redactText(rawT.name, 40), kind: action };
  const textLength = action === 'type' ? String(params.text).length : null;
  const optionLabel = action === 'select' ? redactText(v.option && v.option.label, 40) : null;
  const label = targetSafe.name || '(未命名)';
  const summary = action === 'click' ? ('点击 ' + targetSafe.role + '「' + label + '」')
    : action === 'type' ? ('在 ' + targetSafe.tag + '[' + (targetSafe.type || 'text') + ']「' + label + '」中替换输入 ' + textLength + ' 字符')
    : ('在 select「' + label + '」中选择选项「' + (optionLabel || '(选项)') + '」');
  const digestExtra = action === 'select' ? { value: wantValue, label: wantLabel } : null;
  const desc = { ...base, urlFull: v.url, urlDisplay: sanitizeDisplayUrl(v.url), targetUrlFull: null, targetDisplay: null, docToken: v.docToken, elementToken: v.elementToken,
    target: targetSafe, mode: target.mode, refIndex: target.refIndex, snapshotId: target.snapshotId, selector: target.selector,
    optionIndex: v.option && typeof v.option.index === 'number' ? v.option.index : null,
    actionLabel: action === 'click' ? '点击' : action === 'type' ? '输入' : '选择', intent: action === 'click' ? 'click' : action === 'type' ? 'replace-value' : 'choose-option',
    textLength, optionLabel, digestExtra, summary };
  desc.paramDigest = await sha256Hex(JSON.stringify(digestInputs(desc, params, digestExtra)));
  // In-memory-only identity handles (never persisted, logged, or exposed to the page/model).
  const withHandles = Object.freeze({ ...desc, frameId: isoCtx.frameId, loaderId: isoCtx.loaderId, contextId: isoCtx.contextId, nodeObjectId: handle.objectId, objectGroup: handle.objectGroup });
  record.paramDigest = desc.paramDigest;
  return { descriptor: withHandles };
}
async function runTargetWrite(action, ctx) {
  const { tabId, lease, approval, guard, params, record, step, race } = ctx;
  if (approval.urlFull !== lease.url) throw failClosed('LEASE_CHANGED', 'lease url no longer matches approved url', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  if ((lease.writeEpoch || 0) !== approval.leaseEpoch) throw failClosed('LEASE_CHANGED', 'lease epoch changed since approval', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  guard();
  // Final synchronous unit context check immediately before dispatch (frame/document/epoch/handle).
  await assertApprovedContext(tabId, approval);
  guard();
  // P0-2: persist DISPATCH_INTENT and await confirmation BEFORE the mutating command.
  await beginDispatchIntent(record);
  step('DISPATCHED');
  const built = buildBoundFunction(action, approval, params);
  const runCommand = (async () => {
    try {
      const r = await timed(action.toUpperCase(), chrome.debugger.sendCommand({ tabId }, 'Runtime.callFunctionOn', {
        objectId: approval.nodeObjectId, functionDeclaration: built.functionDeclaration, arguments: [{ value: built.payloadJson }],
        returnByValue: true, awaitPromise: false, objectGroup: approval.objectGroup,
      }), 8000);
      if (r && r.exceptionDetails) {
        const m = String(r.exceptionDetails.text || '') + ' ' + String(r.exceptionDetails.exception && r.exceptionDetails.exception.description || '');
        if (isContextGoneError(m)) { runtime.tabContexts.delete(tabId); return { __invalid: true, error: 'DOCUMENT_CHANGED' }; }
        return { __exception: true };
      }
      if (!r || !r.result || !('value' in r.result)) return { __exception: true };
      return r.result.value;
    } catch (e) {
      if (isContextGoneError(e)) { runtime.tabContexts.delete(tabId); return { __invalid: true, error: 'DOCUMENT_CHANGED' }; }
      throw e;
    }
  })().then(
    (v) => { if (record.finishedAt) void addLog('write.lateResult', JSON.stringify({ opId: record.opId, outcome: v && v.ok === true ? 'ok' : 'page-refused' })); return v; },
    (e) => { if (record.finishedAt) void addLog('write.lateResult', JSON.stringify({ opId: record.opId, outcome: 'error', code: (e && e.code) || 'EVAL_ERROR' })); throw e; },
  );
  let v;
  try { v = await race(runCommand); }
  catch (e) {
    if (isContextGoneError(e)) throw failClosed('DOCUMENT_CHANGED', 'approved document/context or node handle is no longer valid; action was NOT executed; take a fresh snapshot and re-approve', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'DISPATCHED' });
    throw e;
  }
  if (v && v.__invalid) throw failClosed(v.error || 'DOCUMENT_CHANGED', 'approved document/context or node handle is no longer valid; action was NOT executed; take a fresh snapshot and re-approve', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'DISPATCHED' });
  if (!v || v.ok !== true) {
    const code = (v && typeof v.error === 'string' && v.error) || (action.toUpperCase() + '_FAILED');
    const prelim = Array.isArray(v && v.preliminary) ? v.preliminary.filter((x) => x === 'scroll' || x === 'focus') : [];
    if (prelim.length) record.preliminarySideEffects = prelim;
    if (v && v.actionTaken === false) throw failClosed(code, 'write rejected in page before action: ' + code + '; page action not performed', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'DISPATCHED' });
    throw failClosed(code, 'page returned no reliable result for ' + action + ' after dispatch', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' });
  }
  if (Array.isArray(v.preliminary)) record.preliminarySideEffects = v.preliminary.filter((x) => x === 'scroll' || x === 'focus');
  if (v.href !== approval.urlFull) throw failClosed('LEASE_CHANGED', 'page url changed during write (post-check)', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' });
  if (action === 'click') return { ok: true, tag: v.tag || '', role: v.role || '', name: v.name || '', url: v.href };
  if (action === 'type') return { ok: true, tag: v.tag || '', length: v.length, url: v.href };
  return { ok: true, value: v.value, label: v.label, url: v.href };
}
function revokeNavLease(tabId, lease, badUrl) {
  if (runtime.leases.get(tabId) === lease) dropLease(tabId, 'navigated off allowlist');
  void addLog('lease.invalidated.offlist', 'tabId=' + tabId + ' url=' + auditSafeUrlForLog(badUrl));
}
async function runNavigateWrite(ctx) {
  const { tabId, lease, approval, guard, record, step, race } = ctx;
  const url = approval.targetUrlFull;
  if (!allowedFetchUrl(url)) throw failClosed('HOST_NOT_ALLOWED', 'target url is not in allowedHosts: ' + auditSafeUrlForLog(url), EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  if (!url || approval.targetDisplay !== sanitizeDisplayUrl(url)) throw failClosed('APPROVAL_INVALID', 'navigate target does not match approved target', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
  const startUrl = lease.url;
  invalidateWriteApprovals(tabId);
  guard();
  const watcher = { blockedUrl: '', onEvent: null };
  const watchers = runtime.navWatchers.get(tabId) || new Set();
  watchers.add(watcher);
  runtime.navWatchers.set(tabId, watchers);
  watcher.onEvent = (method, p) => {
    let u = '';
    if (method === 'Page.frameNavigated' && p.frame && !p.frame.parentId) u = String(p.frame.url || '');
    else if (method === 'Network.requestWillBeSent' && p.type === 'Document' && p.request && typeof p.request.url === 'string') u = p.request.url;
    if (u && u !== 'about:blank' && !allowedFetchUrl(u)) {
      watcher.blockedUrl = u;
      try { const pr = chrome.debugger.sendCommand({ tabId }, 'Page.stopLoading', {}); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
    }
  };
  try {
    try { await timed('NAV_PREP', chrome.debugger.sendCommand({ tabId }, 'Page.enable', {}), 1500); } catch (e) {}
    guard();
    await beginDispatchIntent(record);
    step('DISPATCHED');
    let nav;
    try { nav = await race(timed('NAVIGATE', chrome.debugger.sendCommand({ tabId }, 'Page.navigate', { url }), 8000)); }
    catch (e) {
      if (e && e.code === 'NAVIGATE_TIMEOUT') throw failClosed('NAVIGATE_TIMEOUT', 'navigation command timed out after dispatch', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' });
      throw e;
    }
    if (nav && nav.errorText) throw failClosed('NAVIGATION_FAILED', 'navigation failed: ' + String(nav.errorText).slice(0, 80), EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'DISPATCHED' });
    const timeoutMs = Math.max(1000, Math.min(Number(ctx.params.timeoutMs) || 15000, 60000));
    const start = Date.now();
    let sawLoading = false, last = null;
    while (Date.now() - start < timeoutMs) {
      if (watcher.blockedUrl) { revokeNavLease(tabId, lease, watcher.blockedUrl); throw failClosed('FINAL_URL_NOT_ALLOWED', 'navigation left allowedHosts (' + auditSafeUrlForLog(watcher.blockedUrl) + '); sharing revoked', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' }); }
      let t;
      try { t = await chrome.tabs.get(tabId); } catch (e) { throw failClosed('TAB_CLOSED', 'tab closed during navigation', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' }); }
      last = t;
      if ((t.url && !allowedFetchUrl(t.url)) || (t.pendingUrl && !allowedFetchUrl(t.pendingUrl))) {
        const bad = (t.url && !allowedFetchUrl(t.url)) ? t.url : t.pendingUrl;
        revokeNavLease(tabId, lease, bad);
        throw failClosed('FINAL_URL_NOT_ALLOWED', 'navigation left allowedHosts (' + auditSafeUrlForLog(bad) + '); sharing revoked', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' });
      }
      if (ctx.task.aborted) throw ctx.task.err;
      if (t.status === 'loading' || t.pendingUrl) sawLoading = true;
      if (t.status === 'complete' && !t.pendingUrl && (sawLoading || t.url !== startUrl)) break;
      await new Promise((res) => setTimeout(res, 50));
    }
    if (!last || last.status !== 'complete' || last.pendingUrl) throw failClosed('NAVIGATION_TIMEOUT', 'navigation did not complete in ' + timeoutMs + 'ms', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' });
    if (!allowedFetchUrl(last.url || '')) { revokeNavLease(tabId, lease, last.url || ''); throw failClosed('FINAL_URL_NOT_ALLOWED', 'final url is not in allowedHosts (' + auditSafeUrlForLog(last.url || '') + '); sharing revoked', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'DISPATCHED' }); }
    const cur = runtime.leases.get(tabId);
    if (cur === lease) { lease.url = last.url || lease.url; if (last.title) lease.title = last.title; }
    return { ok: true, tabId, url: last.url || url, title: last.title || '', host: hostOfUrl(last.url || url) };
  } finally {
    watchers.delete(watcher);
    if (!watchers.size) runtime.navWatchers.delete(tabId);
  }
}
async function writeAction(tool, action, cdpMethod, params) {
  if (runtime.lifecycle !== 'READY') throw failClosed('LIFECYCLE_RECOVERING', 'extension is recovering persisted write state; new writes are not accepted yet', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PENDING' });
  const tabId = Number(params.tabId);
  if (!Number.isInteger(tabId)) throw failure('INVALID_ARGS', 'tabId must be an integer');
  return await withTabWriteLock(tabId, async () => {
    // P0-4 default-deny: type is the only write capability enabled by default (ordinary text/search fields only).
    if (runtime.capabilities[action] !== true) throw failClosed('CAPABILITY_DISABLED', action + ' is disabled by default; enable it only for an isolated fixture from the control page', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PENDING' });
    const lease = writeLeaseFor(tabId);
    // P0-2: persistent isolation identity, never tabId alone. Unmatched isolations lock the whole bridge write path.
    const locked = bridgeWriteLockReason();
    if (locked) throw failClosed('BRIDGE_LOCKED_ISOLATION', 'write blocked: unresolved EXECUTION_UNKNOWN op ' + locked.opId + ' cannot be matched to a live shared target; a human must verify the page and release isolation in the control page', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'PRECHECK', opId: locked.opId, approvalId: locked.approvalId || '' });
    const iso = isolationForLease(lease);
    if (iso) throw failClosed('TAB_ISOLATED', 'target is isolated after EXECUTION_UNKNOWN op ' + iso.opId + '; a human must read back the page and release isolation in the control page before another write', EXEC_STATUS.UNKNOWN, 'OK', { stage: 'PRECHECK', opId: iso.opId, approvalId: iso.approvalId || '' });
    if (busy.has(tabId)) throw failure('TAB_BUSY');
    const host = hostOfUrl(lease.url);
    const opId = typeof params.opId === 'string' && params.opId ? String(params.opId).slice(0, 100) : 'op-' + crypto.randomUUID();
    const requestId = typeof params.requestId === 'string' && params.requestId ? String(params.requestId).slice(0, 100) : 'req-' + crypto.randomUUID();
    if (runtime.writeOps.has(opId) || runtime.writeTasks.has(opId)) {
      const existing = runtime.writeOps.get(opId);
      throw failClosed('DUPLICATE_OPERATION', 'opId was already used; duplicate requests are rejected and never replayed', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PENDING', approvalId: existing && existing.approvalId ? existing.approvalId : '' });
    }
    const approvalId = 'w' + (++runtime.writeSeq) + '-' + crypto.randomUUID();
    const record = newOpRecord({ opId, requestId, approvalId, tool, action, cdpMethod, tabId, host, hostSessionId: hostSessionOf(params), leaseId: lease.leaseId || '', targetId: lease.targetId || '', fingerprint: sanitizeDisplayUrl(lease.url) });
    runtime.writeOps.set(opId, record);
    trimWriteOps();
    persistWriteJournal();
    const task = newWriteTask(opId, tabId, record);
    runtime.writeTasks.set(opId, task);
    busy.add(tabId);
    const epoch = lease.writeEpoch || 0;
    const socket = runtime.ws;
    function guard() {
      if (task.aborted) throw task.err || failure('WRITE_ABORTED');
      if (runtime.writeTasks.get(opId) !== task || !runtime.helloOk || socket !== runtime.ws) throw failure('WRITE_ABORTED');
      if (runtime.leases.get(tabId) !== lease || (lease.writeEpoch || 0) !== epoch) throw failure('LEASE_CHANGED');
    }
    const race = (p) => Promise.race([p, task.abortPromise]);
    const step = (s) => { record.stage = s; if (s === 'DISPATCHED') { record.commitDispatched = true; if (!record.dispatchedAt) record.dispatchedAt = now(); } };
    try {
      await race(timed('TAB', checkWriteLease(tabId, lease), 3000));
      guard();
      const origin = originOfUrl(lease.url);
      if (!origin) throw failure('INVALID_URL');
      const resolved = await race(resolveWriteDescriptor(action, { tabId, lease, params, tool, opId, approvalId, record }));
      guard();
      const descriptor = resolved.descriptor;
      if (descriptor.objectGroup) record.objectGroup = descriptor.objectGroup;
      await race(requestWriteApproval({ task, record, descriptor, timeoutMs: params.approvalTimeoutMs }));
      guard();
      const approval = validWriteApproval(tabId, approvalId, opId, action, tool);
      runtime.writeApprovals.delete(tabId);
      if (!approval) throw failClosed('APPROVAL_INVALID', 'approval missing or does not match this op/action/tool', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'APPROVED' });
      record.stage = 'APPROVED';
      record.approvedAt = approval.approvedAt || now();
      record.stage = 'PRECHECK';
      await race(assertWriteContext(tabId, lease, approval, action));
      guard();
      const liveDigest = await sha256Hex(JSON.stringify(digestInputs(approval, params, digestExtraOf(approval))));
      if (liveDigest !== approval.descriptor.paramDigest) throw failClosed('APPROVAL_INVALID', 'approved descriptor does not match request parameters', EXEC_STATUS.NOT_EXECUTED, 'OK', { stage: 'PRECHECK' });
      await race(timed('ATTACH', ensureAttached(tabId), 5000));
      await race(assertWriteContext(tabId, lease, approval, action));
      guard();
      const ctx = { tabId, lease, params, approval, guard, task, record, step, race, socket, epoch };
      const result = action === 'navigate' ? await runNavigateWrite(ctx) : await runTargetWrite(action, ctx);
      if (!result || result.ok !== true) throw failure('WRITE_FAILED', 'write returned no result');
      record.stage = 'SUCCEEDED';
      finalizeWrite(record, EXEC_STATUS.SUCCEEDED, null, true);
      return { ok: true, result: { ...result, opId, approvalId, executionStatus: EXEC_STATUS.SUCCEEDED, transportStatus: 'OK', outcome: 'EXECUTION_SUCCEEDED', reasonCode: null, stage: 'SUCCEEDED', retryAllowed: false, hostSessionId: record.hostSessionId, extSessionId: runtime.sessionId } };
    } catch (e) {
      const ci = task.cancelInfo;
      const reason = (e && (e.reasonCode || e.reason)) || (ci && ci.reason) || (e && e.code) || 'WRITE_FAILED';
      let status = (e && e.executionStatus) || (ci && ci.executionStatus) || null;
      if (!status) status = record.commitDispatched ? EXEC_STATUS.UNKNOWN : EXEC_STATUS.NOT_EXECUTED;
      if (!ci && !record.approvedAt && !record.commitDispatched) record.stage = (e && e.stage) || 'PRECHECK';
      const transportStatus = (e && e.transportStatus) || task.cancelTransport || record.transportStatus || 'OK';
      finalizeWrite(record, status, reason, false, { transportStatus });
      if (e && typeof e === 'object') {
        if (!e.executionStatus) e.executionStatus = status;
        if (!e.reason) e.reason = reason;
        if (!e.reasonCode) e.reasonCode = reason;
        if (!e.stage) e.stage = record.stage;
        if (!e.opId) e.opId = opId;
        if (!e.approvalId) e.approvalId = approvalId;
        if (!e.transportStatus) e.transportStatus = transportStatus;
        if (!e.outcome) e.outcome = outcomeOf(status, transportStatus);
        e.retryAllowed = false;
      }
      throw e;
    } finally {
      if (record && record.objectGroup) { try { const p = chrome.debugger.sendCommand({ tabId }, 'Runtime.releaseObjectGroup', { objectGroup: record.objectGroup }); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
      runtime.writeApprovals.delete(tabId);
      runtime.writeTasks.delete(opId);
      signalReview();
      busy.delete(tabId);
    }
  });
}

async function runWaitFor(params) {
  const tabId = Number(params.tabId)
  if (!Number.isInteger(tabId)) throw failure('INVALID_ARGS', 'tabId must be an integer')
  const lease = writeLeaseFor(tabId)
  if (busy.has(tabId)) throw failure('TAB_BUSY')
  const state = String(params.state || 'visible')
  if (!['visible', 'present', 'hidden', 'gone'].includes(state)) throw failure('INVALID_ARGS', 'state must be one of visible|present|hidden|gone')
  const timeoutMs = Math.max(100, Math.min(Number(params.timeoutMs) || 5000, 60000))
  const expr = buildWaitExpr(params)
  const host = hostOfUrl(lease.url)
  busy.add(tabId)
  let audited = false
  try {
    await checkWriteLease(tabId, lease)
    await ensureAttached(tabId)
    const start = Date.now()
    while (true) {
      const v = await writeEval(tabId, 'WAIT', expr, 8000)
      if (!v || v.ok !== true) throw failure((v && v.error) || 'WAIT_FAILED', 'wait_for failed: ' + ((v && v.error) || 'unknown'))
      let ok = false
      if (state === 'present') ok = v.present === true
      else if (state === 'visible') ok = v.visible === true
      else if (state === 'hidden') ok = v.present === true && v.visible !== true
      else if (state === 'gone') ok = v.present !== true
      if (ok) { audited = true; writeAudit({ tool: 'edge_wait_for', tabId, host, action: 'waitFor', stage: 'SUCCEEDED', allowed: true, denied: null, reason: null, executionStatus: EXEC_STATUS.SUCCEEDED, cdpMethod: 'Runtime.evaluate' }); return { ok: true, result: { ok: true, found: true, state, elapsedMs: Date.now() - start } } }
      if (Date.now() - start >= timeoutMs) { audited = true; writeAudit({ tool: 'edge_wait_for', tabId, host, action: 'waitFor', stage: 'PRECHECK', allowed: false, denied: 'WAIT_TIMEOUT', reason: 'WAIT_TIMEOUT', executionStatus: EXEC_STATUS.NOT_EXECUTED, cdpMethod: 'Runtime.evaluate' }); throw failure('WAIT_TIMEOUT', 'wait_for timed out after ' + timeoutMs + 'ms') }
      await new Promise((res) => setTimeout(res, 100))
    }
  } catch (e) {
    if (!audited) { const c = (e && e.code) || 'WAIT_FAILED'; writeAudit({ tool: 'edge_wait_for', tabId, host, action: 'waitFor', stage: 'PRECHECK', allowed: false, denied: c, reason: c, executionStatus: EXEC_STATUS.NOT_EXECUTED, cdpMethod: 'Runtime.evaluate' }) }
    throw e
  } finally { busy.delete(tabId) }
}

// ===================== R57: DSH background work mode =====================
const BG_MAX_TASKS = 2
const BG_MAX_TABS_PER_TASK = 3
const BG_SENSITIVE_PATH_RE = /(?:^|\/)(?:login|log-in|signin|sign-in|signout|sign-out|logout|log-out|register|signup|sign-up|account|accounts|account-settings|user|users|profile|profiles|settings|preferences|password|passwd|reset-password|forgot-password|security|privacy|wallet|billing|payment|payments|checkout|cart|orders|messages|inbox|notifications|oauth|oauth2|authorize|auth|sso|passport|member|members|personal|admin|console|dashboard|my)(?:\/|$|\.)/i
const BG_SENSITIVE_QUERY_KEYS = new Set(['password','passwd','pwd','token','access_token','id_token','refresh_token','auth','authorization','ticket','sso','oauth','session','sessionid','jsessionid','phpsessid','signature','sig','secret','client_secret','code'])
const BG_SAFETY_EXPR = "(() => { const pw = !!document.querySelector('input[type=password]'); const title = String(document.title || ''); const txt = (title + ' ' + String(location.pathname || '')).toLowerCase(); const sens = pw || /(^|\\s)(sign in|log in|登录|账号登录|账户登录|用户登录|forgot password|reset password)(\\s|$|-|·)/.test(txt); return { hasPasswordField: pw, sensitive: sens }; })()"
const BG_SEARCH_EXPR = "(() => { /*dsh-bg-search*/ const out = []; const seen = new Set(); const nodes = Array.from(document.querySelectorAll('#b_results li.b_algo h2 a, #b_results li.b_algo a[href], ol#b_results li h2 a')); for (const a of nodes) { const href = a.href || ''; const title = String(a.innerText || a.textContent || '').trim(); if (!href || !/^https?:/i.test(href) || !title) continue; if (seen.has(href)) continue; seen.add(href); const li = a.closest('li'); const p = li ? li.querySelector('.b_caption p, .b_snippet, p') : null; const snippet = p ? String(p.innerText || p.textContent || '').trim().slice(0, 300) : ''; out.push({ title: title.slice(0, 200), href, snippet }); if (out.length >= 12) break; } return { url: location.href, title: document.title, results: out }; })()"
function bgSleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
function bgNormDomains(list, allowWildcard = false) {
  const out = []
  for (const raw of Array.isArray(list) ? list : []) {
    const d = String(raw || '').trim().toLowerCase().replace(/\.$/, '')
    if (!d || d.startsWith('*.')) continue
    if (d === '*') {
      if (allowWildcard && !out.includes('*')) out.push('*')
      continue
    }
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) continue
    if (!out.includes(d)) out.push(d)
  }
  return out
}
function bgHostMatches(hostname, domains) {
  const h = String(hostname || '').trim().toLowerCase().replace(/\.$/, '')
  if (!h) return false
  return domains.some((d) => d === '*' ? isPublicHost(h) : (h === d || h.endsWith('.' + d)))
}
function bgUrlAllowed(rawUrl, domains) {
  try {
    const u = new URL(String(rawUrl || ''))
    if (!/^https?:$/.test(u.protocol)) return false
    if (u.username || u.password) return false
    if (u.port && u.port !== '80' && u.port !== '443') return false
    const h = u.hostname.toLowerCase().replace(/\.$/, '')
    if (!h || h === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return false
    return bgHostMatches(h, domains)
  } catch { return false }
}
function bgSensitiveTarget(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''))
    if (BG_SENSITIVE_PATH_RE.test(u.pathname)) return 'path'
    for (const k of u.searchParams.keys()) { if (BG_SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) return 'query:' + k }
    return ''
  } catch { return 'invalid' }
}
function bgTargetAllowed(rawUrl, domains) {
  if (!bgUrlAllowed(rawUrl, domains)) return false
  return !bgSensitiveTarget(rawUrl)
}
function bgTargetFailure(rawUrl, domains) {
  if (!bgUrlAllowed(rawUrl, domains)) return failure('BG_NAV_TARGET_DENIED', 'BG_NAV_TARGET_DENIED: url is outside the task allowlist')
  const s = bgSensitiveTarget(rawUrl)
  if (s) return failure('BG_SENSITIVE_TARGET_DENIED', 'BG_SENSITIVE_TARGET_DENIED: target looks like a login/account/private page (' + s + '); background public mode refuses it')
  return null
}
function bgModeView() {
  return {
    enabled: runtime.bgMode.enabled === true,
    allowedDomains: [...runtime.bgMode.allowedDomains],
    allowedOps: [...runtime.bgMode.allowedOps],
    enabledAt: runtime.bgMode.enabledAt || null,
    catalog: { publicDomains: [...runtime.bgCatalog.publicDomains], loginDomains: [...runtime.bgCatalog.loginDomains], allowedOps: [...runtime.bgCatalog.allowedOps] },
    tasks: Array.from(runtime.bgTasks.values()).map((t) => ({ taskId: t.taskId, allowedDomains: [...t.allowedDomains], allowedOps: [...t.allowedOps], expiresAt: new Date(t.expiresAt).toISOString(), tabs: Array.from(t.tabIds) })),
  }
}
function bgModeRequireEnabled() {
  if (runtime.bgMode.enabled !== true) throw failure('BG_MODE_DISABLED', 'BG_MODE_DISABLED: DSH background work mode is disabled; enable it explicitly in the control page first.')
  if (!runtime.helloOk || !runtime.ws || runtime.ws.readyState !== 1) throw failure('NOT_CONNECTED', 'NOT_CONNECTED: host bridge is not connected')
}
function bgIsActive(task) {
  return !!(task && runtime.bgTasks.get(task.taskId) === task && task.status === 'active' && !task.cancelled && runtime.bgMode.enabled === true && runtime.helloOk && runtime.ws && runtime.ws.readyState === 1 && Date.now() <= task.expiresAt)
}
function bgGuard(task, ownership) {
  if (!task || runtime.bgTasks.get(task.taskId) !== task || task.status !== 'active' || task.cancelled) throw failure('BG_TASK_REVOKED', 'BG_TASK_REVOKED: background task grant is no longer active')
  if (runtime.bgMode.enabled !== true) throw failure('BG_MODE_DISABLED', 'BG_MODE_DISABLED: background work mode is disabled')
  if (!runtime.helloOk || !runtime.ws || runtime.ws.readyState !== 1) throw failure('NOT_CONNECTED', 'NOT_CONNECTED: host bridge is not connected')
  if (Date.now() > task.expiresAt) throw failure('BG_TASK_EXPIRED', 'BG_TASK_EXPIRED: task grant expired; its leases are revoked')
  if (ownership) {
    if (runtime.bgTabs.get(ownership.tabId) !== ownership || ownership.taskId !== task.taskId || ownership.taskEpoch !== task.epoch || !task.tabIds.has(ownership.tabId)) throw failure('BG_TAB_NOT_OWNED', 'BG_TAB_NOT_OWNED: tab ownership is no longer valid')
  }
  return task
}
function bgRace(task, promise) { return Promise.race([promise, task.abortPromise]) }
async function bgSafeRemoveTab(tabId) {
  if (!Number.isInteger(tabId)) return false
  try { await chrome.tabs.remove(tabId) } catch {}
  try { await chrome.tabs.get(tabId); return false } catch { return true }
}
function bgRevokeCode(reason) {
  if (reason === 'expired') return 'BG_TASK_EXPIRED'
  if (/disable|connection/.test(String(reason || ''))) return 'BG_MODE_DISABLED'
  return 'BG_TASK_REVOKED'
}
function bgTaskAuthorize(taskId, hostSessionId, op) {
  bgModeRequireEnabled()
  const task = runtime.bgTasks.get(String(taskId || ''))
  if (!task) throw failure('BG_TASK_UNKNOWN', 'BG_TASK_UNKNOWN: no active background task grant for this taskId')
  if (task.status !== 'active' || task.cancelled) throw failure('BG_TASK_REVOKED', 'BG_TASK_REVOKED: task grant was revoked')
  if (Date.now() > task.expiresAt) { void revokeBgTask(task.taskId, 'expired', { closeTabs: true }); throw failure('BG_TASK_EXPIRED', 'BG_TASK_EXPIRED: task grant expired; its leases were revoked') }
  if (!hostSessionId || task.hostSessionId !== hostSessionId) throw failure('BG_TASK_FORBIDDEN', 'BG_TASK_FORBIDDEN: task grant is bound to another host session')
  if (op && !task.allowedOps.includes(op)) throw failure('BG_OP_DENIED', 'BG_OP_DENIED: operation ' + op + ' is not in the task grant')
  return task
}
function bgOwnershipFor(task, tabId) {
  const id = Number(tabId)
  const own = runtime.bgTabs.get(id)
  if (!own || own.taskId !== task.taskId || own.hostSessionId !== task.hostSessionId || own.taskEpoch !== task.epoch || !task.tabIds.has(id)) throw failure('BG_TAB_NOT_OWNED', 'BG_TAB_NOT_OWNED: tab ' + id + ' is not owned by this background task')
  return own
}
function bgForgetTab(tabId) {
  const own = runtime.bgTabs.get(tabId)
  if (!own) return null
  runtime.bgTabs.delete(tabId)
  runtime.bgNavState.delete(tabId)
  const task = runtime.bgTasks.get(own.taskId)
  if (task) task.tabIds.delete(tabId)
  runtime.lastSnapshotByTab.delete(tabId); runtime.tabContexts.delete(tabId)
  if (runtime.attached.has(tabId)) { runtime.attached.delete(tabId); try { const p = chrome.debugger.detach({ tabId }); if (p && p.catch) p.catch(() => {}) } catch {} }
  return own
}
async function revokeBgTask(taskId, reason, opts = {}) {
  const task = runtime.bgTasks.get(String(taskId || ''))
  if (!task) return { taskId: String(taskId || ''), revoked: false, closedTabs: 0, failedTabs: [], requestedTabs: 0 }
  // ----- synchronous phase: revocation and cancellation take effect immediately -----
  task.status = 'revoked'; task.cancelled = true
  if (task.expiryTimer) { try { clearTimeout(task.expiryTimer) } catch {} task.expiryTimer = null }
  const code = bgRevokeCode(reason)
  try { if (task.rejectAbort) task.rejectAbort(failure(code, code + ': background task revoked (' + reason + ')')) } catch {}
  const tabIds = Array.from(task.tabIds)
  for (const tabId of tabIds) bgForgetTab(tabId)
  runtime.bgTasks.delete(task.taskId)
  // ----- async phase: actually close and confirm every owned tab -----
  let closedTabs = 0; const failedTabs = []
  for (const tabId of tabIds) { if (await bgSafeRemoveTab(tabId)) closedTabs += 1; else failedTabs.push(tabId) }
  if (runtime.bgTasks.size === 0) runtime.bgGroupByWindow.clear()
  void addLog('bg.task.revoke', JSON.stringify({ taskId: task.taskId, reason: String(reason || ''), tabs: tabIds.length, closedTabs, failedTabs }))
  return { taskId: task.taskId, revoked: true, closedTabs, failedTabs, requestedTabs: tabIds.length }
}
async function revokeAllBgTasks(reason, opts = {}) {
  const ids = Array.from(runtime.bgTasks.keys())
  const rs = []
  for (const id of ids) rs.push(await revokeBgTask(id, reason, opts))
  runtime.bgGroupByWindow.clear()
  return { tasks: ids.length, closedTabs: rs.reduce((a, r) => a + (r.closedTabs || 0), 0), failedTabs: rs.flatMap((r) => r.failedTabs || []) }
}
async function bgDisableMode(reason) {
  runtime.bgMode = { enabled: false, allowedDomains: [], allowedOps: [], enabledAt: null }
  return await revokeAllBgTasks(reason, { closeTabs: true })
}
function bgScheduleExpiry(task) {
  task.expiryTimer = setTimeout(() => { if (runtime.bgTasks.get(task.taskId) === task) void revokeBgTask(task.taskId, 'expired', { closeTabs: true }) }, Math.max(0, task.expiresAt - Date.now()) + 20)
  try { if (task.expiryTimer && typeof task.expiryTimer.unref === 'function') task.expiryTimer.unref() } catch {}
}
async function bgEnableMode(domainsIn, opsIn) {
  const catalog = runtime.bgCatalog
  const pub = bgNormDomains(catalog.publicDomains, true)
  const login = bgNormDomains(catalog.loginDomains)
  const allowedOps = Array.isArray(catalog.allowedOps) && catalog.allowedOps.length ? catalog.allowedOps.filter((o) => ['search','navigate','read','snapshot','close'].includes(o)) : ['search','navigate','read','snapshot','close']
  const domains = bgNormDomains(domainsIn, true)
  if (!domains.length) throw failure('BG_SCOPE_EMPTY', 'BG_SCOPE_EMPTY: at least one public domain must be authorized')
  const inLogin = (d) => login.some((l) => d === l || d.endsWith('.' + l))
  if ((login.length && domains.includes('*')) || domains.some(inLogin)) throw failure('BG_LOGIN_SCOPE_DENIED', 'BG_LOGIN_SCOPE_DENIED: login-site domains are a separate scope and are not supported in this round')
  if (domains.some((d) => d === '*' ? !pub.includes('*') : (pub.includes('*') ? !isPublicHost(d) : !pub.includes(d)))) throw failure('BG_SCOPE_DENIED', 'BG_SCOPE_DENIED: requested domain is not in the host-provided public background catalog')
  const ops = Array.isArray(opsIn) && opsIn.length ? Array.from(new Set(opsIn.filter((o) => allowedOps.includes(o)))) : [...allowedOps]
  if (!ops.length) throw failure('BG_SCOPE_EMPTY', 'BG_SCOPE_EMPTY: at least one operation must be authorized')
  // reconfiguration is a scope reduction/change: revoke all existing tasks first
  if (runtime.bgTasks.size) await revokeAllBgTasks('reconfigure', { closeTabs: true })
  runtime.bgMode = { enabled: true, allowedDomains: domains, allowedOps: ops, enabledAt: now() }
  void addLog('bgmode.enable', JSON.stringify({ domains, ops }))
  return bgModeView()
}
async function bgTaskStart(params) {
  bgModeRequireEnabled()
  const taskId = String(params.taskId || '')
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(taskId)) throw failure('BG_TASK_INVALID', 'BG_TASK_INVALID: taskId must match [A-Za-z0-9_-]{8,80}')
  if (runtime.bgTasks.has(taskId)) throw failure('BG_TASK_EXISTS', 'BG_TASK_EXISTS: taskId already has a grant')
  if (runtime.bgTasks.size >= BG_MAX_TASKS) throw failure('BG_TASK_LIMIT', 'BG_TASK_LIMIT: maximum concurrent background tasks reached (' + BG_MAX_TASKS + ')')
  const hostSessionId = String(params.hostSessionId || '')
  if (!hostSessionId) throw failure('BG_TASK_FORBIDDEN', 'BG_TASK_FORBIDDEN: hostSessionId is required')
  const domains = bgNormDomains(params.domains, true)
  const ops = Array.isArray(params.ops) ? params.ops : []
  const login = bgNormDomains(runtime.bgCatalog.loginDomains)
  const pub = bgNormDomains(runtime.bgCatalog.publicDomains, true)
  const modeDomains = bgNormDomains(runtime.bgMode.allowedDomains, true)
  const inLogin = (d) => login.some((l) => d === l || d.endsWith('.' + l))
  const inScope = (d, list) => list.includes('*') ? isPublicHost(d) : list.includes(d)
  if (!domains.length || domains.some((d) => d === '*' ? !(modeDomains.includes('*') && pub.includes('*') && login.length === 0) : (!isPublicHost(d) || inLogin(d) || !inScope(d, modeDomains) || !inScope(d, pub)))) throw failure('BG_SCOPE_DENIED', 'BG_SCOPE_DENIED: task scope exceeds the user-enabled background mode scope')
  if (!ops.length || ops.some((o) => !runtime.bgMode.allowedOps.includes(o))) throw failure('BG_SCOPE_DENIED', 'BG_SCOPE_DENIED: task operations exceed the user-enabled background mode scope')
  const ttlMs = Math.max(BG_TASK_TTL_MIN_MS, Math.min(Number(params.ttlMs) || 600000, BG_TASK_TTL_MAX_MS))
  const task = { taskId, hostSessionId, allowedDomains: domains, allowedOps: Array.from(new Set(ops)), expiresAt: Date.now() + ttlMs, createdAt: now(), status: 'active', cancelled: false, epoch: crypto.randomUUID(), tabIds: new Set(), abortPromise: null, rejectAbort: null, expiryTimer: null }
  task.abortPromise = new Promise((_, reject) => { task.rejectAbort = reject })
  task.abortPromise.catch(() => {})
  runtime.bgTasks.set(taskId, task)
  bgScheduleExpiry(task)
  void addLog('bg.task.start', JSON.stringify({ taskId, domains, ops: task.allowedOps, ttlMs }))
  return { taskId, scope: { allowedDomains: [...task.allowedDomains], allowedOps: [...task.allowedOps] }, expiresAt: new Date(task.expiresAt).toISOString(), groupTitle: BG_GROUP_TITLE }
}
async function bgCreateOwnedTab(task, url) {
  bgGuard(task)
  if (task.tabIds.size >= BG_MAX_TABS_PER_TASK) throw failure('BG_TAB_LIMIT', 'BG_TAB_LIMIT: maximum tabs per background task reached (' + BG_MAX_TABS_PER_TASK + ')')
  const target = url || 'about:blank'
  if (url && url !== 'about:blank') { const f = bgTargetFailure(url, task.allowedDomains); if (f) throw f }
  const createP = chrome.tabs.create({ url: target, active: false })
  // late creation cleanup: if the task is revoked while create is in flight, close the late tab and never write ownership
  createP.then((c) => { if (c && Number.isInteger(c.id)) { try { bgGuard(task) } catch { void bgSafeRemoveTab(c.id) } } }, () => {})
  let created
  try { created = await bgRace(task, createP) } catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e; throw failure('BG_TAB_CREATE_FAILED', 'BG_TAB_CREATE_FAILED: ' + String(e && e.message || e).slice(0, 120)) }
  try { bgGuard(task) } catch (e) { await bgSafeRemoveTab(created && created.id); throw e }
  const tabId = created && created.id
  if (!Number.isInteger(tabId)) throw failure('BG_TAB_CREATE_FAILED', 'BG_TAB_CREATE_FAILED: chrome.tabs.create returned no tab id')
  let groupId = null
  try {
    const winId = created.windowId
    const existing = runtime.bgGroupByWindow.get(winId)
    if (existing) {
      try { groupId = await bgRace(task, chrome.tabs.group({ tabIds: [tabId], groupId: existing })); bgGuard(task) }
      catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e; groupId = null }
    }
    if (groupId === null) {
      groupId = await bgRace(task, chrome.tabs.group({ tabIds: [tabId] }))
      bgGuard(task)
      runtime.bgGroupByWindow.set(winId, groupId)
      try { await bgRace(task, chrome.tabGroups.update(groupId, { title: BG_GROUP_TITLE, color: 'blue' })); bgGuard(task) }
      catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e }
    }
  } catch (e) { await bgSafeRemoveTab(tabId); if (e && e.code && String(e.code).startsWith('BG_')) throw e; throw failure('BG_GROUP_FAILED', 'BG_GROUP_FAILED: ' + String(e && e.message || e).slice(0, 120)) }
  bgGuard(task)
  const ownership = { tabId, taskId: task.taskId, hostSessionId: task.hostSessionId, owner: 'dsh-bg', createdAt: now(), groupId, windowId: created.windowId, taskEpoch: task.epoch }
  runtime.bgTabs.set(tabId, ownership); task.tabIds.add(tabId)
  bgGuard(task, ownership)
  void addLog('bg.tab.create', JSON.stringify({ taskId: task.taskId, tabId, windowId: created.windowId, active: false }))
  return ownership
}
async function bgGetOwnedTab(task, tabId) {
  const ownership = bgOwnershipFor(task, tabId)
  bgGuard(task, ownership)
  let t
  try { t = await bgRace(task, timed('TAB', chrome.tabs.get(ownership.tabId), 2000)) } catch (e) {
    if (e && e.code && String(e.code).startsWith('BG_')) throw e
    if (isTabClosedError(e)) { bgForgetTab(ownership.tabId); throw failure('TAB_CLOSED', 'TAB_CLOSED: task tab was closed') }
    if (e && e.code === 'TAB_TIMEOUT') throw failure('TAB_TIMEOUT', 'TAB_TIMEOUT: could not read task tab state')
    throw e
  }
  bgGuard(task, ownership)
  if (t.incognito) throw failure('PRIVATE_TAB', 'PRIVATE_TAB: background mode refuses InPrivate tabs')
  return { ownership, tab: t }
}
async function bgEnsureNavGuard(task, ownership) {
  bgGuard(task, ownership)
  try { await bgRace(task, ensureAttached(ownership.tabId)) } catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e; throw failure('BG_DEBUGGER_UNAVAILABLE', 'BG_DEBUGGER_UNAVAILABLE: debugger attach was rejected by the browser: ' + String(e && e.message || e).slice(0, 100)) }
  bgGuard(task, ownership)
  try {
    await bgRace(task, timed('BG_PAGE_ENABLE', chrome.debugger.sendCommand({ tabId: ownership.tabId }, 'Page.enable', {}), 2500))
    bgGuard(task, ownership)
    await bgRace(task, timed('BG_FETCH_ENABLE', chrome.debugger.sendCommand({ tabId: ownership.tabId }, 'Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] }), 2500))
    bgGuard(task, ownership)
  } catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e; throw failure('BG_DEBUGGER_UNAVAILABLE', 'BG_DEBUGGER_UNAVAILABLE: navigation guard could not be enabled: ' + String(e && e.message || e).slice(0, 100)) }
}
function bgStartNavTracking(tabId, requestedUrl) {
  const token = 'nav-' + crypto.randomUUID()
  runtime.bgNavState.set(tabId, { token, requestedUrl, frames: [], loads: 0, blocked: [] })
  return token
}
async function handleBgFetchPaused(tabId, params) {
  const own = runtime.bgTabs.get(tabId); const task = own && runtime.bgTasks.get(own.taskId)
  const requestId = params && params.requestId
  const reqUrl = params && params.request && params.request.url
  const resourceType = params && params.resourceType
  const method = String((params && params.request && params.request.method) || 'GET').toUpperCase()
  const ns = runtime.bgNavState.get(tabId)
  const allowed = !!(own && task && bgIsActive(task) && resourceType === 'Document' && method === 'GET' && bgTargetAllowed(reqUrl, task.allowedDomains))
  if (allowed) { try { await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId }) } catch {} return }
  if (ns) ns.blocked.push(String(reqUrl || ''))
  void addLog('bg.nav.block', JSON.stringify({ tabId, taskId: own && own.taskId || '', urlHost: (() => { try { return new URL(String(reqUrl || '')).hostname } catch { return '' } })(), resourceType: String(resourceType || ''), method }))
  try { await chrome.debugger.sendCommand({ tabId }, 'Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }) } catch {}
}
async function bgRecoverOwnedTab(task, ownership, navToken) {
  let tab = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    bgGuard(task, ownership)
    try { await bgRace(task, timed('BG_RELOAD', chrome.tabs.reload(ownership.tabId), 3000)) } catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e }
    bgGuard(task, ownership)
    void addLog('bg.tab.reload', JSON.stringify({ taskId: task.taskId, tabId: ownership.tabId, attempt }))
    const deadline = Date.now() + BG_RELOAD_WAIT_MS
    while (Date.now() < deadline) {
      await bgRace(task, bgSleep(150)); bgGuard(task, ownership)
      let t; try { t = await bgRace(task, chrome.tabs.get(ownership.tabId)) } catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e; bgForgetTab(ownership.tabId); throw failure('TAB_CLOSED', 'TAB_CLOSED: task tab was closed') }
      bgGuard(task, ownership)
      const f = bgTargetFailure(t.url, task.allowedDomains)
      if (f) { if (f.code === 'BG_SENSITIVE_TARGET_DENIED') { await bgCloseOwnedTab(task, ownership, 'sensitive_after_reload'); throw f } await bgCloseOwnedTab(task, ownership, 'off_scope_after_reload'); throw failure('BG_REDIRECT_DENIED', 'BG_REDIRECT_DENIED: task tab left the allowlist after reload; tab closed') }
      const st = pageState(t)
      if (st === 'TAB_LOADING') continue
      if (st === 'READY') return t
      if (st === 'TAB_FROZEN' || st === 'TAB_DISCARDED') break
    }
  }
  throw failure('BG_TAB_NOT_READY', 'BG_TAB_NOT_READY: owned task tab could not be reloaded to READY within bounded attempts; no focus change')
}
async function bgWaitReady(task, ownership, navToken) {
  const deadline = Date.now() + Math.max(2000, Math.min(Number(runtime.bgNavWaitMs) || 12000, 30000))
  let reloaded = 0
  while (Date.now() < deadline) {
    bgGuard(task, ownership)
    let t
    try { t = await bgRace(task, chrome.tabs.get(ownership.tabId)) } catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e; bgForgetTab(ownership.tabId); throw failure('TAB_CLOSED', 'TAB_CLOSED: task tab was closed') }
    bgGuard(task, ownership)
    if (t.incognito) throw failure('PRIVATE_TAB', 'PRIVATE_TAB: background mode refuses InPrivate tabs')
    const cur = String(t.url || '')
    if (!cur || cur === 'about:blank') { await bgRace(task, bgSleep(120)); continue }
    if (!bgUrlAllowed(cur, task.allowedDomains)) { await bgCloseOwnedTab(task, ownership, 'off_scope_nav'); throw failure('BG_REDIRECT_DENIED', 'BG_REDIRECT_DENIED: navigation left the task allowlist; tab closed') }
    if (!bgTargetAllowed(cur, task.allowedDomains)) { await bgCloseOwnedTab(task, ownership, 'sensitive_nav'); throw failure('BG_SENSITIVE_TARGET_DENIED', 'BG_SENSITIVE_TARGET_DENIED: navigation reached a login/account/private page; tab closed') }
    const ns = runtime.bgNavState.get(ownership.tabId)
    const bound = !!(ns && ns.token === navToken)
    if (bound && ns.blocked.length > 0) { await bgCloseOwnedTab(task, ownership, 'blocked_request'); throw failure('BG_REDIRECT_DENIED', 'BG_REDIRECT_DENIED: a document request outside the task allowlist was blocked by the navigation guard; tab closed') }
    const st = pageState(t)
    if (st === 'READY' && bound && ns.loads > 0 && ns.frames.length > 0 && ns.frames[ns.frames.length - 1] === cur) return t
    if ((st === 'TAB_FROZEN' || st === 'TAB_DISCARDED' || st === 'unknown') && reloaded < 1) { reloaded += 1; await bgRecoverOwnedTab(task, ownership, navToken); continue }
    await bgRace(task, bgSleep(120))
  }
  throw failure('BG_NAV_NOT_CONFIRMED', 'BG_NAV_NOT_CONFIRMED: navigation did not complete and bind to the current request within the bounded wait; no page content was returned')
}
async function bgNavigateOwnedTab(task, ownership, url) {
  bgGuard(task, ownership)
  const f = bgTargetFailure(url, task.allowedDomains); if (f) throw f
  let t; try { t = await bgRace(task, chrome.tabs.get(ownership.tabId)) } catch (e) { if (e && e.code && String(e.code).startsWith('BG_')) throw e; bgForgetTab(ownership.tabId); throw failure('TAB_CLOSED', 'TAB_CLOSED: task tab was closed') }
  bgGuard(task, ownership)
  if (t.incognito) throw failure('PRIVATE_TAB', 'PRIVATE_TAB: background mode refuses InPrivate tabs')
  await bgEnsureNavGuard(task, ownership)
  const navToken = bgStartNavTracking(ownership.tabId, url)
  try { await bgRace(task, timed('BG_NAV', chrome.tabs.update(ownership.tabId, { url }), 4000)) }
  catch (e) {
    if (e && e.code && String(e.code).startsWith('BG_')) throw e
    if (e && e.code === 'BG_NAV_TIMEOUT') throw failure('BG_NAV_TIMEOUT', 'BG_NAV_TIMEOUT: navigation dispatch timed out')
    throw failure('BG_NAV_POLICY_DENIED', 'BG_NAV_POLICY_DENIED: navigation was rejected by the browser: ' + String(e && e.message || e).slice(0, 100))
  }
  bgGuard(task, ownership)
  const ready = await bgWaitReady(task, ownership, navToken)
  bgGuard(task, ownership)
  const f2 = bgTargetFailure(ready.url, task.allowedDomains)
  if (f2) { await bgCloseOwnedTab(task, ownership, 'final_target_denied'); throw f2 }
  return ready
}
async function bgCloseOwnedTab(task, ownership, reason) {
  const tabId = ownership.tabId
  bgForgetTab(tabId)
  const closed = await bgSafeRemoveTab(tabId)
  void addLog('bg.tab.close', JSON.stringify({ taskId: task.taskId, tabId, reason: String(reason || ''), closed }))
  return closed
}
async function bgCloseOwnedTabById(tabId, reason) {
  const own = runtime.bgTabs.get(tabId); if (!own) return
  bgForgetTab(tabId)
  const closed = await bgSafeRemoveTab(tabId)
  void addLog('bg.tab.close', JSON.stringify({ taskId: own.taskId, tabId, reason: String(reason || ''), closed, taskActive: !!runtime.bgTasks.get(own.taskId) }))
}
async function bgReadOwnedTab(task, ownership, method) {
  const tabId = ownership.tabId
  if (busy.has(tabId)) throw failure('TAB_BUSY', 'TAB_BUSY: tab ' + tabId + ' already has an in-flight operation')
  busy.add(tabId)
  try {
    bgGuard(task, ownership)
    let { tab } = await bgGetOwnedTab(task, tabId)
    const tf = bgTargetFailure(tab.url, task.allowedDomains); if (tf) throw tf
    let st = pageState(tab)
    if (st !== 'READY') {
      await bgEnsureNavGuard(task, ownership)
      const navToken = bgStartNavTracking(tabId, tab.url)
      await bgRecoverOwnedTab(task, ownership, navToken)
      tab = await bgWaitReady(task, ownership, navToken)
    }
    bgGuard(task, ownership)
    const tf2 = bgTargetFailure(tab.url, task.allowedDomains); if (tf2) throw tf2
    await bgEnsureNavGuard(task, ownership)
    const safety = await bgRace(task, evaluate(tabId, 'BGSAFETY', BG_SAFETY_EXPR, 3000))
    bgGuard(task, ownership)
    if (safety && safety.sensitive === true) throw failure('BG_SENSITIVE_PAGE', 'BG_SENSITIVE_PAGE: page appears to require login or is an account/private page; background public mode refuses to read it')
    await bgRace(task, evaluate(tabId, 'TITLE', 'document.title', 3000)); bgGuard(task, ownership)
    let result
    if (method === 'bg.read') {
      result = await bgRace(task, evaluate(tabId, 'BODY', READ_EXPR, 8000)); bgGuard(task, ownership)
      if (!result || result.url !== tab.url) throw failure('BG_NAV_NOT_CONFIRMED', 'BG_NAV_NOT_CONFIRMED: page url changed during read; content rejected')
      const f = bgTargetFailure(result.url, task.allowedDomains); if (f) throw f
      result = { title: result.title, url: result.url, text: result.text, links: result.links }
    } else {
      const isoCtx = await bgRace(task, ensureIsolatedContext(tabId)); bgGuard(task, ownership)
      result = await bgRace(task, isoEval(tabId, 'SNAPSHOT', snapshotExpr(tabId), 8000, isoCtx)); bgGuard(task, ownership)
      if (!result || result.url !== tab.url) throw failure('BG_NAV_NOT_CONFIRMED', 'BG_NAV_NOT_CONFIRMED: page url changed during snapshot; content rejected')
      const f = bgTargetFailure(result.url, task.allowedDomains); if (f) throw f
      result = { title: result.title, url: result.url, text: result.text, elements: result.elements, snapshotId: result.snapshotId, docToken: result.docToken }
    }
    // final synchronous authorization recheck BEFORE returning any content
    bgGuard(task, ownership)
    runtime[method === 'bg.read' ? 'lastReadAt' : 'lastSnapshotAt'] = now()
    void addLog('bg.' + (method === 'bg.read' ? 'read' : 'snapshot'), JSON.stringify({ taskId: task.taskId, tabId }))
    return result
  } finally { busy.delete(tabId) }
}
function bgResolveSearchHref(href) {
  try {
    const u = new URL(String(href || ''))
    if (/(^|\.)bing\.com$/.test(u.hostname) && /^\/ck\/a/.test(u.pathname)) {
      const raw = u.searchParams.get('u') || ''
      if (!raw.startsWith('a1')) return null
      const b64 = raw.slice(2).replace(/-/g, '+').replace(/_/g, '/')
      const bin = atob(b64)
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
      const target = new TextDecoder().decode(bytes)
      return /^https?:\/\//i.test(target) ? target : null
    }
    return /^https?:\/\//i.test(u.href) ? u.href : null
  } catch { return null }
}
function bgResolveSearchResults(rawResults, task) {
  const out = []; const seen = new Set()
  for (const r of Array.isArray(rawResults) ? rawResults : []) {
    const title = String(r && r.title || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!title) continue
    const url = bgResolveSearchHref(r && r.href)
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push({ title, url, snippet: String(r && r.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 300), allowed: bgTargetAllowed(url, task.allowedDomains), source: 'bing' })
    if (out.length >= 10) break
  }
  return out
}
async function bgSearch(params) {
  const task = bgTaskAuthorize(params.taskId, params.hostSessionId, 'search')
  const query = String(params.query || '').trim()
  if (!query || query.length > 500) throw failure('INVALID_ARGS', 'INVALID_ARGS: query must be a non-empty string (max 500 chars)')
  const searchUrl = 'https://www.bing.com/search?q=' + encodeURIComponent(query) + '&setlang=zh-Hans'
  const sf = bgTargetFailure(searchUrl, task.allowedDomains); if (sf) throw sf
  let ownership
  if (params.tabId !== undefined && params.tabId !== null) ownership = bgOwnershipFor(task, Number(params.tabId))
  else ownership = await bgCreateOwnedTab(task, 'about:blank')
  await bgNavigateOwnedTab(task, ownership, searchUrl)
  const result = await bgReadOwnedTab(task, ownership, 'bg.read')
  bgGuard(task, ownership)
  const raw = await bgRace(task, evaluate(ownership.tabId, 'BGSEARCH', BG_SEARCH_EXPR, 8000)); bgGuard(task, ownership)
  if (!raw || !Array.isArray(raw.results)) throw failure('BG_SEARCH_PARSE_FAILED', 'BG_SEARCH_PARSE_FAILED: could not extract structured search results from the current search page')
  const results = bgResolveSearchResults(raw.results, task)
  if (!results.length) throw failure('BG_SEARCH_NO_RESULTS', 'BG_SEARCH_NO_RESULTS: no titled search results could be extracted from the current Bing page; the page text is not returned as results')
  bgGuard(task, ownership)
  return { tabId: ownership.tabId, taskId: task.taskId, url: result.url, title: result.title, text: result.text, results, links: results.map((r) => ({ text: r.title, href: r.url })) }
}
async function bgVisit(params) {
  const task = bgTaskAuthorize(params.taskId, params.hostSessionId, 'navigate')
  const ownership = bgOwnershipFor(task, Number(params.tabId))
  const url = String(params.url || '')
  const ready = await bgNavigateOwnedTab(task, ownership, url)
  bgGuard(task, ownership)
  return { tabId: ownership.tabId, taskId: task.taskId, url: ready.url, title: ready.title || '', state: pageState(ready) }
}
async function bgReadCall(method, params) {
  const op = method === 'bg.read' ? 'read' : 'snapshot'
  const task = bgTaskAuthorize(params.taskId, params.hostSessionId, op)
  const ownership = bgOwnershipFor(task, Number(params.tabId))
  const result = await bgReadOwnedTab(task, ownership, method)
  bgGuard(task, ownership)
  return { tabId: ownership.tabId, taskId: task.taskId, ...result }
}
async function bgCreateTabCall(params) {
  const task = bgTaskAuthorize(params.taskId, params.hostSessionId, null)
  const ownership = await bgCreateOwnedTab(task, params.url ? String(params.url) : '')
  bgGuard(task, ownership)
  return { tabId: ownership.tabId, taskId: task.taskId, owner: 'dsh-bg', groupTitle: BG_GROUP_TITLE, groupId: ownership.groupId }
}
async function bgCloseTabCall(params) {
  const task = bgTaskAuthorize(params.taskId, params.hostSessionId, 'close')
  const ownership = bgOwnershipFor(task, Number(params.tabId))
  const closed = await bgCloseOwnedTab(task, ownership, 'host_close_tab')
  if (!closed) throw failure('BG_CLOSE_NOT_CONFIRMED', 'BG_CLOSE_NOT_CONFIRMED: browser did not confirm the task tab closed')
  bgGuard(task)
  return { ok: true, tabId: ownership.tabId, taskId: task.taskId, closed: true }
}
async function bgStopTaskCall(params) {
  bgModeRequireEnabled()
  const taskId = String(params.taskId || '')
  const task = runtime.bgTasks.get(taskId)
  if (!task) throw failure('BG_TASK_UNKNOWN', 'BG_TASK_UNKNOWN: no active background task grant for this taskId')
  if (!params.hostSessionId || task.hostSessionId !== params.hostSessionId) throw failure('BG_TASK_FORBIDDEN', 'BG_TASK_FORBIDDEN: task grant is bound to another host session')
  const r = await revokeBgTask(taskId, 'host_stop_task', { closeTabs: true })
  if (r.failedTabs && r.failedTabs.length) return { ok: false, taskId, stopped: true, closedTabs: r.closedTabs || 0, failedTabs: r.failedTabs }
  return { ok: true, taskId, stopped: true, closedTabs: r.closedTabs || 0, failedTabs: [] }
}

async function handleCall(msg) {
  const method = msg.method
  void addLog('debug.call.received', String(method) + ' id=' + String(msg.id))
  const params = msg.params || {}
  try {
    if (method === 'bg.mode.state') return { ok: true, result: bgModeView() }
    if (method === 'bg.task.start') return { ok: true, result: await bgTaskStart(params) }
    if (method === 'bg.task.stop') return { ok: true, result: await bgStopTaskCall(params) }
    if (method === 'bg.tab.create') return { ok: true, result: await bgCreateTabCall(params) }
    if (method === 'bg.search') return { ok: true, result: await bgSearch(params) }
    if (method === 'bg.visit') return { ok: true, result: await bgVisit(params) }
    if (method === 'bg.read' || method === 'bg.snapshot') return { ok: true, result: await bgReadCall(method, params) }
    if (method === 'bg.tab.close') return { ok: true, result: await bgCloseTabCall(params) }
    if (method === 'page.restore') return { ok: true, result: await restoreFrozenTab(params) }
    if (method === 'tabs.list') return { ok: true, result: { tabs: await leaseList(), dropped: droppedList() } }
    if (method === 'page.fetchHtml') return { ok: true, result: await fetchHtmlForUrl(params) }
    if (method === 'page.fetchAbort') {
      const opId = String(params.opId || '')
      const task = runtime.fetchTasks.get(opId)
      if (!task) return { ok: true, result: { ok: true, aborted: false, opId } }
      task.abort(failure('FETCH_ABORTED', 'aborted by host'))
      return { ok: true, result: { ok: true, aborted: true, opId } }
    }
    if (method === 'page.writeAbort') {
      const opId = String(params.opId || '')
      const rawReason = typeof params.reason === 'string' && params.reason ? params.reason : (typeof params.code === 'string' && params.code ? params.code : 'USER_CANCELLED')
      const receipt = cancelWriteOp(opId, rawReason, typeof params.sessionId === 'string' ? params.sessionId : '')
      void addLog('write.abort.request', JSON.stringify({ opId, reason: receipt.reason, receipt: receipt.receipt, executionStatus: receipt.executionStatus, transportStatus: receipt.transportStatus || 'OK' }))
      return { ok: true, result: receipt }
    }
    if (method === 'page.isolationState') {
      const opId = String(params.opId || '')
      const opRec = runtime.writeOps.get(opId)
      // R48c fix: expose authoritative terminal evidence so the host can clear an over-conservative quarantine after e.g. Stop while pending.
      return { ok: true, result: { ok: true, opId, isolated: runtime.tabIsolation.has(opId), released: runtime.releasedOps.has(opId), terminal: !!(opRec && opRec.finishedAt), executionStatus: opRec ? opRec.executionStatus : null, committed: opRec ? opRec.commitDispatched === true : false, reasonCode: opRec ? (opRec.reason || null) : null, lifecycle: runtime.lifecycle, sessionId: runtime.sessionId, retryAllowed: false } }
    }
    if (method === 'page.navigate') return await writeAction('edge_navigate', 'navigate', 'Page.navigate', params)
    if (method === 'page.click') return await writeAction('edge_click', 'click', 'Runtime.evaluate', params)
    if (method === 'page.type') return await writeAction('edge_type', 'type', 'Runtime.evaluate', params)
    if (method === 'page.select') return await writeAction('edge_select', 'select', 'Runtime.evaluate', params)
    if (method === 'page.waitFor') return await runWaitFor(params)
    if (method === 'page.read' || method === 'page.snapshot' || method === 'page.screenshot') {
      const tabId = Number(params.tabId)
      if (!runtime.leases.has(tabId)) { const nf = missingLeaseFailure(tabId); return { ok: false, error: { code: nf.code, message: nf.message } } }
      return await collect(tabId, method, params)
    }
    return { ok: false, error: { code: 'E_METHOD', message: 'unknown method ' + String(method) } }
  } catch (e) {
    const err = { code: (e && e.code) || 'EXTENSION_ERROR', message: String(e && e.message || e).slice(0, 300) }
    for (const k of ['executionStatus', 'reason', 'reasonCode', 'stage', 'opId', 'approvalId', 'transportStatus', 'outcome', 'retryAllowed', 'terminal', 'hostSessionId', 'extSessionId', 'requestId']) { if (e && e[k] !== undefined) err[k] = e[k] }
    if (err.executionStatus && err.reasonCode === undefined) err.reasonCode = err.reason || err.code
    if (err.executionStatus && err.transportStatus === undefined) err.transportStatus = 'OK'
    if (err.executionStatus && err.outcome === undefined) err.outcome = outcomeOf(err.executionStatus, err.transportStatus)
    if (err.executionStatus) err.retryAllowed = false
    return { ok: false, error: err }
  }
}

async function snapshot() {
  const { probePort, probeLog = [] } = await chrome.storage.local.get(['probePort', 'probeLog'])
  let alarm = null
  try { alarm = await chrome.alarms.get(RECONNECT_ALARM) } catch {}
  return {
    ok: true, extId: chrome.runtime.id,
    lifecycle: runtime.lifecycle, sessionId: runtime.sessionId, capabilities: { ...runtime.capabilities }, retryAllowed: false,
    restoreEnabled: runtime.restoreEnabled === true,
    bgMode: bgModeView(),
    connected: !!(runtime.ws && runtime.ws.readyState === 1 && runtime.helloOk),
    wsState: runtime.ws ? runtime.ws.readyState : null,
    port: probePort ?? null,
    tokenPresent: !!runtime.token, allowedHosts: runtime.allowedHosts,
    leases: Array.from(runtime.leases.values()).map((l) => ({ tabId: l.tabId, title: l.title || '', url: sanitizeDisplayUrl(l.url || ''), shared: 'read', owner: l.owner || 'user', ephemeral: l.ephemeral === true, readOnly: true, leaseId: l.leaseId || '', targetId: l.targetId || '', fingerprint: l.fingerprint || '' })),
    fetchEnabled: runtime.fetchEnabled === true,
    activeFetches: Array.from(runtime.fetchTasks.values()).map((t) => ({ opId: t.opId, tabId: t.tabId })),
    pendingApprovals: pendingList(),
    pendingCount: runtime.pendingWrites.size,
    writeApprovals: approvalList(),
    isolatedTabs: isolationList(),
    recentOps: recentOpsList(30),
    agentTabs: Array.from(runtime.agentTabs),
    writeAudit: runtime.writeAudit.slice(-50),
    lastHelloOk: runtime.lastHelloOk, lastClose: runtime.lastClose, lastDetach: runtime.lastDetach,
    lastAttach: runtime.lastAttach, lastError: runtime.lastError, lastPongAt: runtime.lastPongAt,
    lastReadAt: runtime.lastReadAt, lastSnapshotAt: runtime.lastSnapshotAt, lastScreenshotAt: runtime.lastScreenshotAt,
    alarm: alarm ? { name: alarm.name, scheduledTime: alarm.scheduledTime, periodInMinutes: alarm.periodInMinutes ?? null, persistAcrossSessions: alarm.persistAcrossSessions ?? null } : null,
    logs: probeLog,
  }
}

async function handleMessage(msg) {
  const type = msg && msg.type
  // Diagnostic acknowledgement only. Never grant, deny or extend a pending action.
  if (type === 'review/viewport') {
    const p = runtime.pendingWrites.get(msg.id)
    if (!p || Date.now() >= Date.parse(p.expiresAt)) return {ok:false,error:'NO_PENDING'}
    if (!p.viewportLogged) {
      p.viewportLogged = true
      void addLog('review.viewport', JSON.stringify({id:p.id, tabId:p.tabId, tool:p.tool,
        view:msg.view === 'compact' ? 'compact' : 'control'}))
    }
    return {ok:true}
  }
  if (type === 'review/state') {
    const last = runtime.writeAudit.at(-1)
    return {ok:true, connected:!!(runtime.helloOk && runtime.ws?.readyState === 1), lifecycle: runtime.lifecycle, sessionId: runtime.sessionId, capabilities: { ...runtime.capabilities }, restoreEnabled: runtime.restoreEnabled === true, bgMode: bgModeView(),
      pendingApprovals:pendingList(), writeApprovals:approvalList(), isolatedTabs:isolationList(), recentOps:recentOpsList(30),
      writeAudit:runtime.writeAudit.slice(-20),
      last:last && {opId:last.opId, approvalId:last.approvalId, tool:last.tool, tabId:last.tabId, time:last.time, code:last.reason || 'OK', reasonCode:last.reasonCode || last.reason || 'OK', stage:last.stage, executionStatus:last.executionStatus, transportStatus:last.transportStatus, outcome:last.outcome, retryAllowed:false}}
  }
  if (type === 'probe/getState') return await snapshot()
  if (type === 'probe/setFetchEnabled') {
    const want = msg.enabled === true
    if (want && (!Array.isArray(runtime.allowedHosts) || runtime.allowedHosts.length === 0)) {
      await addLog('fetch.toggle.refused', 'ALLOWLIST_EMPTY')
      return { ...(await snapshot()), action: 'setFetchEnabled', actionResult: { ok: false, error: 'ALLOWLIST_EMPTY', message: 'allowedHosts is empty; connect with a non-empty allowlist first' } }
    }
    runtime.fetchEnabled = want
    try { await chrome.storage.local.set({ fetchEnabled: want }) } catch {}
    if (!want) abortAllFetchTasks('FETCH_DISABLED', 'fetch disabled by user')
    await addLog('fetch.toggle', want ? 'on' : 'off')
    return { ...(await snapshot()), action: 'setFetchEnabled', actionResult: { ok: true, enabled: want } }
  }
  if (type === 'write/approve') {
    const r = resolvePendingWrite(String(msg.id || ''), true)
    return { ...(await snapshot()), action: 'write/approve', actionResult: r }
  }
  if (type === 'write/deny') {
    const r = resolvePendingWrite(String(msg.id || ''), false)
    return { ...(await snapshot()), action: 'write/deny', actionResult: r }
  }
  if (type === 'write/revoke') {
    const tabId = Number(msg.tabId)
    const had = invalidateWriteApprovals(tabId)
    abortWriteTaskForTab(tabId, 'USER_REVOKED', 'write approval revoked by user')
    await addLog('write.approval.revoked', 'tabId=' + tabId + ' had=' + had)
    return { ...(await snapshot()), action: 'write/revoke', actionResult: { ok: true, tabId, had } }
  }
  if (type === 'write/releaseIsolation') {
    // Human release only: this message is handled on chrome.runtime (control page), never on the WS call path.
    const rawTab = msg.tabId
    const hasTab = rawTab !== undefined && rawTab !== null && rawTab !== ''
    const tabId = Number(rawTab)
    if (hasTab && !Number.isInteger(tabId)) return { ...(await snapshot()), action: 'write/releaseIsolation', actionResult: { ok: false, error: 'INVALID_TAB' } }
    if (msg.confirm !== true) return { ...(await snapshot()), action: 'write/releaseIsolation', actionResult: { ok: false, error: 'CONFIRM_REQUIRED' } }
    if (!msg.opId && !hasTab) return { ...(await snapshot()), action: 'write/releaseIsolation', actionResult: { ok: false, error: 'ISOLATION_ID_REQUIRED' } }
    const r = releaseIsolation(hasTab ? tabId : null, msg.opId ? String(msg.opId) : '')
    return { ...(await snapshot()), action: 'write/releaseIsolation', actionResult: r }
  }
  if (type === 'write/testCapabilities') {
    // Isolated-fixture testing only; control page (chrome.runtime) only, never reachable from WS calls or agent tools. Not persisted across restarts.
    if (msg.confirm !== true) return { ...(await snapshot()), action: 'write/testCapabilities', actionResult: { ok: false, error: 'CONFIRM_REQUIRED' } }
    const c = msg.capabilities && typeof msg.capabilities === 'object' ? msg.capabilities : {}
    const next = { ...runtime.capabilities }
    for (const k of ['type', 'click', 'navigate', 'select']) { if (typeof c[k] === 'boolean') next[k] = c[k] }
    runtime.capabilities = next
    await addLog('write.capabilities.fixtureEnabled', JSON.stringify({ capabilities: next, note: redactText(msg.note || '', 60) }))
    return { ...(await snapshot()), action: 'write/testCapabilities', actionResult: { ok: true, capabilities: { ...next } } }
  }
  if (type === 'restore/setEnabled') {
    // R56: the edge_restore candidate is default-OFF. Control page only (two-step confirm, never persisted, never reachable from WS/agent).
    if (msg.confirm !== true) return { ...(await snapshot()), action: 'restore/setEnabled', actionResult: { ok: false, error: 'CONFIRM_REQUIRED' } }
    runtime.restoreEnabled = msg.enabled === true
    await addLog('restore.toggle', runtime.restoreEnabled ? 'on' : 'off')
    return { ...(await snapshot()), action: 'restore/setEnabled', actionResult: { ok: true, restoreEnabled: runtime.restoreEnabled } }
  }
  if (type === 'probe/connect') {
    void addLog('probe.connect.request', 'codeLen=' + String(msg.code || '').trim().length)
    if (typeof msg.code === 'string' && msg.code.trim()) runtime.pairingCode = msg.code.trim()
    await loadToken()
    const r = await connectToPort(Number(msg.port))
    if (!r.ok) runtime.lastError = r.error || 'connect failed'
    return { ...(await snapshot()), action: 'connect', actionResult: r }
  }
  if (type === 'probe/disconnect') {
    closeSocket('user disconnect'); await chrome.storage.local.remove('probePort'); runtime.reconnectAttempts = 99
    if (runtime.reconnectTimer) { clearTimeout(runtime.reconnectTimer); runtime.reconnectTimer = null }
    runtime.pairingCode = null; clearLeases('STOPPED'); try { if (runtime.bgLastRevoke) await runtime.bgLastRevoke } catch {} runtime.bgLastRevoke = null; await addLog('probe.disconnect', 'user')
    return { ...(await snapshot()), action: 'disconnect' }
  }
  if (type === 'probe/rotate') {
    if (!runtime.ws || runtime.ws.readyState !== 1 || !runtime.helloOk) return { ...(await snapshot()), action: 'rotate', actionResult: { ok: false, error: 'not connected' } }
    try { runtime.ws.send(JSON.stringify({ type: 'rotate', token: runtime.token })); await addLog('probe.rotate.sent', ''); return { ...(await snapshot()), action: 'rotate', actionResult: { ok: true, requested: true } } }
    catch (e) { return { ...(await snapshot()), action: 'rotate', actionResult: { ok: false, error: String(e && e.message || e) } } }
  }
  if (type === 'probe/revoke') {
    if (runtime.ws && runtime.ws.readyState === 1 && runtime.token) { try { runtime.ws.send(JSON.stringify({ type: 'revoke', token: runtime.token })); await addLog('probe.revoke.sent', '') } catch {} }
    else { runtime.token = null; await chrome.storage.local.remove(['bridgeToken', 'probePort']); clearLeases('revoke'); closeSocket('revoke') }
    return { ...(await snapshot()), action: 'revoke' }
  }
  if (type === 'bgmode/enable') {
    if (msg.confirm !== true) return { ...(await snapshot()), action: 'bgmode/enable', actionResult: { ok: false, error: 'CONFIRM_REQUIRED' } }
    try { const view = await bgEnableMode(msg.domains, msg.ops); return { ...(await snapshot()), action: 'bgmode/enable', actionResult: { ok: true, bgMode: view } } }
    catch (e) { return { ...(await snapshot()), action: 'bgmode/enable', actionResult: { ok: false, error: String(e && (e.code || e.message) || e) } } }
  }
  if (type === 'bgmode/disable') {
    if (msg.confirm !== true) return { ...(await snapshot()), action: 'bgmode/disable', actionResult: { ok: false, error: 'CONFIRM_REQUIRED' } }
    const r = await bgDisableMode('control_page_disable'); void addLog('bgmode.disable', JSON.stringify(r))
    return { ...(await snapshot()), action: 'bgmode/disable', actionResult: { ok: true, revokedTasks: r.tasks, closedTabs: r.closedTabs, failedTabs: r.failedTabs || [] } }
  }
  if (type === 'bgmode/stopTask') {
    if (msg.confirm !== true) return { ...(await snapshot()), action: 'bgmode/stopTask', actionResult: { ok: false, error: 'CONFIRM_REQUIRED' } }
    const r = await revokeBgTask(String(msg.taskId || ''), 'control_page_stop', { closeTabs: true })
    return { ...(await snapshot()), action: 'bgmode/stopTask', actionResult: { ok: r.revoked === true && !(r.failedTabs && r.failedTabs.length), taskId: r.taskId, closedTabs: r.closedTabs || 0, failedTabs: r.failedTabs || [] } }
  }
  if (type === 'lease/candidates') {
    const tabs = await chrome.tabs.query({})
    const candidates = []
    for (const t of tabs) {
      if (!Number.isInteger(t.id)) continue
      if (runtime.bgTabs.has(t.id)) continue
      try { checkSite(t) } catch { continue }
      candidates.push({id:t.id, active:!!t.active, windowId:t.windowId, title:t.title, url:t.url, state:pageState(t),
        shared:runtime.leases.has(t.id), owner: (runtime.leases.get(t.id) && runtime.leases.get(t.id).owner) || 'user', ephemeral: !!(runtime.leases.get(t.id) && runtime.leases.get(t.id).ephemeral)})
    }
    return {ok:true, candidates}
  }
  if (type === 'lease/add' || type === 'lease/restore') {
    const tabId = Number(msg.tabId)
    const socket = runtime.ws
    try {
      const tab = await chrome.tabs.get(tabId)
      if (!runtime.helloOk || !socket || socket !== runtime.ws || socket.readyState !== 1) throw failure('DISCONNECTED')
      if (runtime.bgTabs.has(tabId)) throw failure('BG_TAB_OWNED', 'BG_TAB_OWNED: tab is owned by a DSH background task; personal sharing cannot claim it')
      if (runtime.leases.get(tabId) && runtime.leases.get(tabId).ephemeral) throw failure('EPHEMERAL_LEASE', 'temporary fetch tab is managed by bridge-fetch')
      if (tab.url !== msg.expectedUrl || tab.pendingUrl) throw failure('REFRESH_LIST')
      checkSite(tab)
      const state = pageState(tab)
      if (type === 'lease/restore') {
        if (state !== 'TAB_DISCARDED' && state !== 'TAB_FROZEN') throw failure('REFRESH_LIST')
        // A user clicked Restore for this specific row. Never transfer a lease across a load.
        dropLease(tabId, 'explicit restore', false, { code: 'RESHARE_REQUIRED' })
        await timed('ACTIVATE', chrome.tabs.update(tabId, {active:true}), 4000)
        return {ok:true, actionResult:{ok:true, tabId, state:'RESHARE_REQUIRED'}}
      }
      if (state !== 'READY') throw stateFailure(state)
      runtime.lastSnapshotByTab.delete(tabId)
      runtime.tabContexts.delete(tabId)
      runtime.leases.set(tabId, { tabId, url: tab.url || '', title: tab.title || '', grantedAt: now(), leaseId: 'L-' + crypto.randomUUID(), targetId: 'T-' + crypto.randomUUID(), fingerprint: sanitizeDisplayUrl(tab.url || '') })
      runtime.droppedTabs.delete(tabId)
      await addLog('lease.add', 'tabId=' + tabId + ' host=' + new URL(tab.url).hostname)
      sendWs({ type: 'event', name: 'lease_changed' })
      return { ...(await snapshot()), action: 'lease/add', actionResult: { ok: true, tabId } }
    } catch (e) { return { ...(await snapshot()), action: type, actionResult: { ok: false, error: String(e && e.message || e) } } }
  }
  if (type === 'lease/remove') {
    const tabId = Number(msg.tabId)
    if (runtime.leases.get(tabId) && runtime.leases.get(tabId).ephemeral) return { ...(await snapshot()), action: 'lease/remove', actionResult: { ok: false, error: 'EPHEMERAL_LEASE: temporary fetch tab is managed by bridge-fetch' } }
    dropLease(tabId, 'user remove'); await addLog('lease.remove', 'tabId=' + tabId)
    return { ...(await snapshot()), action: 'lease/remove', actionResult: { ok: true, tabId } }
  }
  if (type === 'probe/attach') {
    const tabId = Number(msg.tabId)
    try {
      if (!runtime.leases.has(tabId) || busy.has(tabId) || runtime.leases.get(tabId).ephemeral) throw failure('SHARE_FIRST_OR_BUSY')
      busy.add(tabId)
      let title
      try {
        await ensureAttached(tabId)
        title = await evaluate(tabId, 'TITLE', 'document.title', 3000)
      } catch (e) { await releaseOwned(tabId); throw e }
      finally { busy.delete(tabId) }
      runtime.lastAttach = { ok: true, tabId, title, at: now() }
      await addLog('debugger.attach', JSON.stringify({ tabId, ok: true, title }))
      return { ...(await snapshot()), action: 'attach', actionResult: { ok: true, tabId, title } }
    } catch (e) { runtime.lastAttach = { ok: false, tabId, error: String(e?.message || e), at: now() }; await addLog('debugger.attach', JSON.stringify({ tabId, ok: false, error: String(e?.message || e) })); return { ...(await snapshot()), action: 'attach', actionResult: { ok: false, error: String(e?.message || e) } } }
  }
  if (type === 'probe/detach') {
    const tabId = msg.tabId ?? runtime.lastAttach?.tabId ?? null
    if (tabId === null || tabId === undefined) return { ...(await snapshot()), action: 'detach', actionResult: { ok: false, error: 'no attached tab' } }
    abortFetchTaskForTab(Number(tabId), 'FETCH_ABORTED', 'debugger detached by user')
    try { await timed("DETACH", chrome.debugger.detach({ tabId: Number(tabId) }), 2000); runtime.attached.delete(Number(tabId)); dropLease(Number(tabId), "manual detach", true); await addLog('debugger.detach', 'tabId=' + tabId); return { ...(await snapshot()), action: 'detach', actionResult: { ok: true } } }
    catch (e) { return { ...(await snapshot()), action: 'detach', actionResult: { ok: false, error: String(e?.message || e) } } }
  }
  if (type === 'probe/testAlarm') { await ensureAlarm(); return { ...(await snapshot()), action: 'testAlarm' } }
  if (type === 'probe/clearLog') { await chrome.storage.local.set({ probeLog: [] }); return await snapshot() }
  return { ...(await snapshot()), action: 'unknown', actionResult: { ok: false, error: 'unknown message ' + String(type) } }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }))
  return true
});

chrome.runtime.onInstalled.addListener(() => {
  (async () => { await ensurePanelBehavior(); await ensureAlarm(); await addLog('runtime.onInstalled', chrome.runtime.getManifest().version) })()
});

chrome.runtime.onStartup.addListener(() => {
  (async () => {
    await loadToken(); await ensurePanelBehavior(); await ensureAlarm(); await addLog('runtime.onStartup', '')
    const { probePort } = await chrome.storage.local.get('probePort')
    if (probePort) { await addLog('runtime.onStartup.reconnect', 'port ' + probePort); await connectToPort(Number(probePort)) }
  })()
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== RECONNECT_ALARM) return
  (async () => {
    await loadToken(); await ensureAlarm(); await addLog('alarm.onAlarm', 'periodInMinutes=' + (alarm.periodInMinutes ?? null))
    if (runtime.ws && runtime.ws.readyState <= 1) return
    const { probePort } = await chrome.storage.local.get('probePort')
    if (probePort) { await addLog('alarm.reconnect', 'port ' + probePort); await connectToPort(Number(probePort)) }
  })()
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const ownBg = runtime.bgTabs.get(tabId)
  if (ownBg) {
    const bgTask = runtime.bgTasks.get(ownBg.taskId)
    const u = (tab && typeof tab.url === 'string' && tab.url) || (changeInfo && typeof changeInfo.url === 'string' && changeInfo.url) || ''
    if (!bgTask || Date.now() > bgTask.expiresAt) { if (bgTask) revokeBgTask(bgTask.taskId, 'expired', { closeTabs: true }); else void bgCloseOwnedTabById(tabId, 'no_task'); return }
    if (u && u !== 'about:blank' && !bgTargetAllowed(u, bgTask.allowedDomains)) { void bgCloseOwnedTabById(tabId, 'off_scope_or_sensitive_nav_event'); }
    return
  }
  const lease = runtime.leases.get(tabId)
  if (!lease) return
  if (lease.owner === 'bridge-fetch') { if (tab && tab.title && tab.title !== lease.title) lease.title = tab.title; return }
  if (changeInfo.discarded === true || changeInfo.status === 'unloaded') { dropLease(tabId, 'tab discarded', false, { code: 'TAB_DISCARDED' }); lease.writeEpoch = (lease.writeEpoch || 0) + 1; void addLog('lease.invalidated.nav', 'tabId=' + tabId); return }
  const navUrl = (changeInfo && typeof changeInfo.url === 'string' && changeInfo.url) || (tab && typeof tab.url === 'string' && tab.url !== lease.url ? tab.url : '')
  if (changeInfo.status === 'loading' || navUrl) {
    lease.writeEpoch = (lease.writeEpoch || 0) + 1
    runtime.lastSnapshotByTab.delete(tabId)
    runtime.tabContexts.delete(tabId)
    // A dispatched click may itself cause the navigation: only pending (not yet dispatched) writes are cancelled here.
    invalidateWriteStateForTab(tabId, 'NAVIGATED', 'tab navigated while write pending', true)
    if (navUrl) {
      if (!allowedFetchUrl(navUrl)) { dropLease(tabId, 'navigated off allowlist'); void addLog('lease.invalidated.nav', 'tabId=' + tabId); return }
      // R56: a read lease is bound to the origin the user shared. Cross-origin navigation never inherits it.
      if (originOfUrl(navUrl) !== originOfUrl(lease.url)) {
        dropLease(tabId, 'cross-origin navigation', false, { code: 'RESHARE_REQUIRED' })
        void addLog('lease.invalidated.crossorigin', 'tabId=' + tabId + ' from=' + originOfUrl(lease.url) + ' to=' + originOfUrl(navUrl))
        return
      }
      lease.url = navUrl
    }
    if (tab && tab.title && tab.title !== lease.title) lease.title = tab.title
    return
  }
  if (tab && tab.title && tab.title !== lease.title) lease.title = tab.title
});
chrome.tabs.onRemoved.addListener((tabId) => { try { bgForgetTab(tabId) } catch {} abortFetchTaskForTab(tabId, 'TAB_CLOSED', 'temporary tab closed'); abortWriteTaskForTab(tabId, 'TAB_CLOSED', 'tab closed'); dropLease(tabId, 'tab closed', true, { code: 'TAB_CLOSED' }); rememberDropped(tabId, 'TAB_CLOSED', 'tab closed') });

chrome.debugger.onEvent.addListener(onDebuggerEvent);
chrome.debugger.onDetach.addListener((source, reason) => {
  runtime.lastDetach = { tabId: source && source.tabId !== undefined ? source.tabId : null, reason: String(reason), at: now() }
  const tabId = source && source.tabId
  runtime.attached.delete(tabId)
  runtime.tabContexts.delete(tabId)
  abortFetchTaskForTab(tabId, 'DEBUGGER_DETACHED', 'debugger detached: ' + String(reason))
  abortWriteTaskForTab(tabId, 'DEBUGGER_DETACHED', 'debugger detached: ' + String(reason))
  if (runtime.leases.has(tabId)) { dropLease(tabId, 'debugger detached', true); void addLog('lease.invalidated.detach', 'tabId=' + tabId + ' reason=' + String(reason)) }
  void addLog('debugger.onDetach', 'tabId=' + tabId + ' reason=' + String(reason))
  sendWs({ type: 'event', name: 'debugger.detached', detail: runtime.lastDetach })
});

// Every SW start: ensure alarm exists, load token, then try reconnecting (independent of control page).
(async () => {
  await loadToken(); await loadFetchEnabled(); await ensurePanelBehavior(); const alarm = await ensureAlarm(); await refreshBadge()
  await addLog('sw.start', 'alarm=' + (alarm ? JSON.stringify({ scheduledTime: alarm.scheduledTime, periodInMinutes: alarm.periodInMinutes }) : 'null'))
  const { probePort } = await chrome.storage.local.get('probePort')
  if (probePort && (!runtime.ws || runtime.ws.readyState > 1)) {
    await addLog('sw.start.reconnect', 'port ' + probePort)
    const r = await connectToPort(Number(probePort)); await addLog('sw.start.connect.result', JSON.stringify(r))
  }
})().catch(async (e) => { try { await addLog('sw.start.error', String(e?.message || e)) } catch {} });

export { leaseList, runtime, LEASE_DIAG_TIMEOUT_MS, restoreFrozenTab, resolvePendingWrite }
