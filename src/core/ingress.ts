import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

import {
  backendSummary,
  closeMount,
  createMount,
  type GatewayMount,
} from '@mcp-gateway/core/adapter';
import { effectiveServerToken, serverFingerprint } from '@mcp-gateway/core/config';
import { failure, visible } from '@mcp-gateway/core/errors';
import { ipv4Number } from '@mcp-gateway/core/ipv4';
import {
  BackendCalls,
  MAX_BACKEND_CALLS,
  RequestBodyError,
  ResourceAdmission,
  readRequestBody,
} from '@mcp-gateway/core/limits';
import { LogBuffer } from '@mcp-gateway/core/logs';
import {
  type CompiledPeerRange,
  compileAllowedPeers,
  peerAllowed,
  selectInterface,
  validateHostHeader,
  validateOriginHeader,
} from '@mcp-gateway/core/network';
import { checkEndpoint } from '@mcp-gateway/core/test-server';
import { SAFE_NAME } from '@mcp-gateway/shared/config-document';
import type {
  GatewayConfig,
  InterfaceChoice,
  ServerSnapshot,
  VisibleError,
} from '@mcp-gateway/shared/types';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_REQUESTS = 32;
const MAX_DELETE_CONCURRENCY_HEADROOM = 4;
const REQUEST_DEADLINE_MS = 30_000;
const MAX_REQUESTS_PER_MINUTE = 240;
const MAX_DELETE_RATE_HEADROOM = 16;
const MAX_AUTH_FAILURES_PER_MINUTE = 60;
const MAX_AUTH_FAILURE_PEERS = 256;
const MAX_SOCKETS_PER_PEER = 36;

type PeerKey = number | string;
type AuthFailureWindow = { start: number; count: number };
const peerKey = (address: string): PeerKey => ipv4Number(address) ?? address;

type Endpoint = {
  mount: GatewayMount;
  fingerprint: string;
  current: boolean;
  responses: Set<ServerResponse>;
  sessions: boolean;
};

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest();
export const tokenMatches = (actual: string, expected: string | undefined) => {
  const matches = timingSafeEqual(digest(actual), digest(expected ?? ''));
  return Boolean(expected) && actual.length > 0 && matches;
};
export type PreventIdleSleep = () => () => void;

const serverEntry = (servers: GatewayConfig['mcpServers'], name: string) =>
  Object.hasOwn(servers, name) ? servers[name] : undefined;
