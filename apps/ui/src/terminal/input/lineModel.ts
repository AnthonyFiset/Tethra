// A line and the cursor in it, and how far a key goes.
//
// The box places the shell's cursor with the arrow keys and deletes with
// Backspace, because every shell has bound those, in every editing mode. How
// far one of them goes is the shell's business: over a letter it is one
// character, but shells do not agree on accents of their own, flags and skin
// tones. And what the terminal shows need not be what the line holds. A tab is
// drawn as blanks, a control character as two letters, and one that cannot be
// shown as its number in angle brackets.
//
// So a stretch of text has the number of keys it takes only if nothing in it
// is of that kind. Otherwise there is a number that is certain not to be too
// many, and whoever sends the keys looks where they have led.
//
// Offsets are offsets in a string. Pure.

import { edited, type LineEdit } from "./lineText";

export interface LineAt {
  readonly text: string;
  /** Where the cursor stands in `text`. */
  readonly caret: number;
}

/**
 * A column at the end of a row that is not known to belong to the line. The
 * terminal leaves it empty when a character that is two columns wide does not
 * fit there, and a blank that was typed looks no different.
 */
export interface Gap {
  /** Where in the line that blank would stand. */
  at: number;
  /** It would be behind the cursor. */
  behind: boolean;
}

export const EMPTY_LINE: LineAt = { text: "", caret: 0 };

/** `at` after `text` was typed at the cursor. */
export function typedAt(at: LineAt, text: string): LineAt {
  const { caret } = at;
  return { text: edited(at.text, { start: caret, end: caret, text }), caret: caret + text.length };
}

/** Where in `text` the line begins that `offset` is in. */
export const lineStart = (text: string, offset: number): number =>
  offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;

/** And where it ends: in front of its line end, or at the end of `text`. */
export function lineEnd(text: string, offset: number): number {
  const end = text.indexOf("\n", offset);
  return end < 0 ? text.length : end;
}

/**
 * `at` with the cursor one line up or down. It goes to `column`, counted in
 * characters, or to the end of a shorter line. Null when there is no such line.
 */
export function verticalAt({ text, caret }: LineAt, down: boolean, column: number): LineAt | null {
  const start = lineStart(text, caret);
  const end = lineEnd(text, caret);
  if (down ? end === text.length : start === 0) return null;
  const to = down ? end + 1 : lineStart(text, start - 1);
  const line = [...text.slice(to, lineEnd(text, to))];
  return { text, caret: to + line.slice(0, column).join("").length };
}

/** `at` after `edit`, with the cursor behind the new text. */
export function editedAt(at: LineAt, edit: LineEdit): LineAt {
  return { text: edited(at.text, edit), caret: edit.start + edit.text.length };
}

/**
 * Whether the terminal, which shows `shown`, can be showing `line`. Blanks at
 * the end of the line, behind the cursor, look like nothing at all, so they do
 * not count unless `exact`: then something stands behind the line and tells
 * where it ends.
 */
export function shows(shown: LineAt, line: LineAt, exact = false): boolean {
  if (shown.caret !== line.caret) return false;
  if (shown.text === line.text) return true;
  if (exact || shown.text.slice(0, shown.caret) !== line.text.slice(0, line.caret)) return false;
  return shown.text.slice(shown.caret).trimEnd() === line.text.slice(line.caret).trimEnd();
}

/**
 * A character that an arrow passes, and Backspace deletes, by itself and as a
 * whole, in every shell. Marks that join the letter before them, the halves of
 * a flag, skin tones and what joins two emoji into one are none. Line ends and
 * tabs are only in a line that the shell has told: the terminal shows blanks.
 */
const BY_ITSELF =
  /^(?![\p{Emoji_Modifier}\p{Regional_Indicator}ᅠ-ᇿힰ-퟿])[\p{L}\p{N}\p{P}\p{S} \t\n]$/u;

const clusters = new Intl.Segmenter("en", { granularity: "grapheme" });

/** The character in front of the cursor, if it is one that goes by itself. */
export function plainBefore(at: LineAt): string | null {
  const found = characterBeside(at, true);
  return found !== null && BY_ITSELF.test(found) ? found : null;
}

