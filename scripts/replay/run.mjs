// `node scripts/replay.mjs run`: replays scenarios into the mock UI in real
// browser engines and prints one verdict per scenario and engine.
//
// Engines:
//   webkit  a WKWebView in a small Swift program (macOS), built on first use
//   chrome  headless Chrome over the DevTools protocol, with a profile
//           directory of its own that is removed afterwards
// An engine that is not installed is reported SKIPPED, never passed, and
// --require makes that a failure. The two engines work through the scenarios
// side by side.
//
// The page comes from --url, or from a server this command starts on 127.0.0.1
// and stops again by process id: the production build of the mock UI, or with
// --dev the dev server.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { judge } from "./checks.mjs";
import { REPO, listScenarioFiles, readScenario, replayDirs, workDir } from "./scenario.mjs";

const PAGE_SCRIPT = path.join(REPO, "scripts", "replay", "page.js");
const PROBE_SOURCE = path.join(REPO, "scripts", "replay", "webkit-probe.swift");
const SCENARIO_LIMIT_MS = 120000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitForExit(child, limitMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), limitMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Ends a process this command started: asks first, then insists. */
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitForExit(child, 5000)) return;
  child.kill("SIGKILL");
  await waitForExit(child, 5000);
}

// ------------------------------------------------------------ the page server

async function answers(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** A port on 127.0.0.1 that nothing listens on right now. */
function freePort() {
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
 *   bundle  the production build of the mock UI, built now and served as
 *           files: what a release would ship, with nothing rebuilt mid-run
 *   dev     the dev server, for working on the UI and the harness together
 */
async function startServer(port, mode) {
  const url = `http://127.0.0.1:${port}/`;
  if (await answers(url)) {
    throw new Error(`something already answers on ${url}; pass it with --url or choose another --port`);
  }
  const ui = path.join(REPO, "apps", "ui");
  const vite = path.join(ui, "node_modules", "vite", "bin", "vite.js");
  const env = { ...process.env, VITE_TETHRA_MOCK: "1" };
  const listen = ["--host", "127.0.0.1", "--port", String(port), "--strictPort"];
  let args = listen;
  if (mode === "bundle") {
    const dist = path.join(path.dirname(workDir()), "dist-mock");
    const built = spawnSync(process.execPath, [vite, "build", "--outDir", dist, "--emptyOutDir", "--logLevel", "error"], {
      cwd: ui,
      env,
      encoding: "utf8",
    });
    if (built.status !== 0) throw new Error(`the mock bundle did not build:\n${(built.stderr || built.stdout).trim().slice(-800)}`);
    args = ["preview", "--outDir", dist, ...listen];
  }
  const child = spawn(process.execPath, [vite, ...args], { cwd: ui, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (data) => (log += data));
  child.stderr.on("data", (data) => (log += data));
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the mock server exited ${child.exitCode}: ${log.trim().slice(-400)}`);
    if (await answers(url)) return { url, child };
    await sleep(150);
  }
  await stop(child);
  throw new Error(`the mock server did not answer on ${url} within 60 s: ${log.trim().slice(-400)}`);
}

// ------------------------------------------------------------ WebKit

function webkitProbe() {
  if (process.platform !== "darwin") return { skip: "WebKit runs on macOS only" };
  if (spawnSync("swiftc", ["--version"], { stdio: "ignore" }).status !== 0) return { skip: "swiftc is not installed" };
  const dir = path.join(path.dirname(workDir()), "bin");
  const binary = path.join(dir, "webkit-probe");
  if (!existsSync(binary) || statSync(binary).mtimeMs < statSync(PROBE_SOURCE).mtimeMs) {
    mkdirSync(dir, { recursive: true });
    const built = spawnSync(
      "swiftc",
      ["-O", "-module-cache-path", path.join(dir, "swift-module-cache"), PROBE_SOURCE, "-o", binary],
      { encoding: "utf8" },
    );
    if (built.status !== 0) throw new Error(`swiftc could not build the WebKit probe:\n${built.stderr}`);
  }
  return { binary };
}

function webkitEngine(binary) {
  return {
    name: "webkit",
    async run(url, script, argFile, resultFile, pictureFile) {
      rmSync(resultFile, { force: true });
      const child = spawn(binary, [url, script, argFile, resultFile, pictureFile], {
        env: { ...process.env, REPLAY_PROBE_TIMEOUT: String(SCENARIO_LIMIT_MS / 1000) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      child.stdout.on("data", (data) => (log += data));
      child.stderr.on("data", (data) => (log += data));
      if (!(await waitForExit(child, SCENARIO_LIMIT_MS + 10000))) await stop(child);
      if (!existsSync(resultFile)) {
        const said = log.split("\n").filter((line) => /^(JS_ERROR|NAV_FAIL|TIMEOUT)/.test(line));
        throw new Error(`webkit: ${said.join(" | ").slice(0, 400) || `no result (exit ${child.exitCode})`}`);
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

async function chromeEngine(binary) {
  mkdirSync(workDir(), { recursive: true });
  const profile = mkdtempSync(path.join(workDir(), "chrome-profile-"));
  const flags = [
    "--headless=new",
    "--remote-debugging-port=0",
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
    // Nothing but 127.0.0.1: no update checks, no sync, no lookups, and every
    // other address goes to a closed local port.
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--no-pings",
    "--proxy-server=127.0.0.1:9",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    // Never the login keychain or a saved-password store.
    "--use-mock-keychain",
    "--password-store=basic",
    "--window-size=1440,900",
  ];
  // The CI runner's sandbox settings do not allow Chrome's own sandbox.
  if (process.platform === "linux" && process.env.CI) flags.push("--no-sandbox");
  const child = spawn(binary, [...flags, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });

  const cleanUp = async () => {
    await stop(child);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };

  let socket;
  try {
    const address = await new Promise((resolve, reject) => {
      let said = "";
      const timer = setTimeout(() => reject(new Error("Chrome did not announce a DevTools port within 30 s")), 30000);
      child.stderr.on("data", (data) => {
        said += data;
        const match = said.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited ${code}: ${said.trim().slice(-300)}`));
      });
    });
    socket = new WebSocket(address);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error("the DevTools socket did not open"));
    });
  } catch (error) {
    await cleanUp();
    throw error;
  }

  let nextId = 0;
  const waiting = new Map();
  const listeners = new Set();
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data);
    if (data.id && waiting.has(data.id)) {
      const { resolve, reject } = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    } else {
      for (const listener of listeners) listener(data);
    }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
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
        await send("Page.navigate", { url }, sessionId);
        await within(loaded, 30000, "loading the page");
        const expression = `(async (arg) => {\n${readFileSync(script, "utf8")}\n})(${JSON.stringify(readFileSync(argFile, "utf8"))})`;
        const answer = await within(
          send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId),
          SCENARIO_LIMIT_MS,
          "the page script",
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
      await Promise.race([send("Browser.close").catch(() => {}), sleep(3000)]);
      await waitForExit(child, 5000);
      await cleanUp();
    },
  };
}

