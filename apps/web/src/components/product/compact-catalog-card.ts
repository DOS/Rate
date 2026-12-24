import type {
  EntityType,
  KeySpecs,
  ProductSpecifications,
} from '@repo/shared-data';
import {
  sanitizeCustomFields,
  type CustomFields,
} from '@repo/shared-data/rules';
import type { CatalogToolbarRow } from '@/lib/catalog-toolbar-row';
import {
  slimRadarForSlugs,
  type CrossPlatformDealRadarResponse,
  type RadarSignal,
} from '@/lib/deal-radar';
import { DISPLAY_TITLE_CUSTOM_FIELD_KEYS } from '@/lib/hero-products';
import {
  catalogRowSlug,
  type ItemCatalogRow,
  type ItemVariantChip,
} from '@/lib/item-directory';
import { normalizePriceCurrency } from '@/lib/locale-format';
import {
  formatProductDisplayTitle,
  resolveDisplayTitleCategorySlug,
  type DisplayTitleCategory,
} from '@/lib/product-display-title';
import {
  isCanonicalCategorySlug,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import { productImageUrl } from '@/lib/rate-domain-core';
import { expertScore10ToStars5 } from '@/lib/rating-display';
import { SALE_STATES, type SaleState } from '@/lib/sale-state';
import { compactRadarSignalForClient } from './compact-client-props';
import type { ProductCardProps, ProductCardSpec } from './ProductCard';
import {
  appendItem,
  isPlainOrDelegatedRecord,
  safeIsArray,
  setSafeOwnProperty,
} from '@/lib/client-guards';

/**
 * Maximum number of fallback image URLs kept per catalog card (in addition to
 * the primary `thumbnail`). Caps crawled 10-30 URL galleries before they cross
 * the RSC boundary into `ProductImage` while keeping CDN fallback resilience
 * (DOS/Rate#3805).
 */
export const MAX_CATALOG_CARD_FALLBACK_IMAGES = 2;

/** Maximum number of key-spec rows rendered by `ProductCard`. */
export const MAX_CATALOG_CARD_SPECS = 3;

/** Maximum length of the 2-line short description passed to `ProductCard` (#4163). */
export const MAX_CATALOG_CARD_DESCRIPTION_LEN = 220;

/** Maximum number of sidebar category links kept in RSC Flight payload. */
export const MAX_CATALOG_SIDEBAR_CATEGORIES = 64;

const MAX_FALLBACK_IMAGES_HARD_CAP = 8;
const MAX_ARRAY_SCAN = 256;
const MAX_KEY_VISITS = 4_096;
const MAX_TEXT_LEN = 512;
const MAX_RAW_TEXT_LEN = 8_192;
const MAX_RAW_NUMBER_LEN = 64;
const MAX_SLUG_LEN = 256;
const MAX_URL_LEN = 2_048;
const MAX_RAW_URL_LEN = 4_096;
const MAX_AVAILABILITY_STATUS_LEN = 512;
const MAX_SAFE_COUNT = 10_000_000;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const VALID_ENTITY_TYPES: ReadonlySet<EntityType> = new Set([
  'product',
  'service',
  'place',
  'organization',
]);

const CURATED_SALE_STATES: ReadonlySet<string> = new Set([
  'discontinued',
  'coming_soon',
]);

const VALID_SALE_STATES: ReadonlySet<SaleState> = new Set(SALE_STATES);

const VALID_IMAGE_LOADINGS: ReadonlySet<
  NonNullable<ProductCardProps['imageLoading']>
> = new Set(['lazy', 'eager']);

const VALID_FETCH_PRIORITIES: ReadonlySet<
  NonNullable<ProductCardProps['fetchPriority']>
> = new Set(['high', 'low', 'auto']);

const PROVIDER_TYPE_CUSTOM_FIELD_KEYS: Readonly<
  Record<string, readonly string[]>
> = {
  banks: ['bank_type'],
  'hosting-providers': ['hosting_provider_type'],
  'telecom-providers': ['telecom_provider_type'],
};

const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const COMMA_DECIMAL_RE = /^[+-]?\d+,\d+$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LOCALE_PREFIX_RE = /^(?:vi|en|cs)(?:\/|$)/i;
const SAFE_HTTP_URL_RE = /^https?:\/\//i;

function hasOwnProp(obj: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_KEYS.has(key)) return false;
  try {
    return Object.hasOwn(obj, key);
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readOwnArrayItems(raw: unknown, maxItems = MAX_ARRAY_SCAN): unknown[] {
  if (!safeIsArray(raw)) return [];
  let len = 0;
  try {
    len = raw.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(len) || len <= 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  const visitLimit = Math.min(keys.length, MAX_KEY_VISITS);
  for (let i = 0; i < visitLimit && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[idx]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (value.length <= maxLen) return value;
  const lastCode = value.charCodeAt(maxLen - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return value.slice(0, maxLen - 1);
  }
  return value.slice(0, maxLen);
}

function stripLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
}

function sanitizeText(value: unknown, maxLen = MAX_TEXT_LEN): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_TEXT_LEN
      ? truncateUtf16Safe(value, MAX_RAW_TEXT_LEN)
      : value;
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (!cleaned) return '';
  return truncateUtf16Safe(cleaned, maxLen);
}

function sanitizeCollapsedText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_TEXT_LEN
      ? truncateUtf16Safe(value, MAX_RAW_TEXT_LEN)
      : value;
  const cleaned = stripLoneSurrogates(bounded)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return truncateUtf16Safe(cleaned, maxLen).trim();
}

const DESCRIPTION_HTML_TAG_RE = /<[^>]*>/g;
const DESCRIPTION_EM_EN_DASH_RE = /[\u2013\u2014]|&(?:m|n)dash;/gi;
const DESCRIPTION_TEN_SCALE_RE = /\b(\d{1,2}(?:[.,]\d+)?)\s*\/\s*10\b/g;

export function sanitizeCatalogCardDescription(
  value: unknown,
  maxLen = MAX_CATALOG_CARD_DESCRIPTION_LEN
): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_TEXT_LEN
      ? truncateUtf16Safe(value, MAX_RAW_TEXT_LEN)
      : value;
  const cleaned = stripLoneSurrogates(bounded)
    .replace(DESCRIPTION_HTML_TAG_RE, ' ')
    .replace(DESCRIPTION_EM_EN_DASH_RE, '-')
    .replace(DESCRIPTION_TEN_SCALE_RE, (_match, rawScore: string) => {
      const numeric = Number(String(rawScore).replace(',', '.'));
      if (!Number.isFinite(numeric) || numeric < 0 || numeric > 10) return '';
      const stars5 = expertScore10ToStars5(numeric);
      return stars5 !== null ? `★ ${stars5.toFixed(1)}` : '';
    })
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return truncateUtf16Safe(cleaned, maxLen).trim();
}

