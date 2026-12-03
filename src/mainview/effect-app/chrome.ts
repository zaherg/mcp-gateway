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
import { type Locale, type MessageKey, type Translate, translator } from '@mcp-gateway/shared/i18n';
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
const PHASE_TITLES: Record<UpdateStatusValue['phase'], MessageKey> = {
  idle: 'common.updates',
  checking: 'sidebarUpdates.checking',
  available: 'sidebarUpdates.available',
  downloading: 'sidebarUpdates.downloading',
  ready: 'sidebarUpdates.ready',
  restarting: 'sidebarUpdates.restarting',
  error: 'sidebarUpdates.attention',
};
const SIDEBAR_UPDATE_BASE =
  'sidebar-updates-button group/upd flex w-full min-w-0 cursor-pointer flex-col items-start justify-center gap-1 min-h-9 rounded-mac-item border px-3 py-2 text-left whitespace-normal select-none transition-[background-color,color,opacity] outline-none focus-visible:shadow-[var(--mac-focus-ring)] disabled:cursor-not-allowed disabled:opacity-72 data-disabled:cursor-not-allowed data-disabled:opacity-72 enabled:active:bg-[linear-gradient(var(--mac-control-pressed),var(--mac-control-pressed))]';
const ACCENT_UPDATE_PHASE =
  'bg-mac-fill-tertiary border-[color-mix(in_srgb,var(--mac-accent)_45%,var(--mac-border))] text-mac-label enabled:hover:bg-mac-fill-secondary';
const SIDEBAR_UPDATE_PHASE: Record<UpdateStatusValue['phase'], string> = {
  idle: 'border-transparent bg-transparent text-mac-label-secondary enabled:hover:bg-mac-fill-tertiary enabled:hover:text-mac-label',
  checking: 'border-transparent bg-transparent text-mac-label enabled:hover:bg-mac-fill-tertiary',
  restarting: 'border-transparent bg-transparent text-mac-label enabled:hover:bg-mac-fill-tertiary',
  downloading:
    'border-transparent bg-mac-fill-tertiary text-mac-label enabled:hover:bg-mac-fill-secondary',
  available: ACCENT_UPDATE_PHASE,
  ready: ACCENT_UPDATE_PHASE,
  error:
    'bg-mac-fill-tertiary border-mac-border text-mac-label enabled:hover:bg-mac-fill-secondary',
};

const describeUpdate = (update: UpdateStatusValue, t: Translate) => {
  const { phase, availableVersion: version } = update;
  const title = t(PHASE_TITLES[phase]);
  const detail =
    phase === 'available'
      ? (version ?? t('sidebarUpdates.openDetails'))
      : phase === 'downloading'
        ? version
        : phase === 'ready'
          ? t('sidebarUpdates.restartToInstall')
          : phase === 'error'
            ? t('sidebarUpdates.openDetails')
            : null;
  if (phase === 'idle') {
    const checked = Boolean(update.checkedAt);
    return {
      title,
      detail,
      ariaLabel: t(checked ? 'sidebarUpdates.upToDateAria' : 'sidebarUpdates.notCheckedAria'),
      announcement: checked ? t('sidebarUpdates.upToDateAnnounce') : '',
    };
  }
  if (phase === 'ready')
    return {
      title,
      detail,
      ariaLabel: version
        ? t('sidebarUpdates.readyAriaVersion', { version })
        : t('sidebarUpdates.readyAria'),
      announcement: version
        ? t('sidebarUpdates.readyAnnounceVersion', { version })
        : t('sidebarUpdates.readyAnnounce'),
    };
  return {
    title,
    detail,
    ariaLabel: detail
      ? t('sidebarUpdates.ariaWithDetail', { title, detail })
      : t('sidebarUpdates.aria', { title }),
    announcement:
      detail && version
        ? t('sidebarUpdates.announceVersion', { title: title.replace('…', ''), version })
        : title,
  };
};

