import type { AgentSpecDto } from "../lib/ipc";
import {
  TETHRA_TMUX_ATTACH,
  TETHRA_TMUX_CONF,
  TETHRA_TMUX_CONF_NEW,
  TETHRA_TMUX_SOCKET,
} from "./tmuxConf";

/** Escape a value for single-quoted POSIX shell use. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function shellEscape(value: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(value)) return value;
  return shellSingleQuote(value);
}

function agentArgv(agent: AgentSpecDto | undefined): string | null {
  if (!agent || !agent.command.trim()) return null;
  return [agent.command, ...agent.args].map(shellEscape).join(" ");
}

/** Must match `mux_session_name` in crates/core/src/model/project.rs. */
export function muxSessionName(projectId: string): string {
  const cleaned = projectId.replace(/[^A-Za-z0-9_-]/g, "");
  return `tethra-${cleaned.slice(0, 24)}`;
}

/**
 * Shells that cannot read a POSIX script. In them `sh` runs it, so a change of
 * directory is not theirs; in every other one the shell of the tab does.
 */
const NOT_POSIX = new Set(["csh", "elvish", "fish", "nu", "pwsh", "tcsh", "xonsh"]);

/**
 * The line that runs a script the app has put into a file. It starts with a
 * space: shells that are set so keep such a line out of their history.
 */
export function launchLine(file: { path: string; shell: string | null }): string {
  // Plain quotes there: csh has no `$(`, and what `typedPath` avoids is a
  // trouble of bash.
  if (file.shell && NOT_POSIX.has(file.shell)) return ` sh ${shellSingleQuote(file.path)}\n`;
  return ` . ${typedPath(file.path)}\n`;
}

/** Whether a command is such a line of the app's own, and not one that somebody
 * typed. The backend names the file so (private_file.rs), and {@link typedPath}
 * can write it in digits. */
export function isLaunchLine(command: string): boolean {
  return /^\s*(?:\.|sh)\s.*\/tethra(?:-|\\055)launch(?:[.-]|\\055)[^/]+$/.test(command);
}

/**
 * Whether a script has to go into a file. A single line needs none: it is
 * shorter than what a terminal can lose, and no line end comes before text.
 */
export function wantsFile(script: string): boolean {
  return script.trimEnd().includes("\n");
}

/**
 * Longest line the launcher types, in bytes. A shell that is still starting
 * has its terminal collect whole lines; macOS keeps 1024 bytes of one there
 * and drops the rest. Close to that, because a longer line can save a line
 * end: see {@link typedLines}.
 */
const TYPED_LINE_MAX = 1000;

/**
 * Longest list of configuration lines that one statement prints, in bytes:
 * small statements fill the typed lines better.
 */
const CONF_PIECE_MAX = 150;

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Joins shell statements into as few lines as {@link TYPED_LINE_MAX} allows,
 * in one group. A statement that ends in a space opens a compound: the next
 * one follows it without a `;`.
 *
 * A shell reads the result from a file, where its form does not matter. It
 * matters where no file can be made, on a full disk or on a host that lets
 * the app do nothing beside the terminal: there the script is typed.
 *
 * Why few lines: typed text waits in the terminal's input queue, 1024 bytes
 * at a time on macOS. At every line end bash switches the terminal from
 * reading keys to reading lines and back, and text that arrives in between
 * can overwrite what is still waiting, so bash runs a damaged script. That
 * takes more text behind the line end than the queue holds. Short lines give
 * a script of this size dozens of such line ends; long ones, filled from the
 * last line up, give it one or two. Every further line adds one, so the
 * script is written to be short, its variable names included.
 *
 * Why one group: a line that is a command of its own runs at once, with the
 * rest of the script waiting behind it. zsh then damaged that rest at its next
 * line end, and where the lines had the length for it, on every launch. Of a
 * group nothing runs before the last line is there.
 */
