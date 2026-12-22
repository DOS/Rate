import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-home-cwv-3940',
};

function messagesForLocale(locale: Locale): Record<string, unknown> {
  return (locale === 'vi' ? viMessages : enMessages) as unknown as Record<
    string,
    unknown
  >;
}

/** Collect all balanced `@media ... { ... }` blocks matching `headerRe`. */
function collectMediaBlocks(css: string, headerRe: RegExp): string[] {
  const blocks: string[] = [];
  const globalRe = new RegExp(
    headerRe.source,
    headerRe.flags.includes('g') ? headerRe.flags : `${headerRe.flags}g`
  );
  for (const match of css.matchAll(globalRe)) {
    const start = match.index;
    if (start === undefined) continue;
    const openBrace = css.indexOf('{', start);
    if (openBrace === -1) continue;
    let depth = 0;
    let end = -1;
    for (let i = openBrace; i < css.length; i += 1) {
      const ch = css[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end !== -1) {
      blocks.push(css.slice(start, end));
    }
  }
  return blocks;
}

/** Extract each `<article class="rate-card rate-product-card ...">...</article>` block. */
function extractProductCardBlocks(html: string): string[] {
  const cards: string[] = [];
  const marker = '<article class="rate-card rate-product-card';
  let idx = 0;
  while (idx < html.length) {
    const start = html.indexOf(marker, idx);
    if (start === -1) break;
    const end = html.indexOf('</article>', start);
    if (end === -1) break;
    cards.push(html.slice(start, end + '</article>'.length));
    idx = end + '</article>'.length;
  }
  return cards;
}

function extractFirstImgTag(fragment: string): string | null {
  const match = /<img\b[^>]*>/i.exec(fragment);
  return match ? match[0] : null;
}

/**
 * Extract plain text from rendered HTML without script bodies using a linear
 * character scan (avoids HTML-filtering regexes flagged by CodeQL).
 */
function extractVisibleText(html: string): string {
  const lower = html.toLowerCase();
  const chunks: string[] = [];
  let idx = 0;
  while (idx < html.length) {
    const lt = html.indexOf('<', idx);
    if (lt === -1) {
      chunks.push(html.slice(idx));
      break;
    }
    if (lt > idx) {
      chunks.push(html.slice(idx, lt));
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) break;
    const tagLower = lower.slice(lt + 1, gt).trimStart();
    if (
      tagLower.startsWith('script') &&
      (tagLower.length === 6 || /[\s/>]/.test(tagLower[6] ?? ''))
    ) {
      const closeStart = lower.indexOf('</script', gt + 1);
      if (closeStart === -1) break;
      const closeEnd = html.indexOf('>', closeStart + 8);
      if (closeEnd === -1) break;
      chunks.push(' ');
      idx = closeEnd + 1;
    } else {
      chunks.push(' ');
      idx = gt + 1;
    }
  }
  return chunks.join('').replace(/\s+/g, ' ');
}

function makeHomeCwvFixtures(options?: {
  productCount?: number;
  firstCardHasThumbnail?: boolean;
  /**
   * Number of leading featured Row 1 cards (0..3) forced to lack thumbnails
   * while remaining ahead of thumbnail-bearing cards in `selectHomeFeaturedProducts`
   * (tier 3: rated/priced without image, before tier 4: image without rating/price).
   */
  imagelessRow1Count?: number;
  /** Override card #0 thumbnail with a raw string (e.g. protocol-relative `//...`) and empty images. */
  firstCardRawThumbnail?: string;
  /** Optional per-index thumbnail overrides for testing mixed local WebP vs external retail CDN Row 1 cards (DOS/Rate#4125). */
  thumbnailByIndex?: Readonly<Record<number, string | null>>;
}) {
  const count = options?.productCount ?? 8;
  const firstCardHasThumbnail = options?.firstCardHasThumbnail ?? true;
  const imagelessRow1Count = options?.imagelessRow1Count ?? 0;
  const firstCardRawThumbnail = options?.firstCardRawThumbnail;
  const thumbnailByIndex = options?.thumbnailByIndex;

  const categories = [
    'smartphones',
    'laptops',
    'tablets',
    'smartwatches',
    'earbuds',
    'tvs',
    'monitors',
    'cameras',
  ].map((slug, idx) => ({
    id: `cat-${idx + 1}`,
    slug,
    name: slug,
    routeHref: `/${slug}`,
    productCount: 10 - idx,
  }));

  const products = Array.from({ length: count }, (_, i) => {
    const isImageless =
      (i === 0 && !firstCardHasThumbnail) || i < imagelessRow1Count;
    const isProtoRelativeFirst = i === 0 && firstCardRawThumbnail !== undefined;
    const demoteBehindImageless = imagelessRow1Count > 0 && !isImageless;
    return {
      id: `prod-${i + 1}`,
      slug: `apple-iphone-${16 - i}-pro-max-256gb`,
      item_slug: `apple-iphone-${16 - i}-pro-max`,
      name: `iPhone ${16 - i} Pro Max 256GB`,
      brand: 'Apple',
      category_id: 'cat-1',
      entity_type: 'product',
      min_price: demoteBehindImageless ? 0 : 25_000_000 + i * 1_000_000,
      max_price: demoteBehindImageless ? 0 : 28_000_000 + i * 1_000_000,
      user_rating_weighted: demoteBehindImageless ? 0 : 4.8 - i * 0.1,
      expert_rating: demoteBehindImageless ? null : 9.0 - i * 0.2,
      authentic_review_count: demoteBehindImageless ? 0 : 100 - i * 10,
      total_reviews: demoteBehindImageless ? 0 : 110 - i * 10,
      merchant_count: 6,
      ram_gb: 8,
      storage_gb: 256,
      key_specs: { screen: '6.9" OLED', chip: 'A18 Pro', battery: '4685 mAh' },
      specifications: { category_slug: 'smartphones' },
      metadata: { category_slug: 'smartphones' },
      thumbnail:
        thumbnailByIndex && Object.hasOwn(thumbnailByIndex, i)
          ? (thumbnailByIndex[i] ?? null)
          : isProtoRelativeFirst
            ? firstCardRawThumbnail
            : isImageless
              ? null
              : '/img/devices/apple-macbook-air-m3-13-inch-256gb.jpg',
      images:
        thumbnailByIndex && Object.hasOwn(thumbnailByIndex, i)
          ? thumbnailByIndex[i]
            ? [thumbnailByIndex[i]!]
            : []
          : isProtoRelativeFirst || isImageless
            ? []
            : ['/img/devices/apple-macbook-air-m3-13-inch-256gb.jpg'],
      status: 'published',
    };
  });

  const merchants = Array.from({ length: 4 }, (_, i) => ({
    id: `11111111-1111-4111-8111-11111111120${i}`,
    name: `Verified Store ${i + 1}`,
    platform: i % 2 === 0 ? 'shopee' : 'lazada',
    platform_shop_id: `991000${i}`,
    is_official: i < 2,
    trust_score: 90 - i * 4,
    dosafe_risk_score: 10 + i * 3,
    review_risk_score: 12 + i * 4,
    review_risk_breakdown: {
      total_reviews: 80,
      seeding_fake_count: i,
      coin_spam_count: 1,
      sabotage_or_bombing_count: 0,
    },
    rating_star: 4.7,
    product_count: 120,
    follower_count: 42000,
    updated_at: '2026-11-10T00:00:00Z',
  }));

  const dealRadar = {
    totalOffersAnalyzed: 320,
    totalMerchantsAnalyzed: 18,
    totalClustersAnalyzed: 30,
    genuineDeals: [
      {
        id: 'g-0',
        productSlug: products[0]!.slug,
        productName: products[0]!.name,
        categorySlug: 'smartphones',
        platform: 'shopee',
        merchantName: 'Apple Flagship',
        priceCurrent: 24_000_000,
        marketMedianPrice: 27_000_000,
        savingsVsMedianPct: 11,
      },
    ],
    fakeSaleTraps: [
      {
        id: 'f-0',
        productSlug: products[0]!.slug,
        productName: products[0]!.name,
        categorySlug: 'smartphones',
        platform: 'lazada',
        merchantName: 'Trap Shop',
        priceCurrent: 29_000_000,
        priceOriginal: 39_000_000,
        fakeMarkupPct: 34,
      },
    ],
    priceSpreadLeaders: [
      {
        id: 's-0',
        productSlug: products[0]!.slug,
        productName: products[0]!.name,
        categorySlug: 'smartphones',
        cheapestPlatform: 'shopee',
        priciestPlatform: 'tiki',
        spreadVnd: 3_500_000,
        spreadPct: 14,
      },
    ],
  };

  const stats = {
    masterProductsCount: 320,
    priceObservationsCount: 12400,
    totalReviewsCount: 2400,
    merchantsCount: 18,
    authenticReviewsCount: 2250,
    authenticRatioPct: 93.8,
    filteredSeedingCount: 150,
    categoriesWithCounts: categories,
    recentReviewsSample: Array.from({ length: 3 }, (_, i) => ({
      id: `rev-${i}`,
      author_name: `Reviewer ${i + 1}`,
      rating_star: 5 - (i % 2),
      comment: 'Solid battery life and reliable display brightness outdoors.',
      include_in_rating: true,
      flag_category: 'authentic',
      fake_probability: 0.03,
      masterRouteHref: `/smartphones/${products[Math.min(i, products.length - 1)]!.slug}`,
      productTitle: products[Math.min(i, products.length - 1)]!.name,
    })),
  };

  return { products, merchants, dealRadar, stats };
}

let activeLocale: Locale = 'vi';
let activeFixtures = makeHomeCwvFixtures({ productCount: 6 });
let cachedHomeComponent:
  | ((props: {
      params: Promise<{ locale: string }>;
    }) => Promise<React.ReactNode>)
  | null = null;
let origModuleLoad:
  ((req: string, parent: unknown, isMain: boolean) => unknown) | null = null;

async function ensureHomeModuleLoaded() {
  if (cachedHomeComponent) return cachedHomeComponent;
  const mod = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  origModuleLoad = mod._load;
  const origLoad = origModuleLoad;

  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req.endsWith('.module.css')) {
      return new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    }
    if (req.endsWith('.css') || req.endsWith('.scss')) return {};
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: () => {},
        getLocale: async () => activeLocale,
        getMessages: async () => messagesForLocale(activeLocale),
        getTranslations: async (opts?: {
          locale?: string;
          namespace?: string;
        }) => {
          const loc = (opts?.locale as Locale | undefined) ?? activeLocale;
          return createTranslator({
            locale: loc,
            messages: messagesForLocale(loc),
            namespace: opts?.namespace as never,
          });
        },
      };
    }
    if (
      req.endsWith('/components/page-shell') ||
      req === './components/page-shell'
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', { id: 'main-content' }, children),
      };
    }
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          children,
          prefetch: _prefetch,
          ...rest
        }: {
          href: string;
          children?: React.ReactNode;
          prefetch?: boolean | null;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
        useRouter: () => mockRouter,
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedHomeExpertMasterProducts: async () => [],
        getCachedMasterPlaceDetailsBatch: async () => new Map(),
        getCachedMasterProducts: async () => activeFixtures.products,
        getCachedMerchantsList: async () => activeFixtures.merchants,
        getCachedRatePlatformStats: async () => activeFixtures.stats,
        getCrossPlatformDealRadar: async () => activeFixtures.dealRadar,
        groupCatalogRowsByItem: async (rows: unknown[]) => rows,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const imported = await import('../page');
    cachedHomeComponent = imported.default;
    return cachedHomeComponent;
  } finally {
    if (origModuleLoad) {
      mod._load = origModuleLoad;
      origModuleLoad = null;
    }
  }
}

