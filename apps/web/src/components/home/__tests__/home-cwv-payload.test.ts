import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { getCategorySpecTemplate } from '@repo/shared-data/rules';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  toHeroProductSuggestions,
  type HeroProductSuggestion,
} from '../../../lib/hero-products';
import { formatProductDisplayTitle } from '../../../lib/product-display-title';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '../../../lib/rate-domain-core';
import HomeHeroMessages, {
  pickHomeHeroClientMessages,
} from '../HomeHeroMessages';
import HomeHeroMessagesProvider from '../HomeHeroMessagesProvider';
import { compactHomeHeroProducts } from '../compact-hero-products';
import {
  HOME_ICON_SPRITE_URL,
  HOME_SPRITE_ICON_IDS,
  HomeCategoryIcon,
  HomeIcon,
  HomeReviewStars,
  HomeSpriteIcon,
  type HomeIconName,
} from '../HomeIcon';
import {
  heroCategoryShowsChipSpec,
  heroCategoryShowsStorageSpec,
} from '../HeroSearchInspector';
import { startHeroPendingRequestEffect } from '../HeroInspectPanel';

const testDir = dirname(fileURLToPath(import.meta.url));
const homeDir = join(testDir, '..');
const webRoot = join(testDir, '..', '..', '..', '..');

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
  ...ALL_CANONICAL_CATEGORY_SLUGS,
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

