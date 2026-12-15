import type { IMarker, Terminal } from "@xterm/xterm";
import type { TerminalBlockPhase } from "../lib/generated/TerminalBlockPhase";
import { getTerminalBlocksUi, subscribeTerminalBlocksUi } from "../lib/prefs";
import {
  getTerminalCwd,
  getTerminalGitBranch,
  getTerminalInstance,
  getTuiState,
  markAgentLaunched,
  resetTuiState,
} from "./registry";
import { rowsMissing } from "./missingRows";
import { isSessionMultiplexed } from "./paste";
import { forgetScreen, keepsScreen, noteDrawnAnew, screenResized, screenTaken } from "./takenScreen";
import { actionCwd, placeToShow } from "./sessionPlace";
import { askForPromptEnd, isAsked, noteAnswer } from "./blockAsk";
import { disposeBlockOverlay, scheduleBlockOverlaySync } from "./blockOverlay";
import {
  blockId,
  blockNumber,
  boundsOf,
  chosenPlaces,
  leftOf,
  placeOf,
  stepFrom,
  type BlockList,
  type Choice,
  type ChoiceStep,
} from "./blockChoice";
import {
  PROMPT_MAX_ROWS,
  STOPPED,
  holdsControls,
  beforeRightPrompt,
  chromeViewOf,
  distanceBetween,
  endOfLines,
  endOfTyped,
  gridOf,
  joinOutput,
  lineContinues,
  placeCommand,
  printAfter,
  printOf,
  planChrome,
  regionText,
  restOfRegion,
  rightPromptAt,
  rowAbove,
  rowAfterText,
  rowAtText,
  screenInput,
  showsTheRest,
  together,
  topOfLines,
  typedLine,
  verifyRegion,
  type BlockChrome,
  type Distance,
  type GridReader,
  type LabelSource,
  type OutputRows,
  type Placement,
  type RegionRest,
  type RightPrompt,
} from "./blockModel";
import { lower, MarkerCheck, ScrollbackRows, type RowAnchor } from "./blockStore";

// The block model. A block is one command of the shell: the rows of its
// prompt and typed line, its output, its exit status. Everything is driven by
// the marks the shell hooks send (prompt start, end of prompt, command start,
// command end); the screen is read only at positions those marks gave.
//
// Two kinds of session exist and they are treated differently on purpose.
//
// Verified: the hooks are version 2 and every mark carries the session's
// key, so the marks really come from the shell. Its prompt-start mark says so
// (`integration`), its command-start mark carries the command line
// (`command`). Such a block gets a label (the shell's own text) and its
// prompt rows may be replaced by a header.
//
// Unverified: anything else, including every session started by a version of
// the app that shipped the first hooks. Any program can print these marks.
// Such a block keeps its rows and its exit status, and nothing more: no row
// is replaced, no label is shown, no command can be inserted from it.

/** What the shell reported with a command start (verified sessions only). */
export interface ShellCommandReport {
  text: string;
  /** Cut at the hook's length limit. */
  truncated: boolean;
  /** Only part of the line (bash could report just its first command). */
  partial: boolean;
  /** Reported after the command ran, at the next prompt. */
  late: boolean;
}

/** What a version 2 hook says about itself at a prompt start (verified
 * sessions only). */
export interface ShellIntegrationReport {
  version: number;
  shell: string;
  /** Whether the shell's line editor has bracketed paste on at this prompt. */
  bracketed_paste: boolean | null;
}

/** What comes with a mark besides its phase and exit status. */
export interface BlockPhaseDetail {
  command?: ShellCommandReport | null;
  integration?: ShellIntegrationReport | null;
  /** When the mark arrived (ms since the epoch). */
  at?: number;
}

interface BlockMeta {
  cwd?: string;
  /** The same as it is shown: `~` stands for the home of the session's account. */
  shownCwd?: string;
  /** The same again, where a path in the output may be looked up in it. */
  folder?: string;
  gitBranch?: string;
  /** null: the command was reported after it ran, its start is not known. */
  startedAt: number | null;
  endedAt?: number;
}

interface SessionBlockContext {
  waiting?: boolean;
  waitingMessage?: string;
  isAgentSession?: boolean;
  onReview?: () => void;
  onJumpToAgent?: () => void;
}

type CycleState = "idle" | "prompt" | "input" | "running";

interface EndOfPrompt {
  marker: IMarker;
  col: number;
  /** Cells from the start of the line the prompt ends in. */
  cells: number;
  /** "exact": the mark arrived there. "sampled": where the cursor came to
   * rest (the mark outran the prompt text, as it does through tmux). */
  quality: "exact" | "sampled";
}

/**
 * A place in a line of text. A resize lays a line that takes several rows out
 * anew, so the place is kept as the row its line starts on and the number of
 * cells from there.
 */
interface Place {
  line: RowAnchor;
  cells: number;
  /** Its own row and column in a terminal of that width: where the place is
   * once the start of its line has left the scrollback. null: the line starts
   * on that row. */
  own: { row: RowAnchor; col: number; cols: number } | null;
  /** Nothing ended here: the rows below were erased, and this is as far as it
   * is there still. */
  cut?: boolean;
}

interface Block {
  id: string;
  /** Its place among the blocks that can be chosen, counted from the first one
   * of the session. */
  ordinal: number;
  kind: "command" | "promptOnly";
  verified: boolean;
  /** Its prompt was there before this tab: see `promptFound`. */
  found: boolean;
  /** The label, and the text every action uses. "" when not known. */
  command: string;
  /** What the shell reported, kept when the screen showed something else. */
  shellText: string | null;
  source: LabelSource;
  incomplete: boolean;
  late: boolean;
  exitCode: number | null;
  running: boolean;
  cwd: string | undefined;
  /** `cwd`, if the shell signed the report of it (`actionCwd`). */
  folder?: string;
  branch: string | undefined;
  startedAt: number | null;
  endedAt: number | null;
  /** First row of the prompt region. */
  a: RowAnchor;
  aCol: number;
  /** Rows of the prompt region when it was placed. */
  regionRows: number;
  /** Text of the prompt region, to recognise its rows later. */
  regionLogical: string[] | null;
  /** How many of its lines are the prompt's alone, above the one the command
   * was typed on. */
  headLines: number;
  /** What is on screen of that region, where its first rows are above the
   * screen of tmux. `a` is the first row of the screen then. */
  rest: RegionRest | null;
  /** tmux keeps its rows above its screen and may show them again. */
  away: boolean;
  /** The prompt region may be replaced by one element. */
  coverable: boolean;
  /** The row above the screen the command started on, to tell a start that was
   * cleared from one that left the scrollback. null when there was none, and
   * once the command ended with its start in place. */
  above: RowAnchor | null;
  /** First row of the output. */
  out: RowAnchor | null;
  /** Where the output ended. */
  d: Place | null;
  /** How far above the start of the next prompt it stands; null while that is
   * not known. See `align`. */
  below: { a: Distance; d: Distance | null; out: number } | null;
  /** There was text in the output when it ended. */
  printed: boolean;
  /**
   * What an unverified session's command probably is (the line the prompt
   * box submitted, or a guess from the screen). Only ever used to decide
   * whether a full-screen program or an agent is running. Never shown.
   */
  hint: string;
  /** The command start arrived before all of the line it runs was on screen:
   * what was read of that line may be only its beginning. */
  ahead: boolean;
  /** What placement reads, kept while it may be tried again. */
  anchors: {
    b: { marker: IMarker; col: number } | null;
    c: IMarker | null;
    prompt: string[] | null;
    right: RightPrompt | null;
    cut: boolean;
  } | null;
  rule: Placement["rule"];
  disagrees: boolean;
  settle: { until: number; left: number } | null;
}

interface LiveCycle {
  verified: boolean;
  /** Its prompt was there before this tab: see `promptFound`. */
  found: boolean;
  integration: ShellIntegrationReport | null;
  /** First row of the prompt. */
  a: IMarker;
  aCol: number;
  /** A block owns `a` now. */
  aTaken: boolean;
  /** No prompt start was seen: `a` is the row the command started on. */
  unanchored: boolean;
  b: EndOfPrompt | null;
  /** The end-of-prompt mark came but its position could not be used; the
   * cursor is sampled while the prompt is drawn, until the user types. */
  bPending: boolean;
  bAt: number;
  /** The first of those marks came where the prompt's text had yet to come. */
  bEarly: boolean;
  inputSeqAtB: number;
  typedAhead: boolean;
  /** What the prompt reads, up to its end (see `regionText`); null while that
   * is not known, or when it is blank. */
  promptText: string[] | null;
  /** The same where the shell did not prove that it is its prompt: only ever
   * used to find the prompt again (see `followPrompt`). */
  looks: string[] | null;
  /** Lines from the prompt-start mark to the end of the prompt; 0 while the
   * end is not known. */
  promptLines: number;
  /** Rows from the prompt's first row down to the cursor, as of the last
   * chunk the terminal parsed (see `reanchorIfLost`). */
  toCursor: number | null;
  /** Its rows were wiped and it was found again: the blocks above it may be
   * back as well. */
  refound: boolean;
  /** The line of several lines that the prompt box has, if it has one, and what
   * this was before: the shell tells its line first, and then draws it. */
  inBox: readonly (string | null)[];
  /** The box has the last line of a command whose first ones were sent. */
  restInBox: boolean;
  /** Rows below the marks that turned out not to be the prompt's. */
  passed: number;
  /** Those rows are the rest of the output before the marks. */
  outran: boolean;
  redraws: number;
  /** How often something went to the first row of the screen, to draw from there
   * down: since the prompt started, and once a command runs since that did. */
  homes: number;
  /** The last time it did, or a key was pressed, and `inputSeq` then. */
  homedAt: number;
  homedAtInput: number;
  /** What the rows above the cursor read when tmux began to draw the screen a
   * command runs in, until it is done. */
  before: string[] | null;
  /** The first row of the screen, once nothing has gone there for a while. */
  top: IMarker | null;
  startedAt: number;
  /** The command this cycle started, while it runs. */
  block: Block | null;
}

interface PendingPhase {
  phase: TerminalBlockPhase;
  exitCode: number | null;
  command: ShellCommandReport | null;
  integration: ShellIntegrationReport | null;
  at: number;
}

interface BlockTracker {
  state: CycleState;
  live: LiveCycle | null;
  /** Where the last command ended, until the next prompt starts. */
  posD: { marker: IMarker; col: number } | null;
  /** Finished commands and prompts left without a command, oldest first. They
   * stay as long as a row of theirs does. */
  blocks: Block[];
  /** How many of them, from the oldest on, are above the screen: their rows
   * are followed by `rows`, not by markers of their own. */
  cold: number;
  rows: ScrollbackRows | null;
  markers: MarkerCheck | null;
  /** The last command that ended. "Run the last block again" works when its
   * rows are gone, too. */
  newest: Block | null;
  /** Listeners on the session's terminal. */
  watch: Array<{ dispose(): void }>;
  /** The terminal shows what tmux or the like draws, which can draw the screen
   * again with every row in another place. `watchRows` tells it. */
  redrawn: boolean;
  /** It showed since the last prompt started. */
  redraws: boolean;
  /** It started to draw all of the screen again since the blocks were last put
   * on their rows. */
  drawnAgain: boolean;
  /** When it began to, by `Date.now()`; 0: it is done. */
  drawnAt: number;
  /** Where the commands were when a program took the screen: so many rows below
   * the first one of it. */
  stood: ReadonlyMap<Block, number>;
  /** It has drawn them since the window changed its size. */
  drawnForSize: boolean;
  /** The size changed, and nothing says yet that the shell has drawn its
   * prompt for the new one. */
  resized: boolean;
  /** `inputSeq` at that moment. */
  resizedAtInput: number;
  /** Where the rows on screen are is not known: see `align`. */
  adrift: boolean;
  /** Something came since the command that runs was looked for. */
  stirred: boolean;
  pending: PendingPhase[];
  context: SessionBlockContext;
  onRerun?: (command: string) => void;
  nextId: number;
  /** The blocks that can be chosen so far. */
  choosable: number;
  /** The chosen blocks; null: none is. */
  choice: Choice | null;
  /** When true, leave the live prompt uncovered (input-box mirror failed). */
  uncoverLivePrompt: boolean;
  /** Counts prompts, to tie a submitted line to the prompt it was typed at. */
  cycle: number;
  hints: Array<{ text: string; at: number; cycle: number }>;
  /** Counts the user's own input; see `noteUserInput`. */
  inputSeq: number;
  inputReported: boolean;
  /** Some of it came before the prompt that is awaited: the shell draws it
   * behind that prompt, unless the command that runs reads it. */
  typedAhead: boolean;
  /** What the app knew of the pane before any mark arrived. */
  seed: { state: "prompt" | "running" | "tui"; command?: string } | null;
  /** A mark was applied: the shell has spoken. */
  marksSeen: boolean;
  /** How many lines the last prompts took, newest last (see `promptHeight`). */
  promptLines: { shell: string; counts: number[] };
  /** The right prompt, as it was last seen beside a prompt. */
  right: RightPrompt | null;
  /** Finished commands whose rows show another text than the shell reported. */
  disagreements: number;
}

export type BlockChromeEntry = {
  id: string;
  kind: "active" | "ok" | "failed";
  /** What the entry is: a command, a prompt that was left without running
   * anything, or the prompt being typed at. */
  entry: "command" | "promptOnly" | "live";
  /**
   * How it ended. "unknown": it ended and the shell did not say how.
   * "stopped": the user ended it with Ctrl+C. "none": nothing ran.
   */
  status: "running" | "ok" | "failed" | "stopped" | "unknown" | "none";
  /** The live prompt: nothing has started running yet. */
  composing?: boolean;
  running: boolean;
  /** The shell proved who it is and said where its prompt ends. Only then
   * is there a label, and only then may rows be replaced. */
  verified: boolean;
  /** First row of the block: where its prompt starts. Negative when its
   * rows are gone. */
  promptLine: number;
  /** Last row of the prompt and typed line. */
  commandLine: number;
  /** Last row of the block (the cursor row while it runs). */
  endLine: number;
  /** The label and the text of every action; "" when not known. */
  commandText: string;
  source: LabelSource;
  /** The label is not the whole command. */
  incomplete: boolean;
  /** What was typed on rows promptLine..commandLine, and the line of the prompt
   * before it, may be replaced by one element. */
  coverable: boolean;
  /** Text of those rows when they were placed (see `regionText`). */
  regionLogical: string[] | null;
  /** How many of these lines, from the first on, are the prompt's alone. They
   * stay as the shell drew them. */
  headLines: number;
  /** Of the prompt being typed at: the rows that the prompt box has as well,
   * where those are not its own and those of one line behind it. */
  boxed?: { from: number; to: number } | null;
  /** The rows of its prompt and typed line have left the scrollback, and rows
   * of its output have not: those are 0..endLine. */
  startGone: boolean;
  /** Why the command cannot be inserted at the prompt again; null: it can. */
  rerunBlocked: string | null;
  /** What there is to copy of its output. "unreadable": it printed something,
   * and its rows are gone or can no longer be told from others. */
  output: "some" | "none" | "unreadable";
  exitCode: number | null;
  meta: BlockMeta;
  lineCount: number;
  /** Its place in the list of blocks that can be chosen, from 1 on, and how many
   * there are. */
  place?: { at: number; of: number };
};

export type BlockChromeSnapshot = {
  sessionId: string;
  blocks: BlockChromeEntry[];
  context: SessionBlockContext;
  /** Active live prompt should not be covered (mirror fallback). */
  uncoverLivePrompt: boolean;
  /** A command is executing (command start seen, no end yet). */
  running: boolean;
  /** Something may draw on every row of the screen: what stands on one of them
   * did not have to come there as output. */
  painted: boolean;
  /** The chosen blocks: the numbers in the ids of the first and the last one,
   * and the one the keyboard is at. */
  choice?: { first: number; last: number; focus: string } | null;
};

/** Rows to the next prompt that are counted to find a block again. What is
 * further above it is not on a screen together with it. */
const NEAR_ROWS = 2000;
/** Blocks whose rows tmux has above its screen are looked for again as long as
 * no more than this many blocks have markers of their own. */
const AWAY_BLOCKS = 100;
/** Prompts remembered to tell how tall a prompt is. */
const PROMPT_SAMPLES = 5;
/** Rows above the cursor on which the prompt of a command of several lines is
 * looked for. */
const TYPED_ROWS = 40;
const SETTLE_TRIES = 4;
const SETTLE_MS = 250;
const HINT_MAX_AGE_MS = 30_000;

const trackers = new Map<string, BlockTracker>();
const blockListeners = new Map<string, Set<() => void>>();

function ensure(sessionId: string): BlockTracker {
  let tracker = trackers.get(sessionId);
  if (!tracker) {
    tracker = {
      state: "idle",
      live: null,
      posD: null,
      blocks: [],
      cold: 0,
      rows: null,
      markers: null,
      newest: null,
      watch: [],
      redrawn: false,
      redraws: false,
      drawnAgain: false,
      drawnAt: 0,
      stood: new Map(),
      drawnForSize: true,
      resized: false,
      resizedAtInput: 0,
      adrift: false,
      stirred: false,
      pending: [],
      context: {},
      nextId: 0,
      choosable: 0,
      choice: null,
      uncoverLivePrompt: false,
      cycle: 0,
      hints: [],
      inputSeq: 0,
      inputReported: false,
      typedAhead: false,
      seed: null,
      marksSeen: false,
      promptLines: { shell: "", counts: [] },
      right: null,
      disagreements: 0,
    };
    trackers.set(sessionId, tracker);
  }
  return tracker;
}

function nextBlockId(tracker: BlockTracker): string {
  tracker.nextId += 1;
  return blockId(tracker.nextId);
}

function notify(sessionId: string): void {
  blockListeners.get(sessionId)?.forEach((fn) => fn());
}

function syncChrome(sessionId: string): void {
  const tracker = trackers.get(sessionId);
  // Its rows are the program's now, and nothing of a block is seen.
  if (tracker?.choice && rowsAreTaken(sessionId)) tracker.choice = null;
  scheduleBlockOverlaySync(sessionId);
  notify(sessionId);
}

/** TUI signals (DEC 2026, mouse, cursor) change what the session shows. */
export function notifyTuiChange(sessionId: string): void {
  syncChrome(sessionId);
}

/**
 * Whether a full-screen program draws the session: Claude Code, Codex, vim,
 * htop… The keys are the program's then, and so are the rows it draws on. Which
 * those are is asked of `rowsAreTaken` and, for a program that draws in the
 * normal screen, of the rows themselves: see `planChrome`.
 *
 * Signals, any one suffices:
 * - xterm alternate buffer (plain vim/htop without tmux),
 * - the app launched an agent CLI as the session command (project run),
 * - the running command is a known agent CLI (`claude` typed in a shell)
 *   or a classic full-screen program (vim, htop, less…) — under tmux with
 *   the alternate screen disabled those never reach xterm's alt buffer,
 * - DEC 2026 synchronized output or mouse tracking seen since the last
 *   shell prompt,
 * - the host has said that a program has the other screen of tmux, whatever
 *   the command is called that started it,
 * - the app said so before any mark arrived (`seedPromptState`).
 *
 * Deliberately NOT a signal: cursor hidden (`?25l`). npm/cargo/pip hide it
 * for progress bars, and toggling the prompt panel on every build would be
 * a layout jump on ordinary commands.
 */
export function sessionFullScreen(sessionId: string): boolean {
  const terminal = getTerminalInstance(sessionId);
  if (terminal?.buffer.active.type === "alternate") return true;
  if (trackers.get(sessionId)?.seed?.state === "tui" || keepsScreen(sessionId)) return true;
  const tui = getTuiState(sessionId);
  if (!tui) return false;
  if (tui.agentLaunched || tui.sync || tui.mouse) return true;
  return sessionRunsScreenCommand(sessionId);
}

/**
 * Whether every row is a program's: it has the other screen, or the app started
 * it in place of a shell, and nothing of a block is drawn. A program that draws
 * in the normal screen, below the prompt it was started at, leaves the rows
 * above it alone, and the commands there keep their headers.
 */
export function rowsAreTaken(sessionId: string): boolean {
  if (getTerminalInstance(sessionId)?.buffer.active.type === "alternate") return true;
  if (trackers.get(sessionId)?.seed?.state === "tui") return true;
  return getTuiState(sessionId)?.agentLaunched ?? false;
}

