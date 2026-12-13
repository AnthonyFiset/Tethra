import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { writeClipboardText } from "../lib/ipc";
import type { TerminalEvent } from "../lib/generated/TerminalEvent";
import {
  getPref,
  getTerminalBlocksUi,
  getTerminalCopyOnSelect,
  getTerminalCursorBlink,
  getTerminalCursorStyle,
  getTerminalFontSize,
  getTerminalLigatures,
  getTerminalLineHeight,
  getTerminalScrollback,
  subscribePref,
} from "../lib/prefs";
import {
  debugBlockState,
  disposeBlockTracker,
  getPhaseLog,
  noteNoOtherScreen,
  noteSubmittedCommand,
  noteUserInput,
  recordOpLog,
  flushBlockPhases,
  endWithSession,
  forgetFinishedBlocks,
  readActiveShellInputLine,
  refreshActiveBlock,
  notifyTuiChange,
  sessionRunsAgentCommand,
  sessionRunsScreenCommand,
  sessionScreenApp,
} from "./blocks";
import { createFind, type FindMatch, type Rows, type TerminalFind } from "./find";
import { scheduleBlockOverlaySync } from "./blockOverlay";
import { cellsByMemory, keepCell, type Measured } from "./cellMemory";
import { limitCounts } from "./countLimits";
import type { TerminalEngineAdapter } from "./engine";
import { installFeatures } from "./features";
import { currentTerminalFont } from "./font";
import { bindUserInputListener, createInputLane } from "./inputLane";
import {
  cancelPasteQuestion,
  isSessionMultiplexed,
  pasteText,
  type PasteSource,
} from "./paste";
import {
  applyNativeMetalPrefs,
  clearNativeMetalSearch,
  clearNativeMetalSession,
  copyNativeMetalSelection,
  disposeAllNativeMetalSessions,
  disposeNativeMetalSession,
  focusNativeMetalSession,
  getNativeMetalCwd,
  getNativeMetalGitBranch,
  isNativeMetalSession,
  nativeCellsIn,
  onNativeSearchResults,
  resetNativeMetalSession,
  searchNativeMetalSession,
  syncNativeMetalFrame,
} from "./nativeMetal";
import { applyPromptEvent, type PromptEvent } from "./promptState";
import { cellsIn, type Cells } from "./pure/cellsIn";
import { cleanCopiedText } from "./pure/copyText";
import { pushRows } from "./scrollbackRows";
import { selectedText } from "./selectedText";
import { coveredRows } from "./shownRows";
import { noteClearAsked, watchErasing } from "./erasing";
import {
  SCROLLBACK_LINE_CAP,
  loadScrollbackSnapshot,
  saveScrollbackSnapshot,
} from "./scrollback";
import {
  forgetPlace,
  notePlace,
  shownBranch,
  shownCwd,
} from "./sessionPlace";
import { endLostCommand } from "./lostMarks";
import { limitMarks } from "./markLimit";
import { clearInMux } from "./muxClear";
import { installMissingRows, rowsMissing, type Filler } from "./missingRows";
import { pushNotice } from "./notices";
import { createOutputFlow, type OutputFlow } from "./outputFlow";
import { sizeText } from "./pure/sizeText";
import { programReply } from "./programReplies";
import { pixels } from "./sizeReports";
import { createSizeHold, type Handover, type SizeHold } from "./sizeHold";
import { SyncClearFilter } from "./syncFilter";
import { hasOtherScreen } from "./takenScreen";
import { widthsOpened } from "./unicode";
import {
  cancelPendingFocus,
  focusWhenShown,
  installSelectionRenderGuard,
  isParked,
} from "./visibility";
import {
  attachTerminalAppearance,
  currentXtermTheme,
  refreshTerminalAppearance,
  searchDecorations,
} from "./theme";
import {
  bindInjectGates,
  deviceReportDropActive,
  looksLikeDeviceReport,
  stripDeviceReports,
  stripEscDeviceReports,
} from "./inject";

interface TerminalRecord {
  terminal: Terminal;
  fit: FitAddon;
  find: TerminalFind;
  /** The rows Find is limited to, asked for when it looks. */
  findRows?: () => Rows | null;
  serialize: SerializeAddon;
  webgl?: WebglAddon;
  /** Runs while the PTY has yet to hear of the terminal's new size. */
  resizeTimer?: number;
  /** The columns and the rows the PTY has heard of. */
  toldCols?: number;
  toldRows?: number;
  /** Keeps the number of rows while a full-screen program starts or ends. */
  sizeHold: SizeHold;
  /** A fit was asked for while the rows had to stay. */
  fitDue?: boolean;
  /** Where the cursor was when a full-screen program started inside tmux. */
  startRow?: number;
  /** Where the session's output and the app's own sequences enter xterm. */
  flow: OutputFlow;
  /** Takes the output to `flow`, and puts back what tmux did not pass on. */
  filler: Filler;
  /** Strips ED3 inside DEC 2026 sync blocks. */
  syncFilter: SyncClearFilter;
  /** Full-screen-app signals parsed from the output stream. */
  tui: TuiState;
  /** True after first fitted resize has been sent to the backend PTY. */
  initialResizeSent?: boolean;
  disposables: { dispose(): void }[];
}

/**
 * Signals that a full-screen program owns the session. None of them are
 * produced by a shell prompt; all are reset when the shell reports a new
 * prompt (OSC 133 A/D) so a finished TUI hands the screen back.
 *
 * - `sync`: DEC 2026 synchronized output (Claude Code flicker-free, Codex,
 *   ratatui apps). tmux passes it through even with the alt screen disabled.
 * - `mouse`: any xterm mouse-tracking mode (1000–1006).
 * - `cursorHidden`: DECTCEM off. Tracked for diagnostics only — build
 *   tools hide the cursor for progress bars, so it is not a TUI signal.
 * - `agentLaunched`: the app itself started an agent CLI as the session's
 *   command (project launch) — there is no shell and never an OSC 133 mark.
 */
export interface TuiState {
  sync: boolean;
  mouse: boolean;
  cursorHidden: boolean;
  agentLaunched: boolean;
  /**
   * The launch script's screen+scrollback wipe (ED3) has run — the mux is
   * starting. Bash runs the typed script line by line (`for…done`,
   * `export PATH`, `if…fi` each get their own OSC 133 C/D), so only a
   * command end AFTER the wipe means the agent itself has exited.
   */
  launchWiped: boolean;
}

function freshTuiState(): TuiState {
  return {
    sync: false,
    mouse: false,
    cursorHidden: false,
    agentLaunched: false,
    launchWiped: false,
  };
}

/** Call-time import (registry ↔ blocks are circular; no init-time use). */
function tuiChangeListener(sessionId: string): void {
  notifyTuiChange(sessionId);
}

export function getTuiState(sessionId: string): TuiState | undefined {
  return terminals.get(sessionId)?.tui;
}

