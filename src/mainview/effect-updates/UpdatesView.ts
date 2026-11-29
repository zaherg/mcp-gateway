import { UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Schema as S } from 'effect';

import {
  LocaleSchema,
  UpdateStatusSchema,
  type UpdateStatusValue,
} from '@mcp-gateway/mainview/effect-app/schemas';
import {
  button,
  DIALOG_INTRO_CLASSES,
  icon,
  renderAlert,
  renderToggleRow,
} from '@mcp-gateway/mainview/effect-ui';
import { type MessageKey, type Translate, translator } from '@mcp-gateway/shared/i18n';

// The clock format follows the macOS region, not the interface language, as it did before.
export const updateCheckedLabel = (value: string | null, t: Translate): string => {
  if (!value) return t('updates.notChecked');
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? t('updates.checkTimeUnavailable')
    : t('updates.lastChecked', {
        time: date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      });
};

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const VERSIONED_STATUS: Partial<
  Record<UpdateStatusValue['phase'], readonly [MessageKey, MessageKey]>
> = {
  downloading: ['updates.status.downloadingVersion', 'updates.status.downloading'],
  available: ['updates.status.availableVersion', 'updates.status.available'],
  ready: ['updates.status.readyVersion', 'updates.status.ready'],
};

export const updateStatusText = (update: UpdateStatusValue, t: Translate): string => {
  const pair = VERSIONED_STATUS[update.phase];
  if (pair)
    return update.availableVersion ? t(pair[0], { version: update.availableVersion }) : t(pair[1]);
  if (update.phase === 'error') return update.error ?? t('common.updateOperationFailed');
  if (update.phase === 'idle')
    return t(update.checkedAt ? 'updates.status.upToDate' : 'updates.status.neverChecked');
  return t(update.phase === 'checking' ? 'updates.status.checking' : 'updates.status.restarting');
};

export const UpdatesProps = S.Struct({
  locale: LocaleSchema,
  updateState: UpdateStatusSchema,
  busy: S.Boolean,
  updateBusy: S.Boolean,
  configurationLocked: S.Boolean,
  error: S.NullOr(S.String),
});
export const UpdatesModel = S.Struct({});
export const UpdatesMessage = UiSchema.TaggedEnum({
  DismissedError: {},
  ClickedCheck: {},
  ClickedInstallOrRelaunch: {},
  ToggledAutomatic: { automatic: S.Boolean },
});
export const UpdatesEvent = UiSchema.TaggedEnum({
  RequestedDismissError: {},
  RequestedCheck: {},
  RequestedInstall: {},
  RequestedRestart: {},
  RequestedToggleAutomatic: { automatic: S.Boolean },
});

