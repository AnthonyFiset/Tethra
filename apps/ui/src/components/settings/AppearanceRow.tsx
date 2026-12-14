// Light, dark, or as macOS has it. The terminal's theme goes along: each side
// has its own, which the rows below choose.
import { Monitor, Moon, Sun } from "lucide-react";
import { useRef, useSyncExternalStore } from "react";

import { cn } from "../../lib/cn";
import { PREFS, usePref } from "../../lib/prefs";
import {
  appearanceMode,
  currentTheme,
  onAppearanceChange,
  setAppearanceMode,
  type AppearanceMode,
} from "../../terminal/theme";
import { PrefRow } from "./rows";

const MODES: ReadonlyArray<{ mode: AppearanceMode; label: string; icon: React.ReactNode }> = [
  { mode: "light", label: "Light", icon: <Sun aria-hidden size={14} /> },
  { mode: "dark", label: "Dark", icon: <Moon aria-hidden size={14} /> },
  { mode: "system", label: "Match system", icon: <Monitor aria-hidden size={14} /> },
];

const systemName = () => (/mac/i.test(navigator.platform) ? "macOS" : "the system");

/** The mode in use, and the side it is on at the moment; follows every change. */
export function useAppearance(): { mode: AppearanceMode; side: "light" | "dark" } {
  usePref("followSystemTheme");
  const side = useSyncExternalStore(
    onAppearanceChange,
    () => currentTheme().def.appearance,
    () => currentTheme().def.appearance,
  );
  return { mode: appearanceMode(), side };
}

export function AppearanceRow(): React.JSX.Element {
  const { mode, side } = useAppearance();
  const standard: AppearanceMode = PREFS.followSystemTheme.def ? "system" : "dark";
  const group = useRef<HTMLDivElement>(null);

  function move(event: React.KeyboardEvent): void {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const at = MODES.findIndex((each) => each.mode === mode);
    const next = (at + step + MODES.length) % MODES.length;
    setAppearanceMode(MODES[next].mode);
    group.current?.querySelectorAll<HTMLElement>("[role=radio]")[next]?.focus();
  }

  return (
    <PrefRow
      row="appearance.mode"
      title="Appearance"
      detail={
        mode === "system"
          ? `Changes with ${systemName()}. It is ${side} now.`
          : "The whole window, the terminal included."
      }
      // The shipped theme is dark and the system is not followed.
      defaultLabel={PREFS.followSystemTheme.def ? "Match system" : "Dark"}
      atDefault={mode === standard}
      onReset={() => setAppearanceMode(standard)}
    >
      <div
        ref={group}
        role="radiogroup"
        aria-label="Appearance"
        onKeyDown={move}
        className="flex flex-wrap gap-0.5 rounded-lg border border-line bg-base p-0.5"
      >
        {MODES.map((each) => {
          const on = each.mode === mode;
          return (
            <button
              key={each.mode}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => setAppearanceMode(each.mode)}
              className={cn(
                "flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-ui transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/50",
                on
                  ? "border-line-strong bg-elevated text-fg"
                  : "border-transparent text-fg-muted hover:bg-hover active:bg-active hover:text-fg",
              )}
            >
              {/* The three words fit on one line of a narrow window; the icons do not. */}
              <span className="shrink-0 max-[400px]:hidden">{each.icon}</span>
              {each.label}
            </button>
          );
        })}
      </div>
    </PrefRow>
  );
}
