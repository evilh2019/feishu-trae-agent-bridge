# Feishu Trae Agent Bridge

让飞书消息在 Trae CN Agent 中处理的 VSCode 扩展桥接。通过 lark-cli + Sideband 文件协议，实现飞书 ↔ Trae Agent 的双向实时通信。

## ✨ 特性

- **双向通信**：飞书消息 → Trae Agent → 飞书回复，端到端打通
- **保活自动重连**：只要 Trae 打开，飞书持续在线；进程退出自动重启（指数退避 3s~60s）
- **孤儿进程清理**：Trae 异常退出后自动清理残留进程，避免双连接导致消息重复
- **路径自动探测**：自动适配 Trae 升级后的 lark 插件版本目录变化
- **Session 智能复用**：按 `chat_id` 固定映射，确认落点才复用、失败回退当前面板
- **全链路日志**：7 模块标签体系，覆盖每个环节
- **PERF 性能计时**：7 阶段时间戳，覆盖所有退出路径
- **超时保护 + 长任务续等 + 自动重试**：注入成功后 45s 无回复先回「已开工」回执；600s 窗口耗尽时按 `getSessionRunningStatus` 区分——会话仍在运行就续等（每 10 分钟一条进度提示，不重发、不误报），只有会话已终态仍无 sideband（如模型 503 空回复）才自动重发，最多重试 10 次（每轮 45s），全部失败后仍有 30s 宽限期恢复
- **Sideband 协议**：创造性地用文件协议绕过 Trae 内部状态读取限制

## 🏗️ 架构

```
飞书用户 → 飞书服务器 → lark-cli event consume
                              ↓
                    Feishu Trae Agent Bridge 扩展
                    (Session 复用 → Agent 发送 → Sideband 轮询)
                              ↓
飞书用户 ← 飞书服务器 ← lark-cli messages-send
```

## 📦 安装

### 前提条件

- Trae CN 已安装（含内置 lark-cli）
- 飞书机器人账号
- lark-cli 已完成 OAuth 认证

### 步骤

1. **Clone 仓库**
   ```
   git clone https://github.com/evilh2019/feishu-trae-agent-bridge.git
   ```

2. **配置环境变量**

   扩展从环境变量读取环境相关配置，**不需要也不应该修改 `extension.js` 里的 `CONFIG`**（代码库不保存任何本机实值）：

   | 环境变量 | 用途 | 默认值 |
   |---|---|---|
   | `FEISHU_BRIDGE_LARK_CLI` | lark-cli 绝对路径（留空自动探测；兼容旧变量 `LARK_CLI_PATH`） | 自动探测 |
   | `FEISHU_BRIDGE_LARK_PROFILE` | lark-cli profile 名称 | `xiaot1` |
   | `FEISHU_BRIDGE_USER_ID` | 飞书 open_id（`ou_xxx`），单聊兜底路由必填 | 空 |
   | `FEISHU_BRIDGE_WORK_DIR` | Bridge 工作目录 | `~/feishu-trae-agent-bridge` |
   | `FEISHU_BRIDGE_TIMEOUT` | lark-cli event consume 超时 | `3600s` |

   macOS 上从图形界面启动的 Trae 不继承 shell 环境，用 `launchctl` 注入后重启 Trae：
   ```bash
   launchctl setenv FEISHU_BRIDGE_LARK_CLI /opt/homebrew/bin/lark-cli
   launchctl setenv FEISHU_BRIDGE_LARK_PROFILE <你的 profile>
   launchctl setenv FEISHU_BRIDGE_USER_ID ou_xxx
   # 然后完全退出并重新打开 Trae
   ```
   从终端启动 Trae 时也可以直接 `export` 上述变量。

3. **加载扩展**

   将 `extension/` 目录复制到 Trae 扩展目录：
   ```
   # Windows
   copy -r extension/ %USERPROFILE%\.trae-cn\extensions\feishu-trae-agent-bridge\
   ```

   然后在 Trae 中执行 `Developer: Reload Window`。

4. **启动桥接**

   - 扩展在 Trae 启动时会**自动启动**桥接（保活），无需手动操作
   - 如需手动控制：`Ctrl+Shift+P` → "Feishu Trae Agent Bridge: Start Bridge"
   - 在飞书中发送消息测试

## 🔄 保活机制

> 只要 Trae 处于打开状态，飞书就保持连接、可随时对话；只有当 Trae 退出时才断开。

