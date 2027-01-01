import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { assertLinearTime } from './timing';

// Next's build-time matcher compiler reads AsyncLocalStorage from globalThis
// (normally populated by next/dist/server/node-environment).
Object.assign(globalThis, { AsyncLocalStorage });

// Dotted dynamic page routes (/merchants/:id, /compare/:versus, and
// /:category/:slug, with or without /vi|/en|/cs prefixes) must pass through
// src/proxy.ts for locale routing and per-request CSP nonces instead of
// skipping the proxy, getting the static non-page CSP header, or being
// rewritten to /vi/__not-found (DOS/Rate#1807). Unknown static asset paths
// (/foo.png, /ads.txt, /unknown/asset.js) keep their #732/#1463 404 rewrite.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://abc.supabase.co';

async function main() {
  const { NextRequest, NextResponse } = await import('next/server');
  const { pathToRegexp } = await import(
    'next/dist/compiled/path-to-regexp' as string
  );
  const { getMiddlewareMatchers } = (await import(
    'next/dist/build/analysis/get-page-static-info' as string
  )) as {
    getMiddlewareMatchers: (
      matchers: Array<
        | string
        | {
            source: string;
            has?: Array<{ type: string; key?: string; value?: string }>;
          }
      >,
      options: { i18n?: undefined }
    ) => Array<{
      regexp: string;
      originalSource: string;
      has?: Array<{ type: string; key?: string; value?: string }>;
    }>;
  };

  const { CSP_HEADER } = await import('../csp');
  const {
    MARKDOWN_COOKIE_LOCALE_HEADER,
    MARKDOWN_NEGOTIATED_HEADER,
    verifyMarkdownNegotiationProof,
  } = await import('../markdown-view');
  const {
    appendLinkHeader,
    appendVaryHeader,
    applySupabaseSessionUpdates,
    config: proxyConfig,
    isDirectNonLocalePath,
    isHttpsForwardedProto,
    isLocalHostHeader,
    localeProxy,
    prefersMcpSubdomainMarkdown,
    proxy,
    sanitizeHostHeader,
  } = await import('../../proxy');

  const nextConfigSrc = fs.readFileSync(
    path.join(__dirname, '../../../next.config.mjs'),
    'utf8'
  );
  const cspRule = nextConfigSrc.match(
    /source:\s*("[^"]+"),\s*headers: \[\s*\{\s*key: "Content-Security-Policy"/
  );
  assert.ok(cspRule, 'next.config.mjs defines the static CSP source');
  const notFoundRewriteRule = nextConfigSrc.match(
    /source:\s*("[^"]+"),\s*destination:\s*"\/vi\/__not-found"/
  );
  assert.ok(
    notFoundRewriteRule,
    'next.config.mjs defines the dotted-path /vi/__not-found rewrite'
  );
  const varyAcceptRule = nextConfigSrc.match(
    /source:\s*("\/:path[^"]+"),\s*missing:[^\]]+\],\s*headers:\s*\[\{\s*key:\s*"Vary",\s*value:\s*"Accept"\s*\}\]/
  );
  assert.ok(
    varyAcceptRule,
    'next.config.mjs defines the public HTML Vary: Accept header rule'
  );

  // Next.js compiles routes-manifest.json custom routes with caseSensitive: false
  // (/i), whereas functions-config-manifest.json middleware matchers execute via
  // new RegExp(matcher.regexp) with no /i flag.
  const compileCustomRoute = (source: string) =>
    pathToRegexp(source, [], {
      strict: true,
      sensitive: false,
      delimiter: '/',
    }) as RegExp;

  const compiledMiddlewareMatchers = getMiddlewareMatchers(
    proxyConfig.matcher,
    {
      i18n: undefined,
    }
  ).map((m) => ({
    regex: new RegExp(m.regexp),
    has: m.has,
  }));
  const staticCspRegex = compileCustomRoute(JSON.parse(cspRule[1]!));
  const notFoundRewriteRegex = compileCustomRoute(
    JSON.parse(notFoundRewriteRule[1]!)
  );
  const varyAcceptRegex = compileCustomRoute(JSON.parse(varyAcceptRule[1]!));

  const byMiddleware = (p: string, host = 'rate.vn') => {
    const normalizedHost = host.split(':', 1)[0]!.toLowerCase();
    return compiledMiddlewareMatchers.some(({ regex, has }) => {
      if (!regex.test(p)) return false;
      if (!has || has.length === 0) return true;
      return has.every((condition) => {
        if (condition.type !== 'host' || !condition.value) return false;
        return new RegExp(`^${condition.value}$`).test(normalizedHost);
      });
    });
  };

  const dottedDynamicPagePaths = [
    '/merchants/anker.vn',
    '/merchants/Anker.VN',
    '/merchants/viettel.store',
    '/merchants/didongthongminhchinhhang.vn',
    '/merchants/samsung.official.vn',
    '/merchants/shop_1.vn',
    '/merchants/anker.vn/',
    '/Merchants/anker.vn',
    '/vi/merchants/anker.vn',
    '/en/merchants/anker.vn',
    '/EN/merchants/anker.vn',
    '/cs/merchants/anker.vn',
    '/CS/Merchants/anker.vn',
    '/smartphones/nokia-8.1',
    '/laptops/thinkpad-x1-carbon-11.2',
    '/tablets/ipad-pro-12.9',
    '/smartwatches/watch-gt4-46.0mm',
    '/earbuds/airpods-pro-bt5.3',
    '/vi/smartphones/nokia-8.1',
    '/Vi/smartphones/nokia-8.1',
    '/en/laptops/thinkpad-x1-carbon-11.2',
    '/cs/tablets/ipad-pro-12.9',
    '/en/smartwatches/watch-gt4-46.0mm',
    '/cs/earbuds/airpods-pro-bt5.3',
    '/tvs/samsung-ua55du7000.v2',
    '/en/air-conditioners/daikin-ftkb25.v1',
    '/cs/refrigerators/panasonic-nr.2026',
    '/vi/washing-machines/lg-fv1410.v1',
    '/air-purifiers/xiaomi-purifier.4pro',
    '/bank-savings/vcb-12m.2026',
    '/en/internet-telecom/vnpt-home.3',
    '/supplements/blackmores-omega3.1000mg',
    '/en/Supplements/doppelherz-aktiv.v2',
    '/cosmetics/la-roche-posay-b5.50ml',
    '/vi/Cosmetics/bioderma-h2o.500ml',
    '/mother-baby/huggies-platinum.m54',
    '/cs/Mother-Baby/aptamil-gold.800g',
    '/restaurants/pho-thin-13.q1',
    '/vi/Restaurants/pizza-4ps.benthanh',
    '/cafes/katinat-saigon.q3',
    '/en/Cafes/highlands-coffee.v2',
    '/hotels/park-hyatt-saigon.d1',
    '/cs/Hotels/vinpearl-resort.nt',
    '/homestays/pine-hill-dalat.v1',
    '/en/Homestays/eco-garden-sapa.2026',
    '/dental-clinics/nha-khoa-kim.q3',
    '/vi/Dental-Clinics/nha-khoa-paris.hn',
    '/gyms-fitness/citigym.tan-binh',
    '/cs/Gyms-Fitness/california-fitness.v2',
    '/spas-aesthetics/thu-cuc.q1',
    '/vi/Spas-Aesthetics/hasaki-clinic.q3',
    '/english-centers/ila-vietnam.q1',
    '/en/English-Centers/british-council.hn',
    '/credit-cards/vpbank-stepup.2026',
    '/cs/Credit-Cards/vib-online-plus.2in1',
    '/monitors/dell-ultrasharp-u2724d.27',
    '/vi/Monitors/lg-ultragear-27gr75q.b',
    '/cameras/sony-alpha-a6700.v2',
    '/en/Cameras/gopro-hero-13.black',
    '/vps-hosting/nhanhoa-cloud-vps.ssd',
    '/cs/Vps-Hosting/hostvn-nvme.v1',
    '/bank-branches/vietcombank-ho-chi-minh.v1',
    '/en/Bank-Branches/acb-quan-1.2026',
    '/hosting-providers/vinahost-vn.cloud',
    '/en/Hosting-Providers/aws-apac.v1',
    '/telecom-providers/viettel-telecom.vn',
    '/vi/Telecom-Providers/vnpt-vinaphone.2026',
    '/hospitals-clinics/benh-vien-tam-anh.hcm',
    '/en/Hospitals-Clinics/vinmec-central-park.2026',
    '/schools/vinschool-central-park.v1',
    '/vi/Schools/truong-thpt-chu-van-an.2026',
    '/compare/nokia-7.2-vs-nokia-8.1',
    '/vi/compare/nokia-7.2-vs-nokia-8.1',
    '/en/compare/nokia-7.2-vs-nokia-8.1',
    '/cs/compare/nokia-7.2-vs-nokia-8.1',
    '/CS/compare/nokia-7.2-vs-nokia-8.1',
  ];

  for (const p of dottedDynamicPagePaths) {
    assert.equal(
      byMiddleware(p),
      true,
      `${p} must match compiled Next.js middleware matcher`
    );
    assert.equal(
      staticCspRegex.test(p),
      false,
      `${p} must not get the static non-page CSP header`
    );
    assert.equal(
      notFoundRewriteRegex.test(p),
      false,
      `${p} must not be rewritten to /vi/__not-found`
    );
  }

  const staticAssetFourOhFourPaths = [
    '/foo.png',
    '/nonexistent.png',
    '/ads.txt',
    '/manifest.json',
    '/site.webmanifest',
    '/browserconfig.xml',
    '/a.b',
    '/unknown/asset.js',
    '/sitemap_index.xml',
    '/en/foo.png',
    '/EN/foo.png',
    '/vi/ads.txt',
    '/cs/unknown/asset.js',
    '/merchants/.',
    '/merchants/..',
    '/merchants/.env',
    '/merchants/anker.',
    '/merchants/foo..bar',
    '/merchants/-bad.vn',
    '/smartphones/.git',
    '/smartphones/foo..bar',
    '/smartphones/nokia.',
    '/compare/..hidden',
    '/compare/100%25.png',
    '/compare/nokia-8.1%25-vs-nokia-7.2',
    '/merchants/anker.vn/logo.png',
    '/smartphones/nokia-8.1/photo.jpg',
    '/compare/nokia-7.2-vs-nokia-8.1/extra.json',
  ];

  for (const p of staticAssetFourOhFourPaths) {
    assert.equal(
      byMiddleware(p),
      false,
      `${p} must skip compiled Next.js middleware matcher`
    );
    assert.equal(
      staticCspRegex.test(p),
      true,
      `${p} must carry the static CSP header`
    );
    assert.equal(
      notFoundRewriteRegex.test(p),
      true,
      `${p} must rewrite to /vi/__not-found when no public/static file matches`
    );
  }

  const reservedNonPagePaths = [
    '/_next/static/chunks/main.js',
    '/_NEXT/static/chunks/main.js',
    '/_vercel/insights/script.js',
    '/_VERCEL/insights/script.js',
    '/api/health',
    '/API/health',
    '/api/mcp',
    '/API/mcp',
    '/api/v1/rate/openapi.json',
    '/api/v1/rate/merchants/anker.vn',
    '/API/v1/rate/merchants/anker.vn',
    '/api/v1/rate/products/nokia-8.1',
    '/Monitoring',
    '/Sitemap',
    '/APIsomething',
    '/a.b/smartphones',
    '/merchants/a.b/extra',
  ];

  for (const p of reservedNonPagePaths) {
    assert.equal(byMiddleware(p), false, `${p} must skip proxy.ts`);
    assert.equal(
      staticCspRegex.test(p),
      true,
      `${p} must carry the static CSP header`
    );
    assert.equal(
      notFoundRewriteRegex.test(p),
      false,
      `${p} must not be rewritten to /vi/__not-found`
    );
  }

  // DOS/Rate#2234: the RSC payload of a page is a dotted path (/vi/smartphones.rsc
  // on Vercel). It must reach the page route, not the /vi/__not-found rewrite,
  // or every client navigation to that page falls back to a full page load.
  const rscDataPaths = [
    '/vi.rsc',
    '/en.rsc',
    '/smartphones.rsc',
    '/vi/smartphones.rsc',
    '/en/smartphones.rsc',
    '/cs/leaderboard.rsc',
    '/vi/cafes.rsc',
    '/vi/deals.rsc',
    '/vi/compare.rsc',
    '/vi/banks.rsc',
    '/vi/hosting-providers.rsc',
    '/en/telecom-providers.rsc',
    '/vi/smartphones/apple-iphone-duo.rsc',
    '/vi/smartphones/nokia-8.1.rsc',
    '/vi/merchants/anker.vn.rsc',
    '/vi/cafes.segments/_tree.segment.rsc',
    '/vi/cafes.segments/_head.segment.rsc',
    '/vi/smartphones.prefetch.rsc',
    '/vi/cafes.rsc/',
  ];
  for (const p of rscDataPaths) {
    assert.equal(
      notFoundRewriteRegex.test(p),
      false,
      `${p} (an RSC payload) must not be rewritten to /vi/__not-found`
    );
  }
  // Real missing files keep the 404 rewrite, including ones that merely contain "rsc".
  for (const p of [
    '/foo.png',
    '/ads.txt',
    '/rsc.txt',
    '/vi/rsc.png',
    '/unknown/asset.js',
    '/foo.rscx',
    '/a.rsc.png',
  ]) {
    assert.equal(
      notFoundRewriteRegex.test(p),
      true,
      `${p} must still rewrite to /vi/__not-found`
    );
  }

  // DOS/Rate#1348: pages that render per request keep the strict nonce policy, cached
  // pages get the one their HTML satisfies.
  // Every view is in the report sample here, so the report endpoints are present.
  const previousRate = process.env.CSP_REPORT_SAMPLE_RATE;
  process.env.CSP_REPORT_SAMPLE_RATE = '1';
  for (const [p, cached] of [
    ['/', true],
    ['/about-us', true],
    ['/smartphones/apple-iphone-17-pro-max', true],
    ['/merchants/anker.vn', true],
    ['/compare/a-vs-b', true],
    ['/smartphones', false],
    ['/inspect', false],
    ['/deals', true],
    ['/compare', true],
    ['/login', false],
    ['/register', false],
    ['/forgot-password', false],
    ['/two-factor-auth', false],
    ['/not-a-known-page', false],
  ] as const) {
    const res = localeProxy(
      new NextRequest(`https://rate.vn${p}`, {
        headers: { host: 'rate.vn', 'x-forwarded-proto': 'https' },
      })
    );
    const policy = res.headers.get(CSP_HEADER) ?? '';
    const scriptSrc = /script-src ([^;]*);/.exec(policy)?.[1] ?? '';
    const endpoints = res.headers.get('Reporting-Endpoints');
    if (cached) {
      assert.equal(scriptSrc, "'self' 'unsafe-inline'", `${p} is cached`);
      assert.doesNotMatch(policy, /nonce-|strict-dynamic/, `${p} has no nonce`);
      // Inline scripts are allowed, event-handler attributes are not (DOS/Rate#1348).
      assert.match(
        policy,
        /script-src 'self' 'unsafe-inline'; script-src-attr 'none'; /
      );
      // Its reports are tagged apart from the strict policy's.
      assert.match(
        policy,
        /report-uri \/api\/csp-report\?policy=cached; report-to csp-cached$/
      );
      assert.equal(
        endpoints,
        'csp-cached="/api/csp-report?policy=cached"',
        `${p} names the cached report group`
      );
    } else {
      assert.doesNotMatch(
        policy,
        /script-src-attr/,
        `${p} falls back to script-src`
      );
      assert.match(policy, /report-uri \/api\/csp-report; report-to csp$/);
      assert.equal(
        endpoints,
        'csp="/api/csp-report"',
        `${p} names the strict report group`
      );
      assert.match(
        scriptSrc,
        /^'self' 'nonce-[A-Za-z0-9+/=]+' 'sha256-[A-Za-z0-9+/=]+' 'strict-dynamic'$/,
        `${p} renders per request: the strict nonce policy`
      );
    }
    assert.equal(
      res.headers.get(`x-middleware-request-${CSP_HEADER.toLowerCase()}`),
      policy,
      `${p} forwards the same policy to Next.js`
    );
    assert.equal(
      res.headers.get('content-security-policy-report-only'),
      null,
      `${p} does not emit report-only header in enforce mode`
    );
  }
  if (previousRate === undefined) delete process.env.CSP_REPORT_SAMPLE_RATE;
  else process.env.CSP_REPORT_SAMPLE_RATE = previousRate;

  // Runtime localeProxy behavior on unprefixed dotted dynamic routes.
  for (const [p, cookieLocale, expectedLocale] of [
    ['/merchants/anker.vn', undefined, 'vi'],
    ['/merchants/anker.vn', 'en', 'en'],
    ['/merchants/viettel.store', 'cs', 'vi'],
    ['/smartphones/nokia-8.1', 'en', 'en'],
    ['/compare/nokia-7.2-vs-nokia-8.1', 'cs', 'vi'],
  ] as const) {
    const headers: Record<string, string> = {
      host: 'rate.vn',
      'x-forwarded-proto': 'https',
      'content-security-policy': "script-src 'nonce-attacker'",
    };
    if (cookieLocale) headers.cookie = `NEXT_LOCALE=${cookieLocale}`;

    const res = localeProxy(
      new NextRequest(`https://rate.vn${p}`, { headers })
    );
    assert.equal(res.status, 200, `${p} renders without redirect`);
    assert.equal(
      res.headers.get('x-middleware-rewrite'),
      `https://rate.vn/${expectedLocale}${p}`,
      `${p} rewrites to /${expectedLocale}${p}`
    );
    const enforced = res.headers.get(CSP_HEADER);
    assert.ok(enforced, `${p} carries enforced CSP header`);
    // These are cached (ISR) pages: their HTML has no nonce, so the policy must not
    // demand one (DOS/Rate#1348).
    assert.match(
      enforced,
      /^default-src 'self'; script-src 'self' 'unsafe-inline'; /,
      `${p} is cached: the policy its HTML satisfies`
    );
    assert.doesNotMatch(enforced, /nonce-|strict-dynamic/, `${p} has no nonce`);
    assert.equal(
      res.headers.get(`x-middleware-request-${CSP_HEADER.toLowerCase()}`),
      enforced,
      `${p} forwards the same enforced CSP to Next.js`
    );
    assert.equal(
      res.headers.get('content-security-policy-report-only'),
      null,
      `${p} sets no report-only CSP header in enforce mode`
    );
    assert.doesNotMatch(
      res.headers.get('x-middleware-request-content-security-policy') ?? '',
      /nonce-attacker/,
      `${p} strips any client-supplied enforcing CSP header`
    );
  }

  // Runtime localeProxy behavior on locale-prefixed dotted dynamic routes
  // (including legacy /cs/... prefixes, which redirect cleanly to default vi).
  for (const [prefixed, expectedPath, expectedCookie] of [
    ['/vi/merchants/anker.vn', '/merchants/anker.vn', 'vi'],
    ['/en/merchants/anker.vn', '/merchants/anker.vn', 'en'],
    ['/cs/merchants/anker.vn', '/merchants/anker.vn', 'vi'],
    ['/EN/merchants/anker.vn', '/merchants/anker.vn', 'en'],
    [
      '/en/smartphones/nokia-8.1?tab=specs',
      '/smartphones/nokia-8.1?tab=specs',
      'en',
    ],
    [
      '/cs/compare/nokia-7.2-vs-nokia-8.1',
      '/compare/nokia-7.2-vs-nokia-8.1',
      'vi',
    ],
    ['/en/developers', '/developers', 'en'],
    ['/en/compare', '/compare', 'en'],
    ['/cs/compare', '/compare', 'vi'],
    ['/en/inspect', '/inspect', 'en'],
    ['/en/faq', '/faq', 'en'],
    ['/cs/about-us', '/about-us', 'vi'],
    ['/en/privacy-policy', '/privacy-policy', 'en'],
    ['/cs/contact-us', '/contact-us', 'vi'],
  ] as const) {
    const res = localeProxy(
      new NextRequest(`https://rate.vn${prefixed}`, {
        headers: { host: 'rate.vn', 'x-forwarded-proto': 'https' },
      })
    );
    assert.equal(res.status, 308, `${prefixed} 308-redirects to strip locale`);
    assert.equal(
      res.headers.get('location'),
      `https://rate.vn${expectedPath}`,
      `${prefixed} redirects to ${expectedPath}`
    );
    assert.equal(
      res.cookies.get('NEXT_LOCALE')?.value,
      expectedCookie,
      `${prefixed} persists NEXT_LOCALE=${expectedCookie}`
    );
    assert.equal(
      res.headers.get('link'),
      null,
      `${prefixed} 308 redirect must not emit discovery Link headers`
    );
  }

  // Linear-time guard against ReDoS across all compiled matchers (growth ratio, DOS/Rate#3117).
  const routeInputs: Array<[(count: number) => string, number]> = [
    [(count) => `/${'a'.repeat(count)}`, 20_000],
    [(count) => `/merchants/${'a.'.repeat(count)}/c`, 10_000],
    [(count) => `/${'a.'.repeat(count)}/c`, 10_000],
    [(count) => `/merchants/${'.segments/'.repeat(count)}tail`, 2_000],
    [(count) => `/${'a'.repeat(count)}\nb.png`, 10_000],
  ];
  for (const [i, [makeInput, n]] of routeInputs.entries()) {
    assertLinearTime(
      `route regexes on adversarial input ${i}`,
      (count) => {
        const input = makeInput(count);
        return () => {
          byMiddleware(input);
          staticCspRegex.test(input);
          notFoundRewriteRegex.test(input);
          varyAcceptRegex.test(input);
        };
      },
      n
    );
  }

  // DOS/Rate#1866: /api/mcp, /llms.txt, and /.well-known/mcp.json skip
  // middleware, receive static CSP headers, never locale-redirect or rewrite,
  // and are explicitly allowed in production robots.ts.
  for (const discoveryPath of [
    '/llms.txt',
    '/LLMS.TXT',
    '/llms-full.txt',
    '/LLMS-FULL.TXT',
    '/.well-known/mcp.json',
    '/.WELL-KNOWN/mcp.json',
    '/.well-known/agent-card.json',
    '/.WELL-KNOWN/agent-card.json',
    '/.well-known/ai-plugin.json',
    '/.WELL-KNOWN/ai-plugin.json',
    '/.well-known/api-catalog',
    '/.WELL-KNOWN/api-catalog',
    '/api/mcp',
    '/API/mcp',
  ]) {
    assert.equal(
      byMiddleware(discoveryPath),
      false,
      `${discoveryPath} must skip compiled Next.js middleware matcher`
    );
    assert.equal(
      staticCspRegex.test(discoveryPath),
      true,
      `${discoveryPath} must carry static CSP header`
    );
    assert.equal(
      isDirectNonLocalePath(discoveryPath),
      true,
      `${discoveryPath} is a direct non-locale path`
    );

    const directRes = localeProxy(
      new NextRequest(`https://rate.vn${discoveryPath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          'accept-language': 'en-US,en;q=0.9',
          cookie: 'NEXT_LOCALE=cs',
        },
      })
    );
    assert.equal(
      directRes.status,
      200,
      `${discoveryPath} returns 200 pass-through`
    );
    assert.equal(
      directRes.headers.get('location'),
      null,
      `${discoveryPath} must not redirect`
    );
    assert.equal(
      directRes.headers.get('x-middleware-rewrite'),
      null,
      `${discoveryPath} must not rewrite to a locale prefix`
    );
    assert.equal(
      directRes.cookies.get('NEXT_LOCALE'),
      undefined,
      `${discoveryPath} must not mutate NEXT_LOCALE cookie`
    );

    const asyncProxyRes = await proxy(
      new NextRequest(`https://rate.vn${discoveryPath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
        },
      })
    );
    assert.equal(asyncProxyRes.status, 200);
    assert.equal(asyncProxyRes.headers.get('x-middleware-rewrite'), null);
  }

  for (const pagePath of [
    '/',
    '/compare',
    '/developers',
    '/inspect',
    '/faq',
    '/about-us',
    '/privacy-policy',
    '/terms',
    '/contact-us',
    '/smartphones/nokia-8.1',
  ]) {
    assert.equal(isDirectNonLocalePath(pagePath), false);
  }

  const expectedLinkHeader =
    '</.well-known/api-catalog>; rel="api-catalog", <https://api.rate.vn/v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain", </opensearch.xml>; rel="search"; type="application/opensearchdescription+xml"';

  // DOS/Rate#2688, #2703, #3729: Accept: text/markdown negotiates clean Markdown rewrites on
  // negotiable public paths, while browsers / HTML / RSC / prefetch keep HTML
  // with Vary: Accept and HTTP Link discovery headers.
  for (const [negotiablePath, cookieLocale, expectedLocale] of [
    ['/', undefined, 'vi'],
    ['/businesses', undefined, 'vi'],
    ['/businesses/cellphones-com-vn', 'en', 'en'],
    ['/deals', 'en', 'en'],
    ['/compare', undefined, 'vi'],
    ['/compare', 'en', 'en'],
    ['/compare', 'vi', 'vi'],
    ['/inspect', undefined, 'vi'],
    ['/inspect', 'en', 'en'],
    ['/inspect', 'vi', 'vi'],
    ['/leaderboard', 'en', 'en'],
    ['/merchants', undefined, 'vi'],
    ['/developers', 'en', 'en'],
    ['/faq', undefined, 'vi'],
    ['/about-us', 'vi', 'vi'],
    ['/privacy-policy', undefined, 'vi'],
    ['/terms', undefined, 'vi'],
    ['/terms', 'en', 'en'],
    ['/terms', 'vi', 'vi'],
    ['/contact-us', 'en', 'en'],
    ['/merchants/anker.vn', 'en', 'en'],
    ['/compare/nokia-7.2-vs-nokia-8.1', 'vi', 'vi'],
    ['/smartphones', undefined, 'vi'],
    ['/smartphones/nokia-8.1', 'en', 'en'],
  ] as const) {
    const mdHeaders: Record<string, string> = {
      host: 'rate.vn',
      'x-forwarded-proto': 'https',
      accept: 'text/markdown',
    };
    if (cookieLocale) mdHeaders.cookie = `NEXT_LOCALE=${cookieLocale}`;

    const mdRes = localeProxy(
      new NextRequest(`https://rate.vn${negotiablePath}`, {
        headers: mdHeaders,
      })
    );
    assert.equal(mdRes.status, 200);
    assert.equal(
      mdRes.headers.get('x-middleware-rewrite'),
      `https://rate.vn/api/v1/rate/markdown?path=${encodeURIComponent(negotiablePath)}&locale=${expectedLocale}`,
      `${negotiablePath} with Accept: text/markdown rewrites to /api/v1/rate/markdown`
    );
    assert.equal(
      mdRes.headers.get('vary'),
      cookieLocale ? 'Accept' : 'Accept, Accept-Language',
      `${negotiablePath} Markdown rewrite carries expected Vary header`
    );

    const asyncMdRes = await proxy(
      new NextRequest(`https://rate.vn${negotiablePath}`, {
        headers: mdHeaders,
      })
    );
    assert.equal(asyncMdRes.status, 200);
    assert.equal(
      asyncMdRes.headers.get('x-middleware-rewrite'),
      `https://rate.vn/api/v1/rate/markdown?path=${encodeURIComponent(negotiablePath)}&locale=${expectedLocale}`
    );

    const htmlRes = localeProxy(
      new NextRequest(`https://rate.vn${negotiablePath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          ...(cookieLocale ? { cookie: `NEXT_LOCALE=${cookieLocale}` } : {}),
        },
      })
    );
    assert.equal(htmlRes.status, 200);
    const expectedHtmlSuffix = negotiablePath === '/' ? '' : negotiablePath;
    assert.equal(
      htmlRes.headers.get('x-middleware-rewrite'),
      `https://rate.vn/${expectedLocale}${expectedHtmlSuffix}`,
      `${negotiablePath} with browser Accept gets HTML locale rewrite`
    );
    const varyTokens = (htmlRes.headers.get('vary') ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase());
    assert.ok(
      varyTokens.includes('accept'),
      `${negotiablePath} HTML response must include Accept in Vary`
    );
    assert.equal(
      htmlRes.headers.get('link'),
      `${expectedLinkHeader}, <https://rate.vn${negotiablePath}>; rel="alternate"; type="text/markdown"`,
      `${negotiablePath} HTML response carries API discovery + Markdown alternate Link header`
    );
  }

  // Normalized HTML Markdown alternate Link header on trailing-slash / mixed-case paths,
  // and omission of Markdown alternate Link header on non-negotiable HTML pages.
  for (const [rawPath, expectedCleanPath] of [
    ['/DEALS/', '/deals'],
    ['/Smartphones/nokia-8.1/', '/smartphones/nokia-8.1'],
    ['/Businesses/Cellphones-Com-Vn/', '/businesses/cellphones-com-vn'],
  ] as const) {
    const htmlRes = localeProxy(
      new NextRequest(`https://rate.vn${rawPath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/html',
        },
      })
    );
    assert.equal(
      htmlRes.headers.get('link'),
      `${expectedLinkHeader}, <https://rate.vn${expectedCleanPath}>; rel="alternate"; type="text/markdown"`,
      `${rawPath} HTML response emits normalized Markdown alternate Link header`
    );
  }

  // HTML Markdown alternate Link preserves validated resource-selecting query
  // params (leaderboard cat/criterion, deals cat/platform, product ?v=) and
  // strips tracking, unknown, default, or unsafe params.
  for (const [rawUrl, expectedAlternateHref] of [
    [
      'https://rate.vn/leaderboard?cat=laptops&criterion=camera',
      'https://rate.vn/leaderboard?cat=laptops&criterion=camera',
    ],
    [
      'https://rate.vn/LEADERBOARD/?cat=LAPTOPS&criterion=CAMERA&utm_source=x',
      'https://rate.vn/leaderboard?cat=laptops&criterion=camera',
    ],
    [
      'https://rate.vn/leaderboard?cat=__proto__&criterion=evil%0d%0a',
      'https://rate.vn/leaderboard',
    ],
    [
      'https://rate.vn/deals?cat=laptops&platform=shopee&utm_source=ai',
      'https://rate.vn/deals?cat=laptops&platform=shopee',
    ],
    [
      'https://rate.vn/deals?cat=all&platform=unknown&foo=bar',
      'https://rate.vn/deals',
    ],
    [
      'https://rate.vn/smartphones/nokia-8.1?v=128GB&utm_medium=ref',
      'https://rate.vn/smartphones/nokia-8.1?v=128gb',
    ],
    [
      'https://rate.vn/smartphones/nokia-8.1?v=../bad&cat=laptops',
      'https://rate.vn/smartphones/nokia-8.1',
    ],
  ] as const) {
    const htmlRes = localeProxy(
      new NextRequest(rawUrl, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/html',
        },
      })
    );
    assert.equal(
      htmlRes.headers.get('link'),
      `${expectedLinkHeader}, <${expectedAlternateHref}>; rel="alternate"; type="text/markdown"`,
      `${rawUrl} HTML response preserves validated Markdown alternate query params`
    );
  }

  for (const nonNegotiableHtmlPath of [
    '/login',
    '/watchlist',
    '/__nonexistent-agent-probe',
  ]) {
    const htmlRes = localeProxy(
      new NextRequest(`https://rate.vn${nonNegotiableHtmlPath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/html',
        },
      })
    );
    assert.equal(
      htmlRes.headers.get('link'),
      expectedLinkHeader,
      `${nonNegotiableHtmlPath} HTML response must not emit a Markdown alternate Link header`
    );
  }

  // Quality values and RSC/prefetch/method/non-negotiable guards.
  for (const [label, pathName, extraHeaders, method] of [
    [
      'equal q with text/html keeps HTML',
      '/deals',
      { accept: 'text/markdown, text/html' },
      'GET',
    ],
    ['wildcard */* keeps HTML', '/deals', { accept: '*/*' }, 'GET'],
    [
      'RSC: 1 skips Markdown rewrite',
      '/deals',
      { accept: 'text/markdown', rsc: '1' },
      'GET',
    ],
    [
      'Next-Router-Prefetch skips Markdown rewrite',
      '/deals',
      { accept: 'text/markdown', 'next-router-prefetch': '1' },
      'GET',
    ],
    [
      'POST skips Markdown rewrite',
      '/deals',
      { accept: 'text/markdown' },
      'POST',
    ],
    [
      'non-negotiable /login skips Markdown rewrite',
      '/login',
      { accept: 'text/markdown' },
      'GET',
    ],
    [
      'non-negotiable /watchlist skips Markdown rewrite',
      '/watchlist',
      { accept: 'text/markdown' },
      'GET',
    ],
  ] as const) {
    const res = localeProxy(
      new NextRequest(`https://rate.vn${pathName}`, {
        method,
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          ...extraHeaders,
        },
      })
    );
    const rewrite = res.headers.get('x-middleware-rewrite') ?? '';
    assert.equal(
      rewrite.includes('/api/v1/rate/markdown'),
      false,
      `${label} must not rewrite to /api/v1/rate/markdown`
    );
  }

  // DOS/Rate#3729: Agent-friendly Markdown 404 for nonexistent paths with Accept: text/markdown,
  // while known HTML-only routes and browser Accept: text/html keep normal Next.js behavior.
  for (const nonexistentPath of [
    '/__nonexistent-agent-probe',
    '/does-not-exist/nested-route',
    '/businesses/INVALID..SLUG',
  ]) {
    const md404Res = await proxy(
      new NextRequest(`https://rate.vn${nonexistentPath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
          'accept-language': 'en-US,en;q=0.9',
        },
      })
    );
    assert.equal(
      md404Res.status,
      404,
      `${nonexistentPath} with Accept: text/markdown must return HTTP 404`
    );
    assert.equal(
      md404Res.headers.get('content-type'),
      'text/markdown; charset=utf-8',
      `${nonexistentPath} Markdown 404 must set text/markdown content-type`
    );
    assert.equal(
      md404Res.headers.get('vary'),
      'Accept, Accept-Language',
      `${nonexistentPath} Markdown 404 must set Vary: Accept, Accept-Language`
    );
    assert.equal(md404Res.headers.get('cache-control'), 'no-store');
    assert.equal(md404Res.headers.get('x-robots-tag'), 'noindex');
    assert.equal(md404Res.headers.get('link'), expectedLinkHeader);
    const md404Body = await md404Res.text();
    assert.ok(md404Body.length > 20, 'Markdown 404 body must be non-trivial');
    for (const discoveryLink of [
      'https://rate.vn/llms.txt',
      'https://rate.vn/sitemap.xml',
      'https://rate.vn/developers',
      'https://rate.vn/mcp',
      'https://rate.vn/.well-known/mcp/server-card.json',
      'https://rate.vn/api/v1/rate/openapi.json',
      'https://rate.vn/.well-known/mcp.json',
      'https://api.rate.vn/v1/lookup?q=<product-or-brand>',
    ]) {
      assert.ok(
        md404Body.includes(discoveryLink),
        `Markdown 404 body must link ${discoveryLink}`
      );
    }
    assert.equal(
      md404Body.includes('https://rate.vn/api/v1/rate/lookup?q='),
      false,
      'Markdown 404 body must not advertise legacy /api/v1/rate/lookup hint'
    );

    const headMd404Res = localeProxy(
      new NextRequest(`https://rate.vn${nonexistentPath}`, {
        method: 'HEAD',
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(headMd404Res.status, 404);
    assert.equal(
      headMd404Res.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    assert.equal(await headMd404Res.text(), '');

    const browser404Res = localeProxy(
      new NextRequest(`https://rate.vn${nonexistentPath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      })
    );
    assert.equal(
      browser404Res.status,
      200,
      `${nonexistentPath} with browser Accept: text/html must pass through to Next.js 404`
    );
    assert.notEqual(
      browser404Res.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
  }

  // Known HTML-only pages must NOT be converted to 404 under Accept: text/markdown.
  for (const htmlOnlyPath of [
    '/login',
    '/watchlist',
    '/rewards',
    '/requests',
    '/business',
    '/reviewers/tech-reviewer',
  ]) {
    const htmlOnlyRes = localeProxy(
      new NextRequest(`https://rate.vn${htmlOnlyPath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.notEqual(
      htmlOnlyRes.status,
      404,
      `known HTML-only route ${htmlOnlyPath} must not return Markdown 404`
    );
  }

  // Higher explicit q for text/markdown than text/html triggers Markdown rewrite.
  const qPrefRes = localeProxy(
    new NextRequest('https://rate.vn/deals', {
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        accept: 'text/markdown;q=0.9, text/html;q=0.8',
      },
    })
  );
  assert.equal(
    qPrefRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/api/v1/rate/markdown?path=%2Fdeals&locale=vi'
  );

  // DOS/Rate#2987: Internal HMAC-signed negotiated header, canonical Link,
  // Accept-Language negotiation (Markdown only), Vary: Accept, Accept-Language,
  // cookie-locale isolation, and /leaderboard query forwarding.
  for (const negotiablePath of ['/compare', '/smartphones/nokia-8.1']) {
    const negRes = localeProxy(
      new NextRequest(`https://rate.vn${negotiablePath}`, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    const proof = negRes.headers.get(
      `x-middleware-request-${MARKDOWN_NEGOTIATED_HEADER}`
    );
    assert.equal(
      verifyMarkdownNegotiationProof(proof, negotiablePath, 'vi', false),
      true,
      `${negotiablePath} Markdown rewrite sets valid HMAC negotiation proof`
    );
    assert.equal(
      negRes.headers.get(
        `x-middleware-request-${MARKDOWN_COOKIE_LOCALE_HEADER}`
      ),
      null,
      `${negotiablePath} cookieless Markdown rewrite omits cookie-locale flag`
    );
    assert.equal(
      negRes.headers.get('vary'),
      'Accept, Accept-Language',
      `${negotiablePath} cookieless Markdown rewrite varies on Accept and Accept-Language`
    );
    assert.equal(
      negRes.headers.get('link'),
      `${expectedLinkHeader}, <https://rate.vn${negotiablePath}>; rel="canonical"`,
      `${negotiablePath} Markdown rewrite carries discovery + canonical Link header`
    );
  }

  // Client-supplied internal headers are stripped on normal HTML page requests.
  const spoofHtmlRes = localeProxy(
    new NextRequest('https://rate.vn/compare', {
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        accept: 'text/html',
        [MARKDOWN_NEGOTIATED_HEADER]: '1',
        [MARKDOWN_COOKIE_LOCALE_HEADER]: '1',
      },
    })
  );
  assert.equal(
    spoofHtmlRes.headers.get(
      `x-middleware-request-${MARKDOWN_NEGOTIATED_HEADER}`
    ),
    null,
    'HTML request strips spoofed internal negotiated header'
  );
  assert.equal(
    spoofHtmlRes.headers.get(
      `x-middleware-request-${MARKDOWN_COOKIE_LOCALE_HEADER}`
    ),
    null,
    'HTML request strips spoofed internal cookie-locale header'
  );

  // Accept-Language applies ONLY to Accept: text/markdown when NEXT_LOCALE is absent.
  for (const [acceptLang, expectedLocale] of [
    ['en-US,en;q=0.9,vi;q=0.5', 'en'],
    ['fr-FR,cs-CZ;q=0.8,en;q=0.6', 'en'],
    ['en;q=0.8,cs;q=0.9', 'en'],
    ['cs-CZ,cs;q=0.9', 'vi'],
    ['vi-VN,en;q=0.7', 'vi'],
    ['en;q=0,fr;q=0.9', 'vi'],
    ['de-DE,fr-FR;q=0.8', 'vi'],
  ] as const) {
    const langMdRes = localeProxy(
      new NextRequest('https://rate.vn/compare', {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
          'accept-language': acceptLang,
        },
      })
    );
    assert.equal(
      langMdRes.headers.get('x-middleware-rewrite'),
      `https://rate.vn/api/v1/rate/markdown?path=%2Fcompare&locale=${expectedLocale}`,
      `Accept-Language "${acceptLang}" negotiates locale=${expectedLocale} for Markdown`
    );
    assert.equal(langMdRes.headers.get('vary'), 'Accept, Accept-Language');
    const langProof = langMdRes.headers.get(
      `x-middleware-request-${MARKDOWN_NEGOTIATED_HEADER}`
    );
    assert.equal(
      verifyMarkdownNegotiationProof(
        langProof,
        '/compare',
        expectedLocale,
        false
      ),
      true
    );
  }

  // Explicit NEXT_LOCALE cookie overrides Accept-Language, marks cookie-locale,
  // and binds hasCookie=true into the HMAC proof.
  const cookieWinsRes = localeProxy(
    new NextRequest('https://rate.vn/compare', {
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        accept: 'text/markdown',
        'accept-language': 'en-US,en;q=0.9',
        cookie: 'NEXT_LOCALE=vi',
      },
    })
  );
  assert.equal(
    cookieWinsRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/api/v1/rate/markdown?path=%2Fcompare&locale=vi'
  );
  assert.equal(cookieWinsRes.headers.get('vary'), 'Accept');
  assert.equal(
    cookieWinsRes.headers.get(
      `x-middleware-request-${MARKDOWN_COOKIE_LOCALE_HEADER}`
    ),
    '1'
  );
  assert.equal(
    verifyMarkdownNegotiationProof(
      cookieWinsRes.headers.get(
        `x-middleware-request-${MARKDOWN_NEGOTIATED_HEADER}`
      ),
      '/compare',
      'vi',
      true
    ),
    true
  );
  assert.equal(
    verifyMarkdownNegotiationProof(
      cookieWinsRes.headers.get(
        `x-middleware-request-${MARKDOWN_NEGOTIATED_HEADER}`
      ),
      '/compare',
      'vi',
      false
    ),
    false
  );

  // Legacy NEXT_LOCALE=cs cookie is treated as unsupported and falls back cleanly.
  const legacyCsCookieRes = localeProxy(
    new NextRequest('https://rate.vn/compare', {
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        accept: 'text/markdown',
        cookie: 'NEXT_LOCALE=cs',
      },
    })
  );
  assert.equal(
    legacyCsCookieRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/api/v1/rate/markdown?path=%2Fcompare&locale=vi'
  );
  assert.equal(
    legacyCsCookieRes.headers.get('vary'),
    'Accept, Accept-Language'
  );

  // HTML requests without NEXT_LOCALE keep strict 'vi' default even with Accept-Language: en-US.
  const htmlLangIgnoredRes = localeProxy(
    new NextRequest('https://rate.vn/compare', {
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        accept: 'text/html',
        'accept-language': 'en-US,en;q=0.9',
      },
    })
  );
  assert.equal(
    htmlLangIgnoredRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/vi/compare'
  );

  // /leaderboard forwards cat and criterion only on /leaderboard.
  const lbCatRes = localeProxy(
    new NextRequest(
      'https://rate.vn/leaderboard?cat=laptops&criterion=camera',
      {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      }
    )
  );
  assert.equal(
    lbCatRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/api/v1/rate/markdown?path=%2Fleaderboard&locale=vi&cat=laptops&criterion=camera'
  );
  assert.equal(
    lbCatRes.headers.get('link'),
    `${expectedLinkHeader}, <https://rate.vn/leaderboard>; rel="canonical"`
  );

  // /deals forwards validated lowercase cat and platform only on /deals
  // (normalizing case/trailing slash, verifying HMAC proof + HEAD support,
  // and omitting criterion, default "all", unknown, and unsafe inputs).
  for (const [dealsReqUrl, method] of [
    [
      'https://rate.vn/deals?cat=laptops&platform=shopee&criterion=camera',
      'GET',
    ],
    ['https://rate.vn/DEALS/?cat=LAPTOPS&platform=SHOPEE', 'GET'],
    ['https://rate.vn/deals?cat=LAPTOPS&platform=SHOPEE', 'HEAD'],
  ] as const) {
    const dealsFilterRes = localeProxy(
      new NextRequest(dealsReqUrl, {
        method,
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(
      dealsFilterRes.headers.get('x-middleware-rewrite'),
      'https://rate.vn/api/v1/rate/markdown?path=%2Fdeals&locale=vi&cat=laptops&platform=shopee',
      `${method} ${dealsReqUrl} must normalize and forward cat + platform`
    );
    assert.equal(
      dealsFilterRes.headers.get('link'),
      `${expectedLinkHeader}, <https://rate.vn/deals>; rel="canonical"`
    );
    assert.equal(
      verifyMarkdownNegotiationProof(
        dealsFilterRes.headers.get(
          `x-middleware-request-${MARKDOWN_NEGOTIATED_HEADER}`
        ),
        '/deals',
        'vi',
        false
      ),
      true,
      `${method} ${dealsReqUrl} must attach a valid HMAC negotiation proof`
    );
  }

  for (const omittedDealsUrl of [
    'https://rate.vn/deals?cat=all&platform=all',
    'https://rate.vn/deals?cat=unknown-cat&platform=unknown-mall',
    'https://rate.vn/deals?cat=toString&platform=valueOf',
    'https://rate.vn/deals?cat=__proto__&platform=constructor',
    'https://rate.vn/deals?cat=prototype&platform=   ',
    'https://rate.vn/deals?cat=laptops%0d%0a&platform=shopee%00',
    `https://rate.vn/deals?cat=${'a'.repeat(65)}&platform=${'b'.repeat(65)}`,
  ]) {
    const res = localeProxy(
      new NextRequest(omittedDealsUrl, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(
      res.headers.get('x-middleware-rewrite'),
      'https://rate.vn/api/v1/rate/markdown?path=%2Fdeals&locale=vi',
      `${omittedDealsUrl} must omit invalid, default, or unsafe /deals query params`
    );
  }

  const nonFilterQueryRes = localeProxy(
    new NextRequest(
      'https://rate.vn/compare?cat=laptops&criterion=camera&platform=shopee',
      {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      }
    )
  );
  assert.equal(
    nonFilterQueryRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/api/v1/rate/markdown?path=%2Fcompare&locale=vi'
  );

  // Category/item product routes forward valid ?v= while keeping canonical Link header
  // consolidated to cleanNegotiablePath, and omit ?v= when absent, invalid, or unsafe.
  const productVariantRes = localeProxy(
    new NextRequest('https://rate.vn/smartphones/iphone-16?v=256GB', {
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        accept: 'text/markdown',
      },
    })
  );
  assert.equal(
    productVariantRes.headers.get('x-middleware-rewrite'),
    'https://rate.vn/api/v1/rate/markdown?path=%2Fsmartphones%2Fiphone-16&locale=vi&v=256gb'
  );
  assert.equal(
    productVariantRes.headers.get('link'),
    `${expectedLinkHeader}, <https://rate.vn/smartphones/iphone-16>; rel="canonical"`
  );

  for (const omittedVariantUrl of [
    'https://rate.vn/smartphones/iphone-16',
    'https://rate.vn/smartphones/iphone-16?v=../bad',
    'https://rate.vn/smartphones/iphone-16?v=__proto__',
    'https://rate.vn/smartphones/iphone-16?v=constructor',
    'https://rate.vn/merchants/m-123?v=256gb',
    'https://rate.vn/compare/a-vs-b?v=256gb',
  ]) {
    const res = localeProxy(
      new NextRequest(omittedVariantUrl, {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    const rewrite = res.headers.get('x-middleware-rewrite') ?? '';
    assert.equal(
      rewrite.includes('&v='),
      false,
      `${omittedVariantUrl} must not forward ?v= in rewrite (${rewrite})`
    );
  }

  const { default: robots } = await import('../../app/robots');
  const prevVercelEnv = process.env.VERCEL_ENV;
  try {
    process.env.VERCEL_ENV = 'production';
    const prodRobots = robots();
    const expectedAllow = [
      '/',
      '/businesses',
      '/businesses/',
      '/mcp',
      '/llms.txt',
      '/llms-full.txt',
      '/.well-known/mcp.json',
      '/.well-known/mcp/server-card.json',
      '/.well-known/agent-card.json',
      '/.well-known/ai-plugin.json',
      '/.well-known/api-catalog',
      '/.well-known/security.txt',
      '/api/v1/rate/openapi.json',
      '/api/v1/rate/og?',
      '/api/v1/rate/businesses?',
      '/api/v1/rate/lookup?',
      '/api/v1/rate/inspect?',
      '/api/v1/rate/products?',
      '/api/v1/rate/leaderboard?',
      '/api/v1/rate/merchants?',
      '/api/v1/rate/merchants/directory?',
      '/api/v1/rate/requests?',
      '/api/v1/rate/chains/',
      '/manifest.webmanifest',
      '/opensearch.xml',
    ];
    const expectedDisallow = [
      '/login',
      '/register',
      '/forgot-password',
      '/two-factor-auth',
      '/account',
      '/admin',
      '/email/',
      '/business$',
      '/business/',
      '/business?',
      '/watchlist',
      '/api/mcp$',
      '/api/mcp/',
      '/api/mcp?',
      '/api/watchlist',
      '/api/alerts',
      '/api/v1/auth',
      '/api/csp-report',
      '/api/compare-selection$',
      '/api/deals-rows$',
      '/api/leaderboard-rows$',
      '/api/reviews/',
      '/api/v1/rate/admin',
      '/api/v1/rate/email/',
      '/api/v1/rate/onboarding/',
      '/api/v1/rate/rewards/',
      '/api/v1/rate/business$',
      '/api/v1/rate/business/',
      '/api/v1/rate/business?',
      '/api/v1/rate/revalidate',
      '/api/v1/rate/watchlist$',
      '/api/v1/rate/watchlist/unsubscribe',
      '/api/v1/rate/watchlist/intent-',
      '/api/v1/rate/assistant',
      '/api/v1/rate/extension',
      '/api/v1/rate/telemetry',
      '/api/v1/rate/combo-cart$',
      '/api/v1/rate/requests/',
      '/api/v1/rate/reviewers/',
      '/api/v1/rate/reviews/',
      '/api/v1/rate/og$',
      '/api/v1/rate/compare$',
      '/api/v1/rate/versus$',
      '/api/v1/rate/lookup$',
      '/api/v1/rate/inspect$',
      '/api/v1/rate/markdown$',
      '/api/v1/rate/origin-lookup$',
      '/api/v1/rate/reviews$',
      '/api/v1/rate/buy-or-wait$',
      '/*?sort=',
      '/*&sort=',
      '/*?brand=',
      '/*&brand=',
      '/*?brands=',
      '/*&brands=',
      '/*?minPrice=',
      '/*&minPrice=',
      '/*?maxPrice=',
      '/*&maxPrice=',
      '/*?rating=',
      '/*&rating=',
      '/*?ram=',
      '/*&ram=',
      '/*?storage=',
      '/*&storage=',
      '/*?q=',
      '/*&q=',
      '/*?province=',
      '/*&province=',
      '/*?district=',
      '/*&district=',
      '/*?sector=',
      '/*&sector=',
      '/*?type=',
      '/*&type=',
      '/*?has5g=',
      '/*&has5g=',
      '/*?highRefresh=',
      '/*&highRefresh=',
      '/*?bigBattery=',
      '/*&bigBattery=',
      '/*?fastCharge=',
      '/*&fastCharge=',
      '/*?hasNfc=',
      '/*&hasNfc=',
      '/*?compactScreen=',
      '/*&compactScreen=',
      '/*?rel_',
      '/*&rel_',
      '/compare?slugs=',
      '/compare?*&slugs=',
      '/compare?cat=',
      '/compare?*&cat=',
      '/compare?category=',
      '/compare?*&category=',
      '/deals?cat=',
      '/deals?*&cat=',
      '/deals?platform=',
      '/deals?*&platform=',
    ];
    const expectedAiCrawlers = [
      'GoogleOther',
      'Bingbot',
      'GPTBot',
      'OAI-SearchBot',
      'ChatGPT-User',
      'ClaudeBot',
      'Claude-SearchBot',
      'Claude-User',
      'PerplexityBot',
      'Perplexity-User',
      'MistralAI-User',
      'Google-Extended',
      'Applebot',
      'Applebot-Extended',
      'Amazonbot',
      'Meta-ExternalAgent',
      'DeepSeekBot',
      'DuckAssistBot',
      'cohere-ai',
      'Diffbot',
    ];
    assert.deepEqual(prodRobots.rules, [
      {
        userAgent: '*',
        allow: expectedAllow,
        disallow: expectedDisallow,
      },
      ...expectedAiCrawlers.map((userAgent) => ({
        userAgent,
        allow: expectedAllow,
        disallow: expectedDisallow,
      })),
    ]);
    assert.equal(prodRobots.sitemap, 'https://rate.vn/sitemap.xml');

    const prodRules = prodRobots.rules;
    assert.ok(Array.isArray(prodRules));
    for (const aiCrawler of expectedAiCrawlers) {
      const rule = prodRules.find((r) => r.userAgent === aiCrawler);
      assert.ok(
        rule,
        `robots.ts must include explicit allow rule for ${aiCrawler}`
      );
      assert.deepEqual(rule.allow, expectedAllow);
      assert.equal(
        Array.isArray(rule.disallow) && rule.disallow.includes('/'),
        false,
        `robots.ts must not block ${aiCrawler}`
      );
    }

    process.env.VERCEL_ENV = 'preview';
    const previewRobots = robots();
    assert.deepEqual(previewRobots.rules, {
      userAgent: '*',
      disallow: '/',
    });
  } finally {
    if (prevVercelEnv === undefined) {
      delete process.env.VERCEL_ENV;
    } else {
      process.env.VERCEL_ENV = prevVercelEnv;
    }
  }

  // DOS/Rate#3335: proxy hardening guards (lone surrogates, control chars,
  // prototype-pollution keys, -0/invalid ports, revoked Proxies & throwing getters).
  for (const validHost of [
    'rate.vn',
    'rate.vn:443',
    'sub.rate.vn:8443',
    'localhost',
    'localhost:3000',
    '127.0.0.1:8080',
    '[::1]',
    '[::1]:3000',
  ]) {
    assert.equal(sanitizeHostHeader(validHost), validHost);
  }
  for (const badHost of [
    '',
    'rate.vn\uD800',
    '\uDC00rate.vn',
    'rate\uD800.vn',
    'rate.vn\r\nX-Evil: 1',
    'rate.vn\0',
    'rate.vn\t',
    '__proto__',
    'constructor',
    'prototype',
    'CONSTRUCTOR',
    'PROTOTYPE',
    'constructor:443',
    'prototype:8080',
    'rate.vn:-0',
    'rate.vn:0',
    'rate.vn:080',
    'rate.vn:65536',
    'rate.vn:99999',
    '[::1]:-0',
    '[::1]:0',
    '[::1]:080',
    '[::1]:65536',
    'user:pass@rate.vn',
    'rate.vn/path',
    'rate.vn?q=1',
    'rate.vn#frag',
    null,
    undefined,
    123,
    {},
  ]) {
    assert.equal(
      sanitizeHostHeader(badHost),
      null,
      `sanitizeHostHeader must reject ${String(badHost)}`
    );
  }

  for (const validLocal of [
    'localhost',
    'LOCALHOST:3000',
    '127.0.0.1',
    '127.0.0.1:8080',
    '[::1]',
    '[::1]:3000',
  ]) {
    assert.equal(isLocalHostHeader(validLocal), true);
  }
  for (const badLocal of [
    '',
    'rate.vn',
    'localhost\uD800',
    '\uDC00localhost',
    'localhost\r\n',
    'localhost\0',
    '__proto__',
    'constructor',
    'prototype',
    'localhost:-0',
    'localhost:0',
    'localhost:080',
    'localhost:65536',
    '127.0.0.1:0',
    '127.0.0.1:-0',
    '[::1]:0',
    '[::1]:080',
    '[::1]:-0',
    null,
    undefined,
    3000,
  ]) {
    assert.equal(
      isLocalHostHeader(badLocal),
      false,
      `isLocalHostHeader must reject ${String(badLocal)}`
    );
  }

  for (const validProto of [
    'https',
    'HTTPS',
    'https, http',
    ' https , http ',
  ]) {
    assert.equal(isHttpsForwardedProto(validProto), true);
  }
  for (const badProto of [
    null,
    '',
    'http',
    'https\uD800',
    'https, \uDC00',
    'https\r\nX-Evil: 1',
    'https, \0',
    'https\t',
    '__proto__',
    'constructor',
    'prototype',
    'https, __proto__',
    'https, constructor',
    'https, PROTOTYPE',
    123 as unknown as string,
  ]) {
    assert.equal(
      isHttpsForwardedProto(badProto),
      false,
      `isHttpsForwardedProto must reject ${String(badProto)}`
    );
  }

  for (const badDirectPath of [
    '',
    '/api/health\uD800',
    '/.well-known/mcp.json\uDC00',
    '/llms.txt\uD800',
    '/api/health\r\nX-Evil: 1',
    '/api/health\0',
    '/.well-known/mcp.json\t',
    '/api/__proto__',
    '/api/constructor',
    '/api/prototype',
    '/api/v1/CONSTRUCTOR',
    '/.well-known/__proto__',
    '/.well-known/prototype',
    `/${'a'.repeat(2100)}`,
    null as unknown as string,
  ]) {
    assert.equal(
      isDirectNonLocalePath(badDirectPath),
      false,
      `isDirectNonLocalePath must reject ${String(badDirectPath)}`
    );
  }

  // applySupabaseSessionUpdates: revoked Proxies, throwing getters, lone surrogates,
  // control chars, prototype-pollution keys, and -0 cookie options.
  {
    const req = new NextRequest('https://rate.vn/smartphones');
    const res = NextResponse.next();

    const { proxy: revokedCookies, revoke: revokeCookies } = Proxy.revocable(
      [] as unknown[],
      {}
    );
    revokeCookies();
    const { proxy: revokedHeaders, revoke: revokeHeaders } = Proxy.revocable(
      {} as Record<string, string>,
      {}
    );
    revokeHeaders();
    assert.doesNotThrow(() => {
      applySupabaseSessionUpdates(req, res, revokedCookies, revokedHeaders);
    });

    const { proxy: revokedEntry, revoke: revokeEntry } = Proxy.revocable(
      { name: 'sb-revoked', value: 'v' },
      {}
    );
    revokeEntry();
    const { proxy: revokedOptions, revoke: revokeOptions } = Proxy.revocable(
      { path: '/' },
      {}
    );
    revokeOptions();

    const throwingNameEntry = Object.defineProperty({ value: 'ok' }, 'name', {
      enumerable: true,
      get() {
        throw new Error('boom-name');
      },
    });
    const throwingOptionsEntry = {
      name: 'sb-valid-with-bad-opts',
      value: 'tok-1',
      options: Object.defineProperties(
        { path: '/', maxAge: -0, httpOnly: true },
        {
          domain: {
            enumerable: true,
            get() {
              throw new Error('boom-domain');
            },
          },
        }
      ),
    };
    const throwingHeaders = Object.defineProperties(
      {
        'Cache-Control': 'private, no-store',
        __proto__: 'evil',
        constructor: 'evil',
        prototype: 'evil',
        'X-Bad-Ctrl': 'val\r\nX-Injected: 1',
        'X-Bad-Surrogate': 'val\uD800',
        'X-Bad-Key\uDC00': 'ok',
      },
      {
        'X-Throw': {
          enumerable: true,
          get() {
            throw new Error('boom-header');
          },
        },
      }
    );

    assert.doesNotThrow(() => {
      applySupabaseSessionUpdates(
        req,
        res,
        [
          revokedEntry,
          throwingNameEntry,
          { name: '__proto__', value: 'bad' },
          { name: 'constructor', value: 'bad' },
          { name: 'prototype', value: 'bad' },
          { name: 'sb-ctrl\r\n', value: 'bad' },
          { name: 'sb-surrogate\uD800', value: 'bad' },
          { name: 'sb-bad-val', value: 'bad\0' },
          { name: 'sb-bad-val-surr', value: 'bad\uDC00' },
          {
            name: 'sb-revoked-opts',
            value: 'tok-revoked-opts',
            options: revokedOptions,
          },
          throwingOptionsEntry,
          {
            name: 'sb-good',
            value: 'tok-good',
            options: { path: '/', maxAge: 3600, sameSite: 'lax' as const },
          },
        ],
        throwingHeaders
      );
    });

    assert.equal(req.cookies.get('sb-good')?.value, 'tok-good');
    assert.equal(res.cookies.get('sb-good')?.value, 'tok-good');
    assert.equal(req.cookies.get('sb-revoked-opts')?.value, 'tok-revoked-opts');
    assert.equal(req.cookies.get('sb-valid-with-bad-opts')?.value, 'tok-1');
    assert.equal(res.cookies.get('sb-valid-with-bad-opts')?.maxAge, undefined);
    assert.equal(req.cookies.get('constructor'), undefined);
    assert.equal(req.cookies.get('prototype'), undefined);
    assert.equal(req.cookies.get('sb-bad-val'), undefined);
    assert.equal(req.cookies.get('sb-bad-val-surr'), undefined);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('constructor'), null);
    assert.equal(res.headers.get('prototype'), null);
    assert.equal(res.headers.get('x-bad-ctrl'), null);
    assert.equal(res.headers.get('x-bad-surrogate'), null);
    assert.equal(res.headers.get('x-throw'), null);
  }

  // appendVaryHeader / appendLinkHeader guards.
  {
    const res = NextResponse.next();
    appendVaryHeader(res, 'Accept');
    appendVaryHeader(res, 'accept');
    appendVaryHeader(res, 'Accept-Language');
    for (const badToken of [
      '',
      '   ',
      'Accept, Cookie',
      'Accept\r\nX-Evil: 1',
      'Accept\0',
      'Accept\uD800',
      '\uDC00Accept',
      '__proto__',
      'constructor',
      'prototype',
      null as unknown as string,
    ]) {
      appendVaryHeader(res, badToken);
    }
    assert.equal(res.headers.get('vary'), 'Accept, Accept-Language');

    appendLinkHeader(res, '</llms.txt>; rel="alternate"');
    for (const badLink of [
      '',
      '   ',
      '</bad>\r\nX-Evil: 1',
      '</bad>\0',
      '</bad>\uD800',
      '\uDC00</bad>',
      '__proto__',
      'constructor',
      'prototype',
      null as unknown as string,
    ]) {
      appendLinkHeader(res, badLink);
    }
    assert.equal(res.headers.get('link'), '</llms.txt>; rel="alternate"');

    const { proxy: revokedRes, revoke: revokeRes } = Proxy.revocable(
      { headers: new Headers() },
      {}
    );
    revokeRes();
    assert.doesNotThrow(() => {
      appendVaryHeader(revokedRes, 'Accept');
      appendLinkHeader(revokedRes, '</llms.txt>; rel="alternate"');
    });

    const throwingHeadersRes = {
      get headers(): Headers {
        throw new Error('boom-headers');
      },
    };
    assert.doesNotThrow(() => {
      appendVaryHeader(throwingHeadersRes, 'Accept');
      appendLinkHeader(throwingHeadersRes, '</llms.txt>; rel="alternate"');
    });
  }

  // prefersMcpSubdomainMarkdown & mcp.rate.vn Markdown discovery/404s (#4589)
  {
    assert.equal(prefersMcpSubdomainMarkdown('text/markdown'), true);
    assert.equal(
      prefersMcpSubdomainMarkdown('text/markdown, text/html;q=0.8'),
      true
    );
    assert.equal(
      prefersMcpSubdomainMarkdown(
        'text/markdown;q=0.9, application/json;q=0.5'
      ),
      true
    );
    assert.equal(prefersMcpSubdomainMarkdown('text/markdown, */*;q=0.1'), true);
    assert.equal(prefersMcpSubdomainMarkdown('application/json'), false);
    assert.equal(prefersMcpSubdomainMarkdown('text/event-stream'), false);
    assert.equal(
      prefersMcpSubdomainMarkdown('application/json, text/markdown'),
      false
    );
    assert.equal(
      prefersMcpSubdomainMarkdown('text/event-stream, text/markdown'),
      false
    );
    assert.equal(
      prefersMcpSubdomainMarkdown('text/html, text/markdown'),
      false
    );
    assert.equal(prefersMcpSubdomainMarkdown('text/markdown;q=0'), false);
    assert.equal(
      prefersMcpSubdomainMarkdown('text/markdown;q=0.5, application/json;q=1.'),
      false
    );
    assert.equal(
      prefersMcpSubdomainMarkdown(
        'application/example;notes="a,text/markdown,b"'
      ),
      false
    );
    assert.equal(
      prefersMcpSubdomainMarkdown(
        `text/markdown;q=0.1, application/example;pad=${'x'.repeat(2020)}, text/event-stream`
      ),
      false
    );
    assert.equal(prefersMcpSubdomainMarkdown('*/*'), false);
    assert.equal(prefersMcpSubdomainMarkdown(null), false);

    const expectedMcpLinkHeader =
      '</.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/api-catalog>; rel="api-catalog", <https://api.rate.vn/v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain"';

    const mcpMdRes = localeProxy(
      new NextRequest('https://mcp.rate.vn/', {
        method: 'GET',
        headers: {
          host: 'mcp.rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(mcpMdRes.status, 200);
    assert.equal(
      mcpMdRes.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    assert.equal(mcpMdRes.headers.get('vary'), 'Accept');
    assert.equal(
      mcpMdRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(mcpMdRes.headers.get('link'), expectedMcpLinkHeader);

    const mcpBareGetRes = localeProxy(
      new NextRequest('https://mcp.rate.vn/', {
        method: 'GET',
        headers: {
          host: 'mcp.rate.vn',
          'x-forwarded-proto': 'https',
        },
      })
    );
    assert.equal(
      mcpBareGetRes.headers.get('x-middleware-rewrite'),
      'https://mcp.rate.vn/api/mcp'
    );
    assert.equal(mcpBareGetRes.headers.get('vary'), 'Accept');
    assert.equal(
      mcpBareGetRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(mcpBareGetRes.headers.get('link'), expectedMcpLinkHeader);

    for (const parityPath of ['/llms-full.txt', '/.well-known/api-catalog']) {
      const parityRes = localeProxy(
        new NextRequest(`https://mcp.rate.vn${parityPath}`, {
          method: 'GET',
          headers: {
            host: 'mcp.rate.vn',
            'x-forwarded-proto': 'https',
          },
        })
      );
      assert.equal(parityRes.status, 200);
      assert.equal(parityRes.headers.get('x-middleware-next'), '1');
      assert.equal(parityRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    }

    const mcpNotFoundMdRes = localeProxy(
      new NextRequest('https://mcp.rate.vn/does-not-exist', {
        method: 'GET',
        headers: {
          host: 'mcp.rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(mcpNotFoundMdRes.status, 404);
    assert.equal(
      mcpNotFoundMdRes.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    assert.equal(mcpNotFoundMdRes.headers.get('vary'), 'Accept');
    assert.equal(
      mcpNotFoundMdRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(mcpNotFoundMdRes.headers.get('link'), expectedMcpLinkHeader);

    const mcpNotFoundJsonRes = localeProxy(
      new NextRequest('https://mcp.rate.vn/does-not-exist', {
        method: 'GET',
        headers: {
          host: 'mcp.rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'application/json',
        },
      })
    );
    assert.equal(mcpNotFoundJsonRes.status, 404);
    assert.equal(
      mcpNotFoundJsonRes.headers.get('content-type'),
      'application/json; charset=utf-8'
    );
    assert.equal(mcpNotFoundJsonRes.headers.get('vary'), 'Accept');
    assert.equal(
      mcpNotFoundJsonRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(
      mcpNotFoundJsonRes.headers.get('access-control-expose-headers'),
      'Content-Signal, Link'
    );
    assert.equal(mcpNotFoundJsonRes.headers.get('link'), expectedMcpLinkHeader);
    assert.equal(mcpNotFoundJsonRes.headers.get('cache-control'), 'no-store');

    for (const [method, expectedStatus] of [
      ['GET', 200],
      ['HEAD', 200],
      ['OPTIONS', 204],
      ['POST', 405],
    ] as const) {
      const robotsRes = localeProxy(
        new NextRequest('https://mcp.rate.vn/robots.txt', {
          method,
          headers: {
            host: 'mcp.rate.vn',
            'x-forwarded-proto': 'https',
          },
        })
      );
      assert.equal(
        robotsRes.status,
        expectedStatus,
        `${method} mcp.rate.vn/robots.txt`
      );
      assert.equal(
        robotsRes.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes',
        `${method} mcp.rate.vn/robots.txt Content-Signal`
      );
      assert.equal(
        robotsRes.headers.get('link'),
        expectedMcpLinkHeader,
        `${method} mcp.rate.vn/robots.txt Link`
      );
      assert.equal(
        robotsRes.headers.get('access-control-expose-headers'),
        'Content-Signal, Link',
        `${method} mcp.rate.vn/robots.txt Access-Control-Expose-Headers`
      );
    }
  }

  // api.rate.vn/ root Content-Signal, discovery Link, and CORS expose parity (#6646)
  {
    const expectedApiLinkHeader =
      '</.well-known/api-catalog>; rel="api-catalog", </v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", <https://rate.vn/llms.txt>; rel="alternate"; type="text/plain", <https://rate.vn/llms-full.txt>; rel="alternate"; type="text/plain"';
    const expectedContentSignal = 'ai-train=yes, search=yes, ai-input=yes';
    const expectedExposeHeaders = 'Content-Signal, Link';

    for (const [method, expectedStatus] of [
      ['GET', 200],
      ['HEAD', 200],
      ['OPTIONS', 204],
    ] as const) {
      const res = localeProxy(
        new NextRequest('https://api.rate.vn/', {
          method,
          headers: {
            host: 'api.rate.vn',
            'x-forwarded-proto': 'https',
          },
        })
      );
      assert.equal(res.status, expectedStatus, `${method} api.rate.vn/`);
      assert.equal(
        res.headers.get('content-signal'),
        expectedContentSignal,
        `${method} api.rate.vn/ Content-Signal`
      );
      assert.equal(
        res.headers.get('link'),
        expectedApiLinkHeader,
        `${method} api.rate.vn/ Link`
      );
      assert.equal(
        res.headers.get('access-control-expose-headers'),
        expectedExposeHeaders,
        `${method} api.rate.vn/ Access-Control-Expose-Headers`
      );
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-allow-methods'),
        'GET, HEAD, OPTIONS'
      );
      assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      if (method === 'OPTIONS') {
        assert.equal(
          res.headers.get('allow'),
          'GET, HEAD, OPTIONS',
          'OPTIONS api.rate.vn/ Allow'
        );
        assert.equal(
          res.headers.get('access-control-allow-headers'),
          'Content-Type, Accept, Authorization, X-Rate-Extension-Version',
          'OPTIONS api.rate.vn/ Access-Control-Allow-Headers'
        );
      }
    }

    const postRes = localeProxy(
      new NextRequest('https://api.rate.vn/', {
        method: 'POST',
        headers: {
          host: 'api.rate.vn',
          'x-forwarded-proto': 'https',
        },
      })
    );
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal(postRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(postRes.headers.get('content-signal'), expectedContentSignal);
    assert.equal(postRes.headers.get('link'), expectedApiLinkHeader);
    assert.equal(
      postRes.headers.get('access-control-expose-headers'),
      expectedExposeHeaders
    );

    const apiNotFoundRes = localeProxy(
      new NextRequest('https://api.rate.vn/does-not-exist', {
        method: 'GET',
        headers: {
          host: 'api.rate.vn',
          'x-forwarded-proto': 'https',
        },
      })
    );
    assert.equal(apiNotFoundRes.status, 404);
    assert.equal(
      apiNotFoundRes.headers.get('content-type'),
      'application/json; charset=utf-8'
    );
    assert.equal(apiNotFoundRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      apiNotFoundRes.headers.get('x-robots-tag'),
      'noindex, nofollow'
    );
    assert.equal(
      apiNotFoundRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    assert.equal(
      apiNotFoundRes.headers.get('content-signal'),
      expectedContentSignal
    );
    assert.equal(
      apiNotFoundRes.headers.get('access-control-expose-headers'),
      expectedExposeHeaders
    );
    assert.equal(apiNotFoundRes.headers.get('link'), expectedApiLinkHeader);

    for (const [method, expectedStatus] of [
      ['GET', 200],
      ['HEAD', 200],
      ['OPTIONS', 204],
      ['POST', 405],
    ] as const) {
      const robotsRes = localeProxy(
        new NextRequest('https://api.rate.vn/robots.txt', {
          method,
          headers: {
            host: 'api.rate.vn',
            'x-forwarded-proto': 'https',
          },
        })
      );
      assert.equal(
        robotsRes.status,
        expectedStatus,
        `${method} api.rate.vn/robots.txt`
      );
      assert.equal(
        robotsRes.headers.get('content-signal'),
        expectedContentSignal,
        `${method} api.rate.vn/robots.txt Content-Signal`
      );
      assert.equal(
        robotsRes.headers.get('link'),
        expectedApiLinkHeader,
        `${method} api.rate.vn/robots.txt Link`
      );
      assert.equal(
        robotsRes.headers.get('access-control-expose-headers'),
        expectedExposeHeaders,
        `${method} api.rate.vn/robots.txt Access-Control-Expose-Headers`
      );
    }
  }

  // rate.vn/mcp and /mcp/ protocol rewrites carry Content-Signal and Link parity (#6739)
  {
    const expectedContentSignal = 'ai-train=yes, search=yes, ai-input=yes';
    for (const [label, url, method, accept] of [
      ['POST /mcp', 'https://rate.vn/mcp', 'POST', 'application/json'],
      ['POST /mcp/', 'https://rate.vn/mcp/', 'POST', 'application/json'],
      [
        'GET /mcp Accept: application/json',
        'https://rate.vn/mcp',
        'GET',
        'application/json',
      ],
    ] as const) {
      const req = new NextRequest(url, {
        method,
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept,
        },
      });
      const res = await proxy(req);
      assert.equal(res.status, 200, `${label} status`);
      assert.equal(
        res.headers.get('x-middleware-rewrite'),
        'https://rate.vn/api/mcp',
        `${label} rewrite target`
      );
      assert.equal(
        res.headers.get('x-robots-tag'),
        'noindex, nofollow',
        `${label} X-Robots-Tag`
      );
      assert.equal(
        res.headers.get('content-signal'),
        expectedContentSignal,
        `${label} Content-Signal`
      );
      assert.equal(
        res.headers.get('link'),
        expectedLinkHeader,
        `${label} Link`
      );
      assert.equal(res.headers.get('vary'), 'Accept', `${label} Vary`);
    }
  }

  console.warn(
    '  ✅ proxy dotted-slug routing, AI discovery & CSP suite passed'
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
