import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { AssistCard } from "./components/AssistCard";
import { closeAssist, currentAssist, openAssist, subscribeAssist } from "./assist/ask";
import { CommandPalette } from "./components/CommandPalette";
import { FilesView } from "./components/FilesView";
import {
  Launcher,
  parseQuickConnect,
  type HostDraft,
} from "./components/Launcher";
import {
  LeftRail,
  type RailNavId,
  type RailRunningItem,
} from "./components/LeftRail";
import { staysInDrawer } from "./components/RailDrawer";
import { HostAvatar, DEFAULT_HOST_COLOR } from "./components/HostAvatar";
import { Logo } from "./components/Logo";
import {
  ToolsHintDialog,
  shouldShowToolsHint,
} from "./components/ToolsHintDialog";
import {
  SettingsModal,
  surfaceForSettingsSection,
  type SettingsSectionId,
} from "./components/SettingsModal";
import {
  onOpenSettings,
  openSettings as openSettingsAt,
  settingsTarget,
} from "./components/settings/openSettings";
import { AgentsSurface } from "./surfaces/AgentsSurface";
import { AssistSurface } from "./surfaces/AssistSurface";
import { IdentitiesSurface } from "./surfaces/IdentitiesSurface";
import { VaultSurface } from "./surfaces/VaultSurface";
import {
  type SurfaceId,
} from "./surfaces/SurfaceShell";
import { TitleBar } from "./components/TitleBar";
import { TunnelsView } from "./components/TunnelsView";
import { TunnelsPanel } from "./components/TunnelsPanel";
import { UpdateBanner } from "./components/UpdateBanner";
import { Button } from "./components/ui/Button";
import { Dialog } from "./components/ui/Dialog";
import { ErrorBanner } from "./components/ui/Field";
import { TooltipProvider } from "./components/ui/Tooltip";
import { detectChromeStyle } from "./lib/chrome";
import { selectedText } from "./terminal/selectedText";
import { noteTerminalOutput, replaceTerminalOutput } from "./terminal/recentOutput";
import { cn } from "./lib/cn";
import { BlockMenuHost } from "./terminal/BlockMenuHost";
import { HostFormModal } from "./hosts/HostFormModal";
import { SshConfigImportModal } from "./hosts/SshConfigImportModal";
import { SURFACE_NAV_EXPAND_MIN_PX } from "./lib/breakpoints";
import {
  getIdleLockSecs,
  getLandingPref,
  getPref,
  getTerminalBlocksUi,
  getTmuxControl,
  subscribeTerminalBlocksUi,
} from "./lib/prefs";
import {
  mergeAttention,
  type SessionAttention,
} from "./lib/sessionAttention";
import { maybeNotifyAttention, syncAlertPrefs } from "./lib/agentNotify";
import {
  getAppVersion,
  closeSftp,
  closeTerminal,
  deleteHost,
  deleteProject,
  discardLaunchFiles,
  endIdleMuxSession,
  endRunningSession,
  killMuxSession,
  listAgents,
  listHosts,
  setHostTags,
  listProjects,
  listRunningSessions,
  localHome,
  markProjectRunning,
  onCurrentWebviewCloseRequested,
  onHostKeyPrompt,
  onHostKeyPromptOver,
  onMenuCommand,
  onOsFileDrag,
  onSyncCompleted,
  onPlainShell,
  onSyncSettled,
  onSyncStarted,
  onTerminalEvent,
  onTunnelChanged,
  onVaultLocked,
  onVaultStatus,
  setDockBadge,
  focusMainWindow,
  onAgentNotificationAction,
  openExternal,
  openLocalTerminal,
  openSftp,
  openTerminal,
  attachTerminal,
  muxPaneState,
  noteShownSessions,
  openSessions,
  type OpenSessionsDto,
  type PaneStateDto,
  probeSession,
  redrawTerminal,
  reopenTerminal,
  terminalClient,
  probeHostTools,
  prepareProjectByok,
  pruneStaleRunningSessions,
  readClipboardText,
  resizeTerminal,
  respondHostKey,
  sendTerminalInput,
  syncNow,
  syncStatus,
  touchProjectOpened,
  tunnelList,
  updateCheck,
  updateProject,
  vaultLock,
  vaultSetIdleLockSecs,
  vaultStatus,
  writeClipboardText,
  writeLaunchScript,
  type AgentSpecDto,
  type ByokEnvHandleDto,
  type HostKeyPrompt,
  type HostSummaryDto,
  type NativeTerminalConfig,
  type ProjectSummaryDto,
  type RunningSessionSummaryDto,
  type SyncStatusDto,
  type TerminalEvent,
  type ToolsProbeDto,
  type VaultStatusDto,
} from "./lib/ipc";
import { ProjectFormModal } from "./projects/ProjectFormModal";
import { agentDisplayName, resolveAgentForLaunch } from "./projects/agents";
import { muxSessionName, projectLaunchScript, sleep } from "./projects/launch";
import { firstPrompt, markAgentStarts, startAgent } from "./projects/startAgent";
import { CloseQuestionDialog } from "./sessions/CloseQuestionDialog";
import { ClosedTabToast, type TabNote } from "./sessions/ClosedTabToast";
import { HostSessionsDialog } from "./sessions/HostSessionsDialog";
import { MissedOutputDialog } from "./sessions/MissedOutputDialog";
import type { CloseWish, Seen } from "./sessions/closeDecision";
import { type OpenQuestion, TabCloser, UNDO_MS } from "./sessions/closeTabs";
import {
  countKnown,
  forgetKnown,
  knownSnapshot,
  noteKnown,
  noteTmux,
  parseKnown,
  replaceKnown,
  subscribeKnown,
} from "./sessions/keptSessions";
import { lookInto, seemsToRun } from "./sessions/paneLook";
import type { Place } from "./terminal/sessionQuestion";
import { displaySafe } from "./terminal/pure/displaySafe";
import { personActed, startActivityHeartbeat } from "./sessions/activityHeartbeat";
import { startConnectionNudge } from "./sessions/connectionNudge";
import { Elsewhere } from "./sessions/elsewhere";
import { HostKeyPrompts } from "./sessions/hostKeyPrompts";
import { type PaneActionId, paneDot } from "./sessions/paneStatus";
import { type PaneView, paneViews, viewOf } from "./sessions/paneView";
import { terminalTexts } from "./sessions/terminalTexts";
import {
  dropRecords,
  leftOver,
  readRecords,
  revive,
  startsIn,
  workspaceRecord,
  writeRecord,
} from "./sessions/workspaceRecord";
import {
  KEPT_ROWS_MAX,
  seedAfterReattach,
  showDirectory,
  type ReattachSeeding,
} from "./sessions/reattach";
import { type MissedOutput, type Reconnecting, reconnectInPlace } from "./sessions/reconnect";
import {
  type NewPane,
  type Pane,
  type TabState,
  activeTabOf,
  closedPanes,
  focusedPane,
  paneOfSession,
  survivesLoss,
  tabOfPane,
  tabPaneIds,
} from "./sessions/tabState";
import { WATCH_INTERVAL_MS, WatchPoll } from "./sessions/watchPoll";
import {
  type OpenedSession,
  type WorkspacePorts,
  WorkspaceStore,
  endsWithTab,
} from "./sessions/workspaceStore";
import { FilesPane } from "./sessions/FilesPane";
import { refusedByLock, sessionIsGone } from "./sessions/connectError";
import { noteVaultLocked, vaultIsLocked } from "./sessions/lockState";
import {
  markAgentLaunched,
  clearTerminal,
  copyTerminalSelection,
  createTerminal,
  deliverPlace,
  disposeTerminal,
  focusTerminal,
  getTerminalInstance,
  endTerminalBlocks,
  getTerminalSelectionForCopy,
  getTuiState,
  pasteTerminalText,
  persistProjectScrollback,
  resetTerminal,
  restoreProjectScrollback,
  selectAllInTerminal,
  sizeForPane,
  writeTerminal,
  writeTerminalMessage,
  zoomTerminal,
} from "./terminal/registry";
import {
  bindNativeGlobalHandlers,
  currentNativeTerminalConfig,
  initNativeMetalSupport,
  isNativeMetalFocusedInWindow,
  isNativeMetalSession,
  readNativeMetalRecentText,
  registerNativeMetalSession,
  setNativeOverlayOccluded,
  shouldUseNativeMetal,
} from "./terminal/nativeMetal";
import { deliverBlockEvent } from "./terminal/blockEvents";
import { openFind } from "./terminal/blockFind";
import { dismissNotice, pushNotice } from "./terminal/notices";
import {
  PLAIN_SHELL_HINT,
  PLAIN_SHELL_KEY,
  clearPlainShell,
  notePlainOutput,
  rememberPlainShell,
} from "./terminal/plainShell";
import { injectShellText } from "./terminal/inject";
import { promptEditorCommand } from "./terminal/input/commands";
import { wireNativeEngine } from "./terminal/nativeWiring";
import { clearAllScrollback, clearScrollbackSnapshot } from "./terminal/scrollback";
import { neighbourOf } from "./terminal/layout";
import { type PaneDirection, paneStep, splitStep } from "./terminal/pure/keyTable";
import { actionCwd, siblingCwd } from "./terminal/sessionPlace";
import { copyChosen, rerunLastBlock } from "./terminal/blockMenuBridge";
import {
  hasChoice,
  sessionRunsAgentCommand,
  setBlockRerunHandler,
  shellWasLeft,
  wasTypedIn,
} from "./terminal/blocks";
import { getPromptState } from "./terminal/promptState";
import { scheduleBlockOverlaySync } from "./terminal/blockOverlay";
import { bindSettingsOpener } from "./terminal/features";
import { SplitPanes } from "./terminal/SplitPanes";
import { SessionView } from "./components/SessionView";
import { focusSessionInput, focusSessionInputAfterEvent } from "./terminal/input/focus";
import { noteUserBytes } from "./terminal/inputLane";
import { isControlSession, noteControlSession } from "./terminal/controlMode";
import { setSessionMux, takePlaces } from "./terminal/missingRows";
import { setSessionMultiplexed } from "./terminal/paste";
import { homesOf } from "./terminal/pure/homePath";
import { placeToShow, setSessionHome, setSessionLocal } from "./terminal/sessionPlace";
import {
  ADOPTED_LIMIT_MS,
  currentWindowLabel,
  heldByLock,
  isMainWindow,
  moveTabsToNewWindow,
  openTransferInbox,
  openWorkspaceWindow,
  receiveTransfers,
  sendTabs,
  type TabSource,
  type TerminalText,
  type WorkspaceTransfer,
} from "./terminal/windows";
import { CommandEcho } from "./sessions/commandEcho";
import { LockScreen } from "./vault/LockScreen";
import { worksWhileLocked } from "./vault/lockedCommands";
import { VaultGate } from "./vault/VaultGate";

/** A session that has been opened, with what it takes to show it. */
interface Opened extends OpenedSession {
  /** The native engine draws it. */
  native: boolean;
  /** tmux or zellij stands between the terminal and the shell. */
  multiplexed: boolean;
  /** The size it was opened with, in cells. */
  size: { cols: number; rows: number };
  /** What is left to do for a project once its terminal is there. */
  launch?: ProjectLaunch;
}

interface ProjectLaunch {
  project: ProjectSummaryDto;
  agent: ReturnType<typeof resolveAgentForLaunch>["agent"];
  migratedFrom?: string;
  probe?: ToolsProbeDto;
  muxOnHost: boolean;
}

const LOCAL_COLOR = "#8B8B8B";

/** Where the command of the menu goes, if it is one that goes to a pane. */
function paneDirectionOf(commandId: string): PaneDirection | undefined {
  const [, way] = /^view\.pane_(left|right|up|down)$/.exec(commandId) ?? [];
  return way as PaneDirection | undefined;
}

/** How long "Load missed output" is offered, counted while the terminal is seen. */
const MISSED_OFFER_MS = 5 * 60_000;
/** And one that only says what has happened. */
const NEW_SHELL_NOTICE_MS = 12_000;

/** An agent that is missing is over before that, and one that starts is not. */
const AGENT_STARTS_MS = 3_000;

/**
 * A tmux session of its own for a new terminal on a host: the shell lives
 * there, outlasts the connection and the app, and is found again by this name.
 */
function newMuxName(): string {
  return `tethra-${crypto.randomUUID().slice(0, 8)}`;
}

/** What runs in a pane that is to be closed. Its host may also say that it keeps nothing. */
function lookBeforeClosing(pane: Pane): Seen | Promise<Seen> {
  const seen = lookInto(pane);
  if (seen instanceof Promise) {
    return seen.then((known) => {
      if (!known.outlivesTab && pane.muxName) forgetKnown(pane.muxName);
      return known;
    });
  }
  return seen;
}

/** A shortcut with Command and Shift, as this system writes it. */
function keysOf(key: string): string {
  return detectChromeStyle() === "mac" ? `⇧⌘${key}` : `Ctrl+Shift+${key}`;
}

/** `record` without `key`: itself when that is not in it. */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const rest = { ...record };
  delete rest[key];
  return rest;
}

/** Dedupe paste when macOS fires both keydown and Edit→Paste. */
let lastTerminalPasteAt = 0;

const transcriptDecoder = new TextDecoder();

// Once for this window, before its first terminal.
wireNativeEngine();

function showPlainHint(sessionId: string): void {
  rememberPlainShell(sessionId);
  pushNotice({
    sessionId,
    key: PLAIN_SHELL_KEY,
    tone: "info",
    text: PLAIN_SHELL_HINT,
    ttlMs: 20_000,
  });
}

export default function App(): React.JSX.Element {
  const [status, setStatus] = useState<VaultStatusDto>();
  const [bootError, setBootError] = useState<string>();
  const [workspaceOpened, setWorkspaceOpened] = useState(false);

  useEffect(() => {
    vaultStatus()
      .then(setStatus)
      .catch((reason: unknown) => setBootError(String(reason)));

    let unlistenStatus: (() => void) | undefined;
    let unlistenLocked: (() => void) | undefined;
    // From now on, also while there is no workspace yet: a tab may be on its
    // way to this window.
    openTransferInbox();
    onVaultStatus(setStatus).then((fn) => {
      unlistenStatus = fn;
    });
    onVaultLocked(() => {
      setStatus((current) =>
        current
          ? { ...current, unlocked: false }
          : { exists: true, unlocked: false, recoveryAvailable: false },
      );
    }).then((fn) => {
      unlistenLocked = fn;
    });

    return () => {
      unlistenStatus?.();
      unlistenLocked?.();
    };
  }, []);

  useEffect(() => {
    if (status?.unlocked) {
      setWorkspaceOpened(true);
    }
  }, [status?.unlocked]);

  // The vault's idle lock counts from the last key press, click, scroll or
  // paste in any window, typing in a terminal included.
  useEffect(() => {
    const stop = startActivityHeartbeat(window);
    const drags = onOsFileDrag(({ type }) => {
      if (type !== "leave") personActed();
    });
    return () => {
      stop();
      void drags.then((end) => end()).catch(() => undefined);
    };
  }, []);

  if (bootError) {
    return (
      <Splash title="Unable to open vault" kicker="Error">
        <ErrorBanner>{bootError}</ErrorBanner>
      </Splash>
    );
  }

  if (!status) {
    return <Splash title="Loading…" kicker="Encrypted vault" />;
  }

  if (!status.unlocked && !workspaceOpened) {
    return <VaultGate status={status} onUnlocked={setStatus} />;
  }

  return (
    <TooltipProvider>
      <div className="relative size-full">
        <Workspace status={status} onStatus={setStatus} />
        {!status.unlocked && (
          <LockScreen>
            <VaultGate status={status} onUnlocked={setStatus} />
          </LockScreen>
        )}
      </div>
    </TooltipProvider>
  );
}

function Splash({
  title,
  kicker,
  children,
}: {
  title: string;
  kicker: string;
  children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <div
      data-tauri-drag-region="deep"
      className="grid size-full place-items-center bg-base p-6"
    >
      <div className="w-full max-w-sm rounded-panel border border-line bg-surface p-6">
        <Logo variant="lockup" size={26} className="mb-5" />
        <span className="mb-1.5 block text-micro font-semibold tracking-[0.1em] text-fg-subtle uppercase">
          {kicker}
        </span>
        <h1 className="m-0 mb-3 text-lg font-semibold">{title}</h1>
        {children}
      </div>
    </div>
  );
}

