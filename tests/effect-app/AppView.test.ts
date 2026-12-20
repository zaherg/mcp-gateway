import { type Command, Component } from '@effect/ui';
import { Story } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { type Context, Effect, Layer, Redacted } from 'effect';

import {
  AppMessage,
  AppView,
  BootstrapWindow,
  ExpireUpToDateNote,
  GatewayOpActionSchema,
  RpcQuerySchema,
  RunGatewayOperation,
  RunRpcQuery,
  RunUpdateOperation,
  SyncSideEffect,
  UpdateOpActionSchema,
} from '@mcp-gateway/mainview/effect-app/AppView';
import { computeDerivedState } from '@mcp-gateway/mainview/effect-app/logic';
import {
  type AppSnapshotRedacted,
  toRedactedSnapshot,
} from '@mcp-gateway/mainview/effect-app/schemas';
import { GatewayRpc, type RpcOutcome, WindowEnv } from '@mcp-gateway/mainview/effect-app/services';
import { bearPreset, emptyEditor } from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import { GatewayMutation } from '@mcp-gateway/mainview/effect-settings/services';
import { type Locale, translator } from '@mcp-gateway/shared/i18n';
import type { AppearancePreference } from '@mcp-gateway/shared/types';

const t = translator('en_US');

const makeSnapshot = (
  overrides: {
    revision?: string;
    running?: boolean;
    configText?: string;
    configError?: AppSnapshotRedacted['gateway']['configError'];
    updatePhase?: AppSnapshotRedacted['update']['phase'];
    updateSupported?: boolean;
    operationalError?: AppSnapshotRedacted['gateway']['operationalError'];
    locale?: Locale;
    appearance?: AppearancePreference;
  } = {},
): AppSnapshotRedacted =>
  toRedactedSnapshot({
    gateway: {
      configPath: '/Users/test/.mcp-gateway/mcp.json',
      configFormat: 'json',
      configText:
        overrides.configText ??
        JSON.stringify({
          gateway: { host: '127.0.0.1', port: 8787, token: 'a'.repeat(32) },
          mcpServers: { bear: { command: '/usr/bin/bear', args: ['mcp'] } },
        }),
      revision: overrides.revision ?? 'rev-1',
      running: overrides.running ?? false,
      interfaces: [{ name: 'lo0', address: '127.0.0.1', netmask: '255.0.0.0', kind: 'loopback' }],
      network: 'loopback',
      keyMigration: { gateway: true, servers: ['bear'] },
      servers: [],
      configError: overrides.configError ?? null,
      operationalError: overrides.operationalError ?? null,
    },
    login: { supported: true, enabled: false, error: null },
    update: {
      supported: overrides.updateSupported ?? true,
      automaticUpdates: true,
      installedVersion: '1.0.0',
      availableVersion: null,
      phase: overrides.updatePhase ?? 'idle',
      error: null,
      checkedAt: null,
    },
    keyReminder: false,
    language: {
      preference: overrides.locale ?? 'system',
      locale: overrides.locale ?? 'en_US',
      system: 'en_US',
      available: ['en_US', 'de_DE'],
    },
    appearance: overrides.appearance ?? 'system',
  });

const startLoadedStory = (snap: AppSnapshotRedacted) => {
  const story = Story.start(AppView, {});
  story.resolve(
    BootstrapWindow,
    AppMessage.Bootstrapped({ locale: 'en_US', title: 'MCP Gateway' }),
  );
  story.resolve(SyncSideEffect, Component.noop);
  story.resolve(
    RunRpcQuery,
    AppMessage.InitialSnapshotLoaded({
      startedGeneration: 0,
      startedEditSeq: 0,
      snapshot: snap,
      error: null,
    }),
  );
  return story;
};

const pendingCommands = (story: ReturnType<typeof Story.start>) =>
  story.pending.map((entry) => ({
    name: entry.command.name,
    args: entry.command.args as Record<string, unknown>,
  }));

const pendingByName = (story: ReturnType<typeof Story.start>, name: string) =>
  pendingCommands(story).filter((entry) => entry.name === name);

const ok = <T>(value: T): Effect.Effect<RpcOutcome<T>> => Effect.succeed({ ok: true, value });
const rpcFail = (message: string, code = 'RpcError'): Effect.Effect<RpcOutcome<never>> =>
  Effect.succeed({ ok: false, error: { kind: 'rpc', code, message } });
const bridgeFail = (message: string): Effect.Effect<RpcOutcome<never>> =>
  Effect.succeed({ ok: false, error: { kind: 'bridge', code: 'BridgeError', message } });

const invokeCommand = <Id, Args, A>(
  tag: Context.Service<Id, (args: Args) => Effect.Effect<A, never, Command.FrameworkService>>,
  args: Args,
  layer: Layer.Layer<Id>,
): Effect.Effect<A> =>
  Effect.flatMap(tag, (fn) => fn(args)).pipe(Effect.provide(layer)) as Effect.Effect<A>;

