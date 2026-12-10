// Plays a recorded shell session into the real terminal (xterm.js, never
// opened) and the real block tracker, in the order the app delivers it:
// the bytes up to a prompt mark are written first, then the mark's event is
// queued and applied once those bytes have been parsed.

import type { IMarker, Terminal } from "@xterm/xterm";

import type { TerminalBlockPhase } from "../../lib/generated/TerminalBlockPhase";
import { noteSubmittedCommand, queueBlockPhase } from "../blocks";
import {
  createTerminal,
  disposeTerminal,
  recoverAtPromptBoundary,
  scheduleFlushBlockPhases,
  writeTerminal,
} from "../registry";

export interface RecordedLine {
  /** The keys the user typed; a submitted line ends with "\r". */
  typed: string;
  /**
   * Where the keys went. "box": the shell was at a prompt, so they went
   * through the prompt box. "program": a command was running and read them
   * from the terminal itself.
   */
  into: "box" | "program";
  /** Every byte the terminal received in answer, in order. */
  output: string;
}

export interface Recording {
  cols: number;
  rows: number;
  /** What the shell printed before the first key. */
  startup: string;
  lines: RecordedLine[];
}

export interface Replay {
  sessionId: string;
  terminal: Terminal;
  /** Type one recorded line and deliver what the terminal received in answer. */
  play(line: RecordedLine): Promise<void>;
  /** The rows on which the shell said "a prompt starts here", oldest first. */
  markedPromptRows(): number[];
  close(): void;
}

const PHASES: Record<string, TerminalBlockPhase> = {
  A: "promptStart",
  B: "commandStart",
  C: "outputStart",
  D: "commandEnd",
};
const encoder = new TextEncoder();

export async function openReplay(
  recording: Recording,
  sessionId: string,
): Promise<Replay> {
  const { terminal } = createTerminal(sessionId, {
    onInput: () => {},
    onResize: () => {},
  });
  terminal.resize(recording.cols, recording.rows);
  const promptMarkers: IMarker[] = [];

  /** Resolves when everything written so far has been parsed and applied. */
  const settled = () =>
    new Promise<void>((resolve) => terminal.write("", () => resolve()));

  const deliver = async (stream: string): Promise<void> => {
    const marks = /\x1b\]133;([A-D])(?:;([^\x07\x1b]*))?(?:\x07|\x1b\\)/g;
    let from = 0;
    for (const mark of stream.matchAll(marks)) {
      const upTo = mark.index + mark[0].length;
      writeTerminal(sessionId, encoder.encode(stream.slice(from, upTo)));
      from = upTo;

      const phase = PHASES[mark[1]];
      const exitCode =
        phase === "commandEnd" && mark[2] ? Number.parseInt(mark[2], 10) : null;
      if (phase === "commandEnd" || phase === "promptStart") {
        recoverAtPromptBoundary(sessionId);
      }
      queueBlockPhase(sessionId, phase, Number.isNaN(exitCode) ? null : exitCode);
      scheduleFlushBlockPhases(sessionId);
      if (phase === "promptStart") {
        // Runs after the bytes before the mark: the cursor is on the row the
        // shell is about to draw its prompt on.
        terminal.write("", () => {
          promptMarkers.push(terminal.registerMarker(0));
        });
      }
    }
    if (from < stream.length) {
      writeTerminal(sessionId, encoder.encode(stream.slice(from)));
    }
    await settled();
  };

  await deliver(recording.startup);

  return {
    sessionId,
    terminal,
    async play(line) {
      // The prompt box records the line it submits; keys that go to a running
      // program pass through unrecorded.
      if (line.into === "box" && line.typed.endsWith("\r")) {
        noteSubmittedCommand(sessionId, line.typed.slice(0, -1));
      }
      await deliver(line.output);
    },
    markedPromptRows: () =>
      promptMarkers.filter((m) => !m.isDisposed).map((m) => m.line),
    close: () => disposeTerminal(sessionId),
  };
}

// ---------------------------------------------------------------------------
// Sessions recorded with the version 2 hooks.

/** One step of a recording: the keys sent, the bytes received in answer, and
 * (optionally) that the keys went to a running program rather than through
 * the prompt box, or that the terminal was resized before the bytes came. */
export type RecordedStep =
  | [keys: string, received: string]
  | [keys: string, received: string, to: "program" | { rows: number; cols: number }];

export interface MarkedRecording {
  shell: "zsh" | "bash";
  cols: number;
  rows: number;
  /** The key the session was opened with; every mark in `steps` carries it. */
  key: string;
  /** The first step is what the shell printed before the first key. */
  steps: RecordedStep[];
}
