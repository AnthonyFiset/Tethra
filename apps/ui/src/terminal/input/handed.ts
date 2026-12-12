// What the box has given to its session, and what of that is still on its way.
//
// A question to the shell is typed by the backend and not by the box, so it has
// to wait until the session has everything from before it. A paste can have to
// wait as well, until the line is ready for it, and the line may be waiting for
// the answer to a question. So a paste counts from the moment its turn has
// come: before that it has written nothing, and whoever waited for it would
// wait for ever.

type Prepare = () => Promise<void>;

export class Handed {
  private last: Promise<unknown> = Promise.resolve();
  private held = 0;

  /** `sent` settles when the session has what was sent. */
  add(sent: Promise<unknown>): void {
    this.last = Promise.allSettled([this.last, sent]);
  }

  /**
   * Starts a paste, and hands it the `prepare` to call before its first byte.
   * Without one, its turn is now.
   */
  paste(start: (prepare?: Prepare) => Promise<unknown>, prepare?: Prepare): void {
    if (!prepare) {
      this.add(start());
      return;
    }
    let waits = true;
    this.held += 1;
    const goesOn = () => {
      if (waits) this.held -= 1;
      waits = false;
    };
    const pasted = start(async () => {
      await prepare();
      goesOn();
      this.add(pasted);
    });
    void pasted.then(goesOn, goesOn);
  }

  /** A paste waits for its turn. It is the only one there is, and has written nothing. */
  get holdsPaste(): boolean {
    return this.held > 0;
  }

  /** Settles once the session has all that was given to it so far. */
  arrived(): Promise<unknown> {
    return this.last;
  }
}
