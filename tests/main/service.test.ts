import './_mocks';

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { chmod, copyFile, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { failure, RequestError } from '@mcp-gateway/core/errors';
import * as processModule from '@mcp-gateway/core/process';
import type { UpdateRuntime } from '@mcp-gateway/main/app-updater';
import { QuitCoordinator } from '@mcp-gateway/main/lifecycle';
import { AppService, type LoginManager } from '@mcp-gateway/main/service';
import { MAX_CONFIG_BYTES } from '@mcp-gateway/shared/config-document';
import { CATALOG_LOCALES, type LanguagePreference, languageState } from '@mcp-gateway/shared/i18n';
import type {
  AppearancePreference,
  GatewayConfig,
  GatewayController,
  GatewayOperation,
  GatewaySnapshot,
  KeyMigration,
  LoginStatus,
  LogPage,
  LogQuery,
  QuitStatus,
  ServerCheckResult,
  UpdateStatus,
} from '@mcp-gateway/shared/types';
import { deferred, flushMicrotasks, registerTempDirLifecycle } from '../helpers/core';
import { emitSdkStatus, makeUpdateInfo, resetSdkState, sdkState } from './_mocks';

const availInfo = (version = '0.10.0', hash = 'def5678') =>
  makeUpdateInfo({ version, hash, updateAvailable: true });
const readyInfo = (version = '0.10.0', hash = 'def5678') =>
  makeUpdateInfo({ version, hash, updateAvailable: true, updateReady: true });

const { AppUpdater, resolveUpdateSupport, verifyDownloadedUpdate, verifyStagedAppBundleSignature } =
  await import('@mcp-gateway/main/app-updater');

const VALID_REVISION = 'a'.repeat(64);
const OTHER_REVISION = 'b'.repeat(64);
const GATEWAY_TOKEN = 'g'.repeat(40);
const SERVER_TOKEN = 's'.repeat(40);
const VALID_SHA256 = 'f'.repeat(64);
const PREFERENCE_ERROR =
  'Update preferences are invalid or unsafe. Background updates are disabled.';

const BASE_CONFIG: GatewayConfig = {
  gateway: {
    host: '127.0.0.1',
    port: 3333,
    token: GATEWAY_TOKEN,
    autoStart: false,
    launchAtLogin: false,
  },
  mcpServers: {
    alpha: {
      command: '/usr/bin/env',
      args: ['node', 'alpha.js'],
      env: { API_SECRET: 'do-not-leak' },
      token: SERVER_TOKEN,
    },
    beta: {
      command: '/usr/bin/true',
    },
  },
};

const makeConfigText = (config = BASE_CONFIG) => `${JSON.stringify(config, null, 2)}\n`;
const withLoginConfig = () => ({
  ...BASE_CONFIG,
  gateway: { ...BASE_CONFIG.gateway, launchAtLogin: true },
});
const makeUpdateStatus = (overrides: Partial<UpdateStatus> = {}): UpdateStatus => ({
  supported: true,
  automaticUpdates: true,
  installedVersion: '0.9.0',
  availableVersion: null,
  phase: 'idle',
  progressPercent: null,
  downloadedBytes: null,
  totalBytes: null,
  error: null,
  checkedAt: null,
  ...overrides,
});

const { makeTempDir } = registerTempDirLifecycle('mcp-gateway-service-test-');
const activeSpies: Array<{ mockRestore(): void }> = [];
const activeUpdaters: Array<InstanceType<typeof AppUpdater>> = [];
const trackSpy = <T extends { mockRestore(): void }>(spy: T) => {
  activeSpies.push(spy);
  return spy;
};
const trackUpdater = (u: InstanceType<typeof AppUpdater>) => {
  activeUpdaters.push(u);
  return u;
};

type HarnessOpts = Partial<{
  configPath: string;
  configFormat: 'json' | 'jsonc';
  configText: string;
  revision: string;
  activeConfig: GatewayConfig | undefined;
  configError: GatewaySnapshot['configError'];
  keyMigration: KeyMigration;
  loginStatus: LoginStatus;
  quitStatus: QuitStatus;
  updateStatus: UpdateStatus;
  whatsNew: string | null;
  keyReminderRetired: boolean;
}>;

const createServiceHarness = (options: HarnessOpts = {}) => {
  const activeConfig =
    'activeConfig' in options ? options.activeConfig : structuredClone(BASE_CONFIG);
  const mkServer = (name: string) => ({
    name,
    endpoint: `http://127.0.0.1:3333/mcp/${name}`,
    enabled: true,
    status: 'mounted' as const,
    error: null,
  });
  const state = {
    activeConfig,
    snapshot: {
      configPath: options.configPath ?? '/tmp/nonexistent-mcp-gateway/mcp.json',
      configFormat: options.configFormat ?? 'json',
      configText: options.configText ?? makeConfigText(activeConfig ?? BASE_CONFIG),
      revision: options.revision ?? VALID_REVISION,
      running: true,
      interfaces: [{ name: 'lo0', address: '127.0.0.1', netmask: '255.0.0.0', kind: 'loopback' }],
      network: 'loopback',
      keyMigration: options.keyMigration ?? { gateway: false, servers: [] },
      servers: [mkServer('alpha'), mkServer('beta')],
      configError: options.configError ?? null,
      operationalError: null,
    } as GatewaySnapshot,
    loginStatus: options.loginStatus ?? { enabled: false, supported: true, error: null },
    quitStatus: options.quitStatus ?? ({ attempt: 0, phase: 'idle', error: null } as QuitStatus),
    updateStatus: options.updateStatus ?? makeUpdateStatus(),
    whatsNew: options.whatsNew !== undefined ? options.whatsNew : '0.9.0',
    keyReminderRetired: options.keyReminderRetired ?? false,
    language: languageState('system', 'en_US', [...CATALOG_LOCALES]),
    appearance: 'system' as AppearancePreference,
    logPage: { entries: [], cursor: 0, generation: 1, gap: false, hasMore: false } as LogPage,
    testServerResult: { protocolVersion: '2025-11-25' } as ServerCheckResult,
  };

  const setSnap = (patch: Partial<GatewaySnapshot>) => {
    state.snapshot = { ...state.snapshot, ...patch };
    return state.snapshot;
  };
  const controller = {
    readLogs: mock((_query: LogQuery) => state.logPage),
    clearLogs: mock(() => ({ ...state.logPage, entries: [], cursor: 0, generation: 2 })),
    recordLocalError: mock((_error: unknown) => {}),
    snapshot: mock(() => state.snapshot),
    operation: mock(() => ({ signal: new AbortController().signal })),
    start: mock(async (_op?: GatewayOperation) => setSnap({ running: true })),
    stop: mock(async () => setSnap({ running: false })),
    testServer: mock(async (_name: string, _rev: string) => state.testServerResult),
    saveConfig: mock(async (configText: string, _rev: string, _op?: GatewayOperation) =>
      setSnap({ configText }),
    ),
    migrateKeys: mock(async (slots: KeyMigration, _rev: string, _op?: GatewayOperation) => {
      const prev = state.snapshot.keyMigration;
      return setSnap({
        keyMigration: {
          gateway: slots.gateway ? false : prev.gateway,
          servers: prev.servers.filter((s) => !slots.servers.includes(s)),
        },
      });
    }),
    activeConfig: mock(() => state.activeConfig),
    close: mock(async () => {}),
  } satisfies GatewayController;

  const login = {
    status: mock(() => state.loginStatus),
    setEnabled: mock((enabled: boolean) => {
      state.loginStatus = { ...state.loginStatus, enabled, error: null };
      return state.loginStatus;
    }),
  } satisfies LoginManager;

  const desktop = {
    quitStatus: mock(() => state.quitStatus),
    openExternal: mock((_url: string) => true),
    showItemInFolder: mock((_path: string) => {}),
    openPath: mock((_path: string) => true),
    confirmDiscard: mock(async () => true),
    confirmDeleteServer: mock(async (_name: string) => true),
    whatsNew: mock(() => state.whatsNew),
    dismissWhatsNew: mock(async () => {
      state.whatsNew = null;
    }),
    keyReminderRetired: mock(() => state.keyReminderRetired),
    retireKeyReminder: mock(async () => {
      state.keyReminderRetired = true;
    }),
    language: mock(() => state.language),
    setLanguage: mock(async (preference: LanguagePreference) => {
      state.language = languageState(preference, state.language.system, state.language.available);
    }),
    appearance: mock(() => state.appearance),
    setAppearance: mock(async (preference: AppearancePreference) => {
      state.appearance = preference;
    }),
  };

  const setUpdate = (patch: Partial<UpdateStatus>) => {
    state.updateStatus = { ...state.updateStatus, ...patch };
    return state.updateStatus;
  };
  const updates = {
    status: mock(() => state.updateStatus),
    check: mock(async () => setUpdate({ phase: 'available', availableVersion: '0.10.0' })),
    download: mock(async () => setUpdate({ phase: 'downloading' })),
    installUpdate: mock(async () => setUpdate({ phase: 'ready', availableVersion: '0.10.0' })),
    setAutomatic: mock(async (enabled: boolean) => setUpdate({ automaticUpdates: enabled })),
    restart: mock(async (): Promise<QuitStatus> => ({ attempt: 1, phase: 'pending', error: null })),
    start: mock(async () => state.updateStatus),
    stop: mock(() => {}),
    subscribe: mock(() => () => {}),
  } satisfies UpdateRuntime;

  const copyText = mock((_text: string) => {});
  const service = new AppService(controller, login, copyText, desktop, updates);
  return { service, state, controller, login, desktop, updates, copyText };
};

const makeQuitCoordinator = (cleanup: () => Promise<void> = async () => {}) => {
  const failures: Array<{ error: unknown; kind: 'quit' | 'update' }> = [];
  const coordinator = new QuitCoordinator(
    cleanup,
    () => {},
    (error, kind) => failures.push({ error, kind }),
  );
  return { coordinator, failures };
};

const mockFetchWith = (
  impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
) => trackSpy(spyOn(globalThis, 'fetch').mockImplementation(impl as typeof fetch));

beforeEach(() => {
  resetSdkState();
});

afterEach(async () => {
  while (activeUpdaters.length > 0) activeUpdaters.pop()?.stop();
  while (activeSpies.length > 0) activeSpies.pop()?.mockRestore();
});

describe('AppService — RPC parameter validation & error sanitization', () => {
  test('rejects invalid payloads, rejects parameters on parameterless handlers, accepts null on parameterless handlers, preserves GatewayError, and sanitizes unexpected errors', async () => {
    const { service, controller } = createServiceHarness();
    const h = service.handlers;
    const huge = 'x'.repeat(MAX_CONFIG_BYTES + 1);
    // Multi-byte UTF-8: fewer characters than MAX_CONFIG_BYTES, but > MAX_CONFIG_BYTES bytes.
    const multiByteHuge = '€'.repeat(Math.floor(MAX_CONFIG_BYTES / 3) + 1);
    expect(multiByteHuge.length).toBeLessThan(MAX_CONFIG_BYTES);
    expect(Buffer.byteLength(multiByteHuge, 'utf8')).toBeGreaterThan(MAX_CONFIG_BYTES);
    const rev = VALID_REVISION;
    const tooManyServers = Array.from({ length: 65 }, (_, i) => `srv_${i}`);

    for (const invoke of [
      () => h.readLogs('bad'),
      () => h.readLogs({ after: -1 }),
      () => h.readLogs({ after: 1.5 }),
      () => h.readLogs({ after: Number.NaN }),
      () => h.readLogs({ after: Number.MAX_SAFE_INTEGER + 1 }),
      () => h.readLogs({ after: Number.POSITIVE_INFINITY }),
      () => h.readLogs({ after: 0, extra: 1 }),
      () => h.testServer({ name: 'alpha' }),
      () => h.testServer({ name: 'alpha', expectedRevision: 'bad' }),
      () => h.testServer({ name: 'a/b', expectedRevision: rev }),
      () => h.saveConfig({ expectedRevision: rev }),
      () => h.saveConfig({ text: '{}', expectedRevision: 'short' }),
      () => h.saveConfig({ text: huge, expectedRevision: rev }),
      () => h.saveConfig({ text: multiByteHuge, expectedRevision: rev }),
      () => h.migrateKeys({ gateway: false, servers: [], expectedRevision: rev }),
      () => h.migrateKeys({ gateway: true, servers: [], expectedRevision: '12' }),
      () => h.migrateKeys({ gateway: false, servers: ['a', 'a'], expectedRevision: rev }),
      () => h.migrateKeys({ gateway: false, servers: ['a b'], expectedRevision: rev }),
      () => h.migrateKeys({ gateway: false, servers: tooManyServers, expectedRevision: rev }),
      () => h.validateConfig({ text: 42 }),
      () => h.validateConfig({ text: huge }),
      () => h.validateConfig({ text: multiByteHuge }),
      () => h.confirmDeleteServer({ name: '' }),
      () => h.copyEndpoint({ name: null }),
      () => h.copyClientConfig({ name: 'alpha', redact: 'yes' }),
      () => h.copyClientConfig({ name: '../x', redact: true }),
      () => h.openSocialLink({ target: 'evil' }),
      () => h.updatesSetAutomatic({ automatic: 'true' }),
      () => h.setLanguage({ preference: 123 }),
      () => h.setLanguage({ preference: 'ja_JP' }),
      () => h.setAppearance({ preference: 123 }),
      () => h.setAppearance({ preference: 'sepia' }),
    ]) {
      const result = await invoke();
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error?.code).toBe('InvalidRequest');
    }

    const extra = { unexpected: true };
    const noParamResults = await Promise.all([
      h.clearLogs(extra),
      h.snapshot(extra),
      h.start(extra),
      h.stop(extra),
      h.dismissKeyReminder(extra),
      h.confirmDiscard(extra),
      h.revealConfig(extra),
      h.openConfigInEditor(extra),
      h.dismissWhatsNew(extra),
      h.updatesCheck(extra),
      h.updatesInstall(extra),
      h.updatesRestart(extra),
    ]);
    for (const result of noParamResults) {
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'InvalidRequest', message: 'This operation does not accept parameters.' },
      });
    }
    expect(controller.recordLocalError).not.toHaveBeenCalled();

    // Parameterless handlers accept explicit null (JSON-RPC empty params convention).
    expect((await h.snapshot(null)).ok).toBe(true);
    expect((await h.clearLogs(null)).ok).toBe(true);
    expect((await h.start(null)).ok).toBe(true);
    expect((await h.stop(null)).ok).toBe(true);
    expect((await h.confirmDiscard(null)).ok).toBe(true);
    expect((await h.dismissWhatsNew(null)).ok).toBe(true);
    expect((await h.dismissKeyReminder(null)).ok).toBe(true);
    expect((await h.updatesCheck(null)).ok).toBe(true);
    expect((await h.updatesInstall(null)).ok).toBe(true);
    expect((await h.updatesRestart(null)).ok).toBe(true);

    const gwError = failure('ConfigLocked', 'Configuration is locked by another process.');
    controller.start.mockImplementationOnce(async () => {
      throw gwError;
    });
    expect(await h.start()).toEqual({
      ok: false,
      error: {
        code: 'ConfigLocked',
        message: 'Configuration is locked by another process.',
        occurrenceId: gwError.occurrenceId,
      },
    });
    expect(controller.recordLocalError).not.toHaveBeenCalled();

    const rawError = new Error('SQLITE_BUSY: sensitive secret=abc123');
    controller.start.mockImplementationOnce(async () => {
      throw rawError;
    });
    const res = await h.start();
    expect(!res.ok && res.error).toMatchObject({
      code: 'OperationFailed',
      message: 'The application operation failed. Open Logs for details.',
    });
    if (!res.ok) {
      expect(res.error.occurrenceId).toMatch(/^request-\d+$/);
      expect(res.error.message).not.toContain('abc123');
    }
    expect(controller.recordLocalError.mock.calls).toEqual([[rawError]]);
  });
});

