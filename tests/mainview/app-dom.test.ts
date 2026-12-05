import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { undo, undoDepth } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { Effect, Layer } from 'effect';

import { AppLiveLayers, AppRoot, AppView } from '@mcp-gateway/mainview/effect-app/AppView';
import { isWindowDragTarget } from '@mcp-gateway/mainview/effect-app/chrome';
import { GatewayRpc, WindowEnv } from '@mcp-gateway/mainview/effect-app/services';
import { alertClasses } from '@mcp-gateway/mainview/effect-ui';
import { CONFIG_TOO_LARGE, MAX_CONFIG_BYTES } from '@mcp-gateway/shared/config-document';
import { translator } from '@mcp-gateway/shared/i18n';
import type { AppClient, AppResult, AppSnapshot } from '@mcp-gateway/shared/types';
import {
  cleanupDom,
  fireEvent,
  flushDom,
  installDomEnvironment,
  mountEffectView,
  waitFor,
  within,
} from '../helpers/dom';
import {
  createMockAppClient,
  DEFAULT_REVISION,
  makeConfigText,
  makeSnapshot,
  SECOND_REVISION,
  setNavigatorLanguages,
} from '../helpers/mainview';

installDomEnvironment();

const t = translator('en_US');
const defaultLanguages = navigator.languages;

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const must = <T>(value: T | null | undefined, label = 'value'): T => {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
};

const mountApp = (client: AppClient) => {
  const envLayer = Layer.mergeAll(
    GatewayRpc.live(client, {
      onSnapshotChanged: client.onSnapshotChanged,
      onMenuCommand: client.onMenuCommand,
    }),
    WindowEnv.live,
  );
  const runtimeLayer = Layer.mergeAll(envLayer, AppLiveLayers.pipe(Layer.provide(envLayer)));
  return mountEffectView(AppView, {}, runtimeLayer);
};

const getCodeMirrorView = (container: HTMLElement) => {
  const cmEditor = must(
    container.querySelector('.raw-code-editor .cm-editor') as HTMLElement | null,
    '.cm-editor',
  );
  return must(EditorView.findFromDOM(cmEditor), 'EditorView');
};

beforeEach(() => {
  setNavigatorLanguages(['en-US']);
  document.title = 'MCP Gateway';
});

afterEach(async () => {
  await cleanupDom();
  setNavigatorLanguages(defaultLanguages);
  document.documentElement.lang = '';
});

describe('RawConfig CodeMirror 6 DOM integration (AttachCodeMirror)', () => {
  test('mounts CodeMirror with configText, syncs edits, runs debounced validation (ok, issue + Line N jump, syntax error, oversized, bridge error), and updates aria-invalid', async () => {
    const initialText = makeConfigText({
      bear: { command: '/usr/bin/env', args: ['bear'] },
    });
    let validateMode: 'ok' | 'issue' | 'reject' = 'ok';
    const mockBundle = createMockAppClient(
      makeSnapshot({ gateway: { configText: initialText, revision: DEFAULT_REVISION } }),
      {
        validateConfig: async (params) => {
          mockBundle.calls.validateConfig.push(params);
          if (validateMode === 'reject') {
            throw new Error('Bridge validation offline');
          }
          if (validateMode === 'issue') {
            const portIndex = params.text.indexOf('"port"');
            return {
              ok: true,
              value: {
                issue: {
                  message: 'Port must be between 1 and 65535.',
                  offset: portIndex >= 0 ? portIndex : 20,
                },
              },
            };
          }
          return { ok: true, value: { issue: null } };
        },
      },
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.config') }));
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });
    const cmView = getCodeMirrorView(view.container);
    expect(cmView.state.doc.toString()).toBe(initialText);

    const saveButton = () =>
      view.getByRole('button', {
        name: t('raw.save', { filename: 'mcp.json' }),
      }) as HTMLButtonElement;
    const resetButton = () =>
      view.getByRole('button', { name: t('raw.reset') }) as HTMLButtonElement;
    const rawFeedback = () =>
      must(
        view.container.querySelector('.raw-panel [role="status"]') as HTMLElement | null,
        'raw feedback',
      );

    // Clean initial document validates after 300ms debounce, reports checked, keeps Save/Reset disabled.
    await waitFor(() => {
      expect(rawFeedback().textContent).toBe(t('raw.checked'));
    });
    expect(saveButton().disabled).toBe(true);
    expect(resetButton().disabled).toBe(true);

    // 1. CodeMirror edit marks dirty (echo suppressed without destroying editor), validates ok, enables Save.
    const editedValidText = makeConfigText(
      { bear: { command: '/usr/bin/env', args: ['bear'] } },
      { port: 9090 },
    );
    cmView.dispatch({
      changes: { from: 0, to: cmView.state.doc.length, insert: editedValidText },
    });
    await flushDom();
    expect(resetButton().disabled).toBe(false);
    expect(getCodeMirrorView(view.container)).toBe(cmView);

    await waitFor(() => {
      expect(mockBundle.calls.validateConfig.at(-1)?.text).toBe(editedValidText);
      expect(rawFeedback().textContent).toBe(t('raw.checked'));
    });
    expect(saveButton().disabled).toBe(false);

    // 2. Validation issue with offset shows issue message, sets aria-invalid, disables Save, and Line N jumps selection.
    validateMode = 'issue';
    const portIssueText = makeConfigText({}, { port: 99999 });
    cmView.dispatch({
      changes: { from: 0, to: cmView.state.doc.length, insert: portIssueText },
    });

    await waitFor(() => {
      expect(rawFeedback().textContent).toContain('Port must be between 1 and 65535.');
    });
    expect(saveButton().disabled).toBe(true);
    expect(cmView.contentDOM.getAttribute('aria-invalid')).toBe('true');

    const lineJumpBtn = view.getByRole('button', { name: /^Line \d+$/ });
    fireEvent.click(lineJumpBtn);
    await flushDom();
    const targetLineNumber = Number(lineJumpBtn.textContent?.replace('Line ', ''));
    expect(cmView.state.doc.lineAt(cmView.state.selection.main.anchor).number).toBe(
      targetLineNumber,
    );

    // 3. Local JSON syntax error reports issue without calling validateConfig.
    const callsBeforeSyntaxError = mockBundle.calls.validateConfig.length;
    cmView.dispatch({
      changes: { from: 0, to: cmView.state.doc.length, insert: '{' },
    });

    await waitFor(() => {
      expect(rawFeedback().textContent).toContain('line 1');
    });
    expect(mockBundle.calls.validateConfig.length).toBe(callsBeforeSyntaxError);
    expect(saveButton().disabled).toBe(true);
    expect(cmView.contentDOM.getAttribute('aria-invalid')).toBe('true');

    // 4. Draft exceeding MAX_CONFIG_BYTES reports CONFIG_TOO_LARGE without calling validateConfig.
    const oversizedText = `"${'x'.repeat(MAX_CONFIG_BYTES + 16)}"`;
    cmView.dispatch({
      changes: { from: 0, to: cmView.state.doc.length, insert: oversizedText },
    });
    await waitFor(() => {
      expect(rawFeedback().textContent).toBe(CONFIG_TOO_LARGE);
    });
    expect(mockBundle.calls.validateConfig.length).toBe(callsBeforeSyntaxError);
    expect(saveButton().disabled).toBe(true);

    // 5. Bridge rejection displays checkUnavailable while keeping Save enabled.
    validateMode = 'reject';
    const bridgeFallbackText = makeConfigText({}, { port: 8899 });
    cmView.dispatch({
      changes: { from: 0, to: cmView.state.doc.length, insert: bridgeFallbackText },
    });
    await waitFor(() => {
      expect(rawFeedback().textContent).toBe(t('raw.checkUnavailable'));
    });
    expect(saveButton().disabled).toBe(false);
  });

  test('Format, Reset, Save, and Schema reference popover', async () => {
    const compactJson = `{"gateway":{"host":"127.0.0.1","port":3333,"token":"${'a'.repeat(32)}"},"mcpServers":{}}`;
    const mockBundle = createMockAppClient(
      makeSnapshot({ gateway: { configText: compactJson, revision: DEFAULT_REVISION } }),
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.config') }));
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });
    const cmView = getCodeMirrorView(view.container);
    expect(cmView.state.doc.toString()).toBe(compactJson);

    // Schema reference popover toggles open and closed.
    const schemaBtn = view.getByRole('button', { name: 'Schema reference' });
    expect(schemaBtn.getAttribute('aria-expanded')).toBe('false');
    expect(view.container.querySelector('.schema-popover') === null).toBe(true);
    expect(getCodeMirrorView(view.container)).toBe(cmView);

    fireEvent.click(schemaBtn);
    await flushDom();
    expect(schemaBtn.getAttribute('aria-expanded')).toBe('true');
    expect(view.container.querySelector('.schema-popover')?.textContent).toContain(t('raw.intro'));

    fireEvent.click(schemaBtn);
    await flushDom();
    expect(schemaBtn.getAttribute('aria-expanded')).toBe('false');
    expect(view.container.querySelector('.schema-popover') === null).toBe(true);

    // Format reformats compact JSON with 2-space indentation and enables Reset.
    fireEvent.click(view.getByRole('button', { name: t('raw.format') }));
    await waitFor(() => {
      expect(cmView.state.doc.toString()).toContain('\n  "gateway": {\n    "host": "127.0.0.1"');
    });
    const formattedText = cmView.state.doc.toString();
    const resetBtn = view.getByRole('button', { name: t('raw.reset') }) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);

    // Reset confirms discard and restores clean on-disk text.
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(mockBundle.calls.confirmDiscard).toBe(1);
      expect(cmView.state.doc.toString()).toBe(compactJson);
    });
    expect(resetBtn.disabled).toBe(true);

    // Format again, wait for debounced validation, and Save via client.saveConfig.
    fireEvent.click(view.getByRole('button', { name: t('raw.format') }));
    const saveBtn = view.getByRole('button', {
      name: t('raw.save', { filename: 'mcp.json' }),
    }) as HTMLButtonElement;
    await waitFor(() => {
      expect(saveBtn.disabled).toBe(false);
    });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(mockBundle.calls.saveConfig).toHaveLength(1);
    });
    expect(mockBundle.calls.saveConfig[0]?.text).toBe(formattedText);
  });

  test('preserves concatenated text, cursor offset, and undo history across rapid synchronous CodeMirror edits', async () => {
    const initialJson = JSON.stringify(
      {
        gateway: { host: '127.0.0.1', port: 8787, token: 'a'.repeat(64) },
        mcpServers: {
          demo: { command: '/usr/bin/env', args: ['hello'] },
        },
      },
      null,
      2,
    );
    const mockBundle = createMockAppClient(
      makeSnapshot({ gateway: { configText: initialJson, revision: DEFAULT_REVISION } }),
    );
    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.config') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });

    const cmView = getCodeMirrorView(view.container);
    const insertAt = initialJson.indexOf('"hello"') + '"hello'.length;
    expect(insertAt).toBeGreaterThan(0);

    // Dispatch multiple synchronous CodeMirror transactions back-to-back before awaiting flush.
    cmView.dispatch({
      changes: { from: insertAt, insert: '-one' },
      selection: { anchor: insertAt + 4 },
    });
    cmView.dispatch({
      changes: { from: insertAt + 4, insert: '-two' },
      selection: { anchor: insertAt + 8 },
    });
    cmView.dispatch({
      changes: { from: insertAt + 8, insert: '-three' },
      selection: { anchor: insertAt + 14 },
    });

    await flushDom();
    await flushDom();

    const expectedText = initialJson.replace('"hello"', '"hello-one-two-three"');
    const expectedCursor = insertAt + 14;

    expect(cmView.state.doc.toString()).toBe(expectedText);
    expect(cmView.state.selection.main.head).toBe(expectedCursor);
    expect(undoDepth(cmView.state)).toBeGreaterThanOrEqual(1);

    // AppView reflects dirty state (Reset button enabled) and would save the concatenated text.
    const resetBtn = view.getByRole('button', { name: t('raw.reset') }) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);

    // Undo cleanly reverts edits in CodeMirror.
    expect(undo(cmView)).toBe(true);
    await flushDom();
    expect(cmView.state.doc.toString()).not.toBe(expectedText);
    expect(cmView.state.doc.toString()).toBe(initialJson);
  });
});

