// What the prompt box knows of the line the shell is editing.
//
// The shell has the line and the terminal shows it, so the box shows what the
// terminal shows. A key and its echo can be a long way apart, though. What is
// typed, deleted or passed with an arrow is therefore shown at once, as a guess
// that the terminal confirms or corrects. The terminal is always right: a guess
// is dropped, what it shows never.
//
// A guess is made only where the outcome is certain, and so is the name that
// a command's block gets from the box. Two things must not happen:
//
// - What is typed after Enter goes to the command that is starting, and may be
//   a password. It is not shown, and it names nothing.
// - A line the box is not sure of names no command. It may be a search, a
//   picker's input, or a line the shell has changed and not drawn yet. The
//   block tracker then reads the name off the screen.
//
// Pure: it is told what was typed and what the terminal shows.

import {
  EMPTY_LINE,
  editedAt,
  lineEnd,
  lineStart,
  plainBefore,
  plainBehind,
  shows,
  typedAt,
  verticalAt,
  type LineAt,
} from "./lineModel";

/**
 * How long the terminal may contradict the guesses. Shells and tmux redraw a
 * row piece by piece, and text in the middle of it with the cursor elsewhere.
 */
const REDRAWN_MS = 50;
/** The longest time that characters are shown which the terminal does not. */
const SILENCE_MS = 10_000;
/** The least time a key has to show what it does, when the shell is known to be quick. */
const LEAST_PATIENCE_MS = 500;
/**
 * A key that does something else than was guessed this often in a row has
 * another use in this shell. Once can be a redraw that took its time.
 */
const TIMES_ASTRAY = 2;
/** How long a key that changes nothing holds back the guesses behind it. */
const SETTLED_MS = 300;
/** After this long without an answer, a key has changed nothing, and an Enter has gone astray. */
const UNANSWERED_MS = 2000;
/** How late a start mark may be before its command is taken to run. */
const PRESUMED_MS = 250;
/** How many Enters in a row may go without any answer before none is expected any more. */
const UNANSWERED_ENTERS = 2;
/** How often typed text may be answered without appearing before the line counts as unreadable. */
const UNREADABLE_MISSES = 3;

/** How long the terminal has to look the same before it is clear what an Enter did. */
const CLEAR_AFTER_MS = {
  /** A new prompt without a command: the line was empty, or not worth running. */
  prompt: 100,
  /** The cursor waits behind something on a later row: the command goes on there. */
  continued: 100,
  /** The cursor is back on the line: a menu took the Enter, or the line was only expanded. */
  kept: 150,
} as const;

const CTRL_C = "\x03";
const CTRL_K = "\x0b";
const CTRL_R = "\x12";
const CTRL_S = "\x13";
const CTRL_U = "\x15";
const ESCAPE = "\x1b";
const DELETE = "\x1b[3~";
const UPWARDS: ReadonlySet<string> = new Set(["\x1b[A", "\x1bOA"]);
const DOWNWARDS: ReadonlySet<string> = new Set(["\x1b[B", "\x1bOB"]);
/** A line break, taken as it is. See the keymap. */
const LINE_BREAK = "\x16\n";

/**
 * Keys that begin a history search. Option+N and Option+P do in bash, which
 * then asks for the text of the search. In zsh they only fetch a line.
 */
const BEGIN_SEARCH: ReadonlySet<string> = new Set([CTRL_R, CTRL_S, "\x1bn", "\x1bp"]);

/** Keys that are part of a search that has begun. Every other key ends it. */
const SEARCH_KEYS: ReadonlySet<string> = new Set([
  "\b",
  "\x0c", // Control+L
  "\x11", // Control+Q
  "\x16", // Control+V
  "\x17", // Control+W
  "\x19", // Control+Y
  "\x7f",
  "\x1b\x7f",
  "\x16\n",
]);

