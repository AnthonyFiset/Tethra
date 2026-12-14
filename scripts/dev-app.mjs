#!/usr/bin/env node
// The real app, for tests: a dev build on data of its own, which scripts can
// drive and which nobody sees. macOS only.
//
//   node scripts/dev-app.mjs up             build it, start it, unlock its vault
//   node scripts/dev-app.mjs up --visible   the same with a window to look at
//   node scripts/dev-app.mjs status         what is up, and where
//   node scripts/dev-app.mjs down           stop it and delete all it has
//
// Then: node scripts/app-drive.mjs (drive it), node scripts/app-qa.mjs (check it).
//
// The app has everything in one directory, also the home of its shells. It
// meets nothing of yours: not the data of your Tethra, not the keychain, not
// your dotfiles, not ~/.ssh, and unless --visible not your clipboard. "open"
// is a stand-in that writes the address into the file `opened`, so no browser
// starts. Without --visible there is no Dock icon, the app cannot become the
// active one, and its window is fully transparent and lets clicks through.
//
// One process, the launcher, stays behind `up`. It is the server of the page
// and the driver at once, and the parent of the app. When it ends, the app
// ends; when the app ends, it deletes the directory and ends. After two hours
// both do. The app refuses to start in any other way:
// apps/tauri/src-tauri/src/dev_profile.rs.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { startDriver } from "./lib/app-driver.mjs";
import { RUN_FILE, TOKEN_FILE, connectApp } from "./lib/running-app.mjs";
import { REPO, appDirectory, appPorts, localUrl } from "./lib/worktree.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const UI = path.join(REPO, "apps", "ui");
const TAURI = path.join(REPO, "apps", "tauri", "src-tauri");
/** What tells the directory of a profile from any other: nothing else is deleted. */
const MARKER = ".tethra-dev-profile";
/** The path of a Unix socket has 104 bytes on macOS, a closing zero included. */
const SOCKET_PATH_LIMIT = 103;
const START_TIME = 60_000;

const USAGE = `usage: node scripts/dev-app.mjs up [--visible] | status | down   [--dir DIR] [--port N]

  --visible   a window that shows, with the real clipboard and real dialogs
  --dir DIR   the app's directory (also TETHRA_APP_DIR); without it every
              checkout has its own in $TMPDIR
  --port N    the port of the page; that of the driver is the next one (also
              TETHRA_APP_FIRST_PORT). Without it every checkout has its own.
`;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --------------------------------------------------------------- the pieces

/**
 * What the build gets in place of parts of tauri.conf.json. The address of the
 * page is compiled into the app. Its windows have their web data in common, as
 * in the real app. WebKit keeps it below the home directory, and the app does
 * not go on when that is not the one of the copy.
 */
export function tauriConfig(uiPort, conf = JSON.parse(readFileSync(path.join(TAURI, "tauri.conf.json"), "utf8"))) {
  return {
    build: { devUrl: localUrl(uiPort), beforeDevCommand: "" },
    app: { windows: conf.app.windows.map((window) => ({ ...window, visible: false, focus: false })) },
  };
}

/** The whole environment of the app. Nothing of the caller's goes into it. */
export function appEnvironment({ dir, ports, visible, launcher, lang = process.env.LANG }) {
  const home = path.join(dir, "home");
  return {
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: path.join(dir, "tmp") + path.sep,
    TMUX_TMPDIR: path.join(dir, "tmux"),
    PATH: `${path.join(dir, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin`,
    SHELL: "/bin/zsh",
    LANG: lang || "en_US.UTF-8",
    USER: "tethra",
    LOGNAME: "tethra",
    TETHRA_DEV_PROFILE_DIR: dir,
    TETHRA_DEV_LAUNCHER_PID: String(launcher),
    TETHRA_DEV_UI_PORT: String(ports.ui),
    TETHRA_DEV_BRIDGE_PORT: String(ports.bridge),
    TETHRA_DEV_WINDOW: visible ? "visible" : "unseen",
  };
}

