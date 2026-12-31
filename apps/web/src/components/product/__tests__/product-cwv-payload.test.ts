import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  NextIntlClientProvider,
  useLocale,
  useTimeZone,
  useTranslations,
} from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '@/lib/client-messages';
import {
  EMPTY_RADAR_SIGNAL,
  isMultiPlatformFloor,
  radarCsvCells,
  radarExportFields,
  radarLabel,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { discountVerdictCopy } from '@/lib/discount-verdict-copy';
import { hasReviewRiskEvidence } from '@/lib/merchant-risk-tone';
import {
  evaluateOmnibusPriceAudit,
  type OmnibusReferenceOfferInput,
} from '@/lib/omnibus-price-audit';
import { selectProductPoints } from '@/lib/product-points-display';
import type {
  MasterProductPriceHistorySummary,
  MerchantOffer,
  OfferDiscountAnalysis,
} from '@/lib/rate-domain';
import {
  evaluateReviewTrustAssessment,
  type ReviewItem,
} from '@/lib/rate-domain-core';
import { buildProductSpecExportRows } from '@/components/leaderboard/ProductSpecsExportToolbar';
import PriceHistorySection, {
  deduplicateMerchantOfferAnalyses,
  hasNotableMerchantAuditVerdict,
} from '@/components/price-history/PriceHistorySection';
import {
  LazyProductShareAuditButton,
  LazyProductSpecsExportToolbar,
} from '../LazyProductExportActions';
import {
  compactByOfferForOffersExplorer,
  compactOffersForOffersExplorer,
  compactOffersForPriceHistory,
  compactPriceHistoryForClient,
  compactProductPointsForClient,
  compactRadarSignalForClient,
  compactReviewsForClient,
  compactSpecsForExport,
} from '../compact-client-props';
import {
  pickProductDetailClientMessages,
  pruneProductDetailClientMessages,
  subtractSharedClientMessages,
  type ProductDetailMessageScope,
} from '../ProductDetailClientMessages';
import ProductDetailMessagesProvider, {
  mergeProductDetailMessages,
} from '../ProductDetailMessagesProvider';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const FRESH_OBSERVED_NOW_MS = Date.now();
function freshObservedAt(hoursAgo: number): string {
  return new Date(
    FRESH_OBSERVED_NOW_MS - hoursAgo * 60 * 60 * 1000
  ).toISOString();
}

const LOCALE_MESSAGES = {
  vi: viMessages,
  en: enMessages,
} as const;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function collectLeafPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const paths: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      paths.push(...collectLeafPaths(val as Record<string, unknown>, next));
    } else {
      paths.push(next);
    }
  }
  return paths;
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

function ProductDetailDeltaProbe({
  includeOptional,
}: {
  readonly includeOptional: boolean;
}) {
  const locale = useLocale();
  const timeZone = useTimeZone();
  const tNav = useTranslations('rate.nav');
  const tErr = useTranslations('errors.global');
  const tCompare = useTranslations('compare');
  const tWatchlist = useTranslations('watchlist');
  const tDeals = useTranslations('deals');
  const tStar = useTranslations('starRating');
  const tPd = useTranslations('productDetail');
  const tReviews = useTranslations('reviews');
  const tAnalyzer = useTranslations('analyzerCopy');
  const tVerdict = useTranslations('priceVerdict');
  const tSocial = useTranslations('socialSignals');
  const tSale = useTranslations('saleState');
  const tBranches = useTranslations('chainBranches');
  const tBank = useTranslations('bankDetail');

  const parts = [
    `locale=${locale}`,
    `tz=${timeZone}`,
    tNav('home'),
    tErr('tryAgain'),
    tCompare('quickToggleAddBtn'),
    tWatchlist('quickToggleBtnUnwatched'),
    tDeals('radarBadgeGenuine'),
    tStar('aria', { value: '4.5' }),
    tPd('exportMenu'),
    tReviews('reviewsShowMore'),
    tAnalyzer('reasonAuthentic'),
  ];
  if (includeOptional) {
    parts.push(
      tWatchlist('btnWatch'),
      tVerdict('labelFake'),
      tSocial('cancel'),
      tSale('soldOut'),
      tBranches('chainBranchesHeading'),
      tBank('relatedAllCategories')
    );
  }
  return React.createElement(
    'div',
    { 'data-testid': 'product-delta-probe' },
    parts.join('|')
  );
}

function DeepOverlapProbe() {
  const tDeep = useTranslations('deepNs');
  return React.createElement(
    'div',
    { 'data-testid': 'deep-overlap-probe' },
    [
      tDeep('level1.parentLeaf'),
      tDeep('level1.keep'),
      tDeep('level1.deltaLeaf'),
      tDeep('sibling'),
      tDeep('other'),
    ].join('|')
  );
}