/** Keys that find nothing to do on an empty line. */
const LEAVE_EMPTY: ReadonlySet<string> = new Set([
  "\x01", // Control+A
  "\x02", // Control+B
  "\x05", // Control+E
  "\x06", // Control+F
  "\x07", // Control+G
  "\b",
  "\x0b", // Control+K
  "\x0c", // Control+L
  CTRL_U,
  "\x17", // Control+W
  ESCAPE,
  "\x7f",
  "\x1b\x7f",
  "\x1b\b",
  "\x1bb",
  "\x1bd",
  "\x1bf",
  "\x1b[C",
  "\x1b[D",
  "\x1b[F",
  "\x1b[H",
  "\x1bOC",
  "\x1bOD",
  "\x1bOF",
  "\x1bOH",
  "\x1b[3~",
  // By words, for a shell with the keys of vi.
  "\x1b[1;3C",
  "\x1b[1;3D",
  "\x1b[3;3~",
  "\x1b[7703~",
]);

/** Keys that leave the cursor at the end of the line if it was there. */
const STAY_AT_END: ReadonlySet<string> = new Set(["\t", "\x0b", "\x0c", CTRL_U, "\x17", "\x16\n"]);

/** Keys that do nothing but move the cursor to the left. */
const MOVE_LEFT: ReadonlySet<string> = new Set([
  "\x01", // Control+A
  "\x02", // Control+B
  "\x1b[D",
  "\x1bOD",
  "\x1b[H",
  "\x1bOH",
  "\x1bb",
  "\x1b[1;3D",
]);

/** What is known of the shell that reads a key. */
export interface KeySense {
  column?: number | null;
  vi?: boolean;
  breaks?: boolean;
}

/**
 * What a key makes of the line. Null when that is not certain. At the end of
 * the line the keys that go right take over what the shell suggests there.
 *
 * A text of several lines is one that zsh has told, so here the keys do what
 * they do in zsh. `column`: the one that the arrows up and down go by, if that
 * is known. `vi`: an arrow to the side stays on its line. `breaks`: the
 * key for a line break makes one.
 */
export function outcomeOfKey(
  bytes: string,
  at: LineAt,
  { column = null, vi = false, breaks = false }: KeySense = {},
): LineAt | null {
  const { text, caret } = at;
  const start = lineStart(text, caret);
  const end = lineEnd(text, caret);
  if (UPWARDS.has(bytes) || DOWNWARDS.has(bytes)) {
    return column === null ? null : verticalAt(at, DOWNWARDS.has(bytes), column);
  }
  switch (bytes) {
    case LINE_BREAK:
      return breaks ? typedAt(at, "\n") : null;
    case "\x02":
    case "\x1b[D":
    case "\x1bOD": {
      if (caret === 0 || (vi && caret === start)) return at;
      const passed = plainBefore(at);
      return passed === null ? null : { text, caret: caret - passed.length };
    }
    case "\x06":
    case "\x1b[C":
    case "\x1bOC": {
      if (vi && caret === end && end < text.length) return at;
      const passed = plainBehind(at);
      return passed === null ? null : { text, caret: caret + passed.length };
    }
    case DELETE: {
      const gone = plainBehind(at);
      return gone === null ? null : editedAt(at, { start: caret, end: caret + gone.length, text: "" });
    }
    // At an end of a line zsh goes on to the next one.
    case "\x01":
      return caret === start && start > 0 ? null : { text, caret: start };
    case "\x05":
      return caret < end ? { text, caret: end } : null;
    case CTRL_K:
      return caret === end && end < text.length
        ? null
        : editedAt(at, { start: caret, end, text: "" });
    case CTRL_U:
      // In bash what stands behind the cursor stays, in zsh it goes too.
      return caret === text.length && start === 0 ? EMPTY_LINE : null;
    default:
      return null;
  }
}

function between(least: number, value: number, most: number): number {
  return Math.min(most, Math.max(least, value));
}

/** What the terminal shows after an Enter. */
export interface AfterEnter {
  /** The shell has reported the start or the end of a command since. */
  ran: boolean;
  /** The shell has reported a prompt since. */
  prompted: boolean;
  /** The terminal has been written to since. */
  wrote: boolean;
  /**
   * How far below the Enter's row the cursor stands. Rows the line wraps onto
   * do not count. Negative above it.
   */
  rowsBelow: number;
  /** The cursor's column, from 0. */
  column: number;
  /** The line on the cursor's row, as `read` would get it. */
  line: string | null;
}

type Outcome = keyof typeof CLEAR_AFTER_MS;

interface Guess extends LineAt {
  at: number;
  /** The key it was made for. None for characters and Backspace. */
  key?: string;
}

