import { describe, expect, spyOn, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { GatewayError } from '@mcp-gateway/core/errors';
import {
  AppearanceStore,
  KeyReminderStore,
  LanguageStore,
  readPrivateJson,
  WhatsNewStore,
  writePrivateJsonAtomic,
} from '@mcp-gateway/main/preferences-store';
import { CATALOG_LOCALES } from '@mcp-gateway/shared/i18n';
import { registerTempDirLifecycle } from '../helpers/core';

const { makeTempDir } = registerTempDirLifecycle('mcp-gateway-prefs-');

describe('preferences-store', () => {
  test('readPrivateJson returns missing when file does not exist (ENOENT)', async () => {
    const dir = await makeTempDir();
    const result = await readPrivateJson(join(dir, 'absent.json'), (record) => record.flag);
    expect(result).toEqual({ status: 'missing' });
  });

  test('readPrivateJson returns ok for a valid owner-only schema_version 1 JSON file', async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, 'pref.json');
    await writeFile(filePath, JSON.stringify({ schema_version: 1, label: 'alpha' }), {
      mode: 0o600,
    });
    await chmod(filePath, 0o600);

    const result = await readPrivateJson(filePath, (record) =>
      typeof record.label === 'string' ? record.label : undefined,
    );
    expect(result).toEqual({ status: 'ok', value: 'alpha' });
  });

  test('readPrivateJson returns invalid when target path is a symlink (O_NOFOLLOW)', async () => {
    const dir = await makeTempDir();
    const realFile = join(dir, 'real.json');
    const linkPath = join(dir, 'link.json');
    await writeFile(realFile, JSON.stringify({ schema_version: 1, ok: true }), { mode: 0o600 });
    await chmod(realFile, 0o600);
    await symlink(realFile, linkPath);

    const result = await readPrivateJson(linkPath, (record) => record.ok === true);
    expect(result).toEqual({ status: 'invalid' });
  });

  test('readPrivateJson returns invalid when file has group or other permissions', async () => {
    const dir = await makeTempDir();
    for (const mode of [0o640, 0o604, 0o644]) {
      const filePath = join(dir, `mode-${mode.toString(8)}.json`);
      await writeFile(filePath, JSON.stringify({ schema_version: 1, ok: true }), { mode: 0o600 });
      await chmod(filePath, mode);

      const result = await readPrivateJson(filePath, (record) => record.ok === true);
      expect(result).toEqual({ status: 'invalid' });
    }
  });

  test('readPrivateJson returns invalid on malformed JSON, non-object, wrong schema_version, or throwing parse callback', async () => {
    const dir = await makeTempDir();
    const cases: Array<[string, string]> = [
      ['malformed.json', '{not-json'],
      ['array.json', JSON.stringify([1, 2, 3])],
      ['null.json', 'null'],
      ['missing-schema.json', JSON.stringify({ value: 'x' })],
      ['wrong-schema.json', JSON.stringify({ schema_version: 2, value: 'x' })],
      ['string-schema.json', JSON.stringify({ schema_version: '1', value: 'x' })],
    ];
    for (const [name, content] of cases) {
      const filePath = join(dir, name);
      await writeFile(filePath, content, { mode: 0o600 });
      await chmod(filePath, 0o600);

      const result = await readPrivateJson(filePath, (record) => record.value);
      expect(result).toEqual({ status: 'invalid' });
    }

    const validPath = join(dir, 'throwing-parse.json');
    await writeFile(validPath, JSON.stringify({ schema_version: 1, value: 'ok' }), {
      mode: 0o600,
    });
    await chmod(validPath, 0o600);

    const throwingResult = await readPrivateJson(validPath, () => {
      throw new Error('validator crashed');
    });
    expect(throwingResult).toEqual({ status: 'invalid' });
  });

  test('readPrivateJson returns invalid when validator callback returns undefined', async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, 'invalid-payload.json');
    await writeFile(filePath, JSON.stringify({ schema_version: 1, count: 'not-a-number' }), {
      mode: 0o600,
    });
    await chmod(filePath, 0o600);

    const result = await readPrivateJson(filePath, (record) =>
      typeof record.count === 'number' ? record.count : undefined,
    );
    expect(result).toEqual({ status: 'invalid' });
  });

  test('readPrivateJson accepts exact MAX_PREFERENCE_BYTES (65,536 bytes) and rejects 65,537 bytes', async () => {
    const dir = await makeTempDir();
    const prefix = '{"schema_version":1,"pad":"';
    const suffix = '"}';

    const exactPad = 'x'.repeat(65_536 - prefix.length - suffix.length);
    const exactPayload = `${prefix}${exactPad}${suffix}`;
    expect(Buffer.byteLength(exactPayload, 'utf8')).toBe(65_536);
    const exactPath = join(dir, 'exact.json');
    await writeFile(exactPath, exactPayload, { mode: 0o600 });
    await chmod(exactPath, 0o600);

    const exactResult = await readPrivateJson(exactPath, (record) =>
      typeof record.pad === 'string' ? record.pad : undefined,
    );
    expect(exactResult).toEqual({ status: 'ok', value: exactPad });

    const oversizedPayload = `${prefix}${'x'.repeat(65_537 - prefix.length - suffix.length)}${suffix}`;
    expect(Buffer.byteLength(oversizedPayload, 'utf8')).toBe(65_537);
    const oversizedPath = join(dir, 'oversized.json');
    await writeFile(oversizedPath, oversizedPayload, { mode: 0o600 });
    await chmod(oversizedPath, 0o600);

    const oversizedResult = await readPrivateJson(oversizedPath, (record) =>
      typeof record.pad === 'string' ? record.pad : undefined,
    );
    expect(oversizedResult).toEqual({ status: 'invalid' });
  });

  test('writePrivateJsonAtomic creates parent directories with 0o700 and target file with 0o600', async () => {
    const dir = await makeTempDir();
    const nestedParent = join(dir, 'nested', 'prefs');
    const filePath = join(nestedParent, 'settings.json');

    await writePrivateJsonAtomic(filePath, { enabled: true });

    const parentStat = await stat(nestedParent);
    const fileStat = await stat(filePath);
    expect(parentStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual({
      schema_version: 1,
      enabled: true,
    });
    expect(await readdir(nestedParent)).toEqual(['settings.json']);
  });

  test('writePrivateJsonAtomic refuses symlinked parent directory without leaving temp files', async () => {
    const dir = await makeTempDir();
    const realDir = join(dir, 'real-dir');
    const linkDir = join(dir, 'link-dir');
    await mkdir(realDir, { mode: 0o700 });
    await symlink(realDir, linkDir);

    let thrown: unknown;
    try {
      await writePrivateJsonAtomic(join(linkDir, 'settings.json'), { ok: true });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(GatewayError);
    expect((thrown as GatewayError).code).toBe('UnsafeFile');
    expect(await readdir(realDir)).toEqual([]);
  });

  test('writePrivateJsonAtomic atomically replaces a symlink target without modifying its destination', async () => {
    const dir = await makeTempDir();
    const victimPath = join(dir, 'victim.txt');
    const targetLink = join(dir, 'target.json');
    await writeFile(victimPath, 'untouched-content', { mode: 0o600 });
    await symlink(victimPath, targetLink);

    await writePrivateJsonAtomic(targetLink, { replaced: true });

    const linkStat = await lstat(targetLink);
    expect(linkStat.isSymbolicLink()).toBe(false);
    expect(linkStat.isFile()).toBe(true);
    expect(linkStat.mode & 0o777).toBe(0o600);
    expect(await readFile(victimPath, 'utf8')).toBe('untouched-content');
    expect(JSON.parse(await readFile(targetLink, 'utf8'))).toEqual({
      schema_version: 1,
      replaced: true,
    });
  });

  test('writePrivateJsonAtomic cleans up temporary sibling file when rename fails', async () => {
    const dir = await makeTempDir();
    const targetDir = join(dir, 'occupied.json');
    await mkdir(targetDir, { mode: 0o700 });

    await expect(writePrivateJsonAtomic(targetDir, { ok: true })).rejects.toThrow();

    const entries = await readdir(dir);
    expect(entries).toEqual(['occupied.json']);
  });
});