function Workspace({
  status,
  onStatus,
}: {
  status: VaultStatusDto;
  onStatus: (status: VaultStatusDto) => void;
}): React.JSX.Element {
  const [hosts, setHosts] = useState<HostSummaryDto[]>([]);
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  /** This computer's home directory, once it has been asked for. */
  const localHomes = useRef<string[]>([]);
  const [projects, setProjects] = useState<ProjectSummaryDto[]>([]);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  // Session restore must not race the vault lists: a project tab restored
  // before `projects` arrived came back as a bare host shell.
  const [hostsLoaded, setHostsLoaded] = useState(false);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [agents, setAgents] = useState<AgentSpecDto[]>([]);
  const [runningSessions, setRunningSessions] = useState<
    RunningSessionSummaryDto[]
  >([]);
  /** Ephemeral attention keyed by running-session id. */
  const [sessionAttention, setSessionAttention] = useState<
    Record<string, SessionAttention>
  >({});
  /** Attention keyed by attached PTY session id (host tabs without a running row). */
  const [ptyAttention, setPtyAttention] = useState<
    Record<string, SessionAttention>
  >({});
  /** PTY session id → running session id (while attached). */
  const ptyToRunning = useRef(new Map<string, string>());
  const runningSessionsRef = useRef(runningSessions);
  runningSessionsRef.current = runningSessions;
  /**
   * The tabs, and the sessions behind them. Read `store.getState()` in
   * anything that runs later than the render it was made in.
   */
  const ports = useRef<WorkspacePorts<Opened>>(undefined);
  const [store] = useState(
    () =>
      new WorkspaceStore<Opened>({
        open: (pane) => ports.current!.open(pane),
        show: (pane, opened) => ports.current!.show(pane, opened),
        shown: (pane, opened) => ports.current!.shown(pane, opened),
        forget: (pane) => ports.current!.forget(pane),
        over: (pane) => ports.current!.over(pane),
        close: (kind, sessionId) => ports.current!.close(kind, sessionId),
        endShell: (pane, onlyIdle) => ports.current!.endShell(pane, onlyIdle),
        shellOver: (pane) => ports.current!.shellOver?.(pane),
        runs: seemsToRun,
        hidden: (pane) => ports.current!.hidden?.(pane),
      }),
  );
  const workspace = useSyncExternalStore(store.subscribe, store.getState);
  /** Every open pane, in the order of the tabs. */
  const tabs = useMemo(() => paneViews(workspace), [workspace]);
  const activeTab = useMemo(() => {
    const pane = focusedPane(workspace);
    return pane && viewOf(pane);
  }, [workspace]);
  const activeId = activeTab?.id;
  const frontTab = activeTabOf(workspace);
  const zoomedId = frontTab?.zoomed;
  const [appMode, setAppMode] = useState<"launcher" | "workspace">("launcher");
  /** Asks before a tab closes in which something runs. */
  const [closeAsked, setCloseAsked] = useState<OpenQuestion>();
  const hostNameOf = useRef<(pane: Pane) => string | undefined>(() => undefined);
  const [closer] = useState(
    () =>
      new TabCloser({
        store,
        look: lookBeforeClosing,
        pref: () => getPref("closeRunning"),
        hostName: (pane) => hostNameOf.current(pane) ?? pane.title,
        locked: () => lockedRef.current,
        show: setCloseAsked,
      }),
  );
  const closeAskedPlace = useRef<Place>({ visible: false, active: false });
  const closeAskedSession = useRef<string>(undefined);
  const [tabNote, setTabNote] = useState<TabNote>();
  const [sessionsHost, setSessionsHost] = useState<HostSummaryDto>();
  const knownSessions = useSyncExternalStore(subscribeKnown, knownSnapshot);
  /** The host sessions that a tab of this window shows, or may show again. */
  const shownSessions = useMemo(
    () =>
      new Set(
        [...Object.values(workspace.panes), ...closedPanes(workspace)].flatMap(
          (pane) => pane.muxName ?? [],
        ),
      ),
    [workspace],
  );
  const keptByHost = useMemo(
    () => countKnown(parseKnown(knownSessions), shownSessions),
    [knownSessions, shownSessions],
  );
  const [findSessionId, setFindSessionId] = useState<string>();
  const [tunnelActiveBySession, setTunnelActiveBySession] = useState<
    Record<string, string[]>
  >({});
  const [narrow, setNarrow] = useState(() =>
    window.matchMedia("(max-width: 767px)").matches,
  );
  /** Projects that left the vault: what their terminals showed is not kept. */
  const goneProjects = useRef(new Set<string>());
  /** The size each pane's terminal had while it was connected. */
  const paneSizes = useRef(new Map<string, { cols: number; rows: number }>());
  /** The sizes that the panes of an earlier run had. */
  const notedSizes = useRef(new Map<string, { cols: number; rows: number }>());
  // Terminals that have just reattached to a tmux session and do not know yet
  // what their pane is doing.
  const reattachSeeds = useRef(new Map<string, ReattachSeeding>());
  /** Terminals that go on with a new connection. What it brings goes through here for as long as it lasts. */
  const reconnects = useRef(new Map<string, Reconnecting>());
  /** When each session's shell was first seen. Another one is younger than that. */
  const shellsSince = useRef(new Map<string, number>());
  /** Sessions whose terminal has not shown anything yet: it was made for a pane without a connection. */
  const neverDrawn = useRef(new Set<string>());
  /** Fulfilled once this window gets the events of terminals. */
  const hearsTerminals = useRef<Promise<void>>(undefined);
  /**
   * Terminals that have come from another window, and what they showed there is
   * still to come. The size that each has in this window by now.
   */
  const onTheirWay = useRef(new Map<string, { cols: number; rows: number } | undefined>());
  /** Says which sessions are open in windows of another size as well. */
  const [elsewhere] = useState(
    () =>
      new Elsewhere({
        isLive: (sessionId) => isLive(sessionId),
        inView: (sessionId) =>
          !lockedRef.current && document.hasFocus() && currentPane()?.sessionId === sessionId,
      }),
  );
  const [missedOutput, setMissedOutput] = useState<MissedOutput & { sessionId: string }>();
  const transcripts = useRef(new Map<string, string>());
  const lastExitCodes = useRef(new Map<string, number>());
  const [openingFilesHostId, setOpeningFilesHostId] = useState<string>();
  const [error, setError] = useState<string>();
  const [prompt, setPrompt] = useState<HostKeyPrompt>();
  const [hostKeyPrompts] = useState(() => new HostKeyPrompts(setPrompt));
  const [editor, setEditor] = useState<HostSummaryDto | "new">();
  const [hostDraft, setHostDraft] = useState<HostDraft>();
  const [projectEditor, setProjectEditor] = useState<
    ProjectSummaryDto | "new"
  >();
  const [importOpen, setImportOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<HostSummaryDto>();
  const [pendingDeleteProject, setPendingDeleteProject] =
    useState<ProjectSummaryDto>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] =
    useState<SettingsSectionId>("general");
  const [activeSurface, setActiveSurface] = useState<SurfaceId | null>(null);
  const [railNav, setRailNav] = useState<RailNavId>("hosts");
  const [syncInfo, setSyncInfo] = useState<SyncStatusDto>();
  const [syncing, setSyncing] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(
    () =>
      !window.matchMedia(`(min-width: ${SURFACE_NAV_EXPAND_MIN_PX}px)`).matches,
  );
  /** Warp-style: sidebar is fully shown or fully hidden (⌘B / titlebar). */
  const [railHidden, setRailHidden] = useState(
    () => localStorage.getItem("tethra.railHidden") === "1",
  );
  /** The sidebar of a narrow window lies over the content, on request. */
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerFrom = useRef<HTMLElement | null>(null);
  /** Home filter: overview, hosts-only, or projects-only. */
  const [launcherSection, setLauncherSection] = useState<
    "all" | "hosts" | "projects"
  >("all");
  const assistAsk = useSyncExternalStore(subscribeAssist, currentAssist);
  const assistOpen = assistAsk !== null;
  const blocksUi = useSyncExternalStore(subscribeTerminalBlocksUi, getTerminalBlocksUi);
  const [assistKeysEpoch, setAssistKeysEpoch] = useState(0);
  const [, setAssistTranscriptTick] = useState(0);
  const [muxHint, setMuxHint] = useState<{
    probe: ToolsProbeDto;
    sessionId: string;
  }>();
  const [agentNotice, setAgentNotice] = useState<string>();
  const [aboutOpen, setAboutOpen] = useState(false);
  const [appVersion, setAppVersion] = useState<string>();
  const [paletteOpen, setPaletteOpen] = useState(false);

  /** The pane the user works in, as it is now. */
  function currentPane(): PaneView | undefined {
    const pane = focusedPane(store.getState());
    return pane && viewOf(pane);
  }
  /** Every open pane, as it is now. */
  function currentPanes(): PaneView[] {
    return paneViews(store.getState());
  }
  /** Whether what is typed now reaches somebody. */
  function isLive(sessionId: string): boolean {
    return paneOfSession(store.getState(), sessionId)?.status.s === "connected";
  }
  const menuHandlerRef = useRef<(commandId: string) => void>(() => undefined);
  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  const paneKeyRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  const commandEcho = useRef(new CommandEcho());
  const lockedRef = useRef(!status.unlocked);
  lockedRef.current = !status.unlocked;

  useEffect(() => {
    void initNativeMetalSupport();
    void getAppVersion()
      .then(setAppVersion)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    listAgents()
      .then(setAgents)
      .catch((reason: unknown) => setError(String(reason)));
    // Without it a path is written out.
    localHome().then(
      (home) => (localHomes.current[0] = home),
      () => undefined,
    );
    void refreshRunningSessions().catch((reason: unknown) =>
      setError(String(reason)),
    );
    let cancelled = false;
    const unlisten: (() => void)[] = [];
    const keep = (fn: () => void): void => {
      if (cancelled) fn();
      else unlisten.push(fn);
    };
    void onHostKeyPrompt(hostKeyPrompts.ask).then(keep);
    void onHostKeyPromptOver((promptId) =>
      hostKeyPrompts.over(promptId, performance.now()),
    ).then(keep);
    void onPlainShell((sessionId) => showPlainHint(sessionId)).then(keep);
    void onSyncStarted(() => setSyncing(true)).then(keep);
    void onSyncSettled(() => {
      setSyncing(false);
      void syncStatus()
        .then(setSyncInfo)
        .catch(() => undefined);
    }).then(keep);
    void onSyncCompleted(() => {
      void listHosts()
        .then(setHosts)
        .catch((reason: unknown) => setError(String(reason)));
      void listProjects()
        .then(setProjects)
        .catch((reason: unknown) => setError(String(reason)));
      void refreshRunningSessions().catch((reason: unknown) =>
        setError(String(reason)),
      );
    }).then(keep);
    return () => {
      cancelled = true;
      for (const stop of unlisten) stop();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    hearsTerminals.current = onTerminalEvent((sessionId, event) => {
      store.events.deliver(sessionId, event);
    }).then((fn) => {
      if (cancelled) {
        fn();
        return;
      }
      unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [store]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void onTunnelChanged((status) => {
      void showTunnels(status.sessionId);
    }).then((fn) => {
      if (cancelled) {
        fn();
        return;
      }
      unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${SURFACE_NAV_EXPAND_MIN_PX}px)`);
    const onChange = () => setRailCollapsed(!mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!status.unlocked) return;
    void syncStatus()
      .then(setSyncInfo)
      .catch(() => undefined);
  }, [status.unlocked]);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const onChange = () => {
      setNarrow(mq.matches);
      setDrawerOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // A list that did not come is not an empty one: the tabs would find nothing
  // in it that they belong to, and the note of them would be gone.
  useEffect(() => {
    if (!status.unlocked) return;
    const failed = (reason: unknown): void => {
      if (!refusedByLock(reason)) setError(String(reason));
    };
    if (!hostsLoaded) {
      listHosts().then((list) => {
        setHosts(list);
        setHostsLoaded(true);
      }, failed);
    }
    if (!projectsLoaded) {
      listProjects().then((list) => {
        setProjects(list);
        setProjectsLoaded(true);
      }, failed);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.unlocked]);

  useEffect(() => {
    if (!status.unlocked) return;

    let timer: number | undefined;
    function refreshFromSync(): void {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void syncNow()
          .then(() => Promise.all([listHosts(), listProjects()]))
          .then(([nextHosts, nextProjects]) => {
            setHosts(nextHosts);
            setProjects(nextProjects);
            return refreshRunningSessions();
          })
          .catch(() => undefined);
      }, 500);
    }

    function onVisibility(): void {
      if (document.visibilityState === "visible") refreshFromSync();
    }
    function onFocus(): void {
      refreshFromSync();
    }

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
  }, [status.unlocked]);

  /** Terminals on hosts that showed their newest rows when the vault was locked. */
  const atBottomAtLock = useRef(new Set<string>());
  /** Sizes that a shell behind the lock screen could not be told. */
  const sizesAtLock = useRef(new Map<string, { cols: number; rows: number }>());

  // The tabs hear of it at once, and not with the next render: the backend ends
  // the connections right after it has said so, and those ends are no news.
  useEffect(() => {
    const tell = (locked: boolean): void => {
      noteVaultLocked(locked);
      store.dispatch({ t: locked ? "lock" : "unlock" });
    };
    const listening = [
      onVaultLocked(() => tell(true)),
      onVaultStatus(({ unlocked }) => tell(!unlocked)),
    ];
    return () => {
      for (const one of listening) void one.then((stop) => stop()).catch(() => undefined);
    };
  }, [store]);

  const tabAtLock = useRef<string | undefined>(undefined);
  useEffect(() => {
    noteVaultLocked(!status.unlocked);
    if (!status.unlocked) {
      tabAtLock.current = appMode === "workspace" ? store.getState().active : undefined;
      // Every tab stays. Shells on this computer live on behind the lock
      // screen, and those on hosts are waited for until the unlock.
      store.dispatch({ t: "lock" });
      setAppMode("launcher");
      hostKeyPrompts.clear();
      closer.cancel();
      setSessionsHost(undefined);
      setMissedOutput(undefined);
      setTabNote(undefined);
      setEditor(undefined);
      setImportOpen(false);
      setPendingDelete(undefined);
      setPaletteOpen(false);
      setSettingsOpen(false);
      setDrawerOpen(false);
    } else {
      store.dispatch({ t: "unlock" });
      for (const [sessionId, { cols, rows }] of sizesAtLock.current) {
        if (isLive(sessionId)) void resizeTerminal(sessionId, cols, rows).catch(() => undefined);
      }
      sizesAtLock.current.clear();
      void vaultSetIdleLockSecs(getIdleLockSecs()).catch(() => undefined);
      // Back to the tab the lock came down on, if it is still there.
      const { active } = store.getState();
      const back = active !== undefined && active === tabAtLock.current;
      if (back || getLandingPref() === "workspace") setAppMode("workspace");
    }
    // Only a change of the lock is of interest, whatever the mode is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.unlocked, store, hostKeyPrompts, closer]);

  // Without a tab there is nothing to see but the launcher. Sessions that
  // hosts keep are not touched by that.
  const hadTabs = useRef(false);
  useEffect(() => {
    if (tabs.length === 0 && hadTabs.current) goLauncher();
    hadTabs.current = tabs.length > 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs.length === 0]);

  // Waiting makes no sense any more once the network is there again.
  useEffect(() => {
    const onOnline = () => {
      if (!lockedRef.current) store.dispatch({ t: "networkBack" });
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [store]);

  function handleRailNav(nav: RailNavId): void {
    setRailNav(nav);
    if (nav === "overview") {
      setLauncherSection("all");
      closeSurface();
      goLauncher();
      return;
    }
    if (nav === "hosts" || nav === "projects") {
      setLauncherSection(nav);
      closeSurface();
      goLauncher();
      return;
    }
    if (nav === "identities") {
      openSurface("identities");
      return;
    }
    if (nav === "assist") {
      openSurface("assist");
      return;
    }
    setActiveSurface(null);
    if (appMode === "workspace") {
      goLauncher();
    }
  }

  // --- The tabs of the last run, and of a page that is gone ----------------
  /** `asked`: what is open in the backend is on its way. */
  const tabsBegin = useRef<"not yet" | "asked" | "done">("not yet");
  /** The run of the app that the notes of this window are from. Unset before its tabs are back. */
  const [run, setRun] = useState<string>();
  /** Windows that are gone, whose tabs are here now. */
  const goneWindows = useRef<string[]>([]);

  const note =
    run !== undefined &&
    workspaceRecord(workspace, run, {
      directoryOf: actionCwd,
      sizeOf: (paneId) => paneSizes.current.get(paneId) ?? notedSizes.current.get(paneId),
    });
  useEffect(() => {
    if (!status.unlocked || !note) return;
    writeRecord(currentWindowLabel(), note);
    dropRecords(goneWindows.current.splice(0));
  }, [note, status.unlocked]);

  const shownHere =
    run !== undefined &&
    [...Object.values(workspace.panes), ...closedPanes(workspace)]
      .flatMap((pane) => pane.sessionId ?? [])
      .join(" ");
  useEffect(() => {
    if (shownHere === false) return;
    void noteShownSessions(shownHere ? shownHere.split(" ") : []).catch(() => undefined);
  }, [shownHere]);

  useEffect(() => {
    if (tabsBegin.current !== "not yet") return;
    if (!status.unlocked || !hostsLoaded || !projectsLoaded) return;
    tabsBegin.current = "asked";
    void beginTabs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.unlocked, hostsLoaded, projectsLoaded]);

  /**
   * The tabs that this window had. After a relaunch each asks for its session
   * again. When only the page has begun anew, as after its process was ended
   * for want of memory, the sessions are still open: each tab takes its own
   * back, and what no tab has is closed as by closing its tab.
   */
  async function beginTabs(): Promise<void> {
    const label = currentWindowLabel();
    let open: OpenSessionsDto;
    try {
      open = await openSessions();
    } catch (reason) {
      if (lockedRef.current || refusedByLock(reason)) {
        // After the unlock. This window may not have heard of the lock yet.
        tabsBegin.current = "not yet";
        return;
      }
      open = { run: "", windows: [label], sessions: [] };
    }
    const restore = getPref("restoreWorkspace");
    if (!restore) clearAllScrollback();
    // An earlier version has stored what hosts had printed as well.
    for (const { id, location } of projectsRef.current) {
      if (location.kind === "remote") void clearScrollbackSnapshot(id);
    }
    const { records, gone } = readRecords(label, open.windows);
    const { tabs, panes, active, taken, sizes, unclaimed } = revive(records, {
      open,
      hosts: hostsRef.current,
      projects: projectsRef.current,
      restore,
      home: localHomes.current[0],
      localColor: LOCAL_COLOR,
      now: Date.now(),
    });
    for (const { id, kind } of leftOver(unclaimed, store.getState())) ports.current?.close(kind, id);
    // Of use where a pane cannot be measured, such as one behind a zoomed pane.
    // Elsewhere the window decides: it may have another size than it had.
    for (const [paneId, size] of Object.entries(sizes)) notedSizes.current.set(paneId, size);
    const drawAgain: (() => void)[] = [];
    for (const { paneId, sessionId, native } of taken) {
      const pane = panes.find(({ id }) => id === paneId);
      if (!pane || pane.kind === "sftp") continue;
      wireTerminal(paneId, sessionId, native);
      beginHere(pane, sessionId);
      if (native) continue;
      const { cols, rows } = sizes[paneId] ?? readLastPtySize();
      getTerminalInstance(sessionId)?.resize(cols, rows);
      seedSoon(sessionId);
      // Where it was: the shell says it again with its next prompt.
      if (pane.startIn) showDirectory(sessionId, pane.startIn);
      drawAgain.push(() => {
        void redrawTerminal(sessionId, cols, rows)
          .catch(() => undefined)
          .then(() => {
            // The pane may have got its place, and its size, in between.
            const now = paneSizes.current.get(paneId);
            if (now && (now.cols !== cols || now.rows !== rows) && isLive(sessionId)) {
              tellSize(paneId, sessionId, now);
            }
          });
      });
    }
    store.dispatch({ t: "adopt", tabs, panes, active });
    for (const draw of drawAgain) draw();
    // A host that has no tmux said so to the page that is gone.
    const hostsOfTaken = panes.filter(({ kind, sessionId }) => kind === "terminal" && sessionId);
    for (const hostId of new Set(hostsOfTaken.map((pane) => pane.hostId))) {
      void askTools(hostId, []).catch(() => undefined);
    }
    if (tabs.length > 0 && !lockedRef.current) enterWorkspace();
    goneWindows.current = gone;
    tabsBegin.current = "done";
    setRun(open.run);
  }

  /** Say on which computer a session's shell runs, and as whom. */
  function noteWhere(sessionId: string, hostId: string, local: boolean): void {
    setSessionLocal(sessionId, local);
    const user = hostsRef.current.find((host) => host.id === hostId)?.username ?? "";
    setSessionHome(sessionId, local ? localHomes.current : homesOf(user));
  }

  /** Say that the shell of a session runs in tmux, and in which session of it. */
  function noteMux(sessionId: string, { muxName, projectId }: Pane): void {
    setSessionMultiplexed(sessionId, true);
    // Control mode already has every byte. Asking tmux for the rows it drew
    // would put the old holes back.
    if (isControlSession(sessionId)) return;
    setSessionMux(sessionId, muxName ?? (projectId ? muxSessionName(projectId) : null));
  }

  /** A session that is open already comes to a terminal of this window. */
  function beginHere(pane: Pane, sessionId: string): void {
    noteWhere(sessionId, pane.hostId, pane.kind === "local");
    if (pane.muxName || pane.projectId) {
      if (getTmuxControl()) noteControlSession(sessionId);
      noteMux(sessionId, pane);
    }
    shellsSince.current.set(sessionId, Date.now());
    void attachOutput(sessionId);
    void showTunnels(sessionId);
  }

  function adoptTransfer(transfer: WorkspaceTransfer): void {
    const { tabs: moved, active, type } = transfer;
    const panes = heldByLock(transfer);
    for (const pane of panes) {
      const { sessionId } = pane;
      if (pane.kind === "sftp" || !sessionId) continue;
      // Also one without a connection: it may get its session back here.
      wireTerminal(pane.id, sessionId);
      beginHere(pane, sessionId);
      if (pane.status.s !== "connected") {
        neverDrawn.current.add(sessionId);
        continue;
      }
      // First what it showed before, then what comes from now on.
      store.events.hold(sessionId);
      onTheirWay.current.set(sessionId, undefined);
    }
    store.dispatch({ t: "adopt", tabs: moved, panes, active });
    // The new window is there for this tab. The main one shows what it showed.
    if (type === "adopt" && !lockedRef.current) enterWorkspace();
  }

  /** The other window has written down what its terminals showed. It goes first. */
  function showTransferred({ panes }: WorkspaceTransfer, texts: Record<string, TerminalText>): void {
    for (const { id: paneId, sessionId } of panes) {
      if (!sessionId) continue;
      const terminal = getTerminalInstance(sessionId);
      const { text, places, ...before } = texts[sessionId] ?? { text: "", places: [], ...readLastPtySize() };
      let wanted = onTheirWay.current.get(sessionId);
      if (!onTheirWay.current.has(sessionId)) {
        // It has no connection. One that has come meanwhile has drawn already.
        if (!terminal || !text || isLive(sessionId) || !neverDrawn.current.delete(sessionId)) continue;
        wanted = { cols: terminal.cols, rows: terminal.rows };
      }
      const goOn = (): void => {
        const size = onTheirWay.current.get(sessionId) ?? wanted ?? before;
        const held = onTheirWay.current.delete(sessionId);
        terminal?.resize(size.cols, size.rows);
        if (!held) return;
        // Only now its program hears of the size that it has in this window.
        tellSize(paneId, sessionId, size);
        seedSoon(sessionId);
        store.events.handOver(sessionId);
      };
      if (!terminal) {
        goOn();
        continue;
      }
      if (text) {
        // At the width it was written for, or its lines would break elsewhere.
        terminal.resize(before.cols, before.rows);
        if (onTheirWay.current.has(sessionId)) onTheirWay.current.set(sessionId, wanted);
        writeTerminal(sessionId, new TextEncoder().encode(text));
      }
      terminal.write("", () => {
        if (text) takePlaces(sessionId, places ?? []);
        goOn();
      });
    }
  }

  useEffect(() => {
    let stop: (() => void) | undefined;
    let over = false;
    void hearsTerminals.current?.then(() => {
      if (over) return;
      stop = receiveTransfers({
        take: adoptTransfer,
        marked: ({ panes }) => {
          for (const { sessionId } of panes) if (sessionId) store.events.dropHeld(sessionId);
        },
        content: showTransferred,
      });
    });
    return () => {
      over = true;
      stop?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A tab that has come back to the agent of a project goes by what that says.
  useEffect(() => {
    for (const { projectId, sessionId } of Object.values(workspace.panes)) {
      if (!projectId || !sessionId || ptyToRunning.current.has(sessionId)) continue;
      const running = runningSessions.find((session) => session.projectId === projectId);
      if (running) ptyToRunning.current.set(sessionId, running.id);
    }
  }, [runningSessions, workspace.panes]);

  /** Asks which tunnels of a session are up. */
  async function showTunnels(sessionId: string): Promise<void> {
    const list = await tunnelList(sessionId).catch(() => undefined);
    if (!list) return;
    const active = list.filter((t) => t.state === "active").map((t) => t.tunnelId);
    setTunnelActiveBySession((current) => ({ ...current, [sessionId]: active }));
  }

  /** Gives tabs of this window to another one: how they are now, and what they show. */
  function tabsToGive(pick: () => readonly TabState[]): TabSource {
    let given: readonly Pane[] = [];
    return {
      tabs: () => {
        const tabs = pick();
        const { panes, active } = store.getState();
        // The other window hears of a directory only with the next prompt.
        given = tabs.flatMap((tab) =>
          tabPaneIds(tab).map((id) => ({ ...panes[id], startIn: startsIn(panes[id], actionCwd) })),
        );
        return tabs.length > 0 ? { tabs, panes: given, active } : undefined;
      },
      content: () => {
        const ids = given.flatMap((pane) => (pane.kind === "sftp" ? [] : (pane.sessionId ?? [])));
        for (const id of ids) store.events.hold(id);
        return terminalTexts(ids);
      },
    };
  }

  useEffect(() => {
    if (isMainWindow()) return;

    let unlisten: (() => void) | undefined;
    let closing = false;

    void onCurrentWebviewCloseRequested(async ({ preventDefault, destroy }) => {
      preventDefault();
      // It takes a moment to hand the tabs over, and they go only once.
      if (closing) return;
      closing = true;

      const { panes } = store.getState();
      const given =
        Object.keys(panes).length === 0 ||
        (await sendTabs({ type: "reclaim" }, tabsToGive(() => store.getState().tabs), ADOPTED_LIMIT_MS));
      // From here on its tabs are noted by the main window. If that did not
      // answer, the note of this one brings them back with the next launch.
      setRun(undefined);
      if (given) dropRecords([currentWindowLabel()]);
      for (const pane of Object.values(store.getState().panes)) {
        if (!pane.sessionId) continue;
        // One that has connected meanwhile is not known to the main window.
        const late = panes[pane.id]?.sessionId !== pane.sessionId;
        if (!given || late) ports.current?.close(pane.kind, pane.sessionId);
        if (pane.kind === "sftp") continue;
        disposeTerminal(pane.sessionId);
        store.events.forget(pane.sessionId);
      }
      // A closed tab cannot come back any more. What becomes of its shell has
      // been decided; a question that is still open has decided nothing.
      closer.cancel();
      for (const { id } of store.getState().closed ?? []) store.dispatch({ t: "letGo", id });

      await destroy();
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      unlisten?.();
    };
  }, []);

  function toggleRail(): void {
    // What a narrow window shows for a moment is not the choice for a wide one.
    if (narrow) {
      const from = document.activeElement;
      if (!drawerOpen) drawerFrom.current = from instanceof HTMLElement ? from : null;
      setDrawerOpen(!drawerOpen);
      return;
    }
    // Warp-style: ⌘B / titlebar button fully shows or hides the sidebar.
    setRailHidden((value) => {
      localStorage.setItem("tethra.railHidden", value ? "0" : "1");
      return !value;
    });
  }

  /**
   * Starts to listen to a session. With a project, what its last terminal
   * showed is written first, and the new output after it. With `inPlace` the
   * terminal has what its last connection brought, and that decides when it
   * gets what the new one brings.
   */
  async function attachOutput(
    sessionId: string,
    projectId?: string,
    inPlace?: (deliver: (event: TerminalEvent) => void) => Reconnecting,
  ): Promise<void> {
    const pending: TerminalEvent[] = [];
    let ready = !projectId;

    function applyPtyAttention(
      ptyId: string,
      next: SessionAttention,
      source: string,
    ): void {
      setPtyAttention((current) => {
        const merged = mergeAttention(current[ptyId], next, source);
        if (
          current[ptyId]?.state === merged.state &&
          current[ptyId]?.message === merged.message
        ) {
          return current;
        }
        return { ...current, [ptyId]: merged };
      });

      const runningId = ptyToRunning.current.get(ptyId);
      if (!runningId) return;
      setSessionAttention((current) => {
        const merged = mergeAttention(current[runningId], next, source);
        if (
          current[runningId]?.state === merged.state &&
          current[runningId]?.message === merged.message
        ) {
          return current;
        }
        const session = runningSessionsRef.current.find((s) => s.id === runningId);
        if (merged.state !== current[runningId]?.state && merged.state !== "running") {
          // What a program says is not for whoever is in front of the lock screen.
          const locked = vaultIsLocked();
          void maybeNotifyAttention({
            state: merged.state,
            title: locked ? "Locked" : (session?.projectName ?? "Agent"),
            body: locked ? "Activity in a terminal" : undefined,
            message: merged.message,
            runningSessionId: runningId,
          });
        }
        return { ...current, [runningId]: merged };
      });
    }

    const handle = (event: TerminalEvent) => {
      if (event.kind === "data") {
        reattachSeeds.current.get(sessionId)?.noteOutput();
        const bytes = decodeBase64(event.data);
        if (notePlainOutput(sessionId, bytes)) showPlainHint(sessionId);
        writeTerminal(sessionId, bytes);
        appendTranscript(sessionId, bytes);
      } else if (event.kind === "block") {
        if (event.integration) {
          clearPlainShell(sessionId);
          dismissNotice(sessionId, PLAIN_SHELL_KEY);
        }
        reattachSeeds.current.get(sessionId)?.noteShellMark();
        const exitCode = event.exit_code;
        deliverBlockEvent(sessionId, event);
        if (typeof exitCode === "number") {
          lastExitCodes.current.set(sessionId, exitCode);
        }
        if (event.phase === "commandEnd" && typeof exitCode === "number") {
          applyPtyAttention(sessionId, {
            // Who stops a command with Ctrl+C knows that it has ended.
            state: exitCode === 0 || exitCode === 130 ? "done" : "failed",
            message: undefined,
          }, "exit");
        } else if (
          event.phase === "commandStart" ||
          event.phase === "outputStart"
        ) {
          applyPtyAttention(sessionId, { state: "running" }, "activity");
        }
      } else if (event.kind === "cwd" || event.kind === "branch") {
        deliverPlace(sessionId, event);
      } else if (event.kind === "attention") {
        // Waiting banner + desktop notify share this path. Ignore silence —
        // only BEL / OSC 9 / OSC 777 (sources bel|osc) arm waiting.
        if (event.source === "silence") {
          return;
        }
        if (event.source === "bel") {
          const runningId = ptyToRunning.current.get(sessionId);
          const running = runningSessionsRef.current.find((s) => s.id === runningId);
          if (running) watchPoll.current?.rang(running.hostId, running.muxSession);
        }
        // A bare BEL is only agent attention when an agent is actually
        // running here (project session, an agent the app started, or a known
        // agent CLI in the current block). Shell bells — tab-completion, ^G — must never
        // raise the "Waiting for you" banner on a plain terminal.
        if (
          event.source === "bel" &&
          !ptyToRunning.current.has(sessionId) &&
          !getTuiState(sessionId)?.agentLaunched &&
          !sessionRunsAgentCommand(sessionId)
        ) {
          return;
        }
        applyPtyAttention(
          sessionId,
          {
            state: event.state,
            message: event.message ?? undefined,
          },
          event.source,
        );
      } else if (event.kind === "closed") {
        reattachSeeds.current.get(sessionId)?.cancel();
        // Where tmux keeps the session, what ran in it goes on.
        if (event.end.kind === "exited" && !event.end.mux_alive) endTerminalBlocks(sessionId);
        store.dispatch({
          t: "ended",
          sessionId,
          at: Date.now(),
          end: event.end,
          closeOnExit: getPref("closeTabOnExit"),
          left: shellWasLeft(sessionId),
          typed: wasTypedIn(sessionId),
        });
      }
    };

    if (inPlace) reconnects.current.set(sessionId, inPlace(handle));
    else reconnects.current.delete(sessionId);
    store.events.listen(sessionId, (event) => {
      if (!ready) {
        pending.push(event);
        return;
      }
      const reconnecting = reconnects.current.get(sessionId);
      if (reconnecting) reconnecting.take(event);
      else handle(event);
    });

    if (projectId) {
      await restoreProjectScrollback(sessionId, projectId);
      ready = true;
      for (const event of pending) {
        handle(event);
      }
    }
  }

  function askAssist(sessionId: string, selection?: string | null): void {
    const terminal = getTerminalInstance(sessionId);
    const picked = (selection ?? (terminal ? selectedText(sessionId, terminal) : "")).trim();
    openAssist({
      sessionId,
      mode: picked ? "explain" : "command",
      prompt: picked,
      includeOutput: picked.length > 0,
    });
  }

  function appendTranscript(sessionId: string, bytes: Uint8Array): void {
    const chunk = transcriptDecoder.decode(bytes);
    noteTerminalOutput(sessionId, chunk);
    const prev = transcripts.current.get(sessionId) ?? "";
    const next = (prev + chunk).slice(-16_384);
    transcripts.current.set(sessionId, next);
  }

  // Opening a PTY at the wrong size and resizing after attach forces a full
  // tmux redraw that duplicates restored content into scrollback — open at
  // the size the terminal pane actually uses.
  function readLastPtySize(): { cols: number; rows: number } {
    try {
      const raw = localStorage.getItem("tethra.ptySize");
      if (raw) {
        const v = JSON.parse(raw) as { cols?: number; rows?: number };
        if (
          typeof v.cols === "number" &&
          typeof v.rows === "number" &&
          v.cols > 20 &&
          v.rows > 5
        ) {
          return { cols: Math.min(v.cols, 500), rows: Math.min(v.rows, 200) };
        }
      }
    } catch {
      // storage unavailable — fall through
    }
    return { cols: 120, rows: 32 };
  }

  function saveLastPtySize(cols: number, rows: number): void {
    try {
      localStorage.setItem("tethra.ptySize", JSON.stringify({ cols, rows }));
    } catch {
      // storage unavailable — ignore
    }
  }

  async function resolveNativeOpenOpts(): Promise<{
    nativeEngine: boolean;
    nativeConfig?: NativeTerminalConfig;
  }> {
    await initNativeMetalSupport();
    if (!shouldUseNativeMetal()) {
      return { nativeEngine: false };
    }
    return {
      nativeEngine: true,
      nativeConfig: currentNativeTerminalConfig(),
    };
  }

  function wireTerminal(paneId: string, sessionId: string, useNative = false): void {
    const callbacks = {
      onInput: (data: Uint8Array) => {
        // Nobody is there to read it, and nobody may get it later either.
        if (!isLive(sessionId)) return;
        void sendTerminalInput(sessionId, data).catch((reason: unknown) => {
          // Behind the lock screen only the terminal's own answers are taken.
          if (!lockedRef.current) writeTerminalMessage(sessionId, `Input error: ${String(reason)}`);
        });
      },
      onResize: (cols: number, rows: number) => {
        // The notice of a lost connection takes another height than what it
        // stands for. The next session gets the size the last one had.
        if (!isLive(sessionId)) return;
        if (onTheirWay.current.has(sessionId)) onTheirWay.current.set(sessionId, { cols, rows });
        else tellSize(paneId, sessionId, { cols, rows }, useNative);
      },
      onCwd: (cwd: string) => {
        store.dispatch({ t: "noteSession", sessionId, facts: { cwd } });
      },
      onGitBranch: (gitBranch: string) => {
        store.dispatch({ t: "noteSession", sessionId, facts: { gitBranch } });
      },
    };
    if (useNative) {
      registerNativeMetalSession(sessionId, callbacks);
    } else {
      createTerminal(sessionId, callbacks);
    }
    setBlockRerunHandler(sessionId, (command) => {
      insertToolCommand(sessionId, command, false);
    });
  }

  /** The terminal has another size, and the program in it is told. */
  function tellSize(
    paneId: string,
    sessionId: string,
    { cols, rows }: { cols: number; rows: number },
    native = false,
  ): void {
    paneSizes.current.set(paneId, { cols, rows });
    saveLastPtySize(cols, rows);
    reconnects.current.get(sessionId)?.resized({ cols, rows });
    if (native) return;
    if (lockedRef.current) sizesAtLock.current.set(sessionId, { cols, rows });
    else void resizeTerminal(sessionId, cols, rows).catch(() => undefined);
  }

  /** Brings a pane and its tab to the front. A split stays as it is. */
  function activatePane(paneId: string): void {
    store.dispatch({ t: "focusPane", id: paneId });
  }

  function enterWorkspace(): void {
    // The Tunnels/Files pickers render over the workspace while railNav
    // points at them — entering the workspace means the user wants their
    // session panes, so always clear the overlay (opening an SFTP browser
    // left the Files picker stacked on top of it).
    setRailNav((nav) =>
      nav === "files" || nav === "tunnels" ? "hosts" : nav,
    );
    // So does any other page that stands in their place.
    setActiveSurface(null);
    setAppMode("workspace");
  }

  function openSettings(section: SettingsSectionId | string = "general"): void {
    const surface = surfaceForSettingsSection(section);
    if (surface) {
      openSurface(surface);
      return;
    }
    showSettings(settingsTarget(section).section);
  }

  function showSettings(section: SettingsSectionId): void {
    setSettingsSection(section);
    setActiveSurface(null);
    setSettingsOpen(true);
  }

  // Something in the app asked for a row of Settings while it was closed, a
  // notice for example. The dialog goes to the row by itself once it is open.
  useEffect(
    () =>
      onOpenSettings((target) => {
        if (!status.unlocked) return false;
        showSettings(target.section);
      }),
    [status.unlocked],
  );

  // The "Settings" button of a terminal's notice leads to the row it names.
  useEffect(() => {
    bindSettingsOpener((row) => void openSettingsAt(row));
    return () => bindSettingsOpener(undefined);
  }, []);

  function openSurface(surface: SurfaceId): void {
    setSettingsOpen(false);
    setPaletteOpen(false);
    setActiveSurface(surface);
    if (surface === "identities") setRailNav("identities");
    if (surface === "assist") setRailNav("assist");
  }

  function closeSurface(): void {
    setActiveSurface(null);
    if (railNav === "identities" || railNav === "assist") {
      setRailNav("hosts");
    }
  }

  /** View change only — never kills PTYs or remote mux sessions. */
  function goLauncher(): void {
    setAppMode("launcher");
    closeAssist();
    store.dispatch({ t: "unzoom" });
    if (!activeSurface) {
      setRailNav("hosts");
    }
  }

  /** Comes back when the text is at the shell, or when it is not going there. */
  async function pasteIntoTerminal(sessionId: string, text: string): Promise<void> {
    if (!isLive(sessionId)) return;
    // Debounce: macOS may deliver both Edit→Paste and DOM paste / keydown.
    const now = Date.now();
    if (now - lastTerminalPasteAt < 80) return;
    lastTerminalPasteAt = now;
    // A native terminal says itself why a paste did not go through.
    await pasteTerminalText(sessionId, text).catch(() => undefined);
  }

  function isEditableField(el: Element | null): boolean {
    if (!el || !(el instanceof HTMLElement)) return false;
    // xterm's hidden textarea and PromptPanel's mirrored input are terminal
    // surfaces, NOT ordinary form fields — ⌘C / ⌘V must route to the terminal.
    if (el.closest(".xterm")) return false;
    if (el.hasAttribute("data-tethra-prompt-input")) return false;
    return (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el.isContentEditable
    );
  }

  /** Text selected in a dialog. Copy means that, not what the terminal behind has selected. */
  function dialogSelection(): string {
    const selection = window.getSelection();
    const node = selection?.anchorNode;
    const element = node instanceof Element ? node : node?.parentElement;
    return element?.closest('[role="dialog"]') ? (selection?.toString() ?? "") : "";
  }

  function setNativeInputValue(
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string,
    caret: number,
  ): void {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
    el.setSelectionRange(caret, caret);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** The tabs fill the window: no launcher and no page in their place. */
  const panesVisible =
    appMode === "workspace" &&
    activeSurface === null &&
    railNav !== "tunnels" &&
    railNav !== "files";

  /** A dialog is in front of everything else. */
  const pageDialogOpen =
    paletteOpen ||
    settingsOpen ||
    aboutOpen ||
    Boolean(prompt) ||
    Boolean(closeAsked) ||
    Boolean(sessionsHost) ||
    Boolean(editor) ||
    Boolean(projectEditor) ||
    Boolean(pendingDelete) ||
    Boolean(pendingDeleteProject) ||
    importOpen;
  const dialogOpen = drawerOpen || pageDialogOpen;

  // A dialog that opens takes the drawer's place.
  useEffect(() => {
    if (pageDialogOpen) setDrawerOpen(false);
  }, [pageDialogOpen]);

  // When the drawer closes, the session on screen gets the keyboard; on the
  // other pages it goes back to where it was before the drawer opened. A
  // dialog that has just opened keeps it.
  const drawerWasOpen = useRef(false);
  useEffect(() => {
    const closed = drawerWasOpen.current && !drawerOpen;
    drawerWasOpen.current = drawerOpen;
    if (!closed || pageDialogOpen || !status.unlocked) return;
    const pane = appMode === "workspace" ? currentPane() : undefined;
    if (pane && pane.kind !== "sftp") {
      // Once the click or key is over, and not from a field that has opened
      // meanwhile: Find and Assist take the keyboard for themselves.
      setTimeout(() => {
        if (!isEditableField(document.activeElement)) focusSessionInput(pane.sessionId);
      }, 0);
    } else if (drawerFrom.current?.isConnected) drawerFrom.current.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawerOpen]);

  /**
   * For a command that opens a field under the drawer. The drawer closes at
   * once, not with the next rendering: as long as it is open it takes the
   * keyboard back from a field that asks for it.
   */
  function leaveDrawer(): void {
    if (drawerOpen) flushSync(() => setDrawerOpen(false));
  }

  /** Find, in the chosen blocks where some are chosen. A bar that is open for
   * everything already is told by the second call. */
  function showFind(sessionId: string): void {
    setFindSessionId(sessionId);
    openFind(sessionId);
  }

  /**
   * The terminal that a command or a key acts on. Not one that a page or a
   * dialog hides: what was pasted there, cleared or run, nobody would see. Nor
   * one under the drawer, for whatever leaves that open (`staysOpen`).
   */
  function terminalInView(staysOpen: boolean): PaneView | undefined {
    const pane = status.unlocked ? currentPane() : undefined;
    if (!pane || pane.kind === "sftp") return undefined;
    const hidden = !panesVisible || pageDialogOpen || (drawerOpen && staysOpen);
    return hidden ? undefined : pane;
  }

  function handleMenuCommand(commandId: string): void {
    if (!status.unlocked && !worksWhileLocked(commandId)) return;
    if (!staysInDrawer(commandId)) setDrawerOpen(false);
    // Behind the lock screen no session is the one the user works in.
    const active = status.unlocked ? currentPane() : undefined;
    const terminal = terminalInView(staysInDrawer(commandId));
    const beside = paneDirectionOf(commandId);
    if (beside) {
      if (terminal) goToPaneBeside(beside);
      return;
    }

    switch (commandId) {
      case "app.settings":
        openSettings("general");
        break;
      case "app.lock":
        void lockNow();
        break;
      case "app.check_updates":
        void updateCheck()
          .then((info) => {
            if (info.available) {
              setError(
                `Update available: ${info.version ?? "new version"}. Use the update banner to install.`,
              );
            } else {
              setError("You're on the latest version.");
            }
          })
          .catch((reason: unknown) => setError(String(reason)));
        break;
      case "file.new_terminal":
        openTabLikeActive();
        break;
      case "file.new_local":
        openLocal();
        break;
      case "file.new_window":
        openNewWindow();
        break;
      case "file.open_project":
        goLauncher();
        setPaletteOpen(true);
        break;
      case "file.import_ssh":
        setImportOpen(true);
        break;
      case "file.close_tab":
        // Only what can be seen: from the launcher, a settings page or a
        // dialog it would end a shell nobody is looking at.
        if (active && panesVisible && !dialogOpen) closePane(active.id);
        break;
      case "file.reopen_tab":
        if (!dialogOpen) reopenClosed();
        break;
      case "edit.copy": {
        if (active && promptEditorCommand(active.sessionId, "copy")) break;
        const el = document.activeElement;
        if (document.hasFocus() && isEditableField(el)) {
          let selected = "";
          if (
            el instanceof HTMLInputElement ||
            el instanceof HTMLTextAreaElement
          ) {
            const start = el.selectionStart ?? 0;
            const end = el.selectionEnd ?? 0;
            if (end > start) selected = el.value.slice(start, end);
          }
          if (!selected) {
            selected = window.getSelection()?.toString() ?? "";
          }
          if (selected) {
            void writeClipboardText(selected).then((ok) => {
              if (!ok) setError("Couldn't copy to the clipboard.");
            });
            break;
          }
        }
        const domSelection = window.getSelection()?.toString() ?? "";
        if (domSelection && (!terminal || dialogSelection())) {
          void writeClipboardText(domSelection);
          break;
        }
        if (terminal) {
          const { sessionId } = terminal;
          // What Cmd+C does, also when the menu takes the keys first.
          if (hasChoice(sessionId) && !domSelection && !getTerminalSelectionForCopy(sessionId)) {
            void copyChosen(sessionId, "copyBlock");
          } else void copyTerminalSelection(sessionId);
        }
        break;
      }
      case "edit.paste": {
        if (active && promptEditorCommand(active.sessionId, "paste")) break;
        const el = document.activeElement;
        if (document.hasFocus() && isEditableField(el)) {
          void readClipboardText().then((text) => {
            if (!text) return;
            if (
              el instanceof HTMLInputElement ||
              el instanceof HTMLTextAreaElement
            ) {
              const start = el.selectionStart ?? el.value.length;
              const end = el.selectionEnd ?? el.value.length;
              const next =
                el.value.slice(0, start) + text + el.value.slice(end);
              setNativeInputValue(el, next, start + text.length);
            } else {
              document.execCommand("insertText", false, text);
            }
          });
          break;
        }
        if (terminal) {
          void readClipboardText().then((text) => {
            if (!text) return;
            void pasteIntoTerminal(terminal.sessionId, text);
          });
        }
        break;
      }
      case "edit.select_all": {
        // In a field it means the text there, and so it does in the prompt box
        // once something is typed.
        const el = document.activeElement;
        const field =
          el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
        if (document.hasFocus() && field && !field.closest(".xterm")) {
          if (field.value || isEditableField(field)) {
            field.select();
            break;
          }
        }
        const dialog = el?.closest('[role="dialog"], [role="alertdialog"]');
        if (dialog) {
          window.getSelection()?.selectAllChildren(dialog);
          break;
        }
        if (terminal) selectAllInTerminal(terminal.sessionId);
        break;
      }
      case "view.toggle_sidebar":
        toggleRail();
        break;
      case "view.launcher":
        goLauncher();
        break;
      case "view.split_right":
        if (terminal) splitPane("horizontal");
        break;
      case "view.split_down":
        if (terminal) splitPane("vertical");
        break;
      case "view.zoom_pane":
        toggleZoom();
        break;
      case "view.text_bigger":
        zoomTerminal(1);
        break;
      case "view.text_smaller":
        zoomTerminal(-1);
        break;
      case "view.text_actual_size":
        zoomTerminal(0);
        break;
      case "terminal.clear":
        if (terminal) clearTerminal(terminal.sessionId);
        break;
      case "terminal.find":
        leaveDrawer();
        if (terminal) showFind(terminal.sessionId);
        break;
      case "terminal.reset":
        if (terminal) resetTerminal(terminal.sessionId);
        break;
      case "terminal.assist":
        leaveDrawer();
        if (terminal) askAssist(terminal.sessionId);
        break;
      case "terminal.rerun_last":
        if (terminal) void rerunLastBlock(terminal.sessionId);
        break;
      case "go.palette":
        setPaletteOpen(true);
        break;
      case "go.next_tab":
      case "go.prev_tab": {
        const { tabs: list, active: front } = store.getState();
        const step = commandId === "go.next_tab" ? 1 : list.length - 1;
        const index = Math.max(0, list.findIndex((tab) => tab.id === front));
        const next = list[(index + step) % list.length];
        if (next) selectPane(next.focus);
        break;
      }
      case "help.docs":
        void openExternal(
          "https://github.com/AnthonyFiset/Tethra/blob/main/HANDOFF.md",
        ).catch((reason: unknown) => setError(String(reason)));
        break;
      case "help.shortcuts":
        setPaletteOpen(true);
        break;
      case "help.issue":
        void openExternal(
          "https://github.com/AnthonyFiset/Tethra/issues",
        ).catch((reason: unknown) => setError(String(reason)));
        break;
      case "help.release_notes":
        void openExternal(
          "https://github.com/AnthonyFiset/Tethra/releases",
        ).catch((reason: unknown) => setError(String(reason)));
        break;
      default:
        break;
    }
  }
  menuHandlerRef.current = handleMenuCommand;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let gone = false;
    void onMenuCommand((commandId) => {
      // Multi-window safety: macOS broadcasts menu-command globally; only the
      // currently focused window (either WKWebView or a native Metal NSView
      // inside this window) should act on Copy/Paste, Close Tab, etc.
      if (!document.hasFocus() && !isNativeMetalFocusedInWindow()) return;
      personActed();
      if (!commandEcho.current.accept(commandId, "menu", performance.now())) return;
      menuHandlerRef.current(commandId);
    }).then((fn) => {
      // Too late to be undone below, and a command would be carried out twice.
      if (gone) fn();
      else unlisten = fn;
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    bindNativeGlobalHandlers({
      onFocus: (sessionId) => activateSession(sessionId),
      onAction: (sessionId, action) => {
        if (lockedRef.current) return;
        switch (action.kind) {
          case "assist":
            activateSession(sessionId);
            askAssist(sessionId);
            break;
          case "find":
            setFindSessionId(sessionId);
            break;
          case "splitRight":
            activateSession(sessionId);
            runMenuShortcut("view.split_right");
            break;
          case "splitDown":
            activateSession(sessionId);
            runMenuShortcut("view.split_down");
            break;
          case "closeTab":
            activateSession(sessionId);
            runMenuShortcut("file.close_tab");
            break;
          case "zoomDelta":
            zoomTerminal(action.delta > 0 ? 1 : -1);
            break;
          case "zoomReset":
            zoomTerminal(0);
            break;
          case "switchTab": {
            const target = currentPanes()[action.index];
            if (target) selectPane(target.id);
            break;
          }
          default:
            break;
        }
      },
    });
  }, []);

  /** As activatePane, for who knows only the session. */
  function activateSession(sessionId: string): void {
    const pane = paneOfSession(store.getState(), sessionId);
    if (pane) activatePane(pane.id);
  }

  /** Goes to a pane, wherever in the app the user is, and gives it the keys. */
  function selectPane(paneId: string): void {
    const pane = store.getState().panes[paneId];
    if (!pane) return;
    activatePane(paneId);
    enterWorkspace();
    setDrawerOpen(false);
    if (pane.kind !== "sftp") focusTerminal(viewOf(pane).sessionId);
  }

  /** As selectPane, and a pane that has lost its session gets it back or a new one. */
  function returnToPane(paneId: string): void {
    selectPane(paneId);
    store.dispatch({ t: "retryNow", id: paneId });
  }

  const openHostIds = useMemo(() => {
    const ids = new Set<string>();
    for (const tab of tabs) {
      if (tab.hostId && tab.hostId !== "local") ids.add(tab.hostId);
    }
    return ids;
  }, [tabs]);

  function openAgentOnHost(host: HostSummaryDto): void {
    const related = projects
      .filter(
        (project) =>
          project.location.kind === "remote" &&
          project.location.hostId === host.id,
      )
      .sort((a, b) => {
        const aT = a.lastOpened ? Date.parse(a.lastOpened) : 0;
        const bT = b.lastOpened ? Date.parse(b.lastOpened) : 0;
        return bT - aT;
      });
    if (related[0]) {
      openProject(related[0]);
      return;
    }
    setError(`No project on ${host.label} yet — create one to launch an agent.`);
  }

  function handleQuickConnect(target: string): void {
    const draft = parseQuickConnect(target);
    if (!draft) {
      setError("Quick connect expects user@host or user@host:port.");
      return;
    }
    const match = hosts.find(
      (host) =>
        host.username === draft.username &&
        host.hostname === draft.hostname &&
        host.port === draft.port,
    );
    if (match) {
      connect(match);
      return;
    }
    setHostDraft(draft);
    setEditor("new");
  }

  /** Opens a tab for a pane; the store gets it its session. */
  function openTab(pane: Omit<NewPane, "id">): void {
    store.dispatch({
      t: "openTab",
      tabId: crypto.randomUUID(),
      pane: { ...pane, id: crypto.randomUUID() },
      at: Date.now(),
    });
    enterWorkspace();
  }

  function connect(
    host: HostSummaryDto,
    opts?: { forceNew?: boolean; muxName?: string },
  ): void {
    setError(undefined);
    // Focus an already-open terminal for this host unless the caller asks
    // for a new session (tab-strip +, modifier).
    if (!opts?.forceNew) {
      const open = currentPanes().filter(
        (pane) => pane.hostId === host.id && pane.kind === "terminal",
      );
      const existing =
        open.find((pane) => pane.connected) ?? open.find((pane) => !pane.projectId);
      if (existing) {
        returnToPane(existing.id);
        return;
      }
    }
    openTab({
      kind: "terminal",
      hostId: host.id,
      title: host.label,
      color: host.color,
      muxName: opts?.muxName ?? newMuxName(),
      restored: opts?.muxName !== undefined,
    });
  }

  function openLocal(): void {
    setError(undefined);
    const front = paneInFront();
    openTab(shellLike(front?.kind === "local" ? front : undefined));
  }

  /** The pane in front, unless a page stands there. */
  function paneInFront(): PaneView | undefined {
    return panesVisible ? currentPane() : undefined;
  }

  /**
   * Another tab of what is in front: a shell on the same machine. Where nothing
   * is in front that is this one. A connection is only ever made to a host that
   * the user is at.
   */
  function openTabLikeActive(): void {
    setError(undefined);
    openTab(shellLike(paneInFront()));
  }

  /** A shell of its own on the machine of `pane`, in its folder; without one, here. */
  function shellLike(pane: PaneView | undefined): Omit<NewPane, "id" | "sessionId"> {
    const startIn = pane && folderOf(pane);
    if (!pane || pane.hostId === "local") {
      return { kind: "local", hostId: "local", title: "Local", color: LOCAL_COLOR, startIn };
    }
    const host = hosts.find((entry) => entry.id === pane.hostId);
    return {
      kind: "terminal",
      hostId: pane.hostId,
      title: host?.label ?? pane.title,
      color: host?.color ?? pane.color,
      muxName: newMuxName(),
      startIn,
    };
  }

  /**
   * The folder that another shell on the machine of `pane` starts in: that of
   * its project, or the one its own shell has signed for. Nothing where the
   * user wants the home folder.
   */
  function folderOf(pane: PaneView): string | undefined {
    if (getPref("newTabFolder") === "home") return undefined;
    if (pane.projectId) return projects.find(({ id }) => id === pane.projectId)?.location.path;
    return siblingCwd(pane.sessionId) ?? pane.startIn;
  }

  async function openSession(pane: Pane): Promise<Opened> {
    const t0 = performance.now();
    let nativeOpts = await resolveNativeOpenOpts();
    let native = nativeOpts.nativeEngine;
    const size =
      paneSizes.current.get(pane.id) ??
      sizeForPane(pane.id, native) ??
      notedSizes.current.get(pane.id) ??
      readLastPtySize();
    if (pane.kind === "sftp") {
      const { sessionId } = await openSftp(pane.hostId);
      return { sessionId, native: false, multiplexed: false, size };
    }
    if (pane.projectId) {
      return (
        (await reattachProject(pane, size, nativeOpts)) ??
        openProjectSession(pane, size, nativeOpts)
      );
    }
    if (pane.kind === "local") {
      const sessionId = await openLocalTerminal(size.cols, size.rows, pane.startIn, nativeOpts);
      noteWhere(sessionId, pane.hostId, true);
      return { sessionId, native, multiplexed: false, size };
    }
    // A pane whose connection was lost asks for the session it shows, and for
    // the engine that draws it.
    const last = pane.everConnected ? pane.sessionId : undefined;
    if (last && pane.muxName) {
      native = isNativeMetalSession(last);
      nativeOpts = { nativeEngine: native, nativeConfig: nativeOpts.nativeConfig };
      if (native) nativeOpts.nativeConfig ??= currentNativeTerminalConfig();
    }
    const control = getTmuxControl() && Boolean(pane.muxName);
    const opened =
      pane.muxName && (last || pane.restored)
        ? await reopenTerminal(last, pane.hostId, size, pane.muxName, {
            ...nativeOpts,
            tmuxControl: control,
            historyRows: control ? 0 : historyWanted(last),
            former: pane.client,
          })
        : await openTerminal(
            pane.hostId,
            size.cols,
            size.rows,
            pane.muxName,
            { ...nativeOpts, tmuxControl: control },
            pane.startIn,
          );
    if (control) noteControlSession(opened.sessionId);
    noteWhere(opened.sessionId, pane.hostId, false);
    console.info(
      `[tethra-open] ${pane.title} open_terminal ${(performance.now() - t0).toFixed(0)}ms`,
    );
    return {
      sessionId: opened.sessionId,
      facts: {
        agentForward: opened.agentForward,
        agentForwardHint: opened.agentForwardHint ?? undefined,
      },
      native,
      // tmux keeps bracketed paste on for this terminal, whatever its pane wants.
      multiplexed: Boolean(pane.muxName),
      size,
    };
  }

  /**
   * How many of the lines that a host keeps above the screen a terminal wants
   * that comes to its session. One that has shown the session has them.
   */
  function historyWanted(last: string | undefined): number {
    if (last !== undefined && !neverDrawn.current.has(last)) return 0;
    return Math.min(getPref("scrollback"), getPref("restoreHistoryRows"), KEPT_ROWS_MAX);
  }

  /**
   * Which client the terminal is at its host, for the note of this window: the
   * app may be gone before the host is asked anything about the pane.
   */
  async function noteClient(sessionId: string): Promise<void> {
    const client = await terminalClient(sessionId).catch(() => null);
    if (client) store.dispatch({ t: "noteSession", sessionId, facts: { client } });
  }

  /** What a host says about a pane, and what follows from it for its tab. */
  async function askPane(sessionId: string): Promise<PaneStateDto> {
    const said = await muxPaneState(sessionId);
    if (!isLive(sessionId)) return said;
    elsewhere.heard(sessionId, said);
    if (said.client) {
      store.dispatch({ t: "noteSession", sessionId, facts: { client: said.client } });
    }
    return said;
  }

  /**
   * The session that the agent of a project runs in, for a pane that has shown
   * it, in this run or an earlier one, or that comes to one which is running. Nothing is typed for that. Undefined: there
   * is none to go back to, and the agent has to be started.
   */
  async function reattachProject(
    pane: Pane,
    size: { cols: number; rows: number },
    nativeOpts: { nativeEngine: boolean; nativeConfig?: NativeTerminalConfig },
  ): Promise<Opened | undefined> {
    const { sessionId: last, projectId } = pane;
    if (!projectId || !survivesLoss(pane) || !(last || pane.restored)) return undefined;
    const native = last ? isNativeMetalSession(last) : nativeOpts.nativeEngine;
    try {
      const control = getTmuxControl();
      const opened = await attachTerminal(last, pane.hostId, size, muxSessionName(projectId), {
        nativeEngine: native,
        nativeConfig: native
          ? (nativeOpts.nativeConfig ?? currentNativeTerminalConfig())
          : undefined,
        tmuxControl: control,
        historyRows: control ? 0 : historyWanted(last),
        former: pane.client,
      });
      if (control) noteControlSession(opened.sessionId);
      noteWhere(opened.sessionId, pane.hostId, false);
      return {
        sessionId: opened.sessionId,
        facts: {
          agentForward: opened.agentForward,
          agentForwardHint: opened.agentForwardHint ?? undefined,
        },
        native,
        multiplexed: true,
        size,
      };
    } catch (reason) {
      // It has ended. Only somebody who asks for it gets another one.
      const asked = pane.status.s === "connecting" && pane.status.attempt === 0;
      if (asked && sessionIsGone(reason)) return undefined;
      throw reason;
    }
  }

  function showSession(pane: Pane, opened: Opened): void {
    if (pane.kind === "sftp") return;
    const { sessionId, size } = opened;
    const kept = sessionId === pane.sessionId;
    // It came from another window without a connection: there is nothing on it.
    const blank = neverDrawn.current.delete(sessionId);
    // A program that waited for the user may have ended, and nobody was there
    // to hear it.
    const noLongerWaits = (): void => setPtyAttention((current) => without(current, sessionId));
    if (!kept) {
      wireTerminal(pane.id, sessionId, opened.native);
      shellsSince.current.set(sessionId, Date.now());
    }
    // What it prints is drawn for this size. A pane that is not on the page,
    // behind a zoomed one for instance, is not measured before it is seen.
    getTerminalInstance(sessionId)?.resize(size.cols, size.rows);
    paneSizes.current.set(pane.id, size);
    if (opened.multiplexed) noteMux(sessionId, pane);
    if (kept && !opened.native && !blank) {
      void attachOutput(sessionId, undefined, (deliver) =>
        reconnectInPlace(sessionId, {
          shellSince: shellsSince.current.get(sessionId) ?? Date.now(),
          size,
          atBottom: atBottomAtLock.current.delete(sessionId),
          deliver,
          isLive: () => isLive(sessionId),
          query: askPane,
          onNewShell: (inView) => {
            shellsSince.current.set(sessionId, Date.now());
            if (!inView) sayNewShell(sessionId);
          },
          onChanged: noLongerWaits,
          onMissed: (missed) => offerMissedOutput(sessionId, missed),
        }),
      );
      return;
    }
    if (kept) noLongerWaits();
    // The native engine keeps its history by itself, under the same id, and
    // compares the screen that tmux draws with the one it shows: see
    // crates/terminal-metal/src/reconnect.rs.
    if ((pane.muxName || pane.keepsSession) && (pane.restored || pane.everConnected)) {
      // Reattach (restore/reconnect): tmux redraws the screen and replays no
      // shell mark, so the host is asked what the pane is doing. Nothing is
      // typed into the pane to find out: a key would run a half-typed
      // command or answer the question a program is asking.
      seedSoon(sessionId);
    }
    // What a host has printed is not stored here: it comes from the host.
    void attachOutput(sessionId, pane.kind === "local" ? pane.projectId : undefined);
  }

  /** Asks what runs in a terminal that has come to a session, once its screen is drawn. */
  function seedSoon(sessionId: string): void {
    if (!getTerminalBlocksUi()) return;
    const seeding = seedAfterReattach(sessionId, {
      isLive: () => store.events.knows(sessionId),
      query: askPane,
      onSettled: () => reattachSeeds.current.delete(sessionId),
    });
    reattachSeeds.current.set(sessionId, seeding);
  }

  /** Says what its divider says, where tmux has drawn a new screen over that. */
  function sayNewShell(sessionId: string): void {
    pushNotice({
      sessionId,
      key: "new-shell",
      tone: "info",
      text: "The session was gone from the host. This is a new shell. The earlier output is above.",
      ttlMs: NEW_SHELL_NOTICE_MS,
    });
  }

  /** Says above the terminal what its divider says, and offers to make up for it. */
  function offerMissedOutput(sessionId: string, missed: MissedOutput): void {
    pushNotice({
      sessionId,
      key: "missed-output",
      tone: "info",
      text: "Output may be missing from the time without a connection.",
      action: {
        label: "Load missed output",
        run: () => setMissedOutput({ sessionId, ...missed }),
      },
      ttlMs: MISSED_OFFER_MS,
    });
  }

  function sessionShown(pane: Pane, opened: Opened): void {
    // From now on the host has it, also when this app is gone.
    if (endsWithTab(pane) && pane.muxName) noteKnown(pane.hostId, pane.muxName);
    const connectedAt = new Date().toISOString();
    setHosts((current) =>
      current.map((entry) =>
        entry.id === pane.hostId ? { ...entry, lastConnectedAt: connectedAt } : entry,
      ),
    );
    if (pane.kind === "terminal") void noteClient(opened.sessionId);
    const hears = [reattachSeeds, reconnects].some((asks) => asks.current.has(opened.sessionId));
    if (pane.muxName && pane.restored && !hears) void askPane(opened.sessionId).catch(() => undefined);
    if (opened.launch) {
      void launchProject(opened.sessionId, pane, opened.launch);
    } else if (pane.gen === 1 && isFirstOfTab(pane.id)) {
      // Probes stay off the critical path. A split is on a machine that has
      // been asked already.
      void maybeShowToolsHint(
        opened.sessionId,
        pane.kind === "local" ? undefined : pane.hostId,
        [],
      );
    }
  }

  /** Whether the pane is the one its tab was opened with. */
  function isFirstOfTab(paneId: string): boolean {
    const tab = tabOfPane(store.getState(), paneId);
    return Boolean(tab && tabPaneIds(tab)[0] === paneId);
  }

  function forgetTunnels(sessionId: string): void {
    setTunnelActiveBySession((current) => without(current, sessionId));
  }

  /** Forgets what this window knows of a session: the pane is gone, or has another one. */
  function forgetSession(pane: Pane): void {
    const { sessionId, projectId } = pane;
    if (!sessionId) return;
    if (!store.getState().panes[pane.id]) {
      paneSizes.current.delete(pane.id);
      notedSizes.current.delete(pane.id);
    }
    reattachSeeds.current.get(sessionId)?.cancel();
    reconnects.current.get(sessionId)?.cancel();
    reconnects.current.delete(sessionId);
    elsewhere.forget(sessionId);
    shellsSince.current.delete(sessionId);
    neverDrawn.current.delete(sessionId);
    sizesAtLock.current.delete(sessionId);
    atBottomAtLock.current.delete(sessionId);
    setMissedOutput((current) => (current?.sessionId === sessionId ? undefined : current));
    transcripts.current.delete(sessionId);
    lastExitCodes.current.delete(sessionId);
    ptyToRunning.current.delete(sessionId);
    forgetTunnels(sessionId);
    setPtyAttention((current) => without(current, sessionId));
    if (pane.kind === "sftp") return;
    void (async () => {
      if (pane.kind === "local" && projectId && !goneProjects.current.has(projectId)) {
        await persistProjectScrollback(sessionId, projectId);
      }
      disposeTerminal(sessionId);
    })();
  }

  ports.current = {
    // The backend stops a host's tunnels with its last terminal.
    over: ({ sessionId, status: { s } }) => {
      if (!sessionId) return;
      const view = getTerminalInstance(sessionId)?.buffer.active;
      if (s === "paused" && view && view.viewportY === view.baseY) atBottomAtLock.current.add(sessionId);
      forgetTunnels(sessionId);
      elsewhere.forget(sessionId);
      // A lock can come before the old screen has made room for the new one.
      reconnects.current.get(sessionId)?.cancel();
    },
    open: openSession,
    show: showSession,
    shown: sessionShown,
    forget: forgetSession,
    // Drops this window's connection only. What the host keeps goes on.
    close: (kind, sessionId) =>
      void (kind === "sftp" ? closeSftp(sessionId) : closeTerminal(sessionId)).catch(
        () => undefined,
      ),
    endShell: (pane, onlyIdle) => {
      const { hostId, muxName } = pane;
      if (!muxName) return;
      const host = hostNameOf.current(pane) ?? displaySafe(pane.title, 60);
      const end = onlyIdle
        ? endIdleMuxSession(hostId, muxName).then((ended) => {
            if (ended) forgetKnown(muxName);
            else {
              const text = `Session kept on ${host}. Something may still run in it.`;
              setTabNote({ text, tone: "quiet" });
            }
          })
        : endHostSession(hostId, muxName);
      void end.catch((reason: unknown) =>
        setTabNote({
          text: `The session on ${host} could not be ended and may still run. ${displaySafe(String(reason), 200)}`,
          tone: "danger",
        }),
      );
    },
    // The app may be gone before the tab cannot come back any more.
    hidden: ({ kind, projectId, sessionId }) => {
      if (kind === "local" && projectId && sessionId) void persistProjectScrollback(sessionId, projectId);
    },
    shellOver: (pane) => {
      if (pane.muxName) forgetKnown(pane.muxName);
      // The list of what runs on hosts would go on showing the project.
      if (pane.kind === "terminal" && pane.projectId) void refreshRunningSessions().catch(() => undefined);
    },
  };
  hostNameOf.current = (pane) =>
    pane.kind === "local"
      ? undefined
      : displaySafe(hosts.find((host) => host.id === pane.hostId)?.label ?? pane.title, 60);

  /** Ends a session that a host keeps. It stays known until that has worked. */
  async function endHostSession(hostId: string, name: string): Promise<void> {
    await killMuxSession(hostId, name);
    forgetKnown(name);
  }

  /** What a host has. Whether it has tmux is remembered. */
  async function askTools(
    hostId: string | undefined,
    agentCommands: string[],
  ): Promise<ToolsProbeDto> {
    const probe = await probeHostTools(hostId, agentCommands);
    // An answer that was cut short names no system either.
    if (hostId !== undefined && probe.uname) noteTmux(hostId, probe.hasTmux);
    return probe;
  }

  async function maybeShowToolsHint(
    sessionId: string,
    hostId: string | undefined,
    agentCommands: string[],
  ): Promise<void> {
    try {
      const probe = await askTools(hostId, agentCommands);
      if (shouldShowToolsHint(probe)) {
        setMuxHint({ probe, sessionId });
      }
    } catch {
      // Probe is best-effort — never block opening a session.
    }
  }

  function insertToolCommand(
    sessionId: string,
    command: string,
    run: boolean,
  ): void {
    if (!isLive(sessionId)) return;
    injectShellText(sessionId, command, { run });
  }

  function openProject(project: ProjectSummaryDto): void {
    setError(undefined);
    // Focus an already-open tab for this project.
    const existing = currentPanes().find((pane) => pane.projectId === project.id);
    if (existing) {
      returnToPane(existing.id);
      return;
    }
    if (returnToClosed((pane) => pane.projectId === project.id)) return;
    const { location } = project;
    const host =
      location.kind === "remote"
        ? hosts.find((entry) => entry.id === location.hostId)
        : undefined;
    if (location.kind === "remote" && !host) {
      setError("Project host is missing from the vault.");
      return;
    }
    openTab({
      kind: host ? "terminal" : "local",
      hostId: host?.id ?? "local",
      title: project.name,
      color: host ? host.color : LOCAL_COLOR,
      projectId: project.id,
      // Its agent runs at the host already: this tab goes to it.
      ...(host && runningSessionsRef.current.some((session) => session.projectId === project.id)
        ? { restored: true, keepsSession: true }
        : {}),
    });
  }

  async function openProjectSession(
    pane: Pane,
    size: { cols: number; rows: number },
    nativeOpts: { nativeEngine: boolean; nativeConfig?: NativeTerminalConfig },
  ): Promise<Opened> {
    const project = projects.find((entry) => entry.id === pane.projectId);
    if (!project) throw new Error("Project is missing from the vault.");
    const { location } = project;
    const known = await listAgents();
    const { agent, migratedFrom } = resolveAgentForLaunch(known, project.defaultAgent);
    if (migratedFrom && agent) {
      setAgentNotice(
        `${migratedFrom} is deprecated — launching ${agent.name}. Updated this project’s default agent.`,
      );
      void updateProject(project.id, {
        name: project.name,
        location: project.location,
        defaultAgent: agent.id,
        assistKeyId: project.assistKeyId,
      })
        .then((saved) => {
          setProjects((current) => {
            const index = current.findIndex((item) => item.id === saved.id);
            if (index === -1) return [...current, saved];
            const next = [...current];
            next[index] = saved;
            return next;
          });
        })
        .catch(() => undefined);
    } else {
      setAgentNotice(undefined);
    }

    const native = nativeOpts.nativeEngine;
    const control = getTmuxControl();
    let sessionId: string;
    let facts: Opened["facts"];
    // What the last terminal of this pane showed, for the one that follows it.
    if (pane.kind === "local" && pane.sessionId) {
      await persistProjectScrollback(pane.sessionId, project.id);
    }
    if (location.kind === "local") {
      sessionId = await openLocalTerminal(size.cols, size.rows, location.path, {
        ...nativeOpts,
        tmuxControl: control,
      });
    } else {
      const opened = await openTerminal(pane.hostId, size.cols, size.rows, undefined, {
        ...nativeOpts,
        tmuxControl: control,
      });
      sessionId = opened.sessionId;
      facts = {
        agentForward: opened.agentForward,
        agentForwardHint: opened.agentForwardHint ?? undefined,
      };
    }
    if (control) noteControlSession(sessionId);
    noteWhere(sessionId, location.kind === "local" ? "local" : location.hostId, location.kind === "local");

    // Probe the real machine (local or remote) — never the wrong OS. After
    // the terminal is open: a host that cannot be reached is asked only once.
    const agentCmds =
      agent?.command?.trim() && agent.id !== "shell" ? [agent.command.trim()] : [];
    const probe = await probeHostTools(
      location.kind === "remote" ? location.hostId : undefined,
      agentCmds,
    ).catch(() => undefined);
    const muxOnHost = Boolean(probe?.hasTmux || probe?.hasZellij);
    // The launch script starts a persistent agent inside tmux or zellij.
    const multiplexed = Boolean(agent?.persistent && muxOnHost);
    return {
      sessionId,
      facts: { ...facts, keepsSession: multiplexed && location.kind === "remote" },
      native,
      multiplexed,
      size,
      launch: { project, agent, migratedFrom, probe, muxOnHost },
    };
  }

  /** Types what starts the project's agent, or goes back to the one that runs. */
  async function launchProject(
    sessionId: string,
    pane: Pane,
    { project, agent, migratedFrom, probe, muxOnHost }: ProjectLaunch,
  ): Promise<void> {
    // The tab may be closed or the vault locked between any two steps: then
    // nothing is typed any more, and no agent starts without its key.
    const goesOn = (): boolean => isLive(sessionId) && !lockedRef.current;
    try {
      // The host was asked by a shell that has not read the user's own files:
      // an agent that it did not find may start all the same.
      const lacking = probe?.missing.filter((tool) => tool.id === "tmux") ?? [];
      if (probe && shouldShowToolsHint({ ...probe, missing: lacking })) {
        setMuxHint({ probe: { ...probe, missing: lacking }, sessionId });
      }

      const keys: { handle: ByokEnvHandleDto | null } = { handle: null };
      const started = await startAgent({
        goesOn,
        prompt: () =>
          firstPrompt(() => !goesOn() || getPromptState(sessionId).phase === "prompt"),
        writeKeys: async () => {
          try {
            keys.handle = await prepareProjectByok(project.id);
          } catch (reason) {
            // It goes on: the way back to an agent that runs needs no key.
            if (goesOn()) setError(`The key of this project could not be used: ${String(reason)}`);
          }
          return keys.handle?.envPath;
        },
        script: (byokEnvPath) =>
          projectLaunchScript({
            projectId: project.id,
            path: project.location.path,
            agent,
            remote: project.location.kind === "remote",
            platform: probe?.platform,
            muxAvailable: muxOnHost,
            cwdAlreadySet: project.location.kind === "local",
            byokEnvPath,
            control: getTmuxControl(),
          }),
        writeScript: (script) => writeLaunchScript(project.id, script),
        type: async (text) => {
          noteUserBytes(sessionId);
          // The agent CLI is the session's command. Tell the terminal layer
          // so chrome + prompt panel stand down, and before the shell has the
          // line: it can answer before this call returns.
          if (agent) markAgentStarts(sessionId, text);
          try {
            await sendTerminalInput(sessionId, new TextEncoder().encode(text), {
              force: true,
            });
          } catch (reason) {
            markAgentLaunched(sessionId, false);
            throw reason;
          }
        },
        discard: discardLaunchFiles,
      });
      if (!started) return;
      // The session on the host is as old as this, not as the shell around it.
      shellsSince.current.set(sessionId, Date.now());
      if (probe && probe.missing.length > lacking.length && shouldShowToolsHint(probe)) {
        // Where the agent is missing, the shell is back at its prompt at once.
        void sleep(AGENT_STARTS_MS).then(() => {
          if (goesOn() && getPromptState(sessionId).phase === "prompt") setMuxHint({ probe, sessionId });
        });
      }
      const byok = keys.handle;
      if (byok?.keyLabel) {
        setAgentNotice(
          (migratedFrom
            ? `${migratedFrom} is deprecated — launching ${agent?.name ?? "agent"}. `
            : "") +
            `Injecting ${byok.keyLabel} (${byok.varNames.join(", ")}).`,
        );
      }

      const touched = await touchProjectOpened(project.id);
      setProjects((current) => {
        const index = current.findIndex((item) => item.id === touched.id);
        if (index === -1) return [...current, touched];
        const next = [...current];
        next[index] = touched;
        return next;
      });

      if (project.location.kind === "remote" && agent?.persistent) {
        const marked = await markProjectRunning(project.id, pane.hostId, agent.id);
        // A session that has ended meanwhile runs on without this terminal.
        if (isLive(sessionId)) ptyToRunning.current.set(sessionId, marked.id);
        setSessionAttention((current) => ({
          ...current,
          [marked.id]: current[marked.id] ?? { state: "running" },
        }));
        setRunningSessions((current) => {
          const index = current.findIndex((item) => item.id === marked.id);
          if (index === -1) return [marked, ...current];
          const next = [...current];
          next[index] = marked;
          return next;
        });
      }
    } catch (reason) {
      setError(String(reason));
    }
  }

  function reattachSession(session: RunningSessionSummaryDto): void {
    const project = projects.find((entry) => entry.id === session.projectId);
    if (!project) {
      setError("Project for that running session is missing from the vault.");
      return;
    }
    openProject(project);
  }

  async function refreshRunningSessions(): Promise<void> {
    const listed = await listRunningSessions();
    setRunningSessions(listed);
    // Drop vault markers for sessions already dead on the host (failed kills, etc.).
    const removed = await pruneStaleRunningSessions().catch(() => 0);
    if (removed > 0) {
      setRunningSessions(await listRunningSessions());
    }
  }

  useEffect(() => {
    if (!status.unlocked) return;
    syncAlertPrefs();
  }, [status.unlocked]);

  useEffect(() => {
    if (!status.unlocked) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void onAgentNotificationAction((runningSessionId) => {
      personActed();
      const session = runningSessionsRef.current.find(
        (s) => s.id === runningSessionId,
      );
      if (!session) return;
      void focusMainWindow().catch(() => undefined);
      reattachSession(session);
    }).then((fn) => {
      if (cancelled) {
        fn();
        return;
      }
      unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
    // reattachSession closes over projects — refresh when unlocked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.unlocked, projects]);

  useEffect(() => {
    if (!import.meta.env.VITE_TETHRA_MOCK) return;
    setSessionAttention({
      "run-1": { state: "running" },
      "run-2": {
        state: "waiting",
        message: "Approve pending file edit",
      },
      "run-3": {
        state: "failed",
        message: "Last command exited with code 1",
      },
    });
  }, []);

  useEffect(() => {
    if (!status.unlocked || runningSessions.length === 0) {
      void setDockBadge(0).catch(() => undefined);
      return;
    }
    const badge = runningSessions.filter((session) => {
      const state = sessionAttention[session.id]?.state;
      return state === "waiting" || state === "failed";
    }).length;
    void setDockBadge(badge).catch(() => undefined);
  }, [status.unlocked, runningSessions, sessionAttention]);

  const watchPoll = useRef<WatchPoll>(undefined);
  useEffect(() => {
    if (!status.unlocked) return;
    // While a live terminal shows a session, its own BEL/OSC path owns the
    // signal. A tab that has lost its connection no longer does.
    const hasTab = (runningId: string, connected: boolean): boolean =>
      currentPanes().some(
        (tab) =>
          tab.connected === connected &&
          ptyToRunning.current.get(tab.sessionId) === runningId,
      );
    const poll = new WatchPoll({
      sessions: () =>
        runningSessionsRef.current.map(({ id, hostId, muxSession }) => ({
          hostId,
          muxSession,
          attached: hasTab(id, true),
          lost: hasTab(id, false),
        })),
      report: (hostId, watches) => {
        setSessionAttention((current) => {
          let next = current;
          for (const watch of watches) {
            const session = runningSessionsRef.current.find(
              (s) => s.muxSession === watch.muxSession && s.hostId === hostId,
            );
            if (!session) continue;
            if (!watch.watchSupported) {
              const merged = mergeAttention(
                next[session.id],
                {
                  state: next[session.id]?.state ?? "running",
                  noWatch: true,
                  message: watch.message ?? undefined,
                },
                "tmux",
              );
              if (next === current) next = { ...current };
              next[session.id] = merged;
              continue;
            }
            if (watch.alert === "waiting") {
              const prev = next[session.id];
              const merged = mergeAttention(
                prev,
                { state: "waiting", noWatch: false },
                "tmux",
              );
              if (prev?.state !== "waiting") {
                void maybeNotifyAttention({
                  state: "waiting",
                  title: session.projectName,
                  body: "Detached session needs attention",
                  runningSessionId: session.id,
                });
              }
              if (next === current) next = { ...current };
              next[session.id] = merged;
            }
          }
          return next;
        });
      },
    });
    watchPoll.current = poll;
    const timer = window.setInterval(() => poll.round(), WATCH_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      poll.stop();
      watchPoll.current = undefined;
    };
  }, [status.unlocked]);

  // A session that has just started or ended, or whose terminal has, does not
  // wait for the timer.
  useEffect(() => {
    watchPoll.current?.round();
  }, [status.unlocked, runningSessions, tabs]);

  useEffect(
    () =>
      startConnectionNudge(window, {
        sessions: () =>
          currentPanes()
            .filter((tab) => tab.kind === "terminal" && tab.connected)
            .map((tab) => tab.sessionId),
        probe: async (sessionId) => {
          const answer = await probeSession(sessionId);
          // Somebody may have opened the session elsewhere meanwhile.
          const front = currentPane();
          if (answer === "alive" && front?.sessionId === sessionId && front.muxName) {
            void askPane(sessionId).catch(() => undefined);
          }
          return answer;
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  async function killRunningSession(
    session: RunningSessionSummaryDto,
  ): Promise<void> {
    // Optimistic: disappear from Running immediately.
    setRunningSessions((current) =>
      current.filter((item) => item.id !== session.id),
    );
    setSessionAttention((current) => {
      if (!(session.id in current)) return current;
      const next = { ...current };
      delete next[session.id];
      return next;
    });
    for (const [ptyId, runningId] of [...ptyToRunning.current.entries()]) {
      if (runningId === session.id) ptyToRunning.current.delete(ptyId);
    }
    try {
      const open = currentPanes().find((tab) => tab.projectId === session.projectId);
      // It is ended here and now: there is nothing to bring back.
      if (open) store.dispatch({ t: "closePanes", ids: [open.id] });
      // Vault marker first so relaunch never resurrects a killed session.
      await endRunningSession(session.id);
      await killMuxSession(session.hostId, session.muxSession).catch(
        () => undefined,
      );
    } catch (reason) {
      setError(String(reason));
      void refreshRunningSessions().catch(() => undefined);
    }
  }

  async function openFiles(host: HostSummaryDto): Promise<void> {
    setError(undefined);
    setOpeningFilesHostId(host.id);
    try {
      const [opened, home] = await Promise.all([
        openSftp(host.id),
        localHome(),
      ]);
      if (lockedRef.current) {
        // The lock came first: there is no tab for it any more.
        void closeSftp(opened.sessionId).catch(() => undefined);
        return;
      }
      openTab({
        sessionId: opened.sessionId,
        hostId: host.id,
        title: `${host.label} files`,
        kind: "sftp",
        color: host.color,
        remotePath: opened.remotePath,
        localPath: home,
      });
      // The Files picker renders while railNav is "files" — leave it, or it
      // stays stacked over the browser it just opened and the user has to
      // close it manually to see anything.
      setRailNav("hosts");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setOpeningFilesHostId(undefined);
    }
  }

  /** A second terminal on the same machine, beside the one the user works in. */
  function splitPane(orientation: "horizontal" | "vertical"): void {
    const beside = currentPane();
    if (!beside || beside.kind === "sftp") return;
    setError(undefined);
    enterWorkspace();
    store.dispatch({
      t: "splitPane",
      besideId: beside.id,
      orientation,
      splitId: crypto.randomUUID(),
      at: Date.now(),
      pane: { ...shellLike(beside), id: crypto.randomUUID() },
    });
  }

  /** Gives the keys to the pane beside the one that has them, if there is one. */
  function goToPaneBeside(direction: PaneDirection): void {
    const tab = activeTabOf(store.getState());
    const next = tab && neighbourOf(tab.layout, tab.focus, direction);
    if (!next) return;
    activatePane(next);
    const { sessionId, kind } = viewOf(store.getState().panes[next]);
    if (kind !== "sftp") focusSessionInputAfterEvent(sessionId);
  }

  function toggleZoom(): void {
    store.dispatch({ t: "toggleZoom" });
  }

  function openNewWindow(): void {
    void openWorkspaceWindow();
  }

  /** Moves the tab in front, with all its panes, to a window of its own. */
  async function moveActiveToNewWindow(): Promise<void> {
    const tabId = activeTabOf(store.getState())?.id;
    const tab = (): TabState | undefined => store.getState().tabs.find(({ id }) => id === tabId);
    if (!tabId) return;
    setTabNote(undefined);
    const native = (): boolean =>
      tabPaneIds(tab()!).some((id) => isNativeMetalSession(store.getState().panes[id].sessionId ?? ""));
    if (native()) {
      setTabNote({ text: "A tab that the Metal engine draws stays in its window.", tone: "quiet" });
      return;
    }
    const before = new Map<string, string | undefined>();
    const moved = await moveTabsToNewWindow(
      tabsToGive(() => {
        const now = tab();
        if (!now) return [];
        for (const id of tabPaneIds(now)) before.set(id, store.getState().panes[id].sessionId);
        return [now];
      }),
    ).catch(() => false);
    if (!moved) {
      if (tab()) setTabNote({ text: "The new window did not answer. The tab has stayed here.", tone: "danger" });
      return;
    }
    const after = store.getState();
    store.dispatch({ t: "handOver", tabId });
    for (const [id, sessionId] of before) {
      // It connected while the other window took it, which knows nothing of
      // that and connects by itself.
      const late = after.panes[id];
      if (late?.sessionId && late.sessionId !== sessionId) ports.current?.close(late.kind, late.sessionId);
    }
  }

  /**
   * Closes one pane, and its tab with the last one. For ten seconds it can be
   * brought back; after that the shell of a plain host tab ends if it was idle.
   * What runs is asked about, and what nobody can see goes on (closeDecision.ts).
   * A project's session detaches and keeps running: it is ended in the list of
   * running ones.
   */
  function closePane(paneId: string, wish?: CloseWish): void {
    setTabNote(undefined);
    void closer.close([paneId], wish);
  }

  /** Brings back what was closed last, or what `id` names, with its sessions. */
  function reopenClosed(id?: string): void {
    const { closed } = store.getState();
    if (!closed?.some((entry) => id === undefined || entry.id === id)) {
      setTabNote({
        text: `A closed tab can be reopened for ${UNDO_MS / 1_000} seconds. New Local Tab is now ${keysOf("N")}.`,
        tone: "quiet",
      });
      return;
    }
    setTabNote(undefined);
    store.dispatch({ t: "reopen", id });
    const pane = focusedPane(store.getState());
    if (pane) selectPane(pane.id);
  }

  /**
   * Brings back the tab of a pane that was closed a moment ago, for somebody
   * who opens the same thing again: a second terminal beside the hidden one
   * would show an older scrollback, and both could end up in view.
   */
  function returnToClosed(isIt: (pane: Pane) => boolean): boolean {
    const held = closedPanes(store.getState()).find(isIt);
    if (!held) return false;
    setTabNote(undefined);
    store.dispatch({ t: "reopen", pane: held.id });
    returnToPane(held.id);
    return true;
  }

  /** What the notice of a pane without a session offers. */
  function noticeAction(pane: PaneView, action: PaneActionId): void {
    switch (action) {
      case "retry":
      case "restart":
      case "reattach":
        store.dispatch({ t: "retryNow", id: pane.id });
        break;
      case "endSession":
        if (pane.muxName) {
          void endHostSession(pane.hostId, pane.muxName).catch((reason: unknown) =>
            setError(String(reason)),
          );
        }
        store.dispatch({ t: "closePanes", ids: [pane.id] });
        break;
      case "editHost": {
        const host = hosts.find((entry) => entry.id === pane.hostId);
        if (host) setEditor(host);
        else setError("This host is no longer in the vault.");
        break;
      }
      case "close":
        closePane(pane.id);
        break;
    }
  }

  async function answerPrompt(accepted: boolean): Promise<void> {
    const answered = hostKeyPrompts.answer(accepted, performance.now());
    await Promise.all(
      answered.map(({ promptId }) =>
        respondHostKey(promptId, accepted).catch((reason: unknown) => {
          setError(String(reason));
        }),
      ),
    );
  }

  /**
   * Only the order to lock. The keys go first, and the connections are closed
   * after that: nothing here may wait for a host before the vault is locked.
   * What becomes of the tabs is the same however the vault came to be locked.
   */
  async function lockNow(): Promise<void> {
    setError(undefined);
    try {
      onStatus(await vaultLock());
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function confirmDelete(): Promise<void> {
    if (!pendingDelete) return;
    const host = pendingDelete;
    setPendingDelete(undefined);
    try {
      await deleteHost(host.id);
      setHosts((current) => current.filter((item) => item.id !== host.id));
      // Its shells on the host are none of the vault's business.
      for (const { id, panes } of store.getState().closed ?? []) {
        if (panes.some((pane) => pane.hostId === host.id)) {
          store.dispatch({ t: "letGo", id, shells: "keep" });
        }
      }
      store.dispatch({
        t: "closePanes",
        ids: currentPanes().filter((pane) => pane.hostId === host.id).map((pane) => pane.id),
      });
      replaceKnown(host.id, []);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function confirmDeleteProject(): Promise<void> {
    if (!pendingDeleteProject) return;
    const project = pendingDeleteProject;
    setPendingDeleteProject(undefined);
    try {
      await deleteProject(project.id);
      setProjects((current) => current.filter((item) => item.id !== project.id));
      setRunningSessions((current) =>
        current.filter((item) => item.projectId !== project.id),
      );
      goneProjects.current.add(project.id);
      await clearScrollbackSnapshot(project.id);
      store.dispatch({
        t: "closePanes",
        ids: currentPanes().filter((pane) => pane.projectId === project.id).map((pane) => pane.id),
      });
    } catch (reason) {
      setError(String(reason));
    }
  }

  useEffect(() => {
    if (!assistOpen) return;
    if (
      !activeTab ||
      (activeTab.kind !== "terminal" && activeTab.kind !== "local")
    ) {
      closeAssist();
      return;
    }
    if (isNativeMetalSession(activeTab.sessionId)) {
      const sid = activeTab.sessionId;
      void readNativeMetalRecentText(sid, 120).then((text) => {
        if (text) {
          const tail = text.slice(-16_384);
          transcripts.current.set(sid, tail);
          replaceTerminalOutput(sid, tail);
          setAssistTranscriptTick((n) => n + 1);
        }
      });
    }
  }, [activeTab, assistOpen]);

  // Also once the question is gone: then the keyboard goes back to its tab.
  if (closeAsked) closeAskedSession.current = closeAsked.sessionId;
  {
    const inUse = panesVisible && activeTab?.sessionId === closeAskedSession.current;
    closeAskedPlace.current = { visible: inUse, active: inUse };
  }

  // A word about a closed tab is of no use for long. One that a session goes
  // on although it was to end stays until it is dismissed.
  useEffect(() => {
    if (tabNote?.tone !== "quiet") return;
    const timer = window.setTimeout(() => setTabNote(undefined), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [tabNote]);

  /** Sessions that the list of a host leaves out: they have a tab, or a project. */
  const openElsewhere = useMemo(
    () =>
      new Set([
        ...Object.values(workspace.panes).flatMap((pane) => pane.muxName ?? []),
        ...projects.map((project) => muxSessionName(project.id)),
      ]),
    [workspace.panes, projects],
  );

  /** A tab for a session that its host has kept. */
  function reattachHostSession(host: HostSummaryDto, name: string): void {
    if (returnToClosed((pane) => pane.muxName === name)) return;
    connect(host, { forceNew: true, muxName: name });
  }

  const nativeOccluded =
    !status.unlocked ||
    !panesVisible ||
    dialogOpen ||
    Boolean(muxHint) ||
    activeTab?.kind === "sftp";

  useEffect(() => {
    return () => {
      // If Workspace unmounts (e.g. vault locked), hide native Metal NSViews
      // immediately so they never sit above the unlock gate.
      setNativeOverlayOccluded(true);
    };
  }, []);

  useEffect(() => {
    setNativeOverlayOccluded(nativeOccluded);
    if (
      !nativeOccluded &&
      activeTab &&
      !findSessionId &&
      isNativeMetalSession(activeTab.sessionId)
    ) {
      requestAnimationFrame(() => focusTerminal(activeTab.sessionId));
    }
  }, [nativeOccluded, activeTab, findSessionId]);

  /** A shortcut that is also in the menu bar does exactly what the menu does. */
  function runMenuShortcut(commandId: string): void {
    if (!commandEcho.current.accept(commandId, "keys", performance.now())) return;
    menuHandlerRef.current(commandId);
  }

  function handleAppKey(event: KeyboardEvent): void {
    // What opens a field of its own closes the drawer first. All else acts on
    // what is in view now.
    const terminal = terminalInView(false);
    const inView = terminalInView(true);
    if (event.key === "Escape" && assistOpen) {
      event.preventDefault();
      closeAssist();
      if (terminal) focusSessionInputAfterEvent(terminal.sessionId);
      return;
    }
    if (event.key === "Escape" && zoomedId) {
      event.preventDefault();
      store.dispatch({ t: "unzoom" });
      return;
    }
    const isMac = /mac/i.test(navigator.platform || navigator.userAgent);
    // On macOS, app shortcuts MUST use ⌘ (metaKey) and NEVER Ctrl (ctrlKey)
    // so Ctrl+C / Ctrl+V / Ctrl+W / Ctrl+K / Ctrl+B / Ctrl+I always reach
    // shells, tmux, vim, and coding agents untouched.
    const appMod = isMac
      ? event.metaKey && !event.ctrlKey && !event.altKey
      : event.ctrlKey && !event.metaKey && !event.altKey;
    if (!appMod) return;
    // Cmd/Ctrl+Escape toggles Launcher ↔ Workspace (never kills sessions).
    if (event.key === "Escape") {
      event.preventDefault();
      setAppMode((mode) => {
        if (mode === "workspace") return "launcher";
        return store.getState().tabs.length > 0 ? "workspace" : "launcher";
      });
      closeAssist();
      store.dispatch({ t: "unzoom" });
      return;
    }
    if (event.key.toLowerCase() === "b") {
      event.preventDefault();
      toggleRail();
      return;
    }
    {
      // ⌘1…⌘9 jump straight to the nth session.
      const digit = Number.parseInt(event.key, 10);
      if (digit >= 1 && digit <= 9) {
        const target = currentPanes().filter((entry) => entry.kind !== "sftp")[digit - 1];
        if (target) {
          event.preventDefault();
          selectPane(target.id);
          return;
        }
      }
    }
    if (event.key.toLowerCase() === "f") {
      const inTerminal = terminal && !isEditableField(document.activeElement);
      if (!inTerminal) return;
      // macOS: ⌘F. Win/Linux: Ctrl+Shift+F (plain Ctrl+F stays with the shell).
      const wantFind = isMac ? !event.shiftKey : event.shiftKey;
      if (wantFind) {
        event.preventDefault();
        leaveDrawer();
        showFind(terminal.sessionId);
        return;
      }
    }
    if (event.key.toLowerCase() === "c") {
      const selected = dialogSelection();
      // macOS: ⌘C. Win/Linux: Ctrl+Shift+C (plain Ctrl+C sends SIGINT).
      const wantCopy = isMac ? !event.shiftKey : event.shiftKey;
      if ((selected || inView) && !isEditableField(document.activeElement) && wantCopy) {
        event.preventDefault();
        if (selected) void writeClipboardText(selected);
        else if (inView) void copyTerminalSelection(inView.sessionId);
        return;
      }
    }
    if (event.key.toLowerCase() === "v") {
      const inTerminal = inView && !isEditableField(document.activeElement);
      // macOS: ⌘V. Win/Linux: Ctrl+Shift+V (plain Ctrl+V stays with shell/agent).
      const wantPaste = isMac ? !event.shiftKey : event.shiftKey;
      if (inTerminal && wantPaste) {
        event.preventDefault();
        void readClipboardText().then((text) => {
          if (text) void pasteIntoTerminal(inView.sessionId, text);
        });
        return;
      }
    }
    if (event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (event.shiftKey) {
        if (inView) clearTerminal(inView.sessionId);
      } else {
        setPaletteOpen(true);
      }
    }
    if (event.key === ",") {
      event.preventDefault();
      openSettings("general");
    }
    if (event.key.toLowerCase() === "w") {
      event.preventDefault();
      runMenuShortcut("file.close_tab");
    }
    if (event.key.toLowerCase() === "t") {
      // Ctrl+T, which it would be elsewhere, is the shell's.
      if (event.shiftKey || isMac) {
        event.preventDefault();
        runMenuShortcut(event.shiftKey ? "file.reopen_tab" : "file.new_terminal");
      }
    }
    if (event.key.toLowerCase() === "n" && event.shiftKey) {
      event.preventDefault();
      runMenuShortcut("file.new_local");
    }
    if (event.key.toLowerCase() === "i") {
      if (terminal) {
        event.preventDefault();
        leaveDrawer();
        askAssist(terminal.sessionId);
      }
    }
    if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      runMenuShortcut("view.zoom_pane");
    }
  }
  keyHandlerRef.current = handleAppKey;

  /**
   * The keys of the panes of a tab. They are looked at before the terminal and
   * the prompt box are asked, which know other uses for an arrow with
   * modifiers; where no terminal is in view they are whoever's they were.
   */
  function handlePaneKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || !terminalInView(false)) return;
    const isMac = /mac/i.test(navigator.platform || navigator.userAgent);
    const step = paneStep(event, isMac);
    const split = splitStep(event, isMac);
    if (!step && !split) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat && split) return;
    runMenuShortcut(step ? `view.pane_${step}` : `view.split_${split}`);
  }
  paneKeyRef.current = handlePaneKey;

  useEffect(() => {
    // The lock screen takes no shortcut of the app behind it.
    if (!status.unlocked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // Always the handler of the last render: it knows the tabs of now.
      keyHandlerRef.current(event);
    };
    const onPaneKey = (event: KeyboardEvent) => paneKeyRef.current(event);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keydown", onPaneKey, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keydown", onPaneKey, true);
    };
  }, [status.unlocked]);

  const inWorkspace = appMode === "workspace";
  // The native terminal is drawn over the page, also over what lies on top of it.
  const nativeInFront =
    inWorkspace &&
    Boolean(frontTab) &&
    tabPaneIds(frontTab!).some((id) => isNativeMetalSession(workspace.panes[id]?.sessionId ?? ""));

  // Every terminal of a host shows the same tunnels.
  const activeTunnelCount = useMemo(
    () => new Set(Object.values(tunnelActiveBySession).flat()).size,
    [tunnelActiveBySession],
  );

  const titlebarTabs = useMemo(
    () =>
      tabs.map((tab) => {
        const host =
          tab.hostId !== "local"
            ? hosts.find((entry) => entry.id === tab.hostId)
            : undefined;
        const project = tab.projectId
          ? projects.find((entry) => entry.id === tab.projectId)
          : undefined;
        const runningId = ptyToRunning.current.get(tab.sessionId);
        return {
          sessionId: tab.id,
          title:
            tab.kind === "local"
              ? "Local"
              : tab.kind === "sftp"
                ? `${host?.label ?? tab.title} files`
                : (host?.label ?? tab.title),
          kind: tab.kind,
          connected: tab.connected,
          color: tab.color,
          projectName: project?.name,
          waiting:
            ptyAttention[tab.sessionId]?.state === "waiting" ||
            (runningId != null &&
              sessionAttention[runningId]?.state === "waiting"),
        };
      }),
    [tabs, hosts, projects, sessionAttention, ptyAttention],
  );

  /** RUNNING rail: live open tabs first, then detached vault sessions. */
  const railRunningItems = useMemo((): RailRunningItem[] => {
    const items: RailRunningItem[] = [];
    const openRunningIds = new Set<string>();

    for (const tab of tabs) {
      if (
        tab.kind !== "terminal" &&
        tab.kind !== "local" &&
        tab.kind !== "sftp"
      ) {
        continue;
      }
      const host =
        tab.hostId !== "local"
          ? hosts.find((entry) => entry.id === tab.hostId)
          : undefined;
      const project = tab.projectId
        ? projects.find((entry) => entry.id === tab.projectId)
        : undefined;
      const runningId = ptyToRunning.current.get(tab.sessionId);
      if (runningId) openRunningIds.add(runningId);
      items.push({
        key: `open:${tab.id}`,
        kind: tab.kind === "sftp" ? "files" : "terminal",
        label:
          tab.kind === "sftp"
            ? `${host?.label ?? tab.title} · files`
            : project && host
              ? `${project.name} · ${host.label}`
              : (project?.name ?? host?.label ?? tab.title),
        hostId: tab.hostId,
        openSessionId: tab.id,
        titleSessionId: tab.kind === "sftp" ? undefined : tab.sessionId,
        directory: tab.kind === "sftp" ? undefined : placeToShow(tab.sessionId, tab.cwd),
        runningId,
        attentionState:
          tab.kind === "sftp"
            ? undefined
            : paneDot(
                tab,
                (runningId ? sessionAttention[runningId]?.state : undefined) ??
                  ptyAttention[tab.sessionId]?.state,
              ),
        offline: tab.status.s === "detached" || tab.status.s === "ended",
      });
    }

    for (const session of runningSessions) {
      if (openRunningIds.has(session.id)) continue;
      if (
        session.projectId &&
        tabs.some((tab) => tab.projectId === session.projectId)
      ) {
        continue;
      }
      items.push({
        key: `detached:${session.id}`,
        label: session.projectName,
        hostId: session.hostId,
        runningId: session.id,
        attentionState: sessionAttention[session.id]?.state,
      });
    }

    return items;
  }, [tabs, hosts, projects, runningSessions, sessionAttention, ptyAttention]);

  const canZoom = Boolean(zoomedId) || frontTab?.layout.type === "split";
  const connecting = tabs.filter((tab) => tab.status.s === "connecting");
  const connectingHostId = connecting.find(
    (tab) => tab.kind === "terminal" && !tab.projectId,
  )?.hostId;
  const openingProjectId = connecting.find((tab) => tab.projectId)?.projectId;
  const openingLocal = connecting.some((tab) => tab.kind === "local" && !tab.projectId);

  function renderTerminalSession(
    tab: PaneView,
    focused: boolean,
    visible: boolean,
  ): React.JSX.Element {
    const runningId = ptyToRunning.current.get(tab.sessionId);
    const runningAttention = runningId
      ? sessionAttention[runningId]
      : undefined;
    const attachedAttention = ptyAttention[tab.sessionId];
    const attention = attachedAttention ?? runningAttention;
    const runningSession = runningId
      ? runningSessions.find((s) => s.id === runningId)
      : undefined;
    return (
      <SessionView
        key={tab.sessionId}
        pane
        of={tab}
        host={
          tab.hostId !== "local"
            ? hosts.find((h) => h.id === tab.hostId)
            : undefined
        }
        active={focused}
        visible={visible}
        color={tab.color ?? DEFAULT_HOST_COLOR}
        findOpen={inWorkspace && findSessionId === tab.sessionId}
        waiting={attention?.state === "waiting"}
        waitingMessage={attention?.message}
        isAgentSession={Boolean(tab.projectId ?? runningSession?.projectId)}
        onReview={() => {
          activateSession(tab.sessionId);
          void focusMainWindow();
        }}
        onJumpToAgent={() => {
          activateSession(tab.sessionId);
          askAssist(tab.sessionId);
        }}
        sessionStartedAt={runningSession?.startedAt}
        onFindOpen={() => setFindSessionId(tab.sessionId)}
        onFindClose={() =>
          setFindSessionId((current) =>
            current === tab.sessionId ? undefined : current,
          )
        }
        onPaste={(text) => pasteIntoTerminal(tab.sessionId, text)}
        onSplitRight={() => splitPane("horizontal")}
        onSplitDown={() => splitPane("vertical")}
        onClose={() => closePane(tab.id)}
        onNoticeAction={(action) => noticeAction(tab, action)}
        onAssist={(selection) => {
          activateSession(tab.sessionId);
          askAssist(tab.sessionId, selection);
        }}
        onAssistSettings={() => openSurface("assist")}
        assistReloadToken={assistKeysEpoch}
      />
    );
  }

  return (
    <div className="flex size-full flex-col bg-base">
      <TitleBar
        tabs={titlebarTabs}
        activeTabId={activeId}
        inWorkspace={inWorkspace}
        openingLocal={openingLocal}
        canSplit={Boolean(activeTab && activeTab.kind !== "sftp")}
        zoomed={Boolean(zoomedId)}
        canZoom={canZoom}
        appVersion={appVersion}
        activeTunnelCount={activeTunnelCount}
        onOpenPalette={() => setPaletteOpen(true)}
        onSelectTab={selectPane}
        onCloseTab={closePane}
        onCloseOtherTabs={(keepId) => {
          const kept = tabOfPane(store.getState(), keepId);
          const stays = new Set(kept ? tabPaneIds(kept) : []);
          void closer.close(
            currentPanes().filter((pane) => !stays.has(pane.id)).map((pane) => pane.id),
          );
        }}
        onMoveTabToNewWindow={(paneId) => {
          activatePane(paneId);
          void moveActiveToNewWindow();
        }}
        onNewTab={openTabLikeActive}
        onOpenLocal={() => openLocal()}
        onSplitRight={() => splitPane("horizontal")}
        onSplitDown={() => splitPane("vertical")}
        onToggleZoom={() => toggleZoom()}
        onNewWindow={() => openNewWindow()}
        onMoveToNewWindow={() => void moveActiveToNewWindow()}
        onSync={() => openSurface("vault")}
        onSettings={() => openSettings("general")}
        onAssistSettings={() => openSurface("assist")}
        onChangePassword={() => openSurface("vault")}
        onAbout={() => setAboutOpen(true)}
        onLock={() => void lockNow()}
        onGoLauncher={() => {
          setLauncherSection("all");
          goLauncher();
        }}
        railHidden={narrow ? !drawerOpen : railHidden}
        onToggleRail={toggleRail}
      />

      <UpdateBanner />

      <div className="flex min-h-0 flex-1">
        {(narrow || !railHidden) && (
          <LeftRail
            variant={inWorkspace ? "sessions" : "nav"}
            collapsed={inWorkspace ? false : railCollapsed}
            drawer={
              narrow
                ? { open: drawerOpen, onClose: () => setDrawerOpen(false) }
                : undefined
            }
            vaultStatus={status}
            syncStatus={syncInfo}
            syncing={syncing}
            hostCount={hosts.length}
            projectCount={projects.length}
            activeTunnelCount={activeTunnelCount}
            runningItems={railRunningItems}
            hosts={hosts}
            activeSessionId={activeId}
            activeNav={
              activeSurface === "identities"
                ? "identities"
                : activeSurface === "assist"
                  ? "assist"
                  : inWorkspace || activeSurface
                    ? null
                    : railNav === "tunnels" || railNav === "files"
                      ? railNav
                      : launcherSection === "hosts"
                        ? "hosts"
                        : launcherSection === "projects"
                          ? "projects"
                          : "overview"
            }
            onNav={handleRailNav}
            onGoHome={() => {
              setLauncherSection("all");
              closeSurface();
              goLauncher();
            }}
            onOpenVault={() => openSurface("vault")}
            onSettings={() => openSettings("general")}
            onOpenRunning={(item) => {
              if (item.openSessionId) {
                selectPane(item.openSessionId);
                return;
              }
              const session = runningSessions.find((s) => s.id === item.runningId);
              if (session) reattachSession(session);
            }}
            onCloseSession={closePane}
            onNewSession={openTabLikeActive}
          />
        )}

        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {activeSurface === "vault" ? (
            <VaultSurface
              onClose={closeSurface}
              onHostsMayHaveChanged={() => {
                void listHosts()
                  .then(setHosts)
                  .catch((reason: unknown) => setError(String(reason)));
              }}
              onVaultReplaced={() => {
                closeSurface();
                setHosts([]);
                setProjects([]);
                setRunningSessions([]);
                // The projects of the vault that was here before are gone,
                // and what their terminals showed with them.
                for (const { id } of projects) goneProjects.current.add(id);
                for (const { id } of store.getState().closed ?? []) {
                  store.dispatch({ t: "letGo", id, shells: "keep" });
                }
                store.dispatch({
                  t: "closePanes",
                  ids: currentPanes().map((pane) => pane.id),
                });
                setAppMode("launcher");
                void vaultStatus()
                  .then(onStatus)
                  .catch((reason: unknown) => setError(String(reason)));
              }}
            />
          ) : activeSurface === "assist" ? (
            <AssistSurface
              onClose={closeSurface}
              onChanged={() => setAssistKeysEpoch((n) => n + 1)}
            />
          ) : activeSurface === "agents" ? (
            <AgentsSurface agents={agents} onClose={closeSurface} />
          ) : activeSurface === "identities" ? (
            <IdentitiesSurface onClose={closeSurface} />
          ) : railNav === "tunnels" ? (
            <TunnelsView
              hosts={hosts}
              activeTunnelCount={activeTunnelCount}
              onClose={() => {
                setRailNav("hosts");
              }}
            />
          ) : railNav === "files" ? (
            <FilesView
              hosts={hosts}
              openingFilesHostId={openingFilesHostId}
              onOpenFiles={(host) => void openFiles(host)}
              onClose={() => setRailNav("hosts")}
            />
          ) : (
            <>
              {/* Keep session panes mounted across home round-trips so xterm
                  scrollback survives. Out of sight they are inert: Tab must not
                  lead into a shell that nobody sees. */}
              {tabs.length > 0 ? (
                <div
                  className={cn(
                    "flex min-h-0 min-w-0 flex-1 flex-col",
                    !inWorkspace &&
                      "pointer-events-none absolute inset-0 z-0 opacity-0",
                  )}
                  inert={!inWorkspace}
                >
                  {assistAsk && inWorkspace && !blocksUi && activeTab &&
                    (activeTab.kind === "terminal" || activeTab.kind === "local") && (
                      <AssistCard
                        ask={assistAsk}
                        cwd={activeTab.cwd}
                        hostLabel={
                          activeTab.kind === "local"
                            ? "Local"
                            : (hosts.find((entry) => entry.id === activeTab.hostId)?.label ??
                              activeTab.title)
                        }
                        isLocal={activeTab.kind === "local"}
                        hostId={activeTab.kind === "local" ? undefined : activeTab.hostId}
                        reloadToken={assistKeysEpoch}
                        onOpenSettings={() => openSurface("assist")}
                        onClose={() => {
                          closeAssist();
                          focusSessionInputAfterEvent(activeTab.sessionId);
                        }}
                      />
                    )}

                  {inWorkspace &&
                    activeTab &&
                    activeTab.kind === "terminal" &&
                    activeTab.connected && (
                      <TunnelsPanel
                        sessionId={activeTab.sessionId}
                        connected={activeTab.connected}
                        agentForward={activeTab.agentForward}
                        agentForwardHint={activeTab.agentForwardHint}
                      />
                    )}

                  <section className="relative min-h-0 flex-1">
                    {zoomedId && inWorkspace && (
                      <div className="pointer-events-none absolute top-2 left-1/2 z-30 -translate-x-1/2 rounded border border-line bg-elevated/90 px-2 py-0.5 text-micro text-fg-muted">
                        Zoomed — {detectChromeStyle() === "mac" ? "⇧⌘↩" : "Ctrl+Shift+Enter"} to exit
                      </div>
                    )}

                    {/* Every tab with a terminal stays mounted, across home and
                        other tabs. Hidden with opacity, because
                        visibility:hidden stops xterm from painting on
                        WKWebView, and inert, so nothing in it has the keys. */}
                    {workspace.tabs.map((tab) => {
                      if (workspace.panes[tab.focus]?.kind === "sftp") return null;
                      const show = inWorkspace && tab.id === frontTab?.id;
                      return (
                        <div
                          key={tab.id}
                          className={cn(
                            "absolute inset-0",
                            show ? "z-10" : "pointer-events-none -z-10 opacity-0",
                          )}
                          inert={!show}
                        >
                          <SplitPanes
                            layout={tab.layout}
                            focusedId={tab.focus}
                            zoomedId={tab.zoomed}
                            narrow={narrow}
                            onFocus={activatePane}
                            onRatioChange={(splitId, ratio) =>
                              store.dispatch({ t: "resizeSplit", splitId, ratio })
                            }
                            renderPane={(paneId, focused) => {
                              const pane = workspace.panes[paneId];
                              return pane
                                ? renderTerminalSession(viewOf(pane), focused && show, show)
                                : null;
                            }}
                          />
                        </div>
                      );
                    })}

                    {/* They stay mounted as well: a browser keeps its folders
                        when another tab is in front and when it connects
                        again. */}
                    {tabs.map((tab) => {
                      if (tab.kind !== "sftp") return null;
                      const show = inWorkspace && tab.id === activeId;
                      return (
                        <FilesPane
                          key={tab.id}
                          of={tab}
                          place={hosts.find((host) => host.id === tab.hostId)?.label ?? tab.title}
                          show={show}
                          onNoticeAction={(action) => noticeAction(tab, action)}
                        />
                      );
                    })}
                  </section>

                </div>
              ) : null}

              {!inWorkspace ? (
                <Launcher
                  section={launcherSection}
                  onOpenLocal={() => openLocal()}
                  hosts={hosts}
                  projects={projects}
                  runningSessions={runningSessions}
                  sessionAttention={sessionAttention}
                  openHostIds={openHostIds}
                  error={error}
                  connectingHostId={connectingHostId}
                  openingFilesHostId={openingFilesHostId}
                  openingProjectId={openingProjectId}
                  onConnect={(host, opts) => connect(host, opts)}
                  onFiles={(host) => void openFiles(host)}
                  onAgent={openAgentOnHost}
                  onEditHost={setEditor}
                  onDeleteHost={setPendingDelete}
                  onOpenProject={(project) => openProject(project)}
                  onEditProject={setProjectEditor}
                  onDeleteProject={setPendingDeleteProject}
                  onReattach={(session) => reattachSession(session)}
                  keptByHost={keptByHost}
                  onSessions={setSessionsHost}
                  onEndSession={(session) => void killRunningSession(session)}
                  onAddHost={() => {
                    setHostDraft(undefined);
                    setEditor("new");
                  }}
                  onAddProject={() => setProjectEditor("new")}
                  onImport={() => setImportOpen(true)}
                  onLocal={() => openLocal()}
                  onQuickConnect={handleQuickConnect}
                  onCreateGroup={(name, hostIds) => {
                    void (async () => {
                      try {
                        for (const id of hostIds) {
                          const host = hosts.find((h) => h.id === id);
                          if (!host || host.tags.includes(name)) continue;
                          await setHostTags(id, [...host.tags, name]);
                        }
                        setHosts(await listHosts());
                      } catch (reason) {
                        setError(String(reason));
                      }
                    })();
                  }}
                  agentLabel={(id) => agentDisplayName(agents, id)}
                />
              ) : tabs.length === 0 ? (
                <div className="grid size-full place-items-center gap-2 p-8 text-ui text-fg-muted">
                  <span>No open tabs.</span>
                  <button
                    type="button"
                    className="cursor-pointer text-accent hover:underline"
                    onClick={goLauncher}
                  >
                    Back to hosts
                  </button>
                </div>
              ) : null}
            </>
          )}

          <div
            data-notices
            className={cn(
              "flex flex-col items-end gap-2",
              nativeInFront
                ? "shrink-0 has-[button]:border-t has-[button]:border-line has-[button]:px-4 has-[button]:py-2"
                : "pointer-events-none absolute right-4 bottom-16 z-30 w-96 max-w-[calc(100%-2rem)]",
            )}
          >
            {agentNotice && inWorkspace && (
              <button
                type="button"
                onClick={() => setAgentNotice(undefined)}
                className="pointer-events-auto max-w-full cursor-pointer rounded-md border border-accent/40 bg-elevated px-3 py-2 text-left text-micro text-fg shadow-lg shadow-shade/85"
              >
                {agentNotice}
              </button>
            )}
            <ClosedTabToast
              closed={workspace.closed}
              note={tabNote}
              hostName={(pane) => hostNameOf.current(pane)}
              reopenKeys={keysOf("T")}
              onReopen={reopenClosed}
              onEnd={(id) => store.dispatch({ t: "letGo", id, shells: "end" })}
              onDismissNote={() => setTabNote(undefined)}
            />
            {error && tabs.length > 0 && inWorkspace && (
              <button
                type="button"
                title="Dismiss"
                onClick={() => setError(undefined)}
                className="pointer-events-auto max-w-full cursor-pointer rounded-md border border-danger/40 bg-elevated px-3 py-2 text-left text-micro wrap-anywhere text-danger shadow-lg shadow-shade/85"
              >
                {error}
              </button>
            )}
          </div>
        </main>
      </div>

      <BlockMenuHost />

      <CloseQuestionDialog open={closeAsked} place={closeAskedPlace} />

      {sessionsHost && (
        <HostSessionsDialog
          key={sessionsHost.id}
          host={sessionsHost}
          elsewhere={openElsewhere}
          onReattach={(name) => {
            setSessionsHost(undefined);
            reattachHostSession(sessionsHost, name);
          }}
          onEnd={(name) => endHostSession(sessionsHost.id, name)}
          onClose={() => setSessionsHost(undefined)}
        />
      )}

      {missedOutput && (
        <MissedOutputDialog missed={missedOutput} onClose={() => setMissedOutput(undefined)} />
      )}

      <CommandPalette
        open={paletteOpen}
        hosts={hosts}
        projects={projects}
        runningSessions={runningSessions}
        canSplit={Boolean(activeTab && activeTab.kind !== "sftp")}
        zoomed={Boolean(zoomedId)}
        inWorkspace={inWorkspace}
        hasWorkspaceTabs={tabs.length > 0}
        onOpenChange={setPaletteOpen}
        onConnect={(host) => connect(host)}
        onFiles={(host) => void openFiles(host)}
        onOpenProject={(project) => openProject(project)}
        onReattach={(session) => reattachSession(session)}
        onSessions={setSessionsHost}
        canClose={Boolean(activeTab) && panesVisible}
        canKeep={Boolean(activeTab?.muxName && !activeTab.projectId && activeTab.kind === "terminal")}
        canReopen={Boolean(workspace.closed)}
        onCloseTab={(wish) => activeId && closePane(activeId, wish)}
        onReopenTab={() => reopenClosed()}
        onLocal={() => openLocal()}
        onGoLauncher={goLauncher}
        onGoWorkspace={enterWorkspace}
        onSplitRight={() => splitPane("horizontal")}
        onSplitDown={() => splitPane("vertical")}
        onToggleZoom={() => toggleZoom()}
        onGoToPane={frontTab?.layout.type === "split" ? goToPaneBeside : undefined}
        onNewWindow={() => openNewWindow()}
        onMoveToNewWindow={() => void moveActiveToNewWindow()}
        onAddHost={() => {
          setHostDraft(undefined);
          setEditor("new");
        }}
        onAddProject={() => setProjectEditor("new")}
        onImport={() => setImportOpen(true)}
        onSync={() => openSurface("vault")}
        onSettings={(section) => openSettings(section ?? "general")}
        onAssistSettings={() => openSurface("assist")}
        onOpenSurface={openSurface}
        onLock={() => void lockNow()}
        agentLabel={(id) => agentDisplayName(agents, id)}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        initialSection={settingsSection}
        sidebarCollapsed={railCollapsed}
        onSidebarCollapsedChange={setRailCollapsed}
        onOpenSurface={(surface) => {
          setSettingsOpen(false);
          openSurface(surface);
        }}
        appVersion={appVersion}
      />

      <Dialog
        open={aboutOpen}
        onOpenChange={setAboutOpen}
        title="Tethra"
        width="sm"
        description="Private, cross-platform SSH and SFTP workspace with an end-to-end encrypted vault."
        footer={
          <Button variant="subtle" onClick={() => setAboutOpen(false)}>
            Close
          </Button>
        }
      >
        <div className="flex items-center gap-3 rounded-md border border-line bg-base px-3 py-2.5">
          <Logo size={28} />
          <span className="flex flex-col">
            <span className="text-ui text-fg">
              Version {appVersion ?? "…"}
              {import.meta.env.DEV ? " (dev)" : ""}
            </span>
            <span className="text-micro text-fg-subtle">
              Vault encrypted with Argon2id and XChaCha20-Poly1305
            </span>
          </span>
        </div>
      </Dialog>

      <Dialog
        open={Boolean(prompt)}
        onOpenChange={(next) => {
          if (!next) void answerPrompt(false);
        }}
        dismissible={false}
        kicker="Unknown host key"
        title="Verify this server"
        description="This host has not been seen before. Confirm the fingerprint using a trusted channel before continuing."
        footer={
          <>
            <Button variant="subtle" onClick={() => void answerPrompt(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void answerPrompt(true)}>
              Trust and connect
            </Button>
          </>
        }
      >
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-md border border-line bg-base px-3 py-2.5 text-micro">
          <dt className="text-fg-subtle">Host</dt>
          <dd className="m-0 break-words text-fg" data-selectable>
            {hosts.find((host) => host.id === prompt?.hostId)?.label ?? "Not in the vault"}
          </dd>
          <dt className="text-fg-subtle">Algorithm</dt>
          <dd className="m-0 font-mono text-fg" data-selectable>
            {prompt?.algorithm}
          </dd>
          <dt className="text-fg-subtle">Fingerprint</dt>
          <dd className="m-0 break-all font-mono text-fg" data-selectable>
            {prompt?.fingerprint}
          </dd>
        </dl>
      </Dialog>

      <Dialog
        open={Boolean(pendingDelete)}
        onOpenChange={(next) => {
          if (!next) setPendingDelete(undefined);
        }}
        kicker="Delete host"
        title={`Remove ${pendingDelete?.label ?? ""}?`}
        description="The host record and its local password identity will be tombstoned in the vault. Active sessions for this host will close."
        footer={
          <>
            <Button variant="subtle" onClick={() => setPendingDelete(undefined)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()}>
              Delete
            </Button>
          </>
        }
      />

      <Dialog
        open={Boolean(pendingDeleteProject)}
        onOpenChange={(next) => {
          if (!next) setPendingDeleteProject(undefined);
        }}
        kicker="Delete project"
        title={`Remove ${pendingDeleteProject?.name ?? ""}?`}
        description="The project record will be tombstoned in the vault. Open terminals are left alone."
        footer={
          <>
            <Button
              variant="subtle"
              onClick={() => setPendingDeleteProject(undefined)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => void confirmDeleteProject()}
            >
              Delete
            </Button>
          </>
        }
      />

      {editor && (
        <HostFormModal
          initial={editor === "new" ? undefined : editor}
          draft={editor === "new" ? hostDraft : undefined}
          onClose={() => {
            setEditor(undefined);
            setHostDraft(undefined);
          }}
          onSaved={(host) => {
            setHosts((current) => {
              const index = current.findIndex((item) => item.id === host.id);
              if (index === -1) return [...current, host];
              const next = [...current];
              next[index] = host;
              return next;
            });
            setHostDraft(undefined);
          }}
        />
      )}

      {projectEditor && (
        <ProjectFormModal
          initial={projectEditor === "new" ? undefined : projectEditor}
          hosts={hosts}
          onClose={() => setProjectEditor(undefined)}
          onSaved={(project) => {
            setProjects((current) => {
              const index = current.findIndex((item) => item.id === project.id);
              if (index === -1) return [...current, project];
              const next = [...current];
              next[index] = project;
              return next;
            });
          }}
        />
      )}

      {importOpen && (
        <SshConfigImportModal
          onClose={() => setImportOpen(false)}
          onImported={(imported) => {
            setHosts((current) => {
              const byId = new Map(current.map((host) => [host.id, host]));
              for (const host of imported) byId.set(host.id, host);
              return [...byId.values()];
            });
          }}
        />
      )}

      {muxHint && (
        <ToolsHintDialog
          probe={muxHint.probe}
          sessionId={muxHint.sessionId}
          onInsert={insertToolCommand}
          onClose={() => setMuxHint(undefined)}
        />
      )}
    </div>
  );
}

/** Decode standard base64 PTY payloads from the terminal-event bus. */
function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
