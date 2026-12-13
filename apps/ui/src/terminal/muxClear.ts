/**
 * Clear in a terminal that shows what tmux draws.
 *
 * tmux has a copy of the screen and of the rows above it, and it draws from
 * that copy: after a pager, for a window of another size, when the connection
 * is back. So rows that only the terminal has given up come back. tmux clears
 * first here. It scrolls until the prompt, or the row that a program writes on,
 * is the first one of the screen, and forgets what was above it. The terminal
 * scrolls along as with any output, and then drops what went up.
 */

import type { Terminal } from "@xterm/xterm";

import { muxClear } from "../lib/ipc";
import { forgetFinishedBlocks, waitingPromptRow } from "./blocks";
import type { OutputFlow } from "./outputFlow";
import { takeRowsOut } from "./scrollbackRows";
import { noneAbove } from "./takenScreen";

/** How long tmux may take to draw once it has cleared. */
const DRAWN_MS = 1000;

export interface ClearHost {
  sessionId: string;
  terminal: Terminal;
  flow: Pick<OutputFlow, "after">;
  /** The session of tmux. */
  mux: string;
  /** Whether the terminal still shows this session. */
  isThere(): boolean;
  /** The rows are gone. */
  onCleared(): void;
}

/** Resolves to whether tmux has cleared its copy. Where it has not, nothing has
 * changed. */
export async function clearInMux(host: ClearHost): Promise<boolean> {
  const { sessionId, terminal, flow, mux } = host;
  const { baseY, cursorY } = terminal.buffer.normal;
  const cursor = baseY + cursorY;
  const keep = Math.max(0, cursor - (waitingPromptRow(sessionId) ?? cursor));
  const first = terminal.registerMarker(-keep);
  const scrolls = await muxClear(sessionId, mux, keep).catch(() => null);
  if (scrolls === null || !host.isThere()) {
    first.dispose();
    return scrolls !== null;
  }
  const isUp = (): boolean => !scrolls || first.isDisposed || first.line <= terminal.buffer.normal.baseY;
  await new Promise<void>((done) => {
    const go = (): void => {
      clearTimeout(late);
      drawn?.dispose();
      done();
    };
    let drawn: { dispose(): void } | undefined;
    // What tmux has drawn since can have put the prompt on another row.
    const late = setTimeout(go, DRAWN_MS);
    flow.after(() => {
      if (isUp()) go();
      else drawn = terminal.onWriteParsed(() => isUp() && go());
    });
  });
  if (!host.isThere()) return true;
  const { baseY: top } = terminal.buffer.normal;
  const rows = scrolls && !first.isDisposed ? Math.min(first.line, top) : top;
  first.dispose();
  forgetFinishedBlocks(sessionId, !scrolls);
  if (!scrolls) noneAbove(sessionId);
  takeRowsOut(terminal, 0, rows);
  host.onCleared();
  return true;
}
