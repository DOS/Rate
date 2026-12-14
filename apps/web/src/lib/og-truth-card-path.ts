/**
 * Lightweight client-safe Open Graph & Social Truth Card path helpers
 * extracted from `seo.ts` (DOS/Rate#4009).
 *
 * Kept free of JSON-LD builders, `product-market-stats.ts`,
 * `@repo/shared-data/rules`, and `rate-domain-core.ts` so client components
 * such as `ProductShareAuditButton.tsx` never pull heavy SEO or rule graphs
 * into interactive bundles.
 */
import { isValidPublicBusinessSlug } from './business-directory';
import {
  ARRAY_INDEX_RE,
  CONTROL_CHARS_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  normalizeZero,
  safeIsArray,
  stripLoneSurrogates,
} from './client-guards';
import { isValidComboSlugToken } from './combo-cart-links';

/** The default share card for rate.vn links (1200x630, see scripts/og-image/rate-og.html). */
export const SHARE_IMAGE = {
  url: '/img/rate-og.png',
  width: 1200,
  height: 630,
  alt: 'Rate.vn',
} as const;

export const OG_TRUTH_CARD_WIDTH = 1200;
export const OG_TRUTH_CARD_HEIGHT = 630;
export const SOCIAL_TRUTH_CARD_WIDTH = 1080;
export const SOCIAL_TRUTH_CARD_HEIGHT = 1350;

export const OG_COMBO_SHIPPING_PRESETS = [
  0, 15_000, 20_000, 25_000, 30_000, 40_000, 50_000, 100_000,
] as const;

const OG_COMBO_SHIPPING_PRESETS_SET: ReadonlySet<number> = new Set(
  OG_COMBO_SHIPPING_PRESETS
);

export type OgComboShippingPreset = (typeof OG_COMBO_SHIPPING_PRESETS)[number];

export type OgTruthCardLocale = 'vi' | 'en' | 'cs';
export type OgTruthCardFormat = 'og' | 'social';

export type OgTruthCardTarget =
  | {
      readonly type: 'product';
      readonly slug: string;
      readonly variant?: string | null;
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    }
  | {
      readonly type: 'versus';
      readonly versus: string;
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    }
  | {
      readonly type: 'deals';
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    }
  | {
      readonly type: 'combo';
      readonly items: readonly string[];
      readonly officialOnly?: boolean;
      readonly minTrust?: number;
      readonly maxStores?: number;
      readonly shippingVnd?: number;
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    }
  | {
      readonly type: 'business';
      readonly slug: string;
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    };

export interface BusinessOgTruthCardPathOptions {
  readonly locale?: string | null;
  readonly format?: OgTruthCardFormat;
  readonly download?: boolean;
}

const HAS_WHITESPACE_RE = /\s/;
const DISALLOWED_OG_SLUG_CHARS_RE = /[\s\p{Cc}\p{Cf}]/u;
const ALL_ZEROS_RE = /^0+$/;
const VERSUS_SPLIT_RE = /-vs-/i;

