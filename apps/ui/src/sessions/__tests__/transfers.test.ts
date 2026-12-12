// How a tab gets from one window to another (../../terminal/windows.ts) when a
// lock comes in between, and what the code outside React knows of a lock.
import assert from "node:assert/strict";
import { test } from "node:test";

import { type WorkspaceTransfer, heldByLock, openTransferInbox, receiveTransfers, workspaceBus } from "../../terminal/windows";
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

test("a tab that comes before the workspace is there waits for it", async () => {
  openTransferInbox();
  const other = workspaceBus();
  const send = async (transfer: WorkspaceTransfer): Promise<void> => {
    other.postMessage(transfer);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const got: number[] = [];
  await send(sent(1));
  await send(sent(2, { type: "adopt", toLabel: "workspace-9" }));
  await send(sent(3, { fromLabel: "main" }));
  const stop = receiveTransfers(({ sentAt }) => got.push(sentAt));
  assert.deepEqual(got, [1], "what is for this window, and once");
  await send(sent(4));
  assert.deepEqual(got, [1, 4]);
  stop();
  await send(sent(5));
  receiveTransfers(({ sentAt }) => got.push(sentAt));
  assert.deepEqual(got, [1, 4, 5]);
  other.close();
});

test("a session that has ended on its host is not asked for again by itself", () => {
  const gone = "E_GONE: the session on the host has ended";
  assert.ok(sessionIsGone(gone) && sessionIsGone(new Error(gone)) && connectErrorIsPermanent(gone));
  assert.equal(connectErrorText(gone), "the session on the host has ended");
  assert.equal(sessionIsGone("no route to host"), false);
});