const rawHttpReply = (status: string) =>
  `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;

export class GatewayIngress {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly socketsByPeer = new Map<PeerKey, number>();
  private readonly authFailuresByPeer = new Map<PeerKey, AuthFailureWindow>();
  private readonly endpoints = new Map<string, Endpoint>();
  private readonly backendErrors = new Map<string, VisibleError>();
  private readonly closingMounts = new Map<string, GatewayMount>();
  private readonly admission = new ResourceAdmission(16);
  private readonly sessionAdmission = new ResourceAdmission(8);
  private readonly work = new BackendCalls(MAX_BACKEND_CALLS);
  private selected: InterfaceChoice;
  private allowedPeerRanges: readonly CompiledPeerRange[] | undefined;
  private active = 0;
  private rateStart = Date.now();
  private rateCount = 0;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private listenerStopped: Promise<void> | undefined;
  private releaseSleepAssertion?: () => void;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private check: { name: string; stop: AbortController } | undefined;

  private constructor(
    private config: GatewayConfig,
    private readonly report: (error: VisibleError) => void,
    private readonly logs: LogBuffer,
    private readonly onInterfaceLost?: (ingress: GatewayIngress) => void,
    private readonly preventIdleSleep?: PreventIdleSleep,
  ) {
    this.selected = selectInterface(config.gateway.host);
    this.allowedPeerRanges = compileAllowedPeers(config.gateway.allowedPeers);
    if (config.gateway.token) this.logs.registerSecrets([config.gateway.token]);
    this.server = createServer(
      { maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: REQUEST_DEADLINE_MS },
      (req, res) => this.handle(req, res),
    );
    Object.assign(this.server, {
      maxConnections: 64,
      maxRequestsPerSocket: 100,
      keepAliveTimeout: 5_000,
    });
    this.server
      .on('connection', (socket) => {
        const peer = socket.remoteAddress ?? '';
        if (!peerAllowed(peer, this.selected, this.allowedPeerRanges)) {
          socket.destroy();
          return;
        }
        const key = peerKey(peer);
        const peerCount = this.socketsByPeer.get(key) ?? 0;
        if (peerCount >= MAX_SOCKETS_PER_PEER) {
          socket.destroy();
          return;
        }
        this.socketsByPeer.set(key, peerCount + 1);
        this.sockets.add(socket);
        socket.once('close', () => {
          this.sockets.delete(socket);
          const remaining = (this.socketsByPeer.get(key) ?? 1) - 1;
          if (remaining <= 0) this.socketsByPeer.delete(key);
          else this.socketsByPeer.set(key, remaining);
        });
      })
      .on('upgrade', (req, socket) => {
        const { host, port } = this.config.gateway;
        const forbidden =
          !validateHostHeader(req.headers.host, host, port) ||
          !validateOriginHeader(req.headers.origin, host, port);
        socket.end(rawHttpReply(forbidden ? '403 Forbidden' : '405 Method Not Allowed'));
        socket.destroy();
      })
      .on('clientError', (_error, socket) => socket.end(rawHttpReply('400 Bad Request')))
      .on('error', (error) => {
        this.logs.append({ server: null, level: 'error', source: 'controller' }, [error]);
        if (!this.closed) {
          this.report(visible(failure('ListenerFailure', 'The listener reported an error.')));
          void this.close().catch((err) => this.report(visible(err)));
        }
      });
  }

  static async open(
    config: GatewayConfig,
    report: (error: VisibleError) => void,
    logs = new LogBuffer(),
    onInterfaceLost?: (ingress: GatewayIngress) => void,
    preventIdleSleep?: PreventIdleSleep,
  ) {
    const ingress = new GatewayIngress(config, report, logs, onInterfaceLost, preventIdleSleep);
    try {
      await ingress.reconcile(config);
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) =>
          reject(
            failure(
              'ListenerFailure',
              `The listener could not bind the selected address and port. ${backendSummary([error])}`,
            ),
          );
        ingress.server.once('error', failed);
        ingress.server.listen(config.gateway.port, config.gateway.host, () => {
          ingress.server.off('error', failed);
          resolve();
        });
      });
      ingress.syncSleepAssertion();
      ingress.monitor = setInterval(() => {
        try {
          ingress.selected = selectInterface(config.gateway.host);
        } catch {
          ingress.lostInterface();
        }
      }, 1_000).unref();
      return ingress;
    } catch (error) {
      await ingress.close();
      throw error;
    }
  }

  get running() {
    return !this.closed && this.server.listening;
  }
  get address() {
    return `http://${this.config.gateway.host}:${this.config.gateway.port}`;
  }

  snapshots(): ServerSnapshot[] {
    return Object.entries(this.config.mcpServers).map(([name, server]) => {
      const error = this.backendErrors.get(name);
      return {
        name,
        endpoint: `${this.address}/mcp/${name}`,
        enabled: !server.disabled,
        status: server.disabled
          ? 'disabled'
          : this.endpoints.has(name) && !this.closed
            ? 'mounted'
            : error
              ? 'error'
              : 'stopped',
        error: error ? { ...error } : null,
      };
    });
  }

  private lostInterface() {
    if (this.closed) return;
    this.report(
      visible(
        failure(
          'NetworkPolicy',
          'The selected interface is no longer assigned. The listener stopped and restarts when the address returns.',
        ),
      ),
    );
    this.onInterfaceLost?.(this);
    void this.close().catch((error) => this.report(visible(error)));
  }

  private syncSleepAssertion() {
    try {
      if (this.running && this.config.gateway.keepAwake) {
        if (!this.preventIdleSleep) throw new Error('Idle sleep control is unavailable.');
        this.releaseSleepAssertion ??= this.preventIdleSleep();
      } else {
        const release = this.releaseSleepAssertion;
        this.releaseSleepAssertion = undefined;
        release?.();
      }
    } catch (error) {
      this.logs.append({ server: null, level: 'warn', source: 'controller' }, [
        'Could not update idle sleep prevention:',
        error,
      ]);
    }
  }

  async reconcile(config: GatewayConfig) {
    if (this.closed) throw failure('Closed', 'The listener is closed.');
    const previous = this.config;
    this.config = config;
    this.allowedPeerRanges = compileAllowedPeers(config.gateway.allowedPeers);
    this.syncSleepAssertion();
    for (const name of this.backendErrors.keys())
      if (!Object.hasOwn(config.mcpServers, name)) this.backendErrors.delete(name);
    const stale = new Set<string>();
    for (const [name, endpoint] of this.endpoints) {
      const next = serverEntry(config.mcpServers, name);
      if (!next || next.disabled || endpoint.fingerprint !== serverFingerprint(next)) {
        endpoint.current = false;
        stale.add(name);
      }
    }
    const closing = new Map<string, Promise<void>>();
    for (const name of new Set([...stale, ...this.closingMounts.keys()]))
      closing.set(
        name,
        this.remove(name).catch((error) => {
          const visibleError = visible(error);
          const wanted = serverEntry(config.mcpServers, name);
          if (wanted && !wanted.disabled) this.backendErrors.set(name, visibleError);
          this.report(visibleError);
        }),
      );
    await Promise.all(
      Object.entries(config.mcpServers).map(async ([name, entry]) => {
        if (entry.disabled || this.endpoints.has(name)) return;
        const fingerprint = serverFingerprint(entry);
        const old = serverEntry(previous.mcpServers, name);
        const pending = closing.get(name);
        if (pending) {
          if (!stale.has(name) && old && !old.disabled && serverFingerprint(old) === fingerprint)
            return;
          await pending;
        }
        if (this.closed) throw failure('Closed', 'The listener is closed.');
        if (this.endpoints.has(name) || this.closingMounts.has(name)) return;
        this.backendErrors.delete(name);
        const mount = createMount(
          name,
          entry,
          (message) => {
            const error = visible(failure('BackendFailure', message));
            this.backendErrors.set(name, error);
            this.report(error);
          },
          this.admission,
          this.work,
          this.sessionAdmission,
          this.logs,
        );
        this.endpoints.set(name, {
          mount,
          fingerprint,
          current: true,
          responses: new Set(),
          sessions: entry.legacyProtocol === true,
        });
      }),
    );
    if (this.closed) throw failure('Closed', 'The listener is closed.');
  }

  async testServer(name: string) {
    const server = serverEntry(this.config.mcpServers, name);
    const endpoint = this.endpoints.get(name);
    if (!server || !endpoint || !this.running || !this.serves(name, endpoint))
      throw failure('BackendFailure', 'Start the gateway and this server, then test again.');
    if (this.check) throw failure('BackendFailure', 'Another server test is running.');
    const check = { name, stop: new AbortController() };
    this.check = check;
    try {
      return await checkEndpoint({
        url: new URL(`${this.address}/mcp/${name}`),
        token: effectiveServerToken(this.config.gateway, server),
        server,
        stopped: check.stop.signal,
        onDiagnostic: (level, values) =>
          this.logs.append({ server: name, level, source: 'controller' }, values),
      });
    } finally {
      if (this.check === check) this.check = undefined;
    }
  }

  private async remove(name: string) {
    if (this.check?.name === name) this.check.stop.abort();
    const endpoint = this.endpoints.get(name);
    if (endpoint) {
      endpoint.current = false;
      this.endpoints.delete(name);
      for (const response of endpoint.responses) response.destroy();
      this.closingMounts.set(name, endpoint.mount);
    }
    const mount = this.closingMounts.get(name);
    if (!mount) return;
    await closeMount(mount, (e) =>
      this.logs.append({ server: name, level: 'error', source: 'logger' }, [e]),
    );
    if (this.closingMounts.get(name) === mount) this.closingMounts.delete(name);
  }

  private serves = (name: string, endpoint: Endpoint) =>
    !this.closed && endpoint.current && this.endpoints.get(name) === endpoint;

  private rejectRequest(res: ServerResponse, status: number): null {
    res.statusCode = status;
    res.setHeader('Connection', 'close');
    if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
    res.end();
    return null;
  }

  private isAuthThrottled(peer: PeerKey, now: number) {
    const failures = this.authFailuresByPeer.get(peer);
    if (!failures) return false;
    if (now - failures.start >= 60_000) {
      this.authFailuresByPeer.delete(peer);
      return false;
    }
    return failures.count >= MAX_AUTH_FAILURES_PER_MINUTE;
  }

  private recordAuthFailure(peer: PeerKey, now: number) {
    const existing = this.authFailuresByPeer.get(peer);
    if (existing && now - existing.start < 60_000) {
      existing.count++;
      return;
    }
    if (existing) this.authFailuresByPeer.delete(peer);
    if (this.authFailuresByPeer.size >= MAX_AUTH_FAILURE_PEERS) {
      for (const [key, entry] of this.authFailuresByPeer) {
        if (now - entry.start >= 60_000) this.authFailuresByPeer.delete(key);
      }
      if (this.authFailuresByPeer.size >= MAX_AUTH_FAILURE_PEERS) {
        let victim: PeerKey | undefined;
        for (const [key, entry] of this.authFailuresByPeer) {
          if (entry.count < MAX_AUTH_FAILURES_PER_MINUTE) {
            victim = key;
            break;
          }
        }
        const drop = victim ?? this.authFailuresByPeer.keys().next().value;
        if (drop !== undefined) this.authFailuresByPeer.delete(drop);
      }
    }
    this.authFailuresByPeer.set(peer, { start: now, count: 1 });
  }

  private admitRequest(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.removeHeader('Access-Control-Allow-Origin');
    if (this.closed) return this.rejectRequest(res, 503);
    try {
      this.selected = selectInterface(this.config.gateway.host);
    } catch {
      this.rejectRequest(res, 503);
      this.lostInterface();
      return null;
    }
    const { host, port } = this.config.gateway;
    const peer = req.socket.remoteAddress ?? '';
    if (
      !peerAllowed(peer, this.selected, this.allowedPeerRanges) ||
      !validateHostHeader(req.headers.host, host, port) ||
      !validateOriginHeader(req.headers.origin, host, port)
    )
      return this.rejectRequest(res, 403);
    const peerId = peerKey(peer);
    const now = Date.now();
    if (this.isAuthThrottled(peerId, now)) return this.rejectRequest(res, 429);
    const auth = req.headers.authorization;
    const presented = typeof auth === 'string' && /^Bearer /i.test(auth) ? auth.slice(7) : '';
    const name = req.url?.startsWith('/mcp/') ? req.url.slice(5) : '';
    const target = SAFE_NAME.test(name) ? serverEntry(this.config.mcpServers, name) : undefined;
    const activeTarget = target && !target.disabled ? target : undefined;
    const expected = activeTarget
      ? effectiveServerToken(this.config.gateway, activeTarget)
      : this.config.gateway.token;
    if (!tokenMatches(presented, expected)) {
      this.recordAuthFailure(peerId, now);
      return this.rejectRequest(res, 401);
    }
    const endpoint = SAFE_NAME.test(name) ? this.endpoints.get(name) : undefined;
    if (!endpoint || !this.serves(name, endpoint)) return this.rejectRequest(res, 404);
    const methods = endpoint.sessions ? ['POST', 'GET', 'DELETE'] : ['POST'];
    if (!methods.includes(req.method ?? '')) {
      res.setHeader('Allow', methods.join(', '));
      return this.rejectRequest(res, 405);
    }
    const post = req.method === 'POST';
    const length = req.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES))
      return this.rejectRequest(res, 413);
    if (!post && (req.headers['transfer-encoding'] !== undefined || Number(length ?? 0) > 0))
      return this.rejectRequest(res, 400);
    if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')
      return this.rejectRequest(res, 415);
    if (now - this.rateStart >= 60_000) {
      this.rateStart = now;
      this.rateCount = 0;
    }
    const isControl = req.method === 'DELETE';
    const concurrencyCap = isControl
      ? MAX_CONCURRENT_REQUESTS + MAX_DELETE_CONCURRENCY_HEADROOM
      : MAX_CONCURRENT_REQUESTS;
    const rateCap = isControl
      ? MAX_REQUESTS_PER_MINUTE + MAX_DELETE_RATE_HEADROOM
      : MAX_REQUESTS_PER_MINUTE;
    if (this.active >= concurrencyCap || this.rateCount >= rateCap)
      return this.rejectRequest(res, 429);
    this.rateCount++;
    this.active++;
    return { name, endpoint, post, stream: req.method === 'GET' };
  }

  private handle(req: IncomingMessage, res: ServerResponse) {
    const admitted = this.admitRequest(req, res);
    if (!admitted) return;
    const { name, endpoint, post, stream } = admitted;
    const controller = new AbortController();
    const requestError = () => {
      controller.abort();
      res.destroy();
    };
    req.once('error', requestError).once('close', () => req.off('error', requestError));
    let finished = false;
    const timeout = setTimeout(() => {
      if (stream && res.headersSent) return;
      if (!res.headersSent) this.rejectRequest(res, 504);
      else res.destroy();
      controller.abort();
      req.destroy();
    }, REQUEST_DEADLINE_MS);
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      controller.abort();
      this.active--;
      endpoint.responses.delete(res);
    };
    endpoint.responses.add(res);
    res.once('finish', done).once('close', done);
    void (async () => {
      try {
        if (post) await readRequestBody(req, MAX_BODY_BYTES, controller.signal);
        if (finished || controller.signal.aborted || this.closed || !this.serves(name, endpoint))
          return;
        await endpoint.mount.handle(req, res);
      } catch (error) {
        if (finished || controller.signal.aborted) return;
        if (!(error instanceof RequestBodyError))
          this.logs.append({ server: name, level: 'error', source: 'controller' }, [error]);
        if (!res.headersSent)
          this.rejectRequest(res, error instanceof RequestBodyError ? error.status : 502);
        else res.destroy();
      }
    })();
  }

  close() {
    this.closePromise ??= this.closeOwned().catch((error) => {
      this.closePromise = undefined;
      throw error;
    });
    return this.closePromise;
  }

  private async closeOwned() {
    this.closed = true;
    this.syncSleepAssertion();
    this.check?.stop.abort();
    clearInterval(this.monitor);
    this.listenerStopped ??= new Promise<void>((resolve) =>
      this.server.listening ? this.server.close(() => resolve()) : resolve(),
    );
    for (const socket of this.sockets) socket.destroy();
    this.authFailuresByPeer.clear();
    const names = new Set([...this.endpoints.keys(), ...this.closingMounts.keys()]);
    const results = await Promise.allSettled([...names].map((name) => this.remove(name)));
    await this.listenerStopped;
    if (results.some((result) => result.status === 'rejected'))
      throw failure('ShutdownFailure', 'One or more backends did not close cleanly.');
  }
}
