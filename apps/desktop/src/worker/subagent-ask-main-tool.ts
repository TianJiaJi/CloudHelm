import { Type } from 'typebox';
import type { BusinessTool } from '@cloudhelm/core';

export interface SubagentAskRequest {
  question: string;
  options?: string[];
  timeoutMs?: number;
}

export type SubagentAskOutcome =
  | { status: 'answered'; answer: string }
  | { status: 'timeout' }
  | { status: 'aborted' };

/** Per-agent ask channel owned by the manager; the tool never touches the
 * ledger directly. Timeout clamping happens manager-side. */
export type SubagentAskMain = (request: SubagentAskRequest) => Promise<SubagentAskOutcome>;

const parameters = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 2000 }),
  options: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 6 })),
  timeoutMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 }))
}, { additionalProperties: false });

interface AskMainParameters {
  question: string;
  options?: string[];
  timeoutMinutes?: number;
}

/** ask_main: ask the main agent (or the user behind it) one question per
 * turn. Absent answers resolve by self-decision — the subagent keeps its
 * autonomy and records alternatives in the receipt. */
export function createSubagentAskMainTool(ask: SubagentAskMain): BusinessTool<AskMainParameters> {
  return {
    name: 'ask_main', label: 'Ask the main agent', parameters, replay: 'never',
    description: '向主 agent 提问（必要时由用户解答）。每次最多一个问题；若指定 options 则优先从中选择。默认等待 10 分钟，超时后请自行决策，并把考虑过的替代方案与理由记入收据（research 收据的 alternatives 字段）。',
    execute: async (_callId, input) => {
      const outcome = await ask({
        question: input.question,
        ...(input.options ? { options: input.options } : {}),
        ...(input.timeoutMinutes !== undefined ? { timeoutMs: input.timeoutMinutes * 60_000 } : {})
      });
      if (outcome.status === 'answered') {
        return { content: [{ type: 'text', text: outcome.answer }], details: undefined };
      }
      if (outcome.status === 'timeout') {
        return {
          content: [{ type: 'text', text: '提问超时未获回答。请自行决策并继续，将所考虑的替代方案与理由记入收据的 alternatives 字段。' }],
          details: undefined
        };
      }
      return { content: [{ type: 'text', text: '子代理回合已被终止，提问被放弃。' }], details: undefined, isError: true };
    }
  };
}
