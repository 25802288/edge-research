// DSH Edge Bridge — Phase 1 read-only MVP tool definitions (6 edge_* tools).
// All tools return plain text (JSON string where structured); they never expose tokens,
// pairing-code values, cookies or passwords.
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { hostFromUrl, isPublicHost, urlAllowedInScope } from './allowlist.js'

const OUTPUT = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

function numTabId(args) {
  const tabId = Number(args && args.tabId)
  if (!Number.isInteger(tabId)) throw new Error('tabId must be an integer (from edge_tabs)')
  return tabId
}

const WRITE_DEFAULT_APPROVAL_MS = 60000

function errorCode(e) {
  if (e && e.code) return e.code
  const m = /^([A-Z][A-Z0-9_]+):/.exec(String(e && e.message || ''))
  return m ? m[1] : 'ERROR'
}
export function safeAuditErrorCode(e) {
  const c = String(errorCode(e) || 'ERROR')
  return /^[A-Z][A-Z0-9_]{0,39}$/.test(c) ? c : 'ERROR'
}

function numberInRange(v, name, def, min, max) {
  if (v === undefined || v === null) return def
  const n = Number(v)
  if (!Number.isFinite(n) || n < min || n > max) throw new Error('INVALID_ARGS: ' + name + ' must be a number in [' + min + ', ' + max + ']')
  return Math.floor(n)
}
// Model/UI-safe URL: origin + pathname only (no userinfo, query, fragment).
function safeDisplayUrl(raw) {
  try {
    const u = new URL(String(raw || ''))
    if (!/^https?:$/.test(u.protocol)) return ''
    return u.origin + u.pathname
  } catch { return '' }
}

function targetArgs(args) {
  const ref = args && args.ref
  const selector = args && args.selector
  const hasRef = ref !== undefined && ref !== null && ref !== ''
  const hasSel = selector !== undefined && selector !== null && selector !== ''
  if (hasRef === hasSel) throw new Error('INVALID_ARGS: provide exactly one of ref or selector')
  if (hasRef) {
    if (typeof ref !== 'string' || !/^e\d+$/.test(ref)) throw new Error('INVALID_REF: ref must be an element ref from edge_snapshot, e.g. e0')
    return { ref }
  }
  if (typeof selector !== 'string' || selector.length === 0 || selector.length > 1000) throw new Error('INVALID_ARGS: selector must be a non-empty string of at most 1000 chars')
  return { selector }
}

const WRITE_STATUS = Object.freeze({ NOT_EXECUTED: 'NOT_EXECUTED', SUCCEEDED: 'SUCCEEDED', UNKNOWN: 'EXECUTION_UNKNOWN' })
function outcomeOf(executionStatus, transportStatus) {
  if (executionStatus === WRITE_STATUS.SUCCEEDED) return transportStatus === 'HOST_TIMEOUT' ? 'EXECUTION_SUCCEEDED_AFTER_HOST_TIMEOUT' : 'EXECUTION_SUCCEEDED'
  if (executionStatus === WRITE_STATUS.UNKNOWN) return 'EXECUTION_UNKNOWN'
  return 'NOT_EXECUTED'
}
function auditWrite(server, entry) {
  const reason = entry.reason || entry.reasonCode || entry.denied || null
  const executionStatus = entry.executionStatus || (entry.allowed === true ? WRITE_STATUS.SUCCEEDED : WRITE_STATUS.NOT_EXECUTED)
  const transportStatus = entry.transportStatus || 'OK'
  server.audit({
    time: new Date().toISOString(),
    opId: entry.opId || '',
    requestId: entry.requestId || '',
    approvalId: entry.approvalId || '',
    tool: entry.tool,
    tabId: Number.isInteger(entry.tabId) ? entry.tabId : null,
    host: entry.host || '',
    action: entry.action,
    stage: entry.stage || '',
    allowed: entry.allowed === true,
    denied: reason,
    reason,
    reasonCode: reason,
    executionStatus,
    transportStatus,
    outcome: entry.outcome || outcomeOf(executionStatus, transportStatus),
    retryAllowed: false,
    hostSessionId: entry.hostSessionId || '',
    extSessionId: entry.extSessionId || '',
    cdpMethod: entry.cdpMethod || '',
    evidence: entry.evidence && typeof entry.evidence === 'object' ? entry.evidence : null,
  })
}
function writeError(code, message, info) {
  const reasonCode = info.reasonCode || info.reason || code
  const transportStatus = info.transportStatus || 'OK'
  const outcome = info.outcome || outcomeOf(info.executionStatus, transportStatus)
  const suffix = ' [opId=' + (info.opId || '') + ', approvalId=' + (info.approvalId || '') + ', transportStatus=' + transportStatus + ', executionStatus=' + info.executionStatus + ', reasonCode=' + reasonCode + ', outcome=' + outcome + ', retryAllowed=false, stage=' + info.stage + ']'
  const base = String(message || code)
  const msg = (base.startsWith(code + ':') || base.includes('executionStatus=')) ? base : code + ': ' + base
  const e = new Error(msg.includes('executionStatus=') ? msg : msg + suffix)
  e.code = code
  e.executionStatus = info.executionStatus
  e.reason = reasonCode
  e.reasonCode = reasonCode
  e.transportStatus = transportStatus
  e.outcome = outcome
  e.retryAllowed = false
  e.stage = info.stage
  e.opId = info.opId || ''
  e.approvalId = info.approvalId || ''
  e.hostSessionId = info.hostSessionId || ''
  e.extSessionId = info.extSessionId || ''
  if (info.receipt) e.receipt = info.receipt
  if (info.evidence) e.evidence = info.evidence
  return e
}
// Ask the extension for a terminal/cancel receipt bound to opId + host session. Lost or mismatched receipt => null (unknown).
async function queryReceipt(server, opId, defaultReason, hostSessionId) {
  try {
    const r = await server.request('page.writeAbort', { opId, reason: defaultReason, code: defaultReason, sessionId: hostSessionId }, { timeoutMs: 3000 })
    const data = r && typeof r === 'object' && r.result && typeof r.result === 'object' ? r.result : r
    if (data && typeof data.receipt === 'string') return data
  } catch (_) {}
  return null
}

