import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { MODERN_VERSION } from '@mcp-gateway/core/adapter';
import { isDisallowedUpstreamUrl, isHttpServer } from '@mcp-gateway/core/config';
import { failure } from '@mcp-gateway/core/errors';
import { boundedBackendResponse } from '@mcp-gateway/core/limits';
import type { HttpServerConfig, LogLevel, StdioServerConfig } from '@mcp-gateway/shared/types';

const CHECK_MS = 30_000;
const CLEANUP_MS = 2_000;
const REFUSALS = new Set([401, 403, 404, 405, 413, 415, 429, 503]);

type HandshakeReply = { status?: number; contentType?: string; code?: number; message?: string };

const errorDetail = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? error.cause.message : undefined;
  return cause && !error.message.includes(cause) ? `${error.message} (${cause})` : error.message;
};

const rpcCode = (error: unknown, reply: HandshakeReply) => {
  const thrown = (error as { code?: unknown } | null)?.code;
  return typeof thrown === 'number' ? thrown : reply.code;
};

const diagnosticSummary = (error: unknown, reply: HandshakeReply, timedOut: boolean) => {
  const details: string[] = [];
  if (timedOut) details.push('timed out after 30s');
  if (reply.status !== undefined) {
    details.push(
      reply.contentType && reply.contentType !== 'application/json'
        ? `HTTP ${reply.status}, ${reply.contentType}`
        : `HTTP ${reply.status}`,
    );
  }
  const code = rpcCode(error, reply);
  if (code !== undefined)
    details.push(reply.message ? `JSON-RPC ${code}: ${reply.message}` : `JSON-RPC ${code}`);
  else if (reply.message) details.push(reply.message);
  return [
    details.length ? `Server test failed (${details.join(', ')}):` : 'Server test failed:',
    errorDetail(error),
  ] as const;
};

const explainFailure = (
  error: unknown,
  server: StdioServerConfig | HttpServerConfig,
  reply: HandshakeReply,
  cancelled: boolean,
  timedOut: boolean,
) => {
  if (cancelled)
    return failure('Cancelled', 'The test stopped because the gateway or this server changed.');
  if (timedOut || reply.status === 504)
    return failure('BackendFailure', 'The server did not answer within 30 seconds. See Logs.');
  const code = rpcCode(error, reply);
  if (code === undefined && reply.status !== undefined && REFUSALS.has(reply.status))
    return failure(
      'ListenerFailure',
      reply.status === 403
        ? 'The gateway refused this Mac (HTTP 403). Check Allowed client ranges.'
        : `The gateway refused the test (HTTP ${reply.status}).`,
    );
  if (code === -32601 && !server.legacyProtocol)
    return failure(
      'BackendFailure',
      'The server does not support MCP 2026-07-28. Turn on Allow session-based clients, save, and test again.',
    );
  if (code === -32603) {
    const message = isHttpServer(server)
      ? 'The upstream server did not answer. Check Upstream URL and Headers. See Logs.'
      : Bun.which(server.command, {
            PATH: server.env?.PATH ?? process.env.PATH,
            cwd: server.cwd,
          }) === null
        ? 'The gateway could not find the program in Command. Enter its full path (run command -v <name> in Terminal), save, and test again.'
        : "The server stopped before it answered. If Command starts another program, add that program's folder to PATH in Environment, save, and test again. See Logs.";
    return failure('BackendFailure', message);
  }
  return failure('BackendFailure', 'The server did not complete the MCP handshake. See Logs.');
};

/** Sends the handshake a client would send, through the gateway's own route and policy. */
export const checkEndpoint = async ({
  url,
  token,
  server,
  stopped,
  onDiagnostic,
}: {
  url: URL;
  token: string;
  server: StdioServerConfig | HttpServerConfig;
  stopped: AbortSignal;
  onDiagnostic?: (level: LogLevel, values: readonly unknown[]) => void;
}) => {
  const upstreamUrl = isHttpServer(server) ? URL.parse(server.url) : null;
  if (isHttpServer(server) && !upstreamUrl)
    throw failure('InvalidConfig', 'An upstream URL is invalid.');
  if (isDisallowedUpstreamUrl(url) || (upstreamUrl && isDisallowedUpstreamUrl(upstreamUrl)))
    throw failure(
      'NetworkPolicy',
      'Link-local and cloud metadata upstream addresses are not allowed.',
    );

  const deadline = AbortSignal.timeout(CHECK_MS);
  const lifetime = AbortSignal.any([stopped, deadline]);
  const reply: HandshakeReply = {};
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1_000,
      maxReconnectionDelay: 1_000,
      reconnectionDelayGrowFactor: 1,
    },
    fetch: async (input, init) => {
      if (String(input) !== url.href) throw new Error('Unexpected check destination.');
      const limit =
        init?.method === 'DELETE'
          ? AbortSignal.any([stopped, AbortSignal.timeout(CLEANUP_MS)])
          : lifetime;
      const response = boundedBackendResponse(
        await fetch(input, {
          ...init,
          signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit,
          proxy: false,
          redirect: 'error',
        }),
      );
      if (init?.method !== 'POST' || reply.status !== undefined) return response;
      reply.status = response.status;
      reply.contentType = response.headers.get('content-type')?.split(';')[0]?.trim() || undefined;
      if (reply.contentType !== 'application/json') return response;
      const text = await response.text();
      try {
        const error = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null)
          ?.error;
        if (typeof error?.code === 'number') reply.code = error.code;
        if (typeof error?.message === 'string') reply.message = error.message;
      } catch {}
      return new Response(text, { status: response.status, headers: response.headers });
    },
  });
  const client = new Client(
    { name: 'mcp-gateway-check', version: '1.0.0' },
    {
      capabilities: {},
      versionNegotiation: {
        mode: server.legacyProtocol ? 'legacy' : { pin: MODERN_VERSION },
        probe: { timeoutMs: CHECK_MS, maxRetries: 0 },
      },
    },
  );
  let passed = false;
  try {
    await client.connect(transport, { timeout: CHECK_MS, signal: lifetime });
    const protocolVersion = client.getNegotiatedProtocolVersion();
    if (!protocolVersion) throw new Error('No protocol version was negotiated.');
    passed = true;
    return { protocolVersion };
  } catch (error) {
    if (!stopped.aborted)
      onDiagnostic?.('error', diagnosticSummary(error, reply, deadline.aborted));
    throw explainFailure(error, server, reply, stopped.aborted, deadline.aborted);
  } finally {
    if (passed && transport.sessionId) await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
};
