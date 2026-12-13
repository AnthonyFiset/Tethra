// notices.ts: the store behind the notice strip. A fake clock stands in for
// time, and nothing here needs a page.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  dismissNotice,
  drawnNotices,
  getNotices,
  holdNotice,
  installNotices,
  progressFraction,
  pushNotice,
  setNoticesName,
  setNoticesShown,
  subscribeNotices,
  type Notice,
  type NoticeInput,
} from "../notices";
import { DISPLAY_MARK, displaySafe } from "../pure/displaySafe";

function clock(t: TestContext): { advance(ms: number): void } {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  return { advance: (ms) => t.mock.timers.tick(ms) };
}

type Push = Omit<NoticeInput, "sessionId" | "tone"> & { tone?: NoticeInput["tone"] };

interface Session {
  sessionId: string;
  push(notice: Push): void;
  /** The keys on show, oldest first. */
  keys(): string[];
  texts(): string[];
  dispose(): void;
}

let created = 0;

/** A session with a terminal, on screen unless the test says otherwise. */
function open(t: TestContext, options: { shown?: boolean; sessionId?: string } = {}): Session {
  const sessionId = options.sessionId ?? `notices-${++created}`;
  const disposables: Array<{ dispose(): void }> = [];
  installNotices({ sessionId, onDispose: (d) => disposables.push(d) });
  setNoticesShown(sessionId, options.shown !== false);
  const dispose = (): void => {
    for (const d of disposables.splice(0)) d.dispose();
    setNoticesShown(sessionId, false);
  };
  t.after(dispose);
  return {
    sessionId,
    push: (notice) => pushNotice({ tone: "info", ...notice, sessionId }),
    keys: () => getNotices(sessionId).map((n) => n.key),
    texts: () => getNotices(sessionId).map((n) => n.text),
    dispose,
  };
}

const noop = (): void => undefined;

test("a notice is shown for its own session, as plain data", (t) => {
  clock(t);
  const a = open(t);
  const b = open(t);
  a.push({
    key: "osc52-write",
    tone: "success",
    text: "A program copied 1,204 characters to the clipboard",
  });
  const rows = getNotices(a.sessionId);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { ...rows[0], id: "any" },
    {
      id: "any",
      sessionId: a.sessionId,
      key: "osc52-write",
      tone: "success",
      text: "A program copied 1,204 characters to the clipboard",
    },
  );
  assert.deepEqual(getNotices(b.sessionId), []);
});

test("a notice can offer one action, which runs what its caller gave", (t) => {
  clock(t);
  const s = open(t);
  let ran = 0;
  s.push({
    key: "osc52-read-refused",
    tone: "warning",
    text: "A program asked to read the clipboard. Tethra did not allow it.",
    action: { label: "Settings", run: () => (ran += 1) },
  });
  const [row] = getNotices(s.sessionId);
  assert.equal(row.action?.label, "Settings");
  row.action?.run();
  assert.equal(ran, 1);
});

test("a notice stays four seconds, eight when it offers an action, or the time it asks for", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  s.push({ key: "plain", text: "x" });
  s.push({ key: "with-action", text: "y", action: { label: "Settings", run: noop } });
  s.push({ key: "own-time", text: "z", ttlMs: 1500 });
  advance(1499);
  assert.deepEqual(s.keys(), ["plain", "with-action", "own-time"]);
  advance(1);
  assert.deepEqual(s.keys(), ["plain", "with-action"]);
  advance(2499);
  assert.deepEqual(s.keys(), ["plain", "with-action"]);
  advance(1); // four seconds
  assert.deepEqual(s.keys(), ["with-action"]);
  advance(3999);
  assert.deepEqual(s.keys(), ["with-action"]);
  advance(1); // eight seconds
  assert.deepEqual(s.keys(), []);
});

test("a lifetime that no timer can count does not make the notice vanish at once", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  // A timer given more than 2^31 - 1 milliseconds fires immediately.
  s.push({ key: "forever", text: "x", ttlMs: Number.POSITIVE_INFINITY });
  s.push({ key: "a month", text: "y", ttlMs: 31 * 24 * 3600 * 1000 });
  advance(24 * 3600 * 1000);
  assert.deepEqual(s.keys(), ["forever", "a month"]);

  // A lifetime that is not a time at all falls back to the usual one.
  const other = open(t);
  other.push({ key: "nan", text: "x", ttlMs: Number.NaN });
  other.push({ key: "negative", text: "y", ttlMs: -1 });
  advance(3999);
  assert.deepEqual(other.keys(), ["nan", "negative"]);
  advance(1);
  assert.deepEqual(other.keys(), []);
});

