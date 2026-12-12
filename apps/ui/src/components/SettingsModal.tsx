import {
  createContext,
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
import { modKeyLabel, shiftModLabel, type ChromeStyle } from "../lib/chrome";
import {
  DEFAULTS,
  PREFS,
  getChromeOpacity,
  getDefaultShell,
    getLandingPref,
  getLoginShell,
  getMaterialPref,
  getTerminalBell,
  getTerminalBlocksUi,
  getTerminalCopyOnSelect,
  getTerminalCursorBlink,
  getTerminalCursorStyle,
  getTerminalEnginePref,
  getTerminalFontFamily,
  getTerminalLigatures,
  getTerminalOpacity,
  getTerminalScrollback,
    resetTerminalPrefs,
  setChromeOpacity,
  setDefaultShell,
    setLandingPref,
  setLoginShell,
  setMaterialPref,
  setPref,
  setTerminalBell,
  setTerminalBlocksUi,
  setTerminalCopyOnSelect,
  setTerminalCursorBlink,
  setTerminalCursorStyle,
  setTerminalEnginePref,
  setTerminalFontFamily,
  setTerminalFontSize,
  setTerminalLigatures,
  setTerminalLineHeight,
  setTerminalOpacity,
  setTerminalScrollback,
  usePref,
  type CursorStylePref,
  type LandingPref,
  type MaterialPref,
  type Osc52Pref,
  type TerminalEnginePref,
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
import { isNativeMetalAvailable } from "../terminal/nativeMetal";
import {
  attachSettingsDialog,
  missingRow,
  type SettingsRow,
  type SettingsSectionId,
  type SettingsTarget,
} from "./settings/openSettings";

export type { SettingsSectionId } from "./settings/openSettings";

/**
 * The row a request asked for (openSettings), for the row with that address
 * to act on; `leave` forgets it once the user has moved on.
 */
const RowTarget = createContext<{ target?: SettingsTarget; leave: () => void }>({
  leave: () => undefined,
});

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
    keywords: "startup landing updates vault sync assist agents identities",
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: <Palette size={14} />,
    keywords: "theme sidebar density chrome",
  },
  {
    id: "terminal",
    label: "Terminal",
    icon: <TerminalSquare size={14} />,
    keywords: "font size ligature cursor scrollback copy",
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
    <h3 className="mt-0 mb-5 border-b border-line pb-3 text-[15px] font-semibold text-fg">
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
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-hover hover:text-fg"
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
    <div className="flex h-full min-h-0">
      <nav
        aria-label="Settings sections"
        className="flex w-44 shrink-0 flex-col gap-0.5 border-r border-line bg-surface p-2"
      >
        {SECTIONS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => setSection(entry.id)}
            className={cn(
              "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/50",
              section === entry.id
                ? "bg-active text-fg"
                : "text-fg-muted hover:bg-hover/60 hover:text-fg",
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
      <div ref={rows} className="min-h-0 min-w-0 flex-1 overflow-y-auto p-5">
        <SectionHeading section={section} />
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
        {section === "terminal" && <TerminalSection />}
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
            className="flex w-full cursor-pointer items-center justify-between border-b border-line px-4 py-2.5 text-left text-ui text-fg transition-colors last:border-b-0 hover:bg-hover"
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
          className="h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent"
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
  const [terminalOpacity, setTerminalOpacityState] = useState(() =>
    getTerminalOpacity(),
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
      <PrefRow
        row="appearance.sidebar"
        title="Sidebar"
        detail="Expanded shows labels; rail is icon-only"
        defaultLabel="Expanded"
      >
        <select
          className="h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent"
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
          caps?.note ??
          "Opaque keeps the WebGL terminal solid. Vibrant is chrome-only translucency."
        }
        defaultLabel="Opaque"
        onReset={() => {
          setChromeOpacityState(DEFAULTS.chromeOpacity);
          setChromeOpacity(DEFAULTS.chromeOpacity);
          void commitMaterial(DEFAULTS.material);
        }}
      >
        <select
          className={cn(
            "h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent",
            busy && WORKING,
          )}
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
        <>
          <PrefRow
            row="appearance.chromeOpacity"
            title="Chrome opacity"
            detail="Sidebar, titlebar, launcher — not the terminal"
            defaultLabel={`${DEFAULTS.chromeOpacity}%`}
            onReset={() => {
              setChromeOpacityState(DEFAULTS.chromeOpacity);
              setChromeOpacity(DEFAULTS.chromeOpacity);
              void applyWindowMaterial(material);
            }}
          >
            <input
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
          <PrefRow
            row="appearance.terminalOpacity"
            title="Terminal opacity"
            detail="Kept opaque for WebGL stability (reserved)"
            defaultLabel="100%"
          >
            <input
              type="range"
              min={85}
              max={100}
              value={terminalOpacity}
              disabled
              onChange={(event) => {
                const next = Number(event.target.value);
                setTerminalOpacityState(next);
                setTerminalOpacity(next);
              }}
            />
            <span className="w-10 text-right font-mono text-micro text-fg-muted">
              {terminalOpacity}%
            </span>
          </PrefRow>
        </>
      )}
      {statusMsg && (
        <p className="m-0 text-micro text-fg-muted">{statusMsg}</p>
      )}
      <p className="m-0 text-micro text-fg-subtle">
        On Windows the accent follows the system color. macOSPrivateApi is
        enabled for vibrancy (signed .dmg distribution, not Mac App Store).
      </p>
    </div>
  );
}

