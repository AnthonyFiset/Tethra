// A session for tests of what Tethra writes to a PTY: the real xterm.js
// (without a DOM), the real registry, and the mock backend. Every write is
// recorded with the route it took:
//   "user"    the session's onInput callback: keys and xterm's own replies
//   "forced"  a body the app sends itself (paste, insert), seen as the echo
//             of the mock backend
//   "focus"   the terminal was given the keyboard
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import * as ipc from "../../lib/ipc";
import { createTerminal, disposeTerminal } from "../registry";

export const ESC = "\u001b";
export const PASTE_START = `${ESC}[200~`;
export const PASTE_END = `${ESC}[201~`;

/** What the mock backend prints after any input that holds a line end. */
const MOCK_OUTPUT = "\r\nok\r\n$ ";

export type Write = ["user", string] | ["forced", string] | ["focus"];

export interface Session {
  sessionId: string;
  terminal: Terminal;
  log: Write[];
}

const decoder = new TextDecoder();

// Gates and rate limits are module state on the wall clock. Each session
// starts its mocked clock well after the previous one, so none inherits one.
let clock = 1_000_000;
let opened = 0;

/**
 * Put the test on a clock of its own. Node's mocked setTimeout computes no
 * time for a timer without a delay and queues it behind every timer set
 * earlier; xterm parses its output by such timers, so they get a delay here.
 */
export function mockClock(t: TestContext): void {
  clock += 100_000;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: clock });
  const mocked = globalThis.setTimeout as (run: () => void, ms: number) => NodeJS.Timeout;
  globalThis.setTimeout = ((run: () => void, ms = 0) => mocked(run, ms)) as typeof setTimeout;
}

export async function openSession(t: TestContext): Promise<Session> {
  mockClock(t);
  const sessionId = `pty-session-${++opened}`;
  const log: Write[] = [];
  const { terminal } = createTerminal(sessionId, {
    onInput: (data) => log.push(["user", decoder.decode(data)]),
    onResize: () => undefined,
  });
  // Without a DOM, focus() does nothing; here it is recorded instead.
  terminal.focus = () => log.push(["focus"]);

  let mockOutputDue = false;
  const unlisten = await ipc.onTerminalEvent((id, event) => {
    if (id !== sessionId || event.kind !== "data") return;
    const text = decoder.decode(Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0)));
    if (mockOutputDue && text === MOCK_OUTPUT) {
      mockOutputDue = false;
      return;
    }
    mockOutputDue = /[\r\n]/.test(text);
    log.push(["forced", text]);
  });
  t.after(() => {
    unlisten();
    disposeTerminal(sessionId);
  });
  return { sessionId, terminal, log };
}

/** Let promise callbacks that are already due run. */
export const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Move the mocked clock forward a millisecond at a time, as real time passes. */
export async function advance(t: TestContext, ms: number): Promise<void> {
  for (let i = 0; i < ms; i++) {
    t.mock.timers.tick(1);
    await settled();
  }
}

/** Hand output to the terminal and wait until xterm has parsed it. */
export async function output(t: TestContext, terminal: Terminal, data: string): Promise<void> {
  let parsed = false;
  terminal.write(data, () => (parsed = true));
  for (let i = 0; i < 50 && !parsed; i++) await advance(t, 1);
  assert.equal(parsed, true, "xterm parsed the output");
}

/** Everything the app itself wrote to the PTY, in order, as one string. */
export function forced(log: Write[]): string {
  return log.map((write) => (write[0] === "forced" ? write[1] : "")).join("");
}

/** How many times `part` occurs in `text`. */
export function count(text: string, part: string): number {
  return text.split(part).length - 1;
}
