# Pi 依赖升级评估（1.5.0 → 1.6.0）

- 日期：2026-11-25
- 范围：`@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent` 三件套从 1.5.0 升级至 1.6.0（npm 最新）
- 性质：仅评估，不集成（按 G4 任务书边界，集成另立任务）
- 信息来源：包内 `CHANGELOG.md`（`node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md`，1.6.0 发行包）

## 升级验证结论

升级在独立分支 `upgrade/pi-latest` 完成验证后已合并 `dev`（提交 24ed086）：

| 验证项 | 结果 |
| --- | --- |
| `pnpm typecheck` | 通过（无 API 适配需求，1.6.0 对 CloudHelm 无 breaking） |
| Pi 专项测试（22 文件 146 用例） | 全部通过 |
| 旧会话恢复（Pi 0.99.1 真实 fixture） | 通过（`pi-upgrade-recovery.test.ts`） |
| 全量测试 `--maxWorkers=8` | 350 passed / 4 skipped / 0 failed（与基线一致） |
| `pnpm build` 生产构建 | 通过 |

升级适配记录：

1. **三处 `package.json` 必须同步升级**：`packages/adapters`、`Tests`、`apps/desktop` 各自直接依赖 Pi 三件套。只升级一处会造成 pnpm 双实例并存，`ModelRuntime`/`SessionManager` 因 private property 不同产生不可赋值类型错误。
2. **`vi.waitFor` 显式超时**：1.6.0 下首个"提示→工具执行"链路在高并行负载下偶尔超过 `vi.waitFor` 默认 1 秒。`pi-g0-boundaries.test.ts` 与 `pi-g0-recovery.test.ts` 的三处 `waitFor` 已加 `{ timeout: 15_000 }`（测试基建适配，不改生产行为）。单独运行两个文件在 1.6.0 下本身即通过。

## 逐版本关键变化（CloudHelm 视角）

### 1.5.1（2026-11-09）

- **Breaking：OpenAI 兼容协议在"会话曾用工具、当前全部工具禁用"时不再发送 `"tools": []`，改为省略字段**。修复 vLLM 0.20+ 的 400。CloudHelm 场景工具常驻且全量测试通过，不受影响。若未来引入旧代理（如旧版 LiteLLM），可在 models.json 设 `compat.requiresToolsWithToolHistory: true`。
- **`cacheWarming` 默认从 `"streaming"` 改为 `"idle"`**：空闲时最长 30 分钟向供应商发送缓存预热请求。CloudHelm 生产代码（`pi-session.ts`）已显式 `cacheWarming: 'off'`，不受默认值变化影响；受控环境也不应出现隐式网络请求。
- **`GrepOperations.readFile` 不再被调用（deprecated，可编译）**：CloudHelm 不使用 Pi 内置 grep，无影响。
- 新增兼容开关：`compat.promptCacheKeyMode`（auto/enabled/disabled）、`compat.requiresNonNullAssistantContent`（部分 OpenAI 兼容端点要求 assistant 消息 content 为空串而非 null）。
- 供应商连接错误（"Connection closed."、"cut short after the reply had begun"）现在触发自动重试。CloudHelm 显式 `retry: { enabled: false, provider: { maxRetries: 0 } }`，重试决策保留给上层恢复机制，不受影响。
- 会话运行时销毁时等待活动工具 abort 完成并记录结果后再拆除（dispose 时序修复）；SDK reload 在响应/压缩运行中时让调用方等待。`pi-lifecycle` 等测试通过，与 CloudHelm 的 abort/dispose 契约兼容。

### 1.5.2（2026-11-10）

- 会话原目录消失时可 fork 到当前目录（`--fork`、`/resume`、`ctx.switchSession()`）。CloudHelm 经 SDK 嵌入会话且目录固定，暂无直接适用场景。

### 1.6.0（2026-11-20）

