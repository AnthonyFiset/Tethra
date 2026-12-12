/**
 * Frontend controller for the native macOS Metal GPU terminal engine
 * (`crates/terminal-metal`).
 *
 * Keeps React/layout/modals in sync with the native AppKit `CAMetalLayer`
 * subviews while all PTY byte parsing, CoreText glyph rasterization, Metal
 * GPU rendering, keyboard input, and NSPasteboard clipboard run natively in Rust.
 */

import {
  nativeTerminalAttach,
  nativeTerminalAvailable,
  nativeTerminalClear,
  nativeTerminalClearSearch,
  nativeTerminalCopySelection,
  nativeTerminalDispose,
  nativeTerminalFocus,
  nativeTerminalGetSelection,
  nativeTerminalInputWritten,
  nativeTerminalPasteChecked,
  nativeTerminalRecentText,
  nativeTerminalReset,
  nativeTerminalSearch,
  nativeTerminalSetAllHidden,
  nativeTerminalSetFrame,
  nativeTerminalSetVisible,
  nativeTerminalUpdateConfig,
  onNativeTerminalEvent,
  onTerminalEvent,
  type NativeClipboardEvent,
  type NativeClipboardNotice,
  type NativeInputErrorEvent,
  type NativeOsc52Policy,
  type NativePasteOutcome,
  type NativePasteReason,
  type NativeTerminalAction,
  type NativeTerminalConfig,
  type NativeTerminalRect,
  type NativeTerminalUiEvent,
  type TerminalEvent,
} from "../lib/ipc";
import {
  getTerminalBlocksUi,
  getTerminalCopyOnSelect,
  getTerminalCursorBlink,
  getTerminalCursorStyle,
  getTerminalEnginePref,
  getTerminalScrollback,
  subscribePref,
  type TerminalEnginePref,
} from "../lib/prefs";
import { cellsByMemory, keepCell } from "./cellMemory";
import { currentTerminalFont } from "./font";
import { currentPalette, onPaletteChange, type TerminalPalette } from "./theme";
import type { TerminalEngineCallbacks } from "./engine";
import { installNotices, pushNotice } from "./notices";
import { cellsLike, type Box, type Cells } from "./pure/cellsIn";

interface NativeSessionRecord {
  callbacks: TerminalEngineCallbacks;
  container?: HTMLElement;
  visible: boolean;
  topInsetPx: number;
  attached: boolean;
  /** The frame it has, and what the engine made of it. */
  fitted?: Box & Cells;
  cwd?: string;
  gitBranch?: string;
  /** The user was told that this terminal is no longer drawn. */
  faultSaid?: boolean;
  /** Takes the terminal's notices away. */
  endNotices?: () => void;
}

const nativeSessions = new Map<string, NativeSessionRecord>();
const searchListeners = new Map<
  string,
  Set<(index: number, count: number) => void>
>();

let metalAvailable = false;
let metalProbePromise: Promise<boolean> | null = null;
let eventListenerWired = false;
let focusedNativeSessionId: string | null = null;

let explicitOccluded = false;
let domPortalOccluded = false;
let lastSentHidden = false;
let portalObserverStarted = false;

type NativeGlobalHandlers = {
  onFocus?: (sessionId: string) => void;
  onAction?: (sessionId: string, action: NativeTerminalAction) => void;
};

let globalHandlers: NativeGlobalHandlers = {};

/** A paste that waits for the user's word. */
export interface NativePasteQuestion {
  sessionId: string;
  /**
   * The text as it is written when the user agrees: cleaned, with LF line
   * ends. `lines` and `bytes` are its own.
   */
  text: string;
  lines: number;
  bytes: number;
  /** How many control codes and control sequences were taken out. */
  removed: number;
  reasons: NativePasteReason[];
}

/** Asks the user about a held paste. True, and only true, means they agree. */
export type NativePasteConfirm = (
  question: NativePasteQuestion,
) => boolean | Promise<boolean>;

let pasteConfirm: NativePasteConfirm | null = null;

/**
 * Names what asks the user about a paste the native engine holds back:
 * several lines bound for a shell that would run each as it arrives, text
 * that control codes were taken out of or that has a TAB in it bound for the
 * same, or a very large text. Null takes it away again.
 */
export function setNativePasteConfirm(confirm: NativePasteConfirm | null): void {
  pasteConfirm = confirm;
}

