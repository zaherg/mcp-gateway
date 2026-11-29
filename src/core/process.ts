import { type ChildProcess, spawn } from 'node:child_process';

import type { ChildrenOwner, GatewayLogger } from '@mcp-gateway/core/sessions';

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<CommandResult>;

const SAFE_PARENT_ENV_KEYS = new Set(
  'PATH HOME USER LOGNAME SHELL LANG TMPDIR TERM SSL_CERT_FILE SSL_CERT_DIR __CF_USER_TEXT_ENCODING'.split(
    ' ',
  ),
);

export const isBlockedEnvironmentKey = (key: string) =>
  /^(?:NODE_OPTIONS|BUN_OPTIONS|(?:DY)?LD_)/i.test(key);

export const childEnvironment = (
  serverEnv?: Readonly<Record<string, string>>,
  parentEnv = process.env,
) => {
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (
      typeof value === 'string' &&
      (SAFE_PARENT_ENV_KEYS.has(key) || key.startsWith('LC_') || key.startsWith('XDG_')) &&
      !isBlockedEnvironmentKey(key)
    )
      merged[key] = value;
  }
  for (const [key, value] of Object.entries(serverEnv ?? {})) {
    if (typeof value === 'string' && !isBlockedEnvironmentKey(key)) merged[key] = value;
  }
  return merged;
};

interface CreateCommandRunnerOptions {
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export const createCommandRunner = (options?: CreateCommandRunnerOptions): CommandRunner => {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? 60_000;
  const maxOutputBytes = options?.maxOutputBytes ?? 64 * 1024;
  for (const limit of [defaultTimeoutMs, maxOutputBytes]) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Invalid command limit');
  }
  return (command, args, timeoutMs = defaultTimeoutMs, signal) =>
    new Promise((resolvePromise, reject) => {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
        return reject(new Error('Invalid command deadline'));
      if (signal?.aborted) return reject(new Error('Command cancelled'));
      const child = spawn(command, [...args], {
        env: options?.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let settled = false;
      let termination: Error | undefined;
      const finish = (result: CommandResult | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (result instanceof Error) reject(result);
        else resolvePromise(result);
      };
      const terminate = (error: Error) => {
        if (settled || termination) return;
        termination = error;
        try {
          child.kill('SIGKILL');
        } catch (failure) {
          termination =
            failure instanceof Error ? failure : new Error('Command termination failed');
        }
      };
      const collect = (stream: NodeJS.ReadableStream | null) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        stream?.on('data', (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes <= maxOutputBytes) chunks.push(chunk);
          else terminate(new Error('Command output exceeded the limit'));
        });
        return chunks;
      };
      const timer = setTimeout(() => terminate(new Error('Command timed out')), timeoutMs);
      const onAbort = () => terminate(new Error('Command cancelled'));
      const stdout = collect(child.stdout);
      const stderr = collect(child.stderr);
      child.on('error', (error) => (child.pid === undefined ? finish(error) : terminate(error)));
      child.on('close', (code) =>
        finish(
          termination ?? {
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
            exitCode: code ?? -1,
          },
        ),
      );
      signal?.addEventListener('abort', onAbort, { once: true });
    });
};

export const runCommand = createCommandRunner();

type GroupMember = { pid: number; start: string };
type BackendGroup =
  | { status: 'absent' | 'unknown' }
  | { status: 'present'; members: GroupMember[] };

const runInspection = createCommandRunner({ defaultTimeoutMs: 2_000, maxOutputBytes: 16 * 1024 });
const UNKNOWN_GROUP: BackendGroup = { status: 'unknown' };

