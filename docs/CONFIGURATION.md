# Edge Research 0.2.3 · 配置与安全边界

## 1. 插件配置（`plugin/edge-bridge/cordis.patch.yml`）
```yaml
allowedHosts:                     # R56 个人共享白名单（独立于后台公开域）
  - '*'                           # '*' = 任意公开 HTTP(S) 网站
enableRestore: false              # R56 恢复候选默认关闭
enableBackgroundMode: true        # R57 后台工作模式（仅 true 时注册 9 个 edge_bg_*）
backgroundPublicDomains:
  - '*'                           # 任意公开 HTTP(S) 网站；也可配置显式域名列表
backgroundLoginDomains: []        # 本轮登录域留空
backgroundAllowedOps: [search, navigate, read, snapshot, close]
backgroundTaskTtlMs: 600000       # 任务 TTL 默认 10 分钟（最大 30 分钟）
backgroundNavWaitMs: 12000        # 导航确认等待上限
```
其他项：`port: 0`（默认 0 表示优先复用 ~/.dsh/cache/dsh-edge-bridge/server.json 上次端口；无历史或占用重试失败后回退随机 loopback 端口；显式正整数固定该端口）、`maxSnapshotChars: 20000`、`approvalTimeoutMs: 60000`、`readLoadWaitMs: 3000`、`restoreExecTimeoutMs: 15000`。
- 修改配置后需 `plugin_manager set_bundle` false→true 重载 host；扩展无需重载（catalog 随 hello_ok 下发）。
- `allowedHosts`（个人共享）与 `backgroundPublicDomains`（后台公开检索）是两套独立范围；两者在 r5 默认均为 `['*']`。旧的显式域名列表配置仍然兼容；`backgroundLoginDomains` 仍为空，不读取登录状态/敏感页面。
- `'*'` 只接受公开 HTTP(S) 域名（含子域）；`localhost`、IP、单标签主机名、私有/内网后缀、userinfo、非 80/443 端口及敏感路径/查询键仍被拒绝（见下文）。

## 2. 权限模型（宿主 + 扩展双层）
- **用户显式启用**：控制页 `bgmode/enable`（仅扩展页面可发，需 `confirm:true`，仅本次会话、不持久化）；公开域只能从宿主下发的 catalog 勾选——catalog 为 `['*']` 时只可勾选「所有公开网站」，catalog 为显式列表时逐项勾选；WS/模型不可调用 `bgmode/enable`。
- **任务授权**：`edge_bg_start_task` 仅接受 purpose；宿主生成 taskId，扩展校验请求域/操作 ⊆ 用户启用范围且非登录域，签发绑定 `taskId + hostSessionId + allowedDomains + allowedOps + expiresAt` 的授权；模型参数不能扩大范围。
- **标签所有权**：任务标签仅由 `chrome.tabs.create({active:false})` 创建，归入「DSH 工作区」标签组；`bgTabs` 记录 tabId→taskId/hostSessionId/taskEpoch；每个 `edge_bg_*` 校验任务授权 + 所有权。后台实现不调用 `chrome.tabs.query`、不激活标签、不抢焦点。
- **个人标签隔离**：个人标签不可被后台工具读取/导航/关闭（`BG_TAB_NOT_OWNED`）；后台任务标签不出现在 R56 个人共享候选，也不能被 `lease/add` 占用（`BG_TAB_OWNED`）；个人标签仍走 R56 显式只读共享。r5 下个人共享也按公开域范围校验（`'*'` 时任意公开 HTTP(S) 主机；敏感页面仍被拒绝）。
- **跨域/重定向**：仅 http/https，拒绝 localhost/IP/私有后缀/userinfo/非 80/443 端口；显式白名单时 host 必须等于允许域或以 `.允许域` 结尾；`'*'` 时 host 必须通过公开域名检查（排除本地、私有与单标签名）；导航目标宿主+扩展双侧校验；`Fetch.requestPaused(Document/Request)` 在请求发出前拦截越权文档请求，重定向/最终 URL 越界关闭任务标签并失败。
- **敏感页面**：`BG_SENSITIVE_PATH_RE` + `BG_SENSITIVE_QUERY_KEYS` 拒绝 login/signin/account/users/profile/settings/password/billing/payment/oauth/auth/sso/admin/my 等路径及 token/auth/session/signature/secret/code 等查询键；读取前 `BG_SAFETY_EXPR` 检测 password 输入框/登录标题，命中返回 `BG_SENSITIVE_PAGE` 且不返回正文。不读取密码/Cookie/Token/支付信息/InPrivate/浏览器内部页面。
- **生命周期**：冻结/丢弃仅对拥有的任务标签做有界后台 reload（最多 2 次，每次 ≤6s），失败 `BG_TAB_NOT_READY`；不自动激活/不抢焦点。
- **撤销与上限**：`edge_bg_stop_task` / 控制页一键停止 / 到期 / 断连/Stop/Revoke 均立即撤销任务授权并确认关闭任务标签（`closedTabs/failedTabs` 如实返回）；最多 2 个并发任务、每任务最多 3 个标签、TTL 默认 10 分钟最大 30 分钟；过期主动回收。

## 3. 浏览器权限
manifest 权限不变：`alarms, debugger, sidePanel, storage, tabGroups, tabs`；`host_permissions=[]`。不新增权限、不修改模型凭据。

## 4. 独立 Playwright/Edge 后端
旧独立 Playwright/Edge 仅保留为可选公开检索隔离后端，不是本能力包主方案；不复制个人配置、不打开个人浏览器远程调试端口。
