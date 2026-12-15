// Drives the real Tethra window through tauri-driver (WebDriver).
// Linux CI runs this under Xvfb. The binary is a debug build, so it loads the
// Vite dev server this file starts. HOME is a throwaway directory the wrapper
// points at, so the test never touches a person's vault.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const binary = path.join(repo, "target", "debug", "tethra");

let driver;
let sshd;
let vite;

function startSshd(home) {
  const sshdBin = "/usr/sbin/sshd";
  const dir = path.join(home, "sshd");
  const ssh = path.join(home, ".ssh");
  mkdirSync(dir, { recursive: true });
  mkdirSync(ssh, { recursive: true });
  chmodSync(ssh, 0o700);
  const id = path.join(ssh, "id_ed25519");
  const hostKey = path.join(dir, "host_ed25519");
  const gen = (file) => {
    const done = spawnSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", file], { encoding: "utf8" });
    if (done.status !== 0) throw new Error(done.stderr || "ssh-keygen failed");
  };
  gen(id);
  chmodSync(id, 0o600);
  gen(hostKey);
  const config = path.join(dir, "sshd_config");
  writeFileSync(
    config,
    [
      "Port 2222",
      "ListenAddress 127.0.0.1",
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${id}.pub`,
      `PidFile ${path.join(dir, "sshd.pid")}`,
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "ChallengeResponseAuthentication no",
      "StrictModes no",
      "PrintMotd no",
      "",
    ].join("\n"),
  );
  const child = spawn(sshdBin, ["-f", config, "-D", "-e"], { stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stderr.on("data", (chunk) => {
    log += chunk.toString();
  });
  child.on("exit", (code) => {
    if (code && code !== 0) console.error(`sshd exited ${code}\n${log}`);
  });
  return child;
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.end();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

async function waitFor(label, check, budgetMs) {
  const start = Date.now();
  while (Date.now() - start < budgetMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} was not ready after ${budgetMs}ms`);
}

export const config = {
  runner: "local",
  hostname: "127.0.0.1",
  port: 4444,
  specs: ["./specs/**/*.js"],
  maxInstances: 1,
  capabilities: [
    {
      maxInstances: 1,
      // The app reports itself as "wry". WebKitWebDriver rejects webSocketUrl,
      // which WebdriverIO adds unless the classic flag is set.
      browserName: "wry",
      "wdio:enforceWebDriverClassic": true,
      "tauri:options": {
        application: path.join(here, "launch.sh"),
      },
    },
  ],
  logLevel: "warn",
  framework: "mocha",
  reporters: ["spec"],
  mochaOpts: { timeout: 180_000 },
  connectionRetryTimeout: 120_000,
  waitforTimeout: 20_000,

  async onPrepare() {
    const home = mkdtempSync(path.join(tmpdir(), "tethra-e2e-"));
    mkdirSync(path.join(home, ".local", "share"), { recursive: true });
    const envDir = path.join(repo, "target", "dev");
    mkdirSync(envDir, { recursive: true });
    writeFileSync(
      path.join(envDir, "e2e.env"),
      `TETHRA_E2E_HOME=${home}\nTETHRA_E2E_BIN=${binary}\n`,
    );
    writeFileSync(path.join(envDir, "e2e-home.txt"), home);
    sshd = startSshd(home);
    await waitFor("sshd on 127.0.0.1:2222", () => portOpen(2222), 5_000);

    // A debug build loads devUrl (127.0.0.1:1420). The frontend is not embedded
    // unless the custom-protocol feature is on, and this package does not
    // enable that feature for ordinary builds.
    vite = spawn("npm", ["run", "dev", "--prefix", path.join(repo, "apps/ui")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let viteLog = "";
    vite.stdout.on("data", (chunk) => {
      viteLog += chunk.toString();
    });
    vite.stderr.on("data", (chunk) => {
      viteLog += chunk.toString();
    });
    try {
      await waitFor("the dev server on 127.0.0.1:1420", () => portOpen(1420), 60_000);
    } catch (error) {
      vite.kill();
      throw new Error(`${error.message}\n${viteLog}`);
    }

    const driverBin = process.env.TAURI_DRIVER || "tauri-driver";
    driver = spawn(driverBin, [], { stdio: "inherit" });
    driver.on("error", (error) => {
      throw new Error(`tauri-driver did not start (${driverBin}): ${error.message}`);
    });
  },

  onComplete() {
    driver?.kill();
    sshd?.kill();
    vite?.kill();
  },
};
