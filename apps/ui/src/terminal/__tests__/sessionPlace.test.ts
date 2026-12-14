// Where a session is: the directory and the branch its shell reports. They
// come from the output pump's events and from nowhere else, they change at
// the place in the output where the shell said so, and a directory is acted on
// only when a local session's shell signed it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import * as mock from "../../lib/ipc.mock";
import { bytesOf, latin1 } from "../../lib/__tests__/markVectors";
import { TEST_MARK_KEY } from "../../lib/shellMarks";
import { deliverBlockEvent } from "../blockEvents";
import { registerNativeMetalSession } from "../nativeMetal";
import * as registry from "../registry";
import {
  type PlaceEvent,
  actionCwd,
  forgetPlace,
  notePlace,
  setSessionLocal,
  siblingCwd,
} from "../sessionPlace";

const ESC = "\u001b";
const BEL = "\u0007";
const KEY = `;k=${TEST_MARK_KEY}`;

const hooks = window as unknown as {
  __tethraSkipFixture?: boolean;
  __tethraFeedB64: (b64: string) => boolean;
};

interface Session {
  sessionId: string;
  terminal: Terminal;
  /** What the session's owner was told, in order. */
  told: string[];
}

/** Opens a session of the mock backend, shown as the app shows it. */
async function open(t: TestContext): Promise<Session> {
  hooks.__tethraSkipFixture = true;
  const { sessionId } = await mock.openTerminal("no-such-host", 80, 24);
  const told: string[] = [];
  const { terminal } = registry.createTerminal(sessionId, {
    onInput: () => undefined,
    onResize: () => undefined,
    onCwd: (cwd) => told.push(`in ${cwd}`),
    onGitBranch: (branch) => told.push(`on ${branch || "no branch"}`),
  });
  const stop = await mock.onTerminalEvent((id, event) => {
    if (id !== sessionId) return;
    if (event.kind === "data") {
      registry.writeTerminal(id, Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0)));
    } else if (event.kind === "block") {
      deliverBlockEvent(id, event);
    } else {
      registry.deliverPlace(id, event);
    }
  });
  t.after(() => {
    stop();
    registry.disposeTerminal(sessionId);
  });
  return { sessionId, terminal, told };
}

function print(output: string): void {
  assert.equal(hooks.__tethraFeedB64(btoa(latin1(bytesOf(output)))), true);
}

function parsed(terminal: Terminal): Promise<void> {
  return new Promise((resolve) => terminal.write("", resolve));
}

/** The report a shell that holds the session's key sends at each prompt. */
function signed(branch: string, url: string): string {
  const content = `${branch};cwd=${url}`;
  const length = String(content.length).padStart(6, "0");
  return `${ESC}]133;G${KEY};n=${length}${KEY};${content}${KEY}${BEL}`;
}

const printedCwd = (url: string): string => `${ESC}]7;${url}${BEL}`;

test("a shell's report names the directory and the branch, and an empty branch clears the label", async (t) => {
  const { sessionId, terminal, told } = await open(t);
  print(signed("main", "file://host/srv/app%20one"));
  await parsed(terminal);
  assert.equal(registry.getTerminalCwd(sessionId), "/srv/app one");
  assert.equal(registry.getTerminalGitBranch(sessionId), "main");

  print(signed("", "file://host/srv"));
  await parsed(terminal);
  assert.equal(registry.getTerminalCwd(sessionId), "/srv");
  assert.equal(registry.getTerminalGitBranch(sessionId), undefined);
  assert.deepEqual(told, ["in /srv/app one", "on main", "in /srv", "on no branch"]);
});

test("the reports of a shell without a key are shown as before", async (t) => {
  const { sessionId, terminal } = await open(t);
  print(`${printedCwd("file://host/srv/old%20hook")}${ESC}]133;G;feature/x${BEL}`);
  await parsed(terminal);
  assert.equal(registry.getTerminalCwd(sessionId), "/srv/old hook");
  assert.equal(registry.getTerminalGitBranch(sessionId), "feature/x");
});

test("a report takes effect where it stands in the output, not when its event arrives", async (t) => {
  const { sessionId, terminal } = await open(t);
  const seen: (string | undefined)[] = [];
  // A private number that nothing else uses: xterm calls the handler when it
  // has parsed everything before it.
  const probe = terminal.parser.registerOscHandler(5001, () => {
    seen.push(registry.getTerminalCwd(sessionId));
    return true;
  });
  t.after(() => probe.dispose());
  const here = `${ESC}]5001;${BEL}`;
  print(`${here}${signed("main", "file://h/one")}${here}${signed("main", "file://h/two")}${here}`);
  await parsed(terminal);
  assert.deepEqual(seen, [undefined, "/one", "/two"]);
});

test("in a session whose shell signs, a printed report changes nothing", async (t) => {
  const { sessionId, terminal, told } = await open(t);
  print(signed("main", "file://h/repo"));
  // With a leading zero xterm reads the number as 7 and as 133; the pump does not.
  print(`${printedCwd("file://h/evil")}${ESC}]07;file://h/evil${BEL}${ESC}]0133;G;evil${BEL}${ESC}]133;G;evil${BEL}`);
  await parsed(terminal);
  assert.equal(registry.getTerminalCwd(sessionId), "/repo");
  assert.equal(registry.getTerminalGitBranch(sessionId), "main");
  assert.deepEqual(told, ["in /repo", "on main"]);
});