/**
 * Synchronous FIFO boundary guard when a shell prompt / command-end mark
 * arrives (`OSC 133;D` or `133;A`). If the preceding coding agent or TUI
 * exited without closing DEC 2026 synchronized output or leaving the alternate
 * screen buffer, enqueue the exact recovery sequence right BEFORE the shell
 * prompt bytes land in xterm.
 */
export function recoverAtPromptBoundary(sessionId: string): void {
  const record = terminals.get(sessionId);
  if (!record) return;
  const { wasInSync, wasInAlt } = record.syncFilter.consumeStuckModes();
  if (!wasInSync && !wasInAlt) return;
  const seq =
    (wasInAlt ? "\u001b[?1049l" : "") +
    (wasInSync ? "\u001b[?2026l" : "") +
    "\u001b[?25h";
  record.flow.control(seq);
}

/**
 * Shell prompt reported — whatever ran before has given the screen back.
 * `agentLaunched` is NOT cleared here: the host shell's first prompt can
 * land after the launch script was sent (slow SSH shell start), which
 * would drop the flag while the agent is still running. The launch
 * compound's OSC 133;D (block tracker `commandEnd`) is the exit signal.
 *
 * This runs when xterm has parsed the output before the mark. The filter has
 * read on by then, and what it knows may belong to the next program, so its
 * stuck modes are left to `recoverAtPromptBoundary`.
 */
export function resetTuiState(sessionId: string): void {
  const record = terminals.get(sessionId);
  if (!record) return;
  const t = record.tui;
  if (!t.sync && !t.mouse && !t.cursorHidden) return;
  t.sync = false;
  t.mouse = false;
  t.cursorHidden = false;
  tuiChangeListener(sessionId);
}

/**
 * Project launch started an agent CLI directly (no shell in the session). With
 * `oneCommand` the end of the next command is the end of the agent; otherwise
 * that end is looked for behind the screen wipe of the script.
 */
export function markAgentLaunched(sessionId: string, on = true, oneCommand = false): void {
  const record = terminals.get(sessionId);
  if (!record) return;
  if (on && oneCommand) record.tui.launchWiped = true;
  if (record.tui.agentLaunched === on) return;
  record.tui.agentLaunched = on;
  if (!on) record.tui.launchWiped = false;
  tuiChangeListener(sessionId);
}

const MOUSE_MODES = new Set([1000, 1001, 1002, 1003, 1005, 1006, 1015]);

function flattenModes(params: (number | number[])[]): number[] {
  const out: number[] = [];
  for (const p of params) {
    if (Array.isArray(p)) out.push(...p);
    else out.push(p);
  }
  return out;
}

const terminals = new Map<string, TerminalRecord>();

// The block model reads the end of a prompt from where the cursor comes to
// rest, and has to stop as soon as the user types. A native terminal keeps no
// block state, and neither does a session whose terminal has gone.
bindUserInputListener((sessionId, clears) => {
  if (!terminals.has(sessionId)) return;
  noteUserInput(sessionId);
  if (clears) noteClearAsked(sessionId);
});

// QA harness hook: read the live buffer state so Playwright can assert what
// the renderer actually shows (viewport rows, cursor, scroll position).
if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__tethraTermDebug = (
    sessionId: string,
  ) => {
    const rec = terminals.get(sessionId);
    if (!rec) return null;
    const t = rec.terminal;
    const buf = t.buffer.active;
    const lines: string[] = [];
    for (let y = buf.viewportY; y < buf.viewportY + t.rows; y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? "");
    }
    return {
      viewportY: buf.viewportY,
      baseY: buf.baseY,
      cursorY: buf.cursorY,
      cursorX: buf.cursorX,
      rows: t.rows,
      cols: t.cols,
      length: buf.length,
      lines,
      mirror: readActiveShellInputLine(sessionId),
      blockState: debugBlockState(sessionId),
      tui: terminals.get(sessionId)?.tui,
      phaseLog: getPhaseLog(),
    };
  };
  (window as unknown as Record<string, unknown>).__tethraNoteCmd = (
    sessionId: string,
    cmd: string,
  ) => noteSubmittedCommand(sessionId, cmd);
}
/** Short-lived selection cache so macOS menu-bar / context-menu focus loss doesn't drop Copy. */
const lastSelections = new Map<
  string,
  { text: string; at: number; clearedAt?: number }
>();

/** Drop xterm onData until this timestamp (ms) — blocks dialog click-through junk. */
const inputSuppressedUntil = new Map<string, number>();
/** Global gate — covers every session, including stale onData closures. */
let globalInputSuppressedUntil = 0;
/** Latest callbacks per session so HMR / re-wire updates reach existing terminals. */
const inputHandlers = new Map<string, TerminalCallbacks>();

export interface TerminalCallbacks {
  onInput: (data: Uint8Array) => void;
  onResize: (cols: number, rows: number) => void;
  /** The shell reports its working directory. It is for display only. */
  onCwd?: (cwd: string) => void;
  /** The shell reports its git branch: empty outside a repository. */
  onGitBranch?: (branch: string) => void;
}

function inputIsSuppressed(sessionId: string): boolean {
  const now = Date.now();
  if (now < globalInputSuppressedUntil) return true;
  return now < (inputSuppressedUntil.get(sessionId) ?? 0);
}

/**
 * Ignore keyboard/mouse data from xterm for a short window.
 * Used when closing modals so the same click cannot inject CSI/OSC into the PTY.
 */
export function suppressTerminalUserInput(
  sessionId: string,
  durationMs = 400,
): void {
  const until = Date.now() + durationMs;
  const prev = inputSuppressedUntil.get(sessionId) ?? 0;
  inputSuppressedUntil.set(sessionId, Math.max(prev, until));
  globalInputSuppressedUntil = Math.max(globalInputSuppressedUntil, until);
}

/** Suppress every live terminal (and arm the global gate). */
export function suppressAllTerminalUserInput(durationMs = 800): void {
  const until = Date.now() + durationMs;
  globalInputSuppressedUntil = Math.max(globalInputSuppressedUntil, until);
  for (const id of terminals.keys()) {
    const prev = inputSuppressedUntil.get(id) ?? 0;
    inputSuppressedUntil.set(id, Math.max(prev, until));
  }
}

/** Blur all open xterms so focus leave/return reports fire under the insert gate. */
export function blurAllTerminals(): void {
  for (const record of terminals.values()) {
    try {
      record.terminal.blur();
    } catch {
      // ignore
    }
  }
}

/**
 * Full-screen pointer shield so dialog close click-through cannot hit xterm.
 */
export function armClickShield(durationMs = 400): void {
  const existing = document.querySelector("[data-tethra-click-shield]");
  existing?.remove();
  const el = document.createElement("div");
  el.setAttribute("data-tethra-click-shield", "");
  el.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;cursor:default;";
  const stop = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  el.addEventListener("pointerdown", stop, true);
  el.addEventListener("pointerup", stop, true);
  el.addEventListener("click", stop, true);
  el.addEventListener("mousedown", stop, true);
  el.addEventListener("mouseup", stop, true);
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), durationMs);
}

