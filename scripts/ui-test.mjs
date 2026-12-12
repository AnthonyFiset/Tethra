#!/usr/bin/env node
// Frontend unit tests, with nothing but what is already in apps/ui/node_modules.
//
//   npm --prefix apps/ui test                       every test file
//   npm --prefix apps/ui test -- --filter sync      files whose path contains "sync"
//   npm --prefix apps/ui test -- --name "ED3"       tests whose name matches the pattern
//   npm --prefix apps/ui test -- --list             print the files that would run
//   npm --prefix apps/ui test -- --watch            run again after every change
//
// Test files are apps/ui/tests/**/*.test.ts and apps/ui/src/**/__tests__/*.test.ts,
// written with node:test and node:assert. Each one is bundled by esbuild (the
// copy Vite depends on) and run by `node --test` in its own process, from the
// repository root: module state never leaks between files, and a file that
// does not bundle is reported without hiding the others.
//
// What a test bundle gets in place of the browser and the app shell:
//   - src/lib/ipc.ts               -> src/lib/ipc.mock.ts (the mock UI's backend)
//   - src/terminal/blockOverlay.ts -> tests/stubs/blockOverlay.ts
//   - tests/stubs/node-env.ts runs first: window, self, localStorage,
//     navigator and requestAnimationFrame exist; document does not
//   - import.meta.env is { DEV: true, PROD: false, MODE: "test" }, no VITE_* keys
//   - TZ=UTC and LC_ALL=en_US.UTF-8, so a result cannot depend on the machine
//
// A bundle that still contains src/lib/ipc.ts, src/terminal/blockOverlay.ts or
// a Tauri package is refused. A file that is named like a test but sits where
// neither pattern collects it is refused too, rather than silently skipped.
//
// Exit code: 0 all passed; 1 a test failed, timed out or could not be bundled,
// or the report of the tests broke off before its end; 2 usage or setup error
// (nothing was run), also when no test has a name that --name matches.

import { spawn } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  watch as watchTree,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const MIN_NODE = 22;
const DEFAULT_TIMEOUT_S = 120;
const USAGE = `usage: node scripts/ui-test.mjs [--filter <substr>]... [--name <pattern>] [--timeout <seconds>] [--list | --watch]

  --filter <substr>    run only the test files whose path (relative to apps/ui)
                       contains <substr>; repeat it to select more files
  --name <pattern>     run only the tests whose name matches <pattern>
                       (a regular expression, as node --test-name-pattern)
  --timeout <seconds>  fail a test, or a whole test file, that runs longer
                       than this (default ${DEFAULT_TIMEOUT_S})
  --list               print the selected test files and exit
  --watch              run, then run again after every change under apps/ui/src
                       or apps/ui/tests, until interrupted
`;

function die(message) {
  process.stderr.write(`ui-test: ${message}\n`);
  process.exit(2);
}

if (Number(process.versions.node.split(".")[0]) < MIN_NODE) {
  die(`Node ${MIN_NODE} or newer is required (this is ${process.version}).`);
}

// Real paths throughout: a bundle records its sources relative to itself, and
// Node resolves that against the real path of the bundle.
const repo = realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const ui = path.join(repo, "apps", "ui");
const srcDir = path.join(ui, "src");
const testsDir = path.join(ui, "tests");
const stubsDir = path.join(testsDir, "stubs");
/** Path relative to apps/ui, with forward slashes. */
const rel = (file) => path.relative(ui, file).split(path.sep).join("/");
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------- arguments

