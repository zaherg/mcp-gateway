import { dlopen, FFIType } from 'bun:ffi';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';

import { getNodeValue, type JSONPath, type Node } from 'jsonc-parser';
import * as z from 'zod/v4';

import { failure, GatewayError } from '@mcp-gateway/core/errors';
import {
  ipv4Number,
  isLinkLocalIpv4,
  isLocalRange,
  isSharedIpv4,
  parseIpv4Range,
} from '@mcp-gateway/core/ipv4';
import { isBlockedEnvironmentKey } from '@mcp-gateway/core/process';
import { anyNumber, ownRecord } from '@mcp-gateway/core/schema';
import {
  CONFIG_TOO_LARGE,
  type ConfigFormat,
  configFormat,
  configRange,
  hasUnmigratedSecretLiterals,
  isRecord,
  MAX_CONFIG_BYTES,
  parseConfigTree,
  SAFE_NAME,
} from '@mcp-gateway/shared/config-document';
import type {
  ConfigFile,
  GatewayConfig,
  HttpServerConfig,
  KeySlot,
  StdioServerConfig,
} from '@mcp-gateway/shared/types';

const LOCK_EX_NB = 6;
const libSystem = dlopen('libSystem.B.dylib', {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const AMBIGUOUS_CONFIG = 'Both configuration files exist; keep only one and reopen the app.';
const StringMap = ownRecord(z.string());
const sharedServerFields = {
  disabled: z.boolean().exactOptional(),
  legacyProtocol: z.boolean().exactOptional(),
  token: z.string().exactOptional(),
  tokenRef: z.string().exactOptional(),
};
const StdioSchema = z.strictObject({
  command: z.string(),
  args: z.array(z.string()).exactOptional(),
  env: StringMap.exactOptional(),
  cwd: z.string().exactOptional(),
  ...sharedServerFields,
});
const HttpSchema = z.strictObject({
  url: z.string(),
  headers: StringMap.exactOptional(),
  ...sharedServerFields,
});
const ConfigSchema = z.strictObject({
  gateway: z.strictObject({
    host: z.string(),
    port: anyNumber,
    token: z.string().exactOptional(),
    tokenRef: z.string().exactOptional(),
    autoStart: z.boolean().exactOptional(),
    launchAtLogin: z.boolean().exactOptional(),
    keepAwake: z.boolean().exactOptional(),
    allowedPeers: z.array(z.string()).exactOptional(),
  }),
  mcpServers: ownRecord(z.union([StdioSchema, HttpSchema])),
});
const KNOWN_SHAPES = [ConfigSchema, ConfigSchema.shape.gateway, StdioSchema, HttpSchema];

export const BLOCKED_UPSTREAM_HEADER =
  /^(host|connection|content-length|transfer-encoding|upgrade|proxy-.*|mcp-session-id)$/i;
export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function invalid(message = 'Configuration does not match the supported schema.'): never {
  throw failure('InvalidConfig', message);
}

/** Whether a URL hostname targets link-local (169.254.0.0/16, fe80::/10) or unspecified (0.0.0.0/8). */
export const isDisallowedUpstreamUrl = (url: URL) => {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = ipv4Number(host);
  if (v4 !== null) return isLinkLocalIpv4(v4) || (v4 & 0xff000000) >>> 0 === 0;
  return /^fe[89ab][0-9a-f]:/i.test(host) || host === '::';
};

const pathExists = (value: unknown, path: JSONPath) => {
  let current = value;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return false;
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return false;
      current = current[segment];
    } else {
      if (!Object.hasOwn(current, segment)) return false;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return true;
};

const describeIssue = (issue: z.core.$ZodIssue, base: JSONPath, root: unknown) => {
  if (
    !issue.path.every((s): s is string | number => typeof s === 'string' || typeof s === 'number')
  )
    return null;
  const path: JSONPath = [...base, ...issue.path];
  if (path.length === 0 && issue.code === 'invalid_type')
    return { message: 'The configuration must be a JSON object.', path };
  if (issue.code === 'unrecognized_keys') {
    const key = issue.keys[0];
    return key === undefined
      ? null
      : {
          message: 'An unknown property is present; remove or rename it.',
          path: [...path, key],
          key: true,
        };
  }
  if (!pathExists(root, path)) {
    const key = path.at(-1);
    const known = typeof key === 'string' && KNOWN_SHAPES.some((s) => Object.hasOwn(s.shape, key));
    return {
      message: known ? `The "${key}" property is required.` : 'A required property is missing.',
      path: path.slice(0, -1),
    };
  }
  return { message: 'A property has the wrong type or value.', path };
};

const preferredIssue = (issues: readonly z.core.$ZodIssue[]) =>
  issues.find((i) => i.code === 'unrecognized_keys') ?? issues[0];

const structureIssue = (value: unknown) => {
  const result = ConfigSchema.safeParse(value);
  if (result.success) return null;
  const issue = preferredIssue(result.error.issues);
  if (!issue) return null;
  if (issue.code === 'custom' && issue.path[0] === 'mcpServers') {
    if (issue.path.length === 1)
      return !pathExists(value, ['mcpServers'])
        ? describeIssue(issue, [], value)
        : { message: 'Servers must be an object with one entry per server.', path: ['mcpServers'] };
    const name = issue.path[1];
    if (typeof name === 'string' && isRecord(value) && isRecord(value.mcpServers)) {
      const entry = value.mcpServers[name];
      const path: JSONPath = ['mcpServers', name];
      if (!isRecord(entry))
        return { message: 'A server entry must be an object with supported fields.', path };
      const http = Object.hasOwn(entry, 'url');
      if (http && Object.hasOwn(entry, 'command'))
        return {
          message: 'A server entry must use either command fields or URL fields, not both.',
          path,
        };
      const sub = (http ? HttpSchema : StdioSchema).safeParse(entry);
      const subIssue = sub.success ? undefined : preferredIssue(sub.error.issues);
      return subIssue ? describeIssue(subIssue, path, value) : null;
    }
  }
  return describeIssue(issue, [], value);
};

const TOKEN_RULE = '32 to 512 printable non-space ASCII characters.';
const TOKEN_PATTERN = /^[\x21-\x7e]{32,512}$/;
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const KEY_REF = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_ALLOWED_PEERS = 16;

const assertToken = (token: string, message: string) => {
  if (!TOKEN_PATTERN.test(token)) invalid(message);
};

const expand = (value: string, environment: NodeJS.ProcessEnv) => {
  const result = value.replace(REFERENCE, (_match, name: string) => {
    const replacement = Object.hasOwn(environment, name) ? environment[name] : undefined;
    if (replacement === undefined) invalid('A referenced environment variable is not defined.');
    return replacement;
  });
  if (result.includes('\0')) invalid('NUL characters are not allowed.');
  return result;
};

export const isHttpServer = (
  server: StdioServerConfig | HttpServerConfig,
): server is HttpServerConfig => 'url' in server;

const checkSlot = (slot: KeySlot, map: (value: string) => string, message: string) => {
  if (slot.token !== undefined && slot.tokenRef !== undefined)
    invalid('A key cannot have both token and tokenRef; keep one.');
  if (slot.tokenRef !== undefined && !KEY_REF.test(slot.tokenRef))
    invalid('A tokenRef must be a key ID created by MCP Gateway.');
  if (slot.token !== undefined) {
    slot.token = map(slot.token);
    assertToken(slot.token, message);
  }
};

const validateConfig = (value: unknown, environment: NodeJS.ProcessEnv): ConfigFile => {
  const parsed = ConfigSchema.safeParse(value);
  if (!parsed.success) invalid();
  const config = parsed.data;
  const map = (text: string) => expand(text, environment);
  const { gateway } = config;
  gateway.host = map(gateway.host);
  if (!Number.isInteger(gateway.port) || gateway.port < 1 || gateway.port > 65535)
    invalid('The listener port must be an integer from 1 to 65535.');
  if (gateway.token === undefined && gateway.tokenRef === undefined)
    invalid('The gateway needs a token or a tokenRef.');
  checkSlot(gateway, map, `The bearer token must contain ${TOKEN_RULE}`);
  const host = ipv4Number(gateway.host);
  if (gateway.allowedPeers === undefined && host !== null && isSharedIpv4(host))
    invalid('A 100.64.0.0/10 address needs allowedPeers, such as ["100.64.0.0/10"].');
  if (gateway.allowedPeers !== undefined) {
    if (gateway.allowedPeers.length < 1 || gateway.allowedPeers.length > MAX_ALLOWED_PEERS)
      invalid(`allowedPeers must list 1 to ${MAX_ALLOWED_PEERS} address ranges.`);
    if (gateway.host.startsWith('127.'))
      invalid('allowedPeers cannot be used with a loopback address.');
    for (const text of gateway.allowedPeers) {
      const range = parseIpv4Range(text);
      if (!range || !isLocalRange(range))
        invalid(
          'Each allowedPeers entry must be a private or 100.64.0.0/10 IPv4 range, such as 100.64.0.0/10.',
        );
    }
  }
  if (Object.keys(config.mcpServers).length > 64) invalid('At most 64 servers are supported.');
  for (const [name, server] of Object.entries(config.mcpServers)) {
    if (!SAFE_NAME.test(name)) invalid('Server names must be safe URL path segments.');
    checkSlot(server, map, `A server token must contain ${TOKEN_RULE}`);
    if (isHttpServer(server)) {
      server.url = map(server.url);
      const url = URL.parse(server.url);
      if (!url) invalid('An upstream URL is invalid.');
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
        invalid('Upstreams require HTTP(S) URLs without userinfo or fragments.');
      if (isDisallowedUpstreamUrl(url))
        throw failure(
          'NetworkPolicy',
          'Link-local and cloud metadata upstream addresses are not allowed.',
        );
      if (server.headers) {
        const names = new Set<string>();
        server.headers = Object.fromEntries(
          Object.entries(server.headers).map(([header, headerVal]) => {
            const lower = header.toLowerCase();
            if (names.has(lower)) invalid('Duplicate upstream header names are not allowed.');
            names.add(lower);
            if (BLOCKED_UPSTREAM_HEADER.test(header))
              invalid('An upstream header attempts to override transport policy.');
            const expanded = map(headerVal);
            try {
              validateHeaderName(header);
              validateHeaderValue(header, expanded);
            } catch {
              invalid('An upstream header is invalid.');
            }
            return [lower, expanded];
          }),
        );
      }
    } else {
      server.command = map(server.command);
      if (!server.command.trim()) invalid('A command executable is required.');
      server.args = server.args?.map(map);
      if (server.cwd !== undefined) {
        server.cwd = map(server.cwd);
        if (!isAbsolute(server.cwd)) invalid('A command working directory must be absolute.');
      }
      if (server.env)
        for (const [key, envVal] of Object.entries(server.env)) {
          if (!ENV_KEY_PATTERN.test(key)) invalid('A command environment key is invalid.');
          if (isBlockedEnvironmentKey(key))
            invalid('A command environment key is not allowed for security reasons.');
          server.env[key] = map(envVal);
        }
    }
  }
  return config;
};

const parseChecked = (text: string, format: ConfigFormat) => {
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) invalid(CONFIG_TOO_LARGE);
  const parsed = parseConfigTree(text, format);
  if (!parsed.ok) invalid();
  return parsed.root;
};

export const parseConfig = (
  text: string,
  environment = process.env,
  format: ConfigFormat = 'json',
) => validateConfig(getNodeValue(parseChecked(text, format)), environment);

export const parseConfigWithSlots = (
  text: string,
  environment = process.env,
  format: ConfigFormat = 'json',
) => {
  const root = parseChecked(text, format);
  return {
    file: validateConfig(getNodeValue(root), environment),
    slots: literalKeySlots(root, format),
  };
};

export const previewConfig = (
  text: string,
  environment = process.env,
  format: ConfigFormat = 'json',
) => {
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) return { message: CONFIG_TOO_LARGE };
  const parsed = parseConfigTree(text, format);
  if (!parsed.ok) return parsed.issue;
  const value = getNodeValue(parsed.root);
  try {
    validateConfig(value, environment);
    return null;
  } catch (error) {
    if (!(error instanceof GatewayError)) throw error;
    const structural = structureIssue(value);
    if (!structural) return { message: error.message };
    const range = configRange(parsed.root, structural.path, structural.key === true);
    return range
      ? { message: structural.message, offset: range.offset, length: range.length }
      : { message: structural.message };
  }
};

