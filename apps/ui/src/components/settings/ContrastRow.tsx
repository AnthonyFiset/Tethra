// How far the colors of text in the terminal are moved so that it can be read.
import { usePref, type ContrastPref } from "../../lib/prefs";
import { ChoiceRow } from "./rows";

const DETAIL: Record<ContrastPref, string> = {
  named:
    "Keeps the 16 standard colors readable as text on this theme. Colors a program picks itself are left alone.",
  all: "Moves every color until text stands out clearly (4.5:1, dim text 3:1). Some programs will look different.",
  off: "Shows every color exactly as the theme or the program defines it.",
};

export function ContrastRow(): React.JSX.Element {
  return (
    <ChoiceRow
      row="appearance.contrast"
      title="Text contrast"
      detail={DETAIL[usePref("contrast")]}
      pref="contrast"
      labels={{ named: "Standard colors", all: "Every color", off: "Off" }}
    />
  );
}
