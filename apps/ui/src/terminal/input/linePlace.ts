// Where on the grid the shell has its line, and what the line reads in full.
//
// No mark tells. The shells report a prompt before they print it, the prompt
// may take two rows, and the line goes on over as many rows as it needs. What
// is certain is this: until a key other than a character is sent, the cursor
// stands at the end of the prompt or of what was typed there. So the line
// begins on the cursor's row, up to its first character or the first such key.
// From then on a row is the line's only if the line reaches it from there.
//
// That keeps two things out. A picker that a key brings up has a row of its
// own with something typed on it, and so has a further line of a command. The
// Enter on either does not run what stands on that row.

import type { IMarker, Terminal } from "@xterm/xterm";

import {
  cursorLine,
  cursorRow,
  lastRowStarting,
  mayGoOn,
  rowsWrapped,
  textBehindCursor,
  type CursorLine,
} from "./cursorRows";

export interface SeenLine {
  /** Null when the line cannot be told from the rest of the screen. */
  text: string | null;
  /** The part of it behind the cursor. */
  behind: string;
  /** This is the line and all of it, not only what stands on the cursor's row. */
  whole: boolean;
}

export class LinePlace {
  /** The row the line begins on. */
  private row: IMarker | undefined;
  /** The prompt in front of it, or the one before while this one is not known. */
  private prompt = "";
  /** The row is no longer the one the cursor happens to be on. */
  private settled = false;
  /** Nothing was sent since the shell's report: the line is as the shell began it. */
  private untouched = true;
  /** What the shell draws behind the cursor of an empty line: a prompt at the right edge. */
  private edge = "";

  constructor(private readonly terminal: Terminal) {}

  /** The shell has reported something: a new prompt may be on its way. */
  prompted(): void {
    this.settled = false;
    this.untouched = true;
  }

  /** Characters were sent, or Backspace. */
  typed(): void {
    this.untouched = false;
  }

  /** Another key was sent. What comes up next need not be the line. */
  keySent(): void {
    this.untouched = false;
    this.settled = true;
  }

  dispose(): void {
    this.row?.dispose();
    this.row = undefined;
  }

  /**
   * The line as the terminal shows it now. `read` is what can be read of it on
   * the cursor's row, without the prompt: only its end once it wraps. Null
   * when that cannot be told.
   */
  see(read: string | null): SeenLine {
    if (read !== null) {
      if (!this.settled) this.follow(read);
      const here = this.find();
      const line = here && this.behindPrompt(here, read);
      if (line) {
        if (line.text !== "" && !this.untouched) this.settled = true;
        return { ...line, whole: true };
      }
      // No prompt can be told from the line. On a single row, what was read is
      // all there is to know, once something of it was typed.
      if (here?.rows === 1 && !this.untouched) {
        return { text: read, behind: here.behind, whole: true };
      }
    }
    return { text: read, behind: textBehindCursor(this.terminal), whole: false };
  }

  /** Nothing but characters was sent since the report. */
  private follow(read: string): void {
    // It may have wrapped since the last look.
    const known = this.prompt.trim() !== "" && this.fromItsRow()?.text.startsWith(this.prompt);
    if (read !== "" && known) return;
    const row = cursorRow(this.terminal) - rowsWrapped(this.terminal);
    // Text at first sight may begin on the row above.
    if (read !== "" && mayGoOn(this.terminal, row - 1)) this.dispose();
    else this.begin(row);
  }

  private begin(row: number): void {
    if (this.row?.isDisposed === false && this.row.line === row) return;
    this.row?.dispose();
    this.row = this.terminal.registerMarker(row - cursorRow(this.terminal));
  }

  private fromItsRow(): CursorLine | null {
    return this.row?.isDisposed === false ? cursorLine(this.terminal, this.row.line) : null;
  }

  /**
   * The line on its rows, or on others: the shell draws it again after it has
   * cleared the screen, below a message, and when the terminal gets narrower.
   * The prompt in front of it tells where. Further down, a prompt of a single
   * character proves nothing. A picker's may look the same, and so may the
   * start of a row that the line has wrapped onto.
   */
  private find(): CursorLine | null {
    const { prompt, row } = this;
    const here = this.fromItsRow();
    const from = row?.isDisposed === false ? row.line : null;
    const again = prompt.trim() ? lastRowStarting(this.terminal, prompt) : null;
    if (again === null || again === from) return here;
    if (from !== null && from < again && prompt.trim().length < 2) return null;
    this.begin(again);
    return this.fromItsRow();
  }

  /**
   * The line without its prompt. Null when the prompt is not known or has
   * changed since, and when there is none to be seen: text that was typed
   * ahead is echoed before the shell draws its prompt.
   */
  private behindPrompt(
    here: CursorLine,
    read: string,
  ): { text: string; behind: string } | null {
    const { text, behind } = here;
    const before = text.slice(0, text.length - behind.length);
    if (here.rows === 1) this.learnPrompt(text, before, read);
    const { prompt } = this;
    if (!prompt.trim() || !text.startsWith(prompt)) return null;
    if (before === prompt) {
      if (this.untouched) this.edge = behind;
      if (behind === this.edge) return { text: "", behind: "" };
    }
    return { text: text.slice(prompt.length), behind };
  }

  /**
   * While the line takes one row, its prompt is what stands in front of what
   * was read. What is read goes by how prompts usually end, and is wrong where
   * one ends in another way or something typed looks like an end. So a prompt
   * that was seen before the typing stands for as long as the row starts with
   * it, and so does the one of the command before when this one cannot be told.
   */
  private learnPrompt(text: string, before: string, read: string): void {
    const end = text.trimEnd();
    const typed = read.trimEnd();
    if (!end.endsWith(typed)) return;
    // It reaches as far as the cursor and no further.
    const inFront = typed === "" ? before : end.slice(0, end.length - typed.length);
    const found = inFront.slice(0, before.length);
    if (!found.trim()) return;
    const { prompt, untouched } = this;
    const stands = !untouched && prompt.trim() !== "" && text.startsWith(prompt);
    // Its last blank may still have been on its way.
    if (!stands || found === `${prompt} `) this.prompt = found;
  }
}
