// The contract of scripts/ci-check.sh, the local gate. The script itself runs
// here, inside a throwaway copy of the repository layout in which cargo, npm,
// git and node are stand-ins that record how they were called and fail on
// request. Nothing is compiled, so a run of the whole gate takes milliseconds.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

const SCRIPT = "scripts/ci-check.sh";

/**
 * cargo, npm, git and node inside a sandbox, as shell functions that bash
 * reads from $BASH_ENV before it runs the script. Each call is appended to
 * $STAND_IN_LOG as one line, and succeeds unless $STAND_IN_FAIL is that line.
 * (Functions, not programs on PATH: macOS takes about 70 ms to vet a program
 * file the first time it runs, and every sandbox would bring four new ones.)
 */
const STAND_INS = `
stand_in() {
  printf '%s\\n' "$*" >> "$STAND_IN_LOG"
  if [ "$*" = "\${STAND_IN_FAIL:-}" ]; then
    echo "stand-in: failing as asked: $*" >&2
    return 1
  fi
  case "$*" in
    "node -v") echo v22.0.0 ;;
  esac
  return 0
}
cargo() { stand_in cargo "$@"; }
npm() { stand_in npm "$@"; }
git() { stand_in git "$@"; }
node() { stand_in node "$@"; }
`;

function write(root: string, file: string, content: string): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** A directory laid out like the repository, in a state where every step passes. */
function sandbox(t: TestContext): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "tethra-ci-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, SCRIPT, readFileSync(SCRIPT, "utf8"));
  write(root, "stand-ins.sh", STAND_INS);
  write(root, "apps/ui/src/lib/ipc.ts", `import { invoke } from "@tauri-apps/api/core";\n`);
  write(root, "apps/ui/src/lib/ipc.mock.ts", `export const mock = true;\n`);
  write(root, "apps/ui/src/App.tsx", `import { ping } from "./lib/ipc";\n`);
  write(root, "apps/ui/dist/assets/index.css", `.flex{display:flex}\n`);
  mkdirSync(path.join(root, "apps/ui/node_modules"));
  return root;
}

interface Run {
  /** Exit code; -1 when the script did not end by itself. */
  status: number;
  /** What the script printed to standard output. */
  stdout: string;
  /** Standard output, then standard error: for failure messages. */
  output: string;
  /** The calls to cargo, npm, git and node, in order. */
  calls: string[];
}

let runCount = 0;

/** Run the sandbox's copy of the gate; `env` adds to a minimal environment. */
function gate(root: string, args: string[] = [], env: Record<string, string> = {}): Promise<Run> {
  const log = path.join(root, `calls-${runCount++}.log`);
  return new Promise((resolve) => {
    execFile(
      "bash",
      [path.join(root, SCRIPT), ...args],
      {
        // Not the sandbox: the script has to find the repository by itself.
        cwd: os.tmpdir(),
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          TMPDIR: os.tmpdir(),
          BASH_ENV: path.join(root, "stand-ins.sh"),
          STAND_IN_LOG: log,
          ...env,
        },
        encoding: "utf8",
        timeout: 60_000,
      },
      (error, stdout, stderr) => {
        const status = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
        resolve({ status, stdout, output: stdout + stderr, calls });
      },
    );
  });
}

/** Step names, in order, as `--list` prints them: the first word of each line. */
async function listedSteps(root: string): Promise<string[]> {
  const { status, stdout, output, calls } = await gate(root, ["--list"]);
  assert.equal(status, 0, output);
  assert.deepEqual(calls, [], "--list runs nothing");
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(/\s+/)[0]);
}

/** The steps a run started, from its `==> <step>: <what it checks>` lines. */
const startedSteps = (stdout: string): string[] =>
  [...stdout.matchAll(/^==> ([a-z0-9-]+): \S/gm)].map((match) => match[1]);

const lastLine = (text: string): string => text.trimEnd().split("\n").at(-1) ?? "";

// The gate is a bash script: it runs on macOS and on Linux.
const noBash = process.platform === "win32" && "scripts/ci-check.sh needs bash";

