// The script that starts a project's agent in the hidden tmux (../launch.ts)
// and the settings it gives that tmux (../tmuxConf.ts).
//
// The script is run for real, by each shell this machine has, from a file made
// as the app makes it and by the line the app types. There is a shell function
// in place of every program the script looks for. Functions win over PATH, so
// whatever is installed here, no tmux, zellij or brew is ever started.
//
// How the app makes the file is tested in crates/core/src/agents/private_file.rs.
//
// What tmux does with the settings is checked against a real tmux in
// crates/core/tests/shell_local.rs, and that they are the ones host tabs use
// by a test in crates/core/src/terminal/shell_integration.rs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import type { AgentSpecDto } from "../../lib/ipc";
import { shellSingleQuote } from "../../terminal/pure/ptyText";
import {
  RESET_AFTER_TUI,
  WIPE_SCREEN,
  isLaunchLine,
  launchLine,
  muxSessionName,
  projectLaunchScript,
  wantsFile,
} from "../launch";
import { TETHRA_TMUX_ATTACH, TETHRA_TMUX_CONF, TETHRA_TMUX_CONF_NEW, TETHRA_TMUX_SOCKET } from "../tmuxConf";

const SHELLS = ["/bin/sh", "/bin/bash", "/bin/zsh", "/bin/dash"].filter((shell) => existsSync(shell));

const PROJECT = "0f8fad5b-d9cb-469f-a165-70867728950e";

/**
 * macOS holds back this much typed text. It is the most one line can have
 * while a shell starts, and text further back than this behind a line end can
 * be damaged by bash.
 */
const TYPED_AHEAD = 1022;

const AGENT: AgentSpecDto = {
  id: "agent",
  name: "Agent",
  command: "agent",
  // One that needs quotes, and last a word that means something to a shell.
  args: ["--resume", "two words", "then"],
  persistent: true,
  docsUrl: null,
  status: "active",
  successor: null,
  byokEnv: [],
  supportsOpenaiCompat: false,
  installMacos: null,
  installLinux: null,
  installWindows: null,
  installDefault: null,
};

/** Keeps the names of the files that have the key, while the agent runs. */
const KEY_FILES = `key_files() { grep -l -r TEST_KEY "$TMPDIR" > "$SEEN/key-files"; }`;

/**
 * One line of $LOG for each call, its words separated by `|`. tmux also keeps
 * the configuration file it is given as it is at that moment.
 *
 * Whatever answers for the agent keeps the key it has. In tmux that is a
 * program of its own, AGENT_PROGRAM, and it gets what a server that is already
 * running gives a new session: the PATH of the client that asks, and none of
 * the client's other variables. A server the client starts does keep them all,
 * for every tab that opens later, so what the client has is kept too.
 */
const STAND_INS = `
command() {
  [ "$1" = -v ] || { env "$@"; return; }
  case " $HAVE " in *" $2 "*) return 0 ;; esac
  return 1
}
note() {
  printf '%s' "$1" >> "$LOG"
  shift
  printf '|%s' "$@" >> "$LOG"
  echo >> "$LOG"
}
key() { /bin/sh -c 'printf %s "\${TEST_KEY-none}"' > "$SEEN/$1"; }
${KEY_FILES}
tmux() {
  note tmux "$@"
  case $3 in
    source-file) command cat "$4" > "$SEEN/loaded" ;;
    show) printf 'terminal-overrides[0] %s\\n' "$OVERRIDES" ;;
    has-session) [ "$SESSION" = running ] ;;
    -u)
      command cat "$5" > "$SEEN/started"
      key client-key
      case $SESSION in
        running) key_files ;;
        refused) return 1 ;;
        *) shift 12; env -i PATH="$PATH" SEEN="$SEEN" TMPDIR="$TMPDIR" "$@" ;;
      esac ;;
  esac
}
zellij() { note zellij "$@"; pwd > "$SEEN/directory"; key key; }
agent() { note agent "$@"; pwd > "$SEEN/directory"; key key; }
brew() { note brew "$@"; HAVE="$HAVE tmux"; }
`;

/** Keeps what it got: its words, the key, and the names of its variables. */
const AGENT_PROGRAM = `#!/bin/sh
${KEY_FILES}
key_files
printf '|%s' "$@" > "$SEEN/words"
printf %s "\${TEST_KEY-none}" > "$SEEN/key"
env | sed 's/=.*//' | sort > "$SEEN/variables"
`;

