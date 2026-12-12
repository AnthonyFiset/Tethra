import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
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
} from "./registry";
import {
  attachNativeMetalSession,
  hideNativeMetalSession,
  isNativeMetalSession,
  syncNativeMetalFrame,
} from "./nativeMetal";
import {
  scheduleBlockOverlaySync,
  setBlockOverlayHost,
} from "./blockOverlay";
import { PasteConfirmDialog } from "./PasteConfirmDialog";
import { withholdKeyboard } from "./inject";
import { middleClickPastes, pasteText } from "./paste";
import { TerminalFindBar } from "./TerminalFindBar";
import { TerminalNotices } from "./TerminalNotices";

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
  onPaste?: (text: string) => void;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  onClose?: () => void;
  onAssist?: (selection?: string) => void;
  /** `session` omits the host-color top hairline (context bar replaces it). */
  chrome?: "default" | "session";
}

interface MenuState {
  x: number;
  y: number;
  selection: string;
}

/** Whether a mouse event landed on the terminal's own text area. */
function onTerminalText(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".xterm") !== null;
}

/**
 * Terminal surface + right-click menu.
 *
 * Plain portal menu (not Radix): WKWebView contextmenu suppress races Radix,
 * and xterm mutates the host DOM. Actions run on pointerdown so a document
 * dismiss listener cannot eat the click.
 */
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
  chrome = "default",
}: TerminalViewProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;
  const [menu, setMenu] = useState<MenuState | null>(null);
  const nativeMetal = isNativeMetalSession(sessionId);
  /** The middle button went down on the terminal's text. */
  const middlePressed = useRef(false);

  const inUse = visible && active;
  useEffect(() => (inUse ? undefined : withholdKeyboard(sessionId)), [inUse, sessionId]);

  useEffect(() => {
    const container = containerRef.current;
    const overlay = overlayRef.current;
    if (!container) return;

    if (isNativeMetalSession(sessionId)) {
      const topInset = () => (findOpenRef.current ? 44 : 0);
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
      if (fitRaf !== undefined) window.cancelAnimationFrame(fitRaf);
      fitRaf = window.requestAnimationFrame(() => {
        fitRaf = undefined;
        fitTerminal(sessionId);
        scheduleBlockOverlaySync(sessionId);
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

  useEffect(() => {
    if (isNativeMetalSession(sessionId)) {
      const container = containerRef.current;
      const topInset = findOpen ? 44 : 0;
      requestAnimationFrame(() => {
        syncNativeMetalFrame(sessionId, container, visible, topInset);
        if (visible && active && !findOpen) {
          focusTerminal(sessionId);
        }
      });
      return;
    }
    if (!visible) return;
    const overlay = overlayRef.current;
    const terminal = getTerminalInstance(sessionId);
    if (terminal && overlay) {
      setBlockOverlayHost(sessionId, overlay, terminal);
      scheduleBlockOverlaySync(sessionId);
    }
    requestAnimationFrame(() => {
      fitTerminal(sessionId);
      try {
        terminal?.refresh(0, (terminal.rows || 1) - 1);
      } catch {
        // ignore
      }
      scheduleBlockOverlaySync(sessionId);
    });
  }, [visible, active, findOpen, sessionId]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = () => setMenu(null);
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
  }, [menu]);

  async function pasteFromClipboard(): Promise<void> {
    const text = await readClipboardText();
    if (text) onPaste?.(text);
  }

  async function pasteFromMiddleClick(): Promise<void> {
    const text = await readClipboardText();
    if (text) await pasteText(sessionId, text, { source: "middleClick" });
  }

  function run(action: () => void): void {
    setMenu(null);
    // Defer so unmount doesn't cancel the paste/copy promise path.
    queueMicrotask(action);
  }

  function itemProps(action: () => void, disabled = false) {
    return {
      type: "button" as const,
      role: "menuitem" as const,
      disabled,
      // pointerdown: fires before outside-dismiss; click alone was eaten.
      onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
        if (disabled) return;
        event.preventDefault();
        event.stopPropagation();
        run(action);
      },
    };
  }

  const surface = (
    <div
      className={cn(
        "relative min-h-0",
        pane
          ? "size-full"
          : cn(
              "absolute inset-0",
              visible ? "z-10 block" : "pointer-events-none -z-10 opacity-0",
            ),
      )}
      data-terminal-surface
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
        });
      }}
    >
      {/* Padding lives on .xterm (styles.css), NOT here: FitAddon reads this
          div's border-box height but only subtracts the xterm element's own
          padding — padding here made it propose rows that overflow the box
          (clipped bottom status row + phantom viewport scrollbar). */}
      <div
        ref={containerRef}
        aria-label="SSH terminal"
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
      />

      {/* The native view covers the webview, so a strip drawn here would
          not be seen on a Metal session. */}
      {!nativeMetal && (
        <TerminalNotices
          sessionId={sessionId}
          visible={visible}
          findOpen={findOpen}
        />
      )}

      {menu &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            className="tethra-block-menu"
            style={{
              left: Math.min(menu.x, window.innerWidth - 200),
              top: Math.min(menu.y, window.innerHeight - 220),
              zIndex: 2147483001,
            }}
          >
            <button
              {...itemProps(() => {
                void copyTerminalSelection(sessionId, menu.selection);
              }, !menu.selection)}
            >
              Copy
              <span className="tethra-menu-shortcut">⌘C</span>
            </button>
            <button
              {...itemProps(() => {
                void pasteFromClipboard();
              })}
            >
              Paste
              <span className="tethra-menu-shortcut">⌘V</span>
            </button>
            {onAssist && (
              <button
                {...itemProps(() => {
                  onAssist(menu.selection || undefined);
                })}
              >
                {menu.selection ? "Send selection to Assist" : "Assist"}
              </button>
            )}
            <div className="tethra-menu-sep" />
            <button {...itemProps(() => clearTerminal(sessionId))}>
              Clear
              <span className="tethra-menu-shortcut">⇧⌘K</span>
            </button>
            {onFindOpen && (
              <button {...itemProps(onFindOpen)}>
                Find
                <span className="tethra-menu-shortcut">⌘F</span>
              </button>
            )}
            {onSplitRight && (
              <button {...itemProps(onSplitRight)}>
                Split right
                <span className="tethra-menu-shortcut">⌘\</span>
              </button>
            )}
            {onSplitDown && (
              <button {...itemProps(onSplitDown)}>
                Split down
                <span className="tethra-menu-shortcut">⇧⌘\</span>
              </button>
            )}
            {onClose && (
              <>
                <div className="tethra-menu-sep" />
                <button {...itemProps(onClose)}>
                  Close tab
                  <span className="tethra-menu-shortcut">⌘W</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );

  return (
    <>
      {surface}
      {/* A dialog of the app's own, above everything: both engines ask here.
          It stands beside the surface because React hands every event in a
          dialog to the elements that hold it. Inside, a right-click on the
          text of the question opened the terminal's menu over it. */}
      <PasteConfirmDialog sessionId={sessionId} visible={visible} active={active} />
    </>
  );
}
