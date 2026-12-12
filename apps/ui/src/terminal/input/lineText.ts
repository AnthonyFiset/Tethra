// Text on its way into the shell's line, and what it takes to put it there.
//
// The box has no line of its own: the shell has it. What an input method, the
// emoji picker, dictation, the accent menu or a drop puts into the box goes to
// the shell as typed characters, and a change to a part of the line becomes
// the keys that make it.
//
// A shell acts on some characters the moment they arrive: a line break runs
// the line, a tab completes, and the other control characters are key
// bindings. A key the user pressed may send them. Text that comes from
// elsewhere may not, so nothing but `asTyped` makes text that can be typed.
//
// Pure.

import { hasControlCharacter } from "../pure/ptyText";

declare const typed: unique symbol;
/** Characters that a shell adds to its line and does nothing else with. */
export type TypedText = string & { readonly [typed]: true };

/**
 * `text` as characters that can be typed into the line. Null when there are
 * none, or when a control character is among them: such a text takes the way
 * of a paste, which cleans it and asks before anything could run.
 */
export function asTyped(text: string): TypedText | null {
  return text === "" || hasControlCharacter(text) ? null : (text as TypedText);
}

/** The part of the line from `start` up to `end` gives way to `text`. Offsets as in a string. */
export interface LineEdit {
  start: number;
  end: number;
  text: string;
}

/** What changed between two versions of a text, as one edit. Null when nothing did. */
export function editBetween(before: string, after: string): LineEdit | null {
  if (before === after) return null;
  const a = [...before];
  const b = [...after];
  let front = 0;
  while (front < a.length && front < b.length && a[front] === b[front]) front += 1;
  let back = 0;
  while (
    back < a.length - front &&
    back < b.length - front &&
    a[a.length - 1 - back] === b[b.length - 1 - back]
  ) {
    back += 1;
  }
  const start = a.slice(0, front).join("").length;
  return {
    start,
    end: start + a.slice(front, a.length - back).join("").length,
    text: b.slice(front, b.length - back).join(""),
  };
}

/** `line` after `edit`. */
export function edited(line: string, edit: LineEdit): string {
  return line.slice(0, edit.start) + edit.text + line.slice(edit.end);
}

/**
 * A character that Backspace deletes by itself and as a whole, in every
 * shell. Marks that join the letter before them, the halves of a flag, skin
 * tones and what joins two emoji into one are none: there the shells differ.
 */
const DELETED_BY_ITSELF =
  /^(?![\p{Emoji_Modifier}\p{Regional_Indicator}\u1160-\u11ff\ud7b0-\ud7ff])[\p{L}\p{N}\p{P}\p{S} ]$/u;

export interface EditKeys {
  /** How many times Backspace is pressed. */
  erase: number;
  /** What is typed after that. */
  text: string;
}

/**
 * The keys that make `edit` in a line whose caret stands at `caret`. Only what
 * is in front of the caret can be changed: it is deleted back to where the
 * change begins and typed again. Null when the keys would not be certain to
 * do exactly that, and then none may be sent.
 */
export function editKeys(line: string, caret: number, edit: LineEdit): EditKeys | null {
  if (edit.start > edit.end || edit.end > caret || caret > line.length) return null;
  const before = [...line.slice(edit.start, caret)];
  const after = [...(edit.text + line.slice(edit.end, caret))];
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same += 1;
  // A mark goes with the character it stands on.
  while (same > 0 && [before[same], after[same]].some((ch) => ch !== undefined && !DELETED_BY_ITSELF.test(ch))) {
    same -= 1;
  }
  const gone = before.slice(same);
  if (!gone.every((ch) => DELETED_BY_ITSELF.test(ch))) return null;
  return { erase: gone.length, text: after.slice(same).join("") };
}