/**
 * The one place a held paste is put to the user. While nothing has been named
 * to ask them, the paste goes ahead as every paste did before the engine
 * held any back; the text is cleaned either way.
 */
async function confirmNativePaste(
  question: NativePasteQuestion,
): Promise<boolean> {
  if (!pasteConfirm) return true;
  try {
    return (await pasteConfirm(question)) === true;
  } catch {
    return false;
  }
}

/** Shows the user what a program did with the clipboard. */
export type NativeClipboardNoticeHandler = (
  sessionId: string,
  notice: NativeClipboardNotice,
) => void;

let clipboardNoticeHandler: NativeClipboardNoticeHandler | null = null;

/**
 * Names what tells the user that a program in a native terminal wrote the
 * clipboard, read it, or was refused. Null takes it away again.
 */
export function setNativeClipboardNoticeHandler(
  handler: NativeClipboardNoticeHandler | null,
): void {
  clipboardNoticeHandler = handler;
}

/**
 * The one place a program's use of the clipboard is passed on to be shown.
 * The native view draws no notice of its own: while nothing is named to show
 * one, the word stops here.
 */
function noteNativeClipboardUse(
  sessionId: string,
  notice: NativeClipboardNotice,
): void {
  try {
    clipboardNoticeHandler?.(sessionId, notice);
  } catch {
    // A notice that cannot be shown must not stop the events behind it.
  }
}

/** Tells the user why what they typed or pasted did not reach the program. */
export type NativeInputErrorHandler = (
  sessionId: string,
  message: string,
) => void;

let inputErrorHandler: NativeInputErrorHandler | null = null;

/**
 * Names what tells the user that input for a native terminal was lost. While
 * the PTY takes nothing it is called once, and again only when input has got
 * through in between. Null takes it away again.
 */
export function setNativeInputErrorHandler(
  handler: NativeInputErrorHandler | null,
): void {
  inputErrorHandler = handler;
}

/**
 * The one place the loss of input is passed on to be shown. While nothing is
 * named to show it, it goes to the log.
 */
function noteNativeInputError(sessionId: string, message: string): void {
  if (!inputErrorHandler) {
    console.warn("[tethra:metal] terminal input was lost", message);
    return;
  }
  try {
    inputErrorHandler(sessionId, message);
  } catch {
    // A message that cannot be shown must not stop the events behind it.
  }
}

/** The settings of the native engine that are not about its look. */
export interface NativeMetalSafetyPrefs {
  /** Ask before several lines go to a shell that would run each as it arrives. */
  confirmMultilinePaste: boolean;
  /** What programs may do with the clipboard through OSC 52. */
  osc52: NativeOsc52Policy;
}

/** The colours of a terminal as the native engine takes them, "#rrggbb" each. */
export type NativeTerminalPalette = Omit<TerminalPalette, "themeId" | "appearance">;

/** What the native engine is told of the font beside its family and size. */
export interface NativeFontConfig {
  /** A second family, for signs the first lacks. Empty for none. */
  fontFallback: string;
  fontWeight: number;
  fontWeightBold: number;
}

/** What the native engine is configured with. */
export type NativeMetalConfig = NativeTerminalConfig &
  NativeMetalSafetyPrefs &
  NativeFontConfig & { palette: NativeTerminalPalette };

type StoredSafetyPrefs = { [K in keyof NativeMetalSafetyPrefs]?: unknown };

let safetyPrefsSource: (() => StoredSafetyPrefs) | null = null;

/**
 * Names where the paste and clipboard settings are read from. Call
 * `applyNativeMetalPrefs` when one of them changes.
 */
export function setNativeMetalSafetyPrefsSource(
  source: (() => StoredSafetyPrefs) | null,
): void {
  safetyPrefsSource = source;
}

/** Settings as stored, made into settings the engine can be given. */
export function normalizeNativeMetalSafetyPrefs(
  stored: StoredSafetyPrefs,
): NativeMetalSafetyPrefs {
  return {
    // Asking is the safe side: only a stored false switches it off.
    confirmMultilinePaste: stored.confirmMultilinePaste !== false,
    // Programs may write the clipboard and not read it, unless the setting
    // names one of the other two.
    osc52:
      stored.osc52 === "off" || stored.osc52 === "readWrite"
        ? stored.osc52
        : "write",
  };
}

