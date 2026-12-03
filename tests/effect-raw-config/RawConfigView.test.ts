import { HtmlLocator, HtmlPlay, HtmlScene } from '@effect/ui/html/testing';
import { Locator, Story, TestHost } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import { GatewayRpc } from '@mcp-gateway/mainview/effect-app/services';
import {
  AttachCodeMirror,
  AttachCodeMirrorArgs,
  DebounceValidation,
  RawConfigCommandLayers,
  RawConfigEvent,
  RawConfigMessage,
  RawConfigModel,
  RawConfigProps,
  RawConfigView,
  RunRemoteValidation,
} from '@mcp-gateway/mainview/effect-raw-config/RawConfigView';
import {
  CONFIG_TOO_LARGE,
  formatConfigDocument,
  MAX_CONFIG_BYTES,
} from '@mcp-gateway/shared/config-document';
import { translator } from '@mcp-gateway/shared/i18n';

const t = translator('en_US');

const sampleConfig =
  '{\n  "gateway": {\n    "token": "secret-gateway-token-1234567890123456"\n  }\n}';

const makeProps = (
  overrides: Partial<typeof RawConfigProps.Type> = {},
): typeof RawConfigProps.Type => ({
  locale: 'en_US',
  visible: true,
  locked: false,
  format: 'json',
  filename: 'mcp.json',
  configPath: '/tmp/mcp.json',
  savedConfigText: Redacted.make(sampleConfig),
  doc: {
    text: Redacted.make(sampleConfig),
    revision: 'rev-1',
    dirty: false,
  },
  editSequence: 0,
  error: null,
  operationalError: null,
  ...overrides,
});