// ------------------------------------------------------------ the run

function parseArgs(args) {
  const options = {
    engine: "all",
    url: null,
    serve: "bundle",
    // The port of the server this command starts: --port, TETHRA_REPLAY_PORT,
    // or one that is free.
    port: Number(process.env.TETHRA_REPLAY_PORT) || null,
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
    else if (arg === "--port") options.port = Number(value());
    else if (arg === "--out") options.out = path.resolve(value());
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else options.names.push(arg.replace(/\.json$/, ""));
  }
  for (const name of [options.engine, ...options.require]) {
    if (!["all", "webkit", "chrome"].includes(name)) throw new Error(`unknown engine ${name}`);
  }
  if (options.url) {
    const host = new URL(options.url).hostname;
    if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) throw new Error("--url must be a page on this machine");
  }
  return options;
}

// What the page script needs of a scenario: no recipe, no event list.
function pageArgument(scenario) {
  return JSON.stringify({
    scenario: {
      name: scenario.name,
      cols: scenario.cols,
      rows: scenario.rows,
      steps: scenario.steps.map((step) => ({
        label: step.label,
        key: step.key ?? null,
        local: Boolean(step.local),
        out: step.out ?? "",
        box: step.box ?? null,
        snap: step.snap ?? null,
      })),
    },
  });
}

export async function commandRun(args) {
  const options = parseArgs(args);
  const files = listScenarioFiles(replayDirs(options.root).scenarios);
  const scenarios = files
    .map(readScenario)
    .filter((scenario) => options.names.length === 0 || options.names.includes(scenario.name));
  for (const name of options.names) {
    if (!scenarios.some((scenario) => scenario.name === name)) throw new Error(`no scenario named ${name}`);
  }
  if (scenarios.length === 0) throw new Error("no scenarios to run");

  const outDir = options.out ?? path.join(workDir(), "run");
  mkdirSync(outDir, { recursive: true });

  const wanted = options.engine === "all" ? ["webkit", "chrome"] : [options.engine];
  const engines = [];
  const skipped = [];
  let server = null;
  const count = { PASS: 0, KNOWN: 0, FAIL: 0, ERROR: 0 };
  try {
    for (const name of wanted) {
      if (name === "webkit") {
        const probe = webkitProbe();
        if (probe.skip) skipped.push(`webkit: ${probe.skip}`);
        else engines.push(webkitEngine(probe.binary));
      } else {
        const binary = findChrome();
        if (!binary) skipped.push("chrome: no Chrome or Chromium found (set TETHRA_REPLAY_CHROME to its path)");
        else engines.push(await chromeEngine(binary));
      }
    }
    for (const line of skipped) console.log(`SKIPPED ${line}`);

    if (engines.length > 0) {
      let url = options.url;
      if (!url) {
        server = await startServer(options.port ?? (await freePort()), options.serve);
        url = server.url;
      }
      for (const scenario of scenarios) {
        const results = await Promise.all(
          engines.map(async (engine) => {
            const base = path.join(outDir, `${scenario.name}.${engine.name}`);
            const argFile = `${base}.arg.json`;
            writeFileSync(argFile, pageArgument(scenario));
            const started = Date.now();
            let verdict;
            try {
              const report = await engine.run(url, PAGE_SCRIPT, argFile, `${base}.json`, `${base}.png`);
              verdict = judge(scenario, report);
            } catch (error) {
              verdict = { verdict: "ERROR", reasons: [error.message] };
            } finally {
              rmSync(argFile, { force: true });
            }
            return { engine: engine.name, verdict, ms: Date.now() - started };
          }),
        );
        for (const { engine, verdict, ms } of results) {
          count[verdict.verdict] += 1;
          console.log(`${verdict.verdict.padEnd(5)} ${scenario.name.padEnd(34)} ${engine.padEnd(6)} ${String(ms).padStart(6)} ms`);
          for (const reason of verdict.reasons.slice(0, 8)) console.log(`      ${reason}`);
        }
      }
    }
  } finally {
    for (const engine of engines) await engine.close().catch(() => {});
    if (server) await stop(server.child);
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
