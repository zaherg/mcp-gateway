import { Command, type Component, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Redacted, Schema } from 'effect';

import { LocaleSchema } from '@mcp-gateway/mainview/effect-app/schemas';
import {
  bearPreset,
  createKeyValueRow,
  hasInvalidKeyValueRows,
  type KeyValueRow,
  nextKeyValueRowId,
  rowsToEnvPreview,
  type ServerEditorState,
  ServerEditorStateSchema,
} from '@mcp-gateway/mainview/effect-dialogs/server-editor-logic';
import {
  button,
  DIALOG_ACTIONS_CLASSES,
  DIALOG_INTRO_CLASSES,
  INLINE_ERROR_CLASSES,
  INPUT_CLASSES,
  icon,
  renderAlert,
  renderCheckboxRow,
  renderField,
  renderModal,
  renderNativeSelect,
} from '@mcp-gateway/mainview/effect-ui';
import { generateToken } from '@mcp-gateway/mainview/lib/token';
import { SAFE_NAME, sensitiveEnvOverrides } from '@mcp-gateway/shared/config-document';
import { type MessageKey, translator } from '@mcp-gateway/shared/i18n';

const S = Schema;
const RedactedStr = S.Redacted(S.String);

export const ServerEditorProps = S.Struct({
  locale: LocaleSchema,
  editor: ServerEditorStateSchema,
  existingNames: S.Array(S.String),
  editorError: S.NullOr(S.String),
  configurationLocked: S.Boolean,
});

export const ServerEditorModel = S.Struct({
  /** Local working draft so rapid synchronous field updates never overwrite each other. */
  editor: ServerEditorStateSchema,
  /** Local reveal only; resets whenever the dialog unmounts. */
  showKey: S.Boolean,
  dismissedEnvSignature: S.NullOr(S.String),
});

const KeyValueFieldSchema = S.Literals(['env', 'headers']);
const TextFieldSchema = S.Literals(['name', 'command', 'cwd', 'url']);
const FlagFieldSchema = S.Literals(['legacyProtocol', 'disabled']);

export const ServerEditorMessage = UiSchema.TaggedEnum({
  ChangedEditor: { editor: ServerEditorStateSchema },
  ChangedTextField: { field: TextFieldSchema, value: S.String },
  ToggledFlag: { field: FlagFieldSchema, checked: S.Boolean },
  ChangedTransport: { transport: S.Literals(['stdio', 'http']) },
  AddedArg: {},
  UpdatedArg: { index: S.Number, value: S.String },
  RemovedArg: { index: S.Number },
  AddedKeyValueRow: { field: KeyValueFieldSchema },
  UpdatedKeyValueRowKey: { field: KeyValueFieldSchema, id: S.String, key: S.String },
  UpdatedKeyValueRowValue: { field: KeyValueFieldSchema, id: S.String, value: RedactedStr },
  ToggledKeyValueRowSecret: { field: KeyValueFieldSchema, id: S.String },
  RemovedKeyValueRow: { field: KeyValueFieldSchema, id: S.String },
  ChangedAuthMode: { mode: S.Literals(['global', 'custom']) },
  ChangedToken: { token: RedactedStr },
  ToggledShowKey: {},
  DismissedEnvWarning: { signature: S.String },
  DismissedError: {},
  ClickedBearPreset: {},
  ClickedGenerateKey: {},
  GeneratedKey: { token: RedactedStr },
  Submitted: {},
  Closed: {},
});

export const GenerateServerKey = Command.make('mcp-gateway/dialogs/GenerateServerKey', {}, () =>
  Effect.sync(() => ServerEditorMessage.GeneratedKey({ token: Redacted.make(generateToken()) })),
);

export const ServerEditorEvent = UiSchema.TaggedEnum({
  ChangedEditor: { editor: ServerEditorStateSchema },
  Submitted: {},
  Closed: {},
  DismissedError: {},
});

type EditorStep = Component.Step<
  typeof ServerEditorModel.Type,
  typeof ServerEditorMessage.Type,
  typeof ServerEditorEvent.Type,
  never
>;

const commitEditor = ($: EditorStep, patch: Partial<ServerEditorState>) => {
  const editor: ServerEditorState = { ...$.model.editor, ...patch };
  return $.evolve({ editor }).emit(ServerEditorEvent.ChangedEditor({ editor }));
};