describe('RawConfigView', () => {
  it('redacts config text in Props, Model, Message, and AttachCodeMirror args under Schema.encodeSync', () => {
    const secret = 'secret-gateway-token-1234567890123456';
    const propsEncoded = JSON.stringify(Schema.encodeSync(RawConfigProps)(makeProps()));
    const modelEncoded = JSON.stringify(
      Schema.encodeSync(RawConfigModel)({
        feedback: {
          kind: 'issue',
          text: Redacted.make(sampleConfig),
          message: 'Bad config',
          at: { line: 2, column: 3 },
        },
        schemaOpen: false,
        jumpSeq: 0,
        jumpLine: null,
      }),
    );
    const mountArgsEncoded = JSON.stringify(
      Schema.encodeSync(Schema.Struct(AttachCodeMirrorArgs))({
        text: Redacted.make(sampleConfig),
        revision: 'rev-1',
        dirty: false,
        locked: false,
        invalid: false,
        fieldId: 'raw-config-editor',
        jumpSeq: 0,
        jumpLine: null,
      }),
    );
    const msgEncoded = JSON.stringify(
      Schema.encodeSync(RawConfigMessage)(
        RawConfigMessage.EditorTextChanged({ text: Redacted.make(sampleConfig) }),
      ),
    );

    for (const encoded of [propsEncoded, modelEncoded, mountArgsEncoded, msgEncoded]) {
      assert.notInclude(encoded, secret);
      assert.include(encoded, '<redacted>');
    }
  });

  it.effect('renders error and operational alerts and emits dismiss events', () => {
    const env = Layer.mergeAll(
      TestHost.layer(),
      RawConfigCommandLayers.pipe(Layer.provide(GatewayRpc.test())),
    );

    return Effect.gen(function* () {
      const errorPlay = yield* HtmlPlay.make(RawConfigView, makeProps({ error: 'Save failed' }));
      yield* errorPlay.expect(HtmlLocator.role('alert')).toHaveText('Save failed');
      yield* errorPlay.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
      assert.deepStrictEqual(errorPlay.root.emitted, [RawConfigEvent.DismissedError()]);

      const opPlay = yield* HtmlPlay.make(
        RawConfigView,
        makeProps({ operationalError: { code: 'BridgeIO', message: 'Disk full' } }),
      );
      yield* opPlay.expect(HtmlLocator.role('alert')).toHaveText('BridgeIO: Disk full');
      yield* opPlay.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
      assert.deepStrictEqual(opPlay.root.emitted, [RawConfigEvent.DismissedOperationalError()]);
    }).pipe(Effect.provide(env));
  });

  it('mounts AttachCodeMirror and emits ChangedDoc when editor stream produces text', () => {
    const scene = HtmlScene.start(RawConfigView, makeProps());

    scene.expectMount(
      AttachCodeMirror({
        text: Redacted.make(sampleConfig),
        revision: 'rev-1',
        dirty: false,
        locked: false,
        invalid: false,
        fieldId: 'raw-config-editor',
        jumpSeq: 0,
        jumpLine: null,
      }),
    );

    const editedText = '{"gateway":{"port":9999}}';
    scene.mounted(AttachCodeMirror, Redacted.make(editedText)).emitted(
      RawConfigEvent.ChangedDoc({
        doc: { text: Redacted.make(editedText), revision: 'rev-1', dirty: true },
      }),
    );
  });

  it.effect(
    'debounces validation 300ms, handles issue Line N jump, offset-less issues, and enables Save only when ok or unavailable',
    () => {
      let validateCalls = 0;
      let mode: 'issue' | 'issueNoOffset' | 'ok' | 'hang' = 'issue';

      const rpcLayer = GatewayRpc.test({
        validateConfig: () => {
          validateCalls++;
          if (mode === 'hang') return Effect.never;
          if (mode === 'issue') {
            return Effect.succeed({
              ok: true as const,
              value: {
                issue: {
                  message: 'Gateway token is too short',
                  offset: 18,
                },
              },
            });
          }
          if (mode === 'issueNoOffset') {
            return Effect.succeed({
              ok: true as const,
              value: {
                issue: {
                  message: 'Unknown gateway setting',
                },
              },
            });
          }
          return Effect.succeed({
            ok: true as const,
            value: { issue: null },
          });
        },
      });

      const env = Layer.mergeAll(
        TestHost.layer(),
        RawConfigCommandLayers.pipe(Layer.provide(rpcLayer)),
      );

      return Effect.gen(function* () {
        const dirtyDoc = {
          text: Redacted.make(sampleConfig),
          revision: 'rev-1',
          dirty: true,
        };
        const play = yield* HtmlPlay.make(
          RawConfigView,
          makeProps({
            doc: dirtyDoc,
            savedConfigText: Redacted.make('{}'),
            editSequence: 1,
          }),
        );

        // Before 300ms debounce, RPC has not fired and Save is disabled
        yield* TestClock.adjust('299 millis');
        assert.strictEqual(validateCalls, 0);
        yield* play
          .expect(HtmlLocator.role('button', { name: t('raw.save', { filename: 'mcp.json' }) }))
          .toBeDisabled();

        // At 300ms, remote validation runs and reports issue at line 3
        yield* TestClock.adjust('1 millis');
        assert.strictEqual(validateCalls, 1);
        yield* play.expect(Locator.text('Line 3')).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('raw.save', { filename: 'mcp.json' }) }))
          .toBeDisabled();

        // Clicking Line 3 increments jumpSeq and sets jumpLine
        yield* play.click(HtmlLocator.role('button', { name: 'Line 3' }));

        // Offset-less issue displays plain message without any Line N jump button.
        mode = 'issueNoOffset';
        play.root.setProps(
          makeProps({
            doc: dirtyDoc,
            savedConfigText: Redacted.make('{}'),
            editSequence: 2,
          }),
        );
        yield* TestHost.settle;
        yield* TestClock.adjust('300 millis');
        assert.strictEqual(validateCalls, 2);
        yield* play
          .expect(Locator.attr('id', 'raw-config-editor-feedback'))
          .toHaveText('Unknown gateway setting');
        yield* play.expect(Locator.text('Line ')).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('raw.save', { filename: 'mcp.json' }) }))
          .toBeDisabled();

        // Next edit succeeds remote validation -> Save becomes enabled
        mode = 'ok';
        play.root.setProps(
          makeProps({
            doc: dirtyDoc,
            savedConfigText: Redacted.make('{}'),
            editSequence: 3,
          }),
        );
        yield* TestHost.settle;
        yield* TestClock.adjust('300 millis');
        assert.strictEqual(validateCalls, 3);
        yield* play.expect(Locator.text(t('raw.checked'))).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('raw.save', { filename: 'mcp.json' }) }))
          .toBeDisabled(false);

        // Timeout after 5000ms falls back to unavailable (still saveReady)
        mode = 'hang';
        play.root.setProps(
          makeProps({
            doc: dirtyDoc,
            savedConfigText: Redacted.make('{}'),
            editSequence: 4,
          }),
        );
        yield* TestHost.settle;
        yield* TestClock.adjust('300 millis');
        assert.strictEqual(validateCalls, 4);
        yield* play.expect(Locator.text(t('raw.checking'))).toExist();
        yield* TestClock.adjust('5000 millis');
        yield* play.expect(Locator.text(t('raw.checkUnavailable'))).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('raw.save', { filename: 'mcp.json' }) }))
          .toBeDisabled(false);
      }).pipe(Effect.provide(env));
    },
  );

  it.effect(
    'toggles schema popover for json & jsonc, formats JSON/JSONC drafts, and emits toolbar action events',
    () => {
      const rpcLayer = GatewayRpc.test();
      const env = Layer.mergeAll(
        TestHost.layer(),
        RawConfigCommandLayers.pipe(Layer.provide(rpcLayer)),
      );

      return Effect.gen(function* () {
        const compact = '{"gateway":{"port":8765}}';
        const play = yield* HtmlPlay.make(
          RawConfigView,
          makeProps({
            doc: { text: Redacted.make(compact), revision: 'rev-1', dirty: false },
            savedConfigText: Redacted.make(compact),
          }),
        );

        yield* play.click(HtmlLocator.role('button', { name: 'Schema reference' }));
        yield* play.expect(Locator.text(t('raw.intro'))).toExist();
        yield* play.expect(Locator.text(t('raw.json'))).toExist();

        // Format emits ChangedDoc.
        yield* play.click(HtmlLocator.role('button', { name: t('raw.format') }));
        yield* TestHost.settle;

        assert.deepStrictEqual(
          play.root.emitted.map((e) => e._tag),
          ['ChangedDoc'],
        );

        // JSONC format shows raw.jsonc in schema popover and preserves comments when formatting.
        const jsoncDraft = '// gateway comment\n{"gateway":{"port":8765}}';
        const jsoncPlay = yield* HtmlPlay.make(
          RawConfigView,
          makeProps({
            format: 'jsonc',
            filename: 'mcp.jsonc',
            doc: { text: Redacted.make(jsoncDraft), revision: 'rev-1', dirty: false },
            savedConfigText: Redacted.make(jsoncDraft),
          }),
        );
        yield* jsoncPlay.click(HtmlLocator.role('button', { name: 'Schema reference' }));
        yield* jsoncPlay.expect(Locator.text(t('raw.jsonc'))).toExist();

        yield* jsoncPlay.click(HtmlLocator.role('button', { name: t('raw.format') }));
        yield* TestHost.settle;
        assert.strictEqual(jsoncPlay.root.emitted.length, 1);
        const formattedEvent = jsoncPlay.root.emitted[0];
        if (!formattedEvent) {
          assert.fail('expected ChangedDoc event');
        }
        assert.strictEqual(formattedEvent._tag, 'ChangedDoc');
        if (formattedEvent._tag === 'ChangedDoc') {
          const formattedText = Redacted.value(formattedEvent.doc.text);
          assert.include(formattedText, '// gateway comment');
          assert.include(formattedText, '  "gateway"');
        }

        // Finder and external editor actions emit their request events.
        yield* play.click(HtmlLocator.role('button', { name: t('raw.showInFinder') }));
        yield* play.click(HtmlLocator.role('button', { name: t('raw.openInEditor') }));
        assert.deepStrictEqual(
          play.root.emitted.map((e) => e._tag),
          ['ChangedDoc', 'RequestedRevealConfig', 'RequestedOpenConfigInEditor'],
        );
      }).pipe(Effect.provide(env));
    },
  );

  it('guards formatDraft / ClickedFormat for oversized, invalid syntax, already-formatted, and locked drafts', () => {
    // 1. Oversized draft (> MAX_CONFIG_BYTES) sets CONFIG_TOO_LARGE feedback with no ChangedDoc.
    const oversizedText = Redacted.make(`{"pad":"${'a'.repeat(MAX_CONFIG_BYTES + 16)}"}`);
    const oversizedStory = Story.start(
      RawConfigView,
      makeProps({
        doc: { text: oversizedText, revision: 'rev-1', dirty: true },
      }),
    );
    oversizedStory.send(RawConfigMessage.ClickedFormat()).expectNone();
    assert.deepStrictEqual(oversizedStory.current.emitted, []);
    assert.strictEqual(oversizedStory.model.feedback.kind, 'issue');
    if (oversizedStory.model.feedback.kind === 'issue') {
      assert.strictEqual(oversizedStory.model.feedback.message, CONFIG_TOO_LARGE);
      assert.isNull(oversizedStory.model.feedback.at);
    }

    // Also verify ValidationDebounced hits tooLarge branch.
    const oversizedDebounce = Story.start(
      RawConfigView,
      makeProps({
        doc: { text: oversizedText, revision: 'rev-1', dirty: true },
      }),
    );
    oversizedDebounce
      .send(RawConfigMessage.ValidationDebounced({ text: oversizedText, format: 'json' }))
      .expectNone();
    assert.strictEqual(oversizedDebounce.model.feedback.kind, 'issue');
    if (oversizedDebounce.model.feedback.kind === 'issue') {
      assert.strictEqual(oversizedDebounce.model.feedback.message, CONFIG_TOO_LARGE);
    }

    // 2. Invalid JSON syntax shows parse issue without emitting ChangedDoc.
    const invalidText = Redacted.make('{ "gateway": ');
    const invalidStory = Story.start(
      RawConfigView,
      makeProps({
        doc: { text: invalidText, revision: 'rev-1', dirty: true },
      }),
    );
    invalidStory.send(RawConfigMessage.ClickedFormat()).expectNone();
    assert.deepStrictEqual(invalidStory.current.emitted, []);
    assert.strictEqual(invalidStory.model.feedback.kind, 'issue');

    // 3. Already-formatted JSON is a no-op (changed: false).
    const alreadyFormatted = Redacted.make(formatConfigDocument(sampleConfig, 'json'));
    const cleanStory = Story.start(
      RawConfigView,
      makeProps({
        doc: { text: alreadyFormatted, revision: 'rev-1', dirty: false },
        savedConfigText: alreadyFormatted,
      }),
    );
    cleanStory.send(RawConfigMessage.ClickedFormat()).expectNone();
    assert.deepStrictEqual(cleanStory.current.emitted, []);

    // 4. Locked guard skips format completely.
    const lockedStory = Story.start(
      RawConfigView,
      makeProps({
        locked: true,
        doc: { text: Redacted.make('{"a":1}'), revision: 'rev-1', dirty: false },
      }),
    );
    lockedStory.send(RawConfigMessage.ClickedFormat()).expectNone();
    assert.deepStrictEqual(lockedStory.current.emitted, []);
    assert.strictEqual(lockedStory.model.feedback.kind, 'idle');
  });

  it('cancels pending validation when hidden and guards stale/inactive validation messages', () => {
    // 1. Visible -> hidden cancels pending validation and resets feedback.
    const story = Story.start(RawConfigView, makeProps());
    story
      .send(RawConfigMessage.ValidationNeeded())
      .expectExact(DebounceValidation.make({ text: Redacted.make(sampleConfig), format: 'json' }))
      .resolve(
        DebounceValidation,
        RawConfigMessage.ValidationDebounced({ text: Redacted.make(sampleConfig), format: 'json' }),
      )
      .expectExact(RunRemoteValidation.make({ text: Redacted.make(sampleConfig) }))
      .keepPending(RunRemoteValidation);
    assert.strictEqual(story.model.feedback.kind, 'checking');

    story.props(makeProps({ visible: false }));
    story.send(RawConfigMessage.ValidationNeeded()).expectNone();
    assert.strictEqual(story.model.feedback.kind, 'idle');

    // 2. Inactive guards: ValidationDebounced & ValidationCompleted no-op.
    story
      .send(
        RawConfigMessage.ValidationDebounced({ text: Redacted.make(sampleConfig), format: 'json' }),
      )
      .expectNone();
    assert.strictEqual(story.model.feedback.kind, 'idle');

    story
      .send(
        RawConfigMessage.ValidationCompleted({
          feedback: { kind: 'ok', text: Redacted.make(sampleConfig) },
        }),
      )
      .expectNone();
    assert.strictEqual(story.model.feedback.kind, 'idle');

    // 3. Stale text guards: ValidationDebounced and ValidationCompleted for outdated text are ignored.
    const staleStory = Story.start(RawConfigView, makeProps());
    staleStory
      .send(
        RawConfigMessage.ValidationDebounced({
          text: Redacted.make('{"stale":true}'),
          format: 'json',
        }),
      )
      .expectNone();
    assert.strictEqual(staleStory.model.feedback.kind, 'idle');

    staleStory
      .send(
        RawConfigMessage.ValidationCompleted({
          feedback: { kind: 'ok', text: Redacted.make('{"stale":true}') },
        }),
      )
      .expectNone();
    assert.strictEqual(staleStory.model.feedback.kind, 'idle');
  });

  it.effect('handles visible: false and locked toolbar buttons', () => {
    const env = Layer.mergeAll(
      TestHost.layer(),
      RawConfigCommandLayers.pipe(Layer.provide(GatewayRpc.test())),
    );

    return Effect.gen(function* () {
      // 1. visible: false renders empty text and no section.
      const hiddenPlay = yield* HtmlPlay.make(RawConfigView, makeProps({ visible: false }));
      yield* hiddenPlay.expect(Locator.tag('section')).toBeAbsent();
      assert.strictEqual(hiddenPlay.root.text(), '');

      // 2. locked: true disables all toolbar action buttons.
      const lockedPlay = yield* HtmlPlay.make(
        RawConfigView,
        makeProps({
          locked: true,
          doc: { text: Redacted.make('{"changed":true}'), revision: 'rev-1', dirty: true },
        }),
      );
      for (const label of [
        t('raw.format'),
        t('raw.reset'),
        t('raw.save', { filename: 'mcp.json' }),
        t('raw.showInFinder'),
        t('raw.openInEditor'),
      ]) {
        yield* lockedPlay
          .expect(HtmlLocator.role('button', { name: label }))
          .toHaveAttribute('disabled');
      }
    }).pipe(Effect.provide(env));
  });

  it.effect(
    'remounts with dirty valid and invalid drafts, handles simultaneous alerts, and guards locked file actions',
    () => {
      let validateCalls = 0;
      const rpcLayer = GatewayRpc.test({
        validateConfig: () => {
          validateCalls++;
          return Effect.succeed({ ok: true as const, value: { issue: null } });
        },
      });
      const env = Layer.mergeAll(
        TestHost.layer(),
        RawConfigCommandLayers.pipe(Layer.provide(rpcLayer)),
      );

      const alertContaining = (needle: string): Locator.Locator => ({
        description: `alert containing "${needle}"`,
        all: (root) =>
          HtmlLocator.role('alert')
            .all(root)
            .filter((node) => Locator.textOf(node).includes(needle)),
      });

      return Effect.gen(function* () {
        // 1. Remount with dirty valid draft: Reset enabled immediately, Save disabled until 300ms remote check.
        const editedValid =
          '{\n  "gateway": {\n    "port": 9999,\n    "token": "secret-gateway-token-1234567890123456"\n  }\n}';
        const saveBtn = HtmlLocator.role('button', {
          name: t('raw.save', { filename: 'mcp.json' }),
        });
        const resetBtn = HtmlLocator.role('button', { name: t('raw.reset') });

        const validPlay = yield* HtmlPlay.make(
          RawConfigView,
          makeProps({
            doc: { text: Redacted.make(editedValid), revision: 'rev-1', dirty: true },
          }),
        );
        yield* validPlay.expect(saveBtn).toBeDisabled();
        yield* validPlay.expect(resetBtn).toBeDisabled(false);

        yield* TestClock.adjust('300 millis');
        assert.strictEqual(validateCalls, 1);
        yield* validPlay.expect(Locator.text(t('raw.checked'))).toExist();
        yield* validPlay.expect(saveBtn).toBeDisabled(false);

        // 2. Remount with dirty invalid draft: shows error feedback + Line N jump button, Save stays disabled.
        const invalidDraft = '{\n  "gateway": {\n    "port": \n  }\n}';
        const invalidPlay = yield* HtmlPlay.make(
          RawConfigView,
          makeProps({
            doc: { text: Redacted.make(invalidDraft), revision: 'rev-1', dirty: true },
          }),
        );
        yield* TestClock.adjust('300 millis');
        yield* invalidPlay
          .expect(Locator.attr('id', 'raw-config-editor-feedback'))
          .toHaveText(
            t('raw.issueAt', { message: 'Configuration syntax is invalid.', line: 4, column: 3 }),
          );
        yield* invalidPlay.expect(HtmlLocator.role('button', { name: 'Line 4' })).toExist();
        yield* invalidPlay.expect(saveBtn).toBeDisabled();

        // 3. Simultaneous error and operationalError alerts render together and dismiss independently.
        const bothProps = makeProps({
          error: 'Save failed',
          operationalError: { code: 'BridgeIO', message: 'Disk full' },
        });
        const bothPlay = yield* HtmlPlay.make(RawConfigView, bothProps);
        assert.strictEqual(bothPlay.root.all(HtmlLocator.role('alert')).length, 2);
        yield* bothPlay.expect(alertContaining('Save failed')).toExist();
        yield* bothPlay.expect(alertContaining('BridgeIO: Disk full')).toExist();

        yield* bothPlay.click(
          Locator.inside(
            alertContaining('Save failed'),
            HtmlLocator.role('button', { name: t('common.dismissError') }),
          ),
        );
        assert.deepStrictEqual(bothPlay.root.emitted, [RawConfigEvent.DismissedError()]);

        yield* bothPlay.click(
          Locator.inside(
            alertContaining('BridgeIO: Disk full'),
            HtmlLocator.role('button', { name: t('common.dismissError') }),
          ),
        );
        assert.deepStrictEqual(bothPlay.root.emitted, [
          RawConfigEvent.DismissedError(),
          RawConfigEvent.DismissedOperationalError(),
        ]);

        // Schema.encodeSync(RawConfigProps) still redacts doc.text and savedConfigText when errors are populated.
        const secret = 'secret-gateway-token-1234567890123456';
        const encodedBoth = JSON.stringify(Schema.encodeSync(RawConfigProps)(bothProps));
        assert.notInclude(encodedBoth, secret);
        assert.include(encodedBoth, '<redacted>');
        assert.include(encodedBoth, 'Save failed');
        assert.include(encodedBoth, 'Disk full');
      }).pipe(Effect.provide(env));
    },
  );

  it('guards ClickedRevealConfig and ClickedOpenConfigInEditor when locked: true', () => {
    const lockedStory = Story.start(RawConfigView, makeProps({ locked: true }));
    lockedStory
      .send(RawConfigMessage.ClickedRevealConfig())
      .expectNone()
      .send(RawConfigMessage.ClickedOpenConfigInEditor())
      .expectNone();
    assert.deepStrictEqual(lockedStory.current.emitted, []);
  });
});