/**
 * The paste and clipboard settings of the terminal. They are read here and
 * nowhere else; while no source is named they have their defaults.
 */
function nativeMetalSafetyPrefs(): NativeMetalSafetyPrefs {
  let stored: StoredSafetyPrefs = {};
  try {
    stored = safetyPrefsSource?.() ?? {};
  } catch {
    stored = {};
  }
  return normalizeNativeMetalSafetyPrefs(stored);
}

/** Probe macOS Metal GPU availability once at startup. */
export function initNativeMetalSupport(): Promise<boolean> {
  if (!metalProbePromise) {
    metalProbePromise = nativeTerminalAvailable()
      .then((ok) => {
        metalAvailable = ok;
        if (ok) {
          ensureGlobalEventListener();
          ensurePortalOcclusionObserver();
          // Open terminals are drawn in the new theme at once, and one that is
          // being opened now starts with it.
          onPaletteChange(() => applyNativeMetalPrefs());
          // The rest of the font reaches them with applyTerminalPrefs.
          subscribePref(["fontFallback", "fontWeight", "fontWeightBold"], () =>
            applyNativeMetalPrefs(),
          );
        }
        return ok;
      })
      .catch(() => {
        metalAvailable = false;
        return false;
      });
  }
  return metalProbePromise;
}

export function isNativeMetalAvailable(): boolean {
  return metalAvailable;
}

/** Why a new tab gets the engine it gets. */
export type EngineReason = "ok" | "blocks-on" | "unavailable" | "pref-xterm";

/** The engine a new tab uses, and the reason for it. */
export interface EngineResolution {
  engine: "native-metal" | "xterm";
  reason: EngineReason;
}

/**
 * The engine a newly opened tab uses, and why. The decision is made here and
 * nowhere else, so whatever the app says about the engine can be read from
 * the same answer that opens the tab.
 *
 * In this order: a machine without the native engine uses xterm.js; so does a
 * user who chose xterm.js; and so does everyone while the command bar and
 * block headers are on, because the native engine has neither. That holds
 * even when the preference names the native engine. Otherwise new tabs are
 * native.
 *
 * Called without arguments it reads the stored preferences and what this
 * machine can do.
 */
export function resolveTerminalEngine(
  pref: TerminalEnginePref = getTerminalEnginePref(),
  blocksOn: boolean = getTerminalBlocksUi(),
  available: boolean = metalAvailable,
): EngineResolution {
  if (!available) return { engine: "xterm", reason: "unavailable" };
  if (pref === "xterm") return { engine: "xterm", reason: "pref-xterm" };
  if (blocksOn) return { engine: "xterm", reason: "blocks-on" };
  return { engine: "native-metal", reason: "ok" };
}

/** True when newly opened sessions use the native macOS Metal GPU engine. */
export function shouldUseNativeMetal(): boolean {
  return resolveTerminalEngine().engine === "native-metal";
}

export function isNativeMetalSession(sessionId: string): boolean {
  return nativeSessions.has(sessionId);
}

/**
 * True when a native Metal NSView in THIS window has the keyboard.
 *
 * The page cannot tell: in WebKit `document.hasFocus()` is false while a
 * native view beside the web view has the keyboard, also in the window the
 * user is working in. The view itself says when it gains the keyboard and
 * when it loses it, be it to another view or because its window did.
 */
export function isNativeMetalFocusedInWindow(): boolean {
  return (
    focusedNativeSessionId !== null &&
    nativeSessions.has(focusedNativeSessionId)
  );
}

/** `palette` as the native engine takes it. */
export function nativePalette(palette: TerminalPalette): NativeTerminalPalette {
  const { themeId: _themeId, appearance: _appearance, ...colours } = palette;
  return colours;
}

export function currentNativeTerminalConfig(): NativeMetalConfig {
  const font = currentTerminalFont();
  return {
    ...nativeMetalSafetyPrefs(),
    fontFamily: font.name,
    fontFallback: font.fallback,
    fontWeight: font.weight,
    fontWeightBold: font.boldWeight,
    fontSize: font.size,
    lineHeight: font.lineHeight,
    cursorStyle: getTerminalCursorStyle(),
    cursorBlink: getTerminalCursorBlink(),
    scrollback: getTerminalScrollback(),
    copyOnSelect: getTerminalCopyOnSelect(),
    palette: nativePalette(currentPalette()),
  };
}

