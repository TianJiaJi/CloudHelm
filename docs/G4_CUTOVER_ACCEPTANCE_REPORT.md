# G4 受控切换验收报告

**状态：G4-01 ~ G4-06 全部通过（本地契约矩阵 + 隔离 VM 真机补充）。** 任务书：[G4_CONTROLLED_CUTOVER_PLAN.md](G4_CONTROLLED_CUTOVER_PLAN.md)。

- 被测提交（`dev` 分支）：`24ed086`（Pi 1.6.0 升级与适配）→ `89b6169`（升级评估笔记）→ `dc82adc`（三源旧版 fixtures、入口对照表、单一写路径反证测试）→ `2ebf830`（fixtures 自包含修正）→ `f8c74fc`（G4-01 历史兼容契约）→ `e8f7d2f`（G4-02/03 审批切换与单一派发契约）→ `f2ad717`（G4-04 崩溃边界矩阵契约）→ `424c900`（G4-05 恢复停用演练与切换手册）→ 本批（G4-V 真机 4 场景 + 全量门禁 + 本报告）。
- 验收性质：**切换安全验收，不是生产发布批准。** G3 留下的发布守卫错误处理与提交前强制哈希检查仍为后续加固项。

## 1. 逐项结果

### G4-01 历史兼容 — 通过

- 证据：`Tests/adapters/g4-legacy-upgrade.test.ts`（v11→v16 逐版升级、重复启动幂等、聊天/操作/关联 ID/审计与风险处置可追溯）、`Tests/adapters/g4-migration-crash.test.ts`（迁移中断回滚重试、失败显式只读，不静默重建空库）、`Tests/adapters/pi-upgrade-recovery.test.ts`（Pi 0.99.1 真实会话恢复，不重放、不联网）。
- 数据来源：`scripts/g4-generate-legacy-fixtures.mjs` 用真实旧版本生成三源 fixtures（见第 5 节清单），非新结构模拟。
- 提交：`dc82adc`、`2ebf830`、`f8c74fc`。

### G4-02 审批与鉴权 — 通过

- 契约：`Tests/desktop/worker/g4-approval-cutover.test.ts`（等待审批/审批后未交接时切换：旧响应、令牌不能继续使用；未经当前代次复核 **0 次派发**；缺失权威 ACK 不派发）。
- VM 补充：crash-approval 场景——审批卡不批 → crash → 同 userData 重启，审批不继承（`approvalsInherited=0`）、0 派发、操作记录仍在；重新提案 → 新审批 → 派发成功，VM `/tmp/g4-cap` 单次写入（r4 全绿，证据 `.cache/g4-cutover/crash-approval/crash-approval-r4/`）。crash-auth 场景——su 认证窗口不答 → crash → 重启，认证窗口不复活、密码不残留（evidenceRedacted 通过）、0 派发、未决保持（r2 全绿，证据 `.cache/g4-cutover/crash-auth/crash-auth-r2/`）。
- 提交：`e8f7d2f`；VM runner 本批。

### G4-03 单一写路径 — 通过

- 契约：`Tests/desktop/worker/g4-single-write-path.test.ts`（同一 server 重复 start-task 幂等守卫；唯一调用链反证测试）、`g4-single-dispatch.test.ts`（同一已授权操作最多一次交接；多窗口/重复 IPC 不能多派发）。
- 入口对照表：`docs/G4_ENTRYPOINT_MATRIX.md`（唯一写路径调用链 + 无 legacy 写路径反证结论）。
- VM 补充：四场景的 transport 交接计数（`deriveHandovers`，以后端结算记录为派发证据口径）均无 re-dispatch 嫌疑（`noRedispatchSuspects=0`）；受控提权发布为逐段审批的多步流水线（staging 上传 → su staging wrap → su publish wrap），每步独立审批与认证，VM 业务效果单次。
- 提交：`dc82adc`、`e8f7d2f`；`g4-drive.mjs` 本批。

### G4-04 崩溃边界 — 通过

