import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  isInitializeRequest,
  isJSONRPCRequest,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';

import { drained, spawnStdio, writeText } from '@mcp-gateway/core/adapter';
import { failure, sanitizeErrorText } from '@mcp-gateway/core/errors';
import {
  BACKEND_CAPACITY_ERROR,
  type BackendCalls,
  boundedBackendResponse,
  type ResourceLease,
  readBackendLines,
  releaseAfterCleanup,
  type WorkOwner,
  writeJsonRpcError,
} from '@mcp-gateway/core/limits';
import type { BackendProcesses } from '@mcp-gateway/core/process';
import type { LogLevel } from '@mcp-gateway/shared/types';

// Session-based MCP (2025-11-25 and earlier) for endpoints that opt in.
const SESSION_IDLE_MS = 60_000;
const PING_FIRST_MS = 5_000;
const PING_REPLY_MS = 30_000;
const MAX_CANCELLED_CALLS = 4;
const DUPLICATE_REQUEST_ERROR = {
  code: -32600,
  message: 'A request with this id is already in flight in this session.',
} as const;
const BACKEND_FAILURE = /^Child (exited|process failure|non-JSON)/;

export interface GatewayRequest extends IncomingMessage {
  body?: unknown;
}
export interface GatewayLogger {
  info(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}
export interface Command {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}
export interface Upstream {
  type: 'streamableHttp';
  url: URL;
  headers?: Record<string, string>;
}
export type Source =
  | { stdioCmd: Command; upstream?: never }
  | { upstream: Upstream; stdioCmd?: never };
export interface ChildrenOwner {
  readonly closing: boolean;
  readonly spawnOptions: SpawnOptions;
  own(child: ChildProcess): () => Promise<void>;
  track(stop: () => Promise<void>): () => Promise<void>;
}
export interface SessionMultiplexer {
  post(req: GatewayRequest, res: ServerResponse): Promise<void>;
  request(req: GatewayRequest, res: ServerResponse): Promise<void>;
}

type SessionLog = (level: LogLevel, args: unknown[], diagnose: boolean) => void;
type Peer = { write(message: JSONRPCMessage): void; stop(): Promise<void> };
type PeerOwner = {
  failure(kind: string, error: Error): void;
  exit(code: number | null, signal: string | null): void;
  message(message: JSONRPCMessage, line: string): void;
  nonJson(line: string): void;
  stderr(text: string): void;
  output(): Promise<void> | undefined;
};

const isRequestId = (v: unknown): v is string | number =>
  typeof v === 'string' || typeof v === 'number';

const sessionLogger = (log: SessionLog, ended: () => boolean): GatewayLogger => ({
  info: (...args) => log('info', args, false),
  debug: (...args) => log('debug', args, false),
  warn: (...args) => log('warn', args, false),
  error: (...args) =>
    log('error', args, !ended() && typeof args[0] === 'string' && BACKEND_FAILURE.test(args[0])),
});

const unrefTimeout = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return timer;
};

