// The commands that were run from one session's prompt box, for the app to
// suggest again.
//
// Only the user's own Enter puts one in, and it is the line as the box showed
// it. What a program prints never gets here, whether it looks like a prompt, a
// command line or a mark of the shell.
//
// They are kept in memory and nowhere else, for as long as the session's
// terminal is there: a command line can hold a password.

import type { Terminal } from "@xterm/xterm";
import { displaySafe } from "../pure/displaySafe";
import { asTyped } from "./lineText";

const MAX_COMMANDS = 500;
/** More than this is a script, and as a suggestion it would fill the box. */
const MAX_LENGTH = 1000;

export class CommandHistory {
  /** The latest comes last, and each command once. */
  private all: readonly string[] = [];
  /**
   * The shell of this session suggests commands itself. Two suggestions would
   * take turns behind the line, and the shell knows more of them.
   */
  shellSuggests = false;

  get commands(): readonly string[] {
    return this.all;
  }

  /**
   * Keeps `line`, which the user has just run. Returns what takes it back: it
   * can turn out not to have been a whole command.
   */
  note(line: string): () => void {
    const before = this.all;
    const command = line.trimEnd();
    if (!isKept(command)) return () => undefined;
    const others = before.filter((other) => other !== command);
    const noted = [...others, command].slice(-MAX_COMMANDS);
    this.all = noted;
    return () => {
      if (this.all === noted) this.all = before;
    };
  }
}

/**
 * Whether `command` may be suggested. One behind a blank is not: that is how
 * shells are told to keep a command out of their history. Nor is one that
 * would not be seen as it is, or that goes on in the next line.
 */
function isKept(command: string): boolean {
  return (
    command.length <= MAX_LENGTH &&
    !/^\s|\\$/.test(command) &&
    asTyped(command) !== null &&
    displaySafe(command, Infinity) === command
  );
}

const histories = new WeakMap<Terminal, CommandHistory>();

/** The commands run in the session that `terminal` shows. They go when it does. */
export function historyOf(terminal: Terminal): CommandHistory {
  let history = histories.get(terminal);
  if (!history) histories.set(terminal, (history = new CommandHistory()));
  return history;
}
