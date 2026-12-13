/**
 * Page hooks for the replay harness (`scripts/replay/page.js`): read access to
 * a session's terminal and block state, and the list of selectors.
 *
 * Installed by dev servers and by the mock bundle. A production bundle of the
 * real app contains none of it: the condition below is a constant there and
 * the bundler drops the body.
 */
import type { Terminal } from "@xterm/xterm";

import {
  debugBlockState,
  getBlockChromeSnapshot,
  noteSubmittedCommand,
  readActiveShellInputLine,
  sessionScreenApp,
} from "../terminal/blocks";
import { rowsSettled } from "../terminal/missingRows";
import { getTerminalInstance, listTerminalSessionIds } from "../terminal/registry";
import { setSessionHome } from "../terminal/sessionPlace";
import { SELECTORS } from "./selectors";

/** One block as the block model reports it, without its output text. */
export interface ReplayBlock {
  kind: string;
  promptLine: number;
  commandLine: number;
  endLine: number;
  /** Its prompt has left the scrollback: promptLine is where the rest begins. */
  startGone: boolean;
  commandText: string;
  exitCode: number | null;
  /** The shell proved who it is. */
  verified: boolean;
  /** Where the command ran. */
  cwd: string | null;
  branch: string | null;
  /** The command can be put at the prompt again. */
  rerun: boolean;
}

/** What the harness reads of one session at one moment. */
export interface ReplayState {
  cols: number;
  rows: number;
  viewportY: number;
  baseY: number;
  cursorX: number;
  cursorY: number;
  alternate: boolean;
  /** The rows on screen, top to bottom, without trailing blanks. */
  screen: string[];
  /** The text the input box mirrors from the shell's line, if any. */
  mirror: string | null;
  /** A full-screen program owns the screen. */
  screenApp: boolean;
  running: boolean;
  blocks: ReplayBlock[];
  /** The block model's own account of itself, for failure reports. */
  model: Record<string, unknown>;
}

export interface ReplayHooks {
  sessions(): string[];
  /** The xterm.js instance of a session. */
  terminal(sessionId: string): Terminal | undefined;
  state(sessionId: string): ReplayState | null;
  /** Every row the terminal has, without trailing blanks. */
  rows(sessionId: string): string[];
  /** Resolves once rows that are missing are there, or are given up. */
  rowsSettled(sessionId: string): Promise<void>;
  /** What the input box does when a command is submitted. */
  noteCommand(sessionId: string, text: string): void;
  /** Say which directory is the home of the recorded account. */
  atHome(sessionId: string, home: string): void;
}

function readState(sessionId: string): ReplayState | null {
  const terminal = getTerminalInstance(sessionId);
  if (!terminal) return null;
  const buffer = terminal.buffer.active;
  const screen: string[] = [];
  for (let y = buffer.viewportY; y < buffer.viewportY + terminal.rows; y++) {
    screen.push(buffer.getLine(y)?.translateToString(true) ?? "");
  }
  const chrome = getBlockChromeSnapshot(sessionId);
  return {
    cols: terminal.cols,
    rows: terminal.rows,
    viewportY: buffer.viewportY,
    baseY: buffer.baseY,
    cursorX: buffer.cursorX,
    cursorY: buffer.cursorY,
    alternate: buffer.type === "alternate",
    screen,
    mirror: readActiveShellInputLine(sessionId),
    screenApp: sessionScreenApp(sessionId),
    running: chrome?.running ?? false,
    blocks: (chrome?.blocks ?? []).map((block) => ({
      kind: block.kind,
      promptLine: block.promptLine,
      commandLine: block.commandLine,
      endLine: block.endLine,
      startGone: block.startGone,
      commandText: block.commandText,
      exitCode: block.exitCode,
      verified: block.verified,
      cwd: block.meta.cwd ?? null,
      branch: block.meta.gitBranch ?? null,
      rerun: block.rerunBlocked === null,
    })),
    model: debugBlockState(sessionId),
  };
}

function readRows(sessionId: string): string[] {
  const buffer = getTerminalInstance(sessionId)?.buffer.normal;
  if (!buffer) return [];
  return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "");
}

const hooks: ReplayHooks = {
  sessions: listTerminalSessionIds,
  terminal: getTerminalInstance,
  state: readState,
  rows: readRows,
  rowsSettled: (sessionId) => rowsSettled(sessionId),
  noteCommand: noteSubmittedCommand,
  atHome: (sessionId, home) => setSessionHome(sessionId, [home]),
};

export function installReplayHooks(): void {
  if (!(import.meta.env.DEV || import.meta.env.VITE_TETHRA_MOCK === "1")) return;
  const page = window as unknown as {
    __tethraReplay?: ReplayHooks;
    __tethraSelectors?: typeof SELECTORS;
  };
  page.__tethraReplay = hooks;
  page.__tethraSelectors = SELECTORS;
}
