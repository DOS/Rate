import { NextRequest, NextResponse } from 'next/server';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  computeProductRadarSignal,
  getCachedCompareMasterProducts,
  getCachedFilteredReviewCountsByMaster,
  getMasterProductCategorySlug,
  getMasterProductOffersBatch,
} from '@/server/rate';
import { EMPTY_RADAR_SIGNAL, radarExportFields } from '@/lib/deal-radar';
import { RateDataUnavailableError, type MerchantOffer } from '@/lib/rate-api';
import { isNonRetailCategoryOrEntity } from '@/lib/rate-domain';
import { readExpertScoreOrigin } from '@/lib/expert-citations';
import { getCategoryFilterSchema } from '@/lib/category-filters';
import {
  categoryCriteriaForSlug,
  comparePositiveMinPrices,
  displayedScore5,
  scoreMasterProductForLeaderboard,
  sharedScoredCriteria,
  type LeaderboardCriteriaWeights,
} from '@/lib/leaderboard-engine';
import { roundScore } from '@/lib/rating-display';
import {
  computeVersusResult,
  versusCategoryCriteriaHeadToHead,
  versusCriteriaHeadToHead,
  type PersonaPresetKey,
} from '@/lib/versus-score';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedStringParam,
  parseFiniteDecimalInput,
  parseVersusQueryParams,
  splitComparePinToken,
} from '@/server/rate/api-handler';
import {
  canonicalVersusOrder,
  compareTarget,
  dedupeCompareTargets,
  lookupSlugAnyCase,
  versusHref,
  type CompareResolution,
  type VersusPlan,
} from '@/lib/item-compare';
import {
  resolveCompareSlugs,
  resolveVersusPlanResult,
} from '@/server/rate/item-compare';
import {
  getItemSlugsForResult,
  whenItemModelResult,
} from '@/server/rate/item-directory';
import {
  getCachedCatalogSlugResolution,
  getCachedItemVariants,
} from '@/server/rate/item-route';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import { parseApiDisplayLocale } from '../display-name';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';

const ITEM_RESOLVER_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_HEADER_VALUE_LENGTH = 256;
const MAX_LOCALE_PARAM_LENGTH = 64;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

type ExtractedSearchParams =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'error'; readonly error: unknown };

function safeIsMap(value: unknown): value is Map<unknown, unknown> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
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

function collectDenseArrayItems<T>(value: unknown, maxItems?: number): T[] {
  const out: T[] = [];
  if (!safeIsArray(value)) return out;
  const len = safeArrayLength(value);
  if (len === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      appendItem(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const limit =
    typeof maxItems === 'number' &&
    Number.isSafeInteger(maxItems) &&
    maxItems >= 0
      ? maxItems
      : indices.length;
  for (let i = 0; i < indices.length && out.length < limit; i += 1) {
    try {
      appendItem(out, value[indices[i]!] as T);
    } catch {
      // Skip throwing element getters.
    }
  }
  return out;
}

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function readOwnProperty(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || isUnsafeKey(key)) return undefined;
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return record[key];
  } catch {
    return undefined;
  }
}

function readOwnFiniteNullableNumber(
  record: unknown,
  key: string
): number | null {
  const val = readOwnProperty(record, key);
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return normalizeZero(val);
}

function sanitizeFilteredReviewCounts(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeKey(key)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const val = raw[key];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        setOwnProperty(out, key, normalizeZero(Math.floor(val)));
      }
    } catch {
      // Skip throwing getters.
    }
  }
  return out;
}

function sanitizeSpecRecord(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeKey(key)) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || isUnsafeKey(cleanKey)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const val = raw[key];
      const safeVal =
        typeof val === 'string'
          ? sanitizeLoneSurrogates(val)
          : typeof val === 'number'
            ? Number.isFinite(val)
              ? normalizeZero(val)
              : null
            : val;
      setOwnProperty(out, cleanKey, safeVal);
    } catch {
      // Skip throwing getters.
    }
  }
  return out;
}

function safeErrorForApi(err: unknown): unknown {
  if (safeIsError(err)) return err;
  if (typeof err === 'string') return sanitizeLoneSurrogates(err);
  return 'Unexpected error';
}

function sanitizePairSlugs(pair: readonly [string, string]): [string, string] {
  return [sanitizeLoneSurrogates(pair[0]), sanitizeLoneSurrogates(pair[1])];
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  while (cur !== null && cur !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    if (isRateDataUnavailableError(error) === true) {
      return true;
    }
  } catch {
    // Fall through to duck-typed name check when guard throws.
  }
  if (error === null || typeof error !== 'object' || safeIsArray(error)) {
    return false;
  }
  try {
    if (hasNonObjectProtoProp(error, 'name')) {
      return (error as { name?: unknown }).name === 'RateDataUnavailableError';
    }
  } catch {
    return false;
  }
  return false;
}

