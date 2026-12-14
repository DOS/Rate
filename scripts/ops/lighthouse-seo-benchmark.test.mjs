import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  A11Y_DIAGNOSTIC_THRESHOLD,
  analyzeHtmlSeo,
  buildLighthouseArgs,
  buildPsiUrl,
  CLS_DIAGNOSTIC_THRESHOLD,
  DEFAULT_BASE_URL,
  discoverProductUrl,
  escapeMarkdownCell,
  evaluateBenchmark,
  extractAccessibilityDiagnostics,
  extractClsDiagnostics,
  extractJsonLdScripts,
  fetchHtml,
  formatCls,
  formatMarkdownSummary,
  formatMs,
  formatScore,
  hasControlOrLoneSurrogate,
  isAllowedHostname,
  LIGHTHOUSE_PACKAGE,
  parseBaseUrl,
  parseBoundedInt,
  parseCliArgs,
  parseLighthouseReport,
  parsePsiResponse,
  parseSafeJson,
  redactApiKey,
  resolveChromePath,
  runBenchmark,
  runLocalLighthouse,
  runPsiAudit,
  sanitizeText,
  validateJsonLd,
  validateSameOriginUrl,
} from './lighthouse-seo-benchmark.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(THIS_DIR, '..', '..');

const GOOD_HTML = (
  canonical = 'https://rate.vn/',
  extraBody = ''
) => `<!doctype html>
<html lang="vi">
<head>
  <title>Rate.vn - Honest Reviews</title>
  <meta name="description" content="Verified buyer and expert product ratings on a 5-star scale." />
  <link rel="canonical" href="${canonical}" />
  <meta property="og:title" content="Rate.vn - Honest Reviews" />
  <meta property="og:description" content="Verified product ratings." />
  <meta property="og:image" content="https://rate.vn/og.png" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="Rate.vn - Honest Reviews" />
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", "name": "Rate.vn", "url": "https://rate.vn" },
      {
        "@type": "Product",
        "name": "Sample Phone",
        "aggregateRating": {
          "@type": "AggregateRating",
          "ratingValue": 4.6,
          "bestRating": 5,
          "worstRating": 1,
          "ratingCount": 42
        }
      }
    ]
  }
  </script>
</head>
<body>${extraBody}</body>
</html>`;

const SAMPLE_LHR = {
  categories: {
    performance: { score: 0.94 },
    accessibility: { score: 0.98 },
    'best-practices': { score: 1 },
    seo: { score: 0.96 },
  },
  audits: {
    'largest-contentful-paint': { numericValue: 1840 },
    'total-blocking-time': { numericValue: 42 },
    'cumulative-layout-shift': { numericValue: 0.012 },
    'first-contentful-paint': { numericValue: 780 },
    'speed-index': { numericValue: 1620 },
  },
};

test('parseBaseUrl enforces strict https, hostname allowlist, and SSRF protection', () => {
  assert.equal(parseBaseUrl('https://rate.vn')?.origin, 'https://rate.vn');
  assert.equal(
    parseBaseUrl('https://www.rate.vn/deals')?.origin,
    'https://www.rate.vn'
  );
  assert.equal(
    parseBaseUrl('https://beta.rate.vn:443')?.origin,
    'https://beta.rate.vn'
  );
  assert.equal(
    parseBaseUrl('https://staging.example.com', ['staging.example.com'])
      ?.origin,
    'https://staging.example.com'
  );
  assert.equal(
    parseBaseUrl('https://preview.example.com', ['*.example.com'])?.origin,
    'https://preview.example.com'
  );

  const rejected = [
    '',
    'http://rate.vn',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@rate.vn',
    'https://rate.vn:8443',
    'https://localhost',
    'https://sub.localhost',
    'https://127.0.0.1',
    'https://169.254.169.254',
    'https://10.0.0.1',
    'https://[::1]',
    'https://0x7f000001',
    'https://2130706433',
    'https://evil.com',
    'https://rate.vn.evil.com',
    'https://rate.vn.',
    'https://rate.vn/\u0000',
    'https://rate.vn/\ud800',
  ];
  for (const bad of rejected) {
    assert.equal(
      parseBaseUrl(bad),
      null,
      `expected rejection for ${JSON.stringify(bad)}`
    );
  }

  assert.equal(isAllowedHostname('127.0.0.1', ['127.0.0.1']), false);
  assert.equal(isAllowedHostname('localhost', ['localhost']), false);
  assert.equal(isAllowedHostname('metadata.internal', ['*.internal']), false);
});

test('validateSameOriginUrl rejects off-origin, non-https, credentials, and control chars', () => {
  const base = parseBaseUrl('https://rate.vn');
  assert.equal(
    validateSameOriginUrl('/smartphones/iphone-16', base)?.href,
    'https://rate.vn/smartphones/iphone-16'
  );
  assert.equal(
    validateSameOriginUrl('https://evil.com/smartphones/iphone-16', base),
    null
  );
  assert.equal(
    validateSameOriginUrl('http://rate.vn/smartphones/iphone-16', base),
    null
  );
  assert.equal(
    validateSameOriginUrl('https://u:p@rate.vn/smartphones/iphone-16', base),
    null
  );
  assert.equal(validateSameOriginUrl('/smartphones/bad\u0007', base), null);
});

