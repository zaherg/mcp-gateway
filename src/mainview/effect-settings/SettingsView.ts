import { Command, type Component, Subscription, UiSchema, type View } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Redacted, Schema, Stream } from 'effect';

import {
  InterfaceChoiceSchema,
  LocaleSchema,
  LoginStatusSchema,
  OperationalErrorSchema,
} from '@mcp-gateway/mainview/effect-app/schemas';
import {
  computeHostPatch,
  computePeersPatch,
  computePortPatch,
  computeTokenPatch,
  draftsFromSavedConfig,
  type SavedGatewaySnapshot,
} from '@mcp-gateway/mainview/effect-settings/logic';
import {
  GatewayMutation,
  type GatewayMutationValue,
} from '@mcp-gateway/mainview/effect-settings/services';
import {
  button,
  INLINE_ERROR_CLASSES,
  INPUT_CLASSES,
  icon,
  PANEL_CLASSES,
  renderAlert,
  renderField,
  renderNativeSelect,
  renderToggleRow,
} from '@mcp-gateway/mainview/effect-ui';
import { generateToken } from '@mcp-gateway/mainview/lib/token';
import {
  languageName,
  localeTag,
  type MessageKey,
  parseLanguagePreference,
  translator,
} from '@mcp-gateway/shared/i18n';
import { type NetworkKind, parseAppearancePreference } from '@mcp-gateway/shared/types';

const S = Schema;
const RedactedStr = S.Redacted(S.String);

export const SavedGatewayConfigSchema = S.Struct({
  host: S.String,
  port: S.Number,
  allowedPeers: S.NullOr(S.Array(S.String)),
  token: S.NullOr(RedactedStr),
  tokenRef: S.NullOr(S.String),
  launchAtLogin: S.Boolean,
  autoStart: S.Boolean,
  keepAwake: S.Boolean,
});

export const SettingsProps = S.Struct({
  locale: LocaleSchema,
  filename: S.String,
  hasSnapshot: S.Boolean,
  busy: S.Boolean,
  configurationLocked: S.Boolean,
  showToken: S.Boolean,
  error: S.NullOr(S.String),
  operationalError: S.NullOr(OperationalErrorSchema),
  revision: S.NullOr(S.String),
  appearance: S.String,
  languagePreference: S.String,
  availableLanguages: S.Array(LocaleSchema),
  login: LoginStatusSchema,
  retryLogin: S.Boolean,
  interfaces: S.Array(InterfaceChoiceSchema),
  hasMovableKeys: S.Boolean,
  savedConfig: S.NullOr(SavedGatewayConfigSchema),
  automaticUpdates: S.optional(S.Boolean),
  automaticUpdatesDisabled: S.optional(S.Boolean),
});

export const SettingsSectionSchema = S.Literals(['preferences', 'networkSecurity']);
export type SettingsSection = typeof SettingsSectionSchema.Type;

export const SettingsModel = S.Struct({
  section: SettingsSectionSchema,
  hostInput: S.String,
  portInput: S.String,
  peersText: S.String,
  tokenInput: RedactedStr,
});

export const SettingsMessage = UiSchema.TaggedEnum({
  SelectedSection: { section: SettingsSectionSchema },
  SyncedSavedConfig: {},
  DismissedError: {},
  DismissedOperationalError: {},
  ToggledLaunchAtLogin: { checked: S.Boolean },
  ClickedRetryLogin: {},
  ToggledAutoStart: { checked: S.Boolean },
  ToggledKeepAwake: { checked: S.Boolean },
  ChangedAppearance: { value: S.String },
  ChangedLanguage: { value: S.String },
  ChangedHost: { value: S.String },
  CommittedHost: {},
  ChangedPort: { value: S.String },
  CommittedPort: {},
  ChangedPeers: { value: S.String },
  CommittedPeers: {},
  ChangedToken: { value: RedactedStr },
  CommittedToken: {},
  ClickedToggleShowToken: {},
  ClickedGenerateToken: {},
  GeneratedToken: { token: RedactedStr },
  ClickedOpenKeyMigration: {},
  ToggledAutomaticUpdates: { automatic: S.Boolean },
});

export const GenerateSettingsToken = Command.make(
  'mcp-gateway/settings/GenerateSettingsToken',
  {},
  () =>
    Effect.sync(() => SettingsMessage.GeneratedToken({ token: Redacted.make(generateToken()) })),
);

