import type { ParseConfidence } from '@cloudhelm/core';

/** Virtual terminal screen (spec v1.3 §3.3): out-bound only. It parses PTY
 * output into a rendered grid so the model can read a TUI frame; it never
 * translates input keystrokes (the named-key table owns that direction).
 * Unknown escape sequences never crash the grid — they lower confidence. */

interface Cell { ch: string; inverse: boolean }

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const INVERSE_MARK_OPEN = '\u27e6'; // ⟦
const INVERSE_MARK_CLOSE = '\u27e7'; // ⟧

type ParserState = 'ground' | 'esc' | 'csi' | 'osc' | 'charset' | 'string';

export class TerminalScreen {
  private cols: number;
  private rows: number;
  private cells: Cell[][];
  private col = 0;
  private row = 0;
  private savedCol = 0;
  private savedRow = 0;
  private inverse = false;
  private wrapPending = false;
  private wrapMode = true;
  private state: ParserState = 'ground';
  private csiParams = '';
  private csiPrivate = false;
  private oscBuffer = '';
  private stringEsc = false;
  private scrollTop = 0;
  private scrollBottom: number;
  private altActive = false;
  private primary?: { cells: Cell[][]; col: number; row: number };
  private sequences = 0;
  private unknown = 0;
  private totalChars = 0;

  constructor(cols = DEFAULT_COLS, rows = DEFAULT_ROWS) {
    this.cols = Math.max(20, Math.min(500, Math.trunc(cols)));
    this.rows = Math.max(4, Math.min(200, Math.trunc(rows)));
    this.cells = this.blankGrid();
    this.scrollBottom = this.rows - 1;
  }

  /** True once the stream contained control sequences worth screen parsing. */
  static needsScreen(output: string): boolean {
    return output.includes('\u001b') || output.includes('\u0007');
  }

  push(text: string): void {
    for (const ch of text) this.consume(ch);
  }

  /** Rendered frame with inverse runs marked; trailing blanks trimmed. */
  render(): { lines: string[]; confidence: ParseConfidence } {
    const lines: string[] = [];
    for (let row = 0; row < this.rows; row++) {
      let line = '';
      let marked = false;
      for (let col = 0; col < this.cols; col++) {
        const cell = this.cellAt(row, col);
        if (cell.inverse && !marked) { line += INVERSE_MARK_OPEN; marked = true; }
        else if (!cell.inverse && marked) { line += INVERSE_MARK_CLOSE; marked = false; }
        line += cell.ch;
      }
      if (marked) line += INVERSE_MARK_CLOSE;
      lines.push(line.replace(/[ \t]+$/u, ''));
    }
    while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return { lines, confidence: this.confidence() };
  }

  confidence(): ParseConfidence {
    if (this.unknown === 0) return 'full';
    // A few stray sequences leave the frame readable; a flood does not.
    if (this.unknown <= 16 && this.unknown <= this.sequences / 2) return 'partial';
    return 'failed';
  }

  get seenControl(): boolean { return this.sequences > 0; }
  get charCount(): number { return this.totalChars; }

  private blankGrid(): Cell[][] {
    return Array.from({ length: this.rows }, () => this.blankRow()[0] ?? []);
  }

  /** Bounds-guarded read: an out-of-range cell reads as a blank. */
  private cellAt(row: number, col: number): Cell {
    const cells = this.cells[row];
    const cell = cells?.[col];
    if (cell !== undefined) return cell;
    return { ch: ' ', inverse: false };
  }

  /** Bounds-guarded write: an out-of-range write is dropped. */
  private setCell(row: number, col: number, cell: Cell): void {
    const cells = this.cells[row];
    if (cells !== undefined && col >= 0 && col < this.cols) cells[col] = cell;
  }

  private consume(ch: string): void {
    switch (this.state) {
      case 'ground': this.ground(ch); break;
      case 'esc': this.escape(ch); break;
      case 'csi': this.csi(ch); break;
      case 'osc': this.osc(ch); break;
      case 'charset': this.state = 'ground'; break;
      case 'string': this.stringMode(ch); break;
    }
  }

