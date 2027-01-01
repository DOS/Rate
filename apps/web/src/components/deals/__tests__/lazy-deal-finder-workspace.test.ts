import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { CrossPlatformDealRadarResponse } from '../../../lib/deal-radar';
import type { DealsUrlState } from '../../../lib/deals-url';
import DealFinderSsrFacade from '../DealFinderSsrFacade';
import DealFinderWorkspace from '../DealFinderWorkspace';
import LazyDealFinderWorkspace, {
  createEmptyPendingDealsInteraction,
  hasDealsUrlParams,
  observeBeforePrintMount,
  observeDealsFacadeInteraction,
  observePopStateMount,
  replayPendingDealsInteraction,
} from '../LazyDealFinderWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const facadePath = join(webSrcDir, 'components/deals/DealFinderSsrFacade.tsx');
const lazyPath = join(
  webSrcDir,
  'components/deals/LazyDealFinderWorkspace.tsx'
);
const pagePath = join(webSrcDir, 'app/[locale]/deals/page.tsx');
const workspacePath = join(
  webSrcDir,
  'components/deals/DealFinderWorkspace.tsx'
);

type Locale = 'vi' | 'en';
const LOCALES: readonly Locale[] = ['vi', 'en'];

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function messagesFor(locale: Locale): Record<string, unknown> {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'deals'
  ) as unknown as Record<string, unknown>;
}

function renderWithIntl(locale: Locale, element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale,
        timeZone: 'Asia/Ho_Chi_Minh',
        messages: messagesFor(locale),
      },
      element
    )
  );
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

