import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import { MIMEType } from 'node:util';

import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

export const MAX_BACKEND_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MAX_SSE_EVENT_BYTES = MAX_BACKEND_MESSAGE_BYTES;
export const REQUEST_BODY_TIMEOUT_MS = 30_000;
export const MAX_BACKEND_CALLS = 16;

export interface JsonRpcErrorBody {
  readonly code: number;
  readonly message: string;
}

export const writeJsonRpcError = (
  res: ServerResponse,
  status: number,
  { code, message }: JsonRpcErrorBody,
  id: string | number | null = null,
) => {
  if (res.headersSent || res.destroyed) return;
  const payload = Buffer.from(
    JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }),
    'utf8',
  );
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(payload.byteLength));
  res.end(payload);
};

export class BackendOutputLimitError extends Error {
  override readonly name = 'BackendOutputLimitError';
  constructor() {
    super('Backend message exceeds the 4 MiB limit.');
  }
}

/** Bound raw line storage before decoding or invoking either pinned JSON parser. */
export const readBackendLines = (
  stdout: Readable,
  deliver: (line: string) => void,
  fail: (error: Error) => void,
  output: () => Promise<void> | undefined,
) => {
  let buffer = Buffer.alloc(0);
  let length = 0;
  let failed = false;
  const stop = (error: unknown) => {
    if (failed) return;
    failed = true;
    stdout.off('data', data);
    stdout.pause();
    buffer = Buffer.alloc(0);
    length = 0;
    fail(error instanceof Error ? error : new Error('Backend output failed.'));
  };
  const data = (chunk: Buffer) => {
    if (failed) return;
    try {
      for (let start = 0; start < chunk.length; ) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        const size = length + end - start;
        if (size > MAX_BACKEND_MESSAGE_BYTES) throw new BackendOutputLimitError();
        if (size > buffer.length) {
          const grown = Buffer.alloc(
            Math.min(MAX_BACKEND_MESSAGE_BYTES, Math.max(size, buffer.length * 2, 16 * 1024)),
          );
          buffer.copy(grown, 0, 0, length);
          buffer = grown;
        }
        chunk.copy(buffer, length, start, end);
        length = size;
        if (newline < 0) break;
        const text = buffer.subarray(0, length).toString('utf8');
        length = 0;
        deliver(text.endsWith('\r') ? text.slice(0, -1) : text);
        start = newline + 1;
      }
      const held = output();
      if (held && !stdout.isPaused()) {
        stdout.pause();
        void held.then(() => !failed && stdout.resume(), stop);
      }
    } catch (error) {
      stop(error);
    }
  };
  stdout.on('data', data);
  stdout.once('close', () => {
    buffer = Buffer.alloc(0);
  });
};

export const boundedBackendResponse = (
  response: Response,
  onLimit?: (error: BackendOutputLimitError) => void,
) => {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const isSse = response.ok && type === 'text/event-stream';
  let bytes = 0;
  let lineBytes = 0;
  let afterCR = false;
  let cancelled = false;
  const trackChunk = (chunk: Uint8Array) => {
    if (!isSse) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BACKEND_MESSAGE_BYTES) throw new BackendOutputLimitError();
      return;
    }
    for (const byte of chunk) {
      if (afterCR && byte === 10) {
        afterCR = false;
        continue;
      }
      afterCR = byte === 13;
      if (byte === 10 || byte === 13) {
        if (lineBytes === 0) bytes = 0;
        lineBytes = 0;
      } else {
        lineBytes++;
        if (++bytes > MAX_SSE_EVENT_BYTES) throw new BackendOutputLimitError();
      }
    }
  };
  const cancelReader = async (reason: unknown) => {
    try {
      await reader.cancel(reason);
    } finally {
      reader.releaseLock();
    }
  };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (cancelled) return;
          if (next.done) {
            reader.releaseLock();
            return controller.close();
          }
          trackChunk(next.value);
          controller.enqueue(next.value);
        } catch (error) {
          let reported = error;
          try {
            await cancelReader(error);
          } catch (cleanup) {
            reported = new AggregateError([error, cleanup], 'Backend response cleanup failed.');
          }
          if (!cancelled) {
            controller.error(reported);
            if (error instanceof BackendOutputLimitError) onLimit?.(error);
          }
        }
      },
      async cancel(reason) {
        cancelled = true;
        await cancelReader(reason);
      },
    },
    { highWaterMark: 0 },
  );
  const { status, statusText, headers, url, redirected } = response;
  return Object.defineProperties(new Response(body, { status, statusText, headers }), {
    url: { value: url },
    redirected: { value: redirected },
  });
};

