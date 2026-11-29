import deDE from '@mcp-gateway/shared/locales/de_DE.json';
import enUS from '@mcp-gateway/shared/locales/en_US.json';
import frFR from '@mcp-gateway/shared/locales/fr_FR.json';
import trTR from '@mcp-gateway/shared/locales/tr_TR.json';

export type MessageKey = keyof typeof enUS;
type Catalog = Record<MessageKey, string>;

export const CATALOG_LOCALES = ['en_US', 'fr_FR', 'de_DE', 'tr_TR'] as const;
export type Locale = (typeof CATALOG_LOCALES)[number];
export type LanguagePreference = 'system' | Locale;

// Typing every catalog as `Catalog` makes a key missing from a translation a typecheck error.
const CATALOGS: Record<Locale, Catalog> = { en_US: enUS, fr_FR: frFR, de_DE: deDE, tr_TR: trTR };

export interface LanguageState {
  preference: LanguagePreference;
  locale: Locale;
  system: Locale;
  available: Locale[];
}

export const localeTag = (locale: Locale) => locale.replace('_', '-');

/** Walks OS preference tags: exact language+region match first, else first catalog in same language. */
export const resolveLocale = (tags: readonly string[]): Locale => {
  for (const tag of tags) {
    const [rawLang = '', ...rest] = tag.replace(/_/g, '-').split('-');
    const lang = rawLang.toLowerCase();
    const region = rest.find((part) => /^([A-Za-z]{2}|\d{3})$/.test(part))?.toUpperCase();
    const exact = CATALOG_LOCALES.find((locale) => locale === `${lang}_${region}`);
    if (exact) return exact;
    const same = CATALOG_LOCALES.find((locale) => locale.split('_')[0] === lang);
    if (same) return same;
  }
  return 'en_US';
};

export const parseLanguagePreference = (
  value: unknown,
  available: readonly Locale[],
): LanguagePreference | undefined =>
  value === 'system' ? 'system' : available.find((locale) => locale === value);

export const languageState = (
  preference: LanguagePreference,
  system: Locale,
  available: Locale[],
): LanguageState => ({
  preference,
  locale: preference === 'system' ? system : preference,
  system,
  available,
});

export const messageTemplate = (locale: Locale, key: MessageKey) => CATALOGS[locale][key];
export const languageName = (locale: Locale) => messageTemplate(locale, 'language.name');

type MessageValues = Readonly<Record<string, string | number>>;
export type Translate = (key: MessageKey, values?: MessageValues) => string;

export const translator =
  (locale: Locale): Translate =>
  (key, values) =>
    messageTemplate(locale, key).replace(/\{(\w+)\}/g, (match, name: string) =>
      values && Object.hasOwn(values, name) && values[name] !== undefined
        ? String(values[name])
        : match,
    );
