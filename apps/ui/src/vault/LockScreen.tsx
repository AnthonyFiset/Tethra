import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * What lies over the app while the vault is locked.
 *
 * The app stays mounted below it, because the shells of this computer live on
 * behind a locked vault. Nothing of it may be seen or reached, so this is a
 * modal dialog of the browser's own: it is painted above the whole page,
 * whatever a `z-index` there says, and nothing else on the page takes focus, a
 * click or a key. That includes a dialog or a menu that was open when the
 * vault locked by itself. A cover that is only drawn on top would leave Tab
 * free to walk into a hidden terminal.
 *
 * It sits beside the app in the page, not in it. An open dialog hides the app
 * from screen readers, and turns clicks off for everything but itself.
 *
 * A key press still reaches the listeners of the window, and a menu command
 * never was a key press. Those ask `worksWhileLocked`.
 */
export function LockScreen({ children }: { children: ReactNode }): React.JSX.Element {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    // A field could not take focus before there was anything to see.
    dialog.querySelector<HTMLElement>("input")?.focus();
  }, []);

  return createPortal(
    <dialog
      ref={ref}
      aria-label="Vault locked"
      data-lock-screen
      // Escape closes a dialog. This one ends when the vault opens.
      onCancel={(event) => event.preventDefault()}
      onClose={(event) => event.currentTarget.showModal()}
      className="pointer-events-auto m-0 size-full max-h-none max-w-none border-0 bg-base p-0 text-fg outline-none"
    >
      {children}
    </dialog>,
    document.body,
  );
}
