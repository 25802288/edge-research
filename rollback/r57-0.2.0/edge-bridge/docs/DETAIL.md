# DSH Edge Bridge — Phase 0 probe

This bundle is a **Phase 0 skeleton**. It is not installed and registers no tools yet.

- `extension/`: minimal MV3 extension (manifest permissions: debugger, tabs, storage, sidePanel, tabGroups, alarms; host_permissions: []).
- `test/probe-server.mjs`: loopback WebSocket probe server on 127.0.0.1 with a random port (vendored ws 8.23.2).
- `test/selftest.mjs`: non-Edge loopback protocol self-test.
- Design: see `11-extension-plan.md` v3 §5, §7, §8.1.
