// scripts/check-release.mjs, the last look at what ships. A copy of it runs in
// a throwaway directory, with a frontend and an app that are a few words long.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const HARNESS = [
  "apps/ui/src/dev/bridge.ts",
  "apps/tauri/src-tauri/src/dev_profile.rs",
  "crates/terminal-metal/src/dev_harness.rs",
];

function repository(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tethra-check-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of ["scripts/check-release.mjs", ...HARNESS]) cpSync(file, path.join(root, file));
  const write = (file: string, content: string | Buffer) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write("apps/ui/dist/index.html", "<!doctype html>");
  write("apps/ui/dist/assets/index.js", "console.log('a release')");
  const program = (text: string) => Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0]), Buffer.from(text), Buffer.from([0, 0xff])]);
  write("target/release/tethra", program("a release"));
  const check = (...args: string[]) => {
    const { status, stdout } = spawnSync(process.execPath, [path.join(root, "scripts/check-release.mjs"), ...args], {
      cwd: os.tmpdir(),
      encoding: "utf8",
    });
    return { status, stdout };
  };
  return { root, write, program, check };
}

test("a release with nothing of the test harness passes", (t) => {
  const { check, write, program } = repository(t);
  assert.deepEqual(check().status, 0, check().stdout);
  assert.deepEqual(check("target/release").status, 0, check("target/release").stdout);
  write("target/windows/tethra.exe", program("a release"));
  assert.equal(check("target/windows").status, 0);
});

test("the bridge in a script that ships is found, and the test profile in the app", (t) => {
  const { check, write, program } = repository(t);
  write("apps/ui/dist/assets/late.js", 'const f=new Function("dev",code)');
  const frontend = check();
  assert.equal(frontend.status, 1, frontend.stdout);
  assert.match(frontend.stdout, /^FAIL: apps\/ui\/dist\/assets\/late\.js has "new Function"/m);

  const { check: checkApp, write: writeApp } = repository(t);
  writeApp("target/release/tethra", program("TETHRA_DEV_PROFILE_DIR"));
  const app = checkApp("target/release");
  assert.equal(app.status, 1, app.stdout);
  assert.match(app.stdout, /^FAIL: target\/release\/tethra has "TETHRA_DEV_PROFILE_DIR"/m);
});

test("the build for tests has to have every trace, or the search is blind", (t) => {
  const { check, write, program } = repository(t);
  const traces = [
    "TETHRA_DEV_PROFILE_DIR",
    ".tethra-dev-profile",
    "vault-password",
    "_setWindowOcclusionDetectionEnabled",
    "takeSnapshotWithConfiguration",
  ];
  write("target/debug/tethra", program(traces.join("\0")));
  assert.equal(check("--harness", "target/debug").status, 0, check("--harness", "target/debug").stdout);
  for (const missing of traces) {
    write("target/debug/tethra", program(traces.filter((text) => text !== missing).join("\0")));
    const { status, stdout } = check("--harness", "target/debug");
    assert.equal(status, 1, stdout);
    assert.ok(stdout.includes(`"${missing}" is not in it`), stdout);
  }
  assert.equal(check("--harness", "target/nowhere").status, 1);
  assert.equal(check("--harness").status, 1);
});

test("what could not be looked at does not pass", (t) => {
  const { root, check, write } = repository(t);
  assert.match(check("target/debug").stdout, /^FAIL: no app in target\/debug$/m);
  assert.equal(check("target/debug").status, 1);

  // The harness was rewritten, and what this looks for is not in it any more.
  write(HARNESS[0], "export const nothing = true;");
  assert.equal(check().status, 1);
  assert.match(check().stdout, /^FAIL: apps\/ui\/src\/dev\/bridge\.ts has no "new Function"/m);
  cpSync(HARNESS[0], path.join(root, HARNESS[0]));

  rmSync(path.join(root, "apps/ui/dist"), { recursive: true });
  assert.equal(check().status, 1);
  assert.match(check().stdout, /^FAIL: no script in apps\/ui\/dist: build the frontend first$/m);
});
