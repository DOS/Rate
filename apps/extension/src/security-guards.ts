import {
  parseExtensionObservationV1,
  type ExtensionObservationV1,
} from '@repo/shared-data/rules';
import {
  ORGANIZATION_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  type ExtensionLookupData,
  type ExtensionPriceCurrency,
  type ExtractedPageProductSignal,
  type SupportedEcommercePlatform,
} from './types.js';
import { t, type MessageKey } from './i18n.js';
import {
  encodeSurrogateSafeUriComponent,
  sliceCodePoints,
  stripLoneSurrogates,
} from './surrogate-safe.js';

export {
  encodeSurrogateSafeUriComponent,
  sliceCodePoints,
  stripLoneSurrogates,
};

export const DEFAULT_API_BASE_URL = 'https://rate.vn';

export const MAX_VALID_EXTENSION_VND_PRICE = 1_000_000_000;
export const MAX_VALID_EXTENSION_PCT = 1000;

const ORGANIZATION_CATEGORY_SLUG_SET = new Set<string>(
  ORGANIZATION_CATEGORY_SLUGS
);
const PLACE_CATEGORY_SLUG_SET = new Set<string>(PLACE_CATEGORY_SLUGS);

export type EntityClassificationInput =
  | {
      entityType?: ExtensionLookupData['entityType'] | string | null;
      entity_type?: ExtensionLookupData['entityType'] | string | null;
      categorySlug?: ExtensionLookupData['categorySlug'] | string | null;
    }
  | null
  | undefined;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    // Reject revoked Proxies (getPrototypeOf throws) and built-in non-record objects.
    // Custom prototype records (`Object.create(proto)`) remain allowed while
    // ownProp() ignores inherited and prototype-pollution keys.
    Object.getPrototypeOf(value);
    if (
      value instanceof Date ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof WeakMap ||
      value instanceof WeakSet ||
      value instanceof RegExp ||
      value instanceof Error ||
      value instanceof Promise ||
      value instanceof ArrayBuffer ||
      ArrayBuffer.isView(value) ||
      value instanceof String ||
      value instanceof Number ||
      value instanceof Boolean
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeReadArrayItem(arr: readonly unknown[], index: number): unknown {
  try {
    return arr[index];
  } catch {
    return undefined;
  }
}

function readOwnNormalizedField(
  obj: Record<string, unknown>,
  key: string
): string {
  const val = ownProp(obj, key);
  return typeof val === 'string'
    ? stripLoneSurrogates(val)
        .replace(/\p{Cc}+/gu, '')
        .trim()
        .toLowerCase()
    : '';
}

function hasEntityOrCategoryMatch(
  lookup: EntityClassificationInput,
  targetEntityType: 'organization' | 'place',
  categorySet: ReadonlySet<string>
): boolean {
  if (!isPlainRecord(lookup)) {
    return false;
  }
  const entityType =
    readOwnNormalizedField(lookup, 'entityType') ||
    readOwnNormalizedField(lookup, 'entity_type');
  if (entityType === targetEntityType) return true;
  const slug = readOwnNormalizedField(lookup, 'categorySlug');
  return slug !== '' && categorySet.has(slug);
}

export function isOrganizationEntity(
  lookup: EntityClassificationInput
): boolean {
  return hasEntityOrCategoryMatch(
    lookup,
    'organization',
    ORGANIZATION_CATEGORY_SLUG_SET
  );
}

export function isPlaceEntity(lookup: EntityClassificationInput): boolean {
  return hasEntityOrCategoryMatch(lookup, 'place', PLACE_CATEGORY_SLUG_SET);
}

/**
 * Non-retail entities (`organization` and `place`) skip retail price
 * verdicts, store offers, Deal Radar, price-alert pinning, and Combo Cart
 * Optimizer links (`DOS/Rate#2092`, `DOS/Rate#2174`, `DOS/Rate#2192`).
 */
export function isNonRetailEntity(lookup: EntityClassificationInput): boolean {
  return isOrganizationEntity(lookup) || isPlaceEntity(lookup);
}

/**
 * Non-retail entities (`organization` and `place`) are excluded from retail
 * price-alert pinning and Combo Cart Optimizer links (`DOS/Rate#2174`).
 */
export function isPinExcludedEntity(
  lookup: EntityClassificationInput
): boolean {
  return isNonRetailEntity(lookup);
}

const ALLOWED_EXTENSION_PLATFORMS: ReadonlySet<SupportedEcommercePlatform> =
  new Set<SupportedEcommercePlatform>([
    'shopee',
    'lazada',
    'tiki',
    'tiktok',
    'cellphones',
    'tgdd',
    'dienmayxanh',
    'topzone',
    'fptshop',
    'hoangha',
    'didongviet',
    'phongvu',
    'gearvn',
    'nguyenkim',
    'shopdunk',
    'hacom',
    'clickbuy',
    'viettelstore',
    'pico',
    'mediamart',
    'memoryzone',
    'anphatpc',
  ]);

export const ALLOWED_API_BASE_ORIGINS = [
  'https://rate.vn',
  'https://www.rate.vn',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
] as const;

export function normalizeAllowedApiBaseUrl(
  rawUrl: string | null | undefined
): string {
  if (typeof rawUrl !== 'string') return DEFAULT_API_BASE_URL;
  if (stripLoneSurrogates(rawUrl) !== rawUrl) return DEFAULT_API_BASE_URL;
  let trimmed = rawUrl.trim();
  while (trimmed.endsWith('/')) {
    trimmed = trimmed.slice(0, -1);
  }
  if (!trimmed || trimmed.length > 2048 || /[\s\p{Cc}]/u.test(trimmed)) {
    return DEFAULT_API_BASE_URL;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname && parsed.pathname !== '/')
    ) {
      return DEFAULT_API_BASE_URL;
    }
    const origin = parsed.origin.toLowerCase();
    const isAllowed = (ALLOWED_API_BASE_ORIGINS as readonly string[]).includes(
      origin
    );
    if (!isAllowed) {
      return DEFAULT_API_BASE_URL;
    }
    return origin;
  } catch {
    return DEFAULT_API_BASE_URL;
  }
}

/** The consent page opened once at install (DOS/Rate#1603). */
export const ONBOARDING_PAGE_PATH = 'onboarding/onboarding.html';

function isValidRuntimeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    stripLoneSurrogates(value) === value &&
    !/[\s\p{Cc}/?#@]/u.test(value)
  );
}

