import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import packageInfo from '../../package.json';
import {
  PRODUCTION_FEED,
  PRODUCTION_IDENTIFIER,
  TEST_IDENTIFIER,
} from '../../scripts/build-config';
import { PROJECT_ROOT } from '../../scripts/toolchain';
import { releaseFiles } from '../../scripts/update-artifacts';
import { registerTempDirLifecycle } from '../helpers/core';

const { makeTempDir } = registerTempDirLifecycle('mcp-gateway-cli-');
const VERSION = packageInfo.version;

const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

const writeExecutable = async (path: string, content: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { mode: 0o755 });
  await chmod(path, 0o755);
};

/**
 * Generates a temp preload script that isolates PROJECT_ROOT / ELECTROBUN_CLI
 * and redirects /usr/bin/* & /usr/sbin/* invocations to fake stub executables
 * inside TEST_BIN_SHIM_DIR when matching stubs exist.
 */
const createPreloadShim = async (dir: string) => {
  const preloadPath = join(dir, 'cli-test-preload.ts');
  await writeFile(
    preloadPath,
    `
    import { existsSync } from 'node:fs';
    import { basename, join } from 'node:path';

    const shimResolver = \`
      const __resolveShimCmd = (cmd: string) => {
        const dir = process.env.TEST_BIN_SHIM_DIR;
        if (dir && (cmd.startsWith('/usr/bin/') || cmd.startsWith('/usr/sbin/'))) {
          const candidate = join(dir, basename(cmd));
          if (existsSync(candidate)) return candidate;
        }
        return cmd;
      };
    \`;

    Bun.plugin({
      name: 'cli-test-isolation-shim',
      setup(build) {
        build.onLoad({ filter: /scripts\\/toolchain\\.ts$/ }, async (args) => {
          let contents = await Bun.file(args.path).text();
          contents =
            "import { existsSync } from 'node:fs';\\nimport { basename, join } from 'node:path';\\n" +
            shimResolver +
            contents;
          contents = contents.replace(
            "export const PROJECT_ROOT = resolve(import.meta.dir, '..');",
            "export const PROJECT_ROOT = process.env.TEST_PROJECT_ROOT || resolve(import.meta.dir, '..');",
          );
          contents = contents.replace(
            "export const ELECTROBUN_CLI = resolve(PROJECT_ROOT, 'node_modules/electrobun/bin/electrobun.cjs');",
            "export const ELECTROBUN_CLI = process.env.TEST_ELECTROBUN_CLI || resolve(PROJECT_ROOT, 'node_modules/electrobun/bin/electrobun.cjs');",
          );
          contents = contents.replace(
            'const child = spawn(executable, rest, {',
            'const child = spawn(__resolveShimCmd(executable), rest, {',
          );
          return { contents, loader: 'ts' };
        });

        build.onLoad({ filter: /src\\/core\\/process\\.ts$/ }, async (args) => {
          let contents = await Bun.file(args.path).text();
          contents =
            "import { existsSync } from 'node:fs';\\nimport { basename, join } from 'node:path';\\n" +
            shimResolver +
            contents;
          contents = contents.replace(
            'const child = spawn(command, [...args], {',
            'const child = spawn(__resolveShimCmd(command), [...args], {',
          );
          return { contents, loader: 'ts' };
        });
      },
    });
    `,
  );
  return preloadPath;
};

