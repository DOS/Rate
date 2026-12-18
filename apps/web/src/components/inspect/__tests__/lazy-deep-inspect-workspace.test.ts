import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { pickClientMessages } from '@/lib/client-messages';
import { SAMPLE_AUDIT_URLS } from '@/lib/inspect-samples';
import type { UrlInspectionResult } from '@/lib/rate-domain';
import DeepInspectSsrFacade from '../DeepInspectSsrFacade';
import LazyDeepInspectWorkspace, {
  InspectErrorBoundary,
  createEmptyPendingInspectInteraction,
  detectInspectFacadeControl,
  hasActiveInitialInspectQuery,
  hasActiveInspectSearchParams,
  observeInspectBeforePrintMount,
  observeInspectFacadeInteraction,
  observeInspectPopStateMount,
  replayPendingInspectInteraction,
} from '../LazyDeepInspectWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');
const facadePath = join(
  webSrcDir,
  'components/inspect/DeepInspectSsrFacade.tsx'
);
const lazyLoaderPath = join(
  webSrcDir,
  'components/inspect/LazyDeepInspectWorkspace.tsx'
);
const workspacePath = join(
  webSrcDir,
  'components/inspect/DeepInspectWorkspace.tsx'
);
const inspectPagePath = join(webSrcDir, 'app/[locale]/inspect/page.tsx');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const RAW_MESSAGES = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  cs: JSON.parse(readFileSync(join(localesDir, 'cs.json'), 'utf8')) as Record<
    string,
    unknown
  >,
} as const;

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeRichInspection(): UrlInspectionResult {
  const nowIso = '2026-12-14T12:00:00Z';
  const offerCurrent = {
    id: 'offer-tiki-1',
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
    merchant: {
      id: 'merchant-tiki-official',
      name: 'Tiki Trading',
      platform: 'tiki',
      is_official: true,
      trust_score: 94,
      rating_star: 4.9,
      logo_url: 'https://cdn.rate.vn/logos/tiki-trading.webp',
      follower_count: 1_250_000,
      location: 'Ho Chi Minh City',
      dosafe_risk_score: 6,
      dosafe_risk_known: true,
      review_risk_score: 8,
      risk_score: 8,
      review_risk_breakdown: {
        total_reviews: 200,
        authentic_reviews: 186,
        suspicious_reviews: 10,
        fake_reviews: 4,
      },
    },
  };

  const offerSecond = {
    id: 'offer-shopee-2',
    platform: 'shopee',
    title: 'iPhone 16 Pro Max 256GB',
    url: 'https://shopee.vn/iphone-16-pro-max-i.123.456',
    price_current: 29_490_000,
    price_original: 34_990_000,
    stock: 12,
    availability: 'in_stock',
    rating_star: 4.9,
    rating_count: 680,
    updated_at: nowIso,
    merchant: {
      id: 'merchant-apple-flagship',
      name: 'Apple Flagship Store',
      platform: 'shopee',
      is_official: true,
      trust_score: 96,
      rating_star: 4.9,
      logo_url: null,
      follower_count: 850_000,
      location: 'Ho Chi Minh City',
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 6,
      risk_score: 6,
    },
  };

  return {
    query: 'iPhone 16 Pro Max',
    matchedType: 'product_listing',
    parsedUrl: {
      raw: 'iPhone 16 Pro Max',
      normalized: 'iphone 16 pro max',
      isUrl: false,
      platform: 'tiki',
      host: null,
      productId: null,
      shopId: null,
      keyword: 'iPhone 16 Pro Max',
    },
    masterProduct: {
      id: 'mp-iphone-16-pro-max',
      slug: 'iphone-16-pro-max',
      name: 'iPhone 16 Pro Max',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple-iphone-16-pro-max',
      entity_type: 'product',
      category: { slug: 'smartphones', name: 'Smartphones' },
      description: 'Flagship smartphone with A18 Pro chip and titanium frame.',
      thumbnail_url: 'https://cdn.rate.vn/products/iphone-16-pro-max.webp',
      expert_rating: 9.2,
      expert_criteria_scores: { overall: 9.2 },
      rating_score: 4.8,
      average_rating: 4.8,
      user_rating_weighted: 4.8,
      total_reviews: 1100,
      authentic_review_count: 1020,
      min_price: 28_990_000,
      max_price: 29_490_000,
      merchant_count: 2,
      images: [],
      colors: [],
      specifications: {},
      key_specs: {
        ram_gb: 8,
        storage_gb: 256,
        battery_mah: 4685,
        screen: '6.9" OLED 120Hz',
        chip: 'Apple A18 Pro',
      },
      status: 'published',
      metadata: { category_slug: 'smartphones' },
    },
    matchedOffer: offerCurrent,
    merchantProfile: {
      id: 'merchant-tiki-official',
      platform: 'tiki',
      platform_shop_id: 'shop-tiki-1',
      name: 'Tiki Trading',
      slug: 'tiki-trading',
      url: 'https://tiki.vn/cua-hang/tiki-trading',
      logo_url: 'https://cdn.rate.vn/logos/tiki-trading.webp',
      is_official: true,
      rating_star: 4.9,
      follower_count: 1_250_000,
      location: 'Ho Chi Minh City',
      dosafe_risk_score: 6,
      dosafe_risk_known: true,
      review_risk_score: 8,
      risk_score: 8,
      trust_score: 94,
      review_risk_breakdown: {
        total_reviews: 200,
        authentic_reviews: 186,
        suspicious_reviews: 10,
        fake_reviews: 4,
      },
      updated_at: nowIso,
    },
    allOffers: [offerCurrent, offerSecond],
    discountAnalysis: {
      product_id: 'offer-tiki-1',
      merchant_name: 'Tiki Trading',
      platform: 'tiki',
      price_current: 28_990_000,
      price_original: 34_990_000,
      claimed_discount_pct: 17,
      real_discount_vs_median_pct: 12,
      historical_min_price: 28_990_000,
      historical_max_price: 34_490_000,
      historical_median_price: 32_990_000,
      observation_count: 18,
      verdict: 'genuine_deal',
      badge_label: 'Genuine discount',
      explanation: 'Below 30-day median',
    },
    radarSignal: {
      verdict: 'genuine_deal',
      currency: 'VND',
      savingsPct: 12,
      fakeMarkupPct: 0,
      spreadPct: 2,
      genuineDeal: {
        id: 'offer-tiki-1',
        verdict: 'genuine_deal',
        verdictBadgeVi: 'Giá giảm thật',
        productSlug: 'iphone-16-pro-max',
        productName: 'iPhone 16 Pro Max',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max',
        imageUrl: null,
        platform: 'tiki',
        merchantId: 'merchant-tiki-official',
        merchantName: 'Tiki Trading',
        isOfficialMall: true,
        merchantRiskScore: 6,
        offerUrl: 'https://tiki.vn/iphone-16-pro-max-p123.html',
        currency: 'VND',
        priceCurrent: 28_990_000,
        priceOriginal: 34_990_000,
        marketMedianPrice: 32_990_000,
        marketMinPrice: 28_990_000,
        marketMaxPrice: 34_490_000,
        savingsVsMedianVnd: 4_000_000,
        savingsVsMedianPct: 12,
        marketOfferCount: 2,
        claimedDiscountPct: 17,
      },
      fakeSaleTrap: null,
      priceSpread: {
        id: 'mp-iphone-16-pro-max',
        productSlug: 'iphone-16-pro-max',
        productName: 'iPhone 16 Pro Max',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max',
        imageUrl: null,
        currency: 'VND',
        platformCount: 2,
        offerCount: 2,
        minPrice: 28_990_000,
        maxPrice: 29_490_000,
        medianPrice: 29_240_000,
        spreadVnd: 500_000,
        spreadPct: 2,
        cheapestPlatform: 'tiki',
        cheapestMerchantName: 'Tiki Trading',
        cheapestOfferUrl: 'https://tiki.vn/iphone-16-pro-max-p123.html',
        priciestPlatform: 'shopee',
        priciestMerchantName: 'Apple Flagship Store',
        explanationVi: 'Tiki thấp hơn Shopee 500.000đ',
      },
    },
    reviewSummary: {
      total_analyzed: 200,
      authentic_pct: 93,
      suspicious_pct: 5,
      fake_pct: 2,
      ai_summary: 'Verified buyer feedback matches real delivery photos.',
    },
    priceHistory: {
      points: [
        {
          product_id: 'offer-tiki-1',
          platform: 'tiki',
          merchant_name: 'Tiki Trading',
          price: 32_990_000,
          original_price: 34_990_000,
          recorded_at: '2026-11-20T00:00:00Z',
        },
        {
          product_id: 'offer-tiki-1',
          platform: 'tiki',
          merchant_name: 'Tiki Trading',
          price: 31_490_000,
          original_price: 34_990_000,
          recorded_at: '2026-12-01T00:00:00Z',
        },
        {
          product_id: 'offer-tiki-1',
          platform: 'tiki',
          merchant_name: 'Tiki Trading',
          price: 28_990_000,
          original_price: 34_990_000,
          recorded_at: nowIso,
        },
      ],
      byOffer: {},
      lowestEverPrice: 28_990_000,
      lowestEverDate: nowIso,
      lowestEverMerchant: 'Tiki Trading',
      highestEverPrice: 32_990_000,
      currentMinPrice: 28_990_000,
      fakeDiscountCount: 0,
      genuineDealCount: 2,
    },
    suggestions: [],
    canonicalHrefs: {
      'mp-iphone-16-pro-max': '/smartphones/iphone-16-pro-max',
    },
  } as unknown as UrlInspectionResult;
}

