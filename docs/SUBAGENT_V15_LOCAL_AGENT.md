# 子代理 v1.5 设计定稿：本地通用 Agent

> 状态：定稿（含两轮评审修正、变更单六条、评审二轮八处缝隙修正）。
> 取代关系：本文件取代 v1.4 咨询式子代理设计（`docs/G6_EXTENSION_DESIGN.md` 子代理章节，该章保留作历史对照）。
> 实施计划见 `.deveco/plans/1795938385247-jolly-wizard.md`（P0–P11 十二阶段）。

## 1. 定位与哲学

v1.4 子代理是无工具的单请求咨询通道（`delegate_analysis`）。v1.5 把子代理重构为**运行在用户本地电脑的嵌入式 PI 通用 agent**：主 agent 经 delegate 五件套异步编排，子代理用本地工具（shell/文件）、MCP、Skills、curl 完成调查与备货，产物经 `push_artifact` 受控推送远端，主 agent 的本地文件能力全部退役（零本地）。

设计哲学：**结构边界 + 提示词引导 + 全留痕 + 可杀 + 修复梯子**。

- **结构边界**：主 agent 工具面上不存在任何本地文件工具；子代理不持有目标主机 SSH 通道与凭据。
- **提示词引导**：workspace 纪律、不外发、高危慎用——提示词是防线之一但不是结构保证（见 §9 诚实性标注）。
- **全留痕**：准确表述为"**事件级摘要镜像 + session.jsonl 完整回放**"——子代理每个动作在主时间线有摘要镜像（过 `redactOutput`），完整原文只在子代理会话文件里可回放。
- **可杀**：用户与主 agent 随时经 UI 或 `delegate_kill` 终止；pending 推送与挂起提问随 signal 中止。
- **修复梯子**：ssh 旁路、凭据隔离等按既定策略列为后续梯级，触发后再做；首版不引入结构性拦截。

关于 SafetyGate 的准确表述：**子代理的本地操作无门控；`push_artifact` 是子代理唯一受控远端影响通道，经统一 SafetyGate 逐笔审批；子代理不持有目标主机 SSH 通道与凭据。**

## 2. 总体架构

```
主 agent（远端 owner，零本地文件能力）        子代理（本地 owner）
  delegate_spawn ──即时 {agentId,running}──▶ LocalAgentManager（worker）
  delegate_send  ──idle:新指令 / needs_input:回答─▶  ├─ SubagentJobs 台账
  delegate_kill  ──────────────────────▶  │    ├─ receipt 落账（submit_handoff 时写入）
  delegate_wait  ◀─台账事件唤醒 race──────  │    ├─ pendingQuestion 落账（ask_main 时写入）
    done→收据 / needs_input→问题 /          │    └─ per-agentId 事件信号
    超时→running+latestAction              ├─ LocalAgentSession（adapters：嵌入 createAgentSession）
  delegate_status ◀─即时快照（永不阻塞）──     │    ├─ 内置 8 工具白名单
                                            │    ├─ submit_handoff / ask_main / push_artifact
                                            │    ├─ MCP 扩展 + Skills 物化
                                            │    └─ streamFunction→meterModelRequest（purpose='subagent'）
                                            └─ 事件级摘要镜像 subagent-action → main → renderer 子代理卡片
jobEvents 搭车：subagent finished / subagent needs input
```

依赖方向遵守 AGENTS.md：contracts 定义类型与 runtime call；core 定义收据纯校验与 purpose 扩展；adapters 封装 PI 嵌入运行时；desktop worker 持台账与工具；main 持记录与 IPC；renderer 只投影。

## 3. 工具面

### 3.1 主 agent：delegate 五件套

