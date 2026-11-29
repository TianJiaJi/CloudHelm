import { useEffect, useRef, useState } from 'react';
import type { SearchAddon } from '@xterm/addon-search';
import { Icon } from './ui/icon.js';
import styles from './terminal-find.module.css';

export function TerminalFind({ finder, close }: { finder: SearchAddon; close(): void }): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState(true);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
  }, [finder]);
  const next = (text: string, previous = false, incremental = false): void => {
    if (!text) { finder.clearDecorations(); setFound(true); return; }
    setFound(previous ? finder.findPrevious(text) : finder.findNext(text, { incremental }));
  };
  return <form className={styles.bar} role="search" aria-label="在终端输出中查找" data-shortcut-scope="input"
    onSubmit={(event) => { event.preventDefault(); next(query); }}
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      else if (event.key === 'Enter' && event.shiftKey && event.target === field.current) { event.preventDefault(); next(query, true); }
    }}>
    <Icon name="search" size={14} />
    <input ref={field} value={query} aria-label="查找终端输出" placeholder="查找终端输出" maxLength={512} spellCheck={false}
      onChange={(event) => { setQuery(event.target.value); next(event.target.value, false, true); }} />
    {!found && <small role="status">无匹配</small>}
    <button type="button" aria-label="上一个匹配" title="上一个匹配 · Shift+Enter" disabled={!query} onClick={() => next(query, true)}><Icon name="arrow" size={13} /></button>
    <button type="submit" className={styles.next} aria-label="下一个匹配" title="下一个匹配 · Enter" disabled={!query}><Icon name="arrow" size={13} /></button>
    <button type="button" aria-label="关闭终端查找" title="关闭 · Esc" onClick={close}><Icon name="close" size={13} /></button>
  </form>;
}
