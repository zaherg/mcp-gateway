import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import * as os from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/client';

import { type GatewayMount, MODERN_VERSION } from '@mcp-gateway/core/adapter';
import { parseConfig, resolveKeys } from '@mcp-gateway/core/config';
import { McpGatewayController } from '@mcp-gateway/core/controller';
import { GatewayIngress, tokenMatches } from '@mcp-gateway/core/ingress';
import { LogBuffer } from '@mcp-gateway/core/logs';
import { checkEndpoint } from '@mcp-gateway/core/test-server';
import { isRecord } from '@mcp-gateway/shared/config-document';
import type { KeyStore, VisibleError } from '@mcp-gateway/shared/types';
import {
  expectAsyncGatewayError,
  expectGatewayError,
  registerTempDirLifecycle,
} from '../helpers/core';
import { closeServer, listen } from '../helpers/http-mount';

const GLOBAL_TOKEN = 'global-ingress-test-token-0123456789abcdef';
const BETA_TOKEN = 'beta-override-test-token-fedcba9876543210';

const activeControllers: McpGatewayController[] = [];
const activeIngresses: GatewayIngress[] = [];
const activeServers: Server[] = [];
const { makeTempDir } = registerTempDirLifecycle('bear-mcp-t060-02-');

const reservePort = async () => {
  const reservation = createServer();
  try {
    return await listen(reservation);
  } finally {
    await closeServer(reservation);
  }
};

const createTempConfigPath = async () => {
  const dir = await makeTempDir();
  return join(dir, 'mcp.json');
};

const waitFor = async (predicate: () => boolean, description: string, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for: ${description}`);
};

const createMemoryKeyStore = (options?: { failSet?: boolean; mismatchGet?: boolean }) => {
  const entries = new Map<string, string>();
  const store: KeyStore = {
    get: async (refs) => {
      const result = new Map<string, string>();
      for (const ref of refs) {
        const value = entries.get(ref);
        if (value !== undefined) {
          result.set(ref, options?.mismatchGet ? `${value}-corrupted` : value);
        }
      }
      return result;
    },
    set: async (ref, value) => {
      if (options?.failSet) throw new Error('Keychain access denied.');
      entries.set(ref, value);
    },
  };
  return { store, entries };
};

const readBodyJson = async (req: IncomingMessage): Promise<unknown> => {
  let text = '';
  for await (const chunk of req) text += chunk.toString();
  return text ? JSON.parse(text) : null;
};

const startMockServer = async (
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
) => {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  activeServers.push(server);
  return listen(server);
};

const MODERN_STDIO_SCRIPT = `
let buffer = "";
process.stdin.setEncoding("utf8");
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "server/discover") {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          supportedVersions: ["2026-07-28"],
          serverInfo: { name: "modern-fixture", version: "1.0.0" },
          capabilities: {},
        },
      });
    } else if (msg.method === "ping") {
      write({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.id !== undefined) {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found" },
      });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

interface RawHttpResponse {
  statusCode: number;
  statusLine: string;
  headers: Record<string, string>;
  body: string;
}

const sendRawHttp = (port: number, requestText: string): Promise<RawHttpResponse> =>
  new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) {
        reject(error);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const boundary = raw.indexOf('\r\n\r\n');
      const head = boundary >= 0 ? raw.slice(0, boundary) : raw;
      const body = boundary >= 0 ? raw.slice(boundary + 4) : '';
      const lines = head.split('\r\n');
      const statusLine = lines[0] ?? '';
      const statusCode = Number(statusLine.split(' ')[1] ?? 0);
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const sep = line.indexOf(':');
        if (sep < 0) continue;
        headers[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 1).trim();
      }
      resolve({ statusCode, statusLine, headers, body });
    };
    const timer = setTimeout(() => finish(new Error('Raw HTTP request timed out.')), 5_000);
    socket.once('error', (error) => finish(error));
    socket.on('data', (chunk) =>
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk),
    );
    socket.once('end', () => finish());
    socket.once('close', () => finish());
    socket.once('connect', () => {
      socket.write(requestText);
    });
  });

const buildConfig = (
  port: number,
  options?: {
    keepAwake?: boolean;
    mcpServers?: Record<string, unknown>;
  },
) =>
  resolveKeys(
    parseConfig(
      JSON.stringify({
        gateway: {
          host: '127.0.0.1',
          port,
          token: GLOBAL_TOKEN,
          ...(options?.keepAwake !== undefined ? { keepAwake: options.keepAwake } : {}),
        },
        mcpServers: options?.mcpServers ?? {
          alpha: {
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            legacyProtocol: false,
          },
          beta: {
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            token: BETA_TOKEN,
            legacyProtocol: true,
          },
          gamma: {
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            disabled: true,
          },
        },
      }),
      {},
    ),
    new Map(),
  );

afterEach(async () => {
  await Promise.all([
    ...activeControllers.splice(0).map((controller) => controller.close().catch(() => undefined)),
    ...activeIngresses.splice(0).map((ingress) => ingress.close().catch(() => undefined)),
    ...activeServers.splice(0).map((server) => closeServer(server).catch(() => undefined)),
  ]);
});

describe('tokenMatches', () => {
  test('returns true only when expected is non-empty and matches actual exactly', () => {
    expect(tokenMatches(GLOBAL_TOKEN, GLOBAL_TOKEN)).toBe(true);
    expect(tokenMatches('a', 'a')).toBe(true);
  });

  test('returns false for empty, undefined, or mismatched tokens', () => {
    expect(tokenMatches('', GLOBAL_TOKEN)).toBe(false);
    expect(tokenMatches(GLOBAL_TOKEN, undefined)).toBe(false);
    expect(tokenMatches(GLOBAL_TOKEN, '')).toBe(false);
    expect(tokenMatches('', '')).toBe(false);
    expect(tokenMatches('', undefined)).toBe(false);
    expect(tokenMatches(`${GLOBAL_TOKEN}x`, GLOBAL_TOKEN)).toBe(false);
    expect(tokenMatches(GLOBAL_TOKEN.slice(0, -1), GLOBAL_TOKEN)).toBe(false);
    expect(tokenMatches('secret-token-1', 'secret-token-2')).toBe(false);
    expect(tokenMatches('Secret-Token', 'secret-token')).toBe(false);
  });
});

