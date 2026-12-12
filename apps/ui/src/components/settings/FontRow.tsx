import { useMemo } from "react";

import { DEFAULTS, setPref, usePref } from "../../lib/prefs";
import { documentMeasure } from "../../terminal/font/installed";
import { fontChoices } from "./fonts";
import { PrefRow, SELECT } from "./rows";

/** The font of the terminal. Open terminals follow the preference by themselves. */
export function FontRow(): React.JSX.Element {
  const family = usePref("fontFamily");
  const choices = useMemo(() => fontChoices(family, documentMeasure()), [family]);
  return (
    <PrefRow
      row="terminal.font"
      title="Font family"
      detail="JetBrains Mono comes with the app. The others are the ones this machine has."
      defaultLabel="JetBrains Mono"
      onReset={() => setPref("fontFamily", DEFAULTS.fontFamily)}
    >
      <select
        aria-label="Font family"
        className={SELECT}
        value={family}
        onChange={(event) => setPref("fontFamily", event.target.value)}
      >
        {choices.map((choice) => (
          <option key={choice.family} value={choice.family}>
            {choice.label}
          </option>
        ))}
      </select>
    </PrefRow>
  );
}
