// The recorder of the replay harness (scripts/replay/capture.py). What runs in
// the tests is a plain bash in the rig with a few lines in place of the app's
// hooks, so none needs cargo, tmux or zsh.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const RECORDER = path.join("scripts", "replay", "capture.py");
const NO_PYTHON = spawnSync("python3", ["--version"]).error ? "python3 is not installed, and without it nothing can be recorded" : false;

function scratch(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tethra-replay-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs one Python expression that can see the recorder's functions. */
function python(code: string, ...args: string[]): string {
  const { status, stdout, stderr } = spawnSync("python3", ["-B", "-c", `import sys; sys.path.insert(0, "scripts/replay"); import capture; ${code}`, ...args], {
    encoding: "utf8",
  });
  assert.equal(status, 0, stderr);
  return stdout;
}

interface Sent {
  send: string;
  wait?: Record<string, unknown>;
}

/** Records a bash that runs `rc` and is then sent each step. */
function record(t: TestContext, rc: string, steps: Sent[]) {
  const dir = scratch(t);
  mkdirSync(path.join(dir, "fixture"));
  const job = path.join(dir, "job.json");
  const raw = path.join(dir, "raw.json");
  writeFileSync(
    job,
    JSON.stringify({
      name: "a-test",
      shell: "bash",
      via: "direct",
      cols: 80,
      rows: 24,
      fixtureDir: path.join(dir, "fixture"),
      rigDir: path.join(dir, "rig"),
      local: { files: [["rc", rc]], args: ["--rcfile", "@START_UP@/rc", "-i"], env: [] },
      startup: { until: "ready", quiet: 50, max: 10000 },
      steps: steps.map(({ send, wait }, index) => ({ label: `step ${index + 1}`, sent: Buffer.from(send).toString("base64"), wait })),
    }),
  );
  const run = spawnSync("python3", ["-B", RECORDER, job, raw], { encoding: "utf8", timeout: 30000, killSignal: "SIGKILL" });
  assert.equal(run.signal, null, "the recorder was still waiting after 30 s");
  const outs = () => (JSON.parse(readFileSync(raw, "utf8")) as { outs: string[] }).outs.map((out) => Buffer.from(out, "base64").toString("latin1"));
  return { status: run.status, stderr: run.stderr, outs };
}

test("a long paste is recorded whole, with everything the program wrote meanwhile", { skip: NO_PYTHON }, (t) => {
  // cat gives every byte back while more are on their way to it.
  const paste = `${"0123456789abcdef".repeat(12500)}END`;
  const { status, stderr, outs } = record(t, "stty raw -echo; echo ready; exec cat", [{ send: paste, wait: { until: "END", quiet: 50, max: 20000 } }]);
  assert.equal(status, 0, stderr);
  assert.ok(outs()[1] === paste, `${paste.length} bytes were sent, ${outs()[1].length} came back`);
});

test("a recording that cannot go on says why", { skip: NO_PYTHON }, (t) => {
  const ended = record(t, "echo ready; exit", [{ send: "l", wait: {} }]);
  assert.equal(ended.status, 1);
  assert.match(ended.stderr, /^capture: a-test: step 1 \(step 1\): the shell ended and left 1 of 1 bytes\n$/);

  const silent = record(t, "stty raw -echo; echo ready; read -r -n 1; exit", [{ send: "q", wait: { until: "never", max: 5000 } }]);
  assert.equal(silent.status, 1);
  assert.match(silent.stderr, /the shell ended before the pattern 'never' appeared; got 0 bytes/);

  const deaf = record(t, "stty raw -echo; echo ready; exec sleep 60", [{ send: "z".repeat(100000), wait: { max: 300 } }]);
  assert.equal(deaf.status, 1);
  assert.match(deaf.stderr, /the shell did not take within 300 ms \d+ of 100000 bytes/);
});

test("every tmux call of a recorded session goes to the recording's own socket", { skip: NO_PYTHON }, (t) => {
  const dir = scratch(t);
  const real = path.join(dir, "real-tmux");
  writeFileSync(real, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const tmux = path.join(dir, "tmux");
  writeFileSync(tmux, python("sys.stdout.write(capture.TMUX_SHIM % (sys.argv[1], 'recording'))", real), { mode: 0o755 });

  const called = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(tmux, args, { encoding: "utf8" });
    assert.equal(status, 0, stderr);
    return stdout.split("\n").slice(0, -1);
  };
  const ours = ["-L", "recording"];
  assert.deepEqual(called("-L", "tethra", "has-session", "-t", "a"), [...ours, "has-session", "-t", "a"]);
  // tmux obeys the last -L, so one behind another option counts as well.
  assert.deepEqual(called("-u", "-L", "tethra", "-f", "/a b", "new-session", "-A"), [...ours, "-u", "-f", "/a b", "new-session", "-A"]);
  assert.deepEqual(called("-Ltethra", "ls"), [...ours, "ls"]);
  // What belongs to the command is the command's.
  assert.deepEqual(called("set", "-g", "@a", "x y", ";", "select-pane", "-L"), [...ours, "set", "-g", "@a", "x y", ";", "select-pane", "-L"]);
  assert.deepEqual(called("display-message", "-p", ""), [...ours, "display-message", "-p", ""]);
  // A socket given by its path cannot be replaced by a name.
  assert.equal(spawnSync(tmux, ["-S", "/tmp/tmux-1/tethra", "ls"]).status, 1);
});

test("a recording does not use a directory in which somebody else keeps a tmux server", { skip: NO_PYTHON }, (t) => {
  // The rig stops what it finds in its directory when it is done.
  const dir = scratch(t);
  const sockets = path.join(dir, `tmux-${process.getuid?.()}`);
  mkdirSync(sockets);
  const refusal = (tmpdir: string) =>
    python(
      [
        "job = {'tmux': {'tmpdir': sys.argv[1]}, 'wrapper': ''}",
        "exec('try:\\n  capture.tmux_rig(job, sys.argv[2])\\nexcept capture.CaptureError as error:\\n  print(error)')",
      ].join("; "),
      tmpdir,
      path.join(dir, "rig"),
    );
  for (const name of ["tethra", "default"]) {
    writeFileSync(path.join(sockets, name), "");
    assert.match(refusal(dir), new RegExp(`holds a tmux socket named '${name}'; the recording needs a directory of its own`));
    rmSync(path.join(sockets, name));
  }
  for (const shared of ["/tmp", "/tmp/"]) assert.match(refusal(shared), /where every tmux keeps its socket/);
  assert.doesNotMatch(refusal(dir), /directory of its own/);
});

test("`capture` with an option it does not know records nothing", () => {
  // Recording writes over the committed file, so a guess would cost one.
  const { status, stdout, stderr } = spawnSync(process.execPath, ["scripts/replay.mjs", "capture", "--al"], { encoding: "utf8" });
  assert.equal(status, 2, stdout + stderr);
  assert.match(stderr, /^replay: capture: unknown option --al$/m);
});
