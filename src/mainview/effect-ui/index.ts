import { Mount, type View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { Checkbox, Switch } from '@effect/ui-kit';
import { Effect, Schema, Stream } from 'effect';

interface IconObj {
  readonly d: string;
  readonly size?: string;
  readonly strokeWidth?: string;
  readonly slot?: string;
  readonly filled?: boolean;
}
type IconSpec = string | IconObj;

// Pipe-separated SVG path strings; split into individual <path> elements when rendered.
const ICONS = {
  x: 'M18 6 6 18|m6 6 12 12',
  chevronsUpDown: {
    d: 'm7 15 5 5 5-5|m7 9 5-5 5 5',
    size: 'pointer-events-none absolute top-1/2 right-2 size-3 -translate-y-1/2 text-mac-label group-data-[size=sm]/native-select:size-2.5',
    strokeWidth: '2.5',
    slot: 'native-select-icon',
  },
  circleHelp:
    'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z|M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3|M12 17h.01',
  copy: 'M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z|M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2',
  check: 'M20 6 9 17l-5-5',
  loader: { d: 'M21 12a9 9 0 1 1-6.219-8.56', size: 'size-3.5 motion-safe:animate-spin' },
  play: 'M6 4.8a1.2 1.2 0 0 1 1.82-1.03l11.4 6.84a1.2 1.2 0 0 1 0 2.06l-11.4 6.84A1.2 1.2 0 0 1 6 18.48Z',
  square: 'M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z',
  plugZap:
    'M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z|m2 22 3-3|M7.5 13.5 10 11|M10.5 16.5 13 14|m18 3-4 4h6l-4 4',
  pencil:
    'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z|m15 5 4 4',
  trash:
    'M3 6h18|M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6|M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2|M10 11v6|M14 11v6',
  eraser:
    'M21 21H8a2 2 0 0 1-1.42-.587l-3.994-3.999a2 2 0 0 1 0-2.828l10-10a2 2 0 0 1 2.829 0l5.999 6a2 2 0 0 1 0 2.828L12.834 21|m5.082 11.09 8.828 8.828',
  code2: { d: 'm18 16 4-4-4-4|m6 8-4 4 4 4|m14.5 4-5 16', size: 'size-6' },
  server: {
    d: 'M4 2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z|M4 14h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2Z|M6 6h.01|M6 18h.01',
    size: 'size-6',
  },
  eye: {
    d: 'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0|M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    size: 'size-4',
  },
  eyeOff: {
    d: 'M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49|M14.084 14.158a3 3 0 0 1-4.242-4.242|M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143|m2 2 20 20',
    size: 'size-4',
  },
  lock: 'M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z|M7 11V7a5 5 0 0 1 10 0v4',
  plus: { d: 'M5 12h14|M12 5v14', size: 'size-4' },
  minus: 'M5 12h14',
  alertTriangle: {
    d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3|M12 9v4|M12 17h.01',
    size: 'size-4 shrink-0 text-mac-red-ink',
  },
  chevronRight: { d: 'm9 18 6-6-6-6', size: 'size-4 raw-chevron' },
  network: {
    d: 'M17 16h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Z|M3 16h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Z|M10 2h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z|M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3|M12 12V8',
    size: 'size-[18px]',
  },
  activity: {
    d: 'M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2',
    size: 'size-[22px]',
  },
  bookOpen: {
    d: 'M12 7v14|M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z',
    size: 'size-4',
  },
  bug: {
    d: 'm8 2 1.88 1.88|M14.12 3.88 16 2|M9 7.13V6a3 3 0 1 1 6 0v1.13|M12 20v-9|M14 7a4 4 0 0 1 4 4v3a6 6 0 0 1-12 0v-3a4 4 0 0 1 4-4z|M3 5a4 4 0 0 0 3.55 3.97|M21 5a4 4 0 0 1-3.55 3.97|M6 13H2|M22 13h-4|M3 21a4 4 0 0 1 3.81-4|M21 21a4 4 0 0 0-3.81-4',
    size: 'size-4',
  },
  layoutGrid: {
    d: 'M3 3h7v7H3z|M14 3h7v7h-7z|M14 14h7v7h-7z|M3 14h7v7H3z',
    size: 'size-4',
  },
  info: {
    d: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z|M12 16v-4|M12 8h.01',
    size: 'size-4',
  },
  slidersHorizontal: {
    d: 'M21 4h-7|M10 4H3|M21 12h-9|M8 12H3|M21 20h-5|M12 20H3|M14 2v4|M8 10v4|M16 18v4',
    size: 'size-4',
  },
  fileCode: {
    d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z|M14 2v6h6|m10 13-2 2 2 2|m14 17 2-2-2-2',
    size: 'size-4',
  },
  scrollText: {
    d: 'M15 12h-5|M15 8h-5|M19 17V5a2 2 0 0 0-2-2H4|M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3',
    size: 'size-4',
  },
  arrowDownCircle: {
    d: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z|M12 8v8|m8 12 4 4 4-4',
    size: 'size-4',
  },
  // Brand marks: Simple Icons (https://simpleicons.org), CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/).
  github: {
    d: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
    size: 'size-[15px]',
    filled: true,
  },
  xBrand: {
    d: 'M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z',
    size: 'size-3.5',
    filled: true,
  },
} as const satisfies Record<string, IconSpec>;

export type IconName = keyof typeof ICONS;

export const icon = <M>(h: Html.H<M>, name: IconName, sizeClass?: string) => {
  const raw: IconSpec = ICONS[name];
  const spec: IconObj = typeof raw === 'string' ? { d: raw } : raw;
  return h.svg
    .class(sizeClass ?? spec.size ?? 'size-3.5')
    .attrs({
      viewBox: '0 0 24 24',
      fill: spec.filled ? 'currentColor' : 'none',
      ...(spec.filled
        ? {}
        : {
            stroke: 'currentColor',
            'stroke-width': spec.strokeWidth ?? '2',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          }),
      'aria-hidden': 'true',
      ...(spec.slot ? { 'data-slot': spec.slot } : {}),
    })
    .children(...spec.d.split('|').map((d) => h.path.attr('d', d)));
};

export type ButtonVariant = 'default' | 'secondary' | 'ghost' | 'link';
export type ButtonSize = 'lg' | 'xl' | 'icon' | 'icon-lg';
export type AlertKind = 'error' | 'warning' | 'success';
export interface SelectOptionItem {
  readonly value: string;
  readonly label: string;
  readonly lang?: string;
}

export const PANEL_CLASSES = 'rounded-mac-group border border-mac-border bg-mac-content';
export const INLINE_ERROR_CLASSES = 'mt-1 text-[12px] leading-[1.5] text-mac-red-ink select-text';
export const DIALOG_INTRO_CLASSES = 'mb-5 text-[13px] leading-[1.6] text-mac-label-secondary';
export const DIALOG_ACTIONS_CLASSES =
  'mt-5 flex justify-end gap-2 border-t border-mac-separator pt-4';
export const INPUT_CLASSES =
  'h-9 w-full min-w-0 rounded-[6px] bg-mac-field px-2 text-mac-body font-medium text-mac-label shadow-[0_0_0_1px_var(--mac-field-border)] transition-[box-shadow] outline-none selection:bg-mac-accent/30 file:inline-flex file:h-5 file:border-0 file:bg-transparent file:text-mac-body file:font-medium file:text-mac-label placeholder:font-normal placeholder:text-mac-label-tertiary disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 focus-visible:shadow-[0_0_0_1px_var(--mac-field-border),0_0_0_3.5px_color-mix(in_srgb,var(--mac-accent)_50%,transparent),inset_0_0_0_1px_color-mix(in_srgb,var(--mac-accent)_50%,transparent)] aria-invalid:shadow-[0_0_0_3.5px_color-mix(in_srgb,var(--mac-red)_50%,transparent)]';

const BUTTON_BASE =
  'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 font-medium whitespace-nowrap select-none transition-[background-color,color,opacity,filter] outline-none focus-visible:mac-focus-ring disabled:pointer-events-none data-disabled:pointer-events-none aria-invalid:mac-focus-ring [&_svg]:pointer-events-none [&_svg]:shrink-0';
const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  default:
    'bg-mac-accent text-mac-accent-foreground hover:brightness-110 active:brightness-90 disabled:opacity-45',
  secondary:
    'bg-mac-control text-mac-label hover:bg-mac-control-hover active:bg-mac-control-pressed disabled:bg-mac-control-disabled disabled:text-mac-label-tertiary',
  ghost:
    'text-mac-label hover:bg-mac-fill-secondary active:bg-mac-control-pressed disabled:text-mac-label-tertiary',
  link: 'h-auto px-0 text-mac-link underline-offset-2 hover:underline disabled:opacity-45',
};
const BUTTON_SIZES: Record<ButtonSize, string> = {
  lg: "h-7 rounded-full px-4 text-mac-body [&_svg:not([class*='size-'])]:size-4",
  xl: "h-9 rounded-full px-4 text-mac-body [&_svg:not([class*='size-'])]:size-4",
  icon: "size-6 rounded-[6px] [&_svg:not([class*='size-'])]:size-3.5",
  'icon-lg': "size-7 rounded-full [&_svg:not([class*='size-'])]:size-4",
};
const ALERT_BASE =
  "group/alert relative mb-4 flex w-full items-center gap-2.5 rounded-[10px] px-3 py-2.5 text-left text-mac-body text-mac-label *:[svg:not([class*='size-'])]:size-4";
