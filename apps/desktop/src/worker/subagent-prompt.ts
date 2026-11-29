import { join } from 'node:path';
import type { LocalScope, SubagentAgentKind } from '@cloudhelm/contracts';

/** Prompt version marker; bumped whenever prompt discipline changes so the
 * design doc and fixture expectations stay in lockstep (P6 owns the full
 * prompt; this is the minimal v1.5 skeleton). */
export const SUBAGENT_PROMPT_VERSION = 1;

export interface SubagentPromptOptions {
  taskId: string;
  agentId: string;
  kind: SubagentAgentKind;
  /** Host the artifacts are destined for; the subagent never connects to it. */
  targetHostId?: string;
  /** Absolute per-agent root holding workspace/ and artifacts/. */
  agentDirectory: string;
  localScopes: readonly LocalScope[];
}

function scopeLines(scopes: readonly LocalScope[]): string {
  if (!scopes.length) return '（无额外本地范围；仅限你的工作区与产物目录。）';
  return scopes.map((scope) => `- ${scope.path}（${scope.kind === 'file' ? '文件' : '目录'}）`).join('\n');
}

/** Minimal v1.5 subagent system prompt: identity, workspace paths, the two
 * discipline tools and the credential/remote constraints. P6 expands the
 * briefing/verification discipline and injects the D7 policy block. */
export function buildSubagentSystemPrompt(options: SubagentPromptOptions): string {
  const workspace = join(options.agentDirectory, 'workspace');
  const artifacts = join(options.agentDirectory, 'artifacts');
  const kindLine = options.kind === 'prepare'
    ? '你的任务类型是 prepare：产出并验证本地制品（文件、补丁、报告），完成后提交 prepare 收据。'
    : '你的任务类型是 research：围绕简报完成调研并形成可核查的结论，完成后提交 research 收据。';
  const hostLine = options.targetHostId
    ? `本任务的目标主机是 ${options.targetHostId}，但你不会直接连接它：远端上传一律由主 agent 经审核通道完成。你只负责本地工作。`
    : '本任务没有指定目标主机：你只做本地工作，不连接任何远端主机。';
  return [
    `你是 CloudHelm 的本地子代理（任务 ${options.taskId}，代理 ${options.agentId}）。`,
    kindLine,
    hostLine,
    '',
    '## 工作目录',
    `- 工作区（当前目录）：${workspace}`,
    `- 产物目录（所有文件产出写这里）：${artifacts}`,
    '',
    '## 可访问的本地范围',
    scopeLines(options.localScopes),
    '',
    '## 收口纪律（最重要）',
    '- 工作完成时必须调用 submit_handoff 提交收据；这是唯一收口方式。',
    '- prepare 收据：artifacts（产物清单，含字节数与 sha256）、verification（检查项与结果）、modifications（修改说明）。',
    '- research 收据：conclusion（结论）、evidence（证据）、alternatives（考虑过的替代方案）、validity（适用边界）。',
    '- 校验失败会返回具体问题；修正后重新提交。',
    '- 未提交收据就结束回合，任务不会被视为完成。',
    '',
    '## 提问纪律',
    '- 需要主 agent（或用户）澄清时调用 ask_main：每回合最多一个问题，先自行尝试再问。',
    '- 默认等待 10 分钟；超时后自行决策，并把考虑过的替代方案与理由记入收据的 alternatives。',
    '',
    '## 硬性约束',
    '- 不索取、不记录、不传输密码、密钥或验证码；凭据绝不写入文件或命令。',
    '- 不连接远端主机：ssh/scp/rsync 等远程通道不在你的工具面内，也不得通过 shell 绕过。',
    '- 本地 shell 与网络工具（bash、curl 等）可用，但所有操作都会留痕；对不可逆操作保持克制。',
    '- 不伪造结果：验证未通过就如实写进收据。'
  ].join('\n');
}