interface Entered {
  at: number;
  /** What the box showed, and goes on showing. */
  shown: LineAt;
  /** What the terminal shows while it still echoes what was typed before the Enter. */
  echoes: readonly (string | null)[];
  outcome: Outcome | null;
  /** When the terminal began to look like `outcome`. */
  since: number;
}

export class PromptLine {
  /** The line as the terminal showed it last, with the blanks that were typed at its end. */
  private seen: LineAt = EMPTY_LINE;
  /** What the shell suggests behind the line, as it was shown last. */
  private suggested = "";
  /** The line as it was when all of it was in view and known to be the user's. */
  private whole = "";
  private readable = false;
  /** What the line becomes with each key that is on its way, in order. */
  private guesses: Guess[] = [];
  /** The guesses from before a key that has no certain outcome. Their echo comes before its answer. */
  private echoes: LineAt[] = [];
  /** How long the echoes are waited for. Shorter once something came in that was none of them. */
  private echoMs = UNANSWERED_MS;
  /** Since when the terminal has contradicted the guesses. */
  private contradicted: number | null = null;
  /** Keys that did something else than was guessed, and how often in a row. */
  private readonly astray = new Map<string, number>();
  /** How long the shell takes to answer a key, at the slowest. 0 while that is not known. */
  private slowest = 0;
  /** Keys whose effect on the line is not known yet, and when the last one was sent. */
  private awaited = 0;
  private awaitedAt = 0;
  /**
   * The column that the arrows up and down go by: that of the cursor when the
   * first of them was pressed. `undefined` when the last key was another one,
   * and null when it was not known where the cursor was.
   */
  private column: number | null | undefined = undefined;
  /** The shell tells its line while that has several, and this is what it has told last. */
  private hasTold = false;
  /** When it has told the same line once more. */
  private unmoved = -Infinity;
  /** The shell uses the keys of vi, and breaks lines where it is asked to. See `outcomeOfKey`. */
  vi = false;
  breaks = false;
  /** Since the line was seen last, the cursor has gone to the left and nothing else was done. */
  private onlyLeft = true;

  private searching = false;
  /** Letters may be commands: the line editor can be in vi mode. */
  private blind = false;
  /** The cursor may have been moved into the line. */
  private moved = false;
  /** This is a further line of a command that was begun on an earlier one. */
  private continued = false;
  /** This prompt's command has been given its name. */
  private named = false;
  private nextName = "";

  private entered: Entered | null = null;
  private unansweredEnters = 0;
  private running = false;

  /** Something was sent to a line that cannot be read. */
  private sent = false;
  /** Keys that typed something since the terminal was last written to. */
  private unechoed = 0;
  private misses = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** What the box shows, and where in it the shell's cursor stands. */
  get shown(): LineAt {
    const { text, caret } = this.entered ? this.entered.shown : this.expected;
    return { text, caret };
  }

  /** What the shell suggests behind the line. No part of it. */
  get suggestion(): string {
    if (!this.editing) return "";
    const { text } = this.expected;
    const ahead = this.seen.text + this.suggested;
    if (text === this.seen.text) return this.suggested;
    return this.suggested !== "" && text.startsWith(this.seen.text) && ahead.startsWith(text)
      ? ahead.slice(text.length)
      : "";
  }

  /** What the line may look like on the terminal by now, the latest first. */
  get candidates(): readonly string[] {
    const { entered, guesses, echoes, seen, whole } = this;
    const sent = entered ? [...entered.echoes, entered.shown.text] : [];
    const texts = [...sent, ...echoes.map((at) => at.text), ...guesses.map((at) => at.text)];
    return [...texts.filter((text) => text !== null).reverse(), seen.text, whole];
  }

  /** An Enter was sent, and what it did is not clear yet. */
  get waiting(): boolean {
    return this.entered !== null;
  }

  /** The name for the command that starts next. Empty when the box has none. */
  get name(): string {
    return this.nextName;
  }

  /**
   * The command taken to be running although its start mark has not arrived:
   * the way to the host is long. Empty when there is none, and on a further
   * line of a command, which seldom is the last one.
   */
  get presumed(): string {
    const { entered } = this;
    if (!entered || entered.outcome || this.continued) return "";
    return this.now() - entered.at >= PRESUMED_MS ? this.nextName : "";
  }

