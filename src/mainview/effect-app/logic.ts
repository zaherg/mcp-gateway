import { Redacted } from 'effect';

import type { AppModelValue, AppSnapshotRedacted } from '@mcp-gateway/mainview/effect-app/schemas';
import {
  type DocumentRedacted,
  formConfig,
  keyValueRowsToRecord,
  type ServerEditorState,
} from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import { changelogSection } from '@mcp-gateway/shared/changelog';
import { editConfigDocument, SAFE_NAME } from '@mcp-gateway/shared/config-document';
import type { Locale, Translate } from '@mcp-gateway/shared/i18n';
import type { ConfigFile } from '@mcp-gateway/shared/types';

export interface Rename {
  readonly from: string;
  readonly to: string;
}

export const formatImportNotice = (count: number): string =>
  count === 0
    ? 'No new servers found in Claude Desktop or Cursor.'
    : `Imported ${count} ${count === 1 ? 'server' : 'servers'} from Claude Desktop / Cursor.`;

export const initialAppModel = (
  locale: Locale = 'en_US',
  title = 'MCP Gateway',
): AppModelValue => ({
  locale,
  title,
  snapshot: null,
  doc: null,
  editSequence: 0,
  generation: 0,
  error: null,
  dismissedOpErrorId: null,
  busy: false,
  updateBusy: false,
  activeModal: null,
  serverEditorOpenSeq: 0,
  editorError: null,
  keyMigrationStatus: 'idle',
  lastImport: null,
  showToken: false,
  rawOpen: false,
  whatsNewClosed: false,
  updatesRequested: false,
  tab: 'overview',
});

export const cleanDocFromSnapshot = (snapshot: AppSnapshotRedacted): DocumentRedacted => ({
  text: snapshot.gateway.configText,
  revision: snapshot.gateway.revision,
  dirty: false,
});

export const applyIncomingSnapshot = (
  model: AppModelValue,
  nextSnapshot: AppSnapshotRedacted,
  startedEditSeq: number = model.editSequence,
): AppModelValue => ({
  ...model,
  locale: nextSnapshot.language.locale,
  snapshot: nextSnapshot,
  doc:
    !model.doc?.dirty &&
    model.activeModal?.kind !== 'serverEditor' &&
    startedEditSeq === model.editSequence
      ? cleanDocFromSnapshot(nextSnapshot)
      : model.doc,
});

export const applyOperationSuccess = (
  model: AppModelValue,
  nextSnapshot: AppSnapshotRedacted,
  options: {
    readonly saved: boolean;
    readonly startedEditSeq: number;
    readonly submittedText: Redacted.Redacted<string> | null;
  },
): AppModelValue => {
  let doc = model.doc;
  if (options.saved && model.doc) {
    const expected = options.submittedText ?? model.doc.text;
    doc =
      model.editSequence === options.startedEditSeq &&
      Redacted.value(model.doc.text) === Redacted.value(expected)
        ? cleanDocFromSnapshot(nextSnapshot)
        : {
            text: model.doc.text,
            revision: nextSnapshot.gateway.revision,
            dirty:
              Redacted.value(model.doc.text) !== Redacted.value(nextSnapshot.gateway.configText),
          };
  }
  return { ...model, locale: nextSnapshot.language.locale, snapshot: nextSnapshot, doc };
};

const computeModalState = (model: AppModelValue, changelogText: string) => {
  const updateState = model.snapshot?.update;
  const updateRestarting = updateState?.phase === 'restarting';
  const whatsNewPending = Boolean(
    model.snapshot?.whatsNew &&
      !model.whatsNewClosed &&
      changelogSection(changelogText, model.snapshot.whatsNew),
  );
  const updatesOpen = model.activeModal?.kind === 'updates';
  const competingDialog =
    model.activeModal?.kind === 'serverEditor' ||
    model.activeModal?.kind === 'keyMigration' ||
    (model.activeModal === null && whatsNewPending);
  return {
    updateState,
    updateRestarting,
    configurationLocked: updateRestarting,
    whatsNewPending,
    updatesOpen,
    competingDialog,
    updatesTriggerDisabled: model.busy || updateRestarting || competingDialog,
  };
};

export const computeDerivedState = (model: AppModelValue, changelogText: string) => {
  const gateway = model.snapshot?.gateway;
  const doc = model.doc;
  const parsed = doc ? formConfig(Redacted.value(doc.text), gateway?.configFormat ?? 'json') : null;
  // An unreadable stored key leaves the file valid: keep the form, whose Generate is the repair.
  const config =
    gateway?.configError && gateway.configError.code !== 'KeyUnavailable' && !doc?.dirty
      ? null
      : parsed;
  const rawOperationalError = gateway?.operationalError ?? null;
  return {
    gateway,
    filename: gateway?.configPath.split('/').at(-1) ?? 'mcp.json',
    dirty: doc?.dirty ?? false,
    stale: Boolean(doc && gateway && doc.dirty && doc.revision !== gateway.revision),
    config,
    existingNames: new Set(Object.keys(config?.mcpServers ?? {})),
    rawOperationalError,
    operationalError:
      rawOperationalError &&
      rawOperationalError.occurrenceId !== model.dismissedOpErrorId &&
      !model.error
        ? rawOperationalError
        : null,
    ...computeModalState(model, changelogText),
  };
};

