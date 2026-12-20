import { describe, expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  backendSummary,
  closeMount,
  createMount,
  type GatewayMount,
  MODERN_VERSION,
  type ModernChild,
  RetainedChildren,
} from '@mcp-gateway/core/adapter';
import { GatewayError } from '@mcp-gateway/core/errors';
import {
  BACKEND_CAPACITY_ERROR,
  BackendCalls,
  MAX_BACKEND_MESSAGE_BYTES,
  ResourceAdmission,
} from '@mcp-gateway/core/limits';
import { LogBuffer } from '@mcp-gateway/core/logs';
import type { GatewayRequest } from '@mcp-gateway/core/sessions';
import type { StdioServerConfig } from '@mcp-gateway/shared/types';
import {
  createMountHarness,
  encodeBase64Header,
  modernMeta,
  parseSseMessages,
  registerAsyncCleanups,
} from '../helpers/http-mount';

const GENERIC_BACKEND_SUMMARY = 'A backend operation failed. Open Logs for details.';

const trackCleanup = registerAsyncCleanups();

const STDIO_SERVER_SCRIPT = `
let buffer = '';
process.stdin.setEncoding('utf8');
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'server/discover') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          supportedVersions: ['2026-07-28'],
          protocolVersion: '2026-07-28',
          serverInfo: { name: 'stdio-fixture', version: '1.2.3' },
          capabilities: { tools: { listChanged: false }, resources: {} },
        },
      });
    } else if (msg.method === 'ping') {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'prompts/get') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: { description: 'ok', messages: [{ role: 'user', content: { type: 'text', text: msg.params?.name ?? '' } }] },
      });
    } else if (msg.method === 'tools/list') {
      const cursor = msg.params?.cursor;
      if (process.env.TOOLS_CURSOR_MODE === 'loop') {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [], nextCursor: 'loop' },
        });
      } else if (process.env.TOOLS_CURSOR_MODE === 'paged' && !cursor) {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [{ name: 'page1_tool', inputSchema: { type: 'object', properties: {} } }],
            nextCursor: 'page-2',
          },
        });
      } else if (process.env.TOOLS_CURSOR_MODE === 'paged' && cursor === 'page-2') {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'page2_nested',
                inputSchema: {
                  type: 'object',
                  properties: {
                    filter: {
                      type: 'object',
                      properties: {
                        region: { type: 'string', 'x-mcp-header': 'Region' },
                      },
                    },
                  },
                },
              },
            ],
          },
        });
      } else if (process.env.TOOLS_LIST_MODE === 'no-tools') {
        write({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (process.env.TOOLS_LIST_MODE === 'rpc-error') {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'tools unavailable' } });
      } else {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'echo',
                inputSchema: {
                  type: 'object',
                  properties: {
                    text: { type: 'string' },
                    tenant: { type: 'string', 'x-mcp-header': 'Tenant' },
                    count: { type: 'integer', 'x-mcp-header': 'Count' },
                  },
                },
              },
              {
                name: 'stream_tool',
                inputSchema: { type: 'object', properties: {} },
              },
              {
                name: 'café/tool',
                inputSchema: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', 'x-mcp-header': 'Label' },
                  },
                },
              },
            ],
          },
        });
      }
    } else if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      if (name === 'stream_tool') {
        write({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken: 'p1', progress: 1, total: 2 },
        });
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'streamed-ok' }] },
        });
      } else if (name === 'wizard') {
        const state = msg.params?.requestState;
        if (!state) {
          write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              resultType: 'input_required',
              requestState: 'step-1',
              pid: process.pid,
            },
          });
          if (msg.params?.arguments?.exitAfterRetain) {
            setTimeout(() => process.exit(0), 30);
          }
        } else {
          write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              resultType: 'completed',
              restoredState: state,
              pid: process.pid,
            },
          });
        }
      } else if (name === 'server_request_tool') {
        write({
          jsonrpc: '2.0',
          id: 99,
          method: 'sampling/createMessage',
          params: {},
        });
      } else {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ name, arguments: msg.params?.arguments ?? {} }),
              },
            ],
          },
        });
      }
    } else if (msg.method === 'resources/read') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: { contents: [{ uri: msg.params?.uri, text: 'resource-body' }] },
      });
    } else if (msg.method === 'notifications/custom_fail') {
      process.exit(1);
    } else if (msg.method === 'notifications/custom_ok') {
      // Wait for stdin EOF from LeasedStdio.finish() and exit 0 cleanly.
    } else if (msg.id !== undefined) {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Method not found' },
      });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;

const stdioFixtureConfig = (overrides: Partial<StdioServerConfig> = {}) => ({
  command: process.execPath,
  args: ['-e', STDIO_SERVER_SCRIPT],
  ...overrides,
});

describe('backendSummary', () => {
  test('classifies allowlisted POSIX/network error codes including nested cause', () => {
    for (const code of [
      'EADDRINUSE',
      'EACCES',
      'ENOENT',
      'EPERM',
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'ENOTFOUND',
    ]) {
      expect(backendSummary([{ code }])).toBe(
        `Backend failed (${code}). Check the executable, permissions or connection. Open Logs for details.`,
      );
    }
    const wrapped = new Error('spawn failed', { cause: { code: 'ENOENT' } });
    expect(backendSummary(['MCP child failed:', wrapped])).toBe(
      'Backend failed (ENOENT). Check the executable, permissions or connection. Open Logs for details.',
    );
  });

  test('falls back to generic summary for non-allowlisted code EADDRNOTAVAIL', () => {
    expect(backendSummary([{ code: 'EADDRNOTAVAIL' }])).toBe(GENERIC_BACKEND_SUMMARY);
  });

  test('classifies child exit codes (-1..255) and signal exits, rejecting invalid values', () => {
    expect(backendSummary(['Child exited: code=1, signal=null'])).toBe(
      'Backend process exited (code 1, signal null). Open Logs for details.',
    );
    expect(backendSummary(['Child exited: code=-1, signal=null'])).toBe(
      'Backend process exited (code -1, signal null). Open Logs for details.',
    );
    expect(backendSummary(['Child exited: code=-2, signal=null'])).toBe(GENERIC_BACKEND_SUMMARY);
    expect(backendSummary([new Error('Child exited: code=127, signal=null')])).toBe(
      'Backend process exited (code 127, signal null). Open Logs for details.',
    );
    expect(backendSummary(['Child exited: code=null, signal=SIGTERM'])).toBe(
      'Backend process exited (code null, signal SIGTERM). Open Logs for details.',
    );
    expect(backendSummary([new Error('Child exited: code=null, signal=SIGKILL')])).toBe(
      'Backend process exited (code null, signal SIGKILL). Open Logs for details.',
    );
    expect(backendSummary(['Child exited: code=300, signal=null'])).toBe(GENERIC_BACKEND_SUMMARY);
    expect(backendSummary(['Child exited: code=null, signal=SIGFAKE'])).toBe(
      GENERIC_BACKEND_SUMMARY,
    );
  });

  test('returns generic fallback for unknown errors, circular objects, getter traps, and hostile Proxy', () => {
    expect(backendSummary([])).toBe(GENERIC_BACKEND_SUMMARY);
    expect(backendSummary(['unexpected failure', new Error('sensitive secret=abc')])).toBe(
      GENERIC_BACKEND_SUMMARY,
    );

    const circular: Record<string, unknown> = {};
    circular.cause = circular;
    expect(backendSummary([circular])).toBe(GENERIC_BACKEND_SUMMARY);

    let getterInvoked = false;
    const trap = Object.defineProperty({}, 'code', {
      enumerable: true,
      get() {
        getterInvoked = true;
        return 'ENOENT';
      },
    });
    expect(backendSummary([trap])).toBe(GENERIC_BACKEND_SUMMARY);
    expect(getterInvoked).toBe(false);

    const hostileProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('hostile proxy trap');
        },
      },
    );
    expect(backendSummary([hostileProxy])).toBe(GENERIC_BACKEND_SUMMARY);
  });
});

describe('closeMount', () => {
  test('caches mount.close() promise so concurrent and repeat calls share one cleanup', async () => {
    let closeCalls = 0;
    let releaseClose!: () => void;
    const mount: GatewayMount = {
      handle: async () => {},
      close: () => {
        closeCalls++;
        return new Promise<void>((resolve) => {
          releaseClose = resolve;
        });
      },
    };

    const first = closeMount(mount);
    const second = closeMount(mount);
    await Promise.resolve();
    expect(closeCalls).toBe(1);

    releaseClose();
    await Promise.all([first, second]);

    await closeMount(mount);
    expect(closeCalls).toBe(1);
  });

  test('wraps mount.close() rejection as ShutdownFailure GatewayError and invokes onFailure', async () => {
    let closeCalls = 0;
    const rootCause = new Error('cleanup refused');
    const mount: GatewayMount = {
      handle: async () => {},
      close: async () => {
        closeCalls++;
        throw rootCause;
      },
    };

    const observed: unknown[] = [];
    let caught: unknown;
    try {
      await closeMount(mount, (error) => observed.push(error));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GatewayError);
    expect((caught as GatewayError).code).toBe('ShutdownFailure');
    expect((caught as GatewayError).message).toBe('Backend cleanup did not complete successfully.');
    expect(observed).toEqual([rootCause]);
    expect(closeCalls).toBe(1);

    // Subsequent retries reuse the cached rejection without re-invoking mount.close().
    let retryCaught: unknown;
    try {
      await closeMount(mount, (error) => observed.push(error));
    } catch (error) {
      retryCaught = error;
    }
    expect(retryCaught).toBeInstanceOf(GatewayError);
    expect((retryCaught as GatewayError).code).toBe('ShutdownFailure');
    expect(observed).toEqual([rootCause, rootCause]);
    expect(closeCalls).toBe(1);
  });

  test('times out hanging mount.close() with ShutdownFailure and passes deadline error to onFailure', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => origSetTimeout(fn, ms === 8_000 ? 15 : ms, ...args)) as typeof setTimeout);
    try {
      const hangingMount: GatewayMount = {
        handle: async () => {},
        close: () => new Promise<void>(() => {}),
      };
      const observed: unknown[] = [];
      let caught: unknown;
      try {
        await closeMount(hangingMount, (error) => observed.push(error));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GatewayError);
      expect((caught as GatewayError).code).toBe('ShutdownFailure');
      expect(observed).toHaveLength(1);
      expect(observed[0]).toBeInstanceOf(GatewayError);
      expect((observed[0] as GatewayError).message).toBe('Backend cleanup exceeded its deadline.');
    } finally {
      timerSpy.mockRestore();
    }
  });
});

describe('createMount stateless 2026-07-28 stdio bridging and header validation', () => {
  test('bridges server/discover returning supportedVersions, protocolVersion, serverInfo, and capabilities', async () => {
    const harness = await createMountHarness({ server: stdioFixtureConfig(), trackCleanup });

    const response = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'discover-1',
        method: 'server/discover',
        params: { _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'server/discover',
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: 'discover-1',
      result: {
        supportedVersions: [MODERN_VERSION],
        protocolVersion: MODERN_VERSION,
        serverInfo: { name: 'stdio-fixture', version: '1.2.3' },
        capabilities: { tools: { listChanged: false }, resources: {} },
      },
    });
    await harness.waitForIdle();
    expect(harness.diagnostics).toEqual([]);
  });

  test('bridges ping, tools/call (JSON and SSE), prompts/get, optional null/undefined x-mcp-header args, and base64-encoded non-ASCII headers', async () => {
    const harness = await createMountHarness({ server: stdioFixtureConfig(), trackCleanup });

    // 1. ping
    const pingRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
        params: { _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'ping',
      },
    );
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

    // 2. tools/call with mirrored x-mcp-header params (string + integer matching 42.0 === 42)
    const callRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: { text: 'hello', tenant: 'acme', count: 42 },
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'echo',
        'mcp-param-tenant': 'acme',
        'mcp-param-count': '42.0',
      },
    );
    expect(callRes.status).toBe(200);
    expect(callRes.headers.get('content-type')).toContain('application/json');
    expect(await callRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              name: 'echo',
              arguments: { text: 'hello', tenant: 'acme', count: 42 },
            }),
          },
        ],
      },
    });

    // 2b. Optional x-mcp-header arguments that are null or omitted are skipped without requiring headers.
    const optionalNullRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: '2b',
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: { text: 'only-text', tenant: null },
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'echo',
      },
    );
    expect(optionalNullRes.status).toBe(200);

    // 2c. prompts/get mirrors mcp-name.
    const promptOk = await harness.post(
      {
        jsonrpc: '2.0',
        id: '2c',
        method: 'prompts/get',
        params: { name: 'summarize', _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'prompts/get',
        'mcp-name': 'summarize',
      },
    );
    expect(promptOk.status).toBe(200);
    const promptBad = await harness.post(
      {
        jsonrpc: '2.0',
        id: '2d',
        method: 'prompts/get',
        params: { name: 'summarize', _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'prompts/get',
        'mcp-name': 'wrong-prompt',
      },
    );
    expect(promptBad.status).toBe(400);
    expect(await promptBad.json()).toEqual({
      jsonrpc: '2.0',
      id: '2d',
      error: {
        code: -32020,
        message: 'Request header mcp-name does not match the request body',
      },
    });

    // 3. tools/call with =?base64?...?= encoded non-ASCII tool name and parameter
    const nonAsciiCall = await harness.post(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'café/tool',
          arguments: { label: 'résumé' },
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': encodeBase64Header('café/tool'),
        'mcp-param-label': encodeBase64Header('résumé'),
      },
    );
    expect(nonAsciiCall.status).toBe(200);
    expect(await nonAsciiCall.json()).toEqual({
      jsonrpc: '2.0',
      id: 3,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ name: 'café/tool', arguments: { label: 'résumé' } }),
          },
        ],
      },
    });

    // 4. resources/read with =?base64?...?= encoded non-ASCII URI
    const resourceUri = 'file:///données/note.md';
    const resourceRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: resourceUri, _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'resources/read',
        'mcp-name': encodeBase64Header(resourceUri),
      },
    );
    expect(resourceRes.status).toBe(200);
    expect(await resourceRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: { contents: [{ uri: resourceUri, text: 'resource-body' }] },
    });

    // 5. tools/call returning a progress notification + terminal result upgrades to SSE
    const sseRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'stream_tool', arguments: {}, _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'stream_tool',
      },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const frames = parseSseMessages(await sseRes.text());
    expect(frames).toEqual([
      {
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: 'p1', progress: 1, total: 2 },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        result: { content: [{ type: 'text', text: 'streamed-ok' }] },
      },
    ]);

    await harness.waitForIdle();
    expect(harness.diagnostics).toEqual([]);
  });

  test('rejects mismatched mcp-method, mcp-name, invalid UTF-8 base64, mcp-protocol-version, and mcp-param-* headers with HTTP 400 and -32020', async () => {
    const harness = await createMountHarness({ server: stdioFixtureConfig(), trackCleanup });

    // Mismatched mcp-method
    const badMethod = await harness.post(
      { jsonrpc: '2.0', id: 10, method: 'ping', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/list' },
    );
    expect(badMethod.status).toBe(400);
    expect(await badMethod.json()).toEqual({
      jsonrpc: '2.0',
      id: 10,
      error: {
        code: -32020,
        message: 'Request header mcp-method does not match the request body',
      },
    });

    // Mismatched mcp-name
    const badName = await harness.post(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'echo', arguments: {}, _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'other-tool',
      },
    );
    expect(badName.status).toBe(400);
    expect(await badName.json()).toEqual({
      jsonrpc: '2.0',
      id: 11,
      error: {
        code: -32020,
        message: 'Request header mcp-name does not match the request body',
      },
    });

    // Malformed =?base64?...?= in mcp-name
    const badBase64 = await harness.post(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'echo', arguments: {}, _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': '=?base64?not-valid-base64!?=',
      },
    );
    expect(badBase64.status).toBe(400);
    expect(await badBase64.json()).toEqual({
      jsonrpc: '2.0',
      id: 12,
      error: {
        code: -32020,
        message: 'Request header mcp-name does not match the request body',
      },
    });

    // Valid base64 decoding to invalid UTF-8 bytes (0xff 0xfe) in decodedHeader -> 400 -32020
    const badUtf8Base64 = await harness.post(
      {
        jsonrpc: '2.0',
        id: '12b',
        method: 'tools/call',
        params: { name: 'echo', arguments: {}, _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': '=?base64?//4=?=',
      },
    );
    expect(badUtf8Base64.status).toBe(400);
    expect(await badUtf8Base64.json()).toEqual({
      jsonrpc: '2.0',
      id: '12b',
      error: {
        code: -32020,
        message: 'Request header mcp-name does not match the request body',
      },
    });

    // Mismatched mcp-protocol-version
    const badVersion = await harness.post(
      { jsonrpc: '2.0', id: 13, method: 'ping', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': '2025-11-25', 'mcp-method': 'ping' },
    );
    expect(badVersion.status).toBe(400);
    expect(await badVersion.json()).toEqual({
      jsonrpc: '2.0',
      id: 13,
      error: {
        code: -32020,
        message: 'Request header mcp-protocol-version does not match the request body',
      },
    });

    // Mismatched mcp-param-* vs tool inputSchema x-mcp-header
    const badParam = await harness.post(
      {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: { tenant: 'acme', count: 5 },
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'echo',
        'mcp-param-tenant': 'wrong-tenant',
        'mcp-param-count': '5',
      },
    );
    expect(badParam.status).toBe(400);
    expect(await badParam.json()).toEqual({
      jsonrpc: '2.0',
      id: 14,
      error: {
        code: -32020,
        message: 'Request header mcp-param-tenant does not match the request body',
      },
    });

    // Integer param receiving non-numeric header -> 400 -32020
    const nonNumericInt = await harness.post(
      {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: { tenant: 'acme', count: 5 },
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'echo',
        'mcp-param-tenant': 'acme',
        'mcp-param-count': 'not-a-number',
      },
    );
    expect(nonNumericInt.status).toBe(400);
    expect(await nonNumericInt.json()).toEqual({
      jsonrpc: '2.0',
      id: 15,
      error: {
        code: -32020,
        message: 'Request header mcp-param-count does not match the request body',
      },
    });

    await harness.waitForIdle();
    // HeaderMismatch is client-caused and must not mark the backend as failed.
    expect(harness.diagnostics).toEqual([]);
  });

  test('rejects pre-2026-07-28 requests with HTTP 400 and UNSUPPORTED_PROTOCOL_ERROR when legacyProtocol is not enabled', async () => {
    const harness = await createMountHarness({
      server: stdioFixtureConfig({ legacyProtocol: false }),
      trackCleanup,
    });

    const expectedError = {
      code: -32600,
      message: 'Only MCP protocol version 2026-07-28 is supported.',
    };

    // Legacy initialize without mcp-protocol-version header or _meta envelope
    const legacyInit = await harness.post({
      jsonrpc: '2.0',
      id: 20,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'legacy-client', version: '1.0' },
      },
    });
    expect(legacyInit.status).toBe(400);
    expect(await legacyInit.json()).toEqual({
      jsonrpc: '2.0',
      id: 20,
      error: expectedError,
    });

    // initialize even with modern 2026-07-28 envelope is also refused
    const modernInit = await harness.post(
      {
        jsonrpc: '2.0',
        id: 21,
        method: 'initialize',
        params: { _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'initialize',
      },
    );
    expect(modernInit.status).toBe(400);
    expect(await modernInit.json()).toEqual({
      jsonrpc: '2.0',
      id: 21,
      error: expectedError,
    });

    // Envelope claiming older revision 2025-11-25
    const olderRevision = await harness.post(
      {
        jsonrpc: '2.0',
        id: 22,
        method: 'ping',
        params: { _meta: modernMeta('2025-11-25') },
      },
      {
        'mcp-protocol-version': '2025-11-25',
        'mcp-method': 'ping',
      },
    );
    expect(olderRevision.status).toBe(400);
    expect(await olderRevision.json()).toEqual({
      jsonrpc: '2.0',
      id: 22,
      error: expectedError,
    });

    await harness.waitForIdle();
    expect(harness.diagnostics).toEqual([]);
  });

  test('decodes base64 mcp-protocol-version headers identically to plain headers when _meta is absent', async () => {
    const harness = await createMountHarness({
      server: stdioFixtureConfig({ legacyProtocol: false }),
      trackCleanup,
    });

    const unsupportedError = {
      code: -32600,
      message: 'Only MCP protocol version 2026-07-28 is supported.',
    };
    const missingEnvelopeError = {
      code: -32602,
      message: 'Modern request requires _meta envelope',
    };

    // Legacy request: plain vs base64 '2025-11-25' both hit legacy rejection (-32600), not -32602.
    for (const version of ['2025-11-25', encodeBase64Header('2025-11-25')]) {
      const reqRes = await harness.post(
        { jsonrpc: '2.0', id: 30, method: 'ping' },
        { 'mcp-protocol-version': version },
      );
      expect(reqRes.status).toBe(400);
      expect(await reqRes.json()).toEqual({
        jsonrpc: '2.0',
        id: 30,
        error: unsupportedError,
      });

      // Legacy notification: plain vs base64 '2025-11-25' both hit legacy rejection (-32600).
      const notifRes = await harness.post(
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { 'mcp-protocol-version': version },
      );
      expect(notifRes.status).toBe(400);
      expect(await notifRes.json()).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: unsupportedError,
      });
    }

    // Modern request without _meta: plain vs base64 MODERN_VERSION both reject with -32602.
    for (const version of [MODERN_VERSION, encodeBase64Header(MODERN_VERSION)]) {
      const reqRes = await harness.post(
        { jsonrpc: '2.0', id: 31, method: 'ping' },
        { 'mcp-protocol-version': version },
      );
      expect(reqRes.status).toBe(400);
      expect(await reqRes.json()).toEqual({
        jsonrpc: '2.0',
        id: 31,
        error: missingEnvelopeError,
      });

      // Modern notification without _meta: plain vs base64 MODERN_VERSION both return 202.
      const notifRes = await harness.post(
        { jsonrpc: '2.0', method: 'notifications/custom_ok' },
        { 'mcp-protocol-version': version, 'mcp-method': 'notifications/custom_ok' },
      );
      expect(notifRes.status).toBe(202);
    }

    await harness.waitForIdle();
    expect(harness.diagnostics).toEqual([]);
  });
});

describe('createMount resource and call capacity enforcement', () => {
  test('BackendCalls(1) refuses concurrent second call with 429 and JSON-RPC 1001, then releases slot on completion', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bear-mcp-calls-'));
    trackCleanup(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const arrivedPath = join(tempDir, 'arrived.marker');
    const releasePath = join(tempDir, 'release.marker');

    const heldScript = `