function makePlaceInspection(): UrlInspectionResult {
  return {
    query: 'Highlands Coffee',
    matchedType: 'product_listing',
    parsedUrl: {
      raw: 'Highlands Coffee',
      normalized: 'highlands coffee',
      isUrl: false,
      platform: null,
      host: null,
      productId: null,
      shopId: null,
      keyword: 'Highlands Coffee',
    },
    masterProduct: {
      id: 'mp-highlands-coffee',
      slug: 'highlands-coffee',
      name: 'Highlands Coffee',
      brand: 'Highlands',
      entity_type: 'place',
      category: { slug: 'places', name: 'Places' },
      description: 'Vietnamese coffee chain.',
      thumbnail_url: null,
      expert_rating: 7.4,
      rating_score: 4.2,
      average_rating: 4.2,
      total_reviews: 340,
      min_price: 0,
      max_price: 0,
      merchant_count: 0,
      images: [],
      colors: [],
      specifications: {},
      key_specs: {},
      status: 'published',
      metadata: { category_slug: 'places' },
    },
    matchedOffer: null,
    merchantProfile: null,
    allOffers: [],
    discountAnalysis: null,
    radarSignal: null,
    reviewSummary: null,
    priceHistory: null,
    suggestions: [],
    canonicalHrefs: {
      'mp-highlands-coffee': '/places/highlands-coffee',
    },
  } as unknown as UrlInspectionResult;
}

