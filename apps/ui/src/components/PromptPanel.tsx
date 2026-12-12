import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { Lock } from "lucide-react";
import { sendTerminalInput } from "../lib/ipc";
import {
  getBlockChromeSnapshot,
  noteSubmittedCommand,
  readActiveShellInputLine,
  sessionHasRunningCommand,
  setUncoverLivePrompt,
  subscribeBlockChanges,
} from "../terminal/blocks";
import { noteUserBytes } from "../terminal/inputLane";
import { clearTerminalViewport, getTerminalInstance } from "../terminal/registry";
import { scheduleBlockOverlaySync } from "../terminal/blockOverlay";
import {
  readInputMetrics,
  sameMetrics,
  type InputMetrics,
} from "../terminal/input/metrics";
import {
  formatElapsed,
  isSecretPrompt,
  panelView,
  type PanelConnection,
} from "../terminal/input/panelState";
import {
  isUnclaimedKey,
  registerEditor,
  releaseSessionFocus,
  settleSessionFocus,
} from "../terminal/input/focus";
import {
  followRuns,
  runCommandText,
  runEnded,
  runStartedAt,
} from "../terminal/input/runClock";
import { displaySafe } from "../terminal/pure/displaySafe";
import { SessionContextBar } from "./SessionContextBar";
import "../terminal/input/input.css";

interface PromptPanelProps {
  sessionId: string;
  /** When true, this panel is the default typing target. */
  active?: boolean;
  cwd?: string;
  gitBranch?: string;
  /** Name of the host, shown in the context row. */
  hostLabel?: string;
  /** State of the link to the host. Not passed: the session is taken to be up. */
  connection?: PanelConnection;
  /** Home directory of the session's user; the path shows it as `~`. */
  homeDir?: string;
  meta?: string;
  onPaste?: (text: string) => void;
}

const encoder = new TextEncoder();

const PLACEHOLDER = "Run a command";
const HOST_LABEL_MAX = 64;

/** How many wrapped rows above the cursor's row still belong to one prompt. */
const PROMPT_ROWS_JOINED = 4;

/**
 * The text in front of the cursor on its row, together with the rows that
 * row wraps from: what a program printed last without ending the line.
 */
function textBeforeCursor(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  let y = buffer.baseY + buffer.cursorY;
  let line = buffer.getLine(y);
  if (!line) return "";
  let text = line.translateToString(false, 0, buffer.cursorX);
  for (let joined = 0; line.isWrapped && joined < PROMPT_ROWS_JOINED; joined++) {
    y -= 1;
    line = buffer.getLine(y);
    if (!line) break;
    text = line.translateToString(false) + text;
  }
  return text;
}

/**
 * What the block tracker knows about the command that is running now: its
 * text for display, and a number that differs from one command to the next,
 * undefined when the tracker cannot say when the command started.
 * Null when the tracker can no longer point at the command: a program that
 * clears the screen removes the marks the tracker follows it by.
 */
function runningCommand(sessionId: string): { text: string; key: number | undefined } | null {
  const active = getBlockChromeSnapshot(sessionId)?.blocks.find(
    (block) => block.kind === "active",
  );
  return active ? { text: active.commandText, key: active.meta.startedAt ?? undefined } : null;
}