export function createTerminal(
  sessionId: string,
  callbacks: TerminalCallbacks,
): TerminalRecord {
  inputHandlers.set(sessionId, callbacks);
  const existing = terminals.get(sessionId);
  if (existing) return existing;

  // Font metrics must come from Terminal options (not CSS). Lines and blocks
  // join at every line height; prefs DEFAULTS.lineHeight says why it is 1.0.
  // Re-assert after open/fit — xterm 6's TextMetrics path can measure a
  // fallback face before JetBrains loads.
  const fontSize = getTerminalFontSize();
  const fontFamily = terminalFontStack();
  const lineHeight = getTerminalLineHeight();

  const terminal = new Terminal({
    allowProposedApi: true,
    cursorBlink: getTerminalCursorBlink(),
    cursorStyle: getTerminalCursorStyle(),
    convertEol: false,
    // Bracketed paste stays enabled so shells & agents that request it get it.
    ignoreBracketedPasteMode: false,
    // Whether Option is Meta is decided key by key (keys.ts).
    macOptionIsMeta: true,
    // Option+drag selects text, also while an agent or editor has the mouse.
    macOptionClickForcesSelection: true,
    // xterm would turn an Option+click into as many arrow keys as it takes to
    // get there, which at a prompt walk through the history.
    altClickMovesCursor: false,
    fontFamily,
    fontSize,
    lineHeight,
    letterSpacing: 0,
    scrollback: getTerminalScrollback(),
    // Standard xterm/Warp/Ghostty behavior: ED2 clears the viewport in place
    // instead of pushing agent redraw frames into scrollback and yanking view.
    scrollOnEraseInDisplay: false,
    scrollOnUserInput: true,
    screenReaderMode: getPref("screenReaderMode"),
    // What a program may ask and do with CSI t: the size (sizeReports.ts), and
    // putting the title away and back. Not among them is asking for the title:
    // output could put text of its choice on the command line with it.
    windowOptions: {
      getWinSizePixels: true,
      getCellSizePixels: true,
      getWinSizeChars: true,
      pushTitle: true,
      popTitle: true,
    },
    theme: currentXtermTheme(),
  });
  applyTerminalFont(terminal, fontSize, fontFamily, lineHeight);
  // Dev harness: expose for overlay/font debugging in the browser console.
  if (import.meta.env.VITE_TETHRA_MOCK === "1") {
    (window as unknown as { __tethraTerm?: Terminal }).__tethraTerm = terminal;
  }
  const fit = new FitAddon();
  terminal.loadAddon(fit);

  const serialize = new SerializeAddon();
  terminal.loadAddon(serialize);

  const find = createFind({
    terminal,
    covered: (first, last) => coveredRows(sessionId, terminal, first, last),
    colours: searchDecorations,
    get rows() {
      return terminals.get(sessionId)?.findRows;
    },
    found: (at, count) => findListeners.get(sessionId)?.forEach((fn) => fn(at, count)),
    marked: () => scheduleBlockOverlaySync(sessionId),
  });

  // Keys and xterm's replies go to the session's input callback; the lane
  // itself writes paste and insert bodies, which no suppression may stop.
  const lane = createInputLane(sessionId, {
    user: (bytes) => inputHandlers.get(sessionId)?.onInput(bytes),
  });

  const disposables: { dispose(): void }[] = [lane, find];

  // DECSET / DECRST: full-screen-app signals. Handlers return false so
  // xterm still applies the mode itself.
  const onDecMode = (set: boolean) => (params: (number | number[])[]) => {
    const record = terminals.get(sessionId);
    if (!record) return false;
    const t = record.tui;
    let changed = false;
    for (const mode of flattenModes(params)) {
      if (mode === 2026) {
        // Only the begin of a synchronized frame proves a full-screen
        // program: the shell's own mode reset at each prompt sends the end.
        if (set && !t.sync) {
          t.sync = true;
          changed = true;
        }
      } else if (MOUSE_MODES.has(mode)) {
        if (t.mouse !== set) {
          t.mouse = set;
          changed = true;
        }
      } else if (mode === 25) {
        const hidden = !set;
        if (t.cursorHidden !== hidden) {
          t.cursorHidden = hidden;
          changed = true;
        }
      }
    }
    if (changed) tuiChangeListener(sessionId);
    return false;
  };
  disposables.push(
    terminal.parser.registerCsiHandler(
      { prefix: "?", final: "h" },
      onDecMode(true),
    ),
  );
  disposables.push(
    terminal.parser.registerCsiHandler(
      { prefix: "?", final: "l" },
      onDecMode(false),
    ),
  );

  disposables.push(watchErasing(sessionId, terminal), limitCounts(terminal));
  limitMarks(terminal);

  // ED3 outside the alternate screen: scrollback wiped on purpose (project
  // launch wipe, `clear`). Finished blocks have no rows left to anchor to.
  disposables.push(
    terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
      const ps = params.length > 0 ? params[0] : 0;
      if (ps === 3 && terminal.buffer.active.type === "normal") {
        forgetFinishedBlocks(sessionId);
        const record = terminals.get(sessionId);
        if (record?.tui.agentLaunched) record.tui.launchWiped = true;
      }
      return false;
    }),
  );

  terminal.onData((data) => {
    // Full suppress during UI inject (tools Insert, Assist, block Rerun…).
    if (inputIsSuppressed(sessionId)) return;

    // What programs ask about the terminal has answers of its own, which wait
    // for their moment (programReplies.ts).
    const verdict = programReply(sessionId, data);
    if (verdict === "send") lane.reply(data);
    if (verdict) return;

    // Always drop pure DA / OSC color replies — never legitimate typing.
    // Outside modal-inject gates, strip only genuine ESC-prefixed replies so
    // ordinary text like `1;2c` or `>c` is never mangled.
    if (looksLikeDeviceReport(data)) return;

    const payload = deviceReportDropActive()
      ? stripDeviceReports(data)
      : stripEscDeviceReports(data);
    if (!payload) return;
    if (looksLikeDeviceReport(payload)) return;

    lastSelections.delete(sessionId);
    lane.user(payload);
  });
  // Mouse reports in the encoding of mode 1000 without 1006. Beyond column 95
  // they hold bytes that are not text, so xterm delivers them apart from the
  // rest, one character per byte.
  terminal.onBinary((data) => {
    if (inputIsSuppressed(sessionId)) return;
    lane.userBytes(Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff));
  });
  terminal.onSelectionChange(() => {
    const text = selectedText(sessionId, terminal);
    if (text) {
      lastSelections.set(sessionId, { text, at: Date.now() });
      const copied = getTerminalCopyOnSelect() ? cleanCopiedText(text) : "";
      if (copied) void writeClipboardText(copied);
    } else {
      const prev = lastSelections.get(sessionId);
      if (prev && !prev.clearedAt) {
        prev.clearedAt = Date.now();
      }
    }
  });
  terminal.onResize(() => {
    const record = terminals.get(sessionId);
    if (!record) return;
    const alone = record.resizeTimer === undefined;
    window.clearTimeout(record.resizeTimer);
    if (!record.initialResizeSent) {
      record.initialResizeSent = true;
      sendSize(sessionId, record);
      return;
    }
    // tmux draws its whole screen whenever it likes, for the size that it knows.
    // In a terminal that has much less room by now, as after a split, each of
    // these screens pushes rows into the scrollback that are there already.
    if (alone && hasMuchLessRoom(record) && isSessionMultiplexed(sessionId)) sendSize(sessionId, record);
    record.resizeTimer = window.setTimeout(() => sendSize(sessionId, record), 60);
  });

  const sizeHold = createSizeHold(terminal, () => {
    const record = terminals.get(sessionId);
    if (!record?.fitDue) return;
    record.fitDue = false;
    const leave = enterStartRow(record);
    fitTerminal(sessionId);
    leave();
    // The program hears of it at once. Until then it draws for the old size.
    if (record.resizeTimer !== undefined) sendSize(sessionId, record);
  });
  disposables.push(
    sizeHold,
    terminal.buffer.onBufferChange((buffer) => {
      const record = terminals.get(sessionId);
      if (record) holdSize(record, buffer.type === "alternate" ? "taken" : "givenBack");
    }),
  );

  // After anything the user has typed, a selection kept for Copy is no longer
  // the current one.
  const afterInput = (): void => {
    lastSelections.delete(sessionId);
  };
  const { notify } = installFeatures({
    sessionId,
    terminal,
    lane,
    onDispose: (disposable) => disposables.push(disposable),
    afterInput,
    afterPaste: () => {
      afterInput();
      // With the prompt box in use, the keyboard stays where it is.
      if (!getTerminalBlocksUi()) terminal.focus();
    },
  });

  const flow = createOutputFlow({
    sessionId,
    terminal,
    onSkipped: (bytes) => {
      leaveSkippedModes();
      notify({
        key: "outputSkipped",
        tone: "warning",
        text: `${sizeText(bytes)} of output is missing here: it came faster than it could be shown.`,
        ttlMs: 15_000,
      });
    },
  });

  // The output filter has seen what xterm refused. Where a full-screen program
  // gave the screen back in it, the prompt would find nothing left open, and
  // the terminal would stay on that program's screen.
  const leaveSkippedModes = (): void => {
    const { inSync, inAlt } = record.syncFilter.openModes();
    const alt = !inAlt && terminal.buffer.active.type === "alternate";
    const sync = !inSync && terminal.modes.synchronizedOutputMode;
    if (alt || sync) {
      flow.control((alt ? "\u001b[?1049l" : "") + (sync ? "\u001b[?2026l" : "") + "\u001b[?25h");
    }
  };

  const filler = installMissingRows({
    sessionId,
    terminal,
    flow,
    // What tmux has kept is not what such a program draws.
    hasScreen: () => {
      const { tui } = record;
      return tui.sync || tui.mouse || sessionRunsScreenCommand(sessionId);
    },
    onFilled: () => scheduleBlockOverlaySync(sessionId),
    onThrownAway: (isCalm) => void endLostCommand(sessionId, isCalm),
    onNoOtherScreen: (at) => noteNoOtherScreen(sessionId, at),
    onScreenTold: () => notifyTuiChange(sessionId),
    onMissing: () =>
      notify({ key: "rowsMissing", tone: "warning", text: ROWS_MISSING, rateLimitMs: 60_000 }),
  });
  disposables.push(filler);

  const record: TerminalRecord = {
    terminal,
    flow,
    filler,
    fit,
    find,
    serialize,
    syncFilter: new SyncClearFilter(),
    tui: freshTuiState(),
    sizeHold,
    disposables,
  };
  terminals.set(sessionId, record);
  return record;
}

