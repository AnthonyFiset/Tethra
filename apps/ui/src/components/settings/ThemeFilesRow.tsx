// Themes of the user's own: files of other terminals, chosen with the system's
// dialog or dropped on the page.
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/cn";
import { onOsFileDrag, readDroppedFile } from "../../lib/ipc";
import { displaySafe } from "../../terminal/pure/displaySafe";
import { addThemeFile } from "../../terminal/theme";
import { THEME_FILE_MAX, THEME_TOO_LARGE } from "../../terminal/theme/readThemeFile";
import { Button } from "../ui/Button";
import { PrefRow } from "./rows";

/** What a file is called and how to get at what is in it. */
interface ThemeFile {
  name: string;
  /** Its size where that is known before it is read. */
  size?: number;
  read(): Promise<ArrayBuffer>;
}

/** What became of one file, in words. */
interface Outcome {
  ok: boolean;
  text: string;
}

async function add(file: ThemeFile): Promise<Outcome> {
  const refuse = (reason: string): Outcome => ({
    ok: false,
    text: `${displaySafe(file.name, 60)}: ${reason}`,
  });
  if (file.size !== undefined && file.size > THEME_FILE_MAX) return refuse(THEME_TOO_LARGE);
  let bytes: ArrayBuffer;
  try {
    bytes = await file.read();
  } catch {
    return refuse("This file could not be read.");
  }
  const added = addThemeFile(file.name, bytes);
  if (!added.ok) return refuse(added.reason);
  const { def, replaced, inUse, notes } = added;
  const said = [replaced ? `${def.name} has the colors of this file now.` : `${def.name} was added.`, ...notes];
  if (!inUse) said.push(`It is a ${def.appearance} theme. Tethra uses it while it is ${def.appearance}.`);
  return { ok: true, text: said.join(" ") };
}

/** More files than this in one go are not themes. */
const FILES_AT_ONCE = 24;

export function ThemeFilesRow(): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const [outcomes, setOutcomes] = useState<readonly Outcome[]>([]);

  async function take(files: readonly ThemeFile[]): Promise<void> {
    const done: Outcome[] = [];
    for (const file of files.slice(0, FILES_AT_ONCE)) done.push(await add(file));
    setOutcomes(done);
  }

  // The whole page of settings takes the drop: the row can be out of view.
  useEffect(() => {
    let stop: (() => void) | undefined;
    let gone = false;
    void onOsFileDrag((event) => {
      const page = row.current?.closest("[role=dialog]") ?? row.current;
      const here =
        event.type !== "leave" && !!page?.contains(document.elementFromPoint(event.x, event.y));
      setOver(here && event.type === "over");
      if (!here || event.type !== "drop") return;
      void take(
        event.paths.map((path) => ({
          name: path.split(/[\\/]/).pop() ?? path,
          read: () => readDroppedFile(path),
        })),
      );
    }).then(
      (end) => {
        if (gone) end();
        else stop = end;
      },
      () => undefined,
    );
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  return (
    // What became of a file is read out when it appears.
    <div ref={row} aria-live="polite" className={cn("rounded-xl", over && "ring-2 ring-accent/50")}>
      <PrefRow
        row="appearance.themeFiles"
        title="Your own themes"
        detail="Takes the theme files of Warp, iTerm2, kitty and Ghostty. Choose one, or drop it anywhere on this page."
        more={
          outcomes.length > 0 && (
            <div className="flex flex-col gap-1">
              {outcomes.map(({ ok, text }, index) => (
                <p
                  key={index}
                  className={cn("text-micro wrap-anywhere", ok ? "text-fg-muted" : "text-danger")}
                >
                  {text}
                </p>
              ))}
            </div>
          )
        }
      >
        <Button
          type="button"
          icon={<Plus aria-hidden size={14} />}
          onClick={() => input.current?.click()}
        >
          Add theme file
        </Button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          aria-label="Theme files"
          tabIndex={-1}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            // The same file can be chosen again after it was changed.
            event.target.value = "";
            void take(
              files.map((file) => ({ name: file.name, size: file.size, read: () => file.arrayBuffer() })),
            );
          }}
        />
      </PrefRow>
    </div>
  );
}
