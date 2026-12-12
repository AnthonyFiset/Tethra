// What a window notes of its tabs, and what comes out of the note.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { OpenSessionDto, OpenSessionsDto } from "../../lib/ipc.mock";
import { collectSessionIds } from "../../terminal/layout";
import { type WorkspaceState, emptyWorkspace, planEffects, tabsReducer } from "../tabState";
import {
  type RevivalFacts,
  type WindowRecord,
  dropRecords,
  leftOver,
  parseRecord,
  readRecords,
  revive,
  startsIn,
  workspaceRecord,
  writeRecord,
} from "../workspaceRecord";

class FakeStore {
  readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key = (at: number): string | null => [...this.map.keys()][at] ?? null;
  getItem = (key: string): string | null => this.map.get(key) ?? null;
  setItem = (key: string, value: string): void => void this.map.set(key, value);
  removeItem = (key: string): void => void this.map.delete(key);
}

const hosts = [{ id: "h1", label: "box", color: "red" }];
const projects = [
  { id: "p1", name: "site", location: { kind: "remote" as const, hostId: "h1", path: "/srv" } },
] as unknown as RevivalFacts["projects"];

function facts(sessions: OpenSessionDto[] = [], more: Partial<RevivalFacts> = {}): RevivalFacts {
  const open: OpenSessionsDto = { run: "run-1", windows: ["main"], sessions };
  return { open, hosts, projects, restore: true, home: "/Users/qa", localColor: "grey", now: 500, ...more };
}

const session = (id: string, more: Partial<OpenSessionDto> = {}): OpenSessionDto => ({
  id,
  kind: "terminal",
  inTmux: false,
  native: false,
  ours: true,
  ...more,
});

/** Two tabs: one split twice and zoomed, with a shell of each kind, and a project. */
function workspace(): WorkspaceState {
  let ws = emptyWorkspace;
  const at = 1;
  const act = (action: Parameters<typeof tabsReducer>[1]): void => {
    ws = tabsReducer(ws, action);
  };
  const opened = (id: string): void =>
    act({ t: "opened", id, gen: 1, at, sessionId: `s-${id}`, facts: {} });
  act({ t: "openTab", tabId: "t1", at, pane: { id: "a", kind: "terminal", hostId: "h1", title: "x", muxName: "tethra-a" } });
  act({ t: "splitPane", besideId: "a", orientation: "vertical", splitId: "sp1", at, pane: { id: "b", kind: "local", hostId: "local", title: "x" } });
  act({ t: "splitPane", besideId: "b", orientation: "horizontal", splitId: "sp2", at, pane: { id: "c", kind: "sftp", hostId: "h1", title: "x" } });
  act({ t: "resizeSplit", splitId: "sp1", ratio: 0.3 });
  act({ t: "focusPane", id: "b" });
  act({ t: "toggleZoom" });
  act({ t: "openTab", tabId: "t2", at, pane: { id: "d", kind: "terminal", hostId: "h1", title: "x", projectId: "p1" } });
  for (const id of ["a", "b", "c", "d"]) opened(id);
  act({ t: "noteSession", sessionId: "s-a", facts: { client: "40.7", cwd: "/etc/secret", gitBranch: "main" } });
  act({ t: "noteSession", sessionId: "s-b", facts: { cwd: "/told/by/anybody" } });
  act({ t: "selectTab", tabId: "t1" });
  return ws;
}

const write = (ws: WorkspaceState): string =>
  workspaceRecord(ws, "run-1", {
    directoryOf: (id) => (id === "s-b" ? "/Users/qa/work" : undefined),
    sizeOf: (id) => (id === "b" ? { cols: 90, rows: 30 } : undefined),
  });

test("after a relaunch the tabs are as they were, with their names from the vault", () => {
  const before = workspace();
  const raw = write(before);
  assert.doesNotMatch(raw, /secret|anybody|"x"|gitBranch|box|site/, "nothing a program said, and no name");
  const record = parseRecord(raw)!;
  const revived = revive([{ ...record, run: "run-0" }], facts());
  assert.deepEqual(revived.tabs, before.tabs);
  assert.equal(revived.active, "t1");
  assert.deepEqual(revived.taken, []);
  const after = tabsReducer(emptyWorkspace, { t: "adopt", ...revived });
  assert.deepEqual(after.tabs, before.tabs, "order, splits, ratios, focus and zoom");
  assert.deepEqual(
    Object.values(after.panes).map((p) => [p.id, p.title, p.color, p.muxName, p.startIn, p.restored, p.client]),
    [
      ["a", "box", "red", "tethra-a", undefined, true, "40.7"],
      ["b", "Local", "grey", undefined, "/Users/qa/work", undefined, undefined],
      ["c", "box files", "red", undefined, undefined, undefined, undefined],
      ["d", "site", "red", undefined, undefined, undefined, undefined],
    ],
  );
  const connects = planEffects(emptyWorkspace, after).map((effect) => "id" in effect && effect.id);
  assert.deepEqual(connects, ["b", "a", "c", "d"], "each connects once, the one in front first");
  assert.ok(Object.values(after.panes).every((pane) => pane.sessionId === undefined));
});

