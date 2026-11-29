import { assert, describe, it } from '@effect/vitest';
import { Redacted, Schema } from 'effect';

import {
  applyIncomingSnapshot,
  applyOperationSuccess,
  buildCommitPayload,
  computeDerivedState,
  formatImportNotice,
  initialAppModel,
  planServerApply,
  resolveUpdatesRequest,
} from '@mcp-gateway/mainview/effect-app/logic';
import {
  AppModel,
  type AppSnapshotRedacted,
  toRedactedSnapshot,
} from '@mcp-gateway/mainview/effect-app/schemas';
import {
  createKeyValueRow,
  emptyEditor,
  type ServerEditorState,
  ServerEditorStateSchema,
} from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import {
  applyGatewayMutation,
  GatewayMutation,
} from '@mcp-gateway/mainview/effect-settings/services';
import { type Locale, translator } from '@mcp-gateway/shared/i18n';
import type { AppSnapshot, ConfigFile } from '@mcp-gateway/shared/types';

const t = translator('en_US');

const SECRET_SENTINEL = 'SUPER_SECRET_TOKEN_XYZ_9876543210';

const makeSnapshot = (
  overrides: {
    configPath?: string;
    configFormat?: 'json' | 'jsonc';
    configText?: string;
    revision?: string;
    configError?: AppSnapshotRedacted['gateway']['configError'];
    operationalError?: AppSnapshotRedacted['gateway']['operationalError'];
    whatsNew?: string | null;
    updatePhase?: AppSnapshotRedacted['update']['phase'];
    updateSupported?: boolean;
    locale?: Locale;
  } = {},
): AppSnapshotRedacted =>
  toRedactedSnapshot({
    gateway: {
      configPath: overrides.configPath ?? '/Users/test/.mcp-gateway/mcp.json',
      configFormat: overrides.configFormat ?? 'json',
      configText:
        overrides.configText ??
        JSON.stringify({
          gateway: { host: '127.0.0.1', port: 8787, token: SECRET_SENTINEL },
          mcpServers: {
            bear: { command: '/usr/bin/bear', args: ['mcp'] },
          },
        }),
      revision: overrides.revision ?? 'rev-1',
      running: false,
      interfaces: [{ name: 'lo0', address: '127.0.0.1', netmask: '255.0.0.0', kind: 'loopback' }],
      network: 'loopback',
      keyMigration: { gateway: true, servers: [] },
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
    whatsNew: overrides.whatsNew ?? null,
    keyReminder: false,
    language: {
      preference: overrides.locale ?? 'system',
      locale: overrides.locale ?? 'en_US',
      system: 'en_US',
      available: ['en_US', 'de_DE'],
    },
    appearance: 'system',
  } satisfies AppSnapshot);

describe('effect-app logic', () => {
  it('formats import notices for 0, 1, and multiple imported servers', () => {
    assert.strictEqual(formatImportNotice(0), 'No new servers found in Claude Desktop or Cursor.');
    assert.strictEqual(formatImportNotice(1), 'Imported 1 server from Claude Desktop / Cursor.');
    assert.strictEqual(formatImportNotice(2), 'Imported 2 servers from Claude Desktop / Cursor.');
    assert.strictEqual(formatImportNotice(5), 'Imported 5 servers from Claude Desktop / Cursor.');
  });

  it('redacts configText, doc.text, and ServerEditor secrets during Schema.encodeSync', () => {
    const snap = makeSnapshot();
    const loaded = applyIncomingSnapshot(initialAppModel(), snap);
    const editorWithSecrets = {
      ...emptyEditor(),
      name: 'custom',
      token: Redacted.make('CUSTOM_SERVER_SECRET_1111'),
      env: [createKeyValueRow('API_KEY', 'ENV_SECRET_2222', true)],
      headers: [createKeyValueRow('Authorization', 'Bearer HEADER_SECRET_3333', true)],
    };
    const modelWithSecrets = {
      ...loaded,
      activeModal: { kind: 'serverEditor' as const, editor: editorWithSecrets },
    };

    const encodedApp = JSON.stringify(Schema.encodeSync(AppModel)(modelWithSecrets));
    assert.isFalse(encodedApp.includes(SECRET_SENTINEL));
    assert.isFalse(encodedApp.includes('CUSTOM_SERVER_SECRET_1111'));
    assert.isFalse(encodedApp.includes('ENV_SECRET_2222'));
    assert.isFalse(encodedApp.includes('HEADER_SECRET_3333'));

    const encodedEditor = JSON.stringify(
      Schema.encodeSync(ServerEditorStateSchema)(editorWithSecrets),
    );
    assert.isFalse(encodedEditor.includes('CUSTOM_SERVER_SECRET_1111'));
    assert.isFalse(encodedEditor.includes('ENV_SECRET_2222'));
    assert.isFalse(encodedEditor.includes('HEADER_SECRET_3333'));
  });

  it('updates doc and locale on incoming snapshot when clean with non-editor modal, and preserves doc when dirty, editing server, or editSequence advanced', () => {
    const snap1 = makeSnapshot({ revision: 'rev-1', locale: 'en_US' });
    const snap2 = makeSnapshot({
      revision: 'rev-2',
      locale: 'de_DE',
      configText: '{"gateway":{},"mcpServers":{}}',
    });

    const base = applyIncomingSnapshot(initialAppModel(), snap1);
    assert.strictEqual(base.doc?.revision, 'rev-1');

    // Non-editor modal open (keyMigration / updates) + clean doc updates both doc and locale
    for (const modal of [{ kind: 'keyMigration' as const }, { kind: 'updates' as const }]) {
      const updated = applyIncomingSnapshot({ ...base, activeModal: modal }, snap2);
      assert.strictEqual(updated.locale, 'de_DE');
      assert.strictEqual(updated.doc?.revision, 'rev-2');
      assert.strictEqual(updated.doc?.dirty, false);
      if (updated.doc) {
        assert.strictEqual(Redacted.value(updated.doc.text), '{"gateway":{},"mcpServers":{}}');
      }
    }

    // Dirty doc preserved
    const dirtyModel = {
      ...base,
      doc: { text: Redacted.make('dirty-draft'), revision: 'rev-1', dirty: true },
    };
    const afterDirtySnap = applyIncomingSnapshot(dirtyModel, snap2);
    assert.strictEqual(afterDirtySnap.snapshot?.gateway.revision, 'rev-2');
    assert.strictEqual(afterDirtySnap.locale, 'de_DE');
    assert.isNotNull(afterDirtySnap.doc);
    if (afterDirtySnap.doc) {
      assert.strictEqual(Redacted.value(afterDirtySnap.doc.text), 'dirty-draft');
    }
    assert.isTrue(computeDerivedState(afterDirtySnap, '').stale);

    // Server editor open preserves doc
    const editingModel = {
      ...base,
      activeModal: { kind: 'serverEditor' as const, editor: emptyEditor() },
    };
    const afterEditingSnap = applyIncomingSnapshot(editingModel, snap2);
    assert.strictEqual(afterEditingSnap.doc?.revision, 'rev-1');

    // Stale startedEditSeq preserves doc
    const editedModel = { ...base, editSequence: 3 };
    const afterStaleSnap = applyIncomingSnapshot(editedModel, snap2, 2);
    assert.strictEqual(afterStaleSnap.doc?.revision, 'rev-1');
  });

  it('handles all applyOperationSuccess branches (saved=false, doc=null, submittedText=null, text mismatch, concurrent edit, and reverted edit)', () => {
    const snap1 = makeSnapshot({ revision: 'rev-1' });
    const snap2Text = JSON.stringify({
      gateway: { host: '127.0.0.1', port: 9000, token: SECRET_SENTINEL },
      mcpServers: {},
    });
    const snap2 = makeSnapshot({ revision: 'rev-2', configText: snap2Text, locale: 'de_DE' });
    const base = applyIncomingSnapshot(initialAppModel(), snap1);
    assert.isNotNull(base.doc);
    if (!base.doc) return;
    const submittedText = base.doc.text;

    // 1. saved=false preserves existing doc untouched while updating snapshot & locale
    const dirtyBase = {
      ...base,
      doc: { text: Redacted.make('unsaved'), revision: 'rev-1', dirty: true },
    };
    const notSaved = applyOperationSuccess(dirtyBase, snap2, {
      saved: false,
      startedEditSeq: 0,
      submittedText,
    });
    assert.strictEqual(notSaved.doc, dirtyBase.doc);
    assert.strictEqual(notSaved.snapshot?.gateway.revision, 'rev-2');
    assert.strictEqual(notSaved.locale, 'de_DE');

    // 2. saved=true with doc=null keeps doc=null
    const noDoc = applyOperationSuccess(initialAppModel(), snap2, {
      saved: true,
      startedEditSeq: 0,
      submittedText: null,
    });
    assert.isNull(noDoc.doc);
    assert.strictEqual(noDoc.snapshot?.gateway.revision, 'rev-2');

    // 3. saved=true with submittedText=null treats model.doc.text as expected and cleans doc
    const nullSubmitted = applyOperationSuccess(base, snap2, {
      saved: true,
      startedEditSeq: 0,
      submittedText: null,
    });
    assert.strictEqual(nullSubmitted.doc?.dirty, false);
    assert.strictEqual(nullSubmitted.doc?.revision, 'rev-2');
    if (nullSubmitted.doc) {
      assert.strictEqual(Redacted.value(nullSubmitted.doc.text), snap2Text);
    }

    // 4. Matching editSequence + matching text clears dirty and replaces doc
    const clean = applyOperationSuccess(base, snap2, {
      saved: true,
      startedEditSeq: 0,
      submittedText,
    });
    assert.strictEqual(clean.doc?.dirty, false);
    assert.strictEqual(clean.doc?.revision, 'rev-2');

    // 5. editSequence === startedEditSeq BUT text mismatch keeps model.doc.text with updated revision
    const textMismatch = applyOperationSuccess(base, snap2, {
      saved: true,
      startedEditSeq: 0,
      submittedText: Redacted.make('different-submitted-text'),
    });
    assert.isNotNull(textMismatch.doc);
    if (textMismatch.doc) {
      assert.strictEqual(Redacted.value(textMismatch.doc.text), Redacted.value(base.doc.text));
      assert.strictEqual(textMismatch.doc.revision, 'rev-2');
      assert.isTrue(textMismatch.doc.dirty);
    }

    // 6. Concurrent edit while save was in flight keeps user's draft text and updates revision
    const concurrent = {
      ...base,
      editSequence: 1,
      doc: { text: Redacted.make('user-typed-more'), revision: 'rev-1', dirty: true },
    };
    const preserved = applyOperationSuccess(concurrent, snap2, {
      saved: true,
      startedEditSeq: 0,
      submittedText,
    });
    assert.isNotNull(preserved.doc);
    if (preserved.doc) {
      assert.strictEqual(Redacted.value(preserved.doc.text), 'user-typed-more');
      assert.strictEqual(preserved.doc.revision, 'rev-2');
      assert.isTrue(preserved.doc.dirty);
    }

    // 7. Concurrent edit reverted back to equal nextSnapshot.gateway.configText clears dirty=false
    const reverted = {
      ...base,
      editSequence: 2,
      doc: { text: Redacted.make(snap2Text), revision: 'rev-1', dirty: true },
    };
    const afterRevert = applyOperationSuccess(reverted, snap2, {
      saved: true,
      startedEditSeq: 0,
      submittedText,
    });
    assert.isNotNull(afterRevert.doc);
    if (afterRevert.doc) {
      assert.strictEqual(Redacted.value(afterRevert.doc.text), snap2Text);
      assert.strictEqual(afterRevert.doc.revision, 'rev-2');
      assert.isFalse(afterRevert.doc.dirty);
    }
  });

  it('computes derived state across whatsNew missing, competingDialog, updatesTriggerDisabled, dirty configError, filename fallback, and operationalError suppression', () => {
    const changelog = '## [1.0.0] - 2026-01-01\n\n- Initial release\n';

    // Filename fallback when snapshot is null
    const emptyDerived = computeDerivedState(initialAppModel(), changelog);
    assert.strictEqual(emptyDerived.filename, 'mcp.json');
    assert.isNull(emptyDerived.config);
    assert.isFalse(emptyDerived.dirty);
    assert.isFalse(emptyDerived.stale);

    const keyUnavailSnap = makeSnapshot({
      configPath: '/tmp/custom.jsonc',
      configError: { occurrenceId: 'err-1', code: 'KeyUnavailable', message: 'Keychain locked' },
      operationalError: { occurrenceId: 'op-1', code: 'BackendFailure', message: 'Boom' },
      whatsNew: '1.0.0',
    });
    const model = applyIncomingSnapshot(initialAppModel(), keyUnavailSnap);
    const derived = computeDerivedState(model, changelog);
    assert.strictEqual(derived.filename, 'custom.jsonc');
    assert.isNotNull(derived.config);
    assert.strictEqual(derived.operationalError?.occurrenceId, 'op-1');
    assert.isTrue(derived.whatsNewPending);
    assert.isTrue(derived.competingDialog);
    assert.isTrue(derived.updatesTriggerDisabled);

    // whatsNew version missing from changelog -> whatsNewPending is false
    const missingChangelogModel = applyIncomingSnapshot(
      initialAppModel(),
      makeSnapshot({ whatsNew: '9.9.9' }),
    );
    const missingDerived = computeDerivedState(missingChangelogModel, changelog);
    assert.isFalse(missingDerived.whatsNewPending);
    assert.isFalse(missingDerived.competingDialog);
    assert.isFalse(missingDerived.updatesTriggerDisabled);

    // competingDialog for serverEditor and keyMigration; updatesTriggerDisabled for busy & updateRestarting
    const cleanModel = applyIncomingSnapshot(initialAppModel(), makeSnapshot());
    assert.isTrue(
      computeDerivedState(
        { ...cleanModel, activeModal: { kind: 'serverEditor', editor: emptyEditor() } },
        changelog,
      ).competingDialog,
    );
    assert.isTrue(
      computeDerivedState({ ...cleanModel, activeModal: { kind: 'keyMigration' } }, changelog)
        .competingDialog,
    );
    assert.isFalse(
      computeDerivedState({ ...cleanModel, activeModal: { kind: 'updates' } }, changelog)
        .competingDialog,
    );
    assert.isTrue(
      computeDerivedState({ ...cleanModel, busy: true }, changelog).updatesTriggerDisabled,
    );
    const restartingModel = applyIncomingSnapshot(
      initialAppModel(),
      makeSnapshot({ updatePhase: 'restarting' }),
    );
    assert.isTrue(computeDerivedState(restartingModel, changelog).updatesTriggerDisabled);
    assert.isTrue(computeDerivedState(restartingModel, changelog).configurationLocked);

    // operationalError suppressed by dismissedOpErrorId AND by model.error !== null
    const dismissedOp = computeDerivedState({ ...model, dismissedOpErrorId: 'op-1' }, changelog);
    assert.strictEqual(dismissedOp.rawOperationalError?.occurrenceId, 'op-1');
    assert.isNull(dismissedOp.operationalError);

    const maskedByError = computeDerivedState(
      { ...model, error: 'Primary error banner' },
      changelog,
    );
    assert.strictEqual(maskedByError.rawOperationalError?.occurrenceId, 'op-1');
    assert.isNull(maskedByError.operationalError);

    // InvalidConfig hides form config when doc is clean, but keeps parsed config when doc is dirty
    const invalidSnap = makeSnapshot({
      configText: '{ broken',
      configError: { occurrenceId: 'err-2', code: 'InvalidConfig', message: 'Bad JSON' },
    });
    const invalidCleanModel = applyIncomingSnapshot(initialAppModel(), invalidSnap);
    assert.isNull(computeDerivedState(invalidCleanModel, changelog).config);

    const validDraftText = JSON.stringify({
      gateway: { host: '127.0.0.1', port: 8787, token: SECRET_SENTINEL },
      mcpServers: { draftSrv: { command: 'node' } },
    });
    const invalidDirtyModel = {
      ...invalidCleanModel,
      doc: { text: Redacted.make(validDraftText), revision: 'rev-1', dirty: true },
    };
    const invalidDirtyDerived = computeDerivedState(invalidDirtyModel, changelog);
    assert.isNotNull(invalidDirtyDerived.config);
    assert.isTrue(invalidDirtyDerived.existingNames.has('draftSrv'));
  });

  it('resolves updates requests across restarting, unsupported, already-open, and competing-modal deferral cases', () => {
    const changelog = '## [1.0.0] - 2026-01-01\n\n- Initial release\n';

    // 1. !updatesRequested or !updateState returns identical model reference
    const noSnap = initialAppModel();
    assert.strictEqual(resolveUpdatesRequest(noSnap, changelog), noSnap);
    const reqNoSnap = { ...noSnap, updatesRequested: true };
    assert.strictEqual(resolveUpdatesRequest(reqNoSnap, changelog), reqNoSnap);

    const idleModel = applyIncomingSnapshot(initialAppModel(), makeSnapshot());
    assert.strictEqual(resolveUpdatesRequest(idleModel, changelog), idleModel);

    // 2. updateRestarting: identity when no updates modal and !updatesRequested
    const restartingBase = applyIncomingSnapshot(
      initialAppModel(),
      makeSnapshot({ updatePhase: 'restarting' }),
    );
    assert.strictEqual(resolveUpdatesRequest(restartingBase, changelog), restartingBase);

    // updateRestarting preserves non-updates modal (serverEditor / keyMigration) while clearing updatesRequested
    const restartingWithEditor = {
      ...restartingBase,
      activeModal: { kind: 'serverEditor' as const, editor: emptyEditor() },
      updatesRequested: true,
    };
    const resEditor = resolveUpdatesRequest(restartingWithEditor, changelog);
    assert.strictEqual(resEditor.activeModal?.kind, 'serverEditor');
    assert.isFalse(resEditor.updatesRequested);

    // updateRestarting closes updates modal
    const restartingWithUpdates = {
      ...restartingBase,
      activeModal: { kind: 'updates' as const },
      updatesRequested: true,
    };
    const resClosed = resolveUpdatesRequest(restartingWithUpdates, changelog);
    assert.isNull(resClosed.activeModal);
    assert.isFalse(resClosed.updatesRequested);

    // 3. !updateState.supported closes updates modal and clears updatesRequested
    const unsupportedModel = {
      ...applyIncomingSnapshot(initialAppModel(), makeSnapshot({ updateSupported: false })),
      activeModal: { kind: 'updates' as const },
      updatesRequested: true,
    };
    const resUnsup = resolveUpdatesRequest(unsupportedModel, changelog);
    assert.isNull(resUnsup.activeModal);
    assert.isFalse(resUnsup.updatesRequested);

    // 4. updatesOpen && updatesRequested clears updatesRequested and keeps updates modal open
    const alreadyOpen = {
      ...idleModel,
      activeModal: { kind: 'updates' as const },
      updatesRequested: true,
    };
    const resAlreadyOpen = resolveUpdatesRequest(alreadyOpen, changelog);
    assert.deepStrictEqual(resAlreadyOpen.activeModal, { kind: 'updates' });
    assert.isFalse(resAlreadyOpen.updatesRequested);

    // 5. Deferral for busy, serverEditor, keyMigration, and whatsNew
    const deferredCases = [
      { ...idleModel, busy: true, updatesRequested: true },
      {
        ...idleModel,
        activeModal: { kind: 'serverEditor' as const, editor: emptyEditor() },
        updatesRequested: true,
      },
      {
        ...idleModel,
        activeModal: { kind: 'keyMigration' as const },
        updatesRequested: true,
      },
      {
        ...applyIncomingSnapshot(initialAppModel(), makeSnapshot({ whatsNew: '1.0.0' })),
        updatesRequested: true,
      },
    ];
    for (const candidate of deferredCases) {
      const resolved = resolveUpdatesRequest(candidate, changelog);
      assert.strictEqual(resolved, candidate);
      assert.isTrue(resolved.updatesRequested);
    }

    // Closing whatsNew promotes the deferred updates request
    const whatsNewDeferred = deferredCases[3];
    assert.isDefined(whatsNewDeferred);
    const promoted = resolveUpdatesRequest(
      { ...whatsNewDeferred, whatsNewClosed: true },
      changelog,
    );
    assert.deepStrictEqual(promoted.activeModal, { kind: 'updates' });
    assert.isFalse(promoted.updatesRequested);
  });

  it('validates and plans server edits cleanly across all fields and failure modes', () => {
    const config: ConfigFile = {
      gateway: { host: '127.0.0.1', port: 8787, token: SECRET_SENTINEL },
      mcpServers: {
        bear: { command: '/usr/bin/bear' },
      },
    };

    const badName = planServerApply({ ...emptyEditor(), name: '__proto__' }, config, t);
    assert.isFalse(badName.ok);

    const dupName = planServerApply({ ...emptyEditor(), name: 'bear', command: 'x' }, config, t);
    assert.isFalse(dupName.ok);
    if (!dupName.ok) assert.strictEqual(dupName.error, t('app.serverExists'));

    const emptyCustomKey = planServerApply(
      { ...emptyEditor(), name: 'notes', command: 'x', token: Redacted.make('') },
      config,
      t,
    );
    assert.isFalse(emptyCustomKey.ok);
    if (!emptyCustomKey.ok) assert.strictEqual(emptyCustomKey.error, t('app.serverKeyEmpty'));

    // Invalid args (non-array and non-string element)
    const nonArrayArgs = planServerApply(
      { ...emptyEditor(), name: 'ok', command: 'node', args: 'bad' as unknown as string[] },
      config,
      t,
    );
    assert.isFalse(nonArrayArgs.ok);
    if (!nonArrayArgs.ok) assert.strictEqual(nonArrayArgs.error, t('app.argumentsInvalid'));

    const nonStringArg = planServerApply(
      { ...emptyEditor(), name: 'ok', command: 'node', args: ['a', 42 as unknown as string] },
      config,
      t,
    );
    assert.isFalse(nonStringArg.ok);
    if (!nonStringArg.ok) assert.strictEqual(nonStringArg.error, t('app.argumentsInvalid'));

    // Invalid env (duplicate key and orphan value)
    const badEnv = planServerApply(
      {
        ...emptyEditor(),
        name: 'ok',
        command: 'node',
        env: [createKeyValueRow('  ', 'orphan')],
      },
      config,
      t,
    );
    assert.isFalse(badEnv.ok);
    if (!badEnv.ok) assert.strictEqual(badEnv.error, t('app.environmentInvalid'));

    // Non-Error thrown during args/env processing falls back to serverFieldsInvalid
    const throwingEditor = { ...emptyEditor(), name: 'ok', command: 'node' } as ServerEditorState;
    Object.defineProperty(throwingEditor, 'env', {
      get() {
        throw 'non-error-env-failure';
      },
    });
    const nonErrorEnv = planServerApply(throwingEditor, config, t);
    assert.isFalse(nonErrorEnv.ok);
    if (!nonErrorEnv.ok) assert.strictEqual(nonErrorEnv.error, t('app.serverFieldsInvalid'));

    // Add new server with trimmed name, custom token, tokenRef, cwd, legacyProtocol=true, disabled=true
    const addNew = planServerApply(
      {
        ...emptyEditor(),
        original: null,
        name: '  notes  ',
        command: '/usr/bin/notes',
        args: ['--serve'],
        env: [createKeyValueRow('MODE', 'read')],
        cwd: '/tmp/notes',
        disabled: true,
        legacyProtocol: true,
        token: Redacted.make('custom-server-token'),
        tokenRef: 'server:notes',
      },
      config,
      t,
    );
    assert.isTrue(addNew.ok);
    if (addNew.ok) {
      assert.isUndefined(addNew.rename);
      assert.deepStrictEqual(addNew.nextConfig.mcpServers.notes, {
        command: '/usr/bin/notes',
        args: ['--serve'],
        env: { MODE: 'read' },
        cwd: '/tmp/notes',
        disabled: true,
        legacyProtocol: true,
        token: 'custom-server-token',
        tokenRef: 'server:notes',
      });
    }

    // Same-name edit with whitespace trimming, token=null, empty cwd, legacyProtocol=false
    const sameNameEdit = planServerApply(
      {
        ...emptyEditor(),
        original: 'bear',
        name: '  bear  ',
        command: '/usr/bin/bear-new',
        args: [],
        env: [],
        cwd: '',
        disabled: false,
        legacyProtocol: false,
        token: null,
        tokenRef: null,
      },
      config,
      t,
    );
    assert.isTrue(sameNameEdit.ok);
    if (sameNameEdit.ok) {
      assert.isUndefined(sameNameEdit.rename);
      assert.deepStrictEqual(sameNameEdit.nextConfig.mcpServers.bear, {
        command: '/usr/bin/bear-new',
        args: [],
        env: {},
        cwd: undefined,
        disabled: false,
        legacyProtocol: undefined,
        token: undefined,
        tokenRef: undefined,
      });
    }

    // Rename edit
    const validRename = planServerApply(
      {
        ...emptyEditor(),
        original: 'bear',
        name: 'bear-v2',
        command: '/usr/bin/bear',
        args: ['--mcp'],
        env: [createKeyValueRow('API_KEY', 'secret-val', true)],
        legacyProtocol: false,
      },
      config,
      t,
    );
    assert.isTrue(validRename.ok);
    if (validRename.ok) {
      assert.deepStrictEqual(validRename.rename, { from: 'bear', to: 'bear-v2' });
      assert.isUndefined(validRename.nextConfig.mcpServers.bear);
      assert.isDefined(validRename.nextConfig.mcpServers['bear-v2']);
    }
  });

  it('handles buildCommitPayload for doc=null, snapshot=null, jsonc, valid rename, errors, and non-Error throws', () => {
    const validDraftConfig: ConfigFile = {
      gateway: { host: '127.0.0.1', port: 8787, token: SECRET_SENTINEL },
      mcpServers: {
        draftOnly: { command: '/usr/bin/draft' },
      },
    };

    // doc === null -> null
    assert.isNull(buildCommitPayload(initialAppModel(), validDraftConfig));

    // snapshot === null with non-null doc -> uses model.doc.text & model.doc.revision
    const docOnlyModel = {
      ...initialAppModel(),
      doc: {
        text: Redacted.make(JSON.stringify(validDraftConfig)),
        revision: 'doc-rev-9',
        dirty: false,
      },
    };
    const docOnlyResult = buildCommitPayload(docOnlyModel, {
      ...validDraftConfig,
      gateway: { ...validDraftConfig.gateway, port: 9123 },
    });
    assert.isTrue(docOnlyResult?.ok);
    if (docOnlyResult?.ok) {
      assert.strictEqual(docOnlyResult.expectedRevision, 'doc-rev-9');
      assert.strictEqual(
        (JSON.parse(Redacted.value(docOnlyResult.text)) as ConfigFile).gateway.port,
        9123,
      );
    }

    // jsonc format with valid rename preserves comments
    const jsoncText = `{
  // keep this comment
  "gateway": { "host": "127.0.0.1", "port": 8787, "token": "${SECRET_SENTINEL}" },
  "mcpServers": {
    "bear": { "command": "/usr/bin/bear" }
  }
}`;
    const jsoncSnap = makeSnapshot({ configFormat: 'jsonc', configText: jsoncText });
    const jsoncModel = applyIncomingSnapshot(initialAppModel(), jsoncSnap);
    const renameOk = buildCommitPayload(
      jsoncModel,
      {
        gateway: { host: '127.0.0.1', port: 8787, token: SECRET_SENTINEL },
        mcpServers: { 'bear-renamed': { command: '/usr/bin/bear' } },
      },
      { from: 'bear', to: 'bear-renamed' },
    );
    assert.isTrue(renameOk?.ok);
    if (renameOk?.ok) {
      const text = Redacted.value(renameOk.text);
      assert.isTrue(text.includes('// keep this comment'));
      assert.isTrue(text.includes('"bear-renamed"'));
      assert.isFalse(text.includes('"bear"'));
    }

    // Non-Error throw is stringified cleanly
    const throwingConfig = { ...validDraftConfig };
    Object.defineProperty(throwingConfig, 'mcpServers', {
      enumerable: true,
      get() {
        throw 'string-failure-payload';
      },
    });
    const nonErrResult = buildCommitPayload(docOnlyModel, throwingConfig);
    assert.deepStrictEqual(nonErrResult, { ok: false, error: 'string-failure-payload' });

    // Case 1: Invalid JSON syntax on disk while doc holds a valid unsaved draft
    const invalidDiskSnap = makeSnapshot({
      configText: '{ invalid json',
      configError: { occurrenceId: 'err-syntax', code: 'InvalidConfig', message: 'Syntax error' },
    });
    const dirtyModel = {
      ...applyIncomingSnapshot(initialAppModel(), invalidDiskSnap),
      doc: {
        text: Redacted.make(JSON.stringify(validDraftConfig)),
        revision: 'rev-1',
        dirty: true,
      },
    };
    const invalidResult = buildCommitPayload(dirtyModel, validDraftConfig);
    assert.isNotNull(invalidResult);
    assert.isFalse(invalidResult?.ok);
    if (invalidResult && !invalidResult.ok) {
      assert.isTrue(invalidResult.error.length > 0);
    }

    // Case 2: Valid on-disk JSON without the draft-only server being renamed
    const cleanDiskSnap = makeSnapshot({ configError: null });
    const renameModel = {
      ...applyIncomingSnapshot(initialAppModel(), cleanDiskSnap),
      doc: {
        text: Redacted.make(JSON.stringify(validDraftConfig)),
        revision: 'rev-1',
        dirty: true,
      },
    };
    const missingRenameResult = buildCommitPayload(
      renameModel,
      {
        ...validDraftConfig,
        mcpServers: { renamedDraft: { command: '/usr/bin/draft' } },
      },
      { from: 'draftOnly', to: 'renamedDraft' },
    );
    assert.isNotNull(missingRenameResult);
    assert.isFalse(missingRenameResult?.ok);
    if (missingRenameResult && !missingRenameResult.ok) {
      assert.isTrue(missingRenameResult.error.length > 0);
    }
  });

  it('allows buildCommitPayload to repair KeyUnavailable when on-disk JSON is syntactically valid', () => {
    const keyUnavailSnap = makeSnapshot({
      configText: JSON.stringify({
        gateway: { host: '127.0.0.1', port: 8787, tokenRef: 'keychain:missing' },
        mcpServers: {},
      }),
      configError: { occurrenceId: 'err-key', code: 'KeyUnavailable', message: 'Key missing' },
    });
    const model = applyIncomingSnapshot(initialAppModel(), keyUnavailSnap);
    const derived = computeDerivedState(model, '');
    assert.isNotNull(derived.config);
    if (!derived.config) return;

    const repairedToken = 'r'.repeat(32);
    const nextConfig: ConfigFile = {
      ...derived.config,
      gateway: applyGatewayMutation(
        derived.config.gateway,
        GatewayMutation.ReplaceTokenWithLiteral({ token: Redacted.make(repairedToken) }),
      ),
    };
    const result = buildCommitPayload(model, nextConfig);
    assert.isNotNull(result);
    assert.isTrue(result?.ok);
    if (result?.ok) {
      const parsed = JSON.parse(Redacted.value(result.text)) as ConfigFile;
      assert.strictEqual(parsed.gateway.token, repairedToken);
      assert.isUndefined(parsed.gateway.tokenRef);
    }
  });
});
