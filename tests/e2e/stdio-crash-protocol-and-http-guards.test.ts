import { describe, expect, test } from 'bun:test';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';

import { MODERN_VERSION } from '@mcp-gateway/core/adapter';
import { fireEvent, waitFor } from '../helpers/dom';
import { bootFullStackApp, reserveLoopbackPort } from '../helpers/e2e';
import { modernMeta, parseSseMessages } from '../helpers/http-mount';

const CRASHING_AND_NOTIFYING_STDIO_SCRIPT = [
  "let b='';",
  "process.stdin.setEncoding('utf8');",
  "const w=(m)=>process.stdout.write(JSON.stringify(m)+'\\n');",
  "process.stdin.on('data',(c)=>{",
  'b+=c;let i;',
  "while((i=b.indexOf('\\n'))>=0){",
  'const l=b.slice(0,i).trim();b=b.slice(i+1);if(!l)continue;',
  'const m=JSON.parse(l);',
  `if(m.method==='server/discover'){w({jsonrpc:'2.0',id:m.id,result:{supportedVersions:['${MODERN_VERSION}'],protocolVersion:'${MODERN_VERSION}',capabilities:{tools:{}},serverInfo:{name:'crash-stdio',version:'1.0.0'}}});}`,
  `else if(m.method==='initialize'){w({jsonrpc:'2.0',id:m.id,result:{protocolVersion:m.params?.protocolVersion??'${MODERN_VERSION}',capabilities:{tools:{}},serverInfo:{name:'crash-stdio',version:'1.0.0'}}});}`,
  "else if(m.method==='notifications/initialized'){}",
  "else if(m.method==='ping'){w({jsonrpc:'2.0',id:m.id,result:{}});}",
  "else if(m.method==='tools/list'){w({jsonrpc:'2.0',id:m.id,result:{tools:[{name:'act',description:'Act or crash',inputSchema:{type:'object',properties:{crash:{type:'boolean'},notify:{type:'boolean'},text:{type:'string'}}}}]}});}",
  "else if(m.method==='tools/call'){",
  'const a=m.params?.arguments||{};',
  "if(a.crash){process.stderr.write('FATAL_CRASH_SENTINEL\\n');process.exit(1);}",
  "w({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:JSON.stringify({ok:true,text:a.text??null})}]}});",
  "if(a.notify){setTimeout(()=>w({jsonrpc:'2.0',method:'notifications/message',params:{level:'info',data:'hello-sse-notification'}}),40);}",
  '}',
  "else if(m.id!==undefined){w({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Method not found'}});}",
  '}',
  '});',
].join(' ');

const parseJsonRpcResponse = async (response: Response) => {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (contentType.includes('text/event-stream')) {
    const messages = parseSseMessages(text);
    const reply = messages.find(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && ('result' in item || 'error' in item),
    );
    if (!reply) throw new Error(`No JSON-RPC reply found in SSE stream: ${text}`);
    return reply;
  }
  return JSON.parse(text) as Record<string, unknown>;
};

const postJsonRpc = (url: string, headers: Record<string, string>, body: unknown) =>
  fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });

const postModernJsonRpc = (
  url: string,
  token: string,
  body: { jsonrpc: '2.0'; id: number | string; method: string; params?: Record<string, unknown> },
) => {
  const toolName = typeof body.params?.name === 'string' ? body.params.name : undefined;
  return postJsonRpc(
    url,
    {
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': body.method,
      ...(toolName ? { 'mcp-name': toolName } : {}),
    },
    body,
  );
};

interface RawHttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const rawHttp = (
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
    /** When true, do not call req.end() until a response arrives (useful for 413 Content-Length). */
    waitForEarlyResponse?: boolean;
  },
): Promise<RawHttpResult> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          req.destroy();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.setTimeout(5_000, () => {
      req.destroy(new Error('Raw HTTP request timed out'));
    });
    req.on('error', (err) => {
      // Ignore EPIPE/ECONNRESET if server already closed early after sending 413
      if (!options.waitForEarlyResponse) reject(err);
    });
    if (options.waitForEarlyResponse) {
      req.flushHeaders();
    } else {
      if (options.body !== undefined) req.write(options.body);
      req.end();
    }
  });