/**
 * Whether every key is for the program that runs: a full-screen program, or
 * a shell on another machine. That shell has its own line editor, so a line
 * cannot be composed in the prompt box for it. What it prints is output like
 * any other: the commands that ran before it keep their headers.
 */
export function sessionWantsRawInput(sessionId: string): boolean {
  return sessionFullScreen(sessionId) || sessionRunsRemoteShell(sessionId);
}

/** True while a full-screen program owns the terminal. */
export function sessionScreenApp(sessionId: string): boolean {
  return sessionFullScreen(sessionId);
}

function lineOf(marker: RowAnchor | null | undefined): number | null {
  if (!marker || marker.isDisposed) return null;
  return marker.line;
}

function cursorOf(terminal: Terminal): { row: number; col: number } {
  const buf = terminal.buffer.normal;
  return { row: buf.baseY + buf.cursorY, col: buf.cursorX };
}

/**
 * A marker on `row` of the normal screen. While the alternate screen is
 * shown no row of the normal screen can be marked: the marker comes back
 * disposed, so whatever it anchors has no rows and is not drawn.
 */
function markerAt(terminal: Terminal, row: number): IMarker {
  const active = terminal.buffer.active;
  if (active.type !== "normal") {
    const dead = terminal.registerMarker(0);
    dead.dispose();
    return dead;
  }
  return terminal.registerMarker(row - (active.baseY + active.cursorY));
}

/** A marker on the last row that has left the screen upwards. */
function rowAboveScreen(terminal: Terminal): IMarker | null {
  const { baseY } = terminal.buffer.normal;
  return baseY > 0 ? markerAt(terminal, baseY - 1) : null;
}

function placeAt(terminal: Terminal, pos: { row: number; col: number }): Place {
  const buf = terminal.buffer.normal;
  let row = pos.row;
  while (row > 0 && buf.getLine(row)?.isWrapped) row -= 1;
  return {
    line: markerAt(terminal, row),
    cells: (pos.row - row) * terminal.cols + pos.col,
    own:
      row === pos.row
        ? null
        : { row: markerAt(terminal, pos.row), col: pos.col, cols: terminal.cols },
  };
}

function disposePlace(place: Place | null): void {
  place?.line.dispose();
  place?.own?.row.dispose();
}

function whereIs(
  terminal: Terminal | undefined,
  place: Place | null,
): { row: number; col: number } | null {
  if (!terminal || !place) return null;
  const row = lineOf(place.line);
  if (row === null) {
    const { own } = place;
    const ownRow = own?.cols === terminal.cols ? lineOf(own.row) : null;
    return own && ownRow !== null ? { row: ownRow, col: own.col } : null;
  }
  return { row: row + Math.floor(place.cells / terminal.cols), col: place.cells % terminal.cols };
}

/** Whether a row of the block is still there. */
function hasRows(block: Block): boolean {
  return (
    lineOf(block.a) !== null ||
    lineOf(block.out) !== null ||
    lineOf(block.d?.line) !== null ||
    lineOf(block.d?.own?.row) !== null
  );
}

/** The row below which nothing of a block is; null when that is not known. */
function lastRowOf(terminal: Terminal, tracker: BlockTracker, index: number): number | null {
  const { blocks, live } = tracker;
  const block = blocks[index];
  const a = lineOf(block.a);
  if (block.kind === "promptOnly") return a === null ? null : a + block.regionRows - 1;
  const end = whereIs(terminal, block.d);
  if (end) return end.row;
  // Its end was deleted: the first row that is left of what came after it.
  for (let i = index + 1; i < blocks.length; i++) {
    const row = firstRowOf(terminal, blocks[i]);
    if (row >= 0) return row;
  }
  const running = live?.block ? firstRowOf(terminal, live.block) : -1;
  return running >= 0 ? running : lineOf(live?.a);
}

/** The row a block starts on, or the first row that is left of it. */
function firstRowOf(terminal: Terminal, block: Block): number {
  return lineOf(block.a) ?? lineOf(block.out) ?? whereIs(terminal, block.d)?.row ?? -1;
}

/** Gives every row a block knows to `follow`, top to bottom. */
function eachRow(block: Block, follow: (row: RowAnchor) => RowAnchor): void {
  if (block.above) block.above = follow(block.above);
  block.a = follow(block.a);
  if (block.out) block.out = follow(block.out);
  if (block.d) {
    const { own } = block.d;
    block.d.line = follow(block.d.line);
    if (own) own.row = follow(own.row);
  }
}

/**
 * Keeps the list in step with the rows. A block that is above the screen
 * altogether gives its markers back: `ScrollbackRows` follows its rows from
 * then on. One whose rows do not show it any more at that moment is dropped,
 * nothing can put it right again up there. And a block goes when the last of
 * its rows leaves the scrollback. Looks at one block while nothing changed.
 */
function tidy(terminal: Terminal, tracker: BlockTracker): void {
  dropGone(tracker);
  if (terminal.buffer.active.type !== "normal") return;
  // What goes up can be the pages of a full-screen program: they say nothing
  // about the blocks, which are found again once it has ended.
  if (tracker.drawnAgain && tracker.blocks.length - tracker.cold < AWAY_BLOCKS) return;
  const { baseY } = terminal.buffer.normal;
  while (tracker.cold < tracker.blocks.length) {
    const last = lastRowOf(terminal, tracker, tracker.cold);
    if (last === null || last >= baseY) return;
    const block = tracker.blocks[tracker.cold];
    // tmux may show it again, with those after it that are above the screen now.
    const waits = block.away && !hasRows(block);
    if (waits && tracker.blocks.length - tracker.cold < AWAY_BLOCKS) return;
    if (!hasRows(block) || !standsAtItsRows(terminal, tracker, tracker.cold)) {
      drop(tracker, tracker.cold);
      continue;
    }
    const rows = (tracker.rows ??= new ScrollbackRows(terminal));
    eachRow(block, (marker) => {
      const row = lineOf(marker);
      const held = row === null ? null : rows.hold(row);
      if (!held) return marker;
      marker.dispose();
      return held;
    });
    tracker.cold += 1;
  }
}

/** Takes one block out. The one before it is as far above the one after it as
 * the two distances say. */
function drop(tracker: BlockTracker, index: number): void {
  const [block] = tracker.blocks.splice(index, 1);
  disposeBlock(block);
  if (canChoose(block)) {
    // What is above the screen stays, so few come after it.
    for (const later of tracker.blocks.slice(index)) later.ordinal -= 1;
    if (tracker.live?.block) tracker.live.block.ordinal -= 1;
    tracker.choosable -= 1;
  }
  const before = tracker.blocks[index - 1];
  if (!before?.below) return;
  const { a, d } = before.below;
  before.below = block.below && {
    ...before.below,
    a: together(a, block.below.a),
    d: d && together(d, block.below.a),
  };
}

/** Takes out the oldest blocks, whose rows have left the scrollback. */
function dropGone(tracker: BlockTracker): void {
  let gone = 0;
  while (gone < tracker.cold && !hasRows(tracker.blocks[gone])) gone += 1;
  if (gone === 0) return;
  // What follows its rows keeps a list of them and has to be told.
  for (const block of tracker.blocks.splice(0, gone)) disposeBlock(block);
  tracker.cold -= gone;
}

/** Whether a block that is about to leave the screen is between its
 * neighbours and its rows still show it. */
function standsAtItsRows(terminal: Terminal, tracker: BlockTracker, index: number): boolean {
  const block = tracker.blocks[index];
  const a = lineOf(block.a);
  if (a === null) return true;
  const before = index > 0 ? firstRowOf(terminal, tracker.blocks[index - 1]) : -1;
  const next = startBelow(tracker, index);
  if (a < before || (next !== null && next.row <= a)) return false;
  const reads = block.rest?.lines ?? block.regionLogical;
  return !reads || verifyRegion(gridOf(terminal), a, reads) !== null;
}

/** A taller terminal takes rows back from the scrollback, and a program may
 * write on them again: the blocks there get markers of their own. `from`: the
 * first such row. */
function takeBack(terminal: Terminal, tracker: BlockTracker, from = terminal.buffer.normal.baseY): void {
  if (tracker.cold === 0 || terminal.buffer.active.type !== "normal") return;
  const before = tracker.cold;
  while (tracker.cold > 0) {
    const last = lastRowOf(terminal, tracker, tracker.cold - 1);
    if (last !== null && last < from) break;
    eachRow(tracker.blocks[tracker.cold - 1], (held) => {
      const row = lineOf(held);
      if (row === null) return held;
      const marker = markerAt(terminal, row);
      held.dispose();
      return marker;
    });
    tracker.cold -= 1;
  }
  if (tracker.cold !== before) tracker.rows?.retreat();
}

/** After a change of the width: see `MarkerCheck`. */
function putRight(sessionId: string, tracker: BlockTracker): void {
  const by = tracker.markers?.missing() ?? 0;
  if (by === 0) return;
  tracker.rows?.shift(by);
  const { live, posD, blocks } = tracker;
  // Once each: two of them may share one.
  const above = screenTaken(sessionId)?.above;
  const markers = new Set<RowAnchor | null | undefined>([live?.a, live?.b?.marker, posD?.marker, above]);
  for (const block of live?.block ? [...blocks, live.block] : blocks) {
    eachRow(block, (row) => {
      markers.add(row);
      return row;
    });
    markers.add(block.anchors?.b?.marker).add(block.anchors?.c);
  }
  for (const marker of markers) if (marker) lower(marker, by);
}

/** Follows what happens to the rows as a whole. */
function watchRows(sessionId: string, terminal: Terminal, tracker: BlockTracker): void {
  if (tracker.watch.length > 0) return;
  const markers = new MarkerCheck(terminal);
  markers.follow();
  tracker.markers = markers;
  /** The last place the cursor was sent to is on the first row. */
  let homed = false;
  tracker.watch.push(
    terminal.onWriteParsed(() => markers.follow()),
    // Before a full-screen program gets the alternate screen. Behind it no
    // marker can be set.
    terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (modes) => {
      if (modes.some((mode) => mode === 47 || mode === 1047 || mode === 1049)) markers.follow();
      return false;
    }),
    // tmux sets the margins to the whole screen whenever it starts to draw and
    // after every mark it passes on. A shell sets none.
    terminal.parser.registerCsiHandler({ final: "r" }, ([top, bottom]) => {
      const { cursorX, cursorY } = terminal.buffer.active;
      // It goes to the first cell before it does, and draws nothing there.
      if (homed && cursorX === 0 && cursorY === 0 && tracker.live) tracker.live.homes -= 1;
      homed = false;
      if (top === 1 && bottom === terminal.rows && terminal.buffer.active.type === "normal") {
        tracker.redrawn = tracker.redraws = true;
      }
      return false;
    }),
    // It hides the cursor and starts at the first cell when it draws all rows.
    terminal.parser.registerCsiHandler({ final: "H" }, ([row = 1, col = 1]) => {
      const home = Number(row) <= 1 && Number(col) <= 1;
      const hidden = getTuiState(sessionId)?.cursorHidden;
      const anew = home && tracker.redrawn && hidden === true;
      // What it draws for a window of another size is nobody's doing.
      homed = Number(row) <= 1 && tracker.live !== null && !(anew && !tracker.drawnForSize);
      if (homed) goesHome(terminal, tracker, anew);
      if (anew) {
        const by = tracker.state === "running" ? tracker.live?.block : null;
        if (by && isSessionMultiplexed(sessionId)) {
          const named = runsNamedProgram(sessionId);
          const isFirst = noteDrawnAnew(sessionId, terminal, { by, named, forSize: !tracker.drawnForSize });
          if (isFirst) tracker.stood = standing(terminal, tracker, by);
        }
        tracker.drawnAgain = tracker.drawnForSize = true;
        tracker.drawnAt = Date.now();
      } else if (!home && terminal.buffer.active.cursorY === terminal.rows - 1) {
        // From the last row it goes to where the program has its cursor.
        tracker.drawnAt = 0;
      }
      // Where it goes to the start of a row it begins a line there. A row that
      // is full, with the next one drawn after it, is not a line of both.
      if (Number(row) > 1 && Number(col) <= 1 && tracker.drawnAgain && hidden) {
        startsLine(terminal, terminal.buffer.active.baseY + Math.min(Number(row), terminal.rows) - 1);
      }
      return false;
    }),
    terminal.onResize(() => {
      tracker.resized = true;
      tracker.drawnForSize = false;
      tracker.resizedAtInput = tracker.inputSeq;
      tracker.stirred = true;
      putRight(sessionId, tracker);
      takeBack(terminal, tracker);
      screenResized(sessionId, terminal);
    }),
    terminal.buffer.onBufferChange((active) => {
      if (active.type !== "normal") return;
      if (isBlank(terminal)) wiped(sessionId, tracker);
      else takeBack(terminal, tracker);
    }),
  );
}

/** The rows of a session that its blocks stand on. */
export function rowsOfBlocks(sessionId: string): number[] {
  const tracker = trackers.get(sessionId);
  if (!tracker) return [];
  const rows: number[] = [];
  const note = (anchor: RowAnchor | null | undefined): void => {
    const row = lineOf(anchor);
    if (row !== null) rows.push(row);
  };
  for (const block of tracker.live?.block ? [...tracker.blocks, tracker.live.block] : tracker.blocks) {
    eachRow(block, (anchor) => {
      note(anchor);
      return anchor;
    });
  }
  note(tracker.live?.a);
  note(tracker.posD?.marker);
  return rows;
}

/** The rows of a session at which its commands begin, with their prompts. */
export function rowsOfCommands(sessionId: string): number[] {
  const tracker = trackers.get(sessionId);
  const anchors = [...(tracker?.blocks ?? []), tracker?.live?.block, tracker?.live].map((begun) => begun?.a);
  return anchors.map(lineOf).filter((row) => row !== null);
}

/**
 * Has `put` put rows into the scrollback of a session, and keeps its blocks on
 * their rows. `put` says where a row of before is after it; below zero: gone.
 * The markers of the terminal have moved by themselves then.
 */
export function keepBlocksOver(sessionId: string, put: () => (row: number) => number): void {
  const tracker = trackers.get(sessionId);
  const held = tracker?.rows?.places();
  const starts = tracker?.blocks.map((block) => lineOf(block.a)) ?? [];
  const now = put();
  if (!tracker) return;
  if (held && tracker.rows) {
    for (const [anchor, row] of held) held.set(anchor, row < 0 ? -1 : now(row));
    tracker.rows.moveTo(held);
  }
  // Rows that went in between a block and what is below it: how far the two are
  // apart is seen anew.
  const below = [...starts.slice(1), lineOf(tracker.live?.a)];
  tracker.blocks.forEach((block, i) => {
    const a = starts[i];
    const next = below[i] ?? null;
    if (a !== null && next !== null && now(next) - now(a) !== next - a) block.below = null;
  });
}

/** Where the commands are, counted from the first row of the screen. */
function standing(terminal: Terminal, tracker: BlockTracker, running: Block): ReadonlyMap<Block, number> {
  const stood = new Map<Block, number>();
  // Their markers are not put right yet.
  if (tracker.drawnAgain) return stood;
  const grid = gridOf(terminal);
  for (const block of [...tracker.blocks.slice(tracker.cold), running]) {
    const row = lineOf(block.a);
    if (row !== null && readsAt(grid, block, row) !== null) stood.set(block, row - terminal.buffer.normal.baseY);
  }
  return stood;
}

/** Rows that came in the place of what a program has drawn. */
interface PutBack {
  /** The first one of them. From there on every row is as tmux has it. */
  from: number;
  /** The rows of the commands that were there before the program. */
  stood: ReadonlyMap<Block, number>;
}

/**
 * Has `swap` change what a program has drawn above the screen, from row `from`
 * on, for the rows that were there before, and finds the blocks on those again.
 * `start`: what was the first row of the screen when the program took it is so
 * many rows above it after that; null: that is not known.
 */
export function putBlocksBack(sessionId: string, from: number, start: number | null, swap: () => void): void {
  const tracker = trackers.get(sessionId);
  const terminal = getTerminalInstance(sessionId);
  if (!tracker || !terminal) return swap();
  takeBack(terminal, tracker, from);
  swap();
  tracker.drawnAgain = true;
  const first = terminal.buffer.normal.baseY - (start ?? 0);
  const stood = new Map([...(start === null ? [] : tracker.stood)].map(([block, at]) => [block, first + at]));
  const { live, state } = tracker;
  if (state === "running" && live?.block) {
    const row = findRunning(terminal, tracker, live.block, { from, stood });
    if (row !== null) standRunning(terminal, tracker, live.block, row, { from, stood });
  } else {
    const row = lineOf(live?.a);
    if (row !== null) align(terminal, tracker, row, { from, stood });
  }
  tidy(terminal, tracker);
  syncChrome(sessionId);
}

/** Takes back that a row goes on with the line above it. xterm does so for a
 * line feed only, and keeps the flag in the object behind its read-only type. */
function startsLine(terminal: Terminal, row: number): void {
  const line = terminal.buffer.active.getLine(row) as { _line?: { isWrapped: boolean } } | undefined;
  if (line?._line?.isWrapped) line._line.isWrapped = false;
}

/** A terminal that was reset starts over with empty rows, and the markers on
 * the old ones are not told. */
function isBlank(terminal: Terminal): boolean {
  const { baseY, length } = terminal.buffer.normal;
  if (baseY > 0) return false;
  const grid = gridOf(terminal);
  for (let row = 0; row < length; row++) if (grid.rowText(row) !== "") return false;
  return true;
}

function wiped(sessionId: string, tracker: BlockTracker): void {
  forgetScreen(sessionId);
  for (const block of tracker.blocks) disposeBlock(block);
  tracker.blocks = [];
  tracker.cold = 0;
  tracker.rows?.clear();
  tracker.markers?.clear();
  disposeBlock(tracker.live?.block ?? undefined);
  tracker.live?.a.dispose();
  tracker.live?.b?.marker.dispose();
  tracker.live?.top?.dispose();
  tracker.posD?.marker.dispose();
}

// ---------------------------------------------------------------------------
// Inside tmux the terminal shows what tmux draws. After a resize, after a
// burst of output and after a new client it draws the screen again by writing
// over it, and what stood on one row is on another while the markers stay. A
// row that reads like the command is not proof enough then: the same command
// may have run before. What does not change is how far a block is above the
// next one, and where the prompt is the cursor tells.

/**
 * Finds the prompt being typed at by the cursor, and moves its markers there.
 * The typed line follows the prompt, so the rows from the prompt to the cursor
 * are one line; only a command of several lines goes further, and then the
 * prompt is as far above the cursor as it was. Returns its row, or null when
 * no such row reads like the prompt (a history search shows its own).
 */
