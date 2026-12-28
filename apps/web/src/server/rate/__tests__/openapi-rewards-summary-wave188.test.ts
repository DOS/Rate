/**
 * Regression suite for DOS/Rate#5901 (Wave 188):
 * Synchronizes the OpenAPI 3.1.0 specification in apps/web/src/server/rate/openapi.ts
 * (and live /api/v1/rate/openapi + /api/v1/rate/openapi.json endpoints) with Wave 187
 * hardened route handlers:
 * - PR #5892 GET /api/v1/rate/rewards/summary:
 *   - 200 headers: Cache-Control: private, no-store, Vary: Cookie, Authorization,
 *     X-Content-Type-Options: nosniff, RateLimit-Limit (60), RateLimit-Remaining (59),
 *     RateLimit-Reset (60), RateLimit-Policy (60;w=60), while preserving all 200 schema fields.
 *   - 400 (INVALID_QUERY): fail-fast URL/query bounds (<= 8,192 chars, <= 64 params,
 *     http:/https:, rejecting //, /\, \, raw or decoded ASCII control chars, lone surrogates)
 *     before charging the 60/min limiter, emitting static uncharged policy headers
 *     (RateLimit-Policy: 60;w=60, RateLimit-Limit: 60, RateLimit-Remaining: 60,
 *     RateLimit-Reset: 60) plus private security headers.
 *   - 429 (RATE_LIMIT_EXCEEDED): 60/min + Retry-After, RateLimit-Limit (60),
 *     RateLimit-Remaining (0), RateLimit-Reset (60), RateLimit-Policy (60;w=60),
 *     Access-Control-Expose-Headers, Cache-Control: private, no-store,
 *     Vary: Cookie, Authorization, X-Content-Type-Options: nosniff.
 *   - 503 (SERVICE_UNAVAILABLE): dual-failure fallback error with Cache-Control: private, no-store,
 *     Vary: Cookie, Authorization, X-Content-Type-Options: nosniff, and RateLimit-* headers.
 * - PR #5891 GET /api/v1/rate/markdown:
 *   - Healthy cacheable /combo-cart?items=... 200 (public, s-maxage=60, stale-while-revalidate=300)
 *     emits static-only RateLimit-Policy: 60;w=60 and omits per-caller RateLimit-Limit,
 *     RateLimit-Remaining, and RateLimit-Reset (degraded no-store retains per-caller RateLimit-*).
 *   - Decoded query key/value ASCII control characters are rejected fail-fast before rate limits
 *     with 400 ApiError (code: "INVALID_QUERY").
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import type { RewardsHubSummary } from '@/server/rate/rewards-hub';
import type { executeComboCartOptimization } from '@/server/rate/combo-cart';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';
import type * as rewardsSummaryRouteModule from '@/app/api/v1/rate/rewards/summary/route';
import type * as markdownRouteModule from '@/app/api/v1/rate/markdown/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const REWARDS_PATH = '/api/v1/rate/rewards/summary';
const MARKDOWN_PATH = '/api/v1/rate/markdown';
const REWARDS_BASE_URL = `https://rate.vn${REWARDS_PATH}`;
const MARKDOWN_BASE_URL = `https://rate.vn${MARKDOWN_PATH}`;

const EXPECTED_REWARDS_STATUSES = ['200', '400', '429', '503'] as const;
const EXPECTED_MARKDOWN_STATUSES = [
  '200',
  '400',
  '404',
  '429',
  '500',
  '503',
] as const;
const EXPECTED_REWARDS_429_EXPOSE =
  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';

interface OpenApiHeaderDoc {
  description?: string;
  schema?: { type?: string; example?: string | number };
}

interface OpenApiJsonSchemaDoc {
  $ref?: string;
  type?: string | string[];
  const?: unknown;
  required?: string[];
  properties?: Record<string, OpenApiJsonSchemaDoc>;
}

interface OpenApiResponseDoc {
  description?: string;
  headers?: Record<string, OpenApiHeaderDoc>;
  content?: Record<string, { schema?: OpenApiJsonSchemaDoc }>;
}

interface OpenApiOperationDoc {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: Array<{
    name?: string;
    in?: string;
    required?: boolean;
    description?: string;
  }>;
  responses?: Record<string, OpenApiResponseDoc>;
}

interface OpenApiSpecShape {
  openapi?: string;
  paths?: Record<string, { get?: OpenApiOperationDoc }>;
}

function assertCleanCopyStrings(value: unknown, trail: string): void {
  if (typeof value === 'string') {
    assert.equal(
      EM_EN_DASH_RE.test(value),
      false,
      `${trail} must not contain Unicode em/en-dashes`
    );
    assert.equal(
      TEN_POINT_RE.test(value),
      false,
      `${trail} must not contain /10 or thang 10 rating copy`
    );
    assert.equal(
      LONE_SURROGATE_RE.test(value),
      false,
      `${trail} must not contain raw UTF-16 lone surrogates`
    );
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertCleanCopyStrings(value[i], `${trail}[${i}]`);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assertCleanCopyStrings(k, `${trail}.<key:${k}>`);
      assertCleanCopyStrings(v, `${trail}.${k}`);
    }
  }
}

function assertRewardsPrivateSecurityHeaders(
  headers: Record<string, OpenApiHeaderDoc> | undefined,
  label: string
): void {
  assert.ok(headers, `${label}: headers must be defined`);
  assert.equal(
    headers['Cache-Control']?.schema?.example,
    'private, no-store',
    `${label}: Cache-Control example must be private, no-store`
  );
  assert.equal(
    headers['Vary']?.schema?.example,
    'Cookie, Authorization',
    `${label}: Vary example must be Cookie, Authorization`
  );
  assert.equal(
    headers['X-Content-Type-Options']?.schema?.example,
    'nosniff',
    `${label}: X-Content-Type-Options example must be nosniff`
  );
  assert.equal(
    headers['RateLimit-Policy']?.schema?.example,
    '60;w=60',
    `${label}: RateLimit-Policy example must be 60;w=60`
  );
}

function assertRewardsSummaryOpenApiContract(
  op: OpenApiOperationDoc | undefined,
  sourceLabel: string
): void {
  assert.ok(op, `${sourceLabel}: GET ${REWARDS_PATH} must exist`);
  assert.equal(op.operationId, 'getRewardsSummary');

  const desc = op.description ?? '';
  assert.match(desc, /8,192/, `${sourceLabel}: description mentions 8,192`);
  assert.match(desc, /64/, `${sourceLabel}: description mentions 64 params`);
  assert.match(desc, /http:/, `${sourceLabel}: description mentions http:`);
  assert.match(desc, /https:/, `${sourceLabel}: description mentions https:`);
  assert.match(
    desc,
    /protocol-relative/i,
    `${sourceLabel}: description mentions protocol-relative`
  );
  assert.ok(desc.includes('//'), `${sourceLabel}: description mentions //`);
  assert.match(
    desc,
    /backslash/i,
    `${sourceLabel}: description mentions backslash`
  );
  assert.ok(
    desc.includes('/\\') && desc.includes('\\'),
    `${sourceLabel}: description mentions /\\ and \\`
  );
  assert.match(
    desc,
    /decoded query ASCII control/i,
    `${sourceLabel}: description mentions decoded query ASCII control chars`
  );
  assert.match(
    desc,
    /lone surrogate/i,
    `${sourceLabel}: description mentions lone surrogates`
  );
  assert.match(
    desc,
    /before charging/i,
    `${sourceLabel}: description mentions fail-fast before charging limiter`
  );
  assert.match(desc, /60\/min/i, `${sourceLabel}: description mentions 60/min`);
  assert.match(
    desc,
    /INVALID_QUERY/,
    `${sourceLabel}: description mentions INVALID_QUERY`
  );
  assert.match(
    desc,
    /RATE_LIMIT_EXCEEDED/,
    `${sourceLabel}: description mentions RATE_LIMIT_EXCEEDED`
  );
  assert.match(
    desc,
    /SERVICE_UNAVAILABLE/,
    `${sourceLabel}: description mentions SERVICE_UNAVAILABLE`
  );
  assert.match(
    desc,
    /RateLimit-Policy:\s*60;w=60/,
    `${sourceLabel}: description mentions RateLimit-Policy: 60;w=60`
  );
  assert.match(
    desc,
    /Access-Control-Expose-Headers/,
    `${sourceLabel}: description mentions Access-Control-Expose-Headers`
  );
  assert.match(
    desc,
    /Cache-Control:\s*private, no-store/,
    `${sourceLabel}: description mentions Cache-Control: private, no-store`
  );
  assert.match(
    desc,
    /Vary:\s*Cookie, Authorization/,
    `${sourceLabel}: description mentions Vary: Cookie, Authorization`
  );
  assert.match(
    desc,
    /X-Content-Type-Options:\s*nosniff/,
    `${sourceLabel}: description mentions X-Content-Type-Options: nosniff`
  );

  const responses = op.responses ?? {};
  assert.deepEqual(
    Object.keys(responses).sort(),
    [...EXPECTED_REWARDS_STATUSES],
    `${sourceLabel}: documented status codes must be exactly 200, 400, 429, 503`
  );

  // 200 response contract
  const resp200 = responses['200'];
  assert.ok(resp200, `${sourceLabel}: 200 response must exist`);
  assertRewardsPrivateSecurityHeaders(resp200.headers, `${sourceLabel} 200`);
  assert.equal(resp200.headers?.['RateLimit-Limit']?.schema?.example, 60);
  assert.equal(resp200.headers?.['RateLimit-Remaining']?.schema?.example, 59);
  assert.equal(resp200.headers?.['RateLimit-Reset']?.schema?.example, 60);
  assert.deepEqual(Object.keys(resp200.headers ?? {}).sort(), [
    'Cache-Control',
    'RateLimit-Limit',
    'RateLimit-Policy',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'Vary',
    'X-Content-Type-Options',
  ]);
  const schema200 = resp200.content?.['application/json']?.schema;
  assert.equal(schema200?.type, 'object');
  assert.deepEqual(schema200?.required, [
    'ok',
    'liveSchema',
    'authenticated',
    'account',
    'epoch',
    'quests',
    'ledger',
    'rankPerks',
    'spendUtilities',
  ]);
  for (const prop of [
    'ok',
    'liveSchema',
    'degraded',
    'epochDegraded',
    'questsDegraded',
    'authenticated',
    'account',
    'epoch',
    'quests',
    'ledger',
    'rankPerks',
    'spendUtilities',
  ]) {
    assert.ok(
      schema200?.properties?.[prop],
      `${sourceLabel} 200: must preserve schema property "${prop}"`
    );
  }

  // 400 response contract (pre-limit INVALID_QUERY)
  const resp400 = responses['400'];
  assert.ok(resp400, `${sourceLabel}: 400 response must exist`);
  assert.equal(
    resp400.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.match(resp400.description ?? '', /INVALID_QUERY/);
  assert.match(resp400.description ?? '', /8,192/);
  assert.match(resp400.description ?? '', /64/);
  assert.match(resp400.description ?? '', /before charging/i);
  assertRewardsPrivateSecurityHeaders(resp400.headers, `${sourceLabel} 400`);
  assert.equal(resp400.headers?.['RateLimit-Limit']?.schema?.example, 60);
  assert.equal(resp400.headers?.['RateLimit-Remaining']?.schema?.example, 60);
  assert.equal(resp400.headers?.['RateLimit-Reset']?.schema?.example, 60);

  // 429 response contract (RATE_LIMIT_EXCEEDED)
  const resp429 = responses['429'];
  assert.ok(resp429, `${sourceLabel}: 429 response must exist`);
  assert.equal(
    resp429.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.match(resp429.description ?? '', /RATE_LIMIT_EXCEEDED/);
  assert.match(resp429.description ?? '', /60 requests per minute/i);
  assertRewardsPrivateSecurityHeaders(resp429.headers, `${sourceLabel} 429`);
  assert.equal(resp429.headers?.['Retry-After']?.schema?.example, 60);
  assert.equal(resp429.headers?.['RateLimit-Limit']?.schema?.example, 60);
  assert.equal(resp429.headers?.['RateLimit-Remaining']?.schema?.example, 0);
  assert.equal(resp429.headers?.['RateLimit-Reset']?.schema?.example, 60);
  assert.equal(
    resp429.headers?.['Access-Control-Expose-Headers']?.schema?.example,
    EXPECTED_REWARDS_429_EXPOSE
  );

  // 503 response contract (SERVICE_UNAVAILABLE)
  const resp503 = responses['503'];
  assert.ok(resp503, `${sourceLabel}: 503 response must exist`);
  assert.equal(
    resp503.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.match(resp503.description ?? '', /SERVICE_UNAVAILABLE/);
  assertRewardsPrivateSecurityHeaders(resp503.headers, `${sourceLabel} 503`);
  assert.equal(resp503.headers?.['RateLimit-Limit']?.schema?.example, 60);
  assert.equal(resp503.headers?.['RateLimit-Remaining']?.schema?.example, 59);
  assert.equal(resp503.headers?.['RateLimit-Reset']?.schema?.example, 60);

  assertCleanCopyStrings(op, `${sourceLabel} ${REWARDS_PATH}`);
}

function assertMarkdownWave188OpenApiContract(
  op: OpenApiOperationDoc | undefined,
  sourceLabel: string
): void {
  assert.ok(op, `${sourceLabel}: GET ${MARKDOWN_PATH} must exist`);
  assert.equal(op.operationId, 'getMarkdownView');

  const desc = op.description ?? '';
  assert.match(
    desc,
    /decoded query ASCII control-char/i,
    `${sourceLabel}: /markdown description mentions decoded query ASCII control-char rejection`
  );
  assert.match(
    desc,
    /static-only `RateLimit-Policy: 60;w=60`/,
    `${sourceLabel}: /markdown description mentions static-only RateLimit-Policy: 60;w=60`
  );
  assert.match(
    desc,
    /omit per-caller `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`/i,
    `${sourceLabel}: /markdown description notes per-caller RateLimit-* omission on healthy cacheable /combo-cart`
  );
  assert.match(
    desc,
    /public, s-maxage=60, stale-while-revalidate=300/,
    `${sourceLabel}: /markdown description mentions public, s-maxage=60, stale-while-revalidate=300`
  );

  const responses = op.responses ?? {};
  assert.deepEqual(
    Object.keys(responses).sort(),
    [...EXPECTED_MARKDOWN_STATUSES],
    `${sourceLabel}: /markdown status codes must remain 200, 400, 404, 429, 500, 503`
  );

  const resp200 = responses['200'];
  assert.ok(resp200, `${sourceLabel}: /markdown 200 must exist`);
  assert.match(
    resp200.description ?? '',
    /static-only `RateLimit-Policy: 60;w=60`/
  );
  assert.match(
    resp200.description ?? '',
    /without per-caller `RateLimit-Limit`, `RateLimit-Remaining`, or `RateLimit-Reset`/i
  );
  const cc200Desc = resp200.headers?.['Cache-Control']?.description ?? '';
  assert.match(cc200Desc, /static-only `RateLimit-Policy: 60;w=60`/);
  assert.match(
    cc200Desc,
    /no per-caller `RateLimit-Limit`\/`RateLimit-Remaining`\/`RateLimit-Reset`/
  );
  const rlPolicy200 = resp200.headers?.['RateLimit-Policy'];
  assert.equal(rlPolicy200?.schema?.example, '60;w=60');
  assert.match(
    rlPolicy200?.description ?? '',
    /omit per-caller `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`/i
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      resp200.headers ?? {},
      'RateLimit-Limit'
    ),
    false,
    `${sourceLabel}: /markdown 200 must not advertise per-caller RateLimit-Limit on cacheable responses`
  );

  const resp400 = responses['400'];
  assert.ok(resp400, `${sourceLabel}: /markdown 400 must exist`);
  assert.match(
    resp400.description ?? '',
    /raw or decoded query key\/value ASCII control characters/i
  );
  assert.match(resp400.description ?? '', /code: "INVALID_QUERY"/);
  assert.equal(resp400.headers?.['Cache-Control']?.schema?.example, 'no-store');
  assert.equal(
    resp400.headers?.['X-Content-Type-Options']?.schema?.example,
    'nosniff'
  );
  assert.equal(resp400.headers?.['X-Robots-Tag']?.schema?.example, 'noindex');

  assertCleanCopyStrings(op, `${sourceLabel} ${MARKDOWN_PATH}`);
}

function makeStubRewardsSummary(): RewardsHubSummary {
  return {
    ok: true,
    liveSchema: true,
    degraded: false,
    epochDegraded: false,
    questsDegraded: false,
    authenticated: false,
    account: null,
    epoch: {
      epochNumber: 52,
      poolRate: 50_000,
      status: 'open',
      startsAt: '2026-12-21T00:00:00Z',
      endsAt: '2026-12-28T00:00:00Z',
      fixedCap: true,
    },
    quests: [],
    ledger: [],
    rankPerks: [],
    spendUtilities: [],
  } as unknown as RewardsHubSummary;
}

type ComboCartResult = Awaited<ReturnType<typeof executeComboCartOptimization>>;

function makeStubComboResult(degraded: boolean): ComboCartResult {
  return {
    ok: true,
    degraded,
    query: {
      items: ['apple-iphone-16-128gb', 'apple-airpods-pro-2-usb-c'],
      officialOnly: false,
      minTrust: 80,
      maxStores: 3,
      shippingVnd: 0,
      locale: 'en',
    },
    items: [],
    missingSlugs: [],
    singleStoreBest: null,
    multiStoreOptimal: null,
    savingsVsSingleStoreVnd: 0,
    savingsVsSingleStorePct: 0,
    cheapestPerItemSubtotalVnd: 0,
    uncoveredSlugs: [],
    merchantBadges: [],
    diagnostics: {
      totalOffersScanned: 0,
      filteredOutByTrust: 0,
      filteredOutByOfficial: 0,
      candidateStores: 0,
    },
  } as unknown as ComboCartResult;
}

async function withStubbedRewardsSummaryRoute(
  stubs: { rewardsHub?: Record<string, unknown> },
  fn: (route: typeof rewardsSummaryRouteModule) => Promise<void>
): Promise<void> {
  const routePath =
    require.resolve('../../../app/api/v1/rate/rewards/summary/route');
  const realRewardsHub = require('@/server/rate/rewards-hub') as Record<
    string,
    unknown
  >;
  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/rewards-hub' && stubs.rewardsHub) {
      return { ...realRewardsHub, ...stubs.rewardsHub };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof rewardsSummaryRouteModule;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

async function withStubbedMarkdownRoute(
  stubs: { comboCart?: Record<string, unknown> },
  fn: (route: typeof markdownRouteModule) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../../../app/api/v1/rate/markdown/route');
  const realComboCart = require('@/server/rate/combo-cart') as Record<
    string,
    unknown
  >;
  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/combo-cart' && stubs.comboCart) {
      return { ...realComboCart, ...stubs.comboCart };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof markdownRouteModule;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

describe('Wave 188 OpenAPI parity for /api/v1/rate/rewards/summary and /api/v1/rate/markdown (DOS/Rate#5901)', () => {
  it('verifies buildRateOpenApiSpec and live /openapi + /openapi.json routes match Wave 187 contracts', async () => {
    const baseSpec = buildRateOpenApiSpec(
      'https://rate.vn'
    ) as unknown as OpenApiSpecShape;
    assert.equal(baseSpec.openapi, '3.1.0');
    assertRewardsSummaryOpenApiContract(
      baseSpec.paths?.[REWARDS_PATH]?.get,
      'buildRateOpenApiSpec'
    );
    assertMarkdownWave188OpenApiContract(
      baseSpec.paths?.[MARKDOWN_PATH]?.get,
      'buildRateOpenApiSpec'
    );

    // Sibling public GET endpoints remain preserved and untouched.
    for (const siblingPath of [
      '/api/v1/rate/products',
      '/api/v1/rate/deals',
      '/api/v1/rate/combo-cart',
      '/api/v1/rate/og',
      '/api/v1/rate/places/{id}/google-photos',
    ]) {
      assert.ok(
        baseSpec.paths?.[siblingPath]?.get,
        `Sibling GET ${siblingPath} must remain documented`
      );
    }

    // Live /api/v1/rate/openapi endpoint
    const resOpenApi = await openapiRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/openapi')
    );
    assert.equal(resOpenApi.status, 200);
    const liveSpec1 = (await resOpenApi.json()) as OpenApiSpecShape;
    assertRewardsSummaryOpenApiContract(
      liveSpec1.paths?.[REWARDS_PATH]?.get,
      'GET /api/v1/rate/openapi'
    );
    assertMarkdownWave188OpenApiContract(
      liveSpec1.paths?.[MARKDOWN_PATH]?.get,
      'GET /api/v1/rate/openapi'
    );

    // Live /api/v1/rate/openapi.json endpoint
    const resOpenApiJson = await openapiJsonRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
    );
    assert.equal(resOpenApiJson.status, 200);
    const liveSpec2 = (await resOpenApiJson.json()) as OpenApiSpecShape;
    assertRewardsSummaryOpenApiContract(
      liveSpec2.paths?.[REWARDS_PATH]?.get,
      'GET /api/v1/rate/openapi.json'
    );
    assertMarkdownWave188OpenApiContract(
      liveSpec2.paths?.[MARKDOWN_PATH]?.get,
      'GET /api/v1/rate/openapi.json'
    );
  });

  it('verifies live GET /api/v1/rate/rewards/summary runtime parity across 200, 400, 429, and 503', async () => {
    const spec = buildRateOpenApiSpec(
      'https://rate.vn'
    ) as unknown as OpenApiSpecShape;
    const responses = spec.paths?.[REWARDS_PATH]?.get?.responses ?? {};
    let shouldFailBoth = false;

    await withStubbedRewardsSummaryRoute(
      {
        rewardsHub: {
          getRewardsHubSummary: async () => {
            if (shouldFailBoth) {
              throw new Error('simulated rewards outage');
            }
            return makeStubRewardsSummary();
          },
        },
      },
      async (route) => {
        // 1. Live 400 INVALID_QUERY fail-fast parity before charging 60/min limiter
        const invalidIp = '198.51.188.10';
        const tooManyParams = Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&');
        const invalidRequests: Array<{ label: string; request: unknown }> = [
          {
            label: 'URL exceeding 8,192 chars',
            request: {
              url: `${REWARDS_BASE_URL}?pad=${'a'.repeat(8_200)}`,
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'more than 64 query params',
            request: {
              url: `${REWARDS_BASE_URL}?${tooManyParams}`,
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'non-http(s) scheme',
            request: {
              url: 'ftp://rate.vn/api/v1/rate/rewards/summary',
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'protocol-relative // prefix',
            request: {
              url: '//evil.example/api/v1/rate/rewards/summary',
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'backslash /\\ prefix',
            request: {
              url: '/\\evil.example/api/v1/rate/rewards/summary',
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'leading backslash \\ prefix',
            request: {
              url: '\\evil.example/api/v1/rate/rewards/summary',
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'raw ASCII control char',
            request: {
              url: `${REWARDS_BASE_URL}?ref=ok\u0007`,
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'decoded percent-encoded ASCII control char',
            request: new NextRequest(`${REWARDS_BASE_URL}?ref=ok%00bad`, {
              headers: { 'x-forwarded-for': invalidIp },
            }),
          },
          {
            label: 'raw UTF-16 lone surrogate',
            request: {
              url: `${REWARDS_BASE_URL}?ref=\uD800`,
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
        ];

        for (const { label, request } of invalidRequests) {
          const res400 = await route.GET(request as NextRequest);
          assert.equal(res400.status, 400, `Expected 400 for ${label}`);
          assert.equal(
            res400.headers.get('cache-control'),
            responses['400']?.headers?.['Cache-Control']?.schema?.example,
            `400 Cache-Control parity for ${label}`
          );
          assert.equal(
            res400.headers.get('vary'),
            responses['400']?.headers?.['Vary']?.schema?.example,
            `400 Vary parity for ${label}`
          );
          assert.equal(
            res400.headers.get('x-content-type-options'),
            responses['400']?.headers?.['X-Content-Type-Options']?.schema
              ?.example,
            `400 nosniff parity for ${label}`
          );
          assert.equal(
            res400.headers.get('ratelimit-policy'),
            responses['400']?.headers?.['RateLimit-Policy']?.schema?.example,
            `400 RateLimit-Policy parity for ${label}`
          );
          assert.equal(
            res400.headers.get('ratelimit-limit'),
            String(
              responses['400']?.headers?.['RateLimit-Limit']?.schema?.example
            ),
            `400 RateLimit-Limit parity for ${label}`
          );
          assert.equal(
            res400.headers.get('ratelimit-remaining'),
            String(
              responses['400']?.headers?.['RateLimit-Remaining']?.schema
                ?.example
            ),
            `400 RateLimit-Remaining uncharged parity for ${label}`
          );
          assert.equal(
            res400.headers.get('ratelimit-reset'),
            String(
              responses['400']?.headers?.['RateLimit-Reset']?.schema?.example
            ),
            `400 RateLimit-Reset parity for ${label}`
          );
          const body400 = (await res400.json()) as Record<string, unknown>;
          assert.equal(body400.ok, false, `400 ok=false for ${label}`);
          assert.equal(
            body400.code,
            'INVALID_QUERY',
            `400 code=INVALID_QUERY for ${label}`
          );
          assert.equal(
            typeof body400.error,
            'string',
            `400 string error for ${label}`
          );
        }

        // 2. Live 200 parity on same IP proves fail-fast 400s did not charge the 60/min bucket
        const res200 = await route.GET(
          new NextRequest(REWARDS_BASE_URL, {
            headers: { 'x-forwarded-for': invalidIp },
          })
        );
        assert.equal(res200.status, 200);
        assert.equal(
          res200.headers.get('cache-control'),
          responses['200']?.headers?.['Cache-Control']?.schema?.example
        );
        assert.equal(
          res200.headers.get('vary'),
          responses['200']?.headers?.['Vary']?.schema?.example
        );
        assert.equal(
          res200.headers.get('x-content-type-options'),
          responses['200']?.headers?.['X-Content-Type-Options']?.schema?.example
        );
        assert.equal(
          res200.headers.get('ratelimit-limit'),
          String(
            responses['200']?.headers?.['RateLimit-Limit']?.schema?.example
          )
        );
        assert.equal(
          res200.headers.get('ratelimit-remaining'),
          String(
            responses['200']?.headers?.['RateLimit-Remaining']?.schema?.example
          ),
          'First valid request after fail-fast 400s must still see 59 remaining'
        );
        assert.equal(
          res200.headers.get('ratelimit-policy'),
          responses['200']?.headers?.['RateLimit-Policy']?.schema?.example
        );
        const reset200 = Number(res200.headers.get('ratelimit-reset'));
        assert.ok(
          Number.isInteger(reset200) && reset200 >= 1 && reset200 <= 60
        );
        const body200 = (await res200.json()) as Record<string, unknown>;
        const required200Keys =
          responses['200']?.content?.['application/json']?.schema?.required ??
          [];
        for (const reqKey of required200Keys) {
          assert.ok(
            Object.prototype.hasOwnProperty.call(body200, reqKey),
            `Live 200 body must contain required OpenAPI key "${reqKey}"`
          );
        }

        // 3. Live 503 SERVICE_UNAVAILABLE parity when primary and fallback both throw
        shouldFailBoth = true;
        const res503 = await route.GET(
          new NextRequest(REWARDS_BASE_URL, {
            headers: { 'x-forwarded-for': '198.51.188.20' },
          })
        );
        shouldFailBoth = false;
        assert.equal(res503.status, 503);
        assert.equal(
          res503.headers.get('cache-control'),
          responses['503']?.headers?.['Cache-Control']?.schema?.example
        );
        assert.equal(
          res503.headers.get('vary'),
          responses['503']?.headers?.['Vary']?.schema?.example
        );
        assert.equal(
          res503.headers.get('x-content-type-options'),
          responses['503']?.headers?.['X-Content-Type-Options']?.schema?.example
        );
        assert.equal(
          res503.headers.get('ratelimit-limit'),
          String(
            responses['503']?.headers?.['RateLimit-Limit']?.schema?.example
          )
        );
        assert.equal(
          res503.headers.get('ratelimit-remaining'),
          String(
            responses['503']?.headers?.['RateLimit-Remaining']?.schema?.example
          )
        );
        assert.equal(
          res503.headers.get('ratelimit-policy'),
          responses['503']?.headers?.['RateLimit-Policy']?.schema?.example
        );
        const reset503 = Number(res503.headers.get('ratelimit-reset'));
        assert.ok(
          Number.isInteger(reset503) && reset503 >= 1 && reset503 <= 60
        );
        const body503 = (await res503.json()) as Record<string, unknown>;
        assert.equal(body503.ok, false);
        assert.equal(body503.code, 'SERVICE_UNAVAILABLE');
        assert.equal(typeof body503.error, 'string');

        // 4. Live 429 RATE_LIMIT_EXCEEDED parity after 60 requests in 60s window
        const limitIp = '198.51.188.30';
        for (let i = 0; i < 60; i += 1) {
          const okRes = await route.GET(
            new NextRequest(REWARDS_BASE_URL, {
              headers: { 'x-forwarded-for': limitIp },
            })
          );
          assert.equal(okRes.status, 200);
        }
        const res429 = await route.GET(
          new NextRequest(REWARDS_BASE_URL, {
            headers: { 'x-forwarded-for': limitIp },
          })
        );
        assert.equal(res429.status, 429);
        assert.equal(
          res429.headers.get('cache-control'),
          responses['429']?.headers?.['Cache-Control']?.schema?.example
        );
        assert.equal(
          res429.headers.get('vary'),
          responses['429']?.headers?.['Vary']?.schema?.example
        );
        assert.equal(
          res429.headers.get('x-content-type-options'),
          responses['429']?.headers?.['X-Content-Type-Options']?.schema?.example
        );
        assert.equal(
          res429.headers.get('ratelimit-limit'),
          String(
            responses['429']?.headers?.['RateLimit-Limit']?.schema?.example
          )
        );
        assert.equal(
          res429.headers.get('ratelimit-remaining'),
          String(
            responses['429']?.headers?.['RateLimit-Remaining']?.schema?.example
          )
        );
        assert.equal(
          res429.headers.get('ratelimit-policy'),
          responses['429']?.headers?.['RateLimit-Policy']?.schema?.example
        );
        assert.equal(
          res429.headers.get('access-control-expose-headers'),
          responses['429']?.headers?.['Access-Control-Expose-Headers']?.schema
            ?.example
        );
        const retryAfter = Number(res429.headers.get('retry-after'));
        const reset429 = Number(res429.headers.get('ratelimit-reset'));
        assert.ok(
          Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60
        );
        assert.equal(reset429, retryAfter);
        const body429 = (await res429.json()) as Record<string, unknown>;
        assert.equal(body429.ok, false);
        assert.equal(body429.code, 'RATE_LIMIT_EXCEEDED');
        assert.match(String(body429.error), /60 requests per minute/i);
      }
    );
  });

  it('verifies live GET /api/v1/rate/markdown runtime parity for decoded control-char 400 and cacheable /combo-cart RateLimit-Policy hygiene', async () => {
    const spec = buildRateOpenApiSpec(
      'https://rate.vn'
    ) as unknown as OpenApiSpecShape;
    const responses = spec.paths?.[MARKDOWN_PATH]?.get?.responses ?? {};
    let comboDegraded = false;

    await withStubbedMarkdownRoute(
      {
        comboCart: {
          executeComboCartOptimization: async () =>
            makeStubComboResult(comboDegraded),
        },
      },
      async (route) => {
        // 1. Decoded percent-encoded ASCII control chars in query key/value -> 400 INVALID_QUERY
        const decodedControlUrls = [
          `${MARKDOWN_BASE_URL}?path=/compare&locale=en%00`,
          `${MARKDOWN_BASE_URL}?path=/compare&x=%0a`,
          `${MARKDOWN_BASE_URL}?path=/compare&x=%7f`,
          `${MARKDOWN_BASE_URL}?path=/compare&k%0d=1`,
        ];
        for (const badUrl of decodedControlUrls) {
          const res400 = await route.GET(
            new NextRequest(badUrl, {
              headers: { 'x-forwarded-for': '198.51.188.40' },
            })
          );
          assert.equal(res400.status, 400, `Expected 400 for ${badUrl}`);
          assert.equal(
            res400.headers.get('cache-control'),
            responses['400']?.headers?.['Cache-Control']?.schema?.example
          );
          assert.equal(
            res400.headers.get('x-content-type-options'),
            responses['400']?.headers?.['X-Content-Type-Options']?.schema
              ?.example
          );
          assert.equal(
            res400.headers.get('x-robots-tag'),
            responses['400']?.headers?.['X-Robots-Tag']?.schema?.example
          );
          const body400 = (await res400.json()) as Record<string, unknown>;
          assert.equal(body400.ok, false);
          assert.equal(body400.code, 'INVALID_QUERY');
        }

        // 2. Healthy cacheable /combo-cart?items=... 200 emits static-only RateLimit-Policy: 60;w=60
        comboDegraded = false;
        const comboUrl = `${MARKDOWN_BASE_URL}?path=/combo-cart&items=apple-iphone-16-128gb,apple-airpods-pro-2-usb-c&locale=en`;
        const healthyComboRes = await route.GET(
          new NextRequest(comboUrl, {
            headers: { 'x-forwarded-for': '198.51.188.41' },
          })
        );
        assert.equal(healthyComboRes.status, 200);
        assert.equal(
          healthyComboRes.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=300'
        );
        assert.equal(
          healthyComboRes.headers.get('ratelimit-policy'),
          responses['200']?.headers?.['RateLimit-Policy']?.schema?.example
        );
        assert.equal(
          healthyComboRes.headers.get('ratelimit-limit'),
          null,
          'Healthy cacheable /combo-cart 200 must omit per-caller RateLimit-Limit'
        );
        assert.equal(
          healthyComboRes.headers.get('ratelimit-remaining'),
          null,
          'Healthy cacheable /combo-cart 200 must omit per-caller RateLimit-Remaining'
        );
        assert.equal(
          healthyComboRes.headers.get('ratelimit-reset'),
          null,
          'Healthy cacheable /combo-cart 200 must omit per-caller RateLimit-Reset'
        );
        assert.equal(
          healthyComboRes.headers.get('x-content-type-options'),
          responses['200']?.headers?.['X-Content-Type-Options']?.schema?.example
        );
        assert.equal(
          healthyComboRes.headers.get('x-robots-tag'),
          responses['200']?.headers?.['X-Robots-Tag']?.schema?.example
        );

        // 3. Degraded uncached /combo-cart?items=... 200 emits no-store and retains per-caller RateLimit-*
        comboDegraded = true;
        const degradedComboRes = await route.GET(
          new NextRequest(comboUrl, {
            headers: { 'x-forwarded-for': '198.51.188.42' },
          })
        );
        assert.equal(degradedComboRes.status, 200);
        assert.equal(degradedComboRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          degradedComboRes.headers.get('ratelimit-policy'),
          responses['200']?.headers?.['RateLimit-Policy']?.schema?.example
        );
        assert.equal(degradedComboRes.headers.get('ratelimit-limit'), '60');
        assert.equal(degradedComboRes.headers.get('ratelimit-remaining'), '59');
        const degradedReset = Number(
          degradedComboRes.headers.get('ratelimit-reset')
        );
        assert.ok(
          Number.isInteger(degradedReset) &&
            degradedReset >= 1 &&
            degradedReset <= 60
        );
      }
    );
  });
});