test("a notice with the same key replaces the row where it stands and starts its time again", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  s.push({ key: "a", text: "first" });
  s.push({ key: "b", text: "other" });
  const [rowA, rowB] = getNotices(s.sessionId);
  assert.notEqual(rowA.id, rowB.id);

  advance(3000);
  s.push({ key: "a", text: "second", tone: "warning" });
  assert.deepEqual(s.texts(), ["second", "other"]);
  assert.equal(getNotices(s.sessionId)[0].id, rowA.id, "still the same row");
  assert.equal(getNotices(s.sessionId)[0].tone, "warning");

  advance(1000); // "b" is four seconds old, the new "a" one second
  assert.deepEqual(s.keys(), ["a"]);
  advance(2999);
  assert.deepEqual(s.keys(), ["a"]);
  advance(1);
  assert.deepEqual(s.keys(), []);

  // After a row has left, its key makes a new row.
  s.push({ key: "a", text: "third" });
  assert.notEqual(getNotices(s.sessionId)[0].id, rowA.id);
});

test("a repeat inside its rate limit is not shown, and the limit counts from the last one shown", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  const other = open(t);
  const refused: Push = {
    key: "osc52-read-refused",
    text: "A program asked to read the clipboard. Tethra did not allow it.",
    rateLimitMs: 10_000,
  };
  s.push(refused);
  assert.deepEqual(s.keys(), ["osc52-read-refused"]);

  advance(3000);
  s.push({ ...refused, text: "a repeat" });
  assert.deepEqual(s.texts(), [refused.text], "a repeat does not change the row on show");
  advance(1000);
  assert.deepEqual(s.keys(), [], "nor does it give the row more time");

  advance(5000); // nine seconds after the first
  s.push(refused);
  assert.deepEqual(s.keys(), []);
  other.push(refused);
  assert.deepEqual(other.keys(), ["osc52-read-refused"], "another session has its own limit");
  s.push({ ...refused, key: "osc52-write-off" });
  assert.deepEqual(s.keys(), ["osc52-write-off"], "another key has its own limit");

  advance(1000); // ten seconds after the first, one after the repeat that was not shown
  s.push(refused);
  assert.deepEqual(s.keys(), ["osc52-write-off", "osc52-read-refused"]);
});

test("a notice for a session that is not on screen waits, and its time starts when the session is shown", (t) => {
  const { advance } = clock(t);
  const s = open(t, { shown: false });
  s.push({ key: "a", text: "x" });
  advance(600_000);
  assert.deepEqual(s.keys(), ["a"]);

  setNoticesShown(s.sessionId, true);
  advance(3999);
  assert.deepEqual(s.keys(), ["a"]);
  advance(1);
  assert.deepEqual(s.keys(), []);
});

test("a row whose session is hidden keeps until the session is back, then gets its whole time again", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  s.push({ key: "a", text: "x" });
  advance(3000);
  setNoticesShown(s.sessionId, false);
  advance(600_000);
  assert.deepEqual(s.keys(), ["a"]);

  setNoticesShown(s.sessionId, true);
  setNoticesShown(s.sessionId, true); // told twice: still one clock
  advance(3999);
  assert.deepEqual(s.keys(), ["a"]);
  advance(1);
  assert.deepEqual(s.keys(), []);
});

test("a row under the pointer stays; it leaves once the pointer has gone and the rest of its time is up", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  s.push({ key: "a", text: "x" });
  advance(3000);
  const release = holdNotice(s.sessionId, "a");
  advance(600_000);
  assert.deepEqual(s.keys(), ["a"]);

  release();
  release(); // a second call changes nothing
  advance(999);
  assert.deepEqual(s.keys(), ["a"]);
  advance(1);
  assert.deepEqual(s.keys(), []);

  holdNotice(s.sessionId, "no-such-row")(); // nothing to hold: nothing happens
});

