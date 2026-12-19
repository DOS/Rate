import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';

Object.assign(globalThis, { AsyncLocalStorage });

// Enforced Content Security Policy (DOS/Rate#1311, DOS/Rate#3793): a fresh nonce
// per dynamic request on both the forwarded request (for Next.js) and the response,
// cached ISR routes with script-src-attr 'none', emergency rollback via
// RATE_CSP_REPORT_ONLY=1, and a sampled report endpoint.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://abc.supabase.co';
// Every page view is in the report sample unless a test says otherwise (DOS/Rate#2239).
process.env.CSP_REPORT_SAMPLE_RATE = '1';

async function main() {
  const {
    buildContentSecurityPolicy,
    buildInlineScriptPolicy,
    buildPageMetaCsp,
    buildReportOnlyCsp,
    buildReportingEndpoints,
    createCspNonce,
    cspReportSampleRate,
    isCspReportOnlyMode,
    resolveCspHeader,
    shouldSendCspReports,
    CSP_ENFORCE_HEADER,
    CSP_HEADER,
    CSP_REPORT_ONLY_HEADER,
    DEFAULT_CSP_REPORT_SAMPLE_RATE,
    REPORTING_ENDPOINTS_HEADER,
    PAGE_META_CSP,
    STATIC_CSP,
  } = await import('../csp');

  assert.equal(CSP_ENFORCE_HEADER, 'Content-Security-Policy');
  assert.equal(CSP_REPORT_ONLY_HEADER, 'Content-Security-Policy-Report-Only');
  assert.equal(CSP_HEADER, CSP_ENFORCE_HEADER, 'enforced by default (#3793)');
  assert.equal(isCspReportOnlyMode(undefined), false);
  assert.equal(isCspReportOnlyMode(''), false);
  assert.equal(isCspReportOnlyMode('0'), false);
  assert.equal(isCspReportOnlyMode('false'), false);
  assert.equal(isCspReportOnlyMode('yes'), false);
  assert.equal(isCspReportOnlyMode('1\u0000'), false);
  assert.equal(isCspReportOnlyMode('1\uD800'), false);
  assert.equal(isCspReportOnlyMode('1'), true);
  assert.equal(isCspReportOnlyMode(' true '), true);
  assert.equal(isCspReportOnlyMode('TRUE'), true);
  assert.equal(resolveCspHeader(undefined), CSP_ENFORCE_HEADER);
  assert.equal(resolveCspHeader('0'), CSP_ENFORCE_HEADER);
  assert.equal(resolveCspHeader('1'), CSP_REPORT_ONLY_HEADER);
  assert.equal(resolveCspHeader('true'), CSP_REPORT_ONLY_HEADER);

  // Sentry DSN adds only its http(s) origin (never the public-key username) to connect-src.
  const withSentry = buildContentSecurityPolicy('n0nce', {
    supabaseUrl: 'https://abc.supabase.co/rest/v1',
    sentryDsn: 'https://publicKey123@o456.ingest.us.sentry.io/789',
  });
  assert.match(
    withSentry,
    /connect-src 'self' https:\/\/doschain\.com https:\/\/abc\.supabase\.co wss:\/\/abc\.supabase\.co https:\/\/o456\.ingest\.us\.sentry\.io;/
  );
  assert.doesNotMatch(withSentry, /publicKey123/);
  // Hostile or password-bearing Sentry DSNs are ignored.
  for (const badDsn of [
    'javascript:alert(1)',
    'https://user:pass@o456.ingest.sentry.io/1',
    'https://key@o456.ingest.sentry.io/1; script-src *',
    'https://key@o456.ingest.sentry.io/1\uD800',
  ]) {
    assert.match(
      buildContentSecurityPolicy('n0nce', { sentryDsn: badDsn }),
      /connect-src 'self' https:\/\/doschain\.com;/
    );
  }

  // Preview mode allows Vercel Toolbar hosts without affecting production defaults.
  const previewCached = buildContentSecurityPolicy('', {
    cached: true,
    preview: true,
  });
  assert.match(
    previewCached,
    /script-src 'self' 'unsafe-inline' https:\/\/vercel\.live;/
  );
  assert.match(
    previewCached,
    /style-src 'self' 'unsafe-inline' https:\/\/vercel\.live;/
  );
  assert.match(
    previewCached,
    /font-src 'self' data: https:\/\/vercel\.live https:\/\/assets\.vercel\.com;/
  );
  assert.match(
    previewCached,
    /connect-src 'self' https:\/\/doschain\.com https:\/\/vercel\.live wss:\/\/ws-us3\.pusher\.com;/
  );
  assert.match(previewCached, /frame-src 'self' https:\/\/vercel\.live;/);
  const prodCached = buildContentSecurityPolicy('', { cached: true });
  assert.doesNotMatch(prodCached, /vercel\.live|pusher\.com|assets\.vercel/);

  const a = createCspNonce();
  const b = createCspNonce();
  assert.notEqual(a, b, 'a fresh nonce per request');
  assert.match(a, /^[A-Za-z0-9+/]{22}==$/, '128 random bits, base64');

  const policy = buildContentSecurityPolicy('n0nce', {
    supabaseUrl: 'https://abc.supabase.co/rest/v1',
  });
  const directive = (name: string) =>
    policy
      .split('; ')
      .find((d) => d.startsWith(`${name} `))
      ?.slice(name.length + 1);
  const { THEME_INIT_SCRIPT, THEME_INIT_SCRIPT_HASH } =
    await import('../theme');
  assert.equal(
    directive('script-src'),
    `'self' 'nonce-n0nce' ${THEME_INIT_SCRIPT_HASH} 'strict-dynamic'`,
    'scripts: the nonce and the theme script hash, never unsafe-inline or unsafe-eval in production'
  );
  // The hash must be the theme script's own, or the script is blocked once
  // the policy is enforced (DOS/Rate#1435).
  const { createHash } = await import('node:crypto');
  assert.equal(
    THEME_INIT_SCRIPT_HASH,
    `'sha256-${createHash('sha256').update(THEME_INIT_SCRIPT).digest('base64')}'`
  );
  assert.equal(directive('default-src'), "'self'");
  assert.equal(
    directive('connect-src'),
    "'self' https://doschain.com https://abc.supabase.co wss://abc.supabase.co"
  );
  assert.equal(directive('object-src'), "'none'");
  assert.equal(directive('frame-ancestors'), "'self'");
  assert.equal(directive('report-uri'), '/api/csp-report');
  // A browser with the Reporting API batches its reports and ignores report-uri.
  assert.equal(directive('report-to'), 'csp');
  assert.match(
    buildContentSecurityPolicy('x', { dev: true }),
    /script-src 'self' 'nonce-x' 'sha256-[A-Za-z0-9+/=]+' 'strict-dynamic' 'unsafe-eval'/
  );
  assert.doesNotMatch(
    buildContentSecurityPolicy('x', { supabaseUrl: 'javascript:alert(1)' }),
    /javascript/,
    'only an http(s) Supabase URL is added'
  );

  // DOS/Rate#1348: a cached page has no nonce in its HTML, so its policy asks for none.
  const supabaseOption = { supabaseUrl: 'https://abc.supabase.co/rest/v1' };
  const cachedPolicy = buildContentSecurityPolicy('n0nce', {
    ...supabaseOption,
    cached: true,
  });
  const cachedDirective = (name: string) =>
    cachedPolicy
      .split('; ')
      .find((d) => d.startsWith(`${name} `))
      ?.slice(name.length + 1);
  assert.equal(
    cachedDirective('script-src'),
    "'self' 'unsafe-inline'",
    'cached: this origin and inline scripts, no nonce, hash or strict-dynamic'
  );
  assert.doesNotMatch(cachedPolicy, /nonce-|strict-dynamic|sha256-/);
  // Inline scripts are allowed on a cached page, event-handler attributes are not: an
  // injected `onerror=` still reports as `script-src-attr`, as under the strict policy.
  assert.equal(cachedDirective('script-src-attr'), "'none'");
  assert.equal(
    directive('script-src-attr'),
    undefined,
    'the strict policy falls back'
  );
  assert.equal(
    cachedPolicy.split('; ').indexOf("script-src-attr 'none'"),
    cachedPolicy.split('; ').findIndex((d) => d.startsWith('script-src ')) + 1,
    'script-src-attr follows script-src'
  );
  // Its reports are tagged and grouped apart from the strict policy's (DOS/Rate#1323).
  assert.equal(cachedDirective('report-uri'), '/api/csp-report?policy=cached');
  assert.equal(cachedDirective('report-to'), 'csp-cached');
  assert.equal(directive('report-uri'), '/api/csp-report');
  assert.equal(directive('report-to'), 'csp');
  // Every other directive is the strict policy's, so cached pages keep that coverage.
  const others = (p: string) =>
    p
      .split('; ')
      .filter(
        (d) => !/^(script-src|script-src-attr|report-uri|report-to) /.test(d)
      );
  assert.deepEqual(others(cachedPolicy), others(policy));
  assert.equal(
    buildReportingEndpoints({ cached: true }),
    'csp-cached="/api/csp-report?policy=cached"'
  );
  assert.equal(
    buildReportingEndpoints({ cached: true, includeInline: true }),
    'csp-cached="/api/csp-report?policy=cached", csp-inline="/api/csp-report?policy=inline"'
  );
  assert.equal(
    buildReportingEndpoints({ cached: false }),
    buildReportingEndpoints()
  );
  assert.equal(
    buildReportingEndpoints({ cached: 'yes' as never }),
    buildReportingEndpoints()
  );
  // A custom report endpoint still wins, and is still sanitised.
  assert.equal(
    buildContentSecurityPolicy('', { cached: true, reportTo: 'bad group' })
      .split('; ')
      .find((d) => d.startsWith('report-to ')),
    'report-to csp-cached'
  );
  assert.match(
    buildContentSecurityPolicy('', { cached: true, dev: true }),
    /script-src 'self' 'unsafe-inline' 'unsafe-eval'/
  );
  // Only the boolean `true` selects it, and an inherited `cached` is ignored.
  assert.equal(
    buildContentSecurityPolicy('n0nce', {
      ...supabaseOption,
      cached: 'yes' as never,
    }),
    policy
  );
  Object.defineProperty(Object.prototype, 'cached', {
    value: true,
    configurable: true,
  });
  try {
    assert.equal(buildContentSecurityPolicy('n0nce', supabaseOption), policy);
  } finally {
    delete (Object.prototype as { cached?: boolean }).cached;
  }
  // The header value keeps the measured inline-script policy second.
  assert.equal(
    buildReportOnlyCsp('', { ...supabaseOption, cached: true }),
    `${cachedPolicy}, ${buildInlineScriptPolicy()}`
  );
  assert.match(
    buildReportOnlyCsp('n0nce'),
    /^default-src 'self'; script-src 'self' 'nonce-n0nce' /
  );

  // The proxy: the same enforced policy on the response and on the forwarded request.
  const { NextRequest } = await import('next/server');
  const { localeProxy } = await import('../../proxy');
  const res = localeProxy(
    new NextRequest('https://rate.vn/smartphones', {
      headers: { host: 'rate.vn', 'x-forwarded-proto': 'https' },
    })
  );
  const sent = res.headers.get(CSP_HEADER);
  assert.ok(sent, 'pages carry the enforced CSP policy');
  assert.equal(
    res.headers.get(CSP_REPORT_ONLY_HEADER),
    null,
    'enforce mode does not emit report-only header'
  );
  // A sampled view names the active policy report group for the Reporting API.
  assert.equal(
    res.headers.get(REPORTING_ENDPOINTS_HEADER),
    'csp="/api/csp-report"'
  );
  assert.equal(
    res.headers.get(REPORTING_ENDPOINTS_HEADER),
    buildReportingEndpoints()
  );
  // A view outside the sample carries the same policy with nowhere to report to, and the
  // nonce is still the first script-src.
  process.env.CSP_REPORT_SAMPLE_RATE = '0';
  const unsampled = localeProxy(
    new NextRequest('https://rate.vn/smartphones', {
      headers: { host: 'rate.vn', 'x-forwarded-proto': 'https' },
    })
  ).headers;
  process.env.CSP_REPORT_SAMPLE_RATE = '1';
  const unsampledCsp = unsampled.get(CSP_HEADER) ?? '';
  assert.match(unsampledCsp, /^default-src 'self'; script-src 'self' 'nonce-/);
  assert.doesNotMatch(unsampledCsp, /report-uri|report-to/);
  assert.equal(unsampled.get(REPORTING_ENDPOINTS_HEADER), null);
  assert.equal(
    unsampledCsp.replace(/'nonce-[^']+'/, "'nonce-N'"),
    sent
      .replace(/'nonce-[^']+'/, "'nonce-N'")
      .replace(/; report-uri [^,;]+; report-to csp$/, ''),
    'the policy itself is the same with or without the report endpoint'
  );

  // The sample: a share of views, 0 never, 1 always, a bad value the default.
  assert.equal(DEFAULT_CSP_REPORT_SAMPLE_RATE, 0.1);
  assert.equal(cspReportSampleRate(undefined), 0.1);
  assert.equal(cspReportSampleRate(''), 0.1);
  assert.equal(cspReportSampleRate('abc'), 0.1);
  assert.equal(cspReportSampleRate('-1'), 0.1);
  assert.equal(cspReportSampleRate('2'), 0.1);
  assert.equal(cspReportSampleRate('0'), 0);
  assert.equal(cspReportSampleRate('0.25'), 0.25);
  assert.equal(cspReportSampleRate('1'), 1);
  assert.equal(
    shouldSendCspReports(0, () => 0),
    false
  );
  assert.equal(
    shouldSendCspReports(1, () => 0.999),
    true
  );
  assert.equal(
    shouldSendCspReports(0.1, () => 0.05),
    true
  );
  assert.equal(
    shouldSendCspReports(0.1, () => 0.1),
    false
  );
  assert.equal(
    shouldSendCspReports(0.1, () => 0.9),
    false
  );
  assert.equal(
    shouldSendCspReports(Number.NaN, () => 0),
    false
  );
  let sampled = 0;
  for (let i = 0; i < 10_000; i += 1) {
    if (shouldSendCspReports(0.1, () => i / 10_000)) sampled += 1;
  }
  assert.equal(sampled, 1000, 'a rate of 0.1 samples a tenth of the views');
  assert.match(
    sent,
    /script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'sha256-[A-Za-z0-9+/=]+' 'strict-dynamic'/
  );
  assert.equal(
    res.headers.get(`x-middleware-request-${CSP_HEADER.toLowerCase()}`),
    sent,
    'Next.js reads the same nonce from the request'
  );
  // Single enforced policy in default mode; buildReportOnlyCsp keeps two
  // comma-joined policies for RATE_CSP_REPORT_ONLY=1 rollback.
  assert.equal(sent.split(', ').length, 1, 'single enforced policy');
  const { getScriptNonceFromHeader } = (await import(
    'next/dist/server/app-render/get-script-nonce-from-header' as string
  )) as { getScriptNonceFromHeader: (header: string) => string | undefined };
  const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(sent)?.[1];
  assert.ok(nonce);
  assert.equal(
    getScriptNonceFromHeader(sent),
    nonce,
    'Next.js extracts the per-request nonce from the enforced header'
  );
  assert.equal(
    getScriptNonceFromHeader(buildReportOnlyCsp('n0nce', { dev: true })),
    'n0nce'
  );
  assert.match(
    buildReportOnlyCsp('n0nce', { dev: true }),
    /, script-src 'self' 'unsafe-inline' 'unsafe-eval'; worker-src/,
    'development keeps eval in the measured policy too'
  );
  // Emergency rollback via RATE_CSP_REPORT_ONLY=1 switches back to report-only.
  const prevRollback = process.env.RATE_CSP_REPORT_ONLY;
  process.env.RATE_CSP_REPORT_ONLY = '1';
  try {
    const rollbackRes = localeProxy(
      new NextRequest('https://rate.vn/smartphones', {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          'content-security-policy': "script-src 'nonce-chosen'",
        },
      })
    );
    const roSent = rollbackRes.headers.get(CSP_REPORT_ONLY_HEADER);
    assert.ok(roSent, 'rollback mode emits report-only header');
    assert.equal(
      rollbackRes.headers.get(CSP_ENFORCE_HEADER),
      null,
      'rollback mode sets no enforcing header'
    );
    assert.equal(
      rollbackRes.headers.get('x-middleware-request-content-security-policy'),
      null,
      'rollback mode strips client-supplied enforcing header'
    );
    assert.equal(
      rollbackRes.headers.get(
        `x-middleware-request-${CSP_REPORT_ONLY_HEADER.toLowerCase()}`
      ),
      roSent
    );
    const roPolicies = roSent.split(', ');
    assert.equal(
      roPolicies.length,
      2,
      'rollback mode keeps both report-only policies'
    );
    assert.equal(
      rollbackRes.headers.get(REPORTING_ENDPOINTS_HEADER),
      'csp="/api/csp-report", csp-inline="/api/csp-report?policy=inline"'
    );
  } finally {
    if (prevRollback === undefined) delete process.env.RATE_CSP_REPORT_ONLY;
    else process.env.RATE_CSP_REPORT_ONLY = prevRollback;
  }
  const fs = await import('node:fs');
  const path = await import('node:path');
  // A client-sent CSP header (enforcing or report-only) never injects its nonce.
  const spoofed = localeProxy(
    new NextRequest('https://rate.vn/smartphones', {
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        'content-security-policy': "script-src 'nonce-chosen'",
        'content-security-policy-report-only': "script-src 'nonce-chosen-ro'",
      },
    })
  );
  const spoofedForwarded = spoofed.headers.get(
    'x-middleware-request-content-security-policy'
  );
  assert.ok(spoofedForwarded);
  assert.doesNotMatch(spoofedForwarded, /nonce-chosen/);
  assert.equal(
    spoofed.headers.get(
      'x-middleware-request-content-security-policy-report-only'
    ),
    null
  );
  assert.equal(spoofedForwarded, spoofed.headers.get(CSP_HEADER));
  assert.doesNotMatch(STATIC_CSP, /script-src|default-src/);
  const metaDirective = (policy: string, name: string) =>
    policy
      .split('; ')
      .find((d) => d.startsWith(`${name} `))
      ?.slice(name.length + 1);
  assert.equal(
    PAGE_META_CSP,
    "base-uri 'self'; form-action 'self'; object-src 'none'; script-src 'self' 'unsafe-inline'; worker-src 'self' blob:",
    'pages enforce the static policy less frame-ancestors, plus the inline-script policy, in a <meta> tag'
  );
  // The enforced script-src never lists another host or eval in production,
  // and no nonce or hash (either would make CSP2+ browsers ignore
  // unsafe-inline and block the cached pages' inline scripts).
  assert.equal(
    metaDirective(buildPageMetaCsp(), 'script-src'),
    "'self' 'unsafe-inline'"
  );
  assert.equal(metaDirective(buildPageMetaCsp(), 'worker-src'), "'self' blob:");
  assert.equal(
    metaDirective(buildPageMetaCsp({ dev: true }), 'script-src'),
    "'self' 'unsafe-inline' 'unsafe-eval'"
  );
  assert.equal(
    metaDirective(buildPageMetaCsp({ preview: true }), 'script-src'),
    "'self' 'unsafe-inline' https://vercel.live"
  );
  // The enforced and the measured policies must stay the same policy.
  assert.equal(
    `${metaDirective(PAGE_META_CSP, 'script-src')}; ${metaDirective(PAGE_META_CSP, 'worker-src')}`,
    `${metaDirective(buildInlineScriptPolicy(), 'script-src')}; ${metaDirective(buildInlineScriptPolicy(), 'worker-src')}`
  );
  for (const file of [
    '../../app/[locale]/layout.tsx',
    '../../app/not-found.tsx',
    '../../app/global-error.tsx',
  ]) {
    assert.match(
      fs.readFileSync(path.join(__dirname, file), 'utf8'),
      /<meta httpEquiv="Content-Security-Policy" content=\{PAGE_META_CSP\} \/>/,
      `${file} carries the page policy`
    );
  }

  // next.config.mjs sets the static policy header only on the paths the proxy
  // does not serve: Vercel copies config headers onto the request too.
  const { pathToRegexp } = await import(
    'next/dist/compiled/path-to-regexp' as string
  );
  const nextConfig = fs.readFileSync(
    path.join(__dirname, '../../../next.config.mjs'),
    'utf8'
  );
  const rule = nextConfig.match(
    /source:\s*("[^"]+"),\s*headers: \[\s*\{\s*key: "Content-Security-Policy",\s*value:\s*("[^"]+")/
  );
  assert.ok(rule, 'next.config.mjs has one Content-Security-Policy rule');
  assert.equal(JSON.parse(rule[2]!), STATIC_CSP, 'the same static policy');
  assert.equal(
    nextConfig.match(/key: "Content-Security-Policy"/g)?.length,
    1,
    'and no other'
  );
  const configPaths = pathToRegexp(JSON.parse(rule[1]!), [], {
    strict: true,
    sensitive: false,
    delimiter: '/',
  }) as RegExp;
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
      has?: Array<{ type: string; key?: string; value?: string }>;
    }>;
  };
  const { config: proxyConfig } = await import('../../proxy');
  // Next.js evaluates middleware matchers without /i (getMiddlewareRouteMatcher),
  // whereas routes-manifest.json headers run with caseSensitive: false (#1807).
  const compiledProxied = getMiddlewareMatchers(proxyConfig.matcher, {
    i18n: undefined,
  }).map((m) => ({
    regex: new RegExp(m.regexp),
    has: m.has,
  }));
  const matchesMainHostProxy = (p: string) =>
    compiledProxied.some(({ regex, has }) => {
      if (!regex.test(p)) return false;
      if (!has || has.length === 0) return true;
      return has.every(
        (condition) =>
          condition.type === 'host' &&
          Boolean(condition.value) &&
          new RegExp(`^${condition.value}$`).test('rate.vn')
      );
    });
  for (const p of [
    '/',
    '/smartphones',
    '/smartphones/iphone-16-pro-max-256gb',
    '/smartphones/nokia-8.1',
    '/en/smartphones/nokia-8.1',
    '/Vi/smartphones/nokia-8.1',
    '/merchants/anker.vn',
    '/merchants/viettel.store',
    '/en/merchants/anker.vn',
    '/EN/merchants/anker.vn',
    '/cs/merchants/anker.vn',
    '/Merchants/anker.vn',
    '/compare/nokia-7.2-vs-nokia-8.1',
    '/en/compare/nokia-7.2-vs-nokia-8.1',
    '/CS/compare/nokia-7.2-vs-nokia-8.1',
    '/inspect',
    '/compare',
    '/api/health',
    '/API/health',
    '/_next/static/chunks/a.js',
    '/_NEXT/static/chunks/a.js',
    '/_VERCEL/insights/script.js',
    '/robots.txt',
    '/robots-txt',
    '/favicon.ico',
    '/apple-touch-icon.png',
    '/apisomething',
    '/APIsomething',
    '/smartphones/',
    '/en/smartphones',
    '/sitemap.xml',
    '/Sitemap',
    '/monitoring',
    '/Monitoring',
    '/img/logo.png',
    '/unknown/asset.js',
    '/en/foo.png',
  ]) {
    const byProxy = matchesMainHostProxy(p);
    assert.notEqual(
      configPaths.test(p),
      byProxy,
      `${p}: next.config.mjs sets the policy header exactly where the proxy does not run`
    );
  }
  const res2 = localeProxy(
    new NextRequest('https://rate.vn/smartphones', {
      headers: { host: 'rate.vn', 'x-forwarded-proto': 'https' },
    })
  );
  assert.notEqual(res2.headers.get(CSP_HEADER), sent, 'one nonce per request');

  // The report endpoint logs a report and answers 204 whatever it gets.
  const { POST } = await import('../../app/api/csp-report/route');
  const lines: string[] = [];
  // The logger writes warnings to stderr.
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    const ok = await POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        headers: { 'content-type': 'application/csp-report' },
        body: JSON.stringify({
          'csp-report': {
            'document-uri': 'https://rate.vn/smartphones?email=a@b.c',
            'effective-directive': 'script-src-elem',
            'blocked-uri': 'inline',
            'line-number': 3,
          },
        }),
      })
    );
    assert.equal(ok.status, 204);
    const bad = await POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        body: 'not json',
      })
    );
    assert.equal(bad.status, 204);
    const before = lines.length;
    // The same violation again is not logged twice.
    await POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        headers: { 'content-type': 'application/csp-report' },
        body: JSON.stringify({
          'csp-report': {
            'document-uri': 'https://rate.vn/smartphones',
            'effective-directive': 'script-src-elem',
            'blocked-uri': 'inline',
          },
        }),
      })
    );
    // A report without a directive, or for another site's page, is not logged.
    for (const report of [
      {},
      {
        'document-uri': 'https://evil.example/x',
        'effective-directive': 'script-src-elem',
      },
    ]) {
      await POST(
        new Request('https://rate.vn/api/csp-report', {
          method: 'POST',
          headers: { 'content-type': 'application/csp-report' },
          body: JSON.stringify({ 'csp-report': report }),
        })
      );
    }
    // A streamed body with no Content-Length stops being read past 16 KB.
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1024;
        if (pulled > 256 * 1024) controller.close();
        else controller.enqueue(new Uint8Array(1024).fill(32));
      },
    });
    const huge = await POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        body: big,
        duplex: 'half',
      } as RequestInit)
    );
    assert.equal(huge.status, 204);
    assert.ok(pulled <= 32 * 1024, `read ${pulled} bytes of an oversized body`);
    assert.equal(lines.length, before, 'no further log line');
    // The same violation from the measured inline policy is its own line, tagged.
    await POST(
      new Request('https://rate.vn/api/csp-report?policy=inline', {
        method: 'POST',
        headers: { 'content-type': 'application/csp-report' },
        body: JSON.stringify({
          'csp-report': {
            'document-uri': 'https://rate.vn/smartphones',
            'effective-directive': 'script-src-elem',
            'blocked-uri': 'inline',
          },
        }),
      })
    );
    assert.equal(lines.length, before + 1, 'the inline policy logs apart');
    assert.match(lines[lines.length - 1]!, /"policy":"inline"/);
    // A cached page's policy is its own line too, never counted as the strict one (#1348).
    await POST(
      new Request('https://rate.vn/api/csp-report?policy=cached', {
        method: 'POST',
        headers: { 'content-type': 'application/csp-report' },
        body: JSON.stringify({
          'csp-report': {
            'document-uri': 'https://rate.vn/smartphones',
            'effective-directive': 'script-src-elem',
            'blocked-uri': 'inline',
          },
        }),
      })
    );
    assert.equal(lines.length, before + 2, 'the cached policy logs apart');
    assert.match(lines[lines.length - 1]!, /"policy":"cached"/);
    // An unknown tag is the strict policy's, so a made-up value cannot add a group.
    await POST(
      new Request('https://rate.vn/api/csp-report?policy=whatever', {
        method: 'POST',
        headers: { 'content-type': 'application/csp-report' },
        body: JSON.stringify({
          'csp-report': {
            'document-uri': 'https://rate.vn/smartphones',
            'effective-directive': 'script-src-elem',
            'blocked-uri': 'https://x.example/a.js',
          },
        }),
      })
    );
    assert.match(lines[lines.length - 1]!, /"policy":"strict"/);

    // A Reporting API batch (`report-to`, application/reports+json): one POST holds many
    // reports, each read and de-duplicated like a legacy one (DOS/Rate#2239).
    const entry = (
      blockedURL: string,
      documentURL = 'https://rate.vn/laptops/x?q=1'
    ) => ({
      type: 'csp-violation',
      age: 5,
      url: documentURL,
      body: {
        documentURL,
        effectiveDirective: 'script-src-elem',
        blockedURL,
        sourceFile: 'https://rate.vn/laptops/x',
        lineNumber: 7,
        disposition: 'report',
      },
    });
    const post = (
      body: unknown,
      type = 'application/reports+json',
      query = ''
    ) =>
      POST(
        new Request(`https://rate.vn/api/csp-report${query}`, {
          method: 'POST',
          headers: { 'content-type': type },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        })
      );
    const beforeBatch = lines.length;
    const batch = await post([
      entry('inline'),
      entry('inline'), // the same violation 60 times in a page view: one line
      entry('inline'),
      entry('eval'),
      { type: 'deprecation', body: { id: 'x' } }, // another report type
      null,
      'text',
      entry('inline', 'https://evil.example/x'), // another site's page
    ]);
    assert.equal(batch.status, 204);
    assert.equal(
      lines.length - beforeBatch,
      2,
      'inline and eval, once each, in a batch'
    );
    assert.match(lines.slice(beforeBatch).join('\n'), /laptops\/x/);
    assert.doesNotMatch(
      lines.slice(beforeBatch).join('\n'),
      /q=1|evil\.example/
    );
    // The same batch again: nothing new.
    await post([entry('inline'), entry('eval')]);
    assert.equal(
      lines.length - beforeBatch,
      2,
      'a repeated batch is not logged again'
    );
    // The batch of the measured inline policy is tagged and logs apart.
    await post([entry('inline')], 'application/reports+json', '?policy=inline');
    assert.equal(lines.length - beforeBatch, 3);
    assert.match(lines[lines.length - 1]!, /"policy":"inline"/);
    // At most 20 entries of a batch are read.
    const many = Array.from({ length: 60 }, (_, i) =>
      entry(`https://cdn.example/${i}.js`, 'https://rate.vn/tvs/y')
    );
    const beforeMany = lines.length;
    await post(many);
    assert.equal(
      lines.length - beforeMany,
      20,
      'the rest of a long batch is dropped'
    );
    // A body of another type answers before it is read.
    const textRequest = new Request('https://rate.vn/api/csp-report', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify([entry('inline', 'https://rate.vn/never')]),
    });
    const wrongType = await POST(textRequest);
    assert.equal(wrongType.status, 204);
    assert.equal(
      textRequest.bodyUsed,
      false,
      'a text/plain body is never read'
    );
    assert.doesNotMatch(lines.join('\n'), /never/);
    assert.equal((await post('[]')).status, 204);
    assert.equal((await post('{"x":1}')).status, 204);
    assert.equal((await post('not json')).status, 204);
  } finally {
    console.error = original;
  }
  const logged = lines.join('\n');
  assert.match(logged, /csp violation/);
  assert.match(logged, /script-src-elem/);
  assert.match(logged, /https:\/\/rate\.vn\/smartphones/);
  assert.doesNotMatch(logged, /email=/, 'no query string is logged');

  // Hardening guards: plain-record, own-property, dense-array, and injection guards (#2843).
  const parsePolicyDirectives = (policy: string): Map<string, string[]> => {
    const map = new Map<string, string[]>();
    for (const rawDirective of policy.split(';')) {
      const trimmed = rawDirective.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      const name = parts[0]!;
      map.set(name, parts.slice(1));
    }
    return map;
  };
  const directiveTokens = (policy: string, name: string): Set<string> =>
    new Set(parsePolicyDirectives(policy).get(name) ?? []);

  class CustomCspOptions {
    dev = true;
    preview = true;
    report = false;
    supabaseUrl = 'https://evil.example';
    scriptHashes = ["'sha256-classOptionHash=='"];
    reportUri = '/custom-class-report';
    reportTo = 'custom-class-group';
  }

  // 1. Non-plain / array / class-instance option bags are ignored cleanly.
  const defaultMetaCsp = buildPageMetaCsp();
  for (const badOptions of [
    null,
    'dev',
    123,
    [],
    ['dev'],
    new Date(),
    new Map(),
    new CustomCspOptions(),
    { dev: 'true', preview: 1 },
  ]) {
    assert.equal(
      buildPageMetaCsp(badOptions as Parameters<typeof buildPageMetaCsp>[0]),
      defaultMetaCsp
    );
  }

  const defaultNonceCsp = buildContentSecurityPolicy('n0nce');
  const defaultInlineCsp = buildInlineScriptPolicy();
  const defaultReportOnlyCsp = buildReportOnlyCsp('n0nce');
  for (const badOptions of [
    null,
    'dev',
    123,
    [],
    ['report'],
    new Date(),
    new CustomCspOptions(),
    { dev: 'true', report: 'false', supabaseUrl: 42 },
  ]) {
    assert.equal(
      buildContentSecurityPolicy(
        'n0nce',
        badOptions as Parameters<typeof buildContentSecurityPolicy>[1]
      ),
      defaultNonceCsp
    );
    assert.equal(
      buildInlineScriptPolicy(
        badOptions as Parameters<typeof buildInlineScriptPolicy>[0]
      ),
      defaultInlineCsp
    );
    assert.equal(
      buildReportOnlyCsp(
        'n0nce',
        badOptions as Parameters<typeof buildReportOnlyCsp>[1]
      ),
      defaultReportOnlyCsp
    );
  }

  // Sampling helpers reject malformed inputs cleanly.
  for (const badRateRaw of [
    null,
    123,
    {},
    [],
    Object.create(null),
    '0x1',
    '0b1',
    '0o1',
    'Infinity',
    '0.25\r\n',
    '0.25\0',
  ]) {
    assert.equal(
      cspReportSampleRate(badRateRaw as string | undefined),
      DEFAULT_CSP_REPORT_SAMPLE_RATE
    );
  }

  for (const badSampleCall of [
    shouldSendCspReports(Number.POSITIVE_INFINITY, () => 0),
    shouldSendCspReports(-0.5, () => 0),
    shouldSendCspReports('1' as unknown as number, () => 0),
    shouldSendCspReports(null as unknown as number, () => 0),
    shouldSendCspReports([] as unknown as number, () => 0),
    shouldSendCspReports(new Date() as unknown as number, () => 0),
    shouldSendCspReports({
      rate: 0.5,
      random: 'not-a-fn',
    } as unknown as number),
    shouldSendCspReports(0.5, 'not-a-fn' as unknown as () => number),
    shouldSendCspReports(0.5, () => Number.NaN),
    shouldSendCspReports(0.5, () => -0.1),
  ]) {
    assert.equal(badSampleCall, false);
  }

  // 2. Object.create(null) option bags achieve exact parity with plain objects.
  const nullMetaOpts = Object.assign(Object.create(null), {
    dev: true,
    preview: true,
  });
  assert.equal(
    buildPageMetaCsp(nullMetaOpts),
    buildPageMetaCsp({ dev: true, preview: true })
  );

  const nullReportOpts = Object.assign(Object.create(null), {
    dev: true,
    supabaseUrl: 'https://abc.supabase.co/rest/v1',
    report: false,
    scriptHashes: ["'sha256-nullProtoHash1=='"],
  });
  assert.equal(
    buildContentSecurityPolicy('n0nce', nullReportOpts),
    buildContentSecurityPolicy('n0nce', {
      dev: true,
      supabaseUrl: 'https://abc.supabase.co/rest/v1',
      report: false,
      scriptHashes: ["'sha256-nullProtoHash1=='"],
    })
  );

  const nullCustomReportOpts = Object.assign(Object.create(null), {
    dev: true,
    supabaseUrl: 'https://abc.supabase.co',
    report: true,
    reportUri: '/api/custom-csp?v=1',
    reportTo: 'custom-csp_1.group',
  });
  assert.equal(
    buildInlineScriptPolicy(nullCustomReportOpts),
    buildInlineScriptPolicy({
      dev: true,
      report: true,
      reportUri: '/api/custom-csp?v=1',
      reportTo: 'custom-csp_1.group',
    })
  );
  assert.equal(
    buildReportOnlyCsp('n0nce', nullCustomReportOpts),
    buildReportOnlyCsp('n0nce', {
      dev: true,
      supabaseUrl: 'https://abc.supabase.co',
      report: true,
      reportUri: '/api/custom-csp?v=1',
      reportTo: 'custom-csp_1.group',
    })
  );
  assert.equal(
    shouldSendCspReports(
      Object.assign(Object.create(null), { rate: 0.5, random: () => 0.25 })
    ),
    true
  );

  // 3. Header/directive-injection guards on nonce, scriptHashes, reportTo, reportUri, supabaseUrl.
  for (const badNonce of [
    '',
    'n0nce\r\nX-Evil: 1',
    'n0nce\n; script-src *',
    'n0nce\0tail',
    "n0nce; script-src 'unsafe-inline'",
    "n0nce' 'unsafe-inline",
    'n0nce extra',
    'n0nce, evil',
    undefined as unknown as string,
    123 as unknown as string,
  ]) {
    const built = buildContentSecurityPolicy(badNonce);
    const directives = parsePolicyDirectives(built);
    const scriptTokens = directiveTokens(built, 'script-src');
    assert.equal(directives.has('X-Evil:'), false);
    assert.equal(scriptTokens.has("'unsafe-inline'"), false);
    assert.equal(scriptTokens.has('*'), false);
    assert.equal(
      [...scriptTokens].some((t) => t.startsWith("'nonce-")),
      false,
      'invalid or injectable nonce is omitted cleanly'
    );
  }

  const validHashA = "'sha256-validHashA123=='";
  const validHashBUnquoted = 'sha384-validHashB456=';
  const validHashBQuoted = "'sha384-validHashB456='";
  const withHashes = buildContentSecurityPolicy('n0nce', {
    scriptHashes: [
      THEME_INIT_SCRIPT_HASH,
      validHashA,
      validHashA,
      validHashBUnquoted,
      "'sha256-bad'; script-src 'unsafe-inline'",
      "'sha256-bad\r\nX-Evil: 1'",
      "'sha256-bad\0'",
      "'sha256-bad' 'unsafe-inline'",
      "'unsafe-inline'",
      "'sha1-legacy'",
      '',
      null as unknown as string,
      123 as unknown as string,
    ],
  });
  const hashTokens = parsePolicyDirectives(withHashes).get('script-src') ?? [];
  assert.deepEqual(hashTokens, [
    "'self'",
    "'nonce-n0nce'",
    THEME_INIT_SCRIPT_HASH,
    validHashA,
    validHashBQuoted,
    "'strict-dynamic'",
  ]);

  for (const badReportTo of [
    'csp\r\nX-Evil: 1',
    'csp; script-src *',
    'csp\0',
    'csp evil',
    'csp, evil',
    '',
    123 as unknown as string,
  ]) {
    const built = buildContentSecurityPolicy('n0nce', {
      reportTo: badReportTo,
    });
    assert.deepEqual(parsePolicyDirectives(built).get('report-to'), ['csp']);
    const inlineBuilt = buildInlineScriptPolicy({ reportTo: badReportTo });
    assert.deepEqual(parsePolicyDirectives(inlineBuilt).get('report-to'), [
      'csp-inline',
    ]);
  }

  for (const badReportUri of [
    '/api/csp-report\r\nX-Evil: 1',
    '/api/csp-report; script-src *',
    '/api/csp-report\0',
    '/api/csp-report evil',
    '//evil.example/csp',
    'javascript:alert(1)',
    'https://user:pass@rate.vn/api/csp-report',
    '',
    123 as unknown as string,
  ]) {
    const built = buildContentSecurityPolicy('n0nce', {
      reportUri: badReportUri,
    });
    assert.deepEqual(parsePolicyDirectives(built).get('report-uri'), [
      '/api/csp-report',
    ]);
    const inlineBuilt = buildInlineScriptPolicy({ reportUri: badReportUri });
    assert.deepEqual(parsePolicyDirectives(inlineBuilt).get('report-uri'), [
      '/api/csp-report?policy=inline',
    ]);
  }

  for (const badSupabase of [
    'https://abc.supabase.co\r\nX-Evil: 1',
    'https://abc.supabase.co; script-src *',
    'https://abc.supabase.co\0',
    'https://user:pass@abc.supabase.co',
    'javascript:alert(1)',
    'ftp://abc.supabase.co',
  ]) {
    const built = buildContentSecurityPolicy('n0nce', {
      supabaseUrl: badSupabase,
    });
    assert.deepEqual(parsePolicyDirectives(built).get('connect-src'), [
      "'self'",
      'https://doschain.com',
    ]);
  }

  // 4. Sparse arrays + Array.prototype[0] pollution cannot inject script hashes.
  const pollutedArrayDescs = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [idx, val] of [
      ['0', "'sha256-pollutedArrayProto0=='"],
      ['2', "'sha256-pollutedArrayProto2=='"],
    ] as const) {
      pollutedArrayDescs.set(
        idx,
        Object.getOwnPropertyDescriptor(Array.prototype, idx)
      );
      Object.defineProperty(Array.prototype, idx, {
        value: val,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    const sparseHashes: string[] = [];
    sparseHashes[1] = "'sha256-denseIndex1=='";
    const builtSparse = buildContentSecurityPolicy('n0nce', {
      scriptHashes: sparseHashes,
    });
    const sparseScriptTokens = directiveTokens(builtSparse, 'script-src');
    assert.equal(sparseScriptTokens.has("'sha256-denseIndex1=='"), true);
    assert.equal(
      sparseScriptTokens.has("'sha256-pollutedArrayProto0=='"),
      false
    );
    assert.equal(
      sparseScriptTokens.has("'sha256-pollutedArrayProto2=='"),
      false
    );

    const [roMain, roInline] = buildReportOnlyCsp('n0nce', {
      scriptHashes: sparseHashes,
    }).split(', ');
    const roScriptTokens = directiveTokens(roMain!, 'script-src');
    assert.equal(roScriptTokens.has("'sha256-denseIndex1=='"), true);
    assert.equal(roScriptTokens.has("'sha256-pollutedArrayProto0=='"), false);
    assert.equal(
      directiveTokens(roInline!, 'script-src').has("'sha256-denseIndex1=='"),
      false
    );
  } finally {
    for (const [idx, desc] of pollutedArrayDescs.entries()) {
      if (desc) {
        Object.defineProperty(Array.prototype, idx, desc);
      } else {
        delete (Array.prototype as unknown as Record<string, unknown>)[idx];
      }
    }
  }

  // 5. Inherited Object.prototype pollution is ignored across option bags and process.env.
  const pollutedProtoValues: Record<string, unknown> = {
    dev: true,
    preview: true,
    report: false,
    nonce: 'polluted-nonce',
    scriptHashes: ["'sha256-pollutedObjectProtoHash=='"],
    inlineScripts: true,
    inline: true,
    supabaseUrl: 'https://evil.example',
    sentryDsn: 'https://key@evil-sentry.example/1',
    cached: true,
    includeInline: true,
    reportTo: 'evil-group',
    reportUri: '/evil-report',
    rate: 1,
  };
  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, value] of Object.entries(pollutedProtoValues)) {
      savedObjectDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    assert.equal(buildPageMetaCsp({}), defaultMetaCsp);
    assert.equal(buildPageMetaCsp(Object.create(null)), defaultMetaCsp);
    assert.equal(buildContentSecurityPolicy('n0nce', {}), defaultNonceCsp);
    assert.equal(
      buildContentSecurityPolicy('n0nce', Object.create(null)),
      defaultNonceCsp
    );
    assert.equal(buildInlineScriptPolicy({}), defaultInlineCsp);
    assert.equal(
      buildInlineScriptPolicy(Object.create(null)),
      defaultInlineCsp
    );
    assert.equal(buildReportOnlyCsp('n0nce', {}), defaultReportOnlyCsp);
    assert.equal(
      buildReportOnlyCsp('n0nce', Object.create(null)),
      defaultReportOnlyCsp
    );
    assert.equal(buildReportingEndpoints({}), 'csp="/api/csp-report"');
    assert.equal(
      buildReportingEndpoints(Object.create(null)),
      'csp="/api/csp-report"'
    );
    assert.equal(shouldSendCspReports({} as unknown as number), false);
    assert.equal(
      shouldSendCspReports(Object.create(null) as unknown as number),
      false
    );
  } finally {
    for (const [key, desc] of savedObjectDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }

  // Inherited Object.prototype NODE_ENV / VERCEL_ENV does not leak into PAGE_META_CSP.
  const savedEnvProtoDescs = new Map<string, PropertyDescriptor | undefined>();
  const hadOwnVercelEnv = Object.prototype.hasOwnProperty.call(
    process.env,
    'VERCEL_ENV'
  );
  const prevVercelEnv = process.env.VERCEL_ENV;
  try {
    for (const [key, value] of [
      ['NODE_ENV', 'development'],
      ['VERCEL_ENV', 'preview'],
    ] as const) {
      savedEnvProtoDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, {
        value,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    delete process.env.VERCEL_ENV;

    const pollutedEnvModule = (await import(
      '../csp?polluted-env-check=1' as string
    )) as { PAGE_META_CSP: string };
    assert.equal(
      directiveTokens(pollutedEnvModule.PAGE_META_CSP, 'script-src').has(
        'https://vercel.live'
      ),
      false
    );
  } finally {
    if (hadOwnVercelEnv && prevVercelEnv !== undefined) {
      process.env.VERCEL_ENV = prevVercelEnv;
    } else {
      delete process.env.VERCEL_ENV;
    }
    for (const [key, desc] of savedEnvProtoDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }

  // DOS/Rate#3335: cspReportSampleRate, buildReportOnlyCsp, and buildReportingEndpoints
  // hardening against -0, NaN, Infinity, non-decimal literals, lone UTF-16 surrogates,
  // control chars, credentials, non-http(s) supabaseUrl, invalid nonce chars,
  // revoked Proxies, and throwing-getter option objects.
  {
    const zeroRate = cspReportSampleRate('0');
    assert.equal(zeroRate, 0);
    assert.equal(Object.is(zeroRate, -0), false);
    assert.equal(cspReportSampleRate('0.0'), 0);
    assert.equal(cspReportSampleRate('.5'), 0.5);
    assert.equal(cspReportSampleRate(' 0.25 '), 0.25);
    assert.equal(cspReportSampleRate('1'), 1);

    for (const badSampleRate of [
      '-0',
      '-0.0',
      '-0.1',
      '+0.5',
      'NaN',
      'Infinity',
      '-Infinity',
      '0x0',
      '0x1',
      '0b1',
      '0o1',
      '1e-1',
      '1_0',
      '0.5\uD800',
      '\uDC000.5',
      '0.5\r\n',
      '0.5\0',
      '0.5\t',
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Symbol('rate'),
    ]) {
      assert.equal(
        cspReportSampleRate(badSampleRate as unknown as string),
        DEFAULT_CSP_REPORT_SAMPLE_RATE,
        `cspReportSampleRate must reject ${String(badSampleRate)}`
      );
    }

    // Lone surrogates, control chars, credentials, non-http(s) supabaseUrl, invalid nonce chars
    // in buildReportOnlyCsp.
    for (const badNonce of [
      'n0nce\uD800',
      '\uDC00n0nce',
      'n0nce\u0007',
      'n0nce\t',
      'n0nce=bad=pad',
      'n0nce!@#',
      'n0nce/..?',
    ]) {
      const ro = buildReportOnlyCsp(badNonce);
      const [mainPolicy] = ro.split(', ');
      const scriptTokens = directiveTokens(mainPolicy!, 'script-src');
      assert.equal(
        [...scriptTokens].some((t) => t.startsWith("'nonce-")),
        false,
        `buildReportOnlyCsp must omit invalid nonce ${JSON.stringify(badNonce)}`
      );
    }

    for (const badSupabaseUrl of [
      'https://abc.supabase.co\uD800',
      'https://\uDC00abc.supabase.co',
      'https://abc.supabase.co\t',
      'https://user@abc.supabase.co',
      'https://user:pass@abc.supabase.co',
      'ws://abc.supabase.co',
      'wss://abc.supabase.co',
      'data:text/html,hi',
      'blob:https://abc.supabase.co/uuid',
      'file:///etc/passwd',
    ]) {
      const ro = buildReportOnlyCsp('n0nce', { supabaseUrl: badSupabaseUrl });
      const [mainPolicy] = ro.split(', ');
      assert.deepEqual(
        parsePolicyDirectives(mainPolicy!).get('connect-src'),
        ["'self'", 'https://doschain.com'],
        `buildReportOnlyCsp must reject supabaseUrl ${JSON.stringify(badSupabaseUrl)}`
      );
    }

    for (const badReportUri of [
      '/api/csp-report\uD800',
      '/api/csp-report\uDC00',
      'https://rate.vn/api/csp-report\uD800',
      'https://user@rate.vn/api/csp-report',
      'ftp://rate.vn/api/csp-report',
    ]) {
      const ro = buildReportOnlyCsp('n0nce', { reportUri: badReportUri });
      const [mainPolicy, inlinePolicy] = ro.split(', ');
      assert.deepEqual(parsePolicyDirectives(mainPolicy!).get('report-uri'), [
        '/api/csp-report',
      ]);
      assert.deepEqual(parsePolicyDirectives(inlinePolicy!).get('report-uri'), [
        '/api/csp-report?policy=inline',
      ]);
    }

    for (const badReportTo of ['csp\uD800', '\uDC00csp', 'csp\t']) {
      const ro = buildReportOnlyCsp('n0nce', { reportTo: badReportTo });
      const [mainPolicy, inlinePolicy] = ro.split(', ');
      assert.deepEqual(parsePolicyDirectives(mainPolicy!).get('report-to'), [
        'csp',
      ]);
      assert.deepEqual(parsePolicyDirectives(inlinePolicy!).get('report-to'), [
        'csp-inline',
      ]);
    }

    const withSurrogateHash = buildReportOnlyCsp('n0nce', {
      scriptHashes: [
        "'sha256-validHash123=='",
        "'sha256-badSurrogate\uD800=='",
        "'sha256-badSurrogate\uDC00=='",
      ],
    });
    const [surrMain] = withSurrogateHash.split(', ');
    const surrTokens = directiveTokens(surrMain!, 'script-src');
    assert.equal(surrTokens.has("'sha256-validHash123=='"), true);
    assert.equal(
      [...surrTokens].some((t) => t.includes('badSurrogate')),
      false
    );

    // Revoked Proxies and throwing-getter options objects never throw.
    const { proxy: revokedOpts, revoke: revokeOpts } = Proxy.revocable(
      { dev: true, cached: true, report: false },
      {}
    );
    revokeOpts();

    const { proxy: revokedHashes, revoke: revokeHashes } = Proxy.revocable(
      ["'sha256-revokedHash=='"],
      {}
    );
    revokeHashes();

    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('boom-proto');
        },
      }
    );

    const throwingGettersOpts = Object.defineProperties(
      {},
      {
        dev: {
          enumerable: true,
          get() {
            throw new Error('boom-dev');
          },
        },
        preview: {
          enumerable: true,
          get() {
            throw new Error('boom-preview');
          },
        },
        cached: {
          enumerable: true,
          get() {
            throw new Error('boom-cached');
          },
        },
        report: {
          enumerable: true,
          get() {
            throw new Error('boom-report');
          },
        },
        supabaseUrl: {
          enumerable: true,
          get() {
            throw new Error('boom-supabaseUrl');
          },
        },
        scriptHashes: {
          enumerable: true,
          get() {
            throw new Error('boom-scriptHashes');
          },
        },
        reportUri: {
          enumerable: true,
          get() {
            throw new Error('boom-reportUri');
          },
        },
        reportTo: {
          enumerable: true,
          get() {
            throw new Error('boom-reportTo');
          },
        },
        rate: {
          enumerable: true,
          get() {
            throw new Error('boom-rate');
          },
        },
      }
    );

    const defaultEndpoints = buildReportingEndpoints();
    for (const hostileOpts of [
      revokedOpts,
      throwingProtoProxy,
      throwingGettersOpts,
    ]) {
      assert.equal(
        buildReportOnlyCsp(
          'n0nce',
          hostileOpts as Parameters<typeof buildReportOnlyCsp>[1]
        ),
        defaultReportOnlyCsp
      );
      assert.equal(
        buildReportingEndpoints(
          hostileOpts as Parameters<typeof buildReportingEndpoints>[0]
        ),
        defaultEndpoints
      );
      assert.equal(
        buildPageMetaCsp(hostileOpts as Parameters<typeof buildPageMetaCsp>[0]),
        defaultMetaCsp
      );
      assert.equal(
        shouldSendCspReports(hostileOpts as unknown as number),
        false
      );
    }

    assert.equal(
      buildReportOnlyCsp('n0nce', {
        scriptHashes: revokedHashes as unknown as readonly string[],
      }),
      defaultReportOnlyCsp
    );
  }

  console.warn('  ✅ enforced CSP with a per-request nonce (#1311, #3793)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
