/**
 * The size of the terminals' text, in steps. The zoom keys, the app's menu and
 * a native view all ask here, so that they agree on what one step is.
 */

import { adjustFontSize } from "../lib/prefs";
import { isNativeMetalFocusedInWindow } from "./nativeMetal";
import type { ZoomStep } from "./pure/keyTable";

/**
 * One press can arrive twice: as a key, and as the menu command that has the
 * same shortcut. A key that is held never repeats as fast as this.
 */
const SAME_PRESS_MS = 8;

let last: { step: ZoomStep; at: number } | undefined;

/** Make the text one step larger or smaller, or set it back to the standard size. */
export function zoomTerminal(step: ZoomStep): void {
  // A menu command reaches every window of the app, and there is one size for
  // all of them: only the window in use may change it.
  if (!document.hasFocus() && !isNativeMetalFocusedInWindow()) return;
  const now = Date.now();
  const since = last?.step === step ? now - last.at : Number.POSITIVE_INFINITY;
  if (since >= 0 && since < SAME_PRESS_MS) return;
  last = { step, at: now };
  adjustFontSize(step === 0 ? "reset" : step);
}
