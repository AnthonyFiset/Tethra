import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { onFacesArrived, type Faces } from "../arrivals";

/** A page with four files of a font, and the one event WebKit sends. */
function page(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let began = () => {};
  const faces: Array<{ status: FontFaceLoadStatus }> = Array.from({ length: 4 }, () => ({
    status: "unloaded",
  }));
  const fonts: Faces = {
    [Symbol.iterator]: () => faces[Symbol.iterator](),
    addEventListener: (_type, listener) => {
      began = listener;
    },
  };
  const counted = { times: 0 };
  onFacesArrived(fonts, () => (counted.times += 1));
  return { faces, counted, begin: () => began(), pass: (ms: number) => t.mock.timers.tick(ms) };
}

test("a file that arrives is announced once, however often its start was", (t) => {
  const { faces, counted, begin, pass } = page(t);
  for (let i = 0; i < 50; i += 1) begin();
  pass(200);
  assert.equal(counted.times, 0, "still on its way");
  // WebKit calls a face that is about to load an error for a moment.
  faces[0].status = "error";
  pass(50);
  faces[0].status = "loaded";
  pass(1000);
  assert.equal(counted.times, 1);
  begin();
  faces[1].status = "loaded";
  faces[2].status = "loaded";
  pass(50);
  assert.equal(counted.times, 2, "two at once");
});

test("a file that never comes is not waited for without end", (t) => {
  const { faces, counted, begin, pass } = page(t);
  begin();
  pass(5000);
  // No longer looked at.
  faces[0].status = "loaded";
  pass(5000);
  assert.equal(counted.times, 0);
  // What came in between is announced with the next.
  begin();
  pass(50);
  assert.equal(counted.times, 1);
});