| 工具 | 参数 | 语义 |
|---|---|---|
| `delegate_spawn` | `{ briefing, targetHostId, kind: 'prepare'\|'research' }` | **即时返回** `{agentId, status:'running'}`。校验：活跃 ≤2/任务、任务运行中、workspace 建好、首 turn 入队。**简报必须自足**（工具 schema 描述钉死）：目标与验收标准、必要背景摘录、文件清单（选区与任务下载目录）、prepare 的推送目标与工作语言——子代理看不到主 agent 对话历史 |
| `delegate_send` | `{ agentId, message }` | **双语义**：`needs_input` 态=回答投递（resolve 挂起的 ask_main），返回 `{status:'answered'}`；`idle` 态=新指令入队触发新 turn，返回 `{status:'running'}`；`running` 态=isError 拒绝；终态与迟到投递=isError 并提示原因。均即时返回 |
| `delegate_kill` | `{ agentId }` | `session.abort()` + dispose；迟到收据丢弃（仅 kill 语义）；pending 推送与挂起提问随 signal 中止 |
| `delegate_wait` | `{ agentId, timeoutSeconds? }` | **合流点**。默认 60s、单次上限 300s。入口先查台账（done/needs_input/存档态秒回）；running 时对**台账事件信号、timeout、pi abort 信号三路 Promise.race**；超时返回 `{status:'running', elapsedMs, latestAction}`；阻塞期间零模型请求；用户 Esc（pi 原生 AbortSignal）→ 主 agent 回对话，子代理照跑、收据照落账 |
| `delegate_status` | `{ agentId }` | 即时快照 `{ status, recentActions[], receipt?, pendingQuestion? }`，永不阻塞；recentActions 带内容摘要+时间戳（worker 侧环形，最近 20 条） |

**wait 唤醒硬性规约**：唤醒 = 台账事件（收据落账 / ask_main 发起）信号与 timeout 的 race，**禁止 sleep(timeout) 后再查台账**——"守在门口快递一到立即开门"，不是"定闹钟睡醒再看门口"。LocalAgentManager 在 submit_handoff 落账、ask_main 发起时按 agentId 触发信号。P3 单测以"早完成早返回"硬断言钉死（子代理 5s 完成，wait 须 ~5s 返回而非满 timeout）。

### 3.2 主 agent 本地能力退役（零本地）

| 能力 | v1.4 | v1.5 |
|---|---|---|
| 本地读 / 列 | `read_selected_text_file` / `list_selected_directory` | 子代理（spawn 简报引用选区路径） |
| 本地加工 / 备货 | 无 | 子代理（workspace 内写，产物入 `artifacts/`） |
| 产物推送远端 | 无此链路 | 子代理 `push_artifact`（§8） |
| 选区文件原样上传 | `upload_selected_file` / `file` 工具 upload action | 子代理 cp 进 artifacts → `push_artifact` |
| 查看远端文件内容 | `file.read` / `file.download` + 本地读 | **`file.read` 远端读（主 agent 保留，不落盘）；download 仅当文件需落盘加工**——收据含 localPath → spawn 子代理（简报引用该路径）→ 子代理加工 → 产物 push；任务下载目录列入子代理读范围（D7 注入） |

退役对象：`read_selected_text_file`（`pi-selected-read.ts`）、`list_selected_directory` / `upload_selected_file`（`remote-tools.ts`）、`file` 工具 upload action、`LocalFileAccess` 执行层。选区（`task.localScopes`）保留为**投影事实**：路径清单进主 agent 提示词（写 spawn 简报用），不再有工具层强制。

### 3.3 子代理

- **pi 内置 8 工具白名单**：`read/bash/edit/write/grep/find/ls/powershell`（`noTools:'builtin'` + `tools:['+name']` 修饰符模式；Windows 上 bash 依赖 git bash、powershell 为主路径，两者都注册）。
- `submit_handoff`：收据强制收口（§11），落账台账并触发 wait 信号。
- `ask_main`：双向询问（§6）。
- `push_artifact`：产物受控推送（§8）。
- `propose_skill`：技能提案反哺（v1.5 组合增强）。复用主 agent 同一工具与审核链：提案以 `skill-draft-proposed` 事件（taskId=父任务）进入 stageSkillDraft → 用户在 设置 → Skills 审核 → 发布后经 §15 注入机制惠及后续子代理。工具描述为子代理专用文案（鼓励主动沉淀），主 agent 版描述保持按需提案。
- MCP 与已发布 Skills 自动接入（§15）。

## 4. 生命周期与状态机

**状态机**：`running | needs_input | idle | done | failed | recycled | killed | interrupted`。

