// The activity heartbeat (../activityHeartbeat.ts) decides what counts as a
// person using the app. Both directions matter: real input must reach the
// vault, and nothing a program can cause may.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import * as ipc from "../../lib/ipc";
import * as mock from "../../lib/ipc.mock";
import {
  ACTIVITY_EVENTS,
  ACTIVITY_REPORT_INTERVAL_MS,
  personActed,
  startActivityHeartbeat,
  type ActivitySource,
} from "../activityHeartbeat";

type Listener = (event: Event) => void;

/**
 * Stands in for `window`: it keeps listeners the way the DOM does (one entry
 * per type, callback and capture flag) and delivers an event to those
 * registered for its type.
 */
class FakeWindow implements ActivitySource {
  readonly listeners: { type: string; listener: Listener; options: AddEventListenerOptions }[] = [];

  addEventListener(type: string, listener: Listener, options: AddEventListenerOptions): void {
    this.listeners.push({ type, listener, options });
  }

  removeEventListener(type: string, listener: Listener, options: EventListenerOptions): void {
    const index = this.listeners.findIndex(
      (entry) =>
        entry.type === type &&
        entry.listener === listener &&
        Boolean(entry.options.capture) === Boolean(options.capture),
    );
    if (index >= 0) this.listeners.splice(index, 1);
  }

  /** An event the browser produced because a person did something. */
  userDoes(type: string): void {
    this.deliver(type, true);
  }

  /** The same event, dispatched by a script. */
  scriptDispatches(type: string): void {
    this.deliver(type, false);
  }

  private deliver(type: string, isTrusted: boolean): void {
    const event = { type, isTrusted } as Event;
    for (const entry of [...this.listeners]) {
      if (entry.type === type) entry.listener(event);
    }
  }
}

/** A heartbeat on a fake window with a counted report and a clock set by hand. */
function heartbeat(t: TestContext) {
  const window = new FakeWindow();
  const state = { reports: 0, now: 1_000_000 };
  const stop = startActivityHeartbeat(window, {
    report: () => {
      state.reports += 1;
      return Promise.resolve();
    },
    now: () => state.now,
  });
  t.after(stop);
  return { window, state, stop };
}

const PERSON = ["keydown", "pointerdown", "wheel", "paste", "beforeinput", "compositionupdate", "click", "drop"];

test("a key press, a click, a scroll, a paste and text without a key each reach the vault", (t) => {
  assert.deepEqual([...ACTIVITY_EVENTS], PERSON);
  for (const type of ACTIVITY_EVENTS) {
    const { window, state } = heartbeat(t);
    window.userDoes(type);
    assert.equal(state.reports, 1, type);
  }
});

test("an event dispatched by a script is not activity", (t) => {
  const { window, state } = heartbeat(t);
  for (let round = 0; round < 50; round++) {
    for (const type of ACTIVITY_EVENTS) window.scriptDispatches(type);
    state.now += ACTIVITY_REPORT_INTERVAL_MS;
  }
  assert.equal(state.reports, 0);

  // And it does not use up the report a real key press is entitled to.
  window.scriptDispatches("keydown");
  window.userDoes("keydown");
  assert.equal(state.reports, 1);
});

test("a held key is one report per interval, each sent with a key event", (t) => {
  const { window, state } = heartbeat(t);
  const start = state.now;
  const reportedAt: number[] = [];

  // Key repeat every 30 ms for a minute.
  for (let elapsed = 0; elapsed < 60_000; elapsed += 30) {
    state.now = start + elapsed;
    const before = state.reports;
    window.userDoes("keydown");
    if (state.reports > before) reportedAt.push(elapsed);
  }
  assert.deepEqual(reportedAt, [0, 15_000, 30_000, 45_000]);

  // One millisecond short of the interval is too soon; the interval is not.
  state.now = start + 45_000 + ACTIVITY_REPORT_INTERVAL_MS - 1;
  window.userDoes("wheel");
  assert.equal(state.reports, 4);
  state.now += 1;
  window.userDoes("wheel");
  assert.equal(state.reports, 5);
});

test("nothing is reported once the person stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { window, state } = heartbeat(t);
  window.userDoes("keydown");
  window.userDoes("keydown");
  assert.equal(state.reports, 1);

  // No timer was left behind to report on the person's behalf later.
  state.now += 60 * 60_000;
  t.mock.timers.tick(60 * 60_000);
  await Promise.resolve();
  assert.equal(state.reports, 1);
});

test("the interval fits four times into the shortest idle lock", () => {
  const shortestIdleLockMs = 60_000; // Vault::set_idle_timeout_secs clamps to 60 s
  assert.ok(ACTIVITY_REPORT_INTERVAL_MS * 4 <= shortestIdleLockMs);
});

