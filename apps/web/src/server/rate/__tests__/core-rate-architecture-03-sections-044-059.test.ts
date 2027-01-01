import assert from 'node:assert/strict';
import { buildRateOpenApiSpec } from '../openapi';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 44 to 59 of the former core-rate-architecture.test.ts, from "Fonts are self-hosted by next/font, not @import-ed from Google (#147)" to "Cross-request Data Cache tags & POST /api/v1/rate/revalidate webhook (".
async function runPart03() {
  console.log('🧪 Rate Core Architecture suite: sections 44 to 59');
  await installCssStub();

  // 7. OpenAPI 3.1.0 Specification verification
  const openApi = buildRateOpenApiSpec('https://rate.vn');

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const { NextRequest } =
    require('next/server') as typeof import('next/server');

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  // 43. No Bootstrap JS at all: not from a CDN (#145), and not the bundled
  // bootstrap.bundle (DOS/Rate#1331). The catalogue's sort dropdown and filter
  // drawer run on React state; Bootstrap's CSS still styles them.
  const rootLayoutSrc145 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/layout.tsx'),
    'utf8'
  );

  // 44. Fonts are self-hosted by next/font, not @import-ed from Google (#147)
  const customScssSrc147 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/style/scss/_custom.scss'),
    'utf8'
  );

  const fontsSrc447 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/lib/fonts.ts'),
    'utf8'
  );

  // Each subset is a separate face; the fallback-carrying Latin face must come
  // last in each stack or it would shadow the faces after it (#447).
  const inStackOrder = (src: string, vars: string[]) =>
    vars.every((v, i) => {
      const at = src.indexOf(`var(${v},`);
      return at >= 0 && (i === 0 || at > src.indexOf(`var(${vars[i - 1]},`));
    });

  assert.ok(
    !/fonts\.googleapis\.com/.test(customScssSrc147) &&
      !fontsSrc447.includes('next/font/google') &&
      fontsSrc447.includes("from 'next/font/local'") &&
      inStackOrder(customScssSrc147, [
        '--font-inter-vi',
        '--font-inter-ext',
        '--font-inter-greek',
        '--font-inter',
      ]) &&
      inStackOrder(customScssSrc147, [
        '--font-jetbrains-mono-vi',
        '--font-jetbrains-mono-ext',
        '--font-jetbrains-mono',
      ]) &&
      rootLayoutSrc145.includes('fontFaces.map((font) => font.variable)'),
    'Inter and JetBrains Mono must come from local files via next/font/local (src/lib/fonts.ts), one face per subset in stack order, never from Google Fonts (#147, #447)'
  );

  console.log(
    '  ✅ [44/45] Inter & JetBrains Mono self-hosted via next/font, no Google Fonts @import (#147) passed'
  );

  // 45. Web Security Headers (C4), Per-Page SEO Canonicals & Sitemap Revalidation (C10), PostgREST Filter Sanitization (T10) & CSV Formula Guard (T11) (#163)
  const { escapeCsvCell } =
    require('../../../lib/csv-safe') as typeof import('../../../lib/csv-safe');

  const { sanitizePostgrestFilterToken } =
    require('../../../lib/rate-api') as typeof import('../../../lib/rate-api');

  assert.equal(
    escapeCsvCell("=cmd|'/C calc'!A0"),
    "'=cmd|'/C calc'!A0",
    'Must neutralize leading = formula injection in CSV text cells'
  );

  assert.equal(escapeCsvCell('+SUM(A1:A2)'), "'+SUM(A1:A2)");

  assert.equal(escapeCsvCell('@IMPORTXML()'), "'@IMPORTXML()");

  assert.equal(
    escapeCsvCell(-15.4),
    '-15.4',
    'Must preserve negative numbers without prepending a single quote'
  );

  assert.equal(
    escapeCsvCell('-12.5%'),
    '-12.5%',
    'Must preserve negative percentage strings'
  );

  assert.equal(
    sanitizePostgrestFilterToken('apple-flagship,id.eq.1234()'),
    'apple-flagshipideq1234',
    'Must strip PostgREST operator delimiters (commas, dots, parens) from .or() filter tokens'
  );

  const nextConfigSrc163 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/next.config.mjs'),
    'utf8'
  );

  assert.ok(
    nextConfigSrc163.includes('X-Content-Type-Options') &&
      nextConfigSrc163.includes('X-Frame-Options') &&
      nextConfigSrc163.includes('Referrer-Policy') &&
      nextConfigSrc163.includes('Permissions-Policy') &&
      nextConfigSrc163.includes('Strict-Transport-Security') &&
      nextConfigSrc163.includes("frame-ancestors 'self'"),
    'next.config.mjs must configure HTTP security headers (C4)'
  );

  const localeLayoutSrc163 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/[locale]/layout.tsx'),
    'utf8'
  );

  assert.ok(
    localeLayoutSrc163.includes("metadataBase: new URL('https://rate.vn')") &&
      !localeLayoutSrc163.includes("canonical: 'https://rate.vn'"),
    '[locale]/layout.tsx must set metadataBase and not force canonical: https://rate.vn onto all subpages (C10)'
  );

  const sitemapSrc163 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/sitemap.ts'),
    'utf8'
  );

  assert.ok(
    sitemapSrc163.includes('export const revalidate = 3600') &&
      sitemapSrc163.includes('/deals'),
    'sitemap.ts must export revalidate = 3600 and include /deals (C10)'
  );

  console.log(
    '  ✅ [45/46] HTTP Security Headers (C4), Per-Page SEO Canonicals & Sitemap Revalidation (C10), PostgREST Filter Sanitization (T10) & CSV Formula Guard (T11) (#163) passed'
  );

  // 46. Static Page SEO Canonicals, Workspace CSV Formula Guards & Product Scoreboard Bayesian Confidence (#166)
  const { computeBayesianRatingSummary } =
    require('../../../lib/rate-api') as typeof import('../../../lib/rate-api');

  const bayesianSparse = computeBayesianRatingSummary([
    { rating_star: 5, helpfulness_weight: 0.9, include_in_rating: true },
  ]);

  assert.equal(bayesianSparse.bayesianRating, 4.38);

  assert.equal(bayesianSparse.confidenceTier, 'insufficient_data');

  const bayesianMedium = computeBayesianRatingSummary([
    { rating_star: 5, helpfulness_weight: 2.0, include_in_rating: true },
    { rating_star: 4, helpfulness_weight: 2.5, include_in_rating: true },
    { rating_star: 5, helpfulness_weight: 0, include_in_rating: false },
  ]);

  assert.equal(bayesianMedium.effectiveWeightSum, 4.5);

  assert.equal(bayesianMedium.confidenceTier, 'medium');

  assert.ok(
    bayesianMedium.bayesianRating > 4.2 && bayesianMedium.bayesianRating < 4.5,
    'Bayesian shrinkage must pull small-sample weighted ratings toward prior mu=4.2'
  );

  for (const staticRoute of [
    'about-us',
    'faq',
    'privacy-policy',
    'contact-us',
  ]) {
    const pageSrc = fs.readFileSync(
      path.join(repoRoot, `apps/web/src/app/[locale]/${staticRoute}/page.tsx`),
      'utf8'
    );
    assert.ok(
      pageSrc.includes(`canonical: 'https://rate.vn/${staticRoute}'`),
      `${staticRoute}/page.tsx must define per-page canonical URL (C10)`
    );
  }

  for (const csvComponentPath of [
    'apps/web/src/components/deals/deals-export.ts',
    'apps/web/src/components/leaderboard/leaderboard-export.ts',
    'apps/web/src/components/leaderboard/ProductOffersExplorer.tsx',
    'apps/web/src/components/leaderboard/ProductValueCalculator.tsx',
  ]) {
    const compSrc = fs.readFileSync(
      path.join(repoRoot, csvComponentPath),
      'utf8'
    );
    assert.ok(
      compSrc.includes("from '@/lib/csv-safe'") &&
        compSrc.includes('escapeCsvCell'),
      `${csvComponentPath} must use shared escapeCsvCell formula guard (T11)`
    );
  }

  const pdvSrc166 = fs.readFileSync(
    path.join(
      repoRoot,
      'apps/web/src/app/[locale]/smartphones/[slug]/page.tsx'
    ),
    'utf8'
  );

  assert.ok(
    pdvSrc166.includes('computeBayesianRatingSummary') &&
      pdvSrc166.includes('pdv-bayesian-confidence'),
    'Product Detail Scoreboard must display Bayesian confidence tier badge (#166)'
  );

  console.log(
    '  ✅ [46/47] Static Page SEO Canonicals, Workspace CSV Formula Guards & Product Scoreboard Bayesian Confidence (#166) passed'
  );

  // 47. getMerchantsList Scoped Query (C2), /api/health, global-error.tsx, Root Layout CSS Cleanup, Turbo Outputs (T14) & Dependabot (#168)
  const rateApiSrc168 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/lib/rate-api.ts'),
    'utf8'
  );

  assert.ok(
    // Chunked since #333: the ids are still only merchantIds / unscoredProductIds.
    /fetchAllRowsInChunks\(\s*'products',\s*merchantIds,/.test(rateApiSrc168) &&
      rateApiSrc168.includes('extractPersistedBreakdown') &&
      /fetchAllRowsInChunks\(\s*'reviews',\s*unscoredProductIds,/.test(
        rateApiSrc168
      ),
    'getMerchantsList must scope products by merchantIds and only query reviews for unscoredProductIds (C2)'
  );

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

  const healthRoute =
    require('../../../app/api/health/route') as typeof import('../../../app/api/health/route');

  const healthRes = await withHealthDatabase(healthyDatabase, () =>
    healthRoute.GET()
  );

  assert.equal(healthRes.status, 200);

  const healthBody = (await healthRes.json()) as {
    status: string;
    service: string;
  };

  assert.equal(healthBody.status, 'ok');

  assert.equal(healthBody.service, 'rate-web');

  assert.ok(
    (healthRes.headers.get('cache-control') || '').includes('no-store'),
    'GET /api/health must return Cache-Control: no-store'
  );

  assert.ok(
    fs.existsSync(path.join(repoRoot, 'apps/web/src/app/global-error.tsx')) &&
      fs.existsSync(path.join(repoRoot, '.nvmrc')),
    'global-error.tsx and .nvmrc must exist (Audit Section 7)'
  );

  const rootLayoutSrc168 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/app/layout.tsx'),
    'utf8'
  );

  assert.ok(
    !rootLayoutSrc168.includes('animate.css') &&
      !rootLayoutSrc168.includes('font-awesome'),
    'apps/web/src/app/layout.tsx must not load unused animate.css or Font Awesome CDN'
  );

  const turboJsonSrc168 = fs.readFileSync(
    path.join(repoRoot, 'turbo.json'),
    'utf8'
  );

  assert.ok(
    !turboJsonSrc168.includes('"public/**"'),
    'turbo.json build.outputs must not include public/** (T14)'
  );

  const dependabotSrc168 = fs.readFileSync(
    path.join(repoRoot, '.github/dependabot.yml'),
    'utf8'
  );

  const codeownersSrc168 = fs.readFileSync(
    path.join(repoRoot, 'CODEOWNERS'),
    'utf8'
  );

  assert.ok(
    dependabotSrc168.includes('github-actions') &&
      !dependabotSrc168.includes('/apps/strapi') &&
      !codeownersSrc168.includes('/apps/strapi') &&
      !codeownersSrc168.includes('@claude-code'),
    'dependabot.yml and CODEOWNERS must match the current Open-Core monorepo without legacy Strapi or ghost handles'
  );

  console.log(
    '  ✅ [47/48] getMerchantsList Scoped Query (C2), /api/health, global-error.tsx, Layout CSS Cleanup, Turbo Outputs (T14) & Dependabot (#168) passed'
  );

  // 48. Unified API v1 Error Sanitizer & Bounded Query Parsers (T9) + Pure Domain Module rate-domain.ts (T12) (#170)
  const {
    PublicApiError,
    sanitizePublicApiError,
    jsonApiError,
    parseBoundedIntParam,
    parseBoundedNumberParam,
  } = require('../api-handler') as typeof import('../api-handler');

  assert.equal(
    sanitizePublicApiError(
      new Error('PGRST204: relation "rate.master_products" does not exist'),
      'Failed to fetch products catalog'
    ),
    'Failed to fetch products catalog',
    'Must mask internal PostgreSQL/PostgREST error messages from public API responses (T9)'
  );

  assert.equal(
    sanitizePublicApiError(
      new PublicApiError('Missing required slug parameter'),
      'Fallback error'
    ),
    'Missing required slug parameter',
    'Must preserve short validation messages written for clients'
  );

  // Allow-list, not deny-list: any other error, even a harmless-looking one,
  // answers with the fallback (DOS/Rate#1310).
  assert.equal(
    sanitizePublicApiError(
      new Error('Missing required slug parameter'),
      'Fallback error'
    ),
    'Fallback error'
  );

  assert.equal(
    sanitizePublicApiError(
      new TypeError("Cannot read properties of undefined (reading 'id')"),
      'Fallback error'
    ),
    'Fallback error'
  );

  assert.equal(
    sanitizePublicApiError(
      new PublicApiError('PGRST116: relation "rate.items" does not exist'),
      'Fallback error'
    ),
    'Fallback error',
    'a public error that looks internal is still masked'
  );

  // A 5xx never carries the error's message, even a public one.
  const err5xx = jsonApiError(
    503,
    'Service unavailable',
    new PublicApiError('Upstream shop timed out')
  );

  assert.equal(
    ((await err5xx.json()) as { error: string }).error,
    'Service unavailable'
  );

  const err4xx = jsonApiError(
    400,
    'Bad request',
    new PublicApiError('Invalid slug')
  );

  assert.equal(
    ((await err4xx.json()) as { error: string }).error,
    'Invalid slug'
  );

  assert.equal(parseBoundedIntParam('999', 24, 1, 100), 100);

  assert.equal(parseBoundedIntParam('-5', 24, 1, 100), 1);

  assert.equal(parseBoundedIntParam('abc', 24, 1, 100), 24);

  assert.equal(parseBoundedNumberParam('125', 0, 100), 100);

  assert.equal(parseBoundedNumberParam(null, 0, 100), undefined);

  const errRes170 = jsonApiError(
    500,
    'Failed to fetch merchants list',
    new Error('permission denied for schema "rate"')
  );

  assert.equal(errRes170.status, 500);

  const errBody170 = (await errRes170.json()) as { ok: boolean; error: string };

  assert.equal(errBody170.ok, false);

  assert.equal(errBody170.error, 'Failed to fetch merchants list');

  const rateDomain =
    require('../../../lib/rate-domain') as typeof import('../../../lib/rate-domain');

  assert.equal(typeof rateDomain.computeBayesianRatingSummary, 'function');

  assert.equal(typeof rateDomain.computeJReviewsWeight, 'function');

  assert.equal(typeof rateDomain.getMasterProductCategorySlug, 'function');

  assert.equal(typeof rateDomain.resolveProductImageUrl, 'function');

  for (const apiRouteRel of [
    'apps/web/src/app/api/v1/rate/products/route.ts',
    'apps/web/src/app/api/v1/rate/products/[slug]/route.ts',
    'apps/web/src/app/api/v1/rate/compare/route.ts',
    'apps/web/src/app/api/v1/rate/deals/route.ts',
    'apps/web/src/app/api/v1/rate/inspect/route.ts',
    'apps/web/src/app/api/v1/rate/leaderboard/route.ts',
    'apps/web/src/app/api/v1/rate/lookup/route.ts',
    'apps/web/src/app/api/v1/rate/merchants/route.ts',
    'apps/web/src/app/api/v1/rate/merchants/[id]/route.ts',
    'apps/web/src/app/api/v1/rate/stats/route.ts',
    'apps/web/src/app/api/v1/rate/versus/route.ts',
    'apps/web/src/app/api/v1/rate/extension/lookup/route.ts',
  ]) {
    const routeSrc = fs.readFileSync(path.join(repoRoot, apiRouteRel), 'utf8');
    assert.ok(
      routeSrc.includes('@/server/rate/api-handler'),
      `${apiRouteRel} must use @/server/rate/api-handler error sanitizer (T9)`
    );
  }

  console.log(
    '  ✅ [48/49] Unified API v1 Error Sanitizer & Bounded Query Parsers (T9) + Pure Domain Module rate-domain.ts (T12) (#170) passed'
  );

  // 49. Issue #159: POST /api/v1/rate/extension/ingest never uses SUPABASE_SECRET_KEY, calls narrow enqueue_crowd_verify_signal RPC, and never echoes raw DB error.message
  const extensionServerSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/server/rate/extension.ts'),
    'utf8'
  );

  assert.ok(
    !extensionServerSrc.includes('SUPABASE_SECRET_KEY'),
    'apps/web/src/server/rate/extension.ts must never reference SUPABASE_SECRET_KEY (#159)'
  );

  const eslintSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/eslint.config.mjs'),
    'utf8'
  );

  assert.ok(
    eslintSrc.includes('SUPABASE_SECRET_KEY'),
    'apps/web/eslint.config.mjs must ban SUPABASE_SECRET_KEY in src/app/** and src/server/** (#159)'
  );

  const { ingestExtensionCrowdSignal } =
    require('../extension') as typeof import('../extension');

  const rpcCalls159: Array<{ fn: string; args: Record<string, unknown> }> = [];

  const okIngest159 = await ingestExtensionCrowdSignal({
    platform: 'shopee',
    externalItemId: '29512841920',
    externalShopId: '88201679',
    url: 'https://shopee.vn/product/88201679/29512841920?utm_source=ads',
    title: 'Điện thoại Samsung Galaxy S24 Ultra 12GB 256GB Chính Hãng',
    price: 25_690_000,
    userConsentOptIn: true,
    rateClient: {
      rpc: async (fn, args) => {
        rpcCalls159.push({ fn, args });
        return {
          data: [{ job_id: 'job-crowd-159', state: 'enqueued' }],
          error: null,
        };
      },
    },
  });

  assert.equal(okIngest159.accepted, true);

  assert.equal(okIngest159.quarantinedForWorker, true);

  assert.equal(okIngest159.jobId, 'job-crowd-159');

  assert.equal(rpcCalls159.length, 1);

  assert.equal(rpcCalls159[0]?.fn, 'enqueue_crowd_verify_signal');

  assert.equal(rpcCalls159[0]?.args.p_platform, 'shopee');

  const errIngest159 = await ingestExtensionCrowdSignal({
    platform: 'tiki',
    externalItemId: '274019283',
    url: 'https://tiki.vn/dien-thoai-samsung-galaxy-s24-ultra-p274019283.html',
    title: 'Điện thoại Samsung Galaxy S24 Ultra 12GB 256GB Chính Hãng',
    price: 25_690_000,
    userConsentOptIn: true,
    rateClient: {
      rpc: async () => ({
        data: null,
        error: {
          code: '42501',
          message:
            'permission denied for table rate.crawl_jobs_internal_secret',
        },
      }),
    },
  });

  assert.equal(errIngest159.accepted, false);

  assert.equal(errIngest159.jobState, 'queue_error');

  assert.ok(
    !errIngest159.reason.includes('crawl_jobs_internal_secret'),
    'queue_error reason must never echo raw database error.message (#159)'
  );

  console.log(
    '  ✅ [49/50] Zero-Service-Role Extension Crowd Ingest, enqueue_crowd_verify_signal RPC & Error Sanitization (#159) passed'
  );

  // 50. Issue #172: env.mjs removes Prod URL default & NEXTAUTH_*, postcss-selector-parser override, .nvmrc & CI permissions
  const envMjsSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/env.mjs'),
    'utf8'
  );

  assert.ok(
    !envMjsSrc.includes('gulptwduchsjcsbndmua.supabase.co'),
    'apps/web/src/env.mjs must not default NEXT_PUBLIC_SUPABASE_URL to Production project (#172)'
  );

  assert.ok(
    !envMjsSrc.includes('NEXTAUTH_'),
    'apps/web/src/env.mjs must not include legacy NEXTAUTH_* variables (#172)'
  );

  const rootPkgSrc172 = fs.readFileSync(
    path.join(repoRoot, 'package.json'),
    'utf8'
  );

  assert.ok(
    rootPkgSrc172.includes('"postcss-selector-parser@<7.1.6": "^7.1.6"') &&
      !rootPkgSrc172.includes('"animate.css"') &&
      !rootPkgSrc172.includes('"axios"'),
    'root package.json must override postcss-selector-parser>=7.1.6 and drop unused animate.css/axios (#172)'
  );

  const nvmrcSrc = fs
    .readFileSync(path.join(repoRoot, '.nvmrc'), 'utf8')
    .trim();

  assert.equal(nvmrcSrc, '22', '.nvmrc must pin Node 22 LTS (#172)');

  const ciYmlSrc172 = fs.readFileSync(
    path.join(repoRoot, '.github/workflows/ci.yml'),
    'utf8'
  );

  assert.ok(
    ciYmlSrc172.includes('permissions:') &&
      ciYmlSrc172.includes('contents: read'),
    '.github/workflows/ci.yml must declare least-privilege permissions: contents: read (#172)'
  );

  console.log(
    '  ✅ [50/51] Dependabot Alert #722 Override, env.mjs Prod Fallback Removal (T13), .nvmrc & CI Least-Privilege Permissions (#172) passed'
  );

  // 51. Issue #173 (raised to ^4.3.3 in #7110): js-yaml>=4.3.3 override eliminates sprintf-js (#724) and clears high alert #788 & all Client Components in src/components/** import @/lib/rate-domain instead of @/lib/rate-api (Audit T12)
  assert.ok(
    rootPkgSrc172.includes('"js-yaml@<4.3.3": "^4.3.3"'),
    'root package.json must override js-yaml@<4.3.3 to ^4.3.3 to eliminate sprintf-js (#173) and clear high alert #788 (#7110)'
  );

  assert.ok(
    eslintSrc.includes('no-restricted-imports') &&
      eslintSrc.includes('@/lib/rate-api'),
    'apps/web/eslint.config.mjs must forbid @/lib/rate-api in src/components/** (#173)'
  );

  for (const compRel of [
    'apps/web/src/components/compare/CompareWorkspace.tsx',
    'apps/web/src/components/compare/VersusMatchupSwitcher.tsx',
    'apps/web/src/components/compare/compare-tray.ts',
    'apps/web/src/components/deals/DealFinderWorkspace.tsx',
    'apps/web/src/components/home/HeroSearchInspector.tsx',
    'apps/web/src/components/inspect/DeepInspectWorkspace.tsx',
    'apps/web/src/components/leaderboard/CategoryCatalogToolbar.tsx',
    'apps/web/src/components/leaderboard/LeaderboardExplorer.tsx',
    'apps/web/src/components/leaderboard/ProductLeaderboardBadges.tsx',
    'apps/web/src/components/leaderboard/ProductOffersExplorer.tsx',
    'apps/web/src/components/price-history/PriceHistorySection.tsx',
    'apps/web/src/components/reviews/JReviewsSection.tsx',
    'apps/web/src/components/watchlist/WatchlistWorkspace.tsx',
    'apps/web/src/components/watchlist/watchlist-store.ts',
  ]) {
    const compSrc = fs.readFileSync(path.join(repoRoot, compRel), 'utf8');
    assert.ok(
      !compSrc.includes("from '@/lib/rate-api'") &&
        (compSrc.includes("from '@/lib/rate-domain'") ||
          compSrc.includes("from '@/lib/rate-domain-shell'") ||
          compSrc.includes("from '@/lib/category-entity-slugs'") ||
          compSrc.includes("from '@/lib/category-route-href'") ||
          compSrc.includes("from '@/lib/listing-price-currency'") ||
          compSrc.includes("from '@/lib/master-category-slug'") ||
          compSrc.includes("from '@/lib/product-image-url'")),
      `${compRel} must import from @/lib/rate-domain, @/lib/rate-domain-shell, or extracted domain leaves instead of @/lib/rate-api (Audit T12, #173)`
    );
  }

  console.log(
    '  ✅ [51/52] Dependabot Alert #724 (sprintf-js) Removal & Full Client Component @/lib/rate-domain Migration (Audit T12, #173) passed'
  );

  // 52. Issue #175: .gitignore unblocks apps/web/public/**/*.png & ignores local machine configs, CLAUDE.md points to AGENTS.md
  const gitignoreSrc175 = fs.readFileSync(
    path.join(repoRoot, '.gitignore'),
    'utf8'
  );

  assert.ok(
    gitignoreSrc175.includes('/*.png') &&
      gitignoreSrc175.includes('!apps/web/public/**/*.png') &&
      gitignoreSrc175.includes('mcp.json') &&
      gitignoreSrc175.includes('memory-bank/'),
    '.gitignore must scope/*.png to root and ignore local machine configs (#175)'
  );

  const claudeMdSrc175 = fs.readFileSync(
    path.join(repoRoot, 'CLAUDE.md'),
    'utf8'
  );

  assert.ok(
    claudeMdSrc175.includes('AGENTS.md') &&
      !claudeMdSrc175.includes('PVTSSF_lADOA388Vc4Bm5MlzhlgSt8'),
    'CLAUDE.md must reference AGENTS.md without duplicating Project #9 field IDs (#175)'
  );

  console.log(
    '  ✅ [52/53] Local Config Untracking, .gitignore Asset Rule & CLAUDE.md Deduplication (Audit Low, #175) passed'
  );

  // 53. Issue #176: Audit T4, T6, T7, T8 reference migration & price_history limit(1000)
  const mig176Src = fs.readFileSync(
    path.join(
      repoRoot,
      'supabase/migrations/20261018120102_rate_audit_t4_t6_t7_t8_hardening.sql'
    ),
    'utf8'
  );

  assert.ok(
    mig176Src.includes('idx_price_history_recorded_at_brin') &&
      mig176Src.includes('ON DELETE RESTRICT') &&
      mig176Src.includes('SECURITY INVOKER') &&
      mig176Src.includes("SET search_path = ''") &&
      mig176Src.includes("ESCAPE ''\\''"),
    "20261018120102_rate_audit_t4_t6_t7_t8_hardening.sql must enforce BRIN index, ON DELETE RESTRICT, SECURITY INVOKER, search_path='' & escaped ILIKE wildcards (#176)"
  );

  const rateApiSrc176 = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/lib/rate-api.ts'),
    'utf8'
  );

  assert.ok(
    rateApiSrc176.includes(".from('price_history')") &&
      rateApiSrc176.includes('.limit(1000)'),
    'getMasterProductPriceHistory must fetch up to 1000 price_history observations per master product (Audit T6, #176)'
  );

  console.log(
    '  ✅ [53/54] DB Hardening Reference Migration (Audit T4, T6, T7, T8) & 1000-Row Price History Window (#176) passed'
  );

  // 54. Issue #177: Audit C5 & T3 (refresh_master_market_stats RPC, review_votes UPDATE flood guard & search_path='')
  const mig177Src = fs.readFileSync(
    path.join(
      repoRoot,
      'supabase/migrations/20261018120103_rate_audit_c5_t3_market_stats_and_vote_guard.sql'
    ),
    'utf8'
  );

  assert.ok(
    mig177Src.includes(
      'CREATE OR REPLACE FUNCTION rate.refresh_master_market_stats(p_master_id UUID)'
    ) &&
      mig177Src.includes('idx_rate_review_votes_voter_updated') &&
      mig177Src.includes("AND updated_at > now() - interval '1 hour'") &&
      mig177Src.includes(
        'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON rate.review_flags FROM PUBLIC, anon, authenticated;'
      ),
    '20261018120103_rate_audit_c5_t3_market_stats_and_vote_guard.sql must define refresh_master_market_stats, UPDATE flood guard on review_votes, and revoke public DML on review_flags (#177)'
  );

  const ingestSrc177 = fs.readFileSync(
    path.join(repoRoot, 'apps/importer/src/shopee/shopee-to-supabase.ts'),
    'utf8'
  );

  assert.ok(
    ingestSrc177.includes("'refresh_master_market_stats'"),
    'ShopeeIngestionPipeline.ingestProduct must invoke refresh_master_market_stats RPC (#177)'
  );

  console.log(
    '  ✅ [54/55] Canonical refresh_master_market_stats RPC & Review Votes UPDATE Flood Guard (Audit C5/T3, #177) passed'
  );

  // 55. Issue #178: Audit C1 (get_category_brand_facets & search_master_products RPCs + getMasterProducts pushdown) & ROADMAP/CHANGELOG split
  const mig178Src = fs.readFileSync(
    path.join(
      repoRoot,
      'supabase/migrations/20261018120104_rate_audit_c1_catalog_search_and_facets_rpc.sql'
    ),
    'utf8'
  );

  assert.ok(
    mig178Src.includes(
      'CREATE OR REPLACE FUNCTION rate.get_category_brand_facets(p_category_id UUID)'
    ) &&
      mig178Src.includes(
        'CREATE OR REPLACE FUNCTION rate.search_master_products('
      ) &&
      mig178Src.includes('idx_master_products_specs_gin') &&
      mig178Src.includes('SECURITY INVOKER'),
    '20261018120104_rate_audit_c1_catalog_search_and_facets_rpc.sql must define get_category_brand_facets and search_master_products with SECURITY INVOKER (#178)'
  );

  assert.ok(
    rateApiSrc176.includes("'get_category_brand_facets'") &&
      rateApiSrc176.includes("'search_master_products'") &&
      rateApiSrc176.includes('boundedOffset + boundedLimit - 1') &&
      rateApiSrc176.includes(
        'items.slice(boundedOffset, boundedOffset + boundedLimit)'
      ),
    'rate-api.ts must invoke get_category_brand_facets and search_master_products RPCs and enforce a bounded page (#178, #466, #482)'
  );

  assert.ok(
    fs.existsSync(path.join(repoRoot, 'Docs/Resources/CHANGELOG.md')) &&
      fs
        .readFileSync(path.join(repoRoot, 'Docs/Resources/ROADMAP.md'), 'utf8')
        .includes('CHANGELOG.md'),
    'Docs/Resources/ROADMAP.md must link to Docs/Resources/CHANGELOG.md and keep forward-looking Phase 6 & 7 items (#178)'
  );

  console.log(
    '  ✅ [55/56] Catalog Search/Facets SQL RPCs (Audit C1) & ROADMAP/CHANGELOG Split (Audit Low, #178) passed'
  );

  // 56. Issue #179: Audit T1/T9 Route Handler Behavioral Test Suite (200/204/400/401/429) & Voter Eligibility Gate
  const voteRoute =
    require('../../../app/api/reviews/[id]/vote/route') as typeof import('../../../app/api/reviews/[id]/vote/route');

  const compareRoute =
    require('../../../app/api/v1/rate/compare/route') as typeof import('../../../app/api/v1/rate/compare/route');

  const versusRoute =
    require('../../../app/api/v1/rate/versus/route') as typeof import('../../../app/api/v1/rate/versus/route');

  const lookupRoute =
    require('../../../app/api/v1/rate/lookup/route') as typeof import('../../../app/api/v1/rate/lookup/route');

  const inspectRoute =
    require('../../../app/api/v1/rate/inspect/route') as typeof import('../../../app/api/v1/rate/inspect/route');

  const extLookupRoute =
    require('../../../app/api/v1/rate/extension/lookup/route') as typeof import('../../../app/api/v1/rate/extension/lookup/route');

  const extIngestRoute =
    require('../../../app/api/v1/rate/extension/ingest/route') as typeof import('../../../app/api/v1/rate/extension/ingest/route');

  // 56.1 Voter Eligibility Gate (Review Trust Model Section 9)
  assert.equal(
    voteRoute.evaluateVoterEligibility({
      created_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      email_confirmed_at: new Date().toISOString(),
      phone_confirmed_at: null,
    }).eligible,
    false,
    'Account < 7 days old must be rejected by evaluateVoterEligibility'
  );

  assert.equal(
    voteRoute.evaluateVoterEligibility({
      created_at: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      email_confirmed_at: null,
      phone_confirmed_at: null,
    }).eligible,
    false,
    'Account with neither confirmed email nor confirmed phone must be rejected'
  );

  assert.equal(
    voteRoute.evaluateVoterEligibility({
      created_at: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      email_confirmed_at: new Date().toISOString(),
      phone_confirmed_at: null,
    }).eligible,
    true,
    'Confirmed account >= 7 days old must be eligible to vote'
  );

  // 56.2 POST /api/reviews/[id]/vote -> 400 Invalid UUID & 401 Missing Bearer Token
  const badUuidVoteRes = await voteRoute.POST(
    new NextRequest('https://rate.vn/api/reviews/not-a-uuid/vote', {
      method: 'POST',
      body: JSON.stringify({ voteType: 'up' }),
    }),
    { params: Promise.resolve({ id: 'not-a-uuid' }) }
  );

  assert.equal(badUuidVoteRes.status, 400);

  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;

  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  process.env.NEXT_PUBLIC_SUPABASE_URL =
    process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://example.supabase.co';

  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'anon-test-key';

  try {
    const unauthVoteRes = await voteRoute.POST(
      new NextRequest(
        'https://rate.vn/api/reviews/11111111-2222-3333-4444-555555555555/vote',
        {
          method: 'POST',
          body: JSON.stringify({ voteType: 'up' }),
        }
      ),
      {
        params: Promise.resolve({
          id: '11111111-2222-3333-4444-555555555555',
        }),
      }
    );
    assert.equal(unauthVoteRes.status, 401);
    const unauthVoteBody = (await unauthVoteRes.json()) as { code?: string };
    assert.equal(unauthVoteBody.code, 'AUTH_REQUIRED');
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
  }

  // 56.3 GET /api/v1/rate/compare, /versus, /lookup, /inspect -> 400 Bad Request on missing params
  const compare400Res = await compareRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/compare')
  );

  assert.equal(compare400Res.status, 400);

  const versus400Res = await versusRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/versus?pair=same-vs-same')
  );

  assert.equal(versus400Res.status, 400);

  const lookup400Res = await lookupRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/lookup')
  );

  assert.equal(lookup400Res.status, 400);

  const inspect400Res = await inspectRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/inspect')
  );

  assert.equal(inspect400Res.status, 400);

  // 56.4 Extension Lookup & Ingest OPTIONS (204), 400 Validation, Opt-In Gate (200) & 429 Rate Limit
  const extLookupOptRes = await extLookupRoute.OPTIONS();

  assert.equal(extLookupOptRes.status, 204);

  const extLookup400Res = await extLookupRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/extension/lookup')
  );

  assert.equal(extLookup400Res.status, 400);

  const extIngestOptRes = await extIngestRoute.OPTIONS();

  assert.equal(extIngestOptRes.status, 204);

  const extIngest400Res = await extIngestRoute.POST(
    new NextRequest('https://rate.vn/api/v1/rate/extension/ingest', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({ platform: 'invalid_platform' }),
    })
  );

  assert.equal(extIngest400Res.status, 400);

  const extIngestOptOutRes = await extIngestRoute.POST(
    new NextRequest('https://rate.vn/api/v1/rate/extension/ingest', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.11',
      },
      body: JSON.stringify({
        platform: 'shopee',
        externalItemId: '123456',
        url: 'https://shopee.vn/i.1.123456',
        title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
        price: 28990000,
        userConsentOptIn: false,
      }),
    })
  );

  assert.equal(extIngestOptOutRes.status, 200);

  const extIngestOptOutBody = (await extIngestOptOutRes.json()) as {
    ok: boolean;
    data: { accepted: boolean; jobState: string };
  };

  assert.equal(extIngestOptOutBody.data.accepted, false);

  assert.equal(extIngestOptOutBody.data.jobState, 'skipped_no_consent');

  const extIngestAccessoryRes = await extIngestRoute.POST(
    new NextRequest('https://rate.vn/api/v1/rate/extension/ingest', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.12',
      },
      body: JSON.stringify({
        platform: 'shopee',
        externalItemId: '999999',
        url: 'https://shopee.vn/i.1.999999',
        title: 'Ốp lưng silicon iPhone 16 Pro Max chống sốc',
        price: 55000,
        userConsentOptIn: true,
      }),
    })
  );

  assert.equal(extIngestAccessoryRes.status, 200);

  const extIngestAccessoryBody = (await extIngestAccessoryRes.json()) as {
    ok: boolean;
    data: { accepted: boolean; jobState: string };
  };

  assert.equal(extIngestAccessoryBody.data.accepted, false);

  assert.equal(extIngestAccessoryBody.data.jobState, 'skipped_accessory');

  // DOS/Rate#615: callers with only a URL get platform and item id derived.
  const postIngest = (ip: string, body: unknown) =>
    extIngestRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/extension/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify(body),
      })
    );

  const derivedRes = await postIngest('203.0.113.13', {
    url: 'https://shopee.vn/op-lung-i.1.555555',
    title: 'Ốp lưng silicon iPhone 16 Pro Max chống sốc',
    price: 55000,
    userConsentOptIn: true,
  });

  assert.equal(derivedRes.status, 200);

  const derivedBody = (await derivedRes.json()) as {
    data: { jobState: string };
  };

  assert.equal(derivedBody.data.jobState, 'skipped_accessory');

  for (const [ip, body] of [
    [
      '203.0.113.14',
      {
        url: 'https://example.com/iphone-16',
        title: 'Apple iPhone 16 Pro Max 256GB',
        price: 28990000,
        userConsentOptIn: true,
      },
    ],
    [
      '203.0.113.15',
      {
        platform: 'lazada',
        url: 'https://shopee.vn/iphone-i.1.555556',
        title: 'Apple iPhone 16 Pro Max 256GB',
        price: 28990000,
        userConsentOptIn: true,
      },
    ],
  ] as const) {
    const res = await postIngest(ip, body);
    assert.equal(res.status, 200);
    const resBody = (await res.json()) as {
      data: { accepted: boolean; jobState: string };
    };
    assert.equal(resBody.data.accepted, false);
    assert.equal(resBody.data.jobState, 'rejected_invalid_url');
  }

  let hit429 = false;

  for (let i = 0; i < 16; i++) {
    const rlRes = await extIngestRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/extension/ingest', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.99',
        },
        body: JSON.stringify({ platform: 'invalid_platform' }),
      })
    );
    if (rlRes.status === 429) {
      hit429 = true;
      // The limit is per instance, so the reply promises no global cap
      // (DOS/Rate#1234).
      const rlBody = (await rlRes.json()) as { error: string };
      assert.ok(!/Maximum 15/.test(rlBody.error), rlBody.error);
      break;
    }
  }

  assert.match(
    String(
      openApi.paths['/api/v1/rate/extension/ingest']?.post?.responses?.['429']
        ?.description
    ),
    /each server instance/
  );

  assert.equal(
    hit429,
    true,
    'POST /api/v1/rate/extension/ingest must return 429 after 15 requests/min from the same IP'
  );

  console.log(
    '  ✅ [56/57] Route Handler Behavioral Test Suite (200/204/400/401/429) & Voter Eligibility Gate (Audit T1/T9, #179) passed'
  );

  // 58. Issue #215: Baseline master/queue migrations sync & Audit M3/M4/M5/M7 queue/observation RPCs
  const migMaster215 = fs.readFileSync(
    path.join(
      repoRoot,
      'supabase/migrations/20261005130000_rate_recover_master_products.sql'
    ),
    'utf8'
  );

  const migPlatform215 = fs.readFileSync(
    path.join(
      repoRoot,
      'supabase/migrations/20261005130001_rate_platform_tables.sql'
    ),
    'utf8'
  );

  assert.ok(
    migMaster215.includes('CREATE TABLE IF NOT EXISTS rate.master_products') &&
      migPlatform215.includes('CREATE TABLE IF NOT EXISTS rate.crawl_jobs') &&
      migPlatform215.includes('CREATE TABLE IF NOT EXISTS rate.crawl_runs'),
    'Baseline master_products and crawl_jobs/crawl_runs migrations must be present in supabase/migrations/ (#215)'
  );

  const mig215Src = fs.readFileSync(
    path.join(
      repoRoot,
      'supabase/migrations/20261018120106_rate_audit_m3_m4_m5_m7_queue_and_observation_rpc.sql'
    ),
    'utf8'
  );

  assert.ok(
    mig215Src.includes('CREATE OR REPLACE FUNCTION rate.cancel_crawl_jobs(') &&
      mig215Src.includes(
        'CREATE OR REPLACE FUNCTION rate.release_crawl_job('
      ) &&
      mig215Src.includes(
        'CREATE OR REPLACE FUNCTION rate.record_price_observation('
      ) &&
      mig215Src.includes('idx_crawl_jobs_claimable_platform') &&
      mig215Src.includes('uq_crawl_jobs_live_target_url') &&
      mig215Src.includes('idx_price_history_promotion_id') &&
      mig215Src.includes('idx_crawl_jobs_run_id') &&
      mig215Src.includes('idx_promotions_product_id') &&
      mig215Src.includes("SET search_path = ''"),
    '20261018120106_rate_audit_m3_m4_m5_m7_queue_and_observation_rpc.sql must define cancel_crawl_jobs, release_crawl_job, record_price_observation, queue/FK indexes, and Linter 0011 search_path hardening (#215)'
  );

  const ingest215Src = fs.readFileSync(
    path.join(repoRoot, 'apps/importer/src/shopee/shopee-to-supabase.ts'),
    'utf8'
  );

  assert.ok(
    ingest215Src.includes("'record_price_observation'"),
    'apps/importer/src/shopee/shopee-to-supabase.ts must invoke record_price_observation RPC (Audit M7, #215)'
  );

  console.log(
    '  ✅ [58/58] Baseline Queue/Master Migrations Sync & M3/M4/M5/M7 Queue/Observation RPCs (#215) passed'
  );

  // ---------------------------------------------------------------------------
  // 57. Review Trust Model v2 Web Domain & 6-Axis Breakdown (#184)
  // ---------------------------------------------------------------------------
  const {
    computeCombinedDualScore,
    computeWilsonLowerBound,
    detectStarDistributionAnomaly,
    evaluateReviewTrustAssessment,
  } = await import('../../../lib/rate-domain');

  assert.equal(computeWilsonLowerBound(0, 0), 0);

  const wilsonSingleVote = computeWilsonLowerBound(1, 0);

  const wilsonManyVotes = computeWilsonLowerBound(50, 2);

  assert.ok(
    wilsonManyVotes > wilsonSingleVote,
    `Wilson lower bound for 50/52 (${wilsonManyVotes}) must exceed 1/1 (${wilsonSingleVote})`
  );

  const shippingOnlyEval = evaluateReviewTrustAssessment({
    rating_star: 1,
    comment: 'Giao hàng quá chậm, đóng gói hộp móp méo, shipper thái độ kém',
    reviewer_type: 'user',
    upvotes: 5,
    downvotes: 0,
    report_count: 0,
    flag_category: 'authentic',
    verdict: 'authentic',
    include_in_rating: true,
    signals: null,
  });

  assert.equal(shippingOnlyEval.routesTo, 'merchant');

  assert.equal(shippingOnlyEval.breakdown.context, 0);

  assert.equal(shippingOnlyEval.breakdown.gate, 0);

  assert.equal(shippingOnlyEval.breakdown.weight, 0);

  const sponsoredPromoEval = evaluateReviewTrustAssessment({
    rating_star: 5,
    comment:
      'Bài viết được tài trợ bởi hãng: Màn hình 120Hz siêu đẹp, camera chụp nét, pin 5000mAh cực trâu!',
    reviewer_type: 'user',
    upvotes: 0,
    downvotes: 0,
    report_count: 0,
    flag_category: 'authentic',
    verdict: 'authentic',
    include_in_rating: true,
    signals: null,
  });

  assert.equal(sponsoredPromoEval.independence, 'sponsored_promo');

  assert.equal(sponsoredPromoEval.sponsorshipBadgeVi, 'Quảng cáo');

  assert.equal(sponsoredPromoEval.breakdown.independence, 0.1);

  const sponsoredBalancedEval = evaluateReviewTrustAssessment({
    rating_star: 4,
    comment:
      'Nhận sản phẩm từ hãng để trải nghiệm: Màn hình OLED 120Hz rất đẹp nhưng nhược điểm là máy hơi nóng khi quay video 4K.',
    reviewer_type: 'user',
    upvotes: 3,
    downvotes: 0,
    report_count: 0,
    flag_category: 'authentic',
    verdict: 'authentic',
    include_in_rating: true,
    signals: null,
  });

  assert.equal(sponsoredBalancedEval.independence, 'sponsored_balanced');

  assert.equal(sponsoredBalancedEval.sponsorshipBadgeVi, 'Có tài trợ');

  assert.equal(sponsoredBalancedEval.breakdown.independence, 0.5);

  const gatedLowConfidenceDual = computeCombinedDualScore({
    userScore: 5.0,
    expertScore: 4.2,
    userConfidence: 0.29,
    fallbackAverage: 4.5,
  });

  assert.equal(gatedLowConfidenceDual.isBlended, false);

  assert.equal(gatedLowConfidenceDual.overall, 4.2);

  const blendedHighConfidenceDual = computeCombinedDualScore({
    userScore: 4.5,
    expertScore: 4.0,
    userConfidence: 0.75,
    fallbackAverage: 4.2,
  });

  assert.equal(blendedHighConfidenceDual.isBlended, true);

  assert.equal(blendedHighConfidenceDual.overall, 4.3);

  const anomalousCluster = detectStarDistributionAnomaly([
    { rating_star: 5, comment: '', flag_category: 'authentic' },
    { rating_star: 5, comment: 'Cực kì hài lòng', flag_category: 'authentic' },
    { rating_star: 5, comment: 'Tốt', flag_category: 'authentic' },
    { rating_star: 5, comment: 'Ok lắm', flag_category: 'authentic' },
    {
      rating_star: 5,
      comment: 'Pin 5000mAh dùng ổn định cả ngày, màn hình sáng đẹp',
      flag_category: 'authentic',
    },
  ]);

  assert.equal(anomalousCluster.isAnomalous, true);

  assert.equal(anomalousCluster.fiveStarRatioPct, 100);

  assert.ok(
    anomalousCluster.warningLabelVi?.includes('Cảnh báo phân bố sao bất thường')
  );

  console.log(
    '  ✅ [57/57] Review Trust Model v2 6-axis breakdown, Wilson sort & confidence gate (#184) passed'
  );

  // 59. Cross-request Data Cache tags & POST /api/v1/rate/revalidate webhook (#186 - Audit C3)
  const {
    RATE_CACHE_TAGS,
    productCacheTag,
    categoryCacheTag,
    merchantCacheTag,
    withRateDataCache,
  } = await import('../cache-tags');

  const revalidateRoute =
    await import('../../../app/api/v1/rate/revalidate/route');

  assert.equal(
    productCacheTag('  Apple-iPhone-16-Pro-Max '),
    'rate:product:apple-iphone-16-pro-max'
  );

  assert.equal(categoryCacheTag('Smartphones'), 'rate:category:smartphones');

  assert.equal(
    merchantCacheTag('Shopee-88201679'),
    'rate:merchant:shopee-88201679'
  );

  let fallbackInvocations = 0;

  const wrappedProbe = withRateDataCache(
    async (slug: string) => {
      fallbackInvocations += 1;
      return { slug, ok: true };
    },
    ['rate-test-probe'],
    { revalidate: 120, tags: [RATE_CACHE_TAGS.PRODUCTS] }
  );

  const probeResult = await wrappedProbe('samsung-galaxy-s24-ultra');

  assert.equal(probeResult.slug, 'samsung-galaxy-s24-ultra');

  assert.equal(fallbackInvocations, 1);

  const revalOptionsRes = await revalidateRoute.OPTIONS();

  assert.equal(revalOptionsRes.status, 204);

  const prevRevalSecret = process.env.RATE_REVALIDATE_SECRET;

  const prevCronSecret = process.env.CRON_SECRET;

  try {
    // No RATE_REVALIDATE_SECRET: 503 (not configured), even with a token that
    // matches CRON_SECRET; the cron secret is not accepted as a fallback.
    delete process.env.RATE_REVALIDATE_SECRET;
    process.env.CRON_SECRET = 'test-cron-secret-2026';
    const unconfiguredRes = await revalidateRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-cron-secret-2026',
        },
        body: JSON.stringify({ tags: ['rate:products'] }),
      })
    );
    assert.equal(unconfiguredRes.status, 503);

    process.env.RATE_REVALIDATE_SECRET = 'test-revalidate-secret-2026';
    const cronTokenRes = await revalidateRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-cron-secret-2026',
        },
        body: JSON.stringify({ tags: ['rate:products'] }),
      })
    );
    assert.equal(cronTokenRes.status, 401);

    const unauthReq = new NextRequest(
      'https://rate.vn/api/v1/rate/revalidate',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-secret',
        },
        body: JSON.stringify({ tags: ['rate:products'] }),
      }
    );
    const unauthRes = await revalidateRoute.POST(unauthReq);
    assert.equal(unauthRes.status, 401);

    const emptyPayloadReq = new NextRequest(
      'https://rate.vn/api/v1/rate/revalidate',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-revalidate-secret-2026',
        },
        body: JSON.stringify({}),
      }
    );
    const emptyPayloadRes = await revalidateRoute.POST(emptyPayloadReq);
    assert.equal(emptyPayloadRes.status, 400);

    // The body is capped like every other JSON write, behind the secret
    // too: over 64 KB is a 413, a body that is no JSON a 400 (#1404).
    const revalidateWith1404 = (body: string) =>
      revalidateRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/revalidate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-revalidate-secret-2026',
          },
          body,
        })
      );
    const oversizeRes = await revalidateWith1404(
      JSON.stringify({ tags: ['rate:products'], pad: 'x'.repeat(70_000) })
    );
    assert.equal(oversizeRes.status, 413);
    assert.equal((await oversizeRes.json()).code, 'PAYLOAD_TOO_LARGE');
    assert.equal((await revalidateWith1404('not json')).status, 400);
    // A batch over the shared 32 KB write cap (the largest the schema allows,
    // with \u-escaped paths, is about 34 KB) is still read.
    assert.notEqual(
      (
        await revalidateWith1404(
          JSON.stringify({ tags: ['rate:products'], pad: 'x'.repeat(40_000) })
        )
      ).status,
      413
    );

    const validRevalReq = new NextRequest(
      'https://rate.vn/api/v1/rate/revalidate',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': 'test-revalidate-secret-2026',
        },
        body: JSON.stringify({
          slugs: ['apple-iphone-16-pro-max'],
          categories: ['smartphones'],
          merchants: ['shopee-88201679'],
          paths: ['/smartphones/apple-iphone-16-pro-max'],
        }),
      }
    );
    const validRevalRes = await revalidateRoute.POST(validRevalReq);
    assert.equal(validRevalRes.status, 200);
    const validRevalBody = (await validRevalRes.json()) as {
      ok: boolean;
      data: {
        revalidated: boolean;
        tags: string[];
        paths: string[];
      };
    };
    assert.equal(validRevalBody.ok, true);
    assert.equal(validRevalBody.data.revalidated, true);
    assert.ok(
      validRevalBody.data.tags.includes('rate:product:apple-iphone-16-pro-max')
    );
    assert.ok(validRevalBody.data.tags.includes('rate:products'));
    assert.ok(validRevalBody.data.tags.includes('rate:deals'));
    assert.ok(validRevalBody.data.tags.includes('rate:category:smartphones'));
    assert.ok(
      validRevalBody.data.tags.includes('rate:merchant:shopee-88201679')
    );
    assert.deepEqual(validRevalBody.data.paths, [
      '/smartphones/apple-iphone-16-pro-max',
    ]);
  } finally {
    if (prevRevalSecret === undefined) {
      delete process.env.RATE_REVALIDATE_SECRET;
    } else {
      process.env.RATE_REVALIDATE_SECRET = prevRevalSecret;
    }
    if (prevCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = prevCronSecret;
    }
  }

  assert.ok(
    openApi.paths['/api/v1/rate/revalidate']?.post,
    'OpenAPI 3.1.0 must document POST /api/v1/rate/revalidate'
  );

  console.log(
    '  ✅ [59/59] Cross-request Data Cache tags & POST /api/v1/rate/revalidate webhook (#186) passed'
  );

  console.log('🎉 Core Architecture suite passed: sections 44 to 59');
}

runPart03();
