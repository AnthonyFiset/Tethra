// What the store does when tabs change (../workspaceStore.ts): which session
// is opened for whom, when, and what is closed. The ports are a host that
// answers when the test says so.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import type { TerminalEnd } from "../../lib/generated/TerminalEnd";
import type { TerminalEvent } from "../../lib/generated/TerminalEvent";
import { connectErrorIsPermanent, connectErrorText } from "../connectError";
import { KEPT_LIMIT, SessionEvents } from "../sessionEvents";
import {
  BACKOFF_MS,
  type CloseVerdict,
  MAX_AUTO_ATTEMPTS,
  type NewPane,
  type Pane,
  closedPanes,
  panesInOrder,
} from "../tabState";
import { CONNECTS_PER_HOST, WorkspaceStore } from "../workspaceStore";

interface Asked {
  pane: Pane;
  answer: (sessionId?: string) => Promise<string>;
  refuse: (why: string) => Promise<void>;
}

/** Lets everything that waits for an answer go on. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function aWindow(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const asked: Asked[] = [];
  const log: string[] = [];
  /** Sessions the backend has and nobody has ended. */
  const alive = new Set<string>();
  const terminals = new Set<string>();
  /** Sessions in which a program is known to run. */
  const running = new Set<string>();
  const shellsOver: string[] = [];
  const hidden: string[] = [];
  let sessions = 0;
  const store: WorkspaceStore = new WorkspaceStore({
    open: (pane) =>
      new Promise((resolve, reject) => {
        log.push(`open ${pane.id}`);
        asked.push({
          pane,
          answer: async (sessionId = `s${(sessions += 1)}`) => {
            alive.add(sessionId);
            resolve({ sessionId });
            await settle();
            return sessionId;
          },
          refuse: async (why) => {
            reject(new Error(why));
            await settle();
          },
        });
      }),
    show: (pane, { sessionId }) => {
      terminals.add(sessionId);
      store.events.listen(sessionId, (event) => {
        log.push(`${pane.id} gets ${event.kind === "data" ? event.data : event.kind}`);
        if (event.kind === "closed") {
          alive.delete(sessionId);
          store.dispatch({ t: "ended", sessionId, at: Date.now(), end: event.end });
        }
      });
    },
    shown: (pane) => log.push(`shown ${pane.id}`),
    forget: (pane) => {
      log.push(`forget ${pane.sessionId}`);
      running.delete(pane.sessionId ?? "");
      assert.ok(terminals.delete(pane.sessionId ?? ""), "a terminal was given up twice");
    },
    over: (pane) => void log.push(`over ${pane.sessionId}`),
    close: (_kind, sessionId) => {
      log.push(`close ${sessionId}`);
      alive.delete(sessionId);
    },
    endShell: (pane, onlyIdle) =>
      log.push(`end ${pane.muxName}${onlyIdle ? " if nothing runs in it" : ""}`),
    shellOver: (pane) => shellsOver.push(pane.id),
    hidden: (pane) => hidden.push(pane.id),
    runs: (pane) => running.has(pane.sessionId ?? ""),
  });
  const openTab = (id: string, more: Partial<NewPane> = {}): void =>
    store.dispatch({
      t: "openTab",
      tabId: `tab-${id}`,
      at: Date.now(),
      pane: { id, kind: "terminal", hostId: `host-${id}`, title: id, muxName: `tethra-${id}`, ...more },
    });
  return {
    store,
    asked,
    log,
    alive,
    running,
    shellsOver,
    hidden,
    terminals,
    openTab,
    /** The last request of a pane for a session. */
    last: (id: string): Asked => {
      const found = asked.filter((entry) => entry.pane.id === id).at(-1);
      assert.ok(found, `${id} has not asked for a session`);
      return found;
    },
    end: (sessionId: string, end: TerminalEnd): void =>
      store.events.deliver(sessionId, { kind: "closed", end }),
    say: (sessionId: string, data: string): void =>
      store.events.deliver(sessionId, { kind: "data", data, dropped: false }),
    state: (id: string) => store.getState().panes[id]?.status.s,
    order: () => panesInOrder(store.getState()).map((pane) => pane.id),
    /** What has happened since the last time. */
    since: (): string[] => log.splice(0),
    pass: async (ms: number): Promise<void> => {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

const LOST: TerminalEnd = { kind: "lost" };
const EXIT: TerminalEnd = { kind: "exited", status: 0, signal: null, mux_alive: false };

test("exit in one of three hosts: its tab goes, the other two keep theirs, and nobody connects", async (t) => {
  const win = aWindow(t);
  for (const id of ["a", "b", "c"]) win.openTab(id);
  const [a, b] = [await win.last("a").answer(), await win.last("b").answer(), await win.last("c").answer()];
  await win.pass(60_000);
  win.since();
  win.end(a, EXIT);
  await win.pass(120_000);
  assert.deepEqual(win.order(), ["b", "c"]);
  // The shell is gone, so there is nothing to end. Closing the session is for
  // what it leaves at the backend: its tunnels hold on to their ports.
  assert.deepEqual(win.since(), ["a gets closed", `forget ${a}`, `close ${a}`]);
  win.say(b, "hello");
  assert.deepEqual(win.since(), ["b gets hello"]);
});

test("a lost connection waits, connects for the same pane, and leaves the old terminal in view until then", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  win.openTab("b");
  const a = await win.last("a").answer();
  await win.last("b").answer();
  await win.pass(60_000);
  win.since();
  win.end(a, LOST);
  await win.pass(BACKOFF_MS[0] - 1);
  assert.deepEqual(win.since(), ["a gets closed", `over ${a}`]);
  await win.pass(1);
  assert.deepEqual(win.since(), ["open a"]);
  assert.ok(win.terminals.has(a), "what it last said can still be read");
  assert.equal(win.last("a").pane.muxName, "tethra-a");
  const again = await win.last("a").answer();
  assert.deepEqual(win.since(), [`forget ${a}`, `close ${a}`, "shown a"]);
  assert.deepEqual(win.order(), ["a", "b"]);
  assert.equal(win.store.getState().panes.a.sessionId, again);
  assert.equal(win.store.getState().active, "tab-b");
});

test("a session that comes back under its id comes to the terminal it had", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const a = await win.last("a").answer();
  await win.pass(60_000);
  win.end(a, LOST);
  await win.pass(BACKOFF_MS[0]);
  assert.equal(win.last("a").pane.sessionId, a, "what to ask for");
  win.since();
  // The backend is quicker with the first output than with its answer.
  win.say(a, "screen");
  assert.deepEqual(win.since(), []);
  assert.equal(await win.last("a").answer(a), a);
  assert.deepEqual(win.since(), ["a gets screen", "shown a"], "no terminal is given up and none closed");
  assert.deepEqual([...win.terminals], [a]);
  win.say(a, "more");
  assert.deepEqual(win.since(), ["a gets more"]);
  win.end(a, LOST);
  assert.equal(win.state("a"), "waiting", "and it can be lost again");
});