function readRuntimeIdFromGlobal(): string | undefined {
  try {
    if (typeof globalThis === 'undefined') return undefined;
    const chromeObj = (
      globalThis as { chrome?: { runtime?: { id?: unknown } } }
    ).chrome;
    const id = chromeObj?.runtime?.id;
    return isValidRuntimeId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The install consent page, an extension page in a tab: exactly its URL in
 * this extension, never a content script (whose url is the web page). It may
 * only set the opt-in (DOS/Rate#1603).
 */
export function isOnboardingSender(
  sender: { id?: string; tab?: unknown; url?: string } | null | undefined,
  expectedRuntimeId?: string
): boolean {
  if (!isPlainRecord(sender)) {
    return false;
  }
  const runtimeId =
    expectedRuntimeId !== undefined
      ? isValidRuntimeId(expectedRuntimeId)
        ? expectedRuntimeId
        : undefined
      : readRuntimeIdFromGlobal();
  if (!runtimeId) return false;
  const senderId = ownProp(sender, 'id');
  if (typeof senderId === 'string' && senderId !== runtimeId) return false;
  return (
    ownProp(sender, 'url') ===
    `chrome-extension://${runtimeId}/${ONBOARDING_PAGE_PATH}`
  );
}

export function isPrivilegedExtensionSender(
  sender: {
    id?: string;
    tab?: unknown;
    url?: string;
  },
  expectedRuntimeId?: string
): boolean {
  if (!isPlainRecord(sender)) {
    return false;
  }
  if (expectedRuntimeId !== undefined && !isValidRuntimeId(expectedRuntimeId)) {
    return false;
  }
  const runtimeId =
    expectedRuntimeId !== undefined
      ? expectedRuntimeId
      : readRuntimeIdFromGlobal();

  // Fail closed if inspecting any sender property throws (e.g. throwing getters).
  let senderTab: unknown;
  let senderId: unknown;
  let senderUrl: unknown;
  try {
    senderTab = Object.prototype.hasOwnProperty.call(sender, 'tab')
      ? sender.tab
      : undefined;
    senderId = Object.prototype.hasOwnProperty.call(sender, 'id')
      ? sender.id
      : undefined;
    senderUrl = Object.prototype.hasOwnProperty.call(sender, 'url')
      ? sender.url
      : undefined;
  } catch {
    return false;
  }

  if (senderTab != null) {
    return false;
  }

  if (
    runtimeId &&
    typeof senderId === 'string' &&
    senderId.length > 0 &&
    senderId !== runtimeId
  ) {
    return false;
  }

  if (typeof senderUrl === 'string' && senderUrl.length > 0) {
    if (
      stripLoneSurrogates(senderUrl) !== senderUrl ||
      /[\s\p{Cc}]/u.test(senderUrl)
    ) {
      return false;
    }
    if (!senderUrl.startsWith('chrome-extension://')) {
      return false;
    }
    if (
      runtimeId &&
      !senderUrl.startsWith(`chrome-extension://${runtimeId}/`)
    ) {
      return false;
    }
    return true;
  }
  return true;
}

function parseDecimalNumber(val: unknown): number {
  if (typeof val === 'number') {
    return Object.is(val, -0) ? 0 : val;
  }
  if (typeof val !== 'string') return NaN;
  if (stripLoneSurrogates(val) !== val) return NaN;
  const cleaned = val.replace(/\p{Cc}+/gu, '').trim();
  if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
    return NaN;
  }
  const parsed = Number(cleaned.replace(',', '.'));
  return Object.is(parsed, -0) ? 0 : parsed;
}

export function roundHalfUpDecimal(value: number, decimals: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) {
    return 0;
  }
  const d =
    typeof decimals === 'number' &&
    Number.isFinite(decimals) &&
    !Object.is(decimals, -0) &&
    decimals > 0
      ? Math.min(6, Math.floor(decimals))
      : 0;
  if (d === 0) {
    return (value < 0 ? -Math.round(-value) : Math.round(value)) || 0;
  }
  const sign = value < 0 ? -1 : 1;
  const [coef, exp = '0'] = Math.abs(value).toExponential().split('e');
  const shifted = Number(`${coef}e${Number(exp) + d}`);
  if (!Number.isFinite(shifted) || shifted >= 1e15) return value;
  const rounded = Math.round(shifted);
  return rounded === 0 ? 0 : sign * Number(`${rounded}e-${d}`) || 0;
}

export function normalizeFiveStarRating(val: unknown): number | null {
  const num = parseDecimalNumber(val);
  if (!Number.isFinite(num) || num <= 0 || num > 100) {
    return null;
  }
  const scaled = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  if (scaled <= 0 || scaled > 5) return null;
  const rounded = roundHalfUpDecimal(scaled, 3);
  return rounded > 0 ? rounded : null;
}

export interface ExtensionMasterRatingSource {
  rating_score_5?: unknown;
  rating_score?: unknown;
  user_rating_weighted?: unknown;
  average_rating?: unknown;
}

function parseStrictFiveStarScore(val: unknown): number | null {
  const num = parseDecimalNumber(val);
  if (!Number.isFinite(num) || num <= 0 || num > 5) return null;
  const rounded = roundHalfUpDecimal(num, 1);
  return rounded > 0 ? rounded : null;
}

/**
 * Resolves the 0-5 product rating in site priority order
 * (`rating_score_5 ?? rating_score ?? user_rating_weighted ?? average_rating`)
 * rounded once half-up to 1 decimal (DOS/Rate#1656).
 */
export function resolveExtensionMasterRating(
  master: ExtensionMasterRatingSource | null | undefined
): number | null {
  if (!isPlainRecord(master)) {
    return null;
  }
  const storedScore5 = parseStrictFiveStarScore(
    ownProp(master, 'rating_score_5')
  );
  if (storedScore5 !== null) return storedScore5;
  const storedScore = parseStrictFiveStarScore(ownProp(master, 'rating_score'));
  if (storedScore !== null) return storedScore;
  const weighted = normalizeFiveStarRating(
    ownProp(master, 'user_rating_weighted')
  );
  if (weighted !== null) {
    const rounded = roundHalfUpDecimal(weighted, 1);
    if (rounded > 0) return rounded;
  }
  const average = normalizeFiveStarRating(ownProp(master, 'average_rating'));
  if (average !== null) {
    const rounded = roundHalfUpDecimal(average, 1);
    if (rounded > 0) return rounded;
  }
  return null;
}

function parseStrictRatingNumber(val: unknown): number {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? (Object.is(val, -0) ? 0 : val) : Number.NaN;
  }
  if (typeof val === 'string') {
    if (
      val.length > 128 ||
      stripLoneSurrogates(val) !== val ||
      /\p{Cc}/u.test(val)
    ) {
      return Number.NaN;
    }
    const cleaned = val.trim();
    if (!cleaned || cleaned.length > 64 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return Number.NaN;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed)
      ? Object.is(parsed, -0)
        ? 0
        : parsed
      : Number.NaN;
  }
  return Number.NaN;
}

const POSITIVE_EXPERT_DECIMAL_RE = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i;

