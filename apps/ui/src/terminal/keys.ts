/**
 * The keyboard: what Tethra does with a key before xterm sees it, and the
 * chords that work wherever the keyboard is in the window.
 */

import type { FeatureContext } from "./features";
import { stopPasteInFlight } from "./paste";
import { keyAction, zoomStep } from "./pure/keyTable";
import { zoomTerminal } from "./zoom";

function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac/i.test(navigator.platform || navigator.userAgent);
}

/** Handle the keys of one terminal. */
export function installKeys(ctx: FeatureContext): void {
  const { sessionId, terminal, lane } = ctx;

  // Called for every keydown, keypress and keyup. False keeps the event from
  // xterm; the page's own handlers still get it unless it is prevented.
  terminal.attachCustomKeyEventHandler((event) => {
    // While a large paste is going out, Esc stops it. The key is then not
    // the program's to see: it would arrive in the middle of the pasted text.
    if (
      event.key === "Escape" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      stopPasteInFlight(sessionId)
    ) {
      event.preventDefault();
      return false;
    }

    const action = keyAction(event, isMac());
    if (action.kind === "terminal") return true;
    if (action.kind === "send" && event.type === "keydown") {
      event.preventDefault();
      ctx.afterInput();
      lane.user(action.data);
    }
    return false;
  });
}

/**
 * The zoom keys, wherever the keyboard is: in the terminal, in the prompt box
 * or in a dialog. Seen before anything in the page, and then nobody else's.
 */
export function handleGlobalTerminalShortcut(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing) return;
  const step = zoomStep(event, isMac());
  if (step === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  zoomTerminal(step);
}

/** Listen to the whole window. Returns how to stop. */
function watchWindow(): () => void {
  window.addEventListener("keydown", handleGlobalTerminalShortcut, true);
  return () => window.removeEventListener("keydown", handleGlobalTerminalShortcut, true);
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  const unwatch = watchWindow();
  // Vite loads a changed module next to the old one; one of them may listen.
  import.meta.hot?.dispose(unwatch);
}
