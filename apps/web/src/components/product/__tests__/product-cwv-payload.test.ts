import assert from 'node:assert/strict';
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
import csMessages from '../../../../locales/cs.json';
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
import { selectProductPoints } from '@/lib/product-points-display';
import {
  LazyProductShareAuditButton,
  LazyProductSpecsExportToolbar,
} from '../LazyProductExportActions';
import {
  compactProductPointsForClient,
  compactRadarSignalForClient,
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

const LOCALE_MESSAGES = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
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

function run() {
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
      file: 'components/leaderboard/ProductSpecsExportToolbar.tsx',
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
  for (const loc of ['vi', 'en', 'cs'] as const) {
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
    assert.match(specsHtml, /data-testid="copy-specs-md-btn"/);
    assert.match(specsHtml, /data-testid="download-specs-csv-btn"/);
    assert.match(specsHtml, /data-testid="download-specs-json-btn"/);
    assert.match(specsHtml, /class="rate-export-menu"/);
    assert.doesNotMatch(specsHtml, /\/10/);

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
    assert.match(shareHtml, /data-testid="product-export-csv-btn"/);
    assert.match(shareHtml, /data-testid="product-export-json-btn"/);
    assert.match(shareHtml, /class="rate-export-menu"/);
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

  console.log('Product Detail CWV payload tests passed');
}

run();
