import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  getRatingCriteria,
  RATING_CRITERIA_ALL_CATEGORIES,
} from '@repo/shared-data/rules';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import {
  countSeasonalSaleCampaignDeals as countSeasonalSaleCampaignDealsRef,
  matchesSeasonalSaleFilter as matchesSeasonalSaleFilterRef,
} from '@/lib/omnibus-price-audit';
import {
  resolveRadarProductHref as resolveRadarProductHrefRef,
  type RadarSignal,
} from '@/lib/deal-radar';
import { localizedDealProductName as localizedDealProductNameRef } from '@/lib/product-display-title';
import { withDealRow } from '@/lib/hero-products';
import {
  countSeasonalSaleCampaignDeals,
  DEAL_CATEGORY_CRITERION_KEYS,
  localizedDealProductName,
  matchesSeasonalSaleFilter,
  resolveRadarProductHref,
  scoreDealRow,
} from '../deals-scoring';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(here, '..', '..', '..');

function readWebSrc(relPath: string): string {
  return readFileSync(path.join(webSrcDir, relPath), 'utf8');
}

describe('/deals CWV payload decoupling guards (DOS/Rate#3876)', () => {
  const workspaceSrc = readWebSrc('components/deals/DealFinderWorkspace.tsx');
  const scoringSrc = readWebSrc('components/deals/deals-scoring.ts');
  const exportSrc = readWebSrc('components/deals/deals-export.ts');
  const dealsUrlSrc = readWebSrc('lib/deals-url.ts');
  const dealsPageSrc = readWebSrc('app/[locale]/deals/page.tsx');

  test('zero react-icons imports in DealFinderWorkspace, deals-scoring, and deals-export', () => {
    const reactIconsRe = /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]/;
    for (const [label, src] of [
      ['DealFinderWorkspace.tsx', workspaceSrc],
      ['deals-scoring.ts', scoringSrc],
      ['deals-export.ts', exportSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        reactIconsRe,
        `${label} must not import any react-icons pack`
      );
    }

    assert.match(
      workspaceSrc,
      /import\s+\{[^}]*\bHomeSpriteIcon\b[^}]*\}\s+from\s+['"]@\/components\/home\/HomeIcon['"]/,
      'DealFinderWorkspace.tsx must import HomeSpriteIcon from @/components/home/HomeIcon'
    );
    for (const iconName of [
      'graphDownArrow',
      'exclamationTriangle',
      'arrowLeftRight',
    ] as const) {
      assert.match(
        workspaceSrc,
        new RegExp(`<HomeSpriteIcon[\\s\\S]*?name="${iconName}"`),
        `DealFinderWorkspace.tsx must render HomeSpriteIcon name="${iconName}"`
      );
    }
  });

  test('DealFinderWorkspace and deals-scoring never statically import heavy rules/domain/export modules', () => {
    const disallowedStaticModules = [
      '@/lib/rate-domain',
      '@/lib/rate-domain-core',
      '@/lib/deal-radar',
      '@/lib/leaderboard-engine',
      '@/lib/omnibus-price-audit',
      '@/lib/product-display-title',
      '@/lib/csv-safe',
      '@repo/shared-data/rules',
      './deals-export',
    ] as const;

    for (const [label, src] of [
      ['DealFinderWorkspace.tsx', workspaceSrc],
      ['deals-scoring.ts', scoringSrc],
    ] as const) {
      for (const mod of disallowedStaticModules) {
        const escaped = mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const staticImportRe = new RegExp(`\\bfrom\\s+['"]${escaped}['"]`);
        assert.doesNotMatch(
          src,
          staticImportRe,
          `${label} must not statically import ${mod}`
        );
      }
    }

    assert.doesNotMatch(
      workspaceSrc,
      /\bfrom\s+['"]@\/lib\/rate-domain-shell['"]/,
      'DealFinderWorkspace.tsx must not import @/lib/rate-domain-shell'
    );
    assert.match(
      workspaceSrc,
      /\bfrom\s+['"]@\/lib\/canonical-category-slugs['"]/,
      'DealFinderWorkspace.tsx must import from @/lib/canonical-category-slugs'
    );
    assert.match(
      workspaceSrc,
      /\bfrom\s+['"]@\/lib\/listing-price-currency['"]/,
      'DealFinderWorkspace.tsx must import from @/lib/listing-price-currency'
    );
    assert.match(
      workspaceSrc,
      /\bfrom\s+['"]@\/lib\/deal-radar-client['"]/,
      'DealFinderWorkspace.tsx must import from @/lib/deal-radar-client'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /\bimport\(\s*['"]\.\/deals-export['"]\s*\)/,
      'DealFinderWorkspace.tsx no longer imports ./deals-export after removing consumer exports (DOS/Rate#5982)'
    );

    assert.doesNotMatch(
      dealsUrlSrc,
      /\bfrom\s+['"]\.\/rate-domain-core['"]/,
      'deals-url.ts must not pull ./rate-domain-core into /deals client JS'
    );
    assert.doesNotMatch(
      dealsUrlSrc,
      /\bfrom\s+['"]\.\/rate-domain-shell['"]/,
      'deals-url.ts must not pull ./rate-domain-shell into /deals client JS'
    );
    assert.match(
      dealsUrlSrc,
      /\bfrom\s+['"]\.\/canonical-category-slugs['"]/,
      'deals-url.ts must import canonical slug helpers from ./canonical-category-slugs'
    );
    assert.match(
      dealsUrlSrc,
      /\bfrom\s+['"]\.\/category-entity-slugs['"]/,
      'deals-url.ts must import organization slug helpers from ./category-entity-slugs'
    );
    assert.match(
      dealsUrlSrc,
      /\bfrom\s+['"]\.\/place-category-slugs['"]/,
      'deals-url.ts must import place slug helpers from ./place-category-slugs'
    );
  });

  test('deals/page.tsx uses IntentLink instead of eager Link for /inspect', () => {
    assert.doesNotMatch(
      dealsPageSrc,
      /\bfrom\s+['"]@\/lib\/navigation['"]/,
      'deals/page.tsx must not import unused eager Link from @/lib/navigation'
    );
    assert.doesNotMatch(
      dealsPageSrc,
      /<Link\b/,
      'deals/page.tsx must not render eager <Link> elements'
    );
    assert.match(
      dealsPageSrc,
      /<IntentLink\s+href="\/inspect"/,
      'deals/page.tsx must render <IntentLink href="/inspect">'
    );
  });

  test('zero em-dashes or en-dashes in deals CWV files', () => {
    for (const [label, src] of [
      ['DealFinderWorkspace.tsx', workspaceSrc],
      ['deals-scoring.ts', scoringSrc],
      ['deals-export.ts', exportSrc],
      ['deals-url.ts', dealsUrlSrc],
      ['deals/page.tsx', dealsPageSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes or en-dashes`
      );
    }
  });
});

describe('deals-scoring parity with leaderboard-engine, omnibus-price-audit, deal-radar, and product-display-title', () => {
  test('DEAL_CATEGORY_CRITERION_KEYS matches RATING_CRITERIA for every canonical category', () => {
    for (const category of RATING_CRITERIA_ALL_CATEGORIES) {
      const expectedKeys = getRatingCriteria(category).map((c) => c.key);
      assert.deepEqual(
        DEAL_CATEGORY_CRITERION_KEYS[category],
        expectedKeys,
        `DEAL_CATEGORY_CRITERION_KEYS[${category}] must match getRatingCriteria('${category}')`
      );
    }
  });

  test('scoreDealRow matches scoreMasterProductForLeaderboard across retail, service, slim, and edge rows', () => {
    const samples: MasterProduct[] = [
      {
        id: 'p-phone-1',
        slug: 'iphone-16-pro-256gb',
        item_slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro 256GB',
        brand: 'Apple',
        model: 'iPhone 16 Pro',
        category_id: 'cat-phones',
        metadata: { category_slug: 'smartphones' },
        thumbnail: 'https://cdn.rate.vn/phones/iphone-16-pro.webp',
        rating_score: 4.72,
        user_rating_weighted: 4.65,
        average_rating: 4.8,
        expert_rating: 9.2,
        total_reviews: 420,
        authentic_review_count: 310,
        min_price: 26_990_000,
        max_price: 29_990_000,
        merchant_count: 8,
        criteria_scores: {
          camera: { score: 4.8, writers: 12 },
          battery: { score: 4.3, writers: 4 },
          value: { score: 4.1, writers: 7 },
        },
        expert_criteria_scores: {
          camera: 9.4,
          battery: 8.6,
          performance: 9.5,
          display: 9.2,
          value: 8.0,
        },
      } as unknown as MasterProduct,
      {
        id: 'p-earbuds-1',
        slug: 'airpods-pro-2',
        name: 'AirPods Pro 2',
        brand: 'Apple',
        metadata: { category_slug: 'earbuds' },
        user_rating_weighted: 4.55,
        expert_rating: 4.4,
        total_reviews: 95,
        authentic_review_count: 42,
        min_price: 5_490_000,
        max_price: 6_290_000,
        merchant_count: 5,
        expert_criteria_scores: {
          camera: 8.8,
          audio: 9.0,
          battery: 8.2,
          value: 8.4,
        },
      } as unknown as MasterProduct,
      {
        id: 'p-watch-1',
        slug: 'apple-watch-s10',
        name: 'Apple Watch Series 10',
        brand: 'Apple',
        metadata: { category_slug: 'smartwatches' },
        user_rating_weighted: 4.4,
        expert_rating: 8.5,
        authentic_review_count: 18,
        min_price: 9_990_000,
        max_price: 11_490_000,
        expert_criteria_scores: {
          sensors: 9.0,
          connectivity: 8.5,
          battery: 7.4,
        },
      } as unknown as MasterProduct,
      {
        id: 'p-bank-savings-1',
        slug: 'vcb-12m-online',
        name: 'Vietcombank 12M Online Savings',
        brand: 'Vietcombank',
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        rating_score: 4.2,
        authentic_review_count: 10,
        min_price: 4.7,
        max_price: 5.2,
        merchant_count: 2,
      } as unknown as MasterProduct,
      {
        id: 'p-unfiltered-only',
        slug: 'unfiltered-phone',
        name: 'Unfiltered Marketplace Listing',
        brand: 'Acme',
        metadata: { category_slug: 'smartphones' },
        average_rating: 5.0,
        total_reviews: 34,
        authentic_review_count: 0,
        min_price: 5_000_000,
        max_price: 5_500_000,
      } as unknown as MasterProduct,
    ];

    const expandedSamples = [...samples, ...samples.map((p) => withDealRow(p))];

    for (const sample of expandedSamples) {
      const actual = scoreDealRow(sample);
      const expected = scoreMasterProductForLeaderboard(sample);
      assert.deepEqual(
        actual,
        expected,
        `scoreDealRow must match scoreMasterProductForLeaderboard for ${sample.slug}`
      );
    }

    // Malformed / null inputs must also match
    for (const bad of [null, undefined, {}, []] as unknown as MasterProduct[]) {
      assert.deepEqual(
        scoreDealRow(bad),
        scoreMasterProductForLeaderboard(bad)
      );
    }
  });

  test('matchesSeasonalSaleFilter and countSeasonalSaleCampaignDeals match omnibus-price-audit', () => {
    const signals: Array<RadarSignal | null | undefined> = [
      null,
      undefined,
      {
        verdict: 'genuine_deal',
        savingsPct: 14.5,
        fakeMarkupPct: 0,
        spreadPct: 10,
        genuineDeal: {
          priceCurrent: 21_990_000,
          savingsVsMedianVnd: 3_500_000,
        } as RadarSignal['genuineDeal'],
        fakeSaleTrap: null,
        priceSpread: null,
      },
      {
        verdict: 'fake_sale_trap',
        savingsPct: 0,
        fakeMarkupPct: 18.2,
        spreadPct: 0,
        genuineDeal: null,
        fakeSaleTrap: {
          priceCurrent: 22_000_000,
          priceOriginal: 28_000_000,
        } as RadarSignal['fakeSaleTrap'],
        priceSpread: null,
      },
      {
        verdict: 'fake_sale_trap',
        savingsPct: 0,
        fakeMarkupPct: 12,
        spreadPct: 0,
        genuineDeal: null,
        fakeSaleTrap: {
          priceCurrent: 22_000_000,
          priceOriginal: 20_000_000,
        } as RadarSignal['fakeSaleTrap'],
        priceSpread: null,
      },
      {
        verdict: 'genuine_deal',
        savingsPct: 8.5,
        fakeMarkupPct: 0,
        spreadPct: 0,
        currency: 'PCT',
        genuineDeal: {
          priceCurrent: 5.2,
          savingsVsMedianVnd: 0.4,
        } as RadarSignal['genuineDeal'],
        fakeSaleTrap: null,
        priceSpread: null,
      },
    ];

    const modes = [
      'all',
      'genuine_sale_drops',
      'inflated_presale_warnings',
    ] as const;

    for (const sig of signals) {
      for (const mode of modes) {
        assert.equal(
          matchesSeasonalSaleFilter(sig, mode),
          matchesSeasonalSaleFilterRef(sig, mode)
        );
      }
    }

    const dealRows = signals.map((_, idx) => ({ slug: `slug-${idx}` }));
    const getter = (slug: string) =>
      signals[Number(slug.replace('slug-', ''))] ?? null;

    assert.deepEqual(
      countSeasonalSaleCampaignDeals(dealRows, getter),
      countSeasonalSaleCampaignDealsRef(dealRows, getter)
    );
  });

  test('resolveRadarProductHref matches deal-radar across variant, sizeless, and malformed entries', () => {
    const entries = [
      null,
      undefined,
      {
        productSlug: 'iphone-16-pro-256gb',
        itemSlug: 'iphone-16-pro',
        variantKey: '256gb',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro?v=256gb',
      },
      {
        productSlug: 'iphone-16-pro-256gb',
        itemSlug: 'iphone-16-pro',
        variantKey: null,
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-256gb',
      },
      {
        productSlug: 'galaxy-s25-ultra',
        categorySlug: 'smartphones',
        productHref: 'javascript:alert(1)',
      },
      {
        productSlug: 'macbook-air-m4',
        categorySlug: 'laptops',
        productHref: '/laptops/macbook-air-m4?v=16gb-512gb',
      },
    ];

    for (const entry of entries) {
      assert.equal(
        resolveRadarProductHref(entry),
        resolveRadarProductHrefRef(entry)
      );
    }
  });

  test('localizedDealProductName matches product-display-title across locales', () => {
    const entries = [
      {
        productName: 'iPhone 16 Pro',
        displayNames: {
          vi: 'iPhone 16 Pro (Chính hãng VN/A)',
          en: 'iPhone 16 Pro',
          cs: 'iPhone 16 Pro (CZ)',
        },
      },
      { productName: 'Galaxy S25 Ultra' },
    ];
    for (const entry of entries) {
      for (const locale of ['vi', 'en', 'cs', undefined, null] as const) {
        assert.equal(
          localizedDealProductName(entry, locale),
          localizedDealProductNameRef(entry, locale)
        );
      }
    }
    assert.equal(
      localizedDealProductName(
        { productName: '  Galaxy S25\u0000 Ultra  ' },
        'en'
      ),
      'Galaxy S25 Ultra'
    );
  });
});