  /** The line is empty, and what is typed now is its beginning. */
  get empty(): boolean {
    if (!this.readable) return !this.sent;
    return (
      this.editing &&
      !this.searching &&
      !this.continued &&
      !this.awaits(UNANSWERED_MS) &&
      this.own === ""
    );
  }

  /** Keys do to the line what is expected of them, once those on their way are done. */
  get reachable(): boolean {
    return this.editing && !this.searching && !this.blind && this.endsHere;
  }

  /**
   * The next key does to the line what is expected of it: the keyboard is on
   * the line, and no key is on its way whose effect is not known.
   */
  get known(): boolean {
    return this.reachable && !this.awaits(SETTLED_MS);
  }

  /** The same, and the terminal shows everything that was typed so far. */
  get settled(): boolean {
    return this.known && this.guesses.length === 0;
  }

  /**
   * What is shown is the line: nothing contradicts it, and no key is on its
   * way that could make another one of it. Not so on a further line of a
   * command, where it is only a part of that.
   */
  get certain(): boolean {
    return this.reachable && !this.continued && !this.doubted && !this.awaits(UNANSWERED_MS);
  }

  /** The shell is asked for a command from its history, and what is typed is what to look for. */
  get searches(): boolean {
    return this.searching;
  }

  /** What is typed now is a further line of a command. */
  get goesOn(): boolean {
    return this.continued;
  }

  /** Letters may be commands: the line editor can be in vi mode. */
  get mayObey(): boolean {
    return this.blind;
  }

  /** As far as is known, the key does in this shell what it does in others. */
  trusts(bytes: string): boolean {
    return (this.astray.get(bytes) ?? 0) < TIMES_ASTRAY;
  }

  /** The terminal contradicts what is guessed. Until it is looked at again, nobody knows who is right. */
  get doubted(): boolean {
    return this.contradicted !== null;
  }

  /**
   * The shell answered what was typed again and again, and the line stayed
   * empty. It has another chance once it shows something, and after the next
   * command.
   */
  get unreadable(): boolean {
    return this.misses >= UNREADABLE_MISSES;
  }

  /**
   * The terminal shows `line`, with the cursor in front of `behind`. Null when
   * the line cannot be told from the rest of the screen. `wrote`: something
   * was written to the terminal since the last read. `faint`: how much of
   * `behind`, at its end, is drawn the way shells draw a suggestion. `alike`:
   * `behind` begins right at the cursor and looks like the text in front of it.
   */
  read(line: string | null, behind = "", wrote = true, faint = 0, alike = false): void {
    if (this.running) return;
    this.hasTold = false;
    if (line) this.misses = 0;
    else if (wrote && this.unechoed >= 2 && this.expected.text.trim() !== "") this.misses += 1;
    if (wrote) this.unechoed = 0;
    this.readable = line !== null && !this.unreadable;
    if (line === null || this.unreadable) {
      this.forgetKeys();
      this.seen = EMPTY_LINE;
      this.suggested = "";
      return;
    }

    const full = { text: line, caret: inFrontOf(line, behind).length };
    const untouched = this.guesses.length === 0 && !this.awaits(UNANSWERED_MS);
    // The shell draws a line anew when the terminal's width changes, and the
    // cursor is seen at the end of what is there so far. Then it goes back
    // into the line.
    const plain = line.slice(0, line.length - faint);
    if (untouched && full.caret < plain.length && plain === this.whole) this.moved = true;
    // The shell has put the closing bracket behind the cursor, or draws the
    // line anew with the cursor in it. No suggestion looks like what was typed.
    const inside = alike && faint === 0 && !this.moved;
    const suggested = inside ? "" : this.suggestedIn(full, faint);
    const now = { text: line.slice(0, line.length - suggested.length), caret: full.caret };
    // With a suggestion behind it, the end of the line is in plain sight.
    const exact = suggested !== "";
    this.suggested = suggested;
    const { text: was, caret: stood } = this.seen;

    if (shows(now, this.seen, exact)) {
      this.contradicted = null;
      // What was typed and deleted again may have come and gone unseen.
      if (wrote) this.echoMs = SETTLED_MS;
      const last = this.guesses[this.guesses.length - 1];
      if (last && shows(now, last, exact) && this.now() - last.at >= SETTLED_MS) {
        this.seen = { text: last.text, caret: last.caret };
        this.guesses = [];
      }
      this.remember(untouched);
      this.giveUpOnGuesses(wrote);
      this.settle();
      return;
    }
    const guess = this.guesses.findIndex((g) => shows(now, g, exact) || this.isInFront(now, g));
    if (guess >= 0) {
      const { text, caret, key, at } = this.guesses[guess];
      this.slowest = Math.max(this.now() - at, this.slowest * 0.8);
      if (key !== undefined) this.astray.delete(key);
      this.guesses.splice(0, guess + 1);
      // The shell takes its keys in order, so it is done with those before too.
      this.awaited = 0;
      this.seen = shows(now, { text, caret }, exact) ? { text, caret } : now;
    } else if (this.guesses.length > 0 && !this.contradictedFor(REDRAWN_MS)) {
      this.contradicted ??= this.now();
      return;
    } else {
      const { key } = this.guesses[0] ?? {};
      if (key !== undefined) this.wentAstray(key);
      this.guesses = [];
      const echo = this.echoes.findIndex((e) => shows(now, e, exact));
      if (echo >= 0) {
        this.echoes.splice(0, echo + 1);
        this.echoMs = UNANSWERED_MS;
      } else {
        this.answer();
      }
      this.seen = now;
    }
    // The line ended at the cursor, and is the same with the cursor further in
    // front. The terminal may come to show that without a key: tmux draws the
    // row anew and puts the cursor back afterwards.
    const { text, caret } = this.seen;
    if (text === was && stood === was.length && caret < stood) this.moved = true;
    if (inside && caret < text.length) this.moved = true;
    this.remember(untouched);
    this.contradicted = null;
    this.settle();
  }

