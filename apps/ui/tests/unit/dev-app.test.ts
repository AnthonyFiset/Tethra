// What scripts/dev-app.mjs puts around the real app before it starts it: a
// directory, an environment, a build configuration and the server of the page.
// The app's own half, which refuses anything else, is tested in
// apps/tauri/src-tauri/src/dev_profile.rs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

interface DevApp {
  tauriConfig(port: number): { build: { devUrl: string }; app: { windows: Record<string, unknown>[] } };
  appEnvironment(options: {
    dir: string;
    ports: { ui: number; bridge: number };
    visible: boolean;
    launcher: number;
  }): Record<string, string>;
  createProfile(dir: string): void;
  deleteProfile(dir: string): void;
  startUi(options: { port: number; dir: string }): Promise<{
    httpServer: http.Server;
    close(): Promise<void>;
  }>;
}
/** By its address at run time: a script that finds its files from its own place is not bundled. */
const script = (file: string) => import(pathToFileURL(path.resolve("scripts", file)).href);
const devApp = (await script("dev-app.mjs")) as DevApp;
const worktree = (await script("lib/worktree.mjs")) as {
  appPorts(first?: string): { ui: number; bridge: number };
  checkoutSlot(repo?: string): number;
};

const first = Number(process.env.TETHRA_APP_FIRST_PORT ?? 0);
const port = first ? first + 4 : 0;

function directory(t: TestContext): string {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "da-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return path.join(base, "a"); // Short: a socket has to fit in it.
}

describe("the dev app", () => {
  test("its page has one address, and that is a number", () => {
    const config = devApp.tauriConfig(15210);
    assert.equal(config.build.devUrl, "http://127.0.0.1:15210");
    const environment = devApp.appEnvironment({
      dir: "/p",
      ports: { ui: 15210, bridge: 15211 },
      visible: false,
      launcher: 1,
    });
    assert.ok(!JSON.stringify([config, environment]).includes("localhost"));
  });

  test("its windows are those of the app, and keep nothing on disk", () => {
    const { windows } = devApp.tauriConfig(1).app;
    const real = JSON.parse(readFileSync("apps/tauri/src-tauri/tauri.conf.json", "utf8")).app.windows;
    assert.deepEqual(
      windows,
      real.map((window: object) => ({ ...window, visible: false, focus: false, incognito: true })),
    );
  });

  test("its environment is its own, whatever the caller has", (t) => {
    process.env.SSH_AUTH_SOCK = "/agent";
    process.env.ZDOTDIR = "/dotfiles";
    t.after(() => {
      delete process.env.SSH_AUTH_SOCK;
      delete process.env.ZDOTDIR;
    });
    const environment = devApp.appEnvironment({ dir: "/p", ports: { ui: 1, bridge: 2 }, visible: false, launcher: 7 });
    for (const name of ["HOME", "CFFIXED_USER_HOME", "TMPDIR", "TMUX_TMPDIR"]) {
      assert.ok(environment[name].startsWith("/p/"), name);
    }
    assert.ok(environment.PATH.startsWith("/p/bin:"), "its `open` comes first");
    assert.equal(environment.TETHRA_DEV_WINDOW, "unseen");
    for (const name of ["SSH_AUTH_SOCK", "ZDOTDIR"]) assert.equal(environment[name], undefined);
  });

  test("its directory is for this user, and nothing else is ever deleted", (t) => {
    const dir = directory(t);
    devApp.createProfile(dir);
    const mode = (name: string) => statSync(path.join(dir, name)).mode & 0o777;
    assert.equal(mode(""), 0o700);
    for (const name of [".tethra-dev-profile", "vault-password", "bridge-token"]) assert.equal(mode(name), 0o600, name);
    assert.match(readFileSync(path.join(dir, "bridge-token"), "utf8"), /^[0-9a-f]{64}$/);
    assert.throws(() => devApp.createProfile(dir), /EEXIST/);

    const other = path.join(path.dirname(dir), "other");
    mkdirSync(other);
    assert.throws(() => devApp.deleteProfile(other), /not the directory of a dev app/);
    const link = path.join(path.dirname(dir), "link");
    symlinkSync(dir, link);
    assert.throws(() => devApp.deleteProfile(link), /not the directory of a dev app/);
    assert.ok(existsSync(other) && existsSync(dir));
    devApp.deleteProfile(dir);
    assert.ok(!existsSync(dir));
    assert.throws(() => devApp.createProfile(path.join(os.tmpdir(), "x".repeat(90))), /too long/);
  });

  test("its stand-in for `open` writes the address down", { skip: process.platform === "win32" }, (t) => {
    const dir = directory(t);
    devApp.createProfile(dir);
    execFileSync(path.join(dir, "bin", "open"), ["https://example.com/?a=1&b='$(x)'"]);
    assert.equal(readFileSync(path.join(dir, "opened"), "utf8"), "https://example.com/?a=1&b='$(x)'\n");
  });

  test("its shells find that stand-in first, login shells too", { skip: process.platform !== "darwin" }, (t) => {
    const dir = directory(t);
    devApp.createProfile(dir);
    const env = devApp.appEnvironment({ dir, ports: { ui: 1, bridge: 2 }, visible: false, launcher: 1 });
    // /etc/zprofile and /etc/profile put the directories of the system first.
    for (const shell of ["/bin/zsh", "/bin/bash"]) {
      const out = execFileSync(shell, ["-l", "-i", "-c", "command -v open"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      assert.equal(out, `${dir}/bin/open\n`, shell);
    }
  });

  test("every checkout has ports of its own, the same as those of its rig", () => {
    assert.deepEqual(worktree.appPorts("15210"), { ui: 15210, bridge: 15211 });
    assert.throws(() => worktree.appPorts("80"), /not a port/);
    const rig = execFileSync("bash", ["-c", `eval "$(sed -n '/^checkout_slot()/,/^}/p' scripts/host-rig.sh)"; ROOT=/some/checkout checkout_slot`], {
      encoding: "utf8",
    });
    assert.equal(worktree.checkoutSlot("/some/checkout"), Number(rig));
  });
});

/** Asks for one file. */
function get(at: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ agent: false, host: "127.0.0.1", port: at, path: url }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (part) => (body += part));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      })
      .on("error", reject);
  });
}

