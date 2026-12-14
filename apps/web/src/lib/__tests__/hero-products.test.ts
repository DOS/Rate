import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { pickClientMessages } from '../client-messages';
import type { HeroMerchantSuggestion } from '../hero-merchants';
import {
  DISPLAY_TITLE_CUSTOM_FIELD_KEYS,
  MAX_HERO_PRODUCTS,
  type HeroProductSuggestion,
  categorySlugOnly,
  toHeroProductSuggestions,
  withLeaderboardRow,
  withScoringSpecs,
  withoutSpecSheet,
} from '../hero-products';
import { formatProductDisplayTitle } from '../product-display-title';
import {
  MAX_VALID_VND_PRICE,
  parseEcommerceUrlOrQuery,
  type UrlInspectionResult,
} from '../rate-domain';
import {
  buildPopular1v1BattlesForCategory,
  LEADERBOARD_SPEC_FIELDS,
  scoreMasterProductForLeaderboard,
  VALID_LEADERBOARD_CRITERIA,
} from '../leaderboard-engine';

// A catalog row for a client list keeps what cards and links read and drops
// the spec sheet and long texts (DOS/Rate#1353).
const fullRow = {
  id: 'p-1353',
  slug: 'apple-iphone-16-128gb',
  name: 'Apple iPhone 16 128GB',
  min_price: 19_990_000,
  user_rating_weighted: 4.8,
  expert_rating: 9.1,
  metadata: { category_slug: 'smartphones' },
  specifications: {
    category_slug: 'smartphones',
    display: { refresh_rate_hz: 60 },
  },
  spec_provenance: { display: 'registry' },
  expert_review_summary: 'A long expert text',
  description: 'A long description',
} as unknown as MasterProduct;
const slimRow = withoutSpecSheet(fullRow) as MasterProduct &
  Record<string, unknown>;
// The type says what the value is: the dropped texts are null, and a slim row
// is still a catalog row the client components take.
const typedSlim = withoutSpecSheet(fullRow);
const nullDescription: null = typedSlim.description;
const nullSummary: null = typedSlim.expert_review_summary;
const asRow: MasterProduct = typedSlim;
assert.equal(nullDescription, null);
assert.equal(nullSummary, null);
assert.equal(asRow.slug, fullRow.slug);
assert.deepEqual(slimRow.specifications, { category_slug: 'smartphones' });
assert.deepEqual(slimRow.spec_provenance, {});
assert.equal(slimRow.expert_review_summary, null);
assert.equal(slimRow.description, null);
assert.equal(slimRow.min_price, 19_990_000);
assert.equal(slimRow.user_rating_weighted, 4.8);
assert.equal(slimRow.expert_rating, 9.1);
assert.deepEqual(slimRow.metadata, { category_slug: 'smartphones' });
assert.notEqual(slimRow, fullRow, 'the input row is not changed');
assert.equal(
  (fullRow.specifications as { display?: unknown }).display !== undefined,
  true
);

// TV slim rows preserve sanitized, bounded display.size_inch and display.resolution
// across withoutSpecSheet, withScoringSpecs, and toHeroProductSuggestions.
const longResolution = `4K Ultra HD ${'x'.repeat(100)}`;
const tvRowWithDisplay = {
  id: 'tv-2127',
  slug: 'samsung-qa65qn70h',
  name: 'Samsung QA65QN70H',
  brand: 'Samsung',
  model: 'QA65QN70H',
  model_key: 'samsung:qa65qn70h:standard',
  images: [],
  thumbnail: null,
  min_price: 20_000_000,
  merchant_count: 2,
  rating_score: 4.6,
  user_rating_weighted: 4.6,
  average_rating: 4.6,
  category_id: 'cat-tvs',
  variant_name: null,
  key_specs: {},
  storage_gb: null,
  metadata: { category_slug: 'tvs' },
  specifications: {
    category_slug: 'tvs',
    display: {
      size_inch: 65,
      resolution: `\u0000${longResolution}`,
      refresh_rate_hz: 120,
      brightness_nits: 1500,
    },
  },
} as unknown as HeroProductSuggestion & MasterProduct;

const expectedTvDisplay = {
  size_inch: 65,
  resolution: longResolution.slice(0, 64),
};
assert.deepEqual(
  (withoutSpecSheet(tvRowWithDisplay).specifications as Record<string, unknown>)
    .display,
  expectedTvDisplay
);
assert.deepEqual(
  (withScoringSpecs(tvRowWithDisplay).specifications as Record<string, unknown>)
    .display,
  { refresh_rate_hz: 120, ...expectedTvDisplay }
);
assert.deepEqual(
  (
    toHeroProductSuggestions([tvRowWithDisplay])[0]?.specifications as Record<
      string,
      unknown
    >
  )?.display,
  expectedTvDisplay
);

// TV rows with display.resolution only (no valid size_inch) still preserve resolution.
const tvResOnly = {
  ...tvRowWithDisplay,
  specifications: {
    category_slug: 'tvs',
    display: {
      size_inch: 0,
      resolution: '8K\u0007',
    },
  },
} as unknown as HeroProductSuggestion & MasterProduct;
assert.deepEqual(
  (withoutSpecSheet(tvResOnly).specifications as Record<string, unknown>)
    .display,
  { resolution: '8K' }
);

// The category and watchlist pages hand their client lists slim rows.
const page = (route: string) =>
  readFileSync(
    new URL(`../../app/[locale]/${route}/page.tsx`, import.meta.url),
    'utf8'
  );
assert.ok(page('watchlist').includes('catalogProducts.map(withoutSpecSheet)'));
// The category toolbar gets the slim row cut again to its own fields (#3147).
assert.ok(page('smartphones').includes('withoutSpecSheet(p)'));
assert.ok(page('smartphones').includes('toCatalogToolbarRow('));

// A row for a client that ranks or pairs products keeps the spec fields the
// scores read: every criterion scores the same as on the full row
// (DOS/Rate#1515).
const fullSheet = (
  category: string,
  overrides: Record<string, unknown>
): Record<string, unknown> => ({
  category_slug: category,
  battery: {
    capacity_mah: 5000,
    charging: '45W wired, 15W wireless',
    fast_charging_w: 45,
    type: 'Li-Ion',
  },
  camera: {
    main_camera: '200 MP, f/1.7, OIS',
    second_camera: '50 MP periscope',
    front_camera: '12 MP',
    video: '8K@30fps',
  },
  connectivity: {
    bluetooth: '5.3',
    location: 'GPS, GLONASS',
    sensors: 'Fingerprint, accelerometer',
    usb: 'USB Type-C 3.2',
  },
  design: { resistance: 'IP68', weight_g: 218, materials: 'Titanium' },
  display: {
    type: 'Dynamic AMOLED 2X, 120Hz',
    refresh_rate_hz: 120,
    protection: 'Gorilla Armor',
    size_inch: 6.8,
  },
  hardware: { chipset: 'Snapdragon 8 Elite', ram_gb: 12, cpu: 'Octa-core' },
  multimedia: { audio_features: 'Stereo speakers', loudspeaker: 'Yes' },
  availability: { status: 'Available', announced: '2025' },
  ...overrides,
});
const scoringCases: Array<[string, Record<string, unknown>]> = [
  ['smartphones', {}],
  ['smartphones', { display: { refresh_rate_hz: 60, type: 'LCD' } }],
  ['smartphones', { camera: {}, multimedia: {} }],
  ['tablets', { battery: { capacity_mah: 10090 } }],
  ['tablets', {}],
  ['laptops', { hardware: { ram_gb: 32, chipset: 'Apple M4' } }],
  ['smartwatches', { battery: { capacity_mah: 400, charging: 'Fast' } }],
  ['earbuds', { battery: { capacity_mah: 300 }, camera: {} }],
];
const scoringRows = scoringCases.map(
  ([category, overrides], idx) =>
    ({
      id: `p-1515-${idx}`,
      slug: `p-1515-${idx}`,
      name: `Product ${idx}`,
      brand: idx % 2 ? 'Samsung' : 'Apple',
      model: `Model ${idx}`,
      min_price: 10_000_000 + idx * 1_000_000,
      max_price: 12_000_000 + idx * 1_000_000,
      merchant_count: 2 + idx,
      user_rating_weighted: 4 + idx / 10,
      expert_rating: 8 + idx / 10,
      ram_gb: 8,
      storage_gb: 256,
      battery_mah: 5000,
      metadata: { category_slug: category },
      specifications: fullSheet(category, overrides),
    }) as unknown as MasterProduct
);
const scoreFields = (
  row: MasterProduct,
  criterion: (typeof VALID_LEADERBOARD_CRITERIA)[number]
) => {
  const { product: _product, ...scores } = scoreMasterProductForLeaderboard(
    row,
    criterion
  );
  return scores;
};
for (const row of scoringRows) {
  const slim = withScoringSpecs(row) as MasterProduct;
  const slimSpecs = slim.specifications as Record<string, unknown>;
  assert.equal(slimSpecs.availability, undefined, 'no unscored spec group');
  assert.equal(
    (slimSpecs.camera as Record<string, unknown> | undefined)?.main_camera,
    undefined,
    'no unscored spec field'
  );
  for (const criterion of VALID_LEADERBOARD_CRITERIA) {
    assert.deepEqual(
      scoreFields(slim, criterion),
      scoreFields(row, criterion),
      `${row.slug} ${criterion}`
    );
  }
}
const pairSlugs = (
  rows: MasterProduct[],
  category: 'smartphones' | 'tablets'
) =>
  buildPopular1v1BattlesForCategory(rows, category).map((b) => [
    b.productA.slug,
    b.productB.slug,
    b.winnerSlug,
  ]);
