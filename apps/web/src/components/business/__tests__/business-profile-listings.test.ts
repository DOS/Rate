import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '@/lib/rate-domain-core';
import { isCachedPagePath } from '@/lib/csp-routes';
import { NBSP } from '@/lib/locale-format';
import {
  BUSINESS_CANONICAL_CATEGORY_SLUGS,
  BUSINESS_CATEGORY_LABELS_BY_LOCALE,
  getLocalizedBusinessCategoryLabel,
  normalizeBusinessCategorySlug,
} from '../business-labels';
import BusinessListingCtaLink from '../BusinessListingCtaLink';
import BusinessListingsExplorer, {
  DEFAULT_BUSINESS_LISTINGS_URL_STATE,
  MAX_BUSINESS_LISTINGS_QUERY_LENGTH,
  buildBusinessListingFacets,
  buildBusinessListingsHref,
  filterAndSortBusinessListings,
  formatBusinessListingPrice,
  hasBusinessListingsUrlParams,
  isBusinessProfilePathname,
  isDefaultBusinessListingsUrlState,
  mergeBusinessListingsSearchParams,
  parseBusinessListingsUrlState,
  resolveBusinessListingPriceInfo,
  sanitizeBusinessListingKindFilter,
  sanitizeBusinessListingRoleFilter,
  sanitizeBusinessListingsQuery,
  sanitizeBusinessListingsSort,
  syncBusinessListingsHistory,
  type BusinessProfileHistoryLike,
  type BusinessProfileLocationLike,
  type PublicBusinessListingWithMeta,
} from '../BusinessListingsExplorer';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const businessCompDir = path.resolve(testDir, '..');
const webSrcDir = path.resolve(testDir, '../../..');
const localesDir = path.resolve(webSrcDir, '../locales');

const STAR_RATING_MESSAGES = {
  starRating: {
    empty: 'No reviews yet',
    expertLabel: 'Expert',
    aria: '{value} out of 5 stars',
    ariaWithCount: '{value} out of 5 stars, {countText} reviews',
  },
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(
  locale: 'vi' | 'en' | 'cs',
  element: React.ReactElement
) {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: STAR_RATING_MESSAGES },
      element
    )
  );
}

const SAMPLE_LISTINGS: readonly PublicBusinessListingWithMeta[] = [
  {
    id: 'listing-ac-1',
    business_id: 'biz-1',
    item_id: 'item-ac-1',
    master_product_id: null,
    merchant_id: null,
    listing_kind: 'product',
    relationship_role: 'authorized_seller',
    title: 'Daikin Inverter 1HP',
    category_slug: 'air-conditioners',
    summary: 'Quiet inverter cooling for bedrooms',
    website_url: 'https://example.vn/daikin-1hp',
    address: '123 Le Loi',
    province: 'TP.HCM',
    price_vnd: 9_890_000,
    status: 'approved',
    item_slug: 'daikin-ftkb25yvmv',
    item_name: 'Daikin FTKB25YVMV 1HP',
    item_entity_type: 'product',
    item_category_slug: 'air-conditioners',
    item_thumbnail: 'https://cdn.rate.vn/ac.webp',
    average_rating: 4.6,
    user_rating_weighted: 4.7,
    authentic_review_count: 140,
    total_reviews: 150,
    min_price: 9_490_000,
    public_href: '/air-conditioners/daikin-ftkb25yvmv',
    created_at: '2026-12-10T10:00:00.000Z',
    updated_at: '2026-12-10T10:00:00.000Z',
  },
  {
    id: 'listing-savings-2',
    business_id: 'biz-1',
    item_id: 'item-savings-2',
    master_product_id: null,
    merchant_id: null,
    listing_kind: 'service',
    relationship_role: 'service_provider',
    title: 'Online Term Deposit 12M',
    category_slug: 'bank-savings',
    summary: 'Flexible online 12-month savings deposit',
    website_url: 'https://example.vn/savings-12m',
    address: null,
    province: 'Ha Noi',
    price_vnd: null,
    status: 'approved',
    item_slug: 'vcb-online-12m',
    item_name: 'VCB Online Savings 12M',
    item_entity_type: 'service',
    item_category_slug: 'bank-savings',
    item_thumbnail: null,
    average_rating: 4.2,
    user_rating_weighted: null,
    authentic_review_count: 0,
    total_reviews: 32,
    min_price: 5.45,
    public_href: '/bank-savings/vcb-online-12m',
    created_at: '2026-12-12T10:00:00.000Z',
    updated_at: '2026-12-12T10:00:00.000Z',
  },
  {
    id: 'listing-dental-3',
    business_id: 'biz-1',
    item_id: 'item-dental-3',
    master_product_id: null,
    merchant_id: null,
    listing_kind: 'place',
    relationship_role: 'operator',
    title: 'Smile Care Dental Q1',
    category_slug: 'dental-clinics',
    summary: 'Implant and orthodontic clinic',
    website_url: 'https://example.vn/dental-q1',
    address: '45 Nguyen Hue',
    province: 'TP.HCM',
    price_vnd: null,
    status: 'approved',
    item_slug: 'smile-care-dental-q1',
    item_name: 'Smile Care Dental Clinic District 1',
    item_entity_type: 'place',
    item_category_slug: 'dental-clinics',
    item_thumbnail: null,
    average_rating: 4.9,
    user_rating_weighted: 4.9,
    authentic_review_count: 18,
    total_reviews: 20,
    min_price: null,
    public_href: '/dental-clinics/smile-care-dental-q1',
    created_at: '2026-12-08T10:00:00.000Z',
    updated_at: '2026-12-08T10:00:00.000Z',
  },
  {
    id: 'listing-vps-4',
    business_id: 'biz-1',
    item_id: null,
    master_product_id: null,
    merchant_id: null,
    listing_kind: 'service',
    relationship_role: 'service_provider',
    title: 'Cloud VPS Pro NVMe',
    category_slug: 'vps-hosting',
    summary: 'High availability NVMe virtual server',
    website_url: 'https://example.vn/vps-pro',
    address: null,
    province: null,
    price_vnd: 12.5,
    price_currency: 'USD',
    status: 'approved',
    item_slug: null,
    item_name: null,
    item_entity_type: null,
    item_category_slug: null,
    item_thumbnail: null,
    average_rating: null,
    user_rating_weighted: null,
    authentic_review_count: 0,
    total_reviews: 0,
    min_price: null,
    public_href: null,
    expert_score_10: null,
    created_at: '2026-12-11T10:00:00.000Z',
    updated_at: '2026-12-11T10:00:00.000Z',
  },
  {
    id: 'listing-phone-5',
    business_id: 'biz-1',
    item_id: 'item-phone-5',
    master_product_id: null,
    merchant_id: null,
    listing_kind: 'product',
    relationship_role: 'seller',
    title: 'iPhone 16 Pro Max',
    category_slug: 'smartphones',
    summary: 'Flagship smartphone with titanium body',
    website_url: null,
    address: null,
    province: null,
    price_vnd: 31_990_000,
    status: 'approved',
    item_slug: 'iphone-16-pro-max-256gb',
    item_name: 'iPhone 16 Pro Max 256GB',
    item_entity_type: 'product',
    item_category_slug: 'smartphones',
    item_thumbnail: null,
    average_rating: 4.5,
    user_rating_weighted: 4.5,
    authentic_review_count: 85,
    total_reviews: 90,
    min_price: 29_990_000,
    public_href: '/smartphones/iphone-16-pro-max-256gb',
    expert_score_10: 8.6,
    created_at: '2026-12-09T10:00:00.000Z',
    updated_at: '2026-12-09T10:00:00.000Z',
  },
];

