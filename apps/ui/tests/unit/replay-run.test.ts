// What `node scripts/replay.mjs run` does when it cannot do its work. A
// browser engine that is not installed, hangs or paints nothing must never
// read as a pass, and a run must leave nothing behind in its work directory.
// None of this needs a browser: the one engine asked for is named at a path
// that does not exist, or is the stand-in tests/stubs/fake-chrome.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

interface Run {
  status: number | null;
  output: string;
  /** What the run left in its work directory. */
  left: string[];
}

function run(t: TestContext, ...args: string[]): Run {
  return runWith(t, {}, ...args);
}

function runWith(t: TestContext, env: Record<string, string>, ...args: string[]): Run {
  // The work directory lives under the Rust target directory; the test gives
  // the run one of its own.
  const target = mkdtempSync(path.join(os.tmpdir(), "tethra-replay-run-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const done = spawnSync(process.execPath, ["scripts/replay.mjs", "run", ...args], {
    encoding: "utf8",
    env: { ...process.env, CARGO_TARGET_DIR: target, TETHRA_REPLAY_CHROME: path.join(target, "no-such-browser"), ...env },
  });
  const work = path.join(target, "dev", "replay");
  return { status: done.status, output: done.stdout + done.stderr, left: existsSync(work) ? readdirSync(work) : [] };
}

