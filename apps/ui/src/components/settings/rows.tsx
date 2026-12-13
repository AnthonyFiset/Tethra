// The rows every section of Settings is made of: what a setting is called and
// does on one side, its control on the other.
import { createContext, useContext, useLayoutEffect, useRef } from "react";

import { cn } from "../../lib/cn";
import {
  PREFS,
  setPref,
  usePref,
  type ChoicePrefSpec,
  type PrefName,
  type PrefValue,
} from "../../lib/prefs";
import type { SettingsRow, SettingsTarget } from "./openSettings";

/**
 * The row a request asked for (openSettings), for the row with that address
 * to act on; `leave` forgets it once the user has moved on.
 */
export const RowTarget = createContext<{ target?: SettingsTarget; leave: () => void }>({
  leave: () => undefined,
});

/** The look of a drop-down list in Settings. */
export const SELECT =
  "h-8 max-w-full min-w-0 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent";

export function PrefRow({
  row,
  title,
  detail,
  defaultLabel,
  atDefault,
  onReset,
  below,
  more,
  children,
}: {
  /** The address openSettings finds this row by. */
  row: SettingsRow;
  title: string;
  detail: React.ReactNode;
  defaultLabel?: string;
  /** It stands at its default, so there is nothing to reset. */
  atDefault?: boolean;
  onReset?: () => void;
  /** Put the control under the text, over the whole width, in place of beside it. */
  below?: boolean;
  /** Something that opens under the row, over the whole width. */
  more?: React.ReactNode;
  children: React.ReactNode;
}): React.JSX.Element {
  const { target, leave } = useContext(RowTarget);
  const wanted = target?.row === row;
  const element = useRef<HTMLDivElement>(null);

  // A request asked for this row: bring it into view and put the focus on
  // its control, so that the next key press acts on it. `target` is a new
  // object for every request, which makes a repeated one count.
  useLayoutEffect(() => {
    const node = element.current;
    if (!wanted || !node) return;
    node.scrollIntoView({ block: "center" });
    const control = node.querySelector<HTMLElement>(
      "[data-settings-control] :is(button, select, input, textarea):not(:disabled, [tabindex='-1'])",
    );
    (control ?? node).focus({ preventScroll: true });
  }, [wanted, target]);

  return (
    <div
      ref={element}
      data-settings-row={row}
      // Focusable only while it is asked for, for a row without a control.
      tabIndex={wanted ? -1 : undefined}
      onBlur={(event) => {
        if (wanted && !event.currentTarget.contains(event.relatedTarget)) {
          leave();
        }
      }}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-elevated px-4 py-3 outline-none",
        wanted && "ring-2 ring-accent/50",
      )}
    >
      {/* In a narrow window the text keeps a readable width, and a control
          that does not fit beside it goes under it. */}
      <div className="min-w-0 flex-1 max-md:basis-44">
        <div className="text-ui font-medium text-fg">{title}</div>
        <div className="text-micro text-fg-subtle">{detail}</div>
        {defaultLabel && (
          <button
            type="button"
            disabled={!onReset}
            // Not disabled by its own click, which would take the focus away.
            aria-disabled={atDefault}
            tabIndex={atDefault ? -1 : undefined}
            onClick={atDefault ? undefined : onReset}
            className={cn(
              "mt-0.5 text-left text-micro",
              onReset && !atDefault
                ? // Can be hit down to the edge of the row, and not in the text above.
                  "relative cursor-pointer text-accent after:absolute after:inset-x-0 after:-top-0.5 after:-bottom-3 hover:underline"
                : "cursor-default text-fg-subtle",
            )}
          >
            Default: {defaultLabel}
            {onReset && !atDefault ? " · Reset" : ""}
          </button>
        )}
      </div>
      <div
        data-settings-control
        className={cn(
          "flex min-w-0 max-w-full items-center gap-2",
          below && "w-full",
        )}
      >
        {children}
      </div>
      {more && <div className="w-full min-w-0">{more}</div>}
    </div>
  );
}

export function ToggleRow({
  row,
  title,
  detail,
  defaultOn,
  checked,
  onChange,
}: {
  row: SettingsRow;
  title: string;
  detail: string;
  defaultOn: boolean;
  checked: boolean;
  onChange: (on: boolean) => void;
}): React.JSX.Element {
  return (
    <PrefRow
      row={row}
      title={title}
      detail={detail}
      defaultLabel={defaultOn ? "On" : "Off"}
      atDefault={checked === defaultOn}
      onReset={() => onChange(defaultOn)}
    >
      <button
        type="button"
        role="switch"
        aria-label={title}
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={cn(
          "relative h-6 w-10 cursor-pointer rounded-full border transition-colors after:absolute after:-inset-[3px]",
          checked
            ? "border-accent bg-accent hover:border-accent-hover hover:bg-accent-hover active:bg-accent"
            : "border-line-strong bg-active hover:border-fg-subtle",
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 size-4 rounded-full transition-transform",
            checked ? "left-5 bg-on-accent" : "left-0.5 bg-fg-muted",
          )}
        />
      </button>
    </PrefRow>
  );
}

/** The preferences that are one of a list of words. */
type ChoicePref = {
  [K in PrefName]: PrefValue<K> extends string
    ? (typeof PREFS)[K] extends ChoicePrefSpec<PrefValue<K>>
      ? K
      : never
    : never;
}[PrefName];

/** The preferences that are on or off. */
type FlagPref = {
  [K in PrefName]: PrefValue<K> extends boolean ? K : never;
}[PrefName];

/** A row that is a preference: it shows the stored value and stores what is chosen. */
export function ChoiceRow<K extends ChoicePref>({
  pref,
  labels,
  ...row
}: {
  row: SettingsRow;
  title: string;
  detail: React.ReactNode;
  pref: K;
  /** What to call each value, in the order to list them. */
  labels: Record<PrefValue<K> & string, string>;
}): React.JSX.Element {
  const value = usePref(pref);
  const standard = PREFS[pref].def as PrefValue<K>;
  const names: Record<string, string> = labels;
  return (
    <PrefRow
      {...row}
      defaultLabel={names[standard as string]}
      atDefault={value === standard}
      onReset={() => setPref(pref, standard)}
    >
      <select
        aria-label={row.title}
        className={SELECT}
        value={value as string}
        onChange={(event) => setPref(pref, event.target.value as PrefValue<K>)}
      >
        {Object.entries(names).map(([option, label]) => (
          <option key={option} value={option}>
            {label}
          </option>
        ))}
      </select>
    </PrefRow>
  );
}

/** The same for a preference that is on or off. */
export function FlagRow<K extends FlagPref>({
  pref,
  ...row
}: {
  row: SettingsRow;
  title: string;
  detail: string;
  pref: K;
}): React.JSX.Element {
  return (
    <ToggleRow
      {...row}
      defaultOn={PREFS[pref].def}
      checked={usePref(pref) as boolean}
      onChange={(on) => setPref(pref, on as PrefValue<K>)}
    />
  );
}