test("a session that ends before the answer about it is over all the same", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const a = await win.last("a").answer();
  await win.pass(60_000);
  win.end(a, LOST);
  await win.pass(BACKOFF_MS[0]);
  win.end(a, LOST);
  await win.last("a").answer(a);
  assert.notEqual(win.state("a"), "connected");
  assert.ok(win.terminals.has(a));
});

test("an attempt that fails leaves the terminal, and the next one can bring the session back", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const a = await win.last("a").answer();
  await win.pass(60_000);
  win.end(a, LOST);
  await win.pass(BACKOFF_MS[0]);
  win.since();
  win.say(a, "half a screen");
  await win.last("a").refuse("I/O error: no route to host");
  assert.ok(win.terminals.has(a));
  await win.pass(BACKOFF_MS[1]);
  assert.deepEqual(win.since(), ["open a"]);
  await win.last("a").answer(a);
  win.say(a, "screen");
  assert.deepEqual(win.since(), ["shown a", "a gets screen"]);
});

test("a vault locked during the attempt keeps the terminal and leaves no session", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const a = await win.last("a").answer();
  await win.pass(60_000);
  win.end(a, LOST);
  await win.pass(BACKOFF_MS[0]);
  win.since();
  win.say(a, "screen");
  win.store.dispatch({ t: "lock" });
  assert.deepEqual(win.since(), []);
  await win.last("a").answer(a);
  assert.deepEqual(win.since(), [`close ${a}`]);
  assert.deepEqual([[...win.terminals], win.alive.size], [[a], 0]);
});

