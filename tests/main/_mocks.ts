import * as ffiModule from 'bun:ffi';
import { mock } from 'bun:test';
import { resolve } from 'node:path';

import type { Updater, UpdateStatusEntry } from 'electrobun/main';

// Capture concrete references BEFORE mock.module('bun:ffi', ...) mutates live namespace bindings.
const realDlopen = ffiModule.dlopen;
const realCString = ffiModule.CString;
const realToArrayBuffer = ffiModule.toArrayBuffer;
const realFfiSnapshot = { ...ffiModule };

export type LocalUpdateInfo = Awaited<ReturnType<typeof Updater.getLocalInfo>>;
export type UpdateInfo = ReturnType<typeof Updater.updateInfo>;

export const makeUpdateInfo = (overrides: Partial<UpdateInfo> = {}): UpdateInfo => ({
  version: '',
  hash: '',
  updateAvailable: false,
  updateReady: false,
  error: '',
  ...overrides,
});

export interface FakeNativeSymbols {
  mcp_keychain_get: (
    servicePtr: ffiModule.Pointer,
    accountPtr: ffiModule.Pointer,
    bufferPtr: ffiModule.Pointer,
    bufferLen: number,
  ) => number;
  mcp_keychain_set: (
    servicePtr: ffiModule.Pointer,
    accountPtr: ffiModule.Pointer,
    valuePtr: ffiModule.Pointer,
    valueLen: number,
  ) => number;
  mcp_login_status: () => number;
  mcp_login_set: (enabled: number) => number;
  mcp_begin_idle_sleep_assertion: () => ffiModule.Pointer | null;
  mcp_end_idle_sleep_assertion: (activity: ffiModule.Pointer) => void;
  mcp_quit_signal_install: () => number;
  mcp_quit_signal_requested: () => number;
  mcp_window_set_min_content_size: (winPtr: ffiModule.Pointer, w: number, h: number) => number;
  mcp_window_start_drag: (winPtr: ffiModule.Pointer) => number;
  mcp_tray_set_running: (glyph: Buffer, size: number, running: number) => number;
  mcp_tray_style_menu: () => number;
  mcp_preferred_languages: (bufferPtr: ffiModule.Pointer, bufferLen: number) => number;
  mcp_post_notification: (title: Buffer, body: Buffer) => number;
}

export const defaultFakeNativeSymbols = (): FakeNativeSymbols => ({
  mcp_keychain_get: () => -1,
  mcp_keychain_set: () => 0,
  mcp_login_status: () => 0,
  mcp_login_set: () => 0,
  mcp_begin_idle_sleep_assertion: () => 1 as unknown as ffiModule.Pointer,
  mcp_end_idle_sleep_assertion: () => {},
  mcp_quit_signal_install: () => 0,
  mcp_quit_signal_requested: () => 0,
  mcp_window_set_min_content_size: () => 0,
  mcp_window_start_drag: () => 0,
  mcp_tray_set_running: () => 0,
  mcp_tray_style_menu: () => 0,
  mcp_preferred_languages: () => 0,
  mcp_post_notification: () => 0,
});

export const ffiMockState = {
  handlers: new Map<string, FakeNativeSymbols>(),
  dlopenCalls: [] as string[],
  notifications: [] as Array<{ title: string; body: string }>,
};

export const registerFakeNativeLibrary = (
  libraryPath: string,
  overrides: Partial<FakeNativeSymbols> = {},
): FakeNativeSymbols => {
  const key = resolve(libraryPath);
  const symbols: FakeNativeSymbols = {
    ...defaultFakeNativeSymbols(),
    ...overrides,
  };
  ffiMockState.handlers.set(key, symbols);
  return symbols;
};

export const unregisterFakeNativeLibrary = (libraryPath: string) => {
  ffiMockState.handlers.delete(resolve(libraryPath));
};

export const readCStringArg = (value: Buffer | ffiModule.Pointer): string => {
  if (Buffer.isBuffer(value)) {
    const nul = value.indexOf(0);
    return value.toString('utf8', 0, nul >= 0 ? nul : value.length);
  }
  return new realCString(value).toString();
};

