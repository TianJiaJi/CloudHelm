# G4 停用与恢复手册（G4-C 交付）

- 适用范围：CloudHelm 桌面端受控切换（升级 / 回退 / 停用）时的人工操作口径。
- 入口对照终版：[G4_ENTRYPOINT_MATRIX.md](G4_ENTRYPOINT_MATRIX.md)。会话绑定的远端写路径唯一，无 legacy 旁路写入口；本手册不引入第二审批权威、计时器或派发路径。
- 演练证据：`Tests/desktop/worker/g4-recovery-cutover.test.ts`（G4-05 三场景）。

## 1. 停用流程

按顺序执行，任一步失败即停在该步，不得跳步：

| 步骤 | 操作 | 判定 |
| --- | --- | --- |
| 1. 关闭新派发 | 停止新建/续跑任务（不再发起 `start-task`）；在跑会话由用户显式停止 | 停止后无新的远端操作提案经 SafetyGate 放行 |
| 2. 结算或挂账在跑操作 | 已交接且能观察到退出的等其归账；观察不到的保持 `unknown`，**不**按未执行处理 | 未决操作满足 `operationNeedsVerification`（`unknown` 或 `failed` 且 `effects !== 'none'`，无 `reconciledAt`） |
| 3. 保留审计与未决账 | SQLite 库（`operations` / `tasks` / `request_budget_receipts` / `terminal_logs`）与 Pi 会话 JSONL 原样保留；不清理、不重建 | 审计行数与未决清单与停用前一致 |
| 4. 必要时只读打开历史 | 用**不高于数据版本的构建**打开旧库核验；对未知结果只做只读核验（`df -h` 类 readOnly 在写锁保持时仍放行） | 任何写操作在未决操作处置前被 `unresolved-prior-operation` 阻断 |

约束：

- 停用不是删除。历史 `answered` / `failed` 记录不能当作未决操作已结清的证明（[G4_ENTRYPOINT_MATRIX.md](G4_ENTRYPOINT_MATRIX.md) §4 三态标记）。
- 恢复只做授权的只读核验；处置（对账 / 风险接受）必须显式记录 `reconciledAt` 与 `reconciliation`，且不把 `unknown` 改写成成功。
- 处置后才可重新提出经独立审核的新操作；对账不自动批准任何后续提案（新提案各自走完整审核）。

## 2. 回退条件

只有**同时**满足以下条件，才允许回退到旧版本可写运行：

1. **读写兼容已证明**：数据 `schema_migrations` 最大版本不高于旧构建支持的 `LATEST_SCHEMA_VERSION`（降级守卫：更新版本数据在旧构建下显式拒绝打开，不静默重建空库）；Pi 会话 JSONL header 版本在旧 SDK 可恢复。
2. **锁与审计完整**：未决操作清单（含 `reconciledAt` / `reconciliation`）与操作审计无缺行；每个已交接操作恰有一次 transport 交接记录；无重复派发痕迹。
3. **在旧构建下通过 G4 回归**：至少运行 G4-01~05 契约测试子集并全部通过。

禁止事项：

- **禁止用恢复旧备份抹去切换后已发生的远端操作**。备份会把数据库回拨到“未派发”状态，而远端副作用已经发生——这会诱导重复派发。备份只可用于离线取证，不可作为运行数据。
- **禁止真实业务双写**。新旧实现不得并行对同一主机会话掌权；每个可写会话任意时刻只有一个后端执行权威。
- **禁止在不兼容时强行可写**。不兼容用前向修复（升级构建）或只读打开；降级守卫的拒绝是预期行为，不是故障。

## 3. 不兼容演练口径（v17 副本）

以“新构建写入、旧构建打开”为标准演练（`g4-recovery-cutover.test.ts` 第三条）：

1. 数据库被写入 `schema_migrations` 版本 > 当前构建 `LATEST_SCHEMA_VERSION`。
2. 旧构建 `SqliteStore` 打开即抛错（`... is newer than this build supports ...`），重复打开拒绝稳定。
3. 审计与未决账原样保留（记录行、版本标记均未被改写），可只读取证。

## 4. 删除项证据（无 legacy 写路径）

依据 [G4_ENTRYPOINT_MATRIX.md](G4_ENTRYPOINT_MATRIX.md) §3/§5：

- G0 前直发 SSH 命令路径、旧版 `resumeConversation` 直连重试、旧审批旁路均已移除，调用链由 `Tests/desktop/worker/g4-single-write-path.test.ts` 反证固化。
- 因此本手册**没有需要删除的旧写入口**：不存在版本路由或双运行时，停用即停止唯一写路径（`start-task` → `TaskRunner` → `SafetyGate` → `HostSerialExecutor` → SSH transport）。
- 合法人工终端与只读历史入口不在停用删除范围（人工通道绑定任务与代次，G3 已验收）。

## 5. 恢复（重新启用）检查单

1. 升级或回退到目标构建后，先只读打开数据：确认审计完整、未决清单与停用记录一致。
2. 对每个未决操作显式处置：只读核验远端实际状态 → 对账（`reconciliation.kind: 'evidence'`）或人工风险接受（`'risk-accepted'`，经 `acceptOperationRisk` + `commit-operation-risk` 两步持久化提交）。
3. 处置后逐个验证写锁释放：同风险域新写恰好放行一次，readOnly 全程可用。
4. 恢复任务走 `start-task(restored)`；`running` / `waiting-review` 遗留状态启动期改写为 `recovering`，需人工核验后才续跑。
