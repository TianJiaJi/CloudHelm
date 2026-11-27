import { createContext, memo, useContext, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CodeBlock } from './code-block.js';
import styles from './markdown-message.module.css';

const InsideLink = createContext(false);
const StreamingSource = createContext<string | null>(null);

/** Model-provided links require an explicit HTTP(S) destination; no relative or executable URLs. */
export function safeMarkdownUrl(value: string): string {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }): React.JSX.Element {
  if (!href) return <span className={styles.disabledLink}>{children}</span>;
  return <InsideLink.Provider value={true}><a href={href} target="_blank" rel="noopener noreferrer">{children}</a></InsideLink.Provider>;
}

function DeferredImage({ src, alt }: { src?: string; alt?: string }): React.JSX.Element {
  const insideLink = useContext(InsideLink);
  const label = `查看图片：${alt || '图片'}`;
  // Linked images retain the surrounding link's explicit destination without nesting anchors.
  if (insideLink || !src) return <span className={styles.imageLink}>{label}{!src ? '（地址不可用）' : ''}</span>;
  return <a className={styles.imageLink} href={src} target="_blank" rel="noopener noreferrer">{label}</a>;
}

function MarkdownPre({ children, node }: {
  children?: ReactNode; node?: { position?: { start: { offset?: number }; end: { offset?: number } } };
}): React.JSX.Element {
  const source = useContext(StreamingSource);
  const start = node?.position?.start.offset, end = node?.position?.end.offset;
  let pending = false;
  if (source !== null && start !== undefined && end !== undefined && !source.slice(end).trim()) {
    const [opening, ...lines] = source.slice(start, end).split(/\r?\n/u);
    const fence = /^ {0,3}(`{3,}|~{3,})/u.exec(opening ?? '')?.[1];
    if (fence) {
      const closing = new RegExp(`^[\\t >]*${fence[0]}{${fence.length},}[\\t ]*$`, 'u');
      pending = !lines.some((line) => closing.test(line));
    }
  }
  return <CodeBlock pending={pending}>{children}</CodeBlock>;
}

const components: Components = {
  a: MarkdownLink,
  img: DeferredImage,
  pre: MarkdownPre,
  code: ({ children, className }) => <code className={`${styles.inlineCode} ${className ?? ''}`}>{children}</code>,
  table: ({ children }) => <div className={styles.tableScroll} tabIndex={0} role="region" aria-label="Markdown 表格"><table>{children}</table></div>
};
const plugins = [remarkGfm];

export const MarkdownMessage = memo(function MarkdownMessage({ text, streaming = false }: {
  text: string; streaming?: boolean;
}): React.JSX.Element {
  return <div className={styles.markdown} data-streaming={streaming || undefined}>
    <StreamingSource.Provider value={streaming ? text : null}>
      <ReactMarkdown remarkPlugins={plugins} skipHtml urlTransform={safeMarkdownUrl} components={components}>{text}</ReactMarkdown>
    </StreamingSource.Provider>
  </div>;
});
