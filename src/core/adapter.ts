import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants } from 'node:os';

import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  JSONRPCMessageSchema,
  type JSONRPCNotification,
  type JSONRPCRequest,
} from '@modelcontextprotocol/sdk/types.js';

import { failure } from '@mcp-gateway/core/errors';
import {
  BACKEND_CAPACITY_ERROR,
  type BackendCalls,
  type JsonRpcErrorBody,
  type ResourceAdmission,
  type ResourceLease,
  readBackendLines,
  releaseAfterCleanup,
  writeJsonRpcError,
} from '@mcp-gateway/core/limits';
import { LogBuffer } from '@mcp-gateway/core/logs';
import { BackendProcesses } from '@mcp-gateway/core/process';
import {
  type Command,
  createSessions,
  drained,
  type GatewayLogger,
  type GatewayRequest,
  spawnStdio,
} from '@mcp-gateway/core/sessions';
import { isRecord } from '@mcp-gateway/shared/config-document';
import type { LogLevel, StdioServerConfig } from '@mcp-gateway/shared/types';

export interface GatewayMount {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  close(): Promise<void>;
}

const SHUTDOWN_MS = 8_000;
export const MODERN_VERSION = '2026-07-28';
const CONTINUATION_TIMEOUT = 300_000;
const RETAINED_CHILD_LIMIT = 64;
const RETAINED_PROCESS_LIMIT = 4;
const FINISH_GRACE_MS = 5_000;
const HEADER_MISMATCH = -32020;
const SERVER_ERROR = -32000;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
const FRAMING_ERRORS = new Set([HEADER_MISMATCH, -32021, -32022]);
const PROCESS_FAILED = { code: INTERNAL_ERROR, message: 'MCP server process failed' };
const UNSUPPORTED_PROTOCOL_ERROR = {
  code: -32600,
  message: 'Only MCP protocol version 2026-07-28 is supported.',
};
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

const ENCODED_PREFIX = '=?base64?';
const ENCODED_SUFFIX = '?=';
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const isEncoded = (v: string) => v.startsWith(ENCODED_PREFIX) && v.endsWith(ENCODED_SUFFIX);

const decodedHeader = (value: string | undefined) => {
  if (value === undefined || !isEncoded(value)) return value;
  const payload = value.slice(ENCODED_PREFIX.length, -ENCODED_SUFFIX.length);
  if (!BASE64.test(payload)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(payload, 'base64'));
  } catch {
    return undefined;
  }
};

class HeaderMismatch extends Error {
  readonly code = HEADER_MISMATCH;
  constructor(readonly header: string) {
    super(`Request header ${header} does not match the request body`);
  }
}

type HeaderValue = (name: string) => string | undefined;

const headerValue =
  (req: IncomingMessage): HeaderValue =>
  (name) => {
    const h = req.headers[name];
    return Array.isArray(h) ? h.join(', ') : h;
  };

const requestIdOf = (body: unknown) => {
  const id = isRecord(body) ? body.id : undefined;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
};

const rejectWith = (
  req: GatewayRequest,
  res: ServerResponse,
  status: number,
  error: JsonRpcErrorBody,
) => writeJsonRpcError(res, status, error, requestIdOf(req.body));

const endStatus = (res: ServerResponse, status: number) => {
  res.statusCode = status;
  res.end();
};

const NAME_FIELDS = new Map([
  ['tools/call', 'name'],
  ['prompts/get', 'name'],
  ['resources/read', 'uri'],
]);

const validateModernHeaders = (message: JSONRPCMessage, header: HeaderValue) => {
  if (!('id' in message) || !('method' in message)) return;
  const params = isRecord(message.params) ? message.params : undefined;
  const meta = params && isRecord(params._meta) ? params._meta : undefined;
  const nameField = NAME_FIELDS.get(message.method);
  const mirrored: Array<[string, unknown]> = [
    ['mcp-protocol-version', meta?.['io.modelcontextprotocol/protocolVersion']],
    ['mcp-method', message.method],
    ...(nameField ? [['mcp-name', params?.[nameField]] as [string, unknown]] : []),
  ];
  for (const [key, expected] of mirrored)
    if (typeof expected === 'string' && decodedHeader(header(key)) !== expected)
      throw new HeaderMismatch(key);
};

const asRecord = (value: unknown) => (isRecord(value) ? value : {});

