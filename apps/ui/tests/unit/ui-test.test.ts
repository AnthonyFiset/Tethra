// The contract of scripts/ui-test.mjs as a command: its exit code and its
// report agree, whatever happens to the report on the way. (What it gives to a
// test is pinned in harness.test.ts.) The script runs here in a throwaway
// repository whose only test file is the one that a test writes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, holds: () => boolean, limit: number): Promise<void> {
  for (const end = Date.now() + limit; !holds(); await pause(10)) {
    if (Date.now() > end) assert.fail(`waited ${limit} ms for ${what}`);
  }
}

/** A repository with the runner, its stubs and this one test file. */
function repository(t: TestContext, testFile: string): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tethra-ui-test-of-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "apps/ui/src"), { recursive: true });
  mkdirSync(path.join(root, "apps/ui/tests/unit"), { recursive: true });
  cpSync("scripts/ui-test.mjs", path.join(root, "scripts/ui-test.mjs"));
  cpSync("apps/ui/tests/stubs", path.join(root, "apps/ui/tests/stubs"), { recursive: true });
  symlinkSync(path.resolve("apps/ui/node_modules"), path.join(root, "apps/ui/node_modules"));
  writeFileSync(path.join(root, "apps/ui/tests/tsconfig.json"), "{}");
  writeFileSync(path.join(root, "apps/ui/tests/unit/only.test.ts"), testFile);
  return root;
}

function start(t: TestContext, root: string, env: Record<string, string> = {}) {
  const inherited = { ...process.env };
  // Node refuses to run tests from a test that does not hide that it is one.
  delete inherited.NODE_TEST_CONTEXT;
  // Set when this test itself runs in a terminal: the report is read here.
  delete inherited.FORCE_COLOR;
  const child = spawn(process.execPath, [path.join(root, "scripts/ui-test.mjs")], {
    env: { ...inherited, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  const said = { out: "", err: "" };
  child.stdout.on("data", (chunk) => (said.out += chunk));
  child.stderr.on("data", (chunk) => (said.err += chunk));
  const ended = new Promise<typeof said & { code: number | null }>((resolve) =>
    child.on("close", (code) => resolve({ ...said, code })),
  );
  return { child, ended };
}

const TESTS = `import assert from "node:assert/strict";\nimport { test } from "node:test";\n`;

test("the exit code says whether all passed, and the report names the one that did not", async (t) => {
  const passing = repository(t, `${TESTS}test("a thing that works", () => {});\n`);
  const failing = repository(t, `${TESTS}test("a thing that is broken", () => assert.equal(1, 2));\n`);
  const [green, red] = await Promise.all([start(t, passing).ended, start(t, failing).ended]);
  assert.equal(green.code, 0, green.err);
  assert.match(green.out, /^ℹ pass 1$/m);
  assert.equal(red.code, 1, red.err);
  assert.match(red.out, /^✖ a thing that is broken/m);
  assert.match(red.out, /^ℹ fail 1$/m);
  for (const { err } of [green, red]) assert.doesNotMatch(err, /breaks off/);
});

test("a long report arrives whole when its reader gets no time for a while", async (t) => {
  // On a busy machine the runner can be late to read what the tests print. A
  // pipe holds 64 KiB of it. Here it is late on purpose: it is stopped while
  // the tests print several times that.
  const root = repository(
    t,
    `${TESTS}import { existsSync, writeFileSync } from "node:fs";
test("the reader stops", async () => {
  writeFileSync("running", "");
  while (!existsSync("stopped")) await new Promise((resolve) => setTimeout(resolve, 10));
});
for (let n = 1; n <= 1500; n++) test(\`number \${n} of a long report \${"-".repeat(100)}\`, () => {});
test("the last one", () => writeFileSync("done", ""));
`,
  );
  const { child, ended } = start(t, root);
  await until("the tests to run", () => existsSync(path.join(root, "running")), 20_000);
  child.kill("SIGSTOP");
  writeFileSync(path.join(root, "stopped"), "");
  // The tests are over now, or they wait for the reader.
  for (const end = Date.now() + 1500; Date.now() < end && !existsSync(path.join(root, "done")); ) await pause(25);
  await pause(400);
  child.kill("SIGCONT");

  const { code, out, err } = await ended;
  assert.equal(code, 0, err);
  assert.equal(out.match(/^✔ number \d+ of a long report/gm)?.length, 1500);
  assert.match(out, /^ℹ tests 1502$/m);
});

test("a report without its end fails the run, even if every test passed", async (t) => {
  const root = repository(t, `${TESTS}test("a thing that works", () => {});\n`);
  // The process that runs the tests ends with "all passed" in the middle of
  // its report. It is the one that Node was given --test.
  const cut = path.join(root, "cut.cjs");
  writeFileSync(
    cut,
    `const { stdout } = process;
const { write } = stdout;
if (process.execArgv.includes("--test"))
  stdout.write = (chunk, ...rest) => {
    if (String(chunk).includes("ℹ tests")) process.exit(0);
    return write.call(stdout, chunk, ...rest);
  };
`,
  );
  const { code, out, err } = await start(t, root, { NODE_OPTIONS: `--require ${cut}` }).ended;
  assert.match(out, /^✔ a thing that works/m);
  assert.doesNotMatch(out, /^ℹ duration_ms/m);
  assert.equal(code, 1, "the report was cut short, and the run passed");
  assert.match(err, /^ui-test: the report above breaks off before its summary/m);
});