const runCli = async (
  scriptRelPath: string,
  args: string[],
  options: {
    env?: Record<string, string | undefined>;
    preload?: string;
    cwd?: string;
  } = {},
) => {
  const mergedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) mergedEnv[k] = v;
  }
  if (options.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (v === undefined) delete mergedEnv[k];
      else mergedEnv[k] = v;
    }
  }
  const cmd = [
    process.execPath,
    ...(options.preload ? ['--preload', options.preload] : []),
    join(PROJECT_ROOT, scriptRelPath),
    ...args,
  ];
  const child = Bun.spawn(cmd, {
    cwd: options.cwd ?? PROJECT_ROOT,
    env: mergedEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
};

const createTarZstFromDir = async (sourceDir: string, entryName: string, outPath: string) => {
  const tarProc = Bun.spawn(['/usr/bin/tar', '-cf', '-', '-C', sourceDir, entryName], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [tarBuf, stderr, exitCode] = await Promise.all([
    new Response(tarProc.stdout).arrayBuffer(),
    new Response(tarProc.stderr).text(),
    tarProc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`tar failed: ${stderr}`);
  const rawTar = Buffer.from(tarBuf);
  const compressed = zstdCompressSync(rawTar);
  await writeFile(outPath, compressed);
  return { rawTar, compressed };
};

describe('CLI script: scripts/changelog.ts', () => {
  const sampleChangelog = (opts?: {
    withUnreleased?: boolean;
    unreleasedBody?: string;
    alreadyReleased?: boolean;
    withLink?: boolean;
  }) => {
    const withUnreleased = opts?.withUnreleased ?? true;
    const body = opts?.unreleasedBody ?? '### Added\n\n- Added a test feature';
    const withLink = opts?.withLink ?? true;
    return [
      '# Changelog',
      '',
      ...(withUnreleased ? ['## [Unreleased]', '', body, ''] : []),
      ...(opts?.alreadyReleased
        ? [`## [${VERSION}] - 2026-11-28`, '', '### Fixed', '', '- Old', '']
        : []),
      '## [0.9.0] - 2026-11-20',
      '',
      '### Added',
      '',
      '- Initial release',
      '',
      ...(withLink
        ? [
            '[Unreleased]: https://github.com/zaherg/mcp-gateway/compare/0.9.0...HEAD',
            '[0.9.0]: https://github.com/zaherg/mcp-gateway/releases/tag/0.9.0',
          ]
        : ['[0.9.0]: https://github.com/zaherg/mcp-gateway/releases/tag/0.9.0']),
      '',
    ].join('\n');
  };

  test('rejects invalid CLI flags without modifying CHANGELOG.md', async () => {
    const res = await runCli('scripts/changelog.ts', ['--bogus-flag']);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('bogus-flag');
  });

  test('validates --tag semver, package.json match, duplicate version, empty body, missing heading, and missing link', async () => {
    const scratch = await makeTempDir('cli-changelog-tag-');
    const preload = await createPreloadShim(scratch);
    const fakeRoot = join(scratch, 'repo');
    await mkdir(fakeRoot, { recursive: true });
    const changelogFile = join(fakeRoot, 'CHANGELOG.md');

    const runTag = (tag: string) =>
      runCli('scripts/changelog.ts', ['--tag', tag], {
        preload,
        env: { TEST_PROJECT_ROOT: fakeRoot },
      });

    await writeFile(changelogFile, sampleChangelog());

    const badSemver = await runTag('v1.0.0');
    expect(badSemver.exitCode).toBe(1);
    expect(badSemver.stderr).toContain('The tag must be a version, such as 0.8.0.');

    const mismatch = await runTag('9.9.9');
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.stderr).toContain(
      `CHANGELOG.md takes the version from package.json, which is ${VERSION}.`,
    );

    await writeFile(changelogFile, sampleChangelog({ alreadyReleased: true }));
    const duplicate = await runTag(VERSION);
    expect(duplicate.exitCode).toBe(1);
    expect(duplicate.stderr).toContain(`CHANGELOG.md already has a section for ${VERSION}.`);

    await writeFile(changelogFile, sampleChangelog({ unreleasedBody: 'Changes after `0.9.0`.' }));
    const emptyBody = await runTag(VERSION);
    expect(emptyBody.exitCode).toBe(1);
    expect(emptyBody.stderr).toContain('The Unreleased section has no entries to release.');

    await writeFile(changelogFile, sampleChangelog({ withUnreleased: false }));
    const missingSection = await runTag(VERSION);
    expect(missingSection.exitCode).toBe(1);
    expect(missingSection.stderr).toContain('CHANGELOG.md has no ## [Unreleased] section.');

    await writeFile(changelogFile, sampleChangelog({ withLink: false }));
    const missingLink = await runTag(VERSION);
    expect(missingLink.exitCode).toBe(1);
    expect(missingLink.stderr).toContain('CHANGELOG.md has no [Unreleased] link.');

    // Happy-path --tag stamping in isolated temp repo
    await writeFile(changelogFile, sampleChangelog());
    const stamped = await runTag(VERSION);
    expect(stamped.exitCode).toBe(0);
    expect(stamped.stdout).toContain(`Updated CHANGELOG.md for ${VERSION}.`);

    const updated = await readFile(changelogFile, 'utf8');
    expect(updated).toContain(`## [Unreleased]\n\nChanges after \`${VERSION}\`.`);
    expect(updated).toMatch(
      new RegExp(`## \\[${VERSION.replaceAll('.', '\\.')}\\] - \\d{4}-\\d{2}-\\d{2}`),
    );
    expect(updated).toContain('- Added a test feature');
    expect(updated).toContain(
      `[Unreleased]: ${packageInfo.repository.url}/compare/${VERSION}...HEAD`,
    );
    expect(updated).toContain(
      `[${VERSION}]: ${packageInfo.repository.url}/compare/0.9.0...${VERSION}`,
    );
  });

  test('refresh mode handles missing git-cliff, non-zero exit, empty commits, valid update, and already-current no-op', async () => {
    const scratch = await makeTempDir('cli-changelog-refresh-');
    const preload = await createPreloadShim(scratch);
    const fakeRoot = join(scratch, 'repo');
    const binDir = join(scratch, 'bin');
    await mkdir(fakeRoot, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const changelogFile = join(fakeRoot, 'CHANGELOG.md');
    await writeFile(changelogFile, sampleChangelog());

    // ENOENT: git-cliff absent from PATH
    const noCliff = await runCli('scripts/changelog.ts', [], {
      preload,
      env: { TEST_PROJECT_ROOT: fakeRoot, PATH: binDir },
    });
    expect(noCliff.exitCode).toBe(1);
    expect(noCliff.stderr).toContain('git-cliff is not installed.');

    // Non-zero exit
    const fakeCliff = join(binDir, 'git-cliff');
    await writeExecutable(fakeCliff, '#!/bin/sh\necho "cliff syntax error" >&2\nexit 2\n');
    const badCliff = await runCli('scripts/changelog.ts', [], {
      preload,
      env: { TEST_PROJECT_ROOT: fakeRoot, PATH: `${binDir}:/usr/bin:/bin` },
    });
    expect(badCliff.exitCode).toBe(1);
    expect(badCliff.stderr).toContain('git-cliff failed: cliff syntax error');

    // Empty commits (no ## [ heading)
    await writeExecutable(fakeCliff, '#!/bin/sh\necho "No changes"\nexit 0\n');
    const emptyCommits = await runCli('scripts/changelog.ts', [], {
      preload,
      env: { TEST_PROJECT_ROOT: fakeRoot, PATH: `${binDir}:/usr/bin:/bin` },
    });
    expect(emptyCommits.exitCode).toBe(1);
    expect(emptyCommits.stderr).toContain('No changelog-worthy commits since the last tag.');

    // Valid update
    await writeExecutable(
      fakeCliff,
      '#!/bin/sh\nprintf "## [Unreleased]\\n\\n### Fixed\\n\\n- Fresh fix   \\n"\n',
    );
    const updated = await runCli('scripts/changelog.ts', [], {
      preload,
      env: { TEST_PROJECT_ROOT: fakeRoot, PATH: `${binDir}:/usr/bin:/bin` },
    });
    expect(updated.exitCode).toBe(0);
    expect(updated.stdout).toContain('Updated CHANGELOG.md.');
    const contentAfter = await readFile(changelogFile, 'utf8');
    expect(contentAfter).toContain('- Fresh fix\n');
    expect(contentAfter).not.toContain('- Fresh fix   ');

    // Already-current no-op on second run
    const noop = await runCli('scripts/changelog.ts', [], {
      preload,
      env: { TEST_PROJECT_ROOT: fakeRoot, PATH: `${binDir}:/usr/bin:/bin` },
    });
    expect(noop.exitCode).toBe(0);
    expect(noop.stdout).toContain('CHANGELOG.md is already current.');
  });
});

describe('CLI script: scripts/build.ts', () => {
  const setupFakeBuildEnv = async () => {
    const scratch = await makeTempDir('cli-build-');
    const preload = await createPreloadShim(scratch);
    const fakeRoot = join(scratch, 'repo');
    const binDir = join(scratch, 'bin');
    const fakeCli = join(scratch, 'electrobun.cjs');
    await mkdir(fakeRoot, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(fakeCli, '// dummy electrobun cli');
    await writeFile(
      join(fakeRoot, 'package.json'),
      JSON.stringify({ name: 'fake-build-root', scripts: { 'ui:build': 'true' } }),
    );

    await writeExecutable(
      join(binDir, 'node'),
      `#!/bin/sh
if [ "$2" = "prepare" ]; then
  exit 0
fi
echo "Signing hash AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA with \${ELECTROBUN_DEVELOPER_ID} and \${ELECTROBUN_APPLEIDPASS} for \${ELECTROBUN_APPLEID}"
exit \${FAKE_ELECTROBUN_EXIT:-0}
`,
    );

    await writeExecutable(
      join(binDir, 'xcrun'),
      `#!/bin/sh
if [ "$1" = "swiftc" ]; then
  out=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
    shift
  done
  if [ -n "$out" ]; then
    printf '#!/bin/sh\\nexit 0\\n' > "$out"
    chmod +x "$out"
  fi
fi
exit 0
`,
    );

    const securityPath = join(binDir, 'security');
    await writeExecutable(securityPath, '#!/bin/sh\nexit 0\n');

    await mkdir(join(fakeRoot, '.hutch'), { recursive: true });
    await writeFile(
      join(fakeRoot, '.hutch/dependencies.lock'),
      await readFile(join(PROJECT_ROOT, '.hutch/dependencies.lock'), 'utf8'),
    );

    return { scratch, preload, fakeRoot, binDir, fakeCli, securityPath };
  };

  test('rejects invalid build targets immediately', async () => {
    const res = await runCli('scripts/build.ts', ['invalid-target']);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('Choose stable, stable-test, dev, or dev-build.');
  });

  test('enforces non-empty release outputs, Apple secret env vars, and security find-identity checks', async () => {
    const { preload, fakeRoot, binDir, fakeCli, securityPath } = await setupFakeBuildEnv();
    const baseEnv = {
      TEST_PROJECT_ROOT: fakeRoot,
      TEST_ELECTROBUN_CLI: fakeCli,
      TEST_BIN_SHIM_DIR: binDir,
      PATH: `${binDir}:/usr/bin:/bin`,
      MCP_GATEWAY_BUILD_ROOT: 'build/v-test-custom',
      MCP_GATEWAY_ARTIFACTS_DIR: 'artifacts/v-test-custom',
    };

    // Non-empty release output guard
    await mkdir(join(fakeRoot, 'artifacts/v-test-custom'), { recursive: true });
    await writeFile(join(fakeRoot, 'artifacts/v-test-custom/stale.dmg'), 'stale');
    const nonEmpty = await runCli('scripts/build.ts', ['stable'], { preload, env: baseEnv });
    expect(nonEmpty.exitCode).not.toBe(0);
    expect(nonEmpty.stderr).toContain('Release output directory is not empty');
    await rm(join(fakeRoot, 'artifacts/v-test-custom/stale.dmg'));

    // Missing Apple secret in stable mode
    const missingApple = await runCli('scripts/build.ts', ['stable'], {
      preload,
      env: {
        ...baseEnv,
        APPLE_ID: undefined,
        APPLE_TEAM_ID: undefined,
        APPLE_APP_PASSWORD: undefined,
      },
    });
    expect(missingApple.exitCode).not.toBe(0);
    expect(missingApple.stderr).toContain('Missing APPLE_ID.');

    const appleSecrets = {
      APPLE_ID: 'ci-signer@example.test',
      APPLE_TEAM_ID: 'TEAM987654',
      APPLE_APP_PASSWORD: 'secret-apple-password-xyz',
    };

    // security find-identity exit failure
    await writeExecutable(securityPath, '#!/bin/sh\necho "keychain locked" >&2\nexit 1\n');
    const secFail = await runCli('scripts/build.ts', ['stable'], {
      preload,
      env: { ...baseEnv, ...appleSecrets },
    });
    expect(secFail.exitCode).not.toBe(0);
    expect(secFail.stderr).toContain('Signing identity inspection failed.');

    // security find-identity 0 matches
    await writeExecutable(securityPath, '#!/bin/sh\necho "0 valid identities found"\nexit 0\n');
    const secZero = await runCli('scripts/build.ts', ['stable'], {
      preload,
      env: { ...baseEnv, ...appleSecrets },
    });
    expect(secZero.exitCode).not.toBe(0);
    expect(secZero.stderr).toContain('Exactly one Developer ID Application identity is required.');

    // security find-identity >1 matches
    await writeExecutable(
      securityPath,
      `#!/bin/sh
echo '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: One Corp (TEAM111111)"'
echo '  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Developer ID Application: Two Corp (TEAM222222)"'
exit 0
`,
    );
    const secMany = await runCli('scripts/build.ts', ['stable'], {
      preload,
      env: { ...baseEnv, ...appleSecrets },
    });
    expect(secMany.exitCode).not.toBe(0);
    expect(secMany.stderr).toContain('Exactly one Developer ID Application identity is required.');

    // Exactly 1 match -> runs signed build and writes redacted .cache/build-stable.log (0o600)
    await writeExecutable(
      securityPath,
      `#!/bin/sh
echo '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Test Corp (TEAM987654)"'
exit 0
`,
    );
    const secOk = await runCli('scripts/build.ts', ['stable'], {
      preload,
      env: { ...baseEnv, ...appleSecrets },
    });
    expect(secOk.exitCode).toBe(0);
    const logPath = join(fakeRoot, '.cache/build-stable.log');
    const logStat = await stat(logPath);
    expect(logStat.mode & 0o777).toBe(0o600);
    const logText = await readFile(logPath, 'utf8');
    expect(logText).not.toContain('secret-apple-password-xyz');
    expect(logText).not.toContain('ci-signer@example.test');
    expect(logText).not.toContain('TEAM987654');
    expect(logText).not.toContain('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    expect(logText).toContain('[redacted]');
  }, 15_000);
});

describe('CLI script: scripts/publish-release.ts', () => {
  test('refuses MCP_GATEWAY_TEST_FEED and enforces preflight git/changelog/gh checks without touching real git or GitHub', async () => {
    const scratch = await makeTempDir('cli-publish-release-');
    const preload = await createPreloadShim(scratch);
    const fakeRoot = join(scratch, 'repo');
    const binDir = join(scratch, 'bin');
    await mkdir(fakeRoot, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(
      join(fakeRoot, 'CHANGELOG.md'),
      `# Changelog\n\n## [${VERSION}] - 2026-11-28\n\n- Release notes\n`,
    );

    const gitPath = join(binDir, 'git');
    const ghPath = join(binDir, 'gh');
    const writeGit = (script: string) => writeExecutable(gitPath, `#!/bin/sh\n${script}\n`);
    const writeGh = (script: string) => writeExecutable(ghPath, `#!/bin/sh\n${script}\n`);

    const envBase = {
      TEST_PROJECT_ROOT: fakeRoot,
      PATH: `${binDir}:/usr/bin:/bin`,
      MCP_GATEWAY_TEST_FEED: undefined,
    };

    // Refuses MCP_GATEWAY_TEST_FEED
    await writeGit('exit 0');
    await writeGh('exit 0');
    const withTestFeed = await runCli('scripts/publish-release.ts', [], {
      preload,
      env: { ...envBase, MCP_GATEWAY_TEST_FEED: 'http://127.0.0.1:9999/feed' },
    });
    expect(withTestFeed.exitCode).toBe(1);
    expect(withTestFeed.stderr).toContain(
      'Unset MCP_GATEWAY_TEST_FEED; a production release always uses the GitHub feed.',
    );

    // Dirty working tree
    await writeGit('if [ "$1" = "status" ]; then echo " M src/index.ts"; exit 0; fi\nexit 0');
    const dirty = await runCli('scripts/publish-release.ts', [], { preload, env: envBase });
    expect(dirty.exitCode).toBe(1);
    expect(dirty.stderr).toContain('Commit the working tree first');

    // Unpushed HEAD
    await writeGit(`
if [ "$1" = "status" ]; then exit 0; fi
if [ "$1" = "branch" ]; then exit 0; fi
exit 0
`);
    const unpushed = await runCli('scripts/publish-release.ts', [], { preload, env: envBase });
    expect(unpushed.exitCode).toBe(1);
    expect(unpushed.stderr).toContain('Push HEAD to a remote branch first');

    // Missing changelog section for VERSION
    await writeFile(join(fakeRoot, 'CHANGELOG.md'), '# Changelog\n\n## [0.1.0] - 2025-01-01\n');
    await writeGit(`
if [ "$1" = "status" ]; then exit 0; fi
if [ "$1" = "branch" ]; then echo "  origin/main"; exit 0; fi
exit 0
`);
    const missingNotes = await runCli('scripts/publish-release.ts', [], { preload, env: envBase });
    expect(missingNotes.exitCode).toBe(1);
    expect(missingNotes.stderr).toContain(`CHANGELOG.md has no dated section for ${VERSION}.`);

    // Restore valid CHANGELOG.md -> test existing local tag, remote tag, and existing gh release
    await writeFile(
      join(fakeRoot, 'CHANGELOG.md'),
      `# Changelog\n\n## [${VERSION}] - 2026-11-28\n\n- Release notes\n`,
    );

    // Local tag exists
    await writeGit(`
if [ "$1" = "status" ]; then exit 0; fi
if [ "$1" = "branch" ]; then echo "  origin/main"; exit 0; fi
if [ "$1" = "rev-parse" ]; then echo "abc123"; exit 0; fi
exit 0
`);
    const localTag = await runCli('scripts/publish-release.ts', [], { preload, env: envBase });
    expect(localTag.exitCode).toBe(1);
    expect(localTag.stderr).toContain(`Tag ${VERSION} already exists.`);

    // Remote tag exists
    await writeGit(`
if [ "$1" = "status" ]; then exit 0; fi
if [ "$1" = "branch" ]; then echo "  origin/main"; exit 0; fi
if [ "$1" = "rev-parse" ]; then exit 1; fi
if [ "$1" = "remote" ]; then echo "origin"; exit 0; fi
if [ "$1" = "ls-remote" ]; then echo "deadbeef refs/tags/${VERSION}"; exit 0; fi
exit 0
`);
    const remoteTag = await runCli('scripts/publish-release.ts', [], { preload, env: envBase });
    expect(remoteTag.exitCode).toBe(1);
    expect(remoteTag.stderr).toContain(`Tag ${VERSION} already exists on origin.`);

    // Release already exists on GitHub
    await writeGit(`
if [ "$1" = "status" ]; then exit 0; fi
if [ "$1" = "branch" ]; then echo "  origin/main"; exit 0; fi
if [ "$1" = "rev-parse" ]; then exit 1; fi
if [ "$1" = "remote" ]; then echo "origin"; exit 0; fi
if [ "$1" = "ls-remote" ]; then exit 0; fi
exit 0
`);
    await writeGh('exit 0');
    const existingRelease = await runCli('scripts/publish-release.ts', [], {
      preload,
      env: envBase,
    });
    expect(existingRelease.exitCode).toBe(1);
    expect(existingRelease.stderr).toContain(`Release ${VERSION} already exists.`);
  });
});

describe('CLI script: scripts/publish-test-feed.ts', () => {
  const generateLoopbackTlsCert = async (dir: string) => {
    const keyPath = join(dir, 'key.pem');
    const certPath = join(dir, 'cert.pem');
    const gen = Bun.spawn(
      [
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const [stderr, exitCode] = await Promise.all([new Response(gen.stderr).text(), gen.exited]);
    if (exitCode !== 0) throw new Error(`openssl cert generation failed: ${stderr}`);
    return { keyPath, certPath };
  };

  test('validates CLI args, artifact dir, remote name, S3 path, rclone remote type, and endpoint origin', async () => {
    const scratch = await realpath(await makeTempDir('cli-pub-test-err-'));
    const artifactsDir = join(scratch, 'artifacts');
    const linkDir = join(scratch, 'artifacts-link');
    const binDir = join(scratch, 'bin');
    await mkdir(artifactsDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await symlink(artifactsDir, linkDir);

    // Usage errors
    const noArgs = await runCli('scripts/publish-test-feed.ts', []);
    expect(noArgs.exitCode).toBe(1);
    expect(noArgs.stderr).toContain('Usage: bun scripts/publish-test-feed.ts');

    const cleanupExtra = await runCli('scripts/publish-test-feed.ts', ['--cleanup', artifactsDir]);
    expect(cleanupExtra.exitCode).toBe(1);
    expect(cleanupExtra.stderr).toContain('Usage: bun scripts/publish-test-feed.ts');

    // Non-existent & symlinked artifact dir
    const missingDir = await runCli('scripts/publish-test-feed.ts', [join(scratch, 'absent')]);
    expect(missingDir.exitCode).toBe(1);

    const symlinked = await runCli('scripts/publish-test-feed.ts', [linkDir]);
    expect(symlinked.exitCode).toBe(1);
    expect(symlinked.stderr).toContain(
      'Artifact directory must be a plain, nonsymlinked directory.',
    );

    // Invalid remote name
    const badRemote = await runCli('scripts/publish-test-feed.ts', [artifactsDir], {
      env: { MCP_GATEWAY_TEST_FEED_REMOTE: 'bad:remote' },
    });
    expect(badRemote.exitCode).toBe(1);
    expect(badRemote.stderr).toContain(
      'Set MCP_GATEWAY_TEST_FEED_REMOTE to an existing S3 remote name, without a colon.',
    );

    // Invalid S3 paths (parseS3Path)
    for (const badPath of [undefined, 'bucket-only', 'bucket/../escape', 'bucket/prefix/']) {
      const badS3 = await runCli('scripts/publish-test-feed.ts', [artifactsDir], {
        env: {
          MCP_GATEWAY_TEST_FEED_REMOTE: 'testr2',
          MCP_GATEWAY_TEST_FEED: 'https://127.0.0.1:9443/bucket/prefix',
          MCP_GATEWAY_TEST_FEED_S3_PATH: badPath,
        },
      });
      expect(badS3.exitCode).toBe(1);
      expect(badS3.stderr).toContain('Set MCP_GATEWAY_TEST_FEED_S3_PATH to <bucket>/<prefix>');
    }

    // Fake rclone returning non-S3 remote
    const rclonePath = join(binDir, 'rclone');
    await writeExecutable(
      rclonePath,
      '#!/bin/sh\nif [ "$1" = "listremotes" ]; then echo "testr2: drive"; exit 0; fi\nexit 1\n',
    );
    const nonS3 = await runCli('scripts/publish-test-feed.ts', [artifactsDir], {
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        MCP_GATEWAY_TEST_FEED_REMOTE: 'testr2',
        MCP_GATEWAY_TEST_FEED: 'https://127.0.0.1:9443/bucket/prefix',
        MCP_GATEWAY_TEST_FEED_S3_PATH: 'bucket/prefix',
      },
    });
    expect(nonS3.exitCode).toBe(1);
    expect(nonS3.stderr).toContain('Selected remote does not exist or is not S3.');

    // Fake rclone with non-HTTPS endpoint
    await writeExecutable(
      rclonePath,
      `#!/bin/sh
if [ "$1" = "listremotes" ]; then echo "testr2: s3"; exit 0; fi
if [ "$1" = "config" ]; then echo "endpoint = http://127.0.0.1:9000"; exit 0; fi
exit 1
`,
    );
    const insecureEndpoint = await runCli('scripts/publish-test-feed.ts', [artifactsDir], {
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        MCP_GATEWAY_TEST_FEED_REMOTE: 'testr2',
        MCP_GATEWAY_TEST_FEED: 'https://127.0.0.1:9443/bucket/prefix',
        MCP_GATEWAY_TEST_FEED_S3_PATH: 'bucket/prefix',
      },
    });
    expect(insecureEndpoint.exitCode).toBe(1);
    expect(insecureEndpoint.stderr).toContain(
      'The selected remote needs an HTTPS origin without credentials, query or path.',
    );

    // Feed origin matches endpoint origin, but pathname differs from S3 destination
    await writeExecutable(
      rclonePath,
      `#!/bin/sh
if [ "$1" = "listremotes" ]; then echo "testr2: s3"; exit 0; fi
if [ "$1" = "config" ]; then echo "endpoint = https://127.0.0.1:9443"; exit 0; fi
exit 1
`,
    );
    const mismatchPath = await runCli('scripts/publish-test-feed.ts', [artifactsDir], {
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        MCP_GATEWAY_TEST_FEED_REMOTE: 'testr2',
        MCP_GATEWAY_TEST_FEED: 'https://127.0.0.1:9443/other/prefix',
        MCP_GATEWAY_TEST_FEED_S3_PATH: 'bucket/prefix',
      },
    });
    expect(mismatchPath.exitCode).toBe(1);
    expect(mismatchPath.stderr).toContain(
      'MCP_GATEWAY_TEST_FEED does not match the publish location MCP_GATEWAY_TEST_FEED_S3_PATH.',
    );
  });

  test('publishes archive-first with cache-control metadata, verifies HTTPS streaming SHA-256 readback, and cleans up with 404 check', async () => {
    const scratch = await realpath(await makeTempDir('cli-pub-test-happy-'));
    const { keyPath, certPath } = await generateLoopbackTlsCert(scratch);
    const bucketDir = join(scratch, 's3-store');
    const binDir = join(scratch, 'bin');
    const artifactsDir = join(scratch, 'artifacts');
    const bundleStage = join(scratch, 'bundle-stage');
    const rcloneLog = join(scratch, 'rclone.log');
    await mkdir(bucketDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(artifactsDir, { recursive: true });

    const { bundle, updates } = releaseFiles(TEST_IDENTIFIER);
    const s3Path = 'mcp-bucket/test/stable';
    const seenRequests: Array<{ method: string; path: string }> = [];
    let forceStaleReadback = false;

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      async fetch(req) {
        const url = new URL(req.url);
        seenRequests.push({ method: req.method, path: url.pathname });
        if (forceStaleReadback) return new Response('still-cached', { status: 200 });
        const rel = url.pathname.replace(/^\/+/, '');
        const filePath = join(bucketDir, rel);
        const metaPath = `${filePath}.meta.json`;
        try {
          const data = await readFile(filePath);
          const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, string>;
          const headers = new Headers({
            'content-length': String(data.byteLength),
            'content-type': meta['content-type'] ?? 'application/octet-stream',
            ...(meta['cache-control'] ? { 'cache-control': meta['cache-control'] } : {}),
            ...(meta['content-disposition']
              ? { 'content-disposition': meta['content-disposition'] }
              : {}),
          });
          return new Response(req.method === 'HEAD' ? null : data, { status: 200, headers });
        } catch {
          return new Response('Not Found', { status: 404 });
        }
      },
    });

    try {
      const origin = `https://127.0.0.1:${server.port}`;
      const feedUrl = `${origin}/${s3Path}`;
      const hash = 'abc123def0';

      // Build a real .tar.zst archive containing the embedded version.json
      const versionJsonPath = join(bundleStage, bundle, 'Contents/Resources/version.json');
      await mkdir(dirname(versionJsonPath), { recursive: true });
      await writeFile(
        versionJsonPath,
        JSON.stringify({
          identifier: TEST_IDENTIFIER,
          channel: 'stable',
          version: '1.2.3',
          hash,
          baseUrl: feedUrl,
        }),
      );
      const { rawTar } = await createTarZstFromDir(
        bundleStage,
        bundle,
        join(artifactsDir, updates.archive),
      );

      const manifest = {
        schemaVersion: 1,
        identifier: TEST_IDENTIFIER,
        channel: 'stable',
        version: '1.2.3',
        hash,
        platform: 'macos',
        arch: 'arm64',
        artifact: { file: updates.archive },
      };
      const integrity = {
        ...manifest,
        artifact: {
          file: updates.archive,
          tarSha256: sha256Hex(rawTar),
          tarSize: rawTar.byteLength,
        },
      };
      await writeFile(join(artifactsDir, updates.manifest), JSON.stringify(manifest));
      await writeFile(join(artifactsDir, updates.integrity), JSON.stringify(integrity));

      // Fake rclone executable written as plain JS so extensionless bun shebang runs cleanly
      const fakeRclone = join(binDir, 'rclone');
      await writeExecutable(
        fakeRclone,
        `#!${process.execPath}
import { appendFileSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const store = ${JSON.stringify(bucketDir)};
const logFile = ${JSON.stringify(rcloneLog)};
const origin = ${JSON.stringify(origin)};

appendFileSync(logFile, JSON.stringify({ args, hasAppleSecret: Boolean(process.env.APPLE_APP_PASSWORD) }) + '\\n');

if (args[0] === 'listremotes') {
  console.log('localr2: s3');
  process.exit(0);
}
if (args[0] === 'config' && args[1] === 'redacted') {
  console.log('type = s3');
  console.log('endpoint = ' + origin);
  process.exit(0);
}
if (args[0] === 'copyto') {
  const src = args[1];
  const dst = args[2].replace(/^[^:]+:/, '');
  const meta = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--metadata-set' && args[i + 1]) {
      const idx = args[i + 1].indexOf('=');
      if (idx > 0) meta[args[i + 1].slice(0, idx)] = args[i + 1].slice(idx + 1);
    }
  }
  const target = join(store, dst);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(src, target);
  writeFileSync(target + '.meta.json', JSON.stringify(meta));
  process.exit(0);
}
if (args[0] === 'deletefile') {
  const dst = args[1].replace(/^[^:]+:/, '');
  const target = join(store, dst);
  rmSync(target, { force: true });
  rmSync(target + '.meta.json', { force: true });
  process.exit(0);
}
process.exit(1);
`,
      );

      const commonEnv = {
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        SSL_CERT_FILE: certPath,
        MCP_GATEWAY_TEST_FEED_REMOTE: 'localr2',
        MCP_GATEWAY_TEST_FEED: feedUrl,
        MCP_GATEWAY_TEST_FEED_S3_PATH: s3Path,
        APPLE_APP_PASSWORD: 'must-not-reach-rclone',
      };

      const pubRes = await runCli('scripts/publish-test-feed.ts', [artifactsDir], {
        env: commonEnv,
      });
      expect(pubRes.stderr).toBe('');
      expect(pubRes.exitCode).toBe(0);
      expect(pubRes.stdout).toContain(`Published test version 1.2.3 at ${feedUrl}`);

      const rcloneEntries = (await readFile(rcloneLog, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { args: string[]; hasAppleSecret: boolean });

      // Child process env stripping: notarization credentials must never reach rclone
      expect(rcloneEntries.every((entry) => entry.hasAppleSecret === false)).toBe(true);

      // Upload order: archive first, integrity manifest second, legacy manifest last
      const uploads = rcloneEntries
        .filter((entry) => entry.args[0] === 'copyto')
        .map((entry) => entry.args[2]);
      expect(uploads).toEqual([
        `localr2:${s3Path}/${updates.archive}`,
        `localr2:${s3Path}/${updates.integrity}`,
        `localr2:${s3Path}/${updates.manifest}`,
      ]);

      // Verify HEAD + GET readback happened for every uploaded artifact
      for (const name of [updates.archive, updates.integrity, updates.manifest]) {
        expect(
          seenRequests.some((r) => r.method === 'HEAD' && r.path === `/${s3Path}/${name}`),
        ).toBe(true);
        expect(
          seenRequests.some((r) => r.method === 'GET' && r.path === `/${s3Path}/${name}`),
        ).toBe(true);
      }

      // Cleanup deletes all 3 files and confirms 404 readback
      const cleanRes = await runCli('scripts/publish-test-feed.ts', ['--cleanup'], {
        env: commonEnv,
      });
      expect(cleanRes.stderr).toBe('');
      expect(cleanRes.exitCode).toBe(0);
      expect(cleanRes.stdout).toContain(`Removed the updater files under ${feedUrl}`);

      // Cleanup fails if object remains anonymously readable (HTTP 200 instead of 404)
      forceStaleReadback = true;
      const staleClean = await runCli('scripts/publish-test-feed.ts', ['--cleanup'], {
        env: commonEnv,
      });
      expect(staleClean.exitCode).toBe(1);
      expect(staleClean.stderr).toContain('is still readable anonymously (HTTP 200).');
    } finally {
      server.stop(true);
    }
  }, 15_000);
});

describe('CLI script: scripts/verify-release.ts', () => {
  test('enforces SIGN_VERIFY_SKIP refusal and CLI flag/feed validation', async () => {
    const skipRes = await runCli('scripts/verify-release.ts', [], {
      env: { SIGN_VERIFY_SKIP: '1' },
    });
    expect(skipRes.exitCode).not.toBe(0);
    expect(skipRes.stderr).toContain('SIGN_VERIFY_SKIP is forbidden during release verification.');

    const tooManyArgs = await runCli('scripts/verify-release.ts', ['a.app', 'b.app']);
    expect(tooManyArgs.exitCode).not.toBe(0);
    expect(tooManyArgs.stderr).toContain('Expected at most one wrapper path.');

    const badId = await runCli('scripts/verify-release.ts', ['--identifier', 'com.example.bogus']);
    expect(badId.exitCode).not.toBe(0);
    expect(badId.stderr).toContain('Unsupported release identifier.');

    const testNoFeed = await runCli('scripts/verify-release.ts', ['--identifier', TEST_IDENTIFIER]);
    expect(testNoFeed.exitCode).not.toBe(0);
    expect(testNoFeed.stderr).toContain('Test verification requires an explicit --feed.');

    const prodBadFeed = await runCli('scripts/verify-release.ts', [
      '--feed',
      'https://other.example.com/releases',
    ]);
    expect(prodBadFeed.exitCode).not.toBe(0);
    expect(prodBadFeed.stderr).toContain('Production releases require the fixed GitHub feed.');
  });

  test('runs full verification flow with stubbed macOS tools and catches credential leaks split across stream chunk boundaries', async () => {
    const scratch = await makeTempDir('cli-verify-release-');
    const preload = await createPreloadShim(scratch);
    const fakeRoot = join(scratch, 'repo');
    const binDir = join(scratch, 'bin');
    const artifactsDir = join(fakeRoot, `artifacts/v${VERSION}`);
    const buildRoot = join(fakeRoot, `build/v${VERSION}`);
    const wrapperDir = join(buildRoot, 'stable-macos-arm64');
    const { bundle, dmg: dmgFile, updates } = releaseFiles(PRODUCTION_IDENTIFIER);
    const wrapperPath = join(wrapperDir, bundle);
    const mountStatePath = join(scratch, 'dmg-mount-state.json');

    await mkdir(artifactsDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    const hash = 'abc123def0';
    const secretPassword = 'boundary-secret-apple-password-987654321';
    const secretId = 'release-signer@example.test';
    const secretTeam = 'TEAM555666';

    const buildFixtures = async (injectLeak: boolean) => {
      await rm(wrapperPath, { recursive: true, force: true });
      const payloadStage = join(scratch, injectLeak ? 'payload-leak' : 'payload-clean');
      await rm(payloadStage, { recursive: true, force: true });

      // 1. Build signed payload app bundle & compress into .tar.zst
      const payloadApp = join(payloadStage, bundle);
      await mkdir(join(payloadApp, 'Contents/Resources'), { recursive: true });
      await writeFile(join(payloadApp, 'Contents/Info.plist'), '<plist version="1.0"/>');
      await writeFile(
        join(payloadApp, 'Contents/Resources/version.json'),
        JSON.stringify({
          identifier: PRODUCTION_IDENTIFIER,
          channel: 'stable',
          version: VERSION,
          hash,
          baseUrl: PRODUCTION_FEED,
        }),
      );
      if (injectLeak) {
        // Place secret right across the 64 KiB stream chunk boundary (65536 bytes)
        const prefix = Buffer.alloc(65536 - 10, 'A');
        const suffix = Buffer.alloc(1024, 'B');
        await writeFile(
          join(payloadApp, 'Contents/Resources/binary.dat'),
          Buffer.concat([prefix, Buffer.from(secretPassword), suffix]),
        );
      } else {
        await writeFile(join(payloadApp, 'Contents/Resources/binary.dat'), 'clean-runtime-bytes');
      }

      const archivePath = join(artifactsDir, updates.archive);
      const { rawTar, compressed } = await createTarZstFromDir(payloadStage, bundle, archivePath);

      const manifest = {
        schemaVersion: 1,
        identifier: PRODUCTION_IDENTIFIER,
        channel: 'stable',
        version: VERSION,
        hash,
        platform: 'macos',
        arch: 'arm64',
        artifact: { file: updates.archive },
      };
      const integrity = {
        ...manifest,
        artifact: {
          file: updates.archive,
          tarSha256: sha256Hex(rawTar),
          tarSize: rawTar.byteLength,
        },
      };
      await writeFile(join(artifactsDir, updates.manifest), JSON.stringify(manifest));
      await writeFile(join(artifactsDir, updates.integrity), JSON.stringify(integrity));
      await writeFile(join(artifactsDir, dmgFile), 'mock-dmg-image-bytes');

      // 2. Build wrapper bundle containing identical compressed payload
      await mkdir(join(wrapperPath, 'Contents/Resources'), { recursive: true });
      await writeFile(join(wrapperPath, 'Contents/Info.plist'), '<plist version="1.0"/>');
      await writeFile(
        join(wrapperPath, 'Contents/Resources/metadata.json'),
        JSON.stringify({
          identifier: PRODUCTION_IDENTIFIER,
          channel: 'stable',
          hash,
        }),
      );
      await writeFile(join(wrapperPath, `Contents/Resources/${hash}.tar.zst`), compressed);
    };

    // Fake macOS signing/notarization/DMG stubs (matches real codesign: --verbose=4 writes to stderr, --entitlements XML to stdout)
    await writeExecutable(
      join(binDir, 'codesign'),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--entitlements" ]; then
    if [ -n "$FAKE_BAD_ENTITLEMENT" ]; then
      printf '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>%s</key><true/></dict></plist>\\n' "$FAKE_BAD_ENTITLEMENT"
      exit 0
    fi
    printf '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/><key>com.apple.security.cs.disable-library-validation</key><false/></dict></plist>\\n'
    exit 0
  fi
done
echo "CodeDirectory v=20500 flags=0x10000(runtime)" >&2
echo "Authority=Developer ID Application: Test Signer (${secretTeam})" >&2
echo "TeamIdentifier=${secretTeam}" >&2
echo "valid on disk" >&2
exit 0
`,
    );

    const notaryArgLog = join(scratch, 'notary-args.log');
    await writeExecutable(
      join(binDir, 'xcrun'),
      `#!/bin/sh
if [ "$1" = "notarytool" ]; then
  printf '%s\\n' "$*" >> ${JSON.stringify(notaryArgLog)}
  printf '{"history":[{"id":"sub-1","name":"MCPGateway.dmg","status":"Accepted","createdDate":"2026-11-28T00:00:00Z"}]}\\n'
  exit 0
fi
echo "The validate action worked!"
exit 0
`,
    );

    await writeExecutable(join(binDir, 'spctl'), '#!/bin/sh\necho "accepted"\nexit 0\n');

    await writeExecutable(
      join(binDir, 'plutil'),
      `#!${process.execPath}
import { existsSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(mountStatePath)};
if (args[0] === '-extract' && args[1] === 'CFBundleVersion') {
  console.log(${JSON.stringify(VERSION)});
  process.exit(0);
}
if (args[0] === '-convert' && args[1] === 'json') {
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { mounted: false };
  const images = state.mounted
    ? [{ 'image-path': state.image, 'system-entities': [{ 'mount-point': state.mount }] }]
    : [];
  console.log(JSON.stringify({ images }));
  process.exit(0);
}
process.exit(1);
`,
    );

    await writeExecutable(
      join(binDir, 'hdiutil'),
      `#!${process.execPath}
import { cpSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(mountStatePath)};
const wrapperSrc = ${JSON.stringify(wrapperPath)};
const bundleName = ${JSON.stringify(bundle)};
if (args[0] === 'attach') {
  const mount = args[4];
  const image = args[5];
  cpSync(wrapperSrc, join(mount, bundleName), { recursive: true });
  writeFileSync(statePath, JSON.stringify({ mounted: true, mount, image }));
  process.exit(0);
}
if (args[0] === 'info') {
  console.log('<plist version="1.0"><dict/></plist>');
  process.exit(0);
}
if (args[0] === 'detach') {
  const mount = args[1] === '-force' ? args[2] : args[1];
  rmSync(join(mount, bundleName), { recursive: true, force: true });
  writeFileSync(statePath, JSON.stringify({ mounted: false }));
  process.exit(0);
}
process.exit(1);
`,
    );

    const verificationFile = join(scratch, 'release-verification.json');
    const baseEnv = {
      TEST_PROJECT_ROOT: fakeRoot,
      TEST_BIN_SHIM_DIR: binDir,
      MCP_GATEWAY_VERIFICATION_OUTPUT: verificationFile,
      APPLE_ID: secretId,
      APPLE_TEAM_ID: secretTeam,
      APPLE_APP_PASSWORD: secretPassword,
    };

    // 1. Clean release verification without APPLE_KEYCHAIN_PROFILE passes, writes redacted 0o600 evidence JSON, and never passes APPLE_APP_PASSWORD on argv
    await buildFixtures(false);
    const cleanRes = await runCli('scripts/verify-release.ts', [], { preload, env: baseEnv });
    expect(cleanRes.exitCode).toBe(0);
    expect(cleanRes.stdout).toContain('Verified app, DMG and signed payload signatures');
    expect(cleanRes.stdout).toContain('Notarization history skipped: Set APPLE_KEYCHAIN_PROFILE');

    const cleanStat = await stat(verificationFile);
    expect(cleanStat.mode & 0o777).toBe(0o600);
    const cleanRaw = await readFile(verificationFile, 'utf8');
    expect(cleanRaw).not.toContain(secretId);
    expect(cleanRaw).not.toContain(secretTeam);
    expect(cleanRaw).not.toContain(secretPassword);
    expect(cleanRaw).toContain('Authority=Developer ID Application [redacted]');
    expect(cleanRaw).toContain('TeamIdentifier=[redacted]');

    const cleanEvidence = JSON.parse(cleanRaw) as {
      ok: boolean;
      notarizationAndGatekeeperChecked: boolean;
      dmgApp: { inventoryMatched: boolean; payloadMatched: boolean };
      credentialScan: { performed: boolean; accountPasswordMatches: number; files: number };
      notarization?: Array<{ id: string; name: string; status: string }>;
      notarizationHistorySkipped?: string;
    };
    expect(cleanEvidence.ok).toBe(true);
    expect(cleanEvidence.notarizationAndGatekeeperChecked).toBe(true);
    expect(cleanEvidence.dmgApp.inventoryMatched).toBe(true);
    expect(cleanEvidence.dmgApp.payloadMatched).toBe(true);
    expect(cleanEvidence.credentialScan.performed).toBe(true);
    expect(cleanEvidence.credentialScan.accountPasswordMatches).toBe(0);
    expect(cleanEvidence.credentialScan.files).toBeGreaterThanOrEqual(3);
    expect(cleanEvidence.notarization).toBeUndefined();
    expect(cleanEvidence.notarizationHistorySkipped).toContain('APPLE_KEYCHAIN_PROFILE');

    const notaryLogWithoutProfile = await readFile(notaryArgLog, 'utf8').catch(() => '');
    expect(notaryLogWithoutProfile).not.toContain('--password');
    expect(notaryLogWithoutProfile).not.toContain(secretPassword);
    expect(notaryLogWithoutProfile).toBe('');

    // 1b. With APPLE_KEYCHAIN_PROFILE set, notarytool history runs via --keychain-profile without raw passwords on argv
    const profileRes = await runCli('scripts/verify-release.ts', [], {
      preload,
      env: { ...baseEnv, APPLE_KEYCHAIN_PROFILE: 'notary-test-profile' },
    });
    expect(profileRes.exitCode).toBe(0);
    expect(profileRes.stdout).not.toContain('Notarization history skipped');
    const profileEvidence = JSON.parse(await readFile(verificationFile, 'utf8')) as {
      notarization: Array<{ id: string; name: string; status: string }>;
    };
    expect(profileEvidence.notarization[0]).toMatchObject({
      id: 'sub-1',
      name: 'MCPGateway.dmg',
      status: 'Accepted',
    });
    const notaryLogWithProfile = await readFile(notaryArgLog, 'utf8');
    expect(notaryLogWithProfile).toContain('--keychain-profile notary-test-profile');
    expect(notaryLogWithProfile).not.toContain('--password');
    expect(notaryLogWithProfile).not.toContain(secretPassword);

    // 1c. Leading-dash APPLE_KEYCHAIN_PROFILE is rejected to prevent flag injection
    const badProfileRes = await runCli('scripts/verify-release.ts', [], {
      preload,
      env: { ...baseEnv, APPLE_KEYCHAIN_PROFILE: '--password' },
    });
    expect(badProfileRes.exitCode).toBe(1);
    expect(badProfileRes.stderr).toContain('Invalid APPLE_KEYCHAIN_PROFILE.');

    // 2. Credential leak split across 64 KiB stream boundary is caught and record stays redacted
    await buildFixtures(true);
    const leakRes = await runCli('scripts/verify-release.ts', [], { preload, env: baseEnv });
    expect(leakRes.exitCode).toBe(1);
    expect(leakRes.stderr).toContain('Signing account/password bytes were found in the payload.');
    expect(leakRes.stderr).not.toContain(secretPassword);

    const leakStat = await stat(verificationFile);
    expect(leakStat.mode & 0o777).toBe(0o600);
    const leakRaw = await readFile(verificationFile, 'utf8');
    expect(leakRaw).not.toContain(secretId);
    expect(leakRaw).not.toContain(secretTeam);
    expect(leakRaw).not.toContain(secretPassword);
    const leakEvidence = JSON.parse(leakRaw) as { ok: boolean; error: string };
    expect(leakEvidence.ok).toBe(false);
    expect(leakEvidence.error).toBe('Signing account/password bytes were found in the payload.');

    // 3. Disallowed entitlements (disable-library-validation=true or get-task-allow=true) are rejected
    await buildFixtures(false);
    for (const badEnt of [
      'com.apple.security.cs.disable-library-validation',
      'com.apple.security.get-task-allow',
    ]) {
      const badEntRes = await runCli('scripts/verify-release.ts', [], {
        preload,
        env: { ...baseEnv, FAKE_BAD_ENTITLEMENT: badEnt },
      });
      expect(badEntRes.exitCode).toBe(1);
      expect(badEntRes.stderr).toContain(`Disallowed payload entitlement: ${badEnt}=true.`);
    }
  }, 20_000);
});
