import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Keyboard,
  Monitor,
  Palette,
  Settings2,
  TerminalSquare,
  Wrench,
  X,
} from "lucide-react";
import { updateCheck } from "../lib/ipc";
import type { SurfaceId } from "../surfaces/SurfaceShell";
import { useChrome } from "../lib/ChromeContext";
import {
  modKeyLabel,
  paneModLabel,
  shiftModLabel,
  splitKeyLabels,
  type ChromeStyle,
} from "../lib/chrome";
import {
  DEFAULTS,
  PREFS,
  getChromeOpacity,
  getDefaultShell,
  getLandingPref,
  getLoginShell,
  getMaterialPref,
  getTerminalBlocksUi,
  getTerminalCopyOnSelect,
  getTerminalCursorBlink,
  getTerminalCursorStyle,
  getTerminalLigatures,
  getTerminalScrollback,
  resetPref,
  resetTerminalPrefs,
  setChromeOpacity,
  setDefaultShell,
  setLandingPref,
  setLoginShell,
  setMaterialPref,
  setPref,
  setTerminalBlocksUi,
  setTerminalCopyOnSelect,
  setTerminalCursorBlink,
  setTerminalCursorStyle,
  setTerminalFontSize,
  setTerminalLigatures,
  setTerminalLineHeight,
  setTerminalScrollback,
  usePref,
  type CursorStylePref,
  type LandingPref,
  type MaterialPref,
} from "../lib/prefs";
import { cn } from "../lib/cn";
import {
  applyWindowMaterial,
  loadMaterialCapabilities,
} from "../lib/materials";
import type { MaterialCapabilities } from "../lib/ipc";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { ErrorBanner, Field } from "./ui/Field";
import { applyTerminalPrefs } from "../terminal/registry";
import { TERMINAL_CAPS } from "../terminal/capabilities";
import { ContrastRow } from "./settings/ContrastRow";
import { EngineRow } from "./settings/EngineRow";
import { AppearanceRow } from "./settings/AppearanceRow";
import { FontRows } from "./settings/FontRow";
import { FileEditorRow } from "./settings/FileEditorRow";
import { ThemeFilesRow } from "./settings/ThemeFilesRow";
import {
  attachSettingsDialog,
  missingRow,
  type SettingsSectionId,
  type SettingsTarget,
} from "./settings/openSettings";
import { ChoiceRow, FlagRow, PrefRow, RowTarget, SELECT, ToggleRow } from "./settings/rows";
import { ThemePicker } from "./settings/ThemePicker";

export type { SettingsSectionId } from "./settings/openSettings";

/** Former settings sections that are now first-class surfaces. */
export type MigratedSettingsSection = "vault" | "sync" | "ai" | "agents";

export function surfaceForSettingsSection(
  section: string,
): SurfaceId | undefined {
  switch (section) {
    case "vault":
    case "sync":
      return "vault";
    case "ai":
      return "assist";
    case "agents":
      return "agents";
    default:
      return undefined;
  }
}

const SECTIONS: Array<{
  id: SettingsSectionId;
  label: string;
  icon: React.ReactNode;
  keywords: string;
}> = [
  {
    id: "general",
    label: "General",
    icon: <Settings2 size={14} />,
    keywords: "startup landing restore tabs updates vault sync assist agents identities",
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: <Palette size={14} />,
    keywords: "light dark mode match system theme file warp iterm2 kitty ghostty text contrast sidebar chrome window material opacity",
  },
  {
    id: "terminal",
    label: "Terminal",
    icon: <TerminalSquare size={14} />,
    keywords: "font family size weight line height ligature cursor scrollback copy paste clipboard links option alt meta key close tab exit history",
  },
  {
    id: "shell",
    label: "Shell",
    icon: <Monitor size={14} />,
    keywords: "shell integration osc login env",
  },
  {
    id: "keyboard",
    label: "Keyboard",
    icon: <Keyboard size={14} />,
    keywords: "shortcuts keymap search palette",
  },
  {
    id: "advanced",
    label: "Advanced",
    icon: <Wrench size={14} />,
    keywords: "diagnostics reset layout version catalog",
  },
];

/** Map palette search terms → settings section. */
export function settingsSectionForQuery(
  query: string,
): SettingsSectionId | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  for (const entry of SECTIONS) {
    if (
      entry.label.toLowerCase().includes(q) ||
      entry.keywords.includes(q) ||
      entry.id.includes(q)
    ) {
      return entry.id;
    }
  }
  return undefined;
}

export const SETTINGS_PALETTE_ENTRIES = SECTIONS.map((entry) => ({
  id: entry.id,
  label: entry.label,
  value: `settings ${entry.label} ${entry.keywords}`,
}));

