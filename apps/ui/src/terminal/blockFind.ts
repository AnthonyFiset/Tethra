import { SearchAddon } from "@xterm/addon-search";
import type { IBuffer, IBufferLine, Terminal } from "@xterm/xterm";
import { displaySafe } from "./pure/displaySafe";
import { blockEntry, chosenBlocks } from "./blocks";

/**
 * Find in the rows of the chosen blocks.
 *
 * The search addon has no option for rows. It reads the terminal it was given,
 * so it is given one whose other rows are not there: what it counts, marks and
 * goes to is then of those rows, also when it looks again after new output.
 */

/** Rows of the terminal's buffer. `to` is the last one. */
export interface Rows {
  from: number;
  to: number;
}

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

/** A search of nothing but `rows`, which are asked for when it looks. */
export function searchIn(terminal: Terminal, rows: () => Rows | null): SearchAddon {
  const search = new SearchAddon();
  search.activate(onlyRows(terminal, rows));
  return search;
}

/** `terminal` as if it had no text outside of `rows`. */
function onlyRows(terminal: Terminal, rows: () => Rows | null): Terminal {
  // One look at the buffer asks for every row of it.
  let known: { rows: Rows | null } | null = null;
  const now = (): Rows | null => {
    if (!known) {
      known = { rows: rows() };
      queueMicrotask(() => (known = null));
    }
    return known.rows;
  };
  const buffer = (real: IBuffer): IBuffer =>
    seenAs(real, {
      getLine(row: number): IBufferLine | undefined {
        const there = now();
        if (!there || row < there.from || row > there.to) return undefined;
        const line = real.getLine(row);
        // The block begins here, whatever the terminal takes the row for.
        return line && row === there.from && line.isWrapped ? seenAs(line, { isWrapped: false }) : line;
      },
    });
  return seenAs(terminal, {
    get buffer() {
      return seenAs(terminal.buffer, {
        get active() {
          return buffer(terminal.buffer.active);
        },
      });
    },
  });
}

/** `real` with some of its members replaced. */
function seenAs<T extends object>(real: T, other: Partial<T>): T {
  return new Proxy(real, {
    get(target, name) {
      if (name in other) return Reflect.get(other, name) as unknown;
      const value: unknown = Reflect.get(target, name);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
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
