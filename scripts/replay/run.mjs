// `node scripts/replay.mjs run`: replays scenarios into the mock UI in real
// browser engines and prints one verdict per scenario and engine.
//
// Engines:
//   webkit  a WKWebView in a small Swift program (macOS), built on first use
//   chrome  headless Chrome over the DevTools protocol, spoken on a pipe (no
//           port is opened), with a profile directory of its own that is
//           removed afterwards
// An engine that is not installed is reported SKIPPED, never passed, and
// --require makes that a failure. The two engines take each scenario in turn.
// Together, each was left with too few frames for the paint check to trust.
//
// The page comes from --url, or from a server this command starts on 127.0.0.1
// and stops again by process id: the production build of the mock UI, or with
// --dev the dev server.
//
// Two runs at once in one checkout share nothing they write to while they
// work: each has a directory of its own for the bundle it serves, its
// browser's profile and what goes to and comes back from the engines. That
// directory goes when the run ends, and so does every process the run
// started, also when the run is interrupted.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { judge } from "./checks.mjs";
import { REPO, isRecorded, listScenarioFiles, notRecorded, readScenario, replayDirs, workDir } from "./scenario.mjs";
import { RIG_HOME } from "./scrub.mjs";

const PAGE_SCRIPT = path.join(REPO, "scripts", "replay", "page.js");
const PROBE_SOURCE = path.join(REPO, "scripts", "replay", "webkit-probe.swift");
const SCENARIO_LIMIT_MS = 120000;
// How long Chrome may take to start, and then to answer one command; a test
// shortens the second.
const START_LIMIT_MS = 30000;
const ANSWER_LIMIT_MS = Number(process.env.REPLAY_CHROME_ANSWER_MS) || 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The processes this command started and has not seen end.
const running = new Set();

/** Starts a process and keeps count of it until it ends. */
function start(command, args, options) {
  const child = spawn(command, args, options);
  running.add(child);
  child.once("exit", () => running.delete(child));
  // A process that could not be started never exits; it is not running either.
  child.once("error", (error) => {
    child.startError = error;
    running.delete(child);
  });
  return child;
}

const gone = (child) => child.exitCode !== null || child.signalCode !== null || Boolean(child.startError);

function waitForExit(child, limitMs) {
  return new Promise((resolve) => {
    if (gone(child)) return resolve(true);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off("exit", done);
      child.off("error", done);
      resolve(false);
    }, limitMs);
    child.once("exit", done);
    child.once("error", done);
  });
}

/** Ends a process this command started: asks first, then insists. */
async function stop(child) {
  if (gone(child)) return;
  child.kill("SIGTERM");
  if (await waitForExit(child, 5000)) return;
  child.kill("SIGKILL");
  await waitForExit(child, 5000);
}

// ------------------------------------------------------------ the page server

/** Stops every process this command started that has not ended. */
export async function stopAll() {
  for (let round = 0; round < 3 && running.size > 0; round += 1) {
    for (const child of [...running]) await stop(child);
  }
  for (const child of running) console.log(`replay: process ${child.pid} did not stop`);
}

