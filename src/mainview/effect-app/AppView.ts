import { Command, type Component, Subscription, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Layer, Redacted, Schema as S, Stream } from 'effect';

import {
  renderConfigBlockerBar,
  renderGatewayToggle,
  renderShell,
  renderUpdatesAction,
} from '@mcp-gateway/mainview/effect-app/chrome';
import {
  applyIncomingSnapshot,
  applyOperationSuccess,
  buildCommitPayload,
  cleanDocFromSnapshot,
  computeDerivedState,
  initialAppModel,
  planServerApply,
  syncCleanDoc,
} from '@mcp-gateway/mainview/effect-app/logic';
import {
  AppearancePreferenceSchema,
  AppModel,
  type AppModelValue,
  AppSnapshotRedactedSchema,
  KeyMigrationSchema,
  LocaleSchema,
  MenuCommandSchema,
  SocialLinkTargetSchema,
  type Tab,
  TabSchema,
  UpdateStatusSchema,
} from '@mcp-gateway/mainview/effect-app/schemas';
import {
  formatRpcError,
  GatewayRpc,
  type RpcOutcome,
  WindowEnv,
} from '@mcp-gateway/mainview/effect-app/services';
import { KeyMigrationView } from '@mcp-gateway/mainview/effect-dialogs/KeyMigrationView';
import { ServerEditorView } from '@mcp-gateway/mainview/effect-dialogs/ServerEditorView';
import {
  bearPreset,
  DocumentSchema,
  editorFromServer,
  emptyEditor,
  ServerEditorStateSchema,
} from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import { LogsCommandLayers, LogsView } from '@mcp-gateway/mainview/effect-logs/LogsView';
import { LogsDom } from '@mcp-gateway/mainview/effect-logs/services';
import {
  OverviewCommandLayers,
  OverviewView,
} from '@mcp-gateway/mainview/effect-overview/OverviewView';
import {
  RawConfigCommandLayers,
  RawConfigView,
} from '@mcp-gateway/mainview/effect-raw-config/RawConfigView';
import { SettingsView } from '@mcp-gateway/mainview/effect-settings/SettingsView';
import {
  applyGatewayMutation,
  GatewayMutation,
} from '@mcp-gateway/mainview/effect-settings/services';
import { alertClasses, button, icon, PANEL_CLASSES } from '@mcp-gateway/mainview/effect-ui';
import { UpdatesView } from '@mcp-gateway/mainview/effect-updates/UpdatesView';
import {
  CATALOG_LOCALES,
  localeTag,
  type MessageKey,
  parseLanguagePreference,
  resolveLocale,
  translator,
} from '@mcp-gateway/shared/i18n';
import {
  type AppearancePreference,
  type ConfigFile,
  needsLoginRetry,
  parseAppearancePreference,
} from '@mcp-gateway/shared/types';

const RedactedStr = S.Redacted(S.String);
const OptSnap = S.NullOr(AppSnapshotRedactedSchema);
const RpcFailureSchema = S.NullOr(
  S.Struct({ kind: S.Literals(['rpc', 'bridge']), message: S.String }),
);
type RpcFailure = typeof RpcFailureSchema.Type;
type RedactedSnapshot = typeof AppSnapshotRedactedSchema.Type;

export const GatewayOpActionSchema = UiSchema.TaggedEnum({
  Start: {},
  Stop: {},
  SaveConfig: { text: RedactedStr, expectedRevision: S.String, closeEditorOnSuccess: S.Boolean },
  OpenSocialLink: { target: SocialLinkTargetSchema },
  RevealConfig: {},
  OpenConfigInEditor: {},
  DismissKeyReminder: {},
  MigrateKeys: { gateway: S.Boolean, servers: S.Array(S.String), expectedRevision: S.String },
  SetLanguage: { preference: S.String },
  SetAppearance: { preference: AppearancePreferenceSchema },
  UpdatesRestart: {},
});

export const UpdateOpActionSchema = UiSchema.TaggedEnum({
  Check: {},
  Install: {},
  SetAutomatic: { automatic: S.Boolean },
});

export const DiscardPurposeSchema = S.Literals(['discardRaw', 'reloadMenu', 'updateRestart']);

export const RpcQuerySchema = UiSchema.TaggedEnum({
  LoadInitialSnapshot: { startedGeneration: S.Number, startedEditSeq: S.Number },
  ReloadFromMenu: {},
  ConfirmDiscard: { purpose: DiscardPurposeSchema },
  ConfirmDeleteServer: { name: S.String },
});

