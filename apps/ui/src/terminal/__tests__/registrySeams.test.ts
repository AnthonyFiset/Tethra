// What registry.ts promises the modules around it: block events reach the
// prompt state in stream order, and no export that other modules import has
// gone.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import type { TerminalEvent } from "../../lib/generated/TerminalEvent";
import { getNotices, pushNotice } from "../notices";
import { getPromptState } from "../promptState";
import * as registry from "../registry";

const ESC = "\u001b";
const BEL = "\u0007";
const encoder = new TextEncoder();

// This line compiles only while a block event, as the backend types it, can
// be handed to scheduleFlushBlockPhases as it is.
type BlockEvent = Extract<TerminalEvent, { kind: "block" }>;
const flushWithBlockEvent: (sessionId: string, event: BlockEvent) => void =
  registry.scheduleFlushBlockPhases;

let created = 0;

interface Session {
  sessionId: string;
  terminal: Terminal;
}

function openSession(t: TestContext): Session {
  const sessionId = `seams-${++created}`;
  const { terminal } = registry.createTerminal(sessionId, {
    onInput: () => undefined,
    onResize: () => undefined,
  });
  t.after(() => registry.disposeTerminal(sessionId));
  return { sessionId, terminal };
}

/** Resolves once xterm has parsed everything written to it so far. */
function parsed(terminal: Terminal): Promise<void> {
  return new Promise((resolve) => terminal.write("", resolve));
}

function output(sessionId: string, text: string): void {
  registry.writeTerminal(sessionId, encoder.encode(text));
}

test("a block event is applied to the prompt state exactly where it sits in the output stream", async (t) => {
  const { sessionId, terminal } = openSession(t);
  // A private OSC number that nothing else uses: when xterm parses it, the
  // handler records the prompt state as it is at that point of the stream.
  const seen: Array<[string, string, number]> = [];
  const probe = terminal.parser.registerOscHandler(5001, (label) => {
    const state = getPromptState(sessionId);
    seen.push([label, state.phase, state.commandEpoch]);
    return true;
  });
  t.after(() => probe.dispose());
  const mark = (label: string): string => `${ESC}]5001;${label}${BEL}`;

  // The order in which the backend delivers a prompt, a command and its end:
  // output up to a mark, then that mark's event.
  output(sessionId, `${mark("before any mark")}$ `);
  registry.scheduleFlushBlockPhases(sessionId, { phase: "promptStart" });
  output(sessionId, `make${mark("at the prompt")}\r\n`);
  registry.scheduleFlushBlockPhases(sessionId, { phase: "outputStart" });
  output(sessionId, `building${mark("while it runs")}\r\n`);
  registry.scheduleFlushBlockPhases(sessionId, { phase: "commandEnd" });
  output(sessionId, mark("after it ended"));

  assert.equal(getPromptState(sessionId).phase, "unknown", "nothing is applied before xterm has parsed");
  await parsed(terminal);
  assert.deepEqual(seen, [
    ["before any mark", "unknown", 0],
    ["at the prompt", "prompt", 0],
    ["while it runs", "running", 0],
    ["after it ended", "prompt", 1],
  ]);
});

test("the prompt start of a verified session carries the line editor's paste state", async (t) => {
  const { sessionId, terminal } = openSession(t);
  // The shape of a block event once the backend verifies marks; only the
  // fields the prompt state reads matter here.
  const event = {
    kind: "block" as const,
    phase: "promptStart" as const,
    exit_code: null,
    command: null,
    integration: { version: 2, shell: "bash", bracketed_paste: false },
  };
  registry.scheduleFlushBlockPhases(sessionId, event);
  await parsed(terminal);
  assert.deepEqual(getPromptState(sessionId), {
    phase: "prompt",
    shellBracketedPaste: false,
    commandEpoch: 0,
    integrationSeen: true,
  });
});

test("a block event of the backend's own type moves the prompt state", async (t) => {
  const { sessionId, terminal } = openSession(t);
  flushWithBlockEvent(sessionId, { kind: "block", phase: "outputStart", exit_code: null } as BlockEvent);
  flushWithBlockEvent(sessionId, { kind: "block", phase: "commandEnd", exit_code: 0 } as BlockEvent);
  await parsed(terminal);
  assert.deepEqual(getPromptState(sessionId), {
    phase: "prompt",
    commandEpoch: 1,
    integrationSeen: true,
  });
});

test("a flush with no event applies queued block phases as before and leaves the prompt state alone", async (t) => {
  const { sessionId, terminal } = openSession(t);
  registry.scheduleFlushBlockPhases(sessionId);
  await parsed(terminal);
  assert.equal(getPromptState(sessionId).phase, "unknown");
  assert.equal(getPromptState(sessionId).integrationSeen, false);
});

