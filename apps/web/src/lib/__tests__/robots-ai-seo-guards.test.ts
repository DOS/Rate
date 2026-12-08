import assert from 'node:assert/strict';
import type { MetadataRoute } from 'next';
import { env } from '@/env.mjs';
import * as robotsMod from '../../app/robots';
import robots from '../../app/robots';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_ALLOW_PATHS = [
  '/',
  '/llms.txt',
  '/llms-full.txt',
  '/.well-known/mcp.json',
  '/.well-known/api-catalog',
  '/.well-known/security.txt',
  '/api/mcp',
  '/api/v1/rate/openapi.json',
  '/manifest.webmanifest',
  '/opensearch.xml',
];

const EXPECTED_PRIVATE_DISALLOW_PATHS = [
  '/login',
  '/account',
  '/admin',
  '/watchlist',
  '/api/watchlist',
  '/api/alerts',
  '/api/v1/auth',
  '/api/csp-report',
  '/api/v1/rate/revalidate',
  '/api/v1/rate/watchlist/unsubscribe',
];

const EXPECTED_USER_AGENTS = [
  '*',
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
  'Applebot-Extended',
];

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

    // Verify Perplexity-User and MistralAI-User are explicitly present
    assert.ok(
      prodRules.some((entry) => entry.userAgent === 'Perplexity-User'),
      'Perplexity-User must be allowed in production robots()'
    );
    assert.ok(
      prodRules.some((entry) => entry.userAgent === 'MistralAI-User'),
      'MistralAI-User must be allowed in production robots()'
    );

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