export function bindNativeGlobalHandlers(handlers: NativeGlobalHandlers): void {
  globalHandlers = handlers;
  if (metalAvailable) {
    ensureGlobalEventListener();
    ensurePortalOcclusionObserver();
  }
}

export function registerNativeMetalSession(
  sessionId: string,
  callbacks: TerminalEngineCallbacks,
): void {
  const existing = nativeSessions.get(sessionId);
  if (existing) {
    existing.callbacks = callbacks;
    return;
  }
  const rec: NativeSessionRecord = {
    callbacks,
    visible: false,
    topInsetPx: 0,
    attached: false,
  };
  nativeSessions.set(sessionId, rec);
  startNotices(sessionId, rec);
  ensureGlobalEventListener();
  ensurePortalOcclusionObserver();
}

/**
 * Gives a terminal an empty list of notices. What is said of one that has none
 * is dropped.
 */
function startNotices(sessionId: string, rec: NativeSessionRecord): void {
  installNotices({
    sessionId,
    onDispose: (notices) => {
      rec.endNotices = () => notices.dispose();
    },
  });
}

export function attachNativeMetalSession(
  sessionId: string,
  container: HTMLElement,
  visible: boolean,
  topInsetPx = 0,
): void {
  const rec = nativeSessions.get(sessionId);
  if (!rec) return;
  rec.container = container;
  rec.visible = visible;
  rec.topInsetPx = topInsetPx;
  const rect = measureRect(container, topInsetPx);
  rec.attached = true;
  void nativeTerminalAttach(sessionId, rect, visible)
    .then(([cols, rows]) => {
      if (cols >= 2 && rows >= 1) {
        noteFitted(rec, cols, rows);
        rec.callbacks.onResize(cols, rows);
      }
    })
    .catch((err) => {
      console.warn("[tethra:metal] attach failed", err);
    });
}

function noteFitted(rec: NativeSessionRecord, cols: number, rows: number): void {
  if (!rec.container || !rec.visible) return;
  const { width, height } = measureRect(rec.container, rec.topInsetPx);
  rec.fitted = { width, height, cols, rows };
  // At most a little larger than a cell is: it has its share of the rest.
  const cell = { width: (width - MARGIN.width) / cols, height: (height - MARGIN.height) / rows };
  keepCell("native", { cell, margin: MARGIN });
}

/** What the engine keeps free around its cells: crates/terminal-metal/src/geometry.rs. */
const MARGIN: Box = { width: 2 * 10, height: 2 * 8 };

/**
 * The size that a native terminal will have in `container`, or a little less,
 * asked before there is one. Null when no other one has told.
 */
export function nativeCellsIn(container: HTMLElement): Cells | null {
  const room = measureRect(container, 0);
  for (const { fitted } of nativeSessions.values()) {
    if (fitted) return cellsLike(room, MARGIN, fitted);
  }
  return cellsByMemory("native", room);
}

/** What a frame sync sends to the native side. */
export type NativeFrameStep = "attach" | "frame" | "hide";

/**
 * Decides what a frame sync does with the rectangle it measured.
 *
 * A hidden pane that measures nothing is not laid out: its element has left
 * the page or is not displayed. Its view is hidden and keeps the frame, the
 * grid and the scrollback it has, because an empty rectangle is not a size a
 * terminal can be fitted to. A visible pane always sends its frame, so the
 * native view never stays over what is beside a pane that shrank.
 */
export function nativeFrameStep(
  attached: boolean,
  visible: boolean,
  rect: NativeTerminalRect,
): NativeFrameStep {
  if (!attached) return "attach";
  if (!visible && !(rect.width > 0 && rect.height > 0)) return "hide";
  return "frame";
}

export function syncNativeMetalFrame(
  sessionId: string,
  container?: HTMLElement | null,
  visible?: boolean,
  topInsetPx?: number,
): void {
  const rec = nativeSessions.get(sessionId);
  if (!rec) return;
  if (container) rec.container = container;
  if (typeof visible === "boolean") rec.visible = visible;
  if (typeof topInsetPx === "number") rec.topInsetPx = topInsetPx;
  if (!rec.container) return;

  const rect = measureRect(rec.container, rec.topInsetPx);
  switch (nativeFrameStep(rec.attached, rec.visible, rect)) {
    case "attach":
      rec.attached = true;
      void nativeTerminalAttach(sessionId, rect, rec.visible).catch(
        () => undefined,
      );
      return;
    case "hide":
      void nativeTerminalSetVisible(sessionId, false).catch(() => undefined);
      return;
    case "frame":
      void nativeTerminalSetFrame(sessionId, rect, rec.visible).catch(
        () => undefined,
      );
      return;
  }
}

