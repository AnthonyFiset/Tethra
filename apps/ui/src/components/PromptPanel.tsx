import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Lock } from "lucide-react";
import { detectChromeStyle } from "../lib/chrome";
import { readClipboardText, writeClipboardText } from "../lib/ipc";
import { adjustFontSize, getPref, usePref } from "../lib/prefs";
import { runningFor, untilNextSecond } from "../terminal/blockModel";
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
import { stopPasteInFlight, type PasteSource } from "../terminal/paste";
import { getPromptState } from "../terminal/promptState";
import {
  clearTerminalViewport,
  getTerminalInstance,
  pasteTerminalText,
} from "../terminal/registry";
import { scheduleBlockOverlaySync } from "../terminal/blockOverlay";
import { CaretLayer } from "../terminal/input/caretLayer";
import {
  acceptEditorKey,
  registerEditorCommands,
  registerPromptLine,
  type EditorCommand,
} from "../terminal/input/commands";
import { textBeforeCursor } from "../terminal/input/cursorRows";
import { EditorSurface, type SurfaceHost } from "../terminal/input/editorSurface";
import {
  isUnclaimedKey,
  overlayOpen,
  registerEditor,
  releaseSessionFocus,
  settleSessionFocus,
} from "../terminal/input/focus";
import { clipboardKey, deletesSelection, resolveKey, type KeyAction } from "../terminal/input/keymap";
import { matchLocal } from "../terminal/input/localCommands";
import {
  readInputMetrics,
  sameMetrics,
  type InputMetrics,
} from "../terminal/input/metrics";
import {
  isSecretPrompt,
  panelView,
  type PanelConnection,
} from "../terminal/input/panelState";
import {
  followRuns,
  runCommandText,
  runEnded,
  runStartedAt,
} from "../terminal/input/runClock";
import { registerLine, SessionLine, type LineHost } from "../terminal/input/sessionLine";
import { syntaxColours } from "../terminal/input/syntaxColours";
import { trackOption, type OptionState } from "../terminal/pure/optionKey";
import { displaySafe } from "../terminal/pure/displaySafe";
import { currentPalette, onPaletteChange } from "../terminal/theme";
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
  meta?: string;
  onPaste?: (text: string) => void;
}

const encoder = new TextEncoder();

const BACKSPACE = "\x7f";
const UNDO = "\x1f";

