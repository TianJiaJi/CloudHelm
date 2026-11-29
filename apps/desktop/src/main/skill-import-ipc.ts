import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { dialog, ipcMain, type BrowserWindow } from 'electron';
import { validateKnowledgeDraft } from '@cloudhelm/core';
import type { SqliteStore } from '@cloudhelm/adapters';
import { deletePersonalSkill, writePersonalSkill } from './skill-drafts.js';
import { isBundledSkill, readSkill, skillSelection } from './skill-settings.js';

const LIMIT = 16 * 1024;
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

export function registerSkillImportIpc(window: () => BrowserWindow | null, store: SqliteStore, changed: () => void): void {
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
    const result = await dialog.showOpenDialog(owner, { title: kind === 'file' ? '选择 SKILL.md' : '选择包含 SKILL.md 的技能目录',
      properties: [kind === 'file' ? 'openFile' : 'openDirectory', 'dontAddToRecent'],
      ...(kind === 'file' && { filters: [{ name: 'Markdown', extensions: ['md'] }] }) });
    if (!current()) throw new Error('导入入口已失效');
    const path = result.canceled ? undefined : result.filePaths[0];
    if (!path) return null;
    if (kind === 'directory' && !(await lstat(path)).isDirectory()) throw new Error('技能目录无效');
    const filename = kind === 'file' ? path : join(path, 'SKILL.md');
    if (basename(filename).toLowerCase() !== 'skill.md') throw new Error('请选择 SKILL.md');
    try { return await readImport(filename); } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) throw new Error('无法读取所选 SKILL.md');
      throw error;
    }
  });
}