async function answers(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** A port on 127.0.0.1 that nothing listens on right now. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Serves the mock UI on 127.0.0.1 and waits until it answers.
 *   bundle  the production build of the mock UI, built now into `dist` and
 *           served as files: what a release would ship, with nothing rebuilt
 *           mid-run
 *   dev     the dev server, for working on the UI and the harness together
 */
export async function startServer(port, mode, dist) {
  const url = `http://127.0.0.1:${port}/`;
  if (await answers(url)) {
    throw new Error(`something already answers on ${url}; pass it with --url or choose another --port`);
  }
  const ui = path.join(REPO, "apps", "ui");
  const vite = path.join(ui, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(vite)) {
    throw new Error("the frontend's packages are not installed: run `npm ci --prefix apps/ui` first");
  }
  const env = { ...process.env, VITE_TETHRA_MOCK: "1" };
  const listen = ["--host", "127.0.0.1", "--port", String(port), "--strictPort"];
  let args = listen;
  if (mode === "bundle") {
    const built = spawnSync(process.execPath, [vite, "build", "--outDir", dist, "--emptyOutDir", "--logLevel", "error"], {
      cwd: ui,
      env,
      encoding: "utf8",
    });
    if (built.status !== 0) throw new Error(`the mock bundle did not build:\n${(built.stderr || built.stdout).trim().slice(-800)}`);
    args = ["preview", "--outDir", dist, ...listen];
  }
  const child = start(process.execPath, [vite, ...args], { cwd: ui, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (data) => (log += data));
  child.stderr.on("data", (data) => (log += data));
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (gone(child)) throw new Error(`the mock server exited ${child.exitCode}: ${log.trim().slice(-400)}`);
    if (await answers(url)) return { url, child };
    await sleep(150);
  }
  await stop(child);
  throw new Error(`the mock server did not answer on ${url} within 60 s: ${log.trim().slice(-400)}`);
}

// ------------------------------------------------------------ WebKit

export function webkitProbe() {
  if (process.platform !== "darwin") return { skip: "WebKit runs on macOS only" };
  if (spawnSync("swiftc", ["--version"], { stdio: "ignore" }).status !== 0) return { skip: "swiftc is not installed" };
  const dir = path.join(path.dirname(workDir()), "bin");
  // Named after its source: checkouts that share a target directory each run
  // their own probe, and no file date has to be right for that.
  const version = createHash("sha256").update(readFileSync(PROBE_SOURCE)).digest("hex").slice(0, 12);
  const binary = path.join(dir, `webkit-probe-${version}`);
  if (!existsSync(binary)) {
    mkdirSync(dir, { recursive: true });
    // Built beside its place and moved there whole: another run that starts
    // now finds the old program or the new one, never half of one.
    const fresh = `${binary}.${process.pid}`;
    const built = spawnSync(
      "swiftc",
      ["-O", "-module-cache-path", path.join(dir, "swift-module-cache"), PROBE_SOURCE, "-o", fresh],
      { encoding: "utf8" },
    );
    if (built.status !== 0) {
      rmSync(fresh, { force: true });
      throw new Error(`swiftc could not build the WebKit probe:\n${built.stderr}`);
    }
    renameSync(fresh, binary);
  }
  return { binary };
}

export function webkitEngine(binary, environment = {}) {
  return {
    name: "webkit",
    async run(url, script, argFile, resultFile, pictureFile) {
      rmSync(resultFile, { force: true });
      const child = start(binary, [url, script, argFile, resultFile, pictureFile], {
        env: { ...process.env, REPLAY_PROBE_TIMEOUT: String(SCENARIO_LIMIT_MS / 1000), ...environment },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      child.stdout.on("data", (data) => (log += data));
      child.stderr.on("data", (data) => (log += data));
      if (!(await waitForExit(child, SCENARIO_LIMIT_MS + 10000))) await stop(child);
      if (!existsSync(resultFile)) {
        const said = log.split("\n").filter((line) => /^(JS_ERROR|NAV_FAIL|TIMEOUT)/.test(line));
        const how = child.startError ? child.startError.message : `exit ${child.exitCode ?? child.signalCode}`;
        throw new Error(`webkit: ${said.join(" | ").slice(0, 400) || `no result (${how})`}`);
      }
      return JSON.parse(readFileSync(resultFile, "utf8"));
    },
    async close() {},
  };
}

// ------------------------------------------------------------ Chrome

function findChrome() {
  const named = process.env.TETHRA_REPLAY_CHROME || process.env.CHROME_BIN;
  if (named) return existsSync(named) ? named : null;
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
  for (const candidate of candidates) {
    if (candidate.startsWith("/")) {
      if (existsSync(candidate)) return candidate;
    } else {
      const found = spawnSync("which", [candidate], { encoding: "utf8" });
      if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
    }
  }
  return null;
}

async function chromeEngine(binary, profile) {
  mkdirSync(profile, { recursive: true });
  const flags = [
    "--headless=new",
    // The DevTools protocol on two pipes of this process, not on a port that
    // anything else on the machine could connect to.
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    // The page under test is the DOM renderer of the terminal; with 3D APIs
    // the terminal would pick its canvas renderer instead.
    "--disable-3d-apis",
    "--disable-gpu",
    // A page nobody looks at must still run timers and frames at full rate.
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    // Nothing but this machine: no update checks, no sync, no lookups of any
    // name but localhost, and every other address goes to a closed local port.
    "--disable-background-networking",
    "--disable-component-update",
    // Google Chrome wakes its updater, a program of its own, after a while.
    "--disable-updater-scheduler",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--no-pings",
    "--proxy-server=127.0.0.1:9",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    // WebRTC would send its datagrams past the proxy.
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    // Never the login keychain or a saved-password store.
    "--use-mock-keychain",
    "--password-store=basic",
    "--window-size=1440,900",
  ];
  // The CI runner's sandbox settings do not allow Chrome's own sandbox.
  if (process.platform === "linux" && process.env.CI) flags.push("--no-sandbox");
  // Chrome reads commands from its descriptor 3 and writes answers and
  // events to its descriptor 4, each message ended by a zero byte.
  const child = start(binary, [...flags, "about:blank"], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  const [, , errors, toChrome, fromChrome] = child.stdio;
  let said = "";
  errors.on("data", (data) => (said = (said + data).slice(-2000)));
  // A write to a browser that has gone is answered by the exit below.
  toChrome.on("error", () => {});

  const cleanUp = async () => {
    await stop(child);
    // What the browser has started may have its stderr and live on. This process
    // would not end before that does.
    for (const pipe of [errors, toChrome, fromChrome]) pipe.destroy();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };

  let nextId = 0;
  const waiting = new Map();
  const listeners = new Set();
  const receive = (data) => {
    if (data.id && waiting.has(data.id)) {
      const { resolve, reject } = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    } else {
      for (const listener of listeners) listener(data);
    }
  };
  let parts = [];
  fromChrome.on("data", (chunk) => {
    let from = 0;
    for (;;) {
      const end = chunk.indexOf(0, from);
      if (end < 0) break;
      parts.push(chunk.subarray(from, end));
      receive(JSON.parse(Buffer.concat(parts).toString("utf8")));
      parts = [];
      from = end + 1;
    }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  });
  // Nothing answers once the browser has gone.
  const lost = (why) => {
    for (const { reject } of waiting.values()) reject(new Error(why));
    waiting.clear();
  };
  child.once("exit", (code, signal) => lost(`chrome: the browser exited (${code ?? signal}): ${said.trim().slice(-300)}`));
  child.once("error", (error) => lost(`chrome: the browser did not start: ${error.message}`));
  const within = (promise, ms, what) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`chrome: ${what} took more than ${ms / 1000} s`)), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  // Every command has a limit. A page that does not answer costs its own
  // scenario; a browser that does not is ended, because it would hold up every
  // scenario after this one as well.
  let hung = "";
  const send = async (method, params = {}, sessionId, limitMs = ANSWER_LIMIT_MS) => {
    if (hung || gone(child)) throw new Error(hung || "chrome: the browser has gone");
    const id = ++nextId;
    const answer = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
    toChrome.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    try {
      return await within(answer, limitMs, `the answer to ${method}`);
    } catch (error) {
      if (waiting.delete(id) && !sessionId) {
        hung = `${error.message}; the browser was ended`;
        child.kill("SIGKILL");
      }
      throw error;
    }
  };

  try {
    await send("Browser.getVersion", {}, undefined, START_LIMIT_MS);
  } catch (error) {
    await cleanUp();
    throw error;
  }

  return {
    name: "chrome",
    async run(url, script, argFile, resultFile, pictureFile) {
      // A browser context of its own per scenario: what one scenario stores
      // (open tabs, preferences) must not reach the next.
      const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true });
      const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
      try {
        const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
        await send("Page.enable", {}, sessionId);
        await send(
          "Emulation.setDeviceMetricsOverride",
          { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
          sessionId,
        );
        await send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__tethraSkipFixture = true;" }, sessionId);
        const loaded = new Promise((resolve) => {
          const listener = (data) => {
            if (data.sessionId === sessionId && data.method === "Page.loadEventFired") {
              listeners.delete(listener);
              resolve();
            }
          };
          listeners.add(listener);
        });
        const navigation = await send("Page.navigate", { url }, sessionId);
        // Chrome shows a page of its own in place of one it could not load.
        if (navigation.errorText) throw new Error(`chrome: ${url} did not load: ${navigation.errorText}`);
        await within(loaded, ANSWER_LIMIT_MS, "loading the page");
        const expression = `(async (arg) => {\n${readFileSync(script, "utf8")}\n})(${JSON.stringify(readFileSync(argFile, "utf8"))})`;
        const answer = await send(
          "Runtime.evaluate",
          { expression, awaitPromise: true, returnByValue: true, userGesture: true },
          sessionId,
          SCENARIO_LIMIT_MS,
        );
        if (answer.exceptionDetails) {
          const details = answer.exceptionDetails;
          throw new Error(`chrome: the page script threw: ${(details.exception?.description || details.text).slice(0, 300)}`);
        }
        const picture = await send("Page.captureScreenshot", { format: "png" }, sessionId);
        writeFileSync(pictureFile, Buffer.from(picture.data, "base64"));
        writeFileSync(resultFile, answer.result.value);
        return JSON.parse(answer.result.value);
      } finally {
        await send("Target.closeTarget", { targetId }).catch(() => {});
        await send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
      }
    },
    async close() {
      // Ask the browser to leave, wait until it has, then remove its profile.
      await send("Browser.close", {}, undefined, 3000).catch(() => {});
      await waitForExit(child, 5000);
      await cleanUp();
    },
  };
}

// ------------------------------------------------------------ the run

/** The port a person named, in an option or in the environment. */
function portNumber(where, text) {
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) throw new Error(`${where} must be a port number, not ${JSON.stringify(text)}`);
  return port;
}

