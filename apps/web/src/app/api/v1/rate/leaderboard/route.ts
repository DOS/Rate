import { NextRequest, NextResponse } from 'next/server';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  computeProductRadarSignal,
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProducts,
  getMasterProductCategorySlug,
  getMasterProductOffersBatch,
} from '@/server/rate';
import { EMPTY_RADAR_SIGNAL, radarExportFields } from '@/lib/deal-radar';
import type { MerchantOffer } from '@/lib/rate-api';
import { isNonRetailCategoryOrEntity } from '@/lib/rate-domain';
import { readExpertScoreOrigin } from '@/lib/expert-citations';
import { getCategoryFilterSchema } from '@/lib/category-filters';
import {
  categoryCriteriaForSlug,
  displayedScore5,
  normalizeLeaderboardCategory,
  normalizeLeaderboardCriterion,
  normalizeLeaderboardPriceSegment,
  rankMasterProductsForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { parseApiDisplayLocale } from '../display-name';

export const revalidate = 60;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_QUERY_PARAMS = 64;
const MAX_LEADERBOARD_ITEMS = 500;
const MAX_KEY_SPEC_DEPTH = 4;
const MAX_KEY_SPEC_KEYS = 64;
const MAX_KEY_SPEC_ARRAY_ITEMS = 64;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function safeFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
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

function safeGetOwn(obj: unknown, key: string): unknown {
  if (UNSAFE_KEYS.has(key) || obj === null || typeof obj !== 'object') {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
      appendItem(out, key);
    }
  }
  return out;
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

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_LEADERBOARD_ITEMS
): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_KEY_SPEC_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;
  if (safeIsArray(value)) {
    const dense = denseArrayItems<unknown>(value, MAX_KEY_SPEC_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < dense.length; i += 1) {
      appendItem(out, sanitizeJsonValue(dense[i], depth + 1));
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const keys = safeOwnRecordKeys(value);
    const out: Record<string, unknown> = {};
    const limit = Math.min(keys.length, MAX_KEY_SPEC_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
      const prop = safeGetOwn(value, key);
      if (prop === undefined) continue;
      setOwnProperty(out, cleanKey, sanitizeJsonValue(prop, depth + 1));
    }
    return out;
  }
  return undefined;
}

function sanitizeFilteredReviewCounts(
  rawCounts: unknown
): Record<string, number> {
  const out = Object.create(null) as Record<string, number>;
  if (!isPlainRecord(rawCounts)) return out;
  const keys = safeOwnRecordKeys(rawCounts);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
    const val = safeFiniteNumber(safeGetOwn(rawCounts, key));
    if (val !== null && val >= 0) {
      setOwnProperty(out, cleanKey, val);
    }
  }
  return out;
}

