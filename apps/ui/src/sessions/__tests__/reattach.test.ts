// A tab that reattaches to a tmux session (../reattach.ts) has to learn what
// the pane is doing, and may not type into the pane to find out. These tests
// cover when the host is asked, what its answer becomes, that the shell's own
// marks always win, and that no byte reaches the PTY on the way.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import * as ipc from "../../lib/ipc";
import * as mock from "../../lib/ipc.mock";
import { createTerminal, disposeTerminal, getTerminalCwd } from "../../terminal/registry";
import { actionCwd, setSessionLocal } from "../../terminal/sessionPlace";
import {
  REATTACH_LIMIT_MS,
  REATTACH_QUIET_MS,
  seedAfterReattach,
  seedFromPaneState,
  type PromptSeed,
} from "../reattach";

type Pane = ipc.PaneStateDto;

/** What a host says about bash waiting at its prompt in an 80 by 24 pane. */
const AT_PROMPT: Pane = {
  state: "prompt",
  command: "bash",
  cwd: "/home/qa",
  cursor: [5, 0],
  size: [80, 24],
  historySize: 0,
  sessionAge: null,
  sessionCreated: 1796936561,
  bracketedPaste: false,
  shellMarks: true,
  elsewhere: [],
  client: null,
};

function pane(patch: Partial<Pane>): Pane {
  return { ...AT_PROMPT, ...patch };
}

