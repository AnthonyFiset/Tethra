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
import { getInputLane } from "./inputLane";
import type { Filler } from "./missingRows";
import type { OutputFlow } from "./outputFlow";
import { takeRowsOut } from "./scrollbackRows";
import { noneAbove } from "./takenScreen";

/** How long tmux may take to draw once it has cleared. */
const DRAWN_MS = 1000;
/** The backend gives up before this. */
const ANSWER_MS = 3500;

export interface ClearHost {
  sessionId: string;
  terminal: Terminal;
  flow: Pick<OutputFlow, "after">;
  filler: Pick<Filler, "clearing">;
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
  const { sessionId, terminal, flow, filler, mux } = host;
  const { baseY, cursorY } = terminal.buffer.normal;
  const cursor = baseY + cursorY;
  const prompt = waitingPromptRow(sessionId);
  const keep = Math.max(0, cursor - (prompt ?? cursor));
  const first = terminal.registerMarker(-keep);
  const isCleared = filler.clearing();
  // The host clears above its own cursor when it comes to it. A command that is
  // run until then would lose what it has printed.
  const release = getInputLane(sessionId)?.beginExclusive();
  let late: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<null>((give) => {
    late = setTimeout(() => give(null), ANSWER_MS);
  });
  const scrolls = await Promise.race([muxClear(sessionId, mux, keep).catch(() => null), tooLate]);
  clearTimeout(late);
  release?.();
  if (scrolls === null || !host.isThere()) {
    first.dispose();
    isCleared(false);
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
  if (!host.isThere()) {
    isCleared(false);
    return true;
  }
  const { baseY: top } = terminal.buffer.normal;
  const rows = scrolls && !first.isDisposed ? Math.min(first.line, top) : top;
  first.dispose();
  forgetFinishedBlocks(sessionId, scrolls ? { above: rows } : { behind: true });
  if (!scrolls) noneAbove(sessionId);
  takeRowsOut(terminal, 0, rows);
  isCleared(scrolls && prompt === null ? "more" : true);
  host.onCleared();
  return true;
}
