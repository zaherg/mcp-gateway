import { MessageLog } from '@effect/ui';
import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing';
import { Locator, Story, TestHost } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Redacted, Schema } from 'effect';

import {
  GenerateServerKey,
  ServerEditorEvent,
  ServerEditorMessage,
  ServerEditorModel,
  ServerEditorProps,
  ServerEditorView,
} from '@mcp-gateway/mainview/effect-dialogs/ServerEditorView';
import {
  bearPreset,
  createKeyValueRow,
  editorFromServer,
  emptyEditor,
  formConfig,
  hasInvalidKeyValueRows,
  isDefaultSecretRow,
  keyValueRowsToRecord,
  nextKeyValueRowId,
  recordToKeyValueRows,
  rowsToEnvPreview,
  type ServerEditorState,
} from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import { translator } from '@mcp-gateway/shared/i18n';

const t = translator('en_US');

const makeProps = (
  overrides: Partial<typeof ServerEditorProps.Type> = {},
): typeof ServerEditorProps.Type => ({
  locale: 'en_US',
  editor: emptyEditor(),
  existingNames: ['existing'],
  editorError: null,
  configurationLocked: false,
  ...overrides,
});

describe('server-editor-logic', () => {
  it('computes nextKeyValueRowId across empty, non-matching, and sparse IDs', () => {
    assert.strictEqual(nextKeyValueRowId([]), 'kv-1');
    assert.strictEqual(
      nextKeyValueRowId([
        createKeyValueRow('A', '1', false, 'custom-id'),
        createKeyValueRow('B', '2', false, 'kv-abc'),
      ]),
      'kv-1',
    );
    assert.strictEqual(
      nextKeyValueRowId([
        createKeyValueRow('A', '1', false, 'kv-2'),
        createKeyValueRow('B', '2', false, 'custom'),
        createKeyValueRow('C', '3', false, 'kv-7'),
      ]),
      'kv-8',
    );
  });

  it('skips blank keys and forbidden map keys in rowsToEnvPreview and validates in keyValueRowsToRecord', () => {
    const rows = [
      createKeyValueRow('   ', 'ignored', false, 'kv-1'),
      createKeyValueRow('__proto__', 'pollute', false, 'kv-2'),
      createKeyValueRow('constructor', 'pollute', false, 'kv-3'),
      createKeyValueRow('prototype', 'pollute', false, 'kv-4'),
      createKeyValueRow('  PATH  ', '/usr/local/bin', false, 'kv-5'),
    ];
    assert.deepStrictEqual(rowsToEnvPreview(rows), { PATH: '/usr/local/bin' });

    // Blank key with blank value is ignored and valid.
    assert.deepStrictEqual(
      keyValueRowsToRecord(
        [
          createKeyValueRow('  ', '', false, 'kv-1'),
          createKeyValueRow('FOO', 'bar', false, 'kv-2'),
        ],
        'invalid env',
      ),
      { FOO: 'bar' },
    );

    // Duplicate and forbidden keys are rejected with the provided error message.
    for (const invalidRows of [
      [createKeyValueRow('DUP', '1', false, 'kv-1'), createKeyValueRow('DUP', '2', false, 'kv-2')],
      [createKeyValueRow('__proto__', '1', false, 'kv-1')],
      [createKeyValueRow('constructor', '1', false, 'kv-1')],
      [createKeyValueRow('prototype', '1', false, 'kv-1')],
      [createKeyValueRow('', 'orphan', false, 'kv-1')],
    ]) {
      assert.isTrue(hasInvalidKeyValueRows(invalidRows));
      assert.throws(
        () => keyValueRowsToRecord(invalidRows, 'custom env error'),
        'custom env error',
      );
    }
  });

  it('classifies default secret rows and preserves existing names in bearPreset', () => {
    assert.isFalse(isDefaultSecretRow('', ''));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: testing env reference syntax.
    assert.isFalse(isDefaultSecretRow('API_KEY', '${MY_API_KEY}'));
    assert.isTrue(isDefaultSecretRow('Authorization', 'Bearer abc'));
    assert.isTrue(isDefaultSecretRow('MY_SECRET', 'val'));
    assert.isFalse(isDefaultSecretRow('LOG_LEVEL', 'debug'));

    assert.strictEqual(bearPreset('').name, 'bear');
    assert.strictEqual(bearPreset('my-bear').name, 'my-bear');
  });

  it('populates defaults and optional fields in editorFromServer', () => {
    const minimal = editorFromServer('bare', { command: '/usr/bin/mcp' });
    assert.strictEqual(minimal.original, 'bare');
    assert.strictEqual(minimal.name, 'bare');
    assert.strictEqual(minimal.command, '/usr/bin/mcp');
    assert.deepStrictEqual(minimal.args, []);
    assert.deepStrictEqual(minimal.env, []);
    assert.strictEqual(minimal.cwd, '');
    assert.isFalse(minimal.disabled);
    assert.isFalse(minimal.legacyProtocol);
    assert.isNull(minimal.token);
    assert.isNull(minimal.tokenRef);

    const full = editorFromServer('full', {
      command: '/usr/bin/mcp',
      args: ['--serve'],
      env: { API_KEY: 'secret-val', PLAIN: 'ok' },
      cwd: '/tmp',
      disabled: true,
      legacyProtocol: true,
      tokenRef: 'keychain:server:full',
    });
    assert.isTrue(full.disabled);
    assert.isTrue(full.legacyProtocol);
    assert.isNull(full.token);
    assert.strictEqual(full.tokenRef, 'keychain:server:full');
    assert.isFalse(hasInvalidKeyValueRows(full.env));
    assert.deepStrictEqual(keyValueRowsToRecord(full.env, 'invalid'), {
      API_KEY: 'secret-val',
      PLAIN: 'ok',
    });
  });

  it('validates formConfig across valid token/tokenRef configs and invalid shapes', () => {
    const validToken = JSON.stringify({
      gateway: { host: '127.0.0.1', port: 4123, token: 'a'.repeat(32) },
      mcpServers: {
        bear: { command: '/usr/bin/bear', args: ['mcp'], env: { FOO: 'bar' } },
      },
    });
    assert.isNotNull(formConfig(validToken, 'json'));

    const validTokenRefJsonc = `{
      // JSONC comment
      "gateway": { "host": "127.0.0.1", "port": 4123, "tokenRef": "keychain:gateway" },
      "mcpServers": {}
    }`;
    assert.isNotNull(formConfig(validTokenRefJsonc, 'jsonc'));

    // Valid token combined with non-string tokenRef must be rejected.
    assert.isNull(
      formConfig(
        JSON.stringify({
          gateway: { host: '127.0.0.1', port: 4123, token: 'a'.repeat(32), tokenRef: 123 },
          mcpServers: {},
        }),
        'json',
      ),
    );

    // Both token and tokenRef set -> rejected.
    assert.isNull(
      formConfig(
        JSON.stringify({
          gateway: {
            host: '127.0.0.1',
            port: 4123,
            token: 'a'.repeat(32),
            tokenRef: 'keychain:gateway',
          },
          mcpServers: {},
        }),
        'json',
      ),
    );

    // Neither token nor tokenRef -> rejected.
    assert.isNull(
      formConfig(
        JSON.stringify({
          gateway: { host: '127.0.0.1', port: 4123 },
          mcpServers: {},
        }),
        'json',
      ),
    );

    // Non-record mcpServers -> rejected.
    assert.isNull(
      formConfig(
        JSON.stringify({
          gateway: { host: '127.0.0.1', port: 4123, token: 'a'.repeat(32) },
          mcpServers: ['not-a-record'],
        }),
        'json',
      ),
    );

    // Non-record env on a backend -> rejected.
    assert.isNull(
      formConfig(
        JSON.stringify({
          gateway: { host: '127.0.0.1', port: 4123, token: 'a'.repeat(32) },
          mcpServers: { bad: { command: '/bin/sh', env: ['A=1'] } },
        }),
        'json',
      ),
    );

    // Non-string env value on a backend -> rejected.
    assert.isNull(
      formConfig(
        JSON.stringify({
          gateway: { host: '127.0.0.1', port: 4123, token: 'a'.repeat(32) },
          mcpServers: { bad: { command: '/bin/sh', env: { A: 42 } } },
        }),
        'json',
      ),
    );

    // Backend with url field -> rejected.
    assert.isNull(
      formConfig(
        JSON.stringify({
          gateway: { host: '127.0.0.1', port: 4123, token: 'a'.repeat(32) },
          mcpServers: { remote: { command: '/bin/sh', url: 'https://example.com' } },
        }),
        'json',
      ),
    );

    // Malformed JSON -> returns null without throwing.
    assert.isNull(formConfig('{ broken json', 'json'));
  });
});

