import { existsSync } from 'node:fs';
import { join } from 'node:path';

import Electrobun, {
  ApplicationMenu,
  BrowserView,
  BrowserWindow,
  BuildConfig,
  PATHS,
  Tray,
  Utils,
} from 'electrobun/main';

import { parseConfig } from '@mcp-gateway/core/config';
import { McpGatewayController } from '@mcp-gateway/core/controller';
import { GatewayError } from '@mcp-gateway/core/errors';
import { AppUpdater, resolveUpdateSupport } from '@mcp-gateway/main/app-updater';
import { openKeychain } from '@mcp-gateway/main/keychain';
import {
  InteractiveQuitGate,
  QuitCoordinator,
  WINDOW_REVEAL_DELAY_MS,
  WINDOW_REVEAL_DEV_FALLBACK_MS,
  WINDOW_REVEAL_FALLBACK_MS,
  WindowRevealCoordinator,
} from '@mcp-gateway/main/lifecycle';
import {
  configurationDirectory,
  installedIdentifier,
  openNativeDesktop,
  postNativeNotification,
  restoreWindow,
} from '@mcp-gateway/main/native';
import {
  AppearanceStore,
  KeyReminderStore,
  LanguageStore,
  WhatsNewStore,
} from '@mcp-gateway/main/preferences-store';
import { AppService } from '@mcp-gateway/main/service';
import {
  editConfigDocument,
  isRecord,
  parseConfigDocument,
  SAFE_NAME,
} from '@mcp-gateway/shared/config-document';
import { CATALOG_LOCALES, resolveLocale } from '@mcp-gateway/shared/i18n';
import { appNameFor, TEST_IDENTIFIER } from '@mcp-gateway/shared/identity';
import { type AppRPC, MENU_COMMANDS, type MenuCommand } from '@mcp-gateway/shared/types';

const MIN_WINDOW_SIZE = { width: 1120, height: 820 } as const;
const TRAY_SIZE = 18;
const DIVIDER = { type: 'divider' as const };
const MENU_COMMAND_SET: ReadonlySet<string> = new Set(MENU_COMMANDS);
const SERVER_STATUS_META = {
  mounted: ['●', 'overview.status.mounted'],
  error: ['⚠', 'overview.status.error'],
  disabled: ['○', 'overview.status.disabled'],
  stopped: ['○', 'overview.status.stopped'],
} as const;
const WRAPPED_HANDLERS = [
  'start',
  'stop',
  'saveConfig',
  'migrateKeys',
  'dismissKeyReminder',
  'updatesCheck',
  'updatesInstall',
  'updatesSetAutomatic',
  'setLanguage',
  'setAppearance',
  'updatesRestart',
] as const satisfies readonly (keyof AppRPC['bun']['requests'])[];

const originalBunServe = Bun.serve.bind(Bun);
Bun.serve = ((options: Parameters<typeof Bun.serve>[0]) =>
  options &&
  typeof options === 'object' &&
  !('unix' in options && options.unix) &&
  !('hostname' in options && options.hostname)
    ? originalBunServe({ ...options, unix: undefined, hostname: '127.0.0.1' } as Parameters<
        typeof Bun.serve
      >[0])
    : originalBunServe(options)) as typeof Bun.serve;

const buildConfig = BuildConfig.getSync();
const isDevelopment = buildConfig.channel === 'dev';
const devUrl = buildConfig.runtime?.developmentServerUrl;
// Packaged builds must never grant the RPC bridge to a development server.
const viewUrl =
  isDevelopment && typeof devUrl === 'string' ? devUrl : 'views://mainview/index.html';