describe("scripts/ci-check.sh", { skip: noBash }, () => {
  test("the script is an executable file, as the pre-push hook and CI start it", () => {
    assert.notEqual(statSync(SCRIPT).mode & 0o111, 0);
  });

  test("--list prints every step on its own line: a name, then what the step checks", async (t) => {
    const root = sandbox(t);
    const { stdout } = await gate(root, ["--list"]);
    const lines = stdout.split("\n").filter(Boolean);
    assert.ok(lines.length >= 10, stdout);
    for (const line of lines) assert.match(line, /^[a-z][a-z0-9-]* {2,}\S.*$/);
    const names = await listedSteps(root);
    assert.equal(new Set(names).size, names.length, "step names are unique");
  });

  test("with no argument the gate runs every step, in the listed order", async (t) => {
    const root = sandbox(t);
    const steps = await listedSteps(root);
    const { status, stdout, output, calls } = await gate(root);
    assert.equal(status, 0, output);
    assert.deepEqual(startedSteps(stdout), steps);
    assert.match(lastLine(stdout), /^OK: local CI checks passed/);

    // What the checks are made of, without pinning every command line.
    for (const call of calls.filter((line) => line.startsWith("cargo ") && !line.startsWith("cargo fmt "))) {
      assert.match(call, / --locked( |$)/, "every cargo command that reads the lockfile refuses to rewrite it");
    }
    assert.ok(calls.includes("cargo fmt --all -- --check"));
    assert.ok(calls.includes("cargo clippy --workspace --all-targets --locked -- -D warnings"));
    assert.ok(calls.includes("npm run build --prefix apps/ui"));
    assert.ok(calls.includes("npm --prefix apps/ui test"));
    assert.ok(calls.includes("cargo test -p tethra --locked"));
    assert.ok(calls.includes("cargo test -p core --lib --bins --locked"));
    assert.ok(calls.includes("cargo test -p core --test ssh_integration --locked"));
    assert.equal(calls.includes("npm ci --prefix apps/ui"), false, "dependencies on disk are left alone");
  });

  test("the frontend build installs the dependencies first when there are none", async (t) => {
    const root = sandbox(t);
    rmSync(path.join(root, "apps/ui/node_modules"), { recursive: true });
    const { status, output, calls } = await gate(root, ["--step", "frontend-build"]);
    assert.equal(status, 0, output);
    assert.deepEqual(calls.slice(-2), ["npm ci --prefix apps/ui", "npm run build --prefix apps/ui"]);
  });

  test("--step runs the named steps only, in the order given", async (t) => {
    const root = sandbox(t);
    const [one, both, joined] = await Promise.all([
      gate(root, ["--step", "fmt"]),
      gate(root, ["--step", "ui-test", "--step", "fmt"]),
      gate(root, ["--step=fmt"]),
    ]);

    assert.equal(one.status, 0, one.output);
    assert.deepEqual(one.calls, ["cargo fmt --all -- --check"]);
    assert.deepEqual(startedSteps(one.stdout), ["fmt"]);
    assert.match(lastLine(one.stdout), /^OK: fmt passed/);

    assert.equal(both.status, 0, both.output);
    assert.deepEqual(both.calls, ["npm --prefix apps/ui test", "cargo fmt --all -- --check"]);
    assert.deepEqual(startedSteps(both.stdout), ["ui-test", "fmt"]);

    assert.deepEqual(joined.calls, one.calls);
  });

  test("a usage error runs nothing and exits 2", async (t) => {
    const root = sandbox(t);
    const cases: [string[], RegExp][] = [
      [["--step", "nope"], /unknown step "nope"/],
      [["--step", "fmt", "--step", "nope"], /unknown step "nope"/],
      [["--step"], /--step needs a step name/],
      [["--frobnicate"], /unknown argument "--frobnicate"/],
      [["fmt"], /unknown argument "fmt"/],
      [["--list", "--step", "fmt"], /--list cannot be combined/],
    ];
    const runs = await Promise.all(cases.map(([args]) => gate(root, args)));
    for (const [index, [args, message]] of cases.entries()) {
      const { status, stdout, output, calls } = runs[index];
      assert.equal(status, 2, `${args.join(" ")}: ${output}`);
      assert.match(output, message);
      assert.match(output, /usage: scripts\/ci-check\.sh/);
      assert.deepEqual(calls, [], `${args.join(" ")} ran nothing`);
      assert.equal(stdout, "", "the complaint goes to standard error");
    }
  });

  test("when any command of the gate fails, the gate stops there, names the step and exits 1", async (t) => {
    const root = sandbox(t);
    const steps = await listedSteps(root);
    const green = await gate(root);
    assert.equal(green.status, 0, green.output);
    assert.ok(green.calls.length >= 10);
    assert.equal(new Set(green.calls).size, green.calls.length, "each command of the gate is distinct");

    // One run of the whole gate per command, with that command failing. A step
    // made of several commands must fail on its first one too, not only on its
    // last: that is the case a shell loses most easily.
    const runs = await Promise.all(green.calls.map((call) => gate(root, [], { STAND_IN_FAIL: call })));
    for (const [index, call] of green.calls.entries()) {
      const { status, stdout, output, calls } = runs[index];
      assert.equal(status, 1, `the gate passed although "${call}" failed:\n${output}`);
      assert.deepEqual(calls, green.calls.slice(0, index + 1), `nothing runs after the failure of "${call}"`);
      const failed = startedSteps(stdout).at(-1);
      assert.ok(failed !== undefined && steps.includes(failed), output);
      assert.equal(lastLine(stdout), `FAIL: ${failed} (run it alone: scripts/ci-check.sh --step ${failed})`);
      assert.doesNotMatch(stdout, /^OK: /m);
    }
  });
});
