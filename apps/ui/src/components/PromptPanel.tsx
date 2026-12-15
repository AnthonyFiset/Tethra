import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Check,
  CircleDashed,
  CircleStop,
  CornerDownRight,
  History,
  Lock,
  Search,
  X,
} from "lucide-react";
import { closeAssist, currentAssist, openAssist, subscribeAssist } from "../assist/ask";
import { assistRequestFromLine } from "../assist/requestLine";
import { AssistCard } from "./AssistCard";
import { detectChromeStyle } from "../lib/chrome";
import { askHistory, completeLine, editLine, readClipboardText, writeClipboardText } from "../lib/ipc";
import { adjustFontSize, getPref, usePref } from "../lib/prefs";
import { runningFor, untilNextSecond } from "../terminal/blockModel";
import {
  getBlockChromeSnapshot,
  noteSubmittedCommand,
  readActiveShellInputLine,
  lastFinishedCommand,
  sessionHasRunningCommand,
  setLineInBox,
  setUncoverLivePrompt,
  subscribeBlockChanges,
} from "../terminal/blocks";
import { getInputLane, sendBody } from "../terminal/inputLane";
import { pushNotice } from "../terminal/notices";
import { pasteBusy, stopPasteInFlight, type PasteSource } from "../terminal/paste";
import { getPromptState } from "../terminal/promptState";
import {
  clearTerminalViewport,
  getTerminalInstance,
  pasteTerminalText,
} from "../terminal/registry";
import { placeTerminalRows, scheduleBlockOverlaySync } from "../terminal/blockOverlay";
import { usePromptSays } from "../terminal/usePromptSays";
import { CaretLayer } from "../terminal/input/caretLayer";
import {
  acceptEditorKey,
  registerEditorCommands,
  registerPromptLine,
  type EditorCommand,
} from "../terminal/input/commands";
import {
  lookFurther,
  moreText,
  narrowed,
  rowsOf,
  type Answer,
  type ChoiceRow,
  type Match,
} from "../terminal/input/completion";
import { textBeforeCursor } from "../terminal/input/cursorRows";
import { EditorSurface, type SurfaceHost } from "../terminal/input/editorSurface";
import {
  isUnclaimedKey,
  overlayOpen,
  registerEditor,
  releaseSessionFocus,
  settleSessionFocus,
} from "../terminal/input/focus";
import { Handed } from "../terminal/input/handed";
import { historyOf, type PastCommand } from "../terminal/input/history";
import { InputMenu, menuRowId, type MenuRow } from "../terminal/input/InputMenu";
import { clipboardKey, deletesSelection, REDO, resolveKey, type KeyAction } from "../terminal/input/keymap";
import type { LineAt } from "../terminal/input/lineModel";
import {
  offersCompletion,
  onAnswer,
  onKnows,
  onLine,
  onOlder,
} from "../terminal/input/lineReports";
import { matchLocal } from "../terminal/input/localCommands";
import {
  choiceStep,
  listed,
  menuStep,
  rowOf,
  TakingKey,
  wantedOf,
  withOlder,
  type PastRow,
} from "../terminal/input/menuModel";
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
import { foundIn, type SearchState } from "../terminal/input/searchState";
import { registerLine, SessionLine, type LineHost } from "../terminal/input/sessionLine";
import { shellCan } from "../terminal/input/shellLine";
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
  isLocal?: boolean;
  hostId?: string;
  /** The box asks the shell nothing before this has come back. */
  onPaste?: (text: string) => void | Promise<void>;
  onOpenAssistSettings?: () => void;
  assistReloadToken?: number;
}

const encoder = new TextEncoder();

const BACKSPACE = "\x7f";
const UNDO = "\x1f";
/** A line break in the line. See the keymap. */
const LINE_BREAK = "\x16\n";

/** Arrows end a selection at the side they point to. */
const COLLAPSES: Readonly<Record<string, "start" | "end">> = {
  "\x1b[D": "start",
  "\x1bOD": "start",
  "\x1b[C": "end",
  "\x1bOC": "end",
};

const PLACEHOLDER = "Run a command";
const REST_PLACEHOLDER = "Type the rest of the command";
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

