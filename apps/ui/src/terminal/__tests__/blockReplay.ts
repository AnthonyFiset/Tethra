// Plays a recorded shell session into the real terminal (xterm.js, never
// opened) and the real block tracker, in the order the app delivers it:
// the bytes up to a prompt mark are written first, then the mark's event is
// queued and applied once those bytes have been parsed.

import type { IMarker, Terminal } from "@xterm/xterm";

import type { TerminalBlockPhase } from "../../lib/generated/TerminalBlockPhase";
import type { TerminalEvent } from "../../lib/generated/TerminalEvent";
import { noteSubmittedCommand, noteUserInput, queueBlockPhase } from "../blocks";
import {
  createTerminal,
  deliverPlace,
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

export interface MarkEvent {
  phase: TerminalBlockPhase;
  exitCode: number | null;
  command: { text: string; truncated: boolean; partial: boolean; late: boolean } | null;
  integration: { version: number; shell: string; bracketed_paste: boolean | null } | null;
}

/** `%XX` is one byte; a `%` not followed by two hex digits stays as it is. */
function decodeCommandLine(encoded: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; ) {
    const hex = encoded[i] === "%" ? encoded.slice(i + 1, i + 3) : "";
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 3;
      continue;
    }
    const ch = String.fromCodePoint(encoded.codePointAt(i) as number);
    bytes.push(...encoder.encode(ch));
    i += ch.length;
  }
  return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}

/**
 * A stand-in, for tests, for the part of the output pump that turns shell
 * marks into events (the real one is in the Rust core). It follows the
 * pump's rules as far as these recordings exercise them:
 *
 * - a mark is keyed when its last field is `k=` followed by the session's key;
 * - a session opened without a key never verifies; one opened with a key is
 *   verified, for life, from its first keyed mark on;
 * - until then every mark is reported the old way: which mark it is, and the
 *   exit status of a command end, nothing else;
 * - after that a mark without the key is not reported at all, and a keyed
 *   mark carries what the shell said: the hook's version, shell and paste
 *   mode at a prompt start, that it is the shell's own at a prompt's end, the
 *   command line at a command start.
 */
export function createMarkReader(
  key: string | null,
): (letter: string, payload: string) => MarkEvent | null {
  let verified = false;
  return (letter, payload) => {
    const fields = payload === "" ? [] : payload.slice(1).split(";");
    const keyed = key !== null && fields.at(-1) === `k=${key}`;
    if (keyed) {
      verified = true;
      fields.pop();
    } else if (verified) {
      return null;
    }
    const phase = PHASES[letter];
    const status = fields[0] ?? "";
    const exitCode =
      phase === "commandEnd" && /^-?\d+$/.test(status) ? Number.parseInt(status, 10) : null;
    const event: MarkEvent = { phase, exitCode, command: null, integration: null };
    if (!verified) return event;

    const value = (name: string): string | undefined =>
      fields.find((f) => f.startsWith(`${name}=`))?.slice(name.length + 1);
    if (phase === "promptStart" && value("v") !== undefined) {
      const paste = value("bp");
      event.integration = {
        version: Number.parseInt(value("v") as string, 10),
        shell: value("sh") ?? "",
        bracketed_paste: paste === undefined ? null : paste === "1",
      };
    }
    if (phase === "commandStart") event.integration = { version: 2, shell: "", bracketed_paste: null };
    if (phase === "outputStart" && value("cmdline_url") !== undefined) {
      event.command = {
        text: decodeCommandLine(value("cmdline_url") as string),
        truncated: value("t") === "1",
        partial: value("p") === "1",
        late: value("late") === "1",
      };
    }
    return event;
  };
}

type PlaceEvent = Extract<TerminalEvent, { kind: "cwd" | "branch" }>;

/**
 * The same for the reports of where the shell is, `133;G` and OSC 7. A signed
 * report names the branch, and the directory too where it has a `cwd=` field.
 * OSC 7 is heard until a session is verified, and after that it is not.
 */
export function createPlaceReader(
  key: string | null,
): (body: string) => PlaceEvent[] {
  let verified = false;
  const directory = (url: string): PlaceEvent[] => {
    const parts = /^file:\/\/([^/]*)(\/.*)$/s.exec(url);
    if (!parts) return [];
    const [host, path] = parts.slice(1).map(decodeCommandLine);
    return [{ kind: "cwd", host, path, verified }];
  };
  return (body) => {
    const signed = key !== null && body.endsWith(`;k=${key}`);
    if (signed) verified = true;
    else if (verified) return [];
    if (body.startsWith("7;")) return directory(body.slice(2));
    if (!body.startsWith("133;G;")) return [];
    const parts = body.slice("133;G;".length).split(";");
    // The key can stand in front of the text as well: `k=…;n=…;k=…;`.
    const [name, ...fields] = signed && parts[0] === `k=${key}` ? parts.slice(3) : parts;
    const url = signed ? fields.find((field) => field.startsWith("cwd=")) : undefined;
    return [
      ...(url ? directory(url.slice("cwd=".length)) : []),
      {
        kind: "branch",
        name: decodeCommandLine(name) || null,
        detached: fields.includes("d=1"),
        verified,
      },
    ];
  };
}

