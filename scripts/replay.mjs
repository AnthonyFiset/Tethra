#!/usr/bin/env node
// Replay harness: what a real shell wrote, replayed into the real UI.
//
//   node scripts/replay.mjs list
//       the scenarios, what they cover and what is expected of them
//   node scripts/replay.mjs capture <name>... | --all
//       record each scenario's recipe from a real shell, scrub the recording
//       and write the scenario file (the one command for a re-capture)
//   node scripts/replay.mjs scrub <file>...
//       scrub and stamp scenario files whose bytes were not recorded here
//   node scripts/replay.mjs events
//       write each scenario's event list from the production parser
//   node scripts/replay.mjs check [--strict-stale] [--root DIR]
//       the gate: every committed scenario and fixture is well-formed, stamped
//       and clean. Recordings made with other shell hooks than the source
//       holds now are named; with --strict-stale that fails the check.
//   node scripts/replay.mjs show <name>
//       the decoded recording, for reading before a commit
//   node scripts/replay.mjs run [--engine webkit|chrome|all] [--require ENGINE]
//                               [--url URL | --dev] [--port N] [--out DIR]
//                               [--root DIR] [name...]
//       replay into the UI in real browser engines; exit 1 on any failure.
//       Without --url it builds the mock bundle and serves it on 127.0.0.1
//       (--dev: the dev server instead) and stops that server afterwards.
//       An engine that is not installed is SKIPPED; --require makes that a
//       failure for the engine named (or "all").
//
// --root DIR reads scenarios/ and fixtures/ under DIR instead of
// apps/ui/tests/replay. Scenario files are documented in
// scripts/replay/scenario.mjs.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  FIXTURE_DIR,
  FORMAT,
  PROMPT_READY,
  REPO,
  SCENARIO_DIR,
  TEST_MARK_KEY,
  TEST_OP_TOKEN,
  expandRecipe,
  filesUnder,
  hooksId,
  isRecorded,
  listScenarioFiles,
  notRecorded,
  placeBlocks,
  readScenario,
  recordedDigest,
  replayDirs,
  stepBytes,
  workDir,
  writeScenario,
} from "./replay/scenario.mjs";
import {
  describeLeak,
  findLeaksInStream,
  machineIdentity,
  replacementsFor,
  scrubBytes,
} from "./replay/scrub.mjs";
import { CHECK_NAMES, screenItemProblem } from "./replay/checks.mjs";

const SCRUB_VERSION = 1;

function fail(message) {
  console.error(`replay: ${message}`);
  process.exit(2);
}

function run(program, args, options = {}) {
  const done = spawnSync(program, args, { cwd: REPO, encoding: "utf8", maxBuffer: 256 << 20, ...options });
  if (done.error) throw new Error(`${program}: ${done.error.message}`);
  return done;
}

