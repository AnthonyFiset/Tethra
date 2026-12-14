// What a shell says of the line at its prompt, in the reports it signs: what its
// line editor can do, and the line itself while that has several lines, a tab or
// a sign of several characters.
//
// One line can be read off the terminal. Of several it cannot be told from
// there which rows are theirs and which are a list that the shell has drawn
// under them, so for these the shell's word is all there is.
//
// No imports of the terminal's: this is for both ends of a paste as well.

import type { LineAt } from "./lineModel";
import { decoded } from "./reportText";

/** What the line editor of a shell can do at the prompt it has shown last. */
export interface ShellCan {
  /** It can be asked what there is to complete. */
  completes: boolean;
  /** It says what its line is while that is told (see below), and changes it when it is asked to. */
  tells: boolean;
  /**
   * The Escape key does something by itself, and after this many milliseconds
   * the shell does not take what comes next for a part of it. 0: it does
   * nothing. Then the shell waits for the rest of another key, however long
   * that takes, and what is typed next is lost.
   */
  escape: number;
  /** Something is bound to two of them. */
  escapes: boolean;
  /** It tells what its history has when it is asked to. */
  remembers: boolean;
  /** It has a key for doing again what was undone. */
  redoes: boolean;
  /** It tells no line, and has a key for drawing it anew. */
  redraws: boolean;
}

/**
 * A sign that is made of several characters: an emoji with a skin tone or a
 * selector, a flag, a family. tmux makes one of two cells of it, and a shell
 * adds up what its characters take. After the next key the two do not agree on
 * where anything is that stands behind it.
 */
export const hasSign = (text: string): boolean =>
  /[\u200d\ufe0f\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]/u.test(text);

/**
 * The terminal does not show what this line is: it has a line end, a tab, which
 * looks like blanks there, or such a sign. The shell tells it as long as it is
 * like that.
 */
export const isTold = (text: string): boolean => /[\n\t]/.test(text) || hasSign(text);

/** A line as the shell has told it. */
export interface ToldLine extends LineAt {
  /** What the shell suggests behind it. */
  suggestion: string;
  /** Letters are commands: the line editor is in the command mode of vi. */
  obeys: boolean;
  /** The number of the last change that the app has asked for, and the shell has read. */
  number: number;
}

/** Every session whose shell has said something at its prompt. */
const known = new Map<string, ShellCan>();

/** Null for a shell that says nothing of it: an old hook, or none. */
export function shellCan(sessionId: string): ShellCan | null {
  return known.get(sessionId) ?? null;
}

export function noteShellCan(sessionId: string, can: ShellCan | null): void {
  if (can) known.set(sessionId, can);
  else known.delete(sessionId);
}

/** Reads the body of a report `I;…`. */
export function parseCan(body: string): ShellCan {
  const fields = new Map(body.split(";").map((field) => {
    const at = field.indexOf("=");
    return at < 0 ? [field, ""] : [field.slice(0, at), field.slice(at + 1)];
  }));
  const wait = fields.get("esc") ?? "";
  return {
    completes: fields.get("c") === "1",
    tells: fields.get("l") === "1",
    escape: /^\d{1,5}$/.test(wait) ? Number(wait) : 0,
    escapes: fields.get("two") === "1",
    remembers: fields.get("h") === "1",
    redoes: fields.get("s") === "zsh",
    redraws: fields.get("s") === "bash",
  };
}

/** Anything but the two that a line can have: its ends, and tabs. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
/** Characters without a shape, but for those that make one of two others. */
const UNSEEN = /(?![\u200c\u200d])[\p{Cf}\u2028\u2029]/u;
/** England, Scotland and Wales: a flag that such characters make another one of. */
const FLAGS =
  /\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}/gu;
const isHidden = (text: string): boolean => CONTROL.test(text) || UNSEEN.test(text.replace(FLAGS, ""));

/**
 * Reads the body of a report `L;…`. "unshown": the shell does not send this
 * line, or nobody could see what is in it. Null when it cannot be read.
 */
export function parseLine(body: string): ToldLine | "unshown" | null {
  if (body === "L;-") return "unshown";
  const fields = body.split(";");
  const [kind, stands, vi] = fields;
  const number = fields[5] ?? "";
  if (kind !== "L" || fields.length !== 6 || ![stands, number].every((n) => /^\d{1,9}$/.test(n))) {
    return null;
  }
  const [text, suggestion] = fields.slice(3, 5).map(decoded);
  // The shell counts characters, and a string has its units.
  const characters = [...text];
  if (Number(stands) > characters.length) return null;
  if (isHidden(text)) return "unshown";
  return {
    text,
    caret: characters.slice(0, Number(stands)).join("").length,
    suggestion: isHidden(suggestion) ? "" : suggestion,
    obeys: vi === "1",
    number: Number(number),
  };
}

/** How many characters of the shell's `text` has up to `offset`. */
export function charactersIn(text: string, offset = text.length): number {
  let count = 0;
  for (const _ of text.slice(0, offset)) count += 1;
  return count;
}
