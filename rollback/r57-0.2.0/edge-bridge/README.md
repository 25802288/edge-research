# DSH Edge Bridge — Phase 0 probe

Minimal feasibility probe for connecting DSH Harness to the daily Microsoft Edge profile.

## Layout

- `extension/` — MV3 extension to load unpacked in Edge (`edge://extensions` → developer mode → Load unpacked).
- `test/probe-server.mjs` — loopback WebSocket server (127.0.0.1, random port; hello/ping; records the exact Origin header).
- `test/selftest.mjs` — non-Edge automated test (uses vendored ws client + server).
- `test/verify-manifest.mjs` — manifest/key/extension-ID checks.
- `test/PHASE0-TEST.md` — manual Edge UI steps for the Phase 0 Go/No-Go gate.
- `vendor/ws/` — vendored ws@8.23.2 (MIT) — imported by relative path, no pnpm dependency.
- `lib/`, `index.js`, `cordis.patch.yml` — Phase 1 host-plugin skeleton (not installed in Phase 0).

## Quick start (non-Edge)

```sh
NODE='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
"$NODE" test/selftest.mjs
"$NODE" test/verify-manifest.mjs
"$NODE" test/probe-server.mjs      # prints PHASE0_SERVER_LISTENING {...port...}
```

Then follow `test/PHASE0-TEST.md`.
