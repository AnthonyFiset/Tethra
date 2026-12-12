/**
 * Listeners that can be taken away at any moment.
 *
 * The page learns of a new listener by a script that the backend runs in it,
 * and `listen` can be done before that script has run. Whoever takes the
 * listener away in between gets an error, and the listener stays for as long
 * as the page does. With the one that is set up in its place everything comes
 * twice: all the output of every terminal, for one.
 */

/** What `listen` gives to take the listener away. */
type Stop = () => unknown;

/** Two seconds, which is far longer than that script takes. */
const TRIES = 40;
const PAUSE_MS = 50;

/** Takes a listener away, also one that the page does not know of yet. */
export async function stopForGood(stop: Stop): Promise<void> {
  for (let left = TRIES; left > 0; left--) {
    try {
      await stop();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
  }
}

/** Listens until the function it gives is called. The handler hears nothing after that. */
export async function listenUntilStopped<E>(
  listen: (handler: (event: E) => void) => Promise<Stop>,
  handler: (event: E) => void,
): Promise<() => void> {
  let over = false;
  const stop = await listen((event) => {
    if (!over) handler(event);
  });
  return () => {
    if (over) return;
    over = true;
    void stopForGood(stop);
  };
}
