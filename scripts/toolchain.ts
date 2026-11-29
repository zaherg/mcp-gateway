import { spawn } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { createCommandRunner } from '@mcp-gateway/core/process';

export const PROJECT_ROOT = resolve(import.meta.dir, '..');
export const ELECTROBUN_CLI = resolve(PROJECT_ROOT, 'node_modules/electrobun/bin/electrobun.cjs');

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

export const toolchainEnvironment = {
  ...process.env,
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
};

if (import.meta.main) await prepareToolchain();
