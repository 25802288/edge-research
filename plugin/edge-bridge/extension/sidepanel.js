// DSH Edge Bridge — Phase 1 read-only MVP control page (vanilla ES module, inline DOM).
const $ = (id) => document.getElementById(id)

function fmt(x) {
  if (x === null || x === undefined) return '—'
  return typeof x === 'string' ? x : JSON.stringify(x)
}

// Observe the actual Allow button, not just queue presence. This cannot prove OS-level visibility.
const viewportButtons = new Map()
function reportViewport() {
  if (document.visibilityState !== 'visible') return
  for (const [btn, entry] of viewportButtons) {
    if (!entry.inside || entry.sent || !btn.isConnected || btn.disabled) continue
    const r = btn.getBoundingClientRect()
    if (!r.width || !r.height || r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) continue
    entry.sent = true
    void send('review/viewport', {id:entry.id, view:location.search === '?review=1' ? 'compact' : 'control'})
  }
}
const viewportObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const e of entries) {
    const entry = viewportButtons.get(e.target)
    if (entry) entry.inside = e.isIntersecting && e.intersectionRatio >= 0.99
  }
  reportViewport()
}, {threshold:[0,0.99,1]}) : null
document.addEventListener('visibilitychange', reportViewport)
let pendingKey = null
let resultsKey = null
function renderResults(s) {
  const box = $('writeResults')
  if (!box) return
  const ops = Array.isArray(s.recentOps) ? s.recentOps : []
  const iso = Array.isArray(s.isolatedTabs) ? s.isolatedTabs : []
  const key = JSON.stringify([iso, ops.slice(-10)])
  if (key === resultsKey) return
  resultsKey = key
  box.replaceChildren()
  if (!ops.length && !iso.length) { box.textContent = '(暂无写记录)'; return }
  for (const i of iso) {
    const row = document.createElement('p')
    row.textContent = ['隔离中 tab ' + i.tabId, 'opId=' + i.opId, 'targetId=' + (i.targetId || '—'), 'fingerprint=' + (i.fingerprint || '—'), (i.tool || '') + '/' + (i.action || ''), 'reasonCode=' + (i.reason || ''), 'executionStatus=' + i.executionStatus, 'retryAllowed=false', 'since ' + new Date(i.since).toLocaleTimeString()].join(' · ') + ' '
    const btn = document.createElement('button')
    btn.textContent = '人工核对页面内容后解除隔离'
    let armed = false
    btn.onclick = async () => {
      if (!armed) { armed = true; btn.textContent = '再次点击确认：已人工读回核对，解除隔离'; return }
      btn.disabled = true
      const r = await send('write/releaseIsolation', { tabId: i.tabId, opId: i.opId, confirm: true })
      resultsKey = null
      render(r)
      const ar = r.actionResult || {}
      if ($('writemsg')) $('writemsg').textContent = ar.ok ? ('已解除隔离 tab ' + i.tabId + '（' + i.opId + '）。注意：解除隔离不会撤销已经发生的页面动作。') : ('解除隔离失败: ' + (ar.error || r.error || 'unknown'))
      await syncReview()
    }
    row.append(btn)
    box.append(row)
  }
  for (const o of ops.slice(-10).reverse()) {
    const row = document.createElement('p')
    row.textContent = [o.opId, o.tool + '/' + o.action, 'tab ' + o.tabId, o.host, 'stage=' + o.stage, 'transportStatus=' + (o.transportStatus || 'OK'), 'executionStatus=' + o.executionStatus, 'outcome=' + (o.outcome || '—'), 'reasonCode=' + (o.reason || '—'), 'retryAllowed=false', o.finishedAt || o.requestedAt || ''].join(' · ')
    box.append(row)
  }
}
function renderWrites(s) {
  const root = $('pendingWrites')
  const key = JSON.stringify(s.pendingApprovals || [])
  if (root && key !== pendingKey) {
    pendingKey = key
    const pending = Array.isArray(s.pendingApprovals) ? s.pendingApprovals : []
    viewportObserver?.disconnect()
    viewportButtons.clear()
    root.replaceChildren()
    if (!pending.length) root.textContent = '(无待确认写操作)'
    for (const p of pending) {
      const row = document.createElement('p')
      row.textContent = [p.opId || p.id, 'tab ' + p.tabId, p.tool + '/' + p.action, p.host, (p.actionLabel || '') + ' ' + (p.detail || '')].concat(p.targetUrl ? ['→ ' + p.targetUrl] : []).concat(['expires ' + new Date(p.expiresAt).toLocaleTimeString()]).join(' · ') + ' '
      const act = (label, type) => {
        const btn = document.createElement('button')
        btn.textContent = label
        btn.onclick = async () => {
          if (btn.disabled) return
          btn.disabled = true
          pendingKey = null
          const r = await send(type, { id: p.id })
          render(r)
          const ar = r.actionResult || {}
          if ($('writemsg')) $('writemsg').textContent = ar.ok ? (type === 'write/approve' ? '已允许本次写操作（' + p.id + '）— 授权不等于执行成功，结果见下方' : '已拒绝写操作（' + p.id + '）') : ('操作失败: ' + (ar.error || r.error || 'unknown'))
          await refresh()
        }
        row.append(btn)
        if (type === 'write/approve') {
          viewportButtons.set(btn, {id:p.id, inside:false, sent:false})
          viewportObserver?.observe(btn)
        }
      }
      act('允许本次', 'write/approve')
      act('拒绝', 'write/deny')
      root.append(row)
    }
  }
  const ar = $('writeApprovals')
  if (ar) {
    const list = Array.isArray(s.writeApprovals) ? s.writeApprovals : []
    ar.replaceChildren()
    if (!list.length) ar.textContent = '(无有效写批准)'
    for (const a of list) {
      const row = document.createElement('p')
      row.textContent = ['tab ' + a.tabId, a.opId || a.id, (a.tool || '') + '/' + (a.action || ''), a.origin, a.host, '已授权（不代表已执行）'].concat(a.targetUrl ? ['→ ' + a.targetUrl] : []).concat(['approved ' + new Date(a.approvedAt).toLocaleTimeString()]).join(' · ') + ' '
      const btn = document.createElement('button')
      btn.textContent = '撤销写批准'
      btn.onclick = async () => { btn.disabled = true; const r = await send('write/revoke', { tabId: a.tabId }); render(r); if ($('writemsg')) $('writemsg').textContent = '已撤销写批准 tab ' + a.tabId; await refresh() }
      row.append(btn)
      ar.append(row)
    }
  }
  renderResults(s)
}