export const SettingsEvent = UiSchema.TaggedEnum({
  DismissedError: {},
  DismissedOperationalError: {},
  CommittedGatewayMutation: { mutation: GatewayMutation },
  ToggledShowToken: { show: S.Boolean },
  RequestedOpenKeyMigration: {},
  ChangedAppearance: { preference: S.String },
  ChangedLanguage: { preference: S.String },
  RequestedToggleAutomaticUpdates: { automatic: S.Boolean },
});

const NETWORK_LABELS: Record<NetworkKind, MessageKey> = {
  loopback: 'settings.networkKind.loopback',
  lan: 'settings.networkKind.lan',
  tailscale: 'settings.networkKind.tailscale',
  tunnel: 'settings.networkKind.tunnel',
};

const toPlainSavedConfig = (
  saved: typeof SavedGatewayConfigSchema.Type | null,
): SavedGatewaySnapshot | null =>
  saved === null ? null : { ...saved, token: saved.token ? Redacted.value(saved.token) : null };

const draftFields = (saved: typeof SavedGatewayConfigSchema.Type | null) => {
  const drafts = draftsFromSavedConfig(toPlainSavedConfig(saved));
  return { ...drafts, tokenInput: Redacted.make(drafts.tokenInput) };
};

type SettingsStep = Component.Step<
  typeof SettingsModel.Type,
  typeof SettingsMessage.Type,
  typeof SettingsEvent.Type,
  never
> & { readonly props: typeof SettingsProps.Type };

const emitMutation = ($: SettingsStep, mutation: GatewayMutationValue | null) =>
  !mutation || !$.props.savedConfig || $.props.configurationLocked
    ? $.model
    : $.emit(SettingsEvent.CommittedGatewayMutation({ mutation }));

const commitPatch = <T>(
  $: SettingsStep,
  compute: (saved: SavedGatewaySnapshot | null, locked: boolean) => T | null,
  toMutation: (value: T) => GatewayMutationValue,
) => {
  const value = compute(toPlainSavedConfig($.props.savedConfig), $.props.configurationLocked);
  return emitMutation($, value === null ? null : toMutation(value));
};

