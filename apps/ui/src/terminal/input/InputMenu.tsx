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
  /** It begins a group, with a line above it. */
  apart?: boolean;
}

interface InputMenuProps {
  id: string;
  label: string;
  rows: readonly MenuRow[];
  /** The chosen row, or -1. */
  row: number;
  /** Said in place of the rows when there are none. */
  empty: string;
  /** Said below the rows, and always in view. */
  more?: string;
  /**
   * The rows are names of one column width, with a text beside them. The menu
   * stands at the word they are for, which begins this far from the left edge of
   * the page, and keeps the size that its first rows give it.
   */
  wordAt?: () => number | null;
  onTake: (row: number) => void;
}

/** Kept free above the menu. */
const MARGIN = 4;
/** Room between the rows and the edge of the menu, as in the stylesheet. */
const EDGE = 4;
/** The names take no more than this part of the menu when there is a text beside them. */
const NAMES = 0.6;
/** Less than this has no room for a text beside the names. */
const TWO_COLUMNS = 480;

export const menuRowId = (id: string, row: number): string => `${id}-${row}`;

export function InputMenu({
  id,
  label,
  rows,
  row,
  empty,
  more,
  wordAt,
  onTake,
}: InputMenuProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const word = useRef(wordAt);
  const take = useRef(onTake);
  take.current = onTake;

  // It stands above all of the box, which says where a command runs, and may
  // take what there is from there to the top of the pane.
  useLayoutEffect(() => {
    const menu = ref.current;
    const line = menu?.parentElement;
    const box = line?.parentElement;
    const pane = menu?.closest(".tin-panel")?.parentElement;
    if (!menu || !line || !box || !pane) return;
    const fit = () => {
      const { top } = box.getBoundingClientRect();
      const room = top - pane.getBoundingClientRect().top - MARGIN;
      menu.style.setProperty("--tin-menu-up", `${line.getBoundingClientRect().top - top}px`);
      menu.style.setProperty("--tin-menu-room", `${Math.max(0, Math.floor(room))}px`);
    };
    fit();
    const sized = new ResizeObserver(fit);
    sized.observe(pane);
    sized.observe(box);
    return () => sized.disconnect();
  }, []);

  // At its word, and the names in a column. What is typed takes rows away, and
  // neither changes with that.
  useLayoutEffect(() => {
    const menu = ref.current;
    const line = menu?.parentElement;
    const at = word.current?.() ?? null;
    if (!menu || !line || !word.current) return;
    const arrange = () => {
      const { left, width: room } = line.getBoundingClientRect();
      const texts = menu.querySelector(".tin-menu-about:not(:empty), .tin-menu-group");
      const one = room < TWO_COLUMNS || !texts;
      menu.toggleAttribute("data-one-column", one);
      for (const own of ["width", "left", "--tin-menu-name"]) menu.style.removeProperty(own);
      const names = [...menu.querySelectorAll<HTMLElement>(".tin-menu-command")];
      const widest = Math.max(0, ...names.map((name) => name.scrollWidth));
      if (!one) {
        menu.style.setProperty("--tin-menu-name", `${Math.min(widest, menu.clientWidth * NAMES)}px`);
      }
      menu.style.width = `${Math.ceil(menu.getBoundingClientRect().width)}px`;
      const least = menu.offsetLeft;
      // What stands in a row begins where the word does.
      const inset = names.length > 0 ? names[0].getBoundingClientRect().left - left - least : 0;
      const wanted = at === null ? least : at - left - inset;
      const most = room - menu.offsetWidth - least;
      menu.style.left = `${Math.max(least, Math.min(wanted, most))}px`;
    };
    arrange();
    const sized = new ResizeObserver(arrange);
    sized.observe(line);
    return () => sized.disconnect();
  }, []);

  useEffect(() => {
    const menu = ref.current;
    const chosen = menu?.children[Math.max(0, row)];
    if (!menu || !(chosen instanceof HTMLElement)) return;
    const { offsetTop: top } = chosen;
    // The text below the rows covers the last of them.
    const below = menu.querySelector<HTMLElement>(".tin-menu-more")?.offsetHeight ?? 0;
    const height = chosen.offsetHeight + below;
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
      data-words={wordAt ? "true" : undefined}
      onMouseDown={(event) => event.preventDefault()}
    >
      {rows.length === 0 ? (
        <div className="tin-menu-empty" role="option" aria-disabled="true" aria-selected="false">
          {empty}
        </div>
      ) : (
        rows.map(({ key, spoken, content, apart }, index) => (
          <Row
            key={key}
            id={menuRowId(id, index)}
            spoken={spoken}
            content={content}
            apart={apart}
            chosen={index === row}
            index={index}
            take={take}
          />
        ))
      )}
      {more ? (
        <div className="tin-menu-more" role="option" aria-disabled="true" aria-selected="false">
          {more}
        </div>
      ) : null}
    </div>
  );
}

const Row = memo(function Row({
  id,
  spoken,
  content,
  apart,
  chosen,
  index,
  take,
}: {
  id: string;
  spoken: string;
  content: ReactNode;
  apart?: boolean;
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
      data-apart={apart || undefined}
      onClick={() => take.current(index)}
    >
      {content}
    </div>
  );
});
