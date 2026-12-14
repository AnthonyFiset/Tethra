// The mock backend counts the output that no window has acknowledged as the
// app's output pump does, so a test of the UI can see whether everything a
// session sent is acknowledged in the end.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as mock from "../ipc.mock";
import { bytesOf, latin1 } from "./markVectors";

const hooks = window as unknown as {
  __tethraSkipFixture?: boolean;
  __tethraFeedB64: (b64: string) => boolean;
};

const MARK = "\x1b]133;D;0\x07";

/** Opens a session that has sent nothing yet. */
async function open(): Promise<string> {
  hooks.__tethraSkipFixture = true;
  const { sessionId } = await mock.openTerminal("no-such-host", 80, 24);
  return sessionId;
}

function print(output: string): void {
  assert.equal(hooks.__tethraFeedB64(btoa(latin1(bytesOf(output)))), true);
}

test("output counts until it is acknowledged, marks included", async () => {
  const session = await open();
  assert.equal(mock.mockUnacknowledged(session), 0);
  print(`one${MARK}`);
  print("ÿ\u0000two");
  const sent = 3 + MARK.length + 5;
  assert.equal(mock.mockUnacknowledged(session), sent);

  await mock.terminalAck(session, 0);
  assert.equal(mock.mockUnacknowledged(session), sent);
  await mock.terminalAck(session, 3 + MARK.length);
  assert.equal(mock.mockUnacknowledged(session), 5);
  await mock.terminalAck(session, 5);
  assert.equal(mock.mockUnacknowledged(session), 0);
});

test("more than was sent stands for all of it, and nothing is left over", async () => {
  const session = await open();
  print("four");
  await mock.terminalAck(session, 1000);
  assert.equal(mock.mockUnacknowledged(session), 0);
  print("again");
  assert.equal(mock.mockUnacknowledged(session), 5);
  await mock.terminalAckAll(session);
  assert.equal(mock.mockUnacknowledged(session), 0);
});

test("each session is counted on its own", async () => {
  const first = await open();
  print("first");
  const second = await open();
  print("2nd");
  await mock.terminalAckAll(first);
  assert.equal(mock.mockUnacknowledged(first), 0);
  assert.equal(mock.mockUnacknowledged(second), 3);
});

test("a session that is not there needs no acknowledgement", async () => {
  await mock.terminalAck("no-such-session", 10);
  assert.equal(mock.mockUnacknowledged("no-such-session"), 0);
});

test("what is not a number of bytes is refused, as the app refuses it", async () => {
  const session = await open();
  print("output");
  for (const bytes of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(mock.terminalAck(session, bytes), /invalid args/, `${bytes}`);
  }
  assert.equal(mock.mockUnacknowledged(session), 6);
});
