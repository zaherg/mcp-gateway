// @vitest-environment happy-dom
import { Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { Mount, UiSchema } from '@effect/ui';
import { BrowserHost, Html } from '@effect/ui/html';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Redacted, Schema } from 'effect';

import {
  AttachCodeMirror,
  AttachCodeMirrorArgs,
} from '@mcp-gateway/mainview/effect-raw-config/RawConfigView';

const HarnessProps = Schema.Struct(AttachCodeMirrorArgs);
const HarnessModel = Schema.Struct({
  emitted: Schema.Array(Schema.String),
});
const HarnessMessage = UiSchema.TaggedEnum({
  EditorChanged: { text: Schema.Redacted(Schema.String) },
});

const CodeMirrorHarness = Html.component({
  name: 'CodeMirrorHarness',
  props: HarnessProps,
  model: HarnessModel,
  message: HarnessMessage,
}).make({
  init: ($) => $.set({ emitted: [] }),
  update: {
    EditorChanged: ($, { text }) =>
      $.evolve({ emitted: [...$.model.emitted, Redacted.value(text)] }),
  },
  view: (h) =>
    h.div
      .class('cm-host')
      .onMount(
        AttachCodeMirror(h.props).pipe(Mount.map((text) => HarnessMessage.EditorChanged({ text }))),
      ),
});

const makeArgs = (overrides: Partial<typeof HarnessProps.Type> = {}): typeof HarnessProps.Type => ({
  text: Redacted.make('line1\nline2\nline3'),
  revision: 'rev-1',
  dirty: false,
  locked: false,
  invalid: false,
  fieldId: 'raw-config-editor',
  jumpSeq: 0,
  jumpLine: null,
  ...overrides,
});

const flush = Effect.sleep('20 millis');

const getEditorView = (container: HTMLElement): EditorView => {
  const editorEl = container.querySelector<HTMLElement>('.cm-editor');
  if (!editorEl) {
    assert.fail('Expected CodeMirror .cm-editor element to mount');
  }
  const view = EditorView.findFromDOM(editorEl);
  if (!view) {
    assert.fail('Expected EditorView.findFromDOM to resolve');
  }
  return view;
};