function normalizeFacadeHtml(html: string): string {
  return html
    .replace(/<link\b[^>]*rel="preload"[^>]*\/?>/gi, '')
    .replace(/\b(?:id|aria-labelledby)="(?:_R_|:R)[^"]+"/g, (m) =>
      m.replace(/(?:_R_|:R)[^"]+/, '_R_ID')
    );
}

function extractImgTags(html: string): string[] {
  return html.match(/<img\b[^>]*>/gi) ?? [];
}

function stripTags(html: string): string {
  let out = '';
  let inTag = false;
  for (let i = 0; i < html.length; i += 1) {
    const ch = html[i]!;
    if (ch === '<') {
      inTag = true;
      out += ' ';
    } else if (ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

const SAMPLE_CATEGORIES = [
  'smartphones',
  'laptops',
  'tablets',
  'earbuds',
  'smartwatches',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
] as const;

function makeSampleProducts(count = 28): MasterProduct[] {
  const out: MasterProduct[] = [];
  for (let i = 0; i < count; i += 1) {
    const cat = SAMPLE_CATEGORIES[i % SAMPLE_CATEGORIES.length]!;
    const minPrice = 5_500_000 + i * 750_000;
    const maxPrice = minPrice + 1_200_000 + (i % 4) * 350_000;
    out.push({
      id: `deal-prod-${i + 1}`,
      slug: `sample-device-${i + 1}`,
      model_key: `brand:sample-device-${i + 1}`,
      name: `Sample Device ${i + 1} Pro`,
      brand: i % 2 === 0 ? 'Apple' : 'Samsung',
      thumbnail: `https://cdn.rate.vn/img/sample-device-${i + 1}.webp`,
      min_price: minPrice,
      max_price: maxPrice,
      merchant_count: 5 + (i % 6),
      rating_score: 4.2 + (i % 7) * 0.1,
      expert_rating: 8.2 + (i % 5) * 0.3,
      user_rating_weighted: 4.2 + (i % 7) * 0.1,
      average_rating: 4.2 + (i % 7) * 0.1,
      total_reviews: 120 + i * 15,
      authentic_review_count: 110 + i * 12,
      criteria_scores: {
        camera: { score: 4.5, writers: 12 },
        performance: { score: 4.6, writers: 12 },
        battery: { score: 4.4, writers: 12 },
        display: { score: 4.6, writers: 12 },
        value: { score: 4.5, writers: 12 },
      },
      metadata: {
        category_slug: cat,
      },
    } as unknown as MasterProduct);
  }
  return out;
}

function makeSampleDealRadar(
  overrides: Partial<CrossPlatformDealRadarResponse> = {}
): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2026-12-14T00:00:00Z',
    categoryFilter: 'all',
    totalOffersAnalyzed: 921,
    totalClustersAnalyzed: 100,
    totalMerchantsAnalyzed: 18,
    genuineDeals: [
      {
        id: 'g-1',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'Lowest across 22 stores',
        productSlug: 'sample-device-1',
        productName: 'Sample Device 1 Pro',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/sample-device-1',
        imageUrl: 'https://cdn.rate.vn/img/sample-device-1.webp',
        platform: 'shopee',
        merchantId: 'm-1',
        merchantName: 'Apple Flagship Store',
        isOfficialMall: true,
        merchantRiskScore: 5,
        priceCurrent: 28_990_000,
        priceOriginal: 34_990_000,
        marketMedianPrice: 31_500_000,
        marketMinPrice: 28_990_000,
        marketMaxPrice: 34_990_000,
        savingsVsMedianVnd: 2_510_000,
        savingsVsMedianPct: 8.0,
        marketOfferCount: 8,
        claimedDiscountPct: 17.1,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.0,
        offerUrl: 'https://shopee.vn/item-1',
        explanationVi: 'Below market median',
      },
      {
        id: 'g-2',
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Below market median',
        productSlug: 'sample-device-2',
        productName: 'Sample Device 2 Pro',
        brand: 'Samsung',
        categorySlug: 'laptops',
        productHref: '/laptops/sample-device-2',
        imageUrl: 'https://cdn.rate.vn/img/sample-device-2.webp',
        platform: 'cellphones',
        merchantId: 'm-2',
        merchantName: 'CellphoneS',
        isOfficialMall: true,
        merchantRiskScore: 8,
        priceCurrent: 26_490_000,
        priceOriginal: 33_990_000,
        marketMedianPrice: 29_500_000,
        marketMinPrice: 26_490_000,
        marketMaxPrice: 33_990_000,
        savingsVsMedianVnd: 3_010_000,
        savingsVsMedianPct: 10.2,
        marketOfferCount: 6,
        claimedDiscountPct: 22.1,
        fakeMarkupPct: 0,
        jreviewsScore10: 8.8,
        offerUrl: 'https://cellphones.com.vn/item-2',
        explanationVi: 'Below market median',
      },
    ],
    fakeSaleTraps: [
      {
        id: 't-1',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Inflated list price',
        productSlug: 'sample-device-3',
        productName: 'Sample Device 3 Pro',
        brand: 'Apple',
        categorySlug: 'tablets',
        productHref: '/tablets/sample-device-3',
        imageUrl: 'https://cdn.rate.vn/img/sample-device-3.webp',
        platform: 'lazada',
        merchantId: 'm-3',
        merchantName: 'Tech Mall VN',
        isOfficialMall: false,
        merchantRiskScore: 42,
        priceCurrent: 12_990_000,
        priceOriginal: 18_990_000,
        marketMedianPrice: 12_600_000,
        marketMinPrice: 12_200_000,
        marketMaxPrice: 13_400_000,
        savingsVsMedianVnd: 0,
        savingsVsMedianPct: 0,
        marketOfferCount: 5,
        claimedDiscountPct: 31.6,
        fakeMarkupPct: 46.2,
        jreviewsScore10: 7.4,
        offerUrl: 'https://lazada.vn/item-3',
        explanationVi: 'List price inflated above market',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 's-1',
        productSlug: 'sample-device-4',
        productName: 'Sample Device 4 Pro',
        brand: 'Samsung',
        categorySlug: 'earbuds',
        productHref: '/earbuds/sample-device-4',
        imageUrl: 'https://cdn.rate.vn/img/sample-device-4.webp',
        minPrice: 6_990_000,
        maxPrice: 9_490_000,
        spreadVnd: 2_500_000,
        spreadPct: 35.8,
        cheapestPlatform: 'shopee',
        cheapestMerchantName: 'Shopee Mall',
        cheapestOfferUrl: 'https://shopee.vn/item-4',
        priciestPlatform: 'tiki',
        priciestMerchantName: 'Tiki Trading',
        medianPrice: 8_200_000,
        platformCount: 4,
        offerCount: 9,
        explanationVi: 'Spread across stores',
      },
    ],
    ...overrides,
  };
}

describe('DealFinderSsrFacade & LazyDealFinderWorkspace static source guards', () => {
  const facadeSrc = readFileSync(facadePath, 'utf8');
  const lazySrc = readFileSync(lazyPath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');

  it('keeps DealFinderSsrFacade a pure Server Component without client-only bundles', () => {
    assert.equal(
      /^\s*['"]use client['"]/m.test(facadeSrc),
      false,
      'DealFinderSsrFacade must be a pure Server Component with zero use client'
    );
    assert.equal(
      /from\s+['"][^'"]*dropdown-menu['"]/.test(facadeSrc),
      false,
      'DealFinderSsrFacade must not import client DropdownMenu'
    );
    assert.equal(
      /from\s+['"][^'"]*CompareQuickToggle['"]/.test(facadeSrc),
      false,
      'DealFinderSsrFacade must not import client CompareQuickToggle'
    );
    assert.equal(
      /from\s+['"][^'"]*WatchlistQuickToggle['"]/.test(facadeSrc),
      false,
      'DealFinderSsrFacade must not import client WatchlistQuickToggle'
    );
    assert.equal(
      /from\s+['"][^'"]*use-deal-radar['"]/.test(facadeSrc),
      false,
      'DealFinderSsrFacade must build radar index on server without client hook'
    );
    assert.equal(
      /from\s+['"]next\/navigation['"]/.test(facadeSrc),
      false,
      'DealFinderSsrFacade must not import next/navigation hooks'
    );
    assert.equal(
      /[\u2014\u2013]/.test(facadeSrc),
      false,
      'DealFinderSsrFacade must not contain em-dashes or en-dashes'
    );
  });

  it('keeps LazyDealFinderWorkspace React-only with zero heavy eager imports', () => {
    assert.equal(
      /^\s*['"]use client['"];/m.test(lazySrc),
      true,
      'LazyDealFinderWorkspace must be a Client Component'
    );
    assert.equal(
      lazySrc.includes('React.lazy'),
      true,
      'LazyDealFinderWorkspace must code-split via React.lazy'
    );
    assert.equal(
      lazySrc.includes("import('./DealFinderWorkspace')"),
      true,
      'LazyDealFinderWorkspace must dynamically import ./DealFinderWorkspace'
    );
    assert.equal(
      lazySrc.includes('DealsErrorBoundary'),
      true,
      'LazyDealFinderWorkspace must wrap lazy chunk in DealsErrorBoundary'
    );
    assert.equal(
      lazySrc.includes('IntersectionObserver'),
      false,
      'LazyDealFinderWorkspace must not auto-mount above-the-fold via IntersectionObserver'
    );
    assert.equal(
      lazySrc.includes('pointerenter'),
      false,
      'LazyDealFinderWorkspace must not auto-mount on pointerenter hover'
    );
    // Only React runtime import and type-only import of DealFinderWorkspace allowed
    const runtimeImports = [
      ...lazySrc.matchAll(
        /^import\s+(?!type\b)[^;]+?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyDealFinderWorkspace must have React-only runtime imports'
    );
    assert.equal(
      /[\u2014\u2013]/.test(lazySrc),
      false,
      'LazyDealFinderWorkspace must not contain em-dashes or en-dashes'
    );
  });

  it('wires deals/page.tsx behind LazyDealFinderWorkspace while preserving all page invariants', () => {
    assert.equal(
      pageSrc.includes(
        "import DealFinderSsrFacade from '@/components/deals/DealFinderSsrFacade';"
      ),
      true
    );
    assert.equal(
      pageSrc.includes(
        "import LazyDealFinderWorkspace from '@/components/deals/LazyDealFinderWorkspace';"
      ),
      true
    );
    assert.equal(
      pageSrc.includes(
        "import DealFinderWorkspace from '@/components/deals/DealFinderWorkspace';"
      ),
      false,
      'deals/page.tsx must not eagerly import DealFinderWorkspace'
    );
    assert.equal(pageSrc.includes('getCrossPlatformDealRadar'), true);
    assert.equal(pageSrc.includes('<IntentLink href="/inspect">'), true);
    assert.equal(pageSrc.includes('<IntentLink href="/leaderboard">'), true);
    assert.equal(pageSrc.includes("from '@/lib/navigation'"), false);
    assert.equal(pageSrc.includes('<Link'), false);
    assert.equal(pageSrc.includes('data-testid="deals-hero-subtitle"'), true);
    assert.equal(pageSrc.includes('min-h-[3em]'), false);
    assert.equal(pageSrc.includes('rate-eyebrow'), false);
    assert.equal(pageSrc.includes('xl:flex-row'), true);
    assert.equal(
      pageSrc.includes('export async function generateMetadata'),
      true
    );
    assert.equal(/[\u2014\u2013]/.test(pageSrc), false);
    // Ensure DealFinderWorkspace itself remains untouched and present
    assert.equal(readFileSync(workspacePath, 'utf8').length > 0, true);
  });
});

describe('DealFinderSsrFacade SSR DOM & geometry parity across vi, en, cs', () => {
  const products = makeSampleProducts(28);
  const dealRadar = makeSampleDealRadar();

  for (const locale of LOCALES) {
    it(`matches DealFinderWorkspace initial DOM, 12 cards, 5-star ratings, radar grid, and copy guards (${locale})`, () => {
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(DealFinderSsrFacade, {
          products,
          dealRadar,
        })
      );
      const lazyHtml = renderWithIntl(
        locale,
        React.createElement(LazyDealFinderWorkspace, {
          products,
          dealRadar,
          ssrFallback: React.createElement(DealFinderSsrFacade, {
            products,
            dealRadar,
          }),
        })
      );
      const liveHtml = renderWithIntl(
        locale,
        React.createElement(DealFinderWorkspace, {
          products,
          dealRadar,
        })
      );

      // Lazy wrapper wraps SSR facade cleanly without suspending
      assert.equal(lazyHtml.includes('data-lazy-section="deal-finder"'), true);
      assert.equal(lazyHtml.includes('data-deals-facade="true"'), true);
      assert.equal(
        normalizeFacadeHtml(lazyHtml).includes(normalizeFacadeHtml(facadeHtml)),
        true
      );

      // Initial 12 ranked cards parity
      for (let rank = 1; rank <= 12; rank += 1) {
        assert.equal(
          facadeHtml.includes(`data-testid="deals-ranked-card-${rank}"`),
          true,
          `facade (${locale}) must render card ${rank}`
        );
        assert.equal(
          liveHtml.includes(`data-testid="deals-ranked-card-${rank}"`),
          true,
          `live (${locale}) must render card ${rank}`
        );
      }
      assert.equal(
        facadeHtml.includes('data-testid="deals-ranked-card-13"'),
        false,
        `facade (${locale}) must render only 12 cards initially`
      );

      // Show-more button with aria-controls="rate-ranked-deals" and unified data-slot="button"
      assert.equal(
        /data-slot="button"[^>]*aria-controls="rate-ranked-deals"|aria-controls="rate-ranked-deals"[^>]*data-slot="button"/.test(
          facadeHtml
        ),
        true,
        `facade (${locale}) must render show-more button with data-slot="button"`
      );

      // Compact single-row toolbar & collapsed secondary filters parity (DOS/Rate#6936)
      assert.equal(facadeHtml.includes('type="search"'), true);
      assert.equal(
        facadeHtml.includes('data-testid="deals-toolbar-card"'),
        true
      );
      assert.equal(
        facadeHtml.includes('data-testid="deals-filter-sheet-trigger"'),
        true
      );
      assert.equal(
        facadeHtml.includes('data-testid="deals-active-filters"'),
        false
      );
      assert.equal(
        facadeHtml.includes('data-testid="deals-budget-slider"'),
        false
      );
      assert.equal(
        facadeHtml.includes('data-testid="deals-category-group"'),
        false
      );
      assert.equal(
        facadeHtml.includes('data-testid="deals-seasonal-campaign-filter"'),
        false
      );
      assert.equal(facadeHtml.includes('id="rate-deal-personas"'), false);
      assert.equal(
        facadeHtml.includes('data-testid="radar-store-filter-details"'),
        true
      );
      assert.equal(
        facadeHtml.includes('data-testid="deals-export-menu"'),
        false
      );
      assert.equal(
        facadeHtml.includes('data-testid="radar-export-menu"'),
        false
      );

      // Genuine deals vs fake sales appear immediately before AI triage and shopping intent strip
      const facadeGenuineIdx = facadeHtml.indexOf(
        'rate-radar-list-title is-good'
      );
      const facadeIntentIdx = facadeHtml.indexOf(
        'data-testid="deals-shopping-intent-strip"'
      );
      assert.equal(facadeGenuineIdx > 0, true);
      assert.equal(facadeIntentIdx > facadeGenuineIdx, true);

      // Deal Radar fixed-column store filter grid + stacked meta parity
      assert.equal(
        facadeHtml.includes('data-testid="cross-platform-deal-radar"'),
        true
      );
      assert.equal(
        facadeHtml.includes('data-testid="radar-store-filter"'),
        true
      );
      assert.equal(
        facadeHtml.includes(
          'grid-cols-2 gap-[8px] sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5'
        ),
        true
      );
      assert.equal(
        facadeHtml.includes(
          'rate-radar-item-meta mt-[2px] flex flex-col items-start gap-[2px]'
        ),
        true
      );
      assert.equal(
        facadeHtml.includes(
          'rate-radar-item-meta mt-[2px] flex flex-nowrap items-center gap-x-[6px] overflow-hidden'
        ),
        true
      );

      // DOS/Rate#6985: SSR facade fake-markup trap cards display sanitized marketMedianPrice inline.
      const expectedTrapMedian =
        locale === 'vi' ? 'Trung vị: 12.600.000 ₫' : 'Median: 12,600,000 ₫';
      assert.equal(
        facadeHtml.includes(expectedTrapMedian),
        true,
        `facade (${locale}) trap card must display inline market median price`
      );
      assert.equal(
        liveHtml.includes(expectedTrapMedian),
        true,
        `live (${locale}) trap card must display inline market median price`
      );
      const facadeTrapFilterHtml = renderWithIntl(
        locale,
        React.createElement(DealFinderSsrFacade, {
          products,
          dealRadar,
          initialUrlState: { saleMode: 'inflated_presale_warnings' },
        })
      );
      const trapCalloutMatch = facadeTrapFilterHtml.match(
        /data-testid="deals-card-trap-callout"[^>]*>([\s\S]*?)<\/div>/
      );
      assert.equal(
        Boolean(
          trapCalloutMatch && trapCalloutMatch[1]?.includes(expectedTrapMedian)
        ),
        true,
        `facade (${locale}) ranked trap callout must display inline market median price`
      );

      // Exactly 1 fetchPriority="high" <img> (on the first genuine radar thumbnail)
      const facadeHighPriorityImgs = extractImgTags(facadeHtml).filter((tag) =>
        /fetchpriority="high"/i.test(tag)
      );
      const liveHighPriorityImgs = extractImgTags(liveHtml).filter((tag) =>
        /fetchpriority="high"/i.test(tag)
      );
      assert.equal(
        facadeHighPriorityImgs.length,
        1,
        `facade (${locale}) must emit exactly 1 fetchPriority="high" <img>`
      );
      assert.equal(liveHighPriorityImgs.length, 1);

      // 5-star ratings only: Buyer StarRating before ExpertStarRating, zero /10
      const cardMatches = facadeHtml.split('data-testid="deals-ranked-card-');
      assert.equal(cardMatches.length - 1, 12);
      for (let i = 1; i <= 12; i += 1) {
        const segment = cardMatches[i]!;
        const buyerIdx = segment.indexOf('class="rate-stars ');
        const expertIdx = segment.indexOf('class="rate-expert-stars');
        assert.equal(buyerIdx >= 0, true, `card ${i} must have buyer stars`);
        assert.equal(expertIdx >= 0, true, `card ${i} must have expert stars`);
        assert.equal(
          buyerIdx < expertIdx,
          true,
          `card ${i} must render buyer stars before expert stars`
        );
      }

      const visibleText = stripTags(facadeHtml).toLowerCase();
      assert.equal(/\/10\b/.test(visibleText), false);
      assert.equal(visibleText.includes('thang 10'), false);
      assert.equal(/\bradar\b/.test(visibleText), false);
      assert.equal(/\baudit\b/.test(visibleText), false);
      assert.equal(visibleText.includes('kiểm định'), false);
      assert.equal(visibleText.includes('kiem dinh'), false);
      assert.equal(visibleText.includes('kèo thơm'), false);
      assert.equal(visibleText.includes('keo thom'), false);
      assert.equal(/[\u2014\u2013]/.test(facadeHtml), false);
    });
  }

  it('cascades fetchPriority="high" to first ranked card when radar is absent', () => {
    const facadeHtml = renderWithIntl(
      'vi',
      React.createElement(DealFinderSsrFacade, {
        products,
        dealRadar: null,
      })
    );
    const highPriorityImgs = extractImgTags(facadeHtml).filter((tag) =>
      /fetchpriority="high"/i.test(tag)
    );
    assert.equal(highPriorityImgs.length, 1);
    assert.equal(
      facadeHtml.includes('data-testid="cross-platform-deal-radar"'),
      false
    );
  });

  it('matches DealFinderWorkspace for filtered initialUrlState and empty state', () => {
    const filteredState: Partial<DealsUrlState> = {
      cat: 'smartphones',
      sort: 'price_asc',
      page: 2,
    };
    const facadeFiltered = renderWithIntl(
      'en',
      React.createElement(DealFinderSsrFacade, {
        products,
        dealRadar,
        initialUrlState: filteredState,
      })
    );
    const liveFiltered = renderWithIntl(
      'en',
      React.createElement(DealFinderWorkspace, {
        products,
        dealRadar,
        initialUrlState: filteredState,
      })
    );
    assert.equal(
      countOccurrences(facadeFiltered, 'data-testid="deals-ranked-card-'),
      countOccurrences(liveFiltered, 'data-testid="deals-ranked-card-')
    );

    const emptyState: Partial<DealsUrlState> = {
      budget: 5_000_000,
    };
    const facadeEmpty = renderWithIntl(
      'en',
      React.createElement(DealFinderSsrFacade, {
        products,
        dealRadar,
        initialUrlState: emptyState,
      })
    );
    assert.equal(facadeEmpty.includes('id="rate-ranked-deals"'), false);
    assert.equal(facadeEmpty.includes('data-facade-empty-reset="true"'), true);
  });
});

describe('hasDealsUrlParams pure URL detection', () => {
  it('returns false for clean defaults and marketing tracking params', () => {
    assert.equal(hasDealsUrlParams(null), false);
    assert.equal(hasDealsUrlParams(undefined), false);
    assert.equal(hasDealsUrlParams(''), false);
    assert.equal(hasDealsUrlParams('?'), false);
    assert.equal(hasDealsUrlParams('?utm_source=google&ref=homepage'), false);
    assert.equal(
      hasDealsUrlParams(
        '?cat=all&persona=value_hunter&saleMode=all&sort=best_value&budget=65000000&q=&page=1'
      ),
      false
    );
    assert.equal(
      hasDealsUrlParams({
        cat: 'all',
        persona: 'value_hunter',
        saleMode: 'all',
        sort: 'best_value',
        budget: 65_000_000,
        q: '',
        page: 1,
      }),
      false
    );
    assert.equal(
      hasDealsUrlParams(new URLSearchParams('utm_medium=cpc&fbclid=abc')),
      false
    );
  });

  it('returns true when any deals filter, sort, search, budget, or page>1 is active', () => {
    assert.equal(hasDealsUrlParams('?cat=smartphones'), true);
    assert.equal(hasDealsUrlParams('?persona=gaming'), true);
    assert.equal(hasDealsUrlParams('?saleMode=genuine_sale_drops'), true);
    assert.equal(hasDealsUrlParams('?sort=price_asc'), true);
    assert.equal(hasDealsUrlParams('?budget=12000000'), true);
    assert.equal(hasDealsUrlParams('?q=iphone'), true);
    assert.equal(hasDealsUrlParams('?page=2'), true);
    assert.equal(hasDealsUrlParams(new URLSearchParams('cat=laptops')), true);
    assert.equal(hasDealsUrlParams({ cat: 'laptops' }), true);
    assert.equal(hasDealsUrlParams({ budget: 15_000_000 }), true);
    assert.equal(hasDealsUrlParams({ q: 'galaxy' }), true);
    assert.equal(hasDealsUrlParams({ page: 3 }), true);
  });

  it('survives hostile proxies, throwing getters, and oversized query strings', () => {
    const throwingObj = Object.defineProperty({}, 'cat', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    assert.equal(hasDealsUrlParams(throwingObj), false);

    const { proxy, revoke } = Proxy.revocable({ cat: 'smartphones' }, {});
    revoke();
    assert.equal(hasDealsUrlParams(proxy), false);

    const oversized = `?utm=${'a'.repeat(10_000)}&cat=smartphones`;
    assert.equal(hasDealsUrlParams(oversized), false);
  });
});

interface MockElement {
  tagName: string;
  type?: string;
  value: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  isConnected: boolean;
  attrs: Record<string, string>;
  clicks: number;
  focused: boolean;
  selectionCalls: Array<[number, number]>;
  dispatchedEvents: string[];
  parentElement: MockElement | null;
  getAttribute: (name: string) => string | null;
  closest: (selector: string) => MockElement | null;
  click: () => void;
  focus: () => void;
  setSelectionRange: (start: number, end: number) => void;
  dispatchEvent: (evt: Event) => boolean;
  querySelector?: (selector: string) => MockElement | null;
  querySelectorAll?: (selector: string) => MockElement[];
}

function makeMockElement(
  tagName: string,
  opts: {
    type?: string;
    value?: string;
    attrs?: Record<string, string>;
    parentElement?: MockElement | null;
  } = {}
): MockElement {
  const attrs: Record<string, string> = { ...(opts.attrs ?? {}) };
  const el: MockElement = {
    tagName: tagName.toUpperCase(),
    type: opts.type,
    value: opts.value ?? '',
    selectionStart: null,
    selectionEnd: null,
    isConnected: true,
    attrs,
    clicks: 0,
    focused: false,
    selectionCalls: [],
    dispatchedEvents: [],
    parentElement: opts.parentElement ?? null,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name)
        ? attrs[name]!
        : null;
    },
    closest(selector: string) {
      const parts = selector.split(',').map((s) => s.trim());
      let cur: MockElement | null = el;
      while (cur) {
        for (const part of parts) {
          if (matchesSimpleSelector(cur, part)) {
            return cur;
          }
        }
        cur = cur.parentElement;
      }
      return null;
    },
    click() {
      el.clicks += 1;
    },
    focus() {
      el.focused = true;
    },
    setSelectionRange(start: number, end: number) {
      el.selectionCalls.push([start, end]);
    },
    dispatchEvent(evt: Event) {
      el.dispatchedEvents.push(evt.type);
      return true;
    },
  };
  return el;
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  // Handle descendant selectors like `[data-testid="a"] [data-slot="b"]`
  if (selector.includes(' ')) {
    const tokens = selector.split(/\s+/).filter(Boolean);
    const leaf = tokens[tokens.length - 1]!;
    if (!matchesAtom(el, leaf)) return false;
    let cur = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      const ancestorSel = tokens[i]!;
      let matched = false;
      while (cur) {
        if (matchesAtom(cur, ancestorSel)) {
          matched = true;
          cur = cur.parentElement;
          break;
        }
        cur = cur.parentElement;
      }
      if (!matched) return false;
    }
    return true;
  }
  return matchesAtom(el, selector);
}

function matchesAtom(el: MockElement, atom: string): boolean {
  // Strip :not(...) clauses and evaluate them separately
  let remaining = atom;
  const notClauses: string[] = [];
  remaining = remaining.replace(/:not\(([^)]+)\)/g, (_m, inner: string) => {
    notClauses.push(inner);
    return '';
  });
  for (const neg of notClauses) {
    if (matchesAtom(el, neg)) return false;
  }

  const tagMatch = remaining.match(/^([a-z]+)/i);
  if (tagMatch && el.tagName !== tagMatch[1]!.toUpperCase()) {
    return false;
  }
  const idMatch = remaining.match(/#([a-z0-9_-]+)/i);
  if (idMatch && el.getAttribute('id') !== idMatch[1]) {
    return false;
  }
  const attrMatches = remaining.matchAll(
    /\[([a-z0-9_-]+)(?:(\^?=)"([^"]*)")?\]/gi
  );
  for (const m of attrMatches) {
    const attrName = m[1]!;
    const op = m[2];
    const expected = m[3];
    const actual = el.getAttribute(attrName);
    if (actual === null) return false;
    if (op === '=' && actual !== expected) return false;
    if (op === '^=' && (!expected || !actual.startsWith(expected)))
      return false;
  }
  return true;
}

describe('LazyDealFinderWorkspace facade interaction capture, replay & window triggers', () => {
  it('captures show-more idempotently (boolean), defers click past mount effects, and never clobbers focus shift', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const facadeRoot = makeMockElement('div', {
      attrs: { 'data-deals-facade': 'true' },
    });
    const showMoreBtn = makeMockElement('button', {
      attrs: { 'aria-controls': 'rate-ranked-deals' },
      parentElement: facadeRoot,
    });

    const containerListeners = new Map<string, EventListener>();
    const fakeContainer = {
      isConnected: true,
      getAttribute: () => null,
      addEventListener: (type: string, fn: EventListener) => {
        containerListeners.set(type, fn);
      },
      removeEventListener: (type: string) => {
        containerListeners.delete(type);
      },
      querySelector: (sel: string) =>
        sel === '[data-deals-facade="true"]' ? facadeRoot : null,
      querySelectorAll: () => [],
      contains: () => true,
    } as unknown as HTMLElement;

    const pending = createEmptyPendingDealsInteraction();
    let preloads = 0;
    let mounts = 0;
    const pointerStates: boolean[] = [];

    const stop = observeDealsFacadeInteraction(fakeContainer, {
      pending,
      onPreload: () => {
        preloads += 1;
      },
      onMount: () => {
        mounts += 1;
      },
      onPointerDownChange: (active) => {
        pointerStates.push(active);
      },
    });

    // Simulate pointerdown -> click -> retry click while chunk loads
    containerListeners.get('pointerdown')?.({
      target: showMoreBtn,
    } as unknown as Event);
    assert.equal(preloads, 1);
    assert.deepEqual(pointerStates, [true]);

    containerListeners.get('click')?.({
      target: showMoreBtn,
    } as unknown as Event);
    containerListeners.get('click')?.({
      target: showMoreBtn,
    } as unknown as Event);
    assert.equal(pending.showMore, true);
    assert.equal(pending.focusKind, null);
    assert.equal(mounts, 2);
    assert.equal(pointerStates[pointerStates.length - 1], false);
    stop();

    // Replay onto live container: exactly 1 click on live show-more button, no focus override
    const liveShowMore = makeMockElement('button', {
      attrs: { 'aria-controls': 'rate-ranked-deals' },
    });
    const liveContainer = {
      isConnected: true,
      querySelector: (sel: string) =>
        sel === 'button[aria-controls="rate-ranked-deals"]'
          ? liveShowMore
          : null,
      querySelectorAll: () => [],
    } as unknown as HTMLElement;

    const cancel = replayPendingDealsInteraction(liveContainer, pending);
    assert.equal(
      liveShowMore.clicks,
      0,
      'show-more replay must wait for DealFinderWorkspace mount useEffect before setting focusCardIndex'
    );
    t.mock.timers.runAll();
    assert.equal(liveShowMore.clicks, 1);
    assert.equal(liveShowMore.focused, false);
    assert.equal(pending.showMore, false);
    cancel();
  });

  it('captures and replays search typing, budget slider adjustment, sort select, and focus restore', () => {
    const facadeRoot = makeMockElement('div', {
      attrs: { 'data-deals-facade': 'true' },
    });
    const searchInput = makeMockElement('input', {
      type: 'search',
      value: 'iphone 16',
      parentElement: facadeRoot,
    });
    searchInput.selectionStart = 4;
    searchInput.selectionEnd = 9;
    const budgetSlider = makeMockElement('input', {
      type: 'range',
      value: '18000000',
      attrs: { 'data-testid': 'deals-budget-slider' },
      parentElement: facadeRoot,
    });
    const sortSelect = makeMockElement('select', {
      value: 'price_asc',
      parentElement: facadeRoot,
    });

    const containerListeners = new Map<string, EventListener>();
    const fakeContainer = {
      isConnected: true,
      getAttribute: () => null,
      addEventListener: (type: string, fn: EventListener) => {
        containerListeners.set(type, fn);
      },
      removeEventListener: (type: string) => {
        containerListeners.delete(type);
      },
      querySelector: (sel: string) =>
        sel === '[data-deals-facade="true"]' ? facadeRoot : null,
      querySelectorAll: () => [],
      contains: () => true,
    } as unknown as HTMLElement;

    const pending = createEmptyPendingDealsInteraction();
    let mounts = 0;
    const stop = observeDealsFacadeInteraction(fakeContainer, {
      pending,
      onPreload: () => {},
      onMount: () => {
        mounts += 1;
      },
    });

    containerListeners.get('input')?.({
      target: budgetSlider,
    } as unknown as Event);
    containerListeners.get('change')?.({
      target: sortSelect,
    } as unknown as Event);
    containerListeners.get('input')?.({
      target: searchInput,
    } as unknown as Event);

    assert.equal(pending.budgetVnd, 18_000_000);
    assert.equal(pending.sortBy, 'price_asc');
    assert.equal(pending.searchQuery, 'iphone 16');
    assert.equal(pending.selectionStart, 4);
    assert.equal(pending.selectionEnd, 9);
    assert.equal(pending.focusKind, 'search');
    assert.equal(mounts, 3);
    stop();

    const liveSearch = makeMockElement('input', { type: 'search', value: '' });
    const liveSlider = makeMockElement('input', {
      type: 'range',
      value: '65000000',
      attrs: { 'data-testid': 'deals-budget-slider' },
    });
    const liveSelect = makeMockElement('select', { value: 'best_value' });
    const liveContainer = {
      isConnected: true,
      querySelector: (sel: string) => {
        if (sel === 'input[type="search"]') return liveSearch;
        if (sel === '[data-testid="deals-budget-slider"]') return liveSlider;
        if (sel === 'select') return liveSelect;
        return null;
      },
      querySelectorAll: () => [],
    } as unknown as HTMLElement;

    const origDocument = globalThis.document;
    try {
      (globalThis as Record<string, unknown>).document = {
        activeElement: null,
        body: {},
        documentElement: {},
      };
      const cancel = replayPendingDealsInteraction(liveContainer, pending);
      assert.equal(liveSearch.value, 'iphone 16');
      assert.deepEqual(liveSearch.dispatchedEvents, ['input']);
      assert.equal(liveSearch.focused, true);
      assert.deepEqual(liveSearch.selectionCalls, [[4, 9]]);

      assert.equal(liveSlider.value, '18000000');
      assert.deepEqual(liveSlider.dispatchedEvents, ['input', 'change']);

      assert.equal(liveSelect.value, 'price_asc');
      assert.deepEqual(liveSelect.dispatchedEvents, ['change']);
      cancel();
    } finally {
      (globalThis as Record<string, unknown>).document = origDocument;
    }
  });

  it('ignores <a href> navigation clicks and live non-facade clicks', () => {
    const facadeRoot = makeMockElement('div', {
      attrs: { 'data-deals-facade': 'true' },
    });
    const productLink = makeMockElement('a', {
      attrs: { href: '/smartphones/sample-device-1' },
      parentElement: facadeRoot,
    });
    const liveBtn = makeMockElement('button', {
      attrs: { 'aria-controls': 'rate-ranked-deals' },
    });

    let hasFacade = true;
    const containerListeners = new Map<string, EventListener>();
    const fakeContainer = {
      isConnected: true,
      getAttribute: () => null,
      addEventListener: (type: string, fn: EventListener) => {
        containerListeners.set(type, fn);
      },
      removeEventListener: (type: string) => {
        containerListeners.delete(type);
      },
      querySelector: (sel: string) => {
        if (sel === '[data-deals-facade="true"]') {
          return hasFacade ? facadeRoot : null;
        }
        if (sel === '#rate-ranked-deals') {
          return hasFacade ? null : liveBtn;
        }
        return null;
      },
      querySelectorAll: () => [],
      contains: () => true,
    } as unknown as HTMLElement;

    const pending = createEmptyPendingDealsInteraction();
    let preloads = 0;
    let mounts = 0;
    const stop = observeDealsFacadeInteraction(fakeContainer, {
      pending,
      onPreload: () => {
        preloads += 1;
      },
      onMount: () => {
        mounts += 1;
      },
    });

    // Clicking a navigation link must NOT hydrate or preload
    containerListeners.get('pointerdown')?.({
      target: productLink,
    } as unknown as Event);
    containerListeners.get('click')?.({
      target: productLink,
    } as unknown as Event);
    assert.equal(preloads, 0);
    assert.equal(mounts, 0);

    // Once live workspace commits (no data-deals-facade), clicks must be ignored
    hasFacade = false;
    containerListeners.get('click')?.({
      target: liveBtn,
    } as unknown as Event);
    assert.equal(pending.showMore, false);
    assert.equal(mounts, 0);
    stop();
  });

  it('captures and replays chips, pills, export triggers, and card quick toggles', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const facadeRoot = makeMockElement('div', {
      attrs: { 'data-deals-facade': 'true' },
    });
    const catGroup = makeMockElement('div', {
      attrs: { 'data-testid': 'deals-category-group' },
      parentElement: facadeRoot,
    });
    const catPill = makeMockElement('button', {
      attrs: { 'data-facade-category-index': '2' },
      parentElement: catGroup,
    });
    const campaignChip = makeMockElement('button', {
      attrs: { 'data-testid': 'deals-campaign-chip-genuine_sale_drops' },
      parentElement: facadeRoot,
    });
    const radarChip = makeMockElement('button', {
      attrs: { 'data-testid': 'radar-store-chip-shopee' },
      parentElement: facadeRoot,
    });
    const watchlistBtn = makeMockElement('button', {
      attrs: {
        'data-facade-card-rank': '1',
        'data-facade-card-action': 'watchlist',
      },
      parentElement: facadeRoot,
    });
    const compareBtn = makeMockElement('button', {
      attrs: {
        'data-facade-card-rank': '1',
        'data-facade-card-action': 'compare',
      },
      parentElement: facadeRoot,
    });

    const containerListeners = new Map<string, EventListener>();
    const fakeContainer = {
      isConnected: true,
      getAttribute: () => null,
      addEventListener: (type: string, fn: EventListener) => {
        containerListeners.set(type, fn);
      },
      removeEventListener: (type: string) => {
        containerListeners.delete(type);
      },
      querySelector: (sel: string) =>
        sel === '[data-deals-facade="true"]' ? facadeRoot : null,
      querySelectorAll: () => [],
      contains: () => true,
    } as unknown as HTMLElement;

    const pending = createEmptyPendingDealsInteraction();
    const stop = observeDealsFacadeInteraction(fakeContainer, {
      pending,
      onPreload: () => {},
      onMount: () => {},
    });

    containerListeners.get('click')?.({ target: catPill } as unknown as Event);
    containerListeners.get('click')?.({
      target: campaignChip,
    } as unknown as Event);
    containerListeners.get('click')?.({
      target: radarChip,
    } as unknown as Event);
    containerListeners.get('click')?.({
      target: watchlistBtn,
    } as unknown as Event);
    containerListeners.get('click')?.({
      target: compareBtn,
    } as unknown as Event);
    stop();

    const liveCatPills = [
      makeMockElement('button'),
      makeMockElement('button'),
      makeMockElement('button'),
    ];
    const liveCampaign = makeMockElement('button');
    const liveRadar = makeMockElement('button');
    const liveCardWatchlist = makeMockElement('button');
    const liveCardCompare = makeMockElement('button');
    const liveCard1 = makeMockElement('div');
    liveCard1.querySelectorAll = () => [liveCardWatchlist, liveCardCompare];

    const liveContainer = {
      isConnected: true,
      querySelector: (sel: string) => {
        if (sel === '[data-testid="deals-campaign-chip-genuine_sale_drops"]') {
          return liveCampaign;
        }
        if (sel === '[data-testid="radar-store-chip-shopee"]') {
          return liveRadar;
        }
        if (sel === '[data-testid="deals-ranked-card-1"]') {
          return liveCard1;
        }
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (
          sel ===
          '[data-testid="deals-category-group"] button:not([data-testid="deals-categories-toggle"])'
        ) {
          return liveCatPills;
        }
        return [];
      },
    } as unknown as HTMLElement;

    const cancel = replayPendingDealsInteraction(liveContainer, pending);
    // Flush queued macrotasks deterministically
    t.mock.timers.runAll();

    assert.equal(liveCatPills[2]!.clicks, 1);
    assert.equal(liveCampaign.clicks, 1);
    assert.equal(liveRadar.clicks, 1);
    assert.equal(liveCardWatchlist.clicks, 1);
    assert.equal(liveCardCompare.clicks, 1);
    cancel();
  });

  it('observes popstate (only with deals params) and beforeprint triggers', () => {
    const origWindow = globalThis.window;
    try {
      const listeners = new Map<string, Set<EventListener>>();
      let currentSearch = '';
      (globalThis as Record<string, unknown>).window = {
        location: {
          get search() {
            return currentSearch;
          },
        },
        addEventListener: (type: string, fn: EventListener) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: EventListener) => {
          listeners.get(type)?.delete(fn);
        },
      };

      let popMounts = 0;
      const stopPop = observePopStateMount(() => {
        popMounts += 1;
      });
      currentSearch = '?utm_source=email';
      for (const fn of listeners.get('popstate') ?? [])
        fn(new Event('popstate'));
      assert.equal(popMounts, 0);

      currentSearch = '?cat=laptops&page=2';
      for (const fn of listeners.get('popstate') ?? [])
        fn(new Event('popstate'));
      assert.equal(popMounts, 1);
      stopPop();

      let printMounts = 0;
      const stopPrint = observeBeforePrintMount(() => {
        printMounts += 1;
      });
      for (const fn of listeners.get('beforeprint') ?? [])
        fn(new Event('beforeprint'));
      assert.equal(printMounts, 1);
      stopPrint();
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  });

  it('preserves keyboard focus on show-more, card actions, and empty-reset; preloads <select> click without mounting; clamps budget floor; defers export/card clicks past layout', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const facadeRoot = makeMockElement('div', {
      attrs: { 'data-deals-facade': 'true' },
    });
    const showMoreBtn = makeMockElement('button', {
      attrs: { 'aria-controls': 'rate-ranked-deals' },
      parentElement: facadeRoot,
    });
    const watchlistBtn = makeMockElement('button', {
      attrs: {
        'data-facade-card-rank': '2',
        'data-facade-card-action': 'watchlist',
      },
      parentElement: facadeRoot,
    });
    const emptyResetBtn = makeMockElement('button', {
      attrs: { 'data-facade-empty-reset': 'true' },
      parentElement: facadeRoot,
    });
    const sortSelect = makeMockElement('select', {
      value: 'best_value',
      parentElement: facadeRoot,
    });
    const lowSlider = makeMockElement('input', {
      type: 'range',
      value: '1000000',
      attrs: { 'data-testid': 'deals-budget-slider' },
      parentElement: facadeRoot,
    });

    const containerListeners = new Map<string, EventListener>();
    const fakeContainer = {
      isConnected: true,
      getAttribute: () => null,
      addEventListener: (type: string, fn: EventListener) => {
        containerListeners.set(type, fn);
      },
      removeEventListener: (type: string) => {
        containerListeners.delete(type);
      },
      querySelector: (sel: string) =>
        sel === '[data-deals-facade="true"]' ? facadeRoot : null,
      querySelectorAll: () => [],
      contains: () => true,
    } as unknown as HTMLElement;

    const pending = createEmptyPendingDealsInteraction();
    let preloads = 0;
    let mounts = 0;
    const stop = observeDealsFacadeInteraction(fakeContainer, {
      pending,
      onPreload: () => {
        preloads += 1;
      },
      onMount: () => {
        mounts += 1;
      },
    });

    // Clicking <select> preloads without mounting mid-picker
    containerListeners.get('click')?.({
      target: sortSelect,
    } as unknown as Event);
    assert.equal(preloads, 1);
    assert.equal(mounts, 0);

    // Budget slider clamps to DEALS_MIN_BUDGET_VND (5_000_000)
    containerListeners.get('input')?.({
      target: lowSlider,
    } as unknown as Event);
    assert.equal(pending.budgetVnd, 5_000_000);
    assert.equal(mounts, 1);

    // Keyboard focusin on show-more, card-action, empty-reset captures focusKind
    const origDocument = globalThis.document;
    try {
      (globalThis as Record<string, unknown>).document = {
        activeElement: null,
        body: {},
        documentElement: {},
      };

      // 1. Focus show-more (no click) -> restores focus on live show-more
      Object.assign(pending, createEmptyPendingDealsInteraction());
      containerListeners.get('focusin')?.({
        target: showMoreBtn,
      } as unknown as Event);
      assert.equal(pending.focusKind, 'show-more');
      const liveShowMore = makeMockElement('button');
      const cancel1 = replayPendingDealsInteraction(
        {
          isConnected: true,
          querySelector: (sel: string) =>
            sel === 'button[aria-controls="rate-ranked-deals"]'
              ? liveShowMore
              : null,
          querySelectorAll: () => [],
        } as unknown as HTMLElement,
        pending
      );
      assert.equal(liveShowMore.focused, true);
      cancel1();

      // 2. Focus card-action (no click) -> restores focus on live watchlist btn
      Object.assign(pending, createEmptyPendingDealsInteraction());
      containerListeners.get('focusin')?.({
        target: watchlistBtn,
      } as unknown as Event);
      assert.equal(pending.focusKind, 'card-action');
      assert.equal(pending.focusKey, '2:watchlist');
      const liveCard2Watchlist = makeMockElement('button');
      const liveCard2 = makeMockElement('div');
      liveCard2.querySelectorAll = () => [liveCard2Watchlist];
      const cancel2 = replayPendingDealsInteraction(
        {
          isConnected: true,
          querySelector: (sel: string) =>
            sel === '[data-testid="deals-ranked-card-2"]' ? liveCard2 : null,
          querySelectorAll: () => [],
        } as unknown as HTMLElement,
        pending
      );
      assert.equal(liveCard2Watchlist.focused, true);
      cancel2();

      // 3. Focus empty-reset (no click) -> restores focus on live empty-reset btn
      Object.assign(pending, createEmptyPendingDealsInteraction());
      containerListeners.get('focusin')?.({
        target: emptyResetBtn,
      } as unknown as Event);
      assert.equal(pending.focusKind, 'empty-reset');
      const liveResetBtn = makeMockElement('button');
      const liveEmptyCard = makeMockElement('div');
      liveEmptyCard.querySelector = (sel: string) =>
        sel === 'button' ? liveResetBtn : null;
      const cancel3 = replayPendingDealsInteraction(
        {
          isConnected: true,
          querySelector: () => null,
          querySelectorAll: (sel: string) =>
            sel === '.rate-card' ? [liveEmptyCard] : [],
        } as unknown as HTMLElement,
        pending
      );
      assert.equal(liveResetBtn.focused, true);
      cancel3();
    } finally {
      (globalThis as Record<string, unknown>).document = origDocument;
      stop();
    }
  });

  it('captures and replays radar-store-filter summary toggle/focus, clear-filters, and active-filter chips (#6936)', async () => {
    const facadeSrc = readFileSync(facadePath, 'utf8');
    const clearBtnMatch = facadeSrc.match(
      /<Button[\s\S]*?data-testid="deals-clear-filters-btn"[\s\S]*?>/
    );
    assert.ok(clearBtnMatch, 'facade must render deals-clear-filters-btn');
    assert.equal(
      clearBtnMatch[0].includes('data-facade-empty-reset'),
      false,
      'deals-clear-filters-btn must not reuse data-facade-empty-reset'
    );

    const facadeRoot = makeMockElement('div', {
      attrs: { 'data-deals-facade': 'true' },
    });
    const detailsEl = makeMockElement('details', {
      attrs: { 'data-testid': 'radar-store-filter-details' },
      parentElement: facadeRoot,
    });
    const summaryEl = makeMockElement('summary', {
      attrs: { 'data-testid': 'radar-store-filter-summary' },
      parentElement: detailsEl,
    });
    const clearBtn = makeMockElement('button', {
      attrs: { 'data-testid': 'deals-clear-filters-btn' },
      parentElement: facadeRoot,
    });
    const catChip = makeMockElement('button', {
      attrs: { 'data-testid': 'deals-active-filter-cat' },
      parentElement: facadeRoot,
    });

    const listeners = new Map<string, EventListener>();
    const container = makeMockElement('div');
    Object.assign(container, {
      addEventListener(type: string, fn: EventListener) {
        listeners.set(type, fn);
      },
      removeEventListener(type: string) {
        listeners.delete(type);
      },
      querySelector(sel: string) {
        if (sel === '[data-deals-facade="true"]') return facadeRoot;
        return null;
      },
      querySelectorAll() {
        return [];
      },
    });

    const pending = createEmptyPendingDealsInteraction();
    let mounts = 0;
    const stop = observeDealsFacadeInteraction(
      container as unknown as HTMLElement,
      {
        pending,
        onPreload: () => {},
        onMount: () => {
          mounts += 1;
        },
      }
    );

    const origDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      body: { isConnected: true },
      documentElement: { isConnected: true },
      activeElement: null,
    };

    try {
      // 1. Clicking closed summary captures openRadarStoreFilter=true & restores focus
      listeners.get('click')?.({
        target: summaryEl,
        defaultPrevented: false,
      } as unknown as Event);
      assert.equal(mounts, 1);
      assert.equal(pending.openRadarStoreFilter, true);
      assert.equal(pending.focusKind, 'radar-store-summary');

      const liveDetails = makeMockElement('details', {
        attrs: { 'data-testid': 'radar-store-filter-details' },
      });
      const liveSummary = makeMockElement('summary', {
        attrs: { 'data-testid': 'radar-store-filter-summary' },
      });
      const cancelSummary = replayPendingDealsInteraction(
        {
          isConnected: true,
          querySelector(sel: string) {
            if (sel === '[data-testid="radar-store-filter-details"]') {
              return liveDetails;
            }
            if (sel === '[data-testid="radar-store-filter-summary"]') {
              return liveSummary;
            }
            return null;
          },
          querySelectorAll: () => [],
        } as unknown as HTMLElement,
        pending
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(liveSummary.clicks, 1);
      assert.equal(liveSummary.focused, true);
      cancelSummary();

      // 2. Clear filters works even when #rate-ranked-deals is present
      Object.assign(pending, createEmptyPendingDealsInteraction());
      listeners.get('click')?.({ target: clearBtn } as unknown as Event);
      assert.equal(pending.clearAllFilters, true);
      assert.equal(pending.emptyReset, false);

      const liveClearBtn = makeMockElement('button');
      const cancelClear = replayPendingDealsInteraction(
        {
          isConnected: true,
          querySelector(sel: string) {
            if (sel === '#rate-ranked-deals') return makeMockElement('div');
            if (sel === '[data-testid="deals-clear-filters-btn"]') {
              return liveClearBtn;
            }
            return null;
          },
          querySelectorAll: () => [],
        } as unknown as HTMLElement,
        pending
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(liveClearBtn.clicks, 1);
      cancelClear();

      // 3. Active filter chip click replays onto the matching live chip
      Object.assign(pending, createEmptyPendingDealsInteraction());
      listeners.get('click')?.({ target: catChip } as unknown as Event);
      assert.equal(pending.activeFilterChipTestId, 'deals-active-filter-cat');

      const liveCatChip = makeMockElement('button');
      const cancelChip = replayPendingDealsInteraction(
        {
          isConnected: true,
          querySelector(sel: string) {
            if (sel === '[data-testid="deals-active-filter-cat"]') {
              return liveCatChip;
            }
            return null;
          },
          querySelectorAll: () => [],
        } as unknown as HTMLElement,
        pending
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(liveCatChip.clicks, 1);
      cancelChip();
    } finally {
      (globalThis as Record<string, unknown>).document = origDocument;
      stop();
    }
  });
});
