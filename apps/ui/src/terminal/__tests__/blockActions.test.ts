// What the buttons and the menu of a block do (../blockMenuBridge.ts): what
// reaches the clipboard, what reaches the shell, and what is said about it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { onTerminalEvent } from "../../lib/ipc";
import { rerunLastBlock, runBlockAction } from "../blockMenuBridge";
import { blockActions, type BlockActionId } from "../blockModel";
import {
  getBlockChromeSnapshot,
  lastBlockCommand,
  setBlockRerunHandler,
  type BlockChromeEntry,
} from "../blocks";
import { bindInjectGates, injectShellText } from "../inject";
import { getNotices } from "../notices";
import { getPasteQuestion } from "../paste";
import { applyPromptEvent } from "../promptState";
import { blurAllTerminals, focusTerminal, suppressAllTerminalUserInput } from "../registry";
import { EXACT_COMMANDS } from "./blockRecordingsOutput";
import { RECORDING_KEY, SHELL_RECORDINGS } from "./blockRecordingsShell";
import { openMarkedReplay, type MarkedRecording, type MarkedReplay } from "./blockReplay";

let sessions = 0;

interface Session extends MarkedReplay {
  /** What was handed on for the shell's prompt. */
  inserted: string[];
  commands(): BlockChromeEntry[];
  act(action: BlockActionId, label: string): Promise<boolean>;
  /** The strip over the terminal: [tone, text, label of its button]. */
  said(): Array<[string, string, string | undefined]>;
}

const EMPTY: MarkedRecording = { shell: "zsh", cols: 80, rows: 24, key: RECORDING_KEY, steps: [] };

async function open(
  t: TestContext,
  recording = EMPTY,
  key: string | null = RECORDING_KEY,
): Promise<Session> {
  const replay = await openMarkedReplay(recording, `actions-${++sessions}`, { key });
  t.after(() => replay.close());
  const { sessionId } = replay;
  const inserted: string[] = [];
  setBlockRerunHandler(sessionId, (command) => inserted.push(command));
  const commands = (): BlockChromeEntry[] =>
    (getBlockChromeSnapshot(sessionId)?.blocks ?? []).filter((b) => b.entry === "command");
  return {
    ...replay,
    inserted,
    commands,
    act: (action, label) => {
      const block = commands().find((b) => b.commandText === label);
      assert.ok(block, `a block labelled ${JSON.stringify(label)}`);
      return runBlockAction(sessionId, block.id, action);
    },
    said: () => getNotices(sessionId).map((n) => [n.tone, n.text, n.action?.label]),
  };
}

const mark = (body: string): string => `\x1b]133;${body};k=${RECORDING_KEY}\x07`;
/** A prompt of a shell whose line editor takes a paste as one piece. */
const ASK = mark("A;v=2;sh=zsh;bp=1") + "$ " + mark("B");
const runs = (command: string, output: string): string =>
  `${command.replaceAll("\n", "\r\n")}\r\n${mark(`C;cmdline_url=${encodeURIComponent(command)}`)}${output}`;
const ran = (command: string, output = ""): string => runs(command, output) + mark("D;0") + ASK;

/** Stands in for the system's clipboard. */
function clipboard(t: TestContext): { texts: string[]; refuse: boolean } {
  const board = { texts: [] as string[], refuse: false };
  const was = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: async (text: string) => {
        if (board.refuse) throw new Error("not allowed");
        board.texts.push(text);
      },
    },
    configurable: true,
  });
  t.after(() => {
    if (was) Object.defineProperty(navigator, "clipboard", was);
    else Reflect.deleteProperty(navigator, "clipboard");
  });
  return board;
}