function roundPositiveScoreHalfUp1(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const match = POSITIVE_EXPERT_DECIMAL_RE.exec(String(value));
  if (!match) {
    return roundHalfUpDecimal(value, 1);
  }
  const digitsOnly = match[1]! + (match[2] ?? '');
  const fracLen = (match[2] ?? '').length;
  const exp = match[3] ? Number(match[3]) : 0;
  const shift = exp - fracLen + 1;
  if (shift > 20) {
    return roundHalfUpDecimal(value, 1);
  }
  let roundedScaled: bigint;
  if (shift >= 0) {
    roundedScaled = BigInt(digitsOnly) * 10n ** BigInt(shift);
  } else if (-shift > digitsOnly.length) {
    roundedScaled = 0n;
  } else {
    const div = 10n ** BigInt(-shift);
    roundedScaled = (BigInt(digitsOnly) + div / 2n) / div;
  }
  const s = roundedScaled.toString().padStart(2, '0');
  const rounded = Number(`${s.slice(0, -1)}.${s.slice(-1)}`);
  return Number.isFinite(rounded) && rounded > 0 ? rounded : 0;
}

/**
 * Resolves `masterProduct.expert_rating` onto the displayed 0-5 star scale,
 * rounded once half-up to 1 decimal. Matches Rate Web's
 * `resolveCompareExpertRating5Shown` (`DOS/Rate#2021`, `#3830`) and
 * `normalizeFiveStarRating`: live Supabase `master_products.expert_rating` is
 * stored on `0-5`, while legacy or normalized sources may supply `0-10` or
 * `0-100` (`> 10 -> / 20`, `> 5 -> / 2`, `<= 5 -> as-is`).
 * Returns `null` when missing, invalid, non-positive, `> 100`, or rounding to 0.
 */
export function resolveExtensionExpertStars5(
  expertRating: unknown
): number | null {
  const num = parseStrictRatingNumber(expertRating);
  if (!Number.isFinite(num) || num <= 0 || num > 100) {
    return null;
  }
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  if (!Number.isFinite(scaled5) || scaled5 <= 0 || scaled5 > 5) {
    return null;
  }
  const stars = roundPositiveScoreHalfUp1(scaled5);
  if (!Number.isFinite(stars) || stars <= 0) {
    return null;
  }
  return Math.min(5, stars);
}

export interface SessionSignalEntry {
  signal?: ExtractedPageProductSignal;
  updatedAt?: number;
  source?: 'page' | 'quick_query';
}

export function selectFreshestSessionSignal<T extends SessionSignalEntry>(
  tabEntry: T | null | undefined,
  latestEntry: T | null | undefined
): ExtractedPageProductSignal | null {
  const tabRecord = isPlainRecord(tabEntry) ? tabEntry : null;
  const latestRecord = isPlainRecord(latestEntry) ? latestEntry : null;
  const rawTabSignal = tabRecord ? ownProp(tabRecord, 'signal') : undefined;
  const tabSignal = isPlainRecord(rawTabSignal)
    ? (rawTabSignal as unknown as ExtractedPageProductSignal)
    : null;
  const rawLatestSignal = latestRecord
    ? ownProp(latestRecord, 'signal')
    : undefined;
  const latestSignal = isPlainRecord(rawLatestSignal)
    ? (rawLatestSignal as unknown as ExtractedPageProductSignal)
    : null;
  if (tabSignal && latestSignal) {
    if (latestRecord && ownProp(latestRecord, 'source') === 'quick_query') {
      const rawTabTs = tabRecord ? ownProp(tabRecord, 'updatedAt') : undefined;
      const rawLatestTs = ownProp(latestRecord, 'updatedAt');
      const tabTs =
        typeof rawTabTs === 'number' &&
        Number.isFinite(rawTabTs) &&
        !Object.is(rawTabTs, -0) &&
        rawTabTs >= 0 &&
        rawTabTs <= Number.MAX_SAFE_INTEGER
          ? rawTabTs
          : 0;
      const latestTs =
        typeof rawLatestTs === 'number' &&
        Number.isFinite(rawLatestTs) &&
        !Object.is(rawLatestTs, -0) &&
        rawLatestTs >= 0 &&
        rawLatestTs <= Number.MAX_SAFE_INTEGER
          ? rawLatestTs
          : 0;
      return latestTs > tabTs ? latestSignal : tabSignal;
    }
    return tabSignal;
  }
  return tabSignal ?? latestSignal ?? null;
}

const SAFE_EXTERNAL_ID_CHARS_REGEX = /^[a-zA-Z0-9_.-]+$/;
const RESERVED_EXTERNAL_ID_REGEX =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i;

function sanitizeExternalIdentifier(val: unknown, maxLen = 120): string | null {
  if (typeof val !== 'string') return null;
  if (!Number.isSafeInteger(maxLen) || maxLen <= 0) return null;
  if (stripLoneSurrogates(val) !== val) return null;
  const cleaned = val.replace(/\p{Cc}+/gu, '').trim();
  if (
    !cleaned ||
    cleaned.length > maxLen ||
    !SAFE_EXTERNAL_ID_CHARS_REGEX.test(cleaned) ||
    !/[a-zA-Z0-9]/.test(cleaned) ||
    cleaned.startsWith('.') ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    RESERVED_EXTERNAL_ID_REGEX.test(cleaned) ||
    UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase())
  ) {
    return null;
  }
  return cleaned;
}

function isValidHttpUrlHostname(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    Boolean(lower) &&
    !lower.startsWith('.') &&
    !lower.endsWith('.') &&
    !lower.includes('..')
  );
}

function sanitizeCanonicalSignalUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned || cleaned.length > 2048 || /\s/.test(cleaned)) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password) {
      return '';
    }
    if (!isValidHttpUrlHostname(parsed.hostname)) {
      return '';
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return '';
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

export function sanitizeExtensionProductSignal(
  signal: ExtractedPageProductSignal
): ExtractedPageProductSignal {
  const safeSignal = isPlainRecord(signal) ? signal : null;
  const read = (key: string): unknown =>
    safeSignal ? ownProp(safeSignal, key) : undefined;

  const rawPlatformVal = read('platform');
  const rawPlatform =
    typeof rawPlatformVal === 'string'
      ? (stripLoneSurrogates(rawPlatformVal)
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase() as SupportedEcommercePlatform)
      : 'shopee';
  const validPlatform: SupportedEcommercePlatform =
    ALLOWED_EXTENSION_PLATFORMS.has(rawPlatform) ? rawPlatform : 'shopee';

  const rawPrice = read('price');
  const roundedPrice =
    typeof rawPrice === 'number' &&
    Number.isFinite(rawPrice) &&
    !Object.is(rawPrice, -0) &&
    rawPrice > 0 &&
    rawPrice <= MAX_VALID_EXTENSION_VND_PRICE
      ? Math.round(rawPrice)
      : null;
  const validPrice =
    roundedPrice !== null && roundedPrice > 0 ? roundedPrice : null;

  const rawOriginalPrice = read('originalPrice');
  const roundedOriginalPrice =
    typeof rawOriginalPrice === 'number' &&
    Number.isFinite(rawOriginalPrice) &&
    !Object.is(rawOriginalPrice, -0) &&
    rawOriginalPrice > 0 &&
    rawOriginalPrice <= MAX_VALID_EXTENSION_VND_PRICE &&
    (validPrice === null || rawOriginalPrice >= validPrice)
      ? Math.round(rawOriginalPrice)
      : null;
  const validOriginalPrice =
    roundedOriginalPrice !== null && roundedOriginalPrice > 0
      ? roundedOriginalPrice
      : null;

  const rawRatingStar = read('ratingStar');
  const validRatingStar =
    typeof rawRatingStar === 'number' &&
    Number.isFinite(rawRatingStar) &&
    !Object.is(rawRatingStar, -0) &&
    rawRatingStar >= 0 &&
    rawRatingStar <= 5
      ? Number(rawRatingStar.toFixed(2))
      : null;

  const rawRatingCount = read('ratingCount');
  const validRatingCount =
    typeof rawRatingCount === 'number' &&
    Number.isFinite(rawRatingCount) &&
    !Object.is(rawRatingCount, -0) &&
    rawRatingCount >= 0 &&
    rawRatingCount <= 100_000_000
      ? Math.round(rawRatingCount)
      : null;

  const rawTitle = read('title');
  const trimmedTitle =
    typeof rawTitle === 'string'
      ? sliceCodePoints(
          stripLoneSurrogates(rawTitle)
            .replace(/\p{Cc}+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim(),
          500
        )
      : '';

  const rawSelectedVariant = read('selectedVariant');
  const trimmedVariant =
    typeof rawSelectedVariant === 'string'
      ? sliceCodePoints(
          stripLoneSurrogates(rawSelectedVariant)
            .replace(/\p{Cc}+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim(),
          200
        ) || null
      : null;

  const sku = sanitizeExternalIdentifier(read('skuId'));
  const validSkuId = sku && sku.length <= 64 ? sku : null;

  const rawStockState = read('stockState');
  const validStockState: NonNullable<ExtractedPageProductSignal['stockState']> =
    (['in_stock', 'low_stock', 'out_of_stock', 'unknown'] as const).includes(
      rawStockState as never
    )
      ? (rawStockState as NonNullable<ExtractedPageProductSignal['stockState']>)
      : 'unknown';

  const rawStockQty = read('stockQty');
  const validStockQty =
    ['in_stock', 'low_stock', 'out_of_stock'].includes(validStockState) &&
    typeof rawStockQty === 'number' &&
    Number.isSafeInteger(rawStockQty) &&
    !Object.is(rawStockQty, -0) &&
    rawStockQty >= 0 &&
    rawStockQty <= 1_000_000
      ? rawStockQty
      : null;

  const rawExtractorSource = read('extractorSource');
  const validExtractorSource: NonNullable<
    ExtractedPageProductSignal['extractorSource']
  > = (['json_ld', 'dom', 'mixed'] as const).includes(
    rawExtractorSource as never
  )
    ? (rawExtractorSource as NonNullable<
        ExtractedPageProductSignal['extractorSource']
      >)
    : 'dom';

  return {
    platform: validPlatform,
    canonicalUrl: sanitizeCanonicalSignalUrl(read('canonicalUrl')),
    externalItemId: sanitizeExternalIdentifier(
      read('externalItemId'),
      validPlatform === 'anphatpc' ? 128 : 120
    ),
    externalShopId: sanitizeExternalIdentifier(read('externalShopId')),
    title: trimmedTitle,
    selectedVariant: trimmedVariant,
    price: validPrice,
    originalPrice: validOriginalPrice,
    ratingStar: validRatingStar,
    ratingCount: validRatingCount,
    // The v1 observation fields (DOS/Rate#1606), checked like the rest.
    skuId: validSkuId,
    stockState: validStockState,
    // A quantity only with a known state (DOS/Rate#1606).
    stockQty: validStockQty,
    extractorSource: validExtractorSource,
  };
}

/**
 * Deduplication key for SPA content-script observations (DOS/Rate#1664).
 * Includes normalized `originalPrice` and `title` so strikethrough-price or
 * product-title hydration triggers a fresh lookup instead of suppressing
 * `inflated_fake_sale` verdicts.
 */
export function buildProductSignalSignature(
  rawSignal: ExtractedPageProductSignal
): string {
  const signal = sanitizeExtensionProductSignal(rawSignal);
  const originalPrice =
    signal.originalPrice !== null &&
    (signal.price === null || signal.originalPrice > signal.price)
      ? String(signal.originalPrice)
      : '';
  return JSON.stringify([
    signal.canonicalUrl,
    signal.selectedVariant ?? '',
    signal.price ?? '',
    originalPrice,
    signal.title,
  ]);
}

/**
 * The query of the product lookup: exactly the fields the disclosures name
 * (store, cleaned URL, title, item and shop ids, variant, price, original
 * price) and the mode. A test pins its output (DOS/Rate#1606).
 */
export function buildLookupParams(
  rawSignal: ExtractedPageProductSignal,
  mode: 'pill' | 'full'
): URLSearchParams {
  const signal = sanitizeExtensionProductSignal(rawSignal);
  const safeMode = mode === 'pill' || mode === 'full' ? mode : 'pill';
  const params = new URLSearchParams();
  params.set('platform', signal.platform);
  params.set('url', signal.canonicalUrl);
  params.set('title', signal.title);
  params.set('mode', safeMode);
  if (signal.externalItemId) params.set('externalId', signal.externalItemId);
  if (signal.externalShopId) params.set('shopId', signal.externalShopId);
  if (signal.selectedVariant) {
    params.set('selectedVariant', signal.selectedVariant);
  }
  if (signal.price && signal.price > 0) {
    params.set('price', String(signal.price));
  }
  if (signal.originalPrice && signal.originalPrice > 0) {
    params.set('originalPrice', String(signal.originalPrice));
  }
  return params;
}

/**
 * The ExtensionObservation v1 an opted-in install sends for `signal`
 * (DOS/Rate#1606), or null when the page lacks what v1 needs (an item id, a
 * price).
 */
export function buildExtensionObservationV1(
  rawSignal: ExtractedPageProductSignal,
  observedAt: Date,
  extensionVersion: string
): ExtensionObservationV1 | null {
  let observedAtMs: number;
  let observedAtIso: string;
  try {
    if (!(observedAt instanceof Date)) return null;
    observedAtMs = observedAt.getTime();
    if (!Number.isFinite(observedAtMs)) return null;
    observedAtIso = observedAt.toISOString();
  } catch {
    return null;
  }
  const safeVersion =
    typeof extensionVersion === 'string'
      ? sliceCodePoints(
          stripLoneSurrogates(extensionVersion)
            .replace(/\p{Cc}+/gu, '')
            .trim(),
          64
        )
      : '';
  if (!safeVersion) return null;

  const signal = sanitizeExtensionProductSignal(rawSignal);
  const parsed = parseExtensionObservationV1(
    {
      schema_version: 1,
      marketplace: signal.platform,
      listing_url: signal.canonicalUrl,
      external_item_id: signal.externalItemId,
      external_shop_id: signal.externalShopId,
      sku_id: signal.skuId ?? null,
      // v1 allows 120 characters; a longer label is cut, not a reason to
      // drop the observation.
      variant_label: signal.selectedVariant
        ? sliceCodePoints(signal.selectedVariant, 120).trim() || null
        : null,
      price_vnd: signal.price,
      list_price_vnd: signal.originalPrice,
      stock_state: signal.stockState ?? 'unknown',
      stock_qty: signal.stockQty ?? null,
      observed_at: observedAtIso,
      extractor: {
        source: signal.extractorSource ?? 'dom',
        extension_version: safeVersion,
      },
    },
    observedAtMs
  );
  return parsed.ok ? parsed.value : null;
}

function escapeHrefAttribute(href: string): string {
  return href
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolveSafeFallbackHref(fallbackUrl: unknown): string {
  if (fallbackUrl === DEFAULT_API_BASE_URL) return DEFAULT_API_BASE_URL;
  if (typeof fallbackUrl !== 'string') return DEFAULT_API_BASE_URL;
  if (stripLoneSurrogates(fallbackUrl) !== fallbackUrl) {
    return DEFAULT_API_BASE_URL;
  }
  const trimmed = fallbackUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\p{Cc}]/u.test(trimmed)) {
    return DEFAULT_API_BASE_URL;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password ||
      !isValidHttpUrlHostname(parsed.hostname)
    ) {
      return DEFAULT_API_BASE_URL;
    }
    return escapeHrefAttribute(trimmed);
  } catch {
    return DEFAULT_API_BASE_URL;
  }
}

export function escapeSafeExternalHref(
  rawUrl: string | null | undefined,
  fallbackUrl = 'https://rate.vn'
): string {
  const safeFallback = resolveSafeFallbackHref(fallbackUrl);
  if (typeof rawUrl !== 'string') return safeFallback;
  const trimmed = stripLoneSurrogates(rawUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) {
    return safeFallback;
  }
  try {
    const parsed = new URL(trimmed, 'https://rate.vn');
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return safeFallback;
    }
    if (parsed.username || parsed.password) {
      return safeFallback;
    }
    if (!isValidHttpUrlHostname(parsed.hostname)) {
      return safeFallback;
    }
    return escapeHrefAttribute(parsed.href);
  } catch {
    return safeFallback;
  }
}