| 机制 | 说明 |
|------|------|
| 激活自启动 | 扩展激活时自动启动桥接 |
| 退出自动重启 | 进程退出/超时后指数退避重启（3s→60s），连接恢复后清零 |
| 孤儿进程清理 | PID 文件 + 进程名校验，安全清理 Trae 异常退出后的残留进程 |
| 手动停止保护 | 用户主动 Stop 后不自动重启 |

**Trae 升级兼容性**：lark-cli 路径会自动探测最新版本目录；`icube.chat.*` 等内部 API 若变更，升级后需回归验证。

## 📚 文档

完整构建过程和技术细节请参阅：[docs/feishu-build-guide.md](docs/feishu-build-guide.md)

## 🔧 技术实现

### Sideband 文件协议

```
Bridge 发送消息 → Agent 收到指令写入 replies/<msgId>.txt
                                              ↓
Bridge 用 fs.watch + 自适应轮询检测文件 → 读取内容 → 发回飞书
```

### 会话复用：按 chat_id 固定映射

- **默认**：一个飞书对话（`chat_id`）= 一个固定的 Trae 会话，同一对话内持续复用，不再每条消息新建话题
- **跨对话隔离**：不同 `chat_id` → 各自独立的 Trae 会话
- **复用策略**：优先复用该对话已保存的 `sessionId`，并**显式传入该 id**。关键坑：调用 `sendToAgentNonBlocking` 时**必须带 `sessionId`**，不传会被静默 no-op（返回无 id、消息根本进不了会话）；只有接口返回同 id 才算真正投递成功
- **失败回退**：若复用未确认投递（无返回 id），立即**回退发送到当前聚焦面板**（同样显式带 `sessionId`），保证一定得到回复，并把映射更新为该面板
- **新建会话的触发**：换新对话（新 `chat_id`）、发 `/新对话` `/reset` `/new` `/重置对话`、12 小时无消息超时，或该对话的首条消息
- **落点确认**：以复用/回退/新建三条路径中确认的实际落点写回该 `chat_id` 的映射，必要时回读 `getCurrentSessionId` 兜底
- **状态持久化**：`session_state.json` 存 `{ version: 2, chats: { <chat_id>: { sessionId, lastUsed } } }`

### 长任务续等与无回复自动重试

桥接在等待 sideband 文件期间会持续轮询 `icube.chat.getSessionRunningStatus`，据此区分「Agent 还在干活」和「模型空回复」，不再把长任务误判成未响应、也不再向会话重复注入同一条消息：

- **已开工回执**：消息注入成功后 45s 仍看不到回复文件，自动回一条 `✅ 已收到消息，Agent 开始处理…`；短任务在 45s 内回完则不发
- **运行中续等**：首轮 600s 窗口耗尽时，若会话状态不是终态（`WaitingInput`/`Idle`），刷新窗口继续等，**不重发消息、不发未响应告警**；每 10 分钟回一条 `⏳ Agent 仍在处理中（已等待 N 分钟）…`，运行超过 30 分钟额外提示一次后继续静默等待
- **终态才重试**：只有会话已回到终态（或状态命令持续失败、状态未知）且 sideband 仍缺失，才判定为模型 503/空回复，自动把同一条消息重发给会话，最多 10 次
- **重试轮**每轮等待 45s（首轮已确认失败，快速重发以等模型恢复）
- 首次重试时向飞书回一条 `（Agent 未响应，正在自动重试，最多 10 次…）`，让你知道系统在自愈
- 10 次全部无回复后，才发送最终的 `（Agent 回复读取超时，请重新发送消息）`
- 日志关键字：`[LONG-TASK] 会话仍在运行…续等`、`[RETRY n/10] ❌ 第 n 轮会话非运行态且无回复，自动重发`
- 决策逻辑在 `extension/retry-policy.js`（不依赖 vscode 的纯函数），`npm test`（`node --test`）覆盖全部决策分支

### PERF 7 阶段计时

| 标签 | 含义 |
|------|------|
| T0 | 事件接收 |
| T1 | 开始处理 |
| T2 | 开始发送 Agent |
| T3 | Agent 发送完成 |
| T4 | 开始等待 sideband |
| T5 | Sideband 文件检测到 |
| T7 | 飞书回复发送完成 |

## ⚠️ 限制

- 主要面向 P2P 单聊；群聊回复已按来源 `chat_id` 路由，但未专门验证
- 仅支持文本消息（图片/文件/卡片未处理）
- lark-cli event consume 1 小时超时（已实现自动重启，重启瞬间约 3~5s 不可用）
- 依赖 Agent 配合写 sideband 文件

## 📄 License

MIT