const identifier = installedIdentifier(PATHS.RESOURCES_FOLDER);
const appName = appNameFor(identifier);
const dataDirectory = configurationDirectory(Utils.paths.config, identifier);
const nativeLibrary = join(PATHS.RESOURCES_FOLDER, 'app/native/login.dylib');
const native = openNativeDesktop(nativeLibrary);
// Opening the controller creates the folder on a first launch, so look before it does.
const existingInstall = existsSync(dataDirectory);
const defaultPort = identifier === TEST_IDENTIFIER ? 8766 : 8765;
const controller = await McpGatewayController.open(
  join(dataDirectory, 'mcp.json'),
  native.preventIdleSleep,
  // Unsigned development builds share the real configuration folder but never touch Keychain.
  isDevelopment ? undefined : openKeychain(identifier),
  // A different first-run port lets the Dev app run beside the production app.
  defaultPort,
);
const tryLocal = <T>(work: () => T, fallback?: T): T | undefined => {
  try {
    return work();
  } catch (error) {
    controller.recordLocalError(error);
    return fallback;
  }
};
const notifyBackground = (body: string) =>
  postNativeNotification(appName, body, nativeLibrary, (e) => controller.recordLocalError(e));
const keyReminder = await KeyReminderStore.open(dataDirectory, existingInstall);
const preferredLanguages = tryLocal(() => native.readPreferredLanguages(), []) ?? [];
const language = await LanguageStore.open(dataDirectory, resolveLocale(preferredLanguages), [
  ...CATALOG_LOCALES,
]);
const appearance = await AppearanceStore.open(dataDirectory);
const support = await resolveUpdateSupport();
const whatsNew = await WhatsNewStore.open(dataDirectory, support.installedVersion, existingInstall);
const tray = new Tray({
  image: 'views://assets/tray.png',
  template: true,
  width: TRAY_SIZE,
  height: TRAY_SIZE,
});
const setTrayRunning = native.openTrayIndicator(
  join(PATHS.VIEWS_FOLDER, 'assets/tray.png'),
  TRAY_SIZE,
);

type WindowRPC = ReturnType<typeof BrowserView.defineRPC<AppRPC>>;
const desktopState = {
  window: undefined as BrowserWindow | undefined,
  rpc: undefined as WindowRPC | undefined,
  pendingMenuCommand: undefined as MenuCommand | undefined,
  windowReveal: undefined as WindowRevealCoordinator | undefined,
  menuState: '',
  trayRunning: false,
  trayIndicatorFailed: false,
  trayRemoved: false,
  hasUnsavedRawConfig: undefined as (() => Promise<boolean>) | undefined,
};

const gatewayHostPort = () => {
  const gw = controller.activeConfig()?.gateway;
  return `${gw?.host ?? '127.0.0.1'}:${gw?.port ?? defaultPort}`;
};

const confirmDialog = async (
  type: 'question' | 'warning',
  title: string,
  message: string,
  detail: string,
  confirmLabel: string,
) =>
  (
    await Utils.showMessageBox({
      type,
      title,
      message,
      detail,
      buttons: [language.translate('common.cancel'), confirmLabel],
      defaultId: 0,
      cancelId: 0,
    })
  ).response === 1;

const pushSnapshot = () => {
  if (desktopState.window && desktopState.windowReveal?.isReady() && desktopState.rpc)
    tryLocal(() => desktopState.rpc?.send.snapshotChanged(service.currentSnapshot()));
};
const syncUi = () => {
  updateMenu();
  pushSnapshot();
};

const sendMenuCommand = (command: MenuCommand) => {
  desktopState.pendingMenuCommand = command;
  openWindow();
  if (desktopState.windowReveal?.isReady() && desktopState.rpc) {
    desktopState.pendingMenuCommand = undefined;
    tryLocal(() => desktopState.rpc?.send.menuCommand({ command }));
  }
};

const trayItem = (label: string, action?: string, enabled?: boolean) => ({
  type: 'normal' as const,
  label,
  ...(action ? { action } : {}),
  ...(enabled !== undefined ? { enabled } : {}),
});

