// What the shell of a tab says about itself (../paneLook.ts), from real
// recordings played through the real terminal and the real block tracker.
import assert from "node:assert/strict";
import { test } from "node:test";

import { NESTED_SHELL_SESSION } from "../../terminal/__tests__/blockRecordingNestedShell";
import { RECORDING_KEY, SHELL_RECORDINGS } from "../../terminal/__tests__/blockRecordingsShell";
import { openMarkedReplay, openReplay } from "../../terminal/__tests__/blockReplay";
import { paneBusy, seedPromptState } from "../../terminal/blocks";
import { shellSays } from "../paneLook";

test("a shell that signs its marks is believed, at its prompt and while something runs", async (t) => {
  const replay = await openMarkedReplay(SHELL_RECORDINGS.z24_failed_then_ok, "look-signed");
  t.after(() => replay.close());
  assert.equal(shellSays(replay.sessionId), null, "it has said nothing yet");
  await replay.play();
  assert.deepEqual(shellSays(replay.sessionId), { state: "idle" });
  await replay.feed(`sleep 9\r\n\x1b]133;C;cmdline_url=sleep 9;k=${RECORDING_KEY}\x07`);
  assert.deepEqual(shellSays(replay.sessionId), { state: "running", command: "sleep 9" });
  // The program prints what a shell prints at its prompt. It has no key.
  await replay.feed("\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;B\x07");
  assert.deepEqual(shellSays(replay.sessionId), { state: "running", command: "sleep 9" });
});

test("marks that anybody can print are not believed: the machine is asked", async (t) => {
  const replay = await openReplay(NESTED_SHELL_SESSION, "look-plain");
  t.after(() => replay.close());
  const { lines } = NESTED_SHELL_SESSION;
  for (const line of lines) {
    await replay.play(line);
    assert.equal(shellSays(replay.sessionId), null);
  }
  assert.notEqual(paneBusy(replay.sessionId).state, "unknown", "they did say something");
});

test("what the app was told when it reattached is old by now: the machine is asked again", async (t) => {
  const replay = await openMarkedReplay(SHELL_RECORDINGS.z24_failed_then_ok, "look-seed");
  t.after(() => replay.close());
  seedPromptState(replay.sessionId, { state: "prompt" });
  assert.equal(paneBusy(replay.sessionId).state, "idle");
  assert.equal(shellSays(replay.sessionId), null);
});