const ALERT_VARIANTS: Record<AlertKind, string> = {
  error:
    'bg-mac-red/8 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--mac-red)_30%,transparent)] *:[svg]:text-current',
  warning:
    'bg-mac-yellow/12 text-mac-label shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--mac-yellow)_35%,transparent)] *:[svg]:text-mac-orange',
  success:
    'bg-mac-fill-quaternary text-mac-label shadow-[inset_0_0_0_1px_var(--mac-border)] *:[svg]:text-mac-blue',
};
const LABEL_BASE_CLASSES =
  'flex items-center gap-1.5 text-mac-body leading-none font-normal text-mac-label select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50';
const SELECT_CLASSES =
  'h-9 w-full min-w-0 cursor-default appearance-none rounded-lg bg-mac-control py-0 pr-7 pl-3 text-mac-body font-medium text-mac-label outline-none select-none focus-visible:mac-focus-ring active:bg-mac-control-pressed disabled:pointer-events-none aria-invalid:mac-focus-ring data-[size=md]:h-7 data-[size=md]:rounded-mac-control data-[size=sm]:h-5 data-[size=sm]:rounded-[5px] data-[size=sm]:pl-2.5 data-[size=sm]:text-mac-subheadline';
const SWITCH_ROOT_CLASSES =
  'peer group/switch inline-flex shrink-0 items-center rounded-full transition-colors outline-none focus-visible:mac-focus-ring data-disabled:cursor-not-allowed data-disabled:opacity-40 data-[size=mini]:h-4 data-[size=mini]:w-9 data-[size=mini]:px-[1.5px] data-[size=sm]:h-5 data-[size=sm]:w-11 data-[size=sm]:px-0.5 data-checked:bg-mac-accent data-unchecked:bg-black/8.5 dark:data-unchecked:bg-white/8.5 group-data-inactive/window:data-checked:bg-black/14 dark:group-data-inactive/window:data-checked:bg-white/13';