function testCategoryLocalization() {
  // 1. Exhaustive parity with ALL_CANONICAL_CATEGORY_SLUGS and locales/*.json.
  assert.equal(
    BUSINESS_CANONICAL_CATEGORY_SLUGS.length,
    ALL_CANONICAL_CATEGORY_SLUGS.length,
    'BUSINESS_CANONICAL_CATEGORY_SLUGS must cover every CanonicalCategorySlug'
  );

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const messages = JSON.parse(
      readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')
    ) as { rate?: { nav?: Record<string, string> } };
    const nav = messages.rate?.nav ?? {};

    for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
      const label = getLocalizedBusinessCategoryLabel(slug, locale);
      assert.ok(
        label && label.trim().length > 0,
        `${locale}: missing localized label for ${slug}`
      );
      assert.equal(
        BUSINESS_CATEGORY_LABELS_BY_LOCALE[locale][slug],
        nav[slug],
        `${locale}: label for ${slug} must match locales/${locale}.json rate.nav`
      );
      if (slug.includes('-')) {
        assert.notEqual(
          label,
          slug,
          `${locale}: category badge for ${slug} must never render raw hyphenated slug`
        );
      }
    }
  }

  // 2. Spot-check high-profile categories across vi, en, cs.
  assert.equal(
    getLocalizedBusinessCategoryLabel('air-conditioners', 'vi'),
    'Điều hòa'
  );
  assert.equal(
    getLocalizedBusinessCategoryLabel('air-conditioners', 'en'),
    'Air conditioners'
  );
  assert.equal(
    getLocalizedBusinessCategoryLabel('air-conditioners', 'cs'),
    'Klimatizace'
  );
  assert.equal(
    getLocalizedBusinessCategoryLabel('dental-clinics', 'vi'),
    'Nha khoa'
  );
  assert.equal(
    getLocalizedBusinessCategoryLabel('dental-clinics', 'en'),
    'Dental clinics'
  );
  assert.equal(
    getLocalizedBusinessCategoryLabel('dental-clinics', 'cs'),
    'Zubní kliniky'
  );
  assert.equal(
    getLocalizedBusinessCategoryLabel('bank-savings', 'vi'),
    'Tiết kiệm'
  );
  assert.equal(
    getLocalizedBusinessCategoryLabel('bank-savings', 'cs'),
    'Spoření v bankách'
  );

  // 3. Normalization of paths, case, underscores, and aliases.
  assert.equal(
    normalizeBusinessCategorySlug('/air-conditioners/daikin-1hp'),
    'air-conditioners'
  );
  assert.equal(
    normalizeBusinessCategorySlug('  DENTAL_CLINICS  '),
    'dental-clinics'
  );
  assert.equal(
    normalizeBusinessCategorySlug('air-conditioner'),
    'air-conditioners'
  );
  assert.equal(
    normalizeBusinessCategorySlug('dental-clinic'),
    'dental-clinics'
  );
  assert.equal(normalizeBusinessCategorySlug('bank-saving'), 'bank-savings');

  // 4. Unknown and hostile slugs return null (never leak raw English slug).
  for (const bad of [
    '',
    '   ',
    null,
    undefined,
    123,
    '__proto__',
    'constructor',
    'prototype',
    'unmapped-custom-slug',
    'a'.repeat(300),
  ]) {
    assert.equal(getLocalizedBusinessCategoryLabel(bad, 'vi'), null);
    assert.equal(getLocalizedBusinessCategoryLabel(bad, 'cs'), null);
  }
}

