import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { TOOLTIP_LINE } from "./LinkTooltip";
import type { TooltipLine } from "./pure/linkMessages";

/** One line of the menu. */
export interface MenuEntry {
  label: string;
  shortcut?: string;
  disabled?: boolean;
  /** Why it is disabled. */
  reason?: string;
  /** Stands above it: what this line and those after it are about. */
  heading?: string;
  run: () => void;
}

/** What the terminal's menu can do. An action left out has no line. */
export interface TerminalMenuActions {
  /** With the pointer on a web address or a file. */
  openLink?: () => void;
  /** What that line says, unless "Open link". */
  openLinkLabel?: string;
  /** With the pointer on a file: shows where it is. */
  showLink?: () => void;
  /** The key that offers a link without the pointer. */
  linkShortcut?: string;
  /** With the pointer on any link. */
  copyLink?: () => void;
  /** What that line says, unless "Copy link address". */
  copyLinkLabel?: string;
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
  /** What can be done with the command that is under the pointer. */
  command?: MenuEntry[];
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
      ...entry(actions.openLinkLabel ?? "Open link", actions.openLink, {
        shortcut: actions.linkShortcut,
      }),
      ...entry("Show in Finder", actions.showLink),
      ...entry(actions.copyLinkLabel ?? "Copy link address", actions.copyLink),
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
      ...entry("Split right", actions.splitRight, { shortcut: "⌘D" }),
      ...entry("Split down", actions.splitDown, { shortcut: "⇧⌘D" }),
    ],
    entry("Close tab", actions.close, { shortcut: "⌘W" }),
    actions.command ?? [],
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

/** A line about the link, drawn as the link's tooltip draws it. */
function LinkLine({ kind, text }: TooltipLine): React.JSX.Element {
  if (kind !== "warning") return <div className={TOOLTIP_LINE[kind]}>{text}</div>;
  return (
    <div className={TOOLTIP_LINE.warning}>
      <span className="flex h-[1.4em] shrink-0 items-center">
        <span className="size-1.5 rounded-full bg-warning" />
      </span>
      <span className="min-w-0 wrap-anywhere">{text}</span>
    </div>
  );
}

/** The line that has the keyboard after a key, of `count` with `at` in use; undefined for any other key. */
export function menuKeyTarget(key: string, at: number, count: number): number | undefined {
  if (count === 0) return undefined;
  switch (key) {
    case "ArrowDown":
      return (at + 1) % count;
    case "ArrowUp":
      return at <= 0 ? count - 1 : at - 1;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return undefined;
  }
}

/**
 * The terminal's right-click menu.
 *
 * Plain portal menu (not Radix): WKWebView contextmenu suppress races Radix,
 * and xterm mutates the host DOM. Actions run on pointerdown so a document
 * dismiss listener cannot eat the click.
 *
 * Opened with a key it has the keyboard: the arrows move through the lines,
 * Return chooses one, and the keyboard goes back to where it was.
 */
export function TerminalMenu({
  x,
  y,
  groups,
  about,
  keyboard = false,
  onDismiss,
}: {
  x: number;
  y: number;
  groups: MenuEntry[][];
  /** What the link of the first lines is, when no pointer is on it to ask. */
  about?: readonly TooltipLine[];
  /** It was opened with a key. */
  keyboard?: boolean;
  onDismiss: () => void;
}): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null);
  const aboutId = useId();
  const [focused, setFocused] = useState<string>();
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

  const lineButtons = (): HTMLButtonElement[] => [
    ...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []),
  ];

  // Before the paint, and given back as the menu goes, so that what a line
  // does finds the keyboard where it would be without the menu.
  useLayoutEffect(() => {
    if (!keyboard) return;
    const before = document.activeElement as HTMLElement | null;
    lineButtons()[0]?.focus({ preventScroll: true });
    return () => before?.focus?.({ preventScroll: true });
  }, [keyboard]);

  const onMenuKey = (event: ReactKeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const buttons = lineButtons();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    // Tab has nowhere to go: the menu is all there is until it closes.
    const key = event.key === "Tab" ? (event.shiftKey ? "ArrowUp" : "ArrowDown") : event.key;
    const next = menuKeyTarget(key, at, buttons.length);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    buttons[next].focus();
  };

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
      title: entry.reason,
      className:
        focused === entry.label ? "is-active outline-2 -outline-offset-2 outline-accent" : undefined,
      onFocus: () => setFocused(entry.label),
      onBlur: () => setFocused(undefined),
      // Return, Space and a screen reader's press; a click of a pointer has
      // been dealt with when its button went down.
      onClick: (event: ReactMouseEvent) => {
        if (event.detail !== 0) return;
        onDismiss();
        queueMicrotask(entry.run);
      },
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
      aria-label="Terminal"
      aria-describedby={about?.length ? aboutId : undefined}
      onKeyDown={onMenuKey}
      className="tethra-block-menu max-h-[calc(100vh-16px)] max-w-80 overflow-y-auto"
      style={{ ...place, zIndex: 2147483001 }}
    >
      {about && about.length > 0 && (
        <div id={aboutId} className="flex max-w-80 flex-col gap-0.5 px-2 pt-1 pb-1.5 text-micro">
          {about.map((line, index) => (
            <LinkLine key={index} {...line} />
          ))}
        </div>
      )}
      {groups.map((entries, index) => [
        index > 0 && <div key={`rule-${index}`} className="tethra-menu-sep" />,
        ...entries.flatMap((entry) => [
          entry.heading && (
            <div key="heading" className="truncate px-2 pt-1 pb-0.5 font-mono text-micro text-fg-subtle">
              {entry.heading}
            </div>
          ),
          <button key={entry.label} {...itemProps(entry)}>
            {entry.label}
            {entry.shortcut && <span className="tethra-menu-shortcut">{entry.shortcut}</span>}
          </button>,
        ]),
      ])}
    </div>,
    document.body,
  );
}