/**
 * What the shell of a user can have: no writing over a file, a `cat` that
 * numbers the lines, an `rm` that only says what it would do, and a printf
 * that is a program, whose words everybody on the machine can read.
 */
const OWN_COMMANDS = `
: > "$SEEN/printed"
set -C
cat() { command cat -n "$@"; }
rm() { echo rm "$@"; }
printf() { command printf '%s\\n' "$@" >> "$SEEN/printed"; command printf "$@"; }
`;

interface Setup {
  shell: string;
  /** Run before the script, in the same shell. */
  before?: string;
  /** Whether the agent is one that stays; only those run in a multiplexer. */
  persistent?: boolean;
  remote?: boolean;
  /** The programs that are there. */
  have: string;
  /** What the running server has in `terminal-overrides`. */
  overrides?: string;
  /** The project's session is running with its agent, or tmux refuses it. */
  session?: "running" | "refused";
  /** The text of the key file; `null` for a file that is gone. */
  keys?: string | null;
  /** The name of the project's directory. */
  name?: string;
  /** The script is typed, as on a host where no file can be made. */
  typed?: boolean;
  /** The directory for temporary files takes none. */
  noRoom?: boolean;
}

interface Run {
  /**
   * The calls in order. The path of the file with tmux's configuration reads
   * `CONF`, that of the one that takes the keys to the new session `KEYS`, and
   * that of the one the script is given `GIVEN`.
   */
  calls: string[];
  /** The project's directory. */
  directory: string;
  stdout: string;
  stderr: string;
  /** What a stand-in kept under this name. */
  seen: (name: string) => string | undefined;
  /** The files left in the temporary directory. */
  left: string[];
}

/** Runs the script of a project tab. */
function launch(t: TestContext, setup: Setup): Run {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tethra-launch-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, setup.name ?? "it's a $HOME project");
  const seen = path.join(root, "seen");
  const temporary = path.join(root, "tmp");
  for (const made of [directory, seen, temporary]) mkdirSync(made);
  const log = path.join(root, "log");
  writeFileSync(log, "");
  const keyFile = path.join(temporary, "key file");
  if (typeof setup.keys === "string") writeFileSync(keyFile, setup.keys);
  // The script puts this directory in front of the machine's own.
  const programs = path.join(root, ".local", "bin");
  mkdirSync(programs, { recursive: true });
  writeFileSync(path.join(programs, "agent"), AGENT_PROGRAM, { mode: 0o755 });

  const script = projectLaunchScript({
    projectId: PROJECT,
    path: directory,
    agent: { ...AGENT, persistent: setup.persistent ?? true },
    remote: setup.remote ?? false,
    byokEnvPath: setup.keys === undefined ? undefined : keyFile,
  });
  // Its first line removes it, whatever the shell's own `rm` does. It is in the
  // directory that has to be empty when the script has run.
  const scriptFile = path.join(temporary, "it's a script");
  const typed = setup.typed === true || !wantsFile(script);
  if (!typed) writeFileSync(scriptFile, `command rm -f ${shellSingleQuote(scriptFile)}\n${script}`);
  const line = typed ? script : launchLine({ path: scriptFile, shell: path.basename(setup.shell) });
  const file = path.join(root, "input");
  // Afterwards the shell is the user's again.
  const after = 'key shell-key\ncommand printf %s "$_te" > "$SEEN/shell-variable"\n';
  writeFileSync(file, `${STAND_INS}${setup.before ?? ""}${line}${after}`);
  const result = spawnSync(setup.shell, [file], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: root,
      TMPDIR: setup.noRoom ? path.join(temporary, "none") : temporary,
      HAVE: setup.have,
      OVERRIDES: setup.overrides ?? "",
      SESSION: setup.session ?? "",
      LOG: log,
      SEEN: seen,
    },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `exit status; stderr: ${result.stderr}`);
  const made = /[^|\n]*\/tethra-tmux\.([^|\n]*)/g;
  const calls = readFileSync(log, "utf8");
  for (const given of calls.match(made) ?? []) {
    assert.equal(path.dirname(given), temporary, "the files are in the temporary directory");
  }
  return {
    calls: calls
      .replace(made, (_, name: string) => (name.includes(".") ? "KEYS" : "CONF"))
      .replaceAll(keyFile, "GIVEN")
      .split("\n")
      .slice(0, -1),
    directory,
    stdout: result.stdout,
    stderr: result.stderr,
    seen: (name) => {
      const kept = path.join(seen, name);
      return existsSync(kept) ? readFileSync(kept, "utf8") : undefined;
    },
    left: readdirSync(temporary),
  };
}

