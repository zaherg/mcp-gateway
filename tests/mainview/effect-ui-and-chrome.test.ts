import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Schema as S } from 'effect';

import {
  isWindowDragTarget,
  renderConfigBlockerBar,
  renderGatewayToggle,
  renderShell,
  renderUpdatesAction,
} from '@mcp-gateway/mainview/effect-app/chrome';
import {
  type AppSnapshotRedacted,
  type GatewaySnapshotRedacted,
  type Tab,
  toRedactedSnapshot,
  type VisibleErrorValue,
} from '@mcp-gateway/mainview/effect-app/schemas';
import {
  alertClasses,
  type ButtonSize,
  type ButtonVariant,
  button,
  icon,
  renderAlert,
  renderCheckboxRow,
  renderField,
  renderModal,
  renderNativeSelect,
  renderSwitch,
  renderToggleRow,
} from '@mcp-gateway/mainview/effect-ui';
import { translator } from '@mcp-gateway/shared/i18n';
import { UPDATE_PHASES } from '@mcp-gateway/shared/types';
import {
  cleanupDom,
  fireEvent,
  flushDom,
  installDomEnvironment,
  mountEffectView,
  waitFor,
} from '../helpers/dom';
import { makeSnapshot, makeUpdateStatus } from '../helpers/mainview';

installDomEnvironment();

const t = translator('en_US');

const must = <T>(value: T | null | undefined, label = 'value'): T => {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
};

/** Simulates native `<button>` keyboard activation (Space/Enter click unless keydown calls preventDefault). */
const pressButtonKey = (btn: HTMLButtonElement, key: ' ' | 'Enter') => {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  btn.dispatchEvent(ev);
  if (!ev.defaultPrevented && !btn.disabled) {
    fireEvent.click(btn);
  }
  return ev;
};

const renderView = <M extends { readonly _tag: string }>(
  build: (h: Html.H<M>) => unknown,
  onMessage?: (msg: M) => void,
) => {
  const Harness = Html.component({
    name: 'UiHarness',
    props: S.Struct({}),
    model: S.Struct({ count: S.Number }),
    message: S.Any,
  }).make({
    init: ($) => $.set({ count: 0 }),
    update: new Proxy(
      {},
      {
        get:
          () =>
          ($: { model: { count: number }; evolve: (p: { count: number }) => unknown }, msg: M) => {
            onMessage?.(msg);
            return $.evolve({ count: $.model.count + 1 });
          },
      },
    ) as never,
    view: (h) => build(h as unknown as Html.H<M>) as never,
  });
  return mountEffectView(Harness, {});
};

beforeEach(() => {
  installDomEnvironment();
});

afterEach(async () => {
  await cleanupDom();
});

