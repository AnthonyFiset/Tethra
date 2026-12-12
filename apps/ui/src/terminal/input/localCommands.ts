// The commands the app carries out itself: "/clear", typed at an empty prompt.
//
// A slash also begins the path of a program, and nothing but what follows
// tells the two apart. So what is typed stays here while it can still become
// one of these commands. The character that rules that out sends all of it to
// the shell, and so does every key that only the shell has a use for. The
// shell then has the line exactly as it was typed: /usr/bin/true runs
// /usr/bin/true.
//
// Pure: the prompt box keeps the text and carries out the steps.

import type { KeyAction } from "./keymap";

export interface LocalCommand {
  /** What is typed, the slash included. */
  name: string;
  /** What it does, to be read after its name. */
  summary: string;
}

export const LOCAL_COMMANDS: readonly LocalCommand[] = [
  { name: "/clear", summary: "clears the screen and scrollback" },
];

export interface LocalMatch {
  /** The command that was typed in full. Blanks after its name change nothing. */
  whole: LocalCommand | null;
  /** Every command the text can still become, and the whole one. */
  commands: LocalCommand[];
}

export function matchLocal(
  typed: string,
  commands: readonly LocalCommand[] = LOCAL_COMMANDS,
): LocalMatch {
  const whole = commands.find((command) => command.name === typed.trimEnd()) ?? null;
  const possible = typed
    ? commands.filter((command) => command === whole || command.name.startsWith(typed))
    : [];
  return { whole, commands: possible };
}

export type LocalStep =
  /** The text stays here and now reads `typed`. */
  | { kind: "keep"; typed: string }
  /** The text is gone, and nobody gets it. */
  | { kind: "leave" }
  | { kind: "run"; command: LocalCommand }
  /** It is the shell's: `typed` goes there as typed characters, then `key` if it is not part of them. */
  | { kind: "shell"; typed: string; key: KeyAction | null };

/** What the key behind `action` does while `typed` may become one of the app's commands. */
export function localStep(
  typed: string,
  action: KeyAction,
  commands: readonly LocalCommand[] = LOCAL_COMMANDS,
): LocalStep {
  const { whole, commands: possible } = matchLocal(typed, commands);
  switch (action.kind) {
    case "text": {
      const next = typed + action.text;
      return matchLocal(next, commands).commands.length > 0
        ? { kind: "keep", typed: next }
        : { kind: "shell", typed: next, key: null };
    }
    case "submit":
      return whole ? { kind: "run", command: whole } : { kind: "shell", typed, key: action };
    case "send":
      switch (action.bytes) {
        case "\x1b":
          return { kind: "leave" };
        case "\x7f":
          return typed.length > 1 ? { kind: "keep", typed: typed.slice(0, -1) } : { kind: "leave" };
        // Deletes to the start of the line, and the line starts with the slash.
        case "\x15":
          return { kind: "leave" };
        case "\t":
          // A slash by itself is as likely the start of a path, and then Tab
          // is the shell's.
          if (whole) return { kind: "keep", typed: whole.name };
          if (possible.length === 1 && typed.length > 1) {
            return { kind: "keep", typed: possible[0].name };
          }
      }
      return { kind: "shell", typed, key: action };
    case "deleteTo":
      return action.end === "start" ? { kind: "leave" } : { kind: "keep", typed };
    default:
      return { kind: "keep", typed };
  }
}
