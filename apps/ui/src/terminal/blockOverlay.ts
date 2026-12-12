import type { Terminal } from "@xterm/xterm";
import { getPref, getTerminalBlocksUi, subscribePref } from "../lib/prefs";
import { getBlockChromeView, sessionFullScreen } from "./blocks";
import { createBlockLayer, type BlockLayer } from "./blockChrome";
import { pressFocusedButton } from "./blockKeys";
import "./blocks.css";

// Which terminal has which overlay, and when an overlay is drawn. What it
// draws is in blockChrome.ts.

interface OverlayHost {
  root: HTMLElement;
  terminal: Terminal;
  layer: BlockLayer;
  disposables: { dispose(): void }[];
  /** The frame that was asked for and has not come yet. */
  frame: number | null;
}

const hosts = new Map<string, OverlayHost>();

// When this module loads, so that it comes before the prompt box's listener.
window.addEventListener("keydown", pressFocusedButton, true);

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
    root,
    terminal,
    layer: createBlockLayer({
      root,
      terminal,
      snapshot: (first, last) => getBlockChromeView(sessionId, first, last),
      fullScreen: () => sessionFullScreen(sessionId),
      request: () => requestSync(host),
      sticky: () => getPref("blockStickyHeader"),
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
}
