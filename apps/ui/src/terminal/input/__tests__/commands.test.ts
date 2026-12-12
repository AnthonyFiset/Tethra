// The Edit menu and the text in a prompt box.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ECHO_MS } from "../../../sessions/commandEcho";
import { acceptEditorKey, promptEditorCommand, registerEditorCommands } from "../commands";

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the menu reaches the box that is on the page, and no other", () => {
  const done: string[] = [];
  const first = registerEditorCommands("a", (command) => Boolean(done.push(`first ${command}`)));
  const second = registerEditorCommands("a", (command) => Boolean(done.push(`second ${command}`)));
  first();
  assert.equal(promptEditorCommand("a", "selectAll"), true);
  assert.equal(promptEditorCommand("b", "selectAll"), false);
  second();
  assert.equal(promptEditorCommand("a", "selectAll"), false);
  assert.deepEqual(done, ["second selectAll"]);
});

test("a press that comes as a key and from the menu is carried out once", async () => {
  let pasted = 0;
  const gone = registerEditorCommands("a", () => Boolean(++pasted));
  assert.equal(acceptEditorKey("paste"), true);
  assert.equal(promptEditorCommand("a", "paste"), true, "nothing is left for the terminal to do");
  assert.equal(pasted, 0, "the box has done it for the key");
  await later(ECHO_MS + 20);
  assert.equal(promptEditorCommand("a", "paste"), true);
  assert.equal(pasted, 1);
  assert.equal(acceptEditorKey("paste"), false, "the menu came first this time");
  gone();
});

test("what the box cannot do is the terminal's", async () => {
  await later(ECHO_MS + 20);
  const gone = registerEditorCommands("a", () => false);
  assert.equal(promptEditorCommand("a", "copy"), false);
  gone();
});