const mirrors = (field: Record<string, unknown>, value: unknown, received: string | undefined) =>
  field.type === 'integer' &&
  typeof value === 'number' &&
  received !== undefined &&
  /^-?\d+(\.\d+)?$/.test(received)
    ? Number(received) === value
    : received === String(value);

const validateToolHeaders = (schema: unknown, args: unknown, header: HeaderValue) => {
  const values = asRecord(args);
  for (const [key, property] of Object.entries(asRecord(asRecord(schema).properties))) {
    const field = asRecord(property);
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    const name = field['x-mcp-header'];
    if (typeof name === 'string' && value !== undefined && value !== null) {
      const headerName = `mcp-param-${name.toLowerCase()}`;
      if (!mirrors(field, value, decodedHeader(header(headerName))))
        throw new HeaderMismatch(headerName);
    }
    validateToolHeaders(field, value, header);
  }
};

const findToolSchema = async (
  name: string,
  page: (cursor?: string) => Promise<Record<string, unknown>>,
) => {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const result = await page(cursor);
    if (!Array.isArray(result.tools)) throw new Error('Invalid tools/list response');
    const tool = result.tools.find((item) => asRecord(item).name === name);
    if (tool) return asRecord(tool).inputSchema;
    cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error('Repeated tools/list cursor');
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  return undefined;
};

type ModernRoute = { readonly kind: 'modern'; readonly revision: string } & (
  | { readonly messageKind: 'request'; readonly message: JSONRPCRequest }
  | { readonly messageKind: 'notification'; readonly message: JSONRPCNotification }
);

type InboundRoute =
  | { readonly kind: 'legacy' }
  | {
      readonly kind: 'reject';
      readonly httpStatus: number;
      readonly code: number;
      readonly message: string;
    }
  | ModernRoute;

const stripOws = (v: string | undefined) => v?.replace(/^[\t ]+|[\t ]+$/g, '');
const rejectRoute = (code: number, message: string): InboundRoute => ({
  kind: 'reject',
  httpStatus: 400,
  code,
  message,
});

const classifyInbound = (req: GatewayRequest, value: HeaderValue): InboundRoute => {
  if ((req.method ?? '').toUpperCase() !== 'POST') return { kind: 'legacy' };
  const body = req.body;
  if (Array.isArray(body) || isJSONRPCResultResponse(body) || isJSONRPCErrorResponse(body))
    return { kind: 'legacy' };
  const isReq = isJSONRPCRequest(body);
  if (!isReq && !isJSONRPCNotification(body))
    return rejectRoute(-32600, 'Bad Request: the request body is not a valid JSON-RPC message');
  const headerVersion = stripOws(value('mcp-protocol-version'));
  const decodedVersion = decodedHeader(headerVersion);
  const headerMethod = stripOws(value('mcp-method'));
  const params = isRecord(body.params) ? body.params : undefined;
  const meta = params && isRecord(params._meta) ? params._meta : undefined;
  const checkNotif = (revision: string): InboundRoute =>
    revision >= MODERN_VERSION &&
    headerMethod !== undefined &&
    decodedHeader(headerMethod) !== body.method
      ? rejectRoute(HEADER_MISMATCH, 'Request header mcp-method does not match the request body')
      : {
          kind: 'modern',
          messageKind: 'notification',
          message: body as JSONRPCNotification,
          revision,
        };
  if (meta && Object.hasOwn(meta, 'io.modelcontextprotocol/protocolVersion')) {
    const claimed = meta['io.modelcontextprotocol/protocolVersion'];
    if (typeof claimed !== 'string' || !claimed.length)
      return rejectRoute(
        -32602,
        'Invalid _meta envelope for protocol revision 2026-07-28: io.modelcontextprotocol/protocolVersion: expected a protocol version string',
      );
    if (headerVersion !== undefined && decodedVersion !== claimed)
      return rejectRoute(
        HEADER_MISMATCH,
        'Request header mcp-protocol-version does not match the request body',
      );
    if (!isReq) return checkNotif(claimed);
    if (claimed === MODERN_VERSION) {
      const info = meta['io.modelcontextprotocol/clientInfo'];
      if (
        !isRecord(info) ||
        typeof info.name !== 'string' ||
        typeof info.version !== 'string' ||
        !isRecord(meta['io.modelcontextprotocol/clientCapabilities'])
      )
        return rejectRoute(-32602, 'Invalid _meta envelope for protocol revision 2026-07-28');
    }
    return { kind: 'modern', messageKind: 'request', message: body, revision: claimed };
  }
  if (decodedVersion !== undefined && decodedVersion >= MODERN_VERSION)
    return isReq
      ? rejectRoute(-32602, 'Modern request requires _meta envelope')
      : checkNotif(decodedVersion);
  return { kind: 'legacy' };
};

