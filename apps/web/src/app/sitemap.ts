import type { MetadataRoute } from 'next';
import type { MasterProduct } from '@repo/shared-data';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  itemSlugFromProductAnswer,
  versusHref,
} from '@/lib/item-compare';
import { env } from '@/env.mjs';
import { createLogger, serializeError } from '@/lib/logger';
import { forEachWithConcurrency } from '@/lib/rate-api';
import {
  getCachedMasterProducts,
  getCachedSitemapRows,
  getMasterProductCategorySlug,
  getMasterProductHref,
  resolveProductImageUrl,
  sanitizeCachedProductSlug,
} from '@/server/rate';
import { SHARE_IMAGE, buildOgTruthCardPath } from '@/lib/seo';
import {
  buildPopular1v1BattlesForCategory,
  rankMasterProductsForLeaderboard,
  VALID_LEADERBOARD_CATEGORIES,
} from '@/lib/leaderboard-engine';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import {
  buildSitemapLastModified,
  newestOf,
  rowLastModified,
  versusLastModified,
  type SitemapLastModified,
} from '@/lib/sitemap-lastmod';
import { staticPageLastModified } from '@/lib/static-page-lastmod';
import {
  buildSitemapBusinessEntries,
  type BusinessSitemapRowInput,
} from '@/lib/business-seo';
import {
  isBuildOrUnconfiguredRateEnv,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { listPublicBusinessSitemapRows } from '@/server/rate/businesses';
import {
  REVIEWER_SITEMAP_MAX_ENTRIES,
  isValidReviewerSlug,
  listPublicReviewerSitemapRows,
  type ReviewerSitemapRowInput,
} from '@/server/rate/reviewer-profiles';
import { isPlainRecord, safeIsArray } from '@/lib/client-guards';

const log = createLogger('sitemap');
const DEFAULT_SITEMAP_BASE_URL = 'https://rate.vn';
const MAX_SITEMAP_URL_LENGTH = 2048;
const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function hasLoneSurrogate(value: string): boolean {
  LONE_SURROGATE_RE.lastIndex = 0;
  return LONE_SURROGATE_RE.test(value);
}

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, '');
}

function safeValidDate(value: unknown): Date | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    if (!(value instanceof Date)) return undefined;
    const ms = Date.prototype.getTime.call(value);
    return typeof ms === 'number' && Number.isFinite(ms) ? value : undefined;
  } catch {
    return undefined;
  }
}

function safeRowLastModified(rawUpdatedAt: unknown): Date | undefined {
  if (typeof rawUpdatedAt !== 'string' || rawUpdatedAt.length > 64) {
    return undefined;
  }
  if (hasLoneSurrogate(rawUpdatedAt) || CONTROL_CHAR_RE.test(rawUpdatedAt)) {
    return undefined;
  }
  const trimmed = rawUpdatedAt.trim();
  if (!trimmed) return undefined;
  try {
    return safeValidDate(rowLastModified(trimmed));
  } catch {
    return undefined;
  }
}

function normalizeBoundedCount(
  rawValue: unknown,
  fallback: number,
  maxAllowed: number
): number {
  if (rawValue === undefined) return fallback;
  if (typeof rawValue !== 'number' || Number.isNaN(rawValue)) {
    return fallback;
  }
  if (Object.is(rawValue, -0) || rawValue <= 0) {
    return 0;
  }
  if (!Number.isFinite(rawValue)) {
    return fallback;
  }
  const floored = Math.floor(rawValue);
  if (!Number.isSafeInteger(floored) || floored > maxAllowed) {
    return maxAllowed;
  }
  return floored;
}

function isSafeSitemapUrl(url: string): boolean {
  return (
    url.length > 0 &&
    url.length <= MAX_SITEMAP_URL_LENGTH &&
    !hasLoneSurrogate(url) &&
    !CONTROL_CHAR_RE.test(url)
  );
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function normalizeSitemapBaseUrl(
  rawUrl: unknown,
  fallback: string = DEFAULT_SITEMAP_BASE_URL
): string {
  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SITEMAP_URL_LENGTH ||
    /[\s\p{Cc}\p{Cf}]/u.test(trimmed) ||
    hasLoneSurrogate(trimmed)
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return fallback;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return fallback;
    }
    const normalized = stripTrailingSlashes(
      `${parsed.origin}${parsed.pathname}`
    );
    return normalized || fallback;
  } catch {
    return fallback;
  }
}

function safeIsMap<K = unknown, V = unknown>(
  value: unknown
): value is ReadonlyMap<K, V> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function safeMapGet<K, V>(
  map: ReadonlyMap<K, V> | null | undefined,
  key: K
): V | undefined {
  if (!safeIsMap<K, V>(map)) return undefined;
  try {
    return Map.prototype.get.call(map, key) as V | undefined;
  } catch {
    return undefined;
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

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_KEY_RE.test(key)) return false;
  const idx = Number.parseInt(key, 10);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < length;
}

function denseArrayItems<T>(input: unknown, maxItems?: number): T[] {
  const out: T[] = [];
  if (
    maxItems !== undefined &&
    (typeof maxItems !== 'number' ||
      Number.isNaN(maxItems) ||
      Object.is(maxItems, -0) ||
      !Number.isSafeInteger(maxItems) ||
      maxItems <= 0)
  ) {
    return out;
  }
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
    const key = ownKeys[i];
    if (typeof key === 'string' && isArrayIndexKey(key, len)) {
      indices.push(Number.parseInt(key, 10));
    }
  }
  indices.sort((a, b) => a - b);
  for (let i = 0; i < indices.length; i += 1) {
    if (maxItems !== undefined && out.length >= maxItems) break;
    const idx = indices[i];
    if (idx === undefined) continue;
    let hasOwn = false;
    try {
      hasOwn = Object.prototype.hasOwnProperty.call(input, idx);
    } catch {
      continue;
    }
    if (!hasOwn) continue;
    let entry: unknown;
    try {
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      out.push(entry as T);
    }
  }
  return out;
}

const baseUrl = normalizeSitemapBaseUrl(env.APP_PUBLIC_URL);

export const revalidate = 3600;
export const SITEMAP_MAX_TOTAL_URLS = 50_000;
export const SITEMAP_MAX_VERSUS_URLS = 2_500;
export const SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY = 25;
const SITEMAP_CATEGORY_CANDIDATE_FETCH_LIMIT = 30;
const SITEMAP_BACKFILL_CONCURRENCY = 6;
const SITEMAP_PER_CATEGORY_PAIR_CANDIDATE_WINDOW = 12;

// Which change time a fixed page carries (DOS/Rate#786, #3728): 'catalog' pages show
// the newest product change, 'merchants' the newest product or store change,
// 'businesses' the newest verified business update when available, a category slug
// the newest change in that category, and null pages (info and tools) look up a fixed
// content date from static-page-lastmod.ts (DOS/Rate#3148) or omit lastmod:
// Google trusts lastmod only when it is accurate, and the render time is not.
type StaticDate =
  'catalog' | 'merchants' | 'businesses' | CanonicalCategorySlug | null;

