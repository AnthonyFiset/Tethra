/**
 * Says that a host session is open in a window of another size as well, on
 * another computer or in another tab. tmux redraws the pane for everybody then
 * where it would scroll it, and a part of what a program prints reaches no
 * scrollback. Nobody is thrown out for that: the user may end the others.
 *
 * Who else is there comes with what the host is asked when a tab attaches. Only
 * while the line is in view is it asked again, so that it goes when they do.
 * A user who has put the line away is not told the same again.
 */
import { endOtherClients, muxPaneState, type PaneStateDto } from "../lib/ipc";
import { dismissNotice, getNotices, pushNotice } from "../terminal/notices";

export const ELSEWHERE_KEY = "open-elsewhere";
/** How often the host is asked whether they are still there. */
export const LOOK_AGAIN_MS = 15_000;
/** It stays for as long as it is true. */
const STAYS_MS = 24 * 3_600_000;

export interface ElsewhereOptions {
  /** Whether the user could see the line now. */
  inView: (sessionId: string) => boolean;
  /** Whether the session has a connection. Without one the line goes. */
  isLive: (sessionId: string) => boolean;
  ask?: (sessionId: string) => Promise<PaneStateDto>;
  endOthers?: (sessionId: string) => Promise<void>;
}

/** What the line says about windows of these sizes. */
export function elsewhereText(sizes: PaneStateDto["elsewhere"]): string {
  const [[cols, rows]] = sizes;
  const where =
    sizes.length === 1
      ? `in a window of ${cols} × ${rows}`
      : `in ${sizes.length} windows of other sizes`;
  return `Also open ${where}. Some output may not reach the scrollback.`;
}

export class Elsewhere {
  readonly #options: ElsewhereOptions;
  readonly #looks = new Map<string, ReturnType<typeof setTimeout>>();
  /** What the line of a session says, or said until the user put it away. */
  readonly #lines = new Map<string, string>();

  constructor(options: ElsewhereOptions) {
    this.#options = options;
  }

  /** The host has said what a pane is doing, and who else looks at it. */
  heard(sessionId: string, { state, elsewhere }: PaneStateDto): void {
    // It did not say. What it said before may still be so.
    if (state === "unknown" && elsewhere.length === 0) return;
    if (elsewhere.length === 0) return this.forget(sessionId);
    const text = elsewhereText(elsewhere);
    if (this.#lines.get(sessionId) === text && this.#isPutAway(sessionId)) return;
    this.#say(sessionId, text);
  }

  #say(sessionId: string, text: string): void {
    this.#lines.set(sessionId, text);
    pushNotice({
      sessionId,
      key: ELSEWHERE_KEY,
      tone: "info",
      text,
      action: { label: "Use it only here", run: () => void this.#onlyHere(sessionId) },
      ttlMs: STAYS_MS,
    });
    this.#lookAgain(sessionId);
  }

  /** The session is gone, or has lost its connection. */
  forget(sessionId: string): void {
    clearTimeout(this.#looks.get(sessionId));
    this.#looks.delete(sessionId);
    this.#lines.delete(sessionId);
    dismissNotice(sessionId, ELSEWHERE_KEY);
  }

  /** A click on a line takes it away. Nobody is asked any more then. */
  #isPutAway(sessionId: string): boolean {
    if (getNotices(sessionId).some(({ key }) => key === ELSEWHERE_KEY)) return false;
    clearTimeout(this.#looks.get(sessionId));
    this.#looks.delete(sessionId);
    return true;
  }

  stop(): void {
    for (const sessionId of [...this.#looks.keys()]) this.forget(sessionId);
  }

  #lookAgain(sessionId: string): void {
    clearTimeout(this.#looks.get(sessionId));
    this.#looks.set(
      sessionId,
      setTimeout(() => void this.#look(sessionId), LOOK_AGAIN_MS),
    );
  }

  async #look(sessionId: string): Promise<void> {
    if (!this.#options.isLive(sessionId)) return this.forget(sessionId);
    if (this.#isPutAway(sessionId)) return;
    if (this.#options.inView(sessionId)) {
      const said = await (this.#options.ask ?? muxPaneState)(sessionId).catch(() => undefined);
      if (!this.#looks.has(sessionId)) return;
      if (said) this.heard(sessionId, said);
    }
    if (this.#looks.has(sessionId)) this.#lookAgain(sessionId);
  }

  async #onlyHere(sessionId: string): Promise<void> {
    const text = this.#lines.get(sessionId);
    try {
      await (this.#options.endOthers ?? endOtherClients)(sessionId);
      this.forget(sessionId);
    } catch {
      // The line has gone with the click, and they are still there.
      if (text && this.#lines.has(sessionId)) this.#say(sessionId, text);
      pushNotice({
        sessionId,
        key: "end-elsewhere",
        tone: "warning",
        text: "The host did not answer, so the other windows may still be there.",
      });
    }
  }
}