/** Makes the directory of a profile. Fails when there is something already. */
export function createProfile(dir) {
  const socket = path.join(dir, "tmux", `tmux-${process.getuid()}`, "tethra");
  if (Buffer.byteLength(socket) > SOCKET_PATH_LIMIT) {
    throw new Error(`${dir} is too long: a tmux socket in it would have more than ${SOCKET_PATH_LIMIT} bytes`);
  }
  mkdirSync(path.dirname(dir), { recursive: true });
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700); // whatever the umask took away
  for (const name of ["data", "cache", "home", "tmp", "tmux", "logs", "bin"]) mkdirSync(path.join(dir, name), { mode: 0o700 });
  const secret = () => randomBytes(32).toString("hex");
  for (const [name, text] of [
    [MARKER, ""],
    ["vault-password", secret()],
    [TOKEN_FILE, secret()],
  ]) {
    writeFileSync(path.join(dir, name), text, { mode: 0o600, flag: "wx" });
  }
  // Prompts without the name of this account or this Mac, for pictures. And the
  // stand-ins first: /etc/zprofile and /etc/profile put the programs of the
  // system in front of them, and `open` in a shell would start the browser.
  const shared = `unset HISTFILE\nexport PATH="${path.join(dir, "bin")}:$PATH"\n`;
  writeFileSync(path.join(dir, "home", ".zshrc"), `${shared}PROMPT='%1~ %# '\n`);
  for (const name of [".bash_profile", ".bashrc"]) writeFileSync(path.join(dir, "home", name), `${shared}PS1='\\w\\$ '\n`);
  writeFileSync(path.join(dir, "bin", "open"), `#!/bin/sh\nprintf '%s\\n' "$@" >>"${path.join(dir, "opened")}"\n`, {
    mode: 0o700,
  });
}

/** Deletes the directory of a profile, and no other. */
export function deleteProfile(dir) {
  const own = lstatSync(dir, { throwIfNoEntry: false });
  if (!own) return;
  if (!own.isDirectory() || !existsSync(path.join(dir, MARKER))) throw new Error(`${dir} is not the directory of a dev app`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Serves the page with the app's real backend; resolves when it does. */
export async function startUi({ port, dir }) {
  const { createServer } = await import(pathToFileURL(path.join(UI, "node_modules", "vite", "dist", "node", "index.js")).href);
  const server = await createServer({
    root: UI,
    configFile: path.join(UI, "vite.config.ts"),
    // Not the one of other dev servers of this checkout.
    cacheDir: path.join(dir, "vite"),
    logLevel: "warn",
    server: {
      host: "127.0.0.1",
      port,
      strictPort: true,
      fs: { strict: true, allow: [UI, path.join(dir, "vite")] },
    },
  });
  // Rejects when the port is taken: whoever has it is not asked for anything.
  await server.listen();
  // Vite waits for ever when it is closed while it looks through the first
  // modules of a page. Whoever closes this goes on, and ends soon after.
  return { httpServer: server.httpServer, close: () => Promise.race([server.close(), pause(2000)]) };
}

const commandOf = (pid) => spawnSync("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

/** Reads a process number that a file of the profile holds; undefined when it is another process by now. */
function runningAs(file, isOurs) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const pid = file.endsWith(".json") ? JSON.parse(text).launcher : Number(text);
  return Number.isInteger(pid) && pid > 1 && isOurs(commandOf(pid)) ? pid : undefined;
}
const launcherOf = (dir) =>
  runningAs(path.join(dir, RUN_FILE), (command) => command.includes(`${SCRIPT} launcher `) && command.includes(` ${dir} `));
const appOf = (dir) => runningAs(path.join(dir, "app.pid"), (command) => command.startsWith(path.join(dir, "tethra")));

async function stopProcess(pid, alive) {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!alive()) return;
    process.kill(pid, signal);
    for (let i = 0; i < 60 && alive(); i++) await pause(50);
  }
}

