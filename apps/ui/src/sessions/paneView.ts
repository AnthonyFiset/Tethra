/**
 * A pane as the window draws it.
 *
 * Terminals, blocks and the backend go by a session's id, and the tabs go by
 * a pane's. A pane that has no session yet stands in with its own id, so that
 * there is always one to ask for: no terminal answers to it.
 */
import { type Pane, type WorkspaceState, panesInOrder } from "./tabState";

export interface PaneView extends Omit<Pane, "sessionId"> {
  readonly sessionId: string;
  readonly connected: boolean;
}

/** The same pane gives the same view, so a render can tell that nothing changed. */
const views = new WeakMap<Pane, PaneView>();

export function viewOf(pane: Pane): PaneView {
  let view = views.get(pane);
  if (!view) {
    view = {
      ...pane,
      sessionId: pane.sessionId ?? pane.id,
      connected: pane.status.s === "connected",
    };
    views.set(pane, view);
  }
  return view;
}

/** Every pane of the window, in the order of the tabs. */
export function paneViews(ws: WorkspaceState): PaneView[] {
  return panesInOrder(ws).map(viewOf);
}
