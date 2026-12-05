import { describe, expect, test } from 'bun:test';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { EditorView } from '@codemirror/view';

import { MODERN_VERSION } from '@mcp-gateway/core/adapter';
import type { LoginManager } from '@mcp-gateway/main/service';
import type { LoginStatus } from '@mcp-gateway/shared/types';
import { fireEvent, flushDom, waitFor, within } from '../helpers/dom';
import { bootFullStackApp, reserveLoopbackPort, STDIO_MCP_SERVER_SCRIPT } from '../helpers/e2e';
import { modernMeta, parseSseMessages } from '../helpers/http-mount';
import { setInputValue } from '../helpers/mainview';

const postModernJsonRpc = (
  url: string,
  token: string,
  body: { jsonrpc: '2.0'; id: number | string; method: string; params?: Record<string, unknown> },
) => {
  const toolName = typeof body.params?.name === 'string' ? body.params.name : undefined;
  return fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': body.method,
      ...(toolName ? { 'mcp-name': toolName } : {}),
    },
    body: JSON.stringify(body),
  });
};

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

const getRawCodeMirror = (container: HTMLElement): EditorView => {
  const cmEditor = container.querySelector<HTMLElement>('.raw-code-editor .cm-editor');
  if (!cmEditor) throw new Error('Expected CodeMirror editor inside .raw-code-editor');
  const cmView = EditorView.findFromDOM(cmEditor);
  if (!cmView) throw new Error('Expected EditorView.findFromDOM to resolve');
  return cmView;
};

const replaceCodeMirrorText = (container: HTMLElement, text: string) => {
  const cm = getRawCodeMirror(container);
  cm.dispatch({
    changes: { from: 0, to: cm.state.doc.length, insert: text },
  });
};

