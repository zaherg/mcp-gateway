import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing';
import { Locator, TestHost } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { Deferred, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';

import { NETWORK_SCOPE } from '@mcp-gateway/mainview/effect-app/chrome';
import { GatewayRpc, type RpcOutcome } from '@mcp-gateway/mainview/effect-app/services';
import {
  OverviewCommandLayers,
  OverviewEvent,
  type OverviewProps,
  OverviewView,
} from '@mcp-gateway/mainview/effect-overview/OverviewView';
import { translator } from '@mcp-gateway/shared/i18n';

const t = translator('en_US');

const bearServer: (typeof OverviewProps.Type.servers)[number] = {
  name: 'bear',
  target: '/Applications/Bear.app/Contents/MacOS/bearcli mcp-server',
  disabled: false,
  status: 'mounted',
  hasLive: true,
  liveError: null,
};

const baseProps: typeof OverviewProps.Type = {
  locale: 'en_US',
  hasConfig: true,
  dirty: false,
  running: true,
  revision: 'rev-1',
  listenerAddress: '127.0.0.1:8787',
  network: 'loopback',
  configurationLocked: false,
  hasConfigError: false,
  configErrorCode: null,
  error: null,
  operationalError: null,
  keyReminder: false,
  servers: [bearServer],
};

const hasClass = (node: Locator.Node, token: string): boolean =>
  (node.attrs?.class ?? '').split(/\s+/).includes(token);

describe('OverviewView Play tests', () => {
  it.effect(
    'exercises server start/stop action, connection testing, timed copy badge expiry, and alerts',
    () => {
      const copied: string[] = [];
      const tested: Array<{ name: string; expectedRevision: string }> = [];

      const rpcLayer = GatewayRpc.test({
        copyClientConfig: ({ name }) =>
          Effect.sync(() => {
            copied.push(name);
            return { ok: true as const, value: null };
          }),
        testServer: ({ name, expectedRevision }) =>
          Effect.sync(() => {
            tested.push({ name, expectedRevision });
            return { ok: true as const, value: { protocolVersion: '2025-11-25' } };
          }),
      });

      const env = Layer.mergeAll(
        TestHost.layer(),
        OverviewCommandLayers.pipe(Layer.provide(rpcLayer)),
      );

      return Effect.gen(function* () {
        const play = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          error: 'Could not reach gateway',
          keyReminder: true,
        });

        // Destructive alert and key reminder alert.
        yield* play.expect(HtmlLocator.role('alert')).toHaveText('Could not reach gateway');
        yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
        yield* play.click(HtmlLocator.role('button', { name: t('keys.review') }));
        yield* play.click(HtmlLocator.role('button', { name: t('keys.dismiss') }));

        // Server table metadata & Play/Stop icon action.
        yield* play.expect(Locator.text('/mcp/bear')).toExist();
        yield* play.expect(Locator.text('127.0.0.1:8787')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: t('overview.stop') }));

        // Test connection renders passed status.
        yield* play.click(
          HtmlLocator.role('button', { name: t('overview.testConnectionFor', { name: 'bear' }) }),
        );
        assert.deepStrictEqual(tested, [{ name: 'bear', expectedRevision: 'rev-1' }]);
        yield* play
          .expect(Locator.text(t('overview.testPassed', { version: '2025-11-25' })))
          .toExist();

        // Copy client config flips title to "Copied" and expires after 1500ms on TestClock.
        const copyButton = HtmlLocator.role('button', { name: t('overview.copyClientConfig') });
        yield* play.click(copyButton);
        assert.deepStrictEqual(copied, ['bear']);
        yield* play.expect(copyButton).toHaveAttribute('title', 'Copied');

        yield* TestClock.adjust('1500 millis');
        yield* play.expect(copyButton).toHaveAttribute('title', t('overview.copyClientConfig'));

        // Add, edit, delete buttons.
        yield* play.click(HtmlLocator.role('button', { name: t('overview.addServer') }));
        yield* play.click(HtmlLocator.role('button', { name: t('common.editServer') }));
        yield* play.click(
          HtmlLocator.role('button', { name: t('overview.delete', { name: 'bear' }) }),
        );

        assert.deepStrictEqual(play.root.emitted, [
          OverviewEvent.DismissedError(),
          OverviewEvent.RequestedOpenKeyMigration(),
          OverviewEvent.DismissedKeyReminder(),
          OverviewEvent.RequestedToggleServer({ name: 'bear', disabled: true }),
          OverviewEvent.RequestedOpenServerEditor({ name: null }),
          OverviewEvent.RequestedOpenServerEditor({ name: 'bear' }),
          OverviewEvent.RequestedDeleteServer({ name: 'bear' }),
        ]);

        // Operational error alert dismiss.
        const opPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          operationalError: { code: 'BridgeTimeout', message: 'Backend timed out' },
        });
        yield* opPlay
          .expect(HtmlLocator.role('alert'))
          .toHaveText('BridgeTimeout: Backend timed out');
        yield* opPlay.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
        assert.deepStrictEqual(opPlay.root.emitted, [OverviewEvent.DismissedOperationalError()]);
      }).pipe(Effect.provide(env));
    },
  );

  it.effect('renders empty Bear preset state and repair state vs KeySetupFailed', () => {
    const env = Layer.mergeAll(
      TestHost.layer(),
      OverviewCommandLayers.pipe(Layer.provide(GatewayRpc.test())),
    );

    return Effect.gen(function* () {
      const emptyPlay = yield* HtmlPlay.make(OverviewView, {
        ...baseProps,
        servers: [],
      });
      yield* emptyPlay.expect(Locator.text(t('overview.emptyTitle'))).toExist();
      yield* emptyPlay.click(HtmlLocator.role('button', { name: t('overview.bearPreset') }));
      assert.deepStrictEqual(emptyPlay.root.emitted, [OverviewEvent.RequestedOpenBearPreset()]);

      const repairPlay = yield* HtmlPlay.make(OverviewView, {
        ...baseProps,
        hasConfig: false,
        configErrorCode: 'ConfigReadFailed',
        servers: [],
      });
      yield* repairPlay.expect(Locator.text(t('overview.repairTitle'))).toExist();
      yield* repairPlay
        .expect(HtmlLocator.role('button', { name: t('overview.addServer') }))
        .toHaveAttribute('disabled');

      const keySetupPlay = yield* HtmlPlay.make(OverviewView, {
        ...baseProps,
        hasConfig: false,
        configErrorCode: 'KeySetupFailed',
        servers: [],
      });
      yield* keySetupPlay.expect(Locator.text(t('overview.repairTitle'))).toBeAbsent();
    }).pipe(Effect.provide(env));
  });

  it.effect(
    'maps TestServer.layer and CopyClientConfig.layer failure outcomes and renders testing/failed/cancelled badges',
    () => {
      type TestRes = RpcOutcome<{ readonly protocolVersion: string }>;
      type CopyRes = RpcOutcome<null>;
      let pendingDeferred: Deferred.Deferred<TestRes> | null = null;
      const testQueue: TestRes[] = [];
      const copyQueue: CopyRes[] = [
        {
          ok: false,
          error: { kind: 'rpc', code: 'ClipboardError', message: 'clipboard busy' },
        },
        {
          ok: false,
          error: { kind: 'bridge', code: 'BridgeError', message: 'IPC disconnected' },
        },
      ];

      const rpcLayer = GatewayRpc.test({
        testServer: () =>
          Effect.suspend(() => {
            if (pendingDeferred) {
              const deferred = pendingDeferred;
              pendingDeferred = null;
              return Deferred.await(deferred);
            }
            return Effect.succeed(
              testQueue.shift() ?? { ok: true as const, value: { protocolVersion: '2025-11-25' } },
            );
          }),
        copyClientConfig: () =>
          Effect.sync(() => copyQueue.shift() ?? { ok: true as const, value: null }),
      });

      const env = Layer.mergeAll(
        TestHost.layer(),
        OverviewCommandLayers.pipe(Layer.provide(rpcLayer)),
      );

      return Effect.gen(function* () {
        const twoServersProps: typeof OverviewProps.Type = {
          ...baseProps,
          servers: [
            bearServer,
            {
              name: 'notes',
              target: 'npx notes-mcp',
              disabled: false,
              status: 'mounted',
              hasLive: true,
              liveError: null,
            },
          ],
        };

        const deferred = yield* Deferred.make<TestRes>();
        pendingDeferred = deferred;

        const play = yield* HtmlPlay.make(OverviewView, twoServersProps);
        const bearTestBtn = HtmlLocator.role('button', {
          name: t('overview.testConnectionFor', { name: 'bear' }),
        });
        const notesTestBtn = HtmlLocator.role('button', {
          name: t('overview.testConnectionFor', { name: 'notes' }),
        });

        const bearArticle = () =>
          play.root.all(Locator.tag('article'))[0] ?? assert.fail('expected bear article');

        // 1. Testing state renders loader badge and marks the other server as testBusy.
        yield* play.click(bearTestBtn);
        const testingStatus = Locator.get(bearArticle(), HtmlLocator.role('status'));
        assert.strictEqual(testingStatus.attrs?.title, t('overview.testing'));
        assert.isTrue(hasClass(testingStatus, 'text-mac-label-secondary'));
        const testingSrOnly = Locator.get(testingStatus, Locator.attr('class', 'sr-only'));
        assert.strictEqual(Locator.textOf(testingSrOnly), t('overview.testing'));
        const testingSvg = Locator.get(testingStatus, Locator.tag('svg'));
        assert.isTrue(hasClass(testingSvg, 'motion-safe:animate-spin'));

        // While bear is testing, notes test button is blocked with overview.testBusy.
        yield* play.expect(notesTestBtn).toHaveAttribute('disabled');
        yield* play.expect(notesTestBtn).toHaveAttribute('aria-describedby', 'test-reason-notes');
        yield* play.expect(notesTestBtn).toHaveAttribute('title', t('overview.testBusy'));
        assert.strictEqual(
          Locator.textOf(play.root.get(Locator.attr('id', 'test-reason-notes'))),
          t('overview.testBusy'),
        );

        // Resolve as bridge error -> Unavailable -> failed badge with testUnavailable (red x).
        yield* Deferred.succeed(deferred, {
          ok: false,
          error: { kind: 'bridge', code: 'BridgeError', message: 'IPC dropped' },
        });
        yield* TestHost.settle;

        const unavailableStatus = Locator.get(bearArticle(), HtmlLocator.role('status'));
        assert.strictEqual(unavailableStatus.attrs?.title, t('overview.testUnavailable'));
        assert.isTrue(hasClass(unavailableStatus, 'text-mac-red-ink'));
        assert.strictEqual(
          Locator.textOf(Locator.get(unavailableStatus, Locator.attr('class', 'sr-only'))),
          t('overview.testUnavailable'),
        );
        assert.strictEqual(Locator.all(unavailableStatus, Locator.tag('path')).length, 2);

        // 2. RPC Cancelled error -> Cancelled badge (secondary x).
        testQueue.push({
          ok: false,
          error: { kind: 'rpc', code: 'Cancelled', message: 'Test cancelled by stop' },
        });
        yield* play.click(bearTestBtn);
        const cancelledStatus = Locator.get(bearArticle(), HtmlLocator.role('status'));
        assert.strictEqual(cancelledStatus.attrs?.title, 'Test cancelled by stop');
        assert.isTrue(hasClass(cancelledStatus, 'text-mac-label-secondary'));
        assert.strictEqual(
          Locator.textOf(Locator.get(cancelledStatus, Locator.attr('class', 'sr-only'))),
          'Test cancelled by stop',
        );
        assert.strictEqual(Locator.all(cancelledStatus, Locator.tag('path')).length, 2);

        // 3. Other RPC error -> Failed badge (red x).
        testQueue.push({
          ok: false,
          error: { kind: 'rpc', code: 'UpstreamError', message: 'Handshake refused' },
        });
        yield* play.click(bearTestBtn);
        const failedStatus = Locator.get(bearArticle(), HtmlLocator.role('status'));
        assert.strictEqual(failedStatus.attrs?.title, 'Handshake refused');
        assert.isTrue(hasClass(failedStatus, 'text-mac-red-ink'));
        assert.strictEqual(
          Locator.textOf(Locator.get(failedStatus, Locator.attr('class', 'sr-only'))),
          'Handshake refused',
        );

        // 4. CopyClientConfig.layer error mapping: RPC error formats code+message; bridge error falls back to nativeFailed.
        const copyButtons = play.root.all(
          HtmlLocator.role('button', { name: t('overview.copyClientConfig') }),
        );
        assert.strictEqual(copyButtons.length, 2);
        const firstCopyButton = copyButtons[0];
        if (!firstCopyButton) {
          assert.fail('expected first copy button');
        }
        Locator.fire(firstCopyButton, 'click');
        yield* TestHost.settle;
        Locator.fire(firstCopyButton, 'click');
        yield* TestHost.settle;

        assert.deepStrictEqual(play.root.emitted, [
          OverviewEvent.ReportedError({ message: 'ClipboardError: clipboard busy' }),
          OverviewEvent.ReportedError({ message: t('operations.nativeFailed') }),
        ]);
      }).pipe(Effect.provide(env));
    },
  );

  it.effect(
    'clears outdated test badge via live clear-outdated-test subscription when running or server status changes',
    () => {
      const rpcLayer = GatewayRpc.test({
        testServer: () =>
          Effect.succeed({ ok: true as const, value: { protocolVersion: '2025-11-25' } }),
      });

      const env = Layer.mergeAll(
        TestHost.layer(),
        OverviewCommandLayers.pipe(Layer.provide(rpcLayer)),
      );

      return Effect.gen(function* () {
        const play = yield* HtmlPlay.make(OverviewView, baseProps);
        const testBtn = HtmlLocator.role('button', {
          name: t('overview.testConnectionFor', { name: 'bear' }),
        });

        const bearStatusCount = () =>
          Locator.all(play.root.get(Locator.tag('article')), HtmlLocator.role('status')).length;

        // Pass test -> badge rendered.
        yield* play.click(testBtn);
        yield* play
          .expect(Locator.text(t('overview.testPassed', { version: '2025-11-25' })))
          .toExist();
        assert.strictEqual(bearStatusCount(), 1);

        // Stopping gateway triggers subscription and clears outdated result.
        play.root.setProps({ ...baseProps, running: false });
        yield* TestHost.settle;
        assert.strictEqual(bearStatusCount(), 0);

        // Restarting gateway does not resurrect cleared test result.
        play.root.setProps({ ...baseProps, running: true });
        yield* TestHost.settle;
        assert.strictEqual(bearStatusCount(), 0);

        // Run test again, then change server status from mounted -> error.
        yield* play.click(testBtn);
        yield* play
          .expect(Locator.text(t('overview.testPassed', { version: '2025-11-25' })))
          .toExist();
        assert.strictEqual(bearStatusCount(), 1);

        play.root.setProps({
          ...baseProps,
          servers: [{ ...bearServer, status: 'error', liveError: 'Crashed' }],
        });
        yield* TestHost.settle;
        assert.strictEqual(bearStatusCount(), 0);

        // Returning to mounted does not resurrect cleared test result.
        play.root.setProps(baseProps);
        yield* TestHost.settle;
        assert.strictEqual(bearStatusCount(), 0);
      }).pipe(Effect.provide(env));
    },
  );

  it.effect(
    'renders error server row styling, liveError, blocked test button reasons, disabled controls, and header omissions',
    () => {
      const env = Layer.mergeAll(
        TestHost.layer(),
        OverviewCommandLayers.pipe(Layer.provide(GatewayRpc.test())),
      );

      return Effect.gen(function* () {
        // Error server row styling, LED error, inline liveError, !hasLive copy disabled, notMounted test reason.
        const errorPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          servers: [
            {
              name: 'broken',
              target: 'node broken.js',
              disabled: false,
              status: 'error',
              hasLive: false,
              liveError: 'Process exited with code 1',
            },
          ],
        });

        const article = errorPlay.root.get(Locator.tag('article'));
        assert.isTrue(hasClass(article, 'bg-mac-red/5'));

        const led = Locator.get(article, Locator.attr('title', t('overview.status.error')));
        assert.isTrue(hasClass(led, 'led'));
        assert.isTrue(hasClass(led, 'error'));

        yield* errorPlay.expect(Locator.text('Process exited with code 1')).toExist();

        const brokenTestBtn = HtmlLocator.role('button', {
          name: t('overview.testConnectionFor', { name: 'broken' }),
        });
        yield* errorPlay.expect(brokenTestBtn).toHaveAttribute('disabled');
        yield* errorPlay
          .expect(brokenTestBtn)
          .toHaveAttribute('aria-describedby', 'test-reason-broken');
        yield* errorPlay
          .expect(brokenTestBtn)
          .toHaveAttribute('title', t('overview.testNotMounted'));
        assert.strictEqual(
          Locator.textOf(errorPlay.root.get(Locator.attr('id', 'test-reason-broken'))),
          t('overview.testNotMounted'),
        );

        // Copy button disabled when !server.hasLive.
        yield* errorPlay
          .expect(HtmlLocator.role('button', { name: t('overview.copyClientConfig') }))
          .toHaveAttribute('disabled');

        // Blocked states: dirty (disables copy button & stop button, test reason saveFirst).
        const dirtyPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          dirty: true,
        });
        const dirtyTestBtn = HtmlLocator.role('button', {
          name: t('overview.testConnectionFor', { name: 'bear' }),
        });
        yield* dirtyPlay.expect(dirtyTestBtn).toHaveAttribute('disabled');
        yield* dirtyPlay
          .expect(dirtyTestBtn)
          .toHaveAttribute('aria-describedby', 'test-reason-bear');
        yield* dirtyPlay.expect(dirtyTestBtn).toHaveAttribute('title', t('toggle.saveFirst'));
        assert.strictEqual(
          Locator.textOf(dirtyPlay.root.get(Locator.attr('id', 'test-reason-bear'))),
          t('toggle.saveFirst'),
        );
        yield* dirtyPlay
          .expect(HtmlLocator.role('button', { name: t('overview.stop') }))
          .toHaveAttribute('disabled');
        yield* dirtyPlay
          .expect(HtmlLocator.role('button', { name: t('overview.stop') }))
          .toHaveAttribute('title', t('toggle.saveFirst'));
        yield* dirtyPlay
          .expect(HtmlLocator.role('button', { name: t('overview.copyClientConfig') }))
          .toHaveAttribute('disabled');

        // Blocked state: hasConfigError (disables stop button and sets test reason repairFirst).
        const cfgErrPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          hasConfigError: true,
        });
        const cfgErrTestBtn = HtmlLocator.role('button', {
          name: t('overview.testConnectionFor', { name: 'bear' }),
        });
        yield* cfgErrPlay.expect(cfgErrTestBtn).toHaveAttribute('disabled');
        yield* cfgErrPlay
          .expect(cfgErrTestBtn)
          .toHaveAttribute('aria-describedby', 'test-reason-bear');
        yield* cfgErrPlay.expect(cfgErrTestBtn).toHaveAttribute('title', t('toggle.repairFirst'));
        assert.strictEqual(
          Locator.textOf(cfgErrPlay.root.get(Locator.attr('id', 'test-reason-bear'))),
          t('toggle.repairFirst'),
        );
        const cfgErrStopBtn = HtmlLocator.role('button', { name: t('overview.stop') });
        yield* cfgErrPlay.expect(cfgErrStopBtn).toHaveAttribute('disabled');
        yield* cfgErrPlay.expect(cfgErrStopBtn).toHaveAttribute('title', t('toggle.repairFirst'));

        // Blocked state: !running (disables play button & test button with overview.testStartGateway).
        const stoppedPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: false,
        });
        const stoppedStartBtn = HtmlLocator.role('button', { name: t('overview.start') });
        yield* stoppedPlay.expect(stoppedStartBtn).toHaveAttribute('disabled');
        yield* stoppedPlay
          .expect(stoppedStartBtn)
          .toHaveAttribute('title', t('overview.testStartGateway'));

        const stoppedTestBtn = HtmlLocator.role('button', {
          name: t('overview.testConnectionFor', { name: 'bear' }),
        });
        yield* stoppedPlay.expect(stoppedTestBtn).toHaveAttribute('disabled');
        yield* stoppedPlay
          .expect(stoppedTestBtn)
          .toHaveAttribute('aria-describedby', 'test-reason-bear');
        yield* stoppedPlay
          .expect(stoppedTestBtn)
          .toHaveAttribute('title', t('overview.testStartGateway'));
        assert.strictEqual(
          Locator.textOf(stoppedPlay.root.get(Locator.attr('id', 'test-reason-bear'))),
          t('overview.testStartGateway'),
        );

        // Locked state omits aria-describedby and sr-only reason even when otherwise blocked.
        const lockedPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          configurationLocked: true,
          running: false,
        });
        const lockedStartBtn = lockedPlay.root.get(
          HtmlLocator.role('button', { name: t('overview.start') }),
        );
        assert.isDefined(lockedStartBtn.attrs?.disabled);
        assert.strictEqual(lockedStartBtn.attrs?.title, t('overview.start'));
        const lockedTestBtn = lockedPlay.root.get(
          HtmlLocator.role('button', {
            name: t('overview.testConnectionFor', { name: 'bear' }),
          }),
        );
        assert.isDefined(lockedTestBtn.attrs?.disabled);
        assert.isUndefined(lockedTestBtn.attrs?.['aria-describedby']);
        assert.strictEqual(lockedTestBtn.attrs?.title, t('overview.testConnection'));
        yield* lockedPlay.expect(Locator.attr('id', 'test-reason-bear')).toBeAbsent();

        // Header omits server count badge when hasConfig: false and omits listenerAddress when null.
        const headerPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          hasConfig: false,
          listenerAddress: null,
          servers: [],
        });
        const heading = headerPlay.root.get(Locator.attr('id', 'servers-heading'));
        assert.strictEqual(Locator.textOf(heading).trim(), t('overview.servers'));
        assert.strictEqual(Locator.all(heading, Locator.tag('span')).length, 0);
        yield* headerPlay.expect(Locator.text('127.0.0.1:8787')).toBeAbsent();
      }).pipe(Effect.provide(env));
    },
  );

  it.effect(
    'displays visible server runtime status labels and swaps Play/Stop icons across stopped, disabled, and mounted states',
    () => {
      const env = Layer.mergeAll(
        TestHost.layer(),
        OverviewCommandLayers.pipe(Layer.provide(GatewayRpc.test())),
      );

      return Effect.gen(function* () {
        const stoppedPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: false,
          servers: [
            { ...bearServer, status: 'stopped', hasLive: false },
            {
              name: 'muted-srv',
              target: '/usr/bin/env node',
              disabled: true,
              status: 'disabled',
              hasLive: false,
              liveError: null,
            },
          ],
        });

        yield* stoppedPlay.expect(Locator.text(t('overview.status.stopped'))).toExist();
        yield* stoppedPlay.expect(Locator.text(t('overview.status.disabled'))).toExist();

        const articles = stoppedPlay.root.all(Locator.tag('article'));
        assert.strictEqual(articles.length, 2);
        const stoppedArticle = articles[0];
        const disabledArticle = articles[1];
        if (!stoppedArticle || !disabledArticle) assert.fail('expected two server rows');

        // Disabled server name is visually muted.
        const disabledTitle = Locator.get(disabledArticle, Locator.tag('strong'));
        assert.isTrue(hasClass(disabledTitle, 'text-mac-label-secondary'));

        // Both rows show a disabled Play button while gateway is stopped.
        const startButtons = stoppedPlay.root.all(
          HtmlLocator.role('button', { name: t('overview.start') }),
        );
        assert.strictEqual(startButtons.length, 2);
        for (const btn of startButtons) {
          assert.isDefined(btn.attrs?.disabled);
          assert.strictEqual(btn.attrs?.title, t('overview.testStartGateway'));
        }

        // Running gateway shows enabled Stop on mounted server and enabled Start on disabled server.
        const runningPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          servers: [
            bearServer,
            {
              name: 'muted-srv',
              target: '/usr/bin/env node',
              disabled: true,
              status: 'disabled',
              hasLive: false,
              liveError: null,
            },
          ],
        });
        yield* runningPlay.expect(Locator.text(t('overview.status.mounted'))).toExist();
        yield* runningPlay.expect(Locator.text(t('overview.status.disabled'))).toExist();

        const stopBtn = HtmlLocator.role('button', { name: t('overview.stop') });
        const playBtn = HtmlLocator.role('button', { name: t('overview.start') });
        yield* runningPlay.click(stopBtn);
        yield* runningPlay.click(playBtn);
        assert.deepStrictEqual(runningPlay.root.emitted, [
          OverviewEvent.RequestedToggleServer({ name: 'bear', disabled: true }),
          OverviewEvent.RequestedToggleServer({ name: 'muted-srv', disabled: false }),
        ]);

        // Dirty draft disables server mutation actions and surfaces toggle.saveFirst tooltips.
        const dirtyPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          dirty: true,
        });
        for (const name of [
          t('overview.addServer'),
          t('common.editServer'),
          t('overview.delete', { name: 'bear' }),
          t('overview.copyClientConfig'),
        ]) {
          const btn = HtmlLocator.role('button', { name });
          yield* dirtyPlay.expect(btn).toHaveAttribute('disabled');
          yield* dirtyPlay.expect(btn).toHaveAttribute('title', t('toggle.saveFirst'));
        }

        const dirtyEmptyPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          dirty: true,
          servers: [],
        });
        const presetBtn = HtmlLocator.role('button', { name: t('overview.bearPreset') });
        yield* dirtyEmptyPlay.expect(presetBtn).toHaveAttribute('disabled');
        yield* dirtyEmptyPlay.expect(presetBtn).toHaveAttribute('title', t('toggle.saveFirst'));
      }).pipe(Effect.provide(env));
    },
  );

  it.effect(
    'renders consolidated gateway card with single LED, all five NETWORK_SCOPE states, Start/Stop emits, and blocking guards',
    () => {
      const env = Layer.mergeAll(
        TestHost.layer(),
        OverviewCommandLayers.pipe(Layer.provide(GatewayRpc.test())),
      );

      return Effect.gen(function* () {
        // 1. Running state: single .led.on in gateway card, address shown, Servers header has no duplicate gateway pill.
        const runningPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: true,
          network: 'loopback',
          servers: [],
        });
        const runningCard = runningPlay.root.get(Locator.attr('data-gateway-card', 'true'));
        const runningLeds = Locator.all(runningCard, Locator.tag('span')).filter((s) =>
          hasClass(s, 'led'),
        );
        assert.strictEqual(runningLeds.length, 1);
        const runningLed = runningLeds[0];
        if (!runningLed) assert.fail('expected gateway LED');
        assert.isTrue(hasClass(runningLed, 'on'));
        assert.include(Locator.textOf(runningCard), t('common.gatewayRunning'));
        assert.include(Locator.textOf(runningCard), '127.0.0.1:8787');

        const serversSection = runningPlay.root.get(
          Locator.attr('aria-labelledby', 'servers-heading'),
        );
        assert.notInclude(Locator.textOf(serversSection), t('common.gatewayRunning'));
        assert.notInclude(Locator.textOf(serversSection), t('common.gatewayStopped'));
        assert.notInclude(Locator.textOf(serversSection), '127.0.0.1:8787');
        assert.strictEqual(
          Locator.all(serversSection, Locator.tag('span')).filter((s) => hasClass(s, 'led')).length,
          0,
        );

        yield* runningPlay.click(HtmlLocator.role('button', { name: t('common.stopGateway') }));
        assert.deepStrictEqual(runningPlay.root.emitted, [OverviewEvent.RequestedStopGateway()]);

        // 2. Stopped state: single .led without .on; clicking Start gateway emits RequestedStartGateway.
        const stoppedPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: false,
          network: 'loopback',
        });
        const stoppedCard = stoppedPlay.root.get(Locator.attr('data-gateway-card', 'true'));
        const stoppedLeds = Locator.all(stoppedCard, Locator.tag('span')).filter((s) =>
          hasClass(s, 'led'),
        );
        assert.strictEqual(stoppedLeds.length, 1);
        const stoppedLed = stoppedLeds[0];
        if (!stoppedLed) assert.fail('expected stopped gateway LED');
        assert.isFalse(hasClass(stoppedLed, 'on'));
        assert.include(Locator.textOf(stoppedCard), t('common.gatewayStopped'));

        yield* stoppedPlay.click(HtmlLocator.role('button', { name: t('common.startGateway') }));
        assert.deepStrictEqual(stoppedPlay.root.emitted, [OverviewEvent.RequestedStartGateway()]);

        // 3. All five NETWORK_SCOPE states and zero .led in the network scope row.
        const scopeCases = [
          { network: 'loopback' as const, key: 'loopback' as const },
          { network: 'lan' as const, key: 'lan' as const },
          { network: 'tailscale' as const, key: 'tailscale' as const },
          { network: 'tunnel' as const, key: 'tunnel' as const },
          { network: null, key: 'unavailable' as const },
        ];
        for (const c of scopeCases) {
          const scope = NETWORK_SCOPE[c.key];
          const play = yield* HtmlPlay.make(OverviewView, {
            ...baseProps,
            network: c.network,
          });
          const card = play.root.get(Locator.attr('data-gateway-card', 'true'));
          const cardText = Locator.textOf(card);
          assert.include(cardText, t(scope.titleKey));
          assert.include(cardText, t(scope.detailKey));

          const scopeRow = Locator.all(card, Locator.tag('div')).find(
            (div) =>
              Locator.textOf(div).includes(t(scope.titleKey)) &&
              !Locator.textOf(div).includes(t('common.gatewayRunning')),
          );
          if (!scopeRow) assert.fail(`expected scope row for ${c.key}`);
          assert.strictEqual(
            Locator.all(scopeRow, Locator.tag('span')).filter((s) => hasClass(s, 'led')).length,
            0,
          );
          const scopeSvg = Locator.get(scopeRow, Locator.tag('svg'));
          if (c.key === 'unavailable') {
            assert.isTrue(hasClass(scopeSvg, 'text-mac-red-ink'));
          } else {
            assert.isTrue(hasClass(scopeSvg, 'text-mac-label-secondary'));
            assert.isFalse(hasClass(scopeSvg, 'text-mac-red-ink'));
          }
        }

        // 4. Blocking states on Start/Stop gateway toggle inside the gateway card.
        const dirtyPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: false,
          dirty: true,
        });
        const dirtyCard = dirtyPlay.root.get(Locator.attr('data-gateway-card', 'true'));
        const dirtyBtn = HtmlLocator.role('button', { name: t('common.startGateway') });
        yield* dirtyPlay.expect(dirtyBtn).toHaveAttribute('disabled');
        const dirtyWrapper = Locator.all(dirtyCard, Locator.tag('span')).find((s) =>
          hasClass(s, 'inline-flex'),
        );
        assert.strictEqual(dirtyWrapper?.attrs?.title, t('toggle.saveFirst'));

        const invalidCfgPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: false,
          hasConfigError: true,
          configErrorCode: 'InvalidConfig',
        });
        const invalidCard = invalidCfgPlay.root.get(Locator.attr('data-gateway-card', 'true'));
        yield* invalidCfgPlay
          .expect(HtmlLocator.role('button', { name: t('common.startGateway') }))
          .toHaveAttribute('disabled');
        const invalidWrapper = Locator.all(invalidCard, Locator.tag('span')).find((s) =>
          hasClass(s, 'inline-flex'),
        );
        assert.strictEqual(invalidWrapper?.attrs?.title, t('toggle.repairFirst'));

        const keyUnavailPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: false,
          hasConfigError: true,
          configErrorCode: 'KeyUnavailable',
        });
        const keyUnavailCard = keyUnavailPlay.root.get(Locator.attr('data-gateway-card', 'true'));
        const keyUnavailWrapper = Locator.all(keyUnavailCard, Locator.tag('span')).find((s) =>
          hasClass(s, 'inline-flex'),
        );
        assert.isUndefined(keyUnavailWrapper?.attrs?.title);
        yield* keyUnavailPlay.click(HtmlLocator.role('button', { name: t('common.startGateway') }));
        assert.deepStrictEqual(keyUnavailPlay.root.emitted, [
          OverviewEvent.RequestedStartGateway(),
        ]);

        const lockedPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: false,
          dirty: true,
          configurationLocked: true,
        });
        const lockedCard = lockedPlay.root.get(Locator.attr('data-gateway-card', 'true'));
        yield* lockedPlay
          .expect(HtmlLocator.role('button', { name: t('common.startGateway') }))
          .toHaveAttribute('disabled');
        const lockedWrapper = Locator.all(lockedCard, Locator.tag('span')).find((s) =>
          hasClass(s, 'inline-flex'),
        );
        assert.isUndefined(lockedWrapper?.attrs?.title);

        const runningBlockedPlay = yield* HtmlPlay.make(OverviewView, {
          ...baseProps,
          running: true,
          dirty: true,
          hasConfigError: true,
          configErrorCode: 'InvalidConfig',
        });
        yield* runningBlockedPlay.click(
          HtmlLocator.role('button', { name: t('common.stopGateway') }),
        );
        assert.deepStrictEqual(runningBlockedPlay.root.emitted, [
          OverviewEvent.RequestedStopGateway(),
        ]);
      }).pipe(Effect.provide(env));
    },
  );

  it.effect(
    'renders unified Servers card with shaded top header bar and conditional bottom border',
    () => {
      const env = Layer.mergeAll(
        TestHost.layer(),
        OverviewCommandLayers.pipe(Layer.provide(GatewayRpc.test())),
      );

      return Effect.gen(function* () {
        const cases: ReadonlyArray<{
          readonly label: string;
          readonly props: typeof OverviewProps.Type;
          readonly expectBorder: boolean;
        }> = [
          { label: 'servers list', props: baseProps, expectBorder: true },
          { label: 'empty state', props: { ...baseProps, servers: [] }, expectBorder: true },
          {
            label: 'repair state',
            props: {
              ...baseProps,
              hasConfig: false,
              configErrorCode: 'ConfigReadFailed',
              servers: [],
            },
            expectBorder: true,
          },
          {
            label: 'KeySetupFailed without body',
            props: {
              ...baseProps,
              hasConfig: false,
              configErrorCode: 'KeySetupFailed',
              servers: [],
            },
            expectBorder: false,
          },
        ];

        for (const testCase of cases) {
          const play = yield* HtmlPlay.make(OverviewView, testCase.props);
          const serversSection = play.root.get(Locator.attr('aria-labelledby', 'servers-heading'));
          assert.isTrue(hasClass(serversSection, 'rounded-mac-group'), testCase.label);
          assert.isTrue(hasClass(serversSection, 'border'), testCase.label);
          assert.isTrue(hasClass(serversSection, 'bg-mac-content'), testCase.label);
          assert.isTrue(hasClass(serversSection, 'overflow-hidden'), testCase.label);

          const header = Locator.get(serversSection, Locator.attr('data-servers-header', 'true'));
          assert.isTrue(hasClass(header, 'bg-mac-fill-tertiary'), testCase.label);
          assert.strictEqual(hasClass(header, 'border-b'), testCase.expectBorder, testCase.label);
          assert.strictEqual(
            hasClass(header, 'border-mac-separator'),
            testCase.expectBorder,
            testCase.label,
          );

          Locator.get(header, Locator.attr('id', 'servers-heading'));
          Locator.get(header, HtmlLocator.role('button', { name: t('overview.addServer') }));

          const nestedCardBorders = Locator.all(serversSection, Locator.tag('div')).filter((div) =>
            hasClass(div, 'rounded-mac-group'),
          );
          assert.strictEqual(nestedCardBorders.length, 0, testCase.label);
        }
      }).pipe(Effect.provide(env));
    },
  );
});