const filters = [];
let namePattern;
let timeoutSeconds = DEFAULT_TIMEOUT_S;
let listOnly = false;
let watching = false;
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const value = () => {
      if (equals >= 0) return arg.slice(equals + 1);
      if (i + 1 >= argv.length) die(`${flag} needs a value\n\n${USAGE}`);
      return argv[++i];
    };
    if (flag === "--filter") filters.push(value());
    else if (flag === "--name") namePattern = value();
    else if (flag === "--timeout") {
      timeoutSeconds = Number(value());
      if (!(timeoutSeconds > 0)) die(`--timeout needs a number of seconds above zero\n\n${USAGE}`);
    } else if (arg === "--list") listOnly = true;
    else if (arg === "--watch") watching = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else die(`unknown argument ${JSON.stringify(arg)}\n\n${USAGE}`);
  }
  if (listOnly && watching) die(`--list and --watch cannot be combined\n\n${USAGE}`);
}

// -------------------------------------------------------------------- watch

if (watching) {
  // Every run is a fresh process of this script without --watch, so a run in
  // watch mode is exactly a run on its own. This process only waits for
  // changes; it never ends by itself.
  const args = process.argv.slice(2).filter((arg) => arg !== "--watch");
  let run;
  let changedDuringRun = false;
  let settle;
  const start = () => {
    if (run) {
      changedDuringRun = true; // run once more when this one has ended
      return;
    }
    changedDuringRun = false;
    process.stderr.write(`\nui-test: run at ${new Date().toTimeString().slice(0, 8)}\n`);
    run = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], { stdio: "inherit" });
    run.on("close", (code) => {
      run = undefined;
      if (changedDuringRun) start();
      else process.stderr.write(`ui-test: exit code ${code ?? 1}; waiting for a change (Ctrl-C to stop)\n`);
    });
  };
  for (const dir of [srcDir, testsDir]) {
    watchTree(dir, { recursive: true }, (_event, file) => {
      // Not source: dot files, editor backups, the type checker's own state.
      if (!file || /(?:^|[\\/])\.|~$|\.tsbuildinfo$/.test(file)) return;
      clearTimeout(settle);
      settle = setTimeout(start, 100);
    });
  }
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    process.on(signal, () => {
      // Stop only the run this process started; it removes its own bundles.
      if (run) run.kill(signal);
      process.exit(code);
    });
  }
  start();
  await new Promise(() => {});
}

// --------------------------------------------------------------- test files

/** Every regular file under `dir`, skipping node_modules and dot folders. */
function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.isFile() ? [full] : [];
  });
}

const looksLikeTest = (file) => /\.test\.[cm]?[jt]sx?$/.test(file);
const isCollected = (file) =>
  file.endsWith(".test.ts") &&
  (file.startsWith(testsDir + path.sep) || path.basename(path.dirname(file)) === "__tests__");

const candidates = [...walk(testsDir), ...walk(srcDir)].filter(looksLikeTest).sort();
const collected = candidates.filter(isCollected);
const strays = candidates.filter((file) => !isCollected(file));
if (strays.length > 0) {
  // A test nobody runs is worse than no test: refuse instead of skipping it.
  die(
    `these files look like tests but would never run:\n` +
      strays.map((file) => `  apps/ui/${rel(file)}\n`).join("") +
      `Tests are collected from apps/ui/tests/**/*.test.ts and from\n` +
      `apps/ui/src/**/__tests__/*.test.ts (directly inside a __tests__ folder).`,
  );
}

const selected = collected.filter(
  (file) => filters.length === 0 || filters.some((filter) => rel(file).includes(filter)),
);
if (selected.length === 0) {
  die(
    filters.length > 0
      ? `no test file matches ${filters.map((f) => JSON.stringify(f)).join(" or ")} ` +
          `(${collected.length} collected; --list shows them).`
      : `no test files found under apps/ui/tests or apps/ui/src/**/__tests__.`,
  );
}
if (listOnly) {
  process.stdout.write(selected.map((file) => `apps/ui/${rel(file)}\n`).join(""));
  process.exit(0);
}

// ------------------------------------------------------------------ bundling

let esbuild;
try {
  esbuild = createRequire(path.join(ui, "package.json"))("esbuild");
} catch {
  die(`esbuild is not in apps/ui/node_modules. Run "npm ci --prefix apps/ui" first.`);
}

