import { describe, expect, it } from 'vitest';
import {
  SKILL_FILE_MAX_BYTES, SKILL_FILE_PATH_MAX, SKILL_FILES_MAX, validateKnowledgeDraft
} from '../../packages/core/src/skill-draft.js';

const base = { id: 'deploy-checks', description: '部署前检查', body: '# Checks\n逐项核对。' };

describe('skill draft attachment validation', () => {
  it('accepts reviewed UTF-8 attachments and normalizes CRLF line endings', () => {
    const draft = validateKnowledgeDraft({ ...base, files: [
      { path: 'scripts/run.py', content: 'print("ok")\r\nprint("done")\r\n' },
      { path: 'notes/deep/a.md', content: '备注\n' }
    ] });
    expect(draft.files).toEqual([
      { path: 'scripts/run.py', content: 'print("ok")\nprint("done")\n' },
      { path: 'notes/deep/a.md', content: '备注\n' }
    ]);
  });

  it('omits the files key entirely when no attachments are supplied', () => {
    expect('files' in validateKnowledgeDraft(base)).toBe(false);
  });

  it('rejects empty or non-array attachment lists', () => {
    expect(() => validateKnowledgeDraft({ ...base, files: [] })).toThrow('附属文件');
    expect(() => validateKnowledgeDraft({ ...base, files: 'scripts/run.py' })).toThrow('附属文件');
  });

  it('caps the attachment count at the reviewed budget', () => {
    const files = Array.from({ length: SKILL_FILES_MAX + 1 }, (_value, index) => ({ path: `f/${index}.txt`, content: 'x' }));
    expect(() => validateKnowledgeDraft({ ...base, files })).toThrow('附属文件');
  });

  it('rejects absolute, escaping, backslash, drive-letter, control-character and overlong paths', () => {
    for (const path of ['/etc/passwd', '../escape.txt', 'a\\b.txt', 'C:\\boot.ini', 'a\u0007b.txt', 'x'.repeat(SKILL_FILE_PATH_MAX + 1), 'a/../b.txt', './b.txt']) {
      expect(() => validateKnowledgeDraft({ ...base, files: [{ path, content: 'x' }] }), path).toThrow('附属文件路径无效');
    }
  });

  it('rejects single attachments beyond the per-file byte budget', () => {
    expect(() => validateKnowledgeDraft({ ...base, files: [{ path: 'big.bin', content: 'x'.repeat(SKILL_FILE_MAX_BYTES + 1) }] })).toThrow('超过 128 KB 上限');
  });

  it('rejects attachment sets beyond the total byte budget but keeps the exact limit passing', () => {
    const exact = Array.from({ length: 4 }, (_value, index) => ({ path: `part-${index}.txt`, content: 'x'.repeat(SKILL_FILE_MAX_BYTES) }));
    expect(validateKnowledgeDraft({ ...base, files: exact }).files).toHaveLength(4);
    expect(() => validateKnowledgeDraft({ ...base, files: [...exact, { path: 'one-more.txt', content: 'x' }] })).toThrow('总量超过 512 KB 上限');
  });

  it('rejects non-UTF-8 control characters inside attachment content', () => {
    expect(() => validateKnowledgeDraft({ ...base, files: [{ path: 'a.txt', content: 'x\u0000y' }] })).toThrow('不是 UTF-8 文本');
    expect(validateKnowledgeDraft({ ...base, files: [{ path: 'a.txt', content: 'tab\tand\nnewline' }] }).files).toHaveLength(1);
  });

  it('runs the credential screen over attachment content too', () => {
    expect(() => validateKnowledgeDraft({ ...base, files: [{ path: 'env.txt', content: 'password=hunter2' }] })).toThrow('疑似凭据');
  });

  it('rejects malformed attachment items', () => {
    expect(() => validateKnowledgeDraft({ ...base, files: [{ content: 'x' }] })).toThrow('附属文件路径无效');
    expect(() => validateKnowledgeDraft({ ...base, files: [{ path: 'a.txt' }] })).toThrow('内容无效');
    expect(() => validateKnowledgeDraft({ ...base, files: ['a.txt'] })).toThrow('附属文件项无效');
  });
});
