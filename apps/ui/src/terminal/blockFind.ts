import { displaySafe } from "./pure/displaySafe";
import { blockEntry, chosenBlocks } from "./blocks";
import type { Rows } from "./find";

// Find in the rows of the chosen blocks.

/** What Find is limited to while blocks are chosen. */
export interface FindPlace {
  /** The same as long as the same blocks are chosen. */
  key: string;
  /** What the find bar calls it. */
  label: string;
}

const LABEL_MAX = 80;

/** The chosen blocks of a session, for the find bar. null: none is chosen. */
export function chosenPlace(sessionId: string): FindPlace | null {
  const ids = chosenBlocks(sessionId)?.ids ?? [];
  if (ids.length === 0) return null;
  const key = ids.join(" ");
  if (ids.length > 1) return { key, label: `${ids.length} blocks` };
  const command = blockEntry(sessionId, ids[0])?.commandText ?? "";
  return { key, label: displaySafe(command, LABEL_MAX).trim() || "This block" };
}

/** Where the chosen blocks are now. null: nowhere that is known, and then
 * there is nothing to find in them. */
export function chosenRows(sessionId: string): Rows | null {
  const ids = chosenBlocks(sessionId)?.ids ?? [];
  const first = ids.length > 0 && blockEntry(sessionId, ids[0]);
  const last = ids.length > 0 && blockEntry(sessionId, ids[ids.length - 1]);
  if (!first || !last) return null;
  const from = first.startGone ? 0 : first.promptLine;
  return from < 0 || last.endLine < from ? null : { from, to: last.endLine };
}

// The menu of a block opens the find bar, which its view holds.

const openers = new Map<string, () => void>();

/** Says how the find bar of a session is opened. Returns how to take it back. */
export function setFindOpener(sessionId: string, open: () => void): () => void {
  openers.set(sessionId, open);
  return () => {
    if (openers.get(sessionId) === open) openers.delete(sessionId);
  };
}

export const canOpenFind = (sessionId: string): boolean => openers.has(sessionId);

export function openFind(sessionId: string): void {
  openers.get(sessionId)?.();
}