  /** Characters were typed. */
  type(text: string): void {
    this.sent = true;
    this.column = undefined;
    if (!this.editing) return;
    this.unechoed += 1;
    this.onlyLeft = false;
    if (this.known) this.guess(typedAt(this.expected, text));
    else this.await();
  }

  /** Backspace. */
  erase(): void {
    this.column = undefined;
    if (!this.editing) return;
    const at = this.expected;
    if (at.text === "" && !this.searching) return;
    this.onlyLeft = false;
    const gone = this.known ? plainBefore(at) : null;
    // In vi mode it may stop where the typing began.
    if (gone === null || (gone === "\n" && this.vi)) {
      if (at.caret > 0 || !this.known) this.await();
      return;
    }
    const { caret } = at;
    this.guess(editedAt(at, { start: caret - gone.length, end: caret, text: "" }));
  }

  /**
   * Any other key, by the bytes it sent. Enter has its own function.
   * `elsewhere`: something else than the line is to read it.
   */
  key(bytes: string, elsewhere = false): void {
    if (bytes === CTRL_C) this.sent = false;
    else if (!LEAVE_EMPTY.has(bytes)) this.sent = true;
    if (!this.editing) return;

    this.unechoed = 0;
    this.misses = 0;
    const at = this.expected;
    const empty = at.text === "";
    if (bytes === CTRL_C) {
      // The shell drops the line and draws a prompt.
      this.beginPrompt();
      if (!empty) this.await();
      return;
    }
    if (BEGIN_SEARCH.has(bytes)) this.searching = true;
    else if (!SEARCH_KEYS.has(bytes)) this.searching = false;
    if (bytes === ESCAPE && !elsewhere) this.blind = true;
    if (!UPWARDS.has(bytes) && !DOWNWARDS.has(bytes)) this.column = undefined;
    else if (this.column === undefined) this.column = this.known ? columnOf(at) : null;
    if (empty && !this.searching && LEAVE_EMPTY.has(bytes)) return;
    const next = this.known && this.trusts(bytes) ? this.outcome(bytes, at) : null;
    if (!MOVE_LEFT.has(bytes)) this.onlyLeft = false;
    if (!STAY_AT_END.has(bytes)) this.moved = true;
    if (!next) this.await();
    else if (next.caret !== at.caret || next.text !== at.text) this.guess(next, bytes);
  }