const commitRows = (
  $: EditorStep,
  field: 'env' | 'headers',
  transform: (rows: readonly KeyValueRow[]) => KeyValueRow[],
) => commitEditor($, { [field]: transform($.model.editor[field]) });

const mapRow = (
  $: EditorStep,
  field: 'env' | 'headers',
  id: string,
  fn: (row: KeyValueRow) => KeyValueRow,
) => commitRows($, field, (rows) => rows.map((row) => (row.id === id ? fn(row) : row)));

const inlineError = (h: Html.H<typeof ServerEditorMessage.Type>, text: string) =>
  h.p.class(INLINE_ERROR_CLASSES).attr('role', 'alert').children(text);

const baseInput = (
  h: Html.H<typeof ServerEditorMessage.Type>,
  value: string,
  readOnly: boolean,
  placeholder?: string,
  attrs?: Readonly<Record<string, string | undefined>>,
) =>
  h.input
    .attrs({
      'data-slot': 'input',
      readonly: readOnly ? '' : undefined,
      placeholder,
      ...attrs,
    })
    .class(INPUT_CLASSES)
    .value(value);

const renderArgsList = (
  h: Html.H<typeof ServerEditorMessage.Type>,
  args: readonly string[],
  readOnly: boolean,
) =>
  h.div.class('flex flex-col gap-1.5').children(
    ...args.map((arg, index) =>
      h.div
        .key(`arg-${index}`)
        .class('flex items-center gap-1.5')
        .children(
          baseInput(h, arg, readOnly, `--arg-${index + 1}`)
            .on('input', (e) => ServerEditorMessage.UpdatedArg({ index, value: e.value }))
            .on(
              'keydown',
              (e) => (e.key === 'Enter' && !readOnly ? ServerEditorMessage.AddedArg() : undefined),
              { preventDefault: true },
            ),
          button(h, 'ghost', 'icon')
            .disabled(readOnly)
            .attr('aria-label', `Remove argument ${index + 1}`)
            .on('click', () => ServerEditorMessage.RemovedArg({ index }))
            .children(icon(h, 'minus', 'size-3.5')),
        ),
    ),
    h.div.children(
      button(h, 'secondary', 'xl')
        .disabled(readOnly)
        .on('click', ServerEditorMessage.AddedArg())
        .children(icon(h, 'plus', 'size-3.5'), ' Add Argument'),
    ),
  );

const renderKeyValueTable = (
  h: Html.H<typeof ServerEditorMessage.Type>,
  field: 'env' | 'headers',
  rows: readonly KeyValueRow[],
  readOnly: boolean,
) =>
  h.div.class('flex flex-col gap-1.5').children(
    ...rows.map((row) => {
      const rawValue = Redacted.value(row.value);
      const isEnvRef = /\$\{[^}]+\}/.test(rawValue);
      return h.div
        .key(row.id)
        .class('flex items-center gap-1.5')
        .children(
          baseInput(h, row.key, readOnly, 'KEY').on('input', (e) =>
            ServerEditorMessage.UpdatedKeyValueRowKey({ field, id: row.id, key: e.value }),
          ),
          // biome-ignore lint/suspicious/noTemplateCurlyInString: placeholder syntax for env var.
          baseInput(h, rawValue, readOnly, 'value or ${ENV_VAR}', {
            type: row.secret ? 'password' : 'text',
          }).on('input', (e) =>
            ServerEditorMessage.UpdatedKeyValueRowValue({
              field,
              id: row.id,
              value: Redacted.make(e.value),
            }),
          ),
          button(h, 'ghost', 'icon')
            .disabled(readOnly)
            .attrs({
              'aria-label': row.secret ? 'Show value' : 'Mask value',
              title: isEnvRef
                ? 'Environment variable reference'
                : row.secret
                  ? 'Show value'
                  : 'Mask secret value',
            })
            .on('click', () => ServerEditorMessage.ToggledKeyValueRowSecret({ field, id: row.id }))
            .children(icon(h, isEnvRef ? 'lock' : row.secret ? 'eyeOff' : 'eye', 'size-3.5')),
          button(h, 'ghost', 'icon')
            .disabled(readOnly)
            .attr('aria-label', `Remove ${row.key || 'row'}`)
            .on('click', () => ServerEditorMessage.RemovedKeyValueRow({ field, id: row.id }))
            .children(icon(h, 'minus', 'size-3.5')),
        );
    }),
    h.div.children(
      button(h, 'secondary', 'xl')
        .disabled(readOnly)
        .on('click', () => ServerEditorMessage.AddedKeyValueRow({ field }))
        .children(icon(h, 'plus', 'size-3.5'), ' Add Row'),
    ),
  );

