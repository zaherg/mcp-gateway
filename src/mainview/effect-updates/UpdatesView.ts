import { UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Schema as S } from 'effect';

import {
  LocaleSchema,
  UpdateStatusSchema,
  type UpdateStatusValue,
} from '@mcp-gateway/mainview/effect-app/schemas';
import { button, icon, renderAlert } from '@mcp-gateway/mainview/effect-ui';
import { changelogBlocks, changelogSection } from '@mcp-gateway/shared/changelog';
import { type MessageKey, type Translate, translator } from '@mcp-gateway/shared/i18n';
import bundledChangelog from '../../../CHANGELOG.md?raw';

const INLINE = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/;
const CHANGELOG_ITEM_CLASSES = 'mb-1 text-[12px] leading-[1.6] text-mac-label-secondary';

/** Renders inline code and bold; a link keeps its text only, because the window cannot navigate. */
const renderInline = <M>(h: Html.H<M>, text: string) =>
  text.split(INLINE).map((part) => {
    if (part.startsWith('`'))
      return h.code.class('font-mono text-[11px]').children(part.slice(1, -1));
    if (part.startsWith('**')) return h.strong.children(part.slice(2, -2));
    if (part.startsWith('[') && part.endsWith(')')) return part.slice(1, part.indexOf(']('));
    return part;
  });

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

