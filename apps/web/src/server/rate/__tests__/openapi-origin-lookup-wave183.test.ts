/**
 * Regression suite for DOS/Rate#5832 (Wave 183):
 * Synchronizes OpenAPI 3.1 error response contracts, query parameter bounds,
 * and rate-limit semantics for GET /api/v1/rate/origin-lookup with the Wave 182
 * hardened route handler (PR #5827) and MAX_GTIN_RAW_LEN = 64 in
 * product-origin-profile.ts:
 * - Updates code query parameter maxLength from 32 to 64.
 * - Documents optional fresh=1 query parameter (edge cache bypass with
 *   Cache-Control: no-store and 10 req/min burst rate limit).
 * - Documents HTTP 400 covering fail-fast code: "INVALID_QUERY" URL bounds
 *   (> 8,192 chars, > 64 query params, protocol-relative or backslash-prefixed,
 *   non-http:/https: scheme, ASCII control chars, raw UTF-16 lone surrogates),
 *   explicit INVALID_GTIN and IMEI_NOT_ALLOWED error codes, Cache-Control:
 *   no-store, and X-Content-Type-Options: nosniff.
 * - Documents HTTP 503 (code: "SERVICE_UNAVAILABLE", Cache-Control: no-store,
 *   X-Content-Type-Options: nosniff) and updates the operation description to
 *   include /origin-evidence/{uid} in the shared 30 req/min limiter plus the
 *   10 req/min ?fresh=1 burst cap.
 *
 * Also verifies live /api/v1/rate/openapi and /api/v1/rate/openapi.json stay
 * deep-equal with zero em/en-dashes, zero lone surrogates, and zero /10 copy.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { normalizeGtinQuery } from '@/lib/product-origin-profile';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import * as originLookupRoute from '@/app/api/v1/rate/origin-lookup/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const BASE_URL = 'https://rate.vn/api/v1/rate/origin-lookup';
const VALID_GTIN = '8934563138165';
const EXPECTED_ORIGIN_LOOKUP_GET_STATUSES = [
  '200',
  '400',
  '429',
  '500',
  '503',
] as const;

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.183.${(ipSeq % 200) + 10}`;
}

interface OpenApiParameterShape {
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: {
    type?: string;
    format?: string;
    enum?: string[];
    default?: string | number | boolean;
    minimum?: number;
    maximum?: number;
    maxLength?: number;
  };
}

interface OpenApiErrorResponseShape {
  description?: string;
  headers?: Record<
    string,
    {
      description?: string;
      schema?: { type?: string; example?: string | number };
    }
  >;
  content?: {
    'application/json'?: {
      schema?: { $ref?: string };
    };
  };
}

interface OpenApiPathItemShape {
  get?: {
    operationId?: string;
    summary?: string;
    description?: string;
    parameters?: OpenApiParameterShape[];
    responses?: Record<string, OpenApiErrorResponseShape>;
  };
}

function assertPublicNoStoreApiError(
  response: OpenApiErrorResponseShape | undefined,
  label: string
): OpenApiErrorResponseShape {
  assert.ok(response, `${label} must be documented`);
  assert.equal(
    typeof response.description,
    'string',
    `${label} must have a string description`
  );
  assert.ok(
    (response.description ?? '').trim().length > 0,
    `${label} description must be non-empty`
  );
  assert.equal(
    EM_EN_DASH_RE.test(response.description ?? ''),
    false,
    `${label} description must not contain em/en-dashes`
  );
  assert.equal(
    response.headers?.['Cache-Control']?.schema?.example,
    'no-store',
    `${label} must document Cache-Control: no-store`
  );
  assert.equal(
    response.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError',
    `${label} must reference #/components/schemas/ApiError`
  );
  return response;
}

function makeMatchedLookupResult(): Record<string, unknown> {
  return {
    matched: true,
    schemaReady: true,
    gtin: VALID_GTIN,
    gtinKind: 'ean13',
    match: {
      masterProductId: '22222222-2222-4222-8222-222222225832',
      slug: 'apple-iphone-16-pro-wave183',
      name: 'Apple iPhone 16 Pro 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      href: '/smartphones/apple-iphone-16-pro-wave183',
      thumbnailUrl: 'https://cdn.rate.vn/products/iphone-16-pro.webp',
      userRating5: 4.8,
      expertRating5: 4.5,
      totalReviews: 12,
      minPriceVnd: 27_990_000,
      merchantCount: 4,
      matchedIdentifier: {
        id: '10000000-0000-4000-8000-000000005832',
        masterProductId: '22222222-2222-4222-8222-222222225832',
        itemId: null,
        identifierType: 'ean13',
        identifierValue: VALID_GTIN,
        normalizedValue: VALID_GTIN,
        marketCode: 'VN/A',
        gs1PrefixCountry: 'VN',
        countryOfOrigin: 'CN',
        authorizedDistributor: 'Apple Vietnam LLC',
        provenance: 'brand_official',
        sourceUrl: 'https://www.apple.com/vn/',
        verifiedAt: '2026-12-20T00:00:00Z',
      },
      certifications: [],
      attestation: null,
      originProfile: null,
      displayOrigin: null,
    },
  };
}

async function withStubbedOriginLookupRoute(
  originProfileOverrides: Record<string, unknown>,
  fn: (route: typeof originLookupRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('@/app/api/v1/rate/origin-lookup/route');
  const realOriginProfile = require('@/lib/product-origin-profile') as Record<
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
    if (req === '@/lib/product-origin-profile') {
      return { ...realOriginProfile, ...originProfileOverrides };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof originLookupRoute;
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

describe('Wave 183 OpenAPI rate/origin-lookup 400, 503, and param bounds parity (DOS/Rate#5832)', () => {
  it('documents code maxLength 64, fresh=1, operation rate-limit semantics, and 200/400/429/500/503 responses', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const originLookupGet = paths['/api/v1/rate/origin-lookup']?.get;
    assert.ok(
      originLookupGet,
      'GET /api/v1/rate/origin-lookup must exist in OpenAPI spec'
    );

    const opDesc = originLookupGet.description ?? '';
    assert.equal(
      EM_EN_DASH_RE.test(opDesc),
      false,
      'operation description must not contain em/en-dashes'
    );
    assert.match(
      opDesc,
      /64/,
      'operation description must mention the 64 raw character bound'
    );
    assert.match(
      opDesc,
      /IMEI_NOT_ALLOWED/,
      'operation description must mention IMEI_NOT_ALLOWED'
    );
    assert.match(
      opDesc,
      /30 requests per minute/i,
      'operation description must document the 30 req/min limiter'
    );
    assert.match(
      opDesc,
      /\/lookup/,
      'operation description must mention /lookup in shared limiter'
    );
    assert.match(
      opDesc,
      /\/inspect/,
      'operation description must mention /inspect in shared limiter'
    );
    assert.match(
      opDesc,
      /\/origin-evidence\/\{uid\}/,
      'operation description must mention /origin-evidence/{uid} in shared limiter'
    );
    assert.match(
      opDesc,
      /10 requests per minute/i,
      'operation description must document the 10 req/min ?fresh=1 burst cap'
    );
    assert.match(
      opDesc,
      /\?fresh=1/,
      'operation description must reference ?fresh=1'
    );

    const params = originLookupGet.parameters ?? [];
    const codeParam = params.find((p) => p.name === 'code');
    assert.ok(codeParam, 'code query parameter must be documented');
    assert.equal(codeParam.in, 'query');
    assert.equal(codeParam.required, true);
    assert.equal(codeParam.schema?.type, 'string');
    assert.equal(
      codeParam.schema?.maxLength,
      64,
      'code query parameter must document maxLength: 64 to match MAX_GTIN_RAW_LEN'
    );
    assert.equal(
      EM_EN_DASH_RE.test(codeParam.description ?? ''),
      false,
      'code parameter description must not contain em/en-dashes'
    );

    const freshParam = params.find((p) => p.name === 'fresh');
    assert.ok(freshParam, 'fresh query parameter must be documented');
    assert.equal(freshParam.in, 'query');
    assert.equal(freshParam.required, false);
    assert.equal(freshParam.schema?.type, 'string');
    assert.deepEqual(
      freshParam.schema?.enum,
      ['1'],
      'fresh query parameter must declare enum: ["1"]'
    );
    const freshDesc = freshParam.description ?? '';
    assert.equal(
      EM_EN_DASH_RE.test(freshDesc),
      false,
      'fresh parameter description must not contain em/en-dashes'
    );
    assert.match(
      freshDesc,
      /bypass edge caching/i,
      'fresh parameter must describe edge cache bypass'
    );
    assert.match(
      freshDesc,
      /Cache-Control:\s*no-store/i,
      'fresh parameter must mention Cache-Control: no-store'
    );
    assert.match(
      freshDesc,
      /10 requests per minute/i,
      'fresh parameter must document the 10 req/min burst rate limit'
    );

    const statuses = Object.keys(originLookupGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_ORIGIN_LOOKUP_GET_STATUSES].sort(),
      'GET /api/v1/rate/origin-lookup response status keys must match live handler'
    );

    const resp200 = originLookupGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=300, stale-while-revalidate=900'
    );
    assert.match(
      resp200?.headers?.['Cache-Control']?.description ?? '',
      /\?fresh=1/,
      '200 Cache-Control header description must mention ?fresh=1'
    );

    const resp400 = assertPublicNoStoreApiError(
      originLookupGet.responses?.['400'],
      'GET /api/v1/rate/origin-lookup 400'
    );
    const desc400 = resp400.description ?? '';
    assert.match(
      desc400,
      /64 raw characters/i,
      '400 must mention 64 raw chars'
    );
    assert.match(
      desc400,
      /"INVALID_GTIN"/,
      '400 must document code: "INVALID_GTIN"'
    );
    assert.match(
      desc400,
      /"IMEI_NOT_ALLOWED"/,
      '400 must document code: "IMEI_NOT_ALLOWED"'
    );
    assert.match(
      desc400,
      /"INVALID_QUERY"/,
      '400 must document code: "INVALID_QUERY"'
    );
    assert.match(
      desc400,
      /8,192/,
      '400 must document the 8,192 character URL limit'
    );
    assert.match(
      desc400,
      /64 query parameters/i,
      '400 must document the 64 query parameter limit'
    );
    assert.match(
      desc400,
      /protocol-relative/i,
      '400 must cover protocol-relative URLs'
    );
    assert.match(
      desc400,
      /backslash/i,
      '400 must cover backslash-prefixed URLs'
    );
    assert.match(
      desc400,
      /http:.*https:/i,
      '400 must cover non-http:/https: schemes'
    );
    assert.match(
      desc400,
      /control characters/i,
      '400 must cover ASCII control characters'
    );
    assert.match(
      desc400,
      /lone surrogates/i,
      '400 must cover raw UTF-16 lone surrogates'
    );
    assert.match(
      desc400,
      /Cache-Control:\s*no-store/i,
      '400 must mention Cache-Control: no-store'
    );
    assert.match(
      desc400,
      /X-Content-Type-Options:\s*nosniff/i,
      '400 must mention X-Content-Type-Options: nosniff'
    );

    const resp429 = assertPublicNoStoreApiError(
      originLookupGet.responses?.['429'],
      'GET /api/v1/rate/origin-lookup 429'
    );
    const desc429 = resp429.description ?? '';
    assert.match(
      desc429,
      /"RATE_LIMIT_EXCEEDED"/,
      '429 must document code: "RATE_LIMIT_EXCEEDED"'
    );
    assert.match(
      desc429,
      /\/origin-evidence\/\{uid\}/,
      '429 must mention /origin-evidence/{uid}'
    );
    assert.match(
      desc429,
      /10 live origin lookups per minute.*\?fresh=1/i,
      '429 must document the 10 req/min ?fresh=1 burst limit'
    );
    assert.equal(resp429.headers?.['Retry-After']?.schema?.example, 60);
    assert.equal(resp429.headers?.['RateLimit-Limit']?.schema?.example, 30);
    assert.equal(resp429.headers?.['RateLimit-Remaining']?.schema?.example, 0);
    assert.equal(resp429.headers?.['RateLimit-Reset']?.schema?.example, 60);
    assert.equal(
      resp429.headers?.['RateLimit-Policy']?.schema?.example,
      '30;w=60'
    );

    const resp500 = assertPublicNoStoreApiError(
      originLookupGet.responses?.['500'],
      'GET /api/v1/rate/origin-lookup 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      '500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      originLookupGet.responses?.['503'],
      'GET /api/v1/rate/origin-lookup 503'
    );
    const desc503 = resp503.description ?? '';
    assert.match(
      desc503,
      /temporarily unavailable/i,
      '503 must describe temporary unavailability'
    );
    assert.match(
      desc503,
      /"SERVICE_UNAVAILABLE"/,
      '503 must document code: "SERVICE_UNAVAILABLE"'
    );
    assert.match(
      desc503,
      /Cache-Control:\s*no-store/i,
      '503 must mention Cache-Control: no-store'
    );
    assert.match(
      desc503,
      /X-Content-Type-Options:\s*nosniff/i,
      '503 must mention X-Content-Type-Options: nosniff'
    );
  });

  it('matches product-origin-profile bounds and live rate/origin-lookup GET route contracts on disk and at runtime', async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const routePath = join(
      testDir,
      '..',
      '..',
      '..',
      'app',
      'api',
      'v1',
      'rate',
      'origin-lookup',
      'route.ts'
    );
    const profilePath = join(
      testDir,
      '..',
      '..',
      '..',
      'lib',
      'product-origin-profile.ts'
    );
    const routeSrc = readFileSync(routePath, 'utf8');
    const profileSrc = readFileSync(profilePath, 'utf8');

    assert.ok(
      profileSrc.includes('MAX_GTIN_RAW_LEN = 64'),
      'product-origin-profile.ts must enforce MAX_GTIN_RAW_LEN = 64'
    );
    assert.ok(
      routeSrc.includes('MAX_REQUEST_URL_LENGTH = 8_192') &&
        routeSrc.includes('MAX_QUERY_PARAMS = 64'),
      'origin-lookup/route.ts must enforce 8,192 char URL and 64 query param bounds'
    );
    assert.ok(
      routeSrc.includes('FRESH_ORIGIN_LOOKUP_MAX_REQUESTS = 10') &&
        routeSrc.includes('INSPECT_ORIGIN_LOOKUP_MAX_REQUESTS = 30'),
      'origin-lookup/route.ts must enforce 10 req/min fresh burst and 30 req/min inspect caps'
    );
    assert.ok(
      routeSrc.includes("'INVALID_QUERY'") &&
        routeSrc.includes("'INVALID_GTIN'") &&
        routeSrc.includes("'IMEI_NOT_ALLOWED'") &&
        routeSrc.includes('status: 400'),
      'origin-lookup/route.ts must emit HTTP 400 with INVALID_QUERY, INVALID_GTIN, and IMEI_NOT_ALLOWED'
    );
    assert.ok(
      routeSrc.includes("'Product origin lookup is temporarily unavailable'") &&
        routeSrc.includes("'SERVICE_UNAVAILABLE'") &&
        routeSrc.includes('status: 503'),
      'origin-lookup/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      routeSrc.includes("'Cache-Control': 'no-store'") &&
        routeSrc.includes("'X-Content-Type-Options': 'nosniff'"),
      'origin-lookup/route.ts must emit no-store and nosniff on error responses'
    );

    // 1. Exact MAX_GTIN_RAW_LEN = 64 boundary parity with normalizeGtinQuery
    const maxLenValidCode = `8${'-'.repeat(51)}934563138165`;
    assert.equal(maxLenValidCode.length, 64);
    const maxLenResult = normalizeGtinQuery(maxLenValidCode);
    assert.equal(maxLenResult.ok, true);
    if (maxLenResult.ok) {
      assert.equal(maxLenResult.normalized, VALID_GTIN);
      assert.equal(maxLenResult.kind, 'ean13');
    }

    const overLenCode = `8${'-'.repeat(52)}934563138165`;
    assert.equal(overLenCode.length, 65);
    assert.deepEqual(normalizeGtinQuery(overLenCode), {
      ok: false,
      reason: 'too_long',
    });

    assert.deepEqual(normalizeGtinQuery('356938035643809'), {
      ok: false,
      reason: 'imei_rejected',
    });
    assert.deepEqual(normalizeGtinQuery('8934563138166'), {
      ok: false,
      reason: 'invalid_checksum',
    });

    // 2. Oversized (> 8,192 chars), > 64 query params, protocol-relative,
    // backslash-prefixed, non-http(s), control-char, lone-surrogate, and
    // malformed URLs return fail-fast 400 INVALID_QUERY
    const invalidUrlCases: Array<{ label: string; url: string }> = [
      {
        label: 'oversized URL (> 8,192 chars)',
        url: `${BASE_URL}?code=${'8'.repeat(8_200)}`,
      },
      {
        label: 'too many query parameters (> 64)',
        url: `${BASE_URL}?${Array.from({ length: 65 }, (_, i) => `k${i}=1`).join('&')}`,
      },
      {
        label: 'protocol-relative URL',
        url: `//evil.example/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
      },
      {
        label: 'slash-backslash URL',
        url: `/\\evil.example/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
      },
      {
        label: 'leading backslash URL',
        url: `\\evil.example/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
      },
      {
        label: 'non-http:/https: scheme',
        url: `ftp://rate.vn/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
      },
      {
        label: 'ASCII control character',
        url: `${BASE_URL}?code=${VALID_GTIN}\u0007`,
      },
      {
        label: 'raw UTF-16 lone surrogate',
        url: `${BASE_URL}?code=${VALID_GTIN}\uD800`,
      },
      {
        label: 'malformed URL',
        url: `http://[invalid-host/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
      },
    ];

    for (const testCase of invalidUrlCases) {
      const req = {
        url: testCase.url,
        headers: new Headers({ 'x-forwarded-for': nextIp() }),
      } as unknown as NextRequest;
      const res = await originLookupRoute.GET(req);
      assert.equal(res.status, 400, `${testCase.label}: expected 400`);
      assert.equal(
        res.headers.get('cache-control'),
        'no-store',
        `${testCase.label}: expected Cache-Control: no-store`
      );
      assert.equal(
        res.headers.get('x-content-type-options'),
        'nosniff',
        `${testCase.label}: expected X-Content-Type-Options: nosniff`
      );
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false, `${testCase.label}: expected ok: false`);
      assert.equal(
        body.error,
        'Invalid request query',
        `${testCase.label}: expected Invalid request query`
      );
      assert.equal(
        body.code,
        'INVALID_QUERY',
        `${testCase.label}: expected code INVALID_QUERY`
      );
    }

    // 3. Invalid GTIN (missing, > 64 raw chars, bad checksum) -> 400 INVALID_GTIN
    // and 15/16-digit IMEI -> 400 IMEI_NOT_ALLOWED
    const invalidCodeCases: Array<{
      label: string;
      url: string;
      expectedCode: 'INVALID_GTIN' | 'IMEI_NOT_ALLOWED';
      expectedReason: string;
    }> = [
      {
        label: 'missing code',
        url: BASE_URL,
        expectedCode: 'INVALID_GTIN',
        expectedReason: 'empty',
      },
      {
        label: 'code exceeding 64 raw chars',
        url: `${BASE_URL}?code=${encodeURIComponent(overLenCode)}`,
        expectedCode: 'INVALID_GTIN',
        expectedReason: 'too_long',
      },
      {
        label: 'invalid GTIN check digit',
        url: `${BASE_URL}?code=8934563138166`,
        expectedCode: 'INVALID_GTIN',
        expectedReason: 'invalid_checksum',
      },
      {
        label: '15-digit IMEI',
        url: `${BASE_URL}?code=356938035643809`,
        expectedCode: 'IMEI_NOT_ALLOWED',
        expectedReason: 'imei_rejected',
      },
      {
        label: '16-digit IMEISV',
        url: `${BASE_URL}?code=3569380356438091`,
        expectedCode: 'IMEI_NOT_ALLOWED',
        expectedReason: 'imei_rejected',
      },
      {
        label: 'IMEI-prefixed string',
        url: `${BASE_URL}?code=${encodeURIComponent('IMEI:123456')}`,
        expectedCode: 'IMEI_NOT_ALLOWED',
        expectedReason: 'imei_rejected',
      },
      {
        label: 'alphanumeric device serial',
        url: `${BASE_URL}?code=F2LZN123ABCD`,
        expectedCode: 'INVALID_GTIN',
        expectedReason: 'non_gtin_format',
      },
    ];

    for (const testCase of invalidCodeCases) {
      const res = await originLookupRoute.GET(
        new NextRequest(testCase.url, {
          headers: { 'x-forwarded-for': nextIp() },
        })
      );
      assert.equal(res.status, 400, `${testCase.label}: expected 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as {
        ok?: unknown;
        code?: unknown;
        reason?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, testCase.expectedCode);
      assert.equal(body.reason, testCase.expectedReason);
    }

    // 4. ?fresh=1 bypasses edge cache with no-store and enforces 10 req/min burst cap
    // while 64-char code is accepted on the live route
    await withStubbedOriginLookupRoute(
      {
        lookupMasterProductByGtin: async () => makeMatchedLookupResult(),
      },
      async (route) => {
        const freshIp = nextIp();
        const maxLenRes = await route.GET(
          new NextRequest(
            `${BASE_URL}?code=${encodeURIComponent(maxLenValidCode)}`,
            {
              headers: { 'x-forwarded-for': nextIp() },
            }
          )
        );
        assert.equal(maxLenRes.status, 200);
        assert.equal(
          maxLenRes.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=900'
        );
        assert.equal(
          maxLenRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        const nonFreshRes = await route.GET(
          new NextRequest(`${BASE_URL}?code=${VALID_GTIN}&fresh=0`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.equal(nonFreshRes.status, 200);
        assert.equal(
          nonFreshRes.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=900'
        );
        assert.equal(
          nonFreshRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        for (let i = 0; i < 10; i += 1) {
          const freshRes = await route.GET(
            new NextRequest(`${BASE_URL}?code=${VALID_GTIN}&fresh=1`, {
              headers: { 'x-forwarded-for': freshIp },
            })
          );
          assert.equal(
            freshRes.status,
            200,
            `fresh request #${i + 1} should succeed`
          );
          assert.equal(freshRes.headers.get('cache-control'), 'no-store');
          assert.equal(
            freshRes.headers.get('x-content-type-options'),
            'nosniff'
          );
        }

        const freshBurstRes = await route.GET(
          new NextRequest(`${BASE_URL}?code=${VALID_GTIN}&fresh=1`, {
            headers: { 'x-forwarded-for': freshIp },
          })
        );
        assert.equal(freshBurstRes.status, 429);
        assert.equal(freshBurstRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          freshBurstRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        assert.equal(freshBurstRes.headers.get('ratelimit-limit'), '10');
        assert.equal(freshBurstRes.headers.get('ratelimit-remaining'), '0');
        const freshBurstBody = (await freshBurstRes.json()) as {
          ok?: unknown;
          code?: unknown;
        };
        assert.equal(freshBurstBody.ok, false);
        assert.equal(freshBurstBody.code, 'RATE_LIMIT_EXCEEDED');

        // Normal cached lookup from the same IP still succeeds within 30 req/min cap
        const normalAfterFreshRes = await route.GET(
          new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
            headers: { 'x-forwarded-for': freshIp },
          })
        );
        assert.equal(normalAfterFreshRes.status, 200);
      }
    );

    // 5. Upstream catalog outage returns 503 SERVICE_UNAVAILABLE
    await withStubbedOriginLookupRoute(
      {
        lookupMasterProductByGtin: async () => {
          throw new RateDataUnavailableError('origin lookup', {
            message: 'upstream catalog read unavailable',
          });
        },
      },
      async (route) => {
        const outageRes = await route.GET(
          new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.equal(outageRes.status, 503);
        assert.equal(outageRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          outageRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        const outageBody = (await outageRes.json()) as {
          ok?: unknown;
          error?: unknown;
          code?: unknown;
        };
        assert.equal(outageBody.ok, false);
        assert.equal(
          outageBody.error,
          'Product origin lookup is temporarily unavailable'
        );
        assert.equal(outageBody.code, 'SERVICE_UNAVAILABLE');
      }
    );

    // 6. Unexpected error returns 500 without a fabricated code
    await withStubbedOriginLookupRoute(
      {
        lookupMasterProductByGtin: async () => {
          throw new Error('boom');
        },
      },
      async (route) => {
        const unexpectedRes = await route.GET(
          new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.equal(unexpectedRes.status, 500);
        assert.equal(unexpectedRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          unexpectedRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        const unexpectedBody = (await unexpectedRes.json()) as {
          ok?: unknown;
          error?: unknown;
          code?: unknown;
        };
        assert.equal(unexpectedBody.ok, false);
        assert.equal(
          unexpectedBody.error,
          'Failed to look up product origin identifier'
        );
        assert.equal(unexpectedBody.code, undefined);
      }
    );
  });

  it('keeps /api/v1/rate/openapi and /api/v1/rate/openapi.json deep-equal with zero em-dashes, surrogates, or /10 copy', async () => {
    const origin = 'https://rate.vn';
    const [reqSpecRes, reqJsonRes, nextSpecRes, nextJsonRes] =
      await Promise.all([
        openapiRoute.GET(new Request(`${origin}/api/v1/rate/openapi`)),
        openapiJsonRoute.GET(new Request(`${origin}/api/v1/rate/openapi.json`)),
        openapiRoute.GET(new NextRequest(`${origin}/api/v1/rate/openapi`)),
        openapiJsonRoute.GET(
          new NextRequest(`${origin}/api/v1/rate/openapi.json`)
        ),
      ]);

    for (const res of [reqSpecRes, reqJsonRes, nextSpecRes, nextJsonRes]) {
      assert.equal(res.status, 200);
    }

    const [spec1, spec2, spec3, spec4] = (await Promise.all([
      reqSpecRes.json(),
      reqJsonRes.json(),
      nextSpecRes.json(),
      nextJsonRes.json(),
    ])) as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ];

    assert.deepEqual(spec1, spec2);
    assert.deepEqual(spec1, spec3);
    assert.deepEqual(spec3, spec4);

    const directSpec = buildRateOpenApiSpec(origin);
    const livePaths = spec1.paths as Record<string, OpenApiPathItemShape>;
    const directPaths = directSpec.paths as Record<
      string,
      OpenApiPathItemShape
    >;

    assert.deepEqual(
      livePaths['/api/v1/rate/origin-lookup']?.get,
      directPaths['/api/v1/rate/origin-lookup']?.get
    );

    const serialized = JSON.stringify(spec1);
    assert.equal(
      EM_EN_DASH_RE.test(serialized),
      false,
      'Serialized OpenAPI spec must contain zero Unicode em/en-dashes'
    );
    assert.equal(
      LONE_SURROGATE_RE.test(serialized),
      false,
      'Serialized OpenAPI spec must contain zero lone UTF-16 surrogates'
    );
    assert.equal(
      TEN_POINT_RE.test(serialized),
      false,
      'Serialized OpenAPI spec must contain zero 10-point rating copy'
    );
  });
});