test("a row kept by the pointer and by the keyboard stays until both have let it go", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  s.push({ key: "a", text: "x", action: { label: "Settings", run: noop } });
  advance(7000);
  const pointerLeaves = holdNotice(s.sessionId, "a");
  const keyboardLeaves = holdNotice(s.sessionId, "a");
  advance(600_000);
  assert.deepEqual(s.keys(), ["a"]);

  pointerLeaves();
  pointerLeaves(); // letting go twice does not let go for the keyboard
  advance(600_000);
  assert.deepEqual(s.keys(), ["a"]);

  keyboardLeaves();
  advance(999);
  assert.deepEqual(s.keys(), ["a"]);
  advance(1);
  assert.deepEqual(s.keys(), []);
});

test("a row replaced while the pointer is over it still waits for the pointer", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  s.push({ key: "a", text: "one" });
  const release = holdNotice(s.sessionId, "a");
  s.push({ key: "a", text: "two" });
  advance(600_000);
  assert.deepEqual(s.texts(), ["two"]);

  // The session is hidden and shown again under the pointer: still held.
  setNoticesShown(s.sessionId, false);
  setNoticesShown(s.sessionId, true);
  advance(600_000);
  assert.deepEqual(s.texts(), ["two"]);

  release();
  advance(3999);
  assert.deepEqual(s.keys(), ["a"]);
  advance(1);
  assert.deepEqual(s.keys(), []);
});

test("a notice that shows progress stays until an ordinary one replaces it or it is dismissed", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  s.push({ key: "paste-progress", text: "Pasting 1 MB of 4 MB", progress: { done: 1, total: 4 } });
  advance(600_000);
  assert.deepEqual(getNotices(s.sessionId)[0].progress, { done: 1, total: 4 });

  // Progress has no lifetime, whatever the caller asks for.
  s.push({
    key: "paste-progress",
    text: "Pasting 2 MB of 4 MB",
    progress: { done: 2, total: 4 },
    ttlMs: 10,
  });
  advance(600_000);
  assert.deepEqual(s.texts(), ["Pasting 2 MB of 4 MB"]);
  assert.deepEqual(getNotices(s.sessionId)[0].progress, { done: 2, total: 4 });

  s.push({ key: "paste-progress", text: "Pasted 4 MB" });
  assert.equal(getNotices(s.sessionId)[0].progress, undefined);
  advance(3999);
  assert.deepEqual(s.texts(), ["Pasted 4 MB"]);
  advance(1);
  assert.deepEqual(s.keys(), []);

  s.push({ key: "paste-progress", text: "Pasting", progress: { done: 0, total: 1 } });
  dismissNotice(s.sessionId, "paste-progress");
  assert.deepEqual(s.keys(), []);
});

test("no more than three rows: the oldest leaves first, but a row that shows progress outlasts the others", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  for (const key of ["a", "b", "c"]) s.push({ key, text: key });
  s.push({ key: "a", text: "a again" }); // a row that is replaced pushes no row out
  assert.deepEqual(s.keys(), ["a", "b", "c"]);
  s.push({ key: "d", text: "d" });
  assert.deepEqual(s.keys(), ["b", "c", "d"]);

  const working = open(t);
  working.push({ key: "work", text: "working", progress: { done: 0, total: 1 } });
  for (const key of ["a", "b", "c"]) working.push({ key, text: key });
  assert.deepEqual(working.keys(), ["work", "b", "c"]);

  const allWorking = open(t);
  for (const key of ["w1", "w2", "w3", "w4"]) {
    allWorking.push({ key, text: key, progress: { done: 0, total: 1 } });
  }
  assert.deepEqual(allWorking.keys(), ["w2", "w3", "w4"]);

  // The rows that were pushed out left no clock behind.
  advance(4000);
  assert.deepEqual(s.keys(), []);
  assert.deepEqual(working.keys(), ["work"]);
});

test("dismissing takes the row away at once", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  s.push({ key: "a", text: "x" });
  s.push({ key: "b", text: "y" });
  dismissNotice(s.sessionId, "a");
  assert.deepEqual(s.keys(), ["b"]);
  dismissNotice(s.sessionId, "a"); // already gone
  dismissNotice("no-such-session", "b");
  assert.deepEqual(s.keys(), ["b"]);

  // The dismissed row left no clock behind: a new row under its key gets its
  // own whole time.
  advance(3000);
  s.push({ key: "a", text: "again" });
  advance(1000);
  assert.deepEqual(s.keys(), ["a"]);
  advance(2999);
  assert.deepEqual(s.keys(), ["a"]);
  advance(1);
  assert.deepEqual(s.keys(), []);
});