export const writePointerBytes = (
  bufferPtr: ffiModule.Pointer,
  bufferLen: number,
  bytes: Uint8Array,
): number => {
  const view = new Uint8Array(realToArrayBuffer(bufferPtr, 0, bufferLen));
  const count = Math.min(bytes.length, bufferLen);
  view.set(bytes.subarray(0, count), 0);
  return count;
};

export const readPointerBytes = (valuePtr: ffiModule.Pointer, valueLen: number): Buffer =>
  Buffer.from(new Uint8Array(realToArrayBuffer(valuePtr, 0, valueLen)));

const wrapFakeLibrary = (key: string) => {
  const getSym = () => ffiMockState.handlers.get(key) ?? defaultFakeNativeSymbols();
  return {
    symbols: {
      mcp_keychain_get: (
        servicePtr: ffiModule.Pointer,
        accountPtr: ffiModule.Pointer,
        bufferPtr: ffiModule.Pointer,
        bufferLen: number,
      ) => getSym().mcp_keychain_get(servicePtr, accountPtr, bufferPtr, bufferLen),
      mcp_keychain_set: (
        servicePtr: ffiModule.Pointer,
        accountPtr: ffiModule.Pointer,
        valuePtr: ffiModule.Pointer,
        valueLen: number,
      ) => getSym().mcp_keychain_set(servicePtr, accountPtr, valuePtr, valueLen),
      mcp_login_status: () => getSym().mcp_login_status(),
      mcp_login_set: (enabled: number) => getSym().mcp_login_set(enabled),
      mcp_begin_idle_sleep_assertion: () => getSym().mcp_begin_idle_sleep_assertion(),
      mcp_end_idle_sleep_assertion: (activity: ffiModule.Pointer) =>
        getSym().mcp_end_idle_sleep_assertion(activity),
      mcp_quit_signal_install: () => getSym().mcp_quit_signal_install(),
      mcp_quit_signal_requested: () => getSym().mcp_quit_signal_requested(),
      mcp_window_set_min_content_size: (winPtr: ffiModule.Pointer, w: number, h: number) =>
        getSym().mcp_window_set_min_content_size(winPtr, w, h),
      mcp_window_start_drag: (winPtr: ffiModule.Pointer) => getSym().mcp_window_start_drag(winPtr),
      mcp_tray_set_running: (glyph: Buffer, size: number, running: number) =>
        getSym().mcp_tray_set_running(glyph, size, running),
      mcp_tray_style_menu: () => getSym().mcp_tray_style_menu(),
      mcp_preferred_languages: (bufferPtr: ffiModule.Pointer, bufferLen: number) =>
        getSym().mcp_preferred_languages(bufferPtr, bufferLen),
      mcp_post_notification: (title: Buffer, body: Buffer) => {
        ffiMockState.notifications.push({
          title: readCStringArg(title),
          body: readCStringArg(body),
        });
        return getSym().mcp_post_notification(title, body);
      },
    },
    close: () => {},
  };
};

mock.module('bun:ffi', () => ({
  ...realFfiSnapshot,
  dlopen: ((path: string, symbols: Record<string, unknown>) => {
    const key = resolve(path);
    if (ffiMockState.handlers.has(key)) {
      ffiMockState.dlopenCalls.push(key);
      return wrapFakeLibrary(key);
    }
    return realDlopen(path, symbols as Parameters<typeof realDlopen>[1]);
  }) as typeof realDlopen,
}));

export const defaultSdkState = () => ({
  localInfo: {
    version: '0.9.0',
    hash: 'abc1234',
    baseUrl: 'https://updates.example.com',
    channel: 'stable',
    name: 'Bear MCP Gateway',
    identifier: 'com.zaherg.mcp-gateway',
  } as LocalUpdateInfo,
  updateInfo: makeUpdateInfo(),
  statusHistory: [] as UpdateStatusEntry[],
  statusListener: null as ((entry: UpdateStatusEntry) => void) | null,
  onStatusChangeCalls: [] as Array<((entry: UpdateStatusEntry) => void) | null>,
  appDataFolder: '',
  appDataFolderImpl: null as (() => Promise<string>) | null,
  checkForUpdateImpl: async (): Promise<UpdateInfo> => sdkState.updateInfo,
  downloadUpdateImpl: async () => {},
  applyUpdateImpl: async () => {},
});

