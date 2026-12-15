// A shell with no hook tells the tab once. The mark is invisible; the hint is
// the only thing the user sees about it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { getNotices, installNotices, pushNotice } from "../notices";
import {
  PLAIN_SHELL_HINT,
  PLAIN_SHELL_KEY,
  PlainShellMarks,
  clearPlainShell,
  consumePlainShell,
  rememberPlainShell,
} from "../plainShell";

const bytes = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0));

test("a plain-shell mark is read whole, in pieces, and only with a safe name", () => {
  const scan = new PlainShellMarks();
  assert.equal(scan.feed(bytes("hello\x1b]133;U;sh=cmd\x07next")), "cmd");
  assert.equal(scan.feed(bytes("")), null);

  const split = new PlainShellMarks();
  assert.equal(split.feed(bytes("\x1b]133;U;sh=fi")), null);
  assert.equal(split.feed(bytes("sh\x1b\\")), "fish");

  const bad = new PlainShellMarks();
  assert.equal(bad.feed(bytes("\x1b]133;U;sh=Cmd\x07\x1b]133;U;sh=dash\x07")), "dash");
  assert.equal(new PlainShellMarks().feed(bytes("\x1b]133;A;v=2;sh=zsh\x07")), null);
});

test("the hint waits until the terminal can show it, and a real hook clears it", () => {
  const sessionId = "plain-shell-hint";
  rememberPlainShell(sessionId);
  let dispose = (): void => undefined;
  installNotices({
    sessionId,
    onDispose: (it) => {
      dispose = () => it.dispose();
    },
  });
  assert.equal(consumePlainShell(sessionId), true);
  pushNotice({
    sessionId,
    key: PLAIN_SHELL_KEY,
    tone: "info",
    text: PLAIN_SHELL_HINT,
    ttlMs: 20_000,
  });
  assert.equal(getNotices(sessionId)[0]?.text, "Command blocks are unavailable for this shell.");
  clearPlainShell(sessionId);
  assert.equal(consumePlainShell(sessionId), false);
  dispose();
});