/**
 * Modules a test bundle must never contain, and what it gets instead. Keys and
 * values are absolute paths; the swap applies wherever the module is imported
 * from, however the import is spelled.
 */
const swaps = new Map([
  // The Tauri bridge. The mock is the backend of the mock UI (vite.config.ts
  // swaps it in the same way), so it is export-complete by construction.
  [path.join(srcDir, "lib", "ipc.ts"), path.join(srcDir, "lib", "ipc.mock.ts")],
  // The DOM layer of the blocks UI. The block model calls into it.
  [path.join(srcDir, "terminal", "blockOverlay.ts"), path.join(stubsDir, "blockOverlay.ts")],
]);

/** Value exports of one module, as esbuild sees them (types are erased). */
async function valueExports(file) {
  const result = await esbuild.build({
    entryPoints: [file],
    bundle: false,
    write: false,
    format: "esm",
    metafile: true,
    logLevel: "silent",
  });
  return new Set(Object.values(result.metafile.outputs).flatMap((output) => output.exports ?? []));
}

/**
 * A hand-written stub goes stale when the module it replaces gains an export.
 * Rather than fail every bundle that imports the new name, fill it in with a
 * function that does nothing, and say so on every run until the stub has a
 * real entry. The ipc mock is exempt: it must stay complete for the mock UI.
 */
const fills = new Map();
for (const [original, replacement] of swaps) {
  if (!replacement.startsWith(stubsDir + path.sep)) continue;
  let missing;
  try {
    const have = await valueExports(replacement);
    missing = [...(await valueExports(original))].filter((name) => !have.has(name));
  } catch {
    continue; // A file that does not parse is reported by the bundling below.
  }
  if (missing.length === 0) continue;
  fills.set(replacement, missing);
  process.stderr.write(
    `ui-test: note: apps/ui/${rel(replacement)} has no entry for ${missing.join(", ")} ` +
      `(exported by apps/ui/${rel(original)}); under test ${missing.length === 1 ? "it does" : "they do"} nothing.\n`,
  );
}

const NESTED = Symbol("ui-test nested resolve");
const swapPlugin = {
  name: "ui-test-swaps",
  setup(build) {
    // Only specifiers that end in the name of a swapped module reach this hook.
    const names = [...swaps.keys()].map((file) => escapeRegExp(path.basename(file, path.extname(file))));
    const filter = new RegExp(`(?:^|/)(?:${names.join("|")})(?:\\.[cm]?[jt]sx?)?$`);
    build.onResolve({ filter }, async (args) => {
      if (args.pluginData?.[NESTED]) return undefined;
      const resolved = await build.resolve(args.path, {
        importer: args.importer,
        resolveDir: args.resolveDir,
        kind: args.kind,
        namespace: args.namespace,
        pluginData: { [NESTED]: true },
      });
      if (resolved.errors.length > 0) return { errors: resolved.errors };
      const replacement = swaps.get(resolved.path);
      // A replacement that imports the module it replaces must not be handed
      // itself. It gets the real module, and the check after the build then
      // refuses the bundle and names that import.
      if (!replacement || args.importer === replacement) {
        return { path: resolved.path, namespace: resolved.namespace, external: resolved.external };
      }
      return { path: replacement };
    });
    if (fills.size === 0) return;
    const stubFiles = [...fills.keys()].map(escapeRegExp);
    build.onLoad({ filter: new RegExp(`^(?:${stubFiles.join("|")})$`) }, (args) => {
      const extra = fills
        .get(args.path)
        .map((name) => (name === "default" ? `export default function () {}\n` : `export function ${name}() {}\n`));
      return { contents: `${readFileSync(args.path, "utf8")}\n${extra.join("")}`, loader: "ts" };
    });
  },
};

