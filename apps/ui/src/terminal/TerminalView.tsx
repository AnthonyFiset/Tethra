import type { Terminal } from "@xterm/xterm";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { readClipboardText } from "../lib/ipc";
import { cn } from "../lib/cn";
import {
  attachTerminal,
  clearTerminal,
  copyTerminalSelection,
  fitTerminal,
  focusTerminal,
  getTerminalInstance,
  getTerminalSelectionForCopy,
  selectAllInTerminal,
} from "./registry";
import {
  attachNativeMetalSession,
  hideNativeMetalSession,
  isNativeMetalSession,
  syncNativeMetalFrame,
} from "./nativeMetal";
import {
  placeTerminalRows,
  scheduleBlockOverlaySync,
  setBlockOverlayHost,
  syncBlockOverlayNow,
  blockForMenu,
} from "./blockOverlay";
import { drawRowsNow } from "./rowsStage";
import { DropHint } from "./DropHint";
import { installFileDrop } from "./fileDrop";
import { LinkConfirmDialog } from "./LinkConfirmDialog";
import { PasteConfirmDialog } from "./PasteConfirmDialog";
import { withholdKeyboard } from "./inject";
import {
  findNearbyLink,
  getHoveredLink,
  isLinkKey,
  linkActions,
  type NearbyLink,
  linkKeyLabel,
  type HoveredLink,
} from "./links";
import { middleClickPastes, pasteText } from "./paste";
import { TerminalFindBar } from "./TerminalFindBar";
import { TerminalMenu, terminalMenuGroups, type MenuEntry } from "./TerminalMenu";
import { canOpenFind, openFind } from "./blockFind";
import { actionsOnSeveral, copyBlocks, runBlockAction } from "./blockMenuBridge";
import { blockActions, labelOf } from "./blockModel";
import { chooseBlock, type BlockChromeEntry } from "./blocks";
import { getNotices, subscribeNotices } from "./notices";
import { TerminalNotices } from "./TerminalNotices";
import type { TooltipLine } from "./pure/linkMessages";
import { isVaultLocked } from "./vaultLocked";
import { setTitleShown } from "./titles";
import { PARKED_ATTR, PARKED_CLASS } from "./visibility";

interface TerminalViewProps {
  sessionId: string;
  /** Whether this pane/tab is the keyboard focus target. */
  active: boolean;
  /** When false, keep mounted but hide (tab stack). Pane mode stays visible. */
  visible?: boolean;
  color: string;
  /** Fill a split pane instead of absolute stacking. */
  pane?: boolean;
  /** Show the find bar for this session. */
  findOpen?: boolean;
  onFindOpen?: () => void;
  onFindClose?: () => void;
  onPaste?: (text: string) => void | Promise<void>;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  onClose?: () => void;
  onAssist?: (selection?: string) => void;
  /** What the session is called, for a screen reader. */
  label?: string;
  /** `session` omits the host-color top hairline (context bar replaces it). */
  chrome?: "default" | "session";
}

interface MenuState {
  x: number;
  y: number;
  selection: string;
  /** The link the menu was opened on. */
  link?: HoveredLink;
  /** The command whose rows it was opened on, or the chosen one. */
  command?: BlockChromeEntry;
  /** It was opened with a key, and this is what there is to know of the link. */
  about?: TooltipLine[];
}

/** The actions of the command's own menu. Where it is one of several that are
 * chosen they are for all of those. */
function commandEntries(sessionId: string, block: BlockChromeEntry): MenuEntry[] {
  const several = actionsOnSeveral(sessionId, block.id);
  const entries: MenuEntry[] = (several ?? blockActions(block)).items.map(({ id, label, blocked }) => ({
    label,
    disabled: blocked !== null,
    reason: blocked ?? undefined,
    run: () =>
      void (several && id !== "rerun"
        ? copyBlocks(sessionId, several.ids, id)
        : runBlockAction(sessionId, block.id, id)),
  }));
  if (block.entry === "command" && canOpenFind(sessionId)) {
    entries.push({
      label: several ? "Find in these blocks" : "Find in block",
      run: () => {
        if (several || chooseBlock(sessionId, block.id)) openFind(sessionId);
      },
    });
  }
  const { text } = labelOf(block.commandText, block.incomplete);
  const heading = several ? `${several.ids.length} blocks` : text || "Command not known";
  return entries.map((entry, at) => (at === 0 ? { ...entry, heading } : entry));
}

