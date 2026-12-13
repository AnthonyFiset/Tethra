// What becomes of the tabs of a window (../tabState.ts). The first half is
// the defects it exists to end, each told as what happened to somebody; the
// second half holds whatever is true after any sequence of actions.
import assert from "node:assert/strict";
import { test } from "node:test";

import { collectSessionIds } from "../../terminal/layout";
import {
  BACKOFF_MS,
  type CloseVerdict,
  MAX_AUTO_ATTEMPTS,
  type NewPane,
  type Pane,
  type PaneStatus,
  STABLE_MS,
  type WorkspaceAction,
  type WorkspaceState,
  activeTabOf,
  closedPanes,
  emptyWorkspace,
  focusedPane,
  panesInOrder,
  planEffects,
  tabOfPane,
  tabsReducer,
} from "../tabState";

const LOST = { kind: "lost" } as const;
const exited = (status: number | null, mux_alive: boolean | null = null, signal: string | null = null) =>
  ({ kind: "exited", status, signal, mux_alive }) as const;

/** Runs actions one after the other, and freezes every state on the way. */
function run(ws: WorkspaceState, ...actions: WorkspaceAction[]): WorkspaceState {
  return actions.reduce((state, action) => deepFreeze(tabsReducer(state, action)), deepFreeze(ws));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

function hostPane(id: string, more: Partial<NewPane> = {}): NewPane {
  return { id, kind: "terminal", hostId: `host-${id}`, title: id, muxName: `tethra-${id}`, ...more };
}

const open = (id: string, more: Partial<NewPane> = {}, at = 0): WorkspaceAction => ({
  t: "openTab",
  tabId: `tab-${id}`,
  pane: hostPane(id, more),
  at,
});
const split = (
  besideId: string,
  id: string,
  more: Partial<NewPane> = {},
  orientation: "horizontal" | "vertical" = "horizontal",
): WorkspaceAction => ({
  t: "splitPane",
  besideId,
  orientation,
  splitId: `split-${id}`,
  pane: hostPane(id, more),
  at: 0,
});
/** The attempt of the pane's present generation succeeds. */
function opened(ws: WorkspaceState, id: string, at = 0, sessionId = `${id}.${ws.panes[id].gen}`): WorkspaceState {
  return run(ws, { t: "opened", id, gen: ws.panes[id].gen, at, sessionId });
}
function failed(ws: WorkspaceState, id: string, at: number, permanent = false): WorkspaceState {
  return run(ws, { t: "openFailed", id, gen: ws.panes[id].gen, at, error: "no route to host", permanent });
}
/** The session the pane shows ends. */
function ends(
  ws: WorkspaceState,
  id: string,
  at: number,
  end?: Extract<WorkspaceAction, { t: "ended" }>["end"],
  closeOnExit?: "clean" | "always" | "never",
  left?: boolean,
  typed?: boolean,
): WorkspaceState {
  return run(ws, { t: "ended", sessionId: ws.panes[id].sessionId ?? "", at, end, closeOnExit, left, typed });
}
/** Waits out the backoff of the pane. */
function waited(ws: WorkspaceState, id: string): WorkspaceState {
  const { status } = ws.panes[id];
  assert.equal(status.s, "waiting");
  return run(ws, { t: "retryDue", id, retryAt: status.s === "waiting" ? status.retryAt : -1 });
}
/** Tabs a, b, c, all connected at time 0. */
function threeHosts(): WorkspaceState {
  let ws = run(emptyWorkspace, open("a"), open("b"), open("c"));
  for (const id of ["a", "b", "c"]) ws = opened(ws, id);
  return ws;
}
const order = (ws: WorkspaceState): string[] => panesInOrder(ws).map((pane) => pane.id);
const state = (ws: WorkspaceState, id: string): PaneStatus["s"] => ws.panes[id].status.s;

// --- Tabs that touch each other ---------------------------------------------

test("the first of three hosts drops: it comes back in its place and the others are not touched", () => {
  const before = threeHosts();
  let ws = ends(before, "a", 60_000, LOST);
  assert.deepEqual(order(ws), ["a", "b", "c"]);
  assert.equal(ws.panes.b, before.panes.b);
  assert.equal(ws.panes.c, before.panes.c);
  assert.equal(ws.active, "tab-c");

  ws = opened(waited(ws, "a"), "a", 62_000);
  assert.deepEqual(order(ws), ["a", "b", "c"]);
  assert.equal(ws.panes.a.muxName, "tethra-a");
  assert.equal(ws.panes.a.sessionId, "a.2");
  assert.equal(ws.active, "tab-c", "a tab that reconnects does not come to the front");
});

test("three hosts drop together: all three come back, in order, each to its own tmux session", () => {
  let ws = threeHosts();
  for (const id of ["a", "b", "c"]) ws = ends(ws, id, 60_000, LOST);
  for (const id of ["c", "a", "b"]) ws = waited(ws, id);
  for (const id of ["b", "c", "a"]) ws = opened(ws, id, 61_500);
  assert.deepEqual(order(ws), ["a", "b", "c"]);
  for (const id of ["a", "b", "c"]) {
    assert.equal(state(ws, id), "connected");
    assert.equal(ws.panes[id].muxName, `tethra-${id}`);
  }
});

test("exit in the first of three hosts closes that tab only, and nothing connects", () => {
  const before = threeHosts();
  const ws = ends(before, "a", 60_000, exited(0, false));
  assert.deepEqual(order(ws), ["b", "c"]);
  assert.equal(ws.active, "tab-c");
  assert.deepEqual(planEffects(before, ws), [{ do: "gone", pane: before.panes.a }]);
});

test("exit in the tab in front brings the one before it to the front", () => {
  let ws = run(threeHosts(), { t: "selectTab", tabId: "tab-b" });
  ws = ends(ws, "b", 60_000, exited(0));
  assert.equal(ws.active, "tab-a");
  ws = ends(ws, "a", 60_000, exited(0));
  assert.equal(ws.active, "tab-c", "nothing before it: the one after");
  ws = ends(ws, "c", 60_000, exited(0));
  assert.deepEqual(ws, emptyWorkspace);
});

test("a session that nobody shows any more changes nothing when it ends", () => {
  let ws = threeHosts();
  ws = opened(waited(ends(ws, "a", 60_000, LOST), "a"), "a", 62_000);
  // The end of the connection before this one, reported late.
  assert.equal(run(ws, { t: "ended", sessionId: "a.1", at: 63_000, end: LOST }), ws);
  assert.equal(run(ws, { t: "ended", sessionId: "unknown", at: 63_000, end: LOST }), ws);
});

// --- Connecting again ---------------------------------------------------------

test("the attempts are counted, their waits grow, and after the last one the tab asks", () => {
  let ws = ends(threeHosts(), "a", 60_000, LOST);
  let now = 60_000;
  for (const [index, delay] of BACKOFF_MS.entries()) {
    const { status } = ws.panes.a;
    assert.deepEqual(
      status.s === "waiting" && [status.attempt, status.retryAt - now],
      [index + 1, delay],
    );
    now += delay;
    ws = failed(waited(ws, "a"), "a", now);
  }
  assert.deepEqual(ws.panes.a.status, {
    s: "failed",
    what: "lost",
    error: "no route to host",
    permanent: false,
    attempts: MAX_AUTO_ATTEMPTS,
  });
  assert.deepEqual(order(ws), ["a", "b", "c"]);
  ws = run(ws, { t: "retryNow", id: "a" });
  assert.deepEqual(ws.panes.a.status, { s: "connecting", attempt: 0 });
  assert.equal(ws.panes.a.muxName, "tethra-a", "the way back to the shell is not forgotten");
});

test("a host that accepts and drops at once does not start the count anew", () => {
  let ws = run(emptyWorkspace, open("a"));
  ws = opened(ws, "a");
  let now = 0;
  let connects = 0;
  while (state(ws, "a") !== "failed") {
    now += 500;
    ws = ends(ws, "a", now, LOST);
    if (state(ws, "a") !== "waiting") break;
    ws = opened(waited(ws, "a"), "a", now);
    connects += 1;
    assert.ok(connects <= MAX_AUTO_ATTEMPTS, "it goes on for ever");
  }
  assert.equal(connects, MAX_AUTO_ATTEMPTS);
});

test("a connection that lasted starts the count anew", () => {
  let ws = opened(run(emptyWorkspace, open("a")), "a");
  ws = opened(waited(ends(ws, "a", 1_000, LOST), "a"), "a", 2_000);
  ws = ends(ws, "a", 2_000 + STABLE_MS, LOST);
  assert.deepEqual(ws.panes.a.status, {
    s: "waiting",
    attempt: 1,
    retryAt: 2_000 + STABLE_MS + BACKOFF_MS[0],
    why: "",
  });
});

test("a wait that is over by another way does not start a second attempt", () => {
  let ws = ends(threeHosts(), "a", 60_000, LOST);
  const { status } = ws.panes.a;
  const due = { t: "retryDue", id: "a", retryAt: status.s === "waiting" ? status.retryAt : 0 } as const;
  ws = run(ws, { t: "retryNow", id: "a" });
  assert.equal(run(ws, due), ws);
  assert.equal(run(ws, { t: "retryNow", id: "a" }), ws, "one attempt at a time");
  assert.equal(run(opened(ws, "a", 61_000), due).panes.a.status.s, "connected");
  // The next wait is not over because an earlier one would have been.
  ws = failed(ws, "a", 61_000);
  assert.equal(state(ws, "a"), "waiting");
  assert.equal(run(ws, due), ws);
});

test("a late answer to an earlier attempt is ignored", () => {
  let ws = waited(ends(threeHosts(), "a", 60_000, LOST), "a");
  const late = ws.panes.a.gen;
  ws = waited(failed(ws, "a", 61_000), "a");
  assert.equal(run(ws, { t: "opened", id: "a", gen: late, at: 62_000, sessionId: "late" }), ws);
  assert.equal(
    run(ws, { t: "openFailed", id: "a", gen: late, at: 62_000, error: "late" }),
    ws,
  );
});

test("an attempt that cannot help is not made again by itself", () => {
  let ws = waited(ends(threeHosts(), "a", 60_000, LOST), "a");
  ws = failed(ws, "a", 61_000, true);
  assert.equal(state(ws, "a"), "failed");
  assert.equal(run(ws, { t: "networkBack" }), ws);
});

test("the network is back: tabs that wait or gave up try at once, the others are left alone", () => {
  let ws = threeHosts();
  ws = ends(ws, "a", 60_000, LOST);
  ws = ends(ws, "b", 60_000, exited(1, true));
  ws = run(ws, open("d"));
  ws = failed(ws, "d", 60_000);
  ws = run(ws, open("e", { restored: true }));
  ws = failed(ws, "e", 60_000);
  ws = run(ws, { t: "networkBack" });
  assert.deepEqual(ws.panes.a.status, { s: "connecting", attempt: 1 });
  assert.equal(state(ws, "b"), "detached");
  assert.equal(state(ws, "c"), "connected");
  assert.equal(state(ws, "d"), "failed", "a connection that never was is the user's to ask for");
  assert.equal(state(ws, "e"), "connecting", "a tab of the last run was connected then");
});

// --- A connect that fails -------------------------------------------------------

test("a connect that fails keeps its tab, with the error, and a retry goes into the same pane", () => {
  let ws = failed(run(emptyWorkspace, open("a")), "a", 4_000);
  assert.deepEqual(ws.panes.a.status, {
    s: "failed",
    what: "connect",
    error: "no route to host",
    permanent: false,
    attempts: 0,
  });
  assert.equal(ws.active, "tab-a");
  const before = ws;
  ws = run(ws, { t: "retryNow", id: "a" });
  assert.deepEqual(planEffects(before, ws), [{ do: "connect", id: "a", gen: 2 }]);
  ws = opened(ws, "a", 9_000);
  assert.deepEqual(order(ws), ["a"]);
  assert.equal(ws.panes.a.everConnected, true);
});

test("a tab that is closed while it connects stays closed", () => {
  let ws = run(emptyWorkspace, open("a"), open("b"), { t: "closePanes", ids: ["a"] });
  assert.equal(run(ws, { t: "opened", id: "a", gen: 1, at: 1, sessionId: "a.1" }), ws);
  ws = run(ws, { t: "openFailed", id: "a", gen: 1, at: 1, error: "x" });
  assert.deepEqual(order(ws), ["b"]);
});

// --- Each kind of end -------------------------------------------------------------

interface EndRow {
  name: string;
  end?: Extract<WorkspaceAction, { t: "ended" }>["end"];
  at?: number;
  pane?: Partial<NewPane>;
  closeOnExit?: "clean" | "always" | "never";
  left?: boolean;
  typed?: boolean;
  /** It came back by itself after it was lost, with that attempt. */
  attempts?: number;
  becomes: Partial<PaneStatus> | "closed";
}
const LOCAL = { kind: "local", hostId: "local", muxName: undefined } as const;
const PLAIN = { muxName: undefined } as const;
const ENDS: EndRow[] = [
  { name: "lost", end: LOST, becomes: { s: "waiting", attempt: 1 } },
  { name: "no reason given counts as lost", becomes: { s: "waiting", attempt: 1 } },
  { name: "lost, and the host keeps no session", end: LOST, pane: PLAIN, becomes: { s: "failed", what: "lost", permanent: true } },
  { name: "the session is still there: somebody detached", end: exited(0, true), becomes: { s: "detached" } },
  { name: "detached at once", end: exited(0, true), at: 100, becomes: { s: "detached" } },
  { name: "exit in tmux", end: exited(0, false), becomes: "closed" },
  { name: "exit, and tmux could not be asked", end: exited(0, null), becomes: "closed" },
  { name: "tmux's client failed: its status is not the shell's", end: exited(1, false), becomes: { s: "ended", status: null, signal: null } },
  { name: "exit 3 without tmux", end: exited(3), pane: PLAIN, becomes: { s: "ended", status: 3, signal: null } },
  { name: "killed without tmux", end: exited(null, null, "TERM"), pane: PLAIN, becomes: { s: "ended", status: null, signal: "TERM" } },
  { name: "status 0 with a signal is no clean exit", end: exited(0, null, "HUP"), pane: PLAIN, becomes: { s: "ended", signal: "HUP" } },
  { name: "a login shell that cannot start", end: exited(2), at: 200, pane: PLAIN, becomes: { s: "failed", what: "start", error: "exit 2", permanent: true } },
  { name: "an agent in tmux that ends as soon as its connection is back", end: exited(0, false), at: 200, attempts: 2, becomes: "closed" },
  { name: "a project's program that ends after its connection came back: its last rows stay", end: exited(0, false), attempts: 1, pane: { projectId: "p" }, becomes: { s: "ended", status: null, signal: null } },
  { name: "the same, and something had been typed in it: the app starts the program so", end: exited(0, false), attempts: 1, pane: { projectId: "p" }, typed: true, becomes: { s: "ended", status: null, signal: null } },
  { name: "a project's shell that was left after its connection came back", end: exited(0, false), attempts: 1, pane: { projectId: "p" }, left: true, becomes: "closed" },
  { name: "a project's shell without a loss", end: exited(0, false), pane: { projectId: "p" }, becomes: "closed" },
  { name: "a login shell that cannot start when it is asked for again", end: exited(2), at: 200, attempts: 2, pane: PLAIN, becomes: { s: "failed", what: "start" } },
  { name: "the same in tmux, which reports its own status", end: exited(0, false), at: 200, becomes: { s: "failed", what: "start", error: "", permanent: true } },
  { name: "a clock set back is no short life", end: exited(0, false), at: -3_600_000, becomes: "closed" },
  { name: "exit in a local shell", end: exited(0), pane: LOCAL, becomes: "closed" },
  { name: "exit 3 in a local shell", end: exited(3), pane: LOCAL, becomes: { s: "ended", status: 3, signal: null } },
  { name: "a local shell is never connected again", end: LOST, pane: LOCAL, becomes: { s: "ended", status: null, signal: null } },
  { name: "the backend closed it by itself", end: { kind: "closed" }, becomes: { s: "ended", status: null, signal: null } },
  { name: "always: exit 3 closes too", end: exited(3), pane: PLAIN, closeOnExit: "always", becomes: "closed" },
  { name: "always: a start that failed is still shown", end: exited(2), at: 200, pane: PLAIN, closeOnExit: "always", becomes: { s: "failed", what: "start" } },
  { name: "always: a detached session is still there", end: exited(0, true), closeOnExit: "always", becomes: { s: "detached" } },
  { name: "never: a clean exit stays in view", end: exited(0, false), closeOnExit: "never", becomes: { s: "ended", status: null, signal: null } },
  { name: "left after a command that failed", end: exited(1), pane: LOCAL, left: true, becomes: "closed" },
  { name: "left after Ctrl-C, on a host without tmux", end: exited(130), pane: PLAIN, left: true, becomes: "closed" },
  { name: "left as soon as it was open", end: exited(0), at: 200, pane: LOCAL, left: true, becomes: "closed" },
  { name: "left, and the setting keeps every tab", end: exited(1), at: 200, pane: LOCAL, closeOnExit: "never", left: true, becomes: { s: "ended", status: 1, signal: null } },
  { name: "a shell without hooks, left as soon as it was open", end: exited(0), at: 200, pane: PLAIN, typed: true, becomes: "closed" },
  { name: "a shell that fails at once, whatever was typed", end: exited(2), at: 200, pane: PLAIN, typed: true, becomes: { s: "failed", what: "start", error: "exit 2" } },
  { name: "left in tmux as soon as it was open", end: exited(0, false), at: 200, left: true, becomes: "closed" },
  { name: "tmux's client failed while the shell was at its prompt", end: exited(1, null), left: true, becomes: { s: "ended", status: null, signal: null } },
  { name: "killed at its prompt", end: exited(null, null, "KILL"), pane: LOCAL, left: true, becomes: { s: "ended", status: null, signal: "KILL" } },
  { name: "detached at its prompt", end: exited(0, true), left: true, becomes: { s: "detached" } },
  { name: "lost at its prompt", end: LOST, left: true, becomes: { s: "waiting", attempt: 1 } },
];
for (const row of ENDS) {
  test(`end: ${row.name}`, () => {
    const before = run(
      opened(run(emptyWorkspace, open("x"), open("a", row.pane)), "x"),
    );
    const first = opened(before, "a", 0);
    const a = first.panes.a!;
    const status = { ...a.status, attempts: row.attempts ?? 0 } as PaneStatus;
    const live = { ...first, panes: { ...first.panes, a: { ...a, status } } };
    const ws = ends(live, "a", row.at ?? 60_000, row.end, row.closeOnExit, row.left, row.typed);
    assert.equal(ws.panes.x, before.panes.x);
    if (row.becomes === "closed") {
      assert.deepEqual(order(ws), ["x"]);
      return;
    }
    assert.deepEqual({ ...ws.panes.a?.status, ...row.becomes }, ws.panes.a?.status);
  });
}

test("no kind of end but a lost connection makes anything connect by itself", () => {
  for (const { end } of ENDS) {
    for (const keeps of [true, false]) {
      let ws = opened(run(emptyWorkspace, open("a", { muxName: keeps ? "tethra-a" : undefined })), "a");
      const before = ws;
      ws = ends(ws, "a", 60_000, end);
      const acts = planEffects(before, ws).filter((effect) => effect.do === "wait" || effect.do === "connect");
      const lost = !end || end.kind === "lost";
      assert.deepEqual(acts.map((effect) => effect.do), lost && keeps ? ["wait"] : [], JSON.stringify(end));
    }
  }
});

// --- Locking ------------------------------------------------------------------------

/** A window with a tab of every kind, each in another state. */
function atWork(): WorkspaceState {
  let ws = run(
    emptyWorkspace,
    open("lost"),
    open("mine", LOCAL),
    open("b"),
    split("b", "beside", LOCAL),
    split("beside", "below", { hostId: "host-b" }, "vertical"),
    open("files", { kind: "sftp", sessionId: "sftp-1", muxName: undefined }),
    open("gone"),
    open("refused"),
    open("left"),
    open("agent", { projectId: "p1", muxName: undefined }),
    open("bare", { projectId: "p2", muxName: undefined }),
    open("new"),
    open("starting", LOCAL),
  );
  for (const id of ["lost", "mine", "b", "beside", "below", "gone", "left", "bare"]) ws = opened(ws, id);
  ws = run(ws, { t: "opened", id: "agent", gen: 1, at: 0, sessionId: "agent.1", facts: { keepsSession: true } });
  ws = ends(ws, "lost", 60_000, LOST);
  ws = ends(ws, "gone", 60_000, exited(3, false));
  ws = failed(ws, "refused", 60_000);
  ws = ends(ws, "left", 60_000, exited(0, true));
  return run(ws, { t: "focusPane", id: "below" }, { t: "toggleZoom" });
}

const states = (ws: WorkspaceState): Record<string, string> =>
  Object.fromEntries(panesInOrder(ws).map((pane) => [pane.id, pane.status.s]));

test("a lock leaves every tab where it is, and what needs a host waits for the unlock", () => {
  const ws = atWork();
  const locked = run(ws, { t: "lock" });
  assert.deepEqual(locked.tabs, ws.tabs, "order, splits, zoom and focus");
  assert.equal(locked.active, ws.active);
  assert.deepEqual(states(locked), {
    lost: "paused",
    mine: "connected",
    b: "paused",
    beside: "connected",
    below: "paused",
    files: "paused",
    gone: "ended",
    refused: "failed",
    left: "detached",
    agent: "paused",
    bare: "paused",
    new: "paused",
    starting: "paused",
  });
  for (const [id, pane] of Object.entries(locked.panes)) {
    assert.deepEqual({ ...pane, status: undefined }, { ...ws.panes[id], status: undefined }, id);
  }
  for (const id of ["mine", "beside"]) assert.equal(locked.panes[id], ws.panes[id]);
  // The ends of the connections that the lock has closed, answers that were on
  // their way, and whatever else would connect.
  const late: WorkspaceAction[] = [
    { t: "ended", sessionId: "b.1", at: 61_000, end: LOST },
    { t: "ended", sessionId: "b.1", at: 61_000, end: { kind: "closed" } },
    { t: "ended", sessionId: "agent.1", at: 61_000, end: exited(0, true) },
    { t: "opened", id: "new", gen: 1, at: 61_000, sessionId: "new.1" },
    { t: "openFailed", id: "new", gen: 1, at: 61_000, error: "E_LOCKED: vault is locked" },
    { t: "retryDue", id: "lost", retryAt: 61_000 },
    { t: "retryNow", id: "gone" },
    { t: "networkBack" },
    { t: "lock" },
  ];
  for (const action of late) assert.equal(run(locked, action), locked, action.t);
  assert.deepEqual(planEffects(ws, locked).map((effect) => effect.do).filter((what) => what !== "over"), []);
});

test("what is opened or brought here behind the lock screen waits as well", () => {
  const locked = run(emptyWorkspace, { t: "lock" });
  const ws = run(locked, open("a"), split("a", "b"), open("files", { kind: "sftp", sessionId: "sftp-1" }));
  assert.deepEqual(states(ws), { a: "paused", b: "paused", files: "paused" });
  const other = opened(run(emptyWorkspace, open("c"), open("d", LOCAL)), "c");
  const here = run(ws, { t: "adopt", tabs: other.tabs, panes: Object.values(other.panes) });
  assert.deepEqual(states(here), { ...states(ws), c: "paused", d: "paused" });
  assert.equal(here.panes.c.sessionId, "c.1");
  // It comes out of a locked window into one that is not locked any more.
  const asleep = run(other, { t: "lock" });
  const awake = run(emptyWorkspace, { t: "adopt", tabs: asleep.tabs, panes: Object.values(asleep.panes) });
  assert.deepEqual(states(awake), { c: "connecting", d: "connecting" });
});

test("after the unlock what had a connection asks for it, from the pane with the keys on", () => {
  const ws = atWork();
  const locked = run(ws, { t: "lock" });
  const back = run(locked, { t: "unlock" });
  assert.equal(back.locked, undefined);
  assert.deepEqual(back.tabs, ws.tabs);
  assert.deepEqual(
    planEffects(locked, back).map((effect) => (effect.do === "connect" ? effect.id : effect.do)),
    ["below", "b", "lost", "files", "agent", "new", "starting"],
  );
  for (const id of ["gone", "refused", "left"]) assert.equal(back.panes[id], ws.panes[id]);
  // Its agent ran in no tmux and is gone. To start another is for the user.
  const { status } = back.panes.bare;
  assert.ok(status.s === "failed" && status.what === "lost" && status.permanent);
  assert.equal(run(back, { t: "unlock" }), back);
  // An answer to the question from before the lock is for nobody.
  assert.equal(run(back, { t: "opened", id: "new", gen: 1, at: 62_000, sessionId: "new.1" }), back);
});

test("a host that is not there after the unlock is tried again like after any loss", () => {
  const back = run(atWork(), { t: "lock" }, { t: "unlock" });
  assert.equal(failed(back, "below", 70_000).panes.below.status.s, "waiting");
  assert.equal(failed(back, "files", 70_000).panes.files.status.s, "waiting");
  // Somebody had asked for this one and has not seen it yet.
  assert.equal(failed(back, "new", 70_000).panes.new.status.s, "failed");
  assert.equal(failed(back, "starting", 70_000).panes.starting.status.s, "failed");
});

// --- Splits ---------------------------------------------------------------------------

test("a split belongs to its tab and is there when one comes back to it", () => {
  let ws = run(emptyWorkspace, open("a"), split("a", "b"), open("c"), split("b", "d", {}, "vertical"));
  assert.equal(ws.active, "tab-a", "a split brings its tab to the front");
  const { layout } = ws.tabs[0];
  ws = run(ws, { t: "selectTab", tabId: "tab-c" }, { t: "focusPane", id: "b" });
  assert.equal(ws.active, "tab-a");
  assert.deepEqual(ws.tabs[0].layout, layout);
  assert.deepEqual(order(ws), ["a", "b", "d", "c"]);
});

test("closing a pane of a split leaves its neighbours, and the last one takes the tab with it", () => {
  let ws = run(emptyWorkspace, open("x"), open("a"), split("a", "b"), split("b", "c"));
  ws = run(ws, { t: "closePanes", ids: ["c"] });
  assert.equal(activeTabOf(ws)?.focus, "b", "the keys go to the pane next to it");
  ws = run(ws, { t: "closePanes", ids: ["b"] });
  assert.deepEqual(ws.tabs[1], { id: "tab-a", layout: { type: "leaf", sessionId: "a" }, focus: "a" });
  ws = run(ws, { t: "closePanes", ids: ["a"] });
  assert.deepEqual(order(ws), ["x"]);
  assert.equal(ws.active, "tab-x");
});

test("a pane that connects again keeps its place and its size in the split", () => {
  let ws = run(emptyWorkspace, open("a"), split("a", "b"), {
    t: "resizeSplit",
    splitId: "split-b",
    ratio: 0.3,
  });
  ws = opened(opened(ws, "a"), "b");
  const before = ws.tabs;
  ws = opened(waited(ends(ws, "a", 60_000, LOST), "a"), "a", 61_000);
  assert.deepEqual(ws.tabs, before);
});

test("zoom fills the tab with the pane that has the keys, and another pane ends it", () => {
  const ws = run(emptyWorkspace, open("a"), split("a", "b"), { t: "toggleZoom" });
  assert.equal(activeTabOf(ws)?.zoomed, "b");
  assert.equal(activeTabOf(run(ws, { t: "toggleZoom" }))?.zoomed, undefined);
  assert.equal(activeTabOf(run(ws, { t: "focusPane", id: "a" }))?.zoomed, undefined);
  assert.equal(activeTabOf(run(ws, { t: "focusPane", id: "b" }))?.zoomed, "b");
  assert.equal(activeTabOf(run(ws, { t: "closePanes", ids: ["a"] }))?.zoomed, undefined);
  const alone = run(emptyWorkspace, open("a"));
  assert.equal(run(alone, { t: "toggleZoom" }), alone, "one pane fills its tab already");
  assert.equal(run(alone, { t: "unzoom" }), alone);
});

// --- Windows ---------------------------------------------------------------------------

test("a tab moves to another window and back as it is, through JSON", () => {
  let here = run(emptyWorkspace, open("a"), split("a", "b"), open("c"));
  here = opened(opened(here, "a"), "b");
  const tab = here.tabs[0];
  const panes = [here.panes.a, here.panes.b];
  const left = run(here, { t: "handOver", tabId: tab.id });
  assert.deepEqual(order(left), ["c"]);

  const message = JSON.parse(JSON.stringify({ tabs: [tab], panes, active: tab.id }));
  const there = run(emptyWorkspace, { t: "adopt", ...message });
  assert.deepEqual(there, { panes: { a: here.panes.a, b: here.panes.b }, tabs: [tab], active: tab.id });

  const back = run(left, { t: "adopt", ...JSON.parse(JSON.stringify({ ...there, panes })) });
  assert.deepEqual(order(back), ["c", "a", "b"]);
  // Told twice, it is there once.
  assert.deepEqual(order(run(back, { t: "adopt", ...message })), ["c", "a", "b"]);
});

test("a tab whose panes did not come along is not taken", () => {
  const { tabs, panes } = run(emptyWorkspace, open("a"), split("a", "b"));
  const half = run(emptyWorkspace, { t: "adopt", tabs, panes: [panes.b], active: "tab-a" });
  assert.deepEqual(half.tabs, [{ id: "tab-a", layout: { type: "leaf", sessionId: "b" }, focus: "b" }]);
  assert.equal(run(emptyWorkspace, { t: "adopt", tabs, panes: [], active: "tab-a" }), emptyWorkspace);
  // A tab of this window that has the same id and other panes stays itself.
  const own = run(emptyWorkspace, { ...open("c"), tabId: "tab-a" } as WorkspaceAction);
  const both = run(own, { t: "adopt", tabs, panes: Object.values(panes), active: "tab-a" });
  assert.deepEqual(order(both), ["c", "a", "b"]);
  holdsTogether(both);
});

// --- A closed tab comes back ----------------------------------------------------------

const undo = (id: string, verdicts: Record<string, CloseVerdict> = {}) => ({ id, until: 10_000, verdicts });

test("a closed tab comes back at its old place, with its panes, its session and the keys", () => {
  const before = opened(opened(run(emptyWorkspace, open("a"), open("b"), split("b", "c"), open("d")), "b"), "c");
  const front = run(before, { t: "focusPane", id: "b" });
  const closed = run(front, { t: "closePanes", ids: ["b", "c"], undo: undo("u1") });
  assert.deepEqual(order(closed), ["a", "d"]);
  assert.deepEqual(planEffects(front, closed), [
    { do: "hidden", pane: front.panes.b },
    { do: "hidden", pane: front.panes.c },
    { do: "hold", id: "u1", until: 10_000 },
  ]);
  const elsewhere = run(closed, { t: "selectTab", tabId: "tab-a" }, { t: "reopen" });
  assert.deepEqual(elsewhere, front, "as if it had never been closed");
  assert.deepEqual(planEffects(closed, elsewhere), [], "and nothing connects");
});

test("a pane closed out of a split goes back to where it was, also when the split has changed", () => {
  const before = opened(run(emptyWorkspace, open("a"), split("a", "b")), "b");
  const closed = run(before, { t: "closePanes", ids: ["b"], undo: undo("u1") });
  assert.deepEqual(run(closed, { t: "reopen", id: "u1" }), before);
  const changed = run(closed, split("a", "c"), { t: "reopen" });
  holdsTogether(changed);
  assert.deepEqual([...order(changed)].sort(), ["a", "b", "c"]);
  assert.equal(changed.panes.b, closed.closed?.[0].panes[0]);
});

test("the last one closed comes back first, and several closed in one go come back together", () => {
  let ws = emptyWorkspace;
  for (const id of ["a", "b", "c", "d"]) ws = opened(run(ws, open(id)), id);
  const all = ws;
  ws = run(
    ws,
    { t: "closePanes", ids: ["a", "c"], undo: undo("others") },
    { t: "closePanes", ids: ["b"], undo: undo("b") },
  );
  ws = run(ws, { t: "reopen" });
  assert.deepEqual(order(ws), ["b", "d"]);
  ws = run(ws, { t: "reopen" });
  assert.deepEqual(order(ws), order(all));
  assert.equal(run(ws, { t: "reopen" }), ws);
});

test("one of several tabs closed in one go comes back without the others", () => {
  let ws = emptyWorkspace;
  for (const id of ["a", "b", "c"]) ws = opened(run(ws, open(id)), id);
  const all = ws;
  ws = run(ws, { t: "closePanes", ids: ["a", "b"], undo: undo("others") }, { t: "reopen", pane: "b" });
  assert.deepEqual(order(ws), ["b", "c"]);
  assert.equal(ws.active, "tab-b");
  assert.deepEqual(closedPanes(ws).map((pane) => pane.id), ["a"]);
  assert.equal(run(ws, { t: "reopen", pane: "b" }), ws, "that one is open");
  assert.deepEqual(order(run(ws, { t: "reopen" })), order(all));
});

test("a closed tab whose connection is lost keeps its shell, and connects when it comes back", () => {
  const before = opened(run(emptyWorkspace, open("a"), open("b", LOCAL)), "a");
  const ws = opened(before, "b");
  const closed = run(ws, { t: "closePanes", ids: ["a", "b"], undo: undo("u1", { a: "end", b: "goes" }) });
  const lost = run(closed, { t: "ended", sessionId: "a.1", at: 5, end: LOST }, { t: "ended", sessionId: "b.1", at: 5, end: exited(0) });
  assert.deepEqual(closedPanes(lost).map((pane) => [pane.id, pane.status.s]), [["a", "waiting"]], "a shell that ended does not come back");
  const back = run(lost, { t: "reopen" });
  assert.deepEqual(planEffects(lost, back), [{ do: "connect", id: "a", gen: 2 }]);
});

test("a lock takes what was closed a moment before it", () => {
  const ws = opened(opened(run(emptyWorkspace, open("a"), open("b", LOCAL)), "a"), "b");
  const closed = run(ws, { t: "closePanes", ids: ["a"], undo: undo("u1") }, { t: "closePanes", ids: ["b"], undo: undo("u2") });
  const locked = run(closed, { t: "lock" });
  assert.deepEqual(closedPanes(locked).map((pane) => pane.id), ["b"]);
  assert.equal(run(locked, { t: "reopen", id: "u1" }), locked);
  assert.deepEqual(order(run(locked, { t: "unlock" })), []);
});

test("a pane closed without a word about its shell keeps it", () => {
  const ws = opened(run(emptyWorkspace, open("a")), "a");
  const closed = run(ws, { t: "closePanes", ids: ["a"], undo: undo("u1") });
  assert.deepEqual(planEffects(closed, run(closed, { t: "letGo", id: "u1" })), [
    { do: "gone", pane: ws.panes.a, verdict: "keepUnseen" },
  ]);
});

test("what never had a session is gone at once", () => {
  const ws = run(emptyWorkspace, open("a"), { t: "closePanes", ids: ["a"], undo: undo("u1") });
  assert.deepEqual(ws, emptyWorkspace);
});

// --- Whatever happens -----------------------------------------------------------------

/** A small generator with a fixed seed, so that a failure can be repeated. */
function randomiser(seed: number): (below: number) => number {
  let x = seed;
  return (below) => {
    x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0;
    return (x >>> 8) % below;
  };
}

function anyAction(ws: WorkspaceState, pick: (below: number) => number, n: number): WorkspaceAction {
  const ids = Object.keys(ws.panes);
  const some = ids[pick(Math.max(ids.length, 1))] ?? "none";
  const pane: Pane | undefined = ws.panes[some];
  const tab = ws.tabs[pick(Math.max(ws.tabs.length, 1))];
  const kinds: Partial<NewPane>[] = [{}, {}, LOCAL, PLAIN, { kind: "sftp", muxName: undefined, sessionId: `sftp${n}` }];
  const more = kinds[pick(kinds.length)];
  const anEnd = [LOST, undefined, exited(0), exited(0, true), exited(0, false), exited(3), { kind: "closed" } as const];
  const choices: (() => WorkspaceAction)[] = [
    () => open(`p${n}`, more, n * 1_000),
    () => split(some, `p${n}`, kinds[pick(4)]),
    () => ({ t: "opened", id: some, gen: (pane?.gen ?? 1) - pick(2), at: n * 1_000, sessionId: `s${n}` }),
    () => ({ t: "opened", id: some, gen: pane?.gen ?? 1, at: n * 1_000, sessionId: `s${n}` }),
    () => ({ t: "openFailed", id: some, gen: pane?.gen ?? 1, at: n * 1_000, error: "e", permanent: pick(2) === 0 }),
    () => ({ t: "ended", sessionId: pane?.sessionId ?? "", at: n * 1_000, end: anEnd[pick(anEnd.length)], closeOnExit: (["clean", "always", "never"] as const)[pick(3)] }),
    () => ({ t: "retryDue", id: some, retryAt: pane?.status.s === "waiting" ? pane.status.retryAt : 0 }),
    () => ({ t: "retryNow", id: some }),
    () => ({ t: "networkBack" }),
    () => ({ t: "focusPane", id: some }),
    () => ({ t: "selectTab", tabId: tab?.id ?? "none" }),
    () => ({ t: "toggleZoom" }),
    () => ({ t: "unzoom" }),
    () => ({ t: "closePanes", ids: pick(4) === 0 && tab ? collectSessionIds(tab.layout) : [some] }),
    () => ({
      t: "closePanes",
      ids: pick(3) === 0 ? ids : pick(3) === 0 && tab ? collectSessionIds(tab.layout) : [some],
      undo: { id: `u${n}`, until: n * 1_000, verdicts: pick(2) === 0 ? {} : { [some]: "end" } },
    }),
    () => ({ t: "reopen", id: ws.closed?.[pick(ws.closed.length * 2)]?.id }),
    () => ({ t: "reopen", pane: closedPanes(ws)[pick(Math.max(1, closedPanes(ws).length))]?.id ?? "none" }),
    () => ({ t: "letGo", id: ws.closed?.[pick(ws.closed.length)]?.id ?? "none" }),
    () => ({ t: "ended", sessionId: closedPanes(ws)[pick(Math.max(1, closedPanes(ws).length))]?.sessionId ?? "", at: n * 1_000, end: anEnd[pick(anEnd.length)] }),
    () => ({ t: "noteSession", sessionId: pane?.sessionId ?? "", facts: { cwd: `/${n}` } }),
    ...(pick(6) === 0 || ws.locked ? [(): WorkspaceAction => ({ t: ws.locked ? "unlock" : "lock" })] : []),
    ...(pick(12) === 0 ? [(): WorkspaceAction => ({ t: "handOver", tabId: tab?.id ?? "none" })] : []),
    () => ({ t: "adopt", tabs: tab ? [tab] : [], panes: tab ? collectSessionIds(tab.layout).map((id) => ws.panes[id]) : [], active: tab?.id }),
  ];
  return choices[pick(choices.length)]();
}

const FOR_LIFE = ["id", "kind", "hostId", "title", "muxName", "projectId"] as const;

/** Throws when `ws` contradicts itself. */
function holdsTogether(ws: WorkspaceState): void {
  const tabIds = ws.tabs.map((tab) => tab.id);
  assert.equal(new Set(tabIds).size, tabIds.length, "two tabs with one id");
  const leaves = ws.tabs.flatMap((tab) => collectSessionIds(tab.layout));
  assert.equal(new Set(leaves).size, leaves.length, "one pane in two places");
  assert.deepEqual([...leaves].sort(), Object.keys(ws.panes).sort(), "a pane without a place, or a place without a pane");
  for (const [id, pane] of Object.entries(ws.panes)) assert.equal(pane.id, id);
  for (const tab of ws.tabs) {
    const own = collectSessionIds(tab.layout);
    assert.ok(own.includes(tab.focus), "the keys go to a pane that is not in the tab");
    if (tab.zoomed !== undefined) assert.ok(own.length > 1 && own.includes(tab.zoomed));
  }
  assert.equal(ws.active !== undefined, ws.tabs.length > 0);
  if (ws.active !== undefined) assert.ok(tabIds.includes(ws.active));
  const held = closedPanes(ws);
  assert.ok(ws.closed === undefined || ws.closed.every((entry) => entry.panes.length > 0));
  assert.equal(new Set(held.map((pane) => pane.id)).size, held.length, "one pane closed twice");
  assert.ok(held.every((pane) => !ws.panes[pane.id]), "a pane is open and closed");
  const sessions = [...Object.values(ws.panes), ...held].flatMap((pane) => pane.sessionId ?? []);
  assert.equal(new Set(sessions).size, sessions.length, "one session in two panes");
  assert.deepEqual(JSON.parse(JSON.stringify(ws)), ws);
  for (const pane of Object.values(ws.panes)) {
    if (!ws.locked) assert.notEqual(pane.status.s, "paused");
    else if (pane.kind !== "local") assert.ok(!["connected", "connecting", "waiting"].includes(pane.status.s));
  }
}

test("after any sequence of actions the tabs hold together and every id is for life", () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    const pick = randomiser(seed);
    let ws = emptyWorkspace;
    const seen: string[] = [];
    for (let n = 1; n <= 60; n += 1) {
      const action = anyAction(ws, pick, n);
      const next = run(ws, action);
      try {
        holdsTogether(next);
        for (const [id, pane] of Object.entries(next.panes)) {
          const before = ws.panes[id];
          if (!before) continue;
          for (const key of FOR_LIFE) assert.equal(pane[key], before[key], `${key} of ${id} changed`);
          assert.ok(pane.gen >= before.gen);
        }
        assert.deepEqual(
          Object.keys(next.panes).filter(
            (id) => !ws.panes[id] && seen.includes(id) && !closedPanes(ws).some((pane) => pane.id === id),
          ),
          [],
          "a pane that was closed is back",
        );
      } catch (reason) {
        throw new Error(`seed ${seed}, step ${n}, ${JSON.stringify(action)}`, { cause: reason });
      }
      seen.push(...Object.keys(next.panes));
      ws = next;
    }
  }
});