function parseArgs(args) {
  const named = process.env.TETHRA_REPLAY_PORT;
  const options = {
    engine: "all",
    url: null,
    serve: "bundle",
    // The port of the server this command starts: --port, TETHRA_REPLAY_PORT,
    // or one that is free.
    port: named ? portNumber("TETHRA_REPLAY_PORT", named) : null,
    out: null,
    root: null,
    require: [],
    names: [],
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = () => {
      index += 1;
      if (index >= args.length) throw new Error(`${arg} needs a value`);
      return args[index];
    };
    if (arg === "--engine") options.engine = value();
    else if (arg === "--url") options.url = value();
    else if (arg === "--dev") options.serve = "dev";
    else if (arg === "--require") options.require.push(value());
    else if (arg === "--root") options.root = value();
    else if (arg === "--port") options.port = portNumber(arg, value());
    else if (arg === "--out") options.out = path.resolve(value());
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else options.names.push(arg.replace(/\.json$/, ""));
  }
  for (const name of [options.engine, ...options.require]) {
    if (!["all", "webkit", "chrome"].includes(name)) throw new Error(`unknown engine ${name}`);
  }
  if (options.url) {
    // Both engines are held to this machine by name; these are the two names
    // they are given.
    const host = new URL(options.url).hostname;
    if (!["127.0.0.1", "localhost"].includes(host)) {
      throw new Error("--url must be a page on this machine: http://127.0.0.1:PORT/ or http://localhost:PORT/");
    }
  }
  return options;
}

