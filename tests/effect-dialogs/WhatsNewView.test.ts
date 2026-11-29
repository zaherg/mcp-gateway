import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing';
import { Locator, Story, TestHost } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { Effect } from 'effect';

import {
  WhatsNewEvent,
  WhatsNewMessage,
  WhatsNewView,
} from '@mcp-gateway/mainview/effect-dialogs/WhatsNewView';
import { translator } from '@mcp-gateway/shared/i18n';

const t = translator('en_US');

const SAMPLE_CHANGELOG = `# Changelog

## [1.2.3] - 2026-04-01

Intro paragraph with \`inline-flag\`, **important note**, and [release notes](https://example.com/notes).

### Added
- Support for \`--mcp\` and **bold text** with [docs link](https://example.com)
`;

describe('WhatsNewView', () => {
  it.effect(
    'renders headings, paragraphs, inline code, bold, and strips link tags while emitting Closed on Done and close-X',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(WhatsNewView, {
          locale: 'en_US',
          version: '1.2.3',
          changelogText: SAMPLE_CHANGELOG,
        });

        // Heading rendered as <h3>.
        const headings = play.root.all(Locator.tag('h3'));
        assert.strictEqual(headings.length, 1);
        assert.strictEqual(Locator.textOf(headings[0]), 'Added');

        // Paragraph block rendered as <p> with inline code, bold, and stripped link text.
        const paragraphs = play.root.all(Locator.tag('p'));
        assert.strictEqual(paragraphs.length, 1);
        assert.include(Locator.textOf(paragraphs[0]), 'Intro paragraph with');
        assert.include(Locator.textOf(paragraphs[0]), 'inline-flag');
        assert.include(Locator.textOf(paragraphs[0]), 'important note');
        assert.include(Locator.textOf(paragraphs[0]), 'release notes');

        // Inline <code> and <strong> elements exist in both paragraph and list item.
        const codes = play.root.all(Locator.tag('code')).map((n) => Locator.textOf(n));
        assert.deepStrictEqual(codes, ['inline-flag', '--mcp']);

        const strongs = play.root.all(Locator.tag('strong')).map((n) => Locator.textOf(n));
        assert.deepStrictEqual(strongs, ['important note', 'bold text']);

        // Link text is kept, URLs and <a> tags are never rendered.
        yield* play.expect(Locator.text('docs link')).toExist();
        yield* play.expect(Locator.text('https://example.com')).toBeAbsent();
        yield* play.expect(Locator.tag('a')).toBeAbsent();

        // Clicking Done emits Closed.
        yield* play.click(HtmlLocator.role('button', { name: t('whatsNew.done') }));
        // Clicking modal close-X button also emits Closed.
        yield* play.click(HtmlLocator.role('button', { name: t('common.closeDialog') }));

        assert.deepStrictEqual(play.root.emitted, [WhatsNewEvent.Closed(), WhatsNewEvent.Closed()]);
      }).pipe(Effect.provide(TestHost.layer())),
  );

  it.effect('renders empty output when the version is missing from the changelog', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(WhatsNewView, {
        locale: 'en_US',
        version: '9.9.9',
        changelogText: SAMPLE_CHANGELOG,
      });

      assert.strictEqual(play.root.text(), '');
      yield* play.expect(HtmlLocator.role('dialog')).toBeAbsent();
      yield* play.expect(HtmlLocator.role('button', { name: t('whatsNew.done') })).toBeAbsent();
    }).pipe(Effect.provide(TestHost.layer())),
  );

  it('emits Closed when dismissed', () => {
    const story = Story.start(WhatsNewView, {
      locale: 'en_US',
      version: '1.2.3',
      changelogText: SAMPLE_CHANGELOG,
    });
    story.send(WhatsNewMessage.Closed());
    story.emitted(WhatsNewEvent.Closed());
  });
});
