// The contract of scripts/ci-check.sh, the local gate. The script itself runs
// here, inside a throwaway copy of the repository layout in which cargo, npm,
// git and node are stand-ins that record how they were called and fail on
// request. Nothing is compiled, so a run of the whole gate takes milliseconds.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

const SCRIPT = "scripts/ci-check.sh";

/**
 * cargo, npm, git and node inside a sandbox, as shell functions that bash
 * reads from $BASH_ENV before it runs the script. Each call is appended to
 * $STAND_IN_LOG as one line, and succeeds unless $STAND_IN_FAIL is that line.
 * `cargo tree` prints $STAND_IN_TREE, and `cargo test` that as many tests passed
 * as $STAND_IN_PASSED says; the others print nothing of interest.
 * (Functions, not programs on PATH: macOS takes about 70 ms to vet a program
 * file the first time it runs, and every sandbox would bring four new ones.)
 * A call made with $TETHRA_REQUIRE_SHELLS set says so at the end of its line.
 */
const STAND_INS = `
stand_in() {
  local call="$*"
  [ -z "\${TETHRA_REQUIRE_SHELLS:-}" ] || call="$call [TETHRA_REQUIRE_SHELLS=$TETHRA_REQUIRE_SHELLS]"
  printf '%s\\n' "$call" >> "$STAND_IN_LOG"
  if [ "$call" = "\${STAND_IN_FAIL:-}" ]; then
    echo "stand-in: failing as asked: $call" >&2
    return 1
  fi
  case "$*" in
    "node -v") echo v22.0.0 ;;
    "cargo tree "*) printf '%s' "\${STAND_IN_TREE:-}" ;;
    "cargo test "*) echo "test result: ok. \${STAND_IN_PASSED:-3} passed; 0 failed; 0 ignored; 0 measured; 5 filtered out" ;;
  esac
  return 0
}
cargo() { stand_in cargo "$@"; }
npm() { stand_in npm "$@"; }
# The real git when a test asks for it: what git reports is then the point.
git() { if [ -n "\${STAND_IN_REAL_GIT:-}" ]; then command git "$@"; else stand_in git "$@"; fi; }
node() { stand_in node "$@"; }
python3() { stand_in python3 "$@"; }
# The host is the one a test names in $STAND_IN_HOST, or else the real one.
uname() { if [ -n "\${STAND_IN_HOST:-}" ]; then echo "$STAND_IN_HOST"; else command uname "$@"; fi; }
`;

function write(root: string, file: string, content: string): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/**
 * A class that only tests name: one beside the code (styles.test.ts) and this
 * one. Tailwind is told to read neither folder, so a build that holds it has
 * read a test.
 */
const CLASS_ONLY_TESTS_NAME = "bg-[#c0ffee]";

/** The two tests that name it, one in each folder Tailwind may not read. */
const TESTS_NAMING_IT = ["apps/ui/src/__tests__/styles.test.ts", "apps/ui/tests/unit/ci-check.test.ts"];

