import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing';
import { Locator, TestHost } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Redacted } from 'effect';

import {
  SettingsEvent,
  type SettingsProps,
  SettingsView,
} from '@mcp-gateway/mainview/effect-settings/SettingsView';
import { GatewayMutation } from '@mcp-gateway/mainview/effect-settings/services';
import { translator } from '@mcp-gateway/shared/i18n';

const t = translator('en_US');

const baseSavedConfig: NonNullable<typeof SettingsProps.Type.savedConfig> = {
  host: '127.0.0.1',
  port: 8787,
  allowedPeers: ['192.168.1.0/24'],
  token: Redacted.make('b'.repeat(64)),
  tokenRef: null,
  launchAtLogin: false,
  autoStart: false,
  keepAwake: false,
};

const baseProps: typeof SettingsProps.Type = {
  locale: 'en_US',
  filename: 'mcp.json',
  hasSnapshot: true,
  dirty: false,
  busy: false,
  configurationLocked: false,
  showToken: false,
  error: null,
  operationalError: null,
  revision: 'rev-1',
  appearance: 'system',
  languagePreference: 'system',
  availableLanguages: ['en_US', 'fr_FR'],
  login: { supported: true, enabled: false, error: null },
  retryLogin: false,
  interfaces: [
    { name: 'lo0', address: '127.0.0.1', kind: 'loopback' },
    { name: 'en0', address: '192.168.1.25', kind: 'lan' },
  ],
  hasMovableKeys: true,
  savedConfig: baseSavedConfig,
  lastImport: null,
};

const hasClass = (node: Locator.Node, token: string): boolean =>
  (node.attrs?.class ?? '').split(/\s+/).includes(token);

