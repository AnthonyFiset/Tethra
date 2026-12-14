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
import { connectErrorIsPermanent, connectErrorText, refusedByLock } from "./connectError";
import { SessionEvents } from "./sessionEvents";
import {
  type CloseVerdict,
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
  /**
   * Gives an open session its terminal and starts to listen to it. A session
   * with the id that the pane has already comes to the terminal that is there.
   */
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
  /**
   * Ends the shell that the pane's host keeps in tmux. `onlyIdle`: the user
   * was not asked, so it goes on if the host sees something else in it.
   */
  endShell: (pane: Pane, onlyIdle: boolean) => void;
  /** The pane was closed, and can still come back. */
  hidden?: (pane: Pane) => void;
  /** The shell of the pane has ended by itself, and no host keeps it. */
  shellOver?: (pane: Pane) => void;
  /** Whether a program is known to run in the pane's session at this moment. */
  runs?: (pane: Pane) => boolean;
  now?: () => number;
}

const keyOf = (id: string, gen: number): string => `${id}/${gen}`;

/**
 * Whether the pane's shell is one that its host keeps in tmux and that ends
 * with its tab. A project's session goes on until it is ended in the list of
 * running ones.
 */
export function endsWithTab(pane: Pane): boolean {
  return pane.kind === "terminal" && Boolean(pane.muxName) && !pane.projectId;
}

/** Whether a session ended because its shell did: no tmux keeps that one. */
function shellIsOver(because: WorkspaceAction): boolean {
  return because.t === "ended" && because.end?.kind === "exited" && because.end.mux_alive !== true;
}

export class WorkspaceStore<Opened extends OpenedSession = OpenedSession> {
  readonly events = new SessionEvents();
  readonly #ports: WorkspacePorts<Opened>;
  readonly #now: () => number;
  readonly #listeners = new Set<() => void>();
  readonly #waits = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #holds = new Map<string, ReturnType<typeof setTimeout>>();
  #state: WorkspaceState = emptyWorkspace;

  #todo: { effect: Effect; because: WorkspaceAction }[] = [];

  /** Attempts that wait for their turn at a host. */
  #line: { id: string; gen: number }[] = [];
  /** The attempt that each pane has under way, each at most one. */
  readonly #busy = new Map<string, { gen: number; hostId: string }>();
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
    for (const [id, timer] of this.#holds) {
      if (this.#state.closed?.some((entry) => entry.id === id)) continue;
      clearTimeout(timer);
      this.#holds.delete(id);
    }
    for (const id of [...this.#waits.keys()]) {
      if (this.#state.panes[id]?.status.s !== "waiting") this.#stopWaiting(id);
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
        if (shellIsOver(because)) this.#ports.shellOver?.(effect.pane);
        return;
      case "hidden":
        this.#stopWaiting(effect.pane.id);
        this.#ports.hidden?.(effect.pane);
        this.#nextInLine();
        return;
      case "hold":
        this.#holds.set(
          effect.id,
          setTimeout(
            () => this.dispatch({ t: "letGo", id: effect.id }),
            Math.max(0, effect.until - this.#now()),
          ),
        );
        return;
      case "replaced":
        this.#forget(effect.pane);
        this.#close(effect.pane);
        return;
      case "gone":
        this.#letGo(effect.pane, because, effect.verdict);
        this.#nextInLine();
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

  #letGo(pane: Pane, because: WorkspaceAction, verdict?: CloseVerdict): void {
    this.#stopWaiting(pane.id);
    // Asked before the terminal is given up: it knows what runs.
    const ends = because.t === "letGo" && this.#endsNow(pane, because.shells, verdict);
    this.#forget(pane);
    const attempt = keyOf(pane.id, pane.gen);
    const underWay = pane.status.s === "connecting" && this.#underWay.has(attempt);
    if (underWay) this.#underWay.set(attempt, { pane, because });
    if (because.t === "ended") {
      this.#close(pane);
      if (shellIsOver(because)) this.#ports.shellOver?.(pane);
    }
    if (because.t === "closePanes" || because.t === "letGo") this.#close(pane);
    if (ends) this.#ports.endShell(pane, ends === "idle");
  }

  #endsNow(
    pane: Pane,
    shells: "end" | "keep" | undefined,
    verdict?: CloseVerdict,
  ): "asked" | "idle" | false {
    if (!endsWithTab(pane) || shells === "keep") return false;
    if (shells === "end" || verdict === "endAsked") return "asked";
    // It was at its prompt when it was closed. Only while it is in view does
    // that still hold, and a line entered just before may have begun since.
    const idle = verdict === "end" && pane.status.s === "connected" && !this.#ports.runs?.(pane);
    return idle && "idle";
  }

  #wants(id: string, gen: number): Pane | undefined {
    const pane = this.#state.panes[id];
    return pane?.gen === gen && pane.status.s === "connecting" ? pane : undefined;
  }

  /**
   * The attempts at a host that somebody still waits for. A host that has
   * stopped answering in the middle of a login may keep an attempt for as long
   * as it likes, and one whose pane was closed must not take the place of the
   * next.
   */
  #atHost(hostId: string): number {
    const wanted = [...this.#busy].filter(
      ([id, attempt]) => attempt.hostId === hostId && this.#wants(id, attempt.gen),
    );
    return wanted.length;
  }