const STATIC_PAGES: Array<{
  path: string;
  date: StaticDate;
  changeFrequency: NonNullable<
    MetadataRoute.Sitemap[number]['changeFrequency']
  >;
  priority: number;
}> = [
  { path: '/', date: 'catalog', changeFrequency: 'daily', priority: 1.0 },
  {
    path: '/categories',
    date: 'catalog',
    changeFrequency: 'daily',
    priority: 0.9,
  },
  {
    path: '/smartphones',
    date: 'smartphones',
    changeFrequency: 'hourly',
    priority: 0.95,
  },
  {
    path: '/laptops',
    date: 'laptops',
    changeFrequency: 'daily',
    priority: 0.9,
  },
  {
    path: '/tablets',
    date: 'tablets',
    changeFrequency: 'daily',
    priority: 0.9,
  },
  {
    path: '/smartwatches',
    date: 'smartwatches',
    changeFrequency: 'daily',
    priority: 0.88,
  },
  {
    path: '/earbuds',
    date: 'earbuds',
    changeFrequency: 'daily',
    priority: 0.88,
  },
  {
    path: '/deals',
    date: 'catalog',
    changeFrequency: 'hourly',
    priority: 0.92,
  },
  {
    path: '/leaderboard',
    date: 'catalog',
    changeFrequency: 'daily',
    priority: 0.92,
  },
  {
    path: '/merchants',
    date: 'merchants',
    changeFrequency: 'daily',
    priority: 0.88,
  },
  {
    path: '/businesses',
    date: 'businesses',
    changeFrequency: 'daily',
    priority: 0.86,
  },
  {
    path: '/chains',
    date: 'chains',
    changeFrequency: 'daily',
    priority: 0.86,
  },
  {
    path: '/compare',
    date: 'catalog',
    changeFrequency: 'daily',
    priority: 0.85,
  },
  {
    path: '/requests',
    date: 'catalog',
    changeFrequency: 'daily',
    priority: 0.84,
  },
  { path: '/inspect', date: null, changeFrequency: 'daily', priority: 0.85 },
  { path: '/developers', date: null, changeFrequency: 'weekly', priority: 0.8 },
  { path: '/mcp', date: null, changeFrequency: 'weekly', priority: 0.8 },
  { path: '/rewards', date: null, changeFrequency: 'weekly', priority: 0.78 },
  { path: '/about-us', date: null, changeFrequency: 'monthly', priority: 0.7 },
  {
    path: '/methodology',
    date: null,
    changeFrequency: 'monthly',
    priority: 0.7,
  },
  { path: '/faq', date: null, changeFrequency: 'monthly', priority: 0.7 },
  {
    path: '/privacy-policy',
    date: null,
    changeFrequency: 'monthly',
    priority: 0.65,
  },
  {
    path: '/terms',
    date: null,
    changeFrequency: 'monthly',
    priority: 0.65,
  },
  {
    path: '/contact-us',
    date: null,
    changeFrequency: 'monthly',
    priority: 0.65,
  },
];

export function staticEntries(
  dates: SitemapLastModified | null,
  latestMerchant?: Date,
  latestBusiness?: Date
): MetadataRoute.Sitemap {
  const safeDates = isPlainRecord(dates) ? dates : null;
  const rawByCategory = safeDates ? safeGetOwn(safeDates, 'byCategory') : null;
  const byCategory = safeIsMap<string, Date>(rawByCategory)
    ? rawByCategory
    : null;
  const rawLatest = safeDates ? safeGetOwn(safeDates, 'latest') : undefined;
  const latest = safeValidDate(rawLatest);
  const safeLatestMerchant = safeValidDate(latestMerchant);
  const safeLatestBusiness = safeValidDate(latestBusiness);

  const populatedWavePages = VALID_LEADERBOARD_CATEGORIES.filter(
    (cat) =>
      cat !== 'smartphones' &&
      cat !== 'laptops' &&
      cat !== 'tablets' &&
      cat !== 'smartwatches' &&
      cat !== 'earbuds' &&
      cat !== 'chains' &&
      Boolean(safeValidDate(safeMapGet(byCategory, cat)))
  ).map((cat) => ({
    path: `/${cat}`,
    date: cat as StaticDate,
    changeFrequency: 'daily' as const,
    priority: 0.85,
  }));

  const entries: MetadataRoute.Sitemap = [];
  for (const { path, date, changeFrequency, priority } of [
    ...STATIC_PAGES,
    ...populatedWavePages,
  ]) {
    const entryUrl = `${baseUrl}${path}`;
    if (!isSafeSitemapUrl(entryUrl)) continue;
    let lastModified: Date | undefined;
    if (date === null) {
      try {
        lastModified = safeValidDate(staticPageLastModified(path));
      } catch {
        lastModified = undefined;
      }
    } else if (date === 'businesses') {
      lastModified = safeLatestBusiness;
    } else if (safeDates) {
      if (date === 'catalog') {
        lastModified = latest;
      } else if (date === 'merchants') {
        try {
          lastModified = safeValidDate(newestOf(latest, safeLatestMerchant));
        } catch {
          lastModified = undefined;
        }
      } else {
        lastModified = safeValidDate(safeMapGet(byCategory, date));
      }
    }
    entries.push({
      url: entryUrl,
      ...(lastModified ? { lastModified } : {}),
      changeFrequency,
      priority,
    });
  }
  return entries;
}

function isSafeVersusSlug(slug: string): boolean {
  return (
    Boolean(slug) &&
    !slug.toLowerCase().includes('-vs-') &&
    itemSlugFromProductAnswer({ ok: true, data: { item: { slug } } }, '') ===
      slug
  );
}

function isValidMasterCatalogSlug(slug: string): boolean {
  return slug.length > 0 && sanitizeCachedProductSlug(slug) === slug;
}

function isValidMasterVersusSlug(slug: string): boolean {
  return isValidMasterCatalogSlug(slug) && isSafeVersusSlug(slug);
}

export interface BuildSitemapVersusEntriesOptions {
  readonly products: readonly MasterProduct[];
  readonly itemSlugs?: ReadonlyMap<string, string> | null;
  readonly variantsByItemSlug?: ReadonlyMap<string, readonly string[]> | null;
  readonly categorySlugById?: ReadonlyMap<string, string> | null;
  readonly dates?: SitemapLastModified | null;
  readonly baseUrl?: string;
  readonly categories?: readonly CanonicalCategorySlug[];
  readonly maxPairsPerCategory?: number;
  readonly maxTotalVersusUrls?: number;
}

interface CandidateVersusPair {
  readonly pairKey: string;
  readonly entry: MetadataRoute.Sitemap[number];
}

function buildItemSlugLookup(
  itemSlugs: ReadonlyMap<string, string> | null
): Record<string, string> | null {
  if (!safeIsMap<string, string>(itemSlugs)) return null;
  const itemSlugBySlug = Object.create(null) as Record<string, string>;
  try {
    for (const [variantSlug, itemSlug] of Map.prototype.entries.call(
      itemSlugs
    ) as IterableIterator<[unknown, unknown]>) {
      if (
        typeof variantSlug !== 'string' ||
        typeof itemSlug !== 'string' ||
        !variantSlug ||
        !itemSlug ||
        UNSAFE_RECORD_KEYS.has(variantSlug) ||
        hasLoneSurrogate(variantSlug) ||
        hasLoneSurrogate(itemSlug) ||
        CONTROL_CHAR_RE.test(variantSlug) ||
        CONTROL_CHAR_RE.test(itemSlug)
      ) {
        continue;
      }
      itemSlugBySlug[variantSlug] = itemSlug;
    }
  } catch {
    return itemSlugBySlug;
  }
  return itemSlugBySlug;
}

function stampProductCategory(
  product: MasterProduct,
  categorySlugById?: ReadonlyMap<string, string> | null
): { product: MasterProduct; categorySlug: CanonicalCategorySlug } {
  const safeCategoryMap = safeIsMap<string, string>(categorySlugById)
    ? categorySlugById
    : undefined;
  const categorySlug = getMasterProductCategorySlug(product, safeCategoryMap);
  const rawMeta = safeGetOwn(product, 'metadata');
  const existingMeta = isPlainRecord(rawMeta) ? rawMeta : {};
  return {
    categorySlug,
    product: {
      ...product,
      metadata: {
        ...existingMeta,
        category_slug: categorySlug,
      },
    },
  };
}

function collectFallbackCategoryProducts(
  categoryProducts: readonly MasterProduct[],
  alreadyEvaluatedSlugs: ReadonlySet<string>
): MasterProduct[] {
  const validProducts: MasterProduct[] = [];
  for (const product of denseArrayItems<unknown>(categoryProducts)) {
    if (!isPlainRecord(product)) continue;
    const slug = safeGetOwn(product, 'slug');
    if (typeof slug !== 'string' || !slug || alreadyEvaluatedSlugs.has(slug)) {
      continue;
    }
    validProducts.push(product as unknown as MasterProduct);
  }
  return validProducts.sort((a, b) => {
    const rawAReviews = safeGetOwn(a, 'authentic_review_count');
    const aReviews =
      typeof rawAReviews === 'number' && Number.isFinite(rawAReviews)
        ? rawAReviews
        : 0;
    const rawBReviews = safeGetOwn(b, 'authentic_review_count');
    const bReviews =
      typeof rawBReviews === 'number' && Number.isFinite(rawBReviews)
        ? rawBReviews
        : 0;
    if (bReviews !== aReviews) return bReviews - aReviews;
    const rawAMerchants = safeGetOwn(a, 'merchant_count');
    const aMerchants =
      typeof rawAMerchants === 'number' && Number.isFinite(rawAMerchants)
        ? rawAMerchants
        : 0;
    const rawBMerchants = safeGetOwn(b, 'merchant_count');
    const bMerchants =
      typeof rawBMerchants === 'number' && Number.isFinite(rawBMerchants)
        ? rawBMerchants
        : 0;
    if (bMerchants !== aMerchants) return bMerchants - aMerchants;
    const aSlug = safeGetOwn(a, 'slug');
    const bSlug = safeGetOwn(b, 'slug');
    return (typeof aSlug === 'string' ? aSlug : '').localeCompare(
      typeof bSlug === 'string' ? bSlug : ''
    );
  });
}