test("every copy is confirmed with what was copied", async (t) => {
  const board = clipboard(t);
  const session = await open(t);
  await session.feed(ASK + ran("seq 3", "1\r\n2\r\n3\r\n"));
  assert.equal(await session.act("copyCommand", "seq 3"), true);
  assert.deepEqual(session.said(), [["success", "Copied the command", undefined]]);
  assert.equal(await session.act("copyOutput", "seq 3"), true);
  assert.deepEqual(session.said(), [["success", "Copied 3 lines", undefined]]);
  assert.equal(await session.act("copyBlock", "seq 3"), true);
  assert.deepEqual(session.said(), [["success", "Copied the command and 3 lines of output", undefined]]);
  assert.deepEqual(board.texts, ["seq 3", "1\n2\n3", "seq 3\n\n1\n2\n3"]);
});

test("a copy that is not all of it says what is missing", async (t) => {
  const board = clipboard(t);
  const session = await open(t);
  session.terminal.options.scrollback = 100;
  await session.feed(ASK + runs("make", "one\r\ntwo\r\n"));
  assert.deepEqual(
    blockActions(session.commands()[0]).items.map((item) => [item.label, item.blocked]),
    [
      ["Copy command", null],
      ["Copy output so far", null],
      ["Copy block", null],
      ["Re-run", "The shell is not at a prompt."],
    ],
  );
  await session.act("copyOutput", "make");
  assert.deepEqual(session.said(), [["info", "Copied 2 lines of output so far", undefined]]);

  await session.feed("x\r\n".repeat(400) + mark("D;0") + ASK);
  assert.equal(blockActions(session.commands()[0]).items[1].label, "Copy output");
  await session.act("copyOutput", "make");
  const lines = board.texts.at(-1)?.split("\n").length;
  assert.ok(lines && lines > 100 && lines < 400);
  assert.deepEqual(session.said(), [
    ["info", `Copied ${lines} lines; older lines have left scrollback`, undefined],
  ]);

  const partial = await open(t, SHELL_RECORDINGS.b12_heredoc);
  await partial.play();
  await partial.act("copyCommand", "cat <<EOF");
  assert.deepEqual(partial.said(), [
    ["info", "Copied the part of the command that the shell reported", undefined],
  ]);
  assert.equal(board.texts.at(-1), "cat <<EOF");
});

test("a copy that did not happen is not confirmed", async (t) => {
  const board = clipboard(t);
  const session = await open(t);
  await session.feed(ASK + ran("echo hi", "hi\r\n") + ran("true"));
  board.refuse = true;
  assert.equal(await session.act("copyOutput", "echo hi"), false);
  assert.deepEqual(session.said(), [["warning", "Couldn't copy to the clipboard.", undefined]]);
  board.refuse = false;
  // There is nothing to copy: the clipboard keeps what it holds.
  assert.equal(blockActions(session.commands()[1]).items[1].blocked, "This command printed nothing.");
  assert.equal(await session.act("copyOutput", "true"), false);
  assert.deepEqual(session.said(), [["info", "There is no text left to copy.", undefined]]);
  // A menu that was open when the block went away.
  assert.equal(await runBlockAction(session.sessionId, "block-99", "copyCommand"), false);
  assert.deepEqual(board.texts, []);
});

test("a command goes back to the prompt exactly as it was run", async (t) => {
  const session = await open(t, EXACT_COMMANDS);
  await session.play();
  const commands = [
    "echo hi >copy.txt",
    "echo https://example.test/cb?code=42",
    "sleep 1;cat README.md",
    "ls -la 2>cmd.err",
  ];
  for (const command of commands) assert.equal(await session.act("rerun", command), true);
  assert.deepEqual(session.inserted, commands);
  assert.equal(await rerunLastBlock(session.sessionId), true);
  assert.equal(session.inserted.at(-1), commands.at(-1));
  // It is on the prompt's row: there is nothing to add.
  assert.deepEqual(session.said(), []);
});

