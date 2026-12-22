import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface HeaderEntry {
  key: string;
  value: string;
}

interface HeaderRule {
  source: string;
  has?: Array<{ type: string; value?: string; key?: string }>;
  missing?: Array<{ type: string; value?: string; key?: string }>;
  headers: HeaderEntry[];
}

interface RedirectRule {
  source: string;
  has?: Array<{ type: string; value?: string; key?: string }>;
  destination: string;
  permanent: boolean;
}

interface RewriteRule {
  source: string;
  destination: string;
}

interface NextConfigLike {
  experimental?: {
    optimizePackageImports?: string[];
  };
  headers?: () => Promise<HeaderRule[]>;
  redirects?: () => Promise<RedirectRule[]>;
  rewrites?: () => Promise<
    | RewriteRule[]
    | {
        beforeFiles?: RewriteRule[];
        afterFiles?: RewriteRule[];
        fallback?: RewriteRule[];
      }
  >;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(THIS_DIR, '..', '..', '..');
const NEXT_CONFIG_URL = pathToFileURL(join(WEB_ROOT, 'next.config.mjs')).href;

const EXPECTED_STATIC_CACHE_CONTROL =
  'public, max-age=86400, stale-while-revalidate=604800';
const EXPECTED_IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const EXPECTED_STATIC_CACHE_SOURCES = [
  '/img/:path*',
  '/images/:path*',
  '/favicon.ico',
  '/icon.png',
  '/apple-icon.png',
  '/manifest.webmanifest',
];

const EXPECTED_GLOBAL_SECURITY_HEADERS: ReadonlyArray<
  readonly [string, string]
> = [
  ['X-Content-Type-Options', 'nosniff'],
  ['X-Frame-Options', 'SAMEORIGIN'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  ['Permissions-Policy', 'camera=(), microphone=(), geolocation=()'],
  ['Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload'],
];

async function loadNextConfig(): Promise<NextConfigLike> {
  const mod = (await import(NEXT_CONFIG_URL)) as {
    default:
      | NextConfigLike
      | ((
          phase: string,
          context: { defaultConfig: Record<string, unknown> }
        ) => NextConfigLike | Promise<NextConfigLike>);
  };
  const exported = mod.default;
  if (typeof exported === 'function') {
    return await exported('phase-production-build', { defaultConfig: {} });
  }
  return exported;
}

function findHeaderValue(
  rule: HeaderRule | undefined,
  headerKey: string
): string | undefined {
  return rule?.headers.find((h) => h.key === headerKey)?.value;
}

async function main() {
  const config = await loadNextConfig();

  // 1. headers() rules
  assert.equal(
    typeof config.headers,
    'function',
    'next.config.mjs must export headers()'
  );
  const headerRules = await config.headers!();
  assert.ok(
    Array.isArray(headerRules) && headerRules.length > 0,
    'headers() must return a non-empty array'
  );

  // 1a. Unhashed static assets and icons/manifest get 1d fresh + 7d SWR
  for (const source of EXPECTED_STATIC_CACHE_SOURCES) {
    const rule = headerRules.find((r) => r.source === source);
    assert.ok(rule, `headers() must define a rule for ${source}`);
    assert.equal(
      findHeaderValue(rule, 'Cache-Control'),
      EXPECTED_STATIC_CACHE_CONTROL,
      `${source} must send Cache-Control: ${EXPECTED_STATIC_CACHE_CONTROL}`
    );
  }

  // 1b. Immutable sized device renditions must appear AFTER /img/:path*
  const imgIndex = headerRules.findIndex((r) => r.source === '/img/:path*');
  const sizedIndex = headerRules.findIndex(
    (r) => r.source === '/img/devices/sized/:path*'
  );
  assert.ok(imgIndex >= 0, 'headers() must define /img/:path*');
  assert.ok(
    sizedIndex > imgIndex,
    '/img/devices/sized/:path* must be listed after /img/:path* so immutable Cache-Control wins'
  );
  assert.equal(
    findHeaderValue(headerRules[sizedIndex], 'Cache-Control'),
    EXPECTED_IMMUTABLE_CACHE_CONTROL,
    '/img/devices/sized/:path* must send immutable Cache-Control'
  );

  // 1c. API routes keep X-Robots-Tag: noindex
  const apiRule = headerRules.find((r) => r.source === '/api/:path*');
  assert.ok(apiRule, 'headers() must define a rule for /api/:path*');
  assert.equal(
    findHeaderValue(apiRule, 'X-Robots-Tag'),
    'noindex',
    '/api/:path* must send X-Robots-Tag: noindex'
  );

  // 1d. Global security headers on /(.*)
  const globalRule = headerRules.find((r) => r.source === '/(.*)');
  assert.ok(globalRule, 'headers() must define a global /(.*) rule');
  for (const [key, expectedValue] of EXPECTED_GLOBAL_SECURITY_HEADERS) {
    assert.equal(
      findHeaderValue(globalRule, key),
      expectedValue,
      `/(.*) must send ${key}: ${expectedValue}`
    );
  }

  // 1e. Public HTML routes preserve Vary: Accept without breaking static assets or APIs (DOS/Rate#4623)
  const { pathToRegexp } = (await import(
    'next/dist/compiled/path-to-regexp' as string
  )) as {
    pathToRegexp: (
      source: string,
      keys: unknown[],
      options: { strict: boolean; sensitive: boolean; delimiter: string }
    ) => RegExp;
  };
  const varyRules = headerRules.filter(
    (r) => findHeaderValue(r, 'Vary') === 'Accept'
  );
  assert.ok(
    varyRules.length >= 2,
    'headers() must define Vary: Accept rules for / and public HTML routes'
  );
  for (const rule of varyRules) {
    assert.ok(
      rule.missing?.some(
        (m) => m.type === 'host' && m.value === 'api\\.rate\\.vn'
      ),
      `Vary: Accept rule (${rule.source}) must exclude api.rate.vn`
    );
  }
  const compiledVaryRules = varyRules.map((rule) =>
    pathToRegexp(rule.source, [], {
      strict: true,
      sensitive: false,
      delimiter: '/',
    })
  );
  const matchesVaryAccept = (pathname: string) =>
    compiledVaryRules.some((re) => re.test(pathname));

  for (const htmlPath of [
    '/',
    '/smartphones/samsung-galaxy-a57',
    '/smartphones/nokia-8.1',
    '/merchants/anker.vn',
    '/compare/nokia-7.2-vs-nokia-8.1',
    '/deals',
    '/leaderboard',
    '/mcp',
    '/developers',
    '/businesses',
  ]) {
    assert.equal(
      matchesVaryAccept(htmlPath),
      true,
      `public HTML route ${htmlPath} must match Vary: Accept header rule`
    );
  }

  for (const nonHtmlPath of [
    '/_next/static/chunks/main.js',
    '/_vercel/insights/script.js',
    '/api/health',
    '/api/v1/rate/products',
    '/img/logo.png',
    '/img/devices/sized/abc123.webp',
    '/images/hero.webp',
    '/favicon.ico',
    '/icon.png',
    '/apple-icon.png',
    '/manifest.webmanifest',
    '/robots.txt',
    '/sitemap.xml',
    '/llms.txt',
    '/llms-full.txt',
    '/opensearch.xml',
    '/.well-known/mcp.json',
    '/.well-known/api-catalog',
    '/vi.rsc',
    '/vi/smartphones.rsc',
    '/vi/smartphones/nokia-8.1.rsc',
  ]) {
    assert.equal(
      matchesVaryAccept(nonHtmlPath),
      false,
      `non-HTML/static/RSC path ${nonHtmlPath} must not match Vary: Accept header rule`
    );
  }

  // 2. redirects() keeps permanent www.rate.vn -> https://rate.vn/:path*
  assert.equal(
    typeof config.redirects,
    'function',
    'next.config.mjs must export redirects()'
  );
  const redirectRules = await config.redirects!();
  const wwwRedirect = redirectRules.find(
    (r) =>
      r.source === '/:path*' &&
      r.has?.some((h) => h.type === 'host' && h.value === 'www.rate.vn')
  );
  assert.ok(wwwRedirect, 'redirects() must redirect www.rate.vn');
  assert.equal(
    wwwRedirect.destination,
    'https://rate.vn/:path*',
    'www.rate.vn must redirect to https://rate.vn/:path*'
  );
  assert.equal(
    wwwRedirect.permanent,
    true,
    'www.rate.vn redirect must be permanent'
  );

  // 3. rewrites() keeps iOS apple-touch-icon aliases -> /apple-icon.png
  assert.equal(
    typeof config.rewrites,
    'function',
    'next.config.mjs must export rewrites()'
  );
  const rawRewrites = await config.rewrites!();
  const rewriteList = Array.isArray(rawRewrites)
    ? rawRewrites
    : [
        ...(rawRewrites.beforeFiles ?? []),
        ...(rawRewrites.afterFiles ?? []),
        ...(rawRewrites.fallback ?? []),
      ];

  for (const alias of [
    '/apple-touch-icon.png',
    '/apple-touch-icon-precomposed.png',
  ]) {
    const rewriteRule = rewriteList.find((r) => r.source === alias);
    assert.ok(rewriteRule, `rewrites() must define a rewrite for ${alias}`);
    assert.equal(
      rewriteRule.destination,
      '/apple-icon.png',
      `${alias} must rewrite to /apple-icon.png`
    );
  }

  // 4. experimental.optimizePackageImports covers installed barrel packages (DOS/Rate#4505)
  const optimizedPackages = config.experimental?.optimizePackageImports;
  assert.ok(
    Array.isArray(optimizedPackages) && optimizedPackages.length > 0,
    'next.config.mjs must configure experimental.optimizePackageImports'
  );
  for (const pkg of [
    '@repo/shared-data',
    '@repo/shared-data/rules',
    '@radix-ui/react-slot',
  ]) {
    assert.ok(
      optimizedPackages.includes(pkg),
      `experimental.optimizePackageImports must include ${pkg}`
    );
  }

  console.log(
    '✅ next.config.mjs headers, redirects, rewrites, and optimizePackageImports passed'
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
