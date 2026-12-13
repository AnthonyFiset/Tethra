// Closing tabs (../closeTabs.ts), with a store of the real kind and hosts that
// answer when the test says so.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import type { PaneStateDto } from "../../lib/ipc";
import type { CloseRunningPref } from "../../lib/prefs";
import type { Busy, Seen } from "../closeDecision";
import { type OpenQuestion, TabCloser, UNDO_MS } from "../closeTabs";
import { countKnown, parseKnown } from "../keptSessions";
import { LOOK_LIMIT_MS, lookInto } from "../paneLook";
import { type NewPane, type Pane, closedPanes, panesInOrder } from "../tabState";
import { WorkspaceStore } from "../workspaceStore";

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

const RUNS: Seen = { state: "running", command: "sleep 300", outlivesTab: true };
const IDLE: Seen = { state: "idle", outlivesTab: true };

async function aWindow(t: TestContext, panes: Record<string, Partial<NewPane>>) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const ended: string[] = [];
  let sessions = 0;
  const store: WorkspaceStore = new WorkspaceStore({
    open: (pane) => Promise.resolve({ sessionId: pane.gen === 1 ? `s-${pane.id}` : `s-${pane.id}-${(sessions += 1)}` }),
    show: () => undefined,
    shown: () => undefined,
    forget: () => undefined,
    over: () => undefined,
    close: () => undefined,
    endShell: (pane) => ended.push(pane.id),
  });
  for (const [id, more] of Object.entries(panes)) {
    store.dispatch({
      t: "openTab",
      tabId: `tab-${id}`,
      at: Date.now(),
      pane: { id, kind: "terminal", hostId: "h", title: id, muxName: `tethra-${id}`, ...more },
    });
  }
  await settle();
  const win = {
    store,
    ended,
    seen: {} as Record<string, Seen | Promise<Seen>>,
    pref: "ask" as CloseRunningPref,
    locked: false,
    asked: undefined as OpenQuestion | undefined,
    order: () => panesInOrder(store.getState()).map((pane) => pane.id),
    over: async () => {
      t.mock.timers.tick(UNDO_MS);
      await settle();
      return ended;
    },
  };
  const closer = new TabCloser({
    store,
    look: (pane) => win.seen[pane.id] ?? IDLE,
    pref: () => win.pref,
    hostName: () => "web-1",
    locked: () => win.locked,
    show: (question) => (win.asked = question),
  });
  return Object.assign(win, { closer });
}

const LOST = { kind: "lost" } as const;

test("an idle tab goes with the key press, and its shell ten seconds later", async (t) => {
  const win = await aWindow(t, { a: {} });
  void win.closer.close(["a"]);
  assert.deepEqual(win.order(), [], "nothing had to be waited for");
  assert.deepEqual(win.ended, []);
  assert.deepEqual(await win.over(), ["a"]);
});

test("a program that runs is asked about, and nothing happens before the answer", async (t) => {
  const win = await aWindow(t, { a: {} });
  win.seen.a = RUNS;
  void win.closer.close(["a"]);
  await settle();
  assert.deepEqual(win.asked?.question.sentences, ["“sleep 300” is still running on web-1."]);
  await win.over();
  assert.deepEqual([win.order(), win.ended], [["a"], []]);
  // The same key again asks nothing new.
  const { id } = win.asked!;
  void win.closer.close(["a"]);
  await settle();
  assert.equal(win.asked?.id, id);

  win.asked!.answer("keep");
  await settle();
  assert.equal(win.asked, undefined);
  assert.deepEqual(win.order(), []);
  assert.deepEqual(await win.over(), []);
});

test("the two other answers: it ends, or the tab stays", async (t) => {
  const win = await aWindow(t, { a: {}, b: {} });
  win.seen.a = win.seen.b = RUNS;
  void win.closer.close(["a"]);
  await settle();
  win.asked!.answer("end");
  await settle();
  void win.closer.close(["b"]);
  await settle();
  win.asked!.answer(null);
  await settle();
  assert.deepEqual(win.order(), ["b"]);
  assert.deepEqual(await win.over(), ["a"]);
});