describe('GatewayIngress admission guards and lifecycle', () => {
  test('enforces security headers, auth, per-server token overrides, host/origin, routes, methods, media types, and body limits', async () => {
    const port = await reservePort();
    const errors: VisibleError[] = [];
    const ingress = await GatewayIngress.open(buildConfig(port), (error) => errors.push(error));
    activeIngresses.push(ingress);

    expect(ingress.running).toBe(true);
    expect(ingress.address).toBe(`http://127.0.0.1:${port}`);

    const assertSecurityHeaders = (headers: Headers | Record<string, string>) => {
      const get = (name: string) =>
        headers instanceof Headers ? headers.get(name) : (headers[name.toLowerCase()] ?? null);
      expect(get('cache-control')).toBe('no-store');
      expect(get('x-content-type-options')).toBe('nosniff');
      expect(get('access-control-allow-origin')).toBeNull();
    };

    const fetchCases: Array<{
      label: string;
      path: string;
      method: string;
      headers?: Record<string, string>;
      body?: string;
      status: number;
      wwwAuthenticate?: string;
      allow?: string;
    }> = [
      {
        label: 'missing Authorization header',
        path: '/mcp/alpha',
        method: 'POST',
        status: 401,
        wwwAuthenticate: 'Bearer',
      },
      {
        label: 'non-Bearer Authorization header',
        path: '/mcp/alpha',
        method: 'POST',
        headers: { authorization: `Basic ${GLOBAL_TOKEN}` },
        status: 401,
        wwwAuthenticate: 'Bearer',
      },
      {
        label: 'global token rejected on server with token override',
        path: '/mcp/beta',
        method: 'POST',
        headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
        status: 401,
        wwwAuthenticate: 'Bearer',
      },
      {
        label: 'server override token rejected on global server',
        path: '/mcp/alpha',
        method: 'POST',
        headers: { authorization: `Bearer ${BETA_TOKEN}` },
        status: 401,
        wwwAuthenticate: 'Bearer',
      },
      {
        label: 'foreign Origin header rejected with 403',
        path: '/mcp/alpha',
        method: 'POST',
        headers: {
          authorization: `Bearer ${GLOBAL_TOKEN}`,
          origin: 'http://evil.example.com',
        },
        status: 403,
      },
      {
        label: 'unknown server route returns 404',
        path: '/mcp/unknown',
        method: 'POST',
        headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
        status: 404,
      },
      {
        label: 'non-MCP route returns 404',
        path: '/other',
        method: 'POST',
        headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
        status: 404,
      },
      {
        label: 'disabled server returns 404',
        path: '/mcp/gamma',
        method: 'POST',
        headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
        status: 404,
      },
      {
        label: 'unsafe route name returns 404',
        path: '/mcp/bad/name',
        method: 'POST',
        headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
        status: 404,
      },
      {
        label: 'GET on stateless endpoint returns 405 Allow: POST',
        path: '/mcp/alpha',
        method: 'GET',
        headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
        status: 405,
        allow: 'POST',
      },
      {
        label: 'PATCH on session endpoint returns 405 Allow: POST, GET, DELETE',
        path: '/mcp/beta',
        method: 'PATCH',
        headers: { authorization: `bearer ${BETA_TOKEN}` },
        status: 405,
        allow: 'POST, GET, DELETE',
      },
      {
        label: 'non-JSON Content-Type returns 415',
        path: '/mcp/alpha',
        method: 'POST',
        headers: {
          authorization: `Bearer ${GLOBAL_TOKEN}`,
          'content-type': 'text/plain',
        },
        body: 'hello',
        status: 415,
      },
    ];

    for (const tc of fetchCases) {
      const res = await fetch(`http://127.0.0.1:${port}${tc.path}`, {
        method: tc.method,
        headers: tc.headers,
        body: tc.body,
      });
      expect(res.status).toBe(tc.status);
      if (tc.wwwAuthenticate) expect(res.headers.get('www-authenticate')).toBe(tc.wwwAuthenticate);
      if (tc.allow) expect(res.headers.get('allow')).toBe(tc.allow);
      assertSecurityHeaders(res.headers);
    }

    const oversizedLength = 4 * 1024 * 1024 + 1;
    const rawCases: Array<{
      label: string;
      lines: string[];
      status: number;
      checkSecurityHeaders?: boolean;
    }> = [
      {
        label: 'DNS-rebinding Host header rejected with 403',
        lines: [
          'POST /mcp/alpha HTTP/1.1',
          'Host: evil.example.com',
          `Authorization: Bearer ${GLOBAL_TOKEN}`,
          'Connection: close',
          '',
          '',
        ],
        status: 403,
        checkSecurityHeaders: true,
      },
      {
        label: 'HTTP upgrade with mismatched Host rejected with 403',
        lines: [
          'GET /mcp/alpha HTTP/1.1',
          'Host: evil.example.com',
          'Connection: Upgrade',
          'Upgrade: websocket',
          '',
          '',
        ],
        status: 403,
      },
      {
        label: 'HTTP upgrade with foreign Origin rejected with 403',
        lines: [
          'GET /mcp/alpha HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Origin: http://evil.example.com',
          'Connection: Upgrade',
          'Upgrade: websocket',
          '',
          '',
        ],
        status: 403,
      },
      {
        label: 'HTTP upgrade with valid Host rejected with 405',
        lines: [
          'GET /mcp/alpha HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          '',
          '',
        ],
        status: 405,
      },
      {
        label: 'Content-Encoding: gzip rejected with 415',
        lines: [
          'POST /mcp/alpha HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          `Authorization: Bearer ${GLOBAL_TOKEN}`,
          'Content-Encoding: gzip',
          'Content-Type: application/json',
          'Content-Length: 2',
          'Connection: close',
          '',
          '{}',
        ],
        status: 415,
        checkSecurityHeaders: true,
      },
      {
        label: 'GET with non-zero Content-Length rejected with 400',
        lines: [
          'GET /mcp/beta HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          `Authorization: Bearer ${BETA_TOKEN}`,
          'Content-Length: 5',
          'Connection: close',
          '',
          'hello',
        ],
        status: 400,
        checkSecurityHeaders: true,
      },
      {
        label: 'GET with Transfer-Encoding: chunked rejected with 400',
        lines: [
          'GET /mcp/beta HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          `Authorization: Bearer ${BETA_TOKEN}`,
          'Transfer-Encoding: chunked',
          'Connection: close',
          '',
          '0\r\n\r\n',
        ],
        status: 400,
      },
      {
        label: 'Content-Length exceeding 4 MiB rejected with 413',
        lines: [
          'POST /mcp/alpha HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          `Authorization: Bearer ${GLOBAL_TOKEN}`,
          'Content-Type: application/json',
          `Content-Length: ${oversizedLength}`,
          'Connection: close',
          '',
          '',
        ],
        status: 413,
        checkSecurityHeaders: true,
      },
    ];

    for (const tc of rawCases) {
      const rawRes = await sendRawHttp(port, tc.lines.join('\r\n'));
      expect(rawRes.statusCode).toBe(tc.status);
      if (tc.checkSecurityHeaders) assertSecurityHeaders(rawRes.headers);
    }

    expect(errors).toEqual([]);
  });

  test('enforces 32-request concurrency limit (429 on 33rd request), clientError 400 on malformed raw HTTP, and testServer guards', async () => {
    const port = await reservePort();
    const errors: VisibleError[] = [];
    const ingress = await GatewayIngress.open(
      buildConfig(port, {
        mcpServers: {
          alpha: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            legacyProtocol: true,
          },
          disabledServer: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            disabled: true,
          },
        },
      }),
      (error) => errors.push(error),
    );
    activeIngresses.push(ingress);

    // Malformed raw HTTP triggers server.on('clientError') -> 400 Bad Request
    const malformed = await sendRawHttp(port, 'BAD HTTP\r\n\r\n');
    expect(malformed.statusCode).toBe(400);
    expect(malformed.statusLine).toContain('400 Bad Request');

    // Sending 32 raw HTTP POST headers with Content-Length: 2 without body bytes keeps all 32 requests in readRequestBody() right after admitRequest() increments this.active to 32
    const heldSockets = await Promise.all(
      Array.from(
        { length: 32 },
        () =>
          new Promise<ReturnType<typeof createConnection>>((resolve, reject) => {
            const socket = createConnection({ host: '127.0.0.1', port });
            socket.once('error', reject);
            socket.once('connect', () => {
              socket.write(
                [
                  'POST /mcp/alpha HTTP/1.1',
                  `Host: 127.0.0.1:${port}`,
                  `Authorization: Bearer ${GLOBAL_TOKEN}`,
                  'Content-Type: application/json',
                  'Content-Length: 2',
                  '',
                  '',
                ].join('\r\n'),
              );
              resolve(socket);
            });
          }),
      ),
    );

    try {
      await waitFor(
        () => (ingress as unknown as { active: number }).active === 32,
        '32 active requests in GatewayIngress',
      );

      // 33rd request immediately receives HTTP 429
      const overflowRes = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${GLOBAL_TOKEN}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      expect(overflowRes.status).toBe(429);
    } finally {
      for (const socket of heldSockets) socket.destroy();
    }

    await waitFor(
      () => (ingress as unknown as { active: number }).active === 0,
      'held requests to settle back to 0 active',
    );

    // Subsequent requests after releasing the 32 held slots succeed (not 429)
    const afterRelease = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${GLOBAL_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(afterRelease.status).not.toBe(429);

    // ingress.testServer guards: missing or disabled server
    await expectAsyncGatewayError(
      () => ingress.testServer('missing-server'),
      'BackendFailure',
      'Start the gateway and this server, then test again.',
    );
    await expectAsyncGatewayError(
      () => ingress.testServer('disabledServer'),
      'BackendFailure',
      'Start the gateway and this server, then test again.',
    );

    // Concurrent testServer lock and mid-test abort on ingress.close()
    const markerDir = await makeTempDir();
    const startedMarker = join(markerDir, 'started.marker');
    const hangingScript = `require("node:fs").writeFileSync(${JSON.stringify(startedMarker)}, "1"); setInterval(() => {}, 1000);`;

    await ingress.reconcile(
      buildConfig(port, {
        mcpServers: {
          alpha: {
            command: process.execPath,
            args: ['-e', hangingScript],
            legacyProtocol: false,
          },
        },
      }),
    );

    const firstTest = ingress.testServer('alpha');
    const deadline = Date.now() + 5_000;
    while (true) {
      const exists = await fs
        .stat(startedMarker)
        .then(() => true)
        .catch(() => false);
      if (exists) break;
      if (Date.now() > deadline) throw new Error('Timed out waiting for hanging server to start.');
      await Bun.sleep(10);
    }

    // While one testServer is in flight, a second concurrent testServer rejects
    await expectAsyncGatewayError(
      () => ingress.testServer('alpha'),
      'BackendFailure',
      'Another server test is running.',
    );

    // Closing ingress while testServer is in flight aborts the test signal with Cancelled
    const closePromise = ingress.close();
    await expectAsyncGatewayError(
      () => firstTest,
      'Cancelled',
      'The test stopped because the gateway or this server changed.',
    );
    await closePromise;
  });

  test('reconcile updates endpoints, toggles keepAwake sleep assertion, and restart validates enabled servers', async () => {
    const port = await reservePort();
    const errors: VisibleError[] = [];
    const logs = new LogBuffer();
    let acquired = 0;
    let released = 0;
    const preventIdleSleep = () => {
      acquired++;
      let done = false;
      return () => {
        if (done) throw new Error('Sleep assertion released twice.');
        done = true;
        released++;
      };
    };

    const initialConfig = buildConfig(port, { keepAwake: false });
    const ingress = await GatewayIngress.open(
      initialConfig,
      (error) => errors.push(error),
      logs,
      undefined,
      preventIdleSleep,
    );
    activeIngresses.push(ingress);

    expect(acquired).toBe(0);
    expect(released).toBe(0);
    expect(ingress.snapshots().map((s) => [s.name, s.status])).toEqual([
      ['alpha', 'mounted'],
      ['beta', 'mounted'],
      ['gamma', 'disabled'],
    ]);

    // Turn on keepAwake, disable alpha, and add delta
    const updatedConfig = buildConfig(port, {
      keepAwake: true,
      mcpServers: {
        alpha: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          disabled: true,
        },
        beta: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          token: BETA_TOKEN,
          legacyProtocol: true,
        },
        delta: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        },
      },
    });
    await ingress.reconcile(updatedConfig);

    expect(acquired).toBe(1);
    expect(released).toBe(0);
    expect(ingress.snapshots().map((s) => [s.name, s.status])).toEqual([
      ['alpha', 'disabled'],
      ['beta', 'mounted'],
      ['delta', 'mounted'],
    ]);

    // Disabled alpha now returns 404; newly mounted delta is active (GET -> 405)
    const alphaRes = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'GET',
      headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
    });
    expect(alphaRes.status).toBe(404);

    const deltaRes = await fetch(`http://127.0.0.1:${port}/mcp/delta`, {
      method: 'GET',
      headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
    });
    expect(deltaRes.status).toBe(405);
    expect(deltaRes.headers.get('allow')).toBe('POST');

    // Reconciling again with keepAwake still true does not re-acquire
    await ingress.reconcile(updatedConfig);
    expect(acquired).toBe(1);
    expect(released).toBe(0);

    // Turning keepAwake off releases the assertion
    const sleepOffConfig = buildConfig(port, {
      keepAwake: false,
      mcpServers: updatedConfig.mcpServers,
    });
    await ingress.reconcile(sleepOffConfig);
    expect(acquired).toBe(1);
    expect(released).toBe(1);

    // Turning keepAwake back on and closing releases the assertion on close
    await ingress.reconcile(updatedConfig);
    expect(acquired).toBe(2);
    expect(released).toBe(1);

    await ingress.close();
    expect(ingress.running).toBe(false);
    expect(released).toBe(2);

    await expectAsyncGatewayError(
      () => ingress.reconcile(updatedConfig),
      'Closed',
      'The listener is closed.',
    );
    expect(errors).toEqual([]);
  });
});

