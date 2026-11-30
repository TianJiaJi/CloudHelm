import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent';
import { SKILL_DESCRIPTION_MAX, SKILL_FILES_MAX, SKILL_FILES_TOTAL_MAX_BYTES, SKILL_FILE_MAX_BYTES,
  SKILL_FILE_PATH_MAX, validateKnowledgeDraft, type KnowledgeDraft, type KnowledgeFile } from '@cloudhelm/core';

/** Open-Agent-Skills directory import (W2b), two phases: scanSkillDirectory
 * enumerates candidates through pi's standard loadSkillsFromDir parser
 * (multi-line/folded YAML, unknown fields ignored), readScannedSkill loads
 * the SKILL.md body plus UTF-8 text attachments. Binary or over-limit
 * attachments are skipped with warnings; every draft still passes
 * validateKnowledgeDraft, so nothing enters the library unreviewed. Raw
 * directory paths stay in the main process; the renderer only ever sees the
 * candidate metadata. */

export const SKILL_ENTRY_MAX_BYTES = 1024 * 1024;
const SKILL_FILE = 'SKILL.md';

export interface ScannedSkillCandidate {
  /** Normalized library id (claimed, unique within the scan). */
  name: string;
  description: string;
  /** Absolute skill directory; main-process only. */
  directory: string;
  fileCount: number;
  totalBytes: number;
  warnings: string[];
}
export interface SkillScanResult {
  mode: 'single' | 'repository';
  root: string;
  candidates: ScannedSkillCandidate[];
  /** Scan-level notes: parser diagnostics and skipped candidates. */
  warnings: string[];
}
export interface ScannedSkillDraft {
  draft: KnowledgeDraft;
  warnings: string[];
}

/** Mirrors pi's frontmatter extraction: strip the leading `---` block, keep
 * the body. Only runs on files loadSkillsFromDir already parsed. */
export function stripSkillFrontmatter(text: string): string {
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n');
  if (!normalized.startsWith('---')) return normalized.trim();
  const end = normalized.indexOf('\n---', 3);
  if (end === -1) return normalized.trim();
  return normalized.slice(end + 4).replace(/^\n/u, '').trim();
}

async function readTextFile(filename: string, maxBytes: number): Promise<{ text: string; binary: boolean }> {
  const buffer = await readFile(filename);
  if (buffer.byteLength > maxBytes) throw new Error('文件超出大小上限');
  if (buffer.includes(0)) return { text: '', binary: true };
  try {
    return { text: new TextDecoder('utf8', { fatal: true }).decode(buffer), binary: false };
  } catch {
    return { text: '', binary: true };
  }
}

/** Enumerate attachment files under a skill directory (symlinks and VCS
 * internals excluded); SKILL.md itself is not an attachment. */
async function walkSkillFiles(directory: string): Promise<Array<{ path: string; bytes: number }>> {
  const files: Array<{ path: string; bytes: number }> = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(current, entry.name), rel);
      else if (entry.isFile() && !(prefix === '' && entry.name.toLowerCase() === SKILL_FILE.toLowerCase()))
        files.push({ path: rel, bytes: (await stat(join(current, entry.name))).size });
    }
  };
  await walk(directory, '');
  return files;
}

function claimName(raw: string, used: Set<string>): string | undefined {
  const normalized = raw.trim().replace(/\s+/gu, '-').toLowerCase();
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(normalized) || normalized.length > 48) return undefined;
  let name = normalized;
  for (let suffix = 2; used.has(name); suffix += 1) {
    name = `${normalized}-${suffix}`;
    if (name.length > 48) return undefined;
  }
  used.add(name);
  return name;
}

/** Phase 1: discover importable skills. A root with SKILL.md is a single
 * skill; otherwise every subdirectory with SKILL.md is a repo candidate.
 * Loose root .md files pi would treat as skills are ignored here. */
