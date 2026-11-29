import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { changelogSection } from '@mcp-gateway/shared/changelog';
import packageInfo from '../package.json';
import { PRODUCTION_FEED, PRODUCTION_IDENTIFIER, releaseOutputEnvironment } from './build-config';
import {
  captureCommand,
  PROJECT_ROOT,
  runCheckedCommand,
  runForeground,
  validateBuildHost,
} from './toolchain';
import {
  hashFile,
  MAX_ARCHIVE_BYTES,
  MAX_MANIFEST_BYTES,
  parseJsonObject,
  redactedUrl,
  redactSecrets,
  releaseFiles,
  verifyEmbeddedMetadata,
} from './update-artifacts';

const tag = packageInfo.version;
const artifacts = resolve(
  PROJECT_ROOT,
  releaseOutputEnvironment(tag, process.env).MCP_GATEWAY_ARTIFACTS_DIR,
);
const CHECKSUMS = 'SHA256SUMS';
const { dmg: DMG, updates: UPDATE_FILES } = releaseFiles(PRODUCTION_IDENTIFIER);
// Integrity manifest first, so a feed still serving an older release is named as such.
const RELEASE_ASSETS = [UPDATE_FILES.integrity, UPDATE_FILES.manifest, UPDATE_FILES.archive, DMG];
const PUBLISHED_ASSETS = [...RELEASE_ASSETS, CHECKSUMS];
const git = (...args: string[]) => runCheckedCommand(['git', ...args]);
const gh = (...args: string[]) => runCheckedCommand(['gh', ...args]);
const run = (cmd: string[]) => runForeground(cmd, process.env, 'inherit');

const remoteWithTag = async () => {
  for (const remote of (await git('remote'))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    const listed = await captureCommand(['git', 'ls-remote', '--tags', remote, `refs/tags/${tag}`]);
    const text = `${listed.stdout}${listed.stderr}`.trim();
    if (listed.exitCode !== 0)
      throw new Error(
        `Cannot list tags on ${remote}, so the release would publish blind:\n${text}`,
      );
    if (text) return remote;
  }
  return null;
};

const preflight = async () => {
  validateBuildHost();
  if (process.env.MCP_GATEWAY_TEST_FEED)
    throw new Error(
      'Unset MCP_GATEWAY_TEST_FEED; a production release always uses the GitHub feed.',
    );
  if ((await git('status', '--porcelain')).trim())
    throw new Error(
      'Commit the working tree first; the release is built from the committed files.',
    );
  if (!(await git('branch', '-r', '--contains', 'HEAD')).trim())
    throw new Error('Push HEAD to a remote branch first; the release points at that commit.');
  const notes = changelogSection(await readFile(join(PROJECT_ROOT, 'CHANGELOG.md'), 'utf8'), tag);
  if (notes === null)
    throw new Error(
      `CHANGELOG.md has no dated section for ${tag}. Run: bun run changelog --tag ${tag}`,
    );
  await gh('auth', 'status');
  if (
    (await captureCommand(['git', 'rev-parse', '-q', '--verify', `refs/tags/${tag}`])).exitCode ===
    0
  )
    throw new Error(`Tag ${tag} already exists.`);
  const remote = await remoteWithTag();
  if (remote) throw new Error(`Tag ${tag} already exists on ${remote}.`);
  if ((await captureCommand(['gh', 'release', 'view', tag])).exitCode === 0)
    throw new Error(`Release ${tag} already exists.`);
  return { commit: (await git('rev-parse', 'HEAD')).trim(), notes };
};

const parseRelease = (text: string) => {
  const r = parseJsonObject(text, 'The release description from gh is not JSON.');
  if (
    !Array.isArray(r.assets) ||
    !r.assets.every((a) => typeof (a as { name?: unknown })?.name === 'string') ||
    typeof r.isDraft !== 'boolean' ||
    typeof r.isPrerelease !== 'boolean' ||
    typeof r.tagName !== 'string' ||
    typeof r.url !== 'string'
  )
    throw new Error('The release description from gh is missing fields.');
  return r as {
    assets: { name: string }[];
    isDraft: boolean;
    isPrerelease: boolean;
    tagName: string;
    url: string;
  };
};

