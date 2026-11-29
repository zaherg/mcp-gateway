import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing';
import { Locator, Story, TestHost } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { Effect } from 'effect';

import {
  KeyMigrationEvent,
  KeyMigrationMessage,
  type KeyMigrationProps,
  KeyMigrationView,
} from '@mcp-gateway/mainview/effect-dialogs/KeyMigrationView';
import { translator } from '@mcp-gateway/shared/i18n';

const t = translator('en_US');

const makeProps = (
  overrides: Partial<typeof KeyMigrationProps.Type> = {},
): typeof KeyMigrationProps.Type => ({
  locale: 'en_US',
  slots: { gateway: true, servers: ['bear'] },
  dirty: false,
  busy: false,
  status: 'idle',
  error: null,
  filename: 'mcp.json',
  ...overrides,
});

describe('KeyMigrationView', () => {
  it('handles Keep, Continue, Back, frozen reviewed slots on Move, Try Again, and Close', () => {
    const story = Story.start(KeyMigrationView, makeProps());
    assert.strictEqual(story.model.step, 'what');
    assert.isFalse(story.model.dismissedResult);

    // ClickedKeep emits RequestedKeep without mutating step.
    story.send(KeyMigrationMessage.ClickedKeep());
    story.emitted(KeyMigrationEvent.RequestedKeep());
    assert.strictEqual(story.model.step, 'what');

    // ClickedContinue advances to confirm and freezes reviewed slots.
    story.send(KeyMigrationMessage.ClickedContinue());
    assert.strictEqual(story.model.step, 'confirm');
    assert.isTrue(story.model.dismissedResult);
    assert.deepStrictEqual(story.model.reviewed, { gateway: true, servers: ['bear'] });

    // ClickedBack returns to 'what' with dismissedResult: true.
    story.send(KeyMigrationMessage.ClickedBack());
    assert.strictEqual(story.model.step, 'what');
    assert.isTrue(story.model.dismissedResult);

    // Continue again, then mutate live props: Move still sends the frozen reviewed slots.
    story.send(KeyMigrationMessage.ClickedContinue());
    story.props(makeProps({ slots: { gateway: true, servers: ['bear', 'late-server'] } }));
    story.send(KeyMigrationMessage.ClickedMove());
    assert.isFalse(story.model.dismissedResult);
    story.emitted(KeyMigrationEvent.RequestedMove({ slots: { gateway: true, servers: ['bear'] } }));

    // Try Again after failure resets to step 1 so new list must be reviewed.
    story.props(makeProps({ status: 'failed', error: 'Keychain denied' }));
    story.send(KeyMigrationMessage.ClickedTryAgain());
    assert.strictEqual(story.model.step, 'what');
    assert.isTrue(story.model.dismissedResult);

    story.send(KeyMigrationMessage.ClickedClose());
    story.emitted(KeyMigrationEvent.RequestedClose());
  });

  it.effect('renders masked secret badges, server-only slots, and empty-slot guard', () =>
    Effect.gen(function* () {
      const reviewPlay = yield* HtmlPlay.make(KeyMigrationView, makeProps());
      yield* reviewPlay.expect(Locator.text('••••••••')).toExist();
      yield* reviewPlay.expect(Locator.text(t('keys.global'))).toExist();
      yield* reviewPlay.expect(Locator.text(t('keys.server', { name: 'bear' }))).toExist();
      yield* reviewPlay
        .expect(HtmlLocator.role('button', { name: t('keys.continue') }))
        .toBeDisabled(false);

      // Clicking Keep emits RequestedKeep.
      yield* reviewPlay.click(HtmlLocator.role('button', { name: t('keys.keep') }));
      assert.deepStrictEqual(reviewPlay.root.emitted, [KeyMigrationEvent.RequestedKeep()]);

      // Server-only slots omit global key row.
      const serverOnlyPlay = yield* HtmlPlay.make(
        KeyMigrationView,
        makeProps({ slots: { gateway: false, servers: ['bear'] } }),
      );
      yield* serverOnlyPlay.expect(Locator.text(t('keys.global'))).toBeAbsent();
      yield* serverOnlyPlay.expect(Locator.text(t('keys.server', { name: 'bear' }))).toExist();
      yield* serverOnlyPlay.click(HtmlLocator.role('button', { name: t('keys.continue') }));
      yield* serverOnlyPlay
        .expect(HtmlLocator.role('button', { name: t('keys.moveOne') }))
        .toExist();

      // Empty slots disable Continue.
      const emptyPlay = yield* HtmlPlay.make(
        KeyMigrationView,
        makeProps({ slots: { gateway: false, servers: [] } }),
      );
      yield* emptyPlay
        .expect(HtmlLocator.role('button', { name: t('keys.continue') }))
        .toBeDisabled();
    }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'renders singular vs plural confirm labels and keeps confirm button count frozen to reviewed slots',
    () =>
      Effect.gen(function* () {
        // Singular slot (1) -> keys.moveOne, even after live slots gain more servers.
        const singlePlay = yield* HtmlPlay.make(
          KeyMigrationView,
          makeProps({ slots: { gateway: true, servers: [] } }),
        );
        yield* singlePlay.click(HtmlLocator.role('button', { name: t('keys.continue') }));
        yield* singlePlay.expect(HtmlLocator.role('button', { name: t('keys.moveOne') })).toExist();

        singlePlay.root.setProps(makeProps({ slots: { gateway: true, servers: ['bear', 'fs'] } }));
        yield* TestHost.settle;
        yield* singlePlay.expect(HtmlLocator.role('button', { name: t('keys.moveOne') })).toExist();

        // Clicking Back returns to review step where updated live slots are shown.
        yield* singlePlay.click(HtmlLocator.role('button', { name: t('keys.back') }));
        yield* singlePlay.expect(Locator.text(t('keys.step1'))).toExist();
        yield* singlePlay.expect(Locator.text(t('keys.server', { name: 'fs' }))).toExist();

        // Plural slots (3) -> keys.moveMany, frozen even if live slots later empty.
        yield* singlePlay.click(HtmlLocator.role('button', { name: t('keys.continue') }));
        yield* singlePlay
          .expect(HtmlLocator.role('button', { name: t('keys.moveMany', { count: 3 }) }))
          .toExist();

        singlePlay.root.setProps(makeProps({ slots: { gateway: false, servers: [] } }));
        yield* TestHost.settle;
        yield* singlePlay
          .expect(HtmlLocator.role('button', { name: t('keys.moveMany', { count: 3 }) }))
          .toExist();
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect('renders dirty guard, done state, and failed state with and without inline error', () =>
    Effect.gen(function* () {
      // Dirty state shows saveFirst prompt and Cancel emits RequestedClose.
      const dirtyPlay = yield* HtmlPlay.make(KeyMigrationView, makeProps({ dirty: true }));
      yield* dirtyPlay.expect(Locator.text(t('keys.saveFirst'))).toExist();
      yield* dirtyPlay.click(HtmlLocator.role('button', { name: t('common.cancel') }));
      assert.deepStrictEqual(dirtyPlay.root.emitted, [KeyMigrationEvent.RequestedClose()]);

      // Done state overrides dirty guard and Done button emits RequestedClose.
      const donePlay = yield* HtmlPlay.make(
        KeyMigrationView,
        makeProps({ dirty: true, status: 'done' }),
      );
      yield* donePlay.expect(HtmlLocator.role('status')).toHaveText(t('keys.moved'));
      yield* donePlay.click(HtmlLocator.role('button', { name: t('keys.done') }));
      assert.deepStrictEqual(donePlay.root.emitted, [KeyMigrationEvent.RequestedClose()]);

      // Failed state with error: renders role="alert", inline error text, Cancel, and Try Again.
      const failedPlay = yield* HtmlPlay.make(
        KeyMigrationView,
        makeProps({ status: 'failed', error: 'Keychain locked' }),
      );
      yield* failedPlay.expect(HtmlLocator.role('alert')).toHaveText(t('keys.failed'));
      yield* failedPlay.expect(Locator.text('Keychain locked')).toExist();

      // Clicking Cancel emits RequestedClose.
      yield* failedPlay.click(HtmlLocator.role('button', { name: t('common.cancel') }));
      assert.deepStrictEqual(failedPlay.root.emitted, [KeyMigrationEvent.RequestedClose()]);

      // Clicking Try Again dismisses failure screen and returns to step 1.
      yield* failedPlay.click(HtmlLocator.role('button', { name: t('keys.tryAgain') }));
      yield* failedPlay.expect(Locator.text(t('keys.step1'))).toExist();
      yield* failedPlay.expect(HtmlLocator.role('alert')).toBeAbsent();

      // Failed state with error: null omits the inline error paragraph.
      const failedNoDetailPlay = yield* HtmlPlay.make(
        KeyMigrationView,
        makeProps({ status: 'failed', error: null }),
      );
      yield* failedNoDetailPlay.expect(HtmlLocator.role('alert')).toHaveText(t('keys.failed'));
      assert.strictEqual(failedNoDetailPlay.root.all(Locator.tag('p')).length, 1);
    }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect('disables action buttons and modal close button while busy', () =>
    Effect.gen(function* () {
      const busyPlay = yield* HtmlPlay.make(KeyMigrationView, makeProps({ busy: true }));
      yield* busyPlay.expect(HtmlLocator.role('button', { name: t('keys.keep') })).toBeDisabled();
      yield* busyPlay
        .expect(HtmlLocator.role('button', { name: t('keys.continue') }))
        .toBeDisabled();
      yield* busyPlay
        .expect(HtmlLocator.role('button', { name: t('common.closeDialog') }))
        .toBeDisabled();

      // Failed state while busy also disables Cancel, Try Again, and modal close.
      busyPlay.root.setProps(makeProps({ busy: true, status: 'failed', error: 'Denied' }));
      yield* TestHost.settle;
      yield* busyPlay
        .expect(HtmlLocator.role('button', { name: t('common.cancel') }))
        .toBeDisabled();
      yield* busyPlay
        .expect(HtmlLocator.role('button', { name: t('keys.tryAgain') }))
        .toBeDisabled();
      yield* busyPlay
        .expect(HtmlLocator.role('button', { name: t('common.closeDialog') }))
        .toBeDisabled();
    }).pipe(Effect.provide(TestHost.layer())),
  );
});
