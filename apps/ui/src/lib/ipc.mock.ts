/**
 * Deterministic mock IPC for `npm run dev:web` (VITE_TETHRA_MOCK=1).
 * Vite aliases this module in place of `ipc.ts` — no Tauri imports.
 * Interactions mutate in-memory fixtures so flows stay clickable.
 */
import { ShellMarkScanner, TEST_MARK_KEY, pumpOutput } from "./shellMarks";
import type { AgentSpecDto } from "./generated/AgentSpecDto";
import type { ApiKeySummaryDto } from "./generated/ApiKeySummaryDto";
import type { AssistAskResultDto } from "./generated/AssistAskResultDto";
import type { AssistDeltaDto } from "./generated/AssistDeltaDto";
import type { AssistExplainResultDto } from "./generated/AssistExplainResultDto";
import type { AssistProposeResultDto } from "./generated/AssistProposeResultDto";
import type { FileEntryDto } from "./generated/FileEntryDto";
import type { HostKeyPrompt } from "./generated/HostKeyPrompt";
import type { HostSummaryDto } from "./generated/HostSummaryDto";
import type { IdentityDeleteResultDto } from "./generated/IdentityDeleteResultDto";
import type { IdentityProbeDto } from "./generated/IdentityProbeDto";
import type { IdentitySummaryDto } from "./generated/IdentitySummaryDto";
import type { MissingToolDto } from "./generated/MissingToolDto";
import type { NativeSearchResultDto } from "./generated/NativeSearchResultDto";
import type { ProjectLocationDto } from "./generated/ProjectLocationDto";
import type { ProjectSummaryDto } from "./generated/ProjectSummaryDto";
import type { ProviderPresetDto } from "./generated/ProviderPresetDto";
import type { RunningSessionSummaryDto } from "./generated/RunningSessionSummaryDto";
import type { SftpOpenResult } from "./generated/SftpOpenResult";
import type { SshConfigHostDto } from "./generated/SshConfigHostDto";
import type { SshConfigPreviewDto } from "./generated/SshConfigPreviewDto";
import type { SyncJoinResultDto } from "./generated/SyncJoinResultDto";
import type { SyncReportDto } from "./generated/SyncReportDto";
import type { SyncStatusDto } from "./generated/SyncStatusDto";
import type { TerminalEvent } from "./generated/TerminalEvent";
import type { TerminalEventEnvelope } from "./generated/TerminalEventEnvelope";
import type { TestProviderResultDto } from "./generated/TestProviderResultDto";
import type { ToolsProbeDto } from "./generated/ToolsProbeDto";
import type { UpdateInfoDto } from "./generated/UpdateInfoDto";
import type { TransferEvent } from "./generated/TransferEvent";
import type { TunnelDefinitionDto } from "./generated/TunnelDefinitionDto";
import type { TunnelStatusDto } from "./generated/TunnelStatusDto";
import type { OpenTerminalResultDto } from "./generated/OpenTerminalResultDto";
import type { VaultStatusDto } from "./generated/VaultStatusDto";
import type { SessionWatchDto } from "./generated/SessionWatchDto";

export type {
  AgentSpecDto,
  ApiKeySummaryDto,
  AssistExplainResultDto,
  AssistProposeResultDto,
  FileEntryDto,
  HostKeyPrompt,
  HostSummaryDto,
  IdentityDeleteResultDto,
  IdentityProbeDto,
  IdentitySummaryDto,
  MissingToolDto,
  NativeSearchResultDto,
  ProjectLocationDto,
  ProjectSummaryDto,
  ProviderPresetDto,
  RunningSessionSummaryDto,
  SftpOpenResult,
  SshConfigHostDto,
  SshConfigPreviewDto,
  SyncJoinResultDto,
  SyncReportDto,
  SyncStatusDto,
  TerminalEvent,
  TerminalEventEnvelope,
  TestProviderResultDto,
  ToolsProbeDto,
  UpdateInfoDto,
  TransferEvent,
  TunnelDefinitionDto,
  TunnelStatusDto,
  OpenTerminalResultDto,
  VaultStatusDto,
};

export interface HostMutation {
  label: string;
  hostname: string;
  port: number;
  username: string;
  password?: string;
  identityId?: string;
  syncSecret?: boolean;
  color?: string;
  shellIntegration?: boolean;
  tunnels?: TunnelDefinitionDto[];
  forwardAgent?: boolean;
  useDefaultKeys?: boolean;
}

export interface ProjectMutation {
  name: string;
  location: ProjectLocationDto;
  defaultAgent?: string;
  assistKeyId?: string | null;
}

export type ByokEnvHandleDto = import("./generated/ByokEnvHandleDto").ByokEnvHandleDto;

export type AssistProviderId = "anthropic" | "openai" | "openaiCompat";

export interface ApiKeyMutation {
  label: string;
  provider: AssistProviderId;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  syncSecret?: boolean;
}

export interface AssistContextPayload {
  cwd?: string;
  hostLabel: string;
  isLocal: boolean;
  shell?: string;
  os?: string;
  transcriptTail: string;
  includeOutput?: boolean;
  lastCommand?: string;
  lastExitCode?: number;
  selection?: string;
}

export interface TestProviderRequest {
  provider: AssistProviderId;
  baseUrl?: string;
  apiKey?: string;
  presetId?: string;
}

export type CreateWebviewWindowOptions = {
  url: string;
  title?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  focus?: boolean;
  backgroundColor?: string;
  visible?: boolean;
  transparent?: boolean;
  titleBarStyle?: "visible" | "transparent" | "overlay";
  hiddenTitle?: boolean;
  trafficLightPosition?: { x: number; y: number };
};

export type MaterialCapabilities = {
  vibrancy: boolean;
  mica: boolean;
  acrylic: boolean;
  note: string;
};

export type MaterialApplyResult = {
  applied: string;
  message: string | null;
};

export const VAULT_MISMATCH_NEEDS_RESET = "VAULT_MISMATCH_NEEDS_RESET";

type UnlistenFn = () => void;

const TUNNEL_DB: TunnelDefinitionDto = {
  id: "tun-local-3000",
  label: "App :3000",
  direction: "local",
  bindPort: 3000,
  targetHost: "127.0.0.1",
  targetPort: 3000,
  autoStart: true,
  allowLan: false,
};

const TUNNEL_REMOTE: TunnelDefinitionDto = {
  id: "tun-remote-ssh",
  label: "Remote SSH",
  direction: "remote",
  bindPort: 2222,
  targetHost: "127.0.0.1",
  targetPort: 22,
  autoStart: false,
  allowLan: false,
};