function testUrlStateParsingAndHistorySync() {
  // 1. Defaults across input types.
  assert.deepEqual(
    parseBusinessListingsUrlState(''),
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );
  assert.deepEqual(
    parseBusinessListingsUrlState(null),
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );
  assert.deepEqual(
    parseBusinessListingsUrlState(undefined),
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );
  assert.deepEqual(
    parseBusinessListingsUrlState({}),
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );
  assert.deepEqual(
    parseBusinessListingsUrlState(new URLSearchParams()),
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );
  assert.equal(
    isDefaultBusinessListingsUrlState(DEFAULT_BUSINESS_LISTINGS_URL_STATE),
    true
  );

  // 2. Full state round-trip across string, URLSearchParams, and Record.
  assert.deepEqual(
    parseBusinessListingsUrlState(
      '?q=daikin&role=authorized_seller&kind=air-conditioners&sort=rating'
    ),
    {
      q: 'daikin',
      role: 'authorized_seller',
      kind: 'air-conditioners',
      sort: 'rating',
    }
  );
  assert.deepEqual(
    parseBusinessListingsUrlState(
      new URLSearchParams(
        'q=  bank  &role=SERVICE_PROVIDER&kind=service&sort=price-desc'
      )
    ),
    {
      q: 'bank',
      role: 'service_provider',
      kind: 'service',
      sort: 'price_desc',
    }
  );
  assert.deepEqual(
    parseBusinessListingsUrlState({
      q: ['  iPhone 16  ', 'ignored'],
      role: 'seller',
      kind: 'dental_clinics',
      sort: 'az',
    }),
    {
      q: 'iPhone 16',
      role: 'seller',
      kind: 'dental-clinics',
      sort: 'name',
    }
  );

  // 3. Invalid params fail closed; adversarial strings are sanitized.
  assert.deepEqual(
    parseBusinessListingsUrlState(
      '?role=__proto__&kind=constructor&sort=invalid_sort&q=%00%07'
    ),
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );
  assert.equal(
    sanitizeBusinessListingsQuery(`  hello\u202E\u0000  world\uD800  `),
    'hello world'
  );
  assert.equal(
    sanitizeBusinessListingsQuery('a'.repeat(500)).length,
    MAX_BUSINESS_LISTINGS_QUERY_LENGTH
  );
  assert.equal(sanitizeBusinessListingRoleFilter('__proto__'), 'all');
  assert.equal(sanitizeBusinessListingKindFilter('unknown-cat'), 'all');
  assert.equal(sanitizeBusinessListingsSort('top_rated'), 'rating');
  assert.equal(sanitizeBusinessListingsSort('most_reviewed'), 'reviews');
  assert.equal(sanitizeBusinessListingsSort('default'), 'newest');

  // 4. Merge preserves unrelated params and omits defaults.
  const merged = mergeBusinessListingsSearchParams(
    '?utm_source=newsletter&role=old&q=old',
    { q: 'daikin', role: 'all', kind: 'air-conditioners', sort: 'price_asc' }
  );
  assert.equal(
    merged.toString(),
    'utm_source=newsletter&q=daikin&kind=air-conditioners&sort=price_asc'
  );

  const cleared = mergeBusinessListingsSearchParams(
    '?utm_source=newsletter&q=daikin&role=seller&kind=product&sort=rating',
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );
  assert.equal(cleared.toString(), 'utm_source=newsletter');

  // 5. Pathname guard prevents clobbering other routes or open redirects.
  assert.equal(
    isBusinessProfilePathname('/businesses/cellphones-com-vn'),
    true
  );
  assert.equal(isBusinessProfilePathname('/en/businesses/acme.vn'), true);
  assert.equal(isBusinessProfilePathname('/cs/businesses/alza-cz/'), true);
  assert.equal(isBusinessProfilePathname('/businesses'), false);
  assert.equal(isBusinessProfilePathname('/businesses/'), false);
  assert.equal(isBusinessProfilePathname('//evil.com/businesses/x'), false);
  assert.equal(isBusinessProfilePathname('/businesses/../admin'), false);
  assert.equal(isBusinessProfilePathname('/smartphones/iphone-16'), false);

  // 6. History sync supports pushState (Back/Forward) and replaceState (canonicalize),
  //    preserves history.state, hash, and unrelated params, and skips no-op updates.
  const pushCalls: Array<{
    state: unknown;
    url: string | URL | null | undefined;
  }> = [];
  const replaceCalls: Array<{
    state: unknown;
    url: string | URL | null | undefined;
  }> = [];
  const mockHistory: BusinessProfileHistoryLike = {
    state: { nextTree: 'preserved' },
    pushState(state, _unused, url) {
      pushCalls.push({ state, url });
    },
    replaceState(state, _unused, url) {
      replaceCalls.push({ state, url });
    },
  };
  const profileLoc: BusinessProfileLocationLike = {
    pathname: '/businesses/cellphones-com-vn',
    search: '?utm_campaign=spring',
    hash: '#listings',
  };

  assert.equal(
    syncBusinessListingsHistory(
      profileLoc,
      mockHistory,
      { q: 'daikin', role: 'authorized_seller', kind: 'all', sort: 'rating' },
      { mode: 'push' }
    ),
    true
  );
  assert.equal(pushCalls.length, 1);
  assert.deepEqual(pushCalls[0]?.state, { nextTree: 'preserved' });
  assert.equal(
    pushCalls[0]?.url,
    '/businesses/cellphones-com-vn?utm_campaign=spring&q=daikin&role=authorized_seller&sort=rating#listings'
  );

  // Replace mode (e.g. mount canonicalization / typing)
  assert.equal(
    syncBusinessListingsHistory(
      {
        pathname: '/businesses/cellphones-com-vn',
        search: '?sort=invalid&q=',
        hash: '',
      },
      mockHistory,
      DEFAULT_BUSINESS_LISTINGS_URL_STATE,
      { mode: 'replace' }
    ),
    true
  );
  assert.equal(replaceCalls.length, 1);
  assert.equal(replaceCalls[0]?.url, '/businesses/cellphones-com-vn');

  // No-op when URL already canonical.
  assert.equal(
    syncBusinessListingsHistory(
      {
        pathname: '/businesses/cellphones-com-vn',
        search: '',
        hash: '',
      },
      mockHistory,
      DEFAULT_BUSINESS_LISTINGS_URL_STATE,
      { mode: 'replace' }
    ),
    false
  );
  assert.equal(replaceCalls.length, 1);

  // Never touches non-profile paths.
  assert.equal(
    syncBusinessListingsHistory(
      { pathname: '/businesses', search: '', hash: '' },
      mockHistory,
      { q: 'test', role: 'all', kind: 'all', sort: 'newest' },
      { mode: 'push' }
    ),
    false
  );
  assert.equal(pushCalls.length, 1);

  assert.equal(
    buildBusinessListingsHref(
      { q: 'test', role: 'seller', kind: 'smartphones', sort: 'name' },
      { basePath: '/businesses/acme-vn', hash: '#top' }
    ),
    '/businesses/acme-vn?q=test&role=seller&kind=smartphones&sort=name#top'
  );
}

