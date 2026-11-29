import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';

import { EditorView } from '@codemirror/view';

import { MODERN_VERSION } from '@mcp-gateway/core/adapter';
import type { UpdateRuntime } from '@mcp-gateway/main/app-updater';
import type { QuitStatus, UpdateStatus } from '@mcp-gateway/shared/types';
import { fireEvent, flushDom, waitFor } from '../helpers/dom';
import { bootFullStackApp, reserveLoopbackPort, STDIO_MCP_SERVER_SCRIPT } from '../helpers/e2e';
import { modernMeta } from '../helpers/http-mount';
import { makeUpdateStatus, setInputValue } from '../helpers/mainview';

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

const STDERR_LOGGING_STDIO_SCRIPT = [
  "let b='';",
  "process.stdin.setEncoding('utf8');",
  "const w=(m)=>process.stdout.write(JSON.stringify(m)+'\\n');",
  "process.stdin.on('data',(c)=>{",
  'b+=c;let i;',
  "while((i=b.indexOf('\\n'))>=0){",
  'const l=b.slice(0,i).trim();b=b.slice(i+1);if(!l)continue;',
  'const m=JSON.parse(l);',
  `if(m.method==='server/discover'){w({jsonrpc:'2.0',id:m.id,result:{supportedVersions:['${MODERN_VERSION}'],protocolVersion:'${MODERN_VERSION}',capabilities:{tools:{}},serverInfo:{name:'log-stdio',version:'1.0.0'}}});}`,
  `else if(m.method==='initialize'){w({jsonrpc:'2.0',id:m.id,result:{protocolVersion:m.params?.protocolVersion??'${MODERN_VERSION}',capabilities:{tools:{}},serverInfo:{name:'log-stdio',version:'1.0.0'}}});}`,
  "else if(m.method==='notifications/initialized'){}",
  "else if(m.method==='tools/list'){w({jsonrpc:'2.0',id:m.id,result:{tools:[{name:'emit_log',description:'Write stderr log',inputSchema:{type:'object',properties:{msg:{type:'string'},fail:{type:'boolean'}}}}]}});}",
  "else if(m.method==='tools/call'){",
  'const a=m.params?.arguments||{};',
  "if(a.msg){process.stderr.write(String(a.msg)+'\\n');}",
  'if(a.fail){process.exit(1);}',
  "w({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:'logged'}]}});",
  '}',
  "else if(m.id!==undefined){w({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Method not found'}});}",
  '}',
  '});',
].join(' ');

