import assert from 'node:assert/strict';
import type { MetadataRoute } from 'next';
import { env } from '@/env.mjs';
import * as robotsMod from '../../app/robots';
import robots from '../../app/robots';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_ALLOW_PATHS = [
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

const EXPECTED_PRIVATE_DISALLOW_PATHS = [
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

const EXPECTED_USER_AGENTS = [
  '*',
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

function toRuleArray(value: string | string[] | undefined): string[] {
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value : [];
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a single RFC 9309 path pattern (supporting `*` wildcards and trailing
 * `$` end-of-URL anchor) against a request path+query string.
 */
function matchesRfc9309Pattern(pattern: string, pathAndQuery: string): boolean {
  if (!pattern) return false;
  const hasEndAnchor = pattern.endsWith('$');
  const body = hasEndAnchor ? pattern.slice(0, -1) : pattern;
  const regexBody = body.split('*').map(escapeRegExpLiteral).join('.*');
  const regex = new RegExp(`^${regexBody}${hasEndAnchor ? '$' : ''}`);
  return regex.test(pathAndQuery);
}

/**
 * Evaluates RFC 9309 Section 2.2.2 longest-match Allow/Disallow resolution for
 * a single user-agent rule group. Equal-length Allow and Disallow matches
 * resolve to allowed.
 */
function isAllowedByRfc9309Rule(
  rule: { allow?: string | string[]; disallow?: string | string[] },
  pathAndQuery: string
): boolean {
  let longestAllow = -1;
  for (const pattern of toRuleArray(rule.allow)) {
    if (matchesRfc9309Pattern(pattern, pathAndQuery)) {
      longestAllow = Math.max(longestAllow, Buffer.byteLength(pattern, 'utf8'));
    }
  }

  let longestDisallow = -1;
  for (const pattern of toRuleArray(rule.disallow)) {
    if (matchesRfc9309Pattern(pattern, pathAndQuery)) {
      longestDisallow = Math.max(
        longestDisallow,
        Buffer.byteLength(pattern, 'utf8')
      );
    }
  }

  if (longestDisallow === -1) return true;
  return longestAllow >= longestDisallow;
}

function assertCanonicalFallbackSitemap(
  sitemap: MetadataRoute.Robots['sitemap'],
  label: string
): void {
  assert.equal(typeof sitemap, 'string', `${label}: sitemap must be a string`);
  assert.equal(
    LONE_SURROGATE_RE.test(sitemap as string),
    false,
    `${label}: sitemap must not contain lone surrogates`
  );
  const parsed = new URL(sitemap as string);
  assert.equal(parsed.protocol, 'https:', `${label}: fallback must use https:`);
  assert.equal(
    parsed.host,
    'rate.vn',
    `${label}: fallback host must be rate.vn`
  );
  assert.equal(
    parsed.origin,
    'https://rate.vn',
    `${label}: fallback origin must be https://rate.vn`
  );
  assert.equal(
    parsed.pathname,
    '/sitemap.xml',
    `${label}: fallback pathname must be /sitemap.xml`
  );
  assert.equal(
    sitemap,
    'https://rate.vn/sitemap.xml',
    `${label}: fallback sitemap must match canonical URL`
  );
}

async function main(): Promise<void> {
  // 1. Export surface stays strictly Next.js default export only
  assert.deepEqual(
    Object.keys(robotsMod).sort(),
    ['default'],
    'robots.ts must export only default'
  );

  const prevVercelEnv = process.env.VERCEL_ENV;
  const prevPublicUrl = env.APP_PUBLIC_URL;

  try {
    // 2. Production robots() policy: manifest.webmanifest, 2026 AI citation bots,
    //    private path disallows, and canonical sitemap
    process.env.VERCEL_ENV = 'production';
    env.APP_PUBLIC_URL = 'https://rate.vn';

    const prod = robots();
    if (!Array.isArray(prod.rules)) {
      assert.fail('production robots.rules must be an array');
    }
    const prodRules: Extract<MetadataRoute.Robots['rules'], unknown[]> =
      prod.rules;

    assert.deepEqual(
      prodRules.map((rule) => rule.userAgent),
      EXPECTED_USER_AGENTS,
      'production robots.rules must cover wildcard and all AI search/citation crawlers'
    );

    for (const agent of EXPECTED_USER_AGENTS) {
      const rule = prodRules.find((entry) => entry.userAgent === agent);
      assert.ok(rule, `production robots must include rule for ${agent}`);
      assert.deepEqual(
        rule.allow,
        EXPECTED_ALLOW_PATHS,
        `rule for ${agent} must allow /manifest.webmanifest and public discovery paths`
      );
      assert.deepEqual(
        rule.disallow,
        EXPECTED_PRIVATE_DISALLOW_PATHS,
        `rule for ${agent} must keep private paths disallowed`
      );
    }

    // Verify 2026 AI search & citation crawlers are explicitly present
    for (const bot of [
      'Perplexity-User',
      'MistralAI-User',
      'Applebot',
      'Amazonbot',
      'Meta-ExternalAgent',
      'DeepSeekBot',
      'DuckAssistBot',
      'cohere-ai',
      'Diffbot',
    ]) {
      assert.ok(
        prodRules.some((entry) => entry.userAgent === bot),
        `${bot} must be allowed in production robots()`
      );
    }

    // Internal markdown rewrite endpoint must NEVER be listed in PUBLIC_ALLOW_PATHS
    for (const rule of prodRules) {
      const allowedList = toRuleArray(rule.allow);
      assert.equal(
        allowedList.includes('/api/v1/rate/markdown'),
        false,
        'internal /api/v1/rate/markdown rewrite endpoint must not be listed in robots.txt Allow'
      );
      assert.ok(
        allowedList.includes('/.well-known/agent-card.json'),
        '/.well-known/agent-card.json must be explicitly allowed in robots.txt'
      );
      assert.ok(
        allowedList.includes('/.well-known/ai-plugin.json'),
        '/.well-known/ai-plugin.json must be explicitly allowed in robots.txt'
      );
      assert.ok(
        allowedList.includes('/api/v1/rate/og?'),
        'parameterized OG truth card URLs (/api/v1/rate/og?) must be explicitly allowed in robots.txt'
      );
      assert.ok(
        allowedList.includes('/mcp'),
        'dedicated /mcp documentation page must be explicitly allowed in robots.txt'
      );
      assert.ok(
        allowedList.includes('/.well-known/mcp/server-card.json'),
        '/.well-known/mcp/server-card.json must be explicitly allowed in robots.txt'
      );
      assert.equal(
        allowedList.includes('/api/mcp'),
        false,
        'POST-only /api/mcp endpoint must not be invited via robots.txt Allow'
      );
    }

    // 2b. RFC 9309 longest-match precedence checks across wildcard and all AI crawlers
    // Sanity-check the RFC 9309 matcher itself against an unscoped /business prefix bug
    assert.equal(
      isAllowedByRfc9309Rule(
        { allow: ['/'], disallow: ['/business'] },
        '/businesses/acme-corp'
      ),
      false,
      'RFC 9309 matcher must catch unscoped Disallow: /business blocking /businesses/acme-corp'
    );
    assert.equal(
      isAllowedByRfc9309Rule(
        { allow: ['/', '/businesses'], disallow: ['/business'] },
        '/businesses/acme-corp'
      ),
      true,
      'RFC 9309 matcher must honor longer Allow: /businesses over Disallow: /business'
    );

    const expectedAllowedBusinessPaths = [
      '/',
      '/developers',
      '/mcp',
      '/extension',
      '/compare',
      '/reviewers/tech-lab',
      '/businesses',
      '/businesses/',
      '/businesses/acme-corp',
      '/businesses/sample',
      '/businesses?q=acme&type=brand',
      '/api/v1/rate/businesses',
      '/api/v1/rate/businesses/acme-corp',
      '/api/v1/rate/businesses?q=acme',
      '/api/v1/rate/openapi.json',
      '/api/v1/rate/products',
      '/api/v1/rate/products?brand=Apple&sort=price_asc',
      '/api/v1/rate/deals',
      '/api/v1/rate/deals?cat=smartphones&platform=shopee',
      '/api/v1/rate/leaderboard',
      '/api/v1/rate/leaderboard?brand=Apple&q=iphone',
      '/api/v1/rate/merchants?q=cellphones&sort=trust_desc',
      '/api/v1/rate/merchants/directory?q=cellphones&sort=rating_desc',
      '/api/v1/rate/chains/highlands-coffee/branches?province=ha-noi&district=cau-giay&sort=rating_desc',
      '/api/v1/rate/stats',
      '/api/v1/rate/requests',
      '/api/v1/rate/requests?sort=votes_desc',
      '/api/v1/rate/watchlist?slugs=apple-iphone-16',
      '/api/v1/rate/origin-lookup?code=8934563138165',
      '/api/v1/rate/og?type=product&slug=apple-iphone-16',
      '/api/v1/rate/og?type=deals',
      '/api/v1/rate/compare?slugs=apple-iphone-16,samsung-galaxy-s25',
      '/api/v1/rate/versus?pair=apple-iphone-16-vs-samsung-galaxy-s25',
      '/api/v1/rate/lookup?q=iphone',
      '/api/v1/rate/lookup?q=iphone&format=opensearch',
      '/api/v1/rate/inspect?q=iphone',
      '/api/v1/rate/markdown?path=/smartphones/apple-iphone-16',
      '/api/v1/rate/reviews?slug=apple-iphone-16',
      '/api/v1/rate/buy-or-wait?slug=apple-iphone-16-pro-max-256gb',
      '/api/v1/rate/combo-cart?items=apple-iphone-16,apple-airpods-pro-2',
      '/api/leaderboard-rows?cat=smartphones&offset=50',
      '/smartphones',
      '/smartphones?page=2',
      '/smartphones?page=500',
      '/smartphones?sort_order=custom',
      '/compare/apple-iphone-16-vs-samsung-galaxy-s25',
      '/llms.txt',
      '/llms-full.txt',
      '/manifest.webmanifest',
      '/opensearch.xml',
      '/.well-known/agent-card.json',
      '/.well-known/ai-plugin.json',
      '/.well-known/mcp.json',
      '/.well-known/mcp/server-card.json',
      '/.well-known/api-catalog',
      '/.well-known/security.txt',
    ];
    const expectedDisallowedPrivatePaths = [
      '/login',
      '/register',
      '/register?next=/watchlist',
      '/forgot-password',
      '/two-factor-auth',
      '/email/preferences',
      '/email/unsubscribed',
      '/business',
      '/business/',
      '/business/settings',
      '/business/settings?tab=profile',
      '/business?tab=listings',
      '/admin',
      '/admin/moderation',
      '/api/mcp',
      '/api/mcp/',
      '/api/mcp?session=abc',
      '/api/leaderboard-rows',
      '/api/reviews/11111111-2222-3333-4444-555555555555/vote',
      '/api/v1/rate/admin',
      '/api/v1/rate/admin/',
      '/api/v1/rate/admin/businesses',
      '/api/v1/rate/admin/place-claims',
      '/api/v1/rate/admin?status=pending',
      '/api/v1/rate/email/preferences',
      '/api/v1/rate/email/unsubscribe',
      '/api/v1/rate/onboarding/welcome',
      '/api/v1/rate/rewards/summary',
      '/api/v1/rate/business',
      '/api/v1/rate/business/',
      '/api/v1/rate/business/profile',
      '/api/v1/rate/business/listings',
      '/api/v1/rate/business/reviews',
      '/api/v1/rate/business?tab=reviews',
      '/api/v1/rate/watchlist',
      '/api/v1/rate/origin-lookup',
      '/api/v1/rate/og',
      '/api/v1/rate/compare',
      '/api/v1/rate/versus',
      '/api/v1/rate/lookup',
      '/api/v1/rate/inspect',
      '/api/v1/rate/markdown',
      '/api/v1/rate/reviews',
      '/api/v1/rate/buy-or-wait',
      '/api/v1/rate/reviews/my-ids',
      '/api/v1/rate/reviews/my-values',
      '/api/v1/rate/reviews/11111111-2222-3333-4444-555555555555',
      '/api/v1/rate/combo-cart',
      '/api/v1/rate/assistant/messages',
      '/api/v1/rate/assistant/sessions',
      '/api/v1/rate/watchlist/intent-parse',
      '/api/v1/rate/watchlist/intent-check',
      '/api/v1/rate/watchlist/intent-match',
      '/api/v1/rate/extension/lookup',
      '/api/v1/rate/extension/ingest',
      '/api/v1/rate/telemetry/item-view',
      '/api/v1/rate/requests/my-watches',
      '/api/v1/rate/requests/11111111-2222-3333-4444-555555555555/watch',
      '/api/v1/rate/reviewers/tech-lab/claim',
      // Combinatorial HTML filter/sort/search/compare crawl traps (DOS/Rate#7073)
      '/smartphones?sort=price_asc',
      '/smartphones?page=2&sort=rating_desc',
      '/smartphones?brand=Apple',
      '/smartphones?page=2&brand=Apple',
      '/smartphones?brands=Apple,Samsung',
      '/smartphones?page=2&brands=Apple',
      '/smartphones?minPrice=10000000',
      '/smartphones?page=2&minPrice=10000000',
      '/smartphones?maxPrice=20000000',
      '/smartphones?minPrice=10000000&maxPrice=20000000',
      '/smartphones?rating=4',
      '/smartphones?page=2&rating=4',
      '/smartphones?ram=8',
      '/smartphones?page=2&ram=8',
      '/smartphones?storage=256',
      '/smartphones?page=2&storage=256',
      '/smartphones?q=iphone',
      '/smartphones?page=2&q=iphone',
      '/cafes?province=ha-noi',
      '/cafes?page=2&province=ha-noi',
      '/cafes?district=cau-giay',
      '/cafes?province=ha-noi&district=cau-giay',
      '/chains?sector=coffee',
      '/chains?page=2&sector=coffee',
      '/banks?type=commercial',
      '/banks?page=2&type=commercial',
      '/smartphones?has5g=1&hasNfc=1&page=2',
      '/smartphones?highRefresh=1',
      '/smartphones?page=2&bigBattery=1',
      '/smartphones?fastCharge=1',
      '/smartphones?compactScreen=1',
      '/real-estate-projects?rel_developed_by=vinhomes',
      '/real-estate-projects?page=2&rel_developed_by=vinhomes',
      '/compare?slugs=iphone-16,galaxy-s25',
      '/compare?cat=smartphones&slugs=iphone-16,galaxy-s25',
      '/compare?cat=smartphones',
      '/compare?slugs=iphone-16,galaxy-s25&cat=smartphones',
      '/compare?category=smartphones',
      '/compare?category=smartphones&slugs=iphone-16,galaxy-s25',
      '/compare?slugs=iphone-16,galaxy-s25&category=smartphones',
      '/compare?page=2&category=smartphones',
      '/deals?cat=smartphones',
      '/deals?platform=shopee&cat=smartphones',
      '/deals?platform=shopee',
      '/deals?cat=smartphones&platform=shopee',
    ];

    for (const rule of prodRules) {
      const label = Array.isArray(rule.userAgent)
        ? rule.userAgent.join(',')
        : (rule.userAgent ?? '*');

      for (const publicPath of expectedAllowedBusinessPaths) {
        assert.equal(
          isAllowedByRfc9309Rule(rule, publicPath),
          true,
          `${label}: public path ${publicPath} must be ALLOWED under RFC 9309`
        );
      }

      for (const privatePath of expectedDisallowedPrivatePaths) {
        assert.equal(
          isAllowedByRfc9309Rule(rule, privatePath),
          false,
          `${label}: private path ${privatePath} must be DISALLOWED under RFC 9309`
        );
      }
    }

    assertCanonicalFallbackSitemap(prod.sitemap, 'production canonical');

    // Defensive copy check: mutating returned arrays must not affect next call
    if (Array.isArray(prodRules[0]?.allow)) {
      prodRules[0].allow.push('/mutated');
    }
    const freshProd = robots();
    assert.ok(Array.isArray(freshProd.rules));
    assert.deepEqual(freshProd.rules[0]?.allow, EXPECTED_ALLOW_PATHS);

    // 3. Valid custom base URLs normalize cleanly
    const validCases: Array<{ input: string; expected: string }> = [
      {
        input: 'https://rate.vn///',
        expected: 'https://rate.vn/sitemap.xml',
      },
      {
        input: '  https://rate.vn/  ',
        expected: 'https://rate.vn/sitemap.xml',
      },
      {
        input: 'https://staging.rate.vn/app///',
        expected: 'https://staging.rate.vn/app/sitemap.xml',
      },
      {
        input: 'http://localhost:3000/',
        expected: 'http://localhost:3000/sitemap.xml',
      },
    ];
    for (const testCase of validCases) {
      env.APP_PUBLIC_URL = testCase.input;
      const res = robots();
      assert.equal(
        res.sitemap,
        testCase.expected,
        `valid APP_PUBLIC_URL (${testCase.input}) must normalize cleanly`
      );
    }

    // 4. Hardened resolveSafeRobotsBaseUrl rejects lone surrogates, control chars,
    //    credentials, non-http(s) schemes, and oversized/malformed values
    const unsafeCases: Array<{ label: string; value: unknown }> = [
      { label: 'lone high surrogate in path', value: 'https://rate.vn/\uD800' },
      {
        label: 'lone high surrogate before ascii',
        value: 'https://rate.vn/\uD83Dpath',
      },
      { label: 'lone low surrogate in path', value: 'https://rate.vn/\uDC00' },
      { label: 'leading lone low surrogate', value: '\uDC00https://rate.vn' },
      {
        label: 'reversed surrogate pair',
        value: 'https://rate.vn/\uDC00\uD800',
      },
      { label: 'null byte', value: 'https://rate.vn/\u0000' },
      { label: 'trailing CRLF', value: 'https://rate.vn\r\n' },
      { label: 'leading newline', value: '\nhttps://rate.vn' },
      { label: 'embedded tab', value: 'https://rate.vn/\tfoo' },
      { label: 'zero-width format char', value: 'https://rate.vn/\u200B' },
      { label: 'bidi override format char', value: 'https://rate.vn/\u202E' },
      { label: 'replacement char', value: 'https://rate.vn/\uFFFD' },
      { label: 'username and password', value: 'https://user:pass@rate.vn' },
      { label: 'username only', value: 'https://user@rate.vn' },
      { label: 'password only', value: 'https://:pass@rate.vn' },
      { label: 'javascript scheme', value: 'javascript:alert(1)' },
      { label: 'data scheme', value: 'data:text/html,<h1>hi</h1>' },
      { label: 'ftp scheme', value: 'ftp://rate.vn' },
      { label: 'file scheme', value: 'file:///etc/passwd' },
      { label: 'ws scheme', value: 'ws://rate.vn' },
      { label: 'query string', value: 'https://rate.vn?ref=evil' },
      { label: 'hash fragment', value: 'https://rate.vn#section' },
      { label: 'internal space', value: 'https://rate.vn/bad path' },
      {
        label: 'oversized URL',
        value: `https://rate.vn/${'a'.repeat(2050)}`,
      },
      {
        label: 'oversized whitespace-padded URL',
        value: `${' '.repeat(2050)}https://rate.vn`,
      },
      { label: 'empty string', value: '' },
      { label: 'whitespace only', value: '   ' },
      { label: 'non-URL string', value: 'not-a-valid-url' },
      { label: 'null value', value: null },
      { label: 'undefined value', value: undefined },
      { label: 'number value', value: 42 },
      { label: 'object value', value: { href: 'https://evil.example' } },
    ];

    for (const testCase of unsafeCases) {
      env.APP_PUBLIC_URL = testCase.value as string;
      const res = robots();
      assertCanonicalFallbackSitemap(res.sitemap, testCase.label);
    }

    // 5. Non-production environments disallow indexing and omit sitemap
    for (const nonProdEnv of ['preview', 'development', undefined]) {
      if (nonProdEnv === undefined) {
        delete process.env.VERCEL_ENV;
      } else {
        process.env.VERCEL_ENV = nonProdEnv;
      }
      env.APP_PUBLIC_URL = 'https://rate.vn';
      const nonProd = robots();
      assert.deepEqual(nonProd, {
        rules: {
          userAgent: '*',
          disallow: '/',
        },
      });
    }
  } finally {
    if (prevVercelEnv === undefined) {
      delete process.env.VERCEL_ENV;
    } else {
      process.env.VERCEL_ENV = prevVercelEnv;
    }
    env.APP_PUBLIC_URL = prevPublicUrl;
  }

  console.log('✅ robots-ai-seo-guards suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