export async function scanSkillDirectory(root: string): Promise<SkillScanResult> {
  if (!(await stat(root)).isDirectory()) throw new Error('请选择一个技能目录');
  const { skills, diagnostics } = loadSkillsFromDir({ dir: root, source: 'cloudhelm-import' });
  const warnings = [...new Set(diagnostics.map((diagnostic) => diagnostic.message))];
  const used = new Set<string>();
  const candidates: ScannedSkillCandidate[] = [];
  for (const skill of skills) {
    if (basename(skill.filePath).toLowerCase() !== SKILL_FILE.toLowerCase()) continue;
    const name = claimName(skill.name, used);
    if (!name) {
      warnings.push(`技能 ${skill.name} 的名称无法归一化为有效 id，已跳过`);
      continue;
    }
    let description = skill.description.replace(/\s+/gu, ' ').trim();
    if (!description) {
      warnings.push(`技能 ${name} 缺少 description，已跳过`);
      used.delete(name);
      continue;
    }
    const candidateWarnings: string[] = [];
    if (description.length > SKILL_DESCRIPTION_MAX) {
      description = description.slice(0, SKILL_DESCRIPTION_MAX);
      candidateWarnings.push(`描述超过 ${SKILL_DESCRIPTION_MAX} 字，导入时将截断`);
    }
    try {
      const entry = await readTextFile(skill.filePath, SKILL_ENTRY_MAX_BYTES);
      if (entry.binary) throw new Error('SKILL.md 不是 UTF-8 文本');
      validateKnowledgeDraft({ id: name, description, body: stripSkillFrontmatter(entry.text).trim() });
    } catch (error) {
      warnings.push(`技能 ${name} 无法导入：${error instanceof Error ? error.message : String(error)}`);
      used.delete(name);
      continue;
    }
    const files = await walkSkillFiles(skill.baseDir);
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    if (files.length > SKILL_FILES_MAX) candidateWarnings.push(`附属文件超过 ${SKILL_FILES_MAX} 个，仅导入前 ${SKILL_FILES_MAX} 个`);
    if (totalBytes > SKILL_FILES_TOTAL_MAX_BYTES)
      candidateWarnings.push(`附属文件总量超过 ${SKILL_FILES_TOTAL_MAX_BYTES / 1024} KB，超限部分将跳过`);
    candidates.push({ name, description, directory: skill.baseDir, fileCount: files.length, totalBytes, warnings: candidateWarnings });
  }
  if (!candidates.length) {
    throw new Error(warnings.length ? `未找到可导入的技能：${warnings[0]}`
      : '未找到可导入的技能：单技能目录需直接包含 SKILL.md，技能仓库需包含若干含 SKILL.md 的子目录。');
  }
  return { mode: candidates.length === 1 && candidates[0]!.directory === resolve(root) ? 'single' : 'repository',
    root, candidates, warnings };
}

/** Phase 2: load one candidate in full — SKILL.md body plus attachments.
 * Binary, over-limit or invalid-path attachments are skipped with warnings;
 * the assembled draft goes through validateKnowledgeDraft unchanged. */
export async function readScannedSkill(candidate: ScannedSkillCandidate): Promise<ScannedSkillDraft> {
  const warnings: string[] = [];
  const entry = await readTextFile(join(candidate.directory, SKILL_FILE), SKILL_ENTRY_MAX_BYTES);
  if (entry.binary) throw new Error('SKILL.md 不是 UTF-8 文本');
  const body = stripSkillFrontmatter(entry.text).trim();
  let description = candidate.description.replace(/\s+/gu, ' ').trim();
  if (description.length > SKILL_DESCRIPTION_MAX) {
    description = description.slice(0, SKILL_DESCRIPTION_MAX);
    warnings.push(`描述超过 ${SKILL_DESCRIPTION_MAX} 字，已截断`);
  }
  const files: KnowledgeFile[] = [];
  let totalBytes = 0;
  for (const scanned of await walkSkillFiles(candidate.directory)) {
    if (files.length >= SKILL_FILES_MAX) {
      warnings.push(`附属文件超过 ${SKILL_FILES_MAX} 个，已跳过其余文件`);
      break;
    }
    if (scanned.path.length > SKILL_FILE_PATH_MAX || /[\u0000-\u001f\u007f]/u.test(scanned.path)) {
      warnings.push(`附属文件 ${scanned.path} 路径无效，已跳过`);
      continue;
    }
    if (scanned.bytes > SKILL_FILE_MAX_BYTES) {
      warnings.push(`附属文件 ${scanned.path} 超过 ${SKILL_FILE_MAX_BYTES / 1024} KB，已跳过`);
      continue;
    }
    const file = await readTextFile(join(candidate.directory, ...scanned.path.split('/')), SKILL_FILE_MAX_BYTES + 1);
    if (file.binary) {
      warnings.push(`附属文件 ${scanned.path} 不是 UTF-8 文本，已跳过`);
      continue;
    }
    const content = file.text.replace(/\r\n/gu, '\n');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (totalBytes + bytes > SKILL_FILES_TOTAL_MAX_BYTES) {
      warnings.push(`附属文件 ${scanned.path} 会使总量超过 ${SKILL_FILES_TOTAL_MAX_BYTES / 1024} KB，已跳过`);
      continue;
    }
    totalBytes += bytes;
    files.push({ path: scanned.path, content });
  }
  const draft = validateKnowledgeDraft({ id: candidate.name, description, body, ...(files.length ? { files } : {}) });
  return { draft, warnings };
}
