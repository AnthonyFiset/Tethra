// What the block model holds for a session and what the overlay would draw
// for it, in a form a test can compare. Everything is read where the app
// reads it: the chrome snapshot, and the plan the overlay draws from.

import type { Terminal } from "@xterm/xterm";

import { debugBlockState, getBlockChromeSnapshot, getBlockText } from "../blocks";

export interface SeenBlock {
  /** "command", or "promptOnly" for a prompt that was left without running anything. */
  entry: string;
  label: string;
  source: string;
  /** First and last row of the prompt and typed line; null when its rows
   * are no longer in the terminal. */
  rows: [number, number] | null;
  exit: number | null;
}

/** Every block of the session except the prompt being typed at, oldest first. */
export function seenBlocks(sessionId: string): SeenBlock[] {
  const snapshot = getBlockChromeSnapshot(sessionId);
  return (snapshot?.blocks ?? [])
    .filter((b) => b.entry !== "live")
    .map((b) => ({
      entry: b.entry,
      label: b.commandText,
      source: b.source,
      rows: b.promptLine < 0 || b.startGone ? null : [b.promptLine, b.commandLine],
      exit: b.exitCode,
    }));
}

/** What copying the output of each command gives, oldest first; null where
 * there is nothing to read it from. */
export function outputs(sessionId: string): Array<string | null> {
  return (getBlockChromeSnapshot(sessionId)?.blocks ?? [])
    .filter((b) => b.entry === "command")
    .map((b) => getBlockText(sessionId, b.id, "output")?.text ?? null);
}

interface Planned {
  blockId: string;
  cover: { kind: string; firstRow: number; lastRow: number } | null;
  rail: { firstRow: number; lastRow: number } | null;
}

function plan(sessionId: string): Planned[] {
  return (debugBlockState(sessionId).chrome as Planned[] | undefined) ?? [];
}

/** Every run of rows the overlay replaces by one element, top to bottom:
 * [what replaces them, first row, last row]. */
export function replacedRows(sessionId: string): Array<[string, number, number]> {
  const out: Array<[string, number, number]> = [];
  for (const item of plan(sessionId)) {
    if (item.cover) out.push([item.cover.kind, item.cover.firstRow, item.cover.lastRow]);
  }
  return out;
}

/** Every status rail, top to bottom: [status shown, first row, last row]. */
export function statusRails(sessionId: string): Array<[string, number, number]> {
  const snapshot = getBlockChromeSnapshot(sessionId);
  const out: Array<[string, number, number]> = [];
  for (const item of plan(sessionId)) {
    if (!item.rail) continue;
    const block = snapshot?.blocks.find((b) => b.id === item.blockId);
    out.push([block?.status ?? "?", item.rail.firstRow, item.rail.lastRow]);
  }
  return out;
}

/** What the terminal holds on a row of its normal screen. */
export function rowText(terminal: Terminal, row: number): string {
  return (terminal.buffer.normal.getLine(row)?.translateToString(true) ?? "").trimEnd();
}

/** The rows on screen, top to bottom. */
export function screenText(terminal: Terminal): string[] {
  const top = terminal.buffer.active.viewportY;
  const rows: string[] = [];
  for (let row = top; row < top + terminal.rows; row++) rows.push(rowText(terminal, row));
  return rows;
}

export function cursorRow(terminal: Terminal): number {
  return terminal.buffer.normal.baseY + terminal.buffer.normal.cursorY;
}