/** Map a keyboard event to raw PTY bytes (xterm-compatible). */
function encodeKeyToPty(event: KeyboardEvent): Uint8Array | null {
  if (event.isComposing) return null;
  // App chords (⌘K, ⌘F, ⌘C, ⌘V, …) stay with the UI.
  if (event.metaKey) return null;

  if (event.ctrlKey && !event.altKey) {
    const k = event.key.length === 1 ? event.key.toLowerCase() : "";
    if (k >= "a" && k <= "z") {
      return new Uint8Array([k.charCodeAt(0) - 96]);
    }
    if (event.key === " " || event.key === "@") return new Uint8Array([0x00]);
    if (event.key === "[") return new Uint8Array([0x1b]);
    if (event.key === "\\") return new Uint8Array([0x1c]);
    if (event.key === "]") return new Uint8Array([0x1d]);
    if (event.key === "^" || event.key === "6") return new Uint8Array([0x1e]);
    if (event.key === "_") return new Uint8Array([0x1f]);
    if (event.key === "Enter") return new Uint8Array([0x0a]); // LF
    return null;
  }

  if (event.altKey && !event.ctrlKey) {
    if (event.key === "Backspace") return new Uint8Array([0x1b, 0x7f]);
    if (event.key === "ArrowLeft") return encoder.encode("\x1bb");
    if (event.key === "ArrowRight") return encoder.encode("\x1bf");
    if (event.key.length === 1) return encoder.encode(`\x1b${event.key}`);
    return null;
  }

  switch (event.key) {
    case "Enter":
      return event.shiftKey
        ? encoder.encode("\x1b\r")
        : new Uint8Array([0x0d]);
    case "Backspace":
      return new Uint8Array([0x7f]);
    case "Tab":
      return event.shiftKey
        ? encoder.encode("\x1b[Z")
        : new Uint8Array([0x09]);
    case "Escape":
      return new Uint8Array([0x1b]);
    case "ArrowUp":
      return encoder.encode("\x1b[A");
    case "ArrowDown":
      return encoder.encode("\x1b[B");
    case "ArrowRight":
      return encoder.encode("\x1b[C");
    case "ArrowLeft":
      return encoder.encode("\x1b[D");
    case "Home":
      return encoder.encode("\x1b[H");
    case "End":
      return encoder.encode("\x1b[F");
    case "Delete":
      return encoder.encode("\x1b[3~");
    case "PageUp":
      return encoder.encode("\x1b[5~");
    case "PageDown":
      return encoder.encode("\x1b[6~");
    default:
      if (event.key.length === 1) return encoder.encode(event.key);
      return null;
  }
}

/**
 * Warp-style session input: every keystroke is forwarded live to the PTY.
 * The box mirrors the shell's own input line (OSC 133 prompt → cursor) so
 * Tab completion and history appear here. No divergent local draft.
 *
 * Fallback (if mirror stays empty after live keys): uncover the live PS1
 * and show a caret-only box — see `uncover` state.
 */
