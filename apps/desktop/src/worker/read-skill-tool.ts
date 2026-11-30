import { Type } from 'typebox';
import type { Static } from 'typebox';
import { SKILL_BODY_MAX_BYTES, type BusinessTool, type SubagentSkillDocument } from '@cloudhelm/core';

const parameters = Type.Object({
  id: Type.String({ maxLength: 48, description: 'The skill id exactly as listed in <available_skills>' })
}, { additionalProperties: false });

/** Progressive disclosure (W2): the system prompt carries only the
 * <available_skills> index; this tool serves the full body on demand from the
 * reviewed subagentResources snapshot — the same documents subagents receive,
 * never the settings store. Read-only, replay-safe, always registered: it
 * observes published knowledge and changes nothing. */
export function createReadSkillTool(getSkills: () => SubagentSkillDocument[]): BusinessTool<Static<typeof parameters>> {
  return {
    name: 'read_skill',
    label: 'Read one published skill document',
    description: 'Fetch the full Markdown body of a published skill listed in <available_skills>. Call it before following a skill; the body carries the actual procedure, the index does not.',
    parameters,
    replay: 'never',
    execute: async (_callId, input, signal) => {
      signal?.throwIfAborted();
      const skill = getSkills().find((item) => item.id === input.id);
      if (!skill) {
        const known = getSkills().map((item) => item.id).join('、') || '（当前没有已发布技能）';
        return { content: [{ type: 'text', text: `未找到技能 ${input.id}。当前可读的技能：${known}。请对照 <available_skills> 中的 id 重试。` }],
          details: undefined, isError: true };
      }
      const encoded = new TextEncoder().encode(skill.body);
      const body = encoded.byteLength <= SKILL_BODY_MAX_BYTES ? skill.body
        : `${new TextDecoder().decode(encoded.slice(0, SKILL_BODY_MAX_BYTES))}\n…（正文超长，已截断）`;
      const files = skill.files ?? [];
      const attachments = files.length
        ? `\n\n附属文件（随技能发布；主代理只见清单，内容物化在子代理工作区内）：\n${files.map((file) => `- ${file.path}`).join('\n')}`
        : '';
      return { content: [{ type: 'text', text: `# ${skill.id}\n\n${skill.description}\n\n${body}${attachments}` }], details: undefined };
    }
  };
}