const SWITCH_THUMB_CLASSES =
  'pointer-events-none block rounded-full bg-white shadow-[0_3px_36px_rgb(0_0_0/0.05),0_0_0_0.5px_rgb(0_0_0/0.04),0_1px_2px_rgb(0_0_0/0.12)] transition-transform duration-200 dark:shadow-none dark:group-data-inactive/window:bg-[#e2e2e2] group-data-[size=mini]/switch:h-3.25 group-data-[size=mini]/switch:w-5.25 group-data-[size=sm]/switch:h-4 group-data-[size=sm]/switch:w-6.5 data-unchecked:translate-x-0 group-data-[size=mini]/switch:data-checked:translate-x-3 group-data-[size=sm]/switch:data-checked:translate-x-3.5 rtl:group-data-[size=mini]/switch:data-checked:-translate-x-3 rtl:group-data-[size=sm]/switch:data-checked:-translate-x-3.5';
const CHECKBOX_ROOT_CLASSES =
  'peer group/checkbox size-4 shrink-0 rounded-[5.5px] bg-mac-fill-primary text-white outline-none focus-visible:mac-focus-ring active:bg-black/19 data-disabled:cursor-not-allowed data-disabled:opacity-40 aria-invalid:mac-focus-ring data-checked:bg-mac-accent data-indeterminate:bg-mac-accent dark:active:bg-white/19 group-data-[inactive]/window:data-checked:bg-black/14 group-data-[inactive]/window:data-checked:text-black/70 group-data-[inactive]/window:data-indeterminate:bg-black/14 group-data-[inactive]/window:data-indeterminate:text-black/70 dark:group-data-[inactive]/window:data-checked:bg-white/18 dark:group-data-[inactive]/window:data-checked:text-white/70 dark:group-data-[inactive]/window:data-indeterminate:bg-white/18 dark:group-data-[inactive]/window:data-indeterminate:text-white/70';