function TerminalSection(): React.JSX.Element {
  // Read from the store, not kept here: the store rounds what it is given to
  // its step, and zoom changes the size while Settings is open.
  const fontSize = usePref("fontSize");
  const lineHeight = usePref("lineHeight");
  // The terminal changes this one too: "Don't ask again" in its question
  // about a paste.
  const confirmPaste = usePref("confirmMultilinePaste");
  const programClipboard = usePref("osc52");
  const [fontFamily, setFontFamily] = useState(() => getTerminalFontFamily());
  const [ligatures, setLigatures] = useState(() => getTerminalLigatures());
  const [cursorBlink, setCursorBlink] = useState(() =>
    getTerminalCursorBlink(),
  );
  const [cursorStyle, setCursorStyle] = useState<CursorStylePref>(() =>
    getTerminalCursorStyle(),
  );
  const [scrollback, setScrollback] = useState(() => getTerminalScrollback());
  const [copyOnSelect, setCopyOnSelect] = useState(() =>
    getTerminalCopyOnSelect(),
  );
  const [blocksUi, setBlocksUi] = useState(() => getTerminalBlocksUi());
  const [enginePref, setEnginePref] = useState<TerminalEnginePref>(() =>
    getTerminalEnginePref(),
  );
  const [bell, setBell] = useState(() => getTerminalBell());
  const metalAvailable = isNativeMetalAvailable();

  function apply(): void {
    applyTerminalPrefs();
  }

  return (
    <div className="flex flex-col gap-4">
      {metalAvailable && (
        <PrefRow
          row="terminal.renderer"
          title="Terminal engine"
          detail="Native Metal GPU renders directly via CoreText & CAMetalLayer (applies to new tabs)"
          defaultLabel="Auto (Metal)"
          onReset={() => {
            setEnginePref(DEFAULTS.terminalEngine);
            setTerminalEnginePref(DEFAULTS.terminalEngine);
          }}
        >
          <select
            className="h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent"
            value={enginePref}
            onChange={(event) => {
              const next = event.target.value as TerminalEnginePref;
              setEnginePref(next);
              setTerminalEnginePref(next);
            }}
          >
            <option value="auto">Auto (Native Metal GPU)</option>
            <option value="native-metal">Native Metal (GPU)</option>
            <option value="xterm">xterm.js (WebView)</option>
          </select>
        </PrefRow>
      )}
      <PrefRow
        row="terminal.font"
        title="Font family"
        detail="Monospace stack for the terminal"
        defaultLabel={DEFAULTS.fontFamily}
        onReset={() => {
          setFontFamily(DEFAULTS.fontFamily);
          setTerminalFontFamily(DEFAULTS.fontFamily);
          apply();
        }}
      >
        <select
          className="h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent"
          value={fontFamily}
          onChange={(event) => {
            setFontFamily(event.target.value);
            setTerminalFontFamily(event.target.value);
            apply();
          }}
        >
          <option value="JetBrains Mono Variable">JetBrains Mono</option>
          <option value="SF Mono">SF Mono</option>
          <option value="Menlo">Menlo</option>
          <option value="Cascadia Code">Cascadia Code</option>
          <option value="Consolas">Consolas</option>
        </select>
      </PrefRow>
      <PrefRow
        row="terminal.fontSize"
        title="Font size"
        detail="Live terminals update immediately"
        defaultLabel={`${DEFAULTS.fontSize}px`}
        onReset={() => {
          setTerminalFontSize(DEFAULTS.fontSize);
          apply();
        }}
      >
        <input
          type="range"
          min={10}
          max={20}
          value={fontSize}
          onChange={(event) => {
            setTerminalFontSize(Number(event.target.value));
            apply();
          }}
        />
        <span className="w-8 text-right font-mono text-micro text-fg-muted">
          {fontSize}
        </span>
      </PrefRow>
      <PrefRow
        row="terminal.lineHeight"
        title="Line height"
        detail="Spacing between terminal rows"
        defaultLabel={String(DEFAULTS.lineHeight)}
        onReset={() => {
          setTerminalLineHeight(DEFAULTS.lineHeight);
          apply();
        }}
      >
        <input
          type="range"
          min={100}
          max={160}
          step={5}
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
        detail="Coding ligatures in JetBrains Mono"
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
        detail="Block, underline, or bar"
        defaultLabel={DEFAULTS.cursorStyle}
        onReset={() => {
          setCursorStyle(DEFAULTS.cursorStyle);
          setTerminalCursorStyle(DEFAULTS.cursorStyle);
          apply();
        }}
      >
        <select
          className="h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent"
          value={cursorStyle}
          onChange={(event) => {
            const next = event.target.value as CursorStylePref;
            setCursorStyle(next);
            setTerminalCursorStyle(next);
            apply();
          }}
        >
          <option value="bar">Bar</option>
          <option value="block">Block</option>
          <option value="underline">Underline</option>
        </select>
      </PrefRow>
      <ToggleRow
        row="terminal.cursorBlink"
        title="Cursor blink"
        detail="Blinking cursor"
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
        onReset={() => {
          setScrollback(DEFAULTS.scrollback);
          setTerminalScrollback(DEFAULTS.scrollback);
          apply();
        }}
      >
        <select
          className="h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent"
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
        <ToggleRow
          row="terminal.confirmPaste"
          title="Confirm before pasting several lines"
          detail="Asks when the lines could run as they arrive. Hidden control characters and very large pastes always ask."
          defaultOn={PREFS.confirmMultilinePaste.def}
          checked={confirmPaste}
          onChange={(on) => setPref("confirmMultilinePaste", on)}
        />
      )}
      {TERMINAL_CAPS.osc52 && (
        <PrefRow
          row="terminal.clipboard"
          title="Programs can use the clipboard"
          detail="Lets programs, including ones over SSH and in tmux, copy to the clipboard. Reading it stays off unless you choose it."
          defaultLabel="Copy only"
          onReset={() => setPref("osc52", PREFS.osc52.def)}
        >
          <select
            aria-label="Programs can use the clipboard"
            className="h-8 cursor-pointer rounded-lg border border-line-strong bg-surface px-2.5 text-ui text-fg outline-none transition-colors hover:bg-hover focus:border-accent"
            value={programClipboard}
            onChange={(event) => setPref("osc52", event.target.value as Osc52Pref)}
          >
            <option value="off">Never</option>
            <option value="write">Copy only</option>
            <option value="readWrite">Copy and read</option>
          </select>
        </PrefRow>
      )}
      <ToggleRow
        row="terminal.blocks"
        title="Command bar & block headers"
        detail="Warp-style bottom input box and OSC 133 block overlays (off = direct terminal)"
        defaultOn={DEFAULTS.blocksUi}
        checked={blocksUi}
        onChange={(on) => {
          setBlocksUi(on);
          setTerminalBlocksUi(on);
          apply();
        }}
      />
      <ToggleRow
        row="terminal.bell"
        title="Audible bell"
        detail="Stored preference — visual BEL handling comes with notifications"
        defaultOn={DEFAULTS.bell}
        checked={bell}
        onChange={(on) => {
          setBell(on);
          setTerminalBell(on);
        }}
      />
      <p className="m-0 text-micro text-fg-subtle">
        Option-as-Meta is on for macOS readline / agent keybindings.
      </p>
      <Button
        variant="ghost"
        onClick={() => {
          resetTerminalPrefs();
          setFontFamily(DEFAULTS.fontFamily);
          setLigatures(DEFAULTS.ligatures);
          setCursorBlink(DEFAULTS.cursorBlink);
          setCursorStyle(DEFAULTS.cursorStyle);
          setScrollback(DEFAULTS.scrollback);
          setCopyOnSelect(DEFAULTS.copyOnSelect);
          setBlocksUi(DEFAULTS.blocksUi);
          setEnginePref(DEFAULTS.terminalEngine);
          setBell(DEFAULTS.bell);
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
        onReset={() => {
          setShell(DEFAULTS.defaultShell);
          setDefaultShell(DEFAULTS.defaultShell);
        }}
      >
        <input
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
  const [query, setQuery] = useState("");
  const rows = [
    ["Command palette", `${mod}K`],
    ["Settings", chrome === "mac" ? "⌘," : "Ctrl+,"],
    ["Assist", `${mod}I`],
    ["Toggle sidebar", `${mod}B`],
    ["Launcher ↔ Workspace", chrome === "mac" ? "⌘Esc" : "Ctrl+Esc"],
    ["Clear terminal", `${shiftMod}K`],
    ["Find in terminal", chrome === "mac" ? "⌘F" : "Ctrl+Shift+F"],
    ["Close tab", `${mod}W`],
    ["New tab", `${mod}T`],
    ["Split right", chrome === "mac" ? "⌘\\" : "Ctrl+\\"],
    ["Split down", chrome === "mac" ? "⇧⌘\\" : "Ctrl+Shift+\\"],
    ["Zoom pane", chrome === "mac" ? "⇧⌘↩" : "Ctrl+Shift+Enter"],
    ["Copy", chrome === "mac" ? "⌘C" : "Ctrl+Shift+C"],
    ["Paste", chrome === "mac" ? "⌘V" : "Ctrl+Shift+V"],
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

function PrefRow({
  row,
  title,
  detail,
  defaultLabel,
  onReset,
  children,
}: {
  /** The address openSettings finds this row by. */
  row: SettingsRow;
  title: string;
  detail: string;
  defaultLabel?: string;
  onReset?: () => void;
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
      "[data-settings-control] :is(button, select, input, textarea):not(:disabled)",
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
      <div className="min-w-0 flex-1">
        <div className="text-ui font-medium text-fg">{title}</div>
        <div className="text-micro text-fg-subtle">{detail}</div>
        {defaultLabel && (
          <button
            type="button"
            disabled={!onReset}
            onClick={onReset}
            className={cn(
              "mt-0.5 text-micro",
              onReset
                ? "cursor-pointer text-accent hover:underline"
                : "text-fg-subtle",
            )}
          >
            Default: {defaultLabel}
            {onReset ? " · Reset" : ""}
          </button>
        )}
      </div>
      <div data-settings-control className="flex items-center gap-2">
        {children}
      </div>
    </div>
  );
}

function ToggleRow({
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
      onReset={() => onChange(defaultOn)}
    >
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={cn(
          "relative h-6 w-10 cursor-pointer rounded-full border transition-colors",
          checked ? "border-accent bg-accent" : "border-line-strong bg-active",
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 size-4 rounded-full bg-fg transition-transform",
            checked ? "left-5" : "left-0.5",
          )}
        />
      </button>
    </PrefRow>
  );
}
