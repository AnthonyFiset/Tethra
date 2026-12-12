/**
 * The questions about host keys that wait for an answer.
 *
 * Several connections are made at once, after a restart or when the network
 * comes back, so a second question can arrive while the first one is being
 * read. It waits its turn: if it took the place of the first, a click meant
 * for one key would accept another.
 */
import type { HostKeyPrompt } from "../lib/generated/HostKeyPrompt";

/** An answer that comes sooner than this after the last one was the same click. */
export const SAME_CLICK_MS = 500;

export class HostKeyPrompts {
  #waiting: readonly HostKeyPrompt[] = [];
  #answeredAt = Number.NEGATIVE_INFINITY;
  readonly #changed: (first: HostKeyPrompt | undefined) => void;

  /** `changed` gets the question to ask now, or none. */
  constructor(changed: (first: HostKeyPrompt | undefined) => void) {
    this.#changed = changed;
  }

  ask = (prompt: HostKeyPrompt): void => {
    if (this.#waiting.some(({ promptId }) => promptId === prompt.promptId)) return;
    this.#now([...this.#waiting, prompt]);
  };

  /**
   * The first question has its answer. Returns every prompt it is the answer
   * to: all that ask about the same key of the same host. `at` in
   * milliseconds.
   */
  answer(accepted: boolean, at: number): HostKeyPrompt[] {
    const first = this.#waiting[0];
    if (!first) return [];
    if (accepted && at - this.#answeredAt < SAME_CLICK_MS) return [];
    this.#answeredAt = at;
    const same = (other: HostKeyPrompt): boolean =>
      other.hostId === first.hostId &&
      other.algorithm === first.algorithm &&
      other.fingerprint === first.fingerprint;
    const answered = this.#waiting.filter(same);
    this.#now(this.#waiting.filter((other) => !same(other)));
    return answered;
  }

  /**
   * Nobody waits for the answer to this one. What is on show changes under the
   * pointer then, so a click at that moment is none for the next question.
   */
  over(promptId: string, at: number): void {
    if (this.#waiting[0]?.promptId === promptId) this.#answeredAt = at;
    const left = this.#waiting.filter((prompt) => prompt.promptId !== promptId);
    if (left.length !== this.#waiting.length) this.#now(left);
  }

  /** Nobody is asked any more: the vault is locked. */
  clear(): void {
    this.#now([]);
  }

  #now(waiting: readonly HostKeyPrompt[]): void {
    this.#waiting = waiting;
    this.#changed(waiting[0]);
  }
}