function typedLines(statements: string[]): string {
  const lines: string[] = [];
  for (const statement of ["{ ", ...statements, "}"].reverse()) {
    const joined = `${statement}${statement.endsWith(" ") ? "" : "; "}${lines[0]}`;
    if (lines.length > 0 && byteLength(joined) <= TYPED_LINE_MAX) lines[0] = joined;
    else lines.unshift(statement);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Quotes a path for a line that is typed. Where the locale is not UTF-8, bash
 * takes the bytes of every character outside ASCII for keys of its line
 * editor, so a path that has one is written in octal and read by printf.
 */
function typedPath(path: string): string {
  if (/^[ -~]*$/.test(path)) return shellSingleQuote(path);
  const codes = Array.from(new TextEncoder().encode(path), (byte) => {
    const char = String.fromCharCode(byte);
    return /[\w./]/.test(char) ? char : `\\${byte.toString(8).padStart(3, "0")}`;
  });
  return `"$(printf '${codes.join("")}')"`;
}

/** Statements that add `lines` to the configuration file, `$_tc`. */
function addToConf(lines: string[]): string[] {
  const pieces: string[] = [];
  for (const line of lines.map(shellSingleQuote)) {
    const last = pieces.length - 1;
    const longer = `${pieces[last]} ${line}`;
    if (last >= 0 && byteLength(longer) <= CONF_PIECE_MAX) pieces[last] = longer;
    else pieces.push(line);
  }
  return ["{ ", ...pieces.map((piece) => `printf '%s\\n' ${piece}`), `} >> "$_tc"`];
}

/**
 * The script that starts a project's agent in the shell of its tab. The app
 * puts it into a file that this shell reads ({@link launchLine}), so PATH, the
 * directory and the user's functions are the same for it and after it.
 *
 * Persistent agents prefer `tmux new-session -A`, then zellij, else a plain
 * launch with a stderr warning. Windows local skips POSIX mux (in-app detach
 * + spawn cwd handle resume / working directory).
 *
 * tmux uses a dedicated socket (`-L tethra`) and an embedded Tethra config
 * (`allow-passthrough`, no status bar) so OSC 133/52 work and we never load
 * the user's `~/.tmux.conf`.
 */
export function projectLaunchScript(options: {
  projectId: string;
  path: string;
  agent: AgentSpecDto | undefined;
  remote: boolean;
  /** Client OS from `ensure_local_mux`. */
  platform?: string;
  /** When false, skip mux wrap (still cd + agent on Unix). */
  muxAvailable?: boolean;
  /** When true, PTY already started in `path` — skip cd. */
  cwdAlreadySet?: boolean;
  /**
   * Absolute path to a `0600` file (local or remote) that exports the agent's
   * keys. Read, then unlinked. In tmux only the agent gets the keys: not the
   * tmux command line, its server or the shell of the tab.
   */
  byokEnvPath?: string;
}): string {
  const pathQ = shellSingleQuote(options.path);
  const argv = agentArgv(options.agent);
  const localWindows = !options.remote && options.platform === "windows";
  const wantMux =
    Boolean(options.agent?.persistent) &&
    !localWindows &&
    options.muxAvailable !== false;

  // The file is gone before anything else runs: the script may install tmux,
  // and the user may stop it there. `command`, because this is the user's own
  // shell, where `cat` may number the lines and `rm` move files to the trash.
  const keyFile = localWindows ? undefined : options.byokEnvPath;
  const takeKeys = keyFile
    ? [
        `_tk=${shellSingleQuote(keyFile)}`,
        `_te=$(command cat "$_tk" 2>/dev/null)`,
        `command rm -f "$_tk"`,
      ]
    : [];
  const exportKeys = keyFile ? [`eval "$_te"`, `_te=`] : [];

  if (!wantMux) {
    if (localWindows) {
      // cwd set at spawn; only launch agent if any. BYOK file injection is POSIX.
      return argv ? `${argv}\r\n` : "";
    }
    const head = [...takeKeys, ...exportKeys];
    if (options.cwdAlreadySet) {
      if (argv) head.push(argv);
      return head.length ? `${head.join("\n")}\n` : "";
    }
    if (argv) {
      head.push(`cd ${pathQ} && ${argv}`);
      return `${head.join("\n")}\n`;
    }
    head.push(`cd ${pathQ}`);
    return `${head.join("\n")}\n`;
  }

  const inner = argv ?? "$SHELL";
  const tmux = `tmux -L ${TETHRA_TMUX_SOCKET}`;

  // A server that is running takes a few named variables for a new session
  // from the client that asks for it, and a server the client starts gives all
  // the client has to every later session. A key exported here would reach no
  // agent, or the agents of other projects. So a file takes the keys to a
  // shell in the new session, which reads it, unlinks it and becomes the
  // agent. A session that is there has its agent, and a tab may stay on it for
  // days: no file then.
  //
  // printenv, because printf is a program in some shells, and what a program
  // is called with is public. `>>`, because the user's shell may refuse to
  // write over a file.
  const handKeys = keyFile
    ? [
        `${tmux} has-session -t "$_ts" 2>/dev/null || { `,
        `_tk=$(mktemp "$_tc.XXXXXX")`,
        `_te="$_te" printenv _te >> "$_tk"`,
        `}`,
        `_te=`,
      ]
    : [];
  const withKeys = keyFile ? `sh -c '. "$0"; rm -f "$0"; exec "$@"' "$_tk" ` : "";

  // Prefer a login-like PATH before probing / installing (Homebrew on macOS).
  const pathBootstrap = [
    `for _p in /opt/homebrew/bin /opt/homebrew/sbin /usr/local/bin /usr/local/sbin "$HOME/.local/bin"; do `,
    `[ -d "$_p" ] || continue`,
    `case ":$PATH:" in *":$_p:"*) ;; *) PATH="$_p:$PATH" ;; esac`,
    `done`,
    `export PATH`,
  ];

  // On remote hosts, try user-level installers before falling back (no sudo prompts).
  const ensureRemote = options.remote
    ? [
        `if ! command -v tmux >/dev/null 2>&1 && ! command -v zellij >/dev/null 2>&1 && command -v brew >/dev/null 2>&1; then `,
        `echo "tethra: installing tmux via Homebrew on this host..." >&2`,
        `brew install tmux || true`,
        `fi`,
      ]
    : [];

  // ASCII only, for the same reason as in `typedPath`: the messages too.
  return typedLines([
    ...takeKeys,
    ...pathBootstrap,
    ...ensureRemote,
    `_ts=${shellSingleQuote(muxSessionName(options.projectId))}`,
    `_td=${typedPath(options.path)}`,
    // What was typed has been echoed: the line that reads the file, or every
    // line of the script with a PS1/PS2 in front of it. The shell has read all
    // of the group before it runs any of it, so this wipe leaves nothing of it
    // in the scrollback under the agent's inline redraw, and nothing the block
    // parser could make a block of.
    WIPE_SCREEN,
    // Without room for a file the agent runs on its own: a tab that closes
    // would not even say why.
    `if command -v tmux >/dev/null 2>&1 && _tc=$(mktemp "\${TMPDIR:-/tmp}/tethra-tmux.XXXXXX"); then `,
    ...addToConf(TETHRA_TMUX_CONF),
    // A host tab or an earlier release may have started the server, and a
    // server reads its file once: load the same settings into the one that
    // runs. Without a running server this does nothing.
    `${tmux} source-file "$_tc" >/dev/null 2>&1 || true`,
    ...TETHRA_TMUX_ATTACH,
    ...addToConf(TETHRA_TMUX_CONF_NEW),
    ...handKeys,
    // -u: the app's terminal is UTF-8 whatever locale the shell has. Without
    // it a host with none makes tmux print `_` for every other character.
    `${tmux} -u -f "$_tc" new-session -A -s "$_ts" -c "$_td" -- ${withKeys}${inner}`,
    keyFile ? `command rm -f "$_tc" "$_tk"` : `rm -f "$_tc"`,
    `elif command -v zellij >/dev/null 2>&1; then `,
    ...exportKeys,
    `cd "$_td" && zellij attach -c "$_ts" -- ${inner}`,
    `else `,
    ...exportKeys,
    `echo "tethra: no tmux/zellij - session will not persist across disconnects" >&2`,
    `cd "$_td" && ${inner}`,
    `fi`,
    RESET_AFTER_TUI,
  ]);
}

/**
 * ED2 (push viewport to scrollback, as `clear` does) → ED3 (drop that
 * scrollback) → cursor home. Order matters: ED3 first would be undone by
 * the ED2 push. Plain bytes outside any sync block, so the renderer's
 * sync filter passes them through untouched.
 */
export const WIPE_SCREEN = "printf '\\033[2J\\033[3J\\033[H'";

/**
 * Run by the host shell after a project agent exits. Turns off what the
 * agent may have left on: colours, a hidden cursor, mouse and focus
 * reporting, keyboard protocols, synchronized output. Modes only: it must
 * not move the cursor, erase, or leave the alternate screen, because that
 * shell may have no hooks and nothing knows what is on the screen around the
 * cursor at that moment. The list is the one the shell hooks send at a
 * prompt (crates/core/src/terminal/hooks), but for bracketed paste, which a
 * line editor sets as it wants it.
 */
export const RESET_AFTER_TUI =
  "printf '\\033[0m\\033[?25h\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[?1015l\\033[?1004l\\033[>4m\\033[<u\\033[?2026l'";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}