/**
 * Hides a session's native view without measuring anything. This is what a
 * pane does when it leaves the page: by then its element is detached and
 * measures 0 x 0, which is not a frame. The view keeps its frame, its grid
 * and its scrollback until the pane is attached again.
 */
export function hideNativeMetalSession(sessionId: string): void {
  const rec = nativeSessions.get(sessionId);
  if (!rec) return;
  rec.visible = false;
  if (!rec.attached) return;
  void nativeTerminalSetVisible(sessionId, false).catch(() => undefined);
}

export function focusNativeMetalSession(sessionId: string): void {
  if (!nativeSessions.has(sessionId)) return;
  if (lastSentHidden) return;
  void nativeTerminalFocus(sessionId).catch(() => undefined);
}

/**
 * Tells the native engine the settings as they are now. Every change of one
 * that `currentNativeTerminalConfig` reads has to come through here: from the
 * first call on, a new terminal gets what was told last and not what it was
 * opened with, which is out of date when its host took long to answer.
 */
export function applyNativeMetalPrefs(): void {
  if (!metalAvailable) return;
  void nativeTerminalUpdateConfig(currentNativeTerminalConfig()).catch(
    () => undefined,
  );
}

/**
 * How often one paste is put to the user. A second question is for a reason
 * that turned up while they read the first: the terminal may run something
 * else by then.
 */
const PASTE_QUESTIONS_MAX = 3;

/**
 * Pastes `text`, or the clipboard when there is none, into a native terminal.
 * The engine cleans the text and decides whether the user has to agree; when
 * they do not agree nothing is written, and the answer is the held paste.
 *
 * `agreedTo` is for a caller who has shown the user this very text and has
 * had their yes: they are not asked for those reasons again.
 *
 * Whoever sends an Enter after the text sends it only once the answer is
 * `sent`: by then the PTY has taken the text, and the Enter lands behind it
 * whichever way it goes. When the PTY did not take it the promise rejects.
 */
export async function pasteNativeMetalText(
  sessionId: string,
  text?: string,
  agreedTo: readonly NativePasteReason[] = [],
): Promise<NativePasteOutcome> {
  if (!nativeSessions.has(sessionId)) return { kind: "noSession" };
  // Without a text the engine pastes the clipboard, and it takes an empty one
  // for none. Whoever hands over an empty text did not ask for that.
  if (text === "") return { kind: "empty" };
  // What is on the clipboard nobody has seen yet, so nobody agreed to it.
  const agreed: NativePasteReason[] = text === undefined ? [] : [...agreedTo];
  let outcome = await nativeTerminalPasteChecked(sessionId, text ?? null, agreed);
  for (
    let asked = 0;
    outcome.kind === "needsConfirm" && asked < PASTE_QUESTIONS_MAX;
    asked++
  ) {
    const { text: cleaned, lines, bytes, removed, reasons } = outcome;
    const yes = await confirmNativePaste({
      sessionId,
      text: cleaned,
      lines,
      bytes,
      removed,
      reasons,
    });
    if (!yes) return outcome;
    for (const reason of reasons) {
      if (!agreed.includes(reason)) agreed.push(reason);
    }
    outcome = await nativeTerminalPasteChecked(sessionId, cleaned, agreed);
  }
  // The engine answers as soon as the paste has its place among the input.
  if (outcome.kind === "sent") await nativeTerminalInputWritten(sessionId);
  return outcome;
}

export function copyNativeMetalSelection(sessionId: string): Promise<boolean> {
  if (!nativeSessions.has(sessionId)) return Promise.resolve(false);
  return nativeTerminalCopySelection(sessionId).catch(() => false);
}

export function getNativeMetalSelection(sessionId: string): Promise<string> {
  if (!nativeSessions.has(sessionId)) return Promise.resolve("");
  return nativeTerminalGetSelection(sessionId).catch(() => "");
}