test("every session that opens is given back exactly once, and every wait and attempt is asked for once", () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    const pick = randomiser(seed * 7);
    let ws = emptyWorkspace;
    const held = new Set<string>();
    const attempts = new Set<string>();
    for (let n = 1; n <= 80; n += 1) {
      const last = n === 80;
      const action: WorkspaceAction = last
        ? { t: "closePanes", ids: Object.keys(ws.panes) }
        : anyAction(ws, pick, n);
      let next = run(ws, action);
      if (last) next = run(next, ...(next.closed ?? []).map(({ id }) => ({ t: "letGo", id }) as const));
      const effects = planEffects(ws, next);
      for (const effect of effects) {
        if (effect.do === "connect") {
          const key = `${effect.id}/${effect.gen}`;
          assert.ok(!attempts.has(key), `attempt ${key} was asked for twice`);
          attempts.add(key);
          assert.deepEqual(next.panes[effect.id].status.s, "connecting");
        } else if ((effect.do === "gone" || effect.do === "replaced") && effect.pane.sessionId !== undefined) {
          assert.ok(held.delete(effect.pane.sessionId), `${effect.pane.sessionId} was given back twice`);
        }
      }
      for (const pane of closedPanes(next)) {
        if (pane.sessionId !== undefined) held.add(pane.sessionId);
      }
      for (const pane of Object.values(next.panes)) {
        if (pane.sessionId !== undefined) held.add(pane.sessionId);
        // Whoever connects or waits has been told to, in this step or before.
        if (pane.status.s === "connecting") assert.ok(attempts.has(`${pane.id}/${pane.gen}`));
      }
      ws = next;
    }
    assert.deepEqual([...held], [], `seed ${seed}: sessions nobody shows and nobody closed`);
    assert.deepEqual(run(ws, { t: "unlock" }), emptyWorkspace);
  }
});

test("a pane can be found from its tab, its session and its place", () => {
  const ws = opened(run(emptyWorkspace, open("a"), split("a", "b")), "b");
  assert.equal(tabOfPane(ws, "b")?.id, "tab-a");
  assert.equal(tabOfPane(ws, "z"), undefined);
  assert.equal(focusedPane(ws)?.sessionId, "b.1");
  assert.equal(focusedPane(emptyWorkspace), undefined);
});
