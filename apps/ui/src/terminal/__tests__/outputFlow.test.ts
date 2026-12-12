// outputFlow.ts: everything a session sends is acknowledged to the output
// pump, whatever becomes of it, and output that xterm refuses is counted and
// told, with nothing that had to happen in between lost.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import * as mock from "../../lib/ipc.mock";
import { getNotices } from "../notices";
import { createOutputFlow, type OutputFlow } from "../outputFlow";
import { createTerminal, disposeTerminal, writeTerminal } from "../registry";

const encoder = new TextEncoder();
const KIB = 1024;

interface Bench {
  flow: OutputFlow;
  terminal: Terminal;
  /** Every acknowledgement, "all" for everything sent so far. */
  acks: (number | "all")[];
  skipped: number[];
}

function bench(t: TestContext, fake?: Pick<Terminal, "write">): Bench {
  const terminal = new Terminal({ cols: 80, rows: 24, scrollback: 100, allowProposedApi: true });
  t.after(() => terminal.dispose());
  const acks: (number | "all")[] = [];
  const skipped: number[] = [];
  const flow = createOutputFlow({
    sessionId: "flow",
    terminal: fake ?? terminal,
    onSkipped: (bytes) => skipped.push(bytes),
    ack: (_, bytes) => Promise.resolve(void acks.push(bytes)),
    ackAll: () => Promise.resolve(void acks.push("all")),
  });
  return { flow, terminal, acks, skipped };
}

const settled = (flow: OutputFlow): Promise<void> => new Promise((done) => flow.after(done));
const sum = (acks: (number | "all")[]): number =>
  acks.reduce<number>((total, ack) => total + (ack === "all" ? 0 : ack), 0);
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** A terminal that parses only when it is told to, and refuses as xterm does. */
function slowTerminal(limit: number): Pick<Terminal, "write"> & { parse(): void; text: string } {
  let queue: [string, (() => void) | undefined][] = [];
  let waiting = 0;
  return {
    text: "",
    write(data, then) {
      if (waiting > limit) throw new Error("write data discarded, use flow control to avoid losing data");
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      waiting += text.length;
      queue.push([text, then]);
    },
    parse() {
      const now = queue;
      queue = [];
      waiting = 0;
      for (const [text, then] of now) {
        this.text += text;
        then?.();
      }
    },
  };
}

test("a terminal says first that it acknowledges, and its output only once it is parsed", async (t) => {
  const { flow, acks } = bench(t);
  assert.deepEqual(acks, ["all"]);
  flow.write(encoder.encode("hello"), 5);
  assert.deepEqual(acks, ["all"], "nothing is parsed yet");
  await settled(flow);
  assert.deepEqual(acks, ["all"], "a little waits for more");
  await wait(80);
  assert.deepEqual(acks, ["all", 5]);
});

test("a stream of output is acknowledged in few calls that add up to all of it", async (t) => {
  const { flow, acks } = bench(t);
  const chunk = encoder.encode("x".repeat(64 * KIB - 2) + "\r\n");
  // What was filtered out on the way counts too: the pump has sent it.
  for (let i = 0; i < 40; i += 1) flow.write(chunk, chunk.length + 8);
  await settled(flow);
  await wait(80);
  assert.equal(sum(acks), 40 * (64 * KIB + 8));
  assert.ok(acks.length <= 12, `${acks.length} calls for 40 chunks`);
});

test("output of which nothing is left to show is acknowledged all the same", async (t) => {
  const { flow, acks } = bench(t);
  flow.write(new Uint8Array(0), 4);
  await wait(80);
  assert.deepEqual(acks, ["all", 4]);
});

test("closing a terminal acknowledges what it had still to parse, and nothing after that", async (t) => {
  const { flow, acks } = bench(t);
  flow.write(encoder.encode("first"), 5);
  await settled(flow);
  flow.write(encoder.encode("second"), 6);
  flow.dispose();
  assert.deepEqual(acks, ["all", "all"]);
  await wait(80);
  assert.deepEqual(acks, ["all", "all"]);
});

test("output that xterm refuses is counted, told once, and throws nothing", (t) => {
  const slow = slowTerminal(10);
  const { flow, acks, skipped } = bench(t, slow);
  const ran: string[] = [];
  flow.write(encoder.encode("0123456789ab\u001b]0;tit"), 19);
  flow.after(() => ran.push("first mark"));
  flow.write(encoder.encode("lost"), 4);
  flow.after(() => ran.push("second mark"));
  flow.control("<end of a mode>");
  flow.write(encoder.encode("lost too"), 8);
  assert.deepEqual(skipped, [], "told when the terminal has caught up");

  slow.parse();
  assert.deepEqual(skipped, [12]);
  assert.deepEqual(ran, ["first mark", "second mark"], "in their order, late and not lost");
  slow.parse();
  // What was cut short by the gap must not swallow what comes after it.
  flow.write(encoder.encode("goes on"), 7);
  slow.parse();
  assert.match(slow.text, /tit<end of a mode>\u0018goes on$/);
  assert.deepEqual(skipped, [12]);
  flow.dispose();
  assert.equal(acks.at(-1), "all");
});

test("what is refused is acknowledged, or the program would never go on", async (t) => {
  const slow = slowTerminal(10);
  const { flow, acks } = bench(t, slow);
  flow.write(encoder.encode("0123456789ab"), 12);
  flow.write(encoder.encode("lost"), 4);
  await wait(80);
  assert.equal(sum(acks), 4);
  slow.parse();
  await wait(80);
  assert.equal(sum(acks), 16);
});