const LOAD = `tmux|-L|${TETHRA_TMUX_SOCKET}|source-file|CONF`;
const ASK = `tmux|-L|${TETHRA_TMUX_SOCKET}|show|-g|terminal-overrides`;
const add = (value: string) => `tmux|-L|${TETHRA_TMUX_SOCKET}|set|-ga|terminal-overrides|,${value}`;
const TRUECOLOR = add("*256col*:Tc");
const INLINE = add("*:smcup@:rmcup@:indn@");
/** What a server is told that has neither value in its list. */
const SETTLE = [LOAD, ASK, TRUECOLOR, ASK, INLINE];
/** The call that opens the project's session; `keys` is the file that takes its agent's keys there. */
const attach = (directory: string, keys?: string) =>
  `tmux|-L|${TETHRA_TMUX_SOCKET}|-u|-f|CONF|new-session|-A|-s|${muxSessionName(PROJECT)}|-c|${directory}|--|${keys ? `sh|-c|. "$0"; rm -f "$0"; exec "$@"|${keys}|` : ""}agent|--resume|two words|then`;
const IS_THERE = `tmux|-L|${TETHRA_TMUX_SOCKET}|has-session|-t|${muxSessionName(PROJECT)}`;

/** A key file as the app writes one (crates/core/src/agents/byok.rs). */
const KEYS = "export TEST_KEY='it'\\''s a key'\n";

const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");

/** The bytes the wipe and the reset print, with nothing between them. */
function wipeAndReset(): string {
  return spawnSync("/bin/sh", ["-c", `${WIPE_SCREEN}; ${RESET_AFTER_TUI}`], { encoding: "utf8" }).stdout;
}

