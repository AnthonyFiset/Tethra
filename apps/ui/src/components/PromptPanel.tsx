import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { IMarker, Terminal } from "@xterm/xterm";
import { Lock } from "lucide-react";
import { detectChromeStyle } from "../lib/chrome";
import { readClipboardText, writeClipboardText } from "../lib/ipc";
import { adjustFontSize, getPref } from "../lib/prefs";
import {
  getBlockChromeSnapshot,
  noteSubmittedCommand,
  readActiveShellInputLine,
  sessionHasRunningCommand,
  setUncoverLivePrompt,
  subscribeBlockChanges,
} from "../terminal/blocks";
import { getInputLane, sendBody } from "../terminal/inputLane";
import { pushNotice } from "../terminal/notices";
import { stopPasteInFlight } from "../terminal/paste";
import { getPromptState, type PromptState } from "../terminal/promptState";
import {
  clearTerminalViewport,
  getTerminalInstance,
  pasteTerminalText,
} from "../terminal/registry";
import { scheduleBlockOverlaySync } from "../terminal/blockOverlay";
import { registerEditorCommands, type EditorCommand } from "../terminal/input/commands";
import { textBeforeCursor } from "../terminal/input/cursorRows";
import { EditorSurface, type SurfaceHost } from "../terminal/input/editorSurface";
import {
  isUnclaimedKey,
  overlayOpen,
  registerEditor,
  releaseSessionFocus,
  settleSessionFocus,
} from "../terminal/input/focus";
import { clipboardKey, resolveKey, type KeyAction } from "../terminal/input/keymap";
import { LinePlace, type SeenLine } from "../terminal/input/linePlace";
import { asTyped, editKeys, edited, type LineEdit } from "../terminal/input/lineText";
import { localStep, matchLocal, type LocalCommand } from "../terminal/input/localCommands";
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
import { PromptLine } from "../terminal/input/promptLine";
import {
  followRuns,
  runCommandText,
  runEnded,
  runStartedAt,
} from "../terminal/input/runClock";
import { trackOption, type OptionState } from "../terminal/pure/optionKey";
import { displaySafe } from "../terminal/pure/displaySafe";
import { PASTE_START_MARKER } from "../terminal/pure/ptyText";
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

const BACKSPACE = "\x7f";
const UNDO = "\x1f";
/** The keys that delete the selected text when there is some. */
const DELETES_SELECTION: ReadonlySet<string> = new Set([BACKSPACE, "\x1b[3~"]);

const PLACEHOLDER = "Run a command";
const HOST_LABEL_MAX = 64;

/** Time for the shell's own `clear` to be drawn before the scrollback goes. */
const CLEAR_DRAWN_MS = 350;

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

/**
 * Whether the shell's line editor has a use for function keys and modified
 * arrows. No shell tells the app about its key bindings, and one that does not
 * know such a key types a part of it into the line, so none is taken to.
 */
function shellKnowsModifiedKeys(): boolean {
  return false;
}