test("after the unlock a pane gets its session back in the terminal it has", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const a = await win.last("a").answer();
  win.store.dispatch({ t: "lock" });
  win.store.dispatch({ t: "unlock" });
  // The backend says that it has closed the old connection when it gets to it,
  // and by then the pane waits for the new one under the same id.
  win.say(a, "of the old one");
  win.store.events.deliver(a, { kind: "closed", end: { kind: "closed" } });
  win.say(a, "screen");
  win.since();
  assert.equal(win.last("a").pane.sessionId, a);
  await win.last("a").answer(a);
  assert.equal(win.store.getState().panes.a.status.s, "connected");
  assert.deepEqual(win.since(), ["a gets screen", "shown a"]);
  assert.deepEqual([...win.terminals], [a]);
});

test("an attempt that was refused because of a lock goes on after the unlock", async (t) => {
  // The vault locks itself when a retry asks for it after a night, and that
  // retry is told so before the window is.
  const win = aWindow(t);
  for (const id of ["a", "new", "wrong"]) win.openTab(id);
  const a = await win.last("a").answer();
  win.end(a, LOST);
  await win.pass(BACKOFF_MS[0]);
  await win.last("a").refuse("vault is locked");
  await win.last("new").refuse("E_LOCKED: vault is locked");
  await win.last("wrong").refuse("E_AUTH: authentication failed");
  const asked = win.asked.length;
  win.store.dispatch({ t: "lock" });
  await win.pass(3_600_000);
  const states = (): string[] => ["a", "new", "wrong"].map((id) => win.store.getState().panes[id].status.s);
  assert.deepEqual(states(), ["paused", "paused", "failed"]);
  assert.equal(win.asked.length, asked);
  win.store.dispatch({ t: "unlock" });
  assert.deepEqual(states(), ["connecting", "connecting", "failed"]);
  assert.equal(win.last("a").pane.sessionId, a);
  assert.deepEqual(win.last("a").pane.status, { s: "connecting", attempt: 1 }, "one that fails is tried again");
});

test("an attempt from before a lock is over before the next one begins", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const before = win.last("a");
  win.store.dispatch({ t: "lock" });
  win.store.dispatch({ t: "unlock" });
  assert.equal(win.asked.length, 1);
  await before.refuse("E_LOCKED: vault is locked");
  assert.equal(win.asked.length, 2);
  assert.equal(win.store.getState().panes.a.status.s, "connecting", "that answer was for nobody");
  await win.last("a").answer();
  assert.equal(win.store.getState().panes.a.status.s, "connected");
});

test("after the unlock the tab in front comes first, and a host is not asked for all at once", async (t) => {
  const win = aWindow(t);
  const ids = Array.from({ length: 8 }, (_, i) => `p${i}`);
  for (const id of ids) win.openTab(id, { hostId: "one", ...(id === "p1" ? { kind: "sftp" } : {}) });
  for (const id of ids) await win.last(id).answer(`s-${id}`);
  win.store.dispatch({ t: "selectTab", tabId: "tab-p5" });
  const before = win.asked.length;
  win.store.dispatch({ t: "lock" });
  await win.pass(3_600_000);
  win.store.dispatch({ t: "unlock" });
  const again = (): string[] => win.asked.slice(before).map((entry) => entry.pane.id);
  assert.deepEqual(again(), ["p5", "p0", "p1"]);
  await win.last("p5").refuse("no route to host");
  assert.deepEqual(again(), ["p5", "p0", "p1", "p2"]);
  for (const id of ["p0", "p1", "p2", "p3", "p4", "p6", "p7"]) await win.last(id).answer(`s-${id}`);
  await win.pass(BACKOFF_MS[1]);
  assert.deepEqual(again().slice(-2), ["p7", "p5"], "what failed is tried again like after any loss");
});