const updateMenu = () => {
  if (desktopState.trayRemoved) return;
  const quitFailed = quit.status().phase === 'failed';
  const snapshot = controller.snapshot();
  if (snapshot.running !== desktopState.trayRunning) {
    try {
      setTrayRunning(snapshot.running);
      desktopState.trayRunning = snapshot.running;
      desktopState.trayIndicatorFailed = false;
    } catch (error) {
      if (!desktopState.trayIndicatorFailed) controller.recordLocalError(error);
      desktopState.trayIndicatorFailed = true;
    }
  }
  const update = updater.status();
  const t = language.translate;
  const hostPort = gatewayHostPort();
  const state = [
    language.state.locale,
    snapshot.running,
    hostPort,
    snapshot.revision,
    snapshot.configError?.occurrenceId ?? '',
    snapshot.operationalError?.occurrenceId ?? '',
    snapshot.servers.map((s) => `${s.name}:${s.status}:${s.enabled}`).join(','),
    quitFailed,
    update.supported,
    update.phase,
    update.availableVersion ?? '',
    update.progressPercent ?? '',
    update.error ?? '',
  ].join('|');
  if (state === desktopState.menuState) return;
  desktopState.menuState = state;
  pushSnapshot();

  const statusHeader = quitFailed
    ? t('native.tray.cleanupFailed')
    : snapshot.running
      ? `${t('common.gatewayRunning')} — ${hostPort}`
      : t('common.gatewayStopped');
  const serverItems = snapshot.servers.map((s) => {
    const [icon, statusKey] = SERVER_STATUS_META[s.status];
    return trayItem(
      `${icon} ${s.name} (${t(statusKey)})`,
      `toggle-server:${s.name}`,
      !snapshot.configError,
    );
  });
  const versionLabel = update.availableVersion ?? t('native.tray.review');
  const updateItem = !update.supported
    ? []
    : [
        update.phase === 'ready'
          ? trayItem(`Restart to Update (${versionLabel})`, 'update-restart')
          : trayItem(
              update.phase === 'available'
                ? t('native.tray.updateAvailable', { version: versionLabel })
                : t('native.menu.checkForUpdates'),
              'updates',
            ),
      ];

  tray.setMenu([
    trayItem(statusHeader, undefined, false),
    trayItem(
      snapshot.running ? t('common.stopGateway') : t('common.startGateway'),
      'toggle',
      !snapshot.configError || snapshot.configError.code === 'KeyUnavailable',
    ),
    trayItem('Copy Gateway Endpoint URL', 'copy-gateway-endpoint', snapshot.running),
    DIVIDER,
    ...serverItems,
    ...(serverItems.length > 0 ? [DIVIDER] : []),
    ...updateItem,
    trayItem(`Open ${appName}`, 'open'),
    DIVIDER,
    trayItem(t('common.quitApp', { app: appName }), 'quit'),
  ]);
  native.styleTrayMenu();
};

const showUpdatesSection = () => {
  if (!support.supported) return;
  sendMenuCommand('updates:open');
  void service.handlers
    .updatesCheck()
    .then(syncUi)
    .catch((e) => controller.recordLocalError(e));
};

const wrapHandler = (handler: (input: unknown) => Promise<unknown>) => async (input?: unknown) => {
  const result = await handler(input);
  syncUi();
  return result;
};