export const keyRefs = (config: ConfigFile) => [
  ...new Set(
    [config.gateway, ...Object.values(config.mcpServers)].flatMap((slot) => slot.tokenRef ?? []),
  ),
];

export const resolveKeys = (config: ConfigFile, keys: ReadonlyMap<string, string>) => {
  const resolveSlot = <S extends KeySlot>(slot: S) => {
    if (slot.tokenRef === undefined) return slot;
    const token = keys.get(slot.tokenRef);
    if (token === undefined) invalid('A referenced key was not loaded.');
    assertToken(token, `A stored key must contain ${TOKEN_RULE}`);
    const resolved = { ...slot, token };
    delete resolved.tokenRef;
    return resolved;
  };
  const gateway = resolveSlot(config.gateway);
  if (gateway.token === undefined) invalid('The gateway needs a token or a tokenRef.');
  return {
    gateway: { ...gateway, token: gateway.token },
    mcpServers: Object.fromEntries(
      Object.entries(config.mcpServers).map(([name, server]) => [name, resolveSlot(server)]),
    ),
  };
};

export const literalKeySlots = (source: string | Node, format: ConfigFormat = 'json') => {
  const { gateway, servers } = hasUnmigratedSecretLiterals(source, format);
  return { gateway, servers };
};

export const effectiveServerToken = (
  gateway: GatewayConfig['gateway'],
  server: StdioServerConfig | HttpServerConfig,
) => server.token ?? gateway.token;