export const readWhile = (response: Response, wait: () => Promise<void> | undefined) => {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const held = new Response(
    new ReadableStream({
      async pull(controller) {
        await wait();
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    }),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );
  Object.defineProperties(held, {
    url: { value: response.url },
    redirected: { value: response.redirected },
  });
  return held;
};

class SessionLivenessProbe {
  private readonly idPrefix = `mcp-gateway-ping:${randomUUID()}:`;
  private nextId = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private closed = false;
  private revision = 0;
  private missed = 0;
  private activeRequests = 0;
  private answered = false;
  private lastActivity = 0;
  private firstProbe = false;

  constructor(
    private readonly send: (id: string) => Promise<void>,
    private readonly stale: () => void,
    private readonly logger: GatewayLogger,
  ) {}

  start() {
    if (this.active || this.closed) return false;
    this.active = true;
    this.missed = 0;
    this.firstProbe = true;
    this.lastActivity = Date.now();
    if (!this.activeRequests) this.schedule();
    return true;
  }

  stop() {
    this.active = false;
    this.resetTimer();
  }

  close() {
    this.closed = true;
    this.stop();
  }

  private resetTimer() {
    this.revision++;
    clearTimeout(this.timer);
  }

  private activity() {
    if (!this.active) return;
    this.missed = 0;
    this.lastActivity = Date.now();
    this.resetTimer();
    if (!this.activeRequests) this.schedule();
  }

  requestStarted() {
    this.activeRequests++;
    this.activity();
  }

  requestFinished() {
    if (this.activeRequests) this.activeRequests--;
    this.activity();
  }

  accept(message: JSONRPCMessage) {
    if (
      !('id' in message) ||
      'method' in message ||
      typeof message.id !== 'string' ||
      !message.id.startsWith(this.idPrefix)
    )
      return false;
    this.answered = true;
    this.activity();
    return true;
  }

  private schedule() {
    const revision = ++this.revision;
    clearTimeout(this.timer);
    this.timer = unrefTimeout(
      () => {
        if (this.active && this.revision === revision) this.probe();
      },
      this.firstProbe ? PING_FIRST_MS : SESSION_IDLE_MS,
    );
  }

  private probe() {
    this.firstProbe = false;
    const id = `${this.idPrefix}${++this.nextId}`;
    const revision = ++this.revision;
    this.logger.info('Sending session liveness ping');
    void this.send(id)
      .then(() => {
        if (this.active && this.revision === revision)
          this.timer = unrefTimeout(() => this.miss(revision), PING_REPLY_MS);
      })
      .catch((error) => {
        if (!this.active || this.revision !== revision) return;
        this.logger.error('Failed to send session liveness ping:', error);
        this.miss(revision);
      });
  }

  private miss(revision: number) {
    if (!this.active || this.revision !== revision) return;
    if (++this.missed < 2) return this.probe();
    if (!this.answered) {
      this.logger.info(
        'Client has not answered liveness pings; preserving session for compatibility',
      );
      return this.stop();
    }
    if (Date.now() - this.lastActivity < SESSION_IDLE_MS) return this.schedule();
    this.logger.info('Closing session after two unanswered liveness pings');
    this.stop();
    this.stale();
  }
}

class Session {
  id?: string;
  readonly transport: StreamableHTTPServerTransport;
  readonly probe: SessionLivenessProbe;
  readonly responses = new Set<ServerResponse>();
  readonly work: WorkOwner;
  private readonly pending = new Set<string | number>();
  private readonly progressOf = new Map<unknown, string | number>();
  private readonly cancelled = new Set<string | number>();
  private readonly logger: GatewayLogger;
  private peer!: Peer;
  private accessCount = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private transportClosed = false;
  private childStopped = false;
  private childFailed = false;
  private overloaded = false;

  constructor(
    private readonly sessions: Map<string, Session>,
    private readonly initRes: ServerResponse,
    private readonly calls: BackendCalls,
    private readonly log: SessionLog,
    private readonly localFailure: (error: unknown) => void,
    childrenClosing: () => boolean,
  ) {
    this.work = calls.owner();
    this.logger = sessionLogger(log, () => this.transportClosed || childrenClosing());
    this.transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        this.id = sessionId;
        this.sessions.set(sessionId, this);
        this.inc();
      },
    });
    this.probe = new SessionLivenessProbe(
      (id) => this.transport.send({ jsonrpc: '2.0', id, method: 'ping' }),
      () => {
        this.transport.close().catch((error) => {
          this.logger.error('Failed to close stale session:', error);
          this.stopChild();
        });
      },
      this.logger,
    );
  }

  attach(source: Source, owner: ChildrenOwner, logTraffic: boolean) {
    this.peer = startBackend(source, owner, this.logger, logTraffic, {
      failure: (_kind, err) => this.fail(err),
      exit: (code, signal) => {
        this.logger.error(`Child exited: code=${code}, signal=${signal}`);
        this.fail();
      },
      message: (msg, line) => this.fromChild(msg, line),
      nonJson: (line) => this.logger.error(`Child non-JSON: ${line}`),
      stderr: (text) => this.logger.error(`Child stderr: ${text}`),
      output: () => drained(this.responses),
    });
    this.transport.onmessage = (msg) => this.fromClient(msg);
    this.transport.onclose = () => {
      this.transportClosed = true;
      this.logger.info(
        `StreamableHttp connection closed (session ${this.id ?? '(uninitialized)'})`,
      );
      this.stopChild();
    };
    this.transport.onerror = (err) =>
      this.logger.error(`StreamableHttp error (session ${this.id ?? '(uninitialized)'}):`, err);
  }

  inc() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.accessCount++;
  }

  dec() {
    if (!this.id || !this.sessions.has(this.id) || this.accessCount <= 0) return;
    if (--this.accessCount > 0) return;
    const id = this.id;
    this.idleTimer = unrefTimeout(() => {
      this.sessions.delete(id);
      this.transport
        .close()
        .catch((err) => this.log('error', [`Failed to close timed-out session ${id}`, err], false));
    }, SESSION_IDLE_MS);
  }

  watch(res: ServerResponse, onDone?: () => void) {
    this.responses.add(res);
    let ended = false;
    const finish = () => {
      if (ended || !this.id) return;
      ended = true;
      this.dec();
      onDone?.();
    };
    res.once('finish', finish).once('close', () => {
      this.responses.delete(res);
      finish();
    });
  }

  private settle(requestId: string | number) {
    for (const [token, id] of this.progressOf) if (id === requestId) this.progressOf.delete(token);
    return this.pending.delete(requestId);
  }

  private fromChild(msg: JSONRPCMessage, line: string, fromBackend = true) {
    this.logger.info('Child → StreamableHttp:', line);
    if (!('method' in msg) && 'id' in msg && isRequestId(msg.id)) {
      if (fromBackend) {
        this.cancelled.delete(msg.id);
        this.calls.settle(this.work, msg.id);
      }
      this.settle(msg.id);
    }
    const own =
      'method' in msg && msg.method === 'notifications/progress'
        ? this.progressOf.get(
            (msg.params as { progressToken?: unknown } | undefined)?.progressToken,
          )
        : undefined;
    this.transport
      .send(msg, { relatedRequestId: own ?? this.pending.values().next().value })
      .catch((e) => this.logger.error('Failed to send to StreamableHttp', e));
  }

  private fromClient(msg: JSONRPCMessage) {
    if (this.probe.accept(msg)) return;
    if ('id' in msg && 'method' in msg) {
      const refused = this.calls.holds(this.work, msg.id)
        ? DUPLICATE_REQUEST_ERROR
        : !this.calls.admit(this.work, msg.id)
          ? BACKEND_CAPACITY_ERROR
          : undefined;
      if (refused) {
        const response: JSONRPCMessage = { jsonrpc: '2.0', id: msg.id, error: refused };
        return this.fromChild(response, JSON.stringify(response), false);
      }
      this.pending.add(msg.id);
      const token = (msg.params as { _meta?: { progressToken?: unknown } } | undefined)?._meta
        ?.progressToken;
      if (token !== undefined) this.progressOf.set(token, msg.id);
    }
    this.logger.info(`StreamableHttp → Child: ${JSON.stringify(msg)}`);
    this.peer.write(msg);
    if ('method' in msg && msg.method === 'notifications/cancelled') {
      const id = (msg.params as { requestId?: unknown } | undefined)?.requestId;
      if (!isRequestId(id)) return;
      if (this.calls.holds(this.work, id)) {
        this.cancelled.add(id);
        if (this.cancelled.size >= MAX_CANCELLED_CALLS && !this.overloaded) {
          this.overloaded = true;
          this.log('warn', ['Session: closed after too many unanswered cancelled calls.'], false);
          void Promise.resolve()
            .then(() => this.transport.close())
            .catch(this.localFailure);
        }
      }
      if (this.settle(id) && typeof this.transport.closeSSEStream === 'function')
        this.transport.closeSSEStream(id);
    }
  }

  private stopChild() {
    if (this.childStopped) return;
    this.childStopped = true;
    clearTimeout(this.idleTimer);
    if (this.id) this.sessions.delete(this.id);
    this.probe.close();
    void this.peer.stop();
  }

  private fail(err?: Error) {
    if (this.childFailed) return;
    this.childFailed = true;
    if (err) this.logger.error('Child process failure:', err);
    this.stopChild();
    const replies = [...this.pending].map((id) =>
      this.transport
        .send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'MCP server process failed' } })
        .catch((e) => this.logger.error('Failed to send child failure', e)),
    );
    this.pending.clear();
    void Promise.all(replies)
      .then(() => this.transport.close())
      .catch((e) => this.logger.error('Failed to close transport after child failure', e))
      .finally(() => {
        if (!this.initRes.writableEnded) this.initRes.destroy();
      });
  }
}

