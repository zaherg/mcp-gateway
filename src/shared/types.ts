import type { ConfigFormat, ConfigIssue } from '@mcp-gateway/shared/config-document';
import type { LanguagePreference, LanguageState } from '@mcp-gateway/shared/i18n';

export const LOG_LIMITS = Object.freeze({
  entries: 500,
  bytes: 4 * 1024 * 1024,
  entryBytes: 32 * 1024,
  batchEntries: 50,
  batchBytes: 256 * 1024,
  requestTimeoutMs: 10_000,
  queryTextCharacters: 512,
});
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type LogQuery = { after: number };
export interface LogEntry {
  id: number;
  time: string;
  server: string | null;
  level: LogLevel;
  source: 'logger' | 'stderr' | 'controller';
  text: string;
  truncated: boolean;
}
export interface LogPage {
  entries: LogEntry[];
  cursor: number;
  generation: number;
  gap: boolean;
  hasMore: boolean;
}

interface GatewaySettings {
  host: string;
  port: number;
  autoStart?: boolean;
  launchAtLogin?: boolean;
  keepAwake?: boolean;
  allowedPeers?: string[];
}
export type KeySlot = { token?: string; tokenRef?: string };
export interface GatewayConfig {
  gateway: GatewaySettings & { token: string };
  mcpServers: Record<string, StdioServerConfig | HttpServerConfig>;
}
export interface ConfigFile {
  gateway: GatewaySettings & KeySlot;
  mcpServers: Record<string, StdioServerConfig | HttpServerConfig>;
}
interface ServerBase extends KeySlot {
  disabled?: boolean;
  legacyProtocol?: boolean;
}
export interface StdioServerConfig extends ServerBase {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}
export interface HttpServerConfig extends ServerBase {
  url: string;
  headers?: Record<string, string>;
}

export const NETWORK_KINDS = ['loopback', 'lan', 'tailscale', 'tunnel'] as const;
export type NetworkKind = (typeof NETWORK_KINDS)[number];
export const SERVER_TYPES = ['stdio', 'http'] as const;
export const SERVER_STATUSES = ['stopped', 'mounted', 'error', 'disabled'] as const;
export type InterfaceChoice = { name: string; address: string; netmask: string; kind: NetworkKind };

export const GATEWAY_ERROR_CODES = [
  'InvalidConfig',
  'KeyUnavailable',
  'KeySetupFailed',
  'AmbiguousConfig',
  'UnsafeFile',
  'ConfigIO',
  'StaleRevision',
  'ConfigLocked',
  'NetworkPolicy',
  'BackendFailure',
  'ListenerFailure',
  'ShutdownFailure',
  'Cancelled',
  'Closed',
] as const;
export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number];
export type VisibleError = { occurrenceId: string; code: GatewayErrorCode; message: string };
export interface ServerSnapshot {
  name: string;
  type: (typeof SERVER_TYPES)[number];
  endpoint: string;
  enabled: boolean;
  status: (typeof SERVER_STATUSES)[number];
  error: VisibleError | null;
}
export type KeyMigration = { gateway: boolean; servers: string[] };

export interface GatewaySnapshot {
  configPath: string;
  configFormat: ConfigFormat;
  /** Explicit local configuration surface. Contains credentials; never log it. */
  configText: string;
  revision: string;
  running: boolean;
  interfaces: InterfaceChoice[];
  network: NetworkKind | null;
  keyMigration: KeyMigration;
  servers: ServerSnapshot[];
  configError: VisibleError | null;
  operationalError: VisibleError | null;
}

/** Keychain access for gateway keys. There is deliberately no delete. */
export interface KeyStore {
  get(refs: readonly string[]): Promise<Map<string, string>>;
  set(ref: string, value: string): Promise<void>;
}

export type ServerCheckResult = { protocolVersion: string };
export type GatewayOperation = { readonly signal: AbortSignal };
export interface GatewayController {
  readLogs(query: LogQuery): LogPage;
  clearLogs(): LogPage;
  recordLocalError(error: unknown): void;
  snapshot(): GatewaySnapshot;
  operation(): GatewayOperation;
  start(operation?: GatewayOperation): Promise<GatewaySnapshot>;
  stop(): Promise<GatewaySnapshot>;
  testServer(name: string, expectedRevision: string): Promise<ServerCheckResult>;
  saveConfig(
    text: string,
    expectedRevision: string,
    operation?: GatewayOperation,
  ): Promise<GatewaySnapshot>;
  migrateKeys(
    slots: KeyMigration,
    expectedRevision: string,
    operation?: GatewayOperation,
  ): Promise<GatewaySnapshot>;
  activeConfig(): GatewayConfig | undefined;
  close(): Promise<void>;
}