function sanitizeSafeHref(value: unknown): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_URL_LEN
      ? truncateUtf16Safe(value, MAX_RAW_URL_LEN)
      : value;
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (!cleaned) return '';
  const safeLen = truncateUtf16Safe(cleaned, MAX_URL_LEN);
  if (
    safeLen.startsWith('/') &&
    !safeLen.startsWith('//') &&
    !safeLen.startsWith('/\\')
  ) {
    return safeLen;
  }
  if (SAFE_HTTP_URL_RE.test(safeLen)) {
    try {
      const parsed = new URL(safeLen);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return safeLen;
      }
    } catch {
      return '';
    }
  }
  return '';
}

function sanitizeVariantKey(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (
    value.length === 0 ||
    value.length > MAX_RAW_TEXT_LEN ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    HAS_CONTROL_CHAR_RE.test(value)
  ) {
    return '';
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SLUG_LEN) return '';
  return trimmed;
}

/**
 * Mirrors `ProductImage`'s URL validation (`sanitizeImageUrl`) so malformed
 * URLs never consume fallback image slots before capping (DOS/Rate#3805).
 */
function sanitizeCatalogImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_RAW_URL_LEN ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_URL_LEN ||
    /\s/.test(trimmed) ||
    trimmed.includes('\\')
  ) {
    return null;
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null;
    try {
      const parsed = new URL(trimmed, 'https://rate.invalid');
      if (
        parsed.origin !== 'https://rate.invalid' ||
        parsed.username !== '' ||
        parsed.password !== ''
      ) {
        return null;
      }
      return trimmed;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '' || !parsed.hostname) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function sanitizeSlugToken(value: unknown): string {
  const cleaned = sanitizeText(value, MAX_SLUG_LEN).toLowerCase();
  return cleaned && !UNSAFE_KEYS.has(cleaned) ? cleaned : '';
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_RAW_NUMBER_LEN) return null;
    if (HAS_LONE_SURROGATE_RE.test(value) || /\p{Cc}/u.test(value)) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || RADIX_PREFIX_RE.test(trimmed)) {
      return null;
    }
    const normalized = COMMA_DECIMAL_RE.test(trimmed)
      ? trimmed.replace(',', '.')
      : trimmed;
    const parsed = Number(normalized);
    if (!Number.isFinite(parsed)) return null;
    return Object.is(parsed, -0) ? 0 : parsed;
  }
  return null;
}

function parsePositiveNumber(value: unknown): number | null {
  const num = parseFiniteNumber(value);
  return num !== null && num > 0 ? num : null;
}

function parseSafeCount(value: unknown): number {
  const num = parsePositiveNumber(value);
  if (num === null) return 0;
  return Math.min(MAX_SAFE_COUNT, Math.round(num));
}

function parseSafeScore(value: unknown, maxScore: number): number | null {
  const num = parsePositiveNumber(value);
  if (num === null) return null;
  return Math.min(maxScore, num);
}

function normalizeMaxFallbacks(value: unknown): number {
  const parsed = parseFiniteNumber(value);
  if (parsed === null) return MAX_CATALOG_CARD_FALLBACK_IMAGES;
  if (parsed <= 0) return 0;
  return Math.min(MAX_FALLBACK_IMAGES_HARD_CAP, Math.floor(parsed));
}

