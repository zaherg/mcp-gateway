import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';

import type {
  AppSnapshotRedacted,
  GatewaySnapshotRedacted,
  Tab,
  UpdateStatusValue,
  VisibleErrorValue,
} from '@mcp-gateway/mainview/effect-app/schemas';
import { button, type IconName, icon } from '@mcp-gateway/mainview/effect-ui';
import { type Locale, type MessageKey, translator } from '@mcp-gateway/shared/i18n';
import type { NetworkKind, SocialLinkTarget } from '@mcp-gateway/shared/types';

const INTERACTIVE_DRAG_EXCLUSION_SELECTOR =
  'button, a, input, textarea, select, [role="button"], [contenteditable="true"]';

export const isWindowDragTarget = (target: EventTarget | null): boolean => {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (!element || element.closest(INTERACTIVE_DRAG_EXCLUSION_SELECTOR)) return false;
  const region = element.closest('[data-window-drag], [data-window-no-drag]');
  return Boolean(region && !region.hasAttribute('data-window-no-drag'));
};

const NETWORK_NOTICES: Record<NetworkKind, readonly [MessageKey, MessageKey]> = {
  loopback: ['shell.network.loopback', 'shell.network.loopbackDetail'],
  lan: ['shell.network.lan', 'shell.network.lanDetail'],
  tailscale: ['shell.network.tailscale', 'shell.network.tunneledDetail'],
  tunnel: ['shell.network.tunnel', 'shell.network.tunneledDetail'],
};
const UPDATE_DOT: Partial<
  Record<UpdateStatusValue['phase'], { readonly color: string; readonly labelKey: MessageKey }>
> = {
  available: { color: 'bg-mac-blue', labelKey: 'sidebarUpdates.available' },
  downloading: { color: 'bg-mac-blue', labelKey: 'sidebarUpdates.downloading' },
  ready: { color: 'bg-mac-green', labelKey: 'sidebarUpdates.ready' },
  error: { color: 'bg-mac-red', labelKey: 'sidebarUpdates.attention' },
};

export const renderUpdatesAction = <M>(
  h: Html.H<M>,
  opts: {
    readonly updateState: UpdateStatusValue | undefined;
    readonly disabled: boolean;
    readonly showUpToDate?: boolean;
    readonly locale: Locale;
    readonly onCheck: M;
    readonly onDownload: M;
    readonly onRelaunch: M;
  },
) => {
  const { updateState } = opts;
  if (!updateState) return null;
  const t = translator(opts.locale);
  if (!updateState.supported) {
    return h.div.class('flex flex-col items-center gap-1').children(
      button(h, 'secondary', 'xl')
        .attrs({
          'data-updates-action': 'true',
          'data-phase': 'unsupported',
          title: t('updates.unsupported'),
        })
        .disabled(true)
        .children(t('updates.check')),
      h.p.attr('role', 'status').class('sr-only').children(''),
    );
  }
  const { phase, availableVersion } = updateState;
  const isAvailable = phase === 'available';
  const isReady = phase === 'ready';
  const isBusyPhase = phase === 'checking' || phase === 'downloading' || phase === 'restarting';
  const variant = isAvailable || isReady || phase === 'downloading' ? 'default' : 'secondary';
  const label =
    phase === 'checking'
      ? t('updates.checkingButton')
      : isAvailable
        ? t('updates.downloadButton')
        : phase === 'downloading'
          ? t('updates.downloadingButton')
          : isReady
            ? t('updates.relaunchButton')
            : phase === 'restarting'
              ? t('updates.restartingButton')
              : t('updates.check');
  const note = isAvailable
    ? availableVersion
      ? t('updates.status.availableVersion', { version: availableVersion })
      : t('updates.status.available')
    : isReady
      ? availableVersion
        ? t('updates.status.readyVersion', { version: availableVersion })
        : t('updates.status.ready')
      : phase === 'downloading'
        ? availableVersion
          ? t('updates.status.downloadingVersion', { version: availableVersion })
          : t('updates.status.downloading')
        : phase === 'restarting'
          ? t('updates.status.restarting')
          : phase === 'idle' && updateState.checkedAt && (opts.showUpToDate ?? true)
            ? t('updates.status.upToDate')
            : phase === 'error'
              ? (updateState.error ?? t('common.updateOperationFailed'))
              : null;
  const action = isReady ? opts.onRelaunch : isAvailable ? opts.onDownload : opts.onCheck;
  return h.div.class('flex flex-col items-center gap-1').children(
    button(h, variant, 'xl')
      .attrs({ 'data-updates-action': 'true', 'data-phase': phase })
      .disabled(opts.disabled || isBusyPhase)
      .on('click', () => action)
      .children(label),
    h.p
      .attr('role', 'status')
      .class(
        note
          ? `m-0 max-w-[260px] text-center text-[11px] leading-[1.4] wrap-anywhere ${
              phase === 'error' ? 'text-mac-red-ink' : 'text-mac-label-secondary'
            }`
          : 'sr-only',
      )
      .children(note ?? ''),
  );
};

