import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { Updater, type UpdateStatusEntry } from 'electrobun/main';

import { RequestError, sanitizeErrorText } from '@mcp-gateway/core/errors';
import { runCommand } from '@mcp-gateway/core/process';
import type { QuitCoordinator } from '@mcp-gateway/main/lifecycle';
import { readPrivateJson, writePrivateJsonAtomic } from '@mcp-gateway/main/preferences-store';
import { sanitizeReleaseNotes } from '@mcp-gateway/shared/changelog';
import { isRecord } from '@mcp-gateway/shared/config-document';
import type { QuitStatus, UpdateStatus } from '@mcp-gateway/shared/types';

const PREFERENCE_FILE = 'updates.json';
const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SAFE_HASH = /^[a-z0-9]{1,13}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const TEAM_ID = /^[A-Z0-9]{10}$/;
const BUNDLE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_MANIFEST_REDIRECTS = 5;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const STARTUP_DELAY_MS = 10_000;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const POLL_INTERVAL_MS = 60 * 60 * 1_000;
const PREFERENCE_ERROR =
  'Update preferences are invalid or unsafe. Background updates are disabled.';
const NO_PROGRESS = { progressPercent: null, downloadedBytes: null, totalBytes: null } as const;
const READY_PROGRESS = { progressPercent: 100, downloadedBytes: null, totalBytes: null } as const;
const DOWNLOADING_STATUSES = new Set(
  'download-starting downloading downloading-patch downloading-full-bundle download-progress applying-patch decompressing'.split(
    ' ',
  ),
);
const TERMINAL_STATUSES = new Set(
  'error no-update download-complete update-available idle'.split(' '),
);

export interface UpdateRuntime {
  status(): UpdateStatus;
  check(): Promise<UpdateStatus>;
  download(): Promise<UpdateStatus>;
  setAutomatic(enabled: boolean): Promise<UpdateStatus>;
  restart(): Promise<QuitStatus>;
  start(): Promise<UpdateStatus>;
  stop(): void;
  subscribe(listener: (status: UpdateStatus) => void): () => void;
}

export const resolveUpdateSupport = async () => {
  const info = await Updater.getLocalInfo();
  const installedVersion = STABLE_VERSION.test(info.version) ? info.version : null;
  return {
    supported: info.channel === 'stable' && installedVersion !== null && info.baseUrl.length > 0,
    installedVersion,
  };
};

const singleCodesignField = (s: { stdout: string; stderr: string }, prefix: string) => {
  let found: string | null = null;
  for (const line of `${s.stdout}\n${s.stderr}`.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue;
    if (found !== null) return null;
    found = line.slice(prefix.length).trim();
  }
  return found;
};

