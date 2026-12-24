# Browser tool routing rules (R56)

DSH browser read requests use the native Edge bridge tools by default:

1. `edge_status` — check the bridge; report `NOT_CONNECTED` instead of falling back.
2. `edge_tabs` — list shared tabs and lifecycle state (`pageState`: READY / TAB_FROZEN / TAB_DISCARDED / TAB_LOADING / unknown).
3. `edge_read` / `edge_snapshot` — native read-only content/structure.

Desktop interaction (Computer Use, screenshots, simulated keyboard/mouse) is only allowed when the user explicitly requests visual/desktop interaction and authorizes it. Never silently fall back on a native tool error, and never auto-activate, auto-reload, auto-screenshot or switch tabs.

## Stop / recovery rules

- `TAB_FROZEN` — ask the user to click the control page restore-and-switch button, wait until READY, share the tab read-only again, then retry the read at most once. No CUA fallback.
- `TAB_DISCARDED` — manual control-page restore only; Edge may reload the discarded page; share again and retry at most once.
- `TAB_LOADING` — the extension waits a bounded time; if it still returns TAB_LOADING, report it and wait for the page to finish (no reload/activation).
- `TAB_STATE_UNKNOWN` — browser did not report lifecycle fields; do not assume READY; no page script is run.
- `TAB_NOT_SHARED`, `RESHARE_REQUIRED`, `PRIVATE_TAB`, `HOST_NOT_ALLOWED` — no access to unshared/unauthorized content; ask the user to re-share when appropriate.
- `TAB_CLOSED`, `TAB_TIMEOUT`, `HOST_TIMEOUT`, `NOT_CONNECTED`, `LEASE_CHANGED` — report the real status and stop; no automatic retry.
- Public pages may be read via other legal approaches (e.g. web_fetch/web_search) but those results must never be presented as the logged-in Edge tab's native read.

## Restore candidate

`edge_restore` is default-OFF (host `enableRestore: false`; extension control-page two-step opt-in, non-persistent) and only for isolated fixtures. Manual control-page restore remains the daily path. It refuses TAB_DISCARDED, consumes the read lease at dispatch without aborting itself, activates once under a single execution deadline, reports SUCCEEDED only after observing the same target `active === true && pageState === 'READY'`, and reports EXECUTION_UNKNOWN (isolated, retryAllowed=false) otherwise.

## R57 background work mode (0.2.1)

For public-information tasks (search → read → multi-source summary) when the user has enabled DSH background work mode in the control page, use the native background tools:
1. `edge_bg_start_task` → taskId (scope is fixed by user-enabled public domains/ops; model cannot widen it).
2. `edge_bg_search` (Bing) or `edge_bg_create_tab` + `edge_bg_visit` — owned inactive task tabs in the “DSH 工作区” group; personal tabs are never enumerated/read.
3. `edge_bg_read` / `edge_bg_snapshot` — native DOM read/snapshot of owned task tabs.
4. `edge_bg_close_tab` / `edge_bg_stop_task` — stop revokes the task grant and closes its tabs.

No per-page sharing, no focus change, no screenshots/CUA/keyboard-mouse. Disallowed cross-domain targets or redirects fail (BG_NAV_TARGET_DENIED / BG_REDIRECT_DENIED). Login domains are a separate empty scope this round (BG_LOGIN_SCOPE_DENIED).
