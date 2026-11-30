import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dialog, ipcMain, type BrowserWindow } from 'electron';
import { readScannedSkill, scanSkillDirectory, type ScannedSkillCandidate } from '@cloudhelm/adapters';
import { validateKnowledgeDraft } from '@cloudhelm/core';
import type { SkillImportDraftView, SkillImportScanView } from '@cloudhelm/contracts';
import type { SqliteStore } from '@cloudhelm/adapters';
import { deletePersonalSkill, writePersonalSkill } from './skill-drafts.js';
import { isBundledSkill, readSkill, skillSelection } from './skill-settings.js';

/** File-mode read cap: 32 KB body plus frontmatter headroom. */
const LIMIT = 64 * 1024;
/** Directory-mode scan sessions: cached in the main process so the renderer
 * never round-trips raw paths; bounded count and lifetime. */
const SCAN_TTL_MS = 10 * 60 * 1000;
const SCAN_SESSIONS_MAX = 8;

export function parseSkillMarkdown(text: string) {
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n');
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/u.exec(normalized);
  if (!match) throw new Error('请选择包含 name 和 description 的 SKILL.md');
  const get = (key: string): string => {
    const fields = match[1]!.split('\n').filter((line) => line.startsWith(`${key}:`));
    if (fields.length !== 1) throw new Error(`SKILL.md 需要一个 ${key} 字段`);
    const value = fields[0]!.slice(key.length + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
    if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/gu, "'");
    return value;
  };
  return validateKnowledgeDraft({ id: get('name'), description: get('description'), body: match[2] });
}

async function readImport(filename: string) {
  const before = await lstat(filename);
  if (!before.isFile() || before.size > LIMIT) throw new Error('技能入口不是普通文件或超出大小上限');
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || before.ino !== stat.ino || before.dev !== stat.dev || stat.size > LIMIT) throw new Error('技能文件已变化');
    const buffer = Buffer.alloc(LIMIT + 1);
    let cursor = 0;
    while (cursor < buffer.length) {
      const { bytesRead } = await file.read(buffer, cursor, buffer.length - cursor, cursor);
      if (!bytesRead) break;
      cursor += bytesRead;
    }
    if (cursor > LIMIT) throw new Error('技能文件超出大小上限');
    return parseSkillMarkdown(new TextDecoder('utf8', { fatal: true }).decode(buffer.subarray(0, cursor)));
  } finally { await file.close(); }
}

interface ScanSession {
  mode: 'single' | 'repository';
  root: string;
  candidates: ScannedSkillCandidate[];
  warnings: string[];
  expiresAt: number;
}

function scanView(scanId: string, session: ScanSession): SkillImportScanView {
  return { scanId, mode: session.mode,
    candidates: session.candidates.map((candidate) => ({ name: candidate.name, description: candidate.description,
      fileCount: candidate.fileCount, totalBytes: candidate.totalBytes, warnings: [...candidate.warnings] })),
    warnings: [...session.warnings] };
}

export function registerSkillImportIpc(window: () => BrowserWindow | null, store: SqliteStore, changed: () => void): void {
  const sessions = new Map<string, ScanSession>();
  const expireSessions = (): void => {
    const now = Date.now();
    for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id);
    while (sessions.size > SCAN_SESSIONS_MAX) sessions.delete(sessions.keys().next().value as string);
  };
  ipcMain.handle('cloudhelm:read-skill', (_event, input: unknown) => readSkill(store, input));
  ipcMain.handle('cloudhelm:write-skill', (_event, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('无效技能操作');
    const action = input as Record<string, unknown>;
    if (action.kind === 'save') writePersonalSkill(store, action.draft, isBundledSkill,
      action.expected === undefined ? undefined : skillSelection(action.expected));
    else if (action.kind === 'delete') deletePersonalSkill(store, skillSelection(action.expected));
    else throw new Error('无效技能操作');
    changed();
  });
  ipcMain.handle('cloudhelm:pick-skill-import', async (event, kind: unknown) => {
    if (kind !== 'file' && kind !== 'directory') throw new Error('无效的技能导入方式');
    const owner = window();
    const current = () => owner && !owner.isDestroyed() && owner === window() && event.sender === owner.webContents
      && event.senderFrame === owner.webContents.mainFrame;
    if (!owner || !current()) throw new Error('导入入口已失效');
    const result = await dialog.showOpenDialog(owner, { title: kind === 'file' ? '选择 SKILL.md' : '选择技能文件夹（单技能或技能仓库）',
      properties: [kind === 'file' ? 'openFile' : 'openDirectory', 'dontAddToRecent'],
      ...(kind === 'file' && { filters: [{ name: 'Markdown', extensions: ['md'] }] }) });
    if (!current()) throw new Error('导入入口已失效');
    const path = result.canceled ? undefined : result.filePaths[0];
    if (!path) return null;
    try {
      if (kind === 'file') {
        if (basename(path).toLowerCase() !== 'skill.md') throw new Error('请选择 SKILL.md');
        return await readImport(path);
      }
      expireSessions();
      const scan = await scanSkillDirectory(path);
      const scanId = randomUUID();
      sessions.set(scanId, { mode: scan.mode, root: scan.root, candidates: scan.candidates, warnings: scan.warnings, expiresAt: Date.now() + SCAN_TTL_MS });
      expireSessions();
      return scanView(scanId, sessions.get(scanId)!);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) throw new Error('无法读取所选技能目录');
      throw error;
    }
  });
  ipcMain.handle('cloudhelm:read-skill-candidates', async (_event, scanId: unknown, names: unknown) => {
    if (typeof scanId !== 'string' || !Array.isArray(names) || !names.length || names.length > 48
      || names.some((name) => typeof name !== 'string' || !name.length || name.length > 48)) throw new Error('无效的技能导入读取请求');
    expireSessions();
    const session = sessions.get(scanId);
    if (!session || session.expiresAt <= Date.now()) throw new Error('导入会话已过期，请重新选择目录');
    const requested = [...new Set(names as string[])];
    const results: SkillImportDraftView[] = [];
    for (const name of requested) {
      const candidate = session.candidates.find((item) => item.name === name);
      if (!candidate) {
        results.push({ name, warnings: [], error: '该技能不在本次扫描中，请重新选择目录' });
        continue;
      }
      try {
        const { draft, warnings } = await readScannedSkill(candidate);
        results.push({ name, draft, warnings });
      } catch (error) {
        results.push({ name, warnings: [...candidate.warnings], error: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  });
  ipcMain.handle('cloudhelm:cancel-skill-import', (_event, scanId: unknown) => {
    if (typeof scanId !== 'string') throw new Error('无效的导入会话');
    sessions.delete(scanId);
  });
}
