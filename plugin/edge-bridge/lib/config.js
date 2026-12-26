// DSH Edge Bridge — config defaults/normalisation (Phase 0 skeleton).
export const DEFAULT_CONFIG = Object.freeze({
  port: 0,
  allowedHosts: [],
  maxSnapshotChars: 20000,
  approvalTimeoutMs: 60000,
  // R56: bounded read wait for a loading tab; restore candidate is default-OFF (isolated fixture only).
  readLoadWaitMs: 3000,
  enableRestore: false,
  restoreExecTimeoutMs: 15000,
  // R57: DSH background work mode (default OFF; enabled only by explicit host config + control-page opt-in).
  enableBackgroundMode: false,
  backgroundPublicDomains: [],
  backgroundLoginDomains: [],
  backgroundAllowedOps: ['search', 'navigate', 'read', 'snapshot', 'close'],
  backgroundTaskTtlMs: 600000,
  backgroundNavWaitMs: 12000,
})

const BG_OPS = ['search', 'navigate', 'read', 'snapshot', 'close']
function normDomains(v, allowWildcard = false) {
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

export function normalizeConfig(config = {}) {
  return {
    port: Number.isInteger(config.port) ? config.port : DEFAULT_CONFIG.port,
    allowedHosts: Array.isArray(config.allowedHosts) ? [...config.allowedHosts] : [],
    maxSnapshotChars: Number.isInteger(config.maxSnapshotChars) ? config.maxSnapshotChars : DEFAULT_CONFIG.maxSnapshotChars,
    approvalTimeoutMs: Number.isInteger(config.approvalTimeoutMs) ? config.approvalTimeoutMs : DEFAULT_CONFIG.approvalTimeoutMs,
    readLoadWaitMs: Number.isInteger(config.readLoadWaitMs) ? Math.max(100, Math.min(config.readLoadWaitMs, 5000)) : DEFAULT_CONFIG.readLoadWaitMs,
    enableRestore: config.enableRestore === true,
    restoreExecTimeoutMs: Number.isInteger(config.restoreExecTimeoutMs) ? Math.max(1000, Math.min(config.restoreExecTimeoutMs, 30000)) : DEFAULT_CONFIG.restoreExecTimeoutMs,
    enableBackgroundMode: config.enableBackgroundMode === true,
    backgroundPublicDomains: normDomains(config.backgroundPublicDomains, true),
    backgroundLoginDomains: normDomains(config.backgroundLoginDomains),
    backgroundAllowedOps: Array.isArray(config.backgroundAllowedOps) ? Array.from(new Set(config.backgroundAllowedOps.filter((o) => BG_OPS.includes(o)))) : [...DEFAULT_CONFIG.backgroundAllowedOps],
    backgroundTaskTtlMs: Number.isInteger(config.backgroundTaskTtlMs) ? Math.max(1000, Math.min(config.backgroundTaskTtlMs, 1800000)) : DEFAULT_CONFIG.backgroundTaskTtlMs,
    backgroundNavWaitMs: Number.isInteger(config.backgroundNavWaitMs) ? Math.max(2000, Math.min(config.backgroundNavWaitMs, 30000)) : DEFAULT_CONFIG.backgroundNavWaitMs,
  }
}