export const renderGatewayToggle = <M>(
  h: Html.H<M>,
  opts: {
    readonly gateway: GatewaySnapshotRedacted | undefined;
    readonly dirty: boolean;
    readonly configurationLocked: boolean;
    readonly locale: Locale;
    readonly onStart: M;
    readonly onStop: M;
  },
) => {
  const t = translator(opts.locale);
  const running = opts.gateway?.running ?? false;
  // An unreadable stored key is retried by Start, for example after unlocking Keychain.
  const blocked =
    !running &&
    (opts.dirty ||
      (Boolean(opts.gateway?.configError) && opts.gateway?.configError?.code !== 'KeyUnavailable'));
  // A disabled button gets no pointer events, so the reason sits on a wrapper.
  const reason =
    opts.configurationLocked || !blocked
      ? undefined
      : t(opts.dirty ? 'toggle.saveFirst' : 'toggle.repairFirst');
  return [
    h.span
      .class('sr-only')
      .attr('role', 'status')
      .children(t(running ? 'common.gatewayRunning' : 'common.gatewayStopped')),
    h.span
      .class('inline-flex')
      .attr('title', reason)
      .children(
        button(h, running ? 'secondary' : 'default', 'xl')
          .disabled(opts.configurationLocked || blocked)
          .on('click', () => (running ? opts.onStop : opts.onStart))
          .children(t(running ? 'common.stopGateway' : 'common.startGateway')),
      ),
  ];
};

export const renderConfigBlockerBar = <M>(
  h: Html.H<M>,
  opts: {
    readonly configError: VisibleErrorValue | null | undefined;
    readonly stale: boolean;
    readonly disabled?: boolean;
    readonly locale: Locale;
    readonly onOpenRawConfig: M;
    readonly onReloadFromDisk: M;
  },
) => {
  if (!opts.configError && !opts.stale) return null;
  const t = translator(opts.locale);
  const message = opts.configError
    ? opts.configError.code === 'KeySetupFailed'
      ? opts.configError.message
      : t('banners.configUnavailable', { message: opts.configError.message })
    : t('banners.stale');
  return h.div
    .attr('role', 'alert')
    .class(
      'mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-mac-red/35 bg-mac-red/10 px-3.5 py-2.5 text-[13px] text-mac-label select-text',
    )
    .children(
      h.div
        .class('flex min-w-0 flex-1 items-center gap-2.5')
        .children(
          icon(h, 'alertTriangle'),
          h.span.class('min-w-0 flex-1 wrap-anywhere').children(message),
        ),
      button(h, 'default', 'lg')
        .disabled(opts.disabled ?? false)
        .on('click', () => (opts.configError ? opts.onOpenRawConfig : opts.onReloadFromDisk))
        .children(t(opts.configError ? 'raw.title' : 'raw.reset')),
    );
};

