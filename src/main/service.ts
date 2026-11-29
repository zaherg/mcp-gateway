import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import * as z from 'zod/v4';

import {
  BLOCKED_UPSTREAM_HEADER,
  ENV_KEY_PATTERN,
  effectiveServerToken,
  isDisallowedUpstreamUrl,
  parseConfig,
  previewConfig,
} from '@mcp-gateway/core/config';
import { failure, GatewayError, RequestError } from '@mcp-gateway/core/errors';
import { isBlockedEnvironmentKey } from '@mcp-gateway/core/process';
import { anyNumber } from '@mcp-gateway/core/schema';
import { createSerialQueue } from '@mcp-gateway/core/serial-queue';
import type { UpdateRuntime } from '@mcp-gateway/main/app-updater';
import {
  editConfigDocument,
  isRecord,
  MAX_CONFIG_BYTES,
  SAFE_NAME,
} from '@mcp-gateway/shared/config-document';
import {
  type LanguagePreference,
  type LanguageState,
  parseLanguagePreference,
} from '@mcp-gateway/shared/i18n';
import {
  APPEARANCE_PREFERENCES,
  type AppearancePreference,
  type AppResult,
  type GatewayController,
  type GatewayOperation,
  type LoginStatus,
  needsLoginRetry,
  type QuitStatus,
  SOCIAL_LINK_TARGETS,
  type SocialLinkTarget,
} from '@mcp-gateway/shared/types';

export interface LoginManager {
  status(): LoginStatus;
  setEnabled(enabled: boolean): LoginStatus;
}

let requestSequence = 0;
const REVISION = /^[a-f0-9]{64}$/;
const [str, bool, req] = [z.string(), z.boolean(), z.strictObject];

const decode = <A>(schema: z.ZodType<A>, input: unknown) => {
  const result = schema.safeParse(input);
  if (!result.success) throw new RequestError('The application request is invalid.');
  return result.data;
};

const empty = (input: unknown) => {
  if (input !== undefined && input !== null)
    throw new RequestError('This operation does not accept parameters.');
};

const serverName = (input: unknown) => {
  const { name } = decode(req({ name: str }), input);
  if (!SAFE_NAME.test(name)) throw new RequestError('Select a configured server.');
  return name;
};

const readSafeClientFile = async (filePath: string) => {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    const bytes = await handle.readFile();
    return bytes.byteLength > MAX_CONFIG_BYTES
      ? null
      : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
};

const cleanStringMap = (value: unknown, allowKey: (key: string) => boolean) => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string' || !allowKey(key)) return null;
    out[key] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

const parseExternalServerEntry = (entry: unknown, gatewayHost: string, gatewayPort: number) => {
  if (!isRecord(entry)) return null;
  const hasUrl = Object.hasOwn(entry, 'url');
  if (hasUrl === Object.hasOwn(entry, 'command')) return null;
  const disabled = typeof entry.disabled === 'boolean' ? { disabled: entry.disabled } : {};

  if (hasUrl) {
    if (typeof entry.url !== 'string' || !entry.url.trim()) return null;
    const u = URL.parse(entry.url);
    if (
      !u ||
      !['http:', 'https:'].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.hash ||
      isDisallowedUpstreamUrl(u)
    )
      return null;
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (
      [gatewayHost, '127.0.0.1', 'localhost'].includes(u.hostname) &&
      port === gatewayPort &&
      u.pathname.startsWith('/mcp/')
    )
      return null;
    const headers = cleanStringMap(entry.headers, (k) => !BLOCKED_UPSTREAM_HEADER.test(k));
    return headers === null
      ? null
      : { url: entry.url, ...(headers ? { headers } : {}), ...disabled };
  }

  if (typeof entry.command !== 'string' || !entry.command.trim()) return null;
  if (
    entry.args !== undefined &&
    (!Array.isArray(entry.args) || !entry.args.every((item) => typeof item === 'string'))
  )
    return null;
  const env = cleanStringMap(
    entry.env,
    (k) => ENV_KEY_PATTERN.test(k) && !isBlockedEnvironmentKey(k),
  );
  if (env === null) return null;
  if (entry.cwd !== undefined && (typeof entry.cwd !== 'string' || !isAbsolute(entry.cwd)))
    return null;
  return {
    command: entry.command,
    ...(entry.args ? { args: [...entry.args] } : {}),
    ...(env ? { env } : {}),
    ...(entry.cwd ? { cwd: entry.cwd } : {}),
    ...disabled,
  };
};