test("what a connection said that nobody waited for is not taken for the next one's", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const a = await win.last("a").answer();
  await win.pass(60_000);
  win.end(a, LOST);
  await win.pass(BACKOFF_MS[0]);
  const late = win.last("a");
  close(win, { a: "keep" });
  win.end(a, LOST);
  win.store.dispatch({ t: "reopen" });
  win.since();
  await late.answer(a);
  win.say(a, "screen");
  await win.last("a").answer(a);
  assert.equal(win.state("a"), "connected");
});

test("a host that is gone is tried a fixed number of times and not once more", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const a = await win.last("a").answer();
  await win.pass(60_000);
  win.end(a, LOST);
  for (const delay of BACKOFF_MS) {
    await win.pass(delay);
    await win.last("a").refuse("I/O error: no route to host");
  }
  assert.equal(win.state("a"), "failed");
  await win.pass(3_600_000);
  assert.equal(win.asked.length, 1 + MAX_AUTO_ATTEMPTS);
  win.store.dispatch({ t: "retryNow", id: "a" });
  await win.last("a").answer();
  assert.equal(win.state("a"), "connected");
  // Nothing is outstanding any more, so nothing is kept for anybody.
  win.say("somebody's", "x");
  win.since();
  win.store.events.listen("somebody's", () => win.log.push("kept"));
  win.store.events.handOver("somebody's");
  assert.deepEqual(win.since(), []);
});

test("a password the host refuses is not tried again by itself", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  win.end(await win.last("a").answer(), LOST);
  await win.pass(BACKOFF_MS[0]);
  await win.last("a").refuse("authentication failed");
  await win.pass(3_600_000);
  assert.equal(win.state("a"), "failed");
  assert.equal(win.asked.length, 2);
});

test("a session that ends before its tab has heard of it is not taken for a live one", async (t) => {
  const win = aWindow(t);
  win.openTab("a", { muxName: undefined });
  // The backend sends this while its answer is still on the way.
  win.say("early", "no such shell");
  win.end("early", { kind: "exited", status: 2, signal: null, mux_alive: null });
  win.since();
  await win.last("a").answer("early");
  assert.deepEqual(win.since(), ["a gets no such shell", "a gets closed", "over early"]);
  assert.deepEqual(win.store.getState().panes.a.status, {
    s: "failed",
    what: "start",
    error: "exit 2",
    permanent: true,
    attempts: 0,
  });
  await win.pass(3_600_000);
  assert.equal(win.asked.length, 1, "a start that fails is not repeated");
});

/** Closes panes the way a user does, who can have them back for ten seconds. */
function close(win: ReturnType<typeof aWindow>, verdicts: Record<string, CloseVerdict>, id = "undo"): void {
  win.store.dispatch({
    t: "closePanes",
    ids: Object.keys(verdicts),
    undo: { id, until: Date.now() + 10_000, verdicts },
  });
}

test("closing an idle tab ends its session and the shell its host keeps, once it cannot come back", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  win.openTab("project", { projectId: "p1" });
  const a = await win.last("a").answer();
  const project = await win.last("project").answer();
  win.since();
  close(win, { a: "end", project: "end" });
  assert.deepEqual(win.hidden, ["a", "project"], "what they show can be kept at once");
  await win.pass(9_999);
  assert.deepEqual(win.since(), [], "for ten seconds nothing is touched");
  await win.pass(1);
  assert.deepEqual(win.since(), [`forget ${a}`, `close ${a}`, "end tethra-a if nothing runs in it", `forget ${project}`, `close ${project}`]);
  assert.deepEqual([...win.alive], []);
  win.openTab("b");
  const b = await win.last("b").answer();
  win.since();
  // As when its host is deleted from the vault.
  win.store.dispatch({ t: "closePanes", ids: ["b"] });
  assert.deepEqual(win.since(), [`forget ${b}`, `close ${b}`], "no word about the shell: it goes on");
});