/** Lets every promise that is ready run. */
function settlePromises(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A host whose answers the test hands out when it chooses. */
class Host {
  readonly asked: string[] = [];
  private readonly waiting: { resolve: (pane: Pane) => void; reject: (reason: Error) => void }[] =
    [];

  readonly query = (sessionId: string): Promise<Pane> => {
    this.asked.push(sessionId);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  };

  async answers(pane: Pane): Promise<void> {
    this.waiting.shift()?.resolve(pane);
    await settlePromises();
  }

  async fails(): Promise<void> {
    this.waiting.shift()?.reject(new Error("vault is locked"));
    await settlePromises();
  }
}

/** One reattached terminal with a fake clock, a fake host and a record of what it was given. */
function reattached(t: TestContext, options: { isLive?: () => boolean } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new Host();
  const applied: [string, PromptSeed][] = [];
  const places: string[] = [];
  let settled = 0;
  const seeding = seedAfterReattach("term-7", {
    query: host.query,
    apply: (sessionId, seed) => applied.push([sessionId, seed]),
    place: (_sessionId, directory) => places.push(directory),
    isLive: options.isLive,
    onSettled: () => (settled += 1),
  });
  return {
    host,
    applied,
    places,
    seeding,
    settledTimes: () => settled,
    async after(ms: number): Promise<void> {
      t.mock.timers.tick(ms);
      await settlePromises();
    },
  };
}

test("the answer of the host becomes a provisional state, or none", () => {
  assert.deepEqual(seedFromPaneState(AT_PROMPT), { state: "prompt" });
  assert.deepEqual(seedFromPaneState(pane({ state: "running", command: "sleep" })), {
    state: "running",
    command: "sleep",
  });
  assert.deepEqual(seedFromPaneState(pane({ state: "tui", command: "less" })), {
    state: "tui",
    command: "less",
  });
  // A host that does not know the program's name still knows that one runs.
  assert.deepEqual(seedFromPaneState(pane({ state: "running", command: "" })), {
    state: "running",
  });
  assert.equal(seedFromPaneState(pane({ state: "unknown" })), null);
  assert.equal(seedFromPaneState(pane({ state: "gone" })), null);
  // A state this build has never heard of is no ground for a guess.
  assert.equal(seedFromPaneState(pane({ state: "paused" as Pane["state"] })), null);
});

test("a shell that will never send a mark gives no provisional state", async (t) => {
  // Shell integration switched off for the host, fish, a plain sh, a shell that
  // an rc file put in the login shell's place: nothing would ever replace what
  // the host said a moment after attaching.
  for (const answer of [
    pane({ shellMarks: false }),
    pane({ shellMarks: false, state: "running", command: "make" }),
    pane({ shellMarks: false, state: "tui", command: "vim" }),
  ]) {
    assert.equal(seedFromPaneState(answer), null, answer.state);

    const tab = reattached(t);
    await tab.after(REATTACH_LIMIT_MS);
    await tab.host.answers(answer);
    assert.deepEqual(tab.applied, [], answer.state);
    assert.deepEqual(tab.places, [], "a directory that would go on being shown after a cd");
    assert.equal(tab.settledTimes(), 1, answer.state);
    t.mock.timers.reset();
  }
});

test("the host is asked once the redraw has been quiet for 150 ms", async (t) => {
  const tab = reattached(t);
  assert.equal(REATTACH_QUIET_MS, 150);

  // tmux redraws the screen in three bursts, 60 ms apart.
  await tab.after(40);
  tab.seeding.noteOutput();
  await tab.after(60);
  tab.seeding.noteOutput();
  await tab.after(60);
  tab.seeding.noteOutput();

  await tab.after(149);
  assert.deepEqual(tab.host.asked, [], "149 ms after the last output is too early");
  await tab.after(1);
  assert.deepEqual(tab.host.asked, ["term-7"]);

  await tab.host.answers(AT_PROMPT);
  assert.deepEqual(tab.applied, [["term-7", { state: "prompt" }]]);
  assert.deepEqual(tab.places, ["/home/qa"]);
  assert.equal(tab.settledTimes(), 1);

  // Nothing is asked a second time, whatever happens later.
  tab.seeding.noteOutput();
  await tab.after(5 * REATTACH_LIMIT_MS);
  assert.deepEqual(tab.host.asked, ["term-7"]);
  assert.equal(tab.applied.length, 1);
  assert.equal(tab.settledTimes(), 1);
});

test("a pane that redraws nothing is asked after one second", async (t) => {
  const tab = reattached(t);
  assert.equal(REATTACH_LIMIT_MS, 1000);

  await tab.after(999);
  assert.deepEqual(tab.host.asked, []);
  await tab.after(1);
  assert.deepEqual(tab.host.asked, ["term-7"]);

  await tab.host.answers(pane({ state: "tui", command: "vim" }));
  assert.deepEqual(tab.applied, [["term-7", { state: "tui", command: "vim" }]]);
});

test("a pane that never stops printing is asked after one second all the same", async (t) => {
  const tab = reattached(t);

  // A build that prints a line every 100 ms: it is never quiet for 150.
  for (let elapsed = 100; elapsed < 1000; elapsed += 100) {
    await tab.after(100);
    tab.seeding.noteOutput();
    assert.deepEqual(tab.host.asked, [], `asked after ${elapsed} ms of steady output`);
  }
  await tab.after(100);
  assert.deepEqual(tab.host.asked, ["term-7"]);

  // It goes on printing while the host is being asked, then pauses.
  tab.seeding.noteOutput();
  await tab.after(REATTACH_QUIET_MS + 50);
  assert.deepEqual(tab.host.asked, ["term-7"], "asked again before the first answer");

  await tab.host.answers(pane({ state: "running", command: "make" }));
  assert.deepEqual(tab.applied, [["term-7", { state: "running", command: "make" }]]);
  // The quiet that follows asks nothing more.
  await tab.after(5 * REATTACH_LIMIT_MS);
  assert.deepEqual(tab.host.asked, ["term-7"]);
});

test("a mark from the shell before the host is asked: nothing is asked", async (t) => {
  const tab = reattached(t);

  tab.seeding.noteOutput();
  await tab.after(100);
  tab.seeding.noteShellMark();
  assert.equal(tab.settledTimes(), 1);

  await tab.after(5 * REATTACH_LIMIT_MS);
  assert.deepEqual(tab.host.asked, []);
  assert.deepEqual(tab.applied, []);
  assert.equal(tab.settledTimes(), 1);
});

test("a mark from the shell while the host is being asked: its answer is dropped", async (t) => {
  const tab = reattached(t);

  tab.seeding.noteOutput();
  await tab.after(REATTACH_QUIET_MS);
  assert.deepEqual(tab.host.asked, ["term-7"]);

  // The person presses Enter on the redrawn prompt; the shell says so itself.
  tab.seeding.noteShellMark();
  await tab.host.answers(AT_PROMPT);

  assert.deepEqual(tab.applied, [], "the host's older answer overrode the shell");
  assert.deepEqual(tab.places, []);
  assert.equal(tab.settledTimes(), 1);
});

test("a host that could not say changes nothing", async (t) => {
  for (const answer of [pane({ state: "unknown" }), pane({ state: "gone" })]) {
    const tab = reattached(t);
    await tab.after(REATTACH_LIMIT_MS);
    await tab.host.answers(answer);
    assert.deepEqual(tab.applied, [], answer.state);
    assert.equal(tab.settledTimes(), 1, answer.state);
    t.mock.timers.reset();
  }
});

test("a host that cannot be asked changes nothing", async (t) => {
  const failed = reattached(t);
  await failed.after(REATTACH_LIMIT_MS);
  await failed.host.fails();
  assert.deepEqual(failed.applied, []);
  assert.equal(failed.settledTimes(), 1);
  t.mock.timers.reset();

  // A way of asking that breaks before it has asked.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = 0;
  const applied: PromptSeed[] = [];
  seedAfterReattach("term-7", {
    query: () => {
      throw new Error("no backend");
    },
    apply: (_sessionId, seed) => applied.push(seed),
    onSettled: () => (settled += 1),
  });
  t.mock.timers.tick(REATTACH_LIMIT_MS);
  await settlePromises();
  assert.deepEqual(applied, []);
  assert.equal(settled, 1);
});

test("a terminal that has closed is not asked about and is given nothing", async (t) => {
  // Closed before the redraw went quiet.
  const closedEarly = reattached(t);
  closedEarly.seeding.noteOutput();
  await closedEarly.after(50);
  closedEarly.seeding.cancel();
  await closedEarly.after(5 * REATTACH_LIMIT_MS);
  assert.deepEqual(closedEarly.host.asked, []);
  assert.equal(closedEarly.settledTimes(), 1);
  t.mock.timers.reset();

  // Its tab went away without a word.
  let live = true;
  const tabGone = reattached(t, { isLive: () => live });
  live = false;
  await tabGone.after(REATTACH_LIMIT_MS);
  assert.deepEqual(tabGone.host.asked, []);
  assert.equal(tabGone.settledTimes(), 1);
  t.mock.timers.reset();

  // Its tab went away while the host was being asked.
  live = true;
  const goneWhileAsking = reattached(t, { isLive: () => live });
  await goneWhileAsking.after(REATTACH_LIMIT_MS);
  assert.deepEqual(goneWhileAsking.host.asked, ["term-7"]);
  live = false;
  await goneWhileAsking.host.answers(AT_PROMPT);
  assert.deepEqual(goneWhileAsking.applied, []);
  assert.equal(goneWhileAsking.settledTimes(), 1);
  t.mock.timers.reset();

  // Closed while the host was being asked.
  const closedWhileAsking = reattached(t);
  await closedWhileAsking.after(REATTACH_LIMIT_MS);
  closedWhileAsking.seeding.cancel();
  await closedWhileAsking.host.answers(AT_PROMPT);
  assert.deepEqual(closedWhileAsking.applied, []);
  assert.equal(closedWhileAsking.settledTimes(), 1);
});

test("a tab that comes back shows the directory tmux names, and nothing acts on it", async (t) => {
  const sessionId = "returned-place";
  createTerminal(sessionId, { onInput: () => {}, onResize: () => {} });
  t.after(() => disposeTerminal(sessionId));
  setSessionLocal(sessionId, true);
  const seeding = seedAfterReattach(sessionId, { query: async () => pane({ cwd: "/srv/site" }), apply: () => {} });
  t.after(() => seeding.cancel());
  seeding.noteOutput();
  await new Promise((resolve) => setTimeout(resolve, REATTACH_QUIET_MS + 50));
  assert.equal(getTerminalCwd(sessionId), "/srv/site");
  assert.equal(actionCwd(sessionId), undefined);
});

test("reattaching writes nothing to the PTY, whatever the pane is doing", async (t) => {
  // The mock backend echoes every byte sent to a PTY back as terminal output,
  // so anything written for these sessions would show up here.
  const written: string[] = [];
  const unlisten = await ipc.onTerminalEvent((sessionId, event) => {
    if (sessionId.startsWith("reattach-") && event.kind === "data") {
      written.push(`${sessionId}: ${JSON.stringify(atob(event.data))}`);
    }
  });
  t.after(unlisten);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // The first three become a state, which the real applyPromptSeed is given.
  const answers: (Pane | Error)[] = [
    pane({ state: "prompt", command: "zsh" }),
    pane({ state: "running", command: "sleep" }),
    pane({ state: "tui", command: "vim" }),
    pane({ state: "unknown" }),
    pane({ state: "gone" }),
    new Error("vault is locked"),
  ];
  const before = mock.mockPaneStateQueries().length;
  for (const [index, answer] of answers.entries()) {
    const sessionId = `reattach-${index}`;
    mock.mockSetPaneState(sessionId, answer);
    t.after(() => mock.mockSetPaneState(sessionId, null));
    // The real way of asking, and the real way of taking the answer.
    const seeding = seedAfterReattach(sessionId);
    seeding.noteOutput();
    t.mock.timers.tick(REATTACH_QUIET_MS);
    await settlePromises();
    t.mock.timers.tick(5 * REATTACH_LIMIT_MS);
    await settlePromises();
  }

  assert.deepEqual(
    mock.mockPaneStateQueries().slice(before),
    answers.map((_, index) => `reattach-${index}`),
    "each terminal asks its host exactly once",
  );
  assert.deepEqual(written, [], "a reattached terminal wrote to its PTY");
});

test("the reattach code has no way to write to a PTY", () => {
  const source = readFileSync(path.join("apps", "ui", "src", "sessions", "reattach.ts"), "utf8");
  const imports = source.match(/^import .*$/gm) ?? [];
  assert.deepEqual(imports, [
    'import { muxPaneState, type PaneStateDto } from "../lib/ipc";',
    'import { seedPromptState } from "../terminal/blocks";',
    'import { deliverPlace } from "../terminal/registry";',
  ]);
  assert.doesNotMatch(source, /sendTerminalInput|sendNativeTerminalInput|invoke\(/);
});

test("opening or reattaching a terminal types nothing into it", () => {
  // These functions cannot be run here: they live inside the app component.
  // Their text is read instead. Opening used to press Enter 600 ms after every
  // reattach, which ran whatever was half typed in the pane.
  const app = readFileSync(path.join("apps", "ui", "src", "App.tsx"), "utf8");
  const body = (name: string): string => {
    const start = app.search(new RegExp(`\\n  (async )?function ${name}\\(`));
    assert.notEqual(start, -1, `${name}() not found: point this check at its new place`);
    return app.slice(start, app.indexOf("\n  }\n", start));
  };
  const steps = { openSession: body("openSession"), showSession: body("showSession") };
  assert.match(steps.openSession, /openTerminal\(/, "this is not the function that opens a terminal");
  // Only a project's own launch types anything.
  assert.match(body("sessionShown"), /if \(opened\.launch\) \{\n\s*void launchProject\(/);

  for (const [name, text] of Object.entries({ ...steps, connect: body("connect"), sessionShown: body("sessionShown") })) {
    assert.doesNotMatch(
      text,
      /sendTerminalInput|sendNativeTerminalInput|0x0d|\\r|\\n/,
      `${name}() writes to the PTY. Nothing may be typed into a pane to find out what it is ` +
        "doing: ask the host with seedAfterReattach instead",
    );
  }
  assert.match(body("seedSoon"), /seedAfterReattach\(/);
  assert.match(steps.showSession, /seedSoon\(/, "a reattached terminal no longer asks its host");
});

test("a reattached terminal is told about its output, its shell marks and its end", () => {
  // The handler of terminal events lives inside the app component too. Each
  // kind of event has one branch there, and each branch passes its news on.
  const app = readFileSync(path.join("apps", "ui", "src", "App.tsx"), "utf8");
  const start = app.indexOf("\n    const handle = (event: TerminalEvent) => {");
  assert.notEqual(start, -1, "the event handler not found: point this check at its new place");
  const handler = app.slice(start, app.indexOf("\n    };\n", start));
  const branch = (kind: string): string => {
    const from = handler.indexOf(`event.kind === "${kind}"`);
    assert.notEqual(from, -1, `no branch for ${kind} events`);
    const next = handler.indexOf("event.kind === ", from + 1);
    return handler.slice(from, next === -1 ? undefined : next);
  };
  const told = (kind: string): string[] =>
    branch(kind).match(/reattachSeeds\.current\.get\(sessionId\)\?\.\w+\(\)/g) ?? [];

  assert.deepEqual(told("data"), ["reattachSeeds.current.get(sessionId)?.noteOutput()"]);
  assert.deepEqual(told("block"), ["reattachSeeds.current.get(sessionId)?.noteShellMark()"]);
  assert.deepEqual(told("closed"), ["reattachSeeds.current.get(sessionId)?.cancel()"]);
  // A bell or a notification says nothing about the prompt.
  assert.deepEqual(told("attention"), []);
});