const writeChecksums = async () => {
  const localHashes = new Map<string, string>();
  const lines: string[] = [];
  for (const file of RELEASE_ASSETS) {
    const hash = await hashFile(join(artifacts, file));
    localHashes.set(file, hash);
    lines.push(`${hash}  ${file}`);
  }
  const checksumsPath = join(artifacts, CHECKSUMS);
  await writeFile(checksumsPath, `${lines.join('\n')}\n`);
  localHashes.set(CHECKSUMS, await hashFile(checksumsPath));
  return localHashes;
};

const confirmPublished = async (localHashes: ReadonlyMap<string, string>) => {
  const release = parseRelease(
    await gh('release', 'view', tag, '--json', 'assets,isDraft,isPrerelease,tagName,url'),
  );
  if (release.tagName !== tag || release.isDraft || release.isPrerelease)
    throw new Error('The release is not live, or its tag differs from the version.');
  const names = new Set(release.assets.map((asset) => asset.name));
  for (const file of PUBLISHED_ASSETS)
    if (!names.has(file)) throw new Error(`The release is missing ${file}.`);
  await mkdir(join(PROJECT_ROOT, '.cache'), { recursive: true });
  const scratch = await mkdtemp(join(PROJECT_ROOT, '.cache/release-download-'));
  const curl = (...args: string[]) =>
    runCheckedCommand(['curl', '--proto', '=https', '--tlsv1.2', ...args]);
  try {
    for (const file of PUBLISHED_ASSETS) {
      const url = `${PRODUCTION_FEED}/${file}`;
      const answer = (await curl('-s', '-o', '/dev/null', '-w', '%{http_code}', url)).trim();
      if (answer !== '302') throw new Error(`${redactedUrl(url)} answered ${answer}, not 302.`);
      const target = join(scratch, file);
      const maxBytes =
        file === DMG || file === UPDATE_FILES.archive ? MAX_ARCHIVE_BYTES : MAX_MANIFEST_BYTES;
      await curl('--max-filesize', String(maxBytes), '-sSfL', '-o', target, url);
      if (file === UPDATE_FILES.integrity)
        verifyEmbeddedMetadata(await readFile(target, 'utf8'), {
          identifier: PRODUCTION_IDENTIFIER,
          version: tag,
        });
      const want = localHashes.get(file);
      if (!want || (await hashFile(target)) !== want)
        throw new Error(`The downloaded ${file} does not match the built file.`);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  console.log(`\nPublished ${tag}: ${redactedUrl(release.url)}`);
};

let published = false;
try {
  console.log(`\n== Preflight for ${tag}`);
  const { commit, notes } = await preflight();
  console.log('\n== Build, sign and notarize');
  await run([process.execPath, 'scripts/build.ts', 'stable']);
  console.log('\n== Verify signatures, notarization, payload and DMG');
  await run([process.execPath, 'scripts/verify-release.ts']);
  console.log('\n== Write checksums and release notes');
  const localHashes = await writeChecksums();
  const notesPath = join(PROJECT_ROOT, '.cache', `release-notes-${tag}.md`);
  await mkdir(join(PROJECT_ROOT, '.cache'), { recursive: true });
  await writeFile(notesPath, `${notes}\n`);
  if (
    (await git('status', '--porcelain')).trim() ||
    (await git('rev-parse', 'HEAD')).trim() !== commit
  )
    throw new Error(
      'The checkout changed during the build; it no longer matches the release commit.',
    );
  console.log('\n== Publish the GitHub release');
  await run([
    'gh',
    'release',
    'create',
    tag,
    ...PUBLISHED_ASSETS.map((f) => join(artifacts, f)),
    '--target',
    commit,
    '--title',
    tag,
    '--notes-file',
    notesPath,
  ]);
  published = true;
  console.log('\n== Read the release and the update feed back');
  await confirmPublished(localHashes);
} catch (error) {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  console.error(
    published
      ? `\nRelease ${tag} IS published, but its read-back failed; inspect it, do not publish again: ${message}`
      : `\nRelease not published: ${message}`,
  );
  process.exit(1);
}
