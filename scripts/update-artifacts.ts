import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';

import {
  changelogSection,
  MAX_RELEASE_NOTES_CHARS,
  sanitizeReleaseNotes,
} from '@mcp-gateway/shared/changelog';
import { isRecord } from '@mcp-gateway/shared/config-document';
import { appNameFor } from '@mcp-gateway/shared/identity';
import { STABLE_VERSION_PATTERN } from './build-config';

const HASH_RE = /^[a-z0-9]{1,13}$/;
const MANIFEST_KEYS = 'schemaVersion identifier channel version hash platform arch'.split(
  ' ',
) as readonly (keyof ReturnType<typeof parseManifest>)[];

export const releaseFiles = (identifier: string) => {
  const name = appNameFor(identifier);
  const stem = name.replaceAll(' ', '');
  return {
    bundle: `${name}.app`,
    dmg: `macos-arm64-${stem}.dmg`,
    updates: {
      manifest: 'stable-macos-arm64-update.json',
      integrity: 'stable-macos-arm64-update-v2.json',
      archive: `stable-macos-arm64-${stem}.app.tar.zst`,
    },
  };
};

export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const APPLE_SECRET_ENV_NAMES = ['APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_APP_PASSWORD'] as const;

export const watchCancelSignals = (
  reason: string,
  onCancel?: (signal: 'SIGINT' | 'SIGTERM') => void,
) => {
  const controller = new AbortController();
  const listeners = (['SIGINT', 'SIGTERM'] as const).map((signal) => {
    const fn = () => {
      if (controller.signal.aborted) return;
      onCancel?.(signal);
      process.exitCode = signal === 'SIGTERM' ? 143 : 130;
      controller.abort(new Error(reason));
    };
    process.on(signal, fn);
    return [signal, fn] as const;
  });
  return {
    signal: controller.signal,
    dispose: () => {
      for (const [signal, fn] of listeners) process.removeListener(signal, fn);
    },
  };
};

export const redactSecrets = (text: string, extra: ReadonlyArray<string | undefined> = []) => {
  let output = text;
  for (const s of [...APPLE_SECRET_ENV_NAMES.map((n) => process.env[n]), ...extra])
    if (s) output = output.split(s).join('[redacted]');
  return output
    .replace(
      /^(Authority|origin)=Developer ID Application:.*$/gm,
      '$1=Developer ID Application [redacted]',
    )
    .replace(/^TeamIdentifier=.*$/gm, 'TeamIdentifier=[redacted]');
};

export const redactedUrl = (raw: string) => {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return redactSecrets(raw);
  }
};

