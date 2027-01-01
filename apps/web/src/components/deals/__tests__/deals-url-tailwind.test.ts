import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { CrossPlatformDealRadarResponse } from '../../../lib/deal-radar';
import {
  DEALS_BUDGET_STEP_VND,
  DEALS_MAX_BUDGET_VND,
  DEALS_MIN_BUDGET_VND,
  DEALS_PAGE_SIZE,
  DEFAULT_DEALS_MAX_BUDGET_VND,
  DEFAULT_DEALS_URL_STATE,
  MAX_DEALS_SEARCH_QUERY_LENGTH,
  MAX_DEALS_URL_PAGE,
  buildDealsUrlHref,
  formatDealsUrlSearch,
  hasDealsUrlParams,
  isDefaultDealsUrlState,
  mergeDealsSearchParams,
  normalizeDealsUrlState,
  parseDealsUrlParams,
  sanitizeDealsBudget,
  syncDealsHistory,
} from '../../../lib/deals-url';
import { withDealRow } from '../../../lib/hero-products';
import { slimDealsProductForClient } from '../deals-client-payload';
import DealFinderWorkspace, {
  mergeDealRadarPayloads,
  mergeUniqueDealProducts,
  resolveCategoryFetchState,
  resolveCategoryRadarFailedKey,
  resolveDealsResetState,
  shouldShowCategoryRadarUnavailable,
} from '../DealFinderWorkspace';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, '../../..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

