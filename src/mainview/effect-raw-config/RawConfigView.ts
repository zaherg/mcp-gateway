import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import { Command, type Component, Mount, Subscription, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Layer, Option, Queue, Redacted, Schema, Stream } from 'effect';

import { formatImportNotice } from '@mcp-gateway/mainview/effect-app/logic';
import {
  ConfigFormatSchema,
  ImportOutcomeSchema,
  LocaleSchema,
} from '@mcp-gateway/mainview/effect-app/schemas';
import { GatewayRpc } from '@mcp-gateway/mainview/effect-app/services';
import { DocumentSchema } from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import { button, icon, PANEL_CLASSES } from '@mcp-gateway/mainview/effect-ui';
import { jsonEditing } from '@mcp-gateway/mainview/lib/json-editing';
import {
  CONFIG_TOO_LARGE,
  type ConfigFormat,
  type ConfigIssue,
  formatConfigDocument,
  MAX_CONFIG_BYTES,
  parseConfigTree,
} from '@mcp-gateway/shared/config-document';
import { type MessageKey, type Translate, translator } from '@mcp-gateway/shared/i18n';

const S = Schema;
const RedactedStr = S.Redacted(S.String);
const PREVIEW_DEBOUNCE_MS = 300;
const PREVIEW_DISPLAY_TIMEOUT_MS = 5_000;
const staticExtensions = [...jsonEditing, lineNumbers()];
const IDLE_FEEDBACK = { kind: 'idle' as const };
const SIMPLE_FEEDBACK: Partial<Record<Feedback['kind'], MessageKey>> = {
  ok: 'raw.checked',
  checking: 'raw.checking',
  unavailable: 'raw.checkUnavailable',
};

const FeedbackSchema = S.Union([
  S.Struct({ kind: S.Literal('idle') }),
  S.Struct({ kind: S.Literal('checking') }),
  S.Struct({ kind: S.Literal('ok'), text: RedactedStr }),
  S.Struct({ kind: S.Literal('unavailable'), text: RedactedStr }),
  S.Struct({
    kind: S.Literal('issue'),
    text: RedactedStr,
    message: S.String,
    at: S.NullOr(S.Struct({ line: S.Number, column: S.Number })),
  }),
]);
type Feedback = typeof FeedbackSchema.Type;

// Uniform endings survive edits; a mixed-ending draft normalizes to LF on its first real edit.
const lineSeparatorOf = (text: string): '\r\n' | '\r' | '\n' | null => {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const loneCr = text.match(/\r(?!\n)/g)?.length ?? 0;
  const loneLf = text.split('\n').length - 1 - crlf;
  if (crlf > 0 && !loneCr && !loneLf) return '\r\n';
  if (loneCr > 0 && !crlf && !loneLf) return '\r';
  return !crlf && !loneCr ? '\n' : null;
};

const fieldBehavior = (fieldId: string, locked: boolean, invalid: boolean) => [
  EditorState.readOnly.of(locked),
  EditorView.editable.of(!locked),
  EditorView.contentAttributes.of({
    id: fieldId,
    tabindex: '0',
    spellcheck: 'false',
    'aria-labelledby': `${fieldId}-label`,
    'aria-describedby': `${fieldId}-feedback`,
    ...(invalid ? { 'aria-invalid': 'true' } : {}),
  }),
];

const positionOf = (text: string, offset: number) => {
  const lines = text.slice(0, Math.max(0, Math.min(offset, text.length))).split(/\r\n|\r|\n/);
  return { line: lines.length, column: (lines.at(-1) ?? '').length + 1 };
};

const feedbackOf = (issue: ConfigIssue | null, text: Redacted.Redacted<string>): Feedback =>
  issue
    ? {
        kind: 'issue',
        text,
        message: issue.message,
        at: issue.offset === undefined ? null : positionOf(Redacted.value(text), issue.offset),
      }
    : { kind: 'ok', text };

