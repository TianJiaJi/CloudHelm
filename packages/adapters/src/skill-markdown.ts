import { parse } from 'yaml';
import { SKILL_DESCRIPTION_MAX, validateKnowledgeDraft, type KnowledgeDraft } from '@cloudhelm/core';

export const SKILL_ENTRY_MAX_BYTES = 64 * 1024;

function splitFrontmatter(text: string): [string, string] | undefined {
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n');
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]*)$/u.exec(normalized);
  return match ? [match[1]!, match[2]!.trim()] : undefined;
}

export function stripSkillFrontmatter(text: string): string {
  return splitFrontmatter(text)?.[1] ?? text.trim();
}

export function parseSkillDocument(text: string, idOverride?: string): { draft: KnowledgeDraft; warnings: string[] } {
  const entry = splitFrontmatter(text);
  if (!entry) throw new Error('请选择包含 name 和 description 的 SKILL.md');
  const [yaml, body] = entry;
  let frontmatter: unknown;
  try { frontmatter = parse(yaml, { schema: 'core', maxAliasCount: 0 }); }
  catch { throw new Error('SKILL.md YAML 格式无效或含不支持的别名'); }
  if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) throw new Error('SKILL.md 缺少技能元数据');
  const { name, description, 'user-invocable': userInvocable, 'disable-model-invocation': disableModelInvocation } =
    frontmatter as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim()) throw new Error('SKILL.md 需要一个 name 字段');
  if (typeof description !== 'string' || !description.trim()) throw new Error('SKILL.md 缺少 description（description is required）');
  const normalized = description.replace(/\s+/gu, ' ').trim();
  const id = name.trim().replace(/\s+/gu, '-').toLowerCase();
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(id) || id.length > 48) throw new Error(`技能 ${name} 的名称无法归一化为有效 id`);
  const warnings = normalized.length > SKILL_DESCRIPTION_MAX ? [`描述超过 ${SKILL_DESCRIPTION_MAX} 字，已截断`] : [];
  return { warnings, draft: validateKnowledgeDraft({ id: idOverride ?? id, description: normalized.slice(0, SKILL_DESCRIPTION_MAX), body,
    userInvocable, disableModelInvocation }) };
}