/**
 * The session's input. The shell has the line: every key goes to it at once,
 * and the box shows the line as the terminal shows it, so completion and
 * history work as the shell does them. There is no draft of the app's own.
 *
 * When the line cannot be told from the rest of the screen, the shell's own
 * prompt is uncovered and the box only takes the keys: see `uncover`.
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
  /** What the box knows of the shell's line. */
  const lineRef = useRef(new PromptLine());
  /** A command that was sent and has not reported its start yet, though it is time. */
  const [presumed, setPresumed] = useState("");
  const [interactive, setInteractive] = useState(false);
  /** A command is executing (OSC 133 C..D) — keys belong to it. */
  const [runningCmd, setRunningCmd] = useState(() =>
    sessionHasRunningCommand(sessionId),
  );
  /** The line cannot be read: the live prompt is uncovered, the box is caret-only. */
  const [uncover, setUncover] = useState(false);
  const uncoverRef = useRef(false);
  uncoverRef.current = uncover;
  /** What was typed of one of the app's own commands ("/clear"). The shell has none of it. */
  const [localCmd, setLocalCmd] = useState<string | null>(null);
  const localCmdRef = useRef<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  /** The text field. It alone writes the field's text: see EditorSurface. */
  const surfaceRef = useRef<EditorSurface | null>(null);
  /** An input method has the field, and its text covers what stood in it. */
  const [composing, setComposing] = useState(false);

  /** Finds the shell's line on the terminal. */
  const placeRef = useRef<LinePlace | null>(null);
  /** What the shell had reported when the line was read last. */
  const reportedRef = useRef<PromptState | null>(null);
  /**
   * The Enter whose outcome is being looked for: the row it was pressed on,
   * and what the shell had reported and the terminal had received by then.
   */
  const enterRef = useRef<{
    row: IMarker | undefined;
    reported: PromptState;
    writes: number;
  } | null>(null);
  /** Counts the writes the terminal has parsed, and how many there were at the last read. */
  const writesRef = useRef(0);
  const readWritesRef = useRef(0);
  const lookTimer = useRef<number | undefined>(undefined);

  /** Counts the commands whose start mark arrived while the panel was mounted. */
  const [runStarts, setRunStarts] = useState(0);

  useEffect(() => {
    lineRef.current = new PromptLine();
    setLocal(null);
    setUncover(false);
    uncoverRef.current = false;
    setUncoverLivePrompt(sessionId, false);
    const running = sessionHasRunningCommand(sessionId);
    setRunningCmd(running);
    followProgram();
    // The run clock follows the command marks themselves, not what the panel
    // has drawn. Between two draws a command can end and the next one start,
    // and that one can clear the screen before the panel looks at it.
    const follow = followRuns(sessionId, running, () => {
      const seen = runningCommand(sessionId);
      // The tracker cannot always tell which command it is. The line that was
      // sent from here can.
      const sent = lineRef.current.name;
      return { key: seen?.key, text: seen?.text || sent };
    });
    const unsubscribe = subscribeBlockChanges(sessionId, () => {
      const runs = sessionHasRunningCommand(sessionId);
      // In this order: the command takes its name from the line, then the line
      // is given up for it.
      if (follow(runs)) setRunStarts((count) => count + 1);
      followProgram();
      setRunningCmd(runs);
    });
    return () => {
      unsubscribe();
      window.clearTimeout(lookTimer.current);
      placeRef.current?.dispose();
      enterRef.current?.row?.dispose();
      placeRef.current = reportedRef.current = enterRef.current = null;
    };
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
      followProgram();
    };
    sync();
    const sub = terminal.buffer.onBufferChange(() => sync());
    return () => sub.dispose();
  }, [sessionId]);

  /**
   * Tells the line whether a program has the keyboard, at the moment that
   * changes. While one has, the box holds nothing: what was typed between
   * Enter and the command's start went to the command, and may be a password.
   */
  function followProgram(): void {
    const runs =
      sessionHasRunningCommand(sessionId) ||
      getTerminalInstance(sessionId)?.buffer.active.type === "alternate";
    lineRef.current.program(runs);
    setPresumed(lineRef.current.presumed);
    // The line goes together with the panel's change to the status line: an
    // empty box in between would be a flicker at every command.
    if (!runs) paint();
  }

  function showLine(): void {
    setPresumed(lineRef.current.presumed);
    paint();
  }

  /** Puts what the box has into the text field. */
  function paint(): void {
    const local = localCmdRef.current;
    if (local !== null) surfaceRef.current?.render(local, local.length);
    else surfaceRef.current?.render(lineRef.current.text, lineRef.current.caret);
  }

  const busyWithApp = interactive || runningCmd;
  const busyRef = useRef(busyWithApp);
  busyRef.current = busyWithApp;
  useLayoutEffect(() => paint(), [busyWithApp]);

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
    runningCmd: runningCmd || presumed !== "",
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

  // The editor line is one row high. When the text wraps, its last row, where
  // the typing happens, stays in view. A change of width wraps it anew.
  useLayoutEffect(() => surfaceRef.current?.showEnd(), [metrics]);
  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const sized = new ResizeObserver(() => surfaceRef.current?.showEnd());
    sized.observe(area);
    return () => sized.disconnect();
  }, []);

  function seeLine(place: LinePlace): SeenLine {
    return place.see(readActiveShellInputLine(sessionId));
  }

  /** Takes over what the terminal shows of the line now. */
  function refreshLine(): void {
    const terminal = getTerminalInstance(sessionId);
    if (!terminal) return;
    const line = lineRef.current;
    const place = (placeRef.current ??= new LinePlace(terminal));
    const reported = getPromptState(sessionId);
    if (reportedRef.current !== reported) {
      reportedRef.current = reported;
      line.marked();
      place.prompted();
    }
    const seen = seeLine(place);
    if (line.waiting) lookAfterEnter(terminal, place, reported, seen.text);
    if (!line.waiting) {
      line.read(seen.text, seen.behind, writesRef.current !== readWritesRef.current);
      readWritesRef.current = writesRef.current;
    }
    if (line.unreadable !== uncoverRef.current) showShellPrompt(line.unreadable);
    showLine();
  }

  /** Puts the shell's own prompt in view, or covers it again. */
  function showShellPrompt(uncovered: boolean): void {
    uncoverRef.current = uncovered;
    setUncover(uncovered);
    setUncoverLivePrompt(sessionId, uncovered);
    scheduleBlockOverlaySync(sessionId);
  }

  /** Shows the line what the last Enter has led to so far, and comes back when it asks. */
  function lookAfterEnter(
    terminal: Terminal,
    place: LinePlace,
    reported: PromptState,
    seen: string | null,
  ): void {
    const entered = enterRef.current;
    if (!entered) return;
    const row = entered.row?.isDisposed === false ? entered.row.line : null;
    const again = lineRef.current.look({
      ran:
        reported.phase === "running" ||
        reported.commandEpoch !== entered.reported.commandEpoch,
      prompted: reported !== entered.reported,
      wrote: writesRef.current !== entered.writes,
      rowsBelow: row === null ? 0 : place.rowsBelow(row),
      column: terminal.buffer.active.cursorX,
      line: seen,
    });
    window.clearTimeout(lookTimer.current);
    if (again !== null) lookTimer.current = window.setTimeout(refreshLine, again);
  }

  // Keep the line synced to shell output and cursor motion.
  useEffect(() => {
    const terminal = getTerminalInstance(sessionId);
    if (!terminal || busyWithApp) return;
    const tick = () => refreshLine();
    const d1 = terminal.onRender(() => tick());
    const d2 = terminal.onWriteParsed(() => {
      writesRef.current += 1;
      tick();
    });
    const id = window.setInterval(tick, 200);
    tick();
    return () => {
      d1.dispose();
      d2.dispose();
      window.clearInterval(id);
    };
    // uncover/interactive toggle rebind
  }, [sessionId, busyWithApp, uncover]);

  /**
   * Everything the box sends to the session goes through here: the bytes of a
   * key, and text that `asTyped` has passed.
   */
  async function send(bytes: string): Promise<void> {
    const data = encoder.encode(bytes);
    try {
      const lane = getInputLane(sessionId);
      await (lane ? lane.typed(data) : sendBody(sessionId, data));
    } catch {
      // The session took no input: its line is what the terminal shows.
    }
    requestAnimationFrame(() => refreshLine());
  }

  function submit(bytes: string): void {
    const terminal = getTerminalInstance(sessionId);
    const line = lineRef.current;
    const place = placeRef.current;
    const reported = getPromptState(sessionId);
    const watched = line.waiting;
    const whole = place !== null && seeLine(place).whole && place.nothingBelow();
    const name = line.enter(reported.phase === "prompt", whole);
    if (name !== null) noteSubmittedCommand(sessionId, name);
    if (terminal && line.waiting && !watched) {
      enterRef.current?.row?.dispose();
      enterRef.current = {
        row: terminal.registerMarker(0),
        reported,
        writes: writesRef.current,
      };
    }
    place?.keySent();
    // What the command prints appears at the bottom.
    terminal?.scrollToBottom();
    void send(bytes);
  }

  function carryOut(action: KeyAction): void {
    const line = lineRef.current;
    const place = placeRef.current;
    switch (action.kind) {
      case "text": {
        const typed = asTyped(action.text);
        if (typed === null) {
          pasteInstead(action.text);
          break;
        }
        line.type(typed);
        place?.typed();
        void send(typed);
        break;
      }
      case "send":
        if (action.bytes === BACKSPACE) {
          line.erase();
          place?.typed();
        } else {
          line.key(action.bytes);
          place?.keySent();
        }
        void send(action.bytes);
        break;
      case "submit":
        submit(action.bytes);
        break;
      case "scroll":
        getTerminalInstance(sessionId)?.scrollPages(action.pages);
        break;
      case "zoom":
        adjustFontSize(action.step);
        break;
    }
    showLine();
  }

  /**
   * Text the shell could act on while it arrives goes the way of a paste: it
   * is cleaned, and the user is asked before anything could run.
   */
  function pasteInstead(text: string, paste = insertAsked): void {
    if (text === "") return;
    // What was typed after a slash is the beginning of the line the text goes
    // into.
    const typed = localCmdRef.current;
    if (typed !== null) {
      setLocal(null);
      carryOut({ kind: "text", text: typed });
    }
    lineRef.current.key(PASTE_START_MARKER);
    placeRef.current?.keySent();
    paste(text);
  }

  function insertAsked(text: string): void {
    void pasteTerminalText(sessionId, text, { source: "drop" }).catch(() => undefined);
  }

  function setLocal(typed: string | null): void {
    localCmdRef.current = typed;
    setLocalCmd(typed);
    paint();
  }

  /** Carries out an action at the prompt, whatever it came from. */
  function perform(action: KeyAction): void {
    if (action.kind === "text" && asTyped(action.text) === null) {
      pasteInstead(action.text);
      return;
    }
    // A slash at the start of a line may begin one of the app's own commands.
    // Until that is settled the shell gets nothing of it.
    const typed = localCmdRef.current;
    const forLine =
      action.kind === "text" || action.kind === "send" || action.kind === "submit";
    if (typed !== null && forLine) {
      const step = localStep(typed, action);
      setLocal(step.kind === "keep" ? step.typed : null);
      if (step.kind === "run") runLocal(step.command);
      if (step.kind === "shell") {
        carryOut({ kind: "text", text: step.typed });
        if (step.key) carryOut(step.key);
      }
    } else if (
      action.kind === "text" &&
      lineRef.current.empty &&
      matchLocal(action.text).commands.length > 0
    ) {
      setLocal(action.text);
    } else {
      carryOut(action);
    }
  }

  /**
   * Makes `edit` in the line that the box shows. False when it cannot be made
   * with certainty; then nothing was sent.
   */
  function editLine(edit: LineEdit): boolean {
    // Text that goes the way of a paste may be turned down. Nothing is deleted
    // for it.
    if (edit.text !== "" && asTyped(edit.text) === null) return false;
    const local = localCmdRef.current;
    if (local !== null) {
      const next = edited(local, edit);
      setLocal(null);
      if (next !== "") perform({ kind: "text", text: next });
      return true;
    }
    const line = lineRef.current;
    const place = placeRef.current;
    if (line.caret === null || place === null) return false;
    const keys = editKeys(line.text, line.caret, edit);
    if (!keys) return false;
    // A line that is shown in part may begin with a piece of the prompt, which
    // Backspace does not reach.
    if (keys.erase > 1 && !seeLine(place).whole) return false;
    if (keys.erase > 0) {
      for (let i = 0; i < keys.erase; i += 1) line.erase();
      place.typed();
      void send(BACKSPACE.repeat(keys.erase));
    }
    if (keys.text !== "") perform({ kind: "text", text: keys.text });
    showLine();
    return true;
  }

  /** What the text field reports. See SurfaceHost. */
  const surfaceHost: SurfaceHost = {
    insert: (text) => perform({ kind: "text", text }),
    replace: (edit, chosen) => {
      if (editLine(edit)) return;
      if (chosen) {
        if (edit.text !== "") perform({ kind: "text", text: edit.text });
        return;
      }
      // A correction of text that cannot be reached. Typed at the caret it
      // would stand beside what it was to replace.
      pushNotice({
        sessionId,
        key: "prompt-replace",
        tone: "warning",
        text: "The line was left as it is: the change is not where the cursor stands.",
      });
    },
    erase: () => perform({ kind: "send", bytes: BACKSPACE }),
    paste: pasteClipboard,
    undo: () => perform({ kind: "send", bytes: UNDO }),
    // What is still being composed when a dialog or the lock screen takes the
    // keyboard was never accepted, and nothing goes to a shell from behind one.
    accepts: (leaving) => {
      if (busyRef.current) return false;
      return (!leaving && surfaceRef.current?.focused === true) || !overlayOpen();
    },
  };
  const surfaceHostRef = useRef(surfaceHost);
  surfaceHostRef.current = surfaceHost;
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const surface = new EditorSurface(
      area,
      {
        insert: (text) => surfaceHostRef.current.insert(text),
        replace: (edit, chosen) => surfaceHostRef.current.replace(edit, chosen),
        erase: () => surfaceHostRef.current.erase(),
        paste: (text) => surfaceHostRef.current.paste(text),
        undo: () => surfaceHostRef.current.undo(),
        accepts: (leaving) => surfaceHostRef.current.accepts(leaving),
      },
      setComposing,
    );
    surfaceRef.current = surface;
    paint();
    return () => {
      surface.dispose();
      surfaceRef.current = null;
    };
    // The field lives as long as the panel.
  }, []);

  /** The user pastes: into the line, or in the place of the text selected in it. */
  function pasteClipboard(text: string): void {
    const selection = surfaceRef.current?.selection;
    const line = areaRef.current?.value;
    if (selection && localCmdRef.current === null) {
      // The selected text goes when the paste comes, and it may not: the user
      // can be asked first, and say no.
      const prepare = async () => {
        if (areaRef.current?.value === line) editLine({ ...selection, text: "" });
        lineRef.current.key(PASTE_START_MARKER);
        placeRef.current?.keySent();
      };
      void pasteTerminalText(sessionId, text, { source: "shortcut", prepare }).catch(
        () => undefined,
      );
      return;
    }
    if (selection) editLine({ ...selection, text: "" });
    pasteInstead(text, onPaste);
  }

  /** An edit command on the line in the box. False when the box has no use for it. */
  function editCommand(command: EditorCommand): boolean {
    const area = areaRef.current;
    const surface = surfaceRef.current;
    if (!area || !surface || surface.composing || !surface.focused) return false;
    if (command === "selectAll") {
      area.select();
      return true;
    }
    if (command === "paste") {
      void readClipboardText().then((text) => {
        if (text) surfaceHostRef.current.paste(text);
      });
      return true;
    }
    const { selection } = surface;
    if (!selection) return false;
    const line = area.value;
    void writeClipboardText(line.slice(selection.start, selection.end)).then((ok) => {
      if (!ok) {
        pushNotice({
          sessionId,
          key: "prompt-copy",
          tone: "warning",
          text: "Couldn't copy to the clipboard.",
        });
      } else if (command === "cut" && area.value === line) {
        surfaceHostRef.current.replace({ ...selection, text: "" }, true);
      }
    });
    return true;
  }
  // One selection at a time, so that Copy never has two texts to choose from.
  useEffect(() => {
    const terminal = getTerminalInstance(sessionId);
    const area = areaRef.current;
    if (!terminal || !area) return;
    const chosen = () => {
      if (surfaceRef.current?.selection) terminal.clearSelection();
    };
    area.addEventListener("select", chosen);
    const grid = terminal.onSelectionChange(() => {
      if (terminal.hasSelection()) surfaceRef.current?.deselect();
    });
    return () => {
      area.removeEventListener("select", chosen);
      grid.dispose();
    };
  }, [sessionId]);

  const editCommandRef = useRef(editCommand);
  editCommandRef.current = editCommand;
  useEffect(
    () => registerEditorCommands(sessionId, (command) => editCommandRef.current(command)),
    [sessionId],
  );

  function runLocal(command: LocalCommand): void {
    if (command.name !== "/clear") return;
    // The shell clears the screen itself, so that tmux has it empty as well.
    carryOut({ kind: "text", text: "clear" });
    carryOut({ kind: "submit", bytes: "\n" });
    window.setTimeout(() => clearTerminalViewport(sessionId), CLEAR_DRAWN_MS);
  }

  /** Which Option keys are down, for a setting that gives each of them its own job. */
  const optionRef = useRef<OptionState>({ left: false, right: false });
  useEffect(() => {
    const track = (event: KeyboardEvent) => trackOption(optionRef.current, event);
    window.addEventListener("keydown", track, true);
    window.addEventListener("keyup", track, true);
    return () => {
      window.removeEventListener("keydown", track, true);
      window.removeEventListener("keyup", track, true);
    };
  }, []);

  /** Does what a key pressed at the prompt is for. False when it is not the box's key. */
  function handleKey(event: KeyboardEvent): boolean {
    const surface = surfaceRef.current;
    // The key that accepted a composed text, or dropped it, has done its work.
    if (surface?.endedBy(event)) return false;
    const mac = detectChromeStyle() === "mac";
    const command = clipboardKey(event, mac);
    const terminal = getTerminalInstance(sessionId);
    const action = resolveKey(event, {
      mac,
      appCursor: terminal?.modes.applicationCursorKeysMode ?? false,
      modifiedKeys: shellKnowsModifiedKeys(),
      optionKey: getPref("optionKey"),
      option: optionRef.current,
    });
    if (command ? !editCommand(command) : action.kind === "none") return false;
    event.preventDefault();
    event.stopPropagation();
    if (command) return true;
    // Where Option is Meta, the accent that an input method has begun over the
    // same key is not wanted, nor is the letter it would go on.
    surface?.discard();

    // While a large paste is going out, Esc stops it, as it does in the
    // terminal. The shell does not get the key.
    if (action.kind === "send" && action.bytes === "\x1b" && stopPasteInFlight(sessionId)) {
      return true;
    }

    const selection = event.target === areaRef.current ? surface?.selection : null;
    const erases = action.kind === "send" && DELETES_SELECTION.has(action.bytes);
    if (selection && erases) {
      if (!editLine({ ...selection, text: "" })) surface?.deselect();
    } else if (selection && action.kind === "text" && editLine({ ...selection, text: action.text })) {
      // The selected text gave way to the character.
    } else {
      // A key for the shell is about its caret, not about what is selected here.
      if (action.kind === "send" || action.kind === "submit") surface?.deselect();
      perform(action);
    }
    return true;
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

      if (handleKey(event)) areaRef.current?.focus({ preventScroll: true });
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
      data-composing={composing ? "true" : undefined}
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
            if (!text) return;
            event.preventDefault();
            event.stopPropagation();
            pasteClipboard(text);
          }}
          onKeyDown={(event) => {
            if (!busyWithApp && handleKey(event.nativeEvent)) event.stopPropagation();
          }}
        />
        {view.state === "running" ? (
          <div className="tin-status" role="status">
            <span className="tin-status-dot" data-tone="running" aria-hidden="true" />
            <span className="tin-status-label">Running</span>
            {run?.command || presumed ? (
              <span className="tin-status-command">
                {displaySafe(run?.command || presumed)}
              </span>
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
            {matchLocal(localCmd ?? "").commands.map((command) => (
              <span key={command.name}>
                <span className="tin-aside-command">{command.name}</span> {command.summary}
              </span>
            ))}
            <span>Esc cancels</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