/** Whether a mouse event landed on the terminal's own text area. */
function onTerminalText(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".xterm, .tethra-rows-empty") !== null;
}

/**
 * The room left for the notice that a native terminal is no longer drawn: what
 * it takes in a pane 220 px wide, where its text has four lines.
 */
const FAULT_STRIP_PX = 88;

/** Terminal surface + right-click menu. */
export function TerminalView({
  sessionId,
  active,
  visible = true,
  color,
  pane = false,
  findOpen = false,
  onFindOpen,
  onFindClose,
  onPaste,
  onSplitRight,
  onSplitDown,
  onClose,
  onAssist,
  label,
  chrome = "default",
}: TerminalViewProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const [menu, setMenu] = useState<MenuState | null>(null);
  const nativeMetal = isNativeMetalSession(sessionId);
  // A native view covers what is drawn under it. While it is said that such a
  // terminal is no longer drawn, the view leaves room for that above it.
  const hasFault = () =>
    nativeMetal && getNotices(sessionId).some(({ key }) => key === "render-fault");
  const faultShown = useSyncExternalStore(subscribeNotices, hasFault, hasFault);
  const topInsetPx = (findOpen ? 44 : 0) + (faultShown ? FAULT_STRIP_PX : 0);
  const topInsetRef = useRef(topInsetPx);
  topInsetRef.current = topInsetPx;
  /** The middle button went down on the terminal's text. */
  const middlePressed = useRef(false);

  useEffect(installFileDrop, []);

  const inUse = visible && active;
  useEffect(() => (inUse ? undefined : withholdKeyboard(sessionId)), [inUse, sessionId]);

  useEffect(() => {
    setTitleShown(sessionId, visible);
    return () => setTitleShown(sessionId, false);
  }, [visible, sessionId]);

  // The menu without a pointer, at the link that is nearest to the cursor. The
  // prompt box has the keyboard as often as the terminal has, so the window is
  // listened to; a field or a dialog of the app keeps its keys.
  useEffect(() => {
    if (!inUse || nativeMetal) return;
    const onKey = (event: KeyboardEvent): void => {
      if (!isLinkKey(event) || event.defaultPrevented || isVaultLocked()) return;
      const focused = document.activeElement;
      const pane = focused?.closest(".tin-panel")?.parentElement ?? focused;
      const own = surfaceRef.current;
      const ours = focused === null || focused === document.body || pane?.contains(own) || own?.contains(focused);
      if (!ours) return;
      if (document.querySelector("dialog[open], [role='dialog'], [role='alertdialog'], [role='menu']")) return;
      const terminal = getTerminalInstance(sessionId);
      const screen = terminal?.element?.querySelector(".xterm-screen");
      if (!terminal || !screen) return;
      event.preventDefault();
      event.stopPropagation();
      void findNearbyLink(sessionId).then((near) => {
        if (!gone) offer(terminal, screen, near);
      });
    };
    let gone = false;
    const offer = (terminal: Terminal, screen: Element, near: NearbyLink | undefined): void => {
      const { left, top, width, height } = screen.getBoundingClientRect();
      const { cols, rows, buffer } = terminal;
      const row = near?.row ?? buffer.active.cursorY;
      const column = near?.column ?? buffer.active.cursorX;
      setMenu({
        x: left + (column * width) / cols,
        y: top + ((row + 1) * height) / rows,
        selection: getTerminalSelectionForCopy(sessionId),
        link: near?.link,
        command: blockForMenu(sessionId) ?? undefined,
        about: near?.about ?? [],
      });
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      gone = true;
      window.removeEventListener("keydown", onKey, true);
    };
  }, [inUse, nativeMetal, sessionId]);

  useEffect(() => {
    const container = containerRef.current;
    const overlay = overlayRef.current;
    if (!container) return;

    if (isNativeMetalSession(sessionId)) {
      const topInset = () => topInsetRef.current;
      attachNativeMetalSession(
        sessionId,
        container,
        visibleRef.current,
        topInset(),
      );
      let fitRaf: number | undefined;
      const syncFrame = () => {
        if (fitRaf !== undefined) window.cancelAnimationFrame(fitRaf);
        fitRaf = window.requestAnimationFrame(() => {
          fitRaf = undefined;
          syncNativeMetalFrame(
            sessionId,
            container,
            visibleRef.current,
            topInset(),
          );
        });
      };
      const observer = new ResizeObserver(syncFrame);
      observer.observe(container);
      window.addEventListener("resize", syncFrame);
      return () => {
        observer.disconnect();
        window.removeEventListener("resize", syncFrame);
        if (fitRaf !== undefined) window.cancelAnimationFrame(fitRaf);
        hideNativeMetalSession(sessionId);
      };
    }

    attachTerminal(sessionId, container);
    let fitRaf: number | undefined;
    const observer = new ResizeObserver(() => {
      if (!visibleRef.current) return;
      // In the frame that is about to be drawn. The terminal gets its rows in
      // the next one, and the two have to look the same.
      placeTerminalRows(sessionId);
      if (fitRaf !== undefined) window.cancelAnimationFrame(fitRaf);
      fitRaf = window.requestAnimationFrame(() => {
        fitRaf = undefined;
        fitTerminal(sessionId);
        const terminal = getTerminalInstance(sessionId);
        if (terminal) drawRowsNow(terminal);
        syncBlockOverlayNow(sessionId);
      });
    });
    observer.observe(container);

    const terminal = getTerminalInstance(sessionId);
    if (terminal && overlay) {
      setBlockOverlayHost(sessionId, overlay, terminal);
    }

    return () => {
      observer.disconnect();
      if (fitRaf !== undefined) window.cancelAnimationFrame(fitRaf);
      setBlockOverlayHost(sessionId, null, null);
    };
  }, [sessionId]);

  // xterm draws nothing while nobody sees it, and begins again a frame after it
  // can be seen: that frame would have the rows of before, where they stood.
  useLayoutEffect(() => {
    const terminal = visible ? getTerminalInstance(sessionId) : undefined;
    if (!terminal || isNativeMetalSession(sessionId)) return;
    drawRowsNow(terminal, true);
    syncBlockOverlayNow(sessionId);
  }, [visible, sessionId]);

  // The pane may have gone, or changed again, before the page is laid out.
  // Then the frame asked for here must not come any more: a pane that has left
  // the page measures nothing, and its terminal may be on show in another one.
  useEffect(() => {
    if (isNativeMetalSession(sessionId)) {
      const container = containerRef.current;
      const frame = window.requestAnimationFrame(() => {
        syncNativeMetalFrame(sessionId, container, visible, topInsetPx);
        if (visible && active && !findOpen) {
          focusTerminal(sessionId);
        }
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (!visible) return;
    const overlay = overlayRef.current;
    const terminal = getTerminalInstance(sessionId);
    if (terminal && overlay) {
      setBlockOverlayHost(sessionId, overlay, terminal);
      scheduleBlockOverlaySync(sessionId);
    }
    const frame = window.requestAnimationFrame(() => {
      fitTerminal(sessionId);
      try {
        terminal?.refresh(0, (terminal.rows || 1) - 1);
      } catch {
        // ignore
      }
      scheduleBlockOverlaySync(sessionId);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [visible, active, findOpen, topInsetPx, sessionId]);

  async function pasteFromClipboard(): Promise<void> {
    const text = await readClipboardText();
    if (text) onPaste?.(text);
  }

  async function pasteFromMiddleClick(): Promise<void> {
    const text = await readClipboardText();
    if (text) await pasteText(sessionId, text, { source: "middleClick" });
  }

  const parked = !visible && !nativeMetal;

  const surface = (
    <div
      ref={surfaceRef}
      className={cn(
        "relative min-h-0",
        pane ? "size-full" : cn("absolute inset-0", visible ? "z-10 block" : "-z-10"),
        // The native view is placed by measuring what is in here.
        !visible && (nativeMetal ? "pointer-events-none opacity-0" : PARKED_CLASS),
      )}
      {...{ [PARKED_ATTR]: parked ? "" : undefined }}
      data-terminal-surface
      data-session-id={sessionId}
      data-terminal-engine={nativeMetal ? "native-metal" : "xterm"}
      style={{
        boxShadow:
          chrome === "session" ? undefined : `inset 0 3px 0 0 ${color}`,
        backgroundColor: "var(--terminal-bg, #0d0d0d)",
      }}
      onPasteCapture={(event) => {
        // Intercept native WKWebView paste on xterm's helper textarea so it
        // routes through our single debounced pasteTerminalText path instead
        // of double-pasting alongside macOS Edit → Paste.
        const target = event.target as HTMLElement | null;
        if (target && !target.closest(".xterm")) return;
        const text = event.clipboardData?.getData("text/plain");
        if (text) {
          event.preventDefault();
          event.stopPropagation();
          onPaste?.(text);
        }
      }}
      onMouseDown={(event) => {
        middlePressed.current = event.button === 1 && onTerminalText(event.target);
      }}
      onMouseUp={(event) => {
        if (event.button !== 1) return;
        const pressedHere = middlePressed.current;
        middlePressed.current = false;
        if (!pressedHere || !onTerminalText(event.target)) return;
        if (!middleClickPastes(sessionId)) return;
        event.preventDefault();
        void pasteFromMiddleClick().catch(() => undefined);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenu({
          x: event.clientX,
          y: event.clientY,
          selection: getTerminalSelectionForCopy(sessionId),
          link: getHoveredLink(sessionId),
          command: blockForMenu(sessionId, event.clientY) ?? undefined,
        });
      }}
    >
      {/* Padding lives on .xterm (styles.css), NOT here: FitAddon reads this
          div's border-box height but only subtracts the xterm element's own
          padding — padding here made it propose rows that overflow the box
          (clipped bottom status row + phantom viewport scrollbar). */}
      <div
        ref={containerRef}
        role="group"
        aria-label={label ? `Terminal, ${label}` : "Terminal"}
        className="size-full overflow-hidden"
      />
      {/* Unpadded: overlay math uses live cell metrics against this root.
          overflow visible so a waiting banner below the last row can paint
          into the prompt strip instead of being clipped to a hairline. */}
      <div
        ref={overlayRef}
        className="tethra-block-overlay-root pointer-events-none absolute inset-0 overflow-visible"
      />

      <TerminalFindBar
        sessionId={sessionId}
        open={findOpen}
        onClose={() => onFindClose?.()}
        onOpen={onFindOpen}
      />

      {/* The native view covers the page, so on a Metal session a notice is
          seen only where the view leaves room for it. */}
      {(!nativeMetal || faultShown) && (
        <TerminalNotices
          sessionId={sessionId}
          label={label}
          visible={visible}
          findOpen={findOpen}
        />
      )}

      <DropHint sessionId={sessionId} />

      {menu && (
        <TerminalMenu
          x={menu.x}
          y={menu.y}
          groups={terminalMenuGroups({
            ...(menu.link && linkActions(menu.link, sessionId)),
            linkShortcut: nativeMetal ? undefined : linkKeyLabel(),
            selection: menu.selection,
            copy: () => void copyTerminalSelection(sessionId, menu.selection),
            paste: () => void pasteFromClipboard(),
            selectAll: nativeMetal ? undefined : () => selectAllInTerminal(sessionId),
            assist: onAssist && (() => onAssist(menu.selection || undefined)),
            clear: () => clearTerminal(sessionId),
            find: onFindOpen,
            splitRight: onSplitRight,
            splitDown: onSplitDown,
            close: onClose,
            command: menu.command && commandEntries(sessionId, menu.command),
          })}
          about={menu.about}
          keyboard={menu.about !== undefined}
          onDismiss={() => setMenu(null)}
        />
      )}
    </div>
  );

  return (
    <>
      {surface}
      {/* Dialogs of the app's own, above everything: both engines ask here.
          They stand beside the surface because React hands every event in a
          dialog to the elements that hold it. Inside, a right-click on the
          text of the question opened the terminal's menu over it. */}
      <PasteConfirmDialog sessionId={sessionId} visible={visible} active={active} />
      <LinkConfirmDialog sessionId={sessionId} visible={visible} active={active} />
    </>
  );
}
