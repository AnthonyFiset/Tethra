/**
 * Web addresses in terminal output: finding them in a line of text, deciding
 * what a link target may do, and mapping a find back onto buffer cells for
 * xterm.js's link provider.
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

// An address in running text goes on to the first character that cannot be
// part of it: white space, quotes, angle brackets, control characters,
// box-drawing and block characters. Square brackets stay allowed (IPv6
// hosts); unbalanced closers are trimmed afterwards.
const ADDRESS = "[^\\s<>\"'`{}|\\\\^\\u0000-\\u001f\\u007f-\\u009f\\u2500-\\u259f]+";
const CANDIDATE = new RegExp(`https?://${ADDRESS}`, "gi");
/** What a reader takes for an address although the scheme is missing. */
const WITHOUT_SCHEME = new RegExp(`(^|[\\s([<"'])(www\\.${ADDRESS})`, "gi");
const TRAILING = new Set([
  ".", ",", ";", ":", "!", "?", "'", '"', "*", "_", "~", "…",
  "。", "，", "、", "；", "：", "！", "？",
]);
const PAIRS: Record<string, string> = {
  ")": "(", "]": "[", "}": "{", ">": "<",
  "）": "（", "」": "「", "』": "『", "】": "【", "》": "《", "〉": "〈",
};
export const MAX_URL_LENGTH = 4096;
/** A name in the DNS cannot be longer. So a host can always be shown whole. */
const MAX_HOST_LENGTH = 255;

/**
 * Trim sentence punctuation and closing brackets that do not belong to the
 * address. The brackets are counted once: a program can print a line of them.
 */
export function trimUrl(candidate: string): string {
  const counts = new Map<string, number>();
  for (const ch of candidate) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const count = (ch: string): number => counts.get(ch) ?? 0;
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1];
    const open = PAIRS[last];
    const unpaired = open !== undefined && count(last) > count(open);
    if (!unpaired && !TRAILING.has(last)) break;
    counts.set(last, count(last) - 1);
    end -= 1;
  }
  return candidate.slice(0, end);
}

/** The address as a URL if it is one to open: http or https, with a host, not too long. */
function webAddress(text: string): URL | undefined {
  if (text.length > MAX_URL_LENGTH) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.hostname === "" || url.hostname.length > MAX_HOST_LENGTH) return undefined;
  // Written out, with what it has to encode, it can be longer than it was.
  return url.href.length <= MAX_URL_LENGTH ? url : undefined;
}

export function findLinks(text: string): TextLink[] {
  const out: TextLink[] = [];
  for (const match of text.matchAll(CANDIDATE)) {
    const url = trimUrl(match[0]);
    if (webAddress(url)) out.push({ start: match.index, end: match.index + url.length, url });
  }
  return out;
}

/** A web address as the target of a link. */
export interface WebTarget {
  kind: "open";
  /**
   * The address as the URL parser writes it: ASCII, with nothing in it that
   * cannot be seen. This is what is opened and copied, never the text that
   * was given, which another parser might read in another way.
   */
  url: string;
  /** The host it leads to. A name outside ASCII is in its encoded form, `xn--`. */
  host: string;
  /** The user name it signs in with, as it stands in the address; empty without one. */
  user: string;
  /** It holds a password. */
  password: boolean;
}

/** A target that is not opened, as it was given. */
export interface OtherTarget {
  kind: "copyOnly";
  reason: "file" | "scheme" | "tooLong" | "invalid";
  text: string;
}

export type LinkVerdict = WebTarget | OtherTarget;

/**
 * What may be done with a target. That of an explicit hyperlink (OSC 8) can
 * be anything, and whoever wrote the output chose it. Only a web address is
 * opened: a file would be run by the program it belongs to, and another
 * scheme hands text to whatever has registered for it.
 */
export function classifyTarget(target: string): LinkVerdict {
  const url = webAddress(target);
  if (!url) return { kind: "copyOnly", reason: whyNot(target), text: target };
  return {
    kind: "open",
    url: url.href,
    host: url.hostname,
    user: url.username,
    password: url.password !== "",
  };
}

function whyNot(target: string): OtherTarget["reason"] {
  if (target.length > MAX_URL_LENGTH) return "tooLong";
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return "invalid";
  }
  if (url.protocol === "file:") return "file";
  if (url.protocol !== "http:" && url.protocol !== "https:") return "scheme";
  return url.href.length > MAX_URL_LENGTH ? "tooLong" : "invalid";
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
/** Cells of the buffer as xterm.js counts them: from 1, the last one included. */
export interface CellRange {
  start: { x: number; y: number };
  end: { x: number; y: number };
}
export interface XLink {
  range: CellRange;
  text: string;
  activate(event: MouseEvent, text: string): void;
  hover?(event: MouseEvent, text: string): void;
  leave?(event: MouseEvent, text: string): void;
  decorations?: { pointerCursor: boolean; underline: boolean };
}

/**
 * How many rows of one logical (soft-wrapped) line are read in each direction.
 * The longest address that is opened fits in, also when every character is two
 * cells wide. So one that is cut off here is too long, and never opened cut.
 */
function wrapRows(cols: number): number {
  return Math.ceil((2 * MAX_URL_LENGTH) / cols) + 1;
}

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
  const most = wrapRows(term.cols);
  let first = y;
  while (first > 0 && y - first < most && buf.getLine(first)?.isWrapped) {
    first -= 1;
  }
  let last = y;
  while (
    last + 1 < buf.length &&
    last - y < most &&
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
      const written = cell.getChars();
      // The last cell stays empty when the next character is too wide for it.
      if (!written && x === n - 1 && r < last && buf.getLine(r + 1)?.getCell(0)?.getWidth() === 2) {
        continue;
      }
      const chars = written || " ";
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

/** A host without what makes no other site of it. */
function siteOf(host: string): string {
  return host.replace(/^www\./, "").replace(/\.$/, "");
}

/** The addresses a reader sees in `text`, with the host each one names. */
function shownAddresses(text: string): Array<{ start: number; end: number; host: string }> {
  const out = findLinks(text).map(({ start, end, url }) => ({
    start,
    end,
    host: new URL(url).hostname,
  }));
  const complete = [...out];
  for (const match of text.matchAll(WITHOUT_SCHEME)) {
    const written = trimUrl(match[2]);
    const host = webAddress(`https://${written}`)?.hostname;
    if (!host || siteOf(host).indexOf(".") === -1) continue;
    const start = match.index + match[1].length;
    // In the path of another address it names no host.
    if (complete.some((other) => other.start <= start && start < other.end)) continue;
    out.push({ start, end: start + written.length, host });
  }
  return out;
}

/**
 * The host of an address that stands in the text of a hyperlink, when it is
 * another one than `host`, where the link leads.
 */
export function otherHostShown(
  term: XTerm,
  range: CellRange,
  host: string,
): string | undefined {
  const logical = readLogicalLine(term, range.start.y - 1);
  if (!logical) return undefined;
  const cell = (row: number, col: number): number => row * term.cols + col;
  const first = cell(range.start.y - 1, range.start.x - 1);
  const last = cell(range.end.y - 1, range.end.x - 1);
  const at = (offset: number): number => cell(logical.rows[offset], logical.cols[offset]);
  return shownAddresses(logical.text).find(
    (shown) =>
      at(shown.start) <= last &&
      at(shown.end - 1) >= first &&
      siteOf(shown.host) !== siteOf(host),
  )?.host;
}