async function send(type, payload = {}) {
  try {
    const res = await chrome.runtime.sendMessage({ type, ...payload })
    return res || { ok: false, error: 'no response from service worker' }
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) }
  }
}

function render(s) {
  if (!s || !s.ok) return
  $('extid').textContent = s.extId || '—'
  $('conn').textContent = s.connected ? 'CONNECTED' : (s.wsState === 0 ? 'connecting…' : 'disconnected')
  $('tokenstate').textContent = s.tokenPresent ? 'stored' : 'none (pair with code)'
  $('portstate').textContent = fmt(s.port)
  $('alarmstate').textContent = s.alarm
    ? s.alarm.name + ' · next ' + new Date(s.alarm.scheduledTime).toLocaleTimeString() + ' · period ' + fmt(s.alarm.periodInMinutes) + ' min · persistAcrossSessions=' + fmt(s.alarm.persistAcrossSessions)
    : 'no alarm'
  $('attachstate').textContent = fmt(s.lastAttach)
  $('detachstate').textContent = fmt(s.lastDetach)
  $('hellostate').textContent = fmt(s.lastHelloOk)
  $('leases').textContent = JSON.stringify(s.leases || [])
  if ($('fetchenabled')) $('fetchenabled').checked = s.fetchEnabled === true
  if ($('fetchstate')) $('fetchstate').textContent = 'enabled=' + (s.fetchEnabled === true) + ' · allowedHosts=' + JSON.stringify(s.allowedHosts || []) + ' · activeFetches=' + JSON.stringify(s.activeFetches || [])
  const logs = s.logs || []
  $('log').textContent = logs.length ? logs.map(e => e.t + '  ' + e.kind + '  ' + e.detail).join('\n') : '(empty)'
  if (s.port && !$('port').value) $('port').value = String(s.port)
}