test("text a program chose cannot hide or reorder what a notice says", (t) => {
  clock(t);
  const s = open(t);
  const text = "copied\u001b[31m ‮evil​\nnext\tline";
  const label = "Set‮tings\u0007";
  s.push({ key: "a", text, action: { label, run: noop } });
  const [row] = getNotices(s.sessionId);
  assert.equal(row.text, `copied[31m ${DISPLAY_MARK}evil${DISPLAY_MARK} next line`);
  assert.equal(row.text, displaySafe(text, 200));
  assert.equal(row.action?.label, `Set${DISPLAY_MARK}tings`);

  s.push({ key: "long", text: "x".repeat(500), action: { label: "y".repeat(100), run: noop } });
  const long = getNotices(s.sessionId)[1];
  assert.equal(long.text, `${"x".repeat(199)}…`);
  assert.equal(long.action?.label, `${"y".repeat(23)}…`);
});

test("subscribers hear of every change, and a session's list is the same object until it changes", (t) => {
  const { advance } = clock(t);
  const s = open(t);
  const other = open(t);
  other.push({ key: "theirs", text: "x", ttlMs: 60_000 });
  let heard = 0;
  const unsubscribe = subscribeNotices(() => (heard += 1));
  t.after(unsubscribe);

  const before = getNotices(s.sessionId);
  const theirs = getNotices(other.sessionId);
  s.push({ key: "a", text: "x" });
  assert.equal(heard, 1);
  const one = getNotices(s.sessionId);
  assert.notEqual(one, before);
  assert.equal(getNotices(s.sessionId), one, "the same list while nothing changes");
  assert.equal(getNotices(other.sessionId), theirs, "another session's list is untouched");
  assert.throws(() => (one as Notice[]).push(one[0]), TypeError);
  assert.throws(() => {
    (one[0] as { text: string }).text = "changed by a reader";
  }, TypeError);

  s.push({ key: "a", text: "x", rateLimitMs: 1000 }); // not shown: no change
  dismissNotice(s.sessionId, "missing");
  assert.equal(heard, 1);

  advance(4000); // the row leaves
  assert.equal(heard, 2);
  assert.deepEqual(getNotices(s.sessionId), []);

  unsubscribe();
  s.push({ key: "b", text: "y" });
  assert.equal(heard, 2);
});

test("a reader cannot change what a row offers or how far its work has got", (t) => {
  clock(t);
  const s = open(t);
  const progress = { done: 1, total: 4 };
  const action = { label: "Cancel", run: noop };
  s.push({ key: "paste-progress", text: "Pasting 1 MB of 4 MB", progress, action });
  const [row] = getNotices(s.sessionId);
  assert.throws(() => {
    (row.progress as { done: number }).done = 4;
  }, TypeError);
  assert.throws(() => {
    (row.action as { label: string }).label = "changed by a reader";
  }, TypeError);

  // The row holds copies: what the caller passed is still the caller's.
  progress.done = 2;
  action.label = "Stop";
  assert.deepEqual(getNotices(s.sessionId)[0].progress, { done: 1, total: 4 });
  assert.equal(getNotices(s.sessionId)[0].action?.label, "Cancel");
});

test("a notice for a session without a terminal is dropped, and disposing a session removes its rows", (t) => {
  const { advance } = clock(t);
  pushNotice({ sessionId: "notices-never-opened", key: "a", tone: "info", text: "x" });
  assert.deepEqual(getNotices("notices-never-opened"), []);

  const s = open(t);
  s.push({ key: "a", text: "x" });
  s.push({ key: "work", text: "y", progress: { done: 0, total: 1 } });
  assert.deepEqual(s.keys(), ["a", "work"]);
  let heard = 0;
  t.after(subscribeNotices(() => (heard += 1)));

  s.dispose();
  assert.deepEqual(s.keys(), []);
  assert.equal(heard, 1);
  s.push({ key: "b", text: "late" });
  assert.deepEqual(s.keys(), [], "nothing is shown for a session that has gone");
  advance(600_000);
  assert.equal(heard, 1, "no clock of the disposed session is left running");
});

