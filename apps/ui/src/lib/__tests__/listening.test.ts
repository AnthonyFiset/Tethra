// What is listened to comes once, also where a listener is taken away before
// the page knows of it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { listenUntilStopped, stopForGood } from "../listening";

type Handler = (event: string) => void;

/**
 * The two sides of the app's events, as tauri 2.11 has them. The backend sends
 * an event to the listeners it knows of, by their ids. The page finds them in
 * a table, and into that they come by a script: `run` is when it runs.
 */
function backend() {
  const known = new Set<number>();
  const table = new Map<number, Handler | undefined>();
  const scripts: (() => void)[] = [];
  let ids = 0;
  return {
    known,
    run: () => {
      for (const script of scripts.splice(0)) script();
    },
    emit: (event: string) => {
      for (const id of known) table.get(id)?.(event);
    },
    listen: (handler: Handler): Promise<() => Promise<void>> => {
      const id = ++ids;
      scripts.push(() => table.set(id, handler));
      known.add(id);
      return Promise.resolve(async () => {
        if (!table.has(id)) throw new TypeError("undefined is not an object (listeners[eventId].handlerId)");
        table.set(id, undefined);
        known.delete(id);
        return Promise.resolve();
      });
    },
  };
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("a listener that is replaced before the page knows of it hears nothing and goes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = backend();
  const heard: string[] = [];
  const first = await listenUntilStopped(app.listen, (event) => heard.push(`first ${event}`));
  first();
  await listenUntilStopped(app.listen, (event) => heard.push(`second ${event}`));
  app.run();
  app.emit("one");
  assert.deepEqual(heard, ["second one"]);

  await settled();
  t.mock.timers.tick(50);
  await settled();
  assert.equal(app.known.size, 1, "the backend does not send it anything any more");
  app.emit("two");
  assert.deepEqual(heard, ["second one", "second two"]);
});

test("a listener that the page knows of goes at once", async () => {
  const app = backend();
  const heard: string[] = [];
  const stop = await listenUntilStopped(app.listen, (event) => heard.push(event));
  app.run();
  app.emit("one");
  stop();
  stop();
  await settled();
  assert.equal(app.known.size, 0);
  app.emit("two");
  assert.deepEqual(heard, ["one"]);
});

test("what cannot be taken away is not tried for ever", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let tries = 0;
  const done = stopForGood(() => {
    tries += 1;
    throw new Error("gone");
  });
  for (let i = 0; i < 60; i++) {
    await settled();
    t.mock.timers.tick(50);
  }
  await done;
  assert.equal(tries, 40);
});