async function renderHomeSsr(
  locale: Locale,
  fixtures: ReturnType<typeof makeHomeCwvFixtures>
): Promise<{ html: string; consoleErrors: unknown[] }> {
  activeLocale = locale;
  activeFixtures = fixtures;
  const Home = await ensureHomeModuleLoaded();
  const el = await Home({ params: Promise.resolve({ locale }) });

  const consoleErrors: unknown[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args);
    origConsoleError(...args);
  };
  try {
    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: messagesForLocale(locale),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          el
        )
      )
    );
    return { html, consoleErrors };
  } finally {
    console.error = origConsoleError;
  }
}

describe('Home (/) CWV featured LCP priority and screen-only CSS containment (DOS/Rate#3940, #4065, #4274)', () => {
  it('wires 4-column desktop grid (8 featured cards), eager + fetchPriority="high" on card #0, eager on Row 1 cards #1..#3, and lazy on cards #4..#7 across vi/en/cs with 5-star ratings intact', async () => {
    const fixtures = makeHomeCwvFixtures({ productCount: 8 });

    for (const locale of LOCALES) {
      const { html, consoleErrors } = await renderHomeSsr(locale, fixtures);
      assert.equal(
        consoleErrors.length,
        0,
        `${locale}: homepage SSR must not log console.error`
      );
      assert.ok(
        html.includes(
          'grid grid-cols-1 gap-[16px] sm:grid-cols-2 lg:grid-cols-4'
        ),
        `${locale}: homepage featured product grid must use 4-column desktop grid (lg:grid-cols-4)`
      );

      const cards = extractProductCardBlocks(html);
      assert.equal(
        cards.length,
        8,
        `${locale}: expected 8 featured ProductCard articles (2 full desktop rows of 4)`
      );

      let highPriorityCount = 0;

      for (let i = 0; i < cards.length; i += 1) {
        const cardHtml = cards[i]!;
        const imgTag = extractFirstImgTag(cardHtml);
        assert.ok(
          imgTag,
          `${locale}: card #${i} must render a thumbnail <img>`
        );
        if (/\bfetchpriority="high"/i.test(imgTag)) {
          highPriorityCount += 1;
        }

        if (i === 0) {
          assert.match(
            imgTag,
            /\bloading="eager"/,
            `${locale}: featured card #0 must render loading="eager"`
          );
          assert.match(
            imgTag,
            /\bfetchpriority="high"/i,
            `${locale}: featured card #0 must render fetchPriority="high"`
          );
          // loading, fetchPriority, srcSet, and sizes must precede src so React never kicks off the JPEG before srcset/sizes.
          const loadingIdx = imgTag.search(/\bloading=/i);
          const priorityIdx = imgTag.search(/\bfetchpriority=/i);
          const srcSetIdx = imgTag.search(/\bsrcset="/i);
          const sizesIdx = imgTag.search(/\bsizes="/i);
          const srcIdx = imgTag.search(/\bsrc="/i);
          assert.ok(
            loadingIdx !== -1 &&
              priorityIdx !== -1 &&
              srcSetIdx !== -1 &&
              sizesIdx !== -1 &&
              srcIdx !== -1 &&
              loadingIdx < srcIdx &&
              priorityIdx < srcIdx &&
              srcSetIdx < srcIdx &&
              sizesIdx < srcIdx,
            `${locale}: card #0 loading, fetchPriority, srcSet, and sizes must precede src`
          );
        } else if (i < 4) {
          assert.match(
            imgTag,
            /\bloading="eager"/,
            `${locale}: featured Desktop Row 1 card #${i} must render loading="eager"`
          );
          assert.doesNotMatch(
            imgTag,
            /\bfetchpriority=/i,
            `${locale}: featured card #${i} must not set fetchPriority`
          );
        } else {
          assert.match(
            imgTag,
            /\bloading="lazy"/,
            `${locale}: featured card #${i} must keep loading="lazy"`
          );
          assert.doesNotMatch(
            imgTag,
            /\bfetchpriority=/i,
            `${locale}: featured card #${i} must not set fetchPriority`
          );
        }

        // 5-star ratings only and buyer score strictly precedes expert score inside each card.
        assert.ok(
          cardHtml.includes('class="rate-stars'),
          `${locale}: card #${i} must render 5-star ratings`
        );
        const buyerIdx = cardHtml.indexOf('rate-user-stars');
        const expertIdx = cardHtml.indexOf('rate-expert-stars');
        assert.ok(
          buyerIdx !== -1 && expertIdx !== -1 && buyerIdx < expertIdx,
          `${locale}: card #${i} must render buyer stars (rate-user-stars) before expert stars (rate-expert-stars)`
        );
      }

      assert.equal(
        highPriorityCount,
        1,
        `${locale}: homepage featured grid must emit strictly 1 fetchPriority="high" image`
      );

      // Below-the-fold containment hooks must be present in SSR HTML.
      for (const expectedClass of [
        'rate-battles',
        'rate-home-radar',
        'rate-home-merchants-section',
        'rate-merchant-card',
        'rate-home-reviews-section',
        'rate-review-card',
        'rate-home-capabilities-section',
      ]) {
        assert.ok(
          html.includes(expectedClass),
          `${locale}: SSR HTML must contain ${expectedClass}`
        );
      }

      // Zero 10-point scores, point-word phrasing, or internal jargon anywhere in SSR HTML
      // (covers off-screen content-visibility: auto subtrees .rate-battles and .rate-home-reviews-section).
      // Exclude "Điểm đối chiếu" ("price observations") so thousands-formatted telemetry counts
      // like "12.400 Điểm đối chiếu lịch sử giá" are not mistaken for decimal rating points (DOS/Rate#4588).
      const plainText = extractVisibleText(html);
      const lowerText = plainText.toLowerCase();
      assert.doesNotMatch(
        plainText,
        /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|thang 10|10-point|điểm JReviews|(?:Chênh|Hơn)[^\n]{0,24}\d[.,]\d+[ \u00a0]điểm|\d[.,]\d+[ \u00a0]điểm\b(?!\s+đối chiếu)/i,
        `${locale}: Home SSR HTML must keep 5-star-only ratings`
      );
      for (const jargon of [
        'radar',
        'audit',
        'kiểm định',
        'kèo',
        'gsmarena',
        'phonearena',
        '10 nhóm thông số',
        '10 spec groups',
        '10 skupin parametrů',
        'seeding',
      ]) {
        assert.ok(
          !lowerText.includes(jargon),
          `${locale}: Home SSR visible copy must not contain "${jargon}"`
        );
      }
    }
  });

  it('handles edge cases: single featured product and fallback of fetchPriority="high" to Row 1 cards #1..#3 when leading cards lack thumbnails', async () => {
    const singleFixtures = makeHomeCwvFixtures({ productCount: 1 });
    const { html: singleHtml, consoleErrors: singleErrors } =
      await renderHomeSsr('en', singleFixtures);
    assert.equal(singleErrors.length, 0);
    const singleCards = extractProductCardBlocks(singleHtml);
    assert.equal(singleCards.length, 1);
    const singleImg = extractFirstImgTag(singleCards[0]!);
    assert.ok(singleImg);
    assert.match(singleImg, /\bloading="eager"/);
    assert.match(singleImg, /\bfetchpriority="high"/i);

    // When all cards lack thumbnails or card #0 lacks a thumbnail, ProductCard falls back to ImagePlaceholder.
    const noThumbFirstFixtures = makeHomeCwvFixtures({
      productCount: 1,
      firstCardHasThumbnail: false,
    });
    const { html: noThumbHtml, consoleErrors: noThumbErrors } =
      await renderHomeSsr('en', noThumbFirstFixtures);
    assert.equal(noThumbErrors.length, 0);
    const noThumbCards = extractProductCardBlocks(noThumbHtml);
    assert.equal(noThumbCards.length, 1);
    assert.equal(
      extractFirstImgTag(noThumbCards[0]!),
      null,
      'imageless card #0 must render ImagePlaceholder without an <img>'
    );
    assert.ok(
      noThumbCards[0]!.includes('rate-image-placeholder'),
      'imageless card #0 must render rate-image-placeholder'
    );

    const countHighPriorityImgs = (cards: readonly string[]): number =>
      cards.filter((card) => {
        const img = extractFirstImgTag(card);
        return img !== null && /\bfetchpriority="high"/i.test(img);
      }).length;

    // Card #0 lacks a thumbnail -> fetchPriority="high" falls back to card #1, Row 1 cards #2..#3 stay eager, card #4 stays lazy.
    const fallback1Fixtures = makeHomeCwvFixtures({
      productCount: 5,
      imagelessRow1Count: 1,
    });
    const { html: fallback1Html, consoleErrors: fallback1Errors } =
      await renderHomeSsr('vi', fallback1Fixtures);
    assert.equal(fallback1Errors.length, 0);
    const fallback1Cards = extractProductCardBlocks(fallback1Html);
    assert.equal(fallback1Cards.length, 5);
    assert.equal(countHighPriorityImgs(fallback1Cards), 1);
    assert.equal(extractFirstImgTag(fallback1Cards[0]!), null);
    assert.ok(fallback1Cards[0]!.includes('rate-image-placeholder'));
    const f1Img1 = extractFirstImgTag(fallback1Cards[1]!);
    assert.ok(f1Img1);
    assert.match(f1Img1, /\bloading="eager"/);
    assert.match(f1Img1, /\bfetchpriority="high"/i);
    assert.ok(
      f1Img1.search(/\bloading=/i) < f1Img1.search(/\bsrc="/i) &&
        f1Img1.search(/\bfetchpriority="high"/i) < f1Img1.search(/\bsrc="/i),
      'fallback card #1 loading and fetchPriority must precede src'
    );
    const f1Img2 = extractFirstImgTag(fallback1Cards[2]!);
    assert.ok(f1Img2);
    assert.match(f1Img2, /\bloading="eager"/);
    assert.doesNotMatch(f1Img2, /\bfetchpriority=/i);
    const f1Img3 = extractFirstImgTag(fallback1Cards[3]!);
    assert.ok(f1Img3);
    assert.match(f1Img3, /\bloading="eager"/);
    assert.doesNotMatch(f1Img3, /\bfetchpriority=/i);
    const f1Img4 = extractFirstImgTag(fallback1Cards[4]!);
    assert.ok(f1Img4);
    assert.match(f1Img4, /\bloading="lazy"/);
    assert.doesNotMatch(f1Img4, /\bfetchpriority=/i);

    // Cards #0 and #1 lack thumbnails -> fetchPriority="high" falls back to Row 1 card #2, card #3 stays eager, card #4 stays lazy.
    const fallback2Fixtures = makeHomeCwvFixtures({
      productCount: 5,
      imagelessRow1Count: 2,
    });
    const { html: fallback2Html, consoleErrors: fallback2Errors } =
      await renderHomeSsr('en', fallback2Fixtures);
    assert.equal(fallback2Errors.length, 0);
    const fallback2Cards = extractProductCardBlocks(fallback2Html);
    assert.equal(fallback2Cards.length, 5);
    assert.equal(countHighPriorityImgs(fallback2Cards), 1);
    assert.equal(extractFirstImgTag(fallback2Cards[0]!), null);
    assert.equal(extractFirstImgTag(fallback2Cards[1]!), null);
    const f2Img2 = extractFirstImgTag(fallback2Cards[2]!);
    assert.ok(f2Img2);
    assert.match(f2Img2, /\bloading="eager"/);
    assert.match(f2Img2, /\bfetchpriority="high"/i);
    assert.ok(
      f2Img2.search(/\bloading=/i) < f2Img2.search(/\bsrc="/i) &&
        f2Img2.search(/\bfetchpriority="high"/i) < f2Img2.search(/\bsrc="/i),
      'fallback card #2 loading and fetchPriority must precede src'
    );
    const f2Img3 = extractFirstImgTag(fallback2Cards[3]!);
    assert.ok(f2Img3);
    assert.match(f2Img3, /\bloading="eager"/);
    assert.doesNotMatch(f2Img3, /\bfetchpriority=/i);
    const f2Img4 = extractFirstImgTag(fallback2Cards[4]!);
    assert.ok(f2Img4);
    assert.match(f2Img4, /\bloading="lazy"/);
    assert.doesNotMatch(f2Img4, /\bfetchpriority=/i);

    // Card #0 has a protocol-relative `//...` URL with no fallback candidates -> ProductImage renders
    // ImagePlaceholder, so fetchPriority="high" must skip card #0 and promote card #1.
    const protoRelFixtures = makeHomeCwvFixtures({
      productCount: 5,
      firstCardRawThumbnail: '//cdn.example.com/proto-rel.jpg',
    });
    const { html: protoRelHtml, consoleErrors: protoRelErrors } =
      await renderHomeSsr('en', protoRelFixtures);
    assert.equal(protoRelErrors.length, 0);
    const protoRelCards = extractProductCardBlocks(protoRelHtml);
    assert.equal(protoRelCards.length, 5);
    assert.equal(countHighPriorityImgs(protoRelCards), 1);
    assert.equal(extractFirstImgTag(protoRelCards[0]!), null);
    assert.ok(protoRelCards[0]!.includes('rate-image-placeholder'));
    const protoImg1 = extractFirstImgTag(protoRelCards[1]!);
    assert.ok(protoImg1);
    assert.match(protoImg1, /\bloading="eager"/);
    assert.match(protoImg1, /\bfetchpriority="high"/i);
    const protoImg2 = extractFirstImgTag(protoRelCards[2]!);
    assert.ok(protoImg2);
    assert.match(protoImg2, /\bloading="eager"/);
    assert.doesNotMatch(protoImg2, /\bfetchpriority=/i);
    const protoImg3 = extractFirstImgTag(protoRelCards[3]!);
    assert.ok(protoImg3);
    assert.match(protoImg3, /\bloading="eager"/);
    assert.doesNotMatch(protoImg3, /\bfetchpriority=/i);
    const protoImg4 = extractFirstImgTag(protoRelCards[4]!);
    assert.ok(protoImg4);
    assert.match(protoImg4, /\bloading="lazy"/);
    assert.doesNotMatch(protoImg4, /\bfetchpriority=/i);

    // All Row 1 cards (#0..#3) lack thumbnails -> 0 fetchPriority="high" images, card #4 stays lazy.
    const noRow1ThumbFixtures = makeHomeCwvFixtures({
      productCount: 5,
      imagelessRow1Count: 4,
    });
    const { html: noRow1Html, consoleErrors: noRow1Errors } =
      await renderHomeSsr('en', noRow1ThumbFixtures);
    assert.equal(noRow1Errors.length, 0);
    const noRow1Cards = extractProductCardBlocks(noRow1Html);
    assert.equal(noRow1Cards.length, 5);
    assert.equal(countHighPriorityImgs(noRow1Cards), 0);
    for (const idx of [0, 1, 2, 3]) {
      assert.equal(extractFirstImgTag(noRow1Cards[idx]!), null);
      assert.ok(noRow1Cards[idx]!.includes('rate-image-placeholder'));
    }
    const noRow1Img4 = extractFirstImgTag(noRow1Cards[4]!);
    assert.ok(noRow1Img4);
    assert.match(noRow1Img4, /\bloading="lazy"/);
    assert.doesNotMatch(noRow1Img4, /\bfetchpriority=/i);

    // Non-primary Row 1 external retail CDN thumbnails (cdn2.fptshop.com.vn, cdn.mediamart.vn)
    // stay loading="lazy" so React 19 never hoists third-party <link rel="preload" as="image"> (DOS/Rate#4125).
    const fptExternalThumb =
      'https://cdn2.fptshop.com.vn/unsafe/384x0/filters:quality(100)/2024_3_25_638469823750217508_macbook-air-m3-13-2024-xam-1.png';
    const mediamartExternalThumb =
      'https://cdn.mediamart.vn/images/product/laptop-apple-macbook-air-136-inch-m3-8gb-256gb_29110356.webp';
    const localDeviceThumb =
      '/img/devices/apple-macbook-air-m3-13-inch-256gb.jpg';

    const mixedExternalRow1Fixtures = makeHomeCwvFixtures({
      productCount: 5,
      thumbnailByIndex: {
        0: localDeviceThumb,
        1: fptExternalThumb,
        2: mediamartExternalThumb,
        3: localDeviceThumb,
        4: localDeviceThumb,
      },
    });
    for (const locale of LOCALES) {
      const { html: mixedHtml, consoleErrors: mixedErrors } =
        await renderHomeSsr(locale, mixedExternalRow1Fixtures);
      assert.equal(mixedErrors.length, 0);
      const mixedCards = extractProductCardBlocks(mixedHtml);
      assert.equal(mixedCards.length, 5);
      assert.equal(countHighPriorityImgs(mixedCards), 1);
      const mixedImg0 = extractFirstImgTag(mixedCards[0]!);
      assert.ok(mixedImg0);
      assert.match(mixedImg0, /\bloading="eager"/);
      assert.match(mixedImg0, /\bfetchpriority="high"/i);
      for (const extIdx of [1, 2]) {
        const extImg = extractFirstImgTag(mixedCards[extIdx]!);
        assert.ok(extImg);
        assert.match(
          extImg,
          /\bloading="lazy"/,
          `${locale}: non-primary external CDN Row 1 card #${extIdx} must render loading="lazy"`
        );
        assert.doesNotMatch(
          extImg,
          /\bfetchpriority=/i,
          `${locale}: non-primary external CDN Row 1 card #${extIdx} must omit fetchPriority`
        );
      }
      const mixedImg3 = extractFirstImgTag(mixedCards[3]!);
      assert.ok(mixedImg3);
      assert.match(mixedImg3, /\bloading="eager"/);
      assert.doesNotMatch(mixedImg3, /\bfetchpriority=/i);
      const mixedImg4 = extractFirstImgTag(mixedCards[4]!);
      assert.ok(mixedImg4);
      assert.match(mixedImg4, /\bloading="lazy"/);
    }

    // When primary LCP card #0 itself uses an external CDN URL, card #0 keeps loading="eager" + fetchPriority="high",
    // secondary external CDN card #1 stays loading="lazy", and local WebP rendition card #2 in Row 1 stays loading="eager".
    const primaryExternalFixtures = makeHomeCwvFixtures({
      productCount: 3,
      thumbnailByIndex: {
        0: fptExternalThumb,
        1: mediamartExternalThumb,
        2: localDeviceThumb,
      },
    });
    const { html: primaryExtHtml, consoleErrors: primaryExtErrors } =
      await renderHomeSsr('vi', primaryExternalFixtures);
    assert.equal(primaryExtErrors.length, 0);
    const primaryExtCards = extractProductCardBlocks(primaryExtHtml);
    assert.equal(primaryExtCards.length, 3);
    assert.equal(countHighPriorityImgs(primaryExtCards), 1);
    const pExtImg0 = extractFirstImgTag(primaryExtCards[0]!);
    assert.ok(pExtImg0);
    assert.match(pExtImg0, /\bloading="eager"/);
    assert.match(pExtImg0, /\bfetchpriority="high"/i);
    const pExtImg1 = extractFirstImgTag(primaryExtCards[1]!);
    assert.ok(pExtImg1);
    assert.match(pExtImg1, /\bloading="lazy"/);
    assert.doesNotMatch(pExtImg1, /\bfetchpriority=/i);
    const pExtImg2 = extractFirstImgTag(primaryExtCards[2]!);
    assert.ok(pExtImg2);
    assert.match(pExtImg2, /\bloading="eager"/);
    assert.doesNotMatch(pExtImg2, /\bfetchpriority=/i);
  });

  it('scopes all home.css containment strictly inside @media screen, protects y=0 E2E sections and overlays, and keeps zero em-dashes', () => {
    const pagePath = join(webSrcDir, 'app/[locale]/page.tsx');
    const cssPath = join(webSrcDir, 'app/style/home.css');
    const selfPath = fileURLToPath(import.meta.url);

    const pageSrc = readFileSync(pagePath, 'utf8');
    const cssSrc = readFileSync(cssPath, 'utf8');
    const selfSrc = readFileSync(selfPath, 'utf8');

    // Zero em-dashes, en-dashes, or HTML dash entities across all touched files.
    for (const [label, src] of [
      ['app/[locale]/page.tsx', pageSrc],
      ['app/style/home.css', cssSrc],
      ['home-cwv-containment.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    // Source wiring checks for featured ProductCard priority and external CDN preload guard (DOS/Rate#4125).
    assert.match(
      pageSrc,
      /import\s+\{\s*deviceImageSrcSet\s*\}\s+from\s+['"]@\/lib\/device-images['"]\s*;/,
      'Home must import deviceImageSrcSet from @/lib/device-images'
    );
    assert.match(
      pageSrc,
      /const\s+firstThumbCardIndex\s*=\s*featuredGridProducts\s*\.slice\(\s*0\s*,\s*4\s*\)\s*\.findIndex\(\s*\(\s*item\s*\)\s*=>\s*\{[\s\S]*?const\s+thumb\s*=\s*productImageUrl\(\s*item\s*\);[\s\S]*?!thumb\.startsWith\(\s*'\/\/'\s*\)\s*\|\|[\s\S]*?imageCandidates\(\s*item\.thumbnail,\s*item\.images\s*\)\.length\s*>\s*0/,
      'Home must pre-compute firstThumbCardIndex across Desktop Row 1 cards 0..3 with ProductImage protocol-relative parity'
    );
    assert.match(
      pageSrc,
      /featuredGridProducts\.map\(\(storedItem,\s*cardIndex\)\s*=>\s*\{/,
      'Home must track cardIndex on featuredGridProducts.map'
    );
    assert.match(
      pageSrc,
      /imageLoading=\{\s*cardIndex\s*===\s*firstThumbCardIndex\s*\|\|\s*\(\s*cardIndex\s*<\s*4\s*&&\s*deviceImageSrcSet\(\s*thumb\s*\)\s*!==\s*null\s*\)\s*\?\s*'eager'\s*:\s*undefined\s*\}/,
      'Home must restrict eager imageLoading to firstThumbCardIndex or Row 1 cards (0..3) with local pre-sized WebP renditions (DOS/Rate#4125, #4274)'
    );
    assert.match(
      pageSrc,
      /fetchPriority=\{\s*cardIndex\s*===\s*firstThumbCardIndex\s*\?\s*'high'\s*:\s*undefined\s*\}/,
      'Home must pass fetchPriority="high" for firstThumbCardIndex only'
    );

    // CompareTrayBar (position: fixed) must remain strictly outside every contained section.
    const capabilitiesIdx = pageSrc.indexOf('rate-home-capabilities-section');
    const capabilitiesCloseIdx =
      capabilitiesIdx !== -1
        ? pageSrc.indexOf('</section>', capabilitiesIdx)
        : -1;
    const directoryIdx = pageSrc.indexOf('rate-home-directory');
    const directoryCloseIdx =
      directoryIdx !== -1 ? pageSrc.indexOf('</section>', directoryIdx) : -1;
    const compareTrayIdx = pageSrc.indexOf('<CompareTrayBar />');
    assert.ok(
      capabilitiesIdx !== -1 &&
        capabilitiesCloseIdx !== -1 &&
        directoryIdx !== -1 &&
        directoryCloseIdx !== -1 &&
        compareTrayIdx !== -1 &&
        compareTrayIdx > directoryCloseIdx &&
        directoryIdx > capabilitiesCloseIdx,
      'CompareTrayBar must stay outside and after all contained sections (including .rate-home-directory)'
    );

    // Every contain / content-visibility rule in home.css must live strictly inside @media screen.
    const screenBlocks = collectMediaBlocks(
      cssSrc,
      /@media\s+screen(?:\s+and\b|\s*\{)/
    );
    assert.ok(
      screenBlocks.length > 0,
      'home.css must define an @media screen containment block'
    );
    const screenCss = screenBlocks.join('\n');

    let outsideScreenCss = cssSrc;
    for (const block of screenBlocks) {
      outsideScreenCss = outsideScreenCss.replace(block, '');
    }
    const outsideNoComments = outsideScreenCss.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(
      outsideNoComments,
      /\b(?:content-visibility|contain|contain-intrinsic-block-size)\s*:/,
      'contain and content-visibility rules must live strictly inside @media screen (never affect @media print)'
    );

    // Sections checked at scroll y=0 by E2E (home-copy.spec.ts, home.spec.ts) must use contain: layout style, never content-visibility: auto.
    assert.match(
      screenCss,
      /\.rate-home-radar[\s\S]*?\.rate-home-merchants-section[\s\S]*?\.rate-merchant-card[\s\S]*?\.rate-review-card[\s\S]*?\.rate-home-capabilities-section\s*\{[^}]*contain:\s*layout\s+style;/
    );
    assert.doesNotMatch(
      screenCss,
      /\.(?:rate-home-radar|rate-home-merchants-section|rate-merchant-card|rate-home-capabilities-section)\b[^{]*\{[^}]*content-visibility\s*:\s*auto/
    );

    // Strictly off-screen below-the-fold sections use content-visibility: auto + fallback + auto contain-intrinsic-block-size.
    assert.match(
      screenCss,
      /\.rate-battles\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-block-size:\s*380px;[^}]*contain-intrinsic-block-size:\s*auto\s+380px;/s
    );
    assert.match(
      screenCss,
      /\.rate-home-reviews-section\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-block-size:\s*480px;[^}]*contain-intrinsic-block-size:\s*auto\s+480px;/s
    );
    assert.match(
      screenCss,
      /\.rate-home-directory\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-block-size:\s*420px;[^}]*contain-intrinsic-block-size:\s*auto\s+420px;/s
    );

    // Never apply containment to above-fold hero, dropdown/autocomplete ancestors, category grid, or sticky/fixed overlays.
    assert.doesNotMatch(
      screenCss,
      /\.(?:hero-header|rate-home-categories|rate-category-grid|rate-home-more-cats|rate-product-card)\b[^{]*\{[^}]*(?:contain|content-visibility)\s*:/
    );
  });
});