- **spawn 即时返回**（推翻 v1.4 阻塞式"Promise 以收据 resolve"）：阻塞式下 ≤2 并发配额形同虚设、场景二交错窗口冻结、主 agent turn 中断收据随死 Promise 丢失——异步化 + 台账落账解决三者的根源。
- **打断安全**：主 agent turn 中断（Esc）≠ 任务结束——wait 经 pi abort 信号打断，主 agent 回对话，子代理照跑、收据照落账，下轮 status/wait 续上。
- **闲置回收**：默认 10 分钟（常量可调），自子代理 turn 结束起算；父任务主 agent 回合进行中**顺延**（场景一"配置验证→send 重查"循环保护）；`needs_input`（turn 挂起中）**不计闲置**；到点状态 `recycled`，会话文件保留、不可再 send。
- **父任务结束**（完成/中止）：活跃子代理统一 abort + dispose（kill 语义），迟到收据丢弃，状态 `interrupted`。
- **重启恢复**：running→`interrupted`；已落账 receipt 保留（done 态跨重启可见）；终态不可 send/answer（isError + 原因）。
- **配额**：活跃 ≤2/任务；每请求经 `meterModelRequest` + `budget.reserve`，`maxRetries: 0`，purpose 新增 `'subagent'`（仅审计区分）；子代理会话用独立 SettingsManager（compaction 开启）。

## 5. 台账与合流

SubagentJobs 记录扩展两个持久化字段：

```
receipt          按 agentId 存最新一条收据（submit_handoff 落账时写入）
pendingQuestion  按 agentId 存当前挂起的 ask_main { question, options?, askedAt }
```

- `delegate_wait` / `delegate_status` **一律从台账取，不从任何调用的返回值取**——台账是快递柜：收据先入柜，谁、什么时候来取都拿得到；主 agent 中断重启，下一轮 status 一查就续上。
- **"迟到收据丢弃"仅限 kill（及父任务结束处置）之后**；主 agent turn 中断不杀子代理，收据和挂起问题必须落账。

## 6. ask_main：双向询问

子代理遇到必须由主 agent/用户裁决的事项时，挂起当前 turn 提问，拿到回答后继续。与 `delegate_wait` 完全对称：主等子用 wait，子等主用 ask_main，同一套机制镜像（回合制、事件唤醒、超时上限、台账持久化、可打断）。**不是自由聊天通道**——一问一答一继续。

```
ask_main { question, options?, timeoutMinutes? }   // 默认 10 分钟，上限 30
1. 子代理当前 turn 暂停：工具调用挂起，等待回答（期间零模型请求）
2. 问题写入台账 pendingQuestion + 镜像事件 kind:'request'（过 redactOutput，截 2000）
   + jobEvent 'subagent needs input'
3. 回答经 delegate_send（needs_input 态）或 UI 回答入口（用户直接裁决）→ 台账写 answer
   → 挂起的工具 Promise resolve，answer 作为工具结果返回子代理，turn 继续
4. 超时无回答 → 立即清 pendingQuestion，工具返回 {status:'timeout'}，
   子代理自行决策并在收据 alternatives 中记录；状态自 needs_input 回 running
5. kill → 工具 isError，任务按 failed 处理（无收据）
```

**竞态显式定义**（评审二轮 #4）：
- **迟到投递**：对已超时（已清账）或已回答的 ask 再投递（send 的回答分支或 UI 直答）→ 一律 isError 并提示原因（"问题已超时自决" / "问题已被回答"）。
- **重启后 `interrupted` 态**：挂起的 Promise 已随进程消失——send/answer 一律 isError。
- **单挂起限制**：同时最多 1 个挂起问题（sequential 工具执行结构上保证）；禁止连环提问把决策推回主 agent（提示词纪律）。

**使用纪律**（进子代理系统提示词）：

```
必须问：不可逆操作前的确认（删除/覆盖/外发）、需求本身有歧义、
        两个候选各有实质代价需权衡
不该问：能自行验证的、有默认惯例的、收据 alternatives 能承载的事后权衡
限制：  同时最多 1 个挂起问题；禁止连环提问把决策推回主 agent；
        超时未获回答时自行拍板并在收据 alternatives 中写清选择理由
```

**UI 回答入口路由**：needs_input 卡片的回答入口为用户直接裁决通道——renderer → IPC → runtime call `answer-subagent` → 台账写 answer + resolve 挂起 ask_main，**不经主 agent 模型**；`delegate_send` 是主 agent 裁决通道。两通道汇于同一台账 resolve，先到先得，第二投递在已回答后 isError 拒绝。依据：ask_main 语义即"主 agent/**用户**裁决"，用户权威动作直连（与审批卡、kill 同模式），不绕经模型转述。

