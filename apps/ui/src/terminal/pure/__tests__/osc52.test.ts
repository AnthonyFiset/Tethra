// pure/osc52.ts: what a clipboard request from a program is allowed to do
// under each setting, and how a read is answered.
import assert from "node:assert/strict";
import { test } from "node:test";

import { OSC52_MAX_WRITE_BYTES, decideOsc52, encodeOsc52Reply } from "../osc52";

const ESC = "\u001b";
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

test("OSC 52 policy: reads need the read setting, writes are bounded, a program cannot clear the clipboard", () => {
  assert.deepEqual(decideOsc52("c;?", "write"), { op: "readBlocked", selection: "c" });
  assert.deepEqual(decideOsc52(";?", "off"), { op: "readBlocked", selection: "" });
  assert.deepEqual(decideOsc52("c;?", "readWrite"), { op: "read", selection: "c" });
  assert.deepEqual(decideOsc52(`c;${b64("héllo")}`, "write"), {
    op: "write",
    selection: "c",
    text: "héllo",
    bytes: 6,
  });
  assert.equal(decideOsc52(`;${b64("tmux form")}`, "readWrite").op, "write");
  assert.equal(decideOsc52(`c;${b64("x")}`, "off").op, "writeBlocked");
  assert.deepEqual(decideOsc52("c;!!!notbase64", "write"), {
    op: "writeBlocked",
    why: "notBase64",
    bytes: 9,
  });
  const oversized = "A".repeat(Math.ceil((OSC52_MAX_WRITE_BYTES + 100) / 3) * 4);
  assert.equal((decideOsc52(`c;${oversized}`, "write") as { why: string }).why, "tooLarge");
  assert.equal(decideOsc52(`c;${b64("x".repeat(OSC52_MAX_WRITE_BYTES))}`, "write").op, "write");
  assert.equal(decideOsc52("garbage", "write").op, "ignore");
  // "Clear the clipboard" is not carried out.
  assert.deepEqual(decideOsc52("c;", "write"), { op: "ignore", why: "empty" });
  assert.equal(decideOsc52("zz;?", "readWrite").op, "ignore");
  assert.equal(encodeOsc52Reply("c", null), `${ESC}]52;c;${ESC}\\`);
  assert.equal(encodeOsc52Reply("", "hi"), `${ESC}]52;c;aGk=${ESC}\\`);
});
