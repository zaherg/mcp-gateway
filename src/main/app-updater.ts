import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { Updater, type UpdateStatusEntry } from 'electrobun/main';

import { RequestError, sanitizeErrorText } from '@mcp-gateway/core/errors';
import { runCommand } from '@mcp-gateway/core/process';
import type { QuitCoordinator } from '@mcp-gateway/main/lifecycle';
import { readPrivateJson, writePrivateJsonAtomic } from '@mcp-gateway/main/preferences-store';
import { isRecord } from '@mcp-gateway/shared/config-document';
import type { QuitStatus, UpdateStatus } from '@mcp-gateway/shared/types';

const PREFERENCE_FILE = 'updates.json';
const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SAFE_HASH = /^[a-z0-9]{1,13}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const STARTUP_DELAY_MS = 10_000;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const POLL_INTERVAL_MS = 60 * 60 * 1_000;
const PREFERENCE_ERROR =
  'Update preferences are invalid or unsafe. Background updates are disabled.';
const TEAM_MISMATCH = 'Staged update signing TeamIdentifier does not match the installed app.';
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
  installUpdate(): Promise<UpdateStatus>;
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

const extractTeamId = (s: { stdout: string; stderr: string }) =>
  /^TeamIdentifier=(.+)$/m.exec(`${s.stdout}\n${s.stderr}`)?.[1]?.trim() ?? null;

const isRealDir = async (path: string) => {
  const stat = await lstat(path);
  return stat.isDirectory() && !stat.isSymbolicLink();
};

export const verifyStagedAppBundleSignature = async (
  stagedAppPath: string,
  installedAppPath = resolve(dirname(process.execPath), '..', '..'),
) => {
  const codesign = (...args: string[]) => runCommand('/usr/bin/codesign', args);
  if (
    (await codesign('--verify', '--deep', '--strict', '--verbose=2', stagedAppPath)).exitCode !== 0
  )
    throw new Error('Staged update failed codesign integrity verification.');
  const staged = await codesign('-dv', '--verbose=4', stagedAppPath);
  if (staged.exitCode !== 0) throw new Error('Could not inspect staged update signing identity.');
  try {
    if (installedAppPath.endsWith('.app') && (await isRealDir(installedAppPath))) {
      const installed = await codesign('-dv', '--verbose=4', installedAppPath);
      const installedTeam = installed.exitCode === 0 ? extractTeamId(installed) : null;
      if (installedTeam && installedTeam !== 'not set' && extractTeamId(staged) !== installedTeam)
        throw new Error(TEAM_MISMATCH);
    }
  } catch (error) {
    if (error instanceof Error && error.message === TEAM_MISMATCH) throw error;
  }
};

const resolveStagedAppBundle = async (stagingPath: string) => {
  if (!(await isRealDir(stagingPath))) return null;
  if (stagingPath.endsWith('.app')) return stagingPath;
  const apps = (await readdir(stagingPath)).filter((name) => name.endsWith('.app'));
  const bundlePath = apps.length === 1 && apps[0] ? join(stagingPath, apps[0]) : null;
  if (!bundlePath || !(await isRealDir(bundlePath)))
    throw new Error('Staged update failed codesign integrity verification.');
  return bundlePath;
};

export const verifyDownloadedUpdate = async (expected: { version: string; hash?: string }) => {
  const localInfo = await Updater.getLocalInfo();
  const baseUrl = localInfo.baseUrl?.replace(/\/+$/, '');
  if (baseUrl) {
    const res = await fetch(`${baseUrl}/stable-macos-arm64-update-v2.json`, {
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    if (res && res.status !== 404) {
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`Update integrity manifest check failed (HTTP ${res.status}).`);
      }
      const m = await res.json().catch(() => {
        throw new Error('Update integrity manifest contains invalid JSON.');
      });
      if (!isRecord(m)) throw new Error('Update integrity manifest must be an object.');
      const a = isRecord(m.artifact) ? m.artifact : null;
      if (
        m.schemaVersion !== 1 ||
        (localInfo.identifier && m.identifier !== localInfo.identifier) ||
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
    } else await res?.body?.cancel().catch(() => undefined);
  }

  const channelRoot = await Updater.appDataFolder().catch(() => undefined);
  if (!channelRoot) return;
  const preparedPath = join(channelRoot, 'self-extraction', '.electrobun-prepared-update.json');
  try {
    const stat = await lstat(preparedPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    const prepared = JSON.parse(await readFile(preparedPath, 'utf8')) as Record<string, unknown>;
    if (typeof prepared.staging_path === 'string' && prepared.staging_path.length > 0) {
      const stagedBundlePath = await resolveStagedAppBundle(prepared.staging_path);
      if (stagedBundlePath) await verifyStagedAppBundleSignature(stagedBundlePath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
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
    },
  ) {
    this.value = {
      supported: options.supported,
      automaticUpdates: false,
      installedVersion: options.installedVersion,
      availableVersion: null,
      phase: 'idle',
      ...NO_PROGRESS,
      error: null,
      checkedAt: null,
    };
  }

  status = () => ({ ...this.value });
  download = () => this.launchDownload(false);
  installUpdate = () => this.launchDownload(true);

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

  private async launchDownload(restartWhenReady: boolean) {
    this.assertAvailable();
    const { phase } = this.value;
    if (phase === 'restarting') throw new RequestError('An update restart is already in progress.');
    if (phase === 'checking') throw new RequestError('An update check is already in progress.');
    if (phase === 'downloading') return this.status();
    if (phase === 'ready') {
      if (restartWhenReady) await this.restart();
      return this.status();
    }
    if (!this.eligible(this.value.availableVersion))
      throw new RequestError('No eligible update is available to download.');
    // The download can outlive the window's request limit; its phase is polled.
    void (async () => {
      try {
        const downloaded = await this.performDownload();
        if (restartWhenReady && downloaded.phase === 'ready' && !this.stopped) await this.restart();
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
      await verifyDownloadedUpdate({ version: info.version, hash: info.hash });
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
    try {
      await Updater.applyUpdate();
    } catch (error) {
      applyError = errorMessage(error);
    } finally {
      this.options.quit.clearUpdateRestart();
    }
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
      this.setPhase(phase, {
        availableVersion: eligible ? info.version : null,
        error,
        checkedAt: new Date().toISOString(),
      });
      if (eligible && this.value.automaticUpdates) void this.download().catch(() => undefined);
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
        await verifyDownloadedUpdate({ version: info.version, hash: info.hash });
        if (this.stopped) return this.status();
        this.setPhase('ready', { availableVersion: info.version });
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
      return this.setPhase('idle', {}, publish);
    if (entry.status === 'applying') return this.setPhase('restarting', {}, publish);
    if (entry.status === 'error') return this.fail(errorMessage(entry.message), {}, publish);
    if (entry.status === 'update-available' || entry.status === 'download-complete') {
      const ready = entry.status === 'download-complete';
      if (this.eligible(info.version)) {
        // A live download becomes ready only after performDownload verifies it.
        if (!(ready && publish))
          this.setPhase(ready ? 'ready' : 'available', { availableVersion: info.version }, publish);
      } else if (publish)
        this.fail(
          'The offered update version is not eligible.',
          ready ? {} : { availableVersion: null },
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

  private clearTimers() {
    clearTimeout(this.startupTimer);
    clearInterval(this.intervalTimer);
    this.startupTimer = this.intervalTimer = undefined;
  }

  /** Whether `candidate` is a stable version higher than the installed one. */
  private eligible(candidate: string | null | undefined): candidate is string {
    const installed = this.options.installedVersion;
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
