/** Bridge imperative block chrome → React Radix menu (viewport collision),
 * and the one place a block action is carried out. */

import { writeClipboardText } from "../lib/ipc";
import { copiedText, copiedTexts, severalActions, type BlockActionId, type BlockActions } from "./blockModel";
import {
  blockEntry,
  chosenBlocks,
  getBlockChromeSnapshot,
  getBlocksText,
  getBlockText,
  rerunBlock,
  type BlockChromeEntry,
  type BlockChromeSnapshot,
  type BlockText,
} from "./blocks";
import { rowsSettled } from "./missingRows";
import { pushNotice, type NoticeInput } from "./notices";

export type BlockMenuRequest = {
  anchorX: number;
  anchorY: number;
  /** Which edge of the menu meets the anchor: "start" opens it to the right
   * of the anchor, "end" (the default) to the left. */
  align?: "start" | "end";
  block: BlockChromeEntry;
  snapshot: BlockChromeSnapshot;
  /** The menu is for all of the chosen blocks, of which `block` is one. */
  several?: SeveralActions;
  /** Gives the keyboard focus back to the button the menu was opened from. */
  returnFocus?: () => void;
  /** The menu is gone and the focus was given back, or the menu of another
   * block took its place. */
  onClosed?: () => void;
};

/** What can be done with several blocks, and with which: those that were chosen
 * when it was asked for. A command that starts while the menu is open ends the
 * choice, and the menu still says how many it copies. */
export interface SeveralActions extends BlockActions {
  ids: readonly string[];
}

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

/** What each of the copying actions copies. */
const COPIES = { copyCommand: "command", copyOutput: "output", copyBlock: "both" } as const;

/**
 * Carries out a block action for a button or a menu item. Resolves to whether
 * it was done; for a command, whether it went to what inserts it, which may
 * still ask. The block is looked up as it is now and the model decides what
 * may be done with it, so a button that was drawn a while ago does nothing it
 * should not.
 */
export async function runBlockAction(
  sessionId: string,
  blockId: string,
  action: BlockActionId,
): Promise<boolean> {
  if (action !== "rerun") {
    if (action !== "copyCommand") await rowsSettled(sessionId);
    return copy(sessionId, getBlockText(sessionId, blockId, COPIES[action]));
  }
  const outcome = rerunBlock(sessionId, blockId);
  if (outcome === "copyInstead") offerToCopy(sessionId, getBlockText(sessionId, blockId, "command"));
  return outcome === "inserted";
}

/** Copies text of the chosen blocks. */
export function copyChosen(sessionId: string, action: keyof typeof COPIES): Promise<boolean> {
  return copyBlocks(sessionId, chosenBlocks(sessionId)?.ids ?? [], action);
}

/** Copies text of these blocks, in their order. */
export async function copyBlocks(
  sessionId: string,
  ids: readonly string[],
  action: keyof typeof COPIES,
): Promise<boolean> {
  if (ids.length === 1) return runBlockAction(sessionId, ids[0], action);
  const what = COPIES[action];
  if (what !== "command") await rowsSettled(sessionId);
  const found = getBlocksText(sessionId, ids, what);
  return put(sessionId, found.text, () => copiedTexts(found, what));
}

/** The actions on the chosen blocks, when the block is one of several. */
export function actionsOnSeveral(sessionId: string, blockId: string): SeveralActions | undefined {
  const ids = chosenBlocks(sessionId)?.ids ?? [];
  if (ids.length < 2 || !ids.includes(blockId)) return undefined;
  return { ids, ...severalActions(ids.flatMap((id) => blockEntry(sessionId, id) ?? [])) };
}

/**
 * Puts the command of a block at the prompt, for the keyboard: it has no button
 * to read the reason from, so where that cannot be done the terminal says why.
 */
export function insertFrom(sessionId: string, blockId: string): boolean {
  const block = blockEntry(sessionId, blockId);
  const reason = !block || block.commandText.trim() === "" ? NOT_KNOWN : block.rerunBlocked;
  if (reason === null) {
    void runBlockAction(sessionId, blockId, "rerun");
    return true;
  }
  say(sessionId, "info", reason);
  return false;
}
const NOT_KNOWN = "The shell did not say which command ran here, so it cannot be inserted.";

/**
 * Inserts the last command again, for the app's menu. An older command is
 * never taken in its place: where the last one may not be inserted, the
 * terminal says why.
 */
export async function rerunLastBlock(sessionId: string): Promise<boolean> {
  const blocks = getBlockChromeSnapshot(sessionId)?.blocks ?? [];
  const last = blocks.filter((block) => block.entry === "command").at(-1);
  if (last && last.rerunBlocked === null) return runBlockAction(sessionId, last.id, "rerun");
  say(sessionId, "info", last?.rerunBlocked ?? "The shell has reported no command here yet.");
  return false;
}

/** Says one thing about the last action, over the session's terminal. */
function say(
  sessionId: string,
  tone: NoticeInput["tone"],
  text: string,
  more?: Pick<NoticeInput, "action" | "ttlMs">,
): void {
  pushNotice({ sessionId, key: "block-action", tone, text, ...more });
}

/** Copies text of a block, and says what was copied or that it failed. */
async function copy(sessionId: string, found: BlockText | null): Promise<boolean> {
  return put(sessionId, found?.text ?? "", () => (found ? copiedText(found) : NOTHING));
}
const NOTHING = { text: "", whole: true };

async function put(
  sessionId: string,
  copied: string,
  said: () => { text: string; whole: boolean },
): Promise<boolean> {
  if (copied === "") {
    say(sessionId, "info", "There is no text left to copy.");
    return false;
  }
  if (!(await writeClipboardText(copied))) {
    say(sessionId, "warning", "Couldn't copy to the clipboard.");
    return false;
  }
  const { text, whole } = said();
  if (whole) say(sessionId, "success", text, { ttlMs: 2000 });
  else say(sessionId, "info", text);
  return true;
}

/** Says that a command was not inserted, and offers it for the clipboard. */
function offerToCopy(sessionId: string, command: BlockText | null): void {
  if (!command) return;
  const run = (): void => void copy(sessionId, command);
  const text =
    "Nothing was inserted: this command holds control characters, which cannot be put at the prompt.";
  say(sessionId, "warning", text, { action: { label: "Copy command", run } });
}
