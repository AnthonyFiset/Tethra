// terminal/input/history.ts: which commands the history menu offers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CommandHistory, type EndedBlock } from "../history";

let made = 0;
function block(commandText: string, change: Partial<EndedBlock> = {}): EndedBlock {
  made += 1;
  return {
    id: `s:${made}`,
    entry: "command",
    running: false,
    verified: true,
    commandText,
    incomplete: false,
    status: "ok",
    exitCode: 0,
    meta: { startedAt: made, endedAt: made + 1 },
    ...change,
  } as EndedBlock;
}

const texts = (history: CommandHistory) => history.past.map(({ text }) => text);

test("the latest comes first and each once, with how its last run went", () => {
  const history = new CommandHistory();
  const blocks = [block("make"), block("ls"), block("make", { status: "failed", exitCode: 2 })];
  history.follow(blocks);
  assert.deepEqual(
    history.past.map(({ text, status, exitCode }) => [text, status, exitCode]),
    [
      ["make", "failed", 2],
      ["ls", "ok", 0],
    ],
  );
  blocks.push(block("ls", { status: "unknown" as EndedBlock["status"], exitCode: null }));
  history.follow(blocks);
  assert.deepEqual(texts(history), ["ls", "make"]);
  assert.equal(history.past[0].status, "unknown");
});

test("a command stays when its block goes", () => {
  const history = new CommandHistory();
  const [one, two, three] = [block("one"), block("two"), block("three")];
  history.follow([one, two]);
  history.follow([three]);
  assert.deepEqual(texts(history), ["three", "two", "one"]);
  history.follow([]);
  assert.deepEqual(texts(history), ["three", "two", "one"]);
});

test("only what a shell that has proven itself ran to its end is taken", () => {
  const history = new CommandHistory();
  history.follow([
    block("forged", { verified: false }),
    block("still going", { running: true }),
    block("half of it", { incomplete: true }),
    block("the prompt", { entry: "prompt" as EndedBlock["entry"] }),
    block(" behind a blank"),
    block("bell\x07"),
    block("escape\x1b[200~"),
    block("a".repeat(20_001)),
    block("for x in 1 2\ndo\n\techo $x\ndone\n"),
  ]);
  assert.deepEqual(texts(history), ["for x in 1 2\ndo\n\techo $x\ndone"]);
});

test("a command whose text has yet to come is taken once it is there", () => {
  const history = new CommandHistory();
  const late = block("");
  history.follow([block("one"), late]);
  assert.deepEqual(texts(history), ["one"]);
  late.commandText = "two";
  history.follow([late]);
  assert.deepEqual(texts(history), ["two", "one"]);
});

test("five hundred are kept", () => {
  const history = new CommandHistory();
  history.follow(Array.from({ length: 600 }, (_, i) => block(`echo ${i}`)));
  assert.equal(history.past.length, 500);
  assert.equal(history.past[0].text, "echo 599");
});

test("what is reported is not suggested, and what is suggested is not in the list", () => {
  const history = new CommandHistory();
  history.follow([block("reported")]);
  history.note("typed");
  assert.deepEqual([...history.commands], ["typed"]);
  assert.deepEqual(texts(history), ["reported"]);
});

test("a blank at the end that belongs to the command stays with it", () => {
  const history = new CommandHistory();
  history.follow([block("cd my\\ dir\\ "), block("printf %s \\\\  "), block("touch a\\  "), block("ls  ")]);
  assert.deepEqual(texts(history), ["ls", "touch a\\ ", "printf %s \\\\", "cd my\\ dir\\ "]);
  // Where it is lost already, the rest is another command.
  const lost = new CommandHistory();
  lost.follow([block("touch a\\")]);
  assert.deepEqual(texts(lost), []);
});
