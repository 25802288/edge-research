# Edge Research 0.2.3 · 安全边界与排除项

- 公开检索范围（r5 默认配置）：任意公开 HTTP(S) 域名及其子域（`allowedHosts: ['*']`、`backgroundPublicDomains: ['*']`，端口仅 80/443）。旧的显式域名白名单仍可配置并兼容。
- `'*'` 不是无限制放行：继续拒绝 `localhost`、IP 字面量（IPv4/IPv6）、单标签主机名、私有/内网后缀（`.local`、`.localhost`、`.localdomain`、`.internal`、`.intranet`、`.lan`、`.home`、`.arpa`、`.corp`、`.private`）、URL userinfo、非 HTTP(S) 协议与非 80/443 端口。
- 登录域本轮为空（`backgroundLoginDomains=[]`），不实施登录状态读取及敏感页面操作；`BG_SENSITIVE_PATH_RE`/`BG_SENSITIVE_QUERY_KEYS` 与 `BG_SAFETY_EXPR` 继续拒绝登录/账户/私密/密码/支付类路径与查询，不提取个人登录信息。
- 不读取密码、Cookie、Token、付款信息、InPrivate 或浏览器内部页面；不提供通用任意脚本接口；不修改收藏夹/设置/登录态。
- 任务授权双层绑定（宿主+扩展）且默认关闭；控制页显式两步启用（不持久化）；用户勾选范围∩宿主配置为上限，模型不能扩大；重配先撤销旧任务；跨任务/跨标签所有权拒绝。
- 请求前拦截（Fetch.requestPaused）与导航完成绑定（navToken+frameNavigated+loadEventFired）；越界/敏感/重定向拒绝；冻结/丢弃仅任务标签有界后台 reload，不激活/不抢焦点。
- 停止/取消/断连/到期立即撤销任务授权并确认关闭任务标签；`failedTabs` 如实返回；无虚假关闭成功。
- 任务/标签数量上限（2 任务、3 标签/任务）与 TTL 上限（默认 10 分钟、最大 30 分钟）。
- 零 CUA/截图/键鼠：后台任务执行仅原生 `edge_bg_*` 工具；不静默回退截图/CUA。

## 打包排除项
能力包不含：登录信息、Cookie、配对码、Token、host-state、Edge 扩展本地存储、个人浏览器 profile/数据、部署前本地备份（deployment-backup*）、会话文件、模型凭据。`CHECKSUMS.sha256` 覆盖包内全部文件；如校验失败请勿使用。