const state: {
  vault: VaultStatusDto;
  idleLockSecs: number;
  hosts: HostSummaryDto[];
  identities: IdentitySummaryDto[];
  projects: ProjectSummaryDto[];
  agents: AgentSpecDto[];
  sessions: RunningSessionSummaryDto[];
  apiKeys: ApiKeySummaryDto[];
  sync: SyncStatusDto;
  tunnelRuntime: Map<string, TunnelStatusDto>;
  nextId: number;
} = {
  vault: {
    exists: true,
    unlocked: true,
    recoveryAvailable: true,
  },
  idleLockSecs: 900,
  hosts: [
    {
      id: "host-vm",
      label: "tethra-vm",
      hostname: "192.0.2.10",
      port: 22,
      username: "anthony",
      hasPassword: false,
      identityId: "id-key",
      authKind: "sshKey",
      syncSecret: true,
      color: "#3fb950",
      tags: ["azure", "prod"],
      shellIntegration: true,
      tunnels: [TUNNEL_DB],
      forwardAgent: true,
      useDefaultKeys: false,
      lastConnectedAt: "2026-08-20T18:00:00Z",
    },
    {
      id: "host-mini",
      label: "Mac mini",
      hostname: "192.0.2.20",
      port: 22,
      username: "anthony",
      hasPassword: false,
      identityId: "id-key",
      authKind: "sshKey",
      syncSecret: false,
      color: "#8bb8ff",
      tags: ["azure", "staging"],
      shellIntegration: true,
      tunnels: [TUNNEL_REMOTE],
      forwardAgent: false,
      useDefaultKeys: false,
      lastConnectedAt: "2026-08-22T12:00:00Z",
    },
    {
      id: "host-vps",
      label: "VPS Example",
      hostname: "198.51.100.50",
      port: 22,
      username: "deploy",
      hasPassword: true,
      identityId: "id-password",
      authKind: "password",
      syncSecret: false,
      color: "#ff8a80",
      tags: ["trading"],
      shellIntegration: false,
      tunnels: [],
      forwardAgent: false,
      useDefaultKeys: false,
      lastConnectedAt: null,
    },
    {
      id: "host-win",
      label: "tethra-win",
      hostname: "203.0.113.30",
      port: 22,
      username: "anthony",
      hasPassword: false,
      identityId: "id-key",
      authKind: "sshKey",
      syncSecret: false,
      color: "#c9a6f5",
      tags: ["azure", "rdp"],
      shellIntegration: true,
      tunnels: [],
      forwardAgent: false,
      useDefaultKeys: false,
      lastConnectedAt: "2026-08-10T09:00:00Z",
    },
    {
      id: "host-pi",
      label: "Pi cluster",
      hostname: "10.0.0.12",
      port: 22,
      username: "pi",
      hasPassword: false,
      identityId: "id-key",
      authKind: "sshKey",
      syncSecret: false,
      color: "#4dd0e1",
      tags: ["staging"],
      shellIntegration: true,
      tunnels: [],
      forwardAgent: false,
      useDefaultKeys: false,
      lastConnectedAt: "2026-08-23T08:00:00Z",
    },
    {
      id: "host-lab",
      label: "Home lab",
      hostname: "10.0.1.50",
      port: 22,
      username: "anthony",
      hasPassword: false,
      identityId: "id-key",
      authKind: "sshKey",
      syncSecret: false,
      color: "#3fb950",
      tags: ["staging"],
      shellIntegration: true,
      tunnels: [],
      forwardAgent: false,
      useDefaultKeys: false,
      lastConnectedAt: "2026-08-01T12:00:00Z",
    },
  ] as HostSummaryDto[],
  identities: [
    {
      id: "id-password",
      label: "Deploy password",
      kind: "password",
      fingerprint: null,
      usageCount: 1,
      createdAt: "2026-01-10T12:00:00Z",
      syncSecret: false,
    },
    {
      id: "id-key",
      label: "ops@bastion",
      kind: "sshKey",
      fingerprint: "SHA256:mockFingerprintAbc123",
      usageCount: 1,
      createdAt: "2026-01-11T12:00:00Z",
      syncSecret: true,
    },
  ] as IdentitySummaryDto[],
  projects: [
    {
      id: "proj-1",
      name: "api-refactor",
      location: { kind: "remote", hostId: "host-vm", path: "/srv/tethra" },
      defaultAgent: "claude",
      assistKeyId: "key-1",
      lastOpened: "2026-08-23T08:05:00Z",
    },
    {
      id: "proj-2",
      name: "deploy-watch",
      location: { kind: "remote", hostId: "host-mini", path: "/opt/app" },
      defaultAgent: "claude",
      assistKeyId: "key-1",
      lastOpened: "2026-08-22T14:00:00Z",
    },
    {
      id: "proj-3",
      name: "logs",
      location: { kind: "remote", hostId: "host-pi", path: "/var/log" },
      defaultAgent: "shell",
      assistKeyId: null,
      lastOpened: "2026-08-21T10:00:00Z",
    },
  ] as ProjectSummaryDto[],
  agents: [
    {
      id: "shell",
      name: "Shell",
      command: "",
      args: [],
      persistent: false,
      docsUrl: null,
      status: "active",
      successor: null,
      byokEnv: [],
      supportsOpenaiCompat: false,
      installMacos: null,
      installLinux: null,
      installWindows: null,
      installDefault: null,
    },
    {
      id: "claude",
      name: "Claude Code",
      command: "claude",
      args: [],
      persistent: true,
      docsUrl: "https://docs.anthropic.com",
      status: "active",
      successor: null,
      byokEnv: ["ANTHROPIC_API_KEY"],
      supportsOpenaiCompat: false,
      installMacos: "brew install --cask claude-code",
      installLinux: null,
      installWindows: null,
      installDefault: "npm i -g @anthropic-ai/claude-code",
    },
  ] as AgentSpecDto[],
  sessions: [
    {
      id: "run-1",
      projectId: "proj-1",
      projectName: "api-refactor",
      hostId: "host-vm",
      hostLabel: "tethra-vm",
      agentId: "claude",
      muxSession: "tethra-proj-1",
      startedAt: "2026-08-23T08:00:00Z",
      lastAttachedAt: "2026-08-23T08:05:00Z",
      startedOnDevice: "mock-device",
    },
    {
      id: "run-2",
      projectId: "proj-2",
      projectName: "deploy-watch",
      hostId: "host-mini",
      hostLabel: "Mac mini",
      agentId: "claude",
      muxSession: "tethra-proj-2",
      startedAt: "2026-08-23T06:00:00Z",
      lastAttachedAt: "2026-08-23T07:00:00Z",
      startedOnDevice: "mock-device",
    },
    {
      id: "run-3",
      projectId: "proj-3",
      projectName: "mini · logs",
      hostId: "host-pi",
      hostLabel: "Pi cluster",
      agentId: "shell",
      muxSession: "tethra-proj-3",
      startedAt: "2026-08-23T04:00:00Z",
      lastAttachedAt: "2026-08-23T04:30:00Z",
      startedOnDevice: "mock-device",
    },
  ] as RunningSessionSummaryDto[],
  apiKeys: [
    {
      id: "key-1",
      label: "OpenRouter",
      provider: "openaiCompat",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "anthropic/claude-sonnet-4",
      syncSecret: false,
      hasKey: true,
    },
  ] as ApiKeySummaryDto[],
  sync: {
    configured: true,
    backendKind: "http",
    detail: "https://sync.example.com",
    deviceAuth: "authenticated",
    lastCursor: "cur-42",
    lastSyncedAt: "2026-08-23T07:55:00Z",
    lastError: null,
    lastPulled: 3,
    lastPushed: 1,
    lastApplied: 3,
    deviceSync: true,
  },
  tunnelRuntime: new Map<string, TunnelStatusDto>(),
  nextId: 100,
};

const vaultListeners = new Set<(s: VaultStatusDto) => void>();
const vaultLockedListeners = new Set<() => void>();
/** The terminals on hosts, which do not outlive a lock. */
const hostSessions = new Set<string>();
const syncListeners = new Set<(r: SyncReportDto) => void>();
const terminalListeners = new Set<
  (sessionId: string, event: TerminalEvent) => void
>();
const tunnelListeners = new Set<(status: TunnelStatusDto) => void>();
const hostKeyListeners = new Set<(prompt: HostKeyPrompt) => void>();
const menuListeners = new Set<(commandId: string) => void>();
const notifListeners = new Set<(runningSessionId: string) => void>();

function uid(prefix: string): string {
  state.nextId += 1;
  return `${prefix}-${state.nextId}`;
}

function emitVault(): void {
  for (const listener of vaultListeners) listener({ ...state.vault });
}

function emitTerminal(sessionId: string, event: TerminalEvent): void {
  for (const listener of terminalListeners) listener(sessionId, event);
}

// --- QA replay hooks (mock harness only) -------------------------------
// Lets the Playwright harness stream REAL captured terminal bytes (from
// crates/core/tests/terminal_qa.rs) into the live renderer.
let lastTerminalSession = "";
// Reads the marks in what is fed to that session, as the app's output pump
// does for a session of its own. It keeps the session's place in its stream
// between feeds, so a mark may arrive in any number of pieces.
let feedScanner = new ShellMarkScanner(TEST_MARK_KEY);
/**
 * Points the replay hooks at this copy of the mock backend. A page can hold
 * more than one copy: the dev server answers with this module under two
 * addresses when a module imports the bridge by a path the mock swap does
 * not rewrite. The hooks have to feed the copy whose sessions are on screen,
 * so a copy takes them when it loads and again whenever it opens a session.
 */
function claimReplayHooks(): void {
  if (typeof window === "undefined") return;
  const w = window as unknown as Record<string, unknown>;
  w.__tethraFeedB64 = (b64: string) => {
    if (!lastTerminalSession) return false;
    // What the Rust backend (output_pump.rs) does with a read: the bytes go
    // on, marks included and the session's key left out, and each mark's event
    // follows the last byte of its mark.
    const text = atob(b64);
    const chunk = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) chunk[i] = text.charCodeAt(i);
    for (const event of pumpOutput(chunk, feedScanner)) {
      if (event.kind === "block") {
        const stats = (w.__tethraFeedStats ??= {}) as Record<string, number>;
        stats[event.phase] = (stats[event.phase] ?? 0) + 1;
      }
      emitTerminal(lastTerminalSession, event);
    }
    return true;
  };
  w.__tethraLastSession = () => lastTerminalSession;
}
claimReplayHooks();

function tunnelStatusFromDef(
  sessionId: string,
  def: TunnelDefinitionDto,
  patch: Partial<TunnelStatusDto> = {},
): TunnelStatusDto {
  return {
    sessionId,
    tunnelId: def.id,
    label: def.label,
    direction: def.direction,
    bindPort: def.bindPort,
    targetHost: def.targetHost,
    targetPort: def.targetPort,
    autoStart: def.autoStart,
    allowLan: def.allowLan,
    state: "stopped",
    boundPort: null,
    error: null,
    localUrl: null,
    ...patch,
  };
}

function ensureSessionTunnels(sessionId: string, hostId: string): void {
  const host = state.hosts.find((h) => h.id === hostId);
  if (!host) return;
  for (const def of host.tunnels) {
    const key = `${sessionId}:${def.id}`;
    if (state.tunnelRuntime.has(key)) continue;
    const initial =
      def.autoStart
        ? tunnelStatusFromDef(sessionId, def, {
            state: "active",
            boundPort: def.bindPort,
            localUrl:
              def.direction === "local"
                ? `http://localhost:${def.bindPort}`
                : null,
          })
        : tunnelStatusFromDef(sessionId, def, {
            state: def.id === "tun-remote-ssh" ? "error" : "stopped",
            error:
              def.id === "tun-remote-ssh"
                ? "Remote bind refused (fixture)"
                : null,
          });
    state.tunnelRuntime.set(key, initial);
  }
}

const PRESETS: ProviderPresetDto[] = [
  {
    id: "openrouter",
    displayName: "OpenRouter",
    transport: "openaiCompat",
    baseUrl: "https://openrouter.ai/api/v1",
    baseUrlHint: null,
    modelsEndpoint: "/models",
    apiKeyUrl: "https://openrouter.ai/keys",
    keyPrefixHint: "sk-or-",
    requiresKey: true,
    defaultModel: "anthropic/claude-sonnet-4",
    authHeader: "bearer",
  },
  {
    id: "ollama",
    displayName: "Ollama",
    transport: "openaiCompat",
    baseUrl: "http://127.0.0.1:11434/v1",
    baseUrlHint: "Local OpenAI-compatible endpoint",
    modelsEndpoint: "/models",
    apiKeyUrl: null,
    keyPrefixHint: null,
    requiresKey: false,
    defaultModel: "llama3.2",
    authHeader: "bearer",
  },
  {
    id: "anthropic",
    displayName: "Anthropic",
    transport: "anthropic",
    baseUrl: "https://api.anthropic.com",
    baseUrlHint: null,
    modelsEndpoint: null,
    apiKeyUrl: "https://console.anthropic.com",
    keyPrefixHint: "sk-ant-",
    requiresKey: true,
    defaultModel: "claude-sonnet-4-20250514",
    authHeader: "api-key",
  },
];

