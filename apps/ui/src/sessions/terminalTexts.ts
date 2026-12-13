/** What terminals show, for another window that goes on with them. */
import { SerializeAddon } from "@xterm/addon-serialize";

import { givePlaces, rowsSettled } from "../terminal/missingRows";
import { getTerminalInstance } from "../terminal/registry";
import type { TerminalText } from "../terminal/windows";

/**
 * Each terminal as it is when everything handed to it so far is drawn: its
 * screen and its scrollback, colours, cursor and modes. It is written from the
 * cells, so nothing is in it that a program has only said and not shown.
 */
export async function terminalTexts(
  sessionIds: readonly string[],
): Promise<Record<string, TerminalText>> {
  const texts: Record<string, TerminalText> = {};
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      const terminal = getTerminalInstance(sessionId);
      if (!terminal) return;
      // Rows that are missing: those that do not come in time are asked for there.
      await rowsSettled(sessionId);
      await new Promise<void>((resolve) => terminal.write("", resolve));
      const { cols, rows } = terminal;
      const serialize = new SerializeAddon();
      try {
        terminal.loadAddon(serialize);
        texts[sessionId] = { text: serialize.serialize(), cols, rows, places: givePlaces(sessionId) };
      } catch (reason) {
        // It comes without what it showed. That is no reason to keep the tab.
        console.warn("[tethra] what a terminal shows could not be read", reason);
      } finally {
        serialize.dispose();
      }
    }),
  );
  return texts;
}
