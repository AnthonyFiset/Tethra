/**
 * Brings the events of each session to the terminal that shows it.
 *
 * The backend starts to send a session's output while its answer to "open a
 * terminal" is still on the way, and a session can even end before that. What
 * arrives for a session nobody knows yet is therefore kept for as long as an
 * answer is outstanding, and handed over in order.
 *
 * Events go to every window, so what is kept may belong to another window's
 * session. It is let go as soon as no answer is outstanding, and of a session
 * that prints much more than a new one can in that time no more is kept.
 */
import type { TerminalEvent } from "../lib/generated/TerminalEvent";

export type SessionEventHandler = (event: TerminalEvent) => void;

/** Characters of output that are kept for one session. */
export const KEPT_LIMIT = 4 * 1024 * 1024;

interface Kept {
  events: TerminalEvent[];
  size: number;
}

export class SessionEvents {
  readonly #handlers = new Map<string, SessionEventHandler>();
  readonly #kept = new Map<string, Kept>();
  #outstanding = 0;

  /** An event has arrived from the backend. */
  deliver(sessionId: string, event: TerminalEvent): void {
    const kept = this.#kept.get(sessionId);
    const handler = this.#handlers.get(sessionId);
    // Behind what is still kept for it, or it would overtake that.
    if (handler && !kept) {
      handler(event);
      return;
    }
    if (!handler && this.#outstanding === 0) return;
    if (kept && handler && event.kind === "closed" && event.end?.kind === "closed") {
      // Not the end of the connection that is on its way, but of the one before
      // it, which this side has closed. What came until then was that one's.
      kept.events = [];
      kept.size = 0;
      return;
    }
    const entry = kept ?? { events: [], size: 0 };
    this.#kept.set(sessionId, entry);
    if (event.kind === "data" && !handler) {
      entry.size += event.data.length;
      if (entry.size > KEPT_LIMIT) return;
    }
    entry.events.push(event);
  }

  /**
   * A session is about to be opened. Call the returned function once its
   * answer has been dealt with.
   */
  expect(): () => void {
    this.#outstanding += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#outstanding -= 1;
      if (this.#outstanding > 0) return;
      for (const sessionId of [...this.#kept.keys()]) {
        if (!this.#handlers.has(sessionId)) this.#kept.delete(sessionId);
      }
    };
  }

  /**
   * A session that is listened to gets another connection under the same id.
   * What the new one says is kept until `handOver`: before the window knows
   * that it is there, an end of it would go unnoticed.
   */
  hold(sessionId: string): void {
    if (this.#handlers.has(sessionId) && !this.#kept.has(sessionId)) {
      this.#kept.set(sessionId, { events: [], size: 0 });
    }
  }

  /** That connection is not wanted any more, and what it has said is for nobody. */
  letGo(sessionId: string): void {
    this.#kept.delete(sessionId);
  }

  /**
   * Somebody else has dealt with everything that came for a held session until
   * now. Only an end goes on to its handler: the session has no other.
   */
  dropHeld(sessionId: string): void {
    const kept = this.#kept.get(sessionId);
    if (kept) kept.events = kept.events.filter((event) => event.kind === "closed");
  }

  /** From now on `handler` gets the session's events; what was kept, with `handOver`. */
  listen(sessionId: string, handler: SessionEventHandler): void {
    this.#handlers.set(sessionId, handler);
  }

  handOver(sessionId: string): void {
    const handler = this.#handlers.get(sessionId);
    const kept = this.#kept.get(sessionId);
    if (!handler || !kept) return;
    while (kept.events.length > 0) {
      const event = kept.events.shift();
      // The session may be given up because of what it said.
      if (!event || this.#handlers.get(sessionId) !== handler) continue;
      try {
        handler(event);
      } catch (reason) {
        // As for an event that comes later: it is lost, the next ones are not.
        console.error("[tethra] a terminal event could not be handled", reason);
      }
    }
    this.#kept.delete(sessionId);
  }

  forget(sessionId: string): void {
    this.#handlers.delete(sessionId);
    this.#kept.delete(sessionId);
  }

  knows(sessionId: string): boolean {
    return this.#handlers.has(sessionId);
  }
}
