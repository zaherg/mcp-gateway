import { Context, Effect, Layer } from 'effect';

export class LogsDom extends Context.Service<
  LogsDom,
  {
    readonly focusSearchInput: () => Effect.Effect<void>;
    readonly scrollToBottom: () => Effect.Effect<void>;
    readonly isScrolledToBottom: () => Effect.Effect<boolean>;
    readonly copyText: (text: string) => Effect.Effect<boolean>;
  }
>()('mcp-gateway/LogsDom') {
  static readonly fromDocument = Layer.succeed(LogsDom, {
    focusSearchInput: () =>
      Effect.sync(() => {
        if (typeof document === 'undefined') return;
        const input = document.querySelector<HTMLInputElement>(
          '.logs-panel input[data-slot="input"]',
        );
        input?.focus();
        input?.select();
      }),
    scrollToBottom: () =>
      Effect.sync(() => {
        if (typeof document === 'undefined') return;
        const scroller = document.querySelector<HTMLElement>('.log-entries');
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      }),
    isScrolledToBottom: () =>
      Effect.sync(() => {
        if (typeof document === 'undefined') return true;
        const scroller = document.querySelector<HTMLElement>('.log-entries');
        return (
          !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 16
        );
      }),
    copyText: (text) =>
      Effect.promise(async () => {
        if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch {
          return false;
        }
      }),
  });
}
