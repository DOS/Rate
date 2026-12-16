import { NextRequest, NextResponse } from 'next/server';
import {
  isNonRetailCategoryOrEntity,
  productRatingScore5,
} from '@/lib/rate-domain';
import {
  filterExpertCriteriaScoresForOrigin,
  readExpertScoreOrigin,
} from '@/lib/expert-citations';
import type { MerchantOffer } from '@/lib/rate-api';
import {
  getCachedCompareMasterProducts,
  getCachedMasterProductBySlug,
  getMasterProductCategorySlug,
  getMasterProductHref,
  getMasterProductOffersBatch,
} from '@/server/rate';
import { computeProductRadarSignal } from '@/server/rate/deals';
import { EMPTY_RADAR_SIGNAL, radarExportFields } from '@/lib/deal-radar';
import { isOfferCurrent } from '@/lib/product-market-stats';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { listingCountForSaleState, saleStateOfMaster } from '@/lib/sale-state';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseCompareSlugsParam,
  splitComparePinToken,
} from '@/server/rate/api-handler';
import {
  compareTarget,
  lookupSlugAnyCase,
  type CompareResolution,
} from '@/lib/item-compare';
import { resolveCompareSlugs } from '@/server/rate/item-compare';
import { whenItemModel } from '@/server/rate/item-directory';
import {
  getCachedCatalogSlugResolution,
  getCachedItemVariants,
} from '@/server/rate/item-route';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import type { MasterProduct } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
} from '@/server/rate/agent-telemetry';
import { parseApiDisplayLocale, withApiDisplayName } from '../display-name';

const ITEM_RESOLVER_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;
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
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const MAX_QUERY_PARAMS = 64;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function normalizeFiniteOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sanitizeHeaderValue(value: string): string {
  return sanitizeLoneSurrogates(value)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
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

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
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

function forEachDenseOwnItem(
  value: unknown,
  visitor: (item: unknown, index: number) => void
): void {
  if (!safeIsArray(value)) return;
  const len = safeArrayLength(value);
  if (len === 0) return;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(value);
  } catch {
    return;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = value[idx];
    } catch {
      continue;
    }
    visitor(entry, idx);
  }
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

function safeGetSearchParams(request: NextRequest): URLSearchParams {
  try {
    const nextUrl = request.nextUrl;
    if (nextUrl && nextUrl.searchParams) {
      return sanitizeSearchParams(nextUrl.searchParams);
    }
  } catch {
    // Fallback to request.url below.
  }
  try {
    if (typeof request.url === 'string' && request.url.length > 0) {
      return sanitizeSearchParams(new URL(request.url).searchParams);
    }
  } catch {
    // Return empty params on malformed URL or revoked Proxy.
  }
  return new URLSearchParams();
}

function safeGetParam(sp: URLSearchParams, key: string): string | null {
  if (UNSAFE_KEYS.has(key)) return null;
  try {
    const val = sp.get(key);
    return typeof val === 'string' ? sanitizeLoneSurrogates(val) : null;
  } catch {
    return null;
  }
}

function safeParseDisplayLocale(
  request: NextRequest,
  sp: URLSearchParams
): SupportedRateLocale {
  const fromSp = safeGetParam(sp, 'locale');
  if (fromSp !== null) {
    return normalizeRateLocale(fromSp);
  }
  try {
    return parseApiDisplayLocale(request);
  } catch {
    return 'vi';
  }
}

