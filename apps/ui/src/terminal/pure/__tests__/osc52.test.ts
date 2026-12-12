// pure/osc52.ts: what a clipboard request from a program is allowed to do
// under each setting, and how a permitted read is answered.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  OSC52_MAX_READ_BYTES,
  OSC52_MAX_WRITE_BYTES,
  decideOsc52,
  encodeOsc52Reply,
} from "../osc52";

const ESC = "\u001b";
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

test("OSC 52 policy: reads need the read setting, writes are bounded, a program cannot clear the clipboard", () => {
  assert.deepEqual(decideOsc52("c;?", "write"), { op: "readBlocked" });
  assert.deepEqual(decideOsc52(";?", "off"), { op: "readBlocked" });
  assert.deepEqual(decideOsc52("ps;?", "write"), { op: "readBlocked" });
  assert.deepEqual(decideOsc52("c;?", "readWrite"), { op: "read", selection: "c" });
  assert.deepEqual(decideOsc52(";?", "readWrite"), { op: "read", selection: "" });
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
  assert.equal(
    (decideOsc52(`c;${b64("x".repeat(OSC52_MAX_WRITE_BYTES + 1))}`, "write") as { why: string }).why,
    "tooLarge",
  );
  assert.equal(decideOsc52("garbage", "write").op, "ignore");
  // "Clear the clipboard" is not carried out.
  assert.deepEqual(decideOsc52("c;", "write"), { op: "ignore", why: "empty" });
  assert.deepEqual(decideOsc52(`c;${b64("\ufeff")}`, "write"), { op: "ignore", why: "empty" });
  assert.equal(decideOsc52("zz;?", "readWrite").op, "ignore");
});

test("a write reaches the clipboard only when it names the clipboard, or names nothing", () => {
  for (const selection of ["p", "q", "s", "0", "7", "ps", "s0"]) {
    for (const pref of ["off", "write", "readWrite"] as const) {
      assert.deepEqual(
        decideOsc52(`${selection};${b64("x")}`, pref),
        { op: "ignore", why: "otherSelection" },
        `${selection} under ${pref}`,
      );
    }
  }
  for (const selection of ["", "c", "pc", "cs0"]) {
    assert.equal(decideOsc52(`${selection};${b64("x")}`, "write").op, "write", selection);
  }
});

test("the answer to a permitted read carries the clipboard, and never a word of the program's choosing", () => {
  assert.deepEqual(encodeOsc52Reply("c", "hi"), {
    reply: `${ESC}]52;c;aGk=${ESC}\\`,
    withheld: false,
  });
  assert.equal(encodeOsc52Reply("", "hi").reply, `${ESC}]52;c;aGk=${ESC}\\`);
  assert.equal(encodeOsc52Reply("p", "hi").reply, `${ESC}]52;p;aGk=${ESC}\\`);
  // "ps" would be a command name at a shell prompt.
  assert.equal(encodeOsc52Reply("ps", "hi").reply, `${ESC}]52;c;aGk=${ESC}\\`);
  assert.equal(encodeOsc52Reply("c", "").reply, `${ESC}]52;c;${ESC}\\`);
  assert.equal(encodeOsc52Reply("c", "é€😀").reply, `${ESC}]52;c;${b64("é€😀")}${ESC}\\`);
});

test("a clipboard over the limit is answered empty, never cut", () => {
  const atLimit = encodeOsc52Reply("c", "x".repeat(OSC52_MAX_READ_BYTES));
  assert.equal(atLimit.withheld, false);
  assert.equal(atLimit.reply.length, `${ESC}]52;c;${ESC}\\`.length + Math.ceil(OSC52_MAX_READ_BYTES / 3) * 4);

  // The limit counts bytes: this text is one character under it and one byte over.
  const over = encodeOsc52Reply("c", "x".repeat(OSC52_MAX_READ_BYTES - 1) + "é");
  assert.deepEqual(over, { reply: `${ESC}]52;c;${ESC}\\`, withheld: true });
});