export type LoginStatus = {
  occurrenceId?: string;
  enabled: boolean;
  supported: boolean;
  error: string | null;
};
export const needsLoginRetry = (status: LoginStatus, wanted: boolean) =>
  status.supported && (status.error !== null || status.enabled !== wanted);

export type QuitStatus =
  | { attempt: number; phase: 'idle' | 'pending' | 'ready'; error: null }
  | { attempt: number; phase: 'failed'; error: string };
type QuitRequest = { requested: true; status: QuitStatus };

export const UPDATE_PHASES = [
  'idle',
  'checking',
  'available',
  'downloading',
  'ready',
  'restarting',
  'error',
] as const;
export interface UpdateStatus {
  supported: boolean;
  automaticUpdates: boolean;
  installedVersion: string | null;
  availableVersion: string | null;
  phase: (typeof UPDATE_PHASES)[number];
  progressPercent?: number | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  error: string | null;
  checkedAt: string | null;
}

export const APPEARANCE_PREFERENCES = ['system', 'light', 'dark'] as const;
export type AppearancePreference = (typeof APPEARANCE_PREFERENCES)[number];
export const parseAppearancePreference = (value: unknown): AppearancePreference | undefined =>
  typeof value === 'string' && (APPEARANCE_PREFERENCES as readonly string[]).includes(value)
    ? (value as AppearancePreference)
    : undefined;

export interface AppSnapshot {
  gateway: GatewaySnapshot;
  login: LoginStatus;
  update: UpdateStatus;
  whatsNew: string | null;
  keyReminder: boolean;
  language: LanguageState;
  appearance: AppearancePreference;
}

export const SOCIAL_LINK_TARGETS = ['docs', 'github', 'x'] as const;
export type SocialLinkTarget = (typeof SOCIAL_LINK_TARGETS)[number];
export type AppResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; occurrenceId?: string } };

export const MENU_COMMANDS = [
  'tab:overview',
  'tab:logs',
  'tab:settings',
  'tab:raw-config',
  'server:add',
  'updates:open',
  'gateway:reload',
] as const;
export type MenuCommand = (typeof MENU_COMMANDS)[number];

type Req<R, P = undefined> = { params: P; response: AppResult<R> };
export type AppRPC = {
  bun: {
    requests: {
      readLogs: Req<LogPage, LogQuery>;
      clearLogs: Req<LogPage>;
      snapshot: Req<AppSnapshot>;
      start: Req<AppSnapshot>;
      stop: Req<AppSnapshot>;
      testServer: Req<ServerCheckResult, { name: string; expectedRevision: string }>;
      saveConfig: Req<AppSnapshot, { text: string; expectedRevision: string }>;
      migrateKeys: Req<AppSnapshot, KeyMigration & { expectedRevision: string }>;
      dismissKeyReminder: Req<AppSnapshot>;
      validateConfig: Req<{ issue: ConfigIssue | null }, { text: string }>;
      confirmDiscard: Req<boolean>;
      confirmDeleteServer: Req<boolean, { name: string }>;
      copyEndpoint: Req<null, { name: string }>;
      copyClientConfig: Req<null, { name: string }>;
      openSocialLink: Req<null, { target: SocialLinkTarget }>;
      revealConfig: Req<null>;
      openConfigInEditor: Req<null>;
      importExternalServers: Req<
        { snapshot: AppSnapshot; importedCount: number },
        { expectedRevision: string }
      >;
      dismissWhatsNew: Req<null>;
      updatesCheck: Req<UpdateStatus>;
      updatesInstall: Req<UpdateStatus>;
      updatesSetAutomatic: Req<UpdateStatus, { automatic: boolean }>;
      setLanguage: Req<AppSnapshot, { preference: LanguagePreference }>;
      setAppearance: Req<AppSnapshot, { preference: AppearancePreference }>;
      updatesRestart: Req<QuitRequest>;
    };
    messages: { startWindowDrag: undefined };
  };
  webview: {
    requests: { hasUnsavedRawConfig: { params: undefined; response: boolean } };
    messages: { snapshotChanged: AppSnapshot; menuCommand: { command: MenuCommand } };
  };
};

type Requests = AppRPC['bun']['requests'];
type Method<R> = R extends { params: infer P; response: infer Res }
  ? [P] extends [undefined]
    ? () => Promise<Res>
    : (params: P) => Promise<Res>
  : never;
export type AppClient = { [Name in keyof Requests]: Method<Requests[Name]> } & {
  onSnapshotChanged?: (listener: (snapshot: AppSnapshot) => void) => () => void;
  onMenuCommand?: (listener: (command: MenuCommand) => void) => () => void;
};
