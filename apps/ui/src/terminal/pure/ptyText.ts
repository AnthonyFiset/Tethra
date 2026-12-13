/**
 * One sanitiser for every piece of text Tethra itself writes to a PTY on the
 * user's behalf: paste (Cmd+V, context menu, Edit > Paste, middle click, drop)
 * and insert (Assist, tools, Re-run).
 *
 * What the result guarantees ("PTY-safe text"):
 * - no ESC (0x1b), so no bracketed-paste marker and no control sequence can
 *   survive, however deeply one is nested inside another;
 * - no C0 control except TAB (0x09) and LF (0x0a), no DEL (0x7f), no C1
 *   (U+0080 to U+009F);
 * - printable text is never changed. Nothing is removed because it looks like
 *   a terminal reply: `1;2c` and `>c` are ordinary text.
 */

const MARKERS = /\u001b\[20[01]~/g;
// Whole control sequences go as units first, so they leave no "[31m" litter.
const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
const STR = /\u001b[PX^_][^\u001b]*(?:\u001b\\)?/g; // DCS, SOS, PM, APC
// Two-character and nF escapes. The introducers of longer sequences
// ([ ] P X ^ _) are excluded so an unfinished CSI is never half-eaten into the
// tail of a new marker.
const ESC2 = /\u001b[ -/]*[0-OQ-WYZ\\`-~]/g;
// Whatever is left and is a control code goes, one code at a time.
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/g;

/** How many characters the sequence patterns may read in all, for one text. */
const SCAN_BUDGET = 64 * 1024 * 1024;

/**
 * How many times the sequence patterns may be run over a text. Each run
 * reads all of it, and a text needs as many runs as its sequences are nested
 * inside one another, which ordinary text never is. A text built to need
 * many gets fewer the larger it is, so that cleaning the largest paste stays
 * a matter of moments; what the runs leave is caught by the last step.
 */
function sequencePasses(length: number): number {
  return Math.min(256, Math.max(8, Math.floor(SCAN_BUDGET / Math.max(1, length))));
}

export interface PtyTextReport {
  /** Sanitised text with LF line ends. */
  text: string;
  /**
   * Number of lines the shell would receive. A trailing newline ends a line;
   * it does not start another.
   */
  lines: number;
  endsWithNewline: boolean;
  /** How many control codes or sequences were removed (0 for ordinary text). */
  removed: number;
  /** True when the input held a bracketed-paste marker. */
  hadPasteMarker: boolean;
  /** UTF-8 size of `text`. */
  bytes: number;
}

export function sanitizePtyText(input: string): PtyTextReport {
  let s = input.replace(/\r\n?/g, "\n");
  let removed = 0;
  let hadPasteMarker = false;
  const strip = (re: RegExp, marker = false): void => {
    s = s.replace(re, () => {
      removed += 1;
      if (marker) hadPasteMarker = true;
      return "";
    });
  };
  // Repeat until nothing changes: removing one sequence can splice a new one
  // together ("ESC[20" + "ESC[201~" + "1~", or "ESC[20" + "ESC[0m" + "1~").
  for (let pass = sequencePasses(s.length); pass > 0; pass--) {
    const before = s;
    strip(MARKERS, true);
    strip(CSI);
    strip(OSC);
    strip(STR);
    if (s !== before) continue;
    strip(ESC2);
    if (s === before) break;
  }
  // After this no ESC exists, so the guarantee holds even if the loop gave up.
  strip(CONTROLS);
  return {
    text: s,
    lines: countLines(s),
    endsWithNewline: s.endsWith("\n"),
    removed,
    hadPasteMarker,
    bytes: new TextEncoder().encode(s).length,
  };
}

/**
 * How many lines a text holds. A trailing newline ends a line; it does not
 * start another, so "a\nb" and "a\nb\n" are both two lines.
 */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  const last = text.length - 1;
  for (let at = text.indexOf("\n"); at !== -1 && at < last; at = text.indexOf("\n", at + 1)) {
    lines += 1;
  }
  return lines;
}

/**
 * True when the text holds any C0 control (TAB and line ends included), DEL
 * or a C1 control. Text like that is never typed key by key: it goes through
 * the paste decision, which removes what must not be sent and asks when the
 * rest could run something.
 */
export function hasControlCharacter(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(text);
}

export type PasteDecision =
  | { action: "send" }
  | { action: "confirm"; reasons: PasteReason[] }
  | { action: "reject"; reason: "tooLarge" | "empty" };

/**
 * Why a paste asks first. When there are several, they are in this order:
 * - "multiline": the receiver would take each line break as Enter;
 * - "controlsRemoved": the text held control characters, and the receiver
 *   would have acted on them;
 * - "tab": the receiver takes a TAB as the Tab key, and completion can change
 *   what runs;
 * - "large": the text is over `PASTE_CONFIRM_BYTES`.
 */
export type PasteReason = "multiline" | "controlsRemoved" | "tab" | "large";

/** Above this size a paste asks first, whatever the receiving program. */
export const PASTE_CONFIRM_BYTES = 1024 * 1024;
/** Above this size a paste is refused. */
export const PASTE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The text a paste writes, before its line ends become CR and before any
 * markers. A receiver that takes the paste as one block gets all of it. One
 * that does not never gets the trailing newlines, so the last line always
 * waits at the prompt for the user's own Enter.
 */
export function pasteBody(report: PtyTextReport, lineSafe: boolean): string {
  const { text } = report;
  if (lineSafe) return text;
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x0a) end -= 1;
  return text.slice(0, end);
}

/**
 * What to do with text that is about to be written to a PTY: send it, ask the
 * user first, or refuse. `lineSafe` says whether the receiving program takes
 * the text as one block. `confirmMultiline` is the user's choice to be asked
 * about line breaks; the other reasons to ask cannot be switched off.
 */
export function decidePaste(
  report: PtyTextReport,
  opts: { lineSafe: boolean; confirmMultiline: boolean },
): PasteDecision {
  const body = pasteBody(report, opts.lineSafe);
  if (body.length === 0) return { action: "reject", reason: "empty" };
  if (report.bytes > PASTE_MAX_BYTES) {
    return { action: "reject", reason: "tooLarge" };
  }
  const reasons: PasteReason[] = [];
  if (!opts.lineSafe) {
    // The receiver does not take the text as one block: every newline inside
    // it is an Enter key press.
    if (countLines(body) > 1 && opts.confirmMultiline) reasons.push("multiline");
    // Control characters in clipboard text are a sign of a hostile source.
    if (report.removed > 0) reasons.push("controlsRemoved");
    // A shell completes at a TAB, and completing can run part of the line.
    if (body.includes("\t")) reasons.push("tab");
  }
  if (report.bytes > PASTE_CONFIRM_BYTES) reasons.push("large");
  return reasons.length > 0
    ? { action: "confirm", reasons }
    : { action: "send" };
}

export interface PasteTarget {
  /**
   * The terminal was told to bracket pastes (DEC mode 2004, set by whatever
   * owns the outer screen).
   */
  wrap: boolean;
  /**
   * The receiving program takes the paste as one block. False when its lines
   * would run one by one.
   */
  lineSafe: boolean;
}

/** What a terminal sends before and after a bracketed paste. */
export const PASTE_START_MARKER = "\u001b[200~";
export const PASTE_END_MARKER = "\u001b[201~";

/**
 * Bytes to write for a paste. Newlines become CR, which is what the Enter key
 * sends. When the receiver is not line-safe the text never ends with Enter
 * (see `pasteBody`). Markers follow `wrap` alone: inside tmux the outer flag
 * is always on, and tmux strips the markers itself for a pane that did not
 * ask for them.
 */
export function encodePaste(
  report: PtyTextReport,
  target: PasteTarget,
): Uint8Array {
  const body = pasteBody(report, target.lineSafe).replace(/\n/g, "\r");
  const payload = target.wrap ? `${PASTE_START_MARKER}${body}${PASTE_END_MARKER}` : body;
  return new TextEncoder().encode(payload);
}

/**
 * Split into pieces of at most `size` bytes without cutting a UTF-8 sequence,
 * so a piece never starts or ends in the middle of a character.
 */
export function chunkBytes(bytes: Uint8Array, size = 4096): Uint8Array[] {
  const out: Uint8Array[] = [];
  let i = 0;
  while (i < bytes.length) {
    let end = Math.min(bytes.length, i + size);
    while (end < bytes.length && end > i && (bytes[end] & 0xc0) === 0x80) {
      end -= 1;
    }
    if (end === i) end = Math.min(bytes.length, i + size);
    out.push(bytes.subarray(i, end));
    i = end;
  }
  return out;
}

/** `text` in single quotes, which every POSIX shell reads as it stands. */
export function shellSingleQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * `text` as one word of a script, bare where nothing in it means anything to a
 * shell. `sh` reads it too, so a control character stays in it as it is: for
 * a name that is typed into a line there is `shellQuotePath`.
 */
export function shellWord(text: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : shellSingleQuote(text);
}

/**
 * Shell quoting for a file path dropped on the terminal (bash 3.2 and later,
 * zsh). A plain name stays bare, most names get single quotes, and a name that
 * holds a control character is written in $'...' form with escapes, so the
 * result is always printable text.
 *
 * In that form a quote and an exclamation mark are escapes too. bash 3.2 looks
 * for `!` before it looks at quotes, and takes an escaped quote for the end of
 * them: it would put an earlier command in the place of what follows the `!`.
 */
export function shellQuotePath(path: string): string {
  if (!/[\u0000-\u001f\u007f-\u009f]/.test(path)) return shellWord(path);
  let out = "$'";
  for (const ch of path) {
    const c = ch.codePointAt(0) as number;
    if (ch === "\\") out += "\\\\";
    else if (ch === "'") out += "\\x27";
    else if (ch === "!") out += "\\x21";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\r") out += "\\r";
    else if (c < 0x20 || c === 0x7f) {
      out += `\\x${c.toString(16).padStart(2, "0")}`;
    } else if (c >= 0x80 && c <= 0x9f) {
      // As UTF-8 bytes: bash 3.2 has no \u escape.
      out += `\\xc2\\x${c.toString(16)}`;
    } else out += ch;
  }
  return `${out}'`;
}
