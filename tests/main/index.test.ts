import './_mocks';

import type { Pointer } from 'bun:ffi';
import { afterAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { PRODUCTION_IDENTIFIER, TEST_IDENTIFIER } from '@mcp-gateway/shared/identity';
import type { AppResult, AppSnapshot } from '@mcp-gateway/shared/types';
import { flushMicrotasks, registerTempDirLifecycle } from '../helpers/core';
import {
  electrobunState,
  emitApplicationMenuEvent,
  emitElectrobunEvent,
  emitSdkStatus,
  ffiMockState,
  makeUpdateInfo,
  registerFakeNativeLibrary,
  resetElectrobunState,
  resetSdkState,
  sdkState,
  unregisterFakeNativeLibrary,
  writePointerBytes,
} from './_mocks';

const { makeTempDir } = registerTempDirLifecycle('mcp-gateway-index-test-');

const REAL_BUN_SERVE = Bun.serve;
const CLEANUP_CALLBACKS: Array<() => Promise<void> | void> = [];

const requireValue = <T>(value: T | null | undefined, label: string): T => {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
};

const getFreePort = (): number => {
  const probe = REAL_BUN_SERVE({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(''),
  });
  const port = probe.port;
  probe.stop(true);
  if (!port) throw new Error('Failed to allocate a free TCP port');
  return port;
};

afterAll(async () => {
  while (CLEANUP_CALLBACKS.length > 0) {
    const fn = CLEANUP_CALLBACKS.pop();
    if (fn) await fn();
  }
  Bun.serve = REAL_BUN_SERVE;
});

const setupAppRuntime = async (options: {
  caseId: string;
  channel: 'stable' | 'dev';
  identifier?: typeof PRODUCTION_IDENTIFIER | typeof TEST_IDENTIFIER;
  devUrl?: string;
  configJson?: string;
  seenVersion?: string | null;
  preferredLanguages?: string;
  loginStatus?: number;
  backgroundArg?: boolean;
  trayReturn?: () => number;
  minSizeReturn?: () => number;
  dragCalls?: Pointer[];
  minSizeCalls?: Array<[Pointer, number, number]>;
  trayMenuStyleCalls?: number[];
  initialUpdateInfo?: ReturnType<typeof makeUpdateInfo>;
}) => {
  const rootDir = await makeTempDir(`mcp-gateway-index-${options.caseId}-`);
  const resourcesDir = join(rootDir, 'resources');
  const viewsDir = join(rootDir, 'views');
  const configBaseDir = join(rootDir, 'config-base');
  const nativeLibDir = join(resourcesDir, 'app', 'native');
  const nativeLibPath = join(nativeLibDir, 'login.dylib');
  await mkdir(nativeLibDir, { recursive: true });
  await mkdir(viewsDir, { recursive: true });
  await mkdir(configBaseDir, { recursive: true });

  const identifier = options.identifier ?? PRODUCTION_IDENTIFIER;
  await writeFile(join(resourcesDir, 'version.json'), JSON.stringify({ identifier }), 'utf8');

  const dataDir = join(
    configBaseDir,
    identifier === TEST_IDENTIFIER ? 'MCP Gateway Test' : 'MCP Gateway',
  );
  if (options.configJson !== undefined) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700);
    const cfgPath = join(dataDir, 'mcp.json');
    await writeFile(cfgPath, options.configJson, { mode: 0o600 });
    await chmod(cfgPath, 0o600);
    const seen = options.seenVersion === undefined ? '0.9.0' : options.seenVersion;
    if (seen !== null) {
      const seenPath = join(dataDir, 'seen-version.json');
      await writeFile(seenPath, JSON.stringify({ schema_version: 1, version: seen }), {
        mode: 0o600,
      });
      await chmod(seenPath, 0o600);
    }
  }

  resetElectrobunState();
  resetSdkState();

  electrobunState.buildConfig = {
    channel: options.channel,
    runtime: options.devUrl ? { developmentServerUrl: options.devUrl } : undefined,
  };
  electrobunState.resourcesFolder = resourcesDir;
  electrobunState.viewsFolder = viewsDir;
  electrobunState.configPath = configBaseDir;

  sdkState.localInfo = {
    version: '0.9.0',
    hash: 'abc1234',
    baseUrl: options.channel === 'stable' ? 'https://updates.example.com' : '',
    channel: options.channel,
    name: 'MCP Gateway',
    identifier,
  };
  if (options.initialUpdateInfo) {
    sdkState.updateInfo = options.initialUpdateInfo;
  }

  let loginStatusCode = options.loginStatus ?? 0;
  let quitSignalCode = 0;
  registerFakeNativeLibrary(nativeLibPath, {
    mcp_login_status: () => loginStatusCode,
    mcp_login_set: (v: number) => {
      loginStatusCode = v;
      return 0;
    },
    mcp_quit_signal_install: () => 0,
    mcp_quit_signal_requested: () => quitSignalCode,
    mcp_preferred_languages: (bufPtr: Pointer, bufLen: number) =>
      writePointerBytes(
        bufPtr,
        bufLen,
        Buffer.from(options.preferredLanguages ?? 'en-US\n', 'utf8'),
      ),
    mcp_tray_set_running: () => (options.trayReturn ? options.trayReturn() : 0),
    mcp_tray_style_menu: () => {
      options.trayMenuStyleCalls?.push(electrobunState.trays[0]?.menus.length ?? 0);
      return 0;
    },
    mcp_window_set_min_content_size: (winPtr: Pointer, w: number, h: number) => {
      options.minSizeCalls?.push([winPtr, w, h]);
      return options.minSizeReturn ? options.minSizeReturn() : 0;
    },
    mcp_window_start_drag: (winPtr: Pointer) => {
      options.dragCalls?.push(winPtr);
      return 0;
    },
  });

  const prevSigInt = new Set(process.listeners('SIGINT'));
  const prevSigTerm = new Set(process.listeners('SIGTERM'));
  const prevArgv = [...process.argv];
  if (options.backgroundArg && !process.argv.includes('--background')) {
    process.argv.push('--background');
  }

  const serveBeforeImport = Bun.serve;
  const bunServeCalls: Array<Record<string, unknown>> = [];
  Bun.serve = ((opts: Record<string, unknown>) => {
    bunServeCalls.push(opts);
    return REAL_BUN_SERVE(opts as unknown as Parameters<typeof Bun.serve>[0]);
  }) as unknown as typeof Bun.serve;

  try {
    await import(`../../src/main/index.ts?case=${options.caseId}`);
  } finally {
    process.argv.length = 0;
    process.argv.push(...prevArgv);
  }

  const wrappedBunServe = Bun.serve;
  Bun.serve = serveBeforeImport;

  const addedSigInt = process.listeners('SIGINT').filter((fn) => !prevSigInt.has(fn));
  const addedSigTerm = process.listeners('SIGTERM').filter((fn) => !prevSigTerm.has(fn));

  const runtimeState = electrobunState;
  const triggerCleanShutdown = async () => {
    for (const win of runtimeState.windows) {
      if (win.closeCalls === 0) win.close();
    }
    quitSignalCode = 1;
    const beforeQuitEvent = { response: undefined as { allow: boolean } | undefined };
    for (const listener of runtimeState.events.get('before-quit') ?? []) {
      listener(beforeQuitEvent);
    }
    await flushMicrotasks();
    await new Promise((r) => setTimeout(r, 20));
    for (const fn of addedSigInt) process.off('SIGINT', fn);
    for (const fn of addedSigTerm) process.off('SIGTERM', fn);
    unregisterFakeNativeLibrary(nativeLibPath);
  };

  CLEANUP_CALLBACKS.push(triggerCleanShutdown);

  return {
    rootDir,
    dataDir,
    configPath: join(dataDir, 'mcp.json'),
    tray: requireValue(runtimeState.trays[0], 'tray'),
    state: runtimeState,
    bunServeCalls,
    wrappedBunServe,
    addedSigInt,
    addedSigTerm,
    setQuitSignal: (v: number) => {
      quitSignalCode = v;
    },
    shutdown: triggerCleanShutdown,
  };
};