const NAV_TABS: readonly Tab[] = ['overview', 'settings', 'config', 'logs', 'updates'];
const NAV_ICONS: Record<Tab, IconName> = {
  overview: 'layoutGrid',
  settings: 'slidersHorizontal',
  config: 'fileCode',
  logs: 'scrollText',
  updates: 'arrowDownCircle',
};
const SOCIAL_LINKS: readonly {
  readonly target: SocialLinkTarget;
  readonly icon: IconName;
  readonly labelKey: MessageKey;
  readonly titleKey: MessageKey;
}[] = [
  {
    target: 'docs',
    icon: 'bookOpen',
    labelKey: 'shell.linkLabel.docs',
    titleKey: 'shell.link.docs',
  },
  {
    target: 'github',
    icon: 'github',
    labelKey: 'shell.linkLabel.github',
    titleKey: 'shell.link.github',
  },
  { target: 'x', icon: 'xBrand', labelKey: 'shell.linkLabel.x', titleKey: 'shell.link.x' },
  {
    target: 'issues',
    icon: 'bug',
    labelKey: 'shell.linkLabel.issues',
    titleKey: 'shell.link.issues',
  },
];
const NAV_ITEM_BASE =
  'flex w-full cursor-pointer items-center gap-2 rounded-mac-item border border-transparent px-3 py-2 text-left text-[13px] font-medium select-none transition-[background-color,color] duration-120 focus-visible:mac-focus-ring active:bg-mac-control-pressed';
const FOOTER_LINK_BASE =
  'flex w-full cursor-pointer items-center gap-2.5 rounded-mac-control border border-transparent px-2 py-1.5 text-left text-[12px] font-medium text-mac-label-secondary select-none transition-[background-color,color] duration-120 hover:bg-mac-fill-tertiary hover:text-mac-label focus-visible:mac-focus-ring active:bg-mac-control-pressed disabled:pointer-events-none disabled:opacity-50';

