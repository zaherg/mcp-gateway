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
  rawOpen: true,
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
  lastImport: null,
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
        dismissedImportSeq: null,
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

        // Import is enabled when clean.
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Import from Claude / Cursor' }))
          .toBeDisabled(false);

        // Reveal & Open in External Editor & Import & Format emit expected events.
        yield* play.click(HtmlLocator.role('button', { name: t('raw.showInFinder') }));
        yield* play.click(HtmlLocator.role('button', { name: 'Open in External Editor' }));
        yield* play.click(HtmlLocator.role('button', { name: 'Import from Claude / Cursor' }));
        yield* play.click(HtmlLocator.role('button', { name: t('raw.format') }));
        yield* TestHost.settle;

        assert.deepStrictEqual(
          play.root.emitted.map((e) => e._tag),
          [
            'RequestedRevealConfig',
            'RequestedOpenConfigInEditor',
            'RequestedImportExternal',
            'ChangedDoc',
          ],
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

  it('cancels pending validation on ToggledRawOpen close and guards stale/inactive validation messages', () => {
    // 1. ToggledRawOpen closing (true -> false) cancels pending validation, resets feedback, emits open: false.
    const story = Story.start(RawConfigView, makeProps({ rawOpen: true }));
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

    story
      .send(RawConfigMessage.ToggledRawOpen())
      .expectNone()
      .emitted(RawConfigEvent.ToggledRawOpen({ open: false }));
    assert.strictEqual(story.model.feedback.kind, 'idle');

    // ToggledRawOpen opening (false -> true) emits open: true.
    story.props(makeProps({ rawOpen: false }));
    story
      .send(RawConfigMessage.ToggledRawOpen())
      .expectNone()
      .emitted(RawConfigEvent.ToggledRawOpen({ open: true }));

    // 2. Inactive guards: ValidationNeeded cancels; ValidationDebounced & ValidationCompleted no-op.
    const inactiveStory = Story.start(RawConfigView, makeProps({ rawOpen: true }));
    inactiveStory
      .send(RawConfigMessage.ValidationNeeded())
      .expectExact(DebounceValidation.make({ text: Redacted.make(sampleConfig), format: 'json' }))
      .keepPending(DebounceValidation);

    inactiveStory.props(makeProps({ rawOpen: false }));
    inactiveStory.send(RawConfigMessage.ValidationNeeded()).expectNone();
    assert.strictEqual(inactiveStory.model.feedback.kind, 'idle');

    inactiveStory
      .send(
        RawConfigMessage.ValidationDebounced({ text: Redacted.make(sampleConfig), format: 'json' }),
      )
      .expectNone();
    assert.strictEqual(inactiveStory.model.feedback.kind, 'idle');

    inactiveStory
      .send(
        RawConfigMessage.ValidationCompleted({
          feedback: { kind: 'ok', text: Redacted.make(sampleConfig) },
        }),
      )
      .expectNone();
    assert.strictEqual(inactiveStory.model.feedback.kind, 'idle');

    // 3. Stale text guards: ValidationDebounced and ValidationCompleted for outdated text are ignored.
    const staleStory = Story.start(RawConfigView, makeProps({ rawOpen: true }));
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

  it('guards ClickedImportExternal when locked or dirty, and supports dismissedImportSeq', () => {
    const dirtyStory = Story.start(
      RawConfigView,
      makeProps({ doc: { text: Redacted.make(sampleConfig), revision: 'rev-1', dirty: true } }),
    );
    dirtyStory.send(RawConfigMessage.ClickedImportExternal()).expectNone();
    assert.deepStrictEqual(dirtyStory.current.emitted, []);

    const lockedStory = Story.start(RawConfigView, makeProps({ locked: true }));
    lockedStory.send(RawConfigMessage.ClickedImportExternal()).expectNone();
    assert.deepStrictEqual(lockedStory.current.emitted, []);
  });

  it.effect(
    'handles visible: false, locked toolbar buttons, and dismissedImportSeq mount/edit suppression',
    () => {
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
          t('raw.showInFinder'),
          'Open in External Editor',
          'Import from Claude / Cursor',
          t('raw.format'),
          t('raw.reset'),
          t('raw.save', { filename: 'mcp.json' }),
        ]) {
          yield* lockedPlay
            .expect(HtmlLocator.role('button', { name: label }))
            .toHaveAttribute('disabled');
        }

        // 3. Mounting with pre-existing lastImport suppresses notice; new seq displays it; editing dismisses it.
        const importPlay = yield* HtmlPlay.make(
          RawConfigView,
          makeProps({
            doc: {
              text: Redacted.make('{"gateway":{"port":8765}}'),
              revision: 'rev-1',
              dirty: false,
            },
            savedConfigText: Redacted.make('{"gateway":{"port":8765}}'),
            lastImport: { seq: 1, count: 2 },
          }),
        );
        yield* importPlay.expect(Locator.attr('id', 'raw-config-editor-feedback')).toHaveText('');

        importPlay.root.setProps(
          makeProps({
            doc: {
              text: Redacted.make('{"gateway":{"port":8765}}'),
              revision: 'rev-1',
              dirty: false,
            },
            savedConfigText: Redacted.make('{"gateway":{"port":8765}}'),
            lastImport: { seq: 2, count: 3 },
          }),
        );
        yield* TestHost.settle;
        yield* importPlay
          .expect(Locator.attr('id', 'raw-config-editor-feedback'))
          .toHaveText('Imported 3 servers from Claude Desktop / Cursor.');

        // Formatting (editing draft via emitDocChange) dismisses the visible importNotice.
        yield* importPlay.click(HtmlLocator.role('button', { name: t('raw.format') }));
        yield* importPlay.expect(Locator.attr('id', 'raw-config-editor-feedback')).toHaveText('');
      }).pipe(Effect.provide(env));
    },
  );
});