export const serverFingerprint = (server: StdioServerConfig | HttpServerConfig) => {
  const sorted = (values: Record<string, string> = {}) =>
    Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)));
  const common = { legacyProtocol: server.legacyProtocol === true, token: server.token };
  return JSON.stringify(
    isHttpServer(server)
      ? { url: new URL(server.url).href, headers: sorted(server.headers), ...common }
      : {
          command: server.command,
          args: server.args ?? [],
          env: sorted(server.env),
          cwd: server.cwd,
          ...common,
        },
  );
};

const newConfigText = (gateway: KeySlot & { port: number }) =>
  `${JSON.stringify(
    {
      gateway: { host: '127.0.0.1', ...gateway, autoStart: false, launchAtLogin: false },
      mcpServers: {},
    },
    null,
    2,
  )}\n`;

const SYSTEM_TMP_SYMLINKS = new Set(
  ['/tmp', '/var', '/etc', tmpdir().replace(/\/+$/, '')].filter(Boolean),
);

const assertPlainDirectory = (stat: Stats, dirPath?: string) => {
  if (stat.isSymbolicLink() && dirPath && SYSTEM_TMP_SYMLINKS.has(dirPath)) return;
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw failure('UnsafeFile', 'Configuration paths must not contain symlinks.');
};

const assertOwnerMode = (stat: Stats) => {
  if ((stat.mode & 0o022) !== 0 || (process.getuid && stat.uid !== process.getuid()))
    throw failure(
      'UnsafeFile',
      'The configuration directory must be owned by this user and not writable by others.',
    );
};

