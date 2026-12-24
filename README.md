# Edge Research 0.2.1 能力包

Edge Research 是基于已验收的 **Edge Bridge 0.2.1 稳定版** 封装的 DSH 能力包：用户用自然语言提出公开网页检索/对比/摘要需求时，新会话会自动加载 `edge-research` Skill，通过日常已登录 Edge 的「DSH 后台工作模式」在后台创建不激活的「DSH 工作区」任务标签，完成搜索 → 导航 → 正文/快照读取 → 来源核验 → 停止与清理，无需逐页共享、无需记忆工具名称。

- 版本：Edge Research **0.2.1**（host/extension **0.2.1**）
- 状态：0.2.1 已通过三次真实日常 Edge 盲测并正式结项；本包保留现有插件运行入口及全部安全机制，**不修改底层业务代码**（`plugin/edge-bridge/` 为当前已验收源码的逐字节副本）。
- 扩展 ID：`ndhnmjglleinekooelcncoeoiboimiid`
- 当前运行入口：`~/.dsh/profiles/desktop/node_modules/@local/dsh-edge-bridge` → 工作区 `edge-bridge/`

## 包内结构
| 路径 | 内容 |
|---|---|
| `plugin/edge-bridge/` | 0.2.1 插件完整源码（`index.js`、`lib/`、`cordis.patch.yml`、`package.json`、`test/`、`docs/`、`vendor/`），其中 `extension/` 为 Edge MV3 扩展 |
| `skill/edge-research/SKILL.md` | DSH 兼容 Skill：自然语言路由、后台搜索、正文/快照提取、来源核验、停止与清理流程 |
| `docs/INSTALL.md` | 安装与首次启用（Skill、插件、扩展、控制页） |
| `docs/CONFIGURATION.md` | 配置项、权限边界、上限与安全机制 |
| `docs/USAGE.md` | 自然语言调用示例、内部工具流程、错误处理 |
| `docs/STATUS.md` | 状态检查、回归测试、当前已验证状态 |
| `docs/UNINSTALL-ROLLBACK.md` | 卸载与 0.2.0 回滚说明 |
| `docs/SECURITY.md` | 安全边界与打包排除项 |
| `docs/CHANGELOG.md` | 版本变更与验收摘要 |
| `verification/` | 新会话自动调用验证结论（skill 自动加载 + 仅 edge_bg_* 工具；仓库版仅保留两份结论 JSON） |
| `rollback/r57-0.2.0/` | 0.2.0 完整回滚源码、配置与 `ROLLBACK.md` |
| `CHECKSUMS.sha256` / `manifest.json` | 全包 SHA-256 校验清单与组件清单 |

## 自然语言调用示例（无需记忆工具名）
- 「用 Edge 帮我查一下 IANA 关于示例域名的说明，并对比 example.com 和 example.org 的正文与链接，附来源。」
- 「检索浙江理工大学官网近期关于人工智能的新闻，整理标题、日期、摘要和原始链接。」
- 「在微软官方文档中检索 Edge 扩展开发能力，对比相关 API 并附来源。」

## 快速开始
1. 安装 Skill：见 `docs/INSTALL.md`（将 `skill/edge-research/SKILL.md` 安装到 `~/.agents/skills/edge-research/SKILL.md` 或在 DSH 设置中导入）。
2. 确认插件与扩展为 0.2.1 并连接（`edge_status` → `connected=true`、`extensionVersion=0.2.1`）。
3. 由用户在控制页亲自两步启用「DSH 后台工作模式（仅本次会话）」；公开域六域、登录域为空。
4. 在新会话中用自然语言提出任务即可自动路由到 `edge-research` Skill。

## 校验
```sh
shasum -a 256 -c CHECKSUMS.sha256
```

## GitHub 仓库

- 仓库：<https://github.com/25802288/edge-research>
- 版本标签：`v0.2.1`
- 克隆：

```sh
git clone https://github.com/25802288/edge-research.git
cd edge-research
shasum -a 256 -c CHECKSUMS.sha256
```

本仓库是 0.2.1 交付包的 GitHub 版，与本地 ZIP 版有三处差异：① 文档中的本机绝对路径已脱敏为 `$HOME`、`/path/to/...` 等通用写法；② `verification/` 只保留两份结论 JSON，不含完整会话 transcript；③ `CHECKSUMS.sha256` 按本仓库内容重算，不包含 `CHECKSUMS.sha256` 自身。其余插件源码、Skill、docs、rollback 文件均未改动；`manifest.json` 未改。

本地 ZIP 版仍保存在交付目录：`edge-research-0.2.1-20261225.zip`（不随仓库分发）。