function followPrompt(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
): { row: number | null; moved: boolean } {
  const lost = { row: null, moved: false };
  const text = live.promptText ?? live.looks;
  if (!text || terminal.buffer.active.type !== "normal") return lost;
  // tmux hides the cursor until it has drawn all that it draws.
  const drawing = getTuiState(sessionId)?.cursorHidden ?? false;
  const anew = tracker.resized || tracker.drawnAgain;
  if (drawing && anew) return lost;
  const grid = gridOf(terminal);
  const cursor = cursorOf(terminal);
  // No prompt ends in the first cell: the cursor is on its way. tmux sends it
  // there after every mark, and only then to its place.
  if (cursor.col === 0 && cursor.row === terminal.buffer.normal.baseY) return lost;
  const cells = live.b?.cells ?? text[text.length - 1].length;
  const endOf = (row: number | null, oneLine: boolean): number | null => {
    const end = row === null ? null : verifyRegion(grid, row, text, true);
    if (row === null || end === null) return null;
    // What is typed is behind the prompt. Between two things it draws, tmux
    // leaves the cursor anywhere.
    const start = topOfLines(grid, end, 1, row);
    if ((cursor.row - start) * grid.cols + cursor.col < cells) return null;
    if (oneLine) {
      for (let at = end + 1; at <= cursor.row; at++) if (!lineContinues(grid, at)) return null;
    }
    return end;
  };
  const at = lineOf(live.a);
  let row: number | null = at;
  let end = endOf(at, true);
  if (end === null) {
    if (drawing) return lost;
    // tmux sends the cursor to its new place before it draws the rows for a new
    // size. What is there until then can be another command, with the same
    // prompt before it.
    if (!tracker.drawnForSize && tracker.resized && tracker.inputSeq === tracker.resizedAtInput) return lost;
    row = topOfLines(grid, cursor.row, text.length, 0);
    end = endOf(row, true);
    if (end === null && live.toCursor !== null) {
      row = cursor.row - live.toCursor;
      end = endOf(row, false);
    }
  }
  if (end === null && !anew) {
    row = at;
    end = endOf(at, false);
  }
  const last = tracker.blocks.length > tracker.cold ? tracker.blocks.at(-1) : undefined;
  if (end === null && last && !drawing && tracker.inputSeq !== tracker.resizedAtInput) {
    // A command of several lines has more of them now. Where the block above it
    // stands too, with all that it printed, no other prompt is taken for this
    // one.
    const { baseY } = terminal.buffer.normal;
    const lowest = cursor.row - text.length;
    for (row = lowest; row >= Math.max(baseY, lowest - TYPED_ROWS); row--) {
      end = endOf(row, false);
      const above = end === null ? null : rowByText(grid, last, row, baseY);
      if (above !== null && readsAt(grid, last, above) !== null) break;
      end = null;
    }
  }
  if (row === null || end === null) return lost;
  // While rows are drawn the cursor can be further down, on empty ones.
  let typed = true;
  for (let at = end + 1; at <= cursor.row; at++) typed &&= grid.rowText(at) !== "";
  if (typed) live.toCursor = cursor.row - row;
  if (row === at) return { row, moved: false };
  // The shell drew its prompt again further down (a job in the background
  // ended): what is above stays where it was.
  const left = at !== null && at < row && verifyRegion(grid, at, text, true) !== null;
  // While the shell is asked, tmux draws for a row less and for one more again,
  // and the cursor is there first: below is the prompt of the drawing before.
  if (left && isAsked(sessionId)) return lost;
  if (left && !tracker.drawnAgain) measureLast(terminal, tracker, row);
  if (!live.aTaken) live.a.dispose();
  live.a = markerAt(terminal, row);
  live.aTaken = false;
  if (live.b) {
    const { cells, quality } = live.b;
    live.b.marker.dispose();
    const start = topOfLines(grid, end, 1, row);
    const pos = { row: start + Math.floor(cells / grid.cols), col: cells % grid.cols };
    live.b = { marker: markerAt(terminal, pos.row), col: pos.col, cells, quality };
  }
  return { row, moved: true };
}

/** The last row of a block's prompt and typed line when they start on `row`;
 * null when that row and those after it read otherwise. */
function readsAt(grid: GridReader, block: Block, row: number | null): number | null {
  return row === null || !block.regionLogical ? null : verifyRegion(grid, row, block.regionLogical);
}

/**
 * Whether the first rows of a command have left the scrollback, and the rest is
 * there. It has no row to be found by when tmux draws the screen anew: it ends
 * where the next one starts (`below`), and where that is not known with the
 * rows above the screen, which tmux does not draw.
 */
function endsWithoutStart(terminal: Terminal, block: Block, below: number | null): boolean {
  if (block.kind !== "command" || block.rest || lineOf(block.a) !== null || lineOf(block.out) !== null) return false;
  if (!block.above || lineOf(block.above) !== null || !scrollbackFull(terminal)) return false;
  const end = whereIs(terminal, block.d);
  if (!end) return false;
  const { baseY } = terminal.buffer.normal;
  const row = below ?? Math.min(end.row, baseY);
  if (row === end.row) return true;
  disposePlace(block.d);
  block.d = { ...placeAt(terminal, { row, col: 0 }), cut: below === null };
  return true;
}

/**
 * Puts the markers of the finished blocks on screen where the blocks are, with
 * `next`, the row that what came after them starts on. A block is as far above
 * the next one as it was, and its rows have to read like it. Where they do not
 * it has no rows any more.
 *
 * Above the screen nothing is written, so a marker there that is on the right
 * text is right, and a block whose marker is elsewhere is not looked for: where
 * a scroll dropped rows, another block is at that distance. On the screen the
 * right text is enough only where no other block reads like this one and
 * nothing was drawn again. What tmux draws may show commands that ran before
 * this terminal was there.
 *
 * With rows that were put back it is the same for all from the first one of
 * them on, and more is known. Output that came fast can have had holes before,
 * so the distances do not hold. Commands that were there before the program are
 * on their rows of then. One that came later is below those, and where no other
 * row reads like it, it is there.
 */
function align(terminal: Terminal, tracker: BlockTracker, next: number, put?: PutBack): void {
  if (terminal.buffer.active.type !== "normal") return;
  const grid = gridOf(terminal);
  const { baseY } = terminal.buffer.normal;
  const drawn = put?.from ?? baseY;
  const later = Math.max(drawn, ...[...(put?.stood.values() ?? [])].map((row) => row + 1));
  const certain = onlyOnce(tracker);
  const left = aboveRemnant(terminal, grid, tracker, next);
  let below: number | null = left;
  // What is below was seen there. Distances are measured from nothing else.
  let seen = true;
  /** The last block that was seen starts there. */
  let lowest = next;
  for (let i = tracker.blocks.length - 1; i >= tracker.cold; i--) {
    const block = tracker.blocks[i];
    if (endsWithoutStart(terminal, block, below)) {
      below = null;
      seen = false;
      continue;
    }
    const at = block.rest ? null : lineOf(block.a);
    const known: Distance | undefined = block.below?.a;
    let want: number | null = below !== null && known ? rowAbove(grid, below, known) : null;
    const reading = (from: number | null): number | null =>
      from !== null && (from >= drawn || from === at) ? readsAt(grid, block, from) : null;
    // Where tmux drew, the text between the two counts for more than the rows:
    // another command, or an output, can read like this one at that distance.
    const stood = put?.stood.get(block) ?? null;
    const other: number | null =
      stood !== null && reading(stood) !== null
        ? stood
        : below !== null && tracker.redrawn
          ? rowByText(grid, block, below, drawn)
          : null;
    let anew: boolean = other !== null && other !== want && reading(other) !== null;
    if (anew) want = other;
    let row: number | null = want;
    let end: number | null = reading(want);
    const eaten: number =
      end === null && want !== null && i === tracker.blocks.length - 1
        ? rowsEaten(terminal, grid, tracker, want, next)
        : 0;
    if (want !== null && eaten > 0) {
      row = want + eaten;
      end = readsAt(grid, block, row);
      comeNearer(block, eaten);
    } else if (end === null) {
      row = at;
      end = readsAt(grid, block, at);
      const trusted =
        at !== null && (at < drawn || (!tracker.drawnAgain && (!known || certain.has(block))));
      if (!trusted) end = null;
      else if (end !== null && want !== null && at >= drawn) block.below = null;
      if (end === null && put && stood === null) {
        row = onlyRowOf(grid, block, later, lowest);
        end = readsAt(grid, block, row);
        anew = end !== null;
      }
    }
    if (!block.regionLogical) {
      // Nothing to tell its rows by, and none of them is ever covered.
      row = want !== null && want >= drawn ? want : at;
      end = row === null ? null : row + block.regionRows - 1;
    }
    if (row === null || end === null) {
      const rest = tracker.redrawn && below !== null ? restOnScreen(grid, block, baseY, below) : null;
      const had = hasRows(block);
      // Taken off here it would say that what is older has left the scrollback.
      if (lineOf(block.above) !== null) {
        block.above?.dispose();
        block.above = null;
      }
      disposeBlock(block);
      block.rest = rest;
      if (rest) {
        block.away = true;
        block.a = markerAt(terminal, baseY);
        block.regionRows = rest.end - baseY + 1;
        block.out = markerAt(terminal, Math.min(rest.end + 1, grid.rowCount - 1));
        if (below !== null && block.below?.d) {
          const ended = rowAbove(grid, below, block.below.d);
          if (ended !== null && ended > rest.end) block.d = placeAt(terminal, { row: ended, col: 0 });
        }
        below = null;
        seen = false;
        continue;
      }
      // Its rows were not cleared: they are where tmux draws no more.
      if (had && tracker.redrawn) block.away = true;
      below = want;
      seen = false;
      continue;
    }
    if (row !== at) {
      block.a.dispose();
      block.a = markerAt(terminal, row);
      block.rest = null;
    }
    block.regionRows = end - row + 1;
    if (below !== null && (seen || !block.below)) {
      if (block.below) follow(terminal, block, end, below);
      // An end that went with rows that were drawn over comes back with them.
      if (seen && put) outputBetween(terminal, block, end, below, 0);
      else if (seen && tracker.redrawn && block.below?.d !== null) outputBetween(terminal, block, end, below, baseY);
      if (block.below ? anew || block.below.a.cols !== grid.cols : seen) measure(terminal, block, below);
    }
    below = lowest = row;
    seen = true;
  }
  const last = tracker.blocks.at(-1);
  if (left !== next && last && lineOf(last.a) !== null && !last.rest) measureLast(terminal, tracker, next);
  tracker.drawnAgain = false;
}

/**
 * Where what comes after the last block starts, when the prompt stands on row
 * `next`. In a narrower window the prompt takes more rows than zsh goes up to
 * draw it again, and the first of them stay above it as they were. Only where
 * the last block is right above those rows they are taken for that.
 */
function aboveRemnant(
  terminal: Terminal,
  grid: GridReader,
  tracker: BlockTracker,
  next: number,
): number {
  const last = tracker.blocks.length > tracker.cold ? tracker.blocks.at(-1) : undefined;
  const prompt = tracker.live?.promptText?.join("") ?? "";
  const { baseY } = terminal.buffer.normal;
  if (!tracker.redrawn || !last || !prompt || standsAbove(grid, last, next, baseY) !== false) return next;
  for (let row = next - 1; row > baseY && row >= next - PROMPT_MAX_ROWS; row--) {
    if (!prompt.startsWith(regionText(grid, row, next - 1).join(""))) continue;
    if (grid.rowText(row) !== "" && standsAbove(grid, last, row, baseY)) return row;
  }
  return next;
}

/** Some of the first rows of a block went off the screen and are in the
 * scrollback no more: tmux can scroll by a sequence that keeps none of them. */
function cutAtTop(terminal: Terminal, tracker: BlockTracker): boolean {
  const { blocks, cold } = tracker;
  const { baseY } = terminal.buffer.normal;
  for (let i = cold; i < blocks.length; i++) {
    const block = blocks[i];
    const reads = block.rest?.lines ?? block.regionLogical;
    if (!reads) continue;
    const a = lineOf(block.a);
    if (a === null && hasRows(block)) return true;
    if (a === null || a >= baseY || a + block.regionRows <= baseY) continue;
    return verifyRegion(gridOf(terminal), a, reads) === null;
  }
  return false;
}

/** The only one of these rows that a block can start on, by what they read. */
function onlyRowOf(grid: GridReader, block: Block, from: number, until: number): number | null {
  let found: number | null = null;
  for (let row = from; row < until; row++) {
    if (readsAt(grid, block, row) === null) continue;
    if (found !== null) return null;
    found = row;
  }
  return found;
}

/** The row a block starts on by the text between it and what is below it: that
 * stays where lines are broken in other places. */
function rowByText(grid: GridReader, block: Block, below: number, floor: number): number | null {
  const text = block.below?.a.text;
  if (!text || !block.regionLogical) return null;
  const row = rowAtText(grid, below, text, floor);
  // An empty row holds none, and a prompt can begin with one.
  const blank = block.regionLogical.findIndex((line) => line !== "");
  return row === null || blank < 0 || row - blank < 0 ? null : row - blank;
}

/** What is on screen of a block that begins above it: see `restOfRegion`. */
function restOnScreen(
  grid: GridReader,
  block: Block,
  baseY: number,
  below: number,
): RegionRest | null {
  const { regionLogical: region, below: known, headLines } = block;
  if (!region || !known?.a.text) return null;
  const after = printAfter(known.a.text, printOf(region.join("")));
  return after && restOfRegion(grid, baseY, below, after, region, headLines);
}

/**
 * How many rows nearer the prompt on row `next` is to the last block than it
 * was, which then should start on row `want`. In a wider window a prompt can
 * take fewer rows. zsh goes up as many as it had to draw it again, and by then
 * they were joined: the prompt starts further up, over the empty row above it
 * or over the end of the output. Nothing else moves, so one row between the two
 * reads like the block, and the block before it is where it is then. 0 when
 * that is not so.
 */
function rowsEaten(
  terminal: Terminal,
  grid: GridReader,
  tracker: BlockTracker,
  want: number,
  next: number,
): number {
  const { blocks, live, cold } = tracker;
  const block = blocks[blocks.length - 1];
  const known = block.below?.a;
  if (!live?.verified || !known || known.cols === 0 || known.cols >= grid.cols) return 0;
  const { baseY } = terminal.buffer.normal;
  let found: number | null = null;
  for (let row = Math.max(want + 1, baseY); row < next && row < want + PROMPT_MAX_ROWS; row++) {
    const end = readsAt(grid, block, row);
    if (end === null || end >= next) continue;
    if (found !== null) return 0;
    found = row;
  }
  if (found === null) return 0;
  const before = blocks.length - 2 >= cold ? blocks[blocks.length - 2] : undefined;
  if (before?.below && before.regionLogical) {
    const row = rowAbove(grid, found, before.below.a);
    if (row !== null && row >= baseY && readsAt(grid, before, row) === null) return 0;
  }
  return found - want;
}

/** What comes after the block is `rows` nearer to it. An end of the output
 * that is not there any more is not known. */
function comeNearer(block: Block, rows: number): void {
  const { below } = block;
  if (!below) return;
  const less = (one: Distance): Distance => ({ ...one, rows: one.rows - rows, lines: one.lines - rows });
  const gone = below.d !== null && below.d.lines < rows;
  if (gone) disposePlace(block.d);
  block.below = { ...below, a: less(below.a), d: below.d && !gone ? less(below.d) : null };
}

/** Puts the markers of a block's output between its typed line, which ends on
 * row `end`, and what is below it. */
function follow(terminal: Terminal, block: Block, end: number, below: number): void {
  const { d, out, below: known } = block;
  if (!known) return;
  const start = end + 1 + known.out;
  if (out && lineOf(out) !== start) {
    out.dispose();
    block.out = markerAt(terminal, start);
  }
  const grid = gridOf(terminal);
  let row = known.d && rowAbove(grid, below, known.d);
  // A row that was empty between the two can be gone.
  if (row !== null && known.a.text && known.d?.text && d?.cells === 0) {
    const region = printOf((block.regionLogical ?? []).join(""));
    const upToEnd = printAfter(known.a.text, known.d.text);
    const output = upToEnd && printAfter(upToEnd, region);
    const ended = output && rowAfterText(grid, end + 1, output, below);
    if (ended !== null && ended > row) row = ended;
  }
  if (!d || row === null || row <= end || lineOf(d.line) === row) return;
  const { cells } = d;
  disposePlace(d);
  const rows = Math.floor(cells / terminal.cols);
  block.d = placeAt(terminal, { row: row + rows, col: cells % terminal.cols });
}

/** Puts the marks of a block's output that went with other rows on those between
 * its typed line, which ends on row `end`, and what is below it. Above row
 * `drawn` nothing has come back, and an end that is not there was cleared. */
function outputBetween(terminal: Terminal, block: Block, end: number, below: number, drawn: number): void {
  if (block.kind !== "command" || below <= end) return;
  if (lineOf(block.out) === null) block.out = markerAt(terminal, end + 1);
  if (whereIs(terminal, block.d)) return;
  // A prompt can have empty rows above it, which no command has printed.
  const grid = gridOf(terminal);
  let last = below - 1;
  while (last > end && grid.rowText(last) === "") last -= 1;
  if (last < drawn) return;
  block.d = placeAt(terminal, { row: last + 1, col: 0 });
}

/** Keeps how far a block is above what is below it. */
function measure(terminal: Terminal, block: Block, below: number): void {
  const grid = gridOf(terminal);
  const a = lineOf(block.a);
  const d = lineOf(block.d?.line);
  if (a === null || below < a || below - a > NEAR_ROWS) return;
  const out = lineOf(block.out);
  block.below = {
    a: distanceBetween(grid, a, below),
    d: d === null || d < a || d > below ? null : distanceBetween(grid, d, below),
    out: out === null ? 0 : Math.max(0, out - (a + block.regionRows)),
  };
}

/** The same for the last block, anew: what comes after it starts on `row`. */
function measureLast(terminal: Terminal, tracker: BlockTracker, row: number): void {
  const last = tracker.blocks.at(-1);
  if (!last) return;
  last.below = null;
  measure(terminal, last, row);
}

/** The finished blocks on screen whose rows read like those of no other. */
function onlyOnce(tracker: BlockTracker): Set<Block> {
  const reads = (block: Block): string => block.regionLogical?.join("\n") ?? "";
  const hot = tracker.blocks.slice(tracker.cold);
  if (tracker.live?.block) hot.push(tracker.live.block);
  const times = new Map<string, number>();
  for (const block of hot) times.set(reads(block), (times.get(reads(block)) ?? 0) + 1);
  return new Set(hot.filter((block) => times.get(reads(block)) === 1));
}

/** Whether a block, or what is on screen of it, is where it has to be when what
 * comes after it starts on row `below`. null: the screen does not reach up to
 * it, or its place is not known. */
function standsAbove(
  grid: GridReader,
  block: Block,
  below: number,
  baseY: number,
): boolean | null {
  const known = block.below?.a;
  if (!block.regionLogical || !known) return null;
  const byRows = rowAbove(grid, below, known);
  for (const row of [byRows, rowByText(grid, block, below, baseY)]) {
    if (row !== null && row >= baseY && readsAt(grid, block, row) !== null) return true;
  }
  if (restOnScreen(grid, block, baseY, below)) return true;
  const there = known.text && distanceBetween(grid, baseY, below).text;
  if (known.text && there) return there.length < known.text.length ? null : false;
  return byRows === null || byRows < baseY ? null : false;
}

/**
 * The row that the command which runs now starts on, after the screen may have
 * been drawn again. No cursor tells it, so a row on screen has to read like it
 * and the block above has to be where it would be then. What else reads like it
 * ran before and is further up: the lowest such row is the one. null when that
 * leaves it open. `put`: see `align`.
 */
function findRunning(
  terminal: Terminal,
  tracker: BlockTracker,
  block: Block,
  put?: PutBack,
): number | null {
  const grid = gridOf(terminal);
  const stood = put?.stood.get(block) ?? null;
  if (readsAt(grid, block, stood) !== null) return stood;
  const drawn = put?.from ?? terminal.buffer.normal.baseY;
  const at = lineOf(block.a);
  if (at !== null && at < drawn && readsAt(grid, block, at) !== null) return at;
  const last = tracker.blocks.length > tracker.cold ? tracker.blocks.at(-1) : undefined;
  const cursor = cursorOf(terminal).row;
  const rows: number[] = [];
  for (let row = cursor; row >= drawn; row--) {
    const end = readsAt(grid, block, row);
    if (end === null || end > cursor) continue;
    const above = last ? standsAbove(grid, last, row, drawn) : null;
    if (above) return row;
    if (above === null) rows.push(row);
  }
  return rows.length === 1 && onlyOnce(tracker).has(block) ? rows[0] : null;
}

/** tmux has drawn a screen after that time, in milliseconds. */
const DRAWS_MS = 150;

/** For how many milliseconds more tmux may be drawing. It hides the cursor
 * while it does, and so does many a program for as long as it runs: what tells
 * that all rows are there is the end of drawing, or that nothing more came. */
function stillDraws(sessionId: string, tracker: BlockTracker): number {
  if (!getTuiState(sessionId)?.cursorHidden || tracker.drawnAt === 0) return 0;
  return Math.max(0, tracker.drawnAt + DRAWS_MS - Date.now());
}

/** While a command runs: what `settle` does at a prompt. */
function alignRunning(sessionId: string, terminal: Terminal, tracker: BlockTracker): void {
  const block = tracker.live?.block;
  tracker.adrift = false;
  if (!block?.regionLogical || !tracker.redrawn || terminal.buffer.active.type !== "normal") return;
  const moved = tracker.resized || tracker.drawnAgain;
  const at = lineOf(block.a);
  if (!moved && at !== null) {
    if (cutAtTop(terminal, tracker)) align(terminal, tracker, at);
    return;
  }
  const left = stillDraws(sessionId, tracker);
  if (left > 0) {
    // Rows that are drawn where they were keep their marks meanwhile.
    const last = tracker.blocks.length > tracker.cold ? tracker.blocks.at(-1) : undefined;
    const grid = gridOf(terminal);
    const { baseY } = terminal.buffer.normal;
    const stands = readsAt(grid, block, at) !== null && (!last || standsAbove(grid, last, at!, baseY) === true);
    if (stands && !tracker.resized) return;
    setTimeout(() => {
      if (trackers.get(sessionId) !== tracker) return;
      tracker.stirred = true;
      syncChrome(sessionId);
    }, left);
  }
  const row = left > 0 ? null : findRunning(terminal, tracker, block);
  if (row === null) tracker.adrift = true;
  else standRunning(terminal, tracker, block, row);
}

