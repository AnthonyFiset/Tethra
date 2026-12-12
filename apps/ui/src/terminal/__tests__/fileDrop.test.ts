// Files dropped on a terminal: what reaches the PTY, and when nothing does.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { droppedText, getDropTarget, handleFileDrag, subscribeDropTarget } from "../fileDrop";
import { registerPromptLine } from "../input/commands";
import { getNotices } from "../notices";
import { askBeforeWriting, cancelPasteQuestion, getPasteQuestion } from "../paste";
import { sanitizePtyText } from "../pure/ptyText";
import { setSessionLocal } from "../sessionPlace";
import { forced, openSession, settled } from "./ptySession";

const ESC = "\u001b";
/** Names a file can have that a shell or a terminal would make something of. */
const AWKWARD = [
  "/tmp/My File (1).txt",
  "/tmp/it's $HOME;touch `x` && y",
  "/tmp/a\nrm -rf b",
  "/tmp/a\r",
  `/tmp/${ESC}[201~\rb`,
  "/tmp/a\u0001'!echo b",
  "/tmp/c1\u009b31m",
  "/tmp/back\\slash\ttab",
  "/tmp/star*?[x] ~#!bang",
  "/tmp/naïve 😀",
];

const unlocked = (): boolean => false;

test("a dropped name is one word to a shell, byte for byte, and never holds a line break", () => {
  const text = droppedText(AWKWARD);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text, /[\u0000-\u001f\u007f-\u009f]/);
  assert.equal(sanitizePtyText(text).text, text, "a paste changes nothing in it");
  for (const [shell, args] of [
    ["/bin/bash", ["--noprofile", "--norc", "-c"]],
    ["/bin/zsh", ["-f", "-c"]],
  ] as const) {
    const read = execFileSync(shell, [...args, `printf '%s\\0' ${text}`], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "en_US.UTF-8" },
    }).toString("utf8");
    assert.deepEqual(read.split("\0").slice(0, -1), AWKWARD, shell);
  }
});

test("a drop writes the quoted paths and a space to the terminal under the pointer, and no Enter", async (t) => {
  const { sessionId, log } = await openSession(t);
  const points: Array<[number, number]> = [];
  await handleFileDrag(
    { type: "drop", x: 12, y: 34, paths: ["/tmp/a.txt", "/tmp/My File.txt"] },
    (x, y) => (points.push([x, y]), sessionId),
    unlocked,
  );
  await settled();
  assert.deepEqual(points, [[12, 34]]);
  assert.equal(forced(log), "/tmp/a.txt '/tmp/My File.txt' ");
  assert.deepEqual(getNotices(sessionId), []);
});

test("a name that looks like several commands is written without a question", async (t) => {
  const { sessionId, log } = await openSession(t);
  await handleFileDrag(
    { type: "drop", x: 0, y: 0, paths: ["/tmp/a\nrm -rf b"] },
    () => sessionId,
    unlocked,
  );
  await settled();
  assert.equal(getPasteQuestion(sessionId), undefined);
  assert.equal(forced(log), "$'/tmp/a\\nrm -rf b' ");
});

test("nothing is written while the vault is locked, off a terminal, or under a question", async (t) => {
  const { sessionId, log } = await openSession(t);
  const drop = { type: "drop", x: 0, y: 0, paths: ["/tmp/a"] } as const;
  const event = { ...drop, paths: [...drop.paths] };
  await handleFileDrag(event, () => sessionId, () => true);
  await handleFileDrag(event, () => undefined, unlocked);
  await handleFileDrag({ ...event, paths: [] }, () => sessionId, unlocked);
  const asked = askBeforeWriting(sessionId, {
    kind: "paste",
    reasons: ["multiline"],
    receiver: "shell",
    text: "a\nb",
  } as unknown as Parameters<typeof askBeforeWriting>[1]);
  await handleFileDrag(event, () => sessionId, unlocked);
  cancelPasteQuestion(sessionId);
  await asked;
  await settled();
  assert.equal(forced(log), "");
});

test("the terminal under the pointer is marked until the files are dropped or leave", async (t) => {
  const { sessionId } = await openSession(t);
  const seen: Array<string | undefined> = [];
  t.after(subscribeDropTarget(() => seen.push(getDropTarget())));
  const at = (x: number): string | undefined => (x < 10 ? sessionId : undefined);
  for (const x of [1, 2, 20, 3]) await handleFileDrag({ type: "over", x, y: 0 }, at, unlocked);
  await handleFileDrag({ type: "leave" }, at, unlocked);
  await handleFileDrag({ type: "over", x: 1, y: 0 }, at, unlocked);
  await handleFileDrag({ type: "drop", x: 1, y: 0, paths: ["/tmp/a"] }, at, unlocked);
  await handleFileDrag({ type: "over", x: 1, y: 0 }, at, () => true);
  assert.deepEqual(seen, [sessionId, undefined, sessionId, undefined, sessionId, undefined]);
});

test("a drop goes into the line of the session's prompt box, and past a box that has none", async (t) => {
  const { sessionId, log } = await openSession(t);
  const entered: string[] = [];
  let atPrompt = true;
  t.after(
    registerPromptLine(sessionId, (text, source) => {
      if (atPrompt) entered.push(`${source}: ${text}`);
      return atPrompt;
    }),
  );
  const drop = (): Promise<void> =>
    handleFileDrag({ type: "drop", x: 0, y: 0, paths: ["/tmp/a"] }, () => sessionId, unlocked);
  await drop();
  await settled();
  assert.deepEqual(entered, ["drop: /tmp/a "]);
  assert.equal(forced(log), "");
  // A program runs.
  atPrompt = false;
  await drop();
  await settled();
  assert.equal(entered.length, 1);
  assert.equal(forced(log), "/tmp/a ");
});

test("in a session on another machine the user is told whose paths they are", async (t) => {
  const { sessionId } = await openSession(t);
  setSessionLocal(sessionId, false);
  await handleFileDrag({ type: "drop", x: 0, y: 0, paths: ["/tmp/a"] }, () => sessionId, unlocked);
  assert.deepEqual(
    getNotices(sessionId).map((notice) => notice.text),
    ["These are paths on this computer. The remote host cannot see them."],
  );
});