const DIALOG_CLASSES =
  'm-auto w-[550px] max-h-[calc(100dvh-48px)] overflow-y-auto rounded-mac-group border border-mac-border bg-[var(--mac-window)] p-6 text-mac-label shadow-[var(--mac-shadow-window)]';

const keyOpt = (key?: string) => (key !== undefined ? { key } : {});

export const button = <M>(
  h: Html.H<M>,
  variant: ButtonVariant = 'secondary',
  size: ButtonSize = 'xl',
  extra?: string,
) =>
  h.button
    .attrs({ type: 'button', 'data-slot': 'button', 'data-variant': variant, 'data-size': size })
    .class(
      [
        BUTTON_BASE,
        BUTTON_VARIANTS[variant],
        // Link buttons sit inline in text, so size padding and height must not override them.
        variant === 'link' ? '' : BUTTON_SIZES[size],
        extra ?? '',
      ]
        .filter(Boolean)
        .join(' '),
    );

export const alertClasses = (kind: AlertKind = 'error', extra?: string) =>
  `${ALERT_BASE} ${ALERT_VARIANTS[kind]}${extra ? ` ${extra}` : ''}`;

export const renderAlert = <M, R = never>(
  h: Html.H<M>,
  opts: {
    readonly kind?: AlertKind;
    readonly role?: 'alert' | 'status';
    readonly dismissLabel: string;
    readonly onDismiss: M;
    readonly content: View.Input<M, R>;
    readonly className?: string;
  },
) => {
  const kind = opts.kind ?? 'error';
  return h.div
    .attrs({ 'data-slot': 'alert', role: opts.role ?? (kind === 'success' ? 'status' : 'alert') })
    .class(alertClasses(kind, opts.className))
    .children(
      h.span.class('min-w-0 flex-1 wrap-anywhere').children(opts.content),
      button(h, 'ghost', 'icon')
        .attr('aria-label', opts.dismissLabel)
        .on('click', () => opts.onDismiss)
        .children(icon(h, 'x')),
    );
};

export const renderNativeSelect = <M>(
  h: Html.H<M>,
  opts: {
    readonly id?: string;
    readonly value: string;
    readonly disabled?: boolean;
    readonly ariaLabel?: string;
    readonly ariaDescribedBy?: string;
    readonly size?: 'sm' | 'md' | 'default';
    readonly width?: 'full' | 'fit';
    readonly wrapperClass?: string;
    readonly onChange: (value: string) => M;
    readonly options: ReadonlyArray<SelectOptionItem>;
  },
) => {
  const size = opts.size ?? 'default';
  return h.div
    .class(
      `group/native-select relative has-[select:disabled]:opacity-50 ${opts.width === 'fit' ? 'w-fit' : 'w-full'}${opts.wrapperClass ? ` ${opts.wrapperClass}` : ''}`,
    )
    .attrs({ 'data-slot': 'native-select-wrapper', 'data-size': size })
    .children(
      h.select
        .attrs({
          'data-slot': 'native-select',
          'data-size': size,
          id: opts.id,
          'aria-label': opts.ariaLabel,
          'aria-describedby': opts.ariaDescribedBy,
        })
        .class(SELECT_CLASSES)
        .value(opts.value)
        .disabled(opts.disabled ?? false)
        .on('change', (e) => opts.onChange(e.value))
        .children(
          ...opts.options.map((o) =>
            h.option
              .key(o.value)
              .attrs({ 'data-slot': 'native-select-option', value: o.value, lang: o.lang })
              .class('bg-[Canvas] text-[CanvasText]')
              .children(o.label),
          ),
        ),
      icon(h, 'chevronsUpDown'),
    );
};