const admit = (req: GatewayRequest, res: ServerResponse, value: HeaderValue) => {
  const reject = (status: number, code: number, message: string) => {
    rejectWith(req, res, status, { code, message });
    return true;
  };
  const route = classifyInbound(req, value);
  if (route.kind === 'legacy') return false;
  if (!(value('content-type') ?? '').toLowerCase().includes('application/json'))
    return reject(415, SERVER_ERROR, 'Content-Type must be application/json');
  if (route.kind === 'reject') return reject(route.httpStatus, route.code, route.message);
  const accept = value('accept') ?? '';
  if (!accept.includes('application/json') || !accept.includes('text/event-stream'))
    return reject(406, SERVER_ERROR, 'Client must accept application/json and text/event-stream');
  try {
    validateModernHeaders(route.message, value);
  } catch (error) {
    return reject(400, HEADER_MISMATCH, error instanceof Error ? error.message : 'Header mismatch');
  }
  return route;
};

export interface ModernChild {
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  cleanedUp?: boolean;
  start(): Promise<void>;
  send(message: JSONRPCMessage): Promise<void>;
  hold(drained: Promise<void> | undefined): void;
  finish(): Promise<void>;
  close(): Promise<void>;
}

type ReusedChild = { child: ModernChild; state: unknown };

const detachChild = (child: ModernChild) => {
  child.onmessage = child.onerror = child.onclose = undefined;
};

interface FlowWaiter {
  readonly handle: string;
  readonly wake: (result: ReusedChild | undefined) => void;
}