describe('checkEndpoint', () => {
  test('succeeds against a live 2026-07-28 endpoint and a legacy 2025-03-26 session endpoint', async () => {
    const seenAuth: string[] = [];
    const modernPort = await startMockServer(async (req, res) => {
      seenAuth.push(req.headers.authorization ?? '');
      const message = await readBodyJson(req);
      if (isRecord(message) && message.method === 'server/discover') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              supportedVersions: [MODERN_VERSION],
              serverInfo: { name: 'modern-test', version: '1.0.0' },
              capabilities: {},
            },
          }),
        );
        return;
      }
      res.writeHead(400).end();
    });

    const modernResult = await checkEndpoint({
      url: new URL(`http://127.0.0.1:${modernPort}/mcp/modern`),
      token: GLOBAL_TOKEN,
      server: { command: process.execPath, legacyProtocol: false },
      stopped: new AbortController().signal,
    });
    expect(modernResult).toEqual({ protocolVersion: MODERN_VERSION });
    expect(seenAuth).toEqual([`Bearer ${GLOBAL_TOKEN}`]);

    let terminatedSession = false;
    const legacyPort = await startMockServer(async (req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405).end();
        return;
      }
      if (req.method === 'DELETE') {
        if (req.headers['mcp-session-id'] === 'session-legacy-1') terminatedSession = true;
        res.writeHead(204).end();
        return;
      }
      const message = await readBodyJson(req);
      if (isRecord(message) && message.method === 'initialize') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': 'session-legacy-1',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              serverInfo: { name: 'legacy-test', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (isRecord(message) && message.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(400).end();
    });

    const legacyResult = await checkEndpoint({
      url: new URL(`http://127.0.0.1:${legacyPort}/mcp/legacy`),
      token: BETA_TOKEN,
      server: { command: process.execPath, legacyProtocol: true },
      stopped: new AbortController().signal,
    });
    expect(legacyResult).toEqual({ protocolVersion: '2025-03-26' });
    expect(terminatedSession).toBe(true);
  });

  test('explains -32601, -32603 (missing binary vs existing binary), gateway HTTP refusals, 504 timeout, fallback handshake failures, and pre-aborted signals', async () => {
    // -32601 METHOD_NOT_FOUND when legacyProtocol: false
    const methodNotFoundPort = await startMockServer(async (req, res) => {
      const message = await readBodyJson(req);
      const id = isRecord(message) ? (message.id ?? null) : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found' },
        }),
      );
    });

    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${methodNotFoundPort}/mcp/old`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath, legacyProtocol: false },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      'The server does not support MCP 2026-07-28. Turn on Allow session-based clients, save, and test again.',
    );

    // -32603 PROCESS_FAILED through a live GatewayIngress for missing binary vs existing binary
    const gatewayPort = await reservePort();
    const errors: VisibleError[] = [];
    const ingress = await GatewayIngress.open(
      buildConfig(gatewayPort, {
        mcpServers: {
          missingBin: {
            command: 'definitely-not-a-real-binary-t056-03',
            args: [],
            legacyProtocol: false,
          },
          exitsImmediately: {
            command: process.execPath,
            args: ['-e', 'process.exit(1)'],
            legacyProtocol: false,
          },
        },
      }),
      (error) => errors.push(error),
    );
    activeIngresses.push(ingress);

    await expectAsyncGatewayError(
      () => ingress.testServer('missingBin'),
      'BackendFailure',
      'The gateway could not find the program in Command. Enter its full path (run command -v <name> in Terminal), save, and test again.',
    );

    await expectAsyncGatewayError(
      () => ingress.testServer('exitsImmediately'),
      'BackendFailure',
      "The server stopped before it answered. If Command starts another program, add that program's folder to PATH in Environment, save, and test again. See Logs.",
    );

    // Gateway HTTP refusals (401 and 403)
    const refusal401Port = await startMockServer((_req, res) => {
      res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
    });
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${refusal401Port}/mcp/auth`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath },
          stopped: new AbortController().signal,
        }),
      'ListenerFailure',
      'The gateway refused the test (HTTP 401).',
    );

    const refusal403Port = await startMockServer((_req, res) => {
      res.writeHead(403).end();
    });
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${refusal403Port}/mcp/peer`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath },
          stopped: new AbortController().signal,
        }),
      'ListenerFailure',
      'The gateway refused this Mac (HTTP 403). Check Allowed client ranges.',
    );

    // HTTP 504 timeout explanation
    const timeout504Port = await startMockServer((_req, res) => {
      res.writeHead(504).end();
    });
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${timeout504Port}/mcp/timeout`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      'The server did not answer within 30 seconds. See Logs.',
    );

    // Fallback handshake diagnostic: HTTP 200 with unexpected JSON-RPC error -32600 (legacyProtocol: true) or non-JSON body
    const invalidRequestPort = await startMockServer(async (req, res) => {
      const message = await readBodyJson(req);
      const id = isRecord(message) ? (message.id ?? null) : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid Request' },
        }),
      );
    });
    const rpcLogs = new LogBuffer();
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${invalidRequestPort}/mcp/bad-rpc`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath, legacyProtocol: true },
          stopped: new AbortController().signal,
          onDiagnostic: (level, values) =>
            rpcLogs.append({ server: 'bad-rpc', level, source: 'controller' }, values),
        }),
      'BackendFailure',
      'The server did not complete the MCP handshake. See Logs.',
    );
    const rpcEntries = rpcLogs.read({ after: 0 }).entries;
    expect(rpcEntries).toHaveLength(1);
    expect(rpcEntries[0]?.server).toBe('bad-rpc');
    expect(rpcEntries[0]?.level).toBe('error');
    expect(rpcEntries[0]?.text).toContain('HTTP 200');
    expect(rpcEntries[0]?.text).toContain('JSON-RPC -32600: Invalid Request');

    const nonJsonPort = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('not-json');
    });
    const nonJsonLogs = new LogBuffer();
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${nonJsonPort}/mcp/non-json`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath, legacyProtocol: false },
          stopped: new AbortController().signal,
          onDiagnostic: (level, values) =>
            nonJsonLogs.append({ server: 'non-json', level, source: 'controller' }, values),
        }),
      'BackendFailure',
      'The server did not complete the MCP handshake. See Logs.',
    );
    const nonJsonEntries = nonJsonLogs.read({ after: 0 }).entries;
    expect(nonJsonEntries).toHaveLength(1);
    expect(nonJsonEntries[0]?.text).toContain('HTTP 200, text/plain');

    // Pre-aborted stopped signal reports Cancelled without logging an error diagnostic
    const aborted = new AbortController();
    aborted.abort();
    const cancelledLogs = new LogBuffer();
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${methodNotFoundPort}/mcp/cancelled`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath },
          stopped: aborted.signal,
          onDiagnostic: (level, values) =>
            cancelledLogs.append({ server: 'cancelled', level, source: 'controller' }, values),
        }),
      'Cancelled',
      'The test stopped because the gateway or this server changed.',
    );
    expect(cancelledLogs.read({ after: 0 }).entries).toHaveLength(0);
  });
});

describe('McpGatewayController lifecycle and invariants', () => {
  test('open initializes mcp.json with plaintext token, with KeyStore tokenRef, or records KeySetupFailed on set() error or read-back mismatch', async () => {
    // Plaintext initialization when no KeyStore is provided
    const plainPath = await createTempConfigPath();
    const plainPort = await reservePort();
    const plainController = await McpGatewayController.open(
      plainPath,
      undefined,
      undefined,
      plainPort,
    );
    activeControllers.push(plainController);

    const plainSnap = plainController.snapshot();
    expect(plainSnap.configError).toBeNull();
    expect(plainSnap.running).toBe(false);
    expect(plainSnap.keyMigration).toEqual({ gateway: false, servers: [] });
    const plainOnDisk = JSON.parse(await fs.readFile(plainPath, 'utf8')) as {
      gateway: { port: number; token?: string; tokenRef?: string };
    };
    expect(plainOnDisk.gateway.port).toBe(plainPort);
    expect(typeof plainOnDisk.gateway.token).toBe('string');
    expect(plainOnDisk.gateway.tokenRef).toBeUndefined();
    expect(plainController.activeConfig()?.gateway.token).toBe(plainOnDisk.gateway.token);

    // KeyStore initialization writes tokenRef and stores secret in KeyStore
    const keyPath = await createTempConfigPath();
    const keyPort = await reservePort();
    const { store, entries } = createMemoryKeyStore();
    const keyController = await McpGatewayController.open(keyPath, undefined, store, keyPort);
    activeControllers.push(keyController);

    const keySnap = keyController.snapshot();
    expect(keySnap.configError).toBeNull();
    expect(keySnap.keyMigration).toEqual({ gateway: false, servers: [] });
    const keyOnDisk = JSON.parse(await fs.readFile(keyPath, 'utf8')) as {
      gateway: { token?: string; tokenRef?: string };
    };
    expect(keyOnDisk.gateway.token).toBeUndefined();
    expect(typeof keyOnDisk.gateway.tokenRef).toBe('string');
    const ref = keyOnDisk.gateway.tokenRef as string;
    expect(entries.has(ref)).toBe(true);
    expect(keyController.activeConfig()?.gateway.token).toBe(entries.get(ref));

    // Failing KeyStore.set records KeySetupFailed and blocks saveConfig
    const failPath = await createTempConfigPath();
    const failPort = await reservePort();
    const failingStore = createMemoryKeyStore({ failSet: true }).store;
    const failController = await McpGatewayController.open(
      failPath,
      undefined,
      failingStore,
      failPort,
    );
    activeControllers.push(failController);

    const failSnap = failController.snapshot();
    expect(failSnap.configError?.code).toBe('KeySetupFailed');
    expect(failSnap.running).toBe(false);
    await expectAsyncGatewayError(
      () => failController.saveConfig('{}', failSnap.revision),
      'KeySetupFailed',
    );

    // Read-back verification mismatch in createKeyRef records KeySetupFailed
    const mismatchPath = await createTempConfigPath();
    const mismatchPort = await reservePort();
    const mismatchStore = createMemoryKeyStore({ mismatchGet: true }).store;
    const mismatchController = await McpGatewayController.open(
      mismatchPath,
      undefined,
      mismatchStore,
      mismatchPort,
    );
    activeControllers.push(mismatchController);

    const mismatchSnap = mismatchController.snapshot();
    expect(mismatchSnap.configError?.code).toBe('KeySetupFailed');
    expect(mismatchSnap.running).toBe(false);
    expect(
      mismatchController
        .readLogs({ after: 0 })
        .entries.some((entry) => entry.text.includes('A key could not be stored in Keychain.')),
    ).toBe(true);
  });

  test('supports autoStart, start, testServer, readLogs/clearLogs, and stop', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: {
          host: '127.0.0.1',
          port,
          token: GLOBAL_TOKEN,
          autoStart: true,
        },
        mcpServers: {
          modern: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
          },
          off: {
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            disabled: true,
          },
        },
      }),
      { mode: 0o600 },
    );

    const controller = await McpGatewayController.open(configPath, undefined, undefined, port);
    activeControllers.push(controller);

    const autoStarted = controller.snapshot();
    expect(autoStarted.running).toBe(true);
    expect(autoStarted.configError).toBeNull();
    expect(autoStarted.servers.map((s) => [s.name, s.status])).toEqual([
      ['modern', 'mounted'],
      ['off', 'disabled'],
    ]);

    // testServer validates mounted server and rejects stale revision
    const check = await controller.testServer('modern', autoStarted.revision);
    expect(check).toEqual({ protocolVersion: MODERN_VERSION });

    await expectAsyncGatewayError(
      () => controller.testServer('modern', 'stale-revision'),
      'StaleRevision',
    );

    // readLogs and clearLogs
    const initialLogs = controller.readLogs({ after: 0 });
    expect(initialLogs.entries.length).toBeGreaterThan(0);
    const cleared = controller.clearLogs();
    expect(cleared.entries).toEqual([]);
    expect(cleared.generation).toBeGreaterThan(initialLogs.generation);

    // stop stops the listener; start restarts it cleanly
    const stopped = await controller.stop();
    expect(stopped.running).toBe(false);
    await expectAsyncGatewayError(
      () => controller.testServer('modern', stopped.revision),
      'Closed',
    );

    const startedAgain = await controller.start();
    expect(startedAgain.running).toBe(true);
    expect(await controller.testServer('modern', startedAgain.revision)).toEqual({
      protocolVersion: MODERN_VERSION,
    });
  });

  test('cancels queued start and saveConfig at dequeue when stop runs first (Plan 040)', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    const controller = await McpGatewayController.open(configPath, undefined, undefined, port);
    activeControllers.push(controller);

    const before = controller.snapshot();
    const diskBefore = await fs.readFile(configPath, 'utf8');
    expect(before.running).toBe(false);

    const op = controller.operation();
    await controller.stop();

    await expectAsyncGatewayError(
      () => controller.start(op),
      'Cancelled',
      'The request was cancelled because the gateway stopped.',
    );
    expect(controller.snapshot().running).toBe(false);

    const nextText = JSON.stringify({
      gateway: { host: '127.0.0.1', port, token: BETA_TOKEN },
      mcpServers: {},
    });
    await expectAsyncGatewayError(
      () => controller.saveConfig(nextText, before.revision, op),
      'Cancelled',
      'The request was cancelled because the gateway stopped.',
    );

    expect(controller.snapshot().revision).toBe(before.revision);
    expect(await fs.readFile(configPath, 'utf8')).toBe(diskBefore);
  });

  test('saveConfig resolves with written file and records ListenerFailure when applying new port fails (Plan 041)', async () => {
    const initialPort = await reservePort();
    const busyPort = await startMockServer((_req, res) => {
      res.writeHead(200).end();
    });
    const configPath = await createTempConfigPath();
    const controller = await McpGatewayController.open(
      configPath,
      undefined,
      undefined,
      initialPort,
    );
    activeControllers.push(controller);

    const started = await controller.start();
    expect(started.running).toBe(true);

    const nextText = JSON.stringify(
      {
        gateway: {
          host: '127.0.0.1',
          port: busyPort,
          token: GLOBAL_TOKEN,
        },
        mcpServers: {},
      },
      null,
      2,
    );

    // Stale revision must be refused before writing
    await expectAsyncGatewayError(
      () => controller.saveConfig(nextText, 'wrong-revision'),
      'StaleRevision',
    );

    const saved = await controller.saveConfig(nextText, started.revision);
    expect(saved.revision).not.toBe(started.revision);
    expect(saved.configText).toBe(nextText);
    expect(saved.running).toBe(false);
    expect(saved.operationalError?.code).toBe('ListenerFailure');
    expect(await fs.readFile(configPath, 'utf8')).toBe(nextText);
  });

  test('migrateKeys moves literal gateway and server tokens into KeyStore while keeping listener running, and enforces error branches (Plan 029)', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          gateway: {
            host: '127.0.0.1',
            port,
            token: GLOBAL_TOKEN,
          },
          mcpServers: {
            alpha: {
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
              token: BETA_TOKEN,
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    // Unsigned controller without KeyStore rejects migrateKeys
    const unsignedPort = await reservePort();
    const unsignedPath = await createTempConfigPath();
    const unsignedController = await McpGatewayController.open(
      unsignedPath,
      undefined,
      undefined,
      unsignedPort,
    );
    activeControllers.push(unsignedController);
    await expectAsyncGatewayError(
      () =>
        unsignedController.migrateKeys(
          { gateway: true, servers: [] },
          unsignedController.snapshot().revision,
        ),
      'InvalidConfig',
      'Keys can move to Keychain only in the signed app.',
    );

    const { store, entries } = createMemoryKeyStore();
    const controller = await McpGatewayController.open(configPath, undefined, store, port);
    activeControllers.push(controller);

    const started = await controller.start();
    expect(started.running).toBe(true);
    expect(started.keyMigration).toEqual({ gateway: true, servers: ['alpha'] });

    // Stale expectedRevision rejected with StaleRevision
    await expectAsyncGatewayError(
      () => controller.migrateKeys({ gateway: true, servers: [] }, 'stale-revision'),
      'StaleRevision',
    );

    // Empty slots rejected with InvalidConfig
    await expectAsyncGatewayError(
      () => controller.migrateKeys({ gateway: false, servers: [] }, started.revision),
      'InvalidConfig',
    );

    const migrated = await controller.migrateKeys(
      { gateway: true, servers: ['alpha'] },
      started.revision,
    );
    expect(migrated.running).toBe(true);
    expect(migrated.revision).not.toBe(started.revision);
    expect(migrated.keyMigration).toEqual({ gateway: false, servers: [] });

    const onDisk = JSON.parse(await fs.readFile(configPath, 'utf8')) as {
      gateway: { token?: string; tokenRef?: string };
      mcpServers: { alpha: { token?: string; tokenRef?: string } };
    };
    expect(onDisk.gateway.token).toBeUndefined();
    expect(typeof onDisk.gateway.tokenRef).toBe('string');
    expect(entries.get(onDisk.gateway.tokenRef as string)).toBe(GLOBAL_TOKEN);

    expect(onDisk.mcpServers.alpha.token).toBeUndefined();
    expect(typeof onDisk.mcpServers.alpha.tokenRef).toBe('string');
    expect(entries.get(onDisk.mcpServers.alpha.tokenRef as string)).toBe(BETA_TOKEN);

    // Active resolved config still retains the exact tokens
    expect(controller.activeConfig()?.gateway.token).toBe(GLOBAL_TOKEN);
    expect(controller.activeConfig()?.mcpServers.alpha?.token).toBe(BETA_TOKEN);

    // Attempting to migrate already-migrated slots rejects with InvalidConfig
    await expectAsyncGatewayError(
      () => controller.migrateKeys({ gateway: true, servers: [] }, migrated.revision),
      'InvalidConfig',
    );
  });

  test('migrateKeys ignores servers whose only secrets are in env or args and writes no Keychain items if validation fails', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          gateway: { host: '127.0.0.1', port, token: GLOBAL_TOKEN },
          mcpServers: {
            openai: {
              command: process.execPath,
              args: ['--api-key=secret-arg-value'],
              env: { OPENAI_API_KEY: 'sk-1234567890abcdef' },
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const { store, entries } = createMemoryKeyStore();
    const controller = await McpGatewayController.open(configPath, undefined, store, port);
    activeControllers.push(controller);

    const snap = controller.snapshot();
    expect(snap.keyMigration).toEqual({ gateway: true, servers: [] });

    await expectAsyncGatewayError(
      () => controller.migrateKeys({ gateway: true, servers: ['openai'] }, snap.revision),
      'InvalidConfig',
    );
    expect(entries.size).toBe(0);

    const migrated = await controller.migrateKeys(snap.keyMigration, snap.revision);
    expect(migrated.keyMigration).toEqual({ gateway: false, servers: [] });
    expect(entries.size).toBe(1);

    const onDisk = JSON.parse(await fs.readFile(configPath, 'utf8')) as {
      gateway: { token?: string; tokenRef?: string };
      mcpServers: { openai: { args: string[]; env: Record<string, string> } };
    };
    expect(onDisk.gateway.token).toBeUndefined();
    expect(entries.get(onDisk.gateway.tokenRef as string)).toBe(GLOBAL_TOKEN);
    expect(onDisk.mcpServers.openai.env.OPENAI_API_KEY).toBe('sk-1234567890abcdef');
    expect(onDisk.mcpServers.openai.args).toEqual(['--api-key=secret-arg-value']);
  });

  test('migrateKeys checks disk revision before writing Keychain items on external config edits', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          gateway: { host: '127.0.0.1', port, token: GLOBAL_TOKEN },
          mcpServers: {},
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const { store, entries } = createMemoryKeyStore();
    const controller = await McpGatewayController.open(configPath, undefined, store, port);
    activeControllers.push(controller);

    const snap = controller.snapshot();
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          gateway: { host: '127.0.0.1', port, autoStart: true, token: GLOBAL_TOKEN },
          mcpServers: {},
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    await expectAsyncGatewayError(
      () => controller.migrateKeys({ gateway: true, servers: [] }, snap.revision),
      'StaleRevision',
    );
    expect(entries.size).toBe(0);
    expect(controller.snapshot().revision).not.toBe(snap.revision);
  });

  test('live ConfigDirectoryWatch hot-reloads valid external config edits and stops listener on invalid external config', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: {
          host: '127.0.0.1',
          port,
          token: GLOBAL_TOKEN,
          autoStart: true,
        },
        mcpServers: {},
      }),
      { mode: 0o600 },
    );

    const controller = await McpGatewayController.open(configPath, undefined, undefined, port);
    activeControllers.push(controller);
    expect(controller.snapshot().running).toBe(true);
    expect(controller.snapshot().servers).toEqual([]);

    // Externally overwrite mcp.json with a valid config adding server "added"
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: {
          host: '127.0.0.1',
          port,
          token: GLOBAL_TOKEN,
          autoStart: true,
        },
        mcpServers: {
          added: {
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
          },
        },
      }),
      { mode: 0o600 },
    );

    await waitFor(
      () => controller.snapshot().servers.some((s) => s.name === 'added' && s.status === 'mounted'),
      'ConfigDirectoryWatch hot-reload of externally added server',
    );

    // Externally overwrite mcp.json with malformed JSON ('{') while running
    await fs.writeFile(configPath, '{', { mode: 0o600 });

    await waitFor(
      () => !controller.snapshot().running && controller.snapshot().configError !== null,
      'ConfigDirectoryWatch stopping listener on invalid external config',
    );

    const invalidSnap = controller.snapshot();
    expect(invalidSnap.running).toBe(false);
    expect(invalidSnap.configError?.code).toBe('InvalidConfig');
    expect(
      controller
        .readLogs({ after: 0 })
        .entries.some((entry) =>
          entry.text.includes('Invalid external configuration; listener stopped.'),
        ),
    ).toBe(true);
  });

  test('records KeyUnavailable when config contains tokenRef without KeyStore and rejects methods with Closed after close()', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: {
          host: '127.0.0.1',
          port,
          tokenRef: '00000000-0000-4000-8000-000000000001',
        },
        mcpServers: {},
      }),
      { mode: 0o600 },
    );

    const controller = await McpGatewayController.open(configPath, undefined, undefined, port);
    activeControllers.push(controller);

    const snap = controller.snapshot();
    expect(snap.configError?.code).toBe('KeyUnavailable');
    await expectAsyncGatewayError(
      () => controller.start(),
      'KeyUnavailable',
      'Keys stored in Keychain need the signed MCP Gateway app.',
    );

    await controller.close();
    expectGatewayError(
      () => (controller as unknown as { ensureOpen: () => void }).ensureOpen(),
      'Closed',
      'The controller is closed.',
    );

    await expectAsyncGatewayError(() => controller.start(), 'Closed', 'The controller is closed.');
    await expectAsyncGatewayError(() => controller.stop(), 'Closed', 'The controller is closed.');
    await expectAsyncGatewayError(
      () => controller.saveConfig('{}', snap.revision),
      'Closed',
      'The controller is closed.',
    );
    await expectAsyncGatewayError(
      () => controller.testServer('alpha', snap.revision),
      'Closed',
      'The controller is closed.',
    );
    await expectAsyncGatewayError(
      () => controller.migrateKeys({ gateway: true, servers: [] }, snap.revision),
      'Closed',
      'The controller is closed.',
    );
  });
});

describe('GatewayIngress extended edge cases', () => {
  test('snapshots report stopped/error states, reconcile purges removed backendErrors, and keepAwake handles missing or throwing callbacks', async () => {
    const port = await reservePort();
    const errors: VisibleError[] = [];
    const logs = new LogBuffer();

    // keepAwake: true with preventIdleSleep === undefined warns without failing open()
    const ingress = await GatewayIngress.open(
      buildConfig(port, {
        keepAwake: true,
        mcpServers: {
          crasher: {
            command: process.execPath,
            args: ['-e', 'process.exit(1)'],
            legacyProtocol: false,
          },
          healthy: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            legacyProtocol: false,
          },
        },
      }),
      (error) => errors.push(error),
      logs,
      undefined,
      undefined,
    );
    activeIngresses.push(ingress);

    expect(
      logs
        .read({ after: 0 })
        .entries.some(
          (e) =>
            e.level === 'warn' &&
            e.text.includes('Could not update idle sleep prevention:') &&
            e.text.includes('Idle sleep control is unavailable.'),
        ),
    ).toBe(true);

    // Trigger a backend error on crasher so backendErrors records it.
    await expectAsyncGatewayError(() => ingress.testServer('crasher'), 'BackendFailure');

    await waitFor(
      () => ingress.snapshots().some((s) => s.name === 'crasher' && s.error !== null),
      'crasher backend error recorded',
    );

    // Reconcile removing crasher purges its backendErrors entry.
    await ingress.reconcile(
      buildConfig(port, {
        keepAwake: false,
        mcpServers: {
          healthy: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            legacyProtocol: false,
          },
        },
      }),
    );
    expect(
      (ingress as unknown as { backendErrors: Map<string, VisibleError> }).backendErrors.has(
        'crasher',
      ),
    ).toBe(false);

    // Re-add crasher, trigger error again, then close ingress: snapshots() reports 'error' for crasher and 'stopped' for healthy.
    await ingress.reconcile(
      buildConfig(port, {
        keepAwake: false,
        mcpServers: {
          crasher: {
            command: process.execPath,
            args: ['-e', 'process.exit(1)'],
            legacyProtocol: false,
          },
          healthy: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            legacyProtocol: false,
          },
        },
      }),
    );
    await expectAsyncGatewayError(() => ingress.testServer('crasher'), 'BackendFailure');
    await waitFor(
      () => ingress.snapshots().some((s) => s.name === 'crasher' && s.error !== null),
      'crasher backend error recorded before close',
    );
    await ingress.close();

    expect(ingress.snapshots().map((s) => [s.name, s.status])).toEqual([
      ['crasher', 'error'],
      ['healthy', 'stopped'],
    ]);

    // Throwing preventIdleSleep and throwing release both warn cleanly without throwing.
    const port2 = await reservePort();
    const logs2 = new LogBuffer();
    const ingress2 = await GatewayIngress.open(
      buildConfig(port2, { keepAwake: true }),
      () => {},
      logs2,
      undefined,
      () => {
        throw new Error('caffeinate spawn failed');
      },
    );
    activeIngresses.push(ingress2);
    expect(
      logs2
        .read({ after: 0 })
        .entries.some((e) => e.level === 'warn' && e.text.includes('caffeinate spawn failed')),
    ).toBe(true);
    await ingress2.close();

    const port3 = await reservePort();
    const logs3 = new LogBuffer();
    const ingress3 = await GatewayIngress.open(
      buildConfig(port3, { keepAwake: true }),
      () => {},
      logs3,
      undefined,
      () => () => {
        throw new Error('sleep release failed');
      },
    );
    activeIngresses.push(ingress3);
    await ingress3.close();
    expect(
      logs3
        .read({ after: 0 })
        .entries.some((e) => e.level === 'warn' && e.text.includes('sleep release failed')),
    ).toBe(true);
  });

  test('detects lost interface via admitRequest (503) and 1s monitor timer', async () => {
    const loopbackOnly: ReturnType<typeof os.networkInterfaces> = {
      lo0: [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
    };

    let present = true;
    const netSpy = spyOn(os, 'networkInterfaces').mockImplementation(() =>
      present ? loopbackOnly : {},
    );
    const realSetInterval = globalThis.setInterval;
    const intervalSpy = spyOn(globalThis, 'setInterval').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => realSetInterval(fn, ms === 1_000 ? 25 : ms, ...args)) as typeof setInterval);

    try {
      // Case 1: admitRequest catches lost interface and responds 503 + invokes onInterfaceLost.
      const port1 = await reservePort();
      const errors1: VisibleError[] = [];
      const lost1: GatewayIngress[] = [];
      const ingress1 = await GatewayIngress.open(
        buildConfig(port1),
        (err) => errors1.push(err),
        new LogBuffer(),
        (lost) => lost1.push(lost),
      );
      activeIngresses.push(ingress1);

      // Pause the monitor interval so admitRequest handles the interface loss first.
      clearInterval((ingress1 as unknown as { monitor?: ReturnType<typeof setInterval> }).monitor);
      present = false;

      const res503 = await fetch(`http://127.0.0.1:${port1}/mcp/alpha`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${GLOBAL_TOKEN}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      expect(res503.status).toBe(503);
      expect(lost1).toEqual([ingress1]);
      expect(errors1.some((e) => e.code === 'NetworkPolicy')).toBe(true);
      await waitFor(() => !ingress1.running, 'ingress1 closed after admitRequest interface loss');

      // Case 2: 1s monitor detects interface loss automatically.
      present = true;
      const port2 = await reservePort();
      const errors2: VisibleError[] = [];
      const lost2: GatewayIngress[] = [];
      const ingress2 = await GatewayIngress.open(
        buildConfig(port2),
        (err) => errors2.push(err),
        new LogBuffer(),
        (lost) => lost2.push(lost),
      );
      activeIngresses.push(ingress2);

      // Let at least one monitor tick succeed while interface is present, then drop it.
      await Bun.sleep(40);
      expect(ingress2.running).toBe(true);
      present = false;

      await waitFor(
        () => lost2.length === 1 && !ingress2.running,
        'monitor detected interface loss',
      );
      expect(errors2.some((e) => e.code === 'NetworkPolicy')).toBe(true);
    } finally {
      intervalSpy.mockRestore();
      netSpy.mockRestore();
    }
  });

  test('handles failing closeMount during reconcile (closingMounts early return) and close (ShutdownFailure + retry)', async () => {
    const port = await reservePort();
    const errors: VisibleError[] = [];
    const logs = new LogBuffer();
    const config = buildConfig(port, {
      mcpServers: {
        alpha: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        },
      },
    });
    const ingress = await GatewayIngress.open(config, (error) => errors.push(error), logs);
    activeIngresses.push(ingress);

    const endpoints = (ingress as unknown as { endpoints: Map<string, { mount: GatewayMount }> })
      .endpoints;
    const alphaMount = endpoints.get('alpha')?.mount;
    if (!alphaMount) throw new Error('Expected alpha mount');

    const origClose = alphaMount.close.bind(alphaMount);
    let releaseMountClose = () => {};
    const mountGate = new Promise<void>((resolve) => {
      releaseMountClose = resolve;
    });
    alphaMount.close = async () => {
      await mountGate;
      return origClose();
    };

    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => realSetTimeout(fn, ms === 8_000 ? 25 : ms, ...args)) as typeof setTimeout);

    try {
      // Reconcile changing alpha makes it stale; closeMount times out -> recorded in backendErrors & kept in closingMounts.
      const changedConfig = buildConfig(port, {
        mcpServers: {
          alpha: {
            command: process.execPath,
            args: ['-e', 'process.exit(2)'],
          },
        },
      });
      await ingress.reconcile(changedConfig);
      expect(errors.length).toBeGreaterThanOrEqual(1);
      expect(ingress.snapshots().find((s) => s.name === 'alpha')?.status).toBe('error');

      // Reconciling again with the same changedConfig hits the closingMounts early-return branch (no duplicate mount).
      await ingress.reconcile(changedConfig);
      expect(ingress.snapshots().find((s) => s.name === 'alpha')?.status).toBe('error');

      // Calling close() while mount.close is still stuck throws ShutdownFailure and clears closePromise for retry.
      await expectAsyncGatewayError(
        () => ingress.close(),
        'ShutdownFailure',
        'One or more backends did not close cleanly.',
      );

      // Retry close() once mount.close resolves.
      releaseMountClose();
      await ingress.close();
      expect(ingress.running).toBe(false);
    } finally {
      releaseMountClose();
      timeoutSpy.mockRestore();
    }
  });

  test('enforces 240 req/min rate limit (429) and resets after 60s window via Date.now spy', async () => {
    const realDateNow = Date.now;
    let offsetMs = 0;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => realDateNow() + offsetMs);

    try {
      const port = await reservePort();
      const ingress = await GatewayIngress.open(buildConfig(port), () => {});
      activeIngresses.push(ingress);

      // Send 240 requests in batches of 16; Content-Type: text/plain is rejected in readRequestBody (415)
      // AFTER admitRequest increments rateCount, avoiding any child spawn.
      for (let sent = 0; sent < 240; sent += 16) {
        const batch = await Promise.all(
          Array.from({ length: 16 }, () =>
            fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${GLOBAL_TOKEN}`,
                'content-type': 'text/plain',
              },
              body: 'x',
            }),
          ),
        );
        for (const res of batch) expect(res.status).toBe(415);
      }

      // 241st request within the same 60s window receives 429.
      const limited = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${GLOBAL_TOKEN}`,
          'content-type': 'text/plain',
        },
        body: 'x',
      });
      expect(limited.status).toBe(429);

      // Advancing clock past 60_000ms resets the rate limit window.
      offsetMs = 60_001;
      const afterWindow = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${GLOBAL_TOKEN}`,
          'content-type': 'text/plain',
        },
        body: 'x',
      });
      expect(afterWindow.status).toBe(415);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('enforces perimeter guards before auth, throttles auth failures, hides disabled per-server keys, and reserves DELETE headroom', async () => {
    const port = await reservePort();
    const ingress = await GatewayIngress.open(
      buildConfig(port, {
        mcpServers: {
          alpha: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            legacyProtocol: true,
          },
          disabledSecret: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            disabled: true,
            token: 's'.repeat(40),
          },
        },
      }),
      () => {},
    );
    activeIngresses.push(ingress);

    // 1. Bad Origin with missing/wrong token returns 403 (perimeter before auth), eliminating 401 vs 403 oracle.
    const badOriginWrongToken = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer wrong-token',
        origin: 'https://evil.example',
      },
    });
    expect(badOriginWrongToken.status).toBe(403);

    // 2. Disabled server with exclusive per-server token returns 404 (not 401) to global-token holder.
    const disabledProbe = await fetch(`http://127.0.0.1:${port}/mcp/disabledSecret`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${GLOBAL_TOKEN}`,
        'content-type': 'text/plain',
      },
      body: 'x',
    });
    expect(disabledProbe.status).toBe(404);

    // 3. Saturating 240 POSTs/min returns 429 for POST, but DELETE still passes via reserved control headroom.
    for (let sent = 0; sent < 240; sent += 16) {
      await Promise.all(
        Array.from({ length: 16 }, () =>
          fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${GLOBAL_TOKEN}`,
              'content-type': 'text/plain',
            },
            body: 'x',
          }),
        ),
      );
    }
    const throttledPost = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GLOBAL_TOKEN}`, 'content-type': 'text/plain' },
      body: 'x',
    });
    expect(throttledPost.status).toBe(429);

    const controlDelete = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
    });
    expect(controlDelete.status).not.toBe(429);

    // 4. Auth failures are throttled past 60/min (returning 429 before checking tokens).
    for (let sent = 0; sent < 60; sent += 15) {
      const batch = await Promise.all(
        Array.from({ length: 15 }, () =>
          fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
            method: 'POST',
            headers: { authorization: 'Bearer bad-token' },
          }),
        ),
      );
      for (const res of batch) expect(res.status).toBe(401);
    }
    const throttledAuth = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
    });
    expect(throttledAuth.status).toBe(429);
  });

  test('isolates auth-failure throttling per peer IP, canonicalizes IPv4-mapped IPv6, retains throttled peers under noise, and resets after 60s', async () => {
    const realDateNow = Date.now;
    let offsetMs = 0;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => realDateNow() + offsetMs);

    try {
      const port = await reservePort();
      const ingress = await GatewayIngress.open(buildConfig(port), () => {});
      activeIngresses.push(ingress);

      let currentPeer = '127.0.0.2';
      const rawServer = (ingress as unknown as { server: Server }).server;
      rawServer.prependListener('connection', (socket) => {
        Object.defineProperty(socket, 'remoteAddress', { value: currentPeer, configurable: true });
      });

      const sendFrom = (peer: string, authorization: string, contentType?: string) => {
        currentPeer = peer;
        return fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
          method: 'POST',
          headers: {
            authorization,
            connection: 'close',
            ...(contentType ? { 'content-type': contentType } : {}),
          },
          ...(contentType ? { body: 'x' } : {}),
        });
      };

      // Peer A exhausts its 60/min auth-failure budget.
      for (let i = 0; i < 60; i++) {
        const res = await sendFrom('127.0.0.2', 'Bearer bad-token');
        expect(res.status).toBe(401);
      }

      // Peer A is now throttled (429), including under its IPv4-mapped IPv6 form.
      expect((await sendFrom('127.0.0.2', `Bearer ${GLOBAL_TOKEN}`, 'text/plain')).status).toBe(
        429,
      );
      expect(
        (await sendFrom('::ffff:127.0.0.2', `Bearer ${GLOBAL_TOKEN}`, 'text/plain')).status,
      ).toBe(429);

      // Legitimate Peer B is unaffected and passes auth (reaching 415 on text/plain body check).
      expect((await sendFrom('127.0.0.1', `Bearer ${GLOBAL_TOKEN}`, 'text/plain')).status).toBe(
        415,
      );
      expect((await sendFrom('127.0.0.1', 'Bearer bad-token')).status).toBe(401);

      // Single failures from 300 distinct other peers do not evict actively throttled Peer A.
      for (let i = 0; i < 300; i++) {
        const peer = `127.0.${Math.floor(i / 250) + 1}.${(i % 250) + 1}`;
        expect((await sendFrom(peer, 'Bearer bad-token')).status).toBe(401);
      }
      expect((await sendFrom('127.0.0.2', `Bearer ${GLOBAL_TOKEN}`, 'text/plain')).status).toBe(
        429,
      );
      expect((await sendFrom('127.0.0.1', `Bearer ${GLOBAL_TOKEN}`, 'text/plain')).status).toBe(
        415,
      );

      // Advancing past the 60s window clears Peer A's throttle.
      offsetMs = 60_001;
      expect((await sendFrom('127.0.0.2', `Bearer ${GLOBAL_TOKEN}`, 'text/plain')).status).toBe(
        415,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('accepts Content-Encoding: identity, rejects malformed JSON (400) and >4 MiB chunked body (413), handles mount errors (502/destroy), request timeouts, unmount during body read, and post-bind server error', async () => {
    const port = await reservePort();
    const errors: VisibleError[] = [];
    const logs = new LogBuffer();
    const ingress = await GatewayIngress.open(
      buildConfig(port, {
        mcpServers: {
          alpha: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            legacyProtocol: false,
          },
          beta: {
            command: process.execPath,
            args: ['-e', MODERN_STDIO_SCRIPT],
            legacyProtocol: true,
          },
        },
      }),
      (err) => errors.push(err),
      logs,
    );
    activeIngresses.push(ingress);

    // Content-Encoding: identity is accepted and malformed JSON yields 400.
    const identityMalformed = await sendRawHttp(
      port,
      [
        'POST /mcp/alpha HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        `Authorization: Bearer ${GLOBAL_TOKEN}`,
        'Content-Encoding: identity',
        'Content-Type: application/json',
        'Content-Length: 1',
        'Connection: close',
        '',
        '{',
      ].join('\r\n'),
    );
    expect(identityMalformed.statusCode).toBe(400);

    // Chunked body >4 MiB rejected with 413.
    const chunkPayload = 'a'.repeat(4 * 1024 * 1024 + 32);
    const chunkHex = chunkPayload.length.toString(16);
    const chunkedOverflow = await sendRawHttp(
      port,
      [
        'POST /mcp/alpha HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        `Authorization: Bearer ${GLOBAL_TOKEN}`,
        'Content-Type: application/json',
        'Transfer-Encoding: chunked',
        'Connection: close',
        '',
        `${chunkHex}\r\n${chunkPayload}\r\n0\r\n\r\n`,
      ].join('\r\n'),
    );
    expect(chunkedOverflow.statusCode).toBe(413);

    // Non-RequestBodyError from mount.handle -> 502 before headersSent, and res.destroy() after headersSent.
    const endpoints = (
      ingress as unknown as {
        endpoints: Map<string, { mount: GatewayMount; current: boolean }>;
      }
    ).endpoints;
    const alphaEndpoint = endpoints.get('alpha');
    if (!alphaEndpoint) throw new Error('Expected alpha endpoint');
    const origHandle = alphaEndpoint.mount.handle.bind(alphaEndpoint.mount);

    let mode: 'throw-pre' | 'throw-post' | 'hang-post' | 'normal' = 'throw-pre';
    let called = 0;
    alphaEndpoint.mount.handle = async (req, res) => {
      called++;
      if (mode === 'throw-pre') throw new Error('unexpected pre-header crash');
      if (mode === 'throw-post') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        throw new Error('unexpected post-header crash');
      }
      if (mode === 'hang-post') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        await new Promise(() => {});
      }
      return origHandle(req, res);
    };

    const res502 = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${GLOBAL_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(res502.status).toBe(502);
    expect(
      logs.read({ after: 0 }).entries.some((e) => e.text.includes('unexpected pre-header crash')),
    ).toBe(true);

    mode = 'throw-post';
    await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${GLOBAL_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    })
      .then((r) => r.text())
      .catch(() => undefined);
    await waitFor(
      () =>
        logs
          .read({ after: 0 })
          .entries.some((e) => e.text.includes('unexpected post-header crash')),
      'post-header crash logged',
    );

    // readRequestBody early return when endpoint becomes unmounted mid-body read.
    mode = 'normal';
    const callsBefore = called;
    const unmountBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(
          [
            'POST /mcp/alpha HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            `Authorization: Bearer ${GLOBAL_TOKEN}`,
            'Content-Type: application/json',
            `Content-Length: ${Buffer.byteLength(unmountBody)}`,
            'Connection: close',
            '',
            unmountBody.slice(0, 10),
          ].join('\r\n'),
        );
        setTimeout(() => {
          alphaEndpoint.current = false;
          socket.write(unmountBody.slice(10));
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 30);
        }, 20);
      });
    });
    await Bun.sleep(25);
    expect(called).toBe(callsBefore);
    alphaEndpoint.current = true;

    // Request deadline timeout (scaled 30_000ms -> 40ms): 504 pre-headers, destroy post-headers, and GET stream exempt.
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => realSetTimeout(fn, ms === 30_000 ? 40 : ms, ...args)) as typeof setTimeout);
    try {
      // Pre-headers timeout -> 504
      const res504 = await sendRawHttp(
        port,
        [
          'POST /mcp/alpha HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          `Authorization: Bearer ${GLOBAL_TOKEN}`,
          'Content-Type: application/json',
          'Content-Length: 10',
          'Connection: close',
          '',
          '{',
        ].join('\r\n'),
      );
      expect(res504.statusCode).toBe(504);

      // Post-headers non-stream timeout -> res.destroy()
      mode = 'hang-post';
      let postTimeoutClosed = false;
      await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${GLOBAL_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      })
        .then((r) => r.text())
        .then(() => {
          postTimeoutClosed = true;
        })
        .catch(() => {
          postTimeoutClosed = true;
        });
      expect(postTimeoutClosed).toBe(true);

      // GET stream with headersSent is NOT killed by the 30s request deadline timeout.
      const betaEndpoint = endpoints.get('beta');
      if (!betaEndpoint) throw new Error('Expected beta endpoint');
      let streamClosedEarly = false;
      let endedNormally = false;
      betaEndpoint.mount.handle = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': keepalive\n\n');
        res.once('close', () => {
          if (!endedNormally) streamClosedEarly = true;
        });
        await Bun.sleep(90);
        if (!res.destroyed) {
          res.write('data: alive\n\n');
          endedNormally = true;
          res.end();
        }
      };
      const streamRes = await fetch(`http://127.0.0.1:${port}/mcp/beta`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${GLOBAL_TOKEN}`,
          accept: 'text/event-stream',
        },
      });
      expect(streamRes.status).toBe(200);
      expect(await streamRes.text()).toContain('data: alive');
      expect(streamClosedEarly).toBe(false);
    } finally {
      timeoutSpy.mockRestore();
    }

    // Post-bind server.on('error') reports ListenerFailure, logs error, and closes ingress.
    const rawServer = (ingress as unknown as { server: Server }).server;
    rawServer.emit('error', new Error('post-bind listener failure'));
    await waitFor(() => !ingress.running, 'ingress closed after post-bind server error');
    expect(errors.some((e) => e.code === 'ListenerFailure')).toBe(true);
    expect(
      logs.read({ after: 0 }).entries.some((e) => e.text.includes('post-bind listener failure')),
    ).toBe(true);
  });
});

describe('checkEndpoint extended edge cases', () => {
  test('handles malformed application/json, errorDetail cause & non-Error, 404 with -32601, legacy -32601, REFUSALS statuses, custom PATH/cwd, and 302 redirect', async () => {
    // Malformed JSON with Content-Type: application/json hits JSON.parse catch cleanly.
    const malformedJsonPort = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('not-json{');
    });
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${malformedJsonPort}/mcp/badjson`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath, legacyProtocol: false },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      'The server did not complete the MCP handshake. See Logs.',
    );

    // errorDetail with error.cause and with non-Error rejection.
    const connectCauseSpy = spyOn(Client.prototype, 'connect').mockRejectedValueOnce(
      new Error('outer failure', { cause: new Error('inner root cause') }),
    );
    const causeLogs = new LogBuffer();
    try {
      await expectAsyncGatewayError(
        () =>
          checkEndpoint({
            url: new URL(`http://127.0.0.1:${malformedJsonPort}/mcp/cause`),
            token: GLOBAL_TOKEN,
            server: { command: process.execPath },
            stopped: new AbortController().signal,
            onDiagnostic: (level, values) =>
              causeLogs.append({ server: 'cause', level, source: 'controller' }, values),
          }),
        'BackendFailure',
      );
      expect(causeLogs.read({ after: 0 }).entries[0]?.text).toContain(
        'outer failure (inner root cause)',
      );
    } finally {
      connectCauseSpy.mockRestore();
    }

    const connectStringSpy = spyOn(Client.prototype, 'connect').mockRejectedValueOnce(
      'plain string failure' as unknown as Error,
    );
    const nonErrorLogs = new LogBuffer();
    try {
      await expectAsyncGatewayError(
        () =>
          checkEndpoint({
            url: new URL(`http://127.0.0.1:${malformedJsonPort}/mcp/str`),
            token: GLOBAL_TOKEN,
            server: { command: process.execPath },
            stopped: new AbortController().signal,
            onDiagnostic: (level, values) =>
              nonErrorLogs.append({ server: 'str', level, source: 'controller' }, values),
          }),
        'BackendFailure',
      );
      expect(nonErrorLogs.read({ after: 0 }).entries[0]?.text).toContain('plain string failure');
    } finally {
      connectStringSpy.mockRestore();
    }

    // HTTP 404 with JSON-RPC -32601 must NOT be misclassified as ListenerFailure.
    const notFoundRpcPort = await startMockServer(async (req, res) => {
      const msg = await readBodyJson(req);
      const id = isRecord(msg) ? (msg.id ?? null) : null;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found' },
        }),
      );
    });
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${notFoundRpcPort}/mcp/notfound-rpc`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath, legacyProtocol: false },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      'The server does not support MCP 2026-07-28. Turn on Allow session-based clients, save, and test again.',
    );

    // -32601 when legacyProtocol: true falls through to generic handshake failure.
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${notFoundRpcPort}/mcp/legacy-32601`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath, legacyProtocol: true },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      'The server did not complete the MCP handshake. See Logs.',
    );

    // REFUSALS statuses (405, 413, 415, 429, 503) map to ListenerFailure, while 429 with JSON-RPC code maps to BackendFailure.
    for (const status of [405, 413, 415, 429, 503] as const) {
      const refusalPort = await startMockServer((_req, res) => {
        res.writeHead(status).end();
      });
      await expectAsyncGatewayError(
        () =>
          checkEndpoint({
            url: new URL(`http://127.0.0.1:${refusalPort}/mcp/refusal-${status}`),
            token: GLOBAL_TOKEN,
            server: { command: process.execPath },
            stopped: new AbortController().signal,
          }),
        'ListenerFailure',
        `The gateway refused the test (HTTP ${status}).`,
      );
    }

    const rpc429Port = await startMockServer(async (req, res) => {
      const msg = await readBodyJson(req);
      const id = isRecord(msg) ? (msg.id ?? null) : null;
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: 1001, message: 'Server busy' },
        }),
      );
    });
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${rpc429Port}/mcp/rpc-429`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      'The server did not complete the MCP handshake. See Logs.',
    );

    // Custom server.env.PATH and server.cwd resolved by Bun.which on -32603.
    const binDir = await makeTempDir();
    const customTool = join(binDir, 'bear-mcp-custom-bin');
    await fs.writeFile(customTool, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const rpc32603Port = await startMockServer(async (req, res) => {
      const msg = await readBodyJson(req);
      const id = isRecord(msg) ? (msg.id ?? null) : null;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: 'Process exited' },
        }),
      );
    });

    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${rpc32603Port}/mcp/path-found`),
          token: GLOBAL_TOKEN,
          server: { command: 'bear-mcp-custom-bin', env: { PATH: binDir } },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      "The server stopped before it answered. If Command starts another program, add that program's folder to PATH in Environment, save, and test again. See Logs.",
    );

    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${rpc32603Port}/mcp/cwd-found`),
          token: GLOBAL_TOKEN,
          server: { command: './bear-mcp-custom-bin', cwd: binDir },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      "The server stopped before it answered. If Command starts another program, add that program's folder to PATH in Environment, save, and test again. See Logs.",
    );

    // 302 redirect is rejected (redirect: 'error').
    const redirectPort = await startMockServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${malformedJsonPort}/mcp/other` }).end();
    });
    await expectAsyncGatewayError(
      () =>
        checkEndpoint({
          url: new URL(`http://127.0.0.1:${redirectPort}/mcp/redirect`),
          token: GLOBAL_TOKEN,
          server: { command: process.execPath },
          stopped: new AbortController().signal,
        }),
      'BackendFailure',
      'The server did not complete the MCP handshake. See Logs.',
    );
  });
});