describe('AttachCodeMirror mount & lineSeparatorOf', () => {
  it.live('preserves CRLF-only and CR-only line endings and normalizes mixed endings to LF', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // 1. CRLF-only preserves \r\n when inserting a line break.
        const crlfHost = document.createElement('div');
        document.body.appendChild(crlfHost);
        const crlfRoot = yield* BrowserHost.mountEffect(
          CodeMirrorHarness,
          makeArgs({ text: Redacted.make('a\r\nb') }),
          crlfHost,
        );
        yield* flush;

        const crlfView = getEditorView(crlfHost);
        assert.strictEqual(crlfView.state.lineBreak, '\r\n');
        assert.strictEqual(crlfView.state.sliceDoc(), 'a\r\nb');
        crlfView.dispatch({
          changes: { from: crlfView.state.doc.length, insert: Text.of(['', 'c']) },
        });
        yield* flush;
        assert.strictEqual(crlfView.state.sliceDoc(), 'a\r\nb\r\nc');
        assert.deepStrictEqual(crlfRoot.model()?.emitted, ['a\r\nb\r\nc']);
        crlfHost.remove();

        // 2. CR-only preserves \r when inserting a line break.
        const crHost = document.createElement('div');
        document.body.appendChild(crHost);
        const crRoot = yield* BrowserHost.mountEffect(
          CodeMirrorHarness,
          makeArgs({ text: Redacted.make('a\rb') }),
          crHost,
        );
        yield* flush;

        const crView = getEditorView(crHost);
        assert.strictEqual(crView.state.lineBreak, '\r');
        assert.strictEqual(crView.state.sliceDoc(), 'a\rb');
        crView.dispatch({
          changes: { from: crView.state.doc.length, insert: Text.of(['', 'c']) },
        });
        yield* flush;
        assert.strictEqual(crView.state.sliceDoc(), 'a\rb\rc');
        assert.deepStrictEqual(crRoot.model()?.emitted, ['a\rb\rc']);
        crHost.remove();

        // 3. Mixed endings (CRLF + LF) pass no lineSeparator override (null -> normalizes to LF).
        const mixedHost = document.createElement('div');
        document.body.appendChild(mixedHost);
        const mixedRoot = yield* BrowserHost.mountEffect(
          CodeMirrorHarness,
          makeArgs({ text: Redacted.make('a\r\nb\nc') }),
          mixedHost,
        );
        yield* flush;

        const mixedView = getEditorView(mixedHost);
        assert.strictEqual(mixedView.state.lineBreak, '\n');
        mixedView.dispatch({
          changes: { from: mixedView.state.doc.length, insert: Text.of(['', 'd']) },
        });
        yield* flush;
        assert.strictEqual(mixedView.state.sliceDoc(), 'a\nb\nc\nd');
        assert.deepStrictEqual(mixedRoot.model()?.emitted, ['a\nb\nc\nd']);
        mixedHost.remove();
      }),
    ),
  );

  it.live(
    'handles locked readOnly/editable, identical-text revision scroll/selection preservation, cleanOutOfSync, and clamped jumpLine',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const host = document.createElement('div');
          document.body.appendChild(host);
          const initialArgs = makeArgs({
            text: Redacted.make('alpha\nbeta\ngamma'),
            locked: true,
            invalid: true,
          });

          const root = yield* BrowserHost.mountEffect(CodeMirrorHarness, initialArgs, host);
          yield* flush;

          const view = getEditorView(host);
          // 1. locked: true configures readOnly, editable: false, and invalid aria attribute.
          assert.isTrue(view.state.readOnly);
          assert.isFalse(view.state.facet(EditorView.editable));
          assert.strictEqual(view.contentDOM.getAttribute('aria-invalid'), 'true');
          assert.strictEqual(view.contentDOM.getAttribute('id'), 'raw-config-editor');

          // Programmatic doc change while locked is ignored by listener (does not emit).
          view.dispatch({ changes: { from: 0, to: 5, insert: 'ALPHA' } });
          yield* flush;
          assert.deepStrictEqual(root.model()?.emitted, []);

          // 2. cleanOutOfSync: !dirty while CM text diverged resets CM back to props text.
          root.setProps(
            makeArgs({
              text: Redacted.make('alpha\nbeta\ngamma'),
              revision: 'rev-1',
              dirty: false,
              locked: false,
              invalid: false,
            }),
          );
          yield* flush;
          assert.isFalse(view.state.readOnly);
          assert.isTrue(view.state.facet(EditorView.editable));
          assert.isNull(view.contentDOM.getAttribute('aria-invalid'));
          assert.strictEqual(view.state.sliceDoc(), 'alpha\nbeta\ngamma');

          // 3. External revision update with identical text preserves scroll and selection.
          view.scrollDOM.scrollTop = 42;
          view.scrollDOM.scrollLeft = 7;
          view.dispatch({ selection: { anchor: 6, head: 10 } });
          yield* flush;

          root.setProps(
            makeArgs({
              text: Redacted.make('alpha\nbeta\ngamma'),
              revision: 'rev-2',
              dirty: false,
              locked: false,
            }),
          );
          yield* flush;
          assert.strictEqual(view.scrollDOM.scrollTop, 42);
          assert.strictEqual(view.scrollDOM.scrollLeft, 7);
          assert.strictEqual(view.state.selection.main.anchor, 6);
          assert.strictEqual(view.state.selection.main.head, 10);

          // 4. External text shrink clamps selection anchor/head to new doc length.
          root.setProps(
            makeArgs({
              text: Redacted.make('hi'),
              revision: 'rev-3',
              dirty: false,
              locked: false,
            }),
          );
          yield* flush;
          assert.strictEqual(view.state.sliceDoc(), 'hi');
          assert.strictEqual(view.state.selection.main.anchor, 2);
          assert.strictEqual(view.state.selection.main.head, 2);

          // 5. jumpLine clamping: < 1 clamps to line 1; > doc.lines clamps to last line.
          root.setProps(
            makeArgs({
              text: Redacted.make('first\nsecond\nthird'),
              revision: 'rev-4',
              dirty: false,
              locked: false,
              jumpSeq: 1,
              jumpLine: 0,
            }),
          );
          yield* flush;
          assert.strictEqual(view.state.selection.main.anchor, view.state.doc.line(1).from);

          root.setProps(
            makeArgs({
              text: Redacted.make('first\nsecond\nthird'),
              revision: 'rev-4',
              dirty: false,
              locked: false,
              jumpSeq: 2,
              jumpLine: 999,
            }),
          );
          yield* flush;
          assert.strictEqual(view.state.selection.main.anchor, view.state.doc.line(3).from);

          host.remove();
        }),
      ),
  );
});
