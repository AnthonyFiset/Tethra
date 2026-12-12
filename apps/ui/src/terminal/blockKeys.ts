/**
 * The block overlay's buttons and the keyboard.
 *
 * The prompt box takes every key that is pressed outside a text field, so Enter
 * on a focused button would go to the shell instead of pressing it. Enter and
 * Space press it here, before anything else sees the key. A button has a name
 * (`data-button`) by which it is found again when the menu it opened closes: the
 * element may have been made anew meanwhile.
 */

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
