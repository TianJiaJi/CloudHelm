import { Type } from 'typebox';
import { assertSubagentReceipt, SubagentReceiptError, type BusinessTool, type SubagentReceipt } from '@cloudhelm/core';

/** Receipt wire schema mirrors the core validation authority (closed world);
 * `assertSubagentReceipt` stays the single source of truth. */
const pushResult = Type.Object({
  status: Type.Union([Type.Literal('uploaded'), Type.Literal('exists'), Type.Literal('denied'), Type.Literal('failed')]),
  remotePath: Type.String({ minLength: 1, maxLength: 4096 }),
  bytes: Type.Integer({ minimum: 0 }),
  sha256: Type.String({ pattern: '^[0-9a-f]{64}$' })
}, { additionalProperties: false });

const parameters = Type.Object({
  kind: Type.Union([Type.Literal('prepare'), Type.Literal('research')]),
  artifacts: Type.Optional(Type.Array(Type.Object({
    path: Type.String({ minLength: 1, maxLength: 4096 }),
    bytes: Type.Integer({ minimum: 0 }),
    sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    push: Type.Optional(pushResult)
  }, { additionalProperties: false }), { maxItems: 128 })),
  verification: Type.Optional(Type.Object({
    checks: Type.Array(Type.String({ maxLength: 8000 }), { maxItems: 64 }),
    results: Type.String({ minLength: 1, maxLength: 20000 })
  }, { additionalProperties: false })),
  modifications: Type.Optional(Type.Array(Type.String({ maxLength: 8000 }), { maxItems: 128 })),
  conclusion: Type.Optional(Type.String({ minLength: 1, maxLength: 20000 })),
  evidence: Type.Optional(Type.Array(Type.String({ maxLength: 8000 }), { maxItems: 64 })),
  alternatives: Type.Optional(Type.Array(Type.String({ maxLength: 8000 }), { maxItems: 64 })),
  validity: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 }))
}, { additionalProperties: false });

interface HandoffParameters {
  kind: 'prepare' | 'research';
  artifacts?: Array<{ path: string; bytes: number; sha256: string; push?: { status: string; remotePath: string; bytes: number; sha256: string } }>;
  verification?: { checks: string[]; results: string };
  modifications?: string[];
  conclusion?: string;
  evidence?: string[];
  alternatives?: string[];
  validity?: string;
}

/** submit_handoff: the only settlement path. The receipt lands in the ledger
 * (triggering wait signals) only after structural validation succeeds. */
export function createSubagentHandoffTool(commit: (receipt: SubagentReceipt) => { accepted: boolean; reason?: string }): BusinessTool<HandoffParameters> {
  return {
    name: 'submit_handoff', label: 'Submit hand-off receipt', parameters, replay: 'never',
    description: '收口工具：任务完成时提交结构化收据。prepare 型含 artifacts/verification/modifications；research 型含 conclusion/evidence/alternatives/validity。这是唯一收口方式，未提交收据的回合不会被视为完成；校验失败会返回具体问题，请修正后重试。',
    execute: async (_callId, input) => {
      let receipt: SubagentReceipt;
      try {
        assertSubagentReceipt(input);
        receipt = input;
      } catch (error) {
        return { content: [{ type: 'text', text: error instanceof SubagentReceiptError ? error.message : '收据结构无效' }], details: undefined, isError: true };
      }
      const outcome = commit(receipt);
      if (!outcome.accepted) {
        return { content: [{ type: 'text', text: outcome.reason ?? '收据未被受理' }], details: undefined, isError: true };
      }
      return { content: [{ type: 'text', text: '收据已落账。收尾说明保持简短，不要再启动新工作。' }], details: undefined };
    }
  };
}