/** Puts the markers of the command that runs on row `row`, and those of the
 * blocks above it where they are then. */
function standRunning(
  terminal: Terminal,
  tracker: BlockTracker,
  block: Block,
  row: number,
  put?: PutBack,
): void {
  const end = readsAt(gridOf(terminal), block, row) ?? row;
  if (lineOf(block.a) !== row) {
    block.a.dispose();
    block.a = markerAt(terminal, row);
    block.out?.dispose();
    block.out = markerAt(terminal, Math.min(end + 1, terminal.buffer.normal.length - 1));
  }
  block.regionRows = end - row + 1;
  align(terminal, tracker, row, put);
}

// ---------------------------------------------------------------------------
// Unverified sessions only: reading the shell's line and guessing the
// running program from the screen. An old hook does not say where its prompt
// ends or what it ran, so these read prompt-shaped rows. Nothing here ever
// becomes a label or decides which rows are replaced.

/** Glyphs that commonly terminate a PS1 before the typed command. */
const PS1_END_CHARS = "$#%>❯➢➤›»⟩〉➜⇒→▶↵";

function ps1EndRe(): RegExp {
  return new RegExp(`[${PS1_END_CHARS}]`);
}

function stripPs1Re(): RegExp {
  return new RegExp(`^.*?[${PS1_END_CHARS}] ?`);
}

/** Leading prompt ornaments (powerline / starship / theme bullets). */
function stripOrnaments(raw: string): string {
  return raw.replace(/^[·•∙▲▶►▸☛➢✩★◆◇○●]\s*/u, "").trimStart();
}

/**
 * Reject multi-token directory listings that lack shell metacharacters.
 * Keeps `git status`, `ls -la`, pipelines, etc.
 */
function looksLikeDirectoryListing(text: string): boolean {
  const tokens = text.split(/\s+/).filter(Boolean);
  // 3-4 plain tokens are overwhelmingly COMMANDS ("sudo apt update",
  // "npm run build", "git status -sb") — this guard silently deleted their
  // blocks for months. Only long runs of bare names look like ls output.
  if (tokens.length < 5) return false;
  if (/[\|;&<>(){}]/.test(text)) return false;
  if (tokens.some((t) => t.startsWith("-") || t.includes("/"))) return false;
  return tokens.every((t) => /^[A-Za-z0-9._+-]+$/.test(t));
}

/**
 * Strict prompt-row detector. Never treat "any line containing #" as a PS1 —
 * that hid remote output under opaque covers when markers drifted.
 */
