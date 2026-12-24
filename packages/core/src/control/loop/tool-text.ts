// Observed failures start a line with an optional stray word, then the
// recipient, then either the commentary channel or, with or without another
// channel word, a payload's `{` on the same line. Do not match a tool name or
// a script alone.
const TOOL_HEADER =
  /^ {0,3}(?:[\p{L}\p{M}\p{N}_]{1,32}[ \t]{1,4})?to=functions\.[\w.-]{1,64}(?:(?::|[ \t]{1,4})commentary\s|(?:(?::|[ \t]{1,4})[\p{L}\p{M}\p{N}_]{1,32})?[ \t]{0,4}\{)/u;

// A first word could be the stray token. Once the second word isn't
// starting a recipient, ordinary prose can stream without delay.
function ambiguous(line: string): boolean {
  if (line.length > 220) return false; // Longest header but one char, with 32-code-point stray and channel words.

  return (
    line.includes('to=') ||
    /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})?(?:`+|~+)$/.test(line) ||
    /^ {0,3}\S{0,32}[ \t]{0,4}(?:t|to)?$/u.test(line)
  );
}

type CloseState = 'indent' | 'ticks' | 'trail' | 'cr' | 'no';

/** Hold only ambiguous line starts. Never interpret leaked text as a call. */
export class ToolTextGuard {
  private pending = '';
  /** Leading chars of `pending` that came from `seed()` and were already emitted. */
  private seededLen = 0;
  private passing = false;
  private fence = '';
  /** Most spaces a closing fence line may start with. */
  private fenceIndent = 3;
  private closeState: CloseState = 'indent';
  private closeIndent = 0;
  private closeTicks = 0;
  leaked = false;

  constructor(priorText = '') {
    if (priorText) this.seed(priorText);
  }

  private resetClose(): void {
    this.closeState = 'indent';
    this.closeIndent = 0;
    this.closeTicks = 0;
  }

  // A fence may open on a list item's marker line. Its closer may then sit
  // at the item's content indent, plus the usual three spaces. A backtick
  // later on the line makes a backtick run inline code, not a fence.
  private openFence(line: string): void {
    const [, prefix = '', marker, fence, rest = ''] =
      /^( {0,3}((?:[-+*]|\d{1,9}[.)]) {1,4})?)(`{3,}|~{3,})(.*)/s.exec(line) ??
      [];

    if (!fence || (fence[0] === '`' && rest.includes('`'))) return;

    this.fence = fence;
    this.fenceIndent = marker ? prefix.length + 3 : 3;
    this.resetClose();
  }

  private advanceClose(ch: string): void {
    if (this.closeState === 'no') return;

    if (this.closeState === 'indent') {
      if (ch === ' ' && this.closeIndent < this.fenceIndent) {
        this.closeIndent++;
      } else if (ch === this.fence[0]) {
        this.closeState = 'ticks';
        this.closeTicks = 1;
      } else {
        this.closeState = 'no';
      }

      return;
    }

    if (this.closeState === 'ticks') {
      if (ch === this.fence[0]) {
        this.closeTicks++;
      } else if (ch === ' ' || ch === '\t') {
        this.closeState = this.closeTicks >= this.fence.length ? 'trail' : 'no';
      } else if (ch === '\r') {
        this.closeState = this.closeTicks >= this.fence.length ? 'cr' : 'no';
      } else {
        this.closeState = 'no';
      }

      return;
    }

    if (this.closeState === 'trail') {
      if (ch === ' ' || ch === '\t') return;
      this.closeState = ch === '\r' ? 'cr' : 'no';

      return;
    }

    this.closeState = 'no';
  }

  private consumeFence(text: string, start: number): number {
    let i = start;

    while (i < text.length && this.fence) {
      const ch = text[i++]!;

      if (ch === '\n') {
        if (
          !this.passing &&
          ((this.closeState === 'ticks' &&
            this.closeTicks >= this.fence.length) ||
            this.closeState === 'trail' ||
            this.closeState === 'cr')
        ) {
          this.fence = '';
        }

        this.passing = false;
        this.resetClose();
      } else if (!this.passing) {
        this.advanceClose(ch);
      } else if (ch === '`' && this.fence[0] === '`') {
        // Still on the opener line, which streamed before this backtick.
        this.fence = '';
      }
    }

    return i;
  }

  /** Restore fence and line state from text already emitted before a retry, without re-emitting it. */
  private seed(text: string): void {
    let i = 0;

    while (i < text.length) {
      if (this.fence) {
        i = this.consumeFence(text, i);
        continue;
      }

      const nl = text.indexOf('\n', i);
      const end = nl === -1 ? text.length : nl + 1;
      const line = text.slice(i, end);
      const complete = nl !== -1;

      if (!this.passing) {
        if (!complete && ambiguous(line)) {
          this.pending = line;
          this.seededLen = line.length;
          break;
        }

        this.openFence(line);
      }

      this.passing = !complete;
      i = end;
    }
  }

  push(delta: string): string {
    if (this.leaked || !delta) return '';

    if (this.fence) {
      const end = this.consumeFence(delta, 0);
      if (end === delta.length) return delta;

      return delta.slice(0, end) + this.push(delta.slice(end));
    }

    if (this.passing && !delta.includes('\n')) return delta;

    const text = this.pending + delta;
    const skip = this.seededLen;
    this.pending = '';
    this.seededLen = 0;
    let pos = 0;

    while (pos < text.length) {
      if (this.fence) {
        pos = this.consumeFence(text, pos);
        continue;
      }

      const nl = text.indexOf('\n', pos);
      const end = nl === -1 ? text.length : nl + 1;
      const line = text.slice(pos, end);
      const complete = nl !== -1;

      if (!this.passing) {
        if (TOOL_HEADER.test(line)) {
          this.leaked = true;
          break;
        }

        if (!complete && ambiguous(line)) {
          this.pending = line;
          if (pos === 0) this.seededLen = skip;
          break;
        }

        this.openFence(line);
      }

      this.passing = !complete;
      pos = end;
    }

    return pos > skip ? text.slice(skip, pos) : '';
  }

  finish(): string {
    // End of stream is a word boundary too. Don't emit the synthetic newline.
    return this.push('\n').slice(0, -1);
  }
}