function b64Terminal(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** What the shell integration sends for a mark of a session with a key. */
function signedMark(body: string): string {
  return `\x1b]133;${body};k=${TEST_MARK_KEY}\x07`;
}

/** The same for a mark whose text is used for more than display: the key stands
 * on both sides of that text, which is as long as the mark says. */
function enclosedMark(letter: "C" | "G", text: string): string {
  const key = `k=${TEST_MARK_KEY}`;
  return signedMark(`${letter};${key};n=${String(text.length).padStart(6, "0")};${key};${text}`);
}

/**
 * What a session shows when it opens: a shell that proves who it is ran a
 * command that worked, one that failed and one with a lot of output, and a
 * script that asked an agent waits for an answer. The marks are in the bytes, as the shell
 * integration sends them, and are read from there as the output pump reads
 * them: without the key there would be no block headers to look at.
 */
function emitMockSessionFixture(sessionId: string): void {
  const url = "file://tethra-vm/home/dev/srv/tethra";
  // The branch once more as the first hooks send it: where the terminal reads
  // the branch from its own stream, it takes the first field for the name.
  const branch = `${enclosedMark("G", `main;cwd=${url}`)}\x1b]133;G;main\x07`;
  const prompt =
    `\x1b]7;${url}\x07${branch}${signedMark("A;v=2;sh=bash;bp=1")}` +
    `\x1b[32mdev@tethra-vm\x1b[0m:\x1b[34m~/srv/tethra\x1b[0m$ ${signedMark("B")}`;

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const scanner = new ShellMarkScanner(TEST_MARK_KEY);
  const send = (text: string) => {
    for (const event of pumpOutput(new TextEncoder().encode(text), scanner)) {
      emitTerminal(sessionId, event);
    }
  };
  /** Types a command at the prompt, runs it and shows what it prints. */
  const run = async (command: string, output: string) => {
    await sleep(60);
    send(command);
    await sleep(60);
    send(`\r\n${enclosedMark("C", `cmdline_url=${encodeURIComponent(command)}`)}${output}`);
  };
  /** The command ends and the shell asks for the next one. */
  const end = async (exitCode: number, after: number) => {
    await sleep(after);
    send(`${signedMark(`D;${exitCode}`)}${prompt}`);
  };

  void (async () => {
    await sleep(120);
    send(prompt);
    await run("git status", "On branch main\r\nnothing to commit, working tree clean\r\n");
    await end(0, 80);
    await run("npm test", "FAIL src/app.test.ts\r\nTests: 0 passed, 1 failed\r\n");
    await end(1, 80);
    await run(
      "npm install",
      Array.from({ length: 85 }, (_, i) => `added package-${i + 1}@1.0.0\r\n`).join(""),
    );
    // Long enough for its header to say how long it took.
    await end(0, 1100);
    // A script, not `claude` itself: an agent draws the whole session, and
    // none of the blocks before it would be in view.
    // Keep buffer free of the banner copy — chrome owns that string.
    await run("npm run agent", "Agent running — waiting for approval…\r\n");
    await sleep(100);
    emitTerminal(sessionId, {
      kind: "attention",
      state: "waiting",
      message: "Approve file edit in src/lib.rs",
      source: "osc",
    });
  })();
}

// --- Vault ---

export function vaultStatus(): Promise<VaultStatusDto> {
  return Promise.resolve({ ...state.vault });
}

export function vaultCreate(
  _password: string,
  enableRecovery: boolean,
): Promise<VaultStatusDto> {
  state.vault = {
    exists: true,
    unlocked: true,
    recoveryAvailable: enableRecovery,
  };
  emitVault();
  return Promise.resolve({ ...state.vault });
}

export function vaultUnlock(_password: string): Promise<VaultStatusDto> {
  state.vault = { ...state.vault, unlocked: true };
  emitVault();
  return Promise.resolve({ ...state.vault });
}

export function vaultRecover(_newPassword: string): Promise<VaultStatusDto> {
  state.vault = { exists: true, unlocked: true, recoveryAvailable: true };
  emitVault();
  return Promise.resolve({ ...state.vault });
}

export function vaultChangePassword(
  _currentPassword: string,
  _newPassword: string,
): Promise<void> {
  return Promise.resolve();
}

/** As in the backend, where the app hears of the lock before the hosts are gone. */
export async function vaultLock(): Promise<VaultStatusDto> {
  state.vault = { ...state.vault, unlocked: false };
  emitVault();
  for (const listener of vaultLockedListeners) listener();
  for (const sessionId of [...hostSessions]) await closeTerminal(sessionId);
  return { ...state.vault };
}

export function vaultSetIdleLockSecs(secs: number): Promise<number> {
  state.idleLockSecs = secs;
  return Promise.resolve(secs);
}

// --- Hosts ---

export function listHosts(): Promise<HostSummaryDto[]> {
  return Promise.resolve(state.hosts.map((h) => ({ ...h, tunnels: [...h.tunnels] })));
}

export function previewSshConfig(): Promise<SshConfigPreviewDto> {
  return Promise.resolve({
    hosts: [
      {
        alias: "staging",
        hostname: "staging.example.com",
        port: 22,
        username: "deploy",
        proxyJump: null,
        hasIdentityFile: false,
        identityFileHint: null,
      },
    ],
    warnings: [],
  });
}

export function importSshConfig(aliases: string[]): Promise<HostSummaryDto[]> {
  const created: HostSummaryDto[] = aliases.map((alias) => ({
    id: uid("host"),
    label: alias,
    hostname: `${alias}.example.com`,
    port: 22,
    username: "user",
    hasPassword: false,
    identityId: null,
    authKind: "none",
    syncSecret: false,
    color: null,
    tags: [],
    shellIntegration: true,
    tunnels: [],
    forwardAgent: false,
    useDefaultKeys: false,
    lastConnectedAt: null,
  }));
  state.hosts.push(...created);
  return Promise.resolve(created);
}

export function createHost(host: HostMutation): Promise<HostSummaryDto> {
  const created: HostSummaryDto = {
    id: uid("host"),
    label: host.label,
    hostname: host.hostname,
    port: host.port,
    username: host.username,
    hasPassword: Boolean(host.password),
    identityId: host.identityId ?? null,
    authKind: host.password
      ? "password"
      : host.identityId
        ? "sshKey"
        : "none",
    syncSecret: host.syncSecret ?? true,
    color: host.color ?? null,
    tags: [],
    shellIntegration: host.shellIntegration ?? true,
    tunnels: host.tunnels ?? [],
    forwardAgent: host.forwardAgent ?? false,
    useDefaultKeys: host.useDefaultKeys ?? false,
    lastConnectedAt: null,
  };
  state.hosts.push(created);
  return Promise.resolve({ ...created });
}

export function updateHost(
  id: string,
  host: HostMutation,
): Promise<HostSummaryDto> {
  const idx = state.hosts.findIndex((h) => h.id === id);
  if (idx < 0) return Promise.reject(new Error("Host not found"));
  const prev = state.hosts[idx]!;
  const next: HostSummaryDto = {
    ...prev,
    label: host.label,
    hostname: host.hostname,
    port: host.port,
    username: host.username,
    hasPassword: host.password !== undefined ? Boolean(host.password) : prev.hasPassword,
    identityId: host.identityId !== undefined ? host.identityId ?? null : prev.identityId,
    syncSecret: host.syncSecret ?? prev.syncSecret,
    color: host.color !== undefined ? host.color ?? null : prev.color,
    shellIntegration: host.shellIntegration ?? prev.shellIntegration,
    tunnels: host.tunnels ?? prev.tunnels,
    forwardAgent: host.forwardAgent ?? prev.forwardAgent,
    useDefaultKeys: host.useDefaultKeys ?? prev.useDefaultKeys,
    authKind: host.password
      ? "password"
      : host.identityId
        ? "sshKey"
        : prev.authKind,
  };
  state.hosts[idx] = next;
  return Promise.resolve({ ...next, tunnels: [...next.tunnels] });
}

export function deleteHost(id: string): Promise<void> {
  state.hosts = state.hosts.filter((h) => h.id !== id);
  return Promise.resolve();
}

export function setHostTags(
  id: string,
  tags: string[],
): Promise<HostSummaryDto> {
  const idx = state.hosts.findIndex((h) => h.id === id);
  if (idx < 0) return Promise.reject(new Error("Host not found"));
  const cleaned = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  const next = { ...state.hosts[idx]!, tags: cleaned };
  state.hosts[idx] = next;
  return Promise.resolve({ ...next, tunnels: [...next.tunnels] });
}

// --- Identities ---

export function listIdentities(): Promise<IdentitySummaryDto[]> {
  return Promise.resolve(state.identities.map((i) => ({ ...i })));
}

export function identityPickKeyFile(): Promise<string | null> {
  return Promise.resolve("/Users/mock/.ssh/id_ed25519");
}

export function identityProbe(_path: string): Promise<IdentityProbeDto> {
  return Promise.resolve({ encrypted: true, fingerprint: "SHA256:mockNewKey" });
}

export function identityImport(args: {
  path: string;
  label?: string;
  passphrase?: string;
  rememberPassphrase?: boolean;
  syncSecret?: boolean;
}): Promise<IdentitySummaryDto> {
  const created: IdentitySummaryDto = {
    id: uid("id"),
    label: args.label ?? args.path.split("/").pop() ?? "key",
    kind: "sshKey",
    fingerprint: "SHA256:mockNewKey",
    usageCount: 0,
    createdAt: "2026-08-23T00:00:00Z",
    syncSecret: args.syncSecret ?? true,
  };
  state.identities.push(created);
  return Promise.resolve({ ...created });
}

export function identityRename(
  id: string,
  label: string,
): Promise<IdentitySummaryDto> {
  const row = state.identities.find((i) => i.id === id);
  if (!row) return Promise.reject(new Error("Identity not found"));
  row.label = label;
  return Promise.resolve({ ...row });
}

export function identitySetSyncSecret(
  id: string,
  syncSecret: boolean,
): Promise<IdentitySummaryDto> {
  const row = state.identities.find((i) => i.id === id);
  if (!row) return Promise.reject(new Error("Identity not found"));
  row.syncSecret = syncSecret;
  return Promise.resolve({ ...row });
}

export function identityDelete(
  id: string,
  force: boolean,
): Promise<IdentityDeleteResultDto> {
  const dependents = state.hosts
    .filter((h) => h.identityId === id)
    .map((h) => ({ id: h.id, label: h.label }));
  if (dependents.length > 0 && !force) {
    return Promise.resolve({ deleted: false, dependentHosts: dependents });
  }
  state.identities = state.identities.filter((i) => i.id !== id);
  if (force) {
    for (const host of state.hosts) {
      if (host.identityId === id) {
        host.identityId = null;
        host.authKind = host.hasPassword ? "password" : "none";
      }
    }
  }
  return Promise.resolve({ deleted: true, dependentHosts: [] });
}

// --- Projects / agents / sessions ---

export function listProjects(): Promise<ProjectSummaryDto[]> {
  return Promise.resolve(state.projects.map((p) => ({ ...p })));
}

export function listAgents(): Promise<AgentSpecDto[]> {
  return Promise.resolve(state.agents.map((a) => ({ ...a })));
}

export function createProject(
  project: ProjectMutation,
): Promise<ProjectSummaryDto> {
  const created: ProjectSummaryDto = {
    id: uid("proj"),
    name: project.name,
    location: project.location,
    defaultAgent: project.defaultAgent ?? null,
    assistKeyId: project.assistKeyId ?? null,
    lastOpened: null,
  };
  state.projects.push(created);
  return Promise.resolve({ ...created });
}

export function updateProject(
  id: string,
  project: ProjectMutation,
): Promise<ProjectSummaryDto> {
  const idx = state.projects.findIndex((p) => p.id === id);
  if (idx < 0) return Promise.reject(new Error("Project not found"));
  const next: ProjectSummaryDto = {
    ...state.projects[idx]!,
    name: project.name,
    location: project.location,
    defaultAgent: project.defaultAgent ?? null,
    assistKeyId: project.assistKeyId ?? null,
  };
  state.projects[idx] = next;
  return Promise.resolve({ ...next });
}

export function deleteProject(id: string): Promise<void> {
  state.projects = state.projects.filter((p) => p.id !== id);
  return Promise.resolve();
}

export function prepareProjectByok(
  projectId: string,
): Promise<ByokEnvHandleDto | null> {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project?.assistKeyId) return Promise.resolve(null);
  const key = state.apiKeys.find((k) => k.id === project.assistKeyId);
  return Promise.resolve({
    envPath: "/tmp/tethra-mock-byok.env",
    varNames: ["ANTHROPIC_API_KEY"],
    keyLabel: key?.label ?? "key",
  });
}