/** The menu with the commands of this session, as long as it is open. */
interface PastMenu {
  past: readonly PastCommand[];
  /** What the shell has told of its history, for `query`. It is kept as long as the menu. */
  older: { query: string; more: boolean; commands: readonly PastCommand[] } | null;
  /** The line they are narrowed to, and the chosen one of those that are left. */
  line: string;
  row: number;
  /** When it was opened. Ages are told as of then, so that they do not move. */
  at: number;
}

/** The menu with what the shell can complete, as long as it is open. */
interface ChoiceMenu {
  answer: Answer;
  /** The line it is narrowed to, what is left of it then, and the chosen one of that. */
  line: LineAt;
  matches: readonly Match[];
  row: number;
}

/** The shell can be asked for the rest of a list that it did not send whole. That is one more row. */
const rowsIn = ({ answer, line, matches }: ChoiceMenu): number =>
  matches.length + (lookFurther(answer, line) ? 1 : 0);

/** What the list shows, one part below the other. */
const pastIn = ({ past, older, line }: PastMenu): readonly PastCommand[] =>
  listed(past, older?.commands ?? [], line);

/** Nobody has typed for this long: the shell can be asked for what the list is narrowed to. */
const NARROWED_MS = 150;

/** A completion that takes less than this is not worth a word. */
const BUSY_MS = 300;

/**
 * The row that is chosen among the app's own commands. A slash by itself is as
 * likely the beginning of a path, so nothing is chosen then until an arrow does.
 */
function localRow(typed: string, chosen: { typed: string; row: number } | null): number {
  if (chosen?.typed === typed) return chosen.row;
  return typed.length > 1 ? 0 : -1;
}

