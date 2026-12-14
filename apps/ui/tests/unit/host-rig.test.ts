// scripts/host-rig.sh: an SSH host on the developer's own Mac. What matters
// most is what it does not touch, so the tests ask for that first: which
// directories it takes and deletes, and which processes it ends.
//
// The tests at the end start the Mac's sshd on 127.0.0.1. They run when
// TETHRA_TEST_RIG names a directory for their rigs, and not in every `npm
// test`. scripts/qa-rig.sh names one, and takes down what is left in there when
// these tests do not get to their end.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test, type TestContext } from "node:test";

const SCRIPT = path.resolve("scripts/host-rig.sh");
const MARKER = ".tethra-host-rig";
const noBash = spawnSync("bash", ["-c", "true"]).status === 0 ? false : "there is no bash here";
// As in a sandbox on a Mac. The script touches no rig then.
const noPs = spawnSync("ps", ["-o", "pid=", "-p", String(process.pid)]).status === 0 ? false : "ps does not run here";

const given = process.env.TETHRA_TEST_RIG || undefined;
// Short names: a tmux socket inside a rig has to fit into 103 bytes.
const scratch = realpathSync(given ?? mkdtempSync(path.join(os.tmpdir(), "hr-")));
// Whoever gave it looks into it once more before it is deleted.
if (given === undefined) after(() => rmSync(scratch, { recursive: true, force: true }));
let made = 0;
/** A directory name that nothing has used yet. */
const freshDir = (): string => path.join(scratch, `r${++made}`);

const FIRST_PORT = process.env.TETHRA_RIG_FIRST_PORT;

