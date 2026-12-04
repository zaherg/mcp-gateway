import { dlopen, FFIType, type Pointer, ptr } from 'bun:ffi';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import type { LoginManager } from '@mcp-gateway/main/service';
import { PRODUCTION_IDENTIFIER, TEST_IDENTIFIER } from '@mcp-gateway/shared/identity';
import type { LoginStatus } from '@mcp-gateway/shared/types';

export interface NativeKeychain {
  get(service: string, account: string): string | null;
  set(service: string, account: string, value: string): boolean;
}

const KEYCHAIN_BUFFER_BYTES = 16 * 1024;
const cstring = (value: string) => Buffer.from(`${value}\0`, 'utf8');
const { cstring: CSTR, f64: F64, i32: I32, ptr: PTR, void: VOID } = FFIType;

const NATIVE_SYMBOLS = {
  mcp_keychain_get: { args: [PTR, PTR, PTR, I32], returns: I32 },
  mcp_keychain_set: { args: [PTR, PTR, PTR, I32], returns: I32 },
  mcp_login_status: { args: [], returns: I32 },
  mcp_login_set: { args: [I32], returns: I32 },
  mcp_begin_idle_sleep_assertion: { args: [], returns: PTR },
  mcp_end_idle_sleep_assertion: { args: [PTR], returns: VOID },
  mcp_quit_signal_install: { args: [], returns: I32 },
  mcp_quit_signal_requested: { args: [], returns: I32 },
  mcp_window_set_min_content_size: { args: [PTR, F64, F64], returns: I32 },
  mcp_window_start_drag: { args: [PTR], returns: I32 },
  mcp_tray_set_running: { args: [CSTR, F64, I32], returns: I32 },
  mcp_tray_style_menu: { args: [], returns: I32 },
  mcp_preferred_languages: { args: [PTR, I32], returns: I32 },
  mcp_post_notification: { args: [CSTR, CSTR], returns: I32 },
} as const;

type NativeLibrary = ReturnType<typeof dlopen<typeof NATIVE_SYMBOLS>>;
const nativeLibraries = new Map<string, NativeLibrary>();

// Shared process-lifetime FFI handle: signal handlers and AppKit observers remain mapped until exit.
const getNativeLibrary = (path: string) => {
  const key = resolve(path);
  let library = nativeLibraries.get(key);
  if (!library) {
    library = dlopen(key, NATIVE_SYMBOLS);
    nativeLibraries.set(key, library);
  }
  return library;
};

export const postNativeNotification = (
  title: string,
  body: string,
  libraryPath?: string,
  onError?: (error: unknown) => void,
) => {
  try {
    const library = libraryPath
      ? getNativeLibrary(libraryPath)
      : nativeLibraries.values().next().value;
    if (!library) return;
    const cleanTitle = title.replace(/\0/g, '');
    const cleanBody = body.replace(/\0/g, '');
    if (cleanTitle || cleanBody)
      library.symbols.mcp_post_notification(cstring(cleanTitle), cstring(cleanBody));
  } catch (error) {
    onError?.(error);
  }
};

export const openNativeKeychain = (libraryPath: string): NativeKeychain => {
  const { mcp_keychain_get, mcp_keychain_set } = getNativeLibrary(libraryPath).symbols;
  return {
    get: (service, account) => {
      if (service.includes('\0') || account.includes('\0')) return null;
      const serviceBuf = cstring(service);
      const accountBuf = cstring(account);
      const buffer = Buffer.alloc(KEYCHAIN_BUFFER_BYTES);
      try {
        const length = mcp_keychain_get(
          ptr(serviceBuf),
          ptr(accountBuf),
          ptr(buffer),
          buffer.length,
        );
        if (length < 0) return null;
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
      } catch {
        return null;
      } finally {
        buffer.fill(0);
      }
    },
    set: (service, account, value) => {
      if (!value || service.includes('\0') || account.includes('\0')) return false;
      const serviceBuf = cstring(service);
      const accountBuf = cstring(account);
      const valueBuf = Buffer.from(value, 'utf8');
      try {
        return (
          mcp_keychain_set(ptr(serviceBuf), ptr(accountBuf), ptr(valueBuf), valueBuf.length) === 0
        );
      } finally {
        valueBuf.fill(0);
      }
    },
  };
};

const LOGIN_STATUS_ERRORS: Record<number, string> = {
  [-1]: 'Login startup requires the signed release on macOS 13 or newer.',
  2: 'Approve MCP Gateway under System Settings > General > Login Items.',
  3: 'macOS could not locate this app for login startup.',
};

