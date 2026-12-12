/**
 * Plain web addresses in terminal output: finding them in a line of text,
 * deciding what a link target may do, and mapping a find back onto buffer
 * cells for xterm.js's link provider.
 *
 * The buffer is typed structurally (the few members used), so this module
 * does not import xterm.js and loads anywhere.
 */

export interface TextLink {
  /** Offsets into the logical-line string (UTF-16 code units), end exclusive. */
  start: number;
  end: number;
  url: string;
}

// A candidate is the scheme and then everything up to a character that cannot
// be part of an address in running text: white space, quotes, angle brackets,
// control characters, box-drawing and block characters. Square brackets stay
// allowed (IPv6 hosts); unbalanced closers are trimmed afterwards.
const CANDIDATE =
  /https?:\/\/[^\s<>"'`{}|\\^\u0000-\u001f\u007f-\u009f─-╿▀-▟]+/gi;
const TRAILING = new Set([
  ".", ",", ";", ":", "!", "?", "'", '"', "*", "_", "~", "…", "。", "，",
]);
const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{", ">": "<" };
export const MAX_URL_LENGTH = 4096;

function count(s: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === ch) n += 1;
  return n;
}

/** Trim sentence punctuation and closing brackets that do not belong to the address. */
export function trimUrl(candidate: string): string {
  let s = candidate;
  for (;;) {
    const last = s[s.length - 1];
    if (last === undefined) return s;
    if (TRAILING.has(last)) {
      s = s.slice(0, -1);
      continue;
    }
    const open = PAIRS[last];
    if (open !== undefined && count(s, last) > count(s, open)) {
      s = s.slice(0, -1);
      continue;
    }
    return s;
  }
}

/** True for an http or https address with a host, within the length limit. */
export function isOpenableUrl(url: string): boolean {
  if (url.length > MAX_URL_LENGTH) return false;
  try {
    const u = new URL(url);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      u.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function findLinks(text: string): TextLink[] {
  const out: TextLink[] = [];
  CANDIDATE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CANDIDATE.exec(text)) !== null) {
    const url = trimUrl(m[0]);
    if (url.length > "https://".length - 1 && isOpenableUrl(url)) {
      out.push({ start: m.index, end: m.index + url.length, url });
    }
  }
  return out;
}

/**
 * What the scheme allow-list says about a target. The target of an explicit
 * hyperlink (OSC 8) can be anything.
 */
export type LinkVerdict =
  | { kind: "open"; url: string }
  | { kind: "copyOnly"; reason: "file" | "scheme" | "invalid"; text: string };

export function classifyTarget(target: string): LinkVerdict {
  if (isOpenableUrl(target)) return { kind: "open", url: target };
  let scheme = "";
  try {
    scheme = new URL(target).protocol;
  } catch {
    return { kind: "copyOnly", reason: "invalid", text: target };
  }
  if (scheme === "file:") return { kind: "copyOnly", reason: "file", text: target };
  return { kind: "copyOnly", reason: "scheme", text: target };
}

// ---- The buffer side, typed as the subset of xterm.js that is used ----

interface XCell {
  getWidth(): number;
  getChars(): string;
}
interface XLine {
  isWrapped: boolean;
  length: number;
  getCell(x: number, cell?: XCell): XCell | undefined;
}
interface XBuffer {
  length: number;
  getLine(y: number): XLine | undefined;
}
export interface XTerm {
  cols: number;
  buffer: { active: XBuffer };
}
export interface XLink {
  range: { start: { x: number; y: number }; end: { x: number; y: number } };
  text: string;
  activate(event: MouseEvent, text: string): void;
  hover?(event: MouseEvent, text: string): void;
  leave?(event: MouseEvent, text: string): void;
  decorations?: { pointerCursor: boolean; underline: boolean };
}

/**
 * The rows of one logical (soft-wrapped) line are scanned at most this far in
 * each direction.
 */
export const MAX_WRAP_ROWS = 64;

export interface LogicalLine {
  text: string;
  /**
   * For each UTF-16 unit of `text`: the buffer row (0-based) and the column
   * (0-based) of its cell.
   */
  rows: Int32Array;
  cols: Int32Array;
  /** Cell width of the cell each unit belongs to. */
  widths: Uint8Array;
}

/**
 * Join the soft-wrapped rows around buffer row `y` (0-based) and keep a map
 * from text offset to cell.
 */
export function readLogicalLine(term: XTerm, y: number): LogicalLine | undefined {
  const buf = term.buffer.active;
  if (!buf.getLine(y)) return undefined;
  let first = y;
  while (first > 0 && y - first < MAX_WRAP_ROWS && buf.getLine(first)?.isWrapped) {
    first -= 1;
  }
  let last = y;
  while (
    last + 1 < buf.length &&
    last - y < MAX_WRAP_ROWS &&
    buf.getLine(last + 1)?.isWrapped
  ) {
    last += 1;
  }
  const parts: string[] = [];
  const rows: number[] = [];
  const cols: number[] = [];
  const widths: number[] = [];
  let cell: XCell | undefined;
  for (let r = first; r <= last; r++) {
    const line = buf.getLine(r);
    if (!line) break;
    const n = Math.min(line.length, term.cols);
    for (let x = 0; x < n; x++) {
      cell = line.getCell(x, cell);
      if (!cell) break;
      const w = cell.getWidth();
      if (w === 0) continue; // the second half of a wide character
      const chars = cell.getChars() || " ";
      parts.push(chars);
      for (let k = 0; k < chars.length; k++) {
        rows.push(r);
        cols.push(x);
        widths.push(w);
      }
    }
  }
  return {
    text: parts.join(""),
    rows: Int32Array.from(rows),
    cols: Int32Array.from(cols),
    widths: Uint8Array.from(widths),
  };
}

export interface LinkCallbacks {
  activate(event: MouseEvent, url: string): void;
  hover?(event: MouseEvent, url: string, link: XLink): void;
  leave?(event: MouseEvent, url: string): void;
}

/**
 * The links on one buffer line, in the shape xterm.js's link provider
 * returns. `y` is the 1-based buffer line xterm asks about.
 */
export function provideLinksFor(
  term: XTerm,
  y: number,
  cb: LinkCallbacks,
): XLink[] | undefined {
  const logical = readLogicalLine(term, y - 1);
  if (!logical) return undefined;
  if (logical.text.indexOf("://") === -1) return undefined; // a cheap reject for ordinary rows
  const links: XLink[] = [];
  for (const found of findLinks(logical.text)) {
    const s = found.start;
    const e = found.end - 1;
    const startRow = logical.rows[s];
    const endRow = logical.rows[e];
    if (y - 1 < startRow || y - 1 > endRow) continue; // a link elsewhere on this logical line
    const link: XLink = {
      text: found.url,
      range: {
        start: { x: logical.cols[s] + 1, y: startRow + 1 },
        end: { x: logical.cols[e] + logical.widths[e], y: endRow + 1 },
      },
      activate: (event, text) => cb.activate(event, text),
      hover: (event, text) => cb.hover?.(event, text, link),
      leave: (event, text) => cb.leave?.(event, text),
    };
    links.push(link);
  }
  return links.length > 0 ? links : undefined;
}
