// Sessions whose shell cannot prove anything (../blocks.ts): the hooks the app
// shipped first, which every session started by an earlier version keeps
// running, and any session opened without a mark key. Two real recordings of
// such sessions go through the real terminal and the real block tracker.
//
// For them the rule is: no row is ever replaced, no label is shown, nothing
// can be inserted from a block; the exit status is still shown and the
// session works as before.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  blockCount,
  getBlockChromeSnapshot,
  lastBlockCommand,
  noteSubmittedCommand,
  queueBlockPhase,
  readActiveShellInputLine,
  rerunBlock,
  sessionHasRunningCommand,
  sessionRunsAgentCommand,
  sessionRunsScreenCommand,
  setBlockRerunHandler,
} from "../blocks";
import { scheduleFlushBlockPhases, writeTerminal } from "../registry";
import { replacedRows, rowText, screenText, statusRails } from "./blockInspect";
import { NESTED_SHELL_SESSION } from "./blockRecordingNestedShell";
import { RERUN_SESSION } from "./blockRecordingRerun";
import { SHELL_RECORDINGS } from "./blockRecordingsShell";
import {
  openMarkedReplay,
  openReplay,
  type Recording,
  type Replay,
} from "./blockReplay";

// The prompt as the terminal holds it.
const PROMPT = "rig@rig proj %";
const NESTED_SHELL = "PS1='root@web1:~# ' bash --norc --noprofile -i";

let sessions = 0;

interface Session {
  replay: Replay;
  /** Play the recording on, up to and including the line that typed `typed`. */
  playThrough(typed: string): Promise<void>;
}

async function open(
  t: TestContext,
  recording: Recording = NESTED_SHELL_SESSION,
): Promise<Session> {
  const replay = await openReplay(recording, `covers-${++sessions}`);
  t.after(() => replay.close());
  const { lines } = recording;
  let next = 0;
  return {
    replay,
    async playThrough(typed) {
      const last = lines.findIndex((l, i) => i >= next && l.typed === typed);
      assert.notEqual(last, -1, `no line ${JSON.stringify(typed)} left to play`);
      while (next <= last) await replay.play(lines[next++]);
    },
  };
}

/** [text of the rail's first row, status it shows, rows it runs along]. */
function rails(replay: Replay): Array<[string, string, number]> {
  return statusRails(replay.sessionId).map(([status, first, last]) => [
    rowText(replay.terminal, first),
    status,
    last - first + 1,
  ]);
}

function labels(replay: Replay): string[] {
  return (getBlockChromeSnapshot(replay.sessionId)?.blocks ?? []).map((b) => b.commandText);
}

test("no row is replaced and no label is shown, at a prompt and while a program runs", async (t) => {
  const { replay, playThrough } = await open(t);
  const check = (): void => {
    assert.deepEqual(replacedRows(replay.sessionId), []);
    assert.deepEqual(labels(replay).filter((label) => label !== ""), []);
  };

  await playThrough("dirs\r");
  check();
  // Three commands ran: each keeps its rows and shows how it ended.
  assert.deepEqual(rails(replay), [
    [`${PROMPT} echo before`, "ok", 2],
    [`${PROMPT} cat notes.txt`, "ok", 6],
    [`${PROMPT} dirs`, "ok", 2],
  ]);
  assert.equal(blockCount(replay.sessionId), 4);

  // The nested shell is running.
  await playThrough("ls\r");
  check();
  assert.equal(sessionHasRunningCommand(replay.sessionId), true);
  assert.deepEqual(rails(replay).at(-1), [`${PROMPT} ${NESTED_SHELL}`, "running", 1]);

  await playThrough("exit\r");
  check();
  assert.equal(sessionHasRunningCommand(replay.sessionId), false);
  assert.deepEqual(rails(replay).at(-1), [`${PROMPT} ${NESTED_SHELL}`, "ok", 8]);

  // The rows that look like prompts are all on screen, readable.
  const screen = screenText(replay.terminal);
  for (const text of [
    "root@web1:~# apt update",
    "deploy@web1:/srv/app$ git pull",
    "user@host:~$ ls",
    "root@web1:~# echo step one",
    "root@web1:~# ls",
    "root@web1:~# exit",
    PROMPT,
  ]) {
    assert.ok(screen.includes(text), `the screen shows ${JSON.stringify(text)}`);
  }
});

test("the box still mirrors what is typed at the prompt", async (t) => {
  const { replay, playThrough } = await open(t);
  await playThrough("dirs\r");
  assert.equal(readActiveShellInputLine(replay.sessionId), "");
  // The last line types the first command again and does not run it.
  await playThrough("echo before");
  assert.equal(readActiveShellInputLine(replay.sessionId), "echo before");
  assert.deepEqual(replacedRows(replay.sessionId), []);
});

// The second recording. `ls nosuch` fails, is run again after `touch nosuch`
// and succeeds; the outer shell's `ls` is typed once more inside a nested
// shell; the last line retypes `touch nosuch` without running it.

