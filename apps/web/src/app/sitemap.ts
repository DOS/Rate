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

const log = createLogger('sitemap');
const DEFAULT_SITEMAP_BASE_URL = 'https://rate.vn';
const MAX_SITEMAP_URL_LENGTH = 2048;
const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
    /[\s\p{Cc}\p{Cf}]/u.test(trimmed)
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

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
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
  if (maxItems !== undefined && maxItems <= 0) return out;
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
  const limit =
    maxItems !== undefined
      ? Math.min(indices.length, maxItems)
      : indices.length;
  for (let i = 0; i < limit; i += 1) {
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
export const SITEMAP_MAX_VERSUS_URLS = 1_000;
export const SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY = 10;
const SITEMAP_CATEGORY_CANDIDATE_FETCH_LIMIT = 20;
const SITEMAP_BACKFILL_CONCURRENCY = 6;
const SITEMAP_PER_CATEGORY_PAIR_CANDIDATE_WINDOW = 12;

// Which change time a fixed page carries (DOS/Rate#786): 'catalog' pages show
// the newest product change, 'merchants' the newest product or store change,
// a category slug the newest change in that category, and null pages (info
// and tools) a fixed content date from static-page-lastmod.ts (DOS/Rate#3148):
// Google trusts lastmod only when it is accurate, and the render time is not.
type StaticDate = 'catalog' | 'merchants' | CanonicalCategorySlug | null;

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
    path: '/compare',
    date: 'catalog',
    changeFrequency: 'daily',
    priority: 0.85,
  },
  { path: '/inspect', date: null, changeFrequency: 'daily', priority: 0.85 },
  { path: '/developers', date: null, changeFrequency: 'weekly', priority: 0.8 },
  { path: '/about-us', date: null, changeFrequency: 'monthly', priority: 0.7 },
  { path: '/faq', date: null, changeFrequency: 'monthly', priority: 0.7 },
  {
    path: '/privacy-policy',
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
  latestMerchant?: Date
): MetadataRoute.Sitemap {
  const safeDates = isPlainRecord(dates) ? dates : null;
  const rawByCategory = safeDates ? safeGetOwn(safeDates, 'byCategory') : null;
  const byCategory = safeIsMap<string, Date>(rawByCategory)
    ? rawByCategory
    : null;
  const rawLatest = safeDates ? safeGetOwn(safeDates, 'latest') : undefined;
  const latest =
    rawLatest instanceof Date && Number.isFinite(rawLatest.getTime())
      ? rawLatest
      : undefined;
  const safeLatestMerchant =
    latestMerchant instanceof Date && Number.isFinite(latestMerchant.getTime())
      ? latestMerchant
      : undefined;

  const populatedWavePages = VALID_LEADERBOARD_CATEGORIES.filter(
    (cat) =>
      cat !== 'smartphones' &&
      cat !== 'laptops' &&
      cat !== 'tablets' &&
      cat !== 'smartwatches' &&
      cat !== 'earbuds' &&
      Boolean(safeMapGet(byCategory, cat))
  ).map((cat) => ({
    path: `/${cat}`,
    date: cat as StaticDate,
    changeFrequency: 'daily' as const,
    priority: 0.85,
  }));

  return [...STATIC_PAGES, ...populatedWavePages].map(
    ({ path, date, changeFrequency, priority }) => {
      const lastModified =
        date === null
          ? staticPageLastModified(path)
          : !safeDates
            ? undefined
            : date === 'catalog'
              ? latest
              : date === 'merchants'
                ? newestOf(latest, safeLatestMerchant)
                : safeMapGet(byCategory, date);
      return {
        url: `${baseUrl}${path}`,
        ...(lastModified ? { lastModified } : {}),
        changeFrequency,
        priority,
      };
    }
  );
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
        UNSAFE_RECORD_KEYS.has(variantSlug)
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
  const maxPairsPerCategory =
    typeof rawMaxPairsPerCategory === 'number' &&
    Number.isFinite(rawMaxPairsPerCategory)
      ? Math.max(0, Math.min(Math.floor(rawMaxPairsPerCategory), 50))
      : SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY;
  const rawMaxTotalVersusUrls = safeGetOwn(options, 'maxTotalVersusUrls');
  const maxTotalVersusUrls =
    typeof rawMaxTotalVersusUrls === 'number' &&
    Number.isFinite(rawMaxTotalVersusUrls)
      ? Math.max(0, Math.floor(rawMaxTotalVersusUrls))
      : SITEMAP_MAX_VERSUS_URLS;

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
    if (typeof rawSlug !== 'string' || !rawSlug) continue;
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
    const ranked = denseArrayItems<unknown>(
      rankMasterProductsForLeaderboard(catProducts, {
        category,
        criterion: 'combined',
      })
    );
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
    const sideByVariantSlug = new Map<
      string,
      { side: string; mappedItemSlug?: string }
    >();
    const categoryCandidates: MasterProduct[] = [];

    for (const candidate of orderedSourceSlugs) {
      if (!isPlainRecord(candidate)) continue;
      const variantSlug = safeGetOwn(candidate, 'slug');
      if (typeof variantSlug !== 'string' || !variantSlug) continue;
      const mappedItemSlug = safeMapGet(itemSlugs, variantSlug);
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
      });
      categoryCandidates.push(candidate);
    }

    if (categoryCandidates.length < 2) continue;

    // Preserve flagship 1v1 ordering via buildPopular1v1BattlesForCategory for
    // top pairs, then extend deterministically within the category window.
    const popularPairs = denseArrayItems<unknown>(
      buildPopular1v1BattlesForCategory(categoryCandidates, category, 20)
    );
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
      if (
        href !== `/compare/${firstSlug}-vs-${secondSlug}` ||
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
      const lastModified = dates
        ? versusLastModified(
            dates,
            [resolvedA.side, resolvedA.mappedItemSlug, variantSlugA],
            [resolvedB.side, resolvedB.mappedItemSlug, variantSlugB]
          )
        : undefined;
      categoryPool.push({
        pairKey,
        entry: {
          url: `${cleanBaseUrl}${href}`,
          ...(lastModified ? { lastModified } : {}),
          changeFrequency: 'daily',
          priority: 0.83,
        },
      });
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
  const limit =
    typeof maxTotal === 'number' && Number.isFinite(maxTotal)
      ? Math.max(0, Math.floor(maxTotal))
      : SITEMAP_MAX_TOTAL_URLS;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || safeIsArray(value)) {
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
  if (!rawSlug || rawSlug.length > 256 || /[\s\p{Cc}\p{Cf}]/u.test(rawSlug)) {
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
  if (typeof rawSlug !== 'string') return null;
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
    !cleaned ||
    cleaned.length > MAX_SITEMAP_URL_LENGTH ||
    /[\s\p{Cc}\p{Cf}<>'"\\]/u.test(cleaned) ||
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
    return parsed.toString().replace(/&/g, '&amp;');
  } catch {
    return null;
  }
}

function resolveCandidateLocalImage(
  candidate: {
    slug: string;
    thumbnail: string | null;
    images: string[] | null;
  },
  cleanBaseUrl: string
): string | null {
  const knownLocal = sanitizeSitemapImageUrl(
    resolveProductImageUrl(candidate.slug),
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
    if (typeof mappedItemSlug === 'string' && mappedItemSlug) {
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
      if (typeof variantSlug !== 'string' || !variantSlug) continue;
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
    const slug = safeGetOwn(rawProduct, 'slug');
    if (!isValidSitemapProductSlug(slug)) continue;

    const rawName = safeGetOwn(rawProduct, 'name');
    const rawModel = safeGetOwn(rawProduct, 'model');
    const rawCategoryId = safeGetOwn(rawProduct, 'category_id');
    const rawUpdatedAt = safeGetOwn(rawProduct, 'updated_at');
    const cleanProduct: SitemapProductRowInput = {
      slug,
      name: typeof rawName === 'string' ? rawName : null,
      model: typeof rawModel === 'string' ? rawModel : null,
      category_id: typeof rawCategoryId === 'string' ? rawCategoryId : null,
      metadata: cleanCategoryHintObject(safeGetOwn(rawProduct, 'metadata')),
      specifications: cleanCategoryHintObject(
        safeGetOwn(rawProduct, 'specifications')
      ),
      updated_at: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : null,
    };

    const lastModified = rowLastModified(cleanProduct.updated_at);
    const imageUrl = resolveSitemapProductImage(
      slug,
      variantsByItemSlug,
      localImageBySlug,
      cleanBaseUrl
    );
    out.push({
      url: `${cleanBaseUrl}${getMasterProductHref(cleanProduct, categorySlugById)}`,
      ...(lastModified ? { lastModified } : {}),
      ...(imageUrl ? { images: [imageUrl] } : {}),
      changeFrequency: 'daily',
      priority: 0.85,
    });
  }
  return out;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  try {
    // Product and merchant URLs come from the whole catalogue; the curated
    // 1v1 battles seed from the global top batch and backfill any populated
    // category truncated by the 500-row cap.
    const [rawRows, rawGlobalProducts] = await Promise.all([
      getCachedSitemapRows(),
      getCachedMasterProducts({ categorySlug: 'all', limit: 500 }),
    ]);
    if (!isPlainRecord(rawRows)) {
      return capSitemapEntries(staticEntries(null), SITEMAP_MAX_TOTAL_URLS);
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
      rowProducts.push({
        slug,
        name: typeof rawName === 'string' ? rawName : null,
        model: typeof rawModel === 'string' ? rawModel : null,
        category_id: typeof rawCategoryId === 'string' ? rawCategoryId : null,
        metadata: cleanCategoryHintObject(safeGetOwn(rawProduct, 'metadata')),
        specifications: cleanCategoryHintObject(
          safeGetOwn(rawProduct, 'specifications')
        ),
        updated_at: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : null,
      });
    }

    const rawRowMerchants = denseArrayItems<unknown>(
      safeGetOwn(rawRows, 'merchants')
    );
    const rowMerchants: Array<{ id: string; updated_at: string | null }> = [];
    for (const rawMerchant of rawRowMerchants) {
      if (!isPlainRecord(rawMerchant)) continue;
      const id = safeGetOwn(rawMerchant, 'id');
      if (!isValidSitemapProductSlug(id)) continue;
      const rawUpdatedAt = safeGetOwn(rawMerchant, 'updated_at');
      rowMerchants.push({
        id,
        updated_at: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : null,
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
            !itemSlug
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
          }).catch(() => []);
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

    const merchantEntries: MetadataRoute.Sitemap = rowMerchants.map(
      (merchant) => {
        const lastModified = rowLastModified(merchant.updated_at);
        return {
          url: `${baseUrl}/merchants/${merchant.id}`,
          ...(lastModified ? { lastModified } : {}),
          changeFrequency: 'daily',
          priority: 0.82,
        };
      }
    );

    // A reduce, not a spread: one argument per merchant could overflow the stack.
    const latestMerchant = rowMerchants.reduce<Date | undefined>(
      (acc, merchant) => newestOf(acc, rowLastModified(merchant.updated_at)),
      undefined
    );
    const staticList = staticEntries(dates, latestMerchant);
    const remainingCapacity = Math.max(
      0,
      SITEMAP_MAX_TOTAL_URLS -
        staticList.length -
        productEntries.length -
        merchantEntries.length
    );
    const versusEntries = buildSitemapVersusEntries({
      products: candidateProducts,
      itemSlugs,
      categorySlugById: catSlugById,
      dates,
      baseUrl,
      maxPairsPerCategory: SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY,
      maxTotalVersusUrls: Math.min(SITEMAP_MAX_VERSUS_URLS, remainingCapacity),
    });

    return capSitemapEntries(
      [...staticList, ...productEntries, ...versusEntries, ...merchantEntries],
      SITEMAP_MAX_TOTAL_URLS
    );
  } catch (err) {
    log.error('sitemap dynamic entries failed', { error: serializeError(err) });
    return capSitemapEntries(staticEntries(null), SITEMAP_MAX_TOTAL_URLS);
  }
}
