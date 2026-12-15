/**
 * The seam between a terminal and the features built on it. A feature is a
 * function that is handed a `FeatureContext` when the terminal is created and
 * registers what it needs (parser handlers, key handling, link providers)
 * through it. Feature modules never import registry.ts: what they need from
 * the terminal arrives in the context.
 */

import type { Terminal } from "@xterm/xterm";
import { readClipboardText, writeClipboardText } from "../lib/ipc";
import { getPref, setPref, type PrefValue } from "../lib/prefs";
import { installOsc52 } from "./clipboardPolicy";
import type { InputLane } from "./inputLane";
import { installKeys } from "./keys";
import { installLinks } from "./links";
import { dismissNotice, installNotices, pushNotice, type NoticeInput } from "./notices";
import {
  PLAIN_SHELL_HINT,
  PLAIN_SHELL_KEY,
  consumePlainShell,
} from "./plainShell";
import { installPaste } from "./paste";
import {
  getPromptState,
  installPromptState,
  type PromptState,
} from "./promptState";
import { installProgramReplies } from "./programReplies";
import { installSizeReports } from "./sizeReports";
import { installTitles } from "./titles";
import { installUnicode } from "./unicode";
import { installWheel } from "./wheel";

/** The preferences the terminal core enforces. */
export type TermCorePref =
  | "osc52"
  | "optionKey"
  | "confirmMultilinePaste"
  | "linkOpen"
  | "screenReaderMode"
  | "unicodeWidths"
  | "kittyKeyboard";

/** The system clipboard, as a feature reaches it. */
export interface ClipboardAccess {
  /** The text on the clipboard; empty when it holds none or cannot be read. */
  readText(): Promise<string>;
  /** Resolves to whether the text is now on the clipboard. */
  writeText(text: string): Promise<boolean>;
}

// The native clipboard, through the app's clipboard plugin: the page's own
// navigator.clipboard is not reliable inside the app's web view.
const SYSTEM_CLIPBOARD: ClipboardAccess = {
  readText: readClipboardText,
  writeText: writeClipboardText,
};

/** A row of Settings that a notice can lead to. */
export type TerminalSettingsRow = "terminal.clipboard";

let settingsOpener: ((row: TerminalSettingsRow) => void) | undefined;

/**
 * Say how Settings is opened at a row. Until the app has said so, notices
 * offer no "Settings" action: a button that does nothing is worse than none.
 */
export function bindSettingsOpener(
  open: ((row: TerminalSettingsRow) => void) | undefined,
): void {
  settingsOpener = open;
}

/** The "Settings" action of a notice, leading to `row`, when there is a way there. */
export function settingsAction(row: TerminalSettingsRow): NoticeInput["action"] {
  const open = settingsOpener;
  return open ? { label: "Settings", run: () => open(row) } : undefined;
}

export interface FeatureContext {
  sessionId: string;
  terminal: Terminal;
  /** Everything a feature writes to the PTY goes through the lane. */
  lane: InputLane;
  /** Tell the user something about this session. */
  notify(notice: Omit<NoticeInput, "sessionId">): void;
  /** Take away this session's notice with that key, if it is on show. */
  dismissNotice(key: string): void;
  /** The shell's state as of the output parsed so far. */
  prompt(): Readonly<PromptState>;
  /** A preference as it is now; Settings shows and changes the same ones. */
  pref<K extends TermCorePref>(name: K): PrefValue<K>;
  setPref<K extends TermCorePref>(name: K, value: PrefValue<K>): void;
  /** The system clipboard. A feature reaches it only through here. */
  clipboard: ClipboardAccess;
  /** A notice's route to a row of Settings; absent while there is none. */
  settingsAction(row: TerminalSettingsRow): NoticeInput["action"];
  /**
   * What the terminal's owner does after input. Input that came through
   * xterm's onData has been followed by it already; a feature that writes to
   * the lane itself calls it.
   */
  afterInput(): void;
  /** The same for a paste, once it has been written: the keyboard, too, may have to go back. */
  afterPaste(): void;
  /** Register something to dispose when the terminal is disposed. */
  onDispose(d: { dispose(): void }): void;
}

/**
 * What only the terminal's owner can supply. It may also stand in for the
 * app's preferences and clipboard, as a test does; the rest is filled in here.
 */
export type FeatureHost = Pick<
  FeatureContext,
  "sessionId" | "terminal" | "lane" | "onDispose"
> &
  Partial<
    Pick<FeatureContext, "pref" | "setPref" | "clipboard" | "afterInput" | "afterPaste">
  >;

/** In this fixed order; a feature may rely on the ones before it. */
const FEATURES: Array<(ctx: FeatureContext) => void> = [
  installUnicode,
  installPromptState,
  installNotices,
  installPlainHint,
  installOsc52,
  installPaste,
  installKeys,
  installLinks,
  installSizeReports,
  installProgramReplies,
  installTitles,
  installWheel,
];

/** A shell that already said it has no hook, before this terminal existed. */
function installPlainHint(ctx: FeatureContext): void {
  if (!consumePlainShell(ctx.sessionId)) return;
  ctx.notify({
    key: PLAIN_SHELL_KEY,
    tone: "info",
    text: PLAIN_SHELL_HINT,
    ttlMs: 20_000,
  });
}

/** Install every feature on a new terminal and return the context they share. */
export function installFeatures(host: FeatureHost): FeatureContext {
  const ctx: FeatureContext = {
    sessionId: host.sessionId,
    terminal: host.terminal,
    lane: host.lane,
    onDispose: host.onDispose,
    notify: (notice) => pushNotice({ ...notice, sessionId: host.sessionId }),
    dismissNotice: (key) => dismissNotice(host.sessionId, key),
    prompt: () => getPromptState(host.sessionId),
    pref: host.pref ?? getPref,
    setPref: host.setPref ?? setPref,
    clipboard: host.clipboard ?? SYSTEM_CLIPBOARD,
    settingsAction,
    afterInput: host.afterInput ?? (() => undefined),
    afterPaste: host.afterPaste ?? (() => undefined),
  };
  for (const install of FEATURES) install(ctx);
  return ctx;
}
