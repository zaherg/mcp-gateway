import { Command, type Component, UiSchema } from '@effect/ui';
import { Html, HtmlSubscription } from '@effect/ui/html';
import { Effect, Layer, Option, Schema } from 'effect';

import { LocaleSchema } from '@mcp-gateway/mainview/effect-app/schemas';
import {
  formatRpcError,
  GatewayRpc,
  type RpcOutcome,
} from '@mcp-gateway/mainview/effect-app/services';
import {
  applyLogPage,
  availableLogServers,
  EMPTY_LOG_BUFFER,
  filterLogEntries,
  formatLogEntryForCopy,
} from '@mcp-gateway/mainview/effect-logs/buffer';
import { LogsDom } from '@mcp-gateway/mainview/effect-logs/services';
import {
  button,
  INPUT_CLASSES,
  icon,
  PANEL_CLASSES,
  renderAlert,
  renderNativeSelect,
  renderSwitch,
} from '@mcp-gateway/mainview/effect-ui';
import { translator } from '@mcp-gateway/shared/i18n';
import {
  LOG_LEVELS,
  LOG_LIMITS,
  type LogEntry,
  type LogLevel,
  type LogPage,
} from '@mcp-gateway/shared/types';

const S = Schema;
export const LogLevelSchema = S.Literals(LOG_LEVELS);
export const LogLevelFilterSchema = S.Union([LogLevelSchema, S.Literal('')]);

export const LogEntrySchema = S.Struct({
  id: S.Number,
  time: S.String,
  server: S.NullOr(S.String),
  level: LogLevelSchema,
  source: S.Literals(['logger', 'stderr', 'controller']),
  text: S.String,
  truncated: S.Boolean,
});

export const LogPageSchema = S.Struct({
  entries: S.Array(LogEntrySchema),
  cursor: S.Number,
  generation: S.Number,
  gap: S.Boolean,
  hasMore: S.Boolean,
});

export const PollPhaseSchema = S.Literals(['polling', 'clearing']);
export const LogsProps = S.Struct({ servers: S.Array(S.String), locale: LocaleSchema });

export const LogsModel = S.Struct({
  entries: S.Array(LogEntrySchema),
  cursor: S.Number,
  bufferGeneration: S.NullOr(S.Number),
  gap: S.Boolean,
  level: LogLevelFilterSchema,
  server: S.String,
  text: S.String,
  followTail: S.Boolean,
  infoOpen: S.Boolean,
  copiedId: S.NullOr(S.Number),
  readError: S.NullOr(S.String),
  clearError: S.NullOr(S.String),
  pollPhase: PollPhaseSchema,
});

const LogErrorFields = { kind: S.Literals(['rpc', 'bridge']), message: S.String };

export const LogsMessage = UiSchema.TaggedEnum({
  PollTicked: {},
  PollSucceeded: { page: LogPageSchema },
  PollFailed: LogErrorFields,
  ClickedClear: {},
  ClearSucceeded: {},
  ClearFailed: LogErrorFields,
  ChangedLevel: { level: S.String },
  ChangedServer: { server: S.String },
  ChangedSearch: { text: S.String },
  ToggledFollowTail: {},
  ScrolledList: {},
  MeasuredScrollBottom: { atBottom: S.Boolean },
  ToggledInfo: {},
  DismissedReadError: {},
  DismissedClearError: {},
  ClickedCopy: { entryId: S.Number, text: S.String },
  CopyCompleted: { entryId: S.Number, copied: S.Boolean },
  CopyBadgeExpired: { entryId: S.Number },
  PressedFindShortcut: {},
});

const runLogRpc = (
  effect: Effect.Effect<RpcOutcome<LogPage>>,
  onSuccess: (page: LogPage) => typeof LogsMessage.Type,
  onFailure: (error: { kind: 'rpc' | 'bridge'; message: string }) => typeof LogsMessage.Type,
) =>
  effect.pipe(
    Effect.timeoutOption(`${LOG_LIMITS.requestTimeoutMs} millis`),
    Effect.map((maybe) => {
      if (Option.isNone(maybe))
        return onFailure({ kind: 'bridge', message: 'Local log request timed out.' });
      const outcome = maybe.value;
      if (outcome.ok) return onSuccess(outcome.value);
      return onFailure({ kind: outcome.error.kind, message: formatRpcError(outcome.error) });
    }),
  );

export class ReadLogsPage extends Command.Service<ReadLogsPage>()('mcp-gateway/logs/ReadLogsPage', {
  args: { after: S.Number },
  success: LogsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      GatewayRpc,
      (rpc) =>
        ({ after }) =>
          runLogRpc(
            rpc.readLogs({ after }),
            (page) => LogsMessage.PollSucceeded({ page }),
            LogsMessage.PollFailed,
          ),
    ),
  );
}

