import { randomBytes, randomUUID } from 'node:crypto';
import { type FSWatcher, lstatSync, watch } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  type ConfigDocument,
  ConfigStore,
  keyRefs,
  literalKeySlots,
  parseConfigWithSlots,
  resolveKeys,
} from '@mcp-gateway/core/config';
import { failure, GatewayError, visible } from '@mcp-gateway/core/errors';
import { GatewayIngress, type PreventIdleSleep } from '@mcp-gateway/core/ingress';
import { LogBuffer } from '@mcp-gateway/core/logs';
import { interfaceChoices, selectInterface } from '@mcp-gateway/core/network';
import { createSerialQueue } from '@mcp-gateway/core/serial-queue';
import {
  editConfigDocument,
  isRecord,
  parseConfigDocument,
} from '@mcp-gateway/shared/config-document';
import type {
  GatewayConfig,
  GatewayController,
  GatewayOperation,
  KeyMigration,
  KeyStore,
  LogQuery,
  VisibleError,
} from '@mcp-gateway/shared/types';

const WATCH_UNAVAILABLE =
  'Configuration watching is unavailable; reopen the controller before starting.';

const isCancelled = (error: unknown) => error instanceof GatewayError && error.code === 'Cancelled';

const createKeyRef = async (keys: KeyStore, token: string) => {
  const ref = randomUUID();
  await keys.set(ref, token);
  if ((await keys.get([ref])).get(ref) !== token)
    throw failure('ConfigIO', 'A key could not be stored in Keychain.');
  return ref;
};

/** Local native/UI API. Snapshots contain explicit config credentials; do not log them. */
export class McpGatewayController implements GatewayController {
  private readonly queue = createSerialQueue();
  private readonly store: ConfigStore;
  private readonly logs = new LogBuffer();
  private document: ConfigDocument = { text: '', revision: '' };
  private slotCache: { revision: string; slots: KeyMigration } = {
    revision: '',
    slots: { gateway: false, servers: [] },
  };
  private watcher: FSWatcher | undefined;
  private watchTimer: ReturnType<typeof setTimeout> | undefined;
  private watchHealthy = false;
  private config: GatewayConfig | undefined;
  private ingress: GatewayIngress | undefined;
  private ingressSignal: AbortSignal | undefined;
  private closingIngress: GatewayIngress | undefined;
  private configError: VisibleError | null = null;
  private operationalError: VisibleError | null = null;
  private closed = false;
  private closing = false;
  private validation = new AbortController();
  private pendingStops = 0;
  private closePromise: Promise<void> | undefined;
  private interfaceRecovery: ReturnType<typeof setInterval> | undefined;

  private constructor(
    configPath: string,
    private readonly preventIdleSleep?: PreventIdleSleep,
    private readonly keys?: KeyStore,
  ) {
    this.store = new ConfigStore(configPath);
  }

  readLogs = (query: LogQuery) => this.logs.read(query);
  clearLogs = () => this.logs.clear();
  recordLocalError = (error: unknown) =>
    this.logController('error', 'Local application operation failed:', error);
  activeConfig = () => this.config;
  operation = () => ({ signal: this.validationLifetime() });

  static async open(
    configPath: string,
    preventIdleSleep: PreventIdleSleep | undefined,
    keys: KeyStore | undefined,
    port: number,
  ) {
    const ctrl = new McpGatewayController(configPath, preventIdleSleep, keys);
    await ctrl.cancellable(ctrl.validationLifetime(), async (signal) => {
      try {
        ctrl.document = await ctrl.store.initialize(async () => {
          const token = randomBytes(32).toString('hex');
          if (!keys) return { port, token };
          try {
            return { port, tokenRef: await createKeyRef(keys, token) };
          } catch (error) {
            ctrl.logController('error', error);
            throw failure(
              'KeySetupFailed',
              'The first gateway key could not be stored in Keychain. Unlock Keychain, allow access, and reopen the app.',
            );
          }
        });
        const parsed = await ctrl.parse(ctrl.document.text);
        ctrl.config = ctrl.validate(parsed.config);
        ctrl.slotCache = { revision: ctrl.document.revision, slots: parsed.slots };
        ctrl.logController('info', 'Configuration loaded.');
      } catch (error) {
        ctrl.logController('error', error);
        ctrl.configError = visible(error);
        ctrl.logController('error', 'Configuration could not be loaded.');
        if (ctrl.configError.code === 'KeySetupFailed') return;
      }
      ctrl.configError = ctrl.startWatch() ?? ctrl.configError;
      if (ctrl.config?.gateway.autoStart && !ctrl.configError) {
        try {
          await ctrl.startOwned(signal);
        } catch (error) {
          ctrl.operationalError = visible(error);
        }
      }
    });
    return ctrl;
  }

