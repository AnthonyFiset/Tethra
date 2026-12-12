// features.ts: what every terminal feature is handed when a terminal is
// created.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { getPref, resetPref, setPref } from "../../lib/prefs";
import { TERMINAL_CAPS } from "../capabilities";
import { installFeatures, type FeatureContext } from "../features";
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
    send: () => Promise.resolve(),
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

test("a feature reads and writes the preferences that Settings shows", (t) => {
  const { ctx } = install(t);
  t.after(() => {
    resetPref("osc52");
    resetPref("confirmMultilinePaste");
  });
  assert.equal(ctx.pref("osc52"), "write");
  assert.equal(ctx.pref("confirmMultilinePaste"), true);

  setPref("osc52", "off");
  assert.equal(ctx.pref("osc52"), "off", "a terminal that is already open follows the change");
  assert.equal(install(t).ctx.pref("osc52"), "off");

  ctx.setPref("confirmMultilinePaste", false);
  assert.equal(getPref("confirmMultilinePaste"), false);
  assert.equal(
    localStorage.getItem("tethra.terminal.confirmMultilinePaste"),
    "0",
    "a choice made in the terminal is kept for the next start",
  );
});

test("Settings is told that the clipboard, paste, Option key and link choices do something", () => {
  assert.equal(TERMINAL_CAPS.osc52, true);
  assert.equal(TERMINAL_CAPS.confirmPaste, true);
  assert.equal(TERMINAL_CAPS.optionKey, true);
  assert.equal(TERMINAL_CAPS.linkOpen, true);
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
