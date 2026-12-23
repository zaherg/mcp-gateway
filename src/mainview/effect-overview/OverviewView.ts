import { Command, type Component, Subscription, UiSchema, type View } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Layer, Schema, Stream } from 'effect';

import { NETWORK_SCOPE, renderGatewayToggle } from '@mcp-gateway/mainview/effect-app/chrome';
import {
  LocaleSchema,
  NetworkKindSchema,
  OperationalErrorSchema,
} from '@mcp-gateway/mainview/effect-app/schemas';
import {
  formatRpcError,
  GatewayRpc,
  type RpcOutcome,
} from '@mcp-gateway/mainview/effect-app/services';
import {
  isTestOutdated,
  resolveTestBlockedKey,
  SERVER_STATUS,
  visibleTestForServer,
} from '@mcp-gateway/mainview/effect-overview/logic';
import {
  button,
  type IconName,
  INLINE_ERROR_CLASSES,
  icon,
  PANEL_CLASSES,
  renderAlert,
} from '@mcp-gateway/mainview/effect-ui';
import { type Locale, type MessageKey, translator } from '@mcp-gateway/shared/i18n';

const S = Schema;

export const ServerRowStatusSchema = S.Literals(['mounted', 'error', 'disabled', 'stopped']);
export type ServerRowStatus = typeof ServerRowStatusSchema.Type;
export const ServerTestStateSchema = S.Literals(['testing', 'passed', 'failed', 'cancelled']);
export type ServerTestState = typeof ServerTestStateSchema.Type;

export const ServerTestSchema = S.Struct({
  name: S.String,
  revision: S.String,
  state: ServerTestStateSchema,
  message: S.String,
});
export type ServerTestRecord = typeof ServerTestSchema.Type;

export const OverviewServerSchema = S.Struct({
  name: S.String,
  target: S.String,
  disabled: S.Boolean,
  status: ServerRowStatusSchema,
  hasLive: S.Boolean,
  liveError: S.NullOr(S.String),
});
export type OverviewServerItem = typeof OverviewServerSchema.Type;

export const TestServerOutcome = UiSchema.TaggedEnum({
  Passed: { protocolVersion: S.String },
  Failed: { message: S.String },
  Cancelled: { message: S.String },
  Unavailable: {},
});
export type TestServerOutcomeValue = typeof TestServerOutcome.Type;

const toTestOutcome = (
  o: RpcOutcome<{ readonly protocolVersion: string }>,
): TestServerOutcomeValue => {
  if (o.ok) return TestServerOutcome.Passed({ protocolVersion: o.value.protocolVersion });
  if (o.error.kind === 'bridge') return TestServerOutcome.Unavailable();
  if (o.error.code === 'Cancelled')
    return TestServerOutcome.Cancelled({ message: o.error.message });
  return TestServerOutcome.Failed({ message: o.error.message });
};

export const OverviewProps = S.Struct({
  locale: LocaleSchema,
  hasConfig: S.Boolean,
  dirty: S.Boolean,
  running: S.Boolean,
  revision: S.NullOr(S.String),
  listenerAddress: S.NullOr(S.String),
  network: S.NullOr(NetworkKindSchema),
  configurationLocked: S.Boolean,
  hasConfigError: S.Boolean,
  configErrorCode: S.NullOr(S.String),
  error: S.NullOr(S.String),
  operationalError: S.NullOr(OperationalErrorSchema),
  keyReminder: S.Boolean,
  servers: S.Array(OverviewServerSchema),
});

export const OverviewModel = S.Struct({
  test: S.NullOr(ServerTestSchema),
  copiedServer: S.NullOr(S.String),
});