function collectOrderedIndexPairs(
  candidateCount: number,
  maxPoolSize: number
): Array<[number, number]> {
  const windowSize = Math.min(
    candidateCount,
    SITEMAP_PER_CATEGORY_PAIR_CANDIDATE_WINDOW
  );
  if (windowSize < 2) return [];

  const priorityPairs: Array<[number, number]> = [
    [0, 1],
    [0, 2],
    [1, 2],
    [2, 3],
    [0, 3],
  ];
  const seenIndices = new Set<string>();
  const extraPairs: Array<[number, number]> = [];

  for (const [a, b] of priorityPairs) {
    if (a < windowSize && b < windowSize) {
      seenIndices.add(`${a}:${b}`);
    }
  }
  for (let i = 0; i < windowSize; i++) {
    for (let j = i + 1; j < windowSize; j++) {
      const key = `${i}:${j}`;
      if (!seenIndices.has(key)) {
        extraPairs.push([i, j]);
      }
    }
  }
  extraPairs.sort((a, b) => a[0] + a[1] - (b[0] + b[1]) || a[0] - b[0]);

  const ordered: Array<[number, number]> = [];
  for (const [a, b] of priorityPairs) {
    if (a < windowSize && b < windowSize) {
      ordered.push([a, b]);
    }
  }
  for (const pair of extraPairs) {
    if (ordered.length >= maxPoolSize) break;
    ordered.push(pair);
  }
  return ordered;
}

/**
 * Deterministically builds canonical `/compare/{a}-vs-{b}` sitemap entries
 * strictly within compatible categories, deduplicated per Item/slug and across
 * categories, and fairly budgeted across all populated categories so non-top
 * categories are never starved under sitemap URL caps.
 */
