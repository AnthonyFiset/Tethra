import { ClipboardAddon } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  readClipboardText,
  sendTerminalInput,
  writeClipboardText,
} from "../lib/ipc";
import {
  adjustFontSize,
  getTerminalBlocksUi,
  getTerminalCopyOnSelect,
  getTerminalCursorBlink,
  getTerminalCursorStyle,
  getTerminalFontFamily,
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
  noteSubmittedCommand,
  recordOpLog,
  flushBlockPhases,
  forgetFinishedBlocks,
  readActiveShellInputLine,
  refreshActiveBlock,
  notifyTuiChange,
} from "./blocks";
import { scheduleBlockOverlaySync } from "./blockOverlay";
import type { TerminalEngineAdapter } from "./engine";
import { installFeatures } from "./features";
import { createInputLane } from "./inputLane";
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
  onNativeSearchResults,
  pasteNativeMetalText,
  resetNativeMetalSession,
  searchNativeMetalSession,
  syncNativeMetalFrame,
} from "./nativeMetal";
import { applyPromptEvent, type PromptEvent } from "./promptState";
import {
  SCROLLBACK_LINE_CAP,
  loadScrollbackSnapshot,
  saveScrollbackSnapshot,
} from "./scrollback";
import { SyncClearFilter } from "./syncFilter";
import { themeFromAppTokens } from "./theme";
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
  search: SearchAddon;
  serialize: SerializeAddon;
  webgl?: WebglAddon;
  clipboard?: ClipboardAddon;
  unicode11?: Unicode11Addon;
  resizeTimer?: number;
  /** Last OSC 7 working directory, when the shell reports one. */
  cwd?: string;
  /** Last git branch from shell integration (OSC 133;G), when reported. */
  gitBranch?: string;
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
  record.terminal.write(seq);
}

/**
 * Shell prompt reported — whatever ran before has given the screen back.
 * `agentLaunched` is NOT cleared here: the host shell's first prompt can
 * land after the launch script was sent (slow SSH shell start), which
 * would drop the flag while the agent is still running. The launch
 * compound's OSC 133;D (block tracker `commandEnd`) is the exit signal.
 */
export function resetTuiState(sessionId: string): void {
  const record = terminals.get(sessionId);
  if (!record) return;
  record.syncFilter.consumeStuckModes();
  const t = record.tui;
  if (!t.sync && !t.mouse && !t.cursorHidden) return;
  t.sync = false;
  t.mouse = false;
  t.cursorHidden = false;
  tuiChangeListener(sessionId);
}

/** Project launch started an agent CLI directly (no shell in the session). */
export function markAgentLaunched(sessionId: string, on = true): void {
  const record = terminals.get(sessionId);
  if (!record || record.tui.agentLaunched === on) return;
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
const encoder = new TextEncoder();
/** Short-lived selection cache so macOS menu-bar / context-menu focus loss doesn't drop Copy. */
const lastSelections = new Map<
  string,
  { text: string; at: number; clearedAt?: number }
>();

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac/i.test(navigator.platform || navigator.userAgent);
}
/** Drop xterm onData until this timestamp (ms) — blocks dialog click-through junk. */
const inputSuppressedUntil = new Map<string, number>();
/** Global gate — covers every session, including stale onData closures. */
let globalInputSuppressedUntil = 0;
/** Latest callbacks per session so HMR / re-wire updates reach existing terminals. */
const inputHandlers = new Map<string, TerminalCallbacks>();

export interface TerminalCallbacks {
  onInput: (data: Uint8Array) => void;
  onResize: (cols: number, rows: number) => void;
  /** Fired when OSC 7 reports a working directory. */
  onCwd?: (cwd: string) => void;
  /** Fired when shell integration reports the current git branch. */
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

