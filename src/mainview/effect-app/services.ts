import { Context, Effect, Layer, Queue, Redacted, Stream } from 'effect';

import {
  type AppSnapshotRedacted,
  toRedactedSnapshot,
} from '@mcp-gateway/mainview/effect-app/schemas';
import type {
  AppClient,
  AppearancePreference,
  AppResult,
  AppRPC,
  AppSnapshot,
  MenuCommand,
} from '@mcp-gateway/shared/types';

export type RpcError = {
  readonly kind: 'rpc' | 'bridge';
  readonly code: string;
  readonly message: string;
};

export type RpcOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RpcError };

export const formatRpcError = (error: RpcError): string =>
  error.kind === 'rpc' ? `${error.code}: ${error.message}` : error.message;

export interface GatewayRpcBridge {
  readonly onSnapshotChanged?: (listener: (snapshot: AppSnapshot) => void) => () => void;
  readonly onMenuCommand?: (listener: (command: MenuCommand) => void) => () => void;
  readonly setUnsavedRawConfigChecker?: (checker: () => boolean) => void;
}

type RedactValue<T> = T extends AppSnapshot
  ? AppSnapshotRedacted
  : T extends { snapshot: AppSnapshot; importedCount: number }
    ? { readonly snapshot: AppSnapshotRedacted; readonly importedCount: number }
    : T;

type RedactParams<P> = P extends { text: string }
  ? Omit<P, 'text'> & { readonly text: Redacted.Redacted<string> }
  : P extends { servers: string[] }
    ? Omit<P, 'servers'> & { readonly servers: readonly string[] }
    : Readonly<P>;

type RpcMethod<R> = R extends { params: infer P; response: AppResult<infer T> }
  ? [P] extends [undefined]
    ? () => Effect.Effect<RpcOutcome<RedactValue<T>>>
    : (params: RedactParams<P>) => Effect.Effect<RpcOutcome<RedactValue<T>>>
  : never;

type GatewayRpcRequests = Omit<AppRPC['bun']['requests'], 'openSocialLink' | 'updatesRestart'>;

export type GatewayRpcShape = {
  readonly [K in keyof GatewayRpcRequests]: RpcMethod<GatewayRpcRequests[K]>;
} & {
  readonly updatesRestart: () => Effect.Effect<RpcOutcome<null>>;
  readonly subscribeSnapshot: Stream.Stream<AppSnapshotRedacted>;
  readonly subscribeMenuCommand: Stream.Stream<MenuCommand>;
  readonly setUnsavedRawConfigChecker: (checker: () => boolean) => Effect.Effect<void>;
};

const wrapCall = <T, U = T>(
  call: () => Promise<AppResult<T>>,
  mapValue?: (value: T) => U,
): Effect.Effect<RpcOutcome<U>> =>
  Effect.tryPromise({
    try: call,
    catch: () => ({
      kind: 'bridge' as const,
      code: 'BridgeError',
      message: 'Native bridge call failed',
    }),
  }).pipe(
    Effect.match({
      onSuccess: (result): RpcOutcome<U> =>
        result.ok
          ? { ok: true, value: mapValue ? mapValue(result.value) : (result.value as unknown as U) }
          : {
              ok: false,
              error: { kind: 'rpc', code: result.error.code, message: result.error.message },
            },
      onFailure: (error): RpcOutcome<U> => ({ ok: false, error }),
    }),
  );

const streamFromSubscribe = <A, B = A>(
  subscribe: ((listener: (value: A) => void) => () => void) | undefined,
  mapValue?: (value: A) => B,
): Stream.Stream<B> =>
  subscribe
    ? Stream.callback<B>(
        Effect.fnUntraced(function* (queue) {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              subscribe((value) =>
                Queue.offerUnsafe(queue, mapValue ? mapValue(value) : (value as unknown as B)),
              ),
            ),
            (unsubscribe) => Effect.sync(() => unsubscribe()),
          );
        }),
      )
    : Stream.never;

type RpcKeys = readonly (keyof GatewayRpcRequests)[];
const SNAP_KEYS = [
  'snapshot',
  'start',
  'stop',
  'dismissKeyReminder',
  'setLanguage',
  'setAppearance',
] as const satisfies RpcKeys;
const PASS_KEYS = [
  'confirmDiscard',
  'confirmDeleteServer',
  'testServer',
  'copyEndpoint',
  'copyClientConfig',
  'revealConfig',
  'openConfigInEditor',
  'dismissWhatsNew',
  'updatesCheck',
  'updatesInstall',
  'updatesSetAutomatic',
  'readLogs',
  'clearLogs',
] as const satisfies RpcKeys;
const TEST_UNAVAIL_KEYS = [
  'snapshot',
  'start',
  'stop',
  'saveConfig',
  'migrateKeys',
  'dismissKeyReminder',
  'importExternalServers',
  'updatesCheck',
  'updatesInstall',
  'updatesSetAutomatic',
  'setLanguage',
  'setAppearance',
] as const satisfies RpcKeys;
const TEST_NULL_KEYS = [
  'copyEndpoint',
  'copyClientConfig',
  'revealConfig',
  'openConfigInEditor',
  'dismissWhatsNew',
  'updatesRestart',
] as const satisfies readonly (keyof GatewayRpcShape)[];