export function buildSitemapVersusEntries(
  options: BuildSitemapVersusEntriesOptions
): MetadataRoute.Sitemap {
  if (!isPlainRecord(options)) {
    return [];
  }
  const rawBaseUrl = safeGetOwn(options, 'baseUrl');
  const cleanBaseUrl =
    rawBaseUrl === undefined ? baseUrl : normalizeSitemapBaseUrl(rawBaseUrl);
  const rawCategories = safeGetOwn(options, 'categories');
  const validCategorySet = new Set<string>(VALID_LEADERBOARD_CATEGORIES);
  const categories: readonly CanonicalCategorySlug[] =
    rawCategories === undefined
      ? VALID_LEADERBOARD_CATEGORIES
      : denseArrayItems<unknown>(rawCategories).filter(
          (cat): cat is CanonicalCategorySlug =>
            typeof cat === 'string' && validCategorySet.has(cat)
        );
  const rawMaxPairsPerCategory = safeGetOwn(options, 'maxPairsPerCategory');
  const maxPairsPerCategory = normalizeBoundedCount(
    rawMaxPairsPerCategory,
    SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY,
    50
  );
  const rawMaxTotalVersusUrls = safeGetOwn(options, 'maxTotalVersusUrls');
  const maxTotalVersusUrls = normalizeBoundedCount(
    rawMaxTotalVersusUrls,
    SITEMAP_MAX_VERSUS_URLS,
    SITEMAP_MAX_TOTAL_URLS
  );

  const rawProducts = safeGetOwn(options, 'products');
  if (
    maxPairsPerCategory === 0 ||
    maxTotalVersusUrls === 0 ||
    categories.length === 0 ||
    !safeIsArray(rawProducts)
  ) {
    return [];
  }

  const denseProducts = denseArrayItems<unknown>(rawProducts);
  if (denseProducts.length < 2) {
    return [];
  }

  const rawItemSlugs = safeGetOwn(options, 'itemSlugs');
  const itemSlugs = safeIsMap<string, string>(rawItemSlugs)
    ? rawItemSlugs
    : null;
  const rawVariantsByItemSlug = safeGetOwn(options, 'variantsByItemSlug');
  const variantsByItemSlug = safeIsMap<string, readonly string[]>(
    rawVariantsByItemSlug
  )
    ? rawVariantsByItemSlug
    : null;
  const rawCategorySlugById = safeGetOwn(options, 'categorySlugById');
  const categorySlugById = safeIsMap<string, string>(rawCategorySlugById)
    ? rawCategorySlugById
    : null;
  const itemSlugBySlug = buildItemSlugLookup(itemSlugs);
  const rawDates = safeGetOwn(options, 'dates');
  const dates = isPlainRecord(rawDates)
    ? (rawDates as unknown as SitemapLastModified)
    : null;

  const productsByCategory = new Map<CanonicalCategorySlug, MasterProduct[]>();
  for (const rawProduct of denseProducts) {
    if (!isPlainRecord(rawProduct)) continue;
    const rawSlug = safeGetOwn(rawProduct, 'slug');
    if (
      typeof rawSlug !== 'string' ||
      !rawSlug ||
      hasLoneSurrogate(rawSlug) ||
      CONTROL_CHAR_RE.test(rawSlug)
    ) {
      continue;
    }
    let stamped: {
      product: MasterProduct;
      categorySlug: CanonicalCategorySlug;
    };
    try {
      stamped = stampProductCategory(
        rawProduct as unknown as MasterProduct,
        categorySlugById
      );
    } catch {
      continue;
    }
    const list = productsByCategory.get(stamped.categorySlug);
    if (list) list.push(stamped.product);
    else productsByCategory.set(stamped.categorySlug, [stamped.product]);
  }

  const perCategoryPools = new Map<
    CanonicalCategorySlug,
    CandidateVersusPair[]
  >();

  for (const category of categories) {
    const catProducts = productsByCategory.get(category);
    if (!catProducts || catProducts.length < 2) continue;

    // Deduplicate category candidates per Item (when RATE_ITEM_MODEL is
    // active) and per case-insensitive side slug before pairing, so
    // multi-size Items do not pair with themselves (DOS/Rate#1822).
    let rawRanked: unknown = [];
    try {
      rawRanked = rankMasterProductsForLeaderboard(catProducts, {
        category,
        criterion: 'combined',
      });
    } catch {
      rawRanked = [];
    }
    const ranked = denseArrayItems<unknown>(rawRanked);
    const evaluatedRankedSlugs = new Set<string>();
    const rankedProducts: MasterProduct[] = [];
    for (const entry of ranked) {
      if (!isPlainRecord(entry)) continue;
      const entrySlug = safeGetOwn(entry, 'slug');
      const entryProduct = safeGetOwn(entry, 'product');
      if (typeof entrySlug === 'string' && entrySlug) {
        evaluatedRankedSlugs.add(entrySlug);
      }
      if (isPlainRecord(entryProduct)) {
        rankedProducts.push(entryProduct as unknown as MasterProduct);
      }
    }
    const orderedSourceSlugs = [
      ...rankedProducts,
      ...collectFallbackCategoryProducts(catProducts, evaluatedRankedSlugs),
    ];

    const seenItemKeys = new Set<string>();
    const seenSideKeys = new Set<string>();
    const categoryItemImageByKey = new Map<string, string>();
    const sideByVariantSlug = new Map<
      string,
      { side: string; mappedItemSlug?: string; imageUrl?: string }
    >();
    const categoryCandidates: MasterProduct[] = [];

    for (const candidate of orderedSourceSlugs) {
      if (!isPlainRecord(candidate)) continue;
      const variantSlug = safeGetOwn(candidate, 'slug');
      if (
        typeof variantSlug !== 'string' ||
        !variantSlug ||
        hasLoneSurrogate(variantSlug) ||
        CONTROL_CHAR_RE.test(variantSlug)
      ) {
        continue;
      }
      const rawMappedItemSlug = safeMapGet(itemSlugs, variantSlug);
      const mappedItemSlug =
        typeof rawMappedItemSlug === 'string' &&
        !hasLoneSurrogate(rawMappedItemSlug) &&
        !CONTROL_CHAR_RE.test(rawMappedItemSlug)
          ? rawMappedItemSlug
          : undefined;
      // An Item whose stored slug holds "-vs-" has no versus route (#1275),
      // even when versusHref would fall back to the variant slug.
      if (
        typeof mappedItemSlug === 'string' &&
        mappedItemSlug.toLowerCase().includes('-vs-')
      ) {
        continue;
      }
      const hasSafeItemSlug =
        typeof mappedItemSlug === 'string' && isSafeVersusSlug(mappedItemSlug);
      if (hasSafeItemSlug) {
        // Canonical Item URLs may preserve mixed case (#1383), provided the
        // variant row itself has a valid lowercase master slug for
        // getCachedCompareMasterProducts on /compare/[versus].
        if (!isValidMasterCatalogSlug(variantSlug)) {
          continue;
        }
      } else if (!isValidMasterVersusSlug(variantSlug)) {
        // Variant mode, unlinked rows, and fallback variant URLs must be
        // exact lowercase master slugs without "-vs-" so /compare/[versus]
        // neither 308s nor 404s.
        continue;
      }
      const effectiveSide = hasSafeItemSlug ? mappedItemSlug : variantSlug;
      const itemKey = mappedItemSlug ? mappedItemSlug.toLowerCase() : null;
      const sideKey = effectiveSide.toLowerCase();
      // Record the highest-ranked category-scoped sibling image before
      // deduplicating secondary variants so sibling fallback is deterministic
      // and isolated to the current category.
      const directImageUrl = resolveCandidateDirectImage(
        candidate as unknown as Record<string, unknown>,
        variantSlug,
        effectiveSide,
        cleanBaseUrl
      );
      if (itemKey && directImageUrl && !categoryItemImageByKey.has(itemKey)) {
        categoryItemImageByKey.set(itemKey, directImageUrl);
      }
      if ((itemKey && seenItemKeys.has(itemKey)) || seenSideKeys.has(sideKey)) {
        continue;
      }
      if (itemKey) seenItemKeys.add(itemKey);
      seenSideKeys.add(sideKey);
      if (
        itemSlugBySlug &&
        mappedItemSlug &&
        !UNSAFE_RECORD_KEYS.has(variantSlug)
      ) {
        itemSlugBySlug[variantSlug] = mappedItemSlug;
      }
      sideByVariantSlug.set(variantSlug, {
        side: effectiveSide,
        ...(mappedItemSlug ? { mappedItemSlug } : {}),
        ...(directImageUrl ? { imageUrl: directImageUrl } : {}),
      });
      categoryCandidates.push(candidate);
    }

    if (categoryCandidates.length < 2) continue;

    for (const [variantSlug, resolved] of sideByVariantSlug.entries()) {
      if (resolved.imageUrl || !resolved.mappedItemSlug) continue;
      const siblingImage = resolveItemSiblingImage(
        resolved.mappedItemSlug,
        variantsByItemSlug,
        categoryItemImageByKey,
        cleanBaseUrl
      );
      if (siblingImage) {
        sideByVariantSlug.set(variantSlug, {
          ...resolved,
          imageUrl: siblingImage,
        });
      }
    }

    // Preserve flagship 1v1 ordering via buildPopular1v1BattlesForCategory for
    // top pairs, then extend deterministically within the category window.
    let rawPopularPairs: unknown = [];
    try {
      rawPopularPairs = buildPopular1v1BattlesForCategory(
        categoryCandidates,
        category,
        20
      );
    } catch {
      rawPopularPairs = [];
    }
    const popularPairs = denseArrayItems<unknown>(rawPopularPairs);
    const candidatePairs: Array<{
      variantSlugA: string;
      variantSlugB: string;
    }> = [];
    for (const pair of popularPairs) {
      if (!isPlainRecord(pair)) continue;
      const productA = safeGetOwn(pair, 'productA');
      const productB = safeGetOwn(pair, 'productB');
      if (!isPlainRecord(productA) || !isPlainRecord(productB)) continue;
      const slugA = safeGetOwn(productA, 'slug');
      const slugB = safeGetOwn(productB, 'slug');
      if (
        typeof slugA === 'string' &&
        slugA &&
        typeof slugB === 'string' &&
        slugB
      ) {
        candidatePairs.push({ variantSlugA: slugA, variantSlugB: slugB });
      }
    }

    const seenSlugPairs = new Set<string>(
      candidatePairs.map((p) => `${p.variantSlugA}|${p.variantSlugB}`)
    );
    const poolLimit = Math.max(maxPairsPerCategory * 2, 12);
    for (const [idxA, idxB] of collectOrderedIndexPairs(
      categoryCandidates.length,
      poolLimit * 2
    )) {
      if (candidatePairs.length >= poolLimit) break;
      const a = categoryCandidates[idxA];
      const b = categoryCandidates[idxB];
      if (!a?.slug || !b?.slug) continue;
      const forwardKey = `${a.slug}|${b.slug}`;
      const reverseKey = `${b.slug}|${a.slug}`;
      if (seenSlugPairs.has(forwardKey) || seenSlugPairs.has(reverseKey)) {
        continue;
      }
      seenSlugPairs.add(forwardKey);
      candidatePairs.push({ variantSlugA: a.slug, variantSlugB: b.slug });
    }

    const categoryPool: CandidateVersusPair[] = [];
    const seenInCategory = new Set<string>();

    for (const { variantSlugA, variantSlugB } of candidatePairs) {
      if (categoryPool.length >= poolLimit) break;
      const resolvedA = sideByVariantSlug.get(variantSlugA);
      const resolvedB = sideByVariantSlug.get(variantSlugB);
      if (!resolvedA || !resolvedB) continue;

      try {
        // Build canonical 1v1 URL via versusHref and enforce parseable /
        // case-insensitive duplicate guards in both Item and variant modes
        // (DOS/Rate#1367, #1768, #1822).
        const href = versusHref(variantSlugA, variantSlugB, itemSlugBySlug);
        const [firstSlug, secondSlug] = canonicalVersusOrder(
          resolvedA.side,
          resolvedB.side
        );
        const pairKey = [firstSlug.toLowerCase(), secondSlug.toLowerCase()]
          .sort()
          .join('|');
        const entryUrl = `${cleanBaseUrl}${href}`;
        if (
          href !== `/compare/${firstSlug}-vs-${secondSlug}` ||
          !isSafeSitemapUrl(entryUrl) ||
          firstSlug.toLowerCase() === secondSlug.toLowerCase() ||
          seenInCategory.has(pairKey) ||
          !isSafeVersusSlug(firstSlug) ||
          !isSafeVersusSlug(secondSlug) ||
          firstSlug.toLowerCase().includes('-vs-') ||
          secondSlug.toLowerCase().includes('-vs-') ||
          !isParseableVersusPair(firstSlug, secondSlug)
        ) {
          continue;
        }
        seenInCategory.add(pairKey);
        const firstResolved =
          firstSlug === resolvedA.side ? resolvedA : resolvedB;
        const secondResolved =
          firstSlug === resolvedA.side ? resolvedB : resolvedA;
        const pairImages = resolveVersusPairImages(
          firstSlug,
          secondSlug,
          firstResolved.imageUrl,
          secondResolved.imageUrl,
          cleanBaseUrl
        );
        const lastModified = dates
          ? safeValidDate(
              versusLastModified(
                dates,
                [resolvedA.side, resolvedA.mappedItemSlug, variantSlugA],
                [resolvedB.side, resolvedB.mappedItemSlug, variantSlugB]
              )
            )
          : undefined;
        categoryPool.push({
          pairKey,
          entry: {
            url: entryUrl,
            ...(lastModified ? { lastModified } : {}),
            ...(pairImages.length > 0 ? { images: pairImages } : {}),
            changeFrequency: 'daily',
            priority: 0.83,
          },
        });
      } catch {
        continue;
      }
    }

    if (categoryPool.length > 0) {
      perCategoryPools.set(category, categoryPool);
    }
  }

  // Round-robin budget allocation across categories guarantees every populated
  // category receives versus coverage under tight caps before emitting in
  // deterministic category order.
  const versusSeen = new Set<string>();
  const perCategorySelected = new Map<
    CanonicalCategorySlug,
    MetadataRoute.Sitemap
  >();
  const perCategoryCursor = new Map<CanonicalCategorySlug, number>();
  let totalSelected = 0;

  while (totalSelected < maxTotalVersusUrls) {
    let progressed = false;
    for (const category of categories) {
      if (totalSelected >= maxTotalVersusUrls) break;
      const pool = perCategoryPools.get(category);
      if (!pool || pool.length === 0) continue;
      const selected = perCategorySelected.get(category) ?? [];
      if (selected.length >= maxPairsPerCategory) continue;

      let cursor = perCategoryCursor.get(category) ?? 0;
      while (cursor < pool.length) {
        const candidate = pool[cursor]!;
        cursor += 1;
        if (versusSeen.has(candidate.pairKey)) continue;
        versusSeen.add(candidate.pairKey);
        selected.push(candidate.entry);
        perCategorySelected.set(category, selected);
        totalSelected += 1;
        progressed = true;
        break;
      }
      perCategoryCursor.set(category, cursor);
    }
    if (!progressed) break;
  }

  return categories.flatMap(
    (category) => perCategorySelected.get(category) ?? []
  );
}