## 7. 编排纪律（主 agent 提示词）

```
四种模式：
  串行：spawn → wait → 用收据                     （最常见）
  并行：spawn A, spawn B → wait A → wait B         （工具 sequential 执行下自然串行，语义等价）
  交错：spawn → 干远端准备 → wait                  （场景二主形态）
  后台：spawn → 干别的 → jobEvents 完成通知 → wait（秒回）取收据
超时处理（判据式，不是机械动作）：
  连续 3 次 wait 超时 → 必须 delegate_status 诊断，看 latestAction：
    正常（动作仍在推进 / 任务本就耗时，如大构建大包）→ 继续 wait
    异常（动作停滞 / 重复报错 / 长时间无新动作）→ 干预：
      可修   → delegate_send 给指导
      不可修 → delegate_kill 后重新 spawn，带修正后 context
  连续 6 次超时仍未决 → 上报用户或转向其他任务，禁止无限等待循环
禁止用 status 轮询打转
```

## 8. 产物推送 push_artifact（方案 A：子代理直接推送）

**执行链**：

1. **hostId 由后端从台账 spawn 上下文取**——子代理不可选主机（防 wander）。
2. **artifactPath 校验**：realpath 限定 workspace `artifacts/` 内、常规文件。
3. **预哈希 pass（审批前）**：O_NOFOLLOW 打开产物顺序读一遍计算 bytes + sha256（本地盘一次额外读，成本可控）——审批卡信息完整的前提。
4. 构造 `ProposedOperation kind:'upload'`（delegationId/toolCallId 标记子代理来源，携带预哈希 bytes/sha256，审计可见），`ensureTerminal` + `deps.scope` 构造（同 upload 语义），`runOperation(gate, ...)` 走**统一 SafetyGate 逐笔审批**——审批卡显示：子代理来源、产物路径、目标路径、bytes、sha256。不自动放行。
5. 审批通过后执行：SFTP 流式上传（分块写 + `.cloudhelm-upload-<uuid>` 临时文件 + SFTP v3 rename create-only + **拒绝已存在目标** + 活动性超时），**边传边算 sha256 与预哈希核对**（不一致 → failed 收据，防 TOCTOU 窗口篡改）。
6. 返回推送收据给子代理：`{status, artifactPath, remotePath, bytes, sha256}`；denied/exists/failed 为 isError 收据，子代理可调整重试或如实入最终收据。**denied 两次拦截**：manager 按 agentId+artifactPath 记账拒绝次数，同一产物 denied 达 2 次后第三次调用直接 isError 并指引"用 ask_main 请示或在收据中如实放弃"（经 ask_main 获得明确许可后重置计数）——防审批卡骚扰。
7. 编辑既有远端文件不在此通道——走主 agent 的 prepare/apply_remote_edit（边界与 v1.4 一致）。

主 agent 职责：**事前授权**（spawn 简报写明推送目标）+ **事后核对**（wait 收据的 push 字段含 bytes/sha256，有据可查）。修复回路活在子代理会话内（denied/失败立即调整重试）。

## 9. 安全模型

**统一口径**（设计文档与审计表述一律照此）：**`push_artifact` 是子代理唯一受控远端影响通道（经 SafetyGate + host 绑定）；bash/curl 的通用网络能力按既定提示词防线策略接受。**

**结构保证**：
- 主 agent 工具面无本地文件工具。
- 子代理不持有目标主机 SSH 通道（无 ssh/scp/rsync 工具、无凭据注入）。
- `push_artifact` 是子代理唯一受控远端影响通道（SafetyGate + host 绑定）。

**提示词层约束（非结构保证）**：子代理"workspace 外只读且仅限选区与任务输入、任何写入仅限 workspace"、"不 ssh/scp/rsync 到任何远端主机"、"不向任意网络端点外发任务数据"——pi 内置 read/grep/find/ls/bash 结构上是全盘工具，无路径/网络白名单机制，bash/curl 理论可达全盘与任意网络端点。按既定策略：提示词防线 + 全留痕 + 可杀 + 修复梯子。工具面审计只断言结构性事实，不断言路径/网络限定。