export type WorkOwner = object;

export const BACKEND_CAPACITY_ERROR = {
  code: 1001,
  message: 'Backend work capacity is exhausted. Retry when outstanding calls finish.',
} as const;

export class BackendCalls {
  private used = 0;
  private readonly owned = new Map<WorkOwner, Set<string | number>>();
  constructor(private readonly limit = MAX_BACKEND_CALLS) {}
  owner = () => Object.freeze({});
  holds = (owner: WorkOwner, id: string | number) => this.owned.get(owner)?.has(id) === true;

  admit(owner: WorkOwner, id: string | number) {
    let calls = this.owned.get(owner);
    if (calls?.has(id) || this.used >= this.limit) return false;
    if (!calls) {
      calls = new Set();
      this.owned.set(owner, calls);
    }
    calls.add(id);
    this.used++;
    return true;
  }

  settle(owner: WorkOwner, id: string | number) {
    const calls = this.owned.get(owner);
    if (!calls?.delete(id)) return false;
    this.used--;
    if (calls.size === 0) this.owned.delete(owner);
    return true;
  }

  settleOwner(owner: WorkOwner) {
    const calls = this.owned.get(owner);
    if (!calls) return 0;
    this.owned.delete(owner);
    this.used -= calls.size;
    return calls.size;
  }
}

export const releaseAfterCleanup = async <T>(cleanup: Promise<T>, release: () => void) => {
  const value = await cleanup;
  release();
  return value;
};

export interface ResourceLease {
  release(): void;
}

export class ResourceAdmission {
  private used = 0;
  constructor(private readonly limit: number) {}

  acquire(): ResourceLease | undefined {
    if (this.used >= this.limit) return undefined;
    this.used++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.used--;
      },
    };
  }
}

export class RequestBodyError extends Error {
  constructor(readonly status: 400 | 413 | 415) {
    super('Invalid MCP request body');
  }
}

export const readRequestBody = async (
  request: IncomingMessage,
  limit: number,
  signal: AbortSignal,
) => {
  try {
    const mime = new MIMEType(request.headers['content-type'] ?? '');
    if (
      mime.essence !== 'application/json' ||
      (mime.params.get('charset') ?? 'utf-8').toLowerCase() !== 'utf-8'
    )
      throw new Error();
  } catch {
    throw new RequestBodyError(415);
  }
  const bodySignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_BODY_TIMEOUT_MS)]);
  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const cleanup = () => {
      bodySignal.removeEventListener('abort', aborted);
      request.off('data', data).off('end', end).off('error', failed).off('close', aborted);
    };
    const failed = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const aborted = () => failed(new RequestBodyError(400));
    const data = (chunk: Buffer) => {
      length += chunk.length;
      if (length > limit) return failed(new RequestBodyError(413));
      chunks.push(chunk);
    };
    const end = () => {
      cleanup();
      resolve(Buffer.concat(chunks, length));
    };
    if (bodySignal.aborted || request.destroyed) return aborted();
    bodySignal.addEventListener('abort', aborted, { once: true });
    request.on('data', data).once('end', end).once('error', failed).once('close', aborted);
  });
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new RequestBodyError(400);
  }
  const items = Array.isArray(body) ? body : [body];
  if (!items.length) throw new RequestBodyError(400);
  const messages = items.map((item) => {
    const parsed = JSONRPCMessageSchema.safeParse(item);
    if (!parsed.success) throw new RequestBodyError(400);
    return parsed.data;
  });
  Object.assign(request, { body: Array.isArray(body) ? messages : messages[0] });
};