const openWindow = () => {
  if (desktopState.window) {
    if (desktopState.windowReveal?.isVisible()) restoreWindow(desktopState.window);
    return;
  }
  Utils.setDockIconVisible(true);
  let created: BrowserWindow<WindowRPC> | undefined;
  let reveal: WindowRevealCoordinator | undefined;
  const requests = { ...service.handlers };
  const raw = requests as Record<string, (input: unknown) => Promise<unknown>>;
  for (const name of WRAPPED_HANDLERS) raw[name] = wrapHandler(raw[name]);
  const rpc = BrowserView.defineRPC<AppRPC>({
    handlers: {
      requests: {
        ...requests,
        snapshot: async (input) => {
          const result = await service.handlers.snapshot(input);
          if (desktopState.pendingMenuCommand) {
            const command = desktopState.pendingMenuCommand;
            desktopState.pendingMenuCommand = undefined;
            if (command === 'updates:open' && whatsNew.pending !== null) await whatsNew.dismiss();
            queueMicrotask(() => tryLocal(() => rpc.send.menuCommand({ command })));
          }
          reveal?.onSnapshotSettled();
          return result;
        },
      },
      messages: {
        startWindowDrag: () => {
          const win = created;
          if (win && desktopState.window === win) tryLocal(() => native.startWindowDrag(win));
        },
      },
    },
  });
  desktopState.rpc = rpc;
  desktopState.hasUnsavedRawConfig = () =>
    rpc.request.hasUnsavedRawConfig(undefined, { maxRequestTime: 1_500 });
  const win = new BrowserWindow({
    title: appName,
    url: viewUrl,
    rpc,
    frame: MIN_WINDOW_SIZE,
    titleBarStyle: 'hiddenInset',
    renderer: 'native',
    hidden: true,
    allowedProtocols: { views: true, appData: false },
    // Pinned native matcher uses last-match-wins; unmatched URLs otherwise default allow.
    navigationRules: JSON.stringify(['^*', viewUrl]),
  });
  created = win;
  desktopState.window = win;
  reveal = new WindowRevealCoordinator(
    () => {
      if (desktopState.window === win) restoreWindow(win);
    },
    undefined,
    WINDOW_REVEAL_DELAY_MS,
    isDevelopment ? WINDOW_REVEAL_DEV_FALLBACK_MS : WINDOW_REVEAL_FALLBACK_MS,
  );
  desktopState.windowReveal = reveal;
  tryLocal(() => native.setMinimumWindowSize(win, MIN_WINDOW_SIZE.width, MIN_WINDOW_SIZE.height));
  win.on('close', () => {
    reveal?.dispose();
    if (desktopState.window !== win) return;
    Object.assign(desktopState, {
      window: undefined,
      rpc: undefined,
      windowReveal: undefined,
      hasUnsavedRawConfig: undefined,
    });
    Utils.setDockIconVisible(false);
  });
};

const refresh = setInterval(updateMenu, 1_000);
// Constructed before any timer, menu or window callback above can run.
const quit = new QuitCoordinator(
  async () => {
    updater.stop();
    clearInterval(refresh);
    await controller.close();
    if (!desktopState.trayRemoved) {
      tray.remove();
      desktopState.trayRemoved = true;
    }
  },
  () => Utils.quit(),
  (error, kind) => {
    controller.recordLocalError(error);
    console.error(
      kind === 'update'
        ? 'Update handoff failed; the gateway is stopped.'
        : 'Gateway cleanup failed; the app has not quit.',
    );
    syncUi();
    // Cleanup may already have removed the tray; retain a visible retry path.
    openWindow();
  },
);
const updater = new AppUpdater({
  dataDirectory,
  supported: support.supported,
  installedVersion: support.installedVersion,
  quit,
});
let previousUpdatePhase = updater.status().phase;
updater.subscribe((status) => {
  const readyNow = previousUpdatePhase !== 'ready' && status.phase === 'ready';
  previousUpdatePhase = status.phase;
  syncUi();
  if (readyNow && !desktopState.window) {
    const version = status.availableVersion ?? language.translate('native.tray.review');
    notifyBackground(language.translate('native.tray.updateReady', { version }));
  }
});
const service = new AppService(
  controller,
  native.login,
  Utils.clipboardWriteText,
  {
    quitStatus: () => quit.status(),
    openExternal: (url) => Boolean(Utils.openExternal(url)),
    showItemInFolder: Utils.showItemInFolder,
    openPath: (path) => Boolean(Utils.openPath(path)),
    confirmDiscard: () => {
      const t = language.translate;
      return confirmDialog(
        'question',
        t('native.discard.title'),
        t('native.discard.message'),
        t('native.discard.detail'),
        t('native.discard.confirm'),
      );
    },
    confirmDeleteServer: (name) => {
      const t = language.translate;
      return confirmDialog(
        'warning',
        t('confirm.deleteTitle'),
        t('confirm.deleteTitle'),
        t('confirm.deleteBody', { name }),
        t('confirm.deleteAction'),
      );
    },
    keyReminderRetired: () => keyReminder.retired,
    retireKeyReminder: () => keyReminder.retire(),
    language: () => language.state,
    setLanguage: async (preference) => {
      await language.set(preference);
      updateMenu();
      setApplicationMenu();
      pushSnapshot();
    },
    appearance: () => appearance.preference,
    setAppearance: async (preference) => {
      await appearance.set(preference);
      pushSnapshot();
    },
  },
  updater,
);
const interactiveQuit = new InteractiveQuitGate(
  quit,
  () =>
    desktopState.window && desktopState.windowReveal?.isReady() && desktopState.hasUnsavedRawConfig
      ? desktopState.hasUnsavedRawConfig()
      : undefined,
  () => {
    if (desktopState.window) restoreWindow(desktopState.window);
    const t = language.translate;
    return confirmDialog(
      'question',
      t('confirm.quitTitle', { app: appName }),
      'Quit with unsaved raw configuration edits?',
      t('confirm.quitBody'),
      'Quit and Discard',
    );
  },
  () => Utils.quit(),
  native.quitSignal,
);
Electrobun.events.on('before-quit', (event) =>
  interactiveQuit.handle(() => {
    event.response = { allow: false };
  }),
);
Electrobun.events.on('reopen', openWindow);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    quit.armQuit();
    Utils.quit();
  });