function looksLikePromptLine(raw: string): boolean {
  const t = raw.trimEnd();
  if (!t) return false;
  // Classic bash/debian: root@ubuntu:~#  /  user@host:~/path$
  if (/^[\w.-]+@[\w.-]+:[^\s]*[#\$](?:\s|$)/.test(t)) return true;
  // user@host … ❯ / user@host %
  if (/^[\w.-]+@[\w.-]+.*[$#%>❯➢➤›»⟩〉➜⇒→▶](?:\s|$)/.test(t)) return true;
  // Ornament / path-only themes: "~ ❯", "▲ ~", "~ %"
  const line = stripOrnaments(t);
  if (/^~(?:\/\S*)?(?:\s+[$#%>❯➢➤›»⟩〉➜⇒→▶]|\s*$|\s+\S)/.test(line)) {
    // Require a prompt glyph OR short idle path — not "Applications Movies…"
    if (ps1EndRe().test(t)) return true;
    if (/^~(?:\/\S*)?$/.test(line.trim())) return true;
    if (/^~(?:\/\S*)?\s+\S/.test(line) && line.split(/\s+/).length <= 6) {
      return true;
    }
  }
  // Prompt glyph near end of the prefix (idle or "❯ cmd")
  if (/[$#%>❯➢➤›»⟩〉➜⇒→▶]\s*\S*$/.test(t) && t.length < 200) {
    // Exclude pure output that happens to include ">" (rare); require
    // the glyph in the first 80 chars (PS1 zone).
    const head = t.slice(0, 80);
    if (ps1EndRe().test(head)) return true;
  }
  return false;
}

/**
 * Strip a common PS1 prefix. Handles root@host:~# , user@host$ , ornament paths.
 */
function stripPs1(raw: string): string {
  let line = stripOrnaments(raw);
  line = stripOrnaments(line);

  // Classic user@host:path#|$  (Debian/Ubuntu root shells)
  const classic = line.match(/^[\w.-]+@[\w.-]+:[^\s]*[#\$]\s*(.*)$/);
  if (classic) return (classic[1] ?? "").trim();

  // user@host … glyph cmd
  const userHost = line.match(
    /^[\w.-]+@[\w.-]+\s+[^\n]*?[$#%>❯➢➤›»⟩〉➜⇒→▶]\s*(.*)$/,
  );
  if (userHost) return (userHost[1] ?? "").trim();

  if (ps1EndRe().test(line)) {
    // Only strip through a glyph in the PS1 zone (first 80 chars).
    const head = line.slice(0, 80);
    const tail = line.slice(80);
    if (ps1EndRe().test(head)) {
      const after = head.replace(stripPs1Re(), "") + tail;
      const pathPref = after.match(/^~(?:\/\S*)? (.*)$/);
      if (pathPref) return (pathPref[1] ?? "").trim();
      return after.trim();
    }
  }

  const pathPref = line.match(/^~(?:\/\S*)? (.*)$/);
  if (pathPref) return (pathPref[1] ?? "").trim();

  const homeCmd = raw.match(/~(?:\/\S*)?\s+(\S.*)$/);
  if (homeCmd && !looksLikeDirectoryListing(homeCmd[1] ?? "")) {
    return (homeCmd[1] ?? "").trim();
  }

  return line.trim();
}

function isPlausibleCommandText(stripped: string): boolean {
  const t = stripped.trim();
  if (!t) return false;
  if (t.length > 160) return false;
  if (t.includes("\n")) return false;
  if (t === "~" || t === "." || t === "..") return false;
  if (looksLikeDirectoryListing(t)) return false;
  return true;
}

/** The nearest row at or above the cursor that reads like a prompt with a
 * command after it. */
function guessCommandAboveCursor(terminal: Terminal): string {
  const buf = terminal.buffer.normal;
  const cursor = buf.baseY + buf.cursorY;
  for (let y = cursor; y >= Math.max(0, cursor - 6); y--) {
    const guess = guessCommandOnRow(terminal, y);
    if (guess) return guess;
  }
  return "";
}

function guessCommandOnRow(terminal: Terminal, row: number): string {
  const raw = terminal.buffer.normal.getLine(row)?.translateToString(true) ?? "";
  if (!raw.trim() || !looksLikePromptLine(raw)) return "";
  const stripped = stripPs1(raw).trim();
  return isPlausibleCommandText(stripped) ? stripped : "";
}

/**
 * The line the prompt box just submitted. In a session whose hook reports no
 * version this is the only word on what is about to run, and it is used for
 * one thing: deciding whether a full-screen program or an agent is running.
 * It is tied to the prompt it was typed at, never shown, and never inserted
 * anywhere. Where the shell reports its command line, that text is used and
 * this one is ignored.
 */
export function noteSubmittedCommand(
  sessionId: string,
  text: string,
  options?: { replaceLast?: boolean },
): void {
  const t = text.trim();
  if (!t) return;
  const tracker = ensure(sessionId);
  const atPrompt = tracker.state === "prompt" || tracker.state === "input";
  const entry = { text: t, at: Date.now(), cycle: atPrompt ? tracker.cycle : tracker.cycle + 1 };
  if (options?.replaceLast && tracker.hints.length > 0) {
    tracker.hints[tracker.hints.length - 1] = entry;
  } else {
    tracker.hints.push(entry);
  }
  while (tracker.hints.length > 32) tracker.hints.shift();
}

/** The oldest line submitted at the current prompt, if it is recent. */
function takeHint(tracker: BlockTracker): string {
  const now = Date.now();
  const mine = tracker.hints.find(
    (h) => h.cycle === tracker.cycle && now - h.at <= HINT_MAX_AGE_MS,
  );
  tracker.hints = tracker.hints.filter((h) => h.cycle > tracker.cycle);
  return mine?.text ?? "";
}

/**
 * The app reports here that the user typed, pasted or inserted something
 * into the session. The end of a prompt that had to be sampled from the
 * cursor is frozen from then on: the cursor no longer marks it.
 */
export function noteUserInput(sessionId: string): void {
  const tracker = ensure(sessionId);
  tracker.inputSeq += 1;
  tracker.inputReported = true;
  if (tracker.state !== "input") tracker.typedAhead = true;
  if (tracker.live) tracker.live.bPending = false;
}

/** Whether the line after the prompt can still be empty: nothing was typed
 * since the end-of-prompt mark. Until the app reports input, a short time
 * after the mark stands in for that. */
function lineUntouched(tracker: BlockTracker, live: LiveCycle): boolean {
  if (tracker.inputReported) return tracker.inputSeq === live.inputSeqAtB;
  return Date.now() - live.bAt <= SETTLE_MS;
}

/** QA introspection: what the phase handlers saw at application time. */
const phaseLog: Array<Record<string, unknown>> = [];

function recordPhase(
  phase: string,
  pos: { row: number; col: number },
  state: CycleState,
): void {
  phaseLog.push({ phase, row: pos.row, col: pos.col, state });
  if (phaseLog.length > 40) phaseLog.shift();
}

export function getPhaseLog(): Array<Record<string, unknown>> {
  return phaseLog;
}

/** QA: interleaving probe — registry logs each write completion here. */
export function recordOpLog(kind: string, detail: string): void {
  phaseLog.push({ phase: kind, detail });
  if (phaseLog.length > 40) phaseLog.shift();
}

export function subscribeBlockChanges(
  sessionId: string,
  listener: () => void,
): () => void {
  const set = blockListeners.get(sessionId) ?? new Set();
  set.add(listener);
  blockListeners.set(sessionId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) blockListeners.delete(sessionId);
  };
}

/**
 * The text of the prompt that waits, row by row, with the right prompt last.
 * Null while there is none that the prompt box stands for: a command runs, or
 * the shell did not say where its prompt ends.
 */
export function readWaitingPrompt(sessionId: string): string[] | null {
  const tracker = trackers.get(sessionId);
  const terminal = getTerminalInstance(sessionId);
  const live = tracker?.live;
  if (!tracker || !terminal || !live?.verified || live.block || !live.promptText) return null;
  const first = lineOf(live.a);
  const origin = mirrorOrigin(tracker, live);
  if (first === null || origin === null || first > origin.row) return null;
  const grid = gridOf(terminal);
  if (verifyRegion(grid, first, live.promptText, true) === null) return null;
  const from = rowOfLine(grid, first, linesSaidBefore(tracker, live));
  const lines: string[] = [];
  for (let row = from; row <= origin.row; row++) {
    const text = grid.rowText(row, 0, false, row === origin.row ? origin.col : undefined);
    if (row > from && grid.isWrapped(row)) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  // What the shell draws at the right stays while a line is typed.
  const { right } = tracker;
  if (right && beforeRightPrompt(grid, origin.row, origin.col, right) !== undefined) {
    lines.push(right.text);
  }
  return lines;
}

/** How many commands were started after the block with that number, and the
 * number of the newest block. */
export function startedSince(sessionId: string, number = 0): { commands: number; newest: number } {
  const tracker = trackers.get(sessionId);
  let commands = 0;
  let newest = 0;
  const look = (block: Block | null | undefined): boolean => {
    if (!block) return true;
    const own = blockNumber(block.id);
    newest = Math.max(newest, own);
    if (own <= number) return false;
    if (block.kind === "command") commands += 1;
    return true;
  };
  look(tracker?.live?.block);
  const blocks = tracker?.blocks ?? [];
  for (let i = blocks.length - 1; i >= 0 && look(blocks[i]); i--);
  return { commands, newest };
}

export function setBlockRerunHandler(
  sessionId: string,
  onRerun: ((command: string) => void) | undefined,
): void {
  ensure(sessionId).onRerun = onRerun;
  syncChrome(sessionId);
}

export function setBlockSessionContext(
  sessionId: string,
  context: SessionBlockContext,
): void {
  ensure(sessionId).context = context;
  syncChrome(sessionId);
}

/** PromptPanel sets this when the shell-line mirror is unreliable. */
export function setUncoverLivePrompt(
  sessionId: string,
  uncover: boolean,
): void {
  const tracker = ensure(sessionId);
  if (tracker.uncoverLivePrompt === uncover) return;
  tracker.uncoverLivePrompt = uncover;
  syncChrome(sessionId);
}

/**
 * PromptPanel says what it has where that is not one line behind the prompt:
 * `several`, a line of several lines, or with `rest` the last line of a command
 * whose first ones were sent.
 */
export function setLineInBox(sessionId: string, several: string | null, rest: boolean): void {
  const live = trackers.get(sessionId)?.live;
  if (!live) return;
  const now = live.inBox[0] ?? null;
  if (now === several && live.restInBox === rest) return;
  if (now !== several) live.inBox = [several, now];
  live.restInBox = rest;
  syncChrome(sessionId);
}

/** The rows that such a line is on (see `BlockChromeEntry.boxed`). */
function rowsInBox(
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
  first: number,
  cursorRow: number,
): { from: number; to: number } | null {
  const grid = gridOf(terminal);
  if (live.restInBox) {
    let from = cursorRow;
    while (from > first && lineContinues(grid, from)) from -= 1;
    return { from, to: endOfTyped(grid, cursorRow) };
  }
  const origin = mirrorOrigin(tracker, live);
  const shown = origin && linesInBox(grid, tracker, live, origin);
  return shown && { from: first, to: shown.to };
}

/** The line of several lines that the box has and the rows behind `origin` show, down to row `to`. */
function linesInBox(
  grid: GridReader,
  tracker: BlockTracker,
  live: LiveCycle,
  origin: { row: number; col: number },
): { text: string; to: number } | null {
  for (const text of live.inBox) {
    const to = text === null ? null : endOfLines(grid, origin, text, tracker.right);
    if (text !== null && to !== null) return { text, to };
  }
  return null;
}

/**
 * What the app knows of a pane before its shell has sent any mark (a
 * session attached while a command runs, a restored pane). It only answers
 * "is something running here" until the first real mark replaces it; no
 * block is drawn for it.
 */
export function seedPromptState(
  sessionId: string,
  seed: { state: "prompt" | "running" | "tui"; command?: string },
): void {
  const tracker = ensure(sessionId);
  if (!tracker.marksSeen) {
    tracker.seed = { state: seed.state, command: seed.command };
    syncChrome(sessionId);
  }
  if (seed.state === "prompt") askWherePromptEnds(sessionId, tracker);
}

/** For a pane that was given back its session: see `blockAsk`. */
function askWherePromptEnds(sessionId: string, tracker: BlockTracker): void {
  const here = (): Terminal | undefined =>
    trackers.get(sessionId) === tracker ? getTerminalInstance(sessionId) : undefined;
  const ask = (): void => {
    void askForPromptEnd(sessionId, {
      wanted: () => tracker.state !== "running" && !(tracker.live?.verified && tracker.live.b),
      size: () => {
        const terminal = here();
        return terminal ? { cols: terminal.cols, rows: terminal.rows } : null;
      },
    });
  };
  // Behind what is on its way to the terminal: that can end a command, or say
  // where the prompt is.
  here()?.write("", ask);
}

/**
 * Whether something is running in the pane, for a close confirmation.
 * "unknown": no mark and no seed has said anything yet. `command` is given
 * only when the shell itself reported it, or the seed did.
 */
export function paneBusy(sessionId: string): {
  state: "idle" | "running" | "tui" | "unknown";
  command?: string;
} {
  const tracker = trackers.get(sessionId);
  if (!tracker) return { state: "unknown" };
  const seed = tracker.seed;
  if (seed) {
    if (seed.state === "prompt") return { state: "idle" };
    return seed.command ? { state: seed.state, command: seed.command } : { state: seed.state };
  }
  if (tracker.state === "running") {
    const block = tracker.live?.block;
    const command = block?.verified ? (block.shellText ?? block.command).trim() : "";
    const state = sessionScreenApp(sessionId) ? "tui" : "running";
    return command ? { state, command } : { state };
  }
  if (!tracker.marksSeen) {
    return sessionScreenApp(sessionId) ? { state: "tui" } : { state: "unknown" };
  }
  return { state: "idle" };
}

/** The shell the hooks reported for this session, when they have. */
export function reportedShell(sessionId: string): string | null {
  const shell = trackers.get(sessionId)?.live?.integration?.shell?.trim();
  return shell ? shell : null;
}

/** The newest finished command whose text and exit status are known. */
export function lastFinishedCommand(
  sessionId: string,
): { command: string; exitCode: number } | null {
  const blocks = trackers.get(sessionId)?.blocks;
  if (!blocks) return null;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (!block || block.kind !== "command" || block.running || block.exitCode == null) {
      continue;
    }
    const command = (block.shellText ?? block.command).trim();
    if (!command) continue;
    return { command, exitCode: block.exitCode };
  }
  return null;
}

/** QA harness introspection: the model's state and what it would draw. */
export function debugBlockState(sessionId: string): Record<string, unknown> {
  const tracker = trackers.get(sessionId);
  const terminal = getTerminalInstance(sessionId);
  const live = tracker?.live ?? null;
  const snapshot = getBlockChromeSnapshot(sessionId);
  let chrome: BlockChrome[] = [];
  if (terminal && snapshot) {
    chrome = planChrome(chromeViewOf(terminal, rowsAreTaken(sessionId)), snapshot);
  }
  const describe = (block: Block) => ({
    id: block.id,
    kind: block.kind,
    verified: block.verified,
    command: block.command,
    shellText: block.shellText,
    source: block.source,
    rule: block.rule,
    exitCode: block.exitCode,
    coverable: block.coverable,
    row: lineOf(block.a),
    regionRows: block.regionRows,
    outRow: lineOf(block.out),
    endRow: whereIs(terminal, block.d)?.row ?? null,
  });
  return {
    hasTracker: Boolean(tracker),
    bufferType: terminal?.buffer.active.type,
    state: tracker?.state,
    verified: live?.verified ?? null,
    hookVersion: live?.integration?.version ?? null,
    shell: live?.integration?.shell ?? null,
    live: live
      ? {
          aRow: lineOf(live.a),
          aCol: live.aCol,
          bRow: lineOf(live.b?.marker),
          bCol: live.b?.col ?? null,
          bQuality: live.b?.quality ?? (live.bPending ? "pending" : "none"),
          redraws: live.redraws,
        }
      : null,
    running: live?.block ? describe(live.block) : null,
    blocks: tracker?.blocks.map(describe) ?? [],
    finished: tracker?.blocks.filter((b) => b.kind === "command").length ?? 0,
    finishedDetail: (tracker?.blocks ?? [])
      .filter((b) => b.kind === "command")
      .map((b) => ({
        cmd: b.command,
        promptLine: lineOf(b.a),
        endLine: whereIs(terminal, b.d)?.row ?? null,
        exit: b.exitCode,
      })),
    pending: tracker?.pending.length ?? 0,
    seed: tracker?.seed ?? null,
    cold: tracker?.cold ?? 0,
    followed: tracker?.rows?.size ?? 0,
    disagreements: (tracker?.disagreements ?? 0) + (live?.block?.disagrees ? 1 : 0),
    chrome,
  };
}

/** The end of the prompt, when the mirror may read the typed line from it. */
function mirrorOrigin(tracker: BlockTracker, live: LiveCycle): { row: number; col: number } | null {
  if (!(live.verified || live.found) || !live.b) return null;
  if (tracker.state !== "prompt" && tracker.state !== "input") return null;
  // A sampled position is only as good as the report that nothing was typed.
  if (live.b.quality === "sampled" && !tracker.inputReported) return null;
  const row = lineOf(live.b.marker);
  return row === null ? null : { row, col: live.b.col };
}

/**
 * Read the shell's current input line (after the prompt through end of
 * line). Used to mirror completions / history into the bottom input box.
 *
 * Where the shell marked the end of its prompt, the line is what follows
 * that position. Otherwise (an old hook, a later line of a multi-line
 * buffer, a history search) the cursor's row is read and a prompt-shaped
 * prefix is stripped from it.
 */
export function readActiveShellInputLine(sessionId: string): string | null {
  const tracker = trackers.get(sessionId);
  const terminal = getTerminalInstance(sessionId);
  if (!tracker?.live || !terminal) return null;
  if (terminal.buffer.active.type === "alternate") return null;
  const buf = terminal.buffer.normal;
  const cursorAbs = buf.baseY + buf.cursorY;

  const grid = gridOf(terminal);
  const { promptText } = tracker.live;
  const aRow = lineOf(tracker.live.a);
  const origin = mirrorOrigin(tracker, tracker.live);
  // While something else stands where the prompt was (bash's history search
  // writes its own there) the end of the prompt is the end of nothing.
  const standing =
    origin !== null &&
    (promptText === null ||
      (aRow !== null && verifyRegion(grid, aRow, promptText, true) === origin.row));
  if (origin && standing) {
    const line = typedLine(grid, origin, { row: cursorAbs, col: buf.cursorX }, tracker.right);
    if (line !== null) return line;
  }
  // Nothing is guessed of a line that was there already: it can be the end of
  // a longer one, or what the shell draws at the right.
  if (tracker.live.found) return null;

  const promptLine = lineOf(tracker.live.a);
  // Prefer the cursor's row when it's on/after the prompt marker. `clear`
  // disposes the markers — the live prompt is wherever the cursor is, so
  // fall back to it instead of going dead until the next prompt.
  const lineNo =
    promptLine == null ? cursorAbs : cursorAbs >= promptLine ? cursorAbs : promptLine;
  const bufLine = buf.getLine(lineNo);
  if (!bufLine) return null;

  // Trailing spaces are real input ("cd " before Tab) — read the untrimmed
  // row and keep everything up to the cursor column.
  const padded = bufLine.translateToString(false);
  const trimmedLen = padded.trimEnd().length;
  const upto =
    lineNo === cursorAbs
      ? Math.max(trimmedLen, Math.min(buf.cursorX, padded.length))
      : trimmedLen;
  const raw = padded.slice(0, upto);
  const head = raw.trimEnd();
  const trailing = raw.slice(head.length);

  const stripped = stripPs1(head);
  // Strip failed on a fancy/idle PS1 — don't mirror the prompt chrome.
  // (Also drops the PS1's own trailing space on an empty prompt.)
  if (!stripped) return "";
  if (stripped === head) {
    // No delimiter matched. Only accept if it looks like typed input
    // (has a command-ish token), not "~ ❯" / path crumbs alone.
    if (!/[a-zA-Z0-9./_-]/.test(stripped)) return "";
    if (/^~(?:\/\S*)?$/.test(stripped.trim())) return "";
  }
  return stripped + trailing;
}

/** Why a block's command cannot be inserted at the prompt; null: it can. */
function rerunBlockedBy(tracker: BlockTracker, block: Block): string | null {
  if (block.kind !== "command") return "Nothing ran here.";
  if (!block.verified || block.command.trim() === "") {
    return "The shell did not report this command.";
  }
  // A label read from the rows is whatever those rows show, and a program can
  // leave text of its own beside what was typed. Only the shell's own report
  // of a command goes back to the shell.
  if (block.source === "screen") {
    return "This text was read from the screen, not reported by the shell.";
  }
  if (block.incomplete) return "The shell reported only part of this command.";
  const live = tracker.live;
  const atPrompt = tracker.state === "prompt" || tracker.state === "input";
  if (!live || !live.verified || !atPrompt) return "The shell is not at a prompt.";
  return null;
}

/** What came of a request to insert a block's command. */
export type RerunOutcome =
  /** It went to what inserts it, which may still ask the user. */
  | "inserted"
  /** Not inserted: control characters in it would be lost. It can be copied. */
  | "copyInstead"
  /** Not inserted: it may not be (`rerunBlocked` says why), or nobody is there
   * to insert it. */
  | "refused";

/**
 * The one way from a block to the shell. A command is inserted, never run:
 * the user presses Enter. Text that a shell could act on before that (a line
 * break is an Enter, a tab completes) is put to the user first, every line of
 * it, by what inserts it (inject.ts), unless the shell said at this prompt that
 * it takes such text as one piece.
 */
function insertAtPrompt(tracker: BlockTracker, command: string): RerunOutcome {
  if (!tracker.onRerun) return "refused";
  if (holdsControls(command)) return "copyInstead";
  tracker.onRerun(command);
  return "inserted";
}

/**
 * Insert a block's command at the prompt. Nothing is inserted from a session
 * that cannot prove its marks, from a label read off the screen, from a
 * partial report or while a command runs.
 */
export function rerunBlock(sessionId: string, blockId: string): RerunOutcome {
  const tracker = trackers.get(sessionId);
  const block = tracker && findBlock(tracker, blockId)?.block;
  if (!tracker || !block || rerunBlockedBy(tracker, block) !== null) return "refused";
  return insertAtPrompt(tracker, block.command);
}

// ---------------------------------------------------------------------------
// The chosen blocks. What a choice is and how it moves is in blockChoice.ts. It
// ends when a command starts, when the last of its blocks is gone and when a
// full-screen program takes the screen.

/** A command, or a line that was typed and left without running it. */
function canChoose(block: Block): boolean {
  return block.kind === "command" || block.command.trim() !== "";
}

/** Whether a block has rows that show it: one whose first rows were wiped by
 * the command itself, like `clear; ls`, is drawn nowhere. */
function isDrawn(tracker: BlockTracker, terminal: Terminal | undefined, index: number): boolean {
  const block = tracker.blocks[index] ?? tracker.live?.block;
  if (!block) return false;
  if (lineOf(block.a) !== null) return true;
  // Its output is what is left of it, when a row of that is.
  const end = outputEnd(terminal, block, Number.POSITIVE_INFINITY) ?? -1;
  return end >= 0 && startLeft(terminal, tracker, block, index);
}

/**
 * The screen is about to be erased from row `top` on, to its end. What a
 * command that has ended has above that row stays its own: the mark of its end
 * goes with what is erased, and is set anew where the rows that are left end.
 *
 * Where tmux draws the screen the rows come back after it was erased, and their
 * commands are found again (see `align` and `findEndAgain`). That needs the rows
 * a command was typed on. While another command runs, one that has lost those to
 * the scrollback is not found again.
 */
export function keepEndAbove(sessionId: string, terminal: Terminal, top: number): void {
  const tracker = trackers.get(sessionId);
  if (!tracker || top === 0) return;
  const ending = tracker.blocks.filter((block) => {
    const end = block.kind === "command" ? whereIs(terminal, block.d)?.row ?? -1 : -1;
    if (end <= top) return end === top;
    const first = lineOf(block.a) ?? lineOf(block.out);
    return tracker.redrawn ? first === null && tracker.state === "running" : (first ?? 0) < top;
  });
  if (ending.length === 0) return;
  const above = markerAt(terminal, top - 1);
  for (const block of ending) {
    if (tracker.redrawn && lineOf(block.a) !== null) continue;
    // Until then it ends where the last row that stays does: a command none of
    // whose rows is known is forgotten with the bytes that erase it.
    const cut = block.d?.cut || whereIs(terminal, block.d)!.row > top;
    disposePlace(block.d);
    block.d = { line: markerAt(terminal, top - 1), cells: terminal.cols, own: null, cut };
  }
  queueMicrotask(() => {
    const last = lineOf(above);
    above.dispose();
    for (const block of ending) {
      if (last === null || !tracker.blocks.includes(block)) continue;
      const at = whereIs(terminal, block.d)?.row ?? last + 1;
      if (at !== last + 1) continue;
      const cut = block.d?.cut;
      disposePlace(block.d);
      block.d = { ...placeAt(terminal, { row: at, col: 0 }), cut };
    }
  });
}

/** The first row of the prompt at which the shell waits for a line; null: a
 * command runs, or the rows have moved and the prompt is not found yet. */
export function waitingPromptRow(sessionId: string): number | null {
  const tracker = trackers.get(sessionId);
  if (!tracker || tracker.state !== "input" || tracker.adrift) return null;
  return lineOf(tracker.live?.a);
}

/** The finished blocks and the command that runs. */
function listOf(tracker: BlockTracker, over?: Set<Block>): BlockList {
  const { blocks } = tracker;
  const running = tracker.live?.block ?? null;
  const at = (index: number): Block | null => blocks[index] ?? running;
  return {
    length: blocks.length + (running ? 1 : 0),
    numberAt: (index) => blockNumber(at(index)?.id ?? ""),
    stands(index) {
      const block = at(index);
      return block !== null && canChoose(block) && hasRows(block) && !over?.has(block);
    },
  };
}

/** The choice as the blocks are now. */
function choiceOf(tracker: BlockTracker): Choice | null {
  if (!tracker.choice) return null;
  tracker.choice = leftOf(listOf(tracker, drawnOver(tracker)), tracker.choice);
  return tracker.choice;
}

/** Chooses one block, or with `extend` all from the one that was chosen first
 * up to it. Returns whether it can be chosen. */
export function chooseBlock(sessionId: string, id: string, extend = false): boolean {
  const tracker = trackers.get(sessionId);
  const found = tracker && findBlock(tracker, id);
  if (!tracker || !found || !canChoose(found.block) || !hasRows(found.block)) return false;
  const focus = blockNumber(id);
  const before = choiceOf(tracker);
  tracker.choice = { anchor: extend && before ? before.anchor : focus, focus };
  syncChrome(sessionId);
  return true;
}

/**
 * Moves the choice by a step, from the prompt to the newest block when there is
 * none. Returns the block it is at now; "end" when the step went past the
 * newest one, which ends the choice; null when there is nowhere to go.
 */
export function stepChoice(
  sessionId: string,
  step: ChoiceStep,
  extend = false,
): BlockChromeEntry | "end" | null {
  const tracker = trackers.get(sessionId);
  // Turned off, the blocks are nowhere to be seen.
  if (!tracker || !getTerminalBlocksUi() || rowsAreTaken(sessionId)) return null;
  const list = listOf(tracker, drawnOver(tracker));
  const terminal = getTerminalInstance(sessionId);
  // It goes to what can be seen. What is chosen already stays while its rows
  // are looked for, which is why only a step asks this.
  const seen = { ...list, stands: (at: number) => list.stands(at) && isDrawn(tracker, terminal, at) };
  const next = stepFrom(seen, choiceOf(tracker), step, extend);
  if (next === null) return null;
  tracker.choice = next === "end" ? null : next;
  syncChrome(sessionId);
  return next === "end" ? "end" : blockEntry(sessionId, blockId(next.focus));
}

/** Ends the choice. Returns whether there was one. */
export function endChoice(sessionId: string): boolean {
  const tracker = trackers.get(sessionId);
  if (!tracker?.choice) return false;
  tracker.choice = null;
  syncChrome(sessionId);
  return true;
}

/** The ids of the chosen blocks, oldest first. `focus` is the one the keyboard
 * is at. */
export function chosenBlocks(sessionId: string): { ids: string[]; focus: string } | null {
  const tracker = trackers.get(sessionId);
  const choice = tracker && choiceOf(tracker);
  if (!tracker || !choice) return null;
  const list = listOf(tracker, drawnOver(tracker));
  const ids = chosenPlaces(list, choice).map((at) => blockId(list.numberAt(at)));
  return { ids, focus: blockId(choice.focus) };
}

/** Whether any block is chosen: asked for every key. */
export function hasChoice(sessionId: string): boolean {
  const tracker = trackers.get(sessionId);
  return tracker !== undefined && choiceOf(tracker) !== null;
}

/** The command that printed a row of the terminal, and where it ran. */
export interface PrintedBy {
  command: string;
  /** Where a relative path on the row may be looked up. */
  folder: string | undefined;
  /** The row is output, and not a prompt or what was typed at one. */
  output: boolean;
}

/** What printed buffer row `row`; undefined where no block has it. */
export function printedBy(sessionId: string, row: number): PrintedBy | undefined {
  const block = getBlockChromeView(sessionId, row, row)
    ?.blocks.filter(({ promptLine, endLine }) => promptLine <= row && row <= endLine)
    .at(-1);
  if (!block) return undefined;
  const live = block.entry === "live";
  return {
    command: block.commandText,
    folder: live ? actionCwd(sessionId) : block.meta.folder,
    output: block.entry === "command" && (block.startGone || row > block.commandLine),
  };
}

/** One block as it is now. */
export function blockEntry(sessionId: string, id: string): BlockChromeEntry | null {
  let found: BlockChromeEntry | null = null;
  snapshotOf(sessionId, (tracker, entry) => {
    const at = findBlock(tracker, id);
    if (at) found = entry(at.block, at.index);
    return [];
  });
  return found;
}

// ---------------------------------------------------------------------------
// The text of a block. Output is read from the terminal when it is asked for:
// no copy of it is kept, so what is gone from the terminal is gone.

/** Text of a block, with what there is to say about it. */
export interface BlockText {
  text: string;
  /** Whether the command is in it, and whether that is all of the command. */
  command: "whole" | "part" | null;
  /** What it holds of the output; null when none was asked for. */
  output: {
    lines: number;
    /** The command still runs. */
    soFar: boolean;
    /** Earlier lines left the scrollback. */
    startGone: boolean;
    /** Later lines were cleared from the screen. */
    endGone: boolean;
    /** Rows between them never came: see missingRows.ts. */
    gaps: boolean;
  } | null;
}

/** A block and its place in the list. The command that runs has the place
 * behind the last one. */
function findBlock(tracker: BlockTracker, id: string): { block: Block; index: number } | null {
  const index = placeOf(listOf(tracker), blockNumber(id));
  if (tracker.blocks[index]?.id === id) return { block: tracker.blocks[index], index };
  if (tracker.newest?.id === id) return { block: tracker.newest, index: 0 };
  const running = tracker.live?.block;
  return running?.id === id ? { block: running, index: tracker.blocks.length } : null;
}

/**
 * The command of a block, its output as it stands in the terminal now, or
 * both with a blank line between them. null when there is no such text: the
 * command is not known, or the rows of the output are gone or can no longer
 * be told from others.
 */
export function getBlockText(
  sessionId: string,
  blockId: string,
  what: "command" | "output" | "both",
): BlockText | null {
  const tracker = trackers.get(sessionId);
  const terminal = getTerminalInstance(sessionId);
  const found = tracker ? findBlock(tracker, blockId) : null;
  if (!tracker || !terminal || !found) return null;
  const { block, index } = found;

  let command: BlockText["command"] = null;
  if (what !== "output") {
    if (block.command.trim() === "") return null;
    command = block.incomplete ? "part" : "whole";
  }
  if (what === "command") return { text: block.command, command, output: null };

  if (block.kind !== "command") return null;
  const grid = gridOf(terminal);
  const a = lineOf(block.a);
  let typedEnd: number | null = null;
  if (a !== null && block.regionLogical) {
    typedEnd = verifyRegion(grid, a, block.regionLogical);
    // Something else was drawn there: the marks are not where the rows are.
    if (typedEnd === null) return null;
  }
  const now = outputNow(terminal, tracker, block, index, typedEnd);
  if (!now) return null;
  const output = joinOutput(grid, now, !block.running);
  if (output === "" && (now.startGone || now.endGone)) return null;
  return {
    text: command ? [block.command, output].filter(Boolean).join("\n\n") : output,
    command,
    output: {
      lines: output === "" ? 0 : output.split("\n").length,
      soFar: block.running,
      startGone: now.startGone,
      endGone: now.endGone,
      gaps: rowsMissing(sessionId, now.from, now.endRow),
    },
  };
}

/** Text of several blocks, oldest first, with what there is to say about it. */
export interface BlocksText {
  text: string;
  /** How many of the blocks are in it. */
  blocks: number;
  /** How many are not, or not with everything that was asked for, because the
   * command is not known or the output can no longer be read. */
  without: number;
  /** A command of which only a part is known, or lines that left the terminal. */
  partly: boolean;
  /** A command that still runs. */
  soFar: boolean;
}

/**
 * The text of several blocks as one: commands on lines of their own, outputs
 * with an empty line between them, and for "both" a command, then its output,
 * with an empty line before the next command. A command that printed nothing
 * is its command alone.
 */
export function getBlocksText(
  sessionId: string,
  blockIds: readonly string[],
  what: "command" | "output" | "both",
): BlocksText {
  const all: BlocksText = { text: "", blocks: 0, without: 0, partly: false, soFar: false };
  const texts: string[] = [];
  for (const id of blockIds) {
    const command = what === "output" ? null : getBlockText(sessionId, id, "command");
    const output = what === "command" ? null : getBlockText(sessionId, id, "output");
    const typed = blockKind(sessionId, id) === "promptOnly";
    if ((what !== "output" && !command) || (what !== "command" && !output && !typed)) all.without += 1;
    const parts = [command?.text, output?.text].flatMap((part) => (part && withoutLastBreaks(part)) || []);
    if (parts.length === 0) continue;
    texts.push(parts.join("\n"));
    all.blocks += 1;
    all.partly ||= command?.command === "part";
    const read = output?.output;
    all.partly ||= Boolean(read?.startGone || read?.endGone || read?.gaps);
    all.soFar ||= Boolean(output?.output?.soFar);
  }
  all.text = texts.join(what === "command" ? "\n" : "\n\n");
  return all;
}

/** The text up to its last line that is not empty. A pattern would begin again
 * at each of many empty lines. */
function withoutLastBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end -= 1;
  return text.slice(0, end);
}

function blockKind(sessionId: string, id: string): Block["kind"] | undefined {
  const tracker = trackers.get(sessionId);
  return tracker && findBlock(tracker, id)?.block.kind;
}

interface OutputNow extends OutputRows {
  startGone: boolean;
  endGone: boolean;
}

/**
 * Where a command's output stands now; null when that is not known any more.
 * Its ends are known by markers, which move with their rows and go with them:
 * the scrollback drops its oldest rows, and clearing the screen drops what is
 * on it. Where one is gone, what stands next to the output is its end.
 *
 * `index` is the block's place in the list (see `findBlock`). `typedEnd` is
 * the last row of its typed line, where that was looked up just now.
 */
function outputNow(
  terminal: Terminal,
  tracker: BlockTracker,
  block: Block,
  index: number,
  typedEnd: number | null,
): OutputNow | null {
  const a = lineOf(block.a);
  const out = lineOf(block.out);
  let from: number;
  let startGone = false;
  if (out !== null) {
    // The command can have started when there was no row below its line yet.
    from = typedEnd === null ? out : Math.max(out, typedEnd + 1);
  } else if (a !== null) {
    from = typedEnd === null ? a + block.regionRows : typedEnd + 1;
  } else {
    const above = endAbove(terminal, tracker, index);
    // Nothing that stands above the output is known, and its start was not
    // pushed out, or what is older would be gone too: it was cleared. How much
    // of what is older is above it cannot be told.
    if (above === null || (above === 0 && lineOf(block.above) !== null)) return null;
    from = above;
    // Above the screen a row goes in no other way.
    startGone = above === 0 && (index < tracker.cold || scrollbackFull(terminal));
  }

  // A prompt never starts above the end of the command before it, so this is
  // also where the next block starts.
  const end = block.running
    ? { row: cursorOf(terminal).row, col: terminal.cols }
    : whereIs(terminal, block.d);
  // With both ends gone nothing tells what is left of it from what is older.
  if (!end && a === null && out === null) return null;
  const until = end ?? startBelow(tracker, index);
  return until && { from, endRow: until.row, endCol: until.col, startGone, endGone: !end || block.d?.cut === true };
}

/** The first row below what stands above a block; null when it is not known
 * where that ends. */
function endAbove(terminal: Terminal, tracker: BlockTracker, index: number): number | null {
  for (let i = index - 1; i >= 0; i--) {
    const above = tracker.blocks[i];
    const end = whereIs(terminal, above.d);
    if (end) return end.col > 0 ? end.row + 1 : end.row;
    const a = lineOf(above.a);
    if (a !== null && above.kind === "promptOnly") return a + above.regionRows;
    if (a !== null || lineOf(above.out) !== null) return null;
  }
  return 0;
}

/** Where the next block or the prompt below a block starts; null when that is
 * not known. */
function startBelow(tracker: BlockTracker, index: number): { row: number; col: number } | null {
  for (let i = index + 1; i < tracker.blocks.length; i++) {
    const { a, aCol, out, d } = tracker.blocks[i];
    const row = lineOf(a);
    if (row !== null) return { row, col: aCol };
    if (lineOf(out) !== null || lineOf(d?.line) !== null) return null;
  }
  const { live } = tracker;
  const row = lineOf(live?.a);
  return live && row !== null ? { row, col: live.aCol } : null;
}

/** Whether the scrollback has dropped rows at its top. A terminal that has got
 * higher since has room for a few more again, and is not longer for that. */
function scrollbackFull(terminal: Terminal): boolean {
  return terminal.buffer.normal.length > (terminal.options.scrollback ?? 0);
}

/** Rows at the end of an output that are searched for text when it ends. */
const PRINTED_LOOK = 200;

/** Keeps whether a command that ended printed anything but blanks. */
function notePrinted(terminal: Terminal, tracker: BlockTracker, block: Block): void {
  const now = outputNow(terminal, tracker, block, tracker.blocks.lastIndexOf(block), null);
  const from = now && Math.max(now.from, now.endRow - PRINTED_LOOK);
  block.printed =
    !now || from !== now.from || joinOutput(gridOf(terminal), { ...now, from }) !== "";
}

/** What there is to copy of a block's output. Asked for every block whenever
 * the chrome is drawn, so it reads one row at most. */
function outputOf(
  terminal: Terminal | undefined,
  tracker: BlockTracker,
  block: Block,
  index: number,
): BlockChromeEntry["output"] {
  if (block.kind !== "command" || !(block.running || block.printed)) return "none";
  const now = terminal ? outputNow(terminal, tracker, block, index, null) : null;
  if (!terminal || !now) return "unreadable";
  const last = now.endCol > 0 ? now.endRow : now.endRow - 1;
  if (!block.running) return now.from <= last ? "some" : "unreadable";
  const onLast = now.from === last && gridOf(terminal).rowText(last) !== "";
  return now.from < last || onLast ? "some" : "none";
}

/**
 * The finished blocks that something newer was drawn over. A row that is
 * erased in place keeps its markers (`clear` inside tmux does that to the top
 * row), so a prompt can stand where the prompt of an older block stood.
 */
function drawnOver(tracker: BlockTracker): Set<Block> {
  const over = new Set<Block>();
  let floor = lineOf(tracker.live?.a) ?? Number.POSITIVE_INFINITY;
  // What is above the screen was looked at when it went there (see `tidy`).
  for (let i = tracker.blocks.length - 1; i >= tracker.cold; i--) {
    const row = lineOf(tracker.blocks[i].a);
    if (row === null) continue;
    if (row >= floor) over.add(tracker.blocks[i]);
    else floor = row;
  }
  return over;
}

/** The last row a command printed on, as the rows are now. */
function outputEnd(
  terminal: Terminal | undefined,
  block: Block,
  cursorRow: number | undefined,
): number | null {
  if (block.kind === "promptOnly") return null;
  if (block.running) return cursorRow ?? null;
  const end = whereIs(terminal, block.d);
  return end && (end.col > 0 ? end.row : end.row - 1);
}

/** Whether a command whose first rows are gone lost them to the scrollback,
 * which drops its oldest rows: the rows that are left are its own then, from the
 * very first row on. */
function startLeft(
  terminal: Terminal | undefined,
  tracker: BlockTracker,
  block: Block,
  index: number,
): boolean {
  if (!terminal || lineOf(block.a) !== null) return false;
  if (lineOf(block.out) !== null) {
    // Some of the rows it was typed on are there still. Nothing older is.
    const full = index < tracker.cold || scrollbackFull(terminal);
    return full && lineOf(block.above) === null && endAbove(terminal, tracker, index) === 0;
  }
  const now = outputNow(terminal, tracker, block, index, null);
  return now !== null && now.startGone && now.from === 0;
}

/** The blocks on screen are drawn nowhere while it is not known which rows of
 * it are theirs. */
function unplaced(terminal: Terminal | undefined, tracker: BlockTracker, over: Set<Block>): void {
  if (!terminal || !tracker.adrift) return;
  const { baseY } = terminal.buffer.normal;
  const onScreen = tracker.blocks.slice(tracker.cold);
  if (tracker.live?.block) onScreen.push(tracker.live.block);
  for (const block of onScreen) {
    const row = lineOf(block.a);
    if (row !== null && row >= baseY) over.add(block);
  }
}

/** While a program draws the screen only the rows can tell whether they are still
 * those of a command that ran before. Where the shell did not prove itself there
 * is nothing to compare them with. */
function unproven(terminal: Terminal | undefined, tracker: BlockTracker, over: Set<Block>): void {
  if (!terminal) return;
  const { baseY } = terminal.buffer.normal;
  for (const block of tracker.blocks.slice(tracker.cold)) {
    if (!block.regionLogical && (lineOf(block.a) ?? -1) >= baseY) over.add(block);
  }
}

function entryOf(
  terminal: Terminal | undefined,
  tracker: BlockTracker,
  block: Block,
  index: number,
  cursorRow: number | undefined,
  gone: { count: number; over: Set<Block> },
): BlockChromeEntry {
  const over = gone.over.has(block);
  const a = over ? null : lineOf(block.a);
  const lastRow = outputEnd(terminal, block, cursorRow);
  const startGone = !over && a === null && lastRow !== null && startLeft(terminal, tracker, block, index);
  let promptLine: number;
  let commandLine: number;
  let endLine: number;
  if (a !== null) {
    promptLine = a;
    commandLine = a + block.regionRows - 1;
    endLine = Math.max(commandLine, lastRow ?? commandLine);
  } else if (startGone && lastRow !== null) {
    promptLine = 0;
    commandLine = (lineOf(block.out) ?? 0) - 1;
    endLine = Math.max(0, lastRow);
  } else {
    // Its rows are gone (the screen was wiped under it). Unique negative rows
    // keep it out of every drawing and row comparison.
    promptLine = commandLine = endLine = -100000 - gone.count++;
  }
  const stopped = block.exitCode === STOPPED;
  const failed = block.exitCode !== null && block.exitCode !== 0 && !stopped;
  return {
    id: block.id,
    kind: block.running ? "active" : failed ? "failed" : "ok",
    entry: block.kind,
    status: block.running
      ? "running"
      : block.kind === "promptOnly"
        ? "none"
        : block.exitCode === null
          ? "unknown"
          : stopped
            ? "stopped"
            : failed
              ? "failed"
              : "ok",
    running: block.running,
    verified: block.verified,
    promptLine,
    commandLine,
    endLine,
    commandText: block.command,
    source: block.source,
    incomplete: block.incomplete,
    coverable: block.coverable,
    regionLogical: block.rest?.lines ?? block.regionLogical,
    headLines: block.rest?.headLines ?? block.headLines,
    startGone,
    rerunBlocked: rerunBlockedBy(tracker, block),
    output: outputOf(terminal, tracker, block, index),
    exitCode: block.exitCode,
    meta: {
      cwd: block.cwd,
      folder: block.folder,
      gitBranch: block.branch,
      startedAt: block.startedAt,
      endedAt: block.endedAt ?? undefined,
    },
    lineCount: Math.max(1, endLine - promptLine + 1),
    place: placeInList(tracker, block),
  };
}

function placeInList(tracker: BlockTracker, block: Block): BlockChromeEntry["place"] {
  if (!canChoose(block)) return undefined;
  const oldest = tracker.blocks[0] ?? tracker.live?.block ?? block;
  const before = canChoose(oldest) ? oldest.ordinal - 1 : oldest.ordinal;
  return { at: block.ordinal - before, of: tracker.choosable - before };
}

/** Every block of a session, oldest first, then the command that runs or the
 * prompt being typed at. What is drawn is asked of `getBlockChromeView`. */
export function getBlockChromeSnapshot(
  sessionId: string,
): BlockChromeSnapshot | undefined {
  return snapshotOf(sessionId, (tracker, entry) => {
    const { newest, blocks } = tracker;
    const all = blocks.map(entry);
    // Its rows are gone, and it can still be run again.
    if (newest && !blocks.includes(newest)) all.unshift(entry(newest, 0));
    return all;
  });
}

/**
 * The blocks with a row from `first` to `last`, the next one below them and the
 * command that runs or the prompt being typed at. It costs the same however
 * many blocks the session has.
 */
export function getBlockChromeView(
  sessionId: string,
  first: number,
  last: number,
): BlockChromeSnapshot | undefined {
  return snapshotOf(sessionId, (tracker, entry, terminal) => {
    const { blocks, cold } = tracker;
    if (!terminal) return [];
    // Above the screen their rows are in order: the last one that starts on or
    // above the first row asked for is the first with a row among those.
    let from = 0;
    for (let to = cold; from < to; ) {
      const middle = (from + to) >> 1;
      if (firstRowOf(terminal, blocks[middle]) <= first) from = middle + 1;
      else to = middle;
    }
    const seen: BlockChromeEntry[] = [];
    for (let i = Math.max(0, from - 1); i < blocks.length; i++) {
      seen.push(entry(blocks[i], i));
      if (i < cold && firstRowOf(terminal, blocks[i]) > last) return seen;
    }
    return seen;
  });
}

function snapshotOf(
  sessionId: string,
  pick: (
    tracker: BlockTracker,
    entry: (block: Block, index: number) => BlockChromeEntry,
    terminal: Terminal | undefined,
  ) => BlockChromeEntry[],
): BlockChromeSnapshot | undefined {
  const tracker = trackers.get(sessionId);
  if (!tracker) return undefined;
  const terminal = getTerminalInstance(sessionId);
  const cursorRow = terminal ? cursorOf(terminal).row : undefined;
  putRight(sessionId, tracker);
  // `terminal.clear()` and a smaller scrollback are followed by no byte.
  dropGone(tracker);
  const live = tracker.live;
  if (terminal && live) {
    reanchorIfLost(terminal, tracker, live);
    if (tracker.stirred && live.block) alignRunning(sessionId, terminal, tracker);
    tracker.stirred = false;
  }
  const over = drawnOver(tracker);
  unplaced(terminal, tracker, over);
  const drawn = sessionFullScreen(sessionId);
  if (drawn) unproven(terminal, tracker, over);
  const gone = { count: 0, over };
  const entry = (block: Block, index: number): BlockChromeEntry => {
    const made = entryOf(terminal, tracker, block, index, cursorRow, gone);
    made.meta.shownCwd = placeToShow(sessionId, block.cwd);
    return made;
  };
  const blocks = pick(tracker, entry, terminal);
  if (live?.block) {
    blocks.push(entry(live.block, tracker.blocks.length));
  } else if (terminal && live && cursorRow !== undefined) {
    const a = lineOf(live.a);
    // Where the shell marked the start of its prompt the live entry starts
    // there. An old hook marks before the prompt is drawn, so its entry
    // follows the cursor row, as it always did.
    const marked = live.verified && a !== null && a <= cursorRow;
    const said = marked ? linesSaidBefore(tracker, live) : 0;
    const first = marked ? rowOfLine(gridOf(terminal), a, said) : cursorRow;
    blocks.push({
      id: "active",
      kind: "active",
      entry: "live",
      status: "none",
      composing: true,
      running: false,
      verified: live.verified,
      promptLine: first,
      commandLine: cursorRow,
      endLine: cursorRow,
      commandText: "",
      source: "none",
      incomplete: false,
      // Its rows are replaced because the box shows what is typed there, so
      // the box must know where the typed line starts. While tmux draws, the
      // cursor can be further up, on a command whose row reads like a prompt.
      // A program that has the keys has no box.
      coverable:
        !drawn &&
        a !== null &&
        a <= cursorRow &&
        live.aCol === 0 &&
        live.promptText !== null &&
        live.verified &&
        mirrorOrigin(tracker, live) !== null,
      regionLogical: live.verified ? live.promptText?.slice(said) ?? null : null,
      headLines: (live.promptText?.length ?? 1) - 1 - said,
      boxed: rowsInBox(terminal, tracker, live, first, cursorRow),
      startGone: false,
      rerunBlocked: "Nothing ran here.",
      output: "none",
      exitCode: null,
      meta: {
        cwd: getTerminalCwd(sessionId),
        shownCwd: placeToShow(sessionId, getTerminalCwd(sessionId)),
        gitBranch: getTerminalGitBranch(sessionId),
        startedAt: live.startedAt,
      },
      lineCount: Math.max(1, cursorRow - first + 1),
    });
  }
  const choice = choiceOf(tracker);

  return {
    sessionId,
    blocks,
    context: tracker.context,
    uncoverLivePrompt: tracker.uncoverLivePrompt,
    running: tracker.state === "running",
    painted:
      drawn || (terminal !== undefined && live !== null && painted(terminal, tracker, live)),
    choice: choice && { ...boundsOf(choice), focus: blockId(choice.focus) },
  };
}

/** Something goes to the first row of the screen; `anew`: tmux, to draw all of it. */
function goesHome(terminal: Terminal, tracker: BlockTracker, anew: boolean): void {
  const { live } = tracker;
  if (!live) return;
  if (anew && live.homes === 0 && tracker.state === "running") {
    const { baseY, cursorY } = terminal.buffer.active;
    live.before = rowsOf(terminal, baseY, baseY + cursorY);
  }
  live.homes += 1;
  live.homedAt = Date.now();
  live.homedAtInput = tracker.inputSeq;
}

function rowsOf(terminal: Terminal, from: number, until: number): string[] {
  const grid = gridOf(terminal);
  return Array.from({ length: until - from }, (_, at) => grid.rowText(from + at));
}

/** By then a program has drawn what it draws when it starts or for a key, in milliseconds. */
const TAKES_MS = 1000;

/**
 * Not all that goes to the first row while a command runs is a program that
 * takes the screen. tmux draws everything again some seconds after it was
 * attached, after a burst of output and for another client. Then the same rows
 * stand there, further up by what was printed since; or rows go up later on and
 * not for a key, as they do for output and not for a pager.
 */
function goesOnPrinting(sessionId: string, terminal: Terminal, tracker: BlockTracker): void {
  const { live } = tracker;
  if (!live || live.homes <= 0 || tracker.state !== "running" || terminal.buffer.active.type !== "normal") return;
  const { baseY } = terminal.buffer.normal;
  if (live.before && !stillDraws(sessionId, tracker)) {
    if (showsTheRest(live.before, rowsOf(terminal, baseY, baseY + terminal.rows))) live.homes = 0;
    live.before = null;
  }
  if (tracker.inputSeq !== live.homedAtInput) {
    live.homedAtInput = tracker.inputSeq;
    live.homedAt = Date.now();
  }
  const top = lineOf(live.top);
  const quiet = Date.now() - live.homedAt >= TAKES_MS;
  if (quiet && top !== null && top < baseY) live.homes = 0;
  if (quiet && top !== null && live.homes > 0) return;
  live.top?.dispose();
  live.top = quiet && live.homes > 0 ? markerAt(terminal, baseY) : null;
}

/**
 * The host was asked at `at`, and no program had the other screen. What went to
 * the first row before was output: more than a screen of it that comes at once
 * is drawn by tmux from there down, as the first page of a pager is.
 */
export function noteNoOtherScreen(sessionId: string, at: number): void {
  const live = trackers.get(sessionId)?.live;
  if (!live || live.homes <= 0 || live.homedAt >= at) return;
  live.homes = 0;
  live.before = null;
  syncChrome(sessionId);
}

/** A command that went to the first row draws the screen: tmux keeps the
 * alternate screen of a pager or an editor to itself, and not every program
 * that takes one is known by its name. At a prompt nothing does while the
 * prompt is there. */
function painted(terminal: Terminal, tracker: BlockTracker, live: LiveCycle): boolean {
  if (live.homes <= 0) return false;
  if (tracker.state === "running") return true;
  const a = lineOf(live.a);
  if (!live.promptText) return false;
  return a === null || verifyRegion(gridOf(terminal), a, live.promptText, true) === null;
}

/**
 * Queue one shell mark. `detail` carries what a verified session's marks
 * say (the command line, the hook's description of itself) and when the
 * mark arrived; a caller that passes none gets the unverified treatment.
 */
export function queueBlockPhase(
  sessionId: string,
  phase: TerminalBlockPhase,
  exitCode: number | null,
  detail?: BlockPhaseDetail,
): void {
  ensure(sessionId).pending.push({
    phase,
    exitCode,
    command: detail?.command ?? null,
    integration: detail?.integration ?? null,
    // The arrival time, not the time the mark is applied: a parse backlog
    // must not stretch a command's duration.
    at: detail?.at ?? Date.now(),
  });
}

export function flushBlockPhases(sessionId: string, terminal: Terminal): void {
  const tracker = trackers.get(sessionId);
  if (!tracker || tracker.pending.length === 0) return;
  // Exactly ONE phase per flush op. Each op is enqueued right after the
  // data write that precedes its mark; the backend emits one flush per
  // phase, so counts pair 1:1. Draining the whole queue here applied later
  // phases against an EARLIER buffer state — under bursty output (apt,
  // restore replays) every block got attributed to the oldest prompt row.
  const item = tracker.pending.shift();
  if (!item) return;
  // While the blocks are turned off nothing calls `refreshActiveBlock`.
  const unseen = !getTerminalBlocksUi();
  if (unseen) keepUp(sessionId, terminal, tracker);
  applyPhase(sessionId, terminal, tracker, item);
  if (unseen) keepUp(sessionId, terminal, tracker);
  syncChrome(sessionId);
}

/** Brings the blocks in step with what is in the terminal now. */
function keepUp(sessionId: string, terminal: Terminal, tracker: BlockTracker): void {
  tracker.stirred = true;
  goesOnPrinting(sessionId, terminal, tracker);
  if (tracker.live) settle(sessionId, terminal, tracker, tracker.live);
  tidy(terminal, tracker);
}

/**
 * Runs after every chunk the terminal parsed: the moments the screen has
 * caught up with the stream. Cheap unless something is waiting for that.
 */
export function refreshActiveBlock(sessionId: string, terminal: Terminal): void {
  const tracker = trackers.get(sessionId);
  if (tracker) keepUp(sessionId, terminal, tracker);
  syncChrome(sessionId);
}

// What came since the last mark was not looked at while they were turned off.
subscribeTerminalBlocksUi((on) => {
  if (!on) {
    for (const tracker of trackers.values()) tracker.choice = null;
    return;
  }
  for (const sessionId of trackers.keys()) {
    const terminal = getTerminalInstance(sessionId);
    if (terminal) refreshActiveBlock(sessionId, terminal);
  }
});

function isVersion2(integration: ShellIntegrationReport | null): boolean {
  return integration !== null && integration.version >= 2;
}

function applyPhase(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  item: PendingPhase,
): void {
  // A prompt that was found is drawn again without its start each time: for
  // the next size of the window, or by the shell itself. With its key as the
  // first mark there is, it is the prompt of a shell that is older than this
  // page or this window.
  const attached =
    isAsked(sessionId) ||
    tracker.seed?.state === "prompt" ||
    tracker.live?.found === true ||
    (!tracker.marksSeen && isVersion2(item.integration));
  // The first real mark replaces whatever the app assumed about the pane.
  tracker.seed = null;
  tracker.marksSeen = true;
  const pos = cursorOf(terminal);
  recordPhase(item.phase, pos, tracker.state);
  switch (item.phase) {
    case "promptStart":
      promptStarted(sessionId, terminal, tracker, item, pos);
      break;
    case "commandStart":
      if (attached && promptFound(sessionId, terminal, tracker, item, pos)) break;
      promptEnded(sessionId, terminal, tracker, pos);
      break;
    case "outputStart":
      commandStarted(sessionId, terminal, tracker, item, pos);
      break;
    case "commandEnd":
      commandEnded(sessionId, terminal, tracker, item, pos);
      break;
    default:
      break;
  }
}

function newCycle(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  at: { row: number; col: number },
  item: PendingPhase,
  verified: boolean,
): LiveCycle {
  watchRows(sessionId, terminal, tracker);
  tracker.cycle += 1;
  tracker.hints = tracker.hints.filter((h) => h.cycle >= tracker.cycle);
  return {
    verified,
    found: false,
    integration: verified ? item.integration : null,
    a: markerAt(terminal, at.row),
    aCol: at.col,
    aTaken: false,
    unanchored: false,
    b: null,
    bPending: false,
    bAt: 0,
    bEarly: false,
    inputSeqAtB: tracker.inputSeq,
    typedAhead: false,
    promptText: null,
    looks: null,
    promptLines: 0,
    toCursor: null,
    refound: false,
    inBox: [],
    restInBox: false,
    passed: 0,
    outran: false,
    redraws: 0,
    homes: 0,
    homedAt: 0,
    homedAtInput: 0,
    before: null,
    top: null,
    startedAt: item.at,
    block: null,
  };
}

function dropLive(tracker: BlockTracker): void {
  const live = tracker.live;
  if (!live) return;
  if (live.promptLines > 0) {
    const shell = live.integration?.shell ?? "";
    const seen = tracker.promptLines;
    const counts = seen.shell === shell ? seen.counts.slice(1 - PROMPT_SAMPLES) : [];
    tracker.promptLines = { shell, counts: [...counts, live.promptLines] };
  }
  live.b?.marker.dispose();
  live.top?.dispose();
  if (!live.aTaken) live.a.dispose();
  tracker.live = null;
}

/** Prompt start. The hooks send it once per prompt, from the code that runs
 * before the prompt is drawn; a redraw of the prompt does not repeat it. */
function promptStarted(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  item: PendingPhase,
  pos: { row: number; col: number },
): void {
  // A new shell prompt: whatever full-screen app ran has exited.
  resetTuiState(sessionId);
  const live = tracker.live;
  if (tracker.state === "running" && live?.block) {
    // A prompt while a command runs: its end mark was lost, or a shell
    // inside it carries the hooks. The command is over; how is not known.
    closeBlock(sessionId, terminal, tracker, live.block, null, item.at, pos, false);
  } else if (live && (tracker.state === "prompt" || tracker.state === "input")) {
    if (lineOf(live.a) === pos.row && live.aCol === pos.col) {
      // The same prompt announced again; nothing on screen moved.
      live.redraws += 1;
      return;
    }
    // The prompt before this one ended without running anything: Enter on
    // an empty line, Ctrl+C, the first Enter of a history verification. Where
    // all of the screen was drawn again in between, other text can be on its
    // rows: bash draws its prompt once more when the window changes, and that
    // is still the same one.
    if (!tracker.drawnAgain || standsThere(terminal, live)) {
      endPromptWithoutCommand(terminal, tracker, live, pos.row, item.at);
    }
  }
  dropLive(tracker);

  tracker.redrawn = tracker.redraws;
  tracker.redraws = false;

  // The prompt cannot start before the place the last command ended.
  let at = pos;
  const d = tracker.posD;
  const dRow = lineOf(d?.marker);
  if (d && dRow !== null && (pos.row < dRow || (pos.row === dRow && pos.col < d.col))) {
    at = { row: dRow, col: d.col };
  }
  d?.marker.dispose();
  tracker.posD = null;

  tracker.live = newCycle(sessionId, terminal, tracker, at, item, isVersion2(item.integration));
  tracker.state = "prompt";
  // Nothing has been drawn since the block before it was seen on its rows.
  if (tracker.blocks.at(-1)?.below === null) measureLast(terminal, tracker, at.row);
}

/** Whether the prompt is still on its rows with nothing typed at it. Text
 * behind it can be a command that another prompt ran. */
function standsThere(terminal: Terminal, live: LiveCycle): boolean {
  const row = lineOf(live.a);
  const text = live.promptText;
  return row !== null && text !== null && verifyRegion(gridOf(terminal), row, text) !== null;
}

/**
 * A prompt that ran nothing becomes an entry of its own, so its rows are
 * accounted for: the text typed at it (if any) is its label. Only where the
 * shell marked both ends of the prompt; otherwise the rows are left alone.
 */
function endPromptWithoutCommand(
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
  nextRow: number,
  at: number,
): void {
  const aRow = lineOf(live.a);
  const bRow = lineOf(live.b?.marker);
  if (!live.verified || live.aCol !== 0 || aRow === null || !live.b || bRow === null) return;
  if (bRow < aRow || bRow >= nextRow) return;
  const grid = gridOf(terminal);
  const several = linesInBox(grid, tracker, live, { row: bRow, col: live.b.col });
  const typed =
    several && several.to < nextRow
      ? { text: several.text.trimEnd(), end: several.to }
      : screenInput(grid, bRow, live.b.col, nextRow - 1, tracker.right);
  // Nothing was typed at it: a program in the background printed that.
  if (typed.text !== "" && tracker.inputReported && tracker.inputSeq === live.inputSeqAtB) return;
  const end = typed.text === "" ? bRow : typed.end;
  live.aTaken = true;
  pushBlock(tracker, {
    id: nextBlockId(tracker),
    ordinal: typed.text.trim() === "" ? tracker.choosable : ++tracker.choosable,
    kind: "promptOnly",
    verified: true,
    command: typed.text,
    shellText: null,
    source: typed.text === "" ? "none" : "screen",
    incomplete: false,
    late: false,
    exitCode: null,
    running: false,
    cwd: undefined,
    branch: undefined,
    startedAt: null,
    endedAt: at,
    a: live.a,
    aCol: 0,
    regionRows: end - aRow + 1,
    regionLogical: regionText(grid, aRow, end),
    headLines: regionText(grid, aRow, bRow).length - 1,
    found: live.found,
    rest: null,
    away: false,
    coverable: true,
    above: null,
    out: null,
    d: null,
    below: null,
    printed: false,
    hint: "",
    ahead: false,
    anchors: null,
    rule: typed.text === "" ? "none" : "screen",
    disagrees: false,
    settle: null,
  });
}

/**
 * How many of the lines between the prompt-start mark and the end of the
 * prompt are the prompt. Both hooks send the mark after everything that runs
 * or is said before a prompt, bash's as the first thing of the prompt itself,
 * so where both marks are in their place in the output (`inPlace`) all of them
 * are, unless they are more than a prompt takes: then only its last line. A
 * hook of an older release sends the first one earlier, and the shell prints
 * between the two: a finished job, new mail, what the user's own
 * PROMPT_COMMAND says. And what tmux draws can come behind a mark. A prompt is
 * as tall as the prompts before it, so the lowest of the last few is believed
 * there.
 */
function promptHeight(
  tracker: BlockTracker,
  live: LiveCycle,
  far: boolean,
  inPlace: boolean,
): number {
  if (inPlace && !far && live.verified && !tracker.drawnAgain) return Number.POSITIVE_INFINITY;
  const shell = live.integration?.shell ?? "";
  const { shell: seen, counts } = tracker.promptLines;
  if (seen === shell && counts.length > 0) return Math.min(...counts);
  return far ? 1 : Number.POSITIVE_INFINITY;
}

/**
 * How many of the first lines of the prompt that waits may be something the
 * shell said before it, which a hook of an older release reports as a part of
 * it. The box has nothing of these lines, so they have to be seen. The marks do
 * not tell: it is what stands above a prompt as tall as those before it, and
 * did not stand there the last time. Empty lines say nothing.
 */
function linesSaidBefore(tracker: BlockTracker, live: LiveCycle): number {
  const { shell, counts } = tracker.promptLines;
  const text = live.promptText;
  if (!text || counts.length === 0 || shell !== (live.integration?.shell ?? "")) return 0;
  const more = Math.max(0, text.length - Math.min(...counts));
  const before = tracker.blocks.at(-1);
  const known = before?.regionLogical?.slice(0, before.headLines) ?? [];
  return text.slice(0, more).some((line) => line !== "" && !known.includes(line)) ? more : 0;
}

/** The row that line `line` of the text from row `first` on starts on. */
function rowOfLine(grid: GridReader, first: number, line: number): number {
  let row = first;
  for (let left = line; left > 0; row++) if (!grid.isWrapped(row + 1)) left -= 1;
  return row;
}

/**
 * The prompt ends at `pos`: reads it, and moves its start below the lines
 * that are not a part of it. Those stay on screen and belong to no block,
 * except where the marks did not keep their place in the output: tmux can
 * pass them on before the text it read together with them. The rows that
 * follow a mark in the middle of a line, or more rows than a prompt takes,
 * are then the rest of the last command's output.
 */
function readPrompt(
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
  pos: { row: number; col: number },
  inPlace: boolean,
): string[] | null {
  let aRow = lineOf(live.a);
  if (aRow === null) return null;
  const grid = gridOf(terminal);
  // The prompt starts with a line end, and that ended the output's last line.
  const broken = live.aCol > 0 && pos.row > aRow && grid.rowText(aRow, live.aCol) === "";
  if (inPlace && live.verified && broken && !grid.isWrapped(aRow + 1)) {
    aRow += 1;
    movePrompt(terminal, tracker, live, aRow);
  }
  const text = regionText(grid, aRow, pos.row, pos.col);
  const far = live.passed + pos.row - aRow > PROMPT_MAX_ROWS;
  const height = promptHeight(tracker, live, far, inPlace);
  if (text.length > height && !live.verified) {
    // An old hook does not say where its prompt ends. Where one stands at the
    // mark, what is below it was typed ahead or pasted there.
    const line = height === 1 && live.aCol > 0 ? grid.rowText(aRow, live.aCol) : text[height - 1];
    if (ps1EndRe().test(line.slice(0, 80))) return text;
  }
  if (!far) live.promptLines = Math.max(live.promptLines, text.length);
  if (text.length <= height) return text;
  const top = topOfLines(grid, pos.row, height, aRow);
  live.passed += top - aRow;
  if (!inPlace && (far || live.aCol > 0)) live.outran = true;
  movePrompt(terminal, tracker, live, top);
  if (live.outran) {
    extendOutput(terminal, tracker, top - live.passed, top);
    live.passed = 0;
  }
  return text.slice(-height);
}

/** The command that seemed to end on row `from` goes on to row `to`. */
function extendOutput(terminal: Terminal, tracker: BlockTracker, from: number, to: number): void {
  const block = tracker.blocks.at(-1);
  if (!block || block.kind !== "command") return;
  if (whereIs(terminal, block.d)?.row !== from) return;
  if (block.ahead && !block.verified) readAhead(terminal, block);
  disposePlace(block.d);
  block.d = placeAt(terminal, { row: to, col: 0 });
  block.below = null;
  notePrinted(terminal, tracker, block);
}

function endAt(
  terminal: Terminal,
  pos: { row: number; col: number },
  quality: EndOfPrompt["quality"],
): EndOfPrompt {
  const start = topOfLines(gridOf(terminal), pos.row, 1, 0);
  const cells = (pos.row - start) * terminal.cols + pos.col;
  return { marker: markerAt(terminal, pos.row), col: pos.col, cells, quality };
}

function setEndOfPrompt(
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
  pos: { row: number; col: number },
  quality: EndOfPrompt["quality"],
): void {
  live.b?.marker.dispose();
  live.b = endAt(terminal, pos, quality);
  const text = readPrompt(terminal, tracker, live, pos, quality === "exact" && pos.col > 0);
  if (text) live.promptText = text.some((line) => line !== "") ? text : null;
}

/** Whether `pos` can be the end of the prompt that starts at the live mark. */
function afterPromptStart(live: LiveCycle, pos: { row: number; col: number }, strictly: boolean): boolean {
  const aRow = lineOf(live.a);
  if (aRow === null) return false;
  if (pos.row > aRow) return true;
  return pos.row === aRow && (strictly ? pos.col > live.aCol : pos.col >= live.aCol);
}

/**
 * The end of a prompt that was there before this tab was: its start was not
 * seen, so the cycle begins with the line the typed text is on. The rows of a
 * taller prompt above it stay as they are.
 *
 * A mark without the key proves nothing: until the shell reports the command,
 * with its key, none of these rows is replaced.
 */
function promptFound(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  item: PendingPhase,
  pos: { row: number; col: number },
): boolean {
  const { live } = tracker;
  if (tracker.state === "running" || (live?.verified && !live.found)) return false;
  const grid = gridOf(terminal);
  // An old hook sends both marks before it draws a new prompt.
  if (live && !live.found && lineOf(live.a) === pos.row && live.aCol === pos.col) return false;
  // bash sends it from an empty row where it draws only the end of a long
  // line. A prompt has text before its end.
  if (pos.col === 0 || grid.rowText(pos.row).slice(0, pos.col).trim() === "") return true;
  const top = topOfLines(grid, pos.row, 1, terminal.buffer.normal.baseY);
  dropLive(tracker);
  const found = newCycle(sessionId, terminal, tracker, { row: top, col: 0 }, item, isVersion2(item.integration));
  found.found = true;
  // What was typed is on the row already.
  found.typedAhead = true;
  found.bAt = Date.now();
  tracker.live = found;
  tracker.state = "input";
  setEndOfPrompt(terminal, tracker, found, pos, "exact");
  noteAnswer(sessionId);
  return true;
}

/**
 * End of prompt. A version 2 hook sends it as the last thing of the prompt
 * string, so it is repeated whenever the prompt is drawn again (a cleared
 * screen, a resize, a history verification). An old hook sends it before the
 * prompt is drawn: its position says nothing and is not used.
 */
function promptEnded(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  pos: { row: number; col: number },
): void {
  const live = tracker.live;
  if (!live || (tracker.state !== "prompt" && tracker.state !== "input")) return;
  if (live.verified) noteAnswer(sessionId);
  const first = tracker.state === "prompt";
  tracker.state = "input";
  if (first) {
    live.bAt = Date.now();
    live.inputSeqAtB = tracker.inputSeq;
    live.typedAhead = tracker.typedAhead;
    tracker.typedAhead = false;
  }
  if (!live.verified) {
    live.bPending = first;
    return;
  }
  if (first) {
    // No text before it on its row: the prompt ends with a line break, or is
    // not drawn yet. The cursor will tell, unless something was typed ahead.
    live.bEarly = pos.col === 0 || (lineOf(live.a) === pos.row && pos.col <= live.aCol);
  } else {
    live.redraws += 1;
    // Where the first mark came ahead of the prompt this one does too: it
    // stands where the cursor was before the prompt was drawn again.
    if (live.bEarly && live.b?.quality !== "exact") return;
    moveToRedrawnPrompt(terminal, tracker, live, pos);
  }
  if (afterPromptStart(live, pos, true) && !(live.bEarly && live.typedAhead)) {
    setEndOfPrompt(terminal, tracker, live, pos, "exact");
    live.bPending = live.bEarly && pos.col === 0;
    return;
  }
  // The mark is not where a prompt's end can be: it outran the prompt
  // text. The cursor is read when the screen has settled, while nothing
  // has been typed, neither now nor ahead of the prompt.
  if (first || lineUntouched(tracker, live)) {
    live.b?.marker.dispose();
    live.b = null;
    live.bPending = !live.typedAhead;
  }
}

/**
 * The prompt was drawn again and ends at `pos` now. When it starts on another
 * row than before (the screen was cleared; the line editor showed a history
 * expansion for confirmation, or a list of completions, and went on below),
 * the live prompt moves there; a prompt left behind above, with what was
 * typed at it, becomes an entry of its own.
 */
function moveToRedrawnPrompt(
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
  pos: { row: number; col: number },
): void {
  const grid = gridOf(terminal);
  let aRow = lineOf(live.a);
  // A prompt never moves up unless the screen was cleared: the mark is void.
  if (aRow !== null && aRow > pos.row) aRow = null;
  // Nothing to tell the prompt by: it stays where the shell said it starts.
  if (aRow !== null && !live.promptText) return;
  const lines = live.promptText?.length ?? 1;
  const top = topOfLines(grid, pos.row, lines, aRow ?? terminal.buffer.normal.baseY);
  if (top === aRow) return;
  // Where all of the screen was drawn again another row can read like this one.
  const left = tracker.drawnAgain ? null : aRow;
  if (left !== null && live.promptText && verifyRegion(grid, left, live.promptText, true) !== null) {
    endPromptWithoutCommand(terminal, tracker, live, top, Date.now());
  }
  movePrompt(terminal, tracker, live, top);
}

/** The shell's prompt starts on another row than its first mark said. What is
 * above stays where it was, unless all of the screen was drawn again. */
function movePrompt(
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
  row: number,
): void {
  if (tracker.drawnAgain) live.refound = true;
  else measureLast(terminal, tracker, row);
  if (!live.aTaken) live.a.dispose();
  live.a = markerAt(terminal, row);
  live.aCol = 0;
  live.aTaken = false;
}

/**
 * Work that waits for the screen to catch up: the sampled end of a prompt, a
 * prompt whose rows were removed from the buffer, a command whose typed
 * line had not arrived when it started.
 */
function settle(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
): void {
  if (tracker.state === "prompt" || tracker.state === "input") {
    reanchorIfLost(terminal, tracker, live);
    const aRow = lineOf(live.a);
    if (aRow !== null && !tracker.redrawn) live.toCursor = cursorOf(terminal).row - aRow;
    if (live.bPending && tracker.state === "input") {
      const pos = cursorOf(terminal);
      if (!lineUntouched(tracker, live) || Date.now() - live.bAt > SETTLE_MS) {
        live.bPending = false;
      } else if (!live.verified) {
        // An old hook's mark never says where its prompt ends, and nothing
        // else here is told from where the cursor is. At the start of a row
        // the prompt is not drawn yet, or Enter was typed.
        if (pos.col > 0 && afterPromptStart(live, pos, true)) {
          live.looks = readPrompt(terminal, tracker, live, pos, false);
        }
      } else if (afterPromptStart(live, pos, false) && (live.b?.quality !== "exact" || pos.col > 0)) {
        setEndOfPrompt(terminal, tracker, live, pos, "sampled");
      }
    }
    // The shell draws its right prompt after the end of the prompt. Until
    // it is seen there, the one of the prompt before is expected: what was
    // typed ahead may be on the row already.
    const bRow = lineOf(live.b?.marker);
    if (live.b && bRow !== null && lineUntouched(tracker, live)) {
      const grid = gridOf(terminal);
      if (beforeRightPrompt(grid, bRow, live.b.col, tracker.right) === undefined) {
        tracker.right = rightPromptAt(grid, bRow, live.b.col) ?? tracker.right;
      }
    }
    if (tracker.redrawn) alignPrompt(sessionId, terminal, tracker, live);
    findEndAgain(terminal, tracker, lineOf(live.a));
    return;
  }
  const block = live.block;
  if (tracker.state !== "running" || !block?.settle) return;
  if (block.settle.left <= 0 || Date.now() > block.settle.until) {
    block.settle = null;
    return;
  }
  block.settle.left -= 1;
  if (block.verified) place(terminal, block);
  else readAhead(terminal, block);
  if (!needsAnotherLook(block)) block.settle = null;
}

/**
 * After much output tmux erases the screen and draws the end of it anew, and
 * the mark of where the output ended goes with that. When its first rows have
 * left the scrollback as well, with all that was older, the rows that are left
 * above the prompt are that command's.
 */
function findEndAgain(terminal: Terminal, tracker: BlockTracker, prompt: number | null): void {
  const index = tracker.blocks.length - 1;
  const last = tracker.blocks[index];
  if (last?.kind !== "command" || !prompt || (hasRows(last) && !last.d?.cut)) return;
  if (!scrollbackFull(terminal) || !last.above || lineOf(last.above) !== null) return;
  if (endAbove(terminal, tracker, index) !== 0) return;
  disposePlace(last.d);
  last.d = placeAt(terminal, { row: prompt, col: 0 });
}

/** Finds the prompt, and the blocks above it where they may have moved. */
function alignPrompt(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  live: LiveCycle,
): void {
  const { row, moved } = followPrompt(sessionId, terminal, tracker, live);
  const last = tracker.blocks.at(-1);
  const fresh = last !== undefined && !last.below && lineOf(last.a) !== null;
  tracker.adrift = row === null && (tracker.resized || tracker.drawnAgain);
  if (row === null) return;
  if (moved || fresh || live.refound || tracker.drawnAgain || tracker.resized || cutAtTop(terminal, tracker)) {
    align(terminal, tracker, row);
  }
  live.refound = false;
  // The prompt was found where the cursor is after something was typed at it:
  // the shell has drawn it for the new size. When rows move after that, tmux
  // draws all of them, and that is seen.
  if (tracker.inputSeq !== tracker.resizedAtInput) tracker.resized = false;
}

/**
 * The marker on the live prompt's first row is dropped when the row is
 * erased as a whole and by `terminal.clear()`, which keeps the cursor's row
 * and nothing above it. The prompt is as far above the cursor as it was
 * before, and it is taken to be there only while that row reads as it did:
 * no other row is looked at, however much it looks like the prompt. An old
 * hook's prompt is wherever the cursor is.
 */
function reanchorIfLost(terminal: Terminal, tracker: BlockTracker, live: LiveCycle): void {
  if (tracker.state !== "prompt" && tracker.state !== "input") return;
  if (!live.a.isDisposed || terminal.buffer.active.type !== "normal") return;
  const cursor = cursorOf(terminal);
  if (!live.verified) {
    live.a = markerAt(terminal, cursor.row);
    live.aTaken = false;
    return;
  }
  if (!live.promptText || live.toCursor === null) return;
  const top = cursor.row - live.toCursor;
  const end = verifyRegion(gridOf(terminal), top, live.promptText, true);
  if (end === null || end > cursor.row) return;
  live.a = markerAt(terminal, top);
  live.aTaken = false;
  live.refound = true;
  if (live.b?.marker.isDisposed) {
    live.b = { ...live.b, marker: markerAt(terminal, end) };
  }
}

/** Command start. */
function commandStarted(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  item: PendingPhase,
  pos: { row: number; col: number },
): void {
  if (tracker.state === "running" && tracker.live?.block) {
    // A second command start with no end between: the first command's end
    // was lost. It is over; how is not known.
    closeBlock(sessionId, terminal, tracker, tracker.live.block, null, item.at, pos, false);
    dropLive(tracker);
    tracker.state = "idle";
  }
  let live = tracker.live;
  if (!live || tracker.state === "idle") {
    // No prompt of this command was seen (the view attached mid-way): the
    // command exists, its prompt rows are not known.
    dropLive(tracker);
    live = newCycle(sessionId, terminal, tracker, pos, item, item.command !== null);
    live.unanchored = true;
    tracker.live = live;
  }

  if (!live.verified && live.bPending && Date.now() - live.bAt <= SETTLE_MS) {
    // The line was typed ahead, so its prompt was never seen without it.
    const row = pos.col === 0 ? pos.row - 1 : pos.row;
    const start = lineOf(live.a);
    if (start !== null && row - start > PROMPT_MAX_ROWS) {
      readPrompt(terminal, tracker, live, { row, col: terminal.cols }, false);
    }
  }

  // The key is in this report. `place` sees to it that its text is there.
  if (live.found && live.b && item.command !== null) live.verified = true;

  // Only a cycle whose prompt start was verified shows the shell's text.
  const report = live.verified ? item.command : null;
  const late = Boolean(report?.late);
  const aRow = lineOf(live.a);
  const bRow = lineOf(live.b?.marker);
  // A command starts on a row of its own, below its prompt. A mark that
  // arrives elsewhere came ahead of the typed line, or of the line's end (a
  // late one, behind the output); it does not say where the output starts.
  const below = live.unanchored || aRow === null ? 0 : Math.max(0, pos.row - aRow);
  const ahead = below === 0 || (pos.col !== 0 && !late);
  const block: Block = {
    id: nextBlockId(tracker),
    ordinal: ++tracker.choosable,
    kind: "command",
    verified: live.verified,
    found: live.found,
    command: "",
    shellText: report?.text ?? null,
    source: "none",
    incomplete: Boolean(report && (report.truncated || report.partial)),
    late,
    exitCode: null,
    running: true,
    // By now this prompt's directory and branch reports were parsed.
    cwd: getTerminalCwd(sessionId),
    folder: actionCwd(sessionId),
    branch: getTerminalGitBranch(sessionId),
    startedAt: late ? null : item.at,
    endedAt: null,
    a: live.a,
    aCol: live.aCol,
    regionRows: ahead ? below + 1 : 1,
    regionLogical: null,
    headLines: 0,
    rest: null,
    away: false,
    coverable: false,
    above: rowAboveScreen(terminal),
    out: null,
    d: null,
    below: null,
    printed: false,
    hint: "",
    ahead,
    anchors: {
      b: live.b && bRow !== null ? { marker: markerAt(terminal, bRow), col: live.b.col } : null,
      c: ahead ? null : markerAt(terminal, pos.row),
      prompt: live.promptText,
      right: tracker.right,
      cut: Boolean(report?.truncated),
    },
    rule: "none",
    disagrees: false,
    settle: null,
  };
  live.aTaken = true;
  live.block = block;
  tracker.choice = null;
  live.homes = 0;
  live.before = null;
  live.top?.dispose();
  live.top = null;
  tracker.state = "running";
  tracker.resized = false;
  tracker.adrift = false;

  if (live.unanchored) {
    block.command = block.shellText?.trim() ? block.shellText : "";
    block.source = block.command === "" ? "none" : "shell";
    block.out = markerAt(terminal, pos.row);
  } else {
    place(terminal, block);
    if (needsAnotherLook(block)) {
      block.settle = { until: Date.now() + SETTLE_MS, left: SETTLE_TRIES };
    }
  }
  if (!block.verified) {
    block.hint = takeHint(tracker) || guessCommandAboveCursor(terminal);
  } else {
    takeHint(tracker);
  }
}

/** Finds the block's prompt rows and label from its anchors. */
function place(terminal: Terminal, block: Block): void {
  const grid = gridOf(terminal);
  const aRow = lineOf(block.a);
  const cRow = lineOf(block.anchors?.c);
  const setOut = (row: number): void => {
    block.out?.dispose();
    block.out = markerAt(terminal, Math.min(row, grid.rowCount - 1));
  };
  if (aRow === null) {
    block.command = block.shellText?.trim() ? block.shellText : "";
    block.source = block.command === "" ? "none" : "shell";
    block.coverable = false;
    block.regionLogical = null;
    return;
  }
  // Without a placement the region is the rows between the prompt's start
  // and the command's start. It is never replaced, only recognised.
  let end =
    cRow !== null && cRow > aRow
      ? cRow - 1
      : Math.min(aRow + block.regionRows, grid.rowCount) - 1;
  let out = cRow ?? end + 1;
  if (block.verified) {
    const b = block.anchors?.b;
    const bRow = lineOf(b?.marker);
    const placed = placeCommand(grid, {
      aRow,
      aCol: block.aCol,
      b: b && bRow !== null ? { row: bRow, col: b.col } : null,
      cRow,
      lastRow: grid.rowCount - 1,
      prompt: block.anchors?.prompt,
      right: block.anchors?.right,
      text: block.shellText,
      cut: block.anchors?.cut,
    });
    // What marked the end of a prompt that was only found proves nothing. The
    // rows are the command's where its text stands right behind that.
    const trusted = !block.found || placed.rule === "shell";
    block.command = placed.label;
    block.source = placed.source;
    block.rule = placed.rule;
    block.disagrees = placed.disagrees;
    block.coverable = placed.end !== null && trusted;
    if (placed.end !== null && trusted) {
      end = placed.end;
      // The row after the typed line, not the row the command started on:
      // output printed before a late report is then part of the output. The
      // rows between are more of the typed line where the report is partial.
      if (!block.incomplete || block.late || cRow === null) out = end + 1;
    }
  }
  block.regionRows = end - aRow + 1;
  block.regionLogical = regionText(grid, aRow, end);
  block.headLines = headLinesOf(grid, block, aRow, end);
  setOut(out);
}

/**
 * How many lines of a prompt region on rows `first` to `end` are above the one
 * the command was typed on: the one the prompt ends on, as long as the prompt
 * stands there as it was drawn. One that was drawn again in a short form when
 * the line was entered has the line on its first row, or below an empty one
 * (see `placeCommand`).
 */
function headLinesOf(grid: GridReader, block: Block, first: number, end: number): number {
  const region = block.regionLogical ?? [];
  const ends = lineOf(block.anchors?.b?.marker);
  const prompt = block.anchors?.prompt;
  const inside = ends !== null && first <= ends && ends <= end;
  const stands = inside && (!prompt || verifyRegion(grid, first, prompt, true) === ends);
  if (stands) return regionText(grid, first, ends).length - 1;
  return Math.max(0, region.findIndex((line) => line !== ""));
}

/**
 * Takes the rest of a typed line that was not on screen yet when an
 * unverified command started: tmux can pass the mark on ahead of the line.
 * What the rows read now is taken when it is what they read then with more
 * behind it. Anything else was drawn over them by the program.
 */
function readAhead(terminal: Terminal, block: Block): void {
  const aRow = lineOf(block.a);
  const was = block.regionLogical;
  if (aRow === null || was === null) return;
  const grid = gridOf(terminal);
  let end = Math.min(aRow + block.regionRows, grid.rowCount) - 1;
  while (end + 1 < grid.rowCount && grid.isWrapped(end + 1)) end += 1;
  const now = regionText(grid, aRow, end);
  if (now.length !== was.length || !was.every((line, i) => now[i].startsWith(line))) return;
  block.regionRows = end - aRow + 1;
  block.regionLogical = now;
  block.out?.dispose();
  block.out = markerAt(terminal, Math.min(end + 1, grid.rowCount - 1));
}

/** The typed line may not have reached the screen when the command started. */
function needsAnotherLook(block: Block): boolean {
  if (!block.verified) {
    return block.ahead || (block.regionLogical?.every((line) => line === "") ?? false);
  }
  if (block.aCol !== 0 || !block.shellText?.trim()) return false;
  return block.rule === "screen" || block.rule === "empty" || block.rule === "none";
}

function disposeBlock(block: Block | undefined): void {
  if (!block) return;
  block.a.dispose();
  block.above?.dispose();
  block.out?.dispose();
  disposePlace(block.d);
  block.anchors?.b?.marker.dispose();
  block.anchors?.c?.dispose();
}

/** Adds a block that is over. Those before it whose rows are gone are dropped:
 * nothing draws the same screen again now that something new is on it. Only
 * tmux does, with rows it has kept above its screen. */
function pushBlock(tracker: BlockTracker, block: Block): void {
  for (let i = tracker.blocks.length - 1; i >= tracker.cold; i--) {
    if (!hasRows(tracker.blocks[i]) && !tracker.blocks[i].away) drop(tracker, i);
  }
  // It was counted already, and some before it may have gone since.
  block.ordinal = tracker.choosable;
  tracker.blocks.push(block);
  if (block.kind === "command") tracker.newest = block;
}

/** Ends a running command at the cursor. `discard`: it is not a user's
 * command and leaves no block. */
function closeBlock(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  block: Block,
  exitCode: number | null,
  at: number,
  pos: { row: number; col: number },
  discard: boolean,
): void {
  block.settle = null;
  if (block.disagrees) tracker.disagreements += 1;
  if (block === tracker.live?.block) {
    alignRunning(sessionId, terminal, tracker);
    if (tracker.adrift) {
      // Its marker may be on a row of the same command that ran before.
      block.a.dispose();
      block.out?.dispose();
    }
    tracker.adrift = false;
  }
  block.running = false;
  block.exitCode = exitCode;
  block.endedAt = at;
  block.d = placeAt(terminal, pos);
  if (lineOf(block.a) !== null || lineOf(block.out) !== null) {
    block.above?.dispose();
    block.above = null;
  } else if (!block.above && block.verified) {
    // The terminal was empty above it: what is there now came later.
    block.above = markerAt(terminal, pos.row);
    block.above.dispose();
  }
  block.anchors?.b?.marker.dispose();
  block.anchors?.c?.dispose();
  block.anchors = null;
  if (tracker.live?.block === block) tracker.live.block = null;
  if (discard) {
    tracker.choosable -= 1;
    disposeBlock(block);
    return;
  }
  pushBlock(tracker, block);
  notePrinted(terminal, tracker, block);
}

/** Command end. An exit status of null means the shell did not say. */
function commandEnded(
  sessionId: string,
  terminal: Terminal,
  tracker: BlockTracker,
  item: PendingPhase,
  pos: { row: number; col: number },
): void {
  resetTuiState(sessionId);
  // Project launch: the first command end after the launch script's wipe is
  // the `if … fi` compound finishing — i.e. tmux + the agent have exited.
  // Not a user block, and the session goes back to the shell: prompt panel
  // + block chrome return. Ends before the wipe are the script's earlier
  // lines; ED3 drops those blocks.
  const tui = getTuiState(sessionId);
  const launchScript = Boolean(tui?.agentLaunched && tui.launchWiped);
  if (launchScript) markAgentLaunched(sessionId, false);

  const live = tracker.live;
  if (tracker.state === "running" && live?.block) {
    closeBlock(sessionId, terminal, tracker, live.block, item.exitCode, item.at, pos, launchScript);
  } else if (live && (tracker.state === "prompt" || tracker.state === "input")) {
    // A command end with no start: the prompt ran nothing we know of.
    endPromptWithoutCommand(terminal, tracker, live, pos.row, item.at);
  }
  dropLive(tracker);
  tracker.posD?.marker.dispose();
  tracker.posD = { marker: markerAt(terminal, pos.row), col: pos.col };
  tracker.state = "idle";
}

/**
 * The session is over, and with it the command that ran last. How it ended is
 * not known: the shell had no chance to say it.
 */
export function endWithSession(sessionId: string, terminal: Terminal): void {
  const tracker = trackers.get(sessionId);
  const block = tracker?.live?.block;
  if (!tracker || !block) return;
  closeBlock(sessionId, terminal, tracker, block, null, Date.now(), cursorOf(terminal), false);
  dropLive(tracker);
  tracker.state = "idle";
  syncChrome(sessionId);
}

/**
 * ED3 (`CSI 3 J`) destroyed the scrollback on purpose — the project launch
 * wipe, or a user `clear`. Every finished block's rows are gone with it, so
 * drop them instead of keeping headerless ghosts. The live cycle is kept —
 * its prompt is re-marked by the next mark. `behind`: a program has the screen
 * and gives it back as it was. `above`: only the rows above this one go.
 */
export function forgetFinishedBlocks(
  sessionId: string,
  { behind = false, above = Infinity }: { behind?: boolean; above?: number } = {},
): void {
  const tracker = trackers.get(sessionId);
  // Nothing of what a program has drawn over is there any more.
  if (!behind) forgetScreen(sessionId);
  if (!tracker || (tracker.blocks.length === 0 && !tracker.newest)) return;
  const terminal = getTerminalInstance(sessionId);
  let gone = tracker.blocks.length;
  if (terminal && above !== Infinity) {
    const stays = tracker.blocks.findIndex((block) => firstRowOf(terminal, block) >= above);
    if (stays >= 0) gone = stays;
  }
  const isAll = gone === tracker.blocks.length;
  for (const block of tracker.blocks.splice(0, gone)) disposeBlock(block);
  tracker.cold = Math.max(0, tracker.cold - gone);
  if (isAll) {
    tracker.rows?.clear();
    tracker.newest = null;
  }
  syncChrome(sessionId);
}

export function disposeBlockTracker(sessionId: string): void {
  const tracker = trackers.get(sessionId);
  if (!tracker) return;
  forgetScreen(sessionId);
  for (const block of tracker.blocks) disposeBlock(block);
  disposeBlock(tracker.live?.block ?? undefined);
  dropLive(tracker);
  tracker.posD?.marker.dispose();
  tracker.rows?.clear();
  tracker.markers?.clear();
  for (const listener of tracker.watch) listener.dispose();
  trackers.delete(sessionId);
  blockListeners.delete(sessionId);
  disposeBlockOverlay(sessionId);
}

/** Agent CLIs whose bells legitimately mean "the agent needs you". */
const AGENT_COMMAND_RE = /^(claude|codex|gemini|agy|opencode|aider)(\s|$)/;

/**
 * Programs that take the whole screen but emit none of the TUI signals we
 * can see through tmux (no DEC 2026, no mouse, alt screen swallowed by the
 * mux). Optional `sudo` prefix and an absolute path are tolerated.
 */
const SCREEN_COMMAND_RE =
  /^(?:sudo\s+(?:-\S+\s+)*)?(?:\S*\/)?(vim?|nvim|vimdiff|nano|pico|emacs|micro|helix|hx|less|more|most|man|htop|btop|top|atop|glances|nmon|iotop|iftop|nethogs|ranger|mc|lazygit|lazydocker|tig|k9s|tmux|screen|zellij|watch|journalctl|ncdu|cmus|mutt|neomutt|weechat|irssi|nvtop)(\s|$)/;

/** Programs that run a shell on another machine. */
const REMOTE_SHELL_RE = /^(?:sudo\s+(?:-\S+\s+)*)?(?:\S*\/)?(ssh|mosh)(\s|$)/;

/**
 * The command that is running, as far as it is known: the shell's own text
 * where the shell reports it, else the line the prompt box submitted or a
 * guess from the prompt's row. Used to classify the program, never shown.
 */
function currentCommandText(sessionId: string): string {
  const tracker = trackers.get(sessionId);
  if (!tracker) return "";
  const seed = tracker.seed;
  if (seed) return seed.state === "prompt" ? "" : (seed.command ?? "").trim();
  const block = tracker.live?.block;
  if (tracker.state !== "running" || !block) return "";
  if (block.verified) return (block.shellText ?? block.command).trim();
  if (block.hint) return block.hint;
  // The scan at the command's start can miss (bytes in flight); the row the
  // prompt started on is read again.
  const terminal = getTerminalInstance(sessionId);
  const row = lineOf(block.a);
  return terminal && row !== null ? guessCommandOnRow(terminal, row) : "";
}

/** Running command is an agent CLI or a classic full-screen program. */
export function sessionRunsScreenCommand(sessionId: string): boolean {
  return runsNamedProgram(sessionId) || AGENT_COMMAND_RE.test(currentCommandText(sessionId));
}

function runsNamedProgram(sessionId: string): boolean {
  return SCREEN_COMMAND_RE.test(currentCommandText(sessionId));
}

function sessionRunsRemoteShell(sessionId: string): boolean {
  return REMOTE_SHELL_RE.test(currentCommandText(sessionId));
}

/**
 * True when the session's currently-running command is a known agent CLI.
 * Used to gate BEL-based attention: a shell's tab-completion bell must never
 * raise the "Waiting for you" banner — only a real agent's bell may.
 */
export function sessionRunsAgentCommand(sessionId: string): boolean {
  return AGENT_COMMAND_RE.test(currentCommandText(sessionId));
}

/**
 * True while a command is executing in the session (command start seen, no
 * end yet), or while the app said so before any mark arrived. Replaces
 * alt-screen sniffing for input routing: with tmux drawing inline (smcup
 * disabled) the outer terminal never enters the alternate screen, so this is
 * the reliable "keys belong to the running app" signal.
 */
export function sessionHasRunningCommand(sessionId: string): boolean {
  const tracker = trackers.get(sessionId);
  if (!tracker) return false;
  if (tracker.seed) return tracker.seed.state !== "prompt";
  return tracker.state === "running";
}

/** A line that does nothing but end its shell. */
const LEAVES_SHELL_RE = /^\s*(?:exit|logout)(?:\s+\d+)?\s*$/;

/** Whether anything was typed in a session. A shell without hooks does not say
 * that it was left, and one that fails to start ends before that. */
export function wasTypedIn(sessionId: string): boolean {
  return (trackers.get(sessionId)?.inputSeq ?? 0) > 0;
}

/**
 * Whether the user left the shell of a session that has just ended: its last
 * command was `exit` or `logout`, or it was at its prompt, where Ctrl-D ends
 * it. The exit status does not tell. Without a number a shell hands on the one
 * of the command before, so leaving after a failure looks like a failure.
 */
export function shellWasLeft(sessionId: string): boolean {
  const tracker = trackers.get(sessionId);
  if (!tracker || tracker.seed) return false;
  // A mark is applied once the terminal has drawn what came before it. The end
  // of a session does not wait for that, so what still waits says it first.
  const last = tracker.pending.at(-1);
  if (last) {
    return last.phase === "outputStart"
      ? LEAVES_SHELL_RE.test(last.command?.text ?? "")
      : last.phase === "commandStart";
  }
  if (tracker.state === "running") return LEAVES_SHELL_RE.test(currentCommandText(sessionId));
  return tracker.state === "input";
}

/**
 * The last command, for "run the last block again": only when it may be
 * inserted at the prompt right now (see `rerunBlock`). An older command is
 * never offered in its place.
 */
export function lastBlockCommand(sessionId: string): string | undefined {
  const tracker = trackers.get(sessionId);
  if (!tracker) return undefined;
  const block = tracker.newest;
  const allowed = block && rerunBlockedBy(tracker, block) === null && !holdsControls(block.command);
  return allowed ? block.command : undefined;
}

export function blockCount(sessionId: string): number {
  const tracker = trackers.get(sessionId);
  if (!tracker) return 0;
  const finished = tracker.blocks.filter((b) => b.kind === "command").length;
  return finished + (tracker.live ? 1 : 0);
}
