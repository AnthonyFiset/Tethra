import { PREFS, setPref, usePref, type TerminalEnginePref } from "../../lib/prefs";
import { isNativeMetalAvailable } from "../../terminal/nativeMetal";
import { engineText, STANDARD_ENGINE } from "./engine";
import { PrefRow, SELECT } from "./rows";

/** Which engine draws a terminal: a choice where there is one, and always what new tabs get. */
export function EngineRow(): React.JSX.Element | null {
  const pref = usePref("terminalEngine");
  const text = engineText(pref, usePref("blocksUi"), isNativeMetalAvailable());
  if (!text) return null;
  const { options, detail, status } = text;
  return (
    <PrefRow
      row="terminal.renderer"
      title="Terminal engine"
      detail={
        <>
          {detail}
          <span className="mt-1 flex items-center gap-1.5 text-fg-muted">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-fg-subtle" />
            {status}
          </span>
        </>
      }
      defaultLabel={options && "Automatic"}
      atDefault={pref === PREFS.terminalEngine.def}
      onReset={options && (() => setPref("terminalEngine", PREFS.terminalEngine.def))}
    >
      {options ? (
        <select
          aria-label="Terminal engine"
          className={SELECT}
          value={pref}
          onChange={(event) => setPref("terminalEngine", event.target.value as TerminalEnginePref)}
        >
          {Object.entries(options).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      ) : (
        <span className="text-ui text-fg-muted">{STANDARD_ENGINE}</span>
      )}
    </PrefRow>
  );
}