  private ground(ch: string): void {
    const code = ch.charCodeAt(0);
    if (code === 0x1b) { this.state = 'esc'; return; }
    if (code === 0x0d) { this.col = 0; this.wrapPending = false; return; }
    if (code === 0x0a || code === 0x0b || code === 0x0c) { this.lineFeed(); return; }
    if (code === 0x08) { this.col = Math.max(0, this.col - 1); this.wrapPending = false; return; }
    if (code === 0x09) {
      this.wrapPending = false;
      this.col = Math.min(this.cols - 1, (Math.floor(this.col / 8) + 1) * 8);
      return;
    }
    if (code < 0x20 || code === 0x7f) return; // BEL, other C0, DEL: ignore
    this.putChar(ch);
  }

  private putChar(ch: string): void {
    if (this.wrapPending) {
      this.wrapPending = false;
      if (this.wrapMode) { this.lineFeed(); this.col = 0; }
      else this.col = Math.max(0, this.cols - 1);
    }
    if (this.row >= this.rows) this.row = this.rows - 1;
    this.setCell(this.row, this.col, { ch, inverse: this.inverse });
    this.totalChars++;
    if (this.col >= this.cols - 1) this.wrapPending = true;
    else this.col++;
  }

  private lineFeed(): void {
    if (this.row === this.scrollBottom) this.scrollUp();
    else if (this.row < this.rows - 1) this.row++;
    this.wrapPending = false;
  }

  private reverseFeed(): void {
    if (this.row === this.scrollTop) this.scrollDown();
    else if (this.row > 0) this.row--;
    this.wrapPending = false;
  }

  private scrollUp(): void {
    const region = this.cells.splice(this.scrollTop, 1);
    this.cells.splice(this.scrollBottom, 0, ...this.blankRow());
    void region;
  }

  private scrollDown(): void {
    this.cells.splice(this.scrollBottom, 1);
    this.cells.splice(this.scrollTop, 0, ...this.blankRow());
  }

  private blankRow(): Cell[][] {
    return [Array.from({ length: this.cols }, (): Cell => ({ ch: ' ', inverse: false }))];
  }

  private escape(ch: string): void {
    this.sequences++;
    switch (ch) {
      case '[': this.state = 'csi'; this.csiParams = ''; this.csiPrivate = false; break;
      case ']': this.state = 'osc'; this.oscBuffer = ''; break;
      case 'P': case 'X': case '^': case '_': this.state = 'string'; this.stringEsc = false; break;
      case '(': case ')': case '*': case '+': this.state = 'charset'; break;
      case '7': this.savedCol = this.col; this.savedRow = this.row; this.state = 'ground'; break;
      case '8': this.col = this.savedCol; this.row = this.savedRow; this.wrapPending = false; this.state = 'ground'; break;
      case 'D': this.lineFeed(); this.state = 'ground'; break;
      case 'E': this.col = 0; this.lineFeed(); this.state = 'ground'; break;
      case 'M': this.reverseFeed(); this.state = 'ground'; break;
      case 'c': this.reset(); this.state = 'ground'; break;
      case '\\': this.state = 'ground'; break;
      case '=': case '>': case '#': this.state = ch === '#' ? 'charset' : 'ground'; break;
      default: this.unknown++; this.state = 'ground';
    }
  }

  private csi(ch: string): void {
    const code = ch.charCodeAt(0);
    if (code >= 0x30 && code <= 0x3f) {
      if (code === 0x3f && this.csiParams.length === 0) this.csiPrivate = true;
      else this.csiParams += ch;
      return;
    }
    if (code >= 0x20 && code <= 0x2f) { this.csiParams += ch; return; }
    this.sequences++;
    this.state = 'ground';
    if (code < 0x40 || code > 0x7e) { this.unknown++; return; }
    this.dispatchCsi(ch);
  }

  private params(max = 1, fallback = 1): number[] {
    const parts = this.csiParams.split(';');
    return parts.slice(0, 8).map((part) => {
      const value = Number.parseInt(part, 10);
      return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
    }).concat(Array.from({ length: max }, () => fallback)).slice(0, max);
  }

  private param(index: number, fallback: number = 1): number {
    const raw = this.csiParams.split(';')[index];
    if (raw === undefined || raw === '') return fallback;
    const value = Number.parseInt(raw, 10);
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  }

