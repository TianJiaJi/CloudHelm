import { SEND_KEYS_MAX, SEND_TEXT_MAX_BYTES } from './shell-tool.js';

/** Named-key grammar (spec v1.3 §3.4): the model names keys; only this table
 * turns names into bytes. Names are pure data; unknown names never fall back
 * to literal text. */

export const TERMINAL_KEY_TABLE: ReadonlyMap<string, string> = new Map<string, string>([
  ['UP', '\u001b[A'], ['DOWN', '\u001b[B'], ['RIGHT', '\u001b[C'], ['LEFT', '\u001b[D'],
  ['ENTER', '\r'], ['SPACE', ' '], ['TAB', '\t'], ['SHIFT+TAB', '\u001b[Z'], ['ESC', '\u001b'],
  ['BACKSPACE', '\u007f'], ['DELETE', '\u001b[3~'], ['PAGE_UP', '\u001b[5~'], ['PAGE_DOWN', '\u001b[6~'],
  ['HOME', '\u001b[H'], ['END', '\u001b[F'],
  ['F1', '\u001bOP'], ['F2', '\u001bOQ'], ['F3', '\u001bOR'], ['F4', '\u001bOS'], ['F5', '\u001b[15~'], ['F6', '\u001b[17~'],
  ['F7', '\u001b[18~'], ['F8', '\u001b[19~'], ['F9', '\u001b[20~'], ['F10', '\u001b[21~'], ['F11', '\u001b[23~'], ['F12', '\u001b[24~']
]);

const CTRL_KEY = /^CTRL\+([A-Z])$/u;
const ALT_KEY = /^ALT\+(.+)$/u;

/** Validates one key token and returns its byte sequence, or undefined. */
export function parseKeySequence(key: string): string | undefined {
  if (key.length === 0 || key.length > 32) return undefined;
  const named = TERMINAL_KEY_TABLE.get(key);
  if (named !== undefined) return named;
  const ctrl = CTRL_KEY.exec(key);
  if (ctrl) {
    const letter = ctrl[1];
    if (letter === undefined) return undefined;
    return String.fromCharCode(letter.charCodeAt(0) - 64);
  }
  const alt = ALT_KEY.exec(key);
  if (alt) {
    const inner = alt[1];
    if (inner === undefined || inner.length === 0) return undefined;
    if (inner.length === 1 && inner.charCodeAt(0) >= 0x20 && inner.charCodeAt(0) <= 0x7e) return '\u001b' + inner;
    const base = TERMINAL_KEY_TABLE.get(inner);
    if (base !== undefined) return '\u001b' + base;
  }
  return undefined;
}

export interface SendInputPlan {
  writes: string[];
  bytes: number;
  keyCount: number;
}

/** Send semantics: plain text carries no line break (hard rule); enter:true
 * appends \r after the text; keys follow text. Text and keys may combine. */
export function planSendInput(input: { text?: string; enter?: boolean; keys?: string[] }): SendInputPlan | undefined {
  const text = input.text ?? '';
  if (Buffer.byteLength(text, 'utf8') > SEND_TEXT_MAX_BYTES) return undefined;
  const keys = input.keys ?? [];
  if (keys.length > SEND_KEYS_MAX) return undefined;
  const writes: string[] = [];
  let bytes = 0;
  if (text.length > 0) {
    const first = text + (input.enter === true ? '\r' : '');
    writes.push(first);
    bytes += Buffer.byteLength(first, 'utf8');
  } else if (input.enter === true) {
    writes.push('\r');
    bytes += 1;
  }
  let keyCount = 0;
  for (const key of keys) {
    const sequence = parseKeySequence(key);
    if (sequence === undefined) return undefined;
    writes.push(sequence);
    bytes += Buffer.byteLength(sequence, 'utf8');
    keyCount++;
  }
  return { writes, bytes, keyCount };
}