interface RetainedFlow {
  child: ModernChild;
  handles: Set<string>;
  waiters: Set<FlowWaiter>;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export class RetainedChildren {
  private readonly entries = new Map<string, { flow: RetainedFlow; state: unknown }>();
  private readonly flows = new WeakMap<ModernChild, RetainedFlow>();
  private readonly activeFlows = new Set<RetainedFlow>();
  private readonly closing = new Set<Promise<void>>();
  private closed = false;

  constructor(
    private readonly options: {
      idleMs: number;
      limit: number;
      maxChildren: number;
      logger: GatewayLogger;
    },
  ) {}

  private claimFlow(handle: string, binding: { flow: RetainedFlow; state: unknown }): ReusedChild {
    const { flow } = binding;
    flow.busy = true;
    clearTimeout(flow.timer);
    detachChild(flow.child);
    this.entries.delete(handle);
    this.entries.set(handle, binding);
    this.activeFlows.delete(flow);
    this.activeFlows.add(flow);
    return { child: flow.child, state: binding.state };
  }

  private evictExcessChildren() {
    if (this.activeFlows.size <= this.options.maxChildren) return;
    for (const flow of [...this.activeFlows]) {
      if (this.activeFlows.size <= this.options.maxChildren) break;
      if (flow.busy || flow.waiters.size > 0) continue;
      this.activeFlows.delete(flow);
      void this.discard(flow.child);
    }
  }

  retain(state: unknown, child: ModernChild) {
    let flow = this.flows.get(child);
    if (!flow) {
      flow = { child, handles: new Set(), waiters: new Set(), busy: true };
      this.flows.set(child, flow);
    }
    this.activeFlows.delete(flow);
    this.activeFlows.add(flow);
    const handle = `sgw:${randomUUID()}`;
    flow.handles.add(handle);
    this.entries.set(handle, { flow, state });
    while (this.entries.size > this.options.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const previous = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (previous) {
        previous.flow.handles.delete(oldest);
        for (const waiter of [...previous.flow.waiters]) {
          if (waiter.handle === oldest) {
            previous.flow.waiters.delete(waiter);
            waiter.wake(undefined);
          }
        }
        if (!previous.flow.busy && previous.flow.handles.size === 0)
          void this.discard(previous.flow.child);
      }
    }
    this.evictExcessChildren();
    return handle;
  }

  async take(handle: string, signal?: AbortSignal) {
    const binding = this.entries.get(handle);
    if (!binding || this.closed || signal?.aborted) return undefined;
    const { flow } = binding;
    if (!flow.busy) return this.claimFlow(handle, binding);
    const granted = await new Promise<ReusedChild | undefined>((resolve) => {
      const onAbort = () => {
        flow.waiters.delete(waiter);
        resolve(undefined);
      };
      const waiter: FlowWaiter = {
        handle,
        wake: (result) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(result);
        },
      };
      flow.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    if (!granted) return undefined;
    if (this.closed || signal?.aborted) {
      await this.release(granted.child);
      return undefined;
    }
    return granted;
  }

  async release(child: ModernChild) {
    const flow = this.flows.get(child);
    if (this.closed || !flow || flow.handles.size === 0) {
      await this.discard(child);
      return false;
    }
    while (flow.waiters.size > 0) {
      const waiter = flow.waiters.values().next().value;
      if (!waiter) break;
      flow.waiters.delete(waiter);
      const binding = this.entries.get(waiter.handle);
      if (!binding || binding.flow !== flow) {
        waiter.wake(undefined);
        continue;
      }
      const granted = this.claimFlow(waiter.handle, binding);
      waiter.wake(granted);
      this.evictExcessChildren();
      return true;
    }
    flow.busy = false;
    clearTimeout(flow.timer);
    child.onmessage = () => {};
    child.onerror = child.onclose = () => void this.discard(child);
    flow.timer = setTimeout(() => void this.discard(child), this.options.idleMs);
    this.evictExcessChildren();
    return this.flows.has(child);
  }

  async discard(child: ModernChild) {
    const flow = this.flows.get(child);
    if (flow) {
      clearTimeout(flow.timer);
      for (const handle of flow.handles) this.entries.delete(handle);
      flow.handles.clear();
      this.flows.delete(child);
      this.activeFlows.delete(flow);
      for (const waiter of [...flow.waiters]) {
        flow.waiters.delete(waiter);
        waiter.wake(undefined);
      }
    }
    detachChild(child);
    const closing = child
      .close()
      .catch((e) => this.options.logger.error('Failed to close retained MCP child:', e));
    this.closing.add(closing);
    try {
      await closing;
    } finally {
      this.closing.delete(closing);
    }
  }

  async close() {
    this.closed = true;
    const children = new Set([...this.entries.values()].map((b) => b.flow.child));
    await Promise.all([...children].map((c) => this.discard(c)));
    await Promise.all(this.closing);
  }
}

class CapacityError extends Error {}

const CLIENT_TRANSPORT_ERRORS = new Set([
  'Modern HTTP transport error:',
  'Modern HTTP adapter error:',
  'Failed to send MCP error:',
]);
const clientCaused = (args: readonly unknown[]) =>
  (typeof args[0] === 'string' && CLIENT_TRANSPORT_ERRORS.has(args[0])) ||
  args.some((v) => v instanceof HeaderMismatch);

const statusForError = (code: number) =>
  code === METHOD_NOT_FOUND ? 404 : FRAMING_ERRORS.has(code) ? 400 : 200;

class ModernRequest {
  private awaitingReply = false;
  private retainedThisCall = false;
  private readonly message: JSONRPCMessage;
  private pendingQuery?: {
    id: string;
    resolve: (m: JSONRPCMessage) => void;
    reject: (error: Error) => void;
  };
  private readonly done = Promise.withResolvers<void>();
  private sse = false;
  private terminalDelivered = false;
  private failed = false;
  private stopPromise: Promise<void> | undefined;
  private readonly closed = () => void this.stop();

  constructor(
    private readonly at: {
      res: ServerResponse;
      route: ModernRoute;
      value: HeaderValue;
      releaseWork: () => void;
      reused?: ReusedChild;
      child: ModernChild;
      retained: RetainedChildren;
      active: Set<() => Promise<void>>;
      children: BackendProcesses;
      logger: GatewayLogger;
    },
  ) {
    const { route, reused, child } = at;
    if (reused && 'params' in route.message && isRecord(route.message.params)) {
      const { requestState: _, ...rest } = route.message.params;
      this.message = {
        ...route.message,
        params: reused.state !== undefined ? { ...rest, requestState: reused.state } : rest,
      };
    } else this.message = route.message;
    child.onerror = (error) => void this.fail(error);
    child.onclose = () => void this.fail(new Error('Child stdout closed'));
    child.onmessage = (message) => this.fromChild(message);
  }

  readonly stop = () => {
    if (!this.stopPromise) {
      this.at.res.off('close', this.closed);
      this.stopPromise = Promise.resolve()
        .then(() => this.cleanUp())
        .catch((e) => this.at.logger.error('Modern request cleanup failed:', e));
    }
    return this.stopPromise;
  };

  private writeSse(message: JSONRPCMessage) {
    try {
      this.at.res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    } catch (error) {
      this.at.logger.error(
        'Modern HTTP transport error:',
        new Error(`Failed to write to the response stream: ${String(error)}`),
      );
    }
  }

  private async cleanUp() {
    const { res, route, active, retained, child, logger } = this.at;
    if (route.messageKind === 'request' && !this.terminalDelivered) {
      this.terminalDelivered = true;
      if (!res.destroyed && !res.writableEnded) {
        if (this.sse) res.end();
        else {
          logger.error(
            'Modern HTTP adapter error:',
            new Error('Connection closed before a response was produced'),
          );
          writeJsonRpcError(
            res,
            500,
            { code: INTERNAL_ERROR, message: 'Internal server error' },
            route.message.id,
          );
        }
      }
      this.done.resolve();
    }
    const hadPendingQuery = this.pendingQuery !== undefined;
    if (this.pendingQuery) {
      const { reject } = this.pendingQuery;
      this.pendingQuery = undefined;
      reject(new Error('Request closed'));
    }
    try {
      if (!this.failed && !this.awaitingReply && !hadPendingQuery && this.retainedThisCall) {
        if (await retained.release(child)) this.at.releaseWork();
      } else await retained.discard(child);
    } finally {
      active.delete(this.stop);
    }
  }

  private sendOutbound(message: JSONRPCMessage, status = 200) {
    const { route, res, child, releaseWork, logger } = this.at;
    const isResponse = isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message);
    const requestId = route.messageKind === 'request' ? route.message.id : undefined;
    if (isResponse && requestId !== undefined && message.id === requestId) releaseWork();
    if (this.terminalDelivered || res.destroyed || res.writableEnded) return;
    if (requestId === undefined || (isResponse && message.id !== requestId)) {
      if (isResponse)
        logger.error(
          'Modern HTTP transport error:',
          new Error(`Received a response for an unknown request id: ${String(message.id)}`),
        );
      return;
    }
    if (isResponse) {
      this.terminalDelivered = true;
      if (this.sse) {
        this.writeSse(message);
        res.end();
      } else {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(message));
      }
      return this.done.resolve();
    }
    if (!this.sse) {
      this.sse = true;
      res.writeHead(200, SSE_HEADERS);
    }
    this.writeSse(message);
    child.hold(drained([res]));
  }