/** What the label of a search says has not changed. What was found is in the line. */
function sameSearch(one: SearchState | null, other: SearchState | null): boolean {
  if (!one || !other) return one === other;
  return (
    one.query === other.query && one.failing === other.failing && one.forward === other.forward
  );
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
  isLocal = false,
  hostId,
  onPaste,
  onOpenAssistSettings,
  assistReloadToken,
}: PromptPanelProps): React.JSX.Element {
  const assistAsk = useSyncExternalStore(subscribeAssist, currentAssist);
  const [failure, setFailure] = useState<{ command: string; exitCode: number } | null>(null);
  const [fixDismissed, setFixDismissed] = useState("");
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
  /** What was entered is not a whole command, and the shell waits for the rest. */
  const [goesOn, setGoesOn] = useState(false);
  /** The commands on the line that the shell does not know. */
  const [unknown, setUnknown] = useState("");
  /** The shell searches its history, as far as that can be read off the terminal. */
  const [search, setSearch] = useState<SearchState | null>(null);
  /** The menu. A key is answered by what it is now, not by what was drawn last. */
  const [past, setPast] = useState<PastMenu | null>(null);
  const pastRef = useRef<PastMenu | null>(null);
  /** What the shell was asked for last, for that menu. */
  const olderRef = useRef<{ number: number; query: string; timer?: number }>({
    number: 0,
    query: "",
  });
  /** The same for the one with the app's own commands, which is open while one is typed. */
  const [chosenLocal, setChosenLocal] = useState<{ typed: string; row: number } | null>(null);
  const chosenLocalRef = useRef(chosenLocal);
  const takingRef = useRef(new TakingKey());
  /** The same for the one with what the shell can complete. */
  const [choices, setChoices] = useState<ChoiceMenu | null>(null);
  const choicesRef = useRef<ChoiceMenu | null>(null);
  /** The shell was asked about the line, and after a while that is said. */
  const [asks, setAsks] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!asks) return;
    const id = window.setTimeout(() => setBusy(true), BUSY_MS);
    return () => {
      window.clearTimeout(id);
      setBusy(false);
    };
  }, [asks]);
  const handedRef = useRef(new Handed());
  const menuId = useId();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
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
    const unhear = onAnswer(sessionId, (answer) => line.answered(answer));
    const untell = onLine(sessionId, (told) => line.tells(told));
    const unlearn = onKnows(sessionId, (knows) => line.learns(knows));
    const unolder = onOlder(sessionId, (older) => {
      const { number, query } = olderRef.current;
      const open = pastRef.current;
      if (!open || older?.number !== number) return;
      const { older: commands, row } = withOlder(
        { ...open, older: open.older?.commands ?? [] },
        older.commands,
      );
      openPast({ ...open, older: { query, more: older.more, commands }, row });
    });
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
    let ended = -1;
    const keepEnded = () => {
      const { commandEpoch } = getPromptState(sessionId);
      if (commandEpoch !== ended) takeInPast();
      ended = commandEpoch;
    };
    keepEnded();
    const unsubscribe = subscribeBlockChanges(sessionId, () => {
      const runs = sessionHasRunningCommand(sessionId);
      if (!runs) keepEnded();
      // In this order: the command takes its name from the line, then the line
      // is given up for it.
      if (follow(runs)) setRunStarts((count) => count + 1);
      followProgram();
      setRunningCmd(runs);
      const last = lastFinishedCommand(sessionId);
      setFailure(last && last.exitCode !== 0 ? last : null);
    });
    return () => {
      unsubscribe();
      unregister();
      unhear();
      untell();
      unlearn();
      unolder();
      line.dispose();
      lineRef.current = null;
      setAsks(false);
      openPast(null);
      openChoices(null);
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
    if (runs) openPast(null);
    if (runs) openChoices(null);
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
    const throughApp = source === "shortcut" && !prepare ? onPasteRef.current : undefined;
    if (throughApp) handedRef.current.add(Promise.resolve(throughApp(text)));
    else {
      const start = (prepare?: () => Promise<void>) =>
        pasteTerminalText(sessionId, text, { source, prepare }).catch(() => undefined);
      handedRef.current.paste(start, prepare);
    }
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
    const line = () => lineRef.current as SessionLine;
    return {
      terminal: () => getTerminalInstance(sessionId) ?? null,
      readLine: () => readActiveShellInputLine(sessionId),
      reported: () => getPromptState(sessionId),
      runs: programRuns,
      send: (bytes) => void send(bytes),
      offers: () => getPref("inputCompletionMenu") && offersCompletion(sessionId),
      complete: async (choice) => {
        const handed = handedRef.current;
        await handed.arrived();
        // In pieces, with keys waiting behind them. The shell would take the
        // question for a part of the text. Not so one that waits behind it.
        const among = pasteBusy(sessionId) && !handed.holdsPaste;
        return among ? false : completeLine(sessionId, choice);
      },
      can: () => shellCan(sessionId),
      edit: async (start, end, length, number) => {
        const handed = handedRef.current;
        await handed.arrived();
        const among = pasteBusy(sessionId) && !handed.holdsPaste;
        return among ? false : editLine(sessionId, start, end, length, number);
      },
      recall: async (number, text) => {
        const handed = handedRef.current;
        await handed.arrived();
        const among = pasteBusy(sessionId) && !handed.holdsPaste;
        return among ? false : askHistory(sessionId, number, text);
      },
      escapeHangs: () => getInputLane(sessionId)?.escapeHangs() != null,
      escapeTaken: () => getInputLane(sessionId)?.escapeTaken(),
      choices: (answer, again) => {
        const { view } = line();
        const matches = narrowed(answer, view);
        if (!matches?.length || !surfaceRef.current?.focused || pastRef.current) return;
        // All that there is puts the same on the line: nothing is left to choose.
        if (matches.length === 1 && answer.candidates.length === answer.total) {
          line().pick(answer, matches[0].index);
          return;
        }
        openChoices({ answer, line: view, matches, row: Math.min(again, matches.length - 1) });
      },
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
    const { text, search, unknown } = view;
    setLineInBox(sessionId, lineRef.current?.several ?? null, view.goesOn);
    setBelow(view.below);
    setGoesOn(view.goesOn);
    setSearch((current) => (sameSearch(current, search) ? current : search));
    const open = pastRef.current;
    if (open && open.line !== text) {
      openPast({ ...open, line: text, row: 0 });
      askOlder(NARROWED_MS);
    }
    const names = [...new Set(unknown.map((at) => /^[^\s;&|<>()]*/.exec(text.slice(at))?.[0] ?? ""))];
    setUnknown(names.join(" "));
    followChoices(view);
    setAsks(lineRef.current?.asks ?? false);
    const found = search && foundIn(search);
    // The right arrow is for the list while one is open.
    const suggestion = choicesRef.current ? "" : view.suggestion;
    surfaceRef.current?.render(text, view.caret, suggestion, view.command, found, unknown);
  }

  // ---- the menus

  function openPast(menu: PastMenu | null): void {
    pastRef.current = menu;
    if (!menu) window.clearTimeout(olderRef.current.timer);
    setPast(menu);
  }

  /** Asks the shell for what its history has for the list as it is in `ms`, if that is not known. */
  function askOlder(ms: number): void {
    const asked = olderRef.current;
    window.clearTimeout(asked.timer);
    asked.timer = window.setTimeout(() => {
      const open = pastRef.current;
      const query = open && wantedOf(open.line, open.older);
      if (query === null) return;
      asked.number += 1;
      asked.query = query;
      void lineRef.current?.recall(asked.number, query);
    }, ms);
  }

  function openChoices(menu: ChoiceMenu | null): void {
    if (menu === choicesRef.current) return;
    choicesRef.current = menu;
    setChoices(menu);
  }

  /** The line has become `line`. The list goes when nothing in it fits that any more. */
  function followChoices(line: LineAt): void {
    const open = choicesRef.current;
    if (!open || (open.line.text === line.text && open.line.caret === line.caret)) return;
    const next = { ...open, line, matches: narrowed(open.answer, line) ?? [], row: 0 };
    openChoices(rowsIn(next) > 0 ? next : null);
  }

  /** Has the shell put a candidate on the line. `enter`: then show what is in it. */
  function takeChoice(row: number, enter = false): void {
    const open = choicesRef.current;
    const line = lineRef.current;
    openChoices(null);
    if (!open || !line) return;
    const match = open.matches[row];
    if (match) line.pick(open.answer, match.index, enter);
    else line.perform({ kind: "send", bytes: "\t" });
  }

  /** Keeps what has ended, before its block can go. False when the shell has proven nothing. */
  function takeInPast(): boolean {
    const terminal = getTerminalInstance(sessionId);
    const blocks = getBlockChromeSnapshot(sessionId)?.blocks;
    if (!terminal || !blocks) return false;
    historyOf(terminal).follow(blocks);
    const now = blocks.find((block) => block.kind === "active");
    return now ? now.verified : historyOf(terminal).past.length > 0;
  }

  /** Opens the list of the commands of this session, or closes it. False when there is none. */
  function togglePast(): boolean {
    if (pastRef.current) {
      openPast(null);
      return true;
    }
    openChoices(null);
    const line = lineRef.current;
    const terminal = getTerminalInstance(sessionId);
    if (!line || !terminal) return false;
    const notice = { sessionId, key: "prompt-history", tone: "info" } as const;
    if (!takeInPast()) {
      pushNotice({
        ...notice,
        text: "There is no command list here: this shell does not tell Tethra which commands it runs.",
      });
      return false;
    }
    if (line.uncovered || line.view.search) {
      pushNotice({
        ...notice,
        text: "The command list opens once the shell's own prompt is done.",
      });
      return true;
    }
    const { past } = historyOf(terminal);
    openPast({ past, older: null, line: line.view.text, row: 0, at: Date.now() });
    askOlder(0);
    return true;
  }

  /** Puts a command of the list on the line. The user runs it, with another Enter. */
  function takePast(command: PastCommand | undefined): void {
    openPast(null);
    const line = lineRef.current;
    if (!command || !line || line.replaceLine(command.text)) return;
    if (!line.lettersObey) leftAsItIs();
    else {
      pushNotice({
        sessionId,
        key: "prompt-replace",
        tone: "warning",
        text: "The line was left as it is: after Escape, the shell may take letters for keys. Control+C gives you a new line.",
      });
    }
  }

  function takeLocal(name: string): void {
    const line = lineRef.current;
    const typed = line?.local;
    if (!line || typed == null) return;
    line.insertText({ start: 0, end: typed.length }, name, "api");
    line.perform({ kind: "submit", bytes: "\r" });
  }

  /** Does what `action` is for in an open menu. False when the key is not about that. */
  function menuKey(action: KeyAction, { key, repeat }: KeyboardEvent): boolean {
    const choosing = choicesRef.current;
    if (choosing) {
      const unseen = lineRef.current?.view.suggestion;
      const step = choiceStep(action, choosing.row, rowsIn(choosing), unseen);
      if (step.kind === "take" || step.kind === "enter") {
        takingRef.current.took(key);
        takeChoice(choosing.row, step.kind === "enter");
      } else if (step.kind === "choose") openChoices({ ...choosing, row: step.row });
      else if (step.kind === "close" || step.leaves) openChoices(null);
      return step.kind !== "pass";
    }
    const open = pastRef.current;
    if (open) {
      const rows = pastIn(open);
      const step = menuStep(action, open.row, rows.length);
      if (step.kind === "take") takingRef.current.took();
      if (step.kind === "choose") openPast({ ...open, row: step.row });
      else if (step.kind === "take") takePast(rows[open.row]);
      else if (step.kind === "close" || step.leaves) openPast(null);
      return step.kind !== "pass";
    }
    const line = lineRef.current;
    const typed = line?.local;
    if (line?.asks && action.kind === "send") {
      // Held for a moment, Tab is pressed once. And Escape is about the list
      // that is to come: the shell does not get it.
      if (action.bytes === "\t" && repeat) return true;
      if (action.bytes === "\x1b" && line.stopAsking()) return true;
    }
    if (!line || typed == null || action.kind === "scroll") return false;
    const { commands } = matchLocal(typed);
    const row = localRow(typed, chosenLocalRef.current);
    const step = menuStep(action, row, commands.length);
    if (step.kind === "choose") {
      chosenLocalRef.current = { typed, row: step.row };
      setChosenLocal(chosenLocalRef.current);
      return true;
    }
    if (!commands[row]) return false;
    if (action.kind === "send" && action.bytes === "\t") {
      line.insertText({ start: 0, end: typed.length }, commands[row].name, "api");
      return true;
    }
    if (step.kind !== "take") return false;
    takingRef.current.took();
    takeLocal(commands[row].name);
    return true;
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
  const says = usePromptSays(sessionId, { cwd, branch: gitBranch, host: hostLabel });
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
    search: search !== null,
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

  // What the body of the box covers of the terminal when it has grown: the
  // rows stand above it, not under it.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const panel = body?.parentElement;
    if (!body || !panel) return;
    const tell = () => placeTerminalRows(sessionId, Math.max(0, body.offsetHeight - panel.offsetHeight));
    tell();
    const sized = new ResizeObserver(tell);
    sized.observe(body);
    return () => {
      sized.disconnect();
      placeTerminalRows(sessionId, 0);
    };
  }, [sessionId]);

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
      const sent = lane ? lane.typed(data) : sendBody(sessionId, data);
      handedRef.current.add(sent);
      await sent;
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
      case "history":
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
    redo: () => {
      if (shellCan(sessionId)?.redoes) perform({ kind: "send", bytes: REDO });
    },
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
        redo: () => surfaceHostRef.current.redo(),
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
    const track = (event: KeyboardEvent) => {
      trackOption(optionRef.current, event);
      if (!takingRef.current.holds(event)) return;
      event.preventDefault();
      event.stopPropagation();
    };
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
    const can = shellCan(sessionId);
    const action = resolveKey(event, {
      mac,
      appCursor: terminal?.modes.applicationCursorKeysMode ?? false,
      modifiedKeys: shellKnowsModifiedKeys(),
      viKeys: (can?.escape ?? 0) > 0,
      redoes: can?.redoes ?? false,
      optionKey: getPref("optionKey"),
      option: optionRef.current,
    });
    if (action.kind === "history") {
      if (!event.repeat && !togglePast()) return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    const echoed = command !== null && !acceptEditorKey(command);
    if (action.kind === "submit") {
      const request = assistRequestFromLine(lineRef.current?.view.text ?? "");
      if (request) {
        event.preventDefault();
        event.stopPropagation();
        // The characters are already on the shell's line. Clear them instead of running.
        lineRef.current?.perform({ kind: "send", bytes: "\u0015" });
        openAssist({
          sessionId,
          mode: "command",
          prompt: request,
          includeOutput: false,
        });
        return true;
      }
    }
    if (command ? !echoed && !editCommand(command) : action.kind === "none") return false;
    event.preventDefault();
    event.stopPropagation();
    if (command) return true;
    // Where Option is Meta, the accent that an input method has begun over the
    // same key is not wanted, nor is the letter it would go on.
    surface?.discard();
    if (menuKey(action, event)) return true;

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
      if (action.kind === "send" && action.bytes === LINE_BREAK) {
        surfaceHostRef.current.replace({ ...selection, text: "" }, true);
      }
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

  // The list belongs to the line. It goes when the box shows something else.
  const lineShown = active && (view.state === "idle" || view.state === "local");
  useEffect(() => {
    if (lineShown) return;
    openPast(null);
    openChoices(null);
  }, [lineShown]);

  const pastRows = useMemo<PastRow[]>(
    () => (past ? pastIn(past).map((one) => rowOf(one, past.line, past.at)) : []),
    [past?.past, past?.older, past?.line, past?.at],
  );
  const pastMenuRows = useMemo<MenuRow[]>(() => pastRows.map(drawnPast), [pastRows]);
  const local = view.state === "local" && !past ? matchLocal(localCmd ?? "").commands : null;
  const localRows = useMemo<MenuRow[]>(
    () =>
      (local ?? []).map(({ name, summary }) => ({
        key: name,
        spoken: `${name}, ${summary}`,
        content: (
          <>
            <span className="tin-menu-command">{name}</span>
            <span className="tin-menu-note">{summary}</span>
          </>
        ),
      })),
    [local?.map(({ name }) => name).join()],
  );
  const choiceRows = useMemo<MenuRow[]>(() => {
    if (!choices) return [];
    const { answer, line, matches } = choices;
    const rows = rowsOf(matches, answer).map(drawnChoice);
    const further = lookFurther(answer, line);
    if (further) {
      rows.push({
        key: "further",
        spoken: further,
        content: <span className="tin-menu-further">{further}</span>,
        apart: true,
      });
    }
    return rows;
  }, [choices?.answer, choices?.line]);
  const row = choices
    ? choices.row
    : past
      ? Math.min(past.row, pastRows.length - 1)
      : localRow(localCmd ?? "", chosenLocal);
  const menuOpen = choices !== null || past !== null || (local !== null && local.length > 0);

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
      {assistAsk?.sessionId === sessionId && (
        <AssistCard
          ask={assistAsk}
          cwd={cwd}
          hostLabel={hostLabel || (isLocal ? "Local" : "Host")}
          isLocal={isLocal}
          hostId={hostId}
          reloadToken={assistReloadToken}
          onOpenSettings={() => onOpenAssistSettings?.()}
          onClose={() => closeAssist(sessionId)}
        />
      )}
      {failure &&
        assistAsk?.sessionId !== sessionId &&
        fixDismissed !== `${failure.exitCode}:${failure.command}` && (
          <div className="flex items-center gap-2 border-t border-line bg-elevated px-3 py-1.5">
            <span className="min-w-0 flex-1 truncate text-micro text-fg-muted">
              Exited {failure.exitCode}
            </span>
            <button
              type="button"
              className="text-micro text-accent hover:underline"
              onClick={() =>
                openAssist({
                  sessionId,
                  mode: "fix",
                  prompt: failure.command,
                  includeOutput: true,
                })
              }
            >
              Suggest a fix
            </button>
            <button
              type="button"
              className="text-micro text-fg-subtle hover:text-fg"
              onClick={() => setFixDismissed(`${failure.exitCode}:${failure.command}`)}
            >
              Dismiss
            </button>
          </div>
        )}
      <div ref={bodyRef} className="tin-body">
        <SessionContextBar
          cwd={cwd}
          gitBranch={gitBranch}
          promptSays={says}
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
                placeholder={goesOn ? REST_PLACEHOLDER : PLACEHOLDER}
                aria-label={goesOn ? REST_PLACEHOLDER : PLACEHOLDER}
                aria-autocomplete="list"
                aria-haspopup="listbox"
                aria-controls={menuOpen ? menuId : undefined}
                aria-activedescendant={menuOpen && row >= 0 ? menuRowId(menuId, row) : undefined}
                onFocus={() => {
                  setFocused(true);
                  syncMetrics();
                }}
                onBlur={() => {
                  setFocused(false);
                  // The app's window can lose the keyboard and give it back here.
                  if (document.activeElement === areaRef.current) return;
                  openPast(null);
                  openChoices(null);
                }}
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
          {view.state === "search" && search ? (
            <div className="tin-search" role="status" data-failing={search.failing || undefined}>
              <Search size={12} strokeWidth={2} aria-hidden="true" />
              <span className="tin-search-label">
                {search.failing
                  ? "Not found in the history"
                  : search.forward
                    ? "History search, towards newer"
                    : "History search"}
              </span>
              {search.query === "" ? (
                <span className="tin-status-note">Type a part of the command</span>
              ) : (
                <span className="tin-search-query">{displaySafe(search.query)}</span>
              )}
            </div>
          ) : null}
          {/* The line shows it by a colour and an underline. */}
          <span className="sr-only" role="status">
            {unknown && lineShown ? `The shell has no command ${displaySafe(unknown)}` : ""}
          </span>
          {goesOn && lineShown ? (
            <div className="tin-rest" role="status">
              <CornerDownRight size={12} strokeWidth={2} aria-hidden="true" />
              <span className="tin-search-label">The shell waits for the rest of the command</span>
              <span className="tin-status-note">⌃C gives it up</span>
            </div>
          ) : null}
          {busy && asks && lineShown ? (
            <div className="tin-wait" role="status">
              <span className="tin-status-dot" data-tone="running" aria-hidden="true" />
              Completing…
            </div>
          ) : null}
          {choices ? (
            <InputMenu
              key={answerKey(choices.answer)}
              id={menuId}
              label="Completions"
              rows={choiceRows}
              row={row}
              empty=""
              more={lookFurther(choices.answer, choices.line) ? "" : moreText(choices.answer)}
              wordAt={() => caretRef.current?.leftOf(choices.answer.start) ?? null}
              onTake={takeChoice}
            />
          ) : past ? (
            <InputMenu
              key="past"
              id={menuId}
              label={past.older ? "Commands run before" : "Commands of this session"}
              rows={pastMenuRows}
              row={row}
              empty={
                past.older
                  ? "No command that was run before has this in it"
                  : past.past.length === 0
                    ? "No commands yet in this session"
                    : "No command of this session has this in it"
              }
              more={past.older?.more ? "The shell remembers more. Type to find them." : ""}
              onTake={(index) => takePast(pastRows[index]?.command)}
            />
          ) : local && local.length > 0 ? (
            <InputMenu
              key="local"
              id={menuId}
              label="Commands of the app"
              rows={localRows}
              row={row}
              empty=""
              onTake={(index) => takeLocal(local[index].name)}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

const answerKeys = new WeakMap<Answer, string>();
let answerCount = 0;

/** Each answer has a list of its own, laid out for its names. */
function answerKey(answer: Answer): string {
  let key = answerKeys.get(answer);
  if (!key) answerKeys.set(answer, (key = `choices-${(answerCount += 1)}`));
  return key;
}

/** A candidate: what is typed of it, the rest, what it is, and its kind. */
function drawnChoice(choice: ChoiceRow, index: number): MenuRow {
  const { typed, name, about, group, apart, spoken } = choice;
  return {
    key: String(index),
    spoken,
    apart,
    content: (
      <>
        <span className="tin-menu-command">
          {typed ? <mark>{typed}</mark> : null}
          {name}
        </span>
        <span className="tin-menu-about">{about}</span>
        {group ? <span className="tin-menu-group">{group}</span> : null}
      </>
    ),
  };
}

const STATUS_SIGNS = {
  ok: Check,
  failed: X,
  stopped: CircleStop,
  unknown: CircleDashed,
  older: History,
} as const;

/** A command of the list: how it ended, what it was, and when. */
function drawnPast(
  { command, text, spans, more, exit, age, spoken }: PastRow,
  index: number,
  rows: readonly PastRow[],
): MenuRow {
  // Where the shell's own history begins, below what ran here.
  const first = command.status === "older" && rows[index - 1]?.command.status !== "older";
  const Sign = STATUS_SIGNS[command.status];
  const parts: React.ReactNode[] = [];
  let from = 0;
  for (const [start, end] of spans) {
    parts.push(text.slice(from, start), <mark key={start}>{text.slice(start, end)}</mark>);
    from = end;
  }
  parts.push(text.slice(from));
  return {
    key: command.text,
    spoken,
    apart: first && index > 0,
    content: (
      <>
        <Sign className="tin-menu-sign" data-status={command.status} strokeWidth={2.25} />
        <span className="tin-menu-command">{parts}</span>
        <span className="tin-menu-note">
          {[more, exit, age, first ? "shell history" : ""].filter(Boolean).map((note) => (
            <span key={note}>{note}</span>
          ))}
        </span>
      </>
    ),
  };
}
