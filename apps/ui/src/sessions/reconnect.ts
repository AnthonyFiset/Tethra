/**
 * A pane that gets its tmux session back keeps the terminal it has, with its
 * scrollback and its blocks.
 *
 * What the host sends first is tmux's drawing of the whole screen. It is held
 * until it is complete, drawn in a terminal nobody sees, and compared with
 * what the pane still shows (see `planResync`). Then the old screen makes
 * room, and what was held goes on to the pane's terminal in the order it came.
 * So what arrives while the two are compared is not lost and not overtaken.
 *
 * Nothing is ever typed into the pane: the host is asked beside the PTY.
 */
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";

import type { TerminalEvent } from "../lib/generated/TerminalEvent";
import { muxPaneState, type PaneStateDto, terminalAck, terminalAckAll } from "../lib/ipc";
import { deliverBlockEvent, type BlockEvent } from "../terminal/blockEvents";
import {
  paneBusy,
  seedPromptState,
  sessionFullScreen,
  sessionHasRunningCommand,
  sessionRunsAgentCommand,
  sessionRunsScreenCommand,
} from "../terminal/blocks";
import { noteCut } from "../terminal/missingRows";
import { getTerminalInstance, resetTuiState, writeTerminal } from "../terminal/registry";
import { keepsScreen } from "../terminal/takenScreen";
import { REATTACH_LIMIT_MS, REATTACH_QUIET_MS, seedFromPaneState } from "./reattach";
import {
  type PaneActivity,
  type ResyncPlan,
  type Screen,
  dividerText,
  planResync,
} from "./resync";

/** The host is not waited for any longer than this, once the screen is there. */
export const ANSWER_LIMIT_MS = 1500;
/** Session and clock count in whole seconds, and a shell takes a while to start. */
const AGE_SLACK_MS = 3000;

/** The two screens that output is missing between. */
export interface MissedOutput {
  before: Screen;
  now: Screen;
}

/**
 * The drawing that tmux sends on top of that, once the terminal has answered
 * what tmux asked it. It comes when the pane is in use again, so only what
 * looks like one is taken for it: the whole screen scrolls, the cursor is
 * hidden, and the first row comes next.
 */