describe('Full-stack E2E: Raw Config & external live reload', () => {
  test('preserves dirty Config draft, amber dot, and Overview dirty lock across Config -> Overview -> Logs -> Config before Save persists to disk', async () => {
    const port = await reserveLoopbackPort();
    const token = 'd'.repeat(64);
    const baseConfig = {
      gateway: {
        host: '127.0.0.1',
        port,
        token,
        autoStart: false,
        launchAtLogin: false,
      },
      mcpServers: {
        'alpha-stdio': {
          command: process.execPath,
          args: ['-e', STDIO_MCP_SERVER_SCRIPT, '--', '--alpha'],
        },
      },
    };

    const app = await bootFullStackApp({
      initialConfigText: JSON.stringify(baseConfig, null, 2),
    });
    const { view } = app;
    await view.findByText('alpha-stdio');

    const nav = view.getByRole('navigation', { name: 'Main navigation' });
    expect(nav.querySelector('.bg-mac-orange')).toBeNull();

    // Edit JSON in Config -> amber dirty dot appears on Config nav button.
    fireEvent.click(within(nav).getByRole('button', { name: 'Config' }));
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });

    const editedDraft = JSON.stringify(
      {
        ...baseConfig,
        mcpServers: {
          ...baseConfig.mcpServers,
          'draft-stdio': {
            command: process.execPath,
            args: ['-e', STDIO_MCP_SERVER_SCRIPT, '--', '--draft'],
          },
        },
      },
      null,
      2,
    );
    replaceCodeMirrorText(view.container, editedDraft);
    await waitFor(() => {
      expect(nav.querySelector('.bg-mac-orange') !== null).toBe(true);
    });

    // Switch to Overview -> amber dot stays visible and Start gateway / server toggle reflect dirty lock.
    fireEvent.click(within(nav).getByRole('button', { name: 'Overview' }));
    await view.findByRole('heading', { level: 1, name: 'MCP server connections' });
    expect(nav.querySelector('.bg-mac-orange') !== null).toBe(true);

    const startBtn = view.getByRole('button', { name: 'Start gateway' }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
    expect(startBtn.parentElement?.getAttribute('title')).toBe(
      'Save or discard the unsaved changes first.',
    );
    const serverActions = view.getAllByRole('button', { name: 'Start' }) as HTMLButtonElement[];
    expect(serverActions).toHaveLength(2);
    for (const action of serverActions) {
      expect(action.disabled).toBe(true);
      expect(action.title).toBe('Save or discard the unsaved changes first.');
    }

    // Switch to Logs, then back to Config -> CodeMirror remounts with the unsaved draft, re-validates, and Save persists to disk.
    fireEvent.click(within(nav).getByRole('button', { name: 'Logs' }));
    await view.findByRole('heading', { level: 1, name: 'Diagnostic logs' });

    fireEvent.click(within(nav).getByRole('button', { name: /Config/ }));
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });
    expect(getRawCodeMirror(view.container).state.sliceDoc()).toBe(editedDraft);

    await waitFor(
      () => {
        const feedback = view.container.querySelector('#raw-config-editor-feedback');
        expect(feedback?.textContent).toBe('Configuration fields checked.');
        const saveBtn = view.getByRole('button', { name: 'Save mcp.json' }) as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(false);
      },
      { timeout: 5_000 },
    );

    fireEvent.click(view.getByRole('button', { name: 'Save mcp.json' }));
    await waitFor(
      () => {
        expect(nav.querySelector('.bg-mac-orange') === null).toBe(true);
      },
      { timeout: 5_000 },
    );
    expect(await readFile(app.configPath, 'utf8')).toBe(editedDraft);
  }, 20_000);

  test('edits JSON in CodeMirror, validates, formats, saves live reconciliation, confirms dirty discard & Cmd+R reload, handles stale revision, and repairs corrupt external disk edits', async () => {
    const port = await reserveLoopbackPort();
    const token = 'r'.repeat(64);
    const baseConfig = {
      gateway: {
        host: '127.0.0.1',
        port,
        token,
        autoStart: false,
        launchAtLogin: false,
      },
      mcpServers: {
        'alpha-stdio': {
          command: process.execPath,
          args: ['-e', STDIO_MCP_SERVER_SCRIPT, '--', '--alpha'],
        },
      },
    };

    const app = await bootFullStackApp({
      initialConfigText: JSON.stringify(baseConfig, null, 2),
    });
    const { view } = app;
    await view.findByText('alpha-stdio');

    // Start gateway so reconciliation and live reload can be verified over TCP
    fireEvent.click(view.getByRole('button', { name: 'Start gateway' }));
    await view.findByRole('button', { name: 'Stop gateway' });

    // Open the Config tab with the authoritative configuration editor
    fireEvent.click(view.getByRole('button', { name: 'Config' }));
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });

    // 1. Live validateConfig error feedback on invalid config JSON
    const invalidConfig = JSON.stringify(
      {
        ...baseConfig,
        gateway: { ...baseConfig.gateway, port: 99999 },
      },
      null,
      2,
    );
    replaceCodeMirrorText(view.container, invalidConfig);
    await waitFor(
      () => {
        const feedback = view.container.querySelector('#raw-config-editor-feedback');
        expect(feedback?.textContent ?? '').toMatch(/port|65535|invalid/i);
        const saveBtn = view.getByRole('button', { name: 'Save mcp.json' }) as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(true);
      },
      { timeout: 5_000 },
    );

    // 2. Minified valid JSON adding beta-stdio -> Format -> live validate passes -> Save reconciles live gateway
    const minifiedWithBeta = JSON.stringify({
      ...baseConfig,
      mcpServers: {
        ...baseConfig.mcpServers,
        'beta-stdio': {
          command: process.execPath,
          args: ['-e', STDIO_MCP_SERVER_SCRIPT, '--', '--beta'],
          env: { E2E_MODE: 'raw-formatted' },
        },
      },
    });
    replaceCodeMirrorText(view.container, minifiedWithBeta);
    await flushDom();

    fireEvent.click(view.getByRole('button', { name: 'Format' }));
    await waitFor(
      () => {
        const formattedDoc = getRawCodeMirror(view.container).state.sliceDoc();
        expect(formattedDoc).toContain('\n  "mcpServers"');
        const feedback = view.container.querySelector('#raw-config-editor-feedback');
        expect(feedback?.textContent).toBe('Configuration fields checked.');
        const saveBtn = view.getByRole('button', { name: 'Save mcp.json' }) as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(false);
      },
      { timeout: 5_000 },
    );

    fireEvent.click(view.getByRole('button', { name: 'Save mcp.json' }));
    await waitFor(
      () => {
        const beta = app.controller.snapshot().servers.find((s) => s.name === 'beta-stdio');
        expect(beta?.status).toBe('mounted');
      },
      { timeout: 5_000 },
    );

    const betaRes = await postModernJsonRpc(`http://127.0.0.1:${port}/mcp/beta-stdio`, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'echo_stdio', arguments: { text: 'from-raw-save' }, _meta: modernMeta() },
    });
    expect(betaRes.status).toBe(200);
    const betaPayload = (await parseJsonRpcResponse(betaRes)) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(betaPayload.result.content[0]?.text ?? '{}')).toEqual({
      text: 'from-raw-save',
      env: 'raw-formatted',
      argv: ['--beta'],
    });

    // 3. Dirty discard confirmation: false preserves dirty draft, true resets to saved text
    const savedBeforeDirty = getRawCodeMirror(view.container).state.sliceDoc();
    replaceCodeMirrorText(view.container, `${savedBeforeDirty}\n`);
    await waitFor(() => {
      const resetBtn = view.getByRole('button', { name: 'Reset' }) as HTMLButtonElement;
      expect(resetBtn.disabled).toBe(false);
    });

    app.setConfirmDiscard(false);
    fireEvent.click(view.getByRole('button', { name: 'Reset' }));
    await flushDom();
    expect(getRawCodeMirror(view.container).state.sliceDoc()).toBe(`${savedBeforeDirty}\n`);

    app.setConfirmDiscard(true);
    fireEvent.click(view.getByRole('button', { name: 'Reset' }));
    await waitFor(() => {
      expect(getRawCodeMirror(view.container).state.sliceDoc()).toBe(savedBeforeDirty);
    });

    // 4. Cmd+R (gateway:reload) honors confirmDiscard false vs true
    replaceCodeMirrorText(view.container, `${savedBeforeDirty}\n `);
    await waitFor(() => {
      const resetBtn = view.getByRole('button', { name: 'Reset' }) as HTMLButtonElement;
      expect(resetBtn.disabled).toBe(false);
    });
    app.setConfirmDiscard(false);
    app.emitMenuCommand('gateway:reload');
    await flushDom();
    expect(getRawCodeMirror(view.container).state.sliceDoc()).toBe(`${savedBeforeDirty}\n `);

    app.setConfirmDiscard(true);
    app.emitMenuCommand('gateway:reload');
    await waitFor(() => {
      expect(getRawCodeMirror(view.container).state.sliceDoc()).toBe(savedBeforeDirty);
    });

    // 5. Stale revision handling: dirty draft + external disk write -> stale blocker bar -> Save shows error directly on Config -> Dismiss -> Reset clears dirty dot
    const staleDraft = JSON.stringify(
      {
        ...baseConfig,
        gateway: { ...baseConfig.gateway, port },
        mcpServers: {
          ...baseConfig.mcpServers,
          'draft-unsaved': {
            command: process.execPath,
            args: ['-e', STDIO_MCP_SERVER_SCRIPT, '--', '--stale-draft'],
          },
        },
      },
      null,
      2,
    );
    replaceCodeMirrorText(view.container, staleDraft);
    await waitFor(
      () => {
        expect(view.container.querySelector('#raw-config-editor-feedback')?.textContent).toBe(
          'Configuration fields checked.',
        );
        const saveBtn = view.getByRole('button', { name: 'Save mcp.json' }) as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(false);
      },
      { timeout: 5_000 },
    );
    expect(view.container.querySelector('nav .bg-mac-orange')).not.toBeNull();

    const revBeforeExternal = app.controller.snapshot().revision;
    const externalConfig = {
      ...baseConfig,
      mcpServers: {
        ...baseConfig.mcpServers,
        'gamma-external': {
          command: process.execPath,
          args: ['-e', STDIO_MCP_SERVER_SCRIPT, '--', '--gamma'],
        },
      },
    };
    await writeFile(app.configPath, JSON.stringify(externalConfig, null, 2), { mode: 0o600 });
    await chmod(app.configPath, 0o600);
    await waitFor(
      () => {
        expect(app.controller.snapshot().revision).not.toBe(revBeforeExternal);
      },
      { timeout: 5_000 },
    );
    app.pushSnapshot();

    // Stale blocker bar appears referencing the Config tab.
    await waitFor(() => {
      const alert = view.queryByRole('alert');
      expect(alert?.textContent ?? '').toContain('changed outside this window');
      expect(alert?.textContent ?? '').toContain('Config tab');
    });

    // Attempting Save renders error alert directly inside section.raw-panel and can be dismissed.
    const rawPanel = view.container.querySelector<HTMLElement>('section.raw-panel');
    if (!rawPanel) throw new Error('Expected section.raw-panel');
    fireEvent.click(view.getByRole('button', { name: 'Save mcp.json' }));
    await waitFor(() => {
      const configErrorAlert = within(rawPanel).getByRole('alert');
      expect(configErrorAlert.textContent ?? '').toContain('Your draft is preserved');
    });

    fireEvent.click(
      within(within(rawPanel).getByRole('alert')).getByRole('button', { name: 'Dismiss error' }),
    );
    await waitFor(() => {
      expect(within(rawPanel).queryByRole('alert') === null).toBe(true);
    });

    // Clicking Reset in the stale banner reloads external config and clears the dirty dot.
    const staleAlert = view.getByRole('alert');
    const reloadButton = staleAlert.querySelector('button');
    if (!reloadButton) throw new Error('Expected reload button in stale banner');
    fireEvent.click(reloadButton);
    await waitFor(() => {
      expect(view.queryByRole('alert') === null).toBe(true);
      expect(view.container.querySelector('nav .bg-mac-orange') === null).toBe(true);
      expect(getRawCodeMirror(view.container).state.sliceDoc()).toContain('gamma-external');
    });

    // External live reload mounted gamma-external on the running gateway
    const gammaRes = await postModernJsonRpc(`http://127.0.0.1:${port}/mcp/gamma-external`, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    });
    expect(gammaRes.status).toBe(200);
    await gammaRes.text();

    // 6. Corrupt external disk edit -> configError blocker bar -> repair in Raw Config -> recover
    fireEvent.click(view.getByRole('button', { name: 'Overview' }));
    await view.findByText('gamma-external');

    await writeFile(app.configPath, '{ "gateway": broken json', { mode: 0o600 });
    await chmod(app.configPath, 0o600);
    await waitFor(
      () => {
        expect(app.controller.snapshot().configError !== null).toBe(true);
      },
      { timeout: 5_000 },
    );
    app.pushSnapshot();

    await waitFor(() => {
      const alert = view.queryByRole('alert');
      expect(alert?.textContent ?? '').toContain('Config tab');
      expect(alert?.querySelector('button')?.textContent).toBe('Authoritative configuration');
    });

    // Click blocker bar button to jump straight to Config with CodeMirror already mounted
    const openRawBtn = view.getByRole('alert').querySelector('button');
    if (!openRawBtn) throw new Error('Expected Authoritative configuration button in blocker bar');
    fireEvent.click(openRawBtn);
    await waitFor(() => {
      expect(view.container.querySelector('main[data-tab="config"]') !== null).toBe(true);
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });

    const repairedConfig = JSON.stringify(
      {
        ...baseConfig,
        mcpServers: {
          'repaired-stdio': {
            command: process.execPath,
            args: ['-e', STDIO_MCP_SERVER_SCRIPT, '--', '--repaired'],
          },
        },
      },
      null,
      2,
    );
    replaceCodeMirrorText(view.container, repairedConfig);
    await waitFor(
      () => {
        const saveBtn = view.getByRole('button', { name: 'Save mcp.json' }) as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(false);
      },
      { timeout: 5_000 },
    );

    fireEvent.click(view.getByRole('button', { name: 'Save mcp.json' }));
    await waitFor(
      () => {
        expect(app.controller.snapshot().configError === null).toBe(true);
        expect(view.queryByRole('alert') === null).toBe(true);
      },
      { timeout: 5_000 },
    );

    // Corrupt config stopped the gateway; switch to Overview to start it again after repair and confirm live recovery
    expect(view.queryByRole('button', { name: 'Start gateway' })).toBeNull();
    if (!app.controller.snapshot().running) {
      fireEvent.click(view.getByRole('button', { name: 'Overview' }));
      await view.findByRole('button', { name: 'Start gateway' });
      fireEvent.click(view.getByRole('button', { name: 'Start gateway' }));
      await view.findByRole('button', { name: 'Stop gateway' });
    }
    await waitFor(
      () => {
        const repaired = app.controller.snapshot().servers.find((s) => s.name === 'repaired-stdio');
        expect(repaired?.status).toBe('mounted');
      },
      { timeout: 5_000 },
    );

    // Gateway recovered and serves the repaired server
    const repairedRes = await postModernJsonRpc(
      `http://127.0.0.1:${port}/mcp/repaired-stdio`,
      token,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'echo_stdio', arguments: { text: 'back-online' }, _meta: modernMeta() },
      },
    );
    expect(repairedRes.status).toBe(200);
    const repairedPayload = (await parseJsonRpcResponse(repairedRes)) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(repairedPayload.result.content[0]?.text ?? '{}')).toMatchObject({
      text: 'back-online',
      argv: ['--repaired'],
    });
  }, 25_000);
});

