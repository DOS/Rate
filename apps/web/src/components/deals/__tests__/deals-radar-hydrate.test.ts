import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  buildRadarIndex,
  getRadarSignal,
  type CrossPlatformDealRadarItem,
  type CrossPlatformDealRadarResponse,
  type CrossPlatformPriceSpreadItem,
} from '@/lib/deal-radar-client';
import { slimDealRadarForDealsPage, withDealRow } from '@/lib/hero-products';
import {
  slimDealsProductForClient,
  slimDealsRadarForClient,
} from '../deals-client-payload';
import {
  dedupeDealsRadarAgainstProducts,
  hydrateDealsRadarFromProducts,
} from '../deals-radar-hydrate';
import { sanitizeDealRadarPayload } from '../deals-scoring';
import { shouldShowCategoryLoadingSkeleton } from '../DealFinderWorkspace';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(here, '..', '..', '..');

function makeProduct(i: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    brand: i % 2 === 0 ? 'Samsung' : 'Apple',
    model_key: `brand:product-${i}:256gb`,
    name: `Smartphone Flagship Model ${i} 256GB Official`,
    slug: `smartphone-flagship-model-${i}-256gb`,
    item_slug: `smartphone-flagship-model-${i}`,
    thumbnail: `https://cdn.example.com/media/catalog/product/model-${i}/flagship-model-${i}-256gb-titanium.webp`,
    min_price: 20_000_000 + i * 100_000,
    max_price: 24_000_000 + i * 100_000,
    merchant_count: 10,
    rating_score: 4.7,
    authentic_review_count: 85,
    expert_rating: 9.0,
    expert_score_origin: 'external_expert',
    metadata: { category_slug: 'smartphones' },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeRealisticDealsFixture() {
  const products = Array.from({ length: 100 }, (_, i) =>
    slimDealsProductForClient(withDealRow(makeProduct(i)))
  );

  // 82 unique radar slugs: 75 overlap with `products` (0..74), 7 are radar-only (200..206).
  const makeDeal = (
    i: number,
    verdict: CrossPlatformDealRadarItem['verdict']
  ): CrossPlatformDealRadarItem => ({
    id: `deal-smartphone-flagship-model-${i}-256gb-cellphones`,
    verdict,
    verdictBadgeVi: verdict === 'inflated_fake_sale' ? 'Gia ao' : 'Gia tot',
    productSlug: `smartphone-flagship-model-${i}-256gb`,
    itemSlug: `smartphone-flagship-model-${i}`,
    variantKey: null,
    productName: `Smartphone Flagship Model ${i} 256GB Official`,
    brand: i % 2 === 0 ? 'Samsung' : 'Apple',
    categorySlug: 'smartphones',
    productHref: `/smartphones/smartphone-flagship-model-${i}`,
    imageUrl: `https://cdn.example.com/media/catalog/product/model-${i}/flagship-model-${i}-256gb-titanium.webp`,
    platform: 'cellphones',
    merchantId: 'm-cellphones',
    merchantName: 'CellphoneS',
    isOfficialMall: true,
    merchantRiskScore: 5,
    offerUrl: `https://cellphones.com.vn/model-${i}.html`,
    currency: 'VND',
    priceCurrent:
      verdict === 'inflated_fake_sale'
        ? 23_500_000 + i * 100_000
        : 20_000_000 + i * 100_000,
    priceOriginal: 24_990_000 + i * 100_000,
    marketMedianPrice: 22_000_000 + i * 100_000,
    marketMinPrice: 20_000_000 + i * 100_000,
    marketMaxPrice: 24_000_000 + i * 100_000,
    savingsVsMedianVnd: 2_000_000,
    savingsVsMedianPct: 9.1,
    marketOfferCount: 10,
    claimedDiscountPct: 20,
    fakeMarkupPct: verdict === 'inflated_fake_sale' ? 25 : 0,
    jreviewsScore10: 9.0,
    explanationVi: 'Sample explanation.',
  });

  const makeSpread = (i: number): CrossPlatformPriceSpreadItem => ({
    id: `spread-smartphone-flagship-model-${i}-256gb`,
    productSlug: `smartphone-flagship-model-${i}-256gb`,
    itemSlug: `smartphone-flagship-model-${i}`,
    variantKey: null,
    productName: `Smartphone Flagship Model ${i} 256GB Official`,
    brand: i % 2 === 0 ? 'Samsung' : 'Apple',
    categorySlug: 'smartphones',
    productHref: `/smartphones/smartphone-flagship-model-${i}`,
    imageUrl: `https://cdn.example.com/media/catalog/product/model-${i}/flagship-model-${i}-256gb-titanium.webp`,
    currency: 'VND',
    platformCount: 4,
    offerCount: 10,
    minPrice: 20_000_000 + i * 100_000,
    maxPrice: 24_000_000 + i * 100_000,
    medianPrice: 22_000_000 + i * 100_000,
    spreadVnd: 4_000_000,
    spreadPct: 20,
    cheapestPlatform: 'cellphones',
    cheapestMerchantName: 'CellphoneS',
    cheapestOfferUrl: `https://cellphones.com.vn/model-${i}.html`,
    priciestPlatform: 'fptshop',
    priciestMerchantName: 'FPT Shop',
    explanationVi: 'Sample spread explanation.',
  });

  const overlappingIds = Array.from({ length: 75 }, (_, i) => i);
  const radarOnlyIds = [200, 201, 202, 203, 204, 205, 206];
  const radar: CrossPlatformDealRadarResponse = {
    generatedAt: '2026-12-31T00:00:00Z',
    categoryFilter: 'all',
    platformFilter: 'all',
    totalClustersAnalyzed: 420,
    totalOffersAnalyzed: 3850,
    totalMerchantsAnalyzed: 22,
    genuineDeals: [
      ...overlappingIds
        .slice(0, 45)
        .map((i) => makeDeal(i, 'best_market_deal')),
      ...radarOnlyIds.slice(0, 5).map((i) => makeDeal(i, 'best_market_deal')),
    ],
    fakeSaleTraps: [
      ...overlappingIds
        .slice(45, 75)
        .map((i) => makeDeal(i, 'inflated_fake_sale')),
      ...radarOnlyIds.slice(5, 7).map((i) => makeDeal(i, 'inflated_fake_sale')),
    ],
    priceSpreadLeaders: [
      ...overlappingIds.slice(0, 45).map((i) => makeSpread(i)),
      ...radarOnlyIds.slice(0, 5).map((i) => makeSpread(i)),
    ],
  };

  const slimRadar = slimDealsRadarForClient(
    slimDealRadarForDealsPage(radar, 'vi'),
    'vi'
  );
  assert.ok(slimRadar);
  return { products, slimRadar };
}

describe('/deals RSC radar deduplication & hydration (DOS/Rate#7081)', () => {
  test('losslessly round-trips 75/82 overlapping slugs and intra-radar duplicates with measurable byte savings', () => {
    const { products, slimRadar } = makeRealisticDealsFixture();
    const deduped = dedupeDealsRadarAgainstProducts(slimRadar, products);
    assert.ok(deduped);

    const beforeBytes = Buffer.byteLength(
      JSON.stringify({ products, dealRadar: slimRadar })
    );
    const afterBytes = Buffer.byteLength(
      JSON.stringify({ products, dealRadar: deduped })
    );
    const savedBytes = beforeBytes - afterBytes;
    const savedPct = (savedBytes / beforeBytes) * 100;

    console.warn(
      `[7081] /deals RSC payload (100 products + 132 radar entries, 75/82 overlapping): before=${beforeBytes}B after=${afterBytes}B saved=${savedBytes}B (${savedPct.toFixed(1)}%)`
    );

    assert.ok(
      savedBytes >= 30_000,
      `Expected >= 30 KB saved, got ${savedBytes} B`
    );
    assert.ok(
      savedPct >= 20,
      `Expected >= 20% saved, got ${savedPct.toFixed(1)}%`
    );

    const hydrated = hydrateDealsRadarFromProducts(deduped, products);
    assert.deepEqual(hydrated, slimRadar);

    // Full sanitizer and index parity
    assert.deepEqual(
      sanitizeDealRadarPayload(hydrated),
      sanitizeDealRadarPayload(slimRadar)
    );
    const idxExpected = buildRadarIndex(slimRadar);
    const idxActual = buildRadarIndex(hydrated);
    for (const slug of [
      'smartphone-flagship-model-0-256gb',
      'smartphone-flagship-model-50-256gb',
      'smartphone-flagship-model-200-256gb',
      'smartphone-flagship-model-206-256gb',
    ]) {
      assert.deepEqual(
        getRadarSignal(idxActual, slug),
        getRadarSignal(idxExpected, slug)
      );
    }
  });

  test('preserves explicit null sentinels for absent radar fields when matching product has values', () => {
    const products = [
      slimDealsProductForClient(
        withDealRow(
          makeProduct(1, {
            thumbnail: 'https://cdn.example.com/prod-1.webp',
            expert_rating: 8.8,
          })
        )
      ),
    ];
    const slimRadar = {
      totalClustersAnalyzed: 1,
      totalOffersAnalyzed: 2,
      genuineDeals: [
        {
          id: 'deal-1',
          verdict: 'best_market_deal',
          productSlug: 'smartphone-flagship-model-1-256gb',
          productName: 'Different Display Title',
          brand: 'Apple',
          categorySlug: 'smartphones',
          platform: 'shopee',
          merchantName: 'Shop A',
          priceCurrent: 19_990_000,
        },
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [
        {
          id: 'spread-1',
          productSlug: 'smartphone-flagship-model-1-256gb',
          itemSlug: 'different-item-slug',
          productName: 'Smartphone Flagship Model 1 256GB Official',
          brand: 'Apple',
          categorySlug: 'smartphones',
          imageUrl: 'https://cdn.example.com/other.webp',
          minPrice: 20_100_000,
          maxPrice: 24_100_000,
          medianPrice: 22_000_000,
          spreadVnd: 4_000_000,
          spreadPct: 19.9,
          cheapestPlatform: 'shopee',
          cheapestMerchantName: 'Shop A',
          priciestPlatform: 'tiki',
          priciestMerchantName: 'Tiki Trading',
        },
      ],
    } as unknown as CrossPlatformDealRadarResponse;

    const deduped = dedupeDealsRadarAgainstProducts(slimRadar, products);
    assert.ok(deduped);
    const d0 = deduped.genuineDeals[0] as unknown as Record<string, unknown>;
    assert.equal(d0.imageUrl, null);
    assert.equal(d0.itemSlug, null);
    assert.equal(d0.jreviewsScore10, null);
    assert.equal(d0.productName, 'Different Display Title');
    assert.equal(Object.hasOwn(d0, 'brand'), false);
    assert.equal(Object.hasOwn(d0, 'categorySlug'), false);

    const hydrated = hydrateDealsRadarFromProducts(deduped, products);
    assert.deepEqual(hydrated, slimRadar);

    // Parity check: SSR facade receives un-deduped `slimRadar` (no hydration),
    // and workspace receives `deduped` -> `hydrateDealsRadarFromProducts`, so
    // both sanitize identically even when fields are absent on radar items.
    assert.deepEqual(
      sanitizeDealRadarPayload(hydrated),
      sanitizeDealRadarPayload(slimRadar)
    );
  });

  test('handles null, undefined, and hostile prototype keys safely', () => {
    assert.equal(dedupeDealsRadarAgainstProducts(null, []), null);
    assert.equal(dedupeDealsRadarAgainstProducts(undefined, []), null);
    assert.equal(hydrateDealsRadarFromProducts(null, []), null);
    assert.equal(hydrateDealsRadarFromProducts(undefined, []), null);

    const hostileProduct = JSON.parse(
      '{"slug":"__proto__","name":"evil","brand":"evil"}'
    ) as MasterProduct;
    const hostileRadar = JSON.parse(
      '{"totalClustersAnalyzed":1,"totalOffersAnalyzed":1,"genuineDeals":[{"id":"x","productSlug":"__proto__","productName":"evil","brand":"evil","categorySlug":"smartphones","priceCurrent":100000}],"fakeSaleTraps":[],"priceSpreadLeaders":[]}'
    ) as CrossPlatformDealRadarResponse;

    const deduped = dedupeDealsRadarAgainstProducts(hostileRadar, [
      hostileProduct,
    ]);
    assert.ok(deduped);
    assert.deepEqual(
      hydrateDealsRadarFromProducts(deduped, [hostileProduct]),
      hostileRadar
    );
  });

  test('DealFinderWorkspace splits rows and radar fetches with independent effects and no Promise.all barrier', () => {
    const workspaceSrc = readFileSync(
      path.join(webSrcDir, 'components/deals/DealFinderWorkspace.tsx'),
      'utf8'
    );
    const facadeSrc = readFileSync(
      path.join(webSrcDir, 'components/deals/DealFinderSsrFacade.tsx'),
      'utf8'
    );
    const pageSrc = readFileSync(
      path.join(webSrcDir, 'app/[locale]/deals/page.tsx'),
      'utf8'
    );
    const hydrateSrc = readFileSync(
      path.join(webSrcDir, 'components/deals/deals-radar-hydrate.ts'),
      'utf8'
    );

    assert.doesNotMatch(
      workspaceSrc,
      /Promise\.all\(\[\s*fetchRows\s*,\s*fetchRadar\s*\]\)/,
      'DealFinderWorkspace must not block category rows on radar via Promise.all'
    );

    const rowsEffectMatch = workspaceSrc.match(
      /fetch\(`\/api\/deals-rows\?category=[\s\S]*?\n\s*\}, \[([\s\S]*?)\]\);/
    );
    assert.ok(rowsEffectMatch, 'Rows fetch useEffect must exist');
    assert.doesNotMatch(rowsEffectMatch[1]!, /cachedCategoryRadar/);
    assert.doesNotMatch(rowsEffectMatch[1]!, /activeTransientRadar/);
    assert.match(rowsEffectMatch[0]!, /setCategoryFetchPendingKey/);

    const radarEffectMatch = workspaceSrc.match(
      /fetchDealRadarForCategory\([\s\S]*?\n\s*\}, \[([\s\S]*?)\]\);/
    );
    assert.ok(radarEffectMatch, 'Radar fetch useEffect must exist');
    assert.doesNotMatch(radarEffectMatch[1]!, /cachedCategoryRows/);
    assert.match(radarEffectMatch[0]!, /setCategoryRadarPendingKey/);
    assert.match(workspaceSrc, /shouldShowCategoryLoadingSkeleton\(/);

    // Behavioral checks: unfiltered rows render immediately once settled,
    // while campaign-filtered views keep loading skeleton until radar settles.
    assert.equal(
      shouldShowCategoryLoadingSkeleton({
        isRowsPending: true,
        isRadarPending: false,
        isRowsFailed: false,
        campaignFilter: 'all',
      }),
      true
    );
    assert.equal(
      shouldShowCategoryLoadingSkeleton({
        isRowsPending: false,
        isRadarPending: true,
        isRowsFailed: false,
        campaignFilter: 'all',
      }),
      false
    );
    assert.equal(
      shouldShowCategoryLoadingSkeleton({
        isRowsPending: false,
        isRadarPending: true,
        isRowsFailed: false,
        campaignFilter: 'genuine_sale_drops',
      }),
      true
    );
    assert.equal(
      shouldShowCategoryLoadingSkeleton({
        isRowsPending: false,
        isRadarPending: true,
        isRowsFailed: false,
        campaignFilter: 'inflated_presale_warnings',
      }),
      true
    );
    assert.equal(
      shouldShowCategoryLoadingSkeleton({
        isRowsPending: false,
        isRadarPending: true,
        isRowsFailed: true,
        campaignFilter: 'genuine_sale_drops',
      }),
      false
    );
    assert.equal(
      shouldShowCategoryLoadingSkeleton({
        isRowsPending: false,
        isRadarPending: false,
        isRowsFailed: false,
        campaignFilter: 'genuine_sale_drops',
      }),
      false
    );

    assert.match(workspaceSrc, /hydrateDealsRadarFromProducts\(/);
    assert.doesNotMatch(
      facadeSrc,
      /hydrateDealsRadarFromProducts\(/,
      'DealFinderSsrFacade receives un-deduped slimDealRadar and must not hydrate absent fields from products'
    );
    assert.match(pageSrc, /dedupeDealsRadarAgainstProducts\(/);
    assert.match(pageSrc, /getCachedLiveCouponsWithStatus\(/);
    assert.match(pageSrc, /lastGoodDealsCoupons/);
    assert.doesNotMatch(
      pageSrc,
      /throw new RateDataUnavailableError\('deals live coupons'/,
      'Optional below-the-fold coupons outage must never throw HTTP 500 on /deals'
    );

    for (const [label, src] of [
      ['deals-radar-hydrate.ts', hydrateSrc],
      ['DealFinderWorkspace.tsx', workspaceSrc],
      ['DealFinderSsrFacade.tsx', facadeSrc],
      ['deals/page.tsx', pageSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes or en-dashes`
      );
    }
  });
});
