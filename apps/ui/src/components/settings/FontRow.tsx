// The font of the terminal: a list of the fixed-width fonts there are, each
// written in itself, and a field for one that is not on it. Open terminals
// follow the preference by themselves.
import { Check, ChevronDown } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";

import { cn } from "../../lib/cn";
import { listFixedWidthFonts } from "../../lib/ipc";
import { PREFS, setPref, usePref, type FontWeightPref } from "../../lib/prefs";
import { familyName } from "../../terminal/font";
import { findFont, fontChoices, fontNote, weightChoices, type FontChoice, type ListedFont } from "../../terminal/font/choices";
import { textFamilies } from "../../terminal/font/family";
import { documentMeasure } from "../../terminal/font/installed";
import { Button } from "../ui/Button";
import { DropdownMenu, DropdownMenuContent } from "../ui/DropdownMenu";
import { inputClass } from "../ui/Field";
import { PrefRow, SELECT } from "./rows";

/** Characters that are easily taken for one another, and some that code is made of. */
const SAMPLE = "0Oo 1Il {}=>";

/** The fonts of this machine. `again` asks once more, for one installed since. */
function useFonts(): { fonts: readonly FontChoice[]; again: () => void } {
  const [listed, setListed] = useState<readonly ListedFont[]>([]);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let current = true;
    listFixedWidthFonts().then(
      (fonts) => {
        if (current) setListed(fonts);
      },
      // Without the list the well-known names are tried one by one.
      (reason: unknown) => console.warn("the installed fonts could not be listed", reason),
    );
    return () => {
      current = false;
    };
  }, [asked]);
  const fonts = useMemo(() => fontChoices(listed, documentMeasure()), [listed]);
  return { fonts, again: () => setAsked((times) => times + 1) };
}

function FontMenu({
  family,
  fonts,
  onOpen,
  onOther,
}: {
  family: string;
  fonts: readonly FontChoice[];
  onOpen: () => void;
  onOther: () => void;
}): React.JSX.Element {
  return (
    <DropdownMenu.Root modal={false} onOpenChange={(open) => open && onOpen()}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={`Font family: ${familyName(family)}`}
          className={cn(SELECT, "flex max-w-60 min-w-40 items-center justify-between gap-2 focus-visible:ring-2 focus-visible:ring-accent/50")}
        >
          <span className="truncate" style={{ fontFamily: textFamilies(family) }}>
            {familyName(family)}
          </span>
          <ChevronDown aria-hidden size={14} className="shrink-0 text-fg-subtle" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          collisionPadding={8}
          aria-label="Font family"
          style={{ fontVariantLigatures: "none" }}
          className="max-h-[min(22rem,var(--radix-dropdown-menu-content-available-height))] w-80 max-w-[calc(100vw-16px)] overflow-y-auto"
        >
          <DropdownMenu.RadioGroup
            value={family}
            onValueChange={(next) => setPref("fontFamily", next)}
          >
            {fonts.map((font) => (
              <DropdownMenu.RadioItem
                key={font.family}
                value={font.family}
                textValue={font.label}
                className="flex min-h-8 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-ui text-fg outline-none select-none data-[highlighted]:bg-hover"
              >
                <span className="grid size-3.5 shrink-0 place-items-center text-accent">
                  <DropdownMenu.ItemIndicator>
                    <Check aria-hidden size={14} />
                  </DropdownMenu.ItemIndicator>
                </span>
                <span
                  className="flex min-w-0 flex-1 items-baseline justify-between gap-3"
                  style={{ fontFamily: textFamilies(font.family) }}
                >
                  <span className="truncate">{font.label}</span>
                  <span aria-hidden className="shrink-0 text-micro text-fg-muted">
                    {SAMPLE}
                  </span>
                </span>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="mx-1 my-1.5 h-px bg-line" />
          <DropdownMenu.Item
            onSelect={onOther}
            className="flex min-h-8 cursor-pointer items-center rounded-lg py-1.5 pr-2.5 pl-[34px] text-ui text-fg-muted outline-none select-none data-[highlighted]:bg-hover data-[highlighted]:text-fg"
          >
            Other font…
          </DropdownMenu.Item>
        </DropdownMenuContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** A field for a font by its name. A name that cannot be used is refused here, and nothing changes. */
function FontByName({
  fonts,
  onDone,
}: {
  fonts: readonly FontChoice[];
  onDone: () => void;
}): React.JSX.Element {
  const [name, setName] = useState("");
  const [refused, setRefused] = useState<string>();
  const message = useId();
  return (
    <form
      className="flex w-full flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        const answer = findFont(name, fonts, documentMeasure());
        if ("refused" in answer) {
          setRefused(answer.refused);
          return;
        }
        setPref("fontFamily", answer.family);
        onDone();
      }}
    >
      <div className="flex flex-wrap gap-2">
        <input
          autoFocus
          aria-label="Font name"
          aria-invalid={refused !== undefined}
          aria-describedby={refused ? message : undefined}
          placeholder="Name as Font Book shows it"
          spellCheck={false}
          autoComplete="off"
          className={cn(inputClass, "min-w-40 flex-1", refused && "border-danger!")}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setRefused(undefined);
          }}
        />
        <Button type="submit">Use font</Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
      <p id={message} role="alert" className="m-0 text-micro text-danger empty:hidden">
        {refused}
      </p>
    </form>
  );
}

export function FontRows(): React.JSX.Element {
  const family = usePref("fontFamily");
  const weight = usePref("fontWeight");
  const { fonts, again } = useFonts();
  const [byName, setByName] = useState(false);
  const note = fontNote(family, fonts, documentMeasure());
  const weights = weightChoices(
    PREFS.fontWeight.options,
    weight,
    fonts.find((font) => font.family === family),
  );
  return (
    <>
      <PrefRow
        row="terminal.font"
        title="Font family"
        detail={
          <>
            The fixed-width fonts of this computer. Lines and boxes join in every one.
            {note && <span className="mt-0.5 block text-fg-muted">{note}</span>}
          </>
        }
        defaultLabel={familyName(PREFS.fontFamily.def)}
        atDefault={family === PREFS.fontFamily.def}
        onReset={() => setPref("fontFamily", PREFS.fontFamily.def)}
        more={byName && <FontByName fonts={fonts} onDone={() => setByName(false)} />}
      >
        <FontMenu family={family} fonts={fonts} onOpen={again} onOther={() => setByName(true)} />
      </PrefRow>
      <PrefRow
        row="terminal.fontWeight"
        title="Font weight"
        detail="Of plain text. Bold text is always heavier."
        defaultLabel="Regular"
        atDefault={weight === PREFS.fontWeight.def}
        onReset={() => setPref("fontWeight", PREFS.fontWeight.def)}
      >
        <select
          aria-label="Font weight"
          className={SELECT}
          value={weight}
          onChange={(event) =>
            setPref("fontWeight", Number(event.target.value) as FontWeightPref)
          }
        >
          {weights.map((choice) => (
            <option key={choice.weight} value={choice.weight}>
              {choice.label}
            </option>
          ))}
        </select>
      </PrefRow>
    </>
  );
}