  private dispatchCsi(final: string): void {
    if (this.csiPrivate) {
      this.privateMode(final);
      return;
    }
    switch (final) {
      case 'A': this.row = Math.max(0, this.row - this.param(0)); this.wrapPending = false; break;
      case 'B': this.row = Math.min(this.rows - 1, this.row + this.param(0)); this.wrapPending = false; break;
      case 'C': this.col = Math.min(this.cols - 1, this.col + this.param(0)); this.wrapPending = false; break;
      case 'D': this.col = Math.max(0, this.col - this.param(0)); this.wrapPending = false; break;
      case 'E': this.row = Math.min(this.rows - 1, this.row + this.param(0)); this.col = 0; this.wrapPending = false; break;
      case 'F': this.row = Math.max(0, this.row - this.param(0)); this.col = 0; this.wrapPending = false; break;
      case 'G': case '`': this.col = Math.min(this.cols - 1, Math.max(0, this.param(0) - 1)); this.wrapPending = false; break;
      case 'd': this.row = Math.min(this.rows - 1, Math.max(0, this.param(0) - 1)); this.wrapPending = false; break;
      case 'H': case 'f':
        this.row = Math.min(this.rows - 1, Math.max(0, this.param(0) - 1));
        this.col = Math.min(this.cols - 1, Math.max(0, this.param(1) - 1));
        this.wrapPending = false;
        break;
      case 'J': this.eraseDisplay(this.param(0, 0)); break;
      case 'K': this.eraseLine(this.param(0, 0)); break;
      case 'L': this.insertLines(this.param(0)); break;
      case 'M': this.deleteLines(this.param(0)); break;
      case 'P': this.deleteChars(this.param(0)); break;
      case '@': this.insertChars(this.param(0)); break;
      case 'X': {
        const count = Math.min(this.cols - this.col, this.param(0));
        for (let i = 0; i < count; i++) this.setCell(this.row, this.col + i, { ch: ' ', inverse: false });
        break;
      }
      case 'S': { const count = this.param(0); for (let i = 0; i < count; i++) this.scrollUp(); break; }
      case 'T': { const count = this.param(0); for (let i = 0; i < count; i++) this.scrollDown(); break; }
      case 'Z': this.col = Math.max(0, this.col - this.param(0) * 8); this.wrapPending = false; break;
      case 'm': this.selectGraphic(this.csiParams); break;
      case 'r': {
        const top = Math.max(0, this.param(0) - 1), bottom = Math.min(this.rows - 1, this.param(1, this.rows) - 1);
        if (top < bottom) { this.scrollTop = top; this.scrollBottom = bottom; }
        this.col = 0; this.row = this.scrollTop; this.wrapPending = false;
        break;
      }
      case 's': this.savedCol = this.col; this.savedRow = this.row; break;
      case 'u': this.col = this.savedCol; this.row = this.savedRow; this.wrapPending = false; break;
      default: this.unknown++;
    }
  }

  private privateMode(final: string): void {
    if (final !== 'h' && final !== 'l') { this.unknown++; return; }
    const set = final === 'h';
    for (const raw of this.csiParams.split(';')) {
      const mode = Number.parseInt(raw, 10);
      if (mode === 1049 || mode === 47 || mode === 1047) {
        if (set && !this.altActive) {
          this.primary = { cells: this.cells, col: this.col, row: this.row };
          this.cells = this.blankGrid();
          this.altActive = true;
        } else if (!set && this.altActive && this.primary) {
          this.cells = this.primary.cells;
          this.col = this.primary.col;
          this.row = this.primary.row;
          this.primary = undefined;
          this.altActive = false;
        }
      } else if (mode === 7) this.wrapMode = set;
      else if (mode === 25 || mode === 12 || mode === 200) { /* cursor/bracketed-paste: rendering-irrelevant */ }
      else this.unknown++;
    }
  }

