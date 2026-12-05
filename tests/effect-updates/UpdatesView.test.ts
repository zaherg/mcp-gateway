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
  updateProgressLabel,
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
  error: null,
  ...overrides,
});

describe('UpdatesView', () => {
  it('formats byte counts, progress labels, and status text across all update phases', () => {
    assert.strictEqual(formatBytes(500), '500 B');
    assert.strictEqual(formatBytes(2048), '2.0 KB');
    assert.strictEqual(formatBytes(3 * 1024 * 1024), '3.0 MB');

    assert.strictEqual(
      updateProgressLabel(
        makeUpdate({
          phase: 'downloading',
          progressPercent: 45,
          downloadedBytes: 512 * 1024,
          totalBytes: 2 * 1024 * 1024,
        }),
      ),
      '45% · 512.0 KB / 2.0 MB',
    );
    assert.strictEqual(
      updateProgressLabel(
        makeUpdate({
          phase: 'downloading',
          progressPercent: null,
          downloadedBytes: 1536,
          totalBytes: null,
        }),
      ),
      '1.5 KB',
    );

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
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'error', error: 'Signature mismatch' }), t),
      'Signature mismatch',
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'error', error: null }), t),
      t('common.updateOperationFailed'),
    );
    assert.strictEqual(
      updateStatusText(makeUpdate({ phase: 'idle', checkedAt: '2026-11-29T12:34:00.000Z' }), t),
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

  it('does not emit anything on init and emits RequestedDismissError on DismissedError', () => {
    const story = Story.start(UpdatesView, makeProps());
    assert.deepStrictEqual(story.current.emitted, []);
    story.send(UpdatesMessage.DismissedError());
    story.emitted(UpdatesEvent.RequestedDismissError());
  });

  it.effect('renders and dismisses error alert and emits RequestedOpenChangelog', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        UpdatesView,
        makeProps({ error: 'Could not reach update feed' }),
      );
      yield* play.expect(HtmlLocator.role('alert')).toHaveText('Could not reach update feed');
      yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
      yield* play.click(HtmlLocator.role('button', { name: t('updates.viewFullChangelog') }));
      assert.deepStrictEqual(play.root.emitted, [
        UpdatesEvent.RequestedDismissError(),
        UpdatesEvent.RequestedOpenChangelog(),
      ]);
    }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'renders determinate vs indeterminate progressbar ARIA attributes and stops cleanly at 100%',
    () =>
      Effect.gen(function* () {
        // 1. Determinate downloading at 45%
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
        assert.isUndefined(play.root.get(progressbar).attrs?.['data-indeterminate']);
        yield* play.expect(Locator.text('45% · 512.0 KB / 2.0 MB')).toExist();

        // 2. Indeterminate downloading when totalBytes/progressPercent are unknown OR 0% with 0 bytes downloaded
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
        const partialBar = partialPlay.root.get(HtmlLocator.role('progressbar'));
        assert.isUndefined(partialBar.attrs?.['aria-valuenow']);
        assert.strictEqual(
          partialBar.attrs?.['aria-valuetext'],
          t('updates.status.downloadingVersion', { version: '1.2.0' }),
        );
        assert.strictEqual(partialBar.attrs?.['aria-busy'], 'true');
        assert.strictEqual(partialBar.attrs?.['data-indeterminate'], 'true');
        assert.isUndefined(Locator.get(partialBar, Locator.tag('span')).attrs?.style);

        const zeroPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              phase: 'downloading',
              availableVersion: '1.2.0',
              progressPercent: 0,
              downloadedBytes: 0,
              totalBytes: null,
            }),
          }),
        );
        const zeroBar = zeroPlay.root.get(HtmlLocator.role('progressbar'));
        assert.isUndefined(zeroBar.attrs?.['aria-valuenow']);
        assert.strictEqual(zeroBar.attrs?.['aria-busy'], 'true');
        assert.strictEqual(zeroBar.attrs?.['data-indeterminate'], 'true');
        assert.isUndefined(Locator.get(zeroBar, Locator.tag('span')).attrs?.style);

        // 3. Clamping: < 0 with bytes -> width:0% (busy), 100 and > 100 -> width:100% (stops animation, aria-busy=false)
        const negPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              phase: 'downloading',
              progressPercent: -25,
              downloadedBytes: 128,
            }),
          }),
        );
        const negBar = negPlay.root.get(HtmlLocator.role('progressbar'));
        assert.include(Locator.get(negBar, Locator.tag('span')).attrs?.style ?? '', 'width:0%');
        assert.strictEqual(negBar.attrs?.['aria-busy'], 'true');
        assert.isUndefined(negBar.attrs?.['data-indeterminate']);

        // Ready phase hides progressbar and shows restart warning note
        const readyPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({ updateState: makeUpdate({ phase: 'ready', progressPercent: 100 }) }),
        );
        yield* readyPlay.expect(HtmlLocator.role('progressbar')).toBeAbsent();
        yield* readyPlay.expect(Locator.text(t('updates.restartNote'))).toExist();

        const overPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({ updateState: makeUpdate({ phase: 'downloading', progressPercent: 180 }) }),
        );
        const overBar = overPlay.root.get(HtmlLocator.role('progressbar'));
        assert.include(Locator.get(overBar, Locator.tag('span')).attrs?.style ?? '', 'width:100%');
        assert.strictEqual(overBar.attrs?.['aria-busy'], 'false');
        assert.isUndefined(overBar.attrs?.['data-indeterminate']);
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'always renders inline release notes with h2/h3 hierarchy across supported and unsupported builds and shows fallback when missing',
    () =>
      Effect.gen(function* () {
        const sampleChangelog = [
          '## [1.2.0] - 2026-12-04',
          '',
          '### Added',
          '- Inline **changelog** with `mcp.json` and [docs](https://example.com) link',
          '',
          'Summary paragraph with **bold** text.',
        ].join('\n');

        const play = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({ supported: true, installedVersion: '1.2.0' }),
            changelogText: sampleChangelog,
          }),
        );
        yield* play.expect(Locator.attr('data-updates-changelog', '1.2.0')).toExist();
        yield* play.expect(Locator.tag('h2')).toHaveText(t('whatsNew.title', { version: '1.2.0' }));
        yield* play.expect(Locator.tag('h3')).toHaveText('Added');
        yield* play.expect(Locator.tag('code')).toHaveText('mcp.json');
        yield* play.expect(Locator.text('Summary paragraph with bold text.')).toExist();
        yield* play.expect(Locator.tag('a')).toBeAbsent();

        const unsupPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({ supported: false, installedVersion: '1.2.0' }),
            changelogText: sampleChangelog,
          }),
        );
        yield* unsupPlay.expect(Locator.text(t('updates.unsupported'))).toExist();
        yield* unsupPlay.expect(Locator.attr('data-updates-changelog', '1.2.0')).toExist();

        const missingPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({ supported: true, installedVersion: '9.9.9' }),
            changelogText: sampleChangelog,
          }),
        );
        yield* missingPlay.expect(Locator.attr('data-updates-changelog', '9.9.9')).toExist();
        yield* missingPlay.expect(Locator.text(t('updates.noReleaseNotes'))).toExist();

        // Incoming update with availableReleaseNotes shows new version notes prominently and collapses installed notes into <details>.
        const incomingPlay = yield* HtmlPlay.make(
          UpdatesView,
          makeProps({
            updateState: makeUpdate({
              supported: true,
              installedVersion: '1.2.0',
              phase: 'available',
              availableVersion: '1.3.0',
              availableReleaseNotes: '### Added\n- Preview incoming **features** before updating',
            }),
            changelogText: sampleChangelog,
          }),
        );
        yield* incomingPlay
          .expect(Locator.attr('data-updates-available-changelog', '1.3.0'))
          .toExist();
        yield* incomingPlay
          .expect(Locator.tag('h2'))
          .toHaveText(t('whatsNew.title', { version: '1.3.0' }));
        yield* incomingPlay.expect(Locator.text(t('updates.newVersionBadge'))).toExist();
        yield* incomingPlay
          .expect(Locator.text('Preview incoming features before updating'))
          .toExist();
        yield* incomingPlay
          .expect(Locator.tag('summary'))
          .toHaveText(t('updates.installedReleaseNotes', { version: '1.2.0' }));
      }).pipe(Effect.provide(TestHost.layer())),
  );
});
