// The recorder of the replay harness (scripts/replay/capture.py): which tmux a
// recorded session talks to. The session runs the app's own wrapper, and that
// names the socket the app uses. No shell is recorded here and no tmux runs:
// the rig's `tmux` is asked what it would call.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("every tmux call of a recorded session goes to the recording's own socket", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tethra-replay-tmux-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = path.join(dir, "real-tmux");
  writeFileSync(real, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });

  const print = "import sys; sys.path.insert(0, 'scripts/replay'); import capture; sys.stdout.write(capture.TMUX_SHIM % (sys.argv[1], 'recording'))";
  const shim = spawnSync("python3", ["-B", "-c", print, real], { encoding: "utf8" });
  if (shim.error) return t.skip("python3 is not installed, and without it nothing can be recorded either");
  assert.equal(shim.status, 0, shim.stderr);
  mkdirSync(path.join(dir, "bin"));
  const tmux = path.join(dir, "bin", "tmux");
  writeFileSync(tmux, shim.stdout, { mode: 0o755 });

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