const LEGACY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'btn-* / btn',
    /(?:^|[\s"'`])btn(?:-(?:sm|primary|secondary|outline-\w+|warning|dark))?(?=[\s"'`]|$)/,
  ],
  [
    'form-control / form-select / form-range',
    /\bform-(?:control|select|range)\b/,
  ],
  [
    'container / row / col-* / g-*',
    /(?:^|[\s"'`])(?:container(?:-fluid)?|col-(?:\d+|sm-|md-|lg-|xl-)\w*|row|g-[0-5])(?=[\s"'`]|$)/,
  ],
  [
    'd-flex / d-grid / d-block / d-none',
    /\bd-(?:inline-)?(?:flex|grid|block|none)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-*',
    /\b(?:flex-column|flex-shrink-0|justify-content-\w+|align-items-\w+)\b/,
  ],
  [
    'bg-light / bg-white / bg-*-subtle',
    /\bbg-(?:light|white|(?:primary|success|warning|danger)-subtle)\b/,
  ],
  [
    'legacy text-* utilities',
    /\btext-(?:dark|muted|white(?:-50)?|secondary|danger|success|wrap|truncate|decoration-none)\b/,
  ],
  [
    'mw-100 / h-100 / rounded-3 / fw-* / fs-* / small / h3',
    /\b(?:mw-100|h-100|rounded-3|fw-(?:bold|semibold|normal)|fs-[1-6])\b/,
  ],
  [
    'legacy spacing / border utilities',
    /(?:^|[\s"'`])(?:me-\d+|py-4|p-[1-5]|p-md-\d+|pt-2|mb-[0-4]|mt-[1-4]|my-2|border-top|border-bottom|border-(?:danger|success)-subtle|h3|small)(?=[\s"'`]|$)/,
  ],
  ['hardcoded hex color', /#[0-9a-f]{3,8}/i],
  ['em/en-dash', /[\u2013\u2014]|&[mn]dash;/i],
];

function makeDealProduct(
  overrides: Partial<MasterProduct> & {
    id: string;
    slug: string;
    name: string;
    brand: string;
    min_price: number;
    max_price: number;
  }
): MasterProduct {
  return {
    model: overrides.name,
    model_key: overrides.slug,
    category_id: 'cat-1',
    specifications: { category_slug: 'smartphones' },
    status: 'published',
    average_rating: 4.6,
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    expert_rating: 8.6,
    jreviews_score: 8.6,
    total_reviews: 25,
    merchant_count: 5,
    thumbnail_url: 'https://rate.vn/img/devices/iphone-16-pro-max-256gb.jpg',
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
    ...overrides,
  } as MasterProduct;
}

function testUrlParserAndSerializer() {
  // 1. Valid parsing across string, URLSearchParams, and Next.js searchParams Record.
  assert.deepEqual(
    parseDealsUrlParams(
      '?cat=SMARTPHONES&persona=GAMING&saleMode=genuine_sale_drops&sort=price_asc&budget=20000000&q=%20iPhone%00%20%2016%20&page=3'
    ),
    {
      cat: 'smartphones',
      persona: 'gaming',
      saleMode: 'genuine_sale_drops',
      sort: 'price_asc',
      budget: 20_000_000,
      q: 'iPhone 16',
      page: 3,
    }
  );

  assert.deepEqual(
    parseDealsUrlParams({
      cat: ['laptops', 'smartphones'],
      persona: 'endurance',
      saleMode: 'inflated_presale_warnings',
      sort: 'spread_desc',
      budget: ['22500000', '10000000'],
      q: '  MacBook   Pro ',
      page: '2',
    }),
    {
      cat: 'laptops',
      persona: 'endurance',
      saleMode: 'inflated_presale_warnings',
      sort: 'spread_desc',
      budget: 22_500_000,
      q: 'MacBook Pro',
      page: 2,
    }
  );

  // 1b. Budget bounds, clamping, snapping, malformed inputs, and default omission.
  assert.equal(DEALS_MIN_BUDGET_VND, 5_000_000);
  assert.equal(DEALS_MAX_BUDGET_VND, 65_000_000);
  assert.equal(DEALS_BUDGET_STEP_VND, 2_500_000);
  assert.equal(DEFAULT_DEALS_MAX_BUDGET_VND, 65_000_000);

  // Valid exact slider steps
  assert.equal(sanitizeDealsBudget(5_000_000), 5_000_000);
  assert.equal(sanitizeDealsBudget('20000000'), 20_000_000);
  assert.equal(sanitizeDealsBudget('  25000000\u0007 '), 25_000_000);
  assert.equal(sanitizeDealsBudget(65_000_000), 65_000_000);

  // Clamping below min and above max
  assert.equal(parseDealsUrlParams('?budget=1000000').budget, 5_000_000);
  assert.equal(parseDealsUrlParams('?budget=4999999').budget, 5_000_000);
  assert.equal(parseDealsUrlParams('?budget=80000000').budget, 65_000_000);
  assert.equal(parseDealsUrlParams('?budget=999999999999').budget, 65_000_000);

  // Snapping to nearest 2_500_000 step
  assert.equal(parseDealsUrlParams('?budget=6000000').budget, 5_000_000);
  assert.equal(parseDealsUrlParams('?budget=18000000').budget, 17_500_000);
  assert.equal(parseDealsUrlParams('?budget=19000000').budget, 20_000_000);
  assert.equal(parseDealsUrlParams('?budget=16250000').budget, 17_500_000);
  assert.equal(parseDealsUrlParams('?budget=63000000').budget, 62_500_000);
  assert.equal(parseDealsUrlParams('?budget=64000000').budget, 65_000_000);

  // Malformed, non-positive, non-integer, or non-finite inputs fall back to default ceiling
  for (const badBudget of [
    '',
    '   ',
    '0',
    '-0',
    '-5000000',
    '+20000000',
    '20000000.5',
    '2e7',
    '0x1312d00',
    '20_000_000',
    '20,000,000',
    '20000000vnd',
    'NaN',
    'Infinity',
    '-Infinity',
    'abc',
    '999999999999999999999999999',
  ]) {
    assert.equal(
      parseDealsUrlParams(`?budget=${encodeURIComponent(badBudget)}`).budget,
      DEFAULT_DEALS_MAX_BUDGET_VND,
      `malformed ?budget=${badBudget} must fall back to default ceiling`
    );
  }
  for (const badNumericBudget of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -0,
    -20_000_000,
    20_000_000.5,
  ]) {
    const res = sanitizeDealsBudget(badNumericBudget);
    assert.equal(res, DEFAULT_DEALS_MAX_BUDGET_VND);
    assert.equal(Object.is(res, -0), false);
  }

  // Duplicate ?budget= query params take first value across string and URLSearchParams
  assert.equal(
    parseDealsUrlParams('?budget=20000000&budget=10000000').budget,
    20_000_000
  );
  assert.equal(
    parseDealsUrlParams(new URLSearchParams('budget=20000000&budget=10000000'))
      .budget,
    20_000_000
  );
  assert.equal(
    parseDealsUrlParams('?budget=invalid&budget=20000000').budget,
    DEFAULT_DEALS_MAX_BUDGET_VND
  );
  assert.equal(
    parseDealsUrlParams(new URLSearchParams('budget=invalid&budget=20000000'))
      .budget,
    DEFAULT_DEALS_MAX_BUDGET_VND
  );

  // formatDealsUrlSearch omits default ceiling and formats non-default budgets cleanly
  assert.equal(formatDealsUrlSearch(DEFAULT_DEALS_URL_STATE), '');
  assert.equal(formatDealsUrlSearch({ budget: 65_000_000 }), '');
  assert.equal(formatDealsUrlSearch({ budget: 80_000_000 }), '');
  assert.equal(formatDealsUrlSearch({ budget: 64_000_000 }), '');
  assert.equal(
    formatDealsUrlSearch({ cat: 'laptops', budget: 20_000_000 }),
    '?cat=laptops&budget=20000000'
  );
  assert.equal(
    formatDealsUrlSearch({ budget: 18_000_000 }),
    '?budget=17500000'
  );
  assert.equal(formatDealsUrlSearch({ budget: 1_000_000 }), '?budget=5000000');

  // Round-trip URL serialization and parsing
  const roundTripInput = {
    cat: 'laptops' as const,
    persona: 'gaming' as const,
    saleMode: 'genuine_sale_drops' as const,
    sort: 'price_asc' as const,
    budget: 22_500_000,
    q: 'ASUS ROG',
    page: 2,
  };
  const roundTripSearch = formatDealsUrlSearch(roundTripInput);
  assert.equal(
    roundTripSearch,
    '?cat=laptops&persona=gaming&saleMode=genuine_sale_drops&sort=price_asc&budget=22500000&q=ASUS+ROG&page=2'
  );
  assert.deepEqual(
    parseDealsUrlParams(roundTripSearch),
    normalizeDealsUrlState(roundTripInput)
  );
  assert.equal(
    isDefaultDealsUrlState({ ...DEFAULT_DEALS_URL_STATE, budget: 20_000_000 }),
    false
  );
  assert.equal(hasDealsUrlParams('?budget=20000000'), true);

  // 2. XSS / control chars / prototype-pollution / non-retail categories / invalid bounds fall back cleanly.
  assert.deepEqual(
    parseDealsUrlParams(
      '?cat=__proto__&persona=constructor&saleMode=evil&sort=0x10&q=\u0000\u0007&page=-5'
    ),
    DEFAULT_DEALS_URL_STATE
  );
  assert.deepEqual(
    parseDealsUrlParams('?cat=restaurants&page=1.5&sort=unknown'),
    DEFAULT_DEALS_URL_STATE
  );
  assert.deepEqual(
    parseDealsUrlParams('?cat=banks&page=0x2'),
    DEFAULT_DEALS_URL_STATE
  );
  assert.equal(
    parseDealsUrlParams(`?q=${'a'.repeat(250)}`).q.length,
    MAX_DEALS_SEARCH_QUERY_LENGTH
  );
  assert.equal(
    parseDealsUrlParams(`?page=${MAX_DEALS_URL_PAGE + 50}`).page,
    MAX_DEALS_URL_PAGE
  );
  assert.equal(
    parseDealsUrlParams('?cat=monitors', { validCategories: ['smartphones'] })
      .cat,
    'all'
  );

  // 3. Canonical clean /deals href when defaults apply, preserving unrelated params and hash.
  assert.equal(buildDealsUrlHref(DEFAULT_DEALS_URL_STATE), '/deals');
  assert.equal(
    buildDealsUrlHref({
      cat: 'all',
      persona: 'value_hunter',
      saleMode: 'all',
      sort: 'best_value',
      q: '   ',
      page: 1,
    }),
    '/deals'
  );
  assert.equal(
    buildDealsUrlHref(
      {
        cat: 'smartphones',
        persona: 'default',
        saleMode: 'genuine_sale_drops',
        sort: 'price_asc',
        q: '  Apple   Pro ',
        page: 2,
      },
      {
        currentSearch: '?utm_source=fb&cat=laptops&page=9',
        hash: '#rate-ranked-deals',
      }
    ),
    '/deals?utm_source=fb&cat=smartphones&persona=default&saleMode=genuine_sale_drops&sort=price_asc&q=Apple+Pro&page=2#rate-ranked-deals'
  );

  const mergedDefault = mergeDealsSearchParams(
    '?utm_campaign=tet&cat=smartphones&q=old&page=4',
    DEFAULT_DEALS_URL_STATE
  );
  assert.equal(mergedDefault.toString(), 'utm_campaign=tet');
  assert.equal(isDefaultDealsUrlState(DEFAULT_DEALS_URL_STATE), true);
  assert.equal(hasDealsUrlParams('?utm_source=newsletter'), false);
  assert.equal(hasDealsUrlParams('?saleMode=genuine_sale_drops'), true);

  // 4. Two-way history.replaceState sync: no-op on clean default URL, updates on non-default, cleans on reset.
  const replaceCalls: Array<{
    state: unknown;
    url: string | URL | null | undefined;
  }> = [];
  const mockHistory = {
    state: { scrollY: 120 },
    replaceState(state: unknown, _unused: string, url?: string | URL | null) {
      replaceCalls.push({ state, url });
    },
  };

  assert.equal(
    syncDealsHistory(
      { pathname: '/deals', search: '?utm_source=test', hash: '' },
      mockHistory,
      DEFAULT_DEALS_URL_STATE
    ),
    false
  );
  assert.equal(replaceCalls.length, 0);

  assert.equal(
    syncDealsHistory(
      { pathname: '/deals', search: '?utm_source=test', hash: '#list' },
      mockHistory,
      { ...DEFAULT_DEALS_URL_STATE, cat: 'smartphones', page: 2 }
    ),
    true
  );
  assert.deepEqual(replaceCalls[0], {
    state: { scrollY: 120 },
    url: '/deals?utm_source=test&cat=smartphones&page=2#list',
  });

  // Cleaning redundant defaults back to /deals
  assert.equal(
    syncDealsHistory(
      {
        pathname: '/deals',
        search: '?cat=all&budget=65000000&page=1&sort=best_value',
        hash: '',
      },
      mockHistory,
      DEFAULT_DEALS_URL_STATE
    ),
    true
  );
  assert.equal(replaceCalls[1]?.url, '/deals');

  // Updating budget writes ?budget=...; snapping canonicalizes; resetting removes ?budget=...
  assert.equal(
    syncDealsHistory(
      { pathname: '/deals', search: '?cat=laptops', hash: '' },
      mockHistory,
      { ...DEFAULT_DEALS_URL_STATE, cat: 'laptops', budget: 20_000_000 }
    ),
    true
  );
  assert.equal(replaceCalls[2]?.url, '/deals?cat=laptops&budget=20000000');

  assert.equal(
    syncDealsHistory(
      { pathname: '/deals', search: '?budget=18000000', hash: '' },
      mockHistory,
      { ...DEFAULT_DEALS_URL_STATE, budget: 18_000_000 }
    ),
    true
  );
  assert.equal(replaceCalls[3]?.url, '/deals?budget=17500000');

  assert.equal(
    syncDealsHistory(
      {
        pathname: '/deals',
        search: '?budget=20000000&budget=10000000',
        hash: '',
      },
      mockHistory,
      { ...DEFAULT_DEALS_URL_STATE, budget: 20_000_000 }
    ),
    true
  );
  assert.equal(replaceCalls[4]?.url, '/deals?budget=20000000');

  // Workspace reset behavior: campaign-only reset preserves budget; full reset clears budget & removes param.
  const activeFilteredState = {
    cat: 'laptops' as const,
    persona: 'gaming' as const,
    saleMode: 'genuine_sale_drops' as const,
    sort: 'price_asc' as const,
    budget: 20_000_000,
    q: 'asus',
    page: 2,
  };
  const campaignOnlyReset = resolveDealsResetState(activeFilteredState, true);
  assert.deepEqual(campaignOnlyReset, {
    ...activeFilteredState,
    saleMode: 'all',
    page: 1,
  });

  // Hostile / malformed inputs to resolveDealsResetState fail closed cleanly
  const revokedReset = Proxy.revocable({}, {});
  revokedReset.revoke();
  const throwingResetState: Record<string, unknown> = {
    saleMode: 'genuine_sale_drops',
  };
  Object.defineProperty(throwingResetState, 'budget', {
    enumerable: true,
    get() {
      throw new Error('budget getter boom');
    },
  });
  assert.deepEqual(resolveDealsResetState(null, true), DEFAULT_DEALS_URL_STATE);
  assert.deepEqual(
    resolveDealsResetState(undefined, true),
    DEFAULT_DEALS_URL_STATE
  );
  assert.deepEqual(
    resolveDealsResetState(
      revokedReset.proxy as Partial<typeof activeFilteredState>,
      true
    ),
    DEFAULT_DEALS_URL_STATE
  );
  assert.deepEqual(
    resolveDealsResetState(
      new Date() as unknown as Partial<typeof activeFilteredState>,
      true
    ),
    DEFAULT_DEALS_URL_STATE
  );
  assert.deepEqual(
    resolveDealsResetState(
      throwingResetState as Partial<typeof activeFilteredState>,
      false
    ),
    DEFAULT_DEALS_URL_STATE
  );
  // Non-boolean truthy hasBaseDeals fails closed to full reset
  assert.deepEqual(
    resolveDealsResetState(activeFilteredState, 'false' as unknown as boolean),
    {
      ...DEFAULT_DEALS_URL_STATE,
      persona: 'gaming',
    }
  );
  assert.deepEqual(
    resolveDealsResetState(activeFilteredState, {} as unknown as boolean),
    {
      ...DEFAULT_DEALS_URL_STATE,
      persona: 'gaming',
    }
  );

  const fullBudgetReset = resolveDealsResetState(activeFilteredState, false);
  assert.deepEqual(fullBudgetReset, {
    ...DEFAULT_DEALS_URL_STATE,
    persona: 'gaming',
  });
  assert.equal(
    syncDealsHistory(
      {
        pathname: '/deals',
        search: '?cat=laptops&budget=20000000&q=asus',
        hash: '',
      },
      mockHistory,
      resolveDealsResetState(
        {
          ...DEFAULT_DEALS_URL_STATE,
          cat: 'laptops',
          budget: 20_000_000,
          q: 'asus',
        },
        false
      )
    ),
    true
  );
  assert.equal(replaceCalls[5]?.url, '/deals');
}

function testSsrAcrossLocalesAndUrlInit() {
  const products: MasterProduct[] = Array.from({ length: 15 }, (_, idx) =>
    makeDealProduct({
      id: `p-${idx + 1}`,
      slug: idx === 0 ? 'iphone-16-pro-max-256gb' : `deal-device-${idx + 1}`,
      name:
        idx === 0
          ? 'iPhone 16 Pro Max 256GB'
          : idx === 1
            ? 'ASUS ROG Laptop 16GB'
            : `Alpha Phone ${idx + 1}`,
      brand: idx === 1 ? 'ASUS' : 'Apple',
      specifications: {
        category_slug: idx === 1 ? 'laptops' : 'smartphones',
      },
      min_price: 15_000_000 + idx * 1_000_000,
      max_price: 17_000_000 + idx * 1_000_000,
      rating_score: 4.8 - idx * 0.05,
      expert_rating: 9.0,
    })
  );

  const radarPayload: CrossPlatformDealRadarResponse = {
    generatedAt: '2026-12-02T00:00:00Z',
    categoryFilter: 'all',
    totalOffersAnalyzed: 42,
    totalClustersAnalyzed: 8,
    totalMerchantsAnalyzed: 5,
    genuineDeals: [
      {
        id: 'g-1',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'Thap nhat 22 san',
        productSlug: 'iphone-16-pro-max-256gb',
        productName: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max-256gb',
        imageUrl: null,
        platform: 'shopee',
        merchantId: 'm-1',
        merchantName: 'Apple Flagship Store',
        isOfficialMall: true,
        merchantRiskScore: 10,
        priceCurrent: 15_000_000,
        priceOriginal: 17_500_000,
        marketMedianPrice: 17_000_000,
        marketMinPrice: 15_000_000,
        marketMaxPrice: 18_500_000,
        savingsVsMedianVnd: 2_000_000,
        savingsVsMedianPct: 11.8,
        marketOfferCount: 4,
        claimedDiscountPct: 14.3,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.0,
        offerUrl: 'https://shopee.vn/item',
        explanationVi: 'Gia tot hon trung vi',
      },
    ],
    fakeSaleTraps: [
      {
        id: 't-1',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Gia niem yet cao hon trung vi',
        productSlug: 'deal-device-3',
        productName: 'Alpha Phone 3',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/deal-device-3',
        imageUrl: null,
        platform: 'lazada',
        merchantId: 'm-2',
        merchantName: 'Promo Shop',
        isOfficialMall: false,
        merchantRiskScore: 40,
        priceCurrent: 17_000_000,
        priceOriginal: 25_000_000,
        marketMedianPrice: 17_000_000,
        marketMinPrice: 16_500_000,
        marketMaxPrice: 18_000_000,
        savingsVsMedianVnd: 0,
        savingsVsMedianPct: 0,
        marketOfferCount: 4,
        claimedDiscountPct: 32,
        fakeMarkupPct: 47.1,
        jreviewsScore10: 8.2,
        offerUrl: 'https://lazada.vn/item',
        explanationVi: 'Gia goc nang khong',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 's-1',
        productSlug: 'iphone-16-pro-max-256gb',
        productName: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max-256gb',
        imageUrl: null,
        platformCount: 3,
        cheapestPlatform: 'shopee',
        cheapestMerchantName: 'Apple Flagship Store',
        cheapestOfferUrl: 'https://shopee.vn/item',
        priciestPlatform: 'tiki',
        priciestMerchantName: 'Other Store',
        minPrice: 15_000_000,
        maxPrice: 18_500_000,
        medianPrice: 17_000_000,
        spreadVnd: 3_500_000,
        spreadPct: 23.3,
        offerCount: 4,
        explanationVi: 'Chenh lech gia lon',
      },
    ],
  };

  for (const locale of ['vi', 'en'] as const) {
    const messages = pickClientMessages(localeCatalogs[locale], 'deals');

    // Default SSR: first 12 cards visible, clean markup, 5-star UI rule, zero Bootstrap.
    const defaultHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(DealFinderWorkspace, {
          products,
          dealRadar: radarPayload,
        })
      )
    );
    assert.ok(defaultHtml.includes('id="rate-ranked-deals"'));
    assert.equal(
      defaultHtml.match(/data-testid="deals-copy-md-btn"/g)?.length ?? 0,
      0,
      `${locale}: consumer copy-md button removed (DOS/Rate#5982)`
    );
    assert.ok(
      defaultHtml.includes('data-slot="input"'),
      `${locale}: uses shadcn/ui Input`
    );
    assert.ok(
      defaultHtml.includes('data-slot="link"'),
      `${locale}: styled links include data-slot="link"`
    );
    assert.ok(
      defaultHtml.includes('data-testid="deals-toolbar-card"'),
      `${locale}: compact toolbar renders cleanly on default /deals load`
    );
    assert.ok(
      defaultHtml.includes('data-testid="deals-filter-sheet-trigger"'),
      `${locale}: secondary filters open via filter drawer trigger`
    );
    assert.equal(
      defaultHtml.includes('data-testid="deals-active-filters"'),
      false,
      `${locale}: active filter chip row is hidden when defaults are active`
    );
    assert.equal(
      defaultHtml.includes('data-testid="deals-category-group"'),
      false,
      `${locale}: category chips are collapsed inside closed filter drawer by default`
    );
    assert.ok(
      !defaultHtml.includes('[scrollbar-width:thin]'),
      `${locale}: category chips must not render native horizontal scrollbar`
    );
    assert.equal(
      defaultHtml.includes('data-testid="deals-export-menu"'),
      false,
      `${locale}: consumer export menu removed (DOS/Rate#5982)`
    );
    assert.ok(
      defaultHtml.includes('data-store-brand="shopee"'),
      `${locale}: Deal Radar renders visual store brand badges`
    );
    assert.ok(
      defaultHtml.includes('data-store-brand="lazada"'),
      `${locale}: Deal Radar trap list renders visual store brand badges`
    );
    // DOS/Rate#6985: fake-markup trap cards display sanitized marketMedianPrice inline.
    const expectedTrapMedian =
      locale === 'vi' ? 'Trung vị: 17.000.000 ₫' : 'Median: 17,000,000 ₫';
    assert.ok(
      defaultHtml.includes(expectedTrapMedian),
      `${locale}: Deal Radar trap card must display its market median base inline`
    );

    const trapFilterHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(DealFinderWorkspace, {
          products,
          dealRadar: radarPayload,
          initialUrlState: {
            saleMode: 'inflated_presale_warnings',
          },
        })
      )
    );
    const trapCalloutMatch = trapFilterHtml.match(
      /data-testid="deals-card-trap-callout"[^>]*>([\s\S]*?)<\/div>/
    );
    assert.ok(
      trapCalloutMatch && trapCalloutMatch[1]?.includes(expectedTrapMedian),
      `${locale}: ranked trap callout must display its market median base inline`
    );
    assert.ok(
      defaultHtml.includes(
        'rate-tabular mt-[4px] flex flex-wrap items-center gap-[8px] font-bold text-ink-danger'
      ),
      `${locale}: deal card price row hosts price and savings badge inline`
    );
    assert.doesNotMatch(
      defaultHtml,
      /\b(?:row|col-lg-\d+|col-md-\d+|d-flex|form-control|form-range|bg-white|bg-light|text-dark|text-truncate|rounded-3)\b/,
      `${locale}: rendered HTML must not contain legacy Bootstrap classes`
    );
    assert.doesNotMatch(
      defaultHtml,
      /\/10(?:\.0)?\b|\bout of 10\b/i,
      `${locale}: rendered HTML must preserve 5-star UI rule (no /10 scores)`
    );
    assert.doesNotMatch(
      defaultHtml,
      /[\u2013\u2014]/,
      `${locale}: rendered HTML must contain zero em/en-dashes`
    );

    // Filtered SSR via initialUrlState (cat + saleMode + q + page=2).
    const filteredHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(DealFinderWorkspace, {
          products,
          dealRadar: radarPayload,
          initialUrlState: {
            cat: 'laptops',
            saleMode: 'all',
            q: 'MacBook',
            page: 1,
          },
        })
      )
    );
    assert.doesNotMatch(
      filteredHtml,
      /iPhone 16 Pro Max 256GB/,
      `${locale}: SSR initialUrlState cat=laptops excludes smartphones`
    );

    // Page 2 SSR shows all 15 (> DEALS_PAGE_SIZE=12) items without clicking Show more.
    const pagedHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(DealFinderWorkspace, {
          products,
          dealRadar: radarPayload,
          initialUrlState: {
            page: 2,
          },
        })
      )
    );
    assert.ok(DEALS_PAGE_SIZE === 12);
    assert.ok(
      pagedHtml.includes('Alpha Phone 15'),
      `${locale}: SSR page=2 renders items past the first 12`
    );

    // Budget SSR via initialUrlState filters products above ceiling and surfaces active budget chip.
    const budgetHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(DealFinderWorkspace, {
          products,
          dealRadar: radarPayload,
          initialUrlState: {
            budget: 20_000_000,
          },
        })
      )
    );
    assert.ok(
      budgetHtml.includes('data-testid="deals-active-filters"') &&
        budgetHtml.includes('data-testid="deals-active-filter-budget"') &&
        budgetHtml.includes('data-testid="deals-clear-filters-btn"'),
      `${locale}: SSR renders active budget chip and clear-filters control when budget filter is active`
    );
    assert.ok(
      budgetHtml.includes('data-testid="deals-filter-active-count"'),
      `${locale}: SSR shows active filter count badge on filter trigger`
    );
    assert.ok(
      budgetHtml.includes('iPhone 16 Pro Max 256GB'),
      `${locale}: SSR budget=20_000_000 includes deals within ceiling (15_000_000)`
    );
    assert.ok(
      !budgetHtml.includes('Alpha Phone 15'),
      `${locale}: SSR budget=20_000_000 excludes deals above ceiling (29_000_000)`
    );

    // Low budget SSR (5_000_000) renders empty state when no product fits.
    const emptyBudgetHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(DealFinderWorkspace, {
          products,
          dealRadar: radarPayload,
          initialUrlState: {
            budget: 5_000_000,
          },
        })
      )
    );
    assert.ok(
      !emptyBudgetHtml.includes('id="rate-ranked-deals"'),
      `${locale}: SSR budget=5_000_000 hides ranked grid when no deals fit`
    );
    assert.ok(
      emptyBudgetHtml.includes('data-testid="deals-active-filter-budget"'),
      `${locale}: SSR budget=5_000_000 shows active budget chip at lower bound`
    );
  }
}