/** A directory laid out like the repository, in a state where every step passes. */
function sandbox(t: TestContext): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "tethra-ci-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, SCRIPT, readFileSync(SCRIPT, "utf8"));
  write(root, "stand-ins.sh", STAND_INS);
  // A script that a step starts is a stand-in as well, and records its call.
  write(root, "scripts/qa-rig.sh", `#!/bin/bash\nstand_in scripts/qa-rig.sh "$@"\n`);
  chmodSync(path.join(root, "scripts/qa-rig.sh"), 0o755);
  write(root, "apps/ui/src/lib/ipc.ts", `import { invoke } from "@tauri-apps/api/core";\n`);
  write(root, "apps/ui/src/lib/ipc.mock.ts", `export const mock = true;\n`);
  write(root, "apps/ui/src/App.tsx", `import { ping } from "./lib/ipc";\n`);
  write(root, "apps/ui/dist/assets/index.css", `.flex{display:flex}\n`);
  for (const file of TESTS_NAMING_IT) write(root, file, `const CLASS = "${CLASS_ONLY_TESTS_NAME}";\n`);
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
    assert.ok(calls.includes("node scripts/replay.mjs check"));
    assert.ok(calls.includes("cargo run -q -p core --example scenario_events --locked -- --check apps/ui/tests/replay/scenarios"));
    assert.ok(calls.includes("node scripts/check-release.mjs"));
    assert.ok(calls.includes("cargo test -p core --test ssh_integration --locked"));
    assert.ok(calls.includes("cargo test -p tethra-sync-server --locked"));
    assert.ok(calls.includes("cargo test -p terminal-metal --locked"));
    // A shell that is not installed fails these, where `cargo test` alone
    // would skip the tests that need it and pass.
    assert.ok(calls.includes("cargo test -p tethra --locked [TETHRA_REQUIRE_SHELLS=1]"));
    assert.ok(calls.includes("cargo test -p core --lib --bins --features sync-http --locked [TETHRA_REQUIRE_SHELLS=1]"));
    assert.ok(calls.includes("cargo test -p core --test shell_local --locked [TETHRA_REQUIRE_SHELLS=1]"));
    assert.equal(calls.includes("npm ci --prefix apps/ui"), false, "dependencies on disk are left alone");
  });

  test("the gate runs the tests of every crate in the workspace that has some", async (t) => {
    const { calls } = await gate(sandbox(t));
    const list = /^members = \[([^\]]*)\]/m.exec(readFileSync("Cargo.toml", "utf8"))?.[1] ?? "";
    const members: string[] = list.match(/[^\s",]+/g) ?? [];
    assert.ok(members.includes("crates/core"), "the members of the workspace were read");
    const untested = members.filter((member) => {
      const hasTests = readdirSync(member, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".rs"))
        .some((file) => /^\s*#\[(tokio::)?test\b/m.test(readFileSync(path.join(member, file), "utf8")));
      const name = /^name = "(.+)"$/m.exec(readFileSync(path.join(member, "Cargo.toml"), "utf8"))?.[1];
      return hasTests && !calls.some((call) => call.startsWith("cargo test ") && call.split(" ").includes(name ?? ""));
    });
    assert.deepEqual(untested, []);
  });

  test("the gate runs the tests behind every feature of a crate in the workspace", async (t) => {
    // Off macOS the build for tests is not made, so this host is a Mac.
    const { calls } = await gate(sandbox(t), [], { STAND_IN_HOST: "Darwin" });
    const list = /^members = \[([^\]]*)\]/m.exec(readFileSync("Cargo.toml", "utf8"))?.[1] ?? "";
    const manifests = (list.match(/[^\s",]+/g) ?? []).map((member) => {
      const text = readFileSync(path.join(member, "Cargo.toml"), "utf8");
      const table = /^\[features\]\n((?:(?!\[).*\n)*)/m.exec(text)?.[1] ?? "";
      const features = new Map([...table.matchAll(/^([\w-]+) = \[(.*)\]$/gm)].map(([, feature, turnsOn]) => [feature, turnsOn]));
      // One that no source names has nothing behind it but a dependency.
      const sources = readdirSync(path.join(member, "src"), { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".rs"))
        .map((file) => readFileSync(path.join(member, "src", file), "utf8"))
        .join("\n");
      for (const feature of features.keys()) if (!sources.includes(`feature = "${feature}"`)) features.delete(feature);
      return { name: /^name = "(.+)"$/m.exec(text)?.[1] ?? "", features };
    });
    const all = manifests.flatMap(({ name, features }) => [...features.keys()].map((feature) => `${name}/${feature}`));
    assert.ok(all.includes("core/sync-http"), `the features were read: ${all.join(" ")}`);
    const tested = (crate: string, feature: string): boolean =>
      calls.some((call) => {
        const words = call.split(" ");
        const given = words[words.indexOf("--features") + 1]?.split(",") ?? [];
        return call.startsWith("cargo test ") && words.includes(crate) && words.includes("--features") && given.includes(feature);
      }) ||
      // Or another feature that is tested turns it on.
      manifests.some(({ name, features }) =>
        [...features].some(([other, turnsOn]) => turnsOn.includes(`"${crate}/${feature}"`) && tested(name, other)),
      );
    assert.deepEqual(all.filter((id) => !tested(...(id.split("/") as [string, string]))), []);
  });

  test("a step that picks its tests by name fails when no test has the name", async (t) => {
    const root = sandbox(t);
    for (const step of ["bindings", "dev-profile"]) {
      const none = await gate(root, ["--step", step], { STAND_IN_HOST: "Darwin", STAND_IN_PASSED: "0" });
      assert.equal(none.status, 1, `no test ran and ${step} passed:\n${none.output}`);
      assert.match(none.stdout, /^FAIL: no test ran\b/m);
      const some = await gate(root, ["--step", step], { STAND_IN_HOST: "Darwin" });
      assert.equal(some.status, 0, some.output);
    }
    // What a test that failed has said is not kept back.
    const command = "cargo test -p tethra --locked export_bindings";
    const red = await gate(root, ["--step", "bindings"], { STAND_IN_FAIL: command });
    assert.equal(red.status, 1, red.output);
    assert.doesNotMatch(red.stdout, /no test ran/);
  });

  test("the build for tests is checked on macOS, where it exists, and off it the step says that it was not", async (t) => {
    const root = sandbox(t);
    const [linux, mac] = await Promise.all([
      gate(root, ["--step", "dev-profile"], { STAND_IN_HOST: "Linux" }),
      gate(root, ["--step", "dev-profile"], { STAND_IN_HOST: "Darwin" }),
    ]);
    assert.equal(linux.status, 0, linux.output);
    assert.deepEqual(linux.calls, []);
    assert.match(linux.stdout, /^note: this host is not macOS\b.*\n.*macos-terminal job/m);
    assert.equal(mac.status, 0, mac.output);
    assert.deepEqual(mac.calls, [
      "cargo clippy -p tethra -p terminal-metal --features tethra/dev-profile --all-targets --locked -- -D warnings",
      "cargo test -p tethra --features dev-profile --locked dev_profile",
      "cargo test -p terminal-metal --features dev-harness --lib --locked dev_harness",
      "cargo build -p tethra --bin tethra --features dev-profile --locked",
      "node scripts/check-release.mjs --harness target/debug",
    ]);
  });

  test("the frontend build installs the dependencies first when there are none", async (t) => {
    const root = sandbox(t);
    rmSync(path.join(root, "apps/ui/node_modules"), { recursive: true });
    const { status, output, calls } = await gate(root, ["--step", "frontend-build"]);
    assert.equal(status, 0, output);
    assert.deepEqual(calls.slice(-2), ["npm ci --prefix apps/ui", "npm run build --prefix apps/ui"]);
  });

  test("the bindings step fails on a generated file that is changed, gone or was never committed", async (t) => {
    const root = sandbox(t);
    const generated = "apps/ui/src/lib/generated";
    // A real repository and the real git: the stand-in for cargo generates
    // nothing, so the folder is in whatever state the test leaves it.
    const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", STAND_IN_REAL_GIT: "1" };
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
        cwd: root,
        env: { PATH: "/usr/bin:/bin", HOME: root, ...env },
        stdio: "pipe",
      });
    write(root, `${generated}/HostDto.ts`, "export type HostDto = { id: string };\n");
    write(root, `${generated}/TabDto.ts`, "export type TabDto = { id: string };\n");
    git("init", "--quiet");
    git("add", generated);
    git("commit", "--quiet", "--message", "bindings");
    const bindings = () => gate(root, ["--step", "bindings"], env);

    const clean = await bindings();
    assert.equal(clean.status, 0, clean.output);

    write(root, `${generated}/HostDto.ts`, "export type HostDto = { id: string; label: string };\n");
    const changed = await bindings();
    assert.equal(changed.status, 1, changed.output);
    assert.match(changed.stdout, /^ M apps\/ui\/src\/lib\/generated\/HostDto\.ts$/m);
    assert.match(changed.stdout, /^\+export type HostDto = \{ id: string; label: string \};$/m, "the difference is shown");
    git("checkout", "--quiet", "--", generated);

    rmSync(path.join(root, generated, "TabDto.ts"));
    const gone = await bindings();
    assert.equal(gone.status, 1, gone.output);
    assert.match(gone.stdout, /^ D apps\/ui\/src\/lib\/generated\/TabDto\.ts$/m);
    git("checkout", "--quiet", "--", generated);

    // Nothing differs from the commit, so `git diff` alone would be content.
    write(root, `${generated}/PaneDto.ts`, "export type PaneDto = { id: string };\n");
    const neverCommitted = await bindings();
    assert.equal(neverCommitted.status, 1, neverCommitted.output);
    assert.match(neverCommitted.stdout, /^\?\? apps\/ui\/src\/lib\/generated\/PaneDto\.ts$/m);
    assert.match(lastLine(neverCommitted.stdout), /^FAIL: bindings /);
  });

  test("only ipc.ts may import @tauri-apps: not the mock, and not a file whose name starts like it", async (t) => {
    const offenders = ["apps/ui/src/components/Panel.tsx", "apps/ui/src/lib/ipc.mock.ts", "apps/ui/src/lib/ipc.tsx"];
    const runs = await Promise.all(
      offenders.map((file) => {
        const root = sandbox(t);
        write(root, file, `import { listen } from "@tauri-apps/api/event";\n`);
        return gate(root, ["--step", "ipc-confinement"]);
      }),
    );
    for (const [index, file] of offenders.entries()) {
      const { status, stdout, output } = runs[index];
      assert.equal(status, 1, `${file} imports @tauri-apps and the step passed:\n${output}`);
      assert.ok(stdout.includes(`\n${file}:1:import`), `the line is shown:\n${output}`);
      assert.match(lastLine(stdout), /^FAIL: ipc-confinement /);
    }
    const clean = await gate(sandbox(t), ["--step", "ipc-confinement"]);
    assert.equal(clean.status, 0, clean.output);
  });

  test("the import check reads every kind of module the frontend can hold, not only .ts and .tsx", async (t) => {
    // tsc compiles .mts and .cts as it compiles .ts, and Vite bundles the
    // JavaScript kinds: each of them can put a Tauri import into the app.
    const offenders = ["mts", "cts", "js", "jsx", "mjs", "cjs"].map((kind) => `apps/ui/src/lib/native.${kind}`);
    const runs = await Promise.all(
      offenders.map((file) => {
        const root = sandbox(t);
        write(root, file, `import { invoke } from "@tauri-apps/api/core";\n`);
        return gate(root, ["--step", "ipc-confinement"]);
      }),
    );
    for (const [index, file] of offenders.entries()) {
      const { status, stdout, output } = runs[index];
      assert.equal(status, 1, `${file} imports @tauri-apps and the step passed:\n${output}`);
      assert.ok(stdout.includes(`\n${file}:1:import`), `the line is shown:\n${output}`);
    }
  });

  test("the import check fails when it could not search, where it used to pass for having found nothing", async (t) => {
    const moved = sandbox(t);
    rmSync(path.join(moved, "apps/ui/src"), { recursive: true });
    const noSource = await gate(moved, ["--step", "ipc-confinement"]);
    assert.equal(noSource.status, 1, `nothing was searched and the step passed:\n${noSource.output}`);
    assert.match(noSource.stdout, /^FAIL: there is no apps\/ui\/src to search$/m);

    // A file the search is not allowed to open. Root may open any file, so
    // this half says nothing when the tests run as root.
    if (process.getuid?.() !== 0) {
      const locked = sandbox(t);
      const file = "apps/ui/src/components/Panel.tsx";
      write(locked, file, `import { listen } from "@tauri-apps/api/event";\n`);
      chmodSync(path.join(locked, file), 0o000);
      const unread = await gate(locked, ["--step", "ipc-confinement"]);
      assert.equal(unread.status, 1, `${file} was not read and the step passed:\n${unread.output}`);
      assert.match(unread.stdout, /^FAIL: could not read all of apps\/ui\/src\b/m);
    }
  });

  test("the stylesheet check tells a build without utility classes from no build at all", async (t) => {
    const bare = sandbox(t);
    write(bare, "apps/ui/dist/assets/index.css", ":root{color-scheme:dark}\n");
    const unbuilt = sandbox(t);
    rmSync(path.join(unbuilt, "apps/ui/dist"), { recursive: true });
    const [noUtilities, noBuild] = await Promise.all([
      gate(bare, ["--step", "tailwind"]),
      gate(unbuilt, ["--step", "tailwind"]),
    ]);
    assert.equal(noUtilities.status, 1, noUtilities.output);
    assert.match(noUtilities.stdout, /^FAIL: built CSS has no Tailwind utilities/m);
    // Run alone on a fresh checkout, the step has nothing to read yet: that
    // is not a fault of the Tailwind plugin, and the step must not say so.
    assert.equal(noBuild.status, 1, noBuild.output);
    assert.match(noBuild.stdout, /^FAIL: no stylesheet in apps\/ui\/dist\/assets: run the frontend-build step first$/m);
    assert.doesNotMatch(noBuild.output, /Tailwind plugin|No such file/);
  });

  test("a class that only a test names may not be in the stylesheet, and some test has to name it", async (t) => {
    const step = (root: string) => gate(root, ["--step", "css-no-tests"]);
    const clean = await step(sandbox(t));
    assert.equal(clean.status, 0, clean.output);

    // What Tailwind writes once it has read a test.
    const shipped = sandbox(t);
    write(shipped, "apps/ui/dist/assets/late.css", ".bg-\\[\\#c0ffee\\]{background-color:#c0ffee}\n");
    const found = await step(shipped);
    assert.equal(found.status, 1, `a test's class is in the stylesheet and the step passed:\n${found.output}`);
    assert.match(found.stdout, /^FAIL: a class that only a test names is in the built stylesheet\b.*@source not/m);

    const unbuilt = sandbox(t);
    rmSync(path.join(unbuilt, "apps/ui/dist"), { recursive: true });
    const noBuild = await step(unbuilt);
    assert.equal(noBuild.status, 1, noBuild.output);
    assert.match(noBuild.stdout, /^FAIL: no stylesheet in apps\/ui\/dist\/assets: run the frontend-build step first$/m);

    // With the class gone from one of the folders, the step could not fail
    // any more whatever Tailwind read there.
    for (const file of TESTS_NAMING_IT) {
      const blind = sandbox(t);
      write(blind, file, "// nothing\n");
      const run = await step(blind);
      assert.equal(run.status, 1, `no test beside ${file} names the class and the step passed:\n${run.output}`);
      assert.ok(run.stdout.includes(`FAIL: no test in ${path.dirname(file)} names `), run.output);
    }
  });

  test("core-no-tauri fails when the dependency tree of core lists tauri, wry or tao", async (t) => {
    const root = sandbox(t);
    const withTree = (...crates: string[]) =>
      gate(root, ["--step", "core-no-tauri"], {
        STAND_IN_TREE: ["core v0.5.1 (/repository/crates/core)", ...crates, ""].join("\n"),
      });
    const [clean, ...dirty] = await Promise.all([
      withTree("serde v1.0.228", "tokio v1.47.1"),
      withTree("serde v1.0.228", "tauri v2.11.5"),
      withTree("wry v0.55.1"),
      // How cargo writes a crate it has listed before.
      withTree("tokio v1.47.1", "tao v0.35.3 (*)"),
    ]);
    assert.equal(clean.status, 0, clean.output);
    for (const run of dirty) {
      assert.equal(run.status, 1, run.output);
      assert.match(run.stdout, /^FAIL: core depends on the Tauri stack$/m);
      assert.match(lastLine(run.stdout), /^FAIL: core-no-tauri /);
    }
  });

  test("off macOS the native terminal step says what it could not build or test", async (t) => {
    const root = sandbox(t);
    const [linux, mac] = await Promise.all([
      gate(root, ["--step", "test-metal"], { STAND_IN_HOST: "Linux" }),
      gate(root, ["--step", "test-metal"], { STAND_IN_HOST: "Darwin" }),
    ]);
    for (const run of [linux, mac]) {
      assert.equal(run.status, 0, run.output);
      assert.deepEqual(run.calls, ["cargo test -p terminal-metal --locked"]);
    }
    assert.match(linux.stdout, /^note: this host is not macOS\b.*\n.*\n.*macos-terminal job/m);
    assert.doesNotMatch(mac.stdout, /note:/);
  });

  test("the replay into the UI runs on macOS, where WebKit must run, and says so where it did not", async (t) => {
    const root = sandbox(t);
    const [linux, mac] = await Promise.all([
      gate(root, ["--step", "replay-ui"], { STAND_IN_HOST: "Linux" }),
      gate(root, ["--step", "replay-ui"], { STAND_IN_HOST: "Darwin" }),
    ]);
    assert.equal(linux.status, 0, linux.output);
    assert.deepEqual(linux.calls, [], "nothing is replayed off macOS");
    assert.match(linux.stdout, /^note: this host is not macOS\b.*\n.*\n.*macos-terminal job/m);
    assert.equal(mac.status, 0, mac.output);
    assert.deepEqual(mac.calls, ["node scripts/replay.mjs run --require webkit"]);
    assert.doesNotMatch(mac.stdout, /note:/);
    // A replay that fails, fails the step.
    const red = await gate(root, ["--step", "replay-ui"], {
      STAND_IN_HOST: "Darwin",
      STAND_IN_FAIL: "node scripts/replay.mjs run --require webkit",
    });
    assert.equal(red.status, 1, red.output);
    assert.match(lastLine(red.stdout), /^FAIL: replay-ui /);
  });

  test("the terminal tests on the Mac's own sshd run on macOS, and off it the step says that they did not", async (t) => {
    const root = sandbox(t);
    const [linux, mac] = await Promise.all([
      gate(root, ["--step", "rig-qa"], { STAND_IN_HOST: "Linux" }),
      gate(root, ["--step", "rig-qa"], { STAND_IN_HOST: "Darwin" }),
    ]);
    assert.equal(linux.status, 0, linux.output);
    assert.deepEqual(linux.calls, [], "no host is made off macOS");
    assert.match(linux.stdout, /^note: this host is not macOS\b.*\n.*\n.*macos-terminal job/m);
    assert.equal(mac.status, 0, mac.output);
    assert.deepEqual(mac.calls, ["scripts/qa-rig.sh"]);
    assert.doesNotMatch(mac.stdout, /note:/);
    // What fails there, fails the step.
    const red = await gate(root, ["--step", "rig-qa"], { STAND_IN_HOST: "Darwin", STAND_IN_FAIL: "scripts/qa-rig.sh" });
    assert.equal(red.status, 1, red.output);
    assert.match(lastLine(red.stdout), /^FAIL: rig-qa /);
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

// ------------------------------------------------------------ the workflow

const WORKFLOW = ".github/workflows/ci.yml";

interface Job {
  /** The steps of the gate that the job runs, in order. */
  steps: string[];
  /** The lines of the job, without comments. */
  lines: string[];
}

/**
 * The jobs of a workflow, by id. This reads lines, not YAML: it relies on the
 * shape the workflows here have, with job ids indented by two spaces under a
 * top-level `jobs:` and one gate step per `run`.
 */
function workflowJobs(text: string): Map<string, Job> {
  const jobs = new Map<string, Job>();
  let inJobs = false;
  let job: Job | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "");
    if (line.trim() === "") continue;
    if (/^\S/.test(line)) {
      inJobs = /^jobs:\s*$/.test(line);
      job = undefined;
      continue;
    }
    if (!inJobs) continue;
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (id) {
      job = { steps: [], lines: [] };
      jobs.set(id[1], job);
      continue;
    }
    if (!job) continue;
    job.lines.push(line);
    if (line.includes("ci-check.sh")) {
      const steps = [...line.matchAll(/--step[= ]([^\s"']+)/g)].map((match) => match[1]);
      job.steps.push(...(steps.length > 0 ? steps : ["(the whole gate at once)"]));
    }
  }
  return jobs;
}

/** A command that checks the code, written into the workflow instead of the gate. */
const CHECK_OUTSIDE_THE_GATE = /\bcargo\s+(fmt|clippy|check|build|test|tree|run)\b|\bnpm\b.*\s(run|test)\b/;

/**
 * Everything that keeps `text` from being a workflow that runs the gate whose
 * steps are `gateSteps`; empty when nothing does.
 */
function workflowProblems(text: string, gateSteps: string[]): string[] {
  const problems: string[] = [];
  const jobs = workflowJobs(text);
  for (const [id, job] of jobs) {
    if (job.steps.length === 0) continue;
    for (const step of job.steps) {
      if (!gateSteps.includes(step)) problems.push(`job ${id} runs ${step}, which is not a step of the gate`);
    }
    // A check that exists only here is a check nobody runs before pushing.
    for (const line of job.lines) {
      if (CHECK_OUTSIDE_THE_GATE.test(line)) {
        problems.push(`job ${id} runs "${line.trim()}" itself: make it a step of ${SCRIPT}`);
      }
    }
  }
  const all = jobs.get("check")?.steps ?? [];
  if (all.join(" ") !== gateSteps.join(" ")) {
    problems.push(
      `job check (lint-test) must run every step of the gate, in the order of the gate\n` +
        `  the gate: ${gateSteps.join(" ")}\n` +
        `  the job:  ${all.join(" ")}`,
    );
  }
  return problems;
}

describe(".github/workflows/release.yml", () => {
  test("a release is built without debug assertions, which would bring the test harness in, and can catch a panic", () => {
    // Cargo reads profiles from these two places; a crate's own are ignored.
    const settings = ["Cargo.toml", ".cargo/config.toml"].map((file) => (existsSync(file) ? readFileSync(file, "utf8") : "")).join("\n");
    assert.doesNotMatch(settings, /^\s*(?:profile\S*\.)?debug-assertions\s*=\s*true/m);
    assert.doesNotMatch(settings, /^\s*(?:profile\S*\.)?panic\s*=\s*"abort"/m);
    const release = readFileSync(".github/workflows/release.yml", "utf8");
    assert.doesNotMatch(release, /--debug\b|DEBUG_ASSERTIONS|dev-profile/);
  });

  test("the app that was built is searched for the test harness, before the release is made public", () => {
    const text = readFileSync(".github/workflows/release.yml", "utf8");
    const publish = workflowJobs(text).get("publish");
    assert.ok(publish, "release.yml has a job publish");
    const line = (pattern: RegExp) => publish.lines.findIndex((each) => pattern.test(each));
    const build = line(/uses: tauri-apps\/tauri-action@/);
    const check = line(/run: node scripts\/check-release\.mjs target\/\$\{\{ matrix\.rust_target \}\}\/release$/);
    assert.ok(build >= 0 && check > build, "the check comes after the build");
    assert.ok(workflowJobs(text).get("publish-release")?.lines.some((each) => /^\s+needs: publish$/.test(each)));
  });
});

describe(".github/workflows/ci.yml", { skip: noBash }, () => {
  test("a new push to a pull request cancels the older run, and a push to main or a tag does not", () => {
    const text = readFileSync(WORKFLOW, "utf8");
    const head = text.slice(0, text.indexOf("\njobs:"));
    assert.match(head, /^concurrency:/m);
    assert.match(head, /github\.workflow/);
    assert.match(head, /pull_request\.number/);
    assert.match(head, /github\.ref/);
    assert.match(head, /github\.sha/);
    assert.match(head, /cancel-in-progress:\s+\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
    assert.doesNotMatch(readFileSync(".github/workflows/release.yml", "utf8"), /^concurrency:/m);
  });

  test("the lint-test job runs every step of the gate, in order, and no check of its own", async (t) => {
    const steps = await listedSteps(sandbox(t));
    assert.deepEqual(workflowProblems(readFileSync(WORKFLOW, "utf8"), steps), []);
  });

  test("the lint-test job installs the shells that the gate does not let a machine skip", () => {
    const job = workflowJobs(readFileSync(WORKFLOW, "utf8")).get("check");
    assert.ok(job, "ci.yml has a job check");
    assert.ok(job.steps.includes("test-shells"));
    const installed = job.lines.join(" ").match(/apt-get install -y ([^:]*)/)?.[1].split(/[\s\\]+/) ?? [];
    // bash is part of the runner's system: its every `run` is bash.
    for (const shell of ["zsh", "tmux"]) assert.ok(installed.includes(shell), `${shell} is not in: ${installed.join(" ")}`);
  });

  test("macos-terminal and ios-core-check wait for a Mac only when that commit needs one", () => {
    const jobs = workflowJobs(readFileSync(WORKFLOW, "utf8"));
    const paths = jobs.get("native-paths");
    assert.ok(paths, "ci.yml has a job native-paths");
    const body = paths.lines.join("\n");
    assert.match(body, /refs\/heads\/main/);
    assert.match(body, /refs\/tags\/\*/);
    assert.match(body, /workflow_dispatch/);
    assert.match(body, /crates\/terminal-metal\//);
    assert.match(body, /crates\/core\//);
    for (const id of ["macos-terminal", "ios-portability"]) {
      const job = jobs.get(id);
      assert.ok(job, id);
      assert.ok(
        job.lines.some((line) => line.includes("needs.native-paths.outputs")),
        `${id} is not gated on native-paths`,
      );
    }
  });

  test("the macos-terminal job runs, on macOS, the steps that reach code only macOS compiles", () => {
    const job = workflowJobs(readFileSync(WORKFLOW, "utf8")).get("macos-terminal");
    assert.ok(job, "ci.yml has a job macos-terminal");
    assert.ok(job.lines.some((line) => /^\s+runs-on:\s+macos-/.test(line)));
    // clippy compiles every macOS-only module; the test steps run the tests
    // in them: the renderer's, those of the app crate that drives it, and
    // those of local terminals. The replay needs WebKit and the rig the Mac's
    // sshd: off macOS the steps of both only print a note.
    const steps = [
      "clippy",
      "test-metal",
      "test-tethra",
      "test-platform",
      "dev-profile",
      "replay-ui",
      "rig-qa",
    ];
    assert.deepEqual(job.steps, steps);
    // A hosted Mac has no tmux, and the rig starts nothing without one.
    assert.ok(job.lines.some((line) => /^\s+run: brew install tmux$/.test(line)));
    // It builds the mock UI, so the job installs the frontend's packages.
    assert.ok(job.lines.some((line) => /^\s+run: npm ci --prefix apps\/ui$/.test(line)));
  });

  test("the windows-build job builds the desktop app and tests the crates that build on Windows", () => {
    const job = workflowJobs(readFileSync(WORKFLOW, "utf8")).get("windows-build");
    assert.ok(job, "ci.yml has a job windows-build");
    assert.ok(job.lines.some((line) => /^\s+runs-on:\s+windows-latest\s*$/.test(line)));
    const text = job.lines.join("\n");
    assert.match(text, /cargo build -p tethra --target x86_64-pc-windows-msvc --locked/);
    for (const crate of ["core", "platform", "platform-desktop", "platform-ios", "tethra-sync-server", "tethra-update-service", "terminal-metal", "tethra"]) {
      assert.match(text, new RegExp(`cargo test -p ${crate} .*--target x86_64-pc-windows-msvc --locked`));
    }
    // A build, not a release: no installer, no signature, no update manifest.
    assert.doesNotMatch(text, /tauri-action|signtool|latest\.json|Authenticode/);
    assert.equal(job.steps.length, 0);
  });

  test("the terminal-qa job runs the Docker gate with the script a person runs", () => {
    const job = workflowJobs(readFileSync(WORKFLOW, "utf8")).get("terminal-qa");
    assert.ok(job, "ci.yml has a job terminal-qa");
    assert.ok(job.lines.some((line) => /^\s+- run: scripts\/qa-terminal\.sh$/.test(line)));
    assert.equal(existsSync("scripts/qa-terminal.sh"), true);
  });

  test("this suite notices a step that CI lost, moved or made up, and a check written into CI alone", () => {
    const steps = ["fmt", "clippy", "ui-test"];
    const workflow = [
      "name: CI",
      "jobs:",
      "  check:",
      "    name: lint-test",
      "    steps:",
      "      - uses: actions/setup-node@v4",
      "        with:",
      "          cache: npm",
      "      - run: npm ci --prefix apps/ui",
      "      - run: scripts/ci-check.sh --step fmt",
      "      - run: scripts/ci-check.sh --step clippy  # the slow one",
      "      - run: scripts/ci-check.sh --step ui-test",
      "  other:",
      "    steps:",
      "      - run: cargo check -p core --target aarch64-apple-ios --locked",
      "",
    ].join("\n");
    const problems = (change: (text: string) => string) => workflowProblems(change(workflow), steps);
    assert.deepEqual(workflowProblems(workflow, steps), []);

    const lost = problems((text) => text.replace("      - run: scripts/ci-check.sh --step clippy  # the slow one\n", ""));
    assert.equal(lost.length, 1);
    assert.match(lost[0], /must run every step of the gate[^]*the job: {2}fmt ui-test$/);

    const commentedOut = problems((text) => text.replace("      - run: scripts/ci-check.sh --step fmt", "      # - run: scripts/ci-check.sh --step fmt"));
    assert.match(commentedOut.join("\n"), /the job: {2}clippy ui-test$/);

    const moved = problems((text) => text.replace("--step fmt", "--step TMP").replace("--step ui-test", "--step fmt").replace("--step TMP", "--step ui-test"));
    assert.match(moved.join("\n"), /the job: {2}ui-test clippy fmt$/);

    const madeUp = problems((text) => text.replace("--step ui-test", "--step ui-test\n      - run: scripts/ci-check.sh --step lint"));
    assert.ok(madeUp.includes("job check runs lint, which is not a step of the gate"), madeUp.join("\n"));

    const atOnce = problems((text) => text.replace("scripts/ci-check.sh --step fmt", "scripts/ci-check.sh"));
    assert.ok(atOnce.includes("job check runs (the whole gate at once), which is not a step of the gate"));

    const alone = problems((text) => text.replace("--step ui-test", "--step ui-test\n      - run: cargo test -p core --locked"));
    assert.deepEqual(alone, [`job check runs "- run: cargo test -p core --locked" itself: make it a step of ${SCRIPT}`]);

    const aloneToo = problems((text) => text.replace("--step ui-test", "--step ui-test\n      - run: npm --prefix apps/ui test"));
    assert.equal(aloneToo.length, 1);
    assert.match(aloneToo[0], /npm --prefix apps\/ui test/);
  });
});
