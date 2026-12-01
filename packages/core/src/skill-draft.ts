import { redactOutput } from './redaction.js';

export interface KnowledgeFile { path: string; content: string }
export interface SkillInvocation { userInvocable?: boolean; disableModelInvocation?: boolean }
export interface KnowledgeDraft extends SkillInvocation { id: string; description: string; body: string; files?: KnowledgeFile[] }

/** Progressive-disclosure budgets (W2): the session prompt carries only the
 * skill index; the body travels through read_skill or a subagent workspace. */
export const SKILL_DESCRIPTION_MAX = 500;
export const SKILL_BODY_MAX_BYTES = 32 * 1024;
/** Attachment budgets (W2b): Agent-Skills compatibility lets a skill ship
 * auxiliary text files next to SKILL.md; after user review they materialize
 * only inside subagent workspaces, never in the main agent's context. */
export const SKILL_FILES_MAX = 32;
export const SKILL_FILE_MAX_BYTES = 128 * 1024;
export const SKILL_FILES_TOTAL_MAX_BYTES = 512 * 1024;
export const SKILL_FILE_PATH_MAX = 200;

/** The library accepts only Markdown text plus explicitly attached UTF-8
 * files. It never interprets frontmatter, executes a code block or resolves
 * any path outside the reviewed attachment list. */
export function validateKnowledgeDraft(value: unknown): KnowledgeDraft {
  if (!value || typeof value !== 'object') throw new Error('无效的技能草案');
  const input = value as Partial<KnowledgeDraft>;
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  const body = typeof input.body === 'string' ? input.body.replace(/\r\n/gu, '\n').trim() : '';
  if (typeof input.id !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(input.id) || input.id.length > 48
    || !description || description.length > SKILL_DESCRIPTION_MAX || /[\u0000-\u001f\u007f]/u.test(description)
    || !body || new TextEncoder().encode(body).byteLength > SKILL_BODY_MAX_BYTES || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(body))
    throw new Error(`技能需要有效名称、单行描述和不超过 ${SKILL_BODY_MAX_BYTES / 1024} KB 的 Markdown 正文`);
  const files = validateKnowledgeFiles(input.files);
  const text = description + '\n' + body + (files.length ? '\n' + files.map((file) => `${file.path}\n${file.content}`).join('\n') : '');
  if (redactOutput(text) !== text || /\b[a-z][a-z\d+.-]*:\/\/[^\s/?#@]*(?::|%3a)[^\s/?#@]*@/iu.test(text))
    throw new Error('技能草案包含疑似凭据，请移除后再提交');
  if ((input.userInvocable !== undefined && typeof input.userInvocable !== 'boolean')
    || (input.disableModelInvocation !== undefined && typeof input.disableModelInvocation !== 'boolean'))
    throw new Error('技能调用方式无效');
  return { id: input.id, description, body, ...(files.length ? { files } : {}),
    ...(input.userInvocable === false ? { userInvocable: false } : {}),
    ...(input.disableModelInvocation === true ? { disableModelInvocation: true } : {}) };
}

/** Relative posix-like paths only: no `..`/`.` segments, no absolute paths,
 * drive letters, backslashes or control characters; nested directories such
 * as `scripts/foo/bar.py` stay allowed. */
export function validSkillFilePath(path: string): boolean {
  if (!path.length || path.length > SKILL_FILE_PATH_MAX || path.startsWith('/') || path.startsWith('~')
    || path.includes('\\') || /[\u0000-\u001f\u007f]/u.test(path) || /^[a-zA-Z]:/u.test(path)) return false;
  if (path.toLowerCase() === 'skill.md') return false;
  return path.split('/').every((segment) => !!segment.length && !/[. ]$/u.test(segment)
    && !/[<>:"|?*]/u.test(segment) && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(segment)
    && !['.git', 'node_modules'].includes(segment.toLowerCase()));
}

function validateKnowledgeFiles(value: unknown): KnowledgeFile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length || value.length > SKILL_FILES_MAX)
    throw new Error(`附属文件需要是 1–${SKILL_FILES_MAX} 个 { path, content } 项的数组`);
  let total = 0;
  const seen = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('附属文件项无效');
    const file = item as Partial<KnowledgeFile>;
    if (typeof file.path !== 'string' || !validSkillFilePath(file.path)) throw new Error(`附属文件路径无效：${String(file.path)}`);
    if (typeof file.content !== 'string') throw new Error(`附属文件 ${file.path} 内容无效`);
    const key = file.path.normalize('NFC').toLowerCase();
    if (seen.has(key) || [...seen].some((other) => other.startsWith(`${key}/`) || key.startsWith(`${other}/`)))
      throw new Error(`附属文件路径重复或冲突：${file.path}`);
    seen.add(key);
    const content = file.content.replace(/\r\n/gu, '\n');
    const bytes = new TextEncoder().encode(content).byteLength;
    total += bytes;
    if (bytes > SKILL_FILE_MAX_BYTES) throw new Error(`附属文件 ${file.path} 超过 ${SKILL_FILE_MAX_BYTES / 1024} KB 上限`);
    if (total > SKILL_FILES_TOTAL_MAX_BYTES)
      throw new Error(`附属文件总量超过 ${SKILL_FILES_TOTAL_MAX_BYTES / 1024} KB 上限`);
    if (/\u0000|[\u0001-\u0008\u000b-\u001f\u007f]/u.test(content))
      throw new Error(`附属文件 ${file.path} 不是 UTF-8 文本`);
    return { path: file.path, content };
  });
}