test("marks printed into the output stream do not move the prompt state", async (t) => {
  const { sessionId, terminal } = openSession(t);
  // Anything can print these bytes: a file shown with cat is enough. Only an
  // event from the backend, which checks where a mark came from, counts.
  output(sessionId, `${ESC}]133;A${BEL}$ ${ESC}]133;B${BEL}ls\r\n${ESC}]133;C${BEL}file\r\n${ESC}]133;D;0${BEL}`);
  output(sessionId, `${ESC}]133;A;v=2;sh=zsh;bp=0${ESC}\\`);
  await parsed(terminal);
  assert.deepEqual(getPromptState(sessionId), {
    phase: "unknown",
    commandEpoch: 0,
    integrationSeen: false,
  });
});

test("disposing a terminal forgets its prompt state", async (t) => {
  const { sessionId, terminal } = openSession(t);
  registry.scheduleFlushBlockPhases(sessionId, { phase: "outputStart" });
  await parsed(terminal);
  assert.equal(getPromptState(sessionId).phase, "running");
  registry.disposeTerminal(sessionId);
  assert.equal(getPromptState(sessionId).phase, "unknown");
});

test("a terminal can show notices, and they go when the terminal is disposed", (t) => {
  const { sessionId } = openSession(t);
  pushNotice({ sessionId, key: "a", tone: "info", text: "x" });
  assert.deepEqual(
    getNotices(sessionId).map((notice) => notice.key),
    ["a"],
  );
  registry.disposeTerminal(sessionId);
  assert.deepEqual(getNotices(sessionId), []);
  pushNotice({ sessionId, key: "late", tone: "info", text: "y" });
  assert.deepEqual(getNotices(sessionId), []);
});

test("registry.ts still exports every name other modules import from it", () => {
  const expected = [
    "applyTerminalPrefs",
    "armClickShield",
    "attachTerminal",
    "blurAllTerminals",
    "clearTerminal",
    "clearTerminalSearch",
    "clearTerminalViewport",
    "copyTerminalSelection",
    "createTerminal",
    "deliverPlace",
    "disposeAllTerminals",
    "disposeTerminal",
    "findTerminalNext",
    "findTerminalPrevious",
    "fitTerminal",
    "focusTerminal",
    "getTerminalCwd",
    "getTerminalGitBranch",
    "getTerminalInstance",
    "getTerminalSelection",
    "getTerminalSelectionForCopy",
    "getTuiState",
    "hasTerminal",
    "listTerminalSessionIds",
    "markAgentLaunched",
    "onTerminalSearchResults",
    "pasteTerminalText",
    "persistProjectScrollback",
    "recoverAtPromptBoundary",
    "refreshTerminalTheme",
    "resetTerminal",
    "resetTuiState",
    "restoreProjectScrollback",
    "scheduleFlushBlockPhases",
    "selectAllInTerminal",
    "suppressAllTerminalUserInput",
    "suppressTerminalUserInput",
    "writeTerminal",
    "writeTerminalMessage",
    "xtermEngineAdapter",
    "zoomTerminal",
  ];
  const actual = new Set(Object.keys(registry));
  assert.deepEqual(
    expected.filter((name) => !actual.has(name)),
    [],
    "exports that have gone",
  );
});

test("only the start of a synchronized frame passes for a full-screen program", async (t) => {
  const { sessionId, terminal } = openSession(t);
  // The shell's own reset of screen modes, sent with every prompt.
  output(sessionId, `${ESC}[?2026l${ESC}[?25h$ `);
  await parsed(terminal);
  assert.equal(registry.getTuiState(sessionId)?.sync, false);

  output(sessionId, `${ESC}[?2026h`);
  await parsed(terminal);
  assert.equal(registry.getTuiState(sessionId)?.sync, true);
});

test("what the terminal answers by itself is not typed, and the keys around it are", (t) => {
  const sessionId = `seams-${++created}`;
  let sent = "";
  const { terminal } = registry.createTerminal(sessionId, {
    onInput: (bytes) => void (sent += new TextDecoder().decode(bytes)),
    onResize: () => undefined,
  });
  t.after(() => registry.disposeTerminal(sessionId));
  for (const reply of [`${ESC}[?1;2c`, `${ESC}[>0;276;0c`, `${ESC}]11;rgb:1010/1212/1616${ESC}\\`, `${ESC}]10;rgb:f0f0/f0f0/f0f0${BEL}`]) {
    sent = "";
    terminal.input(reply);
    assert.equal(sent, "", JSON.stringify(reply));
    // Both can come at once.
    terminal.input(`ls${reply} -l`);
    assert.equal(sent, "ls -l", JSON.stringify(reply));
  }
  // These look like the end of one, and are text.
  sent = "";
  terminal.input("echo 1;2c >c");
  assert.equal(sent, "echo 1;2c >c");
});

test("Option is the Meta key in the terminal", (t) => {
  assert.equal(openSession(t).terminal.options.macOptionIsMeta, true);
});
