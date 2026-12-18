import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import type {
  MasterProduct,
  UrlInspectionResult,
} from '../../../lib/rate-domain';
import type { WatchlistItem } from '../watchlist-store';
import AssistantSidebar from '../../assistant/AssistantSidebar';
import ApiPlaygroundClient from '../../developers/ApiPlaygroundClient';
import DeepInspectSsrFacade from '../../inspect/DeepInspectSsrFacade';
import DeepInspectWorkspace from '../../inspect/DeepInspectWorkspace';
import ShoppingIntentPanel from '../ShoppingIntentPanel';
import WatchlistComboOptimizer from '../WatchlistComboOptimizer';
import WatchlistWorkspace from '../WatchlistWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const thisTestPath = fileURLToPath(import.meta.url);

const TOUCHED_FILES = [
  'components/watchlist/WatchlistWorkspace.tsx',
  'components/watchlist/ShoppingIntentPanel.tsx',
  'components/watchlist/WatchlistComboOptimizer.tsx',
  'components/inspect/DeepInspectWorkspace.tsx',
  'components/inspect/DeepInspectSsrFacade.tsx',
  'components/developers/ApiPlaygroundClient.tsx',
  'components/assistant/AssistantSidebar.tsx',
  'components/assistant/AssistantSidebar.module.css',
] as const;

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];
const FULL_MESSAGES: Readonly<Record<Locale, Record<string, unknown>>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(locale: Locale, element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale,
        timeZone: 'Asia/Ho_Chi_Minh',
        messages: FULL_MESSAGES[locale],
      },
      element
    )
  );
}

function makeCatalogProducts(): MasterProduct[] {
  return [
    {
      id: 'mp-wave-g-1',
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      model_key: 'phone-1',
      category_id: 'cat-smartphones',
      min_price: 28_990_000,
      max_price: 31_990_000,
      merchant_count: 5,
      rating_score: 4.8,
      user_rating_weighted: 4.8,
      authentic_review_count: 142,
      total_reviews: 150,
      expert_rating: 9.2,
      specs: { chip: 'A18 Pro', ram: '8GB', storage: '256GB' },
      metadata: { category_slug: 'smartphones' },
    } as unknown as MasterProduct,
    {
      id: 'mp-wave-g-2',
      slug: 'galaxy-s25-ultra-256gb',
      name: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      model_key: 'phone-2',
      category_id: 'cat-smartphones',
      min_price: 26_490_000,
      max_price: 29_990_000,
      merchant_count: 4,
      rating_score: 4.7,
      user_rating_weighted: 4.7,
      authentic_review_count: 98,
      total_reviews: 104,
      expert_rating: 9.0,
      specs: { chip: 'Snapdragon 8 Elite', ram: '12GB', storage: '256GB' },
      metadata: { category_slug: 'smartphones' },
    } as unknown as MasterProduct,
  ];
}

function makeWatchlistItems(): WatchlistItem[] {
  return [
    {
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categoryPath: '/smartphones',
      thumbnail: 'https://cdn.rate.vn/images/iphone-16-pro-max.webp',
      priceWhenAdded: 30_990_000,
      targetPrice: 29_500_000,
      addedAt: '2026-12-10T08:00:00Z',
    },
    {
      slug: 'galaxy-s25-ultra-256gb',
      name: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      categoryPath: '/smartphones',
      thumbnail: 'https://cdn.rate.vn/images/galaxy-s25-ultra.webp',
      priceWhenAdded: 28_490_000,
      targetPrice: 25_000_000,
      addedAt: '2026-12-11T08:00:00Z',
    },
  ];
}

function makeInspectionResult(): UrlInspectionResult {
  const nowIso = '2026-12-15T09:00:00Z';
  const merchantProfile = {
    id: 'merchant-wave-g-1',
    name: 'Tiki Trading',
    platform: 'tiki',
    platform_shop_id: 'tiki-trading-01',
    slug: 'tiki-trading',
    url: 'https://tiki.vn/cua-hang/tiki-trading',
    is_official: true,
    trust_score: 94,
    rating_star: 4.9,
    logo_url: 'https://cdn.rate.vn/logos/tiki-trading.webp',
    dosafe_risk_score: 12,
    dosafe_risk_known: true,
    review_risk_score: 18,
    risk_score: 18,
    review_risk_breakdown: {
      total_reviews: 200,
      authentic_reviews: 182,
      suspicious_reviews: 12,
      fake_reviews: 6,
    },
    updated_at: nowIso,
  };
  const offer = {
    id: 'offer-wave-g-1',
    platform: 'tiki',
    title: 'iPhone 16 Pro Max 256GB VN/A',
    url: 'https://tiki.vn/iphone-16-pro-max-p123.html',
    price_current: 28_990_000,
    price_original: 34_990_000,
    stock: 15,
    availability: 'in_stock',
    rating_star: 4.8,
    rating_count: 420,
    updated_at: nowIso,
    merchant: merchantProfile,
  };
  return {
    query: 'https://tiki.vn/iphone-16-pro-max-p123.html',
    matchedType: 'product_listing',
    parsedUrl: {
      raw: 'https://tiki.vn/iphone-16-pro-max-p123.html',
      normalized: 'https://tiki.vn/iphone-16-pro-max-p123.html',
      isUrl: true,
      platform: 'tiki',
      host: 'tiki.vn',
      productId: '123',
      shopId: 'tiki-trading-01',
      keyword: null,
    },
    matchedOffer: offer,
    masterProduct: makeCatalogProducts()[0],
    merchantProfile,
    allOffers: [offer],
    discountAnalysis: {
      product_id: 'offer-wave-g-1',
      merchant_name: 'Tiki Trading',
      platform: 'tiki',
      verdict: 'genuine_deal',
      badge_label: 'Genuine discount',
      explanation: 'Verified genuine price drop against 30-day median.',
      price_current: 28_990_000,
      price_original: 34_990_000,
      claimed_discount_pct: 17,
      real_discount_vs_median_pct: 12,
      historical_min_price: 28_490_000,
      historical_max_price: 34_990_000,
      historical_median_price: 32_990_000,
      observation_count: 18,
    },
    reviewSummary: {
      total_analyzed: 200,
      authentic_pct: 91,
      suspicious_pct: 6,
      fake_pct: 3,
      ai_summary: 'Verified buyer reviews highlight battery endurance.',
    },
  } as unknown as UrlInspectionResult;
}

