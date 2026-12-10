// features.ts: what every terminal feature is handed when a terminal is
// created, and the preferences the terminal core reads.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { installFeatures, setTermPref, termPref, type FeatureContext } from "../features";
import { createInputLane } from "../inputLane";
import { getNotices } from "../notices";
import { applyPromptEvent, getPromptState } from "../promptState";

let created = 0;

function install(t: TestContext): { ctx: FeatureContext; sent: string[]; dispose(): void } {
  const sessionId = `features-${++created}`;
  const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
  const sent: string[] = [];
  const decoder = new TextDecoder();
  const lane = createInputLane(sessionId, {
    user: (bytes) => {
      sent.push(decoder.decode(bytes));
    },
    forced: () => Promise.resolve(),
  });
  const disposables: Array<{ dispose(): void }> = [lane];
  const ctx = installFeatures({
    sessionId,
    terminal,
    lane,
    onDispose: (d) => disposables.push(d),
  });
  const dispose = (): void => {
    for (const d of disposables.splice(0)) d.dispose();
  };
  t.after(() => {
    dispose();
    terminal.dispose();
  });
  return { ctx, sent, dispose };
}

test("each preference has its documented value until the user changes it", () => {
  assert.equal(termPref("osc52"), "write");
  assert.equal(termPref("optionKey"), "meta");
  assert.equal(termPref("confirmMultilinePaste"), true);
  assert.equal(termPref("linkOpen"), "cmdClick");
  assert.equal(termPref("screenReaderMode"), false);
  assert.equal(termPref("unicodeWidths"), "legacy");
  assert.equal(termPref("kittyKeyboard"), false);
});

test("a preference that is changed is what every terminal reads from then on", (t) => {
  const { ctx } = install(t);
  t.after(() => {
    setTermPref("osc52", "write");
    setTermPref("confirmMultilinePaste", true);
  });
  setTermPref("osc52", "readWrite");
  assert.equal(termPref("osc52"), "readWrite");
  assert.equal(ctx.pref("osc52"), "readWrite", "a terminal made before the change sees it too");
  assert.equal(termPref("confirmMultilinePaste"), true, "the others keep their values");

  // A value that reads as "no" is a choice like any other, not a missing one.
  setTermPref("confirmMultilinePaste", false);
  assert.equal(termPref("confirmMultilinePaste"), false);
  setTermPref("osc52", "off");
  assert.equal(install(t).ctx.pref("osc52"), "off");
});

test("a feature is handed the session's terminal and lane, and reads preferences through the context", (t) => {
  const { ctx, sent } = install(t);
  assert.match(ctx.sessionId, /^features-\d+$/);
  assert.equal(ctx.terminal.cols, 40);
  ctx.lane.user("k");
  assert.deepEqual(sent, ["k"]);
  assert.equal(ctx.pref("osc52"), "write");
  assert.equal(ctx.pref("confirmMultilinePaste"), true);
});

test("the context reads the session's prompt state, which is forgotten when the session is disposed", (t) => {
  const { ctx, dispose } = install(t);
  assert.equal(ctx.prompt().phase, "unknown");
  applyPromptEvent(ctx.sessionId, { phase: "outputStart" });
  assert.equal(ctx.prompt().phase, "running");
  applyPromptEvent(ctx.sessionId, { phase: "commandEnd" });
  assert.deepEqual(ctx.prompt(), { phase: "prompt", commandEpoch: 1, integrationSeen: true });

  dispose();
  assert.equal(getPromptState(ctx.sessionId).phase, "unknown");
  assert.equal(ctx.prompt().commandEpoch, 0);
});

test("what a feature registers for disposal is disposed with the session", (t) => {
  const { ctx, dispose } = install(t);
  let disposed = 0;
  ctx.onDispose({ dispose: () => (disposed += 1) });
  assert.equal(disposed, 0);
  dispose();
  assert.equal(disposed, 1);
});

test("what a feature tells the user becomes a notice of its own session", (t) => {
  const { ctx, dispose } = install(t);
  ctx.notify({
    key: "osc52-write",
    tone: "success",
    text: "A program copied 12 characters to the clipboard",
  });
  assert.deepEqual(
    getNotices(ctx.sessionId).map(({ sessionId, key, tone, text }) => ({ sessionId, key, tone, text })),
    [
      {
        sessionId: ctx.sessionId,
        key: "osc52-write",
        tone: "success",
        text: "A program copied 12 characters to the clipboard",
      },
    ],
  );

  dispose();
  assert.deepEqual(getNotices(ctx.sessionId), []);
  ctx.notify({ key: "late", tone: "info", text: "after the session has gone" });
  assert.deepEqual(getNotices(ctx.sessionId), []);
});

test("a feature cannot show a notice in another session", (t) => {
  const mine = install(t);
  const other = install(t);
  // A whole notice, session and all, is still a valid argument to notify.
  const forOther = {
    sessionId: other.ctx.sessionId,
    key: "osc52-write",
    tone: "success" as const,
    text: "A program copied 12 characters to the clipboard",
  };
  mine.ctx.notify(forOther);
  assert.deepEqual(getNotices(other.ctx.sessionId), []);
  assert.deepEqual(
    getNotices(mine.ctx.sessionId).map((notice) => notice.sessionId),
    [mine.ctx.sessionId],
  );
});