describe("the server of the dev app's page", () => {
  test("serves no secret to anybody, in no module", async (t) => {
    const dir = directory(t);
    devApp.createProfile(dir);
    // A person who signs releases has this in the environment.
    process.env.TAURI_SIGNING_PRIVATE_KEY = "signing-key-of-a-person";
    t.after(() => delete process.env.TAURI_SIGNING_PRIVATE_KEY);
    const ui = await devApp.startUi({ port, dir });
    t.after(() => ui.close());
    const at = (ui.httpServer.address() as { port: number }).port;
    const secrets = ["bridge-token", "vault-password"].map((name) => readFileSync(path.join(dir, name), "utf8"));
    secrets.push("signing-key-of-a-person");

    // Every module of the app, found the way a browser finds them.
    const seen = new Set<string>(["/", "/src/main.tsx", "/@vite/client", "/@vite/env"]);
    let environments = 0;
    for (const url of seen) {
      const { status, body } = await get(at, url);
      if (status !== 200) continue;
      if (body.includes("import.meta.env = ")) environments += 1;
      for (const secret of secrets) assert.ok(!body.includes(secret), `${url} has a secret`);
      for (const [, next] of body.matchAll(/(?:from|import|import\()\s*"(\/[^"]+)"/g)) {
        if (!next.includes("/vite/deps/")) seen.add(next);
      }
    }
    assert.ok(seen.has("/src/dev/bridge.ts") || [...seen].some((url) => url.startsWith("/src/dev/bridge.ts")), "the bridge was read");
    assert.ok(seen.size > 100, `only ${seen.size} modules were read`);
    assert.ok(environments > 0, "no module with the variables was read");

    for (const name of ["bridge-token", "vault-password"]) {
      const { status, body } = await get(at, `/@fs${path.join(dir, name)}`);
      assert.notEqual(status, 200, body);
    }
    await assert.rejects(devApp.startUi({ port: at, dir }), /already in use/, "it takes nobody else's port for its own");
  });

  test("closes also in the middle of the first load of the page", async (t) => {
    const dir = directory(t);
    devApp.createProfile(dir);
    const ui = await devApp.startUi({ port, dir });
    // The launcher deletes the directory, with the token in it, after this.
    await get((ui.httpServer.address() as { port: number }).port, "/src/main.tsx");
    const late = new Promise((resolve) => setTimeout(resolve, 10_000, "never"));
    assert.notEqual(await Promise.race([ui.close(), late]), "never");
  });
});