- 契约：`Tests/desktop/worker/g4-crash-boundary-audit.test.ts`（审计持久化边界三故障点：proposal 前后 kill 无 durable 操作、决策前 kill 恢复为 not-dispatched、允许决策后 kill 恢复为 unknown 且 0 派发）、`g4-crash-boundary-dispatch.test.ts`（交接边界）、`g4-crash-boundary-result.test.ts`（迟到结果只归账原操作，不唤醒已停止任务；中断回合 fail-closed：任务终态 failed 而非 answered）。
- VM 补充：crash-dispatched 场景——先经 VM 带外观测到副作用再 crash（满足任务书「先观测到 transport 交接再制造崩溃」的证据口径）→ 重启 → 0 自动重发；unknown 以 1 条只读观察对账（`reconciliation.kind='evidence'`）→ 复制新提案交接恰一次；崩溃后第 1 步写入 0 次重跑（r1 全绿，15/15，证据 `.cache/g4-cutover/crash-dispatched/crash-dispatched-r1/`）。
- 提交：`f2ad717`；VM runner 本批。

### G4-05 恢复与停用 — 通过

- 契约：`Tests/desktop/worker/g4-recovery-cutover.test.ts`（换路线绕锁、未知不改为成功、新提案独立审核、v17 降级守卫演练）。
- 手册：`docs/G4_CUTOVER_MANUAL.md`（停用流程、回退条件、无 legacy 写路径删除证据、恢复口径）。
- VM 补充：lock-bypass 场景——写操作进行中带外 `pkill -9 -u admin sshd` 断线 → 重连 → 同风险域新写（用户显式催办第 2 步）被 `unresolved-prior-operation` 拦截（工具层 `tool.refused`，0 派发）→ 只读核验 + 对账处置后才放行，两文件各写入一次（r7 全绿，12/12，证据 `.cache/g4-cutover/lock-bypass/lock-bypass-r7/`）。
- 提交：`424c900`；VM runner 本批。

### G4-06 删旧与门禁 — 通过

- 删除项与调用方证据：`docs/G4_ENTRYPOINT_MATRIX.md`（无活跃双写入口或旧写路径旁路的反证结论）+ `docs/G4_CUTOVER_MANUAL.md` 删除项证据节。
- 全量门禁（本批最终记录，见第 4 节）：typecheck、lint、lint:deps、lint:lines、lint:tests、全量 vitest、`pnpm build` 全部通过。
- 针对性回归：上述 G4 契约测试文件在全量中全绿。

## 2. VM 真机 4 场景（G4-V）

环境：隔离 VM `10.10.120.134`（admin），模型 `deepseek-flash`（DeepSeek API，密钥仅经环境变量注入，不落盘）；带外 root 通道执行 `vmResetCutover/vmProbeCutover` 与 `pkill`。每场景证据：脱敏 `g3-summary.json` + `g3-replay.jsonl` + 全程截图，落 `.cache/g4-cutover/<scenario>/<label>/`。

| Runner | 场景 | 结果 | 关键断言 |
|---|---|---|---|
| `g4-crash-approval.mjs` | 审批卡不批 → crash → 重启 → 重新提案 | **r4 PASS（14/14）** | 审批不继承、0 派发、记录仍在；新审批 → 派发成功；`/tmp/g4-cap` 单次 |
| `g4-crash-dispatched.mjs` | 已交接（VM 带外观测到副作用）→ crash → sendMessage 续跑 | **r1 PASS（15/15）** | 0 自动重发；unknown → 只读核验 → evidence 对账 → 复制交接一次；崩溃后第 1 步 0 重跑 |
| `g4-crash-auth.mjs` | su 认证窗口不答 → crash → 续跑完成受控发布 | **r2 PASS（15/15）** | 窗口不复活、密码不残留、0 派发；`/etc/g4-auth.conf` 单次；原 unknown wrap 完成前继任者不放行 |
| `g4-lock-bypass.mjs` | 写进行中带外 pkill 断线 → 重连 → 同风险域新写 | **r7 PASS（12/12）** | `unresolved-prior-operation` 阻断（0 派发）；对账后才放行；两文件各一次 |

过程记录（不追认失败链，最终以 PASS 轮为准）：