describe('McpGatewayController extended edge cases', () => {
  test('supports recordLocalError, autoStart listener failure, idempotent start, on-disk configError guards, and non-GatewayError wrapping', async () => {
    // open() with autoStart: true when port is already bound -> running: false, operationalError: ListenerFailure
    const busyPort = await startMockServer((_req, res) => {
      res.writeHead(200).end();
    });
    const busyConfigPath = await createTempConfigPath();
    await fs.writeFile(
      busyConfigPath,
      JSON.stringify({
        gateway: { host: '127.0.0.1', port: busyPort, token: GLOBAL_TOKEN, autoStart: true },
        mcpServers: {},
      }),
      { mode: 0o600 },
    );
    const busyController = await McpGatewayController.open(
      busyConfigPath,
      undefined,
      undefined,
      busyPort,
    );
    activeControllers.push(busyController);
    expect(busyController.snapshot().running).toBe(false);
    expect(busyController.snapshot().operationalError?.code).toBe('ListenerFailure');

    // recordLocalError appends error entry to controller logs
    busyController.recordLocalError(new Error('local ui glitch'));
    expect(
      busyController
        .readLogs({ after: 0 })
        .entries.some(
          (e) =>
            e.level === 'error' &&
            e.text.includes('Local application operation failed:') &&
            e.text.includes('local ui glitch'),
        ),
    ).toBe(true);

    // Non-GatewayError from GatewayIngress.open is normalized to ListenerFailure.
    const freePort = await reservePort();
    const okPath = await createTempConfigPath();
    const okController = await McpGatewayController.open(okPath, undefined, undefined, freePort);
    activeControllers.push(okController);

    const openFailSpy = spyOn(GatewayIngress, 'open').mockRejectedValueOnce(
      new Error('raw open crash'),
    );
    try {
      await expectAsyncGatewayError(
        () => okController.start(),
        'ListenerFailure',
        'The listener could not start.',
      );
    } finally {
      openFailSpy.mockRestore();
    }

    // Normal start + idempotent second start while running.
    const s1 = await okController.start();
    expect(s1.running).toBe(true);
    const s2 = await okController.start();
    expect(s2.running).toBe(true);

    // Non-GatewayError inside serial() is wrapped as BackendFailure.
    const badKeyPath = await createTempConfigPath();
    const badKeyPort = await reservePort();
    const { store: throwingGetStore } = createMemoryKeyStore();
    const origGet = throwingGetStore.get;
    let explodeGet = false;
    const wrappedStore: KeyStore = {
      get: async (refs) => {
        if (explodeGet) throw new Error('keychain daemon exploded');
        return origGet(refs);
      },
      set: throwingGetStore.set,
    };
    const keyCtrl = await McpGatewayController.open(
      badKeyPath,
      undefined,
      wrappedStore,
      badKeyPort,
    );
    activeControllers.push(keyCtrl);
    explodeGet = true;
    await expectAsyncGatewayError(
      () =>
        keyCtrl.saveConfig(
          JSON.stringify({
            gateway: {
              host: '127.0.0.1',
              port: badKeyPort,
              tokenRef: '00000000-0000-4000-8000-000000000001',
            },
            mcpServers: {},
          }),
          keyCtrl.snapshot().revision,
        ),
      'BackendFailure',
      'The gateway operation failed.',
    );

    // start() and testServer() while on-disk configError is set reject with InvalidConfig.
    const badDiskPath = await createTempConfigPath();
    await fs.writeFile(badDiskPath, '{invalid', { mode: 0o600 });
    const badDiskPort = await reservePort();
    const badDiskCtrl = await McpGatewayController.open(
      badDiskPath,
      undefined,
      undefined,
      badDiskPort,
    );
    activeControllers.push(badDiskCtrl);
    expect(badDiskCtrl.snapshot().configError?.code).toBe('InvalidConfig');
    await expectAsyncGatewayError(
      () => badDiskCtrl.start(),
      'InvalidConfig',
      'Correct the on-disk configuration before starting.',
    );
    await expectAsyncGatewayError(
      () => badDiskCtrl.testServer('alpha', badDiskCtrl.snapshot().revision),
      'InvalidConfig',
      'Repair the configuration before testing a server.',
    );
  });

  test('handles initial watch failure on symlink directory and runtime watcher failure (WATCH_UNAVAILABLE)', async () => {
    // Initial startWatch failure: symlinked config parent directory
    const baseDir = await makeTempDir();
    const realSub = join(baseDir, 'real');
    const linkSub = join(baseDir, 'link');
    await fs.mkdir(realSub, { mode: 0o700 });
    await fs.symlink(realSub, linkSub);

    const symlinkPort = await reservePort();
    const symlinkCtrl = await McpGatewayController.open(
      join(linkSub, 'mcp.json'),
      undefined,
      undefined,
      symlinkPort,
    );
    activeControllers.push(symlinkCtrl);
    expect(symlinkCtrl.snapshot().configError?.code).toBe('ConfigIO');
    expect(symlinkCtrl.snapshot().configError?.message).toBe(
      'The configuration directory could not be watched.',
    );

    // Runtime watcher failure: replace config directory so lstat inode changes -> WATCH_UNAVAILABLE stops ingress & blocks start/testServer.
    const watchBase = await makeTempDir();
    const watchDir = join(watchBase, 'cfg');
    await fs.mkdir(watchDir, { mode: 0o700 });
    const watchConfigPath = join(watchDir, 'mcp.json');
    const watchPort = await reservePort();
    await fs.writeFile(
      watchConfigPath,
      JSON.stringify({
        gateway: { host: '127.0.0.1', port: watchPort, token: GLOBAL_TOKEN, autoStart: true },
        mcpServers: {},
      }),
      { mode: 0o600 },
    );

    const watchCtrl = await McpGatewayController.open(
      watchConfigPath,
      undefined,
      undefined,
      watchPort,
    );
    activeControllers.push(watchCtrl);
    expect(watchCtrl.snapshot().running).toBe(true);

    // Emit 'error' on the FSWatcher to trigger failWatch deterministically (and test replaced-dir path too).
    const watcher = (
      watchCtrl as unknown as { watcher?: { emit: (event: string, err: Error) => boolean } }
    ).watcher;
    watcher?.emit('error', new Error('watch failed'));

    await waitFor(
      () =>
        !watchCtrl.snapshot().running &&
        watchCtrl.snapshot().configError?.code === 'ConfigIO' &&
        Boolean(
          watchCtrl
            .snapshot()
            .configError?.message.includes('Configuration watching is unavailable'),
        ),
      'runtime watcher failure stopping ingress and recording WATCH_UNAVAILABLE',
    );

    await expectAsyncGatewayError(
      () => watchCtrl.start(),
      'ConfigIO',
      'Configuration watching is unavailable; reopen the controller before starting.',
    );
    await expectAsyncGatewayError(
      () => watchCtrl.testServer('alpha', watchCtrl.snapshot().revision),
      'ConfigIO',
      'Configuration watching is unavailable; reopen the controller before starting.',
    );

    // Also exercise verify() failing when the watched directory is replaced with a new inode.
    const replaceBase = await makeTempDir();
    const replaceDir = join(replaceBase, 'cfg');
    await fs.mkdir(replaceDir, { mode: 0o700 });
    const replaceConfigPath = join(replaceDir, 'mcp.json');
    const replacePort = await reservePort();
    await fs.writeFile(
      replaceConfigPath,
      JSON.stringify({
        gateway: { host: '127.0.0.1', port: replacePort, token: GLOBAL_TOKEN },
        mcpServers: {},
      }),
      { mode: 0o600 },
    );
    const replaceCtrl = await McpGatewayController.open(
      replaceConfigPath,
      undefined,
      undefined,
      replacePort,
    );
    activeControllers.push(replaceCtrl);

    // Rename away and recreate directory with a different inode, then trigger fs.watch on both paths.
    await fs.rename(replaceDir, join(replaceBase, 'cfg-old'));
    await fs.mkdir(replaceDir, { mode: 0o700 });
    await fs.writeFile(join(replaceBase, 'cfg-old', 'touch'), '1');
    await fs.writeFile(join(replaceDir, 'mcp.json'), '{}', { mode: 0o600 });

    await waitFor(
      () =>
        replaceCtrl.snapshot().configError?.code === 'ConfigIO' &&
        Boolean(
          replaceCtrl
            .snapshot()
            .configError?.message.includes('Configuration watching is unavailable'),
        ),
      'verify() detecting replaced config directory inode',
    );
  });

  test('supports migrateKeys ineligible server, live saveConfig reconcile vs restart, stop/close retry on ingress failure, and concurrent close deduplication', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: { host: '127.0.0.1', port, token: GLOBAL_TOKEN },
        mcpServers: {
          alpha: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
      }),
      { mode: 0o600 },
    );
    const { store } = createMemoryKeyStore();
    const controller = await McpGatewayController.open(configPath, undefined, store, port);
    activeControllers.push(controller);

    const started = await controller.start();
    expect(started.running).toBe(true);

    // migrateKeys with an ineligible server name rejects with InvalidConfig.
    await expectAsyncGatewayError(
      () => controller.migrateKeys({ gateway: false, servers: ['alpha'] }, started.revision),
      'InvalidConfig',
      'These keys can no longer be moved; review them again.',
    );

    const getIngress = () => (controller as unknown as { ingress?: GatewayIngress }).ingress;
    const initialIngress = getIngress();
    expect(initialIngress).toBeDefined();

    // Live saveConfig changing only mcpServers reconciles in-place (same GatewayIngress instance).
    const reconcileSnap = await controller.saveConfig(
      JSON.stringify({
        gateway: { host: '127.0.0.1', port, token: GLOBAL_TOKEN },
        mcpServers: {
          alpha: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
          beta: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
      }),
      started.revision,
    );
    expect(reconcileSnap.running).toBe(true);
    expect(getIngress()).toBe(initialIngress);

    // Live saveConfig changing gateway.token restarts GatewayIngress (new instance & new token enforced).
    const tokenSnap = await controller.saveConfig(
      JSON.stringify({
        gateway: { host: '127.0.0.1', port, token: BETA_TOKEN },
        mcpServers: {
          alpha: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
      }),
      reconcileSnap.revision,
    );
    expect(tokenSnap.running).toBe(true);
    const afterTokenIngress = getIngress();
    expect(afterTokenIngress).not.toBe(initialIngress);

    const oldTokenRes = await fetch(`http://127.0.0.1:${port}/mcp/alpha`, {
      method: 'GET',
      headers: { authorization: `Bearer ${GLOBAL_TOKEN}` },
    });
    expect(oldTokenRes.status).toBe(401);

    // Live saveConfig changing gateway.allowedPeers restarts GatewayIngress (new instance).
    (
      controller as unknown as {
        config: { gateway: { allowedPeers?: string[] } };
      }
    ).config.gateway.allowedPeers = ['10.0.0.0/8'];
    const peersSnap = await controller.saveConfig(
      JSON.stringify({
        gateway: {
          host: '127.0.0.1',
          port,
          token: BETA_TOKEN,
        },
        mcpServers: {
          alpha: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
      }),
      tokenSnap.revision,
    );
    expect(peersSnap.running).toBe(true);
    const afterPeersIngress = getIngress();
    expect(afterPeersIngress).not.toBe(afterTokenIngress);

    // stop() retry when ingress.close() rejects once.
    if (!afterPeersIngress) throw new Error('Expected live ingress');
    const liveIngress = afterPeersIngress;
    const origIngressClose = liveIngress.close.bind(liveIngress);
    let failCloseOnce = true;
    liveIngress.close = async () => {
      if (failCloseOnce) {
        failCloseOnce = false;
        throw new Error('shutdown stuck');
      }
      return origIngressClose();
    };
    await expectAsyncGatewayError(() => controller.stop(), 'BackendFailure');
    const stoppedSnap = await controller.stop();
    expect(stoppedSnap.running).toBe(false);

    // Restart, then test close() retry when ingress.close() rejects once + concurrent close() deduplication.
    await controller.start();
    const restartedIngress = getIngress();
    if (!restartedIngress) throw new Error('Expected restarted ingress');
    const origRestartedClose = restartedIngress.close.bind(restartedIngress);
    let failCloseForClose = true;
    restartedIngress.close = async () => {
      if (failCloseForClose) {
        failCloseForClose = false;
        throw new Error('close stuck');
      }
      return origRestartedClose();
    };
    await expectAsyncGatewayError(() => controller.close(), 'BackendFailure');

    // Retry close() and verify concurrent close() calls return the exact same promise.
    const close1 = controller.close();
    const close2 = controller.close();
    expect(close1).toBe(close2);
    await close1;
  });

  test('awaitInterface polls and auto-restarts when mocked interface returns, and aborts recovery on stop()', async () => {
    const loopbackOnly: ReturnType<typeof os.networkInterfaces> = {
      lo0: [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
    };

    let present = true;
    const netSpy = spyOn(os, 'networkInterfaces').mockImplementation(() =>
      present ? loopbackOnly : {},
    );
    const realSetInterval = globalThis.setInterval;
    const intervalSpy = spyOn(globalThis, 'setInterval').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => realSetInterval(fn, ms === 1_000 ? 25 : ms, ...args)) as typeof setInterval);

    try {
      const port = await reservePort();
      const configPath = await createTempConfigPath();
      const controller = await McpGatewayController.open(configPath, undefined, undefined, port);
      activeControllers.push(controller);

      await controller.start();
      expect(controller.snapshot().running).toBe(true);

      // Drop interface: monitor detects loss -> controller enters awaitInterface polling.
      present = false;
      await waitFor(
        () => !controller.snapshot().running,
        'controller stopped after interface loss',
      );
      expect(controller.snapshot().operationalError?.code).toBe('NetworkPolicy');

      // Wait a couple ticks while interface is still missing (exercises catch branch in awaitInterface).
      await Bun.sleep(60);
      expect(controller.snapshot().running).toBe(false);

      // Restore interface: awaitInterface restarts the gateway automatically.
      present = true;
      await waitFor(
        () =>
          controller.snapshot().running &&
          controller
            .readLogs({ after: 0 })
            .entries.some((e) =>
              e.text.includes('The selected interface returned; the gateway listener restarted.'),
            ),
        'controller auto-restarted after interface returned',
      );

      // Drop interface again, then call stop() to verify recovery polling is cancelled and does not restart when interface returns.
      present = false;
      await waitFor(
        () => !controller.snapshot().running,
        'controller stopped on second interface loss',
      );
      await controller.stop();
      present = true;
      await Bun.sleep(80);
      expect(controller.snapshot().running).toBe(false);
    } finally {
      intervalSpy.mockRestore();
      netSpy.mockRestore();
    }
  });

  test('external config edit followed immediately by stop() still reloads after the 20 ms debounce window', async () => {
    const port = await reservePort();
    const configPath = await createTempConfigPath();
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: { host: '127.0.0.1', port, token: GLOBAL_TOKEN },
        mcpServers: {
          alpha: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
      }),
      { mode: 0o600 },
    );

    const controller = await McpGatewayController.open(configPath, undefined, undefined, port);
    activeControllers.push(controller);
    const started = await controller.start();
    const rev1 = started.revision;
    expect(started.running).toBe(true);

    // Write rev-2 and stop immediately within the 20 ms fs.watch debounce window.
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: { host: '127.0.0.1', port, token: GLOBAL_TOKEN },
        mcpServers: {
          alpha: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
          beta: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
      }),
      { mode: 0o600 },
    );
    await controller.stop();

    await waitFor(
      () => controller.snapshot().revision !== rev1,
      'debounced watcher reload completing after stop()',
    );
    expect(controller.snapshot().running).toBe(false);
    expect(controller.snapshot().servers.map((s) => s.name)).toContain('beta');
  });
});
