/**
 * The shell-to-app marks in a terminal stream, for the mock backend.
 *
 * In the app the output pump (Rust) is the only reader of marks. It scans
 * each session's output, checks every mark against the session's key and
 * sends typed events beside the bytes, which it hands on unchanged. The mock
 * backend has no pump, so this module stands in for it: the same scanner, the
 * same verification and the same cut as
 * `crates/core/src/terminal/shell_marks.rs`, written to the same rules and
 * held to the same vector file
 * (`crates/core/tests/data/shell_marks_vectors.json`). A change to one of
 * the two that the other does not follow fails that file's tests.
 *
 * The UI does not read marks from the stream. It gets them as events, from
 * the app's pump or from the mock backend.
 *
 * Three kinds of OSC string are read. Every other string is skipped without
 * being buffered.
 *
 * - `133 ; A|B|C|D|G …`: prompt start, end of the prompt, command start,
 *   command end, git branch with the working directory;
 * - `7 ; file://host/path`: working directory;
 * - `7701 ; …`: a report from the shell's line editor.
 *
 * A string starts with `ESC ]`, or with the 8-bit introducer written as
 * UTF-8 (`C2 9D`). It ends with BEL, `ESC \`, a bare ESC (the string ends
 * and the ESC starts the next sequence) or `C2 9C`. CAN and SUB abort it,
 * other C0 controls inside it are dropped, and any other C1 control written
 * as UTF-8 aborts it. The OSC number is read as a number, so `0133` is 133.
 */
import type { TerminalBlockPhase } from "./generated/TerminalBlockPhase";
import type { TerminalEvent } from "./generated/TerminalEvent";

/** The events that are read from marks. */
export type MarkEvent = Extract<
  TerminalEvent,
  { kind: "block" | "cwd" | "branch" | "lineReport" }
>;

/** A mark's event with the number of bytes of its chunk that come before it. */
export interface IndexedMark {
  at: number;
  event: MarkEvent;
}

/** A piece of a chunk, in stream order. */
export type MarkSegment =
  /** Bytes to hand on unchanged: a view of the chunk given to `splitMarks`. */
  | { kind: "data"; bytes: Uint8Array }
  /**
   * A mark. Every byte before it in the stream is in an earlier `data`
   * segment, and no later byte is.
   */
  | { kind: "mark"; event: MarkEvent };

/**
 * Longest mark body kept, in bytes. The hooks cut a command line at 8192
 * characters and percent-encoding makes at most 12 bytes of one character,
 * so every honest mark fits. A longer body is skipped.
 */
export const MAX_MARK_BODY = 128 * 1024;

/**
 * The key of every session of the mock backend, and of recorded streams that
 * are replayed into it. It is a fixed test value, written in the shared
 * vector file too: nothing depends on it being unknown.
 */
export const TEST_MARK_KEY = "000102030405060708090a0b0c0d0e0f";

/** The most bytes the pump puts into one data event. */
export const MAX_DATA_EVENT = 64 * 1024;

/** A body buffer that grew past this is freed instead of reused. */
const REUSE_LIMIT = 8 * 1024;

/** The largest OSC number that is read. A number above it is another string. */
const LARGEST_NUMBER = 7701;

/** Number of hex digits in a key. */
const KEY_DIGITS = 32;

/** What introduces the key at the end of a mark's body: `;k=`. */
const KEY_FIELD_PREFIX = [0x3b, 0x6b, 0x3d];

/** Length of the key field: the prefix and the digits. */
const KEY_FIELD_LENGTH = KEY_FIELD_PREFIX.length + KEY_DIGITS;

// The scanner's states.
/** Outside any string. */
const GROUND = 0;
/** Ground, after `C2`: `9D` would be the 8-bit OSC introducer. */
const GROUND_C2 = 1;
/** After ESC. */
const ESCAPE = 2;
/** In a string whose number is still being read. */
const OSC_NUMBER = 3;
/** In one of the three kinds of string: bytes are kept. */
const OSC_BODY = 4;
/** In any other string, or one that grew too long: bytes are skipped. */
const OSC_SKIP = 5;

/** OSC 133. */
const PROMPT = 133;
/** OSC 7. */
const CWD = 7;
/** OSC 7701. */
const LINE_EDITOR = 7701;

const NO_BYTES = new Uint8Array(0);
const utf8Encoder = new TextEncoder();
// Bytes that are not UTF-8 become U+FFFD and a byte-order mark is a
// character like any other, as in Rust's `String::from_utf8_lossy`.
const utf8Decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

