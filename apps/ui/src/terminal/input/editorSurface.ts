// The text field of the prompt box.
//
// The field shows the shell's line and nothing is edited in it. Keys are read
// off their key-down, so the field never gets to act on them. What is left are
// the ways text reaches a field without a key of its own: an input method,
// a dead key, the emoji picker, dictation, the accent menu and a drop. This
// class turns each of them into one call to its host, at the moment the text
// is final, and puts the shell's line back into the field. A click becomes a
// call as well: the caret is the shell's cursor, and goes where that goes.
//
// While something is being composed the field belongs to the input method.
// Writing to it then would end the composition, and the letters typed for it
// are not text yet. So the field is left alone until the composition is over,
// and nobody else may write to it: it must not have a `value` from React.

import type { LayerText } from "./caretLayer";
import { editBetween, type LineEdit } from "./lineText";

/** What the text field reports. */
export interface SurfaceHost {
  /** `text` was entered where the caret is. `dropped`: it was dragged here. */
  insert(text: string, dropped: boolean): void;
  /**
   * A part of the line gives way to other text. `chosen` when the user had
   * selected that part; otherwise the system corrects what it entered before.
   */
  replace(edit: LineEdit, chosen: boolean): void;
  /** Backspace, without a key the box could have seen. */
  erase(): void;
  /** Text was pasted. */
  paste(text: string): void;
  undo(): void;
  redo(): void;
  /** The caret is wanted at `offset` in the line. */
  place(offset: number): void;
  /**
   * Whether text may go to the shell now. Text that may not is dropped.
   * `leaving`: the field is losing the keyboard, and the text was not accepted.
   */
  accepts(leaving: boolean): boolean;
}

/** The part of a textarea this class uses. */
export type SurfaceArea = Pick<
  HTMLTextAreaElement,
  | "value"
  | "selectionStart"
  | "selectionEnd"
  | "setSelectionRange"
  | "addEventListener"
  | "removeEventListener"
  | "ownerDocument"
>;

/** What is drawn over the field. See CaretLayer. */
export interface SurfaceLayer {
  draw(shown: LayerText): void;
  selecting(on: boolean): void;
}

/** The key code of a key that an input method has had. */
const TAKEN = 229;

export class EditorSurface {
  /** The shell's line, the caret in it, and what the shell suggests behind it. */
  private text = "";
  private caret = 0;
  private suggestion = "";
  private command = false;
  private found: readonly [number, number] | null = null;
  private unknown: readonly number[] = [];
  private active = false;
  /** What the composition takes the place of. */
  private replaced = { start: 0, end: 0 };
  /** The line it began in. The shell can change that meanwhile. */
  private begunIn = "";
  /** A composition has ended and no key was pressed since. */
  private ended = false;
  private pointerDown = false;
  private readonly off: (() => void)[] = [];

  constructor(
    private readonly area: SurfaceArea,
    private readonly host: SurfaceHost,
    /** Called when a composition begins and when it is over. */
    private readonly onComposing: (composing: boolean) => void = () => undefined,
    private readonly layer?: SurfaceLayer,
  ) {
    this.listen("compositionstart", () => this.begin());
    this.listen("compositionend", (event) => this.finish(event.data));
    this.listen("beforeinput", (event) => this.beforeInput(event as InputEvent));
    this.listen("input", () => this.changed());
    this.listen("keyup", () => {
      this.ended = false;
    });
    // The field's text is the shell's: none of it can be dragged out of it.
    this.listen("dragstart", (event) => event.preventDefault());
    this.listen("mousedown", () => {
      this.pointerDown = true;
    });
    this.listen("click", () => this.clicked());
    this.listen("focus", () => this.paint());
    const up = () => {
      this.pointerDown = false;
    };
    const selected = () => this.layer?.selecting(this.selection !== null);
    const page = area.ownerDocument;
    page.addEventListener("mouseup", up, true);
    page.addEventListener("selectionchange", selected);
    this.off.push(() => {
      page.removeEventListener("mouseup", up, true);
      page.removeEventListener("selectionchange", selected);
    });
  }

  dispose(): void {
    for (const off of this.off) off();
    this.off.length = 0;
  }

  /** Something is being composed: the field's text is not the shell's line. */
  get composing(): boolean {
    return this.active;
  }

  /** The selected part of the line. Null when nothing is selected. */
  get selection(): { start: number; end: number } | null {
    if (this.active || this.area.value !== this.text) return null;
    const { selectionStart: start, selectionEnd: end } = this.area;
    return end > start ? { start, end } : null;
  }

  /** The field has the keyboard. */
  get focused(): boolean {
    const { activeElement } = this.area.ownerDocument;
    return activeElement !== null && Object.is(activeElement, this.area);
  }

  /** Gives up the selection, if there is one. The caret goes back to its place. */
  deselect(): void {
    if (!this.selection) return;
    this.area.setSelectionRange(this.caret, this.caret);
    this.layer?.selecting(false);
  }

  /**
   * Whether the key-down belongs to a composition that is already over: the
   * key that accepted the text, or dropped it. WebKit reports the end first.
   * Ask once for every key-down.
   */
  endedBy(event: Pick<KeyboardEvent, "keyCode">): boolean {
    const { ended } = this;
    this.ended = false;
    return ended && event.keyCode === TAKEN;
  }

