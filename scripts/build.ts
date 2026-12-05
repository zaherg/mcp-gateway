import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { createServer } from 'vite';

import packageInfo from '../package.json';
import { assertEmptyReleaseOutputs, buildIdentity, releaseOutputEnvironment } from './build-config';
import {
  buildPlan,
  captureCommand,
  ELECTROBUN_CLI,
  PROJECT_ROOT,
  prepareToolchain,
  runForeground,
  toolchainEnvironment,
} from './toolchain';
import {
  APPLE_SECRET_ENV_NAMES,
  embedReleaseNotesInIntegrityManifest,
  redactSecrets,
} from './update-artifacts';

const plan = buildPlan(process.argv[2]);
const { kind } = plan;
const identity = buildIdentity({ ...toolchainEnvironment, MCP_GATEWAY_BUILD_KIND: kind });
const environment = {
  ...(plan.signed
    ? releaseOutputEnvironment(packageInfo.version, toolchainEnvironment, kind)
    : toolchainEnvironment),
  MCP_GATEWAY_BUILD_KIND: kind,
  // Only the owned Vite server may opt a build into loading a development URL.
  MCP_GATEWAY_DEV_SERVER_URL: undefined,
  CLANG_MODULE_CACHE_PATH: resolve(PROJECT_ROOT, '.cache/clang'),
  SWIFT_MODULECACHE_PATH: resolve(PROJECT_ROOT, '.cache/swift'),
};

if (plan.signed) await assertEmptyReleaseOutputs(PROJECT_ROOT, environment, kind);
await prepareToolchain(environment);
await mkdir(resolve(PROJECT_ROOT, '.cache/native'), { recursive: true });

const FRAMEWORKS = ['Foundation', 'Security', 'ServiceManagement', 'AppKit', 'UserNotifications'];
await runForeground(
  [
    '/usr/bin/xcrun',
    'clang',
    '-dynamiclib',
    '-fobjc-arc',
    '-mmacosx-version-min=13.0',
    ...FRAMEWORKS.flatMap((f) => ['-framework', f]),
    'src/native/macos.m',
    '-o',
    '.cache/native/login.dylib',
  ],
  environment,
);
await runForeground(
  [
    '/usr/bin/xcrun',
    'swiftc',
    '-module-cache-path',
    environment.SWIFT_MODULECACHE_PATH,
    'scripts/icons.swift',
    '-o',
    '.cache/native/icons',
  ],
  environment,
);
await runForeground(
  [resolve(PROJECT_ROOT, '.cache/native/icons'), resolve(PROJECT_ROOT, 'assets')],
  environment,
);
await runForeground([process.execPath, 'run', 'ui:build'], {
  ...environment,
  VITE_APP_NAME: identity.name,
});

const runElectrobun = (extraEnv?: NodeJS.ProcessEnv) =>
  runForeground(['node', ELECTROBUN_CLI, ...plan.arguments], { ...environment, ...extraEnv });

if (plan.signed) {
  if (identity.notarize)
    for (const name of APPLE_SECRET_ENV_NAMES)
      if (!process.env[name]) throw new Error(`Missing ${name}.`);
  const idRes = await captureCommand([
    '/usr/bin/security',
    'find-identity',
    '-v',
    '-p',
    'codesigning',
  ]);
  if (idRes.exitCode !== 0) throw new Error('Signing identity inspection failed.');
  const candidates = [
    ...idRes.stdout.matchAll(/\b([A-Fa-f0-9]{40}) "(Developer ID Application: [^"]+)"/g),
  ];
  if (candidates.length !== 1)
    throw new Error('Exactly one Developer ID Application identity is required.');
  const signingIdentity = candidates[0][2];
  const env = {
    ...environment,
    ELECTROBUN_DEVELOPER_ID: signingIdentity,
    ELECTROBUN_APPLEID: identity.notarize ? process.env.APPLE_ID : undefined,
    ELECTROBUN_APPLEIDPASS: identity.notarize ? process.env.APPLE_APP_PASSWORD : undefined,
    ELECTROBUN_TEAMID: identity.notarize ? process.env.APPLE_TEAM_ID : undefined,
  };
  await assertEmptyReleaseOutputs(PROJECT_ROOT, environment, kind);
  // Buffer before redaction so a credential split across process chunks cannot leak.
  const { stdout, stderr, exitCode } = await captureCommand(
    ['node', ELECTROBUN_CLI, 'build', '--env=stable'],
    { env, timeoutMs: 1_800_000 },
  );
  const log = redactSecrets(`${stdout}\n${stderr}`, [signingIdentity, candidates[0][1]]);
  const logName = kind === 'test' ? '.cache/build-stable-test.log' : '.cache/build-stable.log';
  await writeFile(resolve(PROJECT_ROOT, logName), log, { mode: 0o600 });
  console.log(log);
  if (exitCode !== 0) throw new Error(`Signed release build failed with exit code ${exitCode}.`);
  const changelog = await readFile(resolve(PROJECT_ROOT, 'CHANGELOG.md'), 'utf8').catch(() => '');
  const releaseEnv = releaseOutputEnvironment(packageInfo.version, toolchainEnvironment, kind);
  await embedReleaseNotesInIntegrityManifest(
    resolve(PROJECT_ROOT, releaseEnv.MCP_GATEWAY_ARTIFACTS_DIR),
    { identifier: identity.identifier, version: packageInfo.version },
    changelog,
  );
} else if (plan.mode === 'dev') {
  const server = await createServer({ clearScreen: false });
  try {
    await server.listen();
    server.printUrls();
    // Pre-warm the renderer entry so Vite dep optimization finishes before the window reveals.
    await server.transformRequest('/main.ts').catch(() => undefined);
    await runElectrobun({ MCP_GATEWAY_DEV_SERVER_URL: server.resolvedUrls?.local[0] });
  } finally {
    await server.close();
  }
} else await runElectrobun();