  /**
   * Enter. Returns the name for the command's block, or null when the box has
   * none to give.
   *
   * `marks`: the shell reports its prompts and commands, and is at a prompt.
   * `whole`: the terminal shows the line in full, and nothing below it.
   * Otherwise only a part of the line is known, or a menu is open and the
   * Enter may be for that.
   */
  enter(marks: boolean, whole: boolean): string | null {
    this.sent = false;
    if (!this.editing) return null;
    const now = this.now();
    const shown = this.expected;
    const known =
      whole &&
      !this.searching &&
      // In vi mode these ask for the text of a search.
      !(this.blind && /^[/?]/.test(shown.text)) &&
      this.contradicted === null &&
      !this.awaits(UNANSWERED_MS) &&
      // Typed text that does not appear was not typed into the line.
      !(this.guesses.length > 0 && now - this.guesses[0].at >= UNANSWERED_MS) &&
      // Not every shell cuts off what these two do.
      !this.guesses.some(({ key }) => key === CTRL_K || key === DELETE);
    const typed = known ? this.own.trim() : "";
    this.searching = false;
    if (known && typed === "" && !this.continued) {
      this.beginPrompt();
      return null;
    }
    if (!this.continued) this.nextName = typed;

    if (marks && this.unansweredEnters < UNANSWERED_ENTERS) {
      const echoes = this.guesses.map((guess) => guess.text);
      this.entered = {
        at: now,
        shown,
        echoes: echoes.length > 0 ? [this.seen.text, ...echoes] : echoes,
        outcome: null,
        since: now,
      };
      this.forgetKeys();
    } else {
      // Nothing will tell who has the keyboard from here on.
      this.blind = true;
      this.await();
    }
    if (typed === "" || this.named || this.continued) return null;
    this.named = true;
    return typed;
  }

  /**
   * Finds out what the last Enter did from what the terminal shows now.
   * Returns after how many milliseconds it has to look again, whatever happens
   * until then, or null when there is nothing left to find out.
   */
  look(after: AfterEnter): number | null {
    const { entered } = this;
    if (!entered) return null;
    if (after.ran) {
      this.beginPrompt();
      return null;
    }
    const now = this.now();
    const outcome = outcomeOf(after, entered);
    if (outcome !== entered.outcome) {
      entered.outcome = outcome;
      entered.since = now;
    }
    const left = outcome ? entered.since + CLEAR_AFTER_MS[outcome] - now : Infinity;
    const patience = entered.at + UNANSWERED_MS - now;
    if (left > 0 && patience > 0) {
      const presumed = entered.at + PRESUMED_MS - now;
      return Math.min(left, patience, presumed > 0 ? presumed : Infinity);
    }

    if (left > 0) this.unansweredEnters += 1;
    else this.unansweredEnters = 0;
    if (left <= 0 && outcome === "prompt") {
      this.beginPrompt();
      return null;
    }
    this.entered = null;
    this.seen = { text: after.line ?? "", caret: after.line?.length ?? 0 };
    this.suggested = "";
    if (left <= 0 && outcome === "continued") {
      this.continued = true;
      return null;
    }
    // The line is still there, so it has not run. Or its command has started
    // without a mark and has the keyboard, so nothing is guessed from here on.
    this.blind = true;
    if (left <= 0) this.nextName = "";
    return null;
  }

  /**
   * The shell has said what its line is, and that all keys so far are done. The
   * terminal may come to show it a moment later.
   */
  told(at: LineAt): void {
    if (!this.editing) return;
    this.forgetKeys();
    this.moved = at.caret < at.text.length;
    if (shows(this.seen, at)) this.seen = { text: at.text, caret: at.caret };
    else this.guess(at);
  }

  /**
   * The same, and it goes on saying so at each change: the terminal does not
   * count until the line can be read there again. `suggestion`: what the shell
   * suggests behind it. `obeys`: letters are commands. `fresh`: it has said it
   * just now, and not before the last read.
   */
  tells(at: LineAt, suggestion: string, obeys: boolean, fresh: boolean): void {
    if (this.running || this.entered) return;
    this.readable = true;
    this.misses = this.unechoed = 0;
    this.contradicted = null;
    this.suggested = suggestion;
    this.whole = at.text;
    const same = (other: LineAt) => other.text === at.text && other.caret === at.caret;
    if (!fresh && this.hasTold) {
      this.giveUpOnGuesses(false);
      this.settle();
      return;
    }
    this.hasTold = true;
    this.blind = obeys;
    const [first] = this.guesses;
    const guess = this.guesses.findIndex(same);
    if (guess >= 0) {
      const { key, at: since } = this.guesses[guess];
      this.slowest = Math.max(this.now() - since, this.slowest * 0.8);
      if (key !== undefined) this.astray.delete(key);
      this.guesses.splice(0, guess + 1);
      this.awaited = 0;
    } else if (first && first.key === undefined && isPartOf(at, first)) {
      // The shell has drawn the line when it had read a part of the text.
    } else if (same(this.seen)) {
      // It has read something, and that has changed nothing: a key without a
      // use, or several that undo each other.
      this.unmoved = this.now();
    } else {
      if (first?.key !== undefined) this.wentAstray(first.key);
      this.guesses = [];
      const echo = this.echoes.findIndex(same);
      if (echo >= 0) this.echoes.splice(0, echo + 1);
      else this.answer();
    }
    this.seen = { text: at.text, caret: at.caret };
    this.moved = at.caret < at.text.length;
    this.settle();
  }

