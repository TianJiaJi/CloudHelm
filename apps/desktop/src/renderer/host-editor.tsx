import { useEffect, useMemo, useState } from 'react';
import { validateHostConnectionSettings, type HostCredentialPresence, type HostCredentialsPatch, type HostDraft, type HostView } from '@cloudhelm/contracts';
import { capture, Icon } from './ui-helpers.js';
import { Button } from './ui/index.js';
import { HostConnectionTestStatus, useHostConnectionTest } from './host-connection-test.js';
import { AlgorithmFields, AuthenticationFields, ConnectionFields, GeneralFields, ProxyFields, SessionFields, TerminalFields, X11Fields, type HostEditorFields } from './host-editor-fields.js';
import ui from './ui.module.css';
import styles from './host-editor.module.css';

const sections = [
  { id: 'general', label: '常规', component: BasicFields },
  { id: 'connection', label: '连接', component: ConnectionFields }, { id: 'proxy', label: '代理', component: ProxyFields },
  { id: 'terminal', label: '终端与文件', component: TerminalFields }, { id: 'x11', label: 'X11 转发', component: X11Fields },
  { id: 'algorithms', label: '算法', component: AlgorithmFields }, { id: 'session', label: '启动设置', component: SessionFields }
] as const;
type Section = typeof sections[number]['id'];

function BasicFields(props: HostEditorFields): React.JSX.Element {
  return <><GeneralFields {...props} /><AuthenticationFields {...props} /></>;
}