test("a tab that comes back keeps its session, and the time that ran for it ends nothing", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  const a = await win.last("a").answer();
  win.since();
  close(win, { a: "end" });
  await win.pass(9_000);
  win.say(a, "still here");
  win.store.dispatch({ t: "reopen" });
  await win.pass(60_000);
  assert.deepEqual(win.since(), ["a gets still here"]);
  assert.deepEqual(win.order(), ["a"]);
  assert.equal(win.state("a"), "connected");
});

test("no shell ends that went on, that nobody could see, or that has begun something since", async (t) => {
  const win = aWindow(t);
  for (const id of ["kept", "unseen", "lost", "late", "asked"]) win.openTab(id);
  for (const id of ["kept", "unseen", "lost", "late", "asked"]) await win.last(id).answer(`s-${id}`);
  await win.pass(60_000);
  win.since();
  close(win, { kept: "keep", unseen: "keepUnseen", lost: "end", late: "end", asked: "endAsked" });
  win.end("s-lost", LOST);
  // A line entered just before the tab was closed, and what runs on purpose.
  win.running.add("s-late").add("s-asked");
  await win.pass(10_000);
  assert.deepEqual(win.since().filter((line) => line.startsWith("end ")), ["end tethra-asked"]);
  assert.deepEqual([...win.alive], []);
});

test("the user can end what was kept, and shells of a deleted host go on", async (t) => {
  const win = aWindow(t);
  for (const id of ["a", "b"]) {
    win.openTab(id);
    await win.last(id).answer(`s-${id}`);
  }
  win.since();
  close(win, { a: "keepUnseen" }, "one");
  win.store.dispatch({ t: "letGo", id: "one", shells: "end" });
  assert.deepEqual(win.since(), ["forget s-a", "close s-a", "end tethra-a"]);
  close(win, { b: "endAsked" }, "two");
  win.store.dispatch({ t: "letGo", id: "two", shells: "keep" });
  assert.deepEqual(win.since(), ["forget s-b", "close s-b"]);
  await win.pass(60_000);
  assert.deepEqual(win.since(), []);
});

test("a lock ends no shell of a tab that was just closed", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  await win.last("a").answer("s-a");
  win.since();
  close(win, { a: "endAsked" });
  win.store.dispatch({ t: "lock" });
  await win.pass(60_000);
  assert.deepEqual(win.since(), ["forget s-a"]);
});

test("a shell that ended by itself is reported, and one that only lost its window is not", async (t) => {
  const win = aWindow(t);
  for (const id of ["exit", "kept", "lost", "status"]) {
    win.openTab(id);
    await win.last(id).answer(`s-${id}`);
  }
  await win.pass(60_000);
  win.since();
  win.end("s-exit", EXIT);
  win.end("s-status", { kind: "exited", status: 3, signal: null, mux_alive: null });
  win.end("s-kept", { kind: "exited", status: 0, signal: null, mux_alive: true });
  win.end("s-lost", LOST);
  assert.deepEqual(win.shellsOver, ["exit", "status"]);
});

test("what is not ended: a shell that is gone, one left running on purpose, one that never began", async (t) => {
  const win = aWindow(t);
  for (const id of ["over", "detached", "never"]) win.openTab(id);
  const over = await win.last("over").answer();
  const detached = await win.last("detached").answer();
  await win.last("never").refuse("authentication failed");
  await win.pass(60_000);
  win.end(over, { kind: "exited", status: 1, signal: null, mux_alive: false });
  win.end(detached, { kind: "exited", status: 0, signal: null, mux_alive: true });
  win.since();
  close(win, { over: "goes", detached: "keep", never: "goes" });
  await win.pass(60_000);
  assert.deepEqual(win.since().filter((line) => line.startsWith("end ")), []);
});