  /** The shell has reported something: it does answer. */
  marked(): void {
    this.unansweredEnters = 0;
  }

  /** Whether a program has the keyboard. When that changes, nothing from before is kept. */
  program(runs: boolean): void {
    if (runs === this.running) return;
    this.beginPrompt();
    this.seen = EMPTY_LINE;
    this.suggested = "";
    this.running = runs;
  }

  private outcome(bytes: string, at: LineAt): LineAt | null {
    return outcomeOfKey(bytes, at, { ...this.senses, column: this.column });
  }

  /** The same for keys that the shell gets later. */
  get senses(): KeySense {
    const { vi, breaks } = this;
    return { vi, breaks };
  }

  /** What is typed now goes into the line, and the line can be read. */
  private get editing(): boolean {
    return !this.running && !this.entered && this.readable;
  }

  /** The line with everything typed so far, whether the terminal shows it yet or not. */
  private get expected(): LineAt {
    if (this.guesses.length > 0) return this.guesses[this.guesses.length - 1];
    if (this.echoes.length > 0 && this.awaits(this.echoMs)) {
      return this.echoes[this.echoes.length - 1];
    }
    return this.seen;
  }

  /**
   * The part of the line that the user wrote. With the cursor at the end of
   * that, whatever stands behind the cursor is the shell's: a suggestion, or a
   * prompt at the right edge.
   */
  private get own(): string {
    const { text, caret } = this.expected;
    return this.endsHere ? text : text.slice(0, caret);
  }

  /** The line ends where the box thinks, and not where something of the shell's begins. */
  private get endsHere(): boolean {
    const { text, caret } = this.expected;
    return this.moved || this.guesses.length > 0 || caret === text.length;
  }

  /**
   * What of `full`, the line and all that stands behind it, the shell only
   * suggests. Its colour tells, unless the user's own text is in that colour:
   * a comment, with the cursor in front of it. And what comes up behind a
   * cursor that stands at the end of the line is no part of the line, unless it
   * was a moment ago: then only the cursor has moved.
   */
  private suggestedIn(full: LineAt, faint: number): string {
    const { text, caret } = full;
    if (caret === text.length) return "";
    const behind = text.slice(caret);
    const own = [this.seen, ...this.guesses];
    if (!this.moved) {
      if (faint === 0 && text === this.seen.text) return "";
      const atEnd = own.some((at) => at.text !== "" && this.isInFront(full, at));
      return atEnd ? behind : text.slice(text.length - faint);
    }
    if (this.onlyLeft && shows(full, { text: this.seen.text, caret })) return "";
    if (this.guesses.some((at) => shows(full, at))) return "";
    const before = this.seen.text + this.suggested;
    if (this.suggested !== "" && text === before) return this.suggested;
    const tail = text.slice(text.length - faint);
    // The line has changed in front of a comment, which was in it before.
    return this.suggested === "" && this.seen.text.endsWith(tail) ? "" : tail;
  }

  /** `line`, with the cursor at its end, is what stands in front of the cursor. */
  private isInFront(shown: LineAt, line: LineAt): boolean {
    return (
      !this.moved &&
      line.caret === line.text.length &&
      shown.caret === line.caret &&
      shown.text.startsWith(line.text)
    );
  }

  /** A key sent less than `ms` ago has not been answered. */
  private awaits(ms: number): boolean {
    return this.awaited > 0 && this.now() - this.awaitedAt < ms;
  }

