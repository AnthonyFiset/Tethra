import { useEffect, useMemo, useRef, useState } from "react";
import { AssistBar } from "./components/AssistBar";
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
import { cn } from "./lib/cn";
import { BlockMenuHost } from "./terminal/BlockMenuHost";
import { HostFormModal } from "./hosts/HostFormModal";
import { SshConfigImportModal } from "./hosts/SshConfigImportModal";
import { SURFACE_NAV_EXPAND_MIN_PX } from "./lib/breakpoints";
import {
  getIdleLockSecs,
  getLandingPref,
  getTerminalBlocksUi,
} from "./lib/prefs";
import {
  mergeAttention,
  type SessionAttention,
} from "./lib/sessionAttention";
import { maybeNotifyAttention } from "./lib/agentNotify";
import {
  getAppVersion,
  closeSftp,
  closeTerminal,
  deleteHost,
  deleteProject,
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
  onMenuCommand,
  onSyncCompleted,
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
  type AssistContextPayload,
  type AgentSpecDto,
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
import { projectLaunchScript, sleep } from "./projects/launch";
import { startActivityHeartbeat } from "./sessions/activityHeartbeat";
import { startConnectionNudge } from "./sessions/connectionNudge";
import { seedAfterReattach, type ReattachSeeding } from "./sessions/reattach";
import { WATCH_INTERVAL_MS, WatchPoll } from "./sessions/watchPoll";
import { SftpBrowser } from "./sftp/SftpBrowser";
import {
  markAgentLaunched,
  clearTerminal,
  copyTerminalSelection,
  createTerminal,
  disposeTerminal,
  focusTerminal,
  getTerminalInstance,
  pasteTerminalText,
  persistProjectScrollback,
  resetTerminal,
  restoreProjectScrollback,
  selectAllInTerminal,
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
import { injectShellText } from "./terminal/inject";
import { wireNativeEngine } from "./terminal/nativeWiring";
import { clearScrollbackSnapshot } from "./terminal/scrollback";
import { rerunLastBlock } from "./terminal/blockMenuBridge";
import { sessionRunsAgentCommand, setBlockRerunHandler } from "./terminal/blocks";
import { scheduleBlockOverlaySync } from "./terminal/blockOverlay";
import { bindSettingsOpener } from "./terminal/features";
import { SplitPanes } from "./terminal/SplitPanes";
import { SessionView } from "./components/SessionView";
import { focusSessionInputAfterEvent } from "./terminal/input/focus";
import { noteUserBytes } from "./terminal/inputLane";
import { setSessionMultiplexed } from "./terminal/paste";
import {
  type LayoutNode,
  leaf,
  splitLeaf,
  removeSession as removeFromLayout,
  containsSession,
} from "./terminal/layout";
import {
  currentWindowLabel,
  isMainWindow,
  moveTabsToNewWindow,
  openWorkspaceWindow,
  takePendingTransfer,
  workspaceBus,
  type WorkspaceTab,
  type WorkspaceTransfer,
} from "./terminal/windows";
import { LockScreen } from "./vault/LockScreen";
import { worksWhileLocked } from "./vault/lockedCommands";
import { VaultGate } from "./vault/VaultGate";

interface Tab {
  sessionId: string;
  hostId: string;
  title: string;
  kind: "terminal" | "local" | "sftp";
  connected: boolean;
  /** Named tmux session on the host (persistence + restore + reconnect). */
  muxName?: string;
  color?: string | null;
  remotePath?: string;
  localPath?: string;
  /** Last OSC 7 working directory, when reported. */
  cwd?: string;
  /** Last OSC 133;G git branch, when reported. */
  gitBranch?: string;
  /** Vault project id when this tab was opened from a project. */
  projectId?: string;
  /** `off` | `active` | `unavailable` — SSH agent forwarding for this session. */
  agentForward?: string;
  agentForwardHint?: string;
}

/** Dedupe paste when macOS fires both keydown and Edit→Paste. */
let lastTerminalPasteAt = 0;

const transcriptDecoder = new TextDecoder();

// Once for this window, before its first terminal.
wireNativeEngine();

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
  useEffect(() => startActivityHeartbeat(window), []);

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
  const [projects, setProjects] = useState<ProjectSummaryDto[]>([]);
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
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [appMode, setAppMode] = useState<"launcher" | "workspace">("launcher");
  const [activeId, setActiveId] = useState<string>();
  const [layout, setLayout] = useState<LayoutNode | null>(null);
  const [zoomedId, setZoomedId] = useState<string>();
  const [findSessionId, setFindSessionId] = useState<string>();
  const [tunnelActiveBySession, setTunnelActiveBySession] = useState<
    Record<string, number>
  >({});
  const [narrow, setNarrow] = useState(() =>
    window.matchMedia("(max-width: 767px)").matches,
  );
  const outputHandlers = useRef(new Map<string, (event: TerminalEvent) => void>());
  // Terminals that have just reattached to a tmux session and do not know yet
  // what their pane is doing.
  const reattachSeeds = useRef(new Map<string, ReattachSeeding>());
  const transcripts = useRef(new Map<string, string>());
  const lastExitCodes = useRef(new Map<string, number>());
  const [connectingHostId, setConnectingHostId] = useState<string>();
  const [openingFilesHostId, setOpeningFilesHostId] = useState<string>();
  const [openingProjectId, setOpeningProjectId] = useState<string>();
  const [openingLocal, setOpeningLocal] = useState(false);
  const [error, setError] = useState<string>();
  const [prompt, setPrompt] = useState<HostKeyPrompt>();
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
  const [railCollapsed, setRailCollapsed] = useState(
    () =>
      !window.matchMedia(`(min-width: ${SURFACE_NAV_EXPAND_MIN_PX}px)`).matches,
  );
  /** Warp-style: sidebar is fully shown or fully hidden (⌘B / titlebar). */
  const [railHidden, setRailHidden] = useState(
    () => localStorage.getItem("tethra.railHidden") === "1",
  );
  /** Reconnect attempt counts per dropped session. */
  const reconnectAttempts = useRef(new Map<string, number>());
  /** Live hosts list for callbacks outside React render. */
  const hostsRef = useRef<HostSummaryDto[]>([]);
  /** Home filter: overview, hosts-only, or projects-only. */
  const [launcherSection, setLauncherSection] = useState<
    "all" | "hosts" | "projects"
  >("all");
  const [assistOpen, setAssistOpen] = useState(false);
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

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const zoomedIdRef = useRef(zoomedId);
  zoomedIdRef.current = zoomedId;
  const menuHandlerRef = useRef<(commandId: string) => void>(() => undefined);
  const lockedRef = useRef(!status.unlocked);
  lockedRef.current = !status.unlocked;

  useEffect(() => {
    void initNativeMetalSupport();
    void getAppVersion()
      .then(setAppVersion)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    listHosts()
      .then(setHosts)
      .catch((reason: unknown) => setError(String(reason)))
      .finally(() => setHostsLoaded(true));
    listProjects()
      .then(setProjects)
      .catch((reason: unknown) => setError(String(reason)))
      .finally(() => setProjectsLoaded(true));
    listAgents()
      .then(setAgents)
      .catch((reason: unknown) => setError(String(reason)));
    void refreshRunningSessions().catch((reason: unknown) =>
      setError(String(reason)),
    );
    let unlistenPrompt: (() => void) | undefined;
    let unlistenSync: (() => void) | undefined;
    onHostKeyPrompt(setPrompt).then((fn) => {
      unlistenPrompt = fn;
    });
    onSyncCompleted(() => {
      void listHosts()
        .then(setHosts)
        .catch((reason: unknown) => setError(String(reason)));
      void listProjects()
        .then(setProjects)
        .catch((reason: unknown) => setError(String(reason)));
      void refreshRunningSessions().catch((reason: unknown) =>
        setError(String(reason)),
      );
    }).then((fn) => {
      unlistenSync = fn;
    });
    return () => {
      unlistenPrompt?.();
      unlistenSync?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void onTerminalEvent((sessionId, event) => {
      outputHandlers.current.get(sessionId)?.(event);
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
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void onTunnelChanged((status) => {
      void tunnelList(status.sessionId)
        .then((list) => {
          if (cancelled) return;
          const active = list.filter((t) => t.state === "active").length;
          setTunnelActiveBySession((current) => ({
            ...current,
            [status.sessionId]: active,
          }));
        })
        .catch(() => undefined);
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
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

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

  useEffect(() => {
    if (!status.unlocked) {
      // Local shells live on behind the lock screen. Their tabs stay, and so
      // do their terminals: nothing would give them new ones.
      const closing = tabsRef.current.filter((tab) => tab.kind === "terminal");
      void (async () => {
        for (const tab of closing) {
          if (tab.projectId) {
            await persistProjectScrollback(tab.sessionId, tab.projectId);
          }
          disposeTerminal(tab.sessionId);
          outputHandlers.current.delete(tab.sessionId);
        }
      })();
      setLayout(null);
      setZoomedId(undefined);
      setAppMode("launcher");
      setTabs((current) => {
        const local = current.filter((tab) => tab.kind === "local");
        setActiveId((active) =>
          local.some((tab) => tab.sessionId === active)
            ? active
            : local[0]?.sessionId,
        );
        return local;
      });
      setPrompt(undefined);
      setEditor(undefined);
      setImportOpen(false);
      setPendingDelete(undefined);
      setPaletteOpen(false);
      setSettingsOpen(false);
    } else {
      void vaultSetIdleLockSecs(getIdleLockSecs()).catch(() => undefined);
      if (getLandingPref() === "workspace") {
        setAppMode("workspace");
      }
    }
  }, [status.unlocked]);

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

  // --- Session restore across app restarts -------------------------------
  // tmux keeps the remote side alive; persist which tabs were open so a
  // relaunch reattaches them automatically after unlock.
  const restoredTabs = useRef(false);

  useEffect(() => {
    if (!status.unlocked || !restoredTabs.current) return;
    const entries = tabsRef.current
      .filter((t) => t.kind === "terminal" || t.kind === "local")
      .map((t) => ({
        hostId: t.hostId,
        muxName: t.muxName ?? null,
        projectId: t.projectId ?? null,
      }));
    localStorage.setItem("tethra.openTabs", JSON.stringify(entries));
  }, [tabs, status.unlocked]);

  useEffect(() => {
    if (restoredTabs.current) return;
    if (!status.unlocked || !hostsLoaded || !projectsLoaded) return;
    if (tabsRef.current.length > 0) {
      restoredTabs.current = true;
      return;
    }
    restoredTabs.current = true;
    type SavedTab = {
      hostId: string;
      muxName?: string | null;
      projectId?: string | null;
    };
    let saved: SavedTab[] = [];
    try {
      saved = JSON.parse(
        localStorage.getItem("tethra.openTabs") ?? "[]",
      ) as SavedTab[];
    } catch {
      return;
    }
    if (saved.length === 0) return;
    void (async () => {
      for (const entry of saved) {
        try {
          if (entry.projectId) {
            // Project tabs have no per-tab muxName — the project's own
            // tmux session is the anchor. Relaunch reattaches (`-A`) and
            // keeps the tab bound to the project (title, agent chrome,
            // running-session dedupe) instead of opening a bare host shell.
            const project = projects.find((p) => p.id === entry.projectId);
            if (project) await openProject(project);
          } else if (entry.hostId === "local") {
            await openLocal();
          } else {
            const host = hosts.find((h) => h.id === entry.hostId);
            if (host) {
              await connect(host, {
                forceNew: true,
                muxName: entry.muxName ?? undefined,
              });
            }
          }
        } catch {
          // Failures surface through the normal error state; keep restoring.
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.unlocked, hostsLoaded, projectsLoaded]);

  function adoptTransfer(transfer: WorkspaceTransfer): void {
    setTabs((current) => {
      const byId = new Map(current.map((tab) => [tab.sessionId, tab]));
      for (const tab of transfer.tabs) {
        byId.set(tab.sessionId, tab);
      }
      return [...byId.values()];
    });

    if (transfer.layoutJson) {
      try {
        setLayout(JSON.parse(transfer.layoutJson) as LayoutNode);
      } catch {
        setLayout(null);
      }
    } else {
      setLayout(null);
    }

    if (transfer.activeId) setActiveId(transfer.activeId);
    if (transfer.zoomedId) setZoomedId(transfer.zoomedId);

    for (const tab of transfer.tabs) {
      if (tab.kind === "terminal" || tab.kind === "local") {
        wireTerminal(tab.sessionId);
        if ((tab as Tab).muxName || tab.projectId) {
          setSessionMultiplexed(tab.sessionId, true);
        }
        void attachOutput(
          tab.sessionId,
          tab.kind === "local" ? "Local shell closed." : "Connection closed.",
          tab.projectId ? { restoreProjectId: tab.projectId } : undefined,
        );
      }
    }
  }

  useEffect(() => {
    const label = currentWindowLabel();
    const bus = workspaceBus();

    bus.onmessage = (event) => {
      const transfer = event.data as WorkspaceTransfer;
      if (transfer.fromLabel === label) return;
      if (transfer.type === "adopt" && transfer.toLabel === label) {
        adoptTransfer(transfer);
      } else if (transfer.type === "reclaim" && isMainWindow()) {
        adoptTransfer(transfer);
      }
    };

    const pending = takePendingTransfer(label);
    if (pending) adoptTransfer(pending);

    return () => {
      bus.close();
    };
  }, []);

  useEffect(() => {
    if (isMainWindow()) return;

    let unlisten: (() => void) | undefined;

    void onCurrentWebviewCloseRequested(async ({ preventDefault, destroy }) => {
      preventDefault();

      const currentTabs = tabsRef.current;
      const currentLayout = layoutRef.current;
      const bus = workspaceBus();
      bus.postMessage({
        type: "reclaim",
        fromLabel: currentWindowLabel(),
        tabs: currentTabs as WorkspaceTab[],
        layoutJson: currentLayout ? JSON.stringify(currentLayout) : null,
        activeId: activeIdRef.current,
        zoomedId: zoomedIdRef.current,
      } satisfies WorkspaceTransfer);
      bus.close();

      for (const tab of currentTabs) {
        if (tab.kind === "terminal" || tab.kind === "local") {
          if (tab.projectId) {
            await persistProjectScrollback(tab.sessionId, tab.projectId);
          }
          disposeTerminal(tab.sessionId);
          outputHandlers.current.delete(tab.sessionId);
        }
      }

      await destroy();
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      unlisten?.();
    };
  }, []);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.sessionId === activeId),
    [activeId, tabs],
  );

  useEffect(() => {
    hostsRef.current = hosts;
  }, [hosts]);

  function toggleRail(): void {
    // Warp-style: ⌘B / titlebar button fully shows or hides the sidebar.
    setRailHidden((value) => {
      localStorage.setItem("tethra.railHidden", value ? "0" : "1");
      return !value;
    });
  }

  async function attachOutput(
    sessionId: string,
    closedMessage: string,
    options?: { restoreProjectId?: string },
  ): Promise<void> {
    const pending: TerminalEvent[] = [];
    let ready = !options?.restoreProjectId;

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
          void maybeNotifyAttention({
            state: merged.state,
            title: session?.projectName ?? "Agent",
            body: merged.message,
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
        writeTerminal(sessionId, bytes);
        appendTranscript(sessionId, bytes);
      } else if (event.kind === "block") {
        reattachSeeds.current.get(sessionId)?.noteShellMark();
        const exitRaw = event as {
          exit_code?: number | null;
          exitCode?: number | null;
        };
        const exitCode =
          typeof exitRaw.exitCode === "number"
            ? exitRaw.exitCode
            : typeof exitRaw.exit_code === "number"
              ? exitRaw.exit_code
              : null;
        deliverBlockEvent(sessionId, event);
        if (typeof exitCode === "number") {
          lastExitCodes.current.set(sessionId, exitCode);
        }
        if (event.phase === "commandEnd" && typeof exitCode === "number") {
          applyPtyAttention(sessionId, {
            state: exitCode === 0 ? "done" : "failed",
            message: undefined,
          }, "exit");
        } else if (
          event.phase === "commandStart" ||
          event.phase === "outputStart"
        ) {
          applyPtyAttention(sessionId, { state: "running" }, "activity");
        }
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
        // running here (project session, or a known agent CLI in the
        // current block). Shell bells — tab-completion, ^G — must never
        // raise the "Waiting for you" banner on a plain terminal.
        if (
          event.source === "bel" &&
          !ptyToRunning.current.has(sessionId) &&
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
        setTabs((current) =>
          current.map((tab) =>
            tab.sessionId === sessionId ? { ...tab, connected: false } : tab,
          ),
        );
        writeTerminalMessage(sessionId, `\x1b[90m${closedMessage}\x1b[0m`);
        // Auto-reconnect: a dropped connection (sleep, wifi change) on a
        // named-mux tab reattaches to the same tmux session — up to 3 tries.
        const droppedTab = tabsRef.current.find(
          (t) => t.sessionId === sessionId,
        );
        if (
          droppedTab?.kind === "terminal" &&
          droppedTab.muxName &&
          droppedTab.hostId !== "local"
        ) {
          const tries = reconnectAttempts.current.get(sessionId) ?? 0;
          if (tries < 3) {
            reconnectAttempts.current.set(sessionId, tries + 1);
            const delay = 1500 * (tries + 1);
            writeTerminalMessage(
              sessionId,
              `\x1b[90mreconnecting in ${Math.round(delay / 1000)}s…\x1b[0m`,
            );
            const hostId = droppedTab.hostId;
            const muxName = droppedTab.muxName;
            window.setTimeout(() => {
              const still = tabsRef.current.find(
                (t) => t.sessionId === sessionId,
              );
              if (!still || still.connected) return;
              const hostEntry = hostsRef.current.find((h) => h.id === hostId);
              if (!hostEntry) return;
              // Replace the dead tab with a fresh attach to the same mux.
              void closeTab(sessionId, { keepMux: true }).then(() =>
                connect(hostEntry, { forceNew: true, muxName }),
              );
            }, delay);
          }
        }
      }
    };

    outputHandlers.current.set(sessionId, (event) => {
      if (!ready) {
        pending.push(event);
        return;
      }
      handle(event);
    });

    if (options?.restoreProjectId) {
      await restoreProjectScrollback(sessionId, options.restoreProjectId);
      ready = true;
      for (const event of pending) {
        handle(event);
      }
    }
  }

  function appendTranscript(sessionId: string, bytes: Uint8Array): void {
    const chunk = transcriptDecoder.decode(bytes);
    const prev = transcripts.current.get(sessionId) ?? "";
    const next = (prev + chunk).slice(-16_384);
    transcripts.current.set(sessionId, next);
  }

  function assistContextForActive(): AssistContextPayload | undefined {
    if (!activeTab || (activeTab.kind !== "terminal" && activeTab.kind !== "local")) {
      return undefined;
    }
    const host =
      activeTab.kind === "local"
        ? undefined
        : hosts.find((entry) => entry.id === activeTab.hostId);
    return {
      cwd: activeTab.cwd,
      hostLabel:
        activeTab.kind === "local"
          ? "Local"
          : (host?.label ?? activeTab.title),
      isLocal: activeTab.kind === "local",
      transcriptTail: transcripts.current.get(activeTab.sessionId) ?? "",
      lastExitCode: lastExitCodes.current.get(activeTab.sessionId),
    };
  }

  function insertAssistCommand(command: string): void {
    if (!activeTab || (activeTab.kind !== "terminal" && activeTab.kind !== "local")) {
      return;
    }
    // Never append newline — user must press Enter to run.
    injectShellText(activeTab.sessionId, command, { run: false });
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

  function wireTerminal(sessionId: string, useNative = false): void {
    const callbacks = {
      onInput: (data: Uint8Array) => {
        void sendTerminalInput(sessionId, data).catch((reason: unknown) => {
          writeTerminalMessage(sessionId, `Input error: ${String(reason)}`);
        });
      },
      onResize: (cols: number, rows: number) => {
        saveLastPtySize(cols, rows);
        if (!useNative) {
          void resizeTerminal(sessionId, cols, rows);
        }
      },
      onCwd: (cwd: string) => {
        setTabs((current) =>
          current.map((tab) =>
            tab.sessionId === sessionId ? { ...tab, cwd } : tab,
          ),
        );
      },
      onGitBranch: (gitBranch: string) => {
        setTabs((current) =>
          current.map((tab) =>
            tab.sessionId === sessionId ? { ...tab, gitBranch } : tab,
          ),
        );
      },
    };
    if (useNative) {
      registerNativeMetalSession(sessionId, callbacks);
    } else {
      createTerminal(sessionId, callbacks);
    }
    setBlockRerunHandler(sessionId, (command) => {
      injectShellText(sessionId, command, { run: false });
    });
  }

  /**
   * Focus a session in the tab bar. For a single leaf, always retarget the
   * layout. Only keep an existing layout when it's a split that already
   * contains the session (pane focus within a split).
   */
  function activateSession(sessionId: string): void {
    setActiveId(sessionId);
    setZoomedId((current) =>
      current && current !== sessionId ? undefined : current,
    );
    setLayout((current) => {
      if (current?.type === "split" && containsSession(current, sessionId)) {
        return current;
      }
      return leaf(sessionId);
    });
  }

  function enterWorkspace(): void {
    // The Tunnels/Files pickers render over the workspace while railNav
    // points at them — entering the workspace means the user wants their
    // session panes, so always clear the overlay (opening an SFTP browser
    // left the Files picker stacked on top of it).
    setRailNav((nav) =>
      nav === "files" || nav === "tunnels" ? "hosts" : nav,
    );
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
    setAssistOpen(false);
    setZoomedId(undefined);
    if (!activeSurface) {
      setRailNav("hosts");
    }
  }

  function pasteIntoTerminal(sessionId: string, text: string): void {
    // Debounce: macOS may deliver both Edit→Paste and DOM paste / keydown.
    const now = Date.now();
    if (now - lastTerminalPasteAt < 80) return;
    lastTerminalPasteAt = now;
    // A native terminal says itself why a paste did not go through.
    void pasteTerminalText(sessionId, text).catch(() => undefined);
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

  function handleMenuCommand(commandId: string): void {
    if (!status.unlocked && !worksWhileLocked(commandId)) return;
    // Behind the lock screen no session is the one the user works in.
    const active = status.unlocked
      ? tabsRef.current.find((tab) => tab.sessionId === activeIdRef.current)
      : undefined;
    const terminalActive =
      active && (active.kind === "terminal" || active.kind === "local");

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
        if (active && active.kind !== "sftp" && active.hostId !== "local") {
          const host = hosts.find((h) => h.id === active.hostId);
          if (host) void connect(host);
        } else if (hosts[0]) {
          void connect(hosts[0]);
        }
        break;
      case "file.new_local":
        void openLocal();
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
        if (activeIdRef.current) void closeTab(activeIdRef.current);
        break;
      case "edit.copy": {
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
        if (domSelection && (!terminalActive || dialogSelection())) {
          void writeClipboardText(domSelection);
          break;
        }
        if (terminalActive && active) {
          void copyTerminalSelection(active.sessionId);
        }
        break;
      }
      case "edit.paste": {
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
        if (terminalActive && active) {
          void readClipboardText().then((text) => {
            if (!text) return;
            pasteIntoTerminal(active.sessionId, text);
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
        if (terminalActive && active) selectAllInTerminal(active.sessionId);
        break;
      }
      case "view.toggle_sidebar":
        toggleRail();
        break;
      case "view.launcher":
        goLauncher();
        break;
      case "view.split_right":
        void splitPane("horizontal");
        break;
      case "view.split_down":
        void splitPane("vertical");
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
        if (terminalActive && active) clearTerminal(active.sessionId);
        break;
      case "terminal.find":
        if (terminalActive && active) setFindSessionId(active.sessionId);
        break;
      case "terminal.reset":
        if (terminalActive && active) resetTerminal(active.sessionId);
        break;
      case "terminal.assist":
        if (terminalActive) setAssistOpen(true);
        break;
      case "terminal.rerun_last":
        if (terminalActive && active) void rerunLastBlock(active.sessionId);
        break;
      case "go.palette":
        setPaletteOpen(true);
        break;
      case "go.next_tab": {
        const list = tabsRef.current;
        if (list.length === 0) break;
        const idx = list.findIndex(
          (tab) => tab.sessionId === activeIdRef.current,
        );
        const next = list[(idx + 1) % list.length];
        if (next) selectTab(next.sessionId);
        break;
      }
      case "go.prev_tab": {
        const list = tabsRef.current;
        if (list.length === 0) break;
        const idx = list.findIndex(
          (tab) => tab.sessionId === activeIdRef.current,
        );
        const prev = list[(idx - 1 + list.length) % list.length];
        if (prev) selectTab(prev.sessionId);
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
      onFocus: (sessionId) => {
        setActiveId(sessionId);
      },
      onAction: (sessionId, action) => {
        if (lockedRef.current) return;
        switch (action.kind) {
          case "assist":
            activateSession(sessionId);
            setAssistOpen(true);
            break;
          case "find":
            setFindSessionId(sessionId);
            break;
          case "splitRight":
            activateSession(sessionId);
            menuHandlerRef.current("view.split_right");
            break;
          case "splitDown":
            activateSession(sessionId);
            menuHandlerRef.current("view.split_down");
            break;
          case "closeTab":
            activateSession(sessionId);
            menuHandlerRef.current("file.close_tab");
            break;
          case "zoomDelta":
            zoomTerminal(action.delta > 0 ? 1 : -1);
            break;
          case "zoomReset":
            zoomTerminal(0);
            break;
          case "switchTab": {
            const target = tabsRef.current[action.index];
            if (target) {
              activateSession(target.sessionId);
              enterWorkspace();
              if (target.kind !== "sftp") focusTerminal(target.sessionId);
            }
            break;
          }
          default:
            break;
        }
      },
    });
  }, []);

  function selectTab(sessionId: string): void {
    activateSession(sessionId);
    enterWorkspace();
    const tab = tabs.find((item) => item.sessionId === sessionId);
    if (tab && tab.kind !== "sftp") focusTerminal(sessionId);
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
      void openProject(related[0]);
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
      void connect(match);
      return;
    }
    setHostDraft(draft);
    setEditor("new");
  }

  async function connect(
    host: HostSummaryDto,
    opts?: { forceNew?: boolean; muxName?: string },
  ): Promise<void> {
    // Focus an already-open terminal for this host unless the caller asks
    // for a new session (tab-strip +, modifier).
    if (!opts?.forceNew) {
      const existing = tabsRef.current.find(
        (tab) =>
          tab.hostId === host.id &&
          tab.kind === "terminal" &&
          tab.connected,
      );
      if (existing) {
        activateSession(existing.sessionId);
        enterWorkspace();
        focusTerminal(existing.sessionId);
        return;
      }
    }

    setError(undefined);
    setConnectingHostId(host.id);
    const t0 = performance.now();
    // Optimistic pane: show workspace + connecting tab before SSH returns.
    const pendingId = `pending-${crypto.randomUUID()}`;
    // Stable per-tab tmux session: the shell lives on the host and survives
    // app restarts; restore/reconnect reattach by this name.
    const muxName =
      opts?.muxName ?? `tethra-${crypto.randomUUID().slice(0, 8)}`;
    setTabs((current) => [
      ...current,
      {
        sessionId: pendingId,
        hostId: host.id,
        title: host.label,
        kind: "terminal",
        connected: false,
        color: host.color,
        muxName,
      },
    ]);
    activateSession(pendingId);
    enterWorkspace();
    const tPaint = performance.now();
    console.info(
      `[tethra-open] ${host.label} optimistic paint ${(tPaint - t0).toFixed(0)}ms`,
    );

    try {
      const size = readLastPtySize();
      const nativeOpts = await resolveNativeOpenOpts();
      const opened = await openTerminal(
        host.id,
        size.cols,
        size.rows,
        muxName,
        nativeOpts,
      );
      const tOpen = performance.now();
      console.info(
        `[tethra-open] ${host.label} open_terminal ${(tOpen - t0).toFixed(0)}ms (ssh=${(tOpen - tPaint).toFixed(0)}ms)`,
      );
      const sessionId = opened.sessionId;
      wireTerminal(sessionId, nativeOpts.nativeEngine);
      // tmux keeps bracketed paste on for this terminal, whatever its pane wants.
      setSessionMultiplexed(sessionId, true);
      if (opts?.muxName && getTerminalBlocksUi()) {
        // Reattach (restore/reconnect): tmux redraws the screen and replays no
        // shell mark, so the host is asked what the pane is doing. Nothing is
        // typed into the pane to find out: a key would run a half-typed
        // command or answer the question a program is asking.
        const seeding = seedAfterReattach(sessionId, {
          isLive: () => outputHandlers.current.has(sessionId),
          onSettled: () => reattachSeeds.current.delete(sessionId),
        });
        reattachSeeds.current.set(sessionId, seeding);
      }
      void attachOutput(sessionId, "Connection closed.");
      const connectedAt = new Date().toISOString();
      setHosts((current) =>
        current.map((entry) =>
          entry.id === host.id
            ? { ...entry, lastConnectedAt: connectedAt }
            : entry,
        ),
      );
      setTabs((current) =>
        current.map((tab) =>
          tab.sessionId === pendingId
            ? {
                sessionId,
                hostId: host.id,
                title: host.label,
                kind: "terminal" as const,
                connected: true,
                muxName,
                color: host.color,
                agentForward: opened.agentForward,
                agentForwardHint: opened.agentForwardHint ?? undefined,
              }
            : tab,
        ),
      );
      activateSession(sessionId);
      // Probes stay off the critical path.
      void maybeShowToolsHint(sessionId, host.id, []);
      console.info(
        `[tethra-open] ${host.label} ready ${(performance.now() - t0).toFixed(0)}ms`,
      );
    } catch (reason) {
      setTabs((current) => current.filter((tab) => tab.sessionId !== pendingId));
      setError(String(reason));
      console.warn(
        `[tethra-open] ${host.label} failed after ${(performance.now() - t0).toFixed(0)}ms`,
        reason,
      );
    } finally {
      setConnectingHostId(undefined);
    }
  }

  async function openLocal(): Promise<void> {
    setError(undefined);
    setOpeningLocal(true);
    try {
      const size = readLastPtySize();
      const nativeOpts = await resolveNativeOpenOpts();
      const sessionId = await openLocalTerminal(
        size.cols,
        size.rows,
        undefined,
        nativeOpts,
      );
      wireTerminal(sessionId, nativeOpts.nativeEngine);
      void attachOutput(sessionId, "Local shell closed.");
      setTabs((current) => [
        ...current,
        {
          sessionId,
          hostId: "local",
          title: "Local",
          kind: "local",
          connected: true,
          color: "#8B8B8B",
        },
      ]);
      activateSession(sessionId);
      enterWorkspace();

      void maybeShowToolsHint(sessionId, undefined, []);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setOpeningLocal(false);
    }
  }

  async function maybeShowToolsHint(
    sessionId: string,
    hostId: string | undefined,
    agentCommands: string[],
  ): Promise<void> {
    try {
      const probe = await probeHostTools(hostId, agentCommands);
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
    injectShellText(sessionId, command, { run });
  }

  async function openProject(project: ProjectSummaryDto): Promise<void> {
    setError(undefined);
    setOpeningProjectId(project.id);
    try {
      const agents = await listAgents();
      const { agent, migratedFrom } = resolveAgentForLaunch(
        agents,
        project.defaultAgent,
      );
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

      // Focus an already-open tab for this project.
      const existing = tabsRef.current.find(
        (tab) => tab.projectId === project.id,
      );
      if (existing) {
        activateSession(existing.sessionId);
        enterWorkspace();
        if (existing.kind !== "sftp") focusTerminal(existing.sessionId);
        return;
      }

      // Probe the real machine (local or remote) — never the wrong OS.
      const probeHostId =
        project.location.kind === "remote"
          ? project.location.hostId
          : undefined;
      const agentCmds =
        agent?.command?.trim() && agent.id !== "shell"
          ? [agent.command.trim()]
          : [];
      const probe = await probeHostTools(probeHostId, agentCmds).catch(
        () => undefined,
      );
      const muxOnHost = Boolean(probe?.hasTmux || probe?.hasZellij);

      let sessionId: string;
      let agentForward: string | undefined;
      let agentForwardHint: string | undefined;
      let hostId: string;
      let color: string | null | undefined;
      let kind: Tab["kind"];
      let cwdAlreadySet = false;

      const initialSize = readLastPtySize();
      const nativeOpts = await resolveNativeOpenOpts();
      if (project.location.kind === "local") {
        sessionId = await openLocalTerminal(
          initialSize.cols,
          initialSize.rows,
          project.location.path,
          nativeOpts,
        );
        hostId = "local";
        color = "#8B8B8B";
        kind = "local";
        cwdAlreadySet = true;
      } else {
        const host = hosts.find(
          (entry) =>
            project.location.kind === "remote" &&
            entry.id === project.location.hostId,
        );
        if (!host) {
          throw new Error("Project host is missing from the vault.");
        }
        const opened = await openTerminal(
          host.id,
          initialSize.cols,
          initialSize.rows,
          undefined,
          nativeOpts,
        );
        sessionId = opened.sessionId;
        agentForward = opened.agentForward;
        agentForwardHint = opened.agentForwardHint ?? undefined;
        hostId = host.id;
        color = host.color;
        kind = "terminal";
      }

      wireTerminal(sessionId, nativeOpts.nativeEngine);
      // The launch script starts a persistent agent inside tmux or zellij.
      if (agent?.persistent && muxOnHost) setSessionMultiplexed(sessionId, true);
      await attachOutput(sessionId, "Connection closed.", {
        restoreProjectId: project.id,
      });
      setTabs((current) => [
        ...current,
        {
          sessionId,
          hostId,
          title: project.name,
          kind,
          connected: true,
          color,
          projectId: project.id,
          agentForward,
          agentForwardHint,
        },
      ]);
      activateSession(sessionId);
      enterWorkspace();

      if (probe && shouldShowToolsHint(probe)) {
        setMuxHint({ probe, sessionId });
      }

      await sleep(450);
      const byok = await prepareProjectByok(project.id).catch(() => null);
      const script = projectLaunchScript({
        projectId: project.id,
        path: project.location.path,
        agent,
        remote: project.location.kind === "remote",
        platform: probe?.platform,
        muxAvailable: muxOnHost,
        cwdAlreadySet,
        byokEnvPath: byok?.envPath,
      });
      if (script) {
        noteUserBytes(sessionId);
        await sendTerminalInput(sessionId, new TextEncoder().encode(script), {
          force: true,
        });
      }
      // The agent CLI is the session's command — no shell, no OSC 133 ever.
      // Tell the terminal layer so chrome + prompt panel stand down now.
      if (agent) markAgentLaunched(sessionId);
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

      if (
        project.location.kind === "remote" &&
        agent?.persistent &&
        hostId !== "local"
      ) {
        const marked = await markProjectRunning(
          project.id,
          hostId,
          agent.id,
        );
        ptyToRunning.current.set(sessionId, marked.id);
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
    } finally {
      setOpeningProjectId(undefined);
    }
  }

  async function reattachSession(
    session: RunningSessionSummaryDto,
  ): Promise<void> {
    const project = projects.find((entry) => entry.id === session.projectId);
    if (!project) {
      setError("Project for that running session is missing from the vault.");
      return;
    }
    await openProject(project);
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
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void onAgentNotificationAction((runningSessionId) => {
      const session = runningSessionsRef.current.find(
        (s) => s.id === runningSessionId,
      );
      if (!session) return;
      void focusMainWindow().catch(() => undefined);
      void reattachSession(session);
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
      tabsRef.current.some(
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
          tabsRef.current
            .filter((tab) => tab.kind === "terminal" && tab.connected)
            .map((tab) => tab.sessionId),
      }),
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
      const openTab = tabsRef.current.find(
        (tab) => tab.projectId === session.projectId,
      );
      if (openTab) {
        await closeTab(openTab.sessionId);
      }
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
      setTabs((current) => [
        ...current,
        {
          sessionId: opened.sessionId,
          hostId: host.id,
          title: `${host.label} files`,
          kind: "sftp",
          connected: true,
          color: host.color,
          remotePath: opened.remotePath,
          localPath: home,
        },
      ]);
      activateSession(opened.sessionId);
      // The Files picker renders while railNav is "files" — leave it, or it
      // stays stacked over the browser it just opened and the user has to
      // close it manually to see anything.
      setRailNav("hosts");
      enterWorkspace();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setOpeningFilesHostId(undefined);
    }
  }

  async function splitPane(
    orientation: "horizontal" | "vertical",
  ): Promise<void> {
    if (
      !activeTab ||
      (activeTab.kind !== "terminal" && activeTab.kind !== "local")
    ) {
      return;
    }

    setError(undefined);
    try {
      let sessionId: string;
      let newTab: Tab;

      const splitSize = readLastPtySize();
      const nativeOpts = await resolveNativeOpenOpts();
      if (activeTab.kind === "terminal") {
        const opened = await openTerminal(
          activeTab.hostId,
          splitSize.cols,
          splitSize.rows,
          undefined,
          nativeOpts,
        );
        sessionId = opened.sessionId;
        const host = hosts.find((entry) => entry.id === activeTab.hostId);
        newTab = {
          sessionId,
          hostId: activeTab.hostId,
          title: host?.label ?? activeTab.title,
          kind: "terminal",
          connected: true,
          color: host?.color ?? activeTab.color,
          agentForward: opened.agentForward,
          agentForwardHint: opened.agentForwardHint ?? undefined,
        };
      } else {
        sessionId = await openLocalTerminal(
          splitSize.cols,
          splitSize.rows,
          undefined,
          nativeOpts,
        );
        newTab = {
          sessionId,
          hostId: "local",
          title: "Local",
          kind: "local",
          connected: true,
          color: "#8B8B8B",
        };
      }

      wireTerminal(sessionId, nativeOpts.nativeEngine);
      void attachOutput(
        sessionId,
        activeTab.kind === "local" ? "Local shell closed." : "Connection closed.",
      );
      setTabs((current) => [...current, newTab]);
      setLayout((current) =>
        splitLeaf(
          current ?? leaf(activeTab.sessionId),
          activeTab.sessionId,
          sessionId,
          orientation,
        ),
      );
      setActiveId(sessionId);
    } catch (reason) {
      setError(String(reason));
    }
  }

  function toggleZoom(): void {
    if (!activeId) return;
    const layoutIsSplit = (layout ?? leaf(activeId)).type === "split";
    if (!zoomedId && !layoutIsSplit) return;
    setZoomedId((current) => (current === activeId ? undefined : activeId));
  }

  function openNewWindow(): void {
    void openWorkspaceWindow();
  }

  async function moveActiveToNewWindow(): Promise<void> {
    if (!activeTab) return;

    const tab = activeTab;
    await moveTabsToNewWindow({
      tabs: [tab as WorkspaceTab],
      layoutJson: JSON.stringify(leaf(tab.sessionId)),
      activeId: tab.sessionId,
      zoomedId: zoomedId === tab.sessionId ? tab.sessionId : undefined,
    });

    setTabs((current) => {
      const index = current.findIndex(
        (entry) => entry.sessionId === tab.sessionId,
      );
      const next = current.filter((entry) => entry.sessionId !== tab.sessionId);
      if (activeId === tab.sessionId) {
        setActiveId(next[Math.max(0, index - 1)]?.sessionId);
      }
      return next;
    });
    setLayout((current) =>
      current ? removeFromLayout(current, tab.sessionId) : null,
    );
    if (zoomedId === tab.sessionId) setZoomedId(undefined);

    if (tab.kind === "terminal" || tab.kind === "local") {
      if (tab.projectId) {
        await persistProjectScrollback(tab.sessionId, tab.projectId);
      }
      disposeTerminal(tab.sessionId);
      outputHandlers.current.delete(tab.sessionId);
    }
  }

  async function closeTab(
    sessionId: string,
    opts?: { keepMux?: boolean },
  ): Promise<void> {
    setTunnelActiveBySession((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    const tab = tabs.find((entry) => entry.sessionId === sessionId);
    // A deliberate close ends the shell: kill the tab's named tmux session
    // (plain host tabs only — project/agent sessions detach and keep running).
    if (
      !opts?.keepMux &&
      tab?.kind === "terminal" &&
      tab.muxName &&
      !tab.projectId &&
      !ptyToRunning.current.get(sessionId)
    ) {
      void killMuxSession(tab.hostId, tab.muxName).catch(() => undefined);
    }
    reconnectAttempts.current.delete(sessionId);
    const index = tabs.findIndex((entry) => entry.sessionId === sessionId);
    const nextTabs = tabs.filter((entry) => entry.sessionId !== sessionId);
    setLayout((current) =>
      current ? removeFromLayout(current, sessionId) : null,
    );
    if (zoomedId === sessionId) setZoomedId(undefined);
    setTabs(nextTabs);
    if (activeId === sessionId) {
      setActiveId(nextTabs[Math.max(0, index - 1)]?.sessionId);
    }
    // Closing the last tab returns to Launcher; sessions (tmux) stay alive.
    if (nextTabs.length === 0) {
      goLauncher();
    }
    outputHandlers.current.delete(sessionId);
    transcripts.current.delete(sessionId);
    lastExitCodes.current.delete(sessionId);
    ptyToRunning.current.delete(sessionId);
    setPtyAttention((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    if (tab?.kind === "terminal" || tab?.kind === "local") {
      if (tab.projectId) {
        await persistProjectScrollback(sessionId, tab.projectId);
      }
      disposeTerminal(sessionId);
      // Detach only: drop the UI / PTY client. Remote tmux (and Running marker)
      // stay alive so the sidebar can reattach. Kill is sidebar × only.
      await closeTerminal(sessionId).catch(() => undefined);
    } else {
      await closeSftp(sessionId).catch(() => undefined);
    }
  }

  async function answerPrompt(accepted: boolean): Promise<void> {
    if (!prompt) return;
    const id = prompt.promptId;
    setPrompt(undefined);
    await respondHostKey(id, accepted).catch((reason: unknown) => {
      setError(String(reason));
    });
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
      const related = tabs.filter((tab) => tab.hostId === host.id);
      for (const tab of related) {
        if (tab.kind === "terminal") {
          if (tab.projectId) {
            await persistProjectScrollback(tab.sessionId, tab.projectId);
          }
          disposeTerminal(tab.sessionId);
          outputHandlers.current.delete(tab.sessionId);
          await closeTerminal(tab.sessionId).catch(() => undefined);
        } else {
          await closeSftp(tab.sessionId).catch(() => undefined);
        }
      }
      const nextTabs = tabs.filter((tab) => tab.hostId !== host.id);
      setTabs(nextTabs);
      if (related.some((tab) => tab.sessionId === activeId)) {
        setActiveId(nextTabs[0]?.sessionId);
      }
      setLayout((current) => {
        if (!current) return null;
        let next: LayoutNode | null = current;
        for (const tab of related) {
          next = removeFromLayout(next, tab.sessionId);
          if (!next) break;
        }
        return next;
      });
      if (nextTabs.length === 0) {
        goLauncher();
      }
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
      await clearScrollbackSnapshot(project.id);
      const related = tabs.filter((tab) => tab.projectId === project.id);
      for (const tab of related) {
        if (tab.kind === "terminal" || tab.kind === "local") {
          disposeTerminal(tab.sessionId);
          outputHandlers.current.delete(tab.sessionId);
          await closeTerminal(tab.sessionId).catch(() => undefined);
        }
      }
      const nextTabs = tabs.filter((tab) => tab.projectId !== project.id);
      setTabs(nextTabs);
      if (related.some((tab) => tab.sessionId === activeId)) {
        setActiveId(nextTabs[0]?.sessionId);
      }
      setLayout((current) => {
        if (!current) return null;
        let next: LayoutNode | null = current;
        for (const tab of related) {
          next = removeFromLayout(next, tab.sessionId);
          if (!next) break;
        }
        return next;
      });
      if (nextTabs.length === 0) {
        goLauncher();
      }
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
      setAssistOpen(false);
      return;
    }
    if (isNativeMetalSession(activeTab.sessionId)) {
      const sid = activeTab.sessionId;
      void readNativeMetalRecentText(sid, 120).then((text) => {
        if (text) {
          transcripts.current.set(sid, text.slice(-16_384));
          setAssistTranscriptTick((n) => n + 1);
        }
      });
    }
  }, [activeTab, assistOpen]);

  const nativeOccluded =
    !status.unlocked ||
    appMode !== "workspace" ||
    activeSurface !== null ||
    railNav === "tunnels" ||
    railNav === "files" ||
    paletteOpen ||
    settingsOpen ||
    aboutOpen ||
    Boolean(prompt) ||
    Boolean(editor) ||
    Boolean(projectEditor) ||
    Boolean(pendingDelete) ||
    Boolean(pendingDeleteProject) ||
    importOpen ||
    Boolean(muxHint) ||
    Boolean(activeTab?.kind === "sftp" && layout?.type !== "split");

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
      activeTab.kind !== "sftp" &&
      !findSessionId &&
      isNativeMetalSession(activeTab.sessionId)
    ) {
      requestAnimationFrame(() => focusTerminal(activeTab.sessionId));
    }
  }, [nativeOccluded, activeTab, findSessionId]);

  useEffect(() => {
    // The lock screen takes no shortcut of the app behind it.
    if (!status.unlocked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && assistOpen) {
        event.preventDefault();
        setAssistOpen(false);
        if (activeIdRef.current) focusSessionInputAfterEvent(activeIdRef.current);
        return;
      }
      if (event.key === "Escape" && zoomedIdRef.current) {
        event.preventDefault();
        setZoomedId(undefined);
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
          return tabsRef.current.length > 0 ? "workspace" : "launcher";
        });
        setAssistOpen(false);
        setZoomedId(undefined);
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
          const sessionTabs = tabsRef.current.filter(
            (entry) => entry.kind === "terminal" || entry.kind === "local",
          );
          const target = sessionTabs[digit - 1];
          if (target) {
            event.preventDefault();
            selectTab(target.sessionId);
            return;
          }
        }
      }
      if (event.key.toLowerCase() === "f") {
        const tab = tabsRef.current.find(
          (entry) => entry.sessionId === activeIdRef.current,
        );
        const inTerminal =
          tab &&
          (tab.kind === "terminal" || tab.kind === "local") &&
          !isEditableField(document.activeElement);
        if (!inTerminal) return;
        // macOS: ⌘F. Win/Linux: Ctrl+Shift+F (plain Ctrl+F stays with the shell).
        const wantFind = isMac ? !event.shiftKey : event.shiftKey;
        if (wantFind) {
          event.preventDefault();
          setFindSessionId(tab.sessionId);
          return;
        }
      }
      if (event.key.toLowerCase() === "c") {
        const tab = tabsRef.current.find(
          (entry) => entry.sessionId === activeIdRef.current,
        );
        const inTerminal =
          tab &&
          (tab.kind === "terminal" || tab.kind === "local") &&
          !isEditableField(document.activeElement);
        // macOS: ⌘C. Win/Linux: Ctrl+Shift+C (plain Ctrl+C sends SIGINT).
        const wantCopy = isMac ? !event.shiftKey : event.shiftKey;
        if (inTerminal && wantCopy) {
          event.preventDefault();
          const selected = dialogSelection();
          if (selected) void writeClipboardText(selected);
          else void copyTerminalSelection(tab.sessionId);
          return;
        }
      }
      if (event.key.toLowerCase() === "v") {
        const tab = tabsRef.current.find(
          (entry) => entry.sessionId === activeIdRef.current,
        );
        const inTerminal =
          tab &&
          (tab.kind === "terminal" || tab.kind === "local") &&
          !isEditableField(document.activeElement);
        // macOS: ⌘V. Win/Linux: Ctrl+Shift+V (plain Ctrl+V stays with shell/agent).
        const wantPaste = isMac ? !event.shiftKey : event.shiftKey;
        if (inTerminal && wantPaste) {
          event.preventDefault();
          void readClipboardText().then((text) => {
            if (text) pasteIntoTerminal(tab.sessionId, text);
          });
          return;
        }
      }
      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (event.shiftKey) {
          const tab = tabsRef.current.find(
            (entry) => entry.sessionId === activeIdRef.current,
          );
          if (tab && (tab.kind === "terminal" || tab.kind === "local")) {
            clearTerminal(tab.sessionId);
          }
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
        if (activeIdRef.current) void closeTab(activeIdRef.current);
      }
      if (event.key.toLowerCase() === "i") {
        const tab = tabsRef.current.find(
          (entry) => entry.sessionId === activeIdRef.current,
        );
        if (tab && (tab.kind === "terminal" || tab.kind === "local")) {
          event.preventDefault();
          setAssistOpen(true);
        }
      }
      if (event.key === "\\") {
        event.preventDefault();
        if (event.shiftKey) {
          void splitPane("vertical");
        } else {
          void splitPane("horizontal");
        }
      }
      if (event.key === "Enter" && event.shiftKey) {
        event.preventDefault();
        toggleZoom();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [status.unlocked, assistOpen]);

  const inWorkspace = appMode === "workspace";

  const activeTunnelCount = useMemo(
    () =>
      Object.values(tunnelActiveBySession).reduce(
        (sum, count) => sum + count,
        0,
      ),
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
          sessionId: tab.sessionId,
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
        key: `open:${tab.sessionId}`,
        kind: tab.kind === "sftp" ? "files" : "terminal",
        label:
          tab.kind === "sftp"
            ? `${host?.label ?? tab.title} · files`
            : project && host
              ? `${project.name} · ${host.label}`
              : (project?.name ?? host?.label ?? tab.title),
        hostId: tab.hostId,
        openSessionId: tab.sessionId,
        runningId,
        attentionState:
          (runningId ? sessionAttention[runningId]?.state : undefined) ??
          ptyAttention[tab.sessionId]?.state,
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

  // Tab selection is source of truth for what to show. Layout only wins when
  // it's a real split that still contains the active session.
  const effectiveLayout = (() => {
    if (layout?.type === "split" && activeId && containsSession(layout, activeId)) {
      return layout;
    }
    if (activeId) return leaf(activeId);
    if (layout?.type === "leaf") return layout;
    if (tabs[0]) return leaf(tabs[0].sessionId);
    return null;
  })();
  const layoutIsSplit = effectiveLayout?.type === "split";
  const ptyTabs = tabs.filter(
    (tab) => tab.kind === "terminal" || tab.kind === "local",
  );
  const canZoom = Boolean(
    zoomedId || (effectiveLayout && effectiveLayout.type === "split"),
  );

  function renderTerminalSession(
    tab: (typeof tabs)[number],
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
        pane
        sessionId={tab.sessionId}
        host={
          tab.hostId !== "local"
            ? hosts.find((h) => h.id === tab.hostId)
            : undefined
        }
        cwd={tab.cwd}
        gitBranch={tab.gitBranch}
        connected={tab.connected}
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
          setAssistOpen(true);
        }}
        sessionStartedAt={runningSession?.startedAt}
        onFindOpen={() => setFindSessionId(tab.sessionId)}
        onFindClose={() =>
          setFindSessionId((current) =>
            current === tab.sessionId ? undefined : current,
          )
        }
        onPaste={(text) => pasteIntoTerminal(tab.sessionId, text)}
        onSplitRight={() => void splitPane("horizontal")}
        onSplitDown={() => void splitPane("vertical")}
        onClose={() => void closeTab(tab.sessionId)}
        onAssist={() => {
          activateSession(tab.sessionId);
          setAssistOpen(true);
        }}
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
        onSelectTab={selectTab}
        onCloseTab={(sessionId) => void closeTab(sessionId)}
        onCloseOtherTabs={(keepId) => {
          for (const tab of tabsRef.current) {
            if (tab.sessionId !== keepId) void closeTab(tab.sessionId);
          }
        }}
        onMoveTabToNewWindow={(sessionId) => {
          activateSession(sessionId);
          void moveActiveToNewWindow();
        }}
        onNewTab={() => {
          const active = activeId
            ? tabsRef.current.find((tab) => tab.sessionId === activeId)
            : undefined;
          const hostId = active?.hostId;
          const host =
            hostId && hostId !== "local"
              ? hosts.find((entry) => entry.id === hostId)
              : hosts[0];
          if (host) void connect(host, { forceNew: true });
          else void openLocal();
        }}
        onOpenLocal={() => void openLocal()}
        onSplitRight={() => void splitPane("horizontal")}
        onSplitDown={() => void splitPane("vertical")}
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
        railHidden={railHidden}
        onToggleRail={toggleRail}
      />

      <UpdateBanner />

      <div className="flex min-h-0 flex-1">
        {!railHidden && (
          <LeftRail
            variant={inWorkspace ? "sessions" : "nav"}
            collapsed={inWorkspace ? false : railCollapsed}
            vaultStatus={status}
            syncStatus={syncInfo}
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
                selectTab(item.openSessionId);
                return;
              }
              const session = runningSessions.find((s) => s.id === item.runningId);
              if (session) void reattachSession(session);
            }}
            onCloseSession={(sessionId) => void closeTab(sessionId)}
            onNewSession={() => {
              const active = activeId
                ? tabsRef.current.find((tab) => tab.sessionId === activeId)
                : undefined;
              const hostId = active?.hostId;
              const host =
                hostId && hostId !== "local"
                  ? hosts.find((entry) => entry.id === hostId)
                  : hosts[0];
              if (host) void connect(host, { forceNew: true });
              else void openLocal();
            }}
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
                setTabs([]);
                setActiveId(undefined);
                setLayout(null);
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
                  scrollback survives. Hide with invisible — never unmount. */}
              {tabs.length > 0 && effectiveLayout ? (
                <div
                  className={cn(
                    "flex min-h-0 min-w-0 flex-1 flex-col",
                    !inWorkspace &&
                      "pointer-events-none absolute inset-0 z-0 opacity-0",
                  )}
                  aria-hidden={!inWorkspace}
                >
                  {assistOpen &&
                    inWorkspace &&
                    (() => {
                      const context = assistContextForActive();
                      if (!context) return null;
                      return (
                        <AssistBar
                          context={context}
                          reloadToken={assistKeysEpoch}
                          onInsert={insertAssistCommand}
                          onOpenSettings={() => openSurface("assist")}
                          onClose={() => {
                            setAssistOpen(false);
                            if (activeIdRef.current) focusSessionInputAfterEvent(activeIdRef.current);
                          }}
                        />
                      );
                    })()}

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

                    {/* Persistent PTY pool: every terminal stays mounted across
                        home ↔ session and tab switches (sftp). Hide with
                        opacity (not visibility:hidden — that breaks xterm
                        paint on WKWebView). Split layouts still use
                        SplitPanes below for geometry. */}
                    {ptyTabs.map((tab) => {
                      const ownedBySplit =
                        layoutIsSplit &&
                        effectiveLayout != null &&
                        containsSession(effectiveLayout, tab.sessionId);
                      if (ownedBySplit) return null;
                      const focused = tab.sessionId === activeId;
                      const show =
                        inWorkspace &&
                        focused &&
                        (tab.kind === "terminal" || tab.kind === "local") &&
                        activeTab?.sessionId === tab.sessionId;
                      return (
                        <div
                          key={tab.sessionId}
                          className={cn(
                            "absolute inset-0",
                            show
                              ? "z-10"
                              : "pointer-events-none absolute inset-0 -z-10 opacity-0",
                          )}
                          aria-hidden={!show}
                        >
                          {renderTerminalSession(
                            tab,
                            show && focused,
                            show,
                          )}
                        </div>
                      );
                    })}

                    {layoutIsSplit && effectiveLayout ? (
                      <SplitPanes
                        layout={effectiveLayout}
                        focusedId={activeId}
                        zoomedId={zoomedId}
                        narrow={narrow}
                        onFocus={setActiveId}
                        onLayoutChange={setLayout}
                        renderPane={(sessionId, focused) => {
                          const tab = tabs.find(
                            (entry) => entry.sessionId === sessionId,
                          );
                          if (!tab) return null;
                          if (tab.kind === "sftp") {
                            return (
                              <SftpBrowser
                                key={tab.sessionId}
                                pane
                                sessionId={tab.sessionId}
                                initialRemotePath={tab.remotePath ?? "."}
                                initialLocalPath={tab.localPath ?? "/"}
                                active={focused && inWorkspace}
                              />
                            );
                          }
                          return renderTerminalSession(
                            tab,
                            focused && inWorkspace,
                            inWorkspace,
                          );
                        }}
                      />
                    ) : null}

                    {inWorkspace && activeTab?.kind === "sftp" ? (
                      <div className="absolute inset-0 z-20">
                        <SftpBrowser
                          key={activeTab.sessionId}
                          pane
                          sessionId={activeTab.sessionId}
                          initialRemotePath={activeTab.remotePath ?? "."}
                          initialLocalPath={activeTab.localPath ?? "/"}
                          active
                        />
                      </div>
                    ) : null}
                  </section>

                  {agentNotice && inWorkspace && (
                    <button
                      type="button"
                      onClick={() => setAgentNotice(undefined)}
                      className="absolute right-4 bottom-16 z-20 max-w-96 cursor-pointer rounded-md border border-accent/40 bg-elevated px-3 py-2 text-left text-micro text-fg shadow-lg shadow-shade/85"
                    >
                      {agentNotice}
                    </button>
                  )}

                  {error && tabs.length > 0 && inWorkspace && (
                    <button
                      onClick={() => setError(undefined)}
                      className="absolute right-4 bottom-4 z-20 max-w-96 cursor-pointer rounded-md border border-danger/40 bg-elevated px-3 py-2 text-left text-micro text-danger shadow-lg shadow-shade/85"
                    >
                      {error}
                    </button>
                  )}
                </div>
              ) : null}

              {!inWorkspace ? (
                <Launcher
                  section={launcherSection}
                  onOpenLocal={() => void openLocal()}
                  hosts={hosts}
                  projects={projects}
                  runningSessions={runningSessions}
                  sessionAttention={sessionAttention}
                  openHostIds={openHostIds}
                  error={error}
                  connectingHostId={connectingHostId}
                  openingFilesHostId={openingFilesHostId}
                  openingProjectId={openingProjectId}
                  onConnect={(host, opts) => void connect(host, opts)}
                  onFiles={(host) => void openFiles(host)}
                  onAgent={openAgentOnHost}
                  onEditHost={setEditor}
                  onDeleteHost={setPendingDelete}
                  onOpenProject={(project) => void openProject(project)}
                  onEditProject={setProjectEditor}
                  onDeleteProject={setPendingDeleteProject}
                  onReattach={(session) => void reattachSession(session)}
                  onEndSession={(session) => void killRunningSession(session)}
                  onAddHost={() => {
                    setHostDraft(undefined);
                    setEditor("new");
                  }}
                  onAddProject={() => setProjectEditor("new")}
                  onImport={() => setImportOpen(true)}
                  onLocal={() => void openLocal()}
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
              ) : tabs.length === 0 || !effectiveLayout ? (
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
        </main>
      </div>

      <BlockMenuHost />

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
        onConnect={(host) => void connect(host)}
        onFiles={(host) => void openFiles(host)}
        onOpenProject={(project) => void openProject(project)}
        onReattach={(session) => void reattachSession(session)}
        onLocal={() => void openLocal()}
        onGoLauncher={goLauncher}
        onGoWorkspace={enterWorkspace}
        onSplitRight={() => void splitPane("horizontal")}
        onSplitDown={() => void splitPane("vertical")}
        onToggleZoom={() => toggleZoom()}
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
