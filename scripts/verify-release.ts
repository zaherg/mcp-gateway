import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { runCommand } from '@mcp-gateway/core/process';
import packageInfo from '../package.json';
import {
  PRODUCTION_FEED,
  PRODUCTION_IDENTIFIER,
  releaseOutputEnvironment,
  TEST_IDENTIFIER,
  validateFeedUrl,
} from './build-config';
import { withDmgMount } from './release-dmg';
import { compareBundleInventories, inventoryBundle, inventoryDigest } from './release-inventory';
import { captureCommand, PROJECT_ROOT } from './toolchain';
import {
  APPLE_SECRET_ENV_NAMES,
  assertPlainFile,
  hashFile,
  readUpdateArtifacts,
  redactedUrl,
  redactSecrets,
  releaseFiles,
  verifyEmbeddedMetadata,
  watchCancelSignals,
} from './update-artifacts';

if (process.env.SIGN_VERIFY_SKIP)
  throw new Error('SIGN_VERIFY_SKIP is forbidden during release verification.');
const { positionals, values } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: { feed: { type: 'string' }, identifier: { type: 'string' } },
});
if (positionals.length > 1) throw new Error('Expected at most one wrapper path.');
const IDENTIFIER = values.identifier ?? PRODUCTION_IDENTIFIER;
const testBuild = IDENTIFIER === TEST_IDENTIFIER;
if (IDENTIFIER !== PRODUCTION_IDENTIFIER && !testBuild)
  throw new Error('Unsupported release identifier.');
if (testBuild && !values.feed) throw new Error('Test verification requires an explicit --feed.');
const FEED_URL = validateFeedUrl(values.feed ?? PRODUCTION_FEED);
if (!testBuild && FEED_URL !== PRODUCTION_FEED)
  throw new Error('Production releases require the fixed GitHub feed.');

const env = releaseOutputEnvironment(
  packageInfo.version,
  process.env,
  testBuild ? 'test' : 'production',
);
const artifacts = resolve(PROJECT_ROOT, env.MCP_GATEWAY_ARTIFACTS_DIR);
const verificationOutput = resolve(
  process.env.MCP_GATEWAY_VERIFICATION_OUTPUT ?? join(artifacts, 'release-verification.json'),
);
const { bundle, dmg: DMG_FILE, updates: UPDATE_FILES } = releaseFiles(IDENTIFIER);
const wrapper = resolve(
  positionals[0] ?? join(PROJECT_ROOT, env.MCP_GATEWAY_BUILD_ROOT, 'stable-macos-arm64', bundle),
);
const dmg = join(artifacts, DMG_FILE);
const archive = join(artifacts, UPDATE_FILES.archive);
const checks: Array<{ name: string; exitCode: number; output: string }> = [];
const evidence: Record<string, unknown> = {
  version: packageInfo.version,
  architecture: 'arm64',
  feed: redactedUrl(FEED_URL),
  identifier: IDENTIFIER,
  buildKind: testBuild ? 'test' : 'production',
  notarizationAndGatekeeperChecked: !testBuild,
  checkedAt: new Date().toISOString(),
  checks,
};
const cancellation = watchCancelSignals('Release verification cancelled.', (signal) => {
  evidence.cancelledBy = signal;
});
process.env.TMPDIR = join(PROJECT_ROOT, '.cache/tmp');

const check = async (name: string, cmd: string, args: string[]) => {
  const { stdout, stderr, exitCode } = await runCommand(cmd, args, 120_000, cancellation.signal);
  checks.push({ name, exitCode, output: redactSecrets(`${stdout}\n${stderr}`).trim() });
  if (exitCode !== 0) throw new Error(`${name} failed; inspect the redacted verification record.`);
  return stdout;
};
const hash = (path: string) => hashFile(path, cancellation.signal);
const verifyArtifact = async (
  label: string,
  path: string,
  gatekeeper?: 'execute' | 'open',
  deep = true,
) => {
  const csArgs = ['--verify', ...(deep ? ['--deep'] : []), '--strict', '--verbose=2', path];
  await check(`${label} signature`, '/usr/bin/codesign', csArgs);
  if (testBuild) return;
  await check(`${label} ticket`, '/usr/bin/xcrun', ['stapler', 'validate', path]);
  if (gatekeeper)
    await check(`${label} Gatekeeper`, '/usr/sbin/spctl', [
      '--assess',
      '--type',
      gatekeeper,
      ...(gatekeeper === 'open' ? ['--context', 'context:primary-signature'] : []),
      '--verbose=4',
      path,
    ]);
};
const verifyBundleVersion = async (label: string, path: string, subject: string) => {
  const ver = (
    await check(`${label} version`, '/usr/bin/plutil', [
      '-extract',
      'CFBundleVersion',
      'raw',
      join(path, 'Contents/Info.plist'),
    ])
  ).trim();
  if (ver !== packageInfo.version)
    throw new Error(`${subject} version does not match package.json.`);
  return ver;
};
const verifyMeta = async (dir: string, file: string, extra: Record<string, string>) =>
  verifyEmbeddedMetadata(await readFile(join(dir, 'Contents/Resources', file), 'utf8'), {
    identifier: IDENTIFIER,
    channel: 'stable',
    ...extra,
  });

