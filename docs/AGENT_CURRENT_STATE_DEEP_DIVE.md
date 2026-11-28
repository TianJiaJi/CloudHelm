# CloudHelm Agent 现状深度剖析

> 目的：在重新设计 Agent 架构之前，完整记录当前 Agent 的工具面、运行时结构与一次用户对话的完整执行链路。
> 所有结论均来自代码实读，标注精确文件与行号。整理时间：2026-11-21。
>
> **状态注记（2026-11-27）**：本文件是 v1.3 重构前的基线快照。规格 v1.3 步骤⑥工具面一步切换已退役 `run_remote`（§2 #1，含 `outputExpectation` 参数）、`write_remote_file`（#13）、`delete_remote_file`（#14）与 `publish_remote_file` 注册，由统一入口 `shell`（终端/作业/交互）与 `file`（读/写/上传/下载/删除/ls/mkdir）取代；其余工具维持注册。工具面现状以 [task-runner.ts](../apps/desktop/src/worker/task-runner.ts) 的注册表为准，本文其余内容保留为重构前基线记录。

---

## 1. 总体进程架构

Agent 不在渲染进程，也不在主进程，而是运行在**独立的 Electron utility process** 中：

```
┌─────────────────────────────────────────────────────────────────┐
│ Renderer (React UI)                                             │
│   输入框 / 审批卡 / 终端视图 / 计划与报告投影                      │
└──────────────┬────────────────────────────────▲─────────────────┘
               │ IPC: cloudhelm:send-message     │ IPC: cloudhelm:event
               ▼                                 │
┌─────────────────────────────────────────────────────────────────┐
│ Main 主进程 (apps/desktop/src/main/)                             │
│   conversation-ipc.ts  接收消息、校验、预算记账                    │
│   app-state.ts (50KB)  SQLite 持久化、任务/操作/审批权威状态       │
│   runtime-bridge.ts    与 utility process 的 RPC 桥              │
└──────────────┬────────────────────────────────▲─────────────────┘
               │ postMessage RPC                 │ event / commit 回调
               ▼                                 │
┌─────────────────────────────────────────────────────────────────┐
│ Worker utility process (apps/desktop/src/worker/)                │
│   server.ts       RPC 路由 + 共享服务装配（SSH 池、终端管理器）     │
│   task-runner.ts  每个对话的执行协调中心（52KB，最大的单文件）      │
│   pi-session.ts   Pi Agent SDK 会话封装（在 packages/adapters）   │
└──────────────┬──────────────────────────────────────────────────┘
               │ ssh2
               ▼
        远程主机（SSH exec channel / PTY / SFTP）
```

关键文件：

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 桥接 | [runtime-bridge.ts](../apps/desktop/src/main/runtime-bridge.ts) | `utilityProcess.fork(runtime.js)`，请求/响应 + 超时 + 事件分发（L27, L37-L53） |
| Worker 入口 | [runtime.ts](../apps/desktop/src/worker/runtime.ts) | utility process 入口，构造 WorkerServer |
| RPC 路由 | [server.ts](../apps/desktop/src/worker/server.ts) | 方法分派（`start-task` / `task-message` / `decide-approval` …）、审批等待表 |
| 对话协调 | [task-runner.ts](../apps/desktop/src/worker/task-runner.ts) | 会话启动、工具注册、SafetyGate 装配、预算、停止/恢复 |
| Agent 会话 | [pi-session.ts](../packages/adapters/src/pi-session.ts) | 封装 Pi SDK 的 `createAgentSession`，CloudHelm 的显式工具与生命周期限制 |

