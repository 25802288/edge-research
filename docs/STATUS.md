# Edge Research 0.2.3 · 状态检查

> 版本说明：本能力包为 Edge Research 0.2.3（build 20261226-r5，全公开域通配功能迭代）；底层 Edge Bridge 插件与扩展为 0.2.2，下文核对 `extensionVersion=0.2.2` 为预期值。

## 运行状态检查（只读）
在 DSH 中安装 r5 后调用 `edge_status`，关注：
- `connected=true`；`extensionVersion=0.2.2`；`allowedHosts=["*"]`。
- `backgroundModeEnabled=true`；`backgroundPublicDomains=["*"]`；`backgroundLoginDomains=[]`。
- `restoreToolEnabled=false`；`backgroundActiveTasks=[]`（无残留任务授权/标签）。
- 控制页状态：`bgModeState` 显示 `enabled=true · allowedDomains=["*"] · allowedOps=[search,navigate,read,snapshot,close] · loginDomains=[] · activeTasks=0`；公开域目录只有「所有公开网站（*，不含登录/账户/支付页）」一项。

## 已验证状态
### r5 离线回归（2026-12-26，已执行）
- `test/verify-manifest.mjs`：PASS（56 checks）
- `test/r56-selftest.mjs`：PASS（43 checks）
- `test/r57-selftest.mjs`：PASS（21 checks；旧六域显式配置行为保持）
- `test/wildcard-selftest.mjs`：PASS（8 checks；通配配置下的控制页启用、后台任务、个人共享、敏感/本地/私有/端口/协议/直接扩展 RPC 绕过拒绝、host 二次校验与 edge-fetch 服务）
- 修改的 JS 文件均通过 `node --check`。
- 本机暂存包内完成的本次验证不包含：r5 的真实 Edge 扩展重载、真实网页盲测、其他旧测试（phase1/phase2/fetch-link 等）复跑，以及对真实运行端的安装验证；以 `verification/wildcard-public-web-20261226.json` 为准。

### 历史基线（2026-12-25，r1/r2 验收记录，r5 未重跑）
- host 0.2.1 / extension 0.2.1；当时 port 55092（r2 起 host 启动优先复用持久端口；以 edge_status 为准）；connected=true（2026-12-25 16:49 握手）。
- 用户日常 Edge 默认 profile；用户原 6 标签与前台标签未变；后台模式由用户亲自启用。
- 三次真实盲测通过：浙理工三条 AI/科研创新新闻；微软官方 Edge 扩展文档 API 对比；IANA 示例域名说明与 example.com/example.org 对比；模型仅调用 `edge_bg_*`，零 CUA/截图/键鼠/逐页授权；任务标签已清理。
- 新会话自动调用验证通过：新会话（自然语言任务，不提及工具名）自动加载 `edge-research` Skill 并仅调用 `edge_bg_*` 后台工具（见 `verification/`）。

## 离线回归自检（在 `plugin/edge-bridge/` 目录）
```sh
NODE="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"
$NODE test/wildcard-selftest.mjs  # 8 checks（r5 全公开域通配，必须 PASS）
$NODE test/r57-selftest.mjs       # 21 checks（后台模式/权限/撤销/搜索可靠性）
$NODE test/r56-selftest.mjs       # 43 checks（R56 只读/恢复/审计）
$NODE test/verify-manifest.mjs    # 56 checks（含通配安全边界）
$NODE test/phase2-selftest.mjs    # 65 checks（历史基线）
$NODE test/phase1-tools-selftest.mjs
$NODE test/phase1-selftest.mjs
$NODE test/check-asi.mjs
$NODE test/fetch-link-selftest.mjs
$NODE test/background-import.mjs
```
r5 已实际运行前四项与 `node --check`；其余为历史基线命令，未在 r5 重跑。预期这些测试全部退出码 0，关键输出 `R57_SELFTEST_OK`、`R56_SELFTEST_OK`、`WILDCARD_SELFTEST_OK` 等。

## 排障
- `connected=false`：检查 host 插件是否加载（`plugin_manager list_bundles`）、扩展是否重载为 0.2.2、控制页端口是否与 `edge_status.port` 一致并已 Connect。
- `backgroundModeEnabled=false`：宿主配置 `enableBackgroundMode` 未开启或插件未重载；检查 `cordis.patch.yml`。
- `BG_MODE_DISABLED`：用户未在控制页启用后台模式，或连接断开后需重新启用（不持久化）。
- 控制页不显示 R57 区或没有「所有公开网站」选项：扩展或 host 仍是旧版本，请重载扩展目录 `plugin/edge-bridge/extension` 与 host。
- 请求返回 `BG_SENSITIVE_TARGET_DENIED`：目标路径/查询命中敏感规则（login/account/payment/token 等），属预期拒绝，不是通配失效。