function extractSourceClassStrings(src: string): string[] {
  const classes: string[] = [];
  for (const match of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) {
    classes.push(match[1] ?? '');
  }
  for (const match of src.matchAll(/\bclassName\s*=\s*\{([^}]*)\}/g)) {
    const expr = match[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

function testSourceContracts() {
  const workspaceSrc = readFileSync(
    path.join(webSrcDir, 'components/deals/DealFinderWorkspace.tsx'),
    'utf8'
  );
  const pageSrc = readFileSync(
    path.join(webSrcDir, 'app/[locale]/deals/page.tsx'),
    'utf8'
  );
  const dealsUrlSrc = readFileSync(
    path.join(webSrcDir, 'lib/deals-url.ts'),
    'utf8'
  );
  const tailwindSrc = readFileSync(
    path.join(webSrcDir, 'app/style/tailwind.css'),
    'utf8'
  );

  // @source registration in tailwind.css
  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindSrc.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  // Canonical ISR wiring on deals/page.tsx (DOS/Rate#7075)
  for (const token of [
    'export const revalidate = 600;',
    "const canonicalUrl = 'https://rate.vn/deals';",
    'mainClassName="bg-canvas"',
    'min-h-[44px] sm:min-h-9',
    'text-fg-primary!',
    'text-fg-secondary!',
  ]) {
    assert.ok(pageSrc.includes(token), `deals/page.tsx must include ${token}`);
  }

  // Two-way URL sync, shared budget constants, shadcn/ui primitives, input contrast, and unlayered ! overrides
  for (const token of [
    'parseDealsUrlParams',
    'syncDealsHistory',
    'DEALS_MIN_BUDGET_VND',
    'DEALS_MAX_BUDGET_VND',
    'DEALS_BUDGET_STEP_VND',
    'DEFAULT_DEALS_MAX_BUDGET_VND',
    'sanitizeDealsBudget',
    'FiltersFromUrl',
    '<Input',
    'placeholder:text-fg-muted!',
    'border-[var(--rate-input-border)]',
    '<Button',
    '<Badge',
    '<Card',
    '<StarRating',
    '<ExpertStarRating',
    'data-slot="link"',
    'min-h-[44px] sm:min-h-9',
    'data-testid="deals-category-group"',
    'data-testid="deals-budget-slider"',
    'mt-[0px]! mb-[0px]!',
    'list-none!',
  ]) {
    assert.ok(
      workspaceSrc.includes(token),
      `DealFinderWorkspace.tsx must include ${token}`
    );
  }

  // Dark-mode CTA polish (#3408): zero solid-white secondary buttons/pills in DealFinderWorkspace
  assert.doesNotMatch(
    workspaceSrc,
    /variant\s*=\s*(?:"secondary"|\{[^}]*'secondary'[^}]*\})/,
    'DealFinderWorkspace.tsx must not use variant="secondary" for buttons/pills'
  );

  // Zero legacy Bootstrap classes, hex colors, or em/en-dashes in migrated files
  for (const [label, src] of [
    ['DealFinderWorkspace.tsx', workspaceSrc],
    ['app/[locale]/deals/page.tsx', pageSrc],
    ['lib/deals-url.ts', dealsUrlSrc],
  ] as const) {
    const checkSrc =
      label === 'DealFinderWorkspace.tsx'
        ? src.slice(src.indexOf('function FiltersFromUrl'))
        : src;
    const classStrings = extractSourceClassStrings(checkSrc);
    for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
      if (patternLabel === 'hardcoded hex color') {
        const stripped = checkSrc
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '');
        assert.doesNotMatch(
          stripped,
          re,
          `${label} must not contain legacy pattern: ${patternLabel}`
        );
      } else if (patternLabel === 'em/en-dash') {
        assert.doesNotMatch(
          checkSrc,
          re,
          `${label} must not contain legacy pattern: ${patternLabel}`
        );
      } else {
        for (const cls of classStrings) {
          assert.doesNotMatch(
            cls,
            re,
            `${label} className "${cls}" must not contain legacy pattern: ${patternLabel}`
          );
        }
      }
    }
  }
}