test("a session opened again under the same id starts clean", (t) => {
  clock(t);
  const first = open(t, { sessionId: "notices-reopened" });
  first.push({ key: "a", text: "x", rateLimitMs: 60_000 });
  first.dispose();

  const second = open(t, { sessionId: "notices-reopened" });
  assert.deepEqual(second.keys(), []);
  second.push({ key: "a", text: "x", rateLimitMs: 60_000 });
  assert.deepEqual(second.keys(), ["a"], "the old session's rate limit is forgotten");
});

test("the share of work done is a fraction from 0 to 1, whatever the numbers are", () => {
  assert.equal(progressFraction({ done: 1, total: 4 }), 0.25);
  assert.equal(progressFraction({ done: 0, total: 4 }), 0);
  assert.equal(progressFraction({ done: 4, total: 4 }), 1);
  assert.equal(progressFraction({ done: 9, total: 4 }), 1);
  assert.equal(progressFraction({ done: -1, total: 4 }), 0);
  assert.equal(progressFraction({ done: 1, total: 0 }), 0);
  assert.equal(progressFraction({ done: 1, total: -4 }), 0);
  assert.equal(progressFraction({ done: Number.NaN, total: 4 }), 0);
  assert.equal(progressFraction({ done: 1, total: Number.POSITIVE_INFINITY }), 0);
});

test("a row that has gone is drawn in its place while it fades, and new rows go below", () => {
  const row = (id: number, text = `row ${id}`): Notice => ({
    id,
    sessionId: "s",
    key: `key ${id}`,
    tone: "info",
    text,
  });
  const shape = (rows: ReturnType<typeof drawnNotices>): Array<[number, string, boolean]> =>
    rows.map(({ notice, leaving }) => [notice.id, notice.text, leaving]);

  const first = drawnNotices([], [row(1), row(2), row(3)]);
  assert.deepEqual(shape(first), [
    [1, "row 1", false],
    [2, "row 2", false],
    [3, "row 3", false],
  ]);

  // Row 2 has gone, row 3 was replaced where it stood, row 4 is new.
  const second = drawnNotices(first, [row(1), row(3, "changed"), row(4)]);
  assert.deepEqual(shape(second), [
    [1, "row 1", false],
    [2, "row 2", true],
    [3, "changed", false],
    [4, "row 4", false],
  ]);

  // A row that is leaving stays so until the caller drops it.
  const third = drawnNotices(second, [row(4)]);
  assert.deepEqual(shape(third), [
    [1, "row 1", true],
    [2, "row 2", true],
    [3, "changed", true],
    [4, "row 4", false],
  ]);
  assert.deepEqual(drawnNotices([], []), []);
});

test("what concerns every session is said in the one on screen, with the name of its own", (t) => {
  const time = clock(t);
  const front = open(t);
  const behind = open(t, { shown: false });
  setNoticesName(behind.sessionId, "web-\u202e1");
  const copied = (n: number): Push => ({
    key: "copied",
    text: `A program copied ${n}`,
    elsewhere: (name) => `A program in ${name} copied ${n}`,
  });
  behind.push(copied(1));
  behind.push(copied(2));
  behind.push({ key: "other", text: "only here" });
  assert.deepEqual(front.texts(), [`A program in web-${DISPLAY_MARK}1 copied 2`]);
  assert.deepEqual(behind.texts(), ["A program copied 2", "only here"]);
  time.advance(4000);
  assert.deepEqual(front.texts(), []);

  front.push(copied(3));
  assert.deepEqual(front.texts(), ["A program copied 3"], "its own is on screen: once is enough");
  assert.deepEqual(behind.texts().length, 2);
});

test("with no session on screen it waits for the next one that is", (t) => {
  clock(t);
  const one = open(t, { shown: false });
  const other = open(t, { shown: false });
  const read: Push = { key: "read", text: "read", elsewhere: (name) => `read in ${name}` };
  one.push(read);
  other.push(read);
  setNoticesShown(one.sessionId, true);
  assert.deepEqual(one.texts(), ["read", "read in another tab"], "its own, and that of the one without a name");
  setNoticesShown(one.sessionId, false);
  setNoticesShown(other.sessionId, true);
  assert.deepEqual(other.texts(), ["read"], "each is said once");
});
