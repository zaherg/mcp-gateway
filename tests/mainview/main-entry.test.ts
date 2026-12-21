import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { join } from 'node:path';

import { BrowserHost, Html } from '@effect/ui/html';
import { Effect, Fiber, Layer, Schema as S } from 'effect';

import { AppRoot } from '@mcp-gateway/mainview/effect-app/AppView';
import { alertClasses } from '@mcp-gateway/mainview/effect-ui';
import { cleanupDom, installDomEnvironment, mountEffectView } from '../helpers/dom';
import { createMockAppClient, makeSnapshot } from '../helpers/mainview';

const mainResolvedPath = Bun.resolveSync('../../src/mainview/main.ts', import.meta.dir);
const bootstrapResolvedPath = join(import.meta.dir, '../../src/mainview/bootstrap.ts');
const rpcResolvedPath = Bun.resolveSync('@mcp-gateway/mainview/rpc', import.meta.dir);

const savedEnv = {
  VITE_APP_NAME: process.env.VITE_APP_NAME,
};

let startWindowDragMock = mock(() => {});
const activeFibers: Array<Fiber.Fiber<unknown, unknown>> = [];

const restoreEnvVar = (key: 'VITE_APP_NAME', value: string | undefined) => {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
};

const setupElectroviewMock = () => {
  startWindowDragMock = mock(() => {});
  const bundle = createMockAppClient(makeSnapshot());

  class MockElectroview {
    readonly rpc: unknown;
    static defineRPC() {
      return {
        request: bundle.client,
        send: { startWindowDrag: startWindowDragMock },
      };
    }
    constructor(options: { rpc: unknown }) {
      this.rpc = options.rpc;
    }
  }

  mock.module('electrobun/view', () => ({
    Electroview: MockElectroview,
  }));
};

const createRootElement = () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  return root;
};

type MountOptions = {
  readonly head?: boolean;
  readonly fallback?: (failure: unknown, h: Html.H<never>) => unknown;
};

const stubMountAndRun = async (run: () => Promise<void>) => {
  let capturedArgs: {
    component: unknown;
    props: unknown;
    target: HTMLElement;
    options: MountOptions;
  } | null = null;

  const mountSpy = spyOn(BrowserHost, 'mount').mockImplementation(((
    component: unknown,
    props: unknown,
    target: HTMLElement,
    options: MountOptions,
  ) => {
    capturedArgs = { component, props, target, options };
    return Layer.empty;
  }) as unknown as typeof BrowserHost.mount);

  const originalRunFork = Effect.runFork;
  const runForkSpy = spyOn(Effect, 'runFork').mockImplementation(((
    effect: Effect.Effect<never>,
  ) => {
    const fiber = originalRunFork(effect);
    activeFibers.push(fiber);
    return fiber;
  }) as unknown as typeof Effect.runFork);

  try {
    await run();
  } finally {
    mountSpy.mockRestore();
    runForkSpy.mockRestore();
  }

  return capturedArgs as {
    component: unknown;
    props: unknown;
    target: HTMLElement;
    options: MountOptions;
  } | null;
};

const bootMainWithStubbedMount = () =>
  stubMountAndRun(async () => {
    delete require.cache[rpcResolvedPath];
    delete require.cache[bootstrapResolvedPath];
    delete require.cache[mainResolvedPath];
    await import(mainResolvedPath);
  });

const bootRendererWithStubbedMount = (env: { appName?: string; dev: boolean }) =>
  stubMountAndRun(async () => {
    delete require.cache[rpcResolvedPath];
    delete require.cache[bootstrapResolvedPath];
    const { bootstrapRenderer } = (await import(bootstrapResolvedPath)) as {
      bootstrapRenderer: (options: { appName?: string; dev: boolean }) => void;
    };
    bootstrapRenderer(env);
  });

