import assert from 'node:assert/strict';
import type { MetadataRoute } from 'next';
import { GET as getWellKnownApiCatalog } from '../../app/.well-known/api-catalog/route';
import { GET as getWellKnownMcpJson } from '../../app/.well-known/mcp.json/route';
import { GET as getLlmsFullTxt } from '../../app/llms-full.txt/route';
import { GET as getLlmsTxt } from '../../app/llms.txt/route';
import robots from '../../app/robots';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_SUPPORTED_CATEGORY_COUNT,
  MCP_SUPPORTED_CATEGORY_GROUPS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
} from '../../server/rate/mcp';

function extractCanonicalUrls(markdown: string, expectedOrigin: string): URL[] {
  const matches = markdown.match(/https?:\/\/[^\s`)"'<>]+/g) ?? [];
  const parsedUrls: URL[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.origin === expectedOrigin) {
        parsedUrls.push(parsed);
      }
    } catch {
      // Ignore non-URL tokens.
    }
  }
  return parsedUrls;
}

const BARE_QUERY_REQUIRED_API_PATHS = new Set([
  '/v1/og',
  '/v1/combo-cart',
  '/api/v1/rate/og',
  '/api/v1/rate/combo-cart',
]);

function assertValidDiscoveryMarkdownLinks(
  markdown: string,
  label: string
): void {
  for (const match of markdown.matchAll(
    /\[[^\]]+\]\((https:\/\/(?:api\.)?rate\.vn[^)\s]+)\)/gi
  )) {
    const linkedUrl = new URL(match[1]!);
    const normalizedPath = linkedUrl.pathname.replace(/\/+$/, '');
    const isBareQueryRequired =
      BARE_QUERY_REQUIRED_API_PATHS.has(normalizedPath) &&
      linkedUrl.search === '';
    assert.equal(
      isBareQueryRequired,
      false,
      `${label} Markdown links must not point to bare 400 ${linkedUrl.origin}${normalizedPath}`
    );
    assert.notEqual(
      normalizedPath,
      '/api/mcp',
      `${label} clickable Markdown links must not point to POST-only /api/mcp`
    );
  }
}

async function main() {
  // 1. /llms-full.txt route response, headers, and content guarantees
  const llmsFullRes = await getLlmsFullTxt();
  assert.equal(llmsFullRes.status, 200);
  assert.equal(
    llmsFullRes.headers.get('content-type'),
    'text/plain; charset=utf-8'
  );
  assert.equal(llmsFullRes.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    llmsFullRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assert.equal(llmsFullRes.headers.get('x-content-type-options'), 'nosniff');

  const llmsFullBody = await llmsFullRes.text();
  assert.equal(llmsFullBody, buildRateLlmsFullTxt());
  assert.equal(
    /[\u2013\u2014]/.test(llmsFullBody),
    false,
    '/llms-full.txt must contain zero em-dashes or en-dashes'
  );
  assert.doesNotMatch(
    llmsFullBody,
    /(?:\d+\s*\/\s*10\b|\bout of 10\b|\bthang (?:điểm )?10\b)/i,
    '/llms-full.txt must strictly use the 5-star rating scale'
  );

  // Verify all supported categories from MCP_SUPPORTED_CATEGORY_GROUPS are present
  const allSlugs = MCP_SUPPORTED_CATEGORY_GROUPS.flatMap((group) => [
    ...group.slugs,
  ]);
  assert.equal(allSlugs.length, MCP_SUPPORTED_CATEGORY_COUNT);
  assert.ok(
    allSlugs.length >= 33,
    `expected at least 33 categories, got ${allSlugs.length}`
  );
  const canonicalRateOrigin = new URL(CANONICAL_RATE_ORIGIN).origin;
  const llmsFullCanonicalPaths = new Set(
    extractCanonicalUrls(llmsFullBody, canonicalRateOrigin).map(
      (url) => url.pathname
    )
  );
  for (const slug of allSlugs) {
    assert.ok(
      llmsFullCanonicalPaths.has(`/${slug}`),
      `/llms-full.txt must list canonical category URL ${canonicalRateOrigin}/${slug}`
    );
  }

  // Verify all MCP tools are documented
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.ok(
      llmsFullBody.includes(`\`${tool.name}\``),
      `/llms-full.txt must document MCP tool ${tool.name}`
    );
  }

  // Verify core AI-agent discovery content
  for (const expectedFragment of [
    'zero sponsored rankings',
    'EU Omnibus-aligned 30-day',
    '★ X.X/5',
    '/api/mcp',
    '/.well-known/mcp.json',
    '/api/v1/rate/openapi.json',
    '`vi`',
    '`en`',
    'canonical_citation_url',
    'observed_at',
  ]) {
    assert.ok(
      llmsFullBody.includes(expectedFragment),
      `/llms-full.txt must include "${expectedFragment}"`
    );
  }

  // 2. /llms.txt links to /llms-full.txt and machine-readable discovery metadata
  const llmsRes = await getLlmsTxt();
  assert.equal(llmsRes.status, 200);
  const llmsBody = await llmsRes.text();
  assert.equal(llmsBody, buildRateLlmsTxt());
  assert.ok(
    llmsBody.includes('/llms-full.txt'),
    '/llms.txt must link to /llms-full.txt'
  );
  assertValidDiscoveryMarkdownLinks(llmsBody, '/llms.txt');
  for (const disallowedMarkdown of [
    '[OG](https://api.rate.vn/v1/og)',
    '[OG](https://api.rate.vn/v1/og/)',
    '[OG](https://api.rate.vn/v1/og?)',
    '[OG](https://api.rate.vn/v1/og#preview)',
    '[Combo](https://api.rate.vn/v1/combo-cart)',
    '[OG](https://rate.vn/api/v1/rate/og)',
    '[Combo](https://rate.vn/api/v1/rate/combo-cart)',
    '[MCP](https://rate.vn/api/mcp)',
    '[MCP](https://rate.vn/api/mcp/)',
  ]) {
    assert.throws(
      () => assertValidDiscoveryMarkdownLinks(disallowedMarkdown, 'synthetic'),
      `expected guard to reject ${disallowedMarkdown}`
    );
  }
  for (const allowedMarkdown of [
    '[OG](https://api.rate.vn/v1/og?type=deals)',
    '[Combo](https://api.rate.vn/v1/combo-cart?items=1)',
    '[OG](https://rate.vn/api/v1/rate/og?type=deals)',
    '[Combo](https://rate.vn/api/v1/rate/combo-cart?items=1)',
  ]) {
    assert.doesNotThrow(
      () => assertValidDiscoveryMarkdownLinks(allowedMarkdown, 'synthetic'),
      `expected guard to allow ${allowedMarkdown}`
    );
  }

  // 2b. Both /llms.txt and /llms-full.txt advertise OpenSearch, security.txt, and Web App Manifest
  const canonicalOrigin = new URL(CANONICAL_RATE_ORIGIN).origin;
  const requiredDiscoveryPaths = [
    '/opensearch.xml',
    '/.well-known/security.txt',
    '/manifest.webmanifest',
  ];
  for (const [label, body] of [
    ['/llms.txt', llmsBody],
    ['/llms-full.txt', llmsFullBody],
  ] as const) {
    const urls = extractCanonicalUrls(body, canonicalOrigin);
    const pathnames = new Set(urls.map((u) => u.pathname));
    for (const expectedPath of requiredDiscoveryPaths) {
      assert.ok(
        pathnames.has(expectedPath),
        `${label} must advertise ${expectedPath} on ${canonicalOrigin}`
      );
    }
    const hasOpenSearchTemplate = urls.some(
      (u) =>
        u.pathname === '/inspect' && u.searchParams.get('q') === '{searchTerms}'
    );
    assert.ok(
      hasOpenSearchTemplate,
      `${label} must document the OpenSearch template /inspect?q={searchTerms}`
    );
  }

  // 3. /.well-known/mcp.json exposes canonical subdomain endpoints, compatible aliases, and llmsFullTxtUrl
  const mcpRes = await getWellKnownMcpJson();
  assert.equal(mcpRes.status, 200);
  const mcpDescriptor = (await mcpRes.json()) as Record<string, unknown>;
  const baseDescriptor = buildRateWellKnownMcpDescriptor();
  assert.equal(mcpDescriptor.url, 'https://mcp.rate.vn');
  assert.deepEqual(mcpDescriptor.endpoints, {
    mcp: 'https://mcp.rate.vn',
    aliases: [
      `${CANONICAL_RATE_ORIGIN}/mcp`,
      `${CANONICAL_RATE_ORIGIN}/api/mcp`,
    ],
    transport: 'streamable-http',
  });
  assert.equal(mcpDescriptor.openApiUrl, 'https://api.rate.vn/v1/openapi.json');
  assert.deepEqual(mcpDescriptor.openApiAliases, [
    `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
  ]);
  assert.deepEqual(mcpDescriptor.tools, baseDescriptor.tools);
  assert.deepEqual(mcpDescriptor.resources, baseDescriptor.resources);
  assert.deepEqual(
    mcpDescriptor.resourceTemplates,
    baseDescriptor.resourceTemplates
  );
  assert.deepEqual(mcpDescriptor.prompts, baseDescriptor.prompts);

  assert.equal(typeof mcpDescriptor.llmsTxtUrl, 'string');
  assert.equal(typeof mcpDescriptor.llmsFullTxtUrl, 'string');
  const parsedLlmsTxt = new URL(mcpDescriptor.llmsTxtUrl as string);
  const parsedLlmsFullTxt = new URL(mcpDescriptor.llmsFullTxtUrl as string);
  assert.equal(parsedLlmsTxt.origin, canonicalOrigin);
  assert.equal(parsedLlmsTxt.pathname, '/llms.txt');
  assert.equal(parsedLlmsFullTxt.origin, canonicalOrigin);
  assert.equal(parsedLlmsFullTxt.pathname, '/llms-full.txt');

  // 3b. /.well-known/api-catalog returns 200 application/linkset+json
  const apiCatalogRes = await getWellKnownApiCatalog();
  assert.equal(apiCatalogRes.status, 200);
  assert.equal(
    apiCatalogRes.headers.get('content-type'),
    'application/linkset+json; charset=utf-8'
  );
  assert.equal(apiCatalogRes.headers.get('access-control-allow-origin'), '*');
  const apiCatalogBody = (await apiCatalogRes.json()) as {
    linkset?: Array<{ anchor?: string }>;
  };
  assert.ok(
    Array.isArray(apiCatalogBody.linkset) &&
      apiCatalogBody.linkset.some(
        (entry) => entry.anchor === 'https://mcp.rate.vn'
      ),
    '/.well-known/api-catalog linkset must include https://mcp.rate.vn anchor'
  );

  // 4. robots.ts production vs non-production rules
  const prevVercelEnv = process.env.VERCEL_ENV;
  try {
    process.env.VERCEL_ENV = 'production';
    const prodRobots = robots();
    if (!Array.isArray(prodRobots.rules)) {
      assert.fail('production robots.rules must be an array');
    }
    const prodRules: Extract<MetadataRoute.Robots['rules'], unknown[]> =
      prodRobots.rules;
    assert.equal(typeof prodRobots.sitemap, 'string');
    const parsedSitemap = new URL(prodRobots.sitemap as string);
    assert.equal(parsedSitemap.origin, canonicalOrigin);
    assert.equal(parsedSitemap.pathname, '/sitemap.xml');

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
    const expectedPrivateDisallow = [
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
    const expectedAgents = [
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
      'Applebot-Extended',
      'DeepSeekBot',
      'DuckAssistBot',
      'cohere-ai',
      'Diffbot',
    ];

    for (const agent of expectedAgents) {
      const matched = prodRules.find((entry) => entry.userAgent === agent);
      if (!matched) {
        assert.fail(`production robots must define rule for ${agent}`);
      }
      assert.deepEqual(matched.allow, expectedAllow);
      assert.deepEqual(matched.disallow, expectedPrivateDisallow);
    }

    process.env.VERCEL_ENV = 'preview';
    const nonProdRobots = robots();
    assert.deepEqual(nonProdRobots, {
      rules: {
        userAgent: '*',
        disallow: '/',
      },
    });
  } finally {
    if (prevVercelEnv === undefined) {
      delete process.env.VERCEL_ENV;
    } else {
      process.env.VERCEL_ENV = prevVercelEnv;
    }
  }

  console.warn('  ✅ ai-agent-seo-discovery suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
