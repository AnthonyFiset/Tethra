// The menu above the prompt box: a list that the keys pressed in the box move
// through. It never has the keyboard itself, so a click on a row does not take
// it out of the box, and it lies over the terminal, whose size it leaves alone.

import { memo, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

export interface MenuRow {
  /** Differs from one row to the next. */
  key: string;
  /** What is read out. */
  spoken: string;
  content: ReactNode;
}

interface InputMenuProps {
  id: string;
  label: string;
  rows: readonly MenuRow[];
  /** The chosen row, or -1. */
  row: number;
  /** Said in place of the rows when there are none. */
  empty: string;
  onTake: (row: number) => void;
}

/** Kept free above the menu. */
const MARGIN = 4;
/** Room between the rows and the edge of the menu, as in the stylesheet. */
const EDGE = 4;

export const menuRowId = (id: string, row: number): string => `${id}-${row}`;

export function InputMenu({
  id,
  label,
  rows,
  row,
  empty,
  onTake,
}: InputMenuProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const take = useRef(onTake);
  take.current = onTake;

  // It may take what there is between the line and the top of the pane.
  useLayoutEffect(() => {
    const menu = ref.current;
    const line = menu?.parentElement;
    const pane = menu?.closest(".tin-panel")?.parentElement;
    if (!menu || !line || !pane) return;
    const fit = () => {
      const room = line.getBoundingClientRect().top - pane.getBoundingClientRect().top - MARGIN;
      menu.style.setProperty("--tin-menu-room", `${Math.max(0, Math.floor(room))}px`);
    };
    fit();
    const sized = new ResizeObserver(fit);
    sized.observe(pane);
    sized.observe(line);
    return () => sized.disconnect();
  }, []);

  useEffect(() => {
    const menu = ref.current;
    const chosen = menu?.children[Math.max(0, row)];
    if (!menu || !(chosen instanceof HTMLElement)) return;
    const { offsetTop: top, offsetHeight: height } = chosen;
    // With the room at the edge, and without moving anything but the list.
    const edge = row <= 0 ? top : EDGE;
    if (top - edge < menu.scrollTop) menu.scrollTop = top - edge;
    else if (top + height + EDGE > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = top + height + EDGE - menu.clientHeight;
    }
  }, [row, rows]);

  return (
    <div
      ref={ref}
      id={id}
      role="listbox"
      aria-label={label}
      className="tin-menu"
      onMouseDown={(event) => event.preventDefault()}
    >
      {rows.length === 0 ? (
        <div className="tin-menu-empty" role="option" aria-disabled="true" aria-selected="false">
          {empty}
        </div>
      ) : (
        rows.map(({ key, spoken, content }, index) => (
          <Row
            key={key}
            id={menuRowId(id, index)}
            spoken={spoken}
            content={content}
            chosen={index === row}
            index={index}
            take={take}
          />
        ))
      )}
    </div>
  );
}

const Row = memo(function Row({
  id,
  spoken,
  content,
  chosen,
  index,
  take,
}: {
  id: string;
  spoken: string;
  content: ReactNode;
  chosen: boolean;
  index: number;
  take: React.RefObject<(row: number) => void>;
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={chosen}
      aria-label={spoken}
      className="tin-menu-row"
      onClick={() => take.current(index)}
    >
      {content}
    </div>
  );
});
