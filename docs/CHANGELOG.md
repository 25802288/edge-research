# Changelog · Edge Research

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