  private startWatch() {
    const directory = dirname(this.store.path);
    const failWatch = () => {
      if (!this.watchHealthy || this.closed || this.closing) return;
      this.watchHealthy = false;
      void this.serial(async () => {
        this.configError = visible(failure('ConfigIO', WATCH_UNAVAILABLE));
        await this.stopOwned();
      }).catch((error) => this.report(visible(error)));
    };
    try {
      const id = lstatSync(directory);
      if (!id.isDirectory() || id.isSymbolicLink())
        throw failure('UnsafeFile', 'The configuration directory is unsafe.');
      const verify = async () => {
        try {
          const cur = await lstat(directory);
          if (
            cur.isDirectory() &&
            !cur.isSymbolicLink() &&
            cur.dev === id.dev &&
            cur.ino === id.ino
          )
            return true;
        } catch {}
        failWatch();
        return false;
      };
      this.watcher = watch(directory, () => {
        if (this.closed || this.closing || !this.watchHealthy) return;
        clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this.watchTimer = undefined;
          void this.serial(async () => {
            if (this.closed || this.closing || !this.watchHealthy || !(await verify())) return;
            await this.refresh(this.validationLifetime());
          }).catch((e) => !isCancelled(e) && this.report(visible(e)));
        }, 20);
      });
      this.watchHealthy = true;
      this.watcher.on('error', failWatch).on('close', failWatch);
      return null;
    } catch {
      this.watchHealthy = false;
      this.watcher?.close();
      return visible(failure('ConfigIO', 'The configuration directory could not be watched.'));
    }
  }

  snapshot() {
    const { config } = this;
    const running = this.ingress?.running ?? false;
    const interfaces = interfaceChoices();
    return {
      configPath: this.store.path,
      configFormat: this.store.format,
      configText: this.document.text,
      revision: this.document.revision,
      running,
      interfaces,
      network: interfaces.find((e) => e.address === config?.gateway.host)?.kind ?? null,
      keyMigration: this.keyMigration(),
      servers:
        (running ? this.ingress?.snapshots() : undefined) ??
        Object.entries(config?.mcpServers ?? {}).map(([name, s]) => ({
          name,
          endpoint: `http://${config?.gateway.host}:${config?.gateway.port}/mcp/${name}`,
          enabled: !s.disabled,
          status: s.disabled ? ('disabled' as const) : ('stopped' as const),
          error: null,
        })),
      configError: this.configError ? { ...this.configError } : null,
      operationalError: this.operationalError ? { ...this.operationalError } : null,
    };
  }

  private registerConfigSecrets(config: GatewayConfig) {
    const secrets: string[] = [];
    if (config.gateway.token) secrets.push(config.gateway.token);
    for (const server of Object.values(config.mcpServers)) {
      if (server.token) secrets.push(server.token);
      if (server.env) secrets.push(...Object.values(server.env));
    }
    if (secrets.length > 0) this.logs.registerSecrets(secrets);
  }

  private async parse(text: string) {
    const { file, slots } = parseConfigWithSlots(text, process.env, this.store.format);
    const refs = keyRefs(file);
    if (refs.length === 0) {
      const config = resolveKeys(file, new Map());
      this.registerConfigSecrets(config);
      return { config, slots };
    }
    if (!this.keys)
      throw failure(
        'KeyUnavailable',
        'Keys stored in Keychain need the signed MCP Gateway app. Generate a new key to use this build.',
      );
    const config = resolveKeys(file, await this.keys.get(refs));
    this.registerConfigSecrets(config);
    return { config, slots };
  }

  private keyMigration() {
    if (!this.keys || !this.config || this.configError) return { gateway: false, servers: [] };
    if (this.slotCache.revision !== this.document.revision)
      this.slotCache = {
        revision: this.document.revision,
        slots: literalKeySlots(this.document.text, this.store.format),
      };
    return { gateway: this.slotCache.slots.gateway, servers: [...this.slotCache.slots.servers] };
  }

  private validate(config: GatewayConfig) {
    selectInterface(config.gateway.host);
    return config;
  }

  private logController = (level: 'info' | 'error', ...args: unknown[]) =>
    this.logs.append({ server: null, level, source: 'controller' }, args);

  private serial<A>(work: () => Promise<A>) {
    return this.queue(async () => {
      try {
        return await work();
      } catch (error) {
        this.logController('error', error);
        throw error instanceof GatewayError
          ? error
          : failure('BackendFailure', 'The gateway operation failed.');
      }
    });
  }

  private validationLifetime() {
    if (this.validation.signal.aborted) this.validation = new AbortController();
    return this.validation.signal;
  }

  private cancellable<A>(
    signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<A>,
  ) {
    const activeSignal = signal ?? this.validationLifetime();
    return this.serial(async () => {
      if (activeSignal.aborted)
        throw failure('Cancelled', 'The request was cancelled because the gateway stopped.');
      return work(activeSignal);
    });
  }

  private ensureOpen = () => {
    if (this.closed || this.closing) throw failure('Closed', 'The controller is closed.');
  };
  private requireWatchHealthy = () => {
    if (!this.watchHealthy) throw failure('ConfigIO', WATCH_UNAVAILABLE);
  };
  private report = (error: VisibleError) => {
    this.logController('error', error);
    this.operationalError = error;
    this.logController('error', error.message);
  };
  private saveWithRefresh = (
    text: string,
    expectedRevision: string,
    preValidated: boolean,
    signal: AbortSignal,
  ) =>
    this.store.save(text, expectedRevision, preValidated).catch(async (error) => {
      await this.refresh(signal);
      throw error;
    });

  private async startOwned(signal: AbortSignal) {
    this.ensureOpen();
    this.requireWatchHealthy();
    if (this.ingress?.running) return;
    await this.refresh(signal);
    if (this.configError?.code === 'KeyUnavailable') throw new GatewayError(this.configError);
    if (!this.config || this.configError)
      throw failure('InvalidConfig', 'Correct the on-disk configuration before starting.');
    await this.stopOwned();
    try {
      const ingress = await GatewayIngress.open(
        this.config,
        this.report,
        this.logs,
        this.awaitInterface,
        this.preventIdleSleep,
      ).catch((error) => {
        throw error instanceof GatewayError
          ? error
          : failure('ListenerFailure', 'The listener could not start.');
      });
      this.closingIngress = ingress;
      this.ensureOpen();
      this.requireWatchHealthy();
      this.ingress = ingress;
      this.ingressSignal = signal;
      this.closingIngress = undefined;
      this.cancelInterfaceRecovery();
      this.operationalError = null;
      this.logController(
        'info',
        'Gateway listener started; backends initialize on client requests.',
      );
    } catch (error) {
      await this.stopOwned();
      throw error;
    }
  }

  private async stopOwned() {
    const ingress = this.ingress ?? this.closingIngress;
    this.ingress = this.ingressSignal = undefined;
    if (!ingress) return;
    this.closingIngress = ingress;
    try {
      await ingress.close();
      if (this.closingIngress === ingress) this.closingIngress = undefined;
      if (this.operationalError?.code === 'ShutdownFailure') this.operationalError = null;
      this.logController('info', 'Gateway listener stopped.');
    } catch (error) {
      this.report(visible(error));
      throw error;
    }
  }

  start = (operation?: GatewayOperation) =>
    this.cancellable(operation?.signal, async (signal) => {
      try {
        await this.startOwned(signal);
        return this.snapshot();
      } catch (error) {
        if (!isCancelled(error)) this.report(visible(error));
        throw error;
      }
    });

  private awaitInterface = (lost: GatewayIngress) => {
    const signal = this.ingressSignal;
    if (this.closed || this.closing || this.ingress !== lost || !signal || signal.aborted) return;
    this.cancelInterfaceRecovery();
    const timer = setInterval(() => {
      if (signal.aborted) return this.cancelInterfaceRecovery();
      try {
        selectInterface(this.config?.gateway.host ?? '');
      } catch {
        return;
      }
      this.cancelInterfaceRecovery();
      void this.cancellable(signal, async (activeSignal) => {
        if (this.ingress?.running) return;
        await this.startOwned(activeSignal);
        this.logController(
          'info',
          'The selected interface returned; the gateway listener restarted.',
        );
      }).catch((e) => !isCancelled(e) && this.report(visible(e)));
    }, 1_000);
    timer.unref();
    this.interfaceRecovery = timer;
  };

  private cancelInterfaceRecovery() {
    clearInterval(this.interfaceRecovery);
    this.interfaceRecovery = undefined;
  }

  stop() {
    this.pendingStops++;
    this.validation.abort();
    this.cancelInterfaceRecovery();
    return this.serial(async () => {
      try {
        this.ensureOpen();
        await this.stopOwned();
        return this.snapshot();
      } finally {
        this.pendingStops--;
      }
    });
  }

  async testServer(name: string, expectedRevision: string) {
    this.ensureOpen();
    this.requireWatchHealthy();
    if (expectedRevision !== this.document.revision)
      throw failure('StaleRevision', 'The configuration changed. Test again after it reloads.');
    if (this.configError)
      throw failure('InvalidConfig', 'Repair the configuration before testing a server.');
    if (!this.ingress?.running)
      throw failure('Closed', 'Start the gateway before testing a server.');
    return this.ingress.testServer(name);
  }

  saveConfig = (text: string, expectedRevision: string, operation?: GatewayOperation) =>
    this.cancellable(operation?.signal, async (signal) => {
      this.ensureOpen();
      if (this.configError?.code === 'KeySetupFailed') throw new GatewayError(this.configError);
      const parsed = await this.parse(text);
      const next = this.validate(parsed.config);
      const document = await this.saveWithRefresh(text, expectedRevision, true, signal);
      this.slotCache = { revision: document.revision, slots: parsed.slots };
      await this.apply(document, next, signal);
      return this.snapshot();
    });

  migrateKeys = (slots: KeyMigration, expectedRevision: string, operation?: GatewayOperation) =>
    this.cancellable(operation?.signal, async (signal) => {
      this.ensureOpen();
      if (!this.keys || !this.config)
        throw failure('InvalidConfig', 'Keys can move to Keychain only in the signed app.');
      if (expectedRevision !== this.document.revision)
        throw failure('StaleRevision', 'Configuration changed on disk; review the keys again.');
      const current = await this.store.read().catch(async (error) => {
        await this.refresh(signal);
        throw error;
      });
      if (current.revision !== expectedRevision) {
        await this.refresh(signal);
        throw failure('StaleRevision', 'Configuration changed on disk; review the keys again.');
      }
      const eligible = this.keyMigration();
      if (
        (!slots.gateway && slots.servers.length === 0) ||
        (slots.gateway && !eligible.gateway) ||
        new Set(slots.servers).size !== slots.servers.length ||
        slots.servers.some((name) => !eligible.servers.includes(name))
      )
        throw failure('InvalidConfig', 'These keys can no longer be moved; review them again.');
      const file = parseConfigDocument(this.document.text, this.store.format);
      if (!isRecord(file) || !isRecord(file.mcpServers))
        throw failure('InvalidConfig', 'Configuration does not match the supported schema.');
      const servers = file.mcpServers;
      const chosen: Array<{ slot: Record<string, unknown>; token: string }> = [];
      for (const slot of [
        ...(slots.gateway ? [file.gateway] : []),
        ...slots.servers.map((name) => servers[name]),
      ]) {
        if (!isRecord(slot) || typeof slot.token !== 'string')
          throw failure('InvalidConfig', 'These keys can no longer be moved; review them again.');
        chosen.push({ slot, token: slot.token });
      }
      for (const { slot, token } of chosen) {
        slot.tokenRef = await createKeyRef(this.keys, token);
        delete slot.token;
      }
      const text = editConfigDocument(this.document.text, file, this.store.format);
      const document = await this.saveWithRefresh(text, expectedRevision, false, signal);
      await this.apply(document, this.config, signal);
      this.logController('info', 'Keys were moved to Keychain.');
      return this.snapshot();
    });

  private async apply(document: ConfigDocument, next: GatewayConfig, signal: AbortSignal) {
    const prev = this.config?.gateway;
    const running = this.ingress?.running ?? false;
    this.document = document;
    this.config = next;
    this.configError = this.watchHealthy ? null : visible(failure('ConfigIO', WATCH_UNAVAILABLE));
    if (!running || this.pendingStops > 0) return;
    try {
      const ng = next.gateway;
      if (
        prev?.host !== ng.host ||
        prev?.port !== ng.port ||
        prev?.token !== ng.token ||
        JSON.stringify(prev?.allowedPeers) !== JSON.stringify(ng.allowedPeers)
      ) {
        await this.stopOwned();
        await this.startOwned(signal);
      } else await this.ingress?.reconcile(next);
    } catch (error) {
      this.report(visible(error));
      await this.stopOwned().catch(() => undefined);
    }
  }

  private async refresh(signal: AbortSignal) {
    let document: ConfigDocument | undefined;
    try {
      document = await this.store.read();
      if (document.revision === this.document.revision && !this.configError) return;
      const parsed = await this.parse(document.text);
      const next = this.validate(parsed.config);
      this.slotCache = { revision: document.revision, slots: parsed.slots };
      await this.apply(document, next, signal);
    } catch (error) {
      if (signal.aborted || isCancelled(error)) throw error;
      if (document) this.document = document;
      this.logController('error', error);
      this.configError = visible(error);
      this.logController('error', 'Invalid external configuration; listener stopped.');
      await this.stopOwned();
    }
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.validation.abort();
    this.cancelInterfaceRecovery();
    this.closePromise = this.serial(async () => {
      try {
        clearTimeout(this.watchTimer);
        this.watchTimer = undefined;
        this.watchHealthy = false;
        this.watcher?.close();
        this.watcher = undefined;
        await this.stopOwned();
      } finally {
        this.closed = true;
      }
    }).catch((error) => {
      this.closePromise = undefined;
      throw error;
    });
    return this.closePromise;
  }
}
