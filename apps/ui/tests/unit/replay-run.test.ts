// What `node scripts/replay.mjs run` does when it cannot do its work. A
// browser engine that is not installed must never read as a pass, and a run
// must leave nothing behind in its work directory. None of this needs a
// browser: the one engine asked for is named at a path that does not exist.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  // The work directory lives under the Rust target directory; the test gives
  // the run one of its own.
  const target = mkdtempSync(path.join(os.tmpdir(), "tethra-replay-run-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const done = spawnSync(process.execPath, ["scripts/replay.mjs", "run", ...args], {
    encoding: "utf8",
    env: { ...process.env, CARGO_TARGET_DIR: target, TETHRA_REPLAY_CHROME: path.join(target, "no-such-browser") },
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

  test("a mistyped engine, option or scenario name is an error, not a run of something else", (t) => {
    for (const [args, message] of [
      [["--engine", "netscape"], /^replay: unknown engine netscape$/m],
      [["--require", "netscape"], /^replay: unknown engine netscape$/m],
      [["--engines", "chrome"], /^replay: unknown option --engines$/m],
      [["--engine", "chrome", "no-such-scenario"], /^replay: no scenario named no-such-scenario$/m],
      [["--engine"], /^replay: --engine needs a value$/m],
    ] as const) {
      const { status, output, left } = run(t, ...args);
      assert.equal(status, 1, `${args.join(" ")}\n${output}`);
      assert.match(output, message);
      assert.deepEqual(left, []);
    }
  });
});
