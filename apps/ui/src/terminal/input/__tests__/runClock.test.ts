// The start time of a session's running command (../runClock.ts) outlives the
// prompt panel, so the elapsed time shown does not restart when the panel is
// mounted again.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runEnded, runStartedAt } from "../runClock";

test("the same command keeps the moment it was first seen", () => {
  assert.equal(runStartedAt("clock-a", 7, 1000), 1000);
  assert.equal(runStartedAt("clock-a", 7, 5000), 1000);
  assert.equal(runStartedAt("clock-a", 7, 9000), 1000);
});

test("another command of the same session starts counting again", () => {
  assert.equal(runStartedAt("clock-b", 1, 1000), 1000);
  assert.equal(runStartedAt("clock-b", 2, 4000), 4000);
  assert.equal(runStartedAt("clock-b", 2, 6000), 4000);
});

test("sessions do not share a clock", () => {
  assert.equal(runStartedAt("clock-c", 1, 1000), 1000);
  assert.equal(runStartedAt("clock-d", 1, 3000), 3000);
  assert.equal(runStartedAt("clock-c", 1, 8000), 1000);
});

test("a command that has ended is forgotten, also when the next one has the same key", () => {
  assert.equal(runStartedAt("clock-e", 0, 1000), 1000);
  runEnded("clock-e");
  assert.equal(runStartedAt("clock-e", 0, 7000), 7000);
  runEnded("clock-never-started");
});

test("only the most recent sessions are remembered", () => {
  assert.equal(runStartedAt("clock-first", 1, 10), 10);
  for (let i = 0; i < 80; i++) runStartedAt(`clock-many-${i}`, 1, 100 + i);
  // Pushed out by the 80 sessions after it: counted from the new moment.
  assert.equal(runStartedAt("clock-first", 1, 999), 999);
  // The latest ones are still known.
  assert.equal(runStartedAt("clock-many-79", 1, 5000), 179);
});