const OG_CATALOG_SLUG_REGEX = /^(?=.*[a-zA-Z0-9])[a-zA-Z0-9._-]+$/;
const OG_VERSUS_SIDE_LEADING_RE = /^[a-zA-Z0-9]/;
const OG_VARIANT_KEY_REGEX = /^[a-z0-9][a-z0-9-]{0,40}$/;
const DISALLOWED_OG_SLUG_TOKENS = new Set([
  'null',
  'undefined',
  'nan',
  'na',
  'none',
  'infinity',
  '-infinity',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function readOwnArrayItems(raw: unknown, maxItems?: number): unknown[] {
  const out: unknown[] = [];
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.floor(maxItems)
      : Number.POSITIVE_INFINITY;
  forEachOwnArrayItem(raw, (item) => {
    appendItem(out, item);
    if (out.length >= cap) return false;
  });
  return out;
}

function appendQueryParam(parts: string[], key: string, value: string): void {
  appendItem(parts, `${key}=${encodeURIComponent(value)}`);
}

export function isOgComboShippingPreset(
  value: unknown
): value is OgComboShippingPreset {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    OG_COMBO_SHIPPING_PRESETS_SET.has(normalizeZero(value))
  );
}

export function isOgComboMinTrust(value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return false;
  const n = normalizeZero(value);
  return n >= 0 && n <= 100 && n % 5 === 0;
}

export function isOgComboMaxStores(value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return false;
  const n = normalizeZero(value);
  return n >= 1 && n <= 5;
}

export function normalizeOgLocale(locale: unknown): OgTruthCardLocale {
  const cleaned =
    typeof locale === 'string'
      ? stripLoneSurrogates(locale)
          .replace(CONTROL_CHARS_RE, '')
          .trim()
          .toLowerCase()
      : '';
  return cleaned === 'en' || cleaned === 'cs' ? cleaned : 'vi';
}

export function isValidOgSlug(slug: unknown, maxLength = 120): boolean {
  if (typeof slug !== 'string') return false;
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 0
      ? Math.min(240, Math.floor(normalizeZero(maxLength)))
      : 120;
  if (
    !slug ||
    slug.length > safeMax ||
    HAS_LONE_SURROGATE_RE.test(slug) ||
    DISALLOWED_OG_SLUG_CHARS_RE.test(slug)
  ) {
    return false;
  }
  const lower = slug.toLowerCase();
  return (
    OG_CATALOG_SLUG_REGEX.test(slug) &&
    (!slug.includes('.') || OG_VERSUS_SIDE_LEADING_RE.test(slug)) &&
    !slug.startsWith('.') &&
    !ALL_ZEROS_RE.test(slug) &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    !UNSAFE_OBJECT_KEYS.has(lower) &&
    !DISALLOWED_OG_SLUG_TOKENS.has(lower)
  );
}

export function isValidOgVariantKey(variant: unknown): variant is string {
  return (
    typeof variant === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(variant) &&
    OG_VARIANT_KEY_REGEX.test(variant) &&
    !UNSAFE_OBJECT_KEYS.has(variant) &&
    !DISALLOWED_OG_SLUG_TOKENS.has(variant)
  );
}

export function parseOgVersusPair(
  versus: unknown,
  maxSlugLength = 120,
  keepCase = false
): [string, string] | null {
  if (typeof versus !== 'string' || HAS_LONE_SURROGATE_RE.test(versus)) {
    return null;
  }
  const trimmed = versus.replace(CONTROL_CHARS_RE, '').trim();
  const safeMax =
    typeof maxSlugLength === 'number' &&
    Number.isFinite(maxSlugLength) &&
    maxSlugLength > 0
      ? Math.min(240, Math.floor(normalizeZero(maxSlugLength)))
      : 120;
  if (
    !trimmed ||
    trimmed.length > safeMax * 2 + 4 ||
    HAS_WHITESPACE_RE.test(trimmed)
  ) {
    return null;
  }
  const parts = trimmed.split(VERSUS_SPLIT_RE);
  if (parts.length !== 2) return null;
  const rawA = parts[0] ?? '';
  const rawB = parts[1] ?? '';
  const sideA = keepCase ? rawA : rawA.toLowerCase();
  const sideB = keepCase ? rawB : rawB.toLowerCase();
  if (
    !isValidOgSlug(sideA, safeMax) ||
    !isValidOgSlug(sideB, safeMax) ||
    !OG_VERSUS_SIDE_LEADING_RE.test(sideA) ||
    !OG_VERSUS_SIDE_LEADING_RE.test(sideB) ||
    sideA.toLowerCase() === sideB.toLowerCase()
  ) {
    return null;
  }
  return [sideA, sideB];
}

export function buildOgTruthCardPath(target: OgTruthCardTarget): string {
  if (!isPlainRecord(target)) return SHARE_IMAGE.url;
  const locale = normalizeOgLocale(ownProp(target, 'locale'));
  const rawFormat = ownProp(target, 'format');
  const format: OgTruthCardFormat = rawFormat === 'social' ? 'social' : 'og';
  const rawType = ownProp(target, 'type');
  const queryParts: string[] = [];

  if (rawType === 'product') {
    const rawSlug = ownProp(target, 'slug');
    if (typeof rawSlug !== 'string' || HAS_LONE_SURROGATE_RE.test(rawSlug)) {
      return SHARE_IMAGE.url;
    }
    const cleanSlug = rawSlug.replace(CONTROL_CHARS_RE, '').trim();
    if (!isValidOgSlug(cleanSlug)) return SHARE_IMAGE.url;
    appendQueryParam(queryParts, 'type', 'product');
    appendQueryParam(queryParts, 'slug', cleanSlug);
    const rawVariant = ownProp(target, 'variant');
    if (typeof rawVariant === 'string' && rawVariant.trim()) {
      if (HAS_LONE_SURROGATE_RE.test(rawVariant)) return SHARE_IMAGE.url;
      const cleanVar = rawVariant.trim().toLowerCase();
      if (!isValidOgVariantKey(cleanVar)) return SHARE_IMAGE.url;
      appendQueryParam(queryParts, 'variant', cleanVar);
    }
  } else if (rawType === 'versus') {
    const pair = parseOgVersusPair(ownProp(target, 'versus'), 120, true);
    if (!pair) return SHARE_IMAGE.url;
    appendQueryParam(queryParts, 'type', 'versus');
    appendQueryParam(queryParts, 'versus', `${pair[0]}-vs-${pair[1]}`);
  } else if (rawType === 'deals') {
    appendQueryParam(queryParts, 'type', 'deals');
  } else if (rawType === 'combo') {
    const rawItems = ownProp(target, 'items');
    if (!safeIsArray(rawItems)) return SHARE_IMAGE.url;
    const ownItems = readOwnArrayItems(rawItems, 6);
    const cleanItems: string[] = [];
    const seenLower = new Set<string>();
    for (let i = 0; i < ownItems.length; i += 1) {
      const raw = ownItems[i];
      if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
        return SHARE_IMAGE.url;
      }
      const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
      if (!isValidOgSlug(cleaned, 120) || !isValidComboSlugToken(cleaned)) {
        return SHARE_IMAGE.url;
      }
      const lower = cleaned.toLowerCase();
      if (seenLower.has(lower)) return SHARE_IMAGE.url;
      seenLower.add(lower);
      appendItem(cleanItems, cleaned);
    }
    if (cleanItems.length < 2 || cleanItems.length > 5) {
      return SHARE_IMAGE.url;
    }
    const rawOfficialOnly = ownProp(target, 'officialOnly');
    if (rawOfficialOnly !== undefined && typeof rawOfficialOnly !== 'boolean') {
      return SHARE_IMAGE.url;
    }
    const officialOnly = Boolean(rawOfficialOnly);
    const rawMinTrust = ownProp(target, 'minTrust');
    const rawMaxStores = ownProp(target, 'maxStores');
    const rawShippingVnd = ownProp(target, 'shippingVnd');
    const minTrust = rawMinTrust ?? 80;
    const maxStores = rawMaxStores ?? 3;
    const shippingVnd = rawShippingVnd ?? 0;
    if (
      !isOgComboMinTrust(minTrust) ||
      !isOgComboMaxStores(maxStores) ||
      !isOgComboShippingPreset(shippingVnd)
    ) {
      return SHARE_IMAGE.url;
    }
    appendQueryParam(queryParts, 'type', 'combo');
    appendQueryParam(queryParts, 'items', cleanItems.join(','));
    appendQueryParam(queryParts, 'officialOnly', officialOnly ? '1' : '0');
    appendQueryParam(queryParts, 'minTrust', String(normalizeZero(minTrust)));
    appendQueryParam(queryParts, 'maxStores', String(normalizeZero(maxStores)));
    appendQueryParam(
      queryParts,
      'shippingVnd',
      String(normalizeZero(shippingVnd))
    );
  } else if (rawType === 'business') {
    const rawSlug = ownProp(target, 'slug');
    if (typeof rawSlug !== 'string' || HAS_LONE_SURROGATE_RE.test(rawSlug)) {
      return SHARE_IMAGE.url;
    }
    const cleanSlug = rawSlug
      .replace(CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase();
    if (
      !isValidPublicBusinessSlug(cleanSlug) ||
      !isValidOgSlug(cleanSlug, 120)
    ) {
      return SHARE_IMAGE.url;
    }
    appendQueryParam(queryParts, 'type', 'business');
    appendQueryParam(queryParts, 'slug', cleanSlug);
  } else {
    return SHARE_IMAGE.url;
  }

  appendQueryParam(queryParts, 'locale', locale);
  if (format === 'social') {
    appendQueryParam(queryParts, 'format', 'social');
  }
  if (ownProp(target, 'download') === true) {
    appendQueryParam(queryParts, 'download', '1');
  }
  return `/api/v1/rate/og?${queryParts.join('&')}`;
}

export function buildBusinessOgTruthCardPath(
  slug: string,
  options?: BusinessOgTruthCardPathOptions | string | null
): string {
  if (typeof slug !== 'string') return SHARE_IMAGE.url;
  const target = Object.create(null) as {
    type: 'business';
    slug: string;
    locale?: string;
    format?: OgTruthCardFormat;
    download?: boolean;
  };
  setOwnProperty(target, 'type', 'business');
  setOwnProperty(target, 'slug', slug);
  if (typeof options === 'string') {
    setOwnProperty(target, 'locale', options);
  } else if (options !== null && options !== undefined) {
    if (!isPlainRecord(options)) {
      return SHARE_IMAGE.url;
    }
    const rawLocale = ownProp(options, 'locale');
    if (typeof rawLocale === 'string') {
      setOwnProperty(target, 'locale', rawLocale);
    }
    const rawFormat = ownProp(options, 'format');
    if (rawFormat === 'social' || rawFormat === 'og') {
      setOwnProperty(target, 'format', rawFormat);
    }
    const rawDownload = ownProp(options, 'download');
    if (rawDownload === true) {
      setOwnProperty(target, 'download', true);
    }
  }
  return buildOgTruthCardPath(target);
}