/** Runs one of the core crate's examples and returns what it printed. */
function coreExample(name, args) {
  const done = run("cargo", ["run", "-q", "-p", "core", "--example", name, "--locked", "--", ...args], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (done.status !== 0) throw new Error(`cargo run --example ${name} ${args.join(" ")} exited ${done.status}`);
  return done.stdout;
}

function scenarioFile(name) {
  return path.join(SCENARIO_DIR, `${name}.json`);
}

function selectScenarios(names) {
  const files = listScenarioFiles();
  if (names.length === 0) return files;
  return names.map((name) => {
    const file = scenarioFile(name.replace(/\.json$/, ""));
    if (!files.includes(file)) fail(`no scenario named ${name}`);
    return file;
  });
}

// ---------------------------------------------------------------- list

function commandList() {
  const files = listScenarioFiles();
  if (files.length === 0) fail(`no scenarios in ${path.relative(REPO, SCENARIO_DIR)}`);
  for (const file of files) {
    const scenario = readScenario(file);
    const how = scenario.recipe ? `${scenario.shell} ${scenario.via}` : "fixed bytes";
    console.log(
      `${scenario.name.padEnd(34)} ${how.padEnd(12)} ${scenario.expect.status.padEnd(26)} ${(scenario.covers ?? []).join(", ")}`,
    );
  }
}

// ---------------------------------------------------------------- scrub

/**
 * The only way bytes get into a scenario file: replace what names the
 * recording machine, refuse what is on the leak list, stamp the result.
 */
function scrubInto(scenario, outs, identity) {
  const replacements = replacementsFor(identity);
  const counts = {};
  scenario.steps = scenario.steps.map((step, index) => ({
    ...step,
    out: scrubBytes(outs[index], replacements, counts).toString("base64"),
    ...(step.kept && {
      kept: { ...step.kept, text: scrubBytes(Buffer.from(step.kept.text, "base64"), replacements, counts).toString("base64") },
    }),
  }));
  const leaks = scenarioLeaks(scenario, identity);
  if (leaks.length > 0) {
    throw new Error(
      `${scenario.name}: the recording is not clean after the scrub and was not written:\n  ${leaks.join("\n  ")}`,
    );
  }
  scenario.scrub = { version: SCRUB_VERSION, digest: recordedDigest(scenario.steps) };
  return counts;
}

/** Leaks in everything a scenario file holds: bytes written, bytes sent, and its own text. */
function scenarioLeaks(scenario, identity) {
  const options = { markKey: scenario.markKey ?? null, identity };
  const found = [];
  const written = Buffer.concat(stepBytes(scenario));
  for (const leak of findLeaksInStream(written, options)) found.push(`output: ${describeLeak(leak)}`);
  for (const { kept } of scenario.steps) {
    const leaks = kept ? findLeaksInStream(Buffer.from(kept.text, "base64"), options) : [];
    for (const leak of leaks) found.push(`kept rows: ${describeLeak(leak)}`);
  }
  const sent = Buffer.concat(scenario.steps.map((step) => Buffer.from(step.sent ?? "", "base64")));
  for (const leak of findLeaksInStream(sent, options)) found.push(`input: ${describeLeak(leak)}`);
  const rest = { ...scenario, steps: scenario.steps.map(({ out: _out, sent: _sent, kept: _kept, ...other }) => other) };
  for (const leak of findLeaksInStream(Buffer.from(JSON.stringify(rest), "utf8"), options)) {
    found.push(`file text: ${describeLeak(leak)}`);
  }
  return found;
}

function commandScrub(files) {
  if (files.length === 0) fail("scrub needs scenario files");
  const identity = machineIdentity();
  for (const file of files) {
    const scenario = readScenario(file);
    if (!isRecorded(scenario)) throw new Error(notRecorded(path.basename(file, ".json")));
    // Bytes from elsewhere carry no mark key of the rig unless the file says so.
    scenario.markKey ??= null;
    const counts = scrubInto(scenario, stepBytes(scenario), identity);
    writeScenario(file, scenario);
    console.log(`scrubbed ${scenario.name}: ${describeCounts(counts)}`);
  }
  writeEvents(files);
}

function describeCounts(counts) {
  const parts = Object.entries(counts).map(([what, count]) => `${count} x ${what}`);
  return parts.length > 0 ? `replaced ${parts.join(", ")}` : "nothing to replace";
}

// ---------------------------------------------------------------- events

function writeEvents(files) {
  const printed = coreExample("scenario_events", files);
  const byName = new Map();
  for (const line of printed.split("\n")) {
    if (!line.trim()) continue;
    const item = JSON.parse(line);
    byName.set(item.name, item.events);
  }
  for (const file of files) {
    const scenario = readScenario(file);
    if (!byName.has(scenario.name)) throw new Error(`the parser printed nothing for ${scenario.name}`);
    scenario.events = byName.get(scenario.name);
    writeScenario(file, scenario);
  }
}

// ---------------------------------------------------------------- capture

function commandCapture(args) {
  const all = args.includes("--all");
  // Recording writes over what is there: not on a misread command line.
  const unknown = args.find((arg) => arg.startsWith("-") && arg !== "--all");
  if (unknown) fail(`capture: unknown option ${unknown}`);
  const names = args.filter((arg) => arg !== "--all");
  if (!all && names.length === 0) fail("capture needs scenario names or --all");
  let failed = 0;
  const asked = selectScenarios(all ? [] : names).filter((file) => {
    const name = path.basename(file, ".json");
    if (readScenario(file).recipe) return true;
    console.log(`skipped ${name}: fixed bytes, no recipe to record`);
    return false;
  });
  // What a person wrote is checked before a shell is started for it.
  const files = asked.filter((file) => {
    const name = path.basename(file, ".json");
    const problems = headProblems(readScenario(file), name, FIXTURE_DIR);
    if (problems.length === 0) return true;
    console.error(`FAIL ${name}\n  ${problems.join("\n  ")}`);
    failed += 1;
    return false;
  });
  if (files.length > 0) failed += record(files);
  if (failed > 0) {
    console.error(`replay: ${failed} of ${asked.length} scenarios were not recorded`);
    process.exit(1);
  }
}

/** Records each of these scenarios again. Returns how many could not be recorded. */
function record(files) {
  const work = workDir();
  const rawDir = path.join(work, "raw");
  const jobDir = path.join(work, "jobs");
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(jobDir, { recursive: true });

  // capture.py puts the directory of a recording's start-up files in the
  // place of this word.
  const startUpDir = "@START_UP@";
  const local = {
    zsh: JSON.parse(coreExample("dump_shell_integration", ["local-zsh", startUpDir])),
    bash: JSON.parse(coreExample("dump_shell_integration", ["local-bash", startUpDir])),
  };
  const secret = ["--secret", TEST_MARK_KEY + TEST_OP_TOKEN];
  const wrappers = {
    ssh: coreExample("dump_shell_integration", ["ssh-default", ...secret]),
    tmux: coreExample("dump_shell_integration", ["ssh-persistent", "replay", ...secret]),
  };
  const integration = hooksId();

  // tmux needs a short private directory for its socket.
  let tmuxTmp = process.env.TETHRA_REPLAY_TMUX_TMPDIR;
  let madeTmuxTmp = null;
  if (!tmuxTmp) {
    madeTmuxTmp = mkdtempSync(path.join(os.tmpdir(), "tr-"));
    tmuxTmp = madeTmuxTmp;
  }
  // The homes of the recorded shells stand outside this checkout: the hook
  // reports the repository a directory is in, and would report this one.
  // Its real path: bash shortens a directory to a tilde only under that one.
  const rigs = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tr-home-")));
  const python = process.env.PYTHON || "python3";
  let failed = 0;
  try {
    for (const file of files) {
      const scenario = readScenario(file);
      const steps = expandRecipe(scenario.recipe);
      const rigDir = path.join(rigs, scenario.name);
      const job = {
        name: scenario.name,
        shell: scenario.shell,
        via: scenario.via,
        cols: scenario.cols,
        rows: scenario.rows,
        env: scenario.env ?? {},
        fixtureDir: path.join(FIXTURE_DIR, scenario.fixture),
        rigDir,
        local: local[scenario.shell],
        wrapper: scenario.via === "tmux" ? wrappers.tmux : wrappers.ssh,
        tmux: { tmpdir: tmuxTmp, socket: process.env.TETHRA_REPLAY_TMUX_SOCKET || "tethra-replay" },
        // On a host the key is in the command, as the app puts it there.
        markKeyEnv: scenario.via === "direct" ? TEST_MARK_KEY + TEST_OP_TOKEN : null,
        startup: { until: PROMPT_READY, quiet: 300, max: 15000 },
        steps: steps.map(({ label, sent, wait, resize, reattach, asked, kept }) => ({ label, sent, wait, resize, reattach, asked, kept })),
      };
      const jobFile = path.join(jobDir, `${scenario.name}.json`);
      const rawFile = path.join(rawDir, `${scenario.name}.json`);
      writeFileSync(jobFile, JSON.stringify(job));
      const done = run(python, [path.join(REPO, "scripts", "replay", "capture.py"), jobFile, rawFile], {
        stdio: ["ignore", "inherit", "inherit"],
      });
      if (done.status !== 0) {
        failed += 1;
        continue;
      }
      const raw = JSON.parse(readFileSync(rawFile, "utf8"));
      const outs = raw.outs.map((out) => Buffer.from(out, "base64"));
      scenario.markKey = TEST_MARK_KEY;
      scenario.captured = { ...raw.versions, integration };
      scenario.steps = [
        { label: "startup", key: null, sent: "", wait: job.startup, box: "", snap: null, action: null },
        ...steps.map((step, index) => (step.kept ? { ...step, kept: raw.kept[index + 1] } : step)),
      ];
      const identity = { ...raw.private, privateDirs: [tmuxTmp] };
      try {
        const counts = scrubInto(scenario, outs, identity);
        writeScenario(file, scenario);
        console.log(`  scrub: ${describeCounts(counts)}`);
      } catch (error) {
        console.error(error.message);
        failed += 1;
        continue;
      }
      // What was recorded before the scrub names this machine: it goes once
      // the scrubbed scenario is written, and stays only after a failure.
      rmSync(rawFile, { force: true });
      rmSync(jobFile, { force: true });
      rmSync(rigDir, { recursive: true, force: true });
    }
  } finally {
    if (madeTmuxTmp) rmSync(madeTmuxTmp, { recursive: true, force: true });
    rmSync(rigs, { recursive: true, force: true });
  }
  const written = files.filter((file) => readScenario(file).scrub);
  if (written.length > 0) writeEvents(written);
  return failed;
}

// ---------------------------------------------------------------- check

const isBase64 = (text) => typeof text === "string" && Buffer.from(text, "base64").toString("base64") === text;

// What a recorded step holds. "sent" and "out" are decoded and read for private
// data; bytes in a field this gate has not heard of would go unread.
const STEP_FIELDS = new Set(["label", "key", "sent", "local", "wait", "box", "snap", "action", "out", "paste", "asks", "resize", "reattach", "asked", "flood", "kept"]);

// What a scenario holds around its steps (scripts/replay/scenario.mjs says what
// each field is for). A mistyped one would be skipped without a word, and
// nobody would know that what it expects is not judged.
const FIELDS = new Set([
  ...["format", "name", "covers", "shell", "via", "fixture", "cols", "rows", "env", "recipe", "expect"],
  ...["markKey", "captured", "scrub", "events", "steps"],
]);
const EXPECT_FIELDS = new Set(["status", "fails", "model", "commands", "exits", "blocks", "checks", "screen"]);

const STATUS = /^(required|known-defect:[A-Za-z0-9._-]+)$/;

/** What is wrong with the part of a scenario that a person writes. */
function headProblems(scenario, base, fixtures) {
  const problems = [];
  for (const field of Object.keys(scenario)) {
    if (!FIELDS.has(field)) problems.push(`unknown field ${JSON.stringify(field)}: nothing reads it`);
  }
  for (const field of Object.keys(scenario.expect ?? {})) {
    if (!EXPECT_FIELDS.has(field)) problems.push(`unknown field "expect.${field}": nothing judges it; known are ${[...EXPECT_FIELDS].join(", ")}`);
  }
  if (scenario.format !== FORMAT) problems.push(`"format" is ${scenario.format}, expected ${FORMAT}`);
  if (scenario.name !== base) problems.push(`"name" is ${JSON.stringify(scenario.name)}, the file is ${base}.json`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(base)) problems.push("the name must be lower-case letters, digits and dashes");
  if (![scenario.cols, scenario.rows].every((size) => Number.isInteger(size) && size > 0)) problems.push('"cols" and "rows" must be whole numbers');
  if (scenario.recipe) {
    if (!["zsh", "bash"].includes(scenario.shell)) problems.push(`unknown "shell" ${JSON.stringify(scenario.shell)}`);
    if (!["direct", "ssh", "tmux"].includes(scenario.via)) problems.push(`unknown "via" ${JSON.stringify(scenario.via)}`);
    if (!scenario.fixture || !existsSync(path.join(fixtures, String(scenario.fixture)))) problems.push(`no fixture named ${JSON.stringify(scenario.fixture)}`);
    try {
      const steps = expandRecipe(scenario.recipe);
      if (scenario.via !== "tmux" && steps.some((step) => step.kept)) problems.push('only tmux has "kept" rows');
      if (scenario.via !== "tmux" && steps.some((step) => step.reattach)) problems.push('only a session "via" tmux is there to come back to');
    } catch (error) {
      problems.push(error.message);
    }
  }
  const expect = scenario.expect ?? {};
  if (!STATUS.test(expect.status ?? "")) problems.push('"expect.status" must be "required" or "known-defect:<id>"');
  if ("model" in expect && !STATUS.test(expect.model)) problems.push('"expect.model" must be "required" or "known-defect:<id>"');
  const commands = expect.commands;
  if (!Array.isArray(commands) || commands.some((command) => typeof command !== "string")) {
    problems.push('"expect.commands" must list the commands that ran');
  } else {
    if ("exits" in expect && (!Array.isArray(expect.exits) || expect.exits.length !== commands.length)) {
      problems.push('"expect.exits" must hold one exit status per command');
    }
    if ("blocks" in expect && (!Array.isArray(expect.blocks) || placeBlocks(commands, expect.blocks) === null)) {
      problems.push('"expect.blocks" must name commands of "expect.commands", in their order');
    }
  }
  const checks = Array.isArray(expect.checks) ? expect.checks : [];
  if (checks.length === 0) problems.push('"expect.checks" must name the checks to judge: without one nothing is judged');
  for (const name of checks) {
    if (!CHECK_NAMES.includes(name)) problems.push(`"expect.checks" names an unknown check ${JSON.stringify(name)}`);
  }
  if ("screen" in expect) {
    if (!checks.includes("screen-text")) problems.push('"expect.screen" is judged by the check "screen-text", which "expect.checks" does not name');
    for (const item of Array.isArray(expect.screen) ? expect.screen : [expect.screen]) {
      const problem = screenItemProblem(item);
      if (problem) problems.push(`"expect.screen" item ${problem}`);
    }
  }
  // A known defect says which of its checks fail because of it; every other
  // check of the scenario stays a guard.
  const fails = expect.fails;
  if (expect.status === "required") {
    if ("fails" in expect) problems.push('"expect.fails" belongs to a known defect; a required scenario fails nothing');
  } else if (!Array.isArray(fails) || fails.length === 0 || fails.some((name) => !checks.includes(name))) {
    problems.push('a known defect must name in "expect.fails" the checks of "expect.checks" that fail because of it');
  }
  return problems;
}

/** Problems with one scenario file; an empty list means it may be committed. */
function scenarioProblems(file, identity, fixtures) {
  let scenario;
  try {
    scenario = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return [`not JSON: ${error.message}`];
  }
  const problems = headProblems(scenario, path.basename(file, ".json"), fixtures);
  if (!isRecorded(scenario)) {
    problems.push('no recorded "steps": record it with `node scripts/replay.mjs capture`');
    return problems;
  }
  let readable = true;
  scenario.steps.forEach((step, index) => {
    for (const field of ["out", "sent"]) {
      if (isBase64(step[field] ?? "")) continue;
      problems.push(`step ${index}: "${field}" is not base64`);
      readable = false;
    }
    if (step.kept) {
      const { text, fullScreen = true, ...numbers } = step.kept;
      const fits = Object.keys(numbers).sort().join() === "cols,history,rows" && Object.values(numbers).every(Number.isInteger);
      if (!text || !isBase64(text) || fullScreen !== true || !fits) {
        problems.push(`step ${index}: "kept" must hold "cols", "rows", "history" and, as base64, "text"; "fullScreen" can only be true`);
        readable = false;
      }
    }
    if (step.flood && Buffer.from(step.out ?? "", "base64").includes("\x1b]133;")) problems.push(`step ${index}: a flood is a program's output over and over, and this one holds a mark of the shell`);
    for (const field of Object.keys(step)) {
      if (!STEP_FIELDS.has(field)) problems.push(`step ${index}: unknown field ${JSON.stringify(field)}; only "sent", "out" and "kept" are decoded and read`);
    }
  });
  if (!readable) return problems;
  if (scenario.recipe && !/^[0-9a-f]{40}$/.test(scenario.captured?.integration ?? "")) problems.push('"captured.integration" is not the id of the hook sources');
  if (!("markKey" in scenario)) problems.push('no "markKey" (the fixed test key, or null for bytes recorded without one)');
  else if (scenario.markKey !== null && scenario.markKey !== TEST_MARK_KEY) problems.push('"markKey" is not the fixed test key');
  if (!Array.isArray(scenario.events)) problems.push('no "events" list: write it with `node scripts/replay.mjs events`');
  const stamp = scenario.scrub;
  if (!stamp || stamp.version !== SCRUB_VERSION) {
    problems.push("not scrubbed: scenario bytes are written by `node scripts/replay.mjs capture` or `scrub` only");
  } else if (stamp.digest !== recordedDigest(scenario.steps)) {
    problems.push("the recorded bytes changed after the scrub: run `node scripts/replay.mjs scrub` on the file");
  }
  problems.push(...scenarioLeaks(scenario, identity));
  return problems;
}

/** What git keeps of a file: its bytes, or for a link the path it points to. */
const committedBytes = (file) => (lstatSync(file).isSymbolicLink() ? Buffer.from(readlinkSync(file), "utf8") : readFileSync(file));

function commandCheck(args) {
  let strictStale = false;
  let root = null;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--strict-stale") strictStale = true;
    else if (args[index] === "--root" && index + 1 < args.length) root = args[++index];
    else fail(`check: unknown argument ${args[index]}`);
  }
  const dirs = replayDirs(root);
  const identity = machineIdentity();
  const files = listScenarioFiles(dirs.scenarios);
  if (files.length === 0) fail(`no scenarios in ${path.relative(REPO, dirs.scenarios)}`);
  let bad = 0;
  const stale = [];
  const current = hooksId();
  for (const file of files) {
    const problems = scenarioProblems(file, identity, dirs.fixtures);
    const name = path.basename(file, ".json");
    if (problems.length === 0) {
      console.log(`ok   ${name}`);
      const scenario = readScenario(file);
      if (scenario.recipe && scenario.captured.integration !== current) stale.push(name);
    } else {
      bad += 1;
      console.error(`FAIL ${name}\n  ${problems.join("\n  ")}`);
    }
  }
  // Everything else in the folder goes public with it: the fixtures, which are
  // read as they are, and nothing that this gate would not have read.
  for (const file of filesUnder(dirs.base)) {
    if (files.includes(file)) continue;
    const problems = file.startsWith(`${dirs.fixtures}${path.sep}`)
      ? findLeaksInStream(committedBytes(file), { identity }).map(describeLeak)
      : ["neither a scenario (scenarios/<name>.json) nor part of a fixture, so nothing reads it for private data"];
    if (problems.length === 0) continue;
    bad += 1;
    // Named from the tree that was asked for, or from the repository.
    const shown = path.relative(root ? path.resolve(root) : REPO, file);
    console.error(`FAIL ${shown}\n  ${problems.join("\n  ")}`);
  }
  if (stale.length > 0) {
    console.log(
      `recapture: ${stale.length} of ${files.length} scenarios were recorded with other shell hooks than ` +
        `the source holds now (${stale.join(", ")}); run: node scripts/replay.mjs capture --all`,
    );
    if (strictStale) bad += 1;
  }
  if (bad > 0) {
    console.error(`replay check: ${bad} problem(s)`);
    process.exit(1);
  }
  console.log(`replay check: ${files.length} scenarios are stamped and clean`);
}