export const UpdatesView = Html.component({
  name: 'UpdatesView',
  props: UpdatesProps,
  model: UpdatesModel,
  message: UpdatesMessage,
  events: UpdatesEvent,
}).make({
  init: ($) => {
    const step = $.set({});
    return $.props.updateState.supported && $.props.updateState.phase === 'idle'
      ? step.emit(UpdatesEvent.RequestedCheck())
      : step;
  },
  update: {
    DismissedError: ($) => $.emit(UpdatesEvent.RequestedDismissError()),
    ClickedCheck: ($) => $.emit(UpdatesEvent.RequestedCheck()),
    ClickedInstallOrRelaunch: ($) =>
      $.emit(
        $.props.updateState.phase === 'ready'
          ? UpdatesEvent.RequestedRestart()
          : UpdatesEvent.RequestedInstall(),
      ),
    ToggledAutomatic: ($, { automatic }) =>
      $.emit(UpdatesEvent.RequestedToggleAutomatic({ automatic })),
  },
  view: (h) => {
    const { updateState, busy, updateBusy, configurationLocked, error } = h.props;
    const t = translator(h.props.locale);
    const updateReady = updateState.phase === 'ready';
    const updateAvailable =
      updateState.phase === 'available' || Boolean(updateState.availableVersion);
    const inProgress = updateState.phase === 'checking' || updateState.phase === 'downloading';
    const toggleDisabled =
      busy || updateBusy || configurationLocked || updateState.phase === 'restarting';
    const actionsDisabled = toggleDisabled || inProgress;
    const progressPercent = updateState.progressPercent ?? null;
    const downloadedBytes = updateState.downloadedBytes ?? null;
    const totalBytes = updateState.totalBytes ?? null;

    const progressLabel = [
      progressPercent !== null ? `${progressPercent}%` : null,
      downloadedBytes !== null && downloadedBytes > 0
        ? totalBytes !== null && totalBytes > 0
          ? `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
          : formatBytes(downloadedBytes)
        : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const statusText = updateStatusText(updateState, t);

    const summaryRow = (label: string, value: string, role?: 'status') =>
      h.div
        .class('grid min-w-0 gap-1')
        .children(
          h.span.class('text-[12px] font-normal text-mac-label-secondary').children(label),
          h.strong
            .attr('role', role)
            .class('text-[13px] leading-[1.5] font-medium wrap-anywhere text-mac-label')
            .children(value),
        );

    return h.div.class('min-w-0').children(
      h.p.class(`${DIALOG_INTRO_CLASSES} mb-4`).children(t('updates.intro')),
      error &&
        renderAlert(h, {
          dismissLabel: t('common.dismissError'),
          onDismiss: UpdatesMessage.DismissedError(),
          content: error,
        }),
      !updateState.supported
        ? h.p
            .class('text-[13px] leading-[1.6] text-mac-label-secondary')
            .children(t('updates.unsupported'))
        : [
            h.div
              .class(
                'grid grid-cols-[repeat(auto-fit,minmax(min(180px,100%),1fr))] gap-x-5 gap-y-3 rounded-mac-item border border-mac-border bg-mac-group px-4 py-3.5',
              )
              .children(
                summaryRow(
                  t('updates.installed'),
                  updateState.installedVersion ?? t('updates.unknown'),
                ),
                summaryRow(t('updates.statusLabel'), statusText, 'status'),
                updateState.availableVersion &&
                  summaryRow(t('updates.availableLabel'), updateState.availableVersion),
              ),
            (inProgress || progressPercent !== null) &&
              h.div.children(
                h.div
                  .class('update-progress')
                  .attrs({
                    role: 'progressbar',
                    'aria-label': t('updates.progress'),
                    'aria-valuemin': '0',
                    'aria-valuemax': '100',
                    'aria-valuetext': progressLabel || statusText,
                    'aria-busy': String(inProgress),
                    'aria-valuenow': progressPercent !== null ? String(progressPercent) : undefined,
                  })
                  .children(
                    progressPercent !== null
                      ? h.span.style({ width: `${Math.min(100, Math.max(0, progressPercent))}%` })
                      : h.span,
                  ),
                progressLabel &&
                  h.p.class('mt-1 text-[11px] text-mac-label-secondary').children(progressLabel),
              ),
            h.p
              .class('mt-3 text-[11px] text-mac-label-secondary')
              .children(updateCheckedLabel(updateState.checkedAt, t)),
            renderToggleRow(h, {
              id: 'updates-automatic',
              key: 'updates-automatic',
              label: t('updates.automatic'),
              description: t('updates.automaticDescription'),
              className: 'mt-3 border-y border-mac-separator',
              disabled: toggleDisabled,
              checked: updateState.automaticUpdates,
              onToggle: (automatic) => UpdatesMessage.ToggledAutomatic({ automatic }),
            }),
            h.div.class('mt-4 flex flex-wrap gap-2').children(
              button(h, 'secondary', 'xl')
                .disabled(actionsDisabled)
                .on('click', () => UpdatesMessage.ClickedCheck())
                .children(
                  t(updateState.phase === 'checking' ? 'updates.checkingButton' : 'updates.check'),
                ),
              (updateAvailable || updateReady) &&
                button(h, 'default', 'xl')
                  .disabled(updateReady ? toggleDisabled : actionsDisabled)
                  .on('click', () => UpdatesMessage.ClickedInstallOrRelaunch())
                  .children(
                    updateState.phase === 'downloading'
                      ? t('updates.downloadingButton')
                      : 'Install and Relaunch',
                  ),
            ),
            h.p
              .class(
                'mt-4 flex items-start gap-2 text-[11px] leading-[1.6] text-mac-label-secondary',
              )
              .children(
                icon(h, 'circleHelp', 'mt-0.5 size-4 shrink-0'),
                ' ',
                t('updates.restartNote'),
              ),
          ],
    );
  },
});
