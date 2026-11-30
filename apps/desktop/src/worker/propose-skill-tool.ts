import { Type } from 'typebox';
import { SKILL_BODY_MAX_BYTES, SKILL_DESCRIPTION_MAX, SKILL_FILES_MAX, SKILL_FILE_MAX_BYTES,
  validateKnowledgeDraft, type BusinessTool, type KnowledgeDraft } from '@cloudhelm/core';

const parameters = Type.Object({
  id: Type.String({ maxLength: 48, description: 'A new lowercase name, e.g. release-checklist' }),
  description: Type.String({ maxLength: SKILL_DESCRIPTION_MAX, description: 'One line describing when the skill is useful' }),
  body: Type.String({ maxLength: SKILL_BODY_MAX_BYTES, description: 'Markdown knowledge only; do not include private data, credentials, or copied host output' }),
  files: Type.Optional(Type.Array(Type.Object({
    path: Type.String({ maxLength: 200, description: 'Relative path inside the skill directory, e.g. scripts/check.py' }),
    content: Type.String({ maxLength: SKILL_FILE_MAX_BYTES, description: 'UTF-8 text only (scripts, data); they materialize in subagent workspaces after review' })
  }, { additionalProperties: false }), { maxItems: SKILL_FILES_MAX }))
}, { additionalProperties: false });

const MAIN_AGENT_DESCRIPTION = 'When the user asks to create a reusable skill, draft one in Markdown. Submit a proposal only; it cannot replace an existing skill, run code, change permissions or become active until the user approves it in Settings → Skills. Do not include private data, credentials, or raw host output. Do not claim it has been published.';

/** Subagent flavor (v1.5): proactive — propose a distilled procedure whenever
 *  the run produced one, so the loop improves across sessions after review. */
export const SUBAGENT_SKILL_PROPOSAL_DESCRIPTION = '调研或备货过程中沉淀出可复用的操作流程时，把它提炼成简短的 Markdown 技能提案；仅是提案，需用户在 设置 → Skills 审核发布，发布后后续任务会自动采用。不与既有技能同名；不含隐私数据、凭据或原始主机输出；不得声称已发布。';

export function createProposeSkillTool(assertActive: () => void, propose: (draft: KnowledgeDraft) => void,
  description: string = MAIN_AGENT_DESCRIPTION): BusinessTool<KnowledgeDraft> {
  return { name: 'propose_skill', label: 'Propose a new knowledge skill', parameters, replay: 'never',
    description,
    execute: async (_callId, input, signal) => {
      signal?.throwIfAborted();
      assertActive();
      const draft = validateKnowledgeDraft(input);
      propose(draft);
      return { content: [{ type: 'text', text: '已提交技能草案请求；设置 → Skills 可以检查是否收到并审核。技能尚未发布，不会自动启用。' }], details: undefined };
    } };
}