  private selectGraphic(params: string): void {
    const parts: string[] = params === '' ? ['0'] : params.split(';');
    let index = 0;
    while (index < parts.length) {
      const raw = parts[index] ?? '';
      const value = Number.parseInt(raw, 10);
      if (value === 0) this.inverse = false;
      else if (value === 7) this.inverse = true;
      else if (value === 27) this.inverse = false;
      else if (value === 38 || value === 48 || value === 58) {
        const colorSpace = parts[index + 1];
        const skip = colorSpace === '5' ? 2 : colorSpace === '2' ? 4 : 1;
        index += skip;
      }
      index++;
    }
  }

  private eraseDisplay(mode: number): void {
    if (mode === 0) {
      this.eraseLine(0);
      for (let row = this.row + 1; row < this.rows; row++) this.clearRow(row);
    } else if (mode === 1) {
      for (let row = 0; row < this.row; row++) this.clearRow(row);
      this.eraseLine(1);
    } else {
      for (let row = 0; row < this.rows; row++) this.clearRow(row);
    }
  }

  private eraseLine(mode: number): void {
    const from = mode === 0 ? this.col : 0;
    const to = mode === 1 ? this.col : this.cols - 1;
    for (let col = from; col <= to; col++) this.setCell(this.row, col, { ch: ' ', inverse: false });
    if (mode === 1) this.wrapPending = false;
  }

  private clearRow(row: number): void {
    for (let col = 0; col < this.cols; col++) this.setCell(row, col, { ch: ' ', inverse: false });
  }

  private insertLines(count: number): void {
    if (this.row < this.scrollTop || this.row > this.scrollBottom) return;
    const bounded = Math.min(count, this.scrollBottom - this.row + 1);
    this.cells.splice(this.scrollBottom + 1 - bounded, bounded);
    for (let i = 0; i < bounded; i++) this.cells.splice(this.row + i, 0, ...this.blankRow());
    this.cells.length = this.rows;
  }

  private deleteLines(count: number): void {
    if (this.row < this.scrollTop || this.row > this.scrollBottom) return;
    const bounded = Math.min(count, this.scrollBottom - this.row + 1);
    this.cells.splice(this.row, bounded);
    for (let i = 0; i < bounded; i++) this.cells.splice(this.scrollBottom + 1 - bounded + i, 0, ...this.blankRow());
    this.cells.length = this.rows;
  }

  private deleteChars(count: number): void {
    const cells = this.rowCells();
    const bounded = Math.min(count, this.cols - this.col);
    cells.splice(this.col, bounded);
    for (let i = 0; i < bounded; i++) cells.push({ ch: ' ', inverse: false });
  }

  private insertChars(count: number): void {
    const cells = this.rowCells();
    const bounded = Math.min(count, this.cols - this.col);
    for (let i = 0; i < bounded; i++) cells.splice(this.col, 0, { ch: ' ', inverse: false });
    cells.length = this.cols;
  }

  /** Current row's cell array; clamps the row first so it always exists. */
  private rowCells(): Cell[] {
    this.row = Math.min(this.rows - 1, Math.max(0, this.row));
    const cells = this.cells[this.row];
    if (cells !== undefined) return cells;
    const fresh = this.blankRow()[0];
    return fresh ?? [];
  }

  private osc(ch: string): void {
    if (ch === '\u0007') { this.state = 'ground'; return; }
    if (ch === '\u001b') { this.stringEsc = true; this.oscBuffer += ch; return; }
    if (this.stringEsc) {
      if (ch === '\\') { this.stringEsc = false; this.oscBuffer = ''; this.state = 'ground'; return; }
      this.stringEsc = false;
    }
    if (this.oscBuffer.length < 8192) this.oscBuffer += ch;
  }

  private stringMode(ch: string): void {
    if (ch === '\u0007') { this.state = 'ground'; return; }
    if (ch === '\u001b') this.stringEsc = true;
    else if (this.stringEsc && ch === '\\') { this.stringEsc = false; this.state = 'ground'; }
    else if (!this.stringEsc) this.stringEsc = false;
  }

  private reset(): void {
    this.cells = this.blankGrid();
    this.col = 0; this.row = 0; this.savedCol = 0; this.savedRow = 0;
    this.inverse = false; this.wrapPending = false; this.wrapMode = true;
    this.scrollTop = 0; this.scrollBottom = this.rows - 1;
    this.altActive = false; this.primary = undefined;
  }
}