function copyBoundedSearchParams(
  rawParams: unknown
):
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'unreadable' } {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return { kind: 'unreadable' };
  }
  let hasEntries = false;
  try {
    hasEntries = hasNonObjectProtoProp(rawParams, 'entries');
  } catch {
    return { kind: 'unreadable' };
  }
  if (!hasEntries) {
    return { kind: 'unreadable' };
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return { kind: 'unreadable' };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'unreadable' };
  }

  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    const iterator = (entriesFn as (this: unknown) => Iterable<unknown>).call(
      rawParams
    );
    if (
      iterator === null ||
      iterator === undefined ||
      typeof (iterator as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function'
    ) {
      return { kind: 'unreadable' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_url' };
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'unreadable' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || isUnsafeKey(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function extractVersusSearchParams(request: unknown): ExtractedSearchParams {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'error', error: new TypeError('Invalid request object') };
  }

  let hasNextUrl = false;
  try {
    hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
  } catch (error) {
    return { kind: 'error', error };
  }

  if (hasNextUrl) {
    let nextUrl: unknown;
    try {
      nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    } catch (error) {
      return { kind: 'error', error };
    }

    if (
      nextUrl !== null &&
      typeof nextUrl === 'object' &&
      !safeIsArray(nextUrl)
    ) {
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (typeof href === 'string') {
            const trimmedHref = sanitizeLoneSurrogates(href).trim();
            if (
              trimmedHref.length === 0 ||
              href.length > MAX_REQUEST_URL_LENGTH ||
              HAS_CONTROL_CHAR_RE.test(href) ||
              trimmedHref.startsWith('//') ||
              trimmedHref.startsWith('/\\') ||
              trimmedHref.startsWith('\\')
            ) {
              return { kind: 'invalid_url' };
            }
            if (!trimmedHref.startsWith('/')) {
              try {
                const parsedHref = new URL(trimmedHref);
                if (
                  parsedHref.protocol !== 'http:' &&
                  parsedHref.protocol !== 'https:'
                ) {
                  return { kind: 'invalid_url' };
                }
              } catch {
                return { kind: 'invalid_url' };
              }
            }
          }
        }
      } catch {
        // Fall back to searchParams or request.url if nextUrl.href throws.
      }

      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const sp = (nextUrl as { searchParams?: unknown }).searchParams;
          const copied = copyBoundedSearchParams(sp);
          if (copied.kind === 'ok' || copied.kind === 'invalid_url') {
            return copied;
          }
        }
      } catch {
        // Fall back to request.url when nextUrl.searchParams throws.
      }
    }
  }

  let hasUrl = false;
  try {
    hasUrl = hasNonObjectProtoProp(request, 'url');
  } catch (error) {
    return { kind: 'error', error };
  }

  if (hasUrl) {
    let rawUrl: unknown;
    try {
      rawUrl = (request as { url?: unknown }).url;
    } catch (error) {
      return { kind: 'error', error };
    }
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (
        rawUrl.length === 0 ||
        rawUrl.length > MAX_REQUEST_URL_LENGTH ||
        HAS_CONTROL_CHAR_RE.test(rawUrl)
      ) {
        return { kind: 'invalid_url' };
      }
      const cleanedUrl = sanitizeLoneSurrogates(rawUrl);
      const trimmedUrl = cleanedUrl.trim();
      if (
        trimmedUrl.length === 0 ||
        trimmedUrl.startsWith('//') ||
        trimmedUrl.startsWith('/\\') ||
        trimmedUrl.startsWith('\\')
      ) {
        return { kind: 'invalid_url' };
      }
      try {
        const isRelative = trimmedUrl.startsWith('/');
        const parsed = isRelative
          ? new URL(trimmedUrl, 'https://rate.vn')
          : new URL(trimmedUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { kind: 'invalid_url' };
        }
        if (isRelative && parsed.origin !== 'https://rate.vn') {
          return { kind: 'invalid_url' };
        }
        const copied = copyBoundedSearchParams(parsed.searchParams);
        if (copied.kind === 'ok') {
          return copied;
        }
        return { kind: 'invalid_url' };
      } catch {
        return { kind: 'invalid_url' };
      }
    }
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function safeSearchParam(sp: URLSearchParams, key: string): string | null {
  try {
    const raw = URLSearchParams.prototype.get.call(sp, key);
    return typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  } catch {
    return null;
  }
}