export const renderShell = <M, R1 = never, R2 = never, R3 = never>(
  h: Html.H<M>,
  opts: {
    readonly tab: Tab;
    readonly dirty: boolean;
    readonly title: string;
    readonly snapshot: AppSnapshotRedacted | null;
    readonly locale: Locale;
    readonly socialLinksDisabled: boolean;
    readonly gatewayToggle: View.Input<M, R1>;
    readonly children: View.Input<M, R2>;
    readonly dialogs: View.Input<M, R3>;
    readonly onSelectTab: (tab: Tab) => M;
    readonly onOpenSocialLink: (target: SocialLinkTarget) => M;
  },
) => {
  const { tab, snapshot } = opts;
  const t = translator(opts.locale);
  const installedVersion = snapshot?.update.installedVersion ?? null;
  const updateDot = snapshot?.update.supported ? UPDATE_DOT[snapshot.update.phase] : undefined;
  const [networkTitle, networkDetail]: readonly [MessageKey, MessageKey] = !snapshot
    ? ['shell.network.loading', 'shell.network.loadingDetail']
    : snapshot.gateway.network
      ? NETWORK_NOTICES[snapshot.gateway.network]
      : ['shell.network.unavailable', 'shell.network.unavailableDetail'];

  return h.div.class('flex h-screen').children(
    h.div
      .class(
        'window-titlebar fixed top-0 right-0 left-[248px] z-[1] h-[var(--window-titlebar-height)] border-b border-mac-border bg-mac-titlebar select-none',
      )
      .attrs({ 'data-window-drag': 'true', 'aria-hidden': 'true' }),
    h.aside
      .class(
        'sidebar fixed top-0 bottom-0 left-0 flex w-[248px] shrink-0 flex-col border-r border-mac-border bg-mac-sidebar px-5 pt-[calc(var(--window-titlebar-height)+10px)] pb-5 select-none',
      )
      .attr('data-window-drag', 'true')
      .children(
        h.div
          .class('brand flex items-center gap-2 px-1 text-[15px] font-semibold whitespace-nowrap')
          .children(
            h.span
              .class('grid size-8 place-items-center rounded-lg bg-mac-accent text-white')
              .children(icon(h, 'network')),
            h.span.children(opts.title),
          ),
        h.nav
          .class('mx-[-4px] mt-8 grid min-h-0 gap-0.5 overflow-y-auto p-1')
          .attrs({ 'aria-label': t('shell.mainNavigation'), 'data-window-no-drag': 'true' })
          .children(
            NAV_TABS.map((item) =>
              h.button
                .attrs({
                  type: 'button',
                  'data-fallback-focus': item === 'overview' ? 'true' : undefined,
                })
                .class(
                  `${NAV_ITEM_BASE} ${
                    tab === item
                      ? 'bg-mac-sidebar-selection text-mac-label'
                      : 'bg-transparent text-mac-label-secondary hover:bg-mac-fill-tertiary hover:text-mac-label'
                  }`,
                )
                .on('click', () => opts.onSelectTab(item))
                .children(
                  icon(h, NAV_ICONS[item], 'size-4 shrink-0'),
                  h.span.class('truncate').children(t(`shell.tab.${item}`)),
                  item === 'config' &&
                    opts.dirty &&
                    h.span.class('sr-only').children(t('shell.unsavedChanges')),
                  item === 'config' &&
                    opts.dirty &&
                    h.span
                      .class('ml-auto size-2 shrink-0 rounded-full bg-mac-orange')
                      .attrs({ title: t('shell.unsavedChanges'), 'aria-hidden': 'true' }),
                  item === 'updates' &&
                    updateDot &&
                    h.span.class('sr-only').children(t(updateDot.labelKey)),
                  item === 'updates' &&
                    updateDot &&
                    h.span.class(`ml-auto size-2 shrink-0 rounded-full ${updateDot.color}`).attrs({
                      'data-updates-dot': snapshot?.update.phase,
                      title: t(updateDot.labelKey),
                      'aria-hidden': 'true',
                    }),
                ),
            ),
          ),
        h.div.class('mt-auto pt-4').children(
          h.div
            .class(
              'sidebar-footer-card rounded-mac-group border border-mac-border bg-mac-fill-quaternary',
            )
            .children(
              h.div
                .class(
                  'flex items-start gap-2 border-b border-mac-separator px-3.5 py-2.5 text-[11px] leading-[1.4] text-mac-label-secondary',
                )
                .children(
                  h.span.class(`led mt-[5px] ${snapshot?.gateway.running ? 'on' : ''}`),
                  h.span
                    .class('min-w-0')
                    .children(
                      h.span.class('block font-medium text-mac-label').children(t(networkTitle)),
                      h.small
                        .class('mt-0.5 block text-[11px] text-mac-label-secondary')
                        .children(t(networkDetail)),
                    ),
                ),
              h.div.class('grid gap-0.5 p-1.5').children(
                h.div
                  .class('sidebar-social-links grid gap-0.5')
                  .attrs({
                    role: 'group',
                    'aria-label': t('shell.projectLinks'),
                    'data-window-no-drag': 'true',
                  })
                  .children(
                    ...SOCIAL_LINKS.map((item) =>
                      h.button
                        .attrs({
                          type: 'button',
                          title: t(item.titleKey),
                        })
                        .class(FOOTER_LINK_BASE)
                        .disabled(opts.socialLinksDisabled)
                        .on('click', () => opts.onOpenSocialLink(item.target))
                        .children(
                          h.span
                            .class('grid size-4 shrink-0 place-items-center')
                            .children(icon(h, item.icon)),
                          h.span.class('truncate').children(t(item.labelKey)),
                        ),
                    ),
                  ),
                installedVersion &&
                  h.div
                    .class(
                      'flex items-center gap-2.5 px-2 py-1.5 text-[12px] font-medium text-mac-label-secondary tabular-nums',
                    )
                    .children(
                      h.span
                        .class('grid size-4 shrink-0 place-items-center')
                        .children(icon(h, 'info')),
                      h.span.class('truncate').children(`v${installedVersion}`),
                    ),
              ),
            ),
        ),
      ),
    h.main
      .class(
        'mt-[var(--window-titlebar-height)] ml-[248px] h-[calc(100vh-var(--window-titlebar-height))] min-w-0 flex-1 overflow-y-auto px-8 pt-4 pb-6',
        (tab === 'logs' || tab === 'config') && 'flex flex-col',
      )
      .attr('data-tab', tab)
      .children(
        h.header
          .class('mb-6 flex items-start justify-between gap-4')
          .children(
            h.div
              .class('min-w-0')
              .children(
                h.h1.children(t(`shell.title.${tab}`)),
                h.p
                  .class('mt-1.5 text-[13px] leading-[1.5] text-mac-label-secondary')
                  .children(t(`shell.subtitle.${tab}`)),
              ),
            opts.gatewayToggle &&
              h.div.class('flex shrink-0 items-center gap-2').children(opts.gatewayToggle),
          ),
        opts.children,
      ),
    opts.dialogs,
  );
};
