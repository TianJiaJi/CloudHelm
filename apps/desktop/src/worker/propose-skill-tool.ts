import { Type } from 'typebox';
import { validateKnowledgeDraft, type BusinessTool, type KnowledgeDraft } from '@cloudhelm/core';

const parameters = Type.Object({
  id: Type.String({ maxLength: 48, description: 'A new lowercase name, e.g. release-checklist' }),
  description: Type.String({ maxLength: 240, description: 'One line describing when the skill is useful' }),
  body: Type.String({ maxLength: 8192, description: 'Markdown knowledge only; do not include private data, credentials, or copied host output' })
}, { additionalProperties: false });

export function createProposeSkillTool(assertActive: () => void, propose: (draft: KnowledgeDraft) => void): BusinessTool<KnowledgeDraft> {
  return { name: 'propose_skill', label: 'Propose a new knowledge skill', parameters, replay: 'never',
    description: 'When the user asks to create a reusable skill, draft one in Markdown. Submit a proposal only; it cannot replace an existing skill, run code, change permissions or become active until the user approves it in Settings → Skills. Do not include private data, credentials, or raw host output. Do not claim it has been published.',
    execute: async (_callId, input, signal) => {
      signal?.throwIfAborted();
      assertActive();
      const draft = validateKnowledgeDraft(input);
      propose(draft);
      return { content: [{ type: 'text', text: '已提交技能草案请求；设置 → Skills 可以检查是否收到并审核。技能尚未发布，不会自动启用。' }], details: undefined };
    } };
}
