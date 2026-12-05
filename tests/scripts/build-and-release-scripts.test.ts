import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import type { CommandRunner } from '@mcp-gateway/core/process';
import {
  assertEmptyReleaseOutputs,
  buildIdentity,
  PRODUCTION_FEED,
  PRODUCTION_IDENTIFIER,
  releaseOutputEnvironment,
  STABLE_VERSION_PATTERN,
  TEST_IDENTIFIER,
  validateFeedUrl,
} from '../../scripts/build-config';
import { withDmgMount } from '../../scripts/release-dmg';
import {
  compareBundleInventories,
  inventoryBundle,
  inventoryDigest,
} from '../../scripts/release-inventory';
import {
  buildPlan,
  captureCommand,
  ELECTROBUN_CLI,
  PINNED_TOOLCHAIN_DIGESTS,
  PROJECT_ROOT,
  prepareToolchain,
  runCheckedCommand,
  runForeground,
  toolchainEnvironment,
  validateBuildHost,
  verifyToolchainLock,
} from '../../scripts/toolchain';
import {
  APPLE_SECRET_ENV_NAMES,
  assertPlainFile,
  embedReleaseNotesInIntegrityManifest,
  hashFile,
  MAX_ARCHIVE_BYTES,
  MAX_MANIFEST_BYTES,
  parseJsonObject,
  readUpdateArtifacts,
  redactedUrl,
  redactSecrets,
  releaseFiles,
  verifyEmbeddedMetadata,
  watchCancelSignals,
} from '../../scripts/update-artifacts';
import { registerTempDirLifecycle } from '../helpers/core';

const { makeTempDir } = registerTempDirLifecycle('mcp-gateway-scripts-');

const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

const pathExists = async (target: string) => {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
};

