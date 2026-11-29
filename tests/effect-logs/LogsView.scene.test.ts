import { Component } from '@effect/ui';
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing';
import { Locator } from '@effect/ui/testing';
import { describe, it } from '@effect/vitest';

import {
  ClearLogs,
  FocusSearch,
  LogsMessage,
  LogsView,
  ReadLogsPage,
  SchedulePollWait,
  ScrollToBottom,
} from '@mcp-gateway/mainview/effect-logs/LogsView';
import { translator } from '@mcp-gateway/shared/i18n';

const t = translator('en_US');
const defaultProps = { servers: ['bear'], locale: 'en_US' as const };

describe('LogsView Scene tests', () => {
  it('disables Clear while ClearLogs is running, toggles info aria-expanded, dismisses errors, and handles shortcuts', () => {
    const scene = HtmlScene.start(LogsView, defaultProps);
    scene
      .expectExact(ReadLogsPage.make({ after: 0 }))
      .resolve(
        ReadLogsPage,
        LogsMessage.PollSucceeded({
          page: {
            entries: [
              {
                id: 1,
                time: '2026-11-28T10:00:01Z',
                server: 'bear',
                level: 'info',
                source: 'controller',
                text: 'Mounted bear stdio backend',
                truncated: false,
              },
            ],
            cursor: 1,
            generation: 1,
            gap: false,
            hasMore: false,
          },
        }),
      )
      .expectExact(SchedulePollWait.make({ delayMs: 2000 }), ScrollToBottom.make())
      .resolve(ScrollToBottom, Component.noop)
      .keepPending(SchedulePollWait)
      .expect(Locator.text('Mounted bear stdio backend'))
      .toExist();

    const clearButton = HtmlLocator.role('button', { name: t('logs.clear') });
    scene
      .click(clearButton)
      .expectExact(ClearLogs.make())
      .expect(clearButton)
      .toBeDisabled()
      .resolve(ClearLogs, LogsMessage.ClearFailed({ kind: 'rpc', message: 'ClearDenied: locked' }))
      .expectExact(ReadLogsPage.make({ after: 1 }))
      .keepPending(ReadLogsPage)
      .expect(HtmlLocator.role('alert'))
      .toHaveText('ClearDenied: locked')
      .click(HtmlLocator.role('button', { name: t('common.dismissError') }))
      .expect(HtmlLocator.role('alert'))
      .toBeAbsent();

    // Read error alert dismiss button click clears readError.
    scene
      .resolve(ReadLogsPage, LogsMessage.PollFailed({ kind: 'rpc', message: 'ReadIO: busy' }))
      .expectExact(SchedulePollWait.make({ delayMs: 2000 }))
      .keepPending(SchedulePollWait)
      .expect(HtmlLocator.role('alert'))
      .toHaveText('ReadIO: busy')
      .click(HtmlLocator.role('button', { name: t('common.dismissError') }))
      .expect(HtmlLocator.role('alert'))
      .toBeAbsent();

    scene
      .click(clearButton)
      .expectExact(ClearLogs.make())
      .expect(clearButton)
      .toBeDisabled()
      .resolve(ClearLogs, LogsMessage.ClearSucceeded())
      .expectExact(ReadLogsPage.make({ after: 0 }))
      .keepPending(ReadLogsPage)
      .expect(clearButton)
      .toBeDisabled(false)
      .expect(Locator.text(t('logs.empty')))
      .toExist();

    // ToggledInfo flips aria-expanded false -> true -> false and hides info panel on close.
    const infoButton = HtmlLocator.role('button', { name: t('logs.sensitiveTitle') });
    scene
      .expect(infoButton)
      .toHaveAttribute('aria-expanded', 'false')
      .click(infoButton)
      .expect(infoButton)
      .toHaveAttribute('aria-expanded', 'true')
      .expect(Locator.text(t('logs.sensitiveBody')))
      .toExist()
      .click(infoButton)
      .expect(infoButton)
      .toHaveAttribute('aria-expanded', 'false')
      .expect(Locator.text(t('logs.sensitiveBody')))
      .toBeAbsent();

    const followTailSwitch = HtmlLocator.role('switch', { name: 'Follow Tail' });
    scene
      .expect(followTailSwitch)
      .toHaveAttribute('aria-checked', 'true')
      .click(followTailSwitch)
      .expect(followTailSwitch)
      .toHaveAttribute('aria-checked', 'false')
      .click(followTailSwitch)
      .expectExact(ReadLogsPage.make({ after: 0 }), ScrollToBottom.make())
      .resolve(ScrollToBottom, Component.noop)
      .expect(followTailSwitch)
      .toHaveAttribute('aria-checked', 'true');

    // Find shortcut matches meta+f, ctrl+f, and uppercase F; ignores unmodified 'f' and meta+k.
    scene
      .fireDocument('keydown', { key: 'f', meta: true })
      .expectExact(ReadLogsPage.make({ after: 0 }), FocusSearch.make())
      .resolve(FocusSearch, Component.noop)
      .fireDocument('keydown', { key: 'F', ctrl: true })
      .expectExact(ReadLogsPage.make({ after: 0 }), FocusSearch.make())
      .resolve(FocusSearch, Component.noop)
      .fireDocument('keydown', { key: 'f' })
      .expectIgnored()
      .fireDocument('keydown', { key: 'k', meta: true })
      .expectIgnored();
  });
});