for (const shell of SHELLS) {
  for (const remote of [false, true]) {
    const where = remote ? "on a host" : "on this machine";

    test(`${shell} ${where}: a running server gets the settings, a new one starts with all of them`, (t) => {
      const run = launch(t, { shell, remote, have: "tmux zellij brew" });
      assert.deepEqual(run.calls, [...SETTLE, attach(run.directory)]);
      // Loading the file twice must not add to a list twice, so the lines
      // that append to one are not in it yet when a running server loads it.
      assert.equal(run.seen("loaded"), text(TETHRA_TMUX_CONF));
      assert.equal(run.seen("started"), text([...TETHRA_TMUX_CONF, ...TETHRA_TMUX_CONF_NEW]));
      assert.deepEqual(run.left, [], "nothing is left in the temporary directory");
      // Wiped before anything else can print, reset after everything else.
      assert.equal(run.stdout, wipeAndReset());
      assert.equal(run.stderr, "");
    });
  }

  test(`${shell}: a server is told the values its list lacks, and only those`, (t) => {
    // Each telling adds to the list, so a server that has a value must not
    // hear it again. The last two are how release 0.5.1 left a server that a
    // host tab had started, and one of a tab without shell integration.
    const servers: [string, string[]][] = [
      ["*256col*:Tc,*:smcup@:rmcup@:indn@", [LOAD, ASK, ASK]],
      ["*256col*:Tc", [LOAD, ASK, ASK, INLINE]],
      ["*256col*:Tc,*:smcup@:rmcup@", [LOAD, ASK, ASK, INLINE]],
      ["linux*:AX@,*:smcup@:rmcup@:indn@", [LOAD, ASK, TRUECOLOR, ASK]],
    ];
    for (const [overrides, told] of servers) {
      const run = launch(t, { shell, have: "tmux", overrides });
      assert.deepEqual(run.calls, [...told, attach(run.directory)], overrides);
    }
  });

  test(`${shell}: without tmux the agent runs in zellij, and without either on its own`, (t) => {
    const zellij = launch(t, { shell, have: "zellij" });
    assert.deepEqual(zellij.calls, [`zellij|attach|-c|${muxSessionName(PROJECT)}|--|agent|--resume|two words|then`]);
    assert.equal(zellij.seen("directory"), `${zellij.directory}\n`);
    assert.equal(zellij.stdout, wipeAndReset());

    const alone = launch(t, { shell, have: "brew" });
    assert.deepEqual(alone.calls, ["agent|--resume|two words|then"]);
    assert.equal(alone.seen("directory"), `${alone.directory}\n`);
    assert.equal(alone.stdout, wipeAndReset());
    assert.match(alone.stderr, /no tmux\/zellij/);
  });

  test(`${shell}: a path arrives as it is, whatever is in it`, (t) => {
    const name = "d\u00e9j\u00e0 \u65e5\u672c 100% `it's` \\101\t!x";
    const tmux = launch(t, { shell, have: "tmux", name });
    assert.equal(path.basename(tmux.directory), name);
    assert.deepEqual(tmux.calls, [...SETTLE, attach(tmux.directory)]);
    const alone = launch(t, { shell, have: "", name });
    assert.equal(alone.seen("directory"), `${alone.directory}\n`);
  });

  test(`${shell}: a host without a multiplexer gets tmux from Homebrew if it has that`, (t) => {
    const run = launch(t, { shell, remote: true, have: "brew" });
    assert.deepEqual(run.calls, ["brew|install|tmux", ...SETTLE, attach(run.directory)]);
    const without = launch(t, { shell, remote: true, have: "" });
    assert.deepEqual(without.calls, ["agent|--resume|two words|then"]);
  });

  test(`${shell}: the agent gets the project's keys, and nothing else does`, (t) => {
    const run = launch(t, { shell, have: "tmux", keys: KEYS });
    assert.equal(run.seen("key"), "it's a key");
    // Not the client: a server it starts would give them to every later tab.
    assert.equal(run.seen("client-key"), "none");
    assert.equal(run.seen("shell-key"), "none");
    assert.equal(run.seen("shell-variable"), "");
    // Nor a file: the agent may run for days.
    assert.equal(run.seen("key-files"), "");
    // The agent is started as it is without keys.
    assert.equal(run.seen("words"), "|--resume|two words|then");
    const without = launch(t, { shell, have: "tmux" });
    assert.equal(run.seen("variables")?.replace("TEST_KEY\n", ""), without.seen("variables"));
    assert.deepEqual(run.calls, [...SETTLE, IS_THERE, attach(run.directory, "KEYS")]);
    assert.deepEqual(run.left, []);
  });

  test(`${shell}: no file keeps the keys for an agent that is not started`, (t) => {
    // The tab stays on a running session for as long as the user likes.
    const running = launch(t, { shell, have: "tmux", keys: KEYS, session: "running" });
    assert.equal(running.seen("key-files"), "");
    assert.equal(running.seen("client-key"), "none");
    assert.deepEqual(running.calls, [...SETTLE, IS_THERE, attach(running.directory, "GIVEN")]);
    assert.deepEqual(running.left, []);

    const refused = launch(t, { shell, have: "tmux", keys: KEYS, session: "refused" });
    assert.equal(refused.seen("words"), undefined);
    assert.deepEqual(refused.left, []);
  });

  test(`${shell}: the keys get through a shell with commands of the user's own`, (t) => {
    const run = launch(t, { shell, have: "tmux", keys: KEYS, before: OWN_COMMANDS });
    assert.equal(run.seen("key"), "it's a key");
    assert.deepEqual(run.left, []);
    assert.doesNotMatch(run.calls.join("\n") + run.seen("printed"), /a key/);
  });

  test(`${shell}: an agent outside tmux gets the keys too, and their file is gone`, (t) => {
    for (const setup of [{ have: "zellij" }, { have: "" }, { have: "tmux", persistent: false }]) {
      const run = launch(t, { shell, keys: KEYS, before: OWN_COMMANDS, ...setup });
      const which = JSON.stringify(setup);
      assert.equal(run.seen("key"), "it's a key", which);
      assert.equal(run.seen("directory"), `${run.directory}\n`, which);
      assert.deepEqual(run.left, [], which);
    }
  });

  test(`${shell}: a key file that is not there does not stop the launch`, (t) => {
    const run = launch(t, { shell, have: "tmux", keys: null });
    assert.deepEqual(run.calls, [...SETTLE, IS_THERE, attach(run.directory, "KEYS")]);
    assert.equal(run.seen("key"), "none");
    assert.equal(run.seen("words"), "|--resume|two words|then");
    for (const persistent of [true, false]) {
      const alone = launch(t, { shell, have: "", keys: null, persistent });
      assert.deepEqual(alone.calls, ["agent|--resume|two words|then"]);
      assert.doesNotMatch(alone.stderr, /key file/);
    }
  });
}