async function refresh() {
  void syncReview()
  const s = await send('probe/getState')
  render(s)
  return s
}

let reviewSeq = 0
async function syncReview() {
  const seq = ++reviewSeq
  const s = await send('review/state')
  if (seq !== reviewSeq) return
  const box = $('reviewState')
  if (!s.ok || !Array.isArray(s.pendingApprovals)) {
    box.textContent = '审批同步失败，请重载扩展并重新打开控制页'
    renderWrites({pendingApprovals:[], writeApprovals:[]})
    return
  }
  const last = s.last
  if ($('capabilityState')) $('capabilityState').textContent = 'lifecycle=' + (s.lifecycle || '—') + ' · sessionId=' + (s.sessionId || '—') + ' · capabilities=' + JSON.stringify(s.capabilities || {}) + ' · restoreEnabled=' + (s.restoreEnabled === true) + ' · retryAllowed=false（写操作/恢复不自动重试）'
  box.textContent = [s.connected ? '已连接' : '未连接', document.visibilityState,
    '同步 ' + new Date().toLocaleTimeString(), 'lifecycle=' + (s.lifecycle || '—'), '待确认 ' + s.pendingApprovals.length,
    '隔离 ' + (Array.isArray(s.isolatedTabs) ? s.isolatedTabs.length : 0),
    '能力 type=' + (s.capabilities && s.capabilities.type === true) + ' click=' + (s.capabilities && s.capabilities.click === true) + ' navigate=' + (s.capabilities && s.capabilities.navigate === true) + ' select=' + (s.capabilities && s.capabilities.select === true),
    last ? '最近记录 ' + last.tool + ' / ' + last.tabId + ' / ' + last.code + ' / ' + last.time : ''].join(' · ')
  renderWrites(s)
  renderBgMode(s.bgMode)
}
function renderBgMode(bg) {
  const st = $('bgModeState'); if (!st) return
  if (!bg) { st.textContent = '—'; return }
  const cat = bg.catalog || {}
  const pub = cat.publicDomains || []
  const checks = $('bgDomainChecks')
  if (checks && checks.dataset.built !== JSON.stringify(pub)) {
    checks.innerHTML = ''
    for (const d of pub) {
      const lab = document.createElement('label')
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 'bgDomain'; cb.value = d; cb.checked = true
      const labelText = d === '*' ? '所有公开网站（*，不含登录/账户/支付页）' : d
      lab.appendChild(cb); lab.appendChild(document.createTextNode(' ' + labelText + ' ')); checks.appendChild(lab)
    }
    checks.dataset.built = JSON.stringify(pub)
  }
  for (const cb of document.querySelectorAll('.bgDomain')) cb.disabled = bg.enabled === true
  st.textContent = 'enabled=' + (bg.enabled === true) + ' · allowedDomains=' + JSON.stringify(bg.allowedDomains || []) + ' · allowedOps=' + JSON.stringify(bg.allowedOps || []) + ' · loginDomains=' + JSON.stringify(cat.loginDomains || []) + ' · activeTasks=' + ((bg.tasks || []).length) + ' · catalog=' + JSON.stringify(pub)
  const list = $('bgTasks'); if (list) list.textContent = (bg.tasks && bg.tasks.length) ? bg.tasks.map((t) => t.taskId + ' · tabs=' + JSON.stringify(t.tabs) + ' · expires=' + t.expiresAt).join('\n') : '(无后台任务)'
}
// P0-4: isolated-fixture capabilities are default-disabled and can only be enabled here, by two explicit control-page clicks; never persisted.
let fixtureCapsArmed = false
  if ($('enableFixtureCaps')) $('enableFixtureCaps').onclick = async () => {
  const btn = $('enableFixtureCaps')
  if (!fixtureCapsArmed) { fixtureCapsArmed = true; btn.textContent = '再次点击确认：仅为隔离 fixture 测试启用（不持久化）'; return }
  fixtureCapsArmed = false; btn.disabled = true
  const r = await send('write/testCapabilities', { confirm: true, capabilities: { click: true, navigate: true, select: true }, note: 'isolated-fixture-only' })
  render(r)
  const ar = r.actionResult || {}
  if ($('writemsg')) $('writemsg').textContent = ar.ok ? ('已为本次扩展会话启用 fixture 测试能力:', JSON.stringify(ar.capabilities)) : ('启用失败: ' + (ar.error || r.error || 'unknown'))
  btn.disabled = false; btn.textContent = '启用隔离 fixture 测试能力（click/navigate/select）'
    await syncReview()
  }
  // R56: restore candidate is default-OFF; isolated-fixture opt-in only, two-step confirm, never persisted, control page only.
  let fixtureRestoreArmed = false
  // R57: DSH background work mode — control-page-only, explicit user enable, in-memory only.
  let bgEnableArmed = false
  if ($('enableBgMode')) $('enableBgMode').onclick = async () => {
    const btn = $('enableBgMode')
    if (!bgEnableArmed) { bgEnableArmed = true; btn.textContent = '再次点击确认：仅为本次会话启用 DSH 后台工作模式（不持久化）'; return }
    bgEnableArmed = false; btn.disabled = true
    const domains = Array.from(document.querySelectorAll('.bgDomain')).filter((c) => c.checked).map((c) => c.value)
    const ops = ['search', 'navigate', 'read', 'snapshot', 'close']
    const r = await send('bgmode/enable', { confirm: true, domains, ops })
    render(r)
    const ar = r.actionResult || {}
    if ($('bgModeMsg')) $('bgModeMsg').textContent = ar.ok ? ('已启用 DSH 后台工作模式（仅本次会话）: ' + JSON.stringify(ar.bgMode && ar.bgMode.allowedDomains)) : ('启用失败: ' + (ar.error || r.error || 'unknown'))
    btn.disabled = false; btn.textContent = '启用 DSH 后台工作模式（仅本次会话）'
    await syncReview()
  }
  if ($('disableBgMode')) $('disableBgMode').onclick = async () => {
    const btn = $('disableBgMode'); btn.disabled = true
    const r = await send('bgmode/disable', { confirm: true })
    render(r)
    const ar = r.actionResult || {}
    if ($('bgModeMsg')) $('bgModeMsg').textContent = ar.ok ? ('已停止 DSH 后台工作模式并撤销全部后台任务: revokedTasks=' + ar.revokedTasks + ', closedTabs=' + ar.closedTabs) : ('停止失败: ' + (ar.error || r.error || 'unknown'))
    btn.disabled = false
    await syncReview()
  }
  if ($('enableFixtureRestore')) $('enableFixtureRestore').onclick = async () => {
    const btn = $('enableFixtureRestore')
    if (!fixtureRestoreArmed) { fixtureRestoreArmed = true; btn.textContent = '再次点击确认：仅为隔离 fixture 启用 edge_restore（不持久化）'; return }
    fixtureRestoreArmed = false; btn.disabled = true
    const r = await send('restore/setEnabled', { confirm: true, enabled: true })
    render(r)
    const ar = r.actionResult || {}
    if ($('writemsg')) $('writemsg').textContent = ar.ok ? '已为本次扩展会话启用隔离 fixture 恢复候选 edge_restore（不持久化）' : ('启用失败: ' + (ar.error || r.error || 'unknown'))
    btn.disabled = false; btn.textContent = '启用隔离 fixture 恢复候选 edge_restore（默认关闭，仅本次会话）'
    await syncReview()
  }