export function touchProjectOpened(id: string): Promise<ProjectSummaryDto> {
  const project = state.projects.find((p) => p.id === id);
  if (!project) return Promise.reject(new Error("Project not found"));
  project.lastOpened = "2026-08-23T12:00:00Z";
  return Promise.resolve({ ...project });
}

export function listRunningSessions(): Promise<RunningSessionSummaryDto[]> {
  return Promise.resolve(state.sessions.map((s) => ({ ...s })));
}

export function markProjectRunning(
  projectId: string,
  hostId: string,
  agentId?: string,
): Promise<RunningSessionSummaryDto> {
  const project = state.projects.find((p) => p.id === projectId);
  const host = state.hosts.find((h) => h.id === hostId);
  const created: RunningSessionSummaryDto = {
    id: uid("run"),
    projectId,
    projectName: project?.name ?? "project",
    hostId,
    hostLabel: host?.label ?? hostId,
    agentId: agentId ?? null,
    muxSession: `tethra-${projectId}`,
    startedAt: "2026-08-23T12:00:00Z",
    lastAttachedAt: "2026-08-23T12:00:00Z",
    startedOnDevice: "mock-device",
  };
  state.sessions.push(created);
  return Promise.resolve({ ...created });
}

export function endRunningSession(id: string): Promise<void> {
  state.sessions = state.sessions.filter((s) => s.id !== id);
  return Promise.resolve();
}

// --- Assist ---

export function listAssistPresets(): Promise<ProviderPresetDto[]> {
  return Promise.resolve(PRESETS.map((p) => ({ ...p })));
}

export function assistTestProvider(
  _request: TestProviderRequest,
): Promise<TestProviderResultDto> {
  return Promise.resolve({
    ok: true,
    models: ["anthropic/claude-sonnet-4", "openai/gpt-4o", "llama3.2"],
    error: null,
  });
}

export function listApiKeys(): Promise<ApiKeySummaryDto[]> {
  return Promise.resolve(state.apiKeys.map((k) => ({ ...k })));
}

export function createApiKey(key: ApiKeyMutation): Promise<ApiKeySummaryDto> {
  const created: ApiKeySummaryDto = {
    id: uid("key"),
    label: key.label,
    provider: key.provider,
    baseUrl: key.baseUrl ?? null,
    model: key.model ?? null,
    syncSecret: key.syncSecret ?? true,
    hasKey: Boolean(key.apiKey),
  };
  state.apiKeys.push(created);
  return Promise.resolve({ ...created });
}

export function updateApiKey(
  id: string,
  key: ApiKeyMutation,
): Promise<ApiKeySummaryDto> {
  const idx = state.apiKeys.findIndex((k) => k.id === id);
  if (idx < 0) return Promise.reject(new Error("Key not found"));
  const prev = state.apiKeys[idx]!;
  const next: ApiKeySummaryDto = {
    ...prev,
    label: key.label,
    provider: key.provider,
    baseUrl: key.baseUrl ?? null,
    model: key.model ?? null,
    syncSecret: key.syncSecret ?? prev.syncSecret,
    hasKey: key.apiKey !== undefined ? Boolean(key.apiKey) : prev.hasKey,
  };
  state.apiKeys[idx] = next;
  return Promise.resolve({ ...next });
}

export function deleteApiKey(id: string): Promise<void> {
  state.apiKeys = state.apiKeys.filter((k) => k.id !== id);
  return Promise.resolve();
}

export function assistPropose(
  _apiKeyId: string,
  prompt: string,
  _context: AssistContextPayload,
): Promise<AssistProposeResultDto> {
  return Promise.resolve({
    command: `echo ${JSON.stringify(prompt.slice(0, 40))}`,
  });
}

export function assistExplain(
  _apiKeyId: string,
  prompt: string,
  _context: AssistContextPayload,
): Promise<AssistExplainResultDto> {
  return Promise.resolve({
    text: `Mock explain for: ${prompt.slice(0, 80)}`,
  });
}

const assistDeltaHandlers = new Set<(delta: AssistDeltaDto) => void>();

export function onAssistDelta(
  handler: (delta: AssistDeltaDto) => void,
): Promise<UnlistenFn> {
  assistDeltaHandlers.add(handler);
  return Promise.resolve(() => assistDeltaHandlers.delete(handler));
}

export function assistAsk(args: {
  requestId: string;
  apiKeyId: string;
  mode: "command" | "explain" | "fix";
  prompt: string;
  context: AssistContextPayload;
}): Promise<AssistAskResultDto> {
  const text =
    args.mode === "explain"
      ? `Mock explain for: ${args.prompt.slice(0, 80)}`
      : `echo ${JSON.stringify(args.prompt.slice(0, 40))}`;
  for (const handler of assistDeltaHandlers) {
    handler({ requestId: args.requestId, text });
  }
  if (args.mode === "explain") {
    return Promise.resolve({ text, command: null, warning: null });
  }
  const warning = /\brm\b/.test(args.prompt) ? "This deletes files. Run only if that is what you want." : null;
  return Promise.resolve({ text, command: text, warning });
}

export function assistBuiltinStatus(): Promise<{ kind: string; retryAfterSecs: number | null }> {
  return Promise.resolve({ kind: "no_sync", retryAfterSecs: null });
}

export function assistBuiltinAsk(_args: {
  requestId: string;
  mode: "command" | "explain" | "fix";
  prompt: string;
  context: AssistContextPayload;
}): Promise<AssistAskResultDto> {
  return Promise.reject(new Error("builtin:unconfigured"));
}

// --- Mux / tools ---

export function probeHostTools(
  _hostId: string | undefined,
  _commands: string[],
): Promise<ToolsProbeDto> {
  return Promise.resolve({
    platform: "linux",
    uname: "Linux mock 6.1",
    hasTmux: true,
    hasZellij: false,
    hasBrew: false,
    missing: [] as MissingToolDto[],
  });
}

export function killMuxSession(
  hostId: string | undefined,
  muxSession: string,
): Promise<void> {
  return mockKillMux(hostId, muxSession);
}

export function pruneStaleRunningSessions(): Promise<number> {
  return Promise.resolve(0);
}

export function pollSessionWatches(
  _hostId: string,
  muxSessions: string[],
): Promise<SessionWatchDto[]> {
  return Promise.resolve(
    muxSessions.map((muxSession) => ({
      muxSession,
      alert: "none",
      watchSupported: true,
      message: null,
    })),
  );
}

export function setDockBadge(_count: number): Promise<void> {
  return Promise.resolve();
}

export async function focusMainWindow(): Promise<void> {}

/** Mock only: what the desktop was told, newest last. */
export const sentNotifications: { title: string; body: string }[] = [];

export async function sendAgentNotification(options: {
  title: string;
  body: string;
  runningSessionId: string;
}): Promise<void> {
  sentNotifications.push({ title: options.title, body: options.body });
}

/** Mock only: cross-device publishes, newest last. */
export const publishedAlerts: { runningSessionId: string; stateName: string }[] = [];

export async function publishAgentAlert(options: {
  runningSessionId: string;
  stateName: string;
}): Promise<void> {
  publishedAlerts.push(options);
}

export async function setAlertPrefs(_prefs: {
  others: boolean;
  waiting: boolean;
  done: boolean;
  failed: boolean;
}): Promise<void> {}

export async function onAgentNotificationAction(
  handler: (runningSessionId: string) => void,
): Promise<() => void> {
  notifListeners.add(handler);
  return () => {
    notifListeners.delete(handler);
  };
}

// --- Terminal / tunnels ---

export interface NativeTerminalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeTerminalConfig {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: string;
  cursorBlink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
}

export type NativeTerminalAction =
  | { kind: "copy" }
  | { kind: "paste" }
  | { kind: "assist"; selection?: string | null }
  | { kind: "clear" }
  | { kind: "find" }
  | { kind: "splitRight" }
  | { kind: "splitDown" }
  | { kind: "closeTab" }
  | { kind: "zoomDelta"; delta: number }
  | { kind: "zoomReset" }
  | { kind: "switchTab"; index: number };

export type NativeTerminalUiEvent =
  | { kind: "focused"; sessionId: string }
  | { kind: "blurred"; sessionId: string }
  | { kind: "resized"; sessionId: string; cols: number; rows: number }
  | { kind: "cwd"; sessionId: string; cwd: string }
  | { kind: "gitBranch"; sessionId: string; branch: string }
  | { kind: "action"; sessionId: string; action: NativeTerminalAction }
  /** The session's view stopped drawing; its terminal state is intact. */
  | { kind: "renderFault"; sessionId: string }
  | NativeInputErrorEvent
  | NativeClipboardEvent;