function buildCorsHeaders(
  extra?: Record<string, string>
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  const corsKeys = safeOwnRecordKeys(
    PUBLIC_API_CORS_HEADERS as Record<string, unknown>
  );
  for (let i = 0; i < corsKeys.length; i += 1) {
    const key = corsKeys[i];
    if (key === undefined) continue;
    const val = safeGetOwn(
      PUBLIC_API_CORS_HEADERS as Record<string, unknown>,
      key
    );
    if (typeof val === 'string') {
      setOwnProperty(headers, key, sanitizeLoneSurrogates(val));
    }
  }
  if (extra && isPlainRecord(extra)) {
    const extraKeys = safeOwnRecordKeys(extra);
    for (let i = 0; i < extraKeys.length; i += 1) {
      const key = extraKeys[i];
      if (key === undefined) continue;
      const val = safeGetOwn(extra, key);
      if (typeof val === 'string') {
        const cleanVal = sanitizeHeaderValue(val);
        if (cleanVal.length > 0) {
          setOwnProperty(headers, key, cleanVal);
        }
      }
    }
  }
  return headers;
}

function copySafeOwnProperties(
  target: Record<string, unknown>,
  source: unknown
): void {
  if (!isPlainRecord(source)) return;
  const keys = safeOwnRecordKeys(source);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
    const val = safeGetOwn(source, key);
    setOwnProperty(target, cleanKey, val);
  }
}

function safeDenseStrings(raw: unknown): string[] {
  const out: string[] = [];
  forEachDenseOwnItem(raw, (item) => {
    if (typeof item === 'string') {
      const cleaned = sanitizeLoneSurrogates(item);
      if (cleaned.length > 0) {
        appendItem(out, cleaned);
      }
    }
  });
  return out;
}

function safeDensePlainOffers(rawOffers: unknown): MerchantOffer[] {
  const out: MerchantOffer[] = [];
  forEachDenseOwnItem(rawOffers, (item) => {
    if (isPlainRecord(item)) {
      appendItem(out, item as unknown as MerchantOffer);
    }
  });
  return out;
}

function safeMapGetOffers(
  offersByMasterId: unknown,
  masterId: string
): MerchantOffer[] {
  if (!masterId) return [];
  try {
    if (offersByMasterId instanceof Map) {
      return safeDensePlainOffers(offersByMasterId.get(masterId));
    }
  } catch {
    return [];
  }
  return [];
}

function safeCountCurrentOffers(offers: readonly MerchantOffer[]): number {
  let count = 0;
  for (let i = 0; i < offers.length; i += 1) {
    const offer = offers[i];
    if (!offer) continue;
    try {
      if (isOfferCurrent(offer)) {
        count += 1;
      }
    } catch {
      // Ignore malformed offer records.
    }
  }
  return count;
}

type ResolvedCompareEntry = {
  requested: string;
  variantSlug: string | null;
  deduplicated: boolean;
};

function makePassthroughEntries(
  tokens: readonly string[]
): ResolvedCompareEntry[] {
  const out: ResolvedCompareEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const requested = tokens[i];
    if (typeof requested !== 'string') continue;
    appendItem(out, {
      requested,
      variantSlug: requested,
      deduplicated: false,
    });
  }
  return out;
}