chrome.runtime.onMessage.addListener((m,sender) => {
  if (sender.id === chrome.runtime.id && m?.type === 'review/changed') void syncReview()
})
$('syncReview').onclick = syncReview
window.addEventListener('focus', () => { void syncReview() })
$('inlineReview').onclick = () => {
  const review = $('pendingWrites').closest('section')
  const sharing = $('targets').closest('section')
  document.body.prepend(review, sharing)
  window.scrollTo(0,0)
  void syncReview()
  void refreshTabs()
}
$('openReview').onclick = async () => {
  try {
    const url = chrome.runtime.getURL('sidepanel.html?review=1')
    const t = (await chrome.tabs.query({})).find(x => x.url === url)
    if (t) {
      await chrome.tabs.update(t.id, {active:true})
      await chrome.windows.update(t.windowId, {focused:true})
    } else await chrome.windows.create({url, type:'popup', width:560, height:760, focused:true})
  } catch (e) { $('openResult').textContent = String(e.message || e) }
}
if (location.search === '?review=1') {
  document.title = 'DSH 独立审批 · R44'
  const review = $('pendingWrites').closest('section')
  const sharing = $('targets').closest('section')
  const stop = $('stop').closest('section')
  for (const el of document.body.children) el.hidden = ![review,sharing,stop].includes(el)
  document.body.prepend(review)
  $('rotate').hidden = $('revoke').hidden = true
}
let generation = 0
async function refreshTabs() {
  const n = ++generation
  const response = await send('lease/candidates')
  if (n !== generation) return
  const root = $('targets')
  root.replaceChildren()
  if (!response.candidates?.length) root.textContent = '没有可用页面，请确认已连接且目标网站在允许列表中。'
  for (const t of response.candidates || []) {
    const row = document.createElement('p')
    const ephemeral = t.ephemeral === true || t.owner === 'bridge-fetch'
    row.textContent = ['窗口 ' + t.windowId, '标签 ' + t.id, t.active ? '窗口内活动' : '后台', new URL(t.url).hostname, t.title || '(无标题)', t.state,
      t.shared ? '已共享' : '未共享'].concat(ephemeral ? ['owner=' + (t.owner || 'bridge-fetch') + ' · 临时只读 ephemeral'] : []).join(' · ') + ' '
    const action = (label, type) => {
      const btn = document.createElement('button')
      btn.textContent = label
      btn.onclick = async () => {
        if (n !== generation || btn.disabled) return
        btn.disabled = true
        const r = await send(type, {tabId:t.id, expectedUrl:t.url})
        render(r)
        const ok = r.actionResult?.ok
        if (ok && type === 'lease/add') $('tabselect').value = String(t.id)
        if (ok && type !== 'lease/add' && $('tabselect').value === String(t.id)) $('tabselect').value = ''
        $('leasemsg').textContent = t.id + ' ' + (ok ?
          (type === 'lease/restore' ? '已请求激活。加载完成后请刷新并重新共享。' :
            type === 'lease/add' ? '已只读共享' : '已取消共享') :
          (r.actionResult?.error || r.error || '请刷新列表重试'))
        await refreshTabs()
      }
      row.append(btn)
    }
    if (!ephemeral) {
      if (['TAB_DISCARDED','TAB_FROZEN'].includes(t.state)) action('恢复并切换', 'lease/restore')
      if (t.state === 'READY' && !t.shared) action('只读共享', 'lease/add')
      if (t.shared) action('取消共享', 'lease/remove')
    }
    root.append(row)
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refreshTabs()
})
window.addEventListener('focus', () => { void refreshTabs() })