const feedbackText = (feedback: Feedback, t: Translate): string => {
  const simple = SIMPLE_FEEDBACK[feedback.kind];
  if (simple) return t(simple);
  if (feedback.kind !== 'issue') return '';
  return feedback.at
    ? t('raw.issueAt', { message: feedback.message, ...feedback.at })
    : feedback.message;
};

const tooLarge = (text: string) => new TextEncoder().encode(text).length > MAX_CONFIG_BYTES;

const currentFeedbackFor = (feedback: Feedback, currentRawText: string): Feedback =>
  'text' in feedback && Redacted.value(feedback.text) !== currentRawText ? IDLE_FEEDBACK : feedback;

const formatDraft = (text: Redacted.Redacted<string>, format: ConfigFormat, t: Translate) => {
  const raw = Redacted.value(text);
  if (tooLarge(raw))
    return {
      ok: false as const,
      feedback: { kind: 'issue' as const, text, message: CONFIG_TOO_LARGE, at: null },
    };
  const parsed = parseConfigTree(raw, format);
  if (!parsed.ok) return { ok: false as const, feedback: feedbackOf(parsed.issue, text) };
  try {
    const formatted = formatConfigDocument(raw, format);
    return formatted === raw
      ? { ok: true as const, changed: false as const }
      : { ok: true as const, changed: true as const, text: Redacted.make(formatted) };
  } catch {
    return {
      ok: false as const,
      feedback: { kind: 'issue' as const, text, message: t('raw.formatFailed'), at: null },
    };
  }
};

export const AttachCodeMirrorArgs = {
  text: RedactedStr,
  revision: S.String,
  dirty: S.Boolean,
  locked: S.Boolean,
  invalid: S.Boolean,
  fieldId: S.String,
  jumpSeq: S.Number,
  jumpLine: S.NullOr(S.Number),
};