async function resolveCompareEntries(
  requestedTokens: readonly string[]
): Promise<ResolvedCompareEntry[]> {
  const denseTokens = safeDenseStrings(requestedTokens);
  if ((await resolveCompareSlugs([])) === null) {
    return makePassthroughEntries(denseTokens);
  }

  const resolved = await whenItemModel('compare route tokens', async () => {
    const tasks: Array<
      Promise<{
        requested: string;
        target: ReturnType<typeof compareTarget>;
      }>
    > = [];
    for (let i = 0; i < denseTokens.length; i += 1) {
      const requested = denseTokens[i];
      if (requested === undefined) continue;
      appendItem(
        tasks,
        (async () => {
          const typed = splitComparePinToken(requested, true);
          const lower = splitComparePinToken(requested, false);
          if (!ITEM_RESOLVER_SLUG_REGEX.test(typed.slug)) {
            return typed.variantKey === null
              ? {
                  requested,
                  target: {
                    variantSlug: lower.slug,
                    itemId: null,
                    itemSlug: null,
                  },
                }
              : { requested, target: null };
          }
          const found = await lookupSlugAnyCase(
            typed.slug,
            getCachedCatalogSlugResolution
          );
          const catalogRes =
            found && isPlainRecord(found)
              ? (safeGetOwn(
                  found as unknown as Record<string, unknown>,
                  'found'
                ) as typeof found.found)
              : null;
          let cmpRes: CompareResolution = { kind: 'unlinked' };
          if (catalogRes && isPlainRecord(catalogRes)) {
            const catalogRecord = catalogRes as unknown as Record<
              string,
              unknown
            >;
            const kind = safeGetOwn(catalogRecord, 'kind');
            const item = safeGetOwn(catalogRecord, 'item');
            if (kind === 'item' && isPlainRecord(item)) {
              const rateItem = item as unknown as Parameters<
                typeof getCachedItemVariants
              >[0];
              cmpRes = {
                kind: 'item',
                item: rateItem,
                variants: await getCachedItemVariants(rateItem),
              };
            } else if (kind === 'variant' && isPlainRecord(item)) {
              const variant = safeGetOwn(catalogRecord, 'variant');
              const retired = safeGetOwn(catalogRecord, 'retired');
              if (isPlainRecord(variant)) {
                const rateItem = item as unknown as Parameters<
                  typeof getCachedItemVariants
                >[0];
                cmpRes = {
                  kind: 'variant',
                  item: rateItem,
                  variant: variant as unknown as Extract<
                    CompareResolution,
                    { kind: 'variant' }
                  >['variant'],
                  variants: await getCachedItemVariants(rateItem),
                  retired: Boolean(retired),
                };
              }
            }
          }
          return {
            requested,
            target: compareTarget(cmpRes, lower),
          };
        })()
      );
    }
    const rawTargets = await Promise.all(tasks);

    const seenItems = new Set<string>();
    const seenVariantSlugs = new Set<string>();
    const out: ResolvedCompareEntry[] = [];
    for (let i = 0; i < rawTargets.length; i += 1) {
      const row = rawTargets[i];
      if (!row) continue;
      const { requested, target } = row;
      if (!target || !isPlainRecord(target)) {
        appendItem(out, {
          requested,
          variantSlug: null,
          deduplicated: false,
        });
        continue;
      }
      const rawVariantSlug = safeGetOwn(
        target as unknown as Record<string, unknown>,
        'variantSlug'
      );
      if (typeof rawVariantSlug !== 'string' || rawVariantSlug.length === 0) {
        appendItem(out, {
          requested,
          variantSlug: null,
          deduplicated: false,
        });
        continue;
      }
      const variantSlug = sanitizeLoneSurrogates(rawVariantSlug);
      const rawItemId = safeGetOwn(
        target as unknown as Record<string, unknown>,
        'itemId'
      );
      const itemId = typeof rawItemId === 'string' ? rawItemId : null;
      const lowerVariantSlug = variantSlug.toLowerCase();
      if (
        seenVariantSlugs.has(lowerVariantSlug) ||
        (itemId !== null && seenItems.has(itemId))
      ) {
        appendItem(out, {
          requested,
          variantSlug,
          deduplicated: true,
        });
        continue;
      }
      seenVariantSlugs.add(lowerVariantSlug);
      if (itemId !== null) seenItems.add(itemId);
      appendItem(out, {
        requested,
        variantSlug,
        deduplicated: false,
      });
    }
    return out;
  });

  if (safeIsArray(resolved)) {
    const out: ResolvedCompareEntry[] = [];
    forEachDenseOwnItem(resolved, (entry) => {
      if (isPlainRecord(entry)) {
        appendItem(out, entry as unknown as ResolvedCompareEntry);
      }
    });
    return out;
  }

  return makePassthroughEntries(denseTokens);
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: buildCorsHeaders(),
  });
}

/**
 * GET /api/v1/rate/compare?slugs=slug1,slug2
 * Returns side-by-side 10-Field-Groups comparison data for 2 to 4 Master Products
 * strictly locked to the same canonical category (Same-Category Comparison Lock).
 */
