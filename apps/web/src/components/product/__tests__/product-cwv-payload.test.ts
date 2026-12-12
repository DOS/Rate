import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '@/lib/client-messages';
import {
  isMultiPlatformFloor,
  radarCsvCells,
  radarExportFields,
  radarLabel,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { selectProductPoints } from '@/lib/product-points-display';
import DeferredProductValueCalculator from '../DeferredValueCalculator';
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

  // Prototype-pollution & null safety
  assert.deepEqual(
    pruneProductDetailClientMessages(
      null as unknown as Record<string, unknown>
    ),
    {}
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

  // 3. compactProductPointsForClient strips master_id & first_seen cleanly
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

  // 4. DeferredProductValueCalculator SSR renders clean skeleton placeholder
  const skeletonHtml = renderToStaticMarkup(
    React.createElement(DeferredProductValueCalculator, {
      placeholderEyebrow: 'Value Efficiency',
      placeholderHeading: '2-Year Cost Calculator for iPhone 16 Pro Max',
      productName: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      minPriceVnd: 29_990_000,
      maxPriceVnd: 34_990_000,
      userScore5: 4.8,
      expertScore10: 9.2,
      valueCriterionScore5: 4.5,
    })
  );
  assert.match(skeletonHtml, /data-testid="deferred-value-calculator"/);
  assert.match(
    skeletonHtml,
    /<h3[^>]*>2-Year Cost Calculator for iPhone 16 Pro Max<\/h3>/
  );
  assert.doesNotMatch(skeletonHtml, /\/10/);
  assert.doesNotMatch(skeletonHtml, /[\u2013\u2014]/);

  console.log('Product Detail CWV payload tests passed');
}

run();
