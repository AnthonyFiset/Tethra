// The start time of a session's running command (../runClock.ts) outlives the
// prompt panel, so the elapsed time shown does not restart when the panel is
// mounted again. It also outlives the marks the command is followed by: a
// program that clears the screen removes them, and the command is then
// reported without a key and without a name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runCommandText, runEnded, runStartedAt } from "../runClock";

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

test("a session that starts its next command pushes no other session out", () => {
  for (let i = 0; i < 64; i++) runStartedAt(`clock-keep-${i}`, 1, 1000 + i);
  // Not a new session: nothing has to make room for it.
  assert.equal(runStartedAt("clock-keep-5", 2, 5000), 5000);
  for (let i = 0; i < 64; i++) {
    if (i !== 5) assert.equal(runStartedAt(`clock-keep-${i}`, 1, 9000), 1000 + i, `clock-keep-${i}`);
  }
  // Its command is the newest now, so it is the last to make room.
  assert.equal(runStartedAt("clock-keep-0", 2, 6000), 6000);
  runStartedAt("clock-one-more", 1, 7000);
  assert.equal(runStartedAt("clock-keep-0", 2, 9000), 6000);
});

test("a command that can no longer be told apart goes on counting", () => {
  assert.equal(runStartedAt("clock-f", 7, 1000), 1000);
  // The program cleared the screen: nothing identifies the command now.
  assert.equal(runStartedAt("clock-f", undefined, 4000), 1000);
  assert.equal(runStartedAt("clock-f", undefined, 9000), 1000);
  // Seen again under its key: still the same command.
  assert.equal(runStartedAt("clock-f", 7, 12_000), 1000);
  // The next command has another key and starts counting again.
  assert.equal(runStartedAt("clock-f", 8, 15_000), 15_000);
});

test("it keeps the name it was last seen under", () => {
  assert.equal(runCommandText("clock-g"), "");
  runStartedAt("clock-g", 3, 1000, "npm run dev");
  assert.equal(runCommandText("clock-g"), "npm run dev");
  // Reported without a key and without a name: the name it had stays.
  runStartedAt("clock-g", undefined, 4000);
  assert.equal(runCommandText("clock-g"), "npm run dev");
  runStartedAt("clock-g", 3, 5000, "");
  assert.equal(runCommandText("clock-g"), "npm run dev");
  // A name read later replaces it.
  runStartedAt("clock-g", 3, 6000, "npm run dev -- --host");
  assert.equal(runCommandText("clock-g"), "npm run dev -- --host");
  // Another command does not inherit it.
  assert.equal(runStartedAt("clock-g", 4, 8000), 8000);
  assert.equal(runCommandText("clock-g"), "");
});

test("a command first seen without a key counts from that moment, and ends like any other", () => {
  assert.equal(runStartedAt("clock-h", undefined, 2000), 2000);
  assert.equal(runStartedAt("clock-h", undefined, 6000), 2000);
  assert.equal(runCommandText("clock-h"), "");
  // A command that has a key is another command.
  assert.equal(runStartedAt("clock-h", 5, 7000, "make"), 7000);
  assert.equal(runCommandText("clock-h"), "make");
  runEnded("clock-h");
  assert.equal(runCommandText("clock-h"), "");
  assert.equal(runStartedAt("clock-h", undefined, 9000), 9000);
});