export const AttachCodeMirror = Mount.makeStream(
  'mcp-gateway/raw-config/AttachCodeMirror',
  { args: AttachCodeMirrorArgs },
  (host: HTMLDivElement, initialArgs, changes) =>
    Stream.callback<Redacted.Redacted<string>>(
      Effect.fnUntraced(function* (queue) {
        const compartment = new Compartment();
        let currentLocked = initialArgs.locked;
        let currentText = Redacted.value(initialArgs.text);
        let lastEmitted: string | null = null;
        let lastSynced = {
          text: currentText,
          revision: initialArgs.revision,
          dirty: initialArgs.dirty,
        };
        let lastJumpSeq = initialArgs.jumpSeq;

        const listener = EditorView.updateListener.of((update) => {
          if (!update.docChanged || currentLocked) return;
          const nextText = update.state.sliceDoc();
          if (nextText === (lastEmitted ?? currentText)) return;
          lastEmitted = nextText;
          Queue.offerUnsafe(queue, Redacted.make(nextText));
        });

        const buildExtensions = (
          text: string,
          a: { readonly fieldId: string; readonly locked: boolean; readonly invalid: boolean },
        ) => {
          const sep = lineSeparatorOf(text);
          return [
            ...staticExtensions,
            ...(sep === null ? [] : [EditorState.lineSeparator.of(sep)]),
            compartment.of(fieldBehavior(a.fieldId, a.locked, a.invalid)),
            listener,
          ];
        };

        const view = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new EditorView({
                doc: currentText,
                extensions: buildExtensions(currentText, initialArgs),
                parent: host,
              }),
          ),
          (editorView) =>
            Effect.sync(() => {
              editorView.destroy();
              lastEmitted = null;
            }),
        );

        yield* Stream.runForEach(Stream.drop(changes, 1), (args) =>
          Effect.sync(() => {
            const nextRawText = Redacted.value(args.text);
            currentLocked = args.locked;
            currentText = nextRawText;
            view.dispatch({
              effects: compartment.reconfigure(
                fieldBehavior(args.fieldId, args.locked, args.invalid),
              ),
            });

            const prev = lastSynced;
            const cleanOutOfSync = !args.dirty && view.state.doc.toString() !== nextRawText;
            if (
              cleanOutOfSync ||
              prev.text !== nextRawText ||
              prev.revision !== args.revision ||
              prev.dirty !== args.dirty
            ) {
              lastSynced = { text: nextRawText, revision: args.revision, dirty: args.dirty };
              const isEditorEcho =
                args.dirty && prev.revision === args.revision && lastEmitted === nextRawText;
              lastEmitted = null;
              const sameText = prev.text === nextRawText && !cleanOutOfSync;
              if (
                !isEditorEcho &&
                (!sameText || prev.revision !== args.revision || (prev.dirty && !args.dirty))
              ) {
                const { scrollTop, scrollLeft } = view.scrollDOM;
                const { anchor, head } = view.state.selection.main;
                const base = EditorState.create({
                  doc: nextRawText,
                  extensions: buildExtensions(nextRawText, args),
                });
                const limit = base.doc.length;
                view.setState(
                  base.update({
                    selection: { anchor: Math.min(anchor, limit), head: Math.min(head, limit) },
                  }).state,
                );
                if (sameText) Object.assign(view.scrollDOM, { scrollTop, scrollLeft });
              }
            }

            if (args.jumpSeq !== lastJumpSeq) {
              lastJumpSeq = args.jumpSeq;
              if (args.jumpLine !== null) {
                const line = view.state.doc.line(
                  Math.max(1, Math.min(args.jumpLine, view.state.doc.lines)),
                );
                view.dispatch({
                  selection: { anchor: line.from },
                  effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
                });
                view.focus();
              }
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const RawConfigProps = S.Struct({
  locale: LocaleSchema,
  visible: S.Boolean,
  rawOpen: S.Boolean,
  locked: S.Boolean,
  format: ConfigFormatSchema,
  filename: S.String,
  configPath: S.String,
  savedConfigText: RedactedStr,
  doc: DocumentSchema,
  editSequence: S.Number,
  lastImport: S.NullOr(ImportOutcomeSchema),
});

export const RawConfigModel = S.Struct({
  feedback: FeedbackSchema,
  schemaOpen: S.Boolean,
  dismissedImportSeq: S.NullOr(S.Number),
  jumpSeq: S.Number,
  jumpLine: S.NullOr(S.Number),
});

export const RawConfigMessage = UiSchema.TaggedEnum({
  ValidationNeeded: {},
  ValidationDebounced: { text: RedactedStr, format: ConfigFormatSchema },
  ValidationCompleted: { feedback: FeedbackSchema },
  EditorTextChanged: { text: RedactedStr },
  ToggledRawOpen: {},
  ToggledSchemaOpen: {},
  ClickedJumpToLine: { line: S.Number },
  ClickedFormat: {},
  ClickedRevealConfig: {},
  ClickedOpenConfigInEditor: {},
  ClickedImportExternal: {},
  ClickedReset: {},
  ClickedSave: {},
});

export const RawConfigEvent = UiSchema.TaggedEnum({
  ToggledRawOpen: { open: S.Boolean },
  ChangedDoc: { doc: DocumentSchema },
  RequestedRevealConfig: {},
  RequestedOpenConfigInEditor: {},
  RequestedImportExternal: {},
  RequestedDiscardRawConfig: {},
  RequestedSaveRawConfig: {},
});

export const DebounceValidation = Command.make(
  'mcp-gateway/raw-config/DebounceValidation',
  { args: { text: RedactedStr, format: ConfigFormatSchema }, mode: 'switch' },
  ({ text, format }) =>
    Effect.sleep(`${PREVIEW_DEBOUNCE_MS} millis`).pipe(
      Effect.as(RawConfigMessage.ValidationDebounced({ text, format })),
    ),
);

export class RunRemoteValidation extends Command.Service<RunRemoteValidation>()(
  'mcp-gateway/raw-config/RunRemoteValidation',
  { args: { text: RedactedStr }, success: RawConfigMessage, mode: 'switch' },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      GatewayRpc,
      (rpc) =>
        ({ text }) =>
          rpc.validateConfig({ text }).pipe(
            Effect.timeoutOption(`${PREVIEW_DISPLAY_TIMEOUT_MS} millis`),
            Effect.map((o) =>
              RawConfigMessage.ValidationCompleted({
                feedback:
                  Option.isSome(o) && o.value.ok
                    ? feedbackOf(o.value.value.issue, text)
                    : { kind: 'unavailable', text },
              }),
            ),
          ),
    ),
  );
}

export const RawConfigCommandLayers = Layer.mergeAll(RunRemoteValidation.layer);

const SCHEMA_EXAMPLE = `{
  "gateway": {
    "host": "127.0.0.1",
    "port": 8765,
    "token": "<32..512 ASCII chars>",
    "autoStart": false,
    "launchAtLogin": false
  },
  "mcpServers": {
    "stdio-example": {
      "command": "/usr/local/bin/server",
      "args": ["--flag"],
      "env": { "API_KEY": "\${API_KEY}" }
    },
    "http-example": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer \${TOKEN}" }
    }
  }
}`;

const isValidationActive = (props: typeof RawConfigProps.Type) =>
  props.visible && props.rawOpen && !props.locked;

type RawStep = Component.Step<
  typeof RawConfigModel.Type,
  typeof RawConfigMessage.Type,
  typeof RawConfigEvent.Type,
  never
> & { readonly props: typeof RawConfigProps.Type };

const emitDocChange = ($: RawStep, text: Redacted.Redacted<string>) =>
  $.evolve({
    feedback: IDLE_FEEDBACK,
    dismissedImportSeq: $.props.lastImport?.seq ?? $.model.dismissedImportSeq,
  }).emit(
    RawConfigEvent.ChangedDoc({ doc: { text, revision: $.props.doc.revision, dirty: true } }),
  );

const cancelValidation = ($: RawStep) =>
  $.evolve({ feedback: IDLE_FEEDBACK }).run(
    Command.interrupt(DebounceValidation),
    Command.interrupt(RunRemoteValidation),
  );

export const RawConfigView = Html.component({
  name: 'RawConfigView',
  props: RawConfigProps,
  model: RawConfigModel,
  message: RawConfigMessage,
  events: RawConfigEvent,
}).make({
  init: ($) =>
    $.set({
      feedback: IDLE_FEEDBACK,
      schemaOpen: false,
      dismissedImportSeq: $.props.lastImport?.seq ?? null,
      jumpSeq: 0,
      jumpLine: null,
    }),
  subscriptions: ({ props }) => [
    isValidationActive(props) &&
      Subscription.make(
        'validate-trigger',
        [props.format, props.doc.revision, props.doc.dirty, props.editSequence],
        () => Stream.succeed(RawConfigMessage.ValidationNeeded()),
      ),
  ],
  update: {
    ValidationNeeded: ($) =>
      isValidationActive($.props)
        ? $.evolve({ feedback: IDLE_FEEDBACK }).run(
            Command.interrupt(RunRemoteValidation),
            DebounceValidation.make({ text: $.props.doc.text, format: $.props.format }),
          )
        : cancelValidation($),
    ValidationDebounced: ($, { text, format }) => {
      const raw = Redacted.value(text);
      if (!isValidationActive($.props) || raw !== Redacted.value($.props.doc.text)) return $.model;
      if (tooLarge(raw))
        return $.evolve({
          feedback: { kind: 'issue' as const, text, message: CONFIG_TOO_LARGE, at: null },
        });
      const parsed = parseConfigTree(raw, format);
      return parsed.ok
        ? $.evolve({ feedback: { kind: 'checking' as const } }).run(
            RunRemoteValidation.make({ text }),
          )
        : $.evolve({ feedback: feedbackOf(parsed.issue, text) });
    },
    ValidationCompleted: ($, { feedback }) => {
      if (!isValidationActive($.props)) return $.model;
      const next = currentFeedbackFor(feedback, Redacted.value($.props.doc.text));
      return next.kind === 'idle' ? $.model : $.evolve({ feedback: next });
    },
    EditorTextChanged: ($, { text }) => emitDocChange($, text),
    ToggledRawOpen: ($) =>
      $.props.rawOpen
        ? cancelValidation($).emit(RawConfigEvent.ToggledRawOpen({ open: false }))
        : $.emit(RawConfigEvent.ToggledRawOpen({ open: true })),
    ToggledSchemaOpen: ($) => $.evolve({ schemaOpen: !$.model.schemaOpen }),
    ClickedJumpToLine: ($, { line }) => $.evolve({ jumpSeq: $.model.jumpSeq + 1, jumpLine: line }),
    ClickedFormat: ($) => {
      if ($.props.locked) return $.model;
      const result = formatDraft($.props.doc.text, $.props.format, translator($.props.locale));
      if (!result.ok) return $.evolve({ feedback: result.feedback });
      return result.changed ? emitDocChange($, result.text) : $.model;
    },
    ClickedRevealConfig: ($) => $.emit(RawConfigEvent.RequestedRevealConfig()),
    ClickedOpenConfigInEditor: ($) => $.emit(RawConfigEvent.RequestedOpenConfigInEditor()),
    ClickedImportExternal: ($) =>
      $.props.locked || $.props.doc.dirty
        ? $.model
        : $.emit(RawConfigEvent.RequestedImportExternal()),
    ClickedReset: ($) => $.emit(RawConfigEvent.RequestedDiscardRawConfig()),
    ClickedSave: ($) => $.emit(RawConfigEvent.RequestedSaveRawConfig()),
  },
  view: (h, model) => {
    const props = h.props;
    if (!props.visible) return h.text('');

    const t = translator(props.locale);
    const fieldId = 'raw-config-editor';
    const currentRawText = Redacted.value(props.doc.text);
    const current = currentFeedbackFor(model.feedback, currentRawText);
    // Native Save stays authoritative; this only blocks a flagged or not-yet-checked draft.
    const saveReady = current.kind === 'ok' || current.kind === 'unavailable';
    const invalid = current.kind === 'issue';
    const importNotice =
      props.lastImport !== null && props.lastImport.seq !== model.dismissedImportSeq
        ? formatImportNotice(props.lastImport.count)
        : null;
    const issueLine = current.kind === 'issue' ? (current.at?.line ?? null) : null;
    const secBtn = (label: string, disabled: boolean, msg: typeof RawConfigMessage.Type) =>
      button(h, 'secondary', 'xl').disabled(disabled).on('click', msg).children(label);

    return h.section.class(`${PANEL_CLASSES} raw-panel`).children(
      h.button
        .attrs({ type: 'button', 'aria-expanded': String(props.rawOpen) })
        .class(
          'raw-heading group/raw flex w-full cursor-pointer items-center gap-3 rounded-mac-group border-0 bg-transparent px-5 py-4 text-left text-mac-label-secondary transition-[background-color,color] duration-120 select-none hover:bg-mac-fill-quaternary focus-visible:mac-focus-ring',
        )
        .on('click', RawConfigMessage.ToggledRawOpen())
        .children(
          h.span
            .class('flex-1')
            .children(
              h.strong
                .class('block text-[15px] font-semibold text-mac-label')
                .children(t('raw.title')),
              h.small
                .class('mt-0.5 block text-[12px]')
                .children(t('raw.subtitle', { filename: props.filename })),
            ),
          icon(
            h,
            'chevronRight',
            'size-4 shrink-0 transition-transform duration-160 group-aria-expanded/raw:rotate-90',
          ),
        ),
      props.rawOpen &&
        h.div.class('border-t border-mac-separator px-5 pb-5').children(
          h.div
            .key('raw-toolbar')
            .class('mt-3 mb-2 flex items-center justify-between gap-2')
            .children(
              h.p
                .class(
                  'm-0 font-mono text-[12px] wrap-anywhere text-mac-label-secondary tabular-nums select-text',
                )
                .children(props.configPath),
              button(h, 'ghost', 'icon')
                .attrs({
                  'aria-label': 'Schema reference',
                  'aria-expanded': String(model.schemaOpen),
                })
                .on('click', RawConfigMessage.ToggledSchemaOpen())
                .children(icon(h, 'circleHelp', 'size-[15px]')),
            ),
          model.schemaOpen &&
            h.div
              .key('raw-schema-popover')
              .class(
                'schema-popover mb-3 rounded-mac-item border border-mac-border bg-mac-group px-3 py-2.5',
              )
              .children(
                h.p
                  .class('m-0 mb-1.5 text-[12px] text-mac-label-secondary')
                  .children(
                    t('raw.intro'),
                    ' ',
                    t(props.format === 'jsonc' ? 'raw.jsonc' : 'raw.json'),
                  ),
                h.pre
                  .class(
                    'm-0 overflow-x-auto font-mono text-[11px] leading-[1.5] tabular-nums select-text',
                  )
                  .children(SCHEMA_EXAMPLE),
              ),
          h.div
            .key('raw-editor-field')
            .class('mb-3.5 flex min-w-0 flex-col gap-2 last:mb-0')
            .children(
              h.span
                .attr('id', `${fieldId}-label`)
                .class(
                  'flex items-center text-mac-body leading-none font-semibold text-mac-label select-none',
                )
                .children(props.filename),
              h.div
                .key('raw-code-editor')
                .class(invalid ? 'raw-code-editor raw-code-editor-error' : 'raw-code-editor')
                .onMount(
                  AttachCodeMirror({
                    text: props.doc.text,
                    revision: props.doc.revision,
                    dirty: props.doc.dirty,
                    locked: props.locked,
                    invalid,
                    fieldId,
                    jumpSeq: model.jumpSeq,
                    jumpLine: model.jumpLine,
                  }).pipe(Mount.map((text) => RawConfigMessage.EditorTextChanged({ text }))),
                ),
              h.div.class('flex flex-wrap items-center justify-between gap-2').children(
                h.small
                  .attrs({ id: `${fieldId}-feedback`, role: 'status' })
                  .class(
                    `text-[12px] leading-[1.5] font-normal select-text ${invalid ? 'text-mac-red-ink' : 'text-mac-label-secondary'}`,
                  )
                  .children(importNotice ?? feedbackText(current, t)),
                issueLine !== null &&
                  button(h, 'link', 'xl')
                    .on('click', () => RawConfigMessage.ClickedJumpToLine({ line: issueLine }))
                    .children(`Line ${issueLine}`),
              ),
            ),
          h.div
            .key('raw-actions')
            .class('flex flex-wrap gap-2')
            .children(
              secBtn(t('raw.showInFinder'), props.locked, RawConfigMessage.ClickedRevealConfig()),
              secBtn(
                'Open in External Editor',
                props.locked,
                RawConfigMessage.ClickedOpenConfigInEditor(),
              ),
              secBtn(
                'Import from Claude / Cursor',
                props.locked || props.doc.dirty,
                RawConfigMessage.ClickedImportExternal(),
              ),
              secBtn(t('raw.format'), props.locked, RawConfigMessage.ClickedFormat()),
              secBtn(
                t('raw.reset'),
                props.locked || currentRawText === Redacted.value(props.savedConfigText),
                RawConfigMessage.ClickedReset(),
              ),
              button(h, 'default', 'xl')
                .attr('aria-describedby', `${fieldId}-feedback`)
                .disabled(props.locked || !props.doc.dirty || !saveReady)
                .on('click', RawConfigMessage.ClickedSave())
                .children(t('raw.save', { filename: props.filename })),
            ),
        ),
    );
  },
});