  #nextInLine(): void {
    const waiting = this.#line;
    this.#line = [];
    for (const { id, gen } of waiting) {
      const pane = this.#wants(id, gen);
      if (!pane) continue;
      const full = pane.kind !== "local" && this.#atHost(pane.hostId) >= CONNECTS_PER_HOST;
      // The answer to an attempt from before a lock may still be on its way.
      // Two at a time would get in the way of each other's session.
      if (full || this.#busy.has(id)) {
        this.#line.push({ id, gen });
        continue;
      }
      this.#busy.set(id, { gen, hostId: pane.hostId });
      void this.#attempt(pane).finally(() => {
        this.#busy.delete(id);
        this.#nextInLine();
      });
    }
  }

  async #attempt(pane: Pane): Promise<void> {
    const { id, gen } = pane;
    const attempt = keyOf(id, gen);
    const dealtWith = this.events.expect();
    this.#underWay.set(attempt, undefined);
    if (pane.sessionId !== undefined) this.events.hold(pane.sessionId);
    let opened: Opened | undefined;
    try {
      opened = await this.#ports.open(pane);
      const wanted = this.#wants(id, gen);
      if (!wanted) {
        // The pane was closed, or another window has it now, while the host
        // was still answering. Nobody else knows of this session.
        if (pane.sessionId !== undefined) this.events.letGo(pane.sessionId);
        this.#ports.close(pane.kind, opened.sessionId);
        this.#endUnseen(attempt);
        return;
      }
      this.#ports.show(wanted, opened);
    } catch (reason) {
      if (pane.sessionId !== undefined) this.events.letGo(pane.sessionId);
      if (opened) {
        // The pane goes on with the terminal it has.
        if (opened.sessionId !== pane.sessionId) this.events.forget(opened.sessionId);
        this.#ports.close(pane.kind, opened.sessionId);
      }
      this.dispatch({
        t: "openFailed",
        id,
        gen,
        at: this.#now(),
        error: connectErrorText(reason),
        permanent: connectErrorIsPermanent(reason),
        behindLock: refusedByLock(reason),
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

  /**
   * The user closed the pane while its first session was still on its way. That
   * shell began with the attempt and nobody has ever typed into it. One that
   * was there before goes on: what runs in it nobody has seen.
   */
  #endUnseen(attempt: string): void {
    const left = this.#underWay.get(attempt);
    if (left?.because.t !== "closePanes") return;
    const { pane } = left;
    if (endsWithTab(pane) && !pane.everConnected && !pane.restored) {
      this.#ports.endShell(pane, false);
    }
  }
}