  private readonly fail = async (error: unknown) => {
    const { route, logger } = this.at;
    if (this.stopPromise || this.failed) return;
    this.failed = true;
    logger.error('MCP child request failed:', error);
    const mismatch = error instanceof HeaderMismatch;
    if (route.messageKind === 'request')
      this.sendOutbound(
        {
          jsonrpc: '2.0',
          id: route.message.id,
          error: mismatch ? { code: error.code, message: error.message } : PROCESS_FAILED,
        },
        mismatch ? 400 : 200,
      );
    await this.stop();
  };

  private fromChild(message: JSONRPCMessage) {
    const { route, child, retained } = this.at;
    if (this.stopPromise) return;
    if ('method' in message && 'id' in message)
      return void this.fail(new Error('Unexpected server request on a modern connection'));
    if (this.pendingQuery) {
      if ('id' in message && message.id === this.pendingQuery.id) {
        const resolve = this.pendingQuery.resolve;
        this.pendingQuery = undefined;
        resolve(message);
      }
      return;
    }
    let outbound = message;
    let status = 200;
    if ('id' in outbound && route.messageKind === 'request' && outbound.id === route.message.id) {
      if ('error' in outbound) status = statusForError(outbound.error.code);
      this.awaitingReply = false;
      if (
        'result' in outbound &&
        isRecord(outbound.result) &&
        outbound.result.resultType === 'input_required' &&
        (outbound.result.requestState === undefined ||
          typeof outbound.result.requestState === 'string')
      ) {
        this.retainedThisCall = true;
        outbound = {
          ...outbound,
          result: {
            ...outbound.result,
            requestState: retained.retain(outbound.result.requestState, child),
          },
        };
      }
    }
    this.sendOutbound(outbound, status);
  }