const checkParent = async (path: string, create: boolean) => {
  const parent = dirname(path);
  let current = parse(parent).root;
  let lastStat: Stats | undefined;
  for (const part of parent.slice(current.length).split('/').filter(Boolean)) {
    const prev = current;
    const prevStat = lastStat;
    current = join(current, part);
    let stat: Stats;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (!create || !missing(error)) throw error;
      assertOwnerMode(prevStat ?? (await fs.lstat(prev)));
      try {
        await fs.mkdir(current, { mode: 0o700 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
      stat = await fs.lstat(current);
    }
    assertPlainDirectory(stat, current);
    lastStat = stat;
  }
  assertOwnerMode(lastStat ?? (await fs.lstat(parent)));
};

export const ensureParent = (path: string) => checkParent(path, true);
const safeParent = (path: string) => checkParent(path, false);

export interface ConfigDocument {
  text: string;
  revision: string;
}
const revisionOf = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const guarded = async <A>(work: () => Promise<A>) => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    throw failure('ConfigIO', 'Configuration file access failed.');
  }
};

const isOwnerOnlyFile = (stat: Stats) =>
  stat.isFile() && (stat.mode & 0o077) === 0 && (!process.getuid || stat.uid === process.getuid());

const safeFile = (stat: Stats) => {
  if (stat.isFile() && stat.nlink === 2)
    throw failure(
      'UnsafeFile',
      'The configuration file has a second hard link. If the app stopped while creating it, delete the hidden .mcp.json.<id>.tmp or .mcp.jsonc.<id>.tmp file in the same folder, then reopen the app.',
    );
  if (!isOwnerOnlyFile(stat) || stat.nlink !== 1)
    throw failure(
      'UnsafeFile',
      'The configuration must be an owner-only regular file with no hard links.',
    );
};

export const readPrivateText = async (path: string, maxBytes = MAX_CONFIG_BYTES) => {
  await safeParent(path);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ELOOP')
      throw failure('UnsafeFile', 'Symlinked configuration files are refused.');
    throw error;
  }
  try {
    const before = await handle.stat();
    safeFile(before);
    if (before.size > maxBytes) throw failure('InvalidConfig', CONFIG_TOO_LARGE);
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length > maxBytes) throw failure('InvalidConfig', CONFIG_TOO_LARGE);
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw failure('ConfigIO', 'The configuration changed during access.');
    const bytes = buffer.subarray(0, length);
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), bytes };
    } catch {
      throw failure('InvalidConfig', 'Configuration must contain valid UTF-8.');
    }
  } finally {
    await handle.close();
  }
};