export function capSitemapEntries<T>(
  entries: readonly T[],
  maxTotal: number = SITEMAP_MAX_TOTAL_URLS
): T[] {
  const limit = normalizeBoundedCount(
    maxTotal,
    SITEMAP_MAX_TOTAL_URLS,
    SITEMAP_MAX_TOTAL_URLS
  );
  return denseArrayItems<T>(entries, limit);
}

export interface SitemapProductRowInput {
  readonly slug: string;
  readonly name?: string | null;
  readonly model?: string | null;
  readonly category_id: string | null;
  readonly metadata: Record<string, unknown> | null;
  readonly specifications?: Record<string, unknown> | null;
  readonly updated_at: string | null;
}

export interface BuildSitemapProductEntriesOptions {
  readonly products: readonly SitemapProductRowInput[];
  readonly categorySlugById?: ReadonlyMap<string, string> | null;
  readonly variantsByItemSlug?: ReadonlyMap<string, readonly string[]> | null;
  readonly candidateProducts?: readonly MasterProduct[] | null;
  readonly itemSlugs?: ReadonlyMap<string, string> | null;
  readonly baseUrl?: string;
}

const UNSAFE_SITEMAP_SLUG_TOKENS = new Set([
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

function safeGetOwn<T = unknown>(obj: unknown, key: string): T | undefined {
  if (UNSAFE_RECORD_KEYS.has(key) || !obj || typeof obj !== 'object') {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key] as T;
  } catch {
    return undefined;
  }
}

function isValidSitemapProductSlug(rawSlug: unknown): rawSlug is string {
  if (typeof rawSlug !== 'string') return false;
  if (
    !rawSlug ||
    rawSlug.length > 256 ||
    /[\s\p{Cc}\p{Cf}]/u.test(rawSlug) ||
    hasLoneSurrogate(rawSlug)
  ) {
    return false;
  }
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(rawSlug) ||
    rawSlug.endsWith('.') ||
    rawSlug.includes('..') ||
    /^0+$/u.test(rawSlug)
  ) {
    return false;
  }
  return !UNSAFE_SITEMAP_SLUG_TOKENS.has(rawSlug.toLowerCase());
}

function cleanCategoryHintObject(
  rawHintContainer: unknown
): { category_slug: string } | null {
  if (!isPlainRecord(rawHintContainer)) return null;
  const rawSlug = safeGetOwn(rawHintContainer, 'category_slug');
  if (
    typeof rawSlug !== 'string' ||
    hasLoneSurrogate(rawSlug) ||
    CONTROL_CHAR_RE.test(rawSlug)
  ) {
    return null;
  }
  return { category_slug: rawSlug };
}

function sanitizeCandidateProduct(rawCandidate: unknown): {
  slug: string;
  thumbnail: string | null;
  images: string[] | null;
} | null {
  if (!isPlainRecord(rawCandidate)) return null;
  const slug = safeGetOwn(rawCandidate, 'slug');
  if (!isValidSitemapProductSlug(slug)) return null;
  const rawThumbnail = safeGetOwn(rawCandidate, 'thumbnail');
  const thumbnail = typeof rawThumbnail === 'string' ? rawThumbnail : null;
  const rawImages = safeGetOwn(rawCandidate, 'images');
  let images: string[] | null = null;
  if (safeIsArray(rawImages)) {
    const cleanImages: string[] = [];
    for (const entry of denseArrayItems<unknown>(rawImages)) {
      if (typeof entry === 'string') {
        cleanImages.push(entry);
      }
    }
    images = cleanImages;
  }
  return { slug, thumbnail, images };
}

/**
 * Validates and normalizes a product or place image URL to an HTTPS first-party
 * `baseUrl` URL safe for Next.js `<image:loc>` XML serialization.
 */
export function sanitizeSitemapImageUrl(
  rawUrl: unknown,
  rawBaseUrl: string = baseUrl
): string | null {
  if (typeof rawUrl !== 'string' || typeof rawBaseUrl !== 'string') return null;
  const cleanedBase = stripTrailingSlashes(rawBaseUrl.trim());
  const cleaned = rawUrl.trim();
  if (
    !cleanedBase ||
    cleanedBase.length > MAX_SITEMAP_URL_LENGTH ||
    /[\s\p{Cc}\p{Cf}]/u.test(cleanedBase) ||
    hasLoneSurrogate(cleanedBase) ||
    !cleaned ||
    cleaned.length > MAX_SITEMAP_URL_LENGTH ||
    /[\s\p{Cc}\p{Cf}<>'"\\]/u.test(cleaned) ||
    hasLoneSurrogate(cleaned) ||
    cleaned.startsWith('//') ||
    cleaned.includes('..')
  ) {
    return null;
  }
  try {
    const baseParsed = new URL(cleanedBase);
    if (
      baseParsed.protocol !== 'https:' ||
      baseParsed.username ||
      baseParsed.password
    ) {
      return null;
    }
    const normalizedInput = cleaned.replace(/&amp;/g, '&');
    const parsed = normalizedInput.startsWith('/')
      ? new URL(normalizedInput, baseParsed.origin)
      : new URL(normalizedInput);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== baseParsed.origin ||
      parsed.username ||
      parsed.password ||
      (parsed.port !== '' && parsed.port !== baseParsed.port)
    ) {
      return null;
    }
    // Next.js resolveSitemap interpolates <image:loc> without XML escaping.
    const escaped = parsed.toString().replace(/&/g, '&amp;');
    return escaped.length <= MAX_SITEMAP_URL_LENGTH ? escaped : null;
  } catch {
    return null;
  }
}

const MERCHANT_TOP_IMAGE_KEYS = [
  'logo_url',
  'avatar_url',
  'image_url',
] as const;
const MERCHANT_META_IMAGE_KEYS = [
  'logo_url',
  'avatar_url',
  'image_url',
  'logo',
  'avatar',
  'image',
] as const;

function safeResolveKnownProductImageUrl(
  slug: string,
  cleanBaseUrl: string
): string | null {
  try {
    return sanitizeSitemapImageUrl(resolveProductImageUrl(slug), cleanBaseUrl);
  } catch {
    return null;
  }
}

function resolveCandidateDirectImage(
  rawCandidate: Record<string, unknown>,
  variantSlug: string,
  sideSlug: string,
  cleanBaseUrl: string
): string | null {
  const fromSide = safeResolveKnownProductImageUrl(sideSlug, cleanBaseUrl);
  if (fromSide) return fromSide;

  if (variantSlug !== sideSlug) {
    const fromVariant = safeResolveKnownProductImageUrl(
      variantSlug,
      cleanBaseUrl
    );
    if (fromVariant) return fromVariant;
  }

  const fromThumbnail = sanitizeSitemapImageUrl(
    safeGetOwn(rawCandidate, 'thumbnail'),
    cleanBaseUrl
  );
  if (fromThumbnail) return fromThumbnail;

  const rawImages = safeGetOwn(rawCandidate, 'images');
  if (safeIsArray(rawImages)) {
    for (const img of denseArrayItems<unknown>(rawImages)) {
      const fromImage = sanitizeSitemapImageUrl(img, cleanBaseUrl);
      if (fromImage) return fromImage;
    }
  }
  return null;
}