describe('Modern Web UI/UX Wave G (DOS/Rate#4260) static & CSS guards', () => {
  it('maintains strict zero em-dash and en-dash hygiene across all Wave G files', () => {
    const paths = [
      ...TOUCHED_FILES.map((rel) => join(webSrcDir, rel)),
      thisTestPath,
    ];
    for (const filePath of paths) {
      const src = readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `Em-dash or en-dash found in ${filePath}`
      );
    }
  });

  it('adds zero new CSS Module files in watchlist, inspect, or developers directories', () => {
    for (const dir of [
      'components/watchlist',
      'components/inspect',
      'components/developers',
    ]) {
      const files = readdirSync(join(webSrcDir, dir));
      const cssModules = files.filter((f) => f.endsWith('.module.css'));
      assert.deepEqual(
        cssModules,
        [],
        `Unexpected CSS Module(s) in ${dir}: ${cssModules.join(', ')}`
      );
    }
  });

  it('never applies rounded-full onto Button components on Watchlist, Inspect, or Developers surfaces', () => {
    const tsxFiles = TOUCHED_FILES.filter(
      (f) => f.endsWith('.tsx') && !f.includes('AssistantSidebar')
    );
    for (const rel of tsxFiles) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /<Button[^>]*rounded-full/,
        `Button with rounded-full breaks 8px button radius contract in ${rel}`
      );
    }
  });

  it('polishes AssistantSidebar.module.css with 44px touch targets, coarse-pointer guard, mobile scroll-snap, overscroll containment, focus-visible, and reduced motion', () => {
    const css = readFileSync(
      join(webSrcDir, 'components/assistant/AssistantSidebar.module.css'),
      'utf8'
    );

    assert.match(css, /overscroll-behavior:\s*contain;/);
    assert.match(
      css,
      /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*scroll-snap-type:\s*x proximity;[\s\S]*scroll-snap-align:\s*start;/
    );
    assert.match(
      css,
      /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*min-height:\s*44px;/
    );
    assert.match(
      css,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*transition:\s*none;/
    );
    assert.match(css, /:focus-visible\s*\{[^}]*var\(--rate-focus-ring\)/);
  });
});

