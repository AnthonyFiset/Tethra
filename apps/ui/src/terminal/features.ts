/**
 * The seam between a terminal and the features built on it. A feature is a
 * function that is handed a `FeatureContext` when the terminal is created and
 * registers what it needs (parser handlers, key handling, link providers)
 * through it. Feature modules never import registry.ts: what they need from
 * the terminal arrives in the context.
 */

import type { Terminal } from "@xterm/xterm";
import { getPref, type PrefValue } from "../lib/prefs";
import type { InputLane } from "./inputLane";
import { installNotices, pushNotice, type NoticeInput } from "./notices";
import {
  getPromptState,
  installPromptState,
  type PromptState,
} from "./promptState";

/** The preferences the terminal core enforces. */
export type TermCorePref =
  | "osc52"
  | "optionKey"
  | "confirmMultilinePaste"
  | "linkOpen"
  | "screenReaderMode"
  | "unicodeWidths"
  | "kittyKeyboard";

export interface FeatureContext {
  sessionId: string;
  terminal: Terminal;
  /** Everything a feature writes to the PTY goes through the lane. */
  lane: InputLane;
  /** Tell the user something about this session. */
  notify(notice: Omit<NoticeInput, "sessionId">): void;
  /** The shell's state as of the output parsed so far. */
  prompt(): Readonly<PromptState>;
  /** A preference as it is now; Settings shows and changes the same ones. */
  pref<K extends TermCorePref>(name: K): PrefValue<K>;
  /** Register something to dispose when the terminal is disposed. */
  onDispose(d: { dispose(): void }): void;
}

/** What only the terminal's owner can supply; the rest is filled in here. */
export type FeatureHost = Pick<
  FeatureContext,
  "sessionId" | "terminal" | "lane" | "onDispose"
>;

/** In this fixed order; a feature may rely on the ones before it. */
const FEATURES: Array<(ctx: FeatureContext) => void> = [
  installPromptState,
  installNotices,
];

/** Install every feature on a new terminal and return the context they share. */
export function installFeatures(host: FeatureHost): FeatureContext {
  const ctx: FeatureContext = {
    ...host,
    notify: (notice) => pushNotice({ ...notice, sessionId: host.sessionId }),
    prompt: () => getPromptState(host.sessionId),
    pref: getPref,
  };
  for (const install of FEATURES) install(ctx);
  return ctx;
}