function makeNotFoundInspection(): UrlInspectionResult {
  return {
    query: 'unknown-item-xyz',
    matchedType: 'not_found',
    parsedUrl: {
      raw: 'unknown-item-xyz',
      normalized: 'unknown-item-xyz',
      isUrl: false,
      platform: null,
      host: null,
      productId: null,
      shopId: null,
      keyword: 'unknown-item-xyz',
    },
    masterProduct: null,
    matchedOffer: null,
    merchantProfile: null,
    allOffers: [],
    discountAnalysis: null,
    radarSignal: null,
    reviewSummary: null,
    priceHistory: null,
    suggestions: [
      {
        id: 'sug-1',
        slug: 'iphone-16-pro-max',
        name: 'iPhone 16 Pro Max',
        brand: 'Apple',
        category: { slug: 'smartphones', name: 'Smartphones' },
        min_price: 28_990_000,
        metadata: { category_slug: 'smartphones' },
      },
    ],
    canonicalHrefs: {
      'sug-1': '/smartphones/iphone-16-pro-max',
    },
  } as unknown as UrlInspectionResult;
}

function renderFacade(
  locale: 'vi' | 'en' | 'cs',
  props: {
    initialQuery?: string;
    initialInspection?: UrlInspectionResult | null;
  }
): string {
  const messages = pickClientMessages(RAW_MESSAGES[locale], 'inspect');
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(DeepInspectSsrFacade, {
        initialQuery: props.initialQuery,
        initialInspection: props.initialInspection,
        locale,
      })
    )
  );
}

