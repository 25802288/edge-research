# R57 → 0.2.0 回滚入口

本目录保留 0.2.0（R56 试运行版）完整插件源码与配置：
- `edge-bridge/`：0.2.0 源码（含 extension/、lib/、test/、docs/）。
- `cordis.patch.yml.0.2.0`：0.2.0 试运行配置（allowedHosts 仅 example.com/example.org，enableRestore=false，无 background 配置）。

## 从 0.2.1 回滚到 0.2.0
1. 备份当前 0.2.1（如需保留）：`cp -R edge-bridge backup/r57-0.2.1-$(date +%Y%m%d-%H%M%S)`。
2. 用本目录源码覆盖：`cp -R rollback/r57-0.2.0/edge-bridge/. edge-bridge/`，并 `cp rollback/r57-0.2.0/cordis.patch.yml.0.2.0 edge-bridge/cordis.patch.yml`。
3. 重载 host：`plugin_manager set_bundle @local/dsh-edge-bridge` false→true。
4. 日常 Edge `edge://extensions` 重新加载 DSH Edge Bridge（0.2.0）；控制页 Port 填新端口 Connect（旧 token 可用）。
5. 验证 `edge_status`: extensionVersion=0.2.0、allowedHosts 仅两域、无 edge_bg_* 工具、restoreToolEnabled=false。