function testPriceAndRateFormatting() {
  const ac = SAMPLE_LISTINGS[0]!;
  const savings = SAMPLE_LISTINGS[1]!;
  const dental = SAMPLE_LISTINGS[2]!;
  const vpsUsd = SAMPLE_LISTINGS[3]!;
  const phone = SAMPLE_LISTINGS[4]!;

  // 1. bank-savings formats as percentage rate per year across vi/en/cs (NEVER ₫).
  assert.equal(formatBusinessListingPrice(savings, 'vi'), '5,45%/năm');
  assert.equal(formatBusinessListingPrice(savings, 'en'), '5.45%/yr');
  assert.equal(formatBusinessListingPrice(savings, 'cs'), `5,45${NBSP}%/rok`);
  assert.equal(formatBusinessListingPrice(savings, 'vi').includes('₫'), false);

  // 2. bank-savings fallback when min_price is null and price_vnd holds a rate (<= 100) vs deposit (> 100).
  const savingsRateFallback: PublicBusinessListingWithMeta = {
    ...savings,
    min_price: null,
    price_vnd: 6.1,
  };
  assert.equal(
    formatBusinessListingPrice(savingsRateFallback, 'vi'),
    '6,1%/năm'
  );
  assert.equal(
    formatBusinessListingPrice(savingsRateFallback, 'en'),
    '6.1%/yr'
  );

  const savingsDepositVnd: PublicBusinessListingWithMeta = {
    ...savings,
    min_price: null,
    price_vnd: 10_000_000,
  };
  assert.equal(
    resolveBusinessListingPriceInfo(savingsDepositVnd)?.currency,
    'VND'
  );
  assert.equal(
    formatBusinessListingPrice(savingsDepositVnd, 'vi'),
    '10.000.000 ₫'
  );

  // 3. Standard VND listings across locales.
  assert.equal(formatBusinessListingPrice(ac, 'vi'), '9.490.000 ₫');
  assert.equal(formatBusinessListingPrice(ac, 'en'), '9,490,000 ₫');
  assert.equal(
    formatBusinessListingPrice(ac, 'cs'),
    `9${NBSP}490${NBSP}000${NBSP}₫`
  );
  assert.equal(formatBusinessListingPrice(phone, 'en'), '29,990,000 ₫');

  // 4. Non-VND explicit currency (USD, CZK, EUR) never forces VND symbol.
  const vpsEn = formatBusinessListingPrice(vpsUsd, 'en');
  const vpsVi = formatBusinessListingPrice(vpsUsd, 'vi');
  const vpsCs = formatBusinessListingPrice(vpsUsd, 'cs');
  assert.equal(vpsEn.includes('₫'), false);
  assert.equal(vpsVi.includes('₫'), false);
  assert.equal(vpsCs.includes('₫'), false);
  assert.ok(vpsEn.includes('$12.50') && vpsEn.endsWith('/mo'));
  assert.ok(vpsVi.endsWith('/tháng'));
  assert.ok(vpsCs.endsWith('/měs.'));

  const czkListing: PublicBusinessListingWithMeta = {
    ...phone,
    min_price: 24_990,
    price_currency: 'CZK',
  };
  const czkFormatted = formatBusinessListingPrice(czkListing, 'cs');
  assert.equal(czkFormatted.includes('₫'), false);
  assert.ok(czkFormatted.includes('Kč') || czkFormatted.includes('CZK'));

  // 5. Periodic VND categories keep localized unit suffixes.
  const internetListing: PublicBusinessListingWithMeta = {
    ...savings,
    item_category_slug: 'internet-telecom',
    category_slug: 'internet-telecom',
    min_price: 220_000,
  };
  assert.equal(
    formatBusinessListingPrice(internetListing, 'vi'),
    '220.000 ₫/tháng'
  );
  assert.equal(
    formatBusinessListingPrice(internetListing, 'en'),
    '220,000 ₫/mo'
  );
  assert.equal(
    formatBusinessListingPrice(internetListing, 'cs'),
    `220${NBSP}000${NBSP}₫/měs.`
  );

  // 6. Unpriced / invalid prices return empty string.
  assert.equal(formatBusinessListingPrice(dental, 'en'), '');
  assert.equal(
    formatBusinessListingPrice(
      { ...dental, min_price: 0, price_vnd: -100 },
      'vi'
    ),
    ''
  );
}