async function handleCompareGet(request: NextRequest): Promise<NextResponse> {
  try {
    const sp = safeGetSearchParams(request);
    const locale = safeParseDisplayLocale(request, sp);
    const slugs = safeDenseStrings(
      parseCompareSlugsParam(safeGetParam(sp, 'slugs'), 4)
    );

    if (slugs.length === 0) {
      return jsonApiError(
        400,
        'Missing or invalid ?slugs= parameter (provide 1 to 4 comma-separated master product slugs)',
        undefined,
        buildCorsHeaders()
      );
    }

    const resolvedEntries = await resolveCompareEntries(slugs);
    const comparedSlugs: string[] = [];
    for (let i = 0; i < resolvedEntries.length; i += 1) {
      const entry = resolvedEntries[i];
      if (!entry) continue;
      if (!entry.deduplicated && entry.variantSlug !== null) {
        appendItem(comparedSlugs, entry.variantSlug);
      }
    }

    const rawProducts =
      comparedSlugs.length > 0
        ? await getCachedCompareMasterProducts(comparedSlugs.join(','))
        : [];
    const products: MasterProduct[] = [];
    forEachDenseOwnItem(rawProducts, (entry) => {
      if (isPlainRecord(entry)) {
        appendItem(products, entry as unknown as MasterProduct);
      }
    });

    // Slugs are looked up lowercased, so `IPhone-16` came back as `iphone-16`.
    const returnedSlugSet = new Set<string>();
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (!p) continue;
      const slugVal = safeGetOwn(
        p as unknown as Record<string, unknown>,
        'slug'
      );
      if (typeof slugVal === 'string' && slugVal.length > 0) {
        returnedSlugSet.add(slugVal.toLowerCase());
      }
    }
    const lockedCategory = products[0]
      ? getMasterProductCategorySlug(products[0])
      : null;

    // A requested slug that did not come back is either a published product
    // of another category, dropped by the lock, or no published product at
    // all (DOS/Rate#1364). Report the caller's original token in the exclusions.
    const missingEntries: ResolvedCompareEntry[] = [];
    for (let i = 0; i < resolvedEntries.length; i += 1) {
      const entry = resolvedEntries[i];
      if (!entry) continue;
      if (
        !entry.deduplicated &&
        (entry.variantSlug === null ||
          !returnedSlugSet.has(entry.variantSlug.toLowerCase()))
      ) {
        appendItem(missingEntries, entry);
      }
    }

    const retailMasterIds: string[] = [];
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (!p) continue;
      const rawEntityType = safeGetOwn(
        p as unknown as Record<string, unknown>,
        'entity_type'
      );
      if (
        !isNonRetailCategoryOrEntity(
          getMasterProductCategorySlug(p),
          typeof rawEntityType === 'string' ? rawEntityType : undefined
        )
      ) {
        const rawId = safeGetOwn(p as unknown as Record<string, unknown>, 'id');
        if (typeof rawId === 'string' && rawId.length > 0) {
          appendItem(retailMasterIds, rawId);
        }
      }
    }

    const missingTasks: Array<Promise<boolean>> = [];
    for (let i = 0; i < missingEntries.length; i += 1) {
      const entry = missingEntries[i];
      if (!entry) continue;
      appendItem(
        missingTasks,
        entry.variantSlug === null
          ? Promise.resolve(false)
          : getCachedMasterProductBySlug(entry.variantSlug).then(
              (product) => product !== null && isPlainRecord(product),
              () => true
            )
      );
    }

    const [offersByMasterId, missingFound] = await Promise.all([
      retailMasterIds.length > 0
        ? getMasterProductOffersBatch(retailMasterIds)
        : Promise.resolve(new Map<string, MerchantOffer[]>()),
      Promise.all(missingTasks),
    ]);

    const excludedCrossCategorySlugs: string[] = [];
    const notFoundSlugs: string[] = [];
    for (let i = 0; i < missingEntries.length; i += 1) {
      const entry = missingEntries[i];
      if (!entry) continue;
      if (missingFound[i]) {
        appendItem(excludedCrossCategorySlugs, entry.requested);
      } else {
        appendItem(notFoundSlugs, entry.requested);
      }
    }

    const data: unknown[] = [];
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (!p) continue;
      const categorySlug = getMasterProductCategorySlug(p);
      const rawEntityType = safeGetOwn(
        p as unknown as Record<string, unknown>,
        'entity_type'
      );
      const isNonRetail = isNonRetailCategoryOrEntity(
        categorySlug,
        typeof rawEntityType === 'string' ? rawEntityType : undefined
      );
      const rawId = safeGetOwn(p as unknown as Record<string, unknown>, 'id');
      const id = typeof rawId === 'string' ? rawId : '';
      const offers = isNonRetail ? [] : safeMapGetOffers(offersByMasterId, id);
      const radarSignal = isNonRetail
        ? EMPTY_RADAR_SIGNAL
        : computeProductRadarSignal(p, offers);

      const itemRecord = Object.create(null) as Record<string, unknown>;
      // The category's spec view, as /compare shows it (DOS/Rate#1166).
      copySafeOwnProperties(
        itemRecord,
        applyCategorySpecTemplate(lockedCategory, p)
      );
      setOwnProperty(itemRecord, 'canonical_href', getMasterProductHref(p));
      setOwnProperty(
        itemRecord,
        'rating_score_5',
        normalizeFiniteOrNull(productRatingScore5(p))
      );
      const resolvedOrigin = readExpertScoreOrigin(p);
      setOwnProperty(itemRecord, 'expert_score_origin', resolvedOrigin);
      if (resolvedOrigin === 'automated_benchmark') {
        const rawExpertCriteria = safeGetOwn(
          itemRecord,
          'expert_criteria_scores'
        );
        if (rawExpertCriteria !== undefined && rawExpertCriteria !== null) {
          setOwnProperty(
            itemRecord,
            'expert_criteria_scores',
            filterExpertCriteriaScoresForOrigin(
              rawExpertCriteria,
              categorySlug,
              resolvedOrigin
            )
          );
        }
      }
      copySafeOwnProperties(itemRecord, {
        deal_radar: radarExportFields(radarSignal),
      });
      setOwnProperty(
        itemRecord,
        'sale_state',
        saleStateOfMaster(
          p,
          listingCountForSaleState(
            offers.length,
            safeCountCurrentOffers(offers)
          )
        )
      );
      appendItem(
        data,
        withApiDisplayName(
          itemRecord as unknown as Parameters<typeof withApiDisplayName>[0],
          locale,
          { categorySlug }
        )
      );
    }

    const body = Object.create(null) as Record<string, unknown>;
    setOwnProperty(body, 'ok', true);
    setOwnProperty(body, 'count', data.length);
    setOwnProperty(body, 'locked_category', lockedCategory);
    setOwnProperty(body, 'requested_slugs', slugs);
    setOwnProperty(
      body,
      'excluded_cross_category_slugs',
      excludedCrossCategorySlugs
    );
    setOwnProperty(body, 'not_found_slugs', notFoundSlugs);
    setOwnProperty(body, 'data', data);

    return NextResponse.json(body, {
      status: 200,
      headers: buildCorsHeaders({
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        [DATA_FRESHNESS_HEADER]: extractRecordsFreshness(
          products,
          offersByMasterId
        ),
      }),
    });
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to compare products',
      safeIsError(error) ? error : undefined,
      buildCorsHeaders()
    );
  }
}

export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  const userAgent = extractRequestUserAgent(request);
  const response = await handleCompareGet(request);
  if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
    response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  }
  recordPublicApiCallMetric({
    endpoint: '/api/v1/rate/compare',
    userAgent,
    outcome: classifyHttpOutcome(response.status),
    durationMs: Date.now() - startedAt,
  });
  return response;
}