test('discoverProductUrl extracts first safe same-origin /smartphones/<slug> link', () => {
  const base = parseBaseUrl('https://rate.vn');
  const html = `
    <a href="https://evil.com/smartphones/ssrf-phone">Off-origin</a>
    <a href="http://rate.vn/smartphones/insecure-phone">HTTP</a>
    <a href="javascript:alert(1)">JS</a>
    <a href="/smartphones/compare">Reserved</a>
    <a href="/smartphones/UPPERCASE-BAD">Bad Case</a>
    <a href="/smartphones/galaxy-s25-ultra?ref=home#reviews">Valid</a>
    <a href="/smartphones/iphone-16-pro">Second</a>
  `;
  assert.deepEqual(discoverProductUrl(html, base), {
    path: '/smartphones/galaxy-s25-ultra',
    url: 'https://rate.vn/smartphones/galaxy-s25-ultra',
  });

  const absHtml = '<a href="https://rate.vn/smartphones/pixel-9-pro">Pixel</a>';
  assert.deepEqual(discoverProductUrl(absHtml, base), {
    path: '/smartphones/pixel-9-pro',
    url: 'https://rate.vn/smartphones/pixel-9-pro',
  });

  assert.equal(discoverProductUrl('<a href="/deals">Deals</a>', base), null);
});

test('analyzeHtmlSeo validates HTTP 200, metadata, canonical, OG, Twitter, and JSON-LD @graph', () => {
  const ok = analyzeHtmlSeo(
    GOOD_HTML('https://rate.vn/smartphones'),
    'https://rate.vn/smartphones',
    200
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.title, 'Rate.vn - Honest Reviews');
  assert.equal(ok.canonical, 'https://rate.vn/smartphones');
  assert.equal(ok.og.ok, true);
  assert.equal(ok.twitter.ok, true);
  assert.equal(ok.jsonLd.hasGraph, true);
  assert.equal(ok.jsonLd.fiveStarOk, true);
  assert.deepEqual(ok.jsonLd.types.sort(), [
    'AggregateRating',
    'Product',
    'WebSite',
  ]);

  const broken = analyzeHtmlSeo(
    '<html><head><link rel="canonical" href="https://evil.com/x" /></head><body></body></html>',
    'https://rate.vn/',
    200
  );
  assert.equal(broken.ok, false);
  assert.ok(broken.issues.includes('missing <title>'));
  assert.ok(broken.issues.includes('missing meta description'));
  assert.ok(broken.issues.includes('canonical off-origin or invalid'));
  assert.ok(broken.issues.includes('missing OpenGraph tags'));
  assert.ok(broken.issues.includes('missing Twitter tags'));
  assert.ok(broken.issues.includes('missing JSON-LD @graph'));

  const notFound = analyzeHtmlSeo(
    '<html></html>',
    'https://rate.vn/missing',
    404
  );
  assert.equal(notFound.ok, false);
  assert.deepEqual(notFound.issues, ['HTTP 404']);
});

test('validateJsonLd enforces strict 5-star guard and blocks bestRating: 10 or /10 text', () => {
  const badScaleHtml = `<script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Product",
        "name": "Broken Phone",
        "description": "Expert scored 8.4/10 in lab testing",
        "review": {
          "@type": "Review",
          "reviewRating": {
            "@type": "Rating",
            "ratingValue": 8.4,
            "bestRating": 10
          }
        }
      }
    ]
  }
  </script>`;
  const scripts = extractJsonLdScripts(badScaleHtml);
  const res = validateJsonLd(scripts);
  assert.equal(res.hasGraph, true);
  assert.equal(res.fiveStarOk, false);
  assert.ok(res.fiveStarViolations.some((v) => v.includes('bestRating=10')));
  assert.ok(res.fiveStarViolations.some((v) => v.includes('ratingValue=8.4')));
  assert.ok(
    res.fiveStarViolations.some((v) => v.includes('10-point rating text'))
  );

  const cleanDateAndModel = validateJsonLd([
    JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Product',
          name: 'AC0650/10 Purifier',
          datePublished: '31/10/2026',
          description:
            'Sale ngay 20/10 giam 50%, updated 2026/10, sensor 1/10-inch, ratio 1/10.5, trust score 98/100 and ★ 4.6 rating',
          aggregateRating: { ratingValue: 4.6, bestRating: 5 },
        },
      ],
    }),
  ]);
  assert.equal(cleanDateAndModel.fiveStarOk, true);
  assert.deepEqual(cleanDateAndModel.fiveStarViolations, []);

  const commaDecimalBad = validateJsonLd([
    JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Product',
          aggregateRating: { ratingValue: '8,4', bestRating: '10,0' },
        },
      ],
    }),
  ]);
  assert.equal(commaDecimalBad.fiveStarOk, false);
  assert.ok(
    commaDecimalBad.fiveStarViolations.some((v) => v.includes('bestRating=10'))
  );
  assert.ok(
    commaDecimalBad.fiveStarViolations.some((v) =>
      v.includes('ratingValue=8.4')
    )
  );
});

test('HTML parsing resists UTF-16 case-expansion offsets and tag prefix collisions', () => {
  const htmlWithExpandedCaseAndCollisions = `<!doctype html>
  <html lang="vi">
  <head>
    <meta name="x" content="<titled>" />
    <title>İstanbul Flagship Review</title>
    <meta name="description" content="Honest 5-star review." />
    <link rel="canonical" href="https://rate.vn/smartphones" />
    <meta property="og:title" content="İstanbul Flagship Review" />
    <meta property="og:description" content="Honest 5-star review." />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="İstanbul Flagship Review" />
    <div data-x="<scripting>"></div>
    <script type="application/ld+json">
      {"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Rate.vn"}]}
    </script>
  </head>
  <body><a href="/smartphones/istanbul-phone">Phone</a></body>
  </html>`;

  const seo = analyzeHtmlSeo(
    htmlWithExpandedCaseAndCollisions,
    'https://rate.vn/smartphones',
    200
  );
  assert.equal(seo.ok, true);
  assert.equal(seo.title, 'İstanbul Flagship Review');
  assert.equal(seo.jsonLd.hasGraph, true);
  assert.deepEqual(seo.jsonLd.parseErrors, []);

  const discovered = discoverProductUrl(
    htmlWithExpandedCaseAndCollisions,
    parseBaseUrl('https://rate.vn')
  );
  assert.deepEqual(discovered, {
    path: '/smartphones/istanbul-phone',
    url: 'https://rate.vn/smartphones/istanbul-phone',
  });
});