function createMockWindow(search = '') {
  const listeners = new Map<string, Set<EventListener>>();
  const mockWindow = {
    location: { search },
    addEventListener(type: string, listener: EventListener) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return { mockWindow, listeners };
}

interface FakeEl {
  tagName: string;
  attrs: Record<string, string>;
  parentElement: FakeEl | null;
  value?: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  open?: boolean;
  isConnected?: boolean;
  clicked: number;
  focused: number;
  selectionArgs?: [number, number];
  dispatchedEvents: string[];
  getAttribute(name: string): string | null;
  closest(selector: string): FakeEl | null;
  click(): void;
  focus(): void;
  setSelectionRange(start: number, end: number): void;
  dispatchEvent(ev: Event): boolean;
}

function matchesSimpleSelector(el: FakeEl, selector: string): boolean {
  const trimmed = selector.trim();
  if (trimmed === '[data-inspect-ssr-facade="true"]') {
    return el.attrs['data-inspect-ssr-facade'] === 'true';
  }
  if (trimmed === 'a[href]') {
    return el.tagName === 'A' && typeof el.attrs.href === 'string';
  }
  if (trimmed === 'button') {
    return el.tagName === 'BUTTON';
  }
  if (trimmed === 'details.rate-export-menu > summary') {
    return (
      el.tagName === 'SUMMARY' &&
      el.parentElement?.tagName === 'DETAILS' &&
      (el.parentElement.attrs.class ?? '').includes('rate-export-menu')
    );
  }
  if (trimmed === 'form[data-inspect-facade-form="true"]') {
    return (
      el.tagName === 'FORM' && el.attrs['data-inspect-facade-form'] === 'true'
    );
  }
  if (
    trimmed ===
    'input[data-inspect-facade-input="true"], form[data-inspect-facade-form="true"] input'
  ) {
    return (
      el.tagName === 'INPUT' &&
      (el.attrs['data-inspect-facade-input'] === 'true' ||
        el.closest('form[data-inspect-facade-form="true"]') !== null)
    );
  }
  return false;
}

function makeFakeEl(
  tagName: string,
  attrs: Record<string, string> = {},
  parentElement: FakeEl | null = null
): FakeEl {
  const el: FakeEl = {
    tagName: tagName.toUpperCase(),
    attrs,
    parentElement,
    isConnected: true,
    clicked: 0,
    focused: 0,
    dispatchedEvents: [],
    getAttribute(name: string) {
      return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
    },
    closest(selector: string) {
      let cur: FakeEl | null = el;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    click() {
      el.clicked += 1;
    },
    focus() {
      el.focused += 1;
    },
    setSelectionRange(start: number, end: number) {
      el.selectionArgs = [start, end];
    },
    dispatchEvent(ev: Event) {
      el.dispatchedEvents.push(ev.type);
      return true;
    },
  };
  return el;
}

describe('LazyDeepInspectWorkspace architecture & payload guards (DOS/Rate#3998)', () => {
  const facadeSrc = readFileSync(facadePath, 'utf8');
  const lazySrc = readFileSync(lazyLoaderPath, 'utf8');
  const workspaceSrc = readFileSync(workspacePath, 'utf8');
  const pageSrc = readFileSync(inspectPagePath, 'utf8');

  it('keeps DeepInspectSsrFacade as a pure Server Component without client imports or forbidden tokens', () => {
    assert.ok(
      !/^\s*['"]use client['"]/.test(facadeSrc),
      'DeepInspectSsrFacade.tsx must NOT have a "use client" directive'
    );
    assert.ok(
      !facadeSrc.includes('react-icons'),
      'DeepInspectSsrFacade.tsx must not import react-icons'
    );
    assert.ok(
      !facadeSrc.includes('@/lib/navigation'),
      'DeepInspectSsrFacade.tsx must not import @/lib/navigation'
    );
    assert.ok(
      !/<Link[\s>]/.test(facadeSrc),
      'DeepInspectSsrFacade.tsx must use plain <a> tags instead of <Link>'
    );
    for (const forbiddenClientImport of [
      'DeepInspectWorkspace',
      'ExportMenu',
      'MerchantAvatar',
      'AnalyzerText',
      'CompareQuickToggle',
      'PriceWatchButton',
      'WatchlistQuickToggle',
      'IntentLink',
    ]) {
      assert.ok(
        !new RegExp(
          `import\\s+(?!type\\b)[^;]*\\b${forbiddenClientImport}\\b`
        ).test(facadeSrc),
        `DeepInspectSsrFacade.tsx must not runtime-import client component ${forbiddenClientImport}`
      );
    }
    const facadeSrcWithoutComments = facadeSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    assert.ok(
      !/#[0-9a-fA-F]{3,8}\b/.test(facadeSrcWithoutComments),
      'DeepInspectSsrFacade.tsx must not contain hardcoded hex colors'
    );
    assert.ok(
      !facadeSrc.includes('object-cover'),
      'DeepInspectSsrFacade.tsx must not use object-cover'
    );
    assert.ok(
      !facadeSrc.includes('bg-white'),
      'DeepInspectSsrFacade.tsx must not use bg-white'
    );
    assert.ok(
      !/\/10\b/.test(facadeSrc),
      'DeepInspectSsrFacade.tsx must never display /10 ratings'
    );
    assert.ok(
      !/[\u2013\u2014]|&[mn]dash;/i.test(facadeSrc),
      'DeepInspectSsrFacade.tsx must not contain em-dashes or en-dashes'
    );
  });

  it('keeps LazyDeepInspectWorkspace as a thin React-only client lazy boundary', () => {
    assert.ok(
      lazySrc.startsWith("'use client';"),
      'LazyDeepInspectWorkspace.tsx must start with "use client"'
    );
    const runtimeImports = [
      ...lazySrc.matchAll(
        /^import\s+(?!type\b)[\s\S]*?from\s+['"]([^'"]+)['"]/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyDeepInspectWorkspace.tsx must only runtime-import react'
    );
    assert.ok(
      lazySrc.includes("import('./DeepInspectWorkspace')"),
      'LazyDeepInspectWorkspace.tsx must dynamically import ./DeepInspectWorkspace'
    );
    assert.ok(
      lazySrc.includes('React.lazy('),
      'LazyDeepInspectWorkspace.tsx must use React.lazy'
    );
    assert.ok(
      lazySrc.includes('class InspectErrorBoundary'),
      'LazyDeepInspectWorkspace.tsx must define InspectErrorBoundary'
    );
    assert.ok(
      lazySrc.includes('useState(hasInitialQuery)'),
      'LazyDeepInspectWorkspace.tsx must initialize shouldMount from hasInitialQuery so /inspect?q=... hydrates in place without detaching facade nodes mid-evaluation'
    );
    assert.ok(
      lazySrc.includes('hasCommittedRef.current'),
      'LazyDeepInspectWorkspace.tsx must skip facade listener attachment once WorkspaceMountCommitEffect has committed'
    );
    assert.ok(
      lazySrc.includes(
        "data-inspect-hydrated={hasCommitted ? 'true' : undefined}"
      ),
      'LazyDeepInspectWorkspace.tsx must expose data-inspect-hydrated only after WorkspaceMountCommitEffect commits'
    );
    assert.ok(
      !/[\u2013\u2014]|&[mn]dash;/i.test(lazySrc),
      'LazyDeepInspectWorkspace.tsx must not contain em-dashes or en-dashes'
    );
  });

  it('wires /inspect/page.tsx through LazyDeepInspectWorkspace + DeepInspectSsrFacade while preserving invariants', () => {
    assert.ok(
      pageSrc.includes(
        "import DeepInspectSsrFacade from '@/components/inspect/DeepInspectSsrFacade'"
      ),
      'inspect/page.tsx must import DeepInspectSsrFacade'
    );
    assert.ok(
      pageSrc.includes(
        "import LazyDeepInspectWorkspace from '@/components/inspect/LazyDeepInspectWorkspace'"
      ),
      'inspect/page.tsx must import LazyDeepInspectWorkspace'
    );
    assert.ok(
      !pageSrc.includes(
        "import DeepInspectWorkspace from '@/components/inspect/DeepInspectWorkspace'"
      ),
      'inspect/page.tsx must not eagerly import DeepInspectWorkspace'
    );
    assert.ok(
      pageSrc.includes("export const dynamic = 'force-dynamic';"),
      'inspect/page.tsx must keep force-dynamic'
    );
    assert.ok(
      pageSrc.includes('populatedCategorySlugs={populatedCategorySlugs}'),
      'inspect/page.tsx must pass populatedCategorySlugs to PageShell'
    );
    assert.ok(
      pageSrc.includes('<StaticPageJsonLd'),
      'inspect/page.tsx must preserve StaticPageJsonLd'
    );
    assert.ok(
      pageSrc.includes('max-w-[1320px]') &&
        pageSrc.includes('text-fg-secondary'),
      'inspect/page.tsx must preserve Suspense fallback tokens'
    );
    assert.ok(
      workspaceSrc.startsWith("'use client';"),
      'DeepInspectWorkspace.tsx must remain intact as a client component'
    );
  });
});

describe('DeepInspectSsrFacade SSR rendering parity across locales', () => {
  const richInspection = makeRichInspection();

  for (const locale of ['vi', 'en', 'cs'] as const) {
    it(`renders SSR-parity hero, sample pills, ExportMenu, Buyer-before-Expert stars, offers, and zero jargon (${locale})`, () => {
      const html = renderFacade(locale, {
        initialQuery: '',
        initialInspection: richInspection,
      });

      assert.ok(
        html.includes('data-inspect-ssr-facade="true"'),
        'Facade root marker must be rendered'
      );
      assert.ok(
        html.includes('rate-scoreboard-dark'),
        'Hero must render .rate-scoreboard-dark'
      );
      assert.ok(/<h1\b[^>]*>/.test(html), 'Hero must render <h1>');
      assert.ok(
        html.includes('data-inspect-facade-form="true"'),
        'Hero must render inspect form'
      );
      assert.ok(
        html.includes(`value="${SAMPLE_AUDIT_URLS[0]!.query}"`),
        'Input must be prefilled with first sample query when initialQuery is empty'
      );
      assert.ok(
        html.includes('data-inspect-facade-submit="true"'),
        'Submit button must be rendered'
      );
      assert.ok(
        html.includes('data-slot="button"'),
        'Buttons must carry data-slot="button" for unified 8px radius'
      );
      for (let i = 0; i < SAMPLE_AUDIT_URLS.length; i += 1) {
        assert.ok(
          html.includes(`data-inspect-facade-sample="${i}"`),
          `Sample pill ${i} must be rendered`
        );
      }
      assert.ok(
        /<details\b[^>]*class="[^"]*rate-export-menu[^"]*"[^>]*>[\s\S]*?<summary\b[^>]*data-slot="button"/.test(
          html
        ),
        'Static <details class="rate-export-menu"><summary data-slot="button"> must be rendered'
      );
      assert.ok(
        /<h2\b[^>]*>[\s\S]*?<\/h2>/.test(html),
        'Sample inspection <h2> price verdict heading must be rendered'
      );
      assert.ok(
        html.includes('iPhone 16 Pro Max'),
        'Sample inspection product title must be rendered'
      );

      // Buyer stars must render before Expert stars (DOS/Rate rating order rule).
      const buyerStarsIdx = html.indexOf('rate-stars');
      const expertStarsIdx = html.indexOf('rate-expert-stars');
      assert.ok(buyerStarsIdx > -1, 'Buyer 5-star rating must render');
      assert.ok(expertStarsIdx > -1, 'Expert 5-star rating must render');
      assert.ok(
        buyerStarsIdx < expertStarsIdx,
        'Buyer stars must render before Expert stars'
      );

      // Omnibus 30-day price check and Deal Radar strip must render
      assert.ok(
        html.includes('data-testid="inspect-omnibus-audit-card"'),
        `Rendered ${locale} facade must include inspect-omnibus-audit-card`
      );
      assert.ok(
        html.includes('data-testid="inspect-deal-radar-verdict"'),
        `Rendered ${locale} facade must include inspect-deal-radar-verdict`
      );
      assert.ok(
        html.includes('data-testid="radar-badge"'),
        `Rendered ${locale} facade must include radar-badge`
      );

      // Offers table & plain <a> links
      assert.ok(
        html.includes('Tiki Trading') && html.includes('Apple Flagship Store'),
        'Offers table must render merchant names'
      );
      assert.ok(
        html.includes('href="/merchants/merchant-tiki-official"'),
        'Merchant link must use plain internal <a>'
      );
      assert.ok(
        html.includes('data-label='),
        'Offers table cells must carry data-label attributes'
      );

      // Static watch button must NOT carry aria-controls$="-editor" so E2E
      // waits for live PriceWatchButton popover hydration on /inspect?q=...
      assert.ok(
        !/-editor"/.test(html),
        'Facade watch button must not spoof live PriceWatchButton aria-controls'
      );

      // Guardrails: zero jargon, zero /10, zero hex colors, zero object-cover
      const visibleText = stripHtmlTags(html).toLowerCase();
      for (const banned of [
        'kiểm toán',
        'audit',
        'dual risk',
        'dosafe threat',
        'ai review risk',
        'seeding',
      ]) {
        assert.ok(
          !visibleText.includes(banned),
          `Rendered ${locale} facade text must not contain banned jargon "${banned}"`
        );
      }
      assert.ok(
        !/\/10\b/.test(visibleText),
        `Rendered ${locale} facade text must not contain /10`
      );
      assert.ok(
        !html.includes('object-cover'),
        `Rendered ${locale} facade HTML must not use object-cover`
      );
      assert.ok(
        !/#[0-9a-fA-F]{3,8}\b/.test(html),
        `Rendered ${locale} facade HTML must not contain hardcoded hex colors`
      );
    });
  }

  it('prefills input with explicit initialQuery when provided', () => {
    const html = renderFacade('en', {
      initialQuery: 'Sony WH-1000XM5',
      initialInspection: richInspection,
    });
    assert.ok(
      html.includes('value="Sony WH-1000XM5"'),
      'Input must reflect explicit initialQuery'
    );
  });

  it('suppresses e-commerce price verdict and price-watch controls for places/organizations', () => {
    const html = renderFacade('en', {
      initialQuery: 'Highlands Coffee',
      initialInspection: makePlaceInspection(),
    });
    assert.ok(html.includes('Highlands Coffee'));
    assert.ok(
      !html.includes('data-testid="inspect-price-verdict-card"'),
      'Place inspection must not render e-commerce price verdict card'
    );
    assert.ok(
      !html.includes('data-inspect-facade-control="price-watch"'),
      'Place inspection must not render PriceWatch button'
    );
  });

  it('rejects dot-segment traversal and oversized merchant IDs in rendered merchant links', () => {
    for (const unsafeId of ['.', '..', 'a'.repeat(300)]) {
      const inspection = makeRichInspection();
      const mutable = inspection as unknown as {
        merchantProfile: { id: string };
        allOffers: Array<{ merchant: { id: string } }>;
      };
      mutable.merchantProfile.id = unsafeId;
      mutable.allOffers[0]!.merchant.id = unsafeId;
      const html = renderFacade('en', {
        initialQuery: 'iPhone 16 Pro Max',
        initialInspection: inspection,
      });
      assert.ok(
        !html.includes(`href="/merchants/${encodeURIComponent(unsafeId)}"`),
        `Unsafe merchant id "${unsafeId.slice(0, 12)}" must not render a /merchants/ link`
      );
    }
  });

  it('renders not-found panel and catalog suggestions cleanly when found is false', () => {
    const html = renderFacade('en', {
      initialQuery: 'unknown-item-xyz',
      initialInspection: makeNotFoundInspection(),
    });
    assert.ok(/<h2\b[^>]*>/.test(html), 'Not-found panel must render <h2>');
    assert.ok(html.includes('iPhone 16 Pro Max'));
  });
});

describe('LazyDeepInspectWorkspace SSR rendering & query/search detection', () => {
  it('renders ssrFallback directly during SSR without loading DeepInspectWorkspace', () => {
    const html = renderToString(
      React.createElement(LazyDeepInspectWorkspace, {
        initialQuery: '',
        initialInspection: null,
        locale: 'en',
        ssrFallback: React.createElement(
          'div',
          { 'data-testid': 'ssr-facade-stub' },
          'SSR Facade'
        ),
      })
    );
    assert.ok(html.includes('data-lazy-section="deep-inspect-workspace"'));
    assert.ok(html.includes('data-testid="ssr-facade-stub"'));
    assert.ok(html.includes('SSR Facade'));
  });

  it('renders default placeholder when no ssrFallback or children is provided', () => {
    const html = renderToString(
      React.createElement(LazyDeepInspectWorkspace, {
        initialQuery: '',
        initialInspection: null,
        locale: 'en',
      })
    );
    assert.ok(html.includes('aria-busy="true"'));
  });

  it('validates hasActiveInitialInspectQuery accurately', () => {
    assert.equal(hasActiveInitialInspectQuery('iPhone 16 Pro Max'), true);
    assert.equal(
      hasActiveInitialInspectQuery('  https://shopee.vn/item  '),
      true
    );
    assert.equal(hasActiveInitialInspectQuery(''), false);
    assert.equal(hasActiveInitialInspectQuery('   \t\n  '), false);
    assert.equal(hasActiveInitialInspectQuery('\u200B\uFEFF'), false);
    assert.equal(hasActiveInitialInspectQuery(null), false);
    assert.equal(hasActiveInitialInspectQuery(undefined), false);
    assert.equal(hasActiveInitialInspectQuery(42), false);
  });

  it('validates hasActiveInspectSearchParams across strings, URLSearchParams, records, and hostile inputs', () => {
    assert.equal(hasActiveInspectSearchParams(''), false);
    assert.equal(hasActiveInspectSearchParams('?'), false);
    assert.equal(
      hasActiveInspectSearchParams('?utm_source=google&ref=home'),
      false
    );
    assert.equal(hasActiveInspectSearchParams('?q='), false);
    assert.equal(hasActiveInspectSearchParams('?url=%20%20'), false);
    assert.equal(hasActiveInspectSearchParams('?q=&q=second'), false);
    assert.equal(
      hasActiveInspectSearchParams('?q=iPhone%2016%20Pro%20Max'),
      true
    );
    assert.equal(
      hasActiveInspectSearchParams(
        '?utm_medium=social&url=https%3A%2F%2Fshopee.vn%2Fx'
      ),
      true
    );
    assert.equal(
      hasActiveInspectSearchParams(new URLSearchParams('q=MacBook+Air')),
      true
    );
    assert.equal(
      hasActiveInspectSearchParams(new URLSearchParams('utm_campaign=launch')),
      false
    );
    assert.equal(hasActiveInspectSearchParams({ q: 'Sony XM5' }), true);
    assert.equal(
      hasActiveInspectSearchParams({ url: ['https://tiki.vn/a', ''] }),
      true
    );
    assert.equal(hasActiveInspectSearchParams({ q: ['', 'second'] }), false);
    assert.equal(hasActiveInspectSearchParams({ utm_source: 'x' }), false);

    // Hostile / prototype-polluted / throwing inputs
    const polluted = Object.create({ q: 'inherited' });
    assert.equal(hasActiveInspectSearchParams(polluted), false);
    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, 'q', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.equal(hasActiveInspectSearchParams(throwing), false);
    assert.equal(hasActiveInspectSearchParams('?q=%E0%A4%A'), true);
  });
});

describe('detectInspectFacadeControl & interaction observation/replay', () => {
  it('classifies interactive facade controls and ignores plain <a> navigation links', () => {
    const form = makeFakeEl('form', { 'data-inspect-facade-form': 'true' });
    const input = makeFakeEl(
      'input',
      { 'data-inspect-facade-input': 'true' },
      form
    );
    const submitBtn = makeFakeEl(
      'button',
      { type: 'submit', 'data-inspect-facade-submit': 'true' },
      form
    );
    const submitSpan = makeFakeEl('span', {}, submitBtn);
    const sampleBtn = makeFakeEl('button', {
      type: 'button',
      'data-inspect-facade-sample': '2',
    });
    const details = makeFakeEl('details', { class: 'rate-export-menu' });
    const summary = makeFakeEl('summary', {}, details);
    const mdBtn = makeFakeEl('button', {
      'data-testid': 'inspect-copy-md-btn',
    });
    const copyLinkBtn = makeFakeEl('button', {
      'data-inspect-facade-control': 'copy-link',
    });
    const compareBtn = makeFakeEl('button', {
      'data-inspect-facade-control': 'compare',
    });
    const watchBtn = makeFakeEl('button', {
      'data-inspect-facade-control': 'watchlist',
    });
    const priceWatchBtn = makeFakeEl('button', {
      'data-inspect-facade-control': 'price-watch',
    });
    const navLink = makeFakeEl('a', { href: '/deals' });
    const navLinkSpan = makeFakeEl('span', {}, navLink);
    const plainDiv = makeFakeEl('div');

    assert.deepEqual(
      detectInspectFacadeControl(input as unknown as EventTarget),
      {
        kind: 'query-input',
      }
    );
    assert.deepEqual(
      detectInspectFacadeControl(submitSpan as unknown as EventTarget),
      { kind: 'submit' }
    );
    assert.deepEqual(
      detectInspectFacadeControl(sampleBtn as unknown as EventTarget),
      { kind: 'sample', index: 2 }
    );
    assert.deepEqual(
      detectInspectFacadeControl(summary as unknown as EventTarget),
      { kind: 'export-summary' }
    );
    assert.deepEqual(
      detectInspectFacadeControl(mdBtn as unknown as EventTarget),
      { kind: 'export-action', testId: 'inspect-copy-md-btn' }
    );
    assert.deepEqual(
      detectInspectFacadeControl(copyLinkBtn as unknown as EventTarget),
      { kind: 'copy-link' }
    );
    assert.deepEqual(
      detectInspectFacadeControl(compareBtn as unknown as EventTarget),
      { kind: 'compare' }
    );
    assert.deepEqual(
      detectInspectFacadeControl(watchBtn as unknown as EventTarget),
      { kind: 'watchlist' }
    );
    assert.deepEqual(
      detectInspectFacadeControl(priceWatchBtn as unknown as EventTarget),
      { kind: 'price-watch' }
    );
    assert.equal(
      detectInspectFacadeControl(navLink as unknown as EventTarget),
      null
    );
    assert.equal(
      detectInspectFacadeControl(navLinkSpan as unknown as EventTarget),
      null
    );
    assert.equal(
      detectInspectFacadeControl(plainDiv as unknown as EventTarget),
      null
    );
  });

  it('captures typing, submit, sample click, export actions, and pointerdown window via observeInspectFacadeInteraction', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const facadeRoot = makeFakeEl('div', { 'data-inspect-ssr-facade': 'true' });
    const form = makeFakeEl(
      'form',
      { 'data-inspect-facade-form': 'true' },
      facadeRoot
    );
    const input = makeFakeEl(
      'input',
      { 'data-inspect-facade-input': 'true' },
      form
    );
    input.value = 'Galaxy S25 Ultra';
    input.selectionStart = 6;
    input.selectionEnd = 16;

    const facadePresent = { active: true };
    const fakeContainer = {
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
      querySelector(selector: string) {
        if (selector === '[data-inspect-ssr-facade="true"]') {
          return facadePresent.active ? facadeRoot : null;
        }
        if (
          selector ===
          'input[data-inspect-facade-input="true"], form[data-inspect-facade-form="true"] input'
        ) {
          return input;
        }
        return null;
      },
      contains() {
        return true;
      },
    } as unknown as HTMLElement;

    const pending = createEmptyPendingInspectInteraction();
    let preloads = 0;
    let mounts = 0;
    const pointerStates: boolean[] = [];

    const stop = observeInspectFacadeInteraction(fakeContainer, {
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

    const emit = (type: string, ev: Record<string, unknown>) => {
      for (const fn of listeners.get(type) ?? []) {
        fn(ev as unknown as Event);
      }
    };

    // Plain link click does NOT preload or mount
    const link = makeFakeEl('a', { href: '/deals' }, facadeRoot);
    emit('pointerdown', { target: link });
    emit('click', { target: link });
    assert.equal(preloads, 0);
    assert.equal(mounts, 0);

    // Input typing captures query + caret + focusControl and mounts
    emit('input', { target: input });
    assert.equal(pending.query, 'Galaxy S25 Ultra');
    assert.equal(pending.selectionStart, 6);
    assert.equal(pending.selectionEnd, 16);
    assert.deepEqual(pending.focusControl, { kind: 'query-input' });
    assert.equal(mounts, 1);

    // Form submit prevents default and marks submitQuery
    let prevented = false;
    emit('submit', {
      target: form,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(pending.submitQuery, true);
    assert.equal(mounts, 2);

    // Sample pill pointerdown -> focusin (preload while pointer active) -> click
    const sampleBtn = makeFakeEl(
      'button',
      {
        type: 'button',
        'data-inspect-facade-sample': '1',
      },
      facadeRoot
    );
    emit('pointerdown', { target: sampleBtn });
    assert.deepEqual(pointerStates, [true]);
    emit('focusin', { target: sampleBtn });
    assert.equal(preloads, 1);
    emit('click', { target: sampleBtn });
    assert.equal(pending.sampleIndex, 1);
    assert.equal(pending.submitQuery, false);
    assert.deepEqual(pointerStates, [true, false]);

    // Export action click
    const mdBtn = makeFakeEl(
      'button',
      { 'data-testid': 'inspect-copy-md-btn' },
      facadeRoot
    );
    emit('click', { target: mdBtn });
    assert.equal(pending.exportTestId, 'inspect-copy-md-btn');

    // Price watch click
    const priceWatchBtn = makeFakeEl(
      'button',
      {
        'data-inspect-facade-control': 'price-watch',
      },
      facadeRoot
    );
    emit('click', { target: priceWatchBtn });
    assert.equal(pending.openPriceWatch, true);

    // Echo guard: once facade root disappears, events are ignored
    facadePresent.active = false;
    const compareBtn = makeFakeEl(
      'button',
      {
        'data-inspect-facade-control': 'compare',
      },
      facadeRoot
    );
    emit('click', { target: compareBtn });
    assert.equal(pending.toggleCompare, false);

    stop();
  });

  it('replays captured interactions onto live workspace DOM and resets pending state', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const liveInput = makeFakeEl('input');
    liveInput.value = '';
    const liveSubmit = makeFakeEl('button', { type: 'submit' });
    const liveMdBtn = makeFakeEl('button', {
      'data-testid': 'inspect-copy-md-btn',
    });
    const livePriceWatch = makeFakeEl('button');
    const liveWatchlist = makeFakeEl('button');
    const liveCompare = makeFakeEl('button');

    const fakeContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector.includes('input')) return liveInput;
        if (selector.includes('button[type="submit"]')) return liveSubmit;
        if (selector === '[data-testid="inspect-copy-md-btn"]')
          return liveMdBtn;
        if (selector.includes('aria-controls$="-editor"'))
          return livePriceWatch;
        return null;
      },
      querySelectorAll(selector: string) {
        if (selector.includes('aria-pressed')) {
          return [liveWatchlist, liveCompare];
        }
        return [];
      },
    } as unknown as HTMLElement;

    const pending = createEmptyPendingInspectInteraction();
    pending.query = 'MacBook Pro M4';
    pending.selectionStart = 0;
    pending.selectionEnd = 14;
    pending.submitQuery = true;
    pending.exportTestId = 'inspect-copy-md-btn';
    pending.toggleWatchlist = true;
    pending.toggleCompare = true;
    pending.openPriceWatch = true;
    pending.focusControl = { kind: 'query-input' };

    const origDocument = globalThis.document;
    const bodyMarker = {};
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        activeElement: bodyMarker,
        body: bodyMarker,
        documentElement: {},
      },
    });

    try {
      const cancel = replayPendingInspectInteraction(fakeContainer, pending);

      // Pending state must be cleared immediately
      assert.equal(pending.query, null);
      assert.equal(pending.submitQuery, false);
      assert.equal(pending.exportTestId, null);
      assert.equal(pending.toggleCompare, false);
      assert.equal(pending.toggleWatchlist, false);
      assert.equal(pending.openPriceWatch, false);

      // Query input updated + focused with selection range
      assert.equal(liveInput.value, 'MacBook Pro M4');
      assert.ok(liveInput.dispatchedEvents.includes('input'));
      assert.equal(liveInput.focused, 1);
      assert.deepEqual(liveInput.selectionArgs, [0, 14]);

      // Flush queued macrotasks to replay submit, export, watchlist, compare, price-watch
      t.mock.timers.runAll();
      assert.equal(liveSubmit.clicked, 1);
      assert.equal(liveMdBtn.clicked, 1);
      assert.equal(liveWatchlist.clicked, 1);
      assert.equal(liveCompare.clicked, 1);
      assert.equal(livePriceWatch.clicked, 1);

      cancel();
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: origDocument,
      });
    }
  });

  it('dispatches bubbling cancelable submit event on live form when submit button is disabled during mount', async () => {
    const liveForm = makeFakeEl('form');
    const liveSubmit = makeFakeEl('button', { type: 'submit' }) as FakeEl & {
      disabled?: boolean;
    };
    liveSubmit.disabled = true;

    const fakeContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector.includes('button[type="submit"]')) return liveSubmit;
        if (selector === '.rate-scoreboard-dark form') return liveForm;
        return null;
      },
      querySelectorAll() {
        return [];
      },
    } as unknown as HTMLElement;

    const pending = createEmptyPendingInspectInteraction();
    pending.submitQuery = true;

    const cancel = replayPendingInspectInteraction(fakeContainer, pending);
    assert.equal(liveSubmit.clicked, 0);
    assert.deepEqual(liveForm.dispatchedEvents, ['submit']);
    cancel();
  });
});