/**
 * The directory and the branch a session's shell reports, from the output
 * pump, which reads them from every session's output and checks who wrote
 * them. They come the way of the output: a new shell says both before its
 * terminal is there, and what is early is kept with the rest. They change once the terminal has parsed the output before the
 * report, like the blocks of the prompt that follows.
 */
export function deliverPlace(sessionId: string, event: TerminalEvent): void {
  if (event.kind !== "cwd" && event.kind !== "branch") return;
  if (isNativeMetalSession(sessionId)) {
    // That engine tells the session's owner itself.
    notePlace(sessionId, event);
    return;
  }
  terminals.get(sessionId)?.flow.after(() => {
    const told = notePlace(sessionId, event);
    const owner = inputHandlers.get(sessionId);
    if (event.kind === "cwd") owner?.onCwd?.(told);
    else owner?.onGitBranch?.(told);
  });
}

/** The edge of a window or a pane that is dragged takes fewer columns or rows in one step. */
const LEAP = 5;

/** Whether the terminal has lost much of the room that the PTY knows of, and at a stroke. */
function hasMuchLessRoom({ terminal, toldCols = 0, toldRows = 0 }: TerminalRecord): boolean {
  return toldCols - terminal.cols >= LEAP || toldRows - terminal.rows >= LEAP;
}

/** Tell the PTY the size the terminal has now. */
function sendSize(sessionId: string, record: TerminalRecord): void {
  window.clearTimeout(record.resizeTimer);
  record.resizeTimer = undefined;
  record.toldCols = record.terminal.cols;
  record.toldRows = record.terminal.rows;
  inputHandlers.get(sessionId)?.onResize(record.terminal.cols, record.terminal.rows);
}

/**
 * A full-screen program takes the screen or gives it back, and the app is
 * about to take the input box away or bring it back.
 */
function holdSize(record: TerminalRecord, handover: Handover): void {
  // The first size of a session is sent as soon as it is known.
  if (record.initialResizeSent) record.sizeHold.begin(handover);
}

/**
 * The shell has started or ended a program that the app knows by its name.
 * Such a one has the screen from its command's start on, before it has sent
 * anything. An agent is the exception: it draws below the prompt and prints
 * all of that again when the size changes, so it has to get its size before
 * it draws.
 */
function noteNamedProgram(sessionId: string, started: boolean): void {
  const record = terminals.get(sessionId);
  if (!record || (started && sessionRunsAgentCommand(sessionId))) return;
  record.startRow =
    started && tmuxDraws(record.terminal) ? record.terminal.buffer.normal.cursorY : undefined;
  holdSize(record, started ? "taken" : "givenBack");
}

/**
 * Whether tmux draws the normal screen, as it does on a host tab: it keeps
 * the application keys on, which a shell alone turns off before it starts a
 * command.
 */
function tmuxDraws(terminal: Terminal): boolean {
  const { applicationCursorKeysMode, applicationKeypadMode } = terminal.modes;
  return (
    applicationCursorKeysMode && applicationKeypadMode && terminal.buffer.active.type === "normal"
  );
}

/**
 * Put the cursor where it was when the program started inside tmux, for the
 * time of a fit; the result puts it back. When the screen gets more rows, tmux
 * fills them at the top with the lines that have scrolled off. xterm does the
 * same, but only while the cursor is in the last row, where the prompt is
 * once lines have scrolled off; a program has moved it since. If xterm kept
 * them in its scrollback, they would be there twice when the program ends.
 */