function rig(args: string[], env: Record<string, string> = {}, cwd?: string) {
  const inherited = { ...process.env };
  for (const name of Object.keys(inherited)) if (name.startsWith("TETHRA_RIG_")) delete inherited[name];
  // From a shell that waits for it in that directory, as when it is typed.
  const done = spawnSync("bash", ["-c", 'bash "$@"; exit $?', "-", SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...inherited, TMPDIR: scratch, ...env },
    cwd,
    timeout: 60_000,
  });
  return { code: done.status, out: done.stdout, err: done.stderr, all: done.stdout + done.stderr };
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what: string, holds: () => boolean, limit = 8000): Promise<void> {
  const deadline = Date.now() + limit;
  while (!holds()) {
    if (Date.now() > deadline) assert.fail(`waited ${limit} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A process that has nothing to do with any rig, ended after the test. */
function bystander(t: TestContext): number {
  const child = spawn("sleep", ["120"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return child.pid!;
}

describe("scripts/host-rig.sh", { skip: noBash }, () => {
  test("a command line it does not understand changes nothing", () => {
    const before = readdirSync(scratch);
    const wrong = [
      [],
      ["start"],
      ["up", "--fast"],
      ["up", "now"],
      ["env", "now"],
      ["--dir"],
      ["up", "--dir", ""],
      ["down", "--dir", "."],
      ["down", "--dir", "/"],
      ["up", "--port"],
      ["up", "--port", "ssh"],
      ["up", "--port", "22"],
      ["up", "--port", "65535"],
      ["drop", "all"],
      ["drop", "1", "2"],
    ];
    for (const args of wrong) {
      const { code, err } = rig(args);
      assert.equal(code, 2, `${JSON.stringify(args)}: ${err}`);
      assert.match(err, /^host-rig: .+\n\nusage: /, JSON.stringify(args));
    }
    assert.deepEqual(readdirSync(scratch), before);
  });

  test("every checkout has a rig of its own", () => {
    /** The directory that the script of a checkout means without being told one. */
    const ownRig = (checkout: string): string => {
      const script = path.join(checkout, "scripts/host-rig.sh");
      const env = { ...process.env, TMPDIR: scratch, TETHRA_RIG_DIR: "" };
      const done = spawnSync("bash", [script, "down"], { encoding: "utf8", env });
      const dir = /there is no rig in (.+)\n/.exec(done.stdout)?.[1];
      assert.ok(dir, done.stdout + done.stderr);
      return dir;
    };
    const checkouts = ["one", "two"].map((name) => {
      const checkout = path.join(scratch, "checkouts", name);
      mkdirSync(path.join(checkout, "scripts"), { recursive: true });
      copyFileSync(SCRIPT, path.join(checkout, "scripts/host-rig.sh"));
      return checkout;
    });
    const [one, two] = checkouts.map(ownRig);
    assert.match(one, new RegExp(`^${scratch}/tethra-rig-\\d{2,3}$`));
    assert.notEqual(one, two);
    // It is the same checkout by whatever way one gets there.
    const link = path.join(scratch, "checkouts", "link");
    symlinkSync(checkouts[0], link);
    assert.equal(ownRig(link), one);
  });

  test("where there is no rig it says so, and down has nothing to do", () => {
    const dir = freshDir();
    for (const command of ["env", "drop"]) {
      const { code, out, err } = rig([command, "--dir", dir]);
      assert.equal(code, 1, command);
      assert.equal(out, "", command);
      assert.match(err, /no rig is up in .*: scripts\/host-rig\.sh up/, command);
    }
    assert.deepEqual(rig(["status", "--dir", dir]), { code: 1, out: "", err: "no rig is up\n", all: "no rig is up\n" });
    assert.equal(rig(["status"]).code, 1);
    const down = rig(["down", "--dir", dir]);
    assert.equal(down.code, 0, down.all);
    assert.match(down.all, /there is no rig in /);
    assert.equal(existsSync(dir), false);
  });

  test("status shows what a run that was killed has left", { skip: noPs }, () => {
    // scripts/qa-rig.sh has one rig beside the others, and those of these
    // tests one level further down.
    const left = [path.join(scratch, "rig-qa-123"), path.join(scratch, "hr-a1B2c3", "r7")];
    for (const dir of left) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, MARKER), "");
    }
    const status = rig(["status"]);
    assert.equal(status.code, 1);
    const line = (dir: string) => `${dir}: down, but not cleaned up: scripts/host-rig.sh down --dir ${dir}\n`;
    assert.equal(status.out, left.map(line).join(""));
    for (const dir of left) assert.equal(rig(["down", "--dir", dir]).code, 0);
    assert.equal(rig(["status"]).out, "");
  });

  test("a directory that is not a rig is neither used nor deleted", () => {
    const dir = freshDir();
    mkdirSync(dir);
    writeFileSync(path.join(dir, "notes.txt"), "mine");
    const link = freshDir();
    symlinkSync(dir, link);
    for (const target of [dir, link]) {
      for (const command of ["up", "down"]) {
        const { code, err } = rig([command, "--dir", target]);
        assert.equal(code, 1, `${command} ${target}`);
        assert.match(err, /is not a rig/, `${command} ${target}`);
      }
    }
    assert.deepEqual(readdirSync(dir), ["notes.txt"]);
    assert.equal(readFileSync(path.join(dir, "notes.txt"), "utf8"), "mine");
  });

  test("up refuses a place that a rig cannot work in", () => {
    const long = path.join(scratch, "x".repeat(90));
    const tooLong = rig(["up", "--dir", long]);
    assert.equal(tooLong.code, 1);
    assert.match(tooLong.err, /too long for a tmux socket/);
    const spaced = rig(["up", "--dir", path.join(scratch, "my rig")]);
    assert.equal(spaced.code, 1);
    assert.match(spaced.err, /only letters, digits and/);
    const nowhere = rig(["up", "--dir", path.join(scratch, "none", "r")]);
    assert.equal(nowhere.code, 1);
    assert.match(nowhere.err, /there is no directory /);
    assert.deepEqual(readdirSync(scratch).filter((name) => /^(x+|my rig|none)$/.test(name)), []);
  });

  test("where ps does not run it says so, and leaves a rig as it is", (t) => {
    // A rig that is up would pass for one that is down: its directory would go
    // and its sshd would stay.
    const dir = freshDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(dir);
    writeFileSync(path.join(dir, MARKER), "");
    const bin = freshDir();
    mkdirSync(bin);
    // Nor does ssh-keygen: should up go on, it gets to no sshd.
    for (const name of ["ps", "ssh-keygen"]) writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 71\n", { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}` };
    const says = /^host-rig: ps does not run here/;
    for (const command of ["up", "env", "status", "drop", "down"]) {
      const { code, out, err } = rig([command, "--dir", dir], env);
      assert.deepEqual([code, out], [1, ""], command);
      assert.match(err, says, command);
    }
    assert.deepEqual(readdirSync(dir), [MARKER]);
    // Where there is none, up starts none. (It never does on another system.)
    const none = freshDir();
    assert.match(rig(["up", "--dir", none], env).err, process.platform === "darwin" ? says : /the sshd of macOS/);
    assert.equal(existsSync(none), false);
  });

  test("down ends no process that only has a number the rig once had", { skip: noPs }, (t) => {
    const dir = freshDir();
    mkdirSync(path.join(dir, "sessions"), { recursive: true });
    writeFileSync(path.join(dir, MARKER), "");
    // The sshd and one session ended long ago, and other programs of this
    // user have been given their numbers since.
    const [first, second] = [bystander(t), bystander(t)];
    writeFileSync(path.join(dir, "sshd.pid"), `${first}\n`);
    const session = path.join(dir, "sessions", String(second));
    writeFileSync(session, "");
    const before = new Date(Date.now() - 60_000);
    utimesSync(session, before, before);

    assert.equal(rig(["env", "--dir", dir]).code, 1);
    const down = rig(["down", "--dir", dir]);
    assert.equal(down.code, 0, down.all);
    assert.equal(existsSync(dir), false);
    assert.ok(isAlive(first), "the process that has the sshd's old number was ended");
    assert.ok(isAlive(second), "the process that has the session's old number was ended");
  });
});