export const createSessions = (options: {
  source: Source;
  children: BackendProcesses;
  calls: BackendCalls;
  reserve: () => ResourceLease[];
  log: SessionLog;
  logTraffic?: boolean;
}): SessionMultiplexer => {
  const { source, children, calls, reserve, log, logTraffic = false } = options;
  const localFailure = (error: unknown) => log('error', [error], false);
  const sessions = new Map<string, Session>();

  const open = async (res: ServerResponse) => {
    if (children.closing) throw failure('Closed', 'The backend is closing.');
    const leases = reserve();
    const session = new Session(sessions, res, calls, log, localFailure, () => children.closing);
    const release = () => {
      for (const lease of leases) lease.release();
      calls.settleOwner(session.work);
    };
    let started = false;
    let ended = false;
    let cleanup: (() => Promise<void>) | undefined;
    const end = () => {
      ended = true;
      if (
        started &&
        (!res.writableFinished || res.statusCode >= 400 || !session.transport.sessionId)
      )
        void session.transport.close().catch(localFailure);
    };
    res.once('finish', end).once('close', end);
    try {
      await session.transport.start();
      started = true;
      if (children.closing || ended) throw failure('Closed', 'The request ended.');
      session.attach(
        source,
        leasedOwner(children, release, localFailure, (stop) => {
          cleanup = stop;
        }),
        logTraffic,
      );
      if (ended) end();
      return session;
    } catch (error) {
      res.off('finish', end).off('close', end);
      if (started) await session.transport.close();
      if (cleanup) await cleanup();
      else release();
      throw error;
    }
  };

  return {
    post: async (req, res) => {
      const sessionId = req.headers['mcp-session-id'];
      let session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      if (session) {
        const messages: unknown[] = Array.isArray(req.body) ? req.body : [req.body];
        const ids = messages.flatMap((m) => (isJSONRPCRequest(m) ? [m.id] : []));
        if (ids.length) {
          const active = session;
          res.once('close', () => {
            if (res.writableFinished || sessions.get(sessionId as string) !== active) return;
            for (const requestId of ids)
              if (calls.holds(active.work, requestId))
                active.transport.onmessage?.({
                  jsonrpc: '2.0',
                  method: 'notifications/cancelled',
                  params: { requestId, reason: 'The HTTP request ended before its reply.' },
                });
          });
        }
        session.probe.requestStarted();
        session.inc();
      } else if (!sessionId && isInitializeRequest(req.body)) {
        session = await open(res);
      } else {
        return writeJsonRpcError(
          res,
          sessionId ? 404 : 400,
          sessionId
            ? { code: -32001, message: 'Session not found' }
            : { code: -32000, message: 'Bad Request: No valid session ID provided' },
        );
      }
      session.watch(res, () => session.probe.requestFinished());
      await session.transport.handleRequest(req, res, req.body);
    },
    request: async (req, res) => {
      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId !== 'string' || !sessionId)
        return writeText(res, 400, 'Invalid or missing session ID');
      const session = sessions.get(sessionId);
      if (!session) return writeText(res, 404, 'Session not found');
      session.inc();
      if (req.method === 'GET' && session.probe.start()) {
        const stop = () => session.probe.stop();
        res.once('finish', stop).once('close', stop);
      }
      session.watch(res);
      await session.transport.handleRequest(req, res);
    },
  };
};