function enterStartRow({ terminal, startRow }: TerminalRecord): () => void {
  const buffer = (
    terminal as unknown as { _core?: { buffers?: { normal: { y: number } } } }
  )._core?.buffers?.normal;
  if (!buffer || startRow === undefined) return () => undefined;
  const moved = Math.min(startRow, terminal.rows - 1) - buffer.y;
  buffer.y += moved;
  return () => {
    buffer.y = Math.max(0, Math.min(buffer.y - moved, terminal.rows - 1));
  };
}

export function attachTerminal(
  sessionId: string,
  container: HTMLElement,
): void {
  const record = terminals.get(sessionId);
  if (!record) return;

  if (record.terminal.element) {
    // Move the existing xterm host into this pane; drop any leftover siblings
    // from a previous session that shared the container without a remount.
    if (
      record.terminal.element.parentElement !== container ||
      container.childElementCount !== 1
    ) {
      container.replaceChildren(record.terminal.element);
    }
  } else {
    container.replaceChildren();
    record.terminal.open(container);
    installSelectionRenderGuard(record.terminal);
    applyFontFeatures(record.terminal);
    record.disposables.push({
      dispose: attachTerminalAppearance(record.terminal),
    });
    widthsOpened(sessionId);
    // xterm's DOM renderer remembers the last selection it has drawn, and draws
    // it again after a resize although it was cleared in between.
    record.disposables.push(
      record.terminal.onResize(() => {
        if (!record.terminal.hasSelection()) record.terminal.clearSelection();
      }),
    );
    // WKWebView (Tauri on macOS) often returns a WebGL context that never
    // paints — black terminal with chrome still drawing. Prefer DOM there;
    // Chromium keeps WebGL when the probe succeeds.
    if (shouldTryWebgl()) {
      try {
        const addon = new WebglAddon();
        record.terminal.loadAddon(addon);
        addon.onContextLoss(() => {
          try {
            addon.dispose();
          } catch {
            // ignore
          }
          record.webgl = undefined;
          fitTerminal(sessionId);
          try {
            record.terminal.refresh(0, record.terminal.rows - 1);
          } catch {
            // ignore
          }
        });
        record.webgl = addon;
      } catch {
        record.webgl = undefined;
      }
    }
  }
  // Wait for JetBrains Mono — but never block paint forever (WKWebView can
  // leave document.fonts.ready pending if a face never resolves).
  void (async () => {
    const size = getTerminalFontSize();
    const family = terminalFontStack();
    const lineHeight = getTerminalLineHeight();
    await waitForTerminalFonts(size, family);
    if (!terminals.has(sessionId)) return;
    // If WebGL left zero-size cells, drop it and let the DOM renderer paint.
    if (record.webgl && !hasUsableCellMetrics(record.terminal)) {
      try {
        record.webgl.dispose();
      } catch {
        // ignore
      }
      record.webgl = undefined;
    }
    applyTerminalFont(record.terminal, size, family, lineHeight);
    // Nudge CharSizeService: option change is the only public remasure trigger.
    record.terminal.options.fontSize = size + 0.001;
    record.terminal.options.fontSize = size;
    fitTerminal(sessionId);
    try {
      record.terminal.refresh(0, record.terminal.rows - 1);
    } catch {
      // ignore
    }
    logTerminalMetrics(sessionId, record.terminal);
    scheduleBlockOverlaySync(sessionId);
  })();
  applyTerminalFont(
    record.terminal,
    getTerminalFontSize(),
    terminalFontStack(),
    getTerminalLineHeight(),
  );
  fitTerminal(sessionId);
  try {
    record.terminal.refresh(0, record.terminal.rows - 1);
  } catch {
    // ignore
  }
}

/** What the fit addon leaves free for a scrollbar unless it is told otherwise. */
const SCROLLBAR_ROOM = 14;

/** A cell of `terminal` and what is free around them all; nothing before it has been drawn. */
function measure(terminal: Terminal): Measured | undefined {
  const cell = pixels(terminal)?.cell;
  if (!cell || !terminal.element) return undefined;
  const { paddingTop, paddingRight, paddingBottom, paddingLeft } = getComputedStyle(terminal.element);
  const sum = (...sides: string[]) => sides.reduce((all, side) => all + Number.parseInt(side, 10), 0);
  return {
    cell: { width: cell.width, height: cell.height },
    margin: { width: sum(paddingLeft, paddingRight) + SCROLLBAR_ROOM, height: sum(paddingTop, paddingBottom) },
  };
}

/**
 * The size that the terminal of a pane will have, asked before there is one.
 * The pane is on the page already. A shell that starts with another width
 * draws its first prompt for that width, and in a narrower pane zsh leaves a
 * "%" in the first row that nobody has printed.
 *
 * Every terminal has the same font and the same margins, so any other one
 * tells how large a cell is, also one of an earlier window. Null when there has
 * been none with this font, or when the pane is not laid out.
 */
export function sizeForPane(id: string, native: boolean): Cells | null {
  const surface = document.querySelector(`[data-terminal-surface][data-session-id="${CSS.escape(id)}"]`);
  const room = surface?.firstElementChild;
  if (!(room instanceof HTMLElement)) return null;
  if (native) return nativeCellsIn(room);
  const box = room.getBoundingClientRect();
  for (const { terminal } of terminals.values()) {
    const other = measure(terminal);
    if (other) return cellsIn(box, other.margin, other.cell);
  }
  return cellsByMemory("xterm", box);
}

export function fitTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    syncNativeMetalFrame(sessionId);
    return;
  }
  const record = terminals.get(sessionId);
  if (!record?.terminal.element) return;
  const cols = record.fit.proposeDimensions()?.cols;
  const otherWidth = cols !== undefined && cols !== record.terminal.cols;
  if (otherWidth && record.filler.holdsWidth(() => fitTerminal(sessionId))) return;
  fitToContainer(sessionId, record);
  scheduleBlockOverlaySync(sessionId);
}

/**
 * Give the terminal the rows and columns its container has room for. While
 * the rows have to stay, two things still change them: another width, which
 * comes from the window or a split and not from the input box, and the rows
 * the program knows of. The box may go and be back before the PTY has heard
 * of it, and then it should not hear of it at all.
 */
function fitToContainer(sessionId: string, record: TerminalRecord): void {
  const { terminal } = record;
  const { cols, buffer } = terminal;
  const { cursorY } = buffer.active;
  try {
    const room = record.fit.proposeDimensions();
    if (
      record.sizeHold.active() &&
      room?.cols === record.terminal.cols &&
      room.rows !== record.toldRows
    ) {
      record.fitDue = true;
      return;
    }
    record.fit.fit();
    // Lines that need more rows now move what is below them down, as long as
    // the scrollback is empty and there are empty rows below. tmux lets the rows
    // at the top go into its history instead and draws the screen without them,
    // so they would be nowhere. A program that has its other screen keeps them.
    if (terminal.cols < cols && isSessionMultiplexed(sessionId) && !hasOtherScreen(sessionId)) {
      pushRows(terminal, buffer.active.cursorY - Math.min(cursorY, terminal.rows - 1));
    }
    const measured = measure(record.terminal);
    if (measured) keepCell("xterm", measured);
  } catch {
    // The tab may be hidden or between layout passes.
  }
}

