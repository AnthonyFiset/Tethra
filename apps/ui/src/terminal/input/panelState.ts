/**
 * What the prompt panel shows, decided without touching the DOM: which state
 * the panel is in, whether the running program is asking for a secret, how
 * elapsed time reads, and how a long path or branch name is shortened.
 */

export type PanelConnection = "connected" | "connecting" | "reconnecting" | "closed";

export type PanelState =
  /** At the prompt: the editor holds the shell's line. */
  | "idle"
  /** A slash command is being typed; nothing reaches the shell. */
  | "local"
  /** The editor cannot mirror the shell's line, so the shell's own prompt is shown above. */
  | "shellUi"
  /** The shell searches its history, and what is typed is what it looks for. */
  | "search"
  /** A program is running; keys belong to it. */
  | "running"
  /** The running program is asking for a password or another secret. */
  | "secret"
  /** The link to the host is being set up or restored. */
  | "reconnecting"
  /** The session is over. */
  | "ended";

export interface PanelInputs {
  /** This panel is the typing target of a visible, connected pane. */
  active: boolean;
  /** A command is executing in the session. */
  runningCmd: boolean;
  /** The terminal is on its alternate screen. */
  interactive: boolean;
  /** The shell's line cannot be mirrored; its own prompt is left uncovered. */
  uncover: boolean;
  /** The shell's search in its history can be read. */
  search?: boolean;
  /** The local slash command being typed, or null. */
  localCmd: string | null;
  /** State of the link to the host. Not passed means the caller does not track it. */
  connection?: PanelConnection;
  /** The row under the cursor reads as a request for a secret. */
  secret: boolean;
  /** The editor's textarea has keyboard focus. */
  focused?: boolean;
}

export interface PanelView {
  state: PanelState;
  /** The editor's text is shown; otherwise a status line takes the editor line. */
  editorShown: boolean;
  readOnly: boolean;
  /** Colour of the rail at the left edge: the accent marks the place to type. */
  rail: "accent" | "quiet";
  /** The context row is drawn fainter: this pane is not the active one. */
  dimContext: boolean;
}

/** The one place that picks the panel's state. */
export function panelView(inputs: PanelInputs): PanelView {
  const busy = inputs.interactive || inputs.runningCmd;
  let state: PanelState;
  if (inputs.connection === "closed") state = "ended";
  else if (inputs.connection === "connecting" || inputs.connection === "reconnecting") {
    state = "reconnecting";
  } else if (busy) state = inputs.secret ? "secret" : "running";
  else if (inputs.localCmd !== null) state = "local";
  else if (inputs.uncover) state = "shellUi";
  else if (inputs.search) state = "search";
  else state = "idle";

  const typedHere =
    state === "idle" || state === "local" || state === "shellUi" || state === "search";
  return {
    state,
    editorShown: typedHere,
    readOnly: !typedHere || inputs.uncover,
    rail: typedHere && inputs.focused === true ? "accent" : "quiet",
    dimContext: !inputs.active,
  };
}

const SECRET_WORD = /\b(?:password|passphrase|pass phrase|passcode|verification code|pin)\b/gi;
const QUOTED = /'[^'\n]*'|"[^"\n]*"/g;
/** Longest text allowed between the word and the colon that ends the prompt. */
const SECRET_TAIL_MAX = 40;
/** A prompt is short; only the end of a very long row is examined. */
const SECRET_ROW_MAX = 512;

/**
 * True when `rowText`, the text of the row up to the cursor, reads as a
 * request for a secret: `[sudo] password for dev:`, `Enter passphrase for key
 * '/x':`, `Verification code:`. The row must end in a colon, and a word for a
 * secret must stand at most 40 characters before it with no other colon in
 * between. A quoted part counts as nothing and may hold colons, as in
 * `Password for 'https://host':`.
 *
 * The answer only chooses what the panel displays. No key is routed by it.
 */
export function isSecretPrompt(rowText: string): boolean {
  const text = rowText.slice(-SECRET_ROW_MAX).replace(/\s+$/, "");
  if (!text.endsWith(":")) return false;
  let wordEnd = -1;
  SECRET_WORD.lastIndex = 0;
  for (let match = SECRET_WORD.exec(text); match; match = SECRET_WORD.exec(text)) {
    wordEnd = match.index + match[0].length;
  }
  if (wordEnd < 0) return false;
  const tail = text.slice(wordEnd, -1).replace(QUOTED, "");
  return tail.length <= SECRET_TAIL_MAX && !tail.includes(":");
}

/** Elapsed time as `8s`, `1m 04s` or `1h 02m`. */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const two = (value: number) => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}h ${two(minutes)}m`;
  if (minutes > 0) return `${minutes}m ${two(seconds)}s`;
  return `${seconds}s`;
}

const ELLIPSIS = "…";

function length(text: string): number {
  return Array.from(text).length;
}

/**
 * A path for a narrow place, with `~` for the home directory already in it
 * (`placeToShow`). When it is longer than `maxChars`, whole leading segments
 * are replaced by `…/` until it fits, so the end of the path stays readable.
 * The last segment is never dropped.
 */
export function shortenPath(path: string, maxChars: number): string {
  const shown = path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
  const room = Number.isFinite(maxChars) ? Math.floor(maxChars) : 0;
  if (length(shown) <= room) return shown;

  const body = shown.startsWith("~/") ? shown.slice(2) : shown;
  const segments = body.split("/").filter((segment) => segment !== "");
  if (segments.length < 2) return shown;
  for (let first = 1; first < segments.length; first++) {
    const candidate = `${ELLIPSIS}/${segments.slice(first).join("/")}`;
    if (length(candidate) <= room || first === segments.length - 1) return candidate;
  }
  return shown;
}

/** `text` in at most `max` characters, cut in the middle so both ends stay readable. */
export function middleTruncate(text: string, max: number): string {
  const chars = Array.from(text);
  const room = Math.max(1, Math.floor(max));
  if (chars.length <= room) return text;
  const head = Math.ceil((room - 1) / 2);
  const tail = Math.floor((room - 1) / 2);
  return chars.slice(0, head).join("") + ELLIPSIS + (tail > 0 ? chars.slice(-tail).join("") : "");
}
