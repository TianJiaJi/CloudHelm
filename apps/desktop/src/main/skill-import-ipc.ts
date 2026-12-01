import { basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { decodeSkillText, parseSkillDocument, readBoundedSkillFile, readScannedSkill, scanSkillDirectory, scanSkillPackage,
  SKILL_ENTRY_MAX_BYTES, SKILL_PACKAGE_MAX_BYTES, type ScannedSkillDraft, type SqliteStore } from '@cloudhelm/adapters';
import type { SkillImportCandidateView, SkillImportDraftView, SkillImportScanView } from '@cloudhelm/contracts';
import { deletePersonalSkill, writePersonalSkill } from './skill-drafts.js';
import { isBundledSkill, readSkill, skillSelection } from './skill-settings.js';

const SCAN_TTL_MS = 10 * 60 * 1000;
const SCAN_SESSIONS_MAX = 4;
export const parseSkillMarkdown = (text: string) => parseSkillDocument(text).draft;

interface ScanCandidate extends SkillImportCandidateView { read(): Promise<ScannedSkillDraft> }
interface ScanSession {
  mode: 'single' | 'repository';
  candidates: ScanCandidate[];
  warnings: string[];
  expiresAt: number;
}

function importLimit(name: string): number {
  if (name.toLowerCase() === 'skill.md') return SKILL_ENTRY_MAX_BYTES;
  if (['.zip', '.skill'].includes(extname(name).toLowerCase())) return SKILL_PACKAGE_MAX_BYTES;
  throw new Error('请选择 SKILL.md、.zip 或 .skill');
}

export function registerSkillImportIpc(window: () => BrowserWindow | null, store: SqliteStore, changed: () => void): void {
  const sessions = new Map<string, ScanSession>();
  const expireSessions = (): void => {
    const now = Date.now();
    for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id);
    while (sessions.size > SCAN_SESSIONS_MAX) sessions.delete(sessions.keys().next().value as string);
  };
  const isOwner = (event: IpcMainInvokeEvent, owner = window()): owner is BrowserWindow =>
    !!owner && owner === window() && !owner.isDestroyed() && event.sender === owner.webContents
    && event.senderFrame === owner.webContents.mainFrame;

  function saveScan(scan: Omit<ScanSession, 'expiresAt'>): SkillImportScanView {
    const scanId = randomUUID();
    sessions.set(scanId, { ...scan, expiresAt: Date.now() + SCAN_TTL_MS });
    expireSessions();
    return { scanId, mode: scan.mode, warnings: scan.warnings, candidates: scan.candidates.map(({ name, description,
      fileCount, totalBytes, warnings }) => ({ name, description, fileCount, totalBytes, warnings })) };
  }
  async function parseFile(name: string, bytes: Buffer) {
    if (bytes.byteLength > importLimit(name)) throw new Error('技能文件超出大小上限');
    if (name.toLowerCase() === 'skill.md') return parseSkillMarkdown(decodeSkillText(bytes));
    const scan = await scanSkillPackage(bytes);
    return saveScan({ ...scan, candidates: scan.candidates.map(({ draft, ...candidate }) => ({ ...candidate,
      read: async () => ({ draft, warnings: candidate.warnings }) })) });
  }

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
    if (!owner || !isOwner(event, owner)) throw new Error('导入入口已失效');
    const result = await dialog.showOpenDialog(owner, { title: kind === 'file' ? '选择技能文件或压缩包' : '选择技能文件夹（单技能或技能仓库）',
      properties: [kind === 'file' ? 'openFile' : 'openDirectory', 'dontAddToRecent'],
      ...(kind === 'file' && { filters: [{ name: '技能文件', extensions: ['md', 'zip', 'skill'] }] }) });
    if (!isOwner(event, owner)) throw new Error('导入入口已失效');
    const path = result.canceled ? undefined : result.filePaths[0];
    if (!path) return null;
    try {
      if (kind === 'file') return await parseFile(basename(path), await readBoundedSkillFile(path, importLimit(basename(path))));
      const scan = await scanSkillDirectory(path);
      return saveScan({ ...scan, candidates: scan.candidates.map((candidate) => ({ ...candidate,
        read: () => readScannedSkill(candidate) })) });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) throw new Error('无法读取所选技能文件或目录');
      throw error;
    }
  });
  ipcMain.handle('cloudhelm:preview-skill-file', (event, name: unknown, bytes: unknown) => {
    if (!isOwner(event) || typeof name !== 'string' || !name.length || name.length > 255 || !(bytes instanceof Uint8Array))
      throw new Error('无效的技能文件');
    if (bytes.byteLength > importLimit(name)) throw new Error('技能文件超出大小上限');
    return parseFile(name, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
  ipcMain.handle('cloudhelm:read-skill-candidates', async (event, scanId: unknown, names: unknown) => {
    if (!isOwner(event) || typeof scanId !== 'string' || !Array.isArray(names) || !names.length || names.length > 48
      || names.some((name) => typeof name !== 'string' || !name.length || name.length > 48)) throw new Error('无效的技能导入读取请求');
    expireSessions();
    const session = sessions.get(scanId);
    if (!session) throw new Error('导入会话已过期，请重新选择');
    const results: SkillImportDraftView[] = [];
    for (const name of new Set(names as string[])) {
      const candidate = session.candidates.find((item) => item.name === name);
      if (!candidate) { results.push({ name, warnings: [], error: '该技能不在本次扫描中，请重新选择' }); continue; }
      try { results.push({ name, ...await candidate.read() }); }
      catch (error) { results.push({ name, warnings: candidate.warnings, error: error instanceof Error ? error.message : '技能无法读取' }); }
    }
    return results;
  });
  ipcMain.handle('cloudhelm:cancel-skill-import', (event, scanId: unknown) => {
    if (!isOwner(event) || typeof scanId !== 'string') throw new Error('无效的导入会话');
    sessions.delete(scanId);
  });
}