/** `ours`: the app draws it itself, and tmux knows nothing of it. */
export function writeTerminal(
  sessionId: string,
  data: number[] | Uint8Array,
  ours = false,
): void {
  if (isNativeMetalSession(sessionId)) return;
  const record = terminals.get(sessionId);
  if (!record) return;
  const raw = data instanceof Uint8Array ? data : Uint8Array.from(data);
  const bytes = record.syncFilter.push(raw);
  const blocks = getTerminalBlocksUi();
  const to = ours ? record.flow : record.filler;
  if (!blocks && !import.meta.env.DEV) {
    to.write(bytes, raw.length);
    return;
  }
  to.write(bytes, raw.length, () => {
    if (import.meta.env.DEV) {
      const tail = new TextDecoder()
        .decode(bytes.slice(-40))
        .replace(/\u001b/g, "~");
      recordOpLog("W", `${bytes.length}b tail=${JSON.stringify(tail)}`);
    }
    if (getTerminalBlocksUi()) {
      refreshActiveBlock(sessionId, record.terminal);
      scheduleBlockOverlaySync(sessionId);
    }
  });
}

/**
 * Apply queued OSC 133 phases at the exact FIFO boundary after all preceding
 * `terminal.write` bytes have been parsed into the xterm buffer. When the
 * caller passes the block event that the flush belongs to, the session's
 * prompt state moves at the same boundary, so it is in step with the output.
 */
export function scheduleFlushBlockPhases(
  sessionId: string,
  event?: PromptEvent,
): void {
  const record = terminals.get(sessionId);
  if (!record) return;
  const { terminal: live, flow } = record;
  flow.after(() => {
    if (event) applyPromptEvent(sessionId, event);
    const hadScreen = sessionScreenApp(sessionId);
    flushBlockPhases(sessionId, live);
    const hasScreen = sessionScreenApp(sessionId);
    if (hasScreen !== hadScreen) noteNamedProgram(sessionId, hasScreen);
    if (getTerminalBlocksUi()) {
      refreshActiveBlock(sessionId, live);
      scheduleBlockOverlaySync(sessionId);
    }
  });
}

/**
 * Paste text into a session, by the one path every paste takes (paste.ts).
 * Resolves to whether the text was written: false when there was nothing to
 * paste, when it was refused, and when the user was asked and said no.
 * `prepare` runs once it is settled that the paste goes ahead, before the
 * first byte.
 */
export async function pasteTerminalText(
  sessionId: string,
  text: string,
  opts: { source?: PasteSource; prepare?: () => Promise<void> } = {},
): Promise<boolean> {
  const result = await pasteText(sessionId, text, {
    source: opts.source ?? "api",
    prepare: opts.prepare,
  });
  return result === "sent";
}

export { zoomTerminal } from "./zoom";

/** A setting has changed and the terminals do not show it yet. */
let prefsDue = false;

/** Re-apply prefs from localStorage to every live terminal. */
export function applyTerminalPrefs(): void {
  prefsDue = false;
  applyNativeMetalPrefs();
  const fontSize = getTerminalFontSize();
  const fontFamily = terminalFontStack();
  const lineHeight = getTerminalLineHeight();
  const cursorBlink = getTerminalCursorBlink();
  const cursorStyle = getTerminalCursorStyle();
  const scrollback = getTerminalScrollback();
  const screenReaderMode = getPref("screenReaderMode");
  for (const [sessionId, record] of terminals) {
    applyTerminalFont(record.terminal, fontSize, fontFamily, lineHeight);
    record.terminal.options.cursorBlink = cursorBlink;
    record.terminal.options.cursorStyle = cursorStyle;
    record.terminal.options.scrollback = scrollback;
    record.terminal.options.screenReaderMode = screenReaderMode;
    if (record.terminal.element) {
      fitToContainer(sessionId, record);
      logTerminalMetrics(sessionId, record.terminal);
    }
    scheduleBlockOverlaySync(sessionId);
  }
}

// Every setting that applyTerminalPrefs reads. A change of one, in this window
// or another, is applied when the code that made it has finished, so settings
// that change together are applied once: Settings resets them one after
// another, and every application fits each terminal again. A caller that calls
// applyTerminalPrefs itself has its change applied there and then, not twice.
subscribePref(
  [
    "fontSize",
    "fontFamily",
    "lineHeight",
    "ligatures",
    "cursorStyle",
    "cursorBlink",
    "scrollback",
    "copyOnSelect",
    "screenReaderMode",
  ],
  () => {
    if (prefsDue) return;
    prefsDue = true;
    queueMicrotask(() => {
      if (prefsDue) applyTerminalPrefs();
    });
  },
);

function applyTerminalFont(
  terminal: Terminal,
  fontSize: number,
  fontFamily: string,
  lineHeight: number,
): void {
  terminal.options.fontSize = fontSize;
  terminal.options.fontFamily = fontFamily;
  terminal.options.lineHeight = lineHeight;
  applyFontFeatures(terminal);
  const el = terminal.element;
  if (el) {
    // Keep the host + helper textarea in lockstep with Terminal options so
    // CharSizeService / WebGL don't inherit a smaller cascade font-size.
    el.style.fontSize = `${fontSize}px`;
    el.style.fontFamily = fontFamily;
    el.style.lineHeight = String(lineHeight);
    const helper = el.querySelector(
      ".xterm-helper-textarea",
    ) as HTMLElement | null;
    if (helper) {
      helper.style.fontSize = `${fontSize}px`;
      helper.style.fontFamily = fontFamily;
      helper.style.lineHeight = `${fontSize * lineHeight}px`;
    }
  }
}

function logTerminalMetrics(sessionId: string, terminal: Terminal): void {
  if (import.meta.env.VITE_TETHRA_MOCK !== "1") return;
  try {
    const core = (
      terminal as unknown as {
        _core?: {
          _renderService?: {
            dimensions?: {
              css?: { cell?: { height?: number; width?: number } };
              device?: { cell?: { height?: number } };
            };
          };
          _charSizeService?: { width?: number; height?: number };
        };
      }
    )._core;
    const dims = core?._renderService?.dimensions;
    const helper = terminal.element?.querySelector(
      ".xterm-helper-textarea",
    ) as HTMLElement | null;
    const helperH = helper?.getBoundingClientRect().height;
    // eslint-disable-next-line no-console
    console.info("[tethra:term-metrics]", {
      sessionId,
      fontSize: terminal.options.fontSize,
      lineHeight: terminal.options.lineHeight,
      charServiceH: core?._charSizeService?.height,
      cssCellH: dims?.css?.cell?.height,
      deviceCellH: dims?.device?.cell?.height,
      helperH,
    });
  } catch {
    // ignore
  }
}