  // Font metrics must come from Terminal options (not CSS). lineHeight stays
  // 1.0 — above that, block/box glyphs band (see prefs DEFAULTS.lineHeight).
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
    // macOS Option sends meta for readline / agent keybindings, while
    // Option+click/drag forces selection even in mouse-tracking coding agents.
    macOptionIsMeta: true,
    macOptionClickForcesSelection: true,
    fontFamily,
    fontSize,
    lineHeight,
    letterSpacing: 0,
    scrollback: getTerminalScrollback(),
    // Standard xterm/Warp/Ghostty behavior: ED2 clears the viewport in place
    // instead of pushing agent redraw frames into scrollback and yanking view.
    scrollOnEraseInDisplay: false,
    scrollOnUserInput: true,
    theme: themeFromAppTokens(),
  });
  applyTerminalFont(terminal, fontSize, fontFamily, lineHeight);
  // Dev harness: expose for overlay/font debugging in the browser console.
  if (import.meta.env.VITE_TETHRA_MOCK === "1") {
    (window as unknown as { __tethraTerm?: Terminal }).__tethraTerm = terminal;
  }
  const fit = new FitAddon();
  terminal.loadAddon(fit);

  const unicode11 = new Unicode11Addon();
  terminal.loadAddon(unicode11);
  terminal.unicode.activeVersion = "11";

  // Route OSC 52 clipboard requests through Tauri's native NSPasteboard plugin
  // instead of WKWebView's flaky navigator.clipboard.
  const clipboard = new ClipboardAddon(undefined, {
    readText: () => readClipboardText(),
    writeText: (_selection, text) =>
      writeClipboardText(text).then(() => undefined),
  });
  terminal.loadAddon(clipboard);

  const serialize = new SerializeAddon();
  terminal.loadAddon(serialize);

  const search = new SearchAddon();
  terminal.loadAddon(search);

  // Keys and xterm's replies go to the session's input callback; paste and
  // insert bodies are written even while that callback's input is suppressed.
  const lane = createInputLane(sessionId, {
    user: (bytes) => inputHandlers.get(sessionId)?.onInput(bytes),
    forced: (bytes) => sendTerminalInput(sessionId, bytes, { force: true }),
  });

  // macOS native terminal keybindings + coding-agent Shift+Enter support.
  terminal.attachCustomKeyEventHandler((event) => {
    // Shift+Enter → ESC+CR (standard multi-line newline in Claude Code, Codex,
    // OpenCode, zsh, bash — matches Warp/Ghostty/iTerm2).
    if (
      event.key === "Enter" &&
      event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      if (event.type === "keydown") {
        event.preventDefault();
        lastSelections.delete(sessionId);
        lane.user("\x1b\r");
      }
      return false;
    }

    if (isMacPlatform() && event.metaKey && !event.ctrlKey && !event.altKey) {
      const k = event.key.toLowerCase();
      // Standard macOS terminal line-editing chords (Warp / iTerm2 / Terminal.app).
      if (event.key === "Backspace" && !event.shiftKey) {
        if (event.type === "keydown") {
          event.preventDefault();
          lane.userBytes(new Uint8Array([0x15]));
        }
        return false;
      }
      if (event.key === "ArrowLeft" && !event.shiftKey) {
        if (event.type === "keydown") {
          event.preventDefault();
          lane.userBytes(new Uint8Array([0x01]));
        }
        return false;
      }
      if (event.key === "ArrowRight" && !event.shiftKey) {
        if (event.type === "keydown") {
          event.preventDefault();
          lane.userBytes(new Uint8Array([0x05]));
        }
        return false;
      }
      // ⌘+ / ⌘- / ⌘0 font zoom.
      if (event.key === "=" || event.key === "+") {
        if (event.type === "keydown") {
          event.preventDefault();
          adjustFontSize(1);
        }
        return false;
      }
      if (event.key === "-") {
        if (event.type === "keydown") {
          event.preventDefault();
          adjustFontSize(-1);
        }
        return false;
      }
      if (k === "0") {
        if (event.type === "keydown") {
          event.preventDefault();
          adjustFontSize("reset");
        }
        return false;
      }
      // Let all other macOS ⌘ chords (⌘C, ⌘V, ⌘F, ⌘K, ⌘W, ⌘B, ⌘1–9, ⌘\, …)
      // bubble cleanly to the app/menu without xterm emitting stray bytes.
      return false;
    }

    return true;
  });

  const disposables: { dispose(): void }[] = [lane];
  disposables.push(
    terminal.parser.registerOscHandler(7, (data) => {
      const cwd = parseOsc7(data);
      if (!cwd) return false;
      const record = terminals.get(sessionId);
      if (record) record.cwd = cwd;
      inputHandlers.get(sessionId)?.onCwd?.(cwd);
      return false;
    }),
  );
  disposables.push(
    terminal.parser.registerOscHandler(133, (data) => {
      if (!data.startsWith("G;")) return false;
      const branch = data.slice(2).trim();
      if (!branch) return true;
      const record = terminals.get(sessionId);
      if (record) record.gitBranch = branch;
      inputHandlers.get(sessionId)?.onGitBranch?.(branch);
      return true;
    }),
  );

  // DECSET / DECRST: full-screen-app signals. Handlers return false so
  // xterm still applies the mode itself.
  const onDecMode = (set: boolean) => (params: (number | number[])[]) => {
    const record = terminals.get(sessionId);
    if (!record) return false;
    const t = record.tui;
    let changed = false;
    for (const mode of flattenModes(params)) {
      if (mode === 2026) {
        // Begin OR end of a synchronized frame — either proves a TUI.
        if (!t.sync) {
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
  terminal.onSelectionChange(() => {
    const text = terminal.getSelection();
    if (text) {
      lastSelections.set(sessionId, { text, at: Date.now() });
      if (getTerminalCopyOnSelect()) void writeClipboardText(text);
    } else {
      const prev = lastSelections.get(sessionId);
      if (prev && !prev.clearedAt) {
        prev.clearedAt = Date.now();
      }
    }
  });
  terminal.onResize(({ cols, rows }) => {
    const record = terminals.get(sessionId);
    if (!record) return;
    window.clearTimeout(record.resizeTimer);
    if (!record.initialResizeSent) {
      record.initialResizeSent = true;
      inputHandlers.get(sessionId)?.onResize(cols, rows);
      return;
    }
    record.resizeTimer = window.setTimeout(() => {
      inputHandlers.get(sessionId)?.onResize(cols, rows);
    }, 60);
  });

  installFeatures({
    sessionId,
    terminal,
    lane,
    onDispose: (disposable) => disposables.push(disposable),
  });

  const record: TerminalRecord = {
    terminal,
    fit,
    search,
    serialize,
    clipboard,
    unicode11,
    syncFilter: new SyncClearFilter(),
    tui: freshTuiState(),
    disposables,
  };
  terminals.set(sessionId, record);
  return record;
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
    applyFontFeatures(record.terminal);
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
  record.terminal.focus();
}

export function fitTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    syncNativeMetalFrame(sessionId);
    return;
  }
  const record = terminals.get(sessionId);
  if (!record?.terminal.element) return;
  try {
    record.fit.fit();
  } catch {
    // The tab may be hidden or between layout passes.
  }
  scheduleBlockOverlaySync(sessionId);
}

export function writeTerminal(
  sessionId: string,
  data: number[] | Uint8Array,
): void {
  if (isNativeMetalSession(sessionId)) return;
  const record = terminals.get(sessionId);
  if (!record) return;
  const raw = data instanceof Uint8Array ? data : Uint8Array.from(data);
  const bytes = record.syncFilter.push(raw);
  if (bytes.length === 0) return;

  // Feed xterm's native FIFO WriteBuffer directly — avoids stalling every
  // chunk behind a JS Promise/timeout round trip under heavy agent streaming.
  if (getTerminalBlocksUi() || import.meta.env.DEV) {
    record.terminal.write(bytes, () => {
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
  } else {
    record.terminal.write(bytes);
  }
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
  const term = getTerminalInstance(sessionId);
  if (!term) return;
  term.write("", () => {
    const live = getTerminalInstance(sessionId);
    if (!live) return;
    if (event) applyPromptEvent(sessionId, event);
    flushBlockPhases(sessionId, live);
    if (getTerminalBlocksUi()) {
      refreshActiveBlock(sessionId, live);
      scheduleBlockOverlaySync(sessionId);
    }
  });
}

const PASTE_CHUNK_BYTES = 4096;

/**
 * Native terminal paste: honors live DEC bracketed-paste mode (`?2004h`),
 * normalizes line endings to CR (`\r`), prevents bracketed-paste breakout
 * (`\x1b[201~`), never mangles ordinary text with device-report regexes,
 * and chunks large pastes so macOS PTY / SSH buffers never stall or drop.
 */
export async function pasteTerminalText(
  sessionId: string,
  text: string,
): Promise<void> {
  if (isNativeMetalSession(sessionId)) {
    await pasteNativeMetalText(sessionId, text);
    return;
  }
  const record = terminals.get(sessionId);
  if (!record || !text) return;

  const normalized = text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
  let payload: string;
  if (record.terminal.modes.bracketedPasteMode) {
    // Defend against bracketed-paste breakout sequences inside pasted text.
    const safe = normalized.replace(/\u001b\[201~/g, "");
    payload = `\u001b[200~${safe}\u001b[201~`;
  } else {
    // Without bracketed paste, strip raw escape sequences so untrusted text
    // cannot inject terminal control commands, while preserving all content.
    payload = normalized
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
      .replace(/\u001b[PX^_][^\u001b]*\u001b\\/g, "")
      .replace(/\u001b/g, "");
  }
  if (!payload) return;

  lastSelections.delete(sessionId);
  const bytes = encoder.encode(payload);
  for (let offset = 0; offset < bytes.length; offset += PASTE_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, offset + PASTE_CHUNK_BYTES);
    await sendTerminalInput(sessionId, chunk, { force: true });
    if (offset + PASTE_CHUNK_BYTES < bytes.length) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 2));
    }
  }
  if (!getTerminalBlocksUi()) {
    record.terminal.focus();
  }
}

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
  for (const [sessionId, record] of terminals) {
    applyTerminalFont(record.terminal, fontSize, fontFamily, lineHeight);
    record.terminal.options.cursorBlink = cursorBlink;
    record.terminal.options.cursorStyle = cursorStyle;
    record.terminal.options.scrollback = scrollback;
    if (record.terminal.element) {
      try {
        record.fit.fit();
      } catch {
        // hidden
      }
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
 * "Tethra Blocks" leads the stack: a generated face (scripts/
 * gen-blocks-font.py) mapping ONLY block elements U+2580–259F, inked across
 * the full ascent..descent cell. The renderer takes those 32 glyphs from it
 * and everything else from the user's font — without it, block glyphs cover
 * only the em and TUI art gets background stripes between rows (xterm 6's
 * core renderer has no custom-glyph drawing; the WebGL addon that does never
 * paints reliably in WKWebView).
 */
function terminalFontStack(): string {
  return `"Tethra Blocks", "${getTerminalFontFamily()}", "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace`;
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

/** Re-apply the app token theme (e.g. after future theme switches). */
export function refreshTerminalTheme(sessionId?: string): void {
  const theme = themeFromAppTokens();
  if (sessionId) {
    const record = terminals.get(sessionId);
    if (record) record.terminal.options.theme = theme;
    return;
  }
  for (const record of terminals.values()) {
    record.terminal.options.theme = theme;
  }
}

export function writeTerminalMessage(sessionId: string, message: string): void {
  terminals.get(sessionId)?.terminal.write(`\r\n${message}\r\n`);
}

/** /clear: wipe viewport AND scrollback (shell `clear` keeps scrollback). */
export function clearTerminalViewport(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    clearNativeMetalSession(sessionId);
    return;
  }
  const record = terminals.get(sessionId);
  if (!record) return;
  record.terminal.write("", () => {
    record.terminal.clear();
    scheduleBlockOverlaySync(sessionId);
  });
}

export function focusTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    focusNativeMetalSession(sessionId);
    return;
  }
  terminals.get(sessionId)?.terminal.focus();
}

