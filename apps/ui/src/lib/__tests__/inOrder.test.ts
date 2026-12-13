// Keys reach the shell in the order they were pressed in, however long each of
// them is on its way.
import assert from "node:assert/strict";
import { test } from "node:test";

import { oneAfterAnother } from "../inOrder";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("what was sent first arrives first, also where that takes longer", async () => {
  const inOrder = oneAfterAnother();
  let arrived = "";
  const keys = "qrstuvw";
  const sent = [...keys].map((key, at) =>
    inOrder("a", async () => {
      await pause(keys.length - at);
      arrived += key;
    }),
  );
  await Promise.all(sent);
  assert.equal(arrived, keys);
});

test("one that fails says so and holds up none behind it, and no other session waits", async () => {
  const inOrder = oneAfterAnother();
  const arrived: string[] = [];
  let free: () => void = () => undefined;
  const held = inOrder("a", () => new Promise((resolve) => (free = resolve)));
  const failed = inOrder("a", () => Promise.reject(new Error("gone")));
  const last = inOrder("a", async () => void arrived.push("a"));
  await inOrder("b", async () => void arrived.push("b"));
  assert.deepEqual(arrived, ["b"]);
  free();
  await held;
  await assert.rejects(failed, /gone/);
  await last;
  assert.deepEqual(arrived, ["b", "a"]);
});
