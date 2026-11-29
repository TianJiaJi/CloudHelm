import { useEffect, useId, useRef, useState } from 'react';
import type { ManualSftpUploadResult } from '@cloudhelm/contracts';
import { useUi } from './store.js';
import { openContextMenu, type ContextMenuEntry } from './context-menu.js';
import { copyEntries, copyText } from './clipboard.js';
import { Button, Icon, Pill } from './ui/index.js';
import styles from './files-page.module.css';

type RemoteEntry = Awaited<ReturnType<typeof window.cloudhelm.listRemote>>[number];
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
  const loaded = useRef<{ path: string; refresh: number } | undefined>(undefined);
  const heading = useId();
  const watch = settings?.files?.watch !== false;
  useEffect(() => { if (follow && cwd && !uploading) { setPath(cwd); setDraft(cwd); } }, [cwd, follow, uploading]);
  useEffect(() => {
    if (!connected) { loaded.current = undefined; return; }
    if (!visible) return;
    let active = true, busy = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const needsLoad = loaded.current?.path !== path || loaded.current.refresh !== refresh;
    setLoading(needsLoad);
    if (needsLoad) setWatchFailed(false);
    const load = async () => {
      if (busy || !active) return;
      busy = true;
      try {
        const items = await window.cloudhelm.listRemote(hostId, path);
        if (active) { loaded.current = { path, refresh }; setResult({ path, items }); setWatchFailed(false); }
      } catch (error: unknown) {
        if (active) { setWatchFailed(true); if (timer) clearInterval(timer); report(String(error)); }
      } finally { busy = false; if (active) setLoading(false); }
    };
    if (needsLoad) void load();
    if (watch) timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 5000);
    return () => { active = false; if (timer) clearInterval(timer); };
  }, [connected, hostId, path, report, refresh, watch, visible]);
  const files = connected && result?.path === path ? result.items.filter((file) => file.name !== '.' && file.name !== '..') : [];
  const entries = files.filter((file) => file.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
  const parent = path === '/' ? '/' : append(path, '..');
  function navigate(next: string): void {
    if (!next || uploading) return;
    setFollow(false); setPath(next); setDraft(next); setQuery('');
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
  function fileMenu(file: RemoteEntry): ContextMenuEntry[] {
    const full = append(path, file.name);
    const items: ContextMenuEntry[] = [...copyEntries('复制完整路径', full),
      { id: 'copy-name', label: '复制文件名', icon: 'copy', run: () => void copyText(file.name) }];
    if (file.isDirectory && !uploading) items.push({ id: 'd1', separator: true },
      { id: 'open', label: '进入目录', icon: 'folder', run: () => navigate(full) });
    return items;
  }
  return <section className={styles.page} aria-labelledby={heading}>
    <header className={styles.head}><div><small>{host} · SFTP</small><h2 id={heading}>远程文件</h2></div>
      <Button variant="primary" disabled={!connected || uploading || loading || watchFailed || result?.path !== path}
        onClick={() => void uploadFiles()}><Icon name="arrow" size={14} />上传本地文件</Button></header>
    <form className={styles.path} onSubmit={(event) => { event.preventDefault(); navigate(draft.trim()); }}>
      <Button title="上一级" aria-label="上一级" disabled={path === '/' || uploading} onClick={() => navigate(parent)}><Icon name="arrow" size={14} /></Button>
      <input aria-label="远程目录" value={draft} disabled={uploading} onChange={(event) => setDraft(event.target.value)} /><Button type="submit" disabled={uploading || !draft.trim()}>前往</Button>
      <Button disabled={!connected || loading || uploading} onClick={() => setRefresh((value) => value + 1)}>刷新</Button>
    </form>
    {draft.trim() !== path && <p className={styles.currentPath}>当前目录：<code>{path}</code>。按「前往」后才切换目录。</p>}
    <div className={styles.controls}>
      <input aria-label="筛选当前目录" placeholder="筛选当前目录" value={query} onChange={(event) => setQuery(event.target.value)} />
      <Button aria-pressed={follow} disabled={!cwd || uploading} title="跟随人工终端的当前目录" onClick={() => setFollow(!follow)}><Icon name="terminal" size={13} />{follow ? '跟随中' : '跟随终端'}</Button>
      <Pill>{watchFailed ? '自动刷新暂停' : watch ? '自动刷新' : '手动刷新'}</Pill>
    </div>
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
        return file.isDirectory ? <button className={styles.row} type="button" key={file.name} disabled={uploading} onContextMenu={menu} onClick={() => navigate(append(path, file.name))}>{content}</button>
          : <div className={styles.row} key={file.name} onContextMenu={menu}>{content}</div>;
      }) : <p>{watchFailed ? '无法读取此目录。' : query ? '当前目录没有匹配项。' : '这个目录是空的。'}</p>}
    </div>
  </section>;
}