describe('renderer entry bootstrap (src/mainview/main.ts)', () => {
  beforeEach(() => {
    installDomEnvironment();
    setupElectroviewMock();
    delete process.env.VITE_APP_NAME;
    document.title = 'Initial Title';
  });

  afterEach(async () => {
    while (activeFibers.length > 0) {
      const fiber = activeFibers.pop();
      if (fiber) {
        await Effect.runPromise(Fiber.interrupt(fiber));
      }
    }
    await cleanupDom();
    restoreEnvVar('VITE_APP_NAME', savedEnv.VITE_APP_NAME);
    delete require.cache[bootstrapResolvedPath];
    delete require.cache[mainResolvedPath];
  });

  test('sets document.title when VITE_APP_NAME is set and leaves it untouched when unset', async () => {
    createRootElement();

    // Unset VITE_APP_NAME leaves existing document.title intact.
    await bootMainWithStubbedMount();
    expect(document.title).toBe('Initial Title');

    // Re-install clean window and set VITE_APP_NAME.
    installDomEnvironment();
    document.title = 'Initial Title';
    createRootElement();
    process.env.VITE_APP_NAME = 'MCP Gateway Dev';
    await bootMainWithStubbedMount();
    expect(document.title).toBe('MCP Gateway Dev');
  });

  test('suppresses contextmenu in capture phase when dev is false and skips suppression when dev is true', async () => {
    createRootElement();
    await bootRendererWithStubbedMount({ dev: false });

    const child = document.createElement('div');
    document.body.appendChild(child);

    let defaultPreventedAtTarget = false;
    child.addEventListener('contextmenu', (e) => {
      // Capture-phase window listener runs BEFORE target listeners.
      defaultPreventedAtTarget = e.defaultPrevented;
    });

    const prodEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    child.dispatchEvent(prodEvent);
    expect(prodEvent.defaultPrevented).toBe(true);
    expect(defaultPreventedAtTarget).toBe(true);

    // When dev is true, contextmenu is NOT suppressed.
    installDomEnvironment();
    createRootElement();
    await bootRendererWithStubbedMount({ dev: true });

    const devChild = document.createElement('div');
    document.body.appendChild(devChild);
    const devEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    devChild.dispatchEvent(devEvent);
    expect(devEvent.defaultPrevented).toBe(false);
  });

  test('window mousedown drag handler enforces all early-return guards and triggers startWindowDrag on valid drag target', async () => {
    createRootElement();
    await bootMainWithStubbedMount();

    const dragRegion = document.createElement('div');
    dragRegion.setAttribute('data-window-drag', 'true');
    const dragChild = document.createElement('span');
    dragRegion.appendChild(dragChild);

    const interactiveBtn = document.createElement('button');
    dragRegion.appendChild(interactiveBtn);

    const nonDragEl = document.createElement('main');
    document.body.append(dragRegion, nonDragEl);

    const dispatchMouseDown = (target: EventTarget, init: MouseEventInit) => {
      const ev = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
        ...init,
      });
      target.dispatchEvent(ev);
      return ev;
    };

    // Guard 1: non-primary button (button !== 0)
    expect(dispatchMouseDown(dragChild, { button: 2 }).defaultPrevented).toBe(false);
    // Guard 2: multi-click (detail !== 1)
    expect(dispatchMouseDown(dragChild, { detail: 2 }).defaultPrevented).toBe(false);
    expect(dispatchMouseDown(dragChild, { detail: 0 }).defaultPrevented).toBe(false);
    // Guard 3: ctrlKey
    expect(dispatchMouseDown(dragChild, { ctrlKey: true }).defaultPrevented).toBe(false);
    // Guard 4: altKey
    expect(dispatchMouseDown(dragChild, { altKey: true }).defaultPrevented).toBe(false);
    // Guard 5: metaKey
    expect(dispatchMouseDown(dragChild, { metaKey: true }).defaultPrevented).toBe(false);
    // Guard 6: !isWindowDragTarget(e.target) (non-drag area and interactive button inside drag region)
    expect(dispatchMouseDown(nonDragEl, {}).defaultPrevented).toBe(false);
    expect(dispatchMouseDown(interactiveBtn, {}).defaultPrevented).toBe(false);

    expect(startWindowDragMock).toHaveBeenCalledTimes(0);

    // Positive path: left single click without modifiers on a drag target.
    const positiveEv = dispatchMouseDown(dragChild, {});
    expect(positiveEv.defaultPrevented).toBe(true);
    expect(startWindowDragMock).toHaveBeenCalledTimes(1);
  });

  test('initializes documentElement.dataset.appearance from matchMedia (dark, light, and absent matchMedia)', async () => {
    // 1. Dark scheme
    createRootElement();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({ matches: query === '(prefers-color-scheme: dark)' }),
    });
    await bootMainWithStubbedMount();
    expect(document.documentElement.dataset.appearance).toBe('dark');

    // 2. Light scheme
    installDomEnvironment();
    createRootElement();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: () => ({ matches: false }),
    });
    await bootMainWithStubbedMount();
    expect(document.documentElement.dataset.appearance).toBe('light');

    // 3. Absent matchMedia -> safe no-op
    installDomEnvironment();
    createRootElement();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    await bootMainWithStubbedMount();
    expect(document.documentElement.dataset.appearance).toBeUndefined();
  });

  test('throws Missing application root. when #root is absent', async () => {
    delete require.cache[rpcResolvedPath];
    delete require.cache[bootstrapResolvedPath];
    delete require.cache[mainResolvedPath];

    await expect(import(mainResolvedPath)).rejects.toThrow('Missing application root.');
  });

  test('mounts AppRoot with head: false and outer fallback alert UI', async () => {
    const root = createRootElement();
    const captured = await bootMainWithStubbedMount();

    expect(captured).not.toBeNull();
    if (!captured) throw new Error('Expected BrowserHost.mount to be called');
    expect(captured.component).toBe(AppRoot);
    expect(captured.props).toEqual({});
    expect(captured.target).toBe(root);
    expect(captured.options.head).toBe(false);
    expect(typeof captured.options.fallback).toBe('function');

    // Render the captured fallback function in a real DOM host and verify its exact markup.
    const FallbackHarness = Html.component({
      name: 'FallbackHarness',
      props: S.Struct({}),
      model: S.Struct({}),
      message: S.Never,
    }).make({
      init: ($) => $.set({}),
      update: {},
      view: (h) => captured.options.fallback?.(new Error('boot crash'), h) as never,
    });

    const view = await mountEffectView(FallbackHarness, {});
    const mainEl = view.container.querySelector('main');
    expect(mainEl?.className).toBe('flex min-h-screen items-center justify-center p-6');

    const alertEl = view.getByRole('alert');
    expect(alertEl.className).toBe(alertClasses('error', 'max-w-md'));
    expect(alertEl.textContent).toBe(
      'Unable to render MCP Gateway. Restart the application to recover.',
    );
  });
});
