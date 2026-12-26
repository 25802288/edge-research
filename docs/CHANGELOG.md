# Changelog · Edge Research

## 0.2.3 build 20261226-r5（2026-12-26 全公开域通配功能迭代）
- 能力包版本号 0.2.2 → 0.2.3；底层 Edge Bridge 插件与扩展 0.2.1 → 0.2.2（`plugin/edge-bridge/package.json`、`extension/manifest.json`）。构建修订号 `20261226-r5`。
- 按用户确认的「所有公开网站」档位：默认配置 `allowedHosts: ['*']`、`backgroundPublicDomains: ['*']`，`backgroundLoginDomains: []`。后台公开检索与个人只读共享均支持任意公开 HTTP(S) 域名及子域（端口仅 80/443），不再限于六域；旧的显式域名列表配置继续兼容。
- `'*'` 继续拒绝：localhost、IP 字面量、单标签主机名、私有/内网后缀（`.local`、`.localhost`、`.localdomain`、`.internal`、`.intranet`、`.lan`、`.home`、`.arpa`、`.corp`、`.private`）、URL userinfo、非 HTTP(S) 协议与非 80/443 端口；login/account/payment 等敏感路径与 token/password/session 等敏感查询键、`BG_SAFETY_EXPR` 页面安全闸均保留。
- 改动：`lib/allowlist.js` 新增 `isPublicHost` / `sensitiveTargetReason` / `urlAllowedInScope`；`lib/config.js`、`lib/fetch-service.js`、`lib/tools.js` 接入通配范围；`extension/background.js` 的个人共享与后台模式双层校验、敏感检查同步；`extension/sidepanel.js` / `sidepanel.html` 增加「所有公开网站」选项与提示；`cordis.patch.yml` 默认配置改为 `['*']`；`test/verify-manifest.mjs` 更新并新增 `test/wildcard-selftest.mjs`。不新增浏览器权限，`host_permissions=[]`。
- r5 离线验证：`node --check` 通过；`verify-manifest.mjs` 56 checks PASS；`r56-selftest.mjs` 43 checks PASS；`r57-selftest.mjs` 21 checks PASS；`wildcard-selftest.mjs` 8 checks PASS（含宿主+扩展双层拒绝、直连扩展 RPC 防绕过、host 二次校验、edge-fetch 服务）。未重跑真实 Edge 扩展重载/真实网页盲测；安装验证见 `docs/STATUS.md`。
- 打包：`CHECKSUMS.sha256` 重建，ZIP `edge-research-0.2.3-20261226-r5.zip` 重新打包并做解包校验；旧版本（r4/r3/r2/r1）保留。

## 0.2.2 build 20261225-r4（2026-12-25 版本补升封装）
- 按已确定的新版本规则，将能力包版本号由 0.2.1 补升为 0.2.2；本次为封装修订，不是功能迭代。
- 同步更新能力包 README、VERSION、manifest、docs 标题与 Skill 版本说明到 0.2.2 / build 20261225-r4；`CHECKSUMS.sha256` 重建。
- 无功能与代码变更：底层 Edge Bridge 插件与扩展继续为 0.2.1（`plugin/edge-bridge/package.json`、`extension/manifest.json` 未改），`edge_status.extensionVersion` 仍为 0.2.1；回滚目录、验证证据与既有验收结论保留。

## 0.2.1 build 20261225-r3（2026-12-25 文档修订）
- 收录 `docs/Edge桥端口自动对齐迭代记录-20261225.md`：记录端口随机漂移根因、`lib/bridge-server.js` 持久端口复用改动（`readPersistedPort()`/`listenOn()`，8 次 ×250ms 重试后回退）、`node --check` 与隔离 `stateDir` 复用测试（50009→50009）、需重启 DSH 生效及旧端口被占超 2 秒回退随机端口的限制。
- 本版无代码变更：插件、扩展、Skill、回滚目录与 r2 一致；版本号仍为 0.2.1（build 20261225-r3）。

## 0.2.1 build 20261225-r2（2026-12-25 重新封装）
- 同步 Edge Bridge 0.2.1 端口持久化复用迭代：lib/bridge-server.js 新增 readPersistedPort() / listenOn()；start() 未显式配置端口时优先绑定 ~/.dsh/cache/dsh-edge-bridge/server.json 中上次端口（8 次 x 250ms 重试），仅在仍不可用时回退随机端口。解决 DSH 重启后 host 端口变化、Edge 扩展旧 probePort 长期 disconnected 的问题；扩展后台 alarm 自动按原端口重连，无需人工点击控制页或共享页面。
- 同步范围：活跃源码 edge-bridge/ -> 本包 plugin/edge-bridge/（扩展源码未改，扩展 ID 与安全边界不变）。
- 校验：内置 Node --check 通过；隔离 stateDir 单元测试 p1=p2=50009（reused=true）；全包 CHECKSUMS.sha256 与 manifest.json 重建；包说明、组件清单、REVISION 同步。
- 版本号保持 Edge Research 0.2.1（build 20261225-r2）；原 0.2.1 功能、验收记录与回滚目录保留。

## 0.2.1（Edge Bridge 0.2.1 稳定版 / Edge Research 0.2.1，2026-12-25）
- 新增「DSH 后台工作模式」（用户控制页显式两步启用、仅本次会话不持久化）：`edge_bg_start_task/create_tab/search/visit/read/snapshot/close_tab/stop_task/list_tabs` 共 9 个原生后台工具；默认仍 11 工具（`enableBackgroundMode=false` 时不注册）。
- 任务授权与标签所有权双层绑定；不激活标签、不枚举个人标签、个人标签隔离；公开域六域与登录域分离（登录域本轮空）。
- 真实权限边界：敏感路径/查询键、DOM 安全闸、Fetch.requestPaused 请求前拦截、navToken 导航完成绑定、跨域/重定向重校验、任务范围=配置∩用户勾选、重配撤销、跨任务/策略拒绝。
- 撤销即时生效：task epoch/cancelled/abortPromise/expiryTimer、bgGuard/bgRace、同步失效+await 确认关闭、迟到 create/group 清理、返回前复核、BG_CLOSE_NOT_CONFIRMED。
- 搜索可靠性：Bing 结果区标题提取、/ck/a 跟踪 URL 解析、allowed 标记、BG_SEARCH_NO_RESULTS/BG_NAV_NOT_CONFIRMED；上限 2 任务/3 标签/TTL。
- 离线全量回归通过（r57 21、r56 43、phase2 65、verify 53、fetch 32、phase1 11、phase1-tools 11+12、background-import、check-asi 0）；隔离真机多网页证明通过。
- 受控试部署到用户日常已登录 Edge 并通过三次真实 DSH 模型盲测（浙理工三条新闻、微软官方 Edge 扩展 API 对比、IANA example.com/org 对比）；保留 0.2.1 正式结项。
- Edge Research 能力包：新增 DSH 兼容 `edge-research` Skill（自然语言路由/搜索/读取/来源核验/停止清理）、安装配置使用状态卸载回滚文档、校验清单与版本化 ZIP；不改底层业务代码与现有运行入口。

## 0.2.0 / R56（历史）
- R56 原生只读收口、隔离真机验收、受控试部署与 B5 验证通过；保留报告 58/59/61/63。
