/**
 * Holds the state of a window's tabs and does what follows from its changes.
 *
 * It lives outside React. A callback that outlives the render it was made in,
 * such as an event handler, a timer or an answer from the backend, always
 * finds the tabs as they are now, and nothing it does can bring back an older
 * list of them.
 *
 * Everything that reaches a terminal or the backend goes through the ports,
 * so the rules here run without either.
 */
import { connectErrorIsPermanent, connectErrorText } from "./connectError";
import { SessionEvents } from "./sessionEvents";
import {
  type Effect,
  type Pane,
  type PaneKind,
  type WorkspaceAction,
  type WorkspaceState,
  emptyWorkspace,
  planEffects,
  tabsReducer,
} from "./tabState";

/** A host that lets in only so many at a time would refuse the rest. */
export const CONNECTS_PER_HOST = 3;

export interface OpenedSession {
  sessionId: string;
  facts?: Pick<Pane, "agentForward" | "agentForwardHint" | "keepsSession">;
}

export interface WorkspacePorts<Opened extends OpenedSession = OpenedSession> {
  /** Opens a session for the pane at the backend, and nothing else. */
  open: (pane: Pane) => Promise<Opened>;
  /** Gives an open session its terminal and starts to listen to it. */
  show: (pane: Pane, opened: Opened) => void;
  /** The pane is connected and shows the session. */
  shown: (pane: Pane, opened: Opened) => void;
  /** Lets go of the terminal of the pane's session. The session itself is not touched. */
  forget: (pane: Pane) => void;
  /**
   * The pane's session has ended by itself, and its terminal stays in view.
   * What else belonged to it ends too: its tunnels keep their ports otherwise,
   * and the session that follows cannot have them.
   */
  over: (pane: Pane) => void;
  /** Ends a session at the backend, and whatever is left there of one that has ended. */
  close: (kind: PaneKind, sessionId: string) => void;
  /** Ends the shell that the pane's host keeps in tmux. */
  endShell: (pane: Pane) => void;
  now?: () => number;
}

const keyOf = (id: string, gen: number): string => `${id}/${gen}`;

/**
 * Closing a tab ends its shell on the host too, but for what somebody else
 * looks after: a project's session goes on until it is ended in the list of
 * running ones, and a detached one was left running on purpose.
 */
function shellEndsWith(pane: Pane, because: WorkspaceAction): boolean {
  return (
    because.t === "closePanes" &&
    !because.keepShells &&
    pane.kind === "terminal" &&
    Boolean(pane.muxName) &&
    !pane.projectId &&
    pane.status.s !== "ended" &&
    pane.status.s !== "detached"
  );
}

export class WorkspaceStore<Opened extends OpenedSession = OpenedSession> {
  readonly events = new SessionEvents();
  readonly #ports: WorkspacePorts<Opened>;
  readonly #now: () => number;
  readonly #listeners = new Set<() => void>();
  readonly #waits = new Map<string, ReturnType<typeof setTimeout>>();
  #state: WorkspaceState = emptyWorkspace;

  #todo: { effect: Effect; because: WorkspaceAction }[] = [];

  /** Attempts that wait for their turn at a host, and how many each host has now. */
  #line: { id: string; gen: number }[] = [];
  readonly #connecting = new Map<string, number>();
  /** Attempts under way. What became of the pane, if it is gone by now. */
  readonly #underWay = new Map<string, { pane: Pane; because: WorkspaceAction } | undefined>();

  constructor(ports: WorkspacePorts<Opened>) {
    this.#ports = ports;
    this.#now = ports.now ?? Date.now;
  }