// ------------------------------------------------- with the Mac's own sshd

const notAsked = given === undefined ? "starts an sshd on this Mac: scripts/qa-rig.sh runs these" : false;

interface Rig {
  dir: string;
  port: number;
  bashPort: number;
  user: string;
  key: string;
  fingerprint: string;
}

/** What `env` prints, read by a shell as it is meant to be. */
function readEnv(text: string): Rig {
  const names = ["DIR", "PORT", "BASH_PORT", "USER", "KEY", "FINGERPRINT"];
  const print = names.map((name) => `"$TETHRA_RIG_${name}"`).join(" ");
  const done = spawnSync("bash", ["-euc", `${text}\nprintf '%s\\n' ${print}`], { encoding: "utf8", env: {} });
  assert.equal(done.status, 0, done.stderr);
  const [dir, port, bashPort, user, key, fingerprint] = done.stdout.split("\n");
  return { dir, port: Number(port), bashPort: Number(bashPort), user, key, fingerprint };
}

const portOption = FIRST_PORT === undefined ? [] : ["--port", FIRST_PORT];

/** The processes whose command line matches. */
const processes = (pattern: string): number[] =>
  spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);

/** Every sshd that was started for this directory, whether the rig knows of it or not. */
const sshdsOf = (dir: string): number[] => processes(`sshd -D -e -f ${dir}/etc/sshd_config`);

/** Nothing of a rig may be left after a test, and so that is tested as well. */
function clearAway(dir: string): void {
  const { code, all } = rig(["down", "--dir", dir]);
  assert.equal(code, 0, all);
}

function up(t: TestContext, dir = freshDir(), more: string[] = [], env: Record<string, string> = {}): Rig {
  // Before anything else: whatever goes wrong, the rig goes.
  t.after(() => clearAway(dir));
  const started = rig(["up", "--dir", dir, ...portOption, ...more], env);
  assert.equal(started.code, 0, started.all);
  const printed = rig(["env", "--dir", dir]);
  assert.equal(printed.code, 0, printed.err);
  const told = readEnv(printed.out);
  assert.equal(told.dir, dir);
  return told;
}

/** The script in a process group of its own. A signal to the group reaches
 * what the script has called as well, as Ctrl-C does in a terminal. */
