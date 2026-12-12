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
  for (let guard = 0; guard < 256; guard++) {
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
  const endsWithNewline = s.endsWith("\n");
  const body = endsWithNewline ? s.slice(0, -1) : s;
  const lines = s.length === 0 ? 0 : body.split("\n").length;
  return {
    text: s,
    lines,
    endsWithNewline,
    removed,
    hadPasteMarker,
    bytes: new TextEncoder().encode(s).length,
  };
}

export type PasteDecision =
  | { action: "send" }
  | { action: "confirm"; reasons: PasteReason[] }
  | { action: "reject"; reason: "tooLarge" | "empty" };

export type PasteReason = "multiline" | "controlsRemoved" | "large";

/** Above this size a paste asks first, whatever the receiving program. */
export const PASTE_CONFIRM_BYTES = 1024 * 1024;
/** Above this size a paste is refused. */
export const PASTE_MAX_BYTES = 64 * 1024 * 1024;

export function decidePaste(
  report: PtyTextReport,
  opts: { lineSafe: boolean; confirmMultiline: boolean },
): PasteDecision {
  if (report.bytes === 0) return { action: "reject", reason: "empty" };
  if (report.bytes > PASTE_MAX_BYTES) {
    return { action: "reject", reason: "tooLarge" };
  }
  const reasons: PasteReason[] = [];
  if (!opts.lineSafe) {
    // The receiver does not take the paste as one block: every newline inside
    // it is an Enter key press. (A trailing newline is never sent to such a
    // receiver, see encodePaste: the last line waits for the user.)
    if (report.lines > 1 && opts.confirmMultiline) reasons.push("multiline");
    // Control characters in clipboard text are a sign of a hostile source.
    // This reason cannot be switched off.
    if (report.removed > 0) reasons.push("controlsRemoved");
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

/**
 * Bytes to write for a paste. Newlines become CR, which is what the Enter key
 * sends. When the receiver is not line-safe the text never ends with Enter:
 * trailing newlines are dropped, so the last line always waits at the prompt
 * for the user's own Enter. Markers follow `wrap` alone: inside tmux the outer
 * flag is always on, and tmux strips the markers itself for a pane that did
 * not ask for them.
 */
export function encodePaste(
  report: PtyTextReport,
  target: PasteTarget,
): Uint8Array {
  const text = target.lineSafe ? report.text : report.text.replace(/\n+$/, "");
  const body = text.replace(/\n/g, "\r");
  const payload = target.wrap ? `\u001b[200~${body}\u001b[201~` : body;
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

/**
 * Shell quoting for a file path dropped on the terminal (bash 3.2 and later,
 * zsh). A plain name stays bare, most names get single quotes, and a name that
 * holds a control character is written in $'...' form with escapes, so the
 * result is always printable text.
 */
export function shellQuotePath(path: string): string {
  if (path === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(path)) return path;
  if (!/[\u0000-\u001f\u007f-\u009f]/.test(path)) {
    return `'${path.replace(/'/g, `'\\''`)}'`;
  }
  let out = "$'";
  for (const ch of path) {
    const c = ch.codePointAt(0) as number;
    if (ch === "\\") out += "\\\\";
    else if (ch === "'") out += "\\'";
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