export const OverviewMessage = UiSchema.TaggedEnum({
  DismissedError: {},
  DismissedOperationalError: {},
  DismissedKeyReminder: {},
  ClickedStartGateway: {},
  ClickedStopGateway: {},
  ClickedReviewKeys: {},
  ClickedAddServer: {},
  ClickedEditServer: { name: S.String },
  ClickedBearPreset: {},
  ToggledServer: { name: S.String, enabled: S.Boolean },
  ClickedDeleteServer: { name: S.String },
  ClickedCopyClientConfig: { name: S.String },
  CopyClientConfigCompleted: {
    name: S.String,
    copied: S.Boolean,
    errorKind: S.NullOr(S.Literals(['rpc', 'bridge'])),
    errorMessage: S.NullOr(S.String),
  },
  CopiedBadgeExpired: { name: S.String },
  ClickedTestServer: { name: S.String },
  TestServerCompleted: { name: S.String, revision: S.String, outcome: TestServerOutcome },
  ClearedOutdatedTest: {},
});

export const OverviewEvent = UiSchema.TaggedEnum({
  DismissedError: {},
  DismissedOperationalError: {},
  DismissedKeyReminder: {},
  RequestedStartGateway: {},
  RequestedStopGateway: {},
  RequestedOpenKeyMigration: {},
  RequestedOpenServerEditor: { name: S.NullOr(S.String) },
  RequestedOpenBearPreset: {},
  RequestedToggleServer: { name: S.String, disabled: S.Boolean },
  RequestedDeleteServer: { name: S.String },
  ReportedError: { message: S.String },
});

export class CopyClientConfig extends Command.Service<CopyClientConfig>()(
  'mcp-gateway/overview/CopyClientConfig',
  { args: { name: S.String }, success: OverviewMessage, mode: 'switch' },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      GatewayRpc,
      (rpc) =>
        ({ name }) =>
          Effect.map(rpc.copyClientConfig({ name }), (o) =>
            OverviewMessage.CopyClientConfigCompleted(
              o.ok
                ? { name, copied: true, errorKind: null, errorMessage: null }
                : {
                    name,
                    copied: false,
                    errorKind: o.error.kind,
                    errorMessage: formatRpcError(o.error),
                  },
            ),
          ),
    ),
  );
}

export const ExpireCopiedBadge = Command.make(
  'mcp-gateway/overview/ExpireCopiedBadge',
  { args: { name: S.String }, mode: 'switch' },
  ({ name }) =>
    Effect.sleep('1500 millis').pipe(Effect.as(OverviewMessage.CopiedBadgeExpired({ name }))),
);

export class TestServer extends Command.Service<TestServer>()('mcp-gateway/overview/TestServer', {
  args: { name: S.String, expectedRevision: S.String },
  success: OverviewMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      GatewayRpc,
      (rpc) =>
        ({ name, expectedRevision }) =>
          Effect.map(rpc.testServer({ name, expectedRevision }), (o) =>
            OverviewMessage.TestServerCompleted({
              name,
              revision: expectedRevision,
              outcome: toTestOutcome(o),
            }),
          ),
    ),
  );
}

export const OverviewCommandLayers = Layer.mergeAll(CopyClientConfig.layer, TestServer.layer);

const TEST_BADGE: Record<ServerTestState, readonly [string, IconName]> = {
  testing: ['text-mac-label-secondary', 'loader'],
  passed: ['text-mac-green', 'check'],
  failed: ['text-mac-red-ink', 'x'],
  cancelled: ['text-mac-label-secondary', 'x'],
};

const resolveTestOutcome = (
  locale: Locale,
  name: string,
  revision: string,
  outcome: TestServerOutcomeValue,
): ServerTestRecord => {
  const t = translator(locale);
  switch (outcome._tag) {
    case 'Passed':
      return {
        name,
        revision,
        state: 'passed',
        message: t('overview.testPassed', { version: outcome.protocolVersion }),
      };
    case 'Cancelled':
      return { name, revision, state: 'cancelled', message: outcome.message };
    case 'Unavailable':
      return { name, revision, state: 'failed', message: t('overview.testUnavailable') };
    case 'Failed':
      return { name, revision, state: 'failed', message: outcome.message };
  }
};

type OverviewStep = Component.Step<
  typeof OverviewModel.Type,
  typeof OverviewMessage.Type,
  typeof OverviewEvent.Type,
  never