export const AppMessage = UiSchema.TaggedEnum({
  Bootstrapped: { locale: LocaleSchema, title: S.String },
  InitialSnapshotLoaded: {
    startedGeneration: S.Number,
    startedEditSeq: S.Number,
    snapshot: OptSnap,
    error: RpcFailureSchema,
  },
  SnapshotReceived: { snapshot: AppSnapshotRedactedSchema },
  MenuCommandReceived: { command: MenuCommandSchema },
  SystemAppearanceChanged: { scheme: S.Literals(['light', 'dark']) },
  GatewayOpFinished: {
    saved: S.Boolean,
    draft: S.Boolean,
    startedEditSeq: S.Number,
    submittedText: S.NullOr(RedactedStr),
    snapshot: OptSnap,
    closeEditorOnSuccess: S.Boolean,
    keyMigrationOp: S.Boolean,
    error: RpcFailureSchema,
  },
  UpdateOpFinished: {
    update: S.NullOr(UpdateStatusSchema),
    error: RpcFailureSchema,
    checked: S.optional(S.Boolean),
  },
  UpToDateNoteExpired: {},
  DiscardConfirmed: {
    purpose: DiscardPurposeSchema,
    confirmed: S.Boolean,
    error: RpcFailureSchema,
  },
  ReloadFromMenuFinished: { snapshot: OptSnap },
  DeleteServerConfirmed: { name: S.String, confirmed: S.Boolean },
  SelectedTab: { tab: TabSchema },
  OpenedRawConfigFromBlocker: {},
  ToggledShowToken: { show: S.Boolean },
  ChangedDoc: { doc: DocumentSchema },
  ReloadedFromDisk: {},
  RequestedDiscardRawConfig: {},
  RequestedSaveRawConfig: {},
  DismissedError: {},
  DismissedOperationalError: {},
  DismissedEditorError: {},
  ReportedError: { message: S.String },
  RequestedStartGateway: {},
  RequestedStopGateway: {},
  CommittedGatewayMutation: { mutation: GatewayMutation },
  OpenedServerEditor: { name: S.NullOr(S.String), bearPreset: S.Boolean },
  ChangedServerEditor: { editor: ServerEditorStateSchema },
  SubmittedServerEditor: {},
  ClosedModal: {},
  OpenedKeyMigration: {},
  SubmittedKeyMigration: { slots: KeyMigrationSchema },
  KeptKeysInFile: {},
  RequestedUpdateOp: { action: UpdateOpActionSchema },
  RequestedUpdateRestart: {},
  ToggledServer: { name: S.String, disabled: S.Boolean },
  RequestedDeleteServer: { name: S.String },
  ChangedLanguage: { preference: S.String },
  ChangedAppearance: { preference: S.String },
  RequestedOpenSocialLink: { target: SocialLinkTargetSchema },
  RequestedRevealConfig: {},
  RequestedOpenConfigInEditor: {},
  RequestedDismissKeyReminder: {},
});

const omitTag = <T extends { readonly _tag: string }>({ _tag: _, ...rest }: T) => rest;
const failureOf = (outcome: RpcOutcome<unknown>): RpcFailure =>
  outcome.ok ? null : { kind: outcome.error.kind, message: formatRpcError(outcome.error) };

export class BootstrapWindow extends Command.Service<BootstrapWindow>()(
  'mcp-gateway/app/BootstrapWindow',
  { args: {}, success: AppMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WindowEnv,
      (env) => () =>
        Effect.gen(function* () {
          const locale = resolveLocale(yield* env.initialLanguages());
          const title = yield* env.appTitle();
          yield* env.syncLang(localeTag(locale));
          yield* env.syncAppearance('system');
          return AppMessage.Bootstrapped({ locale, title });
        }),
    ),
  );
}

export class RunGatewayOperation extends Command.Service<RunGatewayOperation>()(
  'mcp-gateway/app/RunGatewayOperation',
  {
    args: {
      action: GatewayOpActionSchema,
      saved: S.Boolean,
      draft: S.Boolean,
      startedEditSeq: S.Number,
      submittedText: S.NullOr(RedactedStr),
    },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(GatewayRpc, (rpc) => ({ action, saved, draft, startedEditSeq, submittedText }) => {
      const base = {
        saved,
        draft,
        startedEditSeq,
        submittedText,
        closeEditorOnSuccess: action._tag === 'SaveConfig' && action.closeEditorOnSuccess,
        keyMigrationOp: action._tag === 'MigrateKeys',
      };
      const finish = (snapshot: RedactedSnapshot | null, error: RpcFailure) =>
        AppMessage.GatewayOpFinished({ ...base, snapshot, error });
      const map = <T>(
        effect: Effect.Effect<RpcOutcome<T>>,
        onOk: (value: T) => RedactedSnapshot | null,
      ) =>
        Effect.map(effect, (o) =>
          o.ok ? finish(onOk(o.value), null) : finish(null, failureOf(o)),
        );
      const snap = (e: Effect.Effect<RpcOutcome<RedactedSnapshot>>) =>
        map(e, (snapshot) => snapshot);
      const unit = (e: Effect.Effect<RpcOutcome<unknown>>) => map(e, () => null);
      switch (action._tag) {
        case 'SaveConfig': {
          const { text, expectedRevision } = action;
          return snap(rpc.saveConfig({ text, expectedRevision }));
        }
        case 'MigrateKeys':
          return snap(rpc.migrateKeys(omitTag(action)));
        case 'SetLanguage': {
          const pref = parseLanguagePreference(action.preference, CATALOG_LOCALES);
          return pref
            ? snap(rpc.setLanguage({ preference: pref }))
            : Effect.succeed(finish(null, null));
        }
        case 'SetAppearance':
          return snap(rpc.setAppearance(omitTag(action)));
        case 'Start':
          return snap(rpc.start());
        case 'Stop':
          return snap(rpc.stop());
        case 'DismissKeyReminder':
          return snap(rpc.dismissKeyReminder());
        case 'OpenSocialLink':
          return unit(rpc.openSocialLink(omitTag(action)));
        case 'RevealConfig':
          return unit(rpc.revealConfig());
        case 'OpenConfigInEditor':
          return unit(rpc.openConfigInEditor());
        case 'UpdatesRestart':
          return unit(rpc.updatesRestart());
      }
    }),
  );
}

export class RunUpdateOperation extends Command.Service<RunUpdateOperation>()(
  'mcp-gateway/app/RunUpdateOperation',
  { args: { action: UpdateOpActionSchema }, success: AppMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      GatewayRpc,
      (rpc) =>
        ({ action }) =>
          Effect.map(
            action._tag === 'Check'
              ? rpc.updatesCheck()
              : action._tag === 'Install'
                ? rpc.updatesInstall()
                : rpc.updatesSetAutomatic(omitTag(action)),
            (o) =>
              AppMessage.UpdateOpFinished({
                update: o.ok ? o.value : null,
                error: failureOf(o),
                checked: action._tag === 'Check',
              }),
          ),
    ),
  );
}

