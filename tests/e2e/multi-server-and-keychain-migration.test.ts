import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';

import { MODERN_VERSION } from '@mcp-gateway/core/adapter';
import { fireEvent, waitFor } from '../helpers/dom';
import { bootFullStackApp, reserveLoopbackPort, STDIO_MCP_SERVER_SCRIPT } from '../helpers/e2e';
import { modernMeta, parseSseMessages } from '../helpers/http-mount';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

const postModernJsonRpc = (
  url: string,
  headers: Record<string, string>,
  body: { jsonrpc: '2.0'; id: number | string; method: string; params?: Record<string, unknown> },
) => {
  const toolName = typeof body.params?.name === 'string' ? body.params.name : undefined;
  return fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': body.method,
      ...(toolName ? { 'mcp-name': toolName } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
};

describe('Full-stack E2E: multi-server isolation, Keychain migration, and Logs verification', () => {
  test('E2E-05: multi-server coexistence, per-server token isolation, live Keychain migration, and Logs verification', async () => {
    const port = await reserveLoopbackPort();
    const globalToken = 'a'.repeat(64);
    const serverToken = 'b'.repeat(64);

    const initialConfigText = JSON.stringify(
      {
        gateway: {
          host: '127.0.0.1',
          port,
          token: globalToken,
          autoStart: false,
          keepAwake: true,
          launchAtLogin: false,
        },
        mcpServers: {
          'alpha-stdio': {
            command: process.execPath,
            args: ['-e', STDIO_MCP_SERVER_SCRIPT],
            env: { E2E_MODE: 'alpha' },
          },
          'beta-stdio': {
            command: process.execPath,
            args: ['-e', STDIO_MCP_SERVER_SCRIPT],
            env: { E2E_MODE: 'beta' },
            token: serverToken,
          },
        },
      },
      null,
      2,
    );

    const app = await bootFullStackApp({
      initialConfigText,
      withKeyStore: true,
      existingInstall: true,
    });
    const { view } = app;

    await view.findByText('alpha-stdio');
    await view.findByText('beta-stdio');
    await view.findByText('You have keys stored in the configuration file.');

    fireEvent.click(view.getByRole('button', { name: 'Start gateway' }));
    await view.findByRole('button', { name: 'Stop gateway' });
    expect(view.getAllByText('Gateway running').length).toBeGreaterThan(0);
    expect(app.sleepAssertions.active).toBe(1);

    const alphaUrl = `http://127.0.0.1:${port}/mcp/alpha-stdio`;
    const betaUrl = `http://127.0.0.1:${port}/mcp/beta-stdio`;

    // Verify Plan 001 exclusive auth isolation before migration
    const alphaWithGlobal = await postModernJsonRpc(
      alphaUrl,
      { Authorization: `Bearer ${globalToken}` },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: modernMeta() } },
    );
    expect(alphaWithGlobal.status).toBe(200);
    await alphaWithGlobal.text();

    const alphaWithServer = await postModernJsonRpc(
      alphaUrl,
      { Authorization: `Bearer ${serverToken}` },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: modernMeta() } },
    );
    expect(alphaWithServer.status).toBe(401);
    await alphaWithServer.text();

    const betaWithServer = await postModernJsonRpc(
      betaUrl,
      { Authorization: `Bearer ${serverToken}` },
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: modernMeta() } },
    );
    expect(betaWithServer.status).toBe(200);
    await betaWithServer.text();

    const betaWithGlobal = await postModernJsonRpc(
      betaUrl,
      { Authorization: `Bearer ${globalToken}` },
      { jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: modernMeta() } },
    );
    expect(betaWithGlobal.status).toBe(401);
    await betaWithGlobal.text();

    // Run live KeyMigration dialog flow while gateway is running
    fireEvent.click(view.getByRole('button', { name: 'Review keys' }));
    fireEvent.click(await view.findByRole('button', { name: 'Continue' }));
    fireEvent.click(await view.findByRole('button', { name: 'Move 2 keys to Keychain' }));
    await view.findByText('Keys moved to Keychain.');
    fireEvent.click(view.getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(view.queryByRole('button', { name: 'Done' }) === null).toBe(true);
    });

    // Verify plaintext secrets are removed from disk and stored in KeyStore by UUID tokenRef
    const migratedRaw = await readFile(app.configPath, 'utf8');
    expect(migratedRaw).not.toContain(globalToken);
    expect(migratedRaw).not.toContain(serverToken);

    const migratedConfig = JSON.parse(migratedRaw) as {
      gateway: { token?: string; tokenRef?: string };
      mcpServers: {
        'beta-stdio': { token?: string; tokenRef?: string };
      };
    };
    expect(migratedConfig.gateway.token).toBeUndefined();
    expect(migratedConfig.gateway.tokenRef).toMatch(UUID_PATTERN);
    expect(migratedConfig.mcpServers['beta-stdio'].token).toBeUndefined();
    expect(migratedConfig.mcpServers['beta-stdio'].tokenRef).toMatch(UUID_PATTERN);

    const gatewayRef = migratedConfig.gateway.tokenRef ?? '';
    const betaRef = migratedConfig.mcpServers['beta-stdio'].tokenRef ?? '';
    expect(app.keyStore?.entries.get(gatewayRef)).toBe(globalToken);
    expect(app.keyStore?.entries.get(betaRef)).toBe(serverToken);

    // Verify both live endpoints still answer with their respective bearer tokens after migration
    const postMigrateAlpha = await postModernJsonRpc(
      alphaUrl,
      { Authorization: `Bearer ${globalToken}` },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'echo_stdio',
          arguments: { text: 'after-keychain-alpha' },
          _meta: modernMeta(),
        },
      },
    );
    expect(postMigrateAlpha.status).toBe(200);
    const postMigrateAlphaPayload = (await parseJsonRpcResponse(postMigrateAlpha)) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(JSON.parse(postMigrateAlphaPayload.result.content[0]?.text ?? '{}')).toMatchObject({
      text: 'after-keychain-alpha',
      env: 'alpha',
    });

    const postMigrateBeta = await postModernJsonRpc(
      betaUrl,
      { Authorization: `Bearer ${serverToken}` },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'echo_stdio',
          arguments: { text: 'after-keychain-beta' },
          _meta: modernMeta(),
        },
      },
    );
    expect(postMigrateBeta.status).toBe(200);
    const postMigrateBetaPayload = (await parseJsonRpcResponse(postMigrateBeta)) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(JSON.parse(postMigrateBetaPayload.result.content[0]?.text ?? '{}')).toMatchObject({
      text: 'after-keychain-beta',
      env: 'beta',
    });

    // Switch to Logs view and verify controller.readLogs entries render (no gateway toggle on Logs)
    fireEvent.click(view.getByRole('button', { name: 'Logs' }));
    await view.findByText('Configuration loaded.');
    expect(view.queryByRole('button', { name: 'Stop gateway' })).toBeNull();

    // Return to Overview, stop gateway, and verify sleep assertion release and TCP teardown
    fireEvent.click(view.getByRole('button', { name: 'Overview' }));
    await view.findByRole('button', { name: 'Stop gateway' });
    fireEvent.click(view.getByRole('button', { name: 'Stop gateway' }));
    await view.findByRole('button', { name: 'Start gateway' });
    expect(app.sleepAssertions.active).toBe(0);
    await expect(
      postModernJsonRpc(
        alphaUrl,
        { Authorization: `Bearer ${globalToken}` },
        { jsonrpc: '2.0', id: 7, method: 'tools/list', params: { _meta: modernMeta() } },
      ),
    ).rejects.toThrow();
  }, 20_000);
});
