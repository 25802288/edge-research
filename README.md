# Edge Research 0.2.3 能力包（build 20261226-r5）

Edge Research 是基于已验收的 Edge Bridge 封装的 DSH 能力包：用户用自然语言提出公开网页检索、对比或摘要需求时，新会话自动加载 edge-research Skill，通过日常已登录 Edge 的「DSH 后台工作模式」在后台创建不激活的「DSH 工作区」任务标签，完成搜索、导航、正文/快照读取、来源核验、停止与清理，无需逐页共享。

- 版本：Edge Research 0.2.3（build 20261226-r5；底层 host/extension 0.2.2）
- 状态：0.2.1 已通过三次真实日常 Edge 盲测并正式结项。20261225-r2 同步端口持久化复用补丁（`lib/bridge-server.js` 优先复用 `~/.dsh/cache/dsh-edge-bridge/server.json` 上次端口，8 次重试后回退随机端口），避免 DSH 重启后 host 端口变化导致 Edge 扩展旧 probePort 长期 disconnected；扩展后台 alarm 会自动按原端口重连。20261225-r3 为文档修订（收录《Edge桥端口自动对齐迭代记录-20261225.md》）。20261225-r4 为按版本规则补升能力包版本号（0.2.1 → 0.2.2）的封装修订。**20261226-r5 为功能迭代**：将公开检索与个人共享的默认范围由六域放开为任意公开 HTTP(S) 网站（`allowedHosts: ['*']`、`backgroundPublicDomains: ['*']`），同步升底层 Edge Bridge 插件与扩展为 0.2.2；登录/账户/支付类页面、localhost、IP、私有后缀、非 80/443 端口及 URL userinfo 继续由宿主与扩展双层拦截，`backgroundLoginDomains` 仍为空。
- 扩展 ID：ndhnmjglleinekooelcncoeoiboimiid
- 当前运行入口（沿用；升级 r5 后需重载 host 与扩展）：`~/.dsh/profiles/desktop/node_modules/@local/dsh-edge-bridge` → 本机运行部署目录（安装见 `docs/INSTALL.md`；实际版本以 `edge_status` 为准）
- 源码/交付归档：原交付环境位于 `ROOT/06-Workspace工作区/edge-browser-integration/edge-bridge` 与 `ROOT/08-Outputs成果文件/Edge Research 0.2.1/`（目录名沿用；`ROOT` 代指工作根目录；本仓库已包含完整包内容）

## 包内结构
| 路径 | 内容 |
|---|---|
| plugin/edge-bridge/ | Edge Bridge 0.2.2 插件完整源码（在 0.2.1 稳定版与 r2 端口复用补丁基础上，新增 r5 全公开域通配；index.js、lib/、cordis.patch.yml、package.json、test/、docs/、vendor/）；extension/ 为 Edge MV3 扩展（0.2.2） |
| skill/edge-research/SKILL.md | DSH 兼容 Skill：自然语言路由、后台搜索、正文/快照提取、来源核验、停止与清理 |
| docs/INSTALL.md | 安装与首次启用（Skill、插件、扩展、控制页） |
| docs/CONFIGURATION.md | 配置项、权限边界、上限与安全机制 |
| docs/USAGE.md | 自然语言调用示例、内部工具流程、错误处理 |
| docs/STATUS.md | 状态检查、回归测试、当前已验证状态 |
| docs/UNINSTALL-ROLLBACK.md | 卸载与 0.2.0 回滚说明 |
| docs/SECURITY.md | 安全边界与打包排除项 |
| docs/CHANGELOG.md | 版本变更与验收摘要 |
| docs/Edge桥端口自动对齐迭代记录-20261225.md | 2026-12-25 端口自动对齐迭代记录（根因、改动、验证与生效条件） |
| docs/Edge公开域通配迭代记录-20261226.md | 2026-12-26 全公开域通配迭代记录（范围、改动、验证与安全边界） |
| verification/ | 验证证据（Skill 自动加载、端口复用单元测试、r5 通配回归等；仓库版不含完整会话 transcript） |
| rollback/r57-0.2.0/ | 0.2.0 完整回滚源码、配置与 ROLLBACK.md |
| REVISION | 构建修订号：20261226-r5 |
| CHECKSUMS.sha256 | 全包 SHA-256 校验清单（shasum -a 256 -c CHECKSUMS.sha256 验证） |
| manifest.json | 组件清单（含组件路径、版本、build、校验项与排除项） |

