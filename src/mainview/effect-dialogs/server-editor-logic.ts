import { Redacted, Schema } from 'effect';

import {
  type ConfigFormat,
  isRecord,
  parseConfigDocument,
} from '@mcp-gateway/shared/config-document';
import type { ConfigFile, HttpServerConfig, StdioServerConfig } from '@mcp-gateway/shared/types';

export const KeyValueRowSchema = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  value: Schema.Redacted(Schema.String),
  secret: Schema.Boolean,
});
export type KeyValueRow = typeof KeyValueRowSchema.Type;

export const ServerEditorStateSchema = Schema.Struct({
  original: Schema.NullOr(Schema.String),
  name: Schema.String,
  type: Schema.Literals(['stdio', 'http']),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  env: Schema.Array(KeyValueRowSchema),
  cwd: Schema.String,
  url: Schema.String,
  headers: Schema.Array(KeyValueRowSchema),
  disabled: Schema.Boolean,
  legacyProtocol: Schema.Boolean,
  /** `null` inherits the global key unless `tokenRef` is set; any redacted string is this server's own key. */
  token: Schema.NullOr(Schema.Redacted(Schema.String)),
  /** This server's key is in Keychain; carried unchanged until a new key replaces it. */
  tokenRef: Schema.NullOr(Schema.String),
});
export type ServerEditorState = typeof ServerEditorStateSchema.Type;

export const DocumentSchema = Schema.Struct({
  text: Schema.Redacted(Schema.String),
  revision: Schema.String,
  dirty: Schema.Boolean,
});
export type DocumentRedacted = typeof DocumentSchema.Type;

export const isDefaultSecretRow = (key: string, value: string): boolean =>
  Boolean(key || value) &&
  !/\$\{[^}]+\}/.test(value) &&
  (/^(authorization|x-api-key|api-key)$/i.test(key) ||
    /(-api-key|token|secret|password|key)$/i.test(key));

export const createKeyValueRow = (
  key = '',
  value = '',
  secret = isDefaultSecretRow(key, value),
  id = 'kv-1',
): KeyValueRow => ({ id, key, value: Redacted.make(value), secret });

export const nextKeyValueRowId = (rows: readonly KeyValueRow[]): string =>
  `kv-${
    rows.reduce((max, row) => {
      const m = /^kv-(\d+)$/.exec(row.id);
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0) + 1
  }`;

export const recordToKeyValueRows = (record: Record<string, string> | undefined): KeyValueRow[] =>
  record
    ? Object.entries(record).map(([key, value], index) =>
        createKeyValueRow(key, value, isDefaultSecretRow(key, value), `kv-${index + 1}`),
      )
    : [];

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const collectKeyValueRows = (rows: readonly KeyValueRow[]): Record<string, string> | null => {
  const result = Object.create(null) as Record<string, string>;
  for (const row of rows) {
    const key = row.key.trim();
    const rawValue = Redacted.value(row.value);
    if (key.length === 0) {
      if (rawValue.length > 0) return null;
      continue;
    }
    if (FORBIDDEN_MAP_KEYS.has(key) || Object.hasOwn(result, key)) return null;
    result[key] = rawValue;
  }
  return { ...result };
};

export const keyValueRowsToRecord = (
  rows: readonly KeyValueRow[],
  message: string,
): Record<string, string> => {
  const record = collectKeyValueRows(rows);
  if (record === null) throw new Error(message);
  return record;
};

export const hasInvalidKeyValueRows = (rows: readonly KeyValueRow[]): boolean =>
  collectKeyValueRows(rows) === null;

export const rowsToEnvPreview = (rows: readonly KeyValueRow[]): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key && !FORBIDDEN_MAP_KEYS.has(key)) env[key] = Redacted.value(row.value);
  }
  return env;
};

const opt = (value: unknown, check: (v: unknown) => boolean) => value === undefined || check(value);
const isStr = (v: unknown) => typeof v === 'string';
const isBool = (v: unknown) => typeof v === 'boolean';
const optStrArr = (v: unknown) => opt(v, (a) => Array.isArray(a) && a.every(isStr));
const stringMap = (v: unknown): v is Record<string, string> =>
  isRecord(v) && !Object.hasOwn(v, '__proto__') && Object.values(v).every(isStr);

const isBackend = (value: unknown): value is StdioServerConfig | HttpServerConfig => {
  if (
    !isRecord(value) ||
    !opt(value.disabled, isBool) ||
    !opt(value.legacyProtocol, isBool) ||
    !opt(value.token, isStr) ||
    !opt(value.tokenRef, isStr)
  ) {
    return false;
  }
  return 'url' in value
    ? isStr(value.url) && opt(value.headers, stringMap)
    : isStr(value.command) &&
        optStrArr(value.args) &&
        opt(value.env, stringMap) &&
        opt(value.cwd, isStr);
};

const isFormConfig = (value: unknown): value is ConfigFile => {
  if (!isRecord(value) || !isRecord(value.gateway) || !isRecord(value.mcpServers)) return false;
  const { gateway: g, mcpServers } = value;
  return (
    isStr(g.host) &&
    typeof g.port === 'number' &&
    // Exactly one key form; native validation reports which rule failed.
    isStr(g.token) !== isStr(g.tokenRef) &&
    opt(g.token, isStr) &&
    opt(g.tokenRef, isStr) &&
    opt(g.autoStart, isBool) &&
    opt(g.launchAtLogin, isBool) &&
    opt(g.keepAwake, isBool) &&
    optStrArr(g.allowedPeers) &&
    Object.values(mcpServers).every(isBackend)
  );
};

// This guard is for rendering only. Native validation remains authoritative on every save.
export const formConfig = (text: string, format: ConfigFormat): ConfigFile | null => {
  try {
    // The parsed document keeps every field, including unknown ones for native rejection.
    const value = parseConfigDocument(text, format);
    return isFormConfig(value) ? value : null;
  } catch {
    return null;
  }
};

export const emptyEditor = (): ServerEditorState => ({
  original: null,
  name: '',
  type: 'stdio',
  command: '',
  args: [],
  env: [],
  cwd: '',
  url: '',
  headers: [],
  disabled: false,
  legacyProtocol: false,
  token: null,
  tokenRef: null,
});

/** The macOS Bear preset fields; a name the user already typed is kept. */
export const bearPreset = (name = '') => ({
  name: name || 'bear',
  command: '/Applications/Bear.app/Contents/MacOS/bearcli',
  args: ['mcp-server'],
});

export const editorFromServer = (
  name: string,
  server: StdioServerConfig | HttpServerConfig,
): ServerEditorState => {
  const base: ServerEditorState = {
    ...emptyEditor(),
    original: name,
    name,
    disabled: server.disabled ?? false,
    legacyProtocol: server.legacyProtocol ?? false,
    // Keep the raw reference text; only main expands it on save.
    token: server.token !== undefined ? Redacted.make(server.token) : null,
    tokenRef: server.tokenRef ?? null,
  };
  return 'url' in server
    ? { ...base, type: 'http', url: server.url, headers: recordToKeyValueRows(server.headers) }
    : {
        ...base,
        command: server.command,
        args: [...(server.args ?? [])],
        env: recordToKeyValueRows(server.env),
        cwd: server.cwd ?? '',
      };
};
