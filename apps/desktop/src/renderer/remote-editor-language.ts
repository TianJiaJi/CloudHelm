import { StreamLanguage, defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { json } from '@codemirror/lang-json';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { javascript, typescript } from '@codemirror/legacy-modes/mode/javascript';
import { python } from '@codemirror/legacy-modes/mode/python';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import type { Extension } from '@codemirror/state';

export function remoteEditorLanguage(path: string): { label: string; extensions: Extension } {
  const name = path.split('/').at(-1)?.toLowerCase() ?? '';
  let language: Extension | undefined;
  let label = '纯文本';
  if (/\.(?:json|jsonc)$/u.test(name)) { label = 'JSON'; language = json(); }
  else if (/\.(?:sh|bash|zsh)$/u.test(name) || /^(?:\.bash_(?:history|profile)|\.bashrc|\.profile|\.zshrc)$/u.test(name)) {
    label = 'Shell'; language = StreamLanguage.define(shell);
  } else if (/\.(?:js|jsx|mjs|cjs)$/u.test(name)) { label = 'JavaScript'; language = StreamLanguage.define(javascript); }
  else if (/\.(?:ts|tsx|mts|cts)$/u.test(name)) { label = 'TypeScript'; language = StreamLanguage.define(typescript); }
  else if (/\.py$/u.test(name)) { label = 'Python'; language = StreamLanguage.define(python); }
  else if (/\.ya?ml$/u.test(name)) { label = 'YAML'; language = StreamLanguage.define(yaml); }
  return { label, extensions: language ? [language, syntaxHighlighting(defaultHighlightStyle, { fallback: true })] : [] };
}
