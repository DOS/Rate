import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLIENT_MESSAGE_SCOPES,
  DEALS_SERVER_ONLY_KEYS,
  DEVELOPERS_CLIENT_KEYS,
  HERO_PRICE_VERDICT_KEYS,
  LEADERBOARD_SERVER_ONLY_KEYS,
  MERCHANTS_DIRECTORY_CLIENT_KEYS,
  REVIEWERS_SERVER_ONLY_KEYS,
  pickClientMessages,
  pickClientMessagesDelta,
} from '../client-messages';
import {
  buildRadarIndex,
  getRadarSignal,
  radarExportFields,
} from '../deal-radar';
import {
  formatStorageLabel,
  getCategoryFilterSchema,
  localizeCategoryFilterSchema,
} from '../category-filters';
import {
  rankMasterProductsForLeaderboard,
  scoreMasterProductForLeaderboard,
} from '../leaderboard-engine';
import type { MasterProduct } from '../rate-api';

const srcDir = fileURLToPath(new URL('../../', import.meta.url));
const en = JSON.parse(
  readFileSync(new URL('../../../locales/en.json', import.meta.url), 'utf8')
) as Record<string, Record<string, unknown>>;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory())
      return name === '__tests__' ? [] : walk(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

function main() {
  console.warn('🧪 Client messages suite');

  // Shared picks: nested keys and prefixed subsets, nothing else.
  const shared = pickClientMessages(en);
  assert.deepEqual(Object.keys(shared).sort(), [
    'compare',
    'deals',
    'errors',
    'rate',
    'starRating',
    'watchlist',
  ]);
  assert.deepEqual(Object.keys(shared.rate as object).sort(), [
    'assistant',
    'nav',
  ]);
  assert.ok(
    Object.keys(shared.compare as object).every(
      (k) => k.startsWith('tray') || k.startsWith('quickToggle')
    )
  );
  assert.ok(Object.keys(shared.compare as object).length > 0);

  // A scope adds whole namespaces (and PriceWatchButton keys) on top of the shared subsets,
  // while keeping /watchlist combo optimizer copy and server-only meta/og/jumpNav/competitors
  // strings off /smartphones/[slug] HTML (#1883, #2157).
  const detail = pickClientMessages(en, 'productDetail');
  const detailPd = detail.productDetail as Record<string, unknown>;
  assert.equal(
    detailPd.priceHistoryGenuineDealBadge,
    en.productDetail?.priceHistoryGenuineDealBadge
  );
  assert.equal(
    detailPd.offersCombinedRiskLabel,
    en.productDetail?.offersCombinedRiskLabel
  );
  assert.equal(
    detailPd.relatedTrackRecordHeading,
    en.productDetail?.relatedTrackRecordHeading
  );
  assert.equal(
    Object.keys(detailPd).some(
      (k) =>
        k.startsWith('meta') ||
        k.startsWith('og') ||
        k.startsWith('jumpNav') ||
        k.startsWith('competitors')
    ),
    false,
    'server-only meta/og/jumpNav/competitors keys must stay off client productDetail HTML'
  );
  assert.equal(detail.bankDetail, undefined);
  assert.ok(pickClientMessages(en, 'bankDetail').bankDetail);
  assert.ok(pickClientMessages(en, 'chainDetail').bankDetail);
  assert.equal(
    (detail.watchlist as Record<string, unknown>).btnWatch,
    en.watchlist?.btnWatch
  );
  assert.equal(
    (detail.watchlist as Record<string, unknown>).saveTargetBtn,
    en.watchlist?.saveTargetBtn
  );
  assert.equal(
    Object.keys(detail.watchlist as object).some((k) => k.startsWith('combo')),
    false
  );
  assert.deepEqual(pickClientMessages(en, 'watchlist').watchlist, en.watchlist);
  assert.ok(
    Object.keys(detail.compare as object).every(
      (k) => k.startsWith('tray') || k.startsWith('quickToggle')
    )
  );
  assert.equal(
    (detail.compare as Record<string, unknown>).trayComboCartBtn,
    en.compare?.trayComboCartBtn
  );
  assert.equal(
    (detail.compare as Record<string, unknown>).comboCartBtn,
    undefined
  );
  assert.equal(
    (pickClientMessages(en, 'compare').compare as Record<string, unknown>)
      .comboCartBtn,
    en.compare?.comboCartBtn
  );
  assert.equal(
    (pickClientMessages(en, 'watchlist').watchlist as Record<string, unknown>)
      .comboExportOgPngBtn,
    en.watchlist?.comboExportOgPngBtn
  );
  const pdvSrc = readFileSync(
    join(srcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
    'utf8'
  );
  assert.equal(pdvSrc.includes('WatchlistComboOptimizer'), false);
  assert.equal(/watchlist\.combo/.test(pdvSrc), false);
  assert.equal(detail.developers, undefined);
  assert.equal(pickClientMessages(en, 'home').homePage, undefined);

  // Every namespace a Client Component reads is in some scope, so no route
  // can lose its strings by accident (DOS/Rate#736).
  const covered = new Set(
    Object.values(CLIENT_MESSAGE_SCOPES)
      .flat()
      .map((pick) => pick.split('.')[0]!.replace(/\*$/, ''))
  );
  const missing = new Set<string>();
  for (const file of walk(srcDir)) {
    const src = readFileSync(file, 'utf8');
    if (!/^['"]use client['"]/m.test(src)) continue;
    for (const m of src.matchAll(
      /useTranslations(?:<[^>]*>)?\(\s*['"]([\w.]+)['"]/g
    )) {
      const ns = m[1]!.split('.')[0]!;
      if (!covered.has(ns)) missing.add(`${ns} (${file.slice(srcDir.length)})`);
    }
  }
  assert.deepEqual([...missing], [], 'client namespaces without a scope');

  // DOS/Rate#2838: a category page sends only its own filter copy, and every
  // category still localizes its schema from what it gets.
  const catalogAll = pickClientMessages(en, 'catalog');
  const allSchemas = (catalogAll.catalog as Record<string, unknown>)
    .schemas as Record<string, unknown>;
  assert.ok(Object.keys(allSchemas).length > 10, 'full schemas without a slug');
  for (const slug of Object.keys(allSchemas).filter(
    (k) => !k.startsWith('directory')
  )) {
    const picked = pickClientMessages(en, 'catalog', { categorySlug: slug });
    const schemas = (picked.catalog as Record<string, unknown>)
      .schemas as Record<string, unknown>;
    const own = getCategoryFilterSchema(slug).categorySlug;
    assert.deepEqual(
      Object.keys(schemas).filter((k) => !k.startsWith('directory')),
      [own],
      `${slug} sends only its own schema`
    );
    assert.ok(
      Object.keys(allSchemas)
        .filter((k) => k.startsWith('directory'))
        .every((k) => k in schemas),
      `${slug} keeps the directory names`
    );
    const read = (key: string): string => {
      let node: unknown = picked.catalog;
      for (const part of key.split('.')) {
        assert.ok(
          typeof node === 'object' && node !== null && part in node,
          `${slug}: missing catalog.${key}`
        );
        node = (node as Record<string, unknown>)[part];
      }
      return String(node);
    };
    localizeCategoryFilterSchema(getCategoryFilterSchema(slug), read);
  }
  const unknownCategory = pickClientMessages(en, 'catalog', {
    categorySlug: 'no-such-category',
  });
  assert.deepEqual(
    Object.keys(
      (unknownCategory.catalog as Record<string, unknown>).schemas as object
    ).filter((k) => !k.startsWith('directory')),
    ['smartphones']
  );

  // A merchant profile sends only the `merchants` keys its client button reads.
  const merchantKeys = Object.keys(
    pickClientMessages(en, 'merchantProfile').merchants as object
  );
  assert.ok(
    merchantKeys.every(
      (k) =>
        k.startsWith('md') ||
        k.startsWith('share') ||
        [
          'officialMallLabel',
          'standardShopLabel',
          'riskReviewLabel',
          'reviewRiskNoDataShort',
        ].includes(k)
    )
  );
  for (const key of [
    'mdHeading',
    'mdCategoryLine',
    'officialMallLabel',
    'standardShopLabel',
    'mdTrustLineNoData',
    'mdTrustLine',
    'mdDosafeLineNoData',
    'mdDosafeLine',
    'mdSeedingLine',
    'mdSeedingLineNoReviews',
    'riskReviewLabel',
    'reviewRiskNoDataShort',
    'mdRadarLine',
    'mdAuthenticLine',
    'mdAuthenticLineNoReviews',
    'mdProductsLine',
    'mdUrlLine',
    'shareBtnTitle',
    'shareCopiedMd',
    'shareCopyMd',
    'shareCopyUrlTitle',
    'shareCopiedUrl',
    'shareCopyUrl',
  ]) {
    assert.ok(merchantKeys.includes(key), `merchant profile needs ${key}`);
  }
  assert.equal(merchantKeys.includes('dirMetaDesc'), false);

  // Prototype-key & invalid input guards (#852)
  assert.deepEqual(
    pickClientMessages(null as unknown as Record<string, unknown>),
    {}
  );
  const protoFallback = pickClientMessages(en, 'constructor' as never);
  assert.deepEqual(Object.keys(protoFallback).sort(), [
    'compare',
    'deals',
    'errors',
    'rate',
    'starRating',
    'watchlist',
  ]);

  // deal-radar bounds: negative percentages clamp to 0 & control chars stripped from slugs (#852)
  const negExport = radarExportFields({
    verdict: 'none',
    savingsPct: -15,
    fakeMarkupPct: -30,
    spreadPct: -8,
    genuineDeal: null,
    fakeSaleTrap: null,
    priceSpread: null,
  });
  assert.equal(negExport.savingsPct, 0);
  assert.equal(negExport.fakeMarkupPct, 0);
  assert.equal(negExport.spreadPct, 0);

  const radarIdx = buildRadarIndex({
    generatedAt: '2026-06-01T00:00:00Z',
    categoryFilter: 'all',
    totalClustersAnalyzed: 1,
    totalOffersAnalyzed: 2,
    totalMerchantsAnalyzed: 2,
    genuineDeals: [
      {
        id: 'gd-ctrl',
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Giá tốt',
        productSlug: '  iphone-16\u0000-pro  ',
        productName: 'iPhone 16 Pro',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro',
        imageUrl: null,
        platform: 'shopee',
        merchantId: 'm-1',
        merchantName: 'Shop A',
        isOfficialMall: true,
        merchantRiskScore: 5,
        offerUrl: 'https://shopee.vn/a',
        priceCurrent: 24_000_000,
        priceOriginal: 28_000_000,
        marketMedianPrice: 26_000_000,
        marketMinPrice: 24_000_000,
        marketMaxPrice: 28_000_000,
        savingsVsMedianVnd: 2_000_000,
        savingsVsMedianPct: 7.7,
        marketOfferCount: 3,
        claimedDiscountPct: 14.3,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.0,
        explanationVi: 'Tốt',
      },
    ],
    fakeSaleTraps: [],
    priceSpreadLeaders: [],
  });
  assert.equal(getRadarSignal(radarIdx, 'iphone-16-pro').savingsPct, 7.7);

  // category-filters prototype-key & storage guards (#852)
  const protoSchema = getCategoryFilterSchema('constructor', [
    '  Sony\u0007  ',
  ]);
  assert.equal(protoSchema.categorySlug, 'smartphones');
  assert.ok(protoSchema.defaultBrands.includes('Sony'));
  const localizedProto = localizeCategoryFilterSchema(
    { ...protoSchema, categorySlug: '__proto__' },
    (k) => k
  );
  assert.equal(localizedProto.categoryTitle, 'schemas.smartphones.title');
  assert.equal(formatStorageLabel(Number.NaN), '0GB');
  assert.equal(formatStorageLabel(-128), '0GB');
  assert.equal(formatStorageLabel(1024), '1TB');

  // leaderboard-engine count ceiling & limit cap (#852)
  const scored = scoreMasterProductForLeaderboard({
    id: 'p1',
    slug: 'iphone\u0000-16',
    name: 'iPhone\u0007 16',
    brand: 'Apple',
    model: 'iPhone 16',
    user_rating_weighted: 4.8,
    total_reviews: 999_999_999,
    authentic_review_count: 888_888_888,
    merchant_count: 777_777_777,
    min_price: 20_000_000,
  } as unknown as MasterProduct);
  assert.equal(scored.slug, 'iphone-16');
  assert.equal(scored.name, 'iPhone 16');
  assert.equal(scored.authenticReviewCount, 10_000_000);
  assert.equal(scored.merchantCount, 10_000_000);
  const ranked = rankMasterProductsForLeaderboard(
    [
      {
        id: 'p1',
        slug: 'iphone-16',
        name: 'iPhone 16',
        brand: 'Apple',
        model: 'iPhone 16',
        user_rating_weighted: 4.8,
        min_price: 20_000_000,
      } as unknown as MasterProduct,
    ],
    { limit: 999_999, query: 'iphone\u0000' }
  );
  assert.equal(ranked.length, 1);

  // pickClientMessagesDelta subtracts CLIENT_MESSAGE_SCOPES.shared and omits
  // verified server-only keys for deals and leaderboard (DOS/Rate#4765).
  const vi = JSON.parse(
    readFileSync(new URL('../../../locales/vi.json', import.meta.url), 'utf8')
  ) as Record<string, Record<string, unknown>>;

  assert.deepEqual(pickClientMessagesDelta(en, 'shared'), {});
  assert.deepEqual(
    pickClientMessagesDelta(
      null as unknown as Record<string, unknown>,
      'deals'
    ),
    {}
  );
  assert.deepEqual(pickClientMessagesDelta(en, 'constructor' as never), {});

  for (const [localeName, catalog] of [
    ['en', en],
    ['vi', vi],
  ] as const) {
    for (const scope of ['deals', 'leaderboard'] as const) {
      const legacy = pickClientMessages(catalog, scope);
      const delta = pickClientMessagesDelta(catalog, scope);
      const legacyBytes = Buffer.byteLength(JSON.stringify(legacy), 'utf8');
      const deltaBytes = Buffer.byteLength(JSON.stringify(delta), 'utf8');
      assert.ok(
        legacyBytes - deltaBytes >= 6_000,
        `${localeName}/${scope}: pickClientMessagesDelta must save >= 6 KB (saved ${legacyBytes - deltaBytes} B)`
      );
      for (const sharedNs of [
        'rate',
        'errors',
        'compare',
        'watchlist',
        'starRating',
      ]) {
        assert.equal(
          Object.hasOwn(delta, sharedNs),
          false,
          `${localeName}/${scope}: delta must omit shared namespace ${sharedNs}`
        );
      }

      const scopeNs = delta[scope] as Record<string, unknown>;
      assert.ok(scopeNs && Object.keys(scopeNs).length > 0);
      const serverOnlyKeys =
        scope === 'deals'
          ? DEALS_SERVER_ONLY_KEYS
          : LEADERBOARD_SERVER_ONLY_KEYS;
      for (const key of serverOnlyKeys) {
        assert.equal(
          Object.hasOwn(scopeNs, key),
          false,
          `${localeName}/${scope}: delta must omit server-only key ${key}`
        );
      }
      if (scope === 'deals') {
        for (const key of Object.keys(scopeNs)) {
          assert.equal(
            key.startsWith('radarBadge'),
            false,
            `${localeName}/deals: delta must omit shared deals.${key}`
          );
        }
      }
    }
  }

  // Verify no 'use client' file (nor deals-export.ts) reads any server-only
  // deals, leaderboard, or reviewers key (DOS/Rate#4765, DOS/Rate#4804).
  for (const file of walk(srcDir)) {
    const src = readFileSync(file, 'utf8');
    const isClient = /^['"]use client['"]/m.test(src);
    const isDealsExport = file.endsWith('deals-export.ts');
    if (!isClient && !isDealsExport) continue;
    const usesDeals =
      isDealsExport ||
      /useTranslations(?:<[^>]*>)?\(\s*['"]deals['"]/.test(src);
    const usesLeaderboard =
      isClient &&
      /useTranslations(?:<[^>]*>)?\(\s*['"]leaderboard['"]/.test(src);
    const usesReviewers =
      isClient && /useTranslations(?:<[^>]*>)?\(\s*['"]reviewers['"]/.test(src);
    if (usesDeals) {
      for (const key of DEALS_SERVER_ONLY_KEYS) {
        assert.equal(
          new RegExp(`\\bt\\s*\\(\\s*['"]${key}['"]`).test(src),
          false,
          `Client file ${file.slice(srcDir.length)} must not read server-only deals.${key}`
        );
      }
    }
    if (usesLeaderboard) {
      for (const key of LEADERBOARD_SERVER_ONLY_KEYS) {
        assert.equal(
          new RegExp(`\\bt\\s*\\(\\s*['"]${key}['"]`).test(src),
          false,
          `Client file ${file.slice(srcDir.length)} must not read server-only leaderboard.${key}`
        );
      }
    }
    if (usesReviewers) {
      for (const key of REVIEWERS_SERVER_ONLY_KEYS) {
        assert.equal(
          new RegExp(`\\bt\\s*\\(\\s*['"]${key}['"]`).test(src),
          false,
          `Client file ${file.slice(srcDir.length)} must not read server-only reviewers.${key}`
        );
      }
    }
  }

  // DOS/Rate#4804: verify expanded leaderboard, deals, contact, and reviewers
  // delta pruning savings and 100% client key preservation across vi/en.
  for (const [localeName, catalog] of [
    ['en', en],
    ['vi', vi],
  ] as const) {
    // Leaderboard: >= 2.5 KB namespace savings (server-only hero + ProductLeaderboardBadges + dead keys)
    const lbLegacyNs = pickClientMessages(catalog, 'leaderboard')
      .leaderboard as Record<string, unknown>;
    const lbDeltaNs = pickClientMessagesDelta(catalog, 'leaderboard')
      .leaderboard as Record<string, unknown>;
    const lbSaved =
      Buffer.byteLength(JSON.stringify(lbLegacyNs), 'utf8') -
      Buffer.byteLength(JSON.stringify(lbDeltaNs), 'utf8');
    assert.ok(
      lbSaved >= (localeName === 'vi' ? 2_900 : 2_400),
      `${localeName}/leaderboard: expected >= ${localeName === 'vi' ? '2.9' : '2.4'} KB namespace savings, got ${lbSaved} B`
    );
    for (const keptKey of [
      'categoryTabsAria',
      'categoryLoading',
      'categoryLoadError',
      'categoryRetry',
      'hubViewFullBtn',
    ]) {
      assert.equal(
        Object.hasOwn(lbDeltaNs, keptKey),
        true,
        `${localeName}/leaderboard: delta must preserve active client key ${keptKey}`
      );
    }

    // Deals: >= 1.3 KB namespace savings beyond shared radarBadge*, while keeping deals-export & LiveCouponsSection keys
    const dealsLegacyNs = pickClientMessages(catalog, 'deals').deals as Record<
      string,
      unknown
    >;
    const dealsDeltaNs = pickClientMessagesDelta(catalog, 'deals')
      .deals as Record<string, unknown>;
    const dealsSaved =
      Buffer.byteLength(JSON.stringify(dealsLegacyNs), 'utf8') -
      Buffer.byteLength(JSON.stringify(dealsDeltaNs), 'utf8');
    assert.ok(
      dealsSaved >= 1_500,
      `${localeName}/deals: expected >= 1.5 KB namespace savings (shared radarBadge* + server-only/dead keys), got ${dealsSaved} B`
    );
    for (const exportKey of [
      'radarMdHeader',
      'radarMdMeta',
      'radarMdGenuineTitle',
      'radarMdGenuineTableHead',
      'radarMdFakeTitle',
      'radarMdFakeTableHead',
      'radarMdSpreadTitle',
      'radarMdSpreadTableHead',
      'dealsMdHeader',
      'dealsMdBudgetLine',
      'dealsMdUrlLine',
      'dealsMdTableHead',
      'noScore',
      'labNoScore',
      'samePrice',
      'couponsCopyBtn',
      'couponsCopyAria',
    ]) {
      assert.equal(
        Object.hasOwn(dealsDeltaNs, exportKey),
        true,
        `${localeName}/deals: delta must preserve deals-export / LiveCouponsSection key ${exportKey}`
      );
    }

    // Contact: prune 25 PDP-only priceVerdict.o* keys while keeping all 11 HERO_PRICE_VERDICT_KEYS
    const contactLegacy = pickClientMessages(catalog, 'contact');
    const contactDelta = pickClientMessagesDelta(catalog, 'contact');
    const contactPvLegacy = contactLegacy.priceVerdict as Record<
      string,
      unknown
    >;
    const contactPvDelta = contactDelta.priceVerdict as Record<string, unknown>;
    const contactPvSaved =
      Buffer.byteLength(JSON.stringify(contactPvLegacy), 'utf8') -
      Buffer.byteLength(JSON.stringify(contactPvDelta), 'utf8');
    assert.ok(
      contactPvSaved >= (localeName === 'vi' ? 1_100 : 900),
      `${localeName}/contact: expected >= ${localeName === 'vi' ? '1.1' : '0.9'} KB priceVerdict savings, got ${contactPvSaved} B`
    );
    assert.deepEqual(
      Object.keys(contactPvDelta).sort(),
      [...HERO_PRICE_VERDICT_KEYS].sort(),
      `${localeName}/contact: priceVerdict delta must equal HERO_PRICE_VERDICT_KEYS`
    );
    assert.ok(
      contactDelta.heroSearch &&
        Object.keys(contactDelta.heroSearch as object).length > 0,
      `${localeName}/contact: heroSearch must be preserved`
    );
    assert.ok(
      contactDelta.staticPages &&
        Object.hasOwn(
          contactDelta.staticPages as Record<string, unknown>,
          'quarantineOutcome'
        ),
      `${localeName}/contact: staticPages.quarantineOutcome must be preserved`
    );

    // Reviewers: prune 8 server-only meta* keys while keeping rank, identity, sourceKind, and all client keys
    const revLegacyNs = pickClientMessages(catalog, 'reviewers')
      .reviewers as Record<string, unknown>;
    const revDeltaNs = pickClientMessagesDelta(catalog, 'reviewers')
      .reviewers as Record<string, unknown>;
    const revSaved =
      Buffer.byteLength(JSON.stringify(revLegacyNs), 'utf8') -
      Buffer.byteLength(JSON.stringify(revDeltaNs), 'utf8');
    assert.ok(
      revSaved >= (localeName === 'vi' ? 750 : 650),
      `${localeName}/reviewers: expected >= ${localeName === 'vi' ? '750' : '650'} B savings, got ${revSaved} B`
    );
    for (const metaKey of REVIEWERS_SERVER_ONLY_KEYS) {
      assert.equal(
        Object.hasOwn(revDeltaNs, metaKey),
        false,
        `${localeName}/reviewers: server-only key ${metaKey} must be omitted`
      );
    }
    for (const dynKey of ['rank', 'identity', 'sourceKind']) {
      assert.equal(
        Object.hasOwn(revDeltaNs, dynKey),
        true,
        `${localeName}/reviewers: dynamic nested key ${dynKey} must be preserved`
      );
    }
  }

  // DOS/Rate#4785: developers and merchants deltas prune server-only keys
  // via explicit client allowlists while keeping 100% of client keys intact.
  for (const [localeName, catalog] of [
    ['en', en],
    ['vi', vi],
  ] as const) {
    const devLegacy = pickClientMessages(catalog, 'developers');
    const devDelta = pickClientMessagesDelta(catalog, 'developers');
    const devLegacyNsBytes = Buffer.byteLength(
      JSON.stringify(devLegacy.developers),
      'utf8'
    );
    const devDeltaNsBytes = Buffer.byteLength(
      JSON.stringify(devDelta.developers),
      'utf8'
    );
    const devSavedNsBytes = devLegacyNsBytes - devDeltaNsBytes;
    assert.ok(
      devSavedNsBytes >= (localeName === 'vi' ? 20_000 : 17_000),
      `${localeName}/developers: expected >= ${localeName === 'vi' ? '20' : '17'} KB namespace savings, got ${devSavedNsBytes} B`
    );
    const devDeltaNs = devDelta.developers as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(devDeltaNs).sort(),
      [...DEVELOPERS_CLIENT_KEYS].sort(),
      `${localeName}/developers: delta keys must match DEVELOPERS_CLIENT_KEYS`
    );
    for (const serverOnlyKey of [
      'seoTitle',
      'seoDesc',
      'ep1Summary',
      'mcpTools',
      'groupTitles',
      'endpointsTitle',
    ]) {
      assert.equal(
        Object.hasOwn(devDeltaNs, serverOnlyKey),
        false,
        `${localeName}/developers: server-only key ${serverOnlyKey} must be omitted`
      );
    }

    const merchLegacy = pickClientMessages(catalog, 'merchants');
    const merchDelta = pickClientMessagesDelta(catalog, 'merchants');
    const merchLegacyNsBytes = Buffer.byteLength(
      JSON.stringify(merchLegacy.merchants),
      'utf8'
    );
    const merchDeltaNsBytes = Buffer.byteLength(
      JSON.stringify(merchDelta.merchants),
      'utf8'
    );
    const merchSavedNsBytes = merchLegacyNsBytes - merchDeltaNsBytes;
    assert.ok(
      merchSavedNsBytes >= (localeName === 'vi' ? 12_000 : 10_500),
      `${localeName}/merchants: expected >= ${localeName === 'vi' ? '12' : '10.5'} KB namespace savings, got ${merchSavedNsBytes} B`
    );
    const merchDeltaNs = merchDelta.merchants as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(merchDeltaNs).sort(),
      [...MERCHANTS_DIRECTORY_CLIENT_KEYS].sort(),
      `${localeName}/merchants: delta keys must match MERCHANTS_DIRECTORY_CLIENT_KEYS`
    );
    for (const serverOnlyKey of [
      'dirMetaTitle',
      'dirMetaDesc',
      'verifiedBusinessBadge',
      'sidebarScoreboxTitle',
      'mdHeading',
      'shareCopyMd',
    ]) {
      assert.equal(
        Object.hasOwn(merchDeltaNs, serverOnlyKey),
        false,
        `${localeName}/merchants: server-only/profile key ${serverOnlyKey} must be omitted`
      );
    }

    // Merchant profile scope continues to retain all MerchantShareAuditButton keys.
    const profileDelta = pickClientMessagesDelta(catalog, 'merchantProfile');
    const profileMerchNs = profileDelta.merchants as Record<string, unknown>;
    for (const key of [
      'mdHeading',
      'shareBtnTitle',
      'shareCopyMd',
      'shareCopyUrl',
      'officialMallLabel',
      'standardShopLabel',
      'riskReviewLabel',
      'reviewRiskNoDataShort',
    ]) {
      assert.equal(
        Object.hasOwn(profileMerchNs, key),
        true,
        `${localeName}/merchantProfile: delta must preserve ${key}`
      );
    }
  }

  // Verify every client translation key read by developers and merchants client
  // components is preserved in the corresponding scope allowlist (DOS/Rate#4785).
  for (const file of walk(srcDir)) {
    const src = readFileSync(file, 'utf8');
    if (!/^['"]use client['"]/m.test(src)) continue;
    if (/useTranslations(?:<[^>]*>)?\(\s*['"]developers['"]/.test(src)) {
      for (const m of src.matchAll(
        /\bt(?:\.(?:rich|raw|has|markup))?\(\s*['"]([^'"]+)['"]/g
      )) {
        const key = m[1]!;
        assert.equal(
          DEVELOPERS_CLIENT_KEYS.has(key),
          true,
          `Client file ${file.slice(srcDir.length)} reads developers.${key} which is missing from DEVELOPERS_CLIENT_KEYS`
        );
      }
    }
    if (
      /useTranslations(?:<[^>]*>)?\(\s*['"]merchants['"]/.test(src) &&
      !file.endsWith('MerchantShareAuditButton.tsx')
    ) {
      for (const m of src.matchAll(
        /\bt(?:\.(?:rich|raw|has|markup))?\(\s*['"]([^'"]+)['"]/g
      )) {
        const key = m[1]!;
        assert.equal(
          MERCHANTS_DIRECTORY_CLIENT_KEYS.has(key),
          true,
          `Client file ${file.slice(srcDir.length)} reads merchants.${key} which is missing from MERCHANTS_DIRECTORY_CLIENT_KEYS`
        );
      }
    }
  }

  console.warn('✅ Client messages suite passed');
}

main();