test("a lock, a lost connection and a click that comes too late are no answers", async (t) => {
  for (const what of ["lock", "lost", "exit", "late"] as const) {
    await t.test(what, async (t) => {
      const win = await aWindow(t, { a: {}, b: {} });
      win.seen.a = RUNS;
      win.store.dispatch({ t: "selectTab", tabId: "tab-b" });
      t.mock.timers.tick(60_000);
      void win.closer.close(["a", "b"]);
      await settle();
      const question = win.asked!;
      if (what === "lock") win.store.dispatch({ t: "lock" });
      if (what === "lost") win.store.dispatch({ t: "ended", sessionId: "s-a", at: Date.now(), end: LOST });
      if (what === "exit") {
        win.store.dispatch({ t: "ended", sessionId: "s-a", at: Date.now(), end: { kind: "exited", status: 0, signal: null, mux_alive: false } });
      }
      if (what === "late") win.locked = true;
      question.answer("end");
      await settle();
      assert.equal(win.asked, undefined, "the question is gone");
      assert.deepEqual(await win.over(), [], "and has ended nothing");
      assert.deepEqual(win.order(), { lock: ["a", "b"], lost: ["a", "b"], exit: ["b"], late: ["a", "b"] }[what]);
    });
  }
});

test("a host that is slow with its answer may lose the connection or be locked away meanwhile", async (t) => {
  for (const what of ["lost", "back", "lock"] as const) {
    await t.test(what, async (t) => {
      const win = await aWindow(t, { a: {} });
      let say: (seen: Seen) => void = () => undefined;
      win.seen.a = new Promise((resolve) => (say = resolve));
      void win.closer.close(["a"]);
      await settle();
      assert.deepEqual(win.order(), ["a"]);
      if (what === "lock") win.locked = true;
      else win.store.dispatch({ t: "ended", sessionId: "s-a", at: Date.now() + 60_000, end: LOST });
      if (what === "back") {
        // Connected again, to another session: what was seen is of no use for it.
        win.store.dispatch({ t: "retryNow", id: "a" });
        await settle();
        assert.equal(win.store.getState().panes.a.status.s, "connected");
      }
      say(IDLE);
      await settle();
      assert.deepEqual(win.order(), what === "lock" ? ["a"] : []);
      if (what !== "lock") assert.deepEqual(win.store.getState().closed?.[0].verdicts, { a: "keepUnseen" });
      assert.deepEqual(await win.over(), []);
    });
  }
});

test("several tabs are closed with one question, and come back together", async (t) => {
  const win = await aWindow(t, { a: {}, b: {}, c: { kind: "local", hostId: "local", muxName: undefined }, d: {} });
  win.seen = { a: RUNS, c: { state: "running", command: "make", outlivesTab: false }, d: { state: "unknown", outlivesTab: true } };
  void win.closer.close(["a", "b", "c", "d"]);
  await settle();
  assert.equal(win.asked?.question.sentences.length, 2);
  win.asked!.answer("end");
  await settle();
  assert.deepEqual(win.store.getState().closed?.flatMap((entry) => Object.values(entry.verdicts)), ["keep", "end", "goes", "keepUnseen"]);
  win.store.dispatch({ t: "reopen" });
  assert.deepEqual(win.order(), ["a", "b", "c", "d"]);
  assert.deepEqual(closedPanes(win.store.getState()), []);
});

test("the settings answer in place of the user, and a wish in so many words before them", async (t) => {
  const win = await aWindow(t, { a: {}, b: {}, c: {} });
  win.seen = { a: RUNS, b: RUNS, c: RUNS };
  win.pref = "detach";
  void win.closer.close(["a"]);
  await settle();
  win.pref = "end";
  void win.closer.close(["b"]);
  void win.closer.close(["c"], "detach");
  await settle();
  assert.equal(win.asked, undefined);
  assert.deepEqual(win.order(), []);
  assert.deepEqual(await win.over(), ["b"]);
});