const runBackgroundAction = async (
  work: () => Promise<{ ok: boolean; error?: { message: string } }>,
) => {
  const result = await work();
  if (!result.ok && result.error && !desktopState.window) notifyBackground(result.error.message);
  syncUi();
};

const runLoggedAction = async (
  work: () => Promise<{ ok: boolean; error?: { code: string; message: string } }>,
) => {
  const result = await work();
  if (!result.ok && result.error)
    controller.recordLocalError(`${result.error.code}: ${result.error.message}`);
};

const toggleServerFromTray = async (name: string) => {
  if (!SAFE_NAME.test(name)) return;
  const snapshot = controller.snapshot();
  if (snapshot.configError) return;
  let parsed: ReturnType<typeof parseConfig>;
  try {
    parsed = parseConfig(snapshot.configText, process.env, snapshot.configFormat);
  } catch {
    return;
  }
  const server = Object.hasOwn(parsed.mcpServers, name) ? parsed.mcpServers[name] : undefined;
  if (!server) return;
  const rawDoc = parseConfigDocument(snapshot.configText, snapshot.configFormat) as Record<
    string,
    unknown
  > & { mcpServers: Record<string, Record<string, unknown>> };
  const rawServer = rawDoc.mcpServers[name];
  if (!isRecord(rawServer)) return;
  const nextText = editConfigDocument(
    snapshot.configText,
    {
      ...rawDoc,
      mcpServers: { ...rawDoc.mcpServers, [name]: { ...rawServer, disabled: !server.disabled } },
    },
    snapshot.configFormat,
  );
  await runBackgroundAction(() =>
    service.handlers.saveConfig({ text: nextText, expectedRevision: snapshot.revision }),
  );
};

const menuActions: Record<string, () => unknown> = {
  open: openWindow,
  about: openWindow,
  updates: showUpdatesSection,
  'update-restart': () => runBackgroundAction(() => service.handlers.updatesRestart()),
  'copy-gateway-endpoint': () => Utils.clipboardWriteText(`http://${gatewayHostPort()}`),
  toggle: () =>
    runBackgroundAction(() =>
      controller.snapshot().running ? service.handlers.stop() : service.handlers.start(),
    ),
  'open-devtools': () => {
    if (!isDevelopment) return;
    openWindow();
    desktopState.window?.webview.openDevTools();
  },
  'close-window': () => desktopState.window?.close(),
  'open-docs': () => runLoggedAction(() => service.handlers.openSocialLink({ target: 'docs' })),
  'open-github': () => runLoggedAction(() => service.handlers.openSocialLink({ target: 'github' })),
  'reveal-config': () => runLoggedAction(() => service.handlers.revealConfig()),
  quit: () => Utils.quit(),
};

const dispatch = async (event: unknown) => {
  const action =
    isRecord(event) && isRecord(event.data) && typeof event.data.action === 'string'
      ? event.data.action
      : undefined;
  if (!action) return;
  if (action.startsWith('toggle-server:')) return toggleServerFromTray(action.slice(14));
  if (action.startsWith('menu:')) {
    const command = action.slice(5);
    if (MENU_COMMAND_SET.has(command)) sendMenuCommand(command as MenuCommand);
    return;
  }
  if (Object.hasOwn(menuActions, action)) return menuActions[action]();
};