function SectionHeading({
  section,
}: {
  section: SettingsSectionId;
}): React.JSX.Element {
  const entry = SECTIONS.find((item) => item.id === section);
  return (
    <h3 className="m-0 shrink-0 border-b border-line px-5 pt-4 pb-3 text-[15px] font-semibold text-fg">
      {entry?.label ?? "Settings"}
    </h3>
  );
}

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  initialSection?: SettingsSectionId;
  sidebarCollapsed: boolean;
  onSidebarCollapsedChange: (collapsed: boolean) => void;
  onOpenSurface: (surface: SurfaceId) => void;
  appVersion?: string;
}

export function SettingsModal({
  open,
  onClose,
  initialSection = "general",
  sidebarCollapsed,
  onSidebarCollapsedChange,
  onOpenSurface,
  appVersion,
}: SettingsModalProps): React.JSX.Element | null {
  const chrome = useChrome();
  const [section, setSection] = useState<SettingsSectionId>(initialSection);
  const [target, setTarget] = useState<SettingsTarget>();
  const pageShell = chrome !== "mac";

  // Both run before paint and in this order, so that Settings opened for a
  // row shows that row at once, in its own section.
  useLayoutEffect(() => {
    if (open) setSection(initialSection);
    else setTarget(undefined);
  }, [open, initialSection]);

  useLayoutEffect(() => {
    if (!open) return;
    return attachSettingsDialog((next) => {
      setSection(next.section);
      setTarget(next);
    });
  }, [open]);

  const leaveTarget = useCallback(() => setTarget(undefined), []);
  const rowTarget = useMemo(
    () => ({ target, leave: leaveTarget }),
    [target, leaveTarget],
  );

  useEffect(() => {
    if (!open || !pageShell) return;
    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, pageShell, onClose]);

  if (!open) return null;

  const body = (
    <RowTarget.Provider value={rowTarget}>
      <SettingsBody
        section={section}
        setSection={(id) => {
          setSection(id);
          leaveTarget();
        }}
        sidebarCollapsed={sidebarCollapsed}
        onSidebarCollapsedChange={onSidebarCollapsedChange}
        onOpenSurface={onOpenSurface}
        appVersion={appVersion}
        chrome={chrome}
        tall={pageShell}
      />
    </RowTarget.Provider>
  );

  if (pageShell) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="fixed inset-0 z-50 flex flex-col bg-base"
      >
        <div className="titlebar flex h-11 shrink-0 items-center justify-between border-b border-line bg-surface px-3">
          <span className="text-[15px] font-semibold text-fg">Settings</span>
          <button
            type="button"
            aria-label="Close settings"
            onClick={onClose}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-hover active:bg-active hover:text-fg"
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1">{body}</div>
      </div>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Settings"
      titleSrOnly
      width="xl"
      scrollBody={false}
      contentClassName="h-[85vh] p-0"
    >
      {body}
    </Dialog>
  );
}

