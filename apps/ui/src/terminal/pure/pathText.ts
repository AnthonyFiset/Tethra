/**
 * File paths in terminal output: what on a line reads like one, and which line
 * of the file is meant.
 *
 * Nothing here knows whether a file is there. Every reading of a piece of text
 * is a guess to ask the file system about, the likeliest first, and a line has
 * no end of text that is no path. So there is a limit to the guesses of a line.
 */

import { findLinks, type CellRange, type LogicalLine } from "./linkText";

/** A piece of text that can name a file. */
export interface PathGuess {
  /** Where it stands in the line, the line number behind it included; end exclusive. */
  start: number;
  end: number;
  /** The path as it is to be looked up. */
  path: string;
  line?: number;
  column?: number;
}

/** The longest path that is looked up. */
export const PATH_MAX = 1024;

/** No more guesses than this for a line. */
export const GUESSES_MAX = 96;

/** The digits of a line or a column. */
const NUMBER = "(\\d{1,9})";
/** What follows a path in the output of compilers, linters and grep: `:12`, `:12:5`, `(12,5)`, `-12-`. */
const PLACES = [
  new RegExp(`^(.+?):${NUMBER}(?::${NUMBER})?(?!\\d)`),
  new RegExp(`^(.+?)\\(${NUMBER}(?:[,:]${NUMBER})?\\)`),
  new RegExp(`^(.+?)-${NUMBER}-`),
];
/** The same behind a path in quotes: `"x.py", line 12`, `'x.ts':12:5`. */
const QUOTED_PLACE = new RegExp(`^(?:, line ${NUMBER}|:${NUMBER}(?::${NUMBER})?)`);

/**
 * A word: up to white space, quotes, signs that begin or end something else,
 * lines and blocks, and the icons that file lists draw. A backslash takes the
 * next character along, as a shell writes a space in a name.
 */
const WORD = /(?:\\[^\s\u0000-\u001f]|\\ |[^\s"'`<>|\\\u0000-\u001f\u007f-\u009f─-▟-])+/gu;
const QUOTED = /(["'`])([^"'`\u0000-\u001f]{1,1024})\1/g;
/** Text that holds single spaces, between wider gaps: a name of several words in a list. */
const COLUMN =
  /[^\s\u0000-\u001f\u007f-\u009f─-▟-]+(?: [^\s\u0000-\u001f\u007f-\u009f─-▟-]+)+(?=\s\s|\s*$|\t)/g;

const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Whether a word can name something: no number, no option, no signs alone. */
function isName(word: string): boolean {
  if (word.split(" ").every((part) => /^--?[\w-]*$/.test(part))) return false;
  return /[\p{L}\p{N}_]/u.test(word) && !/^[\d.,:%+ -]+$/.test(word);
}

/** Where the text of a word begins and ends without the brackets and the stops around it. */
function trimmed(text: string): { from: number; to: number } {
  let from = 0;
  while (from < text.length && "([{,;".includes(text[from])) from += 1;
  let to = text.length;
  while (to > from) {
    const last = text[to - 1];
    const open = CLOSERS[last];
    if (open ? text.slice(from, to).includes(open) : !".,;:!?*".includes(last)) break;
    to -= 1;
  }
  return { from, to };
}

const unescaped = (word: string): string => word.replace(/\\(.)/gu, "$1");

/**
 * What in `text` from `first` to `last` (exclusive) can name a file, the
 * likeliest reading of each place first.
 */
export function guessPaths(text: string, first = 0, last = text.length): PathGuess[] {
  // What is longer than a path cannot be one, so no more than that of a long
  // line is read: a program can print one without an end.
  const base = Math.max(0, first - PATH_MAX - 16);
  const near = text.slice(base, last + PATH_MAX + 16);
  const links = near.includes("://") ? findLinks(near) : [];
  const out: PathGuess[] = [];
  const seen = new Set<string>();

  const add = (start: number, end: number, path: string, line?: string, column?: string): void => {
    if (path === "" || path.length > PATH_MAX || out.length >= GUESSES_MAX || !isName(path)) return;
    if (base + end <= first || base + start >= last) return;
    if (links.some((link) => start < link.end && link.start < end)) return;
    const key = `${start} ${end} ${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      start: base + start,
      end: base + end,
      path,
      ...(line && { line: Number(line) }),
      ...(column && { column: Number(column) }),
    });
    // git names the two sides of a change a/ and b/, with the path behind it.
    if (/^[ab]\/./.test(path)) add(start, end, path.slice(2), line, column);
  };

  for (const match of near.matchAll(QUOTED)) {
    const inner = match.index + 1;
    const path = match[2];
    const after = inner + path.length + 1;
    const place = QUOTED_PLACE.exec(near.slice(after, after + 32));
    if (place) add(inner, after + place[0].length, path, place[1] ?? place[2], place[3]);
    else if (path.includes(" ")) add(inner, inner + path.length, path);
  }

  // Not the words of it alone: "My notes.txt" is one file.
  for (const match of near.matchAll(COLUMN)) {
    // In "modified:   a b.txt" the gap has cut off what is no path.
    add(match.index, match.index + match[0].length, match[0]);
  }

  for (const match of near.matchAll(WORD)) {
    let word = match[0];
    let at = match.index;
    const readings = (): void => {
      const { from } = trimmed(word);
      for (const place of PLACES) {
        const found = place.exec(word.slice(from));
        if (!found) continue;
        const start = at + from;
        add(start, start + found[0].replace(/-$/, "").length, unescaped(found[1]), found[2], found[3]);
      }
      const { to } = trimmed(word);
      const whole = word.slice(from, to);
      add(at + from, at + to, unescaped(whole));
      // What grep found in a file, or the name of a test in it.
      const colon = whole.indexOf(":");
      if (colon > 0) add(at + from, at + from + colon, unescaped(whole.slice(0, colon)));
    };
    const scheme = /^\(*file:\/\/(?=\/)/.exec(word);
    if (scheme) {
      at += scheme[0].length;
      word = word.slice(scheme[0].length);
    }
    readings();
    // --config=path, KEY=path
    const value = /^[\w-]+=(?=.)/.exec(word);
    if (value) {
      at += value[0].length;
      word = word.slice(value[0].length);
      readings();
    }
  }
  return out;
}

/** The guesses that were right: of two in the same place, the one that came first. */
export function withoutOverlaps<T extends { start: number; end: number }>(found: readonly T[]): T[] {
  const kept: T[] = [];
  for (const each of found) {
    if (!kept.some((other) => each.start < other.end && other.start < each.end)) kept.push(each);
  }
  return kept.sort((a, b) => a.start - b.start);
}

/** The part of a logical line that stands on buffer row `row`, from 0; undefined when none does. */
export function textOnRow({ rows }: LogicalLine, row: number): { first: number; last: number } | undefined {
  const first = rows.indexOf(row);
  return first === -1 ? undefined : { first, last: rows.lastIndexOf(row) + 1 };
}

/** The cells of a piece of a logical line, as xterm.js counts them. */
export function cellsOf(logical: LogicalLine, start: number, end: number): CellRange {
  const last = end - 1;
  return {
    start: { x: logical.cols[start] + 1, y: logical.rows[start] + 1 },
    end: { x: logical.cols[last] + logical.widths[last], y: logical.rows[last] + 1 },
  };
}
