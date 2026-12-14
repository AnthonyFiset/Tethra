// How a tab gets from one window to another (../../terminal/windows.ts) when a
// lock comes in between, and what the code outside React knows of a lock.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { markTerminalEvents, mockOpenedWindows, mockWindowOptions } from "../../lib/ipc.mock";
import {
  type TabSource,
  type TabTarget,
  type TerminalText,
  type WorkspaceTransfer,
  heldByLock,
  moveTabsToNewWindow,
  openTransferInbox,
  openWorkspaceWindow,
  receiveTransfers,
  sendTabs,
  workspaceBus,
} from "../../terminal/windows";
import { connectErrorIsPermanent, connectErrorText, sessionIsGone } from "../connectError";
import { lockedSince, noteVaultLocked, vaultIsLocked } from "../lockState";
import type { Pane } from "../tabState";

const pane = (id: string, more: Partial<Pane> = {}): Pane => ({
  id,
  kind: "terminal",
  hostId: "h",
  title: id,
  sessionId: `s-${id}`,
  gen: 1,
  everConnected: true,
  status: { s: "connected", since: 0, attempts: 0 },
  ...more,
});

function sent(sentAt: number, more: Partial<WorkspaceTransfer> = {}): WorkspaceTransfer {
  return {
    type: "reclaim",
    id: `move-${sentAt}`,
    fromLabel: "workspace-1",
    sentAt,
    tabs: [],
    panes: [pane("a"), pane("mine", { kind: "local" }), pane("files", { kind: "sftp" }), pane("over", { status: { s: "detached" } })],
    ...more,
  };
}

test("a tab that left before a lock has no connection any more", () => {
  noteVaultLocked(true, 1_000);
  noteVaultLocked(false, 2_000);
  assert.equal(vaultIsLocked(), false);
  assert.deepEqual([lockedSince(999), lockedSince(1_000), lockedSince(1_001)], [true, true, false]);
  const now = (sentAt: number): string[] => heldByLock(sent(sentAt)).map(({ status }) => status.s);
  assert.deepEqual(now(900), ["paused", "connected", "paused", "detached"]);
  assert.deepEqual(now(1_500), ["connected", "connected", "connected", "detached"]);
  noteVaultLocked(true, 3_000);
  assert.deepEqual(now(3_500), ["paused", "connected", "paused", "detached"], "and as long as it lasts");
  noteVaultLocked(false);
});

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

type Said = { type: string; id?: string; fromLabel?: string; toLabel?: string; texts?: unknown; panes?: Pane[] };

/** The other window, played by the test: what it hears, and what it says. */
function otherWindow(): { heard: Said[]; say: (message: object) => Promise<void>; close: () => void } {
  const bus = workspaceBus();
  const heard: Said[] = [];
  bus.onmessage = ({ data }) => void heard.push(data as Said);
  return {
    heard,
    say: async (message) => {
      bus.postMessage(message);
      await settle();
    },
    close: () => bus.close(),
  };
}

/** A workspace that takes tabs, and what happens to it in order. */
function target(log: string[]): TabTarget {
  return {
    take: ({ id }) => void log.push(`take ${id}`),
    marked: ({ id }) => void log.push(`marked ${id}`),
    content: ({ id }, texts) => void log.push(`content ${id} ${Object.values(texts).map(({ text }) => text).join()}`),
  };
}

const TEXT: TerminalText = { text: "hello", cols: 80, rows: 24 };

test("a tab that comes before the workspace is there waits for it", async () => {
  openTransferInbox();
  const other = otherWindow();
  const log: string[] = [];
  await other.say(sent(1));
  await other.say(sent(2, { type: "adopt", toLabel: "workspace-9" }));
  await other.say(sent(3, { fromLabel: "main" }));
  assert.deepEqual(other.heard, [], "nobody has said that it has them");
  const stop = receiveTransfers(target(log));
  await settle();
  assert.deepEqual(log, ["take move-1"], "what is for this window, and once");
  assert.deepEqual(other.heard, [
    { type: "adopted", id: "move-1" },
    { type: "ready", fromLabel: "main" },
  ]);
  await markTerminalEvents("somebody else's");
  await markTerminalEvents("move-1");
  const content = { type: "content", id: "move-1", texts: { s: TEXT } };
  await other.say({ ...content, toLabel: "workspace-9" });
  await other.say({ ...content, toLabel: "main" });
  await other.say({ ...content, toLabel: "main" });
  assert.deepEqual(log, ["take move-1", "marked move-1", "content move-1 hello"]);
  stop();
  await other.say(sent(5));
  await other.say(sent(6));
  // The window that sent it did not wait any longer, and has closed it.
  await other.say({ type: "withdrawn", id: "move-5" });
  receiveTransfers(target(log));
  await settle();
  assert.deepEqual(log.slice(3), ["take move-6"]);
  other.close();
});