describe('AppService — assertIdle guards, gateway control, logs, and lifecycle RPCs', () => {
  test('rejects guarded mutation handlers when quit phase is not idle or update phase is restarting, and caches loginStatus during quit', async () => {
    const { service, state, controller, desktop, login } = createServiceHarness({
      loginStatus: { enabled: true, supported: true, error: null },
    });
    const h = service.handlers;

    for (const [quitPhase, updatePhase] of [
      ['pending', 'idle'],
      ['idle', 'restarting'],
    ] as const) {
      state.quitStatus = { attempt: 1, phase: quitPhase, error: null };
      state.updateStatus = makeUpdateStatus({ phase: updatePhase });

      const guardedResults = await Promise.all([
        h.testServer({ name: 'alpha', expectedRevision: VALID_REVISION }),
        h.saveConfig({ text: '{}', expectedRevision: VALID_REVISION }),
        h.migrateKeys({ gateway: true, servers: [], expectedRevision: VALID_REVISION }),
        h.validateConfig({ text: '{}' }),
        h.openSocialLink({ target: 'docs' }),
        h.revealConfig(),
        h.openConfigInEditor(),
        h.setLanguage({ preference: 'fr_FR' }),
        h.setAppearance({ preference: 'light' }),
      ]);

      for (const result of guardedResults) {
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe('InvalidRequest');
          expect(result.error.message).toContain('Quit cleanup has started.');
        }
      }
    }

    expect(controller.saveConfig).not.toHaveBeenCalled();
    expect(controller.migrateKeys).not.toHaveBeenCalled();
    expect(controller.testServer).not.toHaveBeenCalled();
    expect(desktop.openExternal).not.toHaveBeenCalled();
    expect(desktop.setLanguage).not.toHaveBeenCalled();
    expect(desktop.setAppearance).not.toHaveBeenCalled();

    const beforeCalls = login.status.mock.calls.length;
    state.quitStatus = { attempt: 1, phase: 'pending', error: null };
    state.loginStatus = { enabled: false, supported: false, error: 'released' };
    const snap = await h.snapshot();
    expect(snap.ok && snap.value.login).toEqual({ enabled: true, supported: true, error: null });
    expect(login.status.mock.calls.length).toBe(beforeCalls);
  });

  test('delegates all gateway, log, server, desktop, and update RPCs, enforces serial execution ordering, computes keyReminder accurately, and does not block stop/validateConfig behind saveConfig', async () => {
    // Server-only keyReminder: true when not retired.
    const serverOnlyReminder = createServiceHarness({
      keyMigration: { gateway: false, servers: ['alpha'] },
      keyReminderRetired: false,
    });
    expect(serverOnlyReminder.service.currentSnapshot().keyReminder).toBe(true);

    // keyReminderRetired: true forces keyReminder: false even when gateway + servers have unmigrated keys.
    const retiredReminder = createServiceHarness({
      keyMigration: { gateway: true, servers: ['alpha'] },
      keyReminderRetired: true,
    });
    expect(retiredReminder.service.currentSnapshot().keyReminder).toBe(false);

    const { service, state, controller, desktop, updates } = createServiceHarness({
      keyMigration: { gateway: true, servers: [] },
      keyReminderRetired: false,
    });
    const h = service.handlers;

    expect(service.currentSnapshot()).toMatchObject({
      keyReminder: true,
      whatsNew: '0.9.0',
      language: { locale: 'en_US' },
    });

    const rpcSnap = await h.snapshot();
    expect(rpcSnap.ok && rpcSnap.value.gateway.revision).toBe(VALID_REVISION);
    expect((await h.start()).ok).toBe(true);
    expect(controller.start.mock.calls[0]?.[0]?.signal).toBeInstanceOf(AbortSignal);
    const stopRes = await h.stop();
    expect(stopRes.ok && stopRes.value.gateway.running).toBe(false);

    const page = { entries: [], cursor: 1, generation: 1, gap: false, hasMore: false };
    state.logPage = page;
    expect(await h.readLogs({ after: 0 })).toEqual({ ok: true, value: page });
    expect(controller.readLogs.mock.calls).toEqual([[{ after: 0 }]]);
    expect((await h.clearLogs()).ok).toBe(true);

    expect(await h.testServer({ name: 'alpha', expectedRevision: VALID_REVISION })).toEqual({
      ok: true,
      value: { protocolVersion: '2025-11-25' },
    });
    const staleTestRes = await h.testServer({ name: 'alpha', expectedRevision: OTHER_REVISION });
    expect(!staleTestRes.ok && staleTestRes.error.code).toBe('StaleRevision');

    desktop.confirmDiscard.mockResolvedValueOnce(false);
    expect(await h.confirmDiscard()).toEqual({ ok: true, value: false });
    expect(await h.confirmDeleteServer({ name: 'alpha' })).toEqual({ ok: true, value: true });
    expect(desktop.confirmDeleteServer.mock.calls).toEqual([['alpha']]);
    expect(await h.dismissWhatsNew()).toEqual({ ok: true, value: null });
    expect(service.currentSnapshot().whatsNew).toBeNull();

    const fr = await h.setLanguage({ preference: 'fr_FR' });
    expect(fr.ok && fr.value.language).toMatchObject({ preference: 'fr_FR', locale: 'fr_FR' });
    const light = await h.setAppearance({ preference: 'light' });
    expect(light.ok && light.value.appearance).toBe('light');
    const dark = await h.setAppearance({ preference: 'dark' });
    expect(dark.ok && dark.value.appearance).toBe('dark');
    const sys = await h.setLanguage({ preference: 'system' });
    expect(sys.ok && sys.value.language).toMatchObject({ preference: 'system', locale: 'en_US' });

    // Serial execution ordering: queued operations run strictly in FIFO order,
    // while unqueued lifecycle operations (stop, validateConfig) do not wait.
    const order: string[] = [];
    const gate = deferred();
    controller.saveConfig.mockImplementationOnce(async () => {
      order.push('save:start');
      await gate.promise;
      order.push('save:end');
      return controller.snapshot();
    });
    controller.start.mockImplementationOnce(async () => {
      order.push('start:run');
      return controller.snapshot();
    });

    const pendingSave = h.saveConfig({ text: makeConfigText(), expectedRevision: VALID_REVISION });
    const queuedStart = h.start();

    expect((await h.stop()).ok).toBe(true);
    expect(await h.validateConfig({ text: makeConfigText() })).toEqual({
      ok: true,
      value: { issue: null },
    });
    const invalid = await h.validateConfig({ text: '{ not valid json' });
    expect(invalid.ok && invalid.value.issue).not.toBeNull();

    await flushMicrotasks();
    expect(order).toEqual(['save:start']);

    gate.resolve();
    expect((await pendingSave).ok).toBe(true);
    expect((await queuedStart).ok).toBe(true);
    expect(order).toEqual(['save:start', 'save:end', 'start:run']);

    expect((await h.updatesCheck()).ok).toBe(true);
    expect((await h.updatesInstall()).ok).toBe(true);
    expect((await h.updatesSetAutomatic({ automatic: false })).ok).toBe(true);
    expect(updates.setAutomatic.mock.calls).toEqual([[false]]);
    const pendingQuit = { attempt: 1, phase: 'pending', error: null } as const;
    expect(await h.updatesRestart()).toEqual({
      ok: true,
      value: { requested: true, status: pendingQuit },
    });
  });
});