describe('SettingsView Play tests', () => {
  it.effect(
    'exercises @effect/ui-kit switches, inputs, selects, token generation, and advanced actions',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          error: 'Validation failed',
        });

        yield* play.expect(HtmlLocator.role('alert')).toHaveText('Validation failed');
        yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));

        // @effect/ui-kit Switch controls expose role="switch" and toggle via click.
        yield* play.click(Locator.attr('id', 'settings-switch-launch-at-login'));
        yield* play.click(Locator.attr('id', 'settings-switch-auto-start'));
        yield* play.click(Locator.attr('id', 'settings-switch-keep-awake'));

        // Appearance and language selects.
        yield* play.change(HtmlLocator.label(t('shell.appearanceLabel')), 'dark');
        yield* play.change(HtmlLocator.label(t('shell.languageLabel')), 'fr_FR');

        // Host commits on blur, port commits on Enter, peers preserves ", ,".
        const hostInput = HtmlLocator.label(t('settings.address'));
        yield* play.type(hostInput, '192.168.1.25');
        yield* play.blur(hostInput);

        const portInput = HtmlLocator.label(t('settings.port'));
        yield* play.type(portInput, '9090');
        yield* play.keydown(portInput, 'Enter');

        const peersInput = HtmlLocator.label(t('settings.peers'));
        yield* play.type(peersInput, ', ,');
        yield* play.blur(peersInput);

        // Token visibility toggle, Generate Token, and Move Keys.
        yield* play.click(HtmlLocator.role('button', { name: t('settings.showToken') }));
        yield* play.click(HtmlLocator.role('button', { name: t('settings.generateToken') }));
        yield* play.click(HtmlLocator.role('button', { name: t('keys.title') }));

        // Advanced buttons and import status from updated lastImport prop.
        yield* play.click(HtmlLocator.role('button', { name: t('raw.showInFinder') }));
        yield* play.click(HtmlLocator.role('button', { name: 'Open in External Editor' }));
        yield* play.click(
          HtmlLocator.role('button', { name: 'Import Servers from Claude Desktop / Cursor' }),
        );

        play.root.setProps({
          ...baseProps,
          lastImport: { seq: 1, count: 2 },
        });
        yield* TestHost.settle;
        yield* play
          .expect(HtmlLocator.role('status'))
          .toHaveText('Imported 2 servers from Claude Desktop / Cursor.');

        const tags = play.root.emitted.map((e) => e._tag);
        assert.deepStrictEqual(tags, [
          'DismissedError',
          'CommittedGatewayMutation',
          'CommittedGatewayMutation',
          'CommittedGatewayMutation',
          'ChangedAppearance',
          'ChangedLanguage',
          'CommittedGatewayMutation',
          'CommittedGatewayMutation',
          'CommittedGatewayMutation',
          'ToggledShowToken',
          'CommittedGatewayMutation',
          'RequestedOpenKeyMigration',
          'RequestedRevealConfig',
          'RequestedOpenConfigInEditor',
          'RequestedImportExternalServers',
        ]);

        // Operational error alert dismiss.
        const opPlay = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          operationalError: { code: 'BridgeIO', message: 'Disk full' },
        });
        yield* opPlay.expect(HtmlLocator.role('alert')).toHaveText('BridgeIO: Disk full');
        yield* opPlay.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
        assert.deepStrictEqual(opPlay.root.emitted, [SettingsEvent.DismissedOperationalError()]);
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'renders Keychain tokenRef, needsLoginRetry, and paused state when savedConfig is null',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          login: { supported: true, enabled: false, error: 'Approval required' },
          retryLogin: true,
          hasMovableKeys: false,
          savedConfig: {
            host: '127.0.0.1',
            port: 8787,
            allowedPeers: ['192.168.1.0/24'],
            launchAtLogin: true,
            autoStart: false,
            keepAwake: false,
            token: null,
            tokenRef: 'gateway:default',
          },
        });

        yield* play.expect(Locator.text('Approval required')).toExist();
        yield* play.expect(Locator.text(t('keys.stored'))).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: t('keys.title') })).toBeAbsent();

        yield* play.click(HtmlLocator.role('button', { name: t('draft.retryLogin') }));
        assert.deepStrictEqual(play.root.emitted, [
          SettingsEvent.CommittedGatewayMutation({
            mutation: { _tag: 'SetLaunchAtLogin', value: true },
          }),
        ]);

        // Paused config view.
        const pausedPlay = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          savedConfig: null,
        });
        yield* pausedPlay.expect(Locator.text(t('settings.paused'))).toExist();
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'handles hasSnapshot: false, initialImportSeq suppression, live sync-saved-config resync, and token editing/visibility',
    () =>
      Effect.gen(function* () {
        // 1. hasSnapshot: false renders empty text and no section.
        const emptyPlay = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          hasSnapshot: false,
        });
        yield* emptyPlay.expect(Locator.tag('section')).toBeAbsent();
        assert.strictEqual(emptyPlay.root.text(), '');

        // 2. Pre-existing lastImport is suppressed on mount until seq changes.
        const importPlay = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          lastImport: { seq: 1, count: 2 },
        });
        yield* importPlay.expect(HtmlLocator.role('status')).toBeAbsent();

        importPlay.root.setProps({
          ...baseProps,
          lastImport: { seq: 2, count: 1 },
        });
        yield* TestHost.settle;
        yield* importPlay
          .expect(HtmlLocator.role('status'))
          .toHaveText('Imported 1 server from Claude Desktop / Cursor.');

        // 3. Live sync-saved-config subscription resyncs inputs when savedConfig/revision updates.
        const syncPlay = yield* HtmlPlay.make(SettingsView, baseProps);
        const hostInput = Locator.attr('id', 'settings-address');
        const portInput = Locator.attr('id', 'settings-port');
        const peersInput = Locator.attr('id', 'settings-peers');
        const tokenInput = Locator.attr('id', 'settings-token');

        yield* syncPlay.type(hostInput, '0.0.0.0');
        // Non-Enter keydown does not commit.
        yield* syncPlay.keydown(hostInput, 'Escape');
        yield* syncPlay.expectIgnored();
        assert.deepStrictEqual(syncPlay.root.emitted, []);

        syncPlay.root.setProps({
          ...baseProps,
          revision: 'rev-2',
          savedConfig: {
            ...baseSavedConfig,
            host: '10.0.0.9',
            port: 9999,
            allowedPeers: ['10.0.0.0/24'],
            token: Redacted.make('d'.repeat(64)),
          },
        });
        yield* TestHost.settle;
        yield* syncPlay.expect(hostInput).toHaveValue('10.0.0.9');
        yield* syncPlay.expect(portInput).toHaveValue('9999');
        yield* syncPlay.expect(peersInput).toHaveValue('10.0.0.0/24');
        yield* syncPlay.expect(tokenInput).toHaveValue('d'.repeat(64));

        // 4. Typing into #settings-token and committing via blur and Enter emits SetToken.
        yield* syncPlay.type(tokenInput, 'typed-token-blur');
        yield* syncPlay.blur(tokenInput);
        yield* syncPlay.type(tokenInput, 'typed-token-enter');
        yield* syncPlay.keydown(tokenInput, 'Enter');

        assert.deepStrictEqual(syncPlay.root.emitted, [
          SettingsEvent.CommittedGatewayMutation({
            mutation: GatewayMutation.SetToken({ token: Redacted.make('typed-token-blur') }),
          }),
          SettingsEvent.CommittedGatewayMutation({
            mutation: GatewayMutation.SetToken({ token: Redacted.make('typed-token-enter') }),
          }),
        ]);

        // 5. showToken: true renders type="text", hideToken aria-label, and toggles to false on click.
        const revealedPlay = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          showToken: true,
        });
        yield* revealedPlay
          .expect(Locator.attr('id', 'settings-token'))
          .toHaveAttribute('type', 'text');
        const hideBtn = HtmlLocator.role('button', { name: t('settings.hideToken') });
        yield* revealedPlay.expect(hideBtn).toExist();
        yield* revealedPlay.click(hideBtn);
        assert.deepStrictEqual(revealedPlay.root.emitted, [
          SettingsEvent.ToggledShowToken({ show: false }),
        ]);
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect(
    'renders configurationLocked controls, login status variants, and #interfaces datalist network labels',
    () =>
      Effect.gen(function* () {
        // 1. configurationLocked: true marks inputs readonly and disables interactive controls.
        const lockedPlay = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          configurationLocked: true,
          retryLogin: true,
        });
        for (const id of [
          'settings-address',
          'settings-port',
          'settings-peers',
          'settings-token',
        ]) {
          yield* lockedPlay.expect(Locator.attr('id', id)).toHaveAttribute('readonly');
        }
        for (const id of [
          'settings-switch-launch-at-login',
          'settings-switch-auto-start',
          'settings-switch-keep-awake',
        ]) {
          const sw = lockedPlay.root.get(Locator.attr('id', id));
          assert.isTrue(sw.attrs?.disabled !== undefined || sw.attrs?.['aria-disabled'] === 'true');
        }
        yield* lockedPlay
          .expect(Locator.attr('id', 'settings-appearance'))
          .toHaveAttribute('disabled');
        yield* lockedPlay
          .expect(Locator.attr('id', 'settings-language'))
          .toHaveAttribute('disabled');
        for (const label of [
          t('draft.retryLogin'),
          t('settings.generateToken'),
          t('keys.title'),
          t('raw.showInFinder'),
          'Open in External Editor',
          'Import Servers from Claude Desktop / Cursor',
        ]) {
          yield* lockedPlay
            .expect(HtmlLocator.role('button', { name: label }))
            .toHaveAttribute('disabled');
        }

        // 2. login.supported: false renders loginItemUnsupported with LED off.
        const unsupportedPlay = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          login: { supported: false, enabled: false, error: null },
        });
        yield* unsupportedPlay.expect(Locator.text(t('settings.loginItemUnsupported'))).toExist();
        const unsupportedLed = unsupportedPlay.root
          .all(Locator.tag('span'))
          .find((el) => hasClass(el, 'led'));
        assert.isDefined(unsupportedLed);
        if (unsupportedLed) {
          assert.isFalse(hasClass(unsupportedLed, 'on'));
        }

        // 3. login.supported: true && enabled: true renders loginItemEnabled with LED on,
        //    plus #interfaces <datalist> options including tailscale and tunnel labels.
        const enabledPlay = yield* HtmlPlay.make(SettingsView, {
          ...baseProps,
          login: { supported: true, enabled: true, error: null },
          interfaces: [
            { name: 'lo0', address: '127.0.0.1', kind: 'loopback' },
            { name: 'en0', address: '192.168.1.25', kind: 'lan' },
            { name: 'utun4', address: '100.64.0.12', kind: 'tailscale' },
            { name: 'utun9', address: '10.8.0.2', kind: 'tunnel' },
          ],
        });
        yield* enabledPlay.expect(Locator.text(t('settings.loginItemEnabled'))).toExist();
        const enabledLed = enabledPlay.root
          .all(Locator.tag('span'))
          .find((el) => hasClass(el, 'led'));
        assert.isDefined(enabledLed);
        if (enabledLed) {
          assert.isTrue(hasClass(enabledLed, 'on'));
        }

        const datalist = enabledPlay.root.get(Locator.attr('id', 'interfaces'));
        assert.strictEqual(datalist.tag, 'datalist');
        const options = Locator.all(datalist, Locator.tag('option'));
        assert.deepStrictEqual(
          options.map((opt) => [opt.attrs?.value, Locator.textOf(opt)]),
          [
            ['127.0.0.1', `lo0 · ${t('settings.networkKind.loopback')}`],
            ['192.168.1.25', `en0 · ${t('settings.networkKind.lan')}`],
            ['100.64.0.12', `utun4 · ${t('settings.networkKind.tailscale')}`],
            ['10.8.0.2', `utun9 · ${t('settings.networkKind.tunnel')}`],
          ],
        );
      }).pipe(Effect.provide(TestHost.layer())),
  );
});