for (const category of ['smartphones', 'tablets'] as const) {
  assert.deepEqual(
    pairSlugs(
      scoringRows.map((r) => withScoringSpecs(r) as MasterProduct),
      category
    ),
    pairSlugs(scoringRows, category),
    `popular pairs in ${category}`
  );
}
// The scores read no spec field: a criterion score is never derived from
// the specs (DOS/Rate#1143). Any spec a later change reads must be kept.
const engineSrc = readFileSync(
  new URL('../leaderboard-engine.ts', import.meta.url),
  'utf8'
);
const readSpecs = [
  ...engineSrc.matchAll(/\bspecs\??\.([a-z_]+)\??\.([a-z_]+)/g),
];
assert.equal(readSpecs.length, 0, 'the scoring file reads no spec field');
for (const [, group, field] of readSpecs) {
  const kept = (LEADERBOARD_SPEC_FIELDS as Record<string, readonly string[]>)[
    group!
  ];
  assert.ok(kept?.includes(field!), `specs.${group}.${field} is kept`);
}
// The leaderboard Hub page ships compact previews while its on-demand rows
// route builds slim scoring rows in one shared server module
// (DOS/Rate#2229, #3918).
assert.ok(page('leaderboard').includes('buildLeaderboardHubPreviews('));
assert.ok(
  readFileSync(
    new URL('../../app/api/leaderboard-rows/route.ts', import.meta.url),
    'utf8'
  ).includes('buildLeaderboardCategoryPayload(')
);
assert.ok(
  readFileSync(
    new URL('../../server/rate/leaderboard-rows.ts', import.meta.url),
    'utf8'
  ).includes('formatted.map(withLeaderboardRow)')
);
assert.ok(page('compare').includes('catalogCandidates.map(withScoringSpecs)'));
assert.ok(page('compare/[versus]').includes('directory.map(withScoringSpecs)'));

