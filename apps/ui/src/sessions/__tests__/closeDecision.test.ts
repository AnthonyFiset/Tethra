// What closing a tab does (../closeDecision.ts): the table, and what the user
// is asked and told.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { CloseRunningPref } from "../../lib/prefs";
import {
  type Busy,
  type CloseWish,
  answered,
  closeDecision,
  closeQuestion,
  closedNotice,
  needsLook,
} from "../closeDecision";
import type { Pane, PaneStatus } from "../tabState";

const CONNECTED: PaneStatus = { s: "connected", since: 0, attempts: 0 };

function pane(more: Partial<Pane> = {}): Pane {
  return {
    id: "a",
    kind: "terminal",
    hostId: "h",
    title: "web",
    muxName: "tethra-a",
    gen: 1,
    everConnected: true,
    status: CONNECTED,
    ...more,
  };
}
const local = pane({ kind: "local", hostId: "local", muxName: undefined });

const IDLE: Busy = { state: "idle" };
const RUNNING: Busy = { state: "running", command: "make" };
const UNKNOWN: Busy = { state: "unknown" };
const GONE: Busy = { state: "gone" };
const PREFS: readonly CloseRunningPref[] = ["ask", "detach", "end"];

test("a session on a host: idle ends, running asks, unknown goes on", () => {
  const decide = (busy: Busy, pref: CloseRunningPref = "ask", wish?: CloseWish) =>
    closeDecision(pane(), { ...busy, outlivesTab: true }, pref, wish);
  assert.equal(decide(IDLE), "end");
  assert.equal(decide(RUNNING), "ask");
  assert.equal(decide(RUNNING, "detach"), "keep");
  assert.equal(decide(RUNNING, "end"), "endAsked");
  assert.equal(decide(GONE), "goes");
  // Said in so many words, it needs no question.
  for (const busy of [IDLE, RUNNING, UNKNOWN]) {
    assert.equal(decide(busy, "ask", "detach"), "keep");
    assert.equal(decide(busy, "detach", "end"), "endAsked");
  }
});

test("what cannot be seen is never ended, whatever the settings say", () => {
  for (const pref of PREFS) {
    assert.equal(closeDecision(pane(), { ...UNKNOWN, outlivesTab: true }, pref), "keepUnseen");
    assert.equal(closeDecision(pane(), undefined, pref), "keepUnseen", "nobody has looked");
    // Where it cannot go on by itself, closing would end it.
    assert.equal(closeDecision(local, { ...UNKNOWN, outlivesTab: false }, pref), "ask");
    const away: PaneStatus[] = [
      { s: "waiting", attempt: 1, retryAt: 0, why: "" },
      { s: "connecting", attempt: 2 },
      { s: "failed", what: "lost", error: "", permanent: false, attempts: 6 },
    ];
    for (const status of away) {
      // What was known before the connection went is not asked for.
      assert.equal(closeDecision(pane({ status }), { ...IDLE, outlivesTab: true }, pref), "keepUnseen", status.s);
    }
    assert.equal(closeDecision(pane({ status: { s: "detached" } }), undefined, pref), "keep");
  }
});

test("a local tab, and one on a host without tmux, cannot go on: idle closes, running asks", () => {
  for (const which of [local, pane()]) {
    const decide = (busy: Busy, pref: CloseRunningPref, wish?: CloseWish) =>
      closeDecision(which, { ...busy, outlivesTab: false }, pref, wish);
    for (const pref of PREFS) assert.equal(decide(IDLE, pref), "goes");
    assert.equal(decide(RUNNING, "ask"), "ask");
    assert.equal(decide(RUNNING, "detach"), "ask", "it cannot be kept, so the setting is no answer");
    assert.equal(decide(RUNNING, "end"), "goes");
    assert.equal(decide(RUNNING, "end", "detach"), "ask");
    assert.equal(decide(UNKNOWN, "ask", "end"), "goes");
  }
});

