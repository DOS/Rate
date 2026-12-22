import assert from 'node:assert/strict';
import {
  rankMasterProductsForLeaderboard,
  scoreMasterProductForLeaderboard,
} from '../../../lib/leaderboard-engine';
import { buildRateOpenApiSpec } from '../openapi';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 24 to 43 of the former core-rate-architecture.test.ts, from "Compare Matrix CSV/JSON Export (#75) & 1v1 Versus Scoreboard CSV/JSON " to "No Bootstrap JS at all: not from a CDN (#145), and not the bundled".
async function runPart02() {
  console.log('🧪 Rate.vn Core Architecture suite: sections 24 to 43');
  await installCssStub();

  // 7. OpenAPI 3.1.0 Specification verification
  const openApi = buildRateOpenApiSpec('https://rate.vn');

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  const mockPeers = [
    {
      id: '00000000-0000-0000-0000-000000000001',
      brand: 'Apple',
      model: 'iPhone 18 Pro Max',
      model_key: 'apple-iphone-18-pro-max-256gb',
      name: 'Apple iPhone 18 Pro Max 256GB',
      slug: 'apple-iphone-18-pro-max-256gb',
      has_5g: true,
      specifications: {
        display: { refresh_rate_hz: 120 },
        hardware: { ram_gb: 12 },
        camera: { main_camera: '48MP', second_camera: '48MP' },
      },
      key_specs: {},
      images: [],
      colors: [],
      min_price: 33990000,
      max_price: 35990000,
      merchant_count: 10,
      total_reviews: 42,
      average_rating: 4.9,
      user_rating_weighted: 4.92,
      expert_rating: 9.6,
      authentic_review_count: 39,
      status: 'published' as const,
      metadata: {},
    },
    {
      id: '00000000-0000-0000-0000-000000000002',
      brand: 'Samsung',
      model: 'Galaxy S26 Ultra',
      model_key: 'samsung-galaxy-s26-ultra-256gb', // gitleaks:allow
      name: 'Samsung Galaxy S26 Ultra 256GB',
      slug: 'samsung-galaxy-s26-ultra-256gb',
      has_5g: true,
      specifications: {
        display: { refresh_rate_hz: 120 },
        hardware: { ram_gb: 16 },
        camera: { main_camera: '200MP', second_camera: '50MP' },
      },
      key_specs: {},
      images: [],
      colors: [],
      min_price: 31990000,
      max_price: 34990000,
      merchant_count: 10,
      total_reviews: 38,
      average_rating: 4.85,
      user_rating_weighted: 4.88,
      expert_rating: 9.5,
      authentic_review_count: 35,
      status: 'published' as const,
      metadata: {},
    },
  ];

  // 24. Compare Matrix CSV/JSON Export (#75) & 1v1 Versus Scoreboard CSV/JSON Export (#76)
  const compareWorkspaceSrcUpdated = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/compare/CompareWorkspace.tsx'),
    'utf8'
  );

  const versusScoreboardSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/compare/VersusInteractiveScoreboard.tsx'
    ),
    'utf8'
  );

  assert.ok(
    compareWorkspaceSrcUpdated.includes('handleDownloadCompareCsv') &&
      compareWorkspaceSrcUpdated.includes('handleDownloadCompareJson'),
    'CompareWorkspace must provide 1-Click CSV and JSON export of the multi-product 10-Group comparison matrix'
  );

  assert.ok(
    versusScoreboardSrcUpdated.includes('handleDownloadVersusCsv') &&
      versusScoreboardSrcUpdated.includes('handleDownloadVersusJson'),
    'VersusInteractiveScoreboard must provide 1-Click CSV and JSON export of the 1v1 JReviews scoreboard'
  );

  console.log(
    '  ✅ [24/24] Compare Matrix CSV/JSON Export (#75) & 1v1 Versus Scoreboard CSV/JSON Export (#76) passed'
  );

  // 25. DealFinderWorkspace Markdown/CSV/JSON Export (#77) & Inspect/Merchant CSV/JSON Export (#78)
  const dealFinderSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/deals/DealFinderWorkspace.tsx'
    ),
    'utf8'
  );

  const inspectSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/inspect/DeepInspectWorkspace.tsx'
    ),
    'utf8'
  );

  const merchantShareSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/merchants/MerchantShareAuditButton.tsx'
    ),
    'utf8'
  );

  assert.ok(
    dealFinderSrc.includes('handleCopyDealsMarkdown') &&
      dealFinderSrc.includes('handleDownloadDealsCsv') &&
      dealFinderSrc.includes('handleDownloadDealsJson'),
    'DealFinderWorkspace on /deals must provide 1-Click Markdown, CSV, and JSON export'
  );

  assert.ok(
    inspectSrcUpdated.includes('handleDownloadInspectCsv') &&
      inspectSrcUpdated.includes('handleDownloadInspectJson') &&
      merchantShareSrcUpdated.includes('handleDownloadMerchantCsv') &&
      merchantShareSrcUpdated.includes('handleDownloadMerchantJson'),
    'DeepInspectWorkspace (/inspect) and MerchantShareAuditButton (/merchants/[id]) must provide 1-Click CSV and JSON export'
  );

  console.log(
    '  ✅ [25/25] DealFinderWorkspace Markdown/CSV/JSON Export (#77) & Inspect/Merchant CSV/JSON Export (#78) passed'
  );

  // 26. ProductShareAuditButton/ProductOffersExplorer (#79) & Leaderboard/Catalog/Watchlist/Merchants JSON Export (#80)
  const shareAuditSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductShareAuditButton.tsx'
    ),
    'utf8'
  );

  const offersExplorerSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductOffersExplorer.tsx'
    ),
    'utf8'
  );

  const leaderboardSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/LeaderboardExplorer.tsx'
    ),
    'utf8'
  );

  const catalogToolbarSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/CategoryCatalogToolbar.tsx'
    ),
    'utf8'
  );

  const watchlistSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/watchlist/WatchlistWorkspace.tsx'
    ),
    'utf8'
  );

  const merchantDirSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/merchants/MerchantDirectoryExplorer.tsx'
    ),
    'utf8'
  );

  assert.ok(
    shareAuditSrcUpdated.includes('handleDownloadProductCsv') &&
      shareAuditSrcUpdated.includes('handleDownloadProductJson') &&
      offersExplorerSrcUpdated.includes('handleDownloadOffersJson'),
    'ProductShareAuditButton and ProductOffersExplorer must provide CSV/JSON export'
  );

  assert.ok(
    leaderboardSrcUpdated.includes('handleDownloadLeaderboardJson') &&
      catalogToolbarSrcUpdated.includes('handleDownloadCategoryJson') &&
      watchlistSrcUpdated.includes('handleDownloadPortfolioJson') &&
      merchantDirSrcUpdated.includes('buildMerchantsDirectoryJsonPayload'),
    'LeaderboardExplorer, CategoryCatalogToolbar, WatchlistWorkspace, and MerchantDirectoryExplorer must retain JSON export support'
  );

  console.log(
    '  ✅ [26/27] ProductShareAuditButton/ProductOffersExplorer (#79) & Full 3-Format JSON Export Parity (#80) passed'
  );

  // 27. JReviewsSection / PriceHistorySection JSON Export (#82) & ProductValueCalculator / ProductSpecsExportToolbar CSV/JSON Export (#83)
  const jreviewsSrcJson = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/reviews/JReviewsSection.tsx'),
    'utf8'
  );

  const priceHistorySrcJson = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/price-history/PriceHistorySection.tsx'
    ),
    'utf8'
  );

  const valueCalcSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductValueCalculator.tsx'
    ),
    'utf8'
  );

  const specsToolbarSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductSpecsExportToolbar.tsx'
    ),
    'utf8'
  );

  assert.ok(
    jreviewsSrcJson.includes('handleDownloadReviewsJson') &&
      priceHistorySrcJson.includes('handleDownloadPriceHistoryJson'),
    'JReviewsSection and PriceHistorySection must provide 1-Click JSON export'
  );

  assert.ok(
    valueCalcSrcUpdated.includes('handleDownloadValueCsv') &&
      valueCalcSrcUpdated.includes('handleDownloadValueJson') &&
      specsToolbarSrcUpdated.includes('handleDownloadSpecsCsv') &&
      specsToolbarSrcUpdated.includes('handleDownloadSpecsJson'),
    'ProductValueCalculator and ProductSpecsExportToolbar must provide 1-Click CSV & JSON export'
  );

  console.log(
    '  ✅ [27/28] JReviewsSection/PriceHistorySection JSON Export (#82) & ProductValueCalculator/ProductSpecsExportToolbar CSV/JSON Export (#83) passed'
  );

  // 28. Live Cross-Platform Deal Radar in /deals (#85) & Deal Radar Preset + 3-Format Catalog Export in /developers (#86)
  const dealsPageSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/deals/page.tsx'),
    'utf8'
  );

  const dealFinderRadarSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/deals/DealFinderWorkspace.tsx'
    ),
    'utf8'
  );

  const apiPlaygroundCatalogSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/developers/ApiPlaygroundClient.tsx'
    ),
    'utf8'
  );

  assert.ok(
    dealsPageSrc.includes('getCrossPlatformDealRadar') &&
      dealFinderRadarSrc.includes('cross-platform-deal-radar') &&
      dealFinderRadarSrc.includes('handleCopyRadarMarkdown') &&
      dealFinderRadarSrc.includes('handleDownloadRadarCsv') &&
      dealFinderRadarSrc.includes('handleDownloadRadarJson'),
    'DealsPage and DealFinderWorkspace must render Cross-Platform Deal Radar and provide 3-format Radar export'
  );

  assert.ok(
    apiPlaygroundCatalogSrc.includes('deals-radar') &&
      apiPlaygroundCatalogSrc.includes('handleCopyApiCatalogMarkdown') &&
      apiPlaygroundCatalogSrc.includes('handleDownloadApiCatalogCsv'),
    'ApiPlaygroundClient must include deals-radar preset and 3-format API catalog export'
  );

  console.log(
    '  ✅ [28/29] Live Cross-Platform Deal Radar in /deals (#85) & API Catalog Export in /developers (#86) passed'
  );

  // 29. Homepage Cross-Platform Deal Radar (#87) & Same-Category Value Alternatives Cost-Per-Point on ProductDetailView (#88)
  const homePageRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/page.tsx'),
    'utf8'
  );

  const productDetailValuePeersSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/[locale]/smartphones/[slug]/page.tsx'
    ),
    'utf8'
  );

  assert.ok(
    homePageRadarSrc.includes('getCrossPlatformDealRadar') &&
      homePageRadarSrc.includes('homepage-deal-radar'),
    'Homepage must fetch and render getCrossPlatformDealRadar (#87)'
  );

  assert.ok(
    productDetailValuePeersSrc.includes('same-category-value-alternatives') &&
      productDetailValuePeersSrc.includes('peerCostPerStar') &&
      productDetailValuePeersSrc.includes('costPerStarDelta'),
    'ProductDetailView must compute and render Cost-Per-Point comparison for same-category peers (#88)'
  );

  console.log(
    '  ✅ [29/30] Homepage Deal Radar (#87) & Same-Category Value Alternatives Cost-Per-Point (#88) passed'
  );

  // 30. Category-Scoped Deal Radar across 5 Category Catalogs (#90) & Watchlist Deal Radar Signals (#91)
  const categoryCatalogRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/smartphones/page.tsx'),
    'utf8'
  );

  const watchlistRadarSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/watchlist/WatchlistWorkspace.tsx'
    ),
    'utf8'
  );

  assert.ok(
    categoryCatalogRadarSrc.includes('getCrossPlatformDealRadar') &&
      categoryCatalogRadarSrc.includes('category-deal-radar'),
    'CategoryCatalogContent must fetch and render category-deal-radar (#90)'
  );

  assert.ok(
    watchlistRadarSrc.includes('useDealRadarIndex') &&
      watchlistRadarSrc.includes('watchlist-radar-signal'),
    'WatchlistWorkspace must fetch /api/v1/rate/deals and render watchlist-radar-signal badges (#91)'
  );

  console.log(
    '  ✅ [30/31] Category-Scoped Deal Radar (#90) & Watchlist Deal Radar Signals (#91) passed'
  );

  // 31. Leaderboard Deal Radar Badges (#93) & Compare/Versus Deal Radar Comparison Rows (#94)
  const leaderboardPageRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/leaderboard/page.tsx'),
    'utf8'
  );

  const leaderboardExplorerRadarSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/LeaderboardExplorer.tsx'
    ),
    'utf8'
  );

  const compareWorkspaceRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/compare/CompareWorkspace.tsx'),
    'utf8'
  );

  const versusScoreboardRadarSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/compare/VersusInteractiveScoreboard.tsx'
    ),
    'utf8'
  );

  assert.ok(
    !leaderboardPageRadarSrc.includes('getCrossPlatformDealRadar') &&
      leaderboardExplorerRadarSrc.includes('RadarBadge') &&
      leaderboardExplorerRadarSrc.includes('useDealRadarIndex'),
    'LeaderboardPage must defer Deal Radar off Hub SSR while LeaderboardExplorer fetches via useDealRadarIndex and renders RadarBadge (#93, #3918)'
  );

  assert.ok(
    compareWorkspaceRadarSrc.includes('useDealRadarIndex') &&
      compareWorkspaceRadarSrc.includes('compare-radar-row') &&
      versusScoreboardRadarSrc.includes('useDealRadarIndex') &&
      versusScoreboardRadarSrc.includes('versus-radar-row'),
    'CompareWorkspace and VersusInteractiveScoreboard must fetch /api/v1/rate/deals and render radar comparison rows (#94)'
  );

  console.log(
    '  ✅ [31/32] Leaderboard Deal Radar Badges (#93) & Compare/Versus Deal Radar Rows (#94) passed'
  );

  // 32. Cross-Platform Price Spread Leaders in /deals & Homepage (#95) + Price Spread Audit Banner in ProductOffersExplorer (#96)
  const dealsSpreadSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/deals/DealFinderWorkspace.tsx'
    ),
    'utf8'
  );

  const homeSpreadSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/page.tsx'),
    'utf8'
  );

  const offersSpreadSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductOffersExplorer.tsx'
    ),
    'utf8'
  );

  assert.ok(
    dealsSpreadSrc.includes('filteredPriceSpreadLeaders') &&
      dealsSpreadSrc.includes('deals-price-spread-leaders') &&
      homeSpreadSrc.includes('homepage-price-spread-leaders'),
    'DealFinderWorkspace and Homepage must render priceSpreadLeaders (#95)'
  );

  assert.ok(
    offersSpreadSrc.includes('priceSpreadAudit') &&
      offersSpreadSrc.includes('price-spread-audit-banner'),
    'ProductOffersExplorer must compute priceSpreadAudit and render price-spread-audit-banner (#96)'
  );

  console.log(
    '  ✅ [32/33] Price Spread Leaders in /deals & Homepage (#95) + Price Spread Audit Banner in ProductOffersExplorer (#96) passed'
  );

  // 33. Category Price Spread Leaders & Card Radar Badges (#97) + DeepInspectWorkspace Deal Radar Verdict (#98)
  const categoryCatalogSpreadSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/smartphones/page.tsx'),
    'utf8'
  );

  const deepInspectRadarSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/inspect/DeepInspectWorkspace.tsx'
    ),
    'utf8'
  );

  const productCardSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/product/ProductCard.tsx'),
    'utf8'
  );

  const catalogGridSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/catalog/CatalogProductGrid.tsx'
    ),
    'utf8'
  );

  assert.ok(
    categoryCatalogSpreadSrc.includes('category-price-spread-leaders') &&
      (categoryCatalogSpreadSrc.includes('<ProductCard') ||
        (categoryCatalogSpreadSrc.includes('<CatalogProductGrid') &&
          catalogGridSrc.includes('<ProductCard'))) &&
      categoryCatalogSpreadSrc.includes('getRadarSignal(') &&
      productCardSrc.includes('<RadarBadge'),
    'CategoryCatalogContent must render category-price-spread-leaders and catalog-card-radar-badge (#97)'
  );

  assert.ok(
    deepInspectRadarSrc.includes('useDealRadarIndex') &&
      deepInspectRadarSrc.includes('inspect-deal-radar-verdict') &&
      deepInspectRadarSrc.includes('dealRadarContext'),
    'DeepInspectWorkspace must fetch /api/v1/rate/deals, render inspect-deal-radar-verdict, and include dealRadarContext in exports (#98)'
  );

  console.log(
    '  ✅ [33/34] Category Price Spread Leaders & Card Badges (#97) + DeepInspectWorkspace Deal Radar Verdict (#98) passed'
  );

  // 34. Merchant Directory/Profile Deal Radar (#99) + Watchlist 10-Platform Price Spread Arbitrage (#100)
  const merchantDirRadarSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/merchants/MerchantDirectoryExplorer.tsx'
    ),
    'utf8'
  );

  const merchantProfileRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/merchants/[id]/page.tsx'),
    'utf8'
  );

  const watchlistSpreadSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/watchlist/WatchlistWorkspace.tsx'
    ),
    'utf8'
  );

  assert.ok(
    merchantDirRadarSrc.includes('merchant-deal-radar-badge') &&
      merchantDirRadarSrc.includes('GenuineDeals60D') &&
      merchantProfileRadarSrc.includes('merchant-profile-deal-radar'),
    'MerchantDirectoryExplorer and MerchantProfilePage must integrate Deal Radar and render merchant-deal-radar-badge / merchant-profile-deal-radar (#99)'
  );

  assert.ok(
    watchlistSpreadSrc.includes('useDealRadarIndex') &&
      watchlistSpreadSrc.includes('watchlist-price-spread-badge') &&
      watchlistSpreadSrc.includes('Price Spread 10-Platform (%)'),
    'WatchlistWorkspace must integrate priceSpreadLeaders, render watchlist-price-spread-badge, and include spread columns in exports (#100)'
  );

  console.log(
    '  ✅ [34/36] Merchant Deal Radar (#99) + Watchlist Price Spread Arbitrage (#100) passed'
  );

  // 35. Deal Radar columns in Leaderboard (#101) and Category Catalog (#102) exports
  const leaderboardExportSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/leaderboard-export.ts'
    ),
    'utf8'
  );

  const catalogToolbarExportSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/CategoryCatalogToolbar.tsx'
    ),
    'utf8'
  );

  assert.ok(
    leaderboardExportSrc.includes('radarExportFields') &&
      leaderboardExportSrc.includes('RADAR_CSV_HEADERS') &&
      leaderboardExportSrc.includes('radarCsvCells'),
    'LeaderboardExplorer exports must include Deal Radar columns (#101)'
  );

  assert.ok(
    catalogToolbarExportSrc.includes('radarCsvCells') &&
      catalogToolbarExportSrc.includes('RADAR_CSV_HEADERS') &&
      catalogToolbarExportSrc.includes('radarMarkdownCell'),
    'CategoryCatalogToolbar exports must include Deal Radar columns (#102)'
  );

  console.log(
    '  ✅ [35/36] Leaderboard (#101) + Category Catalog (#102) Deal Radar export columns passed'
  );

  // 36. Deal Radar single source of truth (#104)
  const radarLib =
    require('../../../lib/deal-radar') as typeof import('../../../lib/deal-radar');

  const mkItem = (slug: string, over: Record<string, unknown>) =>
    ({
      id: slug + '-' + String(over.platform ?? 'x'),
      productSlug: slug,
      merchantId: 'm1',
      merchantName: 'Shop One',
      platform: 'shopee',
      savingsVsMedianPct: 0,
      fakeMarkupPct: 0,
      ...over,
    }) as never;

  const sample = {
    genuineDeals: [mkItem('a', { savingsVsMedianPct: 12.34 })],
    fakeSaleTraps: [
      mkItem('a', { fakeMarkupPct: 40 }),
      mkItem('b', {
        fakeMarkupPct: 25.5,
        merchantId: 'm2',
        merchantName: 'Shop Two',
      }),
    ],
    priceSpreadLeaders: [
      { productSlug: 'b', spreadPct: 18.2, spreadVnd: 1_000_000 },
      { productSlug: 'c', spreadPct: 6, spreadVnd: 300_000 },
    ],
  } as never;

  const idx = radarLib.buildRadarIndex(sample);

  assert.equal(
    radarLib.getRadarSignal(idx, 'a').verdict,
    'genuine_deal',
    'A genuine deal must win over a fake-sale trap for the same product'
  );

  assert.equal(radarLib.getRadarSignal(idx, 'a').savingsPct, 12.34);

  assert.equal(radarLib.getRadarSignal(idx, 'b').verdict, 'fake_sale_trap');

  assert.equal(radarLib.getRadarSignal(idx, 'b').fakeMarkupPct, 25.5);

  assert.equal(radarLib.getRadarSignal(idx, 'c').verdict, 'none');

  assert.equal(radarLib.getRadarSignal(idx, 'c').spreadPct, 6);

  assert.equal(radarLib.getRadarSignal(idx, 'zzz').verdict, 'none');

  assert.equal(radarLib.getRadarSignal(null, 'a').verdict, 'none');

  assert.equal(
    radarLib.radarLabel(radarLib.getRadarSignal(idx, 'c'), 10),
    '',
    'Spread below the badge threshold must not render a label'
  );

  assert.ok(
    radarLib.radarLabel(radarLib.getRadarSignal(idx, 'b'), 10).includes('🚨'),
    'A verdict label must take priority over the spread label'
  );

  assert.ok(
    radarLib.radarLabel(radarLib.getRadarSignal(idx, 'c'), 5).includes('📊'),
    'Spread-only products render the spread label above the threshold'
  );

  assert.equal(radarLib.unwrapRadarPayload({ data: sample }) !== null, true);

  assert.equal(radarLib.unwrapRadarPayload(sample) !== null, true);

  assert.equal(radarLib.unwrapRadarPayload({ ok: false }), null);

  assert.equal(
    radarLib.radarCsvCells(radarLib.getRadarSignal(idx, 'a')).length,
    radarLib.RADAR_CSV_HEADERS.length
  );

  const m1 = radarLib.selectMerchantRadar(sample, { id: 'm1', name: 'x' });

  assert.equal(m1.genuineDealCount, 1);

  assert.equal(m1.fakeTrapCount, 1);

  const m2 = radarLib.selectMerchantRadar(sample, {
    id: 'other',
    name: 'shop two',
  });

  assert.equal(
    m2.fakeTrapCount,
    1,
    'Merchant match must fall back to case-insensitive name'
  );

  // No component may re-implement radar fetch or slug lookup.
  const webSrcRoot = path.join(repoRoot, 'apps/web/src');

  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory()
        ? walk(full)
        : /\.(ts|tsx)$/.test(e.name)
          ? [full]
          : [];
    });

  const offenders: string[] = [];

  for (const f of walk(webSrcRoot)) {
    const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
    if (rel.includes('__tests__')) continue;
    const src = fs.readFileSync(f, 'utf8');
    const fetchesRadar = /fetch\(\s*['"`]\/api\/v1\/rate\/deals/.test(src);
    const isShared = rel.endsWith('components/radar/use-deal-radar.ts');
    const isPlayground = rel.endsWith('ApiPlaygroundClient.tsx');
    if (fetchesRadar && !isShared && !isPlayground)
      offenders.push(rel + ' (fetch)');
    if (/dealRadarBySlug|radarSignals\b/.test(src))
      offenders.push(rel + ' (local lookup)');
  }

  assert.deepEqual(
    offenders,
    [],
    'Radar must only be fetched/looked up via lib/deal-radar and use-deal-radar: ' +
      offenders.join(', ')
  );

  console.log(
    '  ✅ [36/37] Deal Radar single source of truth: shared index, labels, exports and no duplicated fetch/lookup (#104) passed'
  );

  // 37. Radar is a product property: per-product signal is independent of feed truncation (#106)
  const dealsMod = require('../deals') as typeof import('../deals');

  const mkMaster = (n: number) =>
    ({
      id: 'id-' + n,
      slug: 'phone-' + n,
      name: 'Phone ' + n,
      brand: 'Brand',
      category: 'smartphones',
      min_price: 90 * n,
      max_price: 110 * n,
    }) as never;

  const mkOffer = (
    n: number,
    i: number,
    price: number,
    original: number | null
  ) =>
    ({
      id: 'o-' + n + '-' + i,
      platform: ['shopee', 'lazada', 'tiki'][i],
      url: 'https://example.test/' + n + '/' + i,
      price_current: price * n,
      price_original: original == null ? null : original * n,
      merchant: {
        id: 'm-' + i,
        name: 'Shop ' + i,
        risk_score: 5,
        is_official: true,
      },
    }) as never;

  const clusters = [1, 2, 3, 4, 5].map((n) => ({
    master: mkMaster(n),
    offers: [
      mkOffer(n, 0, 90, null),
      mkOffer(n, 1, 100, null),
      mkOffer(n, 2, 110, 200),
    ],
  }));

  const feed = dealsMod.computeCrossPlatformDealRadarFromData(
    clusters as never,
    {
      categorySlug: 'all',
      limit: 3,
    }
  );

  assert.equal(
    feed.genuineDeals.length,
    3,
    'The feed is truncated to the requested limit'
  );

  const feedIndex = radarLib.buildRadarIndex(feed);

  const wrongFromFeed = clusters.filter(
    (c) =>
      radarLib.getRadarSignal(feedIndex, (c.master as { slug: string }).slug)
        .verdict !== 'genuine_deal'
  );

  assert.ok(
    wrongFromFeed.length > 0,
    'Regression guard: an index built from a truncated feed gives wrong verdicts beyond the limit'
  );

  for (const c of clusters) {
    const sig = dealsMod.computeProductRadarSignal(
      c.master as never,
      c.offers as never
    );
    assert.equal(
      sig.verdict,
      'genuine_deal',
      'Every product must get its own signal: ' +
        (c.master as { slug: string }).slug
    );
    assert.ok(
      sig.fakeSaleTrap,
      'Inflated strikethrough must be detected per product'
    );
    assert.ok(
      sig.priceSpread && sig.spreadPct > 0,
      'Spread must be computed per product'
    );
  }

  const pdvSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/[locale]/smartphones/[slug]/page.tsx'
    ),
    'utf8'
  );

  assert.ok(
    pdvSrc.includes('computeProductRadarSignal') &&
      pdvSrc.includes('RadarBadge'),
    'ProductDetailView must show the product Radar signal (#106)'
  );

  const catalogSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/smartphones/page.tsx'),
    'utf8'
  );

  assert.ok(
    /categorySlug as CanonicalCategorySlug,[\s\S]{0,200}limit: 50/.test(
      catalogSrc
    ),
    'Category catalog must request the maximum radar limit so every card gets its badge'
  );

  const dealFinderRadarCardSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/deals/DealFinderWorkspace.tsx'
    ),
    'utf8'
  );
  const dealFinderRadarExportSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/deals/deals-export.ts'),
    'utf8'
  );

  const dealsPageRadarLimitSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/deals/page.tsx'),
    'utf8'
  );

  assert.ok(
    dealFinderRadarCardSrc.includes('RadarBadge') &&
      dealFinderRadarCardSrc.includes("import('./deals-export')") &&
      dealFinderRadarExportSrc.includes('RADAR_CSV_HEADERS') &&
      dealFinderRadarExportSrc.includes('radarMarkdownCell') &&
      dealFinderRadarExportSrc.includes('dealRadar: radarExportFields'),
    'DealFinderWorkspace ranked cards and exports must carry the per-product Radar (#116)'
  );

  assert.ok(
    /categorySlug: 'all',[\s\S]{0,200}limit: 50/.test(dealsPageRadarLimitSrc),
    '/deals must request the maximum radar limit so every ranked card gets its badge (#116)'
  );

  const homePageRadarCardSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/page.tsx'),
    'utf8'
  );

  const heroSearchRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/home/HeroSearchInspector.tsx'),
    'utf8'
  );

  assert.ok(
    homePageRadarCardSrc.includes('<ProductCard') &&
      homePageRadarCardSrc.includes('radarSignal={getRadarSignal(') &&
      productCardSrc.includes('<RadarBadge') &&
      homePageRadarCardSrc.includes('buildRadarIndex') &&
      /categorySlug: 'all', limit: 50/.test(homePageRadarCardSrc),
    'Homepage featured product cards must render RadarBadge from full catalog index (#117)'
  );

  assert.ok(
    heroSearchRadarSrc.includes('RadarBadge') &&
      heroSearchRadarSrc.includes('useDealRadarIndex'),
    'HeroSearchInspector search cards must render RadarBadge (#117)'
  );

  const productRouteSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/api/v1/rate/products/[slug]/route.ts'
    ),
    'utf8'
  );

  const productShareSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductShareAuditButton.tsx'
    ),
    'utf8'
  );

  const compareWorkspaceRadarExportSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/compare/CompareWorkspace.tsx'),
    'utf8'
  );

  const versusScoreboardRadarExportSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/compare/VersusInteractiveScoreboard.tsx'
    ),
    'utf8'
  );

  assert.ok(
    productRouteSrc.includes('computeProductRadarSignal') &&
      productRouteSrc.includes('radarSignal'),
    'GET /api/v1/rate/products/[slug] must include product-level radarSignal (#117)'
  );

  assert.ok(
    productShareSrc.includes('RADAR_CSV_HEADERS') &&
      productShareSrc.includes('radarExportFields'),
    'ProductShareAuditButton must include product-level Deal Radar in exports (#117)'
  );

  assert.ok(
    compareWorkspaceRadarExportSrc.includes('radarMarkdownCell') &&
      compareWorkspaceRadarExportSrc.includes('dealRadar: radarExportFields') &&
      versusScoreboardRadarExportSrc.includes('radarMarkdownCell') &&
      versusScoreboardRadarExportSrc.includes('dealRadar: radarExportFields'),
    'CompareWorkspace and VersusInteractiveScoreboard exports must include Deal Radar (#117)'
  );

  console.log(
    '  ✅ [37/38] Per-product Radar across ProductDetailView, Homepage, HeroSearchInspector, catalog, /deals, /compare, /compare/[versus] & REST API (#106, #116, #117) passed'
  );

  // 38. REST API v1 product-level Deal Radar parity across extension/lookup, inspect, products, leaderboard, compare, versus (#119)
  const extensionServerRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/server/rate/extension.ts'),
    'utf8'
  );

  const inspectRouteRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/api/v1/rate/inspect/route.ts'),
    'utf8'
  );

  const productsRouteRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/api/v1/rate/products/route.ts'),
    'utf8'
  );

  const leaderboardRouteRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/api/v1/rate/leaderboard/route.ts'),
    'utf8'
  );

  const compareRouteRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/api/v1/rate/compare/route.ts'),
    'utf8'
  );

  const versusRouteRadarSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/api/v1/rate/versus/route.ts'),
    'utf8'
  );

  assert.ok(
    extensionServerRadarSrc.includes('computeProductRadarSignal') &&
      extensionServerRadarSrc.includes('radarSignal'),
    'Extension lookup must compute and return product-level radarSignal (#119)'
  );

  assert.ok(
    inspectRouteRadarSrc.includes('computeProductRadarSignal') &&
      inspectRouteRadarSrc.includes('radarSignal'),
    'GET /api/v1/rate/inspect must include product-level radarSignal (#119)'
  );

  assert.ok(
    productsRouteRadarSrc.includes('deal_radar: radarExportFields') &&
      leaderboardRouteRadarSrc.includes('deal_radar: radarExportFields') &&
      compareRouteRadarSrc.includes('deal_radar: radarExportFields') &&
      versusRouteRadarSrc.includes('deal_radar: radarExportFields'),
    'All REST API v1 product/leaderboard/compare/versus endpoints must embed deal_radar from the shared module (#119)'
  );

  const extContentScriptSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/extension/src/content/content-script.ts'),
    'utf8'
  );
  const extTrustPillViewSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/extension/src/content/trust-pill-view.ts'),
    'utf8'
  );

  assert.ok(
    extContentScriptSrc.includes('renderTrustPillShadowHtml') &&
      extTrustPillViewSrc.includes('radarSignal') &&
      extTrustPillViewSrc.includes('radarChipHtml'),
    'Browser Extension Floating Shadow DOM Trust Pill must render product-level radarSignal (#121)'
  );

  assert.ok(
    'ProductDealRadarSignal' in openApi.components.schemas,
    'OpenAPI 3.1.0 components.schemas must document ProductDealRadarSignal (#121)'
  );

  console.log(
    '  ✅ [38/39] REST API v1, Extension Shadow DOM Pill & OpenAPI 3.1.0 product-level Deal Radar parity (#119, #121) passed'
  );

  // 39. Zero fabricated ratings, review counts, offer counts or expert scores when data is missing (#123)
  const unratedProduct = {
    id: '00000000-0000-0000-0000-000000000099',
    brand: 'Apple',
    model: 'iPhone 18 Air',
    model_key: 'apple-iphone-18-air-256gb',
    name: 'Apple iPhone 18 Air 256GB',
    slug: 'apple-iphone-18-air-256gb',
    has_5g: true,
    specifications: {},
    key_specs: {},
    images: [],
    colors: [],
    min_price: 25990000,
    max_price: 25990000,
    merchant_count: 0,
    total_reviews: 0,
    average_rating: 0,
    user_rating_weighted: undefined,
    expert_rating: null,
    authentic_review_count: 0,
    status: 'published' as const,
    metadata: {},
  };

  const unratedScored = scoreMasterProductForLeaderboard(
    unratedProduct,
    'combined'
  );

  assert.equal(unratedScored.userScore5, 0);

  assert.equal(unratedScored.expertScore10, null);

  assert.equal(unratedScored.combinedScore5, 0);

  assert.equal(unratedScored.authenticReviewCount, 0);

  assert.equal(unratedScored.filteredNoiseReviewCount, 0);

  assert.equal(unratedScored.merchantCount, 0);

  const rankedWithUnrated = rankMasterProductsForLeaderboard(
    [...mockPeers, unratedProduct],
    {
      category: 'smartphones',
      criterion: 'combined',
    }
  );

  assert.equal(
    rankedWithUnrated.some((item) => item.product.slug === unratedProduct.slug),
    false,
    'rankMasterProductsForLeaderboard must exclude unrated products (#123)'
  );

  console.log(
    '  ✅ [39/40] Zero fabricated ratings, review counts, offer counts or expert scores when data is missing (#123) passed'
  );

  // 40. Unified radarSignal in inspectProductOrShopUrl, RadarBadge in HeroSearchInspector Mode 2 / DeepInspectWorkspace / MerchantProfilePage, and real catalog presets in ApiPlaygroundClient (#126)
  const serverRateIndexSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/server/rate/index.ts'),
    'utf8'
  );

  const deepInspectSrc126 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/inspect/DeepInspectWorkspace.tsx'
    ),
    'utf8'
  );

  const heroSearchSrc126 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/home/HeroSearchInspector.tsx'),
    'utf8'
  );

  const heroInspectPanelSrc126 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/home/HeroInspectPanel.tsx'),
    'utf8'
  );

  const apiPlaygroundSrc126 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/developers/ApiPlaygroundClient.tsx'
    ),
    'utf8'
  );

  assert.ok(
    serverRateIndexSrc.includes('inspectProductOrShopUrlWithRadar') &&
      serverRateIndexSrc.includes('computeProductRadarSignal'),
    'getCachedInspectProductOrShopUrl must attach product-level radarSignal from computeProductRadarSignal (#126)'
  );

  assert.ok(
    deepInspectSrc126.includes('result?.radarSignal') &&
      deepInspectSrc126.includes('<RadarBadge signal={radarSignal} />') &&
      !deepInspectSrc126.includes('4.8'),
    'DeepInspectWorkspace must use result.radarSignal, render RadarBadge, and have zero 4.8 fallbacks (#126)'
  );

  assert.ok(
    heroInspectPanelSrc126.includes('inspectResult.radarSignal') &&
      !heroSearchSrc126.includes('merchant_count || 1') &&
      !heroInspectPanelSrc126.includes('merchant_count || 1'),
    'HeroInspectPanel must render RadarBadge on Mode 2 inspection card and neither hero component may fall back merchant_count to 1 (#126)'
  );

  assert.ok(
    !apiPlaygroundSrc126.includes('iphone-18') &&
      apiPlaygroundSrc126.includes(
        'apple-iphone-16-128gb-vs-apple-iphone-16-plus-256gb'
      ),
    'ApiPlaygroundClient presets must reference real crawled catalog slugs (#126)'
  );

  console.log(
    '  ✅ [40/41] Unified radarSignal in inspectProductOrShopUrl, RadarBadge in Inspector/Merchant & real API Playground presets (#126) passed'
  );

  // =========================================================================
  // 41. Unified Deal Radar Exports in Watchlist API, WatchlistWorkspace,
  //     DeepInspectWorkspace, ProductOffersExplorer & ProductValueCalculator (#127)
  // =========================================================================
  const watchlistRouteSrc127 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/api/v1/rate/watchlist/route.ts'),
    'utf-8'
  );

  const watchlistWorkspaceSrc127 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/watchlist/WatchlistWorkspace.tsx'
    ),
    'utf-8'
  );

  const deepInspectSrc127 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/inspect/DeepInspectWorkspace.tsx'
    ),
    'utf-8'
  );

  const offersExplorerSrc127 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductOffersExplorer.tsx'
    ),
    'utf-8'
  );

  const valueCalculatorSrc127 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductValueCalculator.tsx'
    ),
    'utf-8'
  );

  const pdvSrc127 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/[locale]/smartphones/[slug]/page.tsx'
    ),
    'utf-8'
  );

  assert.ok(
    watchlistRouteSrc127.includes('computeProductRadarSignal') &&
      watchlistRouteSrc127.includes(
        'deal_radar: radarExportFields(radarSignal)'
      ) &&
      watchlistRouteSrc127.includes('radar_signal: radarSignal'),
    'GET and POST /api/v1/rate/watchlist must return deal_radar and radar_signal per watched product (#127)'
  );

  assert.ok(
    watchlistWorkspaceSrc127.includes('RADAR_CSV_HEADERS') &&
      watchlistWorkspaceSrc127.includes('radarCsvCells') &&
      watchlistWorkspaceSrc127.includes('radarExportFields') &&
      watchlistWorkspaceSrc127.includes('radarMarkdownCell'),
    'WatchlistWorkspace exports (MD/CSV/JSON) must include unified Deal Radar columns (#127)'
  );

  assert.ok(
    deepInspectSrc127.includes('RADAR_CSV_HEADERS') &&
      deepInspectSrc127.includes('radarCsvCells') &&
      deepInspectSrc127.includes('dealRadar: radarExportFields(radarSignal)') &&
      deepInspectSrc127.includes('radarMarkdownCell(radarSignal, locale)'),
    'DeepInspectWorkspace exports (MD/CSV/JSON) must include unified Deal Radar columns (#127)'
  );

  assert.ok(
    offersExplorerSrc127.includes('RADAR_CSV_HEADERS') &&
      offersExplorerSrc127.includes('radarCsvCells') &&
      offersExplorerSrc127.includes('radarExportFields') &&
      valueCalculatorSrc127.includes('RADAR_CSV_HEADERS') &&
      valueCalculatorSrc127.includes('radarCsvCells') &&
      valueCalculatorSrc127.includes('radarExportFields'),
    'ProductOffersExplorer and ProductValueCalculator must include unified Deal Radar columns in exports (#127)'
  );

  assert.ok(
    pdvSrc127.includes('peerRadarIndex') &&
      /getRadarSignal\(\s*peerRadarIndex,\s*peer\.slug\s*\)/.test(pdvSrc127),
    'ProductDetailView relatedCompetitors cards must render per-product RadarBadge (#127)'
  );

  console.log(
    '  ✅ [41/44] Unified Deal Radar exports across Watchlist API, WatchlistWorkspace, DeepInspectWorkspace, ProductOffersExplorer & ProductValueCalculator (#127) passed'
  );

  // =========================================================================
  // 42. Unified Deal Radar Exports in PriceHistorySection, JReviewsSection,
  //     ProductSpecsExportToolbar, Compare/Versus CSVs & OpenAPI 3.1.0 (#128)
  // =========================================================================
  const priceHistorySrc128 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/price-history/PriceHistorySection.tsx'
    ),
    'utf-8'
  );

  const specsToolbarSrc128 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductSpecsExportToolbar.tsx'
    ),
    'utf-8'
  );

  const jreviewsSrc128 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/reviews/JReviewsSection.tsx'),
    'utf-8'
  );

  const compareWorkspaceSrc128 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/compare/CompareWorkspace.tsx'),
    'utf-8'
  );

  const versusScoreboardSrc128 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/compare/VersusInteractiveScoreboard.tsx'
    ),
    'utf-8'
  );

  const openApiSpec128 = buildRateOpenApiSpec();

  assert.ok(
    priceHistorySrc128.includes('RADAR_CSV_HEADERS') &&
      priceHistorySrc128.includes('radarCsvCells') &&
      priceHistorySrc128.includes('radarExportFields') &&
      priceHistorySrc128.includes('radarMarkdownCell'),
    'PriceHistorySection exports (MD/CSV/JSON) must include unified Deal Radar columns (#128)'
  );

  assert.ok(
    specsToolbarSrc128.includes('RADAR_CSV_HEADERS') &&
      specsToolbarSrc128.includes('radarCsvCells') &&
      specsToolbarSrc128.includes('radarExportFields') &&
      specsToolbarSrc128.includes('radarMarkdownCell'),
    'ProductSpecsExportToolbar exports (MD/CSV/JSON) must include unified Deal Radar columns (#128)'
  );

  assert.ok(
    jreviewsSrc128.includes('RADAR_CSV_HEADERS') &&
      jreviewsSrc128.includes('radarCsvCells') &&
      jreviewsSrc128.includes('radarExportFields') &&
      jreviewsSrc128.includes('radarMarkdownCell'),
    'JReviewsSection exports (MD/CSV/JSON) must include unified Deal Radar columns (#128)'
  );

  assert.ok(
    compareWorkspaceSrc128.includes('RADAR_CSV_HEADERS.map') &&
      compareWorkspaceSrc128.includes('radarCsvCells') &&
      versusScoreboardSrc128.includes('RADAR_CSV_HEADERS.map') &&
      versusScoreboardSrc128.includes('radarCsvCells'),
    'CompareWorkspace and VersusInteractiveScoreboard CSV exports must include the 4 canonical RADAR_CSV_HEADERS rows (#128)'
  );

  assert.ok(
    openApiSpec128.paths['/api/v1/rate/watchlist']?.post?.operationId ===
      'registerWatchlistPriceAlert' &&
      JSON.stringify(openApiSpec128.paths['/api/v1/rate/compare']).includes(
        '#/components/schemas/ProductDealRadarSignal'
      ) &&
      JSON.stringify(openApiSpec128.paths['/api/v1/rate/versus']).includes(
        '#/components/schemas/ProductDealRadarSignal'
      ) &&
      JSON.stringify(openApiSpec128.paths['/api/v1/rate/watchlist']).includes(
        '#/components/schemas/ProductDealRadarSignal'
      ) &&
      JSON.stringify(openApiSpec128.paths['/api/v1/rate/inspect']).includes(
        '#/components/schemas/ProductDealRadarSignal'
      ),
    'OpenAPI 3.1.0 spec must document POST /api/v1/rate/watchlist and reference ProductDealRadarSignal across all product/radar endpoints (#128)'
  );

  console.log(
    '  ✅ [42/44] Unified Deal Radar exports in PriceHistorySection, JReviewsSection, ProductSpecsExportToolbar, Compare/Versus CSVs & OpenAPI 3.1.0 (#128) passed'
  );

  // 43. No Bootstrap JS at all: not from a CDN (#145), and not the bundled
  // bootstrap.bundle (DOS/Rate#1331). The catalogue's sort dropdown and filter
  // drawer run on React state; Bootstrap's CSS still styles them.
  const rootLayoutSrc145 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/layout.tsx'),
    'utf8'
  );

  assert.ok(
    !/cdn\.jsdelivr\.net/.test(rootLayoutSrc145),
    'no Bootstrap from jsDelivr (#145)'
  );

  assert.ok(
    !fs.existsSync(path.join(repoRoot, 'apps/web/src/app/BootstrapClient.tsx')),
    'BootstrapClient is gone (#1331)'
  );

  const webSrc1331 = path.join(repoRoot, 'apps/web/src');

  const walk1331 = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' ? [] : walk1331(full);
      return /\.(tsx?|jsx?)$/.test(e.name) ? [full] : [];
    });

  for (const file of walk1331(webSrc1331)) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(
      !/bootstrap\/(?:dist\/)?js\b|bootstrap\.bundle|(?:from|import)\s*\(?\s*['"]bootstrap['"]/.test(
        src
      ),
      `${file} loads Bootstrap JS (#1331)`
    );
    assert.ok(
      !/data-bs-(toggle|dismiss|target)/.test(src),
      `${file} relies on Bootstrap JS data attributes (#1331)`
    );
  }

  assert.ok(
    fs
      .readFileSync(
        path.join(repoRoot, 'apps/web/src/app/[locale]/smartphones/page.tsx'),
        'utf8'
      )
      .includes('<CatalogSortDropdown'),
    'the catalogue renders the React sort dropdown (#1331)'
  );

  console.log(
    '  ✅ [43/44] No Bootstrap JS: no jsDelivr script (#145), no bundled bootstrap.bundle; catalogue sort and filter drawer on React state (#1331) passed'
  );

  console.log('🎉 Core Architecture suite passed: sections 24 to 43');
}

runPart02();