describe('Full-stack E2E: stdio crash, failure diagnostics & recovery', () => {
  test('surfaces modern & legacy stdio crashes in Overview and LogsView, respawns cleanly, and reports sanitized ENOENT diagnostics', async () => {
    const port = await reserveLoopbackPort();
    const token = 'c'.repeat(64);
    const missingCommandPath = `/nonexistent-mcp-gateway-binary-${Date.now()}`;
    const initialConfigText = JSON.stringify(
      {
        gateway: {
          host: '127.0.0.1',
          port,
          token,
          autoStart: true,
          launchAtLogin: false,
        },
        mcpServers: {
          'crash-modern': {
            command: process.execPath,
            args: ['-e', CRASHING_AND_NOTIFYING_STDIO_SCRIPT],
          },
          'crash-legacy': {
            command: process.execPath,
            args: ['-e', CRASHING_AND_NOTIFYING_STDIO_SCRIPT],
            legacyProtocol: true,
          },
          'broken-enoent': {
            command: missingCommandPath,
          },
        },
      },
      null,
      2,
    );

    const app = await bootFullStackApp({ initialConfigText });
    const { view } = app;
    await view.findByRole('button', { name: 'Stop gateway' });

    // 1. Modern stateless stdio crash mid-request -> JSON-RPC -32603, error visible in Overview & LogsView, next call respawns cleanly
    const modernUrl = `http://127.0.0.1:${port}/mcp/crash-modern`;
    const crashRes = await postModernJsonRpc(modernUrl, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'act', arguments: { crash: true }, _meta: modernMeta() },
    });
    const crashPayload = (await parseJsonRpcResponse(crashRes)) as {
      error?: { code: number; message: string };
    };
    expect(crashPayload.error?.code).toBe(-32603);
    expect(crashPayload.error?.message).toBe('MCP server process failed');

    await waitFor(
      () => {
        const srv = app.controller.snapshot().servers.find((s) => s.name === 'crash-modern');
        expect(srv?.error !== null).toBe(true);
      },
      { timeout: 5_000 },
    );
    app.pushSnapshot();

    // Error surfaced on Overview (operational error alert + inline liveError on row)
    await waitFor(() => {
      const alertText = view.queryByRole('alert')?.textContent ?? '';
      expect(alertText).toContain('BackendFailure');
    });

    // Error entry visible in LogsView (and child stderr is safely suppressed by default)
    fireEvent.click(view.getByRole('button', { name: 'Logs' }));
    await waitFor(
      () => {
        const logText = view.container.querySelector('.log-entries')?.textContent ?? '';
        expect(logText).toContain('crash-modern');
        expect(logText).toContain('Child stdout closed');
      },
      { timeout: 5_000 },
    );

    // Next modern request respawns cleanly and returns 200
    const respawnRes = await postModernJsonRpc(modernUrl, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'act', arguments: { text: 'recovered-modern' }, _meta: modernMeta() },
    });
    expect(respawnRes.status).toBe(200);
    const respawnPayload = (await parseJsonRpcResponse(respawnRes)) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(respawnPayload.result.content[0]?.text ?? '{}')).toEqual({
      ok: true,
      text: 'recovered-modern',
    });

    // 2. Legacy session crash mid-request -> in-flight -32603, old mcp-session-id -> 404, new initialize recovers
    const legacyUrl = `http://127.0.0.1:${port}/mcp/crash-legacy`;
    const authHeaders = { authorization: `Bearer ${token}` };
    const initRes = await postJsonRpc(legacyUrl, authHeaders, {
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'e2e-legacy', version: '1.0.0' },
      },
    });
    expect(initRes.status).toBe(200);
    const oldSessionId = initRes.headers.get('mcp-session-id') ?? '';
    expect(oldSessionId.length).toBeGreaterThan(0);
    await parseJsonRpcResponse(initRes);

    const oldSessionHeaders = {
      ...authHeaders,
      'mcp-session-id': oldSessionId,
      'mcp-protocol-version': '2025-11-25',
    };
    const notifRes = await postJsonRpc(legacyUrl, oldSessionHeaders, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notifRes.status).toBe(202);
    await notifRes.text();

    const legacyCrashRes = await postJsonRpc(legacyUrl, oldSessionHeaders, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'act', arguments: { crash: true } },
    });
    const legacyCrashPayload = (await parseJsonRpcResponse(legacyCrashRes)) as {
      error?: { code: number; message: string };
    };
    expect(legacyCrashPayload.error?.code).toBe(-32603);

    // Old session ID is invalidated -> 404
    await waitFor(
      async () => {
        const staleSessionRes = await postJsonRpc(legacyUrl, oldSessionHeaders, {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/list',
        });
        await staleSessionRes.text();
        expect(staleSessionRes.status).toBe(404);
      },
      { timeout: 5_000 },
    );

    // New initialize establishes fresh session and succeeds
    const reInitRes = await postJsonRpc(legacyUrl, authHeaders, {
      jsonrpc: '2.0',
      id: 13,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'e2e-legacy', version: '1.0.0' },
      },
    });
    expect(reInitRes.status).toBe(200);
    const newSessionId = reInitRes.headers.get('mcp-session-id') ?? '';
    expect(newSessionId).not.toBe(oldSessionId);
    await parseJsonRpcResponse(reInitRes);

    const newSessionHeaders = {
      ...authHeaders,
      'mcp-session-id': newSessionId,
      'mcp-protocol-version': '2025-11-25',
    };
    const reNotifRes = await postJsonRpc(legacyUrl, newSessionHeaders, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(reNotifRes.status).toBe(202);
    await reNotifRes.text();

    const recoveredLegacyRes = await postJsonRpc(legacyUrl, newSessionHeaders, {
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'act', arguments: { text: 'recovered-legacy' } },
    });
    expect(recoveredLegacyRes.status).toBe(200);
    const recoveredLegacyPayload = (await parseJsonRpcResponse(recoveredLegacyRes)) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(recoveredLegacyPayload.result.content[0]?.text ?? '{}')).toEqual({
      ok: true,
      text: 'recovered-legacy',
    });

    // 3. Non-existent command (ENOENT) -> Test connection & live request fail with sanitized diagnostics
    fireEvent.click(view.getByRole('button', { name: 'Overview' }));
    await view.findByText('broken-enoent');

    fireEvent.click(view.getByRole('button', { name: 'Test connection for broken-enoent' }));
    await waitFor(
      () => {
        const statuses = view.container.querySelectorAll('[role="status"]');
        const texts = Array.from(statuses).map((el) => el.textContent ?? '');
        const match = texts.find(
          (text) => /failed|could not|error|process/i.test(text) && !text.includes(token),
        );
        expect(Boolean(match)).toBe(true);
      },
      { timeout: 10_000 },
    );

    const enoentRes = await postModernJsonRpc(`http://127.0.0.1:${port}/mcp/broken-enoent`, token, {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    });
    const enoentPayload = (await parseJsonRpcResponse(enoentRes)) as {
      error?: { code: number; message: string };
    };
    expect(enoentPayload.error?.code).toBe(-32603);
    expect(enoentPayload.error?.message).toBe('MCP server process failed');
    expect(JSON.stringify(enoentPayload)).not.toContain(token);
  }, 25_000);
});

