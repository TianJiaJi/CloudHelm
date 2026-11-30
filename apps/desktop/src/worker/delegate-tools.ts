import { Type } from 'typebox';
import type { BusinessTool } from '@cloudhelm/core';
import type { DelegateWaitResult } from '@cloudhelm/contracts';
import { LocalAgentManager, SubagentTaskInactiveError } from './local-agent-manager.js';

const WAIT_DEFAULT_SECONDS = 60;
const FORMATTED_RESULT_MAX = 20_000;

const spawnParameters = Type.Object({
  briefing: Type.String({ minLength: 1, maxLength: 8000,
    description: 'Self-contained briefing: goal and acceptance criteria, relevant context excerpts, file inventory (local selections and task downloads), remote push target for prepare work, and the working language. The subagent cannot see your conversation history.' }),
  targetHostId: Type.Optional(Type.String()),
  kind: Type.Optional(Type.Union([Type.Literal('prepare'), Type.Literal('research')]))
});

const sendParameters = Type.Object({
  agentId: Type.String(),
  message: Type.String({ minLength: 1, maxLength: 8000 })
});

const waitParameters = Type.Object({
  agentId: Type.String(),
  timeoutSeconds: Type.Optional(Type.Integer())
});

const statusParameters = Type.Object({ agentId: Type.String() });
const killParameters = Type.Object({ agentId: Type.String() });

interface SpawnParameters {
  briefing: string;
  targetHostId?: string;
  kind?: 'prepare' | 'research';
}

interface AgentIdParameters {
  agentId: string;
}

interface SendParameters extends AgentIdParameters {
  message: string;
}

interface WaitParameters extends AgentIdParameters {
  timeoutSeconds?: number;
}

function reply(text: string, isError = false): { content: Array<{ type: 'text'; text: string }>; details: undefined; isError?: boolean } {
  return { content: [{ type: 'text', text }], details: undefined, ...(isError ? { isError: true } : {}) };
}

function bounded(text: string): string {
  return text.length > FORMATTED_RESULT_MAX ? `${text.slice(0, FORMATTED_RESULT_MAX)}\n（内容过长已截断）` : text;
}

function waitText(result: DelegateWaitResult): string {
  switch (result.status) {
    case 'done': return `子代理已完成。收据：\n${bounded(JSON.stringify(result.receipt, null, 2))}`;
    case 'needs_input': return `子代理需要输入：\n问题：${result.question}\n用 delegate_send 回答（message 即答案），或由用户在子代理卡片直接回答。`;
    case 'running': return `等待超时，子代理仍在运行（已进行 ${Math.round(result.elapsedMs / 1000)} 秒）。最近动作：${result.latestAction?.text ?? '尚无'}。可再次调用 delegate_wait 继续等待。`;
    case 'idle': return '子代理回合已结束（空闲），尚未提交收据。可调用 delegate_send 发送后续指令。';
    case 'failed': return `子代理失败：${result.error ?? '原因未记录'}`;
    case 'recycled': return '子代理已因长时间空闲被回收。如需继续，请用 delegate_spawn 重新创建。';
    case 'killed': return '子代理已被终止。';
    case 'interrupted': return '子代理因重启或中断失效。如需继续，请用 delegate_spawn 重新创建。';
  }
}

/** Task-level inactivity aborts the delegate call itself; model-facing
 * refusals become isError results the model can self-correct from. */
async function runDelegate<T>(operation: () => Promise<T> | T,
  format: (value: T) => string): Promise<ReturnType<typeof reply>> {
  try {
    return reply(format(await operation()));
  } catch (error) {
    if (error instanceof SubagentTaskInactiveError) throw error;
    return reply(error instanceof Error ? error.message : String(error), true);
  }
}

/** The five delegate tools the main agent orchestrates subagents with; all
 * adjudication happens in the manager's ledger, never here. Descriptions and
 * schemas stay compact: they ride in every request frame. */
export function createDelegateTools(manager: LocalAgentManager, options: { storageAvailable(): boolean }): BusinessTool<never>[] {
  const spawnTool: BusinessTool<SpawnParameters> = {
    name: 'delegate_spawn', label: 'Spawn a local subagent', parameters: spawnParameters, replay: 'never',
    description: '异步创建本地子代理并交付简报，返回 agentId；用 delegate_wait 收口。简报必须自足：子代理看不到你的对话历史——写清目标与验收标准、必要背景摘录、相关文件清单（选区与任务下载目录）、prepare 时的推送目标路径与工作语言。',
    available: () => options.storageAvailable() && manager.canSpawn(),
    execute: async (_id, input) => runDelegate(() => manager.spawn(input), ({ agentId }) =>
      `子代理已创建：${agentId}。简报已交付，回合进行中。使用 delegate_wait 等待结果。`)
  };
  const sendTool: BusinessTool<SendParameters> = {
    name: 'delegate_send', label: 'Send to a subagent', parameters: sendParameters, replay: 'never',
    description: '向子代理投递消息：待答时送达为答案，空闲时恢复其执行。',
    execute: async (_id, input) => runDelegate(() => manager.send(input.agentId, input.message), (outcome) =>
      outcome === 'answered' ? '消息已作为提问的答案送达子代理。' : '消息已投递，子代理回合已恢复。使用 delegate_wait 跟踪。')
  };
  const waitTool: BusinessTool<WaitParameters> = {
    name: 'delegate_wait', label: 'Wait for a subagent', parameters: waitParameters, replay: 'never',
    description: '阻塞等待子代理结果，默认 60 秒最长 300 秒；终态立即返回。',
    execute: async (_id, input, signal) => runDelegate(() =>
      manager.wait(input.agentId, (input.timeoutSeconds ?? WAIT_DEFAULT_SECONDS) * 1000, signal), waitText)
  };
  const statusTool: BusinessTool<AgentIdParameters> = {
    name: 'delegate_status', label: 'Inspect a subagent', parameters: statusParameters, replay: 'never',
    description: '立即返回子代理快照：状态、最近动作、待答问题、收据。',
    execute: async (_id, input) => runDelegate(() => manager.status(input.agentId), (result) =>
      bounded(`子代理状态：${result.status}\n${JSON.stringify({
        status: result.status,
        ...(result.pendingQuestion ? { pendingQuestion: result.pendingQuestion } : {}),
        recentActions: result.recentActions.slice(-10),
        ...(result.receipt ? { receipt: result.receipt } : {})
      }, null, 2)}`))
  };
  const killTool: BusinessTool<AgentIdParameters> = {
    name: 'delegate_kill', label: 'Kill a subagent', parameters: killParameters, replay: 'never',
    description: '终止子代理（幂等），未落账收据将被丢弃。',
    execute: async (_id, input) => runDelegate(() => manager.kill(input.agentId), () => '终止信号已发送。')
  };
  return [spawnTool, sendTool, waitTool, statusTool, killTool];
}
