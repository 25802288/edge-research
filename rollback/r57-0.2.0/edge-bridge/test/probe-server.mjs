#!/usr/bin/env node
// Phase 0 probe server CLI. Prints: PHASE0_SERVER_LISTENING {json}
// Usage: node test/probe-server.mjs [--port 0]
import { startProbeServer } from '../lib/server.js'

const argv = process.argv.slice(2)
let port = 0
const pi = argv.indexOf('--port')
if (pi >= 0 && argv[pi + 1]) port = Number(argv[pi + 1])
if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error('invalid --port'); process.exit(2) }

const srv = await startProbeServer({ port })
console.log('PHASE0_SERVER_LISTENING ' + JSON.stringify({ host: '127.0.0.1', port: srv.state.port, path: '/ws', protocol: 1 }))
console.log('Enter this port in the extension side panel. Ctrl+C to stop.')

let stopping = false
async function stop() { if (stopping) return; stopping = true; await srv.close(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