$('connect').addEventListener('click', async () => {
  const port = Number($('port').value)
  const code = $('paircode').value.trim()
  $('connectmsg').textContent = 'connecting…'
  const s = await send('probe/connect', { port, code })
  render(s)
  const ar = s.actionResult || {}
  $('connectmsg').textContent = ar.ok ? ('connected: hello_ok/pair_ok received' + (ar.reused ? ' (reused)' : '')) : ('connect failed: ' + (ar.error || s.error || 'unknown'))
  if (ar.ok) $('paircode').value = ''
})

$('disconnect').addEventListener('click', async () => {
  const s = await send('probe/disconnect')
  render(s)
  $('connectmsg').textContent = 'disconnected (probePort cleared; leases cleared; token kept)'
})

$('stop').addEventListener('click', async () => {
  const s = await send('probe/disconnect')
  render(s)
  $('connectmsg').textContent = 'stopped (disconnected, leases cleared)'
})

$('rotate').addEventListener('click', async () => {
  const s = await send('probe/rotate')
  render(s)
  const ar = s.actionResult || {}
  $('connectmsg').textContent = ar.ok ? 'rotate requested' : ('rotate: ' + (ar.error || 'unknown'))
})

$('revoke').addEventListener('click', async () => {
  const s = await send('probe/revoke')
  render(s)
  $('connectmsg').textContent = 'revoke requested — token cleared; call edge_status for a new pairing code'
})

