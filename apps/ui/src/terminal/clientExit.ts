// What tmux's client leaves on the screen.

import type { IDisposable, Terminal } from "@xterm/xterm";

/** Its own types do not name them. */
interface Core {
  scroll?(attributes: unknown): void;
  buffers?: { normal?: { x: number; y: number } };
  _inputHandler?: { _eraseAttrData?(): unknown };
}

/**
 * The client erases the screen when its session has ended, and writes
 * "[exited]" at the top. Where the tab stays open, that is in place of the last
 * words of a program, which nobody else has any more. So the screen is left as
 * it is, with the client's word below it. Somebody who only detached finds an
 * empty screen, as ever: what was there is drawn again with the next client.
 *
 * Nothing else makes a client give the keypad back (`rmkx`), which it does
 * directly before it erases.
 */
export function watchClientExit(terminal: Terminal, inTmux: () => boolean): IDisposable {
  /** How far it is: the two parts of `rmkx`, and the cursor at the top. */
  let step = 0;
  /** The screen was left as it was, and the client has not said why yet. */
  let isOpen = false;

  const leave = (): boolean => {
    const core = (terminal as unknown as { _core?: Core })._core;
    const cursor = core?.buffers?.normal;
    const look = core?._inputHandler?._eraseAttrData?.();
    const { active } = terminal.buffer;
    if (!core?.scroll || !cursor || look === undefined || active.type !== "normal") return false;
    const hasText = (row: number): boolean => active.getLine(active.baseY + row)?.translateToString(true).trim() !== "";
    let last = terminal.rows - 1;
    while (last >= 0 && !hasText(last)) last -= 1;
    if (last === terminal.rows - 1) core.scroll(look);
    cursor.x = 0;
    cursor.y = Math.min(last + 1, terminal.rows - 1);
    isOpen = true;
    return true;
  };

  const heard = [
    terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      step = params.includes(1) ? 1 : 0;
      return false;
    }),
    terminal.parser.registerEscHandler({ final: ">" }, () => {
      step = step === 1 ? 2 : 0;
      return false;
    }),
    terminal.parser.registerCsiHandler({ final: "H" }, (place) => {
      step = step === 2 && place.every((at) => at === 0 || at === 1) ? 3 : 0;
      return false;
    }),
    terminal.parser.registerCsiHandler({ final: "J" }, ([what = 0]) => {
      const leaves = step === 3 && what === 2 && inTmux();
      step = 0;
      return leaves && leave();
    }),
    terminal.onWriteParsed(() => {
      if (!isOpen) return;
      const { active } = terminal.buffer;
      const word = active.getLine(active.baseY + active.cursorY - 1)?.translateToString(true) ?? "";
      if (!/^\[.+\]$/.test(word)) return;
      isOpen = false;
      if (word.startsWith("[detached")) terminal.write(`\x1b[H\x1b[2J${word}\r\n`);
    }),
  ];
  return { dispose: () => heard.forEach((one) => one.dispose()) };
}