describe("Full-stack E2E: updater, external import, rename/preset/cancel-delete, key keep, logs, What's New & menu commands", () => {
  test("handles What's New dismissal, menu navigation, native action spies, and full updater flow with dirty-restart confirmDiscard gate", async () => {
    const port = await reserveLoopbackPort();
    const token = 'u'.repeat(64);
    const initialConfigText = JSON.stringify(
      {
        gateway: {
          host: '127.0.0.1',
          port,
          token,
          autoStart: false,
          launchAtLogin: false,
        },
        mcpServers: {},
      },
      null,
      2,
    );

    const listeners = new Set<(status: UpdateStatus) => void>();
    let status: UpdateStatus = makeUpdateStatus({
      supported: true,
      installedVersion: '1.0.0',
      phase: 'idle',
    });
    const emitUpdate = (patch: Partial<UpdateStatus>) => {
      status = { ...status, ...patch };
      for (const listener of listeners) listener({ ...status });
    };

    const installGate = Promise.withResolvers<void>();
    let checkCalls = 0;
    let installCalls = 0;
    let restartCalls = 0;
    const idleQuit: QuitStatus = { attempt: 0, phase: 'idle', error: null };

    const mockUpdates: UpdateRuntime = {
      status: () => ({ ...status }),
      check: async () => {
        checkCalls += 1;
        emitUpdate({
          phase: 'available',
          availableVersion: '1.1.0',
          checkedAt: '2026-11-29T12:00:00.000Z',
        });
        return { ...status };
      },
      download: async () => ({ ...status }),
      installUpdate: async () => {
        installCalls += 1;
        emitUpdate({
          phase: 'downloading',
          availableVersion: '1.1.0',
          progressPercent: 45,
          downloadedBytes: 450_000,
          totalBytes: 1_000_000,
        });
        await installGate.promise;
        emitUpdate({
          phase: 'ready',
          availableVersion: '1.1.0',
          progressPercent: 100,
          downloadedBytes: 1_000_000,
          totalBytes: 1_000_000,
        });
        return { ...status };
      },
      setAutomatic: async (automatic) => {
        emitUpdate({ automaticUpdates: automatic });
        return { ...status };
      },
      restart: async () => {
        restartCalls += 1;
        emitUpdate({ phase: 'restarting' });
        return { attempt: 1, phase: 'pending', error: null };
      },
      start: async () => ({ ...status }),
      stop: () => undefined,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };

    try {
      const app = await bootFullStackApp({
        initialConfigText,
        whatsNew: { version: '1.0.0', existingInstall: true },
        updates: mockUpdates,
      });
      const { view } = app;

      // 1. What's New dialog appears on upgrade (existingInstall: true) and dismisses cleanly
      await view.findByText("What's new in 1.0.0");
      fireEvent.click(view.getByRole('button', { name: 'Done' }));
      await waitFor(() => {
        expect(view.queryByText("What's new in 1.0.0") === null).toBe(true);
        expect(app.service.currentSnapshot().whatsNew === null).toBe(true);
      });
      const seenVersion = JSON.parse(
        await readFile(join(app.dataDirectory, 'seen-version.json'), 'utf8'),
      ) as { schema_version: number; version: string };
      expect(seenVersion).toEqual({ schema_version: 1, version: '1.0.0' });

      // 2. Menu commands navigate tabs, expand raw config, and open ServerEditorView
      app.emitMenuCommand('tab:logs');
      await waitFor(() => {
        expect(view.container.querySelector('main[data-tab="logs"]') !== null).toBe(true);
      });

      app.emitMenuCommand('tab:settings');
      await waitFor(() => {
        expect(view.container.querySelector('main[data-tab="settings"]') !== null).toBe(true);
      });

      // Native action spies in Settings: Show in Finder & Open in External Editor
      fireEvent.click(view.getByRole('button', { name: 'Show in Finder' }));
      await waitFor(() => {
        expect(app.revealedPaths).toEqual([app.configPath]);
        const openBtn = view.getByRole('button', {
          name: 'Open in External Editor',
        }) as HTMLButtonElement;
        expect(openBtn.disabled).toBe(false);
      });
      fireEvent.click(view.getByRole('button', { name: 'Open in External Editor' }));
      await waitFor(() => {
        expect(app.openedPaths).toEqual([app.configPath]);
      });

      app.emitMenuCommand('tab:raw-config');
      await waitFor(() => {
        expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
      });

      app.emitMenuCommand('server:add');
      await view.findByRole('button', { name: 'Apply to draft' });
      fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => {
        expect(view.queryByRole('button', { name: 'Apply to draft' }) === null).toBe(true);
      });

      // 3. Updater modal E2E: updates:open -> auto check -> available -> install (progress bar) -> ready -> dirty confirmDiscard gate -> restart
      app.emitMenuCommand('updates:open');
      await waitFor(() => {
        expect(checkCalls).toBe(1);
        expect(view.queryByRole('button', { name: 'Install and Relaunch' }) !== null).toBe(true);
      });

      fireEvent.click(view.getByRole('button', { name: 'Install and Relaunch' }));
      await waitFor(() => {
        expect(installCalls).toBe(1);
        const progress = view.container.querySelector('[role="progressbar"]');
        expect(progress !== null).toBe(true);
        expect(progress?.getAttribute('aria-valuenow')).toBe('45');
      });

      // Let install finish -> transitions to ready
      installGate.resolve();
      await waitFor(() => {
        expect(status.phase).toBe('ready');
        const btn = view.getByRole('button', {
          name: 'Install and Relaunch',
        }) as HTMLButtonElement;
        expect(btn.disabled).toBe(false);
      });

      // Close modal, dirty raw config, reopen modal to verify confirmDiscard gate on restart
      fireEvent.click(view.getByRole('button', { name: 'Close dialog' }));
      app.emitMenuCommand('tab:raw-config');
      await waitFor(() => {
        expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
      });
      const cmEditor = view.container.querySelector<HTMLElement>('.raw-code-editor .cm-editor');
      if (!cmEditor) throw new Error('Expected CodeMirror editor');
      const cm = EditorView.findFromDOM(cmEditor);
      if (!cm) throw new Error('Expected EditorView instance');
      cm.dispatch({ changes: { from: cm.state.doc.length, insert: '\n' } });
      await flushDom();

      app.emitMenuCommand('updates:open');
      await view.findByRole('button', { name: 'Install and Relaunch' });

      app.setConfirmDiscard(false);
      fireEvent.click(view.getByRole('button', { name: 'Install and Relaunch' }));
      await flushDom();
      expect(restartCalls).toBe(0);

      app.setConfirmDiscard(true);
      fireEvent.click(view.getByRole('button', { name: 'Install and Relaunch' }));
      await waitFor(() => {
        expect(restartCalls).toBe(1);
      });
      expect(idleQuit.phase).toBe('idle');
    } finally {
      installGate.resolve();
    }
  }, 20_000);

  test('imports external Claude/Cursor servers live, creates Bear preset, renames running server, cancels delete, keeps keys in file, and filters/redacts/clears logs', async () => {
    const port = await reserveLoopbackPort();
    const secretToken = 'secret-gateway-token-9876543210-abcdefghijklmnopqrstuvwxyz-012345';
    const secretEnvValue = 'sk-super-secret-env-value-123456';

    const initialConfigText = JSON.stringify(
      {
        gateway: {
          host: '127.0.0.1',
          port,
          token: secretToken,
          autoStart: true,
          launchAtLogin: false,
        },
        mcpServers: {},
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
    await view.findByRole('button', { name: 'Stop gateway' });

    // 1. Key migration "Keep keys in file" retires the plaintext-key reminder banner
    await view.findByRole('button', { name: 'Review keys' });
    fireEvent.click(view.getByRole('button', { name: 'Review keys' }));
    const keepBtn = await view.findByRole('button', { name: 'Keep keys in file' });
    fireEvent.click(keepBtn);
    await waitFor(() => {
      expect(view.queryByRole('button', { name: 'Review keys' }) === null).toBe(true);
    });
    const keyReminderFile = JSON.parse(
      await readFile(join(app.dataDirectory, 'key-reminder.json'), 'utf8'),
    ) as { schema_version: number; retired: boolean };
    expect(keyReminderFile).toEqual({ schema_version: 1, retired: true });

    // 2. Bear preset button pre-fills ServerEditorView cleanly
    fireEvent.click(view.getByRole('button', { name: 'Use macOS Bear preset' }));
    await view.findByRole('button', { name: 'Apply to draft' });
    expect((view.getByLabelText('Server name') as HTMLInputElement).value).toBe('bear');
    expect((view.getByLabelText('Command') as HTMLInputElement).value.length).toBeGreaterThan(0);
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(view.queryByRole('button', { name: 'Apply to draft' }) === null).toBe(true);
    });

    // 3. External server import from Claude Desktop & Cursor JSON -> live mount after import
    const fakeHome = await mkdtemp(join(os.tmpdir(), 'mcp-gateway-fake-home-'));
    const homedirSpy = spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      const claudeDir = join(fakeHome, 'Library', 'Application Support', 'Claude');
      const cursorDir = join(fakeHome, '.cursor');
      await mkdir(claudeDir, { recursive: true });
      await mkdir(cursorDir, { recursive: true });
      await writeFile(
        join(claudeDir, 'claude_desktop_config.json'),
        JSON.stringify({
          mcpServers: {
            'claude-tool': {
              command: process.execPath,
              args: ['-e', STDIO_MCP_SERVER_SCRIPT],
            },
          },
        }),
        { mode: 0o600 },
      );
      await writeFile(
        join(cursorDir, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            'cursor-tool': {
              command: process.execPath,
              args: ['-e', STDERR_LOGGING_STDIO_SCRIPT],
              env: { SECRET_API_KEY: secretEnvValue },
            },
          },
        }),
        { mode: 0o600 },
      );

      fireEvent.click(view.getByRole('button', { name: 'Settings' }));
      const importBtn = await view.findByRole('button', {
        name: 'Import Servers from Claude Desktop / Cursor',
      });
      fireEvent.click(importBtn);
      await view.findByText(/Imported 2 servers/i);
    } finally {
      homedirSpy.mockRestore();
      await rm(fakeHome, { recursive: true, force: true });
    }

    // Both imported servers are live and respond to real MCP traffic immediately
    const claudeRes = await postModernJsonRpc(
      `http://127.0.0.1:${port}/mcp/claude-tool`,
      secretToken,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
    );
    expect(claudeRes.status).toBe(200);
    await claudeRes.text();

    // Trigger a stderr + crash error log on cursor-tool AND record a local error containing secrets
    const cursorFailRes = await postModernJsonRpc(
      `http://127.0.0.1:${port}/mcp/cursor-tool`,
      secretToken,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'emit_log',
          arguments: { msg: `Authorization: Bearer ${secretToken}`, fail: true },
          _meta: modernMeta(),
        },
      },
    );
    await cursorFailRes.text();
    app.controller.recordLocalError(
      new Error(`LEAK_CHECK Authorization: Bearer ${secretToken} secret=${secretEnvValue}`),
    );

    // 4. Server rename while running (/mcp/claude-tool -> 404, /mcp/renamed-tool -> 200) & cancelling delete
    fireEvent.click(view.getByRole('button', { name: 'Overview' }));
    await view.findByText('claude-tool');

    // Click Edit server on the claude-tool row
    const claudeArticle = view.getByText('claude-tool').closest('article');
    if (!claudeArticle) throw new Error('Expected article row for claude-tool');
    const editBtn = claudeArticle.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit server"]',
    );
    if (!editBtn) throw new Error('Expected Edit server button in claude-tool row');
    fireEvent.click(editBtn);
    await view.findByRole('button', { name: 'Apply to draft' });

    setInputValue(view.getByLabelText('Server name'), 'renamed-tool');
    fireEvent.click(view.getByRole('button', { name: 'Apply to draft' }));
    await view.findByText('renamed-tool');

    const oldNameRes = await postModernJsonRpc(
      `http://127.0.0.1:${port}/mcp/claude-tool`,
      secretToken,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
    );
    expect(oldNameRes.status).toBe(404);
    await oldNameRes.text();

    const newNameRes = await postModernJsonRpc(
      `http://127.0.0.1:${port}/mcp/renamed-tool`,
      secretToken,
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
    );
    expect(newNameRes.status).toBe(200);
    await newNameRes.text();

    // Cancelling delete keeps server intact and still mounted
    app.setConfirmDelete(false);
    fireEvent.click(view.getByRole('button', { name: 'Delete renamed-tool' }));
    await flushDom();
    expect(view.queryByText('renamed-tool') !== null).toBe(true);

    const stillMountedRes = await postModernJsonRpc(
      `http://127.0.0.1:${port}/mcp/renamed-tool`,
      secretToken,
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
    );
    expect(stillMountedRes.status).toBe(200);
    await stillMountedRes.text();

    // 5. LogsView: verify redaction, filter by server & level, and clear logs
    fireEvent.click(view.getByRole('button', { name: 'Logs' }));
    await waitFor(
      () => {
        const logText = view.container.querySelector('.log-entries')?.textContent ?? '';
        expect(logText).toContain('LEAK_CHECK');
        expect(logText).toContain('Child stdout closed');
      },
      { timeout: 5_000 },
    );

    // Bearer token & secret env value are redacted in rendered logs
    const renderedLogs = view.container.querySelector('.log-entries')?.textContent ?? '';
    expect(renderedLogs).toContain('[REDACTED]');
    expect(renderedLogs).not.toContain(secretToken);
    expect(renderedLogs).not.toContain(secretEnvValue);

    // Filter by server (cursor-tool vs renamed-tool)
    const serverSelect = view.getByLabelText('Server') as HTMLSelectElement;
    fireEvent.change(serverSelect, { target: { value: 'cursor-tool' } });
    await waitFor(() => {
      const text = view.container.querySelector('.log-entries')?.textContent ?? '';
      expect(text).toContain('Child stdout closed');
      expect(text).not.toContain('Configuration loaded.');
    });

    fireEvent.change(serverSelect, { target: { value: 'renamed-tool' } });
    await waitFor(() => {
      const text = view.container.querySelector('.log-entries')?.textContent ?? '';
      expect(text).not.toContain('Child stdout closed');
    });

    // Filter by level (info vs error)
    fireEvent.change(serverSelect, { target: { value: '' } });
    const levelSelect = view.getByLabelText('Level') as HTMLSelectElement;
    fireEvent.change(levelSelect, { target: { value: 'info' } });
    await waitFor(() => {
      const text = view.container.querySelector('.log-entries')?.textContent ?? '';
      expect(text).toContain('Configuration loaded.');
      expect(text).not.toContain('Child stdout closed');
    });

    fireEvent.change(levelSelect, { target: { value: 'error' } });
    await waitFor(() => {
      const text = view.container.querySelector('.log-entries')?.textContent ?? '';
      expect(text).toContain('Child stdout closed');
      expect(text).not.toContain('Configuration loaded.');
    });

    // Reset filters and clear logs
    fireEvent.change(levelSelect, { target: { value: '' } });
    fireEvent.click(view.getByRole('button', { name: 'Clear logs' }));
    await view.findByText(
      'No log entries yet. Backend activity appears here after client requests.',
    );
  }, 25_000);
});