test("a page that loads anew takes back what is open, and what no tab wants is named", () => {
  const record = parseRecord(write(workspace()))!;
  const open = [
    session("s-a", { inTmux: true }),
    session("s-b", { kind: "local" }),
    session("s-c", { kind: "sftp" }),
    session("s-d"),
    session("s-lost", { kind: "local" }),
    session("s-other", { ours: false, inTmux: true }),
  ];
  const revived = revive([record], facts(open, { restore: false }));
  assert.deepEqual(revived.taken, [
    { paneId: "b", sessionId: "s-b", native: false },
    { paneId: "c", sessionId: "s-c", native: false },
    { paneId: "d", sessionId: "s-d", native: false },
  ]);
  assert.deepEqual(revived.sizes, { b: { cols: 90, rows: 30 } });
  const state = Object.fromEntries(revived.panes.map((p) => [p.id, [p.status.s, p.sessionId]]));
  assert.deepEqual(state, {
    // Its host gives it the history with a new client. The old one goes.
    a: ["connecting", undefined],
    b: ["connected", "s-b"],
    c: ["connected", "s-c"],
    d: ["connected", "s-d"],
  });
  assert.deepEqual(revived.unclaimed.map(({ id }) => id), ["s-a", "s-lost"], "never one of another window");
  // The native engine has everything it has shown.
  const native = revive([record], facts([session("s-a", { inTmux: true, native: true })]));
  assert.deepEqual(native.taken.map(({ sessionId, native }) => [sessionId, native]), [["s-a", true]]);
  // The ids of an earlier run name nothing, whatever they are.
  assert.deepEqual(revive([{ ...record, run: "run-0" }], facts(open)).taken, []);
});

test("the tabs of an earlier run come back only where the user wants that", () => {
  const record = { ...parseRecord(write(workspace()))!, run: "run-0" };
  assert.deepEqual(revive([record], facts([], { restore: false })).tabs, []);
  assert.equal(revive([record], facts()).tabs.length, 2);
});

test("each window has its own note, and the main window takes those of windows that are gone", () => {
  const store = new FakeStore();
  const note = (tab: string, pane: string): string =>
    JSON.stringify({
      run: "run-0",
      tabs: [{ id: tab, layout: { type: "leaf", sessionId: pane }, focus: pane }],
      panes: [{ id: pane, kind: "local", hostId: "local" }],
      active: tab,
    });
  writeRecord("main", note("m", "p1"), store);
  writeRecord("workspace-b", note("b", "p2"), store);
  writeRecord("workspace-a", note("a", "p1"), store);
  writeRecord("workspace-open", note("o", "p4"), store);
  const { records, gone } = readRecords("main", ["main", "workspace-open"], store);
  assert.deepEqual(gone, ["workspace-a", "workspace-b"]);
  const revived = revive(records, facts());
  assert.deepEqual(revived.tabs.map(({ id }) => id), ["m", "b"], "a pane in two notes comes once");
  assert.equal(revived.active, "m");
  dropRecords(gone, store);
  assert.deepEqual([...store.map.keys()], ["tethra.workspace.v2.main", "tethra.workspace.v2.workspace-open"]);
  assert.equal(readRecords("workspace-open", ["main"], store).records.length, 1);
  assert.deepEqual(readRecords("workspace-new", ["main"], store).records, [], "a new window begins empty");
});

test("the list of an older version is read once, and then replaced", () => {
  const store = new FakeStore();
  store.setItem(
    "tethra.openTabs",
    JSON.stringify([
      { hostId: "h1", muxName: "tethra-a", projectId: null },
      { hostId: "local", muxName: null, projectId: null },
      { hostId: "h1", muxName: null, projectId: "p1" },
      { hostId: 7 },
      null,
    ]),
  );
  const { records } = readRecords("main", ["main"], store);
  const { panes, tabs, active } = revive(records, facts());
  assert.deepEqual(panes.map((p) => [p.kind, p.title, p.muxName]), [
    ["terminal", "box", "tethra-a"],
    ["local", "Local", undefined],
    ["terminal", "site", undefined],
  ]);
  assert.equal(active, tabs[2].id);
  writeRecord("main", "{}", store);
  assert.equal(store.getItem("tethra.openTabs"), null);
});