/** Ends the app and the tmux servers in its directory, and deletes that. */
async function cleanUp(dir) {
  const app = appOf(dir);
  if (app !== undefined) await stopProcess(app, () => appOf(dir) === app);
  const sockets = path.join(dir, "tmux", `tmux-${process.getuid()}`);
  for (const name of existsSync(sockets) ? readdirSync(sockets) : []) {
    const tmux = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"].find((file) => existsSync(file));
    if (tmux) spawnSync(tmux, ["-S", path.join(sockets, name), "kill-server"], { env: {} });
  }
  deleteProfile(dir);
}

// ------------------------------------------------------------- the launcher

/** The process behind `up`. It tells its parent how the start went. */
async function launcher(dir, ports, visible) {
  let driver;
  let ui;
  let ending;
  const end = (reason) =>
    (ending ??= (async () => {
      console.log(`launcher: ending: ${reason}`);
      rmSync(path.join(dir, RUN_FILE), { force: true });
      const app = appOf(dir);
      if (app !== undefined) await stopProcess(app, () => appOf(dir) === app);
      await Promise.allSettled([driver?.close(), ui?.close()]);
      await cleanUp(dir);
      process.exit(0);
    })());
  const fail = (error) => {
    if (process.connected) process.send({ error: error.stack ?? String(error) }, () => void end("the start failed"));
    else void end(error.stack ?? String(error));
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => void end(signal));
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  // `up` was interrupted. Afterwards it is this process that lets go.
  let started = false;
  process.on("disconnect", () => started || void end("nobody waits for the app"));

  try {
    const origin = localUrl(ports.ui);
    driver = await startDriver({ port: ports.bridge, token: readFileSync(path.join(dir, TOKEN_FILE), "utf8"), origin });
    ui = await startUi({ port: ports.ui, dir });
    const log = openSync(path.join(dir, "logs", "app.log"), "w", 0o600);
    const app = spawn(path.join(dir, "tethra"), [], {
      cwd: path.join(dir, "home"),
      env: appEnvironment({ dir, ports, visible, launcher: process.pid }),
      stdio: ["ignore", log, log],
    });
    const gone = new Promise((_, reject) => {
      app.on("error", reject);
      app.on("exit", (code, signal) => {
        if (process.connected) reject(new Error(`the app ended (${signal ?? code})`));
        else void end(`the app ended (${signal ?? code})`);
      });
    });
    const ready = async () => {
      for (const deadline = Date.now() + START_TIME; !driver.connected(); await pause(100)) {
        if (Date.now() > deadline) throw new Error("the page did not connect");
      }
      const { ok, value } = await driver.run("return dev.presence()");
      if (!ok) throw new Error(value);
      const presence = JSON.parse(value);
      if (!visible && (presence.dockIcon || presence.active || presence.windowsInTheWay > 0)) {
        throw new Error(`the app can be seen: ${value}`);
      }
    };
    await Promise.race([ready(), gone]);
    writeFileSync(path.join(dir, RUN_FILE), JSON.stringify({ launcher: process.pid, app: app.pid, ...ports, visible }), {
      mode: 0o600,
    });
    started = true;
    process.send({ ready: true }, () => process.disconnect());
  } catch (error) {
    fail(error);
  }
}

// -------------------------------------------------------------- the commands

