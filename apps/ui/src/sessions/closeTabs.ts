/**
 * Closes tabs the way the user does it: looks what runs in them, asks when
 * closing would end something or leave it running, and closes them for ten
 * seconds before it is final.
 *
 * A question is answered by the user and by nobody else. When what it is about
 * changes under it, or the vault locks, it goes away and the tabs stay.
 */
import type { CloseRunningPref } from "../lib/prefs";
import {
  type AskedPane,
  type CloseAnswer,
  type CloseQuestion,
  type CloseWish,
  type Seen,
  answered,
  closeDecision,
  closeQuestion,
  needsLook,
} from "./closeDecision";
import type { CloseVerdict, Pane } from "./tabState";
import type { WorkspaceStore } from "./workspaceStore";

/** For how long a closed tab can be brought back. */
export const UNDO_MS = 10_000;

export interface OpenQuestion {
  readonly id: number;
  /** The terminal that gets the keyboard back if its tab stays. */
  readonly sessionId: string;
  readonly question: CloseQuestion;
  /** Null: the tabs stay open. */
  answer(answer: CloseAnswer | null): void;
}

export interface TabCloserPorts {
  store: Pick<WorkspaceStore, "getState" | "dispatch" | "subscribe">;
  look: (pane: Pane) => Seen | Promise<Seen>;
  pref: () => CloseRunningPref;
  /** The name of the pane's host. */
  hostName: (pane: Pane) => string;
  locked: () => boolean;
  /** Shows a question, or takes it away. */
  show: (question: OpenQuestion | undefined) => void;
}

interface Asked extends AskedPane {
  readonly pane: Pane;
}

export class TabCloser {
  readonly #ports: TabCloserPorts;
  /** Panes that are being closed: a second press of the key does nothing. */
  readonly #busy = new Set<string>();
  #open: OpenQuestion | undefined;
  #questions = 0;
  #undos = 0;

  constructor(ports: TabCloserPorts) {
    this.#ports = ports;
  }

  /** Closes panes. Done when they are closed, or when the user kept them. */
  close = async (ids: readonly string[], wish: CloseWish = "close"): Promise<void> => {
    const { store } = this.#ports;
    const now = store.getState();
    const panes = ids.flatMap((id) => (this.#busy.has(id) ? [] : (now.panes[id] ?? [])));
    if (panes.length === 0 || this.#open) return;
    for (const { id } of panes) this.#busy.add(id);
    try {
      const looks = panes.map((pane) => (needsLook(pane) ? this.#ports.look(pane) : undefined));
      // Nothing to wait for: the tab goes with the key press that closes it.
      const waits = looks.some((look) => look instanceof Promise);
      const seen = waits ? await Promise.all(looks) : (looks as (Seen | undefined)[]);
      // Another question came up meanwhile. This one was never seen, and the
      // tab is still there to be closed again.
      if (this.#ports.locked() || this.#open) return;
      await this.#decide(panes, seen, wish);
    } finally {
      for (const { id } of panes) this.#busy.delete(id);
    }
  };

  async #decide(
    before: readonly Pane[],
    seen: readonly (Seen | undefined)[],
    wish: CloseWish,
  ): Promise<void> {
    const { store } = this.#ports;
    const pref = this.#ports.pref();
    const verdicts: Record<string, CloseVerdict> = {};
    const asked: Asked[] = [];
    before.forEach((looked, at) => {
      const pane = store.getState().panes[looked.id];
      if (!pane) return;
      // What was seen is of no use for another session.
      const known = pane.sessionId === looked.sessionId ? seen[at] : undefined;
      const decision = closeDecision(pane, known, pref, wish);
      if (decision !== "ask") {
        verdicts[pane.id] = decision;
        return;
      }
      asked.push({
        pane,
        command: known?.state === "running" ? known.command : undefined,
        host: pane.kind === "terminal" ? this.#ports.hostName(pane) : undefined,
        outlivesTab: known?.outlivesTab ?? false,
        running: known?.state === "running",
      });
    });
    if (asked.length > 0) {
      const question = closeQuestion(asked);
      const answer = await this.#ask(asked, question);
      if (!answer) return;
      for (const entry of asked) {
        verdicts[entry.pane.id] = answered(entry, question.canKeep, answer);
      }
    }
    const left = store.getState().panes;
    const ids = Object.keys(verdicts).filter((id) => left[id]);
    if (ids.length === 0) return;
    this.#undos += 1;
    store.dispatch({
      t: "closePanes",
      ids,
      undo: { id: `closed-${this.#undos}`, until: Date.now() + UNDO_MS, verdicts },
    });
  }

  #ask(asked: readonly Asked[], question: CloseQuestion): Promise<CloseAnswer | null> {
    const { store, show } = this.#ports;
    return new Promise((resolve) => {
      const done = (answer: CloseAnswer | null): void => {
        if (this.#open !== open) return;
        this.#open = undefined;
        unsubscribe();
        show(undefined);
        resolve(answer);
      };
      const open: OpenQuestion = {
        id: (this.#questions += 1),
        sessionId: asked[0].pane.sessionId ?? "",
        question,
        // A click can be on its way when the vault locks.
        answer: (answer) => done(this.#ports.locked() ? null : answer),
      };
      const unsubscribe = store.subscribe(() => {
        const { panes } = store.getState();
        const asWas = ({ pane }: Asked): boolean => {
          const now = panes[pane.id];
          return now?.sessionId === pane.sessionId && now?.status.s === "connected";
        };
        if (!asked.every(asWas)) done(null);
      });
      this.#open = open;
      show(open);
    });
  }

  /** Takes a question away and leaves its tabs open. */
  cancel = (): void => this.#open?.answer(null);
}
