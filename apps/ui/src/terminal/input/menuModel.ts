// What the menu above the prompt box lists, and what a key does in it.
//
// The keyboard stays in the box while a menu is open. What is typed goes to the
// shell as always, and the menu follows the line. It keeps only the keys that
// are about the list: up, down, Enter and Escape, and in the list of what the
// shell can complete Tab, Home, End and the right arrow as well.
//
// Pure.

import { holdsControls, labelOf } from "../blockModel";
import type { PastCommand } from "./history";
import type { KeyAction } from "./keymap";
import { takenBy } from "./suggest";

/** More than this is no beginning of a command that somebody looks for, and the shell does not read it. */
const LONGEST_QUERY = 100;

/** A part of a text, from the first number up to the second. */
export type Span = readonly [number, number];

/**
 * Where `query` is found in `text`. A small letter stands for a capital one as
 * well. When it is not there in one piece, its characters may be spread over
 * the text, in order. Null when it is not there at all.
 */
export function findIn(text: string, query: string): { spans: Span[]; spread: boolean } | null {
  if (query === "") return { spans: [], spread: false };
  const fold = query === query.toLowerCase();
  // The characters that get longer as small ones would move what is behind them.
  const within = fold && text.toLowerCase().length === text.length ? text.toLowerCase() : text;
  const at = within.indexOf(query);
  if (at >= 0) return { spans: [[at, at + query.length]], spread: false };
  const spans: [number, number][] = [];
  let from = 0;
  for (const char of query) {
    if (char === " ") continue;
    const next = within.indexOf(char, from);
    if (next < 0) return null;
    const last = spans[spans.length - 1];
    if (last?.[1] === next) last[1] = next + char.length;
    else spans.push([next, next + char.length]);
    from = next + char.length;
  }
  return { spans, spread: true };
}

/** The commands that have `line` in them. Those with all of it in one piece come first. */
export function narrow(past: readonly PastCommand[], line: string): readonly PastCommand[] {
  const query = line.trim();
  if (query === "") return past;
  const whole: PastCommand[] = [];
  const spread: PastCommand[] = [];
  for (const command of past) {
    const found = findIn(command.text, query);
    if (found) (found.spread ? spread : whole).push(command);
  }
  return [...whole, ...spread];
}

/**
 * The rows for `line`: what ran in this tab, and then what the shell has in its
 * history besides.
 */
export function listed(
  past: readonly PastCommand[],
  older: readonly PastCommand[],
  line: string,
): readonly PastCommand[] {
  const here = new Set(past.map(({ text }) => text));
  const others = older.filter(({ text }) => !here.has(text));
  return [...narrow(past, line), ...narrow(others, line)];
}

/**
 * The list once the shell has told `told` for it. The shell finds only what has
 * the whole of the text in it. What is there already stays, and may be found by
 * its letters; and the chosen command stays the chosen one, unless it is the
 * first row that is.
 */
export function withOlder(
  menu: { past: readonly PastCommand[]; older: readonly PastCommand[]; line: string; row: number },
  told: readonly PastCommand[],
): { older: readonly PastCommand[]; row: number } {
  const { past, line, row } = menu;
  const texts = new Set(told.map(({ text }) => text));
  const older = [...told, ...menu.older.filter(({ text }) => !texts.has(text))];
  const chosen = listed(past, menu.older, line)[row]?.text;
  const there = row === 0 ? 0 : listed(past, older, line).findIndex(({ text }) => text === chosen);
  return { older, row: Math.max(0, there) };
}

/**
 * What to ask the shell's history for when the list is narrowed to `line`.
 * Null when what it has told for `asked` is all there is for this as well, or
 * it cannot be asked for that.
 */
export function wantedOf(
  line: string,
  asked: { query: string; more: boolean } | null,
): string | null {
  const query = line.trim();
  if (query.length > LONGEST_QUERY || holdsControls(query) || /[\n\t]/.test(query)) return null;
  return asked && (asked.query === query || (!asked.more && query.includes(asked.query)))
    ? null
    : query;
}

/** One row of the menu, as it is drawn and as it is read out. */
export interface PastRow {
  command: PastCommand;
  /** The first line of it, safe to draw, and where in that the query stands. */
  text: string;
  spans: readonly Span[];
  /** "2 more lines", "exit 1", "5m ago": what there is to say about it. */
  more: string;
  exit: string;
  age: string;
  /** All of that in words. */
  spoken: string;
}

