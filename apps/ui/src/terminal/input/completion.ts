// What the shell's own completion has to choose from, as the shell tells it.
//
// The app never completes anything itself. It asks the shell, shows a list of
// what comes back, and says which entry was chosen: the shell puts that on the
// line, with its quotes and whatever belongs behind it.
//
// The names in an answer were chosen by somebody else, a file's by whoever made
// the file. They may hold anything, so they are drawn only after they went
// through `displaySafe`, and none of them is ever typed.
//
// Pure.

import { displaySafe } from "../pure/displaySafe";
import type { LineAt } from "./lineModel";
import { decoded } from "./reportText";

export interface Candidate {
  /** Its plain name. A directory ends in `/`. */
  shown: string;
  /** How the shell writes it on the line. */
  written: string;
  /** What the completion says about it. */
  about: string;
  /** Its kind, in the words of zsh's completion system. */
  tag: string;
}

/** What the shell says when it was asked to complete its line, or to take one of the candidates. */
export interface Answer {
  /** How many candidates there are. With one or none, there is nothing to choose. */
  total: number;
  /** The line as it is now. */
  at: LineAt;
  /** Where in it the word begins that is completed. */
  start: number;
  /** The first of the candidates. The shell does not send more than it is sensible to look through. */
  candidates: readonly Candidate[];
}

const FIELDS = 4;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

/** Reads the body of a line report. Null when it is none of these, or not one that can be read. */
export function parseAnswer(body: string): Answer | null {
  const [kind, ...fields] = body.split(";");
  if (kind !== "C" || fields.length < 5 || (fields.length - 5) % FIELDS !== 0) return null;
  const numbers = fields.slice(0, 4).map((field) => (/^\d{1,9}$/.test(field) ? Number(field) : -1));
  const [total, first, end, stands] = numbers;
  const [text, ...told] = fields.slice(4).map(decoded);
  // The shell counts characters, and a string has its units.
  const characters = [...text];
  const unit = (count: number) => characters.slice(0, count).join("").length;
  if (Math.min(...numbers) < 0 || Math.max(end, stands) > characters.length) return null;
  if (first > Math.min(end, stands)) return null;
  const candidates: Candidate[] = [];
  for (let i = 0; i < told.length; i += FIELDS) {
    const [shown, word, about, tag] = told.slice(i, i + FIELDS);
    candidates.push({ shown, written: word || shown, about, tag });
  }
  if (candidates.length > total) return null;
  return { total, at: { text, caret: unit(stands) }, start: unit(first), candidates };
}

/** The shell left the line alone because it is too long to be told. */
export function tooLong({ total, at }: Answer, line: LineAt): boolean {
  return total === 0 && at.text === "" && line.text !== "";
}

/**
 * The terminal shows the line as it is: nothing in it is drawn as something
 * else. `told`: the shell tells the line, and the ends of its lines and its tabs
 * are known from that.
 */
export function isPlain({ at }: Answer, told = false): boolean {
  return !CONTROL.test(told ? at.text.replace(/[\n\t]/g, " ") : at.text);
}

export function isDirectory({ shown }: Candidate): boolean {
  return shown.endsWith("/");
}

/** Where `wanted` stands in another answer, or -1. */
export function indexOf(wanted: Candidate, { candidates }: Answer): number {
  const same = candidates.findIndex(
    ({ shown, written, tag }) =>
      shown === wanted.shown && written === wanted.written && tag === wanted.tag,
  );
  return same >= 0 ? same : candidates.findIndex(({ shown }) => shown === wanted.shown);
}

/** The shell has put `wanted` on the line: nothing else was left to choose from. */
export function tookOnly(wanted: Candidate, { total, at, start }: Answer): boolean {
  const name = wanted.written.replace(/\/$/, "");
  return total === 1 && at.text.slice(start, at.caret).includes(name);
}

/** A candidate that fits what is typed, and how much of its name that is. */
export interface Match {
  candidate: Candidate;
  /** Which one of the answer it is. */
  index: number;
  typed: number;
}