  /**
   * Shows `text` with the caret at `caret`, once nothing is being composed.
   * `command`: it is a command line, and its parts are told apart. `found`: the
   * part of it that a search has found. `unknown`: where the commands begin that
   * the shell does not know.
   */
  render(
    text: string,
    caret: number,
    suggestion = "",
    command = false,
    found: readonly [number, number] | null = null,
    unknown: readonly number[] = [],
  ): void {
    this.text = text;
    this.caret = caret;
    this.suggestion = suggestion;
    this.command = command;
    this.found = found;
    this.unknown = unknown;
    this.paint();
  }

  /** Gives up what is being composed. No text comes of it. */
  discard(): void {
    if (!this.active) return;
    this.setActive(false);
    this.paint();
  }

  private paint(): void {
    if (this.active) return;
    const { area, caret: at } = this;
    const focused = this.focused;
    const { text, suggestion, command, found, unknown } = this;
    this.layer?.draw({ text, caret: at, suggestion, command, found, unknown });
    if (area.value !== this.text) {
      area.value = this.text;
      if (focused) area.setSelectionRange(at, at);
      this.layer?.selecting(false);
      return;
    }
    // A selection stays, and so does one the user is about to make. In a field
    // without focus, setting the caret would take the page's own selection.
    if (!focused || this.pointerDown || area.selectionStart !== area.selectionEnd) return;
    if (area.selectionStart !== at) area.setSelectionRange(at, at);
  }

  /** The pointer has put the field's caret somewhere, or has selected something. */
  private clicked(): void {
    const { selectionStart: start, selectionEnd: end } = this.area;
    if (this.active || start !== end || this.area.value !== this.text) return;
    if (start !== this.caret) this.host.place(start);
    this.paint();
  }

  private begin(): void {
    const { selectionStart: start, selectionEnd: end } = this.area;
    this.replaced = { start, end };
    this.begunIn = this.text;
    this.setActive(true);
    this.layer?.draw({ text: this.area.value, caret: null, suggestion: "" });
  }

  private finish(data: string): void {
    // One that was given up before has nothing to add.
    if (!this.active) return;
    // A field that loses the keyboard keeps what was composed. WebKit does not
    // name that text: it stands in the field and nowhere else.
    const text = data || this.composed();
    this.setActive(false);
    this.ended = true;
    if (text !== "" && this.host.accepts(data === "")) {
      // What was selected is another text now, or nowhere.
      if (this.begunIn === this.text) this.enter(this.replaced, text, true);
      else this.host.insert(text, false);
    }
    this.paint();
  }

  /** What stands in the place that the composition took. */
  private composed(): string {
    const { value } = this.area;
    const front = this.begunIn.slice(0, this.replaced.start);
    const back = this.begunIn.slice(this.replaced.end);
    if (value.length <= front.length + back.length) return "";
    if (!value.startsWith(front) || !value.endsWith(back)) return "";
    return value.slice(front.length, value.length - back.length);
  }

  private setActive(active: boolean): void {
    this.active = active;
    this.onComposing(active);
  }

  private beforeInput(event: InputEvent): void {
    if (this.active) return;
    const { inputType: type } = event;
    event.preventDefault();
    if (this.host.accepts(false)) this.act(type, event);
    this.paint();
  }

  private act(type: string, event: InputEvent): void {
    // The pieces of a composition. Their text came, or comes, with its end.
    if (type.includes("Composition")) return;
    const range = { start: this.area.selectionStart, end: this.area.selectionEnd };
    const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
    if (type.startsWith("insertFromPaste")) {
      if (text !== "") this.host.paste(text);
    } else if (type === "insertFromDrop" || type === "insertFromYank") {
      // The shell has one caret, and it is not where the pointer is.
      if (text !== "") this.host.insert(text, true);
    } else if (type === "insertLineBreak" || type === "insertParagraph") {
      // Only Enter itself runs a line.
    } else if (type.startsWith("insert")) {
      const correction = type === "insertReplacementText";
      if (text !== "") this.enter(range, text, !correction);
      // The system selected what it wanted to correct. Nobody chose that, and
      // the next key must not take its place.
      if (correction) this.deselect();
    } else if (type === "historyUndo") {
      this.host.undo();
    } else if (type === "historyRedo") {
      this.host.redo();
    } else if (type.startsWith("delete") && type !== "deleteByDrag") {
      if (range.end > range.start) this.host.replace({ ...range, text: "" }, true);
      else if (type === "deleteContentBackward") this.host.erase();
    }
  }

  private enter(range: { start: number; end: number }, text: string, chosen: boolean): void {
    if (range.start === range.end) this.host.insert(text, false);
    else this.host.replace({ ...range, text }, chosen);
  }

  /** The field was changed in a way that could not be prevented. */
  private changed(): void {
    if (this.active) {
      // The box is as high as what is being composed needs.
      this.layer?.draw({ text: this.area.value, caret: null, suggestion: "" });
      return;
    }
    const edit = editBetween(this.text, this.area.value);
    if (!edit) return;
    if (this.host.accepts(false)) this.enter(edit, edit.text, false);
    this.paint();
  }

  private listen<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
  ): void {
    this.area.addEventListener(type, listener as EventListener);
    this.off.push(() => this.area.removeEventListener(type, listener as EventListener));
  }
}