// The fixed destinations are native-owned so the renderer cannot pass a URL.
const SOCIAL_LINKS: Record<SocialLinkTarget, string> = {
  docs: 'https://github.com/zaherg/mcp-gateway/blob/main/docs/README.md',
  github: 'https://github.com/zaherg/mcp-gateway',
  x: 'https://x.com/zaherg',
};

interface DesktopActions {
  quitStatus: () => QuitStatus;
  openExternal: (url: string) => boolean;
  showItemInFolder: (path: string) => void;
  openPath: (path: string) => boolean;
  confirmDiscard: () => Promise<boolean>;
  confirmDeleteServer: (name: string) => Promise<boolean>;
  whatsNew: () => string | null;
  dismissWhatsNew: () => Promise<void>;
  keyReminderRetired: () => boolean;
  retireKeyReminder: () => Promise<void>;
  language: () => LanguageState;
  setLanguage: (preference: LanguagePreference) => Promise<void>;
  appearance: () => AppearancePreference;
  setAppearance: (preference: AppearancePreference) => Promise<void>;
}

/** Runtime-validated local RPC boundary. No exception may echo a raw request. */
export class AppService {
  private readonly queue = createSerialQueue();
  private loginStatus: LoginStatus;
  constructor(
    readonly controller: GatewayController,
    private readonly login: LoginManager,
    private readonly copyText: (text: string) => void,
    private readonly desktop: DesktopActions,
    private readonly updates: UpdateRuntime,
  ) {
    this.loginStatus = login.status();
  }

  private assertIdle(consequence: string) {
    if (this.desktop.quitStatus().phase !== 'idle' || this.updates.status().phase === 'restarting')
      throw new RequestError(`Quit cleanup has started. ${consequence}`);
  }

  currentSnapshot = () => this.snapshot();

  private snapshot() {
    if (this.desktop.quitStatus().phase === 'idle') this.loginStatus = this.login.status();
    const gateway = this.controller.snapshot();
    return {
      gateway,
      keyReminder:
        !this.desktop.keyReminderRetired() &&
        (gateway.keyMigration.gateway || gateway.keyMigration.servers.length > 0),
      login: this.loginStatus,
      update: this.updates.status(),
      whatsNew: this.desktop.whatsNew(),
      language: this.desktop.language(),
      appearance: this.desktop.appearance(),
    };
  }

  /** Map any failure to a sanitized local RPC result, never to a raw request. */
  private fail(error: unknown): AppResult<never> {
    const known = error instanceof GatewayError || error instanceof RequestError;
    if (!known) this.controller.recordLocalError(error);
    return {
      ok: false,
      error: {
        occurrenceId:
          error instanceof GatewayError ? error.occurrenceId : `request-${++requestSequence}`,
        ...(known
          ? { code: error.code, message: error.message }
          : {
              code: 'OperationFailed',
              message: 'The application operation failed. Open Logs for details.',
            }),
      },
    };
  }

  private settle<A>(work: () => Promise<A> | A, serialized: boolean): Promise<AppResult<A>> {
    const attempt = async () => work();
    return (serialized ? this.queue(attempt) : attempt()).then(
      (value): AppResult<A> => ({ ok: true, value }),
      (error) => this.fail(error),
    );
  }

  private run = <A>(work: () => Promise<A> | A) => this.settle(work, true);
  private lifecycle = <A>(work: () => Promise<A> | A) => this.settle(work, false);
  // Capture cancellation ownership before waiting for the queue so Stop cancels it.
  private withOp = <A>(work: (operation: GatewayOperation) => Promise<A>) => {
    const operation = this.controller.operation();
    return this.run(() => work(operation));
  };
  private noArg =
    <A>(work: () => Promise<A> | A, serialized = false) =>
    (input?: unknown) =>
      this.settle(() => {
        empty(input);
        return work();
      }, serialized);