describe('AppService — saveConfig, launchAtLogin, keychain migration, and file actions', () => {
  const saveCfg = (service: AppService, config = BASE_CONFIG) =>
    service.handlers.saveConfig({ text: makeConfigText(config), expectedRevision: VALID_REVISION });

  test('syncs launchAtLogin on enable and disable, surfaces login warning without rolling back config, retries on needsLoginRetry, and skips on failed/quitting/unchanged/unsupported saves', async () => {
    const { service, state, controller, login } = createServiceHarness({
      loginStatus: { enabled: false, supported: true, error: null },
    });
    const nextConfig = withLoginConfig();
    controller.saveConfig.mockImplementationOnce(async (configText) => {
      state.activeConfig = nextConfig;
      state.snapshot = { ...state.snapshot, configText };
      return state.snapshot;
    });
    login.setEnabled.mockImplementationOnce(() => {
      state.loginStatus = {
        enabled: false,
        supported: true,
        error: 'Login item registration requires approval.',
      };
      return state.loginStatus;
    });

    const result = await saveCfg(service, nextConfig);
    expect(login.setEnabled.mock.calls).toEqual([[true]]);
    expect(result.ok && result.value.login.error).toBe(
      'Login item registration requires approval.',
    );
    expect(result.ok && result.value.gateway.configText).toContain('"launchAtLogin": true');

    // Disabling launchAtLogin (true -> false) calls login.setEnabled(false).
    const disableHarness = createServiceHarness({
      activeConfig: nextConfig,
      loginStatus: { enabled: true, supported: true, error: null },
    });
    disableHarness.controller.saveConfig.mockImplementationOnce(async (configText) => {
      disableHarness.state.activeConfig = structuredClone(BASE_CONFIG);
      disableHarness.state.snapshot = { ...disableHarness.state.snapshot, configText };
      return disableHarness.state.snapshot;
    });
    const disabledRes = await saveCfg(disableHarness.service, BASE_CONFIG);
    expect(disableHarness.login.setEnabled.mock.calls).toEqual([[false]]);
    expect(disabledRes.ok && disabledRes.value.login.enabled).toBe(false);

    const retryHarness = createServiceHarness({
      activeConfig: nextConfig,
      loginStatus: { enabled: false, supported: true, error: 'Previous attempt failed' },
    });
    const retried = await saveCfg(retryHarness.service, nextConfig);
    expect(retryHarness.login.setEnabled.mock.calls).toEqual([[true]]);
    expect(retried.ok && retried.value.login).toEqual({
      enabled: true,
      supported: true,
      error: null,
    });

    const skip = createServiceHarness();
    skip.controller.saveConfig.mockImplementationOnce(async () => {
      throw failure('StaleRevision', 'Revision changed.');
    });
    expect((await saveCfg(skip.service)).ok).toBe(false);
    expect(skip.login.setEnabled).not.toHaveBeenCalled();

    skip.controller.saveConfig.mockImplementationOnce(async (configText) => {
      skip.state.activeConfig = nextConfig;
      skip.state.quitStatus = { attempt: 1, phase: 'pending', error: null };
      skip.state.snapshot = { ...skip.state.snapshot, configText };
      return skip.state.snapshot;
    });
    expect((await saveCfg(skip.service, nextConfig)).ok).toBe(true);
    expect(skip.login.setEnabled).not.toHaveBeenCalled();

    const unsup = createServiceHarness({
      loginStatus: { enabled: false, supported: false, error: null },
    });
    await saveCfg(unsup.service);
    expect(unsup.login.setEnabled).not.toHaveBeenCalled();
    unsup.controller.saveConfig.mockImplementationOnce(async (configText) => {
      unsup.state.activeConfig = nextConfig;
      unsup.state.snapshot = { ...unsup.state.snapshot, configText };
      return unsup.state.snapshot;
    });
    await saveCfg(unsup.service, nextConfig);
    expect(unsup.login.setEnabled.mock.calls).toEqual([[true]]);

    // Unsupported build where launchAtLogin was ALREADY true does not call setEnabled again.
    unsup.login.setEnabled.mockClear();
    await saveCfg(unsup.service, nextConfig);
    expect(unsup.login.setEnabled).not.toHaveBeenCalled();
  });

  test('migrateKeys, dismissKeyReminder, copyEndpoint, copyClientConfig, openSocialLink, revealConfig, and openConfigInEditor enforce security and redaction', async () => {
    const { service, state, controller, desktop, copyText } = createServiceHarness({
      keyMigration: { gateway: true, servers: ['alpha'] },
      keyReminderRetired: false,
    });
    const h = service.handlers;
    const migrateArgs = { gateway: true, servers: ['alpha'], expectedRevision: VALID_REVISION };
    const res = await h.migrateKeys(migrateArgs);
    expect(desktop.retireKeyReminder).toHaveBeenCalledTimes(1);
    expect(controller.migrateKeys.mock.calls[0]?.[0]).toEqual({
      gateway: true,
      servers: ['alpha'],
    });
    expect(res.ok && res.value).toMatchObject({
      keyReminder: false,
      gateway: { keyMigration: { gateway: false, servers: [] } },
    });

    // Server-only migration (gateway: false, servers: ['alpha']).
    const serverOnlyMigrate = createServiceHarness({
      keyMigration: { gateway: true, servers: ['alpha'] },
    });
    const srvMigRes = await serverOnlyMigrate.service.handlers.migrateKeys({
      gateway: false,
      servers: ['alpha'],
      expectedRevision: VALID_REVISION,
    });
    expect(srvMigRes.ok).toBe(true);
    expect(serverOnlyMigrate.controller.migrateKeys.mock.calls[0]?.[0]).toEqual({
      gateway: false,
      servers: ['alpha'],
    });

    const errHarness = createServiceHarness({ keyMigration: { gateway: true, servers: [] } });
    const retireErr = new Error('disk full');
    errHarness.desktop.retireKeyReminder.mockImplementationOnce(async () => {
      throw retireErr;
    });
    const gwMigrate = { gateway: true, servers: [], expectedRevision: VALID_REVISION };
    expect((await errHarness.service.handlers.migrateKeys(gwMigrate)).ok).toBe(true);
    expect(errHarness.controller.recordLocalError.mock.calls).toEqual([[retireErr]]);

    const dismissHarness = createServiceHarness({
      keyMigration: { gateway: true, servers: [] },
      keyReminderRetired: false,
    });
    expect(dismissHarness.service.currentSnapshot().keyReminder).toBe(true);
    const dismissed = await dismissHarness.service.handlers.dismissKeyReminder();
    expect(dismissed.ok && dismissed.value.keyReminder).toBe(false);

    const expectedClient = (name: string, token: string) => ({
      mcpServers: {
        [name]: {
          url: `http://127.0.0.1:3333/mcp/${name}`,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    });

    expect((await h.copyEndpoint({ name: 'alpha' })).ok).toBe(true);
    expect(copyText.mock.calls).toEqual([['http://127.0.0.1:3333/mcp/alpha']]);
    expect((await h.copyEndpoint({ name: 'nonexistent' })).ok).toBe(false);

    copyText.mockClear();
    expect((await h.copyClientConfig({ name: 'alpha', redact: true })).ok).toBe(true);
    const call0 = copyText.mock.calls[0]?.[0] ?? '';
    expect(JSON.parse(call0)).toEqual(expectedClient('alpha', '[REDACTED]'));
    expect(call0).not.toContain('do-not-leak');
    expect(call0).not.toContain(SERVER_TOKEN);

    expect((await h.copyClientConfig({ name: 'alpha', redact: false })).ok).toBe(true);
    const call1 = copyText.mock.calls[1]?.[0] ?? '';
    expect(JSON.parse(call1)).toEqual(expectedClient('alpha', SERVER_TOKEN));

    expect((await h.copyClientConfig({ name: 'beta' })).ok).toBe(true);
    const call2 = copyText.mock.calls[2]?.[0] ?? '';
    expect(JSON.parse(call2)).toEqual(expectedClient('beta', GATEWAY_TOKEN));

    // Valid SAFE_NAME not present in config.mcpServers (even if present in snapshot.servers).
    state.snapshot = {
      ...state.snapshot,
      servers: [
        ...state.snapshot.servers,
        {
          name: 'ghost',
          endpoint: 'http://127.0.0.1:3333/mcp/ghost',
          enabled: true,
          status: 'mounted',
          error: null,
        },
      ],
    };
    const ghostRes = await h.copyClientConfig({ name: 'ghost' });
    expect(!ghostRes.ok && ghostRes.error).toMatchObject({
      code: 'InvalidRequest',
      message: 'Select a configured server.',
    });

    state.snapshot = {
      ...state.snapshot,
      configError: { code: 'InvalidConfig', message: 'broken', occurrenceId: 'issue-1' },
    };
    expect((await h.copyClientConfig({ name: 'alpha' })).ok).toBe(false);
    state.snapshot = { ...state.snapshot, configError: null };
    state.activeConfig = undefined;
    expect((await h.copyClientConfig({ name: 'alpha' })).ok).toBe(false);

    const dir = await makeTempDir();
    const configPath = join(dir, 'mcp.json');
    const linkFile = join(dir, 'link.json');
    state.snapshot = { ...state.snapshot, configPath };

    for (const target of ['docs', 'github', 'x'] as const) {
      expect((await h.openSocialLink({ target })).ok).toBe(true);
    }
    expect(desktop.openExternal.mock.calls.map((c) => c[0])).toEqual([
      'https://github.com/zaherg/mcp-gateway/blob/main/docs/README.md',
      'https://github.com/zaherg/mcp-gateway',
      'https://x.com/zaherg',
    ]);
    desktop.openExternal.mockReturnValueOnce(false);
    expect((await h.openSocialLink({ target: 'github' })).ok).toBe(false);

    // openConfigInEditor when config file does not exist (ENOENT) fails with OperationFailed.
    const missingEditorRes = await h.openConfigInEditor();
    expect(!missingEditorRes.ok && missingEditorRes.error.code).toBe('OperationFailed');
    expect(controller.recordLocalError).toHaveBeenCalled();
    controller.recordLocalError.mockClear();

    expect((await h.revealConfig()).ok).toBe(true);
    expect(desktop.openPath.mock.calls).toEqual([[dirname(configPath)]]);
    expect(desktop.showItemInFolder).not.toHaveBeenCalled();

    desktop.openPath.mockReturnValueOnce(false);
    expect((await h.revealConfig()).ok).toBe(false);

    await writeFile(configPath, '{}', 'utf8');
    await symlink(configPath, linkFile);
    expect((await h.revealConfig()).ok).toBe(true);
    expect(desktop.showItemInFolder.mock.calls).toEqual([[configPath]]);

    // revealConfig non-ENOENT error (ENOTDIR: parent component is a regular file) propagates and is sanitized.
    state.snapshot = { ...state.snapshot, configPath: join(configPath, 'child.json') };
    const enotdirRes = await h.revealConfig();
    expect(!enotdirRes.ok && enotdirRes.error.code).toBe('OperationFailed');
    expect(controller.recordLocalError).toHaveBeenCalledTimes(1);

    state.snapshot = { ...state.snapshot, configPath };
    desktop.openPath.mockClear();
    expect((await h.openConfigInEditor()).ok).toBe(true);
    expect(desktop.openPath.mock.calls).toEqual([[configPath]]);

    desktop.openPath.mockReturnValueOnce(false);
    expect((await h.openConfigInEditor()).ok).toBe(false);

    state.snapshot = { ...state.snapshot, configPath: linkFile };
    const symlinkRes = await h.openConfigInEditor();
    expect(!symlinkRes.ok && symlinkRes.error).toMatchObject({
      code: 'UnsafeFile',
      message: 'Symlinked configuration files are refused.',
    });

    state.snapshot = { ...state.snapshot, configPath: dir };
    const dirRes = await h.openConfigInEditor();
    expect(!dirRes.ok && dirRes.error.code).toBe('UnsafeFile');
  });
});

describe('app-updater — support resolution & verification helpers', () => {
  test('resolveUpdateSupport, verifyStagedAppBundleSignature, and verifyDownloadedUpdate enforce channel, signature, integrity manifest, and symlink/corruption guards', async () => {
    expect(await resolveUpdateSupport()).toEqual({ supported: true, installedVersion: '0.9.0' });
    sdkState.localInfo = { ...sdkState.localInfo, channel: 'dev' };
    expect(await resolveUpdateSupport()).toEqual({ supported: false, installedVersion: '0.9.0' });
    sdkState.localInfo = { ...sdkState.localInfo, channel: 'stable', version: '0.9.0-rc.1' };
    expect(await resolveUpdateSupport()).toEqual({ supported: false, installedVersion: null });
    sdkState.localInfo = { ...sdkState.localInfo, version: '0.9.0', baseUrl: '' };
    expect(await resolveUpdateSupport()).toEqual({ supported: false, installedVersion: '0.9.0' });
    sdkState.localInfo = { ...sdkState.localInfo, baseUrl: 'https://updates.example.com///' };

    const dir = await makeTempDir('mcp-gateway-codesign-');
    const stagedApp = join(dir, 'Staged.app');
    const installedApp = join(dir, 'Installed.app');
    const installedNonApp = join(dir, 'NotAnApp');
    const installedMissing = join(dir, 'Missing.app');
    const installedSymlink = join(dir, 'SymlinkInstalled.app');
    await mkdir(stagedApp);
    await mkdir(installedApp);
    await mkdir(installedNonApp);
    await symlink(installedApp, installedSymlink);

    const runSpy = trackSpy(spyOn(processModule, 'runCommand'));
    const validInstalledDisplay = 'Identifier=com.zaherg.mcp-gateway\nTeamIdentifier=TEAM123456\n';
    const expectedRequirement =
      '=anchor apple generic and identifier "com.zaherg.mcp-gateway" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "TEAM123456"';
    runSpy.mockImplementation(async (_cmd, args) => ({
      stdout: '',
      stderr: args.includes('--verify') ? 'valid on disk' : validInstalledDisplay,
      exitCode: 0,
    }));
    await expect(verifyStagedAppBundleSignature(stagedApp, installedApp)).resolves.toBeUndefined();
    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(runSpy).toHaveBeenNthCalledWith(1, '/usr/bin/codesign', [
      '-dv',
      '--verbose=4',
      '--',
      installedApp,
    ]);
    expect(runSpy).toHaveBeenNthCalledWith(2, '/usr/bin/codesign', [
      '--verify',
      '--deep',
      '--strict',
      '--verbose=2',
      '-R',
      expectedRequirement,
      '--',
      stagedApp,
    ]);

    // Non-.app installedAppPath, missing ENOENT installedAppPath, and symlinked installedAppPath fail closed.
    for (const badInstalledPath of [installedNonApp, installedMissing, installedSymlink]) {
      runSpy.mockClear();
      await expect(verifyStagedAppBundleSignature(stagedApp, badInstalledPath)).rejects.toThrow(
        'Could not inspect installed app signing identity.',
      );
      expect(runSpy).not.toHaveBeenCalled();
    }

    // Failing installed codesign -dv, missing/ad-hoc TeamIdentifier, duplicate lines, or identifier mismatch fail closed.
    for (const badInstalled of [
      { exitCode: 1, stderr: validInstalledDisplay },
      { exitCode: 0, stderr: 'Identifier=com.zaherg.mcp-gateway\nTeamIdentifier=not set\n' },
      { exitCode: 0, stderr: 'Identifier=com.zaherg.mcp-gateway\nTeamIdentifier=BAD\n' },
      {
        exitCode: 0,
        stderr:
          'Identifier=com.zaherg.mcp-gateway\nTeamIdentifier=TEAM123456\nTeamIdentifier=TEAM123456\n',
      },
      { exitCode: 0, stderr: 'TeamIdentifier=TEAM123456\n' },
      { exitCode: 0, stderr: 'Identifier=bad "quote"\nTeamIdentifier=TEAM123456\n' },
    ]) {
      runSpy.mockClear();
      runSpy.mockResolvedValueOnce({ stdout: '', ...badInstalled });
      await expect(verifyStagedAppBundleSignature(stagedApp, installedApp)).rejects.toThrow(
        'Could not inspect installed app signing identity.',
      );
      expect(runSpy).toHaveBeenCalledTimes(1);
    }

    // Mismatched expectedIdentifier fails closed before verifying stagedApp.
    runSpy.mockClear();
    runSpy.mockResolvedValueOnce({ stdout: '', stderr: validInstalledDisplay, exitCode: 0 });
    await expect(
      verifyStagedAppBundleSignature(stagedApp, installedApp, 'com.other.app'),
    ).rejects.toThrow('Could not inspect installed app signing identity.');
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Symlinked or missing stagedAppPath fails closed.
    const symlinkStagedDirect = join(dir, 'SymlinkDirect.app');
    await symlink(stagedApp, symlinkStagedDirect);
    for (const badStaged of [symlinkStagedDirect, join(dir, 'MissingStaged.app')]) {
      runSpy.mockClear();
      runSpy.mockResolvedValueOnce({ stdout: '', stderr: validInstalledDisplay, exitCode: 0 });
      await expect(verifyStagedAppBundleSignature(badStaged, installedApp)).rejects.toThrow(
        'Staged update failed codesign integrity verification.',
      );
      expect(runSpy).toHaveBeenCalledTimes(1);
    }

    // codesign --verify -R failure (ad-hoc signature, wrong team, wrong identifier, tampered files) rejects.
    runSpy.mockImplementation(async (_cmd, args) => ({
      stdout: '',
      stderr: args.includes('--verify')
        ? 'test-requirement: code failed to satisfy'
        : validInstalledDisplay,
      exitCode: args.includes('--verify') ? 1 : 0,
    }));
    await expect(verifyStagedAppBundleSignature(stagedApp, installedApp)).rejects.toThrow(
      'Staged update failed codesign integrity verification.',
    );

    const selfExtraction = join(dir, 'self-extraction');
    await mkdir(selfExtraction, { recursive: true });
    const preparedPath = join(selfExtraction, '.electrobun-prepared-update.json');
    sdkState.appDataFolder = dir;

    const validManifest = {
      schemaVersion: 1,
      identifier: 'com.zaherg.mcp-gateway',
      channel: 'stable',
      version: '0.10.0',
      hash: 'def5678',
      artifact: { tarSha256: VALID_SHA256, tarSize: 1024 },
    };

    const writeSealedVersion = async (
      bundlePath: string,
      override: Record<string, unknown> = {},
    ) => {
      const resources = join(bundlePath, 'Contents', 'Resources');
      await mkdir(resources, { recursive: true });
      await writeFile(
        join(resources, 'version.json'),
        JSON.stringify({
          identifier: 'com.zaherg.mcp-gateway',
          channel: 'stable',
          version: '0.10.0',
          hash: 'def5678',
          ...override,
        }),
        'utf8',
      );
    };

    const stagingContainer = join(dir, 'Installed.app.prepared-def5678');
    const nestedStagedApp = join(stagingContainer, 'Installed.app');
    await mkdir(nestedStagedApp, { recursive: true });
    await writeSealedVersion(nestedStagedApp);
    const validPrepared = {
      schema_version: 2,
      version: '0.10.0',
      hash: 'def5678',
      staging_path: stagingContainer,
    };
    await writeFile(preparedPath, JSON.stringify(validPrepared), 'utf8');

    const fetchSpy = mockFetchWith(async () => new Response(JSON.stringify(validManifest)));
    runSpy.mockImplementation(async (_cmd, args) => ({
      stdout: '',
      stderr: args.includes('--verify') ? 'valid on disk' : validInstalledDisplay,
      exitCode: 0,
    }));
    runSpy.mockClear();

    // Trailing slashes in baseUrl are normalized and nested v2 staged bundle passes end-to-end.
    const expectedUpdate = { version: '0.10.0', hash: 'def5678' };
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).resolves.toBeUndefined();
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'https://updates.example.com/stable-macos-arm64-update-v2.json',
    );
    expect(runSpy).toHaveBeenCalledWith('/usr/bin/codesign', [
      '--verify',
      '--deep',
      '--strict',
      '--verbose=2',
      '-R',
      expectedRequirement,
      '--',
      nestedStagedApp,
    ]);

    // Bounded HTTPS 302 redirects (e.g. GitHub Releases) are followed cleanly.
    fetchSpy.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://objects.githubusercontent.example/v2.json' },
      }),
    );
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(validManifest), { status: 200 }));
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).resolves.toBeUndefined();

    // Unsafe redirects (HTTP downgrade, embedded credentials, >5 hops) fail closed.
    fetchSpy.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'http://downgrade.example/v2.json' },
      }),
    );
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'Update integrity manifest URL is not allowed.',
    );

    fetchSpy.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://user:pass@updates.example.com/v2.json' },
      }),
    );
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'Update integrity manifest URL is not allowed.',
    );

    for (let i = 0; i < 6; i++) {
      fetchSpy.mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: `https://updates.example.com/hop-${i}.json` },
        }),
      );
    }
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'Update integrity manifest redirect failed.',
    );

    // Fetch network error, HTTP 404, and oversized manifests fail closed.
    fetchSpy.mockRejectedValueOnce(new Error('network down'));
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'network down',
    );

    fetchSpy.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'Update integrity manifest check failed (HTTP 404).',
    );

    fetchSpy.mockResolvedValueOnce(
      new Response('x'.repeat(64 * 1024 + 1), {
        status: 200,
        headers: { 'content-length': String(64 * 1024 + 1) },
      }),
    );
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'Update integrity manifest exceeds size limit.',
    );

    // Staging container with 2 .app bundles, 0 bundles, symlinked nested .app, or symlinked container is rejected.
    await mkdir(join(stagingContainer, 'Two.app'), { recursive: true });
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'Staged update failed codesign integrity verification.',
    );

    // Empty staging container with matching expected hash is rejected.
    const emptyStagingContainer = join(dir, 'Installed.app.prepared-empty12');
    await mkdir(emptyStagingContainer);
    const emptyManifest = { ...validManifest, hash: 'empty12' };
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(emptyManifest)));
    await writeFile(
      preparedPath,
      JSON.stringify({ ...validPrepared, hash: 'empty12', staging_path: emptyStagingContainer }),
      'utf8',
    );
    await expect(
      verifyDownloadedUpdate({ version: '0.10.0', hash: 'empty12' }, installedApp),
    ).rejects.toThrow('Staged update failed codesign integrity verification.');

    const symlinkNestedContainer = join(dir, 'Installed.app.prepared-symnest');
    await mkdir(symlinkNestedContainer);
    await symlink(stagedApp, join(symlinkNestedContainer, 'Installed.app'));
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...validManifest, hash: 'symnest' })),
    );
    await writeFile(
      preparedPath,
      JSON.stringify({ ...validPrepared, hash: 'symnest', staging_path: symlinkNestedContainer }),
      'utf8',
    );
    await expect(
      verifyDownloadedUpdate({ version: '0.10.0', hash: 'symnest' }, installedApp),
    ).rejects.toThrow('Staged update failed codesign integrity verification.');

    const symlinkStagingContainer = join(dir, 'Installed.app.prepared-symdir1');
    await symlink(stagedApp, symlinkStagingContainer);
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...validManifest, hash: 'symdir1' })),
    );
    await writeFile(
      preparedPath,
      JSON.stringify({ ...validPrepared, hash: 'symdir1', staging_path: symlinkStagingContainer }),
      'utf8',
    );
    await expect(
      verifyDownloadedUpdate({ version: '0.10.0', hash: 'symdir1' }, installedApp),
    ).rejects.toThrow('Staged update failed codesign integrity verification.');

    // Schema v1 prepared record, mismatched version/hash/staging_path, corrupted JSON, missing file, rejecting appDataFolder, and symlinked preparedPath all fail closed.
    for (const badPrepared of [
      { schema_version: 1, version: '0.10.0', hash: 'def5678', retained_tar_path: '/tmp/x.tar' },
      { ...validPrepared, version: '0.9.9' },
      { ...validPrepared, hash: 'other99' },
      { ...validPrepared, staging_path: stagedApp },
    ]) {
      await writeFile(preparedPath, JSON.stringify(badPrepared), 'utf8');
      await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
        'Staged update record is missing or invalid.',
      );
    }

    await writeFile(preparedPath, '{corrupted-json', 'utf8');
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow();

    const emptyDataDir = await makeTempDir('mcp-gateway-updater-empty-');
    sdkState.appDataFolder = emptyDataDir;
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'Staged update record is missing or invalid.',
    );

    sdkState.appDataFolderImpl = async () => {
      throw new Error('no appDataFolder');
    };
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'no appDataFolder',
    );
    sdkState.appDataFolderImpl = null;

    const realPrepared = join(dir, 'real-prepared.json');
    await writeFile(realPrepared, JSON.stringify(validPrepared), 'utf8');
    const symlinkDir = await makeTempDir('mcp-gateway-updater-symlink-');
    await mkdir(join(symlinkDir, 'self-extraction'), { recursive: true });
    await symlink(
      realPrepared,
      join(symlinkDir, 'self-extraction', '.electrobun-prepared-update.json'),
    );
    sdkState.appDataFolder = symlinkDir;
    await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
      'Staged update record is missing or invalid.',
    );

    // Sealed staged bundle version.json mismatch and downgrade fail closed.
    const metaContainer = join(dir, 'Installed.app.prepared-meta123');
    const metaBundle = join(metaContainer, 'Installed.app');
    await mkdir(metaBundle, { recursive: true });
    sdkState.appDataFolder = dir;
    await writeFile(
      preparedPath,
      JSON.stringify({ ...validPrepared, hash: 'meta123', staging_path: metaContainer }),
      'utf8',
    );
    for (const badSealed of [
      { identifier: 'com.other.app', hash: 'meta123' },
      { channel: 'dev', hash: 'meta123' },
      { version: '0.8.0', hash: 'meta123' },
      { hash: 'wronghash' },
    ]) {
      await writeSealedVersion(metaBundle, badSealed);
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ ...validManifest, hash: 'meta123' })),
      );
      await expect(
        verifyDownloadedUpdate({ version: '0.10.0', hash: 'meta123' }, installedApp),
      ).rejects.toThrow('Staged update bundle metadata does not match the expected update.');
    }

    sdkState.appDataFolder = '';
    for (const [body, status, msg] of [
      ['fail', 503, 'Update integrity manifest check failed (HTTP 503).'],
      ['{bad json', 200, 'Update integrity manifest contains invalid JSON.'],
      ['[]', 200, 'Update integrity manifest must be an object.'],
    ] as const) {
      fetchSpy.mockResolvedValueOnce(new Response(body, { status }));
      await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(msg);
    }

    for (const badManifest of [
      { ...validManifest, schemaVersion: 2 },
      { ...validManifest, identifier: 'com.other.app' },
      { ...validManifest, channel: 'dev' },
      { ...validManifest, version: '0.9.9' },
      { ...validManifest, hash: 'wronghash' },
      { ...validManifest, artifact: null },
      { ...validManifest, artifact: { tarSha256: 'not-hex', tarSize: 1024 } },
      { ...validManifest, artifact: { tarSha256: VALID_SHA256, tarSize: 0 } },
      { ...validManifest, artifact: { tarSha256: VALID_SHA256, tarSize: -1 } },
      { ...validManifest, artifact: { tarSha256: VALID_SHA256, tarSize: 1.5 } },
      { ...validManifest, artifact: { tarSha256: VALID_SHA256, tarSize: 512 * 1024 * 1024 + 1 } },
    ]) {
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(badManifest), { status: 200 }));
      await expect(verifyDownloadedUpdate(expectedUpdate, installedApp)).rejects.toThrow(
        'Downloaded update failed integrity manifest verification.',
      );
    }

    // SAFE_HASH failure when expected.hash is omitted.
    for (const badHash of ['BAD_UPPER', '', 'a'.repeat(14)]) {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ ...validManifest, hash: badHash }), { status: 200 }),
      );
      await expect(verifyDownloadedUpdate({ version: '0.10.0' }, installedApp)).rejects.toThrow(
        'Downloaded update failed integrity manifest verification.',
      );
    }
  });

  test('rejects an ad-hoc signed bundle with newline-injected TeamIdentifier using real codesign', async () => {
    const dir = await makeTempDir('mcp-gateway-adhoc-');
    const installedApp = join(dir, 'Installed.app');
    const evilApp = join(dir, 'Evil.app');
    await mkdir(installedApp);
    await mkdir(join(evilApp, 'Contents', 'MacOS'), { recursive: true });
    await copyFile('/bin/echo', join(evilApp, 'Contents', 'MacOS', 'evil'));
    await writeFile(
      join(evilApp, 'Contents', 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>evil</string><key>CFBundleIdentifier</key><string>com.zaherg.mcp-gateway</string></dict></plist>',
      'utf8',
    );
    const sign = await processModule.runCommand('/usr/bin/codesign', [
      '-f',
      '-s',
      '-',
      '--identifier',
      'com.zaherg.mcp-gateway\nTeamIdentifier=TEAM123456',
      '--',
      evilApp,
    ]);
    expect(sign.exitCode).toBe(0);

    const realRunCommand = processModule.runCommand;
    const runSpy = trackSpy(spyOn(processModule, 'runCommand'));
    runSpy.mockImplementation((cmd, args) => {
      if (args.includes(installedApp))
        return Promise.resolve({
          stdout: '',
          stderr: 'Identifier=com.zaherg.mcp-gateway\nTeamIdentifier=TEAM123456\n',
          exitCode: 0,
        });
      return realRunCommand(cmd, args);
    });

    await expect(
      verifyStagedAppBundleSignature(evilApp, installedApp, 'com.zaherg.mcp-gateway'),
    ).rejects.toThrow('Staged update failed codesign integrity verification.');
  });
});