export function clearNativeMetalSession(sessionId: string): void {
  if (!nativeSessions.has(sessionId)) return;
  void nativeTerminalClear(sessionId).catch(() => undefined);
}

export function resetNativeMetalSession(sessionId: string): void {
  if (!nativeSessions.has(sessionId)) return;
  void nativeTerminalReset(sessionId).catch(() => undefined);
}

export function searchNativeMetalSession(
  sessionId: string,
  query: string,
  caseSensitive: boolean,
  forward: boolean,
): void {
  if (!nativeSessions.has(sessionId)) return;
  void nativeTerminalSearch(sessionId, query, caseSensitive, forward)
    .then((res) => {
      searchListeners.get(sessionId)?.forEach((fn) => {
        fn(res.total > 0 ? res.activeIndex : -1, res.total);
      });
    })
    .catch(() => undefined);
}

export function clearNativeMetalSearch(sessionId: string): void {
  if (!nativeSessions.has(sessionId)) return;
  void nativeTerminalClearSearch(sessionId).catch(() => undefined);
  searchListeners.get(sessionId)?.forEach((fn) => fn(-1, 0));
}

export function onNativeSearchResults(
  sessionId: string,
  handler: (index: number, count: number) => void,
): () => void {
  let set = searchListeners.get(sessionId);
  if (!set) {
    set = new Set();
    searchListeners.set(sessionId, set);
  }
  set.add(handler);
  return () => {
    set?.delete(handler);
    if (set?.size === 0) searchListeners.delete(sessionId);
  };
}

export function getNativeMetalCwd(sessionId: string): string | undefined {
  return nativeSessions.get(sessionId)?.cwd;
}

export function getNativeMetalGitBranch(sessionId: string): string | undefined {
  return nativeSessions.get(sessionId)?.gitBranch;
}

export function readNativeMetalRecentText(
  sessionId: string,
  maxLines = 120,
): Promise<string> {
  if (!nativeSessions.has(sessionId)) return Promise.resolve("");
  return nativeTerminalRecentText(sessionId, maxLines).catch(() => "");
}

export function disposeNativeMetalSession(sessionId: string): void {
  if (focusedNativeSessionId === sessionId) {
    focusedNativeSessionId = null;
  }
  const rec = nativeSessions.get(sessionId);
  if (!rec) return;
  nativeSessions.delete(sessionId);
  rec.endNotices?.();
  searchListeners.delete(sessionId);
  void nativeTerminalDispose(sessionId).catch(() => undefined);
}

export function disposeAllNativeMetalSessions(): void {
  for (const id of [...nativeSessions.keys()]) {
    disposeNativeMetalSession(id);
  }
}

/**
 * Hide/restore all native Metal NSViews when an app modal, launcher, settings
 * drawer, or command palette covers the workspace.
 */
export function setNativeOverlayOccluded(occluded: boolean): void {
  explicitOccluded = occluded;
  flushHiddenState();
}

function flushHiddenState(): void {
  const hidden = explicitOccluded || domPortalOccluded;
  if (hidden === lastSentHidden) return;
  lastSentHidden = hidden;
  if (!metalAvailable && nativeSessions.size === 0) return;
  void nativeTerminalSetAllHidden(hidden).catch(() => undefined);
}