describe('beforeprint, popstate, and InspectErrorBoundary fallbacks', () => {
  it('mounts on beforeprint once and cleans up idempotently', () => {
    const { mockWindow, listeners } = createMockWindow('');
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: mockWindow,
    });
    try {
      let mountCount = 0;
      const stop = observeInspectBeforePrintMount(() => {
        mountCount += 1;
      });
      assert.equal(listeners.get('beforeprint')?.size, 1);
      for (const fn of [...(listeners.get('beforeprint') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(mountCount, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);
      stop();
      stop();
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: origWindow,
      });
    }
  });

  it('mounts on popstate only when location.search has an active inspect query', () => {
    const { mockWindow, listeners } = createMockWindow('?utm_source=x');
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: mockWindow,
    });
    try {
      let mountCount = 0;
      const stop = observeInspectPopStateMount(() => {
        mountCount += 1;
      });
      assert.equal(listeners.get('popstate')?.size, 1);
      for (const fn of [...(listeners.get('popstate') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(mountCount, 0);
      assert.equal(listeners.get('popstate')?.size, 1);

      mockWindow.location.search = '?q=iPhone%2016';
      for (const fn of [...(listeners.get('popstate') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(mountCount, 1);
      assert.equal(listeners.get('popstate')?.size, 0);
      stop();
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: origWindow,
      });
    }
  });

  it('InspectErrorBoundary falls back to ssrFallback on error', () => {
    const fallback = React.createElement('div', null, 'Facade Fallback');
    const child = React.createElement('div', null, 'Interactive Workspace');
    const boundary = new InspectErrorBoundary({ fallback, children: child });

    assert.equal(boundary.render(), child);
    assert.deepEqual(InspectErrorBoundary.getDerivedStateFromError(), {
      hasError: true,
    });
    boundary.state = InspectErrorBoundary.getDerivedStateFromError();
    assert.equal(boundary.render(), fallback);
  });
});
