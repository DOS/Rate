import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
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
import { pruneProductDetailClientMessages } from '../ProductDetailClientMessages';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALE_MESSAGES = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
} as const;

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

  console.log('Product Detail CWV payload tests passed');
}

run();