export const ExpireUpToDateNote = Command.make(
  'mcp-gateway/app/ExpireUpToDateNote',
  { mode: 'switch' },
  () => Effect.sleep('4000 millis').pipe(Effect.as(AppMessage.UpToDateNoteExpired())),
);

export class RunRpcQuery extends Command.Service<RunRpcQuery>()('mcp-gateway/app/RunRpcQuery', {
  args: { query: RpcQuerySchema },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(GatewayRpc, (rpc) => ({ query }) => {
      switch (query._tag) {
        case 'LoadInitialSnapshot':
          return Effect.map(rpc.snapshot(), (o) =>
            AppMessage.InitialSnapshotLoaded({
              startedGeneration: query.startedGeneration,
              startedEditSeq: query.startedEditSeq,
              snapshot: o.ok ? o.value : null,
              error: failureOf(o),
            }),
          );
        case 'ReloadFromMenu':
          return Effect.map(rpc.snapshot(), (o) =>
            AppMessage.ReloadFromMenuFinished({ snapshot: o.ok ? o.value : null }),
          );
        case 'ConfirmDiscard':
          return Effect.map(rpc.confirmDiscard(), (o) =>
            AppMessage.DiscardConfirmed({
              purpose: query.purpose,
              confirmed: o.ok && o.value,
              error: failureOf(o),
            }),
          );
        case 'ConfirmDeleteServer':
          return Effect.map(rpc.confirmDeleteServer(omitTag(query)), (o) =>
            AppMessage.DeleteServerConfirmed({ name: query.name, confirmed: o.ok && o.value }),
          );
      }
    }),
  );
}

export class SyncSideEffect extends Command.Service<SyncSideEffect>()(
  'mcp-gateway/app/SyncSideEffect',
  {
    args: {
      unsavedDirty: S.NullOr(S.Boolean),
      langTag: S.NullOr(S.String),
      appearance: S.NullOr(AppearancePreferenceSchema),
      scrollTop: S.Boolean,
    },
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* GatewayRpc;
      const env = yield* WindowEnv;
      return ({ unsavedDirty, langTag, appearance, scrollTop }) =>
        Effect.gen(function* () {
          if (unsavedDirty !== null) yield* rpc.setUnsavedRawConfigChecker(() => unsavedDirty);
          if (langTag !== null) yield* env.syncLang(langTag);
          if (appearance !== null) yield* env.syncAppearance(appearance);
          if (scrollTop) yield* env.scrollMainTop();
        });
    }),
  );
}

const EMPTY_SYNC = {
  unsavedDirty: null as boolean | null,
  langTag: null as string | null,
  appearance: null as AppearancePreference | null,
  scrollTop: false,
};
const syncEffect = (opts: Partial<typeof EMPTY_SYNC>) =>
  SyncSideEffect.make({ ...EMPTY_SYNC, ...opts });

export const AppCommandLayers = Layer.mergeAll(
  BootstrapWindow.layer,
  RunGatewayOperation.layer,
  RunUpdateOperation.layer,
  RunRpcQuery.layer,
  SyncSideEffect.layer,
);

/** All command and leaf service layers required by `AppView` and its children (requires `GatewayRpc | WindowEnv`). */
export const AppLiveLayers = Layer.mergeAll(
  AppCommandLayers,
  OverviewCommandLayers,
  RawConfigCommandLayers,
  LogsCommandLayers.pipe(Layer.provide(LogsDom.fromDocument)),
);

const finishTransition = (
  prev: AppModelValue,
  model: AppModelValue,
  options: { scrollTop?: boolean } = {},
) => {
  const nextDirty = model.doc?.dirty ?? false;
  const unsavedDirty = (prev.doc?.dirty ?? false) !== nextDirty ? nextDirty : null;
  const langTag = prev.locale !== model.locale ? localeTag(model.locale) : null;
  const nextApp = model.snapshot?.appearance ?? 'system';
  const appearance = (prev.snapshot?.appearance ?? 'system') !== nextApp ? nextApp : null;
  const { scrollTop = false } = options;
  const sideEffect =
    unsavedDirty !== null || langTag !== null || appearance !== null || scrollTop
      ? syncEffect({ unsavedDirty, langTag, appearance, scrollTop })
      : null;
  return { model, sideEffect };
};

type AppUpdate = Component.Step<AppModelValue, typeof AppMessage.Type, never, never>;
type Derived = ReturnType<typeof computeDerivedState>;
type DocValue = NonNullable<AppModelValue['doc']>;

const on =
  <M>(fn: () => M) =>
  () =>
    fn();
const derivedOf = ($: AppUpdate) => computeDerivedState($.model);
const runQuery = ($: AppUpdate, query: typeof RpcQuerySchema.Type) =>
  $.run(RunRpcQuery.make({ query }));
const rpcErrorText = ($: AppUpdate, error: RpcFailure, fallbackKey: MessageKey) =>
  error?.kind === 'rpc' ? error.message : translator($.model.locale)(fallbackKey);

const commit = ($: AppUpdate, nextModel: AppModelValue, options?: { scrollTop?: boolean }) => {
  const { model, sideEffect } = finishTransition($.model, nextModel, options);
  return sideEffect ? $.set(model).run(sideEffect) : $.set(model);
};

const switchTab = ($: AppUpdate, tab: Tab, extra?: Partial<AppModelValue>) =>
  commit($, { ...$.model, ...extra, tab }, { scrollTop: $.model.tab !== tab });

const openUpdatesSection = ($: AppUpdate) =>
  derivedOf($).updateRestarting ? $.model : switchTab($, 'updates');