test("through the registry, every byte of a session is acknowledged in the end", async (t) => {
  const hooks = window as unknown as { __tethraSkipFixture?: boolean; __tethraFeedB64: (b64: string) => boolean };
  hooks.__tethraSkipFixture = true;
  const { sessionId } = await mock.openTerminal("no-such-host", 80, 24);
  hooks.__tethraFeedB64(btoa("sent before there was a terminal"));
  createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(sessionId));
  assert.equal(mock.mockUnacknowledged(sessionId), 0);
  const stop = await mock.onTerminalEvent((id, event) => {
    if (id === sessionId && event.kind === "data") {
      writeTerminal(id, Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0)));
    }
  });
  t.after(stop);
  // A frame whose erase of the scrollback is dropped, marks, and a lone ESC.
  hooks.__tethraFeedB64(btoa("\x1b[?2026h\x1b[3J\x1b[?2026l\x1b]133;A\x07$ \x1b"));
  assert.ok(mock.mockUnacknowledged(sessionId) > 0);
  await wait(120);
  assert.equal(mock.mockUnacknowledged(sessionId), 0);

  hooks.__tethraFeedB64(btoa("[0mthe tab is closed before this is parsed"));
  disposeTerminal(sessionId);
  assert.equal(mock.mockUnacknowledged(sessionId), 0);
});

test("a page out of sight parses output as it arrives, in order and once", async (t) => {
  const { flow, terminal, acks } = bench(t);
  const held = (globalThis as { document?: unknown }).document;
  t.after(() => void ((globalThis as { document?: unknown }).document = held));
  // Queued while the window was in view, and not parsed yet.
  flow.write(encoder.encode("one "), 4);
  (globalThis as { document?: unknown }).document = { hidden: true };
  const ran: string[] = [];
  flow.after(() => ran.push(text()));
  const text = (): string => (terminal.buffer.active.getLine(0)?.translateToString(true) ?? "").trim();
  flow.write(encoder.encode("two "), 4);
  assert.equal(text(), "one two", "no timer has had a turn");
  flow.write(encoder.encode("three"), 5);
  assert.deepEqual(ran, ["one"], "a place in the output is where it was");
  await wait(80);
  assert.equal(text(), "one two three");
  assert.equal(sum(acks), 13);
});

test("a full-screen program that ended in output that was left out does not keep the screen", async (t) => {
  const sessionId = "flow-alt";
  const { terminal } = createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(sessionId));
  const send = (text: string): void => writeTerminal(sessionId, encoder.encode(text));
  send("before\r\n\x1b[?1049h\x1b[?2026h\x1b[Hfull screen");
  // Something that costs xterm little to parse and counts as much as any other output.
  const big = encoder.encode(`\x1b]5001;${"x".repeat(26_000_000)}\x07`);
  for (let i = 0; i < 2; i += 1) writeTerminal(sessionId, big);
  send("\x1b[?2026l\x1b[?1049l");
  while (getNotices(sessionId).length === 0) await wait(20);
  send("$ ");
  for (let i = 0; i < 5; i += 1) await wait(20);
  assert.equal(terminal.modes.synchronizedOutputMode, false);
  assert.equal(terminal.buffer.active.type, "normal");
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "before");
  assert.equal(terminal.buffer.active.getLine(1)?.translateToString(true), "$ ");
});

// The last one, because xterm goes on parsing what it has taken.
test("the real xterm refuses output past its limit, and nothing is thrown at the app", () => {
  const sessionId = "flow-real";
  createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
  const big = new Uint8Array(26_000_000).fill(0x61);
  const { terminal } = createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
  for (let i = 0; i < 3; i += 1) writeTerminal(sessionId, big);
  assert.throws(() => terminal.write("x"), /discarded/, "xterm's limit is where it was");
  assert.doesNotThrow(() => writeTerminal(sessionId, encoder.encode("left out\r\n")));
  disposeTerminal(sessionId);
});

test("a character whose bytes come in two pieces is shown, wherever it is cut", async (t) => {
  // The dash, the bullet and the smiley have a byte 0x80 in them.
  const text = "a \u2014 b \u2022 \u00e9 \u65e5 \u{1f600} end";
  const bytes = encoder.encode(text);
  for (let cut = 1; cut < bytes.length; cut++) {
    const { flow, terminal } = bench(t);
    flow.write(bytes.subarray(0, cut), cut);
    flow.write(bytes.subarray(cut), bytes.length - cut);
    await settled(flow);
    assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), text, `cut at ${cut}`);
  }
  const { flow, terminal, acks } = bench(t);
  for (const byte of bytes) flow.write(Uint8Array.of(byte), 1);
  await settled(flow);
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), text);
  await wait(60);
  assert.equal(sum(acks), bytes.length);
});

test("bytes that are no text hold nothing back for longer than a character", async (t) => {
  const { flow, terminal } = bench(t);
  flow.write(Uint8Array.of(0x80, 0x80, 0x80, 0x80), 4);
  flow.write(Uint8Array.of(0xe2), 1);
  flow.write(encoder.encode("ok"), 2);
  await settled(flow);
  assert.match(terminal.buffer.active.getLine(0)?.translateToString(true) ?? "", /ok$/);
});