test("a command that would lose characters on its way is not inserted, and can be copied instead", async (t) => {
  const board = clipboard(t);
  const says =
    "Nothing was inserted: this command holds control characters, which cannot be put at the prompt.";
  for (const command of ["printf '\x1b[31mred'", "echo a\x7fb", "echo a\rb", "echo a\u009bb", "echo \x01\necho two"]) {
    const session = await open(t);
    await session.feed(ASK + ran(command, "x\r\n"));
    for (const ask of [
      () => runBlockAction(session.sessionId, session.commands()[0].id, "rerun"),
      () => rerunLastBlock(session.sessionId),
    ]) {
      assert.equal(await ask(), false);
      assert.deepEqual(session.said(), [["warning", says, "Copy command"]], JSON.stringify(command));
    }
    assert.equal(lastBlockCommand(session.sessionId), undefined);
    assert.deepEqual(session.inserted, []);
    getNotices(session.sessionId)[0].action?.run();
    assert.equal(board.texts.pop(), command);
  }
});

test("no line of a command reaches the shell before the user has seen them all", async (t) => {
  // As the app inserts, but for the shield against clicks, which is an element.
  bindInjectGates({
    suppressAll: suppressAllTerminalUserInput,
    armShield: () => undefined,
    blurAll: blurAllTerminals,
    focus: focusTerminal,
  });
  const decoder = new TextDecoder();
  for (const command of ["echo one\necho two\necho three", "echo a\tb"]) {
    for (const paste of [null, false, true]) {
      const session = await open(t);
      const { sessionId } = session;
      setBlockRerunHandler(sessionId, (text) => void injectShellText(sessionId, text, { run: false }));
      // A program can switch the terminal's mode on: that alone proves nothing.
      await session.feed(`${ASK}${ran(command, "x\r\n")}\x1b[?2004${paste === false ? "l" : "h"}`);
      applyPromptEvent(sessionId, { phase: "promptStart", integration: { bracketed_paste: paste } });
      let written = "";
      const stop = await onTerminalEvent((id, event) => {
        if (id !== sessionId || event.kind !== "data") return;
        written += decoder.decode(Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0)));
      });
      t.after(stop);
      assert.equal(await runBlockAction(sessionId, session.commands()[0].id, "rerun"), true);
      const pasted = `\x15\x15\x1b[200~${command}\x1b[201~`;
      const come = (): boolean => Boolean(getPasteQuestion(sessionId)) || written.startsWith(pasted);
      for (let i = 0; i < 100 && !come(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // What follows the question would follow it at once.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const question = getPasteQuestion(sessionId);
      if (paste) {
        assert.equal(question, undefined);
        assert.ok(written.startsWith(pasted), JSON.stringify(written));
      } else {
        assert.equal(question?.text, command);
        assert.equal(written, "");
      }
    }
  }
});

test("Rerun Last Block takes the last command or says why it does not", async (t) => {
  const session = await open(t);
  await session.feed(ASK);
  assert.equal(await rerunLastBlock(session.sessionId), false);
  assert.deepEqual(session.said(), [["info", "The shell has reported no command here yet.", undefined]]);
  await session.feed(ran("ls") + "typed and left\r\n" + ASK);
  assert.equal(await rerunLastBlock(session.sessionId), true);
  assert.deepEqual(session.inserted, ["ls"]);
  // Never an older one in its place.
  await session.feed(`cat <<E\r\n${mark("C;p=1;cmdline_url=cat <<E")}${mark("D;0")}${ASK}`);
  assert.equal(await rerunLastBlock(session.sessionId), false);
  assert.deepEqual(session.said(), [["info", "The shell reported only part of this command.", undefined]]);
  await session.feed(runs("sleep 9", ""));
  assert.equal(await rerunLastBlock(session.sessionId), false);
  assert.deepEqual(session.said(), [["info", "The shell is not at a prompt.", undefined]]);

  const unproven = await open(t, SHELL_RECORDINGS.z24_failed_then_ok, null);
  await unproven.play();
  assert.equal(await rerunLastBlock(unproven.sessionId), false);
  assert.deepEqual(unproven.said(), [["info", "The shell did not report this command.", undefined]]);
  assert.deepEqual([...session.inserted, ...unproven.inserted], ["ls"]);
});