describe('ServerEditorView', () => {
  it('redacts secret token and env values under Schema.encodeSync', () => {
    const tokenSecret = 'super-secret-custom-token-value-123456';
    const envSecret = 'env-secret-value-999999';

    const editor: ServerEditorState = {
      ...emptyEditor(),
      name: 'secure-server',
      command: '/usr/local/bin/mcp',
      token: Redacted.make(tokenSecret),
      env: [createKeyValueRow('API_KEY', envSecret)],
    };

    const propsEncoded = JSON.stringify(
      Schema.encodeSync(ServerEditorProps)(makeProps({ editor })),
    );
    const msgEncoded = JSON.stringify(
      Schema.encodeSync(ServerEditorMessage)(ServerEditorMessage.ChangedEditor({ editor })),
    );
    const genKeyEncoded = JSON.stringify(
      Schema.encodeSync(ServerEditorMessage)(
        ServerEditorMessage.GeneratedKey({ token: Redacted.make(tokenSecret) }),
      ),
    );
    const genKeyWireRedacted = JSON.stringify(
      Schema.encodeUnknownSync(
        MessageLog.redactSchema(ServerEditorMessage) as Schema.Codec<unknown>,
      )(ServerEditorMessage.GeneratedKey({ token: Redacted.make(tokenSecret) })),
    );
    const eventEncoded = JSON.stringify(
      Schema.encodeSync(ServerEditorEvent)(ServerEditorEvent.ChangedEditor({ editor })),
    );

    for (const encoded of [propsEncoded, msgEncoded, eventEncoded]) {
      assert.notInclude(encoded, tokenSecret);
      assert.notInclude(encoded, envSecret);
      assert.include(encoded, '<redacted>');
    }
    assert.notInclude(genKeyEncoded, tokenSecret);
    assert.include(genKeyEncoded, '<redacted>');
    assert.notInclude(genKeyWireRedacted, tokenSecret);
    assert.include(genKeyWireRedacted, '"~redacted":true');
  });

  it('handles Bear preset, ChangedEditor, Generate Key, locked guards, and submit/close events', () => {
    const story = Story.start(ServerEditorView, makeProps());
    assert.isFalse(story.model.showKey);

    // Bear preset fills default 'bear' when name is empty.
    story.send(ServerEditorMessage.ClickedBearPreset());
    const bearEvent = story.current.emitted[0];
    if (bearEvent?._tag === 'ChangedEditor') {
      assert.strictEqual(bearEvent.editor.name, 'bear');
      assert.include(bearEvent.editor.command, 'bearcli');
      story.emitted(bearEvent);
    } else {
      assert.fail('expected ChangedEditor event from Bear preset');
    }

    // Bear preset preserves a pre-typed name.
    story.send(ServerEditorMessage.ChangedTextField({ field: 'name', value: 'my-bear' }));
    story.emitted(ServerEditorEvent.ChangedEditor({ editor: story.model.editor }));
    story.send(ServerEditorMessage.ClickedBearPreset());
    assert.strictEqual(story.model.editor.name, 'my-bear');
    assert.include(story.model.editor.command, 'bearcli');
    assert.deepStrictEqual(story.model.editor.args, ['mcp-server']);
    story.emitted(ServerEditorEvent.ChangedEditor({ editor: story.model.editor }));

    // Direct ChangedEditor replaces working draft and emits ChangedEditor.
    const replaced: ServerEditorState = {
      ...emptyEditor(),
      name: 'replaced-server',
      command: '/opt/bin/server',
    };
    story.send(ServerEditorMessage.ChangedEditor({ editor: replaced }));
    assert.deepStrictEqual(story.model.editor, replaced);
    story.emitted(ServerEditorEvent.ChangedEditor({ editor: replaced }));

    // Generate Key produces a new token and clears tokenRef.
    const generated = Redacted.make('e'.repeat(64));
    story
      .send(ServerEditorMessage.ClickedGenerateKey())
      .expectExact(GenerateServerKey.make())
      .resolve(GenerateServerKey, ServerEditorMessage.GeneratedKey({ token: generated }));
    const genEvent = story.current.emitted[0];
    if (genEvent?._tag === 'ChangedEditor') {
      assert.isNotNull(genEvent.editor.token);
      assert.isNull(genEvent.editor.tokenRef);
      if (genEvent.editor.token) {
        assert.strictEqual(Redacted.value(genEvent.editor.token), 'e'.repeat(64));
      }
      story.emitted(genEvent);
    } else {
      assert.fail('expected ChangedEditor event from Generate Key');
    }

    // Repeated runs produce identical deterministic row IDs.
    const rowsA = recordToKeyValueRows({ A: '1', B: '2' });
    const rowsB = recordToKeyValueRows({ A: '1', B: '2' });
    assert.deepStrictEqual(
      rowsA.map((r) => r.id),
      ['kv-1', 'kv-2'],
    );
    assert.deepStrictEqual(
      rowsB.map((r) => r.id),
      ['kv-1', 'kv-2'],
    );
    story.send(ServerEditorMessage.AddedKeyValueRow());
    story.emitted(ServerEditorEvent.ChangedEditor({ editor: story.model.editor }));
    story.send(ServerEditorMessage.AddedKeyValueRow());
    story.emitted(ServerEditorEvent.ChangedEditor({ editor: story.model.editor }));
    assert.deepStrictEqual(
      story.model.editor.env.map((r) => r.id),
      ['kv-1', 'kv-2'],
    );

    story.send(ServerEditorMessage.ToggledShowKey());
    assert.isTrue(story.model.showKey);

    story.send(ServerEditorMessage.Submitted());
    story.emitted(ServerEditorEvent.Submitted());

    story.send(ServerEditorMessage.Closed());
    story.emitted(ServerEditorEvent.Closed());

    // Locked configuration ignores ClickedGenerateKey and late GeneratedKey.
    const lockedStory = Story.start(ServerEditorView, makeProps({ configurationLocked: true }));
    lockedStory.send(ServerEditorMessage.ClickedGenerateKey()).expectExact();
    lockedStory.send(ServerEditorMessage.GeneratedKey({ token: Redacted.make('z'.repeat(64)) }));
    assert.isNull(lockedStory.model.editor.token);
    assert.deepStrictEqual(lockedStory.current.emitted, []);
  });

  it.effect(
    'handles argument Enter/non-Enter keydown, removal, cwd, flags, Cancel, and editorError dismiss',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            editor: {
              ...emptyEditor(),
              name: 'my-server',
              command: '/usr/bin/mcp',
              args: ['--port'],
            },
            editorError: 'Failed to save server',
          }),
        );

        // Editor error alert renders and dismissing emits DismissedError.
        yield* play.expect(HtmlLocator.role('alert')).toHaveText('Failed to save server');
        yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));

        // Pressing non-Enter in arg input is ignored; pressing Enter appends a new arg.
        const firstArg = Locator.attr('placeholder', '--arg-1');
        yield* play.keydown(firstArg, 'a');
        yield* play.expectIgnored();
        assert.deepStrictEqual(play.root.model()?.editor.args, ['--port']);

        yield* play.keydown(firstArg, 'Enter');
        assert.deepStrictEqual(play.root.model()?.editor.args, ['--port', '']);

        // Typing into second arg updates it; clicking Remove argument 2 removes it.
        yield* play.type(Locator.attr('placeholder', '--arg-2'), '8080');
        assert.deepStrictEqual(play.root.model()?.editor.args, ['--port', '8080']);

        yield* play.click(HtmlLocator.role('button', { name: 'Remove argument 2' }));
        assert.deepStrictEqual(play.root.model()?.editor.args, ['--port']);

        // Typing into #server-editor-cwd updates cwd.
        yield* play.type(Locator.attr('id', 'server-editor-cwd'), '/Users/dev');
        assert.strictEqual(play.root.model()?.editor.cwd, '/Users/dev');

        // Toggling #server-editor-disabled and #server-editor-legacy flips boolean flags.
        yield* play.click(Locator.attr('id', 'server-editor-disabled'));
        assert.isTrue(play.root.model()?.editor.disabled);
        yield* play.click(Locator.attr('id', 'server-editor-legacy'));
        assert.isTrue(play.root.model()?.editor.legacyProtocol);

        // Clicking Cancel emits Closed.
        yield* play.click(HtmlLocator.role('button', { name: t('common.cancel') }));

        assert.isTrue(play.root.emitted.some((e) => e._tag === 'DismissedError'));
        assert.isTrue(play.root.emitted.some((e) => e._tag === 'Closed'));
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    // biome-ignore lint/suspicious/noTemplateCurlyInString: descriptive test title referencing env syntax.
    'handles env row secret toggle, ${ENV} lock indicator, row removal, and duplicate/forbidden env errors',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            editor: {
              ...emptyEditor(),
              name: 'env-server',
              command: '/usr/bin/mcp',
              env: [
                createKeyValueRow('API_KEY', 'secret-val', true, 'kv-1'),
                // biome-ignore lint/suspicious/noTemplateCurlyInString: testing env ref syntax.
                createKeyValueRow('REF_TOKEN', '${RUNTIME_TOKEN}', false, 'kv-2'),
                createKeyValueRow('', '', false, 'kv-3'),
              ],
            },
          }),
        );

        // First row is secret (type="password"), toggling 'Show value' flips to type="text" & 'Mask value'.
        const valueInputs = () =>
          // biome-ignore lint/suspicious/noTemplateCurlyInString: matching placeholder attribute.
          play.root.all(Locator.attr('placeholder', 'value or ${ENV_VAR}'));
        assert.strictEqual(valueInputs()[0]?.attrs?.type, 'password');

        yield* play.click(HtmlLocator.role('button', { name: 'Show value' }));
        assert.strictEqual(valueInputs()[0]?.attrs?.type, 'text');
        assert.isFalse(play.root.model()?.editor.env[0]?.secret);

        // Second row uses ${RUNTIME_TOKEN}: renders 'Environment variable reference' title & lock icon.
        const envRefBtn = play.root.get(Locator.attr('title', 'Environment variable reference'));
        assert.strictEqual(envRefBtn.attrs?.['aria-label'], 'Mask value');
        // Lock icon renders the lock path M7 11V7a5 5 0 0 1 10 0v4.
        const lockPaths = play.root.all(Locator.attr('d', 'M7 11V7a5 5 0 0 1 10 0v4'));
        assert.strictEqual(lockPaths.length, 1);

        // Remove named row ('Remove API_KEY') and empty row ('Remove row').
        yield* play.click(HtmlLocator.role('button', { name: 'Remove API_KEY' }));
        yield* play.click(HtmlLocator.role('button', { name: 'Remove row' }));
        assert.deepStrictEqual(
          play.root.model()?.editor.env.map((r) => r.id),
          ['kv-2'],
        );

        // Duplicate env keys trigger app.environmentInvalid and disable Apply.
        const dupPlay = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            editor: {
              ...emptyEditor(),
              name: 'dup-env',
              command: '/usr/bin/mcp',
              env: [
                createKeyValueRow('FOO', '1', false, 'kv-1'),
                createKeyValueRow('FOO', '2', false, 'kv-2'),
              ],
            },
          }),
        );
        yield* dupPlay.expect(Locator.text(t('app.environmentInvalid'))).toExist();
        yield* dupPlay
          .expect(HtmlLocator.role('button', { name: t('editor.apply') }))
          .toBeDisabled();

        // Forbidden env key (__proto__) triggers app.environmentInvalid and disables Apply.
        const forbiddenPlay = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            editor: {
              ...emptyEditor(),
              name: 'forbidden-env',
              command: '/usr/bin/mcp',
              env: [createKeyValueRow('__proto__', 'bad', false, 'kv-1')],
            },
          }),
        );
        yield* forbiddenPlay.expect(Locator.text(t('app.environmentInvalid'))).toExist();
        yield* forbiddenPlay
          .expect(HtmlLocator.role('button', { name: t('editor.apply') }))
          .toBeDisabled();
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'validates invalid name, allows edit-mode self-name, and re-shows sensitive env warning on new sensitive key',
    () =>
      Effect.gen(function* () {
        // Invalid name renders aria-invalid="true", app.serverFieldsInvalid, and disables Apply.
        const invalidPlay = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            editor: {
              ...emptyEditor(),
              name: 'bad name!',
              command: '/usr/bin/env',
            },
          }),
        );
        const nameInput = invalidPlay.root.get(Locator.attr('id', 'server-editor-name'));
        assert.strictEqual(nameInput.attrs?.['aria-invalid'], 'true');
        yield* invalidPlay.expect(Locator.text(t('app.serverFieldsInvalid'))).toExist();
        yield* invalidPlay
          .expect(HtmlLocator.role('button', { name: t('editor.apply') }))
          .toBeDisabled();

        // Edit-mode self-name ('existing' with original: 'existing') is NOT flagged duplicate.
        const editSelfPlay = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            editor: {
              ...emptyEditor(),
              original: 'existing',
              name: 'existing',
              command: '/usr/bin/env',
            },
            existingNames: ['existing', 'other'],
          }),
        );
        yield* editSelfPlay.expect(Locator.text(t('common.editServer'))).toExist();
        yield* editSelfPlay.expect(Locator.text(t('app.serverExists'))).toBeAbsent();
        assert.isUndefined(
          editSelfPlay.root.get(Locator.attr('id', 'server-editor-name')).attrs?.['aria-invalid'],
        );
        yield* editSelfPlay
          .expect(HtmlLocator.role('button', { name: t('editor.apply') }))
          .toBeDisabled(false);

        // Duplicate name + sensitive env warning + Keychain tokenRef + warning re-appearing on 2nd sensitive var.
        const play = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            editor: {
              ...emptyEditor(),
              name: 'existing',
              command: '/usr/bin/env',
              env: [createKeyValueRow('PATH', '/tmp/bin', false, 'kv-1')],
              tokenRef: 'keychain:server:existing',
            },
          }),
        );

        yield* play.expect(Locator.text(t('app.serverExists'))).toExist();
        yield* play
          .expect(Locator.text('Overrides sensitive execution environment variable(s): PATH'))
          .toExist();
        yield* play.expect(Locator.text(t('keys.stored'))).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: t('editor.apply') })).toBeDisabled();

        // Dismiss sensitive env warning for PATH.
        yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
        yield* play
          .expect(Locator.text('Overrides sensitive execution environment variable(s): PATH'))
          .toBeAbsent();

        // Adding a second sensitive env var (HOME) changes the signature so the warning re-appears.
        yield* play.click(HtmlLocator.role('button', { name: 'Add Row' }));
        const keyInputs = play.root.all(Locator.attr('placeholder', 'KEY'));
        assert.strictEqual(keyInputs.length, 2);
        const secondKeyInput: Locator.Locator = {
          description: 'second KEY input',
          all: (root) => {
            const match = Locator.attr('placeholder', 'KEY').all(root)[1];
            return match ? [match] : [];
          },
        };
        yield* play.type(secondKeyInput, 'HOME');
        yield* play
          .expect(Locator.text('Overrides sensitive execution environment variable(s): PATH, HOME'))
          .toExist();
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'switches auth mode custom <-> global, types custom key, and toggles key visibility in UI',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            editor: {
              ...emptyEditor(),
              name: 'auth-server',
              command: '/usr/bin/mcp',
            },
          }),
        );

        // Initially global: key input and generate button are absent.
        yield* play.expect(Locator.attr('id', 'server-editor-key')).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('editor.generateKey') }))
          .toBeAbsent();

        // Switch auth mode to 'custom': key input (type="password") and generate button appear.
        yield* play.change(Locator.attr('id', 'server-editor-auth'), 'custom');
        yield* play.expect(Locator.attr('id', 'server-editor-key')).toExist();
        assert.strictEqual(
          play.root.get(Locator.attr('id', 'server-editor-key')).attrs?.type,
          'password',
        );
        yield* play.expect(HtmlLocator.role('button', { name: t('editor.generateKey') })).toExist();

        // Typing custom key updates token.
        yield* play.type(Locator.attr('id', 'server-editor-key'), 'my-custom-secret-key');
        const token = play.root.model()?.editor.token ?? null;
        assert.isNotNull(token);
        if (token) {
          assert.strictEqual(Redacted.value(token), 'my-custom-secret-key');
        }

        // Clicking Show key flips input type="text" and aria-label to Hide key; clicking again flips back.
        yield* play.click(HtmlLocator.role('button', { name: t('editor.showKey') }));
        assert.strictEqual(
          play.root.get(Locator.attr('id', 'server-editor-key')).attrs?.type,
          'text',
        );
        yield* play.click(HtmlLocator.role('button', { name: t('editor.hideKey') }));
        assert.strictEqual(
          play.root.get(Locator.attr('id', 'server-editor-key')).attrs?.type,
          'password',
        );

        // Switching back to 'global' clears token and hides key input & generate button.
        yield* play.change(Locator.attr('id', 'server-editor-auth'), 'global');
        assert.isNull(play.root.model()?.editor.token);
        assert.isNull(play.root.model()?.editor.tokenRef);
        yield* play.expect(Locator.attr('id', 'server-editor-key')).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('editor.generateKey') }))
          .toBeAbsent();
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'enforces read-only inputs and disabled controls when configurationLocked is true',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          ServerEditorView,
          makeProps({
            configurationLocked: true,
            editor: {
              ...emptyEditor(),
              name: 'locked-server',
              command: '/usr/bin/mcp',
              args: ['--serve'],
              env: [createKeyValueRow('FOO', 'bar', false, 'kv-1')],
              token: Redacted.make('secret-token'),
            },
          }),
        );

        yield* play.expect(Locator.text(t('editor.lockedIntro'))).toExist();

        // Inputs carry readonly attribute.
        for (const id of [
          'server-editor-name',
          'server-editor-command',
          'server-editor-cwd',
          'server-editor-key',
        ]) {
          assert.strictEqual(play.root.get(Locator.attr('id', id)).attrs?.readonly, '');
        }

        // Pressing Enter in arg input while locked is ignored (does not add an arg).
        yield* play.keydown(Locator.attr('placeholder', '--arg-1'), 'Enter');
        yield* play.expectIgnored();
        assert.deepStrictEqual(play.root.model()?.editor.args, ['--serve']);

        // Controls and modal close button are disabled.
        yield* play.expect(Locator.attr('id', 'server-editor-auth')).toBeDisabled();
        yield* play.expect(Locator.attr('id', 'server-editor-legacy')).toBeDisabled();
        yield* play.expect(Locator.attr('id', 'server-editor-disabled')).toBeDisabled();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('editor.bearPreset') }))
          .toBeDisabled();
        yield* play.expect(HtmlLocator.role('button', { name: 'Add Argument' })).toBeDisabled();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Remove argument 1' }))
          .toBeDisabled();
        yield* play.expect(HtmlLocator.role('button', { name: 'Add Row' })).toBeDisabled();
        yield* play.expect(HtmlLocator.role('button', { name: 'Remove FOO' })).toBeDisabled();
        yield* play.expect(HtmlLocator.role('button', { name: 'Mask value' })).toBeDisabled();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('editor.generateKey') }))
          .toBeDisabled();
        yield* play.expect(HtmlLocator.role('button', { name: t('editor.apply') })).toBeDisabled();
        yield* play
          .expect(HtmlLocator.role('button', { name: t('common.closeDialog') }))
          .toBeDisabled();
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect('renders invalid environment row error and disables apply', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        ServerEditorView,
        makeProps({
          editor: {
            ...emptyEditor(),
            name: 'local-stdio',
            command: '/usr/local/bin/mcp',
            env: [createKeyValueRow('', 'orphan-value')],
          },
        }),
      );

      yield* play.expect(Locator.text(t('editor.command'))).toExist();
      yield* play.expect(Locator.text(t('app.environmentInvalid'))).toExist();
      yield* play.expect(HtmlLocator.role('button', { name: t('editor.apply') })).toBeDisabled();
    }).pipe(Effect.provide(TestHost.layer())),
  );

  it('boundedly explores row edits, preset click, and auth toggles with deterministic IDs and redaction', () => {
    const envSecret = 'editor-env-secret-must-not-leak-12345';
    const tokenSecret = 'editor-token-secret-must-not-leak-67890';
    const generatedSecret = 'editor-generated-secret-must-not-leak-abcde';
    const encodeModel = Schema.encodeUnknownSync(
      MessageLog.redactSchema(ServerEditorModel) as Schema.Codec<unknown>,
    );
    const encodeEvent = Schema.encodeUnknownSync(
      MessageLog.redactSchema(ServerEditorEvent) as Schema.Codec<unknown>,
    );

    const explored = Story.explore(
      ServerEditorView,
      makeProps({
        editor: {
          ...emptyEditor(),
          env: [createKeyValueRow('API_KEY', '', true, 'kv-1')],
        },
      }),
      {
        messages: [
          ServerEditorMessage.AddedArg(),
          ServerEditorMessage.AddedKeyValueRow(),
          ServerEditorMessage.UpdatedKeyValueRowValue({
            id: 'kv-1',
            value: Redacted.make(envSecret),
          }),
          ServerEditorMessage.ClickedBearPreset(),
          ServerEditorMessage.ChangedAuthMode({ mode: 'custom' }),
          ServerEditorMessage.ChangedAuthMode({ mode: 'global' }),
          ServerEditorMessage.ChangedToken({ token: Redacted.make(tokenSecret) }),
          ServerEditorMessage.ClickedGenerateKey(),
        ],
        commands: [
          [
            GenerateServerKey,
            {
              success: () => [
                ServerEditorMessage.GeneratedKey({ token: Redacted.make(generatedSecret) }),
              ],
            },
          ],
        ],
        depth: 2,
        invariant: ({ model, emitted }) => {
          const ids = model.editor.env.map((row) => row.id);
          assert.strictEqual(new Set(ids).size, ids.length);
          for (const id of ids) {
            assert.match(id, /^kv-\d+$/);
          }
          const serialized = JSON.stringify(encodeModel(model));
          assert.notInclude(serialized, envSecret);
          assert.notInclude(serialized, tokenSecret);
          assert.notInclude(serialized, generatedSecret);
          for (const event of emitted) {
            const serializedEvent = JSON.stringify(encodeEvent(event));
            assert.notInclude(serializedEvent, envSecret);
            assert.notInclude(serializedEvent, tokenSecret);
            assert.notInclude(serializedEvent, generatedSecret);
          }
        },
      },
    );
    assert.isAbove(explored.states, 10);
  });
});