const onMenuClick = (label: string) => (event: unknown) => {
  void dispatch(event).catch((error) => {
    controller.recordLocalError(error);
    console.error(`${label} failed.`);
  });
};
tray.on('tray-clicked', onMenuClick('Tray action'));

const setApplicationMenu = () => {
  const t = language.translate;
  const act = (label: string, action: string, accelerator?: string) =>
    accelerator ? { label, action, accelerator } : { label, action };
  const role = <const R extends string>(r: R, label: string, accelerator?: string) =>
    accelerator ? { role: r, label, accelerator } : { role: r, label };
  ApplicationMenu.setApplicationMenu([
    {
      label: appName,
      submenu: [
        role('about', `About ${appName}`),
        DIVIDER,
        act(t('native.menu.settings'), 'menu:tab:settings', 'Cmd+,'),
        ...(support.supported ? [act(t('native.menu.checkForUpdates'), 'updates')] : []),
        DIVIDER,
        role('hide', `Hide ${appName}`, 'Cmd+H'),
        role('hideOthers', 'Hide Others', 'Cmd+Option+H'),
        role('unhide', 'Show All'),
        DIVIDER,
        act(t('common.quitApp', { app: appName }), 'quit', 'Cmd+Q'),
      ],
    },
    {
      label: t('native.menu.edit'),
      submenu: [
        ...(['undo', 'redo'] as const).map((r) => role(r, t(`native.menu.${r}`))),
        DIVIDER,
        ...(['cut', 'copy', 'paste', 'selectAll'] as const).map((r) =>
          role(r, t(`native.menu.${r}`)),
        ),
      ],
    },
    {
      label: 'View',
      submenu: [
        act(t('shell.tab.overview'), 'menu:tab:overview', 'Cmd+1'),
        act(t('shell.tab.settings'), 'menu:tab:settings', 'Cmd+2'),
        act(t('shell.tab.config'), 'menu:tab:raw-config', 'Cmd+3'),
        act(t('shell.tab.logs'), 'menu:tab:logs', 'Cmd+4'),
        act(t('shell.tab.updates'), 'menu:tab:updates', 'Cmd+5'),
        DIVIDER,
        act('Reload Configuration', 'menu:gateway:reload', 'Cmd+R'),
      ],
    },
    { label: 'Server', submenu: [act(`${t('overview.addServer')}…`, 'menu:server:add', 'Cmd+N')] },
    {
      label: 'Window',
      submenu: [
        role('minimize', 'Minimize', 'Cmd+M'),
        act(t('native.menu.closeWindow'), 'close-window', 'Cmd+W'),
      ],
    },
    ...(isDevelopment
      ? [
          {
            label: t('native.menu.developer'),
            submenu: [act(t('native.menu.devTools'), 'open-devtools', 'Cmd+Option+I')],
          },
        ]
      : []),
    {
      label: t('native.menu.help'),
      submenu: [
        act('Documentation', 'open-docs'),
        act(t('native.menu.revealConfig'), 'reveal-config'),
        act('GitHub Repository', 'open-github'),
      ],
    },
  ]);
};
setApplicationMenu();
ApplicationMenu.on('application-menu-clicked', onMenuClick('Menu action'));
Utils.setDockIconVisible(false);
updateMenu();
await updater.start().catch((error) => controller.recordLocalError(error));
updateMenu();
const initialSnapshot = controller.snapshot();
let savedLoginPreference = false;
try {
  savedLoginPreference =
    parseConfig(initialSnapshot.configText, process.env, initialSnapshot.configFormat).gateway
      .launchAtLogin === true;
} catch (error) {
  if (!(error instanceof GatewayError)) throw error;
}
const justUpdated = whatsNew.pending !== null;
if (
  process.argv.includes('--background') ||
  (!justUpdated && (native.login.status().enabled || savedLoginPreference))
) {
  const startupError = initialSnapshot.configError ?? initialSnapshot.operationalError;
  if (startupError) {
    notifyBackground(startupError.message);
    updateMenu();
  }
} else if (justUpdated) sendMenuCommand('updates:open');
else openWindow();