export const updateProgressLabel = (update: UpdateStatusValue): string => {
  const progressPercent = update.progressPercent ?? null;
  const clampedPercent =
    progressPercent !== null ? Math.min(100, Math.max(0, progressPercent)) : null;
  const downloadedBytes = update.downloadedBytes ?? null;
  const totalBytes = update.totalBytes ?? null;
  return [
    clampedPercent !== null ? `${clampedPercent}%` : null,
    downloadedBytes !== null && downloadedBytes > 0
      ? totalBytes !== null && totalBytes > 0
        ? `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
        : formatBytes(downloadedBytes)
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
};

export const UpdatesProps = S.Struct({
  locale: LocaleSchema,
  updateState: UpdateStatusSchema,
  error: S.NullOr(S.String),
  changelogText: S.optional(S.String),
  linkDisabled: S.optional(S.Boolean),
});
export const UpdatesModel = S.Struct({});
export const UpdatesMessage = UiSchema.TaggedEnum({
  DismissedError: {},
  ClickedFullChangelog: {},
});
export const UpdatesEvent = UiSchema.TaggedEnum({
  RequestedDismissError: {},
  RequestedOpenChangelog: {},
});

export const UpdatesView = Html.component({
  name: 'UpdatesView',
  props: UpdatesProps,
  model: UpdatesModel,
  message: UpdatesMessage,
  events: UpdatesEvent,
}).make({
  init: ($) => $.set({}),
  update: {
    DismissedError: ($) => $.emit(UpdatesEvent.RequestedDismissError()),
    ClickedFullChangelog: ($) => $.emit(UpdatesEvent.RequestedOpenChangelog()),
  },
  view: (h) => {
    const { updateState, error } = h.props;
    const t = translator(h.props.locale);
    const inProgress = updateState.phase === 'downloading';
    const progressPercent = updateState.progressPercent ?? null;
    const clampedPercent =
      progressPercent !== null ? Math.min(100, Math.max(0, progressPercent)) : null;
    const downloadedBytes = updateState.downloadedBytes ?? 0;
    const indeterminate =
      inProgress && (clampedPercent === null || (clampedPercent === 0 && downloadedBytes === 0));
    const showProgress = updateState.supported && inProgress;
    const busyProgress =
      inProgress && (indeterminate || clampedPercent === null || clampedPercent < 100);
    const progressLabel = updateProgressLabel(updateState);
    const statusText = updateStatusText(updateState, t);

    const renderChangelogBlocks = (markdown: string) =>
      h.div.children(
        ...changelogBlocks(markdown).map((block, i) =>
          block.kind === 'list'
            ? h.ul
                .key(`changelog-block-${i}`)
                .class('list-disc pl-5')
                .children(
                  ...block.items.map((item, j) =>
                    h.li
                      .key(`changelog-block-${i}-item-${j}`)
                      .class(CHANGELOG_ITEM_CLASSES)
                      .children(...renderInline(h, item)),
                  ),
                )
            : block.kind === 'heading'
              ? h.h3
                  .key(`changelog-block-${i}`)
                  .class('mt-3 mb-1 text-[12px] font-semibold text-mac-label first:mt-0')
                  .children(block.text)
              : h.p
                  .key(`changelog-block-${i}`)
                  .class(CHANGELOG_ITEM_CLASSES)
                  .children(...renderInline(h, block.text)),
        ),
      );

    const installedVersion = updateState.installedVersion;
    const releaseNotes = installedVersion
      ? changelogSection(h.props.changelogText ?? bundledChangelog, installedVersion)
      : null;
    const hasIncomingUpdate =
      updateState.supported &&
      updateState.availableVersion !== null &&
      (updateState.phase === 'available' ||
        updateState.phase === 'downloading' ||
        updateState.phase === 'ready' ||
        updateState.phase === 'restarting');
    const availableVersion = hasIncomingUpdate ? updateState.availableVersion : null;
    const incomingReleaseNotes =
      availableVersion && updateState.availableReleaseNotes
        ? updateState.availableReleaseNotes
        : null;

    const incomingReleaseNotesSection =
      availableVersion && incomingReleaseNotes
        ? h.div
            .attr('data-updates-available-changelog', availableVersion)
            .class('rounded-mac-item border border-mac-border bg-mac-group px-4 py-3')
            .children(
              h.div
                .class('mb-2 flex items-center gap-2')
                .children(
                  h.h2
                    .class('m-0 text-[13px] font-semibold text-mac-label')
                    .children(t('whatsNew.title', { version: availableVersion })),
                  h.span
                    .class(
                      `rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        updateState.phase === 'ready'
                          ? 'bg-mac-green/15 text-mac-green'
                          : 'bg-mac-blue/15 text-mac-blue'
                      }`,
                    )
                    .children(t('updates.newVersionBadge')),
                ),
              renderChangelogBlocks(incomingReleaseNotes),
            )
        : null;

    const releaseNotesSection = incomingReleaseNotesSection
      ? installedVersion && releaseNotes
        ? h.details
            .attr('data-updates-changelog', installedVersion)
            .class('rounded-mac-item border border-mac-border bg-mac-group px-4 py-3')
            .children(
              h.summary
                .class(
                  'cursor-pointer text-[12px] font-medium text-mac-label-secondary select-none hover:text-mac-label',
                )
                .children(t('updates.installedReleaseNotes', { version: installedVersion })),
              h.div
                .class('mt-2.5 border-t border-mac-separator pt-2.5')
                .children(renderChangelogBlocks(releaseNotes)),
            )
        : null
      : h.div
          .attr('data-updates-changelog', installedVersion ?? '')
          .class('rounded-mac-item border border-mac-border bg-mac-group px-4 py-3')
          .children(
            installedVersion &&
              h.h2
                .class('mb-2 text-[13px] font-semibold text-mac-label')
                .children(t('whatsNew.title', { version: installedVersion })),
            releaseNotes
              ? renderChangelogBlocks(releaseNotes)
              : h.p
                  .class('m-0 text-[12px] leading-[1.6] text-mac-label-secondary')
                  .children(t('updates.noReleaseNotes')),
          );

    return h.div.class('grid min-w-0 gap-4').children(
      error &&
        renderAlert(h, {
          dismissLabel: t('common.dismissError'),
          onDismiss: UpdatesMessage.DismissedError(),
          content: error,
          className: 'mb-0',
        }),
      !updateState.supported &&
        h.p
          .class('m-0 text-[13px] leading-[1.6] text-mac-label-secondary')
          .children(t('updates.unsupported')),
      updateState.supported &&
        updateState.phase === 'ready' &&
        h.p
          .class(
            'm-0 flex items-start gap-2 rounded-mac-item border border-mac-border bg-mac-group px-3.5 py-2.5 text-[12px] leading-[1.5] text-mac-label-secondary',
          )
          .children(
            icon(h, 'circleHelp', 'mt-0.5 size-3.5 shrink-0 text-mac-label-secondary'),
            h.span.children(t('updates.restartNote')),
          ),
      showProgress &&
        h.div.children(
          h.div
            .class('update-progress')
            .attrs({
              role: 'progressbar',
              'aria-label': t('updates.progress'),
              'aria-valuemin': '0',
              'aria-valuemax': '100',
              'aria-valuetext': indeterminate ? statusText : progressLabel || statusText,
              'aria-busy': String(busyProgress),
              'aria-valuenow':
                !indeterminate && clampedPercent !== null ? String(clampedPercent) : undefined,
              'data-indeterminate': indeterminate ? 'true' : undefined,
            })
            .children(
              indeterminate || clampedPercent === null
                ? h.span
                : h.span.style({ width: `${clampedPercent}%` }),
            ),
          !indeterminate &&
            progressLabel &&
            h.p.class('mt-1.5 mb-0 text-[11px] text-mac-label-secondary').children(progressLabel),
        ),
      incomingReleaseNotesSection,
      releaseNotesSection,
      h.div.class('flex justify-start').children(
        button(h, 'link', 'lg', 'text-[12px]')
          .disabled(Boolean(h.props.linkDisabled))
          .on('click', () => UpdatesMessage.ClickedFullChangelog())
          .children(t('updates.viewFullChangelog')),
      ),
    );
  },
});