  private async listToolsPage(callMeta: unknown, cursor?: string) {
    if (this.stopPromise) throw new Error('Request closed');
    const id = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<JSONRPCMessage>();
    this.pendingQuery = { id, resolve, reject };
    const { progressToken: _, ...meta } = asRecord(callMeta);
    void this.at.child
      .send({
        jsonrpc: '2.0',
        id,
        method: 'tools/list',
        params: { _meta: meta, ...(cursor === undefined ? {} : { cursor }) },
      })
      .catch((error: unknown) => {
        if (this.pendingQuery?.id === id) this.pendingQuery = undefined;
        reject(error);
      });
    const result = await promise;
    if ('error' in result) throw new Error(`tools/list failed: ${result.error.message}`);
    if (!('result' in result) || !isRecord(result.result))
      throw new Error('Invalid tools/list response');
    return result.result;
  }

  private async dispatch() {
    const { route, reused, child, children, value } = this.at;
    if (this.stopPromise || children.closing) throw new Error('Gateway is shutting down');
    if (!reused) {
      await child.start();
      if (this.stopPromise) return child.close();
    }
    if (
      route.messageKind === 'request' &&
      'method' in this.message &&
      this.message.method === 'tools/call'
    ) {
      const params = asRecord(this.message.params);
      const name = typeof params.name === 'string' ? params.name : '';
      const schema = await findToolSchema(name, (c) => this.listToolsPage(params._meta, c));
      validateToolHeaders(schema, params.arguments, value);
    }
    if (this.stopPromise) return;
    this.awaitingReply = route.messageKind === 'request';
    await child.send(this.message);
    if (route.messageKind === 'notification') await child.finish();
  }

  async serve() {
    const { res, route, active } = this.at;
    active.add(this.stop);
    res.once('close', this.closed);
    if (res.destroyed) return this.stop();
    try {
      const dispatched = this.dispatch().catch(this.fail);
      if (route.messageKind === 'notification') {
        await dispatched;
        if (this.failed) writeJsonRpcError(res, 500, PROCESS_FAILED, null);
        else if (!res.headersSent && !res.destroyed) endStatus(res, 202);
      } else await this.done.promise;
    } finally {
      await this.stop();
    }
  }
}