function measureRect(
  container: HTMLElement,
  topInsetPx: number,
): NativeTerminalRect {
  const box = container.getBoundingClientRect();
  let { left, right, bottom } = box;
  let top = box.top + Math.max(0, topInsetPx);
  // The view lies over the page and hides what is under it. The line around
  // the focused pane of a split is drawn on the pane's outermost pixel, so
  // the view stays inside it.
  const pane = container.closest("[data-split-pane]");
  if (pane) {
    const edge = pane.getBoundingClientRect();
    left = Math.max(left, edge.left + 1);
    top = Math.max(top, edge.top + 1);
    right = Math.min(right, edge.right - 1);
    bottom = Math.min(bottom, edge.bottom - 1);
  }
  return {
    x: Math.max(0, left),
    y: Math.max(0, top),
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

/**
 * Takes up a paste that the view held back from its context menu. The user is
 * asked here, or told, and the engine reads the clipboard again itself.
 */
async function pasteFromContextMenu(sessionId: string): Promise<void> {
  try {
    const outcome = await pasteNativeMetalText(sessionId);
    if (outcome.kind === "tooLarge") {
      noteNativeInputError(sessionId, "the text on the clipboard is too large to paste");
    }
  } catch {
    // The engine says itself when input did not reach the PTY.
  }
}

/** Acts on one event from the native engine. */
export function handleNativeTerminalEvent(
  event: NativeTerminalUiEvent | NativeClipboardEvent | NativeInputErrorEvent,
): void {
  const rec = nativeSessions.get(event.sessionId);
  switch (event.kind) {
    case "focused":
      if (rec) {
        focusedNativeSessionId = event.sessionId;
        // Drop stale focus from any WKWebView <input> so Edit→Copy/Paste
        // routes cleanly to the focused Metal terminal.
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl && activeEl !== document.body) {
          activeEl.blur?.();
        }
        globalHandlers.onFocus?.(event.sessionId);
      }
      break;
    case "blurred":
      if (focusedNativeSessionId === event.sessionId) {
        focusedNativeSessionId = null;
      }
      break;
    case "resized":
      if (!rec) break;
      noteFitted(rec, event.cols, event.rows);
      rec.callbacks.onResize(event.cols, event.rows);
      break;
    case "cwd":
      if (rec) {
        rec.cwd = event.cwd;
        rec.callbacks.onCwd?.(event.cwd);
      }
      break;
    case "gitBranch":
      if (rec) {
        rec.gitBranch = event.branch;
        rec.callbacks.onGitBranch?.(event.branch);
      }
      break;
    case "renderFault":
      // The engine tries again when the pane or the font changes, and says so
      // each time it gives up. Once is enough.
      if (!rec || rec.faultSaid) break;
      rec.faultSaid = true;
      console.warn("[tethra:metal] a terminal is no longer drawn", event.sessionId);
      // The native view covers the page, so whatever was said before was never
      // seen. It is old, and would push this out of the room there is.
      startNotices(event.sessionId, rec);
      pushNotice({
        sessionId: event.sessionId,
        key: "render-fault",
        tone: "warning",
        text: "This terminal can no longer be drawn. Its program is still running. Resize the window to try again, or open a new tab.",
        ttlMs: 20_000,
      });
      break;
    case "action":
      // Every window hears every event, and an action works on the tab that
      // is in front: only the window that shows the session takes it up.
      if (!rec) break;
      if (event.action.kind === "paste") {
        void pasteFromContextMenu(event.sessionId);
        break;
      }
      globalHandlers.onAction?.(event.sessionId, event.action);
      break;
    case "clipboard":
      // Every window hears every event: the one that shows the session
      // tells the user.
      if (rec) noteNativeClipboardUse(event.sessionId, event.notice);
      break;
    case "inputError":
      if (rec) noteNativeInputError(event.sessionId, event.message);
      break;
  }
}

/**
 * The directory and the branch a native session's shell reports, from the
 * output pump, which reads them for every session and tells every window.
 * The engine says the same for each mark the pump hands on to it.
 */
function notePlaceFromPump(sessionId: string, event: TerminalEvent): void {
  if (event.kind === "cwd") {
    handleNativeTerminalEvent({ kind: "cwd", sessionId, cwd: event.path });
  } else if (event.kind === "branch") {
    // Outside a repository there is no name, and no label to show.
    const branch = event.name ?? "";
    handleNativeTerminalEvent({ kind: "gitBranch", sessionId, branch });
  }
}

function ensureGlobalEventListener(): void {
  if (eventListenerWired) return;
  eventListenerWired = true;
  void onNativeTerminalEvent(handleNativeTerminalEvent).catch(() => {
    eventListenerWired = false;
  });
  void onTerminalEvent(notePlaceFromPump).catch(() => undefined);
}

// Exclude tooltips (`[data-radix-popper-content-wrapper]` + `[role="tooltip"]`)
// so hovering sidebar/titlebar buttons never blinks the Metal terminal.
const PORTAL_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [cmdk-dialog]';

function ensurePortalOcclusionObserver(): void {
  if (portalObserverStarted || typeof document === "undefined") return;
  portalObserverStarted = true;
  const check = () => {
    const hasPortal = document.querySelector(PORTAL_SELECTOR) !== null;
    if (hasPortal !== domPortalOccluded) {
      domPortalOccluded = hasPortal;
      flushHiddenState();
    }
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-state", "open", "aria-hidden"],
  });
  check();
}