function extractCategorySlugFromPath(categoryPath: unknown): string {
  let cleaned = sanitizeText(categoryPath, MAX_SLUG_LEN).replace(/^\/+/, '');
  if (LOCALE_PREFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(LOCALE_PREFIX_RE, '').replace(/^\/+/, '');
  }
  const firstSegment = cleaned.split(/[/?#]/, 1)[0];
  return firstSegment ? firstSegment.toLowerCase() : '';
}

function resolveCanonicalSlug(value: unknown): string | undefined {
  const slug = sanitizeSlugToken(value);
  return slug && isCanonicalCategorySlug(slug) ? slug : undefined;
}

function pickCustomFields(
  rawCustom: unknown,
  allowedKeys: readonly string[]
): CustomFields | undefined {
  if (!isPlainOrDelegatedRecord(rawCustom) || allowedKeys.length === 0)
    return undefined;
  const picked: Record<string, unknown> = {};
  let hasAny = false;
  for (const key of allowedKeys) {
    const val = ownProp(rawCustom, key);
    if (val !== undefined) {
      setSafeOwnProperty(picked, key, val);
      hasAny = true;
    }
  }
  if (!hasAny) return undefined;
  const sanitized = sanitizeCustomFields(picked);
  return sanitized && Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function compactKeySpecs(rawKeySpecs: unknown): KeySpecs | undefined {
  if (!isPlainOrDelegatedRecord(rawKeySpecs)) return undefined;
  const chip = sanitizeText(ownProp(rawKeySpecs, 'chip'), 160);
  const screen = sanitizeText(ownProp(rawKeySpecs, 'screen'), 160);
  const out: Record<string, string> = {};
  if (chip) setSafeOwnProperty(out, 'chip', chip);
  if (screen) setSafeOwnProperty(out, 'screen', screen);
  return Object.keys(out).length > 0 ? (out as KeySpecs) : undefined;
}

function compactSpecifications(
  rawSpecs: unknown,
  displayCategory: DisplayTitleCategory | null,
  effectiveCategorySlug: string
): ProductSpecifications | undefined {
  if (!isPlainOrDelegatedRecord(rawSpecs)) return undefined;
  const out: Record<string, unknown> = {};

  const specsCat = resolveCanonicalSlug(ownProp(rawSpecs, 'category_slug'));
  if (specsCat) {
    setSafeOwnProperty(out, 'category_slug', specsCat);
  }

  const rawDisplay = ownProp(rawSpecs, 'display');
  if (isPlainOrDelegatedRecord(rawDisplay)) {
    const displayOut: Record<string, unknown> = {};
    const refreshHz = parsePositiveNumber(
      ownProp(rawDisplay, 'refresh_rate_hz')
    );
    if (refreshHz !== null)
      setSafeOwnProperty(displayOut, 'refresh_rate_hz', refreshHz);
    const sizeInch = parsePositiveNumber(ownProp(rawDisplay, 'size_inch'));
    if (sizeInch !== null)
      setSafeOwnProperty(displayOut, 'size_inch', sizeInch);
    for (const key of ['panel_type', 'type', 'resolution'] as const) {
      const text = sanitizeText(ownProp(rawDisplay, key), 64);
      if (text) setSafeOwnProperty(displayOut, key, text);
    }
    if (Object.keys(displayOut).length > 0) {
      setSafeOwnProperty(out, 'display', displayOut);
    }
  }

  const rawBattery = ownProp(rawSpecs, 'battery');
  if (isPlainOrDelegatedRecord(rawBattery)) {
    const fastChargeW = parsePositiveNumber(
      ownProp(rawBattery, 'fast_charging_w')
    );
    if (fastChargeW !== null) {
      setSafeOwnProperty(out, 'battery', { fast_charging_w: fastChargeW });
    }
  }

  const rawConnectivity = ownProp(rawSpecs, 'connectivity');
  if (
    isPlainOrDelegatedRecord(rawConnectivity) &&
    ownProp(rawConnectivity, 'nfc') === true
  ) {
    setSafeOwnProperty(out, 'connectivity', { nfc: true });
  }

  const rawHardware = ownProp(rawSpecs, 'hardware');
  if (isPlainOrDelegatedRecord(rawHardware)) {
    const hardwareOut: Record<string, unknown> = {};
    for (const key of ['chipset', 'cpu', 'gpu'] as const) {
      const text = sanitizeText(ownProp(rawHardware, key), 160);
      if (text) setSafeOwnProperty(hardwareOut, key, text);
    }
    for (const key of ['ram_gb', 'storage_gb'] as const) {
      const num = parsePositiveNumber(ownProp(rawHardware, key));
      if (num !== null) setSafeOwnProperty(hardwareOut, key, num);
    }
    if (Object.keys(hardwareOut).length > 0) {
      setSafeOwnProperty(out, 'hardware', hardwareOut);
    }
  }

  const rawCellular = ownProp(rawSpecs, 'cellular');
  if (isPlainOrDelegatedRecord(rawCellular)) {
    const cellular5g = ownProp(rawCellular, 'has_5g');
    if (typeof cellular5g === 'boolean') {
      setSafeOwnProperty(out, 'cellular', { has_5g: cellular5g });
    }
  }

  const rawAvailability = ownProp(rawSpecs, 'availability');
  if (isPlainOrDelegatedRecord(rawAvailability)) {
    const status = sanitizeText(
      ownProp(rawAvailability, 'status'),
      MAX_AVAILABILITY_STATUS_LEN
    );
    if (status) {
      setSafeOwnProperty(out, 'availability', { status });
    }
  }

  const allowedCustomKeys: string[] = [];
  if (displayCategory) {
    for (const key of DISPLAY_TITLE_CUSTOM_FIELD_KEYS[displayCategory]) {
      appendItem(allowedCustomKeys, key);
    }
  }
  const providerKeys = Object.hasOwn(
    PROVIDER_TYPE_CUSTOM_FIELD_KEYS,
    effectiveCategorySlug
  )
    ? PROVIDER_TYPE_CUSTOM_FIELD_KEYS[effectiveCategorySlug]
    : undefined;
  if (providerKeys) {
    for (const key of providerKeys) {
      if (!allowedCustomKeys.includes(key)) appendItem(allowedCustomKeys, key);
    }
  }
  const customFields = pickCustomFields(
    ownProp(rawSpecs, 'custom_fields'),
    allowedCustomKeys
  );
  if (customFields) {
    setSafeOwnProperty(out, 'custom_fields', customFields);
  }

  return Object.keys(out).length > 0
    ? (out as unknown as ProductSpecifications)
    : undefined;
}

function compactMetadata(
  rawMeta: unknown,
  displayCategory: DisplayTitleCategory | null
): Record<string, unknown> | undefined {
  if (!isPlainOrDelegatedRecord(rawMeta)) return undefined;
  const out: Record<string, unknown> = {};

  const metaCat = resolveCanonicalSlug(ownProp(rawMeta, 'category_slug'));
  if (metaCat) {
    setSafeOwnProperty(out, 'category_slug', metaCat);
  }

  const rawCurrency = sanitizeText(ownProp(rawMeta, 'currency'), 16);
  if (rawCurrency) {
    setSafeOwnProperty(out, 'currency', rawCurrency);
  }

  const rawSaleState = sanitizeText(ownProp(rawMeta, 'vn_sale_state'), 32);
  if (CURATED_SALE_STATES.has(rawSaleState)) {
    setSafeOwnProperty(out, 'vn_sale_state', rawSaleState);
  }

  if (displayCategory === 'bank-savings') {
    const termMonths = parseFiniteNumber(ownProp(rawMeta, 'term_months'));
    if (
      termMonths !== null &&
      Number.isInteger(termMonths) &&
      termMonths >= 1 &&
      termMonths <= 120
    ) {
      setSafeOwnProperty(out, 'term_months', termMonths);
    }
  }

  if (displayCategory) {
    const customFields = pickCustomFields(
      ownProp(rawMeta, 'custom_fields'),
      DISPLAY_TITLE_CUSTOM_FIELD_KEYS[displayCategory]
    );
    if (customFields) {
      setSafeOwnProperty(out, 'custom_fields', customFields);
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function compactVariants(rawVariants: unknown): ItemVariantChip[] | undefined {
  const items = readOwnArrayItems(rawVariants);
  if (items.length < 2) return undefined;

  const out: ItemVariantChip[] = [];
  for (const entry of items) {
    if (!isPlainOrDelegatedRecord(entry)) continue;
    const id = sanitizeText(ownProp(entry, 'id'), MAX_SLUG_LEN);
    const variantKey = sanitizeVariantKey(ownProp(entry, 'variant_key'));
    const variantName = sanitizeText(ownProp(entry, 'variant_name'), 120);
    const storageGb = parsePositiveNumber(ownProp(entry, 'storage_gb'));
    const minPrice = parsePositiveNumber(ownProp(entry, 'min_price')) ?? 0;

    const chip: ItemVariantChip = {
      id,
      variant_key: variantKey,
      ...(variantName ? { variant_name: variantName } : {}),
      storage_gb: storageGb,
      min_price: minPrice,
    };
    appendItem(out, chip);
  }
  return out.length >= 2 ? out : undefined;
}

/**
 * Returns up to `maxFallbacks` distinct, validated fallback image URLs for a
 * catalog card, excluding the already-selected primary `resolvedThumb`.
 * Returns `undefined` when empty so `<ProductImage>` omits `fallbackSrcs` from
 * its serialized RSC flight payload via conditional spread.
 */
export function compactCatalogCardFallbacks(
  thumbnail: string | null | undefined,
  images: readonly unknown[] | null | undefined,
  resolvedThumb?: string | null,
  maxFallbacks = MAX_CATALOG_CARD_FALLBACK_IMAGES
): string[] | undefined {
  const cap = normalizeMaxFallbacks(maxFallbacks);
  if (cap === 0) return undefined;

  const primary = sanitizeCatalogImageUrl(resolvedThumb);
  const seen = new Set<string>();
  const out: string[] = [];

  const consider = (raw: unknown): void => {
    if (out.length >= cap) return;
    const url = sanitizeCatalogImageUrl(raw);
    if (url === null || seen.has(url)) return;
    seen.add(url);
    if (primary !== null && url === primary) return;
    appendItem(out, url);
  };

  consider(thumbnail);
  if (safeIsArray(images)) {
    for (const item of readOwnArrayItems(images)) {
      consider(item);
      if (out.length >= cap) break;
    }
  }

  return out.length > 0 ? out : undefined;
}

export interface CompactCatalogCardOptions {
  readonly categorySlug?: string | null;
  readonly maxFallbackImages?: number;
}

/**
 * Strict projection of a catalog `ItemCatalogRow` / `MasterProduct` row that
 * keeps only fields rendered by catalog `ProductCard` tiles, bounds short
 * `description` text to `MAX_CATALOG_CARD_DESCRIPTION_LEN` (#4163), strips
 * heavy unrendered metadata (`expert_review_summary`, `spec_provenance`,
 * `criteria_scores`, `expert_criteria_scores`, `colors`, timestamps, and
 * non-card spec groups), and caps fallback image arrays (DOS/Rate#3805).
 *
 * Call this AFTER server-only `ItemList` JSON-LD generation when full row
 * metadata is needed earlier in the page.
 */
export function compactCatalogCardProduct<T extends ItemCatalogRow>(
  row: T,
  options?: CompactCatalogCardOptions
): T {
  if (!isPlainOrDelegatedRecord(row)) return row;

  const safeOptions = isPlainOrDelegatedRecord(options) ? options : null;
  const maxFallbacks = normalizeMaxFallbacks(
    safeOptions ? ownProp(safeOptions, 'maxFallbackImages') : undefined
  );
  const optionCategorySlug =
    resolveCanonicalSlug(
      safeOptions ? ownProp(safeOptions, 'categorySlug') : undefined
    ) ?? '';

  const rawMeta = ownProp(row, 'metadata');
  const rawSpecs = ownProp(row, 'specifications');
  const metaCategory = isPlainOrDelegatedRecord(rawMeta)
    ? resolveCanonicalSlug(ownProp(rawMeta, 'category_slug'))
    : undefined;
  const specsCategory = isPlainOrDelegatedRecord(rawSpecs)
    ? resolveCanonicalSlug(ownProp(rawSpecs, 'category_slug'))
    : undefined;
  const rawCategoryId = sanitizeText(ownProp(row, 'category_id'), 64);
  const canonicalCategoryId = resolveCanonicalSlug(rawCategoryId);
  const effectiveCategorySlug =
    optionCategorySlug ||
    metaCategory ||
    specsCategory ||
    canonicalCategoryId ||
    '';

  const displayCategory = resolveDisplayTitleCategorySlug({
    ...(effectiveCategorySlug ? { category_slug: effectiveCategorySlug } : {}),
    metadata: metaCategory ? { category_slug: metaCategory } : undefined,
    specifications: specsCategory
      ? { category_slug: specsCategory }
      : undefined,
  });

  const slug = sanitizeText(ownProp(row, 'slug'), MAX_SLUG_LEN);
  const rawItemSlug = sanitizeText(ownProp(row, 'item_slug'), MAX_SLUG_LEN);
  const itemSlug =
    rawItemSlug && !UNSAFE_KEYS.has(rawItemSlug.toLowerCase())
      ? rawItemSlug
      : '';
  const id = sanitizeText(ownProp(row, 'id'), 128);
  const name = sanitizeText(ownProp(row, 'name'), MAX_TEXT_LEN);
  const brand = sanitizeText(ownProp(row, 'brand'), 128);
  const model = sanitizeText(ownProp(row, 'model'), MAX_TEXT_LEN);
  const variantName = sanitizeText(ownProp(row, 'variant_name'), 128);
  const cleanDescription = sanitizeCatalogCardDescription(
    ownProp(row, 'description')
  );

  const rawThumb = ownProp(row, 'thumbnail');
  const rawImages = ownProp(row, 'images');
  const safeThumb =
    typeof rawThumb === 'string' && rawThumb.length <= MAX_RAW_URL_LEN
      ? rawThumb
      : null;
  const safeImages = safeIsArray(rawImages)
    ? readOwnArrayItems(rawImages)
    : null;
  const primaryThumb = productImageUrl({
    thumbnail: safeThumb,
    images: safeImages,
  });
  const fallbacks =
    primaryThumb !== null
      ? compactCatalogCardFallbacks(
          safeThumb,
          safeImages,
          primaryThumb,
          maxFallbacks
        )
      : undefined;

  const out: Record<string, unknown> = {};
  setSafeOwnProperty(out, 'id', id);
  setSafeOwnProperty(out, 'slug', slug);
  setSafeOwnProperty(out, 'name', name);
  setSafeOwnProperty(out, 'brand', brand);
  setSafeOwnProperty(out, 'thumbnail', primaryThumb);

  if (itemSlug && itemSlug !== slug) {
    setSafeOwnProperty(out, 'item_slug', itemSlug);
  }
  if (model) {
    setSafeOwnProperty(out, 'model', model);
  }
  if (variantName) {
    setSafeOwnProperty(out, 'variant_name', variantName);
  }
  if (cleanDescription) {
    setSafeOwnProperty(out, 'description', cleanDescription);
  }
  if (canonicalCategoryId) {
    setSafeOwnProperty(out, 'category_id', canonicalCategoryId);
  }
  if (fallbacks) {
    setSafeOwnProperty(out, 'images', fallbacks);
  }

  const rawEntityType = ownProp(row, 'entity_type');
  if (
    typeof rawEntityType === 'string' &&
    VALID_ENTITY_TYPES.has(rawEntityType as EntityType)
  ) {
    setSafeOwnProperty(out, 'entity_type', rawEntityType);
  }

  for (const key of [
    'ram_gb',
    'storage_gb',
    'screen_size_inch',
    'battery_mah',
    'min_price',
    'max_price',
    'merchant_count',
  ] as const) {
    const num = parsePositiveNumber(ownProp(row, key));
    if (num !== null) {
      setSafeOwnProperty(out, key, num);
    }
  }

  if (ownProp(row, 'has_5g') === true) {
    setSafeOwnProperty(out, 'has_5g', true);
  }

  const ratingScore = parsePositiveNumber(ownProp(row, 'rating_score'));
  if (ratingScore !== null) {
    setSafeOwnProperty(out, 'rating_score', ratingScore);
  }
  const userRatingWeighted = parsePositiveNumber(
    ownProp(row, 'user_rating_weighted')
  );
  if (userRatingWeighted !== null) {
    setSafeOwnProperty(out, 'user_rating_weighted', userRatingWeighted);
  }
  const averageRating = parsePositiveNumber(ownProp(row, 'average_rating'));
  if (averageRating !== null) {
    setSafeOwnProperty(out, 'average_rating', averageRating);
  }
  const totalReviews = parsePositiveNumber(ownProp(row, 'total_reviews'));
  if (totalReviews !== null) {
    setSafeOwnProperty(out, 'total_reviews', totalReviews);
  }
  // Preserve explicit <= 0 authentic_review_count (clamped to 0) whenever any
  // rating or review count is present so the #3518 unrated guard stays intact.
  const authenticReviewCount = parseFiniteNumber(
    ownProp(row, 'authentic_review_count')
  );
  if (authenticReviewCount !== null) {
    if (authenticReviewCount > 0) {
      setSafeOwnProperty(out, 'authentic_review_count', authenticReviewCount);
    } else if (
      averageRating !== null ||
      ratingScore !== null ||
      userRatingWeighted !== null ||
      totalReviews !== null
    ) {
      setSafeOwnProperty(out, 'authentic_review_count', 0);
    }
  }

  const expertRating = parsePositiveNumber(ownProp(row, 'expert_rating'));
  if (expertRating !== null) {
    setSafeOwnProperty(out, 'expert_rating', expertRating);
    const rawExpertOrigin = ownProp(row, 'expert_score_origin');
    if (
      rawExpertOrigin === 'external_expert' ||
      rawExpertOrigin === 'automated_benchmark' ||
      rawExpertOrigin === 'mixed'
    ) {
      setSafeOwnProperty(out, 'expert_score_origin', rawExpertOrigin);
    }
    const expertReviewCount = parseSafeCount(
      ownProp(row, 'expert_review_count')
    );
    if (expertReviewCount > 0) {
      setSafeOwnProperty(out, 'expert_review_count', expertReviewCount);
    }
  }

  const slimKeySpecs = compactKeySpecs(ownProp(row, 'key_specs'));
  if (slimKeySpecs) {
    setSafeOwnProperty(out, 'key_specs', slimKeySpecs);
  }

  const slimSpecs = compactSpecifications(
    rawSpecs,
    displayCategory,
    effectiveCategorySlug
  );
  if (slimSpecs) {
    setSafeOwnProperty(out, 'specifications', slimSpecs);
  }

  const slimMeta = compactMetadata(rawMeta, displayCategory);
  if (slimMeta) {
    setSafeOwnProperty(out, 'metadata', slimMeta);
  }

  const slimVariants = compactVariants(ownProp(row, 'item_variants'));
  if (slimVariants) {
    setSafeOwnProperty(out, 'item_variants', slimVariants);
  }

  return out as unknown as T;
}

export type CompactCatalogCardPropsInput = Omit<
  ProductCardProps,
  'radarSignal'
> & {
  readonly radarSignal?: RadarSignal;
};

/**
 * Compacts and sanitizes `ProductCardProps` before passing into `<ProductCard>`:
 * - Caps `imageFallbacks` to `MAX_CATALOG_CARD_FALLBACK_IMAGES` and omits when empty
 * - Validates `thumbnail`, `href`, and `sizeChips[].href` URLs
 * - Strips heavy Deal Radar blobs via `compactRadarSignalForClient` when provided
 * - Caps `specs` to `MAX_CATALOG_CARD_SPECS` and omits empty optional arrays
 * - Omits default values (`saleState: 'on_sale'`, `verified: false`,
 *   `hasMultipleVariantPrices: false`, `imageLoading: 'lazy'`,
 *   `fetchPriority: 'auto'`, null `priceUnit`/`entityType`, and default `'VND'`
 *   currency on VND categories)
 * - Always preserves buyer 5-star (`userScore`, `reviewCount`) and expert
 *   5-star (`expertScore`, including `null` for muted gray empty expert stars)
 */
export function compactCatalogCardProps(
  props: ProductCardProps,
  options?: { readonly maxFallbackImages?: number }
): ProductCardProps;
export function compactCatalogCardProps(
  props: Omit<ProductCardProps, 'radarSignal'>,
  options?: { readonly maxFallbackImages?: number }
): Omit<ProductCardProps, 'radarSignal'>;
export function compactCatalogCardProps(
  props: CompactCatalogCardPropsInput,
  options?: { readonly maxFallbackImages?: number }
): ProductCardProps | Omit<ProductCardProps, 'radarSignal'> {
  const safeOptions = isPlainOrDelegatedRecord(options) ? options : null;
  const maxFallbacks = normalizeMaxFallbacks(
    safeOptions ? ownProp(safeOptions, 'maxFallbackImages') : undefined
  );

  if (!isPlainOrDelegatedRecord(props)) {
    return {
      slug: '',
      href: '/',
      categoryPath: '/',
      name: '',
      brand: '',
      thumbnail: null,
      userScore: null,
      reviewCount: 0,
      expertScore: null,
      radarSignal: compactRadarSignalForClient(null),
      minPrice: 0,
      maxPrice: 0,
      merchantCount: 0,
    };
  }

  const rawCategoryPath = ownProp(props, 'categoryPath');
  const safeCategoryPath = sanitizeSafeHref(rawCategoryPath) || '/';
  const categorySlug = extractCategorySlugFromPath(safeCategoryPath);
  const defaultCurrency = resolveListingPriceCurrency({
    categorySlug: categorySlug || undefined,
  });

  const rawThumb = ownProp(props, 'thumbnail');
  const safeThumbnail =
    typeof rawThumb === 'string' && rawThumb.length <= MAX_RAW_URL_LEN
      ? productImageUrl({ thumbnail: rawThumb, images: null })
      : null;

  const rawImageFallbacks = ownProp(props, 'imageFallbacks');
  const compactedFallbacks =
    safeThumbnail !== null
      ? compactCatalogCardFallbacks(
          undefined,
          safeIsArray(rawImageFallbacks) ? rawImageFallbacks : null,
          safeThumbnail,
          maxFallbacks
        )
      : undefined;

  const compactedTags: string[] = [];
  for (const tag of readOwnArrayItems(ownProp(props, 'tags'))) {
    const cleanTag = sanitizeText(tag, 120);
    if (cleanTag) appendItem(compactedTags, cleanTag);
  }

  const rawSpecs = readOwnArrayItems(ownProp(props, 'specs'));
  const compactedSpecs: ProductCardSpec[] = [];
  for (
    let i = 0;
    i < rawSpecs.length && compactedSpecs.length < MAX_CATALOG_CARD_SPECS;
    i += 1
  ) {
    const entry = rawSpecs[i];
    if (!isPlainOrDelegatedRecord(entry)) continue;
    const key = sanitizeText(ownProp(entry, 'key'), 64);
    const label = sanitizeText(ownProp(entry, 'label'), 160);
    if (!key || !label) continue;
    appendItem(compactedSpecs, {
      key,
      icon: ownProp(entry, 'icon') as ProductCardSpec['icon'],
      label,
    });
  }

  const rawSizeChips = readOwnArrayItems(ownProp(props, 'sizeChips'));
  const compactedSizeChips: Array<{ label: string; href: string }> = [];
  for (const chip of rawSizeChips) {
    if (!isPlainOrDelegatedRecord(chip)) continue;
    const label = sanitizeText(ownProp(chip, 'label'), 64);
    const href = sanitizeSafeHref(ownProp(chip, 'href'));
    if (!label || !href) continue;
    appendItem(compactedSizeChips, { label, href });
  }

  const rawCurrency = sanitizeText(ownProp(props, 'currency'), 16);
  const normalizedCurrency = rawCurrency
    ? normalizePriceCurrency(rawCurrency)
    : undefined;
  const keepCurrency =
    normalizedCurrency &&
    (normalizedCurrency !== 'VND' || defaultCurrency !== 'VND')
      ? normalizedCurrency
      : undefined;

  const cleanDescription = sanitizeCatalogCardDescription(
    ownProp(props, 'description')
  );
  const cleanCategoryLabel = sanitizeCollapsedText(
    ownProp(props, 'categoryLabel'),
    120
  );
  const cleanPriceUnit = sanitizeText(ownProp(props, 'priceUnit'), 64);
  const rawSaleState = ownProp(props, 'saleState');
  const safeSaleState =
    typeof rawSaleState === 'string' &&
    VALID_SALE_STATES.has(rawSaleState as SaleState)
      ? (rawSaleState as SaleState)
      : undefined;
  const rawEntityType = ownProp(props, 'entityType');
  const safeEntityType =
    typeof rawEntityType === 'string' &&
    VALID_ENTITY_TYPES.has(rawEntityType as EntityType)
      ? (rawEntityType as EntityType)
      : undefined;
  const rawImageLoading = ownProp(props, 'imageLoading');
  const safeImageLoading =
    typeof rawImageLoading === 'string' &&
    VALID_IMAGE_LOADINGS.has(
      rawImageLoading as NonNullable<ProductCardProps['imageLoading']>
    )
      ? (rawImageLoading as NonNullable<ProductCardProps['imageLoading']>)
      : undefined;
  const rawFetchPriority = ownProp(props, 'fetchPriority');
  const safeFetchPriority =
    typeof rawFetchPriority === 'string' &&
    VALID_FETCH_PRIORITIES.has(
      rawFetchPriority as NonNullable<ProductCardProps['fetchPriority']>
    )
      ? (rawFetchPriority as NonNullable<ProductCardProps['fetchPriority']>)
      : undefined;

  const hasRadarSignal = hasOwnProp(props, 'radarSignal');
  const rawRadarSignal = hasRadarSignal
    ? (ownProp(props, 'radarSignal') as RadarSignal | undefined)
    : undefined;

  const safeHref = sanitizeSafeHref(ownProp(props, 'href')) || safeCategoryPath;

  const out: Record<string, unknown> = {};
  setSafeOwnProperty(
    out,
    'slug',
    sanitizeText(ownProp(props, 'slug'), MAX_SLUG_LEN)
  );
  setSafeOwnProperty(out, 'href', safeHref);
  setSafeOwnProperty(out, 'categoryPath', safeCategoryPath);
  setSafeOwnProperty(
    out,
    'name',
    sanitizeText(ownProp(props, 'name'), MAX_TEXT_LEN)
  );
  setSafeOwnProperty(out, 'brand', sanitizeText(ownProp(props, 'brand'), 128));
  setSafeOwnProperty(out, 'thumbnail', safeThumbnail);
  if (safeThumbnail && ownProp(props, 'isLogoThumbnail') === true) {
    setSafeOwnProperty(out, 'isLogoThumbnail', true);
  }
  setSafeOwnProperty(
    out,
    'userScore',
    parseSafeScore(ownProp(props, 'userScore'), 5)
  );
  setSafeOwnProperty(
    out,
    'reviewCount',
    parseSafeCount(ownProp(props, 'reviewCount'))
  );
  setSafeOwnProperty(
    out,
    'expertScore',
    parseSafeScore(ownProp(props, 'expertScore'), 10)
  );
  if (hasRadarSignal && rawRadarSignal !== undefined) {
    setSafeOwnProperty(
      out,
      'radarSignal',
      compactRadarSignalForClient(rawRadarSignal)
    );
  }
  setSafeOwnProperty(
    out,
    'minPrice',
    parsePositiveNumber(ownProp(props, 'minPrice')) ?? 0
  );
  setSafeOwnProperty(
    out,
    'maxPrice',
    parsePositiveNumber(ownProp(props, 'maxPrice')) ?? 0
  );
  setSafeOwnProperty(
    out,
    'merchantCount',
    parseSafeCount(ownProp(props, 'merchantCount'))
  );

  if (compactedFallbacks) {
    setSafeOwnProperty(out, 'imageFallbacks', compactedFallbacks);
  }
  if (compactedTags.length > 0) {
    setSafeOwnProperty(out, 'tags', compactedTags);
  }
  if (cleanDescription) {
    setSafeOwnProperty(out, 'description', cleanDescription);
  }
  if (cleanCategoryLabel) {
    setSafeOwnProperty(out, 'categoryLabel', cleanCategoryLabel);
  }
  if (compactedSpecs.length > 0) {
    setSafeOwnProperty(out, 'specs', compactedSpecs);
  }
  if (compactedSizeChips.length > 0) {
    setSafeOwnProperty(out, 'sizeChips', compactedSizeChips);
  }
  if (keepCurrency) {
    setSafeOwnProperty(out, 'currency', keepCurrency);
  }
  if (cleanPriceUnit) {
    setSafeOwnProperty(out, 'priceUnit', cleanPriceUnit);
  }
  if (safeSaleState && safeSaleState !== 'on_sale') {
    setSafeOwnProperty(out, 'saleState', safeSaleState);
  }
  if (ownProp(props, 'verified') === true) {
    setSafeOwnProperty(out, 'verified', true);
  }
  if (ownProp(props, 'hasMultipleVariantPrices') === true) {
    setSafeOwnProperty(out, 'hasMultipleVariantPrices', true);
  }
  const safeExpertReviewCount = parseSafeCount(
    ownProp(props, 'expertReviewCount')
  );
  if (safeExpertReviewCount > 0) {
    setSafeOwnProperty(out, 'expertReviewCount', safeExpertReviewCount);
  }
  if (ownProp(props, 'isAutomatedBenchmark') === true) {
    setSafeOwnProperty(out, 'isAutomatedBenchmark', true);
  }
  if (safeEntityType) {
    setSafeOwnProperty(out, 'entityType', safeEntityType);
  }
  if (
    safeThumbnail !== null &&
    safeImageLoading &&
    safeImageLoading !== 'lazy'
  ) {
    setSafeOwnProperty(out, 'imageLoading', safeImageLoading);
  }
  if (
    safeThumbnail !== null &&
    safeFetchPriority &&
    safeFetchPriority !== 'auto'
  ) {
    setSafeOwnProperty(out, 'fetchPriority', safeFetchPriority);
  }

  return out as unknown as ProductCardProps;
}

function resolveExplicitRowCategory(
  row: Record<string, unknown>
): string | null {
  const rawMeta = ownProp(row, 'metadata');
  const rawSpecs = ownProp(row, 'specifications');
  const candidates = [
    isPlainOrDelegatedRecord(rawMeta)
      ? ownProp(rawMeta, 'category_slug')
      : undefined,
    isPlainOrDelegatedRecord(rawSpecs)
      ? ownProp(rawSpecs, 'category_slug')
      : undefined,
    ownProp(row, 'category_id'),
  ];
  for (const candidate of candidates) {
    const canonical = resolveCanonicalSlug(candidate);
    if (canonical) return canonical;
  }
  return null;
}

/**
 * Compacts the 40-item catalog slice passed into the `CategoryCatalogToolbar`
 * Client Component on `/{category}` pages so SSR HTML and RSC flight JSON drop
 * UUID `category_id`, redundant `model`, empty `metadata`/`specifications`,
 * duplicate rating/review fields, and null/zero placeholders while keeping
 * CSV, JSON, Markdown, and 1v1 Versus outputs byte-for-byte identical
 * (DOS/Rate#3805).
 */
export function compactCatalogToolbarRows(
  rows: readonly (ItemCatalogRow | CatalogToolbarRow)[],
  options?: {
    readonly locale?: string;
    readonly categorySlug?: string;
    readonly preformattedNames?: boolean;
  } | null
): CatalogToolbarRow[] {
  const safeRows = readOwnArrayItems(rows);
  const safeOptions = isPlainOrDelegatedRecord(options) ? options : null;
  const safeLocale =
    sanitizeText(
      safeOptions ? ownProp(safeOptions, 'locale') : undefined,
      16
    ) || 'vi';
  const rawCategorySlug = sanitizeText(
    safeOptions ? ownProp(safeOptions, 'categorySlug') : undefined,
    MAX_SLUG_LEN
  );
  const preformattedNames = safeOptions
    ? ownProp(safeOptions, 'preformattedNames') === true
    : false;
  const fallbackCategory = resolveCanonicalSlug(rawCategorySlug) ?? '';

  const out: CatalogToolbarRow[] = [];
  for (const rawRow of safeRows) {
    if (!isPlainOrDelegatedRecord(rawRow)) continue;
    const row = rawRow as unknown as ItemCatalogRow;
    const slug = sanitizeText(ownProp(rawRow, 'slug'), MAX_SLUG_LEN);
    if (!slug) continue;

    const rawItemSlug = sanitizeText(
      ownProp(rawRow, 'item_slug'),
      MAX_SLUG_LEN
    );
    const catalogSlug = sanitizeText(catalogRowSlug(row), MAX_SLUG_LEN);
    const candidateItemSlug = rawItemSlug || catalogSlug;
    const itemSlug =
      candidateItemSlug && !UNSAFE_KEYS.has(candidateItemSlug.toLowerCase())
        ? candidateItemSlug
        : '';

    const preformattedName = preformattedNames
      ? sanitizeText(ownProp(rawRow, 'name'), MAX_TEXT_LEN)
      : '';
    const formattedName =
      preformattedName ||
      formatProductDisplayTitle(row, safeLocale, {
        categorySlug: rawCategorySlug || undefined,
      });
    const brand = sanitizeText(ownProp(rawRow, 'brand'), 128);

    const minPrice = parsePositiveNumber(ownProp(rawRow, 'min_price'));
    const maxPrice = parsePositiveNumber(ownProp(rawRow, 'max_price'));
    const merchantCount = parseSafeCount(ownProp(rawRow, 'merchant_count'));

    const effectiveUser = resolveCompareEffectiveUserRating(row);
    const expertScore10 = resolveCompareExpertRating10(row);
    const rawExpert = parsePositiveNumber(ownProp(rawRow, 'expert_rating'));
    const reviewCount = parseSafeCount(resolveEffectiveReviewCount(row));

    const explicitCategory = resolveExplicitRowCategory(rawRow);
    const rawMeta = ownProp(rawRow, 'metadata');
    const rawMetaCurrency = isPlainOrDelegatedRecord(rawMeta)
      ? sanitizeText(ownProp(rawMeta, 'currency'), 16)
      : '';
    const hasExplicitCurrency = rawMetaCurrency.length > 0;

    const directCurrency = resolveListingPriceCurrency({ master: row });
    const resolvedCurrency =
      directCurrency === 'PCT'
        ? 'PCT'
        : !hasExplicitCurrency && !explicitCategory && fallbackCategory
          ? resolveListingPriceCurrency({
              categorySlug: fallbackCategory,
              master: row,
            })
          : directCurrency;

    const entry: Record<string, unknown> = {};
    setSafeOwnProperty(entry, 'slug', slug);
    setSafeOwnProperty(entry, 'name', formattedName);

    if (itemSlug && itemSlug !== slug) {
      setSafeOwnProperty(entry, 'item_slug', itemSlug);
    }
    if (brand) {
      setSafeOwnProperty(entry, 'brand', brand);
    }
    if (minPrice !== null) {
      setSafeOwnProperty(entry, 'min_price', minPrice);
    }
    if (maxPrice !== null) {
      setSafeOwnProperty(entry, 'max_price', maxPrice);
    }
    if (merchantCount > 0) {
      setSafeOwnProperty(entry, 'merchant_count', merchantCount);
    }
    if (effectiveUser > 0) {
      setSafeOwnProperty(entry, 'rating_score', effectiveUser);
    }
    if (reviewCount > 0) {
      setSafeOwnProperty(entry, 'authentic_review_count', reviewCount);
    }
    if (expertScore10 !== null && rawExpert !== null) {
      setSafeOwnProperty(entry, 'expert_rating', rawExpert);
      const rawExpertOrigin = ownProp(rawRow, 'expert_score_origin');
      if (
        rawExpertOrigin === 'external_expert' ||
        rawExpertOrigin === 'automated_benchmark' ||
        rawExpertOrigin === 'mixed'
      ) {
        setSafeOwnProperty(entry, 'expert_score_origin', rawExpertOrigin);
      }
    }

    const needsCategory =
      Boolean(explicitCategory) && explicitCategory !== fallbackCategory;
    if (needsCategory && explicitCategory) {
      const categoryMeta: Record<string, string> = {};
      setSafeOwnProperty(categoryMeta, 'category_slug', explicitCategory);
      setSafeOwnProperty(entry, 'metadata', categoryMeta);
    }

    // Verify what CategoryCatalogToolbar.resolveCatalogExportCurrency will
    // infer for the emitted entry (including any retained category metadata).
    const directEmitted = resolveListingPriceCurrency({
      master: entry as unknown as ItemCatalogRow,
    });
    const resolvedEmitted =
      directEmitted === 'PCT'
        ? 'PCT'
        : !needsCategory && fallbackCategory
          ? resolveListingPriceCurrency({
              categorySlug: fallbackCategory,
              master: entry as unknown as ItemCatalogRow,
            })
          : directEmitted;

    if (resolvedEmitted !== resolvedCurrency) {
      const compactMeta = (ownProp(entry, 'metadata') ?? {}) as Record<
        string,
        string
      >;
      setSafeOwnProperty(compactMeta, 'currency', resolvedCurrency);
      setSafeOwnProperty(entry, 'metadata', compactMeta);
    }

    appendItem(out, entry as unknown as CatalogToolbarRow);
  }

  return out;
}

/**
 * Slims Deal Radar payload for `CategoryCatalogToolbar` to only the listed
 * slugs and omits empty `fakeSaleTraps`/`priceSpreadLeaders` arrays to save
 * RSC bytes while preserving `genuineDeals` (even when `[]`) so
 * `useDealRadarPayload` recognizes the server-provided payload and skips a
 * redundant client-side `/api/v1/rate/deals` fetch (DOS/Rate#3805).
 */
export function compactCatalogToolbarRadar(
  dealRadar: CrossPlatformDealRadarResponse | null | undefined,
  slugs: readonly string[] | null | undefined
): CrossPlatformDealRadarResponse | null {
  const safeSlugs: string[] = [];
  for (const raw of readOwnArrayItems(slugs)) {
    const clean = sanitizeText(raw, MAX_SLUG_LEN);
    if (clean) appendItem(safeSlugs, clean);
  }
  const slim = slimRadarForSlugs(dealRadar, safeSlugs);
  if (!slim) return null;
  const out: Record<string, unknown> = {};
  setSafeOwnProperty(out, 'genuineDeals', slim.genuineDeals);
  if (slim.fakeSaleTraps.length > 0) {
    setSafeOwnProperty(out, 'fakeSaleTraps', slim.fakeSaleTraps);
  }
  if (slim.priceSpreadLeaders.length > 0) {
    setSafeOwnProperty(out, 'priceSpreadLeaders', slim.priceSpreadLeaders);
  }
  return out as unknown as CrossPlatformDealRadarResponse;
}

export interface CompactCatalogSidebarCategory {
  readonly slug: string;
  readonly name: string;
}

/**
 * Projects sidebar category rows passed to `<LazyListSidebarOne>` down to
 * minimal `{ slug, name }` entries so uncompressible UUID `id`s, `parent_id`,
 * `icon`, and `display_order` are omitted from the RSC Flight payload while
 * preserving order, sanitizing control chars / lone surrogates, and
 * deduplicating case-insensitively by slug (DOS/Rate#4036).
 */
export function compactCatalogSidebarCategories(
  categories:
    | readonly {
        readonly slug: string;
        readonly name: string;
      }[]
    | null
    | undefined
): CompactCatalogSidebarCategory[] {
  const safeItems = readOwnArrayItems(
    categories,
    MAX_CATALOG_SIDEBAR_CATEGORIES * 2
  );
  const out: CompactCatalogSidebarCategory[] = [];
  const seen = new Set<string>();

  for (const entry of safeItems) {
    if (out.length >= MAX_CATALOG_SIDEBAR_CATEGORIES) break;
    if (!isPlainOrDelegatedRecord(entry)) continue;
    const slug = sanitizeText(ownProp(entry, 'slug'), 64).trim();
    const name = sanitizeCollapsedText(ownProp(entry, 'name'), 120);
    if (!slug || !name) continue;
    const lowerSlug = slug.toLowerCase();
    if (UNSAFE_KEYS.has(lowerSlug) || seen.has(lowerSlug)) continue;
    seen.add(lowerSlug);
    const item: Record<string, unknown> = {};
    setSafeOwnProperty(item, 'slug', slug);
    setSafeOwnProperty(item, 'name', name);
    appendItem(out, item as unknown as CompactCatalogSidebarCategory);
  }

  return out;
}