for (const shell of SHELLS) {
  test(`${shell}: a script that is typed does what the one in a file does`, (t) => {
    for (const remote of [false, true]) {
      const setup = { shell, remote, have: "tmux", keys: KEYS };
      const [typed, read] = [true, false].map((typed) => launch(t, { ...setup, typed }));
      assert.deepEqual(typed.calls, [...SETTLE, IS_THERE, attach(typed.directory, "KEYS")]);
      assert.deepEqual(
        typed.calls.map((call) => call.replace(typed.directory, "")),
        read.calls.map((call) => call.replace(read.directory, "")),
      );
      for (const name of ["key", "client-key", "shell-key", "key-files", "words"]) {
        assert.equal(typed.seen(name), read.seen(name), name);
      }
      assert.deepEqual(typed.left, []);
    }
  });
}

for (const shell of SHELLS) {
  test(`${shell}: without room for a file the agent starts on its own and the shell stays`, (t) => {
    const run = launch(t, { shell, have: "tmux", typed: true, noRoom: true });
    assert.deepEqual(run.calls, ["agent|--resume|two words|then"]);
    assert.equal(run.seen("directory"), `${run.directory}\n`);
    // What follows the script has run: the shell has not ended.
    assert.equal(run.seen("shell-variable"), "");
  });
}

test("a shell that cannot read a POSIX script leaves it to sh", () => {
  const path = "/tmp/tethra-launch.a1B2c3";
  for (const shell of ["zsh", "bash", "ksh", "dash", "sh", null, "unheard-of"]) {
    assert.equal(launchLine({ path, shell }), ` . '${path}'\n`);
  }
  for (const shell of ["fish", "csh", "tcsh", "nu"]) {
    assert.equal(launchLine({ path, shell }), ` sh '${path}'\n`);
  }
  // It is typed into a line editor: see the characters of the script below.
  assert.match(launchLine({ path: "/tmp/d\u00e9j\u00e0/x", shell: "bash" }), /^ \. "\$\(printf '[ -~]*'\)"\n$/);

  // On a host `mktemp` makes the name, and on this computer the app.
  for (const file of ["tethra-launch.x1Yz9Q", "tethra-launch-01a26f1b-033a-79e0-ad42-f50bfce81780"]) {
    for (const folder of ["/tmp/a b", "/tmp/d\u00e9j\u00e0"]) {
      for (const shell of [null, "zsh", "fish"]) {
        const line = launchLine({ path: `${folder}/${file}`, shell });
        assert.ok(isLaunchLine(line) && isLaunchLine(line.trim()), line);
      }
    }
  }
  for (const typed of ["ls /tmp/tethra-launch.x", ". /tmp/tethra-launcher", ". ./env.sh", "sh build.sh", ". /tmp/tethra-launch.x/y"]) {
    assert.equal(isLaunchLine(typed), false, typed);
  }
});

for (const shell of ["/bin/csh", "/bin/tcsh"].filter((shell) => existsSync(shell))) {
  test(`${shell}: the line runs a script from any directory`, (t) => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tethra-launch-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const name of ["plain", "it's a", "d\u00e9j\u00e0"]) {
      const file = path.join(root, name);
      writeFileSync(file, "{ _a=ran\necho $_a; }\n");
      const input = launchLine({ path: file, shell: path.basename(shell) });
      const result = spawnSync(shell, ["-f"], { input, encoding: "utf8", timeout: 10_000, env: { PATH: "/usr/bin:/bin" } });
      assert.deepEqual([result.stdout, result.stderr], ["ran\n", ""], name);
    }
  });
}

test("a script of one line is typed, a longer one goes into a file", () => {
  assert.equal(wantsFile("cd '/work' && agent\n"), false);
  assert.equal(wantsFile("agent\r\n"), false);
  assert.equal(wantsFile("_tk='/tmp/x'\nagent\n"), true);
  for (const remote of [false, true]) {
    assert.equal(wantsFile(projectLaunchScript({ projectId: PROJECT, path: "/work", agent: AGENT, remote })), true);
  }
});

