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
})

export function normalizeConfig(config = {}) {
  return {
    port: Number.isInteger(config.port) ? config.port : DEFAULT_CONFIG.port,
    allowedHosts: Array.isArray(config.allowedHosts) ? [...config.allowedHosts] : [],
    maxSnapshotChars: Number.isInteger(config.maxSnapshotChars) ? config.maxSnapshotChars : DEFAULT_CONFIG.maxSnapshotChars,
    approvalTimeoutMs: Number.isInteger(config.approvalTimeoutMs) ? config.approvalTimeoutMs : DEFAULT_CONFIG.approvalTimeoutMs,
    readLoadWaitMs: Number.isInteger(config.readLoadWaitMs) ? Math.max(100, Math.min(config.readLoadWaitMs, 5000)) : DEFAULT_CONFIG.readLoadWaitMs,
    enableRestore: config.enableRestore === true,
    restoreExecTimeoutMs: Number.isInteger(config.restoreExecTimeoutMs) ? Math.max(1000, Math.min(config.restoreExecTimeoutMs, 30000)) : DEFAULT_CONFIG.restoreExecTimeoutMs,
  }
}