describe('AppView DOM shell, native <dialog> focus restoration, and modal arbitration', () => {
  test('renders connecting state while snapshot loads, switches Overview/Settings/Logs tabs, and opens RawConfig from ConfigBlockerBar', async () => {
    const pendingSnapshot = deferred<AppResult<AppSnapshot>>();
    const mockBundle = createMockAppClient(makeSnapshot(), {
      snapshot: () => pendingSnapshot.promise,
    });

    const view = await mountApp(mockBundle.client);

    expect(view.getByText(t('app.connecting'))).toBeTruthy();
    expect(view.getByText(t('shell.network.loading'))).toBeTruthy();

    pendingSnapshot.resolve({
      ok: true,
      value: makeSnapshot({
        gateway: {
          configText: '{ invalid json',
          network: null,
          configError: {
            occurrenceId: 'cfg-err-1',
            code: 'InvalidConfig',
            message: 'Malformed JSON',
          },
        },
      }),
    });

    await waitFor(() => {
      expect(view.getByRole('alert').textContent).toContain('Malformed JSON');
    });
    expect(view.container.querySelector('main')?.getAttribute('data-tab')).toBe('overview');
    expect(document.documentElement.lang).toBe('en-US');

    // Clicking Raw Configuration on ConfigBlockerBar switches to the Config tab.
    fireEvent.click(view.getByRole('button', { name: t('raw.title') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
    expect(view.container.querySelector('main')?.getAttribute('data-tab')).toBe('config');
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });

    // Navigate via sidebar buttons to Logs and back to Overview.
    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.logs') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.logs') });
    expect(view.container.querySelector('main')?.getAttribute('data-tab')).toBe('logs');

    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.overview') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    expect(view.container.querySelector('main')?.getAttribute('data-tab')).toBe('overview');
  });

  test('keeps a dismissed operationalError hidden across tab switches', async () => {
    const mockBundle = createMockAppClient(
      makeSnapshot({
        gateway: {
          operationalError: {
            occurrenceId: 'op-tab-1',
            code: 'ListenerFailure',
            message: 'Port already in use',
          },
        },
      }),
    );

    const view = await mountApp(mockBundle.client);
    await waitFor(() => {
      expect(view.getByRole('alert').textContent).toContain('Port already in use');
    });

    fireEvent.click(
      within(view.getByRole('alert')).getByRole('button', { name: t('common.dismissError') }),
    );
    await waitFor(() => {
      expect(view.queryByRole('alert') === null).toBe(true);
    });

    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.settings') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.settings') });
    expect(view.queryByRole('alert') === null).toBe(true);

    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.overview') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    expect(view.queryByRole('alert') === null).toBe(true);
  });

  test('arbitrates single active modal across KeyMigration and ServerEditor without What’s New or Updates modals, and restores native <dialog> focus', async () => {
    const mockBundle = createMockAppClient(
      makeSnapshot({
        keyReminder: true,
        gateway: {
          keyMigration: { gateway: true, servers: [] },
        },
        update: {
          supported: true,
          phase: 'available',
          availableVersion: '0.10.0',
        },
      }),
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    expect(view.queryByRole('dialog')).toBeNull();
    const fallbackNavButton = view.container.querySelector('[data-fallback-focus="true"]');

    // 1. Opening KeyMigration opens one dialog and restores focus to opener on close.
    const reviewKeysBtn = view.getByRole('button', { name: t('keys.review') }) as HTMLButtonElement;
    reviewKeysBtn.focus();
    fireEvent.click(reviewKeysBtn);
    await view.findByRole('dialog', { name: t('keys.title') });
    expect(view.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(view.getByRole('button', { name: t('common.closeDialog') }));
    await waitFor(() => {
      expect(view.queryByRole('dialog') === null).toBe(true);
    });
    await waitFor(() => {
      expect(document.activeElement === reviewKeysBtn).toBe(true);
    });

    // 4. Opening ServerEditor via menu command with no focused opener restores [data-fallback-focus] on close.
    (document.activeElement as HTMLElement | null)?.blur?.();
    mockBundle.emitMenuCommand('server:add');
    await view.findByRole('dialog', { name: t('editor.addTitle') });
    expect(view.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(view.getByRole('button', { name: t('common.closeDialog') }));
    await waitFor(() => {
      expect(view.queryByRole('dialog') === null).toBe(true);
    });
    await waitFor(() => {
      expect(document.activeElement === fallbackNavButton).toBe(true);
    });
  });

  test('shows an error alert instead of crashing when toggling a Settings switch on an invalid on-disk config with a valid unsaved RawConfig draft', async () => {
    const validDraft = makeConfigText({
      bear: { command: '/usr/bin/env', args: ['bear'] },
    });
    const mockBundle = createMockAppClient(
      makeSnapshot({
        gateway: {
          configText: '{ invalid json',
          configError: {
            occurrenceId: 'cfg-invalid-1',
            code: 'InvalidConfig',
            message: 'Malformed JSON',
          },
        },
      }),
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.config') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });
    const cmView = getCodeMirrorView(view.container);
    cmView.dispatch({
      changes: { from: 0, to: cmView.state.doc.length, insert: validDraft },
    });

    // Wait for the draft to reach the model (Config nav shows the unsaved dot) before switching tabs.
    await waitFor(() => {
      expect(view.container.querySelector('nav .bg-mac-orange') !== null).toBe(true);
    });

    // Wait for Settings switches to render from the valid unsaved draft
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.settings') }));
    const autoStartSwitch = (await view.findByRole('switch', {
      name: new RegExp(t('settings.autoStart')),
    })) as HTMLButtonElement;
    fireEvent.click(autoStartSwitch);

    await waitFor(() => {
      const alerts = view.getAllByRole('alert');
      expect(alerts.some((node) => (node.textContent ?? '').length > 0)).toBe(true);
    });
    expect(view.container.querySelector('main[data-tab="settings"]') !== null).toBe(true);
    expect(mockBundle.calls.saveConfig).toHaveLength(0);
  });

  test('resets ServerEditorView inputs cleanly when server:add arrives while editing an existing server', async () => {
    const initialText = makeConfigText({
      bear: { command: '/usr/bin/bear', args: ['--mcp'] },
    });
    const mockBundle = createMockAppClient(
      makeSnapshot({
        gateway: { configText: initialText, revision: DEFAULT_REVISION },
      }),
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    fireEvent.click(view.getByRole('button', { name: t('common.editServer') }));
    await view.findByRole('dialog', { name: t('common.editServer') });

    const nameInput = view.getByLabelText(t('editor.name')) as HTMLInputElement;
    expect(nameInput.value).toBe('bear');
    fireEvent.input(nameInput, { target: { value: 'bear-edited' } });
    await flushDom();
    expect(nameInput.value).toBe('bear-edited');

    mockBundle.emitMenuCommand('server:add');
    await view.findByRole('dialog', { name: t('editor.addTitle') });

    const freshNameInput = view.getByLabelText(t('editor.name')) as HTMLInputElement;
    const freshCommandInput = view.getByLabelText(t('editor.command')) as HTMLInputElement;
    expect(freshNameInput.value).toBe('');
    expect(freshCommandInput.value).toBe('');

    fireEvent.input(freshNameInput, { target: { value: 'notes' } });
    fireEvent.input(freshCommandInput, { target: { value: '/usr/bin/notes' } });
    await flushDom();
    fireEvent.click(view.getByRole('button', { name: t('editor.apply') }));

    await waitFor(() => {
      expect(mockBundle.calls.saveConfig).toHaveLength(1);
    });
    const saved = JSON.parse(mockBundle.calls.saveConfig[0]?.text ?? '{}') as {
      mcpServers?: Record<string, { command?: string }>;
    };
    expect(saved.mcpServers?.bear?.command).toBe('/usr/bin/bear');
    expect(saved.mcpServers?.notes?.command).toBe('/usr/bin/notes');
  });

  test('prompts confirmDiscard on update restart when RawConfig is dirty and respects cancel vs confirm', async () => {
    const initialText = makeConfigText({});
    let confirmResult = false;
    const mockBundle = createMockAppClient(
      makeSnapshot({
        gateway: { configText: initialText, revision: DEFAULT_REVISION },
        update: {
          supported: true,
          phase: 'ready',
          availableVersion: '0.10.0',
        },
      }),
      {
        confirmDiscard: async () => {
          mockBundle.calls.confirmDiscard += 1;
          return { ok: true, value: confirmResult };
        },
      },
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    // Edit raw config so doc becomes dirty
    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.config') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });
    const cmView = getCodeMirrorView(view.container);
    const dirtyText = makeConfigText({}, { port: 9191 });
    cmView.dispatch({
      changes: { from: 0, to: cmView.state.doc.length, insert: dirtyText },
    });
    await flushDom();

    // Switch to Updates tab while RawConfig is dirty -> cancel discard keeps draft and does not call updatesRestart
    fireEvent.click(within(nav).getByRole('button', { name: new RegExp(t('shell.tab.updates')) }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.updates') });
    const restartBtn = view.getByRole('button', {
      name: t('updates.relaunchButton'),
    }) as HTMLButtonElement;
    fireEvent.click(restartBtn);
    await waitFor(() => {
      expect(mockBundle.calls.confirmDiscard).toBe(1);
    });
    await flushDom();
    expect(mockBundle.calls.updatesRestart).toBe(0);

    // Confirm discard triggers updatesRestart
    confirmResult = true;
    fireEvent.click(restartBtn);
    await waitFor(() => {
      expect(mockBundle.calls.confirmDiscard).toBe(2);
      expect(mockBundle.calls.updatesRestart).toBe(1);
    });
  });

  test('AppRoot renders its role="alert" fallback on AppView failure and remounts AppView when Retry is clicked', async () => {
    const mockBundle = createMockAppClient(makeSnapshot());
    let attempts = 0;
    const envLayer = Layer.mergeAll(
      GatewayRpc.live(mockBundle.client, {
        onSnapshotChanged: mockBundle.client.onSnapshotChanged,
        onMenuCommand: mockBundle.client.onMenuCommand,
      }),
      WindowEnv.test({
        initialLanguages: () =>
          Effect.suspend(() => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.die(new Error('Simulated AppView bootstrap defect'));
            }
            return Effect.succeed(['en-US']);
          }),
      }),
    );
    const runtimeLayer = Layer.mergeAll(envLayer, AppLiveLayers.pipe(Layer.provide(envLayer)));
    const view = await mountEffectView(AppRoot, {}, runtimeLayer);

    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain('Something went wrong');

    fireEvent.click(view.getByRole('button', { name: 'Retry' }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    await waitFor(() => {
      expect(attempts).toBe(2);
    });
  });

  test('alertClasses uses flex layout and text-mac-label without conflicting grid/gap/text-mac-red tokens', () => {
    for (const kind of ['error', 'warning', 'success'] as const) {
      const tokens = alertClasses(kind).split(/\s+/);
      expect(tokens).toContain('flex');
      expect(tokens).toContain('items-center');
      expect(tokens).toContain('gap-2.5');
      expect(tokens).toContain('text-mac-label');
      expect(tokens).not.toContain('grid');
      expect(tokens).not.toContain('gap-0.5');
      expect(tokens).not.toContain('text-mac-red');
    }
  });

  test('omits dangling label[for] references and wires aria-describedby only to rendered help elements across SettingsView and ServerEditorView', async () => {
    const assertValidLabelsAndDescribedBy = (root: HTMLElement) => {
      const labelsWithFor = Array.from(root.querySelectorAll<HTMLLabelElement>('label[for]'));
      for (const label of labelsWithFor) {
        const targetId = label.getAttribute('for');
        expect(targetId).toBeTruthy();
        if (targetId) {
          expect(root.querySelector(`[id="${targetId}"]`) !== null).toBe(true);
        }
      }
      const controls = Array.from(
        root.querySelectorAll<HTMLElement>('input[id], select[id], textarea[id]'),
      );
      for (const control of controls) {
        const id = control.getAttribute('id');
        if (!id) continue;
        const helpEl = root.querySelector(`[id="${id}-help"]`);
        const describedBy = control.getAttribute('aria-describedby');
        if (helpEl) {
          expect(describedBy).toBe(`${id}-help`);
        } else {
          expect(describedBy).toBeNull();
        }
      }
    };

    // 1. Plaintext gateway token + stdio ServerEditor mode
    const plainConfig = makeConfigText({
      bear: { command: '/usr/bin/bear', args: ['--mcp'], env: { FOO: 'bar' } },
    });
    const plainBundle = createMockAppClient(
      makeSnapshot({ gateway: { configText: plainConfig, revision: DEFAULT_REVISION } }),
    );
    const plainView = await mountApp(plainBundle.client);
    await plainView.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    // SettingsView with plaintext token
    const nav = plainView.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.settings') }));
    await plainView.findByRole('heading', { level: 1, name: t('shell.title.settings') });
    expect(
      plainView.container.querySelector('#settings-appearance')?.getAttribute('aria-describedby'),
    ).toBe('settings-appearance-help');
    expect(
      plainView.container.querySelector('#settings-language')?.getAttribute('aria-describedby'),
    ).toBe('settings-language-help');
    fireEvent.click(plainView.getByRole('tab', { name: t('settings.section.networkSecurity') }));
    await flushDom();
    assertValidLabelsAndDescribedBy(plainView.container);
    expect(
      plainView.container.querySelector('#settings-port')?.getAttribute('aria-describedby'),
    ).toBeNull();
    expect(
      plainView.container.querySelector('#settings-address')?.getAttribute('aria-describedby'),
    ).toBe('settings-address-help');

    // ServerEditorView in stdio mode
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.overview') }));
    await plainView.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    const editButtons = plainView.getAllByRole('button', { name: t('common.editServer') });
    fireEvent.click(must(editButtons[0], 'bear edit button'));
    await plainView.findByRole('dialog', { name: t('common.editServer') });
    assertValidLabelsAndDescribedBy(plainView.container);
    expect(plainView.container.querySelector('label[for="server-editor-args"]') === null).toBe(
      true,
    );
    expect(plainView.container.querySelector('label[for="server-editor-env"]') === null).toBe(true);

    fireEvent.click(plainView.getByRole('button', { name: t('common.closeDialog') }));
    await waitFor(() => {
      expect(plainView.queryByRole('dialog') === null).toBe(true);
    });
    await cleanupDom();

    // 2. Stored Keychain tokenRef in both SettingsView and ServerEditorView
    const keychainConfig = JSON.stringify({
      gateway: { host: '127.0.0.1', port: 8787, tokenRef: 'keychain:gateway' },
      mcpServers: {
        vault: { command: '/usr/bin/vault', tokenRef: 'keychain:vault' },
      },
    });
    const kcBundle = createMockAppClient(
      makeSnapshot({ gateway: { configText: keychainConfig, revision: DEFAULT_REVISION } }),
    );
    const kcView = await mountApp(kcBundle.client);
    await kcView.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    // SettingsView stored tokenRef omits label[for="settings-token"]
    const kcNav = kcView.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(kcNav).getByRole('button', { name: t('shell.tab.settings') }));
    await kcView.findByRole('heading', { level: 1, name: t('shell.title.settings') });
    fireEvent.click(kcView.getByRole('tab', { name: t('settings.section.networkSecurity') }));
    await flushDom();
    expect(kcView.container.querySelector('label[for="settings-token"]') === null).toBe(true);
    assertValidLabelsAndDescribedBy(kcView.container);

    // ServerEditorView stored tokenRef omits label[for="server-editor-key-stored"]
    fireEvent.click(within(kcNav).getByRole('button', { name: t('shell.tab.overview') }));
    await kcView.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    fireEvent.click(kcView.getByRole('button', { name: t('common.editServer') }));
    await kcView.findByRole('dialog', { name: t('common.editServer') });
    expect(kcView.container.querySelector('label[for="server-editor-key-stored"]') === null).toBe(
      true,
    );
    assertValidLabelsAndDescribedBy(kcView.container);
  });

  test('shows status dot on Updates tab for available updates and navigates to Updates via tab, footer version, or updates:open without modals', async () => {
    const mockBundle = createMockAppClient(
      makeSnapshot({
        update: {
          supported: true,
          installedVersion: '1.2.0',
          phase: 'idle',
          availableVersion: null,
        },
      }),
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    // 1. When idle, no update dot or sidebar update note renders, version is a plain label, and Updates tab opens changelog.
    expect(view.container.querySelector('[data-updates-dot]')).toBeNull();
    expect(view.container.querySelector('[data-sidebar-version-updates]')).toBeNull();
    expect(view.getByText('v1.2.0')).toBeTruthy();
    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.updates') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.updates') });
    expect(view.queryByRole('dialog')).toBeNull();
    expect(view.container.querySelector('main[data-tab="updates"]')).not.toBeNull();
    expect(view.container.querySelector('[data-updates-action]')).not.toBeNull();
    expect(view.container.querySelector('[data-updates-changelog="1.2.0"]')).not.toBeNull();

    // 2. Automatically check and download updates lives in Settings -> Preferences, and Updates tab opens with no modal.
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.settings') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.settings') });
    expect(view.container.querySelector('#updates-automatic')).not.toBeNull();

    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.updates') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.updates') });
    expect(view.container.querySelector('#updates-automatic')).toBeNull();
    expect(view.container.querySelector('[data-updates-action]')).not.toBeNull();

    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.overview') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    mockBundle.emitMenuCommand('updates:open');
    await view.findByRole('heading', { level: 1, name: t('shell.title.updates') });
    expect(view.queryByRole('dialog')).toBeNull();

    // 3. When an update is available, a status dot appears on the Updates nav tab (no sidebar note).
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.overview') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    mockBundle.emitSnapshot(
      makeSnapshot({
        update: {
          supported: true,
          installedVersion: '1.2.0',
          phase: 'available',
          availableVersion: '1.3.0',
        },
      }),
    );
    await waitFor(() => {
      expect(view.container.querySelector('[data-updates-dot="available"]')).not.toBeNull();
    });
    expect(view.container.querySelector('.sidebar-updates')).toBeNull();
    fireEvent.click(within(nav).getByRole('button', { name: new RegExp(t('shell.tab.updates')) }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.updates') });
    expect(view.queryByRole('dialog')).toBeNull();
    expect(view.container.querySelector('main[data-tab="updates"]')).not.toBeNull();
  });

  test('shell marks titlebar and sidebar with native drag attributes without Electrobun drag classes', async () => {
    const mockBundle = createMockAppClient(
      makeSnapshot({
        update: {
          supported: true,
          phase: 'available',
          availableVersion: '0.10.0',
        },
      }),
    );
    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    expect(view.container.querySelector('.electrobun-webkit-app-region-drag')).toBeNull();
    expect(view.container.querySelector('.electrobun-webkit-app-region-no-drag')).toBeNull();

    const titlebar = must(view.container.querySelector('.window-titlebar'), '.window-titlebar');
    const sidebar = must(view.container.querySelector('.sidebar'), '.sidebar');
    const brandText = must(
      view.container.querySelector('.brand span:last-child')?.firstChild,
      'brand text',
    );
    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    const navButton = within(nav).getByRole('button', { name: t('shell.tab.overview') });
    const updatesDot = must(
      view.container.querySelector('[data-updates-dot="available"]'),
      '[data-updates-dot="available"]',
    );
    const main = must(view.container.querySelector('main'), 'main');

    expect(isWindowDragTarget(titlebar)).toBe(true);
    expect(isWindowDragTarget(sidebar)).toBe(true);
    expect(isWindowDragTarget(brandText)).toBe(true);
    expect(isWindowDragTarget(nav)).toBe(false);
    expect(isWindowDragTarget(navButton)).toBe(false);
    expect(isWindowDragTarget(updatesDot)).toBe(false);
    expect(isWindowDragTarget(main)).toBe(false);
    expect(isWindowDragTarget(null)).toBe(false);
  });
});