bindInjectGates({
  suppressAll: suppressAllTerminalUserInput,
  armShield: armClickShield,
  blurAll: blurAllTerminals,
  focus: focusTerminal,
});

export function getTerminalCwd(sessionId: string): string | undefined {
  if (isNativeMetalSession(sessionId)) {
    return getNativeMetalCwd(sessionId);
  }
  return terminals.get(sessionId)?.cwd;
}

export function getTerminalGitBranch(sessionId: string): string | undefined {
  if (isNativeMetalSession(sessionId)) {
    return getNativeMetalGitBranch(sessionId);
  }
  return terminals.get(sessionId)?.gitBranch;
}

export function getTerminalInstance(sessionId: string): Terminal | undefined {
  return terminals.get(sessionId)?.terminal;
}

export function clearTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    clearNativeMetalSession(sessionId);
    return;
  }
  terminals.get(sessionId)?.terminal.clear();
}

export function resetTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    resetNativeMetalSession(sessionId);
    return;
  }
  terminals.get(sessionId)?.terminal.reset();
}

export function getTerminalSelection(sessionId: string): string {
  return terminals.get(sessionId)?.terminal.getSelection() ?? "";
}

/**
 * Live selection, or a freshly-cleared selection when macOS menu-bar / context
 * menu focus loss cleared xterm right before Copy ran. Never returns stale
 * selections from earlier in the session.
 */
