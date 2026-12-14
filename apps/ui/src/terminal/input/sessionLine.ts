// The shell's line as one session's prompt box has it: what the terminal shows
// of it, and every way there is to change it.
//
// The shell owns the line. What is shown comes from the terminal and from the
// keys that were sent (PromptLine), found on the screen by LinePlace. A line of
// several lines cannot be told from the rest of the screen. A shell that says
// what it is, is believed, and the terminal is not looked at until it is a
// single line again. With any other shell, and when something else cannot be
// told from the screen, this says so, and the shell's own prompt is shown
// instead.
//
// A change to the line anywhere but at the cursor is made of keys that every
// shell has: arrows up to the place, Backspace, and typed characters. That is
// only right in a line that is known. So a change waits until the terminal
// shows everything that was typed before it, and where a key may do more or
// less than is certain, it looks where each step has led. What is typed in the
// meantime waits behind it, in order. A change that cannot be made is given up
// as a whole, and an Enter behind it is not sent: nobody wanted that line run.
// In a line that the shell tells, it makes the change itself when it is asked.
//
// The Escape key is the first character of other keys. A shell that has nothing
// bound to it waits for the rest, and swallows the next letter or takes the
// beginning of a paste for text. So it goes only to who is known to have a use
// for it by itself.
//
// Text reaches the line through `insertText`, wherever it comes from. A
// character that a shell acts on is never typed for anyone but the user's own
// keys: text that has one goes the way of a paste, as it is.
//
// Where the shell can be asked what there is to complete, Tab asks. The question
// is a sequence that only that shell may get to read, so it is put only while
// the line is all there is on the screen to read keys. Otherwise, and where the
// shell cannot be asked, Tab is the shell's own.

import type { IMarker, Terminal } from "@xterm/xterm";
import type { PasteSource } from "../paste";
import type { PromptState } from "../promptState";
import { PASTE_START_MARKER } from "../pure/ptyText";
import {
  indexOf,
  isDirectory,
  isPlain,
  tookOnly,
  tooLong,
  type Answer,
} from "./completion";
import { historyOf } from "./history";
import type { KeyAction } from "./keymap";
import {
  characterBeside,
  editedAt,
  lineEnd,
  lineStart,
  placeIn,
  plainBefore,
  shows,
  steps,
  typedAt,
  withBlanks,
  type LineAt,
  type Steps,
} from "./lineModel";
import { LinePlace, type SeenLine } from "./linePlace";
import { asTyped, edited, type LineEdit } from "./lineText";
import { KNOWS_NOTHING, unknownAt, type ShellKnows } from "./shellKnows";
import { charactersIn, hasSign, isTold, type ShellCan, type ToldLine } from "./shellLine";
import { localStep, matchLocal, type LocalCommand } from "./localCommands";
import { outcomeOfKey, PromptLine, type KeySense } from "./promptLine";
import { looksLikeSearch, readSearch, type SearchState } from "./searchState";
import { hasRoom, isShown, restOf, suggest, takenBy } from "./suggest";

const BACKSPACE = "\x7f";
const TO_START = "\x15";
const TAB = "\t";
const CTRL_C = "\x03";
const ESCAPE = "\x1b";
const TWO_ESCAPES = "\x1b\x1b";
/** Ends a search in the history of either shell, with what it has found on the line. */
const TO_END = "\x05";

/** Up and Down, and Control+P and Control+N. */
const CLIMBS: ReadonlySet<string> = new Set([
  "\x1b[A",
  "\x1b[B",
  "\x1bOA",
  "\x1bOB",
  "\x10",
  "\x0e",
]);

