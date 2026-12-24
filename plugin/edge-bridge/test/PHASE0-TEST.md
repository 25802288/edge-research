# Phase 0 可行性探针 — Edge UI 手动测试步骤（captain 执行）

对应 `11-extension-plan.md` v3 §8.1 的强制 Go/No-Go gate。**Phase 0 不改 profile、不安装 bundle**；只用开发者模式 Load unpacked + 临时 loopback server。

## 0. 前置（终端，非 Edge）

```sh
cd /path/to/edge-bridge   # 替换为你的 edge-bridge 目录
NODE='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
"$NODE" test/verify-manifest.mjs   # 期望 PHASE0_VERIFY_OK
"$NODE" test/selftest.mjs          # 期望 PHASE0_SELFTEST_OK
```

记录：`extensionId` 应为 `ndhnmjglleinekooelcncoeoiboimiid`（manifest `key` 固定）。

## 1. 启动探针 server（保持终端开着）

```sh
cd /path/to/edge-bridge   # 替换为你的 edge-bridge 目录
"$NODE" test/probe-server.mjs
```

输出示例：
`PHASE0_SERVER_LISTENING {"host":"127.0.0.1","port":51391,"path":"/ws","protocol":1}`

把 `port` 记下来（每次启动随机）。日志会 JSON 行打印 connection / origin / hello / ping / origin_rejected / closed。

## 2. 在 Edge 中 Load unpacked（用户已同意）

1. Edge 地址栏 `edge://extensions`
2. 打开「开发人员模式 / Developer mode」（左下）
3. 点「加载解压缩的扩展 / Load unpacked」→ 选 `edge-browser-integration/edge-bridge/extension/` 目录
4. 扩展卡片应显示 `DSH Edge Bridge — Phase 0 probe`，**ID = `ndhnmjglleinekooelcncoeoiboimiid`**（扩展卡片的 ID 链接/详情里可复制）
5. 把扩展图标固定到工具栏（拼图图标 → 图钉）
6. 记录：Edge 显示的扩展 ID = ____________

## 3. 打开 side panel（验收 gate 2）

- 点工具栏扩展图标 → side panel 应打开（`chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:true})` 在 onInstalled 设置；若没自动打开，右键扩展图标 → 打开侧边栏）。
- 应看到 `Extension ID` = 上面 ID；`State` 显示 disconnected；状态 `Alarm` 应有 `bridge-reconnect ... period 1 min`。
- 记录：side panel 是否打开？是/否；Alarm 行文本 = ____________（`persistAcrossSessions` 值 = ___）

## 4. 连接探针 server（gate 3）

1. side panel `Port` 输入上面 server 的 port → 点 **Connect**
2. 期望：`connected: hello_ok received`；Connection = CONNECTED；Last hello_ok 显示 protocol 1 等。
3. 看终端 JSON 日志：应有 `"kind":"connection"` 行含 `"origin":"..."`，随后 `"kind":"hello"`。
4. **记录终端里 origin 的精确字符串**（是否带尾斜杠）：__________________________________
5. 点 **Disconnect** → 状态 disconnected，终端应见 closed；再 Connect 一次确认能重连。

## 5. chrome.debugger（gate 1）

1. 另开一个普通 https 页面（如 `https://example.com/`）。
2. side panel 点 **Refresh tabs** → 在 Tab 下拉里选择那个标签页 → 点 **Attach + evaluate document.title**。
3. 期望：Edge 窗口顶部出现「扩展正在调试此浏览器」提示条（Edge 可能显示扩展名）；side panel 显示 `attached tab <id> · document.title = "..."`。
4. 点提示条上的 **取消 / Cancel** → side panel 的 State `Last detach` 应显示（含 tabId 与 reason），log 有 `debugger.onDetach` 行。
5. 再点 **Attach + evaluate document.title** → 提示条应再次出现。
6. 点 side panel 的 **Detach** → 应 detached；若提示条/调试结束请记录。
7. 记录：attach 成功？___；提示条出现？___；点取消后 lastDetach = ____________；再次 attach 提示条再现？___

## 6. chrome.alarms 与 SW 唤醒（gate 3 续 / E2 前置）

1. 点 side panel 的 **Ensure + read bridge-reconnect alarm** → 显示 alarm 详情。记录 `scheduledTime`、`periodInMinutes`、`persistAcrossSessions`。
2. 打开 `edge://serviceworker-internals`（若不可用试 `chrome://serviceworker-internals`），找到本扩展 → 点 **Stop / Terminate** 终止它的 service worker。
3. 等 ≤ 1 分钟（alarm）：期望终端出现新的 `connection` + `hello`（SW 被 alarm 唤醒并重连）。记录是否发生/耗时。
4. 完全退出 Edge 再重新打开（正常关闭；**不要 kill 日常 Edge**，只是你授权的一次重启测试）：观察 terminal 是否出现新的 connection（onStartup 重连）；打开 side panel 看 Alarm 是否存在或已被 ensure 重建。
5. 记录：SW stop 后 alarm 唤醒重连？___（等了 __ 秒）；Edge 重启后 onStartup 重连？___；重启后 alarm 还在/重建？___

## 7. 记录与汇总（填入 20-phase0-build.md 或在回信里）

| 检查 | 结果 |
|---|---|
| gate 1 debugger attach → 提示条 → Cancel → onDetach → 再 attach | ___ |
| gate 2 setPanelBehavior 点工具栏图标可打开 sidePanel | ___ |
| gate 3 WS 连接成功 + 实际 Origin 字符串 = ___ | ___ |
| gate 3 SW 终止后 alarm 唤醒重连 / Edge 重启 onStartup | ___ |
| gate 4 manifest key 固定 ID = ndhnmjglleinekooelcncoeoiboimiid | ___ |
| gate 5 vendor ws import + alarms 可用（本地已验 selftest；Edge 侧 alarm 详情已在 §6） | ___ |
| 其他异常 | ___ |

## 8. 清理（Phase 0 结束）

- `edge://extensions` → 移除 `DSH Edge Bridge — Phase 0 probe` 扩展（**不要删除 Edge 用户数据/profile**）。
- 终端 Ctrl+C 停掉 probe server（应见 `closed` JSON 行）。
- 不改 profile（package.json / cordis.patch.yml 不动）；不安装 bundle；不 kill 任何既有 Edge 进程（除非是你为重启测试主动正常退出再打开的那个）。