export function getTerminalSelectionForCopy(sessionId: string): string {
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
  return writeClipboardText(text);
}

export function disposeTerminal(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    disposeNativeMetalSession(sessionId);
    // The app sets a rerun handler and a block context for every session,
    // and either one makes it block state.
    disposeBlockTracker(sessionId);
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
  for (const disposable of record.disposables) {
    disposable.dispose();
  }
  record.serialize.dispose();
  record.clipboard?.dispose();
  record.unicode11?.dispose();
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

const SEARCH_DECORATIONS = {
  matchBackground: "#2c4a75",
  matchBorder: "#3d8ef0",
  matchOverviewRuler: "#3d8ef0",
  activeMatchBackground: "#3d8ef0",
  activeMatchBorder: "#5aa0f5",
  activeMatchColorOverviewRuler: "#5aa0f5",
};

/** Find next match in scrollback. Returns whether a match was selected. */
export function findTerminalNext(
  sessionId: string,
  term: string,
  options?: { caseSensitive?: boolean; incremental?: boolean },
): boolean {
  if (isNativeMetalSession(sessionId)) {
    if (!term) return false;
    searchNativeMetalSession(
      sessionId,
      term,
      options?.caseSensitive ?? false,
      true,
    );
    return true;
  }
  const record = terminals.get(sessionId);
  if (!record || !term) return false;
  return record.search.findNext(term, {
    caseSensitive: options?.caseSensitive ?? false,
    incremental: options?.incremental ?? false,
    decorations: SEARCH_DECORATIONS,
  });
}

export function findTerminalPrevious(
  sessionId: string,
  term: string,
  options?: { caseSensitive?: boolean },
): boolean {
  if (isNativeMetalSession(sessionId)) {
    if (!term) return false;
    searchNativeMetalSession(
      sessionId,
      term,
      options?.caseSensitive ?? false,
      false,
    );
    return true;
  }
  const record = terminals.get(sessionId);
  if (!record || !term) return false;
  return record.search.findPrevious(term, {
    caseSensitive: options?.caseSensitive ?? false,
    decorations: SEARCH_DECORATIONS,
  });
}

export function clearTerminalSearch(sessionId: string): void {
  if (isNativeMetalSession(sessionId)) {
    clearNativeMetalSearch(sessionId);
    return;
  }
  const record = terminals.get(sessionId);
  if (!record) return;
  record.search.clearDecorations();
  record.search.clearActiveDecoration();
}

export function onTerminalSearchResults(
  sessionId: string,
  handler: (resultIndex: number, resultCount: number) => void,
): () => void {
  if (isNativeMetalSession(sessionId)) {
    return onNativeSearchResults(sessionId, handler);
  }
  const record = terminals.get(sessionId);
  if (!record) return () => undefined;
  const d = record.search.onDidChangeResults((event) => {
    handler(event.resultIndex, event.resultCount);
  });
  return () => d.dispose();
}

/** Parse OSC 7 bodies like `file://hostname/path` or plain paths. */
function parseOsc7(data: string): string | undefined {
  const trimmed = data.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("file://")) {
    try {
      const url = new URL(trimmed);
      let path = decodeURIComponent(url.pathname);
      // Windows file URLs may look like /C:/Users/...
      if (/^\/[A-Za-z]:\//.test(path)) {
        path = path.slice(1);
      }
      return path || undefined;
    } catch {
      const slash = trimmed.indexOf("/", "file://".length);
      if (slash === -1) return undefined;
      try {
        return decodeURIComponent(trimmed.slice(slash)) || undefined;
      } catch {
        return trimmed.slice(slash) || undefined;
      }
    }
  }
  return trimmed;
}