function extractStaticProductDetailKeys(relPath: string): string[] {
  const src = readFileSync(join(webSrcDir, relPath), 'utf8');
  const keys = new Set<string>();
  for (const m of src.matchAll(/\bt\s*\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
    const key = m[1]!;
    if (key in viMessages.productDetail) {
      keys.add(key);
    }
  }
  for (const m of src.matchAll(/\b(priceHistoryMd\w+)\b/g)) {
    const key = m[1]!;
    if (key in viMessages.productDetail) {
      keys.add(key);
    }
  }
  return [...keys].sort();
}

async function run() {
  console.log('Running Product Detail CWV payload tests (DOS/Rate#3740)');

  // 1. Exhaustive key coverage across all client components using productDetail
  const componentGroups: Array<{
    file: string;
    options: Parameters<typeof pruneProductDetailClientMessages>[1];
  }> = [
    {
      file: 'components/leaderboard/ProductShareAuditButton.tsx',
      options: {},
    },
    {
      file: 'components/leaderboard/ProductOffersExplorer.tsx',
      options: { hasOffersOrHistory: true },
    },
    {
      file: 'components/price-history/PriceHistorySection.tsx',
      options: { hasOffersOrHistory: true },
    },
    {
      file: 'components/leaderboard/ProductValueCalculator.tsx',
      options: { showValueCalculator: true },
    },
    {
      file: 'components/product/item/ItemLazySizePanel.tsx',
      options: { lazySizes: true },
    },
    {
      file: 'components/item/ReverseRelatedItemsSection.tsx',
      options: { hasReverseRelations: true },
    },
  ];

  for (const [locale, rawMessages] of Object.entries(LOCALE_MESSAGES)) {
    const basePicked = pickClientMessages(
      rawMessages as unknown as Record<string, unknown>,
      'chainDetail'
    );

    for (const { file, options } of componentGroups) {
      const pruned = pruneProductDetailClientMessages(basePicked, options);
      const pd = pruned.productDetail as Record<string, unknown>;
      assert.ok(
        pd && typeof pd === 'object',
        `${locale}: productDetail exists`
      );
      const usedKeys = extractStaticProductDetailKeys(file);
      assert.ok(
        usedKeys.length > 0,
        `${file} must reference productDetail keys`
      );
      for (const key of usedKeys) {
        assert.ok(
          Object.hasOwn(pd, key),
          `${locale}: missing productDetail.${key} required by ${file}`
        );
      }
    }

    // lazySizes: true implies offers/history, priceVerdict, saleState, and PriceWatchButton keys
    const lazyOnly = pruneProductDetailClientMessages(basePicked, {
      lazySizes: true,
      hasOffersOrHistory: false,
      showPriceWatch: false,
    });
    const lazyPd = lazyOnly.productDetail as Record<string, unknown>;
    for (const childFile of [
      'components/product/item/ItemLazySizePanel.tsx',
      'components/leaderboard/ProductOffersExplorer.tsx',
      'components/price-history/PriceHistorySection.tsx',
    ]) {
      for (const key of extractStaticProductDetailKeys(childFile)) {
        assert.ok(
          Object.hasOwn(lazyPd, key),
          `${locale}: lazySizes must keep productDetail.${key} for ${childFile}`
        );
      }
    }
    assert.ok(
      Object.hasOwn(lazyOnly, 'saleState'),
      `${locale}: lazySizes must keep saleState`
    );
    assert.ok(
      Object.hasOwn(lazyOnly, 'priceVerdict'),
      `${locale}: lazySizes must keep priceVerdict`
    );
    const lazyWl = lazyOnly.watchlist as Record<string, unknown>;
    assert.ok(
      Object.hasOwn(lazyWl, 'btnWatch') &&
        Object.hasOwn(lazyWl, 'editorTitle') &&
        Object.hasOwn(lazyWl, 'saveTargetBtn'),
      `${locale}: lazySizes must keep PriceWatchButton watchlist keys`
    );

    // Reverse relation dynamic keys (relatedReverse_*)
    const withReverse = pruneProductDetailClientMessages(basePicked, {
      hasReverseRelations: true,
    });
    const revPd = withReverse.productDetail as Record<string, unknown>;
    for (const key of Object.keys(viMessages.productDetail)) {
      if (key.startsWith('relatedReverse_')) {
        assert.ok(
          Object.hasOwn(revPd, key),
          `${locale}: missing dynamic key productDetail.${key}`
        );
      }
    }

    // Standard smartphone configuration prunes server-only keys & inactive namespaces
    const phonePruned = pruneProductDetailClientMessages(basePicked, {
      categorySlug: 'smartphones',
      hasOffersOrHistory: true,
      showValueCalculator: true,
      lazySizes: false,
      hasReverseRelations: false,
      showChainBranches: false,
      showPriceWatch: true,
      showSocialSignals: true,
      extraPointCriterionKeys: ['software'],
    });
    const phonePd = phonePruned.productDetail as Record<string, unknown>;
    for (const serverOnlyKey of [
      'metaTitle',
      'ogTitle',
      'jumpNavOffers',
      'sidebarAriaLabel',
      'galleryZoomLabel',
      'googlePhotoBy',
      'breadcrumbHome',
      'bayesianTierHigh',
      'competitorsTitle',
      'variantLinksLabel',
      'orgFoundedPrefix',
      'relatedForward_developed_by',
      'relatedTrackRecordHeading',
      'sizePanelLoadFailed',
    ]) {
      assert.equal(
        Object.hasOwn(phonePd, serverOnlyKey),
        false,
        `${locale}: server-only/inactive key productDetail.${serverOnlyKey} must be omitted`
      );
    }

    assert.equal(
      Object.hasOwn(phonePruned, 'saleState'),
      false,
      `${locale}: saleState must be omitted when lazySizes is false`
    );
    assert.equal(
      Object.hasOwn(phonePruned, 'chainBranches'),
      false,
      `${locale}: chainBranches must be omitted when showChainBranches is false`
    );
    assert.equal(
      Object.hasOwn(phonePruned, 'bankDetail'),
      false,
      `${locale}: bankDetail must be omitted when hasReverseRelations is false`
    );
    assert.ok(
      Object.hasOwn(phonePruned, 'priceVerdict'),
      `${locale}: priceVerdict kept when hasOffersOrHistory is true`
    );
    assert.ok(
      Object.hasOwn(phonePruned, 'socialSignals'),
      `${locale}: socialSignals kept when showSocialSignals is true`
    );

    // pointCrit_* narrowed to smartphones + extraPointCriterionKeys
    const phoneReviews = phonePruned.reviews as Record<string, unknown>;
    assert.ok(
      Object.hasOwn(phoneReviews, 'pointCrit_camera'),
      `${locale}: smartphone criterion pointCrit_camera kept`
    );
    assert.ok(
      Object.hasOwn(phoneReviews, 'pointCrit_battery'),
      `${locale}: smartphone criterion pointCrit_battery kept`
    );
    assert.ok(
      Object.hasOwn(phoneReviews, 'pointCrit_software'),
      `${locale}: extraPointCriterionKeys pointCrit_software kept`
    );
    assert.equal(
      Object.hasOwn(phoneReviews, 'pointCrit_cooling'),
      false,
      `${locale}: air-conditioner pointCrit_cooling omitted on smartphone`
    );
    assert.equal(
      Object.hasOwn(phoneReviews, 'pointCrit_room_quality'),
      false,
      `${locale}: hotel pointCrit_room_quality omitted on smartphone`
    );

    // Earbuds legacy mapping (screen -> sound, camera -> anc) + reviewCategorySlug union
    const earbudsPruned = pruneProductDetailClientMessages(basePicked, {
      categorySlug: 'smartphones',
      reviewCategorySlug: 'earbuds',
      extraPointCriterionKeys: ['screen', 'camera'],
    });
    const earbudsReviews = earbudsPruned.reviews as Record<string, unknown>;
    assert.ok(
      Object.hasOwn(earbudsReviews, 'pointCrit_sound'),
      `${locale}: earbuds legacy screen -> pointCrit_sound kept`
    );
    assert.ok(
      Object.hasOwn(earbudsReviews, 'pointCrit_anc'),
      `${locale}: earbuds legacy camera -> pointCrit_anc kept`
    );
    assert.ok(
      Object.hasOwn(earbudsReviews, 'pointCrit_comfort'),
      `${locale}: earbuds criterion pointCrit_comfort kept`
    );

    // Non-retail page without offers, value calc, price watch, or social signals
    const nonRetailPruned = pruneProductDetailClientMessages(basePicked, {
      categorySlug: 'unknown-cat',
      hasOffersOrHistory: false,
      showValueCalculator: false,
      lazySizes: false,
      hasReverseRelations: false,
      showChainBranches: false,
      showPriceWatch: false,
      showSocialSignals: false,
    });
    assert.equal(Object.hasOwn(nonRetailPruned, 'priceVerdict'), false);
    assert.equal(Object.hasOwn(nonRetailPruned, 'socialSignals'), false);
    const wl = nonRetailPruned.watchlist as Record<string, unknown>;
    assert.ok(Object.hasOwn(wl, 'quickToggleTitleWatched'));
    assert.equal(Object.hasOwn(wl, 'btnWatch'), false);
    assert.equal(Object.hasOwn(wl, 'editorTitle'), false);
    // Unknown category keeps all pointCrit_* safely
    const fallbackReviews = nonRetailPruned.reviews as Record<string, unknown>;
    assert.ok(Object.hasOwn(fallbackReviews, 'pointCrit_cooling'));
  }

  // Prototype-pollution, options=null, and revoked Proxy safety
  assert.deepEqual(
    pruneProductDetailClientMessages(
      null as unknown as Record<string, unknown>
    ),
    {}
  );
  const { proxy: revokedMsgProxy, revoke: revokeMsg } = Proxy.revocable({}, {});
  revokeMsg();
  assert.deepEqual(
    pruneProductDetailClientMessages(
      revokedMsgProxy as Record<string, unknown>
    ),
    {}
  );
  const polluted = JSON.parse(
    '{"__proto__":{"polluted":1},"constructor":{"x":1},"productDetail":{"__proto__":{"bad":1},"exportMenu":"Export"}}'
  ) as Record<string, unknown>;
  const cleaned = pruneProductDetailClientMessages(polluted, null);
  assert.equal(Object.hasOwn(cleaned, '__proto__'), false);
  assert.equal(Object.hasOwn(cleaned, 'constructor'), false);
  assert.equal(
    (cleaned.productDetail as Record<string, unknown>).exportMenu,
    'Export'
  );
  assert.equal(
    Object.hasOwn(
      cleaned.productDetail as Record<string, unknown>,
      '__proto__'
    ),
    false
  );

  // 2. compactRadarSignalForClient preserves all client behavior while stripping bloat
  const bloatedSignal: RadarSignal = {
    verdict: 'genuine_deal',
    currency: 'VND',
    savingsPct: 14.5,
    fakeMarkupPct: 0,
    spreadPct: 21.3,
    genuineDeal: {
      masterProductId: 'mp-1',
      productSlug: 'iphone-16-pro-max-256gb',
      productName: 'Apple iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
      merchantId: 'm-1',
      merchantName: 'CellphoneS',
      platform: 'cellphones',
      listingUrl: 'https://cellphones.com.vn/iphone-16-pro-max-256gb',
      currentPrice: 29_990_000,
      originalPrice: 34_990_000,
      medianPrice90d: 35_076_000,
      minPrice90d: 29_990_000,
      verdict: 'genuine_all_time_low',
      savingsPct: 14.5,
      fakeMarkupPct: 0,
      trustScore: 95,
      isOfficialMall: true,
    } as unknown as NonNullable<RadarSignal['genuineDeal']>,
    fakeSaleTrap: {
      masterProductId: 'mp-1',
      merchantName: 'FakeShop',
    } as unknown as RadarSignal['fakeSaleTrap'],
    priceSpread: {
      masterProductId: 'mp-1',
      spreadPct: 21.3,
    } as unknown as RadarSignal['priceSpread'],
  };

  const compact = compactRadarSignalForClient(bloatedSignal);
  assert.equal(compact.fakeSaleTrap, null);
  assert.equal(compact.priceSpread, null);
  assert.deepEqual(compact.genuineDeal, {
    verdict: 'genuine_all_time_low',
    merchantName: 'CellphoneS',
    platform: 'cellphones',
  });
  assert.equal(
    isMultiPlatformFloor(compact.genuineDeal),
    isMultiPlatformFloor(bloatedSignal.genuineDeal)
  );
  assert.deepEqual(
    radarExportFields(compact),
    radarExportFields(bloatedSignal)
  );
  assert.deepEqual(radarCsvCells(compact), radarCsvCells(bloatedSignal));
  for (const loc of ['vi', 'en'] as const) {
    assert.equal(
      radarLabel(compact, 0, loc),
      radarLabel(bloatedSignal, 0, loc)
    );
  }
  assert.ok(
    JSON.stringify(compact).length < JSON.stringify(bloatedSignal).length / 2,
    'compacted radarSignal must be less than half the serialized size'
  );

  // Additional radar verdicts: fake_sale_trap, none with spreadPct, currency PCT, null/revoked
  const fakeTrapCompact = compactRadarSignalForClient({
    verdict: 'fake_sale_trap',
    currency: 'PCT',
    savingsPct: 0,
    fakeMarkupPct: 28.4,
    spreadPct: 12.1,
    genuineDeal: null,
    fakeSaleTrap: {
      merchantName: 'Trap',
    } as unknown as RadarSignal['fakeSaleTrap'],
    priceSpread: null,
  });
  assert.equal(fakeTrapCompact.verdict, 'fake_sale_trap');
  assert.equal(fakeTrapCompact.currency, 'PCT');
  assert.equal(fakeTrapCompact.fakeMarkupPct, 28.4);
  assert.equal(fakeTrapCompact.fakeSaleTrap, null);
  assert.equal(fakeTrapCompact.genuineDeal, null);

  const spreadOnlyCompact = compactRadarSignalForClient({
    verdict: 'none',
    savingsPct: 0,
    fakeMarkupPct: 0,
    spreadPct: 18.5,
    genuineDeal: null,
    fakeSaleTrap: null,
    priceSpread: { spreadPct: 18.5 } as unknown as RadarSignal['priceSpread'],
  });
  assert.equal(spreadOnlyCompact.verdict, 'none');
  assert.equal(spreadOnlyCompact.spreadPct, 18.5);
  assert.equal(spreadOnlyCompact.priceSpread, null);

  assert.deepEqual(compactRadarSignalForClient(null), EMPTY_RADAR_SIGNAL);
  const { proxy: revokedRadar, revoke: revokeRadar } = Proxy.revocable({}, {});
  revokeRadar();
  assert.deepEqual(
    compactRadarSignalForClient(revokedRadar as RadarSignal),
    EMPTY_RADAR_SIGNAL
  );

  // 3. compactProductPointsForClient strips master_id & first_seen and handles sparse/null/revoked
  const rawPoints = [
    {
      id: 'pt-1',
      master_id: 'mp-secret-uuid-1111',
      criterion_key: 'camera',
      kind: 'pro',
      label: 'Sharp telephoto zoom',
      support: 5,
      reviewer_count: 4,
      has_expert: true,
      has_own_words: true,
      first_seen: '2026-01-01T00:00:00Z',
      last_seen: '2026-10-01T00:00:00Z',
      method: 'ai',
      updated_at: '2026-10-02T00:00:00Z',
    },
  ];
  const compactPoints = compactProductPointsForClient(rawPoints);
  assert.equal(compactPoints.length, 1);
  assert.equal('master_id' in compactPoints[0]!, false);
  assert.equal('first_seen' in compactPoints[0]!, false);
  assert.deepEqual(
    selectProductPoints(compactPoints, { categorySlug: 'smartphones' }),
    selectProductPoints(rawPoints, { categorySlug: 'smartphones' })
  );
  assert.deepEqual(compactProductPointsForClient(null), []);
  // Sparse array + null element safety
  const sparsePoints = new Array(5);
  sparsePoints[0] = null;
  sparsePoints[3] = rawPoints[0];
  assert.equal(compactProductPointsForClient(sparsePoints).length, 1);
  const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
  revokeArr();
  assert.deepEqual(compactProductPointsForClient(revokedArr), []);

  // 4. LazyProductSpecsExportToolbar and LazyProductShareAuditButton preserve exact SSR DOM & test IDs
  for (const [locale, messages] of Object.entries(LOCALE_MESSAGES)) {
    const providerProps = {
      locale,
      messages,
      timeZone: 'Asia/Ho_Chi_Minh',
    } as unknown as React.ComponentProps<typeof NextIntlClientProvider>;

    const specsHtml = renderToStaticMarkup(
      React.createElement(
        NextIntlClientProvider,
        providerProps,
        React.createElement(LazyProductSpecsExportToolbar, {
          productName: 'iPhone 16 Pro Max 256GB',
          productSlug: 'iphone-16-pro-max-256gb',
          brand: 'Apple',
          specifications: {},
          keySpecs: {},
          categorySlug: 'smartphones',
        })
      )
    );
    assert.equal(
      specsHtml,
      '',
      'LazyProductSpecsExportToolbar returns null after removing consumer exports (DOS/Rate#5982)'
    );

    const shareHtml = renderToStaticMarkup(
      React.createElement(
        NextIntlClientProvider,
        providerProps,
        React.createElement(LazyProductShareAuditButton, {
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          modelKey: 'iphone-16-pro-max-256gb',
          userScore5: 4.8,
          expertScore10: 9.2,
          authenticReviews: 42,
          minPriceVnd: 29_990_000,
          currency: 'VND',
          categorySlug: 'smartphones',
          offerCount: 5,
        })
      )
    );
    assert.match(shareHtml, /data-testid="product-export-og-png-btn"/);
    assert.match(shareHtml, /data-testid="pdv-ai-deal-hunt-btn"/);
    assert.doesNotMatch(shareHtml, /data-testid="product-export-csv-btn"/);
    assert.doesNotMatch(shareHtml, /data-testid="product-export-json-btn"/);
    assert.doesNotMatch(shareHtml, /class="rate-export-menu"/);
    assert.doesNotMatch(shareHtml, /\/10/);
  }

  // 5. Delta-merge ProductDetailClientMessages omits CLIENT_MESSAGE_SCOPES.shared
  //    from the serialized payload and reconstructs full coverage across vi/en/cs (DOS/Rate#3827).
  const SHARED_ONLY_TOP_LEVEL_NAMESPACES = [
    'rate',
    'errors',
    'compare',
    'deals',
    'starRating',
  ] as const;

  const deltaScopes: readonly ProductDetailMessageScope[] = [
    'productDetail',
    'chainDetail',
    'bankDetail',
  ];

  const deltaOptionProfiles: Array<{
    name: string;
    options: Parameters<typeof pickProductDetailClientMessages>[2];
    expectWatchlistDelta: boolean;
  }> = [
    {
      name: 'retail-smartphone',
      options: {
        categorySlug: 'smartphones',
        hasOffersOrHistory: true,
        showValueCalculator: true,
        lazySizes: false,
        hasReverseRelations: false,
        showChainBranches: false,
        showPriceWatch: true,
        showSocialSignals: true,
      },
      expectWatchlistDelta: true,
    },
    {
      name: 'full-org-with-lazy-sizes',
      options: {
        categorySlug: 'smartphones',
        hasOffersOrHistory: true,
        showValueCalculator: true,
        lazySizes: true,
        hasReverseRelations: true,
        showChainBranches: true,
        showPriceWatch: true,
        showSocialSignals: true,
      },
      expectWatchlistDelta: true,
    },
    {
      name: 'non-retail-no-price-watch',
      options: {
        categorySlug: 'unknown-cat',
        hasOffersOrHistory: false,
        showValueCalculator: false,
        lazySizes: false,
        hasReverseRelations: false,
        showChainBranches: false,
        showPriceWatch: false,
        showSocialSignals: false,
      },
      expectWatchlistDelta: false,
    },
  ];

  for (const [locale, rawMessages] of Object.entries(LOCALE_MESSAGES)) {
    const fullMessages = rawMessages as unknown as Record<string, unknown>;
    const sharedMessages = pickClientMessages(fullMessages, 'shared');
    const sharedLeafPaths = new Set(collectLeafPaths(sharedMessages));
    assert.ok(
      sharedLeafPaths.size > 0,
      `${locale}: shared leaf paths must be non-empty`
    );

    for (const scope of deltaScopes) {
      for (const profile of deltaOptionProfiles) {
        const expectedFull = pruneProductDetailClientMessages(
          pickClientMessages(fullMessages, scope),
          profile.options
        );
        const delta = pickProductDetailClientMessages(
          fullMessages,
          scope,
          profile.options
        );

        // Shared-only top-level namespaces are never duplicated in delta
        for (const sharedNs of SHARED_ONLY_TOP_LEVEL_NAMESPACES) {
          assert.equal(
            Object.hasOwn(delta, sharedNs),
            false,
            `${locale}/${scope}/${profile.name}: shared namespace ${sharedNs} must be omitted from delta`
          );
        }

        // Zero leaf keys from shared are duplicated in delta
        const deltaLeafPaths = collectLeafPaths(delta);
        for (const leaf of deltaLeafPaths) {
          assert.equal(
            sharedLeafPaths.has(leaf),
            false,
            `${locale}/${scope}/${profile.name}: shared key ${leaf} must not be duplicated in delta`
          );
        }

        // Partially overlapping `watchlist` namespace handling
        if (profile.expectWatchlistDelta) {
          const deltaWl = delta.watchlist as Record<string, unknown>;
          assert.ok(
            deltaWl && typeof deltaWl === 'object',
            `${locale}/${scope}/${profile.name}: delta.watchlist must include PriceWatchButton keys`
          );
          assert.ok(Object.hasOwn(deltaWl, 'btnWatch'));
          assert.ok(Object.hasOwn(deltaWl, 'editorTitle'));
          assert.ok(Object.hasOwn(deltaWl, 'saveTargetBtn'));
          for (const key of Object.keys(deltaWl)) {
            assert.equal(
              key.startsWith('quickToggle'),
              false,
              `${locale}/${scope}/${profile.name}: watchlist.${key} is already in shared and must be omitted`
            );
          }
        } else {
          assert.equal(
            Object.hasOwn(delta, 'watchlist'),
            false,
            `${locale}/${scope}/${profile.name}: watchlist must be omitted entirely when PriceWatchButton is inactive`
          );
        }

        // Merged result is byte-for-byte structurally identical to the pruned full bag
        const merged = mergeProductDetailMessages(sharedMessages, delta);
        assert.deepEqual(
          merged,
          expectedFull,
          `${locale}/${scope}/${profile.name}: merged messages must match pruned full bag`
        );

        // Delta payload saves significant raw JSON bytes over full pruned bag
        const fullBytes = Buffer.byteLength(JSON.stringify(expectedFull));
        const deltaBytes = Buffer.byteLength(JSON.stringify(delta));
        assert.ok(
          fullBytes - deltaBytes >= 3_500,
          `${locale}/${scope}/${profile.name}: expected >= 3500 raw bytes saved (got ${fullBytes - deltaBytes})`
        );
      }
    }

    // Live SSR render with ProductDetailMessagesProvider: full org profile
    const fullOrgDelta = pickProductDetailClientMessages(
      fullMessages,
      'chainDetail',
      {
        categorySlug: 'smartphones',
        hasOffersOrHistory: true,
        showValueCalculator: true,
        lazySizes: true,
        hasReverseRelations: true,
        showChainBranches: true,
        showPriceWatch: true,
        showSocialSignals: true,
      }
    );
    const fullOrgHtml = renderWithZeroConsoleErrors(
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: sharedMessages,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(
          ProductDetailMessagesProvider,
          { messages: fullOrgDelta },
          React.createElement(ProductDetailDeltaProbe, {
            includeOptional: true,
          })
        )
      )
    );
    assert.ok(fullOrgHtml.includes('data-testid="product-delta-probe"'));
    assert.ok(
      fullOrgHtml.includes(`locale=${locale}|tz=Asia/Ho_Chi_Minh|`),
      `${locale}: ProductDetailMessagesProvider must forward locale and timeZone`
    );
    assert.ok(
      fullOrgHtml.includes(
        (fullMessages.watchlist as Record<string, string>)
          .quickToggleBtnUnwatched!
      ),
      `${locale}: inherited watchlist.quickToggleBtnUnwatched must resolve`
    );
    assert.ok(
      fullOrgHtml.includes(
        (fullMessages.watchlist as Record<string, string>).btnWatch!
      ),
      `${locale}: delta watchlist.btnWatch must resolve`
    );
    assert.ok(
      fullOrgHtml.includes(
        (fullMessages.productDetail as Record<string, string>).exportMenu!
      ),
      `${locale}: delta productDetail.exportMenu must resolve`
    );
    assert.ok(
      fullOrgHtml.includes(
        (fullMessages.chainBranches as Record<string, string>)
          .chainBranchesHeading!
      ),
      `${locale}: delta chainBranches.chainBranchesHeading must resolve`
    );
    assert.ok(
      fullOrgHtml.includes(
        (fullMessages.bankDetail as Record<string, string>)
          .relatedAllCategories!
      ),
      `${locale}: delta bankDetail.relatedAllCategories must resolve`
    );

    // Live SSR render with ProductDetailMessagesProvider: non-retail profile (no watchlist in delta)
    const nonRetailDelta = pickProductDetailClientMessages(
      fullMessages,
      'productDetail',
      {
        categorySlug: 'unknown-cat',
        hasOffersOrHistory: false,
        showValueCalculator: false,
        lazySizes: false,
        hasReverseRelations: false,
        showChainBranches: false,
        showPriceWatch: false,
        showSocialSignals: false,
      }
    );
    assert.equal(Object.hasOwn(nonRetailDelta, 'watchlist'), false);
    const nonRetailHtml = renderWithZeroConsoleErrors(
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: sharedMessages,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(
          ProductDetailMessagesProvider,
          { messages: nonRetailDelta },
          React.createElement(ProductDetailDeltaProbe, {
            includeOptional: false,
          })
        )
      )
    );
    assert.ok(
      nonRetailHtml.includes(
        (fullMessages.watchlist as Record<string, string>)
          .quickToggleBtnUnwatched!
      ),
      `${locale}: inherited watchlist.quickToggleBtnUnwatched must resolve even when delta omits watchlist`
    );
  }

  // Deep-merge preserves multi-level nested overlapping namespaces via React provider
  const deepOverlapHtml = renderWithZeroConsoleErrors(
    React.createElement(
      IntlProvider,
      {
        locale: 'en',
        messages: {
          deepNs: {
            level1: { parentLeaf: 'ParentLeaf', keep: 'KeepMe' },
            sibling: 'ParentSibling',
          },
        },
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(
        ProductDetailMessagesProvider,
        {
          messages: {
            deepNs: {
              level1: { deltaLeaf: 'DeltaLeaf' },
              other: 'DeltaOther',
            },
          },
        },
        React.createElement(DeepOverlapProbe)
      )
    )
  );
  assert.ok(
    deepOverlapHtml.includes(
      'ParentLeaf|KeepMe|DeltaLeaf|ParentSibling|DeltaOther'
    ),
    'ProductDetailMessagesProvider must deep-merge multi-level overlapping namespaces without dropping sibling or parent leaves'
  );

  // subtractSharedClientMessages and mergeProductDetailMessages edge-case safety
  assert.deepEqual(
    subtractSharedClientMessages(
      {
        ns: {
          same: 'x',
          override: 'new',
          nested: { keep: 'k', same: 's' },
          arrSame: ['a', 'b'],
          arrDiff: ['a', 'c'],
        },
      },
      {
        ns: {
          same: 'x',
          override: 'old',
          nested: { same: 's' },
          arrSame: ['a', 'b'],
          arrDiff: ['a', 'b'],
        },
      }
    ),
    {
      ns: {
        override: 'new',
        nested: { keep: 'k' },
        arrDiff: ['a', 'c'],
      },
    }
  );

  assert.deepEqual(
    pickProductDetailClientMessages(
      null as unknown as Record<string, unknown>,
      'productDetail'
    ),
    {}
  );
  assert.deepEqual(
    subtractSharedClientMessages(
      null as unknown as Record<string, unknown>,
      {}
    ),
    {}
  );
  const { proxy: revokedDeltaProxy, revoke: revokeDelta } = Proxy.revocable(
    {},
    {}
  );
  revokeDelta();
  assert.deepEqual(
    mergeProductDetailMessages(revokedDeltaProxy, { ok: 'yes' }),
    { ok: 'yes' }
  );
  assert.deepEqual(
    mergeProductDetailMessages({ ok: 'yes' }, revokedDeltaProxy),
    { ok: 'yes' }
  );
  assert.deepEqual(
    subtractSharedClientMessages(
      revokedDeltaProxy as Record<string, unknown>,
      {}
    ),
    {}
  );

  // Prototype-pollution, type-transition, throwing-getter, null, & cyclic guards
  const pollutedDelta = JSON.parse(
    '{"__proto__":{"polluted":1},"constructor":{"x":1},"nested":{"__proto__":{"bad":1},"safe":"ok"}}'
  ) as Record<string, unknown>;
  const mergedPolluted = mergeProductDetailMessages(
    { nested: { fromParent: 'yes' } },
    pollutedDelta
  );
  assert.equal(Object.hasOwn(mergedPolluted, '__proto__'), false);
  assert.equal(Object.hasOwn(mergedPolluted, 'constructor'), false);
  assert.deepEqual(mergedPolluted.nested, { fromParent: 'yes', safe: 'ok' });

  const subtractedPolluted = subtractSharedClientMessages(pollutedDelta, {});
  assert.equal(Object.hasOwn(subtractedPolluted, '__proto__'), false);
  assert.equal(Object.hasOwn(subtractedPolluted, 'constructor'), false);
  assert.deepEqual(subtractedPolluted.nested, { safe: 'ok' });

  // Type-transition branch (shared primitive vs source polluted record & vice versa)
  const typeTransitionObj = subtractSharedClientMessages(pollutedDelta, {
    nested: 'shared-primitive',
  });
  assert.deepEqual(typeTransitionObj.nested, { safe: 'ok' });
  assert.equal(
    Object.hasOwn(
      typeTransitionObj.nested as Record<string, unknown>,
      '__proto__'
    ),
    false
  );
  assert.deepEqual(
    subtractSharedClientMessages(
      { nested: 'override-str' },
      { nested: { a: '1' } }
    ),
    { nested: 'override-str' }
  );

  // Null / undefined parent or delta safety
  assert.deepEqual(mergeProductDetailMessages(null, { a: '1' }), { a: '1' });
  assert.deepEqual(mergeProductDetailMessages({ a: '1' }, null), { a: '1' });
  assert.deepEqual(mergeProductDetailMessages(undefined, undefined), {});

  // Throwing property getter safety
  const throwingObj: Record<string, unknown> = { ok: 'yes' };
  Object.defineProperty(throwingObj, 'boom', {
    enumerable: true,
    get() {
      throw new Error('hostile getter');
    },
  });
  assert.deepEqual(mergeProductDetailMessages(throwingObj, { add: '2' }), {
    ok: 'yes',
    add: '2',
  });
  assert.deepEqual(subtractSharedClientMessages(throwingObj, {}), {
    ok: 'yes',
  });

  // Branching cyclic object terminates in O(1) and yields JSON-serializable acyclic output
  const cyclic: Record<string, unknown> = { label: 'cyclic' };
  cyclic.a = cyclic;
  cyclic.b = cyclic;
  const mergedCyclic = mergeProductDetailMessages({ base: 'ok' }, cyclic);
  assert.equal(mergedCyclic.base, 'ok');
  assert.equal(mergedCyclic.label, 'cyclic');
  assert.doesNotThrow(() => JSON.stringify(mergedCyclic));

  const subtractedCyclic = subtractSharedClientMessages(cyclic, {});
  assert.equal(subtractedCyclic.label, 'cyclic');
  assert.doesNotThrow(() => JSON.stringify(subtractedCyclic));

  // 6. DOS/Rate#3844: footer-icons.svg sprite + zero react-icons in FooterDynamic & FooterTop
  const footerSpritePath = join(
    webSrcDir,
    '..',
    'public',
    'img',
    'footer-icons.svg'
  );
  const footerSpriteSvg = readFileSync(footerSpritePath, 'utf8');
  assert.ok(
    !footerSpriteSvg.includes('style=') && !footerSpriteSvg.includes('<script'),
    'footer-icons.svg must stay CSP-safe without inline styles or scripts'
  );
  const expectedFooterSymbols = [
    'facebook',
    'instagram',
    'linkedin',
    'youtube',
    'tiktok',
    'github',
    'discord',
    'x-twitter',
    'telegram',
    'shield-check',
    'code-slash',
    'shop',
    'arrow-left-right',
    'bell',
  ] as const;
  for (const symId of expectedFooterSymbols) {
    assert.ok(
      footerSpriteSvg.includes(`<symbol id="footer-icon-${symId}" viewBox="`),
      `footer-icons.svg must define symbol footer-icon-${symId} with explicit viewBox`
    );
  }
  const symbolMatches =
    footerSpriteSvg.match(/<symbol\s+id="footer-icon-/g) ?? [];
  assert.equal(
    symbolMatches.length,
    expectedFooterSymbols.length,
    'footer-icons.svg must contain exactly the 14 expected footer symbols'
  );

  const footerDynamicSource = readFileSync(
    join(webSrcDir, 'app/[locale]/components/footer/FooterDynamic.tsx'),
    'utf8'
  );
  const footerTopSource = readFileSync(
    join(webSrcDir, 'app/[locale]/components/footer-top.tsx'),
    'utf8'
  );
  for (const [label, src] of [
    ['FooterDynamic.tsx', footerDynamicSource],
    ['footer-top.tsx', footerTopSource],
  ] as const) {
    assert.equal(
      /from\s+['"]react-icons\//.test(src),
      false,
      `${label} must not import react-icons`
    );
    assert.equal(
      /^\s*['"]use client['"]/.test(src),
      false,
      `${label} must stay a Server Component`
    );
    assert.ok(
      src.includes('/img/footer-icons.svg?v=1'),
      `${label} must reference /img/footer-icons.svg?v=1`
    );
    assert.ok(
      src.includes('aria-hidden="true"'),
      `${label} sprite icons must stay aria-hidden="true"`
    );
  }

  // 7. DOS/Rate#3844: useReviewFormV2 option prunes/keeps reviews.v2* keys (retaining shared v2ErrInvalid)
  const expectedV2Keys = Object.keys(viMessages.reviews).filter((k) =>
    k.startsWith('v2')
  );
  const v2ExclusiveKeys = expectedV2Keys.filter((k) => k !== 'v2ErrInvalid');
  assert.equal(
    expectedV2Keys.length,
    29,
    'expected 29 reviews.v2* keys in vi.json'
  );
  assert.equal(
    v2ExclusiveKeys.length,
    28,
    'expected 28 ReviewFormV2-exclusive keys plus shared v2ErrInvalid'
  );
  for (const [locale, rawMessages] of Object.entries(LOCALE_MESSAGES)) {
    const basePicked = pickClientMessages(
      rawMessages as unknown as Record<string, unknown>,
      'productDetail'
    );
    const withoutV2KnownCat = pruneProductDetailClientMessages(basePicked, {
      categorySlug: 'smartphones',
      useReviewFormV2: false,
    });
    const reviewsNoV2 = withoutV2KnownCat.reviews as Record<string, unknown>;
    for (const v2Key of v2ExclusiveKeys) {
      assert.equal(
        Object.hasOwn(reviewsNoV2, v2Key),
        false,
        `${locale}: reviews.${v2Key} must be omitted when useReviewFormV2 is false`
      );
    }
    assert.ok(
      Object.hasOwn(reviewsNoV2, 'v2ErrInvalid'),
      `${locale}: reviews.v2ErrInvalid must be kept for legacy v1 submit/edit/delete error handling`
    );
    assert.ok(
      Object.hasOwn(reviewsNoV2, 'reviewsShowMore') &&
        Object.hasOwn(reviewsNoV2, 'pointCrit_camera'),
      `${locale}: non-v2 reviews keys must stay when useReviewFormV2 is false`
    );

    const withoutV2UnknownCat = pruneProductDetailClientMessages(basePicked, {
      categorySlug: 'unknown-cat',
      useReviewFormV2: false,
    });
    const reviewsUnknownNoV2 = withoutV2UnknownCat.reviews as Record<
      string,
      unknown
    >;
    for (const v2Key of v2ExclusiveKeys) {
      assert.equal(
        Object.hasOwn(reviewsUnknownNoV2, v2Key),
        false,
        `${locale}: reviews.${v2Key} must be omitted even on unknown category when useReviewFormV2 is false`
      );
    }
    assert.ok(
      Object.hasOwn(reviewsUnknownNoV2, 'v2ErrInvalid'),
      `${locale}: unknown category must retain shared reviews.v2ErrInvalid`
    );
    assert.ok(
      Object.hasOwn(reviewsUnknownNoV2, 'pointCrit_cooling'),
      `${locale}: unknown category still keeps pointCrit_* fallback when useReviewFormV2 is false`
    );

    const withV2 = pruneProductDetailClientMessages(basePicked, {
      categorySlug: 'smartphones',
      useReviewFormV2: true,
    });
    const reviewsWithV2 = withV2.reviews as Record<string, unknown>;
    for (const v2Key of expectedV2Keys) {
      assert.ok(
        Object.hasOwn(reviewsWithV2, v2Key),
        `${locale}: reviews.${v2Key} must be kept when useReviewFormV2 is true`
      );
    }
  }

  // 8. DOS/Rate#3844: compactOffersForPriceHistory keeps only OmnibusReferenceOfferInput fields
  const rawHeavyOffers = [
    {
      id: 'off-1',
      product_id: 'prod-1',
      price_current: 28990000,
      price_original: 34990000,
      availability: 'in_stock' as const,
      observed_at: freshObservedAt(2),
      implausiblyLow: false,
      platform: 'shopee',
      title: 'Apple iPhone 16 Pro Max 256GB VN/A Chinh Hang',
      url: 'https://shopee.vn/item/1234567890',
      merchant: {
        id: 'm-1',
        name: 'Apple Flagship Store',
        risk_score: 0.02,
      },
      images: ['https://cdn.example.com/1.jpg'],
    },
    {
      id: '\u0007',
      product_id: 'prod-fallback',
      price_current: -0,
      availability: 'out_of_stock' as const,
      implausiblyLow: true,
    },
    {
      id: 'bad-nan',
      price_current: Number.NaN,
    },
  ];
  const compactedOffers = compactOffersForPriceHistory(
    rawHeavyOffers as unknown as OmnibusReferenceOfferInput[]
  );
  assert.deepEqual(compactedOffers, [
    {
      id: 'off-1',
      price_current: 28990000,
      availability: 'in_stock',
      implausiblyLow: false,
    },
    {
      product_id: 'prod-fallback',
      price_current: 0,
      availability: 'out_of_stock',
      implausiblyLow: true,
    },
  ]);
  assert.equal(Object.is(compactedOffers[1]!.price_current, -0), false);
  assert.ok(
    JSON.stringify(compactedOffers).length <
      JSON.stringify(rawHeavyOffers).length * 0.5,
    'compactOffersForPriceHistory must cut offer RSC payload by >50%'
  );
  assert.deepEqual(compactOffersForPriceHistory(null), []);
  const { proxy: revokedOffersProxy, revoke: revokeOffers } = Proxy.revocable(
    [],
    {}
  );
  revokeOffers();
  assert.deepEqual(
    compactOffersForPriceHistory(
      revokedOffersProxy as unknown as OmnibusReferenceOfferInput[]
    ),
    []
  );
  const sparseOffers = new Array<OmnibusReferenceOfferInput>(1e7);
  sparseOffers[999_999] = { id: 'sparse-1', price_current: 1000000 };
  assert.deepEqual(compactOffersForPriceHistory(sparseOffers), [
    { id: 'sparse-1', price_current: 1000000 },
  ]);
  const throwingOffer: Record<string, unknown> = {
    id: 'throw-off',
    price_current: 500000,
  };
  Object.defineProperty(throwingOffer, 'availability', {
    enumerable: true,
    get() {
      throw new Error('hostile offer getter');
    },
  });
  assert.deepEqual(
    compactOffersForPriceHistory([
      throwingOffer as unknown as OmnibusReferenceOfferInput,
    ]),
    [{ id: 'throw-off', price_current: 500000 }]
  );

  // 9. DOS/Rate#3844: compactByOfferForOffersExplorer preserves discountVerdictCopy parity
  const fullByOffer: Record<string, OfferDiscountAnalysis> = {
    'off-fake': {
      product_id: 'off-fake',
      merchant_name: 'Shop Alpha',
      platform: 'shopee',
      price_current: 28990000,
      price_original: 39990000,
      claimed_discount_pct: 28,
      historical_min_price: 27990000,
      historical_median_price: 29500000,
      historical_max_price: 31990000,
      observation_count: 42,
      real_discount_vs_median_pct: 2,
      verdict: 'fake_discount',
      badge_label: 'Giam gia ao',
      explanation:
        'Gia niem yet 39.990.000 d cao hon muc gia cao nhat tung ghi nhan 31.990.000 d.',
      availability: 'in_stock',
      currency: 'VND',
    },
    'off-real': {
      product_id: 'off-real',
      merchant_name: 'Shop Beta',
      platform: 'cellphones',
      price_current: 24990000,
      price_original: 29990000,
      claimed_discount_pct: 17,
      historical_min_price: 24990000,
      historical_median_price: 28990000,
      historical_max_price: 30990000,
      observation_count: 30,
      real_discount_vs_median_pct: 14,
      verdict: 'genuine_deal',
      badge_label: 'Giam that',
      explanation: 'Thap hon 14% so voi gia trung vi 28.990.000 d.',
      availability: 'in_stock',
      currency: 'VND',
    },
    'off-pct': {
      product_id: 'off-pct',
      merchant_name: 'Bank C',
      platform: 'bank',
      price_current: 6.2,
      price_original: null,
      claimed_discount_pct: 0,
      historical_min_price: 5.5,
      historical_median_price: 5.8,
      historical_max_price: 6.2,
      observation_count: 15,
      real_discount_vs_median_pct: 0,
      verdict: 'normal_price',
      badge_label: 'Binh thuong',
      explanation: 'Lai suat on dinh.',
      availability: 'in_stock',
      currency: 'PCT',
    },
  };
  (fullByOffer['off-fake'] as unknown as Record<string, unknown>).points = [
    { price: 29500000, observed_at: '2026-11-01' },
  ];
  const compactedByOffer = compactByOfferForOffersExplorer(fullByOffer);
  assert.equal(Object.keys(compactedByOffer).length, 3);
  assert.equal(
    Object.hasOwn(compactedByOffer['off-fake']!, 'explanation'),
    false
  );
  assert.equal(
    Object.hasOwn(compactedByOffer['off-fake']!, 'badge_label'),
    false
  );
  assert.equal(Object.hasOwn(compactedByOffer['off-fake']!, 'points'), false);
  assert.equal(
    Object.hasOwn(compactedByOffer['off-fake']!, 'merchant_name'),
    false
  );
  assert.ok(
    JSON.stringify(compactedByOffer).length <
      JSON.stringify(fullByOffer).length * 0.7,
    'compactByOfferForOffersExplorer must shrink byOffer RSC payload'
  );
  for (const [locale, rawMessages] of Object.entries(LOCALE_MESSAGES)) {
    const pvDict = rawMessages.priceVerdict as Record<string, string>;
    const tVerdict = (
      key: string,
      values?: Record<string, string | number>
    ) => {
      let tpl = pvDict[key] ?? key;
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          tpl = tpl.replaceAll(`{${k}}`, String(v));
        }
      }
      return tpl;
    };
    for (const id of Object.keys(fullByOffer)) {
      assert.deepEqual(
        discountVerdictCopy(tVerdict, compactedByOffer[id]!, locale),
        discountVerdictCopy(tVerdict, fullByOffer[id]!, locale),
        `${locale}: discountVerdictCopy must stay identical after compaction for ${id}`
      );
    }
  }
  const pollutedByOffer = JSON.parse(
    '{"__proto__":{"verdict":"fake_discount"},"constructor":{"verdict":"fake_discount"},"ok":{"verdict":"normal_price"}}'
  ) as Record<string, OfferDiscountAnalysis>;
  const cleanedByOffer = compactByOfferForOffersExplorer(pollutedByOffer);
  assert.equal(Object.hasOwn(cleanedByOffer, '__proto__'), false);
  assert.equal(Object.hasOwn(cleanedByOffer, 'constructor'), false);
  assert.equal(cleanedByOffer.ok?.verdict, 'normal_price');
  assert.deepEqual(compactByOfferForOffersExplorer(null), {});
  const { proxy: revokedByOfferProxy, revoke: revokeByOffer } = Proxy.revocable(
    {},
    {}
  );
  revokeByOffer();
  assert.deepEqual(
    compactByOfferForOffersExplorer(
      revokedByOfferProxy as Record<string, OfferDiscountAnalysis>
    ),
    {}
  );
  const throwingByOffer: Record<string, unknown> = {
    good: { verdict: 'normal_price', price_current: 100 },
  };
  Object.defineProperty(throwingByOffer, 'bad', {
    enumerable: true,
    get() {
      throw new Error('hostile byOffer getter');
    },
  });
  assert.equal(
    compactByOfferForOffersExplorer(
      throwingByOffer as Record<string, OfferDiscountAnalysis>
    ).good?.verdict,
    'normal_price'
  );

  // 10. DOS/Rate#3844 & #4633: compactReviewsForClient drops signals, fake_probability,
  // client-derivable trust_assessment, and empty/null optional fields while preserving
  // exact client trust_assessment derivation parity (including Form v2 writer_* fields).
  const baseReview: ReviewItem = {
    id: 'rev-1',
    author_name: 'Nguyen Van A',
    rating_star: 4.5,
    rating_exact: 4.5,
    comment:
      'Man hinh sang, pin dung duoc 2 ngay lien tuc, camera chup dem on.',
    variation: '256GB Titan Tu Nhien',
    created_at: '2026-12-01T10:00:00Z',
    edited_at: null,
    seller_reply: 'Cam on ban da danh gia',
    seller_reply_at: '2026-12-02T10:00:00Z',
    origin: 'community',
    reviewer_type: 'user',
    upvotes: 12,
    downvotes: 1,
    report_count: 0,
    helpfulness_weight: 1.45,
    include_in_rating: true,
    criteria_ratings: { display: 5, battery: 4.5, camera: 4 },
    criteria_version: 8,
    verdict: 'authentic',
    fake_probability: 0.04,
    flag_category: 'authentic',
    reason: null,
    signals: {
      model_version: 'seeding-v4',
      token_entropy: 4.92,
      burst_window_count: 1,
      raw_features: Array.from({ length: 20 }, (_, i) => `feature_${i}`),
    },
    images: ['https://cf.shopee.vn/file/abc123'],
    value_tier: 'excellent',
    writer_verdict: 'Dang tien trong tam gia flagship 2026.',
    writer_pros: ['Pin trau', 'Man hinh dep'],
    writer_cons: ['Sac khong nhanh nhat'],
    writer_criterion_points: {
      battery: { pros: ['2 ngay dung lien tuc'], cons: [] },
    },
  };
  baseReview.trust_assessment = evaluateReviewTrustAssessment(baseReview, {
    verdict: baseReview.writer_verdict,
    points: [
      ...(baseReview.writer_pros ?? []),
      ...(baseReview.writer_cons ?? []),
      ...(baseReview.writer_criterion_points?.battery?.pros ?? []),
    ],
  });
  const compactedReviews = compactReviewsForClient([baseReview]);
  assert.equal(compactedReviews.length, 1);
  const compactRev = compactedReviews[0]!;
  assert.equal(Object.hasOwn(compactRev, 'signals'), false);
  assert.equal(Object.hasOwn(compactRev, 'fake_probability'), false);
  assert.equal(Object.hasOwn(compactRev, 'trust_assessment'), false);
  assert.equal(Object.hasOwn(compactRev, 'edited_at'), false);
  assert.equal(Object.hasOwn(compactRev, 'reason'), false);
  assert.deepEqual(
    evaluateReviewTrustAssessment(compactRev),
    baseReview.trust_assessment,
    'client-derived trust_assessment must match server-computed trust_assessment'
  );
  assert.equal(compactRev.author_name, baseReview.author_name);
  assert.equal(compactRev.criteria_version, 8);
  assert.deepEqual(compactRev.writer_pros, baseReview.writer_pros);
  assert.deepEqual(
    compactRev.writer_criterion_points,
    baseReview.writer_criterion_points
  );
  assert.ok(
    JSON.stringify(compactedReviews).length <
      JSON.stringify([baseReview]).length,
    'compactReviewsForClient must shrink review RSC payload'
  );
  assert.deepEqual(compactReviewsForClient(null), []);
  const { proxy: revokedReviewsProxy, revoke: revokeReviews } = Proxy.revocable(
    [],
    {}
  );
  revokeReviews();
  assert.deepEqual(
    compactReviewsForClient(revokedReviewsProxy as unknown as ReviewItem[]),
    []
  );
  const sparseReviews = new Array<ReviewItem>(1e7);
  sparseReviews[500_000] = baseReview;
  assert.equal(compactReviewsForClient(sparseReviews).length, 1);
  const throwingReview: Record<string, unknown> = {
    ...baseReview,
    id: 'rev-throw',
  };
  Object.defineProperty(throwingReview, 'reason', {
    enumerable: true,
    get() {
      throw new Error('hostile review getter');
    },
  });
  const cleanedThrowingRev = compactReviewsForClient([
    throwingReview as unknown as ReviewItem,
  ]);
  assert.equal(cleanedThrowingRev.length, 1);
  assert.equal(cleanedThrowingRev[0]?.id, 'rev-throw');
  assert.equal(Object.hasOwn(cleanedThrowingRev[0]!, 'signals'), false);

  // 11. DOS/Rate#3844: compactSpecsForExport strips empty values while preserving export parity
  const sparseSpecs = {
    display: {
      size_inch: 6.9,
      panel_type: 'LTPO Super Retina XDR OLED',
      refresh_rate_hz: 120,
      peak_brightness_nits: null,
      empty_note: '   ',
    },
    hardware: {
      chipset: 'Apple A18 Pro',
      ram_gb: 8,
      expandable_storage: false,
      unused_tags: ['', '   ', null],
      features: ['USB-C 3.2', '', 'Action Button'],
    },
    camera: {
      rear_main: '',
      front: null,
      nested_empty: { a: null, b: '  ' },
    },
    connectivity: {
      has_5g: true,
      nfc: false,
      zero_neg: -0,
      bad_num: Number.NaN,
    },
  };
  const sparseKeySpecs = {
    screen_size: '6.9 inch',
    chipset: 'Apple A18 Pro',
    ram: '8 GB',
    battery: '',
    camera: null,
  };
  const compactedSpecs = compactSpecsForExport(sparseSpecs);
  const compactedKeySpecs = compactSpecsForExport(sparseKeySpecs);
  assert.equal(Object.hasOwn(compactedSpecs, 'camera'), false);
  assert.equal(
    Object.hasOwn(
      compactedSpecs.display as Record<string, unknown>,
      'empty_note'
    ),
    false
  );
  assert.equal(
    (compactedSpecs.hardware as Record<string, unknown>).expandable_storage,
    false
  );
  assert.deepEqual(
    (compactedSpecs.hardware as Record<string, unknown>).features,
    ['USB-C 3.2', 'Action Button']
  );
  assert.equal(
    Object.hasOwn(
      compactedSpecs.hardware as Record<string, unknown>,
      'unused_tags'
    ),
    false
  );
  assert.equal(
    (compactedSpecs.connectivity as Record<string, unknown>).nfc,
    false
  );
  assert.equal(
    Object.is(
      (compactedSpecs.connectivity as Record<string, unknown>).zero_neg,
      -0
    ),
    false
  );
  assert.equal(Object.hasOwn(compactedKeySpecs, 'battery'), false);
  assert.equal(Object.hasOwn(compactedKeySpecs, 'camera'), false);
  assert.deepEqual(
    buildProductSpecExportRows(
      compactedSpecs as unknown as Parameters<
        typeof buildProductSpecExportRows
      >[0],
      compactedKeySpecs as unknown as Parameters<
        typeof buildProductSpecExportRows
      >[1],
      'smartphones'
    ),
    buildProductSpecExportRows(
      sparseSpecs as unknown as Parameters<
        typeof buildProductSpecExportRows
      >[0],
      sparseKeySpecs as unknown as Parameters<
        typeof buildProductSpecExportRows
      >[1],
      'smartphones'
    ),
    'buildProductSpecExportRows must stay identical after compactSpecsForExport'
  );
  const cyclicSpec: Record<string, unknown> = { chipset: 'A18 Pro' };
  cyclicSpec.self = cyclicSpec;
  assert.deepEqual(compactSpecsForExport(cyclicSpec), { chipset: 'A18 Pro' });
  const pollutedSpec = JSON.parse(
    '{"__proto__":{"bad":1},"constructor":{"x":1},"display":{"panel_type":"OLED","empty":""}}'
  ) as Record<string, unknown>;
  const cleanedSpec = compactSpecsForExport(pollutedSpec);
  assert.equal(Object.hasOwn(cleanedSpec, '__proto__'), false);
  assert.equal(Object.hasOwn(cleanedSpec, 'constructor'), false);
  assert.deepEqual(cleanedSpec, { display: { panel_type: 'OLED' } });
  assert.deepEqual(compactSpecsForExport(null), {});
  const { proxy: revokedSpecProxy, revoke: revokeSpec } = Proxy.revocable(
    {},
    {}
  );
  revokeSpec();
  assert.deepEqual(
    compactSpecsForExport(revokedSpecProxy as Record<string, unknown>),
    {}
  );
  const throwingSpec: Record<string, unknown> = { chipset: 'A18 Pro' };
  Object.defineProperty(throwingSpec, 'broken', {
    enumerable: true,
    get() {
      throw new Error('hostile spec getter');
    },
  });
  assert.deepEqual(compactSpecsForExport(throwingSpec), {
    chipset: 'A18 Pro',
  });
  const sparseSpecArr = new Array<string>(1e7);
  sparseSpecArr[123_456] = 'USB-C';
  assert.deepEqual(compactSpecsForExport({ features: sparseSpecArr }), {
    features: ['USB-C'],
  });

  // 12. DOS/Rate#3844: smartphones/[slug]/page.tsx wires all compactions & drops react-icons/bs
  const pdvPageSource = readFileSync(
    join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
    'utf8'
  );
  assert.equal(
    /from\s+['"]react-icons\/bs['"]/.test(pdvPageSource),
    false,
    'smartphones/[slug]/page.tsx must not import react-icons/bs'
  );
  assert.ok(
    pdvPageSource.includes("from '@/components/home/HomeIcon'"),
    'smartphones/[slug]/page.tsx must use /img/home-icons.svg via HomeIcon'
  );
  for (const requiredCall of [
    'compactOffersForPriceHistory(',
    'compactOffersForOffersExplorer(',
    'compactPriceHistoryForClient(',
    'compactByOfferForOffersExplorer(',
    'compactReviewsForClient(',
    'compactSpecsForExport(',
    'useReviewFormV2:',
    '<HomeCategoryIcon',
    '<HomeIcon name="shieldCheck"',
    '<HomeSpriteIcon',
  ]) {
    assert.ok(
      pdvPageSource.includes(requiredCall),
      `smartphones/[slug]/page.tsx must wire ${requiredCall}`
    );
  }
  const asideMatch = pdvPageSource.match(
    /<aside[^>]*data-testid="pdv-sidebar"[^>]*>/
  );
  assert.ok(asideMatch, 'pdv-sidebar aside must remain present');
  assert.equal(
    /\bsticky\b/.test(asideMatch[0]!),
    false,
    'pdv-sidebar aside must stay non-sticky (#3837)'
  );

  // 13. DOS/Rate#3911: smartphones/[slug]/page.tsx eliminates eager Link imports in favor of IntentLink
  const pdvCodeOnly = pdvPageSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1');
  assert.equal(
    /import\s*\{[^}]*\bLink\b[^}]*\}\s*from\s*['"]@\/lib\/navigation['"]/.test(
      pdvCodeOnly
    ),
    false,
    'smartphones/[slug]/page.tsx must not import eager Link from @/lib/navigation'
  );
  assert.equal(
    /<Link[\s>]/.test(pdvCodeOnly),
    false,
    'smartphones/[slug]/page.tsx must use <IntentLink> instead of eager <Link>'
  );
  assert.ok(
    pdvCodeOnly.includes('<IntentLink'),
    'smartphones/[slug]/page.tsx must render <IntentLink>'
  );

  // 14. DOS/Rate#4044: compactOffersForOffersExplorer strips unused offer & merchant
  //     fields while preserving exact hasReviewRiskEvidence parity & ProductOffersExplorer SSR DOM
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    };
  }
  const { default: ProductOffersExplorer, computeOffersPriceSpreadAudit } =
    await import('@/components/leaderboard/ProductOffersExplorer');

  const rawExplorerOffers: MerchantOffer[] = [
    {
      id: 'exp-off-1',
      platform: 'shopee',
      title: 'Apple iPhone 16 Pro Max 256GB VN/A Chinh Hang',
      url: 'https://shopee.vn/product/1/9991',
      price_current: 28_990_000,
      price_original: 34_990_000,
      currency: 'VND',
      stock: 15,
      availability: 'in_stock',
      observed_at: freshObservedAt(2),
      rating_star: 4.9,
      rating_count: 1420,
      merchant: {
        id: 'm-exp-1',
        platform: 'shopee',
        name: 'Apple Flagship Store',
        is_official: true,
        rating_star: 4.9,
        follower_count: 2_500_000,
        location: 'TP. Ho Chi Minh',
        risk_score: 0,
        dosafe_risk_score: 0,
        review_risk_score: 2,
        bait_price_warning: false,
        review_risk_breakdown: {
          total_reviews: 420,
          fake_count: 4,
          suspicious_count: 8,
          seeding_clusters: [{ id: 'c1', size: 2 }],
        },
      },
    },
    {
      id: 'exp-off-2',
      platform: 'lazada',
      title: 'iPhone 16 Pro Max 256GB Gia Re',
      url: 'https://www.lazada.vn/products/iphone-16-pm-i8882.html',
      price_current: 27_490_000,
      price_original: 35_990_000,
      currency: 'VND',
      stock: 0,
      availability: 'out_of_stock',
      observed_at: freshObservedAt(22),
      rating_star: 4.2,
      rating_count: 12,
      merchant: {
        id: 'm-exp-2',
        platform: 'lazada',
        name: 'Unverified Mobile Shop',
        is_official: false,
        rating_star: 4.1,
        follower_count: 350,
        location: 'Ha Noi',
        risk_score: 12,
        dosafe_risk_score: null,
        review_risk_score: 12,
        bait_price_warning: true,
        review_risk_breakdown: {
          total_reviews: 0,
          fake_count: 0,
          suspicious_count: 0,
          notes: 'no reviews sampled yet',
        },
      },
    },
    {
      id: 'exp-off-3',
      platform: 'cellphones',
      title: 'iPhone 16 Pro Max 256GB Chinh hang VN/A',
      url: 'https://cellphones.com.vn/iphone-16-pro-max-256gb.html',
      price_current: 29_590_000,
      price_original: null,
      currency: 'VND',
      stock: 42,
      availability: 'in_stock',
      observed_at: freshObservedAt(0.5),
      rating_star: 4.8,
      rating_count: 85,
      merchant: {
        id: 'm-exp-3',
        platform: 'cellphones',
        name: 'CellphoneS',
        is_official: true,
        rating_star: 4.8,
        follower_count: 100_000,
        location: 'Viet Nam',
        risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: null,
        review_risk_breakdown: null,
      },
    },
    {
      id: 'exp-off-4',
      platform: 'bank',
      title: 'BIDV VND Savings (12 tháng)',
      url: 'https://bidv.com.vn/savings',
      price_current: 5.8,
      price_original: null,
      currency: 'PCT',
      stock: 0,
      availability: 'in_stock',
      observed_at: freshObservedAt(10),
      rating_star: 0,
      rating_count: 0,
      merchant: {
        id: 'm-exp-4',
        platform: 'bank',
        name: 'BIDV',
        is_official: true,
        rating_star: null,
        follower_count: 0,
        location: 'Viet Nam',
        risk_score: 18,
        dosafe_risk_score: null,
        review_risk_score: 18,
        review_risk_breakdown: {
          total_reviews: 'not-a-number',
        },
      },
    },
    {
      id: 'exp-off-5',
      platform: 'tiki',
      title: 'iPhone 16 Pro Max 256GB Tiki Trading',
      url: 'https://tiki.vn/iphone-16-pro-max-p5555.html',
      price_current: 29_990_000,
      price_original: 34_990_000,
      currency: 'VND',
      stock: 5,
      availability: 'in_stock',
      observed_at: freshObservedAt(3),
      rating_star: 4.9,
      rating_count: 230,
      merchant: {
        id: 'm-exp-5',
        platform: 'tiki',
        name: 'Tiki Trading',
        is_official: true,
        rating_star: 4.9,
        follower_count: 900_000,
        location: 'TP. Ho Chi Minh',
        risk_score: 4,
        dosafe_risk_score: 4,
        review_risk_score: 4,
        review_risk_breakdown: {
          total_reviews: '12',
          extra_blob: 'x'.repeat(200),
        },
      },
    },
  ];

  const compactExplorerOffers =
    compactOffersForOffersExplorer(rawExplorerOffers);
  assert.equal(compactExplorerOffers.length, rawExplorerOffers.length);

  for (let i = 0; i < rawExplorerOffers.length; i += 1) {
    const raw = rawExplorerOffers[i]!;
    const comp = compactExplorerOffers[i]!;
    // Stripped offer fields
    assert.equal(Object.hasOwn(comp, 'stock'), false);
    assert.equal(Object.hasOwn(comp, 'rating_star'), false);
    assert.equal(Object.hasOwn(comp, 'rating_count'), false);
    // Stripped merchant fields
    assert.ok(comp.merchant, `offer ${raw.id} must retain merchant`);
    assert.equal(Object.hasOwn(comp.merchant!, 'platform'), false);
    assert.equal(Object.hasOwn(comp.merchant!, 'rating_star'), false);
    assert.equal(Object.hasOwn(comp.merchant!, 'follower_count'), false);
    assert.equal(Object.hasOwn(comp.merchant!, 'location'), false);
    // Exact hasReviewRiskEvidence parity across all 5 breakdown shapes
    assert.equal(
      hasReviewRiskEvidence(comp.merchant!.review_risk_breakdown),
      hasReviewRiskEvidence(raw.merchant!.review_risk_breakdown),
      `offer ${raw.id}: hasReviewRiskEvidence parity must hold after compaction`
    );
  }
  // Evidence-positive rows omit review_risk_breakdown completely; evidence-negative rows use minimal sentinel
  assert.equal(
    Object.hasOwn(compactExplorerOffers[0]!.merchant!, 'review_risk_breakdown'),
    false
  );
  assert.deepEqual(compactExplorerOffers[1]!.merchant!.review_risk_breakdown, {
    total_reviews: 0,
  });
  assert.equal(
    Object.hasOwn(compactExplorerOffers[2]!.merchant!, 'review_risk_breakdown'),
    false
  );
  assert.deepEqual(compactExplorerOffers[3]!.merchant!.review_risk_breakdown, {
    total_reviews: 0,
  });
  assert.equal(
    Object.hasOwn(compactExplorerOffers[4]!.merchant!, 'review_risk_breakdown'),
    false
  );
  // Preserves falsy-but-meaningful risk_score: 0, merchant.bait_price_warning, currency: 'PCT'
  assert.equal(compactExplorerOffers[0]!.merchant.risk_score, 0);
  assert.equal(compactExplorerOffers[0]!.merchant.dosafe_risk_score, 0);
  assert.equal(compactExplorerOffers[1]!.merchant.bait_price_warning, true);
  assert.equal(compactExplorerOffers[3]!.currency, 'PCT');

  // DOS/Rate#7074: pricing_risk omitted when it has no reason_codes or ratio fields
  // (resolveMerchantPricingRisk reconstructs bare score), kept when details exist.
  const pricingRiskOffers = compactOffersForOffersExplorer([
    {
      id: 'pr-bare',
      platform: 'shopee',
      title: 'Bare Pricing Risk',
      url: 'https://shopee.vn/pr-bare',
      price_current: 1_000_000,
      price_original: null,
      currency: 'VND',
      availability: 'in_stock',
      observed_at: freshObservedAt(2),
      merchant: {
        id: 'm-pr-bare',
        name: 'Bare Shop',
        is_official: false,
        pricing_risk_score: 25,
        pricing_risk: {
          score: 25,
          reason_codes: [],
          fake_sale_ratio_pct: null,
          bait_price_ratio_pct: null,
          seo_bait_oos_ratio_pct: null,
        },
      },
    } as unknown as MerchantOffer,
    {
      id: 'pr-detail',
      platform: 'shopee',
      title: 'Detailed Pricing Risk',
      url: 'https://shopee.vn/pr-detail',
      price_current: 1_000_000,
      price_original: null,
      currency: 'VND',
      availability: 'in_stock',
      observed_at: freshObservedAt(2),
      merchant: {
        id: 'm-pr-detail',
        name: 'Detail Shop',
        is_official: false,
        pricing_risk_score: 48,
        pricing_risk: {
          score: 48,
          reason_codes: ['ELEVATED_FAKE_SALE_RATIO'],
          fake_sale_ratio_pct: 53.3,
          bait_price_ratio_pct: null,
          seo_bait_oos_ratio_pct: null,
        },
      },
    } as unknown as MerchantOffer,
  ]);
  assert.equal(pricingRiskOffers[0]!.merchant.pricing_risk_score, 25);
  assert.equal(
    Object.hasOwn(pricingRiskOffers[0]!.merchant, 'pricing_risk'),
    false
  );
  assert.equal(pricingRiskOffers[1]!.merchant.pricing_risk_score, 48);
  assert.deepEqual(pricingRiskOffers[1]!.merchant.pricing_risk?.reason_codes, [
    'ELEVATED_FAKE_SALE_RATIO',
  ]);

  const rawSpreadAudit = computeOffersPriceSpreadAudit(rawExplorerOffers);
  const compactSpreadAudit = computeOffersPriceSpreadAudit(
    compactExplorerOffers
  );
  assert.ok(rawSpreadAudit && compactSpreadAudit);
  assert.deepEqual(
    {
      cheapestId: compactSpreadAudit.cheapest.id,
      cheapestPrice: compactSpreadAudit.cheapest.price_current,
      priciestId: compactSpreadAudit.priciest.id,
      priciestPrice: compactSpreadAudit.priciest.price_current,
      platformCount: compactSpreadAudit.platformCount,
      spreadPct: compactSpreadAudit.spreadPct,
      spreadVnd: compactSpreadAudit.spreadVnd,
    },
    {
      cheapestId: rawSpreadAudit.cheapest.id,
      cheapestPrice: rawSpreadAudit.cheapest.price_current,
      priciestId: rawSpreadAudit.priciest.id,
      priciestPrice: rawSpreadAudit.priciest.price_current,
      platformCount: rawSpreadAudit.platformCount,
      spreadPct: rawSpreadAudit.spreadPct,
      spreadVnd: rawSpreadAudit.spreadVnd,
    },
    'computeOffersPriceSpreadAudit must match exactly after compaction'
  );

  // Measurable Flight byte reduction
  const rawExplorerBytes = Buffer.byteLength(JSON.stringify(rawExplorerOffers));
  const compactExplorerBytes = Buffer.byteLength(
    JSON.stringify(compactExplorerOffers)
  );
  assert.ok(
    compactExplorerBytes < rawExplorerBytes * 0.78,
    `compactOffersForOffersExplorer must shrink payload by >22% (raw=${rawExplorerBytes}, compact=${compactExplorerBytes})`
  );

  // Exact SSR HTML parity for ProductOffersExplorer across vi/en/cs (zero /10)
  for (const [locale, rawMessages] of Object.entries(LOCALE_MESSAGES)) {
    const providerProps = {
      locale,
      messages: pickClientMessages(
        rawMessages as unknown as Record<string, unknown>,
        'productDetail'
      ),
      timeZone: 'Asia/Ho_Chi_Minh',
    } as unknown as React.ComponentProps<typeof NextIntlClientProvider>;

    const rawOffersHtml = renderWithZeroConsoleErrors(
      React.createElement(
        NextIntlClientProvider,
        providerProps,
        React.createElement(ProductOffersExplorer, {
          productName: 'Apple iPhone 16 Pro Max 256GB',
          productSlug: 'iphone-16-pro-max-256gb',
          offers: rawExplorerOffers,
          byOffer: {},
        })
      )
    );
    const compactOffersHtml = renderWithZeroConsoleErrors(
      React.createElement(
        NextIntlClientProvider,
        providerProps,
        React.createElement(ProductOffersExplorer, {
          productName: 'Apple iPhone 16 Pro Max 256GB',
          productSlug: 'iphone-16-pro-max-256gb',
          offers: compactExplorerOffers,
          byOffer: {},
        })
      )
    );
    assert.equal(
      compactOffersHtml,
      rawOffersHtml,
      `${locale}: ProductOffersExplorer SSR HTML must be byte-for-byte identical after compactOffersForOffersExplorer`
    );
    assert.doesNotMatch(compactOffersHtml, /\/10(?![0-9])/);
  }

  // Hostile inputs: null, revoked Proxy, sparse 1e7 array, throwing getters, prototype keys, -0, null merchant
  assert.deepEqual(compactOffersForOffersExplorer(null), []);
  const { proxy: revokedExpProxy, revoke: revokeExp } = Proxy.revocable([], {});
  revokeExp();
  assert.deepEqual(
    compactOffersForOffersExplorer(
      revokedExpProxy as unknown as MerchantOffer[]
    ),
    []
  );
  const sparseExpOffers = new Array<MerchantOffer>(1e7);
  sparseExpOffers[888_888] = {
    id: 'sparse-exp',
    platform: 'shopee',
    title: 'Sparse Phone',
    url: 'https://shopee.vn/sparse',
    price_current: -0,
    price_original: null,
    currency: 'VND',
    stock: 99,
    availability: 'in_stock',
    observed_at: freshObservedAt(2),
    rating_star: 5,
    rating_count: 10,
    merchant: null as unknown as MerchantOffer['merchant'],
  };
  const compactedSparseExp = compactOffersForOffersExplorer(sparseExpOffers);
  assert.equal(compactedSparseExp.length, 1);
  assert.equal(compactedSparseExp[0]!.id, 'sparse-exp');
  assert.equal(Object.is(compactedSparseExp[0]!.price_current, -0), false);
  assert.equal(compactedSparseExp[0]!.merchant.id, '');
  assert.equal(compactedSparseExp[0]!.merchant.is_official, false);

  const throwingMerchant: Record<string, unknown> = JSON.parse(
    '{"id":"m-t","name":"Safe Shop","__proto__":{"polluted":1},"constructor":{"x":1},"review_risk_breakdown":{"total_reviews":0}}'
  );
  Object.defineProperty(throwingMerchant, 'bait_price_warning', {
    enumerable: true,
    get() {
      throw new Error('hostile bait_price_warning getter');
    },
  });
  const throwingExpOffer: Record<string, unknown> = {
    id: 'throw-exp',
    platform: 'shopee',
    title: 'Throw Offer',
    url: 'https://shopee.vn/throw',
    price_current: 1_000_000,
    price_original: null,
    currency: 'VND',
    availability: 'in_stock',
    observed_at: freshObservedAt(2),
    merchant: throwingMerchant,
  };
  const cleanedThrowExp = compactOffersForOffersExplorer([
    throwingExpOffer as unknown as MerchantOffer,
  ]);
  assert.equal(cleanedThrowExp.length, 1);
  assert.equal(cleanedThrowExp[0]!.id, 'throw-exp');
  assert.equal(
    Object.hasOwn(cleanedThrowExp[0]!.merchant!, '__proto__'),
    false
  );
  assert.equal(
    Object.hasOwn(cleanedThrowExp[0]!.merchant!, 'constructor'),
    false
  );
  assert.deepEqual(cleanedThrowExp[0]!.merchant!.review_risk_breakdown, {
    total_reviews: 0,
  });

  // 15. DOS/Rate#4044: compactPriceHistoryForClient strips unused byOffer & point fields
  //     while preserving Omnibus audit, discountVerdictCopy, & PriceHistorySection SSR DOM parity
  const rawPriceHistory: MasterProductPriceHistorySummary = {
    points: [
      {
        id: 1001,
        product_id: 'exp-off-1',
        merchant_name: 'Apple Flagship Store',
        platform: 'shopee',
        price: 31_990_000,
        price_original: 34_990_000,
        currency: 'VND',
        recorded_at: '2026-11-15T06:00:00Z',
        is_official: true,
        source: 'crawl_v3_shopee',
      },
      {
        id: 1002,
        product_id: 'exp-off-1',
        merchant_name: 'Apple Flagship Store',
        platform: 'shopee',
        price: 28_990_000,
        price_original: null,
        currency: 'VND',
        recorded_at: '2026-12-10T06:00:00Z',
        is_official: true,
        source: null,
      },
      {
        id: 1003,
        product_id: 'exp-off-3',
        merchant_name: 'CellphoneS',
        platform: 'cellphones',
        price: 29_590_000,
        price_original: 34_990_000,
        currency: 'VND',
        recorded_at: '2026-12-08T06:00:00Z',
        is_official: true,
        source: 'crawl_v3_cps',
      },
    ],
    byOffer: {
      'exp-off-1': {
        product_id: 'exp-off-1',
        merchant_name: 'Apple Flagship Store',
        platform: 'shopee',
        title: 'Apple iPhone 16 Pro Max 256GB VN/A Chinh Hang',
        price_current: 28_990_000,
        price_original: 34_990_000,
        claimed_discount_pct: 17,
        historical_min_price: 28_990_000,
        historical_median_price: 31_990_000,
        historical_max_price: 33_990_000,
        observation_count: 42,
        sample_count: 42,
        window_days: 90,
        real_discount_vs_median_pct: 9,
        verdict: 'genuine_deal',
        badge_label: 'Giam that',
        explanation:
          'Gia hien tai thap hon 9% so voi muc gia trung vi 31.990.000 d trong 90 ngay qua.',
        availability: 'in_stock',
        currency: 'VND',
      } as OfferDiscountAnalysis & Record<string, unknown>,
      'exp-off-2': {
        product_id: 'exp-off-2',
        merchant_name: 'Unverified Mobile Shop',
        platform: 'lazada',
        title: 'iPhone 16 Pro Max 256GB Gia Re',
        price_current: 29_990_000,
        price_original: 41_990_000,
        claimed_discount_pct: 29,
        historical_min_price: 28_990_000,
        historical_median_price: 30_490_000,
        historical_max_price: 32_990_000,
        observation_count: 18,
        sample_count: 18,
        window_days: 90,
        real_discount_vs_median_pct: 2,
        verdict: 'fake_discount',
        badge_label: 'Giam gia ao',
        explanation:
          'Gia niem yet 41.990.000 d cao bat thuong so voi gia lich su toi da 32.990.000 d.',
        availability: 'in_stock',
        currency: 'VND',
      } as OfferDiscountAnalysis & Record<string, unknown>,
    },
    lowestEverPrice: 28_990_000,
    lowestEverDate: '2026-12-10T06:00:00Z',
    lowestEverMerchant: 'Apple Flagship Store',
    highestEverPrice: 33_990_000,
    currentMinPrice: 28_990_000,
    fakeDiscountCount: 1,
    genuineDealCount: 1,
  };
  (
    rawPriceHistory.byOffer['exp-off-1'] as unknown as Record<string, unknown>
  ).points = [{ price: 31_990_000, recorded_at: '2026-11-15T06:00:00Z' }];

  const compactHistory = compactPriceHistoryForClient(rawPriceHistory);
  assert.equal(compactHistory.points.length, 3);
  assert.equal(Object.hasOwn(compactHistory.points[0]!, 'id'), false);
  assert.equal(Object.hasOwn(compactHistory.points[0]!, 'is_official'), false);
  assert.equal(
    Object.hasOwn(compactHistory.points[0]!, 'source'),
    false,
    'non-live_listing point source is unused on the client (DOS/Rate#7074)'
  );
  assert.equal(
    Object.hasOwn(compactHistory.points[0]!, 'currency'),
    false,
    'default VND point currency is omitted (DOS/Rate#7074)'
  );
  assert.equal(Object.hasOwn(compactHistory.points[1]!, 'source'), false);
  assert.equal(
    Object.hasOwn(compactHistory.points[1]!, 'price_original'),
    false
  );

  for (const id of Object.keys(rawPriceHistory.byOffer)) {
    const entry = compactHistory.byOffer[id] as unknown as Record<
      string,
      unknown
    >;
    assert.ok(entry, `compactHistory.byOffer.${id} must exist`);
    for (const strippedKey of [
      'explanation',
      'title',
      'badge_label',
      'sample_count',
      'window_days',
      'points',
    ]) {
      assert.equal(
        Object.hasOwn(entry, strippedKey),
        false,
        `compactHistory.byOffer.${id} must strip ${strippedKey}`
      );
    }
  }

  // Pure helper & Omnibus audit parity
  assert.deepEqual(
    deduplicateMerchantOfferAnalyses(Object.values(compactHistory.byOffer)),
    deduplicateMerchantOfferAnalyses(
      Object.values(rawPriceHistory.byOffer)
    ).map((orig) => compactHistory.byOffer[orig.product_id]!)
  );
  assert.equal(
    hasNotableMerchantAuditVerdict(Object.values(compactHistory.byOffer)),
    hasNotableMerchantAuditVerdict(Object.values(rawPriceHistory.byOffer))
  );
  const compactOmnibus = evaluateOmnibusPriceAudit({
    currentPriceVnd: compactHistory.currentMinPrice,
    claimedOriginalPriceVnd: 34_990_000,
    points: compactHistory.points,
    referenceOffers: compactOffersForPriceHistory(rawExplorerOffers),
    mode: 'market',
  });
  const rawOmnibus = evaluateOmnibusPriceAudit({
    currentPriceVnd: rawPriceHistory.currentMinPrice,
    claimedOriginalPriceVnd: 34_990_000,
    points: rawPriceHistory.points,
    referenceOffers: compactOffersForPriceHistory(rawExplorerOffers),
    mode: 'market',
  });
  assert.equal(compactOmnibus.currentPriceVnd, 28_990_000);
  assert.ok(
    compactOmnibus.validObservationCount > 0,
    'Omnibus parity check must exercise non-empty observations'
  );
  assert.deepEqual(
    compactOmnibus,
    rawOmnibus,
    'evaluateOmnibusPriceAudit must stay identical after compactPriceHistoryForClient'
  );

  // Measurable Flight byte reduction
  const rawHistoryBytes = Buffer.byteLength(JSON.stringify(rawPriceHistory));
  const compactHistoryBytes = Buffer.byteLength(JSON.stringify(compactHistory));
  assert.ok(
    compactHistoryBytes < rawHistoryBytes * 0.82,
    `compactPriceHistoryForClient must shrink payload by >18% (raw=${rawHistoryBytes}, compact=${compactHistoryBytes})`
  );

  // Exact SSR HTML parity for PriceHistorySection across vi/en/cs (zero /10)
  for (const [locale, rawMessages] of Object.entries(LOCALE_MESSAGES)) {
    const providerProps = {
      locale,
      messages: pickClientMessages(
        rawMessages as unknown as Record<string, unknown>,
        'productDetail'
      ),
      timeZone: 'Asia/Ho_Chi_Minh',
    } as unknown as React.ComponentProps<typeof NextIntlClientProvider>;

    const rawHistoryHtml = renderWithZeroConsoleErrors(
      React.createElement(
        NextIntlClientProvider,
        providerProps,
        React.createElement(PriceHistorySection, {
          productName: 'Apple iPhone 16 Pro Max 256GB',
          categorySlug: 'smartphones',
          currency: 'VND',
          history: rawPriceHistory,
          offers: compactOffersForPriceHistory(rawExplorerOffers),
        })
      )
    );
    const compactHistoryHtml = renderWithZeroConsoleErrors(
      React.createElement(
        NextIntlClientProvider,
        providerProps,
        React.createElement(PriceHistorySection, {
          productName: 'Apple iPhone 16 Pro Max 256GB',
          categorySlug: 'smartphones',
          currency: 'VND',
          history: compactHistory,
          offers: compactOffersForPriceHistory(rawExplorerOffers),
        })
      )
    );
    assert.equal(
      compactHistoryHtml,
      rawHistoryHtml,
      `${locale}: PriceHistorySection SSR HTML must be byte-for-byte identical after compactPriceHistoryForClient`
    );
    assert.doesNotMatch(compactHistoryHtml, /\/10(?![0-9])/);
  }

  // Hostile inputs: null, revoked Proxy, sparse points, prototype keys in byOffer, throwing getters, -0
  const emptyHistoryExpected: MasterProductPriceHistorySummary = {
    points: [],
    byOffer: {},
    lowestEverPrice: null,
    lowestEverDate: null,
    lowestEverMerchant: null,
    highestEverPrice: null,
    currentMinPrice: null,
    fakeDiscountCount: 0,
    genuineDealCount: 0,
  };
  assert.deepEqual(compactPriceHistoryForClient(null), emptyHistoryExpected);
  const { proxy: revokedHistProxy, revoke: revokeHist } = Proxy.revocable(
    {},
    {}
  );
  revokeHist();
  assert.deepEqual(
    compactPriceHistoryForClient(
      revokedHistProxy as unknown as MasterProductPriceHistorySummary
    ),
    emptyHistoryExpected
  );
  const sparseHistPoints = new Array(1e7);
  sparseHistPoints[777_777] = {
    id: 999,
    product_id: 'sp-pt',
    merchant_name: 'Sparse Shop',
    platform: 'shopee',
    is_official: false,
    price: -0,
    price_original: null,
    recorded_at: '2026-12-10T00:00:00Z',
    source: 'live_listing',
  };
  const pollutedHist = {
    points: sparseHistPoints,
    byOffer: JSON.parse(
      '{"__proto__":{"verdict":"fake_discount"},"constructor":{"verdict":"fake_discount"},"ok":{"product_id":"ok","merchant_name":"OK Shop","platform":"shopee","price_current":1000,"price_original":null,"claimed_discount_pct":0,"historical_min_price":900,"historical_median_price":1000,"historical_max_price":1100,"observation_count":5,"real_discount_vs_median_pct":0,"verdict":"normal_price","explanation":"drop me"}}'
    ),
    lowestEverPrice: -0,
    lowestEverDate: null,
    lowestEverMerchant: null,
    highestEverPrice: 1100,
    currentMinPrice: 1000,
    fakeDiscountCount: 0,
    genuineDealCount: 0,
  };
  Object.defineProperty(pollutedHist.byOffer, 'boom', {
    enumerable: true,
    get() {
      throw new Error('hostile history byOffer getter');
    },
  });
  const cleanedHist = compactPriceHistoryForClient(
    pollutedHist as unknown as MasterProductPriceHistorySummary
  );
  assert.equal(cleanedHist.points.length, 1);
  assert.equal(Object.is(cleanedHist.points[0]!.price, -0), false);
  assert.equal(cleanedHist.points[0]!.source, 'live_listing');
  const pctHistory = compactPriceHistoryForClient({
    ...emptyHistoryExpected,
    points: [
      {
        id: 1,
        product_id: 'pct-off',
        merchant_name: 'Bank',
        platform: 'shopee',
        price: 6.5,
        price_original: null,
        currency: 'PCT',
        recorded_at: '2026-12-10T00:00:00Z',
        is_official: true,
        source: 'crawl_v3',
      },
    ],
  });
  assert.equal(pctHistory.points[0]!.currency, 'PCT');
  assert.equal(Object.hasOwn(pctHistory.points[0]!, 'source'), false);
  assert.equal(Object.is(cleanedHist.lowestEverPrice, -0), false);
  assert.equal(Object.hasOwn(cleanedHist.byOffer, '__proto__'), false);
  assert.equal(Object.hasOwn(cleanedHist.byOffer, 'constructor'), false);
  assert.equal(cleanedHist.byOffer.ok?.verdict, 'normal_price');
  assert.equal(
    Object.hasOwn(
      cleanedHist.byOffer.ok as unknown as Record<string, unknown>,
      'explanation'
    ),
    false
  );

  // Numeric string coercion consistency & non-decimal radix rejection
  const numericStringOffers = compactOffersForOffersExplorer([
    {
      id: 'str-num-offer',
      platform: 'shopee',
      title: 'Numeric String Offer',
      url: 'https://shopee.vn/str-num',
      price_current: '28990000' as unknown as number,
      price_original: '0x100' as unknown as number,
      currency: 'VND',
      stock: 1,
      availability: 'in_stock',
      observed_at: freshObservedAt(2),
      rating_star: 5,
      rating_count: 1,
      merchant: {
        id: 'm-str',
        platform: 'shopee',
        name: 'Str Shop',
        is_official: false,
        rating_star: null,
        follower_count: 0,
        location: null,
        risk_score: '12' as unknown as number,
        dosafe_risk_score: '0b101' as unknown as number,
        review_risk_score: '0o77' as unknown as number,
        review_risk_breakdown: null,
      },
    },
  ]);
  assert.equal(numericStringOffers[0]!.price_current, 28_990_000);
  assert.equal(Object.hasOwn(numericStringOffers[0]!, 'price_original'), false);
  assert.equal(numericStringOffers[0]!.merchant.risk_score, 12);
  assert.equal(
    Object.hasOwn(numericStringOffers[0]!.merchant, 'dosafe_risk_score'),
    false
  );
  assert.equal(
    Object.hasOwn(numericStringOffers[0]!.merchant, 'review_risk_score'),
    false
  );

  console.log('Product Detail CWV payload tests passed');
}

void run().catch((err) => {
  console.error(err);
  process.exit(1);
});