function applyFontFeatures(terminal: Terminal): void {
  const ligatures = getTerminalLigatures();
  // xterm has no first-class ligature flag — use CSS on the host element when open.
  const el = terminal.element;
  if (el) {
    el.style.fontVariantLigatures = ligatures ? "common-ligatures" : "none";
  }
}

/** Safari / WKWebView (Tauri macOS) — WebGL often initializes then paints black. */
function shouldTryWebgl(): boolean {
  if (typeof window === "undefined") return false;
  // Tauri injects this; prefer DOM renderer on the real app shell.
  if ("__TAURI_INTERNALS__" in window || "__TAURI__" in window) return false;
  const ua = navigator.userAgent;
  // Apple WebKit without Chromium → WKWebView / Safari.
  if (/AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg\//i.test(ua)) {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: true }) ||
      canvas.getContext("webgl", { failIfMajorPerformanceCaveat: true });
    return Boolean(gl);
  } catch {
    return false;
  }
}

function hasUsableCellMetrics(terminal: Terminal): boolean {
  const core = (
    terminal as unknown as {
      _core?: {
        _charSizeService?: { height?: number; width?: number };
        _renderService?: {
          dimensions?: { css?: { cell?: { height?: number } } };
        };
      };
    }
  )._core;
  const charH = core?._charSizeService?.height ?? 0;
  const cellH = core?._renderService?.dimensions?.css?.cell?.height ?? 0;
  return charH > 1 && cellH > 1;
}

/**
 * "Tethra Blocks" leads the stack: the generated glyph font (scripts/
 * gen-blocks-font.py). It maps only box drawing, block elements and powerline
 * shapes (U+2500–259F, U+E0A0–E0A3, U+E0B0–E0B7), drawn so that they join at
 * every cell edge; the renderer takes everything else from the user's font.
 * xterm 6's core renderer draws no such glyphs itself, and the WebGL addon
 * that does never paints reliably in WKWebView.
 *
 * This stack is for the grid alone, whose rows cut off what the glyph font
 * draws past them. Other text in the terminal's face leaves that family out,
 * or a block on one line covers the lines above and below.
 */
function terminalFontStack(): string {
  return currentTerminalFont().gridFamilies;
}

const FONT_WAIT_MS = 900;

async function waitForTerminalFonts(
  size: number,
  family: string,
): Promise<void> {
  const load = async () => {
    try {
      await document.fonts.load(`${size}px "Tethra Blocks"`, "█");
      await document.fonts.load(`${size}px "JetBrains Mono Variable"`);
      await document.fonts.load(`${size}px ${family}`);
      await document.fonts.ready;
    } catch {
      // ignore — paint with whatever face is available
    }
  };
  await Promise.race([
    load(),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, FONT_WAIT_MS);
    }),
  ]);
}

/** Bring the document and every open terminal to the theme in use. */
export function refreshTerminalTheme(): void {
  refreshTerminalAppearance();
}

export function writeTerminalMessage(sessionId: string, message: string): void {
  terminals.get(sessionId)?.flow.control(`\r\n${message}\r\n`);
}

/** /clear: wipe viewport AND scrollback (shell `clear` keeps scrollback). */
export function clearTerminalViewport(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    clearNativeMetalSession(sessionId);
    return;
  }
  terminals.get(sessionId)?.flow.after(() => clearTerminal(sessionId));
}

export function focusTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    focusNativeMetalSession(sessionId);
    return;
  }
  const terminal = getTerminalInstance(sessionId);
  if (!terminal) return;
  // A tab is given the keyboard before the page shows it.
  if (isParked(terminal)) {
    focusWhenShown(terminal);
    return;
  }
  cancelPendingFocus();
  terminal.focus();
}

bindInjectGates({
  suppressAll: suppressAllTerminalUserInput,
  armShield: armClickShield,
  blurAll: blurAllTerminals,
  focus: focusTerminal,
});

/** The directory to show for a session. To act on one, ask `actionCwd`. */
export function getTerminalCwd(sessionId: string): string | undefined {
  if (isNativeMetalSession(sessionId)) {
    return getNativeMetalCwd(sessionId);
  }
  return shownCwd(sessionId);
}

export function getTerminalGitBranch(sessionId: string): string | undefined {
  if (isNativeMetalSession(sessionId)) {
    return getNativeMetalGitBranch(sessionId);
  }
  return shownBranch(sessionId);
}

export function getTerminalInstance(sessionId: string): Terminal | undefined {
  return terminals.get(sessionId)?.terminal;
}

export function clearTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    clearNativeMetalSession(sessionId);
    return;
  }
  const record = terminals.get(sessionId);
  if (!record) return;
  const { terminal, flow, filler } = record;
  const onCleared = (): void => scheduleBlockOverlaySync(sessionId);
  const mux = filler.mux();
  if (mux === null) {
    terminal.clear();
    onCleared();
  } else {
    const isThere = (): boolean => terminals.get(sessionId) === record;
    void clearInMux({ sessionId, terminal, flow, mux, isThere, onCleared }).then((cleared) => {
      // Nobody answers at the host. What is here goes all the same.
      if (cleared || !isThere()) return;
      terminal.clear();
      onCleared();
    });
  }
  // Its rows are gone, and xterm would leave the mark of it on empty ones.
  terminal.clearSelection();
}

export function resetTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    resetNativeMetalSession(sessionId);
    return;
  }
  const terminal = getTerminalInstance(sessionId);
  terminal?.reset();
  // xterm keeps the colours that a program has set, and text in the colour of
  // its background with them.
  terminal?.write("\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07");
}

export function getTerminalSelection(sessionId: string): string {
  const terminal = getTerminalInstance(sessionId);
  return terminal ? selectedText(sessionId, terminal) : "";
}

/**
 * Live selection, or a freshly-cleared selection when macOS menu-bar / context
 * menu focus loss cleared xterm right before Copy ran. Never returns stale
 * selections from earlier in the session.
 */
function currentSelection(sessionId: string): string {
  const live = getTerminalSelection(sessionId);
  if (live) return live;
  const cached = lastSelections.get(sessionId);
  if (!cached) return "";
  if (!document.hasFocus()) return cached.text;
  if (cached.clearedAt != null && Date.now() - cached.clearedAt < 250) {
    return cached.text;
  }
  return "";
}

/** The selection as Copy takes it: without the blanks that only fill up rows. */
export function getTerminalSelectionForCopy(sessionId: string): string {
  return cleanCopiedText(currentSelection(sessionId));
}

/** Select everything in a session's terminal, scrollback included. */
export function selectAllInTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) return;
  terminals.get(sessionId)?.terminal.selectAll();
}

export async function copyTerminalSelection(
  sessionId: string,
  explicitText?: string,
): Promise<boolean> {
  if (isNativeMetalSession(sessionId)) {
    if (explicitText) return writeClipboardText(explicitText);
    return copyNativeMetalSelection(sessionId);
  }
  const text = explicitText || getTerminalSelectionForCopy(sessionId);
  if (!text) return false;
  const rows = explicitText ? undefined : terminals.get(sessionId)?.terminal.getSelectionPosition();
  const copied = await writeClipboardText(text);
  if (copied && rows && rowsMissing(sessionId, rows.start.y, rows.end.y)) {
    pushNotice({ sessionId, key: "copiedPart", tone: "warning", text: COPIED_PART });
  }
  return copied;
}