export const createMount = (
  name: string,
  server: StdioServerConfig,
  onDiagnostic: (summary: string) => void,
  admission: ResourceAdmission,
  calls: BackendCalls,
  sessionAdmission: ResourceAdmission,
  logs = new LogBuffer(),
): GatewayMount => {
  let closing = false;
  const serverSecrets = [
    ...(server.token ? [server.token] : []),
    ...Object.values(server.env ?? {}),
  ];
  if (serverSecrets.length > 0) logs.registerSecrets?.(serverSecrets);
  const logTraffic = Boolean((server as { logTraffic?: boolean }).logTraffic);

  const capture = (level: LogLevel, args: unknown[], diagnose = true) => {
    const stderr = typeof args[0] === 'string' && args[0].startsWith('Child stderr:');
    logs.append({ server: name, level, source: stderr ? 'stderr' : 'logger' }, args);
    if (diagnose && !closing && level === 'error' && !stderr && !clientCaused(args))
      onDiagnostic(backendSummary(args));
  };
  const diagnostic = (...args: unknown[]) => capture('error', args);
  const logger: GatewayLogger = {
    info: (...args) => capture('info', args),
    error: diagnostic,
    debug: (...args) => capture('debug', args),
    warn: (...args) => capture('warn', args),
  };
  const cmd: Command = {
    command: server.command,
    args: server.args ?? [],
    env: server.env,
    cwd: server.cwd,
  };
  const children = new BackendProcesses(logger);
  const reserve = () => {
    if (children.closing) throw failure('Closed', 'The backend is closing.');
    const lease = admission.acquire();
    if (!lease) throw new CapacityError();
    return lease;
  };

  class LeasedStdio implements ModernChild {
    onmessage?: (message: JSONRPCMessage) => void;
    onerror?: (error: Error) => void;
    onclose?: () => void;
    cleanedUp = false;
    readonly close: () => Promise<void>;
    private closed = false;
    private child?: ChildProcessWithoutNullStreams;
    private stop?: () => Promise<void>;

    constructor(lease: ResourceLease) {
      this.close = children.track(() =>
        releaseAfterCleanup(
          (async () => {
            if (!this.closed) {
              this.closed = true;
              this.onclose?.();
            }
            await this.stop?.();
          })(),
          () => {
            lease.release();
            this.cleanedUp = true;
          },
        ),
      );
    }

    private reportFailure(label: string, error: unknown) {
      if (this.closed) return;
      logger.error(label, error);
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      void this.close();
    }

    async start() {
      const child = spawnStdio(cmd, children.spawnOptions, logTraffic, (text) =>
        logger.error(`Child stderr: ${text}`),
      );
      this.child = child;
      this.stop = children.own(child);
      const fail = (error: Error) => this.reportFailure('MCP child failed:', error);
      child.on('error', fail);
      child.stdin.on('error', fail);
      child.stdout.on('error', fail).on('end', () => fail(new Error('Child stdout closed')));
      child.on('exit', (code, signal) =>
        fail(new Error(`Child exited: code=${code}, signal=${signal}`)),
      );
      readBackendLines(
        child.stdout,
        (line) => {
          if (!line.trim()) return;
          try {
            this.onmessage?.(JSONRPCMessageSchema.parse(JSON.parse(line)));
          } catch {
            if (logTraffic) logger.error('Child non-JSON message:', line);
            else logger.error('Child non-JSON message suppressed to protect private data.');
          }
        },
        (error) => child.stdout.destroy(error),
        () => undefined,
      );
    }

    hold(drainedPromise: Promise<void> | undefined) {
      const stdout = this.child?.stdout;
      if (!stdout || !drainedPromise || stdout.isPaused()) return;
      stdout.pause();
      void drainedPromise.then(() => stdout.resume());
    }

    async send(message: JSONRPCMessage) {
      const child = this.child;
      if (this.closed || !child) throw new Error('MCP child is closed');
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(`${JSON.stringify(message)}\n`, (e) => (e ? reject(e) : resolve())),
      );
    }

    async finish() {
      const child = this.child;
      if (!child || this.closed || child.exitCode !== null || child.signalCode !== null) return;
      this.closed = true;
      await new Promise<void>((resolve, reject) => {
        const done = (code?: number | null) => {
          clearTimeout(timer);
          child.off('exit', done);
          if (typeof code === 'number' && code !== 0)
            reject(new Error(`Child exited: code=${code}`));
          else resolve();
        };
        const timer = setTimeout(() => done(), FINISH_GRACE_MS);
        child.once('exit', done);
        child.stdin.end();
      });
    }
  }

  try {
    const active = new Set<() => Promise<void>>();
    const retained = new RetainedChildren({
      idleMs: CONTINUATION_TIMEOUT,
      limit: RETAINED_CHILD_LIMIT,
      maxChildren: RETAINED_PROCESS_LIMIT,
      logger,
    });
    const sessions = server.legacyProtocol
      ? createSessions({
          cmd,
          children,
          calls,
          reserve: () => {
            const session = sessionAdmission.acquire();
            if (!session) throw new CapacityError();
            const resource = admission.acquire();
            if (!resource) {
              session.release();
              throw new CapacityError();
            }
            return [session, resource];
          },
          log: capture,
          logTraffic,
        })
      : undefined;

    const handlePost = async (req: GatewayRequest, res: ServerResponse) => {
      const value = headerValue(req);
      const route = admit(req, res, value);
      if (res.destroyed || res.writableEnded || children.closing) return;
      if (typeof route === 'boolean') {
        if (!route) {
          if (sessions) await sessions.post(req, res);
          else rejectWith(req, res, 400, UNSUPPORTED_PROTOCOL_ERROR);
        }
        return;
      }
      if (route.revision !== MODERN_VERSION || route.message.method === 'initialize')
        return rejectWith(req, res, 400, UNSUPPORTED_PROTOCOL_ERROR);
      const requestId = route.messageKind === 'request' ? route.message.id : undefined;
      const work = requestId === undefined ? undefined : calls.owner();
      if (work && requestId !== undefined && !calls.admit(work, requestId))
        return rejectWith(req, res, 429, BACKEND_CAPACITY_ERROR);
      let released = false;
      const releaseWork = () => {
        if (!work || released) return;
        released = true;
        calls.settleOwner(work);
      };
      let child: ModernChild | undefined;
      try {
        const continuation =
          route.messageKind === 'request' && isRecord(route.message.params)
            ? route.message.params.requestState
            : undefined;
        let reused: ReusedChild | undefined;
        if (typeof continuation === 'string' && continuation.startsWith('sgw:')) {
          const waiting = new AbortController();
          const abort = () => waiting.abort();
          res.once('close', abort);
          reused = await retained
            .take(continuation, waiting.signal)
            .finally(() => res.off('close', abort));
          if (!reused) {
            if (!res.destroyed)
              rejectWith(req, res, 400, {
                code: -32602,
                message: 'Continuation expired or backend unavailable',
              });
            return;
          }
        }
        child = reused?.child;
        if (!child) {
          let lease: ResourceLease | undefined;
          try {
            lease = reserve();
            child = new LeasedStdio(lease);
          } catch (error) {
            lease?.release();
            throw error;
          }
        }
        const request = new ModernRequest({
          res,
          route,
          value,
          releaseWork,
          reused,
          child,
          retained,
          active,
          children,
          logger,
        });
        await request.serve().finally(request.stop);
      } finally {
        if (!child || child.cleanedUp === true) releaseWork();
      }
    };

    return {
      handle: async (req, res) => {
        if (children.closing) return endStatus(res, 503);
        try {
          if (req.method === 'POST') return await handlePost(req as GatewayRequest, res);
          if (sessions && (req.method === 'GET' || req.method === 'DELETE'))
            return await sessions.request(req as GatewayRequest, res);
          endStatus(res, 405);
        } catch (error) {
          if (error instanceof CapacityError) return endStatus(res, 429);
          diagnostic(error);
          if (res.headersSent) res.destroy();
          else endStatus(res, 502);
        }
      },
      close: async () => {
        closing = true;
        await Promise.all([
          retained.close(),
          ...[...active].map((stop) => stop()),
          children.close(),
        ]);
      },
    };
  } catch (error) {
    diagnostic(error);
    throw failure('BackendFailure', 'The backend endpoint could not be created.');
  }
};