function testFilteringSortingAndFacets() {
  // 1. Default sort is newest (created_at descending).
  const newestIds = filterAndSortBusinessListings(
    SAMPLE_LISTINGS,
    DEFAULT_BUSINESS_LISTINGS_URL_STATE,
    'vi'
  ).map((l) => l.id);
  assert.deepEqual(newestIds, [
    'listing-savings-2',
    'listing-vps-4',
    'listing-ac-1',
    'listing-phone-5',
    'listing-dental-3',
  ]);

  // 2. Diacritic-insensitive search against localized category label in Vietnamese.
  const acSearchVi = filterAndSortBusinessListings(
    SAMPLE_LISTINGS,
    { q: 'dieu hoa', role: 'all', kind: 'all', sort: 'newest' },
    'vi'
  );
  assert.deepEqual(
    acSearchVi.map((l) => l.id),
    ['listing-ac-1']
  );

  const dentalSearchCs = filterAndSortBusinessListings(
    SAMPLE_LISTINGS,
    { q: 'zubni', role: 'all', kind: 'all', sort: 'newest' },
    'cs'
  );
  assert.deepEqual(
    dentalSearchCs.map((l) => l.id),
    ['listing-dental-3']
  );

  // 3. Role filter.
  assert.deepEqual(
    filterAndSortBusinessListings(
      SAMPLE_LISTINGS,
      { q: '', role: 'service_provider', kind: 'all', sort: 'newest' },
      'en'
    ).map((l) => l.id),
    ['listing-savings-2', 'listing-vps-4']
  );

  // 4. Kind filter supports both ListingKind and CanonicalCategorySlug.
  assert.deepEqual(
    filterAndSortBusinessListings(
      SAMPLE_LISTINGS,
      { q: '', role: 'all', kind: 'product', sort: 'newest' },
      'en'
    ).map((l) => l.id),
    ['listing-ac-1', 'listing-phone-5']
  );
  assert.deepEqual(
    filterAndSortBusinessListings(
      SAMPLE_LISTINGS,
      { q: '', role: 'all', kind: 'bank-savings', sort: 'newest' },
      'en'
    ).map((l) => l.id),
    ['listing-savings-2']
  );

  // 5. Sort by rating (highest first, unrated at bottom).
  assert.deepEqual(
    filterAndSortBusinessListings(
      SAMPLE_LISTINGS,
      { q: '', role: 'all', kind: 'all', sort: 'rating' },
      'en'
    ).map((l) => l.id),
    [
      'listing-dental-3',
      'listing-ac-1',
      'listing-phone-5',
      'listing-savings-2',
      'listing-vps-4',
    ]
  );

  // 6. Sort by reviews (most reviewed first).
  assert.deepEqual(
    filterAndSortBusinessListings(
      SAMPLE_LISTINGS,
      { q: '', role: 'all', kind: 'all', sort: 'reviews' },
      'en'
    ).map((l) => l.id),
    [
      'listing-ac-1',
      'listing-phone-5',
      'listing-savings-2',
      'listing-dental-3',
      'listing-vps-4',
    ]
  );

  // 7. Sort by price_asc & price_desc (unpriced at bottom, VND grouped before PCT before USD).
  assert.deepEqual(
    filterAndSortBusinessListings(
      SAMPLE_LISTINGS,
      { q: '', role: 'all', kind: 'all', sort: 'price_asc' },
      'en'
    ).map((l) => l.id),
    [
      'listing-ac-1',
      'listing-phone-5',
      'listing-savings-2',
      'listing-vps-4',
      'listing-dental-3',
    ]
  );
  assert.deepEqual(
    filterAndSortBusinessListings(
      SAMPLE_LISTINGS,
      { q: '', role: 'all', kind: 'all', sort: 'price_desc' },
      'en'
    ).map((l) => l.id),
    [
      'listing-phone-5',
      'listing-ac-1',
      'listing-savings-2',
      'listing-vps-4',
      'listing-dental-3',
    ]
  );

  // 8. Sort by name (A-Z).
  assert.deepEqual(
    filterAndSortBusinessListings(
      SAMPLE_LISTINGS,
      { q: '', role: 'all', kind: 'all', sort: 'name' },
      'en'
    ).map((l) => l.id),
    [
      'listing-vps-4',
      'listing-ac-1',
      'listing-phone-5',
      'listing-dental-3',
      'listing-savings-2',
    ]
  );

  // 9. Facets include present counts and preserve active 0-count URL filters.
  const facets = buildBusinessListingFacets(SAMPLE_LISTINGS, {
    q: '',
    role: 'contractor',
    kind: 'hotels',
    sort: 'newest',
  });
  assert.ok(
    facets.roles.some((r) => r.value === 'contractor' && r.count === 0),
    'facets must retain active URL role even when count is 0'
  );
  assert.ok(
    facets.categories.some((c) => c.value === 'hotels' && c.count === 0),
    'facets must retain active URL category even when count is 0'
  );
  assert.ok(facets.kinds.some((k) => k.value === 'product' && k.count === 2));
}