test("a note that is broken is read as far as it makes sense", () => {
  for (const raw of [null, "", "{", "7", "null", "{}", '{"tabs":[],"panes":{}}']) {
    assert.equal(parseRecord(raw), undefined, String(raw));
  }
  const whole = JSON.parse(write(workspace())) as WindowRecord;
  const broken = (change: (record: Record<string, never>) => void): WindowRecord => {
    const copy = structuredClone(whole) as unknown as Record<string, never>;
    change(copy);
    return parseRecord(JSON.stringify(copy))!;
  };
  type Any = { [key: string]: Any } & Any[];
  const leaves = (record: WindowRecord): string[] =>
    record.tabs.map((tab) => collectSessionIds(tab.layout).join(""));
  const withoutB = broken((r) => ((r.panes as unknown as Any)[1] = { id: "b", kind: "shell" } as unknown as Any));
  assert.deepEqual(leaves(withoutB), ["ac", "d"]);
  assert.equal(withoutB.tabs[0].focus, "a", "the focus goes to one that is there");
  assert.equal(withoutB.tabs[0].zoomed, undefined);
  const twice = broken((r) => (r.tabs as unknown as Any).push((r.tabs as unknown as Any)[0]));
  assert.equal(twice.tabs.length, 2, "no pane is in two places");
  const ratio = broken((r) => ((r.tabs as unknown as Any)[0].layout.ratio = "much" as unknown as Any));
  assert.equal((ratio.tabs[0].layout as { ratio: number }).ratio, 0.5);
  const noTab = broken((r) => ((r.tabs as unknown as Any)[0] = "?" as unknown as Any));
  assert.deepEqual(noTab.panes.map(({ id }) => id), ["d"]);
  for (const [field, value] of [["muxName", "a b; rm"], ["startIn", "work"], ["startIn", "/a\nb"], ["size", { cols: -1, rows: 2 }]]) {
    const read = broken((r) => ((r.panes as unknown as Any)[1][field as string] = value as unknown as Any));
    assert.equal(read.panes[1][field as "size"], undefined, String(field));
  }
  // A directory is for a shell on this computer only.
  const remote = broken((r) => ((r.panes as unknown as Any)[0].startIn = "/srv" as unknown as Any));
  assert.equal(remote.panes[0].startIn, undefined);
  // A host that has left the vault takes its panes with it, and no others.
  const left = revive([whole], facts([], { hosts: [] }));
  assert.deepEqual(left.panes.map(({ id }) => id), ["b"]);
  assert.deepEqual(left.tabs[0].layout, { type: "leaf", sessionId: "b" });
});

test("a shell that has ended is not noted", () => {
  const ws = tabsReducer(workspace(), {
    t: "ended",
    sessionId: "s-b",
    at: 10_000,
    closeOnExit: "never",
    end: { kind: "exited", status: 0, signal: null, mux_alive: null } as never,
  });
  assert.equal(ws.panes.b.status.s, "ended");
  assert.deepEqual(parseRecord(write(ws))!.panes.map(({ id }) => id), ["a", "c", "d"]);
});

test("a tab that was opened before the notes were read keeps its session", () => {
  const open = (sessionId?: string): WorkspaceState => {
    const pane = { id: "new", kind: "local" as const, hostId: "local", title: "x" };
    const ws = tabsReducer(emptyWorkspace, { t: "openTab", tabId: "t9", at: 1, pane });
    if (!sessionId) return ws;
    return tabsReducer(ws, { t: "opened", id: "new", gen: 1, at: 1, sessionId, facts: {} });
  };
  const there = [session("mine", { kind: "local" }), session("old", { kind: "local" })];
  const { unclaimed } = revive([], facts(there));
  const left = (ws: WorkspaceState): string[] => leftOver(unclaimed, ws).map(({ id }) => id);
  assert.deepEqual(left(emptyWorkspace), ["mine", "old"]);
  assert.deepEqual(left(open("mine")), ["old"]);
  // It may be any of them, so none is closed.
  assert.deepEqual(left(open()), []);
  // A tab that was closed a moment ago can still come back.
  const closed = tabsReducer(open("mine"), { t: "closePanes", ids: ["new"], undo: { id: "u", until: 9, verdicts: {} } });
  assert.equal(closed.closed?.length, 1);
  assert.deepEqual(left(closed), ["old"]);
});

test("only a shell on this computer begins where it was", () => {
  const { a, b, c, d } = workspace().panes;
  const told = (): string => "/told";
  assert.deepEqual([a, b, c, d].map((pane) => startsIn(pane, told)), [undefined, "/told", undefined, undefined]);
  const before = { ...b, startIn: "/before" };
  assert.equal(startsIn(before, () => undefined), "/before", "its shell has not said anything in this window yet");
  assert.equal(startsIn({ ...before, projectId: "p1" }, told), undefined);
});