  getState = (): WorkspaceState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  dispatch = (action: WorkspaceAction): void => {
    const before = this.#state;
    this.#state = tabsReducer(before, action);
    if (this.#state === before) return;
    for (const effect of planEffects(before, this.#state)) {
      this.#todo.push({ effect, because: action });
    }
    for (const listener of [...this.#listeners]) listener();
    // An effect that changes the tabs again gets here once more: what follows
    // from that comes after what is still to be done for this change.
    for (let next = this.#todo.shift(); next; next = this.#todo.shift()) {
      try {
        this.#carryOut(next.effect, next.because);
      } catch (reason) {
        // One pane's trouble must not keep the others from what is theirs.
        console.error("[tethra] a tab could not be brought up to date", reason);
      }
    }
  };

  #carryOut(effect: Effect, because: WorkspaceAction): void {
    switch (effect.do) {
      case "connect":
        this.#stopWaiting(effect.id);
        this.#line.push({ id: effect.id, gen: effect.gen });
        this.#nextInLine();
        return;
      case "wait":
        this.#stopWaiting(effect.id);
        this.#waits.set(
          effect.id,
          setTimeout(
            () => {
              this.#waits.delete(effect.id);
              this.dispatch({ t: "retryDue", id: effect.id, retryAt: effect.retryAt });
            },
            Math.max(0, effect.retryAt - this.#now()),
          ),
        );
        return;
      case "over":
        this.#ports.over(effect.pane);
        return;
      case "replaced":
        this.#forget(effect.pane);
        this.#close(effect.pane);
        return;
      case "gone":
        this.#letGo(effect.pane, because);
    }
  }

  #stopWaiting(id: string): void {
    clearTimeout(this.#waits.get(id));
    this.#waits.delete(id);
  }

  #forget(pane: Pane): void {
    if (pane.sessionId === undefined) return;
    this.events.forget(pane.sessionId);
    this.#ports.forget(pane);
  }

  #close(pane: Pane): void {
    if (pane.sessionId !== undefined) this.#ports.close(pane.kind, pane.sessionId);
  }

  #letGo(pane: Pane, because: WorkspaceAction): void {
    this.#stopWaiting(pane.id);
    this.#forget(pane);
    const attempt = keyOf(pane.id, pane.gen);
    const underWay = pane.status.s === "connecting" && this.#underWay.has(attempt);
    if (underWay) this.#underWay.set(attempt, { pane, because });
    if (because.t === "ended") this.#close(pane);
    if (because.t !== "closePanes") return;
    this.#close(pane);
    // A shell that an attempt is just about to start, or to come back to, can
    // only be ended once the attempt is through.
    if (!underWay && shellEndsWith(pane, because) && (pane.everConnected || pane.restored)) {
      this.#ports.endShell(pane);
    }
  }

  #wants(id: string, gen: number): Pane | undefined {
    const pane = this.#state.panes[id];
    return pane?.gen === gen && pane.status.s === "connecting" ? pane : undefined;
  }

  #nextInLine(): void {
    const waiting = this.#line;
    this.#line = [];
    for (const { id, gen } of waiting) {
      const pane = this.#wants(id, gen);
      if (!pane) continue;
      const atHost = this.#connecting.get(pane.hostId) ?? 0;
      if (pane.kind === "terminal" && atHost >= CONNECTS_PER_HOST) {
        this.#line.push({ id, gen });
        continue;
      }
      this.#connecting.set(pane.hostId, atHost + 1);
      void this.#attempt(pane).finally(() => {
        this.#connecting.set(pane.hostId, (this.#connecting.get(pane.hostId) ?? 1) - 1);
        this.#nextInLine();
      });
    }
  }

  async #attempt(pane: Pane): Promise<void> {
    const { id, gen } = pane;
    const attempt = keyOf(id, gen);
    const dealtWith = this.events.expect();
    this.#underWay.set(attempt, undefined);
    let opened: Opened | undefined;
    try {
      opened = await this.#ports.open(pane);
      const wanted = this.#wants(id, gen);
      if (!wanted) {
        // The pane was closed, or another window has it now, while the host
        // was still answering. Nobody else knows of this session.
        this.#ports.close(pane.kind, opened.sessionId);
        this.#endShellAfter(attempt);
        return;
      }
      this.#ports.show(wanted, opened);
    } catch (reason) {
      if (opened) {
        this.events.forget(opened.sessionId);
        this.#ports.close(pane.kind, opened.sessionId);
      }
      if (pane.everConnected || pane.restored) this.#endShellAfter(attempt);
      this.dispatch({
        t: "openFailed",
        id,
        gen,
        at: this.#now(),
        error: connectErrorText(reason),
        permanent: connectErrorIsPermanent(reason),
      });
      return;
    } finally {
      this.#underWay.delete(attempt);
      dealtWith();
    }
    const { sessionId, facts } = opened;
    this.dispatch({ t: "opened", id, gen, at: this.#now(), sessionId, facts });
    // Only now: the session may have ended already, and the end of one that the
    // pane does not show yet would go unnoticed.
    this.events.handOver(sessionId);
    const shown = this.#state.panes[id];
    if (shown?.sessionId === sessionId && shown.status.s === "connected") {
      this.#ports.shown(shown, opened);
    }
  }

  /** The user closed the pane while `attempt` was under way: its shell goes as well. */
  #endShellAfter(attempt: string): void {
    const left = this.#underWay.get(attempt);
    if (left && shellEndsWith(left.pane, left.because)) this.#ports.endShell(left.pane);
  }
}
