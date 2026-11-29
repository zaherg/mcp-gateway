import { assert, describe, it } from '@effect/vitest';
import { Effect, Exit, Fiber, Queue, Redacted, Scope, Stream } from 'effect';

import { formatRpcError, GatewayRpc, WindowEnv } from '@mcp-gateway/mainview/effect-app/services';
import type { AppClient, AppSnapshot, MenuCommand } from '@mcp-gateway/shared/types';
import { createMockAppClient, makeSnapshot } from '../helpers/mainview';

const withGlobalOverrides = async <T>(
  overrides: Record<string, unknown>,
  run: () => Promise<T>,
): Promise<T> => {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: overrides[key],
    });
  }
  try {
    return await run();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Object.defineProperty(globalThis, key, desc);
      }
    }
  }
};

describe('effect-app services', () => {
  it('formatRpcError prefixes rpc errors with code and returns bridge messages raw', () => {
    assert.strictEqual(
      formatRpcError({ kind: 'rpc', code: 'InvalidConfig', message: 'Bad port' }),
      'InvalidConfig: Bad port',
    );
    assert.strictEqual(
      formatRpcError({ kind: 'bridge', code: 'BridgeError', message: 'Native bridge call failed' }),
      'Native bridge call failed',
    );
  });

  it('GatewayRpc.live wraps ok: false as rpc error and rejected promises as bridge error', async () => {
    const bundle = createMockAppClient(makeSnapshot(), {
      start: async () => ({
        ok: false,
        error: { code: 'ListenerFailure', message: 'Port 8787 busy' },
      }),
      stop: async () => {
        throw new Error('Socket disconnected');
      },
    });

    const [startRes, stopRes] = await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GatewayRpc;
        return [yield* rpc.start(), yield* rpc.stop()] as const;
      }).pipe(Effect.provide(GatewayRpc.live(bundle.client))),
    );

    assert.deepStrictEqual(startRes, {
      ok: false,
      error: { kind: 'rpc', code: 'ListenerFailure', message: 'Port 8787 busy' },
    });
    assert.deepStrictEqual(stopRes, {
      ok: false,
      error: { kind: 'bridge', code: 'BridgeError', message: 'Native bridge call failed' },
    });
  });

  it('GatewayRpc.live forwards every RPC method, redacts snapshot outputs, unwraps Redacted inputs, and invokes setUnsavedRawConfigChecker', async () => {
    const bundle = createMockAppClient(makeSnapshot({ revision: 'rev-1' }));
    const receivedCheckers: Array<() => boolean> = [];

    const layer = GatewayRpc.live(bundle.client, {
      setUnsavedRawConfigChecker: (checker) => {
        receivedCheckers.push(checker);
      },
    });

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GatewayRpc;
        // SNAP_KEYS
        const snap = yield* rpc.snapshot();
        const started = yield* rpc.start();
        const stopped = yield* rpc.stop();
        const dismissedKey = yield* rpc.dismissKeyReminder();
        const lang = yield* rpc.setLanguage({ preference: 'de_DE' });
        const app = yield* rpc.setAppearance({ preference: 'dark' });

        // PASS_KEYS
        const discard = yield* rpc.confirmDiscard();
        const delSrv = yield* rpc.confirmDeleteServer({ name: 'bear' });
        const tested = yield* rpc.testServer({ name: 'bear', expectedRevision: 'rev-1' });
        const copyEp = yield* rpc.copyEndpoint({ name: 'bear' });
        const copyCfg = yield* rpc.copyClientConfig({ name: 'bear', redact: true });
        const reveal = yield* rpc.revealConfig();
        const openEd = yield* rpc.openConfigInEditor();
        const dismissWN = yield* rpc.dismissWhatsNew();
        const updCheck = yield* rpc.updatesCheck();
        const updInstall = yield* rpc.updatesInstall();
        const updAuto = yield* rpc.updatesSetAutomatic({ automatic: false });
        const logs = yield* rpc.readLogs({ after: 0 });
        const cleared = yield* rpc.clearLogs();

        // Custom wrappers
        const saved = yield* rpc.saveConfig({
          text: Redacted.make('{"gateway":{},"mcpServers":{}}'),
          expectedRevision: 'rev-1',
        });
        const migrated = yield* rpc.migrateKeys({
          gateway: true,
          servers: ['bear'],
          expectedRevision: 'rev-2',
        });
        const validated = yield* rpc.validateConfig({ text: Redacted.make('{}') });
        const imported = yield* rpc.importExternalServers({ expectedRevision: 'rev-3' });
        const restarted = yield* rpc.updatesRestart();

        yield* rpc.setUnsavedRawConfigChecker(() => true);

        return {
          snap,
          started,
          stopped,
          dismissedKey,
          lang,
          app,
          discard,
          delSrv,
          tested,
          copyEp,
          copyCfg,
          reveal,
          openEd,
          dismissWN,
          updCheck,
          updInstall,
          updAuto,
          logs,
          cleared,
          saved,
          migrated,
          validated,
          imported,
          restarted,
        };
      }).pipe(Effect.provide(layer)),
    );

    // SNAP_KEYS redact configText
    assert.isTrue(results.snap.ok);
    if (results.snap.ok) assert.isTrue(Redacted.isRedacted(results.snap.value.gateway.configText));
    assert.isTrue(results.started.ok && results.started.value.gateway.running);
    assert.isTrue(results.stopped.ok && !results.stopped.value.gateway.running);
    assert.isTrue(results.dismissedKey.ok);
    assert.isTrue(results.lang.ok && results.lang.value.language.locale === 'de_DE');
    assert.isTrue(results.app.ok && results.app.value.appearance === 'dark');

    // PASS_KEYS
    assert.deepStrictEqual(results.discard, { ok: true, value: true });
    assert.deepStrictEqual(results.delSrv, { ok: true, value: true });
    assert.deepStrictEqual(results.tested, { ok: true, value: { protocolVersion: '2025-11-25' } });
    assert.deepStrictEqual(results.copyEp, { ok: true, value: null });
    assert.deepStrictEqual(results.copyCfg, { ok: true, value: null });
    assert.deepStrictEqual(results.reveal, { ok: true, value: null });
    assert.deepStrictEqual(results.openEd, { ok: true, value: null });
    assert.deepStrictEqual(results.dismissWN, { ok: true, value: null });
    assert.isTrue(results.updCheck.ok);
    assert.isTrue(results.updInstall.ok && results.updInstall.value.phase === 'downloading');
    assert.isTrue(results.updAuto.ok && results.updAuto.value.automaticUpdates === false);
    assert.isTrue(results.logs.ok);
    assert.isTrue(results.cleared.ok);

    // Custom wrappers
    assert.isTrue(results.saved.ok);
    assert.strictEqual(bundle.calls.saveConfig[0]?.text, '{"gateway":{},"mcpServers":{}}');
    assert.isTrue(results.migrated.ok);
    assert.deepStrictEqual(bundle.calls.migrateKeys[0], {
      gateway: true,
      servers: ['bear'],
      expectedRevision: 'rev-2',
    });
    assert.deepStrictEqual(results.validated, { ok: true, value: { issue: null } });
    assert.strictEqual(bundle.calls.validateConfig[0]?.text, '{}');
    assert.isTrue(results.imported.ok);
    if (results.imported.ok) {
      assert.strictEqual(results.imported.value.importedCount, 2);
      assert.isTrue(Redacted.isRedacted(results.imported.value.snapshot.gateway.configText));
    }
    assert.deepStrictEqual(results.restarted, { ok: true, value: null });

    assert.strictEqual(receivedCheckers.length, 1);
    assert.strictEqual(receivedCheckers[0]?.(), true);

    // Safe no-op when bridge omits setUnsavedRawConfigChecker
    await Effect.runPromise(
      Effect.flatMap(GatewayRpc, (rpc) => rpc.setUnsavedRawConfigChecker(() => false)).pipe(
        Effect.provide(GatewayRpc.live(bundle.client)),
      ),
    );
  });

  it('GatewayRpc.live falls back to bridge subscribers, unsubscribes on scope release, and uses Stream.never when absent', async () => {
    const bundle = createMockAppClient(makeSnapshot());
    const clientWithoutSubs: AppClient = {
      ...bundle.client,
      onSnapshotChanged: undefined,
      onMenuCommand: undefined,
    };

    // 1. Bridge fallback + unsubscribe cleanup on scope release
    let snapListener: ((s: AppSnapshot) => void) | null = null;
    let menuListener: ((c: MenuCommand) => void) | null = null;
    let snapUnsubs = 0;
    let menuUnsubs = 0;

    const bridgeLayer = GatewayRpc.live(clientWithoutSubs, {
      onSnapshotChanged: (listener) => {
        snapListener = listener;
        return () => {
          snapUnsubs += 1;
          snapListener = null;
        };
      },
      onMenuCommand: (listener) => {
        menuListener = listener;
        return () => {
          menuUnsubs += 1;
          menuListener = null;
        };
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GatewayRpc;
        const scope = yield* Scope.make();
        const snapQueue = yield* Queue.unbounded<string>();
        const menuQueue = yield* Queue.unbounded<MenuCommand>();

        const snapFiber = yield* rpc.subscribeSnapshot.pipe(
          Stream.runForEach((snap) => Queue.offer(snapQueue, snap.gateway.revision)),
          Effect.forkIn(scope),
        );
        const menuFiber = yield* rpc.subscribeMenuCommand.pipe(
          Stream.runForEach((cmd) => Queue.offer(menuQueue, cmd)),
          Effect.forkIn(scope),
        );

        // Allow fibers to attach listeners
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.isNotNull(snapListener);
        assert.isNotNull(menuListener);
        snapListener?.(makeSnapshot({ revision: 'rev-pushed' }));
        menuListener?.('tab:logs');

        const rev = yield* Queue.take(snapQueue);
        const cmd = yield* Queue.take(menuQueue);
        assert.strictEqual(rev, 'rev-pushed');
        assert.strictEqual(cmd, 'tab:logs');

        yield* Scope.close(scope, Exit.void);
        yield* Fiber.await(snapFiber);
        yield* Fiber.await(menuFiber);
      }).pipe(Effect.provide(bridgeLayer)),
    );

    assert.strictEqual(snapUnsubs, 1);
    assert.strictEqual(menuUnsubs, 1);

    // 2. Missing both client and bridge subscribers -> Stream.never (interrupted cleanly without emitting)
    const neverLayer = GatewayRpc.live(clientWithoutSubs, {});
    const neverExit = await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GatewayRpc;
        const fiber = yield* Stream.runCollect(rpc.subscribeSnapshot).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }).pipe(Effect.provide(neverLayer)),
    );
    assert.isTrue(Exit.isFailure(neverExit));
  });

  it('GatewayRpc.test provides safe defaults and supports overrides', async () => {
    const [snapRes, revealRes, confirmRes, validateRes, testRes, logsRes] = await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GatewayRpc;
        return [
          yield* rpc.snapshot(),
          yield* rpc.revealConfig(),
          yield* rpc.confirmDiscard(),
          yield* rpc.validateConfig({ text: Redacted.make('{}') }),
          yield* rpc.testServer({ name: 'bear', expectedRevision: 'rev-1' }),
          yield* rpc.readLogs({ after: 0 }),
        ] as const;
      }).pipe(Effect.provide(GatewayRpc.test())),
    );

    assert.isFalse(snapRes.ok);
    if (!snapRes.ok) assert.strictEqual(snapRes.error.code, 'Unconfigured');
    assert.deepStrictEqual(revealRes, { ok: true, value: null });
    assert.deepStrictEqual(confirmRes, { ok: true, value: true });
    assert.deepStrictEqual(validateRes, { ok: true, value: { issue: null } });
    assert.deepStrictEqual(testRes, { ok: true, value: { protocolVersion: '2025-11-25' } });
    assert.isTrue(logsRes.ok && logsRes.value.entries.length === 0);
  });

  it('WindowEnv.live handles navigator/document/matchMedia presence, fallbacks, syncAppearance, scrollMainTop, and subscribeColorScheme teardown', async () => {
    // 1. All browser globals absent (SSR / Node environment)
    await withGlobalOverrides(
      { navigator: undefined, document: undefined, window: undefined },
      async () => {
        const [langs, title] = await Effect.runPromise(
          Effect.gen(function* () {
            const env = yield* WindowEnv;
            const initial = yield* env.initialLanguages();
            const t = yield* env.appTitle();
            yield* env.syncLang('en-US');
            yield* env.syncAppearance('system');
            yield* env.scrollMainTop();

            // subscribeColorScheme with no window/matchMedia exits cleanly when interrupted
            const fiber = yield* Stream.runCollect(env.subscribeColorScheme).pipe(Effect.forkChild);
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(fiber);
            return [initial, t] as const;
          }).pipe(Effect.provide(WindowEnv.live)),
        );
        assert.deepStrictEqual(langs, []);
        assert.strictEqual(title, 'MCP Gateway');
      },
    );

    // 2. navigator.languages undefined falls back to [navigator.language], empty document.title falls back to 'MCP Gateway'
    const fakeMain = { scrollTop: 250 };
    const fakeDoc = {
      title: '',
      documentElement: { lang: '', dataset: {} as Record<string, string> },
      querySelector: (selector: string) => (selector === 'main[data-tab]' ? fakeMain : null),
    };
    let changeHandler: (() => void) | null = null;
    let removedHandler = false;
    const mediaQuery = {
      matches: true,
      addEventListener: (event: string, fn: () => void) => {
        if (event === 'change') changeHandler = fn;
      },
      removeEventListener: (event: string, fn: () => void) => {
        if (event === 'change' && fn === changeHandler) {
          removedHandler = true;
          changeHandler = null;
        }
      },
    };

    await withGlobalOverrides(
      {
        navigator: { languages: undefined, language: 'fr-FR' },
        document: fakeDoc,
        window: { matchMedia: () => mediaQuery },
      },
      async () => {
        const res = await Effect.runPromise(
          Effect.gen(function* () {
            const env = yield* WindowEnv;
            const fallbackLangs = yield* env.initialLanguages();
            const fallbackTitle = yield* env.appTitle();
            fakeDoc.title = 'Custom Gateway';
            const customTitle = yield* env.appTitle();

            yield* env.syncLang('fr-FR');
            assert.strictEqual(fakeDoc.documentElement.lang, 'fr-FR');

            yield* env.syncAppearance('light');
            assert.strictEqual(fakeDoc.documentElement.dataset.appearance, 'light');
            yield* env.syncAppearance('dark');
            assert.strictEqual(fakeDoc.documentElement.dataset.appearance, 'dark');
            mediaQuery.matches = true;
            yield* env.syncAppearance('system');
            assert.strictEqual(fakeDoc.documentElement.dataset.appearance, 'dark');
            mediaQuery.matches = false;
            yield* env.syncAppearance('system');
            assert.strictEqual(fakeDoc.documentElement.dataset.appearance, 'light');

            yield* env.scrollMainTop();
            assert.strictEqual(fakeMain.scrollTop, 0);

            // Subscribe to color scheme changes and verify teardown calls removeEventListener
            const scope = yield* Scope.make();
            const received = yield* Queue.unbounded<'light' | 'dark'>();
            const fiber = yield* env.subscribeColorScheme.pipe(
              Stream.runForEach((scheme) => Queue.offer(received, scheme)),
              Effect.forkIn(scope),
            );
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;

            assert.isNotNull(changeHandler);
            mediaQuery.matches = true;
            changeHandler?.();
            mediaQuery.matches = false;
            changeHandler?.();

            const first = yield* Queue.take(received);
            const second = yield* Queue.take(received);

            yield* Scope.close(scope, Exit.void);
            yield* Fiber.await(fiber);
            return { fallbackLangs, fallbackTitle, customTitle, first, second };
          }).pipe(Effect.provide(WindowEnv.live)),
        );

        assert.deepStrictEqual(res.fallbackLangs, ['fr-FR']);
        assert.strictEqual(res.fallbackTitle, 'MCP Gateway');
        assert.strictEqual(res.customTitle, 'Custom Gateway');
        assert.strictEqual(res.first, 'dark');
        assert.strictEqual(res.second, 'light');
        assert.isTrue(removedHandler);
      },
    );

    // 3. navigator.languages present and window without matchMedia -> syncAppearance('system') resolves to 'light'
    await withGlobalOverrides(
      {
        navigator: { languages: ['de-DE', 'en-US'], language: 'en-US' },
        document: fakeDoc,
        window: {},
      },
      async () => {
        const langs = await Effect.runPromise(
          Effect.gen(function* () {
            const env = yield* WindowEnv;
            yield* env.syncAppearance('system');
            return yield* env.initialLanguages();
          }).pipe(Effect.provide(WindowEnv.live)),
        );
        assert.deepStrictEqual(langs, ['de-DE', 'en-US']);
        assert.strictEqual(fakeDoc.documentElement.dataset.appearance, 'light');
      },
    );
  });
});
