# Edge Research 0.2.2 · 状态检查

> 版本说明：本能力包为 Edge Research 0.2.2（build 20261225-r4），仅封装版本补升；底层插件与扩展仍为 Edge Bridge 0.2.1，下文 `extensionVersion=0.2.1` 为预期值。

## 运行状态检查（只读）
在 DSH 中调用 `edge_status`，关注：
- `connected=true`；`extensionVersion=0.2.1`；`allowedHosts=["example.com","example.org"]`。
- `backgroundModeEnabled=true`；`backgroundPublicDomains` 六域；`backgroundLoginDomains=[]`。
- `restoreToolEnabled=false`；`backgroundActiveTasks=[]`（无残留任务授权/标签）。
控制页状态：`bgModeState` 显示 `enabled=true · allowedDomains=[bing.com,example.com,example.org,iana.org,zstu.edu.cn,learn.microsoft.com] · allowedOps=[search,navigate,read,snapshot,close] · loginDomains=[] · activeTasks=0`。

## 当前已验证运行状态（2026-12-25 最终验收）
- host 0.2.1 / extension 0.2.1；当前 port 55092（build 20261225-r2 起 host 启动优先复用 ~/.dsh/cache/dsh-edge-bridge/server.json 持久端口；仅占用重试失败才回退随机端口；以 edge_status 为准）；connected=true（2026-12-25 16:49 握手）。
- 用户日常 Edge 默认 profile（pid 40740）；用户原 6 标签与前台标签未变；后台模式由用户亲自启用。
- 三次真实盲测通过：浙理工三条 AI/科研创新新闻；微软官方 Edge 扩展文档 API 对比；IANA 示例域名说明与 example.com/example.org 对比；模型仅调用 `edge_bg_*`，零 CUA/截图/键鼠/逐页授权；任务标签已清理。
- 新会话自动调用验证通过：新会话（自然语言任务，不提及工具名）自动加载 `edge-research` Skill 并仅调用 `edge_bg_*` 后台工具（见 `verification/`）。

## 离线回归自检（在 `plugin/edge-bridge/` 目录）
```sh
NODE="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"
$NODE test/r57-selftest.mjs      # 21 checks（后台模式/权限/撤销/搜索可靠性）
$NODE test/r56-selftest.mjs      # 43 checks（R56 只读/恢复/审计）
$NODE test/phase2-selftest.mjs   # 65 checks
$NODE test/phase1-tools-selftest.mjs
$NODE test/phase1-selftest.mjs
$NODE test/verify-manifest.mjs   # 53 checks
$NODE test/check-asi.mjs
$NODE test/fetch-link-selftest.mjs
$NODE test/background-import.mjs
```
预期：全部退出码 0；`R57_SELFTEST_OK`、`R56_SELFTEST_OK`、`PHASE2_SELFTEST_OK` 等。

## 排障
- `connected=false`：检查 host 插件是否加载（`plugin_manager list_bundles`）、扩展是否重载为 0.2.1、控制页端口是否与 `edge_status.port` 一致并已 Connect。
- `backgroundModeEnabled=false`：宿主配置 `enableBackgroundMode` 未开启或插件未重载；检查 `cordis.patch.yml`。
- `BG_MODE_DISABLED`：用户未在控制页启用后台模式，或连接断开后需重新启用（不持久化）。
- 控制页不显示 R57 区：扩展仍是旧版本，请在 `edge://extensions` 重新加载扩展目录 `plugin/edge-bridge/extension`。
