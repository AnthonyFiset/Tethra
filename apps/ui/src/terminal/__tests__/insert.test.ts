// inject.ts: the bytes an insert writes to the PTY (Assist, the tools hint,
// Re-run). Inserts go into a terminal made the way the app makes one: the
// real xterm.js, without a DOM, and the mock backend. The timing of the
// sequence itself is pinned in ptyWrites.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { bindInjectGates, injectShellText } from "../inject";
import { blurAllTerminals, focusTerminal, suppressAllTerminalUserInput } from "../registry";
import { advance, openSession, type Write } from "./ptySession";

const CTRL_U = "\u0015";
/** Longer than the insert sequence takes from the click to the last byte. */
const SEQUENCE_MS = 100;

// The real gates, except the click shield, which is a DOM element.
bindInjectGates({
  suppressAll: suppressAllTerminalUserInput,
  armShield: () => undefined,
  blurAll: blurAllTerminals,
  focus: focusTerminal,
});

/** The writes of an insert that clears the line first. */
const cleared = (body: string): Write[] => [
  ["forced", CTRL_U],
  ["forced", `${CTRL_U}${body}`],
  ["focus"],
];

test("a command is inserted character for character, also where it looks like a terminal's reply", async (t) => {
  const commands = [
    "npm ls >config.txt",
    "git log --oneline >changes.md",
    "make 2>compile.log",
    "curl -s https://x.test/a?c=1",
    'psql -c "select 1;commit"',
    "echo 1;2c",
    "echo hi >copy.txt",
    "ls ?1;2c",
    'printf "10;rgb:e8e8/e8e8/e8e8"',
  ];
  for (const command of commands) {
    const { sessionId, log } = await openSession(t);
    injectShellText(sessionId, command);
    await advance(t, SEQUENCE_MS);
    assert.deepEqual(log, cleared(command));
    t.mock.timers.reset();
  }
});
