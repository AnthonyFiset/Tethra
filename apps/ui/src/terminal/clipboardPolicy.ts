/**
 * What a program in the terminal may do with the user's clipboard.
 *
 * A program asks through OSC 52: "put this text on the clipboard", or "send
 * me what is on it". Any output can carry the request (a file shown with
 * `cat`, a remote host's banner), so the user's setting decides, not the
 * program:
 *
 * - a copy is carried out unless the setting is "off", up to 1 MiB, and the
 *   user is told each time, also while another tab is in front;
 * - a read is answered only under "readWrite". Otherwise nothing is sent
 *   back, not even an empty answer: the bytes of an answer would be typed
 *   into whatever is reading the terminal's input, which may be a shell;
 * - a program can never empty the clipboard.
 */

import { vaultIsLocked } from "../sessions/lockState";
import type { FeatureContext } from "./features";
import { decideOsc52, encodeOsc52Reply } from "./pure/osc52";
import { characterCount, countText, sizeText } from "./pure/sizeText";

/** A refusal is announced once in this long, however often the program asks. */
const REFUSAL_NOTICE_EVERY_MS = 10_000;
/** A read that arrives while this many requests are waiting is not answered. */
const MAX_WAITING = 8;

type Request =
  | { kind: "copy"; text: string }
  /** `during` is the command count when the program asked. */
  | { kind: "read"; selection: string; during: number };

export function installOsc52(ctx: FeatureContext): void {
  // The clipboard is reached one request at a time, in the order the program
  // made them: two copies in a row must leave the second on the clipboard,
  // whichever call the system finishes first. The output does not wait for
  // the clipboard, so what waits here is bounded instead: a program can print
  // requests faster than the system carries them out.
  const waiting: Request[] = [];
  let working = false;

  const copy = async (text: string): Promise<void> => {
    const written = await ctx.clipboard.writeText(text).catch(() => false);
    if (written) {
      const what = `copied ${countText(characterCount(text), "character")} to the clipboard`;
      ctx.notify({
        key: "osc52-write",
        tone: "success",
        text: `A program ${what}`,
        elsewhere: (name) => `A program in ${name} ${what}`,
      });
    } else {
      ctx.notify({
        key: "osc52-write-failed",
        tone: "warning",
        text: "A program tried to copy to the clipboard, but the clipboard could not be changed.",
      });
    }
  };

  const answer = async (selection: string, during: number): Promise<void> => {
    const text = await ctx.clipboard.readText().catch(() => "");
    // The answer belongs to the command that asked. If that command has ended
    // by now, the answer would be typed into the shell, so it is not sent.
    if (ctx.prompt().commandEpoch !== during) return;
    const { reply, withheld } = encodeOsc52Reply(selection, text);
    ctx.lane.reply(reply);
    if (withheld) {
      ctx.notify({
        key: "osc52-read-large",
        tone: "warning",
        text: "The clipboard is larger than 1 MB, so the program got an empty answer.",
      });
    } else {
      ctx.notify({
        key: "osc52-read",
        tone: "info",
        text: "A program read the clipboard",
        elsewhere: (name) => `A program in ${name} read the clipboard`,
      });
    }
  };

  const work = async (): Promise<void> => {
    working = true;
    try {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        try {
          if (next.kind === "copy") await copy(next.text);
          else await answer(next.selection, next.during);
        } catch {
          // One request that fails does not hold up the ones behind it.
        }
      }
    } finally {
      working = false;
    }
  };

  const request = (wanted: Request): void => {
    const last = waiting[waiting.length - 1];
    if (wanted.kind === "copy" && last?.kind === "copy") {
      // Of copies waiting in a row only the newest could stay on the
      // clipboard, so it takes the place of the one before it.
      last.text = wanted.text;
    } else if (wanted.kind === "copy" || waiting.length < MAX_WAITING) {
      waiting.push(wanted);
    }
    if (!working) void work();
  };

  // What still waits when the terminal goes is dropped. An answer already on
  // its way from the clipboard ends in the terminal's lane, which is disposed
  // with it and sends nothing.
  ctx.onDispose({ dispose: () => (waiting.length = 0) });

  const refused = (key: string, text: string, toSettings: boolean): void => {
    ctx.notify({
      key,
      tone: "warning",
      text,
      action: toSettings ? ctx.settingsAction("terminal.clipboard") : undefined,
      rateLimitMs: REFUSAL_NOTICE_EVERY_MS,
    });
  };

  ctx.onDispose(
    ctx.terminal.parser.registerOscHandler(52, (data) => {
      // Nobody sees it, and what a program reads or changes then would get past
      // the lock screen. No notice either: it would tell what runs behind it.
      if (vaultIsLocked()) return true;
      const decision = decideOsc52(data, ctx.pref("osc52"));
      switch (decision.op) {
        case "write":
          request({ kind: "copy", text: decision.text });
          break;
        case "writeBlocked":
          if (decision.why === "pref") {
            refused(
              "osc52-write-off",
              "A program tried to copy to the clipboard. Clipboard access for programs is off.",
              true,
            );
          } else if (decision.why === "tooLarge") {
            refused(
              "osc52-write-large",
              `A program tried to copy ${sizeText(decision.bytes)} to the clipboard. The limit is 1 MB.`,
              false,
            );
          }
          break;
        case "read":
          request({
            kind: "read",
            selection: decision.selection,
            during: ctx.prompt().commandEpoch,
          });
          break;
        case "readBlocked":
          refused(
            "osc52-read-refused",
            "A program asked to read the clipboard. Tethra did not allow it.",
            true,
          );
          break;
        case "ignore":
          break;
      }
      // Dealt with here whatever was decided: no other handler of this
      // terminal may see the request and act on it.
      return true;
    }),
  );
}