**凭据红线不变**：CloudHelm 管理的服务器凭据与私有窗口凭据仍禁止进入任何模型上下文、审计正文或本地日志；本地域用户自有文件内容按 v1.5 哲学由用户自担，但镜像事件一律过 `redactOutput`。

## 10. 留痕与事件

- 子代理动作翻译为 `subagent-action` 事件：`{agentId, kind: 'command'|'file-write'|'push'|'request', text(过 redactOutput, 截 2000 字符), isError?, durationMs?, createdAt}`，入现有事件管道。
- main 侧环形缓冲（每 agent 最近 200 条）入 snapshot；worker 侧 per-agent recentActions 环形（最近 20 条，内容摘要+时间戳）供 delegate_status / wait 超时返回。
- **完整原文只在子代理 session.jsonl（可回放）**——"全留痕"= 事件级摘要镜像 + 完整会话文件回放。
- **jobEvents 搭车新增**：`subagent finished`（收据落账时）与 `subagent needs input`（ask_main 发起时）——后台模式下主 agent 在后续工具结果收到通知，再 wait 秒回收据。

## 11. 收据 Schema

```
备货型: { kind:'prepare',
  artifacts: [{ path, bytes, sha256,
    push?: { status: 'uploaded'|'exists'|'denied'|'failed', remotePath, bytes, sha256 } }],
  verification: { checks:[...], results }, modifications:[...] }
调查型: { kind:'research', conclusion, evidence:[...], alternatives:[...], validity }
```

- `submit_handoff` 工具参数即 schema（TypeBox 纯校验，core）；校验失败返回 isError 让子代理自修。
- **收据=delegate_wait 的工具结果（从台账取）**；spawn/send 即时返回。
- push 字段含 bytes/sha256：uploaded 携带实际上传值，denied/failed/exists 携带预哈希值——主 agent"事后核对"有据可查。
- 未推送产物无 `push` 字段（主 agent 核对即可发现）；ask_main 超时自决的选择记录于 `alternatives`。
- 未收口（kill/预算尽）：无收据落账，wait/status 返回存档态。

## 12. SFTP 传输限制分类与解除

原则：**SFTP 传输通道不设人为大小上限——协议能传多少就传多少，磁盘与链路是唯一边界；上下文界与完整性界是模型/安全机制，不是传输限制。**

| 限制 | 现值 | 定性 | 处置 |
|---|---|---|---|
| `file.download` 上限 | 64 MiB | 人为传输限制 | **解除**（机制已流式）；解禁后加提示词级护栏：下载前 size 已知（remote stat），超 1GiB 先向用户确认 |
| 手动 SFTP 单文件上限 | 1 GiB | 人为传输限制 | **解除**（已分块流式） |
| 手动 SFTP 总超时 | 9 分钟固定 | 解除大小限制后的正确性问题 | **改活动性超时**（无分块进展 60 秒才失败，用户可取消） |
| 手动 SFTP 批量数 | ≤16 文件 | 人为批量限制 | **解除**（保留路径校验、重名拒绝等防呆） |
| `file.ls` 截断 | 500 项 | 操作性限制 | **加游标分页**（500/页 + nextCursor），去截断丢失 |
| `withSftpSession` 默认死线 | 30 秒 | **潜伏缺陷**（慢链路大传输今日即可复现） | 传输场景改**活动性超时模式**（每成功分块重置计时器） |
| `file.read` 单次上限 | 1 MiB + offset 续读 | 模型上下文界（累计可无限读完） | 保留 |
| `file.write` 上限 | 1 MiB | 模型输出物理上到不了，防御性界 | 保留 |
| 受控编辑整文件界 | 1 MiB（`FILE_MAX_BYTES`） | 哈希授权+备份完整性模型；大文件编辑走 shell 通道无界 | 保留 |

## 13. UI 呈现（子代理卡片）