test("a tab closed while it connects leaves no session and no shell behind", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  close(win, { a: "goes" });
  assert.deepEqual(win.since(), ["open a"], "there is no shell to end yet");
  const late = await win.last("a").answer();
  assert.deepEqual(win.since(), [`close ${late}`, "end tethra-a"]);
  assert.deepEqual([...win.alive], []);
  assert.deepEqual(win.order(), []);
});

test("a tab closed while it comes back to its shell keeps the shell: nobody has seen what runs", async (t) => {
  const win = aWindow(t);
  win.openTab("a", { restored: true });
  win.openTab("b", { restored: true });
  close(win, { a: "keepUnseen", b: "end" });
  assert.deepEqual(win.since(), ["open a", "open b"]);
  const late = await win.last("a").answer();
  await win.last("b").refuse("session closed");
  await win.pass(60_000);
  assert.deepEqual(win.since(), [`close ${late}`]);
});

test("the shell of a tab that came back goes on when its host is deleted while it connects", async (t) => {
  const win = aWindow(t);
  win.openTab("a", { restored: true });
  win.openTab("new");
  win.store.dispatch({ t: "closePanes", ids: ["a", "new"] });
  win.since();
  const back = await win.last("a").answer();
  const first = await win.last("new").answer();
  // Nobody has ever typed into the shell that this attempt began.
  assert.deepEqual(win.since(), [`close ${back}`, `close ${first}`, "end tethra-new"]);
});

test("a tab another window took while it connected loses this attempt and keeps its shell", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  win.store.dispatch({ t: "handOver", tabId: "tab-a" });
  const late = await win.last("a").answer();
  assert.deepEqual(win.since(), ["open a", `close ${late}`]);
});

test("a lock: no message, no attempt and no call to a host for as long as it lasts", async (t) => {
  const win = aWindow(t);
  for (const id of ["a", "b", "c"]) win.openTab(id);
  win.openTab("mine", { kind: "local", hostId: "local", muxName: undefined });
  const a = await win.last("a").answer();
  const b = await win.last("b").answer();
  const mine = await win.last("mine").answer();
  await win.pass(60_000);
  win.end(a, LOST);
  win.since();
  win.store.dispatch({ t: "lock" });
  // The backend ends the sessions after it has said that it is locked.
  win.end(b, { kind: "closed" });
  const late = await win.last("c").answer();
  await win.pass(3_600_000);
  win.store.dispatch({ t: "networkBack" });
  assert.deepEqual(win.since(), [`over ${b}`, `b gets closed`, `close ${late}`]);
  assert.deepEqual(win.order(), ["a", "b", "c", "mine"]);
  win.say(mine, "still here");
  assert.deepEqual(win.since(), ["mine gets still here"]);
});

test("twelve tabs of one host are opened a few at a time, in order, and all of them", async (t) => {
  const win = aWindow(t);
  const ids = Array.from({ length: 12 }, (_, i) => `p${i}`);
  for (const id of ids) win.openTab(id, { hostId: "one" });
  win.openTab("other");
  win.openTab("mine", { kind: "local", hostId: "local" });
  let done = 0;
  assert.equal(win.asked.length, CONNECTS_PER_HOST + 2, "another host and this computer do not wait");
  const ofOne = (): Asked[] => win.asked.filter((entry) => entry.pane.hostId === "one");
  while (done < ids.length) {
    assert.ok(ofOne().length - done <= CONNECTS_PER_HOST);
    if (done === 4) await ofOne()[done].refuse("refused");
    else await ofOne()[done].answer();
    done += 1;
  }
  assert.deepEqual(ofOne().map((entry) => entry.pane.id), ids);
});