describe('AppUpdater', () => {
  const stageValidUpdate = async (version = '0.10.0', hash = 'def5678') => {
    const stageRoot = await makeTempDir('mcp-gateway-staged-');
    const installedApp = join(stageRoot, 'Installed.app');
    const stagingContainer = `${installedApp}.prepared-${hash}`;
    const nestedResources = join(stagingContainer, 'Installed.app', 'Contents', 'Resources');
    await mkdir(installedApp, { recursive: true });
    await mkdir(nestedResources, { recursive: true });
    await writeFile(
      join(nestedResources, 'version.json'),
      JSON.stringify({
        identifier: sdkState.localInfo.identifier,
        channel: 'stable',
        version,
        hash,
      }),
      'utf8',
    );
    await mkdir(join(stageRoot, 'self-extraction'), { recursive: true });
    await writeFile(
      join(stageRoot, 'self-extraction', '.electrobun-prepared-update.json'),
      JSON.stringify({
        schema_version: 2,
        version,
        hash,
        staging_path: stagingContainer,
      }),
      'utf8',
    );
    sdkState.appDataFolder = stageRoot;
    trackSpy(spyOn(processModule, 'runCommand')).mockImplementation(async (_cmd, args) => ({
      stdout: '',
      stderr: args.includes('--verify')
        ? 'valid on disk'
        : `Identifier=${sdkState.localInfo.identifier}\nTeamIdentifier=TEAM123456\n`,
      exitCode: 0,
    }));
    const manifest = {
      schemaVersion: 1,
      identifier: sdkState.localInfo.identifier,
      channel: 'stable',
      version,
      hash,
      artifact: { tarSha256: VALID_SHA256, tarSize: 1024 },
    };
    mockFetchWith(async () => new Response(JSON.stringify(manifest)));
    return installedApp;
  };

  const createTestUpdater = async (
    opts: Partial<{
      dir: string;
      supported: boolean;
      installedVersion: string | null;
      installedAppPath: string;
      preferenceRaw: string;
      preferenceMode: number;
      automaticUpdates: boolean;
      cleanup: () => Promise<void>;
      quit: QuitCoordinator;
    }> = {},
  ) => {
    const dir = opts.dir ?? (await makeTempDir('mcp-gateway-updater-'));
    const prefPath = join(dir, 'updates.json');
    const raw =
      opts.preferenceRaw ??
      (opts.automaticUpdates !== undefined
        ? JSON.stringify({ schema_version: 1, automaticUpdates: opts.automaticUpdates })
        : undefined);
    if (raw !== undefined) {
      await writeFile(prefPath, raw, { mode: 0o600 });
      await chmod(prefPath, opts.preferenceMode ?? 0o600);
    }
    const { coordinator, failures } = makeQuitCoordinator(opts.cleanup);
    const quit = opts.quit ?? coordinator;
    const installedVersion = opts.installedVersion !== undefined ? opts.installedVersion : '0.9.0';
    const cfg = {
      dataDirectory: dir,
      supported: opts.supported ?? true,
      installedVersion,
      installedAppPath: opts.installedAppPath,
      quit,
    };
    return {
      dir,
      prefPath,
      updater: trackUpdater(new AppUpdater(cfg)),
      coordinator: quit,
      failures,
    };
  };

  test('manages updates.json preferences (including non-boolean, missing key, and 0o644), start() idempotency, subscribe unsubscribe, unsupported builds, and stop() shutdown lifecycle', async () => {
    const { dir, updater: first } = await createTestUpdater();
    expect(await first.start()).toMatchObject({ automaticUpdates: true, phase: 'idle' });
    // Calling start() a second time is idempotent and does not re-register onStatusChange.
    const listenerCountBefore = sdkState.onStatusChangeCalls.length;
    expect(await first.start()).toMatchObject({ automaticUpdates: true, phase: 'idle' });
    expect(sdkState.onStatusChangeCalls.length).toBe(listenerCountBefore);
    first.stop();
    // Calling start() after stop() is a no-op.
    const listenerCountAfterStop = sdkState.onStatusChangeCalls.length;
    expect(await first.start()).toMatchObject({ automaticUpdates: true, phase: 'idle' });
    expect(sdkState.onStatusChangeCalls.length).toBe(listenerCountAfterStop);

    const { updater: second } = await createTestUpdater({ dir, automaticUpdates: false });
    expect(await second.start()).toMatchObject({ automaticUpdates: false, phase: 'idle' });
    second.stop();

    // Invalid preference variants: extra key, non-boolean automaticUpdates, missing automaticUpdates, 0o644 permissions.
    for (const prefCase of [
      { preferenceRaw: JSON.stringify({ schema_version: 1, automaticUpdates: 'true' }) },
      { preferenceRaw: JSON.stringify({ schema_version: 1 }) },
      {
        preferenceRaw: JSON.stringify({ schema_version: 1, automaticUpdates: true }),
        preferenceMode: 0o644,
      },
    ]) {
      const invalid = await createTestUpdater(prefCase);
      expect(await invalid.updater.start()).toMatchObject({
        automaticUpdates: false,
        phase: 'error',
        error: PREFERENCE_ERROR,
      });
      invalid.updater.stop();
    }

    const setTimeoutSpy = trackSpy(spyOn(globalThis, 'setTimeout'));
    const badRaw = JSON.stringify({ schema_version: 1, automaticUpdates: true, extra: true });
    const bad = await createTestUpdater({ preferenceRaw: badRaw });
    expect(await bad.updater.start()).toMatchObject({
      automaticUpdates: false,
      phase: 'error',
      error: PREFERENCE_ERROR,
    });
    expect(setTimeoutSpy).not.toHaveBeenCalled();

    expect(await bad.updater.setAutomatic(true)).toMatchObject({
      automaticUpdates: true,
      phase: 'idle',
      error: null,
    });
    expect((await stat(bad.prefPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(bad.prefPath, 'utf8'))).toEqual({
      schema_version: 1,
      automaticUpdates: true,
    });

    const clearTimeoutSpy = trackSpy(spyOn(globalThis, 'clearTimeout'));
    await chmod(bad.dir, 0o500);
    await expect(bad.updater.setAutomatic(false)).rejects.toThrow();
    expect(bad.updater.status().automaticUpdates).toBe(true);
    expect(clearTimeoutSpy).not.toHaveBeenCalled();

    await chmod(bad.dir, 0o700);
    expect((await bad.updater.setAutomatic(false)).automaticUpdates).toBe(false);
    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect((await stat(bad.prefPath)).mode & 0o777).toBe(0o600);
    bad.updater.stop();

    const fetchSpy = mockFetchWith(async () => {
      throw new Error('network should not be called');
    });
    const { updater: unsup } = await createTestUpdater({
      supported: false,
      installedVersion: null,
    });
    expect(await unsup.start()).toMatchObject({
      supported: false,
      automaticUpdates: false,
      phase: 'idle',
    });
    expect(sdkState.onStatusChangeCalls.at(-1)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    for (const action of [
      () => unsup.check(),
      () => unsup.download(),
      () => unsup.installUpdate(),
      () => unsup.setAutomatic(true),
      () => unsup.restart(),
    ]) {
      await expect(action()).rejects.toBeInstanceOf(RequestError);
      await expect(action()).rejects.toThrow('Updates are unavailable in this build.');
    }

    // subscribe() unsubscribe stops further notifications.
    const { updater } = await createTestUpdater({ automaticUpdates: false });
    const seen: UpdateStatus[] = [];
    const unsubscribe = updater.subscribe((status) => seen.push(status));
    await updater.start();
    const countAfterStart = seen.length;
    expect(countAfterStart).toBeGreaterThan(0);
    unsubscribe();
    emitSdkStatus('checking');
    expect(seen.length).toBe(countAfterStart);

    updater.stop();
    expect(sdkState.onStatusChangeCalls.at(-1)).toBeNull();
    const shutdownMsg = 'Update work is unavailable after shutdown has started.';
    await expect(updater.check()).rejects.toThrow(shutdownMsg);
    await expect(updater.setAutomatic(false)).rejects.toThrow(shutdownMsg);
  });

  test('check(), applySdkStatus(), extractDownloadProgress(), and eligible() cover all phase transitions, guards, clamping, and fallback paths', async () => {
    const { updater } = await createTestUpdater({ automaticUpdates: false });
    await updater.start();

    const phases: string[] = [];
    updater.subscribe((s) => phases.push(s.phase));

    sdkState.checkForUpdateImpl = async () => makeUpdateInfo({ version: '0.9.0', hash: 'abc1234' });
    const upToDate = await updater.check();
    expect(upToDate).toMatchObject({ phase: 'idle', availableVersion: null });
    expect(upToDate.checkedAt).not.toBeNull();
    expect(phases).toEqual(['checking', 'idle']);

    // info.error non-empty from checkForUpdate transitions to error.
    sdkState.checkForUpdateImpl = async () =>
      makeUpdateInfo({ version: '0.9.0', error: 'Feed returned 500' });
    expect(await updater.check()).toMatchObject({
      phase: 'error',
      availableVersion: null,
      error: 'Feed returned 500',
    });

    const ineligibleError = {
      phase: 'error',
      availableVersion: null,
      error: 'The offered update version is not eligible.',
    };
    sdkState.checkForUpdateImpl = async () => availInfo('0.8.9', 'old1234');
    expect(await updater.check()).toMatchObject(ineligibleError);

    // Bun.semver.order throwing is caught by eligible() and treated as ineligible.
    const semverSpy = trackSpy(
      spyOn(Bun.semver, 'order').mockImplementationOnce(() => {
        throw new Error('semver boom');
      }),
    );
    sdkState.checkForUpdateImpl = async () => availInfo('0.10.0');
    expect(await updater.check()).toMatchObject(ineligibleError);
    semverSpy.mockRestore();

    phases.length = 0;
    sdkState.checkForUpdateImpl = async () => availInfo('0.10.0');
    expect(await updater.check()).toMatchObject({ phase: 'available', availableVersion: '0.10.0' });
    expect(phases).toEqual(['checking', 'available']);

    sdkState.checkForUpdateImpl = async () => {
      throw new Error(
        'Failed https://admin:topsecret@updates.example.com/feed?token=leak123 Authorization: Bearer tok_secret',
      );
    };
    const errored = await updater.check();
    expect(errored.phase).toBe('error');
    for (const secret of ['topsecret', 'leak123', 'tok_secret']) {
      expect(errored.error).not.toContain(secret);
    }
    for (const marker of ['://[REDACTED]@', 'token=[REDACTED]', 'Bearer [REDACTED]']) {
      expect(errored.error).toContain(marker);
    }

    // applySdkStatus: checking, idle, applying, download-complete (eligible & ineligible), progress clamping & fallback.
    emitSdkStatus('checking');
    expect(updater.status().phase).toBe('checking');
    await expect(updater.download()).rejects.toThrow('An update check is already in progress.');

    emitSdkStatus('idle');
    expect(updater.status().phase).toBe('idle');

    emitSdkStatus('applying');
    expect(updater.status().phase).toBe('restarting');
    await expect(updater.check()).rejects.toThrow('An update restart is already in progress.');
    await expect(updater.download()).rejects.toThrow('An update restart is already in progress.');

    // Progress clamping (<0, >100, NaN, Infinity), totalBytes <= 0 ignored, fallback to Updater.updateInfo(), preserving previous fields.
    sdkState.updateInfo = {
      ...availInfo('0.10.0'),
      ...({ bytesDownloaded: 250, totalBytes: 1000, progress: -15 } as Record<string, unknown>),
    };
    emitSdkStatus('downloading', {
      details: { progress: Number.NaN, totalBytes: 0 },
    });
    expect(updater.status()).toMatchObject({
      phase: 'downloading',
      downloadedBytes: 250,
      totalBytes: 1000,
      progressPercent: 0,
    });

    // Overflow progress > 100 clamps to 100.
    sdkState.updateInfo = availInfo('0.10.0');
    emitSdkStatus('download-progress', { details: { progress: 150 } });
    expect(updater.status()).toMatchObject({
      phase: 'downloading',
      progressPercent: 100,
      downloadedBytes: 250,
      totalBytes: 1000,
    });

    // Infinity progress ignored; preserves previous progress & byte fields when details omit them.
    emitSdkStatus('download-progress', {
      details: { progress: Number.POSITIVE_INFINITY, totalBytes: -5 },
    });
    expect(updater.status()).toMatchObject({
      phase: 'downloading',
      downloadedBytes: 250,
      totalBytes: 1000,
      progressPercent: 25,
    });

    // Security-critical: live download-complete (publish=true) must NOT prematurely mark phase='ready'.
    sdkState.updateInfo = readyInfo('0.10.0');
    emitSdkStatus('download-complete');
    expect(updater.status().phase).toBe('downloading');

    // Live download-complete with ineligible version transitions to error.
    sdkState.updateInfo = readyInfo('0.8.0');
    emitSdkStatus('download-complete');
    expect(updater.status()).toMatchObject({
      phase: 'error',
      error: 'The offered update version is not eligible.',
    });

    sdkState.updateInfo = availInfo('0.9.1');
    emitSdkStatus('update-available');
    expect(updater.status()).toMatchObject({ phase: 'available', availableVersion: '0.9.1' });

    for (const badVersion of ['0.9.0-beta.1', '0.8.9']) {
      sdkState.updateInfo = { ...sdkState.updateInfo, version: badVersion };
      emitSdkStatus('update-available');
      expect(updater.status()).toMatchObject(ineligibleError);
    }

    emitSdkStatus('no-update');
    expect(updater.status()).toMatchObject({ phase: 'idle', availableVersion: null, error: null });

    emitSdkStatus('error', {
      message: 'Failed https://user:secret123@updates.example.com/feed?token=abc999',
    });
    expect(updater.status().phase).toBe('error');
    expect(updater.status().error).not.toContain('secret123');
    expect(updater.status().error).not.toContain('abc999');
    expect(updater.status().error).toContain('://[REDACTED]@');
    updater.stop();

    // stop() mid-check (resolve and reject) must not publish or overwrite state.
    const checkGate = deferred<ReturnType<typeof makeUpdateInfo>>();
    sdkState.checkForUpdateImpl = () => checkGate.promise;
    const { updater: stopMidCheck } = await createTestUpdater({ automaticUpdates: false });
    await stopMidCheck.start();
    const pendingCheck = stopMidCheck.check();
    stopMidCheck.stop();
    checkGate.resolve(availInfo('0.10.0'));
    expect((await pendingCheck).phase).toBe('checking');

    const checkRejectGate = deferred<ReturnType<typeof makeUpdateInfo>>();
    sdkState.checkForUpdateImpl = () => checkRejectGate.promise;
    const { updater: stopMidCheckErr } = await createTestUpdater({ automaticUpdates: false });
    await stopMidCheckErr.start();
    const pendingCheckErr = stopMidCheckErr.check();
    stopMidCheckErr.stop();
    checkRejectGate.reject(new Error('network abort'));
    expect((await pendingCheckErr).phase).toBe('checking');

    const installedApp091 = await stageValidUpdate('0.9.1');
    let downloadCalls = 0;
    sdkState.checkForUpdateImpl = async () => availInfo('0.9.1');
    sdkState.downloadUpdateImpl = async () => {
      downloadCalls++;
      sdkState.updateInfo = readyInfo('0.9.1');
    };
    const { updater: autoUpdater } = await createTestUpdater({
      automaticUpdates: true,
      installedAppPath: installedApp091,
    });
    await autoUpdater.start();
    await autoUpdater.check();
    await flushMicrotasks();
    expect(downloadCalls).toBe(1);
    expect(autoUpdater.status()).toMatchObject({ phase: 'ready', availableVersion: '0.9.1' });

    // check() early-returns without calling Updater.checkForUpdate() when phase === 'ready'.
    let extraCheckCalls = 0;
    sdkState.checkForUpdateImpl = async () => {
      extraCheckCalls++;
      return availInfo('0.9.2');
    };
    expect((await autoUpdater.check()).phase).toBe('ready');
    expect(extraCheckCalls).toBe(0);
    // download() early-returns without calling downloadUpdate when phase === 'ready'.
    expect((await autoUpdater.download()).phase).toBe('ready');
    expect(downloadCalls).toBe(1);
  });

  test('download(), performDownload(), installUpdate(), restart(), and seedFromSdk() cover verification failures, cleanup failures, stop mid-download, and statusHistory seeding', async () => {
    const installedApp010 = await stageValidUpdate('0.10.0');
    const { updater } = await createTestUpdater({
      automaticUpdates: false,
      installedAppPath: installedApp010,
    });
    await updater.start();
    await expect(updater.download()).rejects.toThrow(
      'No eligible update is available to download.',
    );

    sdkState.checkForUpdateImpl = async () => availInfo('0.10.0');
    await updater.check();

    const gate = deferred();
    const snapshots: UpdateStatus[] = [];
    updater.subscribe((s) => snapshots.push(s));

    let checkWhileDownloadingCalls = 0;
    sdkState.checkForUpdateImpl = async () => {
      checkWhileDownloadingCalls++;
      return availInfo('0.10.0');
    };
    sdkState.downloadUpdateImpl = async () => {
      emitSdkStatus('download-progress', { details: { bytesDownloaded: 500, totalBytes: 1000 } });
      await gate.promise;
      sdkState.updateInfo = readyInfo('0.10.0');
    };

    expect((await updater.download()).phase).toBe('downloading');
    expect(updater.status()).toMatchObject({ progressPercent: 50, downloadedBytes: 500 });
    expect((await updater.download()).phase).toBe('downloading');
    // check() early-returns without calling Updater.checkForUpdate() when phase === 'downloading'.
    expect((await updater.check()).phase).toBe('downloading');
    expect(checkWhileDownloadingCalls).toBe(0);

    gate.resolve();
    await flushMicrotasks();

    const ready010 = { phase: 'ready', availableVersion: '0.10.0', progressPercent: 100 };
    expect(updater.status()).toMatchObject(ready010);
    expect(snapshots.some((s) => s.phase === 'downloading' && s.progressPercent === 50)).toBe(true);
    expect(snapshots.some((s) => s.phase === 'ready' && s.progressPercent === 100)).toBe(true);
    updater.stop();

    // performDownload edge cases: incomplete with info.error, incomplete fallback, throw while running, throw after stop, stop after downloadUpdate, stop during verifyDownloadedUpdate.
    const runDownloadCase = async (
      downloadImpl: () => Promise<void>,
      afterLaunch?: (u: InstanceType<typeof AppUpdater>) => Promise<void> | void,
    ) => {
      sdkState.updateInfo = makeUpdateInfo();
      sdkState.statusHistory = [];
      sdkState.checkForUpdateImpl = async () => availInfo('0.10.0');
      sdkState.downloadUpdateImpl = downloadImpl;
      const { updater: u } = await createTestUpdater({ automaticUpdates: false });
      await u.start();
      await u.check();
      await u.download();
      if (afterLaunch) await afterLaunch(u);
      await flushMicrotasks();
      return u;
    };

    const errWithMsg = await runDownloadCase(async () => {
      sdkState.updateInfo = makeUpdateInfo({ version: '0.10.0', error: 'checksum mismatch' });
    });
    expect(errWithMsg.status()).toMatchObject({ phase: 'error', error: 'checksum mismatch' });

    const errFallback = await runDownloadCase(async () => {
      sdkState.updateInfo = makeUpdateInfo({ version: '0.10.0', updateReady: false });
    });
    expect(errFallback.status()).toMatchObject({
      phase: 'error',
      error: 'The update download did not complete.',
    });

    const errThrown = await runDownloadCase(async () => {
      throw new Error('disk full during download');
    });
    expect(errThrown.status()).toMatchObject({
      phase: 'error',
      error: 'disk full during download',
    });

    const throwAfterStopGate = deferred();
    const stoppedThrow = await runDownloadCase(
      () => throwAfterStopGate.promise,
      (u) => {
        u.stop();
        throwAfterStopGate.reject(new Error('late failure'));
      },
    );
    expect(stoppedThrow.status().phase).toBe('downloading');

    const stopAfterDlGate = deferred();
    const stoppedAfterDl = await runDownloadCase(
      async () => {
        await stopAfterDlGate.promise;
        sdkState.updateInfo = readyInfo('0.10.0');
      },
      (u) => {
        u.stop();
        stopAfterDlGate.resolve();
      },
    );
    expect(stoppedAfterDl.status().phase).toBe('downloading');

    // stop() while verifyDownloadedUpdate is in flight.
    const verifyGate = deferred<Response>();
    mockFetchWith(() => verifyGate.promise);
    const stoppedDuringVerify = await runDownloadCase(
      async () => {
        sdkState.updateInfo = readyInfo('0.10.0');
      },
      async (u) => {
        await flushMicrotasks();
        u.stop();
        verifyGate.resolve(new Response('not found', { status: 404 }));
      },
    );
    expect(stoppedDuringVerify.status().phase).toBe('downloading');

    // installUpdate() auto-restarting after download, skipping restart on stop() mid-download, and failing if restart() rejects.
    await stageValidUpdate('0.10.0');
    const launchEntry = { status: 'launching-new-version' as const, message: 'ok', timestamp: 0 };
    let autoInstallApplyCalls = 0;
    sdkState.checkForUpdateImpl = async () => availInfo('0.10.0');
    sdkState.downloadUpdateImpl = async () => {
      sdkState.updateInfo = readyInfo('0.10.0');
    };
    sdkState.applyUpdateImpl = async () => {
      autoInstallApplyCalls++;
      sdkState.statusHistory.push(launchEntry);
    };
    sdkState.updateInfo = makeUpdateInfo();
    sdkState.statusHistory = [];
    const autoInstalledApp = await stageValidUpdate('0.10.0');
    const { updater: autoInstall } = await createTestUpdater({
      automaticUpdates: false,
      installedAppPath: autoInstalledApp,
    });
    await autoInstall.start();
    await autoInstall.check();
    await autoInstall.installUpdate();
    await flushMicrotasks();
    expect(autoInstallApplyCalls).toBe(1);
    expect(autoInstall.status().phase).toBe('restarting');
    autoInstall.stop();

    // installUpdate() skips restart when stopped mid-download.
    const skipRestartGate = deferred();
    let skippedApplyCalls = 0;
    sdkState.downloadUpdateImpl = async () => {
      await skipRestartGate.promise;
      sdkState.updateInfo = readyInfo('0.10.0');
    };
    sdkState.applyUpdateImpl = async () => {
      skippedApplyCalls++;
    };
    sdkState.updateInfo = makeUpdateInfo();
    sdkState.statusHistory = [];
    const { updater: stopMidInstall } = await createTestUpdater({ automaticUpdates: false });
    await stopMidInstall.start();
    await stopMidInstall.check();
    await stopMidInstall.installUpdate();
    stopMidInstall.stop();
    skipRestartGate.resolve();
    await flushMicrotasks();
    expect(skippedApplyCalls).toBe(0);

    // installUpdate() catches restart() rejection after download and transitions to error.
    sdkState.downloadUpdateImpl = async () => {
      sdkState.updateInfo = readyInfo('0.10.0');
    };
    sdkState.updateInfo = makeUpdateInfo();
    sdkState.statusHistory = [];
    const { updater: installRestartFail } = await createTestUpdater({
      automaticUpdates: false,
      installedAppPath: autoInstalledApp,
      cleanup: async () => {
        throw new Error('cleanup exploded');
      },
    });
    await installRestartFail.start();
    await installRestartFail.check();
    await installRestartFail.installUpdate();
    await flushMicrotasks();
    expect(installRestartFail.status()).toMatchObject({
      phase: 'error',
      error:
        'Update cleanup failed. The app has not exited. Use Quit, then reopen the app to retry the update.',
    });
    installRestartFail.stop();

    // restart() edge cases: verifyDownloadedUpdate throws -> fail + RequestError; beginUpdateRestart rejects -> RequestError;
    // applyUpdate resolves without 'launching-new-version' (with failed entry message AND fallback).
    sdkState.updateInfo = makeUpdateInfo();
    let cleanupCount = 0;
    const cleanup = async () => {
      cleanupCount++;
    };
    const ok = await createTestUpdater({
      automaticUpdates: false,
      installedAppPath: autoInstalledApp,
      cleanup,
    });
    await ok.updater.start();
    await expect(ok.updater.restart()).rejects.toThrow('No verified update is ready to install.');

    sdkState.updateInfo = readyInfo('0.10.0');
    mockFetchWith(async () => new Response('server error', { status: 500 }));
    await expect(ok.updater.restart()).rejects.toThrow(
      'Update integrity manifest check failed (HTTP 500).',
    );
    expect(ok.updater.status()).toMatchObject({
      phase: 'error',
      error: 'Update integrity manifest check failed (HTTP 500).',
    });

    const restartInstalledApp = await stageValidUpdate('0.10.0');
    const { updater: cleanupFailUpdater } = await createTestUpdater({
      dir: ok.dir,
      installedAppPath: restartInstalledApp,
      cleanup: async () => {
        throw new Error('close failed');
      },
    });
    await cleanupFailUpdater.start();
    await expect(cleanupFailUpdater.restart()).rejects.toThrow(
      'Update cleanup failed. The app has not exited. Use Quit, then reopen the app to retry the update.',
    );
    cleanupFailUpdater.stop();

    // applyUpdate resolves without 'launching-new-version' — failed history entry message.
    const noLaunchWithErr = await createTestUpdater({
      dir: ok.dir,
      installedAppPath: restartInstalledApp,
    });
    await noLaunchWithErr.updater.start();
    sdkState.statusHistory = [];
    sdkState.applyUpdateImpl = async () => {
      sdkState.statusHistory.push({
        status: 'error',
        message: 'extractor exited with code 2',
        timestamp: Date.now(),
      });
    };
    const noLaunchErrStatus = await noLaunchWithErr.updater.restart();
    expect(noLaunchErrStatus.phase).toBe('failed');
    expect(noLaunchErrStatus.error).toContain('extractor exited with code 2');
    expect(noLaunchWithErr.updater.status()).toMatchObject({
      phase: 'error',
      error: 'extractor exited with code 2',
    });
    noLaunchWithErr.updater.stop();

    // applyUpdate resolves without 'launching-new-version' and without any failed entry — fallback message.
    const noLaunchFallback = await createTestUpdater({
      dir: ok.dir,
      installedAppPath: restartInstalledApp,
    });
    await noLaunchFallback.updater.start();
    sdkState.statusHistory = [];
    sdkState.applyUpdateImpl = async () => {};
    const fallbackStatus = await noLaunchFallback.updater.restart();
    expect(fallbackStatus.phase).toBe('failed');
    expect(fallbackStatus.error).toContain('The update restart reported no outcome.');
    expect(noLaunchFallback.updater.status()).toMatchObject({
      phase: 'error',
      error: 'The update restart reported no outcome.',
    });
    noLaunchFallback.updater.stop();

    const okRestart = await createTestUpdater({
      dir: ok.dir,
      automaticUpdates: false,
      installedAppPath: restartInstalledApp,
      cleanup,
    });
    await okRestart.updater.start();
    sdkState.applyUpdateImpl = async () => {
      expect(okRestart.coordinator.updateRestartActive()).toBe(true);
      sdkState.statusHistory.push(launchEntry);
    };
    const restartStatus = await okRestart.updater.restart();
    expect(cleanupCount).toBe(1);
    expect(restartStatus.phase).toBe('pending');
    expect(okRestart.coordinator.updateRestartActive()).toBe(false);
    expect(okRestart.failures).toEqual([]);
    expect(okRestart.updater.status().phase).toBe('restarting');
    okRestart.updater.stop();
    ok.updater.stop();

    const fail = await createTestUpdater({
      dir: ok.dir,
      installedAppPath: restartInstalledApp,
    });
    await fail.updater.start();
    sdkState.statusHistory = [];
    sdkState.applyUpdateImpl = async () => {
      throw new Error('helper binary missing');
    };

    const failedQuitStatus = await fail.updater.restart();
    expect(failedQuitStatus.phase).toBe('failed');
    expect(failedQuitStatus.error).toContain('Update handoff failed.');
    expect(fail.updater.status()).toMatchObject({ phase: 'error', error: 'helper binary missing' });
    expect(fail.failures[0]?.kind).toBe('update');
    fail.updater.stop();

    const { coordinator: quitCoordinator } = makeQuitCoordinator();
    quitCoordinator.armQuit();
    const { updater: blocked } = await createTestUpdater({
      dir: ok.dir,
      installedAppPath: restartInstalledApp,
      quit: quitCoordinator,
    });
    await blocked.start();
    await expect(blocked.restart()).rejects.toThrow(
      'Quit cleanup has started. Retry Quit to close the app.',
    );
    blocked.stop();

    // seedFromSdk: statusHistory terminal entry ('download-complete' & 'error'), info.error, and preserving non-idle phase with pref.error.
    sdkState.statusHistory = [
      { status: 'download-complete', message: 'done', timestamp: Date.now() },
    ];
    sdkState.updateInfo = makeUpdateInfo({ version: '0.10.0', hash: 'def5678' });
    const { updater: seededFromHistory } = await createTestUpdater({
      preferenceRaw: JSON.stringify({ schema_version: 1, automaticUpdates: 'bad' }),
    });
    expect(await seededFromHistory.start()).toMatchObject({
      phase: 'ready',
      availableVersion: '0.10.0',
      automaticUpdates: false,
      error: PREFERENCE_ERROR,
    });
    seededFromHistory.stop();

    sdkState.statusHistory = [
      { status: 'error', message: 'previous sdk failure', timestamp: Date.now() },
    ];
    sdkState.updateInfo = makeUpdateInfo({ error: 'updateInfo error override' });
    const { updater: seededError } = await createTestUpdater({ automaticUpdates: false });
    expect(await seededError.start()).toMatchObject({
      phase: 'error',
      error: 'updateInfo error override',
    });
    seededError.stop();

    sdkState.statusHistory = [];
    sdkState.updateInfo = readyInfo('0.10.0');
    let applyCalls = 0;
    sdkState.applyUpdateImpl = async () => {
      applyCalls++;
      sdkState.statusHistory.push(launchEntry);
    };
    const { updater: seededUpdater } = await createTestUpdater({
      automaticUpdates: false,
      installedAppPath: restartInstalledApp,
    });
    expect(await seededUpdater.start()).toMatchObject(ready010);
    expect((await seededUpdater.installUpdate()).phase).toBe('restarting');
    expect(applyCalls).toBe(1);
  });

  test('scheduleChecks() and scheduledCheck() honor startup delay, 24h interval, 1h error retry, and early-return guards', async () => {
    let now = 1_000_000;
    trackSpy(spyOn(Date, 'now').mockImplementation(() => now));

    const timeoutCallbacks: Array<() => void> = [];
    const intervalCallbacks: Array<() => void> = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    trackSpy(
      spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) => {
        if ((ms ?? 0) < 1_000) return originalSetTimeout(cb, ms);
        timeoutCallbacks.push(cb);
        return timeoutCallbacks.length as unknown as ReturnType<typeof setTimeout>;
      }) as typeof globalThis.setTimeout),
    );
    trackSpy(
      spyOn(globalThis, 'setInterval').mockImplementation(((cb: () => void) => {
        intervalCallbacks.push(cb);
        return intervalCallbacks.length as unknown as ReturnType<typeof setInterval>;
      }) as typeof globalThis.setInterval),
    );
    trackSpy(
      spyOn(globalThis, 'clearTimeout').mockImplementation((id) => {
        if (typeof id !== 'number') originalClearTimeout(id as Parameters<typeof clearTimeout>[0]);
      }),
    );
    trackSpy(spyOn(globalThis, 'clearInterval').mockImplementation(() => {}));

    let checkCalls = 0;
    let shouldFailCheck = false;
    sdkState.checkForUpdateImpl = async () => {
      checkCalls++;
      if (shouldFailCheck) throw new Error('temporary network error');
      return makeUpdateInfo({ version: '0.9.0' });
    };

    const scheduledInstalledApp = await stageValidUpdate('0.10.0');
    const { updater } = await createTestUpdater({
      automaticUpdates: true,
      installedAppPath: scheduledInstalledApp,
    });
    await updater.start();
    expect(timeoutCallbacks).toHaveLength(1);
    expect(intervalCallbacks).toHaveLength(1);

    // 1. Startup timer triggers scheduledCheck() -> check().
    timeoutCallbacks[0]?.();
    await flushMicrotasks();
    expect(checkCalls).toBe(1);
    expect(updater.status().phase).toBe('idle');

    // 2. Interval tick before 24h while idle does NOT trigger check().
    now += 60 * 60 * 1_000;
    intervalCallbacks[0]?.();
    await flushMicrotasks();
    expect(checkCalls).toBe(1);

    // 3. Interval tick at 24h triggers check() -> now fail it so phase becomes 'error'.
    shouldFailCheck = true;
    now += 23 * 60 * 60 * 1_000;
    intervalCallbacks[0]?.();
    await flushMicrotasks();
    expect(checkCalls).toBe(2);
    expect(updater.status().phase).toBe('error');

    // 4. Error retry fires after 1h (POLL_INTERVAL_MS), recovering to idle.
    shouldFailCheck = false;
    now += 60 * 60 * 1_000;
    intervalCallbacks[0]?.();
    await flushMicrotasks();
    expect(checkCalls).toBe(3);
    expect(updater.status().phase).toBe('idle');

    // 5. Early-return guards in scheduledCheck(): phase === 'restarting', phase === 'ready', !automaticUpdates, stopped.
    emitSdkStatus('applying');
    expect(updater.status().phase).toBe('restarting');
    now += 24 * 60 * 60 * 1_000;
    intervalCallbacks[0]?.();
    await flushMicrotasks();
    expect(checkCalls).toBe(3);

    // Trigger ready phase via performDownload, verify scheduledCheck skips.
    emitSdkStatus('idle');
    sdkState.checkForUpdateImpl = async () => availInfo('0.10.0');
    sdkState.downloadUpdateImpl = async () => {
      sdkState.updateInfo = readyInfo('0.10.0');
    };
    await updater.check();
    await flushMicrotasks();
    expect(updater.status().phase).toBe('ready');

    let readyCheckCalls = 0;
    sdkState.checkForUpdateImpl = async () => {
      readyCheckCalls++;
      return availInfo('0.10.0');
    };
    now += 24 * 60 * 60 * 1_000;
    intervalCallbacks[0]?.();
    await flushMicrotasks();
    expect(readyCheckCalls).toBe(0);

    // !automaticUpdates guard
    emitSdkStatus('idle');
    await updater.setAutomatic(false);
    now += 24 * 60 * 60 * 1_000;
    intervalCallbacks[0]?.();
    await flushMicrotasks();
    expect(readyCheckCalls).toBe(0);

    // stopped guard
    await updater.setAutomatic(true);
    const latestInterval = intervalCallbacks.at(-1);
    updater.stop();
    now += 24 * 60 * 60 * 1_000;
    latestInterval?.();
    await flushMicrotasks();
    expect(readyCheckCalls).toBe(0);
  });
});