// --- What is known of a pane ----------------------------------------------------

const HOST = { id: "a", kind: "terminal", hostId: "h", title: "a", muxName: "tethra-a", sessionId: "s", gen: 1, everConnected: true, status: { s: "connected", since: 0, attempts: 0 } } as Pane;
const LOCAL = { ...HOST, kind: "local", muxName: undefined } as Pane;

test("signed marks are believed at once; without them the machine is asked", async () => {
  const look = async (pane: Pane, shell: Busy | null, machine: Partial<PaneStateDto> | Error) => {
    let questions = 0;
    const seen = await lookInto(pane, {
      shell: () => shell,
      machine: () => {
        questions += 1;
        return machine instanceof Error ? Promise.reject(machine) : Promise.resolve(machine as PaneStateDto);
      },
    });
    return [seen, questions];
  };
  const make = { state: "running", command: "make -j8" } as const;
  assert.deepEqual(await look(HOST, { state: "idle" }, {}), [{ state: "idle", outlivesTab: true }, 0]);
  assert.deepEqual(await look(LOCAL, { state: "idle" }, {}), [{ state: "idle", outlivesTab: false }, 0]);
  assert.deepEqual(await look(LOCAL, make, {}), [{ ...make, outlivesTab: false }, 0]);
  // Only the host knows whether it keeps what runs.
  assert.deepEqual(await look(HOST, make, { state: "running", command: "make" }), [{ ...make, outlivesTab: true }, 1]);
  assert.deepEqual(await look(HOST, make, { state: "noTmux" }), [{ ...make, outlivesTab: false }, 1]);
  assert.deepEqual(await look(HOST, make, new Error("no channel")), [{ ...make, outlivesTab: true }, 1]);
  assert.deepEqual(await look(HOST, null, { state: "prompt", command: "zsh" }), [{ state: "idle", outlivesTab: true }, 1]);
  assert.deepEqual(await look(HOST, null, { state: "tui", command: "vim" }), [{ state: "running", command: "vim", outlivesTab: true }, 1]);
  assert.deepEqual(await look(HOST, null, { state: "gone" }), [{ state: "gone", outlivesTab: false }, 1]);
  // tmux is there and could not start: the shell of the tab runs without it.
  assert.deepEqual(await look(HOST, make, { state: "gone" }), [{ ...make, outlivesTab: false }, 1]);
  for (const silent of [{ state: "unknown" }, new Error("no channel")] as const) {
    assert.deepEqual(await look(HOST, null, silent), [{ state: "unknown", outlivesTab: true }, 1]);
    assert.deepEqual(await look(LOCAL, { state: "unknown" }, silent), [{ state: "unknown", outlivesTab: false }, 1]);
  }
});

test("a host that does not answer in time is not known", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let seen: Seen | undefined;
  void Promise.resolve(lookInto(HOST, { shell: () => null, machine: () => new Promise(() => undefined) })).then((what) => (seen = what));
  t.mock.timers.tick(LOOK_LIMIT_MS - 1);
  await settle();
  assert.equal(seen, undefined);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(seen, { state: "unknown", outlivesTab: true });
});

// --- What a host goes on with ---------------------------------------------------

test("a host's count leaves out what a tab shows, and a broken list is an empty one", () => {
  const known = parseKnown(
    JSON.stringify([
      { hostId: "h", name: "tethra-a" },
      { hostId: "h", name: "tethra-b" },
      { hostId: "i", name: "tethra-c" },
      { hostId: "h", name: "tethra-x'; rm" },
      { hostId: 1, name: "tethra-d" },
      null,
    ]),
  );
  assert.equal(known.length, 3);
  assert.deepEqual([...countKnown(known, new Set(["tethra-a", "tethra-c"]))], [["h", 1]]);
  for (const broken of ["", "{", "{}", "null"]) assert.deepEqual(parseKnown(broken), []);
});
