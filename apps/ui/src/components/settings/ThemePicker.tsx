// The choice of a terminal theme. Every theme is shown as a piece of terminal
// drawn in its own colors, through the same rules the terminal uses.
import { Check } from "lucide-react";
import { useRef } from "react";

import { cn } from "../../lib/cn";
import { PREFS, usePref } from "../../lib/prefs";
import { resolveTheme } from "../../terminal/theme/resolve";
import { paletteOf } from "../../terminal/theme/palette";
import { DEFAULT_INK, textColours } from "../../terminal/theme/textColours";
import { listThemes, setTheme, themePair, type TerminalThemeDef } from "../../terminal/theme";
import { useAppearance } from "./AppearanceRow";
import { PrefRow } from "./rows";

const number = (hex: string): number => Number.parseInt(hex.slice(1), 16);

/** A few lines of terminal in the colors of `def`. The one place they are set outside a terminal. */
function Sample({ def }: { def: TerminalThemeDef }): React.JSX.Element {
  const contrast = usePref("contrast");
  const resolved = resolveTheme(def);
  const theme = paletteOf(resolved, contrast);
  const { colourOf } = textColours(resolved, contrast);
  const ink = (index: number, { faint = false, back = theme.background } = {}) =>
    colourOf({
      colour: number(index === DEFAULT_INK ? theme.foreground : def.ansi[index]),
      ink: index,
      back: number(back),
      dim: faint,
      shape: false,
    });
  return (
    <span
      aria-hidden
      className="block overflow-hidden rounded-t-[9px] px-2.5 py-2 text-left font-mono text-micro whitespace-pre"
      style={{ background: theme.background, color: theme.foreground }}
    >
      <span className="block">
        <span style={{ color: ink(2) }}>~/site</span> <span style={{ color: ink(4) }}>main</span> git log
      </span>
      <span className="block">
        <span style={{ color: ink(3) }}>a41f07c</span> Fix the <span style={{ color: ink(1) }}>login</span> form
      </span>
      <span className="block">
        <span style={{ color: ink(DEFAULT_INK, { faint: true }) }}>2 days ago</span>{" "}
        <span
          style={{
            background: theme.selection,
            color: ink(DEFAULT_INK, { back: theme.selection }),
          }}
        >
          selected
        </span>
        <span
          className="ml-1.5 inline-block h-[1.1em] w-0.5 align-text-bottom"
          style={{ background: theme.cursor }}
        />
      </span>
    </span>
  );
}

type Side = "light" | "dark";

/**
 * The themes of one side. One of several: the arrow keys move the choice, as in
 * any group of radio buttons, and Tab goes to the chosen one only.
 */
function ThemeCards({ side, label }: { side: Side; label: string }): React.JSX.Element {
  const chosen = themePair()[side];
  const themes = listThemes().filter((def) => def.appearance === side);
  const group = useRef<HTMLDivElement>(null);

  function move(event: React.KeyboardEvent): void {
    const at = themes.findIndex((def) => def.id === chosen);
    const steps: Record<string, number> = {
      ArrowRight: at + 1,
      ArrowDown: at + 1,
      ArrowLeft: at - 1,
      ArrowUp: at - 1,
      Home: 0,
      End: themes.length - 1,
    };
    const step = steps[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = (step + themes.length) % themes.length;
    setTheme(themes[next]);
    group.current?.querySelectorAll<HTMLElement>("[role=radio]")[next]?.focus();
  }

  return (
    <div
      ref={group}
      role="radiogroup"
      aria-label={label}
      onKeyDown={move}
      className="grid w-full grid-cols-[repeat(auto-fill,minmax(min(100%,180px),1fr))] gap-3"
    >
      {themes.map((def) => {
        const on = def.id === chosen;
        return (
          <button
            key={def.id}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={def.name}
            tabIndex={on ? 0 : -1}
            onClick={() => setTheme(def)}
            className={cn(
              "min-w-0 cursor-pointer rounded-panel border bg-surface text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/50",
              on ? "border-accent ring-1 ring-accent" : "border-line-strong hover:border-fg-subtle",
            )}
          >
            <Sample def={def} />
            <span className="flex items-center gap-2 border-t border-line px-2.5 py-1.5">
              <span className="min-w-0 flex-1 truncate text-ui text-fg">{def.name}</span>
              {on && <Check aria-hidden size={14} className="shrink-0 text-accent" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The theme of the side the app is on, or of both while the system decides which. */
export function ThemePicker(): React.JSX.Element {
  const { mode, side } = useAppearance();
  // Drawn again when the pair changes, also on the side that is not in use.
  usePref("terminalThemeLight");
  usePref("terminalThemeDark");
  usePref("terminalTheme");
  const sides: readonly Side[] = mode === "system" ? [side, side === "light" ? "dark" : "light"] : [side];
  return (
    <>
      {sides.map((each) => {
        const title = mode === "system" ? `Terminal theme while ${each}` : "Terminal theme";
        const standard = PREFS[each === "light" ? "terminalThemeLight" : "terminalThemeDark"].def;
        const shipped = listThemes().find((def) => def.id === standard);
        return (
          <PrefRow
            key={each}
            row={each === side ? "appearance.theme" : "appearance.themeOther"}
            title={title}
            detail={
              each === side
                ? "Colors the terminal, the prompt box and the command blocks. Open terminals change at once."
                : `Waits until the system is ${each}.`
            }
            defaultLabel={shipped?.name}
            atDefault={themePair()[each] === standard}
            onReset={() => shipped && setTheme(shipped)}
            below
          >
            <ThemeCards side={each} label={title} />
          </PrefRow>
        );
      })}
    </>
  );
}