export let sdkState = defaultSdkState();

export const resetSdkState = () => {
  sdkState = defaultSdkState();
  return sdkState;
};

export const emitSdkStatus = (
  status: UpdateStatusEntry['status'],
  extra: Partial<UpdateStatusEntry> = {},
) => sdkState.statusListener?.({ status, message: status, timestamp: Date.now(), ...extra });

export interface FakeRpcInstance {
  handlers: {
    requests: Record<string, (input?: unknown) => Promise<unknown>>;
    messages: Record<string, (input?: unknown) => void>;
  };
  sentSnapshots: unknown[];
  sentMenuCommands: Array<{ command: string }>;
  send: {
    snapshotChanged: (snapshot: unknown) => void;
    menuCommand: (payload: { command: string }) => void;
  };
  request: {
    hasUnsavedRawConfig: (
      params: undefined,
      options?: { maxRequestTime?: number },
    ) => Promise<boolean>;
  };
}

export class FakeTray {
  readonly options: Record<string, unknown>;
  readonly menus: unknown[][] = [];
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  removed = false;

  constructor(options: Record<string, unknown>) {
    this.options = options;
    electrobunState.trays.push(this);
  }

  setMenu(items: unknown[]) {
    this.menus.push(items);
  }

  on(event: string, listener: (event: unknown) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  emit(event: string, payload?: unknown) {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }

  remove() {
    this.removed = true;
  }
}

export class FakeBrowserWindow {
  readonly options: Record<string, unknown>;
  ptr: ffiModule.Pointer | null = 999 as unknown as ffiModule.Pointer;
  readonly listeners = new Map<string, Array<() => void>>();
  unminimizeCalls = 0;
  showCalls = 0;
  activateCalls = 0;
  closeCalls = 0;
  devToolsCalls = 0;
  readonly webview = {
    openDevTools: () => {
      this.devToolsCalls++;
    },
  };

  constructor(options: Record<string, unknown>) {
    this.options = options;
    electrobunState.windows.push(this);
  }