export const renderSidebarUpdates = <M>(
  h: Html.H<M>,
  opts: {
    readonly updateState: UpdateStatusValue | undefined;
    readonly disabled: boolean;
    readonly locale: Locale;
    readonly onOpen: M;
    readonly onRestart?: M;
  },
) => {
  const { updateState } = opts;
  if (!updateState?.supported) return null;
  const { title, detail, ariaLabel, announcement } = describeUpdate(
    updateState,
    translator(opts.locale),
  );
  const useRestart = updateState.phase === 'ready' && opts.onRestart !== undefined;
  return h.div
    .class('sidebar-updates mb-3')
    .attr('data-window-no-drag', 'true')
    .children(
      h.span.class('sr-only').attr('role', 'status').children(announcement),
      h.button
        .attrs({
          type: 'button',
          'data-slot': 'button',
          'data-variant': 'ghost',
          'data-size': 'xl',
          'data-sidebar-updates-trigger': 'true',
          'data-phase': updateState.phase,
          'aria-label': ariaLabel,
          'aria-haspopup': useRestart ? undefined : 'dialog',
        })
        .class(`${SIDEBAR_UPDATE_BASE} ${SIDEBAR_UPDATE_PHASE[updateState.phase]}`)
        .disabled(opts.disabled || updateState.phase === 'restarting')
        .on('click', () => (useRestart ? opts.onRestart : opts.onOpen))
        .children(
          h.span
            .class(
              'flex min-w-0 max-w-full items-center gap-1.5 text-[13px] leading-4 font-medium group-data-[phase=error]/upd:text-mac-red-ink',
            )
            .children(
              icon(h, 'arrowDownCircle', 'size-4 shrink-0'),
              h.span.class('min-w-0 wrap-anywhere').children(title),
            ),
          detail &&
            h.span
              .class(
                'max-w-full text-[11px] leading-[14px] font-normal wrap-anywhere text-mac-label-secondary',
              )
              .children(detail),
        ),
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

const NAV_TABS: readonly Tab[] = ['overview', 'settings', 'config', 'logs'];
const NAV_ICONS: Record<Tab, IconName> = {
  overview: 'layoutGrid',
  settings: 'slidersHorizontal',
  config: 'fileCode',
  logs: 'scrollText',
};
const SOCIAL_LINKS: readonly {
  readonly target: SocialLinkTarget;
  readonly icon: IconName;
  readonly labelKey: MessageKey;
}[] = [
  { target: 'docs', icon: 'bookOpen', labelKey: 'shell.link.docs' },
  { target: 'github', icon: 'github', labelKey: 'shell.link.github' },
  { target: 'x', icon: 'xBrand', labelKey: 'shell.link.x' },
];
const NAV_ITEM_BASE =
  'flex w-full cursor-pointer items-center gap-2 rounded-mac-item border border-transparent px-3 py-2 text-left text-[13px] font-medium select-none transition-[background-color,color] duration-120 focus-visible:mac-focus-ring active:bg-mac-control-pressed';

export const renderShell = <M, R1 = never, R2 = never, R3 = never, R4 = never>(
  h: Html.H<M>,
  opts: {
    readonly tab: Tab;
    readonly dirty: boolean;
    readonly title: string;
    readonly snapshot: AppSnapshotRedacted | null;
    readonly locale: Locale;
    readonly socialLinksDisabled: boolean;
    readonly sidebarUpdates: View.Input<M, R1>;
    readonly gatewayToggle: View.Input<M, R2>;
    readonly children: View.Input<M, R3>;
    readonly dialogs: View.Input<M, R4>;
    readonly onSelectTab: (tab: Tab) => M;
    readonly onOpenSocialLink: (target: SocialLinkTarget) => M;
  },
) => {
  const { tab, snapshot } = opts;
  const t = translator(opts.locale);
  const installedVersion = snapshot?.update.installedVersion ?? null;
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
                ),
            ),
          ),
        h.div.class('mt-auto pt-4').children(
          opts.sidebarUpdates,
          h.div
            .class('flex items-start gap-2 px-2 text-[11px] leading-[1.4] text-mac-label-secondary')
            .children(
              h.span.class(`led mt-1 ${snapshot?.gateway.running ? 'on' : ''}`),
              h.span.children(
                t(networkTitle),
                h.small
                  .class('mt-0.5 block text-[11px] text-mac-label-secondary')
                  .children(t(networkDetail)),
              ),
            ),
          h.div.class('mt-3 flex items-center justify-between gap-2 pr-2 pl-0.5').children(
            h.div
              .class('sidebar-social-links flex items-center gap-1')
              .attrs({
                role: 'group',
                'aria-label': t('shell.projectLinks'),
                'data-window-no-drag': 'true',
              })
              .children(
                ...SOCIAL_LINKS.map((item) =>
                  button(h, 'ghost', 'icon-lg', 'text-mac-label-secondary hover:text-mac-label')
                    .attrs({
                      'aria-label': t(item.labelKey),
                      title: t(item.labelKey),
                    })
                    .disabled(opts.socialLinksDisabled)
                    .on('click', () => opts.onOpenSocialLink(item.target))
                    .children(icon(h, item.icon)),
                ),
              ),
            installedVersion &&
              h.span
                .class('text-[11px] leading-[14px] text-mac-label-secondary tabular-nums')
                .children(`v${installedVersion}`),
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
            h.div.children(
              h.h1.children(t(`shell.title.${tab}`)),
              h.p
                .class('mt-1.5 text-[13px] leading-[1.5] text-mac-label-secondary')
                .children(t(`shell.subtitle.${tab}`)),
            ),
            h.div.class('flex shrink-0 items-center gap-2').children(opts.gatewayToggle),
          ),
        opts.children,
      ),
    opts.dialogs,
  );
};