test("a host that never answers keeps no place for a tab that was closed", async (t) => {
  const win = aWindow(t);
  const hung = Array.from({ length: CONNECTS_PER_HOST }, (_, i) => `hung${i}`);
  for (const id of hung) win.openTab(id, { hostId: "one" });
  const first = win.last(hung[0]);
  await first.answer("s-first");
  win.end("s-first", LOST);
  await win.pass(BACKOFF_MS[0]);
  for (const id of ["next", "after"]) win.openTab(id, { hostId: "one" });
  const asked = (id: string): number => win.asked.filter((entry) => entry.pane.id === id).length;
  assert.deepEqual([asked(hung[0]), asked("next"), asked("after")], [2, 0, 0]);
  // One goes for good, as a tab that never had a session does. The other can come back.
  close(win, { [hung[1]]: "goes" });
  assert.deepEqual([asked("next"), asked("after")], [1, 0]);
  close(win, { [hung[0]]: "keep" });
  assert.deepEqual([asked("next"), asked("after")], [1, 1]);
  await win.last("next").answer();
  await win.last("after").answer();
  assert.deepEqual([win.state("next"), win.state("after")], ["connected", "connected"]);

  // It comes back, and waits for the answer to the attempt that it had: two of
  // one pane would end each other's session.
  const before = win.last(hung[0]);
  win.store.dispatch({ t: "reopen" });
  await win.pass(60_000);
  assert.equal(asked(hung[0]), 2);
  await before.refuse("connect timed out");
  assert.equal(asked(hung[0]), 3);
  await win.last(hung[0]).answer("s-first");
  assert.equal(win.state(hung[0]), "connected");
});

test("one terminal that cannot be shown is that pane's failure alone", async (t) => {
  const win = aWindow(t);
  win.openTab("a");
  win.openTab("b");
  // The test's `show` takes the id; a listener that throws stands for a terminal that cannot be made.
  const listen = win.store.events.listen;
  win.store.events.listen = () => {
    throw new Error("no canvas");
  };
  const a = await win.last("a").answer();
  win.store.events.listen = listen;
  await win.last("b").answer();
  assert.equal(win.state("a"), "failed");
  assert.equal(win.state("b"), "connected");
  assert.ok(!win.alive.has(a));
});

test("whatever is closed, dropped and answered in any order, no session is left without a pane", async (t) => {
  const win = aWindow(t);
  let x = 7;
  const pick = (below: number): number => {
    x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0;
    return (x >>> 8) % below;
  };
  const open: Asked[] = [];
  let seen = 0;
  for (let n = 0; n < 900; n += 1) {
    open.push(...win.asked.slice(seen));
    seen = win.asked.length;
    const panes = Object.values(win.store.getState().panes);
    const pane = panes[pick(Math.max(1, panes.length))];
    switch (pick(8)) {
      case 0:
      case 1:
        win.openTab(`p${n}`, { hostId: `h${pick(2)}` });
        break;
      case 2:
      case 3:
      case 4: {
        const [one] = open.splice(pick(Math.max(1, open.length)), 1);
        if (one) await (pick(4) === 0 ? one.refuse("refused") : one.answer());
        break;
      }
      case 5:
        if (pick(3) === 0) win.store.dispatch({ t: "reopen" });
        else if (pane && pick(3) === 0) win.store.dispatch({ t: "closePanes", ids: [pane.id] });
        else if (pane) close(win, { [pane.id]: "end" }, `u${n}`);
        break;
      case 6:
        if (pane?.sessionId && win.alive.has(pane.sessionId)) win.end(pane.sessionId, pick(2) === 0 ? LOST : EXIT);
        break;
      case 7:
        if (pick(10) === 0) {
          win.store.dispatch({ t: "lock" });
          // The backend closes the sessions it has then; no local one is open here.
          win.alive.clear();
          win.store.dispatch({ t: "unlock" });
        } else await win.pass(pick(40_000));
    }
    const state = win.store.getState();
    const shown = [...Object.values(state.panes), ...closedPanes(state)].flatMap((entry) => entry.sessionId ?? []);
    assert.deepEqual([...win.terminals].sort(), [...shown].sort(), `step ${n}: terminals and panes`);
    const tabless = [...win.alive].filter((id) => !shown.includes(id));
    assert.deepEqual(tabless, [], `step ${n}: sessions that nobody shows`);
  }
  assert.ok(seen > 100, `only ${seen} attempts were made`);
});

// --- Events that come too early ------------------------------------------------

