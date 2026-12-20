import { describe, expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { closeMount } from '@mcp-gateway/core/adapter';
import { BACKEND_CAPACITY_ERROR, BackendCalls, ResourceAdmission } from '@mcp-gateway/core/limits';
import { BackendProcesses } from '@mcp-gateway/core/process';
import { createSessions, drained, writeText } from '@mcp-gateway/core/sessions';
import { createMountHarness, parseSseMessages, registerAsyncCleanups } from '../helpers/http-mount';

const PROTOCOL_VERSION = '2025-11-25';

const STDIO_FIXTURE_SCRIPT = `
const receivedIds = Object.create(null);
const receivedMessages = [];
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let newline;
  while ((newline = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, newline).trim();
    buf = buf.slice(newline + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    receivedMessages.push(msg);
    if (msg.method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '${PROTOCOL_VERSION}',
          capabilities: { tools: {} },
          serverInfo: { name: 'stdio-fixture', version: '1.0.0' },
          instructions: String(process.pid),
        },
      });
    } else if (msg.method === 'ping') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: { pid: process.pid },
      });
    } else if (msg.method === 'tools/list') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'Echo tool',
              inputSchema: { type: 'object' },
            },
          ],
        },
      });
    } else if (msg.method === 'tools/call') {
      const name = msg.params && msg.params.name;
      const key = String(msg.id);
      receivedIds[key] = (receivedIds[key] || 0) + 1;
      if (name === 'slow') {
        const progressToken = msg.params && msg.params._meta && msg.params._meta.progressToken;
        write({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken, progress: 1, total: 2 },
        });
      } else if (name === 'emit_progress_for') {
        const progressToken = msg.params && msg.params.arguments && msg.params.arguments.progressToken;
        write({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken, progress: 2, total: 2 },
        });
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'emitted' }] },
        });
      } else if (name === 'progress_and_finish') {
        const progressToken = msg.params && msg.params._meta && msg.params._meta.progressToken;
        const delayMs = Number((msg.params && msg.params.arguments && msg.params.arguments.delayMs) || 30);
        setTimeout(() => {
          write({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress: 1, total: 1 },
          });
          setTimeout(() => {
            write({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: 'done:' + String(progressToken) }] },
            });
          }, 15);
        }, delayMs);
      } else if (name === 'delayed_reply') {
        const delayMs = Number((msg.params && msg.params.arguments && msg.params.arguments.delayMs) || 60);
        setTimeout(() => {
          write({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: 'late-reply:' + String(msg.id) }] },
          });
        }, delayMs);
      } else if (name === 'hang') {
        // Intentionally never reply.
      } else if (name === 'stats') {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(receivedIds) }] },
        });
      } else if (name === 'received_messages') {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(receivedMessages) }] },
        });
      } else if (name === 'emit_non_json') {
        process.stdout.write('not valid json from child\\n');
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'after-non-json' }] },
        });
      } else if (name === 'oversized') {
        process.stdout.write('x'.repeat(4 * 1024 * 1024 + 64) + '\\n');
      } else if (name === 'emit_stderr') {
        process.stderr.write('SECRET_STDERR_LINE_1\\n');
        setTimeout(() => {
          process.stderr.write('SECRET_STDERR_LINE_2\\n');
          write({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: 'stderr-emitted' }] },
          });
        }, 25);
      } else if (name === 'crash') {
        process.exit(1);
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
`;

const MARKER_SPAWN_SCRIPT = `
const fs = require('node:fs');
if (process.env.SPAWN_MARKER_FILE) {
  fs.writeFileSync(process.env.SPAWN_MARKER_FILE, 'spawned');
}
process.exit(0);
`;

const isProcessGone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

const waitFor = async (predicate: () => boolean, description: string, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for: ${description}`);
};

const parseResponseMessages = async (response: Response): Promise<unknown[]> => {
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    return parseSseMessages(await response.text());
  }
  if (contentType.includes('application/json')) {
    return [await response.json()];
  }
  return [];
};

const readUntilSseMessage = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 5_000,
) => {
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    const next = await Promise.race([
      reader.read(),
      Bun.sleep(remaining).then(() => {
        throw new Error('Timed out waiting for SSE event');
      }),
    ]);
    if (next.done) throw new Error('SSE stream ended before receiving an event');
    buffer += decoder.decode(next.value, { stream: true });
    const messages = parseSseMessages(buffer);
    if (messages.length > 0) return messages[0];
  }
  throw new Error('Timed out waiting for SSE event');
};

const initializeBody = (id: string | number = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'sessions-test', version: '1.0.0' },
  },
});

const postJson = (
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) =>
  fetch(url, {
    method: 'POST',
    signal: signal ?? AbortSignal.timeout(5_000),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });

const trackCleanup = registerAsyncCleanups();

describe('src/core/sessions.ts — Step 1: session-based MCP lifecycle', () => {
  test('stdio session: initialize, POST calls, GET event stream, and DELETE teardown', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 1,
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const initMessages = await parseResponseMessages(initResponse);
    expect(initMessages).toHaveLength(1);
    const initReply = initMessages[0] as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        serverInfo: { name: string };
        instructions: string;
      };
    };
    expect(initReply.id).toBe(1);
    expect(initReply.result.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(initReply.result.serverInfo.name).toBe('stdio-fixture');

    const childPid = Number(initReply.result.instructions);
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    expect(isProcessGone(childPid)).toBe(false);

    // Active session holds both ResourceAdmission and sessionAdmission leases.
    expect(harness.admission.acquire()).toBeUndefined();
    expect(harness.sessionAdmission.acquire()).toBeUndefined();

    // Send notifications/initialized on the allocated session.
    const initializedResponse = await postJson(
      harness.url,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      {
        'mcp-session-id': sessionId as string,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    );
    expect(initializedResponse.status).toBe(202);

    // Subsequent POST requests route to the same session and backend process.
    const pingResponse = await postJson(
      harness.url,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      {
        'mcp-session-id': sessionId as string,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    );
    expect(pingResponse.status).toBe(200);
    const pingMessages = await parseResponseMessages(pingResponse);
    expect(pingMessages).toEqual([{ jsonrpc: '2.0', id: 2, result: { pid: childPid } }]);

    const toolsResponse = await postJson(
      harness.url,
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      {
        'mcp-session-id': sessionId as string,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    );
    expect(toolsResponse.status).toBe(200);
    const toolsMessages = await parseResponseMessages(toolsResponse);
    expect(toolsMessages).toMatchObject([
      {
        jsonrpc: '2.0',
        id: 3,
        result: { tools: [{ name: 'echo' }] },
      },
    ]);

    // Open GET SSE event stream on the active session.
    const sseAbort = new AbortController();
    const sseResponse = await fetch(harness.url, {
      method: 'GET',
      signal: sseAbort.signal,
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': sessionId as string,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    });
    expect(sseResponse.status).toBe(200);
    expect(sseResponse.headers.get('content-type')).toContain('text/event-stream');
    const sseReader = sseResponse.body?.getReader();

    // DELETE closes the session, ends the SSE stream, terminates the child process group,
    // and releases both admission leases.
    const deleteResponse = await fetch(harness.url, {
      method: 'DELETE',
      signal: AbortSignal.timeout(5_000),
      headers: {
        'mcp-session-id': sessionId as string,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    });
    expect(deleteResponse.status).toBe(200);

    if (sseReader) {
      const next = await Promise.race([
        sseReader.read(),
        Bun.sleep(2_000).then(() => ({ done: false, value: undefined })),
      ]);
      expect(next.done).toBe(true);
      sseReader.releaseLock();
    }
    sseAbort.abort();

    await waitFor(() => isProcessGone(childPid), 'stdio child process group termination');
    await waitFor(() => {
      const resourceLease = harness.admission.acquire();
      if (!resourceLease) return false;
      const sessionLease = harness.sessionAdmission.acquire();
      if (!sessionLease) {
        resourceLease.release();
        return false;
      }
      sessionLease.release();
      resourceLease.release();
      return true;
    }, 'release of ResourceAdmission and sessionAdmission leases');

    // Subsequent requests with the closed Mcp-Session-Id return 404.
    const postAfterDelete = await postJson(
      harness.url,
      { jsonrpc: '2.0', id: 4, method: 'ping' },
      { 'mcp-session-id': sessionId as string },
    );
    expect(postAfterDelete.status).toBe(404);

    const getAfterDelete = await fetch(harness.url, {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': sessionId as string,
      },
    });
    expect(getAfterDelete.status).toBe(404);

    const deleteAgain = await fetch(harness.url, {
      method: 'DELETE',
      signal: AbortSignal.timeout(5_000),
      headers: { 'mcp-session-id': sessionId as string },
    });
    expect(deleteAgain.status).toBe(404);
  });

  test('rejects missing Mcp-Session-Id with 400 and unknown Mcp-Session-Id with 404', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
    });

    // POST non-initialize without Mcp-Session-Id -> 400 JSON-RPC -32000
    const postMissing = await postJson(harness.url, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(postMissing.status).toBe(400);
    expect(await postMissing.json()).toEqual({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Bad Request: No valid session ID provided',
      },
      id: null,
    });

    // GET and DELETE without Mcp-Session-Id -> 400
    const getMissing = await fetch(harness.url, {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
      headers: { accept: 'text/event-stream' },
    });
    expect(getMissing.status).toBe(400);
    expect(await getMissing.text()).toBe('Invalid or missing session ID');

    const deleteMissing = await fetch(harness.url, {
      method: 'DELETE',
      signal: AbortSignal.timeout(5_000),
    });
    expect(deleteMissing.status).toBe(400);
    expect(await deleteMissing.text()).toBe('Invalid or missing session ID');

    // POST, GET, and DELETE with unknown Mcp-Session-Id -> 404
    const unknownId = '00000000-0000-0000-0000-000000000000';

    const postUnknown = await postJson(
      harness.url,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { 'mcp-session-id': unknownId },
    );
    expect(postUnknown.status).toBe(404);
    expect(await postUnknown.json()).toEqual({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Session not found',
      },
      id: null,
    });

    const getUnknown = await fetch(harness.url, {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': unknownId,
      },
    });
    expect(getUnknown.status).toBe(404);
    expect(await getUnknown.text()).toBe('Session not found');

    const deleteUnknown = await fetch(harness.url, {
      method: 'DELETE',
      signal: AbortSignal.timeout(5_000),
      headers: { 'mcp-session-id': unknownId },
    });
    expect(deleteUnknown.status).toBe(404);
    expect(await deleteUnknown.text()).toBe('Session not found');
  });
});

describe('src/core/sessions.ts — Step 2: duplicate ID guard, cancelled-call overload, admission cap, and stderr suppression', () => {
  test('refuses duplicate in-flight request id with -32600 without forwarding or double-charging', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      callLimit: 2,
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    expect(sessionId).toBeTruthy();
    await parseResponseMessages(initResponse);

    const sessionHeaders = {
      'mcp-session-id': sessionId,
      'mcp-protocol-version': PROTOCOL_VERSION,
    };

    // Start slow request id: 42 and wait until the child confirms receipt via progress event.
    const slowAbort = new AbortController();
    const slowResponse = await postJson(
      harness.url,
      {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'slow',
          arguments: {},
          _meta: { progressToken: 'tok-42' },
        },
      },
      sessionHeaders,
      slowAbort.signal,
    );
    expect(slowResponse.status).toBe(200);
    const slowReader = slowResponse.body?.getReader();
    expect(slowReader).toBeDefined();

    try {
      const progressEvent = await readUntilSseMessage(
        slowReader as ReadableStreamDefaultReader<Uint8Array>,
      );
      expect(progressEvent).toMatchObject({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: 'tok-42' },
      });

      // Send a second concurrent request with the same id: 42 on the same session.
      const duplicateResponse = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: { name: 'slow', arguments: {} },
        },
        sessionHeaders,
      );
      expect(duplicateResponse.status).toBe(200);
      const duplicateMessages = await parseResponseMessages(duplicateResponse);
      expect(duplicateMessages).toEqual([
        {
          jsonrpc: '2.0',
          id: 42,
          error: {
            code: -32600,
            message: 'A request with this id is already in flight in this session.',
          },
        },
      ]);

      // Verify id: 42 was NOT double-charged: 1 of 2 BackendCalls slots remains free.
      const probeOwner = harness.calls.owner();
      expect(harness.calls.admit(probeOwner, 'probe')).toBe(true);
      expect(harness.calls.settleOwner(probeOwner)).toBe(1);

      // Query backend stats to confirm id: 42 was forwarded only once.
      const statsResponse = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 43,
          method: 'tools/call',
          params: { name: 'stats', arguments: {} },
        },
        sessionHeaders,
      );
      expect(statsResponse.status).toBe(200);
      const statsMessages = (await parseResponseMessages(statsResponse)) as Array<{
        result: { content: Array<{ text: string }> };
      }>;
      const receivedIds = JSON.parse(statsMessages[0]?.result.content[0]?.text ?? '{}') as Record<
        string,
        number
      >;
      expect(receivedIds['42']).toBe(1);
    } finally {
      slowAbort.abort();
      await slowReader?.cancel().catch(() => {});
      slowReader?.releaseLock();
    }
  });

  test('duplicate request id rejection keeps original request in pending and progressOf', async () => {
    const sent: Array<{ message: unknown; relatedRequestId?: string | number }> = [];
    const origSend = StreamableHTTPServerTransport.prototype.send;
    const sendSpy = spyOn(StreamableHTTPServerTransport.prototype, 'send').mockImplementation(
      function (this: StreamableHTTPServerTransport, message, options) {
        sent.push({ message, relatedRequestId: options?.relatedRequestId });
        return origSend.call(this, message, options);
      },
    );

    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      callLimit: 4,
    });

    const slowAbort = new AbortController();
    let slowReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const initResponse = await postJson(harness.url, initializeBody(1));
      expect(initResponse.status).toBe(200);
      const sessionId = initResponse.headers.get('mcp-session-id') as string;
      await parseResponseMessages(initResponse);

      const sessionHeaders = {
        'mcp-session-id': sessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      };

      const slowResponse = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: {
            name: 'slow',
            arguments: {},
            _meta: { progressToken: 'tok-42' },
          },
        },
        sessionHeaders,
        slowAbort.signal,
      );
      expect(slowResponse.status).toBe(200);
      slowReader = slowResponse.body?.getReader();
      await readUntilSseMessage(slowReader as ReadableStreamDefaultReader<Uint8Array>);

      // Reject duplicate id: 42.
      const dupResponse = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: { name: 'slow', arguments: {} },
        },
        sessionHeaders,
      );
      expect(dupResponse.status).toBe(200);
      expect(await parseResponseMessages(dupResponse)).toEqual([
        {
          jsonrpc: '2.0',
          id: 42,
          error: {
            code: -32600,
            message: 'A request with this id is already in flight in this session.',
          },
        },
      ]);

      // Subsequent progress notification for tok-42 must still route to relatedRequestId 42.
      const progressTrigger = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 43,
          method: 'tools/call',
          params: { name: 'emit_progress_for', arguments: { progressToken: 'tok-42' } },
        },
        sessionHeaders,
      );
      expect(progressTrigger.status).toBe(200);
      await parseResponseMessages(progressTrigger);

      const secondProgress = sent.find(
        (entry) =>
          typeof entry.message === 'object' &&
          entry.message !== null &&
          (entry.message as { method?: string }).method === 'notifications/progress' &&
          (entry.message as { params?: { progress?: number } }).params?.progress === 2,
      );
      expect(secondProgress?.relatedRequestId).toBe(42);

      // Child crash must still send -32603 for original pending request id: 42.
      const crashResponse = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 44,
          method: 'tools/call',
          params: { name: 'crash', arguments: {} },
        },
        sessionHeaders,
      );
      expect(crashResponse.status).toBe(200);
      await parseResponseMessages(crashResponse);

      await waitFor(
        () =>
          sent.some(
            (entry) =>
              typeof entry.message === 'object' &&
              entry.message !== null &&
              (entry.message as { id?: number }).id === 42 &&
              (entry.message as { error?: { code?: number } }).error?.code === -32603,
          ),
        'crash error reply for original request id 42',
      );
    } finally {
      sendSpy.mockRestore();
      slowAbort.abort();
      await slowReader?.cancel().catch(() => {});
      slowReader?.releaseLock();
    }
  });

  test('refuses non-duplicate call with BACKEND_CAPACITY_ERROR (1001) when BackendCalls is exhausted', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      callLimit: 1,
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    await parseResponseMessages(initResponse);

    const sessionHeaders = {
      'mcp-session-id': sessionId,
      'mcp-protocol-version': PROTOCOL_VERSION,
    };

    const hangAbort = new AbortController();
    const hangResponse = await postJson(
      harness.url,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'hang', arguments: {} },
      },
      sessionHeaders,
      hangAbort.signal,
    );
    expect(hangResponse.status).toBe(200);

    try {
      const overflowResponse = await postJson(
        harness.url,
        { jsonrpc: '2.0', id: 11, method: 'ping' },
        sessionHeaders,
      );
      expect(overflowResponse.status).toBe(200);
      expect(await parseResponseMessages(overflowResponse)).toEqual([
        {
          jsonrpc: '2.0',
          id: 11,
          error: BACKEND_CAPACITY_ERROR,
        },
      ]);
    } finally {
      hangAbort.abort();
      await hangResponse.body?.cancel().catch(() => {});
    }
  });

  test('closes overloaded session at MAX_CANCELLED_CALLS (4), terminates backend, and frees all 4 BackendCalls slots', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 1,
      callLimit: 4,
    });

    const initResponse = await postJson(harness.url, initializeBody(100));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    const initMessages = (await parseResponseMessages(initResponse)) as Array<{
      result: { instructions: string };
    }>;
    const childPid = Number(initMessages[0]?.result.instructions);
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    const sessionHeaders = {
      'mcp-session-id': sessionId,
      'mcp-protocol-version': PROTOCOL_VERSION,
    };

    // Send 4 requests (id: 1..4) that never receive a reply.
    const aborters: AbortController[] = [];
    const responses: Response[] = [];
    try {
      for (const id of [1, 2, 3, 4]) {
        const controller = new AbortController();
        aborters.push(controller);
        const response = await postJson(
          harness.url,
          {
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name: 'hang', arguments: {} },
          },
          sessionHeaders,
          controller.signal,
        );
        expect(response.status).toBe(200);
        responses.push(response);
      }

      // All 4 BackendCalls slots are charged while id 1..4 are unanswered.
      const probeOwner = harness.calls.owner();
      expect(harness.calls.admit(probeOwner, 'overflow')).toBe(false);

      // Cancel requests 1..3: slots stay charged and session stays open.
      for (const requestId of [1, 2, 3]) {
        const cancelResponse = await postJson(
          harness.url,
          {
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId, reason: 'client cancelled' },
          },
          sessionHeaders,
        );
        expect(cancelResponse.status).toBe(202);
      }

      // After 3 cancellations (< MAX_CANCELLED_CALLS), backend is still running and slots remain charged.
      expect(isProcessGone(childPid)).toBe(false);
      expect(harness.calls.admit(probeOwner, 'still-full')).toBe(false);

      // 4th cancellation crosses MAX_CANCELLED_CALLS (4) and triggers overload closure.
      const fourthCancel = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 4, reason: 'client cancelled' },
        },
        sessionHeaders,
      );
      expect(fourthCancel.status).toBe(202);

      // Session is removed, child terminates, all 4 BackendCalls slots and leases are released.
      await waitFor(() => isProcessGone(childPid), 'overloaded session child process termination');

      await waitFor(() => {
        const checkOwner = harness.calls.owner();
        const admitted: number[] = [];
        for (const id of [1, 2, 3, 4]) {
          if (!harness.calls.admit(checkOwner, id)) break;
          admitted.push(id);
        }
        harness.calls.settleOwner(checkOwner);
        return admitted.length === 4;
      }, 'release of all 4 charged BackendCalls slots after overload cleanup');

      await waitFor(() => {
        const resourceLease = harness.admission.acquire();
        if (!resourceLease) return false;
        const sessionLease = harness.sessionAdmission.acquire();
        if (!sessionLease) {
          resourceLease.release();
          return false;
        }
        sessionLease.release();
        resourceLease.release();
        return true;
      }, 'release of admission leases after overload closure');

      const afterOverload = await postJson(
        harness.url,
        { jsonrpc: '2.0', id: 5, method: 'ping' },
        sessionHeaders,
      );
      expect(afterOverload.status).toBe(404);

      const warnEntries = harness.logs
        .read({ after: 0 })
        .entries.filter(
          (entry) =>
            entry.level === 'warn' &&
            entry.text.includes('Session: closed after too many unanswered cancelled calls.'),
        );
      expect(warnEntries.length).toBeGreaterThanOrEqual(1);
    } finally {
      for (const controller of aborters) controller.abort();
      for (const response of responses) await response.body?.cancel().catch(() => {});
    }
  });

  test('fails pending calls with -32603 and releases leases when stdio child exits unexpectedly', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 1,
      callLimit: 1,
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    await parseResponseMessages(initResponse);

    const crashResponse = await postJson(
      harness.url,
      {
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'crash', arguments: {} },
      },
      {
        'mcp-session-id': sessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    );
    expect(crashResponse.status).toBe(200);
    expect(await parseResponseMessages(crashResponse)).toEqual([
      {
        jsonrpc: '2.0',
        id: 99,
        error: {
          code: -32603,
          message: 'MCP server process failed',
        },
      },
    ]);

    await waitFor(() => {
      const resourceLease = harness.admission.acquire();
      if (!resourceLease) return false;
      const sessionLease = harness.sessionAdmission.acquire();
      if (!sessionLease) {
        resourceLease.release();
        return false;
      }
      const owner = harness.calls.owner();
      const callOk = harness.calls.admit(owner, 'after-crash');
      harness.calls.settleOwner(owner);
      sessionLease.release();
      resourceLease.release();
      return callOk;
    }, 'release of leases and call budget after unexpected child exit');

    expect(harness.diagnostics.some((entry) => entry.includes('code 1'))).toBe(true);
  });

  test('rejects initialize without spawning a child when sessionAdmission has 0 remaining leases', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bear-mcp-sessions-cap-'));
    trackCleanup(() => rm(dir, { recursive: true, force: true }));
    const markerFile = join(dir, 'spawned.marker');

    // Note: createMount() maps CapacityError from exhausted sessionAdmission/admission to HTTP 429
    // (and returns 503 when the mount is closing).
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', MARKER_SPAWN_SCRIPT],
        env: { SPAWN_MARKER_FILE: markerFile },
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 0,
    });

    const response = await postJson(harness.url, initializeBody(1));
    expect(response.status).toBe(429);
    expect(response.headers.get('mcp-session-id')).toBeNull();

    // Confirm no child process was spawned and the ResourceAdmission lease was not leaked.
    await Bun.sleep(50);
    expect(existsSync(markerFile)).toBe(false);
    const resourceLease = harness.admission.acquire();
    expect(resourceLease).toBeDefined();
    resourceLease?.release();

    // Closing the mount rejects subsequent initialize attempts with 503 without spawning.
    await closeMount(harness.mount);
    const closingResponse = await postJson(harness.url, initializeBody(2));
    expect(closingResponse.status).toBe(503);
    expect(existsSync(markerFile)).toBe(false);
  });

  test('logTraffic: false suppresses raw child stderr while logTraffic: true forwards it', async () => {
    const suppressedHarness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
        logTraffic: false,
      },
    });

    const suppressedInit = await postJson(suppressedHarness.url, initializeBody(1));
    expect(suppressedInit.status).toBe(200);
    const suppressedSessionId = suppressedInit.headers.get('mcp-session-id') as string;
    await parseResponseMessages(suppressedInit);

    const suppressedCall = await postJson(
      suppressedHarness.url,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'emit_stderr', arguments: {} },
      },
      {
        'mcp-session-id': suppressedSessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    );
    expect(suppressedCall.status).toBe(200);
    await parseResponseMessages(suppressedCall);

    const suppressedEntries = suppressedHarness.logs.read({ after: 0 }).entries;
    const suppressedStderr = suppressedEntries.filter((entry) => entry.source === 'stderr');
    expect(suppressedStderr).toHaveLength(1);
    expect(suppressedStderr[0]?.text).toContain(
      'Child stderr output suppressed to protect private data.',
    );
    expect(suppressedStderr[0]?.text).not.toContain('enable traffic logging');
    for (const entry of suppressedEntries) {
      expect(entry.text).not.toContain('SECRET_STDERR_LINE_1');
      expect(entry.text).not.toContain('SECRET_STDERR_LINE_2');
    }
    expect(suppressedHarness.diagnostics).toEqual([]);

    const trafficHarness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
        logTraffic: true,
      },
    });

    const trafficInit = await postJson(trafficHarness.url, initializeBody(1));
    expect(trafficInit.status).toBe(200);
    const trafficSessionId = trafficInit.headers.get('mcp-session-id') as string;
    await parseResponseMessages(trafficInit);

    const trafficCall = await postJson(
      trafficHarness.url,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'emit_stderr', arguments: {} },
      },
      {
        'mcp-session-id': trafficSessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    );
    expect(trafficCall.status).toBe(200);
    await parseResponseMessages(trafficCall);

    const combinedStderr = trafficHarness.logs
      .read({ after: 0 })
      .entries.filter((entry) => entry.source === 'stderr')
      .map((entry) => entry.text)
      .join('\n');
    expect(combinedStderr).toContain('SECRET_STDERR_LINE_1');
    expect(combinedStderr).toContain('SECRET_STDERR_LINE_2');
    expect(combinedStderr).not.toContain('Child stderr output suppressed');
  });

  test('automatically synthesizes notifications/cancelled on client HTTP disconnect and closes overloaded session at MAX_CANCELLED_CALLS (4)', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 1,
      callLimit: 4,
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    const initMessages = (await parseResponseMessages(initResponse)) as Array<{
      result: { instructions: string };
    }>;
    const childPid = Number(initMessages[0]?.result.instructions);
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    const sessionHeaders = {
      'mcp-session-id': sessionId,
      'mcp-protocol-version': PROTOCOL_VERSION,
    };

    for (const id of [1, 2, 3, 4]) {
      const controller = new AbortController();
      const response = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'hang', arguments: {} },
        },
        sessionHeaders,
        controller.signal,
      );
      expect(response.status).toBe(200);
      controller.abort();
      await response.body?.cancel().catch(() => {});
    }

    await waitFor(
      () => isProcessGone(childPid),
      'overloaded session child process termination after 4 client HTTP disconnects',
    );

    await waitFor(() => {
      const checkOwner = harness.calls.owner();
      const admitted: number[] = [];
      for (const id of [1, 2, 3, 4]) {
        if (!harness.calls.admit(checkOwner, id)) break;
        admitted.push(id);
      }
      harness.calls.settleOwner(checkOwner);
      return admitted.length === 4;
    }, 'release of all 4 BackendCalls slots after disconnect overload');

    await waitFor(() => {
      const resourceLease = harness.admission.acquire();
      if (!resourceLease) return false;
      const sessionLease = harness.sessionAdmission.acquire();
      if (!sessionLease) {
        resourceLease.release();
        return false;
      }
      sessionLease.release();
      resourceLease.release();
      return true;
    }, 'release of admission and sessionAdmission leases after disconnect overload');

    const pingAfter = await postJson(
      harness.url,
      { jsonrpc: '2.0', id: 5, method: 'ping' },
      sessionHeaders,
    );
    expect(pingAfter.status).toBe(404);

    const warnEntries = harness.logs
      .read({ after: 0 })
      .entries.filter(
        (entry) =>
          entry.level === 'warn' &&
          entry.text.includes('Session: closed after too many unanswered cancelled calls.'),
      );
    expect(warnEntries.length).toBeGreaterThanOrEqual(1);
  });

  test('aborting an in-flight initialize HTTP request closes the half-opened session and releases admission leases', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bear-mcp-abandoned-init-'));
    trackCleanup(() => rm(dir, { recursive: true, force: true }));
    const pidFile = join(dir, 'init-child.pid');

    const delayedInitScript = `
const fs = require('node:fs');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('"initialize"')) {
    fs.writeFileSync(process.env.INIT_PID_FILE, String(process.pid));
  }
});
process.stdin.resume();
`;

    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', delayedInitScript],
        env: { INIT_PID_FILE: pidFile },
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 1,
    });

    const abortController = new AbortController();
    const initPromise = postJson(harness.url, initializeBody(1), {}, abortController.signal).catch(
      () => undefined,
    );

    await waitFor(() => existsSync(pidFile), 'child to receive initialize request');
    abortController.abort();
    await initPromise;

    await waitFor(() => {
      const resourceLease = harness.admission.acquire();
      if (!resourceLease) return false;
      const sessionLease = harness.sessionAdmission.acquire();
      if (!sessionLease) {
        resourceLease.release();
        return false;
      }
      sessionLease.release();
      resourceLease.release();
      return true;
    }, 'release of admission and sessionAdmission leases after abandoned initialize');
  });
});

describe('src/core/sessions.ts — Step 3: helpers, liveness probe, routing, and edge cases', () => {
  test('drained() waits for drain or close on backpressured responses and removes both listeners', async () => {
    const ready = Object.assign(new EventEmitter(), {
      writableNeedDrain: false,
    }) as unknown as ServerResponse;
    expect(drained([ready])).toBeUndefined();

    const drainTarget = Object.assign(new EventEmitter(), {
      writableNeedDrain: true,
    }) as unknown as ServerResponse;
    const closeTarget = Object.assign(new EventEmitter(), {
      writableNeedDrain: true,
    }) as unknown as ServerResponse;

    const promise = drained([ready, drainTarget, closeTarget]);
    expect(promise).toBeInstanceOf(Promise);

    expect(drainTarget.listenerCount('drain')).toBe(1);
    expect(drainTarget.listenerCount('close')).toBe(1);
    expect(closeTarget.listenerCount('drain')).toBe(1);
    expect(closeTarget.listenerCount('close')).toBe(1);

    let settled = false;
    void promise?.then(() => {
      settled = true;
    });

    drainTarget.emit('drain');
    await Promise.resolve();
    expect(drainTarget.listenerCount('drain')).toBe(0);
    expect(drainTarget.listenerCount('close')).toBe(0);
    expect(settled).toBe(false);

    closeTarget.emit('close');
    await promise;
    expect(settled).toBe(true);
    expect(closeTarget.listenerCount('drain')).toBe(0);
    expect(closeTarget.listenerCount('close')).toBe(0);
  });

  test('writeText() writes UTF-8 text and is a no-op when headersSent or destroyed', () => {
    const makeFakeRes = (flags: { headersSent?: boolean; destroyed?: boolean } = {}) => {
      const headers = new Map<string, string>();
      let endedPayload: Buffer | undefined;
      const res = {
        statusCode: 0,
        headersSent: Boolean(flags.headersSent),
        destroyed: Boolean(flags.destroyed),
        setHeader(name: string, value: string) {
          headers.set(name, value);
        },
        end(payload: Buffer) {
          endedPayload = payload;
        },
      };
      return {
        res: res as unknown as ServerResponse,
        headers,
        get endedPayload() {
          return endedPayload;
        },
      };
    };

    const sent = makeFakeRes({ headersSent: true });
    writeText(sent.res, 400, 'ignored');
    expect(sent.res.statusCode).toBe(0);
    expect(sent.endedPayload).toBeUndefined();

    const destroyed = makeFakeRes({ destroyed: true });
    writeText(destroyed.res, 404, 'ignored');
    expect(destroyed.res.statusCode).toBe(0);
    expect(destroyed.endedPayload).toBeUndefined();

    const ok = makeFakeRes();
    writeText(ok.res, 418, 'café');
    expect(ok.res.statusCode).toBe(418);
    expect(ok.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(ok.headers.get('Content-Length')).toBe(String(Buffer.byteLength('café', 'utf8')));
    expect(ok.endedPayload?.toString('utf8')).toBe('café');
  });

  test('SessionLivenessProbe handles activity resets, answered pings (not forwarded to child), idle reschedule, and stale closure after 2 misses', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realDateNow = Date.now;
    let timeOffsetMs = 0;

    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const scaled = ms === 5_000 ? 25 : ms === 30_000 ? 30 : ms === 60_000 ? 35 : ms;
      return realSetTimeout(fn, scaled, ...args);
    }) as typeof setTimeout);
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => realDateNow() + timeOffsetMs);

    const sseAbort = new AbortController();
    let sseReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const harness = await createMountHarness({
        server: {
          command: process.execPath,
          args: ['-e', STDIO_FIXTURE_SCRIPT],
          legacyProtocol: true,
        },
        admissionLimit: 1,
        sessionLimit: 1,
      });

      const initResponse = await postJson(harness.url, initializeBody(1));
      expect(initResponse.status).toBe(200);
      const sessionId = initResponse.headers.get('mcp-session-id') as string;
      const initMessages = (await parseResponseMessages(initResponse)) as Array<{
        result: { instructions: string };
      }>;
      const childPid = Number(initMessages[0]?.result.instructions);

      const sessionHeaders = {
        'mcp-session-id': sessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      };

      const sseResponse = await fetch(harness.url, {
        method: 'GET',
        signal: sseAbort.signal,
        headers: {
          accept: 'text/event-stream',
          ...sessionHeaders,
        },
      });
      expect(sseResponse.status).toBe(200);
      sseReader = sseResponse.body?.getReader();
      expect(sseReader).toBeDefined();

      // Trigger probe.activity() via an active POST request while the GET SSE stream is open.
      const activePing = await postJson(
        harness.url,
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        sessionHeaders,
      );
      expect(activePing.status).toBe(200);
      await parseResponseMessages(activePing);

      // Receive the server-initiated liveness ping over the GET SSE stream.
      const pingMsg = (await readUntilSseMessage(
        sseReader as ReadableStreamDefaultReader<Uint8Array>,
      )) as { jsonrpc: string; id: string; method: string };
      expect(pingMsg.method).toBe('ping');
      expect(pingMsg.id).toMatch(/^mcp-gateway-ping:/);

      // Answer the ping via POST; SessionLivenessProbe.accept() must absorb it without forwarding to the child.
      const pongResponse = await postJson(
        harness.url,
        { jsonrpc: '2.0', id: pingMsg.id, result: {} },
        sessionHeaders,
      );
      expect(pongResponse.status).toBe(202);

      // Verify child never received the ping reply message.
      const receivedRes = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'received_messages', arguments: {} },
        },
        sessionHeaders,
      );
      expect(receivedRes.status).toBe(200);
      const receivedPayload = (await parseResponseMessages(receivedRes)) as Array<{
        result: { content: Array<{ text: string }> };
      }>;
      const childSeen = JSON.parse(receivedPayload[0]?.result.content[0]?.text ?? '[]') as Array<{
        id?: unknown;
      }>;
      expect(childSeen.some((m) => m.id === pingMsg.id)).toBe(false);

      // With timeOffsetMs === 0 (< SESSION_IDLE_MS), two missed pings hit the idle reschedule branch
      // instead of closing the session.
      await Bun.sleep(130);
      expect(isProcessGone(childPid)).toBe(false);

      // Advance virtual clock beyond SESSION_IDLE_MS so two unanswered pings close the stale session.
      timeOffsetMs = 70_000;
      await waitFor(
        () =>
          harness.logs
            .read({ after: 0 })
            .entries.some((e) =>
              e.text.includes('Closing session after two unanswered liveness pings'),
            ),
        'stale session closure log after two unanswered pings',
      );
      await waitFor(() => isProcessGone(childPid), 'stale session child termination');
    } finally {
      timeoutSpy.mockRestore();
      nowSpy.mockRestore();
      sseAbort.abort();
      await sseReader?.cancel().catch(() => {});
      sseReader?.releaseLock();
    }
  });

  test('SessionLivenessProbe preserves session for compatibility on 2 misses when client never answered, logs send failure, and handles idle timeout', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const scaled = ms === 5_000 ? 20 : ms === 30_000 ? 25 : ms === 60_000 ? 35 : ms;
      return realSetTimeout(fn, scaled, ...args);
    }) as typeof setTimeout);

    const origSend = StreamableHTTPServerTransport.prototype.send;
    let failNextPingSend = true;
    const sendSpy = spyOn(StreamableHTTPServerTransport.prototype, 'send').mockImplementation(
      function (this: StreamableHTTPServerTransport, message, options) {
        if (
          failNextPingSend &&
          'method' in message &&
          message.method === 'ping' &&
          'id' in message &&
          typeof message.id === 'string' &&
          message.id.startsWith('mcp-gateway-ping:')
        ) {
          failNextPingSend = false;
          return Promise.reject(new Error('synthetic ping send failure'));
        }
        return origSend.call(this, message, options);
      },
    );

    const sseAbort = new AbortController();
    let sseReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const harness = await createMountHarness({
        server: {
          command: process.execPath,
          args: ['-e', STDIO_FIXTURE_SCRIPT],
          legacyProtocol: true,
        },
        admissionLimit: 1,
        sessionLimit: 1,
      });

      const initResponse = await postJson(harness.url, initializeBody(1));
      expect(initResponse.status).toBe(200);
      const sessionId = initResponse.headers.get('mcp-session-id') as string;
      const initMessages = (await parseResponseMessages(initResponse)) as Array<{
        result: { instructions: string };
      }>;
      const childPid = Number(initMessages[0]?.result.instructions);

      const sessionHeaders = {
        'mcp-session-id': sessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      };

      const sseResponse = await fetch(harness.url, {
        method: 'GET',
        signal: sseAbort.signal,
        headers: {
          accept: 'text/event-stream',
          ...sessionHeaders,
        },
      });
      expect(sseResponse.status).toBe(200);
      sseReader = sseResponse.body?.getReader();

      // 1st ping fails to send (logged + triggers miss #1 -> retries), 2nd ping times out -> miss #2 with !answered -> preserved!
      await waitFor(
        () =>
          harness.logs
            .read({ after: 0 })
            .entries.some((e) =>
              e.text.includes(
                'Client has not answered liveness pings; preserving session for compatibility',
              ),
            ),
        'compatibility preservation log',
      );
      expect(
        harness.logs
          .read({ after: 0 })
          .entries.some((e) => e.text.includes('Failed to send session liveness ping:')),
      ).toBe(true);

      // Session is still alive and serves requests.
      const pingResponse = await postJson(
        harness.url,
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        sessionHeaders,
      );
      expect(pingResponse.status).toBe(200);
      await parseResponseMessages(pingResponse);

      // Close the GET SSE stream so accessCount drops to 0 and the SESSION_IDLE_MS idle timer closes the session.
      sseAbort.abort();
      await sseReader?.cancel().catch(() => {});
      sseReader?.releaseLock();
      sseReader = undefined;

      await waitFor(() => isProcessGone(childPid), 'idle-timeout child termination');
    } finally {
      sendSpy.mockRestore();
      timeoutSpy.mockRestore();
      sseAbort.abort();
      await sseReader?.cancel().catch(() => {});
      sseReader?.releaseLock();
    }
  });

  test('Session stale close failure logs error and still terminates child', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realDateNow = Date.now;
    let timeOffsetMs = 0;

    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const scaled = ms === 5_000 ? 20 : ms === 30_000 ? 25 : ms === 60_000 ? 30 : ms;
      return realSetTimeout(fn, scaled, ...args);
    }) as typeof setTimeout);
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => realDateNow() + timeOffsetMs);

    const origClose = StreamableHTTPServerTransport.prototype.close;
    let failCloseOnce = false;
    const closeSpy = spyOn(StreamableHTTPServerTransport.prototype, 'close').mockImplementation(
      function (this: StreamableHTTPServerTransport) {
        if (failCloseOnce) {
          failCloseOnce = false;
          return Promise.reject(new Error('synthetic stale close failure'));
        }
        return origClose.call(this);
      },
    );

    const sseAbort = new AbortController();
    let sseReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const harness = await createMountHarness({
        server: {
          command: process.execPath,
          args: ['-e', STDIO_FIXTURE_SCRIPT],
          legacyProtocol: true,
        },
        admissionLimit: 1,
        sessionLimit: 1,
      });

      const initResponse = await postJson(harness.url, initializeBody(1));
      const sessionId = initResponse.headers.get('mcp-session-id') as string;
      const initMessages = (await parseResponseMessages(initResponse)) as Array<{
        result: { instructions: string };
      }>;
      const childPid = Number(initMessages[0]?.result.instructions);

      const sessionHeaders = {
        'mcp-session-id': sessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      };
      const sseResponse = await fetch(harness.url, {
        method: 'GET',
        signal: sseAbort.signal,
        headers: { accept: 'text/event-stream', ...sessionHeaders },
      });
      sseReader = sseResponse.body?.getReader();

      const pingMsg = (await readUntilSseMessage(
        sseReader as ReadableStreamDefaultReader<Uint8Array>,
      )) as { id: string };
      await postJson(harness.url, { jsonrpc: '2.0', id: pingMsg.id, result: {} }, sessionHeaders);

      failCloseOnce = true;
      timeOffsetMs = 70_000;

      await waitFor(
        () =>
          harness.logs
            .read({ after: 0 })
            .entries.some((e) => e.text.includes('Failed to close stale session:')),
        'stale close failure log',
      );
      await waitFor(() => isProcessGone(childPid), 'child stopped after stale close failure');
    } finally {
      closeSpy.mockRestore();
      timeoutSpy.mockRestore();
      nowSpy.mockRestore();
      sseAbort.abort();
      await sseReader?.cancel().catch(() => {});
      sseReader?.releaseLock();
    }
  });

  test('open() failure cleans up transport and releases leases when transport.start() fails or request ends mid-open', async () => {
    const admission = new ResourceAdmission(1);
    const children = new BackendProcesses({
      info() {},
      error() {},
      debug() {},
      warn() {},
    });
    const calls = new BackendCalls(4);
    const logs: Array<{ level: string; args: unknown[] }> = [];

    const sessions = createSessions({
      cmd: { command: process.execPath, args: ['-e', STDIO_FIXTURE_SCRIPT] },
      children,
      calls,
      reserve: () => {
        const lease = admission.acquire();
        if (!lease) throw new Error('no capacity');
        return [lease];
      },
      log: (level, args) => logs.push({ level, args }),
    });

    const origStart = StreamableHTTPServerTransport.prototype.start;

    // Case 1: transport.start() throws before started = true -> catch releases lease.
    const startFailSpy = spyOn(
      StreamableHTTPServerTransport.prototype,
      'start',
    ).mockRejectedValueOnce(new Error('start exploded'));
    try {
      const req = {
        headers: {},
        body: initializeBody(1),
      } as unknown as IncomingMessage & { body?: unknown };
      const res = new EventEmitter() as unknown as ServerResponse;
      await expect(sessions.post(req, res)).rejects.toThrow('start exploded');
      const lease = admission.acquire();
      expect(lease).toBeDefined();
      lease?.release();
    } finally {
      startFailSpy.mockRestore();
    }

    // Case 2: res emits 'close' during transport.start() -> started = true, throws Closed, closes transport & releases lease.
    const startCloseSpy = spyOn(
      StreamableHTTPServerTransport.prototype,
      'start',
    ).mockImplementationOnce(async function (this: StreamableHTTPServerTransport) {
      await origStart.call(this);
      resForClose.emit('close');
    });
    const resForClose = new EventEmitter() as unknown as ServerResponse;
    try {
      const req = {
        headers: {},
        body: initializeBody(2),
      } as unknown as IncomingMessage & { body?: unknown };
      await expect(sessions.post(req, resForClose)).rejects.toThrow('The request ended.');
      const lease = admission.acquire();
      expect(lease).toBeDefined();
      lease?.release();
    } finally {
      startCloseSpy.mockRestore();
    }

    // Case 3: children.closing is true -> rejects immediately without acquiring lease.
    await children.close();
    const reqClosed = {
      headers: {},
      body: initializeBody(3),
    } as unknown as IncomingMessage & { body?: unknown };
    await expect(
      sessions.post(reqClosed, new EventEmitter() as unknown as ServerResponse),
    ).rejects.toThrow('The backend is closing.');
  });

  test('logs transport.onerror and legacy child non-JSON stdout lines without tearing down the session', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    await parseResponseMessages(initResponse);

    const sessionHeaders = {
      'mcp-session-id': sessionId,
      'mcp-protocol-version': PROTOCOL_VERSION,
    };

    // Child emits a non-JSON stdout line before replying.
    const nonJsonResponse = await postJson(
      harness.url,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'emit_non_json', arguments: {} },
      },
      sessionHeaders,
    );
    expect(nonJsonResponse.status).toBe(200);
    const messages = (await parseResponseMessages(nonJsonResponse)) as Array<{
      result: { content: Array<{ text: string }> };
    }>;
    expect(messages[0]?.result.content[0]?.text).toBe('after-non-json');
    const logEntries = harness.logs.read({ after: 0 }).entries;
    expect(
      logEntries.some((e) =>
        e.text.includes('Child non-JSON output suppressed to protect private data.'),
      ),
    ).toBe(true);
    expect(logEntries.some((e) => e.text.includes('not valid json from child'))).toBe(false);
    expect(logEntries.some((e) => e.text.includes('StreamableHttp → Child:'))).toBe(false);
    expect(logEntries.some((e) => e.text.includes('Child → StreamableHttp:'))).toBe(false);

    // Trigger transport.onerror by sending an invalid GET without Accept: text/event-stream or bad POST body.
    const badAcceptGet = await fetch(harness.url, {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
      headers: {
        accept: 'application/json',
        'mcp-session-id': sessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    });
    expect(badAcceptGet.status).toBe(406);

    // Trigger StreamableHTTPServerTransport.onerror directly via invalid body through mount.handle.
    const origHandleRequest = StreamableHTTPServerTransport.prototype.handleRequest;
    const errTriggerSpy = spyOn(
      StreamableHTTPServerTransport.prototype,
      'handleRequest',
    ).mockImplementationOnce(async function (this: StreamableHTTPServerTransport, req, res, body) {
      this.onerror?.(new Error('synthetic transport error'));
      return origHandleRequest.call(this, req, res, body);
    });
    try {
      const pingAfter = await postJson(
        harness.url,
        { jsonrpc: '2.0', id: 3, method: 'ping' },
        sessionHeaders,
      );
      expect(pingAfter.status).toBe(200);
      await parseResponseMessages(pingAfter);
    } finally {
      errTriggerSpy.mockRestore();
    }

    expect(
      harness.logs
        .read({ after: 0 })
        .entries.some((e) => e.text.includes(`StreamableHttp error (session ${sessionId}):`)),
    ).toBe(true);
  });

  test('legacy child >4 MiB stdout line fails pending calls with -32603, tears down session, and releases leases', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 1,
      callLimit: 1,
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    const initMessages = (await parseResponseMessages(initResponse)) as Array<{
      result: { instructions: string };
    }>;
    const childPid = Number(initMessages[0]?.result.instructions);

    const oversizedResponse = await postJson(
      harness.url,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'oversized', arguments: {} },
      },
      {
        'mcp-session-id': sessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
    );
    expect(oversizedResponse.status).toBe(200);
    expect(await parseResponseMessages(oversizedResponse)).toEqual([
      {
        jsonrpc: '2.0',
        id: 10,
        error: {
          code: -32603,
          message: 'MCP server process failed',
        },
      },
    ]);

    await waitFor(() => isProcessGone(childPid), 'oversized child process termination');
    await waitFor(() => {
      const resourceLease = harness.admission.acquire();
      if (!resourceLease) return false;
      const sessionLease = harness.sessionAdmission.acquire();
      if (!sessionLease) {
        resourceLease.release();
        return false;
      }
      sessionLease.release();
      resourceLease.release();
      return true;
    }, 'lease release after oversized stdout line');

    expect(
      harness.logs
        .read({ after: 0 })
        .entries.some((e) => e.text.includes('Child process failure:')),
    ).toBe(true);
  });

  test('routes notifications/progress by progressToken across concurrent calls, ignores invalid cancelled requestId, and clears cancelled set when late replies arrive', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      callLimit: 6,
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    await parseResponseMessages(initResponse);

    const sessionHeaders = {
      'mcp-session-id': sessionId,
      'mcp-protocol-version': PROTOCOL_VERSION,
    };

    // Start two concurrent requests with distinct progressTokens; request B emits progress first.
    const [resA, resB] = await Promise.all([
      postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 'req-A',
          method: 'tools/call',
          params: {
            name: 'progress_and_finish',
            arguments: { delayMs: 60 },
            _meta: { progressToken: 'tok-A' },
          },
        },
        sessionHeaders,
      ),
      postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id: 'req-B',
          method: 'tools/call',
          params: {
            name: 'progress_and_finish',
            arguments: { delayMs: 15 },
            _meta: { progressToken: 'tok-B' },
          },
        },
        sessionHeaders,
      ),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const [msgsA, msgsB] = await Promise.all([
      parseResponseMessages(resA),
      parseResponseMessages(resB),
    ]);
    expect(msgsA).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'tok-A', progress: 1, total: 1 },
    });
    expect(
      msgsA.some(
        (m) => (m as { params?: { progressToken?: string } }).params?.progressToken === 'tok-B',
      ),
    ).toBe(false);
    expect(msgsB).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'tok-B', progress: 1, total: 1 },
    });
    expect(
      msgsB.some(
        (m) => (m as { params?: { progressToken?: string } }).params?.progressToken === 'tok-A',
      ),
    ).toBe(false);

    // Send notifications/cancelled with invalid/missing requestId -> ignored safely.
    const invalidCancel1 = await postJson(
      harness.url,
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: {} },
      sessionHeaders,
    );
    expect(invalidCancel1.status).toBe(202);
    const invalidCancel2 = await postJson(
      harness.url,
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: { bad: true } } },
      sessionHeaders,
    );
    expect(invalidCancel2.status).toBe(202);

    // Cancel 3 delayed_reply calls; once their late replies arrive from the child, they are removed
    // from the cancelled set so 2 more cancelled calls do NOT hit MAX_CANCELLED_CALLS (4).
    const delayedResponses: Response[] = [];
    for (const id of [201, 202, 203]) {
      const r = await postJson(
        harness.url,
        {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'delayed_reply', arguments: { delayMs: 80 } },
        },
        sessionHeaders,
      );
      expect(r.status).toBe(200);
      delayedResponses.push(r);
      const cancelRes = await postJson(
        harness.url,
        { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } },
        sessionHeaders,
      );
      expect(cancelRes.status).toBe(202);
    }
    await Promise.all(delayedResponses.map((r) => r.body?.cancel().catch(() => {})));

    // Wait until all 3 late replies settle in BackendCalls.
    await waitFor(() => {
      const checkOwner = harness.calls.owner();
      const admitted: number[] = [];
      for (const i of [1, 2, 3, 4, 5, 6]) {
        if (!harness.calls.admit(checkOwner, i)) break;
        admitted.push(i);
      }
      harness.calls.settleOwner(checkOwner);
      return admitted.length === 6;
    }, 'all 3 late cancelled replies to settle');

    // Now cancel 2 hanging calls; since the previous 3 were removed from `cancelled`, session stays alive.
    const hangAborts: AbortController[] = [];
    const hangResps: Response[] = [];
    try {
      for (const id of [301, 302]) {
        const ac = new AbortController();
        hangAborts.push(ac);
        const r = await postJson(
          harness.url,
          {
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name: 'hang', arguments: {} },
          },
          sessionHeaders,
          ac.signal,
        );
        expect(r.status).toBe(200);
        hangResps.push(r);
        await postJson(
          harness.url,
          { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } },
          sessionHeaders,
        );
      }

      const alivePing = await postJson(
        harness.url,
        { jsonrpc: '2.0', id: 303, method: 'ping' },
        sessionHeaders,
      );
      expect(alivePing.status).toBe(200);
      await parseResponseMessages(alivePing);
    } finally {
      for (const ac of hangAborts) ac.abort();
      for (const r of hangResps) await r.body?.cancel().catch(() => {});
    }
  });

  test('disconnecting a JSON-RPC batch POST synthesizes notifications/cancelled for all request ids in the batch', async () => {
    const harness = await createMountHarness({
      server: {
        command: process.execPath,
        args: ['-e', STDIO_FIXTURE_SCRIPT],
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 1,
      callLimit: 4,
    });

    const initResponse = await postJson(harness.url, initializeBody(1));
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get('mcp-session-id') as string;
    const initMessages = (await parseResponseMessages(initResponse)) as Array<{
      result: { instructions: string };
    }>;
    const childPid = Number(initMessages[0]?.result.instructions);

    const sessionHeaders = {
      'mcp-session-id': sessionId,
      'mcp-protocol-version': PROTOCOL_VERSION,
    };

    const batchAbort = new AbortController();
    const batchRes = await postJson(
      harness.url,
      [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hang', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hang', arguments: {} } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hang', arguments: {} } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'hang', arguments: {} } },
      ],
      sessionHeaders,
      batchAbort.signal,
    );
    expect(batchRes.status).toBe(200);

    // Wait until all 4 batch calls are admitted, then disconnect the batch HTTP stream.
    await waitFor(() => {
      const probeOwner = harness.calls.owner();
      const admitted = harness.calls.admit(probeOwner, 'check');
      harness.calls.settleOwner(probeOwner);
      return !admitted;
    }, 'all 4 batch calls admitted');

    batchAbort.abort();
    await batchRes.body?.cancel().catch(() => {});

    // Disconnecting synthesizes cancellations for all 4 request ids -> hits MAX_CANCELLED_CALLS (4) and tears down.
    await waitFor(() => isProcessGone(childPid), 'batch disconnect overload child termination');
    await waitFor(() => {
      const resourceLease = harness.admission.acquire();
      if (!resourceLease) return false;
      const sessionLease = harness.sessionAdmission.acquire();
      if (!sessionLease) {
        resourceLease.release();
        return false;
      }
      sessionLease.release();
      resourceLease.release();
      return true;
    }, 'lease release after batch disconnect overload');
  });

  test('legacy stdio spawn ENOENT fails cleanly and releases all admission leases', async () => {
    const harness = await createMountHarness({
      server: {
        command: '/nonexistent/bear-mcp-missing-legacy-binary',
        args: [],
        legacyProtocol: true,
      },
      admissionLimit: 1,
      sessionLimit: 1,
    });

    const initOutcome = await postJson(harness.url, initializeBody(1)).catch(() => undefined);
    if (initOutcome) {
      await initOutcome.body?.cancel().catch(() => {});
    }

    await waitFor(() => {
      const resourceLease = harness.admission.acquire();
      if (!resourceLease) return false;
      const sessionLease = harness.sessionAdmission.acquire();
      if (!sessionLease) {
        resourceLease.release();
        return false;
      }
      sessionLease.release();
      resourceLease.release();
      return true;
    }, 'lease release after legacy ENOENT spawn failure');

    expect(
      harness.logs
        .read({ after: 0 })
        .entries.some((e) => e.text.includes('Child process failure:')),
    ).toBe(true);
  });

  test('SessionLivenessProbe keeps probing while a second GET SSE stream stays open after the first closes', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const scaled = ms === 5_000 ? 20 : ms === 30_000 ? 25 : ms === 60_000 ? 40 : ms;
      return realSetTimeout(fn, scaled, ...args);
    }) as typeof setTimeout);

    const pings: string[] = [];
    const origSend = StreamableHTTPServerTransport.prototype.send;
    const sendSpy = spyOn(StreamableHTTPServerTransport.prototype, 'send').mockImplementation(
      function (this: StreamableHTTPServerTransport, message, options) {
        if (
          'method' in message &&
          message.method === 'ping' &&
          'id' in message &&
          typeof message.id === 'string' &&
          message.id.startsWith('mcp-gateway-ping:')
        ) {
          pings.push(message.id);
          return Promise.resolve();
        }
        return origSend.call(this, message, options);
      },
    );

    const origHandleRequest = StreamableHTTPServerTransport.prototype.handleRequest;
    const heldGets: ServerResponse[] = [];
    const handleSpy = spyOn(
      StreamableHTTPServerTransport.prototype,
      'handleRequest',
    ).mockImplementation(async function (this: StreamableHTTPServerTransport, req, res, body) {
      if (req.method === 'GET') {
        heldGets.push(res);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        return;
      }
      return origHandleRequest.call(this, req, res, body);
    });

    const get1Abort = new AbortController();
    const get2Abort = new AbortController();
    try {
      const harness = await createMountHarness({
        server: {
          command: process.execPath,
          args: ['-e', STDIO_FIXTURE_SCRIPT],
          legacyProtocol: true,
        },
      });

      const initResponse = await postJson(harness.url, initializeBody(1));
      expect(initResponse.status).toBe(200);
      const sessionId = initResponse.headers.get('mcp-session-id') as string;
      expect(sessionId).toBeTruthy();
      await parseResponseMessages(initResponse);

      const getHeaders = {
        accept: 'text/event-stream',
        'mcp-session-id': sessionId,
        'mcp-protocol-version': PROTOCOL_VERSION,
      };
      const [get1Res, get2Res] = await Promise.all([
        fetch(harness.url, { method: 'GET', signal: get1Abort.signal, headers: getHeaders }),
        fetch(harness.url, { method: 'GET', signal: get2Abort.signal, headers: getHeaders }),
      ]);
      expect(get1Res.status).toBe(200);
      expect(get2Res.status).toBe(200);
      expect(heldGets).toHaveLength(2);

      // Wait for at least one ping while both are open, then close GET #1 while GET #2 stays open.
      await waitFor(() => pings.length >= 1, 'initial liveness ping with both GET streams open');
      heldGets[0]?.end();
      get1Abort.abort();

      // After GET #1 closes, GET #2 is still open so liveness pings must continue.
      const countAfterGet1Closed = pings.length;
      await waitFor(
        () => pings.length > countAfterGet1Closed,
        'continued liveness ping while GET #2 stays open',
      );

      // Close GET #2; refcount drops to 0 and no further liveness pings are emitted.
      heldGets[1]?.end();
      get2Abort.abort();
      const countAfterGet2Closed = pings.length;
      await Bun.sleep(100);
      expect(pings.length).toBe(countAfterGet2Closed);
    } finally {
      get1Abort.abort();
      get2Abort.abort();
      for (const res of heldGets) {
        if (!res.writableEnded) res.end();
      }
      handleSpy.mockRestore();
      sendSpy.mockRestore();
      timeoutSpy.mockRestore();
    }
  });
});