// DOS/Rate#1719: HeroSearchInspector trust badge tones, 0-review suppression,
// 0 VND / unpriced suppression, CompareQuickToggle categoryPath, and tab a11y.
async function testHeroSearchInspector() {
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  const {
    default: HeroSearchInspector,
    buildHeroCompareItem,
    formatHeroInspectorPriceVnd,
    resolveHeroItemEntityType,
    resolveHeroMerchantTrustBadge,
    sanitizeHeroInspectorPriceVnd,
  } = await import('../../components/home/HeroSearchInspector');
  const { default: HeroInspectPanel, resolveHeroReviewAuthenticityDisplay } =
    await import('../../components/home/HeroInspectPanel');
  const { HomeCategoryIcon } = await import('../../components/home/HomeIcon');
  const { normalizeTrayItem } =
    await import('../../components/compare/compare-tray');

  assert.equal(resolveHeroMerchantTrustBadge(null), null);
  assert.equal(resolveHeroMerchantTrustBadge({ trust_score: null }), null);
  assert.equal(resolveHeroMerchantTrustBadge({ trust_score: '' }), null);
  assert.equal(resolveHeroMerchantTrustBadge({ trust_score: '0x50' }), null);
  assert.equal(resolveHeroMerchantTrustBadge({ trust_score: '0b1010' }), null);
  assert.equal(resolveHeroMerchantTrustBadge({ trust_score: '0o77' }), null);
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: '\u000085' })?.score,
    85
  );
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: Number.NaN }),
    null
  );

  // Fallback riskScore = 100 - trustScore thresholds (< 20 good, 20..49 warn, >= 50 bad).
  assert.deepEqual(resolveHeroMerchantTrustBadge({ trust_score: 81 }), {
    score: 81,
    tone: 'good',
    variant: 'success',
  });
  assert.deepEqual(resolveHeroMerchantTrustBadge({ trust_score: 80 }), {
    score: 80,
    tone: 'warn',
    variant: 'warning',
  });
  assert.deepEqual(resolveHeroMerchantTrustBadge({ trust_score: 51 }), {
    score: 51,
    tone: 'warn',
    variant: 'warning',
  });
  assert.deepEqual(resolveHeroMerchantTrustBadge({ trust_score: 50 }), {
    score: 50,
    tone: 'bad',
    variant: 'danger',
  });
  assert.deepEqual(resolveHeroMerchantTrustBadge({ trust_score: 32 }), {
    score: 32,
    tone: 'bad',
    variant: 'danger',
  });

  // Explicit risk_score takes precedence over 100 - trust_score.
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: 90, risk_score: 55 })?.tone,
    'bad'
  );
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: 90, risk_score: 25 })?.tone,
    'warn'
  );
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: 40, risk_score: 10 })?.tone,
    'good'
  );

  // Fractional trust/risk scores near thresholds classify identically in Mode 1 and Mode 2.
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: 80.4 })?.tone,
    resolveHeroMerchantTrustBadge({ trust_score: 80.4, risk_score: 19.6 })?.tone
  );
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: 80.4 })?.tone,
    'good'
  );
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: 50.4 })?.tone,
    resolveHeroMerchantTrustBadge({ trust_score: 50.4, risk_score: 49.6 })?.tone
  );
  assert.equal(
    resolveHeroMerchantTrustBadge({ trust_score: 50.4 })?.tone,
    'warn'
  );

  // Price bounds and unpriced "-" suppression without trailing "₫".
  for (const invalid of [
    0,
    -500,
    null,
    undefined,
    '',
    '0x100000',
    '0b1010',
    '0o777',
    Number.NaN,
    true,
    MAX_VALID_VND_PRICE + 1,
  ]) {
    assert.equal(sanitizeHeroInspectorPriceVnd(invalid), 0);
    assert.equal(formatHeroInspectorPriceVnd(invalid, 'vi'), '-');
    assert.equal(formatHeroInspectorPriceVnd(invalid, 'cs'), '-');
  }
  assert.equal(formatHeroInspectorPriceVnd(19_990_000, 'vi'), '19.990.000 ₫');
  assert.equal(
    formatHeroInspectorPriceVnd(19_990_000, 'cs'),
    '19\u00a0990\u00a0000\u00a0₫'
  );

  // CompareQuickToggle preserves non-smartphone categorySlug & categoryPath.
  const earbudsItem = buildHeroCompareItem({
    id: 'ear-1',
    slug: 'marshall-motif-ii-anc',
    name: 'Marshall Motif II A.N.C.',
    brand: 'Marshall',
    min_price: 0,
    metadata: { category_slug: 'earbuds' },
    specifications: { category_slug: 'earbuds' },
  } as unknown as HeroProductSuggestion);
  assert.equal(earbudsItem.categorySlug, 'earbuds');
  assert.equal(earbudsItem.categoryPath, '/earbuds');
  assert.equal(earbudsItem.min_price, 0);
  assert.equal(normalizeTrayItem(earbudsItem).categorySlug, 'earbuds');

  const mockRouter: AppRouterInstance = {
    back: () => {},
    forward: () => {},
    refresh: () => {},
    push: () => {},
    replace: () => {},
    prefetch: () => {},
    bfcacheId: 'test',
  };
  const Provider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  const renderHero = (
    locale: 'vi' | 'en' | 'cs',
    scope: 'home' | 'contact',
    props: React.ComponentProps<typeof HeroSearchInspector>
  ): string => {
    const fullMessages =
      locale === 'vi' ? viMessages : locale === 'en' ? enMessages : csMessages;
    return renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          Provider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              scope
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(HeroSearchInspector, props)
        )
      )
    );
  };
  const renderHeroInspectPanel = (
    locale: 'vi' | 'en' | 'cs',
    scope: 'home' | 'contact',
    props: React.ComponentProps<typeof HeroInspectPanel>
  ): string => {
    const fullMessages =
      locale === 'vi' ? viMessages : locale === 'en' ? enMessages : csMessages;
    return renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          Provider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              scope
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(HeroInspectPanel, props)
        )
      )
    );
  };

  const heroProducts: HeroProductSuggestion[] = [
    {
      id: 'p-lap',
      slug: 'macbook-air-m3',
      name: 'MacBook Air M3',
      brand: 'Apple',
      model: 'MacBook Air M3',
      model_key: 'apple-macbook-air-m3',
      min_price: 25_990_000,
      merchant_count: 4,
      user_rating_weighted: 4.8,
      metadata: { category_slug: 'laptops' },
      specifications: { category_slug: 'laptops' },
      key_specs: { chip: 'Apple M3' },
    } as unknown as HeroProductSuggestion,
    {
      id: 'p-sold-out',
      slug: 'ipad-mini-sold-out',
      name: 'iPad Mini Sold Out',
      brand: 'Apple',
      model: 'iPad Mini',
      model_key: 'apple-ipad-mini',
      min_price: 0,
      merchant_count: 0,
      user_rating_weighted: 0,
      metadata: { category_slug: 'tablets' },
      specifications: { category_slug: 'tablets' },
      key_specs: {},
    } as unknown as HeroProductSuggestion,
  ];
  const heroMerchants: HeroMerchantSuggestion[] = [
    {
      id: 'm-good',
      name: 'Clean Mall',
      platform: 'shopee',
      platform_shop_id: '101',
      is_official: true,
      trust_score: 92,
      dosafe_risk_score: 8,
    },
    {
      id: 'm-bad',
      name: 'Risky Seller',
      platform: 'lazada',
      platform_shop_id: '102',
      is_official: false,
      trust_score: 35,
      dosafe_risk_score: 65,
    },
  ];
  const warnAndUnknownMerchants: HeroMerchantSuggestion[] = [
    {
      id: 'm-warn',
      name: 'Caution Shop',
      platform: 'tiki',
      platform_shop_id: '103',
      is_official: false,
      trust_score: 65,
      dosafe_risk_score: 35,
    },
    {
      id: 'm-null',
      name: 'Unscored Shop',
      platform: 'shopee',
      platform_shop_id: '104',
      is_official: false,
      trust_score: null,
      dosafe_risk_score: null,
    },
  ];

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const fullMessages =
      locale === 'vi' ? viMessages : locale === 'en' ? enMessages : csMessages;
    for (const scope of ['home', 'contact'] as const) {
      const scopedMessages = pickClientMessages(
        fullMessages as unknown as Record<string, unknown>,
        scope
      );
      const tHero = createTranslator({
        locale,
        messages: scopedMessages as unknown as typeof fullMessages,
        namespace: 'heroSearch',
      });
      const tStar = createTranslator({
        locale,
        messages: scopedMessages as unknown as typeof fullMessages,
        namespace: 'starRating',
      });

      assert.equal(
        resolveHeroReviewAuthenticityDisplay(null, locale, {
          formatAuthentic: (v) => tHero('aiReviewAuthValue', v),
          emptyLabel: tStar('empty'),
        }),
        null
      );
      const zeroReviews = resolveHeroReviewAuthenticityDisplay(
        { total_analyzed: 0, authentic_pct: 100 },
        locale,
        {
          formatAuthentic: (v) => tHero('aiReviewAuthValue', v),
          emptyLabel: tStar('empty'),
        }
      );
      assert.deepEqual(zeroReviews, {
        hasAnalyzedReviews: false,
        text: fullMessages.starRating.empty,
        className: 'text-fg-secondary',
      });
      const withReviews = resolveHeroReviewAuthenticityDisplay(
        { total_analyzed: 12, authentic_pct: 91.5 },
        locale,
        {
          formatAuthentic: (v) => tHero('aiReviewAuthValue', v),
          emptyLabel: tStar('empty'),
        }
      );
      assert.equal(withReviews?.hasAnalyzedReviews, true);
      assert.equal(withReviews?.className, 'font-bold text-ink-success');
      assert.ok(
        withReviews?.text.includes(locale === 'en' ? '91.5' : '91,5'),
        `${locale}: authentic pct localized`
      );

      const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const switcherBtnPattern = (pressed: boolean, label: string) =>
        new RegExp(
          `<button[^>]*aria-pressed="${pressed}"[^>]*>(?:(?!</button>).)*<svg[^>]*aria-hidden="true"(?:(?!</button>).)*${escRe(label)}</button>`
        );

      // Mode 1 open dropdown: aria-pressed, aria-hidden icons, no 0 VND, subtle trust tones.
      const mode1Html = renderHero(locale, scope, {
        initialProducts: heroProducts,
        initialMerchants: heroMerchants,
        initialMode: 'search',
        initialDropdownOpen: true,
      });
      assert.match(
        mode1Html,
        switcherBtnPattern(true, fullMessages.heroSearch.modeSearchBtn)
      );
      assert.match(
        mode1Html,
        switcherBtnPattern(false, fullMessages.heroSearch.modeInspectBtn)
      );
      assert.doesNotMatch(mode1Html, /\b0[\s\u00a0]₫/);
      assert.doesNotMatch(mode1Html, /NaN[\s\u00a0]*₫/);
      assert.ok(
        mode1Html.includes('>-</div>'),
        `${locale}/${scope}: Mode 1 renders "-" for 0 VND`
      );
      assert.ok(
        mode1Html.includes('bg-status-good-bg text-status-good-fg') &&
          mode1Html.includes('data-slot="badge"')
      );
      assert.ok(mode1Html.includes('bg-status-bad-bg text-status-bad-fg'));
      assert.doesNotMatch(mode1Html, /rounded-pill/);

      const mode1WarnHtml = renderHero(locale, scope, {
        initialProducts: heroProducts,
        initialMerchants: warnAndUnknownMerchants,
        initialMode: 'search',
        initialDropdownOpen: true,
      });
      assert.ok(
        mode1WarnHtml.includes('bg-status-warn-bg text-status-warn-fg')
      );
      assert.ok(
        mode1WarnHtml.includes(fullMessages.heroSearch.trustBadgeNoData)
      );

      // Mode 2 switcher state on HeroSearchInspector + inspection card on HeroInspectPanel:
      const mode2SwitcherHtml = renderHero(locale, scope, {
        initialProducts: heroProducts,
        initialMerchants: heroMerchants,
        initialMode: 'inspect',
      });
      assert.match(
        mode2SwitcherHtml,
        switcherBtnPattern(false, fullMessages.heroSearch.modeSearchBtn)
      );
      assert.match(
        mode2SwitcherHtml,
        switcherBtnPattern(true, fullMessages.heroSearch.modeInspectBtn)
      );

      // Mode 2 product + high-risk merchant + 0 reviews + 0 VND:
      const mode2ZeroHtml = renderHeroInspectPanel(locale, scope, {
        initialInspectResult: {
          query: 'https://shopee.vn/item-i.102.999',
          matchedType: 'product_listing',
          parsedUrl: parseEcommerceUrlOrQuery(
            'https://shopee.vn/item-i.102.999'
          ),
          masterProduct: {
            id: 'p-sold-out',
            slug: 'ipad-mini-sold-out',
            name: 'iPad Mini Sold Out',
            brand: 'Apple',
            model: 'iPad Mini',
            min_price: 0,
            images: [],
            metadata: { category_slug: 'tablets' },
          } as unknown as UrlInspectionResult['masterProduct'],
          matchedOffer: null,
          allOffers: [],
          discountAnalysis: null,
          priceHistory: {
            lowestEverPrice: 0,
            highestEverPrice: 0,
            averagePrice: 0,
            observationCount: 0,
            points: [],
          } as unknown as UrlInspectionResult['priceHistory'],
          reviewSummary: {
            total_analyzed: 0,
            authentic_count: 0,
            suspicious_count: 0,
            authentic_pct: 100,
          } as unknown as UrlInspectionResult['reviewSummary'],
          merchantProfile: {
            id: 'm-bad',
            name: 'Risky Seller',
            platform: 'shopee',
            is_official: true,
            risk_score: 68,
            trust_score: 32,
            dosafe_risk_score: 68,
            review_risk_score: 0,
            product_count: 2,
          } as unknown as UrlInspectionResult['merchantProfile'],
          suggestions: [],
        },
      });
      assert.doesNotMatch(mode2ZeroHtml, /\b0[\s\u00a0]₫/);
      assert.doesNotMatch(mode2ZeroHtml, /100\s*%/);
      assert.ok(mode2ZeroHtml.includes(fullMessages.starRating.empty));
      assert.ok(
        mode2ZeroHtml.includes(
          `aria-label="${fullMessages.heroSearch.officialMallBadge}"`
        )
      );
      assert.ok(mode2ZeroHtml.includes('bg-status-bad-bg text-status-bad-fg'));
      assert.ok(
        !mode2ZeroHtml.includes('bg-status-good-bg text-status-good-fg')
      );
      assert.doesNotMatch(mode2ZeroHtml, /rounded-pill/);

      // Mode 2 shop-only card caution tone (risk_score: 30, trust_score: 70):
      const mode2ShopWarnHtml = renderHeroInspectPanel(locale, scope, {
        initialInspectResult: {
          query: 'https://shopee.vn/shop/103',
          matchedType: 'merchant',
          parsedUrl: parseEcommerceUrlOrQuery('https://shopee.vn/shop/103'),
          masterProduct: null,
          matchedOffer: null,
          allOffers: [],
          discountAnalysis: null,
          priceHistory: null,
          reviewSummary: null,
          merchantProfile: {
            id: 'm-warn',
            name: 'Caution Shop',
            platform: 'shopee',
            is_official: false,
            risk_score: 30,
            trust_score: 70,
            dosafe_risk_score: 30,
            review_risk_score: 0,
            review_risk_breakdown: null,
            product_count: 5,
          } as unknown as UrlInspectionResult['merchantProfile'],
          suggestions: [],
        },
      });
      assert.ok(
        mode2ShopWarnHtml.includes('bg-status-warn-bg text-status-warn-fg')
      );
      assert.doesNotMatch(mode2ShopWarnHtml, /rounded-pill/);
    }
  }

  // DOS/Rate#2094: entity_type / currency / price_unit preservation, category icons,
  // category-neutral / active-category href, storage_gb gating, and entity-aware HeroSearchInspector.
  const phoneIconSvg = renderToStaticMarkup(
    React.createElement(HomeCategoryIcon, {
      slug: 'smartphones',
      className: 'text-fg-muted',
    })
  );

  const entitySuggestions = toHeroProductSuggestions([
    {
      id: 'svc-bank-1',
      slug: 'vcb-savings-12m',
      name: 'Vietcombank Savings 12M',
      brand: 'Vietcombank',
      model: 'Savings 12M',
      model_key: 'vietcombank:savings:12m',
      min_price: 5.4,
      merchant_count: 0,
      storage_gb: 128,
      entity_type: 'service',
      metadata: { category_slug: 'bank-savings', currency: 'PCT' },
      specifications: { category_slug: 'bank-savings' },
      key_specs: {},
    } as unknown as HeroProductSuggestion,
    {
      id: 'plc-rest-1',
      slug: 'pho-thin-lo-duc',
      name: 'Pho Thin Lo Duc',
      brand: 'Pho Thin',
      model: 'Pho Thin',
      model_key: 'pho-thin:lo-duc:standard',
      min_price: 85_000,
      merchant_count: 0,
      storage_gb: 64,
      entity_type: 'place',
      price_unit: 'vnd_per_person',
      metadata: { category_slug: 'restaurants' },
      specifications: { category_slug: 'restaurants' },
      key_specs: {},
    } as unknown as HeroProductSuggestion,
    {
      id: 'plc-unpriced-1',
      slug: 'unpriced-cafe',
      name: 'Unpriced Cafe',
      brand: 'Local Cafe',
      model: 'Local Cafe',
      model_key: 'local-cafe:standard',
      min_price: 0,
      merchant_count: 0,
      entity_type: 'place',
      metadata: { category_slug: 'cafes' },
      specifications: { category_slug: 'cafes' },
      key_specs: {},
    } as unknown as HeroProductSuggestion,
    {
      id: 'org-dev-1',
      slug: 'vinhomes-dev',
      name: 'Vinhomes',
      brand: 'Vinhomes',
      model: 'Vinhomes',
      model_key: 'vinhomes:developer:standard',
      min_price: 0,
      merchant_count: 0,
      storage_gb: 256,
      entity_type: 'organization',
      metadata: { category_slug: 'real-estate-developers' },
      specifications: { category_slug: 'real-estate-developers' },
      key_specs: {},
    } as unknown as HeroProductSuggestion,
  ]);

  assert.equal(entitySuggestions[0]?.entity_type, 'service');
  assert.equal(entitySuggestions[0]?.currency, 'PCT');
  assert.equal(entitySuggestions[0]?.storage_gb, null);
  assert.equal(entitySuggestions[1]?.entity_type, 'place');
  assert.equal(entitySuggestions[1]?.price_unit, 'vnd_per_person');
  assert.equal(entitySuggestions[1]?.storage_gb, null);
  assert.equal(entitySuggestions[3]?.entity_type, 'organization');
  assert.equal(entitySuggestions[3]?.storage_gb, null);

  const bankCompareItem = buildHeroCompareItem(entitySuggestions[0]!);
  assert.equal(bankCompareItem.entityType, 'service');
  assert.equal(bankCompareItem.currency, 'PCT');
  assert.equal(bankCompareItem.min_price, 5.4);
  assert.equal(bankCompareItem.categorySlug, 'bank-savings');
  assert.equal(bankCompareItem.categoryPath, '/bank-savings');

  const orgCompareItem = buildHeroCompareItem({
    ...entitySuggestions[3]!,
    min_price: 500_000,
  });
  assert.equal(orgCompareItem.entityType, 'organization');
  assert.equal(orgCompareItem.min_price, 0);

  // Defaulted entity_type='product' still resolves non-product categories accurately.
  assert.equal(
    resolveHeroItemEntityType({
      slug: 'vcb-savings',
      entity_type: 'product',
      metadata: { category_slug: 'bank-savings' },
    }),
    'service'
  );
  assert.equal(
    resolveHeroItemEntityType({
      slug: 'pho-thin',
      entity_type: 'product',
      metadata: { category_slug: 'restaurants' },
    }),
    'place'
  );
  assert.equal(
    resolveHeroItemEntityType({
      slug: 'vinhomes',
      entity_type: 'product',
      metadata: { category_slug: 'real-estate-developers' },
    }),
    'organization'
  );

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const fullMessages =
      locale === 'vi' ? viMessages : locale === 'en' ? enMessages : csMessages;
    const watchlistShortLabel =
      fullMessages.watchlist.quickToggleShortUnwatched;
    const zeroStoresText =
      locale === 'vi' ? '0 nơi bán' : locale === 'en' ? '0 stores' : '0 obchod';

    // Mixed entity categories -> category-neutral /leaderboard href, PCT + price_unit formatting,
    // no storage_gb on non-storage items, no "0 stores" on service/place/org.
    const mixedHtml = renderHero(locale, 'home', {
      initialProducts: entitySuggestions,
      initialMerchants: [],
      initialMode: 'search',
      initialDropdownOpen: true,
    });
    assert.ok(
      mixedHtml.includes('href="/leaderboard"'),
      `${locale}: mixed categories use /leaderboard`
    );
    assert.equal(
      mixedHtml.includes('href="/smartphones"'),
      false,
      `${locale}: no hardcoded /smartphones`
    );
    assert.equal(
      mixedHtml.includes('128GB'),
      false,
      `${locale}: bank-savings suppresses storage_gb`
    );
    assert.equal(
      mixedHtml.includes('64GB'),
      false,
      `${locale}: restaurants suppresses storage_gb`
    );
    assert.equal(
      mixedHtml.includes('256GB'),
      false,
      `${locale}: organization suppresses storage_gb`
    );
    assert.equal(
      mixedHtml.includes(zeroStoresText),
      false,
      `${locale}: no 0 stores on non-retail items`
    );
    assert.ok(
      mixedHtml.includes(
        locale === 'vi'
          ? '5,4%/năm'
          : locale === 'en'
            ? '5.4%/yr'
            : '5,4\u00a0%/rok'
      ),
      `${locale}: PCT rate formatted with localized yearly suffix`
    );
    assert.ok(
      mixedHtml.includes(
        locale === 'vi'
          ? '85.000 ₫/người'
          : locale === 'en'
            ? '85,000 ₫/person'
            : '85\u00a0000\u00a0₫/os.'
      ),
      `${locale}: place price_unit formatted cleanly`
    );

    // Single-category non-smartphone -> active category link, non-phone fallback icon,
    // and organization suppresses watchlist & price chrome.
    const orgOnlyHtml = renderHero(locale, 'home', {
      initialProducts: [entitySuggestions[3]!],
      initialMerchants: [],
      initialMode: 'search',
      initialDropdownOpen: true,
    });
    assert.ok(
      orgOnlyHtml.includes('href="/real-estate-developers"'),
      `${locale}: single org category links to /real-estate-developers`
    );
    assert.equal(
      orgOnlyHtml.includes(phoneIconSvg),
      false,
      `${locale}: org does not render BsPhone icon`
    );
    assert.equal(
      orgOnlyHtml.includes('>-</div>'),
      false,
      `${locale}: org hides "-" price`
    );
    assert.equal(
      orgOnlyHtml.includes(`<span>${watchlistShortLabel}</span>`),
      false,
      `${locale}: org omits watchlist toggle in hero dropdown`
    );

    const serviceOnlyHtml = renderHero(locale, 'home', {
      initialProducts: [entitySuggestions[0]!],
      initialMerchants: [],
      initialMode: 'search',
      initialDropdownOpen: true,
    });
    assert.ok(serviceOnlyHtml.includes('href="/bank-savings"'));
    assert.equal(serviceOnlyHtml.includes(phoneIconSvg), false);

    // Mode 2 inspection card for organization hides bestPriceLabel, and PCT formats properly.
    const mode2OrgHtml = renderHeroInspectPanel(locale, 'home', {
      initialInspectResult: {
        query: 'Vinhomes',
        matchedType: 'master_product',
        parsedUrl: parseEcommerceUrlOrQuery('Vinhomes'),
        masterProduct: {
          id: 'org-dev-1',
          slug: 'vinhomes-dev',
          name: 'Vinhomes',
          brand: 'Vinhomes',
          model: 'Vinhomes',
          min_price: 0,
          images: [],
          entity_type: 'organization',
          metadata: { category_slug: 'real-estate-developers' },
        } as unknown as UrlInspectionResult['masterProduct'],
        matchedOffer: null,
        allOffers: [],
        discountAnalysis: null,
        priceHistory: null,
        reviewSummary: null,
        merchantProfile: null,
        suggestions: [],
      },
    });
    assert.equal(
      mode2OrgHtml.includes(fullMessages.heroSearch.bestPriceLabel),
      false
    );

    const mode2PctHtml = renderHeroInspectPanel(locale, 'home', {
      initialInspectResult: {
        query: 'Vietcombank Savings 12M',
        matchedType: 'master_product',
        parsedUrl: parseEcommerceUrlOrQuery('Vietcombank Savings 12M'),
        masterProduct: {
          id: 'svc-bank-1',
          slug: 'vcb-savings-12m',
          name: 'Vietcombank Savings 12M',
          brand: 'Vietcombank',
          model: 'Savings 12M',
          min_price: 5.4,
          images: [],
          entity_type: 'service',
          metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        } as unknown as UrlInspectionResult['masterProduct'],
        matchedOffer: null,
        allOffers: [
          {
            id: 'o-1',
            price_current: 5.4,
            currency: 'PCT',
            availability: 'in_stock',
          },
        ] as unknown as UrlInspectionResult['allOffers'],
        discountAnalysis: null,
        priceHistory: null,
        reviewSummary: null,
        merchantProfile: null,
        suggestions: [],
      },
    });
    assert.ok(
      mode2PctHtml.includes(
        locale === 'vi'
          ? '5,4%/năm'
          : locale === 'en'
            ? '5.4%/yr'
            : '5,4\u00a0%/rok'
      )
    );
  }

  // DOS/Rate#2406: preserve only allowlisted display-title custom_fields and
  // structured title specs across all 18 display-title categories while
  // stripping heavy fields and non-display categories.
  assert.equal(Object.keys(DISPLAY_TITLE_CUSTOM_FIELD_KEYS).length, 18);

  const makeDisplayRow = (
    id: string,
    overrides: Record<string, unknown>
  ): MasterProduct & HeroProductSuggestion =>
    ({
      id,
      slug: id,
      name: id,
      brand: 'Brand',
      model: 'Model',
      model_key: `brand:${id}:standard`,
      variant_name: null,
      key_specs: { chip: 'Chip', price_spread_audit: { spread_pct: 5 } },
      storage_gb: null,
      images: ['https://cdn.rate.vn/p.jpg'],
      thumbnail: 'https://cdn.rate.vn/p.jpg',
      min_price: 1_000_000,
      merchant_count: 2,
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      average_rating: 4.5,
      category_id: `cat-${id}`,
      entity_type: 'product',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      description: 'Long description',
      expert_review_summary: 'Long expert review',
      spec_provenance: { display: 'registry' },
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
      ...overrides,
    }) as unknown as MasterProduct & HeroProductSuggestion;

  const displayTitleCases: Array<{
    readonly label: string;
    readonly row: MasterProduct & HeroProductSuggestion;
    readonly expectedSpecCustom?: Record<string, unknown>;
    readonly expectedMetaCustom?: Record<string, unknown>;
    readonly strippedCustomKeys: readonly string[];
  }> = [
    {
      label: 'tvs',
      row: makeDisplayRow('tv-case', {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        screen_size_inch: 65,
        metadata: {
          category_slug: 'tvs',
          custom_fields: {
            panel_tech: 'Neo QLED',
            warranty_notes: 'Heavy warranty prose',
          },
        },
        specifications: {
          category_slug: 'tvs',
          custom_fields: {
            resolution: '4K',
            screen_size_inch: 65,
            hdr_formats: ['HDR10+', 'HLG'],
          },
          display: { size_inch: 65, resolution: '4K', brightness_nits: 1500 },
        },
      }),
      expectedMetaCustom: { panel_tech: 'Neo QLED' },
      expectedSpecCustom: { screen_size_inch: 65, resolution: '4K' },
      strippedCustomKeys: ['warranty_notes', 'hdr_formats'],
    },
    {
      label: 'air-conditioners',
      row: makeDisplayRow('ac-case', {
        name: 'Daikin FTKY25WMVMV',
        brand: 'Daikin',
        model: 'FTKY25WMVMV',
        specifications: {
          category_slug: 'air-conditioners',
          custom_fields: {
            inverter: true,
            cooling_ways: '2_way',
            btu: 9000,
            refrigerant: 'R32',
            features: ['Streamer', 'Mold Proof'],
          },
        },
      }),
      expectedSpecCustom: {
        inverter: true,
        cooling_ways: '2_way',
        btu: 9000,
      },
      strippedCustomKeys: ['refrigerant', 'features'],
    },
    {
      label: 'refrigerators',
      row: makeDisplayRow('fridge-case', {
        name: 'Toshiba GR-RF610WE',
        brand: 'Toshiba',
        model: 'GR-RF610WE',
        specifications: {
          category_slug: 'refrigerators',
          custom_fields: {
            inverter: true,
            capacity_liters: 511,
            fridge_style: 'multidoor',
            energy_kwh_year: 410,
          },
        },
      }),
      expectedSpecCustom: {
        inverter: true,
        capacity_liters: 511,
        fridge_style: 'multidoor',
      },
      strippedCustomKeys: ['energy_kwh_year'],
    },
    {
      label: 'washing-machines',
      row: makeDisplayRow('washer-case', {
        name: 'LG FV1410S4P',
        brand: 'LG',
        model: 'FV1410S4P',
        specifications: {
          category_slug: 'washing-machines',
          custom_fields: {
            inverter: true,
            capacity_kg: 10,
            drum_type: 'front_load',
            spin_rpm: 1400,
          },
        },
      }),
      expectedSpecCustom: {
        inverter: true,
        capacity_kg: 10,
        drum_type: 'front_load',
      },
      strippedCustomKeys: ['spin_rpm'],
    },
    {
      label: 'air-purifiers',
      row: makeDisplayRow('purifier-case', {
        name: 'Sharp FP-J40E-W',
        brand: 'Sharp',
        model: 'FP-J40E-W',
        specifications: {
          category_slug: 'air-purifiers',
          custom_fields: {
            coverage_m2: 30,
            hepa_grade: 'HEPA H13',
          },
        },
      }),
      expectedSpecCustom: { coverage_m2: 30 },
      strippedCustomKeys: ['hepa_grade'],
    },
    {
      label: 'laptops',
      row: makeDisplayRow('laptop-case', {
        name: 'Apple MacBook Pro 14',
        brand: 'Apple',
        model: 'MacBook Pro 14',
        storage_gb: 512,
        metadata: { category_slug: 'laptops' },
        specifications: {
          category_slug: 'laptops',
          custom_fields: {
            ram_gb: 16,
            storage_gb: 512,
            port_summary: '3x Thunderbolt 4, HDMI, SDXC',
          },
          hardware: {
            chipset: 'Apple M4 Pro',
            gpu: '16-core GPU',
            ram_gb: 16,
            storage_gb: 512,
            ram_type: 'Unified Memory',
          },
        },
      }),
      expectedSpecCustom: { ram_gb: 16, storage_gb: 512 },
      strippedCustomKeys: ['port_summary'],
    },
    {
      label: 'monitors',
      row: makeDisplayRow('monitor-case', {
        name: 'LG UltraGear 27GR95QE',
        brand: 'LG',
        model: '27GR95QE',
        screen_size_inch: 27,
        metadata: { category_slug: 'monitors' },
        specifications: {
          category_slug: 'monitors',
          custom_fields: {
            size_inch: 27,
            panel_type: 'OLED',
            resolution: 'QHD',
            refresh_rate_hz: 240,
            vesa_mount: '100x100',
          },
          display: {
            size_inch: 27,
            panel_type: 'OLED',
            resolution: 'QHD',
            refresh_rate_hz: 240,
            color_gamut: '98.5% DCI-P3',
          },
        },
      }),
      expectedSpecCustom: {
        size_inch: 27,
        panel_type: 'OLED',
        resolution: 'QHD',
        refresh_rate_hz: 240,
      },
      strippedCustomKeys: ['vesa_mount'],
    },
    {
      label: 'cameras',
      row: makeDisplayRow('camera-case', {
        name: 'Máy ảnh Sony Alpha A6700 (Body) Chính hãng',
        brand: 'Sony',
        model: 'A6700',
        metadata: { category_slug: 'cameras' },
        specifications: {
          category_slug: 'cameras',
          custom_fields: {
            sensor_mp: 26,
            mount: 'Sony E',
          },
        },
      }),
      strippedCustomKeys: ['sensor_mp', 'mount'],
    },
    {
      label: 'tablets',
      row: makeDisplayRow('tablet-case', {
        name: 'Apple iPad Pro M4',
        brand: 'Apple',
        model: 'iPad Pro M4',
        screen_size_inch: 13,
        storage_gb: 1024,
        metadata: { category_slug: 'tablets' },
        specifications: {
          category_slug: 'tablets',
          custom_fields: {
            size_inch: 13,
            has_5g: true,
            ram_gb: 16,
            storage_gb: 1024,
            stylus_support: 'Apple Pencil Pro',
          },
          display: { size_inch: 13, brightness_nits: 1600 },
          hardware: { ram_gb: 16, storage_gb: 1024, chipset: 'Apple M4' },
          cellular: { has_5g: true, bands_5g: 'n77/n78' },
        },
      }),
      expectedSpecCustom: {
        size_inch: 13,
        has_5g: true,
        ram_gb: 16,
        storage_gb: 1024,
      },
      strippedCustomKeys: ['stylus_support'],
    },
    {
      label: 'smartwatches',
      row: makeDisplayRow('watch-case', {
        name: 'Garmin Fenix 8 AMOLED',
        brand: 'Garmin',
        model: 'Fenix 8 AMOLED',
        metadata: { category_slug: 'smartwatches' },
        specifications: {
          category_slug: 'smartwatches',
          custom_fields: {
            case_size_mm: 47,
            case_material: 'titanium',
            water_resistance_atm: 10,
          },
        },
      }),
      expectedSpecCustom: {
        case_size_mm: 47,
        case_material: 'titanium',
      },
      strippedCustomKeys: ['water_resistance_atm'],
    },
    {
      label: 'earbuds',
      row: makeDisplayRow('earbuds-case', {
        name: 'Tai nghe Bluetooth Apple AirPods Pro 2 USB-C Chính hãng',
        brand: 'Apple',
        model: 'AirPods Pro 2 USB-C',
        metadata: { category_slug: 'earbuds' },
        specifications: {
          category_slug: 'earbuds',
          custom_fields: {
            driver_size_mm: 11,
            anc_depth_db: 48,
          },
        },
      }),
      strippedCustomKeys: ['driver_size_mm', 'anc_depth_db'],
    },
    {
      label: 'cosmetics',
      row: makeDisplayRow('cosmetics-case', {
        name: 'La Roche-Posay Anthelios UVMune 400',
        brand: 'La Roche-Posay',
        model: 'Anthelios UVMune 400',
        metadata: {
          category_slug: 'cosmetics',
          custom_fields: {
            product_form: 'sunscreen',
            key_actives: ['Mexoryl 400', 'Thermal Spring Water'],
          },
        },
        specifications: {
          category_slug: 'cosmetics',
          custom_fields: {
            spf_pa: 'SPF 50+ PA++++',
            volume_ml_g: '50ml',
            active_ingredients: 'Aqua, Alcohol Denat, Diisopropyl Sebacate',
            target_benefit: 'Broad spectrum UV protection',
          },
        },
      }),
      expectedMetaCustom: { product_form: 'sunscreen' },
      expectedSpecCustom: { spf_pa: 'SPF 50+ PA++++', volume_ml_g: '50ml' },
      strippedCustomKeys: [
        'key_actives',
        'active_ingredients',
        'target_benefit',
      ],
    },
    {
      label: 'supplements',
      row: makeDisplayRow('supplements-case', {
        name: 'Blackmores Omega 3 Fish Oil 1000mg',
        brand: 'Blackmores',
        model: 'Omega 3 Fish Oil 1000mg',
        metadata: { category_slug: 'supplements' },
        specifications: {
          category_slug: 'supplements',
          custom_fields: {
            dosage_form: 'softgel',
            serving_size: '2 viên/ngày',
            active_ingredients: 'EPA 180mg, DHA 120mg',
            target_benefit: 'Heart & brain support',
          },
        },
      }),
      expectedSpecCustom: {
        dosage_form: 'softgel',
        serving_size: '2 viên/ngày',
      },
      strippedCustomKeys: ['active_ingredients', 'target_benefit'],
    },
    {
      label: 'mother-baby',
      row: makeDisplayRow('mother-baby-case', {
        name: 'Merries First Premium',
        brand: 'Merries',
        model: 'First Premium',
        metadata: { category_slug: 'mother-baby' },
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'diaper',
            weight_or_size: 'L',
            diaper_count: 54,
            origin_country: 'Japan',
          },
        },
      }),
      expectedSpecCustom: {
        product_type: 'diaper',
        weight_or_size: 'L',
        diaper_count: 54,
      },
      strippedCustomKeys: ['origin_country'],
    },
    {
      label: 'bank-savings',
      row: makeDisplayRow('bank-savings-case', {
        name: 'Vietcombank Tiết kiệm Phát Lộc',
        brand: 'Vietcombank',
        model: 'Phát Lộc',
        entity_type: 'service',
        min_price: 5.4,
        metadata: {
          category_slug: 'bank-savings',
          currency: 'PCT',
          term_months: 12,
        },
        specifications: {
          category_slug: 'bank-savings',
          custom_fields: {
            tenor_months: 12,
            account_type: 'online',
            min_deposit_vnd: 1_000_000,
            early_withdrawal_rule: 'Non-term rate applied',
          },
        },
      }),
      expectedSpecCustom: { tenor_months: 12, account_type: 'online' },
      strippedCustomKeys: ['min_deposit_vnd', 'early_withdrawal_rule'],
    },
    {
      label: 'internet-telecom',
      row: makeDisplayRow('telecom-case', {
        name: 'FPT Telecom Internet Giga',
        brand: 'FPT Telecom',
        model: 'Internet Giga',
        entity_type: 'service',
        metadata: { category_slug: 'internet-telecom' },
        specifications: {
          category_slug: 'internet-telecom',
          custom_fields: {
            download_mbps: 1000,
            package_code: 'Giga',
            modem_included: 'Wi-Fi 6',
          },
        },
      }),
      expectedSpecCustom: { package_code: 'Giga', download_mbps: 1000 },
      strippedCustomKeys: ['modem_included'],
    },
    {
      label: 'credit-cards',
      row: makeDisplayRow('issuer-offer-case', {
        name: 'VPBank StepUp',
        brand: 'VPBank',
        model: 'StepUp',
        entity_type: 'service',
        metadata: { category_slug: 'credit-cards' },
        specifications: {
          category_slug: 'credit-cards',
          custom_fields: {
            card_network: 'visa',
            card_tier: 'platinum',
            annual_fee_waiver_rule: 'Waived when spending 100M VND/year',
            cashback_cap_vnd: 600_000,
            min_income_vnd: 10_000_000,
          },
        },
      }),
      expectedSpecCustom: { card_network: 'visa', card_tier: 'platinum' },
      strippedCustomKeys: [
        'annual_fee_waiver_rule',
        'cashback_cap_vnd',
        'min_income_vnd',
      ],
    },
    {
      label: 'vps-hosting',
      row: makeDisplayRow('vps-case', {
        name: 'Vietnix VPS SSD Giá Rẻ 1',
        brand: 'Vietnix',
        model: 'VPS SSD 1',
        entity_type: 'service',
        metadata: { category_slug: 'vps-hosting' },
        specifications: {
          category_slug: 'vps-hosting',
          custom_fields: {
            vcpu: 2,
            ram_gb: 4,
            storage_gb: 40,
            storage_type: 'NVMe',
            bandwidth_tb: 10,
          },
        },
      }),
      expectedSpecCustom: {
        vcpu: 2,
        ram_gb: 4,
        storage_gb: 40,
        storage_type: 'NVMe',
      },
      strippedCustomKeys: ['bandwidth_tb'],
    },
  ];

  for (const testCase of displayTitleCases) {
    const slimmedRows = [
      ['withoutSpecSheet', withoutSpecSheet(testCase.row)],
      ['withScoringSpecs', withScoringSpecs(testCase.row)],
      [
        'toHeroProductSuggestions',
        toHeroProductSuggestions([testCase.row])[0]!,
      ],
    ] as const;

    for (const [helperName, slimmed] of slimmedRows) {
      for (const locale of ['vi', 'en', 'cs'] as const) {
        assert.equal(
          formatProductDisplayTitle(slimmed, locale),
          formatProductDisplayTitle(testCase.row, locale),
          `${testCase.label}/${helperName}/${locale} display title parity`
        );
      }

      const slimSpecs = slimmed.specifications as Record<string, unknown>;
      const slimMeta = slimmed.metadata as Record<string, unknown>;
      assert.deepEqual(
        slimSpecs.custom_fields,
        testCase.expectedSpecCustom,
        `${testCase.label}/${helperName} specs.custom_fields allowlist`
      );
      assert.deepEqual(
        slimMeta.custom_fields,
        testCase.expectedMetaCustom,
        `${testCase.label}/${helperName} metadata.custom_fields allowlist`
      );
      for (const bannedKey of testCase.strippedCustomKeys) {
        assert.equal(
          Object.hasOwn(
            (slimSpecs.custom_fields as Record<string, unknown>) ?? {},
            bannedKey
          ),
          false,
          `${testCase.label}/${helperName} strips ${bannedKey} from specs.custom_fields`
        );
        assert.equal(
          Object.hasOwn(
            (slimMeta.custom_fields as Record<string, unknown>) ?? {},
            bannedKey
          ),
          false,
          `${testCase.label}/${helperName} strips ${bannedKey} from metadata.custom_fields`
        );
      }
    }
  }

  // Bank savings metadata.term_months is preserved when present without custom_fields
  const bankMetaTermRow = makeDisplayRow('bank-meta-term', {
    name: 'Techcombank Tiết kiệm',
    brand: 'Techcombank',
    model: 'Tiết kiệm',
    entity_type: 'service',
    metadata: {
      category_slug: 'bank-savings',
      currency: 'PCT',
      term_months: 6,
      internal_note: 'drop me',
    },
    specifications: { category_slug: 'bank-savings' },
  });
  for (const slimmed of [
    withoutSpecSheet(bankMetaTermRow),
    withScoringSpecs(bankMetaTermRow),
    toHeroProductSuggestions([bankMetaTermRow])[0]!,
  ]) {
    assert.deepEqual(slimmed.metadata, {
      category_slug: 'bank-savings',
      term_months: 6,
    });
    assert.equal(
      formatProductDisplayTitle(slimmed, 'vi'),
      formatProductDisplayTitle(bankMetaTermRow, 'vi')
    );
  }

  // Hardware title specs (display/hardware/cellular) stay intact even without custom_fields
  const hardwareOnlySpecRows = [
    makeDisplayRow('laptop-hw-only', {
      name: 'Apple MacBook Pro 14',
      brand: 'Apple',
      model: 'MacBook Pro 14',
      metadata: { category_slug: 'laptops' },
      specifications: {
        category_slug: 'laptops',
        hardware: {
          chipset: 'Apple M4 Pro',
          gpu: '16-core GPU',
          ram_gb: 24,
          storage_gb: 1024,
          ram_type: 'Unified Memory',
        },
        battery: { capacity_mah: 6000 },
      },
    }),
    makeDisplayRow('monitor-disp-only', {
      name: 'LG UltraGear 27GR95QE',
      brand: 'LG',
      model: '27GR95QE',
      metadata: { category_slug: 'monitors' },
      specifications: {
        category_slug: 'monitors',
        display: {
          size_inch: 27,
          panel_type: 'OLED',
          resolution: 'QHD',
          refresh_rate_hz: 240,
          brightness_nits: 1000,
        },
      },
    }),
    makeDisplayRow('tablet-spec-only', {
      name: 'Apple iPad Pro M4',
      brand: 'Apple',
      model: 'iPad Pro M4',
      storage_gb: 512,
      metadata: { category_slug: 'tablets' },
      specifications: {
        category_slug: 'tablets',
        display: { size_inch: 13, brightness_nits: 1600 },
        hardware: { ram_gb: 16, storage_gb: 512, chipset: 'Apple M4' },
        cellular: { has_5g: true, bands_5g: 'n77/n78' },
      },
    }),
  ];
  for (const hwRow of hardwareOnlySpecRows) {
    for (const slimmed of [
      withoutSpecSheet(hwRow),
      withScoringSpecs(hwRow),
      toHeroProductSuggestions([hwRow])[0]!,
    ]) {
      for (const locale of ['vi', 'en', 'cs'] as const) {
        assert.equal(
          formatProductDisplayTitle(slimmed, locale),
          formatProductDisplayTitle(hwRow, locale)
        );
      }
    }
  }

  // Non-display categories (smartphones, restaurants) keep bare { category_slug }
  for (const nonDisplaySlug of ['smartphones', 'restaurants'] as const) {
    const nonDisplayRow = makeDisplayRow(`non-display-${nonDisplaySlug}`, {
      entity_type: nonDisplaySlug === 'restaurants' ? 'place' : 'product',
      metadata: {
        category_slug: nonDisplaySlug,
        custom_fields: { active_ingredients: 'Secret', product_form: 'serum' },
      },
      specifications: {
        category_slug: nonDisplaySlug,
        custom_fields: {
          annual_fee_waiver_rule: 'Secret',
          resolution: '4K',
        },
      },
    });
    for (const slimmed of [
      withoutSpecSheet(nonDisplayRow),
      withScoringSpecs(nonDisplayRow),
      toHeroProductSuggestions([nonDisplayRow])[0]!,
    ]) {
      assert.deepEqual(slimmed.metadata, { category_slug: nonDisplaySlug });
      assert.deepEqual(slimmed.specifications, {
        category_slug: nonDisplaySlug,
      });
    }
  }

  // DOS/Rate#2777: plain-record and own-property guards across hero-products helpers.
  type HeroProductListArg = Parameters<typeof toHeroProductSuggestions>[0];
  const nullProto = <T extends Record<string, unknown>>(obj: T): T =>
    Object.assign(Object.create(null) as Record<string, unknown>, obj) as T;

  // 1. Non-array inputs & array-shaped entries (including expando arrays)
  // are safely skipped without wasting the MAX_HERO_PRODUCTS slice cap.
  for (const badList of [null, undefined, {}, 'products', 42, true]) {
    assert.deepEqual(
      toHeroProductSuggestions(badList as unknown as HeroProductListArg),
      []
    );
  }
  for (const badSlugInput of [
    null,
    undefined,
    'smartphones',
    42,
    [],
    Object.assign([], { category_slug: 'smartphones' }),
  ]) {
    assert.deepEqual(categorySlugOnly(badSlugInput), {});
  }

  const expandoProduct = Object.assign([], {
    id: 'p-expando',
    slug: 'expando-phone',
    name: 'Expando Phone',
    brand: 'Brand',
    model: 'Model',
    model_key: 'brand:model:standard',
    min_price: 10_000_000,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    key_specs: { chip: 'M4' },
  });
  const expandoSubfieldsRow = {
    id: 'p-expando-sub',
    slug: 'expando-sub',
    name: 'Expando Subfields',
    brand: 'Brand',
    model: 'Model',
    model_key: 'brand:model:sub',
    variant_name: null,
    key_specs: Object.assign([], { chip: 'Snapdragon', screen: '6.8 inch' }),
    storage_gb: 256,
    images: [],
    thumbnail: null,
    min_price: 15_000_000,
    merchant_count: 1,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    category_id: 'cat-tvs',
    metadata: Object.assign([], {
      category_slug: 'tvs',
      currency: 'PCT',
      price_unit: 'vnd_per_month',
      custom_fields: { panel_tech: 'OLED' },
    }),
    specifications: Object.assign([], {
      category_slug: 'tvs',
      custom_fields: { resolution: '4K' },
      display: { size_inch: 65 },
    }),
  } as unknown as HeroProductSuggestion;

  const filteredHero = toHeroProductSuggestions([
    null,
    undefined,
    'invalid',
    123,
    false,
    [],
    expandoProduct,
    expandoSubfieldsRow,
  ] as unknown as HeroProductListArg);
  assert.equal(filteredHero.length, 1);
  assert.equal(filteredHero[0]?.id, 'p-expando-sub');
  assert.deepEqual(filteredHero[0]?.key_specs, {});
  assert.deepEqual(filteredHero[0]?.metadata, {});
  assert.deepEqual(filteredHero[0]?.specifications, {});
  assert.equal(
    Object.hasOwn(filteredHero[0] ?? {}, 'currency'),
    false,
    'expando array metadata.currency must not leak'
  );
  assert.equal(
    Object.hasOwn(filteredHero[0] ?? {}, 'price_unit'),
    false,
    'expando array metadata.price_unit must not leak'
  );

  const overflowingProducts = [
    null,
    [],
    expandoProduct,
    'invalid',
    ...Array.from({ length: MAX_HERO_PRODUCTS + 10 }, (_, idx) => ({
      id: `p-cap-${idx + 1}`,
      slug: `p-cap-${idx + 1}`,
      name: `Product ${idx + 1}`,
      brand: 'Brand',
      model: `Model ${idx + 1}`,
      model_key: `brand:model-${idx + 1}`,
      variant_name: null,
      key_specs: {},
      storage_gb: null,
      images: [],
      thumbnail: null,
      min_price: 1_000_000,
      merchant_count: 1,
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      average_rating: 4.5,
      category_id: 'cat-phones',
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
    })),
  ] as unknown as HeroProductListArg;
  const cappedHero = toHeroProductSuggestions(overflowingProducts);
  assert.equal(cappedHero.length, MAX_HERO_PRODUCTS);
  assert.equal(cappedHero[0]?.id, 'p-cap-1');
  assert.equal(
    cappedHero[MAX_HERO_PRODUCTS - 1]?.id,
    `p-cap-${MAX_HERO_PRODUCTS}`
  );

  assert.deepEqual(
    withoutSpecSheet([] as unknown as MasterProduct).specifications,
    {}
  );
  assert.deepEqual(
    withScoringSpecs(null as unknown as MasterProduct).specifications,
    {}
  );
  assert.deepEqual(
    withLeaderboardRow({
      ...tvRowWithDisplay,
      item_variants: [
        null,
        'bad',
        Object.assign([], { id: 'expando-chip', variant_key: 'expando' }),
        { id: 'v-1', variant_key: '65-inch' },
      ],
    } as unknown as MasterProduct).images,
    []
  );

  // 2. Prototype-inherited properties on product, key_specs, metadata,
  // custom_fields, specifications, and spec groups are ignored cleanly.
  assert.deepEqual(
    categorySlugOnly(Object.create({ category_slug: 'tvs' })),
    {}
  );

  const protoOnlyProduct = Object.create({
    id: 'proto-id',
    slug: 'proto-slug',
    name: 'Proto TV',
    brand: 'Samsung',
    model: 'QN70',
    model_key: 'samsung:qn70:65',
    variant_name: '65 inch',
    key_specs: { chip: 'ProtoChip', screen: '65 inch' },
    storage_gb: 256,
    screen_size_inch: 65,
    images: ['https://cdn.rate.vn/proto.jpg'],
    thumbnail: 'https://cdn.rate.vn/proto.jpg',
    min_price: 20_000_000,
    merchant_count: 3,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    category_id: 'cat-tvs',
    category_slug: 'tvs',
    entity_type: 'service',
    currency: 'PCT',
    price_unit: 'vnd_per_month',
    metadata: {
      category_slug: 'bank-savings',
      currency: 'PCT',
      price_unit: 'vnd_per_month',
      term_months: 12,
      custom_fields: { tenor_months: 12 },
    },
    specifications: {
      category_slug: 'tvs',
      custom_fields: { resolution: '4K' },
      display: { size_inch: 65, resolution: '4K' },
    },
  });
  const protoHeroOut = toHeroProductSuggestions([
    protoOnlyProduct,
  ] as unknown as HeroProductListArg);
  assert.equal(protoHeroOut.length, 1);
  assert.equal(protoHeroOut[0]?.id, undefined);
  assert.equal(protoHeroOut[0]?.slug, undefined);
  assert.equal(protoHeroOut[0]?.name, undefined);
  assert.equal(protoHeroOut[0]?.storage_gb, undefined);
  assert.deepEqual(protoHeroOut[0]?.key_specs, {});
  assert.deepEqual(protoHeroOut[0]?.images, []);
  assert.deepEqual(protoHeroOut[0]?.metadata, {});
  assert.deepEqual(protoHeroOut[0]?.specifications, {});
  assert.equal(Object.hasOwn(protoHeroOut[0] ?? {}, 'entity_type'), false);
  assert.equal(Object.hasOwn(protoHeroOut[0] ?? {}, 'currency'), false);
  assert.equal(Object.hasOwn(protoHeroOut[0] ?? {}, 'price_unit'), false);
  assert.equal(Object.hasOwn(protoHeroOut[0] ?? {}, 'screen_size_inch'), false);

  // Inherited nested objects and fields do not shadow or leak alongside own fields.
  const mixedProtoProduct = Object.assign(
    Object.create({
      category_slug: 'bank-savings',
      currency: 'PCT',
      price_unit: 'vnd_per_month',
      entity_type: 'service',
      screen_size_inch: 99,
      storage_gb: 512,
    }),
    {
      id: 'mixed-proto-tv',
      slug: 'mixed-proto-tv',
      name: 'Mixed Proto TV',
      brand: 'LG',
      model: 'C4',
      model_key: 'lg:c4:standard',
      variant_name: null,
      key_specs: Object.assign(
        Object.create({ chip: 'InheritedChip', screen: 'InheritedScreen' }),
        { chip: 'Alpha 9' }
      ),
      images: ['https://cdn.rate.vn/c4.jpg'],
      thumbnail: 'https://cdn.rate.vn/c4.jpg',
      min_price: 25_000_000,
      merchant_count: 2,
      rating_score: 4.8,
      user_rating_weighted: 4.8,
      average_rating: 4.8,
      category_id: 'cat-tvs',
      metadata: Object.assign(
        Object.create({
          category_slug: 'bank-savings',
          currency: 'PCT',
          price_unit: 'vnd_per_month',
          term_months: 12,
          custom_fields: { panel_tech: 'InheritedPanel' },
        }),
        {
          category_slug: 'tvs',
          custom_fields: Object.assign(
            Object.create({ panel_tech: 'InheritedPanel' }),
            { resolution: '4K' }
          ),
        }
      ),
      specifications: Object.assign(
        Object.create({
          category_slug: 'bank-savings',
          hardware: { ram_gb: 64 },
        }),
        {
          category_slug: 'tvs',
          custom_fields: Object.assign(
            Object.create({ panel_tech: 'InheritedPanel' }),
            { screen_size_inch: 55 }
          ),
          display: Object.assign(
            Object.create({ size_inch: 85, refresh_rate_hz: 240 }),
            { resolution: '4K' }
          ),
        }
      ),
    }
  );

  const mixedHero = toHeroProductSuggestions([
    mixedProtoProduct,
  ] as unknown as HeroProductListArg)[0]!;
  assert.deepEqual(mixedHero.key_specs, {
    chip: 'Alpha 9',
    screen: undefined,
  });
  assert.equal(Object.hasOwn(mixedHero, 'entity_type'), false);
  assert.equal(Object.hasOwn(mixedHero, 'currency'), false);
  assert.equal(Object.hasOwn(mixedHero, 'price_unit'), false);
  assert.equal(Object.hasOwn(mixedHero, 'screen_size_inch'), false);
  assert.deepEqual(mixedHero.metadata, {
    category_slug: 'tvs',
    custom_fields: { resolution: '4K' },
  });
  assert.deepEqual(mixedHero.specifications, {
    category_slug: 'tvs',
    custom_fields: { screen_size_inch: 55 },
    display: { resolution: '4K' },
  });
  assert.deepEqual(
    withScoringSpecs(mixedProtoProduct as unknown as MasterProduct)
      .specifications,
    {
      category_slug: 'tvs',
      custom_fields: { screen_size_inch: 55 },
      display: { resolution: '4K' },
    }
  );

  const inheritedTabletGroups = {
    ...makeDisplayRow('proto-tablet', {
      metadata: Object.create({
        category_slug: 'bank-savings',
        currency: 'PCT',
        term_months: 6,
      }),
      specifications: Object.assign(
        Object.create({
          display: { size_inch: 13 },
          hardware: { ram_gb: 16 },
          cellular: { has_5g: true },
        }),
        {
          category_slug: 'tablets',
          display: Object.create({ size_inch: 13 }),
          hardware: Object.create({ ram_gb: 16, storage_gb: 512 }),
          cellular: Object.create({ has_5g: true }),
        }
      ),
    }),
  } as unknown as MasterProduct & HeroProductSuggestion;

  const inheritedTabletHero = toHeroProductSuggestions([
    inheritedTabletGroups,
  ])[0]!;
  assert.equal(Object.hasOwn(inheritedTabletHero, 'currency'), false);
  assert.deepEqual(inheritedTabletHero.metadata, {});
  assert.deepEqual(inheritedTabletHero.specifications, {
    category_slug: 'tablets',
  });
  assert.deepEqual(withoutSpecSheet(inheritedTabletGroups).specifications, {
    category_slug: 'tablets',
  });
  assert.deepEqual(withScoringSpecs(inheritedTabletGroups).specifications, {
    category_slug: 'tablets',
  });

  // Prototype-inherited specs in withScoringSpecs and chips in withLeaderboardRow.
  const protoScoringSpecsRow = {
    ...makeDisplayRow('proto-scoring-row', {
      key_specs: Object.create({ chip: 'InheritedChip' }),
      metadata: { category_slug: 'smartphones' },
      specifications: Object.create({
        category_slug: 'tvs',
        display: { refresh_rate_hz: 120, size_inch: 65 },
        hardware: { chipset: 'InheritedChip', ram_gb: 16 },
      }),
      item_variants: [
        Object.create({ id: 'v-proto-1', variant_key: '128gb' }),
        Object.create({ id: 'v-proto-2', variant_key: '256gb' }),
      ],
    }),
  } as unknown as MasterProduct;
  assert.deepEqual(withScoringSpecs(protoScoringSpecsRow).specifications, {});
  const protoLeaderboardRow = withLeaderboardRow(
    protoScoringSpecsRow
  ) as MasterProduct & { item_variants?: Array<Record<string, unknown>> };
  assert.deepEqual(protoLeaderboardRow.item_variants, [
    { id: undefined, variant_key: undefined, storage_gb: null, min_price: 0 },
    { id: undefined, variant_key: undefined, storage_gb: null, min_price: 0 },
  ]);

  // Prototype-inherited bank-savings term_months is ignored even when category_slug is own.
  const protoTermBankRow = makeDisplayRow('proto-bank-term', {
    entity_type: 'service',
    metadata: Object.assign(
      Object.create({
        term_months: 12,
        custom_fields: { tenor_months: 12 },
      }),
      { category_slug: 'bank-savings' }
    ),
    specifications: { category_slug: 'bank-savings' },
  });
  assert.deepEqual(withoutSpecSheet(protoTermBankRow).metadata, {
    category_slug: 'bank-savings',
  });

  // 3. Valid Object.create(null) products, key_specs, metadata, custom_fields,
  // and specifications slim accurately with exact output parity.
  const nullProtoCases: Array<
    [
      MasterProduct & HeroProductSuggestion,
      MasterProduct & HeroProductSuggestion,
    ]
  > = [
    [
      makeDisplayRow('null-proto-tv', {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        screen_size_inch: 65,
        key_specs: {
          chip: 'NQ4 AI Gen2',
          screen: '65 inch 4K',
          price_spread_audit: { spread_pct: 5 },
        },
        metadata: {
          category_slug: 'tvs',
          custom_fields: {
            panel_tech: 'Neo QLED',
            warranty_notes: 'Drop me',
          },
        },
        specifications: {
          category_slug: 'tvs',
          custom_fields: {
            screen_size_inch: 65,
            resolution: '4K',
            hdr_formats: ['HDR10+'],
          },
          display: {
            size_inch: 65,
            resolution: '4K',
            refresh_rate_hz: 120,
            brightness_nits: 1500,
          },
        },
      }),
      nullProto({
        ...makeDisplayRow('null-proto-tv', {
          name: 'Samsung QA65QN70H',
          brand: 'Samsung',
          model: 'QA65QN70H',
          screen_size_inch: 65,
          key_specs: nullProto({
            chip: 'NQ4 AI Gen2',
            screen: '65 inch 4K',
            price_spread_audit: { spread_pct: 5 },
          }),
          metadata: nullProto({
            category_slug: 'tvs',
            custom_fields: nullProto({
              panel_tech: 'Neo QLED',
              warranty_notes: 'Drop me',
            }),
          }),
          specifications: nullProto({
            category_slug: 'tvs',
            custom_fields: nullProto({
              screen_size_inch: 65,
              resolution: '4K',
              hdr_formats: ['HDR10+'],
            }),
            display: nullProto({
              size_inch: 65,
              resolution: '4K',
              refresh_rate_hz: 120,
              brightness_nits: 1500,
            }),
          }),
        }),
      }) as unknown as MasterProduct & HeroProductSuggestion,
    ],
    [
      makeDisplayRow('null-proto-tablet', {
        name: 'Apple iPad Pro M4',
        brand: 'Apple',
        model: 'iPad Pro M4',
        screen_size_inch: 13,
        storage_gb: 512,
        metadata: { category_slug: 'tablets' },
        specifications: {
          category_slug: 'tablets',
          custom_fields: {
            size_inch: 13,
            has_5g: true,
            ram_gb: 16,
            storage_gb: 512,
          },
          display: { size_inch: 13, brightness_nits: 1600 },
          hardware: { ram_gb: 16, storage_gb: 512, chipset: 'Apple M4' },
          cellular: { has_5g: true, bands_5g: 'n77/n78' },
        },
      }),
      nullProto({
        ...makeDisplayRow('null-proto-tablet', {
          name: 'Apple iPad Pro M4',
          brand: 'Apple',
          model: 'iPad Pro M4',
          screen_size_inch: 13,
          storage_gb: 512,
          metadata: nullProto({ category_slug: 'tablets' }),
          specifications: nullProto({
            category_slug: 'tablets',
            custom_fields: nullProto({
              size_inch: 13,
              has_5g: true,
              ram_gb: 16,
              storage_gb: 512,
            }),
            display: nullProto({ size_inch: 13, brightness_nits: 1600 }),
            hardware: nullProto({
              ram_gb: 16,
              storage_gb: 512,
              chipset: 'Apple M4',
            }),
            cellular: nullProto({ has_5g: true, bands_5g: 'n77/n78' }),
          }),
        }),
      }) as unknown as MasterProduct & HeroProductSuggestion,
    ],
    [
      makeDisplayRow('null-proto-bank', {
        name: 'Techcombank Savings',
        brand: 'Techcombank',
        model: 'Savings',
        entity_type: 'service',
        min_price: 5.4,
        metadata: {
          category_slug: 'bank-savings',
          currency: 'PCT',
          term_months: 12,
          custom_fields: { tenor_months: 12, account_type: 'online' },
        },
        specifications: { category_slug: 'bank-savings' },
      }),
      nullProto({
        ...makeDisplayRow('null-proto-bank', {
          name: 'Techcombank Savings',
          brand: 'Techcombank',
          model: 'Savings',
          entity_type: 'service',
          min_price: 5.4,
          metadata: nullProto({
            category_slug: 'bank-savings',
            currency: 'PCT',
            term_months: 12,
            custom_fields: nullProto({
              tenor_months: 12,
              account_type: 'online',
            }),
          }),
          specifications: nullProto({ category_slug: 'bank-savings' }),
        }),
      }) as unknown as MasterProduct & HeroProductSuggestion,
    ],
  ];

  for (const [plainRow, nullProtoRow] of nullProtoCases) {
    assert.deepEqual(
      toHeroProductSuggestions([nullProtoRow]),
      toHeroProductSuggestions([plainRow])
    );
    assert.deepEqual(
      withoutSpecSheet(nullProtoRow),
      withoutSpecSheet(plainRow)
    );
    assert.deepEqual(
      withScoringSpecs(nullProtoRow),
      withScoringSpecs(plainRow)
    );
    assert.deepEqual(
      withLeaderboardRow(nullProtoRow),
      withLeaderboardRow(plainRow)
    );
  }

  assert.deepEqual(
    withLeaderboardRow(
      nullProto({
        ...nullProtoCases[0]![1],
        item_variants: [
          nullProto({
            id: 'v1',
            variant_key: '55-inch',
            storage_gb: 0,
            min_price: 15_000_000,
          }),
          nullProto({
            id: 'v2',
            variant_key: '65-inch',
            storage_gb: 0,
            min_price: 20_000_000,
          }),
        ],
      }) as unknown as MasterProduct
    ),
    withLeaderboardRow({
      ...nullProtoCases[0]![0],
      item_variants: [
        {
          id: 'v1',
          variant_key: '55-inch',
          storage_gb: 0,
          min_price: 15_000_000,
        },
        {
          id: 'v2',
          variant_key: '65-inch',
          storage_gb: 0,
          min_price: 20_000_000,
        },
      ],
    } as unknown as MasterProduct)
  );

  console.log(
    'hero-products: withoutSpecSheet, withScoringSpecs, #1719, #2094, #2406, and #2777 guards passed'
  );
}

testHeroSearchInspector().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
