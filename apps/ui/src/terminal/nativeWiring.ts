/**
 * What the native engine needs from the rest of the app: the two settings it
 * enforces, somebody to ask about a paste it holds back, and a place to say
 * what programs did with the clipboard and that input was lost. nativeMetal.ts
 * has a seam for each and knows none of them.
 */

import type { NativeClipboardNotice } from "../lib/ipc";
import { getPref, setPref, subscribePref } from "../lib/prefs";
import { settingsAction } from "./features";
import {
  applyNativeMetalPrefs,
  setNativeClipboardNoticeHandler,
  setNativeInputErrorHandler,
  setNativeMetalSafetyPrefsSource,
  setNativePasteConfirm,
  type NativePasteQuestion,
} from "./nativeMetal";
import { pushNotice, type NoticeInput } from "./notices";
import { askBeforeWriting } from "./paste";
import { countText, sizeText } from "./pure/sizeText";

/** Ask about a paste the engine holds back, as the app asks about any other. */
async function askAboutNativePaste(held: NativePasteQuestion): Promise<boolean> {
  const onlyLines = held.reasons.length === 1 && held.reasons[0] === "multiline";
  const answer = await askBeforeWriting(held.sessionId, {
    kind: "paste",
    reasons: held.reasons,
    // Only the engine knows its terminal's mode, and it has no shell's word
    // that a block is taken as one.
    receiver: "unverified",
    text: held.text,
    lines: held.lines,
    removed: held.removed,
    bytes: held.bytes,
    lastLineWaits: true,
    changed: false,
    // The engine hands over the whole text at once.
    stoppable: false,
    canStopAsking: onlyLines,
  });
  if (answer.go && answer.stopAsking && onlyLines) {
    setPref("confirmMultilinePaste", false);
  }
  return answer.go;
}

/**
 * Say what a program in a native terminal did with the clipboard, under the
 * keys and in the words of clipboardPolicy.ts. The engine itself says a
 * refusal of one kind at most once in ten seconds.
 */
export function sayNativeClipboardUse(
  sessionId: string,
  notice: NativeClipboardNotice,
): void {
  const say = (row: Omit<NoticeInput, "sessionId">): void =>
    pushNotice({ ...row, sessionId });
  switch (notice.kind) {
    case "written":
      return say({
        key: "osc52-write",
        tone: "success",
        text: `A program copied ${countText(notice.chars, "character")} to the clipboard`,
      });
    case "writeFailed":
      return say({
        key: "osc52-write-failed",
        tone: "warning",
        text: "A program tried to copy to the clipboard, but the clipboard could not be changed.",
      });
    case "writeRefused":
      return say({
        key: "osc52-write-off",
        tone: "warning",
        text: "A program tried to copy to the clipboard. Clipboard access for programs is off.",
        action: settingsAction("terminal.clipboard"),
      });
    case "writeTooLarge":
      return say({
        key: "osc52-write-large",
        tone: "warning",
        text: `A program tried to copy ${sizeText(notice.bytes)} to the clipboard. The limit is 1 MB.`,
      });
    case "read":
      return say({ key: "osc52-read", tone: "info", text: "A program read the clipboard" });
    case "readTooLarge":
      return say({
        key: "osc52-read-large",
        tone: "warning",
        text: "The clipboard is larger than 1 MB, so the program got an empty answer.",
      });
    case "readRefused":
      return say({
        key: "osc52-read-refused",
        tone: "warning",
        text: "A program asked to read the clipboard. Tethra did not allow it.",
        action: settingsAction("terminal.clipboard"),
      });
  }
}

/** Say that input did not reach the program, and why. */
export function sayNativeInputLost(sessionId: string, message: string): void {
  pushNotice({
    sessionId,
    key: "input-lost",
    tone: "warning",
    text: `Input did not reach the program: ${message}`,
    ttlMs: 8000,
  });
}

/** Connect the engine to the app. Once, before the first native tab opens. */
export function wireNativeEngine(): void {
  setNativeMetalSafetyPrefsSource(() => ({
    osc52: getPref("osc52"),
    confirmMultilinePaste: getPref("confirmMultilinePaste"),
  }));
  // Changed in Settings, in another window, or from the question itself:
  // terminals that are open follow at once.
  subscribePref(["osc52", "confirmMultilinePaste"], () => applyNativeMetalPrefs());
  setNativePasteConfirm(askAboutNativePaste);
  setNativeClipboardNoticeHandler(sayNativeClipboardUse);
  setNativeInputErrorHandler(sayNativeInputLost);
}