function safeDisplayLocale(searchParams: URLSearchParams): SupportedRateLocale {
  try {
    const fromParam = safeSearchParam(searchParams, 'locale');
    if (fromParam === null) {
      return 'vi';
    }
    const bounded = sliceUtf16Safe(fromParam, MAX_LOCALE_PARAM_LENGTH);
    const synthetic = Object.create(null) as { url: string };
    synthetic.url = `https://rate.vn/api/v1/rate/versus?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(synthetic as unknown as Request);
  } catch {
    return 'vi';
  }
}

function isSafeHeaderValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_HEADER_VALUE_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
  );
}

function safeExtractRecordsFreshness(
  records: unknown,
  offersByMasterId?: unknown
): string {
  try {
    const freshness = extractRecordsFreshness(records, offersByMasterId);
    if (isSafeHeaderValue(freshness)) {
      const trimmed = freshness.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  } catch {
    // Fall back to unknown when freshness extraction throws.
  }
  return DATA_FRESHNESS_UNKNOWN;
}

async function resolveExtendedVersusTargets(
  rawSides: readonly [string, string]
): Promise<string[] | null> {
  const result = await whenItemModelResult('versus route tokens', async () => {
    const targets = await Promise.all(
      rawSides.map(async (raw) => {
        const cleanRaw = sanitizeLoneSurrogates(raw);
        const typed = splitComparePinToken(cleanRaw, true);
        const lower = splitComparePinToken(cleanRaw, false);
        if (!ITEM_RESOLVER_SLUG_REGEX.test(typed.slug)) {
          return typed.variantKey === null
            ? { variantSlug: lower.slug, itemId: null, itemSlug: null }
            : null;
        }
        const found = await lookupSlugAnyCase(
          typed.slug,
          getCachedCatalogSlugResolution
        );
        const catalogRes = found.found;
        const cmpRes: CompareResolution =
          !catalogRes || catalogRes.kind === 'unlinked'
            ? { kind: 'unlinked' }
            : catalogRes.kind === 'item'
              ? {
                  kind: 'item',
                  item: catalogRes.item,
                  variants: await getCachedItemVariants(catalogRes.item),
                }
              : {
                  kind: 'variant',
                  item: catalogRes.item,
                  variant: catalogRes.variant,
                  variants: await getCachedItemVariants(catalogRes.item),
                  retired: catalogRes.retired,
                };
        return compareTarget(cmpRes, lower);
      })
    );
    const deduped = collectDenseArrayItems<{ variantSlug: string }>(
      dedupeCompareTargets(targets)
    );
    const slugs: string[] = [];
    for (let i = 0; i < deduped.length; i += 1) {
      const slug = deduped[i]?.variantSlug;
      if (typeof slug === 'string' && slug.length > 0) {
        appendItem(slugs, sanitizeLoneSurrogates(slug));
      }
    }
    return slugs;
  });
  if (result.degraded) {
    throw new RateDataUnavailableError('versus route tokens', {
      message: 'Extended versus target resolution temporarily unavailable',
    });
  }
  return result.value;
}

export { parseVersusQueryParams };

export const revalidate = 300;

const ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
};

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_CORS_HEADERS,
      'X-Content-Type-Options': 'nosniff',
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
  });
  try {
    const existingNosniff = response.headers.get('X-Content-Type-Options');
    if (
      typeof existingNosniff !== 'string' ||
      existingNosniff.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Preserve 204 preflight response if freshness header mutation fails.
  }
  return response;
}

interface VersusPersonaConfig {
  id: string;
  /**
   * The shared preset this one scores as (DOS/Rate#1647, `PERSONA_WEIGHTS`
   * in `lib/versus-score.ts`): `default` adds no lead; a preset outside
   * that list (`creator`, `gamer`, `traveler`) scores as custom weights.
   */
  preset: PersonaPresetKey;
  weights: LeaderboardCriteriaWeights;
}

const VERSUS_PERSONAS: VersusPersonaConfig[] = [
  {
    id: 'balanced',
    preset: 'default',
    weights: {
      screen: 20,
      performance: 20,
      camera: 20,
      battery: 20,
      value: 20,
    },
  },
  {
    id: 'default',
    preset: 'default',
    weights: {
      screen: 20,
      performance: 20,
      camera: 20,
      battery: 20,
      value: 20,
    },
  },
  {
    id: 'creator',
    preset: 'custom',
    weights: {
      screen: 25,
      performance: 15,
      camera: 40,
      battery: 10,
      value: 10,
    },
  },
  {
    id: 'photography',
    preset: 'photography',
    weights: {
      screen: 20,
      performance: 15,
      camera: 45,
      battery: 10,
      value: 10,
    },
  },
  {
    id: 'gamer',
    preset: 'custom',
    weights: {
      screen: 25,
      performance: 40,
      camera: 5,
      battery: 20,
      value: 10,
    },
  },
  {
    id: 'gaming',
    preset: 'gaming',
    weights: {
      screen: 25,
      performance: 45,
      camera: 5,
      battery: 15,
      value: 10,
    },
  },
  {
    id: 'traveler',
    preset: 'custom',
    weights: {
      screen: 15,
      performance: 15,
      camera: 15,
      battery: 40,
      value: 15,
    },
  },
  {
    id: 'endurance',
    preset: 'endurance',
    weights: {
      screen: 15,
      performance: 15,
      camera: 10,
      battery: 45,
      value: 15,
    },
  },
  {
    id: 'business',
    preset: 'business',
    weights: {
      screen: 35,
      performance: 25,
      camera: 10,
      battery: 20,
      value: 10,
    },
  },
  {
    id: 'budget',
    preset: 'value_hunter',
    weights: {
      screen: 15,
      performance: 20,
      camera: 10,
      battery: 15,
      value: 40,
    },
  },
  {
    id: 'value_hunter',
    preset: 'value_hunter',
    weights: {
      screen: 15,
      performance: 20,
      camera: 10,
      battery: 15,
      value: 40,
    },
  },
];

const VERSUS_PERSONA_BY_ID: ReadonlyMap<string, VersusPersonaConfig> = new Map(
  VERSUS_PERSONAS.map((persona) => [persona.id, persona])
);

const WEIGHT_PARAMS = {
  screen: 'w_screen',
  performance: 'w_performance',
  camera: 'w_camera',
  battery: 'w_battery',
  value: 'w_value',
} as const;

type WeightKey = keyof typeof WEIGHT_PARAMS;

const WEIGHT_KEYS: readonly WeightKey[] = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
];

const DEFAULT_EQUAL_WEIGHTS: LeaderboardCriteriaWeights = {
  screen: 20,
  performance: 20,
  camera: 20,
  battery: 20,
  value: 20,
};

function readWeightParam(
  searchParams: URLSearchParams,
  key: WeightKey
): number | null {
  const raw = safeSearchParam(searchParams, WEIGHT_PARAMS[key]);
  if (raw === null) return null;
  const num = parseFiniteDecimalInput(raw);
  return Number.isFinite(num)
    ? normalizeZero(Math.max(0, Math.min(100, num)))
    : null;
}

// Weights as percentages of their total; equal when all are 0.
function toPercentWeights(
  w: LeaderboardCriteriaWeights
): LeaderboardCriteriaWeights {
  let total = 0;
  for (let i = 0; i < WEIGHT_KEYS.length; i += 1) {
    const key = WEIGHT_KEYS[i]!;
    const val = readOwnFiniteNullableNumber(w, key);
    if (val !== null && val > 0) {
      total += val;
    }
  }
  if (!(total > 0) || !Number.isFinite(total)) {
    return { ...DEFAULT_EQUAL_WEIGHTS };
  }
  const out = {} as LeaderboardCriteriaWeights;
  for (let i = 0; i < WEIGHT_KEYS.length; i += 1) {
    const key = WEIGHT_KEYS[i]!;
    const val = readOwnFiniteNullableNumber(w, key);
    const safeVal = val !== null && val > 0 ? val : 0;
    setOwnProperty(
      out,
      key,
      normalizeZero(roundScore((safeVal / total) * 100, 1))
    );
  }
  return out;
}

// Rounded once, as the page rounds (D3), then put on 10.
function shown10(score5: number): number {
  if (!Number.isFinite(score5)) return 0;
  return normalizeZero(displayedScore5(score5) * 2);
}

// A criterion without a real score on both sides has no winner: its
// scores, delta and winner are null (DOS/Rate#1143).
function formatHeadToHeadRow<TKey extends string>(
  key: TKey,
  a5: number | null,
  b5: number | null,
  winner: 'A' | 'B' | 'tie' | null,
  weightPct: number,
  slugA: string,
  slugB: string
) {
  const safeA5 =
    typeof a5 === 'number' && Number.isFinite(a5) ? normalizeZero(a5) : null;
  const safeB5 =
    typeof b5 === 'number' && Number.isFinite(b5) ? normalizeZero(b5) : null;
  // On 10 from the criterion stars as shown (one decimal on 5), with
  // the versus page's criterion winner (DOS/Rate#1647).
  const a10 = safeA5 != null ? shown10(safeA5) : null;
  const b10 = safeB5 != null ? shown10(safeB5) : null;
  const gap10 =
    winner != null && a10 != null && b10 != null
      ? normalizeZero(roundScore(Math.abs(a10 - b10), 1))
      : null;
  const safeWeightPct = Number.isFinite(weightPct)
    ? normalizeZero(weightPct)
    : 0;
  return {
    criterion: key,
    weight_pct: safeWeightPct,
    score_a_5: safeA5,
    score_a_10: a10,
    score_b_5: safeB5,
    score_b_10: b10,
    delta_10:
      gap10 == null ? null : normalizeZero(winner === 'B' ? -gap10 : gap10),
    winner_slug:
      winner == null
        ? null
        : winner === 'A'
          ? slugA
          : winner === 'B'
            ? slugB
            : 'tie',
  };
}

export async function GET(req: NextRequest) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(req);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleVersusGet(req);
  } catch (err) {
    if (safeIsRateDataUnavailableError(err)) {
      response = NextResponse.json(
        {
          ok: false,
          error: 'Versus comparison is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: ERROR_HEADERS }
      );
    } else {
      response = jsonApiError(
        500,
        'Failed to compute 1v1 Head-to-Head Rate versus verdict',
        safeErrorForApi(err),
        ERROR_HEADERS,
        'INTERNAL_ERROR'
      );
    }
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement reject a built response.
  }

  try {
    const exposeHeaders = response.headers.get('Access-Control-Expose-Headers');
    if (typeof exposeHeaders !== 'string' || exposeHeaders.trim() === '') {
      response.headers.set(
        'Access-Control-Expose-Headers',
        DATA_FRESHNESS_HEADER
      );
    } else if (
      !exposeHeaders.toLowerCase().includes(DATA_FRESHNESS_HEADER.toLowerCase())
    ) {
      response.headers.set(
        'Access-Control-Expose-Headers',
        `${exposeHeaders}, ${DATA_FRESHNESS_HEADER}`
      );
    }
  } catch {
    // Never let CORS expose-header enforcement reject a built response.
  }

  try {
    const existingNosniff = response.headers.get('X-Content-Type-Options');
    if (
      typeof existingNosniff !== 'string' ||
      existingNosniff.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Never let nosniff header enforcement reject a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/versus',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}

async function handleVersusGet(req: NextRequest): Promise<NextResponse> {
  try {
    const extracted = extractVersusSearchParams(req);
    if (extracted.kind === 'error') {
      return jsonApiError(
        500,
        'Failed to compute 1v1 Head-to-Head Rate versus verdict',
        safeErrorForApi(extracted.error),
        ERROR_HEADERS,
        'INTERNAL_ERROR'
      );
    }
    if (extracted.kind === 'invalid_url') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid request URL or query parameters',
          code: 'INVALID_QUERY',
        },
        { status: 400, headers: ERROR_HEADERS }
      );
    }

    const searchParams = extracted.params;
    const locale = safeDisplayLocale(searchParams);
    const parsedSlugs = parseVersusQueryParams(searchParams);

    if (!parsedSlugs) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Missing or invalid 1v1 pair. Provide ?pair=<slugA>-vs-<slugB> or ?slugA=<slugA>&slugB=<slugB> with two distinct same-category product slugs.',
          code: 'INVALID_QUERY',
        },
        { status: 400, headers: ERROR_HEADERS }
      );
    }

    const safeParsedSlugs = sanitizePairSlugs(parsedSlugs);
    const asTyped =
      parseVersusQueryParams(searchParams, 120, true) ?? safeParsedSlugs;
    const safeAsTyped = sanitizePairSlugs(asTyped);
    const typedA = splitComparePinToken(safeAsTyped[0], true);
    const typedB = splitComparePinToken(safeAsTyped[1], true);
    const aInItemGrammar = ITEM_RESOLVER_SLUG_REGEX.test(typedA.slug);
    const bInItemGrammar = ITEM_RESOLVER_SLUG_REGEX.test(typedB.slug);
    if (
      (!aInItemGrammar && typedA.variantKey !== null) ||
      (!bInItemGrammar && typedB.variantKey !== null)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Could not resolve two same-category master products for 1v1 comparison. Verify both slugs exist and belong to the same hardware category.',
          code: 'NOT_FOUND',
          requested_pair: safeParsedSlugs,
        },
        { status: 404, headers: ERROR_HEADERS }
      );
    }

    const hasPinnedVariant =
      typedA.variantKey !== null || typedB.variantKey !== null;
    let plan: VersusPlan | null = null;
    let versusPlanDegraded = false;
    if (aInItemGrammar && bInItemGrammar) {
      const planResult = await resolveVersusPlanResult(
        typedA.slug,
        typedB.slug
      );
      if (isPlainRecord(planResult)) {
        if (readOwnProperty(planResult, 'degraded') === true) {
          versusPlanDegraded = true;
        }
        plan =
          (readOwnProperty(planResult, 'plan') as
            VersusPlan | null | undefined) ?? null;
      }
      if (plan?.kind === 'not_found') {
        return NextResponse.json(
          {
            ok: false,
            error:
              'Could not resolve two same-category master products for 1v1 comparison. Verify both slugs exist and belong to the same hardware category.',
            code: 'NOT_FOUND',
            requested_pair: safeParsedSlugs,
          },
          { status: 404, headers: ERROR_HEADERS }
        );
      }
    }

    let effectivePair: [string, string] = safeParsedSlugs;
    if (plan?.kind === 'render' && !hasPinnedVariant) {
      effectivePair = sanitizePairSlugs([plan.slugA, plan.slugB]);
    } else if (plan || hasPinnedVariant || aInItemGrammar !== bInItemGrammar) {
      const resolved =
        (await resolveCompareSlugs([])) === null
          ? null
          : await resolveExtendedVersusTargets(safeAsTyped);
      if (resolved) {
        const denseResolved = collectDenseArrayItems<string>(resolved, 2);
        if (
          denseResolved.length < 2 ||
          !denseResolved[0] ||
          !denseResolved[1]
        ) {
          return NextResponse.json(
            {
              ok: false,
              error:
                'Could not resolve two same-category master products for 1v1 comparison. Verify both slugs exist and belong to the same hardware category.',
              code: 'NOT_FOUND',
              requested_pair: safeParsedSlugs,
            },
            { status: 404, headers: ERROR_HEADERS }
          );
        }
        effectivePair = sanitizePairSlugs([denseResolved[0], denseResolved[1]]);
      }
    }

    const rawCompared = await getCachedCompareMasterProducts(
      effectivePair.join(',')
    );
    const compared = collectDenseArrayItems<(typeof rawCompared)[number]>(
      rawCompared,
      2
    );

    if (compared.length < 2 || !compared[0] || !compared[1]) {
      if (versusPlanDegraded) {
        throw new RateDataUnavailableError('versus route plan', {
          message: 'Item versus plan lookup temporarily unavailable',
        });
      }
      return NextResponse.json(
        {
          ok: false,
          error:
            'Could not resolve two same-category master products for 1v1 comparison. Verify both slugs exist and belong to the same hardware category.',
          code: 'NOT_FOUND',
          requested_pair: safeParsedSlugs,
        },
        { status: 404, headers: ERROR_HEADERS }
      );
    }

    const category = getMasterProductCategorySlug(compared[0]);
    const prodA = applyCategorySpecTemplate(category, compared[0]);
    const prodB = applyCategorySpecTemplate(
      getMasterProductCategorySlug(compared[1]),
      compared[1]
    );

    // filtered_noise_review_count counts stored reviews only (DOS/Rate#1139).
    // On a read failure no product claims a blocked count, which is still true,
    // but the response must not cache publicly with s-maxage (DOS/Rate#4895).
    let filteredCountsDegraded = false;
    const rawFilteredReviewCounts =
      await getCachedFilteredReviewCountsByMaster().catch(() => {
        filteredCountsDegraded = true;
        return {} as Record<string, number>;
      });
    const filteredReviewCounts = sanitizeFilteredReviewCounts(
      rawFilteredReviewCounts
    );
    const rawScoreA = scoreMasterProductForLeaderboard(
      prodA,
      'combined',
      filteredReviewCounts
    );
    const scoreA = rawScoreA.slug
      ? rawScoreA
      : { ...rawScoreA, slug: prodA.slug };
    const rawScoreB = scoreMasterProductForLeaderboard(
      prodB,
      'combined',
      filteredReviewCounts
    );
    const scoreB = rawScoreB.slug
      ? rawScoreB
      : { ...rawScoreB, slug: prodB.slug };

    const requestedPersonaId = sanitizeLoneSurrogates(
      parseBoundedStringParam(safeSearchParam(searchParams, 'persona'), 32) ||
        'balanced'
    )
      .toLowerCase()
      .trim();
    const matchedPersona =
      VERSUS_PERSONA_BY_ID.get(requestedPersonaId) ?? VERSUS_PERSONAS[0]!;

    const explicitWeights = {} as Record<WeightKey, number | null>;
    let hasCustomWeights = false;
    const sanitizedWeights = {} as LeaderboardCriteriaWeights;
    for (let i = 0; i < WEIGHT_KEYS.length; i += 1) {
      const key = WEIGHT_KEYS[i]!;
      const parsedWeight = readWeightParam(searchParams, key);
      setOwnProperty(explicitWeights, key, parsedWeight);
      if (parsedWeight !== null) {
        hasCustomWeights = true;
      }
      setOwnProperty(
        sanitizedWeights,
        key,
        parsedWeight ?? matchedPersona.weights[key]
      );
    }
    const normalizedWeights = toPercentWeights(sanitizedWeights);

    // The criteria both products have a score for past the ranking
    // threshold (D9); a criterion outside them is not won or lost
    // (DOS/Rate#1143).
    const comparedCriteria = sharedScoredCriteria(
      scoreA.rankCriteria,
      scoreB.rankCriteria
    );

    // The same result as the versus page, from the same function and with
    // the same preset fallback (DOS/Rate#1647). The final winner and the tie
    // read the overall rating as shown (`rating_score_5`, or the composite
    // for a model with no buyer rating yet, `overall_score_source` says
    // which), whatever weights are asked for: the overall stars are the final
    // comparison. On a tie the higher
    // unrounded score, the lower price, then the pair's canonical first slug
    // pick `overall_winner`. A preset or custom weights only add
    // `persona_result`: 0.35 * rating + 0.65 * the weighted shared criteria.
    const versus = computeVersusResult(
      scoreA,
      scoreB,
      hasCustomWeights ? 'custom' : matchedPersona.preset,
      sanitizedWeights
    );
    const overall = versus.overall;
    // The weights the pair is scored with, after the preset fallback.
    const appliedWeights = toPercentWeights(versus.appliedWeights);
    const byWeights = versus.persona ?? overall;
    const overallA5 = normalizeZero(displayedScore5(overall.finalA)) || null;
    const overallB5 = normalizeZero(displayedScore5(overall.finalB)) || null;
    const customScoreA5 = Number.isFinite(byWeights.finalA)
      ? normalizeZero(byWeights.finalA)
      : 0;
    const customScoreB5 = Number.isFinite(byWeights.finalB)
      ? normalizeZero(byWeights.finalB)
      : 0;
    const customScoreA10 = shown10(customScoreA5);
    const customScoreB10 = shown10(customScoreB5);
    const priceSide = comparePositiveMinPrices(
      scoreA.minPrice,
      scoreB.minPrice
    );

    const isTie = overall.tie;
    const winnerSide = overall.winnerSide;
    const winnerScore = winnerSide === 'A' ? scoreA : scoreB;
    // The gap between the overall stars as shown, on 10; null when one side
    // has no score, as the page shows no gap then.
    const margin10 =
      overallA5 != null && overallB5 != null
        ? normalizeZero(roundScore(Math.abs(overallA5 - overallB5) * 2, 1))
        : overallA5 == null && overallB5 == null
          ? 0
          : null;
    const personaResult = versus.persona
      ? {
          persona: versus.appliedPersona,
          basis: versus.persona.basis,
          is_tie: versus.persona.tie,
          winner_slug: versus.persona.winner.slug,
          score_a_5: Number.isFinite(versus.persona.finalA)
            ? normalizeZero(versus.persona.finalA)
            : 0,
          score_a_10: shown10(versus.persona.finalA),
          score_b_5: Number.isFinite(versus.persona.finalB)
            ? normalizeZero(versus.persona.finalB)
            : 0,
          score_b_10: shown10(versus.persona.finalB),
        }
      : null;

    const rawCriteriaH2H = collectDenseArrayItems<
      ReturnType<typeof versusCriteriaHeadToHead>[number]
    >(versusCriteriaHeadToHead(scoreA, scoreB));
    const criteriaHeadToHead: ReturnType<typeof formatHeadToHeadRow>[] = [];
    for (let i = 0; i < rawCriteriaH2H.length; i += 1) {
      const row = rawCriteriaH2H[i];
      if (!row) continue;
      appendItem(
        criteriaHeadToHead,
        formatHeadToHeadRow(
          row.key,
          readOwnFiniteNullableNumber(scoreA.criteria, row.key),
          readOwnFiniteNullableNumber(scoreB.criteria, row.key),
          row.winner,
          readOwnFiniteNullableNumber(appliedWeights, row.key) ?? 0,
          scoreA.slug,
          scoreB.slug
        )
      );
    }

    const rawCategoryH2H = collectDenseArrayItems<
      ReturnType<typeof versusCategoryCriteriaHeadToHead>[number]
    >(versusCategoryCriteriaHeadToHead(scoreA, scoreB));
    const categoryCriteriaHeadToHead: Array<
      ReturnType<typeof formatHeadToHeadRow> & {
        label: { vi: string; en: string };
      }
    > = [];
    for (let i = 0; i < rawCategoryH2H.length; i += 1) {
      const row = rawCategoryH2H[i];
      if (!row) continue;
      appendItem(categoryCriteriaHeadToHead, {
        ...formatHeadToHeadRow(
          row.key,
          row.aVal,
          row.bVal,
          row.winner,
          row.criterion.weight,
          scoreA.slug,
          scoreB.slug
        ),
        label: {
          vi: sanitizeLoneSurrogates(row.criterion.label.vi),
          en: sanitizeLoneSurrogates(row.criterion.label.en),
        },
      });
    }

    const bothPriced =
      Number.isFinite(scoreA.minPrice) &&
      scoreA.minPrice > 0 &&
      Number.isFinite(scoreB.minPrice) &&
      scoreB.minPrice > 0;
    const priceDeltaVnd = bothPriced
      ? normalizeZero(Math.abs(scoreA.minPrice - scoreB.minPrice))
      : 0;
    const minOfTwoPrices = bothPriced
      ? normalizeZero(Math.min(scoreA.minPrice, scoreB.minPrice))
      : 0;
    const rawPriceDeltaPercent =
      minOfTwoPrices > 0
        ? Number(((priceDeltaVnd / minOfTwoPrices) * 100).toFixed(1))
        : 0;
    const priceDeltaPercent = Number.isFinite(rawPriceDeltaPercent)
      ? normalizeZero(rawPriceDeltaPercent)
      : 0;
    const cheaperSlug =
      priceSide === 'A'
        ? scoreA.slug
        : priceSide === 'B'
          ? scoreB.slug
          : priceSide;

    const planCanonicalUrl =
      plan?.kind === 'render'
        ? plan.canonical
        : plan?.kind === 'redirect'
          ? plan.to
          : null;
    const isNonRetailA = isNonRetailCategoryOrEntity(
      getMasterProductCategorySlug(prodA),
      prodA.entity_type
    );
    const isNonRetailB = isNonRetailCategoryOrEntity(
      getMasterProductCategorySlug(prodB),
      prodB.entity_type
    );
    const retailMasterIds: string[] = [];
    if (!isNonRetailA) appendItem(retailMasterIds, prodA.id);
    if (!isNonRetailB) appendItem(retailMasterIds, prodB.id);
    const [offersByMaster, itemSlugsResult] = await Promise.all([
      retailMasterIds.length > 0
        ? getMasterProductOffersBatch(retailMasterIds)
        : Promise.resolve(new Map<string, MerchantOffer[]>()),
      planCanonicalUrl
        ? Promise.resolve({ slugs: null, degraded: false })
        : getItemSlugsForResult([scoreA.slug, scoreB.slug]).catch(() => ({
            slugs: null,
            degraded: true,
          })),
    ]);
    const itemSlugsDegraded =
      !isPlainRecord(itemSlugsResult) ||
      readOwnProperty(itemSlugsResult, 'degraded') !== false;
    const itemSlugBySlug = isPlainRecord(itemSlugsResult)
      ? ((readOwnProperty(itemSlugsResult, 'slugs') as Record<
          string,
          string
        > | null) ?? null)
      : null;
    const cacheDegraded =
      filteredCountsDegraded || itemSlugsDegraded || versusPlanDegraded;
    const resolvedVersusUrl = sanitizeLoneSurrogates(
      planCanonicalUrl ?? versusHref(scoreA.slug, scoreB.slug, itemSlugBySlug)
    );
    const offersA = safeIsMap(offersByMaster)
      ? collectDenseArrayItems<MerchantOffer>(offersByMaster.get(prodA.id))
      : [];
    const offersB = safeIsMap(offersByMaster)
      ? collectDenseArrayItems<MerchantOffer>(offersByMaster.get(prodB.id))
      : [];
    const rawSignalA = isNonRetailA
      ? EMPTY_RADAR_SIGNAL
      : computeProductRadarSignal(prodA, offersA);
    const rawSignalB = isNonRetailB
      ? EMPTY_RADAR_SIGNAL
      : computeProductRadarSignal(prodB, offersB);
    const radarSignalA = radarExportFields(rawSignalA);
    const radarSignalB = radarExportFields(rawSignalB);

    const directory = getCategoryFilterSchema(category).directorySlug;
    const categoryCriteriaKeys = [...categoryCriteriaForSlug(category)];
    const displayNameA = sanitizeLoneSurrogates(
      formatProductDisplayTitle(prodA, locale, {
        categorySlug: scoreA.categorySlug,
      })
    );
    const displayNameB = sanitizeLoneSurrogates(
      formatProductDisplayTitle(prodB, locale, {
        categorySlug: scoreB.categorySlug,
      })
    );
    const safeKeySpecsA = sanitizeSpecRecord(prodA.key_specs);
    const safeSpecsA = sanitizeSpecRecord(prodA.specifications);
    const safeKeySpecsB = sanitizeSpecRecord(prodB.key_specs);
    const safeSpecsB = sanitizeSpecRecord(prodB.specifications);

    return NextResponse.json(
      {
        ok: true,
        directory,
        category,
        category_criteria_keys: categoryCriteriaKeys,
        // The pair in its canonical order (sides sorted, the order of its
        // one URL) and the other order (DOS/Rate#1367).
        versus_pair: canonicalVersusOrder(scoreA.slug, scoreB.slug).join(
          '-vs-'
        ),
        swap_pair: canonicalVersusOrder(scoreA.slug, scoreB.slug)
          .reverse()
          .join('-vs-'),
        versus_url: resolvedVersusUrl,
        compare_matrix_url: `/compare?cat=${category}&slugs=${scoreA.slug},${scoreB.slug}`,
        persona: matchedPersona.id,
        // The page preset the pair is scored with: `default` when the
        // requested one cannot weigh this pair (DOS/Rate#1556, #1647).
        applied_persona: versus.appliedPersona,
        weights: normalizedWeights,
        applied_weights: appliedWeights,
        // What the custom weighted scores weigh: the shown rating alone, or
        // 0.35 * rating + 0.65 * the weighted criteria both products have a
        // real score for (`compared_criteria`).
        custom_weighted_basis: byWeights.basis,
        // The lead under the asked preset or weights; null with the default
        // weights. It never replaces `overall_winner` (DOS/Rate#1647).
        persona_result: personaResult,
        compared_criteria: comparedCriteria,
        deal_radar: {
          productA: radarSignalA,
          productB: radarSignalB,
        },
        // Level at the shown precision: overall_winner is then only the
        // tie-break (DOS/Rate#1209, DOS/Rate#1545).
        is_tie: isTie,
        overall_winner: {
          side: winnerSide,
          slug: winnerScore.slug,
          name: sanitizeLoneSurrogates(winnerScore.name),
          display_name: winnerSide === 'A' ? displayNameA : displayNameB,
          brand: sanitizeLoneSurrogates(winnerScore.brand),
          combined_score_5: normalizeZero(winnerScore.combinedScore5),
          combined_score_10: normalizeZero(
            roundScore(winnerScore.combinedScore5 * 2, 1)
          ),
          // The deciding score; the weighted ones are in `persona_result`.
          overall_score_5: winnerSide === 'A' ? overallA5 : overallB5,
          overall_score_source:
            winnerSide === 'A' ? overall.sourceA : overall.sourceB,
          overall_score_10:
            (winnerSide === 'A' ? overallA5 : overallB5) != null
              ? shown10(winnerSide === 'A' ? overall.finalA : overall.finalB)
              : null,
          margin_10: margin10,
          min_price: normalizeZero(winnerScore.minPrice),
        },
        price_comparison: {
          min_price_a: normalizeZero(scoreA.minPrice),
          min_price_b: normalizeZero(scoreB.minPrice),
          cheaper_slug: cheaperSlug,
          price_delta_vnd: priceDeltaVnd,
          price_delta_percent: priceDeltaPercent,
        },
        criteria_head_to_head: criteriaHeadToHead,
        category_criteria_head_to_head: categoryCriteriaHeadToHead,
        product_a: {
          slug: scoreA.slug,
          name: sanitizeLoneSurrogates(scoreA.name),
          display_name: displayNameA,
          brand: sanitizeLoneSurrogates(scoreA.brand),
          model: sanitizeLoneSurrogates(scoreA.model),
          category: scoreA.categorySlug,
          product_url: scoreA.productHref,
          thumbnail: scoreA.thumbnail,
          combined_score_5: normalizeZero(scoreA.combinedScore5),
          combined_score_10: normalizeZero(
            roundScore(scoreA.combinedScore5 * 2, 1)
          ),
          custom_weighted_score_5: customScoreA5,
          custom_weighted_score_10: customScoreA10,
          user_score_5: normalizeZero(scoreA.userScore5),
          rating_score_5:
            normalizeZero(displayedScore5(scoreA.userScore5)) || null,
          overall_score_5: overallA5,
          // `buyers`, or `expert_criteria` for a model with no buyer rating
          // yet (its composite), as the page labels it (DOS/Rate#1663).
          overall_score_source: overall.sourceA,
          expert_score_10: scoreA.expertScore10,
          expert_score_origin:
            scoreA.expertScoreOrigin ?? readExpertScoreOrigin(scoreA.product),
          authentic_review_count: scoreA.authenticReviewCount,
          filtered_noise_review_count: scoreA.filteredNoiseReviewCount,
          criteria_scores: scoreA.criteria,
          category_criteria_scores: scoreA.categoryCriteria,
          min_price: normalizeZero(scoreA.minPrice),
          max_price: normalizeZero(scoreA.maxPrice),
          merchant_count: scoreA.merchantCount,
          key_specs: safeKeySpecsA,
          specifications: safeSpecsA,
          deal_radar: radarExportFields(rawSignalA),
          radar_signal: radarSignalA,
        },
        product_b: {
          slug: scoreB.slug,
          name: sanitizeLoneSurrogates(scoreB.name),
          display_name: displayNameB,
          brand: sanitizeLoneSurrogates(scoreB.brand),
          model: sanitizeLoneSurrogates(scoreB.model),
          category: scoreB.categorySlug,
          product_url: scoreB.productHref,
          thumbnail: scoreB.thumbnail,
          combined_score_5: normalizeZero(scoreB.combinedScore5),
          combined_score_10: normalizeZero(
            roundScore(scoreB.combinedScore5 * 2, 1)
          ),
          custom_weighted_score_5: customScoreB5,
          custom_weighted_score_10: customScoreB10,
          user_score_5: normalizeZero(scoreB.userScore5),
          rating_score_5:
            normalizeZero(displayedScore5(scoreB.userScore5)) || null,
          overall_score_5: overallB5,
          overall_score_source: overall.sourceB,
          expert_score_10: scoreB.expertScore10,
          expert_score_origin:
            scoreB.expertScoreOrigin ?? readExpertScoreOrigin(scoreB.product),
          authentic_review_count: scoreB.authenticReviewCount,
          filtered_noise_review_count: scoreB.filteredNoiseReviewCount,
          criteria_scores: scoreB.criteria,
          category_criteria_scores: scoreB.categoryCriteria,
          min_price: normalizeZero(scoreB.minPrice),
          max_price: normalizeZero(scoreB.maxPrice),
          merchant_count: scoreB.merchantCount,
          key_specs: safeKeySpecsB,
          specifications: safeSpecsB,
          deal_radar: radarExportFields(rawSignalB),
          radar_signal: radarSignalB,
        },
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': cacheDegraded
            ? 'no-store'
            : 'public, s-maxage=300, stale-while-revalidate=600',
          'X-Content-Type-Options': 'nosniff',
          [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(
            compared,
            offersByMaster
          ),
        },
      }
    );
  } catch (err) {
    if (safeIsRateDataUnavailableError(err)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Versus comparison is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: ERROR_HEADERS }
      );
    }
    return jsonApiError(
      500,
      'Failed to compute 1v1 Head-to-Head Rate versus verdict',
      safeErrorForApi(err),
      ERROR_HEADERS,
      'INTERNAL_ERROR'
    );
  }
}
