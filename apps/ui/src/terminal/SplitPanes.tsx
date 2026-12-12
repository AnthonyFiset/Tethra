import { useCallback, useRef } from "react";
import { cn } from "../lib/cn";
import { type LayoutNode, type SplitOrientation } from "./layout";

interface SplitPanesProps {
  layout: LayoutNode;
  focusedId?: string;
  zoomedId?: string;
  narrow: boolean;
  onFocus: (sessionId: string) => void;
  /**
   * The bar of one split is being dragged. Only its ratio is reported: a pane
   * may come or go while the pointer is down.
   */
  onRatioChange: (splitId: string, ratio: number) => void;
  renderPane: (sessionId: string, focused: boolean) => React.ReactNode;
}

/** Draws a layout tree. Its leaves are whatever ids the caller put there. */
export function SplitPanes({
  layout,
  focusedId,
  zoomedId,
  narrow,
  onFocus,
  onRatioChange,
  renderPane,
}: SplitPanesProps): React.JSX.Element {
  // Below 768px or zoomed: only the focused / zoomed leaf.
  if (narrow || zoomedId) {
    const sessionId =
      zoomedId ??
      focusedId ??
      (layout.type === "leaf" ? layout.sessionId : firstLeaf(layout));
    // Marked with no line to show too: in a narrow window zooming changes
    // nothing else about this element, so nothing would be measured again.
    return (
      <div className="relative size-full min-h-0 min-w-0" data-split-pane="">
        {renderPane(sessionId, true)}
        {/* A zoomed pane keeps its cue: the other panes are still there. */}
        {zoomedId && <PaneFocusCue focused />}
      </div>
    );
  }

  return (
    <PaneNode
      node={layout}
      root={layout}
      focusedId={focusedId}
      onFocus={onFocus}
      onRatioChange={onRatioChange}
      renderPane={renderPane}
    />
  );
}

/** The line's colour: the terminal theme's own where it sets one, else the accent. */
const FOCUS_RING = "var(--term-focus-ring, var(--color-accent))";

/**
 * The veil a terminal theme sets, or a thin wash of the terminal's own
 * background: text recedes and nothing changes hue.
 */
const INACTIVE_VEIL =
  "var(--term-pane-inactive-veil, color-mix(in srgb, var(--terminal-bg) 6%, transparent))";

/**
 * Shows which pane of a split takes the keys: a one-pixel line around the
 * focused pane and a faint veil over the others.
 *
 * It is its own layer above the pane. A line drawn on the pane's own box sits
 * under the terminal, which is opaque, and is never seen. z-10 clears the
 * terminal's own layers, command-block chrome included, and stays under what
 * floats above a pane: the find bar, notices, menus. It takes no pointer
 * events, so clicking, selecting and scrolling reach the pane.
 *
 * The pane it sits in carries `data-split-pane`: a surface that is drawn over
 * the page rather than in it (a native view) has to leave that element's
 * outermost pixel uncovered for the line to show.
 *
 * (The comments here say "line": the usual word for it is also a Tailwind
 * class name, and Tailwind reads comments when it collects the classes to
 * ship.)
 */
function PaneFocusCue({ focused }: { focused: boolean }): React.JSX.Element {
  return (
    <div
      aria-hidden
      data-pane-cue={focused ? "focused" : "inactive"}
      className="pointer-events-none absolute inset-0 z-10"
      style={
        focused
          ? { boxShadow: `inset 0 0 0 1px ${FOCUS_RING}` }
          : { backgroundColor: INACTIVE_VEIL }
      }
    />
  );
}

function PaneNode({
  node,
  root,
  focusedId,
  onFocus,
  onRatioChange,
  renderPane,
}: {
  node: LayoutNode;
  root: LayoutNode;
  focusedId?: string;
  onFocus: (sessionId: string) => void;
  onRatioChange: (splitId: string, ratio: number) => void;
  renderPane: (sessionId: string, focused: boolean) => React.ReactNode;
}): React.JSX.Element {
  if (node.type === "leaf") {
    const focused = node.sessionId === focusedId;
    // One pane alone needs no telling apart.
    const inSplit = root.type === "split";
    return (
      <div
        className="relative size-full min-h-0 min-w-0 overflow-hidden"
        data-split-pane={inSplit ? "" : undefined}
        onMouseDown={() => onFocus(node.sessionId)}
      >
        {renderPane(node.sessionId, focused)}
        {inSplit && <PaneFocusCue focused={focused} />}
      </div>
    );
  }

  const horizontal = node.orientation === "horizontal";
  return (
    <div
      className={cn(
        "flex size-full min-h-0 min-w-0",
        horizontal ? "flex-row" : "flex-col",
      )}
    >
      <div
        className="min-h-0 min-w-0"
        style={{
          flexBasis: `${node.ratio * 100}%`,
          flexGrow: 0,
          flexShrink: 0,
        }}
      >
        <PaneNode
          node={node.first}
          root={root}
          focusedId={focusedId}
          onFocus={onFocus}
          onRatioChange={onRatioChange}
          renderPane={renderPane}
        />
      </div>
      <SplitSash
        orientation={node.orientation}
        onDrag={(ratio) => onRatioChange(node.id, ratio)}
        startRatio={node.ratio}
      />
      <div className="min-h-0 min-w-0 flex-1">
        <PaneNode
          node={node.second}
          root={root}
          focusedId={focusedId}
          onFocus={onFocus}
          onRatioChange={onRatioChange}
          renderPane={renderPane}
        />
      </div>
    </div>
  );
}

function SplitSash({
  orientation,
  onDrag,
  startRatio,
}: {
  orientation: SplitOrientation;
  onDrag: (ratio: number) => void;
  startRatio: number;
}): React.JSX.Element {
  const dragging = useRef(false);
  const ratioRef = useRef(startRatio);
  ratioRef.current = startRatio;

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const sash = event.currentTarget;
      const parent = sash.parentElement;
      if (!parent) return;
      dragging.current = true;
      sash.setPointerCapture(event.pointerId);
      const horizontal = orientation === "horizontal";
      const rect = parent.getBoundingClientRect();

      const move = (clientX: number, clientY: number) => {
        const ratio = horizontal
          ? (clientX - rect.left) / rect.width
          : (clientY - rect.top) / rect.height;
        onDrag(ratio);
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (!dragging.current) return;
        move(ev.clientX, ev.clientY);
      };
      const onPointerUp = (ev: PointerEvent) => {
        dragging.current = false;
        sash.releasePointerCapture(ev.pointerId);
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
      };
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
    },
    [onDrag, orientation],
  );

  const horizontal = orientation === "horizontal";
  return (
    <div
      role="separator"
      aria-orientation={horizontal ? "vertical" : "horizontal"}
      onPointerDown={onPointerDown}
      className={cn(
        "shrink-0 bg-line transition-colors hover:bg-accent/50",
        horizontal
          ? "w-1 cursor-col-resize hover:w-1.5"
          : "h-1 cursor-row-resize hover:h-1.5",
      )}
    />
  );
}

function firstLeaf(node: LayoutNode): string {
  if (node.type === "leaf") return node.sessionId;
  return firstLeaf(node.first);
}
