import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  toHeroProductSuggestions,
  type HeroProductSuggestion,
} from '../../../lib/hero-products';
import { formatProductDisplayTitle } from '../../../lib/product-display-title';
import HomeHeroMessages, {
  pickHomeHeroClientMessages,
} from '../HomeHeroMessages';
import HomeHeroMessagesProvider from '../HomeHeroMessagesProvider';
import { compactHomeHeroProducts } from '../compact-hero-products';
import {
  HomeCategoryIcon,
  HomeIcon,
  HomeReviewStars,
  type HomeIconName,
} from '../HomeIcon';

const testDir = dirname(fileURLToPath(import.meta.url));
const homeDir = join(testDir, '..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const LOCALE_MESSAGES = [
  ['vi', viMessages as unknown as Record<string, unknown>],
  ['en', enMessages as unknown as Record<string, unknown>],
  ['cs', csMessages as unknown as Record<string, unknown>],
] as const;

const EXPECTED_HERO_VERDICT_KEYS = [
  'labelFake',
  'labelSuspicious',
  'labelGenuine',
  'labelHistoricLow',
  'labelNormal',
  'explainFake',
  'explainSuspicious',
  'explainGenuine',
  'explainHistoricLow',
  'explainNormal',
] as const;

const ALL_HOME_ICONS: readonly HomeIconName[] = [
  'arrowLeftRight',
  'arrowRight',
  'batteryHalf',
  'checkCircleFill',
  'cpu',
  'display',
  'exclamationTriangle',
  'graphDownArrow',
  'graphUpArrow',
  'phone',
  'shieldCheck',
  'shieldExclamation',
  'shop',
  'starFill',
  'trophy',
  'tv',
];

const ALL_CATEGORY_SLUGS = [
  'smartphones',
  'laptops',
  'tablets',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'banks',
  'bank-branches',
  'internet-telecom',
  'telecom-providers',
  'supplements',
  'cosmetics',
  'spas-aesthetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'real-estate-developers',
  'homestays',
  'dental-clinics',
  'hospitals-clinics',
  'gyms-fitness',
  'english-centers',
  'schools',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'hosting-providers',
  'real-estate-projects',
  'real-estate-contractors',
  'property-management',
  'chains',
  'unknown-category-fallback',
] as const;

function HeroTranslationProbe() {
  const tHero = useTranslations('heroSearch');
  const tVerdict = useTranslations('priceVerdict');
  const tStar = useTranslations('starRating');
  const tCompare = useTranslations('compare');
  const tDeals = useTranslations('deals');
  const tWatchlist = useTranslations('watchlist');
  return React.createElement(
    'div',
    { 'data-testid': 'hero-probe' },
    `${tHero('searchPlaceholder')}|${tVerdict('labelFake')}|${tVerdict('explainNormal', { current: '10', median: '12' })}|${tStar('aria', { value: '4.5' })}|${tCompare('quickToggleAddBtn')}|${tDeals('radarBadgeGenuine')}|${tWatchlist('quickToggleBtnUnwatched')}`
  );
}

function OverlapNamespaceProbe() {
  const tCompare = useTranslations('compare');
  return React.createElement(
    'div',
    null,
    `${tCompare('quickToggleAddBtn')}|${tCompare('extraKey')}`
  );
}

function renderWithZeroConsoleErrors(element: React.ReactElement): string {
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
    origError(...args);
  };
  try {
    return renderToStaticMarkup(element);
  } finally {
    console.error = origError;
    assert.equal(
      errors.length,
      0,
      `Expected zero console.error / MISSING_MESSAGE calls during render (got ${errors.length})`
    );
  }
}

