import { useEffect, useId, useRef, useState } from 'react';
import type { ManualFileOpenResult, ManualFileUnavailableReason, ManualSftpUploadResult } from '@cloudhelm/contracts';
import { useUi } from './store.js';
import { MenuEntryList, openContextMenu, type ContextMenuEntry } from './context-menu.js';
import { copyEntries, copyText } from './clipboard.js';
import { Button, Icon, Pill } from './ui/index.js';
import { AnchoredMenu } from './anchored-menu.js';
import { useMenuAnchor } from './composer-controls.js';
import { BINDABLE_ACTIONS, bindingFromEvent, formatBinding, isMacPlatform, resolveDefaultBinding } from './shortcuts.js';
import { useShortcuts } from './shortcut-store.js';
import styles from './files-page.module.css';

const fileBindings = { 'copy-path': 'mod+shift+c', 'copy-name': 'mod+c', open: 'enter', move: 'f2',
  delete: 'delete', download: 'mod+shift+d' } as const;
type FileAction = keyof typeof fileBindings;

type RemoteEntry = Awaited<ReturnType<typeof window.cloudhelm.listRemote>>[number];
const unavailableLabel: Record<ManualFileUnavailableReason, string> = {
  binary: '检测到二进制数据，不能用文本编辑器打开。',
  'non-utf8': '不是有效的 UTF-8 文本。可下载后用支持原始编码的编辑器打开。',
  'too-large': '文件超过文本编辑器的 1 MiB 上限。',
  'not-regular': '不是可打开的普通文件。',
  'permission-denied': '当前 SSH 登录账号没有读取权限。'
};
const uploadStatus = { uploaded: '已上传', exists: '已跳过：同名文件已存在', 'local-file-error': '无法读取本地文件或超出 1 GiB',
  'permission-denied': '远程目录权限不足', unconfirmed: '未确认完成，请先核对远端目录' };
const append = (directory: string, name: string): string => `${directory.replace(/\/$/u, '')}/${name}`;
const sizes = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
function sizeLabel(bytes: number): string {
  const step = bytes >= 1024 ** 3 ? [1024 ** 3, 'GiB'] as const : bytes >= 1024 ** 2 ? [1024 ** 2, 'MiB'] as const
    : bytes >= 1024 ? [1024, 'KiB'] as const : [1, 'B'] as const;
  return `${sizes.format(bytes / step[0])} ${step[1]}`;
}

