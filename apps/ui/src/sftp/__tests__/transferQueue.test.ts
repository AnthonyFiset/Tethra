// The list of transfers outlives the connection: a lock cuts them off, and the
// browser comes back with another one after the unlock.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { sftpTransfer } from "../../lib/ipc";
import { TransferQueueRunner } from "../transferQueue";

interface Attempt {
  sessionId: string;
  id: string;
  offset: number;
  progress: (bytes: number, kind?: string) => void;
  end: () => Promise<void>;
  fail: (reason: string) => Promise<void>;
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A queue on "one", with every attempt it makes. */
function open() {
  const attempts: Attempt[] = [];
  const transfer: typeof sftpTransfer = (sessionId, id, _direction, _local, _remote, offset, report) =>
    new Promise((resolve, reject) => {
      attempts.push({
        sessionId,
        id,
        offset,
        progress: (bytes, kind = "progress") =>
          report({ transferId: id, kind, bytesTransferred: BigInt(bytes), totalBytes: 100n, message: null }),
        end: () => (resolve(100), settled()),
        fail: (reason) => (reject(reason), settled()),
      });
    });
  const queue = new TransferQueueRunner("one", () => undefined, transfer);
  const add = (id: string): void =>
    queue.enqueue({ id, direction: "upload", localPath: `/l/${id}`, remotePath: `/r/${id}`, label: id });
  const list = (): string[] => queue.snapshot().map((item) => `${item.id} ${item.status}`);
  return { queue, add, list, attempts };
}

test("a lock cuts a transfer off, and the list says so after the unlock", async () => {
  const { queue, add, list, attempts } = open();
  for (const id of ["a", "b", "c"]) add(id);
  await attempts[0].end();
  attempts[1].progress(40);
  attempts[1].progress(40, "paused");
  await attempts[1].fail("transfer cancelled");
  // The next one is tried at once, and refused: the page may not know of the lock yet.
  await attempts[2].fail("E_LOCKED: vault is locked");
  assert.deepEqual(list(), ["a completed", "b paused", "c queued"]);
  await settled();
  assert.equal(attempts.length, 3, "nothing is tried while the vault is locked");

  queue.goOnWith("two");
  await settled();
  assert.deepEqual([attempts[3].sessionId, attempts[3].id], ["two", "c"]);
  await attempts[3].end();
  queue.resume("b");
  await settled();
  assert.deepEqual([attempts[4].sessionId, attempts[4].id, attempts[4].offset], ["two", "b", 40]);
  await attempts[4].end();
  assert.deepEqual(list(), ["a completed", "b completed", "c completed"]);
});

test("a lock that is over at once leaves nothing behind that was refused", async () => {
  const { queue, add, list, attempts } = open();
  add("a");
  add("b");
  await attempts[0].fail("transfer cancelled");
  // Unlocked again, and the browser has its new connection before the answer is there.
  queue.goOnWith("two");
  await attempts[1].fail("SFTP session not found");
  assert.deepEqual([attempts[2].sessionId, attempts[2].id], ["two", "b"]);
  await attempts[2].end();
  assert.deepEqual(list(), ["a paused", "b completed"]);
});

test("a transfer that fails by itself says why, and the next one has its turn", async () => {
  const { queue, add, list, attempts } = open();
  add("a");
  add("b");
  await attempts[0].fail("permission denied");
  assert.deepEqual(list(), ["a failed", "b running"]);
  assert.equal(queue.snapshot()[0].error, "permission denied");
  queue.goOnWith("one");
  assert.equal(attempts.length, 2, "it is the same connection");
});
