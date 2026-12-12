// The shell's own search in its history, as the terminal shows it.
//
// The shells draw it in two ways. bash puts it in the place of its prompt, with
// what was found behind it:
//
//   (reverse-i-search)`ec': echo one
//
// zsh leaves the line where it is, with what was found in it, and writes what
// is looked for on the row below:
//
//   dev@box:~% echo one
//   bck-i-search: ec_
//
// Only what is certain to be one of these is taken for a search. Anything else
// that a shell may show for the same key, a picker for one, is left for the
// terminal to show.

import type { Terminal } from "@xterm/xterm";
import { cursorLine, cursorRow, lastRowStarting } from "./cursorRows";
import type { SeenLine } from "./linePlace";

export interface SearchState {
  /** What is looked for. */
  query: string;
  /** The command that was found, or the line the search began on. */
  match: string;
  /** Where in it the shell's cursor stands. */
  caret: number;
  /** Nothing has all of `query` in it. `match` is what was found before. */
  failing: boolean;
  /** It goes from older commands to newer ones. */
  forward: boolean;
}

const BASH_STARTS = ["(", "(failed "].flatMap((open) =>
  ["reverse-i-search)`", "i-search)`"].map((name) => open + name),
);
const BASH_END = "': ";
const ZSH = /^(failing |invalid )?(bck|fwd)-i-search: (.*)_$/s;

/** How a search looks on the screen, wherever on a line. It is no command. */
const RAW = /\bi-search\)`|\b(?:bck|fwd)-i-search: /;

/** Whether `text`, read from the terminal, may have a search in it as the shell draws it. */
export function looksLikeSearch(text: string): boolean {
  return RAW.test(text);
}

/**
 * The search that the terminal shows, or null when it shows none that can be
 * read. `seen`: the line as it was read behind its prompt.
 */
export function readSearch(terminal: Terminal, seen: SeenLine): SearchState | null {
  for (const start of BASH_STARTS) {
    const row = lastRowStarting(terminal, start);
    const line = row === null ? null : cursorLine(terminal, row);
    if (line) return parseBashSearch(line.text, line.text.length - line.behind.length);
  }
  const { text, behind, whole, sure } = seen;
  if (text === null || !whole || !sure) return null;
  const found = parseZshSearch(underLine(terminal));
  return found && { ...found, match: text, caret: text.length - behind.length };
}

/**
 * A line that bash has put in the place of its prompt, with the cursor behind
 * `before` characters of it. What is looked for may have the characters in it
 * that end it. Then the command found tells, for it has all of that in it.
 */
export function parseBashSearch(line: string, before: number): SearchState | null {
  const start = BASH_STARTS.find((name) => line.startsWith(name));
  if (start === undefined) return null;
  const failing = start.startsWith("(failed ");
  const ways: SearchState[] = [];
  const from = start.length;
  for (let at = line.indexOf(BASH_END, from); at >= 0; at = line.indexOf(BASH_END, at + 1)) {
    const query = line.slice(from, at);
    const match = line.slice(at + BASH_END.length);
    const caret = before - at - BASH_END.length;
    if (caret < 0 || (!failing && !holds(match, query))) continue;
    ways.push({ query, match, caret, failing, forward: !start.includes("reverse") });
  }
  return ways.length === 1 ? ways[0] : null;
}

/** What zsh has written on the row below its line. */
export function parseZshSearch(row: string): Omit<SearchState, "match" | "caret"> | null {
  const [, trouble, way, query] = ZSH.exec(row.trimEnd()) ?? [];
  if (query === undefined) return null;
  return { query, failing: trouble !== undefined, forward: way === "fwd" };
}

/** Where in `match` the text stands that was looked for. The cursor is at one end of it. */
export function foundIn({ query, match, caret, failing }: SearchState): [number, number] | null {
  if (query === "" || failing) return null;
  const { length } = query;
  for (const at of [caret, caret - length]) {
    if (at >= 0 && same(match.slice(at, at + length), query)) return [at, at + length];
  }
  return null;
}

/** What stands on the screen below the cursor's line. Empty when it is more than one line. */
function underLine(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  const cursor = cursorRow(terminal);
  const rows: string[] = [];
  let y = cursor + (cursorLine(terminal, cursor)?.rows ?? 1);
  for (; y < buffer.baseY + terminal.rows; y += 1) {
    rows.push(buffer.getLine(y)?.translateToString(true) ?? "");
  }
  while (rows.length > 0 && rows[rows.length - 1].trim() === "") rows.pop();
  const full = rows.slice(0, -1).every((row) => row.length === terminal.cols);
  return full ? rows.join("") : "";
}

/** The shells take a small letter for a capital one as well, some of them. */
function same(one: string, other: string): boolean {
  return one.toLowerCase() === other.toLowerCase();
}

function holds(text: string, part: string): boolean {
  return text.toLowerCase().includes(part.toLowerCase());
}