describe('Full-stack E2E: Legacy SSE, modern protocol & HTTP security guards', () => {
  test('enforces legacy SSE + DELETE + session errors, modern-only 405/400 restrictions, and all HTTP security guards', async () => {
    const port = await reserveLoopbackPort();
    const token = 's'.repeat(64);
    const initialConfigText = JSON.stringify(
      {
        gateway: {
          host: '127.0.0.1',
          port,
          token,
          autoStart: true,
          launchAtLogin: false,
        },
        mcpServers: {
          'legacy-srv': {
            command: process.execPath,
            args: ['-e', CRASHING_AND_NOTIFYING_STDIO_SCRIPT],
            legacyProtocol: true,
          },
          'modern-only': {
            command: process.execPath,
            args: ['-e', CRASHING_AND_NOTIFYING_STDIO_SCRIPT],
          },
        },
      },
      null,
      2,
    );

    const app = await bootFullStackApp({ initialConfigText });
    await app.view.findByRole('button', { name: 'Stop gateway' });

    const legacyUrl = `http://127.0.0.1:${port}/mcp/legacy-srv`;
    const modernUrl = `http://127.0.0.1:${port}/mcp/modern-only`;
    const authHeaders = { authorization: `Bearer ${token}` };

    // --- Part A: Legacy missing / unknown mcp-session-id (400 / 404) ---
    const missingSessionRes = await postJsonRpc(legacyUrl, authHeaders, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    expect(missingSessionRes.status).toBe(400);
    await missingSessionRes.text();

    const unknownSessionRes = await postJsonRpc(
      legacyUrl,
      { ...authHeaders, 'mcp-session-id': 'does-not-exist-session' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      },
    );
    expect(unknownSessionRes.status).toBe(404);
    await unknownSessionRes.text();

    // --- Part B: Legacy GET SSE notification stream + DELETE teardown ---
    const initRes = await postJsonRpc(legacyUrl, authHeaders, {
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'e2e-sse-client', version: '1.0.0' },
      },
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get('mcp-session-id') ?? '';
    expect(sessionId.length).toBeGreaterThan(0);
    await parseJsonRpcResponse(initRes);

    const sessionHeaders = {
      ...authHeaders,
      'mcp-session-id': sessionId,
      'mcp-protocol-version': '2025-11-25',
    };
    const notifRes = await postJsonRpc(legacyUrl, sessionHeaders, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notifRes.status).toBe(202);
    await notifRes.text();

    // Open GET SSE stream and verify it receives unsolicited notification emitted after tools/call
    const sseResult = await new Promise<{ status: number; contentType: string; chunk: string }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'GET',
            path: '/mcp/legacy-srv',
            headers: {
              ...sessionHeaders,
              accept: 'text/event-stream',
            },
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const contentType = String(res.headers['content-type'] ?? '');
            let buffer = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              buffer += chunk;
              if (buffer.includes('hello-sse-notification')) {
                req.destroy();
                resolve({ status, contentType, chunk: buffer });
              }
            });
            // Once SSE headers arrive, trigger an unsolicited notification after the POST completes
            void postJsonRpc(legacyUrl, sessionHeaders, {
              jsonrpc: '2.0',
              id: 4,
              method: 'tools/call',
              params: { name: 'act', arguments: { notify: true, text: 'sse-ping' } },
            })
              .then((r) => r.text())
              .catch(reject);
          },
        );
        req.setTimeout(5_000, () => {
          req.destroy(new Error('SSE notification timed out'));
        });
        req.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
        });
        req.end();
      },
    );
    expect(sseResult.status).toBe(200);
    expect(sseResult.contentType).toContain('text/event-stream');
    expect(sseResult.chunk).toContain('hello-sse-notification');

    // DELETE tears down the legacy session -> subsequent POST returns 404
    const deleteRes = await fetch(legacyUrl, {
      method: 'DELETE',
      headers: sessionHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    expect(deleteRes.status).toBeGreaterThanOrEqual(200);
    expect(deleteRes.status).toBeLessThan(300);
    await deleteRes.text();

    const afterDeleteRes = await postJsonRpc(legacyUrl, sessionHeaders, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/list',
    });
    expect(afterDeleteRes.status).toBe(404);
    await afterDeleteRes.text();

    // --- Part C: Modern-only server rejects GET/DELETE (405 + Allow: POST) & legacy initialize (400) ---
    const modernGet = await fetch(modernUrl, {
      method: 'GET',
      headers: { ...authHeaders, accept: 'text/event-stream' },
      signal: AbortSignal.timeout(5_000),
    });
    expect(modernGet.status).toBe(405);
    expect(modernGet.headers.get('allow')).toBe('POST');
    await modernGet.text();

    const modernDelete = await fetch(modernUrl, {
      method: 'DELETE',
      headers: authHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    expect(modernDelete.status).toBe(405);
    expect(modernDelete.headers.get('allow')).toBe('POST');
    await modernDelete.text();

    const legacyInitOnModern = await postJsonRpc(modernUrl, authHeaders, {
      jsonrpc: '2.0',
      id: 6,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'legacy-client', version: '1.0.0' },
      },
    });
    expect(legacyInitOnModern.status).toBe(400);
    const legacyRejectBody = (await legacyInitOnModern.json()) as {
      error?: { code: number; message: string };
    };
    expect(legacyRejectBody.error?.code).toBe(-32600);
    expect(legacyRejectBody.error?.message).toContain(MODERN_VERSION);

    // --- Part D: HTTP security guards (401, 403, 415, 413, 400) ---
    const validModernBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    });
    const baseModernHeaders = {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': 'tools/list',
    };

    // 401 missing Bearer
    const noAuth = await rawHttp(port, {
      method: 'POST',
      path: '/mcp/modern-only',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: validModernBody,
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers['www-authenticate']).toBe('Bearer');

    // 401 wrong Bearer
    const badAuth = await rawHttp(port, {
      method: 'POST',
      path: '/mcp/modern-only',
      headers: { ...baseModernHeaders, authorization: `Bearer ${'x'.repeat(64)}` },
      body: validModernBody,
    });
    expect(badAuth.status).toBe(401);
    expect(badAuth.headers['www-authenticate']).toBe('Bearer');

    // 403 bad Host
    const badHost = await rawHttp(port, {
      method: 'POST',
      path: '/mcp/modern-only',
      headers: { ...baseModernHeaders, host: `evil.example:${port}` },
      body: validModernBody,
    });
    expect(badHost.status).toBe(403);

    // 403 cross-origin Origin
    const badOrigin = await rawHttp(port, {
      method: 'POST',
      path: '/mcp/modern-only',
      headers: { ...baseModernHeaders, origin: 'https://evil.example' },
      body: validModernBody,
    });
    expect(badOrigin.status).toBe(403);

    // 415 bad Content-Type
    const badContentType = await rawHttp(port, {
      method: 'POST',
      path: '/mcp/modern-only',
      headers: { ...baseModernHeaders, 'content-type': 'text/plain' },
      body: validModernBody,
    });
    expect(badContentType.status).toBe(415);

    // 415 Content-Encoding: gzip
    const badEncoding = await rawHttp(port, {
      method: 'POST',
      path: '/mcp/modern-only',
      headers: { ...baseModernHeaders, 'content-encoding': 'gzip' },
      body: validModernBody,
    });
    expect(badEncoding.status).toBe(415);

    // 413 oversized Content-Length
    const oversized = await rawHttp(port, {
      method: 'POST',
      path: '/mcp/modern-only',
      headers: { ...baseModernHeaders, 'content-length': '5000000' },
      waitForEarlyResponse: true,
    });
    expect(oversized.status).toBe(413);

    // 400 malformed JSON body
    const malformedJson = await rawHttp(port, {
      method: 'POST',
      path: '/mcp/modern-only',
      headers: baseModernHeaders,
      body: '{not-valid-json',
    });
    expect(malformedJson.status).toBe(400);

    // Sanity check: valid modern request still passes cleanly
    const sanity = await postModernJsonRpc(modernUrl, token, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    });
    expect(sanity.status).toBe(200);
    await sanity.text();

    expect(join(app.dataDirectory, 'mcp.json')).toBe(app.configPath);
  }, 25_000);
});