export function buildToolSpecs(server, cfg, ready) {
  const allowedHosts = Array.isArray(cfg.allowedHosts) ? cfg.allowedHosts : []
  const maxChars = Number.isInteger(cfg.maxSnapshotChars) ? cfg.maxSnapshotChars : 20000
  const approvalTimeoutMs = Number.isInteger(cfg.approvalTimeoutMs) ? Math.max(100, Math.min(cfg.approvalTimeoutMs, WRITE_DEFAULT_APPROVAL_MS)) : WRITE_DEFAULT_APPROVAL_MS
  const hostSessionId = typeof cfg.hostSessionId === 'string' && cfg.hostSessionId ? cfg.hostSessionId : 'hs-' + crypto.randomUUID()
  // P0-4: default-deny capabilities. type is the only write capability enabled by default (ordinary search/text fields only).
  const capabilities = { type: true, click: false, navigate: false, select: false, ...(cfg.writeCapabilities && typeof cfg.writeCapabilities === 'object' ? cfg.writeCapabilities : {}) }
  // R56: restore candidate is registered only for an isolated fixture config (default OFF). Core reads are always available.
  const enableRestore = cfg.enableRestore === true
  const readLoadWaitMs = Number.isInteger(cfg.readLoadWaitMs) ? Math.max(100, Math.min(cfg.readLoadWaitMs, 5000)) : 3000
  const restoreExecTimeoutMs = Number.isInteger(cfg.restoreExecTimeoutMs) ? Math.max(1000, Math.min(cfg.restoreExecTimeoutMs, 30000)) : 15000
  // Normalize read-path failures so the model always sees a stable error code (no silent fallback, no masquerading).
  function classifyReadError(e, toolName) {
    let code = errorCode(e)
    let msg = String((e && e.message) || e || code)
    if (e && e.code === 'TIMEOUT') {
      code = 'HOST_TIMEOUT'
      msg = 'the extension did not answer ' + toolName + ' in time; no content was returned and nothing was changed on the page. Report the timeout to the user and stop; do not silently fall back to screenshots or desktop/CUA input.'
    }
    if (e && e.code === 'NOT_CONNECTED') {
      msg = msg + ' Report that the Edge bridge is disconnected and stop; do not silently fall back to screenshots or desktop/CUA input.'
    }
    const err = new Error(msg.startsWith(code + ':') ? msg : code + ': ' + msg)
    err.code = code
    err.retryAllowed = false
    if (e && typeof e === 'object') for (const k of ['executionStatus', 'reasonCode', 'stage', 'transportStatus', 'outcome']) if (e[k] !== undefined) err[k] = e[k]
    return err
  }
  // Host-side quarantine after EXECUTION_UNKNOWN: writes stay blocked until the extension reports the blocking op was human-released.
  const hostQuarantine = new Set()
  async function quarantineBlocks() {
    if (!hostQuarantine.size) return []
    const blocking = []
    for (const qop of Array.from(hostQuarantine)) {
      let st = null
      let notConnected = false
      try { const r = await server.request('page.isolationState', { opId: qop }, { timeoutMs: 2000 }); st = r && typeof r === 'object' && r.result && typeof r.result === 'object' ? r.result : r } catch (e) { st = null; if (errorCode(e) === 'NOT_CONNECTED') notConnected = true }
      if (st && st.released === true && st.isolated !== true) { hostQuarantine.delete(qop); continue }
      // R48c fix: Stop/connection-loss while pending left a conservative host UNKNOWN that the extension later proves terminal
      // NOT_EXECUTED (never dispatched, committed=false) or terminal SUCCEEDED. Clear the over-conservative quarantine on that
      // authoritative evidence; in-flight/UNKNOWN/non-terminal records stay blocked. The original UNKNOWN audit entry is never rewritten.
      const terminalNotDispatched = !!(st && st.isolated !== true && st.terminal === true && st.executionStatus === 'NOT_EXECUTED' && st.committed !== true)
      const terminalSucceeded = !!(st && st.isolated !== true && st.terminal === true && st.executionStatus === 'SUCCEEDED')
      if (terminalNotDispatched || terminalSucceeded) {
        hostQuarantine.delete(qop)
        server.audit({ action: 'host_quarantine_cleared', opId: qop, executionStatus: st.executionStatus, committed: st.committed === true, isolated: st.isolated === true, source: 'extension_terminal_state' })
        continue
      }
      // When the bridge is not connected the write is rejected NOT_CONNECTED before anything is sent; no need to report quarantine here.
      if (notConnected) continue
      blocking.push(qop)
    }
    return blocking
  }

  async function writeToolExecute({ name, action, cdpMethod, method, args, validate, mapResult, execBudgetMs }) {
    await ready
    let tabId = null
    let host = ''
    let opId = null
    let approvalId = ''
    let extSessionId = ''
    const rec = { executionStatus: WRITE_STATUS.NOT_EXECUTED, reason: null, stage: 'VALIDATE', transportStatus: 'NOT_SENT', hostSessionId }
    try {
      if (capabilities[action] !== true) {
        rec.reason = 'CAPABILITY_DISABLED'; rec.stage = 'VALIDATE'; rec.transportStatus = 'NOT_SENT'
        throw writeError('CAPABILITY_DISABLED', action + ' is disabled by default; enable it only for an isolated fixture test (control page) and pass the matching host capability', { opId: '', approvalId: '', executionStatus: WRITE_STATUS.NOT_EXECUTED, reasonCode: 'CAPABILITY_DISABLED', transportStatus: 'NOT_SENT', stage: 'VALIDATE', hostSessionId })
      }
      tabId = numTabId(args)
      const blocking = await quarantineBlocks()
      if (blocking.length) {
        rec.reason = 'HOST_QUARANTINED'; rec.executionStatus = WRITE_STATUS.UNKNOWN; rec.stage = 'VALIDATE'; rec.transportStatus = 'NOT_SENT'
        throw writeError('HOST_QUARANTINED', 'host write path is quarantined after EXECUTION_UNKNOWN op(s): ' + blocking.join(',') + '; a human must verify the page and release isolation in the control page', { opId: blocking[0], approvalId: '', executionStatus: WRITE_STATUS.UNKNOWN, reasonCode: 'HOST_QUARANTINED', transportStatus: 'NOT_SENT', stage: 'VALIDATE', hostSessionId, evidence: { source: 'host_quarantine', blockingOpIds: blocking } })
      }
      const tab = await leaseFor(tabId)
      host = hostFromUrl(tab.url)
      const requestedUrl = tab.url
      const extra = validate ? validate(args, tab) : {}
      const budget = typeof execBudgetMs === 'function' ? execBudgetMs(extra) : (Number.isFinite(execBudgetMs) ? execBudgetMs : 15000)
      // F2: host timeout covers approval wait + worst-case execution + setup margin.
      const requestTimeoutMs = approvalTimeoutMs + budget + 5000
      opId = 'wop-' + crypto.randomUUID()
      const requestId = 'req-' + crypto.randomUUID()
      rec.requestId = requestId
      let r
      try {
        r = await server.request(method, { tabId, approvalTimeoutMs, opId, requestId, sessionId: hostSessionId, ...extra }, { timeoutMs: requestTimeoutMs })
      } catch (e) {
        const code = errorCode(e)
        if (e && e.executionStatus) {
          // Extension returned a structured status before rejecting (transport itself completed).
          rec.executionStatus = e.executionStatus
          rec.reason = e.reasonCode || e.reason || code
          rec.stage = e.stage || 'DISPATCHED'
          rec.transportStatus = e.transportStatus || 'OK'
          approvalId = e.approvalId || ''
          extSessionId = e.extSessionId || ''
          // Pre-dispatch refusals (isolation/lifecycle/duplicate/capability) never reached the page: do not quarantine this new opId for them.
          if (rec.executionStatus === WRITE_STATUS.UNKNOWN && !['TAB_ISOLATED', 'BRIDGE_LOCKED_ISOLATION', 'LIFECYCLE_RECOVERING', 'CAPABILITY_DISABLED', 'DUPLICATE_OPERATION'].includes(rec.reason)) hostQuarantine.add(opId)
          throw writeError(rec.reason, e.message, { opId, approvalId, executionStatus: rec.executionStatus, reasonCode: rec.reason, transportStatus: rec.transportStatus, stage: rec.stage, hostSessionId, extSessionId, evidence: { source: 'extension_error', extSessionId } })
        }
        if (e && e.unknownOutcome) {
          // Request was on the wire and the host has no trustworthy status. Ask for a receipt bound to opId + host session.
          const mappedReason = (e.hostTimeout || code === 'TIMEOUT') ? 'HOST_TIMEOUT' : (code === 'ABORTED' ? 'USER_CANCELLED' : code)
          const transportStatus = mappedReason === 'USER_CANCELLED' ? 'USER_CANCELLED' : mappedReason
          rec.stage = 'DISPATCHED'; rec.transportStatus = transportStatus
          const receipt = await queryReceipt(server, opId, mappedReason, hostSessionId)
          const boundOk = !!(receipt && receipt.opId === opId && (!receipt.hostSessionId || receipt.hostSessionId === hostSessionId) && receipt.receipt !== 'SESSION_MISMATCH')
          if (boundOk) {
            approvalId = receipt.approvalId || ''
            extSessionId = receipt.extSessionId || ''
            if (receipt.terminal === true && receipt.executionStatus === WRITE_STATUS.SUCCEEDED) {
              // Late terminal confirmation bound to this op/session. NEVER throw a retryable HOST_TIMEOUT for an action that succeeded.
              rec.executionStatus = WRITE_STATUS.SUCCEEDED; rec.reason = null; rec.stage = 'SUCCEEDED'; rec.transportStatus = transportStatus
              const evidence = { source: 'extension_receipt', receipt: 'TERMINAL_SUCCEEDED', extSessionId }
              auditWrite(server, { tool: name, tabId, host, action, allowed: true, reason: null, executionStatus: WRITE_STATUS.SUCCEEDED, transportStatus, outcome: 'EXECUTION_SUCCEEDED_AFTER_HOST_TIMEOUT', stage: 'SUCCEEDED', opId, requestId, approvalId, hostSessionId, extSessionId, cdpMethod, evidence })
              return JSON.stringify({ ok: true, tool: name, tabId, target: extra.ref || extra.selector || null, url: safeDisplayUrl(receipt.urlDisplay || receipt.url || ''), outcome: 'EXECUTION_SUCCEEDED_AFTER_HOST_TIMEOUT', transportStatus, executionStatus: WRITE_STATUS.SUCCEEDED, reasonCode: null, retryAllowed: false, stage: 'SUCCEEDED', opId, approvalId, hostSessionId, extSessionId, evidence, note: 'the original response was lost after a host timeout; the extension returned a terminal receipt bound to this opId/session confirming the action succeeded; do not retry' }, null, 2)
            }
            if (receipt.terminal === true && receipt.executionStatus === WRITE_STATUS.NOT_EXECUTED) {
              // Proven not dispatched and it cannot run late: keep the real reason.
              rec.executionStatus = WRITE_STATUS.NOT_EXECUTED; rec.reason = receipt.reasonCode || receipt.reason || mappedReason; rec.stage = receipt.stage || 'PENDING'
              throw writeError(rec.reason, 'extension confirmed the command was NOT dispatched', { opId, approvalId, executionStatus: WRITE_STATUS.NOT_EXECUTED, reasonCode: rec.reason, transportStatus, stage: rec.stage, hostSessionId, extSessionId, receipt: receipt.receipt, evidence: { source: 'extension_receipt', receipt: 'TERMINAL_NOT_EXECUTED', extSessionId } })
            }
          }
          // Dispatch outcome unknown, conflicting or receipt missing/lost: EXECUTION_UNKNOWN + retryAllowed=false; quarantine host and rely on extension isolation.
          rec.executionStatus = WRITE_STATUS.UNKNOWN
          rec.reason = boundOk ? (receipt.reasonCode || receipt.reason || mappedReason) : mappedReason
          rec.stage = (boundOk && receipt.stage) ? receipt.stage : 'DISPATCHED'
          hostQuarantine.add(opId)
          const evidence = { source: boundOk ? 'extension_receipt' : 'no_receipt', receipt: boundOk ? (receipt.receipt || 'UNKNOWN') : 'NO_RECEIPT', extSessionId }
          throw writeError(rec.reason, 'outcome is EXECUTION_UNKNOWN; no automatic retry or release is allowed until a human verifies the page and releases isolation', { opId, approvalId, executionStatus: WRITE_STATUS.UNKNOWN, reasonCode: rec.reason, transportStatus, stage: rec.stage, hostSessionId, extSessionId, receipt: boundOk ? (receipt.receipt || 'UNKNOWN') : 'NO_RECEIPT', evidence })
        }
        // Rejected on the host before anything was sent (validation, lease lookup, bridge not connected).
        rec.executionStatus = WRITE_STATUS.NOT_EXECUTED
        rec.reason = code === 'TIMEOUT' ? 'HOST_TIMEOUT' : code
        rec.stage = 'VALIDATE'; rec.transportStatus = 'NOT_SENT'
        throw writeError(rec.reason, e && e.message, { opId: opId || '', approvalId: '', executionStatus: WRITE_STATUS.NOT_EXECUTED, reasonCode: rec.reason, transportStatus: 'NOT_SENT', stage: 'VALIDATE', hostSessionId })
      }
      const data = r && typeof r === 'object' && r.result && typeof r.result === 'object' ? r.result : r
      rec.stage = data && data.stage ? data.stage : 'DISPATCHED'
      rec.transportStatus = 'OK'
      if (!data || data.ok !== true) {
        rec.executionStatus = WRITE_STATUS.UNKNOWN; rec.reason = 'INVALID_EXTENSION_RESULT'; hostQuarantine.add(opId)
        throw writeError('INVALID_EXTENSION_RESULT', 'extension returned no reliable result after dispatch', { opId, approvalId, executionStatus: rec.executionStatus, reasonCode: rec.reason, transportStatus: 'OK', stage: rec.stage, hostSessionId, evidence: { source: 'invalid_extension_result' } })
      }
      if (data.opId !== opId) {
        rec.executionStatus = WRITE_STATUS.UNKNOWN; rec.reason = 'OPID_MISMATCH'; hostQuarantine.add(opId)
        throw writeError('OPID_MISMATCH', 'extension result is not bound to this opId', { opId, approvalId, executionStatus: rec.executionStatus, reasonCode: rec.reason, transportStatus: 'OK', stage: rec.stage, hostSessionId, evidence: { source: 'opid_mismatch' } })
      }
      approvalId = data.approvalId || ''
      extSessionId = data.extSessionId || ''
      // Host post-checks are defence in depth; the extension already bound the actual action to an approved descriptor.
      if (name !== 'edge_navigate') {
        if (data.url !== requestedUrl) {
          rec.executionStatus = WRITE_STATUS.UNKNOWN; rec.reason = 'LEASE_CHANGED'; rec.stage = 'POSTCHECK'; hostQuarantine.add(opId)
          throw writeError('LEASE_CHANGED', 'page url changed during write (post-check)', { opId, approvalId, executionStatus: rec.executionStatus, reasonCode: rec.reason, transportStatus: 'OK', stage: rec.stage, hostSessionId, extSessionId, evidence: { source: 'host_postcheck', extSessionId } })
        }
      } else if (!urlAllowedInScope(data.url, allowedHosts)) {
        rec.executionStatus = WRITE_STATUS.UNKNOWN; rec.reason = 'FINAL_URL_NOT_ALLOWED'; rec.stage = 'POSTCHECK'; hostQuarantine.add(opId)
        throw writeError('FINAL_URL_NOT_ALLOWED', 'final url host is not in allowedHosts (post-check)', { opId, approvalId, executionStatus: rec.executionStatus, reasonCode: rec.reason, transportStatus: 'OK', stage: rec.stage, hostSessionId, extSessionId, evidence: { source: 'host_postcheck', extSessionId } })
      }
      rec.executionStatus = data.executionStatus === WRITE_STATUS.SUCCEEDED ? WRITE_STATUS.SUCCEEDED : WRITE_STATUS.UNKNOWN
      rec.reason = rec.executionStatus === WRITE_STATUS.SUCCEEDED ? null : 'UNCONFIRMED_STATUS'
      if (rec.executionStatus !== WRITE_STATUS.SUCCEEDED) { hostQuarantine.add(opId); throw writeError(rec.reason, 'extension did not confirm success', { opId, approvalId, executionStatus: rec.executionStatus, reasonCode: rec.reason, transportStatus: 'OK', stage: rec.stage, hostSessionId, extSessionId, evidence: { source: 'extension_result', extSessionId } }) }
      rec.stage = 'SUCCEEDED'; rec.transportStatus = 'OK'
      const evidence = { source: 'extension_result', extSessionId }
      auditWrite(server, { tool: name, tabId, host, action, allowed: true, reason: null, executionStatus: WRITE_STATUS.SUCCEEDED, transportStatus: 'OK', outcome: 'EXECUTION_SUCCEEDED', stage: 'SUCCEEDED', opId, requestId, approvalId, hostSessionId, extSessionId, cdpMethod, evidence })
      const mapped = mapResult ? mapResult(data, tab, extra) : data
      return JSON.stringify({ ...mapped, outcome: 'EXECUTION_SUCCEEDED', transportStatus: 'OK', executionStatus: WRITE_STATUS.SUCCEEDED, reasonCode: null, retryAllowed: false, stage: 'SUCCEEDED', opId, approvalId, hostSessionId, extSessionId, evidence }, null, 2)
    } catch (e) {
      const code = rec.reason || errorCode(e)
      const executionStatus = (e && e.executionStatus) || rec.executionStatus
      const transportStatus = (e && e.transportStatus) || rec.transportStatus || 'NOT_SENT'
      const outcome = (e && e.outcome) || outcomeOf(executionStatus, transportStatus)
      const reasonCode = (e && e.reasonCode) || code
      auditWrite(server, { tool: name, tabId, host, action, allowed: false, reason: reasonCode, denied: reasonCode, reasonCode, executionStatus, transportStatus, outcome, stage: rec.stage, opId: opId || '', requestId: rec.requestId || '', approvalId, hostSessionId, extSessionId, cdpMethod, evidence: e && e.evidence ? e.evidence : null })
      if (e && typeof e === 'object') {
        if (!e.code) e.code = code
        if (!e.executionStatus) e.executionStatus = executionStatus
        if (!e.reason) e.reason = reasonCode
        if (!e.reasonCode) e.reasonCode = reasonCode
        if (!e.stage) e.stage = rec.stage
        if (!e.transportStatus) e.transportStatus = transportStatus
        if (!e.outcome) e.outcome = outcome
        if (!e.opId) e.opId = opId || ''
        if (!e.approvalId) e.approvalId = approvalId
        if (!e.hostSessionId) e.hostSessionId = hostSessionId
        if (!e.extSessionId) e.extSessionId = extSessionId
        e.retryAllowed = false
      }
      throw e
    }
  }

  async function leaseFor(tabId) {
    const r = await server.request('tabs.list', {})
    const tabs = Array.isArray(r && r.tabs) ? r.tabs : Array.isArray(r) ? r : []
    const tab = tabs.find((t) => Number(t.tabId) === tabId)
    if (!tab) {
      // R56: use the extension's real drop classification (closed / reshare required / discarded), not a blanket TAB_NOT_SHARED.
      const dropped = Array.isArray(r && r.dropped) ? r.dropped : []
      const d = dropped.filter((x) => x && Number(x.tabId) === tabId).slice(-1)[0]
      if (d && typeof d.code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(d.code) && d.code !== 'TAB_NOT_SHARED') {
        const text = d.code === 'TAB_CLOSED' ? 'tab ' + tabId + ' is closed; it is no longer available (not a sharing problem).'
          : d.code === 'RESHARE_REQUIRED' ? 'tab ' + tabId + ' lost its read lease (cross-origin navigation or manual restore). Open the control page, verify the tab and share it read-only again; retry at most once after re-sharing.'
          : d.code === 'TAB_DISCARDED' ? 'tab ' + tabId + ' was discarded by Edge. Restore it from the control page (the browser may reload it), then share it read-only again; retry at most once.'
          : d.code === 'DEBUGGER_DETACHED' ? 'tab ' + tabId + ' lost its read lease because the debugger was detached; share it read-only again.'
          : 'tab ' + tabId + ' is not available for reading (' + d.code + ').'
        const err = new Error(d.code + ': ' + text)
        err.code = d.code
        err.retryAllowed = false
        throw err
      }
      throw new Error('TAB_NOT_SHARED: tab ' + tabId + ' is not shared by the user. Share it from the DSH Edge Bridge control page.')
    }
    if (!urlAllowedInScope(tab.url, allowedHosts)) throw new Error('HOST_NOT_ALLOWED: url of tab ' + tabId + ' is not allowed by allowedHosts')
    return tab
  }

  // ===================== R57: DSH background work mode (host side) =====================
  const bgEnabled = cfg.enableBackgroundMode === true
  const bgNormDomains = (v, allowWildcard = false) => {
    if (!Array.isArray(v)) return []
    const out = []
    for (const raw of v) {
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
  const bgPublicDomains = bgNormDomains(cfg.backgroundPublicDomains, true)
  const bgLoginDomains = bgNormDomains(cfg.backgroundLoginDomains)
  const BG_ALL_OPS = ['search', 'navigate', 'read', 'snapshot', 'close']
  const bgAllowedOps = Array.isArray(cfg.backgroundAllowedOps) ? Array.from(new Set(cfg.backgroundAllowedOps.filter((o) => BG_ALL_OPS.includes(o)))) : [...BG_ALL_OPS]
  const bgTaskTtlMs = Number.isInteger(cfg.backgroundTaskTtlMs) ? Math.max(1000, Math.min(cfg.backgroundTaskTtlMs, 1800000)) : 600000
  const BG_MAX_TASKS = 2
  const BG_MAX_TABS_PER_TASK = 3
  const bgTasks = new Map()
  function bgHostAllowed(host, domains) {
    const h = String(host || '').trim().toLowerCase().replace(/\.$/, '')
    if (!h) return false
    return domains.some((d) => d === '*' ? isPublicHost(h) : (h === d || h.endsWith('.' + d)))
  }
  const BG_SENSITIVE_PATH_RE = /(?:^|\/)(?:login|log-in|signin|sign-in|signout|sign-out|logout|log-out|register|signup|sign-up|account|accounts|account-settings|user|users|profile|profiles|settings|preferences|password|passwd|reset-password|forgot-password|security|privacy|wallet|billing|payment|payments|checkout|cart|orders|messages|inbox|notifications|oauth|oauth2|authorize|auth|sso|passport|member|members|personal|admin|console|dashboard|my)(?:\/|$|\.)/i
  const BG_SENSITIVE_QUERY_KEYS = new Set(['password','passwd','pwd','token','access_token','id_token','refresh_token','auth','authorization','ticket','sso','oauth','session','sessionid','jsessionid','phpsessid','signature','sig','secret','client_secret','code'])
  function bgUrlAllowed(raw, domains) {
    try {
      const u = new URL(String(raw || ''))
      if (!/^https?:$/.test(u.protocol)) return false
      if (u.username || u.password) return false
      if (u.port && u.port !== '80' && u.port !== '443') return false
      const h = u.hostname.toLowerCase().replace(/\.$/, '')
      if (!h || h === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return false
      return bgHostAllowed(h, domains)
    } catch { return false }
  }
  function bgSensitiveTarget(raw) {
    try {
      const u = new URL(String(raw || ''))
      if (BG_SENSITIVE_PATH_RE.test(u.pathname)) return 'path'
      for (const k of u.searchParams.keys()) { if (BG_SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) return 'query:' + k }
      return ''
    } catch { return 'invalid' }
  }
  function bgTargetAllowed(raw, domains) { return bgUrlAllowed(raw, domains) && !bgSensitiveTarget(raw) }
  function bgTargetFailure(raw, domains) {
    if (!bgUrlAllowed(raw, domains)) return bgFail('BG_NAV_TARGET_DENIED', 'url is outside the task allowlist')
    const s = bgSensitiveTarget(raw)
    if (s) return bgFail('BG_SENSITIVE_TARGET_DENIED', 'target looks like a login/account/private page (' + s + '); background public mode refuses it')
    return null
  }
  function bgFail(code, msg) { const e = new Error(code + ': ' + msg); e.code = code; e.retryAllowed = false; return e }
  async function bgTaskFor(taskId) {
    const id = String(taskId || '')
    const task = bgTasks.get(id)
    if (!task) throw bgFail('BG_TASK_UNKNOWN', 'no active background task grant for this taskId; start a task with edge_bg_start_task')
    if (task.status !== 'active') throw bgFail('BG_TASK_REVOKED', 'task grant was revoked')
    if (Date.now() > task.expiresAt) {
      try { await server.request('bg.task.stop', { taskId: id, hostSessionId }, { timeoutMs: 5000 }) } catch {}
      bgTasks.delete(id)
      throw bgFail('BG_TASK_EXPIRED', 'task grant expired; its leases were revoked')
    }
    return task
  }
  async function bgReq(method, task, params, opts = {}) {
    let r
    try { r = await server.request(method, { taskId: task.taskId, hostSessionId, ...params }, { timeoutMs: opts.timeoutMs || 45000 }) }
    catch (e) {
      const code = errorCode(e)
      const msg = String(e && e.message || code)
      if (['BG_TASK_REVOKED', 'BG_TASK_EXPIRED', 'BG_MODE_DISABLED', 'BG_TASK_UNKNOWN'].includes(code)) bgTasks.delete(task.taskId)
      throw bgFail(code === 'TIMEOUT' ? 'HOST_TIMEOUT' : code, msg)
    }
    const data = r && typeof r === 'object' && r.result && typeof r.result === 'object' ? r.result : r
    if (!data || typeof data !== 'object') throw bgFail('BG_BAD_RESULT', 'extension returned no background result')
    return data
  }
  async function bgToolAudit(tool, taskId, tabId, host, ok, errorCode) {
    server.audit({ action: tool, taskId: taskId || null, tabId: Number.isInteger(tabId) ? tabId : null, host: host || '', ok, errorCode: errorCode || null, time: new Date().toISOString() })
  }
  function bgClip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '\n…[truncated]' : s }
  function buildBgTools() {
    const spec = (name, description, properties, required, fn) => ({
      name, description,
      parameters: { type: 'object', additionalProperties: false, properties, ...(required && required.length ? { required } : {}) },
      output: OUTPUT,
      async execute(args) { await ready; try { return await fn(args || {}) } catch (e) { const err = e && e.code ? e : bgFail(errorCode(e), String(e && e.message || e)); throw err } },
    })
    return [
      spec('edge_bg_start_task', 'R57 background work mode: start an authorized background task grant bound to this host session. Requires the user to have enabled DSH background work mode in the extension control page; scope is derived from user/host configuration (public domains only) and cannot be expanded by model arguments. Returns taskId, scope, expiresAt. Use this taskId for all edge_bg_* tools; stop with edge_bg_stop_task.', { purpose: { type: 'string', description: 'short human-readable task purpose (not an authorization claim)' } }, [], async (args) => {
        const taskId = 'bg-' + randomUUID()
        try {
          if (!bgEnabled) throw bgFail('BG_MODE_UNAVAILABLE', 'background work mode is not enabled in host config')
          if (!bgPublicDomains.length) throw bgFail('BG_SCOPE_EMPTY', 'no public background domains configured')
          let mode
          try { mode = await server.request('bg.mode.state', {}, { timeoutMs: 8000 }) } catch (e) { throw bgFail(errorCode(e) === 'TIMEOUT' ? 'HOST_TIMEOUT' : errorCode(e), String(e && e.message || e)) }
          if (!mode || mode.enabled !== true) { bgTasks.clear(); throw bgFail('BG_MODE_DISABLED', 'DSH background work mode is disabled; enable it explicitly in the extension control page first') }
          if (Array.isArray(mode.tasks)) { const live = new Set(mode.tasks.map((t) => t.taskId)); for (const id of Array.from(bgTasks.keys())) { if (!live.has(id)) bgTasks.delete(id) } }
          if (bgTasks.size >= BG_MAX_TASKS) throw bgFail('BG_TASK_LIMIT', 'maximum concurrent background tasks reached (' + BG_MAX_TASKS + ')')
          const modeDomains = bgNormDomains(mode.allowedDomains, true)
          const modeOps = Array.isArray(mode.allowedOps) ? mode.allowedOps : []
          const hostWild = bgPublicDomains.includes('*')
          const modeWild = modeDomains.includes('*')
          if (modeWild && bgLoginDomains.length) throw bgFail('BG_LOGIN_SCOPE_DENIED', 'login-site domains are a separate scope; public "*" cannot be combined with login domains')
          let domains = []
          if (hostWild && modeWild) domains = ['*']
          else if (hostWild) domains = modeDomains.filter((d) => d !== '*' && isPublicHost(d))
          else if (modeWild) domains = bgPublicDomains.filter((d) => d !== '*' && isPublicHost(d))
          else domains = bgPublicDomains.filter((d) => modeDomains.includes(d))
          if (modeWild) domains = domains.filter((d) => d === '*' || !bgLoginDomains.some((l) => d === l || d.endsWith('.' + l)))
          const ops = bgAllowedOps.filter((o) => modeOps.includes(o))
          if (!domains.length) throw bgFail('BG_SCOPE_EMPTY', 'no overlap between host public domains and the user-enabled background scope')
          if (!ops.length) throw bgFail('BG_SCOPE_EMPTY', 'no overlap between host allowed ops and the user-enabled background scope')
          const r = await bgReq('bg.task.start', { taskId }, { domains, ops, ttlMs: bgTaskTtlMs })
          if (r.taskId !== taskId || !r.scope || !Array.isArray(r.scope.allowedDomains) || !Array.isArray(r.scope.allowedOps)) throw bgFail('BG_BAD_RESULT', 'extension returned an unexpected task grant')
          const expiresAt = Date.parse(r.expiresAt)
          if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw bgFail('BG_BAD_RESULT', 'extension returned an invalid task expiry')
          const task = { taskId, hostSessionId, status: 'active', scope: { allowedDomains: [...r.scope.allowedDomains], allowedOps: [...r.scope.allowedOps] }, expiresAt, tabIds: new Set(), createdAt: Date.now() }
          bgTasks.set(taskId, task)
          await bgToolAudit('edge_bg_start_task', taskId, null, '', true, null)
          return JSON.stringify({ ok: true, taskId, scope: task.scope, expiresAt: r.expiresAt, groupTitle: r.groupTitle || 'DSH 工作区', note: 'Background task grant active. Only tabs created and owned by this task are manageable; no per-page sharing is needed. Every navigation is validated against the task scope; stop with edge_bg_stop_task.' }, null, 2)
        } catch (e) { await bgToolAudit('edge_bg_start_task', taskId, null, '', false, safeAuditErrorCode(e)); throw e }
      }),
      spec('edge_bg_create_tab', 'R57 background work mode: create a new INACTIVE task tab (chrome.tabs.create active:false) inside the "DSH 工作区" tab group, owned by this task. The tab starts at about:blank; navigate with edge_bg_search or edge_bg_visit. Never activates or switches the user foreground tab.', { taskId: { type: 'string' } }, ['taskId'], async (args) => {
        let task = null, tabIdOut = null
        try {
          task = await bgTaskFor(args.taskId)
          if (task.tabIds.size >= BG_MAX_TABS_PER_TASK) throw bgFail('BG_TAB_LIMIT', 'maximum tabs per background task reached (' + BG_MAX_TABS_PER_TASK + ')')
          const r = await bgReq('bg.tab.create', task, {})
          if (!Number.isInteger(r.tabId)) throw bgFail('BG_BAD_RESULT', 'extension returned no tabId')
          tabIdOut = r.tabId; task.tabIds.add(tabIdOut)
          await bgToolAudit('edge_bg_create_tab', task.taskId, tabIdOut, '', true, null)
          return JSON.stringify({ ok: true, taskId: task.taskId, tabId: tabIdOut, owner: r.owner || 'dsh-bg', groupTitle: r.groupTitle || 'DSH 工作区', note: 'Task tab created inactive in DSH 工作区 group. Use edge_bg_search / edge_bg_visit / edge_bg_read / edge_bg_snapshot / edge_bg_close_tab with this taskId and tabId.' }, null, 2)
        } catch (e) { await bgToolAudit('edge_bg_create_tab', task && task.taskId || args.taskId, tabIdOut, '', false, safeAuditErrorCode(e)); throw e }
      }),
      spec('edge_bg_search', 'R57 background work mode: run a Bing web search for the task using a background task tab (creates an inactive owned tab if tabId omitted), wait for the search page READY, and return its title, url, visible text and visible links. Requires op=search in the task grant and bing.com in scope. No per-page user authorization, no focus change.', { taskId: { type: 'string' }, query: { type: 'string', description: 'search query (max 500 chars)' }, tabId: { type: 'number', description: 'optional owned task tab to reuse' } }, ['taskId', 'query'], async (args) => {
        let task = null, tabIdOut = null
        try {
          task = await bgTaskFor(args.taskId)
          if (!task.scope.allowedOps.includes('search')) throw bgFail('BG_OP_DENIED', 'search is not in this task grant')
          const q = String(args.query || '').trim()
          if (!q || q.length > 500) throw bgFail('INVALID_ARGS', 'query must be a non-empty string (max 500 chars)')
          const req = { query: q }
          if (args.tabId !== undefined && args.tabId !== null) { const tid = Number(args.tabId); if (!Number.isInteger(tid) || !task.tabIds.has(tid)) throw bgFail('BG_TAB_NOT_OWNED', 'tabId is not owned by this task'); req.tabId = tid }
          const r = await bgReq('bg.search', task, req)
          if (!Number.isInteger(r.tabId)) throw bgFail('BG_BAD_RESULT', 'extension returned no tabId')
          tabIdOut = r.tabId; task.tabIds.add(tabIdOut)
          const host = hostFromUrl(r.url)
          if (!bgHostAllowed(host, task.scope.allowedDomains)) throw bgFail('BG_NAV_TARGET_DENIED', 'search result url is outside task scope')
          const results = Array.isArray(r.results) ? r.results.slice(0, 10) : []
          if (!results.length) throw bgFail('BG_SEARCH_NO_RESULTS', 'extension returned no titled search results')
          const links = results.filter((x) => x && x.allowed === true).map((x) => ({ text: x.title, href: x.url }))
          const text = bgClip(r.text || '', maxChars)
          await bgToolAudit('edge_bg_search', task.taskId, tabIdOut, host, true, null)
          return JSON.stringify({ ok: true, taskId: task.taskId, tabId: tabIdOut, url: r.url, title: r.title || '', text, results, links }, null, 2)
        } catch (e) { await bgToolAudit('edge_bg_search', task && task.taskId || args.taskId, tabIdOut, '', false, safeAuditErrorCode(e)); throw e }
      }),
      spec('edge_bg_visit', 'R57 background work mode: navigate an owned background task tab to an http(s) URL inside the task allowlist (cross-domain revalidated on both host and extension; redirects leaving the allowlist close the tab and fail). Never activates the tab. After READY, use edge_bg_read / edge_bg_snapshot.', { taskId: { type: 'string' }, tabId: { type: 'number' }, url: { type: 'string' } }, ['taskId', 'tabId', 'url'], async (args) => {
        let task = null, tabId = null
        try {
          task = await bgTaskFor(args.taskId)
          if (!task.scope.allowedOps.includes('navigate')) throw bgFail('BG_OP_DENIED', 'navigate is not in this task grant')
          tabId = Number(args.tabId); if (!Number.isInteger(tabId) || !task.tabIds.has(tabId)) throw bgFail('BG_TAB_NOT_OWNED', 'tabId is not owned by this task')
          const url = String(args.url || '')
          { const tf = bgTargetFailure(url, task.scope.allowedDomains); if (tf) throw tf }
          const r = await bgReq('bg.visit', task, { tabId, url })
          const host = hostFromUrl(r.url)
          if (!bgHostAllowed(host, task.scope.allowedDomains) || !bgTargetAllowed(r.url, task.scope.allowedDomains)) throw bgFail('BG_NAV_TARGET_DENIED', 'final url is outside task scope or is a sensitive page')
          await bgToolAudit('edge_bg_visit', task.taskId, tabId, host, true, null)
          return JSON.stringify({ ok: true, taskId: task.taskId, tabId, url: r.url, title: r.title || '', state: r.state || 'READY' }, null, 2)
        } catch (e) { const c = errorCode(e); if (task && Number.isInteger(tabId) && ['BG_REDIRECT_DENIED', 'TAB_CLOSED'].includes(c)) task.tabIds.delete(tabId); await bgToolAudit('edge_bg_visit', task && task.taskId || args.taskId, tabId, '', false, safeAuditErrorCode(e)); throw e }
      }),
      spec('edge_bg_read', 'R57 background work mode: read the visible text/title/url and links of an owned background task tab (native DOM read via debugger; requires op=read; owned tab only). Frozen/discarded owned task tabs are recovered with bounded background reload only (never focus, never activate). Never returns cookies, passwords or input values. No screenshot/CUA fallback.', { taskId: { type: 'string' }, tabId: { type: 'number' } }, ['taskId', 'tabId'], async (args) => {
        let task = null, tabId = null
        try {
          task = await bgTaskFor(args.taskId)
          if (!task.scope.allowedOps.includes('read')) throw bgFail('BG_OP_DENIED', 'read is not in this task grant')
          tabId = Number(args.tabId); if (!Number.isInteger(tabId) || !task.tabIds.has(tabId)) throw bgFail('BG_TAB_NOT_OWNED', 'tabId is not owned by this task')
          const r = await bgReq('bg.read', task, { tabId }, { timeoutMs: 40000 })
          const host = hostFromUrl(r.url)
          if (!bgHostAllowed(host, task.scope.allowedDomains) || !bgTargetAllowed(r.url, task.scope.allowedDomains)) throw bgFail('BG_NAV_TARGET_DENIED', 'read result url is outside task scope or is a sensitive page')
          const text = bgClip(r.text || '', maxChars)
          const links = Array.isArray(r.links) ? r.links.slice(0, 20) : []
          const linkText = links.length ? '\n\nLINKS:\n' + links.map((u) => '- ' + (u.text || '').slice(0, 80) + ' <' + (u.href || '') + '>').join('\n') : ''
          const out = 'TITLE: ' + (r.title || '') + '\nURL: ' + (r.url || '') + '\n\n' + text + linkText
          await bgToolAudit('edge_bg_read', task.taskId, tabId, host, true, null)
          return out
        } catch (e) { const c = errorCode(e); if (task && Number.isInteger(tabId) && ['BG_REDIRECT_DENIED', 'TAB_CLOSED'].includes(c)) task.tabIds.delete(tabId); await bgToolAudit('edge_bg_read', task && task.taskId || args.taskId, tabId, '', false, safeAuditErrorCode(e)); throw e }
      }),
      spec('edge_bg_snapshot', 'R57 background work mode: structured snapshot (title, url, visible text, interactive elements {ref,role,name,href}) of an owned background task tab. Requires op=snapshot; owned tab only; frozen/discarded owned tabs use bounded background reload only. No clicking, no focus change.', { taskId: { type: 'string' }, tabId: { type: 'number' } }, ['taskId', 'tabId'], async (args) => {
        let task = null, tabId = null
        try {
          task = await bgTaskFor(args.taskId)
          if (!task.scope.allowedOps.includes('snapshot')) throw bgFail('BG_OP_DENIED', 'snapshot is not in this task grant')
          tabId = Number(args.tabId); if (!Number.isInteger(tabId) || !task.tabIds.has(tabId)) throw bgFail('BG_TAB_NOT_OWNED', 'tabId is not owned by this task')
          const r = await bgReq('bg.snapshot', task, { tabId }, { timeoutMs: 40000 })
          const host = hostFromUrl(r.url)
          if (!bgHostAllowed(host, task.scope.allowedDomains) || !bgTargetAllowed(r.url, task.scope.allowedDomains)) throw bgFail('BG_NAV_TARGET_DENIED', 'snapshot result url is outside task scope or is a sensitive page')
          if (!Array.isArray(r.elements)) throw bgFail('SNAPSHOT_MALFORMED', 'extension returned a snapshot without elements')
          const text = bgClip(r.text || '', maxChars)
          const els = r.elements.slice(0, 150)
          await bgToolAudit('edge_bg_snapshot', task.taskId, tabId, host, true, null)
          return JSON.stringify({ title: r.title || '', url: r.url || '', text, elements: els, truncated: String(r.text || '').length > maxChars }, null, 2)
        } catch (e) { const c = errorCode(e); if (task && Number.isInteger(tabId) && ['BG_REDIRECT_DENIED', 'TAB_CLOSED'].includes(c)) task.tabIds.delete(tabId); await bgToolAudit('edge_bg_snapshot', task && task.taskId || args.taskId, tabId, '', false, safeAuditErrorCode(e)); throw e }
      }),
      spec('edge_bg_close_tab', 'R57 background work mode: close an owned background task tab. Requires op=close; never closes tabs not owned by this task.', { taskId: { type: 'string' }, tabId: { type: 'number' } }, ['taskId', 'tabId'], async (args) => {
        let task = null, tabId = null
        try {
          task = await bgTaskFor(args.taskId)
          if (!task.scope.allowedOps.includes('close')) throw bgFail('BG_OP_DENIED', 'close is not in this task grant')
          tabId = Number(args.tabId); if (!Number.isInteger(tabId) || !task.tabIds.has(tabId)) throw bgFail('BG_TAB_NOT_OWNED', 'tabId is not owned by this task')
          const r = await bgReq('bg.tab.close', task, { tabId })
          task.tabIds.delete(tabId)
          await bgToolAudit('edge_bg_close_tab', task.taskId, tabId, '', true, null)
          return JSON.stringify({ ok: true, taskId: task.taskId, tabId, closed: r.closed === true })
        } catch (e) { await bgToolAudit('edge_bg_close_tab', task && task.taskId || args.taskId, tabId, '', false, safeAuditErrorCode(e)); throw e }
      }),
      spec('edge_bg_stop_task', 'R57 background work mode: stop a background task and immediately revoke its grant and ALL its tab leases; its owned task tabs are closed (best effort). Subsequent calls with this taskId fail.', { taskId: { type: 'string' } }, ['taskId'], async (args) => {
        let task = null
        try {
          task = await bgTaskFor(args.taskId)
          const r = await bgReq('bg.task.stop', task, {})
          bgTasks.delete(task.taskId)
          if (r.ok === false || (Array.isArray(r.failedTabs) && r.failedTabs.length)) { await bgToolAudit('edge_bg_stop_task', task.taskId, null, '', false, 'BG_CLOSE_NOT_CONFIRMED'); throw bgFail('BG_CLOSE_NOT_CONFIRMED', 'task stopped but browser did not confirm closing tabs: ' + JSON.stringify(r.failedTabs || [])) }
          await bgToolAudit('edge_bg_stop_task', task.taskId, null, '', true, null)
          return JSON.stringify({ ok: true, taskId: task.taskId, stopped: true, closedTabs: r.closedTabs || 0, failedTabs: [] })
        } catch (e) { if (task) bgTasks.delete(task.taskId); await bgToolAudit('edge_bg_stop_task', task && task.taskId || args.taskId, null, '', false, safeAuditErrorCode(e)); throw e }
      }),
      spec('edge_bg_list_tabs', 'R57 background work mode: list only the tabs owned by this background task (never personal tabs).', { taskId: { type: 'string' } }, ['taskId'], async (args) => {
        const task = await bgTaskFor(args.taskId)
        return JSON.stringify({ ok: true, taskId: task.taskId, tabs: Array.from(task.tabIds), scope: task.scope, expiresAt: new Date(task.expiresAt).toISOString() }, null, 2)
      }),
    ]
  }

  return [
    {
      name: 'edge_status',
      description: 'Show the daily Edge extension bridge state: loopback host/port, allowed hosts, connection status, shared tab count, recent audit count, and whether the restore candidate (edge_restore) is enabled. Call this first. ROUTING RULE: to read a webpage that the user has authorized in their daily Edge, use the native tools edge_status -> edge_tabs -> edge_read/edge_snapshot. If the bridge is missing or disconnected, report NOT_CONNECTED/UNCONNECTED and stop: do NOT fall back to Computer Use, screenshots or simulated keyboard/mouse. Only when the user explicitly requests visual/desktop interaction AND authorizes it may desktop tools be used. Public pages may be read through other legal means (for example web_fetch), but never present those results as the logged-in Edge tab content.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: OUTPUT,
      async execute() {
        await ready
        const status = server.getStatus()
        status.restoreToolEnabled = enableRestore
        status.readLoadWaitMs = readLoadWaitMs
        status.restoreExecTimeoutMs = restoreExecTimeoutMs
        status.backgroundModeEnabled = bgEnabled
        status.backgroundPublicDomains = bgPublicDomains
        status.backgroundLoginDomains = bgLoginDomains
        status.backgroundAllowedOps = bgAllowedOps
        status.backgroundTaskTtlMs = bgTaskTtlMs
        status.backgroundActiveTasks = Array.from(bgTasks.values()).map((t) => ({ taskId: t.taskId, tabs: Array.from(t.tabIds), expiresAt: new Date(t.expiresAt).toISOString() }))
        status.recentAudit = Array.isArray(server.state && server.state.audit) ? server.state.audit.slice(-20) : []
        if (!status.tokenPresent) {
          const pairing = await server.ensurePairingCode()
          status.pairing = pairing || status.pairing
        }
        server.audit({ action: 'edge_status', connected: status.connected })
        return JSON.stringify(status, null, 2)
      },
    },
    {
      name: 'edge_tabs',
      description: 'List the shared (lease-granted) daily Edge tabs whose host is in allowedHosts, with lifecycle state (pageState: READY, TAB_FROZEN, TAB_DISCARDED, TAB_LOADING or unknown) and recently dropped tabs. Only tabs the user explicitly shared from the extension control page appear here. Native read workflow: call edge_tabs, pick a READY tab, then edge_read or edge_snapshot. If pageState is TAB_FROZEN or TAB_DISCARDED, report it and let the user restore the tab with the control page restore-and-switch button (for a discarded tab Edge may reload it), then share it read-only again; retry at most once after re-sharing. Never auto-activate, auto-reload, screenshot or simulate input.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: OUTPUT,
      async execute() {
        await ready
        const r = await server.request('tabs.list', {})
        const tabs = Array.isArray(r && r.tabs) ? r.tabs : Array.isArray(r) ? r : []
        const allowed = tabs.filter((t) => urlAllowedInScope(t.url, allowedHosts))
        const dropped = Array.isArray(r && r.dropped) ? r.dropped.filter((d) => d && Number.isInteger(Number(d.tabId)) && typeof d.code === 'string').map((d) => ({ tabId: Number(d.tabId), code: d.code, at: d.at || null })) : []
        server.audit({ action: 'edge_tabs', count: allowed.length })
        return JSON.stringify({ allowedHosts: [...allowedHosts], tabs: allowed.map((t) => ({ tabId: t.tabId, title: t.title || '', url: t.url || '', shared: 'read', owner: t.owner || 'user', ephemeral: t.ephemeral === true, frozen: t.frozen === undefined || t.frozen === null ? 'unknown' : t.frozen, discarded: t.discarded === undefined || t.discarded === null ? 'unknown' : t.discarded, status: t.status === undefined || t.status === null ? 'unknown' : t.status, active: t.active === undefined || t.active === null ? 'unknown' : t.active, pageState: t.pageState === undefined || t.pageState === null ? 'unknown' : t.pageState })), recentlyDropped: dropped }, null, 2)
      },
    },
    {
      name: 'edge_read',
      description: 'Read the visible text/title/url of a shared daily Edge tab (native, read-only; user must have granted a per-tab lease via the extension control page and the host must be in allowedHosts). Never returns cookies, passwords or input values. ROUTING RULE: this is the default way to read an authorized Edge tab. Do not fall back to Computer Use, screenshots or simulated keyboard/mouse when it fails; report the returned status instead. Bounded wait while the tab is loading. Explicit error codes: TAB_FROZEN / TAB_DISCARDED (ask the user to restore via the control page and share read-only again; retry at most once after re-sharing), TAB_LOADING, TAB_STATE_UNKNOWN, TAB_CLOSED, TAB_TIMEOUT, HOST_TIMEOUT, NOT_CONNECTED, TAB_NOT_SHARED, RESHARE_REQUIRED, LEASE_CHANGED. No automatic activation/reload and no silent fallback.',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs' } }, required: ['tabId'] },
      output: OUTPUT,
      async execute(args) {
        const requestId = 'req-' + randomUUID()
        const rawTabId = args && args.tabId
        const auditTabId = Number.isInteger(rawTabId) ? rawTabId : null
        try {
          await ready
          const tabId = numTabId(args)
          await leaseFor(tabId)
          let r
          try { r = await server.request('page.read', { tabId, waitMs: readLoadWaitMs }, { timeoutMs: readLoadWaitMs + 20000 }) }
          catch (e) { throw classifyReadError(e, 'edge_read') }
          if (!r || typeof r !== 'object') throw new Error('READ_FAILED: page.read returned no data')
          if (typeof r.url !== 'string' || !r.url || typeof r.text !== 'string') throw new Error('READ_MALFORMED: extension returned a read result without string url/text')
          if (!urlAllowedInScope(r.url, allowedHosts)) throw new Error('HOST_NOT_ALLOWED: page url is not allowed by allowedHosts')
          const text = r.text
          const clipped = text.length > maxChars ? text.slice(0, maxChars) + '\n…[truncated]' : text
          const links = Array.isArray(r.links) ? r.links.slice(0, 20) : []
          const linkText = links.length ? '\n\nLINKS:\n' + links.map((u) => '- ' + (u.text || '').slice(0, 80) + ' <' + (u.href || '') + '>').join('\n') : ''
          const result = 'TITLE: ' + (r.title || '') + '\nURL: ' + (r.url || '') + '\n\n' + clipped + linkText
          server.audit({ action: 'edge_read', tabId, requestId, host: hostFromUrl(r.url), ok: true, status: 'success', errorCode: null, outcome: 'SUCCEEDED', retryAllowed: false, time: new Date().toISOString() })
          return result
        } catch (e) {
          const err = classifyReadError(e, 'edge_read')
          server.audit({ action: 'edge_read', tabId: auditTabId, requestId, ok: false, status: 'error', errorCode: safeAuditErrorCode(err), outcome: 'NOT_EXECUTED', retryAllowed: false, time: new Date().toISOString() })
          throw err
        }
      },
    },
    {
      name: 'edge_snapshot',
      description: 'Return a structural snapshot of a shared daily Edge tab: title, url, visible text and a list of interactive elements {ref,role,name}. Native read-only (no clicking). ROUTING RULE: use this native tool after edge_tabs when the user asks for links, form fields or page structure of an authorized Edge tab; do not silently fall back to Computer Use, screenshots or simulated input on failure. Same explicit lifecycle/authorization error codes as edge_read; TAB_FROZEN / TAB_DISCARDED require the user to restore via the control page and share again (retry at most once after re-sharing). Never auto-activates or reloads.',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs' } }, required: ['tabId'] },
      output: OUTPUT,
      async execute(args) {
        const requestId = 'req-' + randomUUID()
        const rawTabId = args && args.tabId
        const auditTabId = Number.isInteger(rawTabId) ? rawTabId : null
        try {
          await ready
          const tabId = numTabId(args)
          await leaseFor(tabId)
          let r
          try { r = await server.request('page.snapshot', { tabId, waitMs: readLoadWaitMs }, { timeoutMs: readLoadWaitMs + 20000 }) }
          catch (e) { throw classifyReadError(e, 'edge_snapshot') }
          if (!r || typeof r !== 'object') throw new Error('SNAPSHOT_FAILED: page.snapshot returned no data')
          if (typeof r.url !== 'string' || !r.url || typeof r.text !== 'string' || !Array.isArray(r.elements)) throw new Error('SNAPSHOT_MALFORMED: extension returned a snapshot with missing/invalid url, text or elements')
          if (!urlAllowedInScope(r.url, allowedHosts)) throw new Error('HOST_NOT_ALLOWED: page url is not allowed by allowedHosts')
          const text = r.text
          const clipped = text.length > maxChars ? text.slice(0, maxChars) + '\n…[truncated]' : text
          const els = r.elements.slice(0, 150)
          const result = JSON.stringify({ title: r.title || '', url: r.url || '', text: clipped, elements: els, truncated: text.length > maxChars }, null, 2)
          server.audit({ action: 'edge_snapshot', tabId, requestId, host: hostFromUrl(r.url), ok: true, status: 'success', errorCode: null, elements: r.elements.length, outcome: 'SUCCEEDED', retryAllowed: false, time: new Date().toISOString() })
          return result
        } catch (e) {
          const err = classifyReadError(e, 'edge_snapshot')
          server.audit({ action: 'edge_snapshot', tabId: auditTabId, requestId, ok: false, status: 'error', errorCode: safeAuditErrorCode(err), outcome: 'NOT_EXECUTED', retryAllowed: false, time: new Date().toISOString() })
          throw err
        }
      },
    },
    {
      name: 'edge_screenshot',
      description: 'Capture a PNG screenshot of the visible viewport of a shared daily Edge tab and save it to a temp file; returns the file path and size. May contain sensitive page content.',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs' } }, required: ['tabId'] },
      output: OUTPUT,
      async execute(args) {
        await ready
        const tabId = numTabId(args)
        await leaseFor(tabId)
        const r = await server.request('page.screenshot', { tabId })
        if (!r || typeof r.data !== 'string' || !r.data) throw new Error('page.screenshot returned no image data')
        const buf = Buffer.from(r.data, 'base64')
        const file = path.join(os.tmpdir(), 'dsh-edge-bridge-screenshot-' + tabId + '-' + Date.now() + '.png')
        await fs.writeFile(file, buf)
        server.audit({ action: 'edge_screenshot', tabId, bytes: buf.length })
        return 'Screenshot saved: ' + file + ' (' + buf.length + ' bytes, image/png)'
      },
    },
    {
      name: 'edge_navigate',
      description: 'Navigate a shared daily Edge tab to an allowlisted http(s) URL. WRITE action: it hangs until the user approves it in the DSH Edge Bridge control page (pending item + action badge); user deny -> USER_DENIED; approval expiry -> APPROVAL_TIMEOUT; nothing executes before approval. Any navigation invalidates write approvals for the tab (re-confirm needed). The sharing is revoked immediately if the top-level URL leaves allowedHosts; a navigation that was dispatched but cannot be confirmed (timeout/disconnect) is EXECUTION_UNKNOWN and isolates the tab. This does not block subresource requests made by pages. Page content is untrusted.',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs' }, url: { type: 'string', description: 'http(s) URL whose host is in allowedHosts' }, timeoutMs: { type: 'number', description: 'optional navigation wait timeout in ms (1000..60000, default 15000)' } }, required: ['tabId', 'url'] },
      output: OUTPUT,
      async execute(args) {
        return await writeToolExecute({
          name: 'edge_navigate', action: 'navigate', cdpMethod: 'Page.navigate', method: 'page.navigate', args, execBudgetMs: (extra) => extra.timeoutMs + 15000,
          validate(a) {
            const url = String(a && a.url || '')
            let u = null
            try { u = new URL(url) } catch {}
            if (!u) throw new Error('INVALID_ARGS: url must be a valid URL')
            if (!/^https?:$/.test(u.protocol)) throw new Error('INVALID_ARGS: only http/https urls are allowed')
            if (!urlAllowedInScope(url, allowedHosts)) throw new Error('HOST_NOT_ALLOWED: target url is not allowed by allowedHosts')
            return { url, timeoutMs: numberInRange(a.timeoutMs, 'timeoutMs', 15000, 1000, 60000) }
          },
          mapResult(data, tab, extra) {
            return { ok: true, tool: 'edge_navigate', tabId: tab.tabId, url: safeDisplayUrl(data.url || extra.url), title: data.title || '', host: data.host || hostFromUrl(data.url || extra.url) }
          },
        })
      },
    },
    {
      name: 'edge_click',
      description: 'Click a clearly non-consequential control in a shared daily Edge tab, identified by a ref from the latest edge_snapshot (e0, e1, ...; bound to the snapshotted element) or a CSS selector that matches exactly one visible enabled element. WRITE action: the target is resolved read-only first and the approval is bound to that element identity, page URL, document token and parameters; deny -> USER_DENIED, approval expiry -> APPROVAL_TIMEOUT, host timeout -> HOST_TIMEOUT, Stop -> STOPPED (all NOT_EXECUTED before dispatch). After dispatch, a lost/unreliable result is EXECUTION_UNKNOWN and isolates the tab until a human verifies the page and releases isolation in the control page. Form submit/login/pay/delete controls are rejected. Clicking may navigate. Page content is untrusted.',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs' }, ref: { type: 'string', description: 'element ref from edge_snapshot, e.g. e0' }, selector: { type: 'string', description: 'CSS selector (alternative to ref)' } }, required: ['tabId'] },
      output: OUTPUT,
      async execute(args) {
        return await writeToolExecute({
          name: 'edge_click', action: 'click', cdpMethod: 'Runtime.evaluate', method: 'page.click', args, execBudgetMs: 15000,
          validate(a) { return targetArgs(a) },
          mapResult(data, tab, extra) { return { ok: true, tool: 'edge_click', tabId: tab.tabId, target: extra.ref || extra.selector, tag: data.tag || '', role: data.role || '', name: data.name || '', url: safeDisplayUrl(data.url) } },
        })
      },
    },
    {
      name: 'edge_type',
      description: 'Replace the value of an ordinary search/text field (visible, enabled, non-readonly input[type=text|search] or textarea) in a shared daily Edge tab, identified by a ref from the latest edge_snapshot or a CSS selector that matches exactly one element. WRITE action: target identity, page URL/document token and parameters are bound into the approval; password/OTP/payment/hidden/unknown fields are rejected. Focus, activeElement identity, document and URL are verified in the same synchronous page unit as the value replacement. Outcomes: approval expiry -> APPROVAL_TIMEOUT; host timeout -> HOST_TIMEOUT; dispatch lost/unconfirmed -> EXECUTION_UNKNOWN. The text is never logged or returned (only its length).',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs' }, ref: { type: 'string', description: 'element ref from edge_snapshot, e.g. e0' }, selector: { type: 'string', description: 'CSS selector (alternative to ref)' }, text: { type: 'string', description: 'text to insert (not logged; max 10000 chars)' } }, required: ['tabId', 'text'] },
      output: OUTPUT,
      async execute(args) {
        return await writeToolExecute({
          name: 'edge_type', action: 'type', cdpMethod: 'Runtime.evaluate', method: 'page.type', args, execBudgetMs: 23000,
          validate(a) {
            const t = targetArgs(a)
            const text = a && a.text
            if (typeof text !== 'string') throw new Error('INVALID_ARGS: text must be a string')
            if (text.length > 10000) throw new Error('INVALID_ARGS: text is too long (max 10000 chars)')
            return { ...t, text }
          },
          mapResult(data, tab, extra) { return { ok: true, tool: 'edge_type', tabId: tab.tabId, target: extra.ref || extra.selector, tag: data.tag || '', length: data.length, url: safeDisplayUrl(data.url) } },
        })
      },
    },
    {
      name: 'edge_select',
      description: 'Choose one enabled option in a <select> element in a shared daily Edge tab, identified by a ref from the latest edge_snapshot or a CSS selector that matches exactly one element, by option value or label. WRITE action: the element identity, document token, URL and chosen option are bound into the approval; duplicate/disabled/missing options are rejected before approval. Deny -> USER_DENIED, approval expiry -> APPROVAL_TIMEOUT; after dispatch an unconfirmed result is EXECUTION_UNKNOWN and isolates the tab.',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs' }, ref: { type: 'string', description: 'element ref from edge_snapshot, e.g. e0' }, selector: { type: 'string', description: 'CSS selector (alternative to ref)' }, value: { type: 'string', description: 'option value (takes precedence over label)' }, label: { type: 'string', description: 'option label/text' } }, required: ['tabId'] },
      output: OUTPUT,
      async execute(args) {
        return await writeToolExecute({
          name: 'edge_select', action: 'select', cdpMethod: 'Runtime.evaluate', method: 'page.select', args, execBudgetMs: 15000,
          validate(a) {
            const t = targetArgs(a)
            const value = a && a.value !== undefined && a.value !== null && a.value !== '' ? String(a.value) : null
            const label = a && a.label !== undefined && a.label !== null && a.label !== '' ? String(a.label) : null
            if (value === null && label === null) throw new Error('INVALID_ARGS: provide value or label')
            if ((value !== null && value.length > 1000) || (label !== null && label.length > 1000)) throw new Error('INVALID_ARGS: value/label too long (max 1000 chars)')
            return { ...t, ...(value !== null ? { value } : {}), ...(label !== null ? { label } : {}) }
          },
          mapResult(data, tab, extra) { return { ok: true, tool: 'edge_select', tabId: tab.tabId, target: extra.ref || extra.selector, value: data.value, label: data.label, url: safeDisplayUrl(data.url) } },
        })
      },
    },
    {
      name: 'edge_wait_for',
      description: 'Wait until an element (ref from edge_snapshot or CSS selector) reaches a state in a shared daily Edge tab: visible (default), present, hidden, or gone. Read-only observation: it does not mutate the page and does not need write approval, but still requires a shared read lease and an allowlisted host. Page content is untrusted; returns only found/state/elapsedMs.',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs' }, ref: { type: 'string', description: 'element ref from edge_snapshot, e.g. e0' }, selector: { type: 'string', description: 'CSS selector (alternative to ref)' }, state: { type: 'string', enum: ['visible', 'present', 'hidden', 'gone'] }, timeoutMs: { type: 'number', description: 'wait timeout in ms (100..60000, default 5000)' } }, required: ['tabId'] },
      output: OUTPUT,
      async execute(args) {
        await ready
        let tabId = null
        let host = ''
        try {
          tabId = numTabId(args)
          const tab = await leaseFor(tabId)
          host = hostFromUrl(tab.url)
          const t = targetArgs(args)
          const state = args.state === undefined || args.state === null ? 'visible' : String(args.state)
          if (!['visible', 'present', 'hidden', 'gone'].includes(state)) throw new Error('INVALID_ARGS: state must be one of visible|present|hidden|gone')
          const timeoutMs = numberInRange(args.timeoutMs, 'timeoutMs', 5000, 100, 60000)
          const r = await server.request('page.waitFor', { tabId, ...t, state, timeoutMs }, { timeoutMs: timeoutMs + 15000 })
          const data = r && typeof r === 'object' && r.result && typeof r.result === 'object' ? r.result : r
          if (!data || data.ok !== true) throw new Error('WAIT_FAILED: extension returned no result')
          auditWrite(server, { tool: 'edge_wait_for', tabId, host, action: 'waitFor', allowed: true, reason: null, executionStatus: WRITE_STATUS.SUCCEEDED, stage: 'SUCCEEDED', cdpMethod: 'Runtime.evaluate' })
          return JSON.stringify({ ok: true, tool: 'edge_wait_for', tabId, target: t.ref || t.selector, found: true, state: data.state || state, elapsedMs: data.elapsedMs ?? null }, null, 2)
        } catch (e) {
          auditWrite(server, { tool: 'edge_wait_for', tabId, host, action: 'waitFor', allowed: false, reason: errorCode(e), executionStatus: WRITE_STATUS.NOT_EXECUTED, stage: 'PRECHECK', cdpMethod: 'Runtime.evaluate' })
          throw e
        }
      },
    },
    // R56: enhanced restore candidate — registered ONLY when cfg.enableRestore === true (isolated fixture). Default OFF.
    ...(enableRestore ? [{
      name: 'edge_restore',
      description: 'R56 candidate (default OFF; isolated fixture only). Recover a shared tab that is TAB_FROZEN by activating it (chrome.tabs.update active:true) after explicit one-time user approval in the control page. This switches the focused tab; it does not reload and never replays click/type. TAB_DISCARDED is refused here: restore discarded tabs manually from the control page (Edge may reload them). The old read lease is consumed at dispatch: after the tab is observed active+READY the user must share it read-only again before edge_read/edge_snapshot (retry reads at most once after re-sharing). Terminal outcomes: NOT_EXECUTED (never dispatched; approval denied/timeout/revoked/Stop/disconnect/navigation), SUCCEEDED only after observing the same target active+READY within the execution budget, otherwise EXECUTION_UNKNOWN (no automatic retry; verify via edge_tabs/control page).',
      parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'number', description: 'Tab id from edge_tabs (must be a shared, frozen tab)' } }, required: ['tabId'] },
      output: OUTPUT,
      async execute(args) {
        const requestId = 'req-' + randomUUID()
        const rawTabId = args && args.tabId
        const auditTabId = Number.isInteger(rawTabId) ? rawTabId : null
        const opId = 'wop-' + randomUUID()
        let host = ''
        try {
          await ready
          const tabId = numTabId(args)
          const tab = await leaseFor(tabId)
          host = hostFromUrl(tab.url)
          const r = await server.request('page.restore', { tabId, opId, requestId, sessionId: hostSessionId, approvalTimeoutMs, execTimeoutMs: restoreExecTimeoutMs }, { timeoutMs: approvalTimeoutMs + restoreExecTimeoutMs + 5000 })
          const data = r && typeof r === 'object' && r.result && typeof r.result === 'object' ? r.result : r
          if (!data || data.ok !== true || data.opId !== opId || data.restored !== true || data.state !== 'READY' || data.active !== true) throw writeError('INVALID_EXTENSION_RESULT', 'extension returned no reliable restore result bound to this opId; the activation may or may not have been dispatched', { opId, approvalId: data && data.approvalId || '', executionStatus: WRITE_STATUS.UNKNOWN, reasonCode: 'INVALID_EXTENSION_RESULT', transportStatus: 'OK', stage: 'DISPATCHED', hostSessionId, extSessionId: data && data.extSessionId || '', outcome: 'EXECUTION_UNKNOWN', retryAllowed: false })
          const approvalId = data.approvalId || ''
          const extSessionId = data.extSessionId || ''
          host = hostFromUrl(data.url || tab.url)
          auditWrite(server, { tool: 'edge_restore', tabId, host, action: 'restore', allowed: true, reason: null, executionStatus: WRITE_STATUS.SUCCEEDED, transportStatus: 'OK', outcome: 'EXECUTION_SUCCEEDED', stage: 'SUCCEEDED', opId, requestId, approvalId, hostSessionId, extSessionId, cdpMethod: 'tabs.update', evidence: { source: 'extension_result', extSessionId, active: true, restoredState: data.state } })
          return JSON.stringify({ ...data, tool: 'edge_restore', hostSessionId, host }, null, 2)
        } catch (e) {
          let info = { opId, approvalId: '', extSessionId: '', executionStatus: WRITE_STATUS.NOT_EXECUTED, transportStatus: 'NOT_SENT', stage: 'VALIDATE' }
          let es = null, hs = null
          if (e && e.executionStatus) {
            info = { opId: e.opId || opId, approvalId: e.approvalId || '', extSessionId: e.extSessionId || '', executionStatus: e.executionStatus, transportStatus: e.transportStatus || 'OK', stage: e.stage || 'DISPATCHED' }
            es = e.extSessionId || ''
            hs = e.hostSessionId || hostSessionId
          } else if (e && (e.unknownOutcome === true || (e.sent === true && errorCode(e) === 'NOT_CONNECTED'))) {
            info = { ...info, executionStatus: WRITE_STATUS.UNKNOWN, transportStatus: errorCode(e) === 'TIMEOUT' ? 'HOST_TIMEOUT' : 'DISCONNECTED', stage: 'DISPATCHED' }
          }
          const rawCode = errorCode(e)
          const reasonCode = (e && e.reasonCode) || (rawCode === 'TIMEOUT' ? 'HOST_TIMEOUT' : rawCode)
          const outcome = (e && e.outcome) || outcomeOf(info.executionStatus, info.transportStatus)
          const msg = e && e.message ? String(e.message) : reasonCode
          auditWrite(server, { tool: 'edge_restore', tabId: auditTabId, host, action: 'restore', allowed: false, reason: reasonCode, denied: reasonCode, reasonCode, executionStatus: info.executionStatus, transportStatus: info.transportStatus, outcome, stage: info.stage, opId: info.opId || '', requestId, approvalId: info.approvalId || '', hostSessionId: hs || hostSessionId, extSessionId: info.extSessionId || '', cdpMethod: 'tabs.update', evidence: { source: 'restore_error', sent: e && e.sent === true ? true : false } })
          throw writeError(reasonCode, msg, { opId: info.opId || '', approvalId: info.approvalId || '', executionStatus: info.executionStatus, reasonCode, transportStatus: info.transportStatus, stage: info.stage, hostSessionId: hs || hostSessionId, extSessionId: info.extSessionId || '', outcome, retryAllowed: false })
        }
      },
    }] : []),
    {
      name: 'edge_revoke',
      description: 'Revoke the extension pairing token immediately: closes the bridge connection, deletes the token and all tab leases become invalid. Pairing must be done again before further reads.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: OUTPUT,
      async execute() {
        await ready
        const r = await server.revoke()
        server.audit({ action: 'edge_revoke', hadToken: !!r.hadToken })
        return 'revoked: token cleared, connection closed, leases invalid. Call edge_status and pair again with a new code.'
      },
    },
    ...(bgEnabled ? buildBgTools() : []),
  ]
}