> & { readonly props: typeof OverviewProps.Type };

const emitUnlocked = ($: OverviewStep, event: typeof OverviewEvent.Type, blocked = false) =>
  $.props.configurationLocked || blocked ? $.model : $.emit(event);

export const OverviewView = Html.component({
  name: 'OverviewView',
  props: OverviewProps,
  model: OverviewModel,
  message: OverviewMessage,
  events: OverviewEvent,
}).make({
  init: ($) => $.set({ test: null, copiedServer: null }),
  subscriptions: ({ props }) => [
    Subscription.make(
      'clear-outdated-test',
      [`${props.running}:${props.servers.map((s) => `${s.name}:${s.status}`).join(',')}`],
      () => Stream.succeed(OverviewMessage.ClearedOutdatedTest()),
    ),
  ],
  update: {
    DismissedError: ($) => $.emit(OverviewEvent.DismissedError()),
    DismissedOperationalError: ($) => $.emit(OverviewEvent.DismissedOperationalError()),
    DismissedKeyReminder: ($) => $.emit(OverviewEvent.DismissedKeyReminder()),
    ClickedStartGateway: ($) => emitUnlocked($, OverviewEvent.RequestedStartGateway()),
    ClickedStopGateway: ($) => emitUnlocked($, OverviewEvent.RequestedStopGateway()),
    ClickedReviewKeys: ($) => emitUnlocked($, OverviewEvent.RequestedOpenKeyMigration()),
    ClickedAddServer: ($) =>
      emitUnlocked(
        $,
        OverviewEvent.RequestedOpenServerEditor({ name: null }),
        !$.props.hasConfig || $.props.dirty,
      ),
    ClickedEditServer: ($, { name }) =>
      emitUnlocked($, OverviewEvent.RequestedOpenServerEditor({ name }), $.props.dirty),
    ClickedBearPreset: ($) =>
      emitUnlocked($, OverviewEvent.RequestedOpenBearPreset(), $.props.dirty),
    ToggledServer: ($, { name, enabled }) =>
      emitUnlocked(
        $,
        OverviewEvent.RequestedToggleServer({ name, disabled: !enabled }),
        !$.props.running || $.props.dirty || $.props.hasConfigError,
      ),
    ClickedDeleteServer: ($, { name }) =>
      emitUnlocked($, OverviewEvent.RequestedDeleteServer({ name }), $.props.dirty),
    ClickedCopyClientConfig: ($, { name }) =>
      $.props.dirty ? $.model : $.run(CopyClientConfig.make({ name })),
    CopyClientConfigCompleted: ($, { name, copied, errorKind, errorMessage }) =>
      copied
        ? $.evolve({ copiedServer: name }).run(ExpireCopiedBadge.make({ name }))
        : $.emit(
            OverviewEvent.ReportedError({
              message:
                errorKind === 'rpc' && errorMessage !== null
                  ? errorMessage
                  : translator($.props.locale)('operations.nativeFailed'),
            }),
          ),
    CopiedBadgeExpired: ($, { name }) =>
      $.model.copiedServer === name ? $.evolve({ copiedServer: null }) : $.model,
    ClickedTestServer: ($, { name }) => {
      const revision = $.props.revision;
      if (!revision || $.props.configurationLocked || $.model.test?.state === 'testing')
        return $.model;
      return $.evolve({
        test: {
          name,
          revision,
          state: 'testing' as const,
          message: translator($.props.locale)('overview.testing'),
        },
      }).run(TestServer.make({ name, expectedRevision: revision }));
    },
    TestServerCompleted: ($, { name, revision, outcome }) => {
      const next = resolveTestOutcome($.props.locale, name, revision, outcome);
      return $.evolve({
        test: isTestOutdated(next, $.props.running, $.props.servers) ? null : next,
      });
    },
    ClearedOutdatedTest: ($) =>
      isTestOutdated($.model.test, $.props.running, $.props.servers)
        ? $.evolve({ test: null })
        : $.model,
  },
  view: (h, model) => {
    const props = h.props;
    const t = translator(props.locale);
    const locked = props.configurationLocked;
    const dirtyReason = !locked && props.dirty ? t('toggle.saveFirst') : undefined;
    const serverCount = props.servers.length;
    const testing = model.test?.state === 'testing';
    const testingServerName = testing ? (model.test?.name ?? null) : null;
    const outdated = isTestOutdated(model.test, props.running, props.servers);

    const iconAction = (
      label: string,
      glyph: IconName,
      msg: typeof OverviewMessage.Type,
      opts: { title?: string; disabled?: boolean; describedBy?: string } = {},
    ) =>
      button(h, 'ghost', 'icon')
        .attrs({
          'aria-label': label,
          'aria-describedby': opts.describedBy,
          title: opts.title ?? label,
        })
        .disabled(opts.disabled ?? false)
        .on('click', msg)
        .children(icon(h, glyph));

    const errorAlert = (content: string | null, onDismiss: typeof OverviewMessage.Type) =>
      content !== null &&
      renderAlert(h, { dismissLabel: t('common.dismissError'), onDismiss, content });

    const emptyPanel = (
      glyph: IconName,
      titleKey: MessageKey,
      ...body: View.Input<typeof OverviewMessage.Type>[]
    ) =>
      h.div
        .class(
          'flex flex-col items-center gap-3 px-6 py-10 text-center [&>svg]:text-mac-label-secondary',
        )
        .children(icon(h, glyph), h.h3.children(t(titleKey)), ...body);

    const renderRow = (server: OverviewServerItem) => {
      const state = SERVER_STATUS[server.status];
      const shown = visibleTestForServer(model.test, outdated, server.name, props.revision);
      const isActive = props.running && !server.disabled;
      const toggleBlockedKey: MessageKey | null = props.dirty
        ? 'toggle.saveFirst'
        : props.hasConfigError
          ? 'toggle.repairFirst'
          : !props.running
            ? 'overview.testStartGateway'
            : null;
      const toggleBlocked = toggleBlockedKey ? t(toggleBlockedKey) : undefined;
      const toggleReason = locked ? undefined : toggleBlocked;
      const toggleLabel = t(isActive ? 'overview.stop' : 'overview.start');
      const blockedKey = resolveTestBlockedKey({
        dirty: props.dirty,
        hasConfigError: props.hasConfigError,
        running: props.running,
        status: server.status,
        testingServerName,
        serverName: server.name,
      });
      const testBlocked = blockedKey ? t(blockedKey) : undefined;
      const testReason = locked ? undefined : testBlocked;
      const testReasonId = `test-reason-${server.name}`;
      const clientCopied = model.copiedServer === server.name;

      return h.article
        .key(server.name)
        .class(
          'flex flex-col gap-1.5 border-b border-mac-separator px-3.5 py-2.5 last:border-b-0',
          server.status === 'error' && 'bg-mac-red/5',
        )
        .children(
          h.div
            .class('grid grid-cols-[minmax(150px,1.1fr)_minmax(200px,2fr)_auto] items-center gap-3')
            .children(
              h.div
                .class('flex min-w-0 flex-col gap-0.5')
                .children(
                  h.div
                    .class('flex min-w-0 items-center gap-2')
                    .children(
                      h.span.class('led', state.led).attr('title', t(state.label)),
                      h.strong
                        .class(
                          'truncate text-[13px] font-semibold',
                          server.status === 'disabled' && 'text-mac-label-secondary',
                        )
                        .children(server.name),
                      shown !== null &&
                        h.span
                          .attrs({ role: 'status', title: shown.message })
                          .class('inline-flex shrink-0 items-center', TEST_BADGE[shown.state][0])
                          .children(
                            icon(h, TEST_BADGE[shown.state][1]),
                            h.span.class('sr-only').children(shown.message),
                          ),
                    ),
                  h.span
                    .class(
                      'pl-3.5 text-[11px]',
                      server.status === 'error' ? 'text-mac-red-ink' : 'text-mac-label-secondary',
                    )
                    .children(t(state.label)),
                ),
              h.div
                .class('flex min-w-0 flex-col gap-0.5')
                .children(
                  h.div
                    .class('flex items-center gap-1.5 text-[12px] text-mac-label')
                    .children(
                      h.span
                        .class('font-mono tabular-nums select-text')
                        .children(`/mcp/${server.name}`),
                    ),
                  h.p
                    .class(
                      'truncate font-mono text-[11px] text-mac-label-secondary tabular-nums select-text',
                    )
                    .attr('title', server.target)
                    .children(server.target),
                ),
              h.div.class('-mr-1 flex flex-nowrap items-center justify-end gap-1').children(
                iconAction(
                  toggleLabel,
                  isActive ? 'square' : 'play',
                  OverviewMessage.ToggledServer({ name: server.name, enabled: !isActive }),
                  {
                    title: toggleReason ?? toggleLabel,
                    disabled: locked || toggleBlocked !== undefined,
                  },
                ),
                iconAction(
                  t('overview.testConnectionFor', { name: server.name }),
                  'plugZap',
                  OverviewMessage.ClickedTestServer({ name: server.name }),
                  {
                    title: testReason ?? t('overview.testConnection'),
                    disabled: locked || testBlocked !== undefined || testing,
                    describedBy: testReason ? testReasonId : undefined,
                  },
                ),
                testReason !== undefined &&
                  h.span.attr('id', testReasonId).class('sr-only').children(testReason),
                iconAction(
                  t('overview.copyClientConfig'),
                  clientCopied ? 'check' : 'copy',
                  OverviewMessage.ClickedCopyClientConfig({ name: server.name }),
                  {
                    title: clientCopied
                      ? 'Copied'
                      : !locked && server.hasLive && props.dirty
                        ? t('toggle.saveFirst')
                        : t('overview.copyClientConfig'),
                    disabled: !server.hasLive || props.dirty,
                  },
                ),
                iconAction(
                  t('common.editServer'),
                  'pencil',
                  OverviewMessage.ClickedEditServer({ name: server.name }),
                  {
                    title: dirtyReason ?? t('common.editServer'),
                    disabled: locked || props.dirty,
                  },
                ),
                iconAction(
                  t('overview.delete', { name: server.name }),
                  'trash',
                  OverviewMessage.ClickedDeleteServer({ name: server.name }),
                  {
                    title: dirtyReason ?? t('overview.delete', { name: server.name }),
                    disabled: locked || props.dirty,
                  },
                ),
              ),
            ),
          server.liveError !== null &&
            h.div
              .class('border-l-2 border-mac-border pl-3.5')
              .children(h.p.class(INLINE_ERROR_CLASSES).children(server.liveError)),
        );
    };

    const scope = NETWORK_SCOPE[props.network ?? 'unavailable'];
    const hasServersBody = props.hasConfig || props.configErrorCode !== 'KeySetupFailed';

    return h.div.class('grid gap-5').children(
      errorAlert(props.error, OverviewMessage.DismissedError()),
      errorAlert(
        props.operationalError &&
          `${props.operationalError.code}: ${props.operationalError.message}`,
        OverviewMessage.DismissedOperationalError(),
      ),
      props.keyReminder &&
        renderAlert(h, {
          kind: 'warning',
          role: 'status',
          dismissLabel: t('keys.dismiss'),
          onDismiss: OverviewMessage.DismissedKeyReminder(),
          content: [
            `${t('keys.reminder')} `,
            button(h, 'link', 'xl')
              .disabled(locked)
              .on('click', OverviewMessage.ClickedReviewKeys())
              .children(t('keys.review')),
          ],
        }),
      h.section
        .attr('data-gateway-card', 'true')
        .class(`${PANEL_CLASSES} flex flex-wrap items-center justify-between gap-4 px-3.5 py-3`)
        .children(
          h.div
            .class('flex min-w-0 flex-col gap-1')
            .children(
              h.div
                .class('flex flex-wrap items-center gap-2')
                .children(
                  h.span.class('led', props.running && 'on'),
                  h.strong
                    .class('text-[13px] font-semibold text-mac-label')
                    .children(t(props.running ? 'common.gatewayRunning' : 'common.gatewayStopped')),
                  props.listenerAddress !== null &&
                    h.span
                      .class(
                        'font-mono text-[12px] text-mac-label-secondary tabular-nums select-text',
                      )
                      .children(props.listenerAddress),
                ),
              h.div
                .class(
                  'flex flex-wrap items-center gap-1.5 pl-3.5 text-[12px] leading-[1.4] text-mac-label-secondary',
                )
                .children(
                  icon(
                    h,
                    scope.icon,
                    scope.icon === 'alertTriangle'
                      ? 'size-3.5 shrink-0 text-mac-red-ink'
                      : 'size-3.5 shrink-0 text-mac-label-secondary',
                  ),
                  h.span.class('font-medium text-mac-label').children(t(scope.titleKey)),
                  h.span.attr('aria-hidden', 'true').children('·'),
                  h.span.children(t(scope.detailKey)),
                ),
            ),
          h.div.class('flex shrink-0 items-center').children(
            renderGatewayToggle(h, {
              gateway: {
                running: props.running,
                configError: props.hasConfigError
                  ? { code: props.configErrorCode ?? 'InvalidConfig' }
                  : null,
              },
              dirty: props.dirty,
              configurationLocked: locked,
              locale: props.locale,
              onStart: OverviewMessage.ClickedStartGateway(),
              onStop: OverviewMessage.ClickedStopGateway(),
            }),
          ),
        ),
      h.section
        .attr('aria-labelledby', 'servers-heading')
        .class(`${PANEL_CLASSES} flex flex-col overflow-hidden`)
        .children(
          h.div
            .attr('data-servers-header', 'true')
            .class(
              'flex items-center justify-between gap-4 bg-mac-fill-tertiary px-3.5 py-2.5',
              hasServersBody && 'border-b border-mac-separator',
            )
            .children(
              h.h2
                .attr('id', 'servers-heading')
                .class('flex items-center gap-1.5')
                .children(
                  t('overview.servers'),
                  props.hasConfig &&
                    h.span
                      .class('ml-1 text-[13px] font-normal text-mac-label-secondary tabular-nums')
                      .children(String(serverCount)),
                ),
              button(h, 'secondary', 'lg')
                .attr(
                  'title',
                  !locked && props.hasConfig && props.dirty ? t('toggle.saveFirst') : undefined,
                )
                .disabled(locked || !props.hasConfig || props.dirty)
                .on('click', OverviewMessage.ClickedAddServer())
                .children(icon(h, 'plus', 'size-3.5'), t('overview.addServer')),
            ),
          props.hasConfig &&
            serverCount > 0 &&
            h.div.class('flex flex-col').children(...props.servers.map(renderRow)),
          props.hasConfig &&
            serverCount === 0 &&
            emptyPanel(
              'server',
              'overview.emptyTitle',
              h.p
                .class('text-[13px] leading-[1.6] text-mac-label-secondary')
                .children(t('overview.emptyLine1'), h.br, t('overview.emptyLine2')),
              button(h, 'secondary', 'xl')
                .attr('title', dirtyReason)
                .disabled(locked || props.dirty)
                .on('click', OverviewMessage.ClickedBearPreset())
                .children(t('overview.bearPreset')),
              h.small
                .class('text-[11px] text-mac-label-secondary')
                .children(t('overview.bearNote')),
            ),
          !props.hasConfig &&
            props.configErrorCode !== 'KeySetupFailed' &&
            emptyPanel(
              'code2',
              'overview.repairTitle',
              h.p
                .class('text-[13px] leading-[1.6] text-mac-label-secondary')
                .children(t('overview.repairBody')),
            ),
        ),
    );
  },
});
