import type csMessages from '../../locales/cs.json';
import type enMessages from '../../locales/en.json';
import type viMessages from '../../locales/vi.json';

export type SupportedRateLocale = 'vi' | 'en' | 'cs';
export type RateLocale = SupportedRateLocale;

const MAX_LOCALE_INPUT_LEN = 128;
const MAX_CLEANED_LOCALE_LEN = 32;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const LOCALE_SEPARATOR_RE = /[-_]/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

export function normalizeRateLocale(
  locale?: string | null
): SupportedRateLocale {
  if (typeof locale !== 'string' || locale.length === 0) {
    return 'vi';
  }
  const bounded =
    locale.length > MAX_LOCALE_INPUT_LEN
      ? locale.slice(0, MAX_LOCALE_INPUT_LEN)
      : locale;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim()
    .slice(0, MAX_CLEANED_LOCALE_LEN)
    .toLowerCase();
  if (cleaned.length === 0) {
    return 'vi';
  }
  const parts = cleaned.split(LOCALE_SEPARATOR_RE);
  const primary = Object.hasOwn(parts, '0') ? parts[0] : '';
  if (typeof primary !== 'string' || UNSAFE_KEYS.has(primary)) {
    return 'vi';
  }
  if (primary === 'en' || primary === 'cs') {
    return primary;
  }
  return 'vi';
}

// All UI copy lives in the next-intl catalogs (locales/*.json), the single
// source of truth for every locale. Pure type-level constraints fail `tsc`
// whenever any locale catalog misses or adds a key relative to `vi.json`,
// while emitting zero runtime JSON into client JavaScript bundles (#1863).
type AssertAssignable<_Target, _Source extends _Target> = true;

export type AssertCatalogParity = [
  AssertAssignable<typeof viMessages, typeof enMessages>,
  AssertAssignable<typeof enMessages, typeof viMessages>,
  AssertAssignable<typeof viMessages, typeof csMessages>,
  AssertAssignable<typeof csMessages, typeof viMessages>,
];