const outDir = mkdtempSync(path.join(realpathSync(os.tmpdir()), "tethra-ui-test-"));
const bundleOf = (file) => path.join(outDir, rel(file).replace(/\.ts$/, ".mjs"));
let child;
// Remove the bundles on every way out: a normal end, process.exit, a crash.
process.on("exit", () => rmSync(outDir, { recursive: true, force: true }));
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(signal, () => {
    // Stop only the process this script started, then leave through "exit".
    if (child && child.exitCode === null && child.signalCode === null) child.kill(signal);
    process.exit(code);
  });
}

/**
 * Imports that are not code. A stylesheet has no effect under test. Any other
 * asset is a string, as it is under Vite: there a URL, here a data URL.
 */
const ASSET_LOADERS = Object.fromEntries(
  [".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".ttf", ".otf", ".woff", ".woff2"].map(
    (extension) => [extension, "dataurl"],
  ),
);

/**
 * The swaps are checked, not trusted: a bundle that still contains a swapped
 * module, or any Tauri package, is refused. Paths are as esbuild reports them,
 * relative to the repository root.
 */
const swappedOut = new Set([...swaps.keys()].map((file) => `apps/ui/${rel(file)}`));
const mustStayOut = (input) => swappedOut.has(input) || input.includes("node_modules/@tauri-apps/");
function leaks(inputs) {
  const found = new Set();
  for (const [file, { imports }] of Object.entries(inputs)) {
    if (mustStayOut(file)) continue; // Report the import that let it in, once.
    for (const { path: imported } of imports) {
      if (mustStayOut(imported)) found.add(`  ${file} imports ${imported}\n`);
    }
  }
  return [...found];
}

/** Bundle these test files; resolves to true when all of them built. */
async function bundle(files, logLevel) {
  try {
    const result = await esbuild.build({
      metafile: true,
      absWorkingDir: repo, // messages name files from the repository root
      entryPoints: files,
      outdir: outDir,
      outbase: ui,
      outExtension: { ".js": ".mjs" },
      bundle: true,
      platform: "node",
      format: "esm",
      target: `node${MIN_NODE}`,
      // The package entry points the app build uses (Vite prefers "module").
      mainFields: ["module", "main"],
      // One compiler configuration for the tests and the sources they import;
      // it also carries the "@ui/*" and "@tests/*" path aliases.
      tsconfig: path.join(testsDir, "tsconfig.json"),
      sourcemap: "inline",
      sourcesContent: false,
      define: {
        "import.meta.env": JSON.stringify({ BASE_URL: "/", DEV: true, MODE: "test", PROD: false, SSR: false }),
        "import.meta.env.DEV": "true",
        "import.meta.env.PROD": "false",
        "import.meta.env.MODE": JSON.stringify("test"),
      },
      inject: [path.join(stubsDir, "node-env.ts")],
      loader: { ".css": "empty", ...ASSET_LOADERS },
      plugins: [swapPlugin],
      logLevel,
      logLimit: 0,
    });
    const leaked = leaks(result.metafile.inputs);
    if (leaked.length > 0 && logLevel !== "silent") {
      process.stderr.write(
        `ui-test: a test bundle must not contain the Tauri bridge or a swapped module:\n${leaked.join("")}` +
          `Tauri imports belong in apps/ui/src/lib/ipc.ts only; tests get its mock.\n`,
      );
    }
    return leaked.length === 0;
  } catch {
    return false; // esbuild has already printed what is wrong (unless silent).
  }
}

const started = Date.now();
let built = selected;
let broken = [];
// One build for all files is several times faster than one build per file.
// When it fails, build each file on its own to find the ones that still work.
if (!(await bundle(selected, "warning"))) {
  const results = await Promise.all(selected.map((file) => bundle([file], "silent")));
  built = selected.filter((_, index) => results[index]);
  broken = selected.filter((_, index) => !results[index]);
}
process.stderr.write(
  `ui-test: bundled ${built.length} of ${selected.length} test file(s) in ${Date.now() - started} ms\n`,
);

// ------------------------------------------------------------------- running