export const parseJsonObject = (text: string, label: string) => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label} contains invalid JSON.`);
  }
  if (!isRecord(value)) throw new Error(`${label} must be an object.`);
  return value;
};

export const assertPlainFile = async (path: string, maxBytes: number, errorMessage: string) => {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > maxBytes)
    throw new Error(errorMessage);
  return info;
};

export const verifyEmbeddedMetadata = (
  text: string,
  exp: { identifier: string; channel?: string; version?: string; hash?: string; baseUrl?: string },
) => {
  const m = parseJsonObject(text, 'Embedded metadata');
  if (
    m.identifier !== exp.identifier ||
    m.channel !== (exp.channel ?? 'stable') ||
    typeof m.hash !== 'string' ||
    !HASH_RE.test(m.hash) ||
    (exp.hash !== undefined && m.hash !== exp.hash) ||
    (exp.version !== undefined && m.version !== exp.version) ||
    (exp.baseUrl !== undefined && m.baseUrl !== exp.baseUrl)
  )
    throw new Error('Embedded metadata does not match the expected release identity or manifest.');
};

const parseManifest = (text: string, identifier: string, version?: string) => {
  const { updates } = releaseFiles(identifier);
  const m = parseJsonObject(text, 'Update manifest');
  if (!isRecord(m.artifact)) throw new Error('Update manifest artifact must be an object.');
  const { artifact } = m;
  if (
    m.schemaVersion !== 1 ||
    m.identifier !== identifier ||
    m.channel !== 'stable' ||
    typeof m.version !== 'string' ||
    !STABLE_VERSION_PATTERN.test(m.version) ||
    (version !== undefined && m.version !== version) ||
    typeof m.hash !== 'string' ||
    !HASH_RE.test(m.hash) ||
    m.platform !== 'macos' ||
    m.arch !== 'arm64' ||
    artifact.file !== updates.archive
  )
    throw new Error('Update manifest does not match the app identity, version, or artifact name.');
  if (m.releaseNotes !== undefined) {
    if (
      typeof m.releaseNotes !== 'string' ||
      m.releaseNotes.length === 0 ||
      m.releaseNotes.length > MAX_RELEASE_NOTES_CHARS ||
      sanitizeReleaseNotes(m.releaseNotes) !== m.releaseNotes.trim()
    )
      throw new Error('Update manifest releaseNotes must be bounded plain text.');
  }
  return {
    schemaVersion: 1,
    identifier,
    channel: 'stable',
    version: m.version,
    hash: m.hash,
    platform: 'macos',
    arch: 'arm64',
    artifact: {
      file: updates.archive,
      ...(typeof artifact.tarSha256 === 'string' ? { tarSha256: artifact.tarSha256 } : {}),
      ...(typeof artifact.tarSize === 'number' ? { tarSize: artifact.tarSize } : {}),
    },
    ...(typeof m.releaseNotes === 'string' ? { releaseNotes: m.releaseNotes } : {}),
  };
};

/** Embeds the dated CHANGELOG.md section for `expected.version` into the v2 integrity manifest. */
export const embedReleaseNotesInIntegrityManifest = async (
  directory: string,
  expected: { identifier: string; version: string },
  changelogText: string,
) => {
  const notes = sanitizeReleaseNotes(changelogSection(changelogText, expected.version));
  if (!notes) return null;
  const { updates } = releaseFiles(expected.identifier);
  const integrityPath = join(directory, updates.integrity);
  await assertPlainFile(
    integrityPath,
    MAX_MANIFEST_BYTES,
    'Update integrity manifest is missing, unsafe, or exceeds its size limit.',
  );
  const rawText = await readFile(integrityPath, 'utf8');
  parseManifest(rawText, expected.identifier, expected.version);
  const parsed = parseJsonObject(rawText, 'Update manifest');
  const nextText = `${JSON.stringify({ ...parsed, releaseNotes: notes }, null, 2)}\n`;
  if (Buffer.byteLength(nextText) > MAX_MANIFEST_BYTES)
    throw new Error('Update integrity manifest with releaseNotes exceeds its size limit.');
  await writeFile(integrityPath, nextText, 'utf8');
  return notes;
};

export const hashFile = async (path: string, signal?: AbortSignal) => {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    signal?.throwIfAborted();
    digest.update(chunk);
  }
  return digest.digest('hex');
};

export const readUpdateArtifacts = async (
  directory: string,
  expected: { identifier: string; version?: string },
  signal?: AbortSignal,
) => {
  const { updates } = releaseFiles(expected.identifier);
  for (const file of Object.values(updates))
    await assertPlainFile(
      join(directory, file),
      file === updates.archive ? MAX_ARCHIVE_BYTES : MAX_MANIFEST_BYTES,
      'Update artifact is missing, unsafe, or exceeds its size limit.',
    );
  const readManifest = async (file: string) =>
    parseManifest(
      await readFile(join(directory, file), 'utf8'),
      expected.identifier,
      expected.version,
    );
  const [manifest, integrity] = [
    await readManifest(updates.manifest),
    await readManifest(updates.integrity),
  ];
  for (const key of MANIFEST_KEYS)
    if (integrity[key] !== manifest[key]) throw new Error(`Update manifests disagree on ${key}.`);
  const { tarSha256, tarSize } = integrity.artifact;
  if (
    typeof tarSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(tarSha256) ||
    typeof tarSize !== 'number' ||
    !Number.isSafeInteger(tarSize) ||
    tarSize <= 0 ||
    tarSize > MAX_ARCHIVE_BYTES
  )
    throw new Error('Update integrity manifest has invalid expanded archive metadata.');
  const digest = createHash('sha256');
  let size = 0;
  await pipeline(
    createReadStream(join(directory, updates.archive)),
    createZstdDecompress(),
    async (cs) => {
      for await (const chunk of cs) {
        signal?.throwIfAborted();
        size += chunk.length;
        if (size > MAX_ARCHIVE_BYTES)
          throw new Error('Update archive exceeds the expanded size limit.');
        digest.update(chunk);
      }
    },
  );
  const sha256 = digest.digest('hex');
  if (sha256 !== tarSha256 || size !== tarSize)
    throw new Error('Update archive integrity metadata mismatch.');
  return { manifest, integrity, expanded: { sha256, size } };
};