- **创建**：`delegate_spawn` 工具调用投影为**子代理卡片**（非普通工具卡）；spawn 即时返回的同时卡片即时出现在任务详情区（与后台作业卡同级、按创建时间排列），**跨主 agent turn 存活**，由 `subagent-action` 镜像事件驱动实时更新直到终态。卡片按 agentId 唯一；≤2 并发上限使卡片数可控。
- **内容（自上而下）**：标题行（简报首行摘要、目标主机徽标、kind 徽标、状态徽标、耗时计时）→ 动作留痕折叠列表（kind 图标 + 内容摘要 + 时间戳 + isError 红标，running 中实时滚动）→ needs_input 高亮区（问题内容 + options 选项按钮 + 自由文本回答入口 → `answer-subagent` 用户直答 + 说明"也可由主 agent 经 delegate_send 回答"）→ done 收据展示区（prepare=artifacts 表格含推送结果列；research=结论 + 证据/备选折叠）→ 终态样式（failed/killed/recycled/interrupted 灰化 + 状态说明 + 会话文件保留提示）→ kill 按钮（右上角，确认层防误触，走现有 stop IPC）。
- **push 审批卡**：走现有 SafetyGate 审批卡流，卡上标注子代理来源（agentId + 简报摘要）、产物路径、目标路径、bytes、sha256（预哈希 pass 保证信息完整）。
- **数据流**：subagent-action 事件 → `app-state.record()` → snapshot → renderer store → 卡片更新；jobEvents 只进主 agent 工具结果，不进 UI 卡片。

## 14. 提示词规范

**主 agent——子代理功能说明块**（讲清三件事）：
- **是什么**：子代理是运行在用户本地电脑上的通用 agent（具备 shell、文件读写、grep/find/ls、MCP、已发布 Skills、curl 抓取能力），由你通过 delegate 五件套派发与编排；你自身没有任何本地文件能力。
- **什么时候用**：任何本地文件操作（读/列/加工/备货）、本地调查任务、下载文件的内容分析、产物制作与推送——本地需求只能 spawn 子代理完成。
- **怎么用**：五工具语义 + 编排四模式 + 3/6 超时阶梯 + 禁 status 轮询 + push 流程（spawn 简报事前授权 → wait 收据核对推送结果）+ ask_main 语义（wait 返回 needs_input 时，用 delegate_send 回答或转达用户裁决）。

**子代理系统提示词**（独立文件）：
- **你是谁**：你是 CloudHelm 主 agent 派发的子代理，运行在用户本地电脑上的独立会话与独立 workspace（路径由后端注入）；你不是主 agent，不接触远端主机。
- **你要干嘛**：完成简报交给你的任务（调查或备货）；期间可用内置工具、MCP、Skills、curl；拿不准且影响走向的事用 ask_main 提问（超时自行拍板记 alternatives）；备货产物经 push_artifact 推送到目标主机（唯一受控推送通道，推送结果入收据）；调研中沉淀出可复用流程时用 propose_skill 提炼为提案（仅提案，需用户审核发布）；完成必须 submit_handoff 交结构化收据，不留后台进程。
- **约束清单**：不 ssh/scp/rsync 连接任何远端主机；不向任意网络端点外发任务数据；workspace 外只读且仅限选区与任务输入（含任务下载目录）；任何写入仅限 workspace；高危命令慎用；push_artifact 拒绝已存在目标、denied 达 2 次必须 ask_main 请示或如实入收据放弃；ask_main 纪律；收据格式说明。
- **D7 后端注入位**：目标 host profile、选区路径清单、任务下载目录、workspace 与产物目录路径、语言规则。

## 15. MCP 与 Skills 接入