test("each run of a command shows its own exit status on its own rows", async (t) => {
  const { replay, playThrough } = await open(t, RERUN_SESSION);
  await playThrough("seq 1 44\r");
  await playThrough("ls nosuch\r");

  const all = getBlockChromeSnapshot(replay.sessionId)?.blocks ?? [];
  assert.deepEqual(
    all.filter((b) => b.entry === "command").map((b) => [b.status, b.exitCode]),
    [["failed", 1], ["ok", 0], ["ok", 0], ["ok", 0], ["ok", 0]],
  );
  // The first run failed and is above the screen; the second succeeded and
  // is on screen. The rail beside the second run says "ok".
  const top = replay.terminal.buffer.active.viewportY;
  const onScreen = statusRails(replay.sessionId).filter(([, first]) => first >= top);
  assert.deepEqual(
    onScreen
      .map(([status, first]) => [rowText(replay.terminal, first), status])
      .filter(([text]) => text === `${PROMPT} ls nosuch`),
    [[`${PROMPT} ls nosuch`, "ok"]],
  );
  assert.deepEqual(replacedRows(replay.sessionId), []);
});

test("a command typed in a nested shell stays readable after leaving it", async (t) => {
  const { replay, playThrough } = await open(t, RERUN_SESSION);
  await playThrough("exit\r");
  assert.ok(screenText(replay.terminal).includes("root@web1:~# ls"));
  assert.deepEqual(replacedRows(replay.sessionId), []);
  await playThrough("touch nosuch");
  assert.deepEqual(replacedRows(replay.sessionId), []);
  assert.equal(readActiveShellInputLine(replay.sessionId), "touch nosuch");
});

test("nothing can be inserted from a block of such a session", async (t) => {
  const { replay, playThrough } = await open(t, RERUN_SESSION);
  const inserted: string[] = [];
  setBlockRerunHandler(replay.sessionId, (command) => inserted.push(command));
  await playThrough("ls\r");

  const blocks = getBlockChromeSnapshot(replay.sessionId)?.blocks ?? [];
  assert.equal(blocks.filter((b) => b.entry === "command").length, 2);
  for (const block of blocks) {
    assert.equal(block.verified, false);
    assert.equal(rerunBlock(replay.sessionId, block.id), "refused");
    assert.notEqual(block.rerunBlocked, null);
  }
  assert.equal(lastBlockCommand(replay.sessionId), undefined);
  assert.deepEqual(inserted, []);
});

test("the line the box submitted still tells a full-screen program or an agent from a plain command", async (t) => {
  const { replay, playThrough } = await open(t);
  await playThrough("dirs\r");
  const run = async (line: string): Promise<void> => {
    // The box records the line and sends it; the shell echoes it after its
    // prompt and starts it.
    noteSubmittedCommand(replay.sessionId, line);
    writeTerminal(replay.sessionId, new TextEncoder().encode(`${line}\r\n`));
    queueBlockPhase(replay.sessionId, "outputStart", null);
    scheduleFlushBlockPhases(replay.sessionId);
    await new Promise<void>((resolve) => replay.terminal.write("", () => resolve()));
  };
  const end = async (): Promise<void> => {
    queueBlockPhase(replay.sessionId, "commandEnd", 0);
    scheduleFlushBlockPhases(replay.sessionId);
    queueBlockPhase(replay.sessionId, "promptStart", null);
    scheduleFlushBlockPhases(replay.sessionId);
    writeTerminal(replay.sessionId, new TextEncoder().encode("rig@rig proj % "));
    await new Promise<void>((resolve) => replay.terminal.write("", () => resolve()));
  };

  await run("vim notes.txt");
  assert.equal(sessionRunsScreenCommand(replay.sessionId), true);
  assert.equal(sessionRunsAgentCommand(replay.sessionId), false);
  // Known to the classifier, shown nowhere.
  assert.deepEqual(labels(replay).filter((label) => label !== ""), []);
  await end();
  assert.equal(sessionRunsScreenCommand(replay.sessionId), false);

  await run("claude");
  assert.equal(sessionRunsAgentCommand(replay.sessionId), true);
  await end();

  // A line submitted at one prompt never describes a later command: this
  // prompt ends without running anything (an empty Enter), the next one
  // runs something else.
  noteSubmittedCommand(replay.sessionId, "vim later.txt");
  writeTerminal(replay.sessionId, new TextEncoder().encode("\r\n"));
  queueBlockPhase(replay.sessionId, "promptStart", null);
  scheduleFlushBlockPhases(replay.sessionId);
  writeTerminal(replay.sessionId, new TextEncoder().encode("rig@rig proj % ls\r\n"));
  queueBlockPhase(replay.sessionId, "outputStart", null);
  scheduleFlushBlockPhases(replay.sessionId);
  await new Promise<void>((resolve) => replay.terminal.write("", () => resolve()));
  assert.equal(sessionHasRunningCommand(replay.sessionId), true);
  assert.equal(sessionRunsScreenCommand(replay.sessionId), false);
});

test("version 2 marks in a session that has no key get the same treatment", async (t) => {
  const recording = SHELL_RECORDINGS.z13_twoline;
  const replay = await openMarkedReplay(recording, `covers-${++sessions}`, { key: null });
  t.after(() => replay.close());
  await replay.play();

  assert.deepEqual(replacedRows(replay.sessionId), []);
  const blocks = getBlockChromeSnapshot(replay.sessionId)?.blocks ?? [];
  assert.deepEqual(
    blocks.map((b) => [b.entry, b.verified, b.commandText, b.status]),
    [
      ["command", false, "", "ok"],
      ["command", false, "", "failed"],
      ["live", false, "", "none"],
    ],
  );
  assert.deepEqual(statusRails(replay.sessionId), [
    ["ok", 0, 2],
    ["failed", 3, 4],
  ]);
});