describe('AppView command service layers', () => {
  it.effect('BootstrapWindow resolves locale/title and syncs lang + system appearance', () =>
    Effect.gen(function* () {
      const syncedLangs: string[] = [];
      const syncedAppearances: AppearancePreference[] = [];
      const layer = BootstrapWindow.layer.pipe(
        Layer.provide(
          WindowEnv.test({
            initialLanguages: () => Effect.succeed(['de-DE', 'en-US']),
            appTitle: () => Effect.succeed('Custom Gateway'),
            syncLang: (tag) =>
              Effect.sync(() => {
                syncedLangs.push(tag);
              }),
            syncAppearance: (pref) =>
              Effect.sync(() => {
                syncedAppearances.push(pref);
              }),
          }),
        ),
      );

      const msg = yield* invokeCommand(BootstrapWindow, {}, layer);
      assert.deepStrictEqual(
        msg,
        AppMessage.Bootstrapped({ locale: 'de_DE', title: 'Custom Gateway' }),
      );
      assert.deepStrictEqual(syncedLangs, ['de-DE']);
      assert.deepStrictEqual(syncedAppearances, ['system']);
    }),
  );

  it.effect(
    'RunGatewayOperation dispatches every GatewayOpAction and maps success, invalid language, rpc, and bridge errors',
    () =>
      Effect.gen(function* () {
        const snap = makeSnapshot({ revision: 'rev-2' });
        const called: Array<{ op: string; arg?: unknown }> = [];
        const record =
          <T>(op: string, out: Effect.Effect<RpcOutcome<T>>) =>
          (arg?: unknown) =>
            Effect.suspend(() => {
              called.push(arg === undefined ? { op } : { op, arg });
              return out;
            });

        const baseRpc = GatewayRpc.test({
          start: record('start', ok(snap)),
          stop: record('stop', ok(snap)),
          saveConfig: record('saveConfig', ok(snap)),
          openSocialLink: record('openSocialLink', ok(null)),
          revealConfig: record('revealConfig', ok(null)),
          openConfigInEditor: record('openConfigInEditor', ok(null)),
          dismissKeyReminder: record('dismissKeyReminder', ok(snap)),
          migrateKeys: record('migrateKeys', ok(snap)),
          setLanguage: record('setLanguage', ok(snap)),
          setAppearance: record('setAppearance', ok(snap)),
          updatesRestart: record('updatesRestart', ok(null)),
        });
        const layer = RunGatewayOperation.layer.pipe(Layer.provide(baseRpc));
        const run = (
          action: typeof GatewayOpActionSchema.Type,
          extra: {
            saved?: boolean;
            draft?: boolean;
            startedEditSeq?: number;
            submittedText?: Redacted.Redacted<string> | null;
          } = {},
        ) =>
          invokeCommand(
            RunGatewayOperation,
            {
              action,
              saved: extra.saved ?? false,
              draft: extra.draft ?? false,
              startedEditSeq: extra.startedEditSeq ?? 3,
              submittedText: extra.submittedText ?? null,
            },
            layer,
          );

        const startMsg = yield* run(GatewayOpActionSchema.Start());
        assert.strictEqual(startMsg._tag, 'GatewayOpFinished');
        if (startMsg._tag === 'GatewayOpFinished') {
          assert.strictEqual(startMsg.snapshot, snap);
          assert.isNull(startMsg.error);
          assert.isFalse(startMsg.closeEditorOnSuccess);
          assert.isFalse(startMsg.keyMigrationOp);
        }

        yield* run(GatewayOpActionSchema.Stop());

        const text = Redacted.make('{"ok":true}');
        const saveMsg = yield* run(
          GatewayOpActionSchema.SaveConfig({
            text,
            expectedRevision: 'rev-1',
            closeEditorOnSuccess: true,
          }),
          { saved: true, draft: true, submittedText: text },
        );
        if (saveMsg._tag === 'GatewayOpFinished') {
          assert.isTrue(saveMsg.closeEditorOnSuccess);
          assert.isTrue(saveMsg.saved);
          assert.isTrue(saveMsg.draft);
          assert.strictEqual(saveMsg.submittedText, text);
          assert.strictEqual(saveMsg.snapshot, snap);
        }

        const migrateMsg = yield* run(
          GatewayOpActionSchema.MigrateKeys({
            gateway: true,
            servers: ['bear'],
            expectedRevision: 'rev-1',
          }),
        );
        if (migrateMsg._tag === 'GatewayOpFinished') {
          assert.isTrue(migrateMsg.keyMigrationOp);
          assert.strictEqual(migrateMsg.snapshot, snap);
        }

        const langValid = yield* run(GatewayOpActionSchema.SetLanguage({ preference: 'de_DE' }));
        if (langValid._tag === 'GatewayOpFinished') {
          assert.strictEqual(langValid.snapshot, snap);
        }
        yield* run(GatewayOpActionSchema.SetLanguage({ preference: 'system' }));

        const callsBeforeInvalidLang = called.length;
        const langInvalid = yield* run(GatewayOpActionSchema.SetLanguage({ preference: 'zz_ZZ' }));
        assert.strictEqual(called.length, callsBeforeInvalidLang);
        if (langInvalid._tag === 'GatewayOpFinished') {
          assert.isNull(langInvalid.snapshot);
          assert.isNull(langInvalid.error);
        }

        yield* run(GatewayOpActionSchema.SetAppearance({ preference: 'dark' }));
        yield* run(GatewayOpActionSchema.DismissKeyReminder());

        const socialMsg = yield* run(GatewayOpActionSchema.OpenSocialLink({ target: 'docs' }));
        if (socialMsg._tag === 'GatewayOpFinished') {
          assert.isNull(socialMsg.snapshot);
          assert.isNull(socialMsg.error);
        }

        const revealMsg = yield* run(GatewayOpActionSchema.RevealConfig());
        if (revealMsg._tag === 'GatewayOpFinished') {
          assert.isNull(revealMsg.snapshot);
          assert.isNull(revealMsg.error);
        }

        yield* run(GatewayOpActionSchema.OpenConfigInEditor());
        yield* run(GatewayOpActionSchema.UpdatesRestart());

        assert.deepStrictEqual(
          called.map((entry) => entry.op),
          [
            'start',
            'stop',
            'saveConfig',
            'migrateKeys',
            'setLanguage',
            'setLanguage',
            'setAppearance',
            'dismissKeyReminder',
            'openSocialLink',
            'revealConfig',
            'openConfigInEditor',
            'updatesRestart',
          ],
        );

        // RPC error and bridge error mapping
        const errLayer = RunGatewayOperation.layer.pipe(
          Layer.provide(
            GatewayRpc.test({
              start: () => rpcFail('Disk full'),
              stop: () => bridgeFail('IPC offline'),
            }),
          ),
        );
        const rpcErrMsg = yield* invokeCommand(
          RunGatewayOperation,
          {
            action: GatewayOpActionSchema.Start(),
            saved: false,
            draft: false,
            startedEditSeq: 0,
            submittedText: null,
          },
          errLayer,
        );
        if (rpcErrMsg._tag === 'GatewayOpFinished') {
          assert.deepStrictEqual(rpcErrMsg.error, { kind: 'rpc', message: 'RpcError: Disk full' });
          assert.isNull(rpcErrMsg.snapshot);
        }

        const bridgeErrMsg = yield* invokeCommand(
          RunGatewayOperation,
          {
            action: GatewayOpActionSchema.Stop(),
            saved: false,
            draft: false,
            startedEditSeq: 0,
            submittedText: null,
          },
          errLayer,
        );
        if (bridgeErrMsg._tag === 'GatewayOpFinished') {
          assert.deepStrictEqual(bridgeErrMsg.error, { kind: 'bridge', message: 'IPC offline' });
          assert.isNull(bridgeErrMsg.snapshot);
        }
      }),
  );

  it.effect('RunUpdateOperation handles Check, Install, SetAutomatic and error outcomes', () =>
    Effect.gen(function* () {
      const update = makeSnapshot({ updatePhase: 'available' }).update;
      let automaticArg: boolean | null = null;
      const okLayer = RunUpdateOperation.layer.pipe(
        Layer.provide(
          GatewayRpc.test({
            updatesCheck: () => ok(update),
            updatesInstall: () => ok({ ...update, phase: 'downloading' }),
            updatesSetAutomatic: ({ automatic }) =>
              Effect.sync(() => {
                automaticArg = automatic;
                return { ok: true as const, value: { ...update, automaticUpdates: automatic } };
              }),
          }),
        ),
      );
      const runOk = (action: typeof UpdateOpActionSchema.Type) =>
        invokeCommand(RunUpdateOperation, { action }, okLayer);

      const checkMsg = yield* runOk(UpdateOpActionSchema.Check());
      assert.deepStrictEqual(
        checkMsg,
        AppMessage.UpdateOpFinished({ update, error: null, checked: true }),
      );

      const installMsg = yield* runOk(UpdateOpActionSchema.Install());
      assert.deepStrictEqual(
        installMsg,
        AppMessage.UpdateOpFinished({
          update: { ...update, phase: 'downloading' },
          error: null,
          checked: false,
        }),
      );

      const autoMsg = yield* runOk(UpdateOpActionSchema.SetAutomatic({ automatic: false }));
      assert.strictEqual(automaticArg, false);
      assert.deepStrictEqual(
        autoMsg,
        AppMessage.UpdateOpFinished({
          update: { ...update, automaticUpdates: false },
          error: null,
          checked: false,
        }),
      );

      const failLayer = RunUpdateOperation.layer.pipe(
        Layer.provide(
          GatewayRpc.test({
            updatesCheck: () => rpcFail('Update feed unreachable'),
            updatesInstall: () => bridgeFail('Native crash'),
          }),
        ),
      );
      const rpcErr = yield* invokeCommand(
        RunUpdateOperation,
        { action: UpdateOpActionSchema.Check() },
        failLayer,
      );
      assert.deepStrictEqual(
        rpcErr,
        AppMessage.UpdateOpFinished({
          update: null,
          error: { kind: 'rpc', message: 'RpcError: Update feed unreachable' },
          checked: true,
        }),
      );

      const bridgeErr = yield* invokeCommand(
        RunUpdateOperation,
        { action: UpdateOpActionSchema.Install() },
        failLayer,
      );
      assert.deepStrictEqual(
        bridgeErr,
        AppMessage.UpdateOpFinished({
          update: null,
          error: { kind: 'bridge', message: 'Native crash' },
          checked: false,
        }),
      );
    }),
  );

  it.effect('RunRpcQuery handles all queries for success, cancel, and error paths', () =>
    Effect.gen(function* () {
      const snap = makeSnapshot({ revision: 'rev-q' });
      const okLayer = RunRpcQuery.layer.pipe(
        Layer.provide(
          GatewayRpc.test({
            snapshot: () => ok(snap),
            confirmDiscard: () => ok(true),
            confirmDeleteServer: ({ name }) => ok(name === 'bear'),
          }),
        ),
      );
      const runOk = (query: typeof RpcQuerySchema.Type) =>
        invokeCommand(RunRpcQuery, { query }, okLayer);

      assert.deepStrictEqual(
        yield* runOk(
          RpcQuerySchema.LoadInitialSnapshot({ startedGeneration: 2, startedEditSeq: 5 }),
        ),
        AppMessage.InitialSnapshotLoaded({
          startedGeneration: 2,
          startedEditSeq: 5,
          snapshot: snap,
          error: null,
        }),
      );
      assert.deepStrictEqual(
        yield* runOk(RpcQuerySchema.ReloadFromMenu()),
        AppMessage.ReloadFromMenuFinished({ snapshot: snap }),
      );
      assert.deepStrictEqual(
        yield* runOk(RpcQuerySchema.ConfirmDiscard({ purpose: 'discardRaw' })),
        AppMessage.DiscardConfirmed({ purpose: 'discardRaw', confirmed: true, error: null }),
      );
      assert.deepStrictEqual(
        yield* runOk(RpcQuerySchema.ConfirmDeleteServer({ name: 'bear' })),
        AppMessage.DeleteServerConfirmed({ name: 'bear', confirmed: true }),
      );
      assert.deepStrictEqual(
        yield* runOk(RpcQuerySchema.ConfirmDeleteServer({ name: 'cancelled' })),
        AppMessage.DeleteServerConfirmed({ name: 'cancelled', confirmed: false }),
      );

      const errLayer = RunRpcQuery.layer.pipe(
        Layer.provide(
          GatewayRpc.test({
            snapshot: () => rpcFail('Snapshot failed'),
            confirmDiscard: () => bridgeFail('Dialog failed'),
            confirmDeleteServer: () => rpcFail('Delete confirm failed'),
          }),
        ),
      );
      const runErr = (query: typeof RpcQuerySchema.Type) =>
        invokeCommand(RunRpcQuery, { query }, errLayer);

      assert.deepStrictEqual(
        yield* runErr(
          RpcQuerySchema.LoadInitialSnapshot({ startedGeneration: 0, startedEditSeq: 0 }),
        ),
        AppMessage.InitialSnapshotLoaded({
          startedGeneration: 0,
          startedEditSeq: 0,
          snapshot: null,
          error: { kind: 'rpc', message: 'RpcError: Snapshot failed' },
        }),
      );
      assert.deepStrictEqual(
        yield* runErr(RpcQuerySchema.ReloadFromMenu()),
        AppMessage.ReloadFromMenuFinished({ snapshot: null }),
      );
      assert.deepStrictEqual(
        yield* runErr(RpcQuerySchema.ConfirmDiscard({ purpose: 'reloadMenu' })),
        AppMessage.DiscardConfirmed({
          purpose: 'reloadMenu',
          confirmed: false,
          error: { kind: 'bridge', message: 'Dialog failed' },
        }),
      );
      assert.deepStrictEqual(
        yield* runErr(RpcQuerySchema.ConfirmDeleteServer({ name: 'bear' })),
        AppMessage.DeleteServerConfirmed({ name: 'bear', confirmed: false }),
      );
    }),
  );

  it.effect('SyncSideEffect selectively runs only requested side effects', () =>
    Effect.gen(function* () {
      const checkerResults: boolean[] = [];
      const langs: string[] = [];
      const appearances: AppearancePreference[] = [];
      let scrollTopCount = 0;

      const layer = SyncSideEffect.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            GatewayRpc.test({
              setUnsavedRawConfigChecker: (fn) =>
                Effect.sync(() => {
                  checkerResults.push(fn());
                }),
            }),
            WindowEnv.test({
              syncLang: (tag) =>
                Effect.sync(() => {
                  langs.push(tag);
                }),
              syncAppearance: (pref) =>
                Effect.sync(() => {
                  appearances.push(pref);
                }),
              scrollMainTop: () =>
                Effect.sync(() => {
                  scrollTopCount += 1;
                }),
            }),
          ),
        ),
      );
      const run = (args: {
        unsavedDirty: boolean | null;
        langTag: string | null;
        appearance: AppearancePreference | null;
        scrollTop: boolean;
      }) => invokeCommand(SyncSideEffect, args, layer);

      // All-no-op args
      yield* run({
        unsavedDirty: null,
        langTag: null,
        appearance: null,
        scrollTop: false,
      });
      assert.deepStrictEqual(checkerResults, []);
      assert.deepStrictEqual(langs, []);
      assert.deepStrictEqual(appearances, []);
      assert.strictEqual(scrollTopCount, 0);

      // All enabled
      yield* run({
        unsavedDirty: true,
        langTag: 'de-DE',
        appearance: 'dark',
        scrollTop: true,
      });
      yield* run({
        unsavedDirty: false,
        langTag: null,
        appearance: null,
        scrollTop: false,
      });
      assert.deepStrictEqual(checkerResults, [true, false]);
      assert.deepStrictEqual(langs, ['de-DE']);
      assert.deepStrictEqual(appearances, ['dark']);
      assert.strictEqual(scrollTopCount, 1);
    }),
  );
});