describe('KeyReminderStore', () => {
  test('defaults to retired: false on existing install when key-reminder.json does not exist', async () => {
    const dir = await makeTempDir();
    const store = await KeyReminderStore.open(dir, true);

    expect(store.retired).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  });

  test('auto-retires on fresh install (existingInstall: false), persists 0o600 key-reminder.json, and retire() is idempotent across re-open', async () => {
    const freshDir = await makeTempDir();
    const freshStore = await KeyReminderStore.open(freshDir, false);
    expect(freshStore.retired).toBe(true);

    const existingDir = await makeTempDir();
    const store = await KeyReminderStore.open(existingDir, true);
    expect(store.retired).toBe(false);

    await store.retire();
    expect(store.retired).toBe(true);

    const filePath = join(existingDir, 'key-reminder.json');
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual({
      schema_version: 1,
      retired: true,
    });

    await store.retire();

    const reopened = await KeyReminderStore.open(existingDir, true);
    expect(reopened.retired).toBe(true);
  });

  test('rejects retired: false and non-boolean retired values as invalid', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const dir = await makeTempDir();
      await writePrivateJsonAtomic(join(dir, 'key-reminder.json'), { retired: 'not-a-boolean' });

      const store = await KeyReminderStore.open(dir, true);
      expect(store.retired).toBe(false);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      const falseDir = await makeTempDir();
      await writePrivateJsonAtomic(join(falseDir, 'key-reminder.json'), { retired: false });

      const falseStore = await KeyReminderStore.open(falseDir, true);
      expect(falseStore.retired).toBe(false);
      expect(errorSpy).toHaveBeenCalledTimes(2);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('open(dir, false) when already retired: true does not rewrite key-reminder.json', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const dir = await makeTempDir();
    try {
      const filePath = join(dir, 'key-reminder.json');
      await writePrivateJsonAtomic(filePath, { retired: true });
      const beforeIno = (await stat(filePath)).ino;

      // Make directory read-only so any attempted atomic rewrite would fail and log an error.
      await chmod(dir, 0o500);
      const store = await KeyReminderStore.open(dir, false);
      expect(store.retired).toBe(true);
      expect(errorSpy).not.toHaveBeenCalled();
      expect((await stat(filePath)).ino).toBe(beforeIno);
    } finally {
      await chmod(dir, 0o700);
      errorSpy.mockRestore();
    }
  });

  test('retire() marks retired in memory even if save fails, while propagating error', async () => {
    const dir = await makeTempDir();
    const store = await KeyReminderStore.open(dir, true);
    await mkdir(join(dir, 'key-reminder.json'), { mode: 0o700 });

    await expect(store.retire()).rejects.toThrow();
    expect(store.retired).toBe(true);
  });

  test('open(dir, false) handles auto-retire write failure without throwing', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const dir = await makeTempDir();
      await mkdir(join(dir, 'key-reminder.json'), { mode: 0o700 });

      const store = await KeyReminderStore.open(dir, false);
      expect(store.retired).toBe(true);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('WhatsNewStore', () => {
  test('on fresh install records currentVersion as seen without queuing pending release notes', async () => {
    const dir = await makeTempDir();
    const store = await WhatsNewStore.open(dir, '0.9.0', false);
    const filePath = join(dir, 'seen-version.json');

    expect(store.pending).toBeNull();
    const fileStat = await stat(filePath);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual({
      schema_version: 1,
      version: '0.9.0',
    });
  });

  test('queues installed version on existing install when missing or older, persists 0o600 seen-version.json on dismiss(), and skips disk write on second dismiss()', async () => {
    const missingDir = await makeTempDir();
    const missingStore = await WhatsNewStore.open(missingDir, '0.9.0', true);
    expect(missingStore.pending).toBe('0.9.0');
    expect(await readdir(missingDir)).toEqual([]);

    const upgradeDir = await makeTempDir();
    const filePath = join(upgradeDir, 'seen-version.json');
    await writePrivateJsonAtomic(filePath, { version: '0.8.3' });

    const store = await WhatsNewStore.open(upgradeDir, '0.9.0', true);
    expect(store.pending).toBe('0.9.0');

    await store.dismiss();
    expect(store.pending).toBeNull();

    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual({
      schema_version: 1,
      version: '0.9.0',
    });

    // Second dismiss() must be a no-op and skip disk writes entirely.
    await rm(filePath);
    await store.dismiss();
    expect(await readdir(upgradeDir)).toEqual([]);

    // Restore file and confirm reopen sees dismissed version.
    await writePrivateJsonAtomic(filePath, { version: '0.9.0' });
    const reopened = await WhatsNewStore.open(upgradeDir, '0.9.0', true);
    expect(reopened.pending).toBeNull();

    // Newer seen-version.json (downgrade or Dev -> Prod switch) does NOT queue pending notes or overwrite the newer version.
    const downgradeDir = await makeTempDir();
    const downgradePath = join(downgradeDir, 'seen-version.json');
    await writePrivateJsonAtomic(downgradePath, { version: '1.2.0' });
    const downgraded = await WhatsNewStore.open(downgradeDir, '0.9.0', true);
    expect(downgraded.pending).toBeNull();
    await downgraded.dismiss();
    expect(JSON.parse(await readFile(downgradePath, 'utf8'))).toEqual({
      schema_version: 1,
      version: '1.2.0',
    });
  });

  test('handles corrupt seen-version.json on existing and fresh installs and preserves pre-existing older seen-version.json on fresh install', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Existing install with corrupt seen-version.json: queues installedVersion and logs error.
      const corruptExistingDir = await makeTempDir();
      const corruptExistingPath = join(corruptExistingDir, 'seen-version.json');
      await writeFile(corruptExistingPath, '{corrupt', { mode: 0o600 });
      await chmod(corruptExistingPath, 0o600);

      const existingStore = await WhatsNewStore.open(corruptExistingDir, '0.9.0', true);
      expect(existingStore.pending).toBe('0.9.0');
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // Fresh install with corrupt seen-version.json: logs error and auto-dismisses.
      const corruptFreshDir = await makeTempDir();
      const corruptFreshPath = join(corruptFreshDir, 'seen-version.json');
      await writeFile(corruptFreshPath, '{corrupt', { mode: 0o600 });
      await chmod(corruptFreshPath, 0o600);

      const freshCorruptStore = await WhatsNewStore.open(corruptFreshDir, '0.9.0', false);
      expect(freshCorruptStore.pending).toBeNull();
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await readFile(corruptFreshPath, 'utf8'))).toEqual({
        schema_version: 1,
        version: '0.9.0',
      });

      // Fresh install with pre-existing older seen-version.json: does not auto-dismiss.
      const olderFreshDir = await makeTempDir();
      const olderFreshPath = join(olderFreshDir, 'seen-version.json');
      await writePrivateJsonAtomic(olderFreshPath, { version: '0.8.3' });

      const olderFreshStore = await WhatsNewStore.open(olderFreshDir, '0.9.0', false);
      expect(olderFreshStore.pending).toBe('0.9.0');
      expect(JSON.parse(await readFile(olderFreshPath, 'utf8'))).toEqual({
        schema_version: 1,
        version: '0.8.3',
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('does not queue or write anything when installedVersion is null (dev / non-stable build)', async () => {
    const dirFresh = await makeTempDir();
    const freshStore = await WhatsNewStore.open(dirFresh, null, false);
    expect(freshStore.pending).toBeNull();
    await freshStore.dismiss();
    expect(await readdir(dirFresh)).toEqual([]);

    const dirExisting = await makeTempDir();
    const existingStore = await WhatsNewStore.open(dirExisting, null, true);
    expect(existingStore.pending).toBeNull();
    await existingStore.dismiss();
    expect(await readdir(dirExisting)).toEqual([]);
  });

  test('dismiss() keeps notes dismissed for current run and logs without throwing when save fails', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const dir = await makeTempDir();
      const store = await WhatsNewStore.open(dir, '0.9.0', true);
      await mkdir(join(dir, 'seen-version.json'), { mode: 0o700 });

      await store.dismiss();
      expect(store.pending).toBeNull();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('LanguageStore', () => {
  const available = [...CATALOG_LOCALES];

  test('defaults to system preference and resolves system locale when language.json is missing', async () => {
    const dir = await makeTempDir();
    const store = await LanguageStore.open(dir, 'en_US', available);

    expect(store.state).toEqual({
      preference: 'system',
      locale: 'en_US',
      system: 'en_US',
      available,
    });
    expect(store.translate('language.name')).toBe('English (United States)');
  });

  test('set() persists language.json with 0o600 mode, updates state and translate, and reloads', async () => {
    const dir = await makeTempDir();
    const store = await LanguageStore.open(dir, 'en_US', available);

    await store.set('fr_FR');
    expect(store.state).toEqual({
      preference: 'fr_FR',
      locale: 'fr_FR',
      system: 'en_US',
      available,
    });
    expect(store.translate('language.name')).toBe('Français (France)');

    const filePath = join(dir, 'language.json');
    const fileStat = await stat(filePath);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual({
      schema_version: 1,
      language: 'fr_FR',
    });

    const reopened = await LanguageStore.open(dir, 'en_US', available);
    expect(reopened.state.preference).toBe('fr_FR');
    expect(reopened.state.locale).toBe('fr_FR');

    await reopened.set('system');
    expect(reopened.state.preference).toBe('system');
    expect(reopened.state.locale).toBe('en_US');
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual({
      schema_version: 1,
      language: 'system',
    });
  });

  test('falls back safely to system when language.json has an unsupported locale', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const dir = await makeTempDir();
      await writePrivateJsonAtomic(join(dir, 'language.json'), { language: 'es_ES' });
      const store = await LanguageStore.open(dir, 'de_DE', available);
      expect(store.state.preference).toBe('system');
      expect(store.state.locale).toBe('de_DE');
      expect(store.translate('language.name')).toBe('Deutsch (Deutschland)');
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('atomic write-before-state-update leaves current preference unchanged when save fails', async () => {
    const dir = await makeTempDir();
    const store = await LanguageStore.open(dir, 'en_US', available);
    await store.set('fr_FR');

    // Replace language.json with a directory so atomic rename fails.
    const filePath = join(dir, 'language.json');
    await rm(filePath);
    await mkdir(filePath, { mode: 0o700 });

    await expect(store.set('de_DE')).rejects.toThrow();
    expect(store.state.preference).toBe('fr_FR');
    expect(store.state.locale).toBe('fr_FR');
    expect(store.translate('language.name')).toBe('Français (France)');
  });
});

describe('AppearanceStore', () => {
  test('defaults to system when appearance.json is missing', async () => {
    const dir = await makeTempDir();
    const store = await AppearanceStore.open(dir);
    expect(store.preference).toBe('system');
  });

  test('set() persists appearance.json with 0o600 mode and reloads', async () => {
    const dir = await makeTempDir();
    const store = await AppearanceStore.open(dir);

    await store.set('light');
    expect(store.preference).toBe('light');

    const filePath = join(dir, 'appearance.json');
    const fileStat = await stat(filePath);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual({
      schema_version: 1,
      appearance: 'light',
    });

    const reopened = await AppearanceStore.open(dir);
    expect(reopened.preference).toBe('light');

    await reopened.set('dark');
    expect(reopened.preference).toBe('dark');
  });

  test('falls back safely to system when appearance.json has an invalid value', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const dir = await makeTempDir();
      await writePrivateJsonAtomic(join(dir, 'appearance.json'), { appearance: 'sepia' });
      const store = await AppearanceStore.open(dir);
      expect(store.preference).toBe('system');
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('atomic write-before-state-update leaves current preference unchanged when save fails', async () => {
    const dir = await makeTempDir();
    const store = await AppearanceStore.open(dir);
    await store.set('light');

    const filePath = join(dir, 'appearance.json');
    await rm(filePath);
    await mkdir(filePath, { mode: 0o700 });

    await expect(store.set('dark')).rejects.toThrow();
    expect(store.preference).toBe('light');
  });
});
