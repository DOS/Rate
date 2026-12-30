/**
 * Regression suite for DOS/Rate#5858 (Wave 185):
 * Synchronizes OpenAPI 3.1.0 contracts in apps/web/src/server/rate/openapi.ts
 * (and live /api/v1/rate/openapi + /api/v1/rate/openapi.json endpoints) for
 * GET /api/v1/rate/og and GET /api/v1/rate/markdown with Wave 184 hardened
 * runtime behavior (PR #5854 and PR #5853):
 * - /api/v1/rate/og: fail-fast 400 INVALID_QUERY URL bounds (<= 8,192 chars,
 *   <= 64 params, http:/https:, rejecting protocol-relative/backslash/
 *   control-char/lone-surrogate inputs before charging the 60/min limiter),
 *   RateLimit-Policy: 60;w=60 on 200/400/404/429/500/503 (exposed on 429),
 *   X-Content-Type-Options: nosniff across all responses, X-Robots-Tag:
 *   noindex, nofollow on errors, and guarded 503 SERVICE_UNAVAILABLE across
 *   all 5 card types (product, versus, deals, combo, business).
 * - /api/v1/rate/markdown: fail-fast 400 INVALID_QUERY URL bounds before rate
 *   limits, X-Content-Type-Options: nosniff across 200/400/404/429/500/503,
 *   200 Vary: Accept, Accept-Language, 400 INVALID_QUERY + X-Robots-Tag:
 *   noindex, 429 RATE_LIMIT_EXCEEDED + RateLimit-Policy (120;w=60 direct,
 *   60;w=60 /combo-cart?items=...) + X-Robots-Tag: noindex, and guarded 503
 *   SERVICE_UNAVAILABLE across routes while preserving Wave 118 place_details
 *   200 no-store degradation.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import * as ogRoute from '@/app/api/v1/rate/og/route';
import * as markdownRoute from '@/app/api/v1/rate/markdown/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const OG_BASE_URL = 'https://rate.vn/api/v1/rate/og';
const MARKDOWN_BASE_URL = 'https://rate.vn/api/v1/rate/markdown';

const EXPECTED_STATUSES = ['200', '400', '404', '429', '500', '503'] as const;

let ipCounter = 1;
function nextTestIp(subnet: number): string {
  ipCounter += 1;
  return `198.51.${subnet}.${(ipCounter % 200) + 10}`;
}

interface OpenApiHeaderDoc {
  description?: string;
  schema?: { type?: string; example?: string | number };
}

interface OpenApiResponseDoc {
  description?: string;
  headers?: Record<string, OpenApiHeaderDoc>;
  content?: Record<
    string,
    {
      schema?: {
        $ref?: string;
        type?: string;
        format?: string;
      };
    }
  >;
}

interface OpenApiOperationDoc {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: Array<{
    name?: string;
    description?: string;
  }>;
  responses?: Record<string, OpenApiResponseDoc>;
}

interface OpenApiSpecShape {
  openapi?: string;
  paths?: Record<string, { get?: OpenApiOperationDoc }>;
}

function makeEmptyRateClient(): RateSchemaClient {
  const emptyBuilder = (): Record<string, unknown> => {
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: () => chain,
      in: () => chain,
      neq: () => chain,
      is: () => chain,
      not: () => chain,
      or: () => chain,
      gt: () => chain,
      gte: () => chain,
      lt: () => chain,
      lte: () => chain,
      ilike: () => chain,
      filter: () => chain,
      match: () => chain,
      order: () => chain,
      limit: () => chain,
      range: () => chain,
      maybeSingle: () =>
        Promise.resolve({ data: null, error: null, status: 200 }),
      single: () => Promise.resolve({ data: null, error: null, status: 200 }),
      then: (
        onFulfilled?: (val: unknown) => unknown,
        onRejected?: (err: unknown) => unknown
      ) =>
        Promise.resolve({ data: [], error: null, status: 200 }).then(
          onFulfilled as never,
          onRejected as never
        ),
    };
    return chain;
  };

  return {
    from: () => emptyBuilder(),
    rpc: () => Promise.resolve({ data: [], error: null, status: 200 }),
  } as unknown as RateSchemaClient;
}

function makeUnavailableRateClient(): RateSchemaClient {
  const failingBuilder = (): Record<string, unknown> => {
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: () => chain,
      in: () => chain,
      neq: () => chain,
      is: () => chain,
      not: () => chain,
      or: () => chain,
      gt: () => chain,
      gte: () => chain,
      lt: () => chain,
      lte: () => chain,
      ilike: () => chain,
      filter: () => chain,
      match: () => chain,
      order: () => chain,
      limit: () => chain,
      range: () => chain,
      maybeSingle: () =>
        Promise.reject(
          new RateDataUnavailableError('wave185 query', {
            message: 'Simulated upstream outage (Wave 185)',
          })
        ),
      single: () =>
        Promise.reject(
          new RateDataUnavailableError('wave185 single', {
            message: 'Simulated upstream outage (Wave 185)',
          })
        ),
      then: (_onFulfilled: unknown, onRejected?: (err: unknown) => unknown) =>
        Promise.reject(
          new RateDataUnavailableError('wave185 list', {
            message: 'Simulated upstream outage (Wave 185)',
          })
        ).then(_onFulfilled as never, onRejected as never),
    };
    return chain;
  };

  return {
    from: () => failingBuilder(),
    rpc: () =>
      Promise.reject(
        new RateDataUnavailableError('wave185 rpc', {
          message: 'Simulated RPC outage (Wave 185)',
        })
      ),
  } as unknown as RateSchemaClient;
}

function assertOgOperationContract(
  ogGet: OpenApiOperationDoc | undefined,
  sourceLabel: string
): void {
  assert.ok(ogGet, `${sourceLabel}: GET /api/v1/rate/og must exist`);
  assert.equal(ogGet.operationId, 'getOgTruthCard');

  const desc = ogGet.description ?? '';
  assert.match(desc, /8,192/, `${sourceLabel}: /og description mentions 8,192`);
  assert.match(
    desc,
    /64/,
    `${sourceLabel}: /og description mentions 64 params`
  );
  assert.match(desc, /http:/, `${sourceLabel}: /og description mentions http:`);
  assert.match(
    desc,
    /https:/,
    `${sourceLabel}: /og description mentions https:`
  );
  assert.match(
    desc,
    /protocol-relative/i,
    `${sourceLabel}: /og description mentions protocol-relative`
  );
  assert.match(
    desc,
    /backslash/i,
    `${sourceLabel}: /og description mentions backslash`
  );
  assert.match(
    desc,
    /control-char|control char/i,
    `${sourceLabel}: /og description mentions control chars`
  );
  assert.match(
    desc,
    /lone[- ]surrogate/i,
    `${sourceLabel}: /og description mentions lone surrogates`
  );
  assert.match(
    desc,
    /INVALID_QUERY/,
    `${sourceLabel}: /og description mentions INVALID_QUERY`
  );
  assert.match(
    desc,
    /before charging/i,
    `${sourceLabel}: /og description mentions fail-fast before charging rate limiter`
  );
  assert.match(
    desc,
    /SERVICE_UNAVAILABLE/,
    `${sourceLabel}: /og description mentions SERVICE_UNAVAILABLE`
  );
  for (const cardType of ['product', 'versus', 'deals', 'combo', 'business']) {
    assert.match(
      desc,
      new RegExp(`\`${cardType}\``),
      `${sourceLabel}: /og description lists card type ${cardType}`
    );
  }
  assert.match(
    desc,
    /RateLimit-Policy: 60;w=60/,
    `${sourceLabel}: /og description mentions RateLimit-Policy: 60;w=60`
  );
  assert.match(
    desc,
    /429 returns `code: "RATE_LIMIT_EXCEEDED"`.*`RateLimit-Policy: 60;w=60`/i,
    `${sourceLabel}: /og description notes 429 emits RateLimit-Policy: 60;w=60`
  );

  const responses = ogGet.responses ?? {};
  assert.deepEqual(
    Object.keys(responses).sort(),
    [...EXPECTED_STATUSES].sort(),
    `${sourceLabel}: /og statuses must match 200/400/404/429/500/503`
  );

  // 200
  const resp200 = responses['200'];
  assert.equal(resp200?.content?.['image/png']?.schema?.format, 'binary');
  assert.equal(
    resp200?.headers?.['X-Content-Type-Options']?.schema?.example,
    'nosniff'
  );
  assert.equal(
    resp200?.headers?.['RateLimit-Policy']?.schema?.example,
    '60;w=60'
  );
  assert.match(
    resp200?.headers?.['RateLimit-Policy']?.description ?? '',
    /RateLimit-Limit/,
    `${sourceLabel}: /og 200 RateLimit-Policy notes degraded per-caller RateLimit-*`
  );

  // 400, 404, 500, 503 all advertise RateLimit-Policy: 60;w=60, nosniff, noindex, nofollow
  for (const status of ['400', '404', '500', '503'] as const) {
    const resp = responses[status];
    assert.ok(resp, `${sourceLabel}: /og ${status} must exist`);
    assert.equal(
      resp.content?.['application/json']?.schema?.$ref,
      '#/components/schemas/ApiError',
      `${sourceLabel}: /og ${status} must reference ApiError`
    );
    assert.equal(
      resp.headers?.['X-Content-Type-Options']?.schema?.example,
      'nosniff',
      `${sourceLabel}: /og ${status} must document X-Content-Type-Options: nosniff`
    );
    assert.equal(
      resp.headers?.['X-Robots-Tag']?.schema?.example,
      'noindex, nofollow',
      `${sourceLabel}: /og ${status} must document X-Robots-Tag: noindex, nofollow`
    );
    assert.equal(
      resp.headers?.['RateLimit-Policy']?.schema?.example,
      '60;w=60',
      `${sourceLabel}: /og ${status} must document RateLimit-Policy: 60;w=60`
    );
    assert.equal(
      resp.headers?.['Cache-Control']?.schema?.example,
      status === '404' ? 'public, max-age=0, s-maxage=60' : 'no-store',
      `${sourceLabel}: /og ${status} Cache-Control example must match runtime`
    );
  }

  assert.match(
    responses['400']?.description ?? '',
    /code: "INVALID_QUERY"/,
    `${sourceLabel}: /og 400 must document code: "INVALID_QUERY"`
  );
  assert.match(
    responses['503']?.description ?? '',
    /code: "SERVICE_UNAVAILABLE"/,
    `${sourceLabel}: /og 503 must document code: "SERVICE_UNAVAILABLE"`
  );
  for (const cardType of ['product', 'versus', 'deals', 'combo', 'business']) {
    assert.match(
      responses['503']?.description ?? '',
      new RegExp(`\`${cardType}\``),
      `${sourceLabel}: /og 503 must mention card type ${cardType}`
    );
  }

  // 429 emits and exposes RateLimit-Policy: 60;w=60 alongside Retry-After + RateLimit-* + nosniff + noindex, nofollow
  const resp429 = responses['429'];
  assert.ok(resp429, `${sourceLabel}: /og 429 must exist`);
  assert.equal(
    resp429.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.match(resp429.description ?? '', /code: "RATE_LIMIT_EXCEEDED"/);
  assert.match(resp429.description ?? '', /RateLimit-Policy:\s*60;w=60/i);
  assert.match(resp429.description ?? '', /Access-Control-Expose-Headers/i);
  assert.equal(resp429.headers?.['Cache-Control']?.schema?.example, 'no-store');
  assert.equal(
    resp429.headers?.['X-Content-Type-Options']?.schema?.example,
    'nosniff'
  );
  assert.equal(
    resp429.headers?.['X-Robots-Tag']?.schema?.example,
    'noindex, nofollow'
  );
  assert.equal(resp429.headers?.['Retry-After']?.schema?.example, 60);
  assert.equal(resp429.headers?.['RateLimit-Limit']?.schema?.example, 60);
  assert.equal(resp429.headers?.['RateLimit-Remaining']?.schema?.example, 0);
  assert.equal(resp429.headers?.['RateLimit-Reset']?.schema?.example, 60);
  assert.equal(
    resp429.headers?.['RateLimit-Policy']?.schema?.example,
    '60;w=60',
    `${sourceLabel}: /og 429 must document RateLimit-Policy: 60;w=60`
  );
  assert.equal(
    resp429.headers?.['Access-Control-Expose-Headers']?.schema?.example,
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
    `${sourceLabel}: /og 429 must document Access-Control-Expose-Headers`
  );
  assert.equal(
    resp429.headers?.['X-Rate-Data-Freshness']?.schema?.example,
    'unknown',
    `${sourceLabel}: /og 429 must document X-Rate-Data-Freshness: unknown`
  );

  // Strict copy hygiene
  const serialized = JSON.stringify(ogGet);
  assert.equal(EM_EN_DASH_RE.test(serialized), false);
  assert.equal(TEN_POINT_RE.test(serialized), false);
  assert.equal(LONE_SURROGATE_RE.test(serialized), false);
}

function assertMarkdownOperationContract(
  mdGet: OpenApiOperationDoc | undefined,
  sourceLabel: string
): void {
  assert.ok(mdGet, `${sourceLabel}: GET /api/v1/rate/markdown must exist`);
  assert.equal(mdGet.operationId, 'getMarkdownView');

  const desc = mdGet.description ?? '';
  assert.match(desc, /8,192/, `${sourceLabel}: /markdown desc mentions 8,192`);
  assert.match(desc, /64/, `${sourceLabel}: /markdown desc mentions 64 params`);
  assert.match(desc, /INVALID_QUERY/);
  assert.match(desc, /before checking rate limits/i);
  assert.match(desc, /RATE_LIMIT_EXCEEDED/);
  assert.match(desc, /SERVICE_UNAVAILABLE/);
  assert.match(desc, /place_details/);
  assert.match(desc, /200` \(`Cache-Control: no-store`\)/);
  assert.match(desc, /X-Content-Type-Options: nosniff/);
  for (const routeToken of [
    '/deals',
    '/combo-cart',
    '/categories',
    '/chains',
    '/requests',
    '/businesses',
    '/compare',
    '/inspect',
    '/developers',
    '/methodology',
    '/faq',
    '/about-us',
    '/privacy-policy',
    '/contact-us',
  ]) {
    assert.ok(
      desc.includes(routeToken),
      `${sourceLabel}: /markdown description must preserve route ${routeToken}`
    );
  }

  const responses = mdGet.responses ?? {};
  assert.deepEqual(
    Object.keys(responses).sort(),
    [...EXPECTED_STATUSES].sort(),
    `${sourceLabel}: /markdown statuses must match 200/400/404/429/500/503`
  );

  // Every status documents X-Content-Type-Options: nosniff and X-Robots-Tag: noindex
  for (const status of EXPECTED_STATUSES) {
    const resp = responses[status];
    assert.ok(resp, `${sourceLabel}: /markdown ${status} must exist`);
    assert.equal(
      resp.headers?.['X-Content-Type-Options']?.schema?.example,
      'nosniff',
      `${sourceLabel}: /markdown ${status} must document X-Content-Type-Options: nosniff`
    );
    assert.equal(
      resp.headers?.['X-Robots-Tag']?.schema?.example,
      'noindex',
      `${sourceLabel}: /markdown ${status} must document X-Robots-Tag: noindex`
    );
  }

  // 200 Vary: Accept, Accept-Language + Content-Signal + X-Markdown-Tokens + place_details
  const resp200 = responses['200'];
  assert.equal(
    resp200?.headers?.['Vary']?.schema?.example,
    'Accept, Accept-Language'
  );
  assert.equal(
    resp200?.headers?.['Content-Signal']?.schema?.example,
    'ai-train=yes, search=yes, ai-input=yes'
  );
  assert.equal(
    resp200?.headers?.['X-Markdown-Tokens']?.schema?.type,
    'integer'
  );
  assert.match(
    resp200?.headers?.['Cache-Control']?.description ?? '',
    /place_details/
  );

  // 400
  const resp400 = responses['400'];
  assert.equal(
    resp400?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.equal(
    resp400?.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );
  assert.match(resp400?.description ?? '', /code: "INVALID_QUERY"/);

  // 404
  const resp404 = responses['404'];
  assert.ok(resp404?.content?.['text/markdown']?.schema);
  assert.equal(
    resp404?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.equal(
    resp404?.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );
  assert.equal(
    resp404?.headers?.['Vary']?.schema?.example,
    'Accept, Accept-Language'
  );

  // 429
  const resp429 = responses['429'];
  assert.equal(
    resp429?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.equal(
    resp429?.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );
  assert.match(resp429?.description ?? '', /code: "RATE_LIMIT_EXCEEDED"/);
  assert.match(resp429?.description ?? '', /120;w=60/);
  assert.match(resp429?.description ?? '', /60;w=60/);
  assert.match(resp429?.description ?? '', /X-Rate-Data-Freshness:\s*unknown/i);
  assert.match(resp429?.description ?? '', /Access-Control-Expose-Headers/i);
  assert.equal(resp429?.headers?.['Retry-After']?.schema?.example, 60);
  assert.equal(resp429?.headers?.['RateLimit-Limit']?.schema?.example, 120);
  assert.equal(resp429?.headers?.['RateLimit-Remaining']?.schema?.example, 0);
  assert.equal(resp429?.headers?.['RateLimit-Reset']?.schema?.example, 60);
  assert.equal(
    resp429?.headers?.['RateLimit-Policy']?.schema?.example,
    '120;w=60'
  );
  assert.match(
    resp429?.headers?.['RateLimit-Policy']?.description ?? '',
    /60;w=60/
  );
  assert.equal(
    resp429?.headers?.['X-Rate-Data-Freshness']?.schema?.example,
    'unknown',
    `${sourceLabel}: /markdown 429 must document X-Rate-Data-Freshness: unknown`
  );
  assert.equal(
    resp429?.headers?.['Access-Control-Expose-Headers']?.schema?.example,
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
    `${sourceLabel}: /markdown 429 must document Access-Control-Expose-Headers`
  );

  // 500
  const resp500 = responses['500'];
  assert.equal(
    resp500?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.equal(
    resp500?.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );

  // 503
  const resp503 = responses['503'];
  assert.equal(
    resp503?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.equal(
    resp503?.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );
  assert.match(resp503?.description ?? '', /code: "SERVICE_UNAVAILABLE"/);
  assert.match(resp503?.description ?? '', /place_details/);
  assert.match(
    resp503?.description ?? '',
    /200` with `Cache-Control: no-store`/
  );

  // Strict copy hygiene
  const serialized = JSON.stringify(mdGet);
  assert.equal(EM_EN_DASH_RE.test(serialized), false);
  assert.equal(TEN_POINT_RE.test(serialized), false);
  assert.equal(LONE_SURROGATE_RE.test(serialized), false);
}

afterEach(() => {
  resetRateClientForTests();
});

describe('Wave 185 OpenAPI parity for /api/v1/rate/og and /api/v1/rate/markdown (DOS/Rate#5858)', () => {
  it('verifies buildRateOpenApiSpec and live /openapi + /openapi.json routes match all Wave 184 hardened contracts', async () => {
    const baseSpec = buildRateOpenApiSpec(
      'https://rate.vn'
    ) as unknown as OpenApiSpecShape;
    assertOgOperationContract(
      baseSpec.paths?.['/api/v1/rate/og']?.get,
      'buildRateOpenApiSpec'
    );
    assertMarkdownOperationContract(
      baseSpec.paths?.['/api/v1/rate/markdown']?.get,
      'buildRateOpenApiSpec'
    );

    const [res1, res2] = await Promise.all([
      openapiRoute.GET(new NextRequest('https://rate.vn/api/v1/rate/openapi')),
      openapiJsonRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
      ),
    ]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    const [liveSpec1, liveSpec2] = (await Promise.all([
      res1.json(),
      res2.json(),
    ])) as [OpenApiSpecShape, OpenApiSpecShape];
    assert.deepEqual(
      liveSpec1,
      liveSpec2,
      '/api/v1/rate/openapi and /api/v1/rate/openapi.json must remain deep-equal'
    );

    assertOgOperationContract(
      liveSpec1.paths?.['/api/v1/rate/og']?.get,
      '/api/v1/rate/openapi'
    );
    assertMarkdownOperationContract(
      liveSpec1.paths?.['/api/v1/rate/markdown']?.get,
      '/api/v1/rate/openapi'
    );
  });

  it('verifies live GET /api/v1/rate/og runtime parity across 400 fail-fast, 404, 429, 500, and 503 (all 5 card types)', async () => {
    await withQuietConsole(async () => {
      const limiter = new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 1,
        maxBuckets: 64,
      });

      const resolvers: ogRoute.OgTruthCardResolvers = {
        resolveProduct: async () => null,
        resolveVersus: async () => null,
        resolveDeals: async () => ({
          card: {
            type: 'deals',
            genuineDealCount: 0,
            fakeSaleTrapCount: 0,
            totalOffersAnalyzed: 0,
            totalClustersAnalyzed: 0,
            topDeals: [],
          },
          degraded: false,
        }),
        resolveCombo: async () => null,
        resolveBusiness: async () => ({ status: 'not_found' }),
        rateLimiter: limiter,
      };

      const ip = nextTestIp(185);
      // 1. Fail-fast malformed URL returns 400 INVALID_QUERY without consuming the 1-request limiter
      const failFastRes = await ogRoute.handleOgTruthCardRequest(
        {
          url: '//evil.example/api/v1/rate/og?type=deals',
          headers: new Headers({ 'x-forwarded-for': ip }),
        } as unknown as Request,
        resolvers
      );
      assert.equal(failFastRes.status, 400);
      assert.equal(failFastRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        failFastRes.headers.get('x-content-type-options'),
        'nosniff'
      );
      assert.equal(
        failFastRes.headers.get('x-robots-tag'),
        'noindex, nofollow'
      );
      assert.equal(failFastRes.headers.get('ratelimit-policy'), '60;w=60');
      assert.equal(failFastRes.headers.get('ratelimit-limit'), '60');
      assert.equal(failFastRes.headers.get('ratelimit-remaining'), '60');
      const failFastBody = (await failFastRes.json()) as Record<
        string,
        unknown
      >;
      assert.equal(failFastBody.ok, false);
      assert.equal(failFastBody.code, 'INVALID_QUERY');

      // 2. Post-limiter invalid query consumes the 1-request bucket and still returns 400 INVALID_QUERY
      const badQueryRes = await ogRoute.handleOgTruthCardRequest(
        new Request(`${OG_BASE_URL}?type=unknown`, {
          headers: { 'x-forwarded-for': ip },
        }),
        resolvers
      );
      assert.equal(badQueryRes.status, 400);
      assert.equal(badQueryRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        badQueryRes.headers.get('x-content-type-options'),
        'nosniff'
      );
      assert.equal(
        badQueryRes.headers.get('x-robots-tag'),
        'noindex, nofollow'
      );
      assert.equal(badQueryRes.headers.get('ratelimit-policy'), '1;w=60');
      const badQueryBody = (await badQueryRes.json()) as Record<
        string,
        unknown
      >;
      assert.equal(badQueryBody.ok, false);
      assert.equal(badQueryBody.code, 'INVALID_QUERY');

      // 3. Second request from same IP triggers 429 RATE_LIMIT_EXCEEDED with RateLimit-Policy emitted and exposed
      const limitedRes = await ogRoute.handleOgTruthCardRequest(
        new Request(`${OG_BASE_URL}?type=deals`, {
          headers: { 'x-forwarded-for': ip },
        }),
        resolvers
      );
      assert.equal(limitedRes.status, 429);
      assert.equal(limitedRes.headers.get('cache-control'), 'no-store');
      assert.equal(limitedRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(limitedRes.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(limitedRes.headers.get('ratelimit-policy'), '1;w=60');
      const exposedLimited = (
        limitedRes.headers.get('access-control-expose-headers') ?? ''
      )
        .split(',')
        .map((token) => token.trim());
      assert.ok(exposedLimited.includes('RateLimit-Policy'));
      assert.ok(exposedLimited.includes('Retry-After'));
      assert.ok(exposedLimited.includes('RateLimit-Limit'));
      assert.ok(exposedLimited.includes('RateLimit-Remaining'));
      assert.ok(exposedLimited.includes('RateLimit-Reset'));
      assert.ok(exposedLimited.includes('X-Rate-Data-Freshness'));
      assert.equal(limitedRes.headers.get('x-rate-data-freshness'), 'unknown');
      assert.ok(limitedRes.headers.get('retry-after'));
      assert.equal(limitedRes.headers.get('ratelimit-limit'), '1');
      assert.equal(limitedRes.headers.get('ratelimit-remaining'), '0');
      assert.ok(limitedRes.headers.get('ratelimit-reset'));
      const limitedBody = (await limitedRes.json()) as Record<string, unknown>;
      assert.equal(limitedBody.ok, false);
      assert.equal(limitedBody.code, 'RATE_LIMIT_EXCEEDED');

      // 4. Clean 404 on fresh IP with standard 60/min limiter
      const standardLimiter = new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 60,
        maxBuckets: 64,
      });
      const notFoundRes = await ogRoute.handleOgTruthCardRequest(
        new Request(`${OG_BASE_URL}?type=product&slug=missing-phone`, {
          headers: { 'x-forwarded-for': nextTestIp(185) },
        }),
        { ...resolvers, rateLimiter: standardLimiter }
      );
      assert.equal(notFoundRes.status, 404);
      assert.equal(
        notFoundRes.headers.get('cache-control'),
        'public, max-age=0, s-maxage=60'
      );
      assert.equal(
        notFoundRes.headers.get('x-content-type-options'),
        'nosniff'
      );
      assert.equal(
        notFoundRes.headers.get('x-robots-tag'),
        'noindex, nofollow'
      );
      assert.equal(notFoundRes.headers.get('ratelimit-policy'), '60;w=60');

      // 5. Guarded 503 SERVICE_UNAVAILABLE across all 5 card types
      const outageResolvers: ogRoute.OgTruthCardResolvers = {
        resolveProduct: async () => {
          throw new RateDataUnavailableError('og product', {
            message: 'product outage',
          });
        },
        resolveVersus: async () => {
          throw new RateDataUnavailableError('og versus', {
            message: 'versus outage',
          });
        },
        resolveDeals: async () => {
          throw new RateDataUnavailableError('og deals', {
            message: 'deals outage',
          });
        },
        resolveCombo: async () => {
          throw new RateDataUnavailableError('og combo', {
            message: 'combo outage',
          });
        },
        resolveBusiness: async () => ({ status: 'degraded' }),
        rateLimiter: standardLimiter,
      };
      const outageUrls = [
        `${OG_BASE_URL}?type=product&slug=iphone-16`,
        `${OG_BASE_URL}?type=versus&versus=iphone-16-vs-galaxy-s25`,
        `${OG_BASE_URL}?type=deals`,
        `${OG_BASE_URL}?type=combo&items=iphone-16,airpods-pro-2`,
        `${OG_BASE_URL}?type=business&slug=cellphones-com-vn`,
      ];
      for (const url of outageUrls) {
        const res503 = await ogRoute.handleOgTruthCardRequest(
          new Request(url, {
            headers: { 'x-forwarded-for': nextTestIp(185) },
          }),
          outageResolvers
        );
        assert.equal(res503.status, 503, `Expected 503 for ${url}`);
        assert.equal(res503.headers.get('cache-control'), 'no-store');
        assert.equal(res503.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res503.headers.get('x-robots-tag'), 'noindex, nofollow');
        assert.equal(res503.headers.get('ratelimit-policy'), '60;w=60');
        const body503 = (await res503.json()) as Record<string, unknown>;
        assert.equal(body503.ok, false);
        assert.equal(body503.code, 'SERVICE_UNAVAILABLE');
      }

      // 6. Unexpected 500 error headers
      const err500Res = await ogRoute.handleOgTruthCardRequest(
        new Request(`${OG_BASE_URL}?type=deals`, {
          headers: { 'x-forwarded-for': nextTestIp(185) },
        }),
        {
          ...resolvers,
          resolveDeals: async () => {
            throw new Error('boom');
          },
          rateLimiter: standardLimiter,
        }
      );
      assert.equal(err500Res.status, 500);
      assert.equal(err500Res.headers.get('cache-control'), 'no-store');
      assert.equal(err500Res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(err500Res.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(err500Res.headers.get('ratelimit-policy'), '60;w=60');
    });
  });

  it('verifies live GET /api/v1/rate/markdown runtime parity across 200, 400, 404, 429, 500, and 503', async () => {
    await withQuietConsole(async () => {
      // 1. 200 static route headers
      const okRes = await markdownRoute.GET(
        new Request(`${MARKDOWN_BASE_URL}?path=/compare&locale=en`, {
          headers: { 'x-forwarded-for': nextTestIp(186) },
        })
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(okRes.headers.get('vary'), 'Accept, Accept-Language');
      assert.equal(okRes.headers.get('x-robots-tag'), 'noindex');
      assert.equal(
        okRes.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes'
      );
      assert.ok(Number(okRes.headers.get('x-markdown-tokens')) > 0);
      const spec = buildRateOpenApiSpec() as unknown as OpenApiSpecShape;
      assert.equal(
        spec.paths?.['/api/v1/rate/markdown']?.get?.responses?.['200']
          ?.headers?.['Access-Control-Expose-Headers']?.schema?.example,
        okRes.headers.get('access-control-expose-headers')
      );

      // 2. Fail-fast 400 INVALID_QUERY on malformed URL
      const badUrlRes = await markdownRoute.GET({
        url: '//evil.example/api/v1/rate/markdown?path=/compare',
        headers: new Headers({ 'x-forwarded-for': nextTestIp(186) }),
      } as unknown as Request);
      assert.equal(badUrlRes.status, 400);
      assert.equal(badUrlRes.headers.get('cache-control'), 'no-store');
      assert.equal(badUrlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(badUrlRes.headers.get('x-robots-tag'), 'noindex');
      const badUrlBody = (await badUrlRes.json()) as Record<string, unknown>;
      assert.equal(badUrlBody.ok, false);
      assert.equal(badUrlBody.code, 'INVALID_QUERY');

      // 3. 404 Markdown response headers (missing merchant entity)
      setRateClientForTests(makeEmptyRateClient());
      const notFoundRes = await markdownRoute.GET(
        new Request(
          `${MARKDOWN_BASE_URL}?path=/merchants/missing-merchant-wave185&locale=en`,
          {
            headers: { 'x-forwarded-for': nextTestIp(186) },
          }
        )
      );
      resetRateClientForTests();
      assert.equal(notFoundRes.status, 404);
      assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        notFoundRes.headers.get('x-content-type-options'),
        'nosniff'
      );
      assert.equal(notFoundRes.headers.get('x-robots-tag'), 'noindex');
      assert.equal(notFoundRes.headers.get('vary'), 'Accept, Accept-Language');

      // 4. 429 RATE_LIMIT_EXCEEDED on direct 120/min limiter
      const directLimitIp = nextTestIp(187);
      let direct429: Response | null = null;
      for (let i = 0; i < 121; i += 1) {
        const res = await markdownRoute.GET(
          new Request(`${MARKDOWN_BASE_URL}?path=/compare&locale=en`, {
            headers: { 'x-forwarded-for': directLimitIp },
          })
        );
        if (res.status === 429) {
          direct429 = res;
          break;
        }
      }
      assert.ok(direct429, 'Expected 429 after 120 direct markdown requests');
      assert.equal(direct429.headers.get('cache-control'), 'no-store');
      assert.equal(direct429.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(direct429.headers.get('x-robots-tag'), 'noindex');
      assert.equal(direct429.headers.get('ratelimit-policy'), '120;w=60');
      assert.equal(direct429.headers.get('ratelimit-limit'), '120');
      assert.equal(direct429.headers.get('ratelimit-remaining'), '0');
      assert.equal(direct429.headers.get('x-rate-data-freshness'), 'unknown');
      assert.equal(
        direct429.headers.get('access-control-expose-headers'),
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
      );
      assert.ok(direct429.headers.get('retry-after'));
      const direct429Body = (await direct429.json()) as Record<string, unknown>;
      assert.equal(direct429Body.ok, false);
      assert.equal(direct429Body.code, 'RATE_LIMIT_EXCEEDED');

      // 5. 429 RATE_LIMIT_EXCEEDED on /combo-cart?items=... 60/min limiter
      const comboLimitIp = nextTestIp(188);
      let combo429: Response | null = null;
      for (let i = 0; i < 61; i += 1) {
        const res = await markdownRoute.GET(
          new Request(
            `${MARKDOWN_BASE_URL}?path=/combo-cart&items=only-one&locale=en`,
            {
              headers: { 'x-forwarded-for': comboLimitIp },
            }
          )
        );
        if (res.status === 429) {
          combo429 = res;
          break;
        }
      }
      assert.ok(
        combo429,
        'Expected 429 after 60 /combo-cart?items=... markdown requests'
      );
      assert.equal(combo429.headers.get('cache-control'), 'no-store');
      assert.equal(combo429.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(combo429.headers.get('x-robots-tag'), 'noindex');
      assert.equal(combo429.headers.get('ratelimit-policy'), '60;w=60');
      assert.equal(combo429.headers.get('ratelimit-limit'), '60');
      assert.equal(combo429.headers.get('ratelimit-remaining'), '0');
      assert.equal(combo429.headers.get('x-rate-data-freshness'), 'unknown');
      assert.equal(
        combo429.headers.get('access-control-expose-headers'),
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
      );
      assert.ok(combo429.headers.get('retry-after'));
      const combo429Body = (await combo429.json()) as Record<string, unknown>;
      assert.equal(combo429Body.ok, false);
      assert.equal(combo429Body.code, 'RATE_LIMIT_EXCEEDED');

      // 6. Guarded 503 SERVICE_UNAVAILABLE on upstream outage
      setRateClientForTests(makeUnavailableRateClient());
      const res503 = await markdownRoute.GET(
        new Request(`${MARKDOWN_BASE_URL}?path=/merchants&locale=en`, {
          headers: { 'x-forwarded-for': nextTestIp(186) },
        })
      );
      assert.equal(res503.status, 503);
      assert.equal(res503.headers.get('cache-control'), 'no-store');
      assert.equal(res503.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res503.headers.get('x-robots-tag'), 'noindex');
      const body503 = (await res503.json()) as Record<string, unknown>;
      assert.equal(body503.ok, false);
      assert.equal(body503.code, 'SERVICE_UNAVAILABLE');

      // 7. Unexpected 500 error headers
      const throwingRequest = new Proxy(
        {},
        {
          get() {
            throw new Error('revoked request proxy');
          },
          getOwnPropertyDescriptor() {
            throw new Error('revoked request proxy');
          },
        }
      );
      const res500 = await markdownRoute.GET(
        throwingRequest as unknown as Request
      );
      assert.equal(res500.status, 500);
      assert.equal(res500.headers.get('cache-control'), 'no-store');
      assert.equal(res500.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res500.headers.get('x-robots-tag'), 'noindex');
    });
  });
});