test('parseSafeJson strips prototype-pollution keys and rejects NUL/lone surrogates', () => {
  const payload =
    '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"x":1},"ok":42}';
  const parsed = parseSafeJson(payload);
  assert.equal(parsed.ok, 42);
  assert.equal({}.polluted, undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(parsed, '__proto__'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(parsed, 'constructor'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(parsed, 'prototype'),
    false
  );

  assert.throws(() => parseSafeJson('{"a":"\u0000"}'), SyntaxError);
  assert.throws(() => parseSafeJson('{"a":"\ud800"}'), SyntaxError);
  assert.throws(() => parseSafeJson('{"a":"\\u0000"}'), SyntaxError);
  assert.throws(() => parseSafeJson('{"a":"\\ud800"}'), SyntaxError);
  assert.throws(() => parseSafeJson('{"\\u0000":1}'), SyntaxError);
});

test('sanitizeText and hasControlOrLoneSurrogate strip unsafe characters', () => {
  assert.equal(hasControlOrLoneSurrogate('ok'), false);
  assert.equal(hasControlOrLoneSurrogate('bad\u0000text'), true);
  assert.equal(hasControlOrLoneSurrogate('bad\ud800text'), true);
  assert.equal(sanitizeText('hi\u0007\u001b[31m\ud800world'), 'hi[31mworld');
});

test('parseLighthouseReport and parsePsiResponse extract scores, CWV metrics, and errors', () => {
  const lh = parseLighthouseReport(SAMPLE_LHR);
  assert.deepEqual(lh.scores, {
    performance: 94,
    accessibility: 98,
    bestPractices: 100,
    seo: 96,
  });
  assert.equal(lh.metrics.lcpMs, 1840);
  assert.equal(lh.metrics.tbtMs, 42);
  assert.equal(lh.metrics.cls, 0.012);
  assert.equal(lh.runtimeError, null);

  const psi = parsePsiResponse({
    lighthouseResult: SAMPLE_LHR,
    loadingExperience: { overall_category: 'FAST' },
  });
  assert.equal(psi.scores.seo, 96);
  assert.equal(psi.fieldCategory, 'FAST');
  assert.equal(psi.runtimeError, null);

  const psiErr = parsePsiResponse({ error: { message: 'Quota exceeded' } });
  assert.equal(psiErr.runtimeError, 'Quota exceeded');
  assert.equal(psiErr.scores.seo, null);

  const noErr = parseLighthouseReport({
    ...SAMPLE_LHR,
    runtimeError: { code: 'NO_ERROR', message: 'No error' },
  });
  assert.equal(noErr.runtimeError, null);
  assert.equal(noErr.scores.seo, 96);
});

test('buildLighthouseArgs and runLocalLighthouse execute without shell interpolation or secret leak', () => {
  const mobileArgs = buildLighthouseArgs(
    'https://rate.vn/',
    'mobile',
    '/tmp/m.json'
  );
  assert.deepEqual(mobileArgs.slice(0, 3), [
    '--yes',
    LIGHTHOUSE_PACKAGE,
    'https://rate.vn/',
  ]);
  assert.equal(mobileArgs.includes('--preset=desktop'), false);

  const desktopArgs = buildLighthouseArgs(
    'https://rate.vn/',
    'desktop',
    '/tmp/d.json'
  );
  assert.equal(desktopArgs.includes('--preset=desktop'), true);

  assert.throws(() =>
    buildLighthouseArgs('https://rate.vn/', 'tablet', '/tmp/t.json')
  );
  assert.throws(() =>
    buildLighthouseArgs('https://rate.vn/\n', 'mobile', '/tmp/t.json')
  );
  assert.throws(() =>
    buildLighthouseArgs('http://rate.vn/', 'mobile', '/tmp/t.json')
  );
  assert.throws(() =>
    buildLighthouseArgs('--output-path=/tmp/pwn', 'mobile', '/tmp/t.json')
  );

  const prevKey = process.env.PAGESPEED_API_KEY;
  process.env.PAGESPEED_API_KEY = 'secret-must-not-enter-child';
  try {
    let capturedCmd = null;
    let capturedArgs = null;
    let capturedOpts = null;
    const run = runLocalLighthouse('https://rate.vn/', 'mobile', {
      chromePath: '/usr/bin/chromium',
      execFileSyncFn(cmd, args, opts) {
        capturedCmd = cmd;
        capturedArgs = args;
        capturedOpts = opts;
        const outArg = args.find((a) => a.startsWith('--output-path='));
        const outPath = outArg.slice('--output-path='.length);
        writeFileSync(outPath, JSON.stringify(SAMPLE_LHR), 'utf8');
        return '';
      },
    });
    assert.equal(capturedCmd, 'npx');
    assert.equal(capturedOpts.shell, false);
    assert.equal(capturedOpts.env.CHROME_PATH, '/usr/bin/chromium');
    assert.equal(capturedOpts.env.PAGESPEED_API_KEY, undefined);
    assert.ok(Array.isArray(capturedArgs));
    assert.equal(run.error, null);
    assert.equal(run.scores.seo, 96);

    const errRun = runLocalLighthouse('https://rate.vn/', 'mobile', {
      execFileSyncFn() {
        const e = new Error('failed with secret-must-not-enter-child');
        e.stderr = 'stderr leaked secret-must-not-enter-child';
        throw e;
      },
    });
    assert.ok(errRun.error);
    assert.equal(errRun.error.includes('secret-must-not-enter-child'), false);
  } finally {
    if (prevKey === undefined) delete process.env.PAGESPEED_API_KEY;
    else process.env.PAGESPEED_API_KEY = prevKey;
  }
});

test('runPsiAudit parses PSI v5 and never leaks PAGESPEED_API_KEY in errors', async () => {
  const secretKey = 'test-fake-psi-secret-key-99999';
  const psiUrl = buildPsiUrl('https://rate.vn/', 'mobile', secretKey);
  assert.ok(psiUrl.includes('strategy=mobile'));
  assert.ok(psiUrl.includes('category=seo'));

  const ok = await runPsiAudit('https://rate.vn/', 'desktop', secretKey, {
    async fetchImpl() {
      return {
        status: 200,
        async text() {
          return JSON.stringify({
            lighthouseResult: SAMPLE_LHR,
            loadingExperience: { overall_category: 'FAST' },
          });
        },
      };
    },
  });
  assert.equal(ok.error, null);
  assert.equal(ok.scores.performance, 94);
  assert.equal(ok.fieldCategory, 'FAST');

  const failed = await runPsiAudit('https://rate.vn/', 'mobile', secretKey, {
    async fetchImpl() {
      throw new Error(`request failed for https://example?key=${secretKey}`);
    },
  });
  assert.ok(failed.error);
  assert.equal(failed.error.includes(secretKey), false);
  assert.ok(failed.error.includes('[REDACTED]'));
  assert.equal(
    redactApiKey(
      `err key=${secretKey} &url=x?key=othersecret`,
      secretKey
    ).includes(secretKey),
    false
  );

  // Key straddling the 512-char truncation boundary must be redacted before truncation.
  const longWithBoundaryKey = `${'x'.repeat(500)} token=${secretKey}`;
  const redactedLong = redactApiKey(longWithBoundaryKey, secretKey);
  assert.equal(redactedLong.includes(secretKey.slice(0, 8)), false);
  assert.ok(redactedLong.includes('[RED'));
});

test('resolveChromePath uses CHROME_PATH first then Playwright fallback', async () => {
  const fromEnv = await resolveChromePath(
    { CHROME_PATH: '/opt/chrome/chrome' },
    { existsSyncFn: (p) => p === '/opt/chrome/chrome' }
  );
  assert.equal(fromEnv, '/opt/chrome/chrome');

  const fromPw = await resolveChromePath(
    {},
    {
      existsSyncFn: (p) => p === '/cache/ms-playwright/chromium/chrome',
      playwrightLoader: async () => ({
        chromium: {
          executablePath: () => '/cache/ms-playwright/chromium/chrome',
        },
      }),
    }
  );
  assert.equal(fromPw, '/cache/ms-playwright/chromium/chrome');

  const missing = await resolveChromePath(
    {},
    {
      existsSyncFn: () => false,
      playwrightLoader: async () => {
        throw new Error('no playwright');
      },
    }
  );
  assert.equal(missing, null);
});

test('fetchHtml reads stream safely and handles non-200 and timeouts', async () => {
  const enc = new TextEncoder();
  const ok = await fetchHtml('https://rate.vn/', {
    async fetchImpl() {
      return {
        status: 200,
        headers: new Headers(),
        body: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('<html><title>OK</title></html>'));
            c.close();
          },
        }),
      };
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.error, null);
  assert.ok(ok.html.includes('<title>OK</title>'));

  const timeout = await fetchHtml('https://rate.vn/', {
    async fetchImpl() {
      const e = new Error('aborted');
      e.name = 'TimeoutError';
      throw e;
    },
  });
  assert.equal(timeout.status, 0);
  assert.equal(timeout.error, 'timeout');
});