function runTests() {
  // 1. pickHomeHeroClientMessages ships ONLY heroSearch + 10 priceVerdict keys
  //    and excludes shared layout namespaces and product-detail o* verdict keys.
  for (const [locale, fullMessages] of LOCALE_MESSAGES) {
    const picked = pickHomeHeroClientMessages(fullMessages);
    assert.deepEqual(
      Object.keys(picked).sort(),
      ['heroSearch', 'priceVerdict'],
      `${locale}: pickHomeHeroClientMessages must contain only heroSearch and priceVerdict`
    );

    const verdict = picked.priceVerdict as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(verdict).sort(),
      [...EXPECTED_HERO_VERDICT_KEYS].sort(),
      `${locale}: priceVerdict must keep only the 10 discountVerdictCopy keys`
    );
    assert.equal(
      Object.keys(verdict).some((k) => k.startsWith('o')),
      false,
      `${locale}: product-detail priceVerdict.o* keys must be omitted from homepage payload`
    );

    // Verify HomeHeroMessages merges delta on top of LocaleLayout's shared messages
    // with zero MISSING_MESSAGE / FORMATTING_ERROR warnings.
    const sharedMessages = pickClientMessages(fullMessages, 'shared');
    const html = renderWithZeroConsoleErrors(
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: sharedMessages,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(
          HomeHeroMessages,
          { messages: fullMessages },
          React.createElement(HeroTranslationProbe)
        )
      )
    );
    assert.ok(
      html.includes('data-testid="hero-probe"'),
      `${locale}: HomeHeroMessages must render merged translations cleanly`
    );
    const heroNs = fullMessages.heroSearch as Record<string, string>;
    const verdictNs = fullMessages.priceVerdict as Record<string, string>;
    const compareNs = fullMessages.compare as Record<string, string>;
    const dealsNs = fullMessages.deals as Record<string, string>;
    const watchlistNs = fullMessages.watchlist as Record<string, string>;
    assert.ok(
      html.includes(heroNs.searchPlaceholder!),
      `${locale}: heroSearch.searchPlaceholder must resolve from HomeHeroMessages delta`
    );
    assert.ok(
      html.includes(verdictNs.labelFake!),
      `${locale}: priceVerdict.labelFake must resolve from HomeHeroMessages delta`
    );
    assert.ok(
      html.includes('10') && html.includes('12'),
      `${locale}: priceVerdict.explainNormal must interpolate arguments`
    );
    assert.ok(
      html.includes('4.5'),
      `${locale}: starRating.aria must resolve from inherited parent provider`
    );
    assert.ok(
      html.includes(compareNs.quickToggleAddBtn!),
      `${locale}: compare.quickToggleAddBtn must inherit from parent LocaleLayout provider`
    );
    assert.ok(
      html.includes(dealsNs.radarBadgeGenuine!),
      `${locale}: deals.radarBadgeGenuine must inherit from parent LocaleLayout provider`
    );
    assert.ok(
      html.includes(watchlistNs.quickToggleBtnUnwatched!),
      `${locale}: watchlist.quickToggleBtnUnwatched must inherit from parent LocaleLayout provider`
    );
  }

  // Verify HomeHeroMessagesProvider merges overlapping namespaces without
  // clobbering parent keys and ignores non-object messages safely.
  const overlapHtml = renderWithZeroConsoleErrors(
    React.createElement(
      IntlProvider,
      {
        locale: 'en',
        messages: { compare: { quickToggleAddBtn: 'Compare' } },
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(
        HomeHeroMessagesProvider,
        { messages: { compare: { extraKey: 'Merged' } } },
        React.createElement(OverlapNamespaceProbe)
      )
    )
  );
  assert.ok(overlapHtml.includes('Compare|Merged'));

  assert.deepEqual(pickHomeHeroClientMessages({}), {});

  // 2. compactHomeHeroProducts strips null/zero/redundant fields while preserving
  //    model, model_key, display-title parity, #3518 authentic_review_count=0,
  //    numeric strings, currency, and non-product entity_type.
  const inputProducts: HeroProductSuggestion[] = [
    {
      id: 'prod-1',
      slug: 'phone-1',
      name: 'Alpha Phone',
      brand: 'Alpha',
      model: 'Phone 1',
      model_key: 'alpha:phone-1',
      variant_name: null,
      category_id: 'cat-phones',
      entity_type: 'product',
      storage_gb: 0,
      min_price: 12_500_000,
      price_unit: null,
      currency: null,
      merchant_count: 3,
      rating_score: 4.6,
      average_rating: 4.6,
      total_reviews: 0,
      authentic_review_count: 0,
      thumbnail: 'https://cdn.example.com/a.jpg',
      images: ['https://cdn.example.com/a.jpg'],
      key_specs: { chip: 'A18', screen: '' },
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
    },
    {
      id: 'place-1',
      slug: 'pho-ha-noi',
      name: 'Pho Ha Noi',
      brand: 'Pho',
      model: 'Pho Ha Noi',
      model_key: 'pho-ha-noi',
      entity_type: 'place',
      min_price: 55_000,
      price_unit: 'bowl',
      currency: 'VND',
      merchant_count: 0,
      rating_score: 0,
      average_rating: 0,
      authentic_review_count: 0,
      thumbnail: null,
      images: ['https://cdn.example.com/pho.jpg'],
      key_specs: {},
      metadata: { category_slug: 'restaurants' },
      specifications: {
        category_slug: 'cafes',
        custom_fields: { size_inch: 55 },
      },
    },
    {
      id: 'tv-1',
      slug: 'samsung-ua55du7700',
      name: 'Smart Tivi Samsung 4K 55 inch UA55DU7700',
      brand: 'Samsung',
      model: 'Smart Tivi Samsung 4K 55 inch UA55DU7700',
      model_key: 'samsung-ua55du7700',
      entity_type: 'product',
      min_price: 11_990_000,
      merchant_count: 2,
      rating_score: 4.7,
      average_rating: 4.7,
      authentic_review_count: 5,
      images: [],
      key_specs: {},
      metadata: { category_slug: 'tvs' },
      specifications: { category_slug: 'tvs' },
    },
  ];

  const compacted = compactHomeHeroProducts(inputProducts);
  assert.equal(compacted.length, 3);

  const first = compacted[0]!;
  assert.equal(
    'entity_type' in first,
    false,
    'default product entity_type omitted'
  );
  assert.equal('storage_gb' in first, false, 'zero storage_gb omitted');
  assert.equal('variant_name' in first, false, 'null variant_name omitted');
  assert.equal('category_id' in first, false, 'redundant category_id omitted');
  assert.equal(
    'images' in first,
    false,
    'images duplicating thumbnail omitted'
  );
  assert.equal('total_reviews' in first, false, 'zero total_reviews omitted');
  assert.equal(
    first.authentic_review_count,
    0,
    '#3518: authentic_review_count=0 must be preserved when average_rating > 0'
  );
  assert.deepEqual(first.key_specs, { chip: 'A18' });
  assert.equal(
    'specifications' in first,
    false,
    'redundant specifications omitted only when category_slug matches metadata'
  );

  const second = compacted[1]!;
  assert.equal(second.entity_type, 'place');
  assert.equal(second.price_unit, 'bowl');
  assert.equal(second.currency, 'VND');
  assert.equal(
    second.model_key,
    'pho-ha-noi',
    'model_key equal to slug must stay preserved for HeroSearchInspector haystack search'
  );
  assert.equal(
    second.model,
    'Pho Ha Noi',
    'model equal to name must stay preserved'
  );
  assert.equal('key_specs' in second, false, 'empty key_specs omitted');
  assert.equal('authentic_review_count' in second, false);
  assert.deepEqual(second.images, ['https://cdn.example.com/pho.jpg']);
  assert.deepEqual(second.specifications, {
    category_slug: 'cafes',
    custom_fields: { size_inch: 55 },
  });

  // Verify TV display title parity when model === name (P1 regression guard).
  const tvOriginal = inputProducts[2]!;
  const tvCompacted = compacted[2]!;
  for (const locale of ['vi', 'en', 'cs'] as const) {
    assert.equal(
      formatProductDisplayTitle(tvCompacted, locale, { categorySlug: 'tvs' }),
      formatProductDisplayTitle(tvOriginal, locale, { categorySlug: 'tvs' }),
      `${locale}: compacted TV must produce identical display title to uncompacted row`
    );
  }

  // Defensive edge cases: numeric strings, Infinity/NaN, mismatched specs slug, non-arrays.
  assert.deepEqual(
    compactHomeHeroProducts(
      null as unknown as readonly HeroProductSuggestion[]
    ),
    []
  );
  const edgeCompacted = compactHomeHeroProducts([
    null as unknown as HeroProductSuggestion,
    {
      id: 'edge-1',
      slug: 'edge-1',
      name: 'Edge Item',
      brand: 'Edge',
      model: 'Edge 1',
      model_key: 'edge-1',
      images: [],
      merchant_count: 0,
      key_specs: {},
      min_price: '4500000' as unknown as number,
      rating_score: Number.POSITIVE_INFINITY,
      average_rating: '4.4' as unknown as number,
      authentic_review_count: '0' as unknown as number,
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'tablets' },
    },
  ]);
  assert.equal(edgeCompacted.length, 1);
  assert.equal(edgeCompacted[0]?.min_price, 4_500_000);
  assert.equal('rating_score' in edgeCompacted[0]!, false);
  assert.equal(edgeCompacted[0]?.average_rating, 4.4);
  assert.equal(edgeCompacted[0]?.authentic_review_count, 0);
  assert.deepEqual(edgeCompacted[0]?.specifications, {
    category_slug: 'tablets',
  });

  // Round-trip through toHeroProductSuggestions preserves entries cleanly.
  const roundTripped = toHeroProductSuggestions(
    compacted as unknown as Parameters<typeof toHeroProductSuggestions>[0]
  );
  assert.equal(roundTripped.length, 3);
  assert.equal(roundTripped[0]?.slug, 'phone-1');
  assert.equal(roundTripped[0]?.authentic_review_count, 0);
  assert.equal(roundTripped[1]?.entity_type, 'place');

  // 3. HomeIcon, HomeCategoryIcon, HomeReviewStars render accessible SVGs.
  for (const name of ALL_HOME_ICONS) {
    const html = renderToStaticMarkup(
      React.createElement(HomeIcon, { name, className: 'w-4 h-4' })
    );
    assert.ok(html.includes('<svg'), `HomeIcon("${name}") must render <svg>`);
    assert.ok(
      html.includes('aria-hidden="true"'),
      `HomeIcon("${name}") must set aria-hidden="true"`
    );
  }

  for (const slug of ALL_CATEGORY_SLUGS) {
    const html = renderToStaticMarkup(
      React.createElement(HomeCategoryIcon, { slug })
    );
    assert.ok(
      html.includes('<svg') && html.includes('aria-hidden="true"'),
      `HomeCategoryIcon("${slug}") must render decorative <svg aria-hidden="true">`
    );
  }

  const starsHtml = renderToStaticMarkup(
    React.createElement(HomeReviewStars, {
      count: 4,
      label: '4 out of 5 stars',
    })
  );
  assert.ok(starsHtml.includes('role="img"'));
  assert.ok(starsHtml.includes('aria-label="4 out of 5 stars"'));
  assert.equal((starsHtml.match(/<svg/g) ?? []).length, 4);
  assert.equal((starsHtml.match(/aria-hidden="true"/g) ?? []).length, 4);

  // Clamping edge cases: 0 -> 1, 9 -> 5, NaN -> 1
  const clampedLow = renderToStaticMarkup(
    React.createElement(HomeReviewStars, { count: 0, label: '1 star' })
  );
  assert.equal((clampedLow.match(/<svg/g) ?? []).length, 1);
  const clampedHigh = renderToStaticMarkup(
    React.createElement(HomeReviewStars, { count: 9, label: '5 stars' })
  );
  assert.equal((clampedHigh.match(/<svg/g) ?? []).length, 5);
  const clampedNaN = renderToStaticMarkup(
    React.createElement(HomeReviewStars, { count: Number.NaN, label: '1 star' })
  );
  assert.equal((clampedNaN.match(/<svg/g) ?? []).length, 1);

  // 4. Source hygiene on new homepage CWV helper files (no em/en dashes, no /10).
  for (const file of [
    'HomeIcon.tsx',
    'HomeHeroMessages.tsx',
    'HomeHeroMessagesProvider.tsx',
    'compact-hero-products.ts',
  ]) {
    const src = readFileSync(join(homeDir, file), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${file} must not contain em/en dashes`
    );
    assert.equal(
      /\/10\b/.test(src),
      false,
      `${file} must not contain /10 score display`
    );
  }

  console.warn('  home CWV payload helper suite passed');
}

runTests();