export function HostDialog({ hosts, editing, close, report }: {
  hosts: HostView[]; editing?: HostView; close(): void; report(value: string): void;
}): React.JSX.Element {
  const [draft, setDraft] = useState<HostDraft>(() => editing ? {
    label: editing.label, address: editing.address, port: editing.port, username: editing.username, auth: editing.auth,
    privateKeyPath: editing.privateKeyPath, jumpHostId: editing.jumpHostId, group: editing.group, notes: editing.notes,
    connection: editing.connection ? structuredClone(editing.connection) : undefined
  } : { label: '', address: '', port: 22, username: '', auth: 'password' });
  const [credentials, setCredentials] = useState<HostCredentialsPatch>({});
  const [presence, setPresence] = useState<HostCredentialPresence | undefined>(undefined);
  const patch = useMemo(() => Object.fromEntries(Object.entries(credentials).filter(([, value]) => value !== undefined)) as HostCredentialsPatch, [credentials]);
  const [section, setSection] = useState<Section>('general');
  const [saving, setSaving] = useState(false), [selectingKey, setSelectingKey] = useState(false);
  const connectionTest = useHostConnectionTest(draft, editing?.id, report, patch.proxyPassword);
  const busy = saving || selectingKey || connectionTest.testing;
  const update = (change: Partial<HostDraft>) => setDraft((current) => ({ ...current, ...change }));
  const editingId = editing?.id;
  useEffect(() => {
    if (editingId === undefined) { setPresence(undefined); return; }
    let cancelled = false;
    // Saved secrets never enter the renderer: only their existence does.
    void capture(async () => { const value = await window.cloudhelm.hostCredentialPresence(editingId); if (!cancelled) setPresence(value); }, report);
    return () => { cancelled = true; };
  }, [editingId, report]);
  async function selectKey(): Promise<void> {
    if (busy) return;
    setSelectingKey(true);
    try { await capture(async () => { const path = await window.cloudhelm.selectPrivateKey(); if (path !== null) update({ privateKeyPath: path }); }, report); }
    finally { setSelectingKey(false); }
  }
  function focusInvalid(form: HTMLFormElement, selector: string): boolean {
    const invalid = form.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selector);
    if (!invalid) return false;
    const id = invalid.closest<HTMLElement>('[data-host-section]')?.dataset.hostSection as Section | undefined;
    if (id) setSection(id);
    for (let detail = invalid.closest('details'); detail; detail = detail.parentElement?.closest('details') ?? null) detail.open = true;
    requestAnimationFrame(() => { invalid.focus(); invalid.reportValidity(); });
    return true;
  }
  function validate(form: HTMLFormElement): boolean {
    if (focusInvalid(form, 'input:invalid, select:invalid, textarea:invalid')) return false;
    try { validateHostConnectionSettings(draft); }
    catch (error) { if (draft.auth === 'agent' || draft.auth === 'private-key' && !draft.privateKeyPath) setSection('general'); report(error instanceof Error ? error.message : '主机配置无效'); return false; }
    return true;
  }
  async function save(form: HTMLFormElement): Promise<void> {
    if (busy || !validate(form)) return;
    setSaving(true);
    try { await capture(async () => {
      const changes = Object.keys(patch).length ? patch : undefined;
      const address = draft.address.trim();
      const formDraft = { ...draft, address, label: draft.label.trim() || address.slice(0, 80), username: draft.username.trim() };
      if (editing) await window.cloudhelm.editHost(editing.id, formDraft, undefined, changes);
      else await window.cloudhelm.addHost(formDraft, changes);
      setCredentials({}); close();
    }, report); } finally { setSaving(false); }
  }
  const props: HostEditorFields = { draft, update, credentials, credential: (key, value) => setCredentials((current) => ({ ...current, [key]: value })),
    editing, hosts, presence, selectingKey, selectKey: () => void selectKey() };
  return <div className={ui.scrim}><form noValidate className={`${ui.dialog} ${styles.editor}`} role="dialog" aria-modal="true" aria-labelledby="host-title"
    onSubmit={(event) => { event.preventDefault(); void save(event.currentTarget); }}>
    <header className={styles.header}><div><h2 id="host-title">{editing ? '编辑 SSH 主机' : '添加 SSH 主机'}</h2><small>填写连接信息，保存后可随时打开终端。</small></div>
      <button type="button" aria-label="关闭" disabled={saving} onClick={close}><Icon name="close" /></button></header>
    {editing && <p className={styles.existing}>连接参数只对新连接生效；保存后关闭旧终端并重新连接。正在运行的对话仍使用原连接。</p>}
    <div className={styles.body}>
      <nav className={styles.navigation} role="tablist" aria-label="主机配置分类" aria-orientation="vertical">
        {sections.map((item, index) => <button key={item.id} type="button" role="tab" id={`host-tab-${item.id}`} aria-controls={`host-section-${item.id}`}
          aria-selected={section === item.id} tabIndex={section === item.id ? 0 : -1} onClick={() => setSection(item.id)}
          onKeyDown={(event) => {
            const next = event.key === 'ArrowDown' ? (index + 1) % sections.length : event.key === 'ArrowUp' ? (index + sections.length - 1) % sections.length
              : event.key === 'Home' ? 0 : event.key === 'End' ? sections.length - 1 : undefined;
            if (next !== undefined) { event.preventDefault(); setSection(sections[next]!.id); document.getElementById(`host-tab-${sections[next]!.id}`)?.focus(); }
          }}>{item.label}</button>)}
      </nav>
      <div className={styles.content}><fieldset className={styles.fields} disabled={busy}>
        {sections.map(({ id, component: Fields }) => <section key={id} role="tabpanel" id={`host-section-${id}`} aria-labelledby={`host-tab-${id}`}
          className={styles.section} hidden={section !== id} data-host-section={id}><Fields {...props} /></section>)}
      </fieldset></div>
    </div>
    <div className={styles.testStatus}><HostConnectionTestStatus testing={connectionTest.testing} result={connectionTest.result} /></div>
    <footer className={styles.footer}>
      <Button disabled={busy} onClick={(event) => {
        const form = event.currentTarget.form;
        if (form && !focusInvalid(form, '[data-probe-field]:invalid')) void connectionTest.test();
      }}>{connectionTest.testing ? '正在测试…' : '测试连接'}</Button>
      <small>只探测 SSH 服务是否可达，不登录目标。正式连接时再核对指纹。</small>
      <Button disabled={saving} onClick={close}>取消</Button>
      <Button variant="primary" type="submit" disabled={busy}>{saving ? '保存中…' : '保存'}</Button>
    </footer>
  </form></div>;
}