export const ServerEditorView = Html.component({
  name: 'ServerEditorView',
  props: ServerEditorProps,
  model: ServerEditorModel,
  message: ServerEditorMessage,
  events: ServerEditorEvent,
}).make({
  init: ($) => $.set({ editor: $.props.editor, showKey: false, dismissedEnvSignature: null }),
  update: {
    ChangedEditor: ($, { editor }) =>
      $.evolve({ editor }).emit(ServerEditorEvent.ChangedEditor({ editor })),
    ChangedTextField: ($, { field, value }) => commitEditor($, { [field]: value }),
    ToggledFlag: ($, { field, checked }) => commitEditor($, { [field]: checked }),
    ChangedTransport: ($, { transport }) => commitEditor($, { type: transport }),
    AddedArg: ($) => commitEditor($, { args: [...$.model.editor.args, ''] }),
    UpdatedArg: ($, { index, value }) => {
      const args = [...$.model.editor.args];
      args[index] = value;
      return commitEditor($, { args });
    },
    RemovedArg: ($, { index }) =>
      commitEditor($, { args: $.model.editor.args.filter((_, idx) => idx !== index) }),
    AddedKeyValueRow: ($, { field }) =>
      commitRows($, field, (rows) => [
        ...rows,
        createKeyValueRow('', '', false, nextKeyValueRowId(rows)),
      ]),
    UpdatedKeyValueRowKey: ($, { field, id, key }) => mapRow($, field, id, (r) => ({ ...r, key })),
    UpdatedKeyValueRowValue: ($, { field, id, value }) =>
      mapRow($, field, id, (r) => ({ ...r, value })),
    ToggledKeyValueRowSecret: ($, { field, id }) =>
      mapRow($, field, id, (r) => ({ ...r, secret: !r.secret })),
    RemovedKeyValueRow: ($, { field, id }) =>
      commitRows($, field, (rows) => rows.filter((row) => row.id !== id)),
    ChangedAuthMode: ($, { mode }) =>
      commitEditor($, { token: mode === 'custom' ? Redacted.make('') : null, tokenRef: null }),
    ChangedToken: ($, { token }) => commitEditor($, { token }),
    ToggledShowKey: ($) => $.evolve({ showKey: !$.model.showKey }),
    DismissedEnvWarning: ($, { signature }) => $.evolve({ dismissedEnvSignature: signature }),
    DismissedError: ($) => $.emit(ServerEditorEvent.DismissedError()),
    ClickedBearPreset: ($) => commitEditor($, bearPreset($.model.editor.name)),
    ClickedGenerateKey: ($) =>
      $.props.configurationLocked ? $.model : $.run(GenerateServerKey.make()),
    GeneratedKey: ($, { token }) =>
      $.props.configurationLocked ? $.model : commitEditor($, { token, tokenRef: null }),
    Submitted: ($) => $.emit(ServerEditorEvent.Submitted()),
    Closed: ($) => $.emit(ServerEditorEvent.Closed()),
  },
  view: (h, model) => {
    const { existingNames, editorError, configurationLocked: locked } = h.props;
    const editor = model.editor;
    const t = translator(h.props.locale);
    const trimmedName = editor.name.trim();
    const isDuplicateName =
      trimmedName.length > 0 &&
      trimmedName !== editor.original &&
      existingNames.includes(trimmedName);
    const isInvalidName = trimmedName.length > 0 && !SAFE_NAME.test(trimmedName);
    const hasInvalidEnv = editor.type === 'stdio' && hasInvalidKeyValueRows(editor.env);
    const hasInvalidHeaders = editor.type === 'http' && hasInvalidKeyValueRows(editor.headers);
    const sensitiveKeys =
      editor.type === 'stdio' ? sensitiveEnvOverrides(rowsToEnvPreview(editor.env)) : [];
    const envSignature = sensitiveKeys.join(',');
    const authValue = editor.token === null && editor.tokenRef === null ? 'global' : 'custom';

    const textField = (
      field: typeof TextFieldSchema.Type,
      label: string,
      help: string,
      opts: { required?: boolean; invalid?: boolean; placeholder?: string } = {},
    ) => {
      const id = `server-editor-${field}`;
      return renderField(h, {
        id,
        label,
        help,
        control: baseInput(h, editor[field], locked, opts.placeholder, {
          id,
          'aria-describedby': `${id}-help`,
          required: opts.required ? '' : undefined,
          'aria-invalid': opts.invalid ? 'true' : undefined,
        }).on('input', (e) => ServerEditorMessage.ChangedTextField({ field, value: e.value })),
      });
    };

    const selectField = (
      id: string,
      label: string,
      value: string,
      options: readonly { value: string; label: string }[],
      onChange: (value: string) => typeof ServerEditorMessage.Type,
      help?: string,
    ) =>
      renderField(h, {
        id,
        label,
        help,
        control: renderNativeSelect(h, {
          id,
          value,
          disabled: locked,
          ariaDescribedBy: help ? `${id}-help` : undefined,
          onChange,
          options,
        }),
      });

    const flagRow = (id: string, labelKey: MessageKey, field: typeof FlagFieldSchema.Type) =>
      renderCheckboxRow(h, {
        id,
        key: id,
        label: t(labelKey),
        checked: editor[field],
        disabled: locked,
        onToggle: (checked) => ServerEditorMessage.ToggledFlag({ field, checked }),
      });

    const transportFields =
      editor.type === 'stdio'
        ? [
            textField('command', t('editor.command'), t('editor.commandHelp'), {
              required: true,
              placeholder: '/path/to/mcp-server',
            }),
            renderField(h, {
              id: 'server-editor-args',
              label: t('editor.args'),
              labelFor: false,
              control: renderArgsList(h, editor.args, locked),
            }),
            h.div.class('grid grid-cols-2 gap-4').children(
              renderField(h, {
                id: 'server-editor-env',
                label: t('editor.env'),
                labelFor: false,
                control: renderKeyValueTable(h, 'env', editor.env, locked),
              }),
              textField('cwd', t('editor.cwd'), t('editor.cwdHelp'), { placeholder: '/Users/you' }),
            ),
            hasInvalidEnv && inlineError(h, t('app.environmentInvalid')),
            sensitiveKeys.length > 0 &&
              model.dismissedEnvSignature !== envSignature &&
              renderAlert(h, {
                kind: 'warning',
                dismissLabel: t('common.dismissError'),
                onDismiss: ServerEditorMessage.DismissedEnvWarning({ signature: envSignature }),
                content: `Overrides sensitive execution environment variable(s): ${sensitiveKeys.join(', ')}`,
              }),
            h.div
              .class('mb-4 grid justify-items-start gap-2')
              .children(
                button(h, 'secondary', 'xl')
                  .disabled(locked)
                  .on('click', ServerEditorMessage.ClickedBearPreset())
                  .children(t('editor.bearPreset')),
                h.small
                  .class('text-[12px] leading-[1.5] text-mac-label-secondary')
                  .children(t('editor.bearNote')),
              ),
          ]
        : [
            textField('url', t('editor.url'), t('editor.urlHelp', { scheme: 'HTTP(S)' }), {
              required: true,
              placeholder: 'https://your-server.example/mcp',
            }),
            renderField(h, {
              id: 'server-editor-headers',
              label: t('editor.headers'),
              labelFor: false,
              // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal environment reference.
              help: t('editor.headersHelp', { example: '${API_TOKEN}' }),
              control: renderKeyValueTable(h, 'headers', editor.headers, locked),
            }),
            hasInvalidHeaders && inlineError(h, t('app.headersInvalid')),
          ];

    return renderModal(h, {
      titleId: 'server-editor-title',
      title: t(editor.original ? 'common.editServer' : 'editor.addTitle'),
      closeLabel: t('common.closeDialog'),
      busy: locked,
      onClose: ServerEditorMessage.Closed(),
      body: [
        h.form.on('submit', ServerEditorMessage.Submitted(), { preventDefault: true }).children(
          h.p
            .class(DIALOG_INTRO_CLASSES)
            .children(t(locked ? 'editor.lockedIntro' : 'editor.intro')),
          editorError &&
            renderAlert(h, {
              dismissLabel: t('common.dismissError'),
              onDismiss: ServerEditorMessage.DismissedError(),
              content: editorError,
            }),
          textField('name', t('editor.name'), t('editor.nameHelp', { path: '/mcp/server-name' }), {
            required: true,
            invalid: isDuplicateName || isInvalidName,
          }),
          (isDuplicateName || isInvalidName) &&
            inlineError(h, t(isDuplicateName ? 'app.serverExists' : 'app.serverFieldsInvalid')),
          selectField(
            'server-editor-transport',
            t('editor.transport'),
            editor.type,
            [
              { value: 'stdio', label: t('editor.transportStdio') },
              { value: 'http', label: t('common.streamableHttp') },
            ],
            (v) =>
              ServerEditorMessage.ChangedTransport({ transport: v === 'http' ? 'http' : 'stdio' }),
          ),
          ...transportFields,
          selectField(
            'server-editor-auth',
            t('editor.auth'),
            authValue,
            [
              { value: 'global', label: t('editor.authGlobal') },
              { value: 'custom', label: t('editor.authCustom') },
            ],
            (v) =>
              ServerEditorMessage.ChangedAuthMode({ mode: v === 'custom' ? 'custom' : 'global' }),
            t('editor.authHelp'),
          ),
          editor.tokenRef !== null &&
            renderField(h, {
              id: 'server-editor-key-stored',
              label: t('editor.key'),
              labelFor: false,
              help: t('editor.keyHelp'),
              control: h.p.class('m-0 text-[13px]').children(t('keys.stored')),
            }),
          editor.token !== null &&
            renderField(h, {
              id: 'server-editor-key',
              label: t('editor.key'),
              help: t('editor.keyHelp'),
              control: h.div.class('flex gap-2').children(
                // biome-ignore lint/suspicious/noTemplateCurlyInString: placeholder syntax for env var.
                baseInput(h, Redacted.value(editor.token), locked, '${PRIVATE_MCP_TOKEN}', {
                  id: 'server-editor-key',
                  autocomplete: 'off',
                  spellcheck: 'false',
                  'aria-describedby': 'server-editor-key-help',
                  type: model.showKey ? 'text' : 'password',
                }).on('input', (e) =>
                  ServerEditorMessage.ChangedToken({ token: Redacted.make(e.value) }),
                ),
                button(h, 'ghost', 'icon-lg')
                  .attr('aria-label', t(model.showKey ? 'editor.hideKey' : 'editor.showKey'))
                  .on('click', ServerEditorMessage.ToggledShowKey())
                  .children(icon(h, model.showKey ? 'eyeOff' : 'eye', 'size-4')),
              ),
            }),
          (editor.token !== null || editor.tokenRef !== null) &&
            button(h, 'secondary', 'lg')
              .disabled(locked)
              // A new literal replaces a Keychain reference; that is also the repair for an unreadable item.
              .on('click', ServerEditorMessage.ClickedGenerateKey())
              .children(t('editor.generateKey')),
          flagRow('server-editor-legacy', 'editor.legacy', 'legacyProtocol'),
          flagRow('server-editor-disabled', 'editor.disabled', 'disabled'),
          h.div.class(DIALOG_ACTIONS_CLASSES).children(
            button(h, 'secondary', 'xl')
              .on('click', ServerEditorMessage.Closed())
              .children(t('common.cancel')),
            button(h, 'default', 'xl')
              .attr('type', 'submit')
              .disabled(
                locked || isDuplicateName || isInvalidName || hasInvalidEnv || hasInvalidHeaders,
              )
              .children(t('editor.apply')),
          ),
          h.small
            .class('mt-3 block text-right text-[11px] text-mac-label-secondary')
            .children(t('editor.footnote')),
        ),
      ],
    });
  },
});