/** Arrows end a selection at the side they point to. */
const COLLAPSES: Readonly<Record<string, "start" | "end">> = {
  "\x1b[D": "start",
  "\x1bOD": "start",
  "\x1b[C": "end",
  "\x1bOC": "end",
};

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
 * history work as the shell does them. There is no draft of the app's own: see
 * SessionLine, which has what the box shows and makes the changes to it.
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
  meta,
  onPaste,
}: PromptPanelProps): React.JSX.Element {
  /** The shell's line, for as long as the box is on this session. */
  const lineRef = useRef<SessionLine | null>(null);
  /** A command that was sent and has not reported its start yet, though it is time. */
  const [presumed, setPresumed] = useState("");
  const [interactive, setInteractive] = useState(false);
  /** A command is executing (OSC 133 C..D) — keys belong to it. */
  const [runningCmd, setRunningCmd] = useState(() =>
    sessionHasRunningCommand(sessionId),
  );
  /** The line cannot be read: the live prompt is uncovered, the box is caret-only. */
  const [uncover, setUncover] = useState(false);
  /** What was typed of one of the app's own commands ("/clear"). The shell has none of it. */
  const [localCmd, setLocalCmd] = useState<string | null>(null);
  /** The shell shows a menu below its line, so the box does not grow over it. */
  const [below, setBelow] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  /** The text field. It alone writes the field's text: see EditorSurface. */
  const surfaceRef = useRef<EditorSurface | null>(null);
  /** Draws the terminal's cursor over it. */
  const caretRef = useRef<CaretLayer | null>(null);
  const cursorStyle = usePref("cursorStyle");
  const cursorBlink = usePref("cursorBlink");
  /** An input method has the field, and its text covers what stood in it. */
  const [composing, setComposing] = useState(false);

  /** Counts the commands whose start mark arrived while the panel was mounted. */
  const [runStarts, setRunStarts] = useState(0);

  useEffect(() => {
    const line = new SessionLine(lineHost());
    lineRef.current = line;
    const unregister = registerLine(sessionId, line);
    setLocalCmd(null);
    setUncover(false);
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
      const sent = line.name;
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
      unregister();
      line.dispose();
      lineRef.current = null;
    };
    // lineHost reads nothing but sessionId.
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
    const line = lineRef.current;
    if (!line) return;
    const runs = programRuns();
    line.program(runs);
    setPresumed(line.presumed);
    // The line goes together with the panel's change to the status line: an
    // empty box in between would be a flicker at every command.
    if (!runs) paint();
  }

  function programRuns(): boolean {
    return (
      sessionHasRunningCommand(sessionId) ||
      getTerminalInstance(sessionId)?.buffer.active.type === "alternate"
    );
  }

  function pasteIntoSession(
    text: string,
    source: PasteSource,
    prepare?: () => Promise<void>,
  ): void {
    if (source === "shortcut" && !prepare && onPasteRef.current) onPasteRef.current(text);
    else void pasteTerminalText(sessionId, text, { source, prepare }).catch(() => undefined);
  }

  /**
   * Puts text into the line. A program that has just started has none, and the
   * box keeps the keyboard until the terminal takes it: what comes in that
   * moment is meant for the program.
   */
  function enterText(
    range: { start: number; end: number } | null,
    text: string,
    source: PasteSource,
  ): void {
    if (lineRef.current?.insertText(range, text, source)) return;
    if (text !== "" && programRuns()) pasteIntoSession(text, source);
  }

  /** What the line has of the session, and what it tells the box. */
  function lineHost(): LineHost {
    return {
      terminal: () => getTerminalInstance(sessionId) ?? null,
      readLine: () => readActiveShellInputLine(sessionId),
      reported: () => getPromptState(sessionId),
      runs: programRuns,
      send: (bytes) => void send(bytes),
      paste: pasteIntoSession,
      named: (command) => noteSubmittedCommand(sessionId, command),
      suggests: () => getPref("inputSuggestions"),
      uncover: (uncovered) => {
        setUncover(uncovered);
        setUncoverLivePrompt(sessionId, uncovered);
        scheduleBlockOverlaySync(sessionId);
      },
      runLocal: ({ name }) => {
        if (name !== "/clear") return;
        // The shell clears the screen itself, so that tmux has it empty as well.
        lineRef.current?.perform({ kind: "text", text: "clear" });
        lineRef.current?.perform({ kind: "submit", bytes: "\n" });
        window.setTimeout(() => clearTerminalViewport(sessionId), CLEAR_DRAWN_MS);
      },
      gaveUp: (unsent) => leftAsItIs(unsent),
      changed: () => {
        const line = lineRef.current;
        if (!line) return;
        setPresumed(line.presumed);
        setLocalCmd(line.local);
        paint();
      },
    };
  }

  function leftAsItIs(unsent = false): void {
    pushNotice({
      sessionId,
      key: "prompt-replace",
      tone: "warning",
      text: unsent
        ? "The line was left as it is and was not run: the shell changed it in the meantime."
        : "The line was left as it is: the change could not be made there.",
    });
  }

  /** Puts what the box has into the text field. */
  function paint(): void {
    const view = lineRef.current?.view;
    if (!view) return;
    setBelow(view.below);
    surfaceRef.current?.render(view.text, view.caret, view.suggestion, view.command);
  }

  const onPasteRef = useRef(onPaste);
  onPasteRef.current = onPaste;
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

  /** The colours of the parts of the line, from the terminal's theme. */
  const palette = useSyncExternalStore(onPaletteChange, currentPalette);
  const syntax = useMemo(() => syntaxColours(palette), [palette]);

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
    let next: number;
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
      next = window.setTimeout(tick, untilNextSecond(since, at));
    };
    tick();
    return () => window.clearTimeout(next);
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

  // A change of width or of the type wraps the text anew.
  useLayoutEffect(() => caretRef.current?.reveal(), [metrics, below]);
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const sized = new ResizeObserver(() => caretRef.current?.reveal());
    sized.observe(layer);
    return () => sized.disconnect();
  }, []);

  // Keep the line synced to shell output and cursor motion.
  useEffect(() => {
    const terminal = getTerminalInstance(sessionId);
    if (!terminal || busyWithApp) return;
    const tick = () => lineRef.current?.refresh();
    const d1 = terminal.onRender(() => tick());
    const d2 = terminal.onWriteParsed(() => lineRef.current?.wrote());
    const id = window.setInterval(tick, 200);
    tick();
    return () => {
      d1.dispose();
      d2.dispose();
      window.clearInterval(id);
    };
  }, [sessionId, busyWithApp]);

  /** Everything the line sends to the session goes through here. */
  async function send(bytes: string): Promise<void> {
    const data = encoder.encode(bytes);
    try {
      const lane = getInputLane(sessionId);
      await (lane ? lane.typed(data) : sendBody(sessionId, data));
    } catch {
      // The session took no input: its line is what the terminal shows.
    }
    requestAnimationFrame(() => lineRef.current?.refresh());
  }

  /** Carries out an action at the prompt, whatever it came from. */
  function perform(action: KeyAction): void {
    switch (action.kind) {
      case "scroll":
        getTerminalInstance(sessionId)?.scrollPages(action.pages);
        break;
      case "zoom":
        adjustFontSize(action.step);
        break;
      case "none":
      case "swallow":
        break;
      default:
        lineRef.current?.perform(action);
    }
  }

  /** What the text field reports. See SurfaceHost. */
  const surfaceHost: SurfaceHost = {
    insert: (text, dropped) => enterText(null, text, dropped ? "drop" : "api"),
    replace: (edit, chosen) => {
      const line = lineRef.current;
      if (!line) return;
      const { caret } = line.view;
      if (line.insertText(edit, edit.text, "api")) {
        // The system has corrected a word, and the user goes on where they were.
        const longer = edit.text.length - (edit.end - edit.start);
        if (!chosen && caret > edit.end) line.moveTo(caret + longer);
      } else if (chosen && edit.text !== "") {
        line.insertText(null, edit.text, "api");
      } else {
        // Typed at the caret, the correction would stand beside what it was to
        // replace. And what cannot be deleted is still there.
        leftAsItIs();
      }
    },
    erase: () => perform({ kind: "send", bytes: BACKSPACE }),
    paste: pasteClipboard,
    undo: () => perform({ kind: "send", bytes: UNDO }),
    place: (offset) => void lineRef.current?.moveTo(offset),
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
    const layer = layerRef.current;
    const scroller = scrollerRef.current;
    if (!area || !layer || !scroller) return;
    const caret = new CaretLayer(layer, scroller);
    caretRef.current = caret;
    const surface = new EditorSurface(
      area,
      {
        insert: (text, dropped) => surfaceHostRef.current.insert(text, dropped),
        replace: (edit, chosen) => surfaceHostRef.current.replace(edit, chosen),
        erase: () => surfaceHostRef.current.erase(),
        paste: (text) => surfaceHostRef.current.paste(text),
        undo: () => surfaceHostRef.current.undo(),
        place: (offset) => surfaceHostRef.current.place(offset),
        accepts: (leaving) => surfaceHostRef.current.accepts(leaving),
      },
      setComposing,
      caret,
    );
    surfaceRef.current = surface;
    paint();
    return () => {
      surface.dispose();
      surfaceRef.current = caretRef.current = null;
    };
    // The field lives as long as the panel.
  }, []);

  /** The user pastes: into the line, or in the place of the text selected in it. */
  function pasteClipboard(text: string): void {
    enterText(surfaceRef.current?.selection ?? null, text, "shortcut");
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
  useEffect(
    () =>
      registerPromptLine(
        sessionId,
        (text, source) => lineRef.current?.insertText(null, text, source) ?? false,
      ),
    [sessionId],
  );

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
    const echoed = command !== null && !acceptEditorKey(command);
    if (command ? !echoed && !editCommand(command) : action.kind === "none") return false;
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

    const line = lineRef.current;
    const selection = event.target === areaRef.current ? surface?.selection : null;
    // A key for the shell is about its caret, not about what is selected here.
    if (selection && action.kind !== "scroll" && action.kind !== "zoom") surface?.deselect();
    if (selection && line) {
      const side = action.kind === "send" ? COLLAPSES[action.bytes] : undefined;
      if (side && line.moveTo(selection[side])) return true;
      if (deletesSelection(action)) {
        surfaceHostRef.current.replace({ ...selection, text: "" }, true);
        return true;
      }
      // The selected text gives way to the character.
      if (action.kind === "text" && line.insertText(selection, action.text, "api")) return true;
    }
    perform(action);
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
  }, [active, view.editorShown, sessionId]);

  const host = hostLabel ? displaySafe(hostLabel, HOST_LABEL_MAX) : "";

  return (
    <div
      className="tin-panel"
      data-state={view.state}
      data-rail={view.rail}
      data-editor={view.editorShown ? "shown" : "hidden"}
      data-dim={view.dimContext ? "true" : undefined}
      data-composing={composing ? "true" : undefined}
      data-below={below ? "true" : undefined}
      style={
        {
          ...syntax,
          ...(metrics && {
            "--tin-font": metrics.font,
            "--tin-size": `${metrics.size}px`,
            "--tin-cell": `${metrics.cell}px`,
            "--tin-liga": metrics.ligatures,
          }),
        } as React.CSSProperties
      }
    >
      <div className="tin-body">
        <SessionContextBar
          cwd={cwd}
          gitBranch={gitBranch}
          hostLabel={hostLabel}
          connection={connection}
          meta={meta}
        />
        <div className="tin-line">
          <div ref={scrollerRef} className="tin-editor">
            <div className="tin-sheet">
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
              <div
                ref={layerRef}
                className="tin-layer tin-text"
                data-cursor={cursorStyle}
                data-blink={cursorBlink || undefined}
                aria-hidden="true"
              />
            </div>
          </div>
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
                  {runningFor(run.since, now)}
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
    </div>
  );
}