test('runBenchmark audits core routes + 1 discovered product URL and formats Markdown cleanly', async () => {
  const config = parseCliArgs([
    '--base-url',
    DEFAULT_BASE_URL,
    '--min-seo',
    '90',
  ]);
  assert.equal(config.error, undefined);

  const report = await runBenchmark(config, {
    nowIso: '2026-12-14T03:37:00.000Z',
    resolveChromePathFn: async () => '/usr/bin/chromium',
    async fetchHtmlFn(url) {
      if (url.endsWith('/smartphones')) {
        return {
          status: 200,
          html: GOOD_HTML(
            url,
            '<a href="/smartphones/iphone-16-pro-max">iPhone 16 Pro Max</a>'
          ),
          location: null,
          error: null,
        };
      }
      return {
        status: 200,
        html: GOOD_HTML(url),
        location: null,
        error: null,
      };
    },
    runLocalLighthouseFn(_url, formFactor) {
      return {
        engine: 'lighthouse',
        formFactor,
        ...parseLighthouseReport(SAMPLE_LHR),
        error: null,
      };
    },
  });

  assert.equal(report.engine, 'lighthouse');
  assert.deepEqual(
    report.routes.map((r) => r.path),
    [
      '/',
      '/smartphones',
      '/leaderboard',
      '/deals',
      '/smartphones/iphone-16-pro-max',
    ]
  );

  const evaluation = evaluateBenchmark(report, { minSeo: 90 });
  assert.equal(evaluation.passed, true);
  assert.deepEqual(evaluation.failures, []);

  const md = formatMarkdownSummary(report, evaluation);
  assert.ok(
    md.includes(
      '| Route | Form Factor | Perf | A11y | BP | SEO | LCP | TBT | CLS | JSON-LD / Meta |'
    )
  );
  assert.ok(md.includes('`/smartphones/iphone-16-pro-max`'));
  assert.ok(md.includes('PASS (@graph, 5-star)'));
  assert.equal(/[\u2013\u2014]/.test(md), false);
});

