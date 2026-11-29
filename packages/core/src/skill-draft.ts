import { redactOutput } from './redaction.js';

export interface KnowledgeDraft { id: string; description: string; body: string }

/** The library accepts only Markdown text. It never interprets frontmatter, loads assets,
 * executes a code block or resolves any path from the draft. */
export function validateKnowledgeDraft(value: unknown): KnowledgeDraft {
  if (!value || typeof value !== 'object') throw new Error('无效的技能草案');
  const input = value as Partial<KnowledgeDraft>;
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  const body = typeof input.body === 'string' ? input.body.replace(/\r\n/gu, '\n').trim() : '';
  if (typeof input.id !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(input.id) || input.id.length > 48
    || !description || description.length > 240 || /[\u0000-\u001f\u007f]/u.test(description)
    || !body || new TextEncoder().encode(body).byteLength > 8192 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(body))
    throw new Error('技能需要有效名称、单行描述和不超过 8 KB 的 Markdown 正文');
  const text = description + '\n' + body;
  if (redactOutput(text) !== text || /\b[a-z][a-z\d+.-]*:\/\/[^\s/?#@]*(?::|%3a)[^\s/?#@]*@/iu.test(text))
    throw new Error('技能草案包含疑似凭据，请移除后再提交');
  return { id: input.id, description, body };
}
