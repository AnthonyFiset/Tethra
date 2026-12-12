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
  nativeTerminalPaste,
  nativeTerminalRecentText,
  nativeTerminalReset,
  nativeTerminalSearch,
  nativeTerminalSetAllHidden,
  nativeTerminalSetFrame,
  nativeTerminalSetVisible,
  nativeTerminalUpdateConfig,
  onNativeTerminalEvent,
  type NativeTerminalAction,
  type NativeTerminalConfig,
  type NativeTerminalRect,
  type NativeTerminalUiEvent,
} from "../lib/ipc";
import {
  getTerminalBlocksUi,
  getTerminalCopyOnSelect,
  getTerminalCursorBlink,
  getTerminalCursorStyle,
  getTerminalEnginePref,
  getTerminalFontFamily,
  getTerminalFontSize,
  getTerminalLineHeight,
  getTerminalScrollback,
  type TerminalEnginePref,
} from "../lib/prefs";
import type { TerminalEngineCallbacks } from "./engine";

interface NativeSessionRecord {
  callbacks: TerminalEngineCallbacks;
  container?: HTMLElement;
  visible: boolean;
  topInsetPx: number;
  attached: boolean;
  cwd?: string;
  gitBranch?: string;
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

/** Probe macOS Metal GPU availability once at startup. */
export function initNativeMetalSupport(): Promise<boolean> {
  if (!metalProbePromise) {
    metalProbePromise = nativeTerminalAvailable()
      .then((ok) => {
        metalAvailable = ok;
        if (ok) {
          ensureGlobalEventListener();
          ensurePortalOcclusionObserver();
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

/** True when a native Metal NSView in THIS window currently holds keyboard focus. */
export function isNativeMetalFocusedInWindow(): boolean {
  return (
    focusedNativeSessionId !== null &&
    nativeSessions.has(focusedNativeSessionId)
  );
}

export function currentNativeTerminalConfig(): NativeTerminalConfig {
  const family = getTerminalFontFamily().replace(/\s+Variable$/i, "").trim();
  return {
    fontFamily: family || "JetBrains Mono",
    fontSize: getTerminalFontSize(),
    lineHeight: getTerminalLineHeight(),
    cursorStyle: getTerminalCursorStyle(),
    cursorBlink: getTerminalCursorBlink(),
    scrollback: getTerminalScrollback(),
    copyOnSelect: getTerminalCopyOnSelect(),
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
  nativeSessions.set(sessionId, {
    callbacks,
    visible: false,
    topInsetPx: 0,
    attached: false,
  });
  ensureGlobalEventListener();
  ensurePortalOcclusionObserver();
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
        rec.callbacks.onResize(cols, rows);
      }
    })
    .catch((err) => {
      console.warn("[tethra:metal] attach failed", err);
    });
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

export function applyNativeMetalPrefs(): void {
  if (!metalAvailable) return;
  void nativeTerminalUpdateConfig(currentNativeTerminalConfig()).catch(
    () => undefined,
  );
}

export async function pasteNativeMetalText(
  sessionId: string,
  text?: string,
): Promise<void> {
  if (!nativeSessions.has(sessionId)) return;
  await nativeTerminalPaste(sessionId, text);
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
  if (!nativeSessions.delete(sessionId)) return;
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

function ensureGlobalEventListener(): void {
  if (eventListenerWired) return;
  eventListenerWired = true;
  void onNativeTerminalEvent((event: NativeTerminalUiEvent) => {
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
        rec?.callbacks.onResize(event.cols, event.rows);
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
      case "action":
        globalHandlers.onAction?.(event.sessionId, event.action);
        break;
    }
  }).catch(() => {
    eventListenerWired = false;
  });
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
