import { posix } from 'node:path';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';
import { SKILL_FILE_MAX_BYTES } from '@cloudhelm/core';
import { assembleSkillDraft, claimSkillName, decodeSkillText, parseSkillDocument, SKILL_ENTRY_MAX_BYTES,
  SKILL_IMPORT_MAX_CANDIDATES, type ScannedSkillDraft, type SkillCandidateMetadata } from './skill-import.js';

export const SKILL_PACKAGE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 8192;
const MAX_INFLATED_BYTES = 32 * 1024 * 1024;

function openArchive(buffer: Buffer): Promise<ZipFile> {
  return new Promise((resolve, reject) => fromBuffer(buffer, {
    lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true
  }, (error, zip) => { if (error || !zip) reject(new Error('无法识别技能压缩包')); else resolve(zip); }));
}

function readDirectory(zip: ZipFile): Promise<Entry[]> {
  return new Promise((resolve, reject) => {
    if (zip.entryCount > MAX_ZIP_ENTRIES) { reject(new Error('技能压缩包文件过多')); return; }
    const entries: Entry[] = [];
    zip.on('entry', (entry: Entry) => { entries.push(entry); zip.readEntry(); });
    zip.once('error', () => reject(new Error('技能压缩包目录损坏或包含不安全路径')));
    zip.once('end', () => resolve(entries));
    zip.readEntry();
  });
}

function ordinaryEntry(entry: Entry): boolean {
  const type = (entry.externalFileAttributes >>> 16) & 0o170000;
  return !entry.fileName.endsWith('/') && (type === 0 || type === 0o100000)
    && !entry.fileName.split('/').some((segment) => ['.git', 'node_modules', '__macosx'].includes(segment.toLowerCase()));
}

async function readEntry(zip: ZipFile, entry: Entry, max: number): Promise<Buffer> {
  if (entry.uncompressedSize > max) throw new Error('技能文件超出大小上限');
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => zip.openReadStream(entry,
    (error, value) => { if (error || !value) reject(new Error('压缩包文件无法读取')); else resolve(value); }));
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    bytes += buffer.length;
    if (bytes > max || bytes > entry.uncompressedSize) throw new Error('压缩包文件超出大小上限');
    chunks.push(buffer);
  }
  if (bytes !== entry.uncompressedSize) throw new Error('压缩包文件长度不符');
  return Buffer.concat(chunks, bytes);
}

export interface SkillPackageScan {
  mode: 'single' | 'repository';
  candidates: (SkillCandidateMetadata & ScannedSkillDraft)[];
  warnings: string[];
}

/** Parse ZIP/.skill (ZIP) in memory. No file from the archive is written to disk. */
export async function scanSkillPackage(buffer: Buffer): Promise<SkillPackageScan> {
  if (buffer.byteLength > SKILL_PACKAGE_MAX_BYTES) throw new Error('技能压缩包不能超过 20 MB');
  const zip = await openArchive(buffer);
  try {
    const raw = await readDirectory(zip);
    const entries = raw.filter(ordinaryEntry);
    const names = new Set<string>();
    for (const entry of entries) {
      const key = entry.fileName.normalize('NFC').toLowerCase();
      if (names.has(key)) throw new Error('技能压缩包包含重复文件路径');
      names.add(key);
    }
    const roots = entries.filter(({ fileName }) => posix.basename(fileName) === 'SKILL.md');
    if (roots.length > SKILL_IMPORT_MAX_CANDIDATES) throw new Error('一次最多扫描 48 个技能');
    const directories = new Set(roots.map(({ fileName }) => posix.dirname(fileName)));
    const warnings: string[] = [];
    if (raw.some((entry) => !entry.fileName.endsWith('/') && !ordinaryEntry(entry))) warnings.push('已跳过链接、非普通文件或版本库内部文件');
    const candidates: SkillPackageScan['candidates'] = [];
    const used = new Set<string>();
    let inflated = 0;
    const read = (entry: Entry, max: number): Promise<Buffer> => {
      if (entry.uncompressedSize > max || inflated + entry.uncompressedSize > MAX_INFLATED_BYTES)
        return Promise.reject(new Error('技能压缩包解压超出限制'));
      inflated += entry.uncompressedSize;
      return readEntry(zip, entry, max);
    };
    for (const root of roots) {
      const directory = posix.dirname(root.fileName);
      const prefix = directory === '.' ? '' : `${directory}/`;
      try {
        const base = parseSkillDocument(decodeSkillText(await read(root, SKILL_ENTRY_MAX_BYTES)));
        const attachments = entries.flatMap((entry) => {
          if (entry === root || !entry.fileName.startsWith(prefix)) return [];
          const path = entry.fileName.slice(prefix.length);
          // A nested SKILL.md belongs to its own package, not the ancestor's attachments.
          if ([...directories].some((child) => child !== directory && child !== '.' && child.startsWith(prefix)
            && entry.fileName.startsWith(`${child}/`))) return [];
          return [{ path, bytes: entry.uncompressedSize, read: () => read(entry, SKILL_FILE_MAX_BYTES) }];
        });
        const parsed = await assembleSkillDraft(base, attachments);
        const name = claimSkillName(parsed.draft.id, used);
        candidates.push({ ...parsed, draft: { ...parsed.draft, id: name }, name, description: parsed.draft.description,
          fileCount: parsed.draft.files?.length ?? 0, totalBytes: parsed.draft.files?.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0) ?? 0 });
      } catch (error) { warnings.push(error instanceof Error ? error.message : '技能无法读取'); }
    }
    if (!candidates.length) throw new Error(`未找到可导入的技能：${warnings[0] ?? '压缩包需要包含 SKILL.md'}`);
    return { mode: candidates.length === 1 ? 'single' : 'repository', candidates, warnings };
  } finally { zip.close(); }
}