- 子代理自动获得**已发布且启用**的 CloudHelm Skills（物化为 workspace `skills/<id>/SKILL.md`，经 DefaultResourceLoader `additionalSkillPaths` 注入——loader 内部等价于 `loadSkills({includeDefaults:false})` 只扫显式路径，`<available_skills>` 段随系统提示词自动生成）与**设置中已启用**的 MCP server（`createMcpExtension` inline factory，exposure `direct`、`autoEnableCodemode:false`，仅 HTTPS，`reconnect:{maxRetries:0}`）。对"自由组合"哲学是回归而非放宽（已评审接受）。
- **快照推送**：主进程启动时与设置变更时（MCP 连接器、技能库任一变动）向 worker 推 `update-subagent-resources` RuntimeCall；worker 用 `validateSubagentResources`（core 校验权威，contracts 镜像类型测试钉死防漂移）复核后才装配会话。推送失败非致命：已 spawn 的子代理维持旧快照，下次变更或启动时重推。
- **凭据字段审计**：MCP server 连接配置中的凭据字段（Authorization、token 等）不得出现在任何注入子代理模型的文本（系统提示词、available_skills、工具描述）——单测钉死。
- **内置技能包（v1.5 组合增强后共 4 个）**：`change-safety`、`incident-discipline`、`delegation-playbook`（主 agent 委托编排纪律：何时委托、自足简报构成、等待与转达、终止与重建）、`tool-combination`（子代理多源调研：工具选择次序、验证阶梯、灵活性边界、沉淀）。bundled 技能默认启用，主 agent 与子代理共用同一技能库。
- **技能反哺闭环（v1.5 组合增强）**：子代理 `propose_skill` 提案 → `skill-draft-proposed` 事件（taskId=父任务，运行中）→ main 复用既有 stageSkillDraft 审核 → 用户批准发布 → 技能库变更触发快照重推，后续子代理经物化注入自动获得。跨会话自改进，审核权始终在用户；提案上限（每任务 ≤3、发布 ≤48）沿用既有防线。

## 16. 模型配置

子代理模型默认**继承对话模型**；v1.5 P10 已实现独立配置（已完成，非预留）：设置页"子代理模型"段（`model-settings.tsx`）持久化到 `settings` bucket `subagent-model` 键（`apps/desktop/src/main/subagent-model.ts`），记录含 `credentialRevision` 快照——密钥/地址轮换后 drift 显式报错，要求重新保存或清除选择，不静默换计费账户。保存时向所有运行中任务推送 `set-subagent-model`（push 失败按既有策略 pause 全部任务）；只影响未来 spawn，运行中子代理保持原模型。deepseek 走 openai-completions function calling 与 pi 工具循环完全兼容（已实测），"须 Anthropic/OpenAI/Gemini"前提不成立。

## 17. 观察指标与回滚

- **观察指标**：spawn 中纯单步 read/list 型任务占比（上线后统计）。**≥40%（常量可调）触发恢复 `read_selected_text_file` 的小回滚评估**。埋点已实现（P11）：每个 spawn 到达终态时，台账在其 `SubagentAgentRecord.usage` 上一次性盖章 `SubagentSpawnUsage`（`builtinActions`/`pushActions`/`askActions` 计数 + 严格标志 `singleReadLookup`——整条镜像流恰好是一次成功的 `read`/`ls` 内置执行且无其他动作）。`usage` 随台账持久化进 `subagent-agents` bucket，占比 = Σ`singleReadLookup` / Σ带 `usage` 记录，可离线统计；被重启打断的 spawn（无终态盖章）不入分母。镜像事件同时携带 `tool`（产生镜像的工具名）与 `phase`（`start`/`end`；仅 `end` 计入分类），供 UI 与后续分析复用。
- **逃生门二**：push 审批流实测过重 → push_artifact 降频（提示词收紧）或评审后回退方案 B（主 agent 推送），不动其余架构。
- SFTP 解限与子代理主线独立，可单独 revert；旧链路删除放最后，删除前新旧并存。

## 18. 验收清单

| # | 项 | 判据 |
|---|---|---|
| I1 | 工具面结构性审计 | 主 agent 工具面不含任何本地文件工具（三工具不存在、`file` schema 无 upload action）；子代理工具面不含目标主机 SSH 通道；`push_artifact` 存在且执行链含 gate。断言只覆盖结构性事实 |
| I2 | 台账与合流 | 收据/挂起问题落账；wait 事件唤醒早完成早返回（~5s 非 ~timeout）；迟到收据仅 kill 丢弃；打断安全（wait 中断→收据照落→下轮秒查） |
| I3 | 留痕 | 事件级摘要镜像 + session.jsonl 完整回放：镜像过 redactOutput、截 2000、环形 200；完整原文只在会话文件 |
| I4 | 计量 | 每个子代理模型请求经父任务与全局预算计量（purpose='subagent'），`maxRetries: 0`；wait/ask_main 挂起期间零模型请求 |
| I5 | 推送安全 | push_artifact 唯一受控远端影响通道：逐笔 SafetyGate 审批（卡含 bytes/sha256）、host 绑定、产物域校验（artifacts/ + O_NOFOLLOW + 预哈希核对）、拒绝已存在、denied 两次拦截；安全组件失败不自动放行 |
| I6 | 生命周期 | 配额 ≤2；闲置回收顺延；needs_input 不计闲置；父任务结束统一处置；重启 running→interrupted 且已落账收据保留 |
| I7 | ask_main | 挂起/回答/超时清账自决（alternatives 记录）/迟到投递 isError/重启死态 isError；单挂起 |
| I8 | SFTP 解限 | download/手动 SFTP 无大小上限；活动性超时（慢链路不被 30s 掐断）；ls 游标分页；上下文界保留；download 超 1GiB 有确认提示 |
| I9 | 观察指标 | 纯单步 read/list 型 spawn 占比埋点可统计 |

