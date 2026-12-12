/** Bridge imperative block chrome → React Radix menu (viewport collision),
 * and the one place a block action is carried out. */

import { writeClipboardText } from "../lib/ipc";
import type { BlockActionId } from "./blockModel";
import { rerunBlock, type BlockChromeEntry, type BlockChromeSnapshot } from "./blocks";
import { armShellInjectGate } from "./inject";

export type BlockMenuRequest = {
  anchorX: number;
  anchorY: number;
  /** Which edge of the menu meets the anchor: "start" opens it to the right
   * of the anchor, "end" (the default) to the left. */
  align?: "start" | "end";
  block: BlockChromeEntry;
  snapshot: BlockChromeSnapshot;
  /** Gives the keyboard focus back to the button the menu was opened from. */
  returnFocus?: () => void;
  /** The menu is gone and the focus was given back, or the menu of another
   * block took its place. */
  onClosed?: () => void;
};

type Listener = (request: BlockMenuRequest | null) => void;

let listener: Listener | null = null;
/** The request whose menu is open. */
let open: BlockMenuRequest | null = null;

export function setBlockMenuListener(next: Listener | null): void {
  listener = next;
  if (!next) blockMenuClosed();
}

/** Opens the menu for a block. Returns whether there is anything to show it. */
export function requestBlockMenu(request: BlockMenuRequest): boolean {
  if (!listener) return false;
  const before = open;
  open = request;
  listener(request);
  before?.onClosed?.();
  return true;
}

export function dismissBlockMenu(): void {
  listener?.(null);
}

/** What shows the menu says here that it is gone, after it gave the focus back. */
export function blockMenuClosed(): void {
  const closed = open;
  open = null;
  closed?.onClosed?.();
}

/**
 * Carries out a block action for a button or a menu item. Returns false when
 * nothing was done. Whether a command may be inserted at the prompt is not
 * decided here: the model decides (`rerunBlock`), from its own state, so a
 * stale button cannot insert anything.
 */
export function runBlockAction(
  id: BlockActionId,
  block: BlockChromeEntry,
  snapshot: BlockChromeSnapshot,
): boolean {
  switch (id) {
    case "copyCommand":
      if (block.commandText === "") return false;
      void writeClipboardText(block.commandText);
      return true;
    case "copyOutput":
      if (block.outputText === "") return false;
      void writeClipboardText(block.outputText);
      return true;
    case "shareBlock":
      if (block.commandText === "") return false;
      void writeClipboardText(
        [block.commandText, block.outputText].filter(Boolean).join("\n\n"),
      );
      return true;
    case "rerun":
      if (block.rerunBlocked !== null) return false;
      armShellInjectGate();
      return rerunBlock(snapshot.sessionId, block.id);
    default:
      return false;
  }
}