describe('Full-stack E2E: Settings & preferences lifecycle', () => {
  test('boots running with autoStart: true, rebinds port live, rotates global token live, handles launchAtLogin retry, and persists language (de_DE) & appearance (dark)', async () => {
    const initialPort = await reserveLoopbackPort();
    const nextPort = await reserveLoopbackPort();
    const initialToken = 't'.repeat(64);

    let failFirstLoginAttempt = true;
    let loginState: LoginStatus = { enabled: false, supported: true, error: null };
    const loginCalls: boolean[] = [];
    const customLogin: LoginManager = {
      status: () => ({ ...loginState }),
      setEnabled: (enabled) => {
        loginCalls.push(enabled);
        if (enabled && failFirstLoginAttempt) {
          failFirstLoginAttempt = false;
          loginState = {
            enabled: false,
            supported: true,
            error: 'Requires approval in System Settings',
          };
          return { ...loginState };
        }
        loginState = { enabled, supported: true, error: null };
        return { ...loginState };
      },
    };

    const initialConfigText = JSON.stringify(
      {
        gateway: {
          host: '127.0.0.1',
          port: initialPort,
          token: initialToken,
          autoStart: true,
          launchAtLogin: false,
        },
        mcpServers: {
          'settings-stdio': {
            command: process.execPath,
            args: ['-e', STDIO_MCP_SERVER_SCRIPT, '--', '--settings'],
          },
        },
      },
      null,
      2,
    );

    const app = await bootFullStackApp({ initialConfigText, login: customLogin });
    const { view } = app;

    // 1. autoStart: true -> gateway is already running on launch and serves MCP traffic immediately
    await view.findByRole('button', { name: 'Stop gateway' });
    expect(view.getAllByText('Gateway running').length).toBeGreaterThan(0);

    const initialRes = await postModernJsonRpc(
      `http://127.0.0.1:${initialPort}/mcp/settings-stdio`,
      initialToken,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
    );
    expect(initialRes.status).toBe(200);
    await initialRes.text();

    // Navigate to Settings
    fireEvent.click(view.getByRole('button', { name: 'Settings' }));
    await view.findByText('Gateway preferences');
    fireEvent.click(view.getByRole('tab', { name: 'Network & Security' }));
    await flushDom();

    // 2. Change port while running -> old port closed, new port serves MCP traffic
    const portInput = view.container.querySelector<HTMLInputElement>('#settings-port');
    if (!portInput) throw new Error('Expected #settings-port input');
    setInputValue(portInput, String(nextPort));
    fireEvent.blur(portInput);

    await waitFor(
      () => {
        const snap = app.controller.snapshot();
        const srv = snap.servers.find((s) => s.name === 'settings-stdio');
        expect(snap.running).toBe(true);
        expect(srv?.status).toBe('mounted');
        expect(srv?.endpoint).toBe(`http://127.0.0.1:${nextPort}/mcp/settings-stdio`);
      },
      { timeout: 5_000 },
    );

    await expect(
      postModernJsonRpc(`http://127.0.0.1:${initialPort}/mcp/settings-stdio`, initialToken, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      }),
    ).rejects.toThrow();

    const newPortRes = await postModernJsonRpc(
      `http://127.0.0.1:${nextPort}/mcp/settings-stdio`,
      initialToken,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
    );
    expect(newPortRes.status).toBe(200);
    await newPortRes.text();

    // 3. Rotate global token while running -> old token 401, new token 200
    const revBeforeRotate = app.controller.snapshot().revision;
    fireEvent.click(view.getByRole('button', { name: 'Generate secure token' }));
    await waitFor(
      () => {
        const snap = app.controller.snapshot();
        const currentToken = app.controller.activeConfig()?.gateway.token;
        const srv = snap.servers.find((s) => s.name === 'settings-stdio');
        expect(snap.revision).not.toBe(revBeforeRotate);
        expect(snap.running).toBe(true);
        expect(srv?.status).toBe('mounted');
        expect(typeof currentToken).toBe('string');
        expect(currentToken).not.toBe(initialToken);
      },
      { timeout: 5_000 },
    );
    const rotatedToken = app.controller.activeConfig()?.gateway.token ?? '';

    const oldTokenRes = await postModernJsonRpc(
      `http://127.0.0.1:${nextPort}/mcp/settings-stdio`,
      initialToken,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
    );
    expect(oldTokenRes.status).toBe(401);
    await oldTokenRes.text();

    const newTokenRes = await postModernJsonRpc(
      `http://127.0.0.1:${nextPort}/mcp/settings-stdio`,
      rotatedToken,
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
    );
    expect(newTokenRes.status).toBe(200);
    await newTokenRes.text();

    // 4. Toggle launchAtLogin -> first attempt fails -> Retry login registration appears -> retry succeeds
    fireEvent.click(view.getByRole('tab', { name: 'Preferences' }));
    await flushDom();
    const loginSwitch = view.container.querySelector<HTMLElement>(
      '#settings-switch-launch-at-login',
    );
    if (!loginSwitch) throw new Error('Expected #settings-switch-launch-at-login');
    fireEvent.click(loginSwitch);

    const retryBtn = await view.findByRole('button', { name: 'Retry login registration' });
    expect(loginCalls).toEqual([true]);
    expect(view.queryByText('Requires approval in System Settings') !== null).toBe(true);

    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(loginCalls).toEqual([true, true]);
      expect(view.queryByRole('button', { name: 'Retry login registration' }) === null).toBe(true);
    });

    // 5. Change appearance to dark -> DOM synced + persisted on disk
    const appearanceSelect =
      view.container.querySelector<HTMLSelectElement>('#settings-appearance');
    if (!appearanceSelect) throw new Error('Expected #settings-appearance');
    fireEvent.change(appearanceSelect, { target: { value: 'dark' } });
    await waitFor(() => {
      expect(document.documentElement.dataset.appearance).toBe('dark');
    });
    const savedAppearance = JSON.parse(
      await readFile(join(app.dataDirectory, 'appearance.json'), 'utf8'),
    ) as { schema_version: number; appearance: string };
    expect(savedAppearance).toEqual({ schema_version: 1, appearance: 'dark' });

    // 6. Change language to de_DE -> translated UI + <html lang="de-DE"> + persisted on disk
    const languageSelect = view.container.querySelector<HTMLSelectElement>('#settings-language');
    if (!languageSelect) throw new Error('Expected #settings-language');
    fireEvent.change(languageSelect, { target: { value: 'de_DE' } });
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('de-DE');
      expect(view.queryByText('Gateway-Voreinstellungen') !== null).toBe(true);
      expect(view.queryByRole('button', { name: 'Übersicht' }) !== null).toBe(true);
      expect(view.queryByRole('button', { name: 'Einstellungen' }) !== null).toBe(true);
    });
    const savedLanguage = JSON.parse(
      await readFile(join(app.dataDirectory, 'language.json'), 'utf8'),
    ) as { schema_version: number; language: string };
    expect(savedLanguage).toEqual({ schema_version: 1, language: 'de_DE' });
  }, 20_000);
});
