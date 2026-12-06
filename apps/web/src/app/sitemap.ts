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
const baseUrl = (env.APP_PUBLIC_URL || 'https://rate.vn').replace(/\/$/, '');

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
  const populatedWavePages = VALID_LEADERBOARD_CATEGORIES.filter(
    (cat) =>
      cat !== 'smartphones' &&
      cat !== 'laptops' &&
      cat !== 'tablets' &&
      cat !== 'smartwatches' &&
      cat !== 'earbuds' &&
      Boolean(dates?.byCategory.get(cat))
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
          : !dates
            ? undefined
            : date === 'catalog'
              ? dates.latest
              : date === 'merchants'
                ? newestOf(dates.latest, latestMerchant)
                : dates.byCategory.get(date);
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
  if (!itemSlugs) return null;
  const itemSlugBySlug = Object.create(null) as Record<string, string>;
  for (const [variantSlug, itemSlug] of itemSlugs) {
    if (!variantSlug || !itemSlug || variantSlug === '__proto__') continue;
    itemSlugBySlug[variantSlug] = itemSlug;
  }
  return itemSlugBySlug;
}

function stampProductCategory(
  product: MasterProduct,
  categorySlugById?: ReadonlyMap<string, string> | null
): { product: MasterProduct; categorySlug: CanonicalCategorySlug } {
  const categorySlug = getMasterProductCategorySlug(
    product,
    categorySlugById ?? undefined
  );
  const existingMeta =
    product.metadata &&
    typeof product.metadata === 'object' &&
    !Array.isArray(product.metadata)
      ? product.metadata
      : {};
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
  return categoryProducts
    .filter((p) => p.slug && !alreadyEvaluatedSlugs.has(p.slug))
    .slice()
    .sort((a, b) => {
      const aReviews =
        typeof a.authentic_review_count === 'number' &&
        Number.isFinite(a.authentic_review_count)
          ? a.authentic_review_count
          : 0;
      const bReviews =
        typeof b.authentic_review_count === 'number' &&
        Number.isFinite(b.authentic_review_count)
          ? b.authentic_review_count
          : 0;
      if (bReviews !== aReviews) return bReviews - aReviews;
      const aMerchants =
        typeof a.merchant_count === 'number' &&
        Number.isFinite(a.merchant_count)
          ? a.merchant_count
          : 0;
      const bMerchants =
        typeof b.merchant_count === 'number' &&
        Number.isFinite(b.merchant_count)
          ? b.merchant_count
          : 0;
      if (bMerchants !== aMerchants) return bMerchants - aMerchants;
      return a.slug.localeCompare(b.slug);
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
  const cleanBaseUrl = (options.baseUrl || baseUrl).replace(/\/$/, '');
  const categories = options.categories ?? VALID_LEADERBOARD_CATEGORIES;
  const maxPairsPerCategory =
    typeof options.maxPairsPerCategory === 'number' &&
    Number.isFinite(options.maxPairsPerCategory)
      ? Math.max(0, Math.min(Math.floor(options.maxPairsPerCategory), 50))
      : SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY;
  const maxTotalVersusUrls =
    typeof options.maxTotalVersusUrls === 'number' &&
    Number.isFinite(options.maxTotalVersusUrls)
      ? Math.max(0, Math.floor(options.maxTotalVersusUrls))
      : SITEMAP_MAX_VERSUS_URLS;

  if (
    maxPairsPerCategory === 0 ||
    maxTotalVersusUrls === 0 ||
    !Array.isArray(options.products) ||
    options.products.length < 2
  ) {
    return [];
  }

  const itemSlugs = options.itemSlugs ?? null;
  const itemSlugBySlug = buildItemSlugLookup(itemSlugs);
  const dates = options.dates ?? null;

  const productsByCategory = new Map<CanonicalCategorySlug, MasterProduct[]>();
  for (const rawProduct of options.products) {
    if (!rawProduct || typeof rawProduct !== 'object') continue;
    const { categorySlug, product } = stampProductCategory(
      rawProduct,
      options.categorySlugById
    );
    const list = productsByCategory.get(categorySlug);
    if (list) list.push(product);
    else productsByCategory.set(categorySlug, [product]);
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
    const ranked = rankMasterProductsForLeaderboard(catProducts, {
      category,
      criterion: 'combined',
    });
    const evaluatedRankedSlugs = new Set<string>();
    for (const entry of ranked) {
      if (entry.slug) evaluatedRankedSlugs.add(entry.slug);
    }
    const orderedSourceSlugs = [
      ...ranked.map((entry) => entry.product),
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
      const variantSlug = candidate.slug;
      if (!variantSlug) continue;
      const mappedItemSlug = itemSlugs ? itemSlugs.get(variantSlug) : undefined;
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
      if (itemSlugBySlug && mappedItemSlug && variantSlug !== '__proto__') {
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
    const popularPairs = buildPopular1v1BattlesForCategory(
      categoryCandidates,
      category,
      20
    );
    const candidatePairs: Array<{
      variantSlugA: string;
      variantSlugB: string;
    }> = popularPairs.map((pair) => ({
      variantSlugA: pair.productA.slug,
      variantSlugB: pair.productB.slug,
    }));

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
  return entries.slice(0, limit);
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
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeOwnProp<T = unknown>(
  obj: Record<string, unknown>,
  key: string
): T | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  try {
    return obj[key] as T;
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
  const rawSlug = safeOwnProp(rawHintContainer, 'category_slug');
  if (typeof rawSlug !== 'string') return null;
  return { category_slug: rawSlug };
}

function sanitizeCandidateProduct(rawCandidate: unknown): {
  slug: string;
  thumbnail: string | null;
  images: string[] | null;
} | null {
  if (!isPlainRecord(rawCandidate)) return null;
  const slug = safeOwnProp(rawCandidate, 'slug');
  if (!isValidSitemapProductSlug(slug)) return null;
  const rawThumbnail = safeOwnProp(rawCandidate, 'thumbnail');
  const thumbnail = typeof rawThumbnail === 'string' ? rawThumbnail : null;
  const rawImages = safeOwnProp(rawCandidate, 'images');
  let images: string[] | null = null;
  if (Array.isArray(rawImages)) {
    const cleanImages: string[] = [];
    for (let i = 0; i < rawImages.length; i += 1) {
      if (!Object.hasOwn(rawImages, i)) continue;
      let entry: unknown;
      try {
        entry = rawImages[i];
      } catch {
        continue;
      }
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
  const cleanedBase = rawBaseUrl.trim().replace(/\/+$/, '');
  const cleaned = rawUrl.trim();
  if (
    !cleanedBase ||
    !cleaned ||
    cleaned.length > 2048 ||
    /[\s\p{Cc}\p{Cf}<>'"\\]/u.test(cleaned) ||
    cleaned.startsWith('//') ||
    cleaned.includes('..')
  ) {
    return null;
  }
  try {
    const baseParsed = new URL(cleanedBase);
    if (baseParsed.protocol !== 'https:') return null;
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
    for (let i = 0; i < candidate.images.length; i += 1) {
      if (!Object.hasOwn(candidate.images, i)) continue;
      const fromImage = sanitizeSitemapImageUrl(
        candidate.images[i],
        cleanBaseUrl
      );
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
  if (!Array.isArray(candidateProducts)) return imageBySlug;
  const safeItemSlugs = itemSlugs instanceof Map ? itemSlugs : null;
  for (let i = 0; i < candidateProducts.length; i += 1) {
    if (!Object.hasOwn(candidateProducts, i)) continue;
    let rawCandidate: unknown;
    try {
      rawCandidate = candidateProducts[i];
    } catch {
      continue;
    }
    const candidate = sanitizeCandidateProduct(rawCandidate);
    if (!candidate) continue;
    const resolved = resolveCandidateLocalImage(candidate, cleanBaseUrl);
    if (!resolved) continue;
    const variantKey = candidate.slug.toLowerCase();
    if (!imageBySlug.has(variantKey)) {
      imageBySlug.set(variantKey, resolved);
    }
    const mappedItemSlug = safeItemSlugs
      ? Map.prototype.get.call(safeItemSlugs, candidate.slug)
      : undefined;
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

  const variantSlugs =
    variantsByItemSlug instanceof Map
      ? Map.prototype.get.call(variantsByItemSlug, slug)
      : undefined;
  if (Array.isArray(variantSlugs)) {
    for (let i = 0; i < variantSlugs.length; i += 1) {
      if (!Object.hasOwn(variantSlugs, i)) continue;
      let variantSlug: unknown;
      try {
        variantSlug = variantSlugs[i];
      } catch {
        continue;
      }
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
  const rawProducts = safeOwnProp(options, 'products');
  if (!Array.isArray(rawProducts) || rawProducts.length === 0) {
    return [];
  }
  const rawBaseUrl = safeOwnProp(options, 'baseUrl');
  const cleanBaseUrl = (
    typeof rawBaseUrl === 'string' && rawBaseUrl.trim()
      ? rawBaseUrl.trim()
      : baseUrl
  ).replace(/\/+$/, '');
  const rawCategorySlugById = safeOwnProp(options, 'categorySlugById');
  const categorySlugById =
    rawCategorySlugById instanceof Map ? rawCategorySlugById : undefined;
  const rawVariantsByItemSlug = safeOwnProp(options, 'variantsByItemSlug');
  const variantsByItemSlug =
    rawVariantsByItemSlug instanceof Map ? rawVariantsByItemSlug : null;
  const rawCandidateProducts = safeOwnProp(options, 'candidateProducts');
  const candidateProducts = Array.isArray(rawCandidateProducts)
    ? rawCandidateProducts
    : null;
  const rawItemSlugs = safeOwnProp(options, 'itemSlugs');
  const itemSlugs = rawItemSlugs instanceof Map ? rawItemSlugs : null;

  const localImageBySlug = buildLocalCandidateImageLookup(
    candidateProducts,
    itemSlugs,
    cleanBaseUrl
  );

  const out: MetadataRoute.Sitemap = [];
  for (let i = 0; i < rawProducts.length; i += 1) {
    if (!Object.hasOwn(rawProducts, i)) continue;
    let rawProduct: unknown;
    try {
      rawProduct = rawProducts[i];
    } catch {
      continue;
    }
    if (!isPlainRecord(rawProduct)) continue;
    const slug = safeOwnProp(rawProduct, 'slug');
    if (!isValidSitemapProductSlug(slug)) continue;

    const rawName = safeOwnProp(rawProduct, 'name');
    const rawModel = safeOwnProp(rawProduct, 'model');
    const rawCategoryId = safeOwnProp(rawProduct, 'category_id');
    const rawUpdatedAt = safeOwnProp(rawProduct, 'updated_at');
    const cleanProduct: SitemapProductRowInput = {
      slug,
      name: typeof rawName === 'string' ? rawName : null,
      model: typeof rawModel === 'string' ? rawModel : null,
      category_id: typeof rawCategoryId === 'string' ? rawCategoryId : null,
      metadata: cleanCategoryHintObject(safeOwnProp(rawProduct, 'metadata')),
      specifications: cleanCategoryHintObject(
        safeOwnProp(rawProduct, 'specifications')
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
    const [rows, globalProducts] = await Promise.all([
      getCachedSitemapRows(),
      getCachedMasterProducts({ categorySlug: 'all', limit: 500 }),
    ]);
    // RATE_ITEM_MODEL on: versus pairs name Items with the map the product
    // URLs were built from (DOS/Rate#1156, #1275); off: null.
    const itemSlugs = rows.itemSlugByVariantSlug ?? null;
    const catSlugById = rows.categorySlugById;

    const variantsByItemSlug = new Map<string, string[]>();
    if (itemSlugs) {
      for (const [variantSlug, itemSlug] of itemSlugs) {
        if (!variantSlug || !itemSlug) continue;
        const list = variantsByItemSlug.get(itemSlug);
        if (list) list.push(variantSlug);
        else variantsByItemSlug.set(itemSlug, [variantSlug]);
      }
    }

    const sitemapCountByCategory = new Map<CanonicalCategorySlug, number>();
    for (const product of rows.products) {
      const catSlug = getMasterProductCategorySlug(product, catSlugById);
      sitemapCountByCategory.set(
        catSlug,
        (sitemapCountByCategory.get(catSlug) ?? 0) + 1
      );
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
          extraCategoryBatches[index] = await getCachedMasterProducts({
            categorySlug: cat,
            sort: 'rating_desc',
            limit: SITEMAP_CATEGORY_CANDIDATE_FETCH_LIMIT,
          }).catch(() => []);
        }
      );
    }

    const candidateProducts: MasterProduct[] = [];
    const seenCandidateKeys = new Set<string>();
    for (const product of [...globalProducts, ...extraCategoryBatches.flat()]) {
      const dedupeKey = product.id || product.slug;
      if (!dedupeKey || seenCandidateKeys.has(dedupeKey)) continue;
      seenCandidateKeys.add(dedupeKey);
      candidateProducts.push(product);
    }

    const dates = buildSitemapLastModified(
      rows.products.map((product) => ({
        slug: product.slug,
        fallbackSlugs: variantsByItemSlug.get(product.slug),
        categorySlug: getMasterProductCategorySlug(product, catSlugById),
        updatedAt: product.updated_at,
      }))
    );

    const productEntries = buildSitemapProductEntries({
      products: rows.products,
      categorySlugById: catSlugById,
      variantsByItemSlug,
      candidateProducts,
      itemSlugs,
      baseUrl,
    });

    const merchantEntries: MetadataRoute.Sitemap = rows.merchants.map(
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
    const latestMerchant = rows.merchants.reduce<Date | undefined>(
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