export const renderField = <M, R = never>(
  h: Html.H<M>,
  opts: {
    readonly id: string;
    readonly label: string;
    readonly help?: string;
    readonly labelFor?: boolean;
    readonly layout?: 'stack' | 'row';
    readonly control: View.Input<M, R>;
  },
) => {
  const labelNode = h.label
    .attrs({
      id: `${opts.id}-label`,
      for: opts.labelFor === false ? undefined : opts.id,
      'data-slot': 'label',
    })
    .class(`${LABEL_BASE_CLASSES} font-semibold`)
    .children(opts.label);
  const helpNode = opts.help
    ? h.small
        .attr('id', `${opts.id}-help`)
        .class(
          opts.layout === 'row'
            ? 'mt-1 block text-[12px] leading-[1.5] text-mac-label-secondary'
            : 'text-[12px] leading-[1.5] font-normal text-mac-label-secondary',
        )
        .children(opts.help)
    : null;
  return opts.layout === 'row'
    ? h.div
        .class('flex items-center justify-between gap-6 py-3 last:pb-0')
        .children(h.div.class('min-w-0').children(labelNode, helpNode), opts.control)
    : h.div
        .class('mb-3.5 flex min-w-0 flex-col gap-2 last:mb-0')
        .children(labelNode, opts.control, helpNode);
};

const switchControl = <M>(
  h: Html.H<M>,
  parts: {
    readonly root: (node: ReturnType<typeof h.button.class>) => ReturnType<typeof h.button.class>;
    readonly thumb: (node: ReturnType<typeof h.span.class>) => ReturnType<typeof h.span.class>;
  },
  opts: { readonly id?: string; readonly size?: 'mini' | 'sm'; readonly ariaLabel?: string },
) =>
  parts
    .root(
      h.button
        .attrs({
          id: opts.id,
          'aria-label': opts.ariaLabel,
          'data-slot': 'switch',
          'data-size': opts.size ?? 'sm',
        })
        .class(SWITCH_ROOT_CLASSES),
    )
    .children(parts.thumb(h.span.attr('data-slot', 'switch-thumb').class(SWITCH_THUMB_CLASSES)));

export const renderSwitch = <M>(
  h: Html.H<M>,
  opts: {
    readonly key?: string;
    readonly id?: string;
    readonly size?: 'mini' | 'sm';
    readonly ariaLabel?: string;
    readonly checked: boolean;
    readonly disabled?: boolean;
    readonly onToggle: (checked: boolean) => M;
  },
) =>
  Switch(h, {
    ...keyOpt(opts.key),
    props: { checked: opts.checked, disabled: opts.disabled ?? false },
    onToggle: ({ checked }) => opts.onToggle(checked),
    view: (parts) => switchControl(h, parts, opts),
  });

export const renderToggleRow = <M>(
  h: Html.H<M>,
  opts: {
    readonly key?: string;
    readonly id: string;
    readonly label: string;
    readonly description: string;
    readonly checked: boolean;
    readonly disabled?: boolean;
    readonly className?: string;
    readonly onToggle: (checked: boolean) => M;
  },
) =>
  Switch(h, {
    ...keyOpt(opts.key),
    props: { checked: opts.checked, disabled: opts.disabled ?? false },
    onToggle: ({ checked }) => opts.onToggle(checked),
    view: (parts) =>
      h.label
        .class(
          `flex cursor-pointer items-center justify-between gap-6 py-3${opts.className ? ` ${opts.className}` : ''}`,
        )
        .attr('for', opts.id)
        .children(
          h.span.children(
            h.strong.class('text-[13px] font-semibold text-mac-label').children(opts.label),
            h.small
              .class('mt-0.5 block text-[12px] leading-[1.5] text-mac-label-secondary')
              .children(opts.description),
          ),
          switchControl(h, parts, { id: opts.id }),
        ),
  });

