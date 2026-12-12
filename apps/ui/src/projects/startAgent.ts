// Brings the script of a project (launch.ts) into the shell of its tab.
//
// A shell that starts switches its terminal between reading lines and reading
// keys, and what is typed in the meantime can be damaged: bash on macOS ran a
// broken script about once in twenty launches. So the script goes into a file
// on the machine of the shell, and one short line is typed that reads it.

import type { LaunchFileDto } from "../lib/ipc";
import { getTuiState, markAgentLaunched } from "../terminal/registry";
import { launchLine, sleep, wantsFile } from "./launch";

/** How long a shell that says nothing about its prompt gets to draw it. */
const FIRST_PROMPT_MS = 450;
const LOOK_AGAIN_MS = 15;

/**
 * Resolves when the shell has said that its prompt is there, and after
 * {@link FIRST_PROMPT_MS} where it has not: it may have no hooks, or start
 * slowly. A line typed earlier arrives as well, only less tidily.
 */
export async function firstPrompt(atPrompt: () => boolean, limit = FIRST_PROMPT_MS): Promise<void> {
  const end = Date.now() + limit;
  while (!atPrompt() && Date.now() < end) await sleep(LOOK_AGAIN_MS);
}

/**
 * The session is the agent's until what is typed now has ended. The terminal
 * layer looks for that end behind the screen wipe of the script, because a
 * script that is typed can be several commands. Where one line is typed there
 * is one command, and not every script has a wipe.
 */
export function markAgentStarts(sessionId: string, typed: string): void {
  markAgentLaunched(sessionId);
  const tui = getTuiState(sessionId);
  if (tui && !wantsFile(typed)) tui.launchWiped = true;
}

export interface AgentStart {
  /** False once the tab is closed or the vault locked: nothing is typed then. */
  goesOn(): boolean;
  /** Resolves when the shell can be typed into. */
  prompt(): Promise<void>;
  /** Writes the file with the agent's keys; its path, if there are any. */
  writeKeys(): Promise<string | undefined>;
  /** The script, given the file with the keys; empty when nothing has to run. */
  script(keyFile: string | undefined): string;
  writeScript(script: string): Promise<LaunchFileDto>;
  type(text: string): Promise<void>;
  /** Removes files that were written for this start. */
  discard(paths: string[]): Promise<void>;
}

/**
 * Types what starts the agent. False when the tab or the vault was closed
 * before that. Whatever was written is removed unless a line was typed that
 * reads it.
 */
export async function startAgent(start: AgentStart): Promise<boolean> {
  const written: string[] = [];
  let read = false;
  try {
    const prompt = start.prompt();
    const keyFile = await start.writeKeys();
    if (keyFile) written.push(keyFile);
    if (!start.goesOn()) return false;
    const script = start.script(keyFile);
    if (!script) return true;
    let text = script;
    if (wantsFile(script)) {
      try {
        const file = await start.writeScript(script);
        written.push(file.path);
        text = launchLine(file);
      } catch (reason) {
        // Where no file can be made the script itself is typed. A lock is no
        // such place, and its news may still be on their way here.
        if (String(reason).includes("E_LOCKED")) return false;
      }
    }
    await prompt;
    if (!start.goesOn()) return false;
    await start.type(text);
    read = true;
    return true;
  } finally {
    if (!read && written.length > 0) void start.discard(written).catch(() => undefined);
  }
}