## 19. P11 验收映射（I1–I9 → 证据）

> 场景一/二只是这套通用本地代理的两个示例用法；走查测试验证的是同一套通用机制（真实内置工具循环、异步编排、统一 push 审批），不含任何场景特判的产品代码。

| # | 证据 |
|---|---|
| I1 | `Tests/adapters/pi-local-agent-session.test.ts`（八内置 + 三自定义、无远程通道）；`Tests/desktop/worker/task-runner-authorization.test.ts`（主 agent 工具面无 `read_selected_text_file`/`list_selected_directory`/`upload_selected_file` 硬断言）；`Tests/desktop/worker/subagent-push-tool.test.ts`（gate 执行链、无 host 绑定不注入 `push_artifact`） |
| I2 | `Tests/desktop/worker/local-agent-manager.test.ts`（早完成早返回 <15s、已结算秒回 <2s、kill 后迟到收据丢弃、wait 打断安全）；`Tests/desktop/worker/subagent-orchestration-fixture.test.ts`（主 agent 侧 wait 超时阶梯 → status 诊断 → kill → respawn 合流取收据） |
| I3 | 按摘要镜像 + 回放验收：`Tests/adapters/pi-local-agent-session.test.ts`（镜像 redact/2000 截断/kind 映射、完整原文仅 session.jsonl）；`Tests/desktop/worker/local-agent-manager.test.ts`（ask 镜像 redact、台账保留原文）；main 侧投影 `SUBAGENT_ACTION_RING_MAX=200` 环形 |
| I4 | `Tests/adapters/pi-local-agent-session.test.ts`（每个模型请求计量一次 purpose=`subagent`、503 不自动重试）；`Tests/desktop/worker/local-agent-manager.test.ts`（kill abort 取消 in-flight 流后零后续请求；ask_main 挂起期间零模型请求） |
| I5 | `Tests/desktop/worker/subagent-push-tool.test.ts`（审批卡含 size/contentSha256、host 绑定失败闭合、artifacts/ 域校验、exists、denied 两次拦截转 ask_main、8MiB 流式、sha256 分歧 failed、kill 中止零上传）；`Tests/desktop/worker/subagent-scenario-walkthrough.test.ts`（场景二：卡上 bytes/sha256 完整 → 上传 → 收据核对一致） |
| I6 | `Tests/desktop/worker/local-agent-manager.test.ts`（配额上限、闲置回收落 `recycled`、父回合活跃顺延、needs_input 不计闲置、shutdown 统一处置且已落账收据保留、restore running→interrupted、send/answer 双语义） |
| I7 | `Tests/desktop/worker/local-agent-manager.test.ts`（挂起/回答/超时清账自决（alternatives 回投）/迟到投递与重复回答拒绝/redact；单挂起由 ask 结构保证）；`Tests/desktop/worker/subagent-orchestration-fixture.test.ts`（歧义任务先问后做，裁定记入收据） |
| I8 | `Tests/desktop/worker/remote-file-io.test.ts`（>64MiB download 无 maxBytes、显式预算仍生效、活动性超时接线、ls 游标分页）；`Tests/desktop/worker/manual-sftp.test.ts`（>1GiB sparse 恒等、>16 文件批、预哈希核对、staging 清理、SSH 连接绑定） |
| I9 | 本节 §17 埋点：终态 `usage` 盖章持久化可统计；`Tests/desktop/worker/local-agent-manager.test.ts`（纯单步 read 标志、bash/ask 不标、killed 计数、recycled/interrupted 盖章）；`Tests/adapters/pi-local-agent-session.test.ts`（tool/phase 镜像漂移守卫） |