test('runBenchmark warns and falls back when --use-psi is passed without PAGESPEED_API_KEY', async () => {
  const config = parseCliArgs(['--use-psi']);
  const report = await runBenchmark(config, {
    env: {},
    nowIso: '2026-12-14T03:37:00.000Z',
    resolveChromePathFn: async () => null,
    fetchHtmlFn: async (url) => ({
      status: 200,
      html: GOOD_HTML(url),
      location: null,
      error: null,
    }),
    runLocalLighthouseFn: (_url, formFactor) => ({
      engine: 'lighthouse',
      formFactor,
      ...parseLighthouseReport(SAMPLE_LHR),
      error: null,
    }),
  });
  assert.equal(report.engine, 'lighthouse');
  assert.ok(report.warnings.some((w) => w.includes('PAGESPEED_API_KEY')));
});

test('evaluateBenchmark catches low SEO scores and escapes Markdown cells', () => {
  const failingReport = {
    baseUrl: 'https://rate.vn',
    engine: 'lighthouse',
    generatedAt: '2026-12-14T03:37:00.000Z',
    warnings: [],
    routes: [
      {
        path: '/deals',
        url: 'https://rate.vn/deals',
        seoAudit: analyzeHtmlSeo(
          GOOD_HTML('https://rate.vn/deals'),
          'https://rate.vn/deals',
          200
        ),
        runs: [
          {
            formFactor: 'mobile',
            scores: {
              performance: 80,
              accessibility: 95,
              bestPractices: 100,
              seo: 82,
            },
            metrics: { lcpMs: 2100, tbtMs: 120, cls: 0.05 },
            error: null,
          },
        ],
      },
    ],
  };
  const ev = evaluateBenchmark(failingReport, { minSeo: 90 });
  assert.equal(ev.passed, false);
  assert.ok(ev.failures.some((f) => f.includes('below minimum 90')));

  assert.equal(escapeMarkdownCell('a|b\nc\u2014d'), 'a\\|b c-d');
  assert.equal(escapeMarkdownCell('a\\|b'), 'a\\\\\\|b');
  assert.equal(sanitizeText('hi😀world', 3), 'hi😀');
  assert.equal(formatMs(1250), '1.25s');
  assert.equal(formatMs(85), '85ms');
  assert.equal(formatMs(null), '-');
  assert.equal(formatCls(0.0124), '0.012');
  assert.equal(formatScore(95.4), '95');
});

test('parseCliArgs validates flags and rejects malformed values', () => {
  const def = parseCliArgs([]);
  assert.equal(def.error, undefined);
  assert.equal(def.base.origin, 'https://rate.vn');
  assert.equal(def.minSeo, 90);
  assert.equal(def.usePsi, false);
  assert.equal(def.failOnError, false);

  assert.ok(parseCliArgs(['--base-url', 'http://rate.vn']).error);
  assert.ok(parseCliArgs(['--base-url', 'https://evil.com']).error);
  assert.ok(parseCliArgs(['--min-seo', '101']).error);
  assert.ok(parseCliArgs(['--min-seo', '09']).error);
  assert.ok(parseCliArgs(['--timeout', '0']).error);
  assert.ok(parseCliArgs(['--json', 'bad\u0000.json']).error);
  assert.ok(parseCliArgs(['--summary', '']).error);
  assert.equal(parseBoundedInt(-0, 0, 100), null);
});