export type DerivedAppState = ReturnType<typeof computeDerivedState>;

export const resolveUpdatesRequest = (
  model: AppModelValue,
  changelogText: string,
): AppModelValue => {
  const modal = computeModalState(model, changelogText);
  const closeUpdates = model.activeModal?.kind === 'updates' ? null : model.activeModal;
  if (modal.updateRestarting)
    return closeUpdates === model.activeModal && !model.updatesRequested
      ? model
      : { ...model, activeModal: closeUpdates, updatesRequested: false };
  if (!model.updatesRequested || !modal.updateState) return model;
  if (!modal.updateState.supported)
    return { ...model, activeModal: closeUpdates, updatesRequested: false };
  if (modal.updatesOpen) return { ...model, updatesRequested: false };
  return modal.updatesTriggerDisabled
    ? model
    : { ...model, updatesRequested: false, activeModal: { kind: 'updates' } };
};

export type CommitPayloadResult =
  | {
      readonly ok: true;
      readonly text: Redacted.Redacted<string>;
      readonly expectedRevision: string;
    }
  | { readonly ok: false; readonly error: string }
  | null;

export const buildCommitPayload = (
  model: AppModelValue,
  nextConfig: ConfigFile,
  rename?: Rename,
): CommitPayloadResult => {
  if (!model.doc) return null;
  const gateway = model.snapshot?.gateway;
  const baseText = Redacted.value(gateway ? gateway.configText : model.doc.text);
  try {
    const nextText = editConfigDocument(
      baseText,
      nextConfig,
      gateway?.configFormat ?? 'json',
      rename ? { path: ['mcpServers'], ...rename } : undefined,
    );
    return {
      ok: true,
      text: Redacted.make(nextText),
      expectedRevision: gateway?.revision ?? model.doc.revision,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

export type ServerApplyPlan =
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly nextConfig: ConfigFile; readonly rename?: Rename };

export const planServerApply = (
  editor: ServerEditorState,
  config: ConfigFile,
  t: Translate,
): ServerApplyPlan => {
  const trimmedName = editor.name.trim();
  // Saving would reject the name anyway; "__proto__" would replace the draft's prototype.
  if (!SAFE_NAME.test(trimmedName)) return { ok: false, error: t('app.serverFieldsInvalid') };
  if (trimmedName !== editor.original && Object.hasOwn(config.mcpServers, trimmedName))
    return { ok: false, error: t('app.serverExists') };
  const rawToken = editor.token !== null ? Redacted.value(editor.token) : undefined;
  // An empty custom field is a mistake, not a request to inherit the global key.
  if (rawToken === '') return { ok: false, error: t('app.serverKeyEmpty') };

  let args: string[] | undefined;
  let env: Record<string, string> | undefined;
  let headers: Record<string, string> | undefined;
  try {
    if (editor.type === 'stdio') {
      if (!Array.isArray(editor.args) || !editor.args.every((arg) => typeof arg === 'string'))
        return { ok: false, error: t('app.argumentsInvalid') };
      args = [...editor.args];
      env = keyValueRowsToRecord(editor.env, t('app.environmentInvalid'));
    } else headers = keyValueRowsToRecord(editor.headers, t('app.headersInvalid'));
  } catch (failure) {
    return {
      ok: false,
      error: failure instanceof Error ? failure.message : t('app.serverFieldsInvalid'),
    };
  }
  // Spread last: these keys follow the transport fields in the saved file.
  const shared = {
    disabled: editor.disabled,
    // Omitted when off, so older versions can still read the file.
    legacyProtocol: editor.legacyProtocol || undefined,
    // Undefined removes the property, which restores global inheritance.
    token: rawToken,
    tokenRef: editor.tokenRef ?? undefined,
  };
  const servers = { ...config.mcpServers };
  if (editor.original) delete servers[editor.original];
  servers[trimmedName] =
    editor.type === 'stdio'
      ? { command: editor.command, args, env, cwd: editor.cwd || undefined, ...shared }
      : { url: editor.url, headers, ...shared };
  const rename =
    editor.original && editor.original !== trimmedName
      ? { from: editor.original, to: trimmedName }
      : undefined;
  return {
    ok: true,
    nextConfig: { ...config, mcpServers: servers },
    ...(rename ? { rename } : {}),
  };
};
