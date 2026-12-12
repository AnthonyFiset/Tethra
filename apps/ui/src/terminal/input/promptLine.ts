// What the prompt box knows of the line the shell is editing.
//
// The shell has the line and the terminal shows it, so the box shows what the
// terminal shows. A key and its echo can be a long way apart, though. What is
// typed at the end of the line is therefore shown at once, as a guess that the
// terminal confirms or corrects.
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
// Pure: the prompt box tells it what was typed and what the terminal shows.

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
const CTRL_R = "\x12";
const CTRL_S = "\x13";
const CTRL_U = "\x15";
const ESCAPE = "\x1b";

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
]);

/** Keys that leave the cursor at the end of the line if it was there. */
const STAY_AT_END: ReadonlySet<string> = new Set(["\t", "\x0b", "\x0c", CTRL_U, "\x17", "\x16\n"]);

/**
 * A character that Backspace deletes as one, in every shell. Accents of their
 * own, emoji, flags and skin tones do not match: there the shells differ.
 */
const DELETED_AS_ONE = /^[\p{L}\p{N}\p{P}\p{S} ]$/u;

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

interface Entered {
  at: number;
  /** What the box showed, and goes on showing. */
  shown: string;
  /** What the terminal shows while it still echoes what was typed before the Enter. */
  echoes: readonly (string | null)[];
  outcome: Outcome | null;
  /** When the terminal began to look like `outcome`. */
  since: number;
}

export class PromptLine {
  /** The line as the terminal showed it last, and the part of it behind the cursor. */
  private line = "";
  private behind = "";
  private readable = false;
  /** What the line becomes with each key that is on its way, in order. */
  private guesses: { line: string; at: number }[] = [];
  /** The guesses from before a key that has no certain outcome. Their echo comes before its answer. */
  private echoes: string[] = [];
  /** How long the echoes are waited for. Shorter once something came in that was none of them. */
  private echoMs = UNANSWERED_MS;
  /** Reads in a row that contradicted the guesses. */
  private contradictions = 0;
  /** Keys whose effect on the line is not known yet, and when the last one was sent. */
  private awaited = 0;
  private awaitedAt = 0;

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

