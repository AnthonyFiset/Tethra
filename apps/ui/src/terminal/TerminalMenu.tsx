import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";

/** One line of the menu. */
export interface MenuEntry {
  label: string;
  shortcut?: string;
  disabled?: boolean;
  run: () => void;
}

/** What the terminal's menu can do. An action left out has no line. */
export interface TerminalMenuActions {
  /** With the pointer on a web address. */
  openLink?: () => void;
  /** With the pointer on any link. */
  copyLink?: () => void;
  /** The text that Copy would take; empty when nothing is selected. */
  selection: string;
  copy: () => void;
  paste: () => void;
  selectAll?: () => void;
  assist?: () => void;
  clear: () => void;
  find?: () => void;
  splitRight?: () => void;
  splitDown?: () => void;
  close?: () => void;
}

/** The lines of the menu in order, in groups that a rule separates. */
export function terminalMenuGroups(actions: TerminalMenuActions): MenuEntry[][] {
  const entry = (
    label: string,
    run: (() => void) | undefined,
    more: Partial<MenuEntry> = {},
  ): MenuEntry[] => (run ? [{ label, run, ...more }] : []);
  return [
    [
      ...entry("Open link", actions.openLink),
      ...entry("Copy link address", actions.copyLink),
    ],
    [
      ...entry("Copy", actions.copy, { shortcut: "⌘C", disabled: !actions.selection }),
      ...entry("Paste", actions.paste, { shortcut: "⌘V" }),
      ...entry("Select all", actions.selectAll, { shortcut: "⌘A" }),
      ...entry(actions.selection ? "Send selection to Assist" : "Assist", actions.assist),
    ],
    [
      ...entry("Clear", actions.clear, { shortcut: "⇧⌘K" }),
      ...entry("Find", actions.find, { shortcut: "⌘F" }),
      ...entry("Split right", actions.splitRight, { shortcut: "⌘\\" }),
      ...entry("Split down", actions.splitDown, { shortcut: "⇧⌘\\" }),
    ],
    entry("Close tab", actions.close, { shortcut: "⌘W" }),
  ].filter((group) => group.length > 0);
}

/** Room kept between the menu and the edge of the window. */
const MARGIN = 8;

/**
 * Where a menu of that size opens for a click at `x`, `y`: below and to the
 * right of the pointer, above it when there is no room below, and never past
 * an edge of the window.
 */
export function placeMenu(
  click: { x: number; y: number },
  size: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number } {
  const fitsBelow = click.y + size.height <= view.height - MARGIN;
  const fitsAbove = click.y - size.height >= MARGIN;
  const top = fitsBelow || !fitsAbove ? Math.min(click.y, view.height - MARGIN - size.height) : click.y - size.height;
  const left = Math.min(click.x, view.width - MARGIN - size.width);
  return { left: Math.max(MARGIN, left), top: Math.max(MARGIN, top) };
}

/**
 * The terminal's right-click menu.
 *
 * Plain portal menu (not Radix): WKWebView contextmenu suppress races Radix,
 * and xterm mutates the host DOM. Actions run on pointerdown so a document
 * dismiss listener cannot eat the click.
 */
export function TerminalMenu({
  x,
  y,
  groups,
  onDismiss,
}: {
  x: number;
  y: number;
  groups: MenuEntry[][];
  onDismiss: () => void;
}): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: x, top: y });
  const lines = groups.flat().length;
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  // How tall the menu is depends on its lines; it is measured before it is
  // first painted.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    setPlace(
      placeMenu(
        { x, y },
        { width: menu.offsetWidth, height: menu.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, [x, y, lines]);

  useEffect(() => {
    const dismiss = () => dismissRef.current();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      dismiss();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // This Escape is for the menu, not for the shell or the program.
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    // Bubble phase — menu item pointerdown runs first on the button.
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", dismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", dismiss);
    };
  }, []);

  function itemProps(entry: MenuEntry) {
    return {
      type: "button" as const,
      role: "menuitem" as const,
      disabled: entry.disabled,
      // pointerdown: fires before outside-dismiss; click alone was eaten.
      onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
        if (entry.disabled) return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
        // Defer so unmount doesn't cancel the paste/copy promise path.
        queueMicrotask(entry.run);
      },
    };
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      className="tethra-block-menu max-h-[calc(100vh-16px)] overflow-y-auto"
      style={{ ...place, zIndex: 2147483001 }}
    >
      {groups.map((entries, index) => [
        index > 0 && <div key={`rule-${index}`} className="tethra-menu-sep" />,
        ...entries.map((entry) => (
          <button key={entry.label} {...itemProps(entry)}>
            {entry.label}
            {entry.shortcut && <span className="tethra-menu-shortcut">{entry.shortcut}</span>}
          </button>
        )),
      ])}
    </div>,
    document.body,
  );
}