export const MAX_MERCHANT_LOGO_URL_LENGTH = 1_024;

const LOGO_CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;
const LOGO_UNSAFE_RAW_CHARS_RE = /[\s\\]/;
const LOGO_DOT_DOT_PATH_SEGMENT_RE =
  /(?:^|[\\/]|%2f|%5c)(?:\.|%2e){2}(?:[\\/?#;]|%2f|%5c|%3b|$)/i;
const LOGO_IPV4_QUAD_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const LOGO_STRICT_DNS_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const LOGO_DISALLOWED_EXT_RE =
  /\.(?:svgz?|x?html?|xml|m?js|cjs|css|swf|pdf)(?:[;/,:.?#\s\0]|$)/i;
const LOGO_SVG_QUERY_KEYS = new Set([
  'format',
  'fm',
  'f',
  'ext',
  'type',
  'mime',
  'output',
]);
const LOGO_SVG_QUERY_VAL_RE = /(?:^|\/|\+|\s|\.|,)svgz?(?:$|\+|\s|;|,)/i;
const MAX_LOGO_PERCENT_DECODE_PASSES = 3;

function isDisallowedMerchantLogoHost(rawHost: string): boolean {
  if (
    !rawHost ||
    rawHost.length > 253 ||
    rawHost.startsWith('.') ||
    rawHost.endsWith('.') ||
    rawHost.includes('..')
  ) {
    return true;
  }
  const host = rawHost.toLowerCase();
  if (
    host.startsWith('[') ||
    host.endsWith(']') ||
    host.includes(':') ||
    !host.includes('.') ||
    !LOGO_STRICT_DNS_HOST_RE.test(host) ||
    LOGO_IPV4_QUAD_RE.test(host) ||
    /\.\d+$/.test(host)
  ) {
    return true;
  }
  return (
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host.endsWith('.local') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.arpa') ||
    host.endsWith('.lan') ||
    host.endsWith('.corp') ||
    host.endsWith('.intranet') ||
    host.endsWith('.home') ||
    host.endsWith('.invalid')
  );
}

function extractRawLogoUrlAuthority(trimmedUrl: string): string {
  const schemeEnd = trimmedUrl.indexOf('://');
  if (schemeEnd === -1) return '';
  const afterScheme = trimmedUrl.slice(schemeEnd + 3);
  let end = afterScheme.length;
  for (const sep of ['/', '?', '#']) {
    const idx = afterScheme.indexOf(sep);
    if (idx !== -1 && idx < end) end = idx;
  }
  return afterScheme.slice(0, end);
}

function extractRawLogoUrlPath(trimmedUrl: string): string {
  const schemeEnd = trimmedUrl.indexOf('://');
  if (schemeEnd === -1) return '';
  const afterScheme = trimmedUrl.slice(schemeEnd + 3);
  const pathStart = afterScheme.indexOf('/');
  if (pathStart === -1) return '';
  const pathAndRest = afterScheme.slice(pathStart);
  let end = pathAndRest.length;
  const queryIdx = pathAndRest.indexOf('?');
  const hashIdx = pathAndRest.indexOf('#');
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  return pathAndRest.slice(0, end);
}

function decodeLogoComponentIteratively(
  raw: string,
  inspectPass: (candidate: string) => boolean
): boolean {
  let current = raw;
  for (let pass = 0; pass <= MAX_LOGO_PERCENT_DECODE_PASSES; pass += 1) {
    if (
      stripLoneSurrogates(current) !== current ||
      LOGO_CONTROL_OR_FORMAT_RE.test(current) ||
      inspectPass(current)
    ) {
      return true;
    }
    if (!current.includes('%')) {
      return false;
    }
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (next === current) {
      return false;
    }
    if (pass === MAX_LOGO_PERCENT_DECODE_PASSES) {
      // Reject excessive multi-layered percent-encoding obfuscation.
      return true;
    }
    current = next;
  }
  return false;
}

function isDisallowedMerchantLogoResource(
  pathname: string,
  searchParams: URLSearchParams
): boolean {
  if (
    decodeLogoComponentIteratively(
      pathname,
      (candidate) =>
        LOGO_UNSAFE_RAW_CHARS_RE.test(candidate) ||
        LOGO_DISALLOWED_EXT_RE.test(candidate) ||
        LOGO_DOT_DOT_PATH_SEGMENT_RE.test(candidate)
    )
  ) {
    return true;
  }
  for (const [key, val] of searchParams.entries()) {
    let isSvgQueryKey = false;
    if (
      decodeLogoComponentIteratively(key, (candidate) => {
        if (LOGO_SVG_QUERY_KEYS.has(candidate.trim().toLowerCase())) {
          isSvgQueryKey = true;
        }
        return false;
      }) ||
      decodeLogoComponentIteratively(
        val,
        (candidate) =>
          isSvgQueryKey &&
          LOGO_SVG_QUERY_VAL_RE.test(candidate.trim().toLowerCase())
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes an external HTTPS merchant logo URL for the MV3
 * extension sidepanel (DOS/Rate#3819). Accepts only public `https:` URLs
 * without credentials, non-default ports, private/local hosts, raw IP
 * literals, path traversal, `.svg`/active document targets, control/format
 * characters, lone surrogates, or length exceeding 1024 characters.
 */
export function sanitizeMerchantLogoUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_MERCHANT_LOGO_URL_LENGTH * 2 ||
    stripLoneSurrogates(rawUrl) !== rawUrl ||
    LOGO_CONTROL_OR_FORMAT_RE.test(rawUrl)
  ) {
    return null;
  }

  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_MERCHANT_LOGO_URL_LENGTH ||
    LOGO_UNSAFE_RAW_CHARS_RE.test(trimmed) ||
    trimmed.startsWith('/') ||
    !/^https:\/\//i.test(trimmed)
  ) {
    return null;
  }

  const rawAuthority = extractRawLogoUrlAuthority(trimmed);
  if (!rawAuthority || rawAuthority.includes('@')) {
    return null;
  }
  if (LOGO_DOT_DOT_PATH_SEGMENT_RE.test(extractRawLogoUrlPath(trimmed))) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== '' ||
      isDisallowedMerchantLogoHost(parsed.hostname) ||
      LOGO_DOT_DOT_PATH_SEGMENT_RE.test(parsed.pathname) ||
      isDisallowedMerchantLogoResource(parsed.pathname, parsed.searchParams)
    ) {
      return null;
    }
    const serialized = parsed.toString();
    if (
      !serialized ||
      serialized.length > MAX_MERCHANT_LOGO_URL_LENGTH ||
      stripLoneSurrogates(serialized) !== serialized ||
      LOGO_CONTROL_OR_FORMAT_RE.test(serialized)
    ) {
      return null;
    }
    return serialized;
  } catch {
    return null;
  }
}

const CZECH_NBSP = '\u00A0';

function readPrimaryExtensionLocale(locale: unknown): string {
  if (typeof locale !== 'string') return '';
  return (
    sliceCodePoints(
      stripLoneSurrogates(locale)
        .replace(/\p{Cc}+/gu, '')
        .trim(),
      32
    )
      .toLowerCase()
      .split(/[-_]/)[0] ?? ''
  );
}

function isCzechExtensionLocale(locale: unknown): boolean {
  return readPrimaryExtensionLocale(locale) === 'cs';
}

function isEnglishExtensionLocale(locale: unknown): boolean {
  return readPrimaryExtensionLocale(locale) === 'en';
}

function isVietnameseExtensionLocale(locale: unknown): boolean {
  return readPrimaryExtensionLocale(locale) === 'vi';
}

/** Vietnamese writes the decimal sign as a comma: `4,8`, `17,6%` (DOS/Rate#2425). */
function formatVietnameseDecimalString(fixedAscii: string): string {
  return /^-?\d+\.\d+$/.test(fixedAscii)
    ? fixedAscii.replace('.', ',')
    : fixedAscii;
}

export function groupCzechIntegerString(intStr: string): string {
  if (typeof intStr !== 'string') return '';
  if (!/^-?\d+$/.test(intStr)) {
    return stripLoneSurrogates(intStr).replace(/\p{Cc}+/gu, '');
  }
  const negative = intStr.startsWith('-');
  const digits = negative ? intStr.slice(1) : intStr;
  if (digits.length <= 3) return intStr;
  // Right-to-left chunking avoids polynomial ReDoS from lookahead grouping regexes (DOS/Rate#2565).
  const chunks: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    chunks.push(digits.slice(Math.max(0, end - 3), end));
  }
  const grouped = chunks.reverse().join(CZECH_NBSP);
  return negative ? `-${grouped}` : grouped;
}

function formatCzechDecimalString(fixedAscii: string): string {
  if (!/^-?\d+(?:\.\d+)?$/.test(fixedAscii)) return fixedAscii;
  const [intPart = '0', fracPart] = fixedAscii.split('.');
  const groupedInt = groupCzechIntegerString(intPart);
  return fracPart !== undefined ? `${groupedInt},${fracPart}` : groupedInt;
}

export function normalizeExtensionPriceCurrency(
  currency?: string | null
): ExtensionPriceCurrency {
  return typeof currency === 'string' &&
    stripLoneSurrogates(currency)
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toUpperCase() === 'PCT'
    ? 'PCT'
    : 'VND';
}

export function resolveLookupPriceCurrency(
  lookup:
    | {
        currency?: string | null;
        categorySlug?: string | null;
        priceAssessment?: { currency?: string | null } | null;
        matchedOffer?: { currency?: string | null } | null;
        allOffers?: ReadonlyArray<{ currency?: string | null } | null> | null;
        topCheaperOffers?: ReadonlyArray<{
          currency?: string | null;
        } | null> | null;
      }
    | null
    | undefined
): ExtensionPriceCurrency {
  if (!isPlainRecord(lookup)) return 'VND';
  const rawPriceAssessment = ownProp(lookup, 'priceAssessment');
  const rawMatchedOffer = ownProp(lookup, 'matchedOffer');
  const rawAllOffers = ownProp(lookup, 'allOffers');
  const rawTopCheaperOffers = ownProp(lookup, 'topCheaperOffers');
  const firstAllOffer = safeIsArray(rawAllOffers)
    ? safeReadArrayItem(rawAllOffers, 0)
    : null;
  const firstCheaperOffer = safeIsArray(rawTopCheaperOffers)
    ? safeReadArrayItem(rawTopCheaperOffers, 0)
    : null;
  const explicitCandidates = [
    ownProp(lookup, 'currency'),
    isPlainRecord(rawPriceAssessment)
      ? ownProp(rawPriceAssessment, 'currency')
      : undefined,
    isPlainRecord(rawMatchedOffer)
      ? ownProp(rawMatchedOffer, 'currency')
      : undefined,
    isPlainRecord(firstAllOffer)
      ? ownProp(firstAllOffer, 'currency')
      : undefined,
    isPlainRecord(firstCheaperOffer)
      ? ownProp(firstCheaperOffer, 'currency')
      : undefined,
  ];
  for (const raw of explicitCandidates) {
    if (
      typeof raw === 'string' &&
      stripLoneSurrogates(raw)
        .replace(/\p{Cc}+/gu, '')
        .trim()
    ) {
      return normalizeExtensionPriceCurrency(raw);
    }
  }
  const rawCat = ownProp(lookup, 'categorySlug');
  const cat =
    typeof rawCat === 'string'
      ? stripLoneSurrogates(rawCat)
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  return cat === 'bank-savings' ? 'PCT' : 'VND';
}

export function isValidExtensionPrice(
  val: unknown,
  currency?: string | null
): val is number {
  if (
    typeof val !== 'number' ||
    !Number.isFinite(val) ||
    Object.is(val, -0) ||
    val <= 0
  ) {
    return false;
  }
  if (normalizeExtensionPriceCurrency(currency) === 'PCT') {
    return val <= MAX_VALID_EXTENSION_PCT && roundHalfUpDecimal(val, 2) > 0;
  }
  return val <= MAX_VALID_EXTENSION_VND_PRICE && Math.round(val) > 0;
}

export function formatSafeExtensionPrice(
  val: number | null | undefined,
  options: {
    currency?: string | null;
    fallbackText?: string;
    locale?: string;
  } = {}
): string {
  const safeOpts = isPlainRecord(options) ? options : null;
  const rawFallbackText = safeOpts
    ? ownProp(safeOpts, 'fallbackText')
    : undefined;
  const fallbackText =
    typeof rawFallbackText === 'string'
      ? stripLoneSurrogates(rawFallbackText).replace(/\p{Cc}+/gu, '')
      : t('notAvailable');
  const rawCurrency = safeOpts ? ownProp(safeOpts, 'currency') : undefined;
  const currency =
    typeof rawCurrency === 'string' || rawCurrency === null
      ? rawCurrency
      : undefined;
  const rawLocale = safeOpts ? ownProp(safeOpts, 'locale') : undefined;
  const optLocale = typeof rawLocale === 'string' ? rawLocale : undefined;
  if (normalizeExtensionPriceCurrency(currency) === 'PCT') {
    if (!isValidExtensionPrice(val, 'PCT')) {
      return fallbackText;
    }
    const rounded = roundHalfUpDecimal(val, 2);
    if (rounded <= 0) return fallbackText;
    if (isCzechExtensionLocale(optLocale)) {
      return `${formatCzechDecimalString(String(rounded))}${CZECH_NBSP}%`;
    }
    if (isVietnameseExtensionLocale(optLocale)) {
      return `${formatVietnameseDecimalString(String(rounded))}%`;
    }
    return `${rounded}%`;
  }
  return formatSafeExtensionVnd(val, fallbackText, optLocale);
}

export function formatSafeExtensionVnd(
  val: number | null | undefined,
  fallbackText = t('notAvailable'),
  locale?: string
): string {
  const safeFallback =
    typeof fallbackText === 'string'
      ? stripLoneSurrogates(fallbackText).replace(/\p{Cc}+/gu, '')
      : t('notAvailable');
  if (
    typeof val !== 'number' ||
    !Number.isFinite(val) ||
    Object.is(val, -0) ||
    val <= 0 ||
    val > MAX_VALID_EXTENSION_VND_PRICE
  ) {
    return safeFallback;
  }
  const rounded = Math.round(val);
  if (rounded <= 0) {
    return safeFallback;
  }
  if (isCzechExtensionLocale(locale)) {
    return `${groupCzechIntegerString(String(rounded))}${CZECH_NBSP}₫`;
  }
  // English uses standard grouping (`2,690,000 ₫`, DOS/Rate#2441); vi keeps the dot.
  return `${rounded.toLocaleString(isEnglishExtensionLocale(locale) ? 'en-US' : 'vi-VN')} ₫`;
}

export function resolveSafeApiRelativeUrl(
  apiBaseUrl: string | null | undefined,
  pathOrUrl: unknown,
  fallbackPath = '/'
): string {
  const safeBase = normalizeAllowedApiBaseUrl(apiBaseUrl);
  const cleanedFallbackPath =
    typeof fallbackPath === 'string'
      ? stripLoneSurrogates(fallbackPath)
          .replace(/\p{Cc}+/gu, '')
          .trim()
      : '';
  const safeFallbackPath =
    cleanedFallbackPath.length > 0 &&
    cleanedFallbackPath.length <= 2048 &&
    !/\s/.test(cleanedFallbackPath) &&
    cleanedFallbackPath.startsWith('/') &&
    !cleanedFallbackPath.startsWith('//') &&
    !cleanedFallbackPath.startsWith('/\\')
      ? cleanedFallbackPath
      : '/';
  const fallbackHref = escapeSafeExternalHref(
    `${safeBase}${safeFallbackPath}`,
    safeBase
  );

  if (typeof pathOrUrl !== 'string') return fallbackHref;
  const trimmed = stripLoneSurrogates(pathOrUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) {
    return fallbackHref;
  }

  try {
    if (trimmed.startsWith('/')) {
      if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
        return fallbackHref;
      }
      const resolved = new URL(trimmed, safeBase);
      if (resolved.origin.toLowerCase() !== safeBase.toLowerCase()) {
        return fallbackHref;
      }
      return escapeSafeExternalHref(resolved.href, fallbackHref);
    }

    if (/^https?:\/\//i.test(trimmed)) {
      const resolved = new URL(trimmed);
      if (resolved.origin.toLowerCase() !== safeBase.toLowerCase()) {
        return fallbackHref;
      }
      return escapeSafeExternalHref(resolved.href, fallbackHref);
    }

    return fallbackHref;
  } catch {
    return fallbackHref;
  }
}

export function formatSafeNumber(
  val: unknown,
  options: {
    min?: number;
    max?: number;
    decimals?: number;
    fallback?: number;
    locale?: string;
  } = {},
  locale?: string
): string {
  const safeOpts = isPlainRecord(options) ? options : null;
  const rawLocale = safeOpts ? ownProp(safeOpts, 'locale') : undefined;
  const effectiveLocale =
    locale ?? (typeof rawLocale === 'string' ? rawLocale : undefined);
  const optFallback = safeOpts ? ownProp(safeOpts, 'fallback') : undefined;
  const rawFallback =
    typeof optFallback === 'number'
      ? optFallback
      : typeof optFallback === 'string' && optFallback.trim() !== ''
        ? parseDecimalNumber(optFallback)
        : 0;
  const fallback = Number.isFinite(rawFallback)
    ? Object.is(rawFallback, -0)
      ? 0
      : rawFallback
    : 0;
  const num =
    typeof val === 'number'
      ? val
      : typeof val === 'string' && val.trim() !== ''
        ? parseDecimalNumber(val)
        : NaN;
  const resolved = Number.isFinite(num)
    ? Object.is(num, -0)
      ? 0
      : num
    : fallback;
  const optMin = safeOpts ? ownProp(safeOpts, 'min') : undefined;
  const min =
    typeof optMin === 'number' && Number.isFinite(optMin) ? optMin : -Infinity;
  const optMax = safeOpts ? ownProp(safeOpts, 'max') : undefined;
  const max =
    typeof optMax === 'number' && Number.isFinite(optMax) ? optMax : Infinity;
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  const rawClamped = Math.min(high, Math.max(low, resolved));
  const clamped = Object.is(rawClamped, -0) ? 0 : rawClamped;
  const optDecimals = safeOpts ? ownProp(safeOpts, 'decimals') : undefined;
  if (
    typeof optDecimals === 'number' &&
    Number.isFinite(optDecimals) &&
    !Object.is(optDecimals, -0) &&
    optDecimals >= 0
  ) {
    const decimals = Math.min(6, Math.floor(optDecimals));
    const fixed = roundHalfUpDecimal(clamped, decimals).toFixed(decimals);
    if (isCzechExtensionLocale(effectiveLocale)) {
      return formatCzechDecimalString(fixed);
    }
    return isVietnameseExtensionLocale(effectiveLocale)
      ? formatVietnameseDecimalString(fixed)
      : fixed;
  }
  const roundedInt = String(roundHalfUpDecimal(clamped, 0));
  return isCzechExtensionLocale(effectiveLocale)
    ? formatCzechDecimalString(roundedInt)
    : roundedInt;
}

const ALLOWED_VERDICT_CLASS_SUFFIXES = new Set([
  'genuine_deal',
  'fair_market_price',
  'above_market',
  'inflated_fake_sale',
  'insufficient_data',
  'accessory_skip',
  'normal_price',
  'suspicious_discount',
  'fake_discount',
  'fake_sale_trap',
  'fair_market',
  'ambiguous_variant',
  'skipped_accessory',
  'untracked',
]);

export function sanitizeVerdictClassSuffix(
  verdict: string | null | undefined
): string {
  if (typeof verdict !== 'string') return 'insufficient_data';
  const cleaned = stripLoneSurrogates(verdict)
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return ALLOWED_VERDICT_CLASS_SUFFIXES.has(cleaned)
    ? cleaned
    : 'insufficient_data';
}

export const MAX_SPARKLINE_POINTS = 365;

export function filterValidSparklinePrices(
  points: ReadonlyArray<{ price: number }> | null | undefined
): number[] {
  if (!safeIsArray(points)) return [];
  let len = 0;
  try {
    len = points.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(len) || len <= 0) return [];
  const valid: number[] = [];
  for (let i = 0; i < len; i++) {
    const item = safeReadArrayItem(points, i);
    if (!isPlainRecord(item)) continue;
    const rawPrice = ownProp(item, 'price');
    if (typeof rawPrice !== 'number' && typeof rawPrice !== 'string') {
      continue;
    }
    const num =
      typeof rawPrice === 'number' ? rawPrice : parseDecimalNumber(rawPrice);
    if (
      Number.isFinite(num) &&
      !Object.is(num, -0) &&
      num > 0 &&
      num <= MAX_VALID_EXTENSION_VND_PRICE
    ) {
      valid.push(num);
    }
  }
  return valid.length > MAX_SPARKLINE_POINTS
    ? valid.slice(-MAX_SPARKLINE_POINTS)
    : valid;
}

export function shouldRenderTrustPill(
  lookup:
    | {
        isAccessoryOrPart?: boolean | null;
        matchStatus?: string | null;
      }
    | null
    | undefined
): boolean {
  if (!isPlainRecord(lookup)) return false;
  if (ownProp(lookup, 'isAccessoryOrPart')) return false;
  const matchStatus = ownProp(lookup, 'matchStatus');
  if (matchStatus === 'accessory_skip' || matchStatus === 'not_found') {
    return false;
  }
  return (
    matchStatus === 'exact_listing' ||
    matchStatus === 'canonical_model' ||
    matchStatus === 'ambiguous_variant'
  );
}

/**
 * What an opted-in install sends (ExtensionObservation v1, DOS/Rate#1606),
 * with the message key of the words the opt-in texts use for each field;
 * every locale's opt-in and consent texts name each one, plus the submitter
 * id and the network hash the server adds.
 */
export const OBSERVATION_FIELD_LABELS = {
  marketplace: 'crowdFieldPlatform',
  listing_url: 'crowdFieldUrl',
  external_item_id: 'crowdFieldExternalItemId',
  external_shop_id: 'crowdFieldExternalShopId',
  sku_id: 'observationFieldSku',
  variant_label: 'crowdFieldSelectedVariant',
  price_vnd: 'crowdFieldPrice',
  list_price_vnd: 'crowdFieldOriginalPrice',
  stock_state: 'observationFieldStock',
  stock_qty: 'observationFieldStock',
  observed_at: 'observationFieldObservedAt',
  extractor: 'observationFieldExtractor',
} as const satisfies Record<
  Exclude<keyof ExtensionObservationV1, 'schema_version'>,
  MessageKey
>;

/** What else an observation carries: the submitter id and the network hash. */
export const OBSERVATION_EXTRA_LABELS = [
  'observationFieldSubmitter',
  'observationFieldNetwork',
] as const satisfies readonly MessageKey[];

/**
 * The legacy opt-in crowd signal (still accepted by the ingest route for the
 * contact form); the extension now sends v1. What it sends, with the message key of the words the
 * side panel uses for each field. The opt-in text in every locale names
 * each one, so a field added here is disclosed too (DOS/Rate#1230, #1304).
 */
export const CROWD_INGEST_FIELD_LABELS = {
  platform: 'crowdFieldPlatform',
  externalItemId: 'crowdFieldExternalItemId',
  externalShopId: 'crowdFieldExternalShopId',
  url: 'crowdFieldUrl',
  title: 'crowdFieldTitle',
  selectedVariant: 'crowdFieldSelectedVariant',
  price: 'crowdFieldPrice',
  originalPrice: 'crowdFieldOriginalPrice',
  ratingStar: 'crowdFieldRatingStar',
  ratingCount: 'crowdFieldRatingCount',
} as const satisfies Record<string, MessageKey>;

export function buildCrowdIngestPayload(
  signal: ExtractedPageProductSignal
): Record<keyof typeof CROWD_INGEST_FIELD_LABELS, unknown> & {
  userConsentOptIn: true;
} {
  const safe = sanitizeExtensionProductSignal(signal);
  return {
    platform: safe.platform,
    externalItemId: safe.externalItemId,
    externalShopId: safe.externalShopId,
    url: safe.canonicalUrl,
    title: safe.title,
    selectedVariant: safe.selectedVariant,
    price: safe.price,
    originalPrice: safe.originalPrice,
    ratingStar: safe.ratingStar,
    ratingCount: safe.ratingCount,
    userConsentOptIn: true,
  };
}

/**
 * Validates and unwraps the JSON payload returned by the extension lookup
 * endpoint, rejecting non-plain objects, explicit `ok: false`, and
 * non-plain-object `data` values (DOS/Rate#2696).
 */
export function parseLookupJsonPayload(
  raw: unknown
): { ok: true; data: ExtensionLookupData | null } | { ok: false } {
  if (!isPlainRecord(raw)) {
    return { ok: false };
  }
  let ok: unknown;
  let data: unknown;
  try {
    ok = Object.prototype.hasOwnProperty.call(raw, 'ok') ? raw.ok : undefined;
    data = Object.prototype.hasOwnProperty.call(raw, 'data')
      ? raw.data
      : undefined;
  } catch {
    return { ok: false };
  }
  if (ok === false) {
    return { ok: false };
  }
  if (data === undefined || data === null) {
    return { ok: true, data: null };
  }
  if (!isPlainRecord(data)) {
    return { ok: false };
  }
  return { ok: true, data: data as unknown as ExtensionLookupData };
}
