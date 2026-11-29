import { Redacted, Schema as S } from 'effect';

import {
  DocumentSchema,
  ServerEditorStateSchema,
} from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import { CATALOG_LOCALES } from '@mcp-gateway/shared/i18n';
import {
  APPEARANCE_PREFERENCES,
  type AppSnapshot,
  GATEWAY_ERROR_CODES,
  MENU_COMMANDS,
  NETWORK_KINDS,
  SERVER_STATUSES,
  SERVER_TYPES,
  UPDATE_PHASES,
} from '@mcp-gateway/shared/types';

const NullStr = S.NullOr(S.String);
const OptNullNum = S.optional(S.NullOr(S.Number));

export const LocaleSchema = S.Literals(CATALOG_LOCALES);
export const TabSchema = S.Literals(['overview', 'settings', 'logs']);
export type Tab = typeof TabSchema.Type;
export const ConfigFormatSchema = S.Literals(['json', 'jsonc']);
export const AppearancePreferenceSchema = S.Literals(APPEARANCE_PREFERENCES);
export const MenuCommandSchema = S.Literals(MENU_COMMANDS);
export const NetworkKindSchema = S.Literals(NETWORK_KINDS);
const GatewayErrorCodeSchema = S.Literals(GATEWAY_ERROR_CODES);

export const InterfaceChoiceSchema = S.Struct({
  name: S.String,
  address: S.String,
  kind: NetworkKindSchema,
});
export const LoginStatusSchema = S.Struct({
  supported: S.Boolean,
  enabled: S.Boolean,
  error: NullStr,
});
export const VisibleErrorSchema = S.Struct({
  occurrenceId: S.String,
  code: GatewayErrorCodeSchema,
  message: S.String,
});
export type VisibleErrorValue = typeof VisibleErrorSchema.Type;
export const OperationalErrorSchema = S.Struct({ code: S.String, message: S.String });
export const KeyMigrationSchema = S.Struct({ gateway: S.Boolean, servers: S.Array(S.String) });
export type KeyMigrationValue = typeof KeyMigrationSchema.Type;

export const GatewaySnapshotRedactedSchema = S.Struct({
  configPath: S.String,
  configFormat: ConfigFormatSchema,
  /** Redacted so DevTools MCP state and event logs never expose plaintext credentials. */
  configText: S.Redacted(S.String),
  revision: S.String,
  running: S.Boolean,
  interfaces: S.Array(S.Struct({ ...InterfaceChoiceSchema.fields, netmask: S.String })),
  network: S.NullOr(NetworkKindSchema),
  keyMigration: KeyMigrationSchema,
  servers: S.Array(
    S.Struct({
      name: S.String,
      type: S.Literals(SERVER_TYPES),
      endpoint: S.String,
      enabled: S.Boolean,
      status: S.Literals(SERVER_STATUSES),
      error: S.NullOr(VisibleErrorSchema),
    }),
  ),
  configError: S.NullOr(VisibleErrorSchema),
  operationalError: S.NullOr(VisibleErrorSchema),
});
export type GatewaySnapshotRedacted = typeof GatewaySnapshotRedactedSchema.Type;

export const UpdateStatusSchema = S.Struct({
  supported: S.Boolean,
  automaticUpdates: S.Boolean,
  installedVersion: NullStr,
  availableVersion: NullStr,
  phase: S.Literals(UPDATE_PHASES),
  progressPercent: OptNullNum,
  downloadedBytes: OptNullNum,
  totalBytes: OptNullNum,
  error: NullStr,
  checkedAt: NullStr,
});
export type UpdateStatusValue = typeof UpdateStatusSchema.Type;

export const AppSnapshotRedactedSchema = S.Struct({
  gateway: GatewaySnapshotRedactedSchema,
  login: S.Struct({ occurrenceId: S.optional(S.String), ...LoginStatusSchema.fields }),
  update: UpdateStatusSchema,
  whatsNew: NullStr,
  keyReminder: S.Boolean,
  language: S.Struct({
    preference: S.String,
    locale: LocaleSchema,
    available: S.Array(LocaleSchema),
  }),
  appearance: AppearancePreferenceSchema,
});
export type AppSnapshotRedacted = typeof AppSnapshotRedactedSchema.Type;

export const ActiveModalSchema = S.NullOr(
  S.Union([
    S.Struct({ kind: S.Literal('serverEditor'), editor: ServerEditorStateSchema }),
    S.Struct({ kind: S.Literal('keyMigration') }),
    S.Struct({ kind: S.Literal('updates') }),
  ]),
);
export type ActiveModal = typeof ActiveModalSchema.Type;

export const KeyMigrationStatusSchema = S.Literals(['idle', 'moving', 'done', 'failed']);
export type KeyMigrationStatus = typeof KeyMigrationStatusSchema.Type;
export const ImportOutcomeSchema = S.Struct({ seq: S.Number, count: S.Number });

export const AppModel = S.Struct({
  locale: LocaleSchema,
  title: S.String,
  snapshot: S.NullOr(AppSnapshotRedactedSchema),
  doc: S.NullOr(DocumentSchema),
  editSequence: S.Number,
  generation: S.Number,
  error: NullStr,
  dismissedOpErrorId: NullStr,
  busy: S.Boolean,
  updateBusy: S.Boolean,
  activeModal: ActiveModalSchema,
  serverEditorOpenSeq: S.Number,
  editorError: NullStr,
  keyMigrationStatus: KeyMigrationStatusSchema,
  lastImport: S.NullOr(ImportOutcomeSchema),
  showToken: S.Boolean,
  rawOpen: S.Boolean,
  whatsNewClosed: S.Boolean,
  updatesRequested: S.Boolean,
  tab: TabSchema,
});
export type AppModelValue = typeof AppModel.Type;

export const toRedactedSnapshot = (snapshot: AppSnapshot): AppSnapshotRedacted => ({
  ...snapshot,
  gateway: { ...snapshot.gateway, configText: Redacted.make(snapshot.gateway.configText) },
});
