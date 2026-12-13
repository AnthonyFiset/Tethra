// The commands that were run in one session, for the app to offer again.
//
// There are two lists. What is suggested behind the line comes from `commands`:
// only the user's own Enter puts one in, and it is the line as the box showed
// it. The history menu shows `past`: the commands as the shell has reported
// them when they ended, with how that went. A report counts only from a shell
// that has proven who it is. What a program prints gets into neither, whether
// it looks like a prompt, a command line or a mark of the shell.
//
// They are kept in memory and nowhere else, for as long as the session's
// terminal is there: a command line can hold a password.

import type { Terminal } from "@xterm/xterm";
import type { BlockChromeEntry } from "../blocks";
import { holdsControls } from "../blockModel";
import { displaySafe } from "../pure/displaySafe";
import { asTyped } from "./lineText";

const MAX_COMMANDS = 500;
/** More than this is a script, and as a suggestion it would fill the box. */
const MAX_LENGTH = 1000;
/** The menu shows only the beginning, so there is room for more. */
const MAX_PAST_LENGTH = 20_000;

/** A command that has ended. */
export interface PastCommand {
  text: string;
  /** "unknown": the shell did not say. */
  status: "ok" | "failed" | "stopped" | "unknown";
  exitCode: number | null;
  /** When it was run, in ms since the epoch. Null when that is not known. */
  at: number | null;
}

/** What is read of a block. */
export type EndedBlock = Pick<
  BlockChromeEntry,
  "id" | "entry" | "running" | "verified" | "commandText" | "incomplete" | "status" | "exitCode"
> & { meta: Pick<BlockChromeEntry["meta"], "startedAt" | "endedAt"> };

export class CommandHistory {
  /** The latest comes last, and each command once. */
  private all: readonly string[] = [];
  private ended: readonly PastCommand[] = [];
  /** The newest block that was taken in. */
  private newest = "";
  /**
   * The shell of this session suggests commands itself. Two suggestions would
   * take turns behind the line, and the shell knows more of them.
   */
  shellSuggests = false;

  get commands(): readonly string[] {
    return this.all;
  }

  /** The commands the shell has reported, the latest first and each once, with how its last run went. */
  get past(): readonly PastCommand[] {
    return this.ended;
  }

  /**
   * Takes in what has ended since the last time. `blocks`: all the session has,
   * the latest last. A block goes when its rows do, and what it ran stays here.
   */
  follow(blocks: readonly EndedBlock[]): void {
    const found: PastCommand[] = [];
    let newest = "";
    for (let i = blocks.length - 1; i >= 0 && blocks[i].id !== this.newest; i -= 1) {
      const block = blocks[i];
      if (block.entry !== "command" || block.running || !block.verified) continue;
      // Its text may still be on its way.
      if (block.commandText === "") continue;
      newest ||= block.id;
      if (isPast(block)) found.push(pastOf(block));
    }
    if (newest === "") return;
    this.newest = newest;
    const once = new Map<string, PastCommand>();
    for (const command of [...found, ...this.ended]) {
      if (!once.has(command.text)) once.set(command.text, command);
    }
    this.ended = [...once.values()].slice(0, MAX_COMMANDS);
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

/**
 * Whether the menu may offer what `block` ran. Not when the shell has reported a
 * part of it, or the blank at its end is lost that belongs to it, when a
 * character in it cannot be put into a line, and, again, when it stands behind a
 * blank.
 */
function isPast({ commandText, incomplete }: EndedBlock): boolean {
  return (
    !incomplete &&
    !openAtEnd(withoutBlanks(commandText)) &&
    commandText.length <= MAX_PAST_LENGTH &&
    /^\S/.test(commandText) &&
    !holdsControls(commandText)
  );
}

function pastOf({ commandText, status, exitCode, meta }: EndedBlock): PastCommand {
  return {
    text: withoutBlanks(commandText),
    status: status === "ok" || status === "failed" || status === "stopped" ? status : "unknown",
    exitCode,
    at: meta.startedAt ?? meta.endedAt ?? null,
  };
}

/** The last character of it is a backslash that takes the next one as it is. */
function openAtEnd(command: string): boolean {
  return (/\\*$/.exec(command)?.[0].length ?? 0) % 2 === 1;
}

/** `command` without the blanks at its end. One behind a backslash is a part of it. */
function withoutBlanks(command: string): string {
  const trimmed = command.trimEnd();
  return openAtEnd(trimmed) ? command.slice(0, trimmed.length + 1) : trimmed;
}

const histories = new WeakMap<Terminal, CommandHistory>();

/** The commands run in the session that `terminal` shows. They go when it does. */
export function historyOf(terminal: Terminal): CommandHistory {
  let history = histories.get(terminal);
  if (!history) histories.set(terminal, (history = new CommandHistory()));
  return history;
}
