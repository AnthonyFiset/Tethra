import * as RadixDialog from "@radix-ui/react-dialog";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";

/**
 * Whether the drawer stays open when a command of the menu bar is chosen, by
 * hand or by its keys. What the others open or change is under the drawer,
 * where it would be neither seen nor typed into. The sidebar's own command
 * opens and closes it.
 */
export function staysInDrawer(commandId: string): boolean {
  return /^(edit\.|view\.(toggle_sidebar$|text_))/.test(commandId);
}

interface RailDrawerProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}

/**
 * The sidebar of a narrow window. It lies over the content, below the title
 * bar, and takes no width from it. Escape and a click anywhere beside it close
 * it. A click on its button in the title bar counts as one: while the drawer
 * is open nothing else answers the pointer, so that click cannot open it again.
 *
 * Who opens it also says who has the keyboard once it is closed.
 */
export function RailDrawer({
  open,
  onClose,
  children,
}: RailDrawerProps): React.JSX.Element {
  return (
    <RadixDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-x-0 top-10 bottom-0 z-40 bg-shade" />
        <RadixDialog.Content
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            // On the row that stands for what is on screen. Without one, on
            // the drawer itself: a button would show its tooltip.
            event.preventDefault();
            const drawer = event.currentTarget as HTMLElement;
            (drawer.querySelector<HTMLElement>("[aria-current]") ?? drawer).focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          // This press is used up: behind the drawer it would also close the
          // assist bar or the zoomed pane.
          onEscapeKeyDown={(event) => event.stopPropagation()}
          className={cn(
            "fixed top-10 bottom-0 left-0 z-40 flex w-[min(84vw,280px)] flex-col bg-rail outline-none",
            "shadow-2xl shadow-shade transition-transform duration-150 starting:-translate-x-full",
          )}
        >
          <RadixDialog.Title className="sr-only">Sidebar</RadixDialog.Title>
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