**Agent 引擎**：第三方 SDK `@earendil-works/pi-coding-agent` + `@earendil-works/pi-ai`（见 [pi-session.ts:18-19](../packages/adapters/src/pi-session.ts#L18-L19)）。模型目录来自 Pi 内置 provider 注册表，另支持 `cloudhelm-custom`（OpenAI 兼容端点，强制 HTTPS 或 localhost，见 [model-catalog.ts:51-77](../packages/adapters/src/model-catalog.ts#L51-L77)）。**不是装了 Pi 就开放全部 Pi 工具**——内置 Bash/文件工具被 `noTools: 'builtin'` 关闭，只加载显式注册的工具（[pi-session.ts:77-81](../packages/adapters/src/pi-session.ts#L77-L81)）。

---

## 2. Agent 可调用的全部工具清单

工具注册点：[task-runner.ts:179-184](../apps/desktop/src/worker/task-runner.ts#L179-L184)

```ts
tools: observeProgressTools([
  ...remoteTools,               // createRemoteTools() → remote-tools.ts
  createBackgroundJobTool(...), // stop_remote_job
  ...createWorkspaceContextTools(...), // query_operation_history, inspect_host_environment
  ...this.journal.tools().filter(t => t.name !== 'submit_verification') // update_plan, read_operation_log, record_reconciled_result
], ...)
```

另有 3 个 Pi 内置/扩展工具经 `PiQueryPolicy` 放行：`ask_user`、`codemode`、`tool_search`（[pi-query-policy.ts:13](../packages/adapters/src/pi-query-policy.ts#L13)）。

**所有工具统一约束**：返回 `{ content, details, isError }` 结构（异常不得逃逸到模型上下文）；全部标记 `replay: 'never'`（失败/超时后禁止自动重试）；变更类工具必须经 SafetyGate 审核。

### 2.1 远程命令与作业（3 个）

| # | 工具名 | 功能 | 关键边界 | 定义位置 |
| --- | --- | --- | --- | --- |
| 1 | `run_remote` | 在授权主机的受控 SSH 终端执行**一条**命令。参数：`hostId, command, cwd?, sessionId?, privilege?('current'/'root'), background?, outputExpectation?`。`privilege=root` 时后端走 sudo 逐条提权（不接受命令里写 sudo/su）；`background=true` 只返回"进程已启动"观察，不代表成功 | SafetyGate 逐条审核；绑定主机/cwd/身份/终端代次；root 与 sessionId 互斥；outputExpectation 含凭据特征直接拒绝 | [remote-tools.ts:25-54](../apps/desktop/src/worker/remote-tools.ts#L25-L54) |
| 2 | `manage_service` | 对**已存在**的 systemd 服务做 `inspect` / `logs`(80 行 journal) / `restart`（restart 是 preflight→restart→check 三段式，每段独立审核）。参数：`hostId, unit, action, privilege?, sudo?, sessionId?` | 不安装服务；重启无回滚；重启后比对 InvocationID/ActiveState/Result 才报 active | [service-tool.ts:20-93](../apps/desktop/src/worker/service-tool.ts#L20-L93) |
| 3 | `stop_remote_job` | 请求向一个本会话拥有的、正在运行的后台作业发 SIGINT。参数只有 `hostId, jobId` | 不接受 PID/信号/任意 shell；逐字段校验终端代次与身份；信号确认 ≠ 进程退出 | [background-job-tool.ts:14-52](../apps/desktop/src/worker/background-job-tool.ts#L14-L52) |

### 2.2 远程文件（8 个 + 1 个僵尸）

| # | 工具名 | 功能 | 关键边界 | 定义位置 |
| --- | --- | --- | --- | --- |
| 4 | `read_remote_file` | 读取远程 UTF-8 文本，默认 128 KiB、上限 1 MiB；完整且未脱敏时返回 sha256 供编辑绑定 | `deferred`（需 tool_search 加载）；拒绝目录/符号链接；截断或脱敏的内容不发 hash | [remote-tools.ts:55-85](../apps/desktop/src/worker/remote-tools.ts#L55-L85) |
| 5 | `prepare_remote_edit` | 用 `expectedSha256 + oldText/newText` 准备一次精确编辑，产出 diff 预览；后端支持时签发绑定期限的 `editId` | 只准备不提交；无 editId 时只是只读预览；diff ≤ 64 KiB | [remote-file-prepare-tool.ts:15-55](../apps/desktop/src/worker/remote-file-prepare-tool.ts#L15-L55) |
| 6 | `apply_remote_edit` | 消费 `editId` 提交编辑（一次性），SafetyGate 复核路径/内容/diff/身份/元数据，保留私有恢复副本 | editId 用一次即失效；未知结果禁止重试 | [controlled-file-tools.ts:25-28](../apps/desktop/src/worker/controlled-file-tools.ts#L25-L28) |
| 7 | `discard_remote_edit` | 丢弃本地未提交的 `editId`（不产生任何远程动作） | 只清本地状态 | [controlled-file-tools.ts:29-32](../apps/desktop/src/worker/controlled-file-tools.ts#L29-L32) |
| 8 | `restore_remote_edit` | 用成功的 apply/restore 操作 ID 作为 `recoveryId` 回滚文件版本，需重新审核 | 重新校验目标未变；不自动回滚未知/在途操作 | [controlled-file-tools.ts:33-36](../apps/desktop/src/worker/controlled-file-tools.ts#L33-L36) |
| 9 | `check_remote_edit` | 对已编辑文件跑固定校验器：`nginx -t` / `sshd -t` / `systemd-analyze verify` | 只有这三个校验器，无任意参数；exit 0 只证明语法 | [controlled-file-tools.ts:37-40](../apps/desktop/src/worker/controlled-file-tools.ts#L37-L40) |
| 10 | `list_remote_recovery` | 只读列出某远程路径的私有恢复容器目录条目元数据（名称/类型/大小/mtime） | 不读内容；root 列举属高影响审核 | [controlled-file-tools.ts:17-20](../apps/desktop/src/worker/controlled-file-tools.ts#L17-L20) |
| 11 | `cleanup_remote_recovery` | 按名称显式删除恢复材料（≤16 个名字，逐项审核逐项结算） | 不碰活文件；未知名字逐项拒绝 | [controlled-file-tools.ts:21-24](../apps/desktop/src/worker/controlled-file-tools.ts#L21-L24) |
| 12 | ~~`edit_remote_file`~~ | **已物理删除（Phase 0 P0-4）**：工具文件、注册表项与提示词投影一并移除 | 清除死路 | [AGENT_REFACTOR_ROADMAP.md](AGENT_REFACTOR_ROADMAP.md) |
| 13 | `write_remote_file` | SFTP 创建**新** UTF-8 文件（≤1 MiB，父目录须存在） | **拒绝覆盖已有文件**（ACL/xattr 保留未验证）；`expectedSha256` 直接报错；sudo/su 不提升 SFTP | [remote-tools.ts:86-106](../apps/desktop/src/worker/remote-tools.ts#L86-L106) |
| 14 | `delete_remote_file` | 删除常规文件并保留私有内容副本 | 拒绝目录/符号链接；副本不含元数据 | [remote-tools.ts:107-119](../apps/desktop/src/worker/remote-tools.ts#L107-L119) |
| 15 | `upload_selected_file` | 把用户本地选中的文件（≤1 MiB）上传到远程**新**路径 | 本地范围校验 + 上传前 sha256 复核；拒绝覆盖 | [remote-tools.ts:136-153](../apps/desktop/src/worker/remote-tools.ts#L136-L153) |

### 2.3 本地文件（2 个，仅限用户显式选择的范围）

| # | 工具名 | 功能 | 关键边界 | 定义位置 |
| --- | --- | --- | --- | --- |
| 16 | `list_selected_directory` | 分页列举用户授权的本地目录（每页 ≤200 项/50 KiB，游标翻页） | `deferred`；每页重新校验授权；不跟随符号链接 | [remote-tools.ts:120-133](../apps/desktop/src/worker/remote-tools.ts#L120-L133) |
| 17 | `read_selected_text_file` | 分页读取用户授权的本地文本（≤1 MiB，UTF-8，绝对路径） | `deferred`；复用 Pi read 实现但走受限回调 | [pi-selected-read.ts:8](../packages/adapters/src/pi-selected-read.ts#L8) |

### 2.4 上下文与历史（3 个）

| # | 工具名 | 功能 | 关键边界 | 定义位置 |
| --- | --- | --- | --- | --- |
| 18 | `query_operation_history` | 搜索本会话（含压缩前）的所有操作/观察记录，按词面匹配，新→旧分页 | access=`query`；历史成功 ≠ 当前状态；结果 ≤32 KiB | [workspace-context.ts:105-114](../apps/desktop/src/worker/workspace-context.ts#L105-L114) |
| 19 | `inspect_host_environment` | 只读观察已连接主机的 OS/架构/登录目录/工具存在性与就绪度（docker/systemctl 是否真应答过） | 不连接、不提权、不读秘密环境变量；缓存可旧 5 秒 | [workspace-context.ts:116-127](../apps/desktop/src/worker/workspace-context.ts#L116-L127) |
| 20 | `read_operation_log` | 按游标分页读取本会话某操作的脱敏输出（≤50 KiB/页） | 只允许本会话 operationId；缺日志是显式状态，不得为补输出重放操作 | [operation-log-tool.ts:11-59](../apps/desktop/src/worker/operation-log-tool.ts#L11-L59) |

### 2.5 计划、澄清与核验（4 个）

| # | 工具名 | 功能 | 关键边界 | 定义位置 |
| --- | --- | --- | --- | --- |
| 21 | `update_plan` | 发布/更新 UI 可见的计划步骤（≤20 步，pending/running/done/blocked） | 纯展示，不执行不授权任何事 | [work-journal.ts:92-100](../apps/desktop/src/worker/work-journal.ts#L92-L100) |
| 22 | `record_reconciled_result` | 对"未知结果/可能部分生效"的操作，引用**更新的同主机成功只读观察**作为证据，记录核验结论（succeeded/failed + 说明） | 证据必须更新、同主机、只读、成功；运行中的原操作不能解锁；不授权后续变更 | [reconciliation-tool.ts:15-66](../apps/desktop/src/worker/reconciliation-tool.ts#L15-L66) |
| 23 | `ask_user` | 向用户提 1–3 个澄清问题（Pi 扩展，经 ASK_CHANNEL 事件桥接到后端 ClarificationCoordinator） | 必须单独成批调用；超时/取消/沉默都不是答案；不用于收集密码 | [pi-extensions/ask-user/index.ts:23](../packages/adapters/src/pi-extensions/ask-user/index.ts#L23)，桥接 [pi-session.ts:49-52](../packages/adapters/src/pi-session.ts#L49-L52) |
| 24 | `submit_verification` | **存在但被过滤不注册**（`journal.tools().filter(name !== 'submit_verification')`）。代码保留用于兼容旧记录 | 新会话模型拿不到这个工具 | [work-journal.ts:104-173](../apps/desktop/src/worker/work-journal.ts#L104-L173)，过滤点 [task-runner.ts:184](../apps/desktop/src/worker/task-runner.ts#L184) |

### 2.6 Pi 内置查询工具（2 个，经策略收口）

| # | 工具名 | 功能 | 关键边界 | 定义位置 |
| --- | --- | --- | --- | --- |
| 25 | `tool_search` | 搜索并加载当前被授权的 `deferred` 工具（发现 ≠ 授权，调用时再校验） | 查询词 ≤200 字符，≤8 条结果；无外部 MCP/本地 shell | [pi-query-policy.ts:109-117](../packages/adapters/src/pi-query-policy.ts#L109-L117) |
| 26 | `codemode` | 让模型写一段 JS 编排**多个 access='query' 的只读工具**（15 秒超时、32 次调用、4 并发、4096 输出 token） | 只能调 query 类工具；禁止 `@options` 行；缓存槽只接受授权的引用 ID 与游标 | [pi-query-policy.ts:118-183](../packages/adapters/src/pi-query-policy.ts#L118-L183) |

**明确没有开放的能力**：Pi 内置任意 Bash、任意本地文件读写、自动扩展/技能发现、MCP。见 [CURRENT_ARCHITECTURE_MAP.md:448](CURRENT_ARCHITECTURE_MAP.md#L448)。

---

## 3. 系统提示词结构

当前 `2026-12.6` 系统提示采用**固定前缀+动态尾部**（[task-prompt.ts](../apps/desktop/src/worker/task-prompt.ts) → [agent-prompt.ts](../apps/desktop/src/worker/agent-prompt.ts)）：§1–§6 后由 adapter 插入固定澄清规则，再放动态 §7；只提供稳定缓存候选，不宣称真实命中或账单收益。

1. **固定 §1-§3**（`identityBrief`）：`# Who you are` 人设、自然语言需求→具体操作→授权范围内操控主机→验证汇报的使命与一句话自我介绍口径、`# Your work positioning` 工作定位（指明处境注入在简报末尾）、`# Your tool surface` 工具能力地图。
2. **固定 §4-§6**（`executionGuidelines`）：`# How you work`（下一步选择/安全执行/root 操作/文件变更/会话延续，root 与 editId 规则已按实际行为修正）、`# Hard boundaries`（信任边界句+`agentAuthorizationBoundaries()` 边界细则+凭据单源+停止与未知结果）、`# How you speak and finish`（语言规则+证据收尾）。
3. **动态 §7**（每轮重建）：当前授权快照、本地选择、`<context-data>` 内三行叙述与工具适用性/业务事实索引/主机观察。用户和主机叙述值通过 `encodePromptData` 单行编码，转义标签和 Unicode 行分隔符，不把原文拼到围栏外；围栏闭合仍在组装点中和。版本号 `PROMPT_VERSION = '2026-12.6'` 盖进审计记录。

`AGENT_PROMPT_PREFIX` 通过 core 的 `systemPromptPrefix` 传给 adapter，固定 ask_user 指引在该边界插入，前缀不匹配拒绝请求，预算预览使用相同装配。查询工具描述在 SDK prepareLoadout 中固定，工具权限、发现和执行仍按最新可用性复核；这些布局测试不替代真实供应商缓存验证。

**上下文压缩**：`compaction: { enabled: true, reserveTokens: 按模型输出上限, keepRecentTokens: min(8000, 25%窗口) }`（[pi-session.ts:40-46](../packages/adapters/src/pi-session.ts#L40-L46)）；压缩若会导致重试（`willRetry`）则被取消（[pi-session.ts:67-72](../packages/adapters/src/pi-session.ts#L67-L72)）。

---

## 4. 一次用户对话的完整执行流程（模拟）

场景：用户在已授权主机 `web-01` 的对话里输入"看下 nginx 服务状态，不正常就重启"。

### 阶段 A：输入投递（Renderer → Main → Worker）

1. **Renderer**：输入框调用 preload 暴露的 `sendMessage(id, text, tokens, queueMode)`（[preload/index.ts:76-77](../apps/desktop/src/preload/index.ts#L76-L77)）。
2. **IPC**：`ipcMain.handle('cloudhelm:send-message')` 接收，校验 queueMode 合法（[conversation-ipc.ts:137-142](../apps/desktop/src/main/conversation-ipc.ts#L137-L142)）。
3. **Main 校验与预算**：`sendNow()` 校验文本非空/≤100K、任务不在 `waiting-user` 状态；`state.requestBudgets.input(...)` 记一次请求预算；若附带本地文件选择 tokens，先 `authorize-task` 扩展本地范围（[conversation-ipc.ts:116-134](../apps/desktop/src/main/conversation-ipc.ts#L116-L134)）。
4. **跨进程 RPC**：`runtime.call({ method: 'task-message', taskId, text, ... })` → `RuntimeBridge.call` 生成请求 ID、挂超时、`child.postMessage`（[runtime-bridge.ts:37-53](../apps/desktop/src/main/runtime-bridge.ts#L37-L53)）。
5. **Worker 路由**：`server.ts` 收到 `task-message`，转给对应 `TaskRunner`。
6. **持久化输入队列**：`TaskInputQueue.enqueue()` 把消息写入 `ConversationInputQueue` 账本（状态 `queued`，带 `authorizationKey` = 任务+主机+策略+模型配置的 sha256 指纹），经 `commitInput` 回调让 Main 落 SQLite；持久化确认后才 `session.queueInput(...)` 投递给 Pi 原生队列（[task-input-queue.ts:30-53](../apps/desktop/src/worker/task-input-queue.ts#L30-L53)，授权指纹 [task-input-queue.ts:137-143](../apps/desktop/src/worker/task-input-queue.ts#L137-L143)）。消息有过期时间，过期即 `expired`，永远不会"迟到投递"。

### 阶段 B：Agent 循环（Worker 内 Pi 会话）

7. **会话**：`createConversationSession`（[pi-session.ts:34-94](../packages/adapters/src/pi-session.ts#L34-L94)）在临时目录创建 Pi `AgentSession`：
   - `noTools: 'builtin'` + `tools: activeNames().map(n => '+'+n)` —— 只激活显式工具；
   - `customTools: options.tools.map(toPiTool)` —— 第 2 节全部业务工具；
   - 系统提示 = 第 3 节的拼接结果。
8. **取消息**：Pi 从原生队列选中输入 → 回调 `inputSelected` → `TaskInputQueue.selected()` 把账本状态推进到 `delivering` 并再次落库——**只有这一刻消息才允许改变活动意图**（[task-input-queue.ts:54-73](../apps/desktop/src/worker/task-input-queue.ts#L54-L73)）。
9. **模型请求**：pi-ai 按 profile（provider/modelId/baseUrl + 凭据）流式调用模型。每次请求前系统提示动态重生成（反映最新工具可用性与事实索引）。请求经 `model-request-meter` 计量、`request-budget` 预算扣减。
10. **模型流式输出**：文本经 `PiTextStream`、思考经 `PiReasoningStream` → `options.event(...)` → worker `post({event})` → Main `onEvent` → `webContents.send('cloudhelm:event')` → Renderer 增量渲染。

### 阶段 C：工具调用——以 `manage_service` restart 为例

11. **模型决定调工具**：先调 `update_plan`（纯展示，直接返回）；再调 `manage_service({hostId, unit:'nginx.service', action:'restart', privilege:'root'})`。
12. **策略闸口**：所有工具分发都过 `PiQueryPolicy.allowed()`（[pi-query-policy.ts:75-84](../packages/adapters/src/pi-query-policy.ts#L75-L84)）；参数先经 `assertStrictToolArguments` 严格校验，多余字段直接拒绝。
13. **工具内部分解**：`manage_service` 把 restart 拆成 preflight → restart → check 三条命令，**每条都独立构造 `ProposedOperation`**（含 id、command、serviceUnit、scope{hostId, terminalId, taskId, cwd, runAs, 终端代次}）交给 `privilege.run(gate, ...)`（root 路径）或 `deps.runOperation(gate, ...)`（[service-tool.ts:47-69](../apps/desktop/src/worker/service-tool.ts#L47-L69)）。
14. **串行执行**：`serialCall` 保证一次只跑一个远端操作（[task-runner.ts:81-84](../apps/desktop/src/worker/task-runner.ts#L81-L84)）。
15. **SafetyGate 审核**（[safety-gate.ts:41-100](../packages/application/src/safety-gate.ts#L41-L100)）：
    - 克隆操作、计算 `operationFingerprint`、写审计 `proposed`；
    - `BashAnalyzer.analyze(command)` 做 AST 级分析（分析器不可用 → fail closed）；
    - `analyzeOperationImpact` 判定是否只读、副作用类型；
    - `decideSafety(operation, settings, analysis)` 按主机安全策略判定：自动放行 / 需人工审批 / 拒绝。
16. **人工审批回路**（需要时）：
    - gate 调 `ApprovalRequester.requestApproval` → [task-approval.ts:12-28](../apps/desktop/src/worker/task-approval.ts#L12-L28) 生成审批卡视图（标题/风险解释/预览/账户/cwd/影响面/过期时间）；
    - `signals.requestApproval` → worker `server.ts:505-528` `post({event:{type:'approval-open'}})` → Main → Renderer 弹出审批卡；
    - 用户点批准/拒绝 → IPC `decide-approval` → `server.ts:318-326` `settleApproval` → gate 拿到布尔结果；
    - 审批有过期时间，过期按拒绝处理。**批准绑定操作指纹+主机+身份+终端代次**，执行前复核（`isAuthorized()`）。
17. **root 提权路径**（`privilege=root` 时，`OperationPrivilege` + [privileged-runtime.ts](../apps/desktop/src/worker/privileged-runtime.ts)）：后端核验当前身份，需要时经 `operation-input-bridge` 发起**私密 sudo 认证**（密码走受控 PTY 注入通道，不进模型上下文/日志/审计正文）；sudo 证明"未启动"后才可提供确认的 su 路径；root SSH 仅显式选择。
18. **执行**：审核通过 → `review-execution` → `TerminalManager`（持有 RawTerminal 租约、代次、所有权 agent/human）→ `SshCommandTerminal.execute()`（[ssh-command-terminal.ts:57](../packages/adapters/src/ssh-command-terminal.ts#L57)）：
    - 普通命令：独立 SSH `exec` channel（[native-ssh-exec.ts:42-77](../packages/adapters/src/native-ssh-exec.ts#L42-L77)），实时转发 stdout/stderr，处理 exit/close/abort/未知结果；
    - sudo/su：`native-pty` 通道（printf 标记 + 密码双条件开窗、单次注入）；
    - 命令文本作为进程参数传递，不走拼接 shell 字符串；legacy 远程 Python helper 已移除（[ssh-command-terminal.ts:110](../packages/adapters/src/ssh-command-terminal.ts#L110)）。
19. **结果回流**：退出码/输出尾部/副作用分类 → `operation-feedback.ts` 格式化成结构化工具结果（含 operationId、status、exitCode、truncated 提示、下一步指引）→ 返回给模型。完整输出由 `operation-output-capture` 留存，供 `read_operation_log` 分页读取。
20. **循环**：模型拿到工具结果后继续推理（restart 后 check 比对 InvocationID/ActiveState/Result），直到产出最终回答；文本流回 Renderer，本轮结束。操作记录经 `commitOperation` 回调落 Main 的 SQLite。

### 阶段 D：异常路径（设计上的"保守优先"）

- **未知结果**（断线/abort 后无法确认远端状态）：操作进 `unknown` 锁，禁止自动重放；模型只能用只读观察 + `record_reconciled_result` 核验解锁（[reconciliation-tool.ts](../apps/desktop/src/worker/reconciliation-tool.ts)）。
- **拒绝/取消/接管**：本轮远端工作停止，须用户显式继续；提示词明确禁止换身份、拆命令、改编码绕过（[agent-prompt.ts:68-74](../apps/desktop/src/worker/agent-prompt.ts#L68-L74)）。
- **后台任务**：`background=true` 启动后由 `BackgroundOperations` 观察（pid/日志路径/退出）；停止只能走 `stop_remote_job`（SIGINT、审核、代次校验）。
- **同主机串行**：`host-serial-executor` 保证同主机操作排队，恢复时跟踪未知变更锁。

---

## 5. 状态与持久化

| 状态 | 权威方 | 存储 |
| --- | --- | --- |
| 任务/操作/审批/对话输入 | Main 进程 `app-state.ts` | SQLite（[sqlite-store.ts](../packages/adapters/src/sqlite-store.ts)，版本化迁移） |
| 操作日志（脱敏输出） | Main（Worker 反向查询 `readLog`） | SQLite，保留期不保证 |
| 模型对话历史 | Worker Pi 会话 | 临时目录 session storage（`mkdtemp cloudhelm-session-*`，会话结束清理） |
| 凭据 | Main `credential-storage.ts` | 系统钥匙串；永不进模型上下文 |
| sudo 短期凭据缓存 | Worker `sudo-credential-cache.ts` | 内存，生命周期结束清理 |

---

## 6. 重构视角：当前架构的摩擦点（基于代码事实）

这些是阅读代码时可直接观察到的结构性特征，供重设计参考：

1. **安全约束深度侵入工具描述**。几乎每个工具的 description 有 50% 以上篇幅在讲"禁止做什么"（不得重放、不得换身份、不得绕过……），模型每轮要消化大量否定式指令，真正"能干嘛"的信息被稀释。
2. **能力刻意残缺导致死路**。`write_remote_file` 拒绝覆盖已有文件、`edit_remote_file` 是僵尸工具、编辑必须走 `prepare→apply` 两段式且依赖后端事务驱动可用——改已存在配置文件这一最常见运维场景，路径长且任一环节缺失就是硬拒绝。
3. **串行化激进**。同主机 `host-serial-executor` + 全局 `serialCall` + codemode 外层强制 sequential，诊断类只读查询也无法并行，多步排查延迟高。
4. **提示词即补丁史**。`executionGuidelines` 里大量条款对应历史事故（sudo -n 探测、拆分命令绕审核、su 会话误判……），是事后打补丁堆出来的，新模型/新场景泛化成本高。
5. **概念层数多**：task / operation / terminal(代次) / session / job / editId / recoveryId / scope / fingerprint / authorizationKey——一次文件编辑要穿越 6+ 个 ID 体系，排障与重构的心智负担大。
6. **task-runner.ts 52KB / server.ts 33KB / safety.ts 32KB**，单文件巨型化，职责边界靠注释维系。
7. **结果语义保守**：截断、脱敏、保留期、exit 0 都不构成"成功"证据，模型被训练成"凡事存疑"，简单任务也容易产出冗长的免责声明式回答。

---

## 附：关键文件索引

| 主题 | 文件 |
| --- | --- |
| 工具注册总装 | [task-runner.ts:148-190](../apps/desktop/src/worker/task-runner.ts#L148-L190) |
| 远程工具定义 | [remote-tools.ts](../apps/desktop/src/worker/remote-tools.ts) |
| 受控文件事务 | [controlled-file-tools.ts](../apps/desktop/src/worker/controlled-file-tools.ts) / [file-edit-service.ts](../apps/desktop/src/worker/file-edit-service.ts) |
| 服务管理 | [service-tool.ts](../apps/desktop/src/worker/service-tool.ts) |
| 计划/日志/核验 | [work-journal.ts](../apps/desktop/src/worker/work-journal.ts) / [operation-log-tool.ts](../apps/desktop/src/worker/operation-log-tool.ts) / [reconciliation-tool.ts](../apps/desktop/src/worker/reconciliation-tool.ts) |
| 系统提示 | [agent-prompt.ts](../apps/desktop/src/worker/agent-prompt.ts) / [task-prompt.ts](../apps/desktop/src/worker/task-prompt.ts) |
| Pi 会话封装 | [pi-session.ts](../packages/adapters/src/pi-session.ts) / [pi-query-policy.ts](../packages/adapters/src/pi-query-policy.ts) |
| 安全审核 | [safety-gate.ts](../packages/application/src/safety-gate.ts) / [safety.ts](../packages/core/src/safety.ts) |
| SSH 执行 | [ssh-command-terminal.ts](../packages/adapters/src/ssh-command-terminal.ts) / [native-ssh-exec.ts](../packages/adapters/src/native-ssh-exec.ts) / [native-ssh-pty.ts](../packages/adapters/src/native-ssh-pty.ts) |
| 输入队列 | [task-input-queue.ts](../apps/desktop/src/worker/task-input-queue.ts) |
| 既有架构文档 | [CURRENT_ARCHITECTURE_MAP.md](CURRENT_ARCHITECTURE_MAP.md)（第 8 节有官方工具表） |