// ---------------------------------------------------------------- show

function visible(buffer) {
  return buffer
    .toString("latin1")
    .replace(/[\x00-\x1f\x7f-\xff\\]/g, (ch) => {
      if (ch === "\x1b") return "\\e";
      if (ch === "\r") return "\\r";
      if (ch === "\n") return "\\n";
      if (ch === "\t") return "\\t";
      if (ch === "\\") return "\\\\";
      return `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
    });
}

function commandShow(names) {
  if (names.length === 0) fail("show needs a scenario name");
  for (const file of selectScenarios(names)) {
    const scenario = readScenario(file);
    const { steps: _steps, events, ...header } = scenario;
    console.log(JSON.stringify({ ...header, events: `${(events ?? []).length} events` }, null, 2));
    if (!isRecorded(scenario)) console.log(notRecorded(path.basename(file, ".json")));
    (scenario.steps ?? []).forEach((step, index) => {
      const sent = Buffer.from(step.sent ?? "", "base64");
      console.log(`--- ${index} ${step.label}${step.snap ? `  [snap: ${step.snap}]` : ""}  sent ${JSON.stringify(visible(sent))}`);
      const out = Buffer.from(step.out ?? "", "base64");
      if (out.length > 0) console.log(visible(out));
    });
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "list":
      return commandList();
    case "capture":
      return commandCapture(args);
    case "scrub":
      return commandScrub(args.map((arg) => path.resolve(arg)));
    case "events":
      return writeEvents(listScenarioFiles());
    case "check":
      return commandCheck(args);
    case "show":
      return commandShow(args);
    case "run": {
      const { commandRun } = await import("./replay/run.mjs");
      return commandRun(args);
    }
    default:
      console.error(
        "usage: node scripts/replay.mjs list | capture <name>...|--all | scrub <file>... | events | check [--strict-stale] [--root DIR] | show <name> | run [options] [name...]",
      );
      process.exit(2);
  }
}

main().catch((error) => {
  console.error(`replay: ${error.message}`);
  process.exit(1);
});