// Release happens only after confirmed process-group absence or upstream session cleanup.
const leasedOwner = (
  children: BackendProcesses,
  release: () => void,
  report: (error: unknown) => void,
  registered: (stop: () => Promise<void>) => void,
): ChildrenOwner => {
  const track = (stop: () => Promise<void>) => {
    const owned = children.track(() => releaseAfterCleanup(stop(), release));
    registered(owned);
    return owned;
  };
  return {
    get closing() {
      return children.closing;
    },
    spawnOptions: children.spawnOptions,
    own: (child) => {
      const stop = track(children.own(child));
      child.once('exit', () => void stop().catch(report));
      return stop;
    },
    track,
  };
};

const startBackend = (
  source: Source,
  children: ChildrenOwner,
  logger: GatewayLogger,
  logTraffic: boolean,
  owner: PeerOwner,
): Peer => {
  if (source.stdioCmd) {
    const child = spawnStdio(source.stdioCmd, children.spawnOptions, logTraffic, owner.stderr);
    const stop = children.own(child);
    child
      .on('error', (error) => owner.failure('process', error))
      .on('exit', (code, signal) => owner.exit(code, signal));
    child.stdin.on('error', (error) => owner.failure('stdin', error));
    child.stdout.on('error', (error) => owner.failure('stdout', error));
    readBackendLines(
      child.stdout,
      (line) => {
        if (!line.trim()) return;
        try {
          owner.message(JSON.parse(line), line);
        } catch {
          owner.nonJson(line);
        }
      },
      (error) => owner.failure('stdout', error),
      owner.output,
    );
    return {
      write: (message) => void child.stdin.write(`${JSON.stringify(message)}\n`),
      stop,
    };
  }
  const remote = source.upstream;
  let initializeId: string | number | undefined;
  let answered: (() => void) | undefined;
  const fail = (error: unknown) =>
    owner.failure('upstream', new Error(sanitizeErrorText(error, 'Upstream request failed.')));
  const transport = new StreamableHTTPClientTransport(remote.url, {
    requestInit: { headers: remote.headers },
    fetch: async (url, init) =>
      readWhile(
        boundedBackendResponse(await fetch(url, { ...init, redirect: 'error' }), fail),
        owner.output,
      ),
  });
  const stop = children.track(async () => {
    await Promise.race([
      transport
        .terminateSession()
        .catch((error) =>
          logger.error(
            'Session: failed to end the upstream session:',
            sanitizeErrorText(error, 'Upstream session termination failed.'),
          ),
        ),
      delay(2000, undefined, { ref: false }),
    ]);
    await transport.close();
  });
  transport.onmessage = (message) => {
    if ('id' in message && message.id === initializeId) {
      initializeId = undefined;
      if ('result' in message) {
        if (typeof message.result.protocolVersion !== 'string')
          return fail(new Error('Upstream initialization has no protocol version.'));
        transport.setProtocolVersion(message.result.protocolVersion);
      }
      answered?.();
    }
    owner.message(message, JSON.stringify(message));
  };
  transport.onerror = (error) =>
    logger.error('Session: upstream error:', sanitizeErrorText(error, 'Upstream error.'));
  transport.onclose = () => owner.exit(null, null);
  let ready = transport.start().catch(fail);
  return {
    write: (message) => {
      const sent = ready.then(() => transport.send(message));
      void sent.catch(fail);
      if (!isInitializeRequest(message) || !('id' in message)) return;
      initializeId = message.id;
      ready = Promise.all([
        sent,
        new Promise<void>((resolve) => {
          answered = resolve;
        }),
      ]).then(() => undefined, fail);
    },
    stop,
  };
};