const inspectBackendGroup = async (pgid: number): Promise<BackendGroup> => {
  try {
    const listed = await runInspection('/usr/bin/pgrep', ['-g', String(pgid)]);
    if (listed.exitCode === 1 && !listed.stdout.trim() && !listed.stderr.trim())
      return { status: 'absent' };
    if (listed.exitCode !== 0 || listed.stderr.trim()) return UNKNOWN_GROUP;
    const ids = listed.stdout.trim().split(/\s+/);
    if (
      !ids.length ||
      ids.length > 128 ||
      ids.some((id) => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
    )
      return UNKNOWN_GROUP;
    const psArgs = [
      '-p',
      ids.join(','),
      '-o',
      'pid=',
      '-o',
      'pgid=',
      '-o',
      'uid=',
      '-o',
      'lstart=',
    ];
    const inspected = await runInspection('/bin/ps', psArgs);
    if (inspected.exitCode !== 0 || inspected.stderr.trim()) return UNKNOWN_GROUP;
    const members: GroupMember[] = [];
    for (const line of inspected.stdout.trim().split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (
        !m ||
        !ids.includes(m[1] ?? '') ||
        Number(m[2]) !== pgid ||
        Number(m[3]) !== process.getuid?.() ||
        !m[4]
      )
        return UNKNOWN_GROUP;
      members.push({ pid: Number(m[1]), start: m[4] });
    }
    if (members.length !== ids.length || new Set(members.map((m) => m.pid)).size !== ids.length)
      return UNKNOWN_GROUP;
    return { status: 'present', members };
  } catch {
    return UNKNOWN_GROUP;
  }
};

const groupGone = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

const EXIT_TRUST_MS = 1_000;
const TERMINATION_GRACE_MS = 5_000;
const TERMINATION_POLL_MS = 50;
const STUCK_POLL_MS = 1_000;

export class BackendProcesses implements ChildrenOwner {
  closing = false;
  readonly spawnOptions = { shell: false, detached: true };
  private readonly stops = new Set<() => Promise<void>>();
  constructor(private readonly logger: GatewayLogger) {}

  track(stop: () => Promise<void>) {
    let operation: Promise<void> | undefined;
    const once = () =>
      (operation ??= Promise.resolve()
        .then(stop)
        .then(() => {
          this.stops.delete(once);
        }));
    this.stops.add(once);
    return once;
  }

  own(child: ChildProcess) {
    const { pid } = child;
    const running = () => child.exitCode === null && child.signalCode === null;
    let exitedAt: number | undefined;
    const exited = new Promise<void>((resolve) => {
      if (!running()) return resolve();
      child.once('exit', () => {
        exitedAt = Date.now();
        resolve();
      });
      child.once('close', resolve);
    });
    let known = new Map<number, string>();
    const remember = (state: BackendGroup) => {
      if (state.status !== 'present') return false;
      const trusted = running()
        ? state.members.some((m) => m.pid === pid)
        : (exitedAt !== undefined && Date.now() - exitedAt < EXIT_TRUST_MS) ||
          state.members.some((m) => known.get(m.pid) === m.start);
      if (trusted) known = new Map(state.members.map(({ pid, start }) => [pid, start]));
      return trusted;
    };
    const registration =
      pid === undefined
        ? Promise.resolve()
        : inspectBackendGroup(pid).then((s) => void remember(s));
    const stop = this.track(async () => {
      await registration;
      if (pid === undefined) return exited;
      const deadline = Date.now() + TERMINATION_GRACE_MS;
      let reported = false;
      let termSent = false;
      const reportOnce = (message: string) => {
        if (reported) return;
        reported = true;
        this.logger.error(message);
      };
      for (;;) {
        if (groupGone(pid)) return exited;
        const state = await inspectBackendGroup(pid);
        if (state.status === 'absent') return exited;
        if (remember(state)) {
          try {
            if (Date.now() >= deadline) process.kill(-pid, 'SIGKILL');
            else if (!termSent) {
              process.kill(-pid, 'SIGTERM');
              termSent = true;
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
              reportOnce('Backend process-group termination is unconfirmed.');
          }
        } else {
          reportOnce(
            'Backend process-group identity could not be confirmed; cleanup remains pending.',
          );
        }
        await new Promise<void>((r) =>
          setTimeout(r, Date.now() < deadline ? TERMINATION_POLL_MS : STUCK_POLL_MS),
        );
      }
    });
    const stopOnExit = () => void stop().catch((error: unknown) => this.logger.error(error));
    child.once('exit', stopOnExit).once('error', stopOnExit);
    return stop;
  }

  async close() {
    this.closing = true;
    while (this.stops.size) await Promise.all([...this.stops].map((stop) => stop()));
  }
}