/** Rows that tmux had to leave out and that could not be put back. */
const ROWS_MISSING = "The output came too fast for tmux to pass on. Some rows of it are missing here.";
const COPIED_PART = "Copied, but some rows between these did not arrive here.";

export function disposeTerminal(sessionId: string): void {
  forgetPlace(sessionId);
  if (isNativeMetalSession(sessionId)) {
    disposeNativeMetalSession(sessionId);
    // The app sets a rerun handler and a block context for every session,
    // and either one makes it block state.
    disposeBlockTracker(sessionId);
    // It has no features of its own to take its question away with it.
    cancelPasteQuestion(sessionId);
    return;
  }
  const record = terminals.get(sessionId);
  if (!record) return;
  window.clearTimeout(record.resizeTimer);
  inputSuppressedUntil.delete(sessionId);
  inputHandlers.delete(sessionId);
  lastSelections.delete(sessionId);
  disposeBlockTracker(sessionId);
  record.syncFilter.reset();
  record.flow.dispose();
  for (const disposable of record.disposables) {
    disposable.dispose();
  }
  record.serialize.dispose();
  record.webgl?.dispose();
  record.terminal.dispose();
  terminals.delete(sessionId);
}

/** Phase 1 adapter implementing the engine-agnostic surface boundary. */
export const xtermEngineAdapter: TerminalEngineAdapter = {
  capabilities: {
    kind: "xterm",
    gpuAccelerated: false,
    nativeClipboard: true,
    synchronizedOutput: true,
    bracketedPaste: true,
    osc52Clipboard: true,
  },
  create: (sessionId, callbacks) => {
    createTerminal(sessionId, callbacks);
  },
  attach: attachTerminal,
  write: writeTerminal,
  paste: pasteTerminalText,
  getSelectionForCopy: getTerminalSelectionForCopy,
  copySelection: (sessionId) => copyTerminalSelection(sessionId),
  focus: focusTerminal,
  fit: fitTerminal,
  clear: clearTerminal,
  reset: resetTerminal,
  dispose: disposeTerminal,
};

/**
 * Snapshot scrollback for a project before disposing the UI terminal.
 * Call while the terminal still exists.
 */
export async function persistProjectScrollback(
  sessionId: string,
  projectId: string,
): Promise<void> {
  const record = terminals.get(sessionId);
  if (!record || !projectId) return;
  try {
    const data = record.serialize.serialize({
      scrollback: SCROLLBACK_LINE_CAP,
      excludeAltBuffer: true,
    });
    if (data.trim()) {
      await saveScrollbackSnapshot(projectId, data);
    }
  } catch {
    // Serialize can throw if the buffer is in a weird state — ignore.
  }
}

/**
 * Restore a prior project snapshot into a freshly created terminal.
 * Best before the first attach/open paint when possible; still works after.
 */
export async function restoreProjectScrollback(
  sessionId: string,
  projectId: string,
): Promise<boolean> {
  const record = terminals.get(sessionId);
  if (!record || !projectId) return false;
  const data = await loadScrollbackSnapshot(projectId);
  if (!data?.trim()) return false;
  return await new Promise<boolean>((resolve) => {
    try {
      record.terminal.write(data, () => resolve(true));
    } catch {
      resolve(false);
    }
  });
}

export function disposeAllTerminals(): void {
  disposeAllNativeMetalSessions();
  for (const sessionId of [...terminals.keys()]) {
    disposeTerminal(sessionId);
  }
}

/** Dev bridge: every live session id (mounted or hidden). */
export function listTerminalSessionIds(): string[] {
  return Array.from(terminals.keys());
}

export function hasTerminal(sessionId: string): boolean {
  return terminals.has(sessionId);
}

/**
 * Looks for what was typed into the find bar so far: the last match at or above
 * the end of what is on screen, from where the steps go on. Returns whether
 * there is one.
 */
export function findInTerminal(sessionId: string, term: string, caseSensitive = false): boolean {
  if (isNativeMetalSession(sessionId)) return findTerminalPrevious(sessionId, term, { caseSensitive });
  return terminals.get(sessionId)?.find.look(term, caseSensitive) ?? false;
}

/** Goes to the next match below. Returns whether there is one. */
export function findTerminalNext(
  sessionId: string,
  term: string,
  options?: { caseSensitive?: boolean },
): boolean {
  return stepFind(sessionId, term, options?.caseSensitive ?? false, 1);
}

/** Goes to the next match above. Returns whether there is one. */
export function findTerminalPrevious(
  sessionId: string,
  term: string,
  options?: { caseSensitive?: boolean },
): boolean {
  return stepFind(sessionId, term, options?.caseSensitive ?? false, -1);
}

function stepFind(sessionId: string, term: string, caseSensitive: boolean, by: 1 | -1): boolean {
  if (!term) return false;
  if (isNativeMetalSession(sessionId)) {
    searchNativeMetalSession(sessionId, term, caseSensitive, by === 1);
    return true;
  }
  return terminals.get(sessionId)?.find.step(term, caseSensitive, by) ?? false;
}

export function clearTerminalSearch(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) clearNativeMetalSearch(sessionId);
  else terminals.get(sessionId)?.find.clear();
}

/**
 * Limits Find to the rows that `rows` names whenever it looks; null: Find
 * looks everywhere again. The marks of before are gone either way.
 */
export function limitTerminalSearch(sessionId: string, rows: (() => Rows | null) | null): void {
  const record = terminals.get(sessionId);
  if (!record) return;
  record.find.clear();
  record.findRows = rows ?? undefined;
}

/** What a header on one of those rows marks in its command. */
export function findMarksIn(
  sessionId: string,
  first: number,
  last: number,
): { match: FindMatch; at: boolean }[] {
  return terminals.get(sessionId)?.find.marksIn(first, last) ?? [];
}

const findListeners = new Map<string, Set<(at: number, count: number) => void>>();

export function onTerminalSearchResults(
  sessionId: string,
  handler: (resultIndex: number, resultCount: number) => void,
): () => void {
  if (isNativeMetalSession(sessionId)) {
    return onNativeSearchResults(sessionId, handler);
  }
  const all = findListeners.get(sessionId) ?? new Set();
  findListeners.set(sessionId, all.add(handler));
  return () => {
    all.delete(handler);
    if (all.size === 0 && findListeners.get(sessionId) === all) findListeners.delete(sessionId);
  };
}

/** The session is over: so is the command that ran last, once all that came
 * before the end has been drawn. */
export function endTerminalBlocks(sessionId: string): void {
  const record = terminals.get(sessionId);
  if (!record) return;
  const { terminal, flow } = record;
  flow.after(() => {
    flushBlockPhases(sessionId, terminal);
    endWithSession(sessionId, terminal);
  });
}
