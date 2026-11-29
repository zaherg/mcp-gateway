import { HtmlLocator, HtmlPlay, TestGlobalEvents } from '@effect/ui/html/testing';
import { Locator, TestHost } from '@effect/ui/testing';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';

import { GatewayRpc, type RpcOutcome } from '@mcp-gateway/mainview/effect-app/services';
import {
  LogsCommandLayers,
  LogsMessage,
  LogsView,
} from '@mcp-gateway/mainview/effect-logs/LogsView';
import { LogsDom } from '@mcp-gateway/mainview/effect-logs/services';
import { translator } from '@mcp-gateway/shared/i18n';
import { LOG_LIMITS, type LogEntry, type LogPage } from '@mcp-gateway/shared/types';

const t = translator('en_US');

const entriesPage1: LogEntry[] = [
  {
    id: 1,
    time: '2026-11-28T10:00:01Z',
    server: 'bear',
    level: 'info',
    source: 'controller',
    text: 'Mounted bear stdio backend',
    truncated: false,
  },
  {
    id: 2,
    time: '2026-11-28T10:00:02Z',
    server: 'remote',
    level: 'error',
    source: 'stderr',
    text: 'Connection timeout talking to remote',
    truncated: true,
  },
];

const entriesPage2: LogEntry[] = [
  {
    id: 3,
    time: '2026-11-28T10:00:03Z',
    server: null,
    level: 'warn',
    source: 'logger',
    text: 'Gateway listener retrying bind',
    truncated: false,
  },
];

const iconPathD = (buttonNode: Locator.Node): readonly string[] =>
  Locator.all(buttonNode, Locator.tag('path')).map((p) => p.attrs?.d ?? '');