describe('AppView subscriptions, view branches, and child onEmit DOM wiring', () => {
  test('handles live snapshot pushes, menu-command navigation/clean reload, and system-appearance matchMedia subscription lifecycle', async () => {
    const origMatchMedia = window.matchMedia;
    let prefersDark = false;
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    let addCalls = 0;
    let removeCalls = 0;

    window.matchMedia = ((query: string) =>
      ({
        matches: query.includes('dark') ? prefersDark : false,
        media: query,
        onchange: null,
        addEventListener: (_type: string, fn: (e: MediaQueryListEvent) => void) => {
          addCalls += 1;
          listeners.add(fn);
        },
        removeEventListener: (_type: string, fn: (e: MediaQueryListEvent) => void) => {
          removeCalls += 1;
          listeners.delete(fn);
        },
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true,
      }) as unknown as MediaQueryList) as typeof window.matchMedia;

    try {
      let snapshotCalls = 0;
      const initialSnap = makeSnapshot({
        appearance: 'system',
        gateway: {
          running: false,
          revision: DEFAULT_REVISION,
          configText: makeConfigText({ bear: { command: '/usr/bin/bear' } }),
        },
      });
      const mockBundle = createMockAppClient(initialSnap, {
        snapshot: async () => {
          snapshotCalls += 1;
          return {
            ok: true,
            value:
              snapshotCalls === 1
                ? initialSnap
                : makeSnapshot({
                    appearance: 'system',
                    gateway: {
                      running: true,
                      revision: SECOND_REVISION,
                      configText: makeConfigText({ bear: { command: '/usr/bin/bear' } }),
                    },
                  }),
          };
        },
      });

      const view = await mountApp(mockBundle.client);
      await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

      // 1. system-appearance subscription is active while appearance === "system"
      await waitFor(() => {
        expect(addCalls).toBeGreaterThanOrEqual(1);
        expect(listeners.size).toBe(1);
      });
      expect(document.documentElement.dataset.appearance).toBe('light');

      prefersDark = true;
      for (const listener of listeners) {
        listener({ matches: true } as MediaQueryListEvent);
      }
      await waitFor(() => {
        expect(document.documentElement.dataset.appearance).toBe('dark');
      });

      prefersDark = false;
      for (const listener of listeners) {
        listener({ matches: false } as MediaQueryListEvent);
      }
      await waitFor(() => {
        expect(document.documentElement.dataset.appearance).toBe('light');
      });

      // 2. External emitSnapshot updates DOM live and tears down system-appearance when switching to "dark"
      mockBundle.emitSnapshot(
        makeSnapshot({
          appearance: 'dark',
          gateway: {
            running: true,
            revision: SECOND_REVISION,
            configText: makeConfigText({ bear: { command: '/usr/bin/bear' } }),
          },
        }),
      );
      await waitFor(() => {
        expect(view.getByRole('button', { name: t('common.stopGateway') })).toBeTruthy();
        expect(document.documentElement.dataset.appearance).toBe('dark');
        expect(removeCalls).toBeGreaterThanOrEqual(1);
        expect(listeners.size).toBe(0);
      });

      // 3. menu-command tab navigation hides the Overview-only gateway toggle on non-overview tabs and runs clean-doc gateway:reload
      mockBundle.emitMenuCommand('tab:logs');
      await view.findByRole('heading', { level: 1, name: t('shell.title.logs') });
      expect(view.queryByRole('button', { name: t('common.stopGateway') })).toBeNull();

      mockBundle.emitMenuCommand('tab:settings');
      await view.findByRole('heading', { level: 1, name: t('shell.title.settings') });
      expect(view.queryByRole('button', { name: t('common.stopGateway') })).toBeNull();

      mockBundle.emitMenuCommand('tab:updates');
      await view.findByRole('heading', { level: 1, name: t('shell.title.updates') });
      expect(view.queryByRole('button', { name: t('common.stopGateway') })).toBeNull();

      mockBundle.emitMenuCommand('tab:raw-config');
      await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
      await waitFor(() => {
        expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
      });

      mockBundle.emitMenuCommand('tab:overview');
      await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

      const callsBeforeReload = snapshotCalls;
      mockBundle.emitMenuCommand('gateway:reload');
      await waitFor(() => {
        expect(snapshotCalls).toBe(callsBeforeReload + 1);
      });
      expect(mockBundle.calls.confirmDiscard).toBe(0);
    } finally {
      window.matchMedia = origMatchMedia;
      delete document.documentElement.dataset.appearance;
    }
  });

  test('renders LogsView while snapshot is still loading, disables fieldset while busy, and guards Updates modal when unsupported/restarting/updateBusy', async () => {
    const pendingSnapshot = deferred<AppResult<AppSnapshot>>();
    const pendingStart = deferred<AppResult<AppSnapshot>>();
    const pendingCheck = deferred<AppResult<AppSnapshot['update']>>();
    let startCalls = 0;
    const loadedSnap = makeSnapshot({
      gateway: {
        running: false,
        revision: DEFAULT_REVISION,
        configText: makeConfigText({
          liveErr: { command: '/usr/bin/live' },
          offlineOn: { command: '/usr/bin/offline' },
          offlineOff: { command: '/usr/bin/disabled', disabled: true },
        }),
        servers: [
          {
            name: 'liveErr',
            status: 'error',
            enabled: true,
            endpoint: '/mcp/liveErr',
            error: { occurrenceId: 'srv-1', code: 'BackendFailure', message: 'Process crashed' },
          },
        ],
      },
      update: { supported: true, phase: 'idle' },
    });

    const mockBundle = createMockAppClient(loadedSnap, {
      snapshot: () => pendingSnapshot.promise,
      start: () => {
        startCalls += 1;
        return pendingStart.promise;
      },
      updatesCheck: () => {
        mockBundle.calls.updatesCheck += 1;
        return pendingCheck.promise;
      },
    });

    try {
      const view = await mountApp(mockBundle.client);
      expect(view.getByText(t('app.connecting'))).toBeTruthy();

      // Switching to Logs while !snapshot renders LogsView instead of connecting spinner
      const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
      fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.logs') }));
      await view.findByRole('heading', { level: 1, name: t('shell.title.logs') });
      expect(view.queryByText(t('app.connecting')) === null).toBe(true);

      // Resolve snapshot and switch back to Overview
      pendingSnapshot.resolve({ ok: true, value: loadedSnap });
      fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.overview') }));
      await view.findByText('Process crashed');

      // Overview server rows: hasLive: false disables copy button; liveError is displayed
      const rows = Array.from(view.container.querySelectorAll('article'));
      expect(rows).toHaveLength(3);
      const liveRow = must(
        rows.find((r) => r.textContent?.includes('liveErr')),
        'liveErr row',
      );
      const offlineRow = must(
        rows.find((r) => r.textContent?.includes('offlineOn')),
        'offlineOn row',
      );
      const disabledRow = must(
        rows.find((r) => r.textContent?.includes('offlineOff')),
        'offlineOff row',
      );
      expect(
        (
          within(liveRow).getByRole('button', {
            name: t('overview.copyClientConfig'),
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
      expect(
        (
          within(offlineRow).getByRole('button', {
            name: t('overview.copyClientConfig'),
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      expect(
        (
          within(disabledRow).getByRole('button', {
            name: t('overview.copyClientConfig'),
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);

      // Starting gateway sets busy -> <fieldset disabled>
      fireEvent.click(view.getByRole('button', { name: t('common.startGateway') }));
      await waitFor(() => {
        expect(startCalls).toBe(1);
        const fieldset = view.container.querySelector(
          'main fieldset',
        ) as HTMLFieldSetElement | null;
        expect(fieldset?.disabled).toBe(true);
      });
      pendingStart.resolve({
        ok: true,
        value: makeSnapshot({
          ...loadedSnap,
          gateway: { ...loadedSnap.gateway, running: true },
        }),
      });
      await waitFor(() => {
        const fieldset = view.container.querySelector(
          'main fieldset',
        ) as HTMLFieldSetElement | null;
        expect(fieldset?.disabled).toBe(false);
      });

      // Updates tab: updateBusy disables Check button while in flight
      mockBundle.emitMenuCommand('updates:open');
      await view.findByRole('heading', { level: 1, name: t('shell.title.updates') });
      expect(view.queryByRole('dialog')).toBeNull();
      const checkBtn = view.getByRole('button', { name: t('updates.check') }) as HTMLButtonElement;
      fireEvent.click(checkBtn);
      await waitFor(() => {
        expect(mockBundle.calls.updatesCheck).toBe(1);
        expect(checkBtn.disabled).toBe(true);
      });

      // Resolving updatesCheck with restarting locks configuration and keeps no modal open
      pendingCheck.resolve({
        ok: true,
        value: { ...loadedSnap.update, phase: 'restarting' },
      });
      await waitFor(() => {
        expect(view.queryByRole('dialog') === null).toBe(true);
        const actionBtn = view.container.querySelector(
          '[data-updates-action]',
        ) as HTMLButtonElement | null;
        expect(actionBtn?.disabled).toBe(true);
        expect(actionBtn?.textContent).toBe(t('updates.restartingButton'));
      });

      // Unsupported updates displays unsupported message inline and disabled Check for Updates button
      mockBundle.emitSnapshot(
        makeSnapshot({
          update: { supported: false, phase: 'idle' },
        }),
      );
      await flushDom();
      mockBundle.emitMenuCommand('updates:open');
      await waitFor(() => {
        expect(view.queryByText(t('updates.unsupported'))).not.toBeNull();
        expect(view.queryByRole('dialog')).toBeNull();
        const unsupBtn = view.container.querySelector(
          '[data-updates-action]',
        ) as HTMLButtonElement | null;
        expect(unsupBtn?.disabled).toBe(true);
        expect(unsupBtn?.textContent).toBe(t('updates.check'));
      });
    } finally {
      pendingSnapshot.resolve({ ok: true, value: loadedSnap });
      pendingStart.resolve({ ok: true, value: loadedSnap });
      pendingCheck.resolve({ ok: true, value: loadedSnap.update });
    }
  });

  test('wires all UpdatesView, KeyMigrationView, and ServerEditorView child emits in DOM', async () => {
    const initialSnap = makeSnapshot({
      keyReminder: true,
      gateway: {
        configText: makeConfigText({}),
        revision: DEFAULT_REVISION,
        keyMigration: { gateway: true, servers: [] },
      },
      update: { supported: true, phase: 'available', availableVersion: '1.2.0' },
    });
    const mockBundle = createMockAppClient(initialSnap, {
      updatesCheck: async () => {
        mockBundle.calls.updatesCheck += 1;
        return { ok: false, error: { code: 'NetError', message: 'Offline' } };
      },
      updatesInstall: async () => {
        mockBundle.calls.updatesInstall += 1;
        return { ok: true, value: { ...initialSnap.update, phase: 'ready' } };
      },
    });

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    // 1. Toggle automatic updates in Settings -> Preferences, then exercise Updates tab header button (Check -> Download -> Relaunch)
    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.settings') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.settings') });
    const autoSwitch = must(
      view.container.querySelector('#updates-automatic') as HTMLElement | null,
      '#updates-automatic',
    );
    fireEvent.click(autoSwitch);
    await waitFor(() => {
      expect(mockBundle.calls.updatesSetAutomatic).toEqual([{ automatic: false }]);
    });

    // Switch to Updates tab: available -> Download Update -> ready -> Relaunch
    mockBundle.emitMenuCommand('updates:open');
    await view.findByRole('heading', { level: 1, name: t('shell.title.updates') });
    expect(view.queryByRole('dialog')).toBeNull();
    const updatesMain = must(view.container.querySelector('main'), 'updates main');

    // Trigger error via updatesCheck when phase is idle/error -> DismissError
    mockBundle.emitSnapshot({
      ...initialSnap,
      update: { ...initialSnap.update, phase: 'idle', availableVersion: null },
    });
    await waitFor(() => {
      expect(
        within(updatesMain).queryByRole('button', { name: t('updates.check') }),
      ).not.toBeNull();
    });
    fireEvent.click(within(updatesMain).getByRole('button', { name: t('updates.check') }));
    await waitFor(() => {
      expect(within(updatesMain).getByRole('alert').textContent).toContain('Offline');
    });
    fireEvent.click(
      within(within(updatesMain).getByRole('alert')).getByRole('button', {
        name: t('common.dismissError'),
      }),
    );
    await waitFor(() => {
      expect(within(updatesMain).queryByRole('alert') === null).toBe(true);
    });

    // Restore available phase -> Download Update -> ready -> Relaunch
    mockBundle.emitSnapshot(initialSnap);
    await waitFor(() => {
      expect(
        within(updatesMain).queryByRole('button', { name: t('updates.downloadButton') }),
      ).not.toBeNull();
    });
    fireEvent.click(within(updatesMain).getByRole('button', { name: t('updates.downloadButton') }));
    await waitFor(() => {
      expect(mockBundle.calls.updatesInstall).toBe(1);
      expect(
        within(updatesMain).getByText(t('updates.status.readyVersion', { version: '1.2.0' })),
      ).toBeTruthy();
      expect(
        (
          within(updatesMain).getByRole('button', {
            name: t('updates.relaunchButton'),
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });
    fireEvent.click(
      within(updatesMain).getByRole('button', { name: t('updates.viewFullChangelog') }),
    );
    await waitFor(() => {
      expect(mockBundle.calls.openSocialLink).toContainEqual({ target: 'changelog' });
    });

    fireEvent.click(within(updatesMain).getByRole('button', { name: t('updates.relaunchButton') }));
    await waitFor(() => {
      expect(mockBundle.calls.updatesRestart).toBe(1);
    });

    // Return to Overview for KeyMigration and ServerEditor modal wiring checks
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.overview') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    // 2. KeyMigrationView emits: Continue -> Move -> Done, then Keep keys in file
    fireEvent.click(view.getByRole('button', { name: t('keys.review') }));
    const kmDialog = await view.findByRole('dialog', { name: t('keys.title') });
    fireEvent.click(within(kmDialog).getByRole('button', { name: t('keys.continue') }));
    await within(kmDialog).findByRole('button', { name: t('keys.moveOne') });
    fireEvent.click(within(kmDialog).getByRole('button', { name: t('keys.moveOne') }));
    await waitFor(() => {
      expect(mockBundle.calls.migrateKeys).toHaveLength(1);
      expect(within(kmDialog).getByRole('status').textContent).toContain(t('keys.moved'));
    });
    fireEvent.click(within(kmDialog).getByRole('button', { name: t('keys.done') }));
    await waitFor(() => {
      expect(view.queryByRole('dialog') === null).toBe(true);
    });

    // Reopen KeyMigration -> Keep keys in file calls dismissKeyReminder
    fireEvent.click(view.getByRole('button', { name: t('keys.review') }));
    const kmDialog2 = await view.findByRole('dialog', { name: t('keys.title') });
    fireEvent.click(within(kmDialog2).getByRole('button', { name: t('keys.keep') }));
    await waitFor(() => {
      expect(mockBundle.calls.dismissKeyReminder).toBe(1);
      expect(view.queryByRole('dialog') === null).toBe(true);
    });

    // 3. Overview Bear preset -> ServerEditorView empty custom key submit -> editorError alert -> DismissedEditorError -> Close
    fireEvent.click(view.getByRole('button', { name: t('overview.bearPreset') }));
    const editorDialog = await view.findByRole('dialog', { name: t('editor.addTitle') });
    const nameInput = within(editorDialog).getByLabelText(t('editor.name')) as HTMLInputElement;
    expect(nameInput.value).toBe('bear');
    const authSelect = within(editorDialog).getByLabelText(t('editor.auth')) as HTMLSelectElement;
    fireEvent.change(authSelect, { target: { value: 'custom' } });
    await flushDom();
    fireEvent.submit(must(editorDialog.querySelector('form'), 'editor form'));
    await waitFor(() => {
      expect(editorDialog.querySelector('[data-slot="alert"]') !== null).toBe(true);
    });
    const editorAlert = must(
      editorDialog.querySelector('[data-slot="alert"]') as HTMLElement | null,
      'editor alert',
    );
    expect(editorAlert.textContent).toContain(t('app.serverKeyEmpty'));
    fireEvent.click(
      within(editorAlert).getByRole('button', {
        name: t('common.dismissError'),
      }),
    );
    await waitFor(() => {
      expect(editorDialog.querySelector('[data-slot="alert"]') === null).toBe(true);
    });
    fireEvent.click(within(editorDialog).getByRole('button', { name: t('common.closeDialog') }));
    await waitFor(() => {
      expect(view.queryByRole('dialog') === null).toBe(true);
    });
  });

  test('wires OverviewView and SettingsView child emits (toggle/delete/copy-error/key-reminder/start-stop/retryLogin/token-visibility/appearance/language/file-actions)', async () => {
    let stopCalls = 0;
    const initialText = makeConfigText(
      { bear: { command: '/usr/bin/bear' } },
      { launchAtLogin: true },
    );
    const initialSnap = makeSnapshot({
      keyReminder: true,
      login: { supported: true, enabled: false, error: 'Permission needed' },
      language: {
        preference: 'system',
        locale: 'en_US',
        system: 'en_US',
        available: ['en_US', 'de_DE'],
      },
      gateway: {
        running: true,
        configText: initialText,
        revision: DEFAULT_REVISION,
        keyMigration: { gateway: false, servers: ['bear'] },
        servers: [
          {
            name: 'bear',
            status: 'mounted',
            enabled: true,
            endpoint: '/mcp/bear',
            error: null,
          },
        ],
      },
    });
    const mockBundle = createMockAppClient(initialSnap, {
      stop: async () => {
        stopCalls += 1;
        const next = {
          ...initialSnap,
          gateway: { ...initialSnap.gateway, running: false },
        };
        mockBundle.emitSnapshot(next);
        return { ok: true, value: next };
      },
      copyClientConfig: async () => ({
        ok: false,
        error: { code: 'ClipboardError', message: 'Clipboard locked' },
      }),
    });

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    // Overview: Stop server action while running -> saveConfig
    const stopServerButton = view.getByRole('button', { name: t('overview.stop') });
    fireEvent.click(stopServerButton);
    await waitFor(() => {
      expect(mockBundle.calls.saveConfig).toHaveLength(1);
    });

    // Overview: Stop gateway -> server Start button becomes disabled
    fireEvent.click(view.getByRole('button', { name: t('common.stopGateway') }));
    await waitFor(() => {
      expect(stopCalls).toBe(1);
      const startServerButton = view.getByRole('button', {
        name: t('overview.start'),
      }) as HTMLButtonElement;
      expect(startServerButton.disabled).toBe(true);
      expect(startServerButton.title).toBe(t('overview.testStartGateway'));
    });

    // Overview: Dismiss key reminder
    fireEvent.click(view.getByRole('button', { name: t('keys.dismiss') }));
    await waitFor(() => {
      expect(mockBundle.calls.dismissKeyReminder).toBe(1);
    });

    // Overview: Copy client config failure -> ReportedError -> DismissedError
    fireEvent.click(view.getByRole('button', { name: t('overview.copyClientConfig') }));
    await waitFor(() => {
      expect(view.getByRole('alert').textContent).toContain('Clipboard locked');
    });
    fireEvent.click(
      within(view.getByRole('alert')).getByRole('button', { name: t('common.dismissError') }),
    );
    await waitFor(() => {
      expect(view.queryByRole('alert') === null).toBe(true);
    });

    // Overview: Delete server -> confirmDeleteServer -> saveConfig
    fireEvent.click(view.getByRole('button', { name: t('overview.delete', { name: 'bear' }) }));
    await waitFor(() => {
      expect(mockBundle.calls.confirmDeleteServer).toEqual([{ name: 'bear' }]);
      expect(mockBundle.calls.saveConfig).toHaveLength(2);
    });

    // Switch to SettingsView
    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.settings') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.settings') });

    // Settings: retryLogin button rendered & clickable
    fireEvent.click(view.getByRole('button', { name: t('draft.retryLogin') }));
    await waitFor(() => {
      expect(mockBundle.calls.saveConfig).toHaveLength(3);
    });

    // Settings: Show/Hide token toggle in the Network & Security section
    fireEvent.click(view.getByRole('tab', { name: t('settings.section.networkSecurity') }));
    await flushDom();
    const tokenInput = must(
      view.container.querySelector('#settings-token') as HTMLInputElement | null,
      '#settings-token',
    );
    expect(tokenInput.type).toBe('password');
    fireEvent.click(view.getByRole('button', { name: t('settings.showToken') }));
    await waitFor(() => {
      expect(
        (view.container.querySelector('#settings-token') as HTMLInputElement | null)?.type,
      ).toBe('text');
    });

    // Config: Reveal config and open in external editor
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.config') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
    const rawSection = must(
      view.container.querySelector('main fieldset > section.raw-panel') as HTMLElement | null,
      'raw config section',
    );
    fireEvent.click(within(rawSection).getByRole('button', { name: t('raw.showInFinder') }));
    await waitFor(() => {
      expect(mockBundle.calls.revealConfig).toBe(1);
    });

    fireEvent.click(within(rawSection).getByRole('button', { name: t('raw.openInEditor') }));
    await waitFor(() => {
      expect(mockBundle.calls.openConfigInEditor).toBe(1);
    });

    // Back to Settings: Appearance and Language selects (verifies live German translation too)
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.settings') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.settings') });
    fireEvent.click(view.getByRole('tab', { name: t('settings.section.preferences') }));
    await flushDom();
    const appearanceSelect = must(
      view.container.querySelector('#settings-appearance') as HTMLSelectElement | null,
      '#settings-appearance',
    );
    fireEvent.change(appearanceSelect, { target: { value: 'dark' } });
    await waitFor(() => {
      expect(mockBundle.calls.setAppearance).toEqual([{ preference: 'dark' }]);
    });

    const languageSelect = must(
      view.container.querySelector('#settings-language') as HTMLSelectElement | null,
      '#settings-language',
    );
    fireEvent.change(languageSelect, { target: { value: 'de_DE' } });
    await waitFor(() => {
      expect(mockBundle.calls.setLanguage).toEqual([{ preference: 'de_DE' }]);
      expect(document.documentElement.lang).toBe('de-DE');
    });

    // hasMovableKeys button opens KeyMigration modal (now localized in de_DE)
    const tDe = translator('de_DE');
    fireEvent.click(view.getByRole('tab', { name: tDe('settings.section.networkSecurity') }));
    await flushDom();
    fireEvent.click(view.getByRole('button', { name: tDe('keys.title') }));
    await view.findByRole('dialog', { name: tDe('keys.title') });
  });

  test('tracks Config dirty dot and Overview tooltip lock across tabs and clears cleanly on Save, Reset, and confirmed gateway:reload', async () => {
    const initialText = makeConfigText({ bear: { command: '/usr/bin/bear' } }, { port: 8787 });
    const mockBundle = createMockAppClient(
      makeSnapshot({
        gateway: { running: false, configText: initialText, revision: DEFAULT_REVISION },
      }),
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    // Clean start: no amber dot and exact accessible name on Config button.
    expect(nav.querySelector('.bg-mac-orange')).toBeNull();
    expect(nav.querySelector('.sr-only')).toBeNull();
    const cleanConfigTab = within(nav).getByRole('button', { name: t('shell.tab.config') });
    expect(cleanConfigTab.textContent).toBe(t('shell.tab.config'));

    // Edit in Config -> .bg-mac-orange + .sr-only unsavedChanges appear.
    fireEvent.click(cleanConfigTab);
    await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });

    const editedText = makeConfigText({ bear: { command: '/usr/bin/bear' } }, { port: 8899 });
    const cm1 = getCodeMirrorView(view.container);
    cm1.dispatch({ changes: { from: 0, to: cm1.state.doc.length, insert: editedText } });

    await waitFor(() => {
      expect(nav.querySelector('.bg-mac-orange') !== null).toBe(true);
      expect(nav.querySelector('.sr-only')?.textContent).toBe(t('shell.unsavedChanges'));
    });

    // Switch to Overview -> dot stays visible and Start gateway wrapper carries toggle.saveFirst tooltip.
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.overview') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    expect(nav.querySelector('.bg-mac-orange') !== null).toBe(true);
    expect(nav.querySelector('.sr-only')?.textContent).toBe(t('shell.unsavedChanges'));
    const startBtn = view.getByRole('button', {
      name: t('common.startGateway'),
    }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
    expect(startBtn.parentElement?.getAttribute('title')).toBe(t('toggle.saveFirst'));

    // Return to Config, wait for debounced validation, and Save -> clears amber dot & sr-only.
    fireEvent.click(within(nav).getByRole('button', { name: new RegExp(t('shell.tab.config')) }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
    const saveBtn = (await view.findByRole('button', {
      name: t('raw.save', { filename: 'mcp.json' }),
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(saveBtn.disabled).toBe(false);
    });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(nav.querySelector('.bg-mac-orange') === null).toBe(true);
      expect(nav.querySelector('.sr-only') === null).toBe(true);
    });

    // Edit again and Reset + confirmDiscard -> clears amber dot & sr-only.
    const cm2 = getCodeMirrorView(view.container);
    cm2.dispatch({
      changes: {
        from: 0,
        to: cm2.state.doc.length,
        insert: makeConfigText({ bear: { command: '/usr/bin/bear' } }, { port: 8900 }),
      },
    });
    await waitFor(() => {
      expect(nav.querySelector('.bg-mac-orange') !== null).toBe(true);
    });
    fireEvent.click(view.getByRole('button', { name: t('raw.reset') }));
    await waitFor(() => {
      expect(nav.querySelector('.bg-mac-orange') === null).toBe(true);
      expect(nav.querySelector('.sr-only') === null).toBe(true);
    });

    // Edit again and emit gateway:reload with confirmDiscard -> clears amber dot & sr-only.
    const cm3 = getCodeMirrorView(view.container);
    cm3.dispatch({
      changes: {
        from: 0,
        to: cm3.state.doc.length,
        insert: makeConfigText({ bear: { command: '/usr/bin/bear' } }, { port: 8901 }),
      },
    });
    await waitFor(() => {
      expect(nav.querySelector('.bg-mac-orange') !== null).toBe(true);
    });
    mockBundle.emitMenuCommand('gateway:reload');
    await waitFor(() => {
      expect(nav.querySelector('.bg-mac-orange') === null).toBe(true);
      expect(nav.querySelector('.sr-only') === null).toBe(true);
    });
  });

  test('renders saveConfig error and operationalError alerts inside section.raw-panel on Config tab and preserves dismissal across tabs', async () => {
    const initialText = makeConfigText({ bear: { command: '/usr/bin/bear' } }, { port: 8787 });
    const mockBundle = createMockAppClient(
      makeSnapshot({ gateway: { configText: initialText, revision: DEFAULT_REVISION } }),
      {
        saveConfig: async (params) => {
          mockBundle.calls.saveConfig.push(params);
          return {
            ok: false,
            error: { code: 'StaleRevision', message: 'Revision changed on disk' },
          };
        },
      },
    );

    const view = await mountApp(mockBundle.client);
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });

    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    fireEvent.click(within(nav).getByRole('button', { name: t('shell.tab.config') }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.config') });
    await waitFor(() => {
      expect(view.container.querySelector('.raw-code-editor .cm-editor') !== null).toBe(true);
    });

    const cmView = getCodeMirrorView(view.container);
    cmView.dispatch({
      changes: {
        from: 0,
        to: cmView.state.doc.length,
        insert: makeConfigText({ bear: { command: '/usr/bin/bear' } }, { port: 9123 }),
      },
    });

    const saveBtn = view.getByRole('button', {
      name: t('raw.save', { filename: 'mcp.json' }),
    }) as HTMLButtonElement;
    await waitFor(() => {
      expect(saveBtn.disabled).toBe(false);
    });
    fireEvent.click(saveBtn);

    const rawSection = must(
      view.container.querySelector('section.raw-panel') as HTMLElement | null,
      'section.raw-panel',
    );
    await waitFor(() => {
      const alert = within(rawSection).getByRole('alert');
      expect(alert.textContent).toBe(
        t('operations.saveFailed', { error: 'StaleRevision: Revision changed on disk' }),
      );
    });

    fireEvent.click(
      within(within(rawSection).getByRole('alert')).getByRole('button', {
        name: t('common.dismissError'),
      }),
    );
    await waitFor(() => {
      expect(within(rawSection).queryByRole('alert') === null).toBe(true);
    });

    // Push operationalError snapshot while on Config tab -> renders inside section.raw-panel, dismisses and stays hidden across Settings & Overview.
    mockBundle.emitSnapshot(
      makeSnapshot({
        gateway: {
          configText: initialText,
          revision: DEFAULT_REVISION,
          operationalError: {
            occurrenceId: 'op-cfg-1',
            code: 'ListenerFailure',
            message: 'Port 8787 already in use',
          },
        },
      }),
    );

    await waitFor(() => {
      const opAlert = within(rawSection).getByRole('alert');
      expect(opAlert.textContent).toContain('Port 8787 already in use');
    });

    fireEvent.click(
      within(within(rawSection).getByRole('alert')).getByRole('button', {
        name: t('common.dismissError'),
      }),
    );
    await waitFor(() => {
      expect(within(rawSection).queryByRole('alert') === null).toBe(true);
    });

    fireEvent.click(within(nav).getByRole('button', { name: new RegExp(t('shell.tab.settings')) }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.settings') });
    expect(view.queryByRole('alert')).toBeNull();

    fireEvent.click(within(nav).getByRole('button', { name: new RegExp(t('shell.tab.overview')) }));
    await view.findByRole('heading', { level: 1, name: t('shell.title.overview') });
    expect(view.queryByRole('alert')).toBeNull();
  });
});