  readonly handlers = {
    readLogs: (input: unknown) =>
      this.run(() => {
        const { after } = decode(req({ after: anyNumber }), input);
        if (!Number.isSafeInteger(after) || after < 0)
          throw new RequestError('The log query is invalid.');
        return this.controller.readLogs({ after });
      }),
    clearLogs: this.noArg(() => this.controller.clearLogs(), true),
    snapshot: this.noArg(() => this.snapshot()),
    start: (input?: unknown) =>
      this.withOp(async (op) => {
        empty(input);
        await this.controller.start(op);
        return this.snapshot();
      }),
    stop: this.noArg(async () => {
      await this.controller.stop();
      return this.snapshot();
    }),
    testServer: (input: unknown) =>
      this.lifecycle(async () => {
        const { name, expectedRevision } = decode(req({ name: str, expectedRevision: str }), input);
        if (!SAFE_NAME.test(name) || !REVISION.test(expectedRevision))
          throw new RequestError('Select a configured server.');
        this.assertIdle('The server was not tested.');
        if (this.controller.snapshot().revision !== expectedRevision)
          throw failure(
            'StaleRevision',
            'Save or discard configuration changes before testing a server.',
          );
        return this.controller.testServer(name, expectedRevision);
      }),
    saveConfig: (input: unknown) =>
      this.withOp(async (operation) => {
        this.assertIdle('Retry Quit to close the app.');
        const { text, expectedRevision } = decode(req({ text: str, expectedRevision: str }), input);
        if (Buffer.byteLength(text) > MAX_CONFIG_BYTES || !REVISION.test(expectedRevision))
          throw new RequestError('The configuration request is invalid.');
        const prevLogin = this.controller.activeConfig()?.gateway.launchAtLogin ?? false;
        await this.controller.saveConfig(text, expectedRevision, operation);
        if (this.desktop.quitStatus().phase !== 'idle') return this.snapshot();
        const wanted = this.controller.activeConfig()?.gateway.launchAtLogin ?? false;
        const actual = this.login.status();
        if (
          (actual.supported || (wanted && !prevLogin)) &&
          (wanted !== prevLogin || needsLoginRetry(actual, wanted))
        )
          this.login.setEnabled(wanted);
        return this.snapshot();
      }),
    migrateKeys: (input: unknown) =>
      this.withOp(async (operation) => {
        this.assertIdle('The keys were not moved.');
        const { gateway, servers, expectedRevision } = decode(
          req({ gateway: bool, servers: z.array(str).max(64), expectedRevision: str }),
          input,
        );
        if (
          (!gateway && servers.length === 0) ||
          !REVISION.test(expectedRevision) ||
          servers.some((name) => !SAFE_NAME.test(name)) ||
          new Set(servers).size !== servers.length
        )
          throw new RequestError('The key migration request is invalid.');
        await this.desktop.retireKeyReminder().catch((e) => this.controller.recordLocalError(e));
        await this.controller.migrateKeys({ gateway, servers }, expectedRevision, operation);
        return this.snapshot();
      }),
    dismissKeyReminder: this.noArg(async () => {
      await this.desktop.retireKeyReminder();
      return this.snapshot();
    }),
    validateConfig: (input: unknown) =>
      this.lifecycle(() => {
        this.assertIdle('The configuration was not checked.');
        const { text } = decode(req({ text: str }), input);
        if (Buffer.byteLength(text) > MAX_CONFIG_BYTES)
          throw new RequestError('The configuration request is invalid.');
        return { issue: previewConfig(text, process.env, this.controller.snapshot().configFormat) };
      }),
    confirmDiscard: this.noArg(() => this.desktop.confirmDiscard()),
    confirmDeleteServer: (input: unknown) =>
      this.lifecycle(() => this.desktop.confirmDeleteServer(serverName(input))),
    copyEndpoint: (input: unknown) =>
      this.run(() => {
        const name = serverName(input);
        const server = this.controller.snapshot().servers.find((e) => e.name === name);
        if (!server) throw new RequestError('Select a configured server.');
        this.copyText(server.endpoint);
        return null;
      }),
    copyClientConfig: (input: unknown) =>
      this.run(() => {
        const { name, redact } = decode(req({ name: str, redact: bool.exactOptional() }), input);
        if (!SAFE_NAME.test(name)) throw new RequestError('Select a configured server.');
        const snapshot = this.controller.snapshot();
        const config = snapshot.configError ? undefined : this.controller.activeConfig();
        if (!config) throw new RequestError('Correct the configuration before copying it.');
        const server = snapshot.servers.find((entry) => entry.name === name);
        const configured = Object.hasOwn(config.mcpServers, name)
          ? config.mcpServers[name]
          : undefined;
        if (!server || !configured) throw new RequestError('Select a configured server.');
        const token = redact ? '[REDACTED]' : effectiveServerToken(config.gateway, configured);
        this.copyText(
          JSON.stringify(
            {
              mcpServers: {
                [name]: { url: server.endpoint, headers: { Authorization: `Bearer ${token}` } },
              },
            },
            null,
            2,
          ),
        );
        return null;
      }),
    openSocialLink: (input: unknown) =>
      this.run(() => {
        const { target } = decode(req({ target: z.enum(SOCIAL_LINK_TARGETS) }), input);
        this.assertIdle('The link was not opened.');
        if (!this.desktop.openExternal(SOCIAL_LINKS[target]))
          throw new RequestError('The link could not be opened in your default browser.');
        return null;
      }),
    revealConfig: this.noArg(async () => {
      this.assertIdle('Finder was not opened.');
      const path = this.controller.snapshot().configPath;
      try {
        await lstat(path);
        this.desktop.showItemInFolder(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        if (!this.desktop.openPath(dirname(path)))
          throw new RequestError('The configuration folder could not be opened in Finder.');
      }
      return null;
    }),
    openConfigInEditor: this.noArg(async () => {
      this.assertIdle('The configuration file was not opened.');
      const path = this.controller.snapshot().configPath;
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink())
        throw failure('UnsafeFile', 'Symlinked configuration files are refused.');
      if (!this.desktop.openPath(path))
        throw new RequestError('The configuration file could not be opened.');
      return null;
    }),
    importExternalServers: (input: unknown) =>
      this.withOp(async (operation) => {
        this.assertIdle('Servers were not imported.');
        const { expectedRevision } = decode(req({ expectedRevision: str }), input);
        if (!REVISION.test(expectedRevision))
          throw new RequestError('The configuration request is invalid.');
        const snap = this.controller.snapshot();
        if (snap.revision !== expectedRevision)
          throw failure(
            'StaleRevision',
            'Save or discard configuration changes before importing servers.',
          );
        const currentConfig = parseConfig(snap.configText, process.env, snap.configFormat);
        const home = homedir();
        const nextServers = { ...currentConfig.mcpServers };
        let importedCount = 0;
        for (const candidatePath of [
          join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
          join(home, '.cursor', 'mcp.json'),
        ]) {
          const text = await readSafeClientFile(candidatePath);
          if (!text) continue;
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(text);
          } catch {
            continue;
          }
          if (!isRecord(parsedJson) || !isRecord(parsedJson.mcpServers)) continue;
          for (const [name, raw] of Object.entries(parsedJson.mcpServers)) {
            if (!SAFE_NAME.test(name) || Object.hasOwn(nextServers, name)) continue;
            if (Object.keys(nextServers).length >= 64) break;
            const valid = parseExternalServerEntry(
              raw,
              currentConfig.gateway.host,
              currentConfig.gateway.port,
            );
            if (!valid) continue;
            nextServers[name] = valid;
            importedCount += 1;
          }
        }
        if (importedCount > 0) {
          const nextText = editConfigDocument(
            snap.configText,
            { ...currentConfig, mcpServers: nextServers },
            snap.configFormat,
          );
          await this.controller.saveConfig(nextText, expectedRevision, operation);
        }
        return { snapshot: this.snapshot(), importedCount };
      }),
    dismissWhatsNew: this.noArg(async () => {
      await this.desktop.dismissWhatsNew();
      return null;
    }),
    updatesCheck: this.noArg(() => this.updates.check()),
    updatesInstall: this.noArg(() => this.updates.installUpdate()),
    updatesSetAutomatic: (input: unknown) =>
      this.run(() => this.updates.setAutomatic(decode(req({ automatic: bool }), input).automatic)),
    setLanguage: (input: unknown) =>
      this.run(async () => {
        const { preference: requested } = decode(req({ preference: str }), input);
        this.assertIdle('The language was not changed.');
        const preference = parseLanguagePreference(requested, this.desktop.language().available);
        if (!preference) throw new RequestError('The selected language is not available.');
        await this.desktop.setLanguage(preference);
        return this.snapshot();
      }),
    setAppearance: (input: unknown) =>
      this.run(async () => {
        const { preference } = decode(req({ preference: z.enum(APPEARANCE_PREFERENCES) }), input);
        this.assertIdle('The appearance was not changed.');
        await this.desktop.setAppearance(preference);
        return this.snapshot();
      }),
    updatesRestart: this.noArg(
      async () => ({ requested: true as const, status: await this.updates.restart() }),
      true,
    ),
  };
}