test("a tab is in its window until the new one has it, however long that takes", async () => {
  const other = otherWindow();
  const log: string[] = [];
  let there = true;
  const source: TabSource = {
    tabs: () => {
      log.push("asked for the tabs");
      return there ? { tabs: [], panes: [pane("a")], active: "t" } : undefined;
    },
    content: () => {
      log.push("content");
      return Promise.resolve({ "s-a": TEXT });
    },
  };
  let over: boolean | undefined;
  const begin = async (): Promise<string> => {
    over = undefined;
    log.length = 0;
    other.heard.length = 0;
    void moveTabsToNewWindow(source).then((moved) => (over = moved));
    // It waited a quarter of a second, and sent the tab to whoever was there.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual([log, other.heard, over], [[], [], undefined]);
    return mockOpenedWindows().at(-1)!;
  };

  const label = await begin();
  await other.say({ type: "ready", fromLabel: "workspace-somebody" });
  assert.deepEqual(log, []);
  await other.say({ type: "ready", fromLabel: label });
  assert.deepEqual(log, ["asked for the tabs"], "as they are now, not as they were");
  const [adopt] = other.heard;
  assert.deepEqual([adopt.type, adopt.toLabel, adopt.panes?.[0].id], ["adopt", label, "a"]);
  assert.equal(over, undefined, "nobody has them yet");
  await other.say({ type: "adopted", id: "another" });
  assert.equal(over, undefined);
  await other.say({ type: "adopted", id: adopt.id });
  assert.equal(over, true);
  assert.equal(log.at(-1), "content");
  assert.deepEqual(other.heard.at(-1), { type: "content", id: adopt.id, toLabel: label, texts: { "s-a": TEXT } });

  // Closed while the window was opening.
  there = false;
  await other.say({ type: "ready", fromLabel: await begin() });
  assert.equal(over, false);
  assert.deepEqual(other.heard, []);
  other.close();
});

test("a further window has the title bar of the first one", async () => {
  const [first] = JSON.parse(readFileSync("apps/tauri/src-tauri/tauri.conf.json", "utf8")).app.windows;
  await openWorkspaceWindow();
  const further = mockWindowOptions()!;
  assert.equal(further.titleBarStyle, first.titleBarStyle.toLowerCase());
  for (const key of ["hiddenTitle", "trafficLightPosition", "minWidth", "minHeight", "transparent"] as const) {
    assert.deepEqual(further[key], first[key], key);
  }
});

test("a window that closes does not wait for ever, and what it keeps nobody else takes", async () => {
  const other = otherWindow();
  const source: TabSource = {
    tabs: () => ({ tabs: [], panes: [] }),
    content: () => Promise.reject(new Error("nobody may ask")),
  };
  assert.equal(await sendTabs({ type: "reclaim" }, source, 50), false);
  await settle();
  assert.deepEqual(other.heard.map(({ type }) => type), ["reclaim", "withdrawn"]);
  assert.equal(other.heard[0].id, other.heard[1].id);

  // One that cannot say what it showed is moved all the same.
  const moving = sendTabs({ type: "reclaim" }, source, 1_000);
  await settle();
  await other.say({ type: "adopted", id: other.heard.at(-1)?.id });
  assert.equal(await moving, true);
  await settle();
  assert.deepEqual(other.heard.at(-1)?.texts, {});
  other.close();
});

test("a session that has ended on its host is not asked for again by itself", () => {
  const gone = "E_GONE: the session on the host has ended";
  assert.ok(sessionIsGone(gone) && sessionIsGone(new Error(gone)) && connectErrorIsPermanent(gone));
  assert.equal(connectErrorText(gone), "the session on the host has ended");
  assert.equal(sessionIsGone("no route to host"), false);
});

test("a tab that the other window has goes here, also when nobody says what it showed", async (t) => {
  const other = otherWindow();
  const source: TabSource = {
    tabs: () => ({ tabs: [], panes: [pane("a")] }),
    content: () => new Promise(() => undefined),
  };
  let over: boolean | undefined;
  void sendTabs({ type: "adopt", toLabel: "workspace-9" }, source).then((given) => (over = given));
  await settle();
  const { id } = other.heard[0];
  const later = setTimeout;
  const heard = (): Promise<void> => new Promise((resolve) => later(resolve, 30));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  other.say({ type: "adopted", id }).catch(() => undefined);
  await heard();
  assert.equal(over, undefined, "what it showed may take a moment");
  // The other window does not wait any longer either.
  t.mock.timers.tick(10_000);
  await heard();
  assert.equal(over, true);
  assert.deepEqual(other.heard.at(-1), { type: "content", id, toLabel: "workspace-9", texts: {} });
  other.close();
});
