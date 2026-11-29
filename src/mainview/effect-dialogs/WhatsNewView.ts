import { UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Schema } from 'effect';

import { LocaleSchema } from '@mcp-gateway/mainview/effect-app/schemas';
import { button, DIALOG_ACTIONS_CLASSES, renderModal } from '@mcp-gateway/mainview/effect-ui';
import { changelogBlocks, changelogSection } from '@mcp-gateway/shared/changelog';
import { translator } from '@mcp-gateway/shared/i18n';
import bundledChangelog from '../../../CHANGELOG.md?raw';

const INLINE = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/;

/** Renders inline code and bold; a link keeps its text only, because the window cannot navigate. */
const renderInline = <M>(h: Html.H<M>, text: string) =>
  text.split(INLINE).map((part) => {
    if (part.startsWith('`'))
      return h.code.class('font-mono text-[12px]').children(part.slice(1, -1));
    if (part.startsWith('**')) return h.strong.children(part.slice(2, -2));
    if (part.startsWith('[') && part.endsWith(')')) return part.slice(1, part.indexOf(']('));
    return part;
  });

export const WhatsNewProps = Schema.Struct({
  locale: LocaleSchema,
  version: Schema.String,
  changelogText: Schema.optional(Schema.String),
});
export const WhatsNewModel = Schema.Struct({});
export const WhatsNewMessage = UiSchema.TaggedEnum({ Closed: {} });
export const WhatsNewEvent = UiSchema.TaggedEnum({ Closed: {} });

const ITEM_CLASSES = 'mb-1 text-[13px] leading-[1.6] text-mac-label-secondary';

export const WhatsNewView = Html.component({
  name: 'WhatsNewView',
  props: WhatsNewProps,
  model: WhatsNewModel,
  message: WhatsNewMessage,
  events: WhatsNewEvent,
}).make({
  init: ($) => $.set({}),
  update: { Closed: ($) => $.emit(WhatsNewEvent.Closed()) },
  view: (h) => {
    const t = translator(h.props.locale);
    const section = changelogSection(h.props.changelogText ?? bundledChangelog, h.props.version);
    if (!section) return h.text('');
    return renderModal(h, {
      titleId: 'whats-new-title',
      title: t('whatsNew.title', { version: h.props.version }),
      closeLabel: t('common.closeDialog'),
      onClose: WhatsNewMessage.Closed(),
      body: [
        h.div.children(
          ...changelogBlocks(section).map((block, i) =>
            block.kind === 'list'
              ? h.ul
                  .key(`block-${i}`)
                  .class('list-disc pl-5')
                  .children(
                    ...block.items.map((item, j) =>
                      h.li
                        .key(`block-${i}-item-${j}`)
                        .class(ITEM_CLASSES)
                        .children(...renderInline(h, item)),
                    ),
                  )
              : block.kind === 'heading'
                ? h.h3
                    .key(`block-${i}`)
                    .class('mt-4 mb-1 text-[13px] font-semibold')
                    .children(block.text)
                : h.p
                    .key(`block-${i}`)
                    .class(ITEM_CLASSES)
                    .children(...renderInline(h, block.text)),
          ),
        ),
        h.div.class(DIALOG_ACTIONS_CLASSES).children(
          button(h, 'default', 'xl')
            .on('click', () => WhatsNewMessage.Closed())
            .children(t('whatsNew.done')),
        ),
      ],
    });
  },
});