describe('scripts/build-config.ts', () => {
  describe('STABLE_VERSION_PATTERN', () => {
    test('accepts canonical semantic versions without leading zeros or suffixes', () => {
      for (const version of ['0.0.0', '0.9.0', '1.2.3', '10.20.30']) {
        expect(STABLE_VERSION_PATTERN.test(version)).toBe(true);
      }
    });

    test('rejects leading zeros, prefixes, prereleases, and incomplete versions', () => {
      for (const version of ['', '1.0', 'v1.0.0', '01.0.0', '1.02.0', '1.0.03', '1.0.0-beta.1']) {
        expect(STABLE_VERSION_PATTERN.test(version)).toBe(false);
      }
    });
  });

  describe('validateFeedUrl', () => {
    test('accepts valid HTTPS and loopback HTTP feed URLs and rejects malformed or unsafe URLs', () => {
      const accepted = [
        PRODUCTION_FEED,
        'https://updates.example.com/releases/stable',
        'https://example.com:8443/feed',
        'http://localhost:8080/feed',
        'http://127.0.0.1:9000/updates',
        'http://[::1]:9000/updates',
      ];
      for (const url of accepted) {
        expect(validateFeedUrl(url)).toBe(url);
      }

      const formatError = 'An update feed URL without whitespace or a trailing slash is required.';
      const invalidUrlError = 'Invalid update feed URL.';
      const policyError =
        'Update feeds require HTTPS (or loopback HTTP), without credentials, query or fragment.';

      const rejected: Array<[string | undefined, string]> = [
        [undefined, formatError],
        ['', formatError],
        ['   ', formatError],
        [' https://example.com/feed', formatError],
        ['https://example.com/feed ', formatError],
        ['https://example.com/my feed', formatError],
        ['https://example.com/feed\n', formatError],
        ['https://example.com/feed\u0000', formatError],
        ['https://example.com/feed\u007f', formatError],
        ['https://example.com/feed/', formatError],
        ['/releases/latest', invalidUrlError],
        ['releases/latest', invalidUrlError],
        ['not-a-url', invalidUrlError],
        ['http://example.com/feed', policyError],
        ['ftp://example.com/feed', policyError],
        ['file:///tmp/feed', policyError],
        ['https://user:pass@example.com/feed', policyError],
        ['https://user@example.com/feed', policyError],
        ['https://example.com/feed?token=secret', policyError],
        ['https://example.com/feed?', policyError],
        ['https://example.com/feed#section', policyError],
        ['https://example.com/feed#', policyError],
        ['http://localhost:8080/feed?debug=1', policyError],
      ];
      for (const [url, expectedError] of rejected) {
        expect(() => validateFeedUrl(url)).toThrow(expectedError);
      }
    });
  });

  describe('buildIdentity', () => {
    test('defaults to production identity with PRODUCTION_FEED and notarization enabled', () => {
      expect(buildIdentity({})).toEqual({
        kind: 'production',
        identifier: PRODUCTION_IDENTIFIER,
        name: 'MCP Gateway',
        feed: PRODUCTION_FEED,
        notarize: true,
      });
    });

    test('reads process.env when invoked with default arguments', () => {
      const savedKind = process.env.MCP_GATEWAY_BUILD_KIND;
      const savedFeed = process.env.MCP_GATEWAY_TEST_FEED;
      delete process.env.MCP_GATEWAY_BUILD_KIND;
      delete process.env.MCP_GATEWAY_TEST_FEED;
      try {
        expect(buildIdentity()).toEqual({
          kind: 'production',
          identifier: PRODUCTION_IDENTIFIER,
          name: 'MCP Gateway',
          feed: PRODUCTION_FEED,
          notarize: true,
        });
      } finally {
        if (savedKind === undefined) delete process.env.MCP_GATEWAY_BUILD_KIND;
        else process.env.MCP_GATEWAY_BUILD_KIND = savedKind;
        if (savedFeed === undefined) delete process.env.MCP_GATEWAY_TEST_FEED;
        else process.env.MCP_GATEWAY_TEST_FEED = savedFeed;
      }
    });

    test('constructs test identity with validated test feed and notarization disabled', () => {
      const testFeed = 'http://127.0.0.1:4321/test-feed';
      expect(
        buildIdentity({
          MCP_GATEWAY_BUILD_KIND: 'test',
          MCP_GATEWAY_TEST_FEED: testFeed,
        }),
      ).toEqual({
        kind: 'test',
        identifier: TEST_IDENTIFIER,
        name: 'MCP Gateway Dev',
        feed: testFeed,
        notarize: false,
      });
    });

    test('rejects invalid build kinds and missing or invalid test feeds', () => {
      expect(() => buildIdentity({ MCP_GATEWAY_BUILD_KIND: 'staging' })).toThrow(
        'Invalid build kind.',
      );
      expect(() => buildIdentity({ MCP_GATEWAY_BUILD_KIND: 'test' })).toThrow(
        'An update feed URL without whitespace or a trailing slash is required.',
      );
      expect(() =>
        buildIdentity({
          MCP_GATEWAY_BUILD_KIND: 'test',
          MCP_GATEWAY_TEST_FEED: 'http://example.com/insecure',
        }),
      ).toThrow(
        'Update feeds require HTTPS (or loopback HTTP), without credentials, query or fragment.',
      );
    });
  });

  describe('releaseOutputEnvironment', () => {
    test('populates default production and test output directories while preserving other vars', () => {
      const baseEnv = { CUSTOM_FLAG: '1' };
      expect(releaseOutputEnvironment('0.9.0', baseEnv)).toEqual({
        CUSTOM_FLAG: '1',
        MCP_GATEWAY_BUILD_ROOT: 'build/v0.9.0',
        MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/v0.9.0',
      });
      expect(releaseOutputEnvironment('0.9.0', baseEnv, 'production')).toEqual({
        CUSTOM_FLAG: '1',
        MCP_GATEWAY_BUILD_ROOT: 'build/v0.9.0',
        MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/v0.9.0',
      });
      expect(releaseOutputEnvironment('0.9.0', baseEnv, 'test')).toEqual({
        CUSTOM_FLAG: '1',
        MCP_GATEWAY_BUILD_ROOT: 'build/test-v0.9.0',
        MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/test-v0.9.0',
      });
    });

    test('preserves full and partial build root / artifacts directory overrides', () => {
      expect(
        releaseOutputEnvironment(
          '1.2.3',
          {
            MCP_GATEWAY_BUILD_ROOT: 'build/custom',
            MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/custom',
          },
          'production',
        ),
      ).toEqual({
        MCP_GATEWAY_BUILD_ROOT: 'build/custom',
        MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/custom',
      });

      expect(
        releaseOutputEnvironment('1.2.3', { MCP_GATEWAY_BUILD_ROOT: 'build/only-root' }),
      ).toEqual({
        MCP_GATEWAY_BUILD_ROOT: 'build/only-root',
        MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/v1.2.3',
      });

      expect(
        releaseOutputEnvironment(
          '1.2.3',
          { MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/only-artifacts' },
          'test',
        ),
      ).toEqual({
        MCP_GATEWAY_BUILD_ROOT: 'build/test-v1.2.3',
        MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/only-artifacts',
      });
    });

    test('rejects invalid release versions', () => {
      expect(() => releaseOutputEnvironment('1.0.0-rc1', {})).toThrow('Invalid release version.');
    });
  });

  describe('assertEmptyReleaseOutputs', () => {
    test('succeeds when target build and artifact directories are absent or empty', async () => {
      const root = await makeTempDir('bear-mcp-build-config-');
      const env = releaseOutputEnvironment('0.9.0', {}, 'production');

      await expect(assertEmptyReleaseOutputs(root, env, 'production')).resolves.toBeUndefined();

      await mkdir(join(root, env.MCP_GATEWAY_BUILD_ROOT), { recursive: true });
      await mkdir(join(root, env.MCP_GATEWAY_ARTIFACTS_DIR), { recursive: true });

      await expect(assertEmptyReleaseOutputs(root, env, 'production')).resolves.toBeUndefined();
    });

    test('rejects missing env variables, root escapes, identical paths, and cross-kind outputs', async () => {
      const root = await makeTempDir('bear-mcp-build-config-');

      await expect(assertEmptyReleaseOutputs(root, {}, 'production')).rejects.toThrow(
        'Release output directories are required.',
      );

      await expect(
        assertEmptyReleaseOutputs(
          root,
          {
            MCP_GATEWAY_BUILD_ROOT: '../outside-build',
            MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/v0.9.0',
          },
          'production',
        ),
      ).rejects.toThrow('Release output directories must stay inside the project.');

      await expect(
        assertEmptyReleaseOutputs(
          root,
          {
            MCP_GATEWAY_BUILD_ROOT: 'build/v0.9.0',
            MCP_GATEWAY_ARTIFACTS_DIR: '../outside-artifacts',
          },
          'production',
        ),
      ).rejects.toThrow('Release output directories must stay inside the project.');

      await expect(
        assertEmptyReleaseOutputs(
          root,
          {
            MCP_GATEWAY_BUILD_ROOT: 'build/v0.9.0',
            MCP_GATEWAY_ARTIFACTS_DIR: '/tmp/absolute-artifacts-escape',
          },
          'production',
        ),
      ).rejects.toThrow('Release output directories must stay inside the project.');

      await expect(
        assertEmptyReleaseOutputs(
          root,
          {
            MCP_GATEWAY_BUILD_ROOT: '.',
            MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/v0.9.0',
          },
          'production',
        ),
      ).rejects.toThrow('Release output directories must stay inside the project.');

      await expect(
        assertEmptyReleaseOutputs(
          root,
          {
            MCP_GATEWAY_BUILD_ROOT: 'build/shared',
            MCP_GATEWAY_ARTIFACTS_DIR: 'build/shared',
          },
          'production',
        ),
      ).rejects.toThrow('Build and artifact directories must differ.');

      await expect(
        assertEmptyReleaseOutputs(
          root,
          releaseOutputEnvironment('0.9.0', {}, 'test'),
          'production',
        ),
      ).rejects.toThrow('Release output belongs to the other build kind.');

      await expect(
        assertEmptyReleaseOutputs(
          root,
          releaseOutputEnvironment('0.9.0', {}, 'production'),
          'test',
        ),
      ).rejects.toThrow('Release output belongs to the other build kind.');
    });

    test('rejects symlink ancestors, non-directory ancestors, and non-empty target directories', async () => {
      const root = await makeTempDir('bear-mcp-build-config-');
      const external = await makeTempDir('bear-mcp-external-');

      await symlink(external, join(root, 'build'));
      await expect(
        assertEmptyReleaseOutputs(
          root,
          releaseOutputEnvironment('0.9.0', {}, 'production'),
          'production',
        ),
      ).rejects.toThrow('Release output ancestors must be plain directories.');

      await rm(join(root, 'build'));
      await writeFile(join(root, 'build'), 'not a directory');
      await expect(
        assertEmptyReleaseOutputs(
          root,
          releaseOutputEnvironment('0.9.0', {}, 'production'),
          'production',
        ),
      ).rejects.toThrow('Release output ancestors must be plain directories.');

      await rm(join(root, 'build'));
      const env = releaseOutputEnvironment('0.9.0', {}, 'production');
      await mkdir(join(root, env.MCP_GATEWAY_ARTIFACTS_DIR), { recursive: true });
      await writeFile(join(root, env.MCP_GATEWAY_ARTIFACTS_DIR, 'stale.dmg'), 'stale');
      await expect(assertEmptyReleaseOutputs(root, env, 'production')).rejects.toThrow(
        'Release output directory is not empty; choose fresh build and artifact paths.',
      );
    });

    test('rethrows non-ENOENT lstat and readdir permission errors', async () => {
      const root = await makeTempDir('bear-mcp-build-config-perm-');
      const buildParent = join(root, 'build');
      const buildTarget = join(buildParent, 'v0.9.0');
      const env = releaseOutputEnvironment('0.9.0', {}, 'production');

      // EACCES during ancestor lstat
      await mkdir(buildParent, { recursive: true });
      await chmod(buildParent, 0o000);
      try {
        await expect(assertEmptyReleaseOutputs(root, env, 'production')).rejects.toThrow(/EACCES/);
      } finally {
        await chmod(buildParent, 0o755);
      }

      // EACCES during target readdir (parent is searchable, target is unreadable)
      await mkdir(buildTarget, { recursive: true });
      await chmod(buildTarget, 0o000);
      try {
        await expect(assertEmptyReleaseOutputs(root, env, 'production')).rejects.toThrow(/EACCES/);
      } finally {
        await chmod(buildTarget, 0o755);
      }
    });
  });
});

describe('scripts/toolchain.ts', () => {
  test('exports PROJECT_ROOT, ELECTROBUN_CLI, and toolchainEnvironment paths without Apple secrets', async () => {
    expect(await pathExists(join(PROJECT_ROOT, 'package.json'))).toBe(true);
    expect(ELECTROBUN_CLI).toBe(
      resolve(PROJECT_ROOT, 'node_modules/electrobun/bin/electrobun.cjs'),
    );
    expect(toolchainEnvironment.HUTCH_HOME).toBe(resolve(PROJECT_ROOT, '.hutch-home'));
    expect(toolchainEnvironment.TMPDIR).toBe(resolve(PROJECT_ROOT, '.cache/tmp'));
    expect(toolchainEnvironment.BUN_INSTALL_CACHE_DIR).toBe(resolve(PROJECT_ROOT, '.cache/bun'));
    expect('APPLE_ID' in toolchainEnvironment).toBe(false);
    expect('APPLE_TEAM_ID' in toolchainEnvironment).toBe(false);
    expect('APPLE_APP_PASSWORD' in toolchainEnvironment).toBe(false);

    // verifyToolchainLock rejects missing and tampered lockfiles.
    const scratch = await makeTempDir('bear-mcp-lock-');
    await expect(verifyToolchainLock(join(scratch, 'missing.lock'))).rejects.toThrow(
      'Missing or invalid .hutch/dependencies.lock.',
    );
    const tamperedPath = join(scratch, 'tampered.lock');
    await writeFile(
      tamperedPath,
      JSON.stringify({
        schemaVersion: 1,
        objects: [
          {
            product: 'cottontail',
            platform: 'macos-arm64',
            version: PINNED_TOOLCHAIN_DIGESTS.cottontail.version,
            archiveSha256: '0'.repeat(64),
          },
        ],
      }),
    );
    await expect(verifyToolchainLock(tamperedPath)).rejects.toThrow(
      'Pinned toolchain digest mismatch',
    );
  });

  test('validateBuildHost passes on darwin/arm64 and rejects unsupported hosts', () => {
    expect(() => validateBuildHost()).not.toThrow();

    const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    const archDesc = Object.getOwnPropertyDescriptor(process, 'arch');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      expect(() => validateBuildHost()).toThrow('Unsupported build host: linux/arm64.');
    } finally {
      if (platformDesc) Object.defineProperty(process, 'platform', platformDesc);
    }

    try {
      Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
      expect(() => validateBuildHost()).toThrow('Unsupported build host: darwin/x64.');
    } finally {
      if (archDesc) Object.defineProperty(process, 'arch', archDesc);
    }
  });

  test('buildPlan returns deterministic plans for every supported mode and rejects invalid modes', () => {
    expect(buildPlan('stable')).toEqual({
      mode: 'stable',
      kind: 'production',
      signed: true,
      arguments: ['build', '--env=stable'],
    });
    expect(buildPlan('stable-test')).toEqual({
      mode: 'stable-test',
      kind: 'test',
      signed: true,
      arguments: ['build', '--env=stable'],
    });
    expect(buildPlan('dev')).toEqual({
      mode: 'dev',
      kind: 'production',
      signed: false,
      arguments: ['dev', '--watch'],
    });
    expect(buildPlan('dev-build')).toEqual({
      mode: 'dev-build',
      kind: 'production',
      signed: false,
      arguments: ['build', '--env=dev'],
    });

    for (const invalid of [undefined, '', 'release', 'toString']) {
      expect(() => buildPlan(invalid)).toThrow('Choose stable, stable-test, dev, or dev-build.');
    }
  });

  test('runForeground handles exit 0, non-zero exit, signal termination (-1), ENOENT, and custom env', async () => {
    await expect(runForeground([])).rejects.toThrow('Command executable is required.');
    await expect(runForeground(['/usr/bin/true'])).resolves.toBeUndefined();
    await expect(runForeground(['/usr/bin/false'])).rejects.toThrow(
      '/usr/bin/false failed with exit code 1',
    );
    await expect(
      runForeground([process.execPath, '-e', 'process.kill(process.pid, "SIGKILL")']),
    ).rejects.toThrow(`${process.execPath} failed with exit code -1`);
    await expect(runForeground(['/nonexistent-mcp-gateway-binary-xyz'])).rejects.toThrow(/ENOENT/);
    await expect(
      runForeground(
        [process.execPath, '-e', 'process.exit(process.env.CUSTOM_FG === "ok" ? 0 : 7)'],
        { ...process.env, CUSTOM_FG: 'ok' },
      ),
    ).resolves.toBeUndefined();
  });

  test('captureCommand and runCheckedCommand handle env, timeoutMs, maxOutputBytes, and combined output errors', async () => {
    const captured = await captureCommand(['/bin/echo', 'toolchain-ok']);
    expect(captured.exitCode).toBe(0);
    expect(captured.stdout.trim()).toBe('toolchain-ok');

    const withEnv = await captureCommand(
      [process.execPath, '-e', 'process.stdout.write(process.env.CAP_VAR ?? "")'],
      { env: { ...process.env, CAP_VAR: 'captured-value' } },
    );
    expect(withEnv.exitCode).toBe(0);
    expect(withEnv.stdout).toBe('captured-value');

    const nonZero = await captureCommand(['/usr/bin/false']);
    expect(nonZero.exitCode).toBe(1);

    await expect(
      captureCommand([process.execPath, '-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 80 }),
    ).rejects.toThrow('Command timed out');

    await expect(
      captureCommand([process.execPath, '-e', 'process.stdout.write("x".repeat(2048))'], {
        maxOutputBytes: 128,
      }),
    ).rejects.toThrow('Command output exceeded the limit');

    const checked = await runCheckedCommand(['/bin/echo', 'checked-ok']);
    expect(checked.trim()).toBe('checked-ok');

    await expect(runCheckedCommand(['/usr/bin/false'])).rejects.toThrow(
      'Command failed: /usr/bin/false',
    );

    let combinedMessage = '';
    try {
      await runCheckedCommand([
        process.execPath,
        '-e',
        'process.stdout.write("stdout-detail\\n"); process.stderr.write("stderr-detail\\n"); process.exit(3);',
      ]);
    } catch (error) {
      combinedMessage = (error as Error).message;
    }
    expect(combinedMessage).toContain('Command failed:');
    expect(combinedMessage).toContain('stdout-detail');
    expect(combinedMessage).toContain('stderr-detail');
  });

  test('prepareToolchain creates TMPDIR, invokes node with ELECTROBUN_CLI prepare, and rejects missing/symlink CLI', async () => {
    const scratch = await makeTempDir('bear-mcp-prepare-');
    const binDir = join(scratch, 'bin');
    const tmpDir = join(scratch, 'tmp');
    const argsLog = join(scratch, 'node-args.txt');
    await mkdir(binDir, { recursive: true });
    const fakeNode = join(binDir, 'node');
    await writeFile(fakeNode, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsLog}"\nexit 0\n`);
    await chmod(fakeNode, 0o755);

    await prepareToolchain({
      ...toolchainEnvironment,
      TMPDIR: tmpDir,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    } as typeof toolchainEnvironment);

    expect(await pathExists(tmpDir)).toBe(true);
    const recorded = (await readFile(argsLog, 'utf8')).trim().split('\n');
    expect(recorded).toEqual([ELECTROBUN_CLI, 'prepare']);

    // Verify missing or symlinked ELECTROBUN_CLI is rejected in an isolated child process
    const preload = join(scratch, 'override-cli.ts');
    await writeFile(
      preload,
      `
      Bun.plugin({
        name: 'override-electrobun-cli',
        setup(build) {
          build.onLoad({ filter: /scripts\\/toolchain\\.ts$/ }, async (args) => {
            const text = await Bun.file(args.path).text();
            return {
              contents: text.replace(
                "export const ELECTROBUN_CLI = resolve(PROJECT_ROOT, 'node_modules/electrobun/bin/electrobun.cjs');",
                "export const ELECTROBUN_CLI = process.env.TEST_ELECTROBUN_CLI ?? '';",
              ),
              loader: 'ts',
            };
          });
        },
      });
      `,
    );

    const runIsolatedPrepare = async (cliPath: string) => {
      const child = Bun.spawn(
        [
          process.execPath,
          '--preload',
          preload,
          '-e',
          `import { prepareToolchain } from './scripts/toolchain.ts'; await prepareToolchain({ TMPDIR: ${JSON.stringify(tmpDir)} } as NodeJS.ProcessEnv);`,
        ],
        {
          cwd: PROJECT_ROOT,
          env: { ...process.env, TEST_ELECTROBUN_CLI: cliPath },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stderr, exitCode };
    };

    const missingRes = await runIsolatedPrepare(join(scratch, 'does-not-exist.cjs'));
    expect(missingRes.exitCode).not.toBe(0);
    expect(missingRes.stderr).toContain(
      'Missing local node_modules/electrobun/bin/electrobun.cjs.',
    );

    const realFile = join(scratch, 'real.cjs');
    const linkFile = join(scratch, 'link.cjs');
    await writeFile(realFile, '// cli');
    await symlink(realFile, linkFile);
    const symlinkRes = await runIsolatedPrepare(linkFile);
    expect(symlinkRes.exitCode).not.toBe(0);
    expect(symlinkRes.stderr).toContain(
      'Missing local node_modules/electrobun/bin/electrobun.cjs.',
    );
  });
});

describe('scripts/update-artifacts.ts', () => {
  test('exports expected byte limits and Apple secret environment variable names', () => {
    expect(MAX_ARCHIVE_BYTES).toBe(512 * 1024 * 1024);
    expect(MAX_MANIFEST_BYTES).toBe(64 * 1024);
    expect(APPLE_SECRET_ENV_NAMES).toEqual(['APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_APP_PASSWORD']);
  });

  test('parseJsonObject parses objects and rejects invalid JSON and non-object JSON primitives', () => {
    expect(parseJsonObject('{"ok":true,"n":1}', 'Sample')).toEqual({ ok: true, n: 1 });
    expect(() => parseJsonObject('{bad', 'Sample')).toThrow('Sample contains invalid JSON.');
    for (const primitive of ['null', '123', '"x"', 'true', 'false', '[]']) {
      expect(() => parseJsonObject(primitive, 'Sample')).toThrow('Sample must be an object.');
    }
  });

  test('assertPlainFile accepts bounded regular files and rejects directories, symlinks, empty files, oversized files, and missing paths', async () => {
    const dir = await makeTempDir('bear-mcp-plain-');
    const okFile = join(dir, 'ok.bin');
    const emptyFile = join(dir, 'empty.bin');
    const bigFile = join(dir, 'big.bin');
    const subDir = join(dir, 'subdir');
    const linkFile = join(dir, 'link.bin');

    await writeFile(okFile, 'hello');
    await writeFile(emptyFile, '');
    await writeFile(bigFile, '0123456789');
    await mkdir(subDir);
    await symlink(okFile, linkFile);

    const stats = await assertPlainFile(okFile, 10, 'Bad file');
    expect(stats.isFile()).toBe(true);
    expect(stats.size).toBe(5);

    await expect(assertPlainFile(subDir, 100, 'Bad file')).rejects.toThrow('Bad file');
    await expect(assertPlainFile(linkFile, 100, 'Bad file')).rejects.toThrow('Bad file');
    await expect(assertPlainFile(emptyFile, 100, 'Bad file')).rejects.toThrow('Bad file');
    await expect(assertPlainFile(bigFile, 5, 'Bad file')).rejects.toThrow('Bad file');
    await expect(assertPlainFile(join(dir, 'missing.bin'), 100, 'Bad file')).rejects.toThrow(
      /ENOENT/,
    );
  });

  describe('watchCancelSignals', () => {
    test('attaches SIGINT/SIGTERM listeners, aborts once with exitCode, and detaches on dispose', () => {
      const beforeSigint = new Set(process.listeners('SIGINT'));
      const beforeSigterm = new Set(process.listeners('SIGTERM'));
      const originalExitCode = process.exitCode;
      const seen: Array<'SIGINT' | 'SIGTERM'> = [];

      const watcher = watchCancelSignals('Release verification cancelled.', (sig) => {
        seen.push(sig);
      });
      try {
        const addedSigint = process
          .listeners('SIGINT')
          .filter((listener) => !beforeSigint.has(listener));
        const addedSigterm = process
          .listeners('SIGTERM')
          .filter((listener) => !beforeSigterm.has(listener));
        expect(addedSigint).toHaveLength(1);
        expect(addedSigterm).toHaveLength(1);
        expect(watcher.signal.aborted).toBe(false);

        (addedSigint[0] as () => void)();
        expect(watcher.signal.aborted).toBe(true);
        expect(watcher.signal.reason).toBeInstanceOf(Error);
        expect((watcher.signal.reason as Error).message).toBe('Release verification cancelled.');
        expect(process.exitCode).toBe(130);
        expect(seen).toEqual(['SIGINT']);

        // Subsequent signals after abort are ignored.
        (addedSigterm[0] as () => void)();
        expect(seen).toEqual(['SIGINT']);
        expect(process.exitCode).toBe(130);
      } finally {
        watcher.dispose();
        process.exitCode = originalExitCode ?? 0;
      }

      expect(process.listenerCount('SIGINT')).toBe(beforeSigint.size);
      expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm.size);
    });

    test('sets exitCode 143 on SIGTERM and works without optional onCancel callback', () => {
      const beforeSigterm = new Set(process.listeners('SIGTERM'));
      const originalExitCode = process.exitCode;
      const watcher = watchCancelSignals('Terminated without callback.');
      try {
        const addedSigterm = process
          .listeners('SIGTERM')
          .filter((listener) => !beforeSigterm.has(listener));
        expect(addedSigterm).toHaveLength(1);

        (addedSigterm[0] as () => void)();
        expect(watcher.signal.aborted).toBe(true);
        expect((watcher.signal.reason as Error).message).toBe('Terminated without callback.');
        expect(process.exitCode).toBe(143);
      } finally {
        watcher.dispose();
        process.exitCode = originalExitCode ?? 0;
      }

      expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm.size);
    });
  });

  describe('redactSecrets and redactedUrl', () => {
    test('redacts Apple env credentials, extra secrets, and codesign authority/team lines', () => {
      const saved = {
        APPLE_ID: process.env.APPLE_ID,
        APPLE_TEAM_ID: process.env.APPLE_TEAM_ID,
        APPLE_APP_PASSWORD: process.env.APPLE_APP_PASSWORD,
      };
      process.env.APPLE_ID = 'signer@example.test';
      process.env.APPLE_TEAM_ID = 'TEAM123456';
      process.env.APPLE_APP_PASSWORD = 'app-specific-password-fixture';
      try {
        const input = [
          'Uploading as signer@example.test with app-specific-password-fixture (team TEAM123456)',
          'Token: extra-token-value',
          'Authority=Developer ID Application: Example Corp (TEAM123456)',
          'origin=Developer ID Application: Example Corp (TEAM123456)',
          'TeamIdentifier=TEAM123456',
        ].join('\n');

        const redacted = redactSecrets(input, ['extra-token-value', undefined, '']);
        expect(redacted).not.toContain('signer@example.test');
        expect(redacted).not.toContain('app-specific-password-fixture');
        expect(redacted).not.toContain('TEAM123456');
        expect(redacted).not.toContain('extra-token-value');
        expect(redacted).toContain('Authority=Developer ID Application [redacted]');
        expect(redacted).toContain('origin=Developer ID Application [redacted]');
        expect(redacted).toContain('TeamIdentifier=[redacted]');
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    test('redactedUrl strips credentials, queries, and fragments and falls back to redactSecrets', () => {
      expect(redactedUrl('https://user:secret@example.com/releases/v1?token=abc#frag')).toBe(
        'https://example.com/releases/v1',
      );
      expect(redactedUrl('http://127.0.0.1:8080/feed?api_key=123')).toBe(
        'http://127.0.0.1:8080/feed',
      );

      const saved = process.env.APPLE_APP_PASSWORD;
      process.env.APPLE_APP_PASSWORD = 'fixture-secret-pwd';
      try {
        expect(redactedUrl('not-a-url/fixture-secret-pwd')).toBe('not-a-url/[redacted]');
      } finally {
        if (saved === undefined) delete process.env.APPLE_APP_PASSWORD;
        else process.env.APPLE_APP_PASSWORD = saved;
      }
    });
  });

  describe('verifyEmbeddedMetadata', () => {
    test('accepts matching embedded version.json metadata, custom channel, and omitted optional fields', async () => {
      const root = await makeTempDir('bear-mcp-embedded-');
      const versionJsonPath = join(root, 'MCP Gateway.app/Contents/Resources/version.json');
      await mkdir(dirname(versionJsonPath), { recursive: true });
      const payload = JSON.stringify({
        identifier: PRODUCTION_IDENTIFIER,
        channel: 'stable',
        version: '0.9.0',
        hash: 'abc123def0',
        baseUrl: PRODUCTION_FEED,
      });
      await writeFile(versionJsonPath, payload);

      const text = await readFile(versionJsonPath, 'utf8');
      expect(() =>
        verifyEmbeddedMetadata(text, {
          identifier: PRODUCTION_IDENTIFIER,
          version: '0.9.0',
          hash: 'abc123def0',
          baseUrl: PRODUCTION_FEED,
        }),
      ).not.toThrow();

      // Omitted optional expectations (version, hash, baseUrl)
      expect(() =>
        verifyEmbeddedMetadata(text, { identifier: PRODUCTION_IDENTIFIER }),
      ).not.toThrow();

      // Custom channel expectation
      expect(() =>
        verifyEmbeddedMetadata(
          JSON.stringify({
            identifier: TEST_IDENTIFIER,
            channel: 'canary',
            hash: 'abc123',
          }),
          { identifier: TEST_IDENTIFIER, channel: 'canary' },
        ),
      ).not.toThrow();
    });

    test('rejects invalid JSON, non-objects, non-string or bad hashes, and mismatched release fields', () => {
      expect(() =>
        verifyEmbeddedMetadata('{bad json', { identifier: PRODUCTION_IDENTIFIER }),
      ).toThrow('Embedded metadata contains invalid JSON.');
      expect(() => verifyEmbeddedMetadata('[]', { identifier: PRODUCTION_IDENTIFIER })).toThrow(
        'Embedded metadata must be an object.',
      );

      const valid = {
        identifier: PRODUCTION_IDENTIFIER,
        channel: 'stable',
        version: '0.9.0',
        hash: 'a1b2c3d4',
        baseUrl: PRODUCTION_FEED,
      };
      const cases: Record<string, unknown>[] = [
        { ...valid, identifier: TEST_IDENTIFIER },
        { ...valid, channel: 'dev' },
        { ...valid, hash: 12345 },
        { ...valid, hash: 'UPPERCASE' },
        { ...valid, hash: 'a'.repeat(14) },
        { ...valid, hash: 'deadbeef' },
        { ...valid, version: '0.8.0' },
        { ...valid, baseUrl: 'https://other.example.com/releases' },
      ];
      for (const candidate of cases) {
        expect(() =>
          verifyEmbeddedMetadata(JSON.stringify(candidate), {
            identifier: PRODUCTION_IDENTIFIER,
            version: '0.9.0',
            hash: 'a1b2c3d4',
            baseUrl: PRODUCTION_FEED,
          }),
        ).toThrow('Embedded metadata does not match the expected release identity or manifest.');
      }
    });
  });

  describe('hashFile and readUpdateArtifacts', () => {
    const PAYLOAD = Buffer.from('mock tar archive payload for zstd fixture');
    const COMPRESSED = zstdCompressSync(PAYLOAD);

    const createUpdateFixture = async (identifier = PRODUCTION_IDENTIFIER) => {
      const directory = await makeTempDir('bear-mcp-updates-');
      const { updates } = releaseFiles(identifier);
      const manifest = {
        schemaVersion: 1 as const,
        identifier,
        channel: 'stable' as const,
        version: '0.9.0',
        hash: 'buildhash01',
        platform: 'macos' as const,
        arch: 'arm64' as const,
        artifact: { file: updates.archive },
      };
      const integrity = {
        ...manifest,
        artifact: {
          file: updates.archive,
          tarSha256: sha256Hex(PAYLOAD),
          tarSize: PAYLOAD.byteLength,
        },
      };

      const writeManifest = (data: Record<string, unknown> = manifest) =>
        writeFile(join(directory, updates.manifest), JSON.stringify(data));
      const writeIntegrity = (data: Record<string, unknown> = integrity) =>
        writeFile(join(directory, updates.integrity), JSON.stringify(data));

      await writeManifest();
      await writeIntegrity();
      await writeFile(join(directory, updates.archive), COMPRESSED);

      return { directory, updates, manifest, integrity, writeManifest, writeIntegrity };
    };

    test('hashFile computes exact SHA-256 digest, rejects ENOENT, and respects AbortSignal', async () => {
      const directory = await makeTempDir('bear-mcp-hash-');
      const filePath = join(directory, 'sample.bin');
      const content = Buffer.from('deterministic sha256 test payload');
      await writeFile(filePath, content);

      expect(await hashFile(filePath)).toBe(sha256Hex(content));
      await expect(hashFile(join(directory, 'missing.bin'))).rejects.toThrow(/ENOENT/);

      const controller = new AbortController();
      controller.abort(new Error('Hash cancelled'));
      await expect(hashFile(filePath, controller.signal)).rejects.toThrow('Hash cancelled');
    });

    test('readUpdateArtifacts maps releaseFiles, decompresses, and verifies a valid zstd archive fixture', async () => {
      expect(releaseFiles(PRODUCTION_IDENTIFIER)).toEqual({
        bundle: 'MCP Gateway.app',
        dmg: 'macos-arm64-MCPGateway.dmg',
        updates: {
          manifest: 'stable-macos-arm64-update.json',
          integrity: 'stable-macos-arm64-update-v2.json',
          archive: 'stable-macos-arm64-MCPGateway.app.tar.zst',
        },
      });
      expect(releaseFiles(TEST_IDENTIFIER)).toEqual({
        bundle: 'MCP Gateway Dev.app',
        dmg: 'macos-arm64-MCPGatewayDev.dmg',
        updates: {
          manifest: 'stable-macos-arm64-update.json',
          integrity: 'stable-macos-arm64-update-v2.json',
          archive: 'stable-macos-arm64-MCPGatewayDev.app.tar.zst',
        },
      });

      const fixture = await createUpdateFixture();
      const result = await readUpdateArtifacts(fixture.directory, {
        identifier: PRODUCTION_IDENTIFIER,
        version: '0.9.0',
      });

      expect(result.manifest).toEqual(fixture.manifest);
      expect(result.expanded).toEqual({
        sha256: sha256Hex(PAYLOAD),
        size: PAYLOAD.byteLength,
      });
      expect(result.integrity.artifact.tarSha256).toBe(result.expanded.sha256);
      expect(result.integrity.artifact.tarSize).toBe(result.expanded.size);
    });

    test('embedReleaseNotesInIntegrityManifest embeds dated CHANGELOG notes, skips missing sections, and readUpdateArtifacts validates releaseNotes', async () => {
      const fixture = await createUpdateFixture();
      const sampleChangelog = [
        '## [0.9.0] - 2026-12-05',
        '',
        '### Added',
        '- Pre-install release notes in the Updates tab',
      ].join('\n');

      // Missing section leaves integrity manifest untouched and returns null.
      expect(
        await embedReleaseNotesInIntegrityManifest(
          fixture.directory,
          { identifier: PRODUCTION_IDENTIFIER, version: '0.9.0' },
          '## [0.8.0] - 2026-11-01\n- Old release\n',
        ),
      ).toBeNull();

      // Dated section is embedded into stable-macos-arm64-update-v2.json and accepted by readUpdateArtifacts.
      const embedded = await embedReleaseNotesInIntegrityManifest(
        fixture.directory,
        { identifier: PRODUCTION_IDENTIFIER, version: '0.9.0' },
        sampleChangelog,
      );
      expect(embedded).toBe('### Added\n- Pre-install release notes in the Updates tab');
      const verified = await readUpdateArtifacts(fixture.directory, {
        identifier: PRODUCTION_IDENTIFIER,
        version: '0.9.0',
      });
      expect(verified.integrity.releaseNotes).toBe(
        '### Added\n- Pre-install release notes in the Updates tab',
      );

      // Invalid releaseNotes (control chars or non-string) are rejected by readUpdateArtifacts.
      await fixture.writeIntegrity({ ...fixture.integrity, releaseNotes: 'bad\u0000note' });
      await expect(
        readUpdateArtifacts(fixture.directory, { identifier: PRODUCTION_IDENTIFIER }),
      ).rejects.toThrow('Update manifest releaseNotes must be bounded plain text.');

      await fixture.writeIntegrity({ ...fixture.integrity, releaseNotes: 42 });
      await expect(
        readUpdateArtifacts(fixture.directory, { identifier: PRODUCTION_IDENTIFIER }),
      ).rejects.toThrow('Update manifest releaseNotes must be bounded plain text.');
    });

    test('readUpdateArtifacts rejects symlinked manifest or archive, empty archive, and missing artifact files', async () => {
      const fixture = await createUpdateFixture();
      const manifestPath = join(fixture.directory, fixture.updates.manifest);
      const archivePath = join(fixture.directory, fixture.updates.archive);
      const integrityPath = join(fixture.directory, fixture.updates.integrity);

      // Symlinked .json manifest (EDGE-15)
      const realManifest = join(fixture.directory, 'real-manifest.json');
      await writeFile(realManifest, JSON.stringify(fixture.manifest));
      await rm(manifestPath);
      await symlink(realManifest, manifestPath);
      await expect(
        readUpdateArtifacts(fixture.directory, { identifier: PRODUCTION_IDENTIFIER }),
      ).rejects.toThrow('Update artifact is missing, unsafe, or exceeds its size limit.');
      await rm(manifestPath);
      await fixture.writeManifest();

      // Symlinked .tar.zst archive (EDGE-15)
      const realArchive = join(fixture.directory, 'real-archive.tar.zst');
      await writeFile(realArchive, COMPRESSED);
      await rm(archivePath);
      await symlink(realArchive, archivePath);
      await expect(
        readUpdateArtifacts(fixture.directory, { identifier: PRODUCTION_IDENTIFIER }),
      ).rejects.toThrow('Update artifact is missing, unsafe, or exceeds its size limit.');

      // Empty archive
      await rm(archivePath);
      await writeFile(archivePath, '');
      await expect(
        readUpdateArtifacts(fixture.directory, { identifier: PRODUCTION_IDENTIFIER }),
      ).rejects.toThrow('Update artifact is missing, unsafe, or exceeds its size limit.');

      // Missing integrity manifest
      await writeFile(archivePath, COMPRESSED);
      await rm(integrityPath);
      await expect(
        readUpdateArtifacts(fixture.directory, { identifier: PRODUCTION_IDENTIFIER }),
      ).rejects.toThrow();
    });

    test('readUpdateArtifacts rejects every invalid parseManifest field, version disagreements, invalid tarSize, and corrupt zstd', async () => {
      const fixture = await createUpdateFixture();
      const check = (version?: string, signal?: AbortSignal) =>
        readUpdateArtifacts(
          fixture.directory,
          { identifier: PRODUCTION_IDENTIFIER, ...(version ? { version } : {}) },
          signal,
        );

      // !isRecord(m.artifact)
      await fixture.writeManifest({ ...fixture.manifest, artifact: null });
      await expect(check()).rejects.toThrow('Update manifest artifact must be an object.');

      // Invalid individual manifest fields
      const badManifests: Record<string, unknown>[] = [
        { ...fixture.manifest, schemaVersion: 2 },
        { ...fixture.manifest, identifier: TEST_IDENTIFIER },
        { ...fixture.manifest, channel: 'beta' },
        { ...fixture.manifest, version: 123 },
        { ...fixture.manifest, version: '0.9.0-beta.1' },
        { ...fixture.manifest, hash: 12345 },
        { ...fixture.manifest, hash: 'BAD_HASH' },
        { ...fixture.manifest, platform: 'linux' },
        { ...fixture.manifest, arch: 'x64' },
        { ...fixture.manifest, artifact: { file: 'wrong.tar.zst' } },
      ];
      for (const bad of badManifests) {
        await fixture.writeManifest(bad);
        await expect(check()).rejects.toThrow(
          'Update manifest does not match the app identity, version, or artifact name.',
        );
      }
      await fixture.writeManifest();

      // Version mismatch against expected.version
      await expect(check('1.0.0')).rejects.toThrow(
        'Update manifest does not match the app identity, version, or artifact name.',
      );

      // Manifest vs integrity disagreement on version and hash
      await fixture.writeIntegrity({ ...fixture.integrity, version: '0.9.1' });
      await expect(check()).rejects.toThrow('Update manifests disagree on version.');

      await fixture.writeIntegrity({ ...fixture.integrity, hash: 'otherhash99' });
      await expect(check()).rejects.toThrow('Update manifests disagree on hash.');

      // Invalid tarSha256 and tarSize values (non-number, float, zero, > MAX_ARCHIVE_BYTES)
      const badArtifacts: Record<string, unknown>[] = [
        { ...fixture.integrity.artifact, tarSha256: undefined },
        { ...fixture.integrity.artifact, tarSha256: 'not-a-sha256' },
        { ...fixture.integrity.artifact, tarSize: '42' },
        { ...fixture.integrity.artifact, tarSize: 42.5 },
        { ...fixture.integrity.artifact, tarSize: 0 },
        { ...fixture.integrity.artifact, tarSize: MAX_ARCHIVE_BYTES + 1 },
      ];
      for (const badArtifact of badArtifacts) {
        await fixture.writeIntegrity({ ...fixture.integrity, artifact: badArtifact });
        await expect(check()).rejects.toThrow(
          'Update integrity manifest has invalid expanded archive metadata.',
        );
      }

      // Expanded hash/size mismatches
      await fixture.writeIntegrity({
        ...fixture.integrity,
        artifact: { ...fixture.integrity.artifact, tarSha256: '0'.repeat(64) },
      });
      await expect(check()).rejects.toThrow('Update archive integrity metadata mismatch.');

      await fixture.writeIntegrity({
        ...fixture.integrity,
        artifact: { ...fixture.integrity.artifact, tarSize: 9999 },
      });
      await expect(check()).rejects.toThrow('Update archive integrity metadata mismatch.');

      // Corrupt zstd archive bytes
      await fixture.writeIntegrity();
      const archivePath = join(fixture.directory, fixture.updates.archive);
      await writeFile(archivePath, Buffer.from('not-valid-zstd-frame-bytes'));
      await expect(check()).rejects.toThrow();

      // Restore archive and verify AbortSignal cancellation
      await writeFile(archivePath, COMPRESSED);
      const controller = new AbortController();
      controller.abort(new Error('Update read cancelled'));
      await expect(check(undefined, controller.signal)).rejects.toThrow('Update read cancelled');
    });
  });
});

describe('scripts/release-inventory.ts', () => {
  const createBundleTree = async (parent: string, name: string) => {
    const bundle = join(parent, name);
    await mkdir(join(bundle, 'Contents/MacOS'), { recursive: true });
    await mkdir(join(bundle, 'Contents/Resources'), { recursive: true });
    await writeFile(join(bundle, 'Contents/Info.plist'), '<plist version="1.0"></plist>');
    await chmod(join(bundle, 'Contents/Info.plist'), 0o644);
    await writeFile(join(bundle, 'Contents/MacOS/launcher'), '#!/bin/sh\nexit 0\n');
    await chmod(join(bundle, 'Contents/MacOS/launcher'), 0o755);
    await symlink('MacOS/launcher', join(bundle, 'Contents/current-launcher'));
    return bundle;
  };

  test('inventoryBundle walks files, executables, directories, and symlinks deterministically', async () => {
    const root = await makeTempDir('bear-mcp-inventory-');
    const bundle = await createBundleTree(root, 'MCP Gateway.app');

    const entries = await inventoryBundle(bundle);
    const paths = entries.map((entry) => entry.path);
    expect(paths).toEqual([
      '.',
      'Contents',
      'Contents/Info.plist',
      'Contents/MacOS',
      'Contents/MacOS/launcher',
      'Contents/Resources',
      'Contents/current-launcher',
    ]);

    const plistEntry = entries.find((entry) => entry.path === 'Contents/Info.plist');
    expect(plistEntry).toEqual({
      path: 'Contents/Info.plist',
      type: 'file',
      mode: 0o644,
      size: Buffer.byteLength('<plist version="1.0"></plist>'),
      sha256: sha256Hex('<plist version="1.0"></plist>'),
    });

    const launcherEntry = entries.find((entry) => entry.path === 'Contents/MacOS/launcher');
    expect(launcherEntry).toEqual({
      path: 'Contents/MacOS/launcher',
      type: 'file',
      mode: 0o755,
      size: Buffer.byteLength('#!/bin/sh\nexit 0\n'),
      sha256: sha256Hex('#!/bin/sh\nexit 0\n'),
    });

    const symlinkEntry = entries.find((entry) => entry.path === 'Contents/current-launcher');
    expect(symlinkEntry?.type).toBe('symlink');
    expect(symlinkEntry?.size).toBe(0);
    expect(symlinkEntry?.link).toBe('MacOS/launcher');
    expect(symlinkEntry?.sha256).toBeUndefined();
  });

  test('inventoryBundle rejects symlink or regular-file roots, unsupported FIFO entries, TOCTOU mutations, and mid-stream aborts', async () => {
    const root = await makeTempDir('bear-mcp-inventory-');
    const bundle = await createBundleTree(root, 'Real.app');
    const linkRoot = join(root, 'Link.app');
    const fileRoot = join(root, 'NotADir.app');
    await symlink(bundle, linkRoot);
    await writeFile(fileRoot, 'file');

    await expect(inventoryBundle(linkRoot)).rejects.toThrow(
      'Bundle inventory root is not a plain directory.',
    );
    await expect(inventoryBundle(fileRoot)).rejects.toThrow(
      'Bundle inventory root is not a plain directory.',
    );

    const controller = new AbortController();
    controller.abort(new Error('Inventory cancelled'));
    await expect(inventoryBundle(bundle, controller.signal)).rejects.toThrow('Inventory cancelled');

    // Unsupported entry type (FIFO)
    const fifoBundle = await makeTempDir('bear-mcp-inv-fifo-');
    const fifoPath = join(fifoBundle, 'named.pipe');
    await runCheckedCommand(['/usr/bin/mkfifo', fifoPath]);
    await expect(inventoryBundle(fifoBundle)).rejects.toThrow(
      'Bundle contains an unsupported entry: named.pipe',
    );

    // Deterministic TOCTOU file mutation while hashing stream chunks
    const toctouBundle = await makeTempDir('bear-mcp-inv-toctou-');
    const targetFile = join(toctouBundle, 'payload.bin');
    await writeFile(targetFile, Buffer.alloc(128 * 1024, 'a'));
    const toctouController = new AbortController();
    let checks = 0;
    toctouController.signal.throwIfAborted = () => {
      checks += 1;
      // Call 1: visit(root), Call 2: visit(payload.bin), Call 3: first chunk inside createReadStream
      if (checks === 3) writeFileSync(targetFile, Buffer.alloc(128 * 1024 + 64, 'b'));
    };
    await expect(inventoryBundle(toctouBundle, toctouController.signal)).rejects.toThrow(
      'Bundle changed while inventorying.',
    );

    // Deterministic mid-stream AbortSignal cancellation
    const midAbortController = new AbortController();
    let streamChecks = 0;
    const origThrow = AbortSignal.prototype.throwIfAborted;
    midAbortController.signal.throwIfAborted = () => {
      streamChecks += 1;
      if (streamChecks === 3) midAbortController.abort(new Error('Aborted mid-stream'));
      origThrow.call(midAbortController.signal);
    };
    await expect(inventoryBundle(toctouBundle, midAbortController.signal)).rejects.toThrow(
      'Aborted mid-stream',
    );
  });

  test('compareBundleInventories and inventoryDigest detect equality and every kind of divergence including entry type swaps', async () => {
    const rootA = await makeTempDir('bear-mcp-inv-a-');
    const rootB = await makeTempDir('bear-mcp-inv-b-');
    const bundleA = await createBundleTree(rootA, 'MCP Gateway.app');
    const bundleB = await createBundleTree(rootB, 'MCP Gateway.app');

    const inventoryA = await inventoryBundle(bundleA);
    const inventoryB = await inventoryBundle(bundleB);

    expect(() => compareBundleInventories(inventoryA, inventoryB)).not.toThrow();
    expect(inventoryDigest(inventoryA)).toBe(inventoryDigest(inventoryB));
    expect(inventoryDigest(inventoryA)).toMatch(/^[a-f0-9]{64}$/);

    // Added file in actual
    await writeFile(join(bundleB, 'Contents/Resources/extra.txt'), 'extra');
    const withAdded = await inventoryBundle(bundleB);
    expect(() =>
      compareBundleInventories(inventoryA, withAdded, { expected: 'staged', actual: 'mounted' }),
    ).toThrow('Bundle inventories differ: Contents/Resources/extra.txt missing from staged');
    expect(inventoryDigest(withAdded)).not.toBe(inventoryDigest(inventoryA));

    // Removed file in actual
    await rm(join(bundleB, 'Contents/Resources/extra.txt'));
    await rm(join(bundleB, 'Contents/Info.plist'));
    const withRemoved = await inventoryBundle(bundleB);
    expect(() =>
      compareBundleInventories(inventoryA, withRemoved, { expected: 'staged', actual: 'mounted' }),
    ).toThrow('Bundle inventories differ: Contents/Info.plist missing from mounted');

    // Entry type mismatch: file replaced with directory, then with symlink
    await mkdir(join(bundleB, 'Contents/Info.plist'));
    const withDirSwap = await inventoryBundle(bundleB);
    expect(() => compareBundleInventories(inventoryA, withDirSwap)).toThrow(
      'Bundle inventories differ: Contents/Info.plist differs',
    );
    await rm(join(bundleB, 'Contents/Info.plist'), { recursive: true });
    await symlink('MacOS/launcher', join(bundleB, 'Contents/Info.plist'));
    const withLinkSwap = await inventoryBundle(bundleB);
    expect(() => compareBundleInventories(inventoryA, withLinkSwap)).toThrow(
      'Bundle inventories differ: Contents/Info.plist differs',
    );
    await rm(join(bundleB, 'Contents/Info.plist'));

    // Modified file content
    await writeFile(join(bundleB, 'Contents/Info.plist'), '<plist version="2.0"></plist>');
    await chmod(join(bundleB, 'Contents/Info.plist'), 0o644);
    const withModifiedContent = await inventoryBundle(bundleB);
    expect(() => compareBundleInventories(inventoryA, withModifiedContent)).toThrow(
      'Bundle inventories differ: Contents/Info.plist differs',
    );

    // Restored content, modified permissions (EDGE-15: 0o755 -> 0o644)
    await writeFile(join(bundleB, 'Contents/Info.plist'), '<plist version="1.0"></plist>');
    await chmod(join(bundleB, 'Contents/MacOS/launcher'), 0o644);
    const withModifiedMode = await inventoryBundle(bundleB);
    expect(() => compareBundleInventories(inventoryA, withModifiedMode)).toThrow(
      'Bundle inventories differ: Contents/MacOS/launcher differs',
    );

    // Restored permissions, modified symlink target (EDGE-15)
    await chmod(join(bundleB, 'Contents/MacOS/launcher'), 0o755);
    await rm(join(bundleB, 'Contents/current-launcher'));
    await symlink('Resources', join(bundleB, 'Contents/current-launcher'));
    const withModifiedLink = await inventoryBundle(bundleB);
    expect(() => compareBundleInventories(inventoryA, withModifiedLink)).toThrow(
      'Bundle inventories differ: Contents/current-launcher differs',
    );

    // Caps difference summary at 8 paths when more than 8 entries differ
    const manyEntries = Array.from({ length: 10 }, (_, index) => ({
      path: `file-${index}.txt`,
      type: 'file' as const,
      mode: 0o644,
      size: 1,
      sha256: 'a'.repeat(64),
    }));
    let cappedMessage = '';
    try {
      compareBundleInventories([], manyEntries);
    } catch (error) {
      cappedMessage = (error as Error).message;
    }
    expect(cappedMessage).toContain('file-7.txt missing from expected');
    expect(cappedMessage).not.toContain('file-8.txt');
  });
});

describe('scripts/release-dmg.ts', () => {
  interface MockCall {
    command: string;
    args: readonly string[];
  }

  interface MockDmgBehavior {
    attachExitCode?: number;
    mountAppearsOnAttach?: boolean;
    mountedImagePath?: string;
    duplicateMountEntries?: boolean;
    detachExitCode?: number;
    detachUnmounts?: boolean;
    forceDetachExitCode?: number;
    forceDetachUnmounts?: boolean;
    infoExitCode?: number;
    plutilExitCode?: number;
    plutilRawStdout?: string;
    extraImages?: unknown[];
    includeNonMountedEntity?: boolean;
    onAttach?: () => void;
  }

  const createMockDmgRunner = (behavior?: MockDmgBehavior) => {
    const calls: MockCall[] = [];
    let activeMount: string | undefined;
    let activeImage: string | undefined;
    let isMounted = false;

    const run: CommandRunner = async (cmd, args) => {
      calls.push({ command: cmd, args: [...args] });
      if (cmd === '/usr/bin/hdiutil' && args[0] === 'attach') {
        activeMount = args[4];
        activeImage = args[5];
        behavior?.onAttach?.();
        const exitCode = behavior?.attachExitCode ?? 0;
        isMounted = behavior?.mountAppearsOnAttach ?? exitCode === 0;
        return { stdout: '', stderr: exitCode === 0 ? '' : 'attach failed', exitCode };
      }
      if (cmd === '/usr/bin/hdiutil' && args[0] === 'info' && args[1] === '-plist') {
        const exitCode = behavior?.infoExitCode ?? 0;
        return {
          stdout: exitCode === 0 ? '<plist version="1.0"><dict/></plist>' : '',
          stderr: exitCode === 0 ? '' : 'info failed',
          exitCode,
        };
      }
      if (cmd === '/usr/bin/plutil' && args[0] === '-convert' && args[1] === 'json') {
        const plistPath = args[4];
        if (!plistPath || !(await pathExists(plistPath))) {
          return { stdout: '', stderr: 'plist file missing', exitCode: 1 };
        }
        if (behavior?.plutilExitCode !== undefined && behavior.plutilExitCode !== 0) {
          return { stdout: '', stderr: 'plutil failed', exitCode: behavior.plutilExitCode };
        }
        if (behavior?.plutilRawStdout !== undefined) {
          return { stdout: behavior.plutilRawStdout, stderr: '', exitCode: 0 };
        }
        const entities: unknown[] = [];
        if (behavior?.includeNonMountedEntity)
          entities.push({ 'content-hint': 'GUID_partition_scheme' });
        if (behavior?.duplicateMountEntries) {
          entities.push({ 'mount-point': activeMount }, { 'mount-point': activeMount });
        } else {
          entities.push({ 'mount-point': activeMount });
        }
        const images: unknown[] = [
          ...(behavior?.extraImages ?? []),
          ...(isMounted && activeMount && activeImage
            ? [
                {
                  'image-path': behavior?.mountedImagePath ?? activeImage,
                  'system-entities': entities,
                },
              ]
            : []),
        ];
        return { stdout: JSON.stringify({ images }), stderr: '', exitCode: 0 };
      }
      if (cmd === '/usr/bin/hdiutil' && args[0] === 'detach' && args[1] === '-force') {
        const exitCode = behavior?.forceDetachExitCode ?? 0;
        if (behavior?.forceDetachUnmounts ?? exitCode === 0) isMounted = false;
        return { stdout: '', stderr: exitCode === 0 ? '' : 'force detach failed', exitCode };
      }
      if (cmd === '/usr/bin/hdiutil' && args[0] === 'detach') {
        const exitCode = behavior?.detachExitCode ?? 0;
        if (behavior?.detachUnmounts ?? exitCode === 0) isMounted = false;
        return { stdout: '', stderr: exitCode === 0 ? '' : 'resource busy', exitCode };
      }
      throw new Error(`Unexpected command invocation: ${cmd} ${args.join(' ')}`);
    };

    return { calls, run, capturedMount: () => activeMount };
  };

  const createDmgHarness = async (overrides?: MockDmgBehavior) => {
    const scratch = await makeTempDir('bear-mcp-dmg-');
    const imagePath = join(scratch, 'MCPGateway.dmg');
    await writeFile(imagePath, 'dmg-fixture');
    const mock = createMockDmgRunner(overrides);
    const cleanups: Array<{ ok: boolean; mount: string; detail: string }> = [];
    const mountWith = <T>(fn: (mount: string) => Promise<T>, runner = mock, signal?: AbortSignal) =>
      withDmgMount(imagePath, scratch, fn, {
        run: runner.run,
        onCleanup: (cleanup) => cleanups.push(cleanup),
        signal,
      });
    return { scratch, imagePath, mock, cleanups, mountWith };
  };

  test('rejects missing imagePath with ENOENT before touching hdiutil', async () => {
    const scratch = await makeTempDir('bear-mcp-dmg-missing-');
    const mock = createMockDmgRunner();
    await expect(
      withDmgMount(join(scratch, 'absent.dmg'), scratch, async () => 'never', { run: mock.run }),
    ).rejects.toThrow(/ENOENT/);
    expect(mock.calls).toHaveLength(0);
  });

  test('attaches, verifies, detaches, removes scratch mount directory, ignores unrelated mounts and entities without mount-point', async () => {
    const { mock, cleanups, mountWith } = await createDmgHarness({
      includeNonMountedEntity: true,
      extraImages: [
        {
          'image-path': '/tmp/unrelated-other.dmg',
          'system-entities': [{ 'mount-point': '/Volumes/Unrelated' }],
        },
      ],
    });

    const result = await mountWith(async (mount) => {
      expect(mock.capturedMount()).toBe(mount);
      expect(await pathExists(mount)).toBe(true);
      return 'verified-ok';
    });

    expect(result).toBe('verified-ok');
    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]?.ok).toBe(true);
    expect(cleanups[0]?.detail).toBe('Owned mount absent; mount directory removed.');
    const mountPath = mock.capturedMount();
    expect(mountPath).toBeDefined();
    if (mountPath) {
      expect(await pathExists(mountPath)).toBe(false);
      expect(await pathExists(dirname(mountPath))).toBe(false);
    }
    expect(
      mock.calls.some((call) => call.command === '/usr/bin/hdiutil' && call.args[0] === 'detach'),
    ).toBe(true);
  });

  test('always detaches and cleans up before rethrowing callback errors', async () => {
    const { mock, cleanups, mountWith } = await createDmgHarness();

    await expect(
      mountWith(async () => {
        throw new Error('Bundle signature mismatch');
      }),
    ).rejects.toThrow('Bundle signature mismatch');

    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]?.ok).toBe(true);
    const mountPath = mock.capturedMount();
    if (mountPath) expect(await pathExists(dirname(mountPath))).toBe(false);
    expect(
      mock.calls.some((call) => call.command === '/usr/bin/hdiutil' && call.args[0] === 'detach'),
    ).toBe(true);
  });

  test('rejects malformed hdiutil/plutil inspection outputs during mount inspection', async () => {
    const { mountWith } = await createDmgHarness();
    const malformedCases: MockDmgBehavior[] = [
      { infoExitCode: 1 },
      { plutilExitCode: 1 },
      { plutilRawStdout: '{invalid-json' },
      { plutilRawStdout: '[]' },
      { plutilRawStdout: '{}' },
      { plutilRawStdout: JSON.stringify({ images: [null] }) },
      {
        plutilRawStdout: JSON.stringify({ images: [{ 'image-path': 123, 'system-entities': [] }] }),
      },
      {
        plutilRawStdout: JSON.stringify({
          images: [{ 'image-path': '/a.dmg', 'system-entities': 'bad' }],
        }),
      },
      {
        plutilRawStdout: JSON.stringify({
          images: [{ 'image-path': '/a.dmg', 'system-entities': [null] }],
        }),
      },
      {
        plutilRawStdout: JSON.stringify({
          images: [{ 'image-path': '/a.dmg', 'system-entities': [{ 'mount-point': 42 }] }],
        }),
      },
    ];

    for (const behavior of malformedCases) {
      const mock = createMockDmgRunner(behavior);
      await expect(mountWith(async () => 'never', mock)).rejects.toThrow(
        'DMG cleanup unconfirmed during mount inspection',
      );
    }
  });

  test('rejects foreign or ambiguous image identity without detaching and retains directory', async () => {
    const {
      mock: foreignMock,
      cleanups,
      mountWith,
    } = await createDmgHarness({
      mountedImagePath: '/tmp/foreign-attacker.dmg',
    });
    let verifyCalled = false;

    await expect(
      mountWith(async () => {
        verifyCalled = true;
        return 'should-not-run';
      }),
    ).rejects.toThrow('DMG cleanup unconfirmed during mount inspection');

    expect(verifyCalled).toBe(false);
    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]?.ok).toBe(false);
    expect(
      foreignMock.calls.some(
        (call) => call.command === '/usr/bin/hdiutil' && call.args[0] === 'detach',
      ),
    ).toBe(false);
    const mountPath = foreignMock.capturedMount();
    if (mountPath) expect(await pathExists(mountPath)).toBe(true);

    const ambiguousMock = createMockDmgRunner({ duplicateMountEntries: true });
    await expect(mountWith(async () => 'done', ambiguousMock)).rejects.toThrow(
      'DMG cleanup unconfirmed during mount inspection',
    );
    expect(
      ambiguousMock.calls.some(
        (call) => call.command === '/usr/bin/hdiutil' && call.args[0] === 'detach',
      ),
    ).toBe(false);
  });

  test('escalates to hdiutil detach -force when regular detach fails and succeeds when cleared', async () => {
    const { mock, cleanups, mountWith } = await createDmgHarness({
      detachExitCode: 1,
      detachUnmounts: false,
      forceDetachExitCode: 0,
      forceDetachUnmounts: true,
    });

    const result = await mountWith(async () => 'done');

    expect(result).toBe('done');
    expect(cleanups[0]?.ok).toBe(true);
    const detachCalls = mock.calls.filter(
      (call) => call.command === '/usr/bin/hdiutil' && call.args[0] === 'detach',
    );
    expect(detachCalls).toHaveLength(2);
    expect(detachCalls[0]?.args[1]).not.toBe('-force');
    expect(detachCalls[1]?.args[1]).toBe('-force');
  });

  test('detaches late mounts on failed attach, reports rmdir failure on non-empty mount dir, and prioritizes cleanup errors over verify errors', async () => {
    const { cleanups, mountWith } = await createDmgHarness();

    // attachExitCode !== 0 with mountAppearsOnAttach: true -> detaches late mount AND still fails attach settlement
    const lateMountMock = createMockDmgRunner({
      attachExitCode: 1,
      mountAppearsOnAttach: true,
    });
    await expect(mountWith(async () => 'done', lateMountMock)).rejects.toThrow(
      'DMG cleanup unconfirmed during attach settlement',
    );
    expect(
      lateMountMock.calls.some(
        (call) => call.command === '/usr/bin/hdiutil' && call.args[0] === 'detach',
      ),
    ).toBe(true);

    // Non-empty mount directory causes rmdir failure
    cleanups.length = 0;
    const nonEmptyMock = createMockDmgRunner();
    await expect(
      mountWith(async (mount) => {
        await writeFile(join(mount, 'stray.txt'), 'left-behind');
        return 'ok';
      }, nonEmptyMock),
    ).rejects.toThrow('DMG cleanup unconfirmed during unmounted directory removal');
    expect(cleanups[0]?.ok).toBe(false);

    // Error precedence: when both verify throws and cleanup fails, cleanup error is thrown
    const bothFailMock = createMockDmgRunner({
      detachExitCode: 1,
      detachUnmounts: false,
      forceDetachExitCode: 1,
      forceDetachUnmounts: false,
    });
    await expect(
      mountWith(async () => {
        throw new Error('Verify failure should be shadowed by unconfirmed cleanup');
      }, bothFailMock),
    ).rejects.toThrow('DMG cleanup unconfirmed during force-detach and final inspection');
  });

  test('cleans up cleanly on mid-attach and mid-verify aborts', async () => {
    const { cleanups, mountWith } = await createDmgHarness();

    // Mid-attach abort: signal aborts while hdiutil attach runs -> detach still runs and succeeds
    const midAttachController = new AbortController();
    const midAttachMock = createMockDmgRunner({
      onAttach: () => midAttachController.abort(new Error('Aborted during attach')),
    });
    await expect(
      mountWith(async () => 'should-not-run', midAttachMock, midAttachController.signal),
    ).rejects.toThrow('Aborted during attach');
    expect(cleanups[0]?.ok).toBe(true);
    expect(
      midAttachMock.calls.some(
        (call) => call.command === '/usr/bin/hdiutil' && call.args[0] === 'detach',
      ),
    ).toBe(true);

    // Mid-verify abort: signal aborts during verify -> detach still runs and succeeds
    cleanups.length = 0;
    const midVerifyController = new AbortController();
    const midVerifyMock = createMockDmgRunner();
    await expect(
      mountWith(
        async () => {
          midVerifyController.abort(new Error('Aborted during verify'));
          return 'ignored';
        },
        midVerifyMock,
        midVerifyController.signal,
      ),
    ).rejects.toThrow('Aborted during verify');
    expect(cleanups[0]?.ok).toBe(true);
    expect(
      midVerifyMock.calls.some(
        (call) => call.command === '/usr/bin/hdiutil' && call.args[0] === 'detach',
      ),
    ).toBe(true);
  });

  test('reports unconfirmed cleanup on post-detach anomaly, force-detach failure, or unconfirmed attach', async () => {
    const { cleanups, mountWith } = await createDmgHarness();

    const liedDetachMock = createMockDmgRunner({
      detachExitCode: 0,
      detachUnmounts: false,
    });
    await expect(mountWith(async () => 'done', liedDetachMock)).rejects.toThrow(
      'DMG cleanup unconfirmed during post-detach inspection',
    );

    const stuckMock = createMockDmgRunner({
      detachExitCode: 1,
      detachUnmounts: false,
      forceDetachExitCode: 1,
      forceDetachUnmounts: false,
    });
    await expect(mountWith(async () => 'done', stuckMock)).rejects.toThrow(
      'DMG cleanup unconfirmed during force-detach and final inspection',
    );

    cleanups.length = 0;
    const unconfirmedAttachMock = createMockDmgRunner({
      attachExitCode: 1,
      mountAppearsOnAttach: false,
    });
    await expect(mountWith(async () => 'done', unconfirmedAttachMock)).rejects.toThrow(
      'DMG cleanup unconfirmed during attach settlement',
    );
    expect(cleanups[0]?.ok).toBe(false);
    const retainedMount = unconfirmedAttachMock.capturedMount();
    if (retainedMount) expect(await pathExists(retainedMount)).toBe(true);
  });

  test('fails cleanly when attach exits zero without mounting or signal is pre-aborted', async () => {
    const {
      mock: missingMountMock,
      cleanups,
      mountWith,
    } = await createDmgHarness({
      attachExitCode: 0,
      mountAppearsOnAttach: false,
    });
    await expect(mountWith(async () => 'done')).rejects.toThrow(
      'DMG attach did not establish the owned mount.',
    );
    expect(cleanups[0]?.ok).toBe(true);
    expect(missingMountMock.calls.length).toBeGreaterThan(0);

    const abortedMock = createMockDmgRunner();
    const controller = new AbortController();
    controller.abort(new Error('Cancelled before mount'));
    await expect(mountWith(async () => 'done', abortedMock, controller.signal)).rejects.toThrow(
      'Cancelled before mount',
    );
    expect(abortedMock.calls).toHaveLength(0);
  });
});