function decodeLossy(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

function isOurs(number: number | null): boolean {
  return number === PROMPT || number === CWD || number === LINE_EDITOR;
}

/**
 * Streaming scanner and verifier. Feed it every chunk of one session's
 * output, in order.
 *
 * The shell integration ends each mark with `;k=` and the session's key. A
 * scanner without a key, and a scanner that has not yet seen its key, give
 * every mark the legacy treatment: only the letter and `D`'s exit code are
 * read, working directory and branch are reported as unverified, and line
 * reports are ignored. The first mark that carries the key makes the session
 * verified for good: from then on a mark without the key produces nothing.
 *
 * OSC 7 has no room for a key, so it never counts as a mark that carries
 * one: a session that is not verified reports it, as unverified, and a
 * verified session does not. Where it stands says nothing about who sent it.
 * One write to a terminal is not atomic, so the bytes of another program can
 * land inside the hook's own write, directly in front of a keyed mark. The
 * verified working directory is the `cwd=` field of a keyed `133;G`.
 */
export class ShellMarkScanner {
  /**
   * When set to an array, every string of the three kinds that ended
   * properly is added to it as `number;payload`, before any verification:
   * what a terminal hands to its handler for that number. For tests.
   */
  strings: string[] | null = null;

  private state = GROUND;
  /** The OSC number so far; `null` before its first digit. */
  private number: number | null = null;
  /** Everything after the number, starting with its `;`. */
  private body = NO_BYTES;
  private bodyLength = 0;
  /**
   * The previous byte of the string was `C2`, the possible first half of a
   * C1 control written as UTF-8.
   */
  private c2 = false;
  /**
   * The previous byte of the string was ESC: the next byte decides between
   * `ESC \` and a new sequence.
   */
  private escape = false;
  /** The key's digits as bytes; `null` for a session without a key. */
  private readonly key: Uint8Array | null;
  /** The two halves of the key's digits; none for a session without a key. */
  private readonly keyHalves: string[];
  private seenKey = false;

  /**
   * `key`: the key the session's shell was given, 32 lower-case hex digits.
   * Without one every mark gets the legacy treatment.
   */
  constructor(key: string | null = null) {
    if (key !== null && !/^[0-9a-f]{32}$/.test(key)) {
      throw new RangeError("a mark key is 32 lower-case hex digits");
    }
    this.key = key === null ? null : utf8Encoder.encode(key);
    const half = KEY_DIGITS / 2;
    this.keyHalves = key === null ? [] : [key.slice(0, half), key.slice(half)];
  }

  /** Whether a mark with the session's key has been seen. */
  get verified(): boolean {
    return this.seenKey;
  }

  /**
   * Each mark's event with the number of bytes of `data` that come before
   * it in the stream. The offsets never decrease.
   */
  push(data: Uint8Array): IndexedMark[] {
    const out: IndexedMark[] = [];
    let i = 0;
    while (i < data.length) {
      const byte = data[i];
      switch (this.state) {
        case GROUND:
          // Plain output: nothing to do until the next byte that can start
          // a string.
          while (i < data.length && data[i] !== 0x1b && data[i] !== 0xc2) {
            i += 1;
          }
          if (i === data.length) return out;
          this.state = data[i] === 0x1b ? ESCAPE : GROUND_C2;
          break;
        case GROUND_C2:
          if (byte === 0x9d) {
            this.beginString();
          } else {
            // Look at this byte again: it may be ESC or `C2`.
            this.state = GROUND;
            continue;
          }
          break;
        case ESCAPE:
          if (byte === 0x5d) {
            this.beginString();
          } else if (byte === 0x18 || byte === 0x1a) {
            this.state = GROUND;
          } else if (byte <= 0x1f || byte === 0x7f) {
            // A terminal executes or ignores these without leaving the
            // escape sequence, and a second ESC starts it again: `]` can
            // still follow.
          } else if (byte === 0xc2) {
            this.state = GROUND;
            continue;
          } else {
            this.state = GROUND;
          }
          break;
        default:
          // In a string.
          if (this.escape) {
            this.escape = false;
            if (byte === 0x5c) {
              this.endString(i + 1, out);
              this.state = GROUND;
              i += 1;
            } else {
              // A bare ESC ended the string. This byte belongs to the
              // sequence that ESC started.
              this.endString(i, out);
              this.state = ESCAPE;
            }
            continue;
          }
          if (this.c2) {
            this.c2 = false;
            if (byte >= 0x80 && byte <= 0x9f) {
              // A C1 control written as UTF-8. Its first byte is not part
              // of the body.
              if (this.state === OSC_BODY && this.bodyLength > 0) {
                this.bodyLength -= 1;
              }
              if (byte === 0x9c) {
                this.endString(i + 1, out);
                this.state = GROUND;
              } else if (byte === 0x9d) {
                this.abortString();
                this.beginString();
              } else {
                this.abortString();
              }
              i += 1;
              continue;
            }
          }
          if (byte === 0x07) {
            this.endString(i + 1, out);
            this.state = GROUND;
          } else if (byte === 0x1b) {
            this.escape = true;
          } else if (byte === 0x18 || byte === 0x1a) {
            this.abortString();
          } else if (byte <= 0x1f) {
            // Every other C0 control is dropped and the string goes on.
          } else {
            this.c2 = byte === 0xc2;
            if (this.state === OSC_NUMBER) {
              this.numberStep(byte);
            } else if (this.state === OSC_BODY) {
              if (this.bodyLength >= MAX_MARK_BODY) {
                this.skipString();
              } else {
                this.keep(byte);
              }
            }
          }
      }
      i += 1;
    }
    return out;
  }

  private beginString(): void {
    this.state = OSC_NUMBER;
    this.number = null;
    this.bodyLength = 0;
    this.c2 = false;
    this.escape = false;
  }

  /**
   * One byte of the OSC number, or the byte that ends it. Decides as early
   * as possible whether the string is one of the three kinds.
   */
  private numberStep(byte: number): void {
    if (byte >= 0x30 && byte <= 0x39) {
      const number = (this.number ?? 0) * 10 + (byte - 0x30);
      if (number > LARGEST_NUMBER) {
        this.skipString();
      } else {
        this.number = number;
      }
    } else if (byte === 0x3b && isOurs(this.number)) {
      this.keep(byte);
      this.state = OSC_BODY;
    } else {
      this.skipString();
    }
  }

  /** Adds one byte to the body. */
  private keep(byte: number): void {
    if (this.bodyLength === this.body.length) {
      const grown = new Uint8Array(Math.max(64, 2 * this.body.length));
      grown.set(this.body);
      this.body = grown;
    }
    this.body[this.bodyLength] = byte;
    this.bodyLength += 1;
  }

  /** The rest of this string is of no interest. */
  private skipString(): void {
    this.forgetBody();
    this.state = OSC_SKIP;
  }

  /** The string was cut off and nothing of it counts. */
  private abortString(): void {
    this.forgetBody();
    this.state = GROUND;
  }

  /** Empties the body buffer, and frees it when a long body made it large. */
  private forgetBody(): void {
    if (this.body.length > REUSE_LIMIT) this.body = NO_BYTES;
    this.bodyLength = 0;
  }

  /**
   * The string ended properly; `end` bytes of the chunk belong to it and to
   * what came before it.
   */
  private endString(end: number, out: IndexedMark[]): void {
    const ours = this.state === OSC_BODY && isOurs(this.number);
    const body = this.body.subarray(0, this.bodyLength);
    if (ours) {
      this.strings?.push(`${this.number}${decodeLossy(body)}`);
      // The key is tested before anything else is read, so the check
      // depends on no decoding. OSC 7 has no key field: all of it is the
      // directory.
      const keyed = this.number !== CWD && this.endsWithKey(body);
      const fields = keyed
        ? body.subarray(0, body.length - KEY_FIELD_LENGTH)
        : body;
      if (keyed) this.seenKey = true;
      if (keyed || !this.seenKey) {
        for (const event of parseMark(this.number, fields, keyed)) {
          if (event && (keyed || !this.showsKey(event))) {
            out.push({ at: end, event });
          }
        }
      }
    }
    this.forgetBody();
  }

  /** Whether `body` ends with the key field of this session. */
  private endsWithKey(body: Uint8Array): boolean {
    const key = this.key;
    if (key === null || body.length < KEY_FIELD_LENGTH) return false;
    const field = body.subarray(body.length - KEY_FIELD_LENGTH);
    let difference = 0;
    for (let i = 0; i < KEY_FIELD_PREFIX.length; i += 1) {
      difference |= field[i] ^ KEY_FIELD_PREFIX[i];
    }
    for (let i = 0; i < KEY_DIGITS; i += 1) {
      difference |= field[KEY_FIELD_PREFIX.length + i] ^ key[i];
    }
    return difference === 0;
  }

  /**
   * Whether the event of a mark that does not carry the key shows the key or
   * one half of it. Such an event is not reported.
   *
   * One write to a terminal is not atomic. A string that another program
   * leaves open inside the hook's write goes on to the end of the hook's
   * mark, and the key is there.
   */
  private showsKey(event: MarkEvent): boolean {
    let texts: string[] = [];
    if (event.kind === "cwd") texts = [event.host, event.path];
    if (event.kind === "branch") texts = [event.name ?? ""];
    return texts.some((text) => this.keyHalves.some((half) => text.includes(half)));
  }
}

function block(phase: TerminalBlockPhase): Extract<MarkEvent, { kind: "block" }> {
  return { kind: "block", phase, exit_code: null, command: null, integration: null };
}

/**
 * The events of one string, in the order they are reported. `fields` is what
 * follows the number, without the key.
 */
function parseMark(
  number: number | null,
  fields: Uint8Array,
  keyed: boolean,
): (MarkEvent | null)[] {
  const text = decodeLossy(fields[0] === 0x3b ? fields.subarray(1) : fields);
  switch (number) {
    case PROMPT:
      return [
        keyed ? parseBranchCwd(text) : null,
        parsePromptMark(text, keyed),
      ];
    case CWD:
      return [parseCwd(text, false)];
    default:
      return [keyed ? { kind: "lineReport", body: text } : null];
  }
}

/**
 * `text` is what follows `133;`, without the key. Only a keyed mark has its
 * parameters read.
 */
function parsePromptMark(text: string, keyed: boolean): MarkEvent | null {
  const fields = text.split(";");
  switch (fields[0]) {
    case "A": {
      let version: number | null = null;
      let shell = "";
      let bracketedPaste: boolean | null = null;
      for (const field of fields.slice(1)) {
        // kitty marks a continuation prompt this way: not a new prompt.
        if (field === "k=s") return null;
        if (!keyed) continue;
        if (field.startsWith("v=")) {
          version = parseVersion(field.slice(2));
        } else if (field.startsWith("sh=")) {
          const value = field.slice(3);
          if (isShellName(value)) shell = value;
        } else if (field.startsWith("bp=")) {
          const value = field.slice(3);
          bracketedPaste = value === "1" ? true : value === "0" ? false : null;
        }
      }
      const event = block("promptStart");
      if (version !== null) {
        event.integration = { version, shell, bracketed_paste: bracketedPaste };
      }
      return event;
    }
    case "B":
      return block("commandStart");
    case "C": {
      let command: string | null = null;
      let truncated = false;
      let partial = false;
      let late = false;
      if (keyed) {
        for (const field of fields.slice(1)) {
          if (field.startsWith("cmdline_url=")) {
            command = percentDecode(field.slice("cmdline_url=".length));
          } else if (field === "t=1") {
            truncated = true;
          } else if (field === "p=1") {
            partial = true;
          } else if (field === "late=1") {
            late = true;
          }
        }
      }
      const event = block("outputStart");
      if (command !== null) {
        event.command = { text: command, truncated, partial, late };
      }
      return event;
    }
    case "D": {
      const event = block("commandEnd");
      if (fields.length > 1) event.exit_code = parseExitCode(fields[1]);
      return event;
    }
    case "G": {
      const decoded = percentDecode(fields.length > 1 ? fields[1] : "");
      const name = decoded === "" ? null : decoded;
      return {
        kind: "branch",
        name,
        detached: name !== null && fields.slice(2).includes("d=1"),
        verified: keyed,
      };
    }
    default:
      return null;
  }
}

/**
 * The directory in the `cwd=` field of a keyed `133;G`. `text` is what
 * follows `133;`, without the key.
 *
 * The first field is the branch, whatever it looks like. The hook sends the
 * field once. A mark with two holds bytes the hook did not write, and nothing
 * tells which of the two is the hook's, so it gives no directory.
 */
function parseBranchCwd(text: string): MarkEvent | null {
  if (!text.startsWith("G;")) return null;
  const fields = text.split(";").slice(2);
  const urls = fields.filter((field) => field.startsWith("cwd="));
  if (urls.length !== 1) return null;
  return parseCwd(urls[0].slice("cwd=".length), true);
}

/** `file://host/path`, host and path percent-encoded. */
function parseCwd(url: string, verified: boolean): MarkEvent | null {
  if (!url.startsWith("file://")) return null;
  const rest = url.slice("file://".length);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  return {
    kind: "cwd",
    host: percentDecode(rest.slice(0, slash)),
    path: percentDecode(rest.slice(slash)),
    verified,
  };
}

/**
 * An optional sign and decimal digits that fit a signed 32-bit integer.
 * Spaces around them are allowed.
 */
function parseExitCode(field: string): number | null {
  const match = /^ *([+-]?[0-9]+) *$/.exec(field);
  if (!match) return null;
  const value = Number(match[1]);
  if (value < -2147483648 || value > 2147483647) return null;
  // "-0" is zero.
  return value === 0 ? 0 : value;
}

/** Decimal digits that fit an unsigned 32-bit integer. */
function parseVersion(value: string): number | null {
  if (!/^[0-9]+$/.test(value)) return null;
  const version = Number(value);
  return version <= 4294967295 ? version : null;
}

/** Lower-case ASCII letters and digits, at most 16. */
function isShellName(value: string): boolean {
  return /^[a-z0-9]{0,16}$/.test(value);
}

/**
 * Percent-decodes to bytes, then reads them as UTF-8 with U+FFFD for what
 * is not. A `%` that two hex digits do not follow stays as it is.
 */
function percentDecode(input: string): string {
  const bytes = utf8Encoder.encode(input);
  const out = new Uint8Array(bytes.length);
  let length = 0;
  let i = 0;
  while (i < bytes.length) {
    let value = -1;
    if (bytes[i] === 0x25 && i + 3 <= bytes.length) {
      const high = hexValue(bytes[i + 1]);
      const low = hexValue(bytes[i + 2]);
      if (high >= 0 && low >= 0) value = (high << 4) | low;
    }
    if (value >= 0) {
      out[length] = value;
      i += 3;
    } else {
      out[length] = bytes[i];
      i += 1;
    }
    length += 1;
  }
  return decodeLossy(out.subarray(0, length));
}

/** The value of a hex digit, or -1. */
function hexValue(digit: number): number {
  if (digit >= 0x30 && digit <= 0x39) return digit - 0x30;
  if (digit >= 0x61 && digit <= 0x66) return digit - 0x61 + 10;
  if (digit >= 0x41 && digit <= 0x46) return digit - 0x41 + 10;
  return -1;
}

/**
 * Cuts a chunk at its marks. The `data` segments are contiguous, start at
 * the first byte and end at the last: joined, they are `chunk`, for any
 * input and any chunking, by construction. Marks come in stream order, each
 * after every byte up to and including its terminator and before any byte
 * after it.
 *
 * `scanner` holds the session's place in its stream: pass the same one for
 * every chunk of a session. Without one, `chunk` is read as the whole output
 * of a new session of the mock backend.
 *
 * Whatever offsets the scanner reports, the `data` segments cover the chunk
 * exactly once, so the bytes handed on never depend on where it saw a mark.
 */
export function splitMarks(
  chunk: Uint8Array,
  scanner: Pick<ShellMarkScanner, "push"> = new ShellMarkScanner(TEST_MARK_KEY),
): MarkSegment[] {
  const out: MarkSegment[] = [];
  let cursor = 0;
  for (const mark of scanner.push(chunk)) {
    const end = Math.min(mark.at, chunk.length);
    if (end > cursor) {
      out.push({ kind: "data", bytes: chunk.subarray(cursor, end) });
      cursor = end;
    }
    out.push({ kind: "mark", event: mark.event });
  }
  if (cursor < chunk.length) {
    out.push({ kind: "data", bytes: chunk.subarray(cursor) });
  }
  return out;
}

/**
 * What the output pump sends for one read of a session's output: the bytes
 * as base64 in `data` events, and each mark's event after every byte up to
 * the end of the mark and before any byte after it. The marks stay in the
 * bytes. `scanner` is as for `splitMarks`.
 */
export function pumpOutput(
  chunk: Uint8Array,
  scanner: Pick<ShellMarkScanner, "push"> = new ShellMarkScanner(TEST_MARK_KEY),
): TerminalEvent[] {
  const events: TerminalEvent[] = [];
  for (const segment of splitMarks(chunk, scanner)) {
    if (segment.kind === "mark") {
      events.push(segment.event);
      continue;
    }
    const { bytes } = segment;
    for (let start = 0; start < bytes.length; start += MAX_DATA_EVENT) {
      const data = base64(bytes.subarray(start, start + MAX_DATA_EVENT));
      events.push({ kind: "data", data, dropped: false });
    }
  }
  return events;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 4096) {
    // `apply` takes the bytes as they lie. Spread into arguments they go
    // through an iterator one by one, which costs more than all the rest.
    const part = bytes.subarray(start, start + 4096) as unknown as number[];
    binary += String.fromCharCode.apply(null, part);
  }
  return btoa(binary);
}
