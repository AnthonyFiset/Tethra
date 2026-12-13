// A terminal outside a page selects nothing. This gives it a selection.
import type { IBufferRange, Terminal } from "@xterm/xterm";

export function giveSelection(terminal: Terminal): void {
  let range: IBufferRange | undefined;
  terminal.select = (x, y, cells) => {
    const end = x + cells;
    const over = Math.ceil(end / terminal.cols) - 1;
    range = { start: { x, y }, end: { x: end - over * terminal.cols, y: y + over } };
  };
  terminal.getSelectionPosition = () => range;
  terminal.hasSelection = () => range !== undefined;
  terminal.clearSelection = () => void (range = undefined);
  terminal.getSelection = () => {
    if (!range) return "";
    const { start, end } = range;
    const rows: string[] = [];
    for (let y = start.y; y <= end.y; y++) {
      const line = terminal.buffer.active.getLine(y);
      rows.push(line?.translateToString(true, y === start.y ? start.x : 0, y === end.y ? end.x : undefined) ?? "");
    }
    return rows.join("\n");
  };
}

/** Selects from a cell to the one before another, as the mouse does. */
export function selectTo(terminal: Terminal, [x, y]: [number, number], [toX, toY]: [number, number]): void {
  terminal.select(x, y, (toY - y) * terminal.cols + toX - x);
}