describe('effect-ui primitives (src/mainview/effect-ui/index.ts)', () => {
  test('icon renders default size-3.5, explicit sizeClass, chevronsUpDown strokeWidth/data-slot, pipe-split paths, and aria-hidden', async () => {
    const view = await renderView((h) =>
      h.div.children(
        h.span.attr('data-testid', 'default-icon').children(icon(h, 'x')),
        h.span.attr('data-testid', 'sized-icon').children(icon(h, 'plus', 'size-8')),
        h.span.attr('data-testid', 'chevron-icon').children(icon(h, 'chevronsUpDown')),
        h.span.attr('data-testid', 'single-path').children(icon(h, 'minus')),
        h.span.attr('data-testid', 'multi-path').children(icon(h, 'trash')),
      ),
    );

    const xSvg = must(view.getByTestId('default-icon').querySelector('svg'));
    expect(xSvg.getAttribute('class')).toBe('size-3.5');
    expect(xSvg.getAttribute('stroke-width')).toBe('2');
    expect(xSvg.getAttribute('aria-hidden')).toBe('true');
    expect(xSvg.getAttribute('data-slot')).toBeNull();
    expect(xSvg.querySelectorAll('path')).toHaveLength(2);

    const plusSvg = must(view.getByTestId('sized-icon').querySelector('svg'));
    expect(plusSvg.getAttribute('class')).toBe('size-8');
    expect(plusSvg.querySelectorAll('path')).toHaveLength(2);

    const chevronSvg = must(view.getByTestId('chevron-icon').querySelector('svg'));
    expect(chevronSvg.getAttribute('stroke-width')).toBe('2.5');
    expect(chevronSvg.getAttribute('data-slot')).toBe('native-select-icon');
    expect(chevronSvg.getAttribute('aria-hidden')).toBe('true');
    expect(chevronSvg.querySelectorAll('path')).toHaveLength(2);

    expect(view.getByTestId('single-path').querySelectorAll('path')).toHaveLength(1);
    expect(view.getByTestId('multi-path').querySelectorAll('path')).toHaveLength(5);
  });

  test('button applies defaults, all variants/sizes, link omitting size class, extra class, type="button", and data-* attrs', async () => {
    const variants: readonly ButtonVariant[] = ['default', 'secondary', 'ghost', 'link'];
    const sizes: readonly ButtonSize[] = ['lg', 'xl', 'icon', 'icon-lg'];

    const view = await renderView((h) =>
      h.div.children(
        button(h).attr('data-testid', 'btn-defaults').children('Default'),
        ...variants.flatMap((variant) =>
          sizes.map((size) =>
            button(h, variant, size, 'custom-extra')
              .attr('data-testid', `btn-${variant}-${size}`)
              .children(`${variant}-${size}`),
          ),
        ),
      ),
    );

    const defBtn = view.getByTestId('btn-defaults') as HTMLButtonElement;
    expect(defBtn.getAttribute('type')).toBe('button');
    expect(defBtn.getAttribute('data-slot')).toBe('button');
    expect(defBtn.getAttribute('data-variant')).toBe('secondary');
    expect(defBtn.getAttribute('data-size')).toBe('xl');
    expect(defBtn.className).toContain('bg-mac-control');
    expect(defBtn.className).toContain('h-9');

    for (const variant of variants) {
      for (const size of sizes) {
        const el = view.getByTestId(`btn-${variant}-${size}`);
        expect(el.getAttribute('type')).toBe('button');
        expect(el.getAttribute('data-slot')).toBe('button');
        expect(el.getAttribute('data-variant')).toBe(variant);
        expect(el.getAttribute('data-size')).toBe(size);
        expect(el.className).toContain('custom-extra');
        expect(el.className).toContain('hover:');

        if (variant === 'link') {
          expect(el.className).toContain('text-mac-link');
          expect(el.className).toContain('h-auto');
          expect(el.className).not.toContain('rounded-full');
          expect(el.className).not.toContain('size-6');
          expect(el.className).not.toContain('size-7');
        } else {
          if (size === 'lg') expect(el.className).toContain('h-7');
          if (size === 'xl') expect(el.className).toContain('h-9');
          if (size === 'icon') expect(el.className).toContain('size-6');
          if (size === 'icon-lg') expect(el.className).toContain('size-7');
        }
      }
    }
  });

  test('alertClasses handles default kind="error" and optional extra suffix', () => {
    const defaultErr = alertClasses();
    expect(defaultErr).toBe(alertClasses('error'));
    expect(defaultErr).toContain('bg-mac-red/8');
    expect(defaultErr.endsWith(' ')).toBe(false);

    const withExtra = alertClasses('warning', 'max-w-md');
    expect(withExtra).toContain('bg-mac-yellow/12');
    expect(withExtra.endsWith(' max-w-md')).toBe(true);

    const successWithExtra = alertClasses('success', 'mt-2');
    expect(successWithExtra).toContain('bg-mac-fill-quaternary');
    expect(successWithExtra.endsWith(' mt-2')).toBe(true);
  });

  test('renderAlert defaults kind="error", switches role by kind, supports explicit role override, className, and onDismiss', async () => {
    const Msg = UiSchema.TaggedEnum({ Dismissed: { id: S.String } });
    const received: string[] = [];

    const view = await renderView<typeof Msg.Type>(
      (h) =>
        h.div.children(
          h.div.attr('data-testid', 'err-default').children(
            renderAlert(h, {
              dismissLabel: 'Dismiss default',
              onDismiss: Msg.Dismissed({ id: 'err-default' }),
              content: 'Error text',
              className: 'extra-err',
            }),
          ),
          h.div.attr('data-testid', 'warn-default').children(
            renderAlert(h, {
              kind: 'warning',
              dismissLabel: 'Dismiss warning',
              onDismiss: Msg.Dismissed({ id: 'warn' }),
              content: 'Warning text',
            }),
          ),
          h.div.attr('data-testid', 'ok-default').children(
            renderAlert(h, {
              kind: 'success',
              dismissLabel: 'Dismiss success',
              onDismiss: Msg.Dismissed({ id: 'ok' }),
              content: 'Success text',
            }),
          ),
          h.div.attr('data-testid', 'override-role').children(
            renderAlert(h, {
              kind: 'success',
              role: 'alert',
              dismissLabel: 'Dismiss override',
              onDismiss: Msg.Dismissed({ id: 'override' }),
              content: 'Override text',
            }),
          ),
        ),
      (m) => received.push(m.id),
    );

    const errAlert = must(view.getByTestId('err-default').querySelector('[data-slot="alert"]'));
    expect(errAlert.getAttribute('role')).toBe('alert');
    expect(errAlert.className).toContain('extra-err');
    expect(errAlert.className).toContain('bg-mac-red/8');

    const warnAlert = must(view.getByTestId('warn-default').querySelector('[data-slot="alert"]'));
    expect(warnAlert.getAttribute('role')).toBe('alert');

    const okAlert = must(view.getByTestId('ok-default').querySelector('[data-slot="alert"]'));
    expect(okAlert.getAttribute('role')).toBe('status');

    const overrideAlert = must(
      view.getByTestId('override-role').querySelector('[data-slot="alert"]'),
    );
    expect(overrideAlert.getAttribute('role')).toBe('alert');

    fireEvent.click(view.getByRole('button', { name: 'Dismiss default' }));
    fireEvent.click(view.getByRole('button', { name: 'Dismiss success' }));
    await flushDom();
    expect(received).toEqual(['err-default', 'ok']);
  });

  test('renderNativeSelect supports size, width fit/full, wrapperClass, disabled, option lang, and onChange', async () => {
    const Msg = UiSchema.TaggedEnum({ Changed: { value: S.String } });
    const changes: string[] = [];

    const view = await renderView<typeof Msg.Type>(
      (h) =>
        h.div.children(
          h.div.attr('data-testid', 'sel-fit').children(
            renderNativeSelect(h, {
              id: 'lang-select',
              value: 'en',
              size: 'sm',
              width: 'fit',
              wrapperClass: 'my-wrap',
              ariaLabel: 'Language',
              ariaDescribedBy: 'lang-help',
              onChange: (value) => Msg.Changed({ value }),
              options: [
                { value: 'en', label: 'English', lang: 'en-US' },
                { value: 'de', label: 'Deutsch', lang: 'de-DE' },
              ],
            }),
          ),
          h.div.attr('data-testid', 'sel-full').children(
            renderNativeSelect(h, {
              value: 'a',
              disabled: true,
              onChange: (value) => Msg.Changed({ value }),
              options: [{ value: 'a', label: 'Alpha' }],
            }),
          ),
        ),
      (m) => changes.push(m.value),
    );

    const fitWrapper = must(
      view.getByTestId('sel-fit').querySelector('[data-slot="native-select-wrapper"]'),
    );
    expect(fitWrapper.getAttribute('data-size')).toBe('sm');
    expect(fitWrapper.className).toContain('w-fit');
    expect(fitWrapper.className).toContain('my-wrap');

    const fitSelect = must(
      view
        .getByTestId('sel-fit')
        .querySelector<HTMLSelectElement>('select[data-slot="native-select"]'),
    );
    expect(fitSelect.id).toBe('lang-select');
    expect(fitSelect.getAttribute('data-size')).toBe('sm');
    expect(fitSelect.getAttribute('aria-label')).toBe('Language');
    expect(fitSelect.getAttribute('aria-describedby')).toBe('lang-help');
    expect(fitSelect.disabled).toBe(false);

    const opts = Array.from(fitSelect.querySelectorAll('option'));
    expect(opts[0]?.getAttribute('lang')).toBe('en-US');
    expect(opts[1]?.getAttribute('lang')).toBe('de-DE');

    fireEvent.change(fitSelect, { target: { value: 'de' } });
    await flushDom();
    expect(changes).toEqual(['de']);

    const fullWrapper = must(
      view.getByTestId('sel-full').querySelector('[data-slot="native-select-wrapper"]'),
    );
    expect(fullWrapper.getAttribute('data-size')).toBe('default');
    expect(fullWrapper.className).toContain('w-full');
    const fullSelect = must(
      view
        .getByTestId('sel-full')
        .querySelector<HTMLSelectElement>('select[data-slot="native-select"]'),
    );
    expect(fullSelect.disabled).toBe(true);
    expect(fullSelect.querySelector('option')?.getAttribute('lang')).toBeNull();
  });

  test('renderField renders stack vs row layout, with and without help, and labelFor=false', async () => {
    const view = await renderView((h) =>
      h.div.children(
        h.div.attr('data-testid', 'field-stack-help').children(
          renderField(h, {
            id: 'f-stack',
            label: 'Stack Label',
            help: 'Stack help text',
            control: h.input.attr('id', 'f-stack'),
          }),
        ),
        h.div.attr('data-testid', 'field-stack-nohelp').children(
          renderField(h, {
            id: 'f-nohelp',
            label: 'No Help Label',
            labelFor: false,
            control: h.span.children('Static'),
          }),
        ),
        h.div.attr('data-testid', 'field-row-help').children(
          renderField(h, {
            id: 'f-row',
            label: 'Row Label',
            help: 'Row help text',
            layout: 'row',
            control: h.input.attr('id', 'f-row'),
          }),
        ),
        h.div.attr('data-testid', 'field-row-nohelp').children(
          renderField(h, {
            id: 'f-row-plain',
            label: 'Row Plain',
            layout: 'row',
            control: h.input.attr('id', 'f-row-plain'),
          }),
        ),
      ),
    );

    const stackBox = must(view.getByTestId('field-stack-help').firstElementChild);
    expect(stackBox.className).toContain('flex-col');
    expect(view.getByTestId('field-stack-help').querySelector('label')?.getAttribute('for')).toBe(
      'f-stack',
    );
    const stackHelp = view.getByTestId('field-stack-help').querySelector('#f-stack-help');
    expect(stackHelp?.textContent).toBe('Stack help text');
    expect(stackHelp?.className).toContain('font-normal');

    const noHelpLabel = must(view.getByTestId('field-stack-nohelp').querySelector('label'));
    expect(noHelpLabel.getAttribute('for')).toBeNull();
    expect(view.getByTestId('field-stack-nohelp').querySelector('small')).toBeNull();

    const rowBox = must(view.getByTestId('field-row-help').firstElementChild);
    expect(rowBox.className).toContain('justify-between');
    const rowHelp = view.getByTestId('field-row-help').querySelector('#f-row-help');
    expect(rowHelp?.textContent).toBe('Row help text');
    expect(rowHelp?.className).toContain('mt-1 block');

    expect(view.getByTestId('field-row-nohelp').querySelector('small')).toBeNull();
  });

  test('renderSwitch and renderToggleRow handle mini/sm sizes, disabled, label click, and Space/Enter keyboard toggling', async () => {
    const Msg = UiSchema.TaggedEnum({
      ToggledMini: { checked: S.Boolean },
      ToggledDisabled: { checked: S.Boolean },
      ToggledRow: { checked: S.Boolean },
    });

    const ToggleHarness = Html.component({
      name: 'ToggleHarness',
      props: S.Struct({}),
      model: S.Struct({ mini: S.Boolean, row: S.Boolean, disabledHits: S.Number }),
      message: Msg,
    }).make({
      init: ($) => $.set({ mini: false, row: false, disabledHits: 0 }),
      update: {
        ToggledMini: ($, { checked }) => $.evolve({ mini: checked }),
        ToggledDisabled: ($) => $.evolve({ disabledHits: $.model.disabledHits + 1 }),
        ToggledRow: ($, { checked }) => $.evolve({ row: checked }),
      },
      view: (h, model) =>
        h.div.children(
          renderSwitch(h, {
            key: 'sw-mini',
            id: 'sw-mini',
            size: 'mini',
            ariaLabel: 'Mini Switch',
            checked: model.mini,
            onToggle: (checked) => Msg.ToggledMini({ checked }),
          }),
          renderSwitch(h, {
            key: 'sw-disabled',
            id: 'sw-disabled',
            size: 'sm',
            ariaLabel: 'Disabled Switch',
            checked: false,
            disabled: true,
            onToggle: (checked) => Msg.ToggledDisabled({ checked }),
          }),
          renderToggleRow(h, {
            key: 'row-toggle',
            id: 'row-toggle',
            label: 'Auto start',
            description: 'Starts automatically',
            className: 'extra-row',
            checked: model.row,
            onToggle: (checked) => Msg.ToggledRow({ checked }),
          }),
          h.span.attr('data-testid', 'disabled-hits').children(String(model.disabledHits)),
        ),
    });

    const view = await mountEffectView(ToggleHarness, {});

    const miniSwitch = view.getByRole('switch', { name: 'Mini Switch' }) as HTMLButtonElement;
    expect(miniSwitch.getAttribute('data-size')).toBe('mini');
    expect(miniSwitch.getAttribute('aria-checked')).toBe('false');

    // Keyboard Space toggles switch on; Enter toggles switch off.
    expect(pressButtonKey(miniSwitch, ' ').defaultPrevented).toBe(false);
    await waitFor(() => expect(miniSwitch.getAttribute('aria-checked')).toBe('true'));
    expect(pressButtonKey(miniSwitch, 'Enter').defaultPrevented).toBe(false);
    await waitFor(() => expect(miniSwitch.getAttribute('aria-checked')).toBe('false'));

    // Disabled switch ignores clicks and keyboard events.
    const disabledSwitch = view.getByRole('switch', {
      name: 'Disabled Switch',
    }) as HTMLButtonElement;
    expect(disabledSwitch.getAttribute('data-size')).toBe('sm');
    expect(disabledSwitch.disabled).toBe(true);
    fireEvent.click(disabledSwitch);
    pressButtonKey(disabledSwitch, ' ');
    await flushDom();
    expect(view.getByTestId('disabled-hits').textContent).toBe('0');

    // Toggle row: clicking the label toggles the embedded switch; keyboard Space/Enter toggle it back.
    const rowLabel = must(view.container.querySelector('label[for="row-toggle"]'));
    expect(rowLabel.className).toContain('extra-row');
    const rowSwitch = must(view.container.querySelector<HTMLButtonElement>('#row-toggle'));
    expect(rowSwitch.getAttribute('data-size')).toBe('sm');
    expect(rowSwitch.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(rowLabel);
    await waitFor(() => expect(rowSwitch.getAttribute('aria-checked')).toBe('true'));
    pressButtonKey(rowSwitch, ' ');
    await waitFor(() => expect(rowSwitch.getAttribute('aria-checked')).toBe('false'));
    pressButtonKey(rowSwitch, 'Enter');
    await waitFor(() => expect(rowSwitch.getAttribute('aria-checked')).toBe('true'));
  });

  test('renderCheckboxRow renders checkmark svg only when checked, respects disabled, blocks Enter, and supports Space toggle', async () => {
    const Msg = UiSchema.TaggedEnum({
      Toggled: { checked: S.Boolean },
      DisabledToggled: { checked: S.Boolean },
    });

    const CheckboxHarness = Html.component({
      name: 'CheckboxHarness',
      props: S.Struct({}),
      model: S.Struct({ checked: S.Boolean, disabledHits: S.Number }),
      message: Msg,
    }).make({
      init: ($) => $.set({ checked: false, disabledHits: 0 }),
      update: {
        Toggled: ($, { checked }) => $.evolve({ checked }),
        DisabledToggled: ($) => $.evolve({ disabledHits: $.model.disabledHits + 1 }),
      },
      view: (h, model) =>
        h.div.children(
          renderCheckboxRow(h, {
            key: 'cb-active',
            id: 'cb-active',
            label: 'Enable legacy mode',
            checked: model.checked,
            disabled: false,
            onToggle: (checked) => Msg.Toggled({ checked }),
          }),
          renderCheckboxRow(h, {
            key: 'cb-disabled',
            id: 'cb-disabled',
            label: 'Locked option',
            checked: true,
            disabled: true,
            onToggle: (checked) => Msg.DisabledToggled({ checked }),
          }),
          h.span.attr('data-testid', 'cb-disabled-hits').children(String(model.disabledHits)),
        ),
    });

    const view = await mountEffectView(CheckboxHarness, {});

    const activeCb = must(view.container.querySelector<HTMLButtonElement>('#cb-active'));
    expect(activeCb.getAttribute('aria-checked')).toBe('false');
    expect(activeCb.querySelector('svg')).toBeNull();

    // Enter is cancelled by Checkbox and does NOT toggle.
    expect(pressButtonKey(activeCb, 'Enter').defaultPrevented).toBe(true);
    await flushDom();
    expect(activeCb.getAttribute('aria-checked')).toBe('false');

    // Space is NOT cancelled and toggles checkbox to checked -> renders checkmark <svg>.
    expect(pressButtonKey(activeCb, ' ').defaultPrevented).toBe(false);
    await waitFor(() => expect(activeCb.getAttribute('aria-checked')).toBe('true'));
    expect(activeCb.querySelector('svg path')).not.toBeNull();

    // Clicking toggles back to unchecked -> removes <svg>.
    fireEvent.click(activeCb);
    await waitFor(() => expect(activeCb.getAttribute('aria-checked')).toBe('false'));
    expect(activeCb.querySelector('svg')).toBeNull();

    // Disabled checkbox shows checkmark when checked=true and ignores interactions.
    const disabledCb = must(view.container.querySelector<HTMLButtonElement>('#cb-disabled'));
    expect(disabledCb.disabled).toBe(true);
    expect(disabledCb.querySelector('svg')).not.toBeNull();
    fireEvent.click(disabledCb);
    pressButtonKey(disabledCb, ' ');
    await flushDom();
    expect(view.getByTestId('cb-disabled-hits').textContent).toBe('0');
  });

  test('renderModal with busy=true blocks Escape cancel and disables close button', async () => {
    const Msg = UiSchema.TaggedEnum({ Closed: {} });
    let closes = 0;

    const ModalHarness = Html.component({
      name: 'ModalHarness',
      props: S.Struct({ busy: S.Boolean }),
      model: S.Struct({}),
      message: Msg,
    }).make({
      init: ($) => $.set({}),
      update: {
        Closed: ($) => {
          closes += 1;
          return $.model;
        },
      },
      view: (h) =>
        renderModal(h, {
          titleId: 'busy-modal-title',
          title: 'Busy Modal',
          closeLabel: 'Close Busy Modal',
          busy: h.props.busy,
          onClose: Msg.Closed(),
          body: [h.p.children('Working...')],
        }),
    });

    const view = await mountEffectView(ModalHarness, { busy: true });
    const dialog = must(view.container.querySelector('dialog'));
    const closeBtn = view.getByRole('button', { name: 'Close Busy Modal' }) as HTMLButtonElement;
    expect(closeBtn.disabled).toBe(true);

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    fireEvent.click(closeBtn);
    await flushDom();
    expect(closes).toBe(0);

    // Flipping busy=false re-enables close button and Escape cancel.
    await view.setProps({ busy: false });
    expect(closeBtn.disabled).toBe(false);
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    fireEvent.click(closeBtn);
    await flushDom();
    expect(closes).toBe(2);
  });

  test('RestoreDialogFocus skips restoring when another dialog[open] exists, restores explicit target, disqualifies invalid targets, and handles missing fallbacks', async () => {
    const Msg = UiSchema.TaggedEnum({ Closed: {} });

    const FocusModal = Html.component({
      name: 'FocusModal',
      props: S.Struct({
        open: S.Boolean,
        restoreFocusSelector: S.NullOr(S.String),
      }),
      model: S.Struct({}),
      message: Msg,
    }).make({
      init: ($) => $.set({}),
      update: { Closed: ($) => $.model },
      view: (h) =>
        h.div.children(
          h.props.open
            ? renderModal(h, {
                titleId: 'focus-modal-title',
                title: 'Focus Modal',
                closeLabel: 'Close Focus Modal',
                restoreFocusSelector: h.props.restoreFocusSelector ?? undefined,
                onClose: Msg.Closed(),
                body: [h.button.attr('id', 'inside-dialog-btn').children('Inside')],
              })
            : null,
        ),
    });

    // 1. Another dialog[open] present -> RestoreDialogFocus returns early without stealing focus.
    const opener = document.createElement('button');
    opener.textContent = 'Opener';
    const explicitTarget = document.createElement('button');
    explicitTarget.id = 'explicit-restore-target';
    const otherDialog = document.createElement('dialog');
    const otherBtn = document.createElement('button');
    otherBtn.textContent = 'Other Dialog Button';
    otherDialog.appendChild(otherBtn);
    document.body.append(opener, explicitTarget, otherDialog);

    opener.focus();
    const view1 = await mountEffectView(FocusModal, { open: true, restoreFocusSelector: null });
    otherDialog.showModal();
    otherBtn.focus();
    expect(document.activeElement).toBe(otherBtn);

    await view1.setProps({ open: false, restoreFocusSelector: null });
    expect(document.activeElement).toBe(otherBtn);
    otherDialog.close();
    await view1.unmount();

    // 2. Valid explicit restoreFocusSelector receives focus over opener.
    opener.focus();
    const viewExplicit = await mountEffectView(FocusModal, {
      open: true,
      restoreFocusSelector: '#explicit-restore-target',
    });
    await viewExplicit.setProps({
      open: false,
      restoreFocusSelector: '#explicit-restore-target',
    });
    expect(document.activeElement).toBe(explicitTarget);
    await viewExplicit.unmount();

    // 3. Disqualifying explicit targets: SVGElement (non-HTMLElement), documentElement, and element inside closing dialog -> falls back to opener.
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('id', 'svg-target');
    const fallbackBtn = document.createElement('button');
    fallbackBtn.setAttribute('data-fallback-focus', 'true');
    document.body.append(svg, fallbackBtn);

    for (const selector of ['#svg-target', 'html', '#inside-dialog-btn']) {
      opener.focus();
      const v = await mountEffectView(FocusModal, { open: true, restoreFocusSelector: selector });
      await v.setProps({ open: false, restoreFocusSelector: selector });
      expect(document.activeElement).toBe(opener);
      await v.unmount();
    }

    // 4. Disconnected opener (!element.isConnected) -> falls back to [data-fallback-focus].
    const tempOpener = document.createElement('button');
    document.body.appendChild(tempOpener);
    tempOpener.focus();
    const view3 = await mountEffectView(FocusModal, { open: true, restoreFocusSelector: null });
    tempOpener.remove();
    await view3.setProps({ open: false, restoreFocusSelector: null });
    expect(document.activeElement).toBe(fallbackBtn);
    await view3.unmount();

    // 5. All fallback targets missing -> safe no-op without throwing.
    opener.remove();
    explicitTarget.remove();
    fallbackBtn.remove();
    svg.remove();
    otherDialog.remove();
    document.documentElement.focus();
    const view4 = await mountEffectView(FocusModal, {
      open: true,
      restoreFocusSelector: '#nonexistent',
    });
    await expect(
      view4.setProps({ open: false, restoreFocusSelector: '#nonexistent' }),
    ).resolves.toBeUndefined();
    await view4.unmount();
  });
});

describe('chrome helpers (src/mainview/effect-app/chrome.ts)', () => {
  test('isWindowDragTarget handles non-Node EventTarget, interactive elements without no-drag, and nested drag inside no-drag', () => {
    // Non-Node EventTarget -> false
    expect(isWindowDragTarget(new EventTarget())).toBe(false);
    expect(isWindowDragTarget(window)).toBe(false);

    const dragContainer = document.createElement('div');
    dragContainer.setAttribute('data-window-drag', 'true');
    document.body.appendChild(dragContainer);

    const interactiveHtml = [
      '<button><span>btn</span></button>',
      '<a href="#"><span>link</span></a>',
      '<input type="text" />',
      '<textarea></textarea>',
      '<select><option>opt</option></select>',
      '<div role="button"><span>role-btn</span></div>',
      '<div contenteditable="true"><span>editable</span></div>',
    ];

    for (const html of interactiveHtml) {
      dragContainer.innerHTML = html;
      const interactive = must(dragContainer.firstElementChild);
      expect(isWindowDragTarget(interactive)).toBe(false);
      if (interactive.firstElementChild) {
        expect(isWindowDragTarget(interactive.firstElementChild)).toBe(false);
      }
    }

    // Nested [data-window-drag] inside [data-window-no-drag] returns true.
    const outerNoDrag = document.createElement('div');
    outerNoDrag.setAttribute('data-window-no-drag', 'true');
    const innerDrag = document.createElement('div');
    innerDrag.setAttribute('data-window-drag', 'true');
    const innerLabel = document.createElement('span');
    innerDrag.appendChild(innerLabel);
    outerNoDrag.appendChild(innerDrag);
    document.body.appendChild(outerNoDrag);

    expect(isWindowDragTarget(outerNoDrag)).toBe(false);
    expect(isWindowDragTarget(innerDrag)).toBe(true);
    expect(isWindowDragTarget(innerLabel)).toBe(true);
  });

  test('renderShell shows a status dot on the Updates nav tab for active update phases and hides it when idle, checking, restarting, or unsupported', async () => {
    const Msg = UiSchema.TaggedEnum({
      SelectTab: { tab: S.String },
      OpenSocialLink: { target: S.String },
    });

    const expectedColor: Partial<Record<(typeof UPDATE_PHASES)[number], string>> = {
      available: 'bg-mac-blue',
      downloading: 'bg-mac-blue',
      ready: 'bg-mac-green',
      error: 'bg-mac-red',
    };

    expect(UPDATE_PHASES).toHaveLength(7);
    for (const phase of UPDATE_PHASES) {
      const view = await renderView<typeof Msg.Type>((h) =>
        renderShell(h, {
          tab: 'overview',
          dirty: false,
          title: 'MCP Gateway',
          snapshot: toRedactedSnapshot(
            makeSnapshot({
              update: makeUpdateStatus({
                supported: true,
                phase,
                availableVersion: phase === 'available' || phase === 'ready' ? '1.2.3' : null,
              }),
            }),
          ),
          locale: 'en_US',
          socialLinksDisabled: false,
          gatewayToggle: null,
          children: h.div.children('Body'),
          dialogs: null,
          onSelectTab: (next) => Msg.SelectTab({ tab: next }),
          onOpenSocialLink: (target) => Msg.OpenSocialLink({ target }),
        }),
      );
      const dot = view.container.querySelector('[data-updates-dot]');
      const color = expectedColor[phase];
      if (color) {
        const resolvedDot = must(dot, `dot for ${phase}`);
        expect(resolvedDot.getAttribute('data-updates-dot')).toBe(phase);
        expect(resolvedDot.className).toContain(color);
        expect(isWindowDragTarget(resolvedDot)).toBe(false);
      } else {
        expect(dot).toBeNull();
      }
      await view.unmount();
    }

    // Unsupported builds never show an update dot even if phase were non-idle.
    const unsupView = await renderView<typeof Msg.Type>((h) =>
      renderShell(h, {
        tab: 'overview',
        dirty: false,
        title: 'MCP Gateway',
        snapshot: toRedactedSnapshot(
          makeSnapshot({
            update: makeUpdateStatus({ supported: false, phase: 'available' }),
          }),
        ),
        locale: 'en_US',
        socialLinksDisabled: false,
        gatewayToggle: null,
        children: h.div.children('Body'),
        dialogs: null,
        onSelectTab: (next) => Msg.SelectTab({ tab: next }),
        onOpenSocialLink: (target) => Msg.OpenSocialLink({ target }),
      }),
    );
    expect(unsupView.container.querySelector('[data-updates-dot]')).toBeNull();
    await unsupView.unmount();
  });

  test('renderUpdatesAction morphs a single header button across check -> download -> downloading -> relaunch -> restarting and hides when unsupported', async () => {
    const Msg = UiSchema.TaggedEnum({ Check: {}, Download: {}, Relaunch: {} });

    const renderAction = (
      updateState: ReturnType<typeof makeUpdateStatus> | undefined,
      disabled = false,
      showUpToDate?: boolean,
    ) => {
      const events: string[] = [];
      return renderView<typeof Msg.Type>(
        (h) =>
          h.div.children(
            renderUpdatesAction(h, {
              updateState,
              disabled,
              showUpToDate,
              locale: 'en_US',
              onCheck: Msg.Check(),
              onDownload: Msg.Download(),
              onRelaunch: Msg.Relaunch(),
            }),
          ),
        (m) => events.push(m._tag),
      ).then((view) => ({ view, events }));
    };

    const undef = await renderAction(undefined);
    expect(undef.view.container.querySelector('[data-updates-action]')).toBeNull();
    await undef.view.unmount();

    const unsup = await renderAction(makeUpdateStatus({ supported: false }));
    const unsupBtn = must(
      unsup.view.container.querySelector<HTMLButtonElement>('[data-updates-action]'),
      'unsupported button',
    );
    expect(unsupBtn.textContent).toBe(t('updates.check'));
    expect(unsupBtn.disabled).toBe(true);
    expect(unsupBtn.getAttribute('data-phase')).toBe('unsupported');
    expect(unsup.view.container.querySelector('[role="status"]')?.className).toBe('sr-only');
    await unsup.view.unmount();

    const cases = [
      {
        status: makeUpdateStatus({ phase: 'idle', checkedAt: null }),
        label: t('updates.check'),
        note: null,
        disabled: false,
        event: 'Check',
      },
      {
        status: makeUpdateStatus({ phase: 'idle', checkedAt: '2026-12-05T08:00:00Z' }),
        label: t('updates.check'),
        note: t('updates.status.upToDate'),
        disabled: false,
        event: 'Check',
      },
      {
        status: makeUpdateStatus({ phase: 'checking' }),
        label: t('updates.checkingButton'),
        note: null,
        disabled: true,
        event: null,
      },
      {
        status: makeUpdateStatus({ phase: 'available', availableVersion: '1.3.0' }),
        label: t('updates.downloadButton'),
        note: t('updates.status.availableVersion', { version: '1.3.0' }),
        disabled: false,
        event: 'Download',
      },
      {
        status: makeUpdateStatus({
          phase: 'downloading',
          availableVersion: '1.3.0',
          progressPercent: 45,
          downloadedBytes: 512 * 1024,
          totalBytes: 2 * 1024 * 1024,
        }),
        label: t('updates.downloadingButton'),
        note: t('updates.status.downloadingVersion', { version: '1.3.0' }),
        disabled: true,
        event: null,
      },
      {
        status: makeUpdateStatus({
          phase: 'ready',
          availableVersion: '1.3.0',
          progressPercent: 100,
        }),
        label: t('updates.relaunchButton'),
        note: t('updates.status.readyVersion', { version: '1.3.0' }),
        disabled: false,
        event: 'Relaunch',
      },
      {
        status: makeUpdateStatus({ phase: 'restarting' }),
        label: t('updates.restartingButton'),
        note: t('updates.status.restarting'),
        disabled: true,
        event: null,
      },
      {
        status: makeUpdateStatus({ phase: 'error', error: 'Offline' }),
        label: t('updates.check'),
        note: 'Offline',
        disabled: false,
        event: 'Check',
      },
    ] as const;

    for (const c of cases) {
      const { view, events } = await renderAction(c.status);
      const btn = must(
        view.container.querySelector<HTMLButtonElement>('[data-updates-action]'),
        c.status.phase,
      );
      expect(btn.textContent).toBe(c.label);
      expect(btn.disabled).toBe(c.disabled);
      expect(btn.parentElement?.className).toContain('items-center');
      const statusEl = must(view.container.querySelector('[role="status"]'), 'role=status');
      if (c.note) {
        expect(statusEl.textContent).toBe(c.note);
        expect(statusEl.className).toContain('text-center');
        if (c.status.phase === 'error') {
          expect(statusEl.className).toContain('text-mac-red-ink');
        }
      } else {
        expect(statusEl.className).toBe('sr-only');
        expect(statusEl.textContent).toBe('');
      }
      if (c.event) {
        fireEvent.click(btn);
        await flushDom();
        expect(events).toEqual([c.event]);
      }
      await view.unmount();
    }

    // Transient up-to-date note hides when showUpToDate is false.
    const hiddenUpToDate = await renderAction(
      makeUpdateStatus({ phase: 'idle', checkedAt: '2026-12-05T08:00:00Z' }),
      false,
      false,
    );
    const hiddenStatus = must(
      hiddenUpToDate.view.container.querySelector('[role="status"]'),
      'hidden role=status',
    );
    expect(hiddenStatus.className).toBe('sr-only');
    expect(hiddenStatus.textContent).toBe('');
    await hiddenUpToDate.view.unmount();
  });

  test('renderGatewayToggle covers undefined gateway, dirty/configError blocking, KeyUnavailable allowed, running always enabled, configurationLocked, and sr-only status', async () => {
    const Msg = UiSchema.TaggedEnum({ Start: {}, Stop: {} });
    const baseGw = toRedactedSnapshot(makeSnapshot()).gateway;

    const renderToggle = (opts: {
      gateway: GatewaySnapshotRedacted | undefined;
      dirty?: boolean;
      configurationLocked?: boolean;
    }) => {
      const events: string[] = [];
      return renderView<typeof Msg.Type>(
        (h) =>
          h.div.children(
            renderGatewayToggle(h, {
              gateway: opts.gateway,
              dirty: opts.dirty ?? false,
              configurationLocked: opts.configurationLocked ?? false,
              locale: 'en_US',
              onStart: Msg.Start(),
              onStop: Msg.Stop(),
            }),
          ),
        (m) => events.push(m._tag),
      ).then((view) => ({ view, events }));
    };

    // 1. gateway: undefined -> stopped, Start enabled
    const t1 = await renderToggle({ gateway: undefined });
    expect(t1.view.getByRole('status').textContent).toBe(t('common.gatewayStopped'));
    const startBtn1 = t1.view.getByRole('button', {
      name: t('common.startGateway'),
    }) as HTMLButtonElement;
    expect(startBtn1.disabled).toBe(false);
    expect(startBtn1.parentElement?.getAttribute('title')).toBeNull();
    fireEvent.click(startBtn1);
    await flushDom();
    expect(t1.events).toEqual(['Start']);
    await t1.view.unmount();

    // 2. !running && dirty -> disabled with toggle.saveFirst
    const t2 = await renderToggle({ gateway: baseGw, dirty: true });
    const btn2 = t2.view.getByRole('button', {
      name: t('common.startGateway'),
    }) as HTMLButtonElement;
    expect(btn2.disabled).toBe(true);
    expect(btn2.parentElement?.getAttribute('title')).toBe(t('toggle.saveFirst'));
    await t2.view.unmount();

    // 3. !running && InvalidConfig -> disabled with toggle.repairFirst
    const t3 = await renderToggle({
      gateway: {
        ...baseGw,
        configError: { occurrenceId: 'e1', code: 'InvalidConfig', message: 'Bad' },
      },
    });
    const btn3 = t3.view.getByRole('button', {
      name: t('common.startGateway'),
    }) as HTMLButtonElement;
    expect(btn3.disabled).toBe(true);
    expect(btn3.parentElement?.getAttribute('title')).toBe(t('toggle.repairFirst'));
    await t3.view.unmount();

    // 4. !running && KeyUnavailable -> NOT blocked
    const t4 = await renderToggle({
      gateway: {
        ...baseGw,
        configError: { occurrenceId: 'e2', code: 'KeyUnavailable', message: 'Locked' },
      },
    });
    const btn4 = t4.view.getByRole('button', {
      name: t('common.startGateway'),
    }) as HTMLButtonElement;
    expect(btn4.disabled).toBe(false);
    expect(btn4.parentElement?.getAttribute('title')).toBeNull();
    fireEvent.click(btn4);
    await flushDom();
    expect(t4.events).toEqual(['Start']);
    await t4.view.unmount();

    // 5. running && (dirty || configError) -> Stop stays enabled
    const t5 = await renderToggle({
      gateway: {
        ...baseGw,
        running: true,
        configError: { occurrenceId: 'e3', code: 'InvalidConfig', message: 'Bad' },
      },
      dirty: true,
    });
    expect(t5.view.getByRole('status').textContent).toBe(t('common.gatewayRunning'));
    const btn5 = t5.view.getByRole('button', {
      name: t('common.stopGateway'),
    }) as HTMLButtonElement;
    expect(btn5.disabled).toBe(false);
    expect(btn5.parentElement?.getAttribute('title')).toBeNull();
    fireEvent.click(btn5);
    await flushDom();
    expect(t5.events).toEqual(['Stop']);
    await t5.view.unmount();

    // 6. configurationLocked -> disabled and suppresses title tooltip
    const t6 = await renderToggle({ gateway: baseGw, dirty: true, configurationLocked: true });
    const btn6 = t6.view.getByRole('button', {
      name: t('common.startGateway'),
    }) as HTMLButtonElement;
    expect(btn6.disabled).toBe(true);
    expect(btn6.parentElement?.getAttribute('title')).toBeNull();
    await t6.view.unmount();
  });

  test('renderConfigBlockerBar handles null, KeySetupFailed raw message, stale reset, precedence, and disabled', async () => {
    const Msg = UiSchema.TaggedEnum({ OpenRaw: {}, ReloadDisk: {} });

    const renderBar = (opts: {
      configError: VisibleErrorValue | null | undefined;
      stale: boolean;
      disabled?: boolean;
    }) => {
      const events: string[] = [];
      return renderView<typeof Msg.Type>(
        (h) =>
          h.div.children(
            renderConfigBlockerBar(h, {
              configError: opts.configError,
              stale: opts.stale,
              disabled: opts.disabled,
              locale: 'en_US',
              onOpenRawConfig: Msg.OpenRaw(),
              onReloadFromDisk: Msg.ReloadDisk(),
            }),
          ),
        (m) => events.push(m._tag),
      ).then((view) => ({ view, events }));
    };

    // 1. Neither error nor stale -> null
    const b1 = await renderBar({ configError: null, stale: false });
    expect(b1.view.queryByRole('alert')).toBeNull();
    await b1.view.unmount();

    // 2. KeySetupFailed shows raw configError.message without wrapper prefix
    const b2 = await renderBar({
      configError: {
        occurrenceId: 'k1',
        code: 'KeySetupFailed',
        message: 'Keychain helper denied access',
      },
      stale: false,
    });
    expect(b2.view.getByRole('alert').textContent).toContain('Keychain helper denied access');
    expect(b2.view.getByRole('alert').textContent).not.toContain(
      t('banners.configUnavailable', { message: '' }).trim(),
    );
    fireEvent.click(b2.view.getByRole('button', { name: t('raw.title') }));
    await flushDom();
    expect(b2.events).toEqual(['OpenRaw']);
    await b2.view.unmount();

    // 3. stale=true shows banners.stale and raw.reset firing onReloadFromDisk
    const b3 = await renderBar({ configError: null, stale: true });
    expect(b3.view.getByRole('alert').textContent).toContain(t('banners.stale'));
    fireEvent.click(b3.view.getByRole('button', { name: t('raw.reset') }));
    await flushDom();
    expect(b3.events).toEqual(['ReloadDisk']);
    await b3.view.unmount();

    // 4. Both configError and stale -> configError takes precedence; disabled=true disables button
    const b4 = await renderBar({
      configError: { occurrenceId: 'c1', code: 'InvalidConfig', message: 'Duplicate key' },
      stale: true,
      disabled: true,
    });
    expect(b4.view.getByRole('alert').textContent).toContain(
      t('banners.configUnavailable', { message: 'Duplicate key' }),
    );
    const btn4 = b4.view.getByRole('button', { name: t('raw.title') }) as HTMLButtonElement;
    expect(btn4.disabled).toBe(true);
    await b4.view.unmount();
  });

  test('renderShell renders sidebar footer links and version without network notice or .led, flex-col on logs/config tabs, tab selection, social links, and the unsaved dot', async () => {
    const Msg = UiSchema.TaggedEnum({
      SelectTab: { tab: S.String },
      OpenSocialLink: { target: S.String },
    });

    const networkKeys = [
      'shell.network.loopback',
      'shell.network.loopbackDetail',
      'shell.network.lan',
      'shell.network.lanDetail',
      'shell.network.tailscale',
      'shell.network.tunnel',
      'shell.network.tunneledDetail',
      'shell.network.unavailable',
      'shell.network.unavailableDetail',
    ] as const;

    const expectNoNetworkNotice = (container: HTMLElement) => {
      const footerCard = must(
        container.querySelector('.sidebar-footer-card'),
        '.sidebar-footer-card',
      );
      expect(container.querySelector('.led')).toBeNull();
      expect(footerCard.querySelector('.led')).toBeNull();
      expect(footerCard.querySelectorAll('button')).toHaveLength(4);
      for (const key of networkKeys) {
        expect(container.textContent).not.toContain(t(key));
      }
    };

    const renderShellCase = (
      tab: Tab,
      snapshot: AppSnapshotRedacted | null,
      socialLinksDisabled = false,
      dirty = false,
    ) => {
      const selected: string[] = [];
      const socialLinks: string[] = [];
      return renderView<typeof Msg.Type>(
        (h) =>
          renderShell(h, {
            tab,
            dirty,
            title: 'MCP Gateway',
            snapshot,
            locale: 'en_US',
            socialLinksDisabled,
            gatewayToggle: null,
            children: h.div.children('Body'),
            dialogs: null,
            onSelectTab: (next) => Msg.SelectTab({ tab: next }),
            onOpenSocialLink: (target) => Msg.OpenSocialLink({ target }),
          }),
        (m) => {
          if (m._tag === 'SelectTab') selected.push(m.tab);
          else socialLinks.push(m.target);
        },
      ).then((view) => ({ view, selected, socialLinks }));
    };

    // Snapshot null -> footer renders only the 4 project links, no version, no .led, no network strings
    const nullSnapRes = await renderShellCase('overview', null);
    expectNoNetworkNotice(nullSnapRes.view.container);
    expect(nullSnapRes.view.queryByText(/^v\d+\.\d+\.\d+$/)).toBeNull();
    fireEvent.click(nullSnapRes.view.getByRole('button', { name: t('shell.tab.logs') }));
    await flushDom();
    expect(nullSnapRes.selected).toEqual(['logs']);
    await nullSnapRes.view.unmount();

    const unavailRes = await renderShellCase(
      'overview',
      toRedactedSnapshot(
        makeSnapshot({
          gateway: { network: null, running: false },
          update: { installedVersion: null },
        }),
      ),
      true,
    );
    expectNoNetworkNotice(unavailRes.view.container);
    expect(unavailRes.view.queryByText(/^v\d+\.\d+\.\d+$/)).toBeNull();
    const disabledGroup = unavailRes.view.getByRole('group', { name: t('shell.projectLinks') });
    expect(disabledGroup.getAttribute('data-window-no-drag')).toBe('true');
    for (const key of [
      'shell.linkLabel.docs',
      'shell.linkLabel.github',
      'shell.linkLabel.x',
      'shell.linkLabel.issues',
    ] as const) {
      const btn = unavailRes.view.getByRole('button', { name: t(key) }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    }
    await unavailRes.view.unmount();

    const socialRes = await renderShellCase(
      'overview',
      toRedactedSnapshot(makeSnapshot({ update: { installedVersion: '1.2.3' } })),
    );
    const socialCard = must(
      socialRes.view.container.querySelector('.sidebar-footer-card'),
      '.sidebar-footer-card',
    );
    expectNoNetworkNotice(socialRes.view.container);
    const versionEl = socialRes.view.getByText('v1.2.3');
    expect(socialCard.contains(versionEl)).toBe(true);
    expect(
      must(socialCard.querySelector('.sidebar-social-links')?.parentElement).contains(versionEl),
    ).toBe(true);
    expect(must(socialCard.querySelector('.sidebar-social-links')).contains(versionEl)).toBe(false);
    for (const [labelKey, titleKey, expected] of [
      ['shell.linkLabel.docs', 'shell.link.docs', 'docs'],
      ['shell.linkLabel.github', 'shell.link.github', 'github'],
      ['shell.linkLabel.x', 'shell.link.x', 'x'],
      ['shell.linkLabel.issues', 'shell.link.issues', 'issues'],
    ] as const) {
      const btn = socialRes.view.getByRole('button', { name: t(labelKey) });
      expect(btn.getAttribute('title')).toBe(t(titleKey));
      fireEvent.click(btn);
      await flushDom();
      expect(socialRes.socialLinks.at(-1)).toBe(expected);
    }
    expect(socialRes.socialLinks).toEqual(['docs', 'github', 'x', 'issues']);
    await socialRes.view.unmount();

    const tabCases: Array<{ tab: Tab; network: 'lan' | 'tailscale' | 'tunnel'; running: boolean }> =
      [
        { tab: 'overview', network: 'lan', running: true },
        { tab: 'logs', network: 'tailscale', running: false },
        { tab: 'settings', network: 'tunnel', running: true },
      ];

    for (const c of tabCases) {
      const snap = toRedactedSnapshot(
        makeSnapshot({ gateway: { network: c.network, running: c.running } }),
      );
      const { view } = await renderShellCase(c.tab, snap);

      expectNoNetworkNotice(view.container);

      const main = must(view.container.querySelector('main'));
      expect(main.getAttribute('data-tab')).toBe(c.tab);
      if (c.tab === 'logs') {
        expect(main.className).toContain('flex flex-col');
      } else {
        expect(main.className).not.toContain('flex flex-col');
      }

      await view.unmount();
    }

    const configRes = await renderShellCase(
      'config',
      toRedactedSnapshot(makeSnapshot({ gateway: { running: true } })),
      false,
      true,
    );
    const configMain = must(configRes.view.container.querySelector('main'));
    expect(configMain.getAttribute('data-tab')).toBe('config');
    expect(configMain.className).toContain('flex flex-col');
    const configNavBtn = configRes.view.getByRole('button', {
      name: new RegExp(t('shell.tab.config')),
    });
    expect(must(configNavBtn.querySelector('.sr-only')).textContent).toBe(
      t('shell.unsavedChanges'),
    );
    const dirtyDot = must(configNavBtn.querySelector('.bg-mac-orange'));
    expect(dirtyDot.getAttribute('title')).toBe(t('shell.unsavedChanges'));
    await configRes.view.unmount();

    const cleanConfigRes = await renderShellCase(
      'config',
      toRedactedSnapshot(makeSnapshot()),
      false,
      false,
    );
    expect(
      cleanConfigRes.view
        .getByRole('button', { name: t('shell.tab.config') })
        .querySelector('.bg-mac-orange'),
    ).toBeNull();
    await cleanConfigRes.view.unmount();
  });

  test('renderShell enforces full-height sidebar and titlebar drag boundaries, aria-hidden nav SVG icons, and isWindowDragTarget DOM rules', async () => {
    const Msg = UiSchema.TaggedEnum({
      SelectTab: { tab: S.String },
      OpenSocialLink: { target: S.String },
    });

    const view = await renderView<typeof Msg.Type>((h) =>
      renderShell(h, {
        tab: 'overview',
        dirty: true,
        title: 'MCP Gateway',
        snapshot: toRedactedSnapshot(
          makeSnapshot({
            update: { supported: true, phase: 'available', availableVersion: '1.2.0' },
          }),
        ),
        locale: 'en_US',
        socialLinksDisabled: false,
        gatewayToggle: null,
        children: h.div.children('Body'),
        dialogs: null,
        onSelectTab: (next) => Msg.SelectTab({ tab: next }),
        onOpenSocialLink: (target) => Msg.OpenSocialLink({ target }),
      }),
    );

    const titlebar = must(view.container.querySelector('.window-titlebar'), '.window-titlebar');
    const titlebarTokens = titlebar.className.split(/\s+/);
    expect(titlebarTokens).toContain('left-[248px]');
    expect(titlebarTokens).toContain('right-0');
    expect(titlebarTokens).toContain('top-0');
    expect(titlebar.getAttribute('data-window-drag')).toBe('true');

    const sidebar = must(view.container.querySelector('aside.sidebar'), 'aside.sidebar');
    const sidebarTokens = sidebar.className.split(/\s+/);
    expect(sidebarTokens).toContain('top-0');
    expect(sidebarTokens).toContain('bottom-0');
    expect(sidebarTokens).toContain('left-0');
    expect(sidebar.getAttribute('data-window-drag')).toBe('true');

    const brand = must(view.container.querySelector('.brand'), '.brand');
    expect(isWindowDragTarget(titlebar)).toBe(true);
    expect(isWindowDragTarget(sidebar)).toBe(true);
    expect(isWindowDragTarget(brand)).toBe(true);

    const nav = view.getByRole('navigation', { name: t('shell.mainNavigation') });
    const navButtons = Array.from(nav.querySelectorAll('button'));
    expect(navButtons).toHaveLength(5);
    for (const key of [
      'shell.tab.overview',
      'shell.tab.settings',
      'shell.tab.config',
      'shell.tab.logs',
      'shell.tab.updates',
    ] as const) {
      const btn = navButtons.find((b) => b.textContent?.includes(t(key)));
      const resolvedBtn = must(btn, key);
      const svg = must(resolvedBtn.querySelector('svg[aria-hidden="true"]'), `${key} svg`);
      const firstPath = must(svg.querySelector('path'), `${key} svg path`);
      const labelSpan = must(resolvedBtn.querySelector('span.truncate'), `${key} label span`);

      expect(isWindowDragTarget(resolvedBtn)).toBe(false);
      expect(isWindowDragTarget(svg)).toBe(false);
      expect(isWindowDragTarget(firstPath)).toBe(false);
      expect(isWindowDragTarget(labelSpan)).toBe(false);
    }

    const dirtyDot = must(nav.querySelector('.bg-mac-orange'), 'dirty dot');
    expect(isWindowDragTarget(dirtyDot)).toBe(false);

    const updatesDot = must(nav.querySelector('[data-updates-dot="available"]'), 'updates dot');
    expect(isWindowDragTarget(updatesDot)).toBe(false);
    expect(view.container.querySelector('[data-sidebar-version-updates]')).toBeNull();

    const footerCard = must(
      view.container.querySelector('.sidebar-footer-card'),
      '.sidebar-footer-card',
    );
    expect(footerCard.querySelector('.led')).toBeNull();
    const footerInner = must(footerCard.firstElementChild, 'footer inner wrapper');
    expect(isWindowDragTarget(footerCard)).toBe(true);
    expect(isWindowDragTarget(footerInner)).toBe(true);

    const versionLabel = view.getByText('v0.9.0');
    const versionRow = must(versionLabel.parentElement, 'version row');
    expect(isWindowDragTarget(versionRow)).toBe(true);
    expect(isWindowDragTarget(versionLabel)).toBe(true);

    const socialGroup = must(
      footerCard.querySelector('.sidebar-social-links'),
      '.sidebar-social-links',
    );
    expect(isWindowDragTarget(socialGroup)).toBe(false);
    expect(socialGroup.contains(versionRow)).toBe(false);

    const socialButtons = Array.from(socialGroup.querySelectorAll('button'));
    expect(socialButtons).toHaveLength(4);
    for (const btn of socialButtons) {
      const svg = must(btn.querySelector('svg[aria-hidden="true"]'), 'social link svg');
      const labelSpan = must(btn.querySelector('span.truncate'), 'social link label');
      expect(isWindowDragTarget(btn)).toBe(false);
      expect(isWindowDragTarget(svg)).toBe(false);
      expect(isWindowDragTarget(labelSpan)).toBe(false);
    }

    await view.unmount();
  });
});
