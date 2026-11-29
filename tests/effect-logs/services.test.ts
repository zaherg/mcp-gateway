import { assert, describe, it } from '@effect/vitest';
import { Effect } from 'effect';

import { LogsDom } from '@mcp-gateway/mainview/effect-logs/services';

const withGlobalOverride = <T>(
  key: 'document' | 'navigator',
  value: unknown,
  run: () => Effect.Effect<T>,
): Effect.Effect<T> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = Object.getOwnPropertyDescriptor(globalThis, key);
      if (value === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Object.defineProperty(globalThis, key, {
          value,
          configurable: true,
          writable: true,
        });
      }
      return prev;
    }),
    () => run(),
    (prev) =>
      Effect.sync(() => {
        if (prev) {
          Object.defineProperty(globalThis, key, prev);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }),
  );

describe('LogsDom.fromDocument live layer', () => {
  it.effect(
    'focusSearchInput focuses and selects matching input, and safely no-ops when missing or without document',
    () =>
      Effect.gen(function* () {
        const dom = yield* LogsDom;

        // No document global -> no-op without throwing.
        yield* withGlobalOverride('document', undefined, () => dom.focusSearchInput());

        // Document present, matching element missing -> no-op.
        let queriedSelector: string | null = null;
        yield* withGlobalOverride(
          'document',
          {
            querySelector: (selector: string) => {
              queriedSelector = selector;
              return null;
            },
          },
          () => dom.focusSearchInput(),
        );
        assert.strictEqual(queriedSelector, '.logs-panel input[data-slot="input"]');

        // Document present, matching input found -> focus() and select() called.
        let focused = 0;
        let selected = 0;
        yield* withGlobalOverride(
          'document',
          {
            querySelector: (selector: string) => {
              queriedSelector = selector;
              return {
                focus: () => {
                  focused++;
                },
                select: () => {
                  selected++;
                },
              };
            },
          },
          () => dom.focusSearchInput(),
        );
        assert.strictEqual(focused, 1);
        assert.strictEqual(selected, 1);
      }).pipe(Effect.provide(LogsDom.fromDocument)),
  );

  it.effect(
    'scrollToBottom sets scrollTop to scrollHeight and handles missing scroller/document',
    () =>
      Effect.gen(function* () {
        const dom = yield* LogsDom;

        // No document -> no-op.
        yield* withGlobalOverride('document', undefined, () => dom.scrollToBottom());

        // Missing scroller -> no-op.
        yield* withGlobalOverride('document', { querySelector: () => null }, () =>
          dom.scrollToBottom(),
        );

        // Present scroller -> scrollTop updated to scrollHeight.
        const scroller = { scrollTop: 10, scrollHeight: 480 };
        yield* withGlobalOverride(
          'document',
          {
            querySelector: (selector: string) => (selector === '.log-entries' ? scroller : null),
          },
          () => dom.scrollToBottom(),
        );
        assert.strictEqual(scroller.scrollTop, 480);
      }).pipe(Effect.provide(LogsDom.fromDocument)),
  );

  it.effect(
    'isScrolledToBottom evaluates 16px threshold and defaults true when scroller or document is absent',
    () =>
      Effect.gen(function* () {
        const dom = yield* LogsDom;

        // No document -> true.
        assert.isTrue(
          yield* withGlobalOverride('document', undefined, () => dom.isScrolledToBottom()),
        );

        // Missing scroller -> true.
        assert.isTrue(
          yield* withGlobalOverride('document', { querySelector: () => null }, () =>
            dom.isScrolledToBottom(),
          ),
        );

        // Distance === 16 -> true (at boundary).
        assert.isTrue(
          yield* withGlobalOverride(
            'document',
            {
              querySelector: () => ({ scrollHeight: 500, scrollTop: 284, clientHeight: 200 }),
            },
            () => dom.isScrolledToBottom(),
          ),
        );

        // Distance === 17 (> 16) -> false.
        assert.isFalse(
          yield* withGlobalOverride(
            'document',
            {
              querySelector: () => ({ scrollHeight: 500, scrollTop: 283, clientHeight: 200 }),
            },
            () => dom.isScrolledToBottom(),
          ),
        );
      }).pipe(Effect.provide(LogsDom.fromDocument)),
  );

  it.effect(
    'copyText returns true when clipboard succeeds and false on rejection or missing clipboard',
    () =>
      Effect.gen(function* () {
        const dom = yield* LogsDom;

        // No navigator -> false.
        assert.isFalse(
          yield* withGlobalOverride('navigator', undefined, () => dom.copyText('hello')),
        );

        // Navigator without clipboard -> false.
        assert.isFalse(yield* withGlobalOverride('navigator', {}, () => dom.copyText('hello')));

        // Clipboard resolves -> true and writes exact text.
        const written: string[] = [];
        assert.isTrue(
          yield* withGlobalOverride(
            'navigator',
            {
              clipboard: {
                writeText: async (text: string) => {
                  written.push(text);
                },
              },
            },
            () => dom.copyText('copied log line'),
          ),
        );
        assert.deepStrictEqual(written, ['copied log line']);

        // Clipboard rejects -> false.
        assert.isFalse(
          yield* withGlobalOverride(
            'navigator',
            {
              clipboard: {
                writeText: async () => {
                  throw new Error('Clipboard permission denied');
                },
              },
            },
            () => dom.copyText('failing copy'),
          ),
        );
      }).pipe(Effect.provide(LogsDom.fromDocument)),
  );
});