export function rowOf(command: PastCommand, line: string, now: number): PastRow {
  const { text, moreLines } = labelOf(command.text);
  const { status, exitCode, at } = command;
  const more = moreLines > 0 ? `${moreLines} more ${moreLines === 1 ? "line" : "lines"}` : "";
  const exit = status === "failed" ? `exit ${exitCode}` : status === "stopped" ? "stopped" : "";
  const age = at === null ? "" : ageOf(now - at);
  const ended = {
    ok: "succeeded",
    failed: `failed with exit status ${exitCode}`,
    stopped: "stopped with Ctrl+C",
    unknown: "ended, exit status not known",
    older: "from the shell's history",
  }[status];
  return {
    command,
    text,
    spans: findIn(text, line.trim())?.spans ?? [],
    more,
    exit,
    age,
    spoken: [text, more, ended, age].filter(Boolean).join(", "),
  };
}

/** How long ago something was, in one unit. */
export function ageOf(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

export type MenuStep =
  /** Another row is chosen. */
  | { kind: "choose"; row: number }
  /** The chosen row is taken. */
  | { kind: "take" }
  /** The menu goes, and nothing else happens. */
  | { kind: "close" }
  /** The key is not for the menu. It goes where it always goes. `leaves`: the menu goes as well. */
  | { kind: "pass"; leaves: boolean };

const UP: ReadonlySet<string> = new Set(["\x1b[A", "\x1bOA", "\x10"]);
const DOWN: ReadonlySet<string> = new Set(["\x1b[B", "\x1bOB", "\x0e"]);
/** Control+C, and the keys that begin the shell's own search. */
const LEAVE: ReadonlySet<string> = new Set(["\x03", "\x12", "\x13"]);
/** Rows that Page Up and Page Down go by. */
const PAGE = 7;

/**
 * What the key behind `action` does while a menu of `rows` rows is open with
 * `row` chosen. No row is chosen when that is -1.
 */
export function menuStep(action: KeyAction, row: number, rows: number): MenuStep {
  const choose = (to: number): MenuStep => ({
    kind: "choose",
    row: Math.max(Math.min(0, rows - 1), Math.min(rows - 1, to)),
  });
  switch (action.kind) {
    case "submit":
      return { kind: "take" };
    case "history":
      return { kind: "close" };
    case "scroll":
      return choose(row + PAGE * action.pages);
    case "send":
      if (action.bytes === "\x1b") return { kind: "close" };
      if (UP.has(action.bytes)) return choose(row - 1);
      if (DOWN.has(action.bytes)) return choose(row + 1);
      return { kind: "pass", leaves: LEAVE.has(action.bytes) };
    default:
      return { kind: "pass", leaves: false };
  }
}

/** What a key does in the list of what the shell can complete. */
export type ChoiceStep =
  | MenuStep
  /** The chosen row is taken, and what is in it is shown next. */
  | { kind: "enter" };

/**
 * See `menuStep`. Any key that can change the line otherwise than by typing
 * closes this list. `unseen`: a suggestion behind the line, which is not shown
 * while the list is open. A key that would take it only closes the list then.
 */
export function choiceStep(
  action: KeyAction,
  row: number,
  rows: number,
  unseen = "",
): ChoiceStep {
  const step = stepIn(action, row, rows);
  const takes = step.kind === "pass" && step.leaves && takenBy(action, unseen) !== "";
  return takes ? { kind: "close" } : step;
}

function stepIn(action: KeyAction, row: number, rows: number): ChoiceStep {
  if (action.kind === "goTo" && action.bytes !== null) {
    return { kind: "choose", row: action.end === "start" ? 0 : rows - 1 };
  }
  if (action.kind === "goTo" || action.kind === "deleteTo") return { kind: "pass", leaves: true };
  if (action.kind === "send") {
    switch (action.bytes) {
      case "\t":
        return { kind: "choose", row: (row + 1) % rows };
      case "\x1b[Z":
        return { kind: "choose", row: (row + rows - 1) % rows };
      case "\x1b[C":
      case "\x1bOC":
        return { kind: "enter" };
      case "\x7f":
        return { kind: "pass", leaves: false };
    }
  }
  const step = menuStep(action, row, rows);
  return step.kind === "pass" ? { ...step, leaves: action.kind === "send" } : step;
}

/**
 * The key that has taken something from a menu, until it is let go. What was
 * taken is on the line then, and an Enter that is held for a moment is no second
 * one: it runs nothing and answers no question.
 */
export class TakingKey {
  private down: string | null = null;

  /** `key`, which is down now, has taken something. */
  took(key = "Enter"): void {
    this.down = key;
  }

  /** Whether `event`, the next one of the keyboard, is only that key being held. */
  holds(event: Pick<KeyboardEvent, "type" | "key" | "repeat">): boolean {
    if (event.type !== "keydown" || event.key !== this.down || !event.repeat) this.down = null;
    return this.down !== null;
  }
}
