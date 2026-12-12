// The table of Option chords in optionKeyVectors.json, with types. Whatever
// turns a key into bytes is tested against it, so that the terminal, the
// command editor and the native view answer an Option chord alike.
import type { OptionKeyPref, OptionSide } from "../optionKey";
import table from "./optionKeyVectors.json";

export interface OptionChord {
  name: string;
  /** The fields of the web event. */
  key: string;
  code: string;
  keyCode: number;
  shift: boolean;
  ctrl: boolean;
  /** What is sent while the Option key that is held is Meta. */
  meta: string;
  /** Sent as `meta` says whatever the setting. */
  always?: boolean;
  /** What is sent while it is not Meta, where macOS types no character. */
  compose?: string;
  /** What the terminal sends, where that is something else. */
  xterm?: string;
}

export const OPTION_CHORDS: readonly OptionChord[] = table.chords;

export const OPTION_SETTINGS = Object.keys(table.sides) as OptionKeyPref[];

/** Whether the Option key on that side is Meta under that setting. */
export function isMeta(setting: OptionKeyPref, side: OptionSide): boolean {
  return table.sides[setting][side] === "meta";
}

/** The chord as the event of a key press. An accent has begun before the page is told of its key. */
export function chordEvent(chord: OptionChord) {
  return {
    isComposing: chord.key === "Dead",
    key: chord.key,
    code: chord.code,
    keyCode: chord.keyCode,
    altKey: true,
    shiftKey: chord.shift,
    ctrlKey: chord.ctrl,
    metaKey: false,
  };
}