export class ClearLogs extends Command.Service<ClearLogs>()('mcp-gateway/logs/ClearLogs', {
  args: {},
  success: LogsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      GatewayRpc,
      (rpc) => () =>
        runLogRpc(rpc.clearLogs(), () => LogsMessage.ClearSucceeded(), LogsMessage.ClearFailed),
    ),
  );
}

export class CopyLogEntry extends Command.Service<CopyLogEntry>()('mcp-gateway/logs/CopyLogEntry', {
  args: { entryId: S.Number, text: S.String },
  success: LogsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      LogsDom,
      (dom) =>
        ({ entryId, text }) =>
          Effect.map(dom.copyText(text), (copied) =>
            LogsMessage.CopyCompleted({ entryId, copied }),
          ),
    ),
  );
}

export class FocusSearch extends Command.Service<FocusSearch>()('mcp-gateway/logs/FocusSearch', {
  args: {},
}) {
  static readonly layer = this.toLayer(Effect.map(LogsDom, (dom) => () => dom.focusSearchInput()));
}

export class ScrollToBottom extends Command.Service<ScrollToBottom>()(
  'mcp-gateway/logs/ScrollToBottom',
  { args: {} },
) {
  static readonly layer = this.toLayer(Effect.map(LogsDom, (dom) => () => dom.scrollToBottom()));
}

export class CheckScrollBottom extends Command.Service<CheckScrollBottom>()(
  'mcp-gateway/logs/CheckScrollBottom',
  { args: {}, success: LogsMessage, mode: 'switch' },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      LogsDom,
      (dom) => () =>
        Effect.map(dom.isScrolledToBottom(), (atBottom) =>
          LogsMessage.MeasuredScrollBottom({ atBottom }),
        ),
    ),
  );
}

export const SchedulePollWait = Command.make(
  'mcp-gateway/logs/SchedulePollWait',
  { args: { delayMs: S.Number }, mode: 'switch' },
  ({ delayMs }) => Effect.sleep(`${delayMs} millis`).pipe(Effect.as(LogsMessage.PollTicked())),
);

export const ExpireCopyBadge = Command.make(
  'mcp-gateway/logs/ExpireCopyBadge',
  { args: { entryId: S.Number }, mode: 'switch' },
  ({ entryId }) =>
    Effect.sleep('1500 millis').pipe(Effect.as(LogsMessage.CopyBadgeExpired({ entryId }))),
);

export const LogsCommandLayers = Layer.mergeAll(
  ReadLogsPage.layer,
  ClearLogs.layer,
  CopyLogEntry.layer,
  FocusSearch.layer,
  ScrollToBottom.layer,
  CheckScrollBottom.layer,
);

const LEVEL_PILL_BASE =
  'rounded-[4px] px-1.5 py-[1px] text-center text-[10px] font-semibold uppercase whitespace-nowrap';
const LEVEL_PILL_TONES: Record<LogLevel, string> = {
  debug: 'bg-mac-fill-secondary text-mac-label',
  info: 'bg-mac-blue/16 text-mac-link',
  warn: 'bg-mac-orange/20 text-mac-orange',
  error: 'bg-mac-red/18 text-mac-red-ink',
};

const EMPTY_LOG_STATE = {
  ...EMPTY_LOG_BUFFER,
  entries: [] as LogEntry[],
  readError: null,
  clearError: null,
  pollPhase: 'polling' as const,
};

type LogsStep = Component.Step<typeof LogsModel.Type, typeof LogsMessage.Type, never, never>;

const followTail = (
  $: LogsStep,
  patch: Partial<typeof LogsModel.Type>,
  follow = $.model.followTail,
) => {
  const step = $.evolve(patch);
  return follow ? step.run(ScrollToBottom.make()) : step;
};