describe('Modern Web UI/UX Wave G SSR ergonomics & Inspect facade parity', () => {
  it('renders WatchlistWorkspace with mobile scroll-snap filter bar, 44px touch targets, focus rings, and 5-star ratings', () => {
    for (const locale of LOCALES) {
      const html = renderWithIntl(
        locale,
        React.createElement(WatchlistWorkspace, {
          catalogProducts: makeCatalogProducts(),
          locale,
          initialItems: makeWatchlistItems(),
        })
      );

      assert.match(html, /data-testid="watchlist-controls-bar"/);
      assert.match(html, /snap-x snap-proximity/);
      assert.match(html, /shrink-0 snap-start/);
      assert.match(html, /min-h-11/);
      assert.match(html, /focus-visible:outline-focus-ring/);
      assert.match(html, /motion-reduce:transition-none/);
      assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
      assert.doesNotMatch(html, /thang 10/i);
    }
  });

  it('renders ShoppingIntentPanel with horizontal scroll-snap presets, chips, toggles, and 44px touch ergonomics', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(ShoppingIntentPanel, {
        locale: 'en',
        initialQuery: 'laptop 16gb ram under 20 million',
        initialCriteria: {
          categorySlug: 'laptops',
          brands: [],
          maxPriceVnd: 20_000_000,
          minPriceVnd: null,
          minRamGb: 16,
          minStorageGb: 512,
          trustedMerchantsOnly: true,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: ['laptop'],
        },
        initialSummaryChips: [
          { key: 'maxPriceVnd', kind: 'budget', label: '<= 20M VND' },
          { key: 'minRamGb', kind: 'ram', label: '16GB+ RAM' },
        ],
      })
    );

    assert.match(html, /data-testid="shopping-intent-presets"/);
    assert.match(html, /data-testid="shopping-intent-chips"/);
    assert.match(html, /data-testid="shopping-intent-toggles"/);
    assert.match(html, /snap-x snap-proximity/);
    assert.match(html, /min-h-11 min-w-11/);
    assert.match(html, /focus-visible:outline-focus-ring/);
    assert.match(html, /motion-reduce:transition-none/);
    assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
  });

  it('renders WatchlistComboOptimizer with scroll-snap strips, 44px controls, and focus-visible inputs', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(WatchlistComboOptimizer, {
        watchedItems: makeWatchlistItems(),
        catalogProducts: makeCatalogProducts(),
        locale: 'en',
        initialSelectedSlugs: [
          'iphone-16-pro-max-256gb',
          'galaxy-s25-ultra-256gb',
        ],
      })
    );

    assert.match(html, /data-testid="combo-selected-chips"/);
    assert.match(html, /snap-x snap-proximity/);
    assert.match(html, /min-h-11/);
    assert.match(html, /focus-visible:outline-focus-ring/);
    assert.match(html, /motion-reduce:transition-none/);
    assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
  });

  it('keeps DeepInspectSsrFacade and DeepInspectWorkspace in structural parity across vi, en, and cs', () => {
    const initialInspection = makeInspectionResult();
    const initialQuery = initialInspection.query;

    for (const locale of LOCALES) {
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(DeepInspectSsrFacade, {
          initialInspection,
          initialQuery,
          locale,
        })
      );
      const clientHtml = renderWithIntl(
        locale,
        React.createElement(DeepInspectWorkspace, {
          initialInspection,
          initialQuery,
        })
      );

      for (const html of [facadeHtml, clientHtml]) {
        assert.match(html, /class="rate-export-menu ml-auto"/);
        assert.match(html, /snap-x snap-proximity/);
        assert.match(html, /shrink-0 snap-start/);
        assert.match(html, /role="progressbar"/);
        assert.match(html, /aria-valuemin="0"/);
        assert.match(html, /aria-valuemax="100"/);
        assert.match(html, /aria-valuenow="12"/);
        assert.match(html, /aria-valuenow="18"/);
        assert.match(html, /transition-\[width\] duration-200/);
        assert.match(html, /motion-reduce:transition-none/);
        assert.match(html, /focus-visible:outline-focus-ring/);
        assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
        assert.doesNotMatch(html, /thang 10/i);
      }
    }
  });

  it('renders ApiPlaygroundClient with scroll-snap preset & snippet strips, 44px mobile controls, and focus rings', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(ApiPlaygroundClient, {
        initialMethod: 'GET',
        initialPath: '/api/v1/rate/products?limit=3',
      })
    );

    assert.match(html, /data-testid="copy-api-share-link-btn"/);
    assert.match(html, /data-testid="playground-code-snippet"/);
    assert.match(html, /snap-x snap-proximity/);
    assert.match(html, /shrink-0 snap-start/);
    assert.match(html, /min-h-11/);
    assert.match(html, /focus-visible:outline-focus-ring/);
    assert.match(html, /motion-reduce:transition-none/);
    assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
  });

  it('renders AssistantSidebar with grouped quick prompts, log region, and intent controls', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => undefined,
        initialContext: {
          pageType: 'home',
          pathname: '/',
          locale: 'en',
        },
        initialMessages: [],
      })
    );

    assert.match(html, /data-testid="assistant-sidebar"/);
    assert.match(html, /role="log"/);
    assert.match(html, /aria-live="polite"/);
    assert.match(html, /data-testid="assistant-quick-prompts"/);
    assert.match(html, /role="group"/);
    assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);

    const intentHtml = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => undefined,
        initialContext: {
          pageType: 'home',
          pathname: '/',
          locale: 'en',
        },
        initialMessages: [
          {
            id: 'u-1',
            role: 'user',
            content: 'laptop 16GB RAM under 20 million',
          },
        ],
        initialIntentPreviewOpen: true,
        initialIntentPreview: {
          query: 'laptop 16GB RAM under 20 million',
          criteria: {
            categorySlug: 'laptops',
            brands: [],
            maxPriceVnd: 20_000_000,
            minPriceVnd: null,
            minRamGb: 16,
            minStorageGb: null,
            trustedMerchantsOnly: true,
            genuineDealsOnly: false,
            minStars5: null,
            keywords: ['laptop'],
          },
          summaryChips: [
            { key: 'maxPriceVnd', kind: 'budget', label: '<= 20M VND' },
          ],
        },
      })
    );

    assert.match(intentHtml, /data-testid="assistant-intent-controls"/);
    assert.match(intentHtml, /role="group"/);
    assert.doesNotMatch(intentHtml, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
  });
});