function testSsrRenderingAndCompliance() {
  const expectedByLocale: Record<'vi' | 'en' | 'cs', readonly string[]> = {
    vi: ['Điều hòa', 'Tiết kiệm', 'Nha khoa', '5,45%/năm', '9.490.000 ₫'],
    en: [
      'Air conditioners',
      'Bank savings',
      'Dental clinics',
      '5.45%/yr',
      '9,490,000 ₫',
    ],
    cs: [
      'Klimatizace',
      'Spoření v bankách',
      'Zubní kliniky',
      `5,45${NBSP}%/rok`,
    ],
  };

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const html = renderWithIntl(
      locale,
      React.createElement(BusinessListingsExplorer, {
        locale,
        businessSlug: 'example-vn',
        listings: SAMPLE_LISTINGS,
      })
    );

    assert.equal(html.includes('\uFFFD'), false, `${locale}: zero mojibake`);
    assert.doesNotMatch(
      html,
      /<select[\s>]/,
      `${locale}: explorer must not render raw <select>`
    );
    assert.doesNotMatch(
      html,
      /object-cover/,
      `${locale}: explorer must never use object-cover`
    );
    assert.doesNotMatch(
      html,
      /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
      `${locale}: explorer must enforce 5-star ratings only`
    );
    assert.doesNotMatch(
      html,
      /[\u2013\u2014]|&[mn]dash;/i,
      `${locale}: explorer must contain zero em-dashes or en-dashes`
    );

    // Zero raw English category slugs rendered inside badge tags.
    assert.doesNotMatch(
      html,
      />(?:air-conditioners|dental-clinics|bank-savings|vps-hosting)</,
      `${locale}: category badges must never render raw English slugs`
    );

    for (const expected of expectedByLocale[locale]) {
      assert.ok(
        html.includes(expected),
        `${locale}: rendered explorer HTML must include "${expected}"`
      );
    }

    // Muted gray empty expert stars render when expert_score_10 is null.
    assert.match(
      html,
      /rate-expert-stars[^"]*is-empty/,
      `${locale}: unrated expert_score_10 must render muted gray empty expert stars`
    );

    // Filtered initialSearch renders only matching cards + reset button.
    const filteredHtml = renderWithIntl(
      locale,
      React.createElement(BusinessListingsExplorer, {
        locale,
        businessSlug: 'example-vn',
        listings: SAMPLE_LISTINGS,
        initialSearch: '?kind=bank-savings',
      })
    );
    assert.match(
      filteredHtml,
      /data-testid="business-listing-card-listing-savings-2"/
    );
    assert.doesNotMatch(
      filteredHtml,
      /data-testid="business-listing-card-listing-ac-1"/
    );
    assert.match(filteredHtml, /data-testid="business-listings-reset-filters"/);

    // No-matches state renders reset button cleanly.
    const noMatchHtml = renderWithIntl(
      locale,
      React.createElement(BusinessListingsExplorer, {
        locale,
        businessSlug: 'example-vn',
        listings: SAMPLE_LISTINGS,
        initialSearch: '?q=no-matching-item-xyz',
      })
    );
    assert.match(noMatchHtml, /data-testid="business-listings-no-matches"/);
    assert.match(noMatchHtml, /data-testid="business-listings-empty-reset"/);

    // Empty business listings omits explorer toolbar.
    const emptyHtml = renderWithIntl(
      locale,
      React.createElement(BusinessListingsExplorer, {
        locale,
        businessSlug: 'example-vn',
        listings: [],
      })
    );
    assert.doesNotMatch(
      emptyHtml,
      /data-testid="business-listings-explorer-controls"/
    );
  }
}

