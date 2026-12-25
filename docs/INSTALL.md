# Edge Research 0.2.2 · 安装与首次启用

> 版本说明：本包为 Edge Research 0.2.2（build 20261225-r4；封装版本补升）；安装本包的 Skill 后为 0.2.2 版本说明，底层 Edge Bridge 插件与扩展仍为 0.2.1，下文核对扩展版本 0.2.1 为预期值。

## 0. 前置条件
- macOS + DeepSeek Harness Desktop（DSH）+ 日常使用的 Microsoft Edge（默认用户 profile，已登录站点可用）。
- 节点运行时（仅测试/状态检查用）：`$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node`。
- 0.2.1 不新增浏览器权限：manifest 权限仍为 `alarms, debugger, sidePanel, storage, tabGroups, tabs`；`host_permissions=[]`。

## 1. 安装 Skill（新会话自动路由的关键）
将能力包内 `skill/edge-research/SKILL.md` 安装到 DSH 技能库：
```sh
mkdir -p ~/.agents/skills/edge-research
cp skill/edge-research/SKILL.md ~/.agents/skills/edge-research/SKILL.md
```
或在 DSH 设置/技能库中导入该目录（也可使用 `skill_manage` 创建）。安装后新会话的可用技能列表会出现 `edge-research`；其描述覆盖“用 Edge 搜索/检索新闻或官方文档/对比网页并附来源/读取已共享标签”等自然语言请求，模型会自动加载本技能，无需用户记忆工具名。

## 2. 安装/保留插件（现有运行入口）
- 本机已验收入口：`~/.dsh/profiles/desktop/node_modules/@local/dsh-edge-bridge` 符号链接到工作区 `edge-bridge/`；**保留该入口不变**。
- 可复用安装（新环境）：将 `plugin/edge-bridge/` 复制到目标目录，在 profile `package.json` 的 `dependencies` 添加 `"@local/dsh-edge-bridge": "link:<目标路径>/plugin/edge-bridge"`，并在 `dsh.profile.bundles` 加入 `@local/dsh-edge-bridge`，建立 node_modules 链接；或在 DSH 中通过 `plugin_manager install_bundle` 安装该本地路径。
- 重载 host：在 DSH 中执行 `plugin_manager({action:'set_bundle', target:'@local/dsh-edge-bridge', enabled:false})` 后再 `enabled:true`（`application=applied` 即生效）。

## 3. 加载/重载 Edge 扩展
1. 打开日常 Edge → `edge://extensions/` → 开启开发人员模式。
2. 若首次：加载解压缩扩展 → 选择 `<目标路径>/plugin/edge-bridge/extension`；固定扩展 ID `ndhnmjglleinekooelcncoeoiboimiid`。
3. 若升级/重载：找到 **DSH Edge Bridge — Phase 0 probe** → 点击「重新加载」；确认卡片显示版本 **0.2.1**。

## 4. 连接控制页并首次启用后台模式（必须用户亲自操作）
1. 打开 `chrome-extension://ndhnmjglleinekooelcncoeoiboimiid/sidepanel.html`（或点工具栏扩展图标）。
2. 调用 `edge_status` 获取 host 端口；控制页 Port 填该端口，Pairing code 留空（已有 token）或按提示配对 → 点击 **Connect**，看到 `CONNECTED`。
3. 在控制页向下滚动到「R57 · DSH 后台工作模式」：确认六个公开域已勾选（`bing.com`、`example.com`、`example.org`、`iana.org`、`zstu.edu.cn`、`learn.microsoft.com`），登录域为空；由用户连续点击 **「启用 DSH 后台工作模式（仅本次会话）」** 两次（第一次按钮变为确认文字，第二次生效），看到「已启用」提示。**该启用按钮只能由用户亲自点击，模型/代理不得代点。**
4. 保持原前台标签不动即可开始自然语言任务。

## 5. 验证安装
- 调用 `edge_status`：`connected=true`、`extensionVersion=0.2.1`、`allowedHosts=["example.com","example.org"]`、`backgroundModeEnabled=true`、`backgroundPublicDomains` 六域、`backgroundLoginDomains=[]`、`restoreToolEnabled=false`、`backgroundActiveTasks=[]`。
- 控制页 `bgModeState` 显示 `enabled=true`，`allowedDomains` 六域，`allowedOps=[search,navigate,read,snapshot,close]`，`loginDomains=[]`。
- 在新会话输入自然语言任务（例如「帮我查一下 IANA 关于示例域名的官方说明，并对比 example.com 和 example.org 的正文与链接，附来源」），应自动加载 `edge-research` Skill 并仅调用 `edge_bg_*` 后台工具。
- 离线自检（在 `plugin/edge-bridge` 目录）：`node test/r57-selftest.mjs`、`node test/r56-selftest.mjs` 等。
