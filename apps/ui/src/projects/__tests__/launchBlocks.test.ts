// The terminal while the app starts an agent (../startAgent.ts) and after the
// agent has ended, from recordings of real shells: the line the app typed gets
// no header, and the next prompt is an ordinary one.
import assert from "node:assert/strict";
import { test } from "node:test";

import { openMarkedReplay } from "../../terminal/__tests__/blockReplay";
import { screenText, seenBlocks } from "../../terminal/__tests__/blockInspect";
import { paneBusy, sessionFullScreen } from "../../terminal/blocks";
import { getTuiState } from "../../terminal/registry";
import { markAgentStarts } from "../startAgent";
import { LAUNCHES, LINE } from "./launchRecordings";

for (const [name, recording] of Object.entries(LAUNCHES)) {
  test(`${name}: the launch has no header and the prompt after it is a normal one`, async (t) => {
    const replay = await openMarkedReplay(recording, `launch-${name}`);
    t.after(() => replay.close());
    const { sessionId } = replay;
    assert.equal(paneBusy(sessionId).state, "unknown");
    await replay.play(1);
    assert.equal(paneBusy(sessionId).state, "idle", "the app can type now");
    assert.equal(sessionFullScreen(sessionId), false);

    markAgentStarts(sessionId, LINE);
    assert.equal(sessionFullScreen(sessionId), true, "the session is the agent's");

    await replay.play(1);
    assert.ok(screenText(replay.terminal).includes("AGENT-OUTPUT"));
    assert.equal(getTuiState(sessionId)?.agentLaunched, false, "the agent has ended");
    assert.equal(sessionFullScreen(sessionId), false);
    assert.equal(paneBusy(sessionId).state, "idle");
    assert.deepEqual(seenBlocks(sessionId), []);

    await replay.play(1);
    assert.deepEqual(
      seenBlocks(sessionId).map(({ entry, label, exit }) => [entry, label, exit]),
      [["command", "echo normal", 0]],
    );
  });
}