function testSourceHygieneIntentLinkAndCspCaching() {
  // 1. /businesses/[slug] must stay statically cached / ISR to match csp-routes.ts.
  assert.equal(
    isCachedPagePath('/businesses/cellphones-com-vn'),
    true,
    '/businesses/[slug] is listed in CACHED_DETAIL_PAGE_SEGMENTS'
  );

  const pageSrc = readFileSync(
    path.join(webSrcDir, 'app/[locale]/businesses/[slug]/page.tsx'),
    'utf8'
  );
  const ctaSrc = readFileSync(
    path.join(businessCompDir, 'BusinessListingCtaLink.tsx'),
    'utf8'
  );
  const explorerSrc = readFileSync(
    path.join(businessCompDir, 'BusinessListingsExplorer.tsx'),
    'utf8'
  );
  const labelsSrc = readFileSync(
    path.join(businessCompDir, 'business-labels.ts'),
    'utf8'
  );

  assert.doesNotMatch(
    pageSrc,
    /export const dynamic\s*=\s*['"]force-dynamic['"]/,
    'businesses/[slug]/page.tsx must stay cached/ISR (not force-dynamic)'
  );
  assert.match(
    pageSrc,
    /export const revalidate\s*=\s*300\b/,
    'businesses/[slug]/page.tsx must keep revalidate = 300'
  );
  assert.doesNotMatch(
    pageSrc,
    /\bformatPriceVnd\b/,
    'businesses/[slug]/page.tsx must not hardcode formatPriceVnd'
  );

  // 2. Internal navigation in page.tsx, BusinessListingCtaLink.tsx, and BusinessListingsExplorer.tsx uses IntentLink.
  for (const [label, src] of [
    ['businesses/[slug]/page.tsx', pageSrc],
    ['BusinessListingCtaLink.tsx', ctaSrc],
    ['BusinessListingsExplorer.tsx', explorerSrc],
  ] as const) {
    assert.match(
      src,
      /<IntentLink\b/,
      `${label} must use <IntentLink> for internal navigation`
    );
    assert.doesNotMatch(
      src,
      /import\s*\{[^}]*\bLink\b[^}]*\}\s*from\s*['"]@\/lib\/navigation['"]/,
      `${label} must not import eager Link from @/lib/navigation`
    );
    assert.doesNotMatch(
      src,
      /<Link[\s>]/,
      `${label} must not render eager <Link>`
    );
  }

  // 3. Hygiene across all modified/new files.
  for (const [label, src] of [
    ['businesses/[slug]/page.tsx', pageSrc],
    ['BusinessListingCtaLink.tsx', ctaSrc],
    ['BusinessListingsExplorer.tsx', explorerSrc],
    ['business-labels.ts', labelsSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
    assert.doesNotMatch(
      src,
      /\blocalStorage\b|\bsessionStorage\b/,
      `${label} must not touch Web Storage`
    );
    assert.doesNotMatch(
      src,
      /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
      `${label} must not contain 10-point rating text`
    );
  }
}

function testAdversarialHardeningAndReviewEdgeCases() {
  // 1. Sparse arrays & throwing length Proxy must not spin or throw.
  const sparse = new Array<string>(10_000_000);
  sparse[0] = 'first-only';
  const preservedFromSparse = mergeBusinessListingsSearchParams(
    { utm: sparse as unknown as readonly string[] },
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );
  assert.equal(preservedFromSparse.get('utm'), 'first-only');

  const throwingLengthArray = new Proxy([] as string[], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('hostile length');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.deepEqual(
    parseBusinessListingsUrlState({ q: throwingLengthArray }),
    DEFAULT_BUSINESS_LISTINGS_URL_STATE
  );

  // 2. Oversized first param clamps q and blocks duplicate enum override.
  const longQ = 'x'.repeat(13_000);
  const parsedLongQ = parseBusinessListingsUrlState(
    `?q=${longQ}&q=second&role=${longQ}&role=seller&kind=${longQ}&kind=product`
  );
  assert.equal(parsedLongQ.q.length, MAX_BUSINESS_LISTINGS_QUERY_LENGTH);
  assert.equal(parsedLongQ.role, 'all');
  assert.equal(parsedLongQ.kind, 'all');

  // 3. Default mount sync does not rewrite unrelated query params (%20 or valueless ?ref).
  let untouchedCalls = 0;
  const untouchedHistory: BusinessProfileHistoryLike = {
    state: null,
    pushState() {
      untouchedCalls += 1;
    },
    replaceState() {
      untouchedCalls += 1;
    },
  };
  assert.equal(
    hasBusinessListingsUrlParams('?utm_campaign=summer%20sale'),
    false
  );
  assert.equal(hasBusinessListingsUrlParams('?ref'), false);
  assert.equal(hasBusinessListingsUrlParams('?sort=rating'), true);
  assert.equal(
    syncBusinessListingsHistory(
      {
        pathname: '/businesses/acme-vn',
        search: '?utm_campaign=summer%20sale&ref',
        hash: '',
      },
      untouchedHistory,
      DEFAULT_BUSINESS_LISTINGS_URL_STATE,
      { mode: 'replace' }
    ),
    false
  );
  assert.equal(untouchedCalls, 0);

  // 4. Null options and throwing pushState fail closed safely without throwing.
  assert.equal(
    buildBusinessListingsHref(
      DEFAULT_BUSINESS_LISTINGS_URL_STATE,
      null as unknown as undefined
    ),
    '/businesses'
  );
  const throwingHistory: BusinessProfileHistoryLike = {
    state: null,
    pushState() {
      throw new Error('SecurityError');
    },
    replaceState() {
      throw new Error('SecurityError');
    },
  };
  assert.equal(
    syncBusinessListingsHistory(
      { pathname: '/businesses/acme-vn', search: '', hash: '' },
      throwingHistory,
      { q: 'test', role: 'all', kind: 'all', sort: 'newest' },
      null as unknown as undefined
    ),
    false
  );

  // 5. Card category badge falls back to category_slug when item_category_slug is empty/unmapped.
  const fallbackListing: PublicBusinessListingWithMeta = {
    ...SAMPLE_LISTINGS[0]!,
    id: 'listing-fallback-cat',
    item_category_slug: 'unmapped-legacy-slug',
    category_slug: 'air-conditioners',
  };
  const fallbackHtmlVi = renderWithIntl(
    'vi',
    React.createElement(BusinessListingsExplorer, {
      locale: 'vi',
      businessSlug: 'example-vn',
      listings: [fallbackListing],
    })
  );
  assert.ok(
    fallbackHtmlVi.includes(
      'data-testid="business-listing-category-listing-fallback-cat"'
    ) && fallbackHtmlVi.includes('Điều hòa'),
    'card badge must fall back to canonical category_slug when item_category_slug is unmapped'
  );

  // 6. Number.MAX_VALUE non-VND currency must not overflow to Infinity ($∞).
  const hugeUsd: PublicBusinessListingWithMeta = {
    ...SAMPLE_LISTINGS[3]!,
    price_vnd: Number.MAX_VALUE,
    price_currency: 'USD',
  };
  const hugeFormatted = formatBusinessListingPrice(hugeUsd, 'en');
  assert.equal(hugeFormatted.includes('∞'), false);
  assert.equal(hugeFormatted.includes('Infinity'), false);

  // 7. Prototype pollution on currency must not re-denominate VND listings.
  const proto = Object.prototype as Record<string, unknown>;
  try {
    Object.defineProperty(proto, 'currency', {
      value: 'USD',
      configurable: true,
      writable: true,
    });
    assert.equal(
      resolveBusinessListingPriceInfo(SAMPLE_LISTINGS[0]!)?.currency,
      'VND'
    );
  } finally {
    delete proto.currency;
  }

  // 8. Deterministic non-VND currency ordering across locales (CHF < EUR even in cs-CZ).
  const chfListing: PublicBusinessListingWithMeta = {
    ...SAMPLE_LISTINGS[3]!,
    id: 'listing-chf',
    price_vnd: 50,
    price_currency: 'CHF',
  };
  const eurListing: PublicBusinessListingWithMeta = {
    ...SAMPLE_LISTINGS[3]!,
    id: 'listing-eur',
    price_vnd: 50,
    price_currency: 'EUR',
  };
  assert.deepEqual(
    filterAndSortBusinessListings(
      [eurListing, chfListing],
      { q: '', role: 'all', kind: 'all', sort: 'price_asc' },
      'cs'
    ).map((l) => l.id),
    ['listing-chf', 'listing-eur']
  );

  // 9. BusinessListingCtaLink rejects javascript: and protocol-relative open redirects.
  const unsafeInternalHtml = renderWithIntl(
    'en',
    React.createElement(BusinessListingCtaLink, {
      locale: 'en',
      listingName: 'Bad Link',
      publicHref: '//evil.example/phish',
      websiteUrl: 'javascript:alert(1)',
    })
  );
  assert.equal(unsafeInternalHtml, '');

  // 10. BusinessListingsExplorer title IntentLink also sanitizes listing.public_href.
  for (const maliciousHref of [
    '//evil.example/phish',
    'javascript:alert(1)',
    '/\\evil.example/phish',
    'https://evil.example/phish',
    '/products/good\u0000evil',
  ]) {
    const unsafeCardListing: PublicBusinessListingWithMeta = {
      ...SAMPLE_LISTINGS[0]!,
      id: 'listing-unsafe-href',
      title: 'Safe Display Name',
      item_name: 'Safe Display Name',
      public_href: maliciousHref,
      website_url: null,
    };
    const unsafeExplorerHtml = renderWithIntl(
      'en',
      React.createElement(BusinessListingsExplorer, {
        locale: 'en',
        businessSlug: 'example-vn',
        listings: [unsafeCardListing],
      })
    );
    assert.ok(
      unsafeExplorerHtml.includes('Safe Display Name'),
      `expected plain display name for unsafe href ${maliciousHref}`
    );
    assert.equal(
      unsafeExplorerHtml.includes('<a '),
      false,
      `expected zero anchor tags for unsafe href ${maliciousHref}`
    );
  }
}

function main() {
  testCategoryLocalization();
  testUrlStateParsingAndHistorySync();
  testPriceAndRateFormatting();
  testFilteringSortingAndFacets();
  testSsrRenderingAndCompliance();
  testSourceHygieneIntentLinkAndCspCaching();
  testAdversarialHardeningAndReviewEdgeCases();
  console.log('✅ business profile listings explorer suite passed');
}

main();
