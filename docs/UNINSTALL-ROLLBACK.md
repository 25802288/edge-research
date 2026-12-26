# Edge Research 0.2.3 · 卸载与回滚

## 1. 仅停用后台模式（保留安装）
在 DSH Edge Bridge 控制页点击「一键停止后台模式并撤销全部任务」；或在任务内调用 `edge_bg_stop_task`。后台模式不持久化，断开/重载后自动回到关闭状态。

## 2. 卸载 Skill
```sh
rm -rf ~/.agents/skills/edge-research
```
或在 DSH 技能库/设置中移除 `edge-research`。移除后新会话不再自动路由到 Edge Research（插件与扩展仍可手动调用）。

## 3. 停用插件与扩展
- 插件：在 DSH 中 `plugin_manager({action:'set_bundle', target:'@local/dsh-edge-bridge', enabled:false})`；需要彻底卸载时从 profile `package.json` 的 dependencies/bundles 移除并删除 node_modules 链接（先备份 profile 配置）。
- 扩展：Edge `edge://extensions/` → DSH Edge Bridge → 移除；或在控制页点击 Stop/Revoke。
- 以上不会删除用户收藏夹、设置或浏览器数据；如需回滚，请保留本包与回滚目录。

## 4. 回滚到 0.2.0（R56 试运行版）
本包 `rollback/r57-0.2.0/` 含 0.2.0 完整源码、`cordis.patch.yml.0.2.0` 与 `ROLLBACK.md`：
1. 备份当前 0.2.2 插件：`cp -R edge-bridge backup/r57-0.2.2-$(date +%Y%m%d-%H%M%S)`。
2. `cp -R rollback/r57-0.2.0/edge-bridge/. edge-bridge/` 并 `cp rollback/r57-0.2.0/cordis.patch.yml.0.2.0 edge-bridge/cordis.patch.yml`（恢复 0.2.0 源码与配置；`allowedHosts` 两域、`enableRestore=false`、无后台模式）。
3. 重载 host：`plugin_manager set_bundle @local/dsh-edge-bridge` false→true。
4. 日常 Edge `edge://extensions` 重新加载 DSH Edge Bridge（0.2.0）；控制页 Port 填新端口 Connect。
5. 验证 `edge_status`：`extensionVersion=0.2.0`、`allowedHosts` 两域、无 `edge_bg_*` 工具、`restoreToolEnabled=false`。
6. Skill 可选移除（第 2 节）；保留 0.2.0 回滚入口与备份。

## 5. 回滚到上一版 r4（Edge Research 0.2.2 / Edge Bridge 0.2.1，六域限制）
1. 先备份当前 r5 的插件目录与 Edge 扩展目录；并保留本包 r5 目录。
2. 从 GitHub 仓库 <https://github.com/25802288/edge-research> 的 tag `v0.2.2-r4` 下载源码包（或使用本地留档的 `edge-research-0.2.2-20261225-r4.zip`）。
3. 用 r4 的 `plugin/edge-bridge/` 覆盖运行中的插件目录、用 r4 的 `plugin/edge-bridge/extension/` 覆盖扩展目录；把 r4 的 `skill/edge-research/SKILL.md` 覆盖回本机 Skill。
4. 重载 host 与 Edge 扩展，重新 Connect 并在控制页按 r4 的六域配置勾选启用。验证 `extensionVersion=0.2.1`、`allowedHosts=["example.com","example.org"]`、`backgroundPublicDomains` 为六域。
5. 该回滚恢复旧的六域限制，仅用于需要临时收回全公开域能力时；回滚完成后按团队规则重新验证。

## 6. 部署前备份说明
此前本机试部署备份位于工作区 `deployment-backup-r57-20261225-0105/`（含 host token 与 Edge 扩展本地存储，属敏感本地数据，不包含在可分发 ZIP 中）。r5 首次安装前请自行把旧插件、扩展目录与本机 Skill 备份到包外。
