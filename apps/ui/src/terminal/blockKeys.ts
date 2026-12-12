/**
 * The block overlay's buttons and the keyboard.
 *
 * The overlay is drawn anew whenever the screen changes, and the prompt box
 * takes every key that is pressed outside a text field. Either would make a
 * focused button useless: the next byte of output would take the focus from
 * it, and Enter would go to the shell instead of pressing it. So a button has
 * a name (`data-button`) by which it is found again after it was drawn anew,
 * and Enter and Space press it here, before anything else sees the key.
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

/** The key that pressed a button, until another one goes down. */
let pressedWith: string | null = null;

/**
 * Listens on the window, before the prompt box does. Enter and Space press a
 * focused button. Every other key goes on as before, so typing still reaches
 * the prompt whatever has the focus.
 *
 * A key that is held presses once. By the time it repeats the button may have
 * opened its menu or put a command at the prompt and the focus there, and the
 * repeated Enter would choose a menu item or run the command.
 */
export function pressFocusedButton(event: KeyboardEvent): void {
  if (event.repeat && event.code === pressedWith) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  pressedWith = null;
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as Partial<Element> | null;
  const button = target?.closest?.<HTMLElement>("button[data-button]");
  if (!button) return;
  // Handled: the prompt box leaves alone what is marked so.
  event.preventDefault();
  pressedWith = event.code;
  button.click();
}
