// What the app suggests behind the line, and the keys that take it over.
//
// A suggestion is only shown. It is no part of the line, and the shell hears
// nothing of it until it is taken. Then it goes to the shell as typed text.
//
// Pure.

import type { KeyAction } from "./keymap";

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
    const command = commands[i];
    if (command.length <= line.length || !command.startsWith(line)) continue;
    const rest = command.slice(line.length);
    if (!CONTINUES.test(rest)) return rest;
  }
  return "";
}

/** Keys that go to the right by a character, and Control+E. The end of the line has no use for them. */
const TAKE_ALL: ReadonlySet<string> = new Set(["\x1b[C", "\x1bOC", "\x05", "\x06"]);
const TAKE_WORD = "\x1bf";

/**
 * The part of `suggestion` that the key behind `action` takes over, when it is
 * pressed at the end of the line. Empty when the key is not for that.
 */
export function takenBy(action: KeyAction, suggestion: string): string {
  if (action.kind === "goTo") return action.end === "end" ? suggestion : "";
  if (action.kind !== "send") return "";
  if (action.bytes === TAKE_WORD) return /^ *[^ ]*/.exec(suggestion)?.[0] ?? "";
  return TAKE_ALL.has(action.bytes) ? suggestion : "";
}