describe("node scripts/replay.mjs run", () => {
  test("an engine that is not installed is SKIPPED, and nothing is called checked", (t) => {
    const { status, output, left } = run(t, "--engine", "chrome");
    assert.equal(status, 0, output);
    assert.match(output, /^SKIPPED chrome: no Chrome or Chromium found /m);
    assert.match(output, /^replay: no engine ran; nothing was checked$/m);
    assert.doesNotMatch(output, /passed|PASS/);
    // Only the directory for reports is left; the run's own directory is gone.
    assert.deepEqual(left, ["run"]);
  });

  test("--require makes an engine that did not run a failure", (t) => {
    const { status, output, left } = run(t, "--engine", "chrome", "--require", "chrome");
    assert.equal(status, 1, output);
    assert.match(output, /^replay: chrome must run here and did not$/m);
    assert.deepEqual(left, ["run"]);
  });

  test("a page that is not on this machine is refused before anything is started", (t) => {
    // The last one is this machine, by a name the engines are not given.
    for (const url of ["http://example.com/", "http://127.0.0.1.example.com/", "http://[::1]:15210/"]) {
      const { status, output, left } = run(t, "--engine", "chrome", "--url", url);
      assert.equal(status, 1, output);
      assert.match(output, /^replay: --url must be a page on this machine: /m);
      assert.deepEqual(left, []);
    }
  });

  test("a scenario that is not recorded yet, or is not JSON, is named with what to do", (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "tethra-replay-root-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, "scenarios");
    mkdirSync(dir);
    copyFileSync(path.join("apps", "ui", "tests", "replay", "scenarios", "plain-commands-zsh.json"), path.join(dir, "plain-commands-zsh.json"));
    // What a person writes before the first recording: a head without steps.
    writeFileSync(path.join(dir, "new-one.json"), JSON.stringify({ format: 1, name: "new-one", recipe: [{ type: "ls" }], expect: {} }));
    const head = run(t, "--engine", "chrome", "--root", root, "new-one");
    assert.equal(head.status, 1, head.output);
    assert.match(head.output, /^replay: new-one: nothing is recorded yet; run: node scripts\/replay\.mjs capture new-one$/m);
    writeFileSync(path.join(dir, "broken.json"), '{ "format": 1, }');
    const broken = run(t, "--engine", "chrome", "--root", root, "broken");
    assert.equal(broken.status, 1, broken.output);
    assert.match(broken.output, /^replay: broken\.json: not JSON: /m);
    // Neither is in the way of a scenario that is in order.
    const other = run(t, "--engine", "chrome", "--root", root, "plain-commands-zsh");
    assert.equal(other.status, 0, other.output);
  });

  describe("in a browser", () => {
    const b64 = (text: string): string => Buffer.from(text, "latin1").toString("base64");
    const names = ["one", "two"];

    /** Two scenarios of one key each, replayed in the stand-in for Chrome. */
    function replay(t: TestContext, fake: Record<string, unknown>): Run & { pid: number; pidFile: string } {
      const root = mkdtempSync(path.join(os.tmpdir(), "tethra-replay-root-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      mkdirSync(path.join(root, "scenarios"));
      for (const name of names) {
        const scenario = {
          format: 1,
          name,
          cols: 80,
          rows: 24,
          expect: { status: "required", commands: [], checks: ["keys-sent"] },
          steps: [{ label: 'key "l"', key: { key: "l" }, sent: b64("l"), out: b64("l") }],
        };
        writeFileSync(path.join(root, "scenarios", `${name}.json`), JSON.stringify(scenario));
      }
      const pidFile = path.join(root, "pid");
      const env = {
        TETHRA_REPLAY_CHROME: path.resolve("apps", "ui", "tests", "stubs", "fake-chrome.mjs"),
        FAKE_CHROME: JSON.stringify({ ...fake, pidFile }),
        ...(fake.silentAt ? { REPLAY_CHROME_ANSWER_MS: "1000" } : {}),
      };
      // The address is never opened: no page is.
      const done = runWith(t, env, "--engine", "chrome", "--root", root, "--url", "http://127.0.0.1:9/");
      return { ...done, pid: Number(readFileSync(pidFile, "utf8")), pidFile };
    }

    const report = (framesAtStart: number, sent = "l") => ({
      error: null,
      env: { visibleAtStart: "visible", framesAtStart, visibleAtEnd: "visible", framesAtEnd: 18 },
      steps: [{ step: 0, label: 'key "l"', sent: b64(sent), box: "l", boxOk: true }],
      snaps: [],
      stray: [],
    });

    const isGone = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };

    test("a replay that the page was not painted for is made once more; what was judged stands", (t) => {
      const busy = replay(t, { reports: [report(3), report(18)] });
      assert.equal(busy.status, 0, busy.output);
      assert.match(busy.output, /^PASS {2}one .*\n {6}second try; the first: fresh-frames: .* 3 and 18 frames in 1000 ms/m);
      assert.match(busy.output, /^replay: 2 scenarios in chrome: 2 passed$/m);
      const brokeOff = { ...report(18), error: "the page was not being painted: 0 frames in 3000 ms", starved: true };
      const held = replay(t, { reports: [brokeOff, report(18)] });
      assert.equal(held.status, 0, held.output);
      assert.match(held.output, /^PASS {2}one .*\n {6}second try; the first: .* 0 frames in 3000 ms$/m);

      // Never painted: an ERROR, not a pass and not a third try.
      const hidden = replay(t, { reports: [report(3), report(3), report(3), report(3), report(18)] });
      assert.equal(hidden.status, 1, hidden.output);
      assert.match(hidden.output, /^replay: 2 scenarios in chrome: 0 passed, 2 could not be judged$/m);

      // A failure is a failure the first time.
      const wrong = replay(t, { reports: [report(18, "x"), report(18)] });
      assert.equal(wrong.status, 1, wrong.output);
      assert.match(wrong.output, /^FAIL {2}one .*\n {6}keys-sent: /m);
      assert.match(wrong.output, /^replay: 2 scenarios in chrome: 1 passed, 1 failed$/m);
      const broken = replay(t, { reports: [{ ...report(18), error: "waited 20000 ms for a host card" }, report(18)] });
      assert.match(broken.output, /^ERROR one .*\n {6}waited 20000 ms for a host card$/m);
      assert.match(broken.output, /^replay: 2 scenarios in chrome: 1 passed, 1 could not be judged$/m);
      for (const { pid } of [busy, held, hidden, wrong, broken]) assert.ok(isGone(pid), "the browser is gone");
    });

    test("a run is over when its browser has closed", (t) => {
      const before = performance.now();
      const { status, output } = replay(t, { reports: [report(18)] });
      assert.equal(status, 0, output);
      // Three seconds is what the browser is given to close; this one closes at once.
      assert.ok(performance.now() - before < 3000, "the run outlived its browser");
    });

    test("a run does not wait for a program that its browser has left behind", (t) => {
      const { status, output, pid, pidFile } = replay(t, { reports: [report(18)], leaves: 20 });
      const left = Number(readFileSync(`${pidFile}.left`, "utf8"));
      t.after(() => isGone(left) || process.kill(left));
      assert.equal(status, 0, output);
      assert.ok(isGone(pid), "the browser is gone");
      assert.equal(isGone(left), false, "the run lasted as long as that program");
    });

    test("a browser that stops answering is ended, and the run comes to its end", (t) => {
      const { status, output, left, pid } = replay(t, { reports: [report(18)], silentAt: "Page.enable" });
      assert.equal(status, 1, output);
      // The page is given its time, then the browser; the next scenario need not wait again.
      assert.match(output, /^ERROR one .*\n {6}chrome: the answer to Page\.enable took more than 1 s$/m);
      assert.match(output, /^ERROR two .*\n {6}chrome: the answer to Target\.closeTarget took more than 1 s; the browser was ended$/m);
      assert.match(output, /^replay: 2 scenarios in chrome: 0 passed, 2 could not be judged$/m);
      assert.ok(isGone(pid), "the browser is gone");
      assert.deepEqual(left, ["run"]);
    });
  });

  test("a mistyped engine, option or scenario name is an error, not a run of something else", (t) => {
    for (const [args, message] of [
      [["--engine", "netscape"], /^replay: unknown engine netscape$/m],
      [["--require", "netscape"], /^replay: unknown engine netscape$/m],
      [["--engines", "chrome"], /^replay: unknown option --engines$/m],
      [["--engine", "chrome", "no-such-scenario"], /^replay: no scenario named no-such-scenario$/m],
      [["--engine"], /^replay: --engine needs a value$/m],
      [["--port", "152l4"], /^replay: --port must be a port number, not "152l4"$/m],
      [["--port", "0"], /^replay: --port must be a port number, not "0"$/m],
      [["--port", "99999"], /^replay: --port must be a port number, not "99999"$/m],
    ] as const) {
      const { status, output, left } = run(t, ...args);
      assert.equal(status, 1, `${args.join(" ")}\n${output}`);
      assert.match(output, message);
      assert.deepEqual(left, []);
    }
    const { status, output } = runWith(t, { TETHRA_REPLAY_PORT: "any" });
    assert.equal(status, 1, output);
    assert.match(output, /^replay: TETHRA_REPLAY_PORT must be a port number, not "any"$/m);
  });
});
