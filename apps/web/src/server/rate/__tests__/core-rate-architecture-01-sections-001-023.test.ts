import assert from 'node:assert/strict';
import {
  KNOWN_LOCAL_DEVICE_IMAGES,
  computeJReviewsWeight,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  parseEcommerceUrlOrQuery,
  resolveProductImageUrl,
} from '../../../lib/rate-api';
import {
  formatStorageLabel,
  getCategoryFilterSchema,
} from '../../../lib/category-filters';
import {
  categorySlugOnly as categorySlugOnly1366,
  foreignCategoryProductHref,
} from '../../../lib/rate-domain-core';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { normalizeRateLocale } from '../../../lib/rate-i18n';
import {
  getSpecUiDictionary,
  localizeSpecValue,
} from '../../../lib/spec-localizer';
import {
  buildPopular1v1BattlesForCategory,
  computeProductStandingInCategory,
  rankMasterProductsForLeaderboard,
} from '../../../lib/leaderboard-engine';
import {
  canonicalizeProductUrl,
  detectAccessoryOrJunk,
  evaluateExtensionPriceVerdict,
} from '../extension';
import { buildRateOpenApiSpec } from '../openapi';
import {
  ProductSpecificationsSchema,
  RATE_API_V1_ENDPOINTS,
  RATE_ROUTES,
} from '@repo/shared-data';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 1 to 23 of the former core-rate-architecture.test.ts, from "JReviews logarithmic weight formula" to "API Playground Python/JSON Export (#73) & 10-Group Specs Markdown/JSON".
async function runPart01() {
  console.log('🧪 Rate Core Architecture suite: sections 1 to 23');
  await installCssStub();

  // 1. JReviews logarithmic weight formula
  assert.equal(
    computeJReviewsWeight({
      upvotes: 20,
      downvotes: 0,
      reports: 0,
      flagCategory: 'low_value_coin_spam',
    }),
    0
  );

  assert.equal(
    computeJReviewsWeight({
      upvotes: 50,
      downvotes: 0,
      reports: 0,
      flagCategory: 'seeding_fake',
    }),
    0
  );

  assert.equal(
    computeJReviewsWeight({
      upvotes: 0,
      downvotes: 0,
      reports: 0,
      flagCategory: 'authentic',
    }),
    1
  );

  const boosted = computeJReviewsWeight({
    upvotes: 10,
    downvotes: 1,
    reports: 0,
    flagCategory: 'authentic',
  });

  assert.ok(boosted > 1.9 && boosted <= 3.0);

  const penalized = computeJReviewsWeight({
    upvotes: 0,
    downvotes: 2,
    reports: 2,
    flagCategory: 'authentic',
  });

  assert.equal(penalized, 0);

  console.log('  ✅ [1/7] JReviews Logarithmic Weight Formula passed');

  // 2. Canonical 5-category routing
  assert.equal(getCategoryRouteHref('smartphones'), '/smartphones');

  assert.equal(getCategoryRouteHref('tablets'), '/tablets');

  assert.equal(getCategoryRouteHref('laptops'), '/laptops');

  assert.equal(getCategoryRouteHref('smartwatches'), '/smartwatches');

  assert.equal(getCategoryRouteHref('earbuds'), '/earbuds');

  const catMap = new Map<string, string>([
    ['cat-watch', 'smartwatches'],
    ['cat-audio', 'earbuds'],
  ]);

  assert.equal(
    getMasterProductHref(
      { slug: 'apple-watch-series-10', category_id: 'cat-watch' },
      catMap
    ),
    '/smartwatches/apple-watch-series-10'
  );

  assert.equal(
    getMasterProductHref(
      { slug: 'airpods-pro-2-usb-c', category_id: 'cat-audio' },
      catMap
    ),
    '/earbuds/airpods-pro-2-usb-c'
  );

  assert.equal(
    getMasterProductHref({
      slug: 'ipad-pro-m4-256gb',
      name: 'Apple iPad Pro M4 11 inch',
    }),
    '/tablets/ipad-pro-m4-256gb'
  );

  assert.equal(
    getMasterProductHref({
      slug: 'macbook-air-m3-16gb',
      name: 'Apple MacBook Air M3',
    }),
    '/laptops/macbook-air-m3-16gb'
  );

  // A product asked for under another category's path goes to its own,
  // the URL the site links and lists (DOS/Rate#1366).
  const phone1366 = {
    slug: 'apple-iphone-16-128gb',
    category_id: 'cat-phone',
  };

  const catMap1366 = new Map([...catMap, ['cat-phone', 'smartphones']]);

  for (const base of ['/laptops', '/tablets', '/earbuds', '/smartwatches']) {
    assert.equal(
      foreignCategoryProductHref(phone1366, base, catMap1366),
      '/smartphones/apple-iphone-16-128gb',
      `a phone under ${base} redirects to /smartphones`
    );
  }

  assert.equal(
    foreignCategoryProductHref(phone1366, '/smartphones', catMap1366),
    null,
    'a product under its own category renders'
  );

  assert.equal(
    foreignCategoryProductHref(
      { slug: 'Apple-iPhone-16-128GB', category_id: 'cat-phone' },
      '/smartphones',
      catMap1366
    ),
    null,
    'a mixed-case slug under its own category is no foreign category'
  );

  assert.equal(
    foreignCategoryProductHref(
      { slug: '..', category_id: 'cat-phone' },
      '/laptops',
      catMap1366
    ),
    null,
    'no product URL can be built: no redirect to a category page'
  );

  // Hints are read as the sitemap reads them: a 'Tablets' hint with no
  // category_id lists /tablets/..., so that URL renders, and the phone path
  // 308s there instead of the name heuristic's guess.
  const tablet1366 = {
    slug: 'lenovo-tb350fu',
    category_id: null,
    metadata: { category_slug: ' Tablets ' },
  };

  assert.equal(
    foreignCategoryProductHref(tablet1366, '/tablets', catMap1366),
    null,
    'a mixed-case hint names the category the sitemap lists'
  );

  assert.equal(
    foreignCategoryProductHref(tablet1366, '/smartphones', catMap1366),
    '/tablets/lenovo-tb350fu'
  );

  // Links read the hint the same way, so a link never takes a 308 hop.
  assert.equal(
    getMasterProductHref(tablet1366, catMap1366),
    '/tablets/lenovo-tb350fu'
  );

  assert.equal(
    getMasterProductHref({
      slug: 'lenovo-tb350fu',
      category_id: null,
      metadata: categorySlugOnly1366({ category_slug: ' Tablets ' }),
    }),
    '/tablets/lenovo-tb350fu',
    'the sitemap (hints reduced by categorySlugOnly) lists the same URL'
  );

  const fs1366 = require('node:fs') as typeof import('node:fs');

  const path1366 = require('node:path') as typeof import('node:path');

  const detailSrc1366 = fs1366.readFileSync(
    path1366.resolve(
      __dirname,
      '../../../app/[locale]/smartphones/[slug]/page.tsx'
    ),
    'utf8'
  );

  assert.match(
    detailSrc1366,
    /if \(!itemRoute\) \{\s*const ownHref = await (?:timing\.time\(\s*'categorySlug',\s*)?foreignCategoryHref\(storedProduct, categoryBasePath\)\s*\)?;\s*if \(ownHref\) permanentRedirect\(ownHref\);/,
    'the master-product route 308s a foreign-category URL'
  );

  console.log(
    '  ✅ [2/7] Canonical 5-Category Routing (smartphones/tablets/laptops/smartwatches/earbuds) passed'
  );

  // 3. E-commerce URL and query parser
  const shopeeItem = parseEcommerceUrlOrQuery(
    'https://shopee.vn/Apple-iPhone-16-128GB-i.88201679.27110898667'
  );

  assert.equal(shopeeItem.platform, 'shopee');

  assert.equal(shopeeItem.platformShopId, '88201679');

  assert.equal(shopeeItem.platformItemId, '27110898667');

  const shopeeShop = parseEcommerceUrlOrQuery(
    'https://shopee.vn/shop/88201679'
  );

  assert.equal(shopeeShop.platform, 'shopee');

  assert.equal(shopeeShop.platformShopId, '88201679');

  assert.equal(shopeeShop.platformItemId, null);

  const internalWatch = parseEcommerceUrlOrQuery(
    'https://rate.vn/smartwatches/apple-watch-ultra-2'
  );

  assert.equal(internalWatch.platform, 'rate');

  assert.equal(internalWatch.internalSlug, 'apple-watch-ultra-2');

  console.log('  ✅ [3/7] E-Commerce URL & Internal Slug Parser passed');

  // 4. 10-Field-Groups category filter schemas
  for (const slug of [
    'smartphones',
    'tablets',
    'laptops',
    'smartwatches',
    'earbuds',
  ]) {
    const schema = getCategoryFilterSchema(slug, ['CustomBrand']);
    assert.equal(schema.categorySlug, slug);
    assert.ok(schema.defaultBrands.includes('CustomBrand'));
    assert.ok(schema.pricePresets.length >= 3);
  }

  assert.equal(formatStorageLabel(256), '256GB');

  assert.equal(formatStorageLabel(1024), '1TB');

  assert.equal(formatStorageLabel(2048), '2TB');

  console.log('  ✅ [4/7] 10-Field-Groups Category Filter Registry passed');

  // 5. Multi-locale dictionary (vi, en)
  assert.equal(normalizeRateLocale('vi'), 'vi');

  assert.equal(normalizeRateLocale('en'), 'en');

  assert.equal(normalizeRateLocale('cs'), 'vi');

  assert.equal(normalizeRateLocale('unknown'), 'vi');

  const localeCatalogs = {
    vi: viMessages,
    en: enMessages,
  } as const;

  for (const loc of ['vi', 'en'] as const) {
    const copy = localeCatalogs[loc].rate;
    assert.ok(copy.seo.siteTitle.includes('Rate'));
    assert.ok(copy.nav.developers.length > 0);
    assert.ok(copy.footer.links.smartwatches.length > 0);
  }

  console.log('  ✅ [5/7] Multi-Locale Dictionary (vi/en) passed');

  // 6. Extension gatekeeper, URL canonicalization, and 10-Field-Groups Zod schema
  const canon = canonicalizeProductUrl(
    'https://shopee.vn/product/88201679/27110898667?sp_atk=abc&utm_source=fb'
  );

  assert.ok(canon && !canon.includes('sp_atk'));

  assert.ok(canon && !canon.includes('utm_source'));

  assert.equal(
    detectAccessoryOrJunk({
      title: 'Ốp lưng silicon chống sốc cho iPhone 16 Pro Max',
      price: 89_000,
    }).isAccessory,
    true
  );

  assert.equal(
    detectAccessoryOrJunk({
      title: 'Điện thoại Apple iPhone 16 128GB Chính hãng VN/A',
      price: 21_990_000,
    }).isAccessory,
    false
  );

  const insufficientVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 22_990_000,
    observedOriginalPrice: 31_990_000,
    offers: [],
    priceHistory: null,
  });

  assert.equal(insufficientVerdict.verdict, 'insufficient_data');

  assert.equal(RATE_ROUTES.SMARTWATCHES, '/smartwatches');

  assert.equal(RATE_ROUTES.EARBUDS, '/earbuds');

  assert.equal(RATE_ROUTES.INSPECT, '/inspect');

  assert.equal(RATE_API_V1_ENDPOINTS.STATS, '/api/v1/rate/stats');

  assert.equal(RATE_API_V1_ENDPOINTS.COMPARE, '/api/v1/rate/compare');

  assert.equal(RATE_API_V1_ENDPOINTS.INSPECT, '/api/v1/rate/inspect');

  assert.equal(RATE_API_V1_ENDPOINTS.WATCHLIST, '/api/v1/rate/watchlist');

  const validSpecs = ProductSpecificationsSchema.safeParse({
    display: { size_inch: 6.1, refresh_rate_hz: 120 },
    hardware: { chipset: 'Apple A18', ram_gb: 8, storage_gb: 128 },
    battery: { capacity_mah: 3561, charging_watt: 25 },
  });

  assert.equal(validSpecs.success, true);

  console.log(
    '  ✅ [6/7] Extension Gatekeeper, Price Verdict & 10-Field-Groups Zod Schema passed'
  );

  // 7. OpenAPI 3.1.0 Specification verification
  const openApi = buildRateOpenApiSpec('https://rate.vn');

  assert.equal(openApi.openapi, '3.1.0');

  assert.ok(Object.keys(openApi.paths).length >= 13);

  assert.ok(openApi.paths['/api/v1/rate/products']?.get);

  assert.ok(openApi.paths['/api/v1/rate/inspect']?.get);

  assert.ok(openApi.paths['/api/v1/rate/extension/lookup']?.get);

  assert.ok(openApi.paths['/api/v1/rate/extension/ingest']?.post);

  assert.ok(
    openApi.paths['/api/v1/rate/openapi.json']?.get ||
      openApi.paths['/api/v1/rate/openapi']?.get
  );

  assert.equal(
    (
      openApi.components.schemas.SupportedEcommercePlatform as {
        enum: string[];
      }
    ).enum.length,
    22
  );

  console.log(
    '  ✅ [7/8] OpenAPI 3.1.0 Specification (/api/v1/rate/openapi.json) passed'
  );

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const { NextRequest } =
    require('next/server') as typeof import('next/server');

  // Next.js 16 renamed middleware.ts to proxy.ts; the locale routing it runs
  // first is exported synchronously as localeProxy.
  const middleware = require('../../../proxy').localeProxy as (
    req: import('next/server').NextRequest
  ) => import('next/server').NextResponse;

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  const designMdPath = path.join(repoRoot, 'DESIGN.md');

  assert.equal(
    fs.existsSync(designMdPath),
    true,
    'DESIGN.md must exist at repo root'
  );

  const designMd = fs.readFileSync(designMdPath, 'utf8');

  assert.ok(designMd.includes('Rate.vn Design System'));

  assert.ok(
    designMd.includes('10-Group Canonical Technical Specifications') ||
      designMd.includes('10-Group Specification Matrix')
  );

  // Guard against duplicate root middleware.ts shadowing src/middleware.ts
  const duplicateRootMiddleware = path.join(
    repoRoot,
    'apps',
    'web',
    'middleware.ts'
  );

  assert.equal(
    fs.existsSync(duplicateRootMiddleware),
    false,
    'apps/web/middleware.ts must not exist and shadow apps/web/src/proxy.ts'
  );

  assert.equal(
    fs.existsSync(path.join(repoRoot, 'apps', 'web', 'src', 'middleware.ts')),
    false,
    'src/middleware.ts must not exist next to src/proxy.ts (Next.js 16)'
  );

  // <html lang={locale}> comes from the [locale] segment. getLocale() in the
  // root layout reads request headers and made every page dynamic (#491).
  const rootLayoutPath = path.resolve(__dirname, '../../../app/layout.tsx');

  const rootLayoutSrc = fs.readFileSync(rootLayoutPath, 'utf8');

  const localeLayoutSrc491 = fs.readFileSync(
    path.resolve(__dirname, '../../../app/[locale]/layout.tsx'),
    'utf8'
  );

  assert.ok(
    !rootLayoutSrc.includes("from 'next-intl/server'") &&
      !/<html\s/.test(rootLayoutSrc) &&
      /<html\b[^>]*\slang=\{locale\}/.test(localeLayoutSrc491) &&
      localeLayoutSrc491.includes('setRequestLocale(locale)') &&
      localeLayoutSrc491.includes('export function generateStaticParams'),
    '[locale]/layout.tsx must render <html lang={locale}> from its params; the root layout must not call getLocale() (#491)'
  );

  const navTsPath = path.resolve(__dirname, '../../../lib/navigation.ts');

  const navTs = fs.readFileSync(navTsPath, 'utf8');

  assert.ok(
    navTs.includes('localePrefix: "never"') ||
      navTs.includes("localePrefix: 'never'"),
    'navigation.ts must use localePrefix: "never" so switching languages never adds /en or /cs URL slugs'
  );

  assert.ok(
    navTs.includes('localeDetection: true'),
    'navigation.ts must enable localeDetection: true so next-intl resolves NEXT_LOCALE cookie'
  );

  assert.ok(
    navTs.includes('NEXT_LOCALE'),
    'navigation.ts must persist locale selection via NEXT_LOCALE cookie'
  );

  // Execute middleware directly against NextRequest to verify 308 slug stripping & NEXT_LOCALE cookie rewrites
  const redirectEn = middleware(
    new NextRequest('https://rate.vn/en', {
      headers: { 'x-forwarded-proto': 'https', host: 'rate.vn' },
    })
  );

  assert.equal(redirectEn.status, 308);

  assert.equal(redirectEn.headers.get('location'), 'https://rate.vn/');

  assert.equal(redirectEn.cookies.get('NEXT_LOCALE')?.value, 'en');

  const redirectCsCompare = middleware(
    new NextRequest('https://rate.vn/cs/compare', {
      headers: { 'x-forwarded-proto': 'https', host: 'rate.vn' },
    })
  );

  assert.equal(redirectCsCompare.status, 308);

  assert.equal(
    redirectCsCompare.headers.get('location'),
    'https://rate.vn/compare'
  );

  assert.equal(redirectCsCompare.cookies.get('NEXT_LOCALE')?.value, 'vi');

  // A doubled slash after the locale stays on the site (no "//host" target).
  const redirectEnDoubleSlash = middleware(
    new NextRequest('https://rate.vn/en//evil.example/x', {
      headers: { 'x-forwarded-proto': 'https', host: 'rate.vn' },
    })
  );

  assert.equal(redirectEnDoubleSlash.status, 308);

  assert.equal(
    redirectEnDoubleSlash.headers.get('location'),
    'https://rate.vn/evil.example/x'
  );

  const unprefixedEnRes = middleware(
    new NextRequest('https://rate.vn/', {
      headers: {
        'x-forwarded-proto': 'https',
        host: 'rate.vn',
        cookie: 'NEXT_LOCALE=en',
      },
    })
  );

  assert.equal(unprefixedEnRes.status, 200);

  assert.equal(
    unprefixedEnRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/en'
  );

  const unprefixedCsRes = middleware(
    new NextRequest('https://rate.vn/smartwatches', {
      headers: {
        'x-forwarded-proto': 'https',
        host: 'rate.vn',
        cookie: 'NEXT_LOCALE=cs',
      },
    })
  );

  assert.equal(unprefixedCsRes.status, 200);

  assert.equal(
    unprefixedCsRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/vi/smartwatches'
  );

  const defaultViWithEnAcceptHeader = middleware(
    new NextRequest('https://rate.vn/', {
      headers: {
        'x-forwarded-proto': 'https',
        host: 'rate.vn',
        'accept-language': 'en-US,en;q=0.9',
      },
    })
  );

  assert.equal(defaultViWithEnAcceptHeader.status, 200);

  assert.equal(
    defaultViWithEnAcceptHeader.headers.get('x-middleware-rewrite'),
    'https://rate.vn/vi'
  );

  console.log(
    '  ✅ [8/9] DESIGN.md v3.0 & Unprefixed Locale Middleware Regression Suite (308 strip + NEXT_LOCALE vi/en/cs) passed'
  );

  // 9. DESIGN.md v3.0 Rating-First Architecture, 28 Self-Hosted Studio Images & Same-Category Comparison Lock
  const devicesDir = path.join(repoRoot, 'apps', 'web', 'public');

  const deviceSlugs = Array.from(KNOWN_LOCAL_DEVICE_IMAGES);

  assert.ok(
    deviceSlugs.length >= 28,
    'Must have at least 28 flagship device images mapped'
  );

  for (const slug of deviceSlugs) {
    const relImgPath = `/img/devices/${slug}.jpg`;
    const absImgPath = path.join(devicesDir, relImgPath);
    assert.equal(
      fs.existsSync(absImgPath),
      true,
      `Self-hosted image must exist on disk: ${relImgPath}`
    );
    const stat = fs.statSync(absImgPath);
    assert.ok(
      stat.size > 1000,
      `Self-hosted image must be > 1KB: ${relImgPath}`
    );
    assert.equal(
      resolveProductImageUrl(slug, 'https://image.oppo.com/broken-404.png'),
      relImgPath
    );
  }

  // Verify Same-Category classification prevents Smartphones vs Earbuds mixing
  assert.equal(
    getMasterProductCategorySlug({
      slug: 'apple-iphone-16-pro-256gb',
      name: 'Apple iPhone 16 Pro 256GB',
    }),
    'smartphones'
  );

  assert.equal(
    getMasterProductCategorySlug({
      slug: 'oppo-find-x8-16gb-256gb',
      name: 'OPPO Find X8 5G 16GB/256GB',
    }),
    'smartphones'
  );

  assert.equal(
    getMasterProductCategorySlug({
      slug: 'samsung-galaxy-buds3-pro',
      name: 'Samsung Galaxy Buds3 Pro',
    }),
    'earbuds'
  );

  // ProductDetailView reads: specs, then reviews, then the price history and
  // the sellers (#offers-table) last (DOS/Rate#1436, #1469, #1530).
  const detailPagePath = path.resolve(
    __dirname,
    '../../../app/[locale]/smartphones/[slug]/page.tsx'
  );

  const detailPageSrc = fs.readFileSync(detailPagePath, 'utf8');

  const idxJReviews = detailPageSrc.indexOf('<JReviewsSection');

  const idxSpecs = detailPageSrc.indexOf('id="specs-section"');

  const idxHistory = detailPageSrc.indexOf('id="pdv-price-history"');

  const idxOffers = detailPageSrc.indexOf('id="offers-table"');

  assert.ok(
    idxSpecs > 0 &&
      idxJReviews > idxSpecs &&
      idxHistory > idxJReviews &&
      idxOffers > idxHistory,
    'ProductDetailView must render #specs-section, <JReviewsSection />, #pdv-price-history, then #offers-table'
  );

  console.log(
    '  ✅ [9/10] DESIGN.md v3.0 Rating-First Hierarchy, 22 Studio Images & Same-Category Comparison Lock passed'
  );

  // 10. JReviews 5-Criteria Search/Filter, 9-Platform Merchant Explorer & Dead Strapi Template Purge
  const jreviewsSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps',
      'web',
      'src',
      'components',
      'reviews',
      'JReviewsSection.tsx'
    ),
    'utf8'
  );

  assert.ok(
    jreviewsSrc.includes('criteriaAverages') &&
      jreviewsSrc.includes('searchKeyword') &&
      jreviewsSrc.includes('starFilter') &&
      jreviewsSrc.includes('rate-rv-summary'),
    'JReviewsSection.tsx must include 5-criteria breakdown, keyword search, star filter, and the compact summary card (DOS/Rate#2064)'
  );

  const merchantExplorerSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps',
      'web',
      'src',
      'components',
      'merchants',
      'MerchantDirectoryExplorer.tsx'
    ),
    'utf8'
  );

  const merchantDirectoryLibSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/lib/merchant-directory.ts'),
    'utf8'
  );
  const merchantPlatformSupportSrc = `${merchantExplorerSrc}\n${merchantDirectoryLibSrc}`;

  for (const plat of [
    'shopee',
    'lazada',
    'tiki',
    'tiktok',
    'cellphones',
    'tgdd',
    'fptshop',
    'hoangha',
    'didongviet',
    'phongvu',
    'dienmayxanh',
    'topzone',
    'gearvn',
    'nguyenkim',
    'shopdunk',
    'hacom',
    'clickbuy',
    'viettelstore',
    'pico',
    'mediamart',
    'memoryzone',
    'anphatpc',
  ]) {
    assert.ok(
      merchantPlatformSupportSrc.includes(`'${plat}'`),
      `Merchant directory must support platform ${plat}`
    );
  }

  assert.ok(
    merchantExplorerSrc.includes('rate-card'),
    'MerchantDirectoryExplorer.tsx must use DESIGN.md v3.0 .rate-card'
  );

  // apps/web/src/components/ui is now reserved for Rate shadcn/ui primitives (DOS/Rate#1986).
  for (const deadRel of [
    'apps/web/src/components/forms',
    'apps/web/src/components/typography',
    'apps/web/src/app/[locale]/style',
  ]) {
    assert.equal(
      fs.existsSync(path.join(repoRoot, deadRel)),
      false,
      `Dead Strapi template directory must remain purged: ${deadRel}`
    );
  }

  console.log(
    '  ✅ [10/10] JReviews 5-Criteria Search/Filter, 9-Platform Merchant Explorer & Dead Strapi Template Purge passed'
  );

  // 11. 4-Tier JReviews Leaderboard (/leaderboard) & Same-Category Top 3 Compare Lock
  const leaderboardPageSource = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/leaderboard/page.tsx'),
    'utf8'
  );

  const leaderboardExplorerSource = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/LeaderboardExplorer.tsx'
    ),
    'utf8'
  );

  assert.ok(
    (leaderboardPageSource.includes('LeaderboardExplorer') ||
      leaderboardPageSource.includes('LeaderboardHubShell')) &&
      leaderboardPageSource.includes('ItemList'),
    '/leaderboard page must render LeaderboardHubShell/LeaderboardExplorer and Schema.org ItemList JSON-LD'
  );

  assert.ok(
    leaderboardExplorerSource.includes('rate-scoreboard-dark') &&
      leaderboardExplorerSource.includes('<StarRating') &&
      leaderboardExplorerSource.includes('<ExpertStarRating') &&
      leaderboardExplorerSource.includes(
        '/compare?cat=${activeCategory}&slugs='
      ),
    'LeaderboardExplorer must follow DESIGN.md v3.0 Dual-Rating tokens and lock 1-click Top 3 compare to activeCategory'
  );

  for (const locale of ['vi', 'en'] as const) {
    const dict = localeCatalogs[locale].rate;
    assert.ok(
      dict.nav.leaderboard && dict.nav.leaderboard.length > 0,
      `Dictionary for ${locale} must define nav.leaderboard`
    );
  }

  console.log(
    '  ✅ [11/12] 4-Tier JReviews Dual-Rating Leaderboard (/leaderboard) & Same-Category Top 3 Compare Lock passed'
  );

  // 12. Multi-Locale 10-Group Specification Localizer (vi / en / cs) & 28/28 Studio Images
  for (const loc of ['vi', 'en'] as const) {
    const specDict = getSpecUiDictionary(loc);
    assert.equal(Object.keys(specDict.groups).length, 10);
    assert.ok(specDict.fields.mainCamera.length > 0);
  }

  const rawCamEn =
    '200 MP, f/1.6, 23mm (wide), 1/1.28", multi-directional PDAF, OIS, 3.2x optical zoom';

  const camVi = localizeSpecValue(rawCamEn, 'vi');

  assert.ok(
    camVi.includes('(góc rộng)') &&
      camVi.includes('lấy nét đa hướng PDAF') &&
      camVi.includes('chống rung quang học OIS') &&
      camVi.includes('zoom quang 3.2x'),
    `Expected Vietnamese localized camera spec, got: ${camVi}`
  );

  const camCsFallback = localizeSpecValue(rawCamEn, 'cs');

  assert.equal(
    camCsFallback,
    camVi,
    `Expected unsupported 'cs' locale to fall back to Vietnamese spec, got: ${camCsFallback}`
  );

  const rawVi =
    '3 ống kính (Triple Camera Leica), kháng nước và bụi IP68 (ngâm nước sâu 1.5m trong 30 phút)';

  const backToEn = localizeSpecValue(rawVi, 'en');

  assert.ok(
    backToEn.includes('Triple Camera') &&
      backToEn.includes('IP68 dust/water resistant'),
    `Expected English reverse-localized spec, got: ${backToEn}`
  );

  for (const slug2026 of [
    'xiaomi-18-pro-max-512gb',
    'xiaomi-17-pro-max-512gb',
    'apple-iphone-18-pro-max-256gb',
    'apple-iphone-18-pro-256gb',
    'samsung-galaxy-s26-ultra-256gb',
    'oppo-find-x9-pro-512gb',
  ]) {
    assert.ok(
      KNOWN_LOCAL_DEVICE_IMAGES.has(slug2026),
      `KNOWN_LOCAL_DEVICE_IMAGES must include 2026 flagship slug ${slug2026}`
    );
    assert.equal(
      fs.existsSync(
        path.join(repoRoot, 'apps/web/public/img/devices', `${slug2026}.jpg`)
      ),
      true,
      `Missing local studio image for ${slug2026}.jpg`
    );
  }

  console.log(
    '  ✅ [12/13] Multi-Locale 10-Group Spec Localizer (vi/en/cs) & 28/28 Studio Device Images passed'
  );

  // 13. Leaderboard Engine, GET /api/v1/rate/leaderboard OpenAPI Spec & ProductDetailView Rank Badges
  const openApiWithLeaderboard = buildRateOpenApiSpec('https://rate.vn');

  assert.ok(
    openApiWithLeaderboard.paths['/api/v1/rate/leaderboard']?.get,
    'OpenAPI 3.1.0 must include GET /api/v1/rate/leaderboard'
  );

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

  const rankedList = rankMasterProductsForLeaderboard(mockPeers, {
    category: 'smartphones',
    criterion: 'combined',
  });

  assert.equal(rankedList.length, 2);

  assert.equal(rankedList[0]?.rank, 1);

  const standingBadges = computeProductStandingInCategory(
    mockPeers[0]!,
    mockPeers
  );

  assert.ok(
    standingBadges.some((b) => b.criterion === 'combined' && b.rank === 1),
    'computeProductStandingInCategory must compute overall rank #1 for top peer'
  );

  const smartphoneDetailSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/[locale]/smartphones/[slug]/page.tsx'
    ),
    'utf8'
  );

  assert.ok(
    smartphoneDetailSrc.includes('data-testid="pdv-sidebar-score"'),
    'ProductDetailView must render the sidebar scorebox (Mockup v5, DOS/Rate#3427)'
  );

  console.log(
    '  ✅ [13/14] Leaderboard Engine, GET /api/v1/rate/leaderboard OpenAPI 3.1.0 & ProductDetailView Rank Badges passed'
  );

  // 14. Smart Use-Case Persona Recommender (#52) & 1v1 Head-to-Head Versus Route (/compare/[versus] #53)
  assert.ok(
    leaderboardExplorerSource.includes('applyPersonaPreset') &&
      leaderboardExplorerSource.includes('customWeights'),
    'LeaderboardExplorer must support Smart Use-Case Persona Presets and Custom 5-Criteria Weight Sliders'
  );

  const versusPageSource = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/compare/[versus]/page.tsx'),
    'utf8'
  );

  assert.ok(
    versusPageSource.includes('parseVersusSlugs') &&
      versusPageSource.includes('1V1 HEAD-TO-HEAD AUDIT') &&
      // Peer links name the pair in its canonical order (#1367).
      smartphoneDetailSrc.includes('versusHref(product.slug, peer.slug)'),
    '/compare/[versus] 1v1 route and ProductDetailView 1v1 links must be wired'
  );

  console.log(
    '  ✅ [14/15] Smart Use-Case Persona Recommender (#52) & 1v1 Head-to-Head Versus SEO Route (/compare/[versus] #53) passed'
  );

  // 15. Popular 1v1 Battles Hub + Exportable Markdown Audit (#55) & Expanded Sitemap (#56)
  const popularPairs = buildPopular1v1BattlesForCategory(
    mockPeers,
    'smartphones',
    3
  );

  assert.equal(popularPairs.length, 1);

  assert.equal(
    popularPairs[0]?.versusHref,
    '/compare/apple-iphone-18-pro-max-256gb-vs-samsung-galaxy-s26-ultra-256gb'
  );

  // One URL per versus pair, sides sorted: the master-product route 308s the
  // other order and takes its canonical from the URL, not the read (#1367).
  const versusPageSrc1367 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/compare/[versus]/page.tsx'),
    'utf8'
  );

  assert.match(
    versusPageSrc1367,
    /const aliasHref = versusAliasRedirect\(versus, canonicalPath\);\s*if \(aliasHref\) permanentRedirect\(aliasHref\);/
  );

  assert.ok(
    !/compare\/\$\{a\.slug\}-vs-\$\{b\.slug\}/.test(versusPageSrc1367),
    'the canonical is not built from the compare read order'
  );

  const compareWorkspaceSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/compare/CompareWorkspace.tsx'),
    'utf8'
  );

  assert.ok(
    !compareWorkspaceSrc.includes('handleCopyMarkdownReport') &&
      compareWorkspaceSrc.includes('popularBattles'),
    'CompareWorkspace keeps Popular 1v1 Battles Hub without consumer Markdown Audit export (#5982, #6029)'
  );

  // The versus page scores the pair in its hero, so its workspace shows the
  // matrix first, then the picker and other pairs, and no second summary
  // (DOS/Rate#1473).
  assert.ok(versusPageSrc1367.includes('layout="versus"'));

  const versusLayout = compareWorkspaceSrc.slice(
    compareWorkspaceSrc.indexOf("if (layout === 'versus')")
  );

  const versusReturn = versusLayout.slice(
    0,
    versusLayout.indexOf('{summaryBlock}')
  );

  assert.ok(
    versusReturn.indexOf('{matrixBlock}') > 0 &&
      versusReturn.indexOf('{matrixBlock}') <
        versusReturn.indexOf('{controlsBlock}') &&
      versusReturn.indexOf('{controlsBlock}') <
        versusReturn.indexOf('{popularBlock}') &&
      versusLayout.indexOf('{summaryBlock}') >
        versusLayout.search(/\n {2}return \(/),
    'versus: matrix, then picker, then popular pairs, no second summary'
  );

  const sitemapSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/sitemap.ts'),
    'utf8'
  );

  assert.ok(
    sitemapSrc.includes("categorySlug: 'all'") &&
      sitemapSrc.includes('buildPopular1v1BattlesForCategory'),
    'sitemap.ts must include all 5 categories and curated 1v1 versus routes'
  );

  console.log(
    '  ✅ [15/16] Popular 1v1 Battles Hub, Markdown Audit Export (#55) & Expanded Dynamic Sitemap (#56) passed'
  );

  // 16. Interactive 1v1 Weight Sliders (#57) & Homepage/Category 1v1 Showdowns (#58)
  const versusScoreboardSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/compare/VersusInteractiveScoreboard.tsx'
    ),
    'utf8'
  );

  assert.ok(
    versusScoreboardSrc.includes('handleCopy1v1Markdown') &&
      versusScoreboardSrc.includes('PERSONA_WEIGHTS') &&
      versusPageSource.includes('VersusInteractiveScoreboard'),
    'VersusInteractiveScoreboard must provide custom 5-criteria weights, Markdown 1v1 export, and A/B swap link'
  );

  const homePageSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/page.tsx'),
    'utf8'
  );

  const categoryPageSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/smartphones/page.tsx'),
    'utf8'
  );

  assert.ok(
    homePageSrc.includes('popularHomeBattles') &&
      // In the pair's canonical order (#1367).
      categoryPageSrc.includes(
        'versusHref(products[0].slug, products[1].slug)'
      ),
    'Homepage and Category Catalogs must surface 1v1 Flagship Showdowns'
  );

  console.log(
    '  ✅ [16/17] Interactive 1v1 Weight Sliders (#57) & Homepage/Category 1v1 Showdowns (#58) passed'
  );

  // 17. 1-Click Shareable Audit Summary (#60) & GET /api/v1/rate/versus OpenAPI 3.1.0 (#61)
  const shareAuditSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductShareAuditButton.tsx'
    ),
    'utf8'
  );

  assert.ok(
    shareAuditSrc.includes('handleCopyLink') &&
      shareAuditSrc.includes('handleDownloadTruthCardPng') &&
      smartphoneDetailSrc.includes('ProductShareAuditButton'),
    'ProductDetailView must include ProductShareAuditButton for link copy and Truth Card PNG'
  );

  const versusApiRouteSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/api/v1/rate/versus/route.ts'),
    'utf8'
  );

  assert.ok(
    versusApiRouteSrc.includes('parseVersusQueryParams') &&
      versusApiRouteSrc.includes('criteria_head_to_head') &&
      Boolean(openApi.paths['/api/v1/rate/versus']?.get),
    'GET /api/v1/rate/versus must exist and be documented in OpenAPI 3.1.0 spec'
  );

  console.log(
    '  ✅ [17/18] 1-Click Shareable Audit Summary (#60) & GET /api/v1/rate/versus OpenAPI 3.1.0 (#61) passed'
  );

  // 18. Value Efficiency & 2-Year Ownership Calculator (#62) & 1-Click Markdown Audit on /inspect + /merchants/[id] (#63)
  const valueCalcSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductValueCalculator.tsx'
    ),
    'utf8'
  );

  assert.ok(
    valueCalcSrc.includes('estimateResaleRetentionRatio') &&
      smartphoneDetailSrc.includes('ProductValueCalculator') &&
      compareWorkspaceSrc.includes('value_per_point') &&
      compareWorkspaceSrc.includes('daily_cost_2y'),
    'ProductValueCalculator and CompareWorkspace Value Efficiency rows must be wired'
  );

  const merchantShareSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/merchants/MerchantShareAuditButton.tsx'
    ),
    'utf8'
  );

  const merchantPageSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/merchants/[id]/page.tsx'),
    'utf8'
  );

  const inspectWorkspaceSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/inspect/DeepInspectWorkspace.tsx'
    ),
    'utf8'
  );

  assert.ok(
    merchantShareSrc.includes('handleCopyMerchantMarkdown') &&
      merchantPageSrc.includes('MerchantShareAuditButton') &&
      !inspectWorkspaceSrc.includes('handleCopyAuditMarkdown') &&
      inspectWorkspaceSrc.includes('handleCopyReportLink'),
    'MerchantProfilePage retains export while DeepInspectWorkspace keeps copy-link without consumer Markdown export (#5982)'
  );

  console.log(
    '  ✅ [18/19] Value Efficiency & 2-Year Ownership Calculator (#62) & 1-Click Markdown Audit on /inspect + /merchants/[id] (#63) passed'
  );

  // 19. Same-Category 1v1 Matchup Switcher (#65) & Watchlist Portfolio Markdown/CSV Export (#66)
  const matchupSwitcherSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/compare/VersusMatchupSwitcher.tsx'
    ),
    'utf8'
  );

  const versusPageSrcUpdated = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/compare/[versus]/page.tsx'),
    'utf8'
  );

  const watchlistWorkspaceSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/watchlist/WatchlistWorkspace.tsx'
    ),
    'utf8'
  );

  assert.ok(
    matchupSwitcherSrc.includes('getMasterProductCategorySlug') &&
      versusPageSrcUpdated.includes('VersusMatchupSwitcher'),
    'VersusMatchupSwitcher must enforce Same-Category Lock and be rendered on /compare/[versus]'
  );

  assert.ok(
    !watchlistWorkspaceSrc.includes('handleCopyPortfolioMarkdown') &&
      !watchlistWorkspaceSrc.includes('handleDownloadPortfolioCsv') &&
      watchlistWorkspaceSrc.includes('portfolioStats'),
    'WatchlistWorkspace provides Portfolio Value Summary without consumer Markdown/CSV export (#5982)'
  );

  console.log(
    '  ✅ [19/19] Same-Category 1v1 Matchup Switcher (#65) & Watchlist Portfolio Markdown/CSV Export (#66) passed'
  );

  // 20. Leaderboard Export & 1v1 Matchup Picker (#67) + Merchant Seeding Filter & CSV Export (#68)
  const leaderboardExplorerUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/LeaderboardExplorer.tsx'
    ),
    'utf8'
  );

  const merchantExplorerUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/merchants/MerchantDirectoryExplorer.tsx'
    ),
    'utf8'
  );

  assert.ok(
    !leaderboardExplorerUpdated.includes('handleCopyLeaderboardMarkdown') &&
      !leaderboardExplorerUpdated.includes('handleDownloadLeaderboardCsv') &&
      leaderboardExplorerUpdated.includes('leaderboard-1v1-go-btn'),
    'LeaderboardExplorer keeps Interactive 1v1 Matchup Picker without consumer Markdown/CSV export (#5982)'
  );

  assert.ok(
    merchantExplorerUpdated.includes('seedingTier') &&
      merchantExplorerUpdated.includes('buildMerchantsDirectoryMarkdown') &&
      merchantExplorerUpdated.includes('buildMerchantsDirectoryCsv'),
    'MerchantDirectoryExplorer must provide AI Seeding Risk filter and keep Markdown/CSV directory serializers'
  );

  console.log(
    '  ✅ [20/20] Leaderboard Markdown/CSV Export & 1v1 Matchup Picker (#67) + Merchant Seeding Filter & CSV Export (#68) passed'
  );

  // 21. Interactive 10-Platform Offers Explorer (#69) & Category Catalog Toolbar (#70)
  const offersExplorerSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductOffersExplorer.tsx'
    ),
    'utf8'
  );

  const catalogToolbarSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/CategoryCatalogToolbar.tsx'
    ),
    'utf8'
  );

  assert.ok(
    !offersExplorerSrc.includes('handleCopyOffersMarkdown') &&
      !offersExplorerSrc.includes('handleDownloadOffersCsv') &&
      offersExplorerSrc.includes('highTrustOnly'),
    'ProductOffersExplorer keeps platform/Mall/trust filters without consumer Markdown/CSV export (#5982)'
  );

  assert.ok(
    !catalogToolbarSrc.includes('handleCopyCatalogMarkdown') &&
      !catalogToolbarSrc.includes('handleDownloadCatalogCsv') &&
      catalogToolbarSrc.includes('catalog-1v1-go-btn'),
    'CategoryCatalogToolbar keeps Same-Category 1v1 Matchup Picker without consumer Markdown/CSV export (#5982)'
  );

  console.log(
    '  ✅ [21/21] 10-Platform Offers Explorer (#69) & Category Catalog 1v1 Picker + CSV Export (#70) passed'
  );

  // 22. JReviews Audit Export (#71) & 60-Day Price History Markdown/CSV Export (#72)
  const jreviewsSrcUpdated = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/reviews/JReviewsSection.tsx'),
    'utf8'
  );

  const priceHistorySrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/price-history/PriceHistorySection.tsx'
    ),
    'utf8'
  );

  assert.equal(
    jreviewsSrcUpdated.includes('ExportMenu'),
    false,
    'JReviewsSection must omit consumer ExportMenu (#5981)'
  );
  assert.ok(
    jreviewsSrcUpdated.includes('export function buildJReviewsMarkdown'),
    'JReviewsSection keeps exported buildJReviewsMarkdown helper intact'
  );

  assert.equal(
    priceHistorySrcUpdated.includes('ExportMenu'),
    false,
    'PriceHistorySection must omit consumer ExportMenu (#5981)'
  );
  assert.ok(
    priceHistorySrcUpdated.includes(
      'export function buildPriceHistoryMarkdown'
    ),
    'PriceHistorySection keeps exported buildPriceHistoryMarkdown helper intact'
  );

  console.log(
    '  ✅ [22/22] JReviews Audit Export (#71) & 60-Day Price History Markdown/CSV Export (#72) passed'
  );

  // 23. API Playground Python/JSON Export (#73) & 10-Group Specs Markdown/JSON Export (#74)
  const apiPlaygroundSrcUpdated = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/developers/ApiPlaygroundClient.tsx'
    ),
    'utf8'
  );

  const specsExportToolbarSrc = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/components/leaderboard/ProductSpecsExportToolbar.tsx'
    ),
    'utf8'
  );

  assert.ok(
    apiPlaygroundSrcUpdated.includes('pythonSnippet') &&
      apiPlaygroundSrcUpdated.includes('handleCopyResponseJson') &&
      apiPlaygroundSrcUpdated.includes('handleDownloadResponseJson'),
    'ApiPlaygroundClient must provide cURL/TS/Python snippets and 1-Click JSON response copy/download'
  );

  assert.ok(
    !specsExportToolbarSrc.includes('handleCopySpecsMarkdown') &&
      !specsExportToolbarSrc.includes('handleDownloadSpecsJson'),
    'ProductSpecsExportToolbar omits consumer Markdown and JSON export (#5982)'
  );

  console.log(
    '  ✅ [23/23] API Playground Python/JSON Export (#73) & 10-Group Specs Markdown/JSON Export (#74) passed'
  );

  console.log('🎉 Core Architecture suite passed: sections 1 to 23');
}

runPart01();