const ERROR_CODES = new Set(
  'ENOENT EACCES EPERM ECONNREFUSED ECONNRESET ETIMEDOUT EADDRINUSE ENOTFOUND'.split(' '),
);

const own = (value: object, key: string) => Object.getOwnPropertyDescriptor(value, key)?.value;

const exitSummary = (text: string) => {
  const exit = /^Child exited: code=(-?\d+|null), signal=(SIG[A-Z0-9]+|null)$/.exec(text);
  if (
    !exit ||
    (exit[1] !== 'null' && !(Number(exit[1]) >= -1 && Number(exit[1]) <= 255)) ||
    (exit[2] !== 'null' && !Object.hasOwn(constants.signals, exit[2]))
  )
    return undefined;
  return `Backend process exited (code ${exit[1]}, signal ${exit[2]}). Open Logs for details.`;
};

/** Only allowlisted codes and exit descriptions may enter status summaries. */
export const backendSummary = (args: readonly unknown[]) => {
  const pending = [...args];
  const seen = new Set<object>();
  for (let i = 0; i < Math.min(pending.length, 16); i++) {
    const value = pending[i];
    if (value && typeof value === 'object') {
      if (seen.has(value)) continue;
      seen.add(value);
      try {
        const cause = own(value, 'cause');
        if (cause) pending.push(cause);
        const code = own(value, 'code');
        if (typeof code === 'string' && ERROR_CODES.has(code))
          return `Backend failed (${code}). Check the executable, permissions or connection. Open Logs for details.`;
        const message = own(value, 'message');
        if (typeof message === 'string') {
          const exit = exitSummary(message);
          if (exit) return exit;
        }
      } catch {}
    } else if (typeof value === 'string') {
      const exit = exitSummary(value);
      if (exit) return exit;
    }
  }
  return 'A backend operation failed. Open Logs for details.';
};

const mountClosures = new WeakMap<GatewayMount, Promise<void>>();

export const closeMount = async (mount: GatewayMount, onFailure?: (error: unknown) => void) => {
  let completion = mountClosures.get(mount);
  if (!completion) {
    completion = Promise.resolve().then(() => mount.close());
    mountClosures.set(mount, completion);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      completion,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(failure('ShutdownFailure', 'Backend cleanup exceeded its deadline.')),
          SHUTDOWN_MS,
        );
      }),
    ]);
  } catch (error) {
    onFailure?.(error);
    throw failure('ShutdownFailure', 'Backend cleanup did not complete successfully.');
  } finally {
    clearTimeout(timer);
  }
};