function sanitizeSearchParams(
  rawParams: URLSearchParams | null | undefined
): URLSearchParams {
  const clean = new URLSearchParams();
  if (!rawParams || typeof rawParams.entries !== 'function') {
    return clean;
  }
  try {
    let count = 0;
    for (const [rawKey, rawVal] of rawParams.entries()) {
      if (count >= MAX_QUERY_PARAMS) break;
      count += 1;
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || UNSAFE_KEYS.has(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return clean;
  }
  return clean;
}

function safeDisplayLocale(req: NextRequest) {
  try {
    return parseApiDisplayLocale(req);
  } catch {
    return 'vi' as const;
  }
}

function safeMapGetOffers(
  offersMap: unknown,
  masterId: string
): MerchantOffer[] {
  try {
    if (offersMap instanceof Map) {
      return denseArrayItems<MerchantOffer>(
        offersMap.get(masterId),
        MAX_LEADERBOARD_ITEMS
      );
    }
  } catch {
    // Fall back to empty offers list if map access throws.
  }
  return [];
}

function safeCriteriaKeys(slug: string): string[] {
  const raw = categoryCriteriaForSlug(slug);
  const dense = denseArrayItems<string>(raw, 32);
  const out: string[] = [];
  for (let i = 0; i < dense.length; i += 1) {
    const key = dense[i];
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
      appendItem(out, sanitizeLoneSurrogates(key));
    }
  }
  return out;
}

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

export async function GET(req: NextRequest) {
  try {
    const searchParams = sanitizeSearchParams(new URL(req.url).searchParams);
    const locale = safeDisplayLocale(req);
    const rawCat = (
      parseBoundedStringParam(
        searchParams.get('category') || searchParams.get('cat'),
        32
      ) || 'smartphones'
    )
      .toLowerCase()
      .trim();
    const category =
      rawCat === 'all' ? 'all' : normalizeLeaderboardCategory(rawCat);
    const criterion = normalizeLeaderboardCriterion(
      searchParams.get('criterion')
    );
    const priceSegment = normalizeLeaderboardPriceSegment(
      searchParams.get('price')
    );
    const brand =
      parseBoundedStringParam(searchParams.get('brand'), 64) || 'all';
    const query = parseBoundedStringParam(searchParams.get('q'), 160) || '';
    const limit = normalizeZero(
      parseBoundedIntParam(searchParams.get('limit'), 20, 1, 50)
    );

    // Brand, price segment, query and the criterion ranking all run on this
    // list, so it must be the whole category, not its 100 best-rated models
    // (DOS/Rate#473). 500 is getMasterProducts' cap.
    const [rawProducts, rawFilteredReviewCounts] = await Promise.all([
      getCachedMasterProducts({
        categorySlug: category,
        limit: 500,
        sort: 'rating_desc',
      }),
      // A failed count read shows no blocked count (still true) instead of
      // failing the whole ranking (DOS/Rate#1139).
      getCachedFilteredReviewCountsByMaster().catch(
        () => ({}) as Record<string, number>
      ),
    ]);

    const allProducts = denseArrayItems<(typeof rawProducts)[number]>(
      rawProducts,
      MAX_LEADERBOARD_ITEMS
    );
    const filteredReviewCounts = sanitizeFilteredReviewCounts(
      rawFilteredReviewCounts
    );

    const scopedProducts: typeof allProducts = [];
    for (let i = 0; i < allProducts.length; i += 1) {
      const p = allProducts[i];
      if (!isPlainRecord(p)) continue;
      appendItem(
        scopedProducts,
        applyCategorySpecTemplate(getMasterProductCategorySlug(p), p)
      );
    }

    const rawRanked = rankMasterProductsForLeaderboard(scopedProducts, {
      category,
      criterion,
      priceSegment,
      brand,
      query,
      filteredReviewCounts,
    });
    const ranked = denseArrayItems<(typeof rawRanked)[number]>(
      rawRanked,
      MAX_LEADERBOARD_ITEMS
    );

    const pageCount = Math.min(ranked.length, limit);
    const pageRanked: typeof ranked = [];
    for (let i = 0; i < pageCount; i += 1) {
      const entry = ranked[i];
      if (entry) appendItem(pageRanked, entry);
    }

    const retailMasterIds: string[] = [];
    for (let i = 0; i < pageRanked.length; i += 1) {
      const r = pageRanked[i];
      if (!r || !isPlainRecord(r.product)) continue;
      if (isNonRetailCategoryOrEntity(r.categorySlug, r.product.entity_type)) {
        continue;
      }
      const id = safeGetOwn(r.product, 'id');
      if (typeof id === 'string' && id.length > 0) {
        appendItem(retailMasterIds, id);
      }
    }

    const offersByMasterId =
      retailMasterIds.length > 0
        ? await getMasterProductOffersBatch(retailMasterIds)
        : new Map<string, MerchantOffer[]>();

    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < pageRanked.length; i += 1) {
      const r = pageRanked[i];
      if (!r || !isPlainRecord(r.product)) continue;
      const isNonRetail = isNonRetailCategoryOrEntity(
        r.categorySlug,
        r.product.entity_type
      );
      const offers = isNonRetail
        ? []
        : safeMapGetOffers(offersByMasterId, r.product.id);
      const rawSignal = isNonRetail
        ? EMPTY_RADAR_SIGNAL
        : computeProductRadarSignal(r.product, offers);
      const rawKeySpecs = safeGetOwn(r.product, 'key_specs');
      const keySpecs = isPlainRecord(rawKeySpecs)
        ? (sanitizeJsonValue(rawKeySpecs) as Record<string, unknown>)
        : {};
      const ratingScore = displayedScore5(r.userScore5);
      const item = {
        rank: normalizeZero(r.rank),
        slug: sanitizeLoneSurrogates(r.slug),
        name: sanitizeLoneSurrogates(r.name),
        display_name: sanitizeLoneSurrogates(
          formatProductDisplayTitle(r.product, locale, {
            categorySlug: r.categorySlug,
          })
        ),
        brand: sanitizeLoneSurrogates(r.brand),
        model: sanitizeLoneSurrogates(r.model),
        category: sanitizeLoneSurrogates(r.categorySlug),
        product_url: sanitizeLoneSurrogates(r.productHref),
        thumbnail:
          typeof r.thumbnail === 'string'
            ? sanitizeLoneSurrogates(r.thumbnail)
            : r.thumbnail,
        active_criterion: criterion,
        active_score_5: normalizeZero(r.activeScore5),
        active_score_10: normalizeZero(r.activeScore10),
        combined_score_5: normalizeZero(r.combinedScore5),
        user_score_5: normalizeZero(r.userScore5),
        rating_score_5: ratingScore ? normalizeZero(ratingScore) : null,
        expert_score_10:
          typeof r.expertScore10 === 'number' &&
          Number.isFinite(r.expertScore10)
            ? normalizeZero(r.expertScore10)
            : r.expertScore10,
        expert_score_origin:
          r.expertScoreOrigin ?? readExpertScoreOrigin(r.product),
        authentic_review_count: normalizeZero(r.authenticReviewCount),
        filtered_noise_review_count: normalizeZero(r.filteredNoiseReviewCount),
        criteria_scores: r.criteria,
        category_criteria_scores: r.categoryCriteria,
        category_criteria_keys: safeCriteriaKeys(r.categorySlug),
        min_price:
          typeof r.minPrice === 'number' && Number.isFinite(r.minPrice)
            ? normalizeZero(r.minPrice)
            : r.minPrice,
        max_price:
          typeof r.maxPrice === 'number' && Number.isFinite(r.maxPrice)
            ? normalizeZero(r.maxPrice)
            : r.maxPrice,
        merchant_count: normalizeZero(r.merchantCount),
        key_specs: keySpecs,
        deal_radar: radarExportFields(rawSignal),
        radar_signal: radarExportFields(rawSignal),
      };
      appendItem(items, item);
    }

    const firstCategory =
      items.length > 0 && typeof items[0]?.category === 'string'
        ? items[0].category
        : undefined;
    const compareCategory =
      category === 'all' ? firstCategory || 'smartphones' : category;
    const seenCompareItemIds = new Set<string>();
    const top3Slugs: string[] = [];
    const top3Limit = Math.min(pageRanked.length, 3);
    for (let i = 0; i < top3Limit; i += 1) {
      const r = pageRanked[i];
      if (!r || !isPlainRecord(r.product)) continue;
      if (category === 'all' && r.categorySlug !== compareCategory) {
        continue;
      }
      const rawItemId = safeGetOwn(r.product, 'item_id');
      const itemId =
        typeof rawItemId === 'string'
          ? sanitizeLoneSurrogates(rawItemId).trim()
          : '';
      if (itemId) {
        if (seenCompareItemIds.has(itemId)) continue;
        seenCompareItemIds.add(itemId);
      }
      const cleanSlug =
        typeof r.slug === 'string' ? sanitizeLoneSurrogates(r.slug) : '';
      if (cleanSlug) {
        appendItem(top3Slugs, cleanSlug);
      }
    }

    const encodedTop3Slugs: string[] = [];
    for (let i = 0; i < top3Slugs.length; i += 1) {
      const slug = top3Slugs[i];
      if (slug) appendItem(encodedTop3Slugs, encodeURIComponent(slug));
    }
    const compareTop3Url =
      encodedTop3Slugs.length >= 2
        ? `/compare?cat=${encodeURIComponent(compareCategory)}&slugs=${encodedTop3Slugs.join(',')}`
        : null;

    const directory =
      category === 'all'
        ? 'all'
        : getCategoryFilterSchema(category).directorySlug;

    const podiumTop3: Array<Record<string, unknown>> = [];
    const podiumLimit = Math.min(items.length, 3);
    for (let i = 0; i < podiumLimit; i += 1) {
      const item = items[i];
      if (item) appendItem(podiumTop3, item);
    }

    const payload = {
      directory,
      category,
      criterion,
      price_segment: priceSegment,
      brand,
      category_criteria_keys:
        category === 'all' ? null : safeCriteriaKeys(category),
      total_matched: normalizeZero(ranked.length),
      returned_count: normalizeZero(items.length),
      compare_top_3_url: compareTop3Url,
      podium_top_3: podiumTop3,
      items,
    };

    return NextResponse.json(
      {
        ok: true,
        ...payload,
        data: payload,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        },
      }
    );
  } catch (err) {
    return jsonApiError(
      500,
      'Failed to compute Rate leaderboard ranking',
      safeIsError(err) ? err : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
