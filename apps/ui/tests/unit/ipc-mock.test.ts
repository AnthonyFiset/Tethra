// Under test, src/lib/ipc.ts (the only module allowed to import Tauri) is
// replaced by src/lib/ipc.mock.ts, the in-memory backend of the mock UI. A
// module that imports lib/ipc therefore runs unchanged, and a test observes
// what it did through the same mock.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as ipc from "@ui/lib/ipc";
import * as mock from "@ui/lib/ipc.mock";
import { TransferQueueRunner, type TransferItem } from "@ui/sftp/transferQueue";
import { injectShellText } from "@ui/terminal/inject";

test("lib/ipc is the mock backend", async () => {
  assert.equal(ipc.sendTerminalInput, mock.sendTerminalInput);
  assert.equal(ipc.onTerminalEvent, mock.onTerminalEvent);
  // Answered in memory: the real module would need the Tauri runtime.
  assert.equal(typeof (await ipc.nativeTerminalAvailable()), "boolean");
});

test("what a module sends to a terminal comes back from the mock as a terminal event", async (t) => {
  type Seen = { sessionId: string; event: ipc.TerminalEvent };
  let deliver!: (seen: Seen) => void;
  const first = new Promise<Seen>((resolve) => (deliver = resolve));
  // Listen before acting, and stop listening when the test ends.
  const unlisten = await ipc.onTerminalEvent((sessionId, event) => deliver({ sessionId, event }));
  t.after(unlisten);

  // terminal/inject.ts imports sendTerminalInput from "../lib/ipc".
  injectShellText("session-1", "echo hi", { clearLine: false });

  const { sessionId, event } = await first;
  assert.equal(sessionId, "session-1");
  assert.ok(event.kind === "data");
  // Terminal data crosses IPC as base64; the mock echoes what it was sent.
  assert.ok(atob(event.data).includes("echo hi"));
});

test("a module with its own state machine runs to completion against the mock", async () => {
  // sftp/transferQueue.ts imports sftpTransfer from "../lib/ipc".
  const finished = await new Promise<TransferItem>((resolve) => {
    const queue = new TransferQueueRunner("sftp-1", () => {
      const [item] = queue.snapshot();
      if (item?.status === "completed") resolve(item);
    });
    queue.enqueue({
      id: "transfer-1",
      direction: "upload",
      localPath: "/tmp/report.txt",
      remotePath: "/srv/report.txt",
      label: "report.txt",
    });
  });

  assert.ok(finished.bytesTransferred > 0);
  assert.equal(finished.bytesTransferred, finished.totalBytes);
});