- **Breaking：Extension 组件 `render()` 返回 `readonly string[]`**。CloudHelm 不加载 Pi extensions（`noExtensions`/`noTools: 'builtin'` 隔离），无影响。
- **新增 `AgentSessionRuntime.takeUnreportedDiagnostics()`**：SDK host 在启动与会话替换后可各取一次未报告诊断（模型不存在、扩展加载失败、enabledModels 无匹配等）。见下方建议。
- **工具 schema 含无 `type` 节点时自动以非 strict 模式发送**（修复 OpenAI 400）。CloudHelm 自定义工具 schema 均有明确 type，不触发；属于健壮性提升。
- 供应商错误仅报 socket 错误码（ECONNRESET/EPIPE/ETIMEDOUT）时也触发自动重试；同上，CloudHelm 关闭重试，不适用。
- 模型目录更新：GPT-6.2 Astra/Sol（openai、azure、openai-codex，GPT-6.2 Sol 成为三者默认模型）、Claude Fable 5.2、GLM 5.3、deepseek-v4.1-flash（Qwen Token Plan 通道）等。

## 与 CloudHelm 约束的交互（已核实）

| CloudHelm 约束 | 1.5.1/1.6.0 影响 |
| --- | --- |
| 网络请求受控（SafetyGate、无隐式外联） | `cacheWarming: 'off'` 显式关闭；供应商自动重试被 `retry.enabled: false` 关闭；无影响 |
| 会话持久化格式（JSONL header version 3） | 1.6.0 会话格式未变，`pi-upgrade-recovery`（0.99.1→1.6.0）与全量会话测试通过 |
| 工具执行边界（BusinessTool 自定义工具） | 无 API 变化；146 项 Pi 适配层测试全绿 |
| 无 extensions / 无内置工具 / 无环境资源加载 | `render()` breaking 不适用；G0-S03 隔离测试通过 |

## 可用新特性建议清单（不集成）

1. **诊断收集（建议优先）**：`AgentSessionRuntime.takeUnreportedDiagnostics()` 可在会话创建/替换后取回 SDK 诊断（模型缺失、目录刷新失败等），投影进 CloudHelm 日志与 UI 提示。当前 CloudHelm 依赖 event 回调捕获错误，此 API 能补齐"启动期/替换期一次性诊断"盲区。
2. **模型目录扩充**：GPT-6.2 Sol/Astra、Claude Fable 5.2、GLM 5.3 等已进入 Pi 目录。CloudHelm 经 `createModelCatalog` 注册自定义 provider，用户配置这些 provider 时开箱可用；建议在模型配置文档中同步候选清单。
3. **兼容开关备用**（models.json，按需）：
   - `compat.requiresToolsWithToolHistory: true` —— 用户自建旧代理要求带 tool 历史时必发 `tools`；
   - `compat.requiresNonNullAssistantContent: true` —— 端点拒绝 assistant content 为 null 时；
   - `compat.promptCacheKeyMode` —— 代理对 prompt cache key 支持不一；
   - `compat.supportsMessageThreads` —— Anthropic 网关消息线程（省流量，历史变化自动回退全量）。
4. **上游健壮性修复的间接收益**：SSE 重试触发面扩大、listener 泄漏修复、会话销毁时序修复等，CloudHelm 关闭重试策略下主要在"测试环境稳定性"与"未来开放受控重试"时受益。

## 风险与注意

- 1.6.0 为 2026-11-20 发布（约一周新），无补丁版本。若后续出现 1.6.1 修复，建议跟进（升级流程与本轮相同）。
- `pnpm-lock.yaml` 锁定新依赖树；任何新环境安装即得到 1.6.0 + 对应传递依赖（undici 8.12.4 安全更新在内）。
- 升级不改 SQLite schema（v16）、不改会话 JSONL 格式（v3），G4 批次的旧数据 fixtures 仍以实际旧版本生成，不受本轮升级影响。

## 结论

1.5.0 → 1.6.0 对 CloudHelm 无需生产代码适配；仅测试基建两处 `waitFor` 超时扩展。升级已合并 `dev`。建议在 G4 完成后单独立任务评估集成 `takeUnreportedDiagnostics()` 与模型目录文档更新。