/** The directory the shell is in before a step. tmux tells it to a tab that comes back. */
function cwdBefore(scenario, index) {
  const at = scenario.steps.slice(0, index).reduce((sum, step) => sum + Buffer.byteLength(step.out ?? "", "base64"), 0);
  return scenario.events.findLast((entry) => entry.event.kind === "cwd" && entry.at <= at)?.event.path ?? "";
}

// What the page script needs of a scenario: no recipe, no event list.
function pageArgument(scenario) {
  return JSON.stringify({
    scenario: {
      name: scenario.name,
      shell: scenario.shell,
      via: scenario.via,
      cols: scenario.cols,
      rows: scenario.rows,
      // The home of the recorded account: the app writes `~` for that one only.
      home: RIG_HOME,
      // What the shell was sent and how long the recorder waited is not the
      // page's business; every other field is, also one this file has not heard of.
      steps: scenario.steps.map(({ sent: _sent, wait: _wait, ...step }, index) =>
        step.reattach ? { ...step, cwd: cwdBefore(scenario, index) } : step,
      ),
    },
  });
}

export async function commandRun(args) {
  const options = parseArgs(args);
  const files = listScenarioFiles(replayDirs(options.root).scenarios);
  const nameOf = (file) => path.basename(file, ".json");
  for (const name of options.names) {
    if (!files.some((file) => nameOf(file) === name)) throw new Error(`no scenario named ${name}`);
  }
  const asked = files.filter((file) => options.names.length === 0 || options.names.includes(nameOf(file)));
  if (asked.length === 0) throw new Error("no scenarios to run");
  const scenarios = asked.map(readScenario);
  scenarios.forEach((scenario, index) => {
    if (!isRecorded(scenario)) throw new Error(notRecorded(nameOf(asked[index])));
  });

  const outDir = options.out ?? path.join(workDir(), "run");
  mkdirSync(outDir, { recursive: true });
  // What only this run reads and writes.
  mkdirSync(workDir(), { recursive: true });
  const own = mkdtempSync(path.join(workDir(), "tmp-"));

  const wanted = options.engine === "all" ? ["webkit", "chrome"] : [options.engine];
  const engines = [];
  const skipped = [];
  const count = { PASS: 0, KNOWN: 0, FAIL: 0, ERROR: 0 };

  // The end of the run, however it comes: the browsers are closed, every
  // process still counted is stopped by its process id, and the run's own
  // directory is removed.
  let stopping = false;
  let ended = null;
  const end = () =>
    (ended ??= (async () => {
      stopping = true;
      for (const engine of engines) await engine.close().catch(() => {});
      await stopAll();
      rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    })());
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    process.once(signal, () => {
      console.log(`replay: stopped by ${signal}`);
      end().finally(() => process.exit(code));
    });
  }

  try {
    for (const name of wanted) {
      if (name === "webkit") {
        const probe = webkitProbe();
        if (probe.skip) skipped.push(`webkit: ${probe.skip}`);
        else engines.push(webkitEngine(probe.binary));
      } else {
        const binary = findChrome();
        if (!binary) skipped.push("chrome: no Chrome or Chromium found (set TETHRA_REPLAY_CHROME to its path)");
        else engines.push(await chromeEngine(binary, path.join(own, "chrome-profile")));
      }
    }
    for (const line of skipped) console.log(`SKIPPED ${line}`);

    if (engines.length > 0) {
      let url = options.url;
      if (!url) {
        const server = await startServer(options.port ?? (await freePort()), options.serve, path.join(own, "dist"));
        url = server.url;
      }
      for (const scenario of scenarios) {
        if (stopping) break;
        const results = [];
        for (const engine of engines) {
          if (stopping) break;
          const base = `${scenario.name}.${engine.name}`;
          const argFile = path.join(own, `${base}.arg.json`);
          const made = [`${base}.json`, `${base}.png`];
          // What an earlier run left for this scenario says nothing about this one.
          for (const name of made) rmSync(path.join(outDir, name), { force: true });
          writeFileSync(argFile, pageArgument(scenario));
          const started = Date.now();
          const replay = async () =>
            judge(scenario, await engine.run(url, PAGE_SCRIPT, argFile, path.join(own, made[0]), path.join(own, made[1])));
          let verdict;
          let first = null;
          try {
            verdict = await replay();
            // The machine was too busy to paint the page for a moment, at the
            // start or at the end: nothing was judged, so the replay is made
            // once more. What was judged stands, pass or fail.
            if (verdict.starved && !stopping) {
              first = verdict.reasons[0];
              verdict = await replay();
            }
          } catch (error) {
            verdict = { verdict: "ERROR", reasons: [error.message] };
          } finally {
            // The report and the picture are kept for whoever reads a failure.
            for (const name of made) {
              if (existsSync(path.join(own, name))) copyFileSync(path.join(own, name), path.join(outDir, name));
              rmSync(path.join(own, name), { force: true });
            }
            rmSync(argFile, { force: true });
          }
          results.push({ engine: engine.name, verdict, first, ms: Date.now() - started });
        }
        if (stopping) break;
        for (const { engine, verdict, first, ms } of results) {
          count[verdict.verdict] += 1;
          console.log(`${verdict.verdict.padEnd(5)} ${scenario.name.padEnd(34)} ${engine.padEnd(6)} ${String(ms).padStart(6)} ms`);
          if (first) console.log(`      second try; the first: ${first}`);
          for (const reason of verdict.reasons.slice(0, 8)) console.log(`      ${reason}`);
        }
      }
    }
  } finally {
    await end();
  }

  const failures = count.FAIL + count.ERROR;
  const ran = engines.map((engine) => engine.name).join(" and ");
  if (engines.length === 0) console.log("replay: no engine ran; nothing was checked");
  else {
    const parts = [`${count.PASS} passed`];
    if (count.KNOWN > 0) parts.push(`${count.KNOWN} known defects still show`);
    if (count.FAIL > 0) parts.push(`${count.FAIL} failed`);
    if (count.ERROR > 0) parts.push(`${count.ERROR} could not be judged`);
    console.log(`replay: ${scenarios.length} scenarios in ${ran}: ${parts.join(", ")}`);
    if (failures > 0) console.log(`replay: reports and pictures are in ${outDir}`);
  }
  const required = options.require.includes("all") ? ["webkit", "chrome"] : options.require;
  const absent = required.filter((name) => !engines.some((engine) => engine.name === name));
  if (absent.length > 0) {
    console.log(`replay: ${absent.join(" and ")} must run here and did not`);
    process.exit(1);
  }
  if (failures > 0) process.exit(1);
}
