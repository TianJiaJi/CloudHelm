import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SKILL_FILES_MAX, SKILL_FILES_TOTAL_MAX_BYTES, SKILL_FILE_MAX_BYTES,
  validateKnowledgeDraft, validSkillFilePath, type KnowledgeDraft, type KnowledgeFile } from '@cloudhelm/core';
import { parseSkillDocument, SKILL_ENTRY_MAX_BYTES } from './skill-markdown.js';
export { parseSkillDocument, SKILL_ENTRY_MAX_BYTES, stripSkillFrontmatter } from './skill-markdown.js';

const SKILL_FILE = 'SKILL.md';
const MAX_DIRECTORY_ENTRIES = 8192;
const MAX_DEPTH = 20;
export const SKILL_IMPORT_MAX_CANDIDATES = 48;

export interface SkillCandidateMetadata {
  name: string;
  description: string;
  fileCount: number;
  totalBytes: number;
  warnings: string[];
}
export interface ScannedSkillCandidate extends SkillCandidateMetadata { directory: string }
export interface SkillScanResult {
  mode: 'single' | 'repository';
  root: string;
  candidates: ScannedSkillCandidate[];
  warnings: string[];
}
export interface ScannedSkillDraft { draft: KnowledgeDraft; warnings: string[] }
interface SkillAttachment { path: string; bytes: number; read(): Promise<Buffer> }

export async function readBoundedSkillFile(filename: string, maxBytes: number): Promise<Buffer> {
  const before = await lstat(filename);
  if (!before.isFile() || before.size > maxBytes) throw new Error('技能入口不是普通文件或超出大小上限');
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || before.ino !== stat.ino || before.dev !== stat.dev || stat.size > maxBytes) throw new Error('技能文件已变化');
    const buffer = Buffer.alloc(Math.min(maxBytes, stat.size) + 1);
    let cursor = 0;
    while (cursor < buffer.length) {
      const { bytesRead } = await file.read(buffer, cursor, buffer.length - cursor, cursor);
      if (!bytesRead) break;
      cursor += bytesRead;
    }
    if (cursor > stat.size) throw new Error('技能文件已变化');
    return buffer.subarray(0, cursor);
  } finally { await file.close(); }
}

export function decodeSkillText(buffer: Buffer): string {
  const text = new TextDecoder('utf8', { fatal: true }).decode(buffer).replace(/\r\n/gu, '\n');
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(text)) throw new Error('不是 UTF-8 文本');
  return text;
}

export function claimSkillName(id: string, used: Set<string>): string {
  let name = id;
  for (let suffix = 2; used.has(name); suffix++) {
    const ending = `-${suffix}`;
    name = `${id.slice(0, 48 - ending.length).replace(/-+$/u, '')}${ending}`;
  }
  used.add(name);
  return name;
}

export async function assembleSkillDraft(base: ScannedSkillDraft, attachments: readonly SkillAttachment[]): Promise<ScannedSkillDraft> {
  const files: KnowledgeFile[] = [];
  const warnings = [...base.warnings];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const item of attachments) {
    const { path, bytes } = item;
    if (files.length >= SKILL_FILES_MAX) { warnings.push(`仅导入前 ${SKILL_FILES_MAX} 个有效文件`); break; }
    const key = path.normalize('NFC').toLowerCase();
    if (!validSkillFilePath(path) || seen.has(key) || [...seen].some((other) => other.startsWith(`${key}/`) || key.startsWith(`${other}/`))) {
      warnings.push(`附属文件 ${path} 路径无效或冲突，已跳过`); continue;
    }
    if (bytes > SKILL_FILE_MAX_BYTES || totalBytes + bytes > SKILL_FILES_TOTAL_MAX_BYTES) {
      warnings.push(`附属文件 ${path} 超出大小上限，已跳过`); continue;
    }
    let content: string;
    try { content = decodeSkillText(await item.read()); }
    catch { warnings.push(`附属文件 ${path} 无法读取或不是 UTF-8 文本，已跳过`); continue; }
    totalBytes += Buffer.byteLength(content, 'utf8');
    seen.add(key); files.push({ path, content });
  }
  return { warnings, draft: validateKnowledgeDraft({ ...base.draft, ...(files.length ? { files } : {}) }) };
}

async function walkSkillDirectory(root: string, stopAtSkill: boolean): Promise<{ entries: SkillAttachment[]; skills: string[] }> {
  const entries: SkillAttachment[] = [], skills: string[] = [];
  let visited = 0;
  async function walk(prefix: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) throw new Error('技能目录嵌套过深');
    const contents = await readdir(join(root, prefix), { withFileTypes: true });
    visited += contents.length;
    if (visited > MAX_DIRECTORY_ENTRIES) throw new Error('技能目录文件过多，请选择更具体的目录');
    const hasSkill = contents.some((entry) => entry.isFile() && entry.name === SKILL_FILE);
    if (stopAtSkill && hasSkill) {
      if (skills.length >= SKILL_IMPORT_MAX_CANDIDATES) throw new Error('一次最多扫描 48 个技能');
      skills.push(join(root, prefix)); return;
    }
    for (const entry of contents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (['.git', 'node_modules'].includes(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (!stopAtSkill && entry.isFile() && path !== SKILL_FILE) {
        const filename = join(root, path);
        const expected = resolve(filename);
        entries.push({ path, bytes: (await lstat(filename)).size, read: async () => {
          if (await realpath(filename) !== expected) throw new Error('附属文件位置已变化');
          return readBoundedSkillFile(filename, SKILL_FILE_MAX_BYTES);
        } });
      }
    }
  }
  await walk('', 0);
  return { entries, skills };
}

async function readDirectoryEntry(directory: string, name?: string): Promise<ScannedSkillDraft> {
  if (await realpath(directory) !== directory) throw new Error('技能目录位置已变化');
  const body = decodeSkillText(await readBoundedSkillFile(join(directory, SKILL_FILE), SKILL_ENTRY_MAX_BYTES));
  return parseSkillDocument(body, name);
}

export async function scanSkillDirectory(path: string): Promise<SkillScanResult> {
  const root = await realpath(path);
  const { skills } = await walkSkillDirectory(root, true);
  const warnings: string[] = [];
  const used = new Set<string>();
  const candidates: ScannedSkillCandidate[] = [];
  for (const directory of skills) {
    try {
      const { draft, warnings: notes } = await readDirectoryEntry(directory);
      const { entries } = await walkSkillDirectory(directory, false);
      candidates.push({ name: claimSkillName(draft.id, used), description: draft.description, directory,
        fileCount: entries.length, totalBytes: entries.reduce((sum, file) => sum + file.bytes, 0), warnings: notes });
    } catch (error) { warnings.push(error instanceof Error ? error.message : '无法读取技能'); }
  }
  if (!candidates.length) throw new Error(`未找到可导入的技能${warnings[0] ? `：${warnings[0]}` : '。请选择包含 SKILL.md 的目录。'}`);
  return { mode: candidates.length === 1 && candidates[0]!.directory === root ? 'single' : 'repository', root, candidates, warnings };
}

export async function readScannedSkill(candidate: ScannedSkillCandidate): Promise<ScannedSkillDraft> {
  const base = await readDirectoryEntry(candidate.directory, candidate.name);
  const { entries } = await walkSkillDirectory(candidate.directory, false);
  return assembleSkillDraft(base, entries);
}