export function FilesPage({ hostId, host, report, visible }: { hostId: string; host: string; visible: boolean; report(error: string): void }): React.JSX.Element {
  const mac = isMacPlatform();
  const shortcutSettings = useShortcuts();
  const blockedShortcuts = new Set(shortcutSettings.enabled ? BINDABLE_ACTIONS
    .filter(({ scope }) => scope === 'global').map(({ id }) => shortcutSettings.bindings[id]) : []);
  const fileBinding = (id: FileAction): string | undefined => {
    const binding = resolveDefaultBinding(fileBindings[id], mac);
    return blockedShortcuts.has(binding) ? undefined : binding;
  };
  const shortcutHint = (id: FileAction): string | undefined => {
    const binding = fileBinding(id);
    return binding ? formatBinding(binding, mac) : undefined;
  };
  const config = useUi((state) => state.snapshot?.hosts.find((item) => item.id === hostId));
  const settings = config?.connection;
  const cwd = useUi((state) => Object.values(state.terminals).filter((terminal) => terminal.hostId === hostId && !terminal.taskId && terminal.state === 'human' && terminal.cwd)
    .sort((a, b) => (b.cwdUpdatedAt ?? 0) - (a.cwdUpdatedAt ?? 0))[0]?.cwd);
  const connected = config?.status === 'connected';
  const configured = settings?.session?.directory?.replace(/^~(?=\/|$)/u, '.') || '.';
  const initial = settings?.files?.followCwd !== false && cwd ? cwd : configured;
  const [path, setPath] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(settings?.files?.followCwd !== false);
  const [refresh, setRefresh] = useState(0);
  const [watchFailed, setWatchFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<{ path: string; items: RemoteEntry[] }>();
  const [uploading, setUploading] = useState(false);
  const [upload, setUpload] = useState<Extract<ManualSftpUploadResult, { status: 'finished' }>>();
  const pendingUpload = useRef(false);
  const fileLock = useRef(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileNotice, setFileNotice] = useState('');
  const [unavailable, setUnavailable] = useState<Extract<ManualFileOpenResult, { status: 'unavailable' }>>();
  const [selectedName, setSelectedName] = useState<string>();
  const [history, setHistory] = useState<{ back: string[]; forward: string[] }>({ back: [], forward: [] });
  const selectedMenu = useMenuAnchor();
  const directoryRevision = useUi((state) => state.fileRevisions[hostId] ?? 0);
  const revision = refresh + directoryRevision;
  const [action, setAction] = useState<{ kind: 'create' | 'mkdir' | 'move'; source: string; value: string }>();
  const loaded = useRef<{ path: string; refresh: number } | undefined>(undefined);
  const heading = useId();
  const watch = settings?.files?.watch !== false;
  useEffect(() => {
    if (follow && cwd && cwd !== path && !uploading && !fileBusy && !action) {
      setPath(cwd); setDraft(cwd); setSelectedName(undefined); setHistory({ back: [], forward: [] });
    }
  }, [cwd, follow, uploading, fileBusy, action, path]);
  useEffect(() => {
    if (!connected) { loaded.current = undefined; return; }
    if (!visible) return;
    let active = true, busy = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const needsLoad = loaded.current?.path !== path || loaded.current.refresh !== revision;
    setLoading(needsLoad);
    if (needsLoad) setWatchFailed(false);
    const load = async () => {
      if (busy || !active) return;
      busy = true;
      try {
        const items = await window.cloudhelm.listRemote(hostId, path);
        if (active) { loaded.current = { path, refresh: revision }; setResult({ path, items }); setWatchFailed(false); }
      } catch (error: unknown) {
        if (active) { setWatchFailed(true); if (timer) clearInterval(timer); report(String(error)); }
      } finally { busy = false; if (active) setLoading(false); }
    };
    if (needsLoad) void load();
    if (watch) timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 5000);
    return () => { active = false; if (timer) clearInterval(timer); };
  }, [connected, hostId, path, report, revision, watch, visible]);
  const files = connected && result?.path === path ? result.items.filter((file) => file.name !== '.' && file.name !== '..') : [];
  const entries = files.filter((file) => file.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
  const parent = path === '/' ? '/' : append(path, '..');
  const selected = entries.find((file) => file.name === selectedName);
  function switchDirectory(next: string): void {
    setFollow(false); setPath(next); setDraft(next); setQuery(''); setSelectedName(undefined); setAction(undefined); setUnavailable(undefined);
  }
  function navigate(next: string): void {
    if (!next || next === path || uploading || fileBusy) return;
    setHistory(({ back }) => ({ back: [...back, path].slice(-50), forward: [] }));
    switchDirectory(next);
  }
  function go(step: 'back' | 'forward'): void {
    const next = history[step].at(-1);
    if (!next || uploading || fileBusy) return;
    setHistory(step === 'back' ? { back: history.back.slice(0, -1), forward: [...history.forward, path] }
      : { back: [...history.back, path], forward: history.forward.slice(0, -1) });
    switchDirectory(next);
  }
  async function uploadFiles(): Promise<void> {
    if (pendingUpload.current || !connected || result?.path !== path || watchFailed) return;
    pendingUpload.current = true;
    setUploading(true);
    try {
      const next = await window.cloudhelm.uploadRemote({ hostId, directory: path });
      if (next.status === 'finished') { setUpload(next); setRefresh((value) => value + 1); }
    } catch (error) { report(error instanceof Error ? error.message : String(error)); }
    finally { setUploading(false); pendingUpload.current = false; }
  }
  const fileReady = connected && result?.path === path && !watchFailed && !uploading && !fileBusy;
  const refreshFiles = () => setRefresh((value) => value + 1);
  async function runFile(work: () => Promise<void>): Promise<void> {
    if (fileLock.current || !fileReady) return;
    fileLock.current = true; setFileBusy(true); setFileNotice(''); setUnavailable(undefined);
    try { await work(); } catch (error) { report(error instanceof Error ? error.message : String(error)); refreshFiles(); }
    finally { fileLock.current = false; setFileBusy(false); }
  }
  function openFile(path: string): void {
    const existing = useUi.getState().tabs.find((tab) => tab.kind === 'file-editor' && tab.hostId === hostId && tab.file.path === path);
    if (existing) { useUi.getState().selectTab(existing.id); return; }
    void runFile(async () => {
      const outcome = await window.cloudhelm.openManualFile({ hostId, path });
      if (outcome.status === 'canceled') return;
      if (outcome.status === 'unavailable') { setUnavailable(outcome); return; }
      const { file } = outcome;
      if (!useUi.getState().tabs.some((tab) => tab.kind === 'files' && tab.hostId === hostId)) {
        await window.cloudhelm.closeManualFile(file.id);
        return;
      }
      useUi.getState().openFileEditor(hostId, file);
    });
  }
  function download(path: string): void {
    void runFile(async () => {
      if (await window.cloudhelm.downloadManualFile({ hostId, path })) setFileNotice(`已下载 ${path.split('/').at(-1)}`);
    });
  }
  function submitChange(): void {
    if (!action) return;
    const value = action.value.trim();
    if (!value || (action.kind !== 'move' && (/[\\/]/u.test(value) || value === '.' || value === '..'))) { report('请输入有效的新名称'); return; }
    void runFile(async () => {
      const next = action.kind === 'move' ? { kind: action.kind, hostId, path: action.source, destination: value.startsWith('/') ? value : append(path, value) }
        : { kind: action.kind, hostId, path: append(action.source, value) };
      await window.cloudhelm.changeManualFile(next); setAction(undefined); refreshFiles();
    });
  }
  function fileMenu(file: RemoteEntry): ContextMenuEntry[] {
    const full = append(path, file.name);
    const copy = (value: string) => void copyText(value).then((ok) => { if (!ok) report('无法访问剪贴板，请重试。'); });
    const items: ContextMenuEntry[] = [
      { id: 'copy-path', label: '复制完整路径', icon: 'copy', hint: shortcutHint('copy-path'), run: () => copy(full) },
      { id: 'copy-name', label: '复制文件名', icon: 'copy', hint: shortcutHint('copy-name'), run: () => copy(file.name) }];
    if (fileReady) items.push({ id: 'd1', separator: true },
      { id: 'open', label: file.isDirectory ? '进入目录' : '打开文本文件', icon: file.isDirectory ? 'folder' : 'file', hint: shortcutHint('open'),
        run: () => file.isDirectory ? navigate(full) : openFile(full) },
      { id: 'move', label: '移动或重命名', icon: 'edit', hint: shortcutHint('move'),
        run: () => setAction({ kind: 'move', source: full, value: file.name }) });
    if (fileReady && !file.isDirectory) items.push({ id: 'download', label: '下载到本地', icon: 'download', hint: shortcutHint('download'), run: () => download(full) });
    if (fileReady) items.push({ id: 'd2', separator: true },
      { id: 'delete', label: '删除', icon: 'trash', hint: shortcutHint('delete'), danger: true, run: () => void runFile(async () => {
        if (await window.cloudhelm.changeManualFile({ kind: 'delete', hostId, path: full })) refreshFiles();
      }) });
    return items;
  }
  return <section className={styles.page} aria-labelledby={heading}>
    <header className={styles.head}><div><small>{host} · SFTP</small><h2 id={heading}>远程文件</h2></div>
      <div className={styles.fileActions}>
        <Button disabled={!fileReady || loading} onClick={() => setAction({ kind: 'mkdir', source: path, value: '' })}>新建目录</Button>
        <Button disabled={!fileReady || loading} onClick={() => setAction({ kind: 'create', source: path, value: '' })}>新建文件</Button>
        <Button variant="primary" disabled={!fileReady || loading}
          onClick={() => void uploadFiles()}><Icon name="arrow" size={14} />上传本地文件</Button>
      </div></header>
    {action && <form className={styles.path} onSubmit={(event) => { event.preventDefault(); submitChange(); }}>
      <label>{action.kind === 'move' ? '目标路径或新名称' : action.kind === 'mkdir' ? '新目录名称' : '新文件名称'}
        <input autoFocus value={action.value} maxLength={4096} onChange={(event) => setAction({ ...action, value: event.target.value })} /></label>
      <Button type="submit" disabled={!fileReady || !action.value.trim()}>确认</Button><Button disabled={fileBusy} onClick={() => setAction(undefined)}>取消</Button>
    </form>}
    <form className={styles.path} onSubmit={(event) => { event.preventDefault(); navigate(draft.trim()); }}>
      <Button title="后退" aria-label="后退" disabled={!history.back.length || uploading || fileBusy} onClick={() => go('back')}><Icon name="arrow" size={13} /></Button>
      <Button title="前进" aria-label="前进" disabled={!history.forward.length || uploading || fileBusy} onClick={() => go('forward')}><Icon name="arrow" size={13} /></Button>
      <Button title="上一级" aria-label="上一级" disabled={path === '/' || uploading || fileBusy} onClick={() => navigate(parent)}><Icon name="arrow" size={14} /></Button>
      <input aria-label="远程目录" value={draft} disabled={uploading} onChange={(event) => setDraft(event.target.value)} /><Button type="submit" disabled={uploading || !draft.trim()}>前往</Button>
      <Button disabled={!connected || loading || uploading} onClick={() => setRefresh((value) => value + 1)}>刷新</Button>
    </form>
    {draft.trim() !== path && <p className={styles.currentPath}>当前目录：<code>{path}</code>。按「前往」后才切换目录。</p>}
    <div className={styles.controls}>
      <input aria-label="筛选当前目录" placeholder="筛选当前目录" value={query} onChange={(event) => setQuery(event.target.value)} />
      <Button aria-pressed={follow} disabled={!cwd || uploading} title="跟随人工终端的当前目录" onClick={() => setFollow(!follow)}><Icon name="terminal" size={13} />{follow ? '跟随中' : '跟随终端'}</Button>
      <Pill>{watchFailed ? '自动刷新暂停' : watch ? '自动刷新' : '手动刷新'}</Pill>
      <Button disabled={!selected || !fileReady} aria-haspopup="menu" aria-expanded={!!selectedMenu.anchor} {...selectedMenu.trigger}>所选项操作</Button>
      {selected && selectedMenu.anchor && <AnchoredMenu anchor={selectedMenu.anchor} label={`${selected.name} 文件操作`} close={selectedMenu.close}>
        <MenuEntryList entries={fileMenu(selected)} close={selectedMenu.close} />
      </AnchoredMenu>}
    </div>
    {unavailable && <div role="status" className={styles.status}>
      <strong title={unavailable.path}>{unavailable.path.split('/').at(-1)}</strong><p>{unavailableLabel[unavailable.reason]}</p>
      <button type="button" aria-label="关闭文件提示" onClick={() => setUnavailable(undefined)}><Icon name="close" size={13} /></button>
      {['binary', 'non-utf8', 'too-large'].includes(unavailable.reason) && <div className={styles.fileActions}>
        <Button disabled={!fileReady} onClick={() => download(unavailable.path)}>下载原文件</Button>
      </div>}
    </div>}
    {fileBusy && <p role="status" className={styles.status}>正在处理远程文件…</p>}
    {fileNotice && <p role="status" className={styles.status}>{fileNotice}</p>}
    {uploading && <p role="status" className={styles.status}>正在选择、确认或上传文件。已有文件不会覆盖。</p>}
    {upload && <div className={styles.status} role="status"><strong>上传结果 · <code>{upload.directory}</code></strong>
      <button type="button" aria-label="关闭上传结果" onClick={() => setUpload(undefined)}><Icon name="close" size={13} /></button>
      <ul>{upload.files.map((file) => <li key={file.name}>{file.name} · {uploadStatus[file.status]}</li>)}</ul>
      {upload.stopped && <p>其余文件未开始。请核对目录后再试，不会自动重传。</p>}
    </div>}
    <div className={styles.table} onContextMenu={(event) => openContextMenu(event, copyEntries('复制当前目录', path), '目录操作')}>
      <div className={styles.columns}><span>名称</span><span>大小</span></div>
      {!connected ? <p>请先正式连接此 SSH 主机。</p> : loading && result?.path !== path ? <p>正在读取目录…</p> : entries.length ? entries.map((file) => {
        const content = <><span><Icon name={file.isDirectory ? 'folder' : 'file'} size={15} />{file.name}</span><small>{file.isDirectory ? '文件夹' : sizeLabel(file.size)}</small></>;
        const menu = (event: React.MouseEvent) => openContextMenu(event, fileMenu(file), `${file.name} 文件操作`);
        const open = () => file.isDirectory ? navigate(append(path, file.name)) : openFile(append(path, file.name));
        return <button className={styles.row} type="button" key={file.name} disabled={!fileReady} aria-pressed={file.name === selectedName}
          onClick={() => setSelectedName(file.name)} onContextMenu={(event) => { setSelectedName(file.name); menu(event); }} onDoubleClick={open}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.repeat) return;
            const unmodified = !event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey;
            const binding = bindingFromEvent(event) ?? (unmodified ? event.key.toLowerCase() : undefined);
            if (!binding) return;
            const action = fileMenu(file).find((entry) => !('separator' in entry)
              && Object.hasOwn(fileBindings, entry.id) && binding === fileBinding(entry.id as FileAction));
            if (!action || 'separator' in action) return;
            event.preventDefault(); event.stopPropagation(); setSelectedName(file.name); action.run();
          }}>{content}</button>;
      }) : <p>{watchFailed ? '无法读取此目录。' : query ? '当前目录没有匹配项。' : '这个目录是空的。'}</p>}
    </div>
    <footer className={styles.summary}><span>{entries.length} 项</span>{selected && <span title={selected.name}>已选：{selected.name}</span>}
      <span>{connected ? 'SFTP 已连接' : '未连接'}</span></footer>
  </section>;
}
