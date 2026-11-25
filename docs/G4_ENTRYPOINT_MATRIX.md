# G4 入口对照表（G4-A 交付）

- 基线：dev@272b37a + Pi 1.6.0（24ed086 之后）
- 调研方法：全库静态检索 + 现有契约测试交叉验证（`Tests/desktop/worker/g4-single-write-path.test.ts` 固化）
- 结论先行：**会话绑定的远端写路径唯一**，无 legacy 旁路写入口；旧写入口（G1 前的直发路径）已在历史批次移除，本表给出证据链。

## 1. 唯一写路径调用链（实测）

```
Renderer
  └─ ipcMain（64 处 handle + 2 处 on，apps/desktop/src/main/）
      └─ conversation-ipc / terminal-ipc / host-ipc（Main 进程）
          ├─ 新任务：conversation-ipc.ts:106 → runtime.call({ method: 'start-task', ... })
          └─ 恢复任务：conversation-ipc.ts:81 → runtime.call({ method: 'start-task', restored: true, ... })
RuntimeBridge（utilityProcess.fork runtime.js）
  └─ Worker server.dispatch（apps/desktop/src/worker/server.ts，37 个 case）
      └─ case 'start-task'（server.ts:244）
          ├─ :246 会话绑定校验（Native session binding required）
          ├─ :248 幂等守卫（tasks.has → 'Task is already active'）
          ├─ :249-292 构造 TaskRunner（commitInput/commitOperation/budget 三确认客户端，
          │              均绑定 call.task.id，跨会话投递即拒绝）
          └─ :294 runner.start(...)
TaskRunner
  └─ IntentManager / ExecutionScheduler（编排）
      └─ SafetyGate（packages/application/src/safety-gate.ts，统一放行/拒绝）
          └─ HostSerialExecutor（同主机串行执行 + 写锁 preflight）
              └─ SSH transport（唯一外发通道）
```

- `start-task` 在 Main 侧仅 2 个调用点（conversation-ipc.ts:81 恢复、:106 新任务），Worker 侧 1 个 dispatch 分支（server.ts:244）。
- 任何 Agent 发起的远端变更必经 SafetyGate；`terminal-input`（humanIntent）走人工终端通道，不经 SafetyGate 的 Agent 决策面，但终端本身绑定任务与代次（G3 已验收）。
- 写锁：`task-operation-preflight.ts` 对同主机未决操作阻塞新写（`hostBlocked` → failureKind `unresolved-prior-operation`），换路线不绕锁。

## 2. dispatch 写入面分类（37 case）

| 类别 | case | 远端写入 |
| --- | --- | --- |
| 任务生命周期 | start-task / resume-task / authorize-task / stop-operation / delete-task | 经 TaskRunner→SafetyGate |
| 输入投递 | task-message / answer-clarification / cancel-clarification / cancel-queued-input | 会话内输入，写入经 commitInput 确认 |
| 终端 | open-terminal / close-terminal / terminal-input / stop-terminal / resize / terminal-replacement | 人工通道（humanIntent）或 Agent 经 SafetyGate |
| 审批 | request-approval / cancel-approval / extend-approval（内部） | 只影响内存审批态 |
| 连接 | connect / test-host / update-host-safety / update-conversation-review-mode | 只改连接与策略，不写远端文件 |
| 只读 | list-remote / read-log / has-task 等 | 无写入 |
| 恢复 | resume-task / recovery 相关 | 经同一 TaskRunner→SafetyGate 链 |

无任何 case 绕过 SafetyGate 直接触发远端写入；`list-remote`/探针类只读操作也经 `resolveRemoteReadTarget`+`assertRemoteReadAllowed` 的读保护。

## 3. 旧写入口清理状态（G4-C 预登记）

| 历史入口 | 状态 | 证据 |
| --- | --- | --- |
| G0 前直发 SSH 命令路径 | 已移除 | 全库无第二条 `ssh.exec` 业务调用链（`inspectScript`/`execFixed`/`readFileForEdit` 均为受控读探针，由 server.ts:271-292 封闭注入） |
| 旧版 `resumeConversation` 直连重试 | 已移除 | 断线后不自动重连；恢复必须经 Main 重新 `start-task(restored)` |
| 旧审批旁路（批准后直接重放） | 已移除 | 批准仅产生 RecoveryDecisionRecord，重放必须走新操作 + SafetyGate 复核 |
| `agent.abort()` 后直接重发 | 禁止（AGENTS.md 约束） | unknown 结果先核验；测试矩阵见 G4-04 |

## 4. 旧状态标记（升级源三态）

对应 G4-01 升级场景，旧库任务/操作在 HEAD 下的恢复语义：

| 旧状态 | 三态标记 | 依据 |
| --- | --- | --- |
| task: paused / waiting-user / failed / answered | 可续跑 | `start-task(restored)` 重建会话，Pi 会话文件完好即可继续 |
| task: running / waiting-review（进程已死） | 需人工核验 | app-state.ts:768-771 启动期改写为 `recovering`，提示核验远端状态 |
| operation: succeeded / failed（含 reconciledAt） | 只读（可归档） | 终态记录，不参与恢复决策 |
| operation: proposed / approved（进程已死） | 需人工核验 | app-state.ts:767-768 启动期经 `recoverOperation` 改写，标记远端结果待核验 |
| operation: running / unknown | 需人工核验 | 写锁保持；恢复决策必须显式（对账或放弃），不自动重放 |
| 会话 JSONL header version 不匹配 / 损坏 | 只读（拒绝恢复） | `openSessionStorage` 拒绝，转人工 |
| schema_migrations max > 16 | 只读（拒绝打开） | 降级守卫 |

## 5. 反证测试

`Tests/desktop/worker/g4-single-write-path.test.ts` 固化以下不变量：

1. 生产源码中 `start-task` 恰有 2 个 Main 侧调用点 + 1 个 Worker dispatch 分支。
2. `dispatch` 的 `'start-task'` 分支含 `tasks.has` 幂等守卫与会话绑定校验。
3. SafetyGate 是 `HostSerialExecutor` 之前的唯一放行组件（检索 SafetyGate 调用链）。
4. 不存在绕过 SafetyGate 的 `ssh.exec`/`execScript` 业务直发调用点（封闭探针白名单除外）。

源码结构变化时该测试失败，强制更新本表。