function resolveItemSiblingImage(
  mappedItemSlug: string,
  variantsByItemSlug: ReadonlyMap<string, readonly string[]> | null,
  categoryItemImageByKey: ReadonlyMap<string, string>,
  cleanBaseUrl: string
): string | null {
  const variantSlugs = safeMapGet(variantsByItemSlug, mappedItemSlug);
  if (safeIsArray(variantSlugs)) {
    for (const siblingSlug of denseArrayItems<unknown>(variantSlugs)) {
      if (
        typeof siblingSlug !== 'string' ||
        !siblingSlug ||
        hasLoneSurrogate(siblingSlug) ||
        CONTROL_CHAR_RE.test(siblingSlug)
      ) {
        continue;
      }
      const siblingLocal = safeResolveKnownProductImageUrl(
        siblingSlug,
        cleanBaseUrl
      );
      if (siblingLocal) return siblingLocal;
    }
  }

  return categoryItemImageByKey.get(mappedItemSlug.toLowerCase()) ?? null;
}

function resolveVersusPairImages(
  firstSlug: string,
  secondSlug: string,
  firstImage: string | undefined,
  secondImage: string | undefined,
  cleanBaseUrl: string
): string[] {
  const images: string[] = [];
  if (firstImage) {
    images.push(firstImage);
  }
  if (secondImage && secondImage !== firstImage) {
    images.push(secondImage);
  }
  if (images.length > 0) {
    return images;
  }
  try {
    const ogPath = buildOgTruthCardPath({
      type: 'versus',
      versus: `${firstSlug}-vs-${secondSlug}`,
    });
    if (ogPath === SHARE_IMAGE.url) return [];
    const sanitizedOg = sanitizeSitemapImageUrl(ogPath, cleanBaseUrl);
    return sanitizedOg ? [sanitizedOg] : [];
  } catch {
    return [];
  }
}

function resolveSitemapMerchantImage(
  rawMerchant: Record<string, unknown>,
  cleanBaseUrl: string
): string | null {
  for (const key of MERCHANT_TOP_IMAGE_KEYS) {
    const candidate = safeGetOwn(rawMerchant, key);
    const sanitized = sanitizeSitemapImageUrl(candidate, cleanBaseUrl);
    if (sanitized) return sanitized;
  }
  const rawMetadata = safeGetOwn(rawMerchant, 'metadata');
  if (isPlainRecord(rawMetadata)) {
    for (const key of MERCHANT_META_IMAGE_KEYS) {
      const candidate = safeGetOwn(rawMetadata, key);
      const sanitized = sanitizeSitemapImageUrl(candidate, cleanBaseUrl);
      if (sanitized) return sanitized;
    }
  }
  return null;
}

function resolveCandidateLocalImage(
  candidate: {
    slug: string;
    thumbnail: string | null;
    images: string[] | null;
  },
  cleanBaseUrl: string
): string | null {
  const knownLocal = safeResolveKnownProductImageUrl(
    candidate.slug,
    cleanBaseUrl
  );
  if (knownLocal) return knownLocal;

  const fromThumbnail = sanitizeSitemapImageUrl(
    candidate.thumbnail,
    cleanBaseUrl
  );
  if (fromThumbnail) return fromThumbnail;

  if (candidate.images) {
    for (const img of denseArrayItems<unknown>(candidate.images)) {
      const fromImage = sanitizeSitemapImageUrl(img, cleanBaseUrl);
      if (fromImage) return fromImage;
    }
  }
  return null;
}

function buildLocalCandidateImageLookup(
  candidateProducts: readonly MasterProduct[] | null | undefined,
  itemSlugs: ReadonlyMap<string, string> | null | undefined,
  cleanBaseUrl: string
): Map<string, string> {
  const imageBySlug = new Map<string, string>();
  if (!safeIsArray(candidateProducts)) return imageBySlug;
  const safeItemSlugs = safeIsMap<string, string>(itemSlugs) ? itemSlugs : null;
  for (const rawCandidate of denseArrayItems<unknown>(candidateProducts)) {
    const candidate = sanitizeCandidateProduct(rawCandidate);
    if (!candidate) continue;
    const resolved = resolveCandidateLocalImage(candidate, cleanBaseUrl);
    if (!resolved) continue;
    const variantKey = candidate.slug.toLowerCase();
    if (!imageBySlug.has(variantKey)) {
      imageBySlug.set(variantKey, resolved);
    }
    const mappedItemSlug = safeMapGet(safeItemSlugs, candidate.slug);
    if (
      typeof mappedItemSlug === 'string' &&
      mappedItemSlug &&
      !hasLoneSurrogate(mappedItemSlug) &&
      !CONTROL_CHAR_RE.test(mappedItemSlug)
    ) {
      const itemKey = mappedItemSlug.toLowerCase();
      if (!imageBySlug.has(itemKey)) {
        imageBySlug.set(itemKey, resolved);
      }
    }
  }
  return imageBySlug;
}

function resolveSitemapProductImage(
  slug: string,
  variantsByItemSlug: ReadonlyMap<string, readonly string[]> | null | undefined,
  localImageBySlug: ReadonlyMap<string, string>,
  cleanBaseUrl: string
): string | null {
  const directLocal = sanitizeSitemapImageUrl(
    resolveProductImageUrl(slug),
    cleanBaseUrl
  );
  if (directLocal) return directLocal;

  const variantSlugs = safeMapGet(variantsByItemSlug, slug);
  if (safeIsArray(variantSlugs)) {
    for (const variantSlug of denseArrayItems<unknown>(variantSlugs)) {
      if (
        typeof variantSlug !== 'string' ||
        !variantSlug ||
        hasLoneSurrogate(variantSlug) ||
        CONTROL_CHAR_RE.test(variantSlug)
      ) {
        continue;
      }
      const variantLocal = sanitizeSitemapImageUrl(
        resolveProductImageUrl(variantSlug),
        cleanBaseUrl
      );
      if (variantLocal) return variantLocal;
    }
  }

  const candidateLocal = localImageBySlug.get(slug.toLowerCase());
  if (candidateLocal) return candidateLocal;

  const ogPath = buildOgTruthCardPath({ type: 'product', slug });
  if (ogPath === SHARE_IMAGE.url) return null;
  return sanitizeSitemapImageUrl(ogPath, cleanBaseUrl);
}

/**
 * Builds canonical product and place sitemap entries with validated HTTPS
 * `rate.vn` image URLs (local device photos first, canonical product OG truth
 * card fallback).
 */
export function buildSitemapProductEntries(
  options: BuildSitemapProductEntriesOptions
): MetadataRoute.Sitemap {
  if (!isPlainRecord(options)) {
    return [];
  }
  const rawProducts = safeGetOwn(options, 'products');
  if (!safeIsArray(rawProducts)) {
    return [];
  }
  const denseProducts = denseArrayItems<unknown>(rawProducts);
  if (denseProducts.length === 0) {
    return [];
  }
  const rawBaseUrl = safeGetOwn(options, 'baseUrl');
  const cleanBaseUrl =
    rawBaseUrl === undefined ? baseUrl : normalizeSitemapBaseUrl(rawBaseUrl);
  const rawCategorySlugById = safeGetOwn(options, 'categorySlugById');
  const categorySlugById = safeIsMap<string, string>(rawCategorySlugById)
    ? rawCategorySlugById
    : undefined;
  const rawVariantsByItemSlug = safeGetOwn(options, 'variantsByItemSlug');
  const variantsByItemSlug = safeIsMap<string, readonly string[]>(
    rawVariantsByItemSlug
  )
    ? rawVariantsByItemSlug
    : null;
  const rawCandidateProducts = safeGetOwn(options, 'candidateProducts');
  const candidateProducts = safeIsArray(rawCandidateProducts)
    ? (rawCandidateProducts as readonly MasterProduct[])
    : null;
  const rawItemSlugs = safeGetOwn(options, 'itemSlugs');
  const itemSlugs = safeIsMap<string, string>(rawItemSlugs)
    ? rawItemSlugs
    : null;

  const localImageBySlug = buildLocalCandidateImageLookup(
    candidateProducts,
    itemSlugs,
    cleanBaseUrl
  );

  const out: MetadataRoute.Sitemap = [];
  for (const rawProduct of denseProducts) {
    if (!isPlainRecord(rawProduct)) continue;
    try {
      const slug = safeGetOwn(rawProduct, 'slug');
      if (!isValidSitemapProductSlug(slug)) continue;

      const rawName = safeGetOwn(rawProduct, 'name');
      const rawModel = safeGetOwn(rawProduct, 'model');
      const rawCategoryId = safeGetOwn(rawProduct, 'category_id');
      const rawUpdatedAt = safeGetOwn(rawProduct, 'updated_at');
      const lastModified = safeRowLastModified(rawUpdatedAt);
      const cleanCategoryId =
        typeof rawCategoryId === 'string' &&
        !hasLoneSurrogate(rawCategoryId) &&
        !CONTROL_CHAR_RE.test(rawCategoryId)
          ? rawCategoryId
          : null;
      const cleanProduct: SitemapProductRowInput = {
        slug,
        name: typeof rawName === 'string' ? stripLoneSurrogates(rawName) : null,
        model:
          typeof rawModel === 'string' ? stripLoneSurrogates(rawModel) : null,
        category_id: cleanCategoryId,
        metadata: cleanCategoryHintObject(safeGetOwn(rawProduct, 'metadata')),
        specifications: cleanCategoryHintObject(
          safeGetOwn(rawProduct, 'specifications')
        ),
        updated_at: lastModified ? lastModified.toISOString() : null,
      };

      const href = getMasterProductHref(cleanProduct, categorySlugById);
      if (
        typeof href !== 'string' ||
        !href.startsWith('/') ||
        hasLoneSurrogate(href) ||
        CONTROL_CHAR_RE.test(href)
      ) {
        continue;
      }
      const entryUrl = `${cleanBaseUrl}${href}`;
      if (!isSafeSitemapUrl(entryUrl)) continue;
      const imageUrl = resolveSitemapProductImage(
        slug,
        variantsByItemSlug,
        localImageBySlug,
        cleanBaseUrl
      );
      out.push({
        url: entryUrl,
        ...(lastModified ? { lastModified } : {}),
        ...(imageUrl ? { images: [imageUrl] } : {}),
        changeFrequency: 'daily',
        priority: 0.85,
      });
    } catch {
      continue;
    }
  }
  return out;
}