const fs = require("node:fs");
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
      write({ jsonrpc: "2.0", id: msg.id, result: { supportedVersions: ["2026-07-28"] } });
    } else if (msg.method === "tools/list") {
      const arrived = process.env.ARRIVED_PATH;
      const release = process.env.RELEASE_PATH;
      if (arrived && release && !fs.existsSync(arrived)) {
        fs.writeFileSync(arrived, "1");
        const timer = setInterval(() => {
          if (fs.existsSync(release)) {
            clearInterval(timer);
            write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ok" }] } });
          }
        }, 10);
      } else {
        write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ok" }] } });
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', heldScript],
        env: { ARRIVED_PATH: arrivedPath, RELEASE_PATH: releasePath },
      },
      calls: new BackendCalls(1),
      trackCleanup,
    });

    // Hold call 1 in flight
    const firstPromise = harness.post(
      { jsonrpc: '2.0', id: 'call-1', method: 'tools/list', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/list' },
    );
    const deadline = Date.now() + 5_000;
    while (!existsSync(arrivedPath)) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for first call to arrive.');
      await Bun.sleep(10);
    }

    // Concurrent call 2 must be refused with HTTP 429 and JSON-RPC code 1001
    const secondRes = await harness.post(
      { jsonrpc: '2.0', id: 'call-2', method: 'tools/list', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/list' },
    );
    expect(secondRes.status).toBe(429);
    expect(await secondRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'call-2',
      error: {
        code: BACKEND_CAPACITY_ERROR.code,
        message: BACKEND_CAPACITY_ERROR.message,
      },
    });
    expect(BACKEND_CAPACITY_ERROR.code).toBe(1001);

    // Release call 1 and confirm it succeeds
    writeFileSync(releasePath, '1');
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'call-1',
      result: { tools: [{ name: 'ok' }] },
    });
    await harness.waitForIdle();

    // After call 1 completes, the slot is released and a subsequent call succeeds
    const thirdRes = await harness.post(
      { jsonrpc: '2.0', id: 'call-3', method: 'tools/list', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/list' },
    );
    expect(thirdRes.status).toBe(200);
    expect(await thirdRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'call-3',
      result: { tools: [{ name: 'ok' }] },
    });
    await harness.waitForIdle();
    expect(harness.diagnostics).toEqual([]);
  });

  test('ResourceAdmission(0) refuses new stdio request cleanly with 429 without spawning child processes', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bear-mcp-adapter-'));
    trackCleanup(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const markerPath = join(tempDir, 'spawned.marker');
    const calls = new BackendCalls(1);

    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'spawned');`],
      },
      admission: new ResourceAdmission(0),
      calls,
      trackCleanup,
    });

    const response = await harness.post(
      { jsonrpc: '2.0', id: 'no-slot', method: 'ping', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'ping' },
    );

    expect(response.status).toBe(429);
    await harness.waitForIdle();
    expect(existsSync(markerPath)).toBe(false);
    expect(harness.diagnostics).toEqual([]);

    // BackendCalls slot must also be released when admission refused before child creation.
    const owner = calls.owner();
    expect(calls.admit(owner, 'after-refusal')).toBe(true);
    calls.settleOwner(owner);
  });

  test('ResourceAdmission(1) releases lease after stdio child cleanup so subsequent requests succeed', async () => {
    const admission = new ResourceAdmission(1);
    const harness = await createMountHarness({
      server: stdioFixtureConfig(),
      admission,
      trackCleanup,
    });

    const first = await harness.post(
      { jsonrpc: '2.0', id: 101, method: 'ping', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'ping' },
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ jsonrpc: '2.0', id: 101, result: {} });
    await harness.waitForIdle();

    const second = await harness.post(
      { jsonrpc: '2.0', id: 102, method: 'ping', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'ping' },
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ jsonrpc: '2.0', id: 102, result: {} });
    await harness.waitForIdle();

    // Confirm the single ResourceAdmission lease is completely released back to the pool.
    const lease = admission.acquire();
    expect(lease).toBeDefined();
    lease?.release();
    expect(harness.diagnostics).toEqual([]);
  });

  test('legacy sessions.reserve releases session lease when resource admission is exhausted', async () => {
    const sessionAdmission = new ResourceAdmission(1);
    const harness = await createMountHarness({
      server: stdioFixtureConfig({ legacyProtocol: true }),
      admission: new ResourceAdmission(0),
      sessionAdmission,
      trackCleanup,
    });

    const response = await harness.post({
      jsonrpc: '2.0',
      id: 'init-cap',
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'legacy', version: '1.0' },
      },
    });
    expect(response.status).toBe(429);
    await harness.waitForIdle();

    // Verify the session lease acquired before admission failed was released cleanly.
    const lease = sessionAdmission.acquire();
    expect(lease).toBeDefined();
    lease?.release();
  });
});

describe('RetainedChildren continuation lifecycle, findToolSchema pagination, and modern protocol edge cases', () => {
  test('EDGE-08: input_required mints sgw:<uuid> continuation handle, reuses retained child, and rejects expired or exited handles with -32602', async () => {
    const harness = await createMountHarness({
      server: stdioFixtureConfig(),
      trackCleanup,
    });

    // 1. Initial call returns input_required -> gateway rewrites requestState to sgw:<uuid>
    const step1Res = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'cont-1',
        method: 'tools/call',
        params: {
          name: 'wizard',
          arguments: {},
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'wizard',
      },
    );
    expect(step1Res.status).toBe(200);
    const step1Body = (await step1Res.json()) as {
      jsonrpc: string;
      id: string;
      result: { resultType: string; requestState: string; pid: number };
    };
    expect(step1Body.result.resultType).toBe('input_required');
    expect(step1Body.result.requestState).toMatch(/^sgw:[0-9a-f-]{36}$/);
    const retainedHandle = step1Body.result.requestState;
    const initialPid = step1Body.result.pid;

    // 2. Follow-up request with params.requestState = "sgw:..." reuses the same child and restores 'step-1'
    const step2Res = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'cont-2',
        method: 'tools/call',
        params: {
          name: 'wizard',
          arguments: {},
          requestState: retainedHandle,
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'wizard',
      },
    );
    expect(step2Res.status).toBe(200);
    const step2Body = (await step2Res.json()) as {
      jsonrpc: string;
      id: string;
      result: { resultType: string; restoredState: string; pid: number };
    };
    expect(step2Body.result).toEqual({
      resultType: 'completed',
      restoredState: 'step-1',
      pid: initialPid,
    });

    // 3. Unknown sgw: handle returns HTTP 400 (-32602)
    const unknownRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'cont-unknown',
        method: 'tools/call',
        params: {
          name: 'wizard',
          arguments: {},
          requestState: 'sgw:00000000-0000-4000-8000-000000000000',
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'wizard',
      },
    );
    expect(unknownRes.status).toBe(400);
    expect(await unknownRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'cont-unknown',
      error: {
        code: -32602,
        message: 'Continuation expired or backend unavailable',
      },
    });

    // 4. Retained child exiting while idle discards its sgw: handle
    const exitRetainRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'cont-exit-1',
        method: 'tools/call',
        params: {
          name: 'wizard',
          arguments: { exitAfterRetain: true },
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'wizard',
      },
    );
    expect(exitRetainRes.status).toBe(200);
    const exitRetainBody = (await exitRetainRes.json()) as {
      result: { requestState: string };
    };
    const exitedHandle = exitRetainBody.result.requestState;
    expect(exitedHandle).toMatch(/^sgw:/);

    await Bun.sleep(100);

    const afterExitRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'cont-exit-2',
        method: 'tools/call',
        params: {
          name: 'wizard',
          arguments: {},
          requestState: exitedHandle,
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'wizard',
      },
    );
    expect(afterExitRes.status).toBe(400);
    expect(await afterExitRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'cont-exit-2',
      error: {
        code: -32602,
        message: 'Continuation expired or backend unavailable',
      },
    });
  });

  test('EDGE-09: findToolSchema paginates nextCursor with nested x-mcp-header validation and handles loop/malformed/error tools/list responses', async () => {
    const pagedHarness = await createMountHarness({
      server: stdioFixtureConfig({ env: { TOOLS_CURSOR_MODE: 'paged' } }),
      trackCleanup,
    });

    // Tool on page 2 with valid nested x-mcp-header
    const validNested = await pagedHarness.post(
      {
        jsonrpc: '2.0',
        id: 'page2-ok',
        method: 'tools/call',
        params: {
          name: 'page2_nested',
          arguments: { filter: { region: 'eu-west-1' } },
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'page2_nested',
        'mcp-param-region': 'eu-west-1',
      },
    );
    expect(validNested.status).toBe(200);
    expect(await validNested.json()).toEqual({
      jsonrpc: '2.0',
      id: 'page2-ok',
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              name: 'page2_nested',
              arguments: { filter: { region: 'eu-west-1' } },
            }),
          },
        ],
      },
    });

    // Mismatched nested x-mcp-header on page 2 -> 400 HeaderMismatch (-32020)
    const mismatchedNested = await pagedHarness.post(
      {
        jsonrpc: '2.0',
        id: 'page2-bad',
        method: 'tools/call',
        params: {
          name: 'page2_nested',
          arguments: { filter: { region: 'eu-west-1' } },
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'page2_nested',
        'mcp-param-region': 'us-east-1',
      },
    );
    expect(mismatchedNested.status).toBe(400);
    expect(await mismatchedNested.json()).toEqual({
      jsonrpc: '2.0',
      id: 'page2-bad',
      error: {
        code: -32020,
        message: 'Request header mcp-param-region does not match the request body',
      },
    });

    // Repeated nextCursor ('loop' -> 'loop') aborts with -32603 instead of infinite loop
    const loopHarness = await createMountHarness({
      server: stdioFixtureConfig({ env: { TOOLS_CURSOR_MODE: 'loop' } }),
      trackCleanup,
    });
    const loopRes = await loopHarness.post(
      {
        jsonrpc: '2.0',
        id: 'loop-1',
        method: 'tools/call',
        params: {
          name: 'missing_tool',
          arguments: {},
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'missing_tool',
      },
    );
    expect(loopRes.status).toBe(200);
    expect(await loopRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'loop-1',
      error: {
        code: -32603,
        message: 'MCP server process failed',
      },
    });

    // tools/list returning {} (missing tools array) or a JSON-RPC error fails with -32603.
    for (const mode of ['no-tools', 'rpc-error']) {
      const badListHarness = await createMountHarness({
        server: stdioFixtureConfig({ env: { TOOLS_LIST_MODE: mode } }),
        trackCleanup,
      });
      const res = await badListHarness.post(
        {
          jsonrpc: '2.0',
          id: `bad-${mode}`,
          method: 'tools/call',
          params: { name: 'echo', arguments: {}, _meta: modernMeta() },
        },
        {
          'mcp-protocol-version': MODERN_VERSION,
          'mcp-method': 'tools/call',
          'mcp-name': 'echo',
        },
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        jsonrpc: '2.0',
        id: `bad-${mode}`,
        error: { code: -32603, message: 'MCP server process failed' },
      });
    }
  });

  test('EDGE-10a: modern notifications return 202 on clean exit, 500 on non-zero exit, and 400 -32020 on mismatched mcp-method', async () => {
    const harness = await createMountHarness({
      server: stdioFixtureConfig(),
      trackCleanup,
    });

    const okNotif = await harness.post(
      {
        jsonrpc: '2.0',
        method: 'notifications/custom_ok',
        params: { _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'notifications/custom_ok',
      },
    );
    expect(okNotif.status).toBe(202);
    expect(await okNotif.text()).toBe('');

    const mismatchNotif = await harness.post(
      {
        jsonrpc: '2.0',
        method: 'notifications/custom_ok',
        params: { _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'notifications/wrong',
      },
    );
    expect(mismatchNotif.status).toBe(400);
    expect(await mismatchNotif.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32020,
        message: 'Request header mcp-method does not match the request body',
      },
    });

    const failNotif = await harness.post(
      {
        jsonrpc: '2.0',
        method: 'notifications/custom_fail',
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'notifications/custom_fail',
      },
    );
    expect(failNotif.status).toBe(500);
    expect(await failNotif.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32603,
        message: 'MCP server process failed',
      },
    });
  });

  test('EDGE-10b: HTTP admission status codes (415, 406, 405, 400 _meta, batch/response routing, 404 -32601, and server request rejection)', async () => {
    const harness = await createMountHarness({
      server: stdioFixtureConfig({ legacyProtocol: false }),
      trackCleanup,
    });

    // POST with Content-Type: text/plain -> 415
    const badContentType = await harness.request('POST', {
      headers: {
        'content-type': 'text/plain',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'ping',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'ct-1',
        method: 'ping',
        params: { _meta: modernMeta() },
      }),
    });
    expect(badContentType.status).toBe(415);

    // POST with Accept missing text/event-stream -> 406
    const badAccept = await harness.request('POST', {
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'ping',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'acc-1',
        method: 'ping',
        params: { _meta: modernMeta() },
      }),
    });
    expect(badAccept.status).toBe(406);

    // GET, DELETE, and PUT when legacyProtocol is false -> 405
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const res = await harness.request(method);
      expect(res.status).toBe(405);
    }

    // POST array batch & JSON-RPC response when legacyProtocol: false -> 400 UNSUPPORTED_PROTOCOL_ERROR
    for (const body of [
      [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
      { jsonrpc: '2.0', id: 1, result: {} },
    ]) {
      const res = await harness.post(body);
      expect(res.status).toBe(400);
      const parsed = (await res.json()) as { error: { code: number; message: string } };
      expect(parsed.error).toEqual({
        code: -32600,
        message: 'Only MCP protocol version 2026-07-28 is supported.',
      });
    }

    // POST array batch & JSON-RPC response when legacyProtocol: true -> forwarded to sessions.post
    const legacyHarness = await createMountHarness({
      server: stdioFixtureConfig({ legacyProtocol: true }),
      trackCleanup,
    });
    const legacyBatch = await legacyHarness.post([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    expect(legacyBatch.status).toBe(400);
    expect(await legacyBatch.text()).toContain('No valid session ID provided');
    const legacyResp = await legacyHarness.post({ jsonrpc: '2.0', id: 1, result: {} });
    expect(legacyResp.status).toBe(400);
    expect(await legacyResp.text()).toContain('No valid session ID provided');

    // Direct mount.handle with invalid req.body -> 400 -32600
    let invalidBodyStatus = 0;
    let invalidBodyPayload = '';
    const fakeResObj = {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      statusCode: 200,
      setHeader() {},
      end(chunk?: Buffer | string) {
        invalidBodyStatus = fakeResObj.statusCode;
        invalidBodyPayload = chunk ? chunk.toString('utf8') : '';
        fakeResObj.writableEnded = true;
      },
    };
    const fakeRes = fakeResObj as unknown as ServerResponse;
    const fakeReq = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: { not: 'jsonrpc' },
    } as unknown as GatewayRequest;
    await harness.mount.handle(fakeReq, fakeRes);
    expect(invalidBodyStatus).toBe(400);
    expect(JSON.parse(invalidBodyPayload)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: 'Bad Request: the request body is not a valid JSON-RPC message',
      },
    });

    // POST with mcp-protocol-version: 2026-07-28 header but missing _meta -> 400 (-32602)
    const missingMeta = await harness.post(
      { jsonrpc: '2.0', id: 'meta-missing', method: 'ping', params: {} },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'ping' },
    );
    expect(missingMeta.status).toBe(400);
    expect(await missingMeta.json()).toEqual({
      jsonrpc: '2.0',
      id: 'meta-missing',
      error: {
        code: -32602,
        message: 'Modern request requires _meta envelope',
      },
    });

    // _meta['io.modelcontextprotocol/protocolVersion'] non-string or empty string -> 400 (-32602)
    for (const badClaimed of [123, '']) {
      const res = await harness.post(
        {
          jsonrpc: '2.0',
          id: `claimed-${String(badClaimed)}`,
          method: 'ping',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': badClaimed,
              'io.modelcontextprotocol/clientInfo': { name: 'a', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        },
        { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'ping' },
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        jsonrpc: '2.0',
        id: `claimed-${String(badClaimed)}`,
        error: {
          code: -32602,
          message:
            'Invalid _meta envelope for protocol revision 2026-07-28: io.modelcontextprotocol/protocolVersion: expected a protocol version string',
        },
      });
    }

    // POST with malformed _meta (clientInfo / clientCapabilities not objects) -> 400 (-32602)
    const malformedMeta = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'meta-bad',
        method: 'ping',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
            'io.modelcontextprotocol/clientInfo': 'not-an-object',
            'io.modelcontextprotocol/clientCapabilities': null,
          },
        },
      },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'ping' },
    );
    expect(malformedMeta.status).toBe(400);
    expect(await malformedMeta.json()).toEqual({
      jsonrpc: '2.0',
      id: 'meta-bad',
      error: {
        code: -32602,
        message: 'Invalid _meta envelope for protocol revision 2026-07-28',
      },
    });

    // Child returning JSON-RPC error -32601 -> mapped to HTTP 404
    const notFoundRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'unknown-method',
        method: 'custom/unknown',
        params: { _meta: modernMeta() },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'custom/unknown',
      },
    );
    expect(notFoundRes.status).toBe(404);
    expect(await notFoundRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'unknown-method',
      error: { code: -32601, message: 'Method not found' },
    });

    // Child sending a server-initiated JSON-RPC request on a modern stateless connection -> rejected with -32603
    const serverReqRes = await harness.post(
      {
        jsonrpc: '2.0',
        id: 'srv-req-1',
        method: 'tools/call',
        params: {
          name: 'server_request_tool',
          arguments: {},
          _meta: modernMeta(),
        },
      },
      {
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'server_request_tool',
      },
    );
    expect(await serverReqRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'srv-req-1',
      error: {
        code: -32603,
        message: 'MCP server process failed',
      },
    });
  });
});

describe('RetainedChildren LRU eviction, busy-flow queueing, ModernRequest cleanup, and LeasedStdio edge cases', () => {
  test('RetainedChildren evicts oldest handle past 64, handles undefined state continuation, and queues/aborts concurrent continuations', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bear-mcp-retain-'));
    trackCleanup(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const busyArrived = join(tempDir, 'busy.arrived');
    const busyRelease = join(tempDir, 'busy.release');

    const retainScript = `
const fs = require('node:fs');
let buf = '';
let step = 0;
process.stdin.setEncoding('utf8');
const write = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'tools/list') {
      write({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'flow', inputSchema: { type: 'object', properties: {} } }] } });
    } else if (msg.method === 'tools/call') {
      const mode = msg.params?.arguments?.mode;
      if (mode === 'mint') {
        step++;
        write({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'input_required', requestState: 's-' + step, pid: process.pid } });
      } else if (mode === 'mint-undef') {
        write({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'input_required', pid: process.pid } });
      } else if (mode === 'check-undef') {
        write({ jsonrpc: '2.0', id: msg.id, result: { hasState: Object.hasOwn(msg.params, 'requestState'), pid: process.pid } });
      } else if (mode === 'hold-then-retain') {
        fs.writeFileSync(${JSON.stringify(busyArrived)}, '1');
        const timer = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(busyRelease)})) {
            clearInterval(timer);
            write({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'input_required', requestState: 'after-hold', pid: process.pid } });
          }
        }, 10);
      } else if (mode === 'finish') {
        write({ jsonrpc: '2.0', id: msg.id, result: { restored: msg.params?.requestState, pid: process.pid } });
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;

    const harness = await createMountHarness({
      server: { command: process.execPath, args: ['-e', retainScript] },
      admissionLimit: 16,
      trackCleanup,
    });

    const callFlow = (id: string, mode: string, requestState?: string, signal?: AbortSignal) =>
      harness.request('POST', {
        signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN_VERSION,
          'mcp-method': 'tools/call',
          'mcp-name': 'flow',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'flow',
            arguments: { mode },
            ...(requestState ? { requestState } : {}),
            _meta: modernMeta(),
          },
        }),
      });

    // 1. Continuation when reused.state === undefined strips sgw:* requestState.
    const undefStep1 = (await (await callFlow('u1', 'mint-undef')).json()) as {
      result: { requestState: string; pid: number };
    };
    const undefStep2 = (await (
      await callFlow('u2', 'check-undef', undefStep1.result.requestState)
    ).json()) as { result: { hasState: boolean; pid: number } };
    expect(undefStep2.result).toEqual({ hasState: false, pid: undefStep1.result.pid });

    // 2. Concurrent continuation on a busy flow: one waiter aborts via signal, another wakes on release.
    const busyInit = (await (await callFlow('b0', 'mint')).json()) as {
      result: { requestState: string; pid: number };
    };
    const busyHandle = busyInit.result.requestState;
    const busyPid = busyInit.result.pid;

    const holderPromise = callFlow('b-hold', 'hold-then-retain', busyHandle);
    const waitDeadline = Date.now() + 5_000;
    while (!existsSync(busyArrived)) {
      if (Date.now() > waitDeadline) throw new Error('Timed out waiting for busy holder');
      await Bun.sleep(10);
    }

    const abortController = new AbortController();
    const abortedWaiter = callFlow('b-abort', 'finish', busyHandle, abortController.signal).catch(
      (e) => e,
    );
    const queuedWaiter = callFlow('b-wake', 'finish', busyHandle);

    await Bun.sleep(40);
    abortController.abort();
    expect(await abortedWaiter).toBeInstanceOf(Error);

    writeFileSync(busyRelease, '1');
    const holderRes = await holderPromise;
    expect(holderRes.status).toBe(200);
    const wokenRes = await queuedWaiter;
    expect(wokenRes.status).toBe(200);
    expect(
      ((await wokenRes.json()) as { result: { pid: number; restored: string } }).result,
    ).toEqual({ restored: 's-1', pid: busyPid });

    // 3. LRU eviction past 64 handles (RETAINED_CHILD_LIMIT): child A gets 1 handle, child B mints 64 handles.
    const childAInit = (await (await callFlow('evict-a', 'mint')).json()) as {
      result: { requestState: string };
    };
    const victimHandle = childAInit.result.requestState;

    let latestHandle: string | undefined;
    for (let i = 0; i < 64; i++) {
      const res = await callFlow(`evict-b-${i}`, 'mint', latestHandle);
      expect(res.status).toBe(200);
      const parsed = (await res.json()) as { result: { requestState: string } };
      latestHandle = parsed.result.requestState;
    }

    // Victim handle from idle child A must have been evicted and its child discarded.
    const evictedRes = await callFlow('evict-check', 'finish', victimHandle);
    expect(evictedRes.status).toBe(400);
    expect(await evictedRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'evict-check',
      error: { code: -32602, message: 'Continuation expired or backend unavailable' },
    });
  });

  test('ModernRequest handles unknown child response id, framing error -32020 -> 400, SSE write throw, and mid-flight closeMount cleanup', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bear-mcp-mr-'));
    trackCleanup(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const hangPreMarker = join(tempDir, 'hang-pre.marker');
    const hangSseMarker = join(tempDir, 'hang-sse.marker');

    const script = `
const fs = require('node:fs');
let buf = '';
process.stdin.setEncoding('utf8');
const write = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'custom/unknown-id') {
      write({ jsonrpc: '2.0', id: 'stranger-id', result: { ignored: true } });
      write({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    } else if (msg.method === 'custom/framing') {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32020, message: 'Framing rejected' } });
    } else if (msg.method === 'custom/sse') {
      write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 't', progress: 1 } });
      write({ jsonrpc: '2.0', id: msg.id, result: { done: true } });
    } else if (msg.method === 'custom/hang-pre') {
      fs.writeFileSync(${JSON.stringify(hangPreMarker)}, '1');
    } else if (msg.method === 'custom/hang-sse') {
      write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 't', progress: 1 } });
      fs.writeFileSync(${JSON.stringify(hangSseMarker)}, '1');
    }
  }
});
process.on('SIGTERM', () => process.exit(0));
`;

    // 1. Unknown response id + framing error -32020 -> HTTP 400
    const harness = await createMountHarness({
      server: { command: process.execPath, args: ['-e', script] },
      trackCleanup,
    });
    const unknownIdRes = await harness.post(
      { jsonrpc: '2.0', id: 'req-1', method: 'custom/unknown-id', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'custom/unknown-id' },
    );
    expect(unknownIdRes.status).toBe(200);
    expect(await unknownIdRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'req-1',
      result: { ok: true },
    });
    const unknownLogs = harness.logs.read({ after: 0 }).entries.map((e) => e.text);
    expect(
      unknownLogs.some((t) =>
        t.includes('Received a response for an unknown request id: stranger-id'),
      ),
    ).toBe(true);
    expect(harness.diagnostics).toEqual([]);

    const framingRes = await harness.post(
      { jsonrpc: '2.0', id: 'req-2', method: 'custom/framing', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'custom/framing' },
    );
    expect(framingRes.status).toBe(400);
    expect(await framingRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'req-2',
      error: { code: -32020, message: 'Framing rejected' },
    });

    // 2. SSE res.write throwing is caught cleanly and logged as client-caused transport error.
    const sseThrowLogs = new LogBuffer();
    const sseThrowDiags: string[] = [];
    const sseThrowMount = createMount(
      'sse-throw',
      { command: process.execPath, args: ['-e', script] },
      (s) => sseThrowDiags.push(s),
      new ResourceAdmission(4),
      new BackendCalls(4),
      new ResourceAdmission(4),
      sseThrowLogs,
    );
    trackCleanup(() => closeMount(sseThrowMount));
    const throwRes = Object.assign(new EventEmitter(), {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      writableNeedDrain: false,
      statusCode: 200,
      writeHead(code: number) {
        this.statusCode = code;
        this.headersSent = true;
      },
      write() {
        throw new Error('simulated sse write boom');
      },
      end() {
        this.writableEnded = true;
      },
    }) as unknown as ServerResponse;
    const throwReq = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'custom/sse',
      },
      body: {
        jsonrpc: '2.0',
        id: 'sse-err',
        method: 'custom/sse',
        params: { _meta: modernMeta() },
      },
    } as unknown as GatewayRequest;
    await sseThrowMount.handle(throwReq, throwRes);
    const sseErrTexts = sseThrowLogs.read({ after: 0 }).entries.map((e) => e.text);
    expect(
      sseErrTexts.some(
        (t) =>
          t.includes('Failed to write to the response stream') &&
          t.includes('simulated sse write boom'),
      ),
    ).toBe(true);
    expect(sseThrowDiags).toEqual([]);

    // 3. Mid-flight closeMount before headersSent logs adapter error and writes 500 -32603.
    const preLogs = new LogBuffer();
    const preMount = createMount(
      'hang-pre',
      { command: process.execPath, args: ['-e', script] },
      () => {},
      new ResourceAdmission(4),
      new BackendCalls(4),
      new ResourceAdmission(4),
      preLogs,
    );
    let preEndPayload = '';
    const preRes = Object.assign(new EventEmitter(), {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      statusCode: 200,
      setHeader() {},
      end(payload?: Buffer | string) {
        preEndPayload = payload ? payload.toString('utf8') : '';
        this.headersSent = true;
        this.writableEnded = true;
      },
    }) as unknown as ServerResponse;
    const preReq = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'custom/hang-pre',
      },
      body: {
        jsonrpc: '2.0',
        id: 'pre-1',
        method: 'custom/hang-pre',
        params: { _meta: modernMeta() },
      },
    } as unknown as GatewayRequest;
    const preHandle = preMount.handle(preReq, preRes);
    const d1 = Date.now() + 5_000;
    while (!existsSync(hangPreMarker)) {
      if (Date.now() > d1) throw new Error('Timed out waiting for hang-pre');
      await Bun.sleep(10);
    }
    await closeMount(preMount);
    await preHandle;
    expect(preRes.statusCode).toBe(500);
    expect(JSON.parse(preEndPayload)).toEqual({
      jsonrpc: '2.0',
      id: 'pre-1',
      error: { code: -32603, message: 'Internal server error' },
    });
    expect(
      preLogs
        .read({ after: 0 })
        .entries.some((e) => e.text.includes('Connection closed before a response was produced')),
    ).toBe(true);

    // 4. Mid-flight closeMount after SSE headers sent ends the SSE stream cleanly.
    const sseCloseMount = createMount(
      'hang-sse',
      { command: process.execPath, args: ['-e', script] },
      () => {},
      new ResourceAdmission(4),
      new BackendCalls(4),
      new ResourceAdmission(4),
      new LogBuffer(),
    );
    let sseEnded = false;
    const sseChunks: string[] = [];
    const sseCloseRes = Object.assign(new EventEmitter(), {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      writableNeedDrain: false,
      statusCode: 200,
      writeHead(code: number) {
        this.statusCode = code;
        this.headersSent = true;
      },
      write(chunk: string) {
        sseChunks.push(chunk);
        return true;
      },
      end() {
        sseEnded = true;
        this.writableEnded = true;
      },
    }) as unknown as ServerResponse;
    const sseCloseReq = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'custom/hang-sse',
      },
      body: {
        jsonrpc: '2.0',
        id: 'sse-1',
        method: 'custom/hang-sse',
        params: { _meta: modernMeta() },
      },
    } as unknown as GatewayRequest;
    const sseCloseHandle = sseCloseMount.handle(sseCloseReq, sseCloseRes);
    const d2 = Date.now() + 5_000;
    while (!existsSync(hangSseMarker) || sseChunks.length === 0) {
      if (Date.now() > d2) throw new Error('Timed out waiting for hang-sse');
      await Bun.sleep(10);
    }
    await closeMount(sseCloseMount);
    await sseCloseHandle;
    expect(sseEnded).toBe(true);
    expect(sseChunks[0]).toContain('notifications/progress');
  });

  test('LeasedStdio handles stderr logTraffic toggle, non-JSON stdout lines, >4 MiB stdout line, backpressured SSE drain, and unexpected mount.handle errors', async () => {
    const script = `
let buf = '';
process.stdin.setEncoding('utf8');
const write = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'test/stderr-and-noise') {
      process.stderr.write('child-stderr-line\\n');
      process.stdout.write('not-valid-json-noise\\n');
      setTimeout(() => write({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }), 20);
    } else if (msg.method === 'test/oversized') {
      process.stdout.write('x'.repeat(${MAX_BACKEND_MESSAGE_BYTES + 128}) + '\\n');
    } else if (msg.method === 'test/backpressure') {
      write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'bp', progress: 1 } });
      setTimeout(() => write({ jsonrpc: '2.0', id: msg.id, result: { drained: true } }), 20);
    }
  }
});
process.on('SIGTERM', () => process.exit(0));
`;

    // 1. logTraffic: false suppresses raw stderr text; logTraffic: true logs raw Child stderr + non-JSON line.
    const quietHarness = await createMountHarness({
      server: { command: process.execPath, args: ['-e', script], logTraffic: false },
      trackCleanup,
    });
    const quietRes = await quietHarness.post(
      {
        jsonrpc: '2.0',
        id: 'q1',
        method: 'test/stderr-and-noise',
        params: { _meta: modernMeta() },
      },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'test/stderr-and-noise' },
    );
    expect(quietRes.status).toBe(200);
    const quietEntries = quietHarness.logs.read({ after: 0 }).entries;
    expect(quietEntries.some((e) => e.text.includes('Child stderr output suppressed'))).toBe(true);
    expect(quietEntries.some((e) => e.text.includes('child-stderr-line'))).toBe(false);
    expect(quietEntries.some((e) => e.text.includes('Child non-JSON message suppressed'))).toBe(
      true,
    );
    expect(quietEntries.some((e) => e.text.includes('not-valid-json-noise'))).toBe(false);

    const loudHarness = await createMountHarness({
      server: { command: process.execPath, args: ['-e', script], logTraffic: true },
      trackCleanup,
    });
    const loudRes = await loudHarness.post(
      {
        jsonrpc: '2.0',
        id: 'l1',
        method: 'test/stderr-and-noise',
        params: { _meta: modernMeta() },
      },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'test/stderr-and-noise' },
    );
    expect(loudRes.status).toBe(200);
    const loudEntries = loudHarness.logs.read({ after: 0 }).entries;
    expect(
      loudEntries.some((e) => e.source === 'stderr' && e.text.includes('child-stderr-line')),
    ).toBe(true);
    expect(loudEntries.some((e) => e.text.includes('not-valid-json-noise'))).toBe(true);

    // 2. Child stdout line > 4 MiB triggers BackendOutputLimitError -> -32603 and diagnostic.
    const overRes = await quietHarness.post(
      { jsonrpc: '2.0', id: 'o1', method: 'test/oversized', params: { _meta: modernMeta() } },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'test/oversized' },
    );
    expect(await overRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'o1',
      error: { code: -32603, message: 'MCP server process failed' },
    });
    expect(quietHarness.diagnostics.length).toBeGreaterThan(0);

    // 3. Backpressured ServerResponse pauses and resumes child.stdout via drained([res]).
    const bpMount = createMount(
      'bp-server',
      { command: process.execPath, args: ['-e', script] },
      () => {},
      new ResourceAdmission(4),
      new BackendCalls(4),
      new ResourceAdmission(4),
      new LogBuffer(),
    );
    trackCleanup(() => closeMount(bpMount));
    const bpFrames: string[] = [];
    const bpEmitter = new EventEmitter();
    const bpRes = Object.assign(bpEmitter, {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      writableNeedDrain: false,
      statusCode: 200,
      writeHead(code: number) {
        this.statusCode = code;
        this.headersSent = true;
      },
      write(chunk: string) {
        bpFrames.push(chunk);
        if (bpFrames.length === 1) {
          this.writableNeedDrain = true;
          setTimeout(() => {
            this.writableNeedDrain = false;
            bpEmitter.emit('drain');
          }, 25);
        }
        return false;
      },
      end() {
        this.writableEnded = true;
      },
    }) as unknown as ServerResponse;
    const bpReq = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_VERSION,
        'mcp-method': 'test/backpressure',
      },
      body: {
        jsonrpc: '2.0',
        id: 'bp-1',
        method: 'test/backpressure',
        params: { _meta: modernMeta() },
      },
    } as unknown as GatewayRequest;
    await bpMount.handle(bpReq, bpRes);
    expect(bpFrames).toHaveLength(2);
    expect(bpFrames[0]).toContain('notifications/progress');
    expect(bpFrames[1]).toContain('"drained":true');

    // 4. Unexpected throw in mount.handle -> 502 before headersSent, res.destroy() after headersSent.
    const errDiags: string[] = [];
    const errMount = createMount(
      'err-server',
      { command: process.execPath, args: ['-e', script] },
      (s) => errDiags.push(s),
      new ResourceAdmission(4),
      new BackendCalls(4),
      new ResourceAdmission(4),
      new LogBuffer(),
    );
    trackCleanup(() => closeMount(errMount));

    const throwingHeadersReq = {
      method: 'POST',
      get headers() {
        throw new Error('unexpected req.headers boom');
      },
    } as unknown as IncomingMessage;

    const preHdrObj = {
      headersSent: false,
      destroyed: false,
      statusCode: 200,
      end() {
        preHdrObj.headersSent = true;
      },
      destroy() {
        preHdrObj.destroyed = true;
      },
    };
    const preHdrRes = preHdrObj as unknown as ServerResponse;
    await errMount.handle(throwingHeadersReq, preHdrRes);
    expect(preHdrObj.statusCode).toBe(502);
    expect(preHdrObj.destroyed).toBe(false);

    const postHdrObj = {
      headersSent: true,
      destroyed: false,
      statusCode: 200,
      end() {},
      destroy() {
        postHdrObj.destroyed = true;
      },
    };
    const postHdrRes = postHdrObj as unknown as ServerResponse;
    await errMount.handle(throwingHeadersReq, postHdrRes);
    expect(postHdrRes.destroyed).toBe(true);
    expect(errDiags.length).toBeGreaterThanOrEqual(2);
  });

  test('aborted continuation during tools/list releases BackendCalls and retained children evict past process cap and on completion', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bear-mcp-leak-'));
    trackCleanup(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const listArrived = join(tempDir, 'list-arrived');

    const script = `
const fs = require('node:fs');
let buf = '';
let listCount = 0;
const write = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'tools/list') {
      listCount += 1;
      if (listCount === 2) {
        fs.writeFileSync(${JSON.stringify(listArrived)}, '1');
        continue;
      }
      write({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'flow', inputSchema: { type: 'object', properties: {} } }] } });
    } else if (msg.method === 'tools/call') {
      const mode = msg.params?.arguments?.mode;
      if (mode === 'mint') {
        write({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'input_required', requestState: 's1', pid: process.pid } });
      } else {
        write({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'completed', pid: process.pid } });
      }
    }
  }
});
`;

    // 1. Aborting during tools/list on a retained child must discard the child and release BackendCalls(1).
    const leakHarness = await createMountHarness({
      server: { command: process.execPath, args: ['-e', script] },
      admission: new ResourceAdmission(2),
      calls: new BackendCalls(1),
      trackCleanup,
    });
    const postFlow = (
      harness: typeof leakHarness,
      id: string,
      mode: string,
      requestState?: string,
      signal?: AbortSignal,
    ) =>
      fetch(harness.url, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN_VERSION,
          'mcp-method': 'tools/call',
          'mcp-name': 'flow',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'flow',
            arguments: { mode },
            ...(requestState ? { requestState } : {}),
            _meta: modernMeta(),
          },
        }),
      });

    const step1 = (await (await postFlow(leakHarness, 'l1', 'mint')).json()) as {
      result: { requestState: string };
    };
    const ac = new AbortController();
    const aborted = postFlow(
      leakHarness,
      'l2',
      'finish',
      step1.result.requestState,
      ac.signal,
    ).catch((e) => e);
    const deadline = Date.now() + 5_000;
    while (!existsSync(listArrived)) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for second tools/list');
      await Bun.sleep(10);
    }
    ac.abort();
    expect(await aborted).toBeInstanceOf(Error);

    // BackendCalls(1) must become free once the discarded child exits (no permanent 429).
    let afterAbort: Response | undefined;
    const freeDeadline = Date.now() + 3_000;
    while (Date.now() < freeDeadline) {
      afterAbort = await postFlow(leakHarness, 'l3', 'finish');
      if (afterAbort.status === 200) break;
      await Bun.sleep(50);
    }
    expect(afterAbort?.status).toBe(200);

    // 2. Completing a continuation discards the retained child immediately, freeing ResourceAdmission(1).
    const fastScript = script.replace('if (listCount === 2)', 'if (false)');
    const singleHarness = await createMountHarness({
      server: { command: process.execPath, args: ['-e', fastScript] },
      admission: new ResourceAdmission(1),
      calls: new BackendCalls(2),
      trackCleanup,
    });
    const s1 = (await (await postFlow(singleHarness, 'c1', 'mint')).json()) as {
      result: { requestState: string };
    };
    const s2 = await postFlow(singleHarness, 'c2', 'finish', s1.result.requestState);
    expect(s2.status).toBe(200);
    // Old handle is discarded on completion, and ResourceAdmission(1) becomes free as soon as the child exits.
    let s3: Response | undefined;
    const singleDeadline = Date.now() + 3_000;
    while (Date.now() < singleDeadline) {
      s3 = await postFlow(singleHarness, 'c3', 'finish');
      if (s3.status === 200) break;
      await Bun.sleep(50);
    }
    expect(s3?.status).toBe(200);

    // 3. RetainedChildren evicts oldest idle child past RETAINED_PROCESS_LIMIT (4), leaving global slots free.
    const sharedAdmission = new ResourceAdmission(6);
    const multiHarness = await createMountHarness({
      server: { command: process.execPath, args: ['-e', fastScript] },
      admission: sharedAdmission,
      calls: new BackendCalls(8),
      trackCleanup,
    });
    const handles: string[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await postFlow(multiHarness, `m-${i}`, 'mint');
      expect(res.status).toBe(200);
      handles.push(
        ((await res.json()) as { result: { requestState: string } }).result.requestState,
      );
    }
    // Wait for evicted idle children to finish exiting.
    const evictDeadline = Date.now() + 3_000;
    let lease1: ReturnType<ResourceAdmission['acquire']>;
    let lease2: ReturnType<ResourceAdmission['acquire']>;
    while (Date.now() < evictDeadline) {
      lease1 = sharedAdmission.acquire();
      lease2 = lease1 ? sharedAdmission.acquire() : undefined;
      if (lease1 && lease2) break;
      lease1?.release();
      lease2?.release();
      lease1 = lease2 = undefined;
      await Bun.sleep(50);
    }
    const evicted = await postFlow(multiHarness, 'm-evicted', 'finish', handles[0]);
    expect(evicted.status).toBe(400);
    expect(lease1).toBeTruthy();
    expect(lease2).toBeTruthy();
    lease1?.release();
    lease2?.release();
  });

  test('RetainedChildren hands off directly to queued take waiter past maxChildren, handles late abort after handoff, and scopes limit eviction wakes', async () => {
    const logger = { info() {}, error() {}, debug() {}, warn() {} };
    const makeFakeChild = () => {
      let closes = 0;
      const child: ModernChild = {
        start: async () => {},
        send: async () => {},
        hold: () => {},
        finish: async () => {},
        close: async () => {
          closes++;
        },
      };
      return { child, getCloses: () => closes };
    };

    // 1. Direct handoff past maxChildren cap + concurrent retain before waiter microtask resumes.
    const retained = new RetainedChildren({ idleMs: 60_000, limit: 4, maxChildren: 1, logger });
    const c1 = makeFakeChild();
    const c2 = makeFakeChild();
    const c3 = makeFakeChild();
    try {
      const h1 = retained.retain('s1', c1.child);
      const h2 = retained.retain('s2', c2.child);
      const p1 = retained.take(h1);

      const kept = await retained.release(c1.child);
      // Concurrent retain pushes activeFlows to 3 before p1's microtask executes.
      retained.retain('s3', c3.child);
      expect(kept).toBe(true);
      expect(c1.getCloses()).toBe(0);
      expect(await p1).toEqual({ child: c1.child, state: 's1' });

      // Releasing c1 with no remaining waiters now evicts it cleanly.
      expect(await retained.release(c1.child)).toBe(false);
      expect(c1.getCloses()).toBe(1);

      // 2. Late abort after synchronous handoff re-releases instead of leaking busy state.
      const ac = new AbortController();
      const p2 = retained.take(h2, ac.signal);
      const releaseC2 = retained.release(c2.child);
      ac.abort();
      expect(await p2).toBeUndefined();
      await releaseC2;
      // c2 is not stuck busy; over maxChildren(1) with c3 busy, releasing c2 evicts it.
      expect(c2.getCloses()).toBe(1);

      // 3. Handle-scoped limit eviction wakes only waiters targeting the evicted handle.
      const scoped = new RetainedChildren({ idleMs: 60_000, limit: 2, maxChildren: 2, logger });
      const cA = makeFakeChild();
      try {
        const hA = scoped.retain('sA', cA.child);
        const hB = scoped.retain('sB', cA.child);
        const wA = scoped.take(hA);
        const wB = scoped.take(hB);
        // Retaining hC evicts hA (oldest past limit 2) while leaving hB intact.
        scoped.retain('sC', cA.child);
        expect(await wA).toBeUndefined();
        expect(cA.getCloses()).toBe(0);
        expect(await scoped.release(cA.child)).toBe(true);
        expect(await wB).toEqual({ child: cA.child, state: 'sB' });
      } finally {
        await scoped.close();
      }
    } finally {
      await retained.close();
    }
  });
});