/**
 * A test file that fails as a whole (it throws while loading, or times out)
 * is named by its bundle. Name the TypeScript file instead. Positions inside a
 * bundle are left alone: only a bare path, or the meaningless ":1:1", is
 * rewritten, and everything source-mapped already names the .ts file.
 */
const bundleRef = new RegExp(
  `(?:file://)?(?:(?:\\.\\./)+|/)${escapeRegExp(outDir.slice(1))}/([^\\s:]+)\\.mjs(?::1:1(?!\\d))?(?!:\\d)`,
  "g",
);
function forward(from, to, look = () => {}) {
  const lines = createInterface({ input: from, crlfDelay: Infinity });
  lines.on("line", (line) => {
    look(line);
    to.write(`${line.replace(bundleRef, "apps/ui/$1.ts")}\n`);
  });
  return new Promise((resolve) => lines.on("close", resolve));
}
const flushed = (stream) => new Promise((resolve) => stream.write("", resolve));

/** The last line of the summary, which only the details of failures follow. */
const SUMMARY_END = /^(?:\x1b\[\d+m)*ℹ duration_ms \d/;

/**
 * The line for a test or a suite, as opposed to that for a file. Node reports a
 * file in which no test ran as one test that passed.
 */
const NAMES_A_TEST = (line) => {
  const [, name] = /^\s*[✔✖﹣⚠] (.*)/.exec(line.replace(/\x1b\[\d+m/g, "")) ?? [];
  return name !== undefined && name.match(bundleRef) === null;
};

/**
 * Runs first in the process that runs the test files and in that of each file.
 * All of them end as soon as the last test is done, and what is still queued
 * for a pipe then is lost: on macOS, whatever the reader was too slow to take.
 * With blocking writes nothing is ever queued.
 */
const blockingOutput = path.join(outDir, "blocking-output.cjs");
writeFileSync(blockingOutput, "process.stdout._handle?.setBlocking?.(true);\n");

let status = 0;
if (built.length > 0) {
  const env = { ...process.env, TZ: "UTC", LC_ALL: "en_US.UTF-8" };
  if (process.stdout.isTTY && env.NO_COLOR === undefined) env.FORCE_COLOR ??= "1";
  child = spawn(
    process.execPath,
    [
      "--require",
      blockingOutput,
      "--test",
      // A module under test may leave a timer running: do not wait for it.
      "--test-force-exit",
      `--test-timeout=${Math.round(timeoutSeconds * 1000)}`,
      "--test-reporter=spec",
      "--enable-source-maps",
      // node:test mock timers are still marked experimental on Node 22.
      "--disable-warning=ExperimentalWarning",
      ...(namePattern === undefined ? [] : [`--test-name-pattern=${namePattern}`]),
      ...built.map(bundleOf),
    ],
    { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = new Promise((resolve) => {
    child.on("error", (error) => {
      process.stderr.write(`ui-test: could not start node --test: ${error.message}\n`);
      resolve(2);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
  let complete = false;
  let ranATest = false;
  [status] = await Promise.all([
    exited,
    forward(child.stdout, process.stdout, (line) => {
      complete ||= SUMMARY_END.test(line);
      ranATest ||= NAMES_A_TEST(line);
    }),
    forward(child.stderr, process.stderr),
  ]);
  if (!complete) {
    // The exit code may say that all is well. But nobody can tell from this
    // report what ran, and a failure in it may have lost its name.
    process.stderr.write(`ui-test: the report above breaks off before its summary\n`);
    status = status || 1;
  }
  if (namePattern !== undefined && !ranATest && status === 0) {
    process.stderr.write(`ui-test: no test ran: none has a name that matches ${JSON.stringify(namePattern)}\n`);
    status = 2;
  }
}
if (broken.length > 0) {
  process.stderr.write(
    `ui-test: ${broken.length} test file(s) could not be bundled and were not run (see above):\n` +
      broken.map((file) => `  apps/ui/${rel(file)}\n`).join(""),
  );
  status = status || 1;
}
// Pipes are written asynchronously: let the last lines out before leaving.
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(status);