export function openTerminal(
  hostId: string,
  _cols: number,
  _rows: number,
  _muxSession?: string,
  _opts?: { nativeEngine?: boolean; nativeConfig?: NativeTerminalConfig; tmuxControl?: boolean },
): Promise<OpenTerminalResultDto> {
  const sessionId = uid("term");
  hostSessions.add(sessionId);
  lastTerminalSession = sessionId;
  feedScanner = new ShellMarkScanner(TEST_MARK_KEY);
  claimReplayHooks();
  ensureSessionTunnels(sessionId, hostId);
  const skipFixture =
    typeof window !== "undefined" &&
    (window as unknown as Record<string, unknown>).__tethraSkipFixture === true;
  if (!skipFixture) {
    queueMicrotask(() => emitMockSessionFixture(sessionId));
  }
  const host = state.hosts.find((h) => h.id === hostId);
  if (host) {
    host.lastConnectedAt = new Date().toISOString();
  }
  return Promise.resolve({
    sessionId,
    agentForward: host?.forwardAgent ? "active" : "off",
    agentForwardHint: host?.forwardAgent
      ? "Agent forwarding active (mock)"
      : null,
  });
}

export function tunnelList(sessionId: string): Promise<TunnelStatusDto[]> {
  const rows = [...state.tunnelRuntime.values()].filter(
    (t) => t.sessionId === sessionId,
  );
  return Promise.resolve(rows.map((r) => ({ ...r })));
}

export function tunnelStart(
  sessionId: string,
  tunnelId: string,
): Promise<TunnelStatusDto> {
  const key = `${sessionId}:${tunnelId}`;
  const prev = state.tunnelRuntime.get(key);
  if (!prev) return Promise.reject(new Error("Tunnel not found"));
  const next: TunnelStatusDto = {
    ...prev,
    state: "active",
    boundPort: prev.bindPort,
    error: null,
    localUrl:
      prev.direction === "local" ? `http://localhost:${prev.bindPort}` : null,
  };
  state.tunnelRuntime.set(key, next);
  for (const listener of tunnelListeners) listener(next);
  return Promise.resolve({ ...next });
}

export function tunnelStop(
  sessionId: string,
  tunnelId: string,
): Promise<TunnelStatusDto> {
  const key = `${sessionId}:${tunnelId}`;
  const prev = state.tunnelRuntime.get(key);
  if (!prev) return Promise.reject(new Error("Tunnel not found"));
  const next: TunnelStatusDto = {
    ...prev,
    state: "stopped",
    boundPort: null,
    localUrl: null,
    error: null,
  };
  state.tunnelRuntime.set(key, next);
  for (const listener of tunnelListeners) listener(next);
  return Promise.resolve({ ...next });
}

export function onTunnelChanged(
  handler: (status: TunnelStatusDto) => void,
): Promise<UnlistenFn> {
  tunnelListeners.add(handler);
  return Promise.resolve(() => {
    tunnelListeners.delete(handler);
  });
}

export function openLocalTerminal(
  _cols: number,
  _rows: number,
  _cwd?: string,
  _opts?: { nativeEngine?: boolean; nativeConfig?: NativeTerminalConfig; tmuxControl?: boolean },
): Promise<string> {
  const sessionId = uid("local");
  // The app has to know the session before its first output arrives.
  setTimeout(() => {
    emitTerminal(sessionId, {
      kind: "data",
      data: b64Terminal("\r\n\x1b[36mmock-local\x1b[0m$ "),
      dropped: false,
    });
  }, 80);
  return Promise.resolve(sessionId);
}

export function nativeTerminalAvailable(): Promise<boolean> {
  return Promise.resolve(mockNativeTerminalIsAvailable);
}

export function nativeTerminalAttach(
  sessionId: string,
  rect: NativeTerminalRect,
  visible: boolean,
): Promise<[number, number]> {
  mockNativeTerminalFrames.push({ call: "attach", sessionId, rect, visible });
  return Promise.resolve([80, 24]);
}

export function nativeTerminalSetFrame(
  sessionId: string,
  rect: NativeTerminalRect,
  visible: boolean,
): Promise<[number, number]> {
  mockNativeTerminalFrames.push({ call: "frame", sessionId, rect, visible });
  return Promise.resolve([80, 24]);
}

export function nativeTerminalSetAllHidden(_hidden: boolean): Promise<void> {
  return Promise.resolve();
}

export function nativeTerminalFocus(_sessionId: string): Promise<void> {
  return Promise.resolve();
}

export function nativeTerminalUpdateConfig(
  config: NativeTerminalConfig,
): Promise<void> {
  mockNativeTerminalConfigs.push(config);
  return Promise.resolve();
}

export function nativeTerminalCopySelection(
  _sessionId: string,
): Promise<boolean> {
  return Promise.resolve(false);
}

export function nativeTerminalClear(_sessionId: string): Promise<void> {
  return Promise.resolve();
}

export function nativeTerminalReset(_sessionId: string): Promise<void> {
  return Promise.resolve();
}

export function nativeTerminalSearch(
  _sessionId: string,
  _query: string,
  _caseSensitive: boolean,
  _forward: boolean,
): Promise<NativeSearchResultDto> {
  return Promise.resolve({ activeIndex: 0, total: 0 });
}

export function nativeTerminalClearSearch(_sessionId: string): Promise<void> {
  return Promise.resolve();
}

export function nativeTerminalRecentText(
  _sessionId: string,
  _maxLines?: number,
): Promise<string> {
  return Promise.resolve("");
}

export function nativeTerminalDispose(_sessionId: string): Promise<void> {
  return Promise.resolve();
}

export function onNativeTerminalEvent(
  _handler: (event: NativeTerminalUiEvent) => void,
): Promise<UnlistenFn> {
  return Promise.resolve(() => undefined);
}

export function onTerminalEvent(
  handler: (sessionId: string, event: TerminalEvent) => void,
): Promise<UnlistenFn> {
  terminalListeners.add(handler);
  return Promise.resolve(() => {
    terminalListeners.delete(handler);
  });
}

export function onPlainShell(
  _handler: (sessionId: string, shell: string) => void,
): Promise<UnlistenFn> {
  return Promise.resolve(() => undefined);
}

// As in ipc.ts: while an insert is in flight, input that is not forced is
// dropped.
let ptyUserInputSuppressedUntil = 0;

export function suppressPtyUserInput(durationMs = 800): void {
  ptyUserInputSuppressedUntil = Math.max(
    ptyUserInputSuppressedUntil,
    Date.now() + durationMs,
  );
}

export function sendTerminalInput(
  sessionId: string,
  data: Uint8Array,
  options?: { force?: boolean },
): Promise<void> {
  if (!options?.force && Date.now() < ptyUserInputSuppressedUntil) {
    return Promise.resolve();
  }
  ptyWrites.push({ sessionId, data: btoa(String.fromCharCode(...data)) });
  if (!answerInput) return Promise.resolve();
  const text = new TextDecoder().decode(data);
  // Terminal data events carry base64 (matches the Tauri backend).
  emitTerminal(sessionId, {
    kind: "data",
    data: b64Terminal(text),
    dropped: false,
  });
  if (text.includes("\r") || text.includes("\n")) {
    emitTerminal(sessionId, {
      kind: "data",
      data: b64Terminal("\r\nok\r\n$ "),
      dropped: false,
    });
  }
  return Promise.resolve();
}

type CompleteLine = (sessionId: string, choice?: number) => boolean;
let completer: CompleteLine = () => false;

/** What the mock's shells do when they are asked to complete their line. */
export function mockCompleteLine(answer: CompleteLine): void {
  completer = answer;
}

export function completeLine(sessionId: string, choice?: number): Promise<boolean> {
  return Promise.resolve(completer(sessionId, choice));
}

type EditLine = (sessionId: string, ...edit: [number, number, number, number]) => boolean;
let editor: EditLine = () => false;

/** What the mock's shells do when they are asked to change their line. */
export function mockEditLine(answer: EditLine): void {
  editor = answer;
}

export function editLine(
  sessionId: string,
  start: number,
  end: number,
  length: number,
  number: number,
): Promise<boolean> {
  return Promise.resolve(editor(sessionId, start, end, length, number));
}

type AskHistory = (sessionId: string, number: number, text: string | null) => boolean;
let historian: AskHistory = () => false;

/** What the mock's shells do when they are asked for their history. */
export function mockAskHistory(answer: AskHistory): void {
  historian = answer;
}

export function askHistory(sessionId: string, number = 0, text?: string): Promise<boolean> {
  return Promise.resolve(historian(sessionId, number, text ?? null));
}

/** Every size the app has given to a terminal, in order. */
const sizesSent = new Map<string, [number, number][]>();

export function resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
  const sent = sizesSent.get(sessionId) ?? [];
  sizesSent.set(sessionId, sent);
  sent.push([cols, rows]);
  return Promise.resolve();
}

export function closeTerminal(sessionId: string): Promise<void> {
  hostSessions.delete(sessionId);
  emitTerminal(sessionId, { kind: "closed", end: { kind: "closed" } });
  for (const key of [...state.tunnelRuntime.keys()]) {
    if (key.startsWith(`${sessionId}:`)) state.tunnelRuntime.delete(key);
  }
  return Promise.resolve();
}

export function respondHostKey(
  _promptId: string,
  _accepted: boolean,
): Promise<void> {
  return Promise.resolve();
}

export function onHostKeyPrompt(
  handler: (prompt: HostKeyPrompt) => void,
): Promise<UnlistenFn> {
  hostKeyListeners.add(handler);
  return Promise.resolve(() => {
    hostKeyListeners.delete(handler);
  });
}

export function onVaultStatus(
  handler: (status: VaultStatusDto) => void,
): Promise<UnlistenFn> {
  vaultListeners.add(handler);
  return Promise.resolve(() => {
    vaultListeners.delete(handler);
  });
}

export function onVaultLocked(handler: () => void): Promise<UnlistenFn> {
  vaultLockedListeners.add(handler);
  return Promise.resolve(() => {
    vaultLockedListeners.delete(handler);
  });
}

export function onSyncCompleted(
  handler: (report: SyncReportDto) => void,
): Promise<UnlistenFn> {
  syncListeners.add(handler);
  return Promise.resolve(() => {
    syncListeners.delete(handler);
  });
}

export function onSyncStarted(handler: () => void): Promise<UnlistenFn> {
  return Promise.resolve(() => {
    void handler;
  });
}

export function onSyncSettled(handler: () => void): Promise<UnlistenFn> {
  return Promise.resolve(() => {
    void handler;
  });
}

