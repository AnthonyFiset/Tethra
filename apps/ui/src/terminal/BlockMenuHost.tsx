import { useEffect, useRef, useState } from "react";
import { MoreHorizontal, Search } from "lucide-react";
import { BLOCK_ICON_BOX, BLOCK_ICONS, blockIconWidth } from "./blockIcons";
import {
  blockMenuClosed,
  copyBlocks,
  dismissBlockMenu,
  runBlockAction,
  setBlockMenuListener,
  type BlockMenuRequest,
} from "./blockMenuBridge";
import { canOpenFind, openFind } from "./blockFind";
import { blockActions, type BlockActionId } from "./blockModel";
import { chooseBlock } from "./blocks";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../components/ui/DropdownMenu";

/** The sign an action has on the block's own toolbar. */
function ActionIcon({ id }: { id: BlockActionId }): React.JSX.Element {
  return (
    <svg
      viewBox={`0 0 ${BLOCK_ICON_BOX} ${BLOCK_ICON_BOX}`}
      width={14}
      height={14}
      fill="none"
      stroke="currentColor"
      strokeWidth={blockIconWidth(id)}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={BLOCK_ICONS[id]} />
    </svg>
  );
}

/**
 * App-level Radix dropdown for block actions. Collision-aware (flip/shift)
 * so the menu never clips at the window edge.
 *
 * Stays mounted; `open` is driven by the imperative bridge so the trigger
 * exists before Radix positions the content.
 *
 * Which actions a block has, and why one cannot be used right now, comes
 * from the block model (`blockActions`). An action that cannot be used is
 * shown with its reason rather than left out, so the menu explains itself.
 */
export function BlockMenuHost(): React.JSX.Element {
  const [request, setRequest] = useState<BlockMenuRequest | null>(null);
  // Outlives the request: the menu asks for it once it has closed.
  const returnFocus = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    setBlockMenuListener((next) => {
      if (next) returnFocus.current = next.returnFocus;
      setRequest(next);
    });
    return () => setBlockMenuListener(null);
  }, []);

  const open = request != null;
  const anchorX = request?.anchorX ?? 0;
  const anchorY = request?.anchorY ?? 0;
  const block = request?.block;
  const snapshot = request?.snapshot;
  const actions = request?.several ?? (block ? blockActions(block) : null);

  function run(action: () => void): void {
    dismissBlockMenu();
    action();
  }

  function carryOut(sessionId: string, blockId: string, id: BlockActionId): void {
    if (request?.several && id !== "rerun") void copyBlocks(sessionId, request.several.ids, id);
    else void runBlockAction(sessionId, blockId, id);
  }

  /** Find is for what is chosen, so the block of the menu is chosen first. */
  function find(sessionId: string, blockId: string): void {
    if (!request?.several && !chooseBlock(sessionId, blockId)) return;
    // The find bar takes the keyboard, not what the menu was opened from.
    returnFocus.current = undefined;
    openFind(sessionId);
  }

  return (
    <DropdownMenu.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) dismissBlockMenu();
      }}
      modal={false}
    >
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-hidden
          tabIndex={-1}
          className="pointer-events-none fixed size-0 overflow-hidden opacity-0"
          style={{ left: anchorX, top: anchorY }}
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenuContent
          side="bottom"
          align={request?.align ?? "end"}
          sideOffset={4}
          collisionPadding={12}
          className="max-w-[18rem] min-w-[11rem]"
          // A press elsewhere closes the menu and puts the focus there.
          onInteractOutside={() => {
            returnFocus.current = undefined;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus.current?.();
            blockMenuClosed();
          }}
        >
          {block && snapshot && actions ? (
            <>
              {actions.items.map((action) => (
                <DropdownMenuItem
                  key={action.id}
                  icon={<ActionIcon id={action.id} />}
                  disabled={action.blocked !== null}
                  className="data-[disabled]:cursor-default data-[disabled]:text-fg-subtle"
                  onSelect={() =>
                    run(() => carryOut(snapshot.sessionId, block.id, action.id))
                  }
                >
                  <span className="flex min-w-0 flex-col">
                    <span>{action.label}</span>
                    {action.blocked ? (
                      <span className="text-micro whitespace-normal text-fg-subtle">
                        {action.blocked}
                      </span>
                    ) : null}
                  </span>
                </DropdownMenuItem>
              ))}
              {block.entry === "command" && canOpenFind(snapshot.sessionId) ? (
                <DropdownMenuItem
                  icon={<Search size={14} />}
                  onSelect={() => run(() => find(snapshot.sessionId, block.id))}
                >
                  {request?.several ? "Find in these blocks" : "Find in block"}
                </DropdownMenuItem>
              ) : null}
              {actions.note ? (
                <DropdownMenu.Label className="px-2.5 py-[7px] text-micro whitespace-normal text-fg-subtle">
                  {actions.note}
                </DropdownMenu.Label>
              ) : null}
              {snapshot.context.isAgentSession &&
              snapshot.context.onJumpToAgent ? (
                <DropdownMenuItem
                  icon={<MoreHorizontal size={14} />}
                  onSelect={() =>
                    run(() => snapshot.context.onJumpToAgent?.())
                  }
                >
                  Jump to agent
                </DropdownMenuItem>
              ) : null}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
