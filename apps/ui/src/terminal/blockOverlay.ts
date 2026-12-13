import type { Terminal } from "@xterm/xterm";
import { getPref, getTerminalBlocksUi, subscribePref } from "../lib/prefs";
import { blockEntry, chosenBlocks, getBlockChromeView, rowsAreTaken, sessionFullScreen, startedSince, type BlockChromeEntry } from "./blocks";
import { getHoveredLink } from "./links";
import { findMarksIn } from "./registry";
import { createBlockLayer, type BlockLayer } from "./blockChrome";
import { pressBlockKey, pressFocusedButton, type BlockKeyPlace } from "./blockKeys";
import { createEndButton, type EndButton } from "./endButton";
import { focusSessionInput, isUnclaimedKey } from "./input/focus";
import "./blocks.css";

// Which terminal has which overlay, and when an overlay is drawn. What it
// draws is in blockChrome.ts.

interface OverlayHost {
  sessionId: string;
  root: HTMLElement;
  terminal: Terminal;
  layer: BlockLayer;
  end: EndButton;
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

const onMac = (): boolean => /mac/i.test(navigator.platform || navigator.userAgent);

function keyPlace(host: OverlayHost, at: BlockKeyPlace["at"]): BlockKeyPlace {
  const box = document.activeElement;
  const inBox = box instanceof HTMLTextAreaElement && box.selectionStart !== box.selectionEnd;
  // Beside the terminal, like the answer of Assist.
  const onPage = window.getSelection()?.isCollapsed === false;
  return {
    sessionId: host.sessionId,
    surface: host.layer,
    at,
    mac: onMac(),
    selection: host.terminal.hasSelection() || inBox || onPage,
  };
}

subscribePref(["blockStickyHeader", "outputPlace"], () => {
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
      fullScreen: () => rowsAreTaken(sessionId),
      programDraws: () => sessionFullScreen(sessionId),
      marks: (first, last) => findMarksIn(sessionId, first, last),
      linkAtPointer: () => getHoveredLink(sessionId) !== undefined,
      request: () => requestSync(host),
      sticky: () => getPref("blockStickyHeader"),
      leave: () => focusSessionInput(sessionId),
      atBox: () => getTerminalBlocksUi() && getPref("outputPlace") === "box",
    }),
    end: createEndButton({
      surface: root.parentElement ?? root,
      terminal,
      go() {
        terminal.scrollToBottom();
        focusSessionInput(sessionId);
      },
      newest: () => startedSince(sessionId).newest,
      startedSince: (number) => startedSince(sessionId, number).commands,
      mac: onMac(),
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
    // The ground of a failed command goes while its text is selected.
    terminal.onSelectionChange(moved),
    terminal.buffer.onBufferChange(changed),
  );
  hosts.set(sessionId, host);
  scheduleBlockOverlaySync(sessionId);
}

/**
 * The window of the session's terminal, or the prompt box over its foot, has
 * another height: the rows stand where they belong before the page is drawn.
 * `covered`: pixels of the terminal that the box stands over.
 */
export function placeTerminalRows(sessionId: string, covered?: number): void {
  hosts.get(sessionId)?.layer.place(covered);
}

/** The command whose rows are at a height of the window. Without one, for the
 * keyboard: the chosen one, else the newest that has ended or runs. */
export function blockForMenu(sessionId: string, y?: number): BlockChromeEntry | null {
  const host = hosts.get(sessionId);
  if (!host || !getTerminalBlocksUi()) return null;
  if (y !== undefined) return host.layer.blockAt(y);
  const chosen = chosenBlocks(sessionId);
  if (chosen) return blockEntry(sessionId, chosen.focus);
  const { buffer, rows } = host.terminal;
  const { viewportY } = buffer.active;
  const all = getBlockChromeView(sessionId, viewportY, viewportY + rows - 1)?.blocks ?? [];
  return all.filter(({ entry, endLine }) => entry === "command" && endLine >= 0).at(-1) ?? null;
}

/** Draws the overlay now, when the terminal has just drawn its rows. */
export function syncBlockOverlayNow(sessionId: string): void {
  const host = hosts.get(sessionId);
  if (!host) return;
  if (host.frame !== null) window.cancelAnimationFrame(host.frame);
  host.frame = null;
  host.layer.forget();
  syncBlockOverlay(host);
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
    host.end.show(host.layer.endInView());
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
  host.end.show(host.layer.endInView());
}

export function disposeBlockOverlay(sessionId: string): void {
  const host = hosts.get(sessionId);
  if (!host) return;
  if (host.frame !== null) window.cancelAnimationFrame(host.frame);
  for (const disposable of host.disposables) disposable.dispose();
  host.end.dispose();
  host.layer.dispose();
  hosts.delete(sessionId);
  if (lastUsed === host) lastUsed = null;
}