export const SettingsView = Html.component({
  name: 'SettingsView',
  props: SettingsProps,
  model: SettingsModel,
  message: SettingsMessage,
  events: SettingsEvent,
}).make({
  init: ($) => $.set({ ...draftFields($.props.savedConfig), section: 'preferences' }),
  subscriptions: ({ props }) => {
    // Non-secret key only; never include plaintext token in subscription deps.
    const s = props.savedConfig;
    const syncKey = s
      ? [
          props.revision ?? '',
          s.host,
          String(s.port),
          (s.allowedPeers ?? []).join(','),
          s.tokenRef ?? '',
          s.token !== null ? '1' : '0',
        ].join('|')
      : 'none';
    return [
      Subscription.make('sync-saved-config', [syncKey], () =>
        Stream.succeed(SettingsMessage.SyncedSavedConfig()),
      ),
    ];
  },
  update: {
    SelectedSection: ($, { section }) => $.evolve({ section }),
    SyncedSavedConfig: ($) => $.evolve(draftFields($.props.savedConfig)),
    DismissedError: ($) => $.emit(SettingsEvent.DismissedError()),
    DismissedOperationalError: ($) => $.emit(SettingsEvent.DismissedOperationalError()),
    ToggledLaunchAtLogin: ($, { checked }) =>
      emitMutation($, GatewayMutation.SetLaunchAtLogin({ value: checked })),
    ClickedRetryLogin: ($) =>
      emitMutation(
        $,
        $.props.savedConfig
          ? GatewayMutation.SetLaunchAtLogin({ value: $.props.savedConfig.launchAtLogin })
          : null,
      ),
    ToggledAutoStart: ($, { checked }) =>
      emitMutation($, GatewayMutation.SetAutoStart({ value: checked })),
    ToggledKeepAwake: ($, { checked }) =>
      emitMutation($, GatewayMutation.SetKeepAwake({ value: checked })),
    ChangedAppearance: ($, { value }) => {
      const preference = parseAppearancePreference(value);
      return preference ? $.emit(SettingsEvent.ChangedAppearance({ preference })) : $.model;
    },
    ChangedLanguage: ($, { value }) => {
      const preference = parseLanguagePreference(value, $.props.availableLanguages);
      return preference ? $.emit(SettingsEvent.ChangedLanguage({ preference })) : $.model;
    },
    ChangedHost: ($, { value }) => $.evolve({ hostInput: value }),
    CommittedHost: ($) =>
      commitPatch(
        $,
        (s, l) => computeHostPatch($.model.hostInput, s, l),
        (host) => GatewayMutation.SetHost({ host }),
      ),
    ChangedPort: ($, { value }) => $.evolve({ portInput: value }),
    CommittedPort: ($) =>
      commitPatch(
        $,
        (s, l) => computePortPatch($.model.portInput, s, l),
        (port) => GatewayMutation.SetPort({ port }),
      ),
    ChangedPeers: ($, { value }) => $.evolve({ peersText: value }),
    CommittedPeers: ($) =>
      commitPatch(
        $,
        (s, l) => computePeersPatch($.model.peersText, s, l),
        ({ allowedPeers }) => GatewayMutation.SetAllowedPeers({ allowedPeers }),
      ),
    ChangedToken: ($, { value }) => $.evolve({ tokenInput: value }),
    CommittedToken: ($) =>
      commitPatch(
        $,
        (s, l) => computeTokenPatch(Redacted.value($.model.tokenInput), s, l),
        (token) => GatewayMutation.SetToken({ token: Redacted.make(token) }),
      ),
    ClickedToggleShowToken: ($) =>
      $.emit(SettingsEvent.ToggledShowToken({ show: !$.props.showToken })),
    ClickedGenerateToken: ($) =>
      !$.props.savedConfig || $.props.configurationLocked
        ? $.model
        : $.run(GenerateSettingsToken.make()),
    GeneratedToken: ($, { token }) =>
      !$.props.savedConfig || $.props.configurationLocked
        ? $.model
        : $.evolve({ tokenInput: token }).emit(
            SettingsEvent.CommittedGatewayMutation({
              mutation: GatewayMutation.ReplaceTokenWithLiteral({ token }),
            }),
          ),
    ClickedOpenKeyMigration: ($) =>
      $.props.configurationLocked ? $.model : $.emit(SettingsEvent.RequestedOpenKeyMigration()),
    ToggledAutomaticUpdates: ($, { automatic }) =>
      $.props.configurationLocked || $.props.automaticUpdatesDisabled
        ? $.model
        : $.emit(SettingsEvent.RequestedToggleAutomaticUpdates({ automatic })),
  },
  view: (h, model) => {
    const props = h.props;
    if (!props.hasSnapshot) return h.text('');
    const t = translator(props.locale);
    const { savedConfig: saved, configurationLocked: locked, busy } = props;

    const group = (title: string, ...body: View.Input<typeof SettingsMessage.Type>[]) =>
      h.div
        .class('rounded-mac-item border border-mac-border bg-mac-group p-4')
        .children(
          h.h3.class('mb-3 text-[13px] font-semibold text-mac-label').children(title),
          ...body,
        );

    const toggle = (
      id: string,
      label: MessageKey,
      desc: MessageKey,
      checked: boolean,
      onToggle: (checked: boolean) => typeof SettingsMessage.Type,
    ) =>
      renderToggleRow(h, {
        id,
        label: t(label),
        description: t(desc),
        checked,
        disabled: locked,
        onToggle,
      });

    const selectRow = (
      id: string,
      labelKey: MessageKey,
      helpKey: MessageKey,
      value: string,
      onChange: (value: string) => typeof SettingsMessage.Type,
      options: readonly { value: string; label: string; lang?: string }[],
    ) =>
      renderField(h, {
        id,
        label: t(labelKey),
        help: t(helpKey),
        layout: 'row',
        control: renderNativeSelect(h, {
          id,
          value,
          disabled: locked || busy,
          ariaDescribedBy: `${id}-help`,
          size: 'md',
          width: 'fit',
          wrapperClass: 'max-w-56 shrink-0',
          onChange,
          options,
        }),
      });

    const input = (
      id: string,
      value: string,
      onChange: (value: string) => typeof SettingsMessage.Type,
      onCommit: () => typeof SettingsMessage.Type,
      attrs?: Readonly<Record<string, string | undefined>>,
    ) =>
      h.input
        .attrs({ id, 'data-slot': 'input', readonly: locked ? '' : undefined, ...attrs })
        .class(INPUT_CLASSES)
        .value(value)
        .on('input', ({ value: v }) => onChange(v))
        .on('change', ({ value: v }) => onChange(v))
        .on('blur', () => onCommit())
        .on('keydown', (e) => (e.key === 'Enter' ? onCommit() : undefined), {
          preventDefault: true,
        });

    const errorAlert = (content: string | null, onDismiss: typeof SettingsMessage.Type) =>
      content !== null &&
      renderAlert(h, { dismissLabel: t('common.dismissError'), onDismiss, content });

    const sectionTab = (section: SettingsSection, labelKey: MessageKey) =>
      h.button
        .attrs({
          type: 'button',
          role: 'tab',
          'aria-selected': String(model.section === section),
        })
        .class(
          `cursor-pointer rounded-[6px] border-0 px-3 py-1 text-[12px] font-medium transition-[background-color,color] duration-120 focus-visible:mac-focus-ring ${
            model.section === section
              ? 'bg-mac-content text-mac-label shadow-[0_1px_2px_rgb(0_0_0/0.12),0_0_0_1px_var(--mac-border)] dark:bg-mac-sidebar-selection'
              : 'bg-transparent text-mac-label-secondary hover:text-mac-label'
          }`,
        )
        .on('click', SettingsMessage.SelectedSection({ section }))
        .children(t(labelKey));

    const automaticUpdatesRow =
      props.automaticUpdates !== undefined
        ? renderToggleRow(h, {
            id: 'updates-automatic',
            label: t('updates.automatic'),
            description: t('updates.automaticDescription'),
            checked: props.automaticUpdates,
            disabled: locked || Boolean(props.automaticUpdatesDisabled),
            onToggle: (automatic) => SettingsMessage.ToggledAutomaticUpdates({ automatic }),
          })
        : null;

    const renderGroups = (cfg: typeof SavedGatewayConfigSchema.Type) => {
      const loginKey: MessageKey = !props.login.supported
        ? 'settings.loginItemUnsupported'
        : props.login.enabled
          ? 'settings.loginItemEnabled'
          : 'settings.loginItemDisabled';

      const generalGroup = group(
        t('settings.group.general'),
        toggle(
          'settings-switch-launch-at-login',
          'settings.launchAtLogin',
          'settings.launchAtLoginDescription',
          cfg.launchAtLogin,
          (checked) => SettingsMessage.ToggledLaunchAtLogin({ checked }),
        ),
        h.div
          .class('flex items-center justify-between gap-6 border-b border-mac-separator pb-3')
          .children(
            h.div
              .class('min-w-0 flex-1')
              .children(
                h.p
                  .class('flex items-center gap-2 text-[13px] text-mac-label')
                  .children(
                    h.span.class('led', props.login.supported && props.login.enabled && 'on'),
                    t(loginKey),
                  ),
                props.login.error !== null &&
                  h.p.class(INLINE_ERROR_CLASSES).children(props.login.error),
                h.small
                  .class('mt-1 block text-[12px] text-mac-label-secondary')
                  .children(t('settings.loginItemNote')),
              ),
            props.retryLogin &&
              button(h, 'secondary', 'lg')
                .disabled(locked)
                .on('click', SettingsMessage.ClickedRetryLogin())
                .children(t('draft.retryLogin')),
          ),
        toggle(
          'settings-switch-auto-start',
          'settings.autoStart',
          'settings.autoStartDescription',
          cfg.autoStart,
          (checked) => SettingsMessage.ToggledAutoStart({ checked }),
        ),
        toggle(
          'settings-switch-keep-awake',
          'settings.keepAwake',
          'settings.keepAwakeDescription',
          cfg.keepAwake,
          (checked) => SettingsMessage.ToggledKeepAwake({ checked }),
        ),
        automaticUpdatesRow,
        selectRow(
          'settings-appearance',
          'shell.appearanceLabel',
          'shell.appearanceHelp',
          props.appearance,
          (value) => SettingsMessage.ChangedAppearance({ value }),
          [
            { value: 'system', label: t('shell.appearanceSystem') },
            { value: 'light', label: t('shell.appearanceLight') },
            { value: 'dark', label: t('shell.appearanceDark') },
          ],
        ),
        selectRow(
          'settings-language',
          'shell.languageLabel',
          'shell.languageHelp',
          props.languagePreference,
          (value) => SettingsMessage.ChangedLanguage({ value }),
          [
            { value: 'system', label: t('shell.languageSystem') },
            ...props.availableLanguages.map((locale) => ({
              value: locale,
              label: languageName(locale),
              lang: localeTag(locale),
            })),
          ],
        ),
      );
      const networkGroup = group(
        t('settings.group.network'),
        h.div.class('grid grid-cols-2 gap-4').children(
          renderField(h, {
            id: 'settings-address',
            label: t('settings.address'),
            help: t('settings.addressHelp'),
            control: [
              input(
                'settings-address',
                model.hostInput,
                (value) => SettingsMessage.ChangedHost({ value }),
                SettingsMessage.CommittedHost,
                {
                  'aria-label': t('settings.address'),
                  'aria-describedby': 'settings-address-help',
                  list: 'interfaces',
                },
              ),
              h.datalist.attr('id', 'interfaces').children(
                ...props.interfaces.map((item) =>
                  h.option
                    .key(`${item.name}-${item.address}`)
                    .attr('value', item.address)
                    .children(`${item.name} · ${t(NETWORK_LABELS[item.kind])}`),
                ),
              ),
            ],
          }),
          renderField(h, {
            id: 'settings-port',
            label: t('settings.port'),
            control: input(
              'settings-port',
              model.portInput,
              (value) => SettingsMessage.ChangedPort({ value }),
              SettingsMessage.CommittedPort,
              { type: 'number', min: '1', max: '65535' },
            ),
          }),
        ),
        renderField(h, {
          id: 'settings-peers',
          label: t('settings.peers'),
          help: t('settings.peersHelp'),
          control: input(
            'settings-peers',
            model.peersText,
            (value) => SettingsMessage.ChangedPeers({ value }),
            SettingsMessage.CommittedPeers,
            {
              autocomplete: 'off',
              spellcheck: 'false',
              placeholder: t('settings.peersPlaceholder'),
              'aria-describedby': 'settings-peers-help',
            },
          ),
        }),
      );
      const securityGroup = group(
        t('settings.group.security'),
        renderField(h, {
          id: 'settings-token',
          label: t('settings.token'),
          help: t('settings.tokenHelp'),
          labelFor: cfg.tokenRef === null,
          control:
            cfg.tokenRef !== null
              ? h.p.class('m-0 text-[13px]').children(t('keys.stored'))
              : h.div.class('flex gap-2').children(
                  input(
                    'settings-token',
                    Redacted.value(model.tokenInput),
                    (value) => SettingsMessage.ChangedToken({ value: Redacted.make(value) }),
                    SettingsMessage.CommittedToken,
                    {
                      autocomplete: 'off',
                      spellcheck: 'false',
                      type: props.showToken ? 'text' : 'password',
                      'aria-describedby': 'settings-token-help',
                    },
                  ),
                  button(h, 'ghost', 'icon-lg')
                    .attr(
                      'aria-label',
                      t(props.showToken ? 'settings.hideToken' : 'settings.showToken'),
                    )
                    .on('click', SettingsMessage.ClickedToggleShowToken())
                    .children(icon(h, props.showToken ? 'eyeOff' : 'eye')),
                ),
        }),
        h.div
          .class('flex flex-wrap gap-2')
          .children(
            button(h, 'secondary', 'lg')
              .disabled(locked)
              .on('click', SettingsMessage.ClickedGenerateToken())
              .children(t('settings.generateToken')),
            props.hasMovableKeys &&
              button(h, 'secondary', 'lg')
                .disabled(locked)
                .on('click', SettingsMessage.ClickedOpenKeyMigration())
                .children(t('keys.title')),
          ),
      );
      return h.div
        .class('grid gap-4')
        .children(model.section === 'preferences' ? [generalGroup] : [networkGroup, securityGroup]);
    };

    return h.section
      .class(`${PANEL_CLASSES} p-5`)
      .children(
        errorAlert(props.error, SettingsMessage.DismissedError()),
        errorAlert(
          props.operationalError &&
            `${props.operationalError.code}: ${props.operationalError.message}`,
          SettingsMessage.DismissedOperationalError(),
        ),
        h.div
          .class('mb-3 flex items-center justify-between gap-4')
          .children(
            h.div.children(
              h.h2.children(t('settings.preferences')),
              h.p
                .class('mt-1 text-[12px] leading-[1.5] text-mac-label-secondary')
                .children(t('settings.preferencesIntro', { filename: props.filename })),
            ),
          ),
        saved !== null &&
          h.div
            .class(
              'mb-4 inline-flex rounded-mac-item border border-mac-border bg-mac-fill-tertiary p-0.5',
            )
            .attr('role', 'tablist')
            .children(
              sectionTab('preferences', 'settings.section.preferences'),
              sectionTab('networkSecurity', 'settings.section.networkSecurity'),
            ),
        saved !== null
          ? renderGroups(saved)
          : h.div
              .class('grid gap-4')
              .children(
                h.p.children(t('settings.paused')),
                automaticUpdatesRow && group(t('settings.group.general'), automaticUpdatesRow),
              ),
      );
  },
});