try {
  await mkdir(process.env.TMPDIR, { recursive: true });
  await assertPlainFile(dmg, Infinity, `DMG is missing or unsafe: ${dmg}`);
  const { manifest, expanded } = await readUpdateArtifacts(
    artifacts,
    { identifier: IDENTIFIER, version: packageInfo.version },
    cancellation.signal,
  );
  Object.assign(evidence, {
    manifest: {
      file: UPDATE_FILES.manifest,
      version: manifest.version,
      hash: manifest.hash,
      artifact: UPDATE_FILES.archive,
    },
    archive: { file: UPDATE_FILES.archive, sha256: expanded.sha256, size: expanded.size },
    assets: {
      dmg: DMG_FILE,
      manifest: UPDATE_FILES.manifest,
      integrity: UPDATE_FILES.integrity,
      runtimeArchive: UPDATE_FILES.archive,
    },
  });
  await verifyArtifact('wrapper', wrapper, 'execute');
  await verifyBundleVersion('wrapper', wrapper, 'Wrapper');
  await verifyArtifact('DMG', dmg, 'open', false);
  const wrapperInventory = await inventoryBundle(wrapper, cancellation.signal);
  evidence.wrapperInventory = {
    entries: wrapperInventory.length,
    digest: inventoryDigest(wrapperInventory),
  };
  await verifyMeta(wrapper, 'metadata.json', { hash: manifest.hash });
  const payloadEntryPath = `Contents/Resources/${manifest.hash}.tar.zst`;
  const digest = await hash(archive);
  const wrapperPayloadDigest =
    wrapperInventory.find((entry) => entry.path === payloadEntryPath)?.sha256 ??
    (await hash(join(wrapper, payloadEntryPath)));
  if (wrapperPayloadDigest !== digest) throw new Error('Wrapper/update payload mismatch.');
  evidence.payloadArchiveSha256 = digest;
  evidence.dmgSha256 = await hash(dmg);
  await withDmgMount(
    dmg,
    join(PROJECT_ROOT, '.cache'),
    async (dmgMount) => {
      const dmgApps = (await readdir(dmgMount)).filter((name) => name.endsWith('.app'));
      if (dmgApps.length !== 1 || dmgApps[0] !== bundle)
        throw new Error(`DMG must contain ${bundle} as its only application bundle.`);
      const dmgApp = join(dmgMount, bundle);
      await verifyArtifact('DMG app', dmgApp);
      await verifyMeta(dmgApp, 'metadata.json', { hash: manifest.hash });
      const dmgVersion = await verifyBundleVersion('DMG app', dmgApp, 'DMG application');
      const dmgInventory = await inventoryBundle(dmgApp, cancellation.signal);
      if (dmgInventory.find((entry) => entry.path === payloadEntryPath)?.sha256 !== digest)
        throw new Error('DMG application update payload does not match the runtime archive.');
      const dmgRecord: Record<string, unknown> = {
        name: dmgApps[0],
        version: dmgVersion,
        payloadMatched: true,
        inventoryMatched: false,
      };
      evidence.dmgApp = dmgRecord;
      compareBundleInventories(wrapperInventory, dmgInventory, {
        expected: 'verified wrapper',
        actual: 'DMG wrapper',
      });
      Object.assign(dmgRecord, {
        inventoryMatched: true,
        inventoryEntries: dmgInventory.length,
        inventoryDigest: inventoryDigest(dmgInventory),
      });
    },
    {
      signal: cancellation.signal,
      onCleanup: (result) => {
        evidence.dmgDetach = result;
      },
    },
  );
  const destination = await mkdtemp(join(PROJECT_ROOT, '.cache/signed-payload-'));
  await check('extract signed payload', '/usr/bin/tar', ['-xf', archive, '-C', destination]);
  const payload = join(destination, bundle);
  evidence.payloadPath = payload;
  await verifyArtifact('payload', payload, 'execute');
  await verifyBundleVersion('payload', payload, 'Payload');
  await verifyMeta(payload, 'version.json', {
    version: manifest.version,
    hash: manifest.hash,
    baseUrl: FEED_URL,
  });
  await check('payload signing metadata', '/usr/bin/codesign', [
    '--display',
    '--verbose=4',
    payload,
  ]);
  const payloadSigningMeta = checks.at(-1)?.output ?? '';
  if (!/flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/i.test(payloadSigningMeta))
    throw new Error('Payload binary is missing macOS Hardened Runtime flag.');
  const payloadEntitlements = await check('payload entitlements', '/usr/bin/codesign', [
    '--display',
    '--entitlements',
    '-',
    '--xml',
    payload,
  ]);
  if (!payloadEntitlements.includes('<plist'))
    throw new Error('Could not read payload entitlements XML.');
  const allowedEntitlements = new Map<string, 'true' | 'false'>([
    ['com.apple.security.cs.allow-jit', 'true'],
    ['com.apple.security.cs.allow-unsigned-executable-memory', 'true'],
    ['com.apple.security.cs.disable-library-validation', 'false'],
  ]);
  const entitlementMatches = [
    ...payloadEntitlements.matchAll(/<key>([^<]+)<\/key>\s*<(true|false)\s*\/>/g),
  ];
  for (const [, key, value] of entitlementMatches) {
    const allowedValue = key ? allowedEntitlements.get(key) : undefined;
    if (!allowedValue || (allowedValue === 'false' && value !== 'false'))
      throw new Error(`Disallowed payload entitlement: ${key}=${value}.`);
  }
  const allKeys = [...payloadEntitlements.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
  for (const key of allKeys) {
    if (!key || !allowedEntitlements.has(key))
      throw new Error(`Disallowed payload entitlement: ${key}.`);
  }
  const knownSecrets = [process.env.APPLE_ID, process.env.APPLE_APP_PASSWORD]
    .filter((v): v is string => !!v)
    .map((v) => Buffer.from(v));
  const overlap = Math.max(1, ...knownSecrets.map((s) => s.length)) - 1;
  let files = 0;
  const scan = async (path: string) => {
    cancellation.signal.throwIfAborted();
    const info = await lstat(path);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      for (const entry of await readdir(path)) await scan(join(path, entry));
      return;
    }
    if (!info.isFile()) return;
    files++;
    if (knownSecrets.length === 0) return;
    let tail = Buffer.alloc(0);
    for await (const chunk of createReadStream(path)) {
      cancellation.signal.throwIfAborted();
      const bytes = Buffer.concat([tail, Buffer.from(chunk)]);
      if (knownSecrets.some((secret) => bytes.includes(secret)))
        throw new Error('Signing account/password bytes were found in the payload.');
      tail = overlap ? bytes.subarray(Math.max(0, bytes.length - overlap)) : Buffer.alloc(0);
    }
  };
  await scan(payload);
  evidence.credentialScan = {
    files,
    configuredSecretCount: knownSecrets.length,
    performed: knownSecrets.length > 0,
    accountPasswordMatches: 0,
    publicSigningCertificateMetadataExcluded: true,
  };
  let notarizationHistorySkipped: string | undefined;
  if (!testBuild) {
    const required = ['wrapper', 'DMG', 'DMG app', 'payload'].flatMap((s) => [
      `${s} signature`,
      `${s} ticket`,
      ...(s === 'DMG app' ? [] : [`${s} Gatekeeper`]),
    ]);
    for (const name of required)
      if (!checks.some((item) => item.name === name && item.exitCode === 0))
        throw new Error(`Missing required production release check: ${name}.`);
    const keychainProfile = process.env.APPLE_KEYCHAIN_PROFILE?.trim();
    if (
      keychainProfile &&
      (keychainProfile.startsWith('-') ||
        [...keychainProfile].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
    )
      throw new Error('Invalid APPLE_KEYCHAIN_PROFILE.');
    const configuredKeys = APPLE_SECRET_ENV_NAMES.filter((key) => Boolean(process.env[key]));
    if (
      !keychainProfile &&
      configuredKeys.length > 0 &&
      configuredKeys.length < APPLE_SECRET_ENV_NAMES.length
    )
      throw new Error(
        `Incomplete Apple notarization credentials; missing ${APPLE_SECRET_ENV_NAMES.find((k) => !process.env[k])}.`,
      );
    if (keychainProfile) {
      const notary = await captureCommand([
        '/usr/bin/xcrun',
        'notarytool',
        'history',
        '--output-format',
        'json',
        '--keychain-profile',
        keychainProfile,
      ]);
      if (notary.exitCode !== 0)
        throw new Error(
          `Apple notarization history failed: ${redactSecrets(`${notary.stdout}\n${notary.stderr}`).trim()}`,
        );
      const history = JSON.parse(notary.stdout) as { history: Record<string, string>[] };
      evidence.notarization = history.history
        .filter((e) => e.name === 'MCP Gateway.app.zip' || e.name === 'MCPGateway.dmg')
        .slice(0, 3)
        .map(({ id, name, status, createdDate }) => ({ id, name, status, createdDate }));
    } else {
      notarizationHistorySkipped =
        'Set APPLE_KEYCHAIN_PROFILE to query notarytool history without passing passwords on the command line.';
      evidence.notarizationHistorySkipped = notarizationHistorySkipped;
    }
  }
  cancellation.signal.throwIfAborted();
  evidence.ok = true;
  console.log(
    `Verified app, DMG and signed payload signatures${testBuild ? '; test build, notarization and Gatekeeper not checked' : ', tickets and Gatekeeper acceptance'}.\nSigned runtime: ${payload}${notarizationHistorySkipped ? `\nNotarization history skipped: ${notarizationHistorySkipped}` : ''}`,
  );
} catch (error) {
  evidence.ok = false;
  evidence.error = redactSecrets(
    error instanceof Error ? error.message : 'Release verification failed.',
  );
  process.exitCode ||= 1;
  console.error(evidence.error);
} finally {
  await mkdir(dirname(verificationOutput), { recursive: true });
  await writeFile(verificationOutput, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  cancellation.dispose();
}
