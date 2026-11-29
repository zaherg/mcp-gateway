import { describe, expect, mock, spyOn, test } from 'bun:test';

import { undoDepth } from '@codemirror/commands';
import { indentUnit, language, matchBrackets, syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { Redacted } from 'effect';

import {
  bearPreset,
  createKeyValueRow,
  formConfig,
  keyValueRowsToRecord,
  nextKeyValueRowId,
  recordToKeyValueRows,
} from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import { jsonEditing } from '@mcp-gateway/mainview/lib/json-editing';
import { generateToken } from '@mcp-gateway/mainview/lib/token';
import type { AppSnapshot, MenuCommand } from '@mcp-gateway/shared/types';
import { cleanupDom, installDomEnvironment } from '../helpers/dom';
import { makeSnapshot } from '../helpers/mainview';

describe('generateToken', () => {
  test('returns a 64-character lowercase hexadecimal string', () => {
    const token = generateToken();
    expect(token).toHaveLength(64);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });

  test('returns distinct tokens on consecutive calls', () => {
    const tokens = new Set(Array.from({ length: 10 }, () => generateToken()));
    expect(tokens.size).toBe(10);
  });

  test('zero-pads low byte values from crypto.getRandomValues', () => {
    const spy = spyOn(crypto, 'getRandomValues').mockImplementation(
      <T extends ArrayBufferView | null>(array: T) => {
        if (array instanceof Uint8Array) {
          for (let i = 0; i < array.length; i += 1) {
            array[i] = i;
          }
        }
        return array;
      },
    );
    try {
      const token = generateToken();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(token).toBe('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('jsonEditing', () => {
  test('creates an EditorState with JSON/JSONC language, 2-space indent, history, and bracket matching', () => {
    const doc = '{\n  // comment\n  "gateway": { "port": 3100 }\n}';
    const state = EditorState.create({
      doc,
      extensions: jsonEditing,
    });

    expect(state.tabSize).toBe(2);
    expect(state.facet(indentUnit)).toBe('  ');
    expect(state.facet(language)).not.toBeNull();
    expect(syntaxTree(state).length).toBeGreaterThan(0);

    const matched = matchBrackets(state, 0, 1);
    expect(matched?.matched).toBe(true);

    expect(undoDepth(state)).toBe(0);
    const updated = state.update({ changes: { from: doc.length, insert: '\n' } }).state;
    expect(undoDepth(updated)).toBe(1);
  });

  test('highlights JSON property keys with tok-propertyName and string values with tok-string', () => {
    const doc = '{\n  "gateway": { "host": "127.0.0.1", "port": 3100 }\n}';
    const state = EditorState.create({ doc, extensions: jsonEditing });

    const tokens: Array<{ text: string; classes: string }> = [];
    highlightTree(syntaxTree(state), classHighlighter, (from, to, classes) => {
      tokens.push({ text: doc.slice(from, to), classes });
    });

    expect(
      tokens.some((tok) => tok.text === '"gateway"' && tok.classes.includes('tok-propertyName')),
    ).toBe(true);
    expect(
      tokens.some((tok) => tok.text === '"host"' && tok.classes.includes('tok-propertyName')),
    ).toBe(true);
    expect(
      tokens.some((tok) => tok.text === '"port"' && tok.classes.includes('tok-propertyName')),
    ).toBe(true);
    const hostValueToken = tokens.find((tok) => tok.text === '"127.0.0.1"');
    expect(hostValueToken?.classes).toContain('tok-string');
    expect(hostValueToken?.classes).not.toContain('tok-propertyName');
  });

  test('supports Tab indentation and history undo/redo keymap bindings in a mounted EditorView', async () => {
    installDomEnvironment();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const initialDoc = '{\n"port": 3100\n}';
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initialDoc,
        selection: { anchor: 2 },
        extensions: jsonEditing,
      }),
    });

    try {
      // Property key DOM span receives tok-propertyName class from syntaxHighlighting(classHighlighter).
      const propSpans = Array.from(view.dom.querySelectorAll('.tok-propertyName')).map(
        (el) => el.textContent,
      );
      expect(propSpans).toContain('"port"');

      // Tab inserts 2-space indent via indentWithTab.
      const tabHandled = runScopeHandlers(
        view,
        new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', cancelable: true }),
        'editor',
      );
      expect(tabHandled).toBe(true);
      expect(view.state.doc.toString()).toBe('{\n  "port": 3100\n}');
      expect(undoDepth(view.state)).toBe(1);

      // History keymap undo (Mod-z) / redo (Mod-Shift-z): CodeMirror resolves Mod
      // at module-load time from navigator.platform (Meta on Mac, Ctrl otherwise).
      const dispatchMod = (key: string, code: string, shiftKey = false) =>
        runScopeHandlers(
          view,
          new KeyboardEvent('keydown', { key, code, metaKey: true, shiftKey, cancelable: true }),
          'editor',
        ) ||
        runScopeHandlers(
          view,
          new KeyboardEvent('keydown', { key, code, ctrlKey: true, shiftKey, cancelable: true }),
          'editor',
        );

      const undoHandled = dispatchMod('z', 'KeyZ', false);
      expect(undoHandled).toBe(true);
      expect(view.state.doc.toString()).toBe(initialDoc);

      const redoHandled = dispatchMod('z', 'KeyZ', true);
      expect(redoHandled).toBe(true);
      expect(view.state.doc.toString()).toBe('{\n  "port": 3100\n}');
    } finally {
      view.destroy();
      await cleanupDom();
    }
  });
});

describe('ServerEditor key-value row helpers', () => {
  test('createKeyValueRow and nextKeyValueRowId produce deterministic row IDs and defaults', () => {
    const first = createKeyValueRow();
    const second = createKeyValueRow('', '', false, nextKeyValueRowId([first]));

    expect(first.id).toBe('kv-1');
    expect(second.id).toBe('kv-2');
    expect(nextKeyValueRowId([first, second])).toBe('kv-3');
    expect(first.key).toBe('');
    expect(Redacted.value(first.value)).toBe('');
    expect(first.secret).toBe(false);
  });

  test('createKeyValueRow detects secret-looking keys by default and excludes env references', () => {
    expect(createKeyValueRow('Authorization', 'Bearer raw-secret').secret).toBe(true);
    expect(createKeyValueRow('X-API-Key', 'sk-123').secret).toBe(true);
    expect(createKeyValueRow('api-key', 'abc').secret).toBe(true);
    expect(createKeyValueRow('custom-api-key', 'abc').secret).toBe(true);
    expect(createKeyValueRow('GITHUB_TOKEN', 'ghp_123').secret).toBe(true);
    expect(createKeyValueRow('CLIENT_SECRET', 'xyz').secret).toBe(true);
    expect(createKeyValueRow('DB_PASSWORD', 'pass').secret).toBe(true);
    expect(createKeyValueRow('SIGNING_KEY', 'k').secret).toBe(true);

    expect(createKeyValueRow('NODE_ENV', 'production').secret).toBe(false);
    expect(createKeyValueRow('Content-Type', 'application/json').secret).toBe(false);

    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal environment variable reference syntax.
    expect(createKeyValueRow('Authorization', 'Bearer ${API_TOKEN}').secret).toBe(false);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal environment variable reference syntax.
    expect(createKeyValueRow('GITHUB_TOKEN', '${GITHUB_TOKEN}').secret).toBe(false);

    expect(createKeyValueRow('NODE_ENV', 'production', true).secret).toBe(true);
    expect(createKeyValueRow('GITHUB_TOKEN', 'ghp_123', false).secret).toBe(false);
  });

  test('recordToKeyValueRows converts undefined and populated records into KeyValueRow arrays', () => {
    expect(recordToKeyValueRows(undefined)).toEqual([]);
    expect(recordToKeyValueRows({})).toEqual([]);

    const rows = recordToKeyValueRows({
      NODE_ENV: 'production',
      API_TOKEN: 'secret-value',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal environment variable reference syntax.
      AUTH_HEADER: 'Bearer ${API_TOKEN}',
    });

    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    expect(
      rows.map(({ key, value, secret }) => ({ key, value: Redacted.value(value), secret })),
    ).toEqual([
      { key: 'NODE_ENV', value: 'production', secret: false },
      { key: 'API_TOKEN', value: 'secret-value', secret: true },
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal environment variable reference syntax.
      { key: 'AUTH_HEADER', value: 'Bearer ${API_TOKEN}', secret: false },
    ]);
  });

  test('keyValueRowsToRecord trims keys, skips blank rows, and preserves values', () => {
    const rows = [
      createKeyValueRow('  FOO  ', ' bar '),
      createKeyValueRow('   ', ''),
      createKeyValueRow('', ''),
      createKeyValueRow('EMPTY_VALUE', ''),
    ];

    const record = keyValueRowsToRecord(rows, 'invalid rows');
    expect(record).toEqual({ FOO: ' bar ', EMPTY_VALUE: '' });
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
  });

  test('keyValueRowsToRecord rejects missing keys with values, duplicates, and forbidden prototype keys', () => {
    expect(() =>
      keyValueRowsToRecord([createKeyValueRow('   ', 'orphan-value')], 'env invalid'),
    ).toThrow('env invalid');

    expect(() =>
      keyValueRowsToRecord(
        [createKeyValueRow('API_KEY', 'one'), createKeyValueRow(' API_KEY ', 'two')],
        'duplicate key',
      ),
    ).toThrow('duplicate key');

    for (const forbidden of ['__proto__', ' __proto__ ', 'constructor', 'prototype']) {
      expect(() =>
        keyValueRowsToRecord([createKeyValueRow(forbidden, 'bad')], 'forbidden key'),
      ).toThrow('forbidden key');
    }
  });
});

describe('bearPreset', () => {
  test('bearPreset populates the macOS Bear CLI preset and preserves a typed server name', () => {
    expect(bearPreset()).toEqual({
      name: 'bear',
      command: '/Applications/Bear.app/Contents/MacOS/bearcli',
      args: ['mcp-server'],
    });
    expect(bearPreset('')).toEqual({
      name: 'bear',
      command: '/Applications/Bear.app/Contents/MacOS/bearcli',
      args: ['mcp-server'],
    });
    expect(bearPreset('notes')).toEqual({
      name: 'notes',
      command: '/Applications/Bear.app/Contents/MacOS/bearcli',
      args: ['mcp-server'],
    });
  });
});

describe('formConfig', () => {
  test('parses valid JSON configs with stdio servers and preserves unknown fields', () => {
    const raw = JSON.stringify({
      gateway: {
        host: '127.0.0.1',
        port: 3100,
        token: 'a'.repeat(64),
        autoStart: true,
        launchAtLogin: false,
        keepAwake: true,
        allowedPeers: ['100.64.0.1'],
      },
      mcpServers: {
        bear: {
          command: '/Applications/Bear.app/Contents/MacOS/bearcli',
          args: ['mcp-server'],
          env: { BEAR_MODE: 'read' },
          cwd: '/Users/tester',
          disabled: false,
          legacyProtocol: false,
          token: 'server-token',
        },
        notes: {
          command: '/usr/local/bin/notes-mcp',
          disabled: true,
          legacyProtocol: true,
          tokenRef: 'server:notes',
        },
      },
      extraForNativeValidation: true,
    });

    const parsed = formConfig(raw, 'json');
    expect(parsed).not.toBeNull();
    expect(parsed?.gateway.host).toBe('127.0.0.1');
    expect(parsed?.gateway.port).toBe(3100);
    expect(parsed?.mcpServers.bear).toEqual({
      command: '/Applications/Bear.app/Contents/MacOS/bearcli',
      args: ['mcp-server'],
      env: { BEAR_MODE: 'read' },
      cwd: '/Users/tester',
      disabled: false,
      legacyProtocol: false,
      token: 'server-token',
    });
    expect(parsed?.mcpServers.notes).toEqual({
      command: '/usr/local/bin/notes-mcp',
      disabled: true,
      legacyProtocol: true,
      tokenRef: 'server:notes',
    });
    expect((parsed as unknown as Record<string, unknown>).extraForNativeValidation).toBe(true);
  });

  test('parses valid JSONC configs with comments, trailing commas, and gateway tokenRef', () => {
    const raw = `{
      // gateway settings
      "gateway": {
        "host": "127.0.0.1",
        "port": 3100,
        "tokenRef": "gateway",
      },
      /* backends */
      "mcpServers": {
        "local": {
          "command": "node",
        },
      },
    }`;

    const parsed = formConfig(raw, 'jsonc');
    expect(parsed).toEqual({
      gateway: {
        host: '127.0.0.1',
        port: 3100,
        tokenRef: 'gateway',
      },
      mcpServers: {
        local: {
          command: 'node',
        },
      },
    });
  });

  test('returns null on syntax errors or invalid top-level and gateway shapes', () => {
    const baseGateway = { host: '127.0.0.1', port: 3100, token: 'secret' };
    const cases = [
      '{ invalid json',
      '[]',
      JSON.stringify({ gateway: baseGateway }),
      JSON.stringify({ mcpServers: {} }),
      JSON.stringify({ gateway: { host: 123, port: 3100, token: 'secret' }, mcpServers: {} }),
      JSON.stringify({
        gateway: { host: '127.0.0.1', port: '3100', token: 'secret' },
        mcpServers: {},
      }),
      // Neither token nor tokenRef
      JSON.stringify({ gateway: { host: '127.0.0.1', port: 3100 }, mcpServers: {} }),
      // Both token and tokenRef
      JSON.stringify({
        gateway: { host: '127.0.0.1', port: 3100, token: 'secret', tokenRef: 'gateway' },
        mcpServers: {},
      }),
      JSON.stringify({ gateway: { ...baseGateway, token: 42 }, mcpServers: {} }),
      JSON.stringify({ gateway: { ...baseGateway, autoStart: 'yes' }, mcpServers: {} }),
      JSON.stringify({ gateway: { ...baseGateway, launchAtLogin: 1 }, mcpServers: {} }),
      JSON.stringify({ gateway: { ...baseGateway, keepAwake: null }, mcpServers: {} }),
      JSON.stringify({ gateway: { ...baseGateway, allowedPeers: ['ok', 42] }, mcpServers: {} }),
    ];

    for (const raw of cases) {
      expect(formConfig(raw, 'json')).toBeNull();
    }
  });

  test('returns null when any server entry has invalid field types, remote HTTP url, or __proto__ maps', () => {
    const gateway = { host: '127.0.0.1', port: 3100, token: 'secret' };
    const invalidServers = [
      null,
      'not-an-object',
      { command: 123 },
      { command: 'node', args: 'not-an-array' },
      { command: 'node', args: ['ok', 2] },
      { command: 'node', env: { PORT: 3000 } },
      { command: 'node', cwd: 123 },
      { command: 'node', disabled: 'false' },
      { command: 'node', legacyProtocol: 1 },
      { command: 'node', token: 99 },
      { command: 'node', tokenRef: false },
      { url: 'https://example.com/mcp' },
      { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer tok' } },
    ];

    for (const server of invalidServers) {
      expect(
        formConfig(JSON.stringify({ gateway, mcpServers: { bad: server } }), 'json'),
      ).toBeNull();
    }

    const protoEnvRaw =
      '{"gateway":{"host":"127.0.0.1","port":3100,"token":"secret"},"mcpServers":{"s":{"command":"node","env":{"__proto__":"bad"}}}}';
    expect(formConfig(protoEnvRaw, 'json')).toBeNull();
  });
});

interface CapturedRpcConfig {
  maxRequestTime: number;
  handlers: {
    requests: {
      hasUnsavedRawConfig: () => boolean;
    };
    messages: {
      snapshotChanged: (snapshot: AppSnapshot) => void;
      menuCommand: (payload: { command: MenuCommand }) => void;
    };
  };
}

describe('renderer RPC bridge and window secret scrubbing (src/mainview/rpc.ts)', () => {
  const rpcResolvedPath = Bun.resolveSync('@mcp-gateway/mainview/rpc', import.meta.dir);

  const loadFreshRpc = async () => {
    let capturedConfig: CapturedRpcConfig | null = null;
    let instantiatedRpc: unknown = null;
    const startWindowDragMock = mock(() => {});
    const snapshotRequestMock = mock(async () => ({ ok: true as const, value: makeSnapshot() }));
    const mockRequest = { snapshot: snapshotRequestMock };

    class MockElectroview {
      static defineRPC(config: CapturedRpcConfig) {
        capturedConfig = config;
        return {
          request: mockRequest,
          send: { startWindowDrag: startWindowDragMock },
        };
      }

      constructor(options: { rpc: unknown }) {
        instantiatedRpc = options.rpc;
      }
    }

    mock.module('electrobun/view', () => ({
      Electroview: MockElectroview,
    }));

    delete require.cache[rpcResolvedPath];
    const rpcModule = (await import(rpcResolvedPath)) as typeof import('@mcp-gateway/mainview/rpc');

    return {
      rpcModule,
      capturedConfig: capturedConfig as CapturedRpcConfig | null,
      instantiatedRpc,
      startWindowDragMock,
      snapshotRequestMock,
      mockRequest,
    };
  };

  test('scrubs Uint8Array key bytes, enforces maxRequestTime: 120_000, forwards startWindowDrag, exposes client, and manages concurrent listeners', async () => {
    installDomEnvironment();

    const secretBytes = new Uint8Array([11, 22, 33, 44]);
    const globalWin = window as unknown as Record<string, unknown>;
    globalWin.__electrobunSecretKeyBytes = secretBytes;
    globalWin.__electrobunRpcSocketPort = 54321;

    const {
      rpcModule,
      capturedConfig,
      instantiatedRpc,
      startWindowDragMock,
      snapshotRequestMock,
      mockRequest,
    } = await loadFreshRpc();

    expect('__electrobunSecretKeyBytes' in window).toBe(false);
    expect('__electrobunRpcSocketPort' in window).toBe(false);

    await Promise.resolve();
    expect(Array.from(secretBytes)).toEqual([0, 0, 0, 0]);

    expect(capturedConfig).not.toBeNull();
    expect(instantiatedRpc).not.toBeNull();
    if (!capturedConfig) throw new Error('Expected defineRPC to capture config');
    expect(capturedConfig.maxRequestTime).toBe(120_000);
    const handlers = capturedConfig.handlers;

    // startWindowDrag delegates directly to rpc.send.startWindowDrag().
    rpcModule.startWindowDrag();
    expect(startWindowDragMock).toHaveBeenCalledTimes(1);

    // client merges rpc.request with onSnapshotChanged and onMenuCommand.
    expect(rpcModule.client).toBe(mockRequest as unknown as typeof rpcModule.client);
    expect(rpcModule.client.onSnapshotChanged).toBe(rpcModule.onSnapshotChanged);
    expect(rpcModule.client.onMenuCommand).toBe(rpcModule.onMenuCommand);
    await rpcModule.client.snapshot();
    expect(snapshotRequestMock).toHaveBeenCalledTimes(1);

    // Verify setUnsavedRawConfigChecker wires into hasUnsavedRawConfig request handler.
    expect(handlers.requests.hasUnsavedRawConfig()).toBe(false);
    rpcModule.setUnsavedRawConfigChecker(() => true);
    expect(handlers.requests.hasUnsavedRawConfig()).toBe(true);
    rpcModule.setUnsavedRawConfigChecker(() => false);
    expect(handlers.requests.hasUnsavedRawConfig()).toBe(false);

    // Multiple concurrent listeners: unsubscribing one keeps the other active.
    const snapshotsA: AppSnapshot[] = [];
    const snapshotsB: AppSnapshot[] = [];
    const commandsA: MenuCommand[] = [];
    const commandsB: MenuCommand[] = [];

    const unsubSnapA = rpcModule.onSnapshotChanged((snap) => {
      snapshotsA.push(snap);
    });
    const unsubSnapB = rpcModule.onSnapshotChanged((snap) => {
      snapshotsB.push(snap);
    });
    const unsubCmdA = rpcModule.onMenuCommand((cmd) => {
      commandsA.push(cmd);
    });
    const unsubCmdB = rpcModule.onMenuCommand((cmd) => {
      commandsB.push(cmd);
    });

    const sampleSnapshot1 = makeSnapshot({ revision: 'rev-1' });
    const sampleSnapshot2 = makeSnapshot({ revision: 'rev-2' });
    handlers.messages.snapshotChanged(sampleSnapshot1);
    handlers.messages.menuCommand({ command: 'tab:settings' });

    expect(snapshotsA).toEqual([sampleSnapshot1]);
    expect(snapshotsB).toEqual([sampleSnapshot1]);
    expect(commandsA).toEqual(['tab:settings']);
    expect(commandsB).toEqual(['tab:settings']);

    // Unsubscribe listener A; listener B continues receiving events.
    unsubSnapA();
    unsubCmdA();

    handlers.messages.snapshotChanged(sampleSnapshot2);
    handlers.messages.menuCommand({ command: 'tab:logs' });

    expect(snapshotsA).toEqual([sampleSnapshot1]);
    expect(snapshotsB).toEqual([sampleSnapshot1, sampleSnapshot2]);
    expect(commandsA).toEqual(['tab:settings']);
    expect(commandsB).toEqual(['tab:settings', 'tab:logs']);

    // Unsubscribe listener B; neither receives further events.
    unsubSnapB();
    unsubCmdB();

    handlers.messages.snapshotChanged(sampleSnapshot1);
    handlers.messages.menuCommand({ command: 'tab:overview' });
    expect(snapshotsB).toHaveLength(2);
    expect(commandsB).toHaveLength(2);
  });

  test('zeroes plain Array __electrobunSecretKeyBytes on microtask and handles missing/falsy key bytes safely', async () => {
    installDomEnvironment();

    // 1. Plain Array secret key bytes
    const plainBytes = [9, 8, 7, 6];
    const globalWin = window as unknown as Record<string, unknown>;
    globalWin.__electrobunSecretKeyBytes = plainBytes;
    globalWin.__electrobunRpcSocketPort = 61234;

    await loadFreshRpc();
    expect('__electrobunSecretKeyBytes' in window).toBe(false);
    expect('__electrobunRpcSocketPort' in window).toBe(false);
    await Promise.resolve();
    expect(plainBytes).toEqual([0, 0, 0, 0]);

    // 2. Missing / undefined __electrobunSecretKeyBytes
    globalWin.__electrobunRpcSocketPort = 61235;
    await loadFreshRpc();
    expect('__electrobunSecretKeyBytes' in window).toBe(false);
    expect('__electrobunRpcSocketPort' in window).toBe(false);

    // 3. Falsy (null) __electrobunSecretKeyBytes
    globalWin.__electrobunSecretKeyBytes = null;
    await loadFreshRpc();
    expect('__electrobunSecretKeyBytes' in window).toBe(false);
  });
});