async function up(dir, ports, visible) {
  if (process.platform !== "darwin") throw new Error("the dev app is for macOS");
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    throw new Error(`there is something in ${dir} already: node scripts/dev-app.mjs down`);
  }
  const cargo = spawnSync(
    "cargo",
    ["build", "-p", "tethra", "--bin", "tethra", "--features", "dev-profile", "--locked", "--message-format", "json-render-diagnostics"],
    {
      cwd: REPO,
      env: { ...process.env, TAURI_CONFIG: JSON.stringify(tauriConfig(ports.ui)) },
      encoding: "utf8",
      maxBuffer: 1 << 30,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  if (cargo.status !== 0) throw new Error("the build failed");
  const built = cargo.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .find((message) => message.reason === "compiler-artifact" && message.target.name === "tethra" && message.executable);
  if (!built) throw new Error("cargo names no program");

  createProfile(dir);
  try {
    // Its own copy: the next build of this checkout must not replace a program
    // that runs, and by its path it is told from every other Tethra.
    copyFileSync(built.executable, path.join(dir, "tethra"), constants.COPYFILE_FICLONE);
    const log = openSync(path.join(dir, "logs", "launcher.log"), "w", 0o600);
    const child = spawn(
      process.execPath,
      [SCRIPT, "launcher", dir, String(ports.ui), String(ports.bridge), visible ? "visible" : "unseen"],
      {
        cwd: REPO,
        detached: true,
        // Vite serves what is in some variables; here there are none to serve.
        env: { HOME: path.join(dir, "home"), TMPDIR: path.join(dir, "tmp"), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        stdio: ["ignore", log, log, "ipc"],
      },
    );
    const answer = await new Promise((resolve) => {
      child.once("message", resolve);
      child.once("error", (error) => resolve({ error: error.message }));
      child.once("exit", () => resolve({ error: "the launcher ended" }));
    });
    if (answer.error) {
      const tail = ["launcher.log", "app.log"].map((name) => {
        const file = path.join(dir, "logs", name);
        const text = existsSync(file) ? readFileSync(file, "utf8") : "";
        return `--- ${name}\n${text.split("\n").slice(-30).join("\n")}`;
      });
      if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
      throw new Error(`${answer.error}\n${tail.join("\n")}`);
    }
    child.unref();
  } catch (error) {
    await cleanUp(dir);
    throw error;
  }
  console.log(`dev-app: up in ${dir}, page ${localUrl(ports.ui)}`);
}

async function down(dir) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    console.log("dev-app: nothing is up");
    return;
  }
  const pid = launcherOf(dir);
  if (pid !== undefined) {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 300 && launcherOf(dir) === pid; i++) await pause(50);
  }
  // Also what a launcher left that was killed outright.
  await cleanUp(dir);
  console.log("dev-app: down");
}

async function status(dir) {
  const pid = launcherOf(dir);
  if (pid === undefined) {
    console.log(`dev-app: nothing is up in ${dir}`);
    process.exitCode = 1;
    return;
  }
  const run = JSON.parse(readFileSync(path.join(dir, RUN_FILE), "utf8"));
  const { connected } = await connectApp(dir).status();
  console.log(JSON.stringify({ dir, ...run, connected }, null, 2));
}

async function main(args) {
  if (args[0] === "launcher") {
    const [, dir, ui, bridge, window] = args;
    return launcher(dir, { ui: Number(ui), bridge: Number(bridge) }, window === "visible");
  }
  let dir;
  let port;
  let visible = false;
  let command;
  const usage = (problem) => {
    process.stderr.write(`dev-app: ${problem}\n\n${USAGE}`);
    process.exit(2);
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dir") dir = args[++i] ?? usage("--dir needs a directory");
    else if (args[i] === "--port") port = args[++i] ?? usage("--port needs a number");
    else if (args[i] === "--visible") visible = true;
    else if (args[i] === "--help" || args[i] === "-h") return void process.stdout.write(USAGE);
    else if (args[i].startsWith("-") || command !== undefined) usage(`unknown argument ${JSON.stringify(args[i])}`);
    else command = args[i];
  }
  const root = appDirectory(dir);
  if (command === "up") return up(root, appPorts(port), visible);
  if (command === "down") return down(root);
  if (command === "status") return status(root);
  usage(command === undefined ? "up, status or down?" : `unknown command ${JSON.stringify(command)}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === SCRIPT) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`dev-app: ${error.message}`);
    process.exit(1);
  });
}