## 全公开域通配说明（build 20261226-r5 引入）
- 默认配置：`allowedHosts: ['*']`（个人只读共享范围）与 `backgroundPublicDomains: ['*']`（后台公开检索范围）；`backgroundLoginDomains: []`。
- 允许：任意公开域名及其子域的 HTTP/HTTPS 页面（端口仅 80/443）；旧的显式域名白名单配置仍然兼容。
- 继续拦截：localhost、IP 字面量、单标签主机名与常见私有/内网后缀（`.local`、`.localhost`、`.internal`、`.lan`、`.corp`、`.private` 等）；URL userinfo；非 HTTP(S) 协议与非 80/443 端口；login/signin/account/users/profile/settings/billing/payment/oauth/auth/sso/admin 等路径，以及 token/password/session/signature/secret/code 等敏感查询键；页面侧 `BG_SAFETY_EXPR` 安全闸继续生效。
- 仍需用户在控制页对每次会话显式两步启用后台模式；任务授权、所有权、数量/TTL 上限与停止清理规则不变；未新增任何浏览器权限（`host_permissions=[]`）。
- r5 离线验证：`node --check` 8 个修改 JS 全部通过；`verify-manifest.mjs` PASS（56 checks）、`r56-selftest.mjs` PASS（43 checks）、`r57-selftest.mjs` PASS（21 checks，旧六域显式配置兼容）、`wildcard-selftest.mjs` PASS（8 checks）。证据见 `verification/wildcard-public-web-20261226.json` 与 `docs/STATUS.md`。真实 Edge 扩展重载、真实网页盲测与旧基线测试（phase1/phase2/fetch-link 等）未在 r5 重跑。

## 端口自动复用说明（build 20261225-r2 引入，r3/r4/r5 沿用）
- 旧行为：host 每次启动绑定随机端口，DSH 重启后端口变化，Edge 扩展仍用存储的旧 probePort，导致 disconnected。
- 新行为：未显式配置端口时，host 读取 ~/.dsh/cache/dsh-edge-bridge/server.json 中的上次端口并优先绑定（8 次重试，间隔 250ms）；仅在持久端口仍不可用时回退临时随机端口。扩展后台 alarm 按保存的 probePort 自动重连；该补丁自下次 DSH 重启加载后生效。
- 2026-12-25 基线实测：手动对齐端口 55092 后 connected=true、extensionVersion=0.2.1；隔离单元测试首次端口 50009 保存并在重启后复用（reused=true）。

## 校验
进入包目录后执行：

```sh
shasum -a 256 -c CHECKSUMS.sha256
```

## GitHub 仓库

- 仓库：<https://github.com/25802288/edge-research>
- 当前 build：`20261226-r5`（能力包版本 `0.2.3`），标签：`v0.2.3-r5`
- 旧版 r4：标签 `v0.2.2-r4`（能力包 0.2.2，版本补升封装修订）
- 旧版 r3：标签 `v0.2.1-r3`（0.2.1 build `20261225-r3`，含端口对齐迭代记录文档）
- 旧版 r2：标签 `v0.2.1-r2`（含端口复用补丁；不含 r3 的迭代记录文档）
- 旧版 r1：标签 `v0.2.1`（保留用于对照或回滚；不含 r2 的端口复用补丁）
- 克隆：

```sh
git clone https://github.com/25802288/edge-research.git
cd edge-research
shasum -a 256 -c CHECKSUMS.sha256
```

本仓库是 0.2.3 build `20261226-r5` 交付包的 GitHub 版，与原交付包有三处差异：① 文档中的本机绝对路径已脱敏为 `$HOME`、`/path/to/...` 等通用写法；② `verification/` 保留验证结论 JSON（含 `edge-bridge-port-reuse-20261225.json`、`wildcard-public-web-20261226.json`），不含完整会话 transcript；③ `CHECKSUMS.sha256` 按本仓库内容重算（含 `.gitignore`，不包含自身）。其余插件源码、Skill、docs、rollback 与 r5 交付包一致；`manifest.json` 与交付包一致（随 r5 更新版本、build 与 revision 元数据）。

原交付目录中的版本化 ZIP 为 `edge-research-0.2.3-20261226-r5.zip`（不随仓库分发）。
