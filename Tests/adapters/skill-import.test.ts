import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readScannedSkill, scanSkillDirectory, stripSkillFrontmatter } from '../../packages/adapters/src/skill-import.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function scratch(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `cloudhelm-skill-import-${prefix}-`));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function write(root: string, relative: string, content: string | Buffer): Promise<void> {
  await mkdir(join(root, ...relative.split('/').slice(0, -1)), { recursive: true });
  await writeFile(join(root, ...relative.split('/')), content);
}

const entry = (name: string, description: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;

describe('stripSkillFrontmatter', () => {
  it('drops the leading YAML block and keeps the body untouched', () => {
    expect(stripSkillFrontmatter('---\nname: x\n---\n# Body\nStep.')).toBe('# Body\nStep.');
    expect(stripSkillFrontmatter('no frontmatter here')).toBe('no frontmatter here');
  });
});

describe('scanSkillDirectory', () => {
  it('reports a root SKILL.md as one single-mode skill with attachment metadata', async () => {
    const root = await scratch('single');
    await write(root, 'SKILL.md', entry('my-skill', '单技能示例', '# 正文\n步骤。'));
    await write(root, 'scripts/run.py', "print('hi')\n");
    await write(root, 'notes/deep/a.txt', '备注\n');
    await write(root, '.git/config', '[core]\n');
    const scan = await scanSkillDirectory(root);
    expect(scan.mode).toBe('single');
    expect(scan.candidates).toHaveLength(1);
    expect(scan.candidates[0]).toMatchObject({ name: 'my-skill', description: '单技能示例', fileCount: 2 });
    expect(scan.candidates[0]!.totalBytes).toBeGreaterThan(0);
  });

  it('treats sibling SKILL.md directories as a repository and ignores loose root markdown', async () => {
    const root = await scratch('repo');
    await write(root, 'loose.md', entry('loose', '散置文件', '正文'));
    await write(root, 'alpha/SKILL.md', entry('alpha', 'Alpha flows', '# Alpha'));
    await write(root, 'beta/SKILL.md', entry('Beta Skill', 'Beta flows', '# Beta'));
    const scan = await scanSkillDirectory(root);
    expect(scan.mode).toBe('repository');
    expect(scan.candidates.map((candidate) => candidate.name).sort()).toEqual(['alpha', 'beta-skill']);
  });

  it('deduplicates colliding skill names within one scan', async () => {
    const root = await scratch('dedup');
    await write(root, 'one/SKILL.md', entry('same-name', 'First', '# One'));
    await write(root, 'two/SKILL.md', entry('same-name', 'Second', '# Two'));
    const names = (await scanSkillDirectory(root)).candidates.map((candidate) => candidate.name).sort();
    expect(names).toEqual(['same-name', 'same-name-2']);
  });

  it('skips candidates whose names cannot be normalized and surfaces parser diagnostics', async () => {
    const root = await scratch('invalid');
    await write(root, 'bad-name/SKILL.md', entry('Not Valid!', '描述', '# Body'));
    await write(root, 'no-description/SKILL.md', entry('no-description', '   ', '# Body'));
    await expect(scanSkillDirectory(root)).rejects.toThrow('未找到可导入的技能');
    await write(root, 'good/SKILL.md', entry('good-skill', '有效技能', '# Good'));
    const scan = await scanSkillDirectory(root);
    expect(scan.candidates.map((candidate) => candidate.name)).toEqual(['good-skill']);
    expect(scan.warnings.join('\n')).toContain('Not Valid!');
    expect(scan.warnings.join('\n')).toContain('description is required');
  });

  it('warns when descriptions exceed the review budget and truncates them', async () => {
    const root = await scratch('long');
    await write(root, 'SKILL.md', entry('long-desc', '长'.repeat(501), '# Body'));
    const [candidate] = (await scanSkillDirectory(root)).candidates;
    expect(candidate!.description).toHaveLength(500);
    expect(candidate!.warnings.join('\n')).toContain('截断');
  });

  it('fails outright on empty or import-free directories', async () => {
    await expect(scanSkillDirectory(await scratch('empty'))).rejects.toThrow('未找到可导入的技能');
  });
});

describe('readScannedSkill', () => {
  it('loads the body plus UTF-8 text attachments as reviewed draft files', async () => {
    const root = await scratch('read');
    await write(root, 'SKILL.md', entry('my-skill', '单技能示例', '# 正文\n步骤。'));
    await write(root, 'scripts/run.py', "print('hi')\r\n");
    await write(root, 'notes/deep/a.txt', '备注\n');
    const [candidate] = (await scanSkillDirectory(root)).candidates;
    const { draft, warnings } = await readScannedSkill(candidate!);
    expect(warnings).toEqual([]);
    expect(draft.id).toBe('my-skill');
    expect(draft.body).toBe('# 正文\n步骤。');
    const files = draft.files ?? [];
    expect(files.map((file) => file.path).sort()).toEqual(['notes/deep/a.txt', 'scripts/run.py']);
    expect(files.find((file) => file.path === 'scripts/run.py')!.content).toBe("print('hi')\n");
    expect(files.find((file) => file.path === 'notes/deep/a.txt')!.content).toBe('备注\n');
  });

  it('skips binary and over-limit attachments with explicit warnings', async () => {
    const root = await scratch('skip');
    await write(root, 'SKILL.md', entry('mixed', '混合附件', '# Body'));
    await write(root, 'blob.bin', Buffer.from([0x68, 0x69, 0x00, 0x21]));
    await write(root, 'huge.txt', 'x'.repeat(128 * 1024 + 1));
    const [candidate] = (await scanSkillDirectory(root)).candidates;
    const { draft, warnings } = await readScannedSkill(candidate!);
    expect(draft.files).toBeUndefined();
    expect(warnings.join('\n')).toContain('blob.bin');
    expect(warnings.join('\n')).toContain('huge.txt');
  });
});