const isRealDir = async (path: string) => {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

export const verifyStagedAppBundleSignature = async (
  stagedAppPath: string,
  installedAppPath = resolve(dirname(process.execPath), '..', '..'),
  expectedIdentifier?: string,
) => {
  const codesign = (...args: string[]) => runCommand('/usr/bin/codesign', args);
  if (!installedAppPath.endsWith('.app') || !(await isRealDir(installedAppPath)))
    throw new Error('Could not inspect installed app signing identity.');
  const installed = await codesign('-dv', '--verbose=4', '--', installedAppPath);
  if (installed.exitCode !== 0)
    throw new Error('Could not inspect installed app signing identity.');
  const installedTeam = singleCodesignField(installed, 'TeamIdentifier=');
  const installedIdentifier = singleCodesignField(installed, 'Identifier=');
  const identifier = expectedIdentifier ?? installedIdentifier;
  if (
    !installedTeam ||
    !TEAM_ID.test(installedTeam) ||
    !identifier ||
    !BUNDLE_IDENTIFIER.test(identifier) ||
    (expectedIdentifier && installedIdentifier !== expectedIdentifier)
  )
    throw new Error('Could not inspect installed app signing identity.');
  if (!(await isRealDir(stagedAppPath)))
    throw new Error('Staged update failed codesign integrity verification.');
  const requirement = `=anchor apple generic and identifier "${identifier}" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "${installedTeam}"`;
  const verified = await codesign(
    '--verify',
    '--deep',
    '--strict',
    '--verbose=2',
    '-R',
    requirement,
    '--',
    stagedAppPath,
  );
  if (verified.exitCode !== 0)
    throw new Error('Staged update failed codesign integrity verification.');
};

const isRealFile = async (path: string) => {
  try {
    const stat = await lstat(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

const isNewerStableVersion = (
  candidate: string | null | undefined,
  installed: string | null | undefined,
): candidate is string => {
  if (
    !candidate ||
    !installed ||
    !STABLE_VERSION.test(candidate) ||
    !STABLE_VERSION.test(installed)
  )
    return false;
  try {
    return Bun.semver.order(candidate, installed) === 1;
  } catch {
    return false;
  }
};

const isAllowedManifestUrl = (url: URL, allowLoopbackHttp: boolean) => {
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return allowLoopbackHttp && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
};

const readBoundedResponseText = async (res: Response, maxBytes: number) => {
  const contentLength = res.headers.get('content-length');
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes)
  ) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('Update integrity manifest exceeds size limit.');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Update integrity manifest exceeds size limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
};

const fetchUpdateManifest = async (baseUrl: string) => {
  let current: URL;
  try {
    current = new URL(`${baseUrl}/stable-macos-arm64-update-v2.json`);
  } catch {
    throw new Error('Update integrity manifest URL is invalid.');
  }
  const allowLoopbackHttp = current.protocol === 'http:' && LOOPBACK_HOSTS.has(current.hostname);
  const signal = AbortSignal.timeout(30_000);
  for (let hop = 0; hop <= MAX_MANIFEST_REDIRECTS; hop++) {
    if (!isAllowedManifestUrl(current, allowLoopbackHttp))
      throw new Error('Update integrity manifest URL is not allowed.');
    const res = await fetch(current.href, { redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      const location = res.headers.get('location');
      if (!location || hop === MAX_MANIFEST_REDIRECTS)
        throw new Error('Update integrity manifest redirect failed.');
      try {
        current = new URL(location, current);
      } catch {
        throw new Error('Update integrity manifest redirect URL is invalid.');
      }
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Update integrity manifest check failed (HTTP ${res.status}).`);
    }
    const text = await readBoundedResponseText(res, MAX_MANIFEST_BYTES);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error('Update integrity manifest contains invalid JSON.');
    }
  }
  throw new Error('Update integrity manifest redirect failed.');
};

const resolveStagedAppBundle = async (stagingPath: string) => {
  if (!(await isRealDir(stagingPath)))
    throw new Error('Staged update failed codesign integrity verification.');
  if (stagingPath.endsWith('.app')) return stagingPath;
  const apps = (await readdir(stagingPath)).filter((name) => name.endsWith('.app'));
  const bundlePath = apps.length === 1 && apps[0] ? join(stagingPath, apps[0]) : null;
  if (!bundlePath || !(await isRealDir(bundlePath)))
    throw new Error('Staged update failed codesign integrity verification.');
  return bundlePath;
};

const verifyStagedBundleMetadata = async (
  stagedBundlePath: string,
  expected: { identifier: string; version: string; hash: string; installedVersion: string },
) => {
  const contentsDir = join(stagedBundlePath, 'Contents');
  const resourcesDir = join(contentsDir, 'Resources');
  const versionPath = join(resourcesDir, 'version.json');
  if (
    !(await isRealDir(contentsDir)) ||
    !(await isRealDir(resourcesDir)) ||
    !(await isRealFile(versionPath))
  )
    throw new Error('Staged update bundle metadata is missing or invalid.');
  const raw = JSON.parse(await readFile(versionPath, 'utf8')) as unknown;
  if (
    !isRecord(raw) ||
    raw.identifier !== expected.identifier ||
    raw.channel !== 'stable' ||
    raw.version !== expected.version ||
    raw.hash !== expected.hash ||
    !isNewerStableVersion(raw.version, expected.installedVersion)
  )
    throw new Error('Staged update bundle metadata does not match the expected update.');
};

export const verifyDownloadedUpdate = async (
  expected: { version: string; hash?: string },
  installedAppPath = resolve(dirname(process.execPath), '..', '..'),
) => {
  const localInfo = await Updater.getLocalInfo();
  const baseUrl = localInfo.baseUrl?.replace(/\/+$/, '');
  if (!baseUrl) throw new Error('Update integrity manifest URL is missing.');
  const m = await fetchUpdateManifest(baseUrl);
  if (!isRecord(m)) throw new Error('Update integrity manifest must be an object.');
  const a = isRecord(m.artifact) ? m.artifact : null;
  if (
    m.schemaVersion !== 1 ||
    !localInfo.identifier ||
    m.identifier !== localInfo.identifier ||
    m.channel !== 'stable' ||
    m.version !== expected.version ||
    typeof m.hash !== 'string' ||
    !SAFE_HASH.test(m.hash) ||
    (expected.hash && m.hash !== expected.hash) ||
    !a ||
    typeof a.tarSha256 !== 'string' ||
    !SHA256_HEX.test(a.tarSha256) ||
    typeof a.tarSize !== 'number' ||
    !Number.isSafeInteger(a.tarSize) ||
    a.tarSize <= 0 ||
    a.tarSize > MAX_ARCHIVE_BYTES
  )
    throw new Error('Downloaded update failed integrity manifest verification.');

  const expectedHash = expected.hash ?? m.hash;
  const channelRoot = await Updater.appDataFolder();
  if (!channelRoot) throw new Error('Staged update record is missing or invalid.');
  const preparedPath = join(channelRoot, 'self-extraction', '.electrobun-prepared-update.json');
  if (!(await isRealFile(preparedPath)))
    throw new Error('Staged update record is missing or invalid.');
  const prepared = JSON.parse(await readFile(preparedPath, 'utf8')) as unknown;
  const resolvedInstalled = resolve(installedAppPath);
  const expectedStagingPath = `${resolvedInstalled}.prepared-${expectedHash}`;
  if (
    !isRecord(prepared) ||
    prepared.schema_version !== 2 ||
    prepared.version !== expected.version ||
    prepared.hash !== expectedHash ||
    prepared.staging_path !== expectedStagingPath
  )
    throw new Error('Staged update record is missing or invalid.');

  const stagedBundlePath = await resolveStagedAppBundle(prepared.staging_path);
  await verifyStagedAppBundleSignature(stagedBundlePath, resolvedInstalled, localInfo.identifier);
  await verifyStagedBundleMetadata(stagedBundlePath, {
    identifier: localInfo.identifier,
    version: expected.version,
    hash: expectedHash,
    installedVersion: localInfo.version,
  });
  return { releaseNotes: sanitizeReleaseNotes(m.releaseNotes) };
};

export const fetchAvailableReleaseNotes = async (
  expectedVersion: string,
): Promise<string | null> => {
  try {
    const localInfo = await Updater.getLocalInfo();
    const baseUrl = localInfo.baseUrl?.replace(/\/+$/, '');
    if (!baseUrl || !localInfo.identifier) return null;
    const m = await fetchUpdateManifest(baseUrl);
    if (
      !isRecord(m) ||
      m.schemaVersion !== 1 ||
      m.identifier !== localInfo.identifier ||
      m.channel !== 'stable' ||
      m.version !== expectedVersion
    )
      return null;
    return sanitizeReleaseNotes(m.releaseNotes);
  } catch {
    return null;
  }
};

const readPreference = async (dataDirectory: string) => {
  const result = await readPrivateJson(join(dataDirectory, PREFERENCE_FILE), (record) => {
    const keys = Object.keys(record).sort();
    return keys.length === 2 &&
      keys[0] === 'automaticUpdates' &&
      keys[1] === 'schema_version' &&
      typeof record.automaticUpdates === 'boolean'
      ? record.automaticUpdates
      : undefined;
  });
  if (result.status === 'missing') return { automaticUpdates: true, error: null };
  if (result.status === 'invalid') return { automaticUpdates: false, error: PREFERENCE_ERROR };
  return { automaticUpdates: result.value, error: null };
};

const errorMessage = (error: unknown, fallback = 'The update operation failed.') =>
  sanitizeErrorText(error, fallback, 240);

const pickNumber = (a: unknown, b: unknown, min: number, strict = false, floor = true) => {
  for (const v of [a, b])
    if (typeof v === 'number' && Number.isFinite(v) && (strict ? v > min : v >= min))
      return floor ? Math.floor(v) : v;
  return null;
};

const clampPercent = (n: number) => Math.min(100, Math.max(0, Math.floor(n)));

const extractDownloadProgress = (entry?: UpdateStatusEntry, previous?: UpdateStatus) => {
  const details = entry?.details;
  const info = Updater.updateInfo() as unknown as Record<string, unknown>;
  const rawBytes = pickNumber(details?.bytesDownloaded, info.bytesDownloaded, 0);
  const rawTotal = pickNumber(details?.totalBytes, info.totalBytes, 0, true);
  const rawProgress = pickNumber(details?.progress, info.progress, -Infinity, false, false);
  const downloadedBytes = rawBytes ?? previous?.downloadedBytes ?? 0;
  const totalBytes = rawTotal ?? previous?.totalBytes ?? null;
  let progressPercent = previous?.progressPercent ?? 0;
  if (rawProgress !== null) progressPercent = clampPercent(rawProgress);
  else if (totalBytes !== null && totalBytes > 0 && (rawBytes !== null || downloadedBytes > 0))
    progressPercent = clampPercent((downloadedBytes / totalBytes) * 100);
  return { progressPercent, downloadedBytes, totalBytes };
};

export class AppUpdater implements UpdateRuntime {
  private value: UpdateStatus;
  private readonly listeners = new Set<(status: UpdateStatus) => void>();
  private started = false;
  private stopped = false;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private lastCheckAt = 0;

  constructor(
    private readonly options: {
      dataDirectory: string;
      supported: boolean;
      installedVersion: string | null;
      quit: QuitCoordinator;
      installedAppPath?: string;
    },
  ) {
    this.value = {
      supported: options.supported,
      automaticUpdates: false,
      installedVersion: options.installedVersion,
      availableVersion: null,
      availableReleaseNotes: null,
      phase: 'idle',
      ...NO_PROGRESS,
      error: null,
      checkedAt: null,
    };
  }

  status = () => ({ ...this.value });

  subscribe(listener: (status: UpdateStatus) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start() {
    if (!this.options.supported || this.started || this.stopped) return this.status();
    this.started = true;
    const pref = await readPreference(this.options.dataDirectory);
    this.value = { ...this.value, automaticUpdates: pref.automaticUpdates };
    this.seedFromSdk();
    if (pref.error)
      this.value = {
        ...this.value,
        error: pref.error,
        phase: this.value.phase === 'idle' ? 'error' : this.value.phase,
      };
    Updater.onStatusChange((entry) => this.applySdkStatus(entry, true));
    this.scheduleChecks();
    this.publish();
    if (
      this.value.availableVersion &&
      (this.value.phase === 'available' || this.value.phase === 'ready')
    )
      void this.hydrateReleaseNotes(this.value.availableVersion);
    return this.status();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    Updater.onStatusChange(null);
    this.listeners.clear();
  }

  async check() {
    this.assertAvailable();
    if (this.value.phase === 'restarting')
      throw new RequestError('An update restart is already in progress.');
    if (this.value.phase === 'downloading' || this.value.phase === 'ready') return this.status();
    return this.performCheck();
  }

  async download() {
    this.assertAvailable();
    const { phase } = this.value;
    if (phase === 'restarting') throw new RequestError('An update restart is already in progress.');
    if (phase === 'checking') throw new RequestError('An update check is already in progress.');
    if (phase === 'downloading' || phase === 'ready') return this.status();
    if (!this.eligible(this.value.availableVersion))
      throw new RequestError('No eligible update is available to download.');
    // The download can outlive the window's request limit; its phase is polled.
    void (async () => {
      try {
        await this.performDownload();
      } catch (error) {
        this.fail(errorMessage(error));
      }
    })();
    return this.status();
  }

  async setAutomatic(enabled: boolean) {
    this.assertAvailable();
    await writePrivateJsonAtomic(join(this.options.dataDirectory, PREFERENCE_FILE), {
      automaticUpdates: enabled,
    });
    const clearPrefError = this.value.error === PREFERENCE_ERROR;
    this.value = {
      ...this.value,
      automaticUpdates: enabled,
      ...(clearPrefError
        ? { error: null, phase: this.value.phase === 'error' ? 'idle' : this.value.phase }
        : {}),
    };
    if (enabled) this.scheduleChecks();
    else this.clearTimers();
    this.publish();
    return this.status();
  }

  async restart() {
    this.assertAvailable();
    const info = Updater.updateInfo();
    if (!info.updateReady || !this.eligible(info.version))
      throw new RequestError('No verified update is ready to install.');
    try {
      await verifyDownloadedUpdate(
        { version: info.version, hash: info.hash },
        this.options.installedAppPath,
      );
    } catch (error) {
      const message = errorMessage(error);
      this.fail(message);
      throw new RequestError(message);
    }
    const cleaned = await this.options.quit.beginUpdateRestart().catch(() => {
      throw new RequestError(
        'Update cleanup failed. The app has not exited. Use Quit, then reopen the app to retry the update.',
      );
    });
    if (!cleaned) throw new RequestError('Quit cleanup has started. Retry Quit to close the app.');
    this.setPhase('restarting');
    const mark = Updater.getStatusHistory().length;
    this.options.quit.approveUpdateRestart();
    let applyError: string | undefined;
    let overriddenByQuit = false;
    try {
      await Updater.applyUpdate();
    } catch (error) {
      applyError = errorMessage(error);
    } finally {
      overriddenByQuit = !this.options.quit.updateRestartActive();
      this.options.quit.clearUpdateRestart();
    }
    if (overriddenByQuit) return this.options.quit.status();
    const entries = Updater.getStatusHistory().slice(mark);
    if (entries.some((entry) => entry.status === 'launching-new-version'))
      return this.options.quit.status();
    const failed = entries
      .filter((e) => e.status === 'error' || e.status === 'idle' || e.status === 'no-update')
      .at(-1);
    const fallback = 'The update restart reported no outcome.';
    const message =
      applyError ?? (failed?.message ? errorMessage(failed.message, fallback) : fallback);
    this.fail(message);
    this.options.quit.updateRestartFailed(
      `Update handoff failed. The gateway is stopped. Quit and reopen the app to retry the update. ${message}`,
    );
    return this.options.quit.status();
  }

  private async performCheck() {
    this.setPhase('checking');
    this.lastCheckAt = Date.now();
    try {
      const info = await Updater.checkForUpdate();
      if (this.stopped) return this.status();
      const eligible = info.updateAvailable && this.eligible(info.version);
      let error: string | null = null;
      if (info.error) error = errorMessage(info.error);
      else if (info.updateAvailable && !eligible)
        error = 'The offered update version is not eligible.';
      let phase: UpdateStatus['phase'] = error ? 'error' : 'idle';
      if (eligible) phase = 'available';
      const nextVersion = eligible ? info.version : null;
      const keepNotes =
        nextVersion !== null && nextVersion === this.value.availableVersion
          ? (this.value.availableReleaseNotes ?? null)
          : null;
      this.setPhase(phase, {
        availableVersion: nextVersion,
        availableReleaseNotes: keepNotes,
        error,
        checkedAt: new Date().toISOString(),
      });
      if (eligible) {
        if (!keepNotes) void this.hydrateReleaseNotes(info.version);
        if (this.value.automaticUpdates) void this.download().catch(() => undefined);
      }
    } catch (error) {
      if (!this.stopped) this.fail(errorMessage(error));
    }
    return this.status();
  }

  private async performDownload() {
    this.setPhase('downloading', extractDownloadProgress(undefined, this.value));
    try {
      await Updater.downloadUpdate();
      if (this.stopped) return this.status();
      const info = Updater.updateInfo();
      if (info.updateReady && this.eligible(info.version)) {
        const verified = await verifyDownloadedUpdate(
          { version: info.version, hash: info.hash },
          this.options.installedAppPath,
        );
        if (this.stopped) return this.status();
        this.setPhase('ready', {
          availableVersion: info.version,
          ...(verified.releaseNotes !== null
            ? { availableReleaseNotes: verified.releaseNotes }
            : {}),
        });
      } else {
        const msg = 'The update download did not complete.';
        this.fail(info.error ? errorMessage(info.error, msg) : msg);
      }
    } catch (error) {
      if (!this.stopped) this.fail(errorMessage(error));
    }
    return this.status();
  }

  private applySdkStatus(entry: UpdateStatusEntry, publish: boolean) {
    const info = Updater.updateInfo();
    if (DOWNLOADING_STATUSES.has(entry.status))
      return this.setPhase('downloading', extractDownloadProgress(entry, this.value), publish);
    if (entry.status === 'checking') return this.setPhase('checking', {}, publish);
    if (entry.status === 'no-update' || entry.status === 'idle')
      return this.setPhase('idle', { availableReleaseNotes: null }, publish);
    if (entry.status === 'applying') return this.setPhase('restarting', {}, publish);
    if (entry.status === 'error') return this.fail(errorMessage(entry.message), {}, publish);
    if (entry.status === 'update-available' || entry.status === 'download-complete') {
      const ready = entry.status === 'download-complete';
      if (this.eligible(info.version)) {
        // A live download becomes ready only after performDownload verifies it.
        if (!(ready && publish)) {
          const sameVersion = info.version === this.value.availableVersion;
          this.setPhase(
            ready ? 'ready' : 'available',
            {
              availableVersion: info.version,
              availableReleaseNotes: sameVersion
                ? (this.value.availableReleaseNotes ?? null)
                : null,
            },
            publish,
          );
          if (publish && !ready && !this.value.availableReleaseNotes)
            void this.hydrateReleaseNotes(info.version);
        }
      } else if (publish)
        this.fail(
          'The offered update version is not eligible.',
          ready ? {} : { availableVersion: null, availableReleaseNotes: null },
        );
    }
  }

  private seedFromSdk() {
    const info = Updater.updateInfo();
    const terminal = Updater.getStatusHistory()
      .filter((entry) => TERMINAL_STATUSES.has(entry.status))
      .at(-1);
    if (terminal) this.applySdkStatus(terminal, false);
    if (this.eligible(info.version) && (info.updateReady || info.updateAvailable))
      this.setPhase(
        info.updateReady ? 'ready' : 'available',
        { availableVersion: info.version },
        false,
      );
    if (info.error) this.fail(errorMessage(info.error), {}, false);
  }

  private scheduleChecks() {
    if (!this.started || this.stopped || !this.value.automaticUpdates) return;
    this.clearTimers();
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      this.scheduledCheck();
    }, STARTUP_DELAY_MS);
    this.intervalTimer = setInterval(() => {
      const elapsed = Date.now() - this.lastCheckAt;
      if (
        elapsed >= CHECK_INTERVAL_MS ||
        (this.value.phase === 'error' && elapsed >= POLL_INTERVAL_MS)
      )
        this.scheduledCheck();
    }, POLL_INTERVAL_MS);
  }

  private scheduledCheck() {
    const { automaticUpdates, phase } = this.value;
    if (
      !this.started ||
      this.stopped ||
      !automaticUpdates ||
      phase === 'ready' ||
      phase === 'restarting'
    )
      return;
    void this.check().catch(() => undefined);
  }

  private async hydrateReleaseNotes(version: string) {
    const notes = await fetchAvailableReleaseNotes(version);
    if (
      this.stopped ||
      !notes ||
      this.value.availableVersion !== version ||
      this.value.availableReleaseNotes === notes
    )
      return;
    this.value = { ...this.value, availableReleaseNotes: notes };
    this.publish();
  }

  private clearTimers() {
    clearTimeout(this.startupTimer);
    clearInterval(this.intervalTimer);
    this.startupTimer = this.intervalTimer = undefined;
  }

  /** Whether `candidate` is a stable version higher than the installed one. */
  private eligible(candidate: string | null | undefined): candidate is string {
    return isNewerStableVersion(candidate, this.options.installedVersion);
  }

  private assertAvailable() {
    if (!this.options.supported) throw new RequestError('Updates are unavailable in this build.');
    if (this.stopped)
      throw new RequestError('Update work is unavailable after shutdown has started.');
  }

  private setPhase(
    phase: UpdateStatus['phase'],
    extra: Partial<UpdateStatus> = {},
    publish = true,
  ) {
    this.value = {
      ...this.value,
      ...(phase === 'ready' ? READY_PROGRESS : NO_PROGRESS),
      error: null,
      ...extra,
      phase,
    };
    if (publish) this.publish();
  }

  private fail = (error: string, extra: Partial<UpdateStatus> = {}, publish = true) =>
    this.setPhase('error', { ...extra, error }, publish);

  private publish() {
    const status = this.status();
    for (const listener of this.listeners) listener(status);
  }
}
