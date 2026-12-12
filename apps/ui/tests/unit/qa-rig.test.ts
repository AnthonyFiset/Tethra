// scripts/qa-rig.sh: the terminal tests on the Mac's own sshd. Here cargo and
// npm are stand-ins, for one question: what is left of the rigs when it does
// not get to its end.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

const noBash = spawnSync("bash", ["-c", "true"]).status === 0 ? false : "there is no bash here";
// As in a sandbox on a Mac. host-rig.sh touches no rig then, and starts none.
const noPs = spawnSync("ps", ["-o", "pid=", "-p", String(process.pid)]).status === 0 ? false : "ps does not run here";

/** Runs the script in a checkout in which `npm` is this, and stands for the
 * tests of the rig. They get a directory for their rigs in TETHRA_TEST_RIG. */
function start(t: TestContext, npm: string) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qr-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["bin", "scripts", "real"]) mkdirSync(path.join(root, dir));
  for (const name of ["qa-rig.sh", "host-rig.sh"]) {
    copyFileSync(path.resolve("scripts", name), path.join(root, "scripts", name));
  }
  writeFileSync(path.join(root, "bin/cargo"), "#!/bin/bash\n", { mode: 0o755 });
  writeFileSync(path.join(root, "bin/npm"), `#!/bin/bash\n${npm}`, { mode: 0o755 });

  // The way to it is a link, as the way to $TMPDIR is on a Mac: /var is one.
  const tmp = path.join(root, "tmp");
  symlinkSync("real", tmp);
  const child = spawn("bash", [path.join(root, "scripts/qa-rig.sh")], {
    // A process group of its own, which is whom a Ctrl-C in a terminal reaches.
    detached: true,
    env: { ...process.env, PATH: `${path.join(root, "bin")}:${process.env.PATH}`, TMPDIR: tmp },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (said += chunk));
  const ended = new Promise((resolve) => child.on("close", (code, signal) => resolve(signal ?? code)));
  return { child, ended, said: () => said, left: () => readdirSync(tmp) };
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("scripts/qa-rig.sh", { skip: noBash || noPs, concurrency: true }, () => {
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    test(`${signal} in the tests of the rig leaves none of their rigs`, async (t) => {
      // Two rigs. The second has a program that Ctrl-C does not end, as it
      // does not end an sshd: a script has started it in the background.
      const run = start(
        t,
        `mkdir -p "$TETHRA_TEST_RIG"/r{1,2}/sessions
         : >"$TETHRA_TEST_RIG/r1/.tethra-host-rig" >"$TETHRA_TEST_RIG/r2/.tethra-host-rig"
         bash -c ': >"$TETHRA_TEST_RIG/r2/sessions/$$"; echo "started $$"; exec sleep 120 >/dev/null 2>&1' &
         exec sleep 60`,
      );
      const program = await new Promise<number>((resolve, reject) => {
        run.child.stdout.on("data", () => {
          const pid = /^started (\d+)$/m.exec(run.said())?.[1];
          if (pid !== undefined) resolve(Number(pid));
        });
        run.ended.then(() => reject(new Error(run.said())));
      });
      t.after(() => isAlive(program) && process.kill(program, "SIGKILL"));

      // Once, and again and again as somebody does who is in a hurry.
      process.kill(-run.child.pid!, signal);
      const again = setInterval(() => {
        try {
          process.kill(-run.child.pid!, signal);
        } catch {
          // It has ended.
        }
      }, 40);
      const end = await run.ended;
      clearInterval(again);
      assert.equal(end, code, run.said());
      assert.deepEqual(run.left(), [], run.said());
      // Off the Mac, where there is no rig, host-rig.sh cannot tell the age of
      // a process, and ends none.
      if (process.platform === "darwin") assert.equal(isAlive(program), false, run.said());
    });
  }

  test("a rig that comes up after its tests were ended is taken down too", async (t) => {
    // As when the tests reach their time limit: they are ended, and the script
    // that they have called goes on. They call it with the real path.
    const run = start(
      t,
      `bash -c ': >started; sleep 0.5; mkdir -p "$3"; : >"$3/.tethra-host-rig"' scripts/host-rig.sh up --dir "$(cd "$TETHRA_TEST_RIG" && pwd -P)/r1" &
       until [ -e started ]; do sleep 0.01; done
       exit 1`,
    );
    assert.equal(await run.ended, 1, run.said());
    assert.deepEqual(run.left(), [], run.said());
  });
});