export const renderCheckboxRow = <M>(
  h: Html.H<M>,
  opts: {
    readonly key?: string;
    readonly id: string;
    readonly label: string;
    readonly checked: boolean;
    readonly disabled: boolean;
    readonly onToggle: (checked: boolean) => M;
  },
) =>
  Checkbox(h, {
    ...keyOpt(opts.key),
    props: { checked: opts.checked, disabled: opts.disabled },
    onEmit: { Toggled: ({ checked }) => opts.onToggle(checked) },
    view: (parts) =>
      h.div.class('checkbox-row my-4 flex items-center gap-2').children(
        parts
          .root(
            h.button.attrs({ id: opts.id, 'data-slot': 'checkbox' }).class(CHECKBOX_ROOT_CLASSES),
          )
          .children(
            parts
              .indicator(
                h.span
                  .attr('data-slot', 'checkbox-indicator')
                  .class('grid size-full place-content-center text-current transition-none'),
              )
              .children(
                opts.checked
                  ? h.svg
                      .attrs({ viewBox: '0 0 10 10', 'aria-hidden': 'true' })
                      .class('size-[9.5px] group-data-indeterminate/checkbox:hidden')
                      .children(
                        h.path.attrs({
                          d: 'M1.4 5.4 3.9 8 8.6 1.9',
                          fill: 'none',
                          stroke: 'currentColor',
                          'stroke-width': '1.9',
                          'stroke-linecap': 'round',
                          'stroke-linejoin': 'round',
                        }),
                      )
                  : null,
              ),
          ),
        h.label
          .attrs({ for: opts.id, 'data-slot': 'label' })
          .class(`${LABEL_BASE_CLASSES} text-mac-label-secondary`)
          .children(opts.label),
      ),
  });

const isFocusableOutsideDialog = (
  element: Element | null,
  dialog: HTMLDialogElement,
): element is HTMLElement =>
  element instanceof HTMLElement &&
  element !== document.body &&
  element !== document.documentElement &&
  element.isConnected &&
  !dialog.contains(element) &&
  !element.matches(':disabled');

/**
 * Captures the focused element before `showModal()` moves focus inside and restores focus
 * to `restoreFocusSelector`, the captured opener, or `[data-fallback-focus]` on unmount.
 */
export const RestoreDialogFocus = Mount.makeStream(
  'mcp-gateway/ui/RestoreDialogFocus',
  { beforeCommit: true, args: { restoreFocusSelector: Schema.NullOr(Schema.String) } },
  (dialog: HTMLDialogElement, { restoreFocusSelector }) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => (typeof document === 'undefined' ? null : document.activeElement)),
        (opener) =>
          Effect.sync(() => {
            if (typeof document === 'undefined') return;
            // Exclude the closing dialog itself: mount teardown runs before DOM removal.
            if (Array.from(document.querySelectorAll('dialog[open]')).some((el) => el !== dialog))
              return;
            const explicit =
              restoreFocusSelector !== null
                ? document.querySelector<HTMLElement>(restoreFocusSelector)
                : null;
            const target = isFocusableOutsideDialog(explicit, dialog)
              ? explicit
              : isFocusableOutsideDialog(opener, dialog)
                ? opener
                : document.querySelector<HTMLElement>('[data-fallback-focus]');
            target?.focus();
          }),
      ).pipe(Effect.asVoid),
    ),
);

export const renderModal = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly titleId: string;
    readonly title: string;
    readonly closeLabel: string;
    readonly busy?: boolean;
    readonly restoreFocusSelector?: string;
    readonly onClose: M;
    readonly body: C;
  },
) => {
  const busy = options.busy ?? false;
  let dialog = h.dialog
    .modal(true)
    .class(DIALOG_CLASSES)
    .attr('aria-labelledby', options.titleId)
    .onMount(RestoreDialogFocus({ restoreFocusSelector: options.restoreFocusSelector ?? null }));
  if (!busy) dialog = dialog.on('cancel', () => options.onClose);
  return dialog.children(
    h.div.class('mb-3 flex items-center justify-between').children(
      h.h2.attr('id', options.titleId).children(options.title),
      button(h, 'ghost', 'icon-lg')
        .attr('aria-label', options.closeLabel)
        .disabled(busy)
        .on('click', () => (busy ? undefined : options.onClose))
        .children(icon(h, 'x', 'size-4')),
    ),
    options.body,
  );
};
