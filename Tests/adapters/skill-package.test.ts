import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { scanSkillPackage } from '../../packages/adapters/src/skill-package.js';

const markdown = '---\nname: github-guide\ndescription: >-\n  GitHub guide on\n  writing releases\ndisable-model-invocation: true\nuser-invocable: true\n---\n# Steps';

function archive(entries: Array<[path: string, data: string | Buffer, kind?: 'symlink']>): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [path, data, kind] of entries) {
    const name = Buffer.from(path), content = (typeof data === 'string' ? Buffer.from(data) : data);
    const compressed = deflateRawSync(content), sum = crc32(content);
    const local = Buffer.alloc(30), header = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(sum, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    header.writeUInt32LE(0x02014b50); header.writeUInt16LE(0x0314, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(8, 10);
    header.writeUInt32LE(sum, 16); header.writeUInt32LE(compressed.length, 20); header.writeUInt32LE(content.length, 24);
    header.writeUInt16LE(name.length, 28); header.writeUInt32LE(((kind === 'symlink' ? 0o120777 : 0o100644) << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    parts.push(local, name, compressed); central.push(header, name); offset += local.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((n, item) => n + item.length, 0), 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

describe('skill ZIP imports', () => {
  it('reads nested GitHub packages and preserves UTF-8 scripts, references, YAML and invocation settings', async () => {
    const root = 'repo-main/skills/github-guide';
    const scan = await scanSkillPackage(archive([[`${root}/SKILL.md`, markdown], [`${root}/scripts/guide.py`, 'print("guide")\r\n'],
      [`${root}/references/test.md`, 'example'], [`${root}/logo.png`, Buffer.from([0xff, 0x00])],
      [`${root}/link.sh`, 'outside', 'symlink'], ['repo-main/README.md', 'unrelated']]));
    expect(scan).toMatchObject({ mode: 'single', candidates: [{ name: 'github-guide', fileCount: 2, draft: {
      id: 'github-guide', description: 'GitHub guide on writing releases', body: '# Steps', disableModelInvocation: true,
      files: [{ path: 'scripts/guide.py', content: 'print("guide")\n' }, { path: 'references/test.md', content: 'example' }]
    } }] });
    expect(scan.candidates[0]!.warnings.join()).toContain('logo.png');
    expect(scan.warnings.join()).toContain('已跳过链接');
  });

  it('rejects traversal and case-insensitive collisions without extracting anything to disk', async () => {
    await expect(scanSkillPackage(archive([['SKILL.md', markdown], ['../outside.txt', 'bad']]))).rejects.toThrow('不安全路径');
    await expect(scanSkillPackage(archive([['SKILL.md', markdown], ['scripts/a.sh', 'first'], ['scripts/A.sh', 'second']]))).rejects.toThrow('重复文件路径');
  });
});
