import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { createCommandRunner } from '@mcp-gateway/core/process';

export const PROJECT_ROOT = resolve(import.meta.dir, '..');
export const ELECTROBUN_CLI = resolve(PROJECT_ROOT, 'node_modules/electrobun/bin/electrobun.cjs');
export const TOOLCHAIN_LOCK_PATH = resolve(PROJECT_ROOT, '.hutch/dependencies.lock');

export const PINNED_TOOLCHAIN_DIGESTS = {
  cottontail: {
    version: '0.7.3',
    field: 'archiveSha256',
    sha256: 'f2c8c4dd6be4c24ed1b178fc778648163a5677c95176b641986c50020aa0ac66',
  },
  electrobun: {
    version: '2.0.6',
    field: 'coreSha256',
    sha256: '99813cdc64be5aa743b2d620dcf99e77f240dce53e01dc95aa3f9c7e00705d49',
  },
  hutch: {
    version: '0.29.0',
    field: 'archiveSha256',
    sha256: 'f081abca6d08d9d862577e77365f3cb5437e65858ca45a27173505e4e2345994',
  },
} as const;

export const validateBuildHost = () => {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw new Error(`Unsupported build host: ${process.platform}/${process.arch}.`);
};

const MODES = {
  stable: { kind: 'production', signed: true, arguments: ['build', '--env=stable'] },
  'stable-test': { kind: 'test', signed: true, arguments: ['build', '--env=stable'] },
  dev: { kind: 'production', signed: false, arguments: ['dev', '--watch'] },
  'dev-build': { kind: 'production', signed: false, arguments: ['build', '--env=dev'] },
} as const;

export const buildPlan = (mode: string | undefined) => {
  validateBuildHost();
  if (!mode || !Object.hasOwn(MODES, mode))
    throw new Error('Choose stable, stable-test, dev, or dev-build.');
  const key = mode as keyof typeof MODES;
  return { ...MODES[key], mode: key };
};

const {
  APPLE_ID: _appleId,
  APPLE_TEAM_ID: _appleTeamId,
  APPLE_APP_PASSWORD: _appleAppPassword,
  ...safeProcessEnv
} = process.env;

export const toolchainEnvironment = {
  ...safeProcessEnv,
  HUTCH_HOME: resolve(PROJECT_ROOT, '.hutch-home'),
  TMPDIR: resolve(PROJECT_ROOT, '.cache/tmp'),
  BUN_INSTALL_CACHE_DIR: resolve(PROJECT_ROOT, '.cache/bun'),
};

export const runForeground = (
  args: readonly string[],
  env: NodeJS.ProcessEnv = toolchainEnvironment,
  stdin: 'ignore' | 'inherit' = 'ignore',
): Promise<void> =>
  new Promise((resolvePromise, reject) => {
    const [executable, ...rest] = args;
    if (!executable) return reject(new Error('Command executable is required.'));
    const child = spawn(executable, rest, {
      cwd: PROJECT_ROOT,
      env,
      shell: false,
      stdio: [stdin, 'inherit', 'inherit'],
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolvePromise()
        : reject(new Error(`${executable} failed with exit code ${code ?? -1}`)),
    );
  });

type CommandOptions = { env?: NodeJS.ProcessEnv; timeoutMs?: number; maxOutputBytes?: number };

export const captureCommand = async (
  args: readonly [string, ...string[]],
  options?: CommandOptions,
) => {
  const timeoutMs = options?.timeoutMs ?? 120_000;
  return createCommandRunner({
    defaultTimeoutMs: timeoutMs,
    maxOutputBytes: options?.maxOutputBytes ?? 16 * 1024 * 1024,
    env: options?.env,
  })(args[0], args.slice(1), timeoutMs);
};

export const runCheckedCommand = async (
  args: readonly [string, ...string[]],
  options?: CommandOptions,
) => {
  const { stdout, stderr, exitCode } = await captureCommand(args, options);
  const text = `${stdout}${stderr}`;
  if (exitCode !== 0) throw new Error(`Command failed: ${args.join(' ')}\n${text.trim()}`);
  return text;
};

export const verifyToolchainLock = async (lockPath = TOOLCHAIN_LOCK_PATH) => {
  const info = await lstat(lockPath).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink())
    throw new Error('Missing or invalid .hutch/dependencies.lock.');
  const parsed = JSON.parse(await readFile(lockPath, 'utf8')) as {
    schemaVersion?: unknown;
    objects?: unknown;
  };
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.objects))
    throw new Error('Invalid .hutch/dependencies.lock schema.');
  const objects = parsed.objects as Array<Record<string, unknown>>;
  for (const [product, pin] of Object.entries(PINNED_TOOLCHAIN_DIGESTS)) {
    const match = objects.find(
      (entry) =>
        entry.product === product &&
        entry.platform === 'macos-arm64' &&
        entry.version === pin.version,
    );
    if (!match || match[pin.field] !== pin.sha256)
      throw new Error(`Pinned toolchain digest mismatch for ${product}@${pin.version}.`);
  }
};

export const prepareToolchain = async (environment = toolchainEnvironment) => {
  validateBuildHost();
  try {
    const info = await lstat(ELECTROBUN_CLI);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Invalid CLI binary.');
  } catch {
    throw new Error(
      'Missing local node_modules/electrobun/bin/electrobun.cjs. Run bun install --frozen-lockfile first.',
    );
  }
  await mkdir(environment.TMPDIR, { recursive: true });
  await runForeground(['node', ELECTROBUN_CLI, 'prepare'], environment);
  await verifyToolchainLock();
};

if (import.meta.main) await prepareToolchain();