/** Keys that only move the cursor, on its line or to another one of the same command. */
const MOVES = /^(?:[\x01\x02\x05\x06]|\x1b[bf]|\x1b(?:\[1;3[CD]|[[O][CDFH]))$/;

/** Keys that change the line and do nothing else, whatever the shell. */
const EDITS =
  /^(?:[\x01\x02\x05\x06\b\x0b\x15\x17\x19\x1f\x7f]|\x16\n|\x1b(?:[bfd\b\x7f]|[[O][CDFH]|\[(?:1;3[CD]|3(?:;3)?~|770[23]~)))$/;
/** Keys that are whole by themselves. Some bring up a menu, or a program that takes the next ones. */
const WHOLE = /^(?:\x1b\x1b|[\t\x03\x04\x0c\x0e\x10\x12-\x14]|\x1b(?:[[O][AB]|\[Z))$/;

/** What a key does with the one character in front of the cursor, or behind it. */
interface Beside {
  before: boolean;
  deletes: boolean;
}
const TO_LEFT: Beside = { before: true, deletes: false };
const TO_RIGHT: Beside = { before: false, deletes: false };
const BESIDE: ReadonlyMap<string, Beside> = new Map([
  [BACKSPACE, { before: true, deletes: true }],
  ["\b", { before: true, deletes: true }],
  ["\x1b[3~", { before: false, deletes: true }],
  ["\x02", TO_LEFT],
  ["\x1b[D", TO_LEFT],
  ["\x1bOD", TO_LEFT],
  ["\x06", TO_RIGHT],
  ["\x1b[C", TO_RIGHT],
  ["\x1bOC", TO_RIGHT],
]);
/** Has bash draw its line anew. Our hook has bound it, and no terminal has such a key. */
const REDRAW = "\x1b[7704~";

/** How long a redraw may make the line look like something else. */
const LOST_MS = 150;
/** How long after the last key of a search the terminal may go on showing it. */
const SEARCHED_MS = 2000;
/** How long a change waits for the terminal to show what it is about. */
const PATIENCE_MS = 3000;
/** How long the shell may still tell of what its line was before the last keys. */
const PASSING_MS = 500;
/** How long a key that changes nothing is taken to be on its way. */
const ANSWER_MS = 1000;
/**
 * A completion takes the time it takes. After this long, though, what is typed
 * behind a candidate that was chosen is not held back any more, and Tab is a key
 * again.
 */
const ASKED_MS = 10_000;
/** Two Escapes within this time are a key of their own, where the shell has bound that. */
const TWICE_MS = 500;
/** How long what the shell has told last counts after its line has become a single one. */
const LEAVES_MS = 1000;
/** What was typed before a prompt came up has been read this long after. */
const AHEAD_MS = 500;
/** Nobody has typed for this long: the name at the end of the line is whole, as it seems. */
const RESTS_MS = 700;
/** And this long is enough to have a long history looked through. */
const PAUSES_MS = 250;
/** Time between two looks at the terminal while something is waited for. */
const LOOK_MS = 40;

/**
 * Where text comes from. These always go the way of a paste: the user pastes,
 * or drags in a text that another program has made.
 */
const PASTES: ReadonlySet<PasteSource> = new Set([
  "shortcut",
  "menu",
  "contextMenu",
  "domPaste",
  "middleClick",
  "drop",
]);

/** The keys at the prompt that are about the line. */
export type LineAction = Extract<
  KeyAction,
  { kind: "text" | "send" | "submit" | "goTo" | "deleteTo" }
>;

/** The session the line belongs to. */
export interface LineHost {
  terminal(): Terminal | null;
  /** The line on the cursor's row, without its prompt. Null when it cannot be told. */
  readLine(): string | null;
  /** What the shell has reported last. A new object for every report. */
  reported(): PromptState;
  /** A program has the keyboard. */
  runs(): boolean;
  /** Bytes for the shell. They arrive in the order of the calls. */
  send(bytes: string): void;
  /** The shell of this prompt can be asked what there is to complete, and the user wants a list. */
  offers(): boolean;
  /**
   * Has the shell complete the line, or take candidate number `choice` of its
   * last answer. It gets that behind everything it was sent before. False when
   * it cannot be asked now: then it got nothing.
   */
  complete(choice?: number): Promise<boolean>;
  /** What the shell's line editor can do. Null when it does not say. */
  can(): ShellCan | null;
  /**
   * Asks the shell for the commands of its history that have `text` in them, or,
   * without one, to look for one that goes on from the line in all of it. False
   * when it cannot be asked now: then it got nothing.
   */
  recall(number: number, text?: string): Promise<boolean>;
  /**
   * Has the shell delete from `start` up to `end` and put the cursor there, if
   * its line has `length` characters. False when it cannot be asked now: then
   * it got nothing.
   */
  edit(start: number, end: number, length: number, number: number): Promise<boolean>;
  /** The Escape key was sent last, and what comes next may be taken for a part of it. */
  escapeHangs(): boolean;
  /** It has been read by something that is gone. */
  escapeTaken(): void;
  /** There is something to choose from. `row`: how often Tab was pressed while the shell was busy. */
  choices(answer: Answer, row: number): void;
  /**
   * The way of a paste: the text is cleaned, and the user is asked before
   * anything could run. `prepare` runs once it is settled that it goes ahead,
   * and when that fails, nothing is pasted.
   */
  paste(text: string, source: PasteSource, prepare?: () => Promise<void>): void;
  /** The command that is about to run. */
  named(command: string): void;
  /** The user wants to be shown how a command they ran before goes on. */
  suggests(): boolean;
  /** Puts the shell's own prompt in view, or covers it again. */
  uncover(uncovered: boolean): void;
  /** One of the app's own commands was entered. */
  runLocal(command: LocalCommand): void;
  /** A change was given up. `unsent`: an Enter behind it was not sent. */
  gaveUp(unsent: boolean): void;
  /** What the box shows may have changed. */
  changed(): void;
}

/** What the box shows. */
export interface LineView extends LineAt {
  /** What the shell suggests behind the line, or the app. No part of the line. */
  suggestion: string;
  /**
   * The shell shows something below the line, a menu as a rule. Nothing may
   * cover that. Only told of a line that may take more than one row.
   */
  below: boolean;
  /**
   * The text is a command line from its beginning. Not so what a search in the
   * history has found, a further line of a command, and the app's own commands.
   */
  command: boolean;
  /** The shell searches its history. Then `text` is what it has found. */
  search: SearchState | null;
  /** What was entered is not a whole command, and this is the next line of it. */
  goesOn: boolean;
  /** Where in the text the commands begin that the shell does not know. */
  unknown: readonly number[];
}

/** A change that waits for its turn, or is being made. */
interface Change extends LineEdit {
  kind: "change";
  /** The line it is to be made in, and what it makes of that. */
  from: string;
  goal: LineAt;
  /** When it was asked for, or when the last key was pressed for it. */
  since: number;
  begun: boolean;
  /** The line before the keys whose effect has to be looked at. */
  before: LineAt | null;
  /** Where the cursor has to stand, one after the other, before anything is deleted. */
  stops: number[];
  /** The way it is going to the next of them. */
  forward: boolean | null;
  /** Blanks of the line may have come into view, or gone out of it, on the way. */
  loose: boolean;
  /**
   * The shell is asked to make it: the question is on its way, or it has gone
   * with this number. "keys": it cannot be asked.
   */
  asked: "leaving" | "keys" | { number: number } | null;
  settle(made: boolean): void;
  /** `from` is only what was shown, and the place is still to be found in the line. */
  elsewhere: boolean;
}

/** A paste whose turn has not come. `settle(false)`: it is not to go in any more. */
interface Paste {
  kind: "paste";
  settle(comes: boolean): void;
}

/** A candidate that the user has chosen from `from`. */
interface Wanted {
  from: Answer;
  index: number;
  /** What is in it is to be shown next, if it is a directory. */
  enter: boolean;
}

/** The shell is asked to complete the line, or to put a candidate on it. */
interface Question {
  kind: "question";
  wanted: Wanted | null;
  /** The number the candidate has in the answer it is taken from. Null: the shell is asked for one. */
  choice: number | null;
  /** On its way to the shell, or there. */
  sent: "leaving" | "gone" | null;
  since: number;
  /** Whether it has worked out. Null as long as something depends on it. */
  worked: boolean | null;
}

const questionFor = (wanted: Wanted | null): Question => ({
  kind: "question",
  wanted,
  choice: null,
  sent: null,
  since: 0,
  worked: null,
});

/** A key for an end of a line, behind something whose outcome only the shell knows. */
interface Edge {
  kind: "edge";
  action: ToEnd;
  since: number;
}

type ToEnd = Extract<LineAction, { kind: "goTo" | "deleteTo" }>;

type Waiting = Change | Paste | Question | Edge | { kind: "action"; action: LineAction };

const NOWHERE: SeenLine = {
  text: null,
  behind: "",
  whole: false,
  sure: false,
  faint: 0,
  alike: false,
  gaps: [],
};

export class SessionLine {
  private readonly line: PromptLine;
  /** Finds the line on the terminal. */
  private place: LinePlace | null = null;
  private seen: SeenLine = NOWHERE;
  /** What the shell had reported when the line was read last. */
  private reported: PromptState | null = null;
  /**
   * The Enter whose outcome is being looked for: the row it was pressed on,
   * and what the shell had reported and the terminal had received by then.
   */
  private entered: { row: IMarker | undefined; reported: PromptState; writes: number } | null =
    null;
  /** Counts the writes the terminal has parsed, and how many there were at the last read. */
  private writes = 0;
  private readWrites = 0;
  /** Since when what the terminal shows is not the line as a whole. */
  private lostSince: number | null = null;
  private isUncovered = false;
  /**
   * A key has brought back another command, and that may be one of several
   * lines with the cursor in its first: how many writes there were by then.
   */
  private recalled: number | null = null;
  /** What was typed of one of the app's own commands ("/clear"). The shell has none of it. */
  private typedLocal: string | null = null;
  /** The shell's search, as the terminal shows it, and when a key was last a part of one. */
  private search: SearchState | null = null;
  private searchedAt = -Infinity;
  /** What came up for a search is none: a picker, for one. It has the keys until it is gone. */
  private picker = false;
  private waiting: Waiting[] = [];
  /**
   * The question whose answer is out. `stale`: the line has changed since, and
   * the answer is none any more. `again`: Tab was pressed this often meanwhile.
   */
  private asked: { question: Question; stale: boolean; again: number; since: number } | null = null;
  /** What the shell has said, as long as it got nothing since. */
  private answer: Answer | null = null;
  /** This prompt got a key that may be the first of several, and what follows would be a part of it. */
  private halfKey = false;
  /** It got one that may have brought up something else that reads the keys. */
  private strange = false;
  /** What the shell says its line is, while that is told (see shellLine.ts). */
  private told: ToldLine | null = null;
  /** What the keys have made of a line of bash whose cursor the terminal does not show. */
  private counted: LineAt | null = null;
  /** It is one of these, and the shell does not say which. */
  private unshown = false;
  /** How often it has told one, and whether the last of them has been taken over. */
  private numberTold = -1;
  /** Of the last change that the shell was asked for. */
  private number: number;
  private fresh = false;
  /** The line has become this single one, and the terminal has yet to show it. */
  private leaves: { line: ToldLine; since: number } | null = null;
  /** When the last prompt came up. */
  private promptedAt = -Infinity;
  /** When Escape was pressed last and nobody had a use for it. */
  private escaped = -Infinity;
  /** A key may have brought up a program that has the keys, and Escape has gone to that. */
  private opened = false;
  private left = false;
  /** The user does not want to see what is suggested behind this line. */
  private unwanted: string | null = null;
  /** What the app suggests behind `line`. */
  private offered: { line: string; rest: string } | null = null;
  /** What the shell knows about the line and the terminal does not show. */
  private knows: ShellKnows = KNOWS_NOTHING;
  /** The line as it was shown last, and since when it is that. */
  private steady = { text: "", since: 0 };
  /** A part of it came at once, and the shell has said nothing since then. */
  private unheard = false;
  /**
   * The last key was no typed character. What the shell does when it is pressed
   * once more can go by that: the next command that begins as the line did, one
   * more word into what was cut. A question in between would end that.
   */
  private keyed = false;
  /** Takes the last command out of what may be suggested. */
  private takeBack: () => void = () => undefined;
  /** The app types one of its own commands. */
  private byApp = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly host: LineHost,
    private readonly now: () => number = Date.now,
  ) {
    this.line = new PromptLine(now);
    // Not one that the shell has had before the page was loaded again.
    this.number = now() % 1_000_000;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.drop();
    this.place?.dispose();
    this.entered?.row?.dispose();
    this.place = this.entered = null;
  }

  /** What the box shows, with the changes that are still to be made. */
  get view(): LineView {
    const { typedLocal: local, line } = this;
    if (local !== null) {
      return {
        text: local,
        caret: local.length,
        suggestion: "",
        below: false,
        command: false,
        search: null,
        goesOn: false,
        unknown: [],
      };
    }
    const { at } = this.ahead;
    const suggestion = (this.waiting.length > 0 ? "" : line.suggestion) || this.offerAt(at);
    const columns = this.host.terminal()?.cols ?? 0;
    const tall = !this.told && 2 * (at.text.length + suggestion.length) >= columns;
    const below = tall && this.place?.nothingBelow() === false;
    const search = this.waiting.length > 0 || line.waiting ? null : this.search;
    const command = !search && !line.searches && !line.goesOn;
    const rests = this.steady.text === at.text && this.now() - this.steady.since >= RESTS_MS;
    const unknown = command ? unknownAt(at.text, this.knows.unknown, rests) : [];
    return { ...at, suggestion, below, command, search, goesOn: line.goesOn, unknown };
  }

  /** What was typed of one of the app's own commands. */
  get local(): string | null {
    return this.typedLocal;
  }

  /** The shell's own prompt is in view, because the line cannot be told. */
  get uncovered(): boolean {
    return this.isUncovered;
  }

  /** Escape was pressed on this line. The shell may do something for a letter, and not write it. */
  get lettersObey(): boolean {
    return this.line.mayObey;
  }

  /** The line as the shell has told it, while that has several lines. */
  get several(): string | null {
    return this.told?.text ?? null;
  }

  /** The shell was asked something, and the box waits for what comes of it. */
  get asks(): boolean {
    const { asked, waiting } = this;
    return asked?.stale === false || (waiting[0]?.kind === "question" && waiting[0].wanted !== null);
  }

  /** The command the box sent last. */
  get name(): string {
    return this.line.name;
  }

  /** See PromptLine. */
  get presumed(): string {
    return this.line.presumed;
  }

  /** Whether a program has the keyboard. While one has, the box holds nothing. */
  program(runs: boolean): void {
    if (runs) {
      this.drop();
      this.endSearch();
      this.untold();
    }
    this.line.program(runs);
  }

  /** The terminal has parsed something. */
  wrote(): void {
    this.writes += 1;
    this.refresh();
  }

  /** Takes over what the terminal shows of the line now. */
  refresh(): void {
    const terminal = this.host.terminal();
    if (!terminal) return;
    const { line } = this;
    const place = (this.place ??= new LinePlace(terminal));
    const reported = this.host.reported();
    if (this.reported !== reported) {
      this.reported = reported;
      line.marked();
      place.prompted();
      this.picker = this.opened = this.left = false;
      this.promptedAt = this.now();
    }
    const can = this.host.can();
    line.vi = (can?.escape ?? 0) > 0;
    line.breaks = can?.tells ?? false;
    this.look(place);
    if (line.waiting) this.lookAfterEnter(terminal, place, reported);
    if (!line.waiting) this.read(place);
    this.uncover(this.unshown || line.unreadable || this.lost(LOST_MS));
    if (this.sees && place.nothingBelow()) this.closed();
    this.advance();
    if (line.doubted || this.lostSince !== null || this.waiting.length > 0) this.lookAgain(LOOK_MS);
    this.show();
  }

  /** Carries out a key pressed at the prompt. */
  perform(action: LineAction): void {
    if (action.kind === "text" && asTyped(action.text) === null) {
      this.insertText(null, action.text, "api");
      return;
    }
    // A slash at the start of a line may begin one of the app's own commands.
    // Until that is settled the shell gets nothing of it.
    const typed = this.typedLocal;
    if (typed !== null) {
      const step = localStep(typed, action);
      this.typedLocal = step.kind === "keep" ? step.typed : null;
      if (step.kind === "run") {
        this.byApp = true;
        this.host.runLocal(step.command);
        this.byApp = false;
      }
      if (step.kind === "shell") {
        this.act({ kind: "text", text: step.typed });
        if (step.key) this.act(step.key as LineAction);
      }
    } else if (
      action.kind === "text" &&
      this.waiting.length === 0 &&
      this.line.empty &&
      matchLocal(action.text).commands.length > 0
    ) {
      this.typedLocal = action.text;
    } else if (!this.take(action)) {
      this.act(action);
    }
    this.show();
  }

  /**
   * Puts `text` in the place of a part of the line, or where the cursor is.
   * False when that cannot be done. Then nothing was sent.
   */
  insertText(
    range: { start: number; end: number } | null,
    text: string,
    source: PasteSource,
  ): boolean {
    if (this.host.runs()) return false;
    if (text !== "" && (PASTES.has(source) || asTyped(text) === null)) {
      this.paste(range, text, source);
      return true;
    }
    if (!range) {
      if (text !== "") this.perform({ kind: "text", text });
      return true;
    }
    const local = this.typedLocal;
    if (local !== null) {
      const next = edited(local, { ...range, text });
      this.typedLocal = null;
      if (next !== "") this.perform({ kind: "text", text: next });
      this.show();
      return true;
    }
    return this.change({ ...range, text });
  }

  /**
   * Puts `text` in the place of all of the line, with the cursor behind it.
   * Nothing of it runs, whatever is in it. False when that cannot be done. Then
   * nothing was sent.
   */
  replaceLine(text: string): boolean {
    const { text: shown } = this.view;
    // On an empty line too: behind an Escape the first letter is a part of that
    // key, or all of them are commands of a vi mode.
    if (this.lettersObey) return false;
    // The shell has nothing yet of what was typed after a slash.
    if (this.typedLocal !== null) {
      return this.insertText({ start: 0, end: shown.length }, text, "api");
    }
    if (text === shown) return this.moveTo(text.length);
    if (this.line.empty && this.waiting.length === 0) return this.insertText(null, text, "api");
    // What is there already need not be sent again.
    const rest = restOf(text, shown);
    const end = shown.length;
    return rest === null
      ? this.insertText({ start: 0, end }, text, "api")
      : this.insertText({ start: end, end }, rest, "api");
  }

  /** Puts the shell's cursor at `offset` in the line. False when that cannot be done. */
  moveTo(offset: number): boolean {
    if (this.typedLocal !== null) return false;
    const { at, certain } = this.ahead;
    return (certain && at.caret === offset) || this.change({ start: offset, end: offset, text: "" });
  }

  /** Has the shell put a candidate on the line. Nothing is typed for that: it does it by itself. */
  pick(from: Answer, index: number, enter = false): void {
    this.waiting.push(questionFor({ from, index, enter }));
    this.advance();
    this.show();
  }

  /** The user does not want to see any more what the shell is busy with. False when that is nothing. */
  stopAsking(): boolean {
    const { asked } = this;
    if (!asked || asked.stale || this.waiting.some((held) => held !== asked.question)) return false;
    asked.stale = true;
    asked.again = 0;
    this.show();
    return true;
  }

  /**
   * The shell has answered. Null when none comes any more: it shows a new
   * prompt, or runs a command.
   */
  answered(answer: Answer | null): void {
    const { asked } = this;
    this.asked = null;
    this.answer = null;
    if (answer === null) this.halfKey = this.strange = false;
    if (!asked) return;
    const { question } = asked;
    const { wanted } = question;
    question.sent = "gone";
    if (!answer) {
      question.worked ??= wanted === null;
      this.refresh();
      return;
    }
    // What waits behind the question is about to change the line.
    const behind = this.waiting.includes(question) ? this.waiting.length - 1 : this.waiting.length;
    const stale = asked.stale || (!wanted && behind > 0);
    const before = this.line.shown;
    const follows = isPlain(answer, this.told !== null);
    if (!stale && follows && !tooLong(answer, before)) {
      if (!this.told) this.line.told(answer.at);
      // The shell says it before it tells the line as it is now.
      else {
        this.told = { ...this.told, ...answer.at, suggestion: "" };
        this.fresh = true;
      }
    }
    if (!stale) this.answer = answer;
    if (wanted) this.pickAnswered(question, wanted, answer);
    else question.worked = true;
    this.refresh();
    if (wanted) return;
    const listed = answer.candidates.length > 0 && follows;
    if (!stale && (tooLong(answer, before) || (answer.total > 1 && !listed))) {
      // The box could not follow in such a line. The shell can.
      this.carryOut({ kind: "send", bytes: TAB });
    } else if (!stale && answer.total > 1) {
      this.host.choices(answer, asked.again);
    } else if (asked.again > 0) {
      this.tab(asked.again - 1);
    }
    this.show();
  }

  private pickAnswered(question: Question, wanted: Wanted, answer: Answer): void {
    const { from, index, enter } = wanted;
    const candidate = from.candidates[index];
    if (question.choice === null && answer.total > 1) {
      // The shell knows the line again as it is, and has its list: now take it.
      const there = indexOf(candidate, answer);
      if (there < 0) question.worked = false;
      else {
        question.wanted = { from: answer, index: there, enter };
        question.sent = null;
      }
      return;
    }
    question.worked = question.choice === null ? tookOnly(candidate, answer) : answer.total === 1;
    if (!question.worked || !enter || !isDirectory(candidate)) return;
    const at = this.waiting.indexOf(question);
    if (at >= 0) this.waiting.splice(at + 1, 0, questionFor(null));
  }

  /** The shell has said something of what it knows. Null when its prompt is gone. */
  learns(knows: ShellKnows | null): void {
    this.unheard = false;
    this.knows = knows ?? KNOWS_NOTHING;
    this.show();
  }

  /**
   * Asks the shell for the commands of its history that have `text` in them.
   * False when it cannot be asked now.
   */
  async recall(number: number, text: string): Promise<boolean> {
    if (!this.host.suggests() || !this.remembers()) return false;
    return this.host.recall(number, text).catch(() => false);
  }

  /** The shell has a history to tell of, and nothing but its line editor has the keys. */
  private remembers(): boolean {
    const free = this.waiting.length === 0 && this.asked === null;
    return this.host.can()?.remembers === true && free && this.linesUp();
  }

  /**
   * The shell has said what its line is. Null when that is gone: it shows a new
   * prompt, or runs a command.
   */
  tells(line: ToldLine | "unshown" | null): void {
    if (line === null || this.host.runs()) {
      this.untold();
      return;
    }
    this.numberTold = line === "unshown" ? this.number : line.number;
    const before = this.told;
    this.untold();
    if (line === "unshown") this.unshown = true;
    else if (isTold(line.text)) this.told = line;
    // The terminal is told after us.
    else if (before || this.waiting.length > 0) this.leaves = { line, since: this.now() };
    else this.line.told(line);
    this.fresh = true;
    this.lostSince = this.recalled = null;
    this.refresh();
  }

  private untold(): void {
    this.told = this.leaves = null;
    this.unshown = this.fresh = false;
  }

  /** Nothing is on the screen that a key could have brought up. */
  private closed(): void {
    if (this.left) this.host.escapeTaken();
    this.opened = this.left = false;
  }

  /** Tells the box to show the line, and looks for something to suggest behind it. */
  private show(): void {
    this.offered = this.offer();
    const { text } = this.ahead.at;
    if (text !== this.steady.text) {
      this.unheard = /\S\s+\S/.test(text) && text.length > this.steady.text.length + 2;
      this.steady = { text, since: this.now() };
    }
    this.wake();
    this.host.changed();
  }

  /**
   * How a command that was run from here before goes on. Null unless all of
   * the line is known, the cursor is at its end and the keyboard is on it.
   */
  private offer(): { line: string; rest: string } | null {
    const { line, place, seen, host } = this;
    const terminal = host.terminal();
    if (!terminal || !place) return null;
    const history = historyOf(terminal);
    if (line.suggestion !== "" && seen.faint > 0) history.shellSuggests = true;
    if (history.shellSuggests || line.suggestion !== "" || !host.suggests()) return null;
    if (this.search || this.typedLocal !== null) return null;
    if (!this.atPrompt || !this.sees || !line.certain) return null;
    const { at, certain } = this.ahead;
    if (at.text !== this.unwanted) this.unwanted = null;
    if (this.unwanted !== null) return null;
    let rest = certain ? suggest(at.text, history.commands) : "";
    if (certain && rest === "") {
      const { command } = this.knows;
      rest = (isShown(command) && at.text.length > 1 && restOf(command, at.text)) || "";
    }
    // It is taken over as typed text, and none with a line end can be.
    if (asTyped(rest) === null) return null;
    if (!hasRoom(at.text, rest, terminal.cols)) return null;
    // What stands below the line is a menu, and the keys go through that.
    return rest !== "" && place.nothingBelow() ? { line: at.text, rest } : null;
  }

  /**
   * In a pause the shell gets a key that does nothing to the line. It looks
   * through the rest of a long history for how the line goes on, which takes
   * longer than any other key may. And where a paste ended it waits for a key
   * before it looks at the line at all, as the widget of oh-my-zsh does.
   */
  private wake(): void {
    if (this.keyed) return;
    const further = this.knows.further && this.offered === null && this.host.suggests();
    if (!further && !this.unheard) return;
    if (this.now() - this.steady.since < PAUSES_MS || this.steady.text === "") return;
    if (!this.line.certain || !this.ahead.certain || !this.remembers()) return;
    this.knows = { ...this.knows, further: false };
    this.unheard = false;
    this.host.recall(0).catch(() => false);
  }

  /** The app's suggestion, if the line is still the one it was made for. */
  private offerAt(at: LineAt): string {
    const { offered } = this;
    return offered?.line === at.text && at.caret === at.text.length ? offered.rest : "";
  }

  /**
   * Takes over the app's suggestion, or a word of it, if that is what the key
   * is for and the suggestion is shown.
   */
  private take(action: LineAction): boolean {
    const { at } = this.ahead;
    const end = at.text.length;
    const text = takenBy(action, this.offerAt(at));
    return text !== "" && this.insertText({ start: end, end }, text, "api");
  }

  /** The shell tells what the line is, or will as soon as it has read the keys that make it `text`. */
  private toldSoon(text: string): boolean {
    return this.told !== null || (isTold(text) && this.host.can()?.tells === true);
  }

  /** The shell has reported a prompt, and no command since. */
  private get atPrompt(): boolean {
    return this.host.reported().phase === "prompt" && !this.host.runs();
  }

  /** The terminal shows the line, all of it, and nothing of it is in doubt. */
  private get sees(): boolean {
    const { whole, sure, gaps } = this.seen;
    return whole && sure && gaps.length === 0 && this.lostSince === null && !this.isUncovered;
  }

  /** Text that does not go as typed characters. */
  private paste(
    range: { start: number; end: number } | null,
    text: string,
    source: PasteSource,
  ): void {
    // What was typed after a slash is the beginning of the line the text goes
    // into.
    const typed = this.typedLocal;
    if (typed !== null) {
      this.typedLocal = null;
      const rest = range ? edited(typed, { ...range, text: "" }) : typed;
      if (rest !== "") this.act({ kind: "text", text: rest });
    }
    const { text: shown, caret } = this.view;
    const place =
      typed === null && range && (range.end > range.start || range.start !== caret) ? range : null;
    if (!place && this.waiting.length === 0) {
      this.pasteComes();
      this.host.paste(text, source);
      return;
    }
    // The text it replaces goes when the paste comes, and it may not: the user
    // can be asked first, and say no.
    this.host.paste(text, source, () => this.turnOfPaste(this.view.text === shown ? place : null));
  }

  private pasteComes(): void {
    this.keyed = false;
    this.freeEscape();
    this.sends();
    this.line.key(PASTE_START_MARKER);
    this.place?.keySent();
  }

  /**
   * Makes room for a paste in the place of `gone`, or where the cursor is once
   * all that waits is done. Fails when the paste would go in somewhere else.
   */
  private turnOfPaste(gone: { start: number; end: number } | null): Promise<void> {
    return new Promise((comes, fails) => {
      const turn: Paste = {
        kind: "paste",
        settle: (goes) => (goes ? comes() : fails(new Error("The paste has no place to go to."))),
      };
      if (!gone) {
        this.waiting.push(turn);
        this.advance();
        return;
      }
      const made = (done: boolean) => {
        if (done && this.line.shown.caret === gone.start) this.waiting.unshift(turn);
        else turn.settle(false);
      };
      if (this.change({ ...gone, text: "" }, made)) return;
      turn.settle(false);
      this.host.gaveUp(false);
    });
  }

  /**
   * The line once all that waits is done, as far as that can be told. `still`:
   * where it cannot, only the cursor has moved, and the text is the same unless
   * a key goes to the history.
   */
  private get ahead(): { at: LineAt; certain: boolean; still: boolean } {
    let at = this.line.shown;
    let lost = false;
    for (const held of this.waiting) {
      if (held.kind === "change") {
        if (held.elsewhere) return { at, certain: false, still: false };
        at = held.goal;
        lost = false;
        continue;
      }
      const key = held.kind === "action" ? held.action : null;
      const next = key && !lost ? outcomeOf(key, at, this.line.senses) : null;
      const bytes = key?.kind === "send" ? key.bytes : "";
      const moves = held.kind === "edge" && held.action.kind === "goTo";
      if (next) at = next;
      else if (moves || MOVES.test(bytes) || CLIMBS.has(bytes)) lost = true;
      else return { at, certain: false, still: false };
    }
    const certain = !lost && (this.waiting.length > 0 || this.line.reachable);
    return { at, certain, still: true };
  }

  private change(edit: LineEdit, settle: (made: boolean) => void = () => undefined): boolean {
    const { at, certain, still } = this.ahead;
    const waits = this.waiting.some((held) => held.kind === "paste" || held.kind === "question");
    // A line that the shell tells is looked at again before it is changed.
    if (!certain && (waits || !this.toldSoon(at.text) || !this.line.reachable)) return false;
    if (edit.start > edit.end || edit.end > at.text.length) return false;
    if (!this.reaches(edit, at)) return false;
    // It is for what is shown. Where the line will be another one by then, the
    // place is looked for in that.
    this.waiting.push({ ...this.changeOf(edit, at, settle), elsewhere: !certain && !still });
    this.advance();
    this.show();
    return true;
  }

  private changeOf(edit: LineEdit, at: LineAt, settle: (made: boolean) => void): Change {
    return {
      ...edit,
      kind: "change",
      from: at.text,
      goal: editedAt(at, edit),
      since: this.now(),
      begun: false,
      before: null,
      // Where one key may delete more than is wanted, the cursor is first seen
      // to stand where the deleted part begins. Arrows do no harm.
      stops: this.steps(at.text, edit.start, edit.end).exact ? [edit.end] : [edit.start, edit.end],
      forward: null,
      loose: false,
      asked: null,
      settle,
      elsewhere: false,
    };
  }

  /**
   * The keys that make `edit` get to its place. A line that is shown in part,
   * or whose prompt is not known, may begin with a piece of the prompt, which
   * they do not reach. The one character in front of the cursor they do.
   */
  private reaches(edit: LineEdit, at: LineAt): boolean {
    if (this.seen.whole && this.seen.sure) return true;
    return edit.end === at.caret && steps(at.text, edit.start, edit.end).least <= 1;
  }

  /** Goes on with what waits, in order. */
  private advance(): void {
    while (this.waiting.length > 0) {
      const [first] = this.waiting;
      if (first.kind === "edge") {
        if (!this.findsEdge(first)) {
          this.lookAgain(LOOK_MS);
          return;
        }
        continue;
      }
      let made: boolean | null = true;
      if (first.kind === "change") made = this.make(first);
      if (first.kind === "question") made = this.ask(first);
      if (made === null) {
        this.lookAgain(LOOK_MS);
        return;
      }
      this.waiting.shift();
      // The next one has waited for this one, and not yet for the shell.
      const [next] = this.waiting;
      if (next?.kind === "change" || next?.kind === "edge") next.since = this.now();
      if (first.kind === "paste") {
        this.pasteComes();
        first.settle(true);
        // It is written as soon as this turn is over. What was typed behind it
        // comes behind it.
        if (this.waiting.length > 0) this.lookAgain(0);
        return;
      }
      if (first.kind === "action") {
        this.carryOut(first.action);
        continue;
      }
      if (first.kind === "question") {
        // The list is gone, and the line is as it was. That needs no words.
        if (!made) this.giveUp(true);
        continue;
      }
      // The cursor is seen to be where it was. That needs none either.
      if (!made) this.giveUp(first.start === first.end && first.text === "");
      first.settle(made);
    }
  }

  /** Puts what the key does in its place, once it is known where the line ends. False until then. */
  private findsEdge({ action, since }: Edge): boolean {
    const { line } = this;
    const there = line.reachable && line.settled;
    if (!there && this.now() - since < PATIENCE_MS) return false;
    this.waiting.shift();
    const edit = there ? toLineEnd(action, line.shown) : null;
    if (edit) this.waiting.unshift(this.changeOf(edit, line.shown, () => undefined));
    return true;
  }

  /**
   * What waits behind something that did not work out. Characters and keys still
   * go to the shell. `quiet`: the user is told only of an Enter that does not.
   */
  private giveUp(quiet: boolean): void {
    const rest = this.waiting;
    const enter = rest.findIndex((held) => held.kind === "action" && held.action.kind === "submit");
    const goes = enter < 0 ? rest : rest.slice(0, enter);
    this.waiting = goes.filter((held) => held.kind === "action" || held.kind === "paste");
    for (const held of rest) {
      if ("settle" in held && !this.waiting.includes(held)) held.settle(false);
    }
    if (!quiet || enter >= 0) this.host.gaveUp(enter >= 0);
  }

  private drop(): void {
    const { waiting } = this;
    this.waiting = [];
    for (const held of waiting) if ("settle" in held) held.settle(false);
  }

  /** Something goes to the shell. What it has said of the line, or is about to say, is about an older one. */
  private sends(): void {
    this.answer = null;
    if (!this.asked) return;
    this.asked.stale = true;
    this.asked.again = 0;
  }

  // ---- asking the shell

  /** Tab. `again`: how often it was pressed since. */
  private tab(again = 0): void {
    const { asked } = this;
    // On a line with nothing in it the key would put a tab there, or list every
    // command there is. Nobody presses it for that.
    if (this.blank) return;
    if (!asked || this.waiting.length > 0) {
      const question = questionFor(null);
      this.waiting.push(question);
      this.advance();
      if (this.asked?.question === question) this.asked.again = again;
    } else if (this.linesUp() && this.now() - asked.since < ASKED_MS) {
      // One question at a time. What the key is for is clear once it is answered.
      asked.again += 1;
    } else {
      this.carryOut({ kind: "send", bytes: TAB });
    }
  }

  /** There is nothing on the line but blanks, for certain, and no command that it goes on from. */
  private get blank(): boolean {
    const { line, waiting } = this;
    if (this.asked || waiting.length > 0 || line.goesOn || line.searches || this.search) return false;
    const quiet = this.atPrompt && line.certain && !this.picker && !this.isUncovered;
    return quiet && line.shown.text.trim() === "" && !line.shown.text.includes("\n");
  }

  /**
   * Nothing but the shell's line editor has the keys, and it waits for a new
   * one. Any other program would show what it is sent, and the question is not
   * for its eyes.
   */
  private linesUp(): boolean {
    const { line, place } = this;
    if (!place || !this.atPrompt || this.typedLocal !== null) return false;
    if (this.halfKey || (this.strange && !line.certain)) return false;
    if (line.searches || line.goesOn || line.mayObey || line.unreadable) return false;
    this.look(place);
    const { whole, sure, behind } = this.seen;
    // Below the cursor are the other lines of the command.
    const inside = this.told !== null && behind.includes("\n");
    const free = inside || place.nothingBelow();
    return whole && sure && !this.search && !this.picker && !this.isUncovered && free;
  }

  /** Goes on with `question`. Null while there is something to wait for, and then whether it worked out. */
  private ask(question: Question): boolean | null {
    const { wanted, sent } = question;
    if (sent) {
      if (question.worked !== null || sent === "leaving") return question.worked;
      const patience = question.choice === null ? ASKED_MS : PATIENCE_MS;
      return this.now() - question.since < patience ? null : false;
    }
    if (this.asked) {
      if (!wanted) this.asked.again += 1;
      return !wanted;
    }
    if (!this.host.offers() || !this.linesUp()) {
      if (!wanted) this.carryOut({ kind: "send", bytes: TAB });
      return !wanted;
    }
    const choice = wanted && this.answer === wanted.from ? wanted.index + 1 : null;
    this.answer = null;
    Object.assign(question, { choice, sent: "leaving", since: this.now() });
    this.asked = { question, stale: false, again: 0, since: this.now() };
    // The shell does what it does on Tab.
    this.recalled = null;
    this.keyed = true;
    this.line.key(TAB);
    this.place?.keySent();
    this.host.complete(choice ?? undefined).then(
      (went) => this.handedOver(question, went),
      () => this.handedOver(question, null),
    );
    return null;
  }

  /** The shell has the question. `went` is false where it could not be asked, and null where nothing reaches it. */
  private handedOver(question: Question, went: boolean | null): void {
    // It may have answered before this is known.
    if (question.sent !== "leaving") return;
    question.sent = "gone";
    if (!question.wanted) question.worked = true;
    if (!went) {
      const wantedStill = this.asked?.question === question && !this.asked.stale;
      if (this.asked?.question === question) this.asked = null;
      question.worked ??= false;
      if (went === false && wantedStill && !question.wanted && this.waiting.includes(question)) {
        this.strange = true;
        this.host.send(TAB);
      }
    }
    this.advance();
    this.show();
  }

  /** Goes on with `change`. Null while there is something to wait for, and then whether it was made. */
  private make(change: Change): boolean | null {
    const { line } = this;
    const moves = change.start === change.end && change.text === "";
    const tells = this.leaves !== null || this.toldSoon(line.shown.text);
    if (change.asked !== "keys" && (change.asked || tells)) return this.makeInShell(change);
    // A search has ended, and the terminal has yet to show the line again.
    if (this.search && !line.searches) {
      return this.now() - change.since < PATIENCE_MS ? null : false;
    }
    if (this.counts) {
      if (!line.settled || line.doubted) return this.now() - change.since < PATIENCE_MS ? null : false;
      if (line.shown.text !== change.from) return false;
      this.sends();
      this.count(change);
      return true;
    }
    for (;;) {
      const there = change.stops.length === 0 && line.shown.caret === change.start;
      if (!line.reachable || !(there || this.reaches(change, line.shown))) return false;
      const { before } = change;
      if (before || !change.begun) {
        if (!line.settled || line.doubted) {
          return this.now() - change.since < PATIENCE_MS ? null : false;
        }
        const at = line.shown;
        if (before && before.caret === at.caret && before.text === at.text) {
          // Either the answer is still on its way, or the keys did nothing.
          return this.now() - change.since < ANSWER_MS ? null : moves;
        }
        change.begun = true;
        change.before = null;
      }
      const at = line.shown;
      change.loose ||= this.seen.gaps.length > 0;
      if (change.stops.length > 0) {
        if (!isStill(change.from, at, change.loose)) return false;
        const [stop] = change.stops;
        if (at.caret === stop) {
          change.stops.shift();
          change.forward = null;
          continue;
        }
        const forward = at.caret < stop;
        // Past it, and no nearer from the other side: no cursor can stand there.
        if (change.forward === !forward) return moves;
        change.forward = forward;
        const way = this.steps(at.text, Math.min(at.caret, stop), Math.max(at.caret, stop));
        this.press(this.arrow(forward ? "C" : "D"), way, change);
        continue;
      }
      if (at.caret > change.start) {
        this.press(BACKSPACE, this.steps(at.text, change.start, at.caret), change);
        continue;
      }
      const rest = edited(change.from, { ...change, text: "" });
      if (!isStill(rest, at, change.loose) || at.caret < change.start) return false;
      if (change.text !== "") this.carryOut({ kind: "text", text: change.text });
      return true;
    }
  }

  /** The same for a line that the shell tells. */
  private makeInShell(change: Change): boolean | null {
    const { line, host } = this;
    const { asked, start, end } = change;
    const patient = this.now() - change.since < PATIENCE_MS;
    const at = line.shown;
    if (asked === "leaving") return null;
    if (asked && typeof asked === "object") {
      // What it was asked to do is behind the keys of which it may still tell.
      if (this.numberTold !== asked.number) return patient ? null : false;
      const rest = edited(change.from, { start, end, text: "" });
      if (at.text !== rest || at.caret !== start) return start === end && change.text === "";
    } else {
      if (!line.reachable) return false;
      if (!line.settled) return patient ? null : false;
      if (change.elsewhere) {
        const [from, to] = [start, end].map((place) => placeIn(at.text, change.from, place));
        const part = change.from.slice(start, end);
        if (from === null || to === null || at.text.slice(from, to) !== part) return false;
        Object.assign(change, { start: from, end: to, from: at.text, elsewhere: false });
        return this.makeInShell(change);
      }
      // It may be one that the line has been meanwhile.
      if (at.text !== change.from) return this.now() - change.since < PASSING_MS ? null : false;
      if (start < end || at.caret !== start) {
        change.asked = "leaving";
        this.sends();
        const places = [start, end, at.text.length].map((to) => charactersIn(at.text, to));
        const number = (this.number += 1);
        const gone = (went: boolean) => {
          // Where it cannot be asked, there are the keys.
          change.asked = went ? { number } : "keys";
          change.since = this.now();
          this.advance();
          this.show();
        };
        host.edit(places[0], places[1], places[2], number).then(gone, () => gone(false));
        return null;
      }
    }
    if (change.text !== "") this.carryOut({ kind: "text", text: change.text });
    return true;
  }

  /** See lineModel. No number is certain in a line that may have a blank more than is seen. */
  private steps(text: string, start: number, end: number): Steps {
    if (this.told) {
      // It is the line itself and nothing in it is drawn as something else. But
      // in vi mode an arrow does not go past the end of a line.
      const exact = steps(text, start, end).exact && !(this.line.vi && text.includes("\n"));
      return { least: exact ? charactersIn(text.slice(start, end)) : 1, exact };
    }
    const way = steps(text, start, end);
    return { ...way, exact: way.exact && this.seen.gaps.length === 0 };
  }

  /** Presses `key` as often as is certain not to be too much. */
  private press(key: string, way: Steps, change: Change): void {
    const { line } = this;
    const before = line.shown;
    this.sends();
    for (let i = 0; i < way.least; i += 1) {
      if (key === BACKSPACE) line.erase();
      else line.key(key);
    }
    if (key === BACKSPACE) this.place?.typed();
    else this.place?.keySent();
    this.host.send(key.repeat(way.least));
    // What comes of it is waited for where that is not certain, and where the
    // key has no use that is known: on an empty line an arrow has none, and
    // without a wait it would be pressed for ever.
    const { shown } = line;
    const same = shown.caret === before.caret && shown.text === before.text;
    if (same || !way.exact || !line.known) change.before = before;
    change.since = this.now();
  }

  private arrow(final: "C" | "D"): string {
    const appCursor = this.host.terminal()?.modes.applicationCursorKeysMode ?? false;
    return `\x1b${appCursor ? "O" : "["}${final}`;
  }

  /** An action on the shell's line: now, or after what waits. */
  private act(action: LineAction): void {
    if (action.kind === "send" && (action.bytes === ESCAPE || action.bytes === TWO_ESCAPES)) {
      const bytes = this.escape(action.bytes === TWO_ESCAPES);
      if (bytes === null) return;
      action = { kind: "send", bytes };
    }
    if (action.kind === "send" && action.bytes === CTRL_C && this.rests) return;
    if (action.kind === "goTo" || action.kind === "deleteTo") {
      if (this.toEnd(action)) return;
      if (action.bytes !== null) this.act({ kind: "send", bytes: action.bytes });
    } else if (action.kind === "send" && action.bytes === TAB) {
      this.tab();
    } else if (action.kind === "send" && this.overSign(action.bytes)) {
      return;
    } else if (this.waiting.length > 0 && !(action.kind === "send" && action.bytes === CTRL_C)) {
      this.waiting.push({ kind: "action", action });
    } else {
      // Control+C drops the line, and with it what was to become of it. Only a
      // question that is on its way to the shell still goes in front.
      const [first] = this.waiting;
      this.drop();
      if (first?.kind === "question" && first.sent === "leaving") {
        first.wanted = null;
        this.waiting = [first, { kind: "action", action }];
        this.sends();
      } else {
        this.carryOut(action);
      }
    }
  }

  /**
   * Deletes or passes a sign of several characters as a whole, where the shell
   * would take one of them. False when the key is not for one, or is to be sent.
   */
  private overSign(bytes: string): boolean {
    const { at } = this.ahead;
    if (this.line.mayObey || !this.toldSoon(at.text)) return false;
    const edit = editBeside(bytes, at);
    if (!edit) return false;
    const sign = at.text.slice(Math.min(at.caret, edit.start), Math.max(at.caret, edit.end));
    return hasSign(sign) && this.change(edit);
  }

  /**
   * There is such a sign in the line of a bash. That tells no line, and in tmux
   * the cursor does not stand where bash takes it to be. So the keys are counted.
   */
  private get counts(): boolean {
    const { line, host } = this;
    const reads = !line.mayObey && !line.searches && !this.search;
    return reads && host.can()?.redraws === true && hasSign(line.shown.text);
  }

  /** What becomes of such a line with `action`. Null when only bash knows. */
  private editOf(action: LineAction): LineEdit | null {
    const at = this.line.shown;
    if (action.kind === "send") return editBeside(action.bytes, at);
    const text = action.kind === "text" ? asTyped(action.text) : null;
    return text === null ? null : { start: at.caret, end: at.caret, text };
  }

  /**
   * Makes `edit` in it: a key goes once for each character that has a width.
   * What has changed is in the wrong place then, so bash draws the line anew.
   */
  private count({ start, end, text }: LineEdit): void {
    const { line, place, host } = this;
    const at = line.shown;
    const over = (key: string, from: number, to: number): string =>
      key.repeat([...at.text.slice(from, to)].filter((one) => !/[\p{M}\p{Cf}]/u.test(one)).length);
    const way = over(this.arrow("C"), at.caret, end) + over(this.arrow("D"), end, at.caret);
    const changes = end > start || text !== "";
    this.counted = editedAt(at, { start, end, text });
    line.told(this.counted);
    place?.keySent();
    host.send(way + over(BACKSPACE, start, end) + text + (changes ? REDRAW : ""));
  }

  /** The cursor, or everything up to there, to one end of the line. False when its key is to be sent. */
  private toEnd(action: ToEnd): boolean {
    const { at, certain } = this.ahead;
    if (this.toldSoon(at.text)) {
      // Nothing to take over where the cursor may be somewhere else by then.
      const known = certain && (this.waiting.length > 0 || this.line.known);
      const takes = known && action.kind === "goTo" && action.end === "end";
      if (takes && at.caret === at.text.length && this.view.suggestion !== "") {
        this.act({ kind: "send", bytes: this.arrow("C") });
        return true;
      }
      const edit = known ? toLineEnd(action, at) : null;
      if (edit) this.change(edit);
      if (known) return true;
      this.waiting.push({ kind: "edge", action, since: this.now() });
      this.advance();
      return true;
    }
    const end = action.end === "start" ? 0 : at.text.length;
    if (action.kind === "goTo") {
      // Every shell that suggests something takes it over with the arrow.
      if (action.bytes === null && at.caret === end && this.view.suggestion !== "") {
        this.act({ kind: "send", bytes: this.arrow("C") });
        return true;
      }
      // At the end the key may have a use: taking over what the shell suggests.
      return (at.caret !== end || end === 0) && this.moveTo(end);
    }
    // At the end of the line, every shell deletes all of it with this one.
    if (action.bytes === TO_START && at.caret === at.text.length) return false;
    if (at.caret === end) return certain;
    const { caret } = at;
    return this.change({ start: Math.min(caret, end), end: Math.max(caret, end), text: "" });
  }

  /**
   * The Escape key. Returns what of it goes to the shell, or to what the shell
   * has brought up, and null when it was for the app or for nobody.
   */
  private escape(both: boolean): string | null {
    const can = this.host.can();
    const alone = (can?.escape ?? 0) > 0;
    const { search, line, opened } = this;
    const suggests = this.offerAt(this.ahead.at) !== "";
    if (suggests) this.unwanted = this.ahead.at.text;
    // It has the keys, and closes with this one.
    const apart = this.picker || (opened && (this.isUncovered || this.lostSince !== null));
    if (apart) this.left = true;
    if (apart || (alone && !both)) return ESCAPE;
    if (search || line.searches) return TO_END;
    if (suggests) return null;
    const twice = both || this.now() - this.escaped < TWICE_MS;
    this.escaped = twice ? -Infinity : this.now();
    return twice && can?.escapes ? TWO_ESCAPES : null;
  }

  /**
   * The line is empty, for certain, and nothing else is going on. Control+C
   * would only leave a row behind.
   */
  private get rests(): boolean {
    const { line, place, seen, host } = this;
    if (!place || !this.atPrompt || host.reported().shellBracketedPaste === undefined) return false;
    if (this.waiting.length > 0 || this.asked || this.typedLocal !== null) return false;
    if (this.told || this.leaves || this.unshown || this.search || this.picker) return false;
    if (this.halfKey || host.escapeHangs() || line.waiting || line.mayObey) return false;
    if (this.now() - this.promptedAt < AHEAD_MS || !line.empty || !line.certain) return false;
    this.look(place);
    return this.sees && seen.text === "" && this.seen.text === "" && place.nothingBelow();
  }

  /**
   * A program that is gone was sent an Escape last. Nobody knows whether it has
   * read it or the shell has now. On an empty line Backspace does nothing, and
   * behind an Escape it ends that.
   */
  private freeEscape(): void {
    const { host, line } = this;
    if (!host.escapeHangs() || !this.atPrompt || !line.empty || line.waiting) return;
    if (this.told || this.unshown || this.picker || (host.can()?.escape ?? 0) > 0) return;
    host.send(BACKSPACE);
  }

  private carryOut(action: LineAction): void {
    const { line, place } = this;
    this.freeEscape();
    this.sends();
    this.keyed = action.kind === "send" && action.bytes !== BACKSPACE;
    if (action.kind === "send" && !EDITS.test(action.bytes)) {
      this.strange = true;
      this.halfKey ||= !WHOLE.test(action.bytes) && !(this.left && action.bytes === ESCAPE);
      const known = CLIMBS.has(action.bytes) || /^[\x03\x04\x0c\x1b]/.test(action.bytes);
      if (!known && !this.isUncovered) this.opened = true;
    }
    // The prompt is known from how the line was before the first key. Where it
    // ends may have been found since the last look.
    if (place?.touched === false) {
      this.look(place);
      if (!line.waiting) this.read(place);
    }
    const climbs = action.kind === "send" && CLIMBS.has(action.bytes);
    const searched = line.searches;
    // With a menu below the line these keys go through that.
    const recalls = climbs && (this.recalled !== null || place?.nothingBelow() === true);
    if (action.kind !== "send" || !MOVES.test(action.bytes)) this.recalled = null;
    const { counts } = this;
    const edit = counts ? this.editOf(action) : null;
    this.counted = null;
    if (edit) {
      this.count(edit);
      return;
    }
    switch (action.kind) {
      case "text": {
        const typed = asTyped(action.text);
        if (typed === null) return;
        line.type(typed);
        place?.typed();
        this.host.send(typed);
        break;
      }
      case "send":
        if (action.bytes === BACKSPACE) {
          line.erase();
          place?.typed();
        } else {
          line.key(action.bytes, this.left);
          place?.keySent();
        }
        if (recalls || (searched && !line.searches)) this.recalled = this.writes;
        if (action.bytes === CTRL_C) this.endSearch();
        this.host.send(action.bytes);
        if (counts && EDITS.test(action.bytes) && !MOVES.test(action.bytes)) this.host.send(REDRAW);
        break;
      case "submit":
        this.submit(action.bytes);
        break;
    }
  }

  private submit(bytes: string): void {
    const { line, place } = this;
    const terminal = this.host.terminal();
    const reported = this.host.reported();
    const watched = line.waiting;
    const whole =
      this.told !== null ||
      (place !== null && place.see(this.host.readLine()).whole && place.nothingBelow());
    const { text } = line.shown;
    const { sees } = this;
    const name = line.enter(reported.phase === "prompt", whole);
    if (name !== null) this.host.named(name);
    // While it is not clear what the Enter before this one did, the command it
    // was pressed on can still turn out to go on in another line.
    if (!watched) this.takeBack = () => undefined;
    if (name !== null && terminal && sees && this.atPrompt && !this.byApp && this.host.suggests()) {
      // With a blank in front of it, it is not to be kept.
      this.takeBack = historyOf(terminal).note(text.startsWith(name) ? name : text);
    }
    if (terminal && line.waiting && !watched) {
      this.entered?.row?.dispose();
      this.entered = { row: terminal.registerMarker(0), reported, writes: this.writes };
    }
    place?.keySent();
    this.endSearch();
    // What the command prints appears at the bottom.
    terminal?.scrollToBottom();
    this.host.send(bytes);
  }

  private look(place: LinePlace): void {
    if (this.told && !this.line.searches && !this.line.waiting) {
      this.search = null;
      this.seen = seenOf(this.told);
      return;
    }
    const seen = place.see(this.host.readLine());
    const { text } = seen;
    this.seen = text === null ? seen : withBlanks({ ...seen, text }, this.line.candidates);
    const { counted } = this;
    if (counted && hasSign(counted.text) && place.endsWith(counted.text)) this.seen = seenOf(counted);
    const terminal = this.host.terminal();
    if (this.line.searches) this.searchedAt = this.now();
    if (!terminal || this.now() - this.searchedAt >= SEARCHED_MS) {
      this.search = null;
      return;
    }
    this.search = readSearch(terminal, this.seen);
    if (this.search) {
      const { match, caret } = this.search;
      this.seen = { ...NOWHERE, text: match, behind: match.slice(caret), whole: true, sure: true };
    } else if (looksLikeSearch(this.seen.text ?? "")) {
      this.seen = NOWHERE;
    }
  }

  private endSearch(): void {
    this.search = null;
    this.picker = false;
  }

  /**
   * A search was asked for, and what the terminal shows for it is neither one
   * nor the line by itself.
   */
  private picks(place: LinePlace): boolean {
    if (this.search) return (this.picker = false);
    const { whole, sure, text } = this.seen;
    const alone = text !== null && whole && sure && place.nothingBelow();
    if (alone) return (this.picker = false);
    this.picker ||= this.line.searches;
    return this.picker;
  }

  private read(place: LinePlace): void {
    const { seen, line } = this;
    if (this.unshown) {
      line.read(null, "", false);
      return;
    }
    const told = line.searches ? null : (this.told ?? this.leaving(place));
    if (told) {
      this.lostSince = this.recalled = null;
      this.readWrites = this.writes;
      line.tells(told, told.suggestion, told.obeys, this.fresh);
      this.fresh = false;
      return;
    }
    // Only the row of the cursor can be told, and the line does not reach it:
    // a command of several lines, or a screen that is being drawn again. In
    // such a command the cursor can be on the first line, and that is not all
    // of it either. What stands below may also be a menu, though.
    const suspect =
      this.isUncovered ||
      line.mayObey ||
      (this.recalled !== null && this.writes > this.recalled);
    const several = suspect && !this.search && !place.nothingBelow();
    const lost =
      this.picks(place) ||
      seen === NOWHERE ||
      (seen.text !== null && place.touched && (!seen.whole || several));
    if (!lost) this.lostSince = null;
    else this.lostSince ??= this.now();
    if (lost && !this.lost(LOST_MS)) return;
    const wrote = this.writes !== this.readWrites;
    this.readWrites = this.writes;
    if (lost) {
      line.read(null, "", wrote);
    } else if (seen.sure && !seen.whole) {
      // Nothing was typed yet. What stands below was left there by something else.
      line.read(inFrontOf(seen), "", wrote);
    } else {
      line.read(seen.text, seen.behind, wrote, seen.faint, seen.alike);
    }
  }

  /** The single line that the shell has told, for as long as the terminal does not show it. */
  private leaving(place: LinePlace): ToldLine | null {
    const { leaves, seen, line } = this;
    if (!leaves) return null;
    const { text } = leaves.line;
    const shown = seen.whole && seen.sure && place.nothingBelow() && seen.text !== null;
    const there =
      shown && [text, ...line.candidates].some((one) => one.trimEnd() === seen.text?.trimEnd());
    const over = !this.fresh && this.now() - leaves.since >= LEAVES_MS;
    if ((there && !this.fresh) || over) {
      this.leaves = null;
      return null;
    }
    this.lookAgain(LOOK_MS);
    return leaves.line;
  }

  private lost(ms: number): boolean {
    return this.lostSince !== null && this.now() - this.lostSince >= ms;
  }

  private uncover(uncovered: boolean): void {
    if (uncovered === this.isUncovered) return;
    this.isUncovered = uncovered;
    // The user is told to look at it.
    if (uncovered) this.host.terminal()?.scrollToBottom();
    this.host.uncover(uncovered);
  }

  /** Shows the line what the last Enter has led to so far, and comes back when it asks. */
  private lookAfterEnter(terminal: Terminal, place: LinePlace, reported: PromptState): void {
    const { entered, line } = this;
    if (!entered) return;
    const row = entered.row?.isDisposed === false ? entered.row.line : null;
    const again = line.look({
      ran:
        reported.phase === "running" ||
        reported.commandEpoch !== entered.reported.commandEpoch,
      prompted: reported !== entered.reported,
      wrote: this.writes !== entered.writes,
      rowsBelow: row === null ? 0 : place.rowsBelow(row),
      column: terminal.buffer.active.cursorX,
      line: this.seen.text,
    });
    if (again !== null) {
      this.lookAgain(again);
      return;
    }
    // It has not run, or not yet: what was entered is not a whole command.
    if (line.goesOn || (line.mayObey && line.name === "")) this.takeBack();
    this.takeBack = () => undefined;
    if (line.goesOn) {
      // The command goes on in a line of its own, with a prompt of its own.
      this.untold();
      place.prompted();
      this.look(place);
    }
  }

  /** Looks at the terminal again after `ms`, whatever happens until then. */
  private lookAgain(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), ms);
  }
}

/** The line is `text`, as far as can be seen. `loose`: but for its blanks. */
function isStill(text: string, at: LineAt, loose: boolean): boolean {
  const solid = (line: string) => line.replaceAll(" ", "");
  if (loose) return solid(text) === solid(at.text);
  return shows({ text, caret: at.caret }, at);
}

function seenOf({ text, caret }: LineAt): SeenLine {
  const behind = text.slice(caret);
  return { text, behind, whole: true, sure: true, faint: 0, alike: behind !== "", gaps: [] };
}

function inFrontOf({ text, behind }: SeenLine): string | null {
  return text && text.slice(0, text.length - behind.length);
}

/** What `action` makes of the line. Null when only the shell can tell. */
/**
 * What a key for an end of the line does in one of several: the ends are those
 * of the line that the cursor is in. Null when that is nothing.
 */
function toLineEnd({ kind, end }: ToEnd, { text, caret }: LineAt): LineEdit | null {
  const toStart = end === "start";
  let to = toStart ? lineStart(text, caret) : lineEnd(text, caret);
  if (kind === "goTo") return to === caret ? null : { start: to, end: to, text: "" };
  // Where nothing is left to delete, it is the line end in between.
  if (to === caret) to = toStart ? Math.max(0, to - 1) : Math.min(text.length, to + 1);
  return to === caret ? null : { start: Math.min(caret, to), end: Math.max(caret, to), text: "" };
}

/** What a key for one character does, where that is all that a person takes for one. Null for other keys. */
function editBeside(bytes: string, at: LineAt): LineEdit | null {
  const way = BESIDE.get(bytes);
  const one = way && characterBeside(at, way.before);
  if (!way || !one) return null;
  const start = way.before ? at.caret - one.length : at.caret;
  const end = start + one.length;
  const to = way.before ? start : end;
  return way.deletes ? { start, end, text: "" } : { start: to, end: to, text: "" };
}

function outcomeOf(action: LineAction, at: LineAt, { vi, breaks }: KeySense): LineAt | null {
  if (action.kind === "text") return typedAt(at, action.text);
  if (action.kind !== "send") return null;
  if (action.bytes !== BACKSPACE) return outcomeOfKey(action.bytes, at, { vi, breaks });
  const { caret } = at;
  const gone = plainBefore(at);
  return gone === null ? null : editedAt(at, { start: caret - gone.length, end: caret, text: "" });
}

const lines = new Map<string, SessionLine>();

/** Names the line that text for a session goes into. Returns what takes it back. */
export function registerLine(sessionId: string, line: SessionLine): () => void {
  lines.set(sessionId, line);
  return () => {
    if (lines.get(sessionId) === line) lines.delete(sessionId);
  };
}

/**
 * Puts `text` into a session's line, in the place of `range` or at the cursor.
 * Everything that has text for the line and is not a key goes through here:
 * a suggestion that was accepted, an entry of the history, a file that was
 * dropped. Nothing in it can run: text with a control character takes the way
 * of a paste, unchanged, where it is cleaned and the user is asked.
 *
 * False when the session has no line to put it into, or the change cannot be
 * made with certainty. Then nothing was sent.
 */
export function insertText(
  sessionId: string,
  range: { start: number; end: number } | null,
  text: string,
  source: PasteSource,
): boolean {
  return lines.get(sessionId)?.insertText(range, text, source) ?? false;
}
