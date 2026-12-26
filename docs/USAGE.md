# Edge Research 0.2.3 · 调用示例与流程

## 自然语言示例（用户无需记忆工具名）
1. 「用 Edge 检索几条今天关于 … 的公开报道，返回标题、日期、摘要和来源链接。」
2. 「检索浙江理工大学官网近期关于人工智能与科研创新的三条新闻，返回日期、摘要和官方链接。」
3. 「在微软官方 Edge 扩展开发文档中对比相关 API 并附来源。」
4. 「读取我在 Edge 中已授权共享的那个标签页正文并总结。」（走 R56 显式共享工具链）
5. 「帮我查一下 IANA 关于示例域名的官方说明，并对比 example.com 和 example.org 的正文与链接。」（历史验收示例，仍可用）

> 从 r5 起，公开检索不再局限于原六个示例域；任意公开 HTTP(S) 网站均可搜索、访问与读取，登录/账户/支付类页面及本地/私有地址仍会被拒绝。

## 模型内部自动流程（edge-research Skill）
1. `edge_status`：确认 `connected=true`、`backgroundModeEnabled=true`；若未启用请用户在控制页亲自启用，不代点。
2. `edge_bg_start_task({purpose})` → `taskId`、scope、expiresAt。
3. `edge_bg_search({taskId, query})` → 读取 `results`（title/url/snippet/allowed）与 `links`；只访问 `allowed:true` 的结果；复用返回的 `tabId`（每任务最多 3 标签）。
4. `edge_bg_visit({taskId, tabId, url})` → 仅允许当前任务范围内的公开 http(s) URL；需要新页时 `edge_bg_create_tab({taskId})`。
5. `edge_bg_read({taskId, tabId})` 取标题/URL/正文/链接；`edge_bg_snapshot({taskId, tabId})` 取结构化元素。
6. 来源核验：仅基于实际读取正文作答并附官方 URL；区分搜索摘要与正文；新闻给标题/日期/摘要/官方链接；无法核实如实说明。
7. 结束（成功或失败）必须 `edge_bg_stop_task({taskId})` 撤销授权并关闭任务标签；确认 `stopped:true`、`failedTabs:[]`。

## 工具一览（仅 enableBackgroundMode=true 注册，共 9 个 edge_bg_*）
| 工具 | 作用 |
|---|---|
| edge_bg_start_task | 创建任务授权（scope 来自用户启用范围∩宿主配置） |
| edge_bg_create_tab | 创建不激活任务标签（DSH 工作区组，about:blank） |
| edge_bg_search | 在任务标签内用 Bing 搜索并返回带标题结果（解析 /ck/a 跟踪 URL，allowed 标记） |
| edge_bg_visit | 导航到允许 URL（跨域重校验、Fetch 守卫） |
| edge_bg_read | 原生 DOM 读取正文/链接 |
| edge_bg_snapshot | 结构化快照（元素/链接） |
| edge_bg_close_tab | 关闭拥有的任务标签 |
| edge_bg_stop_task | 停止任务、撤销全部租约并关闭任务标签 |
| edge_bg_list_tabs | 仅列出本任务拥有的标签 |

## 常见错误处理
- `NOT_CONNECTED`：桥接断开，报告并停止。
- `BG_MODE_DISABLED`：后台模式未启用/已断开；请用户到控制页亲自两步启用。
- `BG_NAV_TARGET_DENIED` / `BG_SENSITIVE_TARGET_DENIED` / `BG_REDIRECT_DENIED`：目标越界（本地/私有地址、IP、异常端口等）或敏感，改用允许的公开 URL，不绕过。
- `BG_SENSITIVE_PAGE`：页面要求登录/账户页，停止读取，不提取个人登录信息。
- `BG_NAV_NOT_CONFIRMED` / `BG_TAB_NOT_READY`：本次导航未确认完成，不使用旧页面内容，可重试或改访问其他公开 URL。
- `BG_SEARCH_NO_RESULTS`：未提取到带标题搜索结果，不把页面文本当结果；换查询词或用 `edge_bg_create_tab`+`edge_bg_visit` 直接访问已知 URL。
- `BG_TASK_LIMIT` / `BG_TAB_LIMIT` / `BG_TASK_EXPIRED`：先停止已有任务/关闭多余标签或重新 start_task。
- `BG_DEBUGGER_UNAVAILABLE` / `PRIVATE_TAB` / `TAB_CLOSED`：失败关闭，报告原因，不回退截图/CUA。

## 个人已共享标签页（R56）
`edge_status → edge_tabs → edge_read / edge_snapshot`；只读用户显式共享的标签；r5 下任意公开 HTTP(S) 主机均可共享（敏感页面仍被拒绝）；`TAB_FROZEN` / `TAB_DISCARDED` 请用户在控制页「恢复并切换」并重新只读共享，重共享后最多重试一次；不得自动激活/刷新/截图/CUA。