export function copyIdentitySecret(
  _id: string,
  _field: "password" | "privateKey" | "publicKey",
): Promise<void> {
  return Promise.resolve();
}

export function onMenuCommand(
  handler: (commandId: string) => void,
): Promise<UnlistenFn> {
  menuListeners.add(handler);
  return Promise.resolve(() => {
    menuListeners.delete(handler);
  });
}

// --- Files / SFTP ---

export function openExternal(url: string): Promise<void> {
  window.open(url, "_blank", "noopener,noreferrer");
  return Promise.resolve();
}

export function localHome(): Promise<string> {
  return Promise.resolve("/Users/mock");
}

const localFs = new Map<string, FileEntryDto[]>([
  [
    "/Users/mock",
    [
      {
        name: "Documents",
        path: "/Users/mock/Documents",
        fileType: "dir",
        size: null,
        modifiedUnix: 1_700_000_000n,
      },
      {
        name: "notes.txt",
        path: "/Users/mock/notes.txt",
        fileType: "file",
        size: 128n,
        modifiedUnix: 1_700_000_100n,
      },
    ],
  ],
  [
    "/Users/mock/Documents",
    [
      {
        name: "readme.md",
        path: "/Users/mock/Documents/readme.md",
        fileType: "file",
        size: 64n,
        modifiedUnix: 1_700_000_200n,
      },
    ],
  ],
]);

export function localList(path: string): Promise<FileEntryDto[]> {
  return Promise.resolve([...(localFs.get(path) ?? [])]);
}

export function localMkdir(path: string): Promise<void> {
  const parent = path.replace(/\/[^/]+$/, "") || "/";
  const name = path.split("/").pop() ?? path;
  const entries = localFs.get(parent) ?? [];
  entries.push({
    name,
    path,
    fileType: "dir",
    size: null,
    modifiedUnix: 1_700_000_300n,
  });
  localFs.set(parent, entries);
  localFs.set(path, []);
  return Promise.resolve();
}

export function localRename(from: string, to: string): Promise<void> {
  for (const [dir, entries] of localFs) {
    const idx = entries.findIndex((e) => e.path === from);
    if (idx >= 0) {
      const name = to.split("/").pop() ?? to;
      entries[idx] = { ...entries[idx]!, name, path: to };
      localFs.set(dir, entries);
      break;
    }
  }
  return Promise.resolve();
}

export function localRemove(path: string, _recursive: boolean): Promise<void> {
  for (const [dir, entries] of localFs) {
    localFs.set(
      dir,
      entries.filter((e) => e.path !== path),
    );
  }
  localFs.delete(path);
  return Promise.resolve();
}

export function openSftp(hostId: string): Promise<SftpOpenResult> {
  return Promise.resolve({
    sessionId: uid(`sftp-${hostId}`),
    remotePath: "/home/deploy",
  });
}

export function closeSftp(_sessionId: string): Promise<void> {
  return Promise.resolve();
}

export function sftpRemoteList(
  _sessionId: string,
  path: string,
): Promise<FileEntryDto[]> {
  return Promise.resolve([
    {
      name: "app",
      path: `${path.replace(/\/$/, "")}/app`,
      fileType: "dir",
      size: null,
      modifiedUnix: 1_700_000_400n,
    },
    {
      name: ".bashrc",
      path: `${path.replace(/\/$/, "")}/.bashrc`,
      fileType: "file",
      size: 256n,
      modifiedUnix: 1_700_000_500n,
    },
  ]);
}

export function sftpRemoteCanonicalize(
  _sessionId: string,
  path: string,
): Promise<string> {
  return Promise.resolve(path || "/home/deploy");
}

export function sftpRemoteCreateDirEntry(
  _sessionId: string,
  parent: string,
  name: string,
): Promise<FileEntryDto> {
  return Promise.resolve({
    name,
    path: `${parent.replace(/\/$/, "")}/${name}`,
    fileType: "dir",
    size: null,
    modifiedUnix: 1_700_000_600n,
  });
}

export function sftpRemoteRename(
  _sessionId: string,
  _from: string,
  _to: string,
): Promise<void> {
  return Promise.resolve();
}

export function sftpRemoteRemove(
  _sessionId: string,
  _path: string,
  _fileType: string,
): Promise<void> {
  return Promise.resolve();
}

export function sftpTransfer(
  _sessionId: string,
  transferId: string,
  _direction: "upload" | "download",
  _localPath: string,
  _remotePath: string,
  _offset: number,
  onProgress: (event: TransferEvent) => void,
): Promise<number> {
  onProgress({
    transferId,
    kind: "progress",
    bytesTransferred: 1024n,
    totalBytes: 1024n,
    message: null,
  });
  onProgress({
    transferId,
    kind: "done",
    bytesTransferred: 1024n,
    totalBytes: 1024n,
    message: null,
  });
  return Promise.resolve(1024);
}

export function cancelSftpTransfer(_transferId: string): Promise<void> {
  return Promise.resolve();
}

// --- Sync / updates ---

export function syncStatus(): Promise<SyncStatusDto> {
  return Promise.resolve({ ...state.sync });
}

export function syncSetDeviceSync(enabled: boolean): Promise<SyncStatusDto> {
  state.sync = { ...state.sync, deviceSync: enabled };
  return Promise.resolve({ ...state.sync });
}

export function syncConfigureFile(path: string): Promise<SyncStatusDto> {
  state.sync = {
    ...state.sync,
    configured: true,
    backendKind: "file",
    detail: path,
    deviceAuth: null,
    lastError: null,
  };
  return Promise.resolve({ ...state.sync });
}

export function syncConfigureHttp(
  url: string,
  _token?: string,
): Promise<SyncStatusDto> {
  state.sync = {
    ...state.sync,
    configured: true,
    backendKind: "http",
    detail: url,
    deviceAuth: "authenticated",
    lastError: null,
  };
  return Promise.resolve({ ...state.sync });
}

export function syncDisable(): Promise<SyncStatusDto> {
  state.sync = {
    configured: false,
    backendKind: "none",
    detail: null,
    deviceAuth: null,
    lastCursor: null,
    lastSyncedAt: null,
    lastError: null,
    lastPulled: 0,
    lastPushed: 0,
    lastApplied: 0,
    deviceSync: state.sync.deviceSync,
  };
  return Promise.resolve({ ...state.sync });
}

export function syncPickFolder(): Promise<string | null> {
  return Promise.resolve("/Users/mock/TethraSync");
}

export function syncNow(): Promise<SyncReportDto> {
  const report: SyncReportDto = { pulled: 1, applied: 1, pushed: 1, cursor: "cur-43" };
  state.sync = {
    ...state.sync,
    lastPulled: report.pulled,
    lastApplied: report.applied,
    lastPushed: report.pushed,
    lastCursor: report.cursor,
    lastSyncedAt: "2026-08-23T12:00:00Z",
    lastError: null,
  };
  for (const listener of syncListeners) listener(report);
  return Promise.resolve(report);
}

export function updateCheck(): Promise<UpdateInfoDto> {
  return Promise.resolve({
    available: false,
    currentVersion: "0.4.0-mock",
    version: null,
    notes: null,
    pubDate: null,
  });
}

export function updateInstall(): Promise<void> {
  return Promise.resolve();
}

export function syncJoinHttp(
  url: string,
  _token?: string,
  _resetExisting = false,
  _password?: string,
): Promise<SyncJoinResultDto> {
  state.sync = {
    ...state.sync,
    configured: true,
    backendKind: "http",
    detail: url,
    deviceAuth: "enrolled",
  };
  return Promise.resolve({
    adopted: true,
    vaultExists: true,
    status: { ...state.sync },
  });
}

// --- App / window ---

export function getAppVersion(): Promise<string> {
  return Promise.resolve("0.4.0-mock");
}

/** `?window=` makes a page of the mock another window of the app than the main one. */
export function currentWebviewLabel(): string {
  const asked = typeof location === "undefined" ? undefined : location.search;
  return new URLSearchParams(asked).get("window") ?? "main";
}

export function onCurrentWebviewCloseRequested(
  _handler: (ctx: {
    preventDefault: () => void;
    destroy: () => Promise<void>;
  }) => void | Promise<void>,
): Promise<UnlistenFn> {
  return Promise.resolve(() => undefined);
}

const openedWindows: { label: string; options: CreateWebviewWindowOptions }[] = [];

export async function createWebviewWindow(
  label: string,
  options: CreateWebviewWindowOptions,
): Promise<void> {
  openedWindows.push({ label, options });
}

/** Mock only: the labels of the windows that the app has opened, in order. */
export function mockOpenedWindows(): string[] {
  return openedWindows.map(({ label }) => label);
}

/** Mock only: what the app has asked for the last window it opened. */
export function mockWindowOptions(): CreateWebviewWindowOptions | undefined {
  return openedWindows.at(-1)?.options;
}

export async function activateWindowChrome(): Promise<void> {}

export function platformSystemAccent(): Promise<string | null> {
  return Promise.resolve(null);
}

export function windowMaterialCapabilities(): Promise<MaterialCapabilities> {
  return Promise.resolve({
    vibrancy: false,
    mica: false,
    acrylic: false,
    note: "Materials unavailable in browser mock",
  });
}

export function windowApplyMaterial(
  kind: string,
): Promise<MaterialApplyResult> {
  return Promise.resolve({ applied: kind, message: "Mock no-op" });
}

export async function writeClipboardText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export async function readClipboardText(): Promise<string> {
  try {
    return await navigator.clipboard.readText();
  } catch {
    return "";
  }
}

/**
 * How much output each session has sent that was not acknowledged, counted as
 * the app's output pump counts it. Nothing is held back here however much it
 * is: the mock's output comes from a test or a fixed script.
 */
const unacknowledged = new Map<string, number>();
terminalListeners.add((sessionId, event) => {
  if (event.kind !== "data") return;
  const bytes = atob(event.data).length;
  unacknowledged.set(sessionId, mockUnacknowledged(sessionId) + bytes);
});

export function terminalAck(sessionId: string, bytes: number): Promise<void> {
  // The app's command takes a whole number and nothing else.
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    return Promise.reject(new Error(`invalid args \`bytes\`: ${bytes}`));
  }
  const left = Math.max(0, mockUnacknowledged(sessionId) - bytes);
  if (unacknowledged.has(sessionId)) unacknowledged.set(sessionId, left);
  return Promise.resolve();
}