const launchOp = (
  $: AppUpdate,
  nextBase: AppModelValue,
  action: typeof GatewayOpActionSchema.Type,
  options: {
    saved?: boolean;
    draft?: boolean;
    submittedText?: Redacted.Redacted<string> | null;
  } = {},
) => {
  const saved = options.saved ?? false;
  const { model, sideEffect } = finishTransition($.model, {
    ...nextBase,
    busy: true,
    error: null,
    generation: nextBase.generation + 1,
  });
  const op = RunGatewayOperation.make({
    action,
    saved,
    draft: options.draft ?? saved,
    startedEditSeq: nextBase.editSequence,
    submittedText: options.submittedText ?? null,
  });
  return sideEffect ? $.set(model).run(sideEffect, op) : $.set(model).run(op);
};

const saveConfigOp = (
  $: AppUpdate,
  text: Redacted.Redacted<string>,
  expectedRevision: string,
  submittedText: Redacted.Redacted<string> | null,
  closeEditorOnSuccess = false,
) =>
  launchOp(
    $,
    closeEditorOnSuccess ? { ...$.model, editorError: null } : $.model,
    GatewayOpActionSchema.SaveConfig({ text, expectedRevision, closeEditorOnSuccess }),
    { saved: true, draft: true, submittedText },
  );

const commitConfigEdit = (
  $: AppUpdate,
  nextConfig: ConfigFile,
  opts: {
    rename?: { from: string; to: string };
    closeEditor?: boolean;
    errorField?: 'error' | 'editorError';
  } = {},
) => {
  const payload = buildCommitPayload(
    $.model,
    nextConfig,
    opts.rename,
    translator($.model.locale)('toggle.saveFirst'),
  );
  if (!payload) return $.model;
  if (!payload.ok) return $.evolve({ [opts.errorField ?? 'error']: payload.error });
  return saveConfigOp(
    $,
    payload.text,
    payload.expectedRevision,
    $.model.doc?.text ?? null,
    opts.closeEditor,
  );
};

const resetCleanDoc = ($: AppUpdate, snapshot: RedactedSnapshot) =>
  commit($, {
    ...$.model,
    locale: snapshot.language.locale,
    snapshot,
    editSequence: $.model.editSequence + 1,
    doc: cleanDocFromSnapshot(snapshot),
    error: null,
  });

const canRestartUpdate = ($: AppUpdate) =>
  !$.model.busy && !derivedOf($).updateRestarting && $.model.snapshot?.update.phase === 'ready';

const startUpdateRestart = ($: AppUpdate) =>
  !canRestartUpdate($) ? $.model : launchOp($, $.model, GatewayOpActionSchema.UpdatesRestart());

const launchUnlockedOp = ($: AppUpdate, action: typeof GatewayOpActionSchema.Type) =>
  $.model.busy || derivedOf($).configurationLocked ? $.model : launchOp($, $.model, action);

const editable = <R>($: AppUpdate, fn: (d: Derived, config: ConfigFile) => R) => {
  const d = derivedOf($);
  return $.model.busy || d.configurationLocked || !d.config ? $.model : fn(d, d.config);
};

const cleanDocOp = (
  $: AppUpdate,
  action: (d: Derived, doc: DocValue) => typeof GatewayOpActionSchema.Type,
  extra?: Partial<AppModelValue>,
) => {
  const d = derivedOf($);
  const doc = $.model.doc;
  if ($.model.busy || d.configurationLocked || !doc || d.dirty) return $.model;
  return launchOp($, extra ? { ...$.model, ...extra } : $.model, action(d, doc), {
    saved: true,
    draft: false,
    submittedText: doc.text,
  });
};

const openEditorModal = (
  $: AppUpdate,
  editor: ReturnType<typeof emptyEditor>,
  tab: Tab = $.model.tab,
) =>
  switchTab($, tab, {
    ...(!$.model.busy && !$.model.doc?.dirty && $.model.snapshot
      ? { doc: cleanDocFromSnapshot($.model.snapshot) }
      : {}),
    serverEditorOpenSeq: $.model.serverEditorOpenSeq + 1,
    editorError: null,
    activeModal: { kind: 'serverEditor', editor },
  });

const subFrom = <A, R>(
  id: string,
  streamEffect: Effect.Effect<Stream.Stream<A>, never, R>,
  toMsg: (value: A) => typeof AppMessage.Type,
) => Subscription.make(id, Stream.unwrap(Effect.map(streamEffect, Stream.map(toMsg))));

const MENU_TAB_MAP: Partial<Record<typeof MenuCommandSchema.Type, { tab: Tab }>> = {
  'tab:overview': { tab: 'overview' },
  'tab:logs': { tab: 'logs' },
  'tab:settings': { tab: 'settings' },
  'tab:raw-config': { tab: 'config' },
  'tab:updates': { tab: 'updates' },
};

export const AppProps = S.Struct({});