function SettingsBody({
  section,
  setSection,
  sidebarCollapsed,
  onSidebarCollapsedChange,
  onOpenSurface,
  appVersion,
  chrome,
  tall,
}: {
  section: SettingsSectionId;
  setSection: (id: SettingsSectionId) => void;
  sidebarCollapsed: boolean;
  onSidebarCollapsedChange: (collapsed: boolean) => void;
  onOpenSurface: (surface: SurfaceId) => void;
  appVersion?: string;
  chrome: ChromeStyle;
  tall: boolean;
}): React.JSX.Element {
  const { target, leave } = useContext(RowTarget);
  const rows = useRef<HTMLDivElement>(null);

  // The rows on screen have answered by now: the effects of children run
  // first. A request for a row that is not among them ends here, at its
  // section, instead of waiting for the row. The same when the section
  // changes under a request, as it does when the app shell asks for one:
  // the row would otherwise answer the next time its section is shown.
  useLayoutEffect(() => {
    const node = rows.current;
    if (!target || !node) return;
    const shown = Array.from(
      node.querySelectorAll<HTMLElement>("[data-settings-row]"),
      (row) => row.dataset.settingsRow ?? "",
    );
    if (missingRow(target, shown)) leave();
  }, [target, leave, section]);

  return (
    <div className="flex h-full min-h-0 max-md:flex-col">
      <nav
        aria-label="Settings sections"
        className={cn(
          "flex w-44 shrink-0 flex-col gap-0.5 border-r border-line bg-surface p-2",
          "max-md:w-full max-md:flex-row max-md:flex-wrap max-md:border-r-0 max-md:border-b",
          // Clear of the dialog's close button.
          !tall && "max-md:pr-12",
        )}
      >
        {SECTIONS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            aria-current={section === entry.id ? "page" : undefined}
            onClick={() => setSection(entry.id)}
            className={cn(
              "flex shrink-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/50",
              section === entry.id
                ? "bg-active text-fg"
                : "text-fg-muted hover:bg-hover/60 active:bg-active hover:text-fg",
            )}
          >
            <span
              className={cn(
                section === entry.id ? "text-accent" : "text-fg-subtle",
              )}
            >
              {entry.icon}
            </span>
            {entry.label}
          </button>
        ))}
      </nav>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Above what scrolls, so that nothing passes under the dialog's close button. */}
        <SectionHeading section={section} />
        {/* Another element for each, so that a section begins at its first row
            and not as far down as the one before was read. */}
        <div key={section} ref={rows} className="min-h-0 flex-1 scroll-y-5 py-5 pl-5">
          {section === "general" && (
            <GeneralSection
              appVersion={appVersion}
              onOpenSurface={onOpenSurface}
            />
          )}
          {section === "appearance" && (
            <AppearanceSection
              sidebarCollapsed={sidebarCollapsed}
              onSidebarCollapsedChange={onSidebarCollapsedChange}
              chrome={chrome}
            />
          )}
          {section === "terminal" && <TerminalSection chrome={chrome} />}
          {section === "shell" && <ShellSection />}
          {section === "keyboard" && <KeyboardSection chrome={chrome} />}
          {section === "advanced" && (
            <AdvancedSection
              onResetSidebar={() => onSidebarCollapsedChange(false)}
              appVersion={appVersion}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The look of a control whose action is running. Such a control is marked
 * `aria-disabled` and ignores a second go; it is never `disabled`, because a
 * disabled control gives up the keyboard focus. The focus would fall to the
 * page behind Settings, and the next key press would be typed into the
 * terminal there.
 */
const WORKING = "pointer-events-none opacity-45";

function GeneralSection({
  appVersion,
  onOpenSurface,
}: {
  appVersion?: string;
  onOpenSurface: (surface: SurfaceId) => void;
}): React.JSX.Element {
  const [landing, setLanding] = useState<LandingPref>(() => getLandingPref());
  const [updateMsg, setUpdateMsg] = useState<string>();
  const [busy, setBusy] = useState(false);

  return (
    <div className="flex flex-col gap-4">
      <div className="overflow-hidden rounded-xl border border-line bg-elevated">
        <div className="border-b border-line px-4 py-3">
          <span className="text-ui font-medium text-fg">Manage</span>
          <p className="m-0 mt-0.5 text-micro text-fg-muted">
            Workflow features live on their own surfaces — not in Settings.
          </p>
        </div>
        {(
          [
            ["vault", "Vault & sync"],
            ["assist", "Assist providers"],
            ["agents", "Agents"],
            ["identities", "Identities & keys"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className="flex w-full cursor-pointer items-center justify-between border-b border-line px-4 py-2.5 text-left text-ui text-fg transition-colors last:border-b-0 focus-visible:-outline-offset-2 hover:bg-hover active:bg-active"
            onClick={() => onOpenSurface(id)}
          >
            {label}
            <span aria-hidden className="text-fg-subtle">→</span>
          </button>
        ))}
      </div>
      <PrefRow
        row="general.landing"
        title="Default landing"
        detail="Where the main window opens after unlock"
        defaultLabel="Launcher"
      >
        <select
          aria-label="Default landing"
          className={SELECT}
          value={landing}
          onChange={(event) => {
            const next = event.target.value as LandingPref;
            setLanding(next);
            setLandingPref(next);
          }}
        >
          <option value="launcher">Launcher</option>
          <option value="workspace">Last workspace</option>
        </select>
      </PrefRow>
      {TERMINAL_CAPS.restoreWorkspace && (
        <FlagRow
          row="general.restoreTabs"
          title="Open the last tabs again"
          detail="With their order and splits, when Tethra starts. A tab on a host with tmux goes on with what ran in it. A local one gets a new shell in the directory it was in."
          pref="restoreWorkspace"
        />
      )}
      <PrefRow
        row="general.updates"
        title="Check for updates"
        detail={appVersion ? `Current ${appVersion}` : "Ask the sync host"}
      >
        <Button
          variant="subtle"
          aria-disabled={busy || undefined}
          className={cn(busy && WORKING)}
          onClick={() => {
            if (busy) return;
            setBusy(true);
            setUpdateMsg(undefined);
            void updateCheck()
              .then((info) => {
                setUpdateMsg(
                  info.available
                    ? `Update available: ${info.version ?? "new version"}`
                    : "You're on the latest version.",
                );
              })
              .catch((reason: unknown) => setUpdateMsg(String(reason)))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "Checking…" : "Check now"}
        </Button>
      </PrefRow>
      {updateMsg && (
        <p className="m-0 text-micro text-fg-muted">{updateMsg}</p>
      )}
    </div>
  );
}

function AppearanceSection({
  sidebarCollapsed,
  onSidebarCollapsedChange,
  chrome,
}: {
  sidebarCollapsed: boolean;
  onSidebarCollapsedChange: (collapsed: boolean) => void;
  chrome: ChromeStyle;
}): React.JSX.Element {
  const [material, setMaterial] = useState<MaterialPref>(() => getMaterialPref());
  const [chromeOpacity, setChromeOpacityState] = useState(() =>
    getChromeOpacity(),
  );
  const [caps, setCaps] = useState<MaterialCapabilities>();
  const [statusMsg, setStatusMsg] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void loadMaterialCapabilities().then(setCaps);
  }, []);

  async function commitMaterial(next: MaterialPref): Promise<void> {
    setMaterial(next);
    setMaterialPref(next);
    setBusy(true);
    setStatusMsg(undefined);
    try {
      const result = await applyWindowMaterial(next);
      if (result?.message) setStatusMsg(result.message);
      else if (result?.applied && result.applied !== "none") {
        setStatusMsg(`Applied ${result.applied}.`);
      } else if (next === "opaque") {
        setStatusMsg(undefined);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <AppearanceRow />
      <ThemePicker />
      <ThemeFilesRow />
      <ContrastRow />
      <PrefRow
        row="appearance.sidebar"
        title="Sidebar"
        detail="Expanded shows labels; rail is icon-only"
        defaultLabel="Expanded"
      >
        <select
          aria-label="Sidebar"
          className={SELECT}
          value={sidebarCollapsed ? "rail" : "expanded"}
          onChange={(event) => {
            onSidebarCollapsedChange(event.target.value === "rail");
          }}
        >
          <option value="expanded">Expanded</option>
          <option value="rail">Rail</option>
        </select>
      </PrefRow>
      <PrefRow
        row="appearance.chrome"
        title="Chrome style"
        detail="Resolved from the host OS"
      >
        <span className="font-mono text-micro text-fg-muted uppercase">
          {chrome}
        </span>
      </PrefRow>
      <PrefRow
        row="appearance.material"
        title="Window material"
        detail={
          (chrome === "mac" ? undefined : caps?.note) ??
          "What shows through the sidebar and the title bar. The terminal is always solid."
        }
        defaultLabel="Opaque"
        atDefault={material === DEFAULTS.material}
        onReset={() => {
          setChromeOpacityState(DEFAULTS.chromeOpacity);
          setChromeOpacity(DEFAULTS.chromeOpacity);
          void commitMaterial(DEFAULTS.material);
        }}
      >
        <select
          aria-label="Window material"
          className={cn(SELECT, busy && WORKING)}
          value={material}
          aria-disabled={busy || undefined}
          onChange={(event) => {
            if (busy) return;
            void commitMaterial(event.target.value as MaterialPref);
          }}
        >
          <option value="opaque">Opaque</option>
          <option value="vibrant">Vibrant</option>
          <option value="custom">Custom opacity</option>
          {(caps?.acrylic || chrome === "win") && (
            <option value="acrylic">Acrylic (may stutter)</option>
          )}
        </select>
      </PrefRow>
      {(material === "custom" || material === "vibrant" || material === "acrylic") && (
        <PrefRow
          row="appearance.chromeOpacity"
          title="Chrome opacity"
          detail="Sidebar, title bar and launcher. The terminal is always solid."
          defaultLabel={`${DEFAULTS.chromeOpacity}%`}
          atDefault={chromeOpacity === DEFAULTS.chromeOpacity}
          onReset={() => {
            setChromeOpacityState(DEFAULTS.chromeOpacity);
            setChromeOpacity(DEFAULTS.chromeOpacity);
            void applyWindowMaterial(material);
          }}
        >
          <input
            aria-label="Chrome opacity"
            type="range"
            min={85}
            max={100}
            value={chromeOpacity}
            onChange={(event) => {
              const next = Number(event.target.value);
              setChromeOpacityState(next);
              setChromeOpacity(next);
              void applyWindowMaterial(material);
            }}
          />
          <span className="w-10 text-right font-mono text-micro text-fg-muted">
            {chromeOpacity}%
          </span>
        </PrefRow>
      )}
      {statusMsg && (
        <p className="m-0 text-micro text-fg-muted">{statusMsg}</p>
      )}
      {chrome === "win" && (
        <p className="m-0 text-micro text-fg-subtle">
          The accent follows the Windows accent color.
        </p>
      )}
    </div>
  );
}

const CURSOR_NAMES: Record<CursorStylePref, string> = {
  bar: "Bar",
  block: "Block",
  underline: "Underline",
};

function TerminalSection({ chrome }: { chrome: ChromeStyle }): React.JSX.Element {
  // Read from the store, not kept here: the store rounds what it is given to
  // its step, and zoom changes the size while Settings is open.
  const fontSize = usePref("fontSize");
  const lineHeight = usePref("lineHeight");
  const [ligatures, setLigatures] = useState(() => getTerminalLigatures());
  const [cursorBlink, setCursorBlink] = useState(() =>
    getTerminalCursorBlink(),
  );
  const [cursorStyle, setCursorStyle] = useState<CursorStylePref>(() =>
    getTerminalCursorStyle(),
  );
  const [scrollback, setScrollback] = useState(() => getTerminalScrollback());
  const historyRows = usePref("restoreHistoryRows");
  const [copyOnSelect, setCopyOnSelect] = useState(() =>
    getTerminalCopyOnSelect(),
  );
  const [blocksUi, setBlocksUi] = useState(() => getTerminalBlocksUi());

  function apply(): void {
    applyTerminalPrefs();
  }

  return (
    <div className="flex flex-col gap-4">
      <EngineRow />
      <FontRows />
      <PrefRow
        row="terminal.fontSize"
        title="Font size"
        detail="Open terminals follow at once."
        defaultLabel={`${DEFAULTS.fontSize}px`}
        atDefault={fontSize === DEFAULTS.fontSize}
        onReset={() => {
          setTerminalFontSize(DEFAULTS.fontSize);
          apply();
        }}
      >
        <input
          type="range"
          aria-label="Font size"
          min={PREFS.fontSize.min}
          max={PREFS.fontSize.max}
          step={PREFS.fontSize.step}
          value={fontSize}
          onChange={(event) => {
            setTerminalFontSize(Number(event.target.value));
            apply();
          }}
        />
        <span className="w-10 text-right font-mono text-micro text-fg-muted">
          {fontSize}px
        </span>
      </PrefRow>
      <PrefRow
        row="terminal.lineHeight"
        title="Line height"
        detail="The height of a row, as a multiple of the font's own."
        defaultLabel={DEFAULTS.lineHeight.toFixed(2)}
        atDefault={lineHeight === DEFAULTS.lineHeight}
        onReset={() => {
          setTerminalLineHeight(DEFAULTS.lineHeight);
          apply();
        }}
      >
        <input
          type="range"
          aria-label="Line height"
          min={PREFS.lineHeight.min * 100}
          max={PREFS.lineHeight.max * 100}
          step={PREFS.lineHeight.step * 100}
          value={Math.round(lineHeight * 100)}
          onChange={(event) => {
            setTerminalLineHeight(Number(event.target.value) / 100);
            apply();
          }}
        />
        <span className="w-10 text-right font-mono text-micro text-fg-muted">
          {lineHeight.toFixed(2)}
        </span>
      </PrefRow>
      <ToggleRow
        row="terminal.ligatures"
        title="Ligatures"
        detail="Draws pairs such as => and != as one sign, in a font that has them."
        defaultOn={DEFAULTS.ligatures}
        checked={ligatures}
        onChange={(on) => {
          setLigatures(on);
          setTerminalLigatures(on);
          apply();
        }}
      />
      <PrefRow
        row="terminal.cursor"
        title="Cursor style"
        detail={
          TERMINAL_CAPS.promptCaretStyle
            ? "In the terminal and in the prompt box."
            : "In the terminal. The prompt box always has a bar."
        }
        defaultLabel={CURSOR_NAMES[DEFAULTS.cursorStyle]}
        atDefault={cursorStyle === DEFAULTS.cursorStyle}
        onReset={() => {
          setCursorStyle(DEFAULTS.cursorStyle);
          setTerminalCursorStyle(DEFAULTS.cursorStyle);
          apply();
        }}
      >
        <select
          aria-label="Cursor style"
          className={SELECT}
          value={cursorStyle}
          onChange={(event) => {
            const next = event.target.value as CursorStylePref;
            setCursorStyle(next);
            setTerminalCursorStyle(next);
            apply();
          }}
        >
          {Object.entries(CURSOR_NAMES).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </PrefRow>
      <ToggleRow
        row="terminal.cursorBlink"
        title="Cursor blink"
        detail="In the terminal and in the prompt box."
        defaultOn={DEFAULTS.cursorBlink}
        checked={cursorBlink}
        onChange={(on) => {
          setCursorBlink(on);
          setTerminalCursorBlink(on);
          apply();
        }}
      />
      <PrefRow
        row="terminal.scrollback"
        title="Scrollback"
        detail="Lines retained above the viewport"
        defaultLabel={`${DEFAULTS.scrollback.toLocaleString()} lines`}
        atDefault={scrollback === DEFAULTS.scrollback}
        onReset={() => {
          setScrollback(DEFAULTS.scrollback);
          setTerminalScrollback(DEFAULTS.scrollback);
          apply();
        }}
      >
        <select
          aria-label="Scrollback"
          className={SELECT}
          value={scrollback}
          onChange={(event) => {
            const next = Number(event.target.value);
            setScrollback(next);
            setTerminalScrollback(next);
            apply();
          }}
        >
          <option value={5000}>5,000</option>
          <option value={10000}>10,000</option>
          <option value={25000}>25,000</option>
          <option value={50000}>50,000</option>
        </select>
      </PrefRow>
      <ToggleRow
        row="terminal.copyOnSelect"
        title="Copy on select"
        detail="Copy selection to the clipboard automatically"
        defaultOn={DEFAULTS.copyOnSelect}
        checked={copyOnSelect}
        onChange={(on) => {
          setCopyOnSelect(on);
          setTerminalCopyOnSelect(on);
          apply();
        }}
      />
      {TERMINAL_CAPS.confirmPaste && (
        <FlagRow
          row="terminal.confirmPaste"
          title="Confirm before pasting several lines"
          detail="Asks when the lines could run as they arrive. Hidden control characters and very large pastes always ask."
          pref="confirmMultilinePaste"
        />
      )}
      {TERMINAL_CAPS.osc52 && (
        <ChoiceRow
          row="terminal.clipboard"
          title="Programs can use the clipboard"
          detail="Lets programs, including ones over SSH and in tmux, copy to the clipboard. Reading it stays off unless you choose it."
          pref="osc52"
          labels={{ off: "Never", write: "Copy only", readWrite: "Copy and read" }}
        />
      )}
      <ToggleRow
        row="terminal.blocks"
        title="Prompt box and block headers"
        detail="A box to write commands in and a header over each command. Off, you type straight into the terminal."
        defaultOn={DEFAULTS.blocksUi}
        checked={blocksUi}
        onChange={(on) => {
          setBlocksUi(on);
          setTerminalBlocksUi(on);
          apply();
        }}
      />
      {TERMINAL_CAPS.blockSpacing && (
        <ChoiceRow
          row="terminal.blockSpacing"
          title="Space between commands"
          detail="An empty row above each prompt, unless yours has one already. New tabs use it, and only with block headers on; open ones stay as they are."
          pref="blockSpacing"
          labels={{ comfortable: "One row", compact: "None" }}
        />
      )}
      {TERMINAL_CAPS.outputPlace && (
        <ChoiceRow
          row="terminal.outputPlace"
          title="Where short output stands"
          detail="Output that does not fill the window. At the top is how terminals without a prompt box do it."
          pref="outputPlace"
          labels={{ box: "Next to the prompt box", top: "At the top" }}
        />
      )}
      {TERMINAL_CAPS.inputSuggestions && (
        <FlagRow
          row="terminal.suggestions"
          title="Suggest commands in the prompt box"
          detail="From those you ran in the same tab and, in zsh, from the shell's own history, which the list of commands shows as well. The Right arrow takes one. They are kept in memory until the tab closes; a command that begins with a space is not."
          pref="inputSuggestions"
        />
      )}
      {TERMINAL_CAPS.inputCompletionMenu && (
        <FlagRow
          row="terminal.completions"
          title="Show completions as a list"
          detail="Tab opens what the shell has to choose from above the prompt box. For now in zsh 5.9 and later; elsewhere, and when this is off, Tab does what it does in your shell."
          pref="inputCompletionMenu"
        />
      )}
      {TERMINAL_CAPS.blockStickyHeader && (
        <FlagRow
          row="terminal.stickyHeader"
          title="Keep a long command's header in view"
          detail="While you scroll through its output, the command stays at the top."
          pref="blockStickyHeader"
        />
      )}
      {/* Elsewhere the key is Alt, and Alt is Meta already. */}
      {TERMINAL_CAPS.optionKey && chrome === "mac" && (
        <ChoiceRow
          row="terminal.optionKey"
          title="Option key"
          detail="Meta sends shortcuts to shells and agents, such as Option+B for one word back, and still types what your keyboard has only there, like @ or |. Characters types symbols and accents."
          pref="optionKey"
          labels={{
            meta: "Meta",
            compose: "Characters",
            leftMeta: "Left is Meta, right types characters",
            rightMeta: "Right is Meta, left types characters",
          }}
        />
      )}
      {TERMINAL_CAPS.linkOpen && (
        <ChoiceRow
          row="terminal.links"
          title="Open links with"
          detail="Web addresses in the output open in your browser. Any other link is copied."
          pref="linkOpen"
          labels={{
            cmdClick: chrome === "mac" ? "Command-click" : "Ctrl-click",
            click: "Click",
          }}
        />
      )}
      {TERMINAL_CAPS.fileEditor && <FileEditorRow />}
      {TERMINAL_CAPS.newTabFolder && (
        <ChoiceRow
          row="terminal.newTabFolder"
          title="New tabs and splits start in"
          detail="The folder of the tab in front is used on its own machine only: here, or on the same host. A tab that comes back keeps the folder it had."
          pref="newTabFolder"
          labels={{ current: "The folder of the tab in front", home: "The home folder" }}
        />
      )}
      {TERMINAL_CAPS.closeTabOnExit && (
        <ChoiceRow
          row="terminal.closeTabOnExit"
          title="Close a tab when its shell exits"
          detail="Leaving the shell yourself counts as a clean exit. A tab whose shell ends with an error stays, so its last lines can be read. A lost connection never closes a tab."
          pref="closeTabOnExit"
          labels={{ clean: "After a clean exit", always: "Always", never: "Never" }}
        />
      )}
      {TERMINAL_CAPS.closeRunning && (
        <ChoiceRow
          row="terminal.closeRunning"
          title="When a tab with a running program is closed"
          detail="Only a host with tmux can keep it running. Elsewhere, Tethra asks instead. What it cannot see on a host is never ended."
          pref="closeRunning"
          labels={{ ask: "Ask", detach: "Keep it running", end: "End it" }}
        />
      )}
      {TERMINAL_CAPS.restoreHistoryRows && (
        <PrefRow
          row="terminal.history"
          title="History in a tab that comes back"
          detail="Lines that tmux has kept on the host, above the screen of the tab"
          defaultLabel={`${DEFAULTS.restoreHistoryRows.toLocaleString()} lines`}
          atDefault={historyRows === DEFAULTS.restoreHistoryRows}
          onReset={() => resetPref("restoreHistoryRows")}
        >
          <select
            aria-label="History in a tab that comes back"
            className={SELECT}
            value={historyRows}
            onChange={(event) => setPref("restoreHistoryRows", Number(event.target.value))}
          >
            <option value={0}>None</option>
            <option value={1000}>1,000</option>
            <option value={5000}>5,000</option>
          </select>
        </PrefRow>
      )}
      {TERMINAL_CAPS.screenReaderMode && (
        <FlagRow
          row="terminal.screenReader"
          title="Screen reader support"
          detail="Lets a screen reader such as VoiceOver read the terminal's rows and speak new output. Output takes a little longer to appear."
          pref="screenReaderMode"
        />
      )}
      {TERMINAL_CAPS.bell && (
        <ChoiceRow
          row="terminal.bell"
          title="Bell"
          detail="What happens when a program rings it."
          pref="bellMode"
          labels={{ off: "Nothing", visual: "Flash", sound: "Sound" }}
        />
      )}
      <Button
        variant="ghost"
        onClick={() => {
          resetTerminalPrefs();
          setLigatures(DEFAULTS.ligatures);
          setCursorBlink(DEFAULTS.cursorBlink);
          setCursorStyle(DEFAULTS.cursorStyle);
          setScrollback(DEFAULTS.scrollback);
          setCopyOnSelect(DEFAULTS.copyOnSelect);
          setBlocksUi(DEFAULTS.blocksUi);
          apply();
        }}
      >
        Reset terminal defaults
      </Button>
    </div>
  );
}

function ShellSection(): React.JSX.Element {
  const [shell, setShell] = useState(() => getDefaultShell());
  const [login, setLogin] = useState(() => getLoginShell());

  return (
    <div className="flex flex-col gap-4">
      <PrefRow
        row="shell.default"
        title="Default local shell"
        detail="Empty uses $SHELL / system default. Applies to new local terminals."
        defaultLabel="System"
        atDefault={shell === DEFAULTS.defaultShell}
        onReset={() => {
          setShell(DEFAULTS.defaultShell);
          setDefaultShell(DEFAULTS.defaultShell);
        }}
      >
        <input
          aria-label="Default local shell"
          className="h-8 w-48 rounded-md border border-line bg-base px-2 font-mono text-ui text-fg"
          value={shell}
          placeholder="/bin/zsh"
          onChange={(event) => {
            setShell(event.target.value);
            setDefaultShell(event.target.value);
          }}
        />
      </PrefRow>
      <ToggleRow
        row="shell.login"
        title="Login shell"
        detail="Pass -l when spawning the local shell"
        defaultOn={DEFAULTS.loginShell}
        checked={login}
        onChange={(on) => {
          setLogin(on);
          setLoginShell(on);
        }}
      />
      <p className="m-0 text-micro text-fg-muted">
        Remote OSC 133 / OSC 7 shell integration is configured{" "}
        <strong className="font-medium text-fg">per host</strong> in the host
        editor.
      </p>
    </div>
  );
}

function KeyboardSection({
  chrome,
}: {
  chrome: ChromeStyle;
}): React.JSX.Element {
  const mod = modKeyLabel(chrome);
  const shiftMod = shiftModLabel(chrome);
  const split = splitKeyLabels(chrome);
  const [query, setQuery] = useState("");
  const rows = [
    ["Command palette", `${mod}K`],
    ["Settings", chrome === "mac" ? "⌘," : "Ctrl+,"],
    ["Assist", `${mod}I`],
    ["Toggle sidebar", `${mod}B`],
    ["Launcher ↔ Workspace", chrome === "mac" ? "⌘Esc" : "Ctrl+Esc"],
    ["Clear terminal", `${shiftMod}K`],
    ["Find in terminal", chrome === "mac" ? "⌘F" : "Ctrl+Shift+F"],
    ["Commands of this session", chrome === "mac" ? "⌘R" : "Ctrl+Shift+R"],
    ["Close tab", `${mod}W`],
    // Elsewhere Ctrl+T is the shell's.
    ...(chrome === "mac" ? [["New tab", "⌘T"]] : []),
    ["New local tab", `${shiftMod}N`],
    ["Split right", `${split.right} or ${mod}\\`],
    ["Split down", `${split.down} or ${shiftMod}\\`],
    ["Go to the pane beside", `${paneModLabel(chrome)}arrow`],
    ["Zoom pane", chrome === "mac" ? "⇧⌘↩" : "Ctrl+Shift+Enter"],
    ["Copy", chrome === "mac" ? "⌘C" : "Ctrl+Shift+C"],
    ["Paste", chrome === "mac" ? "⌘V" : "Ctrl+Shift+V"],
    ["Open a link", chrome === "mac" ? "⌘ click" : "Ctrl+click"],
    ...(chrome === "mac"
      ? [
          ["Select all", "⌘A"],
          ["Bigger text", "⌘+"],
          ["Smaller text", "⌘-"],
          ["Text at its standard size", "⌘0"],
        ]
      : []),
  ];
  const filtered = rows.filter(([label, shortcut]) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      label.toLowerCase().includes(q) || shortcut.toLowerCase().includes(q)
    );
  });
  return (
    <div className="flex flex-col gap-3">
      <input
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        aria-label="Search shortcuts"
        placeholder="Search shortcuts"
        className="h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent"
      />
      <div className="flex flex-col gap-1">
        {filtered.map(([label, shortcut]) => (
          <div
            key={label}
            className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-ui"
          >
            <span className="text-fg-muted">{label}</span>
            <kbd className="rounded border border-line bg-base px-1.5 py-0.5 font-mono text-micro text-fg">
              {shortcut}
            </kbd>
          </div>
        ))}
        {filtered.length === 0 && (
          <p className="m-0 px-2 text-micro text-fg-subtle">No matches.</p>
        )}
      </div>
    </div>
  );
}

function AdvancedSection({
  onResetSidebar,
  appVersion,
}: {
  onResetSidebar: () => void;
  appVersion?: string;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <PrefRow
        row="advanced.sidebar"
        title="Reset sidebar"
        detail="Expand the sidebar and clear rail mode"
      >
        <Button variant="subtle" onClick={onResetSidebar}>
          Reset
        </Button>
      </PrefRow>
      <div className="rounded-md border border-line bg-base px-3 py-2 text-micro text-fg-muted">
        <div className="flex justify-between gap-2">
          <span>Version</span>
          <span className="font-mono text-fg">{appVersion ?? "—"}</span>
        </div>
        <div className="mt-1 flex justify-between gap-2">
          <span>Build</span>
          <span className="font-mono text-fg">
            {import.meta.env.DEV ? "dev" : "release"}
          </span>
        </div>
        <div className="mt-1 flex justify-between gap-2">
          <span>Catalog</span>
          <span className="font-mono text-fg">bundled</span>
        </div>
      </div>
      <PrefRow
        row="advanced.diagnostics"
        title="Export diagnostics"
        detail="Copies version and platform info to the clipboard"
      >
        <Button
          variant="subtle"
          onClick={() => {
            const payload = [
              `Tethra ${appVersion ?? "?"}`,
              `build=${import.meta.env.DEV ? "dev" : "release"}`,
              `ua=${navigator.userAgent}`,
              `platform=${navigator.platform}`,
            ].join("\n");
            void navigator.clipboard.writeText(payload);
          }}
        >
          Copy
        </Button>
      </PrefRow>
    </div>
  );
}