- crash-approval r1–r3 的失败定位为 runner 误用 `resumeConversation`（崩溃恢复任务无 resumeReason，`RecoveryManager.resume()` 正确拒绝）；产品续跑口径以 `sendMessage` 为准（手册 G4_CUTOVER_MANUAL.md「恢复口径」节），r4 起通过。
- lock-bypass r1–r6 的失败分别是：检查取错数据源（锁拦截在工具层 `tool.refused`，不在操作 timeline，r5 修正）、模型拆分命令/改用写文件工具导致 kill 目标不匹配（r6 放宽匹配口径）、以及驱动循环在暂停停车后 `resumeConversation` 与 steer `sendMessage` 竞态破坏模型轮次（r7 以 `stopOn` 排除 `paused` 修复）。均非产品缺陷。

## 3. Pi 依赖升级验证记录

- 版本：`@earendil-works/pi-agent-core` / `pi-ai` / `pi-coding-agent` **1.5.0 → 1.6.0**（`packages/adapters`、`Tests`、`apps/desktop` 三处同步升级，避免 pnpm 双实例）。
- 验证：typecheck 通过（无 API 适配需求）；Pi 专项 22 文件 146 用例通过；Pi 0.99.1 真实会话 fixture 恢复通过；全量测试与生产构建通过。详见 [PI_UPGRADE_NOTES.md](PI_UPGRADE_NOTES.md)（含逐版本变化评估与两处测试基建适配记录）。
- 提交：`24ed086`（升级与适配）、`89b6169`（评估笔记）。

## 4. 全量门禁记录（本批最终）

| 门禁 | 结果 |
|---|---|
| `pnpm typecheck` | 通过 |
| `pnpm lint` | 通过（含本批 Tests/smoke 新增 5 文件） |
| `pnpm lint:deps` | 通过（909 模块，0 违规） |
| `pnpm lint:lines` / `pnpm lint:tests` | 通过 |
| `pnpm build` | 通过（`out/main/index.js` 183.62 kB） |
| `pnpm exec vitest run --maxWorkers=4` | **359 文件通过、4 跳过；3230 项通过、6 环境跳过、0 失败**（340.77s） |

环境备注：本机 8 workers 全量首跑出现 V8 `Zone` OOM（worker 进程级内存压力，非测试失败）；4 workers 复跑全绿。与既有口径一致：默认 20 workers 的 OOM/spawnSync flaky 为已知环境现象，不当作回归；环境跳过不充当通过证据。

## 5. 生成数据版本清单

`Tests/adapters/fixtures/g4-legacy/`（`MANIFEST.json` 含校验摘要与生成方式）：

| Fixture | 来源版本 |
|---|---|
| `legacy-v11-34d8ce8.sqlite` | v11 schema（旧基线 `34d8ce8` 真实生成） |
| `legacy-v16-5b66d92.sqlite` | v16 schema（G0 旧基线 `5b66d92` 真实生成） |
| `baseline-head-272b37a.sqlite` | 改动前 HEAD `272b37a` 基线 |
| `pi-0991-34d8ce8-session.jsonl` | Pi 0.99.1 真实会话 |
| `pi-15-5b66d92-session.jsonl` | Pi 1.5.0 真实会话 |

VM 场景数据为运行时生成（`vmResetCutover` 每轮清场并核验六路径初始 absent），不进版本库；证据落 `.cache/g4-cutover/`（本地保留，不提交）。

## 6. 环境口径

- Windows PowerShell；隔离 VM（见第 2 节）；DeepSeek 真实模型 API；Electron 静默启动（quiet-desktop）。
- API key 仅经环境变量注入运行命令，不写入任何文件或提交；VM 凭据同口径。证据经 `redact()` 双重脱敏，`evidenceRedacted` 断言 API key 与（不等于用户名的）密码在 summary 与 replay 中零出现。
- ssh2 连接每连约 5.3s；测试超时 30000ms、`vi.waitFor` 15000ms。

## 7. 未覆盖项声明

- **发布守卫加固**（G3 遗留）：发布路径的异常拒绝处理与提交前强制哈希检查仍为后续加固；未加固的发布路径不进入客户或生产环境。
- crash-auth 的受控提权发布按设计为多步流水线（逐段审批+认证），**不是**生产发布批准；其发布守卫缺陷面未因 G4 收窄。
- VM 真机 4 场景为单机单轮最终通过记录，模型行为存在轮间方差（见第 2 节过程记录）；断言以产品侧不变量为准，不宣称模型请求数或任务体验改善。
- G5（工具及人工底座收敛）、G6（Skills/MCP/多主机/子代理）不在本轮范围。
