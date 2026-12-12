/**
 * The window and the menu bar know the same shortcuts. Which of the two gets a
 * key press is up to the system, and if it is both, "Close Tab" would close
 * two tabs and "Zoom Pane" would do nothing at all. A command that has just
 * come one way is therefore not taken the other way too.
 */
export const ECHO_MS = 200;

export type CommandSource = "keys" | "menu";

export class CommandEcho {
  #last: { id: string; source: CommandSource; at: number } | undefined;

  /** False when this is the same press once more. `at` in milliseconds. */
  accept(id: string, source: CommandSource, at: number): boolean {
    const last = this.#last;
    if (last && last.id === id && last.source !== source && at - last.at < ECHO_MS) {
      this.#last = undefined;
      return false;
    }
    this.#last = { id, source, at };
    return true;
  }
}
