// The session the mock backend opens with is what `npm run dev:web`, the
// design review and every picture of the mock UI show. Its output goes the way
// the app's does, so what is seen there is what the app makes of such a session.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as ipc from "../../lib/ipc";
import { TEST_MARK_KEY } from "../../lib/shellMarks";
import { deliverBlockEvent } from "../blockEvents";
import { getBlockChromeSnapshot } from "../blocks";
import { createTerminal, disposeTerminal, noteShellPlace, writeTerminal } from "../registry";
import { replacedRows, rowText } from "./blockInspect";

test("the mock's own session has signed marks: its commands have headers", async (t) => {
  let sessionId = "";
  let seen!: () => void;
  const waiting = new Promise<void>((resolve) => (seen = resolve));
  t.after(
    await ipc.onTerminalEvent((id, event) => {
      if (id !== sessionId) return;
      if (event.kind === "data") writeTerminal(id, Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0)));
      else if (event.kind === "block") deliverBlockEvent(id, event);
      else if (event.kind === "cwd" || event.kind === "branch") noteShellPlace(id, event);
      else if (event.kind === "attention") seen();
    }),
  );
  ({ sessionId } = await ipc.openTerminal("no-such-host", 100, 30));
  const { terminal } = createTerminal(sessionId, { onInput: () => {}, onResize: () => {} });
  t.after(() => disposeTerminal(sessionId));
  terminal.resize(100, 30);
  await waiting;
  await new Promise<void>((resolve) => terminal.write("", resolve));

  const blocks = getBlockChromeSnapshot(sessionId)?.blocks ?? [];
  assert.deepEqual(
    blocks.map(({ commandText, status, verified, coverable }) => [commandText, status, verified, coverable]),
    [
      ["git status", "ok", true, true],
      ["npm test", "failed", true, true],
      ["npm install", "ok", true, true],
      ["npm run agent", "running", true, true],
    ],
  );
  const headers = replacedRows(sessionId);
  assert.ok(headers.length > 0 && headers.every(([kind]) => kind === "header"));
  assert.match(rowText(terminal, headers[headers.length - 1][1]), /\$ npm run agent$/);
  for (const { meta } of blocks) {
    assert.deepEqual([meta.cwd, meta.gitBranch], ["/home/dev/srv/tethra", "main"]);
  }
  assert.ok(!JSON.stringify(getBlockChromeSnapshot(sessionId)).includes(TEST_MARK_KEY.slice(0, 16)));
});