/** What makes a shell end a word or take it for something else, unless it is quoted. */
const QUOTED = /[\s\\'"`$&|;<>()]/;

/**
 * The candidates that still fit when the line has become `line`, in their
 * order, and of those that put the same text on it only one. Null when it is
 * not the line of the answer with more of the word typed into it: then the
 * answer says nothing about it.
 */
export function narrowed(answer: Answer, line: LineAt): Match[] | null {
  const { at, start, candidates } = answer;
  const front = at.text.slice(0, at.caret);
  const behind = at.text.slice(at.caret).trimEnd();
  const rest = line.text.slice(line.caret).trimEnd();
  if (line.caret < at.caret || !line.text.startsWith(front) || rest !== behind) return null;
  const typed = line.text.slice(at.caret, line.caret);
  const { stem, fold, within } = stemOf(front.slice(start), candidates);
  const query = folded(stem + typed, fold);
  const matches: Match[] = [];
  candidates.forEach((candidate, index) => {
    const { shown, written } = candidate;
    if (within) {
      const has = [shown, written].some((name) => folded(name, fold).includes(query));
      if (has) matches.push({ candidate, index, typed: 0 });
      return;
    }
    const plain = folded(shown, fold).startsWith(query) && !QUOTED.test(typed);
    if (plain) matches.push({ candidate, index, typed: query.length });
    else if (folded(written, fold).startsWith(query)) matches.push({ candidate, index, typed: 0 });
  });
  return once(matches);
}

/**
 * The same without those that write what one in front of them does: a branch is
 * one of the repository and one of those visited last. What the shell says
 * about either of them stays.
 */
function once(matches: readonly Match[]): Match[] {
  const rows = new Map<string, Match>();
  for (const match of matches) {
    const { written, about } = match.candidate;
    const row = rows.get(written);
    if (!row) rows.set(written, match);
    else if (row.candidate.about === "" && about !== "") {
      rows.set(written, { ...row, candidate: { ...row.candidate, about } });
    }
  }
  return [...rows.values()];
}

/** Longer than any name is. */
const STEM_MAX = 255;
/** The end of a word, up to what stands between the parts of a path or of an option. */
const LAST_PART = /[^/=:,'"\s\\]*$/;

interface Stem {
  stem: string;
  fold: boolean;
  within: boolean;
}

/**
 * The end of `word` that the names begin with. In front of it may stand a path
 * or the name of an option, which the candidates are told without. `fold`: the
 * shell takes small letters for capital ones. `within`: it was set up to look
 * inside the names as well, and they do not all begin that way.
 */
function stemOf(word: string, candidates: readonly Candidate[]): Stem {
  for (let from = Math.max(0, word.length - STEM_MAX); from < word.length; from += 1) {
    const stem = word.slice(from);
    const all = (fold: boolean) =>
      candidates.every(
        ({ shown, written }) =>
          folded(shown, fold).startsWith(folded(stem, fold)) ||
          folded(written, fold).startsWith(folded(stem, fold)),
      );
    if (all(false)) return { stem, fold: false, within: false };
    if (all(true)) return { stem, fold: true, within: false };
  }
  const part = LAST_PART.exec(word.slice(-STEM_MAX))?.[0] ?? "";
  for (const fold of part === "" ? [] : [false, true]) {
    const inside = ({ shown }: Candidate) => folded(shown, fold).includes(folded(part, fold));
    if (candidates.every(inside)) return { stem: part, fold, within: true };
  }
  return { stem: "", fold: false, within: false };
}

/** Small letters, where that does not move what is behind them. */
function folded(text: string, fold: boolean): string {
  const small = fold ? text.toLowerCase() : text;
  return small.length === text.length ? small : text;
}

/** One row of the list, as it is drawn and as it is read out. Safe to draw. */
export interface ChoiceRow {
  /** The name, with the part that is typed already apart from the rest. */
  typed: string;
  name: string;
  about: string;
  /** The kind, at the first of several that are of it and stand together. */
  group: string;
  /** A group begins here, and there is one above it. */
  apart: boolean;
  spoken: string;
}

const NAME_MAX = 120;
const ABOUT_MAX = 256;
const GROUP_MAX = 40;

/**
 * Whether the kinds can be told apart by a line and a word: each stands
 * together, and has more than one row of its own. git sorts its commands by
 * name, whatever their kind, and the list would be all lines and words.
 */
function inGroups(candidates: readonly Candidate[]): boolean {
  const kinds = new Set(candidates.map(({ tag }) => tag)).size;
  const begins = candidates.filter(({ tag }, index) => index === 0 || candidates[index - 1].tag !== tag);
  return kinds > 1 && begins.length === kinds && candidates.length >= 2 * kinds;
}

export function rowsOf(matches: readonly Match[], answer: Answer): ChoiceRow[] {
  // One kind says nothing that the line does not say.
  const several = new Set(answer.candidates.map(({ tag }) => tag)).size > 1;
  const groups = inGroups(answer.candidates);
  return matches.map(({ candidate, typed }, index) => {
    const { shown, tag } = candidate;
    const begins = groups && (index === 0 || matches[index - 1].candidate.tag !== tag);
    const kind = several ? displaySafe(tag.replaceAll("-", " "), GROUP_MAX) : "";
    const front = displaySafe(shown.slice(0, typed), NAME_MAX);
    const rest = shown.slice(typed);
    const name = rest === "" ? "" : displaySafe(rest, Math.max(1, NAME_MAX - front.length));
    const about = displaySafe(candidate.about, ABOUT_MAX);
    return {
      typed: front,
      name,
      about,
      group: begins ? kind : "",
      apart: begins && index > 0,
      spoken: [front + name, about, kind].filter(Boolean).join(", "),
    };
  });
}

/** What stands below a list that has not all there is. */
export function moreText({ total, candidates }: Answer): string {
  const more = total - candidates.length;
  return more > 0 ? `${more.toLocaleString("en-US")} more. Type to narrow the list.` : "";
}

/**
 * The same once something was typed. The shell has not said which of the others
 * fit, so it can be asked again. `line`: as it is now.
 */
export function lookFurther(answer: Answer, line: LineAt): string {
  const { at, total, candidates } = answer;
  const typed = line.text.slice(at.caret, line.caret);
  if (total <= candidates.length || typed === "" || QUOTED.test(typed)) return "";
  if (!narrowed(answer, line)) return "";
  const word = displaySafe(line.text.slice(answer.start, line.caret), GROUP_MAX);
  return `Look for more that begin with ${word}`;
}