describe('LogsView Play tests', () => {
  it.effect(
    'runs full poll retry, hasMore drain, find shortcuts, scroll detection, filters, clear error recovery, and copy icon revert on TestClock',
    () => {
      let readCalls = 0;
      let clearCalls = 0;
      let clearMode: 'rpcError' | 'bridgeError' | 'ok' = 'rpcError';
      let cleared = false;
      let focusCount = 0;
      let scrollBottomCount = 0;
      let atBottom = true;
      const copiedTexts: string[] = [];

      const testRpc = GatewayRpc.test({
        readLogs: ({ after }) =>
          Effect.suspend((): Effect.Effect<RpcOutcome<LogPage>> => {
            readCalls++;
            if (cleared) {
              return Effect.succeed({
                ok: true as const,
                value: { entries: [], cursor: 0, generation: 2, gap: false, hasMore: false },
              });
            }
            if (readCalls === 1) {
              return Effect.succeed({
                ok: false as const,
                error: {
                  kind: 'rpc' as const,
                  code: 'LogIO',
                  message: 'Log buffer temporarily busy',
                },
              });
            }
            if (after === 0) {
              return Effect.succeed({
                ok: true as const,
                value: {
                  entries: entriesPage1,
                  cursor: 2,
                  generation: 1,
                  gap: true,
                  hasMore: true,
                },
              });
            }
            if (after === 2) {
              return Effect.succeed({
                ok: true as const,
                value: {
                  entries: entriesPage2,
                  cursor: 3,
                  generation: 1,
                  gap: false,
                  hasMore: false,
                },
              });
            }
            return Effect.succeed({
              ok: true as const,
              value: { entries: [], cursor: 3, generation: 1, gap: false, hasMore: false },
            });
          }),
        clearLogs: () =>
          Effect.suspend((): Effect.Effect<RpcOutcome<LogPage>> => {
            clearCalls++;
            if (clearMode === 'rpcError') {
              return Effect.succeed({
                ok: false as const,
                error: { kind: 'rpc' as const, code: 'ClearDenied', message: 'Log ring locked' },
              });
            }
            if (clearMode === 'bridgeError') {
              return Effect.succeed({
                ok: false as const,
                error: { kind: 'bridge' as const, code: 'BridgeError', message: 'bridge offline' },
              });
            }
            cleared = true;
            return Effect.succeed({
              ok: true as const,
              value: { entries: [], cursor: 0, generation: 2, gap: false, hasMore: false },
            });
          }),
      });

      const testDom = Layer.succeed(LogsDom, {
        focusSearchInput: () =>
          Effect.sync(() => {
            focusCount++;
          }),
        scrollToBottom: () =>
          Effect.sync(() => {
            scrollBottomCount++;
          }),
        isScrolledToBottom: () => Effect.sync(() => atBottom),
        copyText: (text) =>
          Effect.sync(() => {
            copiedTexts.push(text);
            return true;
          }),
      });

      const env = Layer.mergeAll(
        TestHost.layer(),
        TestGlobalEvents.layer,
        LogsCommandLayers.pipe(Layer.provide(Layer.mergeAll(testRpc, testDom))),
      );

      return Effect.gen(function* () {
        const play = yield* HtmlPlay.make(LogsView, {
          servers: ['bear', 'remote'],
          locale: 'en_US',
        });

        yield* play
          .expect(HtmlLocator.role('alert'))
          .toHaveText('LogIO: Log buffer temporarily busy');
        assert.strictEqual(readCalls, 1);

        // Dismiss read error alert via button click.
        yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
        yield* play.expect(HtmlLocator.role('alert')).toBeAbsent();

        yield* TestClock.adjust('2 seconds');
        yield* play.expect(HtmlLocator.role('alert')).toBeAbsent();
        yield* play.expect(HtmlLocator.role('status')).toHaveText(t('logs.gap'));
        yield* play.expect(Locator.text('Mounted bear stdio backend')).toExist();
        yield* play
          .expect(Locator.text(`Connection timeout talking to remote (${t('logs.truncated')})`))
          .toExist();
        yield* play.expect(Locator.text('Gateway listener retrying bind')).toExist();
        assert.strictEqual(readCalls, 3);
        assert.isAbove(scrollBottomCount, 0);

        // Global find shortcut variants: meta+f, ctrl+f, uppercase F, plus ignored non-matches.
        yield* TestGlobalEvents.fire('document', 'keydown', { key: 'f', meta: true });
        yield* TestHost.settle;
        assert.strictEqual(focusCount, 1);

        yield* TestGlobalEvents.fire('document', 'keydown', { key: 'f', ctrl: true });
        yield* TestHost.settle;
        assert.strictEqual(focusCount, 2);

        yield* TestGlobalEvents.fire('document', 'keydown', { key: 'F', meta: true });
        yield* TestHost.settle;
        assert.strictEqual(focusCount, 3);

        yield* TestGlobalEvents.fire('document', 'keydown', { key: 'f' });
        yield* TestGlobalEvents.fire('document', 'keydown', { key: 'k', meta: true });
        yield* TestHost.settle;
        assert.strictEqual(focusCount, 3);

        // Scroll detection via .log-entries scroll event and CheckScrollBottom.layer.
        const logEntriesSection = Locator.attr('aria-label', t('logs.entries'));
        const followTailSwitch = HtmlLocator.role('switch', { name: 'Follow Tail' });
        yield* play.expect(followTailSwitch).toHaveAttribute('aria-checked', 'true');

        atBottom = false;
        Locator.fire(play.root.get(logEntriesSection), 'scroll');
        yield* TestHost.settle;
        yield* play.expect(followTailSwitch).toHaveAttribute('aria-checked', 'false');

        // Repeated scroll while still off bottom stays false.
        Locator.fire(play.root.get(logEntriesSection), 'scroll');
        yield* TestHost.settle;
        yield* play.expect(followTailSwitch).toHaveAttribute('aria-checked', 'false');

        // Scrolling back to bottom re-enables followTail.
        atBottom = true;
        Locator.fire(play.root.get(logEntriesSection), 'scroll');
        yield* TestHost.settle;
        yield* play.expect(followTailSwitch).toHaveAttribute('aria-checked', 'true');

        const levelSelect = HtmlLocator.label(t('logs.level'));
        yield* play.change(levelSelect, 'error');
        yield* play.expect(Locator.text('Mounted bear stdio backend')).toBeAbsent();
        yield* play
          .expect(Locator.text(`Connection timeout talking to remote (${t('logs.truncated')})`))
          .toExist();
        yield* play.change(levelSelect, '');

        const serverSelect = HtmlLocator.label(t('logs.server'));
        yield* play.change(serverSelect, 'bear');
        yield* play.expect(Locator.text('Mounted bear stdio backend')).toExist();
        yield* play.expect(Locator.text('Gateway listener retrying bind')).toBeAbsent();
        yield* play.change(serverSelect, '');

        const searchInput = HtmlLocator.label(t('logs.search'));
        yield* play.type(searchInput, 'LISTENER');
        yield* play.expect(Locator.text('Gateway listener retrying bind')).toExist();
        yield* play.expect(Locator.text('Mounted bear stdio backend')).toBeAbsent();

        yield* play.type(searchInput, 'does-not-exist');
        yield* play.expect(Locator.text(t('logs.noMatches'))).toExist();
        yield* play.type(searchInput, '');

        // Copy button flips icon from copy (2 paths) -> check (1 path) and reverts after 1500ms.
        yield* play.change(serverSelect, 'bear');
        const copyButton = HtmlLocator.role('button', { name: 'Copy log entry' });
        assert.strictEqual(iconPathD(play.root.get(copyButton)).length, 2);

        yield* play.click(copyButton);
        assert.strictEqual(copiedTexts.length, 1);
        assert.include(copiedTexts[0], '[INFO] [bear] Mounted bear stdio backend');
        assert.deepStrictEqual(iconPathD(play.root.get(copyButton)), ['M20 6 9 17l-5-5']);

        yield* TestClock.adjust('1499 millis');
        assert.deepStrictEqual(iconPathD(play.root.get(copyButton)), ['M20 6 9 17l-5-5']);

        yield* TestClock.adjust('1 millis');
        assert.strictEqual(iconPathD(play.root.get(copyButton)).length, 2);
        yield* play.change(serverSelect, '');

        const clearButton = HtmlLocator.role('button', { name: t('logs.clear') });
        yield* play.click(clearButton);
        assert.strictEqual(clearCalls, 1);
        yield* play.expect(HtmlLocator.role('alert')).toHaveText('ClearDenied: Log ring locked');
        yield* play.expect(Locator.text('Mounted bear stdio backend')).toExist();

        // Dismiss clear error alert via button click.
        yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
        yield* play.expect(HtmlLocator.role('alert')).toBeAbsent();

        clearMode = 'bridgeError';
        yield* play.click(clearButton);
        assert.strictEqual(clearCalls, 2);
        yield* play.expect(HtmlLocator.role('alert')).toHaveText(t('logs.clearFailed'));
        yield* play.expect(Locator.text('Mounted bear stdio backend')).toExist();

        clearMode = 'ok';
        yield* play.click(clearButton);
        assert.strictEqual(clearCalls, 3);
        yield* play.expect(Locator.text(t('logs.empty'))).toExist();
        yield* play.expect(HtmlLocator.role('status')).toBeAbsent();
      }).pipe(Effect.provide(env));
    },
  );

  it.effect(
    'maps ReadLogsPage and ClearLogs requestTimeoutMs expiration on TestClock to bridge timeout errors',
    () => {
      let hangRead = true;
      const testRpc = GatewayRpc.test({
        readLogs: () =>
          Effect.suspend(() =>
            hangRead
              ? Effect.never
              : Effect.succeed({
                  ok: true as const,
                  value: { entries: [], cursor: 0, generation: 1, gap: false, hasMore: false },
                }),
          ),
        clearLogs: () => Effect.never,
      });

      const testDom = Layer.succeed(LogsDom, {
        focusSearchInput: () => Effect.void,
        scrollToBottom: () => Effect.void,
        isScrolledToBottom: () => Effect.succeed(true),
        copyText: () => Effect.succeed(true),
      });

      const env = Layer.mergeAll(
        TestHost.layer(),
        TestGlobalEvents.layer,
        LogsCommandLayers.pipe(Layer.provide(Layer.mergeAll(testRpc, testDom))),
      );

      return Effect.gen(function* () {
        const play = yield* HtmlPlay.make(LogsView, {
          servers: ['bear'],
          locale: 'en_US',
        });

        // Initial ReadLogsPage hangs until LOG_LIMITS.requestTimeoutMs expires.
        yield* play.expect(HtmlLocator.role('alert')).toBeAbsent();
        yield* TestClock.adjust(`${LOG_LIMITS.requestTimeoutMs} millis`);
        yield* play.expect(HtmlLocator.role('alert')).toHaveText(t('logs.readFailed'));

        const expectedPollTimeout = LogsMessage.PollFailed({
          kind: 'bridge',
          message: 'Local log request timed out.',
        });
        assert.isTrue(
          play.root
            .log()
            .some(
              (entry) =>
                entry._tag === 'Update' &&
                JSON.stringify(entry.message) === JSON.stringify(expectedPollTimeout),
            ),
        );

        // Dismiss read error and allow future reads so ClearLogs can be tested cleanly.
        hangRead = false;
        yield* play.click(HtmlLocator.role('button', { name: t('common.dismissError') }));
        yield* play.expect(HtmlLocator.role('alert')).toBeAbsent();

        // Click Clear; ClearLogs hangs until LOG_LIMITS.requestTimeoutMs expires.
        yield* play.click(HtmlLocator.role('button', { name: t('logs.clear') }));
        yield* TestClock.adjust(`${LOG_LIMITS.requestTimeoutMs} millis`);
        yield* play.expect(HtmlLocator.role('alert')).toHaveText(t('logs.clearFailed'));

        const expectedClearTimeout = LogsMessage.ClearFailed({
          kind: 'bridge',
          message: 'Local log request timed out.',
        });
        assert.isTrue(
          play.root
            .log()
            .some(
              (entry) =>
                entry._tag === 'Update' &&
                JSON.stringify(entry.message) === JSON.stringify(expectedClearTimeout),
            ),
        );
      }).pipe(Effect.provide(env));
    },
  );
});