export function terminalAckAll(sessionId: string): Promise<void> {
  return terminalAck(sessionId, Number.MAX_SAFE_INTEGER);
}

/** Mock only: how many bytes of a session's output wait to be acknowledged. */
export function mockUnacknowledged(sessionId: string): number {
  return unacknowledged.get(sessionId) ?? 0;
}

let vaultActivityNotes = 0;

export function vaultNoteActivity(): Promise<void> {
  vaultActivityNotes += 1;
  return Promise.resolve();
}

/** Mock only: how many times a window has reported user activity. */
export function mockVaultActivityNotes(): number {
  return vaultActivityNotes;
}

export type PaneState = import("./generated/PaneState").PaneState;
export type PaneStateDto = import("./generated/PaneStateDto").PaneStateDto;

/** What a host that cannot say anything about a pane answers. */
const UNKNOWN_PANE: PaneStateDto = {
  state: "unknown",
  command: "",
  cwd: "",
  cursor: [0, 0],
  size: [0, 0],
  historySize: 0,
  sessionCreated: 0,
  sessionAge: null,
  bracketedPaste: null,
  shellMarks: false,
  elsewhere: [],
  client: null,
};

const paneAnswers = new Map<string, Partial<PaneStateDto> | Error>();
const paneStateQueries: string[] = [];

/** The mock host knows nothing about a pane until a test tells it. */
export function muxPaneState(sessionId: string): Promise<PaneStateDto> {
  paneStateQueries.push(sessionId);
  const answer = paneAnswers.get(sessionId);
  if (answer instanceof Error) return Promise.reject(answer);
  return Promise.resolve({ ...UNKNOWN_PANE, ...answer });
}

/**
 * Mock only: what the host says about the pane behind `sessionId` from now
 * on. An `Error` makes the question fail, `null` forgets the answer.
 */
export function mockSetPaneState(
  sessionId: string,
  answer: Partial<PaneStateDto> | Error | null,
): void {
  if (answer === null) paneAnswers.delete(sessionId);
  else paneAnswers.set(sessionId, answer);
}

/** What the next connection of a session draws first, as bytes in base64. */
const redraws = new Map<string, string[]>();

export type KeptSessionOpts = import("./ipc").KeptSessionOpts;

export type OpenSessionDto = import("./generated/OpenSessionDto").OpenSessionDto;
export type OpenSessionsDto = import("./generated/OpenSessionsDto").OpenSessionsDto;

/** Mock only: the page is the whole app, so each load of it is a new run. */
const run = crypto.randomUUID();
const shownNow: string[][] = [];
const redrawn: string[] = [];

export function openSessions(): Promise<OpenSessionsDto> {
  // A test says here what the page finds when it is loaded anew.
  const given = sessionStorage.getItem("tethra.mock.openSessions");
  const nothing = { run, windows: [currentWebviewLabel()], sessions: [] };
  return Promise.resolve(given ? (JSON.parse(given) as OpenSessionsDto) : nothing);
}

export function noteShownSessions(sessionIds: string[]): Promise<void> {
  shownNow.push(sessionIds);
  return Promise.resolve();
}

export function redrawTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
  redrawn.push(`${sessionId} ${cols}x${rows}`);
  return Promise.resolve();
}

/** Mock only: the terminals that were to draw again, and what the window has said it shows. */
export function mockRedrawn(): { redrawn: string[]; shown: string[][] } {
  return { redrawn: [...redrawn], shown: [...shownNow] };
}

const eventMarkListeners = new Set<(mark: string) => void>();

export function markTerminalEvents(mark: string): Promise<void> {
  for (const listener of [...eventMarkListeners]) listener(mark);
  return Promise.resolve();
}

export function onTerminalEventsMark(handler: (mark: string) => void): Promise<UnlistenFn> {
  eventMarkListeners.add(handler);
  return Promise.resolve(() => void eventMarkListeners.delete(handler));
}

const keptOpens: ({ sessionId?: string; muxSession: string } & KeptSessionOpts)[] = [];

/** Mock only: how the app has come to sessions that were there before, in order. */
export function mockKeptOpens(): typeof keptOpens {
  return [...keptOpens];
}

export function terminalClient(sessionId: string): Promise<string | null> {
  const pane = paneAnswers.get(sessionId);
  return Promise.resolve(pane && !(pane instanceof Error) ? (pane.client ?? null) : null);
}

export function endOtherClients(sessionId: string): Promise<void> {
  muxCalls.push(`only ${sessionId}`);
  const pane = paneAnswers.get(sessionId);
  if (pane && !(pane instanceof Error)) paneAnswers.set(sessionId, { ...pane, elsewhere: [] });
  return Promise.resolve();
}

/** The mock host keeps every session, and draws what a test has given it. */
export async function reopenTerminal(
  sessionId: string | undefined,
  hostId: string,
  size: { cols: number; rows: number },
  muxSession: string,
  opts?: KeptSessionOpts,
): Promise<OpenTerminalResultDto> {
  keptOpens.push({ sessionId, muxSession, ...opts });
  if (!sessionId || !redraws.has(sessionId)) return openTerminal(hostId, size.cols, size.rows, muxSession);
  const drawn = redraws.get(sessionId) ?? [];
  redraws.delete(sessionId);
  hostSessions.add(sessionId);
  ensureSessionTunnels(sessionId, hostId);
  lastTerminalSession = sessionId;
  // Marks and all, as a read of the backend.
  const feed = (window as unknown as { __tethraFeedB64: (b64: string) => boolean }).__tethraFeedB64;
  queueMicrotask(() => drawn.forEach(feed));
  return { sessionId, agentForward: "off", agentForwardHint: null };
}

export function attachTerminal(
  ...asked: Parameters<typeof reopenTerminal>
): Promise<OpenTerminalResultDto> {
  return reopenTerminal(...asked);
}

const keptOutput = new Map<string, string[]>();

export function muxKeptOutput(sessionId: string): Promise<string[]> {
  const kept = keptOutput.get(sessionId);
  return kept ? Promise.resolve([...kept]) : Promise.reject(new Error("the host has nothing to show"));
}

export type MuxSessionDto = import("./generated/MuxSessionDto").MuxSessionDto;

/** What each host goes on with, by host; an `Error` for one that cannot say. */
const muxSessions = new Map<string, MuxSessionDto[] | Error>();
const muxCalls: string[] = [];

export function listMuxSessions(hostId: string): Promise<MuxSessionDto[]> {
  muxCalls.push(`list ${hostId}`);
  const answer = muxSessions.get(hostId) ?? [];
  return answer instanceof Error ? Promise.reject(answer) : Promise.resolve([...answer]);
}

function mockKillMux(hostId: string | undefined, name: string): Promise<void> {
  muxCalls.push(`end ${name}`);
  const there = muxSessions.get(hostId ?? "") ?? [];
  if (there instanceof Error) return Promise.reject(there);
  muxSessions.set(
    hostId ?? "",
    there.filter((session) => session.name !== name),
  );
  return Promise.resolve();
}

/** One whose list entry names a program that is no shell goes on. */
export async function endIdleMuxSession(hostId: string, muxSession: string): Promise<boolean> {
  const there = muxSessions.get(hostId) ?? [];
  const listed = Array.isArray(there) && there.find(({ name }) => name === muxSession);
  if (listed && !/^(ba|z|fi)?sh$/.test(listed.command)) {
    muxCalls.push(`keep ${muxSession}`);
    return false;
  }
  await mockKillMux(hostId, muxSession);
  return true;
}

/** Mock only: the sessions whose pane the app has asked about, in order. */
export function mockPaneStateQueries(): string[] {
  return [...paneStateQueries];
}

export type SessionProbe = import("./generated/SessionProbe").SessionProbe;

const probedSessions: string[] = [];

/** Every connection of the mock works. */
export function probeSession(sessionId: string): Promise<SessionProbe> {
  probedSessions.push(sessionId);
  return Promise.resolve("alive");
}

/** Mock only: the sessions whose connection the app has asked about, in order. */
export function mockProbedSessions(): string[] {
  return [...probedSessions];
}

export type LaunchFileDto = import("./generated/LaunchFileDto").LaunchFileDto;

let launchFiles = 0;

export function writeLaunchScript(_projectId: string, _script: string): Promise<LaunchFileDto> {
  launchFiles += 1;
  return Promise.resolve({ path: `/tmp/tethra-launch.mock${launchFiles}`, shell: "zsh" });
}

export function discardLaunchFiles(_paths: string[]): Promise<void> {
  return Promise.resolve();
}

const hostKeyOverListeners = new Set<(promptId: string) => void>();

export function onHostKeyPromptOver(
  handler: (promptId: string) => void,
): Promise<UnlistenFn> {
  hostKeyOverListeners.add(handler);
  return Promise.resolve(() => {
    hostKeyOverListeners.delete(handler);
  });
}

/**
 * For a test: the terminals on hosts, oldest first, and a way to end any
 * session as its host would. Without a reason the event has none, as from a
 * backend that cannot say why.
 */
if (typeof window !== "undefined") {
  const w = window as unknown as Record<string, unknown>;
  w.__tethraHostSessions = () => [...hostSessions];
  w.__tethraEndSession = (
    sessionId: string,
    end?: import("./generated/TerminalEnd").TerminalEnd,
  ) => {
    hostSessions.delete(sessionId);
    emitTerminal(sessionId, (end ? { kind: "closed", end } : { kind: "closed" }) as TerminalEvent);
  };
  w.__tethraOpenedWindows = mockOpenedWindows;
  w.__tethraRedrawn = mockRedrawn;
  /** What a terminal's machine says runs in it, and the sessions of a host. */
  w.__tethraPaneState = mockSetPaneState;
  /** What tmux draws when the session gets its next connection, and what it has kept. */
  w.__tethraRedraw = (sessionId: string, drawn: string[], kept?: string[]) => {
    redraws.set(sessionId, drawn);
    if (kept) keptOutput.set(sessionId, kept);
  };
  w.__tethraMuxSessions = (hostId: string, answer: MuxSessionDto[] | string) =>
    muxSessions.set(hostId, typeof answer === "string" ? new Error(answer) : answer);
  /** Every list the app asked a host for and every session it ended, in order. */
  w.__tethraMuxCalls = () => [...muxCalls];
  /** A connection meets a host key nobody has seen before. */
  w.__tethraAskHostKey = (prompt: HostKeyPrompt) => {
    for (const listener of hostKeyListeners) listener(prompt);
  };
  w.__tethraHostKeyOver = (promptId: string) => {
    for (const listener of hostKeyOverListeners) listener(promptId);
  };
}

