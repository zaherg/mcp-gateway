import { UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Schema } from 'effect';

import {
  KeyMigrationSchema,
  KeyMigrationStatusSchema,
  type KeyMigrationValue,
  LocaleSchema,
} from '@mcp-gateway/mainview/effect-app/schemas';
import {
  type ButtonVariant,
  button,
  DIALOG_ACTIONS_CLASSES,
  DIALOG_INTRO_CLASSES,
  INLINE_ERROR_CLASSES,
  renderModal,
} from '@mcp-gateway/mainview/effect-ui';
import { translator } from '@mcp-gateway/shared/i18n';

export const KeyMigrationProps = Schema.Struct({
  locale: LocaleSchema,
  slots: KeyMigrationSchema,
  dirty: Schema.Boolean,
  busy: Schema.Boolean,
  status: KeyMigrationStatusSchema,
  error: Schema.NullOr(Schema.String),
  filename: Schema.String,
});

export const KeyMigrationModel = Schema.Struct({
  step: Schema.Literals(['what', 'confirm']),
  /** Frozen on Continue: the live list can change while the dialog is open and empties on success. */
  reviewed: KeyMigrationSchema,
  dismissedResult: Schema.Boolean,
});

export const KeyMigrationMessage = UiSchema.TaggedEnum({
  ClickedKeep: {},
  ClickedContinue: {},
  ClickedBack: {},
  ClickedMove: {},
  ClickedTryAgain: {},
  ClickedClose: {},
});

export const KeyMigrationEvent = UiSchema.TaggedEnum({
  RequestedKeep: {},
  RequestedClose: {},
  /** Moves exactly the slots the user reviewed, never ones that became eligible since. */
  RequestedMove: { slots: KeyMigrationSchema },
});

const copySlots = ({ gateway, servers }: KeyMigrationValue): KeyMigrationValue => ({
  gateway,
  servers: [...servers],
});

export const KeyMigrationView = Html.component({
  name: 'KeyMigrationView',
  props: KeyMigrationProps,
  model: KeyMigrationModel,
  message: KeyMigrationMessage,
  events: KeyMigrationEvent,
}).make({
  init: ($) => $.set({ step: 'what', reviewed: copySlots($.props.slots), dismissedResult: false }),
  update: {
    ClickedKeep: ($) => $.emit(KeyMigrationEvent.RequestedKeep()),
    ClickedContinue: ($) =>
      $.evolve({
        step: 'confirm' as const,
        reviewed: copySlots($.props.slots),
        dismissedResult: true,
      }),
    ClickedBack: ($) => $.evolve({ step: 'what' as const, dismissedResult: true }),
    ClickedMove: ($) =>
      $.evolve({ dismissedResult: false }).emit(
        KeyMigrationEvent.RequestedMove({ slots: $.model.reviewed }),
      ),
    // Back to review: a stale or changed list must be confirmed again, not resent.
    ClickedTryAgain: ($) => $.evolve({ step: 'what' as const, dismissedResult: true }),
    ClickedClose: ($) => $.emit(KeyMigrationEvent.RequestedClose()),
  },
  view: (h, model) => {
    const t = translator(h.props.locale);
    const { slots, dirty, busy, status, error, filename } = h.props;
    const step =
      !model.dismissedResult && (status === 'done' || status === 'failed') ? status : model.step;
    const list = step === 'what' ? slots : model.reviewed;
    const shown = [
      ...(list.gateway ? [t('keys.global')] : []),
      ...list.servers.map((name) => t('keys.server', { name })),
    ];
    const actions = (
      ...items: Array<[string, () => typeof KeyMigrationMessage.Type, ButtonVariant?, boolean?]>
    ) =>
      h.div.class(DIALOG_ACTIONS_CLASSES).children(
        ...items.map(([label, msg, variant = 'secondary', disabled = false]) =>
          button(h, variant, 'xl')
            .disabled(busy || disabled)
            .on('click', () => msg())
            .children(label),
        ),
      );

    const body =
      dirty && step !== 'done'
        ? [
            h.p.class(DIALOG_INTRO_CLASSES).children(t('keys.saveFirst')),
            actions([t('common.cancel'), KeyMigrationMessage.ClickedClose]),
          ]
        : step === 'what'
          ? [
              h.p.class(DIALOG_INTRO_CLASSES).children(t('keys.step1')),
              h.p.children(t('keys.intro', { filename })),
              h.p.children(t('keys.downgrade')),
              h.h3.children(t('keys.list')),
              h.ul.children(
                ...shown.map((name) =>
                  h.li
                    .key(name)
                    .children(
                      h.span.children(name),
                      ' ',
                      h.code.attr('aria-hidden', 'true').children('••••••••'),
                    ),
                ),
              ),
              actions(
                [t('keys.keep'), KeyMigrationMessage.ClickedKeep],
                [
                  t('keys.continue'),
                  KeyMigrationMessage.ClickedContinue,
                  'default',
                  shown.length === 0,
                ],
              ),
            ]
          : step === 'confirm'
            ? [
                h.p.class(DIALOG_INTRO_CLASSES).children(t('keys.step2')),
                h.p.children(t('keys.oneWay')),
                actions(
                  [t('keys.back'), KeyMigrationMessage.ClickedBack],
                  [
                    shown.length === 1
                      ? t('keys.moveOne')
                      : t('keys.moveMany', { count: shown.length }),
                    KeyMigrationMessage.ClickedMove,
                    'default',
                  ],
                ),
              ]
            : step === 'done'
              ? [
                  h.p.attr('role', 'status').children(t('keys.moved')),
                  actions([t('keys.done'), KeyMigrationMessage.ClickedClose, 'default']),
                ]
              : [
                  h.p.attr('role', 'alert').children(t('keys.failed')),
                  error ? h.p.class(INLINE_ERROR_CLASSES).children(error) : null,
                  actions(
                    [t('common.cancel'), KeyMigrationMessage.ClickedClose],
                    [t('keys.tryAgain'), KeyMigrationMessage.ClickedTryAgain, 'default'],
                  ),
                ];

    return renderModal(h, {
      titleId: 'key-migration-title',
      title: t('keys.title'),
      closeLabel: t('common.closeDialog'),
      busy,
      onClose: KeyMigrationMessage.ClickedClose(),
      body,
    });
  },
});