  /** What the box shows. */
  get text(): string {
    return this.entered ? this.entered.shown : this.expected;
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

  /**
   * Where in `text` the next character goes. Null while that is not certain:
   * a key is on its way that may have moved it, or the keyboard is not on the
   * line at all.
   */
  get caret(): number | null {
    if (!this.editing || this.searching || this.blind || this.awaits(SETTLED_MS)) return null;
    if (this.guesses.length > 0) return this.expected.length;
    return this.line.endsWith(this.behind) ? this.line.length - this.behind.length : null;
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
   * was written to the terminal since the last read.
   */
  read(line: string | null, behind = "", wrote = true): void {
    if (this.running) return;
    if (line) this.misses = 0;
    else if (wrote && this.unechoed >= 2 && this.expected.trim() !== "") this.misses += 1;
    if (wrote) this.unechoed = 0;
    this.readable = line !== null && !this.unreadable;
    if (line === null || this.unreadable) {
      this.forgetKeys();
      this.line = this.behind = "";
      return;
    }

    if (line === this.line) {
      this.contradictions = 0;
      if (behind !== this.behind) this.answer();
      this.behind = behind;
      // What was typed and deleted again may have come and gone unseen.
      if (wrote) this.echoMs = SETTLED_MS;
      const last = this.guesses[this.guesses.length - 1];
      if (last?.line === line && this.now() - last.at >= SETTLED_MS) this.guesses = [];
      // Control+U can have another use in the user's shell.
      if (last?.line === "" && this.now() - last.at >= UNANSWERED_MS) this.guesses = [];
      return;
    }
    const typed = inFrontOf(line, behind);
    const guess = this.guesses.findIndex((g) => g.line === line || g.line === typed);
    if (guess >= 0) {
      this.guesses.splice(0, guess + 1);
      // The shell takes its keys in order, so it is done with those before too.
      this.awaited = 0;
    } else if (this.guesses.length > 0 && this.contradictions === 0) {
      // Shells and tmux redraw a row piece by piece. One read proves nothing.
      this.contradictions = 1;
      return;
    } else {
      this.guesses = [];
      const echo = this.echoes.indexOf(line);
      if (echo >= 0) {
        this.echoes.splice(0, echo + 1);
        this.echoMs = UNANSWERED_MS;
      } else {
        this.answer();
      }
    }
    this.contradictions = 0;
    this.line = line;
    this.behind = behind;
  }

  /** Characters were typed. */
  type(text: string): void {
    this.sent = true;
    if (!this.editing) return;
    this.unechoed += 1;
    if (this.certain) this.guess(this.expected + text);
    else this.await();
  }

  /** Backspace. */
  erase(): void {
    if (!this.editing) return;
    const line = this.expected;
    if (line === "" && !this.searching) return;
    if (this.certain && DELETED_AS_ONE.test(line.slice(-1))) this.guess(line.slice(0, -1));
    else this.await();
  }

  /** Any other key, by the bytes it sent. Enter has its own function. */
  key(bytes: string): void {
    if (bytes === CTRL_C) this.sent = false;
    else if (!LEAVE_EMPTY.has(bytes)) this.sent = true;
    if (!this.editing) return;

    this.unechoed = 0;
    this.misses = 0;
    const empty = this.expected === "";
    if (bytes === CTRL_C) {
      // The shell drops the line and draws a prompt.
      this.beginPrompt();
      if (!empty) this.await();
      return;
    }
    if (BEGIN_SEARCH.has(bytes)) this.searching = true;
    else if (!SEARCH_KEYS.has(bytes)) this.searching = false;
    if (bytes === ESCAPE) this.blind = true;
    if (empty && !this.searching && LEAVE_EMPTY.has(bytes)) return;
    if (!STAY_AT_END.has(bytes)) this.moved = true;
    if (bytes === CTRL_U && this.certain) this.guess("");
    else this.await();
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
      !(this.blind && /^[/?]/.test(shown)) &&
      this.contradictions === 0 &&
      !this.awaits(UNANSWERED_MS) &&
      // Typed text that does not appear was not typed into the line.
      !(this.guesses.length > 0 && now - this.guesses[0].at >= UNANSWERED_MS);
    const typed = known ? this.own.trim() : "";
    this.searching = false;
    if (known && typed === "" && !this.continued) {
      this.beginPrompt();
      return null;
    }
    if (!this.continued) this.nextName = typed;

    if (marks && this.unansweredEnters < UNANSWERED_ENTERS) {
      const echoes = this.guesses.map((guess) => guess.line);
      this.entered = {
        at: now,
        shown,
        echoes: echoes.length > 0 ? [this.line, ...echoes] : echoes,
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
    this.line = after.line ?? "";
    this.behind = "";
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

  /** The shell has reported something: it does answer. */
  marked(): void {
    this.unansweredEnters = 0;
  }

  /** Whether a program has the keyboard. When that changes, nothing from before is kept. */
  program(runs: boolean): void {
    if (runs === this.running) return;
    this.beginPrompt();
    this.line = this.behind = "";
    this.running = runs;
  }

  /** What is typed now goes into the line, and the line can be read. */
  private get editing(): boolean {
    return !this.running && !this.entered && this.readable;
  }

  /** The line with everything typed so far, whether the terminal shows it yet or not. */
  private get expected(): string {
    if (this.guesses.length > 0) return this.guesses[this.guesses.length - 1].line;
    if (this.echoes.length > 0 && this.awaits(this.echoMs)) {
      return this.echoes[this.echoes.length - 1];
    }
    return this.line;
  }

  /**
   * The part of the line that the user wrote. With the cursor at the end of
   * that, whatever stands behind the cursor is the shell's: a suggestion, or a
   * prompt at the right edge.
   */
  private get own(): string {
    if (this.guesses.length > 0 || this.moved) return this.expected;
    return inFrontOf(this.line, this.behind);
  }

  /** What is typed now stands at the end of the line. */
  private get certain(): boolean {
    return (
      !this.searching && !this.blind && this.behind === "" && !this.awaits(SETTLED_MS)
    );
  }

  /** A key sent less than `ms` ago has not been answered. */
  private awaits(ms: number): boolean {
    return this.awaited > 0 && this.now() - this.awaitedAt < ms;
  }

  private guess(line: string): void {
    this.guesses.push({ line, at: this.now() });
  }

  /** A key was sent, and only the terminal can tell what it makes of the line. */
  private await(): void {
    if (!this.awaits(UNANSWERED_MS)) {
      this.echoes = [];
      this.awaited = 0;
    }
    this.echoes.push(...this.guesses.map((guess) => guess.line));
    this.echoMs = UNANSWERED_MS;
    this.guesses = [];
    this.contradictions = 0;
    this.awaited += 1;
    this.awaitedAt = this.now();
  }

  /** The line changed in a way no guess explains: the oldest key awaited did that. */
  private answer(): void {
    this.echoes = [];
    if (this.awaited > 0) this.awaited -= 1;
  }

  private forgetKeys(): void {
    this.guesses = [];
    this.echoes = [];
    this.contradictions = 0;
    this.awaited = 0;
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
    this.nextName = "";
    this.unechoed = 0;
    this.misses = 0;
  }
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