test("what is written to the terminal itself is never read as a report", async (t) => {
  const { sessionId, terminal, told } = await open(t);
  registry.writeTerminal(sessionId, bytesOf(`${printedCwd("file://h/evil")}${ESC}]133;G;evil${BEL}`));
  await parsed(terminal);
  assert.equal(registry.getTerminalCwd(sessionId), undefined);
  assert.equal(registry.getTerminalGitBranch(sessionId), undefined);
  assert.deepEqual(told, []);
});

test("only a signed directory of a local session starts a shell or resolves a path", async (t) => {
  const { sessionId, terminal } = await open(t);
  print(printedCwd("file://h/printed"));
  await parsed(terminal);
  setSessionLocal(sessionId, true);
  assert.equal(registry.getTerminalCwd(sessionId), "/printed", "shown");
  assert.equal(actionCwd(sessionId), undefined, "nobody signed it");

  print(signed("main", "file://h/repo"));
  await parsed(terminal);
  assert.equal(actionCwd(sessionId), "/repo");
  print(printedCwd("file://h/evil"));
  await parsed(terminal);
  assert.equal(actionCwd(sessionId), "/repo");

  // A server signs the reports of its own shell. Its paths mean nothing here.
  setSessionLocal(sessionId, false);
  assert.equal(actionCwd(sessionId), undefined);
});

test("a session nobody has called local is treated as a remote one", async (t) => {
  const { sessionId, terminal } = await open(t);
  print(signed("main", "file://h/repo"));
  await parsed(terminal);
  assert.equal(actionCwd(sessionId), undefined);
});

test("the rule is the same for a session of the native engine", async (t) => {
  hooks.__tethraSkipFixture = true;
  const { sessionId } = await mock.openTerminal("no-such-host", 80, 24);
  registerNativeMetalSession(sessionId, { onInput: () => undefined, onResize: () => undefined });
  const stop = await mock.onTerminalEvent((id, event) => registry.deliverPlace(id, event));
  t.after(() => {
    stop();
    registry.disposeTerminal(sessionId);
  });
  setSessionLocal(sessionId, true);
  print(printedCwd("file://h/printed"));
  assert.equal(actionCwd(sessionId), undefined);
  print(signed("main", "file://h/repo"));
  assert.equal(registry.getTerminalCwd(sessionId), "/repo");
  assert.equal(actionCwd(sessionId), "/repo");
  registry.disposeTerminal(sessionId);
  assert.equal(actionCwd(sessionId), undefined);
});

test("closing a terminal forgets where its session was", async (t) => {
  const { sessionId, terminal } = await open(t);
  setSessionLocal(sessionId, true);
  print(signed("main", "file://h/repo"));
  await parsed(terminal);
  registry.disposeTerminal(sessionId);
  assert.equal(actionCwd(sessionId), undefined);
  assert.equal(registry.getTerminalCwd(sessionId), undefined);
});

/** Every source file that ships, with its text. */
function sources(dir = "apps/ui/src"): [file: string, text: string][] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) ? [[path, readFileSync(path, "utf8")] as [string, string]] : [];
  });
}

test("no terminal reads marks from its own stream", async (t) => {
  // The output pump is the one that reads them and checks who wrote them.
  // xterm and the pump do not agree on every spelling of a mark, so a second
  // reader in the stream would be a way around the check.
  const { terminal } = await open(t);
  const { _handlers: handlers } = (
    terminal as unknown as {
      _core: { _inputHandler: { _parser: { _oscParser: { _handlers: Record<number, unknown[]> } } } };
    }
  )._core._inputHandler._parser._oscParser;
  assert.ok((handlers[52] ?? []).length > 0, "the handlers are not where this test looks for them");
  for (const number of [7, 133, 7701]) {
    assert.equal((handlers[number] ?? []).length, 0, `a handler for OSC ${number}`);
  }

  const registered = sources().flatMap(([file, text]) =>
    [...text.matchAll(/registerOscHandler\(\s*([^,\s]+)/g)].map((match) => `${file}: ${match[1]}`),
  );
  // A number that is not written out could be any. Each one has to be named here.
  assert.deepEqual(registered, [
    "apps/ui/src/terminal/clipboardPolicy.ts: 52",
    // Questions about colours.
    ...[4, 10, 11, 12].map((number) => `apps/ui/src/terminal/programReplies.ts: ${number}`),
  ]);
});

test("no code starts a local shell in a directory that was only reported", () => {
  for (const [file, text] of sources()) {
    if (/\/lib\/ipc(\.mock)?\.ts$/.test(file)) continue;
    for (const [call] of text.matchAll(/openLocalTerminal\([^;]*;/g)) {
      assert.doesNotMatch(call, /\bcwd\b|getTerminalCwd/, `${file} must ask actionCwd()`);
    }
  }
});

test("another shell on the machine of a session starts where that session has signed to be", () => {
  const sessionId = "sibling";
  const says = (path: string, verified: boolean): void =>
    void notePlace(sessionId, { kind: "cwd", host: "web1", path, verified } as PlaceEvent);
  says("/srv/app", true);
  assert.equal(siblingCwd(sessionId), undefined, "whose machine it is was not said yet");
  setSessionLocal(sessionId, false);
  assert.equal(siblingCwd(sessionId), "/srv/app");
  assert.equal(actionCwd(sessionId), undefined, "and it is none on this computer");
  // A program that prints a directory, or a shell behind `ssh`, changes nothing.
  says("/tmp/trap", false);
  assert.equal(siblingCwd(sessionId), "/srv/app");
  forgetPlace(sessionId);
  assert.equal(siblingCwd(sessionId), undefined);
});