interface BuildSitemapReviewerEntriesOptions {
  readonly reviewers: readonly ReviewerSitemapRowInput[];
  readonly baseUrl?: string;
  readonly maxEntries?: number;
}

/**
 * Builds canonical `/reviewers/[slug]` sitemap entries for public verified
 * reviewers and active expert sources with slug validation, deduplication,
 * sparse-array protection, and bounded output size.
 */
function buildSitemapReviewerEntries(
  options: BuildSitemapReviewerEntriesOptions
): MetadataRoute.Sitemap {
  if (!isPlainRecord(options)) {
    return [];
  }
  const rawReviewers = safeGetOwn(options, 'reviewers');
  if (!safeIsArray(rawReviewers)) {
    return [];
  }
  const rawMaxEntries = safeGetOwn(options, 'maxEntries');
  const maxEntries = normalizeBoundedCount(
    rawMaxEntries,
    REVIEWER_SITEMAP_MAX_ENTRIES,
    REVIEWER_SITEMAP_MAX_ENTRIES
  );
  if (maxEntries === 0) {
    return [];
  }

  const rawBaseUrl = safeGetOwn(options, 'baseUrl');
  const cleanBaseUrl =
    rawBaseUrl === undefined ? baseUrl : normalizeSitemapBaseUrl(rawBaseUrl);

  const entries: MetadataRoute.Sitemap = [];
  const seenSlugs = new Set<string>();

  for (const rawReviewer of denseArrayItems<unknown>(rawReviewers)) {
    if (entries.length >= maxEntries) break;
    if (!isPlainRecord(rawReviewer)) continue;
    const slug = safeGetOwn(rawReviewer, 'slug');
    if (!isValidReviewerSlug(slug) || seenSlugs.has(slug)) {
      continue;
    }
    const entryUrl = `${cleanBaseUrl}/reviewers/${slug}`;
    if (!isSafeSitemapUrl(entryUrl)) continue;
    seenSlugs.add(slug);
    const lastModified = safeRowLastModified(
      safeGetOwn(rawReviewer, 'created_at')
    );
    entries.push({
      url: entryUrl,
      ...(lastModified ? { lastModified } : {}),
      changeFrequency: 'weekly',
      priority: 0.65,
    });
  }

  return entries;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const businessesPromise = listPublicBusinessSitemapRows().catch(
    (err: unknown) => {
      if (shouldRethrowRuntimeRateDataError(err)) {
        throw toRuntimeRateDataUnavailableError('sitemap businesses', err);
      }
      return [] as readonly BusinessSitemapRowInput[];
    }
  );
  const reviewersPromise = listPublicReviewerSitemapRows().catch(
    (err: unknown) => {
      if (shouldRethrowRuntimeRateDataError(err)) {
        throw toRuntimeRateDataUnavailableError('sitemap reviewers', err);
      }
      return [] as readonly ReviewerSitemapRowInput[];
    }
  );
  // Prevent unhandledRejection when an earlier sibling rejects before
  // Promise.all settles.
  businessesPromise.catch(() => undefined);
  reviewersPromise.catch(() => undefined);

  const newestEntryDate = (
    entries: MetadataRoute.Sitemap
  ): Date | undefined => {
    let newest: Date | undefined;
    for (const entry of entries) {
      const candidate = safeValidDate(entry.lastModified);
      if (candidate) {
        newest = newestOf(newest, candidate);
      }
    }
    return newest;
  };

  const buildBusinessFallback = async (): Promise<MetadataRoute.Sitemap> => {
    const [rawBusinesses, rawReviewers] = await Promise.all([
      businessesPromise,
      reviewersPromise,
    ]);
    const fallbackBusinessEntries = buildSitemapBusinessEntries({
      businesses: rawBusinesses,
      baseUrl,
    });
    const fallbackReviewerEntries = buildSitemapReviewerEntries({
      reviewers: rawReviewers,
      baseUrl,
    });
    const latestBusiness = newestEntryDate(fallbackBusinessEntries);
    return capSitemapEntries(
      [
        ...staticEntries(null, undefined, latestBusiness),
        ...fallbackBusinessEntries,
        ...fallbackReviewerEntries,
      ],
      SITEMAP_MAX_TOTAL_URLS
    );
  };

  try {
    // Product and merchant URLs come from the whole catalogue; the curated
    // 1v1 battles seed from the global top batch and backfill any populated
    // category truncated by the 500-row cap.
    const [rawRows, rawGlobalProducts, rawBusinesses, rawReviewers] =
      await Promise.all([
        getCachedSitemapRows(),
        getCachedMasterProducts({ categorySlug: 'all', limit: 500 }),
        businessesPromise,
        reviewersPromise,
      ]);
    if (!isPlainRecord(rawRows)) {
      if (!isBuildOrUnconfiguredRateEnv()) {
        throw toRuntimeRateDataUnavailableError('sitemap rows', {
          message: 'malformed sitemap rows payload',
        });
      }
      return buildBusinessFallback();
    }

    const rawRowProducts = denseArrayItems<unknown>(
      safeGetOwn(rawRows, 'products')
    );
    const rowProducts: SitemapProductRowInput[] = [];
    for (const rawProduct of rawRowProducts) {
      if (!isPlainRecord(rawProduct)) continue;
      const slug = safeGetOwn(rawProduct, 'slug');
      if (!isValidSitemapProductSlug(slug)) continue;
      const rawName = safeGetOwn(rawProduct, 'name');
      const rawModel = safeGetOwn(rawProduct, 'model');
      const rawCategoryId = safeGetOwn(rawProduct, 'category_id');
      const rawUpdatedAt = safeGetOwn(rawProduct, 'updated_at');
      const parsedUpdatedAt = safeRowLastModified(rawUpdatedAt);
      const cleanCategoryId =
        typeof rawCategoryId === 'string' &&
        !hasLoneSurrogate(rawCategoryId) &&
        !CONTROL_CHAR_RE.test(rawCategoryId)
          ? rawCategoryId
          : null;
      rowProducts.push({
        slug,
        name: typeof rawName === 'string' ? stripLoneSurrogates(rawName) : null,
        model:
          typeof rawModel === 'string' ? stripLoneSurrogates(rawModel) : null,
        category_id: cleanCategoryId,
        metadata: cleanCategoryHintObject(safeGetOwn(rawProduct, 'metadata')),
        specifications: cleanCategoryHintObject(
          safeGetOwn(rawProduct, 'specifications')
        ),
        updated_at: parsedUpdatedAt ? parsedUpdatedAt.toISOString() : null,
      });
    }

    const rawRowMerchants = denseArrayItems<unknown>(
      safeGetOwn(rawRows, 'merchants')
    );
    const rowMerchants: Array<{
      id: string;
      updated_at: string | null;
      imageUrl?: string;
    }> = [];
    for (const rawMerchant of rawRowMerchants) {
      if (!isPlainRecord(rawMerchant)) continue;
      const id = safeGetOwn(rawMerchant, 'id');
      if (!isValidSitemapProductSlug(id)) continue;
      const rawUpdatedAt = safeGetOwn(rawMerchant, 'updated_at');
      const parsedUpdatedAt = safeRowLastModified(rawUpdatedAt);
      const imageUrl = resolveSitemapMerchantImage(rawMerchant, baseUrl);
      rowMerchants.push({
        id,
        updated_at: parsedUpdatedAt ? parsedUpdatedAt.toISOString() : null,
        ...(imageUrl ? { imageUrl } : {}),
      });
    }

    // RATE_ITEM_MODEL on: versus pairs name Items with the map the product
    // URLs were built from (DOS/Rate#1156, #1275); off: null.
    const rawItemSlugs = safeGetOwn(rawRows, 'itemSlugByVariantSlug');
    const itemSlugs = safeIsMap<string, string>(rawItemSlugs)
      ? rawItemSlugs
      : null;
    const rawCatSlugById = safeGetOwn(rawRows, 'categorySlugById');
    const catSlugById = safeIsMap<string, string>(rawCatSlugById)
      ? rawCatSlugById
      : new Map<string, string>();

    const variantsByItemSlug = new Map<string, string[]>();
    if (itemSlugs) {
      try {
        for (const [variantSlug, itemSlug] of Map.prototype.entries.call(
          itemSlugs
        ) as IterableIterator<[unknown, unknown]>) {
          if (
            typeof variantSlug !== 'string' ||
            typeof itemSlug !== 'string' ||
            !variantSlug ||
            !itemSlug ||
            hasLoneSurrogate(variantSlug) ||
            hasLoneSurrogate(itemSlug) ||
            CONTROL_CHAR_RE.test(variantSlug) ||
            CONTROL_CHAR_RE.test(itemSlug)
          ) {
            continue;
          }
          const list = variantsByItemSlug.get(itemSlug);
          if (list) list.push(variantSlug);
          else variantsByItemSlug.set(itemSlug, [variantSlug]);
        }
      } catch {
        // Ignore malformed map iterator.
      }
    }

    const sitemapCountByCategory = new Map<CanonicalCategorySlug, number>();
    for (const product of rowProducts) {
      const catSlug = getMasterProductCategorySlug(product, catSlugById);
      sitemapCountByCategory.set(
        catSlug,
        (sitemapCountByCategory.get(catSlug) ?? 0) + 1
      );
    }

    const globalProducts: MasterProduct[] = [];
    for (const rawProduct of denseArrayItems<unknown>(rawGlobalProducts)) {
      if (!isPlainRecord(rawProduct)) continue;
      globalProducts.push(rawProduct as unknown as MasterProduct);
    }

    const fetchedCountByCategory = new Map<CanonicalCategorySlug, number>();
    for (const product of globalProducts) {
      const catSlug = getMasterProductCategorySlug(product, catSlugById);
      fetchedCountByCategory.set(
        catSlug,
        (fetchedCountByCategory.get(catSlug) ?? 0) + 1
      );
    }

    const starvedCategories = VALID_LEADERBOARD_CATEGORIES.filter((cat) => {
      const totalInCat = sitemapCountByCategory.get(cat) ?? 0;
      if (totalInCat < 2) return false;
      const fetchedInCat = fetchedCountByCategory.get(cat) ?? 0;
      return (
        fetchedInCat <
        Math.min(totalInCat, SITEMAP_CATEGORY_CANDIDATE_FETCH_LIMIT)
      );
    });

    const extraCategoryBatches: MasterProduct[][] = Array.from(
      { length: starvedCategories.length },
      () => []
    );
    if (starvedCategories.length > 0) {
      await forEachWithConcurrency(
        starvedCategories.map((cat, index) => ({ cat, index })),
        SITEMAP_BACKFILL_CONCURRENCY,
        async ({ cat, index }) => {
          const fetched = await getCachedMasterProducts({
            categorySlug: cat,
            sort: 'rating_desc',
            limit: SITEMAP_CATEGORY_CANDIDATE_FETCH_LIMIT,
          }).catch((err: unknown) => {
            if (shouldRethrowRuntimeRateDataError(err)) {
              throw toRuntimeRateDataUnavailableError(
                'sitemap category backfill',
                err
              );
            }
            return [];
          });
          const cleanBatch: MasterProduct[] = [];
          for (const item of denseArrayItems<unknown>(fetched)) {
            if (isPlainRecord(item)) {
              cleanBatch.push(item as unknown as MasterProduct);
            }
          }
          extraCategoryBatches[index] = cleanBatch;
        }
      );
    }

    const candidateProducts: MasterProduct[] = [];
    const seenCandidateKeys = new Set<string>();
    const allCandidateBatches: readonly MasterProduct[][] = [
      globalProducts,
      ...extraCategoryBatches,
    ];
    for (const batch of allCandidateBatches) {
      for (const product of batch) {
        if (!isPlainRecord(product)) continue;
        const rawId = safeGetOwn(product, 'id');
        const rawSlug = safeGetOwn(product, 'slug');
        const dedupeKey =
          (typeof rawId === 'string' && rawId) ||
          (typeof rawSlug === 'string' && rawSlug) ||
          '';
        if (!dedupeKey || seenCandidateKeys.has(dedupeKey)) continue;
        seenCandidateKeys.add(dedupeKey);
        candidateProducts.push(product);
      }
    }

    const dates = buildSitemapLastModified(
      rowProducts.map((product) => ({
        slug: product.slug,
        fallbackSlugs: variantsByItemSlug.get(product.slug),
        categorySlug: getMasterProductCategorySlug(product, catSlugById),
        updatedAt: product.updated_at,
      }))
    );

    const productEntries = buildSitemapProductEntries({
      products: rowProducts,
      categorySlugById: catSlugById,
      variantsByItemSlug,
      candidateProducts,
      itemSlugs,
      baseUrl,
    });

    const merchantEntries: MetadataRoute.Sitemap = [];
    for (const merchant of rowMerchants) {
      const entryUrl = `${baseUrl}/merchants/${merchant.id}`;
      if (!isSafeSitemapUrl(entryUrl)) continue;
      const lastModified = safeRowLastModified(merchant.updated_at);
      merchantEntries.push({
        url: entryUrl,
        ...(lastModified ? { lastModified } : {}),
        ...(merchant.imageUrl ? { images: [merchant.imageUrl] } : {}),
        changeFrequency: 'daily',
        priority: 0.82,
      });
    }

    const businessEntries = buildSitemapBusinessEntries({
      businesses: rawBusinesses,
      baseUrl,
    });
    const reviewerEntries = buildSitemapReviewerEntries({
      reviewers: rawReviewers,
      baseUrl,
    });

    // A reduce, not a spread: one argument per merchant could overflow the stack.
    const latestMerchant = rowMerchants.reduce<Date | undefined>(
      (acc, merchant) =>
        newestOf(acc, safeRowLastModified(merchant.updated_at)),
      undefined
    );
    const latestBusiness = newestEntryDate(businessEntries);
    const staticList = staticEntries(dates, latestMerchant, latestBusiness);
    const remainingCapacity = Math.max(
      0,
      SITEMAP_MAX_TOTAL_URLS -
        staticList.length -
        businessEntries.length -
        reviewerEntries.length -
        merchantEntries.length -
        productEntries.length
    );
    const versusEntries = buildSitemapVersusEntries({
      products: candidateProducts,
      itemSlugs,
      variantsByItemSlug,
      categorySlugById: catSlugById,
      dates,
      baseUrl,
      maxPairsPerCategory: SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY,
      maxTotalVersusUrls: Math.min(SITEMAP_MAX_VERSUS_URLS, remainingCapacity),
    });

    // Place bounded directory entries ahead of large product/versus lists so
    // protocol tail capping never silently drops verified business or reviewer profiles.
    return capSitemapEntries(
      [
        ...staticList,
        ...businessEntries,
        ...reviewerEntries,
        ...merchantEntries,
        ...productEntries,
        ...versusEntries,
      ],
      SITEMAP_MAX_TOTAL_URLS
    );
  } catch (err) {
    log.error('sitemap dynamic entries failed', { error: serializeError(err) });
    if (shouldRethrowRuntimeRateDataError(err)) {
      throw toRuntimeRateDataUnavailableError('sitemap dynamic entries', err);
    }
    return buildBusinessFallback();
  }
}