describe('AppView Story tests', () => {
  it('loads initial snapshot, handles menu commands, and syncs unsaved checker on dirty edits', () => {
    const story = startLoadedStory(makeSnapshot({ revision: 'rev-1' }));

    assert.strictEqual(story.model.snapshot?.gateway.revision, 'rev-1');
    assert.strictEqual(story.model.doc?.revision, 'rev-1');
    assert.isFalse(story.model.doc?.dirty);

    // Menu command tab:raw-config switches to the Config tab
    story.send(AppMessage.MenuCommandReceived({ command: 'tab:raw-config' }));
    assert.strictEqual(story.model.tab, 'config');
    assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
      unsavedDirty: null,
      langTag: null,
      appearance: null,
      scrollTop: true,
    });
    story.resolve(SyncSideEffect, Component.noop);

    // Editing doc marks dirty and updates unsaved checker
    story.send(
      AppMessage.ChangedDoc({
        doc: { text: Redacted.make('{"edited":true}'), revision: 'rev-1', dirty: true },
      }),
    );
    assert.isTrue(story.model.doc?.dirty);
    assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
      unsavedDirty: true,
      langTag: null,
      appearance: null,
      scrollTop: false,
    });
    story.resolve(SyncSideEffect, Component.noop);

    // Menu gateway:reload prompts confirmDiscard when dirty
    story.send(AppMessage.MenuCommandReceived({ command: 'gateway:reload' }));
    story.resolve(
      RunRpcQuery,
      AppMessage.DiscardConfirmed({ purpose: 'reloadMenu', confirmed: true, error: null }),
    );
    const snap2 = makeSnapshot({ revision: 'rev-2' });
    story.resolve(RunRpcQuery, AppMessage.ReloadFromMenuFinished({ snapshot: snap2 }));
    assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
      unsavedDirty: false,
      langTag: null,
      appearance: null,
      scrollTop: false,
    });
    story.resolve(SyncSideEffect, Component.noop);
    assert.strictEqual(story.model.doc?.revision, 'rev-2');
    assert.isFalse(story.model.doc?.dirty);
  });

  it('handles Bootstrapped (before/after snapshot), InitialSnapshotLoaded errors/stale gen, SnapshotReceived, and SystemAppearanceChanged', () => {
    // 1. InitialSnapshotLoaded arrives before Bootstrapped -> Bootstrapped keeps snapshot locale
    const story = Story.start(AppView, {});
    story.resolve(SyncSideEffect, Component.noop);
    story.resolve(
      RunRpcQuery,
      AppMessage.InitialSnapshotLoaded({
        startedGeneration: 0,
        startedEditSeq: 0,
        snapshot: makeSnapshot({ locale: 'de_DE', appearance: 'dark' }),
        error: null,
      }),
    );
    assert.strictEqual(story.model.locale, 'de_DE');
    assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
      unsavedDirty: null,
      langTag: 'de-DE',
      appearance: 'dark',
      scrollTop: false,
    });
    story.resolve(SyncSideEffect, Component.noop);

    story.resolve(
      BootstrapWindow,
      AppMessage.Bootstrapped({ locale: 'en_US', title: 'Gateway Title' }),
    );
    assert.strictEqual(story.model.title, 'Gateway Title');
    assert.strictEqual(story.model.locale, 'de_DE');

    // 2. Stale InitialSnapshotLoaded generation is ignored
    story.send(AppMessage.RequestedStartGateway());
    assert.strictEqual(story.model.generation, 1);
    story.keepPending(RunGatewayOperation);
    story.send(
      AppMessage.InitialSnapshotLoaded({
        startedGeneration: 0,
        startedEditSeq: 0,
        snapshot: null,
        error: { kind: 'rpc', message: 'Stale error' },
      }),
    );
    assert.isNull(story.model.error);

    // 3. InitialSnapshotLoaded error branches (rpc, bridge, null snapshot)
    const errStory = Story.start(AppView, {});
    errStory.resolve(
      BootstrapWindow,
      AppMessage.Bootstrapped({ locale: 'en_US', title: 'MCP Gateway' }),
    );
    errStory.resolve(SyncSideEffect, Component.noop);
    errStory.resolve(
      RunRpcQuery,
      AppMessage.InitialSnapshotLoaded({
        startedGeneration: 0,
        startedEditSeq: 0,
        snapshot: null,
        error: { kind: 'rpc', message: 'Custom status error' },
      }),
    );
    assert.strictEqual(errStory.model.error, 'Custom status error');

    errStory.send(
      AppMessage.InitialSnapshotLoaded({
        startedGeneration: 0,
        startedEditSeq: 0,
        snapshot: null,
        error: { kind: 'bridge', message: 'IPC dropped' },
      }),
    );
    assert.strictEqual(errStory.model.error, t('app.statusUnavailable'));

    errStory.send(AppMessage.DismissedError());
    errStory.send(
      AppMessage.InitialSnapshotLoaded({
        startedGeneration: 0,
        startedEditSeq: 0,
        snapshot: null,
        error: null,
      }),
    );
    assert.strictEqual(errStory.model.error, t('app.statusUnavailable'));

    // 4. SnapshotReceived updates state & syncs langTag/appearance when changed
    errStory.send(
      AppMessage.SnapshotReceived({
        snapshot: makeSnapshot({ revision: 'rev-push', locale: 'de_DE', appearance: 'light' }),
      }),
    );
    assert.strictEqual(errStory.model.snapshot?.gateway.revision, 'rev-push');
    assert.deepStrictEqual(pendingByName(errStory, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
      unsavedDirty: null,
      langTag: 'de-DE',
      appearance: 'light',
      scrollTop: false,
    });
    errStory.resolve(SyncSideEffect, Component.noop);

    // 5. SystemAppearanceChanged dispatches SyncSideEffect({ appearance: 'system' })
    errStory.send(AppMessage.SystemAppearanceChanged({ scheme: 'dark' }));
    assert.deepStrictEqual(pendingByName(errStory, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
      unsavedDirty: null,
      langTag: null,
      appearance: 'system',
      scrollTop: false,
    });
    errStory.resolve(SyncSideEffect, Component.noop);
  });

  it('handles MenuCommandReceived variants (tabs, server:add guards/tab switch, updates:open, clean gateway:reload)', () => {
    const story = startLoadedStory(makeSnapshot({ revision: 'rev-1' }));

    story.send(AppMessage.MenuCommandReceived({ command: 'tab:logs' }));
    assert.strictEqual(story.model.tab, 'logs');
    story.resolve(SyncSideEffect, Component.noop);

    story.send(AppMessage.MenuCommandReceived({ command: 'tab:settings' }));
    assert.strictEqual(story.model.tab, 'settings');
    story.resolve(SyncSideEffect, Component.noop);

    story.send(AppMessage.MenuCommandReceived({ command: 'tab:overview' }));
    assert.strictEqual(story.model.tab, 'overview');
    story.resolve(SyncSideEffect, Component.noop);

    // Clean gateway:reload directly launches ReloadFromMenu without ConfirmDiscard
    story.send(AppMessage.MenuCommandReceived({ command: 'gateway:reload' }));
    assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/RunRpcQuery')[0]?.args, {
      query: RpcQuerySchema.ReloadFromMenu(),
    });
    // ReloadFromMenuFinished with null snapshot is a no-op
    story.resolve(RunRpcQuery, AppMessage.ReloadFromMenuFinished({ snapshot: null }));
    assert.strictEqual(story.model.doc?.revision, 'rev-1');

    // server:add from settings switches tab back to overview and opens empty editor
    story.send(AppMessage.SelectedTab({ tab: 'settings' }));
    story.resolve(SyncSideEffect, Component.noop);
    story.send(AppMessage.MenuCommandReceived({ command: 'server:add' }));
    assert.strictEqual(story.model.tab, 'overview');
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    story.resolve(SyncSideEffect, Component.noop);

    // updates:open navigates to the Updates tab without opening a modal
    story.send(AppMessage.MenuCommandReceived({ command: 'updates:open' }));
    assert.strictEqual(story.model.tab, 'updates');
    assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
      unsavedDirty: null,
      langTag: null,
      appearance: null,
      scrollTop: true,
    });
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    story.resolve(SyncSideEffect, Component.noop);
    story.send(AppMessage.ClosedModal());
    assert.isNull(story.model.activeModal);

    // server:add is blocked when config is invalid or configuration is locked (restarting)
    const invalidStory = startLoadedStory(
      makeSnapshot({
        configText: '{ broken',
        configError: { occurrenceId: 'c1', code: 'InvalidConfig', message: 'Bad JSON' },
      }),
    );
    invalidStory.send(AppMessage.MenuCommandReceived({ command: 'server:add' }));
    assert.isNull(invalidStory.model.activeModal);

    const lockedStory = startLoadedStory(makeSnapshot({ updatePhase: 'restarting' }));
    lockedStory.send(AppMessage.MenuCommandReceived({ command: 'server:add' }));
    assert.isNull(lockedStory.model.activeModal);
    // updates:open is also ignored while updateRestarting is active
    lockedStory.send(AppMessage.MenuCommandReceived({ command: 'updates:open' }));
    assert.strictEqual(lockedStory.model.tab, 'overview');
  });

  it('covers all GatewayOpFinished error and success branches', () => {
    const snap = makeSnapshot({ revision: 'rev-1' });
    const story = startLoadedStory(snap);

    // 1. rpc + draft: true -> operations.saveFailed
    story.send(
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: 0,
        submittedText: null,
        snapshot: null,
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: { kind: 'rpc', message: 'Conflict' },
      }),
    );
    assert.strictEqual(story.model.error, t('operations.saveFailed', { error: 'Conflict' }));

    // 2. rpc + draft: false -> raw error message
    story.send(
      AppMessage.GatewayOpFinished({
        saved: false,
        draft: false,
        startedEditSeq: 0,
        submittedText: null,
        snapshot: null,
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: { kind: 'rpc', message: 'Port in use' },
      }),
    );
    assert.strictEqual(story.model.error, 'Port in use');

    // 3. bridge error + keyMigrationOp: true -> operations.nativeFailed + keyMigrationStatus = 'failed'
    story.send(AppMessage.OpenedKeyMigration());
    story.send(
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: false,
        startedEditSeq: 0,
        submittedText: null,
        snapshot: null,
        closeEditorOnSuccess: false,
        keyMigrationOp: true,
        error: { kind: 'bridge', message: 'IPC dead' },
      }),
    );
    assert.strictEqual(story.model.error, t('operations.nativeFailed'));
    assert.strictEqual(story.model.keyMigrationStatus, 'failed');

    // 4. Success with keyMigrationOp: true AND closeEditorOnSuccess: true while keyMigration modal is open
    //    sets keyMigrationStatus = 'done' and preserves non-editor activeModal
    story.send(
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: false,
        startedEditSeq: 0,
        submittedText: snap.gateway.configText,
        snapshot: makeSnapshot({ revision: 'rev-2' }),
        closeEditorOnSuccess: true,
        keyMigrationOp: true,
        error: null,
      }),
    );
    assert.strictEqual(story.model.keyMigrationStatus, 'done');
    assert.deepStrictEqual(story.model.activeModal, { kind: 'keyMigration' });

    // Closing keyMigration resets keyMigrationStatus to 'idle' without opening an updates modal
    story.send(AppMessage.MenuCommandReceived({ command: 'updates:open' }));
    assert.strictEqual(story.model.tab, 'updates');
    story.resolve(SyncSideEffect, Component.noop);
    story.send(AppMessage.ClosedModal());
    assert.strictEqual(story.model.keyMigrationStatus, 'idle');
    assert.strictEqual(story.model.activeModal, null);

    // 5. Success with closeEditorOnSuccess: true closes serverEditor modal
    story.send(AppMessage.OpenedServerEditor({ name: 'bear', bearPreset: false }));
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    story.send(
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: 0,
        submittedText: null,
        snapshot: makeSnapshot({ revision: 'rev-3' }),
        closeEditorOnSuccess: true,
        keyMigrationOp: false,
        error: null,
      }),
    );
    assert.isNull(story.model.activeModal);
  });

  it('covers UpdateOpFinished branches, RequestedUpdateOp single-flight, and RequestedUpdateRestart clean/guard paths', () => {
    const snap = makeSnapshot({ revision: 'rev-1', updatePhase: 'ready' });
    const story = startLoadedStory(snap);

    // Navigate to Updates tab (no modal)
    story.send(AppMessage.MenuCommandReceived({ command: 'updates:open' }));
    assert.strictEqual(story.model.tab, 'updates');
    assert.isNull(story.model.activeModal);
    story.resolve(SyncSideEffect, Component.noop);

    // Single-flight guard while updateBusy
    story.send(AppMessage.RequestedUpdateOp({ action: UpdateOpActionSchema.Install() }));
    assert.isTrue(story.model.updateBusy);
    story.keepPending(RunUpdateOperation);
    const pendingBefore = story.pending.length;
    story.send(
      AppMessage.RequestedUpdateOp({
        action: UpdateOpActionSchema.SetAutomatic({ automatic: false }),
      }),
    );
    assert.strictEqual(story.pending.length, pendingBefore);

    // Error paths on UpdateOpFinished
    story.send(
      AppMessage.UpdateOpFinished({
        update: null,
        error: { kind: 'rpc', message: 'Signature invalid' },
      }),
    );
    assert.isFalse(story.model.updateBusy);
    assert.strictEqual(story.model.error, 'Signature invalid');

    story.send(
      AppMessage.UpdateOpFinished({
        update: null,
        error: { kind: 'bridge', message: 'IPC down' },
      }),
    );
    assert.strictEqual(story.model.error, t('operations.updateFailed'));

    story.send(AppMessage.DismissedError());
    story.send(AppMessage.UpdateOpFinished({ update: null, error: null }));
    assert.strictEqual(story.model.error, t('operations.updateFailed'));

    // Non-restarting update updates snapshot.update without opening any modal
    const nextUpdate = { ...snap.update, phase: 'ready' as const, availableVersion: '2.0.0' };
    story.send(AppMessage.UpdateOpFinished({ update: nextUpdate, error: null }));
    assert.strictEqual(story.model.snapshot?.update.availableVersion, '2.0.0');
    assert.isNull(story.model.activeModal);

    // Check finishing with up-to-date shows transient note and clears it when ExpireUpToDateNote resolves
    story.send(
      AppMessage.UpdateOpFinished({
        update: {
          ...snap.update,
          phase: 'idle',
          availableVersion: null,
          checkedAt: '2026-12-05T09:15:00.000Z',
        },
        error: null,
        checked: true,
      }),
    );
    assert.isTrue(story.model.showUpToDateNote);
    story.resolve(ExpireUpToDateNote, AppMessage.UpToDateNoteExpired());
    assert.isFalse(story.model.showUpToDateNote);

    // Restore ready phase for clean-doc RequestedUpdateRestart below
    story.send(AppMessage.UpdateOpFinished({ update: nextUpdate, error: null }));

    // Clean-doc RequestedUpdateRestart launches UpdatesRestart directly
    story.send(AppMessage.RequestedUpdateRestart());
    assert.isTrue(story.model.busy);
    assert.isNull(story.model.activeModal);
    assert.deepStrictEqual(
      pendingByName(story, 'mcp-gateway/app/RunGatewayOperation')[0]?.args.action,
      GatewayOpActionSchema.UpdatesRestart(),
    );

    // Guard when busy -> no-op
    story.keepPending(RunGatewayOperation);
    const beforeBusy = story.pending.length;
    story.send(AppMessage.RequestedUpdateRestart());
    assert.strictEqual(story.pending.length, beforeBusy);

    // Guard when phase !== 'ready' -> no-op
    const idleStory = startLoadedStory(makeSnapshot({ updatePhase: 'idle' }));
    idleStory.send(AppMessage.RequestedUpdateRestart());
    assert.isFalse(idleStory.model.busy);
    assert.strictEqual(idleStory.pending.length, 0);

    // UpdateOpFinished when snapshot === null preserves null snapshot without error
    const unloadedStory = Story.start(AppView, {});
    unloadedStory.resolve(
      BootstrapWindow,
      AppMessage.Bootstrapped({ locale: 'en_US', title: 'MCP Gateway' }),
    );
    unloadedStory.resolve(SyncSideEffect, Component.noop);
    unloadedStory.keepPending(RunRpcQuery);
    unloadedStory.send(AppMessage.UpdateOpFinished({ update: nextUpdate, error: null }));
    assert.isNull(unloadedStory.model.snapshot);
    assert.isNull(unloadedStory.model.error);
  });

  it('covers DiscardConfirmed, ReloadedFromDisk, raw config requests, tabs, toggles, errors, and editor/key/server/settings actions', () => {
    const snap = makeSnapshot({
      revision: 'rev-1',
      operationalError: { occurrenceId: 'op-99', code: 'ListenerFailure', message: 'Bind failed' },
    });
    const story = startLoadedStory(snap);

    // SelectedTab: same tab -> no SyncSideEffect; changed tab -> scrollTop: true
    story.send(AppMessage.SelectedTab({ tab: 'overview' }));
    assert.strictEqual(story.pending.length, 0);
    story.send(AppMessage.SelectedTab({ tab: 'logs' }));
    assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
      unsavedDirty: null,
      langTag: null,
      appearance: null,
      scrollTop: true,
    });
    story.resolve(SyncSideEffect, Component.noop);

    // OpenedRawConfigFromBlocker and ToggledShowToken
    story.send(AppMessage.OpenedRawConfigFromBlocker());
    assert.strictEqual(story.model.tab, 'config');
    story.resolve(SyncSideEffect, Component.noop);

    story.send(AppMessage.ToggledShowToken({ show: true }));
    assert.isTrue(story.model.showToken);

    // ReportedError, DismissedError (also records dismissedOpErrorId), DismissedEditorError
    story.send(AppMessage.ReportedError({ message: 'Manual error' }));
    assert.strictEqual(story.model.error, 'Manual error');
    story.send(AppMessage.DismissedError());
    assert.isNull(story.model.error);
    assert.strictEqual(story.model.dismissedOpErrorId, 'op-99');

    // DismissedOperationalError when no rawOperationalError is a no-op
    const noOpErrStory = startLoadedStory(makeSnapshot());
    noOpErrStory.send(AppMessage.DismissedOperationalError());
    assert.isNull(noOpErrStory.model.dismissedOpErrorId);

    // ReloadedFromDisk resets dirty doc
    story.send(
      AppMessage.ChangedDoc({
        doc: { text: Redacted.make('{"dirty":1}'), revision: 'rev-1', dirty: true },
      }),
    );
    story.resolve(SyncSideEffect, Component.noop);
    const seqBeforeReload = story.model.editSequence;
    story.send(AppMessage.ReloadedFromDisk());
    assert.isFalse(story.model.doc?.dirty);
    assert.strictEqual(story.model.editSequence, seqBeforeReload + 1);
    story.resolve(SyncSideEffect, Component.noop);

    // RequestedDiscardRawConfig -> DiscardConfirmed (bridge error, confirmed: false, confirmed: true)
    story.send(
      AppMessage.ChangedDoc({
        doc: { text: Redacted.make('{"dirty":2}'), revision: 'rev-1', dirty: true },
      }),
    );
    story.resolve(SyncSideEffect, Component.noop);
    story.send(AppMessage.RequestedDiscardRawConfig());
    story.resolve(
      RunRpcQuery,
      AppMessage.DiscardConfirmed({
        purpose: 'discardRaw',
        confirmed: false,
        error: { kind: 'bridge', message: 'no dialog' },
      }),
    );
    assert.strictEqual(story.model.error, t('app.confirmUnavailable'));

    story.send(AppMessage.RequestedDiscardRawConfig());
    story.resolve(
      RunRpcQuery,
      AppMessage.DiscardConfirmed({ purpose: 'discardRaw', confirmed: false, error: null }),
    );
    assert.isTrue(story.model.doc?.dirty);

    story.send(AppMessage.RequestedDiscardRawConfig());
    story.resolve(
      RunRpcQuery,
      AppMessage.DiscardConfirmed({ purpose: 'discardRaw', confirmed: true, error: null }),
    );
    assert.isFalse(story.model.doc?.dirty);
    story.resolve(SyncSideEffect, Component.noop);

    // DiscardConfirmed updateRestart when !canRestartUpdate is a no-op
    story.send(
      AppMessage.DiscardConfirmed({ purpose: 'updateRestart', confirmed: true, error: null }),
    );
    assert.isFalse(story.model.busy);

    // RequestedSaveRawConfig launches SaveConfig
    story.send(AppMessage.RequestedSaveRawConfig());
    assert.isTrue(story.model.busy);
    const saveOp = pendingByName(story, 'mcp-gateway/app/RunGatewayOperation')[0];
    assert.isDefined(saveOp);
    assert.strictEqual((saveOp.args.action as { _tag: string })._tag, 'SaveConfig');
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: story.model.editSequence,
        submittedText: story.model.doc?.text ?? null,
        snapshot: snap,
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: null,
      }),
    );
    assert.isFalse(story.model.busy);

    // DeleteServerConfirmed with confirmed: false is a no-op
    story.send(AppMessage.DeleteServerConfirmed({ name: 'bear', confirmed: false }));
    assert.isFalse(story.model.busy);

    // OpenedServerEditor: unknown server name -> no-op; bearPreset: true; empty editor
    story.send(AppMessage.OpenedServerEditor({ name: 'nonexistent', bearPreset: false }));
    assert.strictEqual(story.model.activeModal, null);

    story.send(AppMessage.OpenedServerEditor({ name: null, bearPreset: true }));
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    if (story.model.activeModal?.kind === 'serverEditor') {
      assert.strictEqual(story.model.activeModal.editor.name, bearPreset().name);
    }

    // DismissedEditorError clears editorError
    story.send(
      AppMessage.ChangedServerEditor({
        editor: { ...emptyEditor(), name: '__proto__' },
      }),
    );
    story.send(AppMessage.SubmittedServerEditor());
    assert.isNotNull(story.model.editorError);
    story.send(AppMessage.DismissedEditorError());
    assert.isNull(story.model.editorError);

    // SubmittedServerEditor valid rename closes editor on success
    story.send(AppMessage.OpenedServerEditor({ name: 'bear', bearPreset: false }));
    if (story.model.activeModal?.kind === 'serverEditor') {
      story.send(
        AppMessage.ChangedServerEditor({
          editor: { ...story.model.activeModal.editor, name: 'bear-renamed' },
        }),
      );
    }
    story.send(AppMessage.SubmittedServerEditor());
    assert.isTrue(story.model.busy);
    const saveAction = pendingByName(story, 'mcp-gateway/app/RunGatewayOperation')[0]?.args
      .action as { _tag: string; text: Redacted.Redacted<string>; closeEditorOnSuccess: boolean };
    assert.strictEqual(saveAction._tag, 'SaveConfig');
    assert.isTrue(saveAction.closeEditorOnSuccess);
    assert.include(Redacted.value(saveAction.text), '"bear-renamed"');
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: story.model.editSequence,
        submittedText: story.model.doc?.text ?? null,
        snapshot: snap,
        closeEditorOnSuccess: true,
        keyMigrationOp: false,
        error: null,
      }),
    );
    assert.isNull(story.model.activeModal);

    // ChangedServerEditor and SubmittedServerEditor when modal is not serverEditor are no-ops
    story.send(AppMessage.ChangedServerEditor({ editor: emptyEditor() }));
    assert.isNull(story.model.activeModal);
    story.send(AppMessage.SubmittedServerEditor());
    assert.isFalse(story.model.busy);

    // ToggledServer: unknown server -> no-op; valid server -> SaveConfig
    story.send(AppMessage.ToggledServer({ name: 'missing', disabled: true }));
    assert.isFalse(story.model.busy);
    story.send(AppMessage.ToggledServer({ name: 'bear', disabled: true }));
    assert.isTrue(story.model.busy);
    const toggleAction = pendingByName(story, 'mcp-gateway/app/RunGatewayOperation')[0]?.args
      .action as { _tag: string; text: Redacted.Redacted<string> };
    assert.include(Redacted.value(toggleAction.text), '"disabled": true');
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: story.model.editSequence,
        submittedText: story.model.doc?.text ?? null,
        snapshot: snap,
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: null,
      }),
    );

    // CommittedGatewayMutation valid commit
    story.send(
      AppMessage.CommittedGatewayMutation({
        mutation: GatewayMutation.SetAutoStart({ value: true }),
      }),
    );
    assert.isTrue(story.model.busy);
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: story.model.editSequence,
        submittedText: story.model.doc?.text ?? null,
        snapshot: snap,
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: null,
      }),
    );

    // SubmittedKeyMigration on clean doc sets keyMigrationStatus = 'moving' and launches MigrateKeys
    story.send(AppMessage.OpenedKeyMigration());
    story.send(AppMessage.SubmittedKeyMigration({ slots: { gateway: true, servers: ['bear'] } }));
    assert.strictEqual(story.model.keyMigrationStatus, 'moving');
    assert.isTrue(story.model.busy);
    assert.deepStrictEqual(
      pendingByName(story, 'mcp-gateway/app/RunGatewayOperation')[0]?.args.action,
      GatewayOpActionSchema.MigrateKeys({
        gateway: true,
        servers: ['bear'],
        expectedRevision: 'rev-1',
      }),
    );
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: false,
        startedEditSeq: story.model.editSequence,
        submittedText: story.model.doc?.text ?? null,
        snapshot: snap,
        closeEditorOnSuccess: false,
        keyMigrationOp: true,
        error: null,
      }),
    );
    assert.strictEqual(story.model.keyMigrationStatus, 'done');

    // KeptKeysInFile when unlocked closes modal and launches DismissKeyReminder
    story.send(AppMessage.KeptKeysInFile());
    assert.isNull(story.model.activeModal);
    assert.strictEqual(story.model.keyMigrationStatus, 'idle');
    assert.isTrue(story.model.busy);
    assert.deepStrictEqual(
      pendingByName(story, 'mcp-gateway/app/RunGatewayOperation')[0]?.args.action,
      GatewayOpActionSchema.DismissKeyReminder(),
    );
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: false,
        draft: false,
        startedEditSeq: story.model.editSequence,
        submittedText: null,
        snapshot: snap,
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: null,
      }),
    );

    // Settings / config actions: ChangedLanguage, ChangedAppearance (valid & invalid), Reveal, OpenInEditor, DismissKeyReminder
    const launchAndFinish = (msg: typeof AppMessage.Type, expectedTag: string) => {
      story.send(msg);
      assert.isTrue(story.model.busy);
      const act = pendingByName(story, 'mcp-gateway/app/RunGatewayOperation')[0]?.args.action as {
        _tag: string;
      };
      assert.strictEqual(act._tag, expectedTag);
      story.resolve(
        RunGatewayOperation,
        AppMessage.GatewayOpFinished({
          saved: false,
          draft: false,
          startedEditSeq: story.model.editSequence,
          submittedText: null,
          snapshot: null,
          closeEditorOnSuccess: false,
          keyMigrationOp: false,
          error: null,
        }),
      );
      assert.isFalse(story.model.busy);
    };

    launchAndFinish(AppMessage.ChangedLanguage({ preference: 'de_DE' }), 'SetLanguage');
    launchAndFinish(AppMessage.ChangedAppearance({ preference: 'dark' }), 'SetAppearance');
    // Invalid appearance is a no-op
    story.send(AppMessage.ChangedAppearance({ preference: 'sepia' }));
    assert.isFalse(story.model.busy);

    launchAndFinish(AppMessage.RequestedOpenSocialLink({ target: 'github' }), 'OpenSocialLink');
    launchAndFinish(AppMessage.RequestedRevealConfig(), 'RevealConfig');
    launchAndFinish(AppMessage.RequestedOpenConfigInEditor(), 'OpenConfigInEditor');
    launchAndFinish(AppMessage.RequestedDismissKeyReminder(), 'DismissKeyReminder');
    launchAndFinish(AppMessage.RequestedStopGateway(), 'Stop');

    // Dirty guards on ToggledServer, SubmittedKeyMigration
    story.send(
      AppMessage.ChangedDoc({
        doc: {
          text: Redacted.make(`${Redacted.value(snap.gateway.configText)} `),

          revision: 'rev-1',

          dirty: true,
        },
      }),
    );
    story.resolve(SyncSideEffect, Component.noop);
    story.send(AppMessage.ToggledServer({ name: 'bear', disabled: true }));
    story.send(AppMessage.SubmittedKeyMigration({ slots: { gateway: true, servers: [] } }));
    assert.isFalse(story.model.busy);
    assert.strictEqual(story.pending.length, 0);
  });

  it('enforces configurationLocked and missing-snapshot guards across handlers', () => {
    const lockedStory = startLoadedStory(makeSnapshot({ updatePhase: 'restarting' }));

    lockedStory.send(AppMessage.OpenedServerEditor({ name: 'bear', bearPreset: false }));
    assert.isNull(lockedStory.model.activeModal);

    lockedStory.send(AppMessage.ReloadedFromDisk());
    lockedStory.send(AppMessage.RequestedDiscardRawConfig());
    lockedStory.send(AppMessage.RequestedSaveRawConfig());
    lockedStory.send(
      AppMessage.DiscardConfirmed({ purpose: 'discardRaw', confirmed: true, error: null }),
    );
    lockedStory.send(AppMessage.ChangedLanguage({ preference: 'de_DE' }));
    lockedStory.send(AppMessage.ChangedAppearance({ preference: 'dark' }));
    lockedStory.send(AppMessage.RequestedOpenSocialLink({ target: 'x' }));
    lockedStory.send(AppMessage.RequestedRevealConfig());
    lockedStory.send(AppMessage.RequestedOpenConfigInEditor());
    lockedStory.send(AppMessage.RequestedDismissKeyReminder());
    lockedStory.send(AppMessage.SubmittedKeyMigration({ slots: { gateway: true, servers: [] } }));
    assert.isFalse(lockedStory.model.busy);
    assert.strictEqual(lockedStory.pending.length, 0);

    // KeptKeysInFile when locked closes modal without launching DismissKeyReminder
    lockedStory.send(AppMessage.OpenedKeyMigration());
    assert.deepStrictEqual(lockedStory.model.activeModal, { kind: 'keyMigration' });
    lockedStory.send(AppMessage.KeptKeysInFile());
    assert.isNull(lockedStory.model.activeModal);
    assert.isFalse(lockedStory.model.busy);
    assert.strictEqual(lockedStory.pending.length, 0);

    // Missing snapshot guards on ReloadedFromDisk, DiscardConfirmed(discardRaw), RequestedSaveRawConfig, RequestedDiscardRawConfig
    const unloaded = Story.start(AppView, {});
    unloaded.resolve(
      BootstrapWindow,
      AppMessage.Bootstrapped({ locale: 'en_US', title: 'MCP Gateway' }),
    );
    unloaded.resolve(SyncSideEffect, Component.noop);
    unloaded.resolve(
      RunRpcQuery,
      AppMessage.InitialSnapshotLoaded({
        startedGeneration: 0,
        startedEditSeq: 0,
        snapshot: null,
        error: null,
      }),
    );
    unloaded.send(AppMessage.ReloadedFromDisk());
    unloaded.send(AppMessage.RequestedDiscardRawConfig());
    unloaded.send(AppMessage.RequestedSaveRawConfig());
    unloaded.send(
      AppMessage.DiscardConfirmed({ purpose: 'discardRaw', confirmed: true, error: null }),
    );
    assert.isFalse(unloaded.model.busy);
    assert.strictEqual(unloaded.pending.length, 0);
  });

  it('handles server delete confirmation, operational error dismissal, updates, and WhatsNew dismissal', () => {
    const snap = makeSnapshot({
      operationalError: { occurrenceId: 'op-42', code: 'BackendFailure', message: 'Failed' },
    });
    const story = startLoadedStory(snap);

    // Dismiss operational error remembers occurrenceId
    story.send(AppMessage.DismissedOperationalError());
    assert.strictEqual(story.model.dismissedOpErrorId, 'op-42');

    // Request delete server -> confirm -> saveConfig
    story.send(AppMessage.RequestedDeleteServer({ name: 'bear' }));
    story.resolve(RunRpcQuery, AppMessage.DeleteServerConfirmed({ name: 'bear', confirmed: true }));
    assert.isTrue(story.model.busy);
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: 0,
        submittedText: snap.gateway.configText,
        snapshot: makeSnapshot({ revision: 'rev-2' }),
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: null,
      }),
    );
    assert.isFalse(story.model.busy);
    assert.strictEqual(story.model.doc?.revision, 'rev-2');

    // Opening updates switches to Updates tab with no modal
    story.send(AppMessage.MenuCommandReceived({ command: 'updates:open' }));
    assert.strictEqual(story.model.tab, 'updates');
    assert.isNull(story.model.activeModal);
    story.resolve(SyncSideEffect, Component.noop);

    story.send(AppMessage.RequestedUpdateOp({ action: UpdateOpActionSchema.Check() }));
    assert.isTrue(story.model.updateBusy);
    story.resolve(
      RunUpdateOperation,
      AppMessage.UpdateOpFinished({
        update: { ...snap.update, phase: 'restarting' },
        error: null,
      }),
    );
    // Restarting phase clears updateBusy and locks configuration
    assert.isFalse(story.model.updateBusy);
    assert.isNull(story.model.activeModal);
  });

  it('surfaces commit payload errors without throwing across CommittedGatewayMutation, DeleteServerConfirmed, and SubmittedServerEditor', () => {
    const invalidDiskSnap = makeSnapshot({
      configText: '{ invalid json',
      configError: { occurrenceId: 'cfg-1', code: 'InvalidConfig', message: 'Syntax error' },
    });
    const story = startLoadedStory(invalidDiskSnap);

    const validDraft = JSON.stringify({
      gateway: { host: '127.0.0.1', port: 8787, token: 'a'.repeat(32) },
      mcpServers: { bear: { command: '/usr/bin/bear', args: ['mcp'] } },
    });
    story.send(
      AppMessage.ChangedDoc({
        doc: { text: Redacted.make(validDraft), revision: 'rev-1', dirty: true },
      }),
    );
    story.resolve(SyncSideEffect, Component.noop);

    // 1. CommittedGatewayMutation surfaces model.error instead of throwing
    story.send(
      AppMessage.CommittedGatewayMutation({
        mutation: GatewayMutation.SetAutoStart({ value: true }),
      }),
    );
    assert.isFalse(story.model.busy);
    assert.isNotNull(story.model.error);

    // Clear error then check DeleteServerConfirmed
    story.send(AppMessage.DismissedError());
    assert.isNull(story.model.error);
    story.send(AppMessage.DeleteServerConfirmed({ name: 'bear', confirmed: true }));
    assert.isFalse(story.model.busy);
    assert.isNotNull(story.model.error);

    // 3. SubmittedServerEditor surfaces model.editorError and keeps modal open
    story.send(AppMessage.OpenedServerEditor({ name: 'bear', bearPreset: false }));
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    story.send(AppMessage.SubmittedServerEditor());
    assert.isFalse(story.model.busy);
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    assert.isNotNull(story.model.editorError);
  });

  it('ignores concurrent gateway mutations while busy (single-flight guard)', () => {
    const story = startLoadedStory(makeSnapshot({ revision: 'rev-1' }));

    story.send(AppMessage.OpenedServerEditor({ name: 'bear', bearPreset: false }));
    story.send(AppMessage.RequestedStartGateway());
    assert.isTrue(story.model.busy);
    const busyGeneration = story.model.generation;
    story.keepPending(RunGatewayOperation);
    const pendingBefore = story.pending.length;

    story.send(AppMessage.RequestedStopGateway());
    story.send(AppMessage.RequestedSaveRawConfig());
    story.send(
      AppMessage.CommittedGatewayMutation({
        mutation: GatewayMutation.SetAutoStart({ value: true }),
      }),
    );
    story.send(AppMessage.SubmittedServerEditor());
    story.send(AppMessage.ToggledServer({ name: 'bear', disabled: true }));
    story.send(AppMessage.RequestedDeleteServer({ name: 'bear' }));
    story.send(AppMessage.RequestedDiscardRawConfig());

    assert.strictEqual(story.model.generation, busyGeneration);
    assert.strictEqual(story.pending.length, pendingBefore);
  });

  it('increments serverEditorOpenSeq, clears editorError, and resets activeModal.editor on server:add', () => {
    const story = startLoadedStory(makeSnapshot({ revision: 'rev-1' }));

    assert.strictEqual(story.model.serverEditorOpenSeq, 0);
    story.send(AppMessage.OpenedServerEditor({ name: 'bear', bearPreset: false }));
    assert.strictEqual(story.model.serverEditorOpenSeq, 1);
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    if (story.model.activeModal?.kind === 'serverEditor') {
      assert.strictEqual(story.model.activeModal.editor.name, 'bear');
    }

    // Trigger a validation error while editing
    story.send(
      AppMessage.ChangedServerEditor({
        editor: { ...emptyEditor(), original: 'bear', name: '__proto__' },
      }),
    );
    story.send(AppMessage.SubmittedServerEditor());
    assert.isNotNull(story.model.editorError);

    // Menu command server:add increments serverEditorOpenSeq, clears editorError, and resets editor
    story.send(AppMessage.MenuCommandReceived({ command: 'server:add' }));
    assert.strictEqual(story.model.serverEditorOpenSeq, 2);
    assert.isNull(story.model.editorError);
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    if (story.model.activeModal?.kind === 'serverEditor') {
      assert.deepStrictEqual(story.model.activeModal.editor, emptyEditor());
    }
  });

  it('prompts ConfirmDiscard on RequestedUpdateRestart when doc is dirty and handles cancel, confirm, and failure', () => {
    const story = startLoadedStory(makeSnapshot({ revision: 'rev-1', updatePhase: 'ready' }));

    // Navigate to Updates tab and make doc dirty
    story.send(AppMessage.MenuCommandReceived({ command: 'updates:open' }));
    assert.strictEqual(story.model.tab, 'updates');
    assert.isNull(story.model.activeModal);
    story.resolve(SyncSideEffect, Component.noop);

    story.send(
      AppMessage.ChangedDoc({
        doc: { text: Redacted.make('{"dirty":true}'), revision: 'rev-1', dirty: true },
      }),
    );
    story.resolve(SyncSideEffect, Component.noop);

    // 1. Cancel discard does not start restart and stays on Updates
    story.send(AppMessage.RequestedUpdateRestart());
    story.resolve(
      RunRpcQuery,
      AppMessage.DiscardConfirmed({ purpose: 'updateRestart', confirmed: false, error: null }),
    );
    assert.isFalse(story.model.busy);
    assert.strictEqual(story.model.tab, 'updates');
    assert.isNull(story.model.activeModal);
    assert.isNull(story.model.error);

    // 2. Failure sets model.error
    story.send(AppMessage.RequestedUpdateRestart());
    story.resolve(
      RunRpcQuery,
      AppMessage.DiscardConfirmed({
        purpose: 'updateRestart',
        confirmed: false,
        error: { kind: 'rpc', message: 'Confirm dialog unavailable' },
      }),
    );
    assert.isFalse(story.model.busy);
    assert.strictEqual(story.model.error, 'Confirm dialog unavailable');

    // 3. Confirm closes updates modal and launches UpdatesRestart
    story.send(AppMessage.RequestedUpdateRestart());
    story.resolve(
      RunRpcQuery,
      AppMessage.DiscardConfirmed({ purpose: 'updateRestart', confirmed: true, error: null }),
    );
    assert.isTrue(story.model.busy);
    assert.isNull(story.model.activeModal);
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: false,
        draft: false,
        startedEditSeq: 1,
        submittedText: null,
        snapshot: null,
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: null,
      }),
    );
    assert.isFalse(story.model.busy);
  });

  it('handles all 4 menu tab commands, OpenedRawConfigFromBlocker from every non-config tab, and SaveConfig/operationalError dismissal on config', () => {
    const story = startLoadedStory(makeSnapshot({ revision: 'rev-1' }));

    // 1. All 5 menu tab commands update model.tab and emit SyncSideEffect with scrollTop: true
    const menuTabCases = [
      { command: 'tab:settings', expectedTab: 'settings' },
      { command: 'tab:raw-config', expectedTab: 'config' },
      { command: 'tab:logs', expectedTab: 'logs' },
      { command: 'tab:updates', expectedTab: 'updates' },
      { command: 'tab:overview', expectedTab: 'overview' },
    ] as const;

    for (const { command, expectedTab } of menuTabCases) {
      story.send(AppMessage.MenuCommandReceived({ command }));
      assert.strictEqual(story.model.tab, expectedTab);
      assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
        unsavedDirty: null,
        langTag: null,
        appearance: null,
        scrollTop: true,
      });
      story.resolve(SyncSideEffect, Component.noop);
    }

    // 2. OpenedRawConfigFromBlocker from every non-config tab (overview, settings, logs) -> 'config'
    for (const startTab of ['overview', 'settings', 'logs'] as const) {
      if (story.model.tab !== startTab) {
        story.send(AppMessage.SelectedTab({ tab: startTab }));
        story.resolve(SyncSideEffect, Component.noop);
      }
      assert.strictEqual(story.model.tab, startTab);
      story.send(AppMessage.OpenedRawConfigFromBlocker());
      assert.strictEqual(story.model.tab, 'config');
      assert.deepStrictEqual(pendingByName(story, 'mcp-gateway/app/SyncSideEffect')[0]?.args, {
        unsavedDirty: null,
        langTag: null,
        appearance: null,
        scrollTop: true,
      });
      story.resolve(SyncSideEffect, Component.noop);
    }

    // 3. On config: SaveConfig failure populates model.error, DismissedError clears it,
    //    and DismissedOperationalError keeps operationalError suppressed across config -> overview -> settings.
    story.send(
      AppMessage.ChangedDoc({
        doc: { text: Redacted.make('{"gateway":{"port":9090}}'), revision: 'rev-1', dirty: true },
      }),
    );
    story.resolve(SyncSideEffect, Component.noop);

    story.send(AppMessage.RequestedSaveRawConfig());
    assert.isTrue(story.model.busy);
    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: story.model.editSequence,
        submittedText: story.model.doc?.text ?? null,
        snapshot: null,
        closeEditorOnSuccess: false,
        keyMigrationOp: false,
        error: { kind: 'rpc', message: 'Revision conflict' },
      }),
    );
    assert.isFalse(story.model.busy);
    assert.strictEqual(
      story.model.error,
      t('operations.saveFailed', { error: 'Revision conflict' }),
    );

    story.send(AppMessage.DismissedError());
    assert.isNull(story.model.error);

    story.send(
      AppMessage.SnapshotReceived({
        snapshot: makeSnapshot({
          revision: 'rev-2',
          operationalError: {
            occurrenceId: 'op-config-1',
            code: 'ListenerFailure',
            message: 'Bind failed',
          },
        }),
      }),
    );
    assert.strictEqual(
      computeDerivedState(story.model).operationalError?.occurrenceId,
      'op-config-1',
    );

    story.send(AppMessage.DismissedOperationalError());
    assert.strictEqual(story.model.dismissedOpErrorId, 'op-config-1');
    assert.isNull(computeDerivedState(story.model).operationalError);

    story.send(AppMessage.SelectedTab({ tab: 'overview' }));
    story.resolve(SyncSideEffect, Component.noop);
    assert.strictEqual(story.model.dismissedOpErrorId, 'op-config-1');
    assert.isNull(computeDerivedState(story.model).operationalError);

    story.send(AppMessage.SelectedTab({ tab: 'settings' }));
    story.resolve(SyncSideEffect, Component.noop);
    assert.strictEqual(story.model.dismissedOpErrorId, 'op-config-1');
    assert.isNull(computeDerivedState(story.model).operationalError);
  });

  it('sends expectedRevision from model.doc on external snapshot race, routes StaleRevision into editorError, and resyncs on ClosedModal (V-01)', () => {
    const rev1Text = JSON.stringify({
      gateway: { host: '127.0.0.1', port: 8787, token: 'a'.repeat(32) },
      mcpServers: { bear: { command: '/usr/bin/bear', args: ['mcp'] } },
    });
    const rev2Text = JSON.stringify({
      gateway: { host: '127.0.0.1', port: 8787, token: 'a'.repeat(32) },
      mcpServers: {
        bear: { command: '/usr/bin/bear', args: ['mcp'] },
        external: { command: '/usr/bin/external', args: [] },
      },
    });
    const story = startLoadedStory(makeSnapshot({ configText: rev1Text, revision: 'rev-1' }));

    story.send(AppMessage.OpenedServerEditor({ name: null, bearPreset: false }));
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');

    story.send(
      AppMessage.SnapshotReceived({
        snapshot: makeSnapshot({ configText: rev2Text, revision: 'rev-2' }),
      }),
    );
    assert.strictEqual(story.model.snapshot?.gateway.revision, 'rev-2');
    assert.strictEqual(story.model.doc?.revision, 'rev-1');

    story.send(
      AppMessage.ChangedServerEditor({
        editor: { ...emptyEditor(), name: 'local', command: '/usr/bin/local' },
      }),
    );
    story.send(AppMessage.SubmittedServerEditor());
    assert.isTrue(story.model.busy);

    const saveOp = pendingByName(story, 'mcp-gateway/app/RunGatewayOperation')[0];
    assert.isDefined(saveOp);
    const saveAction = saveOp.args.action as {
      _tag: string;
      expectedRevision: string;
      closeEditorOnSuccess: boolean;
    };
    assert.strictEqual(saveAction._tag, 'SaveConfig');
    assert.strictEqual(saveAction.expectedRevision, 'rev-1');
    assert.isTrue(saveAction.closeEditorOnSuccess);

    story.resolve(
      RunGatewayOperation,
      AppMessage.GatewayOpFinished({
        saved: true,
        draft: true,
        startedEditSeq: story.model.editSequence,
        submittedText: story.model.doc?.text ?? null,
        snapshot: null,
        closeEditorOnSuccess: true,
        keyMigrationOp: false,
        error: { kind: 'rpc', message: 'StaleRevision: config changed on disk' },
      }),
    );
    assert.isFalse(story.model.busy);
    assert.strictEqual(story.model.activeModal?.kind, 'serverEditor');
    assert.isNull(story.model.error);
    assert.include(story.model.editorError ?? '', 'StaleRevision');

    story.send(AppMessage.ClosedModal());
    assert.isNull(story.model.activeModal);
    assert.isNull(story.model.editorError);
    assert.strictEqual(story.model.doc?.revision, 'rev-2');
    assert.isFalse(story.model.doc?.dirty);
  });

  it('blocks direct structured commits and rename errors on valid dirty Raw Config drafts (V-02 and V-03)', () => {
    const story = startLoadedStory(makeSnapshot({ revision: 'rev-1' }));
    const draftText = JSON.stringify({
      gateway: { host: '127.0.0.1', port: 8787, token: 'a'.repeat(32) },
      mcpServers: {
        notes: { command: '/usr/bin/bear', args: ['mcp'] },
        draftSrv: { command: '/usr/bin/draft', args: [] },
      },
    });
    story.send(
      AppMessage.ChangedDoc({
        doc: { text: Redacted.make(draftText), revision: 'rev-1', dirty: true },
      }),
    );
    story.resolve(SyncSideEffect, Component.noop);

    // Settings toggle (V-02)
    story.send(
      AppMessage.CommittedGatewayMutation({
        mutation: GatewayMutation.SetAutoStart({ value: true }),
      }),
    );
    assert.strictEqual(story.model.error, t('toggle.saveFirst'));
    assert.lengthOf(pendingByName(story, 'mcp-gateway/app/RunGatewayOperation'), 0);

    // Delete server confirmation request
    story.send(AppMessage.DismissedError());
    story.send(AppMessage.RequestedDeleteServer({ name: 'notes' }));
    assert.strictEqual(story.model.error, t('toggle.saveFirst'));
    assert.lengthOf(pendingByName(story, 'mcp-gateway/app/RunRpcQuery'), 0);

    // Menu server:add while dirty
    const currentModal = () => story.model.activeModal;
    story.send(AppMessage.DismissedError());
    story.send(AppMessage.MenuCommandReceived({ command: 'server:add' }));
    assert.strictEqual(story.model.error, t('toggle.saveFirst'));
    assert.isNull(currentModal());

    // Rename of draft-only server (V-03) via direct OpenedServerEditor + SubmittedServerEditor
    story.send(AppMessage.DismissedError());
    story.send(AppMessage.OpenedServerEditor({ name: 'notes', bearPreset: false }));
    const openedModal = currentModal();
    assert.strictEqual(openedModal?.kind, 'serverEditor');
    if (openedModal?.kind === 'serverEditor') {
      story.send(
        AppMessage.ChangedServerEditor({
          editor: { ...openedModal.editor, name: 'notes-v2' },
        }),
      );
    }
    story.send(AppMessage.SubmittedServerEditor());
    assert.strictEqual(currentModal()?.kind, 'serverEditor');
    assert.strictEqual(story.model.editorError, t('toggle.saveFirst'));
    assert.lengthOf(pendingByName(story, 'mcp-gateway/app/RunGatewayOperation'), 0);
  });
});
