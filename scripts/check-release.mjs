#!/usr/bin/env node
// That nothing of the test harness is in what ships.
//
//   node scripts/check-release.mjs          the built frontend, apps/ui/dist
//   node scripts/check-release.mjs DIR      and the app that cargo wrote into
//                                           DIR, such as target/release
//   node scripts/check-release.mjs --harness DIR
//                                           that the app in DIR, a build with
//                                           the feature dev-profile, has all of
//                                           it: what is not found there would
//                                           not be found in a release either
//
// A development build runs whatever its driver sends it, and the build for
// tests leaves the keychain alone and hides its windows. Conditions at compile
// time keep both out of a release. This looks at the result: for text that the
// harness cannot do without.
//
// Exit code: 0 nothing found; 1 something found, or not all could be read.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = "apps/ui/dist";

const BRIDGE = "apps/ui/src/dev/bridge.ts";
const PROFILE = "apps/tauri/src-tauri/src/dev_profile.rs";
const WINDOWS = "crates/terminal-metal/src/dev_harness.rs";
/** Text, and the file of the harness that has it. */
const TRACES = [
  ["dev_bridge", BRIDGE],
  ["new Function", BRIDGE],
  ["/poll", BRIDGE],
  ["TETHRA_DEV_PROFILE_DIR", PROFILE],
  [".tethra-dev-profile", PROFILE],
  ["vault-password", PROFILE],
  ["_setWindowOcclusionDetectionEnabled", WINDOWS],
  ["takeSnapshotWithConfiguration", WINDOWS],
];

const problems = [];

const inFrontend = TRACES.filter(([, source]) => source === BRIDGE);
const inApp = TRACES.filter(([, source]) => source !== BRIDGE);

// A trace that the harness has no more would be found nowhere, whatever ships.
for (const [text, source] of TRACES) {
  const file = path.join(REPO, source);
  if (!existsSync(file) || !readFileSync(file, "utf8").includes(text)) {
    problems.push(`${source} has no ${JSON.stringify(text)}: this check would not notice it in a release`);
  }
}

function search(file, traces) {
  const content = readFileSync(path.resolve(REPO, file));
  for (const [text, source] of traces) {
    if (content.includes(text)) problems.push(`${file} has ${JSON.stringify(text)}, which is from ${source}`);
  }
}

const appIn = (directory) =>
  ["tethra", "tethra.exe"].map((name) => path.join(directory, name)).find((file) => existsSync(path.resolve(REPO, file)));

function finish(verdict) {
  for (const problem of problems) console.log(`FAIL: ${problem}`);
  if (problems.length === 0) console.log(`check-release: ${verdict}`);
  process.exit(problems.length === 0 ? 0 : 1);
}

const args = process.argv.slice(2);
if (args[0] === "--harness") {
  const app = args[1] !== undefined && appIn(args[1]);
  const content = app ? readFileSync(path.resolve(REPO, app)) : undefined;
  if (!content) problems.push(`no app in ${args[1]}`);
  for (const [text, source] of content ? inApp : []) {
    if (!content.includes(text)) problems.push(`${app} was built with ${source}, and ${JSON.stringify(text)} is not in it: this check is blind`);
  }
  finish(`the app in ${args[1]} has every trace of the test harness`);
}

const scripts = existsSync(path.join(REPO, DIST))
  ? readdirSync(path.join(REPO, DIST), { recursive: true, encoding: "utf8" }).filter((file) => /\.(html|js)$/.test(file))
  : [];
if (!scripts.some((file) => file.endsWith(".js"))) problems.push(`no script in ${DIST}: build the frontend first`);
for (const file of scripts) search(path.join(DIST, file), inFrontend);

const [directory] = args;
if (directory !== undefined) {
  const app = appIn(directory);
  if (app) search(app, inApp);
  else problems.push(`no app in ${directory}`);
}

finish(`nothing of the test harness in ${directory === undefined ? DIST : `${DIST} and in ${directory}`}`);