$('refreshTabs').addEventListener('click', () => refreshTabs().catch(e => { $('leasemsg').textContent = String(e) }))

if ($('fetchenabled')) $('fetchenabled').addEventListener('change', async () => {
  const want = $('fetchenabled').checked
  $('fetchmsg').textContent = want ? '正在开启…' : '正在关闭并中止在途抓取…'
  const s = await send('probe/setFetchEnabled', { enabled: want })
  render(s)
  const ar = s.actionResult || {}
  if (ar.ok) $('fetchmsg').textContent = ar.enabled ? 'fetch 已开启（仅白名单站点；临时标签页以 bridge-fetch lease 显示在共享列表）' : 'fetch 已关闭；在途抓取已中止，临时标签页已关闭'
  else { $('fetchenabled').checked = s.fetchEnabled === true; $('fetchmsg').textContent = '开启失败: ' + (ar.error || s.error || 'unknown') + (ar.message ? ' — ' + ar.message : '') }
})

$('attach').addEventListener('click', async () => {
  const tabId = Number($('tabselect').value)
  if (!tabId) { $('debuggermsg').textContent = 'pick a tab first'; return }
  const s = await send('probe/attach', { tabId })
  render(s)
  const ar = s.actionResult || {}
  $('debuggermsg').textContent = ar.ok ? ('attached tab ' + ar.tabId + ' · document.title = ' + JSON.stringify(ar.title)) : ('attach failed: ' + (ar.error || 'unknown'))
})

$('detach').addEventListener('click', async () => {
  const tabId = Number($('tabselect').value)
  if (!tabId) return
  const s = await send('probe/detach', {tabId})
  render(s)
  const ar = s.actionResult || {}
  $('debuggermsg').textContent = ar.ok ? 'detached' : ('detach: ' + (ar.error || 'unknown'))
})

$('alarmtest').addEventListener('click', async () => {
  const s = await send('probe/testAlarm')
  render(s)
  $('alarmmsg').textContent = s.alarm ? ('alarm exists: ' + JSON.stringify(s.alarm)) : 'no alarm after ensure (check logs)'
})

$('refresh').addEventListener('click', () => refresh())
$('clearLog').addEventListener('click', async () => { const s = await send('probe/clearLog'); render(s) })

$('panelcheck').addEventListener('click', async () => {
  try {
    const b = await chrome.sidePanel.getPanelBehavior()
    $('panelbehaviormsg').textContent = JSON.stringify(b)
  } catch (e) {
    $('panelbehaviormsg').textContent = 'getPanelBehavior error: ' + String(e && e.message || e)
  }
})

// Poll only while this page is visible (t20). sendMessage wakes the MV3 SW; a hidden tab
// must not keep waking a stopped SW during alarm tests.
function refreshIfVisible() {
  if (document.visibilityState !== 'visible') return
  if (location.search === '?review=1') void syncReview()
  else refresh().catch(() => {})
}
setInterval(refreshIfVisible, 1000)
document.addEventListener('visibilitychange', refreshIfVisible)
refreshIfVisible()
refreshTabs().catch(() => {})