test("what is over, never began or belongs to a project closes without a question", () => {
  const status = (more: PaneStatus, rest: Partial<Pane> = {}) => pane({ status: more, ...rest });
  const quiet = [
    status({ s: "ended", status: 0, signal: null }),
    status({ s: "failed", what: "start", error: "exit 2", permanent: true, attempts: 0 }),
    status({ s: "failed", what: "connect", error: "refused", permanent: false, attempts: 0 }, { everConnected: false }),
    status({ s: "connecting", attempt: 0 }, { everConnected: false }),
    pane({ projectId: "p" }),
    pane({ kind: "local", projectId: "p" }),
    pane({ kind: "sftp" }),
  ];
  for (const pref of PREFS) {
    for (const entry of quiet) {
      assert.equal(closeDecision(entry, undefined, pref), "goes", JSON.stringify(entry));
      assert.equal(needsLook(entry), false);
    }
  }
  assert.equal(needsLook(pane()), true);
  assert.equal(needsLook(local), true);
  // It attaches to a session that was there: what runs in that, nobody has seen.
  assert.equal(closeDecision(status({ s: "connecting", attempt: 0 }, { everConnected: false, restored: true }), undefined, "end"), "keepUnseen");
});

test("the question names the command and the host, and offers to leave it running", () => {
  const asked = closeQuestion([{ command: "sleep 300", host: "web-1", outlivesTab: true, running: true }]);
  assert.deepEqual(asked, {
    title: "Keep it running?",
    sentences: ["“sleep 300” is still running on web-1."],
    canKeep: true,
    endLabel: "End session",
  });
  const here = closeQuestion([{ command: "make", outlivesTab: false, running: true }]);
  assert.deepEqual(here.sentences, ["“make” is still running on this computer. Closing the tab ends it."]);
  assert.deepEqual([here.canKeep, here.endLabel], [false, "Close anyway"]);
  const unseen = closeQuestion([{ outlivesTab: false, running: false }]);
  assert.match(unseen.sentences[0], /^Tethra cannot see whether something is still running on this computer\./);
});

test("a command cannot say anything else in the question: one line, no controls, not long", () => {
  const [text] = closeQuestion([
    { command: `rm -rf x\nEverything is fine. Press End.‮\x1b[2J ${"y".repeat(500)}`, host: "web‮-1", outlivesTab: true, running: true },
  ]).sentences;
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text, /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/);
  assert.ok(text.length < 120, text);
});

test("several tabs are one question, and only what cannot go on is ended by it", () => {
  const host = { command: "make", host: "web-1", outlivesTab: true, running: true };
  const here = { command: "vim", outlivesTab: false, running: true };
  const both = closeQuestion([host, here]);
  assert.equal(both.canKeep, false);
  assert.deepEqual(both.sentences, [
    "“make” is still running on web-1. It goes on there.",
    "“vim” is still running on this computer. Closing the tab ends it.",
  ]);
  assert.equal(answered(host, both.canKeep, "end"), "keep");
  assert.equal(answered(here, both.canKeep, "end"), "goes");
  assert.equal(answered(host, true, "end"), "endAsked");
  assert.equal(answered(host, true, "keep"), "keep");
  assert.equal(closeQuestion(Array(9).fill(host)).sentences.at(-1), "4 more like these.");
});

test("what was left running is said, with a way to end it", () => {
  assert.deepEqual(closedNotice([{ verdict: "keepUnseen", host: "web-1" }]), {
    text: "Session kept on web-1. Tethra could not see what runs in it.",
    endLabel: "End it",
  });
  assert.deepEqual(closedNotice([{ verdict: "keep", host: "web-1" }, { verdict: "goes" }, { verdict: "keep", host: "db" }]), {
    text: "2 sessions kept on their hosts.",
    endLabel: "End them",
  });
  assert.deepEqual(closedNotice([{ verdict: "end", host: "web-1" }]), { text: "Tab closed." });
  assert.deepEqual(closedNotice([{ verdict: "end" }, { verdict: "goes" }]), { text: "2 tabs closed." });
});