async function runTests() {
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

  // 3. HomeIcon, HomeCategoryIcon, HomeSpriteIcon, HomeReviewStars render
  //    external SVG sprite <use> references with zero inline <path> payloads.
  const spritePath = join(webRoot, 'public/img/home-icons.svg');
  const spriteSrc = readFileSync(spritePath, 'utf8');
  const symbolMatches = [
    ...spriteSrc.matchAll(/<symbol\s+id="([^"]+)"\s+viewBox="([^"]+)">/g),
  ];
  const symbolIds = symbolMatches.map((m) => m[1]!).sort();
  const expectedSymbolIds = HOME_SPRITE_ICON_IDS.map(
    (id) => `home-icon-${id}`
  ).sort();
  assert.deepEqual(
    symbolIds,
    expectedSymbolIds,
    'home-icons.svg <symbol> IDs must match HOME_SPRITE_ICON_IDS 1-to-1'
  );
  for (const match of symbolMatches) {
    assert.equal(
      match[2],
      '0 0 16 16',
      `home-icons.svg symbol "${match[1]}" must preserve 0 0 16 16 viewBox`
    );
  }
  assert.equal(
    /<script\b|\bon[a-z]+\s*=/i.test(spriteSrc),
    false,
    'home-icons.svg must contain zero <script> tags or inline event handlers'
  );

  for (const name of ALL_HOME_ICONS) {
    const html = renderToStaticMarkup(
      React.createElement(HomeIcon, { name, className: 'w-4 h-4' })
    );
    assert.ok(html.includes('<svg'), `HomeIcon("${name}") must render <svg>`);
    assert.ok(
      html.includes(`href="${HOME_ICON_SPRITE_URL}#home-icon-`),
      `HomeIcon("${name}") must reference ${HOME_ICON_SPRITE_URL} sprite symbol`
    );
    assert.equal(
      html.includes('<path'),
      false,
      `HomeIcon("${name}") must not inline <path> data in SSR HTML`
    );
    assert.ok(
      html.includes('aria-hidden="true"'),
      `HomeIcon("${name}") must set aria-hidden="true"`
    );
  }

  for (const iconKey of HOME_SPRITE_ICON_IDS) {
    const html = renderToStaticMarkup(
      React.createElement(HomeSpriteIcon, {
        name: iconKey,
      })
    );
    assert.ok(
      html.includes(`href="${HOME_ICON_SPRITE_URL}#home-icon-${iconKey}"`),
      `HomeSpriteIcon("${iconKey}") must reference #home-icon-${iconKey}`
    );
    assert.ok(
      html.includes('aria-hidden="true"'),
      `HomeSpriteIcon("${iconKey}") defaults to decorative aria-hidden="true"`
    );
  }

  const labelledIconHtml = renderToStaticMarkup(
    React.createElement(HomeSpriteIcon, {
      name: 'checkCircleFill',
      role: 'img',
      'aria-label': 'Official Mall',
    })
  );
  assert.ok(labelledIconHtml.includes('role="img"'));
  assert.ok(labelledIconHtml.includes('aria-label="Official Mall"'));
  assert.equal(
    labelledIconHtml.includes('aria-hidden="true"'),
    false,
    'HomeSpriteIcon with role="img" and aria-label must not hide from assistive tech'
  );

  for (const slug of ALL_CATEGORY_SLUGS) {
    const html = renderToStaticMarkup(
      React.createElement(HomeCategoryIcon, { slug })
    );
    assert.ok(
      html.includes('<svg') &&
        html.includes(`href="${HOME_ICON_SPRITE_URL}#home-icon-`) &&
        html.includes('aria-hidden="true"'),
      `HomeCategoryIcon("${slug}") must render decorative sprite <svg aria-hidden="true">`
    );
    assert.equal(
      html.includes('<path'),
      false,
      `HomeCategoryIcon("${slug}") must not inline <path> data`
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

  // 4. Home JS headroom guards (DOS/Rate#3826):
  //    - HomeIcon.tsx is a server-safe module with zero 'use client' and zero react-icons imports.
  //    - HeroSearchInspector.tsx imports zero react-icons, zero @repo/shared-data/rules,
  //      and lazy-loads HeroInspectPanel via next/dynamic (ssr: false).
  //    - HeroInspectPanel.tsx imports zero react-icons.
  const homeIconSrc = readFileSync(join(homeDir, 'HomeIcon.tsx'), 'utf8');
  const heroSearchSrc = readFileSync(
    join(homeDir, 'HeroSearchInspector.tsx'),
    'utf8'
  );
  const heroInspectSrc = readFileSync(
    join(homeDir, 'HeroInspectPanel.tsx'),
    'utf8'
  );

  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const homeIconCode = stripComments(homeIconSrc);
  const heroSearchCode = stripComments(heroSearchSrc);
  const heroInspectCode = stripComments(heroInspectSrc);

  assert.equal(
    /['"]use client['"]/.test(homeIconCode),
    false,
    'HomeIcon.tsx must not carry a "use client" directive'
  );
  assert.equal(
    /react-icons/.test(homeIconCode),
    false,
    'HomeIcon.tsx must not import react-icons'
  );
  assert.equal(
    /react-icons/.test(heroSearchCode),
    false,
    'HeroSearchInspector.tsx must not import react-icons'
  );
  assert.equal(
    /@repo\/shared-data\/rules/.test(heroSearchCode),
    false,
    'HeroSearchInspector.tsx must not statically import @repo/shared-data/rules'
  );
  assert.match(
    heroSearchCode,
    /dynamic\(\s*\(\)\s*=>\s*import\(['"]\.\/HeroInspectPanel['"]\)\s*,\s*\{[\s\S]*?ssr:\s*false/,
    'HeroSearchInspector.tsx must lazy-load HeroInspectPanel via next/dynamic with ssr: false'
  );
  assert.equal(
    /^\s*import\s+(?!type\b)[^;\n]*['"]\.\/HeroInspectPanel['"]/m.test(
      heroSearchCode
    ),
    false,
    'HeroSearchInspector.tsx must not have a static runtime import of HeroInspectPanel'
  );
  assert.equal(
    /react-icons/.test(heroInspectCode),
    false,
    'HeroInspectPanel.tsx must not import react-icons'
  );

  // 5. Parity lock: Mode 1 lightweight chip/storage gating matches getCategorySpecTemplate
  //    across all canonical category slugs, edge strings, and non-string runtime inputs.
  for (const slug of [
    ...ALL_CATEGORY_SLUGS,
    '',
    '  SMARTPHONES  ',
    '  BANK-SAVINGS  ',
    'EARBUDS',
    'TVS',
    '__proto__',
  ]) {
    const template = getCategorySpecTemplate(slug);
    assert.equal(
      heroCategoryShowsChipSpec(slug),
      template.keySpecs.includes('chip'),
      `heroCategoryShowsChipSpec("${slug}") must match getCategorySpecTemplate`
    );
    assert.equal(
      heroCategoryShowsStorageSpec(slug),
      template.storage,
      `heroCategoryShowsStorageSpec("${slug}") must match getCategorySpecTemplate`
    );
  }
  for (const invalidSlug of [null, undefined, 42, {}, []]) {
    assert.equal(
      heroCategoryShowsChipSpec(invalidSlug),
      true,
      'heroCategoryShowsChipSpec must safely default to true on non-string inputs'
    );
    assert.equal(
      heroCategoryShowsStorageSpec(invalidSlug),
      true,
      'heroCategoryShowsStorageSpec must safely default to true on non-string inputs'
    );
  }

  // 5b. StrictMode double-effect lifecycle test for Mode 1 -> Mode 2 pending URL handoff:
  //     mount #1 starts lookup -> StrictMode cleanup aborts -> remount #2 re-runs lookup,
  //     clears loading, and consumes pending request once settled.
  const runPendingLifecycleChecks = async () => {
    const lastHandledSeqRef = { current: 0 };
    let mounted = true;
    let loading = false;
    const consumedSeqs: number[] = [];
    const lookupQueries: string[] = [];
    const pendingResolvers: Array<() => void> = [];

    const pending = { query: 'https://shopee.vn/item-i.1.2', seq: 1 };

    // Mount #1
    const cleanup1 = startHeroPendingRequestEffect(pending, lastHandledSeqRef, {
      isMounted: () => mounted,
      runLookup: (q) => {
        lookupQueries.push(q);
        loading = true;
        return new Promise<void>((resolve) => {
          pendingResolvers.push(resolve);
        });
      },
      onConsumed: (seq) => consumedSeqs.push(seq),
      onAbortedCleanup: () => {
        loading = false;
      },
    });
    assert.equal(lookupQueries.length, 1);
    assert.equal(loading, true);
    assert.equal(lastHandledSeqRef.current, 1);
    assert.deepEqual([...consumedSeqs], []);

    // StrictMode simulated unmount cleanup (Effect 1 sets mounted=false before Effect 2 cleanup)
    mounted = false;
    cleanup1();
    assert.equal(
      lastHandledSeqRef.current,
      0,
      'StrictMode cleanup mid-flight must rewind lastHandledSeqRef so remount re-triggers'
    );
    assert.equal(
      loading,
      false,
      'StrictMode cleanup mid-flight must reset loading so button never sticks disabled'
    );
    // Resolve aborted first fetch after cleanup
    pendingResolvers[0]?.();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(
      [...consumedSeqs],
      [],
      'Aborted mount #1 lookup must not consume pending request'
    );

    // StrictMode simulated remount #2 with preserved refs and same pendingRequest
    mounted = true;
    const cleanup2 = startHeroPendingRequestEffect(pending, lastHandledSeqRef, {
      isMounted: () => mounted,
      runLookup: (q) => {
        lookupQueries.push(q);
        loading = true;
        return new Promise<void>((resolve) => {
          pendingResolvers.push(() => {
            loading = false;
            resolve();
          });
        });
      },
      onConsumed: (seq) => consumedSeqs.push(seq),
      onAbortedCleanup: () => {
        loading = false;
      },
    });
    assert.equal(lookupQueries.length, 2, 'Remount #2 must re-run lookup');
    assert.equal(loading, true);
    assert.equal(lastHandledSeqRef.current, 1);

    // Settle remount #2 lookup
    pendingResolvers[1]?.();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(loading, false);
    assert.deepEqual(
      [...consumedSeqs],
      [1],
      'Settled remount #2 lookup must consume pending seq 1 once'
    );

    // Post-settle cleanup (when parent clears pendingRequest to null) must NOT rewind seq
    cleanup2();
    assert.equal(
      lastHandledSeqRef.current,
      1,
      'Cleanup after settled lookup must keep lastHandledSeqRef advanced'
    );
  };

  await runPendingLifecycleChecks();

  // 6. Static runtime import-graph guard (DOS/Rate#3848):
  //    Walk every Home (/) shell client module reachable from app/[locale]/layout.tsx
  //    and app/[locale]/page.tsx (plus WatchlistQuickToggle and use-deal-radar) and
  //    verify zero static runtime paths to react-icons or @repo/shared-data/rules.
  const srcRoot = join(webRoot, 'src');
  const stripForImportScan = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const isUseClientFile = (src: string) =>
    /^(?:\s*(?:'use client'|"use client")\s*;?)/.test(stripForImportScan(src));
  const resolveLocalImport = (
    fromFile: string,
    specifier: string
  ): string | null => {
    let base: string;
    if (specifier.startsWith('@/')) {
      base = join(srcRoot, specifier.slice(2));
    } else if (specifier.startsWith('.')) {
      base = resolve(dirname(fromFile), specifier);
    } else {
      return null;
    }
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mjs`,
      `${base}.js`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    }
    return null;
  };
  const extractStaticRuntimeSpecifiers = (src: string): string[] => {
    const code = stripForImportScan(src);
    const out: string[] = [];
    // Static runtime imports (skip `import type ...` and type-only specifier lists).
    const importRe =
      /(?:^|[;\n])[ \t]*import[ \t]+(?!type\b)([^;'"`]+)[ \t]+from[ \t]+['"]([^'"\n]+)['"]/g;
    for (const m of code.matchAll(importRe)) {
      const clause = m[1]?.trim() ?? '';
      const spec = m[2]!;
      // If clause is strictly `{ type Foo, type Bar }`, treat as type-only.
      if (clause.startsWith('{') && clause.endsWith('}')) {
        const inner = clause.slice(1, -1).trim();
        const items = inner
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) {
          continue;
        }
      }
      out.push(spec);
    }
    // Side-effect imports: `import '...'`
    const sideEffectRe = /(?:^|[;\n])[ \t]*import[ \t]+['"]([^'"\n]+)['"]/g;
    for (const m of code.matchAll(sideEffectRe)) {
      out.push(m[1]!);
    }
    // Runtime re-exports: `export { ... } from '...'`, `export * from '...'`, or `export * as ns from '...'`
    const exportRe =
      /(?:^|[;\n])[ \t]*export[ \t]+(?!type\b)(\*(?:[ \t]+as[ \t]+[A-Za-z_$][\w$]*)?|\{[^;{}]*\})[ \t]+from[ \t]+['"]([^'"\n]+)['"]/g;
    for (const m of code.matchAll(exportRe)) {
      const clause = m[1]?.trim() ?? '';
      const spec = m[2]!;
      if (clause.startsWith('{') && clause.endsWith('}')) {
        const inner = clause.slice(1, -1).trim();
        const items = inner
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) {
          continue;
        }
      }
      out.push(spec);
    }
    return out;
  };

  // Discover all 'use client' roots reachable from layout.tsx and page.tsx.
  const homeEntryFiles = [
    join(srcRoot, 'app/[locale]/layout.tsx'),
    join(srcRoot, 'app/[locale]/page.tsx'),
  ];
  const discoveredClientRoots = new Set<string>();
  const serverVisited = new Set<string>();
  const serverQueue = [...homeEntryFiles];
  while (serverQueue.length > 0) {
    const file = serverQueue.shift()!;
    if (serverVisited.has(file)) continue;
    serverVisited.add(file);
    const src = readFileSync(file, 'utf8');
    if (isUseClientFile(src)) {
      discoveredClientRoots.add(file);
      continue;
    }
    for (const spec of extractStaticRuntimeSpecifiers(src)) {
      const next = resolveLocalImport(file, spec);
      if (next && !serverVisited.has(next)) {
        serverQueue.push(next);
      }
    }
  }

  const discoveredRelRoots = [...discoveredClientRoots].map((f) =>
    relative(srcRoot, f).replace(/\\/g, '/')
  );
  for (const requiredRoot of [
    'app/[locale]/components/navbar/NavbarDarkDynamic.tsx',
    'app/[locale]/components/back-to-top.tsx',
    'components/compare/CompareTrayBar.tsx',
    'components/home/LazyHeroSearchInspector.tsx',
  ]) {
    assert.ok(
      discoveredRelRoots.includes(requiredRoot),
      `Expected Home shell client graph discovery to include ${requiredRoot}`
    );
  }
  assert.equal(
    discoveredRelRoots.includes('components/home/HeroSearchInspector.tsx'),
    false,
    'Home (/) must defer HeroSearchInspector behind LazyHeroSearchInspector (DOS/Rate#4037)'
  );
  assert.equal(
    discoveredRelRoots.includes('components/home/HeroSearchSsrFacade.tsx'),
    false,
    'HeroSearchSsrFacade must stay a pure Server Component outside the client root graph (DOS/Rate#4037)'
  );

  // Also include deferred HeroSearchInspector, watchlist & deal-radar client leaf hooks that must stay zero-rules.
  const clientRootsToCheck = [
    ...discoveredClientRoots,
    join(srcRoot, 'components/home/HeroSearchInspector.tsx'),
    join(srcRoot, 'components/watchlist/WatchlistQuickToggle.tsx'),
    join(srcRoot, 'components/radar/use-deal-radar.ts'),
  ];

  const bannedRe = /^(?:react-icons(?:\/|$)|@repo\/shared-data\/rules(?:\/|$))/;
  const graphViolations: string[] = [];
  for (const root of clientRootsToCheck) {
    const visited = new Set<string>();
    const queue: Array<{ file: string; chain: string[] }> = [
      { file: root, chain: [relative(srcRoot, root).replace(/\\/g, '/')] },
    ];
    while (queue.length > 0) {
      const { file, chain } = queue.shift()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const src = readFileSync(file, 'utf8');
      for (const spec of extractStaticRuntimeSpecifiers(src)) {
        if (bannedRe.test(spec)) {
          graphViolations.push(`${chain.join(' -> ')} -> ${spec}`);
          continue;
        }
        const next = resolveLocalImport(file, spec);
        if (next && !visited.has(next)) {
          queue.push({
            file: next,
            chain: [...chain, relative(srcRoot, next).replace(/\\/g, '/')],
          });
        }
      }
    }
  }
  assert.deepEqual(
    graphViolations,
    [],
    `Home shell client chunks must not statically import react-icons or @repo/shared-data/rules (DOS/Rate#3848):\n${graphViolations.join('\n')}`
  );

  // 6b. DOS/Rate#3911: CompareTrayBar shell lazy-loads CompareTrayBarContent and keeps UI primitives out of initial chunk.
  const compareTrayShellSrc = readFileSync(
    join(srcRoot, 'components/compare/CompareTrayBar.tsx'),
    'utf8'
  );
  const compareTrayShellSpecs =
    extractStaticRuntimeSpecifiers(compareTrayShellSrc);
  assert.match(
    compareTrayShellSrc,
    /lazy\s*\(\s*\(\)\s*=>\s*import\(\s*['"]\.\/CompareTrayBarContent['"]\s*\)\s*\)/,
    'CompareTrayBar.tsx must lazy-load CompareTrayBarContent via React.lazy'
  );
  for (const forbiddenSpec of [
    './CompareTrayBarContent',
    '@/lib/navigation',
    '@/components/elementary/IntentLink',
    '@/components/elementary/IconSprite',
    '@/components/elementary/ImagePlaceholder',
    '@/components/elementary/ProductImage',
    '@/components/ui/badge',
    '@/components/ui/button',
    '@/components/ui/card',
    '@/lib/combo-cart-links',
    '@/lib/listing-price-currency',
  ]) {
    assert.equal(
      compareTrayShellSpecs.includes(forbiddenSpec),
      false,
      `CompareTrayBar.tsx shell must not statically import ${forbiddenSpec}`
    );
  }

  // 6c. DOS/Rate#4037: Homepage wires LazyHeroSearchInspector + HeroSearchSsrFacade
  //     inside <HomeHeroMessages> and drops eager HeroSearchInspector + deal-radar-client.
  const homePageSrc = readFileSync(
    join(srcRoot, 'app/[locale]/page.tsx'),
    'utf8'
  );
  const heroFacadeSrc = readFileSync(
    join(homeDir, 'HeroSearchSsrFacade.tsx'),
    'utf8'
  );
  const lazyHeroSrc = readFileSync(
    join(homeDir, 'LazyHeroSearchInspector.tsx'),
    'utf8'
  );
  const homePageSpecs = extractStaticRuntimeSpecifiers(homePageSrc);
  assert.equal(
    homePageSpecs.includes('@/components/home/HeroSearchInspector'),
    false,
    'app/[locale]/page.tsx must not statically import HeroSearchInspector (DOS/Rate#4037)'
  );
  assert.ok(
    homePageSpecs.includes('@/components/home/LazyHeroSearchInspector') &&
      homePageSpecs.includes('@/components/home/HeroSearchSsrFacade'),
    'app/[locale]/page.tsx must statically import LazyHeroSearchInspector and HeroSearchSsrFacade'
  );
  assert.match(
    homePageSrc,
    /<HomeHeroMessages[\s\S]*?<LazyHeroSearchInspector[\s\S]*?ssrFallback=\{<HeroSearchSsrFacade\s*\/>\}/,
    'app/[locale]/page.tsx must render LazyHeroSearchInspector with HeroSearchSsrFacade inside HomeHeroMessages'
  );
  assert.equal(
    isUseClientFile(heroFacadeSrc),
    false,
    'HeroSearchSsrFacade.tsx must be a pure Server Component with zero "use client" directive'
  );
  assert.equal(
    isUseClientFile(lazyHeroSrc),
    true,
    'LazyHeroSearchInspector.tsx must carry a "use client" directive'
  );
  assert.deepEqual(
    extractStaticRuntimeSpecifiers(lazyHeroSrc),
    ['react'],
    'LazyHeroSearchInspector.tsx must keep React-only static runtime imports (0 B HeroSearchInspector / deal-radar-client on initial paint)'
  );
  assert.match(
    lazyHeroSrc,
    /import\(\s*['"]\.\/HeroSearchInspector['"]\s*\)/,
    'LazyHeroSearchInspector.tsx must dynamically import ./HeroSearchInspector'
  );
  assert.match(
    lazyHeroSrc,
    /React\.lazy\(/,
    'LazyHeroSearchInspector.tsx must use React.lazy'
  );

  // 7. Source hygiene on homepage CWV files (no em/en dashes, no /10).
  for (const [label, src] of [
    ['HomeIcon.tsx', homeIconSrc],
    ['HeroSearchInspector.tsx', heroSearchSrc],
    ['HeroSearchSsrFacade.tsx', heroFacadeSrc],
    ['LazyHeroSearchInspector.tsx', lazyHeroSrc],
    ['HeroInspectPanel.tsx', heroInspectSrc],
    [
      'HomeHeroMessages.tsx',
      readFileSync(join(homeDir, 'HomeHeroMessages.tsx'), 'utf8'),
    ],
    [
      'HomeHeroMessagesProvider.tsx',
      readFileSync(join(homeDir, 'HomeHeroMessagesProvider.tsx'), 'utf8'),
    ],
    [
      'compact-hero-products.ts',
      readFileSync(join(homeDir, 'compact-hero-products.ts'), 'utf8'),
    ],
    [
      'rate-domain-shell.ts',
      readFileSync(join(srcRoot, 'lib/rate-domain-shell.ts'), 'utf8'),
    ],
    [
      'deal-radar-client.ts',
      readFileSync(join(srcRoot, 'lib/deal-radar-client.ts'), 'utf8'),
    ],
    ['home-icons.svg', spriteSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must not contain em/en dashes`
    );
    assert.equal(
      /\/10\b/.test(src),
      false,
      `${label} must not contain /10 score display`
    );
  }

  console.warn('  home CWV payload helper suite passed');
}

runTests().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
