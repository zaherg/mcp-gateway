import { join } from 'node:path';

import { readPrivateText, writePrivateTextAtomic } from '@mcp-gateway/core/config';
import { isRecord } from '@mcp-gateway/shared/config-document';
import {
  type LanguagePreference,
  type Locale,
  languageState,
  parseLanguagePreference,
  translator,
} from '@mcp-gateway/shared/i18n';
import { type AppearancePreference, parseAppearancePreference } from '@mcp-gateway/shared/types';

const MAX_PREFERENCE_BYTES = 64 * 1024;

export type PreferenceReadResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'missing' }
  | { status: 'invalid' };

export const readPrivateJson = async <T>(
  path: string,
  parse: (record: Record<string, unknown>) => T | undefined,
): Promise<PreferenceReadResult<T>> => {
  let text: string;
  try {
    text = (await readPrivateText(path, MAX_PREFERENCE_BYTES)).text;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { status: 'missing' }
      : { status: 'invalid' };
  }
  try {
    const document: unknown = JSON.parse(text);
    if (!isRecord(document) || document.schema_version !== 1) return { status: 'invalid' };
    const value = parse(document);
    return value === undefined ? { status: 'invalid' } : { status: 'ok', value };
  } catch {
    return { status: 'invalid' };
  }
};

export const writePrivateJsonAtomic = (path: string, payload: Record<string, unknown>) =>
  writePrivateTextAtomic(path, JSON.stringify({ schema_version: 1, ...payload }));

const openPref = async <T>(
  dir: string,
  file: string,
  parse: (record: Record<string, unknown>) => T | undefined,
  fallback: T,
  invalidMessage: string,
) => {
  const path = join(dir, file);
  const result = await readPrivateJson(path, parse);
  if (result.status === 'invalid') console.error(invalidMessage);
  return { path, value: result.status === 'ok' ? result.value : fallback };
};

export class LanguageStore {
  private constructor(
    private readonly path: string,
    private readonly system: Locale,
    private readonly available: Locale[],
    private preference: LanguagePreference,
  ) {}

  static async open(dataDirectory: string, system: Locale, available: Locale[]) {
    const { path, value } = await openPref<LanguagePreference>(
      dataDirectory,
      'language.json',
      (r) => parseLanguagePreference(r.language, available),
      'system',
      'The language preference is invalid or unsafe; the system language is used.',
    );
    return new LanguageStore(path, system, available, value);
  }

  get state() {
    return languageState(this.preference, this.system, this.available);
  }
  get translate() {
    return translator(this.state.locale);
  }
  async set(preference: LanguagePreference) {
    await writePrivateJsonAtomic(this.path, { language: preference });
    this.preference = preference;
  }
}

export class AppearanceStore {
  private constructor(
    private readonly path: string,
    private value: AppearancePreference,
  ) {}

  static async open(dataDirectory: string) {
    const { path, value } = await openPref<AppearancePreference>(
      dataDirectory,
      'appearance.json',
      (r) => parseAppearancePreference(r.appearance),
      'system',
      'The appearance preference is invalid or unsafe; the system appearance is used.',
    );
    return new AppearanceStore(path, value);
  }

  get preference() {
    return this.value;
  }
  async set(preference: AppearancePreference) {
    await writePrivateJsonAtomic(this.path, { appearance: preference });
    this.value = preference;
  }
}

const STABLE_VERSION = /^\d+\.\d+\.\d+$/;

const isUpgradedVersion = (installed: string, seen: string | undefined): boolean => {
  if (seen === undefined) return true;
  if (seen === installed) return false;
  if (!STABLE_VERSION.test(installed) || !STABLE_VERSION.test(seen)) return false;
  try {
    return Bun.semver.order(installed, seen) === 1;
  } catch {
    return false;
  }
};

export class WhatsNewStore {
  private constructor(
    private readonly path: string,
    private readonly installedVersion: string | null,
    private seen: string | undefined,
  ) {}

  static async open(
    dataDirectory: string,
    installedVersion: string | null,
    existingInstall: boolean,
  ) {
    const { path, value } = await openPref<string | undefined>(
      dataDirectory,
      'seen-version.json',
      (r) => (typeof r.version === 'string' ? r.version : undefined),
      undefined,
      'The seen release notes version could not be read.',
    );
    const store = new WhatsNewStore(path, installedVersion, value);
    if (value === undefined && !existingInstall) await store.dismiss();
    return store;
  }

  get pending() {
    return this.installedVersion !== null && isUpgradedVersion(this.installedVersion, this.seen)
      ? this.installedVersion
      : null;
  }

  async dismiss() {
    if (!this.pending || this.installedVersion === null) return;
    this.seen = this.installedVersion;
    await writePrivateJsonAtomic(this.path, { version: this.installedVersion }).catch((error) =>
      console.error(
        `The seen release notes version could not be saved: ${error instanceof Error ? error.message : 'unknown error'}`,
      ),
    );
  }
}

export class KeyReminderStore {
  private constructor(
    private readonly path: string,
    private retiredState: boolean,
  ) {}

  static async open(dataDirectory: string, existingInstall: boolean) {
    const { path, value } = await openPref(
      dataDirectory,
      'key-reminder.json',
      (r) => (r.retired === true ? true : undefined),
      false,
      'The key reminder preference could not be read.',
    );
    const store = new KeyReminderStore(path, value);
    if (!value && !existingInstall)
      await store.retire().catch(() => console.error('The key reminder could not be retired.'));
    return store;
  }

  get retired() {
    return this.retiredState;
  }
  async retire() {
    if (this.retiredState) return;
    this.retiredState = true;
    await writePrivateJsonAtomic(this.path, { retired: true });
  }
}