function testCategoryDeepLinkMerging() {
  // Build primary rows with the exact SSR slimming pipeline so `id` is stripped
  // and `item_slug === slug` is omitted, matching production Flight data.
  const globalSmartphones: MasterProduct[] = [
    slimDealsProductForClient(
      withDealRow({
        id: 'phone-1',
        slug: 'iphone-16-pro',
        item_slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        brand: 'Apple',
        model_key: 'apple:iphone-16-pro',
        metadata: { category_slug: 'smartphones' },
        min_price: 25_000_000,
        max_price: 27_000_000,
        merchant_count: 5,
      } as unknown as MasterProduct)
    ) as unknown as MasterProduct,
    slimDealsProductForClient(
      withDealRow({
        id: 'phone-2',
        slug: 'galaxy-s25-128gb',
        item_slug: 'galaxy-s25',
        name: 'Galaxy S25 128GB',
        brand: 'Samsung',
        model_key: 'samsung:galaxy-s25:128gb',
        metadata: { category_slug: 'smartphones' },
        min_price: 18_000_000,
        max_price: 19_000_000,
        merchant_count: 4,
      } as unknown as MasterProduct)
    ) as unknown as MasterProduct,
  ];
  assert.equal(
    Object.prototype.hasOwnProperty.call(globalSmartphones[0]!, 'id'),
    false,
    'slimmed primary fixture must omit id'
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(globalSmartphones[0]!, 'item_slug'),
    false,
    'slimmed primary fixture must omit item_slug when it equals slug'
  );

  // Simulate fetched rows containing: exact slug dup (with id), another variant
  // sharing item_slug, and a category completely absent from the global top-100.
  const fetchedRows: MasterProduct[] = [
    {
      id: 'phone-1',
      slug: 'iphone-16-pro',
      name: 'iPhone 16 Pro Duplicate',
      brand: 'Apple',
      metadata: { category_slug: 'smartphones' },
      min_price: 25_000_000,
      max_price: 27_000_000,
    } as unknown as MasterProduct,
    {
      id: 'phone-2-256gb',
      slug: 'galaxy-s25-256gb',
      item_slug: 'galaxy-s25',
      name: 'Galaxy S25 256GB Same Item',
      brand: 'Samsung',
      metadata: { category_slug: 'smartphones' },
      min_price: 21_000_000,
      max_price: 22_000_000,
    } as unknown as MasterProduct,
    slimDealsProductForClient(
      withDealRow({
        id: 'air-1',
        slug: 'xiaomi-air-purifier-4-compact',
        item_slug: 'xiaomi-air-purifier-4-compact',
        name: 'Xiaomi Smart Air Purifier 4 Compact',
        brand: 'Xiaomi',
        model_key: 'xiaomi:air-purifier-4-compact',
        metadata: { category_slug: 'air-purifiers' },
        min_price: 1_990_000,
        max_price: 2_490_000,
        merchant_count: 4,
      } as unknown as MasterProduct)
    ) as unknown as MasterProduct,
  ];

  const mergedProducts = mergeUniqueDealProducts(
    globalSmartphones,
    fetchedRows
  );
  assert.deepEqual(
    mergedProducts.map((p) => p.slug),
    ['iphone-16-pro', 'galaxy-s25-128gb', 'xiaomi-air-purifier-4-compact']
  );

  const baseRadar = {
    generatedAt: '2026-12-31T00:00:00Z',
    categoryFilter: 'all',
    totalClustersAnalyzed: 1,
    totalOffersAnalyzed: 4,
    totalMerchantsAnalyzed: 2,
    genuineDeals: [
      { id: 'd-phone-1', categorySlug: 'smartphones', productName: 'Phone 1' },
    ],
    fakeSaleTraps: [],
    priceSpreadLeaders: [],
  } as unknown as CrossPlatformDealRadarResponse;
  const catRadar = {
    generatedAt: '2026-12-31T00:00:00Z',
    categoryFilter: 'air-purifiers',
    totalClustersAnalyzed: 1,
    totalOffersAnalyzed: 3,
    totalMerchantsAnalyzed: 2,
    genuineDeals: [
      { id: 'd-phone-1', categorySlug: 'smartphones', productName: 'Dup' },
      { id: 'd-air-1', categorySlug: 'air-purifiers', productName: 'Purifier' },
    ],
    fakeSaleTraps: [],
    priceSpreadLeaders: [],
  } as unknown as CrossPlatformDealRadarResponse;

  const mergedRadar = mergeDealRadarPayloads(baseRadar, catRadar);
  assert.ok(mergedRadar);
  assert.deepEqual(
    mergedRadar.genuineDeals.map((d) => d.id),
    ['d-phone-1', 'd-air-1']
  );

  // Behavioral tests for independent rows vs radar state updates (DOS/Rate#7075).
  const emptyRowsCache = new Map<string, MasterProduct[]>();
  const emptyRadarCache = new Map<
    string,
    CrossPlatformDealRadarResponse | null
  >();
  const key = 'vi:air-purifiers';

  // Case 1: rows OK + radar 503 -> rows cached, radar untouched, no rows error, radarFailed=true.
  const rowsOkRadarFail = resolveCategoryFetchState(
    key,
    emptyRowsCache,
    emptyRadarCache,
    { ok: true, rows: [fetchedRows[2]!] },
    { ok: false, radar: null, cacheable: false }
  );
  assert.equal(rowsOkRadarFail.rowsFailed, false);
  assert.equal(rowsOkRadarFail.radarFailed, true);
  assert.equal(rowsOkRadarFail.rowsCache.get(key)?.length, 1);
  assert.equal(rowsOkRadarFail.radarCache.has(key), false);
  assert.equal(rowsOkRadarFail.transientRadar, null);

  // Case 2: rows 503 + radar OK -> radar cached, rows NOT cached, rowsFailed=true, radarFailed=false.
  const rowsFailRadarOk = resolveCategoryFetchState(
    key,
    emptyRowsCache,
    emptyRadarCache,
    { ok: false, rows: [] },
    { ok: true, radar: catRadar, cacheable: true }
  );
  assert.equal(rowsFailRadarOk.rowsFailed, true);
  assert.equal(rowsFailRadarOk.radarFailed, false);
  assert.equal(rowsFailRadarOk.rowsCache.has(key), false);
  assert.equal(rowsFailRadarOk.radarCache.get(key), catRadar);

  // Case 3: rows OK + radar 200 degraded (no-store) -> radar applied transiently, not cached, radarFailed=false.
  const degradedRadarState = resolveCategoryFetchState(
    key,
    emptyRowsCache,
    emptyRadarCache,
    { ok: true, rows: [fetchedRows[2]!] },
    { ok: true, radar: catRadar, cacheable: false }
  );
  assert.equal(degradedRadarState.rowsFailed, false);
  assert.equal(degradedRadarState.radarFailed, false);
  assert.equal(degradedRadarState.rowsCache.get(key)?.length, 1);
  assert.equal(degradedRadarState.radarCache.has(key), false);
  assert.equal(degradedRadarState.transientRadar, catRadar);

  // Case 4: rows OK + radar 200 cacheable -> both cached, neither failed.
  const bothOk = resolveCategoryFetchState(
    key,
    emptyRowsCache,
    emptyRadarCache,
    { ok: true, rows: [fetchedRows[2]!] },
    { ok: true, radar: catRadar, cacheable: true }
  );
  assert.equal(bothOk.rowsFailed, false);
  assert.equal(bothOk.radarFailed, false);
  assert.equal(bothOk.rowsCache.get(key)?.length, 1);
  assert.equal(bothOk.radarCache.get(key), catRadar);
  assert.equal(bothOk.transientRadar, null);

  // Case 5: radar ok=true with null payload marks radarFailed=true without touching rows cache.
  const nullRadarPayload = resolveCategoryFetchState(
    key,
    rowsOkRadarFail.rowsCache,
    emptyRadarCache,
    null,
    { ok: true, radar: null, cacheable: false }
  );
  assert.equal(nullRadarPayload.radarFailed, true);
  assert.equal(nullRadarPayload.rowsFailed, false);
  assert.equal(nullRadarPayload.rowsCache.get(key)?.length, 1);

  // Behavioral tests for categoryRadarFailedKey transitions (DOS/Rate#7091).
  assert.equal(
    resolveCategoryRadarFailedKey(null, 'vi:air-purifiers', {
      type: 'fetch_failure',
    }),
    'vi:air-purifiers'
  );
  assert.equal(
    resolveCategoryRadarFailedKey(null, '', { type: 'fetch_failure' }),
    null
  );
  assert.equal(
    resolveCategoryRadarFailedKey('vi:air-purifiers', 'vi:air-purifiers', {
      type: 'category_change',
    }),
    'vi:air-purifiers'
  );
  assert.equal(
    resolveCategoryRadarFailedKey('vi:air-purifiers', 'vi:laptops', {
      type: 'category_change',
    }),
    null
  );
  assert.equal(
    resolveCategoryRadarFailedKey('vi:air-purifiers', '', {
      type: 'category_change',
    }),
    null
  );
  assert.equal(
    resolveCategoryRadarFailedKey('vi:air-purifiers', 'vi:air-purifiers', {
      type: 'retry',
    }),
    null
  );
  assert.equal(
    resolveCategoryRadarFailedKey('vi:air-purifiers', 'vi:air-purifiers', {
      type: 'fetch_start',
    }),
    null
  );
  assert.equal(
    resolveCategoryRadarFailedKey('vi:air-purifiers', 'vi:air-purifiers', {
      type: 'fetch_success',
    }),
    null
  );
  assert.equal(
    resolveCategoryRadarFailedKey('vi:laptops', 'vi:air-purifiers', {
      type: 'fetch_success',
    }),
    'vi:laptops'
  );

  // Behavioral tests for radar-unavailable card gating (no duplicate retry cards, DOS/Rate#7091).
  assert.equal(
    shouldShowCategoryRadarUnavailable({
      isRankedEmpty: true,
      isLoadingSkeleton: false,
      isRowsFailed: false,
      isRadarFailed: true,
      campaignFilter: 'genuine_sale_drops',
      hasBaseDeals: true,
    }),
    true
  );
  assert.equal(
    shouldShowCategoryRadarUnavailable({
      isRankedEmpty: true,
      isLoadingSkeleton: false,
      isRowsFailed: false,
      isRadarFailed: true,
      campaignFilter: 'all',
      hasBaseDeals: true,
    }),
    false
  );
  assert.equal(
    shouldShowCategoryRadarUnavailable({
      isRankedEmpty: true,
      isLoadingSkeleton: false,
      isRowsFailed: true,
      isRadarFailed: true,
      campaignFilter: 'genuine_sale_drops',
      hasBaseDeals: true,
    }),
    false
  );
  assert.equal(
    shouldShowCategoryRadarUnavailable({
      isRankedEmpty: true,
      isLoadingSkeleton: false,
      isRowsFailed: false,
      isRadarFailed: false,
      campaignFilter: 'genuine_sale_drops',
      hasBaseDeals: true,
    }),
    false
  );
  assert.equal(
    shouldShowCategoryRadarUnavailable({
      isRankedEmpty: true,
      isLoadingSkeleton: true,
      isRowsFailed: false,
      isRadarFailed: true,
      campaignFilter: 'genuine_sale_drops',
      hasBaseDeals: true,
    }),
    false
  );
  assert.equal(
    shouldShowCategoryRadarUnavailable({
      isRankedEmpty: true,
      isLoadingSkeleton: false,
      isRowsFailed: false,
      isRadarFailed: true,
      campaignFilter: 'genuine_sale_drops',
      hasBaseDeals: false,
    }),
    false
  );

  const workspaceSrc = readFileSync(
    path.join(webSrcDir, 'components/deals/DealFinderWorkspace.tsx'),
    'utf8'
  );
  assert.ok(
    workspaceSrc.includes('isCategoryRadarFailed && !showRadarUnavailableCard'),
    'DealFinderWorkspace must suppress the top radar banner when the radar-unavailable card is rendered'
  );
  assert.ok(
    workspaceSrc.includes('data-testid="deals-category-radar-unavailable"'),
    'DealFinderWorkspace must render the radar-unavailable card in the empty campaign grid slot'
  );
  assert.ok(
    workspaceSrc.includes('/api/deals-rows?category='),
    'DealFinderWorkspace must fetch category products from /api/deals-rows'
  );
  assert.ok(
    workspaceSrc.includes('fetchDealRadarForCategory('),
    'DealFinderWorkspace must fetch category radar via shared fetchDealRadarForCategory'
  );
  assert.ok(
    workspaceSrc.includes('data-testid="deals-category-loading"'),
    'DealFinderWorkspace must render a loading state while fetching ?cat= data'
  );
  assert.ok(
    workspaceSrc.includes('data-testid="deals-category-error"'),
    'DealFinderWorkspace must render a retryable error state when category rows fail'
  );
  assert.ok(
    workspaceSrc.includes('categoryRadarFailedKey'),
    'DealFinderWorkspace must track categoryRadarFailedKey independently'
  );
  assert.ok(
    workspaceSrc.includes('data-testid="deals-category-radar-error"'),
    'DealFinderWorkspace must render a retryable error state when category radar fails'
  );
  assert.ok(
    workspaceSrc.includes('categoryRadarRetryNonce'),
    'DealFinderWorkspace must support retrying category radar without refetching rows'
  );
  const rowsEffectMatch = workspaceSrc.match(
    /fetch\(`\/api\/deals-rows\?category=[\s\S]*?\n\s*\}, \[([\s\S]*?)\]\);/
  );
  assert.ok(rowsEffectMatch, 'Rows fetch useEffect must exist');
  assert.doesNotMatch(rowsEffectMatch[1]!, /categoryRadarFailedKey/);
  assert.doesNotMatch(rowsEffectMatch[1]!, /categoryRadarRetryNonce/);
  const radarEffectMatch = workspaceSrc.match(
    /fetchDealRadarForCategory\([\s\S]*?\n\s*\}, \[([\s\S]*?)\]\);/
  );
  assert.ok(radarEffectMatch, 'Radar fetch useEffect must exist');
  assert.doesNotMatch(radarEffectMatch[1]!, /categoryRadarFailedKey/);
}

function main() {
  console.warn(
    '🧪 Deals URL sync & Tailwind v4 migration suite (DOS/Rate#2318)'
  );
  testUrlParserAndSerializer();
  testSsrAcrossLocalesAndUrlInit();
  testCategoryDeepLinkMerging();
  testSourceContracts();
  console.warn('✅ Deals URL sync & Tailwind v4 migration suite passed');
}

main();
