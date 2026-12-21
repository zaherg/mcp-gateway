import { BrowserHost } from '@effect/ui/html';
import { Effect, Layer } from 'effect';

import { AppLiveLayers, AppRoot } from '@mcp-gateway/mainview/effect-app/AppView';
import { isWindowDragTarget } from '@mcp-gateway/mainview/effect-app/chrome';
import { GatewayRpc, WindowEnv } from '@mcp-gateway/mainview/effect-app/services';
import { alertClasses } from '@mcp-gateway/mainview/effect-ui';
import {
  client,
  onMenuCommand,
  onSnapshotChanged,
  setUnsavedRawConfigChecker,
  startWindowDrag,
} from '@mcp-gateway/mainview/rpc';

export interface RendererEnv {
  readonly appName?: string | undefined;
  readonly dev: boolean;
}

export const bootstrapRenderer = (env: RendererEnv) => {
  // The renderer shows document.title as the app name; index.html holds the production name.
  if (env.appName) document.title = env.appName;
  // Suppress WKWebView's default Reload / Inspect Element context menu in packaged builds.
  if (!env.dev) window.addEventListener('contextmenu', (e) => e.preventDefault(), true);
  window.addEventListener('mousedown', (e) => {
    if (
      e.button !== 0 ||
      e.detail !== 1 ||
      e.ctrlKey ||
      e.altKey ||
      e.metaKey ||
      !isWindowDragTarget(e.target)
    )
      return;
    e.preventDefault();
    startWindowDrag();
  });
  if (typeof window.matchMedia === 'function') {
    document.documentElement.dataset.appearance = window.matchMedia('(prefers-color-scheme: dark)')
      .matches
      ? 'dark'
      : 'light';
  }

  const root = document.getElementById('root');
  if (!root) throw new Error('Missing application root.');

  const envLayer = Layer.mergeAll(
    GatewayRpc.live(client, { onSnapshotChanged, onMenuCommand, setUnsavedRawConfigChecker }),
    WindowEnv.live,
  );
  const runtimeLayer = Layer.mergeAll(envLayer, AppLiveLayers.pipe(Layer.provide(envLayer)));

  Effect.runFork(
    Layer.launch(
      BrowserHost.mount(AppRoot, {}, root, {
        head: false,
        fallback: (_failure, h) =>
          h.main
            .class('flex min-h-screen items-center justify-center p-6')
            .children(
              h.div
                .attr('role', 'alert')
                .class(alertClasses('error', 'max-w-md'))
                .children('Unable to render MCP Gateway. Restart the application to recover.'),
            ),
      }).pipe(Layer.provide(runtimeLayer)),
    ),
  );
};