/** The same for the character behind the cursor. */
export function plainBehind(at: LineAt): string | null {
  const found = characterBeside(at, false);
  return found !== null && BY_ITSELF.test(found) ? found : null;
}

/**
 * All that stands in front of the cursor, or behind it, and that a person takes
 * for one character. WebKit cannot be asked what begins at `caret`: for one of
 * two units it returns the one in front as well.
 */
export function characterBeside(at: LineAt, before: boolean): string | null {
  const { text, caret } = at;
  if (before) {
    const found = caret > 0 ? clusters.segment(text).containing(caret - 1) : undefined;
    return found && found.index + found.segment.length === caret ? found.segment : null;
  }
  if (caret > 0 && characterBeside(at, true) === null) return null;
  const [first] = clusters.segment(text.slice(caret));
  return first?.segment ?? null;
}

/**
 * Where the terminal may show one character of the line as several: a tab as up
 * to eight blanks, a control character as `^A`, one without a shape as `<200b>`,
 * and a byte that is no character in the shell's locale as `\303`.
 */
const DRAWN_AS_SEVERAL = / {2,}|\^[@-_?]|<[0-9a-fA-F]{2,8}>|\\[0-7]{3}/g;

export interface Steps {
  /** It takes this many keys, or more. */
  least: number;
  /** It takes exactly `least`. */
  exact: boolean;
}

/** How often an arrow or Backspace is pressed to get over `text` from `start` to `end`. */
export function steps(text: string, start: number, end: number): Steps {
  if (start >= end) return { least: 0, exact: true };
  let least = 0;
  let exact = true;
  for (const { segment, index } of clusters.segment(text)) {
    if (index + segment.length <= start) continue;
    if (index >= end) break;
    least += 1;
    // One that only a part of is wanted is passed as a whole, or not.
    exact &&= index >= start && index + segment.length <= end && BY_ITSELF.test(segment);
  }
  for (const { 0: drawn, index } of text.matchAll(DRAWN_AS_SEVERAL)) {
    const from = Math.max(index, start);
    const to = Math.min(index + drawn.length, end);
    if (from >= to) continue;
    exact = false;
    least -= to - from - (drawn[0] === " " ? Math.ceil((to - from) / 8) : 1);
  }
  return { least: Math.max(1, least), exact };
}

/**
 * What the terminal shows of the line, with the blanks that one of the `known`
 * lines has at its gaps: the one that accounts for most of the text, and the
 * first of those.
 */
export function withBlanks<T extends { text: string; behind: string; gaps: readonly Gap[] }>(
  seen: T,
  known: readonly string[],
): T {
  let most = 0;
  let blanks: Gap[] = [];
  for (const line of seen.gaps.length > 0 ? known : []) {
    const fits = fit(line, seen);
    if (!fits || fits.length <= most) continue;
    most = fits.length;
    blanks = fits.blanks;
  }
  let { text, behind } = seen;
  const front = text.length - behind.length;
  for (const { at, behind: isBehind } of blanks.reverse()) {
    text = edited(text, { start: at, end: at, text: " " });
    if (isBehind) behind = edited(behind, { start: at - front, end: at - front, text: " " });
  }
  return { ...seen, text, behind };
}

/** How much of the text that is shown `line` is, and at which gaps it has a blank. */
function fit(
  line: string,
  { text, gaps }: { text: string; gaps: readonly Gap[] },
): { length: number; blanks: Gap[] } | null {
  const blanks: Gap[] = [];
  let length = 0;
  for (const ch of line.trimEnd()) {
    if (text.startsWith(ch, length)) {
      length += ch.length;
      continue;
    }
    const gap = ch === " " && gaps.find((one) => one.at === length && !blanks.includes(one));
    if (!gap) return null;
    blanks.push(gap);
  }
  return { length, blanks };
}

/**
 * Where `offset` of `before` is in `after`, if that is the same but for one
 * part. Null in that part.
 */
export function placeIn(after: string, before: string, offset: number): number | null {
  if (after.startsWith(before.slice(0, offset))) return offset;
  const behind = before.length - offset;
  return after.endsWith(before.slice(offset)) ? after.length - behind : null;
}
