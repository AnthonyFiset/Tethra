// What a shell tells of a line that only it can know: the names in it that are
// no command, and what its own history has.
//
// All of it was chosen by somebody else, like the rest of what a shell says. It
// is drawn only after `displaySafe`, and a command of the history reaches the
// line the way that any text does: nothing in it runs.
//
// Pure.

import { holdsControls } from "../blockModel";
import { tokenize } from "./highlight";
import type { PastCommand } from "./history";
import { decoded } from "./reportText";

/** What the shell has said about the line, at the prompt it has shown last. */
export interface ShellKnows {
  /** The names in it that the shell would not find a command for. */
  unknown: ReadonlySet<string>;
  /** The newest command of its history that goes on from the line, or from what the line was. */
  command: string;
  /** A long history was not looked through to its end for that. The shell can be asked to. */
  further: boolean;
}

/** What it says of a line that it has said nothing of. */
export const KNOWS_NOTHING: ShellKnows = { unknown: new Set(), command: "", further: false };

/** Reads a report `U;…` or `S;…`. Null when it is neither. */
export function learned(before: ShellKnows, body: string): ShellKnows | null {
  const fields = body.split(";").slice(1);
  if (body.startsWith("U;")) {
    return { ...before, unknown: new Set(fields.map(decoded).filter((name) => name !== "")) };
  }
  if (!body.startsWith("S;")) return null;
  const command = decoded(fields[0]);
  return command === ""
    ? { ...before, further: true }
    : { ...before, command, further: false };
}

/** Commands of the shell's history that have something in them, the latest first. */
export interface OlderCommands {
  /** What they were asked for with. */
  number: number;
  /** There are more than these. */
  more: boolean;
  commands: readonly PastCommand[];
}

/** Reads a report `H;…`. Null when it is none, or cannot be read. */
export function parseOlder(body: string): OlderCommands | null {
  const [kind, number, more, ...commands] = body.split(";");
  if (kind !== "H" || !/^\d{1,9}$/.test(number ?? "") || !/^[01]$/.test(more ?? "")) return null;
  const told = commands
    .map(decoded)
    // What it would look like on the line is not what it is, or it asks to be left alone.
    .filter((text) => /^\S/.test(text) && !holdsControls(text));
  return {
    number: Number(number),
    more: more === "1",
    commands: told.map((text) => ({ text, status: "older", exitCode: null, at: null })),
  };
}

/**
 * Where in `text` the names begin that stand for a command and that the shell
 * does not know. `rests`: nobody has typed for a moment. Before that, a name at
 * the end of the line may go on, and nothing is said of it.
 *
 * The shell has named them, and this finds the places: what it takes for the
 * name of a command and what is drawn as one has to be the same.
 */
export function unknownAt(
  text: string,
  unknown: ReadonlySet<string>,
  rests: boolean,
): readonly number[] {
  if (unknown.size === 0) return [];
  const places: number[] = [];
  const given = new Set<string>();
  for (const { start, end, kind } of tokenize(text)) {
    const word = text.slice(start, end);
    // A part of a longer word, or one that a command in front was given too:
    // that may be what makes it a command.
    const whole = !/\S/.test(text[start - 1] ?? " ") || /[;&|({]/.test(text[start - 1]);
    const ends = end === text.length ? rests : /[\s;&|)<>]/.test(text[end]);
    if (kind !== "command") given.add(word);
    else if (whole && ends && unknown.has(word) && !given.has(word)) places.push(start);
  }
  return places;
}