function startInGroup(args: string[], env: Record<string, string> = {}) {
  const child = spawn("bash", [SCRIPT, ...args], { detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  const ended = new Promise((resolve) => child.on("exit", (code, signal) => resolve(signal ?? code)));
  return { child, ended, signal: (name: NodeJS.Signals) => process.kill(-child.pid!, name) };
}

/** The options of a client that looks at nothing of the person who runs it. */
const clientOptions = (host: Rig): string[] => [
  ...["-F", "/dev/null", "-i", host.key],
  ...["IdentitiesOnly=yes", "IdentityAgent=none", "BatchMode=yes", "LogLevel=ERROR"].flatMap((o) => ["-o", o]),
  ...["-o", `UserKnownHostsFile=${host.dir}/etc/known_hosts`, "-o", "GlobalKnownHostsFile=/dev/null"],
];

const sshArguments = (host: Rig, port: number, command: string | null, more: string[] = []): string[] => [
  ...clientOptions(host),
  ...more,
  ...["-p", String(port), "127.0.0.1"],
  ...(command === null ? [] : [command]),
];

function ask(host: Rig, port: number, command: string, more: string[] = []): string {
  const done = spawnSync("/usr/bin/ssh", ["-n", ...sshArguments(host, port, command, more)], {
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(done.status, 0, `${command}: ${done.stderr}`);
  return done.stdout;
}

/** A client that stays connected. Its exit code is what `ended` resolves to. */
function connect(t: TestContext, host: Rig, port: number, command: string | null, more: string[] = []) {
  const client: ChildProcess = spawn("/usr/bin/ssh", sshArguments(host, port, command, more), {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => client.kill("SIGKILL"));
  let out = "";
  client.stdout!.on("data", (chunk) => (out += chunk));
  const ended = new Promise<number | null>((resolve) => client.on("close", (code) => resolve(code)));
  return { client, ended, out: () => out };
}

const accepts = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("connect", () => (socket.destroy(), resolve(true)));
    socket.on("error", () => resolve(false));
  });

/** Has a port of 127.0.0.1 taken until the test ends. The rig of another
 * checkout may have it already, which is as good. */
function occupy(t: TestContext, port: number): Promise<void> {
  const server = net.createServer((socket) => socket.destroy());
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve, reject) => {
    server.on("error", (err: NodeJS.ErrnoException) => (err.code === "EADDRINUSE" ? resolve() : reject(err)));
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

const listenerOf = (host: Rig): number => Number(readFileSync(path.join(host.dir, "sshd.pid"), "utf8"));

/** The processes that serve the rig's connections, one each, as status prints them. */
function connectionsOf(host: Rig): number[] {
  const { out } = rig(["status", "--dir", host.dir]);
  const [, count, list] = /^  connections: (\d+)(?: \(([\d, ]+)\))?$/m.exec(out) ?? assert.fail(out);
  const pids = list === undefined ? [] : list.split(", ").map(Number);
  assert.equal(pids.length, Number(count), out);
  return pids;
}

describe("a host rig that is up", { skip: noBash || notAsked }, () => {
  test("its sessions live in the rig and know nothing of who started it", (t) => {
    const host = up(t, freshDir(), [], { RIG_CANARY: "the starter's", SSH_AUTH_SOCK: "/nowhere", ZDOTDIR: "/nowhere" });
    for (const [port, shell] of [
      [host.port, "zsh"],
      [host.bashPort, "bash"],
    ] as const) {
      const names = ["SHELL", "HOME", "PWD", "TMPDIR", "TMUX_TMPDIR", "TETHRA_RIG", "SHLVL"];
      const seen = ask(host, port, `printf '%s\\n' ${names.map((name) => `"$${name}"`).join(" ")}`);
      assert.deepEqual(seen.trimEnd().split("\n"), [
        `/bin/${shell}`,
        `${host.dir}/home`,
        `${host.dir}/home`,
        `${host.dir}/tmp`,
        `${host.dir}/${shell}`,
        "1",
        "1",
      ]);
      // The shell that runs a command is the port's, not the account's.
      assert.equal(ask(host, port, 'echo "${ZSH_VERSION:+zsh}${BASH_VERSION:+bash}"'), `${shell}\n`);
      // Nothing of the one who started it, of sshd's own doing or of the detour.
      const left = ["RIG_CANARY", "SSH_AUTH_SOCK", "ZDOTDIR", "SSH_ORIGINAL_COMMAND", "MAIL"];
      const unset = left.map((name) => `"\${${name}-unset}"`).join(" ");
      assert.equal(ask(host, port, `echo ${unset}`), `${left.map(() => "unset").join(" ")}\n`);
      // "cd -" does not lead out of the rig, into the home that sshd starts in.
      assert.match(ask(host, port, 'echo "${OLDPWD-unset}"'), new RegExp(`^(unset|${host.dir}/home)\n$`));
    }
    // Files are served from the rig's home as well, not from the account's.
    const sftp = spawnSync("/usr/bin/sftp", ["-q", ...clientOptions(host), "-P", String(host.port), "-b", "-", "127.0.0.1"], {
      input: "pwd\n",
      encoding: "utf8",
    });
    assert.match(sftp.stdout, new RegExp(`Remote working directory: ${host.dir}/home\\n`));
  });

  test("each port has tmux servers of its own", (t) => {
    const host = up(t);
    // A tmux server gives every pane the shell that it was itself started
    // with. One server for both would put zsh behind the port of bash.
    const start = "tmux -L tethra new-session -d -s one && tmux -L tethra show-options -gv default-shell";
    assert.equal(ask(host, host.port, start), "/bin/zsh\n");
    assert.equal(ask(host, host.bashPort, start), "/bin/bash\n");
    const status = rig(["status", "--dir", host.dir]).out;
    assert.match(status, /tmux -L tethra behind zsh: one\n.*tmux -L tethra behind bash: one\n/);
  });

  test("it is reached on 127.0.0.1 with its own key, and says who it is", (t) => {
    const host = up(t);
    assert.equal(host.bashPort, host.port + 1);
    const config = spawnSync("/usr/sbin/sshd", ["-T", "-f", `${host.dir}/etc/sshd_config`], { encoding: "utf8" });
    assert.equal(config.status, 0, config.stderr);
    const effective = config.stdout.split("\n");
    // OpenSSH prints this one keyword with its capitals. The rest of -T is lower case.
    const listens = effective
      .filter((line) => line.toLowerCase().startsWith("listenaddress"))
      .map((line) => line.toLowerCase());
    assert.deepEqual(listens.sort(), [host.port, host.bashPort].map((port) => `listenaddress 127.0.0.1:${port}`));
    // What sshd would read in ~/.ssh, run from there or put there.
    // The keys file is one field of the line. A newer sshd prints the
    // directory without the /private prefix macOS puts on /var.
    const keysFile = `${host.dir}/etc/authorized_keys`;
    const keysLines = effective.filter((line) => line.toLowerCase().startsWith("authorizedkeysfile"));
    const keysText = keysLines.join("\n").replaceAll('"', "");
    assert.ok(
      [keysFile, keysFile.replace(/^\/private/, "")].some((path) => keysText.includes(path)),
      `sshd authorized keys: ${JSON.stringify(keysLines)}`,
    );
    // sshd -T on Linux prints these in lower case. macOS prints the keyword
    // as it was written, and leaves out a default it was not asked to change.
    const folded = effective.map((line) => line.toLowerCase());
    const flags = [
      "authorizedkeyscommand none",
      "permituserrc no",
      "permituserenvironment no",
      "allowagentforwarding no",
      "hostbasedauthentication no",
      "passwordauthentication no",
      "kbdinteractiveauthentication no",
    ];
    const wrong = flags.flatMap((want) => {
      const keyword = want.slice(0, want.indexOf(" "));
      const lines = folded.filter((line) => line === keyword || line.startsWith(`${keyword} `));
      if (lines.length === 0 || lines.includes(want)) return [];
      return [`${want}, sshd says ${lines.join(" | ")}`];
    });
    assert.deepEqual(wrong, []);
    const shown = spawnSync("ssh-keygen", ["-lf", `${host.dir}/etc/host_ed25519.pub`], { encoding: "utf8" });
    assert.equal(shown.stdout.split(" ")[1], host.fingerprint);
    assert.equal(host.key, `${host.dir}/etc/client_ed25519`);
    // Another key of the same account is not let in.
    const other = path.join(scratch, "other-key");
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", other]);
    const refused = spawnSync("/usr/bin/ssh", ["-n", ...sshArguments({ ...host, key: other }, host.port, "true")], {
      encoding: "utf8",
    });
    assert.equal(refused.status, 255);
    assert.match(refused.stderr, /Permission denied \(publickey\)/);
  });

  test("a second up leaves it as it is, and status shows it", (t) => {
    const host = up(t);
    const held = connect(t, host, host.port, "echo in; sleep 60");
    return until("the held connection", () => held.out() === "in\n").then(() => {
      const pid = listenerOf(host);
      const again = rig(["up", "--dir", host.dir]);
      assert.equal(again.code, 0, again.all);
      assert.match(again.all, /already up/);
      assert.equal(listenerOf(host), pid);
      const status = rig(["status"]);
      assert.equal(status.code, 0, status.all);
      assert.equal(status.out, rig(["status", "--dir", host.dir]).out);
      assert.ok(status.out.includes(`${host.dir}: up`), status.out);
      assert.ok(status.out.includes(`127.0.0.1:${host.port}`), status.out);
      assert.match(status.out, /connections: 1 \(\d+\)/);
      assert.equal(held.client.exitCode, null);
    });
  });

  test("two rigs have their own ports, and a port that is taken is passed over", async (t) => {
    const one = up(t);
    const two = up(t, freshDir(), ["--port", String(one.port)]);
    assert.ok(two.port > one.port, `both are at ${one.port}`);
    assert.notEqual(listenerOf(one), listenerOf(two));
    // The second of a pair counts as well.
    await occupy(t, two.port + 3);
    const three = up(t, freshDir(), ["--port", String(two.port + 2)]);
    assert.ok(three.port > two.port + 2, `port ${two.port + 3} was taken`);
    for (const host of [one, two, three]) {
      assert.equal(ask(host, host.port, "echo $TMUX_TMPDIR"), `${host.dir}/zsh\n`);
      assert.equal(ask(host, host.bashPort, "echo $TMUX_TMPDIR"), `${host.dir}/bash\n`);
    }
  });

  test("an up that finds no port leaves nothing behind", async (t) => {
    const first = up(t);
    const { port } = first;
    rig(["down", "--dir", first.dir]);
    for (let pair = 0; pair < 5; pair += 1) await occupy(t, port + 2 * pair);
    const dir = freshDir();
    const failed = rig(["up", "--dir", dir, "--port", String(port)]);
    assert.equal(failed.code, 1);
    assert.match(failed.err, /no two free ports/);
    assert.equal(existsSync(dir), false);
  });

  test("an up that is interrupted takes back the sshd that it has only just started", async (t) => {
    const dir = freshDir();
    t.after(() => clearAway(dir));
    // sshd writes its number down when it has read its key. Here it does not
    // get to that: it waits for somebody to write the key into a pipe.
    const bin = freshDir();
    mkdirSync(bin);
    const keygen = `#!/bin/bash
      /usr/bin/ssh-keygen "$@" || exit
      if [[ "\${!#}" == */host_ed25519 ]]; then rm "\${!#}"; mkfifo -m 600 "\${!#}"; fi\n`;
    writeFileSync(path.join(bin, "ssh-keygen"), keygen, { mode: 0o755 });

    const starting = startInGroup(["up", "--dir", dir, ...portOption], { PATH: `${bin}:${process.env.PATH}` });
    await until("the sshd", () => sshdsOf(dir).length > 0);
    const [pid] = sshdsOf(dir);
    t.after(() => isAlive(pid) && process.kill(pid, "SIGKILL"));
    assert.equal(existsSync(path.join(dir, "sshd.pid")), false);

    // Again after a while, as a person does: bash forgets an interrupt that
    // comes when the program that it waits for is about to start.
    const again = setInterval(() => isAlive(starting.child.pid!) && starting.signal("SIGINT"), 700);
    t.after(() => clearInterval(again));
    starting.signal("SIGINT");
    assert.equal(await starting.ended, 130);
    clearInterval(again);
    assert.equal(isAlive(pid), false, "the sshd is still there");
    assert.equal(existsSync(dir), false);
  });

  test("one call at a time works on a rig", async (t) => {
    const dir = freshDir();
    t.after(() => sshdsOf(dir).forEach((pid) => process.kill(pid, "SIGKILL")));
    t.after(() => clearAway(dir));

    // The first is held up where it makes the keys.
    const bin = freshDir();
    mkdirSync(bin);
    const go = path.join(bin, "go");
    t.after(() => writeFileSync(go, ""));
    const keygen = `#!/bin/bash\nuntil [[ -e ${go} ]]; do sleep 0.02; done\nexec /usr/bin/ssh-keygen "$@"\n`;
    writeFileSync(path.join(bin, "ssh-keygen"), keygen, { mode: 0o755 });
    const first = startInGroup(["up", "--dir", dir, ...portOption], { PATH: `${bin}:${process.env.PATH}` });
    await until("the first call", () => existsSync(path.join(dir, "etc")));
    // Another up leaves it alone, and down waits until it is done.
    const second = rig(["up", "--dir", dir, ...portOption]);
    assert.deepEqual([second.err, second.code], [`host-rig: another call is at work in ${dir}\n`, 1]);
    const down = startInGroup(["down", "--dir", dir]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(go, "");
    assert.deepEqual(await Promise.all([first.ended, down.ended]), [0, 0]);
    assert.deepEqual([existsSync(dir), sshdsOf(dir)], [false, []]);

    // Two at the same moment. The second may be late, and find the rig up.
    const codes = await Promise.all([1, 2].map(() => startInGroup(["up", "--dir", dir, ...portOption]).ended));
    assert.ok(codes.includes(0), `${codes}`);
    assert.equal(sshdsOf(dir).length, 1);
    const end = rig(["down", "--dir", dir]);
    assert.deepEqual([end.err, end.code], ["", 0]);
    assert.deepEqual([existsSync(dir), sshdsOf(dir)], [false, []]);
  });

  test("drop cuts the connections and nothing else", async (t) => {
    const host = up(t);
    // Not every program ends when its terminal is gone, and these do not.
    const command = "trap '' HUP; echo $$; while :; do sleep 1; done";
    const shells = [host.port, host.bashPort].map((port) => connect(t, host, port, command, ["-tt"]));
    await until("two connections", () => shells.every((shell) => /^\d+\r\n$/.test(shell.out())));
    const pids = connectionsOf(host);
    assert.equal(pids.length, 2);

    const other = rig(["drop", String(process.pid), "--dir", host.dir]);
    assert.equal(other.code, 1);
    assert.match(other.err, /serves no connection of this rig/);

    // One, by the number that status prints.
    assert.equal(rig(["drop", String(pids[0]), "--dir", host.dir]).code, 0);
    assert.deepEqual(connectionsOf(host), [pids[1]]);
    // Then all. The client hears no goodbye: the connection is just gone.
    assert.equal(rig(["drop", "--dir", host.dir]).code, 0);
    assert.deepEqual(await Promise.all(shells.map((shell) => shell.ended)), [255, 255]);
    assert.equal(ask(host, host.port, "echo back"), "back\n");
    for (const shell of shells) assert.ok(isAlive(Number(shell.out())), "a program on the host was ended as well");
    assert.match(rig(["drop", "--dir", host.dir]).out, /there is no connection/);
  });

  /** Fills a rig with everything that can outlive a connection. */
  async function populate(t: TestContext, host: Rig): Promise<number[]> {
    const pids: number[] = [];
    const start = async (port: number, command: string, more: string[] = []) => {
      const held = connect(t, host, port, command, more);
      await until(`the output of ${command}`, () => /\d\r?\n$/.test(held.out()));
      pids.push(...held.out().trim().split(/\s+/).map(Number));
      return held;
    };
    // A program in a terminal, and one that shrugs off what a closing
    // terminal and a polite request say.
    await start(host.port, "echo $$; sleep 300", ["-tt"]);
    await start(host.bashPort, "trap '' HUP TERM; echo $$; while :; do sleep 1; done", ["-tt"]);
    // A command without a terminal goes on when its client is killed.
    const deserted = await start(host.port, "echo $$; sleep 301");
    deserted.client.kill("SIGKILL");
    await deserted.ended;
    // tmux sessions, in the socket the app uses and in the default one.
    const tmux = ["tmux -L tethra new-session -d -s one 'sleep 302'", "tmux new-session -d -s two 'sleep 303'"];
    ask(host, host.port, tmux.join("; "));
    for (const socket of ["-L tethra", ""]) {
      const panes = ask(host, host.port, `tmux ${socket} list-panes -a -F '#{pane_pid} #{pid}'`);
      pids.push(...panes.trim().split(/\s+/).map(Number));
    }
    // A connection with nothing in it: the app keeps one for each host. The
    // two with a terminal are there as well.
    connect(t, host, host.bashPort, null, ["-N"]);
    await until("three connections", () => connectionsOf(host).length === 3);
    pids.push(...connectionsOf(host));
    assert.ok(pids.length === 10 && pids.every((pid) => isAlive(pid)), `started: ${pids.join(" ")}`);
    return pids;
  }

  test("it stays whole when it is up for days", (t) => {
    const programs: number[] = [];
    t.after(() => programs.filter(isAlive).forEach((pid) => process.kill(pid, "SIGKILL")));
    const host = up(t);
    const start = "tmux -L tethra new-session -d && tmux -L tethra display-message -p '#{pid}'";
    programs.push(listenerOf(host), Number(ask(host, host.port, start)));

    // Only these keep their own times: a process that is younger than the file
    // with its number is not the session, and down does not end it.
    const sessions = path.join(host.dir, "sessions");
    for (const name of readdirSync(sessions)) assert.ok(statSync(path.join(sessions, name)).mtimeMs <= Date.now());

    // After some days the system knows none of the files from before, and then a
    // file that is run gets a new time. It has not seen these copies either.
    for (const entry of readdirSync(host.dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      const { atime, mtime } = statSync(file);
      copyFileSync(file, `${file}.copy`);
      utimesSync(`${file}.copy`, atime, mtime);
      renameSync(`${file}.copy`, file);
    }
    for (const port of [host.port, host.bashPort]) ask(host, port, "true");

    // Every night macOS deletes what has old times: files from $TMPDIR, after
    // three days, and from /tmp empty directories as well. This is the fourth.
    const recent = Date.now() + 24 * 3600 * 1000;
    const clear = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const there = path.join(dir, entry.name);
        if (!entry.isDirectory()) {
          if (statSync(there).atimeMs < recent) rmSync(there);
          continue;
        }
        clear(there);
        if (readdirSync(there).length === 0 && statSync(there).mtimeMs < recent) rmdirSync(there);
      }
    };
    clear(host.dir);

    // Without its own directory tmux takes the one in /tmp, which is that of
    // the person who runs this.
    const inside = '[ -d "$TMUX_TMPDIR" ] && [ -d "$TMPDIR" ] && echo "$TMUX_TMPDIR"';
    assert.equal(ask(host, host.port, inside), `${host.dir}/zsh\n`);
    assert.equal(ask(host, host.bashPort, inside), `${host.dir}/bash\n`);
    assert.match(rig(["status", "--dir", host.dir]).out, /: up\n/);
    const down = rig(["down", "--dir", host.dir]);
    assert.deepEqual([down.err, down.code], ["", 0]);
    assert.deepEqual(programs.filter(isAlive), []);
    assert.equal(existsSync(host.dir), false);
  });

  test("down leaves nothing of it", async (t) => {
    const host = up(t);
    const pids = [...(await populate(t, host)), listenerOf(host)];
    const innocent = bystander(t);
    // Also when it is called from inside: whoever calls is not a leftover.
    const down = rig(["down", "--dir", host.dir], {}, path.join(host.dir, "home"));
    assert.equal(down.code, 0, down.all);
    assert.deepEqual(pids.filter(isAlive), []);
    assert.equal(existsSync(host.dir), false);
    assert.deepEqual(await Promise.all([host.port, host.bashPort].map(accepts)), [false, false]);
    assert.ok(isAlive(innocent));
  });

  test("down ends what is started while it is at work", async (t) => {
    // Twenty programs a second, from a loop that ends when it is asked to and
    // from one that has to be killed. None of them ends by itself in time.
    // The time they sleep is this run's own: no other program is meant.
    const time = `97.${process.pid}`;
    const loop = `echo $$; while :; do sleep ${time} & sleep 0.05; done`;
    const started = () => processes(`^sleep ${time.replace(".", "\\.")}$`);
    t.after(() => started().forEach((pid) => process.kill(pid, "SIGKILL")));
    for (const command of [loop, `trap '' HUP TERM; ${loop}`]) {
      const host = up(t);
      for (const port of [host.port, host.bashPort]) connect(t, host, port, command);
      await until("the first programs", () => started().length > 4);
      const down = rig(["down", "--dir", host.dir]);
      assert.deepEqual([down.err, down.code], ["", 0], command);
      assert.deepEqual(started(), [], command);
    }
  });

  test("down does not end the session that it is called in", (t) => {
    const host = up(t);
    const down = `bash ${SCRIPT} down --dir ${host.dir} 2>&1; echo "code $?"`;
    const refused = /^host-rig: this is a session of the rig: .+\ncode 1\n$/;
    assert.match(ask(host, host.port, down), refused);
    // Nor the tmux server that it is called in.
    const inTmux = `tmux -L tethra new-session -d -s one '(${down}) >said; tmux -L tethra wait-for -S done'; tmux -L tethra wait-for done`;
    ask(host, host.port, inTmux);
    assert.match(readFileSync(path.join(host.dir, "home", "said"), "utf8"), refused);
    // The rig is as it was.
    assert.equal(ask(host, host.port, "echo in"), "in\n");
    assert.equal(rig(["down", "--dir", host.dir]).code, 0);
  });

  test("down goes on to its end when it is interrupted", async (t) => {
    const host = up(t);
    // A program that does not end when it is asked to, but takes note of it:
    // down is halfway then.
    const asked = path.join(host.dir, "home", "asked");
    const command = `trap ': >${asked}' HUP TERM; echo $$; while :; do sleep 0.1; done`;
    const held = connect(t, host, host.port, command, ["-tt"]);
    await until("the program", () => /^\d+\r\n$/.test(held.out()));
    const pids = [Number(held.out()), ...connectionsOf(host), listenerOf(host)];

    const down = startInGroup(["down", "--dir", host.dir]);
    await until("down to be halfway", () => existsSync(asked));
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) down.signal(name);
    assert.equal(await down.ended, 0);
    assert.deepEqual(pids.filter(isAlive), []);
    assert.equal(existsSync(host.dir), false);
  });

  test("a tmux server that has stopped answering holds nothing up", (t) => {
    const host = up(t);
    const start = "tmux -L tethra new-session -d -s one 'sleep 300' && tmux -L tethra list-panes -F '#{pid} #{pane_pid}'";
    const pids = ask(host, host.port, start).trim().split(" ").map(Number);
    assert.equal(ask(host, host.bashPort, "tmux -L tethra new-session -d -s two; echo made"), "made\n");
    process.kill(pids[0], "SIGSTOP");

    // What can be said is said.
    const status = rig(["status", "--dir", host.dir]);
    assert.equal(status.code, 0, status.all);
    assert.match(status.out, /tmux -L tethra behind zsh: does not answer\n.*tmux -L tethra behind bash: two\n/);
    const down = rig(["down", "--dir", host.dir]);
    assert.equal(down.code, 0, down.all);
    assert.deepEqual(pids.filter(isAlive), []);
    assert.equal(existsSync(host.dir), false);
  });

  test("down finds the rest of a rig whose sshd died", async (t) => {
    const host = up(t);
    const pids = await populate(t, host);
    process.kill(listenerOf(host), "SIGKILL");
    await until("the sshd to be gone", () => rig(["env", "--dir", host.dir]).code === 1);
    assert.match(rig(["status", "--dir", host.dir]).all, /down, but not cleaned up/);
    const down = rig(["down", "--dir", host.dir]);
    assert.equal(down.code, 0, down.all);
    assert.deepEqual(pids.filter(isAlive), []);
    assert.equal(existsSync(host.dir), false);
  });

  test("a rig whose sshd died leaves alone the rig that has its ports now", async (t) => {
    const gone = up(t);
    const before = connect(t, gone, gone.port, "echo $$; sleep 300", ["-tt"]);
    await until("the first rig's session", () => /\d\r\n$/.test(before.out()));
    process.kill(listenerOf(gone), "SIGKILL");
    await until("the sshd to be gone", () => rig(["env", "--dir", gone.dir]).code === 1);

    const next = up(t, freshDir(), ["--port", String(gone.port)]);
    assert.equal(next.port, gone.port);
    const held = connect(t, next, next.port, "echo $$; sleep 300", ["-tt"]);
    await until("the second rig's session", () => /\d\r\n$/.test(held.out()));
    // Nor does the new one count or cut what is the old one's.
    assert.equal(connectionsOf(next).length, 1);

    const down = rig(["down", "--dir", gone.dir]);
    assert.equal(down.code, 0, down.all);
    assert.equal(await before.ended, 255);
    assert.ok(isAlive(Number(held.out())), "the other rig's session was ended");
    assert.equal(held.client.exitCode, null);
  });

  test("down names a program that it cannot tell from your own, and does not end it", async (t) => {
    const host = up(t);
    // Stands for a shell that somebody has open in the rig's directory.
    const own = spawn("sleep", ["120"], { cwd: path.join(host.dir, "home"), stdio: "ignore" });
    t.after(() => own.kill("SIGKILL"));
    const down = rig(["down", "--dir", host.dir]);
    assert.equal(down.code, 1);
    assert.match(down.err, new RegExp(`still running in the rig's directory, not stopped:\\n +${own.pid} sleep 120\\n`));
    assert.ok(isAlive(own.pid!));
    assert.equal(existsSync(host.dir), false);
  });

  test("up clears away what an earlier rig left in the same place", async (t) => {
    const host = up(t);
    const pids = await populate(t, host);
    process.kill(listenerOf(host), "SIGKILL");
    await until("the sshd to be gone", () => rig(["env", "--dir", host.dir]).code === 1);
    const next = up(t, host.dir);
    assert.deepEqual(pids.filter(isAlive), []);
    assert.notEqual(next.fingerprint, host.fingerprint);
    assert.equal(ask(next, next.port, "tmux -L tethra list-sessions 2>&1 || true").includes("one"), false);
  });
});