const writeAtomic = async (
  path: string,
  text: string,
  { create = false, syncDir = false } = {},
) => {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const file = await fs.open(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let failed: { error: unknown } | undefined;
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(text, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    if (create) {
      await fs.link(temp, path);
      await fs.unlink(temp);
    } else await fs.rename(temp, path);
    if (syncDir) {
      const dir = await fs.open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    }
  } catch (error) {
    failed = { error };
  } finally {
    try {
      await fs.unlink(temp);
    } catch (error) {
      if (!missing(error) && !failed) failed = { error };
    }
  }
  if (failed) throw failed.error;
};

export const writePrivateTextAtomic = async (path: string, text: string) => {
  await ensureParent(path);
  await writeAtomic(path, text);
};

export class ConfigStore {
  private selectedPath: string;
  private readonly jsonPath: string;
  private readonly jsoncPath: string;
  private selectionRefused = false;
  private initialized = false;
  constructor(path: string) {
    this.selectedPath = resolve(path);
    this.jsonPath = this.selectedPath.endsWith('.jsonc')
      ? this.selectedPath.slice(0, -1)
      : this.selectedPath;
    this.jsoncPath = `${this.jsonPath}c`;
  }

  get path() {
    return this.selectedPath;
  }
  get format() {
    return configFormat(this.path);
  }

  private async exists(path: string) {
    try {
      await fs.lstat(path);
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  private async checkSelection() {
    if (this.selectionRefused) throw failure('AmbiguousConfig', AMBIGUOUS_CONFIG);
    const alternate = this.path === this.jsonPath ? this.jsoncPath : this.jsonPath;
    if (await this.exists(alternate)) {
      if (await this.exists(this.path)) throw failure('AmbiguousConfig', AMBIGUOUS_CONFIG);
      throw failure('ConfigIO', 'The configuration filename changed; reopen the app to select it.');
    }
  }

  read() {
    return guarded(async () => {
      await safeParent(this.path);
      await this.checkSelection();
      const { text, bytes } = await readPrivateText(this.path, MAX_CONFIG_BYTES);
      await this.checkSelection();
      return { text, revision: revisionOf(bytes) };
    });
  }

  private async locked<A>(work: () => Promise<A>) {
    await safeParent(this.path);
    const lock = await fs.open(
      `${this.jsonPath}.lock`,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await lock.chmod(0o600);
      if (!isOwnerOnlyFile(await lock.stat()))
        throw failure('UnsafeFile', 'The configuration lock file must be an owner-only file.');
      if (libSystem.symbols.flock(lock.fd, LOCK_EX_NB) !== 0)
        throw failure(
          'ConfigLocked',
          'Configuration is locked by another running writer. If mcp.json.lock beside the configuration is stale, quit every app instance and confirm no writer is active before removing it and retrying.',
        );
      return await work();
    } finally {
      await lock.close();
    }
  }

  initialize(createGateway: () => Promise<KeySlot & { port: number }>) {
    if (this.initialized || this.selectionRefused) return this.read();
    return guarded(async () => {
      await ensureParent(this.path);
      await this.locked(async () => {
        const json = await this.exists(this.jsonPath);
        const jsonc = await this.exists(this.jsoncPath);
        if (json && jsonc) {
          this.selectionRefused = true;
          throw failure('AmbiguousConfig', AMBIGUOUS_CONFIG);
        }
        this.selectedPath = jsonc ? this.jsoncPath : this.jsonPath;
        if (!json && !jsonc) {
          const gateway = await createGateway();
          await safeParent(this.path);
          await this.checkSelection();
          await writeAtomic(this.path, newConfigText(gateway), { create: true, syncDir: true });
        }
        this.initialized = true;
      });
      return this.read();
    });
  }

  save(text: string, expectedRevision: string, preValidated = false) {
    return guarded(() =>
      this.locked(async () => {
        await this.checkSelection();
        if (!preValidated) parseConfig(text, process.env, this.format);
        const current = await this.read();
        if (current.revision !== expectedRevision)
          throw failure('StaleRevision', 'Configuration changed on disk; reload before saving.');
        if (current.text === text) return current;
        await this.checkSelection();
        await writeAtomic(this.path, text, { syncDir: true });
        return { text, revision: revisionOf(text) };
      }),
    );
  }
}
