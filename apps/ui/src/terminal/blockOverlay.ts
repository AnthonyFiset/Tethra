import type { Terminal } from "@xterm/xterm";
import { getPref, getTerminalBlocksUi, subscribePref } from "../lib/prefs";
import { getBlockChromeView, sessionFullScreen } from "./blocks";
import { createBlockLayer, type BlockLayer } from "./blockChrome";
import { pressBlockKey, pressFocusedButton, type BlockKeyPlace } from "./blockKeys";
import { focusSessionInput, isUnclaimedKey } from "./input/focus";
import "./blocks.css";

// Which terminal has which overlay, and when an overlay is drawn. What it
// draws is in blockChrome.ts.

interface OverlayHost {
  sessionId: string;
  root: HTMLElement;
  terminal: Terminal;
  layer: BlockLayer;
  disposables: { dispose(): void }[];
  /** The frame that was asked for and has not come yet. */
  frame: number | null;
}

const hosts = new Map<string, OverlayHost>();

// When this module loads, so that it comes before the prompt box's listener.
window.addEventListener("keydown", onKeyDown, true);
// A key that lands on nothing: what else is in the page has had it by then.
window.addEventListener("keydown", onStrayKeyDown);
document.addEventListener("focusin", (event) => {
  lastUsed = keyboardIn(event.target)?.host ?? lastUsed;
});

/** The terminal that the keyboard was last in. */
let lastUsed: OverlayHost | null = null;

function onKeyDown(event: KeyboardEvent): void {
  const found = keyboardIn(event.target);
  // The key is not for a session the user does not look at.
  if (found?.host.layer.letGoUnseen()) return;
  pressFocusedButton(event);
  if (event.defaultPrevented) return;
  if (found) pressBlockKey(event, keyPlace(found.host, found.at));
}

function onStrayKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || !isUnclaimedKey(event)) return;
  const shown = [...hosts.values()].filter((host) => host.layer.seen());
  const host = lastUsed && shown.includes(lastUsed) ? lastUsed : shown.length === 1 ? shown[0] : null;
  if (host) pressBlockKey(event, keyPlace(host, "prompt"));
}

/** Which terminal's, and what of it, has the keyboard when it is on `target`:
 * its list of blocks, a button there, or its text or prompt box. null:
 * something the blocks have nothing to do with, like the field of Find. */
function keyboardIn(
  target: EventTarget | null,
): { host: OverlayHost; at: BlockKeyPlace["at"] } | null {
  if (!(target instanceof HTMLElement)) return null;
  const inside = target.closest<HTMLElement>(ROOT);
  const typing = target.matches(".xterm-helper-textarea, [data-tethra-prompt-input]");
  if (!inside && !typing) return null;
  // A pane has one overlay, and its terminal and its prompt box beside it.
  let root = inside;
  for (let el = target.parentElement; el && !root; el = el.parentElement) {
    root = el.querySelector<HTMLElement>(ROOT);
  }
  const host = [...hosts.values()].find((one) => one.root === root);
  if (!host) return null;
  if (!inside) return { host, at: "prompt" };
  return { host, at: target.matches(".tethra-block-list") ? "list" : "tools" };
}
const ROOT = ".tethra-block-overlay-root";

function keyPlace(host: OverlayHost, at: BlockKeyPlace["at"]): BlockKeyPlace {
  const box = document.activeElement;
  const inBox = box instanceof HTMLTextAreaElement && box.selectionStart !== box.selectionEnd;
  // Beside the terminal, like the answer of Assist.
  const onPage = window.getSelection()?.isCollapsed === false;
  return {
    sessionId: host.sessionId,
    surface: host.layer,
    at,
    mac: /mac/i.test(navigator.platform || navigator.userAgent),
    selection: host.terminal.hasSelection() || inBox || onPage,
  };
}

subscribePref("blockStickyHeader", () => {
  for (const host of hosts.values()) requestSync(host);
});

/**
 * Puts the overlay of a session's terminal into `root`, or takes it away.
 * The same root and terminal again change nothing: the view says so every time
 * it is shown, and a button of the overlay may have the focus.
 */
export function setBlockOverlayHost(
  sessionId: string,
  root: HTMLElement | null,
  terminal: Terminal | null,
): void {
  const current = hosts.get(sessionId);
  if (current && current.root === root && current.terminal === terminal) {
    scheduleBlockOverlaySync(sessionId);
    return;
  }
  disposeBlockOverlay(sessionId);
  if (!root || !terminal) return;

  const host: OverlayHost = {
    sessionId,
    root,
    terminal,
    layer: createBlockLayer({
      root,
      terminal,
      snapshot: (first, last) => getBlockChromeView(sessionId, first, last),
      fullScreen: () => sessionFullScreen(sessionId),
      request: () => requestSync(host),
      sticky: () => getPref("blockStickyHeader"),
      leave: () => focusSessionInput(sessionId),
    }),
    disposables: [],
    frame: null,
  };
  const moved = (): void => requestSync(host);
  const changed = (): void => scheduleBlockOverlaySync(sessionId);
  host.disposables.push(
    terminal.onScroll(moved),
    terminal.onRender(moved),
    terminal.onWriteParsed(changed),
    terminal.onResize(changed),
    terminal.buffer.onBufferChange(changed),
  );
  hosts.set(sessionId, host);
  scheduleBlockOverlaySync(sessionId);
}

/** The session's blocks, or what its terminal shows, may have changed: the
 * overlay is drawn again in the next frame, before that frame is painted. */
export function scheduleBlockOverlaySync(sessionId: string): void {
  const host = hosts.get(sessionId);
  if (!host) return;
  host.layer.forget();
  requestSync(host);
}

function requestSync(host: OverlayHost): void {
  if (!getTerminalBlocksUi()) {
    host.layer.clear();
    return;
  }
  if (host.frame !== null) return;
  host.frame = window.requestAnimationFrame(() => {
    host.frame = null;
    syncBlockOverlay(host);
  });
}

function syncBlockOverlay(host: OverlayHost): void {
  if (getTerminalBlocksUi()) host.layer.draw();
  else host.layer.clear();
}

export function disposeBlockOverlay(sessionId: string): void {
  const host = hosts.get(sessionId);
  if (!host) return;
  if (host.frame !== null) window.cancelAnimationFrame(host.frame);
  for (const disposable of host.disposables) disposable.dispose();
  host.layer.dispose();
  hosts.delete(sessionId);
  if (lastUsed === host) lastUsed = null;
}