export const AppView = Html.component({
  name: 'AppView',
  props: AppProps,
  model: AppModel,
  message: AppMessage,
}).make({
  init: ($) =>
    $.set(initialAppModel()).run(
      BootstrapWindow.make(),
      RunRpcQuery.make({
        query: RpcQuerySchema.LoadInitialSnapshot({ startedGeneration: 0, startedEditSeq: 0 }),
      }),
      syncEffect({ unsavedDirty: false }),
    ),
  subscriptions: ({ model }) => [
    subFrom(
      'snapshot-changed',
      Effect.map(GatewayRpc, (r) => r.subscribeSnapshot),
      (snapshot) => AppMessage.SnapshotReceived({ snapshot }),
    ),
    subFrom(
      'menu-command',
      Effect.map(GatewayRpc, (r) => r.subscribeMenuCommand),
      (command) => AppMessage.MenuCommandReceived({ command }),
    ),
    (model.snapshot?.appearance ?? 'system') === 'system' &&
      subFrom(
        'system-appearance',
        Effect.map(WindowEnv, (e) => e.subscribeColorScheme),
        (scheme) => AppMessage.SystemAppearanceChanged({ scheme }),
      ),
  ],
  update: {
    Bootstrapped: ($, { locale, title }) =>
      $.evolve({ title, locale: $.model.snapshot ? $.model.locale : locale }),
    InitialSnapshotLoaded: ($, { startedGeneration, startedEditSeq, snapshot, error }) =>
      startedGeneration !== $.model.generation
        ? $.model
        : error || !snapshot
          ? $.evolve({ error: rpcErrorText($, error, 'app.statusUnavailable') })
          : commit($, applyIncomingSnapshot($.model, snapshot, startedEditSeq)),
    SnapshotReceived: ($, { snapshot }) => {
      const becameUpToDate =
        $.model.snapshot?.update.phase === 'checking' &&
        snapshot.update.phase === 'idle' &&
        snapshot.update.checkedAt !== null;
      const showUpToDateNote = becameUpToDate
        ? true
        : snapshot.update.phase === 'idle'
          ? $.model.showUpToDateNote
          : false;
      const transition = commit($, {
        ...applyIncomingSnapshot($.model, snapshot),
        showUpToDateNote,
      });
      return becameUpToDate ? transition.run(ExpireUpToDateNote.make()) : transition;
    },
    SystemAppearanceChanged: ($) => $.run(syncEffect({ appearance: 'system' })),
    MenuCommandReceived: ($, { command }) => {
      const tabTarget = MENU_TAB_MAP[command];
      if (tabTarget) return switchTab($, tabTarget.tab, tabTarget);
      if (command === 'server:add') {
        const d = derivedOf($);
        if (!d.config || d.configurationLocked) return $.model;
        if (d.dirty) return $.evolve({ error: translator($.model.locale)('toggle.saveFirst') });
        return openEditorModal($, emptyEditor(), 'overview');
      }
      if (command === 'updates:open') return openUpdatesSection($);
      return runQuery(
        $,
        $.model.doc?.dirty
          ? RpcQuerySchema.ConfirmDiscard({ purpose: 'reloadMenu' })
          : RpcQuerySchema.ReloadFromMenu(),
      );
    },
    GatewayOpFinished: ($, msg) => {
      const t = translator($.model.locale);
      if (msg.error) {
        const error =
          msg.error.kind === 'rpc'
            ? msg.draft
              ? t('operations.saveFailed', { error: msg.error.message })
              : msg.error.message
            : t('operations.nativeFailed');
        const inServerEditor =
          msg.closeEditorOnSuccess && $.model.activeModal?.kind === 'serverEditor';
        return commit(
          $,
          syncCleanDoc({
            ...$.model,
            busy: false,
            generation: $.model.generation + 1,
            ...(inServerEditor ? { editorError: error } : { error }),
            keyMigrationStatus: msg.keyMigrationOp ? 'failed' : $.model.keyMigrationStatus,
          }),
        );
      }
      const next = msg.snapshot ? applyOperationSuccess($.model, msg.snapshot, msg) : $.model;
      const activeModal =
        msg.closeEditorOnSuccess && next.activeModal?.kind === 'serverEditor'
          ? null
          : next.activeModal;
      return commit(
        $,
        syncCleanDoc({
          ...next,
          busy: false,
          generation: next.generation + 1,
          activeModal,
          keyMigrationStatus: msg.keyMigrationOp ? 'done' : next.keyMigrationStatus,
        }),
      );
    },
    UpdateOpFinished: ($, { update, error, checked }) => {
      const becameUpToDate =
        !error && Boolean(checked) && update?.phase === 'idle' && update.checkedAt !== null;
      const showUpToDateNote = becameUpToDate
        ? true
        : update && update.phase !== 'idle'
          ? false
          : $.model.showUpToDateNote;
      const transition = commit($, {
        ...$.model,
        updateBusy: false,
        showUpToDateNote,
        ...(error || !update
          ? { error: rpcErrorText($, error, 'operations.updateFailed') }
          : { snapshot: $.model.snapshot ? { ...$.model.snapshot, update } : $.model.snapshot }),
      });
      return becameUpToDate ? transition.run(ExpireUpToDateNote.make()) : transition;
    },
    UpToDateNoteExpired: ($) => $.evolve({ showUpToDateNote: false }),
    DiscardConfirmed: ($, { purpose, confirmed, error }) => {
      if (error) return $.evolve({ error: rpcErrorText($, error, 'app.confirmUnavailable') });
      if (!confirmed) return $.model;
      if (purpose === 'discardRaw')
        return derivedOf($).configurationLocked || !$.model.snapshot
          ? $.model
          : resetCleanDoc($, $.model.snapshot);
      return purpose === 'reloadMenu'
        ? runQuery($, RpcQuerySchema.ReloadFromMenu())
        : startUpdateRestart($);
    },
    ReloadFromMenuFinished: ($, { snapshot }) => (snapshot ? resetCleanDoc($, snapshot) : $.model),
    DeleteServerConfirmed: ($, { name, confirmed }) =>
      !confirmed
        ? $.model
        : editable($, (_d, config) => {
            const { [name]: _, ...mcpServers } = config.mcpServers;
            return commitConfigEdit($, { ...config, mcpServers });
          }),
    SelectedTab: ($, { tab }) => switchTab($, tab),
    OpenedRawConfigFromBlocker: ($) => switchTab($, 'config'),
    ToggledShowToken: ($, { show }) => $.evolve({ showToken: show }),
    ChangedDoc: ($, { doc }) =>
      commit($, { ...$.model, editSequence: $.model.editSequence + 1, doc }),
    ReloadedFromDisk: ($) =>
      derivedOf($).configurationLocked || !$.model.snapshot
        ? $.model
        : resetCleanDoc($, $.model.snapshot),
    RequestedDiscardRawConfig: ($) => {
      const d = derivedOf($);
      return $.model.busy || d.configurationLocked || !d.gateway
        ? $.model
        : runQuery($, RpcQuerySchema.ConfirmDiscard({ purpose: 'discardRaw' }));
    },
    RequestedSaveRawConfig: ($) =>
      $.model.busy || derivedOf($).configurationLocked || !$.model.doc
        ? $.model
        : saveConfigOp($, $.model.doc.text, $.model.doc.revision, $.model.doc.text),
    DismissedError: ($) =>
      $.evolve({
        error: null,
        dismissedOpErrorId:
          derivedOf($).rawOperationalError?.occurrenceId ?? $.model.dismissedOpErrorId,
      }),
    DismissedOperationalError: ($) => {
      const id = derivedOf($).rawOperationalError?.occurrenceId;
      return id ? $.evolve({ dismissedOpErrorId: id }) : $.model;
    },
    DismissedEditorError: ($) => $.evolve({ editorError: null }),
    ReportedError: ($, { message }) => $.evolve({ error: message }),
    RequestedStartGateway: ($) =>
      $.model.busy ? $.model : launchOp($, $.model, GatewayOpActionSchema.Start()),
    RequestedStopGateway: ($) =>
      $.model.busy ? $.model : launchOp($, $.model, GatewayOpActionSchema.Stop()),
    CommittedGatewayMutation: ($, { mutation }) =>
      editable($, (_d, config) =>
        commitConfigEdit($, { ...config, gateway: applyGatewayMutation(config.gateway, mutation) }),
      ),
    OpenedServerEditor: ($, { name, bearPreset: useBearPreset }) => {
      const d = derivedOf($);
      if (d.configurationLocked) return $.model;
      let editor = emptyEditor();
      if (name && d.config) {
        const server = d.config.mcpServers[name];
        if (!server) return $.model;
        editor = editorFromServer(name, server);
      } else if (useBearPreset) editor = { ...editor, ...bearPreset() };
      return openEditorModal($, editor);
    },
    ChangedServerEditor: ($, { editor }) =>
      derivedOf($).configurationLocked || $.model.activeModal?.kind !== 'serverEditor'
        ? $.model
        : $.evolve({ activeModal: { kind: 'serverEditor', editor } }),
    SubmittedServerEditor: ($) =>
      editable($, (_d, config) => {
        if ($.model.activeModal?.kind !== 'serverEditor') return $.model;
        const plan = planServerApply(
          $.model.activeModal.editor,
          config,
          translator($.model.locale),
        );
        return plan.ok
          ? commitConfigEdit($, plan.nextConfig, {
              rename: plan.rename,
              closeEditor: true,
              errorField: 'editorError',
            })
          : $.evolve({ editorError: plan.error });
      }),
    ClosedModal: ($) =>
      commit(
        $,
        syncCleanDoc({
          ...$.model,
          activeModal: null,
          editorError: null,
          keyMigrationStatus: 'idle',
        }),
      ),
    OpenedKeyMigration: ($) =>
      commit(
        $,
        syncCleanDoc({
          ...$.model,
          editorError: null,
          keyMigrationStatus: 'idle',
          activeModal: { kind: 'keyMigration' },
        }),
      ),
    SubmittedKeyMigration: ($, { slots }) =>
      cleanDocOp(
        $,
        (_d, doc) =>
          GatewayOpActionSchema.MigrateKeys({
            gateway: slots.gateway,
            servers: [...slots.servers],
            expectedRevision: doc.revision,
          }),
        { keyMigrationStatus: 'moving' },
      ),
    KeptKeysInFile: ($) => {
      const closed = syncCleanDoc({
        ...$.model,
        activeModal: null,
        keyMigrationStatus: 'idle' as const,
      });
      return $.model.busy || derivedOf($).configurationLocked
        ? commit($, closed)
        : launchOp($, closed, GatewayOpActionSchema.DismissKeyReminder());
    },
    RequestedUpdateOp: ($, { action }) =>
      $.model.updateBusy
        ? $.model
        : $.evolve({
            updateBusy: true,
            error: null,
            ...(action._tag === 'Check' ? { showUpToDateNote: false } : {}),
          }).run(RunUpdateOperation.make({ action })),
    RequestedUpdateRestart: ($) =>
      !canRestartUpdate($)
        ? $.model
        : $.model.doc?.dirty
          ? runQuery($, RpcQuerySchema.ConfirmDiscard({ purpose: 'updateRestart' }))
          : startUpdateRestart($),
    ToggledServer: ($, { name, disabled }) =>
      editable($, (d, config) => {
        const server = config.mcpServers[name];
        return !$.model.doc || d.dirty || !server
          ? $.model
          : commitConfigEdit($, {
              ...config,
              mcpServers: { ...config.mcpServers, [name]: { ...server, disabled } },
            });
      }),
    RequestedDeleteServer: ($, { name }) =>
      editable($, (d) =>
        d.dirty
          ? $.evolve({ error: translator($.model.locale)('toggle.saveFirst') })
          : runQuery($, RpcQuerySchema.ConfirmDeleteServer({ name })),
      ),
    ChangedLanguage: ($, { preference }) =>
      launchUnlockedOp($, GatewayOpActionSchema.SetLanguage({ preference })),
    ChangedAppearance: ($, { preference }) => {
      const parsed = parseAppearancePreference(preference);
      return parsed
        ? launchUnlockedOp($, GatewayOpActionSchema.SetAppearance({ preference: parsed }))
        : $.model;
    },
    RequestedOpenSocialLink: ($, { target }) =>
      launchUnlockedOp($, GatewayOpActionSchema.OpenSocialLink({ target })),
    RequestedRevealConfig: ($) => launchUnlockedOp($, GatewayOpActionSchema.RevealConfig()),
    RequestedOpenConfigInEditor: ($) =>
      launchUnlockedOp($, GatewayOpActionSchema.OpenConfigInEditor()),
    RequestedDismissKeyReminder: ($) =>
      launchUnlockedOp($, GatewayOpActionSchema.DismissKeyReminder()),
  },
  view: (h, model) => {
    const { locale, busy, error, doc, snapshot, tab, showToken } = model;
    const t = translator(locale);
    const d = computeDerivedState(model);
    const { gateway, config, dirty, configurationLocked, updateState } = d;
    const opErrorProp = d.operationalError
      ? { code: d.operationalError.code, message: d.operationalError.message }
      : null;
    const onUpdateOp = (action: typeof UpdateOpActionSchema.Type) =>
      AppMessage.RequestedUpdateOp({ action });
    const sharedAlertEmits = {
      DismissedError: on(AppMessage.DismissedError),
      DismissedOperationalError: on(AppMessage.DismissedOperationalError),
      RequestedOpenKeyMigration: on(AppMessage.OpenedKeyMigration),
    };
    const modal = model.activeModal;
    const activeDialog =
      modal?.kind === 'serverEditor'
        ? ServerEditorView(h, {
            key: `server-editor-${model.serverEditorOpenSeq}`,
            props: {
              locale,
              editor: modal.editor,
              existingNames: [...d.existingNames],
              editorError: model.editorError,
              configurationLocked,
            },
            onEmit: {
              ChangedEditor: AppMessage.ChangedServerEditor,
              Submitted: on(AppMessage.SubmittedServerEditor),
              Closed: on(AppMessage.ClosedModal),
              DismissedError: on(AppMessage.DismissedEditorError),
            },
          })
        : modal?.kind === 'keyMigration'
          ? snapshot &&
            KeyMigrationView(h, {
              key: 'key-migration',
              props: {
                locale,
                slots: snapshot.gateway.keyMigration,
                dirty,
                busy: busy || configurationLocked,
                status: model.keyMigrationStatus,
                error,
                filename: d.filename,
              },
              onEmit: {
                RequestedMove: AppMessage.SubmittedKeyMigration,
                RequestedKeep: on(AppMessage.KeptKeysInFile),
                RequestedClose: on(AppMessage.ClosedModal),
              },
            })
          : null;

    const gw = config?.gateway;
    const activeTab =
      tab === 'logs'
        ? LogsView(h, {
            key: 'logs',
            props: { servers: gateway?.servers.map((s) => s.name) ?? [], locale },
          })
        : tab === 'overview'
          ? OverviewView(h, {
              key: 'overview',
              props: {
                locale,
                hasConfig: config !== null,
                dirty,
                running: Boolean(gateway?.running),
                revision: gateway?.revision ?? null,
                listenerAddress: gw ? `${gw.host}:${gw.port}` : null,
                configurationLocked,
                hasConfigError: Boolean(gateway?.configError),
                configErrorCode: gateway?.configError?.code ?? null,
                error,
                operationalError: opErrorProp,
                keyReminder: Boolean(snapshot?.keyReminder),
                servers: config
                  ? Object.entries(config.mcpServers).map(([name, server]) => {
                      const live = gateway?.servers.find((item) => item.name === name);
                      return {
                        name,
                        target: server.command,
                        disabled: Boolean(server.disabled),
                        status: live?.status ?? (server.disabled ? 'disabled' : 'stopped'),
                        hasLive: live !== undefined,
                        liveError: live?.error?.message ?? null,
                      };
                    })
                  : [],
              },
              onEmit: {
                ...sharedAlertEmits,
                DismissedKeyReminder: on(AppMessage.RequestedDismissKeyReminder),
                RequestedOpenServerEditor: ({ name }) =>
                  AppMessage.OpenedServerEditor({ name, bearPreset: false }),
                RequestedOpenBearPreset: () =>
                  AppMessage.OpenedServerEditor({ name: null, bearPreset: true }),
                RequestedToggleServer: AppMessage.ToggledServer,
                RequestedDeleteServer: AppMessage.RequestedDeleteServer,
                ReportedError: AppMessage.ReportedError,
              },
            })
          : tab === 'config'
            ? gateway &&
              doc &&
              RawConfigView(h, {
                key: 'raw-config',
                props: {
                  locale,
                  visible: true,
                  locked: configurationLocked || busy,
                  format: gateway.configFormat,
                  filename: d.filename,
                  configPath: gateway.configPath,
                  savedConfigText: gateway.configText,
                  doc,
                  editSequence: model.editSequence,
                  error,
                  operationalError: opErrorProp,
                },
                onEmit: {
                  ChangedDoc: AppMessage.ChangedDoc,
                  RequestedDiscardRawConfig: on(AppMessage.RequestedDiscardRawConfig),
                  RequestedSaveRawConfig: on(AppMessage.RequestedSaveRawConfig),
                  RequestedRevealConfig: on(AppMessage.RequestedRevealConfig),
                  RequestedOpenConfigInEditor: on(AppMessage.RequestedOpenConfigInEditor),
                  DismissedError: on(AppMessage.DismissedError),
                  DismissedOperationalError: on(AppMessage.DismissedOperationalError),
                },
              })
            : tab === 'updates'
              ? updateState &&
                h.section.class(`${PANEL_CLASSES} p-5`).children(
                  UpdatesView(h, {
                    key: 'updates-tab',
                    props: {
                      locale,
                      updateState,
                      error,
                      linkDisabled: busy || configurationLocked,
                    },
                    onEmit: {
                      RequestedDismissError: on(AppMessage.DismissedError),
                      RequestedOpenChangelog: () =>
                        AppMessage.RequestedOpenSocialLink({ target: 'changelog' }),
                    },
                  }),
                )
              : snapshot &&
                SettingsView(h, {
                  key: 'settings',
                  props: {
                    locale,
                    filename: d.filename,
                    hasSnapshot: true,
                    busy,
                    configurationLocked,
                    showToken,
                    error,
                    operationalError: opErrorProp,
                    revision: gateway?.revision ?? null,
                    appearance: snapshot.appearance,
                    languagePreference: snapshot.language.preference,
                    availableLanguages: [...snapshot.language.available],
                    login: snapshot.login,
                    retryLogin: Boolean(
                      gw &&
                        !gateway?.configError &&
                        needsLoginRetry(snapshot.login, gw.launchAtLogin ?? false),
                    ),
                    interfaces: gateway
                      ? gateway.interfaces.map(({ name, address, kind }) => ({
                          name,
                          address,
                          kind,
                        }))
                      : [],
                    hasMovableKeys: Boolean(
                      gateway?.keyMigration &&
                        (gateway.keyMigration.gateway || gateway.keyMigration.servers.length > 0),
                    ),
                    savedConfig: gw
                      ? {
                          host: gw.host,
                          port: gw.port,
                          allowedPeers: gw.allowedPeers ? [...gw.allowedPeers] : null,
                          token: gw.token !== undefined ? Redacted.make(gw.token) : null,
                          tokenRef: gw.tokenRef ?? null,
                          launchAtLogin: Boolean(gw.launchAtLogin),
                          autoStart: Boolean(gw.autoStart),
                          keepAwake: Boolean(gw.keepAwake),
                        }
                      : null,
                    automaticUpdates: updateState?.supported
                      ? updateState.automaticUpdates
                      : undefined,
                    automaticUpdatesDisabled: busy || model.updateBusy || configurationLocked,
                  },
                  onEmit: {
                    ...sharedAlertEmits,
                    CommittedGatewayMutation: AppMessage.CommittedGatewayMutation,
                    ToggledShowToken: AppMessage.ToggledShowToken,
                    ChangedAppearance: AppMessage.ChangedAppearance,
                    ChangedLanguage: AppMessage.ChangedLanguage,
                    RequestedToggleAutomaticUpdates: ({ automatic }) =>
                      onUpdateOp(UpdateOpActionSchema.SetAutomatic({ automatic })),
                  },
                });

    const mainBody =
      !snapshot || !doc
        ? tab === 'logs'
          ? LogsView(h, { key: 'logs', props: { servers: [], locale } })
          : h.section
              .class(`${PANEL_CLASSES} p-12 text-center text-mac-label-secondary`)
              .attr('aria-busy', 'true')
              .children(
                icon(h, 'activity', 'mx-auto mb-4'),
                h.h2.children(t('app.connecting')),
                h.p.class('mt-2 text-[13px]').children(t('app.waiting')),
              )
        : h.fieldset
            .class(
              tab === 'logs' || tab === 'config'
                ? 'flex min-w-0 flex-1 flex-col gap-5 border-0 p-0 [&>[data-slot=alert]]:mb-0'
                : 'grid min-w-0 gap-5 border-0 p-0 [&>[data-slot=alert]]:mb-0',
            )
            .disabled(busy)
            .children(activeTab);

    return renderShell(h, {
      tab,
      dirty,
      title: model.title,
      snapshot,
      locale,
      socialLinksDisabled: busy || configurationLocked,
      onSelectTab: (next) => AppMessage.SelectedTab({ tab: next }),
      onOpenSocialLink: (target) => AppMessage.RequestedOpenSocialLink({ target }),
      gatewayToggle:
        tab === 'overview' && snapshot && doc
          ? renderGatewayToggle(h, {
              gateway,
              dirty,
              configurationLocked: configurationLocked || busy,
              locale,
              onStart: AppMessage.RequestedStartGateway(),
              onStop: AppMessage.RequestedStopGateway(),
            })
          : tab === 'updates' && snapshot
            ? renderUpdatesAction(h, {
                updateState,
                disabled: busy || model.updateBusy || configurationLocked,
                showUpToDate: model.showUpToDateNote,
                locale,
                onCheck: onUpdateOp(UpdateOpActionSchema.Check()),
                onDownload: onUpdateOp(UpdateOpActionSchema.Install()),
                onRelaunch: AppMessage.RequestedUpdateRestart(),
              })
            : null,
      dialogs: activeDialog,
      children: [
        renderConfigBlockerBar(h, {
          configError: gateway?.configError,
          stale: d.stale,
          disabled: configurationLocked || busy,
          locale,
          onOpenRawConfig: AppMessage.OpenedRawConfigFromBlocker(),
          onReloadFromDisk: AppMessage.ReloadedFromDisk(),
        }),
        mainBody,
      ],
    });
  },
});

const AppRootMessage = UiSchema.TaggedEnum({ Reload: {} });

export const AppRoot = Html.component({
  name: 'AppRoot',
  props: AppProps,
  model: S.Struct({ attempt: S.Number }),
  message: AppRootMessage,
}).make({
  init: ($) => $.set({ attempt: 0 }),
  update: { Reload: ($) => $.evolve({ attempt: $.model.attempt + 1 }) },
  view: (h, model) =>
    AppView(h, {
      key: `app-${model.attempt}`,
      props: {},
      fallback: () =>
        h.main.class('flex min-h-screen items-center justify-center p-6').children(
          h.div
            .attr('role', 'alert')
            .class(alertClasses('error', 'max-w-md flex-col items-start gap-3'))
            .children(
              h.p.class('font-medium').children('Something went wrong rendering MCP Gateway.'),
              button(h, 'secondary', 'lg')
                .on('click', () => AppRootMessage.Reload())
                .children('Retry'),
            ),
        ),
    }),
});