test("what comes from the system and not from the page counts the same", (t) => {
  const { state, stop } = heartbeat(t);
  personActed();
  personActed();
  assert.equal(state.reports, 1);
  state.now += ACTIVITY_REPORT_INTERVAL_MS;
  personActed();
  assert.equal(state.reports, 2);
  stop();
  state.now += ACTIVITY_REPORT_INTERVAL_MS;
  personActed();
  assert.equal(state.reports, 2);
  // Three things only a person can cause, and nobody else says so.
  const app = readFileSync(path.join("apps", "ui", "src", "App.tsx"), "utf8");
  assert.equal(app.match(/\bpersonActed\(\)/g)?.length, 3);
  assert.match(app, /onMenuCommand\(\(commandId\) => \{[^}]*personActed\(\);/);
  assert.match(app, /onAgentNotificationAction\(\(runningSessionId\) => \{\s*personActed\(\);/);
  assert.match(app, /onOsFileDrag\(\(\{ type \}\) => \{\s*if \(type !== "leave"\) personActed\(\);/);
});

test("it listens in the capture phase, passively, to those events only", (t) => {
  const { window, state, stop } = heartbeat(t);
  assert.deepEqual(
    window.listeners.map((entry) => entry.type).sort(),
    [...PERSON].sort(),
  );
  for (const entry of window.listeners) {
    assert.equal(entry.options.capture, true, entry.type);
    assert.equal(entry.options.passive, true, entry.type);
  }

  // Being there is not shown by the pointer drifting, a window gaining focus
  // or a key coming back up.
  for (const type of ["pointermove", "mousemove", "focus", "blur", "keyup", "visibilitychange"]) {
    window.userDoes(type);
  }
  assert.equal(state.reports, 0);

  stop();
  assert.deepEqual(window.listeners, []);
  window.userDoes("keydown");
  assert.equal(state.reports, 0);
});

test("a report that fails is dropped without disturbing the input event", async () => {
  const window = new FakeWindow();
  let now = 0;
  let attempts = 0;
  const stop = startActivityHeartbeat(window, {
    report: () => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("backend gone"));
      throw new Error("no backend at all");
    },
    now: () => now,
  });

  window.userDoes("keydown"); // rejects: must not surface as an unhandled rejection
  await new Promise((resolve) => setImmediate(resolve));
  now += ACTIVITY_REPORT_INTERVAL_MS;
  window.userDoes("keydown"); // throws: must not escape the listener
  assert.equal(attempts, 2);
  stop();
});

test("the heartbeat is the only code that reports activity", () => {
  // Tests run from the repository root.
  const src = path.join("apps", "ui", "src");
  const reporters = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !file.includes("__tests__"))
    .filter((file) => readFileSync(path.join(src, file), "utf8").includes("vaultNoteActivity"))
    .map((file) => file.split(path.sep).join("/"))
    .sort();
  assert.deepEqual(
    reporters,
    ["lib/ipc.mock.ts", "lib/ipc.ts", "sessions/activityHeartbeat.ts"],
    "vaultNoteActivity is for trusted input events only. Code that sends bytes to a PTY must " +
      "not call it: a terminal's replies to a program travel the same way as typed keys.",
  );
});

test("the IPC layer defines the report and never sends one itself", () => {
  // lib/ipc.ts holds sendTerminalInput, the door every byte for a PTY goes
  // through, typed keys and the terminal's own replies alike. No test can run
  // that file (the mock takes its place), so its text is read: the report is
  // named once, where it is defined, and so is the command it sends.
  const lib = path.join("apps", "ui", "src", "lib");
  const mentions = (file: string): string[] =>
    readFileSync(path.join(lib, file), "utf8").match(/vaultNoteActivity|vault_note_activity/g) ??
    [];
  const why =
    "must define vaultNoteActivity and never call it. A report sent from the IPC layer, from " +
    "sendTerminalInput above all, would count every reply a terminal gives a program as a " +
    "person typing.";
  assert.deepEqual(
    mentions("ipc.ts"),
    ["vaultNoteActivity", "vault_note_activity"],
    `lib/ipc.ts ${why}`,
  );
  assert.deepEqual(mentions("ipc.mock.ts"), ["vaultNoteActivity"], `lib/ipc.mock.ts ${why}`);
});

test("a storm of terminal replies sends bytes to the PTY and no activity", async (t) => {
  // The real xterm.js answers a program's queries by emitting onData, the
  // same event a typed key produces, and the app forwards onData to the PTY.
  const terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  t.after(() => terminal.dispose());
  const encoder = new TextEncoder();
  terminal.onData((data) => void ipc.sendTerminalInput("storm", encoder.encode(data)));

  // What the mock backend received as terminal input (it echoes it back).
  let sentToPty = "";
  const unlisten = await ipc.onTerminalEvent((sessionId, event) => {
    if (sessionId === "storm" && event.kind === "data") sentToPty += atob(event.data);
  });
  t.after(unlisten);

  const window = new FakeWindow();
  t.after(startActivityHeartbeat(window)); // reports to the (mock) vault
  const before = mock.mockVaultActivityNotes();

  // while :; do printf '\033[6n\033[c'; sleep 2; done, for ten minutes.
  for (let round = 0; round < 300; round++) {
    await new Promise<void>((resolve) => terminal.write("\u001b[6n\u001b[c", resolve));
  }
  await new Promise((resolve) => setImmediate(resolve));

  const cursorReports = sentToPty.match(/\u001b\[\d+;\d+R/g) ?? [];
  const deviceAttributes = sentToPty.match(/\u001b\[\?[\d;]+c/g) ?? [];
  assert.equal(cursorReports.length, 300, "every cursor query was answered");
  assert.equal(deviceAttributes.length, 300, "every identity query was answered");
  assert.equal(mock.mockVaultActivityNotes(), before, "600 replies, no activity");

  // The person comes back and presses a key.
  window.userDoes("keydown");
  assert.equal(mock.mockVaultActivityNotes(), before + 1);
});