describe('src/main/index.ts desktop entrypoint', () => {
  test(`stable build: Bun.serve loopback wrapper, BrowserWindow security options, updateMenu, dispatch actions, \${ENV_VAR} tray toggle preservation, openWindow dedupe, and interactive quit lifecycle`, async () => {
    const envKeys = ['TEST_TRAY_GW_TOKEN', 'TEST_TRAY_SRV_SECRET'] as const;
    const prevEnv = new Map<string, string | undefined>();
    for (const key of envKeys) prevEnv.set(key, process.env[key]);
    const gwToken = 'g'.repeat(40);
    process.env.TEST_TRAY_GW_TOKEN = gwToken;
    process.env.TEST_TRAY_SRV_SECRET = 'tray-secret-value';

    const freePort = getFreePort();
    let trayIndicatorReturn = 0;
    const dragCalls: Pointer[] = [];
    const minSizeCalls: Array<[Pointer, number, number]> = [];
    const trayMenuStyleCalls: number[] = [];

    const initialConfig = JSON.stringify(
      {
        gateway: {
          host: '127.0.0.1',
          port: freePort,
          token: `\${TEST_TRAY_GW_TOKEN}`,
          autoStart: false,
          launchAtLogin: false,
        },
        mcpServers: {
          alpha: {
            command: '/usr/bin/true',
            env: { SECRET: `\${TEST_TRAY_SRV_SECRET}` },
          },
          beta: {
            command: '/usr/bin/true',
            disabled: true,
          },
        },
      },
      null,
      2,
    );

    try {
      const app = await setupAppRuntime({
        caseId: 'stable-main',
        channel: 'stable',
        devUrl: 'http://127.0.0.1:5173',
        configJson: initialConfig,
        trayReturn: () => trayIndicatorReturn,
        dragCalls,
        minSizeCalls,
        trayMenuStyleCalls,
      });

      // 1. Bun.serve loopback wrapper: defaults hostname to 127.0.0.1, preserves explicit hostname and unix.
      const defaultServer = app.wrappedBunServe({
        port: 0,
        fetch: () => new Response('ok'),
      });
      defaultServer.stop(true);
      expect(app.bunServeCalls.at(-1)?.hostname).toBe('127.0.0.1');

      const explicitServer = app.wrappedBunServe({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response('ok'),
      });
      explicitServer.stop(true);
      expect(app.bunServeCalls.at(-1)?.hostname).toBe('127.0.0.1');

      const unixPath = join(app.rootDir, 'test.sock');
      const unixServer = app.wrappedBunServe({
        unix: unixPath,
        fetch: () => new Response('ok'),
      });
      unixServer.stop(true);
      expect(app.bunServeCalls.at(-1)?.unix).toBe(unixPath);
      expect(app.bunServeCalls.at(-1)?.hostname).toBeUndefined();

      // 2. Startup opens BrowserWindow with packaged viewUrl (ignoring devUrl in stable channel) and strict security options.
      expect(app.state.windows).toHaveLength(1);
      const win = requireValue(app.state.windows[0], 'window');
      const winPtr = requireValue(win.ptr, 'window ptr');
      expect(win.options).toMatchObject({
        title: 'MCP Gateway',
        url: 'views://mainview/index.html',
        hidden: true,
        frame: { width: 1120, height: 820 },
        titleBarStyle: 'hiddenInset',
        renderer: 'native',
        allowedProtocols: { views: true, appData: false },
        navigationRules: JSON.stringify(['^*', 'views://mainview/index.html']),
      });
      expect(minSizeCalls).toEqual([[winPtr, 1120, 820]]);

      // Application menu should NOT include Developer menu in stable build, and SHOULD include Check for Updates.
      const latestAppMenu = app.state.appMenus.at(-1) as Array<{
        label: string;
        submenu?: Array<{ label?: string; action?: string; accelerator?: string }>;
      }>;
      expect(latestAppMenu.some((item) => item.label === 'Developer')).toBe(false);
      const viewSubmenu = latestAppMenu.find((item) => item.label === 'View')?.submenu ?? [];
      expect(viewSubmenu.slice(0, 4)).toEqual([
        { label: 'Overview', action: 'menu:tab:overview', accelerator: 'Cmd+1' },
        { label: 'Settings', action: 'menu:tab:settings', accelerator: 'Cmd+2' },
        { label: 'Config', action: 'menu:tab:raw-config', accelerator: 'Cmd+3' },
        { label: 'Logs', action: 'menu:tab:logs', accelerator: 'Cmd+4' },
      ]);

      // 3. openWindow() dedupe before window is revealed: 'open' & 'reopen' do not create a second window or restore hidden window.
      app.tray.emit('tray-clicked', { data: { action: 'open' } });
      emitElectrobunEvent('reopen');
      expect(app.state.windows).toHaveLength(1);
      expect(win.showCalls).toBe(0);

      // Queue a menu command while window is not yet ready; it should be delivered once snapshot settles.
      emitApplicationMenuEvent('application-menu-clicked', {
        data: { action: 'menu:tab:settings' },
      });
      const rpc = requireValue(app.state.rpcs[0], 'rpc');
      expect(rpc.sentMenuCommands).toEqual([]);

      // Unknown menu:* command and prototype-pollution actions are safely ignored.
      emitApplicationMenuEvent('application-menu-clicked', {
        data: { action: 'menu:evil:unknown' },
      });
      for (const polluted of ['__proto__', 'toString', 'constructor', 'valueOf']) {
        app.tray.emit('tray-clicked', { data: { action: polluted } });
      }
      app.tray.emit('tray-clicked', null);
      app.tray.emit('tray-clicked', { data: {} });
      expect(rpc.sentMenuCommands).toEqual([]);

      // open-devtools is blocked in stable build.
      app.tray.emit('tray-clicked', { data: { action: 'open-devtools' } });
      expect(win.devToolsCalls).toBe(0);

      // 4. Settling snapshot delivers queued pendingMenuCommand and reveals the window after 50ms.
      const snapRes = (await rpc.handlers.requests.snapshot?.()) as AppResult<AppSnapshot>;
      expect(snapRes.ok).toBe(true);
      await flushMicrotasks();
      expect(rpc.sentMenuCommands).toEqual([{ command: 'tab:settings' }]);

      // Once ready, another menu command is sent immediately.
      emitApplicationMenuEvent('application-menu-clicked', { data: { action: 'menu:server:add' } });
      expect(rpc.sentMenuCommands).toEqual([
        { command: 'tab:settings' },
        { command: 'server:add' },
      ]);

      // Wait for WindowRevealCoordinator 50ms delay to reveal window.
      await new Promise((r) => setTimeout(r, 70));
      expect(win.unminimizeCalls).toBe(1);
      expect(win.showCalls).toBe(1);
      expect(win.activateCalls).toBe(1);

      // Calling reopen/open once visible restores the existing window instead of creating another.
      emitElectrobunEvent('reopen');
      expect(app.state.windows).toHaveLength(1);
      expect(win.activateCalls).toBe(2);

      // startWindowDrag message forwards to native FFI.
      rpc.handlers.messages.startWindowDrag?.();
      expect(dragCalls).toEqual([winPtr]);

      // 5. dispatch: copy-gateway-endpoint, open-docs, open-github, reveal-config, openConfigInEditor.
      app.tray.emit('tray-clicked', { data: { action: 'copy-gateway-endpoint' } });
      expect(app.state.clipboardWrites).toEqual([`http://127.0.0.1:${freePort}`]);

      app.tray.emit('tray-clicked', { data: { action: 'open-docs' } });
      app.tray.emit('tray-clicked', { data: { action: 'open-github' } });
      app.tray.emit('tray-clicked', { data: { action: 'reveal-config' } });
      await flushMicrotasks();
      expect(app.state.openExternalCalls).toEqual([
        'https://github.com/zaherg/mcp-gateway/blob/main/docs/README.md',
        'https://github.com/zaherg/mcp-gateway',
      ]);
      expect(app.state.showItemInFolderCalls).toEqual([app.configPath]);

      // runLoggedAction error path when Utils.openExternal returns false.
      app.state.openExternalResult = false;
      app.tray.emit('tray-clicked', { data: { action: 'open-docs' } });
      await flushMicrotasks();
      app.state.openExternalResult = true;

      // Wrapped RPC handlers: openConfigInEditor, dismissKeyReminder, confirmDiscard, confirmDeleteServer, setLanguage, setAppearance.
      expect(await rpc.handlers.requests.openConfigInEditor?.()).toEqual({ ok: true, value: null });
      expect(app.state.openPathCalls).toEqual([app.configPath]);
      expect(
        (await rpc.handlers.requests.dismissKeyReminder?.()) as AppResult<AppSnapshot>,
      ).toMatchObject({ ok: true });

      app.state.messageBoxResponse = 1;
      expect(await rpc.handlers.requests.confirmDiscard?.()).toEqual({ ok: true, value: true });
      expect(await rpc.handlers.requests.confirmDeleteServer?.({ name: 'alpha' })).toEqual({
        ok: true,
        value: true,
      });
      const langRes = (await rpc.handlers.requests.setLanguage?.({
        preference: 'fr_FR',
      })) as AppResult<AppSnapshot>;
      expect(langRes.ok && langRes.value.language.locale).toBe('fr_FR');
      const appRes = (await rpc.handlers.requests.setAppearance?.({
        preference: 'dark',
      })) as AppResult<AppSnapshot>;
      expect(appRes.ok && appRes.value.appearance).toBe('dark');
      await rpc.handlers.requests.setLanguage?.({ preference: 'en_US' });

      // 6. Regression test: toggle-server:alpha preserves ${ENV_VAR} references on disk!
      app.tray.emit('tray-clicked', { data: { action: 'toggle-server:../invalid' } });
      app.tray.emit('tray-clicked', { data: { action: 'toggle-server:nonexistent' } });
      app.tray.emit('tray-clicked', { data: { action: 'toggle-server:alpha' } });
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 30));

      const savedAfterToggle = await readFile(app.configPath, 'utf8');
      expect(savedAfterToggle).toContain(`"token": "\${TEST_TRAY_GW_TOKEN}"`);
      expect(savedAfterToggle).toContain(`"SECRET": "\${TEST_TRAY_SRV_SECRET}"`);
      expect(savedAfterToggle).not.toContain(gwToken);
      expect(savedAfterToggle).not.toContain('tray-secret-value');
      expect(JSON.parse(savedAfterToggle).mcpServers.alpha.disabled).toBe(true);

      // toggle-server parseConfig catch branch when env var disappears after open().
      delete process.env.TEST_TRAY_GW_TOKEN;
      app.tray.emit('tray-clicked', { data: { action: 'toggle-server:alpha' } });
      await flushMicrotasks();
      process.env.TEST_TRAY_GW_TOKEN = gwToken;

      // 7. toggle starts and stops the gateway, and tray indicator failure deduplicates local error logging.
      trayIndicatorReturn = -1;
      app.tray.emit('tray-clicked', { data: { action: 'toggle' } });
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 40));

      const menuWhileRunning = app.tray.menus.at(-1) as Array<{
        label?: string;
        action?: string;
        enabled?: boolean;
      }>;
      expect(
        menuWhileRunning.some((i) => i.action === 'toggle' && i.label === 'Stop gateway'),
      ).toBe(true);
      expect(
        menuWhileRunning.some((i) => i.action === 'copy-gateway-endpoint' && i.enabled === true),
      ).toBe(true);
      expect(menuWhileRunning.some((i) => i.action === 'toggle-server:alpha')).toBe(true);
      expect(trayMenuStyleCalls.at(-1)).toBe(app.tray.menus.length);

      // Trigger another menu update while tray indicator still fails (dedupe), then recover and stop.
      trayIndicatorReturn = 0;
      app.tray.emit('tray-clicked', { data: { action: 'toggle' } });
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 40));
      const menuAfterStop = app.tray.menus.at(-1) as Array<{ label?: string; action?: string }>;
      expect(menuAfterStop.some((i) => i.action === 'toggle' && i.label === 'Start gateway')).toBe(
        true,
      );

      // 8. Interactive quit with unsaved raw config edits: cancel first, then confirm!
      app.state.hasUnsavedRawConfigImpl = async () => true;
      app.state.messageBoxResponse = 0; // Cancel
      const quitBefore1 = app.state.quitCalls;
      const beforeQuit1 = { response: undefined as { allow: boolean } | undefined };
      emitElectrobunEvent('before-quit', beforeQuit1);
      expect(beforeQuit1.response).toEqual({ allow: false });
      await flushMicrotasks();
      expect(app.state.quitCalls).toBe(quitBefore1);

      // Confirm discard -> calls Utils.quit().
      app.state.messageBoxResponse = 1;
      const beforeQuit2 = { response: undefined as { allow: boolean } | undefined };
      emitElectrobunEvent('before-quit', beforeQuit2);
      expect(beforeQuit2.response).toEqual({ allow: false });
      await flushMicrotasks();
      expect(app.state.quitCalls).toBe(quitBefore1 + 1);

      // 9. close-window disposes reveal coordinator, clears window state, and hides dock icon.
      app.tray.emit('tray-clicked', { data: { action: 'close-window' } });
      expect(win.closeCalls).toBe(1);
      expect(app.state.dockIconVisibleCalls.at(-1)).toBe(false);

      // 10. Update available & 'updates' action opens window and triggers check.
      sdkState.updateInfo = makeUpdateInfo({
        version: '0.10.0',
        hash: 'abc1234',
        updateAvailable: true,
        updateReady: false,
      });
      emitSdkStatus('update-available');
      await flushMicrotasks();
      const menuWithAvail = app.tray.menus.at(-1) as Array<{ label?: string; action?: string }>;
      expect(menuWithAvail.some((i) => i.action === 'updates')).toBe(true);

      // Trigger 'updates' action (calls showUpdatesSection -> opens window & checks for updates).
      sdkState.checkForUpdateImpl = async () => makeUpdateInfo({ version: '0.9.0' });
      app.tray.emit('tray-clicked', { data: { action: 'updates' } });
      await flushMicrotasks();
      expect(app.state.windows).toHaveLength(2);
      app.state.windows[1]?.close();

      // onMenuClick catch branch when dispatch throws.
      const origErr = console.error;
      const menuErrors: unknown[] = [];
      console.error = (...args: unknown[]) => menuErrors.push(args);
      app.state.onQuit = () => {
        throw new Error('quit boom');
      };
      try {
        app.tray.emit('tray-clicked', { data: { action: 'quit' } });
        await flushMicrotasks();
        expect(menuErrors.some((e) => String(e).includes('Tray action failed'))).toBe(true);
      } finally {
        app.state.onQuit = null;
        console.error = origErr;
      }

      // SIGTERM handler arms quit and calls Utils.quit().
      const quitsBeforeSig = app.state.quitCalls;
      app.addedSigTerm[0]?.('SIGTERM');
      expect(app.state.quitCalls).toBe(quitsBeforeSig + 1);

      // Clean shutdown via before-quit removes tray and closes controller.
      await app.shutdown();
      expect(app.tray.removed).toBe(true);
    } finally {
      for (const key of envKeys) {
        const prev = prevEnv.get(key);
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    }
  });

  test('dev build, background ready-update notification, runBackgroundAction error notification, tryLocal error, and quit cleanup failure', async () => {
    // Part A: Dev build with developmentServerUrl, Developer menu, open-devtools, and ignored 'updates' action.
    const devApp = await setupAppRuntime({
      caseId: 'dev-main',
      channel: 'dev',
      identifier: TEST_IDENTIFIER,
      devUrl: 'http://127.0.0.1:5173',
      minSizeReturn: () => -1, // triggers tryLocal error catch
    });

    expect(devApp.state.windows).toHaveLength(1);
    const devWin = requireValue(devApp.state.windows[0], 'dev window');
    expect(devWin.options).toMatchObject({
      title: 'MCP Gateway Dev',
      url: 'http://127.0.0.1:5173',
      navigationRules: JSON.stringify(['^*', 'http://127.0.0.1:5173']),
    });
    const devMenu = devApp.state.appMenus.at(-1) as Array<{ label: string }>;
    expect(devMenu.some((item) => item.label === 'Developer')).toBe(true);

    emitApplicationMenuEvent('application-menu-clicked', { data: { action: 'open-devtools' } });
    expect(devWin.devToolsCalls).toBe(1);

    // Unsupported updates in dev build: 'updates' action is a safe no-op.
    devWin.close();
    devApp.tray.emit('tray-clicked', { data: { action: 'updates' } });
    expect(devApp.state.windows).toHaveLength(1);

    // Tray 'quit' action calls Utils.quit().
    const quitsBefore = devApp.state.quitCalls;
    devApp.tray.emit('tray-clicked', { data: { action: 'quit' } });
    expect(devApp.state.quitCalls).toBe(quitsBefore + 1);

    // Simulate cleanup failure on before-quit -> invokes QuitCoordinator onFailure callback (opens window + sets quitFailed header).
    const origRemove = devApp.tray.remove.bind(devApp.tray);
    const origError = console.error;
    const errors: unknown[] = [];
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      devApp.tray.remove = () => {
        throw new Error('tray remove boom');
      };
      devApp.setQuitSignal(1);
      const failEvent = { response: undefined as { allow: boolean } | undefined };
      emitElectrobunEvent('before-quit', failEvent);
      expect(failEvent.response).toEqual({ allow: false });
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 20));
      expect(errors.some((e) => String(e).includes('Gateway cleanup failed'))).toBe(true);
      expect(devApp.state.windows.length).toBeGreaterThanOrEqual(2);
      const failedMenu = devApp.tray.menus.at(-1) as Array<{ label?: string }>;
      expect(failedMenu[0]?.label).toContain('Cleanup failed');
    } finally {
      console.error = origError;
      devApp.tray.remove = origRemove;
    }

    await devApp.shutdown();

    // Part B: --background startup with broken mcp.json posts startup error notification, notifiesnotifies on failedon failed toggle, and skips draft check when no window is open, and skips draft check when no window is open.
    const beforeBgNotifs = ffiMockState.notifications.length;
    const bgApp = await setupAppRuntime({
      caseId: 'bg-error',
      channel: 'stable',
      backgroundArg: true,
      configJson: '{ broken json',
    });

    expect(bgApp.state.windows).toHaveLength(0);
    expect(ffiMockState.notifications.length).toBeGreaterThan(beforeBgNotifs);

    // toggle-server with configError returns early safely.
    bgApp.tray.emit('tray-clicked', { data: { action: 'toggle-server:alpha' } });
    await flushMicrotasks();

    // Failing background action ('toggle' with broken config) notifies when no window is open.
    const beforeToggleErrNotifs = ffiMockState.notifications.length;
    bgApp.tray.emit('tray-clicked', { data: { action: 'toggle' } });
    await flushMicrotasks();
    await new Promise((r) => setTimeout(r, 20));
    expect(ffiMockState.notifications.length).toBeGreaterThan(beforeToggleErrNotifs);

    // Interactive before-quit with no window open skips hasUnsavedRawConfig (returns undefined) and proceeds to cleanup.
    const bgBeforeQuit = { response: undefined as { allow: boolean } | undefined };
    emitElectrobunEvent('before-quit', bgBeforeQuit);
    expect(bgBeforeQuit.response).toEqual({ allow: false });
    await flushMicrotasks();
    await bgApp.shutdown();

    // Part C: Background startup with updateReady: true notifies user, shows 'Restart to Update', and update handoff failure logs and opens window.
    const beforeReadyNotifs = ffiMockState.notifications.length;
    const readyApp = await setupAppRuntime({
      caseId: 'bg-update-ready',
      channel: 'stable',
      backgroundArg: true,
      initialUpdateInfo: makeUpdateInfo({
        version: '0.10.0',
        hash: 'abc1234',
        updateAvailable: true,
        updateReady: true,
      }),
    });

    expect(readyApp.state.windows).toHaveLength(0);
    const readyMenu = readyApp.tray.menus.at(-1) as Array<{ label?: string; action?: string }>;
    expect(
      readyMenu.some(
        (i) => i.action === 'update-restart' && i.label === 'Restart to Update (0.10.0)',
      ),
    ).toBe(true);
    expect(ffiMockState.notifications.length).toBeGreaterThan(beforeReadyNotifs);

    // Triggering update-restart when verification cannot reach the feed fails closed and posts a background notification without running applyUpdate.
    const origFetch = globalThis.fetch;
    const beforeFailNotifs = ffiMockState.notifications.length;
    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    sdkState.appDataFolderImpl = async () => {
      throw new Error('no staged bundle');
    };
    try {
      readyApp.tray.emit('tray-clicked', { data: { action: 'update-restart' } });
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 30));
      expect(
        ffiMockState.notifications.slice(beforeFailNotifs).some((n) => n.body.includes('offline')),
      ).toBe(true);
      expect(readyApp.state.windows.length).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }

    await readyApp.shutdown();
  });

  test('localizes native View submenu labels for non-English startup locale (de_DE) and live setLanguage updates', async () => {
    const app = await setupAppRuntime({
      caseId: 'de-view-menu',
      channel: 'stable',
      preferredLanguages: 'de-DE\n',
    });

    type MenuEntry = {
      label: string;
      submenu?: Array<{ label?: string; action?: string; accelerator?: string }>;
    };
    const viewItemsOf = (menu: unknown) =>
      ((menu as MenuEntry[]).find((item) => item.label === 'View')?.submenu ?? []).slice(0, 5);

    expect(viewItemsOf(app.state.appMenus.at(-1))).toEqual([
      { label: 'Übersicht', action: 'menu:tab:overview', accelerator: 'Cmd+1' },
      { label: 'Einstellungen', action: 'menu:tab:settings', accelerator: 'Cmd+2' },
      { label: 'Konfiguration', action: 'menu:tab:raw-config', accelerator: 'Cmd+3' },
      { label: 'Protokolle', action: 'menu:tab:logs', accelerator: 'Cmd+4' },
      { label: 'Updates', action: 'menu:tab:updates', accelerator: 'Cmd+5' },
    ]);

    const rpc = requireValue(app.state.rpcs[0], 'rpc');
    const enRes = (await rpc.handlers.requests.setLanguage?.({
      preference: 'en_US',
    })) as AppResult<AppSnapshot>;
    expect(enRes.ok && enRes.value.language.locale).toBe('en_US');
    expect(viewItemsOf(app.state.appMenus.at(-1))).toEqual([
      { label: 'Overview', action: 'menu:tab:overview', accelerator: 'Cmd+1' },
      { label: 'Settings', action: 'menu:tab:settings', accelerator: 'Cmd+2' },
      { label: 'Config', action: 'menu:tab:raw-config', accelerator: 'Cmd+3' },
      { label: 'Logs', action: 'menu:tab:logs', accelerator: 'Cmd+4' },
      { label: 'Updates', action: 'menu:tab:updates', accelerator: 'Cmd+5' },
    ]);

    await app.shutdown();
  });

  test('opens window directly to Updates card on first launch after an update even with launchAtLogin enabled, then minimizes to tray on subsequent launches', async () => {
    const loginConfig = JSON.stringify({
      gateway: {
        host: '127.0.0.1',
        port: getFreePort(),
        token: 't'.repeat(40),
        autoStart: false,
        launchAtLogin: true,
      },
      mcpServers: {},
    });

    // 1. First launch after update (seen-version.json is older): reveals window, defers seen-version.json update until snapshot() delivers updates:open
    const upgraded = await setupAppRuntime({
      caseId: 'post-update-reveal',
      channel: 'stable',
      configJson: loginConfig,
      seenVersion: '0.8.0',
      loginStatus: 1,
    });
    expect(upgraded.state.windows).toHaveLength(1);
    const seenBeforeSnapshot = JSON.parse(
      await readFile(join(upgraded.dataDir, 'seen-version.json'), 'utf8'),
    ) as { schema_version: number; version: string };
    expect(seenBeforeSnapshot).toEqual({ schema_version: 1, version: '0.8.0' });

    const rpc = requireValue(upgraded.state.rpcs[0], 'rpc');
    const snap = (await rpc.handlers.requests.snapshot?.()) as AppResult<AppSnapshot>;
    expect(snap.ok).toBe(true);
    await flushMicrotasks();
    expect(rpc.sentMenuCommands).toEqual([{ command: 'updates:open' }]);

    const persistedSeen = JSON.parse(
      await readFile(join(upgraded.dataDir, 'seen-version.json'), 'utf8'),
    ) as { schema_version: number; version: string };
    expect(persistedSeen).toEqual({ schema_version: 1, version: '0.9.0' });
    await upgraded.shutdown();

    // 2. Subsequent launch on same version with launchAtLogin enabled: stays minimized in tray
    const steady = await setupAppRuntime({
      caseId: 'steady-tray-start',
      channel: 'stable',
      configJson: loginConfig,
      seenVersion: '0.9.0',
      loginStatus: 1,
    });
    expect(steady.state.windows).toHaveLength(0);
    await steady.shutdown();

    // 3. Downgrade / newer seen-version.json with launchAtLogin enabled: stays minimized in tray
    const downgraded = await setupAppRuntime({
      caseId: 'downgrade-tray-start',
      channel: 'stable',
      configJson: loginConfig,
      seenVersion: '1.0.0',
      loginStatus: 1,
    });
    expect(downgraded.state.windows).toHaveLength(0);
    await downgraded.shutdown();
  });
});
