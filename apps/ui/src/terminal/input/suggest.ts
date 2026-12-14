// What the app suggests behind the line, and the keys that take it over.
//
// A suggestion is only shown. It is no part of the line, and the shell hears
// nothing of it until it is taken. Then it goes to the shell as typed text.
//
// Pure.

import { displaySafe } from "../pure/displaySafe";
import type { KeyAction } from "./keymap";

/** More than this is a script, and would fill the box. */
export const LONGEST = 1000;

/** One character begins too much to be a beginning. */
const LEAST = 2;

/** This belongs to the character in front of it: an accent, the colour of a hand, a joiner. */
const CONTINUES = /^[\p{M}\p{Emoji_Modifier}\u200c\u200d]/u;

/**
 * What is left of the latest of `commands` that begins with `line`. Empty when
 * there is none. `commands`: the latest comes last.
 */
export function suggest(line: string, commands: readonly string[]): string {
  if (line.length < LEAST || line.trim() === "") return "";
  for (let i = commands.length - 1; i >= 0; i -= 1) {
    const rest = restOf(commands[i], line);
    if (rest) return rest;
  }
  return "";
}

/** Whether `command` may be suggested: it is seen as it is, and is not a script. */
export function isShown(command: string): boolean {
  return command.length <= LONGEST && /^\S/.test(command) && displaySafe(command, Infinity) === command;
}

/** What `command` has behind `line`. Null when it does not go on from there. */
export function restOf(command: string, line: string): string | null {
  if (!command.startsWith(line)) return null;
  const rest = command.slice(line.length);
  return CONTINUES.test(rest) ? null : rest;
}

/**
 * How many rows the box may grow by for a suggestion. It grows over the
 * terminal, and there the shell has only the line. Its own row and the room
 * below that are behind two rows of the box, and behind more is the output of
 * the last command, which the user may be reading while they type.
 */
const MOST_ROWS = 2;
/** Characters of one unit that are drawn two columns wide, for the most part. */
const WIDE = /[\u1100-\ud7ff\uf900-\uffef]/g;

/** Whether `rest` can be shown behind `line` without hiding what the terminal shows. */
export function hasRoom(line: string, rest: string, columns: number): boolean {
  const rows = (text: string) =>
    Math.max(1, Math.ceil((text.length + (text.match(WIDE)?.length ?? 0)) / columns));
  return rows(line + rest) - rows(line) <= MOST_ROWS;
}

/** Keys that go to the right by a character, and Control+E. The end of the line has no use for them. */
const TAKE_ALL: ReadonlySet<string> = new Set(["\x1b[C", "\x1bOC", "\x05", "\x06"]);
/** Option with the right arrow, in both of its forms. */
const TAKE_WORD: ReadonlySet<string> = new Set(["\x1bf", "\x1b[1;3C"]);

/**
 * The part of `suggestion` that the key behind `action` takes over, when it is
 * pressed at the end of the line. Empty when the key is not for that.
 */
export function takenBy(action: KeyAction, suggestion: string): string {
  if (action.kind === "goTo") return action.end === "end" ? suggestion : "";
  if (action.kind !== "send") return "";
  if (TAKE_WORD.has(action.bytes)) return /^ *[^ ]*/.exec(suggestion)?.[0] ?? "";
  return TAKE_ALL.has(action.bytes) ? suggestion : "";
}