export const LogsView = Html.component({
  name: 'LogsView',
  props: LogsProps,
  model: LogsModel,
  message: LogsMessage,
}).make({
  init: ($) =>
    $.set({
      ...EMPTY_LOG_STATE,
      level: '',
      server: '',
      text: '',
      followTail: true,
      infoOpen: false,
      copiedId: null,
    }).run(ReadLogsPage.make({ after: 0 })),
  update: {
    PollTicked: ($) =>
      $.model.pollPhase === 'polling'
        ? $.run(ReadLogsPage.make({ after: $.model.cursor }))
        : $.model,
    PollSucceeded: ($, { page }) => {
      if ($.model.pollPhase !== 'polling') return $.model;
      const next = $.evolve({ ...applyLogPage($.model, page), readError: null }).run(
        SchedulePollWait.make({ delayMs: page.hasMore ? 0 : 2000 }),
      );
      return $.model.followTail && page.entries.length > 0 ? next.run(ScrollToBottom.make()) : next;
    },
    PollFailed: ($, { kind, message }) =>
      $.model.pollPhase !== 'polling'
        ? $.model
        : $.evolve({
            readError: kind === 'rpc' ? message : translator($.props.locale)('logs.readFailed'),
          }).run(SchedulePollWait.make({ delayMs: 2000 })),
    ClickedClear: ($) =>
      $.model.pollPhase === 'clearing'
        ? $.model
        : $.evolve({ pollPhase: 'clearing' as const, clearError: null }).run(
            Command.interrupt(ReadLogsPage),
            Command.interrupt(SchedulePollWait),
            ClearLogs.make(),
          ),
    ClearSucceeded: ($) => $.evolve(EMPTY_LOG_STATE).run(ReadLogsPage.make({ after: 0 })),
    ClearFailed: ($, { kind, message }) =>
      $.evolve({
        clearError: kind === 'rpc' ? message : translator($.props.locale)('logs.clearFailed'),
        pollPhase: 'polling' as const,
      }).run(ReadLogsPage.make({ after: $.model.cursor })),
    ChangedLevel: ($, { level }) =>
      followTail($, { level: LOG_LEVELS.find((item) => item === level) ?? '' }),
    ChangedServer: ($, { server }) => followTail($, { server }),
    ChangedSearch: ($, { text }) => followTail($, { text }),
    ToggledFollowTail: ($) =>
      followTail($, { followTail: !$.model.followTail }, !$.model.followTail),
    ScrolledList: ($) => $.run(CheckScrollBottom.make()),
    MeasuredScrollBottom: ($, { atBottom }) =>
      atBottom === $.model.followTail ? $.model : $.evolve({ followTail: atBottom }),
    ToggledInfo: ($) => $.evolve({ infoOpen: (open) => !open }),
    DismissedReadError: ($) => $.evolve({ readError: null }),
    DismissedClearError: ($) => $.evolve({ clearError: null }),
    ClickedCopy: ($, { entryId, text }) => $.run(CopyLogEntry.make({ entryId, text })),
    CopyCompleted: ($, { entryId, copied }) =>
      copied ? $.evolve({ copiedId: entryId }).run(ExpireCopyBadge.make({ entryId })) : $.model,
    CopyBadgeExpired: ($, { entryId }) =>
      $.model.copiedId === entryId ? $.evolve({ copiedId: null }) : $.model,
    PressedFindShortcut: ($) => $.run(FocusSearch.make()),
  },
  subscriptions: () => [
    HtmlSubscription.onDocument(
      'keydown',
      (e) =>
        (e.meta || e.ctrl) && e.key.toLowerCase() === 'f'
          ? LogsMessage.PressedFindShortcut()
          : undefined,
      { preventDefault: true },
    ),
  ],
  view: (h, model) => {
    const t = translator(h.props.locale);
    const filtered = filterLogEntries(model.entries, model);
    const serverOptions = availableLogServers(h.props.servers, model.entries);
    const clearing = model.pollPhase === 'clearing' || h.isRunning(ClearLogs);
    const appSource = t('logs.appSource');

    const filterSelect = (
      value: string,
      ariaLabel: string,
      allLabel: string,
      values: readonly string[],
      wrapperClass: string,
      onChange: (value: string) => typeof LogsMessage.Type,
    ) =>
      renderNativeSelect(h, {
        value,
        ariaLabel,
        width: 'fit',
        wrapperClass,
        onChange,
        options: [{ value: '', label: allLabel }, ...values.map((v) => ({ value: v, label: v }))],
      });

    const errorAlert = (content: string | null, onDismiss: typeof LogsMessage.Type) =>
      content !== null &&
      renderAlert(h, { dismissLabel: t('common.dismissError'), onDismiss, content });

    const renderEntry = (entry: LogEntry) =>
      h.div
        .key(String(entry.id))
        .class(
          'flex flex-col gap-1 border-b border-mac-separator px-2.5 py-1.5 font-mono text-[11px] leading-[1.5] select-text last:border-b-0',
        )
        .children(
          h.div.class('flex min-w-0 items-center gap-2').children(
            h.time
              .class('whitespace-nowrap text-mac-label-secondary tabular-nums')
              .children(entry.time),
            h.span
              .class(`${LEVEL_PILL_BASE} ${LEVEL_PILL_TONES[entry.level]}`)
              .children(entry.level),
            h.span
              .class('min-w-0 truncate text-mac-label-secondary')
              .children(entry.server ?? appSource),
            button(h, 'ghost', 'icon', 'ml-auto')
              .attr('aria-label', 'Copy log entry')
              .on(
                'click',
                LogsMessage.ClickedCopy({
                  entryId: entry.id,
                  text: formatLogEntryForCopy(entry, appSource),
                }),
              )
              .children(icon(h, model.copiedId === entry.id ? 'check' : 'copy')),
          ),
          h.div
            .class('min-w-0 whitespace-pre-wrap wrap-anywhere text-mac-label')
            .children(entry.text, entry.truncated ? ` (${t('logs.truncated')})` : ''),
        );

    return h.section
      .class(`${PANEL_CLASSES} logs-panel flex min-w-0 flex-1 flex-col p-4`)
      .attr('aria-label', t('logs.title'))
      .children(
        h.div.class('mb-3 flex flex-wrap items-center gap-2').children(
          filterSelect(
            model.level,
            t('logs.level'),
            t('logs.allLevels'),
            LOG_LEVELS,
            'shrink-0',
            (level) => LogsMessage.ChangedLevel({ level }),
          ),
          filterSelect(
            model.server,
            t('logs.server'),
            t('logs.allServers'),
            serverOptions,
            'max-w-44 shrink-0',
            (server) => LogsMessage.ChangedServer({ server }),
          ),
          h.div.class('min-w-28 flex-1').children(
            h.input
              .class(INPUT_CLASSES)
              .attrs({
                'data-slot': 'input',
                'aria-label': t('logs.search'),
                placeholder: `${t('logs.search')} (⌘F)`,
                maxlength: String(LOG_LIMITS.queryTextCharacters),
              })
              .value(model.text)
              .on('input', ({ value }) => LogsMessage.ChangedSearch({ text: value }))
              .on('change', ({ value }) => LogsMessage.ChangedSearch({ text: value })),
          ),
          h.label
            .class(
              'inline-flex shrink-0 cursor-pointer items-center gap-2 px-1 text-[13px] font-medium text-mac-label select-none',
            )
            .attr('for', 'logs-follow-tail')
            .children(
              renderSwitch(h, {
                id: 'logs-follow-tail',
                ariaLabel: 'Follow Tail',
                checked: model.followTail,
                onToggle: () => LogsMessage.ToggledFollowTail(),
              }),
              h.span.children('Follow Tail'),
            ),
          button(h, 'ghost', 'icon')
            .attrs({ 'aria-label': t('logs.clear'), title: t('logs.clear') })
            .disabled(clearing)
            .on('click', LogsMessage.ClickedClear())
            .children(icon(h, 'eraser')),
          button(h, 'ghost', 'icon')
            .attrs({
              'aria-label': t('logs.sensitiveTitle'),
              'aria-expanded': String(model.infoOpen),
              title: `${t('logs.sensitiveTitle')} ${t('logs.sensitiveBody')}`,
            })
            .on('click', LogsMessage.ToggledInfo())
            .children(icon(h, 'circleHelp')),
        ),
        model.infoOpen &&
          h.div
            .class('mb-3 rounded-mac-item border border-mac-border bg-mac-group px-3 py-2.5')
            .children(
              h.p
                .class('m-0 text-[12px] text-mac-label')
                .children(
                  h.strong.children(t('logs.sensitiveTitle')),
                  ` ${t('logs.sensitiveBody')}`,
                ),
              h.p.class('m-0 mt-1 text-[11px] text-mac-label-secondary').children(
                t('logs.limits', {
                  entries: LOG_LIMITS.entries,
                  megabytes: LOG_LIMITS.bytes / 1024 / 1024,
                  kilobytes: LOG_LIMITS.entryBytes / 1024,
                }),
              ),
            ),
        errorAlert(model.readError, LogsMessage.DismissedReadError()),
        errorAlert(model.clearError, LogsMessage.DismissedClearError()),
        model.gap &&
          h.p
            .attr('role', 'status')
            .class('mb-2 text-[12px] text-mac-label-secondary')
            .children(t('logs.gap')),
        h.section
          .class(
            'log-entries min-h-[200px] flex-1 overflow-auto rounded-mac-item border border-mac-border bg-mac-field select-text',
          )
          .attrs({ tabindex: '0', 'aria-label': t('logs.entries') })
          .on('scroll', LogsMessage.ScrolledList())
          .children(
            filtered.length > 0
              ? h.div.class('flex flex-col').children(...filtered.map(renderEntry))
              : h.p
                  .class(
                    'flex flex-col items-center gap-3 px-6 py-10 text-center text-[13px] leading-[1.6] text-mac-label-secondary',
                  )
                  .children(t(model.entries.length > 0 ? 'logs.noMatches' : 'logs.empty')),
          ),
      );
  },
});
