# Edge Research 0.2.3 · 安装与首次启用

> 版本说明：本包为 Edge Research 0.2.3（build 20261226-r5；全公开域通配功能迭代）。安装本包的 Skill 后为 0.2.3 版本说明，底层 Edge Bridge 插件与扩展为 0.2.2，下文核对扩展版本 0.2.2 为预期值。

## 0. 前置条件
- macOS + DeepSeek Harness Desktop（DSH）+ 日常使用的 Microsoft Edge（默认用户 profile，已登录站点可用）。
- 节点运行时（仅测试/状态检查用）：`$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node`。
- 0.2.2 不新增浏览器权限：manifest 权限仍为 `alarms, debugger, sidePanel, storage, tabGroups, tabs`；`host_permissions=[]`；公开域放开由宿主与扩展内的范围校验实现，不申请 `<all_urls>`。

## 1. 安装 Skill（新会话自动路由的关键）
将能力包内 `skill/edge-research/SKILL.md` 安装到 DSH 技能库：
```sh
mkdir -p ~/.agents/skills/edge-research
cp skill/edge-research/SKILL.md ~/.agents/skills/edge-research/SKILL.md
```
或在 DSH 设置/技能库中导入该目录。安装后新会话的可用技能列表会出现 `edge-research`；其描述覆盖“用 Edge 搜索/检索新闻或官方文档/对比网页并附来源/读取已共享标签”等自然语言请求，模型会自动加载本技能，无需用户记忆工具名。

## 2. 安装/更新插件（现有运行入口）
- 本机运行入口：`~/.dsh/profiles/desktop/node_modules/@local/dsh-edge-bridge` 符号链接到当前使用的 `edge-bridge` 插件目录；**升级到 r5 时需把本包的 `plugin/edge-bridge/` 更新到该目录**（先备份旧目录，见 `docs/UNINSTALL-ROLLBACK.md`），并保持该入口不变。
- 可复用安装（新环境）：将 `plugin/edge-bridge/` 复制到目标目录，在 profile `package.json` 的 `dependencies` 添加 `"@local/dsh-edge-bridge": "link:<目标路径>/plugin/edge-bridge"`，并在 `dsh.profile.bundles` 加入 `@local/dsh-edge-bridge`，建立 node_modules 链接；或在 DSH 中通过 `plugin_manager install_bundle` 安装该本地路径。
- 重载 host：在 DSH 中执行 `plugin_manager({action:'set_bundle', target:'@local/dsh-edge-bridge', enabled:false})` 后再 `enabled:true`（`application=applied` 即生效）。若 DSH 提示需要重启，按提示重启。

## 3. 加载/重载 Edge 扩展
1. 打开日常 Edge → `edge://extensions/` → 开启开发人员模式。
2. 若首次：加载解压缩扩展 → 选择 `<目标路径>/plugin/edge-bridge/extension`；固定扩展 ID `ndhnmjglleinekooelcncoeoiboimiid`。
3. 若升级/重载（r5 必须）：找到 **DSH Edge Bridge — Phase 0 probe** → 点击「重新加载」；确认卡片显示版本 **0.2.2**。
4. 重载扩展会重新连接 host；若控制页显示未连接，按第 4 节重新 Connect。

## 4. 连接控制页并首次启用后台模式（必须用户亲自操作）
1. 打开 `chrome-extension://ndhnmjglleinekooelcncoeoiboimiid/sidepanel.html`（或点工具栏扩展图标）。
2. 调用 `edge_status` 获取 host 端口；控制页 Port 填该端口，Pairing code 留空（已有 token）或按提示配对 → 点击 **Connect**，看到 `CONNECTED`。
3. 在控制页向下滚动到「R57 · DSH 后台工作模式」：
   - r5 默认配置下公开域目录只有一项「所有公开网站（*，不含登录/账户/支付页）」，勾选它；登录域为空。
   - 若使用旧的显式域名配置，则按宿主下发的具体域名逐项勾选。
   - 由用户连续点击 **「启用 DSH 后台工作模式（仅本次会话）」** 两次（第一次按钮变为确认文字，第二次生效），看到「已启用」提示。**该启用按钮只能由用户亲自点击，模型/代理不得代点。**
4. 保持原前台标签不动即可开始自然语言任务。

## 5. 验证安装
- 调用 `edge_status`：`connected=true`、`extensionVersion=0.2.2`、`allowedHosts=["*"]`、`backgroundModeEnabled=true`、`backgroundPublicDomains=["*"]`、`backgroundLoginDomains=[]`、`restoreToolEnabled=false`、`backgroundActiveTasks=[]`。
- 控制页 `bgModeState` 显示 `enabled=true`，`allowedDomains=["*"]`，`allowedOps=[search,navigate,read,snapshot,close]`，`loginDomains=[]`。
- 在新会话输入自然语言任务（例如「用 Edge 检索几条今天关于 … 的公开报道，并附来源」，或原 IANA 示例），应自动加载 `edge-research` Skill 并仅调用 `edge_bg_*` 后台工具。
- 离线自检（在 `plugin/edge-bridge` 目录）：`node test/wildcard-selftest.mjs`、`node test/r57-selftest.mjs`、`node test/r56-selftest.mjs`、`node test/verify-manifest.mjs` 等。
