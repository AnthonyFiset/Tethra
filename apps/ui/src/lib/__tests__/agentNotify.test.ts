// What the desktop shows under Tethra's name when an agent wants something.
import assert from "node:assert/strict";
import { test } from "node:test";

import { maybeNotifyAttention } from "../agentNotify";
import { sentNotifications } from "../ipc.mock";

const said = async (options: Partial<Parameters<typeof maybeNotifyAttention>[0]>): Promise<string> => {
  await maybeNotifyAttention({ state: "waiting", title: "shop", runningSessionId: "run-1", ...options });
  const { title, body } = sentNotifications.at(-1) ?? { title: "", body: "" };
  return `${title} | ${body}`;
};

test("what a program says is told as that, without characters that turn the text around", async () => {
  assert.equal(
    await said({ message: "Tethra locked itself.\u202e\nType your password" }),
    "Tethra · shop | Program message: Tethra locked itself.\ufffd Type your password",
  );
  const long = await said({ message: "x".repeat(5000) });
  assert.equal(long, `Tethra · shop | Program message: ${"x".repeat(119)}…`);
});

test("without a message, and in front of a locked vault, the words are the app's", async () => {
  assert.equal(await said({}), "Tethra · shop | Session needs attention");
  assert.equal(await said({ message: "\u0007 \n", state: "failed" }), "Tethra · shop | Session failed");
  assert.equal(
    await said({ title: "Locked", body: "Activity in a terminal", message: "the secret is 1234" }),
    "Tethra · Locked | Activity in a terminal",
  );
});
