/**
 * The block overlay's buttons and the keyboard.
 *
 * The overlay is drawn anew whenever the screen changes, and the prompt box
 * takes every key that is pressed outside a text field. Either would make a
 * focused button useless: the next byte of output would take the focus from
 * it, and Enter would go to the shell instead of pressing it. So a button has
 * a name (`data-button`) by which it is found again after it was drawn anew,
 * and it keeps the keys that operate it.
 */

/** The name of the button under `root` that has the focus, if one has it. */
export function focusedButton(root: HTMLElement): string | undefined {
  const active = document.activeElement as HTMLElement | null;
  return active && root.contains(active) ? active.dataset.button : undefined;
}

/** Puts the focus on the button of that name, when it is still there. */
export function focusButton(root: HTMLElement, name: string): void {
  for (const button of root.querySelectorAll<HTMLElement>("[data-button]")) {
    if (button.dataset.button !== name) continue;
    button.focus({ preventScroll: true });
    return;
  }
}

/**
 * Listens on the window, before the prompt box does: Enter and Space press a
 * focused button and Tab leaves it. Every other key goes on as before, so
 * typing still reaches the prompt whatever has the focus.
 */
export function keepButtonKeys(event: KeyboardEvent): void {
  if (event.key !== "Enter" && event.key !== " " && event.key !== "Tab") return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as Partial<Element> | null;
  // Only the others' listeners are skipped: the browser still does what the
  // key does to a button.
  if (target?.closest?.("button[data-button]")) event.stopImmediatePropagation();
}