  /**
   * Lets go of what was guessed when the terminal does not come to show it. A
   * key may do nothing here. Characters are kept much longer while the terminal
   * is silent: the way to the host may have got long, and they would seem to be
   * lost. But what it shows well after they were typed, and without them, is
   * the line.
   */
  private giveUpOnGuesses(wrote: boolean): void {
    const [first] = this.guesses;
    if (!first) return;
    const { key, at } = first;
    const { slowest } = this;
    let patience = UNANSWERED_MS;
    if ((key !== undefined || this.unmoved > at) && slowest > 0) patience = between(LEAST_PATIENCE_MS, 4 * slowest, UNANSWERED_MS);
    if (key === undefined && !wrote) {
      patience = slowest > 0 ? between(UNANSWERED_MS, 20 * slowest, SILENCE_MS) : SILENCE_MS;
    }
    if (this.now() - at < patience) return;
    if (key !== undefined) this.wentAstray(key);
    this.guesses = [];
  }

  private wentAstray(key: string): void {
    this.astray.set(key, (this.astray.get(key) ?? 0) + 1);
  }

  private contradictedFor(ms: number): boolean {
    return this.contradicted !== null && this.now() - this.contradicted >= ms;
  }

  private guess({ text, caret }: LineAt, key?: string): void {
    this.guesses.push({ text, caret, at: this.now(), key });
  }

  /** A key was sent, and only the terminal can tell what it makes of the line. */
  private await(): void {
    if (!this.awaits(UNANSWERED_MS)) {
      this.echoes = [];
      this.awaited = 0;
    }
    this.echoes.push(...this.guesses);
    this.echoMs = UNANSWERED_MS;
    this.guesses = [];
    this.contradicted = null;
    this.awaited += 1;
    this.awaitedAt = this.now();
  }

  /** The line changed in a way no guess explains: the oldest key awaited did that. */
  private answer(): void {
    this.echoes = [];
    if (this.awaited > 0) this.awaited -= 1;
  }

  /**
   * Keeps the line for `read`. `untouched`: no key was on its way. Something
   * else that shows up then is what has been drawn of the line so far.
   */
  private remember(untouched: boolean): void {
    if (untouched && this.whole !== "") return;
    const { text } = this.seen;
    this.whole = this.moved || this.seen.caret === text.length ? text : "";
  }

  /** The terminal shows the line, and nothing is on its way that could change it. */
  private settle(): void {
    if (this.guesses.length > 0 || this.awaits(UNANSWERED_MS)) return;
    this.onlyLeft = true;
    if (this.seen.caret === this.seen.text.length) this.moved = false;
  }

  private forgetKeys(): void {
    this.guesses = [];
    this.echoes = [];
    this.contradicted = null;
    this.awaited = 0;
    this.onlyLeft = true;
  }

  /** The line ahead is a new one. What the terminal shows is left for the next read. */
  private beginPrompt(): void {
    this.forgetKeys();
    this.entered = null;
    this.searching = false;
    this.blind = false;
    this.moved = false;
    this.continued = false;
    this.named = false;
    this.hasTold = false;
    this.column = undefined;
    this.nextName = "";
    this.whole = "";
    this.unechoed = 0;
    this.misses = 0;
  }
}

/** In characters, as a shell counts. */
const columnOf = ({ text, caret }: LineAt): number =>
  [...text.slice(lineStart(text, caret), caret)].length;

/** `line` is what `guess` was while not all of the text in front of its cursor had been read. */
function isPartOf(line: LineAt, guess: LineAt): boolean {
  return (
    line.caret < guess.caret &&
    guess.text.startsWith(line.text.slice(0, line.caret)) &&
    guess.text.slice(guess.caret) === line.text.slice(line.caret)
  );
}

function inFrontOf(line: string, behind: string): string {
  return line.endsWith(behind) ? line.slice(0, line.length - behind.length) : line;
}

/** What the Enter has done, by the looks of it. Null while nothing tells. */
function outcomeOf(after: AfterEnter, entered: Entered): Outcome | null {
  if (after.prompted) return "prompt";
  // The line break comes first, and the command's start mark behind it.
  if (after.rowsBelow > 0) return after.column > 0 ? "continued" : null;
  return after.wrote && !entered.echoes.includes(after.line) ? "kept" : null;
}
