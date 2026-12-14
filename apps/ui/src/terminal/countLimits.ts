/**
 * Cuts the counts of the sequences that xterm carries out one time after the
 * other.
 *
 * `CSI 2147483647 S` in a file that is shown with `cat` would have it scroll
 * two billion times on the page's only thread: every tab stands still for
 * minutes. For REP it asks for an array of that size and fails, and its queue
 * of output never goes on. Once every row has scrolled away, or the cursor is
 * at the edge, the next time changes nothing, so the count ends there, as it
 * does in other terminals.
 */

import type { IDisposable, Terminal } from "@xterm/xterm";

/** The public parser hands over a copy of the numbers. xterm's own handler
 * reads them from here. */
interface Params {
  params: Int32Array;
}

interface Core {
  registerCsiHandler?(id: { final: string }, callback: (params: Params) => boolean): IDisposable;
}

export function limitCounts(terminal: Terminal): IDisposable {
  const core = (terminal as unknown as { _core?: Core })._core;
  const limits: Record<string, () => number> = {
    // Rows that scroll, come in and go.
    S: () => terminal.rows,
    T: () => terminal.rows,
    L: () => terminal.rows,
    M: () => terminal.rows,
    // Tab stops, forwards and back.
    I: () => terminal.cols,
    Z: () => terminal.cols,
    // The last character once more: a full screen of it.
    b: () => terminal.cols * terminal.rows,
  };
  const hooks = Object.entries(limits).map(([final, limit]) =>
    core?.registerCsiHandler?.({ final }, ({ params }) => {
      params[0] = Math.min(params[0], limit());
      return false;
    }),
  );
  return { dispose: () => hooks.forEach((hook) => hook?.dispose()) };
}