  on(event: string, listener: () => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  emit(event: string) {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }

  unminimize() {
    this.unminimizeCalls++;
  }

  show() {
    this.showCalls++;
  }

  activate() {
    this.activateCalls++;
  }

  close() {
    this.closeCalls++;
    this.emit('close');
  }
}

export const defaultElectrobunState = () => ({
  buildConfig: {
    channel: 'stable',
    runtime: undefined as { developmentServerUrl?: string } | undefined,
  },
  resourcesFolder: '/tmp/unused-resources',
  viewsFolder: '/tmp/unused-views',
  configPath: '/tmp/unused-config',
  events: new Map<string, Array<(event?: unknown) => void>>(),
  appMenus: [] as unknown[][],
  appMenuListeners: new Map<string, Array<(event: unknown) => void>>(),
  trays: [] as FakeTray[],
  windows: [] as FakeBrowserWindow[],
  rpcs: [] as FakeRpcInstance[],
  dockIconVisibleCalls: [] as boolean[],
  clipboardWrites: [] as string[],
  openExternalCalls: [] as string[],
  openExternalResult: true,
  showItemInFolderCalls: [] as string[],
  openPathCalls: [] as string[],
  openPathResult: true,
  messageBoxCalls: [] as Array<Record<string, unknown>>,
  messageBoxResponse: 0,
  quitCalls: 0,
  onQuit: null as (() => void) | null,
  hasUnsavedRawConfigImpl: async () => false,
});

export let electrobunState = defaultElectrobunState();

export const resetElectrobunState = () => {
  electrobunState = defaultElectrobunState();
  return electrobunState;
};

export const emitElectrobunEvent = (name: string, payload?: unknown) => {
  for (const listener of electrobunState.events.get(name) ?? []) listener(payload);
};

export const emitApplicationMenuEvent = (name: string, payload?: unknown) => {
  for (const listener of electrobunState.appMenuListeners.get(name) ?? []) listener(payload);
};

const ElectrobunMock = {
  events: {
    on: (name: string, listener: (event?: unknown) => void) => {
      const list = electrobunState.events.get(name) ?? [];
      list.push(listener);
      electrobunState.events.set(name, list);
    },
  },
};

const ApplicationMenuMock = {
  setApplicationMenu: (menu: unknown[]) => {
    electrobunState.appMenus.push(menu);
  },
  on: (name: string, listener: (event: unknown) => void) => {
    const list = electrobunState.appMenuListeners.get(name) ?? [];
    list.push(listener);
    electrobunState.appMenuListeners.set(name, list);
  },
};

const BrowserViewMock = {
  defineRPC: (config: {
    handlers: {
      requests: Record<string, (input?: unknown) => Promise<unknown>>;
      messages: Record<string, (input?: unknown) => void>;
    };
  }): FakeRpcInstance => {
    const sentSnapshots: unknown[] = [];
    const sentMenuCommands: Array<{ command: string }> = [];
    const instance: FakeRpcInstance = {
      handlers: config.handlers,
      sentSnapshots,
      sentMenuCommands,
      send: {
        snapshotChanged: (snapshot: unknown) => {
          sentSnapshots.push(snapshot);
        },
        menuCommand: (payload: { command: string }) => {
          sentMenuCommands.push(payload);
        },
      },
      request: {
        hasUnsavedRawConfig: () => electrobunState.hasUnsavedRawConfigImpl(),
      },
    };
    electrobunState.rpcs.push(instance);
    return instance;
  },
};

const BuildConfigMock = {
  getSync: () => electrobunState.buildConfig,
};

const PATHSMock = {
  get RESOURCES_FOLDER() {
    return electrobunState.resourcesFolder;
  },
  get VIEWS_FOLDER() {
    return electrobunState.viewsFolder;
  },
};

const UtilsMock = {
  paths: {
    get config() {
      return electrobunState.configPath;
    },
  },
  showMessageBox: async (options: Record<string, unknown>) => {
    electrobunState.messageBoxCalls.push(options);
    return { response: electrobunState.messageBoxResponse };
  },
  setDockIconVisible: (visible: boolean) => {
    electrobunState.dockIconVisibleCalls.push(visible);
  },
  quit: () => {
    electrobunState.quitCalls++;
    electrobunState.onQuit?.();
  },
  clipboardWriteText: (text: string) => {
    electrobunState.clipboardWrites.push(text);
  },
  openExternal: (url: string) => {
    electrobunState.openExternalCalls.push(url);
    return electrobunState.openExternalResult;
  },
  showItemInFolder: (path: string) => {
    electrobunState.showItemInFolderCalls.push(path);
  },
  openPath: (path: string) => {
    electrobunState.openPathCalls.push(path);
    return electrobunState.openPathResult;
  },
};

const UpdaterMock = {
  getLocalInfo: async () => sdkState.localInfo,
  updateInfo: () => sdkState.updateInfo,
  getStatusHistory: () => [...sdkState.statusHistory],
  onStatusChange: (cb: ((entry: UpdateStatusEntry) => void) | null) => {
    sdkState.onStatusChangeCalls.push(cb);
    sdkState.statusListener = cb;
  },
  checkForUpdate: async () => sdkState.checkForUpdateImpl(),
  downloadUpdate: async () => sdkState.downloadUpdateImpl(),
  applyUpdate: async () => sdkState.applyUpdateImpl(),
  appDataFolder: async () =>
    sdkState.appDataFolderImpl ? sdkState.appDataFolderImpl() : sdkState.appDataFolder,
};

mock.module('electrobun/main', () => ({
  default: ElectrobunMock,
  ApplicationMenu: ApplicationMenuMock,
  BrowserView: BrowserViewMock,
  BrowserWindow: FakeBrowserWindow,
  BuildConfig: BuildConfigMock,
  PATHS: PATHSMock,
  Tray: FakeTray,
  Utils: UtilsMock,
  Updater: UpdaterMock,
}));