class MacLoginManager implements LoginManager {
  private occurrence = 0;
  private lastStatusError: string | null = null;
  private operationError: string | null = null;
  private requestedState: 0 | 1 | undefined;
  constructor(private readonly symbols: NativeLibrary['symbols']) {}

  status(): LoginStatus {
    const status = this.symbols.mcp_login_status();
    // Pending approval is disabled, but is not a completed unregister operation.
    if (status === this.requestedState) this.operationError = null;
    const error = this.operationError ?? LOGIN_STATUS_ERRORS[status] ?? null;
    if (error !== this.lastStatusError) this.occurrence++;
    this.lastStatusError = error;
    return {
      enabled: status === 1,
      supported: status >= 0,
      error,
      ...(error ? { occurrenceId: `login-${this.occurrence}` } : {}),
    };
  }

  setEnabled(enabled: boolean) {
    this.occurrence++;
    this.operationError = null;
    if (!this.status().supported) {
      if (enabled)
        this.operationError =
          'Configuration saved, but login registration is unavailable in this build.';
      return this.status();
    }
    this.requestedState = enabled ? 1 : 0;
    if (this.symbols.mcp_login_set(this.requestedState) !== 0) {
      this.operationError =
        'Configuration saved, but macOS refused the login change. Check System Settings > General > Login Items, then save again.';
    } else if (this.symbols.mcp_login_status() !== this.requestedState) {
      this.operationError =
        'Configuration saved; macOS login status does not yet match. Check approval in System Settings > General > Login Items.';
    }
    return this.status();
  }
}

export const openNativeDesktop = (path: string) => {
  const { symbols } = getNativeLibrary(path);
  if (symbols.mcp_quit_signal_install() !== 0)
    throw new Error('Native Quit signal observation could not be installed.');
  const check = (status: number, message: string) => {
    if (status !== 0) throw new Error(`${message} (${status}).`);
  };
  return {
    login: new MacLoginManager(symbols) as LoginManager,
    quitSignal: () => symbols.mcp_quit_signal_requested() !== 0,
    preventIdleSleep: () => {
      const activity = symbols.mcp_begin_idle_sleep_assertion();
      if (!activity) throw new Error('macOS did not grant the idle sleep assertion.');
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        symbols.mcp_end_idle_sleep_assertion(activity);
      };
    },
    setMinimumWindowSize: (window: { ptr: Pointer | null }, width: number, height: number) => {
      if (!window.ptr) throw new Error('The window no longer exists.');
      check(
        symbols.mcp_window_set_min_content_size(window.ptr, width, height),
        'The native window minimum size was refused',
      );
    },
    startWindowDrag: (window: { ptr: Pointer | null }) => {
      if (window.ptr) symbols.mcp_window_start_drag(window.ptr);
    },
    openTrayIndicator: (glyphPath: string, size: number) => {
      const glyph = cstring(glyphPath);
      return (running: boolean) =>
        check(
          symbols.mcp_tray_set_running(glyph, size, running ? 1 : 0),
          'The tray indicator could not be updated',
        );
    },
    styleTrayMenu: () => {
      symbols.mcp_tray_style_menu();
    },
    readPreferredLanguages: () => {
      const buffer = Buffer.alloc(4096);
      const length = symbols.mcp_preferred_languages(ptr(buffer), buffer.length);
      if (length < 0) throw new Error(`The preferred languages could not be read (${length}).`);
      return buffer.toString('utf8', 0, length).split('\n').filter(Boolean);
    },
  };
};

export const installedIdentifier = (resourcesFolder: string) => {
  let identifier: unknown;
  try {
    identifier = JSON.parse(readFileSync(join(resourcesFolder, 'version.json'), 'utf8')).identifier;
  } catch (error) {
    throw new Error("The app's version.json is missing or invalid.", { cause: error });
  }
  if (identifier !== PRODUCTION_IDENTIFIER && identifier !== TEST_IDENTIFIER)
    throw new Error('Unsupported app identifier in version.json.');
  return identifier;
};

export const configurationDirectory = (
  configBase: string,
  identifier: typeof PRODUCTION_IDENTIFIER | typeof TEST_IDENTIFIER,
) => {
  if (!isAbsolute(configBase) || configBase.includes('\0'))
    throw new Error('Configuration base must be an absolute path.');
  return join(configBase, identifier === TEST_IDENTIFIER ? 'MCP Gateway Test' : 'MCP Gateway');
};

export const restoreWindow = (window: { unminimize(): void; show(): void; activate(): void }) => {
  window.unminimize();
  window.show();
  window.activate();
};