/** Files the user drags over the window, and where, in CSS pixels of the page. */
export type OsFileDragEvent =
  | { type: "over"; x: number; y: number }
  | { type: "drop"; x: number; y: number; paths: string[] }
  | { type: "leave" };

const fileDragListeners = new Set<(event: OsFileDragEvent) => void>();

export function onOsFileDrag(
  handler: (event: OsFileDragEvent) => void,
): Promise<UnlistenFn> {
  fileDragListeners.add(handler);
  return Promise.resolve(() => void fileDragListeners.delete(handler));
}

/** Mock only: a page gets no file drags from the system, so a test plays them. */
export function mockFileDrag(event: OsFileDragEvent): void {
  for (const listener of [...fileDragListeners]) listener(event);
}
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__tethraFileDrag = mockFileDrag;
}

type KeptRowsDto = import("./generated/KeptRowsDto").KeptRowsDto;
/** What tmux has kept, as a test says it. Without one no host answers. */
let keptRows: ((sessionId: string, rows: number) => KeptRowsDto | null) | undefined;
const keptRowsAsked: { sessionId: string; muxSession: string; rows: number }[] = [];

export async function muxKeptRows(
  sessionId: string,
  muxSession: string,
  rows: number,
): Promise<KeptRowsDto | null> {
  keptRowsAsked.push({ sessionId, muxSession, rows });
  await new Promise((resolve) => setTimeout(resolve, 5));
  return keptRows?.(sessionId, rows) ?? null;
}

let clearMux: ((sessionId: string, keep: number) => boolean | Promise<boolean>) | undefined;

/** No tmux is behind a mock session, unless a test plays it. */
export async function muxClear(sessionId: string, _muxSession: string, keep: number): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  if (!clearMux) throw new Error("the host has not cleared the session");
  return clearMux(sessionId, keep);
}

/** Mock only: what `muxClear` does from here on. */
export function mockMuxClear(does: typeof clearMux): void {
  clearMux = does;
}

/** Mock only: answers for `muxKeptRows`. Returns the questions from here on. */
export function mockKeptRows(answer: typeof keptRows): typeof keptRowsAsked {
  keptRows = answer;
  keptRowsAsked.length = 0;
  return keptRowsAsked;
}

/** What a Mac as it comes has. A font that is missing is left out by the picker. */
export async function listFixedWidthFonts(): Promise<import("./ipc").FontFamily[]> {
  return [
    { family: "Andale Mono", weights: [400], italic: false },
    { family: "Courier New", weights: [400, 700], italic: true },
    { family: "Menlo", weights: [400, 700], italic: true },
    { family: "Monaco", weights: [400], italic: false },
    { family: "PT Mono", weights: [400, 700], italic: false },
  ];
}

/** The files a test drops, by path. */
export const mockDroppedFiles = new Map<string, Uint8Array>();

export async function readDroppedFile(path: string): Promise<ArrayBuffer> {
  const bytes = mockDroppedFiles.get(path);
  if (!bytes) throw new Error("this file was not dropped on the window");
  return bytes.slice().buffer;
}

/**
 * The files of the mock computer: each absolute path, and whether it is a
 * folder. A test adds its own.
 */
export const mockFiles = new Map<string, boolean>();
/** What was asked of them, what was opened, and with which of these programs. */
export const mockFileCalls = {
  editors: ["textEditor", "vscode", "finder"],
  asked: [] as Array<{ paths: string[]; folder?: string }>,
  opened: [] as Array<{ path: string; editor: string; line?: number; column?: number }>,
};
if (typeof window !== "undefined") {
  Object.assign(window, { __tethraFiles: mockFiles, __tethraFileCalls: mockFileCalls });
}

export async function fileEditors(): Promise<string[]> {
  return [...mockFileCalls.editors];
}

export async function findFiles(
  paths: string[],
  folder?: string,
): Promise<Array<import("./ipc").FoundFile | null>> {
  mockFileCalls.asked.push({ paths, folder });
  return paths.map((written) => {
    const path = written.startsWith("/") ? written : folder && `${folder}/${written.replace(/^\.\//, "")}`;
    const isFolder = path === undefined ? undefined : mockFiles.get(path);
    return path === undefined || isFolder === undefined ? null : { path, folder: isFolder, formatted: /\.html$/.test(path) };
  });
}

export async function openFile(
  path: string,
  editor: string,
  line?: number,
  column?: number,
): Promise<void> {
  if (!mockFiles.has(path)) throw new Error("the file is not there any more");
  mockFileCalls.opened.push({ path, editor, line, column });
}

/** What the window frame was last given; undefined until it is. */
export const mockWindowFrame: { appearance?: "light" | "dark" | null; background?: string } = {};

export async function setAppAppearance(appearance: "light" | "dark" | null): Promise<void> {
  mockWindowFrame.appearance = appearance;
}

export async function setWindowBackground(colour: string): Promise<void> {
  mockWindowFrame.background = colour;
}

let mockNativeTerminalIsAvailable = false;

/**
 * Says whether this machine has the native engine. It has none until a test
 * says so, which it must do before the app asks: the app asks once.
 */
export function setMockNativeTerminalAvailable(value: boolean): void {
  mockNativeTerminalIsAvailable = value;
}

/** Every rectangle a native view was given, in order. */
export const mockNativeTerminalFrames: Array<{
  call: "attach" | "frame";
  sessionId: string;
  rect: NativeTerminalRect;
  visible: boolean;
}> = [];

/** Every configuration the native engine was given, in order. */
export const mockNativeTerminalConfigs: NativeTerminalConfig[] = [];

/**
 * What `nativeTerminalSetVisible` last asked for, per session. The mock has
 * no native views, so this is all that a hide or a show leaves behind, and
 * it is how a test sees what a module asked for.
 */
export const mockNativeTerminalVisibility = new Map<string, boolean>();

export function nativeTerminalSetVisible(
  sessionId: string,
  visible: boolean,
): Promise<void> {
  mockNativeTerminalVisibility.set(sessionId, visible);
  return Promise.resolve();
}

export type NativePasteOutcome =
  import("./generated/NativePasteOutcomeDto").NativePasteOutcomeDto;
export type NativePasteReason =
  import("./generated/NativePasteReasonDto").NativePasteReasonDto;

/**
 * What `nativeTerminalPasteChecked` was called with, and the answers a test
 * has lined up for it. The mock has no native engine: with no answer lined up
 * it says there is no such session.
 */
export const mockNativePaste: {
  calls: Array<{
    sessionId: string;
    text: string | null;
    confirmed: NativePasteReason[];
  }>;
  answers: NativePasteOutcome[];
} = { calls: [], answers: [] };

export function nativeTerminalPasteChecked(
  sessionId: string,
  text: string | null,
  confirmed: NativePasteReason[],
): Promise<NativePasteOutcome> {
  mockNativePaste.calls.push({ sessionId, text, confirmed: [...confirmed] });
  return Promise.resolve(
    mockNativePaste.answers.shift() ?? { kind: "noSession" },
  );
}

/**
 * Which sessions `nativeTerminalInputWritten` was asked about, and what a
 * test has lined up for it to wait for. With nothing lined up the input has
 * been taken.
 */
export const mockNativeInputWritten: {
  calls: string[];
  answers: Array<() => Promise<void>>;
} = { calls: [], answers: [] };

export function nativeTerminalInputWritten(sessionId: string): Promise<void> {
  mockNativeInputWritten.calls.push(sessionId);
  return mockNativeInputWritten.answers.shift()?.() ?? Promise.resolve();
}

/** Sends `event` to the window as the output pump does. */
export function mockPumpEvent(sessionId: string, event: TerminalEvent): void {
  emitTerminal(sessionId, event);
}

export type NativeInputErrorEvent = {
  kind: "inputError";
  sessionId: string;
  message: string;
};

export type NativeOsc52Policy = "off" | "write" | "readWrite";
export type NativeClipboardNotice =
  import("./generated/NativeClipboardNoticeDto").NativeClipboardNoticeDto;
export type NativeClipboardEvent = {
  kind: "clipboard";
  sessionId: string;
  notice: NativeClipboardNotice;
};

/** The mock is no app that scripts/dev-app.mjs has started. */
export function devInvoke<T = unknown>(command: string): Promise<T> {
  return Promise.reject(new Error(`${command}: not in the mock`));
}

/**
 * What the app sent to each shell, and a switch for a test that feeds the
 * shell's own output: while it is off, input is neither echoed nor answered.
 */
const ptyWrites: { sessionId: string; data: string }[] = [];
let answerInput = true;
if (typeof window !== "undefined") {
  const w = window as unknown as Record<string, unknown>;
  w.__tethraPtyWrites = () => ptyWrites.slice();
  w.__tethraAnswerInput = (on: boolean) => {
    answerInput = on;
  };
  /** What tmux has kept, when it is asked for the rows it did not pass on. The
   * text is in base64. */
  w.__tethraKeptRows = ({
    text,
    history,
    fullScreen = false,
    ...size
  }: Pick<KeptRowsDto, "cols" | "rows" | "history" | "text"> & { fullScreen?: boolean }) => {
    const read = new TextDecoder().decode(Uint8Array.from(atob(text), (char) => char.charCodeAt(0)));
    mockKeptRows(() => ({ ...size, above: history, history, whole: true, fullScreen, text: read }));
  };
  /** How often it was asked since that was said. */
  w.__tethraKeptRowsAsked = () => keptRowsAsked.length;
  /** Points the feed hook at a session that is on no host: a local tab. */
  w.__tethraFeedInto = (sessionId: string) => {
    lastTerminalSession = sessionId;
    feedScanner = new ShellMarkScanner(TEST_MARK_KEY);
    claimReplayHooks();
  };
  w.__tethraSetPaneState = mockSetPaneState;
  w.__tethraSizesSent = (sessionId: string) => [...(sizesSent.get(sessionId) ?? [])];
}

/** For a test: the menu bar is the system's, so nothing on the page can choose a command of it. */
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__tethraMenuCommand = (commandId: string) => {
    for (const listener of menuListeners) listener(commandId);
  };
}