// A host with no room for a file, or that lets the app do nothing beside the
// terminal, gets the script typed.
test("the script arrives whole where it has to be typed", () => {
  const directories = [
    "/work/app",
    `/Users/someone/Documents/Code/${"a-rather-long-directory-name/".repeat(4)}app`,
    `/Users/someone/Documents/${"\u65e5\u672c\u8a9e/".repeat(6)}app`,
  ];
  for (const remote of [false, true]) {
    for (const directory of directories) {
      for (const byokEnvPath of [undefined, `/var/folders/ab/${"c".repeat(30)}/T/tethra-byok-${PROJECT}.env`]) {
        const script = projectLaunchScript({ projectId: PROJECT, path: directory, agent: AGENT, remote, byokEnvPath });
        const which = JSON.stringify({ remote, directory, byokEnvPath });
        const bytes = new TextEncoder().encode(script);
        assert.equal(bytes[bytes.length - 1], 10, "the last line is entered too");
        const ends = [...bytes.keys()].filter((at) => bytes[at] === 10);
        for (const [i, end] of ends.entries()) {
          const length = end - (i === 0 ? 0 : ends[i - 1] + 1);
          assert.ok(length < TYPED_AHEAD, `a line of ${length} bytes: ${which}`);
        }
        // Text that is more than this behind a line end can be damaged, so
        // every such line end is one more chance of it. Few hosts need this
        // way, so a setting more may cost one; the script is not to grow
        // without anybody noticing.
        const exposed = ends.filter((end) => bytes.length - (end + 1) > TYPED_AHEAD);
        const most = byokEnvPath ? 2 : 1;
        assert.ok(exposed.length <= most, `${exposed.length} line ends with that much text behind them: ${which}`);
        // A line that is a command of its own runs at once, and that damages
        // what waits behind it. No shell may take a part for the whole.
        for (const end of ends) {
          const { status } = spawnSync("/bin/sh", ["-n"], { input: bytes.subarray(0, end + 1) });
          assert.equal(status === 0, end === bytes.length - 1, `the first ${end + 1} bytes can run: ${which}`);
        }
        // A line editor reads it. Without a UTF-8 locale bash takes the
        // bytes of any other character for editing keys; a tab completes;
        // `!` before anything but a space recalls a line of the history.
        assert.ok(/^[\n -~]*$/.test(script), `only plain characters: ${which}`);
        assert.ok(!/![^ ]/.test(script), `no history expansion: ${which}`);
      }
    }
  }
});

test("the settings name the app's own server and nothing that rings for silence", () => {
  const settings = [...TETHRA_TMUX_CONF, ...TETHRA_TMUX_CONF_NEW, ...TETHRA_TMUX_ATTACH];
  for (const line of settings) {
    assert.ok(!new RegExp(`\\btmux (?!-L ${TETHRA_TMUX_SOCKET} )`).test(line), `another tmux server: ${line}`);
  }
  // The app arms silence on the sessions it watches. It never rings: a bell
  // means that an agent waits, and an idle one does not.
  assert.ok(TETHRA_TMUX_CONF.includes("set -gq silence-action none"));
  assert.ok(!settings.some((line) => line.includes("monitor-silence")));
  // The notes for the app about a session in the background.
  for (const alert of ["alert-bell", "alert-silence"]) {
    assert.equal(TETHRA_TMUX_CONF.filter((line) => line.startsWith(`set-hook -g ${alert} `)).length, 1);
  }
});

test("an agent that needs no multiplexer is started by one plain line", () => {
  const plain = { projectId: PROJECT, path: "/work/it's app", remote: false };
  const start = "agent --resume 'two words' then\n";
  assert.equal(
    projectLaunchScript({ ...plain, agent: { ...AGENT, persistent: false } }),
    `cd '/work/it'\\''s app' && ${start}`,
  );
  assert.equal(projectLaunchScript({ ...plain, agent: AGENT, muxAvailable: false, cwdAlreadySet: true }), start);
  assert.equal(
    projectLaunchScript({ ...plain, agent: AGENT, platform: "windows" }),
    "agent --resume 'two words' then\r\n",
  );
});