const data = (text: string): TerminalEvent => ({ kind: "data", data: text, dropped: false });

test("events are kept only while an answer is outstanding, and come in order", () => {
  const events = new SessionEvents();
  const got: string[] = [];
  const listen = (id: string): void =>
    events.listen(id, (event) => got.push(`${id}:${event.kind === "data" ? event.data : event.kind}`));
  events.deliver("a", data("lost"));
  const first = events.expect();
  const second = events.expect();
  events.deliver("a", data("1"));
  events.deliver("other", data("of another window"));
  listen("a");
  events.deliver("a", data("2"));
  assert.deepEqual(got, [], "what came first is still to be handed over");
  events.handOver("a");
  events.deliver("a", data("3"));
  assert.deepEqual(got, ["a:1", "a:2", "a:3"]);
  first();
  first();
  events.deliver("b", data("4"));
  second();
  listen("b");
  events.handOver("b");
  listen("other");
  events.handOver("other");
  assert.deepEqual(got, ["a:1", "a:2", "a:3"]);
});

test("an event that cannot be handled does not hold up the ones behind it", (t) => {
  t.mock.method(console, "error", () => undefined);
  const events = new SessionEvents();
  events.expect();
  for (const text of ["1", "bad", "2"]) events.deliver("a", data(text));
  const got: string[] = [];
  events.listen("a", (event) => {
    if (event.kind !== "data") return;
    if (event.data === "bad") throw new Error("not base64");
    got.push(event.data);
  });
  events.handOver("a");
  events.deliver("a", data("3"));
  assert.deepEqual(got, ["1", "2", "3"]);
});

test("another window's flood is not collected, and an end is never lost with it", () => {
  const events = new SessionEvents();
  events.expect();
  const chunk = data("x".repeat(KEPT_LIMIT / 4));
  for (let i = 0; i < 40; i += 1) events.deliver("loud", chunk);
  events.deliver("loud", { kind: "closed", end: LOST });
  const got: string[] = [];
  events.listen("loud", (event) => got.push(event.kind));
  events.handOver("loud");
  assert.deepEqual(got, ["data", "data", "data", "data", "closed"]);
});

// --- What an error means -------------------------------------------------------

test("an error that only the user can do something about is told from one that may pass", () => {
  for (const text of [
    "authentication failed",
    "host key changed; connection refused",
    "host key was not accepted",
    "vault is locked",
    "E_LOCKED: vault is locked",
    "E_CONFIG: something else",
    "credentials not available on this device — edit the host and add a password or SSH key",
    "invalid private key: bad header",
    "invalid session name",
    "host not found: 0198c5a0-0000-7000-8000-000000000000",
  ]) {
    assert.equal(connectErrorIsPermanent(new Error(text)), true, text);
    assert.equal(connectErrorIsPermanent(text), true, text);
  }
  for (const text of [
    "I/O error: Connection refused (os error 61)",
    "I/O error: failed to lookup address information",
    "SSH protocol error: Disconnected",
    "E_NET: timed out",
    "session closed",
  ]) {
    assert.equal(connectErrorIsPermanent(text), false, text);
  }
  assert.equal(connectErrorText(new Error("E_AUTH: authentication failed")), "authentication failed");
  assert.equal(connectErrorText("Error: session closed"), "session closed");
});

test("what the other window has shown of a held session is dropped, and its end is not", () => {
  const events = new SessionEvents();
  const got: string[] = [];
  const said = (text: string): TerminalEvent => ({ kind: "data", data: text, dropped: false });
  events.listen("s", (event) => got.push(event.kind === "data" ? event.data : event.kind));
  events.hold("s");
  events.deliver("s", said("before"));
  events.deliver("s", { kind: "closed", end: { kind: "lost" } } as TerminalEvent);
  events.dropHeld("s");
  events.dropHeld("nobody");
  events.deliver("s", said("after"));
  assert.deepEqual(got, []);
  events.handOver("s");
  events.deliver("s", said("later"));
  assert.deepEqual(got, ["closed", "after", "later"]);
});