export interface MarkedReplay {
  sessionId: string;
  terminal: Terminal;
  /** Steps not played yet. */
  left(): number;
  /** Play the next `count` steps; all that are left when omitted. */
  play(count?: number): Promise<void>;
  /** Play up to and including the next step whose keys are exactly `keys`. */
  playThrough(keys: string): Promise<void>;
  /** Deliver bytes that are not part of the recording, as the app would. */
  feed(stream: string): Promise<void>;
  close(): void;
}

export interface MarkedReplayOptions {
  /** The key the app opened the session with. Default: the recording's key.
   * `null`: a session that cannot verify any mark. */
  key?: string | null;
  /** Arrival time given to each mark. Default: the wall clock. */
  clock?: () => number;
  /** Whether the app reports the user's keys to the block model. */
  reportsInput?: boolean;
  /** Changes a mark's event before it is delivered (what a newer hook would
   * have said, where the recorded one says nothing). */
  amend?: (event: MarkEvent) => MarkEvent;
}

export async function openMarkedReplay(
  recording: MarkedRecording,
  sessionId: string,
  options: MarkedReplayOptions = {},
): Promise<MarkedReplay> {
  const { terminal } = createTerminal(sessionId, {
    onInput: () => {},
    onResize: () => {},
  });
  terminal.resize(recording.cols, recording.rows);
  const key = options.key === undefined ? recording.key : options.key;
  const read = createMarkReader(key);
  const readPlace = createPlaceReader(key);
  const clock = options.clock ?? Date.now;
  const settled = () =>
    new Promise<void>((resolve) => terminal.write("", () => resolve()));

  const deliver = async (stream: string): Promise<void> => {
    const marks = /\x1b\]((?:133;([A-DG])|7(?=;))((?:;[^\x07\x1b]*)?))(?:\x07|\x1b\\)/g;
    let from = 0;
    for (const mark of stream.matchAll(marks)) {
      const upTo = mark.index + mark[0].length;
      writeTerminal(sessionId, encoder.encode(stream.slice(from, upTo)));
      from = upTo;
      for (const event of readPlace(mark[1])) deliverPlace(sessionId, event);
      const reported = mark[2] in PHASES ? read(mark[2], mark[3]) : null;
      if (!reported) continue;
      const event = options.amend ? options.amend(reported) : reported;
      if (event.phase === "commandEnd" || event.phase === "promptStart") {
        recoverAtPromptBoundary(sessionId);
      }
      queueBlockPhase(sessionId, event.phase, event.exitCode, {
        command: event.command,
        integration: event.integration,
        at: clock(),
      });
      scheduleFlushBlockPhases(sessionId);
    }
    if (from < stream.length) {
      writeTerminal(sessionId, encoder.encode(stream.slice(from)));
    }
    await settled();
  };

  let next = 0;
  let line = "";
  const playOne = async (): Promise<void> => {
    const [keys, received, to] = recording.steps[next];
    next += 1;
    if (typeof to === "object") terminal.resize(to.cols, to.rows);
    if (keys !== "" && options.reportsInput !== false) noteUserInput(sessionId);
    if (to !== "program") {
      // The prompt box records the line it submits.
      for (const ch of keys) {
        if (ch === "\r") {
          if (line.trim() !== "") noteSubmittedCommand(sessionId, line);
          line = "";
        } else if (ch === "\x03") {
          line = "";
        } else if (ch >= " ") {
          line += ch;
        }
      }
    }
    await deliver(received);
  };

  return {
    sessionId,
    terminal,
    left: () => recording.steps.length - next,
    async play(count) {
      const until = count === undefined ? recording.steps.length : next + count;
      while (next < until && next < recording.steps.length) await playOne();
    },
    async playThrough(keys) {
      while (next < recording.steps.length) {
        const sent = recording.steps[next][0];
        await playOne();
        if (sent === keys) return;
      }
      throw new Error(`the recording has no later step that sends ${JSON.stringify(keys)}`);
    },
    feed: deliver,
    close: () => disposeTerminal(sessionId),
  };
}
