// promptState.ts: where a session's shell is (at its prompt, or running a
// command), fed by the block events of that session.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  applyPromptEvent,
  getPromptState,
  installPromptState,
  type PromptEvent,
} from "../promptState";

let created = 0;

/** A session with prompt state, forgotten again when the test ends. */
function session(t: TestContext): { sessionId: string; dispose(): void } {
  const sessionId = `prompt-${++created}`;
  const disposables: Array<{ dispose(): void }> = [];
  installPromptState({ sessionId, onDispose: (d) => disposables.push(d) });
  const dispose = (): void => {
    for (const d of disposables.splice(0)) d.dispose();
  };
  t.after(dispose);
  return { sessionId, dispose };
}

const verified = (bracketedPaste: boolean | null): PromptEvent["integration"] => ({
  bracketed_paste: bracketedPaste,
});

test("a session starts with nothing known about its shell", (t) => {
  const { sessionId } = session(t);
  assert.deepEqual(getPromptState(sessionId), {
    phase: "unknown",
    commandEpoch: 0,
    integrationSeen: false,
  });
});

test("the phase follows the marks: prompt, running, and back to the prompt", (t) => {
  const { sessionId } = session(t);
  const phaseAfter = (phase: PromptEvent["phase"]): string => {
    applyPromptEvent(sessionId, { phase });
    return getPromptState(sessionId).phase;
  };
  assert.equal(phaseAfter("promptStart"), "prompt");
  assert.equal(phaseAfter("commandStart"), "prompt");
  assert.equal(phaseAfter("outputStart"), "running");
  assert.equal(phaseAfter("commandEnd"), "prompt");
  assert.equal(phaseAfter("promptStart"), "prompt");
  // A hook that reports no prompt marks at all still shows a command running.
  assert.equal(phaseAfter("outputStart"), "running");
});

test("only a command end advances the command epoch", (t) => {
  const { sessionId } = session(t);
  const epochAfter = (phase: PromptEvent["phase"]): number => {
    applyPromptEvent(sessionId, { phase });
    return getPromptState(sessionId).commandEpoch;
  };
  assert.equal(epochAfter("promptStart"), 0);
  assert.equal(epochAfter("commandStart"), 0);
  assert.equal(epochAfter("outputStart"), 0);
  assert.equal(epochAfter("commandEnd"), 1);
  assert.equal(epochAfter("promptStart"), 1);
  assert.equal(epochAfter("outputStart"), 1);
  assert.equal(epochAfter("commandEnd"), 2);
});

test("any mark shows that the shell reports its state", (t) => {
  for (const phase of ["promptStart", "commandStart", "outputStart", "commandEnd"] as const) {
    const { sessionId } = session(t);
    assert.equal(getPromptState(sessionId).integrationSeen, false);
    applyPromptEvent(sessionId, { phase });
    assert.equal(getPromptState(sessionId).integrationSeen, true, phase);
  }
});

test("the line editor's bracketed-paste state is what the latest prompt start reported", (t) => {
  const { sessionId } = session(t);
  const read = (): boolean | undefined => getPromptState(sessionId).shellBracketedPaste;
  assert.equal(read(), undefined);

  applyPromptEvent(sessionId, { phase: "promptStart", integration: verified(false) });
  assert.equal(read(), false);
  // The other marks carry no such report and leave it alone.
  applyPromptEvent(sessionId, { phase: "commandStart", integration: null });
  applyPromptEvent(sessionId, { phase: "outputStart" });
  applyPromptEvent(sessionId, { phase: "commandEnd" });
  assert.equal(read(), false);

  applyPromptEvent(sessionId, { phase: "promptStart", integration: verified(true) });
  assert.equal(read(), true);
  // A prompt whose hook does not say is unknown again, not the old answer.
  applyPromptEvent(sessionId, { phase: "promptStart", integration: verified(null) });
  assert.equal(read(), undefined);
});

test("a session whose marks are not verified never claims to know the paste state", (t) => {
  const { sessionId } = session(t);
  applyPromptEvent(sessionId, { phase: "promptStart", integration: verified(false) });
  applyPromptEvent(sessionId, { phase: "outputStart" });
  applyPromptEvent(sessionId, { phase: "commandEnd" });
  // The same shape an event has today, and the shape of an unverified one.
  applyPromptEvent(sessionId, { phase: "promptStart" });
  assert.equal(getPromptState(sessionId).shellBracketedPaste, undefined);
  applyPromptEvent(sessionId, { phase: "promptStart", integration: verified(false) });
  applyPromptEvent(sessionId, { phase: "promptStart", integration: null });
  assert.deepEqual(getPromptState(sessionId), {
    phase: "prompt",
    commandEpoch: 1,
    integrationSeen: true,
  });
});

test("a state that was read earlier does not change under its reader", (t) => {
  const { sessionId } = session(t);
  applyPromptEvent(sessionId, { phase: "outputStart" });
  const before = getPromptState(sessionId);
  applyPromptEvent(sessionId, { phase: "commandEnd" });
  assert.equal(before.phase, "running");
  assert.equal(before.commandEpoch, 0);
  assert.equal(getPromptState(sessionId).commandEpoch, 1);
  assert.throws(() => {
    (before as { phase: string }).phase = "prompt";
  }, TypeError);
});

test("a session without prompt state reads as unknown, and events for it are ignored", (t) => {
  assert.deepEqual(getPromptState("prompt-never-installed"), {
    phase: "unknown",
    commandEpoch: 0,
    integrationSeen: false,
  });
  applyPromptEvent("prompt-never-installed", { phase: "commandEnd" });
  assert.equal(getPromptState("prompt-never-installed").commandEpoch, 0);

  const { sessionId, dispose } = session(t);
  applyPromptEvent(sessionId, { phase: "commandEnd" });
  assert.equal(getPromptState(sessionId).commandEpoch, 1);
  dispose();
  assert.equal(getPromptState(sessionId).phase, "unknown");
  applyPromptEvent(sessionId, { phase: "commandEnd" });
  assert.equal(getPromptState(sessionId).commandEpoch, 0);
});
