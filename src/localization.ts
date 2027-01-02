export type Locale = 'fr' | 'en';
export type LanguagePreference = Locale | 'system';

const LANGUAGE_STORAGE_KEY = 'amv.interface-language.v1';

export const releasedLocales: readonly Locale[] = ['fr', 'en'];
const localeTags: Record<Locale, string> = { fr: 'fr-FR', en: 'en' };

export function languagePreference(value: unknown): LanguagePreference {
  return value === 'en' || value === 'fr' ? value : 'system';
}

export function readLanguagePreference(storage: () => Pick<Storage, 'getItem'>): LanguagePreference {
  try { return languagePreference(storage().getItem(LANGUAGE_STORAGE_KEY)); }
  catch { return 'system'; }
}

export function writeLanguagePreference(storage: Pick<Storage, 'setItem'>, preference: LanguagePreference) {
  storage.setItem(LANGUAGE_STORAGE_KEY, preference);
}

export function resolveLocale(
  preference: LanguagePreference,
  languages: readonly string[],
  available: readonly Locale[] = releasedLocales,
): Locale {
  const requested = preference === 'system' ? languages.map((tag) => tag.toLowerCase().split('-')[0]) : [preference];
  for (const candidate of requested) {
    const match = available.find((locale) => locale === candidate);
    if (match) return match;
  }
  return available[0] ?? 'fr';
}

export type MessageCatalog = Record<string, readonly [fr: string, en: string]>;
type Variables = Readonly<Record<string, number | string>>;

function createFormats(locale: Locale) {
  const tag = localeTags[locale];
  const number = new Intl.NumberFormat(tag, { maximumFractionDigits: 1 });
  const preciseNumber = new Intl.NumberFormat(tag, { maximumFractionDigits: 3, useGrouping: false });
  const plural = new Intl.PluralRules(tag);
  const date = new Intl.DateTimeFormat(tag, { dateStyle: 'medium', timeStyle: 'short' });
  const percent = new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits: 0 });
  const seconds = new Intl.NumberFormat(tag, { style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 3 });
  const minutes = new Intl.NumberFormat(tag, { style: 'unit', unit: 'minute', unitDisplay: 'short' });
  return { number, preciseNumber, plural, date, percent, seconds, minutes };
}

// Share the formatters across catalogues and every visible timeline clip.
const formats: Partial<Record<Locale, ReturnType<typeof createFormats>>> = {};

export function createLocalizer<Key extends string>(locale: Locale, catalog: Record<Key, readonly [string, string]>) {
  const { number, preciseNumber, plural, date, percent, seconds, minutes } =
    formats[locale] ??= createFormats(locale);
  const t = (key: Key, values: Variables = {}) =>
    catalog[key][locale === 'fr' ? 0 : 1].replace(/\{(\w+)\}/g, (token, name: string) => {
      const value = values[name];
      return typeof value === 'number' ? number.format(value) : value ?? token;
    });

  return {
    t,
    number: (value: number) => number.format(value),
    preciseNumber: (value: number) => preciseNumber.format(value),
    percent: (value: number) => percent.format(value),
    date: (value: Date) => date.format(value),
    seconds: (value: number) => seconds.format(value),
    duration: (value: number) => {
      const elapsed = Math.floor(Math.max(0, value));
      return elapsed < 60 ? seconds.format(elapsed) : `${minutes.format(Math.floor(elapsed / 60))} ${seconds.format(elapsed % 60)}`;
    },
    count: (one: Key, other: Key, count: number, values: Variables = {}) =>
      t(plural.select(count) === 'one' ? one : other, { ...values, count }),
    bytes: (value: number) => {
      const [divisor, unit] = value >= 1024 ** 3 ? [1024 ** 3, 'GiB']
        : value >= 1024 ** 2 ? [1024 ** 2, 'MiB'] : value >= 1024 ? [1024, 'KiB'] : [1, 'B'];
      const frenchUnits: Record<string, string> = { GiB: 'Gio', MiB: 'Mio', KiB: 'Kio', B: 'o' };
      return `${number.format(value / divisor)}\u00a0${locale === 'fr' ? frenchUnits[unit] : unit}`;
    },
  };
}
