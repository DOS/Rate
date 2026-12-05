import assert from 'node:assert/strict';
import { LLM_REVIEW_SUMMARY_PREFIX } from '@repo/shared-data/rules';
import {
  getMasterProductCategorySlug,
  getMasterProductHref,
} from '../../../lib/rate-api';
import {
  extractKeywordFromProductUrl,
  lookupExtensionProduct,
} from '../extension';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 60 to 66 of the former core-rate-architecture.test.ts, from "Complete behavioral NextRequest -> NextResponse coverage for all remai" to "Platform Stats Head Counts, Category Slug Stamping, Leaderboard Radar ".
async function runPart04() {
  console.log('🧪 Rate.vn Core Architecture suite: sections 60 to 66');
  await installCssStub();

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const { NextRequest } =
    require('next/server') as typeof import('next/server');

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  // /api/health reads the database (#829): stub PostgREST and the public env.
  const healthMod = require('../../health') as typeof import('../../health');

  const rateApiMod829 =
    require('../../../lib/rate-api') as typeof import('../../../lib/rate-api');

  const withHealthDatabase = async <T>(
    respond: (url: string, init?: RequestInit) => Promise<Response>,
    run: () => Promise<T>
  ): Promise<T> => {
    const urlEnv = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');
    const anonEnv = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');
    const prevUrl = process.env[urlEnv];
    const prevAnon = process.env[anonEnv];
    const prevFetch = globalThis.fetch;
    process.env[urlEnv] = prevUrl || 'https://stub.supabase.test';
    process.env[anonEnv] = prevAnon || 'stub-public-token';
    healthMod.resetHealthCacheForTests();
    // The client is cached; it must not outlive the stub env and point later
    // guards at the stub host.
    rateApiMod829.resetRateClientForTests();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      respond(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
        init
      )) as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env[urlEnv];
      else process.env[urlEnv] = prevUrl;
      if (prevAnon === undefined) delete process.env[anonEnv];
      else process.env[anonEnv] = prevAnon;
      healthMod.resetHealthCacheForTests();
      rateApiMod829.resetRateClientForTests();
    }
  };

  const healthyDatabase = async () =>
    new Response('[{"id":"cat-1"}]', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  const compareRoute =
    require('../../../app/api/v1/rate/compare/route') as typeof import('../../../app/api/v1/rate/compare/route');

  const inspectRoute =
    require('../../../app/api/v1/rate/inspect/route') as typeof import('../../../app/api/v1/rate/inspect/route');

  // 60. Complete behavioral NextRequest -> NextResponse coverage for all remaining REST API v1 routes (#187 - Audit T1)
  const healthRoute60 = await import('../../../app/api/health/route');

  const openApiRoute = await import('../../../app/api/v1/rate/openapi/route');

  const openApiJsonRoute =
    await import('../../../app/api/v1/rate/openapi.json/route');

  const productsRoute = await import('../../../app/api/v1/rate/products/route');

  const productDetailRoute =
    await import('../../../app/api/v1/rate/products/[slug]/route');

  const dealsRoute = await import('../../../app/api/v1/rate/deals/route');

  const leaderboardRoute =
    await import('../../../app/api/v1/rate/leaderboard/route');

  const merchantsRoute =
    await import('../../../app/api/v1/rate/merchants/route');

  const merchantDetailRoute =
    await import('../../../app/api/v1/rate/merchants/[id]/route');

  const statsRoute = await import('../../../app/api/v1/rate/stats/route');

  // 60.1 /api/health
  const healthRes60 = await withHealthDatabase(healthyDatabase, () =>
    healthRoute60.GET()
  );

  assert.equal(healthRes60.status, 200);

  assert.equal(healthRes60.headers.get('Cache-Control'), 'no-store, max-age=0');

  const healthBody60 = (await healthRes60.json()) as {
    status: string;
    service: string;
    commit: string | null;
  };

  assert.equal(healthBody60.status, 'ok');

  assert.equal(healthBody60.service, 'rate-web');

  // The deployed commit, for scripts/ops/verify-live.mjs (DOS/Rate#865).
  assert.equal(healthBody60.commit, process.env.VERCEL_GIT_COMMIT_SHA || null);

  // 60.2 /api/v1/rate/openapi & /api/v1/rate/openapi.json
  const openApiOpt = await openApiRoute.OPTIONS();

  assert.equal(openApiOpt.status, 204);

  const openApiGet = await openApiRoute.GET(
    new Request('https://rate.vn/api/v1/rate/openapi')
  );

  assert.equal(openApiGet.status, 200);

  const openApiDoc = (await openApiGet.json()) as {
    openapi: string;
    servers: Array<{ url: string }>;
  };

  assert.equal(openApiDoc.openapi, '3.1.0');

  assert.equal(openApiDoc.servers[0]?.url, 'https://rate.vn');

  const openApiJsonOpt = await openApiJsonRoute.OPTIONS();

  assert.equal(openApiJsonOpt.status, 204);

  const openApiJsonGet = await openApiJsonRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
  );

  assert.equal(openApiJsonGet.status, 200);

  // 60.3 /api/v1/rate/products & /api/v1/rate/products/[slug]
  const productsOpt = await productsRoute.OPTIONS();

  assert.equal(productsOpt.status, 204);

  const productsGet = await productsRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/products?category=smartphones&limit=5&ram=8,12&has5g=true'
    )
  );

  assert.ok([200, 500].includes(productsGet.status));

  const productsBody = (await productsGet.json()) as {
    ok: boolean;
    error?: string;
    count?: number;
  };

  if (productsGet.status === 200) {
    assert.equal(productsBody.ok, true);
    assert.equal(typeof productsBody.count, 'number');
  } else {
    assert.equal(productsBody.ok, false);
    assert.ok(!/PGRST|relation|schema/i.test(productsBody.error ?? ''));
  }

  const prodDetailOpt = await productDetailRoute.OPTIONS();

  assert.equal(prodDetailOpt.status, 204);

  const prodDetailBadSlug = await productDetailRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/products/bad'),
    { params: Promise.resolve({ slug: '../etc/passwd' }) }
  );

  assert.equal(prodDetailBadSlug.status, 400);

  const prodDetailMissing = await productDetailRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/products/non-existent-device-slug-2099'
    ),
    { params: Promise.resolve({ slug: 'non-existent-device-slug-2099' }) }
  );

  assert.ok([404, 500].includes(prodDetailMissing.status));

  // 60.4 /api/v1/rate/deals, /api/v1/rate/leaderboard, /api/v1/rate/stats
  const dealsOpt = await dealsRoute.OPTIONS();

  assert.equal(dealsOpt.status, 204);

  const dealsGet = await dealsRoute.GET(
    new Request(
      'https://rate.vn/api/v1/rate/deals?category=smartphones&limit=4'
    )
  );

  assert.ok([200, 500].includes(dealsGet.status));

  const leaderboardGet = await leaderboardRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&criterion=overall&limit=5'
    )
  );

  assert.ok([200, 500].includes(leaderboardGet.status));

  const statsGet = await statsRoute.GET();

  assert.ok([200, 500].includes(statsGet.status));

  // 60.5 /api/v1/rate/merchants & /api/v1/rate/merchants/[id]
  const merchantsOpt = await merchantsRoute.OPTIONS();

  assert.equal(merchantsOpt.status, 204);

  const merchantsGet = await merchantsRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/merchants?platform=shopee&official=1&min_trust=70&limit=10'
    )
  );

  assert.ok([200, 500].includes(merchantsGet.status));

  const merchDetailOpt = await merchantDetailRoute.OPTIONS();

  assert.equal(merchDetailOpt.status, 204);

  const merchDetailBadId = await merchantDetailRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/merchants/bad'),
    { params: Promise.resolve({ id: 'invalid/id with spaces' }) }
  );

  assert.equal(merchDetailBadId.status, 400);

  const merchDetailMissing = await merchantDetailRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/merchants/non-existent-merchant-999999'
    ),
    { params: Promise.resolve({ id: 'non-existent-merchant-999999' }) }
  );

  assert.ok([404, 500].includes(merchDetailMissing.status));

  console.log(
    '  ✅ [60/60] Complete behavioral NextRequest->NextResponse test coverage across all REST API v1 routes (#187) passed'
  );

  // 61. Dedicated backfill-specs CLI with --apply guard & migration security audit (#188 - Audit T2, C9)
  const importerBackfillPath = path.join(
    repoRoot,
    'apps',
    'importer',
    'src',
    'shopee',
    'jobs',
    'backfill-specs.ts'
  );

  const importerTestEnricherPath = path.join(
    repoRoot,
    'apps',
    'importer',
    'src',
    'shopee',
    'test-ai-enricher.ts'
  );

  assert.equal(
    fs.existsSync(importerBackfillPath),
    true,
    'apps/importer/src/shopee/jobs/backfill-specs.ts must exist (Audit T2)'
  );

  const backfillSource = fs.readFileSync(importerBackfillPath, 'utf8');

  assert.ok(
    backfillSource.includes('const apply = options.apply === true;'),
    'backfill-specs.ts must default to dry-run (apply = false) unless --apply is passed'
  );

  assert.ok(
    backfillSource.includes('export async function runMasterSpecsBackfill') &&
      backfillSource.includes('export async function auditMasterSpecs'),
    'backfill-specs.ts must export runMasterSpecsBackfill and auditMasterSpecs'
  );

  const testEnricherSource = fs.readFileSync(importerTestEnricherPath, 'utf8');

  assert.ok(
    !testEnricherSource.includes(".from('master_products')") &&
      !testEnricherSource.includes('.insert(') &&
      !testEnricherSource.includes('.update('),
    'test-ai-enricher.ts must not contain direct master_products DB mutations (Audit T2)'
  );

  assert.ok(
    testEnricherSource.includes('./jobs/backfill-specs.js'),
    'test-ai-enricher.ts must delegate --backfill and --audit-only to ./jobs/backfill-specs.js'
  );

  // Verify reference migrations in supabase/migrations/ enforce Audit C9, T3, T4, T6, T7, T8
  const migrationsDir = path.join(repoRoot, 'supabase', 'migrations');

  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  assert.ok(
    migrationFiles.length >= 11,
    `Expected at least 11 reference migrations in supabase/migrations/, found ${migrationFiles.length}`
  );

  const combinedMigrationsSql = migrationFiles
    .map((f) => fs.readFileSync(path.join(migrationsDir, f), 'utf8'))
    .join('\n');

  assert.ok(
    combinedMigrationsSql.includes(
      'REVOKE SELECT ON rate.merchants FROM anon, authenticated'
    ),
    'Migrations must revoke table-wide SELECT on rate.merchants from anon and authenticated (Audit C9)'
  );

  assert.ok(
    combinedMigrationsSql.includes('SET search_path = rate, public, pg_temp') ||
      combinedMigrationsSql.includes('SET search_path = rate, pg_temp'),
    'SECURITY DEFINER functions must pin search_path'
  );

  assert.ok(
    combinedMigrationsSql.includes('refresh_master_market_stats'),
    'Migrations must define canonical refresh_master_market_stats RPC (Audit C5)'
  );

  assert.ok(
    combinedMigrationsSql.includes('search_master_products') &&
      combinedMigrationsSql.includes('get_category_brand_facets'),
    'Migrations must define search_master_products and get_category_brand_facets RPCs (Audit C1)'
  );

  console.log(
    '  ✅ [61/62] Dedicated backfill-specs CLI (--apply guard) & reference migration security audit (#188) passed'
  );

  // 62. Full next-intl Multilingual Parity (vi/en/cs) across all 15 namespaces (#241, #266, #272)
  const viJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'apps/web/locales/vi.json'), 'utf8')
  ) as Record<string, unknown>;

  const enJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'apps/web/locales/en.json'), 'utf8')
  ) as Record<string, unknown>;

  const csJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'apps/web/locales/cs.json'), 'utf8')
  ) as Record<string, unknown>;

  function collectLeafPaths(obj: unknown, prefix = ''): string[] {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return [prefix];
    }
    const paths: string[] = [];
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      paths.push(...collectLeafPaths(v, next));
    }
    return paths.sort();
  }

  const viPaths = collectLeafPaths(viJson);

  const enPaths = collectLeafPaths(enJson);

  const csPaths = collectLeafPaths(csJson);

  assert.deepEqual(
    enPaths,
    viPaths,
    'en.json leaf keys must match vi.json 100% across all namespaces (#241, #266, #272)'
  );

  assert.deepEqual(
    csPaths,
    viPaths,
    'cs.json leaf keys must match vi.json 100% across all namespaces (#241, #266, #272)'
  );

  assert.ok(
    viPaths.length >= 1550,
    `Expected at least 1,550 localized leaf keys per locale, found ${viPaths.length}`
  );

  for (const requiredNamespace of [
    'rate',
    'errors',
    'compare',
    'leaderboard',
    'reviews',
    'watchlist',
    'deals',
    'inspect',
    'merchants',
    'productDetail',
    'homePage',
    'developers',
    'staticPages',
    'catalog',
    'heroSearch',
    'authPortal',
  ]) {
    assert.ok(
      requiredNamespace in viJson &&
        requiredNamespace in enJson &&
        requiredNamespace in csJson,
      `Locale catalogs must include namespace "${requiredNamespace}" in vi, en, and cs`
    );
  }

  for (const localeFile of [
    'apps/web/locales/vi.json',
    'apps/web/locales/en.json',
    'apps/web/locales/cs.json',
  ]) {
    const rawLocaleText = fs.readFileSync(
      path.join(repoRoot, localeFile),
      'utf8'
    );
    assert.ok(
      !rawLocaleText.includes('??'),
      `${localeFile} must not contain '??' UTF-8 encoding corruption`
    );
  }

  console.log(
    `  ✅ [62/63] Full next-intl Multilingual Parity (${viPaths.length} keys x 3 locales vi/en/cs across 16 namespaces) (#241, #266, #272, #279) passed`
  );

  // 63. Retirement of getRateCopy & Localization of Navbar, Footer, RadarBadge, and GlobalError (#279)
  const rateI18nSource = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/lib/rate-i18n.ts'),
    'utf8'
  );

  assert.ok(
    !rateI18nSource.includes('getRateCopy') &&
      !rateI18nSource.includes('RateLocaleCopy'),
    'rate-i18n.ts must retire legacy getRateCopy and RateLocaleCopy (#279)'
  );

  const navbarSource = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/[locale]/components/navbar/NavbarDarkDynamic.tsx'
    ),
    'utf8'
  );

  const footerDynamicSource = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/[locale]/components/footer/FooterDynamic.tsx'
    ),
    'utf8'
  );

  const footerTopSource = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/components/footer-top.tsx'),
    'utf8'
  );

  const radarBadgeSource = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/radar/RadarBadge.tsx'),
    'utf8'
  );

  const globalErrorSource = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/global-error.tsx'),
    'utf8'
  );

  assert.ok(
    navbarSource.includes("useTranslations('rate.nav')") &&
      !navbarSource.includes('getRateCopy'),
    'NavbarDarkDynamic.tsx must use useTranslations("rate.nav") (#279)'
  );

  assert.ok(
    footerDynamicSource.includes("namespace: 'rate.footer'") &&
      !footerDynamicSource.includes('getRateCopy'),
    'FooterDynamic.tsx must use getTranslations("rate.footer") (#279)'
  );

  assert.ok(
    footerTopSource.includes("namespace: 'rate.footer'") &&
      footerTopSource.includes("tFooter('bannerInspectCta')") &&
      !footerTopSource.includes('getRateCopy'),
    'footer-top.tsx must use getTranslations("rate.footer") and bannerInspectCta (#279)'
  );

  assert.ok(
    radarBadgeSource.includes("useTranslations('deals')"),
    'RadarBadge.tsx must localize badges via useTranslations("deals") (#279)'
  );

  assert.ok(
    globalErrorSource.includes('GLOBAL_ERROR_CATALOG') &&
      globalErrorSource.includes('detectBrowserLocale'),
    'global-error.tsx must localize recovery UI across vi/en/cs (#279)'
  );

  console.log(
    '  ✅ [63/64] Retirement of getRateCopy & Localization of Navbar, Footer, RadarBadge, and GlobalError (#279) passed'
  );

  // 64. Issue #344: RateDataUnavailableError propagation on DB failures, RPC image normalization & >150 IN-filter chunking
  const {
    RateDataUnavailableError,
    getCategoryDirectoryFacets,
    getMasterProducts: getMasterProductsRaw,
    getMasterProductOffers,
    getMasterProductOffersBatch,
    getMasterProductReviews,
    getMasterProductReviewSummary,
    getMasterProductPriceHistory,
    inspectProductOrShopUrl,
  } = await import('../../../lib/rate-api');

  const origFetch344 = globalThis.fetch;

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  try {
    const jsonResp344 = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    // 64.1 getCategoryDirectoryFacets throws RateDataUnavailableError when categories or fallback master_products fails
    globalThis.fetch = (async () =>
      jsonResp344(500, {
        message: 'simulated categories failure',
      })) as typeof fetch;
    await assert.rejects(
      () => getCategoryDirectoryFacets('smartphones'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rest/v1/categories')) {
        return jsonResp344(200, [
          {
            id: 'cat-smartphones',
            parent_id: null,
            name: 'Smartphones',
            slug: 'smartphones',
            icon: null,
            display_order: 1,
          },
        ]);
      }
      return jsonResp344(500, { message: 'simulated facets fallback failure' });
    }) as typeof fetch;
    await assert.rejects(
      () => getCategoryDirectoryFacets('smartphones'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    // 64.2 getMasterProducts throws RateDataUnavailableError on category lookup failure & normalizes search_master_products RPC rows
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rest/v1/categories')) {
        return jsonResp344(500, { message: 'simulated category slug failure' });
      }
      return jsonResp344(200, []);
    }) as typeof fetch;
    await assert.rejects(
      () => getMasterProductsRaw({ categorySlug: 'smartphones' }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rest/v1/rpc/search_master_products')) {
        return jsonResp344(200, [
          {
            id: 'master-16pm',
            slug: 'apple-iphone-16-pro-max-256gb',
            name: 'Apple iPhone 16 Pro Max 256GB',
            brand: 'Apple',
            model: 'iPhone 16 Pro Max',
            model_key: 'apple-iphone-16-pro-max-256gb',
            images: ['https://broken.example.com/404.jpg'],
            specifications: {},
            key_specs: {},
            min_price: 28990000,
            max_price: 30990000,
            merchant_count: 3,
            total_reviews: 10,
            average_rating: 4.8,
            status: 'published',
          },
        ]);
      }
      return jsonResp344(200, []);
    }) as typeof fetch;
    const rpcProducts344 = await getMasterProductsRaw({ categorySlug: 'all' });
    assert.equal(rpcProducts344.length, 1);
    assert.equal(
      rpcProducts344[0]?.images?.[0],
      '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
      'search_master_products RPC rows must be normalized via normalizeMasterProductRow (#344)'
    );

    // 64.2b The master_products fallback (RPC down) applies JS-only filters
    // before paging: a search match outside the first SQL page is still found
    // (#482).
    const fallbackRows482 = Array.from({ length: 150 }, (_, idx) => ({
      id: `fb-${String(idx).padStart(3, '0')}`,
      slug: `fallback-${idx}`,
      name: idx === 120 ? 'Needle Phone X' : `Filler Phone ${idx}`,
      brand: 'E2E',
      model: `M${idx}`,
      model_key: `e2e_m${idx}`,
      category_id: 'cat-smartphones',
      status: 'published',
      metadata: { category_slug: 'smartphones' },
    }));
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rest/v1/categories')) {
        return jsonResp344(200, [
          {
            id: 'cat-smartphones',
            parent_id: null,
            name: 'Smartphones',
            slug: 'smartphones',
            icon: null,
            display_order: 1,
          },
        ]);
      }
      if (url.includes('/rest/v1/rpc/')) {
        return jsonResp344(500, { message: 'simulated RPC outage' });
      }
      if (url.includes('/rest/v1/master_products')) {
        const params = new URL(url).searchParams;
        const offset = Number(params.get('offset') ?? 0);
        const limit = Number(params.get('limit') ?? fallbackRows482.length);
        return jsonResp344(200, fallbackRows482.slice(offset, offset + limit));
      }
      return jsonResp344(200, []);
    }) as typeof fetch;
    const needle482 = await getMasterProductsRaw({
      categorySlug: 'smartphones',
      search: 'needle',
      limit: 48,
    });
    assert.deepEqual(
      needle482.map((p) => p.slug),
      ['fallback-120'],
      'fallback must search the whole category, not only its first SQL page (#482)'
    );

    // 64.3 getMasterProductOffers & getMasterProductOffersBatch throw RateDataUnavailableError when both view and products fallback fail
    globalThis.fetch = (async () =>
      jsonResp344(500, {
        message: 'simulated offers failure',
      })) as typeof fetch;
    await assert.rejects(
      () => getMasterProductOffers('master-16pm'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    await assert.rejects(
      () => getMasterProductOffersBatch(['master-16pm']),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    // 64.3b A paged read against a server that ignores .range() stops with
    // RateDataUnavailableError instead of looping until memory runs out (#485).
    let ignoredRangeCalls485 = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rest/v1/products')) {
        ignoredRangeCalls485 += 1;
        return jsonResp344(200, [{ id: 'same-row' }]);
      }
      return jsonResp344(200, []);
    }) as typeof fetch;
    await assert.rejects(
      () => getMasterProductReviews('master-ignores-range'),
      (err: unknown) =>
        err instanceof RateDataUnavailableError &&
        /exceeded 500 pages/.test(String((err as Error).message))
    );
    // 500 pages are allowed; the 501st non-empty one ends the read.
    assert.equal(ignoredRangeCalls485, 501);

    // 64.4 Chunking (>150 productIds) and RateDataUnavailableError in getMasterProductReviews, getMasterProductReviewSummary, and getMasterProductPriceHistory
    const manyListingRows344 = Array.from({ length: 160 }, (_, idx) => ({
      id: `prod-${idx + 1}`,
    }));
    let reviewChunksCalled = 0;
    let analysisChunksCalled = 0;
    let priceHistoryChunksCalled = 0;
    let priceExtremeChunksCalled = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rest/v1/products')) {
        // Honour .range() (offset/limit) like PostgREST: the listing-id read
        // pages until it gets an empty page (#453).
        const params = new URL(url).searchParams;
        const offset = Number(params.get('offset') ?? 0);
        const limit = Number(params.get('limit') ?? manyListingRows344.length);
        return jsonResp344(
          200,
          manyListingRows344.slice(offset, offset + limit)
        );
      }
      if (url.includes('/rest/v1/reviews')) {
        reviewChunksCalled += 1;
        return jsonResp344(200, [
          {
            id: `rev-chunk-${reviewChunksCalled}`,
            author_name: 'Buyer',
            rating_star: 5,
            comment: 'Great display and battery life',
            created_at:
              reviewChunksCalled === 1
                ? '2026-10-17T10:00:00Z'
                : '2026-10-18T10:00:00Z',
            reviewer_type: 'user',
            upvotes: 2,
            downvotes: 0,
            report_count: 0,
            review_flags: {
              verdict: 'authentic',
              flag_category: 'authentic',
              include_in_rating: true,
            },
          },
        ]);
      }
      if (url.includes('/rest/v1/review_analysis')) {
        analysisChunksCalled += 1;
        return jsonResp344(200, [
          {
            total_reviews_analyzed: 10,
            authenticity_score: 92,
            ai_summary: `Summary from chunk ${analysisChunksCalled}`,
            pros: [`Pro ${analysisChunksCalled}`],
            cons: [`Con ${analysisChunksCalled}`],
            analyzed_at:
              analysisChunksCalled === 1
                ? '2026-10-17T10:00:00Z'
                : '2026-10-18T10:00:00Z',
          },
        ]);
      }
      if (
        url.includes('/rest/v1/price_history') &&
        /[?&]order=price./.test(url)
      ) {
        // All-time low/high reads (#464): one cheapest and one dearest row
        // per chunk.
        priceExtremeChunksCalled += 1;
        return jsonResp344(200, []);
      }
      if (url.includes('/rest/v1/price_history')) {
        priceHistoryChunksCalled += 1;
        return jsonResp344(200, [
          {
            id: priceHistoryChunksCalled,
            product_id: `prod-${priceHistoryChunksCalled === 1 ? 1 : 155}`,
            price: 27990000,
            price_original: 29990000,
            recorded_at:
              priceHistoryChunksCalled === 1
                ? '2026-10-17T10:00:00Z'
                : '2026-10-18T10:00:00Z',
            source: 'crawler',
          },
        ]);
      }
      return jsonResp344(200, []);
    }) as typeof fetch;

    const chunkedReviews344 = await getMasterProductReviews('master-16pm');
    assert.equal(
      reviewChunksCalled,
      2,
      'getMasterProductReviews must chunk 160 productIds into 2 requests of <=150 IDs (#344)'
    );
    assert.equal(chunkedReviews344.length, 2);
    assert.equal(chunkedReviews344[0]?.id, 'rev-chunk-2');

    const chunkedSummary344 = await getMasterProductReviewSummary(
      'master-16pm',
      chunkedReviews344
    );
    assert.equal(
      analysisChunksCalled,
      2,
      'getMasterProductReviewSummary must chunk 160 productIds into 2 requests of <=150 IDs (#344)'
    );
    // Free text is shown with the one-listing scope (DOS/Rate#1244).
    assert.equal(
      chunkedSummary344.ai_summary,
      `${LLM_REVIEW_SUMMARY_PREFIX}Summary from chunk 2`
    );
    assert.deepEqual(chunkedSummary344.pros, ['Pro 2', 'Pro 1']);

    const mockOffers344 = manyListingRows344.map((r, idx) => ({
      id: r.id,
      platform: 'shopee',
      title: `Listing ${idx + 1}`,
      price_current: 27990000,
      price_original: 29990000,
      stock: 10,
      rating_star: 4.9,
      rating_count: 20,
      url: `https://shopee.vn/i.1.${idx + 1}`,
      merchant: {
        id: 'merch-1',
        name: 'Official Store',
        platform: 'shopee',
        is_official: true,
        rating_star: 4.9,
        follower_count: 1000,
        location: 'VN',
        risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: null,
      },
    }));
    const chunkedPriceHistory344 = await getMasterProductPriceHistory(
      'master-16pm',
      mockOffers344
    );
    assert.equal(
      priceHistoryChunksCalled,
      2,
      'getMasterProductPriceHistory must chunk 160 productIds into 2 requests of <=150 IDs (#344)'
    );
    assert.equal(
      priceExtremeChunksCalled,
      4,
      'getMasterProductPriceHistory must read the all-time low and high per chunk (#464)'
    );
    const crawlerPoints344 = chunkedPriceHistory344.points.filter(
      (p) => p.source === 'crawler'
    );
    assert.equal(crawlerPoints344.length, 2);
    assert.equal(crawlerPoints344[0]?.product_id, 'prod-1');
    assert.equal(crawlerPoints344[1]?.product_id, 'prod-155');

    // 64.5 inspectProductOrShopUrl throws RateDataUnavailableError on DB failure
    globalThis.fetch = (async () =>
      jsonResp344(500, {
        message: 'simulated inspect DB failure',
      })) as typeof fetch;
    await assert.rejects(
      () => inspectProductOrShopUrl('https://shopee.vn/i.88201679.24871920101'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
  } finally {
    globalThis.fetch = origFetch344;
  }

  console.log(
    '  ✅ [64/65] RateDataUnavailableError propagation, RPC row image normalization & >150 IN-filter chunking (#344) passed'
  );

  // 65. Issue #345: REST API v1 CORS headers, exact batch deal_radar on GET /api/v1/rate/products, and extension lookup URL/externalId resolution
  assert.equal(
    extractKeywordFromProductUrl(
      'https://shopee.vn/Apple-iPhone-16-Pro-Max-256GB-i.88201679.24871920101?sp_atk=abc'
    ),
    'Apple iPhone 16 Pro Max 256GB'
  );

  assert.equal(
    extractKeywordFromProductUrl(
      'https://www.lazada.vn/products/samsung-galaxy-s25-ultra-256gb-i2123456-s9876543.html'
    ),
    'samsung galaxy s25 ultra 256gb'
  );

  assert.equal(
    extractKeywordFromProductUrl(
      'https://cellphones.com.vn/iphone-16-pro-max.html'
    ),
    'iphone 16 pro max'
  );

  assert.equal(
    extractKeywordFromProductUrl('https://shopee.vn/i.88201679.24871920101'),
    ''
  );

  const inspectOptRes345 = await inspectRoute.OPTIONS();

  assert.equal(inspectOptRes345.status, 204);

  assert.equal(
    inspectOptRes345.headers.get('access-control-allow-origin'),
    '*',
    'OPTIONS /api/v1/rate/inspect must include Access-Control-Allow-Origin: * (#345)'
  );

  const lookupRoute345 = await import('../../../app/api/v1/rate/lookup/route');

  const lookupOptRes345 = await lookupRoute345.OPTIONS();

  assert.equal(lookupOptRes345.status, 204);

  assert.equal(
    lookupOptRes345.headers.get('access-control-allow-origin'),
    '*',
    'OPTIONS /api/v1/rate/lookup must include Access-Control-Allow-Origin: * (#345)'
  );

  const lookup400Res345 = await lookupRoute345.GET(
    new NextRequest('https://rate.vn/api/v1/rate/lookup?url=')
  );

  assert.equal(lookup400Res345.status, 400);

  assert.equal(
    lookup400Res345.headers.get('access-control-allow-origin'),
    '*',
    'GET /api/v1/rate/lookup 400 response must include Access-Control-Allow-Origin: * (#345)'
  );

  const inspect400Res345 = await inspectRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/inspect?q=')
  );

  assert.equal(inspect400Res345.status, 400);

  assert.equal(
    inspect400Res345.headers.get('access-control-allow-origin'),
    '*',
    'GET /api/v1/rate/inspect 400 response must include Access-Control-Allow-Origin: * (#345)'
  );

  const compare400Res345 = await compareRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/compare?slugs=')
  );

  assert.equal(compare400Res345.status, 400);

  assert.equal(
    compare400Res345.headers.get('access-control-allow-origin'),
    '*',
    'GET /api/v1/rate/compare 400 response must include Access-Control-Allow-Origin: * (#345)'
  );

  const productSlugRoute345 =
    await import('../../../app/api/v1/rate/products/[slug]/route');

  const slug400Res345 = await productSlugRoute345.GET(
    new NextRequest('https://rate.vn/api/v1/rate/products/INVALID SLUG!'),
    { params: Promise.resolve({ slug: 'INVALID SLUG!' }) }
  );

  assert.equal(slug400Res345.status, 400);

  assert.equal(
    slug400Res345.headers.get('access-control-allow-origin'),
    '*',
    'GET /api/v1/rate/products/[slug] 400 response must include Access-Control-Allow-Origin: * (#345)'
  );

  const origFetch345 = globalThis.fetch;

  try {
    // 65.1 GET /api/v1/rate/products computes deal_radar via exact batch offers & includes CORS headers
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes('/rest/v1/master_products')) {
        return new Response(
          JSON.stringify([
            {
              id: 'master-radar-345',
              slug: 'apple-iphone-16-pro-max-256gb',
              name: 'Apple iPhone 16 Pro Max 256GB',
              brand: 'Apple',
              model: 'iPhone 16 Pro Max',
              storage_gb: 256,
              ram_gb: 8,
              thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
              images: ['/img/devices/apple-iphone-16-pro-max-256gb.jpg'],
              key_specs: {},
              specifications: {},
              min_price: 27990000,
              max_price: 34990000,
              avg_rating: 9.4,
              user_rating_avg: 9.3,
              user_rating_count: 120,
              editor_rating: 9.5,
              total_reviews: 120,
              total_sold: 500,
              offer_count: 2,
              category_id: 'cat-smartphones',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/products')) {
        return new Response(
          JSON.stringify([
            {
              id: 'offer-fake-345',
              cluster_id: 'master-radar-345',
              platform: 'shopee',
              title: 'Apple iPhone 16 Pro Max 256GB',
              price_current: 31500000,
              price_original: 45990000,
              stock: 5,
              rating_star: 4.8,
              rating_count: 50,
              url: 'https://shopee.vn/i.88201679.24871920101',
              merchant_id: 'merch-345',
            },
            {
              id: 'offer-fair-345',
              cluster_id: 'master-radar-345',
              platform: 'lazada',
              title: 'Apple iPhone 16 Pro Max 256GB',
              price_current: 28990000,
              price_original: 29990000,
              stock: 10,
              rating_star: 4.9,
              rating_count: 80,
              url: 'https://www.lazada.vn/products/i2123456-s9876543.html',
              merchant_id: 'merch-345',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/merchants')) {
        return new Response(
          JSON.stringify([
            {
              id: 'merch-345',
              name: 'Apple Flagship Store',
              platform: 'shopee',
              is_official: true,
              rating_star: 4.9,
              follower_count: 500000,
              location: 'TP. Hồ Chí Minh',
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: null,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const prodRes345 = await productsRoute.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/products?limit=5&sort=invalid_sort_param'
      )
    );
    assert.equal(prodRes345.status, 200);
    assert.equal(
      prodRes345.headers.get('access-control-allow-origin'),
      '*',
      'GET /api/v1/rate/products 200 response must include Access-Control-Allow-Origin: * (#345)'
    );
    const prodBody345 = (await prodRes345.json()) as {
      ok: boolean;
      data: Array<{ slug: string; deal_radar: { status: string } | null }>;
    };
    assert.equal(prodBody345.ok, true);
    assert.ok(
      prodBody345.data[0]?.deal_radar !== null,
      'GET /api/v1/rate/products must compute deal_radar directly for returned page items (#345)'
    );

    // 65.2 lookupExtensionProduct resolves externalId-only via products.platform_item_id -> master_products
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (
        url.includes('/rest/v1/products') &&
        url.includes('platform_item_id=in.')
      ) {
        return new Response(
          JSON.stringify([
            {
              cluster_id: 'master-ext-345',
              platform_item_id: '88201679_24871920101',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (
        url.includes('/rest/v1/master_products') &&
        url.includes('id=eq.master-ext-345')
      ) {
        return new Response(
          JSON.stringify({
            id: 'master-ext-345',
            slug: 'apple-iphone-16-pro-max-256gb',
            name: 'Apple iPhone 16 Pro Max 256GB',
            brand: 'Apple',
            model: 'iPhone 16 Pro Max',
            storage_gb: 256,
            ram_gb: 8,
            thumbnail: 'https://broken.example/img.jpg',
            images: [],
            key_specs: {},
            specifications: {},
            min_price: 28990000,
            max_price: 32990000,
            avg_rating: 9.4,
            user_rating_avg: 9.3,
            user_rating_count: 100,
            editor_rating: 9.5,
            total_reviews: 100,
            total_sold: 400,
            offer_count: 1,
            category_id: 'cat-smartphones',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (
        url.includes('/rest/v1/products') &&
        url.includes('cluster_id=eq.master-ext-345')
      ) {
        return new Response(
          JSON.stringify([
            {
              id: 'offer-ext-345',
              cluster_id: 'master-ext-345',
              platform: 'shopee',
              title: 'Apple iPhone 16 Pro Max 256GB',
              price_current: 28990000,
              price_original: 30990000,
              stock: 8,
              rating_star: 4.9,
              rating_count: 100,
              url: 'https://shopee.vn/i.88201679.24871920101',
              merchant_id: null,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const extByIdResult = await lookupExtensionProduct({
      platform: 'shopee',
      externalId: '88201679_24871920101',
      mode: 'pill',
    });
    assert.equal(
      extByIdResult.matchStatus,
      'exact_listing',
      'lookupExtensionProduct with externalId-only must resolve exact_listing via products.platform_item_id (#345)'
    );
    assert.equal(
      extByIdResult.masterProduct?.slug,
      'apple-iphone-16-pro-max-256gb'
    );
    assert.equal(
      extByIdResult.masterProduct?.thumbnail,
      '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
      'lookupExtensionProduct must normalize master_products row thumbnail (#345)'
    );

    // 65.3 Unknown externalId-only lookup must return not_found instead of random catalog product
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const unknownExtResult = await lookupExtensionProduct({
      platform: 'shopee',
      externalId: '99999999_88888888',
      mode: 'pill',
    });
    assert.equal(
      unknownExtResult.matchStatus,
      'not_found',
      'Unknown externalId-only lookup must return not_found rather than falling back to unfiltered getMasterProducts (#345)'
    );
    assert.equal(unknownExtResult.masterProduct, null);
  } finally {
    globalThis.fetch = origFetch345;
  }

  console.log(
    '  ✅ [65/65] REST API v1 CORS headers, exact batch deal_radar & Extension Lookup URL/externalId resolution (#345) passed'
  );

  // =========================================================================
  // 66. Platform Stats Head Counts, Category Slug Stamping, Leaderboard Radar Batching & Watchlist Outlier Guard (#386)
  // =========================================================================
  const origFetch386 = globalThis.fetch;

  try {
    const { normalizeMasterProductRow, getRatePlatformStats } =
      await import('@/lib/rate-api');
    const { NextRequest } = await import('next/server');

    // 66.1 normalizeMasterProductRow stamps metadata.category_slug & expanded getMasterProductCategorySlug regexes
    const stampedLaptop = normalizeMasterProductRow(
      {
        id: 'mp-dell-7450',
        slug: 'dell-latitude-7450',
        name: 'Dell Latitude 7450',
        brand: 'Dell',
        model: 'Latitude 7450',
        model_key: 'dell_latitude_7450',
        min_price: 25000000,
        max_price: 28000000,
      } as unknown as Parameters<typeof normalizeMasterProductRow>[0],
      'laptops'
    );
    assert.equal(
      (stampedLaptop.metadata as Record<string, unknown>)?.category_slug,
      'laptops',
      'normalizeMasterProductRow must stamp metadata.category_slug when categorySlugHint is passed (#386)'
    );
    // The category row wins over a stale hint and the name heuristic, so a
    // link built without the category map names the sitemap's category and
    // takes no 308 hop (DOS/Rate#1380).
    const catMap1380 = new Map([
      ['cat-laptop', 'laptops'],
      ['cat-gadget', 'gadgets'],
    ]);
    const galaxyBook1380 = {
      id: 'mp-galaxy-book',
      slug: 'samsung-galaxy-book-5',
      name: 'Samsung Galaxy Book 5',
      brand: 'Samsung',
      model: 'Galaxy Book 5',
      category_id: 'cat-laptop',
      metadata: { category_slug: 'smartphones' },
    } as unknown as Parameters<typeof normalizeMasterProductRow>[0];
    assert.equal(
      getMasterProductHref(galaxyBook1380),
      '/smartphones/samsung-galaxy-book-5',
      'unstamped, the link follows the stale hint'
    );
    const stamped1380 = normalizeMasterProductRow(
      galaxyBook1380,
      null,
      catMap1380
    );
    assert.equal(
      getMasterProductHref(stamped1380),
      '/laptops/samsung-galaxy-book-5',
      'stamped, a link built without the map names the category row'
    );
    assert.equal(
      getMasterProductHref(stamped1380),
      getMasterProductHref(galaxyBook1380, catMap1380),
      'the same URL as with the map (sitemap, redirect)'
    );
    assert.equal(
      (
        normalizeMasterProductRow(
          { ...galaxyBook1380, category_id: 'cat-gadget' },
          null,
          catMap1380
        ).metadata as Record<string, unknown>
      )?.category_slug,
      'smartphones',
      'a non-catalogue category row leaves the hint as it was'
    );
    // A padded or capitalised category slug is read as the map-based links
    // read it.
    assert.equal(
      getMasterProductHref(
        normalizeMasterProductRow(
          galaxyBook1380,
          null,
          new Map([['cat-laptop', ' Laptops ']])
        )
      ),
      getMasterProductHref(
        galaxyBook1380,
        new Map([['cat-laptop', ' Laptops ']])
      ),
      'stamp and map agree on a padded, capitalised slug'
    );
    assert.equal(
      normalizeMasterProductRow(galaxyBook1380, null, null),
      galaxyBook1380,
      'no map: the row is as before'
    );
    assert.equal(
      getMasterProductCategorySlug({
        slug: 'dell-latitude-7450',
        name: 'Dell Latitude 7450',
        model: 'Latitude 7450',
      }),
      'laptops',
      'getMasterProductCategorySlug must classify Dell Latitude as laptops (#386)'
    );
    assert.equal(
      getMasterProductCategorySlug({
        slug: 'lenovo-tab-p12',
        name: 'Lenovo Tab P12',
        model: 'Tab P12',
      }),
      'tablets',
      'getMasterProductCategorySlug must classify Lenovo Tab as tablets (#386)'
    );
    assert.equal(
      getMasterProductCategorySlug({
        slug: 'coros-pace-3',
        name: 'Coros Pace 3',
        model: 'Pace 3',
      }),
      'smartwatches',
      'getMasterProductCategorySlug must classify Coros Pace as smartwatches (#386)'
    );
    assert.equal(
      getMasterProductCategorySlug({
        slug: 'bose-quietcomfort-ultra-earbuds',
        name: 'Bose QuietComfort Ultra Earbuds',
        model: 'QuietComfort Ultra Earbuds',
      }),
      'earbuds',
      'getMasterProductCategorySlug must classify Bose QuietComfort as earbuds (#386)'
    );

    // 66.2 getRatePlatformStats uses exact HEAD counts and scoped .in('id', sampleProductIds)
    const statsFetchedUrls: Array<{ url: string; method: string }> = [];
    let returnedStatsMasterPage = false;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      statsFetchedUrls.push({ url, method });

      if (url.includes('/rest/v1/master_products')) {
        if (returnedStatsMasterPage) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        returnedStatsMasterPage = true;
        return new Response(
          JSON.stringify([
            {
              id: 'mp-stats-1',
              name: 'Samsung Galaxy S24 Ultra',
              slug: 'samsung-galaxy-s24-ultra',
              category_id: null,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/merchants') && method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/320',
          },
        });
      }
      if (url.includes('/rest/v1/products') && method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/18450',
          },
        });
      }
      if (url.includes('/rest/v1/price_history') && method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/145000',
          },
        });
      }
      if (url.includes('/rest/v1/reviews') && method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/92300',
          },
        });
      }
      if (url.includes('/rest/v1/reviews') && method === 'GET') {
        return new Response(
          JSON.stringify([
            {
              id: 'rev-stats-1',
              product_id: 'prod-sample-1',
              author_name: 'Minh',
              rating_star: 5,
              comment: 'Pin trâu, màn hình nét, giao hàng cực nhanh.',
              created_at: '2026-10-18T10:00:00.000Z',
              review_flags: [],
            },
            // A review of a draft product's listing (DOS/Rate#1309).
            {
              id: 'rev-stats-draft',
              product_id: 'prod-sample-draft',
              author_name: 'An',
              rating_star: 1,
              comment: 'Bản nháp, chưa được xuất bản.',
              created_at: '2026-10-18T11:00:00.000Z',
              review_flags: [],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (
        url.includes('/rest/v1/products') &&
        method === 'GET' &&
        url.includes('id=in.')
      ) {
        return new Response(
          JSON.stringify([
            {
              id: 'prod-sample-1',
              title: 'Samsung Galaxy S24 Ultra 256GB Chính Hãng',
              cluster_id: 'mp-stats-1',
            },
            {
              id: 'prod-sample-draft',
              title: 'Samsung Galaxy S25 Edge (draft)',
              cluster_id: 'mp-stats-draft',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const platformStats = await getRatePlatformStats();
    assert.equal(
      platformStats.listingsCount,
      18450,
      'getRatePlatformStats must read listingsCount from exact HEAD count (#386)'
    );
    assert.equal(
      platformStats.totalReviewsCount,
      92300,
      'getRatePlatformStats must read totalReviewsCount from exact HEAD count (#386)'
    );
    assert.equal(
      platformStats.recentReviewsSample[0]?.masterSlug,
      'samsung-galaxy-s24-ultra',
      'getRatePlatformStats must resolve recent review masterSlug via scoped .in(id, sampleProductIds) (#386)'
    );
    assert.deepEqual(
      platformStats.recentReviewsSample.map((r) => r.id),
      ['rev-stats-1'],
      'a review of an unpublished product is not sampled (DOS/Rate#1309)'
    );
    assert.ok(
      !statsFetchedUrls.some(
        (req) =>
          req.url.includes('/rest/v1/products') &&
          req.method === 'GET' &&
          !req.url.includes('id=in.')
      ),
      'getRatePlatformStats must never scan the entire products table via unfiltered GET (#386)'
    );

    // 66.3 GET /api/v1/rate/leaderboard computes deal_radar via getMasterProductOffersBatch and returns CORS on 500
    const { GET: getLeaderboardRoute } =
      await import('@/app/api/v1/rate/leaderboard/route');
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'DB failure' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const lbErrRes = await getLeaderboardRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/leaderboard?category=earbuds&brand=bose-err-386'
      )
    );
    assert.equal(lbErrRes.status, 500);
    assert.equal(
      lbErrRes.headers.get('access-control-allow-origin'),
      '*',
      'GET /api/v1/rate/leaderboard 500 response must include Access-Control-Allow-Origin: * (#386)'
    );

    // 66.4 GET /api/v1/rate/watchlist filters out > MAX_VALID_VND_PRICE and normalizes inverted price_original
    const { GET: getWatchlistRoute } =
      await import('@/app/api/v1/rate/watchlist/route');
    let returnedWatchOffersPage = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes('/rest/v1/master_products')) {
        return new Response(
          JSON.stringify({
            id: 'mp-watch-386',
            slug: 'apple-iphone-16-watch-386',
            name: 'Apple iPhone 16 Pro Max 256GB',
            brand: 'Apple',
            model: 'iPhone 16 Pro Max',
            min_price: 28990000,
            max_price: 31990000,
            avg_rating: 9.4,
            user_rating_avg: 9.3,
            editor_rating: 9.5,
            offer_count: 2,
            merchant_count: 2,
            thumbnail: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/v_products_with_merchant_trust')) {
        if (returnedWatchOffersPage) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        returnedWatchOffersPage = true;
        return new Response(
          JSON.stringify([
            {
              id: 'prod-outlier-999m',
              cluster_id: 'mp-watch-386',
              platform: 'shopee',
              title: 'Outlier Placeholder Listing',
              price_current: 999999999,
              price_original: 999999999,
              stock: 5,
              rating_star: 4.9,
              rating_count: 10,
              url: 'https://shopee.vn/outlier',
              merchant_id: 'merch-watch-1',
              merchant_name: 'Apple Flagship Store',
              merchant_is_official: true,
              merchant_location: 'TP.HCM',
              threat_risk_score: 4,
              dosafe_risk_score: 4,
              review_risk_score: 4,
              review_risk_breakdown: null,
            },
            {
              id: 'prod-valid-inverted',
              cluster_id: 'mp-watch-386',
              platform: 'shopee',
              title: 'Apple iPhone 16 Pro Max 256GB VN/A',
              price_current: 28990000,
              price_original: 25000000, // inverted original < current
              stock: 5,
              rating_star: 4.9,
              rating_count: 50,
              url: 'https://shopee.vn/valid',
              merchant_id: 'merch-watch-1',
              merchant_name: 'Apple Flagship Store',
              merchant_is_official: true,
              merchant_location: 'TP.HCM',
              threat_risk_score: 4,
              dosafe_risk_score: 4,
              review_risk_score: 4,
              review_risk_breakdown: null,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const watchRes = await getWatchlistRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/watchlist?slugs=apple-iphone-16-watch-386'
      )
    );
    assert.equal(watchRes.status, 200);
    const watchBody = (await watchRes.json()) as {
      ok: boolean;
      items: Record<
        string,
        {
          slug: string;
          best_offer: { price: number; original_price: number | null } | null;
        }
      >;
    };
    assert.equal(watchBody.ok, true);
    assert.equal(
      watchBody.items['apple-iphone-16-watch-386']?.best_offer?.price,
      28990000,
      'Watchlist best_offer must ignore placeholder prices > MAX_VALID_VND_PRICE (#386)'
    );
    assert.equal(
      watchBody.items['apple-iphone-16-watch-386']?.best_offer?.original_price,
      28990000,
      'Watchlist best_offer must normalize inverted price_original < price_current (#386)'
    );
  } finally {
    globalThis.fetch = origFetch386;
  }

  console.log(
    '  ✅ [66/67] Platform Stats head counts, Category Slug stamping, Leaderboard batch radar & Watchlist outlier guard (#386) passed'
  );

  console.log('🎉 Core Architecture suite passed: sections 60 to 66');
}

runPart04();