function drawnOnceMore(event: TerminalEvent): TerminalEvent {
  if (event.kind !== "data") return event;
  const bytes = atob(event.data);
  const changed = bytes.replace(
    // eslint-disable-next-line no-control-regex
    /(\u001b\[1;\d+r(?:\u001b\[\d+;\d+H)?\u001b\[\?25l\u001b\[(?:1;1)?)H/g,
    "$1f",
  );
  return changed === bytes ? event : { ...event, data: btoa(changed) };
}

/** How long after the pane is back tmux may still draw its screen once more. */
const DRAWS_AGAIN_MS = 10_000;

export interface ReconnectOptions {
  /** When the pane first had this shell. */
  shellSince: number;
  /** The size the host was told. */
  size: { cols: number; rows: number };
  /** Takes the events that were held, in their order. */
  deliver: (event: TerminalEvent) => void;
  isLive: () => boolean;
  /** The old screen is in the scrollback, and there may be a gap behind it. */
  onMissed?: (missed: MissedOutput) => void;
  /** The screen is not the one that was left, or nobody could compare the two. */
  onChanged?: () => void;
  /** The pane showed the newest rows when it was left, and nobody can have scrolled since. */
  atBottom?: boolean;
  /** Another shell answers. `inView`: the line that says so stays on the screen. */
  onNewShell?: (inView: boolean) => void;
  onSettled?: () => void;
  query?: (sessionId: string) => Promise<PaneStateDto>;
  now?: () => number;
}

export interface Reconnecting {
  /** Takes the next event. From then on it is this one's to deliver. */
  take(event: TerminalEvent): void;
  /** The host was told of another size: tmux draws the whole screen again for it. */
  resized(size: { cols: number; rows: number }): void;
  /** The pane is gone, or its vault is locked. What was held is let go. */
  cancel(): void;
}

const ESC = "\u001b";
const encoder = new TextEncoder();

/** What the old connection left on, half sent or half drawn, in this order:
 * an open sequence, a frame that is not complete, the mouse, the rest. */
const START_OVER =
  `\u0018${ESC}[?2026l` +
  `${ESC}[?1000l${ESC}[?1002l${ESC}[?1003l${ESC}[?1005l${ESC}[?1006l${ESC}[?1004l` +
  `${ESC}[!p${ESC}[?25h`;

/** Goes to a place as `CSI H` does. A command that uses that one for the first
 * row draws the screen itself, as far as the blocks can tell, and loses its
 * header there. This is not the command. */
const at = (row: number, col = 0): string => `${ESC}[${row + 1};${col + 1}f`;

/**
 * tmux goes to the first row to draw the screen: the same in the other form of
 * it, for the same reason. The pieces that the output comes in keep their
 * lengths, and a sequence may begin in one and end in the next.
 */
function drawnByTmux(events: readonly TerminalEvent[]): TerminalEvent[] {
  const pieces = events.map((event) => (event.kind === "data" ? atob(event.data) : ""));
  // eslint-disable-next-line no-control-regex
  const all = pieces.join("").replace(/\u001b\[1?(?:;\d*)?H/g, (found) => `${found.slice(0, -1)}f`);
  let from = 0;
  return events.map((event, index) => {
    const piece = all.slice(from, (from += pieces[index].length));
    return event.kind === "data" && piece !== pieces[index] ? { ...event, data: btoa(piece) } : event;
  });
}

function decode(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

/** Whether a screen is drawn in `events`: tmux clears it before it does. */
function clears(events: readonly TerminalEvent[]): boolean {
  const output = events.map((event) => (event.kind === "data" ? atob(event.data) : "")).join("");
  return output.includes(`${ESC}[2J`) || output.includes(`${ESC}[J`);
}

/** The rows from `top` on, and the cursor as it stands in them. */
function screenOf(terminal: Terminal, top: number): Screen {
  const { normal } = terminal.buffer;
  const rows: string[] = [];
  for (let row = top; row < top + terminal.rows; row++) {
    rows.push((normal.getLine(row)?.translateToString(true) ?? "").trimEnd());
  }
  const row = Math.min(normal.baseY + normal.cursorY - top, terminal.rows - 1);
  return { rows, cursor: { row, col: normal.cursorX } };
}

/** What the pane shows, also where a program has the whole screen. */
function rowsInView(terminal: Terminal): string {
  const { active } = terminal.buffer;
  const rows = Array.from({ length: terminal.rows }, (_, row) =>
    (active.getLine(active.baseY + row)?.translateToString(true) ?? "").trimEnd(),
  );
  return rows.join("\n");
}

/**
 * The screen that tmux draws in `events`. Where output follows at once and
 * scrolls it, the first screen still counts: the rest moves the pane's own
 * terminal as it does this one.
 */
async function drawnScreen(
  events: readonly TerminalEvent[],
  size: { cols: number; rows: number },
): Promise<Screen> {
  const terminal = new Terminal({ ...size, scrollback: 1000, allowProposedApi: true });
  try {
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = "11";
    let cursor: Screen["cursor"] | undefined;
    for (const event of events) {
      if (event.kind !== "data") continue;
      const bytes = decode(event.data);
      await new Promise<void>((done) => terminal.write(bytes, done));
      if (terminal.buffer.normal.baseY > 0) break;
      cursor = screenOf(terminal, 0).cursor;
    }
    const screen = screenOf(terminal, 0);
    return { rows: screen.rows, cursor: cursor ?? screen.cursor };
  } finally {
    terminal.dispose();
  }
}

/** Whether a new shell empties the screen itself, as `clear` in its start-up files does. */
function wipes(events: readonly TerminalEvent[]): boolean {
  const output = events.map((event) => (event.kind === "data" ? atob(event.data) : "")).join("");
  return output.includes(`${ESC}[2J`) || output.includes(`${ESC}[H${ESC}[J`) || output.includes(`${ESC}c`);
}

function shellMark(phase: BlockEvent["phase"]): BlockEvent {
  return { kind: "block", phase, exit_code: null, command: null, integration: null };
}

/**
 * What the pane knows of its shell, from its marks or from what it was told.
 * `is` is what the host says it does now.
 */
function activityOf(sessionId: string, is: PaneActivity): PaneActivity {
  const { state } = paneBusy(sessionId);
  if (state !== "tui" && !sessionFullScreen(sessionId)) return state === "idle" ? "prompt" : state;
  // Where it has ended meanwhile, the picture of a pager goes with it. An agent
  // writes below the prompt like any other command, and a frame or the mouse
  // left on tells nothing about the rows: those are output, and output stays.
  const picture =
    is !== "prompt" ||
    keepsScreen(sessionId) ||
    getTerminalInstance(sessionId)?.buffer.active.type === "alternate" ||
    (sessionRunsScreenCommand(sessionId) && !sessionRunsAgentCommand(sessionId));
  if (picture) return "tui";
  if (sessionHasRunningCommand(sessionId)) return "running";
  return state === "idle" ? "prompt" : "unknown";
}

/**
 * tmux clears the screen before it draws it, and with the rows go the markers
 * of the blocks on them. It writes every row anew all the same, so the first
 * clear is left out. Returns the end of that.
 */
function keepRowsOnClear(terminal: Terminal): () => void {
  const handler = terminal.parser.registerCsiHandler({ final: "J" }, ([what = 0]) => {
    const { cursorX, cursorY } = terminal.buffer.active;
    if (what !== 2 && !(what === 0 && cursorX === 0 && cursorY === 0)) return false;
    handler.dispose();
    return true;
  });
  return () => handler.dispose();
}

/** Starts to hold what a session sends that the pane `sessionId` has got back. */
export function reconnectInPlace(sessionId: string, options: ReconnectOptions): Reconnecting {
  const { deliver, isLive } = options;
  const query = options.query ?? muxPaneState;
  const clock = options.now ?? Date.now;
  const held: TerminalEvent[] = [];
  let { size } = options;
  /** Counts the drawings that were waited for: only the last one is used. */
  let drawing = 0;
  let asked = false;
  /** The new connection is over as well, and not by accident. */
  let ended = false;
  let over = false;
  /** Nobody wants this connection any more, and it may go on for a moment. */
  let cancelled = false;
  let settledAt = 0;
  /** tmux may still draw the screen once more. */
  let drawsAgain = true;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;

  // The host's output waits for this window from now on, also while it is held.
  void terminalAck(sessionId, 0).catch(() => undefined);

  /** What is let go is not waited for. */
  const letGo = (stays: (event: TerminalEvent) => boolean): void => {
    const kept = held.filter(stays);
    held.splice(0, held.length, ...kept);
    void terminalAckAll(sessionId).catch(() => undefined);
  };
  const stopWaiting = (): void => {
    clearTimeout(quiet);
    clearTimeout(limit);
  };
  const settle = (): void => {
    over = true;
    settledAt = clock();
    stopWaiting();
    options.onSettled?.();
  };
  /** From here on nothing is held any more. */
  const handOn = (same = false): void => {
    settle();
    if (!same) options.onChanged?.();
    for (const event of held.splice(0)) deliver(event);
  };
  const write = (text: string): void => writeTerminal(sessionId, encoder.encode(text), true);

  async function answer(): Promise<PaneStateDto | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ANSWER_LIMIT_MS);
    });
    const said = new Promise<PaneStateDto>((resolve) => resolve(query(sessionId)));
    try {
      return await Promise.race([said.catch(() => null), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A session is younger than the pane's shell, or none is kept at all. */
  function isNewShell(pane: PaneStateDto | null): boolean {
    if (!pane) return false;
    if (pane.state === "noTmux") return true;
    const { sessionAge } = pane;
    return sessionAge !== null && sessionAge * 1000 + AGE_SLACK_MS < clock() - options.shellSince;
  }

  function makeRoom(terminal: Terminal, plan: ResyncPlan): void {
    const bottom = terminal.rows - 1;
    const { scroll, divider, end, row } = plan;
    let room = START_OVER;
    // Line feeds, and no scroll sequence: only they fill the scrollback.
    if (scroll > 0) room += at(bottom) + "\n".repeat(scroll);
    write(room + at(end?.at === "row" ? end.row : 0));
    // A frame that was cut off is over, or it would count as a full screen.
    terminal.write("", () => resetTuiState(sessionId));
    if (end && end.at !== "cursor") deliverBlockEvent(sessionId, shellMark("commandEnd"));
    if (divider !== null) {
      // The line of the app is between two screens that tmux has never had one
      // below the other.
      noteCut(sessionId);
      const { cols } = terminal;
      const text = dividerText(divider, { cols, at: new Date(clock()) });
      const line = `${at(row ?? 0)}${ESC}[2m${text}${ESC}[22m${ESC}[K`;
      write(row === undefined ? `${line}${at(bottom)}\n${at(0)}` : `${line}\r\n`);
      noteCut(sessionId);
    }
  }

  /**
   * Says what the marks would have said that were lost with the connection.
   * They name no shell, so no block that begins with them gets a header: the
   * rows between the blocks are measured by them, and that is all.
   */
  function catchUp({ end, next }: ResyncPlan): void {
    if (end?.at !== "cursor" && next === null) return;
    // A prompt, like output, begins at the start of the line.
    write(`${ESC}7\r`);
    if (end?.at === "cursor") deliverBlockEvent(sessionId, shellMark("commandEnd"));
    if (next !== null) deliverBlockEvent(sessionId, shellMark("promptStart"));
    if (next === "running") deliverBlockEvent(sessionId, shellMark("outputStart"));
    write(`${ESC}8`);
    // And it ends where the cursor is. By its text it is found again when tmux
    // draws the screen once more, and the blocks above it by their distance.
    if (next === "prompt") deliverBlockEvent(sessionId, shellMark("commandStart"));
  }

  async function finish(pane: PaneStateDto | null, mine: number): Promise<void> {
    const terminal = getTerminalInstance(sessionId);
    if (!terminal) return handOn();
    // A host without tmux draws no screen, it starts one.
    const newShell = isNewShell(pane);
    const host = pane?.state ?? "unknown";
    const is = host === "prompt" || host === "running" || host === "tui" ? host : "unknown";
    const was = activityOf(sessionId, is);
    const left = rowsInView(terminal);
    if (terminal.buffer.active.type === "alternate") write(`${ESC}[?1049l`);
    const now = await drawnScreen(held, size);
    // Behind everything that the old connection brought.
    await new Promise<void>((done) => terminal.write("", done));
    if (over || mine !== drawing) return;
    if (!isLive() || getTerminalInstance(sessionId) !== terminal) return handOn();

    const before = screenOf(terminal, terminal.buffer.normal.baseY);
    const mark = held.find((event): event is BlockEvent => event.kind === "block")?.phase ?? null;
    const resized = terminal.cols !== size.cols || terminal.rows !== size.rows;
    const undrawn = host === "noTmux" && !wipes(held);
    const plan = planResync({ before, now, was, is, newShell, undrawn, resized, mark });

    // Its size has changed behind the lock screen and back. The view can stand
    // some rows higher after that, and would stay there.
    if (options.atBottom) terminal.scrollToBottom();
    makeRoom(terminal, plan);
    const drawn = plan.divider === null ? keepRowsOnClear(terminal) : () => undefined;
    if (newShell) options.onNewShell?.(plan.row !== undefined);
    // What the shell does now, as far as the host says it, belongs behind the
    // drawing, and before what the shell says about it.
    const first = held.findIndex((event) => event.kind === "block");
    const rest = first < 0 ? [] : held.splice(first);
    held.splice(0, held.length, ...drawnByTmux(held));
    handOn(!newShell && !ended && left === now.rows.join("\n"));
    catchUp(plan);
    for (const event of rest) deliver(event);
    terminal.write("", drawn);
    // For a pane whose shell had not said anything yet.
    const seed = pane && seedFromPaneState(pane);
    if (seed) seedPromptState(sessionId, seed);
    if (plan.divider === "missed" && !ended) options.onMissed?.({ before, now });
  }

  async function ask(): Promise<void> {
    if (asked || over) return;
    asked = true;
    stopWaiting();
    const mine = drawing;
    const pane = isLive() ? await answer() : null;
    if (over || mine !== drawing) return;
    await compare(pane, mine);
  }

  async function compare(pane: PaneStateDto | null, mine: number): Promise<void> {
    try {
      await finish(pane, mine);
    } catch (reason) {
      // Whatever went wrong with the old screen, the new one has to come.
      console.error("[tethra] the old screen could not be kept apart", reason);
      if (!over && mine === drawing) handOn();
    }
  }

  return {
    take(event) {
      if (cancelled && (event.kind === "data" || event.kind === "block")) return;
      if (over) {
        // Another command draws its own screen, and tmux hands that on in the same way.
        if (event.kind === "block" && event.phase === "outputStart") drawsAgain = false;
        drawsAgain &&= clock() - settledAt < DRAWS_AGAIN_MS;
        return deliver(drawsAgain ? drawnOnceMore(event) : event);
      }
      held.push(event);
      if (event.kind === "closed") {
        // It was gone again before the screen was whole, or a lock has closed
        // it. The old one stays as it is, and the next connection draws it anew.
        if (event.end?.kind === "lost" || event.end?.kind === "closed") {
          letGo(({ kind }) => kind !== "data" && kind !== "block");
          handOn(true);
          return;
        }
        // An end that is the shell's own may have said why. Where the screen
        // was drawn before that, it needs its room all the same. Nobody is
        // left to be asked.
        if (!clears(held)) return handOn();
        ended = true;
        asked = true;
        drawing += 1;
        stopWaiting();
        void compare(null, drawing);
        return;
      }
      if (asked || event.kind !== "data") return;
      limit ??= setTimeout(() => void ask(), REATTACH_LIMIT_MS);
      clearTimeout(quiet);
      quiet = setTimeout(() => void ask(), REATTACH_QUIET_MS);
    },
    resized(next) {
      if (over || (next.cols === size.cols && next.rows === size.rows)) return;
      size = next;
      // What was drawn for the old size would scroll a screen of another. All
      // of it comes again, and the marks in it have lost their rows: only that
      // a command has ended is true without one.
      letGo(
        (event) =>
          event.kind !== "data" && (event.kind !== "block" || event.phase === "commandEnd"),
      );
      drawing += 1;
      asked = false;
      stopWaiting();
      limit = setTimeout(() => void ask(), REATTACH_LIMIT_MS);
    },
    cancel() {
      if (over) return;
      cancelled = true;
      letGo(() => false);
      settle();
    },
  };
}
