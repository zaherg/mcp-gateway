import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing';
import { Locator, Story, TestHost } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { Effect } from 'effect';

import type { UpdateStatusValue } from '@mcp-gateway/mainview/effect-app/schemas';
import {
  formatBytes,
  UpdatesEvent,
  UpdatesMessage,
  type UpdatesProps,
  UpdatesView,
  updateCheckedLabel,
  updateStatusText,
} from '@mcp-gateway/mainview/effect-updates/UpdatesView';
import { translator } from '@mcp-gateway/shared/i18n';

const t = translator('en_US');

const makeUpdate = (overrides: Partial<UpdateStatusValue> = {}): UpdateStatusValue => ({
  supported: true,
  automaticUpdates: true,
  installedVersion: '1.0.0',
  availableVersion: null,
  phase: 'idle',
  error: null,
  checkedAt: null,
  ...overrides,
});

const makeProps = (
  overrides: Partial<typeof UpdatesProps.Type> = {},
): typeof UpdatesProps.Type => ({
  locale: 'en_US',
  updateState: makeUpdate(),
  busy: false,
  updateBusy: false,
  configurationLocked: false,
  error: null,
  ...overrides,
});

describe('UpdatesView', () => {
  it('formats checked labels, byte counts, and status text across all update phases', () => {
    // updateCheckedLabel: null, invalid date, valid ISO timestamp.
    assert.strictEqual(updateCheckedLabel(null, t), t('updates.notChecked'));
    assert.strictEqual(updateCheckedLabel('not-a-date', t), t('updates.checkTimeUnavailable'));
    const iso = '2026-11-29T12:34:00.000Z';
    const expectedTime = new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    assert.strictEqual(
      updateCheckedLabel(iso, t),
      t('updates.lastChecked', { time: expectedTime }),
    );

    // formatBytes: B, KB, MB.
    assert.strictEqual(formatBytes(500), '500 B');
    assert.strictEqual(formatBytes(2048), '2.0 KB');
    assert.strictEqual(formatBytes(3 * 1024 * 1024), '3.0 MB');

    // updateStatusText: downloading/available/ready with & without availableVersion.
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'downloading', availableVersion: '2.0.0' }), t),
      t('updates.status.downloadingVersion', { version: '2.0.0' }),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'downloading', availableVersion: null }), t),
      t('updates.status.downloading'),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'available', availableVersion: '2.0.0' }), t),
      t('updates.status.availableVersion', { version: '2.0.0' }),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'available', availableVersion: null }), t),
      t('updates.status.available'),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'ready', availableVersion: '2.0.0' }), t),
      t('updates.status.readyVersion', { version: '2.0.0' }),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'ready', availableVersion: null }), t),
      t('updates.status.ready'),
    );

    // updateStatusText: error with message vs null, idle with checkedAt vs null, checking, restarting.
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'error', error: 'Signature mismatch' }), t),
      'Signature mismatch',
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'error', error: null }), t),
      t('common.updateOperationFailed'),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'idle', checkedAt: iso }), t),
      t('updates.status.upToDate'),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'idle', checkedAt: null }), t),
      t('updates.status.neverChecked'),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'checking' }), t),
      t('updates.status.checking'),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'restarting' }), t),
      t('updates.status.restarting'),
    );
  });

  it('auto-checks once on idle supported init and does not auto-check when unsupported or non-idle', () => {
    const idleStory = Story.start(
      UpdatesView,
      makeProps({ updateState: makeUpdate({ phase: 'idle' }) }),
    );
    idleStory.emitted(UpdatesEvent.RequestedCheck());

    const readyStory = Story.start(
      UpdatesView,
      makeProps({ updateState: makeUpdate({ phase: 'ready', availableVersion: '1.1.0' }) }),
    );
    assert.deepStrictEqual(readyStory.current.emitted, []);

    const unsupportedStory = Story.start(
      UpdatesView,
      makeProps({ updateState: makeUpdate({ supported: false, phase: 'idle' }) }),
    );
    assert.deepStrictEqual(unsupportedStory.current.emitted, []);
  });

  it('emits RequestedInstall when available and RequestedRestart when ready', () => {
    const availStory = Story.start(
      UpdatesView,
      makeProps({ updateState: makeUpdate({ phase: 'available', availableVersion: '1.1.0' }) }),
    );
    availStory.send(UpdatesMessage.ClickedInstallOrRelaunch());
    availStory.emitted(UpdatesEvent.RequestedInstall());

    const readyStory = Story.start(
      UpdatesView,
      makeProps({ updateState: makeUpdate({ phase: 'ready', availableVersion: '1.1.0' }) }),
    );
    readyStory.send(UpdatesMessage.ClickedInstallOrRelaunch());
    readyStory.emitted(UpdatesEvent.RequestedRestart());
  });

  it.effect(
    'exercises all UI interactions: dismiss error, toggle automatic updates, check, install vs restart',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            error: 'Could not reach update feed',
            updateState: makeUpdate({
              phase: 'available',
              availableVersion: '1.2.0',
              automaticUpdates: true,
            }),
          }),
        );

        // Error alert renders and dismisses.
        yield* play.expect(HtmlLocator.role('alert')).toHaveText('Could not reach update feed');
        yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));

        // Toggle #updates-automatic switch emits RequestedToggleAutomatic({ automatic: false }).
        yield* play.click(Locator.attr('id', 'updates-automatic'));

        // Check button emits RequestedCheck.
        yield* play.click(HtmlLocator.role('button', { name: t('updates.check') }));

        // Install and Relaunch in 'available' emits RequestedInstall.
        yield* play.click(HtmlLocator.role('button', { name: 'Install and Relaunch' }));

        // Switch to 'ready' -> Install and Relaunch emits RequestedRestart.
        play.root.setProps(
          makeProps({
            updateState: makeUpdate({
              phase: 'ready',
              availableVersion: '1.2.0',
              automaticUpdates: false,
            }),
          }),
        );
        yield* TestHost.settle;
        yield* play.click(HtmlLocator.role('button', { name: 'Install and Relaunch' }));

        assert.deepStrictEqual(play.root.emitted, [
          UpdatesEvent.RequestedDismissError(),
          UpdatesEvent.RequestedToggleAutomatic({ automatic: false }),
          UpdatesEvent.RequestedCheck(),
          UpdatesEvent.RequestedInstall(),
          UpdatesEvent.RequestedRestart(),
        ]);
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'renders progressbar ARIA attributes, indeterminate progress, byte-only labels, and width clamping',
    () =>
      Effect.gen(function* () {
        // 1. Determinate downloading progressbar with ARIA attributes and bytes/total label.
        const play = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              phase: 'downloading',
              availableVersion: '1.2.0',
              progressPercent: 45,
              downloadedBytes: 512 * 1024,
              totalBytes: 2 * 1024 * 1024,
            }),
          }),
        );
        const progressbar = HtmlLocator.role('progressbar');
        yield* play.expect(progressbar).toHaveAttribute('aria-valuemin', '0');
        yield* play.expect(progressbar).toHaveAttribute('aria-valuemax', '100');
        yield* play.expect(progressbar).toHaveAttribute('aria-valuenow', '45');
        yield* play
          .expect(progressbar)
          .toHaveAttribute('aria-valuetext', '45% · 512.0 KB / 2.0 MB');
        yield* play.expect(progressbar).toHaveAttribute('aria-busy', 'true');
        yield* play.expect(Locator.text('45% · 512.0 KB / 2.0 MB')).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('updates.downloadingButton') }))
          .toHaveAttribute('disabled');

        // 2. Indeterminate progress during checking (progressPercent: null -> no aria-valuenow, valuetext = statusText).
        const checkingPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              phase: 'checking',
              progressPercent: null,
              downloadedBytes: null,
              totalBytes: null,
            }),
          }),
        );
        const checkingBar = checkingPlay.root.get(HtmlLocator.role('progressbar'));
        assert.isUndefined(checkingBar.attrs?.['aria-valuenow']);
        assert.strictEqual(checkingBar.attrs?.['aria-valuetext'], t('updates.status.checking'));
        assert.strictEqual(checkingBar.attrs?.['aria-busy'], 'true');
        yield* checkingPlay
          .expect(HtmlLocator.role('button', { name: t('updates.checkingButton') }))
          .toHaveAttribute('disabled');

        // 3. downloadedBytes > 0 without totalBytes renders single formatted size.
        const partialPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              phase: 'downloading',
              availableVersion: '1.2.0',
              progressPercent: null,
              downloadedBytes: 1536,
              totalBytes: null,
            }),
          }),
        );
        yield* partialPlay.expect(Locator.text('1.5 KB')).toExist();
        yield* partialPlay
          .expect(HtmlLocator.role('progressbar'))
          .toHaveAttribute('aria-valuetext', '1.5 KB');

        // 4. progressPercent clamping: < 0 -> width:0%, > 100 -> width:100%.
        const negPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              phase: 'downloading',
              progressPercent: -25,
            }),
          }),
        );
        const negBar = negPlay.root.get(HtmlLocator.role('progressbar'));
        const negFill = Locator.get(negBar, Locator.tag('span'));
        assert.include(negFill.attrs?.style ?? '', 'width:0%');

        const overPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              phase: 'downloading',
              progressPercent: 180,
            }),
          }),
        );
        const overBar = overPlay.root.get(HtmlLocator.role('progressbar'));
        const overFill = Locator.get(overBar, Locator.tag('span'));
        assert.include(overFill.attrs?.style ?? '', 'width:100%');
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'renders unsupported view, unknown installed version, hidden install button when idle, and disabled states',
    () =>
      Effect.gen(function* () {
        // 1. !updateState.supported displays unsupported message and hides controls.
        const unsupportedPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({ supported: false }),
          }),
        );
        yield* unsupportedPlay.expect(Locator.text(t('updates.unsupported'))).toExist();
        yield* unsupportedPlay.expect(Locator.attr('id', 'updates-automatic')).toBeAbsent();
        yield* unsupportedPlay
          .expect(HtmlLocator.role('button', { name: t('updates.check') }))
          .toBeAbsent();

        // 2. installedVersion: null shows updates.unknown; idle with no availableVersion hides Install button.
        const idleUnknownPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              installedVersion: null,
              availableVersion: null,
              phase: 'idle',
            }),
          }),
        );
        yield* idleUnknownPlay.expect(Locator.text(t('updates.unknown'))).toExist();
        yield* idleUnknownPlay
          .expect(HtmlLocator.role('button', { name: 'Install and Relaunch' }))
          .toBeAbsent();

        // 3. ready keeps Install and Relaunch enabled when not busy/locked.
        const readyPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({ phase: 'ready', availableVersion: '1.2.0' }),
          }),
        );
        yield* readyPlay
          .expect(HtmlLocator.role('button', { name: 'Install and Relaunch' }))
          .toBeDisabled(false);

        // 4. toggleDisabled disables switch and buttons for busy, updateBusy, configurationLocked, and restarting.
        const disabledCases: readonly Partial<typeof UpdatesProps.Type>[] = [
          { busy: true, updateState: makeUpdate({ phase: 'ready', availableVersion: '1.2.0' }) },
          {
            updateBusy: true,
            updateState: makeUpdate({ phase: 'ready', availableVersion: '1.2.0' }),
          },
          {
            configurationLocked: true,
            updateState: makeUpdate({ phase: 'ready', availableVersion: '1.2.0' }),
          },
          {
            updateState: makeUpdate({ phase: 'restarting', availableVersion: '1.2.0' }),
          },
        ];

        for (const overrides of disabledCases) {
          const play = yield* HtmlPlay.make(UpdatesView, makeProps(overrides));
          const sw = play.root.get(Locator.attr('id', 'updates-automatic'));
          assert.isTrue(sw.attrs?.disabled !== undefined || sw.attrs?.['aria-disabled'] === 'true');
          yield* play
            .expect(HtmlLocator.role('button', { name: t('updates.check') }))
            .toHaveAttribute('disabled');
          yield* play
            .expect(HtmlLocator.role('button', { name: 'Install and Relaunch' }))
            .toHaveAttribute('disabled');
        }
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it('boundedly explores check, install, restart, and automatic update transitions across phases', () => {
    for (const phase of ['idle', 'available', 'ready'] as const) {
      const explored = Story.explore(
        UpdatesView,
        makeProps({
          updateState: makeUpdate({
            phase,
            availableVersion: phase === 'idle' ? null : '2.0.0',
          }),
        }),
        {
          messages: [
            UpdatesMessage.ClickedCheck(),
            UpdatesMessage.ClickedInstallOrRelaunch(),
            UpdatesMessage.ToggledAutomatic({ automatic: false }),
            UpdatesMessage.ToggledAutomatic({ automatic: true }),
            UpdatesMessage.DismissedError(),
          ],
          depth: 2,
          invariant: ({ emitted }) => {
            for (const event of emitted) {
              if (phase === 'ready') {
                assert.notStrictEqual(event._tag, 'RequestedInstall');
              } else {
                assert.notStrictEqual(event._tag, 'RequestedRestart');
              }
            }
          },
        },
      );
      assert.isTrue(explored.closed);
      assert.isAtLeast(explored.states, 1);
    }
  });
});