export function PromptPanel({
  sessionId,
  active = true,
  cwd,
  gitBranch,
  hostLabel,
  connection,
  homeDir,
  meta,
  onPaste,
}: PromptPanelProps): React.JSX.Element {
  const [mirror, setMirror] = useState("");
  /**
   * Optimistic local echo: printable keys render immediately instead of
   * waiting for the remote shell's echo (a full network round trip on SSH).
   * `base` is the mirror value the prediction started from; as echoed
   * characters arrive they consume the predicted prefix.
   */
  const [pending, setPending] = useState("");
  /** Source of truth for the un-echoed prediction (state mirrors it). */
  const pendingRef = useRef("");
  const pendingBase = useRef("");
  /** Consecutive refreshes where the shell line contradicted the prediction. */
  const pendingMismatches = useRef(0);
  const mirrorRef = useRef("");
  const [interactive, setInteractive] = useState(false);
  /** A command is executing (OSC 133 C..D) — keys belong to it. */
  const [runningCmd, setRunningCmd] = useState(() =>
    sessionHasRunningCommand(sessionId),
  );
  /** Mirror failed → uncover live PS1; box is caret-only. */
  const [uncover, setUncover] = useState(false);
  /** Local slash-command being composed ("/clear") — keys NOT forwarded. */
  const [localCmd, setLocalCmd] = useState<string | null>(null);
  const localCmdRef = useRef<string | null>(null);
  const [cmdHint, setCmdHint] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const uncoverRef = useRef(false);
  uncoverRef.current = uncover;
  const mirrorMisses = useRef(0);
  const forwardedSinceMirror = useRef(0);
  /** True when last forward was an edit key (not Enter/arrows that clear the line). */
  const lastForwardWasEdit = useRef(false);

  useEffect(() => {
    setMirror("");
    mirrorRef.current = "";
    pendingRef.current = "";
    setPending("");
    pendingBase.current = "";
    setUncover(false);
    uncoverRef.current = false;
    localCmdRef.current = null;
    setLocalCmd(null);
    setCmdHint(null);
    mirrorMisses.current = 0;
    lastForwardWasEdit.current = false;
    setUncoverLivePrompt(sessionId, false);
    setRunningCmd(sessionHasRunningCommand(sessionId));
    return subscribeBlockChanges(sessionId, () => {
      setRunningCmd(sessionHasRunningCommand(sessionId));
    });
  }, [sessionId]);

  useEffect(() => {
    const terminal = getTerminalInstance(sessionId);
    if (!terminal) {
      setInteractive(false);
      return;
    }
    const sync = () => {
      // Alt-screen only happens for non-tmux flows now; tmux draws inline
      // (smcup disabled), so running-command state carries the signal.
      setInteractive(terminal.buffer.active.type === "alternate");
    };
    sync();
    const sub = terminal.buffer.onBufferChange(() => sync());
    return () => sub.dispose();
  }, [sessionId]);

  const busyWithApp = interactive || runningCmd;

  // While a program has the keyboard the box holds nothing. What was typed
  // after Enter but before the command's start mark arrived went to the
  // command and may be a password: it is not kept in the box, and it does not
  // come up again with the next prompt.
  const busyRef = useRef(busyWithApp);
  busyRef.current = busyWithApp;
  useLayoutEffect(() => {
    if (!busyWithApp) return;
    mirrorRef.current = "";
    setMirror("");
    pendingRef.current = "";
    setPending("");
    pendingBase.current = "";
    pendingMismatches.current = 0;
  }, [busyWithApp]);

  // What follows only decides what the panel displays. No key is routed by it.

  /** The grid's face, size and row height: the editor line is set in them. */
  const [metrics, setMetrics] = useState<InputMetrics | null>(() =>
    readInputMetrics(getTerminalInstance(sessionId)),
  );
  function syncMetrics(): void {
    const next = readInputMetrics(getTerminalInstance(sessionId));
    if (next) setMetrics((current) => (sameMetrics(current, next) ? current : next));
  }
  useEffect(() => {
    syncMetrics();
    const terminal = getTerminalInstance(sessionId);
    if (!terminal) return;
    // A zoom or a font that finished loading changes the rows without always
    // changing their number, so every render is checked, not only resizes.
    const resized = terminal.onResize(() => syncMetrics());
    const rendered = terminal.onRender(() => syncMetrics());
    return () => {
      resized.dispose();
      rendered.dispose();
    };
    // syncMetrics reads nothing but sessionId.
  }, [sessionId]);

  /** The editor's textarea has the keyboard: the rail shows it. */
  const [focused, setFocused] = useState(false);

  /** The running program's last output reads as a request for a secret. */
  const [secret, setSecret] = useState(false);
  useEffect(() => {
    const terminal = getTerminalInstance(sessionId);
    if (!terminal || !busyWithApp) {
      setSecret(false);
      return;
    }
    const check = () => setSecret(isSecretPrompt(textBeforeCursor(terminal)));
    check();
    const written = terminal.onWriteParsed(check);
    return () => written.dispose();
  }, [sessionId, busyWithApp]);

  /** The command that is running, and since when, for the status line. */
  const [run, setRun] = useState<{ command: string; since: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** Counts the commands whose start mark arrived while the panel was mounted. */
  const [runStarts, setRunStarts] = useState(0);
  // The run clock follows the command marks themselves, not what the panel
  // has drawn. Between two draws a command can end and the next one start,
  // and that one can clear the screen before the panel looks at it.
  useEffect(() => {
    const follow = followRuns(sessionId, sessionHasRunningCommand(sessionId), () =>
      runningCommand(sessionId),
    );
    return subscribeBlockChanges(sessionId, () => {
      if (follow(sessionHasRunningCommand(sessionId))) setRunStarts((count) => count + 1);
    });
  }, [sessionId]);
  useEffect(() => {
    if (!busyWithApp) {
      runEnded(sessionId);
      setRun(null);
      return;
    }
    const tick = () => {
      // The command the tracker has lost sight of is still the one that was
      // being counted: it keeps its start and the name it was last seen under.
      const seen = runningCommand(sessionId);
      const at = Date.now();
      const since = runStartedAt(sessionId, seen?.key, at, seen?.text);
      const command = runCommandText(sessionId);
      setRun((current) =>
        current && current.command === command && current.since === since
          ? current
          : { command, since },
      );
      setNow(at);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
    // A command that starts while another was still shown is shown at once.
  }, [sessionId, busyWithApp, runStarts]);

  const view = panelView({
    active,
    runningCmd,
    interactive,
    uncover,
    localCmd,
    connection,
    secret,
    focused,
  });

  // A state can change what has focus without a blur event reaching the
  // textarea (it stops being shown): take the truth from the document.
  useEffect(() => {
    setFocused(document.activeElement === areaRef.current);
  }, [view.state]);

  /** The text in the editor. */
  const shownText = localCmd ?? (uncover ? "" : mirror + pending);
  // The editor line is one row high. When the text wraps, keep its last row,
  // where the typing happens, in view.
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (area) area.scrollTop = area.scrollHeight;
  }, [shownText, metrics]);

  function refreshMirror(): void {
    if (busyRef.current) return;
    if (uncoverRef.current) {
      setMirror("");
      return;
    }
    const line = readActiveShellInputLine(sessionId);
    if (line == null) {
      mirrorRef.current = "";
      setMirror("");
      pendingRef.current = "";
      setPending("");
      pendingBase.current = "";
      return;
    }
    // Reconcile prediction: echoed characters consume the predicted prefix;
    // anything the shell echoed differently (completion, control) drops the
    // remaining prediction — the shell's line is always the truth. A SINGLE
    // mismatched refresh is not proof though: shell/tmux redraws transiently
    // rewrite the row mid-echo, and dropping instantly made typed characters
    // vanish-then-reappear. On a grace-kept mismatch NEITHER pending NOR the
    // mirror may update — advancing the mirror while keeping the prediction
    // displayed the echoed text twice ("sudo apt updateate").
    const chars = pendingRef.current;
    const base = pendingBase.current;
    let nextPending = chars;
    let acceptLine = true;
    if (!chars) {
      pendingBase.current = line;
      pendingMismatches.current = 0;
    } else if (
      line.startsWith(base) &&
      chars.startsWith(line.slice(base.length))
    ) {
      const echoed = line.slice(base.length);
      pendingBase.current = line;
      pendingMismatches.current = 0;
      nextPending = chars.slice(echoed.length);
    } else if (pendingMismatches.current < 1) {
      // Transient contradiction — freeze the whole view for one refresh.
      pendingMismatches.current += 1;
      acceptLine = false;
    } else {
      pendingBase.current = line;
      pendingMismatches.current = 0;
      nextPending = "";
    }
    if (!acceptLine) return;
    pendingRef.current = nextPending;
    setPending(nextPending);
    mirrorRef.current = line;
    setMirror(line);
    if (forwardedSinceMirror.current > 0) {
      // Empty after Enter/arrows is expected — do not trip uncover fallback.
      if (!lastForwardWasEdit.current) {
        mirrorMisses.current = 0;
      } else if (line.length === 0 && forwardedSinceMirror.current >= 2) {
        mirrorMisses.current += 1;
      } else if (line.length > 0) {
        mirrorMisses.current = 0;
      }
      forwardedSinceMirror.current = 0;
      if (mirrorMisses.current >= 3) {
        uncoverRef.current = true;
        setUncover(true);
        setUncoverLivePrompt(sessionId, true);
        setMirror("");
        scheduleBlockOverlaySync(sessionId);
      }
    }
  }

  // Keep mirror synced to shell output / cursor motion.
  useEffect(() => {
    const terminal = getTerminalInstance(sessionId);
    if (!terminal || busyWithApp) return;
    const tick = () => refreshMirror();
    const d1 = terminal.onRender(() => tick());
    const d2 = terminal.onWriteParsed(() => tick());
    const id = window.setInterval(tick, 200);
    tick();
    return () => {
      d1.dispose();
      d2.dispose();
      window.clearInterval(id);
    };
    // uncover/interactive toggle rebind
  }, [sessionId, busyWithApp, uncover]);

  function exitLocalCommand(): void {
    localCmdRef.current = null;
    setLocalCmd(null);
  }

  function runLocalCommand(cmd: string): void {
    if (cmd === "/clear") {
      // Shell clear empties the tmux pane (so redraws stay clean); the
      // viewport clear also wipes local scrollback once the redraw lands.
      noteSubmittedCommand(sessionId, "clear");
      noteUserBytes(sessionId);
      void sendTerminalInput(sessionId, encoder.encode("clear\n"), {
        force: true,
      });
      window.setTimeout(() => clearTerminalViewport(sessionId), 350);
      return;
    }
    setCmdHint(`Unknown command: ${cmd}`);
    window.setTimeout(() => setCmdHint(null), 2500);
  }

  /**
   * Slash commands: "/" on an EMPTY line enters local mode — keys stay in
   * the app (nothing reaches the shell) until Enter runs the command or
   * Escape/Backspace exits. Typing "/clear" used to send the literal text
   * to bash ("/clear: No such file or directory").
   */
  function handleLocalCommandKey(event: KeyboardEvent): boolean {
    const current = localCmdRef.current;
    if (current === null) {
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        mirrorRef.current === "" &&
        pendingRef.current === ""
      ) {
        localCmdRef.current = "/";
        setLocalCmd("/");
        return true;
      }
      return false;
    }
    if (event.metaKey || event.ctrlKey) {
      return false;
    }
    if (event.key === "Escape") {
      exitLocalCommand();
      return true;
    }
    if (event.key === "Backspace") {
      const next = current.slice(0, -1);
      if (!next) {
        exitLocalCommand();
      } else {
        localCmdRef.current = next;
        setLocalCmd(next);
      }
      return true;
    }
    if (event.key === "Enter") {
      const cmd = current.trim();
      exitLocalCommand();
      runLocalCommand(cmd);
      return true;
    }
    if (event.key.length === 1 && !event.altKey) {
      localCmdRef.current = current + event.key;
      setLocalCmd(localCmdRef.current);
      return true;
    }
    // Arrows / Tab etc. are inert while composing a slash command.
    return true;
  }

  /** Optimistic echo for the box only — the shell's echo reconciles it. */
  function predictKey(event: KeyboardEvent): void {
    if (uncoverRef.current || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (event.key.length === 1) {
      if (!pendingRef.current) pendingBase.current = mirrorRef.current;
      pendingRef.current += event.key;
      setPending(pendingRef.current);
    } else if (event.key === "Backspace") {
      pendingRef.current = pendingRef.current.slice(0, -1);
      setPending(pendingRef.current);
    } else {
      if (event.key === "Enter") {
        // We own the editor: record the exact submitted line so the next
        // command block is labeled from truth, not from racy row scanning.
        noteSubmittedCommand(sessionId, mirrorRef.current + pendingRef.current);
      }
      // Tab / Enter / arrows / Escape — the shell rewrites the line.
      pendingRef.current = "";
      setPending("");
      pendingBase.current = mirrorRef.current;
    }
  }

  async function forwardBytes(
    data: Uint8Array,
    opts?: { edit?: boolean },
  ): Promise<void> {
    forwardedSinceMirror.current += 1;
    lastForwardWasEdit.current = Boolean(opts?.edit);
    noteUserBytes(sessionId);
    try {
      await sendTerminalInput(sessionId, data, { force: true });
    } catch {
      // leave mirror; shell state unchanged
    }
    requestAnimationFrame(() => refreshMirror());
  }

  // The focus router knows this session's editor while the panel is mounted,
  // and asks these two when it has to decide where the keyboard goes.
  const isActiveRef = useRef(active);
  isActiveRef.current = active;
  const wantsKeysRef = useRef(false);
  wantsKeysRef.current = active && view.editorShown;
  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    return registerEditor(
      sessionId,
      area,
      () => wantsKeysRef.current,
      () => isActiveRef.current,
    );
  }, [sessionId]);

  // The pane is no longer where the user types (the home view or another tab
  // hides it, another pane was chosen, the session went offline): the session
  // lets go of the keyboard, on its editor and on its terminal alike. Left on
  // the terminal of a running program, focus would send what is typed on the
  // home view to that program.
  useEffect(() => {
    if (!active) releaseSessionFocus(sessionId);
  }, [active, sessionId]);

  // The pane became the active one: its session opened, or its tab or pane
  // was chosen. The session takes the keyboard, also from another session's
  // terminal. A frame later, so this is what stands after everything that
  // mounts with the pane has had its say.
  useEffect(() => {
    if (!active) return;
    const id = window.requestAnimationFrame(() => settleSessionFocus(sessionId, true));
    return () => window.cancelAnimationFrame(id);
  }, [active, sessionId]);

  // The keyboard follows the session: to the editor at a prompt, to the
  // terminal while a program has it. It is taken from the session's own
  // editor or terminal, or picked up when nobody has it, and never from
  // another field (the user may be typing in Find when a command ends).
  useEffect(() => {
    if (!active) return;
    if (!view.editorShown) {
      settleSessionFocus(sessionId);
      return;
    }
    const id = window.requestAnimationFrame(() => settleSessionFocus(sessionId));
    return () => window.cancelAnimationFrame(id);
  }, [active, view.editorShown, sessionId]);

  // Typing while nothing has focus goes into the prompt box. A key that a
  // field, a button, a dialog or a menu has a claim to is left to it, and one
  // aimed at the editor is handled by the editor's own onKeyDown.
  useEffect(() => {
    if (!active || !view.editorShown) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isUnclaimedKey(event)) return;

      if (handleLocalCommandKey(event)) {
        event.preventDefault();
        event.stopPropagation();
        areaRef.current?.focus({ preventScroll: true });
        return;
      }

      const bytes = encodeKeyToPty(event);
      if (!bytes) return;

      event.preventDefault();
      event.stopPropagation();
      areaRef.current?.focus({ preventScroll: true });
      predictKey(event);
      const edit =
        event.key.length === 1 ||
        event.key === "Backspace" ||
        event.key === "Tab" ||
        event.key === "Delete";
      void forwardBytes(bytes, { edit });
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, view.editorShown, sessionId, uncover]);

  const host = hostLabel ? displaySafe(hostLabel, HOST_LABEL_MAX) : "";

  return (
    <div
      className="tin-panel"
      data-state={view.state}
      data-rail={view.rail}
      data-editor={view.editorShown ? "shown" : "hidden"}
      data-dim={view.dimContext ? "true" : undefined}
      style={
        metrics
          ? ({
              "--tin-font": metrics.font,
              "--tin-size": `${metrics.size}px`,
              "--tin-cell": `${metrics.cell}px`,
              "--tin-liga": metrics.ligatures,
            } as React.CSSProperties)
          : undefined
      }
    >
      <SessionContextBar
        cwd={cwd}
        gitBranch={gitBranch}
        hostLabel={hostLabel}
        connection={connection}
        homeDir={homeDir}
        meta={meta}
      />
      <div className="tin-line">
        <textarea
          ref={areaRef}
          className="tin-input tin-text"
          data-tethra-prompt-input="true"
          value={shownText}
          rows={1}
          readOnly={view.readOnly}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          placeholder={PLACEHOLDER}
          aria-label={PLACEHOLDER}
          onFocus={() => {
            setFocused(true);
            syncMetrics();
          }}
          onBlur={() => setFocused(false)}
          onPaste={(event) => {
            const text = event.clipboardData?.getData("text/plain");
            if (text) {
              event.preventDefault();
              event.stopPropagation();
              onPaste?.(text);
            }
          }}
          onChange={() => {
            // Controlled mirror — shell owns the line; ignore local edits.
          }}
          onKeyDown={(event) => {
            if (busyWithApp) return;
            if (handleLocalCommandKey(event.nativeEvent)) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            const bytes = encodeKeyToPty(event.nativeEvent);
            if (!bytes) return;
            event.preventDefault();
            event.stopPropagation();
            predictKey(event.nativeEvent);
            const edit =
              event.key.length === 1 ||
              event.key === "Backspace" ||
              event.key === "Tab" ||
              event.key === "Delete";
            void forwardBytes(bytes, { edit });
          }}
        />
        {view.state === "running" ? (
          <div className="tin-status" role="status">
            <span className="tin-status-dot" data-tone="running" aria-hidden="true" />
            <span className="tin-status-label">Running</span>
            {run?.command ? (
              <span className="tin-status-command">{displaySafe(run.command)}</span>
            ) : null}
            {run ? (
              <span className="tin-status-time" role="timer" aria-live="off">
                {formatElapsed(now - run.since)}
              </span>
            ) : null}
            <span className="tin-status-end">⌃C stops it</span>
          </div>
        ) : view.state === "secret" ? (
          <div className="tin-status" role="status">
            <Lock size={12} strokeWidth={2} aria-hidden="true" />
            <span className="tin-status-label">Password prompt</span>
            <span className="tin-status-note">
              Typing goes straight to the program. Tethra does not show or keep it.
            </span>
          </div>
        ) : view.state === "shellUi" ? (
          <div className="tin-status" role="status">
            <span className="tin-status-note">The shell is showing its own prompt above</span>
          </div>
        ) : view.state === "reconnecting" ? (
          <div className="tin-status" role="status">
            <span className="tin-status-dot" data-tone="warning" aria-hidden="true" />
            <span className="tin-status-label">
              {connection === "connecting" ? "Connecting" : "Reconnecting"}
              {host ? ` to ${host}` : ""}…
            </span>
            <span className="tin-status-note">
              {connection === "connecting"
                ? "Typing is paused until the session is up."
                : "Typing is paused until the session is back."}
            </span>
          </div>
        ) : view.state === "ended" ? (
          <div className="tin-status" role="status">
            <span className="tin-status-note">Session ended</span>
          </div>
        ) : null}
        {view.state === "local" ? (
          <div className="tin-aside" role="status">
            <span>
              <span className="tin-aside-command">/clear</span> clears the screen and
              scrollback
            </span>
            <span>Esc cancels</span>
          </div>
        ) : cmdHint && view.editorShown ? (
          <div className="tin-aside" role="status">
            <span>{cmdHint}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
