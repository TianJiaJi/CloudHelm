import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view';
import { useUi, type WorkspaceTab } from './store.js';
import { remoteEditorLanguage } from './remote-editor-language.js';
import { Button, Icon } from './ui/index.js';
import styles from './remote-file-editor.module.css';

type EditorTab = Extract<WorkspaceTab, { kind: 'file-editor' }>;
type Ending = 'LF' | 'CRLF' | 'mixed';
const normalize = (text: string): string => text.replace(/\r\n?/gu, '\n');
function endingOf(text: string): Ending {
  const normalized = text.replace(/\r\n/gu, '');
  return normalized.includes('\r') || (normalized.includes('\n') && text.includes('\r\n')) ? 'mixed' : text.includes('\r\n') ? 'CRLF' : 'LF';
}
const availability = (writable: boolean) => [EditorState.readOnly.of(!writable), EditorView.editable.of(writable)];

export function RemoteFileEditor({ tab, active, connected, close }: {
  tab: EditorTab; active: boolean; connected: boolean; close(): void;
}): React.JSX.Element {
  const { file, id, hostId } = tab;
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [notice, setNotice] = useState('');
  const [ending, setEnding] = useState<Ending>(() => endingOf(file.text));
  const [position, setPosition] = useState({ line: 1, column: 1, lines: normalize(file.text).split('\n').length });
  const [font, setFont] = useState(13);
  const mount = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const permission = useMemo(() => new Compartment(), []);
  const language = useMemo(() => remoteEditorLanguage(file.path), [file.path]);
  const baseline = useRef({ text: normalize(file.text), ending: endingOf(file.text) });
  const endingRef = useRef(ending);
  const lock = useRef(false);
  const writable = file.writable && connected && !invalid && !busy;
  const actions = useRef({ save: () => {}, writable });
  actions.current = { save: () => { void save(); }, writable };

  function updateDirty(state: EditorState, nextEnding: Ending): void {
    const dirty = state.doc.toString() !== baseline.current.text || nextEnding !== baseline.current.ending;
    if (useUi.getState().tabs.some((tab) => tab.id === id && tab.kind === 'file-editor' && tab.dirty !== dirty))
      useUi.getState().setFileEditorStatus(id, { dirty });
  }
  const update = useRef(updateDirty); update.current = updateDirty;
  useLayoutEffect(() => {
    if (!mount.current) return;
    const view = new EditorView({ parent: mount.current, state: EditorState.create({ doc: normalize(file.text), extensions: [
      lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), drawSelection(), history(), search({ top: true }),
      highlightSelectionMatches(), language.extensions, permission.of(availability(actions.current.writable)),
      EditorView.contentAttributes.of({ 'aria-label': '远程文件内容', spellcheck: 'false' }),
      Prec.highest(keymap.of([{ key: 'Mod-s', run: () => { actions.current.save(); return true; } }])),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      EditorView.updateListener.of(({ state, docChanged, selectionSet }) => {
        if (docChanged) update.current(state, endingRef.current);
        if (docChanged || selectionSet) {
          const cursor = state.selection.main.head, line = state.doc.lineAt(cursor);
          setPosition({ line: line.number, column: cursor - line.from + 1, lines: state.doc.lines });
        }
      })
    ] }) });
    editor.current = view;
    return () => { editor.current = null; view.destroy(); };
  }, [file.text, language, permission]);
  useLayoutEffect(() => {
    editor.current?.dispatch({ effects: permission.reconfigure(availability(writable)) });
  }, [permission, writable]);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => { editor.current?.requestMeasure(); editor.current?.focus(); });
    return () => cancelAnimationFrame(frame);
  }, [active]);

  function chooseEnding(next: Ending): void {
    endingRef.current = next; setEnding(next);
    if (editor.current) updateDirty(editor.current.state, next);
  }
  async function save(): Promise<void> {
    const view = editor.current;
    if (!writable || !view || !tab.dirty || lock.current) return;
    const nextEnding = endingRef.current;
    if (nextEnding === 'mixed') { setNotice('原文件含混合换行符，请明确选择 LF 或 CRLF 后再保存。'); return; }
    const text = view.state.doc.toString();
    lock.current = true; setBusy(true); setNotice(''); useUi.getState().setFileEditorStatus(id, { saving: true });
    try {
      await window.cloudhelm.saveManualFile({ id: file.id, text: nextEnding === 'CRLF' ? text.replace(/\n/gu, '\r\n') : text });
      baseline.current = { text, ending: nextEnding };
      if (editor.current) updateDirty(editor.current.state, endingRef.current);
      setNotice('已保存并回读验证'); useUi.getState().refreshFiles(hostId);
    } catch (error) {
      setInvalid(true); setNotice(error instanceof Error ? error.message : '保存失败，请重新打开核对');
    } finally { lock.current = false; setBusy(false); useUi.getState().setFileEditorStatus(id, { saving: false }); }
  }
  return <section className={styles.editor} aria-label="远程文件编辑器">
    <header className={styles.header}>
      <button type="button" title="返回文件列表" onClick={() => useUi.getState().openFiles(hostId)}><Icon name="folder" size={14} />文件</button>
      <Icon name="chevron" size={11} />
      <code title={file.path}>{file.path}</code>
      {(!file.writable || !connected || invalid) && <span className={styles.readonly}>只读</span>}
      <Button onClick={close}>关闭编辑器</Button>
    </header>
    <div className={styles.tools} role="group" aria-label="编辑工具">
      <Button variant="primary" title="保存 · Ctrl/Cmd+S" onClick={() => void save()} disabled={!writable || !tab.dirty}>{busy ? '正在保存…' : '保存'}</Button>
      <Button disabled={!writable} onClick={() => { if (editor.current) { undo(editor.current); editor.current.focus(); } }}>撤销</Button>
      <Button disabled={!writable} onClick={() => { if (editor.current) { redo(editor.current); editor.current.focus(); } }}>重做</Button>
      <Button title="查找 · Ctrl/Cmd+F" onClick={() => { if (editor.current) openSearchPanel(editor.current); }}><Icon name="search" size={13} />查找</Button>
      <span className={styles.spacer} />
      <Button aria-label="减小编辑器字号" disabled={font <= 10} onClick={() => setFont((size) => size - 1)}>−</Button>
      <Button aria-label="增大编辑器字号" disabled={font >= 24} onClick={() => setFont((size) => size + 1)}>+</Button>
    </div>
    {(!file.writable || !connected || invalid) && <p className={styles.notice} role="status">{file.reason ?? (!connected ? 'SSH 已断开，草稿仍在此标签。' : '编辑会话已失效，请重新打开后核对远程文件。')}</p>}
    {notice && <p className={styles.notice} role={invalid ? 'alert' : 'status'}>{notice}</p>}
    <div className={styles.document} ref={mount} style={{ '--remote-editor-font': `${font}px` } as React.CSSProperties} />
    <footer className={styles.status}>
      <span>行 {position.line}，列 {position.column} · {position.lines} 行</span>
      <span className={styles.spacer} />
      {tab.dirty && <span>● 未保存</span>}
      <label><select aria-label="换行符" value={ending} disabled={!writable} onChange={(event) => chooseEnding(event.target.value === 'CRLF' ? 'CRLF' : 'LF')}>
        <option value="LF">LF</option><option value="CRLF">CRLF</option>{ending === 'mixed' && <option value="mixed">混合</option>}
      </select></label>
      <span>UTF-8</span><span>{language.label}</span>
    </footer>
  </section>;
}