export class GatewayRpc extends Context.Service<GatewayRpc, GatewayRpcShape>()(
  'mcp-gateway/GatewayRpc',
) {
  static readonly live = (client: AppClient, bridge: GatewayRpcBridge = {}) => {
    const forward =
      (key: keyof GatewayRpcRequests, map?: (v: AppSnapshot) => AppSnapshotRedacted) =>
      (params?: unknown) =>
        wrapCall(
          () => (client[key] as (p?: unknown) => Promise<AppResult<AppSnapshot>>)(params),
          map,
        );
    return Layer.succeed(GatewayRpc, {
      ...Object.fromEntries(SNAP_KEYS.map((k) => [k, forward(k, toRedactedSnapshot)])),
      ...Object.fromEntries(PASS_KEYS.map((k) => [k, forward(k)])),
      saveConfig: ({ text, expectedRevision }) =>
        wrapCall(
          () => client.saveConfig({ text: Redacted.value(text), expectedRevision }),
          toRedactedSnapshot,
        ),
      migrateKeys: ({ gateway, servers, expectedRevision }) =>
        wrapCall(
          () => client.migrateKeys({ gateway, servers: [...servers], expectedRevision }),
          toRedactedSnapshot,
        ),
      validateConfig: ({ text }) =>
        wrapCall(() => client.validateConfig({ text: Redacted.value(text) })),
      importExternalServers: (params) =>
        wrapCall(
          () => client.importExternalServers(params),
          ({ snapshot, importedCount }) => ({
            snapshot: toRedactedSnapshot(snapshot),
            importedCount,
          }),
        ),
      updatesRestart: () =>
        wrapCall(
          () => client.updatesRestart(),
          () => null,
        ),
      subscribeSnapshot: streamFromSubscribe(
        client.onSnapshotChanged ?? bridge.onSnapshotChanged,
        toRedactedSnapshot,
      ),
      subscribeMenuCommand: streamFromSubscribe(client.onMenuCommand ?? bridge.onMenuCommand),
      setUnsavedRawConfigChecker: (checker) =>
        Effect.sync(() => {
          bridge.setUnsavedRawConfigChecker?.(checker);
        }),
    } as GatewayRpcShape);
  };

  static readonly test = (overrides: Partial<GatewayRpcShape> = {}) => {
    const ok = <T>(value: T): Effect.Effect<RpcOutcome<T>> => Effect.succeed({ ok: true, value });
    const unavailable = <T>(): Effect.Effect<RpcOutcome<T>> =>
      Effect.succeed({
        ok: false,
        error: { kind: 'bridge', code: 'Unconfigured', message: 'Not configured in test' },
      });
    const okNull = () => ok(null);
    const okTrue = () => ok(true);
    const emptyLogs = () =>
      ok({ entries: [], cursor: 0, generation: 1, gap: false, hasMore: false });
    return Layer.succeed(GatewayRpc, {
      ...Object.fromEntries(TEST_UNAVAIL_KEYS.map((k) => [k, unavailable])),
      ...Object.fromEntries(TEST_NULL_KEYS.map((k) => [k, okNull])),
      validateConfig: () => ok({ issue: null }),
      confirmDiscard: okTrue,
      confirmDeleteServer: okTrue,
      testServer: () => ok({ protocolVersion: '2025-11-25' }),
      readLogs: emptyLogs,
      clearLogs: emptyLogs,
      subscribeSnapshot: Stream.never,
      subscribeMenuCommand: Stream.never,
      setUnsavedRawConfigChecker: () => Effect.void,
      ...overrides,
    } as GatewayRpcShape);
  };
}

export interface WindowEnvShape {
  readonly initialLanguages: () => Effect.Effect<readonly string[]>;
  readonly appTitle: () => Effect.Effect<string>;
  readonly syncLang: (tag: string) => Effect.Effect<void>;
  readonly syncAppearance: (preference: AppearancePreference) => Effect.Effect<void>;
  readonly subscribeColorScheme: Stream.Stream<'light' | 'dark'>;
  readonly scrollMainTop: () => Effect.Effect<void>;
}

const getDoc = () => (typeof document === 'undefined' ? null : document);
const darkMedia = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

export class WindowEnv extends Context.Service<WindowEnv, WindowEnvShape>()(
  'mcp-gateway/WindowEnv',
) {
  static readonly live = Layer.succeed(WindowEnv, {
    initialLanguages: () =>
      Effect.sync(() =>
        typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language]),
      ),
    appTitle: () => Effect.sync(() => getDoc()?.title || 'MCP Gateway'),
    syncLang: (tag) =>
      Effect.sync(() => {
        const doc = getDoc();
        if (doc) doc.documentElement.lang = tag;
      }),
    syncAppearance: (preference) =>
      Effect.sync(() => {
        const doc = getDoc();
        if (doc)
          doc.documentElement.dataset.appearance =
            preference === 'system' ? (darkMedia()?.matches ? 'dark' : 'light') : preference;
      }),
    subscribeColorScheme: streamFromSubscribe<'light' | 'dark'>((listener) => {
      const media = darkMedia();
      if (!media) return () => {};
      const onChange = () => listener(media.matches ? 'dark' : 'light');
      media.addEventListener?.('change', onChange);
      return () => media.removeEventListener?.('change', onChange);
    }),
    scrollMainTop: () =>
      Effect.sync(() => {
        const main = getDoc()?.querySelector<HTMLElement>('main[data-tab]');
        if (main) main.scrollTop = 0;
      }),
  });

  static readonly test = (overrides: Partial<WindowEnvShape> = {}) =>
    Layer.succeed(WindowEnv, {
      initialLanguages: () => Effect.succeed(['en']),
      appTitle: () => Effect.succeed('MCP Gateway'),
      syncLang: () => Effect.void,
      syncAppearance: () => Effect.void,
      subscribeColorScheme: Stream.never,
      scrollMainTop: () => Effect.void,
      ...overrides,
    });
}