test('workflow YAML uses pinned action SHAs, safe env passing, and zero em/en dashes', () => {
  const workflowPath = join(
    REPO_ROOT,
    '.github',
    'workflows',
    'lighthouse-seo-benchmark.yml'
  );
  const yaml = readFileSync(workflowPath, 'utf8');
  const scriptSrc = readFileSync(
    join(THIS_DIR, 'lighthouse-seo-benchmark.mjs'),
    'utf8'
  );
  const ciYaml = readFileSync(
    join(REPO_ROOT, '.github', 'workflows', 'ci.yml'),
    'utf8'
  );

  // Zero em-dashes or en-dashes in workflow and script.
  assert.equal(/[\u2013\u2014]/.test(yaml), false);
  assert.equal(/[\u2013\u2014]/.test(scriptSrc), false);

  // Schedule, dispatch inputs, and read-only permissions.
  assert.ok(yaml.includes("cron: '37 3 * * 1'"));
  assert.ok(yaml.includes('workflow_dispatch:'));
  assert.ok(yaml.includes('base_url:'));
  assert.ok(yaml.includes('use_psi:'));
  assert.ok(yaml.includes('contents: read'));
  assert.ok(yaml.includes('retention-days: 30'));

  // Every external uses: must be pinned to a 40-char commit SHA.
  const usesLines = [...yaml.matchAll(/^\s*uses:\s*([^\s#]+)/gm)].map(
    (m) => m[1]
  );
  assert.ok(usesLines.length >= 5);
  for (const ref of usesLines) {
    if (ref.startsWith('./')) continue;
    assert.match(
      ref,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/,
      `unpinned GitHub Action reference: ${ref}`
    );
  }

  // No untrusted ${{ inputs.* }} / ${{ github.event.inputs.* }} / ${{ secrets.* }} inside run: blocks.
  const lines = yaml.split('\n');
  let inRunBlock = false;
  let runIndent = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (/^run:\s*\|/.test(trimmed)) {
      inRunBlock = true;
      runIndent = indent;
      continue;
    }
    if (/^run:\s*\S/.test(trimmed)) {
      assert.equal(
        /\$\{\{/.test(trimmed),
        false,
        `expression interpolated directly in inline run: ${trimmed}`
      );
      inRunBlock = false;
      continue;
    }
    if (inRunBlock) {
      if (trimmed && indent <= runIndent) {
        inRunBlock = false;
      } else {
        assert.equal(
          /\$\{\{/.test(line),
          false,
          `expression interpolated directly in run block: ${line}`
        );
      }
    }
  }

  // Registered in ci.yml node --test scripts/ops line.
  assert.ok(
    ciYaml.includes('scripts/ops/lighthouse-seo-benchmark.test.mjs'),
    'test file must be registered in .github/workflows/ci.yml'
  );
});

test('extractClsDiagnostics supports layout-shift-elements, layout-shifts, and cls-culprits-insight', () => {
  const legacyLhr = {
    audits: {
      'layout-shift-elements': {
        details: {
          items: [
            {
              score: 0.12,
              node: {
                selector: 'div.hero > div.cta',
                snippet: '<div class="cta">',
                nodeLabel: 'CTA bar',
              },
            },
            {
              score: 0.412,
              node: {
                selector: 'main > section > div > div',
                snippet: '<div>',
                nodeLabel: 'Deals workspace',
              },
            },
            {
              score: 0.412,
              node: {
                selector: 'main > section > div > div',
                snippet: '<div>',
                nodeLabel: 'Duplicate',
              },
            },
          ],
        },
      },
    },
  };
  const legacy = extractClsDiagnostics(legacyLhr);
  assert.equal(legacy.length, 2);
  assert.equal(legacy[0].score, 0.412);
  assert.equal(legacy[0].selector, 'main > section > div > div');
  assert.equal(legacy[1].score, 0.12);

  const lh13ShiftsLhr = {
    audits: {
      'layout-shifts': {
        details: {
          items: [
            {
              score: 0.601,
              node: {
                type: 'node',
                selector: 'main#main-content > section > div > div',
                snippet: '<div>',
                nodeLabel: 'Workspace',
              },
            },
          ],
        },
      },
    },
  };
  const lh13 = extractClsDiagnostics(lh13ShiftsLhr);
  assert.equal(lh13.length, 1);
  assert.equal(lh13[0].score, 0.601);

  const insightOnlyLhr = {
    audits: {
      'cls-culprits-insight': {
        details: {
          type: 'list',
          items: [
            {
              type: 'table',
              items: [
                {
                  node: { type: 'text', value: 'Total' },
                  score: 0.412,
                },
                {
                  node: {
                    type: 'node',
                    selector: 'div.hero',
                    snippet: '<div class="hero">',
                    nodeLabel: 'Hero',
                  },
                  score: 0.412,
                },
              ],
            },
          ],
        },
      },
    },
  };
  const insight = extractClsDiagnostics(insightOnlyLhr);
  assert.equal(insight.length, 1);
  assert.equal(insight[0].selector, 'div.hero');
  assert.equal(insight[0].snippet, '<div class="hero">');
});

test('extractAccessibilityDiagnostics returns failing weighted audits sorted by weight', () => {
  const lhr = {
    categories: {
      accessibility: {
        score: 0.97,
        auditRefs: [
          { id: 'heading-order', weight: 3 },
          { id: 'color-contrast', weight: 7 },
          { id: 'image-alt', weight: 10 },
          { id: 'manual-check', weight: 0 },
          { id: 'not-applicable-check', weight: 5 },
        ],
      },
    },
    audits: {
      'heading-order': {
        score: 0,
        scoreDisplayMode: 'binary',
        title: 'Heading elements appear in a sequentially-descending order',
        details: {
          items: [
            {
              node: {
                selector: 'section > h4',
                snippet: '<h4>Skipped</h4>',
                nodeLabel: 'Skipped',
              },
            },
          ],
        },
      },
      'color-contrast': {
        score: 0,
        scoreDisplayMode: 'binary',
        title: 'Background and foreground colors have sufficient contrast',
        details: {
          items: [
            {
              node: {
                selector: '#live-coupons span.text-fg-muted',
                snippet: '<span class="text-[12px] text-fg-muted">',
                nodeLabel: 'Expires 15/12/2026',
                explanation: 'Contrast 4.34, expected 4.5:1',
              },
            },
            {
              node: {
                selector: '#live-coupons span.text-fg-muted',
                snippet: '<span class="text-[12px] text-fg-muted">',
                nodeLabel: 'Duplicate node',
              },
            },
          ],
        },
      },
      'image-alt': {
        score: 1,
        scoreDisplayMode: 'binary',
        title: 'Image elements have alt attributes',
      },
      'manual-check': {
        score: 0,
        scoreDisplayMode: 'manual',
        title: 'Manual check',
      },
      'not-applicable-check': {
        score: 0,
        scoreDisplayMode: 'notApplicable',
        title: 'Not applicable',
      },
    },
  };

  const failing = extractAccessibilityDiagnostics(lhr);
  assert.deepEqual(
    failing.map((a) => a.id),
    ['color-contrast', 'heading-order']
  );
  assert.equal(failing[0].weight, 7);
  assert.equal(failing[0].items.length, 1);
  assert.equal(
    failing[0].items[0].snippet,
    '<span class="text-[12px] text-fg-muted">'
  );
  assert.equal(
    failing[0].items[0].explanation,
    'Contrast 4.34, expected 4.5:1'
  );
});

test('parseLighthouseReport gates diagnostics on thresholds and formatMarkdownSummary renders them safely', () => {
  assert.equal(CLS_DIAGNOSTIC_THRESHOLD, 0.05);
  assert.equal(A11Y_DIAGNOSTIC_THRESHOLD, 100);

  const cleanLhr = {
    categories: {
      performance: { score: 1 },
      accessibility: {
        score: 1,
        auditRefs: [{ id: 'color-contrast', weight: 7 }],
      },
      'best-practices': { score: 1 },
      seo: { score: 1 },
    },
    audits: {
      'largest-contentful-paint': { numericValue: 400 },
      'total-blocking-time': { numericValue: 0 },
      'cumulative-layout-shift': { numericValue: 0.05 },
      'first-contentful-paint': { numericValue: 300 },
      'speed-index': { numericValue: 500 },
      'layout-shifts': {
        details: {
          items: [
            {
              score: 0.05,
              node: { selector: 'div.ok', snippet: '<div>' },
            },
          ],
        },
      },
      'color-contrast': {
        score: 0,
        scoreDisplayMode: 'binary',
        title: 'Ignored because category score is 100',
      },
    },
  };
  const cleanParsed = parseLighthouseReport(cleanLhr);
  assert.deepEqual(cleanParsed.diagnostics.layoutShiftElements, []);
  assert.deepEqual(cleanParsed.diagnostics.failingAccessibilityAudits, []);

  const cleanMd = formatMarkdownSummary({
    baseUrl: 'https://rate.vn',
    engine: 'lighthouse',
    generatedAt: '2026-12-14T11:30:00.000Z',
    warnings: [],
    routes: [
      {
        path: '/deals',
        url: 'https://rate.vn/deals',
        seoAudit: analyzeHtmlSeo(
          GOOD_HTML('https://rate.vn/deals'),
          'https://rate.vn/deals',
          200
        ),
        runs: [{ formFactor: 'desktop', ...cleanParsed, error: null }],
      },
    ],
  });
  assert.equal(cleanMd.includes('### Diagnostics'), false);

  const regressedLhr = {
    categories: {
      performance: { score: 0.77 },
      accessibility: {
        score: 0.97,
        auditRefs: [{ id: 'color-contrast', weight: 7 }],
      },
      'best-practices': { score: 1 },
      seo: { score: 1 },
    },
    audits: {
      'largest-contentful-paint': { numericValue: 395 },
      'total-blocking-time': { numericValue: 8.5 },
      'cumulative-layout-shift': { numericValue: 0.601 },
      'first-contentful-paint': { numericValue: 300 },
      'speed-index': { numericValue: 600 },
      'layout-shifts': {
        details: {
          items: [
            {
              score: 0.601,
              node: {
                selector: 'main#main-content > section > div > div',
                snippet: '<div data-x="a|b`c\u2014d">',
              },
            },
          ],
        },
      },
      'color-contrast': {
        score: 0,
        scoreDisplayMode: 'binary',
        title: 'Color contrast',
        details: {
          items: [
            {
              node: {
                selector: '#live-coupons span.text-fg-muted',
                snippet: '<span class="text-[12px] text-fg-muted">',
              },
            },
          ],
        },
      },
    },
  };
  const regressedParsed = parseLighthouseReport(regressedLhr);
  assert.equal(regressedParsed.diagnostics.layoutShiftElements.length, 1);
  assert.equal(regressedParsed.diagnostics.layoutShiftElements[0].score, 0.601);
  assert.equal(
    regressedParsed.diagnostics.failingAccessibilityAudits.length,
    1
  );
  assert.equal(
    regressedParsed.diagnostics.failingAccessibilityAudits[0].id,
    'color-contrast'
  );

  const md = formatMarkdownSummary({
    baseUrl: 'https://rate.vn',
    engine: 'lighthouse',
    generatedAt: '2026-12-14T11:30:00.000Z',
    warnings: [],
    routes: [
      {
        path: '/deals',
        url: 'https://rate.vn/deals',
        seoAudit: analyzeHtmlSeo(
          GOOD_HTML('https://rate.vn/deals'),
          'https://rate.vn/deals',
          200
        ),
        runs: [{ formFactor: 'desktop', ...regressedParsed, error: null }],
      },
    ],
  });
  assert.ok(md.includes('### Diagnostics'));
  assert.ok(md.includes('CLS `0.601` (> 0.05)'));
  assert.ok(md.includes('main#main-content > section > div > div'));
  // Backticks neutralized, em-dash replaced with '-', and pipe/backslash preserved inside inline code.
  assert.ok(md.includes('`<div data-x="a|b\'c-d">`'));
  assert.ok(md.includes('Accessibility `97` (< 100)'));
  assert.ok(md.includes('`color-contrast`'));
  assert.ok(md.includes('<span class="text-[12px] text-fg-muted">'));
  assert.equal(/[\u2013\u2014]/.test(md), false);
});

test('diagnostic extractors handle hostile proxies, malformed values, fallbacks, and markdown hardening', () => {
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('boom');
      },
      getOwnPropertyDescriptor() {
        throw new Error('boom');
      },
    }
  );
  assert.deepEqual(extractClsDiagnostics(null), []);
  assert.deepEqual(extractClsDiagnostics('invalid'), []);
  assert.deepEqual(extractClsDiagnostics(throwingProxy), []);
  assert.deepEqual(extractAccessibilityDiagnostics(null), []);
  assert.deepEqual(extractAccessibilityDiagnostics(throwingProxy), []);

  // Flat cls-culprits-insight table, empty selector -> path fallback, label-only nodes, invalid scores, out-of-bounds cap.
  const edgeCls = extractClsDiagnostics(
    {
      audits: {
        'cls-culprits-insight': {
          details: {
            items: [
              {
                score: Number.NaN,
                node: {
                  selector: '   ',
                  path: '1,HTML,1,BODY,2,MAIN',
                  snippet: '',
                },
              },
              {
                score: -0.5,
                node: { nodeLabel: 'Banner A' },
              },
              {
                score: 0.25,
                node: { nodeLabel: 'Banner B' },
              },
              {
                score: Number.POSITIVE_INFINITY,
                node: { selector: 'span.text-\\[12px\\]', snippet: '<span>' },
              },
            ],
          },
        },
      },
    },
    0
  );
  assert.equal(edgeCls.length, 4);
  assert.equal(edgeCls[0].nodeLabel, 'Banner B');
  assert.equal(edgeCls[0].score, 0.25);
  assert.ok(edgeCls.some((r) => r.selector === '1,HTML,1,BODY,2,MAIN'));
  assert.ok(edgeCls.some((r) => r.nodeLabel === 'Banner A'));
  assert.ok(edgeCls.some((r) => r.selector === 'span.text-\\[12px\\]'));

  // Informative audit ignored, flat rawItem fallback, empty node explanation -> rawItem explanation, non-finite weight -> 0.
  const edgeA11y = extractAccessibilityDiagnostics({
    categories: {
      accessibility: {
        score: 0.9,
        auditRefs: [
          { id: 'informative-audit', weight: 10 },
          { id: 'link-name', weight: Number.NaN },
        ],
      },
    },
    audits: {
      'informative-audit': {
        score: 0,
        scoreDisplayMode: 'informative',
        title: 'Informative only',
      },
      'link-name': {
        score: 0,
        scoreDisplayMode: 'binary',
        title: 'Links have discernible text',
        details: {
          items: [
            {
              selector: 'a.flat-item',
              snippet: '<a class="flat-item"></a>',
              explanation: 'Missing accessible name',
            },
            {
              node: { nodeLabel: 'First label-only link' },
              explanation: 'From rawItem fallback',
            },
            {
              node: { nodeLabel: 'Second label-only link' },
            },
          ],
        },
      },
    },
  });
  assert.equal(edgeA11y.length, 1);
  assert.equal(edgeA11y[0].id, 'link-name');
  assert.equal(edgeA11y[0].weight, 0);
  assert.equal(edgeA11y[0].items.length, 3);
  assert.equal(edgeA11y[0].items[0].selector, 'a.flat-item');
  assert.equal(edgeA11y[0].items[1].nodeLabel, 'First label-only link');
  assert.equal(edgeA11y[0].items[1].explanation, 'From rawItem fallback');
  assert.equal(edgeA11y[0].items[2].nodeLabel, 'Second label-only link');

  // Markdown hardening: bracket stripping in formFactor, Tailwind backslash preservation,
  // empty CLS culprits fallback, (+N more) truncation, and 99.6 rounding consistency.
  const md = formatMarkdownSummary({
    baseUrl: 'https://rate.vn',
    engine: 'lighthouse',
    generatedAt: '2026-12-14T11:30:00.000Z',
    warnings: [],
    routes: [
      {
        path: '/deals',
        url: 'https://rate.vn/deals',
        seoAudit: analyzeHtmlSeo(
          GOOD_HTML('https://rate.vn/deals'),
          'https://rate.vn/deals',
          200
        ),
        runs: [
          {
            formFactor: 'desktop](https://evil.com)[x',
            scores: {
              performance: 75,
              accessibility: 97,
              bestPractices: 100,
              seo: 100,
            },
            metrics: { lcpMs: 400, tbtMs: 5, cls: 0.25 },
            diagnostics: {
              layoutShiftElements: [],
              failingAccessibilityAudits: [
                {
                  id: 'color-contrast',
                  items: [
                    null,
                    { selector: 'span.text-\\[12px\\]', snippet: '<span>' },
                    { nodeLabel: 'Only Label' },
                    { selector: 'div.third', snippet: '<div class="third">' },
                  ],
                },
              ],
            },
            error: null,
          },
          {
            formFactor: 'mobile',
            scores: {
              performance: 99,
              accessibility: 99.6,
              bestPractices: 100,
              seo: 100,
            },
            metrics: { lcpMs: 500, tbtMs: 0, cls: 0 },
            diagnostics: {
              layoutShiftElements: [],
              failingAccessibilityAudits: [{ id: 'minor', items: [] }],
            },
            error: null,
          },
        ],
      },
    ],
  });
  const diagSection = md.slice(md.indexOf('### Diagnostics'));
  assert.ok(diagSection.includes('no layout-shift elements reported'));
  assert.ok(diagSection.includes('`span.text-\\[12px\\]`'));
  assert.ok(diagSection.includes('`Only Label`'));
  assert.ok(diagSection.includes('(+1 more)'));
  assert.equal(diagSection.includes('desktop](https://evil.com)'), false);
  assert.equal(diagSection.includes('Accessibility `100` (< 100)'), false);
});
