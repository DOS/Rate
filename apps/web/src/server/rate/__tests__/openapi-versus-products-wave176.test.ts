/**
 * Regression suite for DOS/Rate#5748 (Wave 176):
 * Synchronizes OpenAPI 3.1 error response contracts with Wave 175 hardened
 * route handlers:
 * - GET /api/v1/rate/versus (#5728 / PR #5742): updates 200 degradedReason to
 *   include variant-fallback Item versus plan degradation, updates 400 to cover
 *   both missing/invalid/insufficient comparison slugs and oversized/malformed
 *   query URLs (code: "INVALID_QUERY"), and adds 503 (code: "SERVICE_UNAVAILABLE",
 *   Cache-Control: no-store, X-Content-Type-Options: nosniff,
 *   X-Rate-Data-Freshness: unknown) via publicNoStoreErrorResponse.
 * - GET /api/v1/rate/products (#5726 / PR #5734): updates 400 description to
 *   explicitly document code: "INVALID_QUERY" for oversized (> 8,192 chars),
 *   over-parameter (> 64 params), protocol-relative, or malformed request URLs.
 *
 * Also verifies live /api/v1/rate/openapi and /api/v1/rate/openapi.json stay
 * deep-equal with zero em/en-dashes, zero lone surrogates, and zero /10 copy.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import * as versusRoute from '@/app/api/v1/rate/versus/route';
import * as productsRoute from '@/app/api/v1/rate/products/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_VERSUS_STATUSES = ['200', '400', '404', '500', '503'] as const;
const EXPECTED_PRODUCTS_STATUSES = ['200', '400', '429', '500', '503'] as const;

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

describe('Wave 176 OpenAPI versus and products 400/503 parity (DOS/Rate#5748)', () => {
  it('documents 200, 400, 404, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/versus', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const versusGet = paths['/api/v1/rate/versus']?.get;
    assert.ok(versusGet, 'GET /api/v1/rate/versus must exist in OpenAPI spec');

    const statuses = Object.keys(versusGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_VERSUS_STATUSES].sort(),
      'GET /api/v1/rate/versus response status keys must match live handler'
    );

    const resp200 = versusGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=300, stale-while-revalidate=600'
    );
    const cacheDesc200 = resp200?.headers?.['Cache-Control']?.description ?? '';
    assert.match(
      cacheDesc200,
      /filtered review count/i,
      'GET /api/v1/rate/versus 200 Cache-Control must document filtered review count degradation'
    );
    assert.match(
      cacheDesc200,
      /item-slug/i,
      'GET /api/v1/rate/versus 200 Cache-Control must document item-slug degradation'
    );
    assert.match(
      cacheDesc200,
      /versus plan/i,
      'GET /api/v1/rate/versus 200 Cache-Control must document variant-fallback Item versus plan degradation'
    );

    const resp400 = assertPublicNoStoreApiError(
      versusGet.responses?.['400'],
      'GET /api/v1/rate/versus 400'
    );
    assert.match(
      resp400.description ?? '',
      /comparison slugs/i,
      'GET /api/v1/rate/versus 400 must cover missing/invalid/insufficient comparison slugs'
    );
    assert.match(
      resp400.description ?? '',
      /8,192/,
      'GET /api/v1/rate/versus 400 must document the 8,192 character URL limit'
    );
    assert.match(
      resp400.description ?? '',
      /64/,
      'GET /api/v1/rate/versus 400 must document the 64 query parameter limit'
    );
    assert.match(
      resp400.description ?? '',
      /protocol-relative/i,
      'GET /api/v1/rate/versus 400 must cover protocol-relative URLs'
    );
    assert.match(
      resp400.description ?? '',
      /control characters/i,
      'GET /api/v1/rate/versus 400 must cover control characters'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_QUERY"/,
      'GET /api/v1/rate/versus 400 must document code: "INVALID_QUERY"'
    );

    const resp404 = assertPublicNoStoreApiError(
      versusGet.responses?.['404'],
      'GET /api/v1/rate/versus 404'
    );
    assert.match(
      resp404.description ?? '',
      /requested_pair/,
      'GET /api/v1/rate/versus 404 must document requested_pair'
    );

    const resp500 = assertPublicNoStoreApiError(
      versusGet.responses?.['500'],
      'GET /api/v1/rate/versus 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/versus 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      versusGet.responses?.['503'],
      'GET /api/v1/rate/versus 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/versus 503 must describe temporary unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/versus 503 must document code: "SERVICE_UNAVAILABLE"'
    );
    assert.match(
      resp503.description ?? '',
      /Cache-Control:\s*no-store/i,
      'GET /api/v1/rate/versus 503 must mention Cache-Control: no-store'
    );
    assert.match(
      resp503.description ?? '',
      /X-Content-Type-Options:\s*nosniff/i,
      'GET /api/v1/rate/versus 503 must mention X-Content-Type-Options: nosniff'
    );
    assert.match(
      resp503.description ?? '',
      /X-Rate-Data-Freshness:\s*unknown/i,
      'GET /api/v1/rate/versus 503 must mention X-Rate-Data-Freshness: unknown'
    );
  });

  it('documents 400 INVALID_QUERY for oversized, over-parameter, protocol-relative, and malformed URLs on GET /api/v1/rate/products', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const productsGet = paths['/api/v1/rate/products']?.get;
    assert.ok(
      productsGet,
      'GET /api/v1/rate/products must exist in OpenAPI spec'
    );

    const statuses = Object.keys(productsGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_PRODUCTS_STATUSES].sort(),
      'GET /api/v1/rate/products response status keys must match live handler'
    );

    const resp400 = assertPublicNoStoreApiError(
      productsGet.responses?.['400'],
      'GET /api/v1/rate/products 400'
    );
    assert.match(
      resp400.description ?? '',
      /invalid category|price range|filter/i,
      'GET /api/v1/rate/products 400 must preserve invalid filter documentation'
    );
    assert.match(
      resp400.description ?? '',
      /8,192/,
      'GET /api/v1/rate/products 400 must document the 8,192 character URL limit'
    );
    assert.match(
      resp400.description ?? '',
      /64/,
      'GET /api/v1/rate/products 400 must document the 64 query parameter limit'
    );
    assert.match(
      resp400.description ?? '',
      /protocol-relative/i,
      'GET /api/v1/rate/products 400 must cover protocol-relative URLs'
    );
    assert.match(
      resp400.description ?? '',
      /malformed/i,
      'GET /api/v1/rate/products 400 must cover malformed URLs'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_QUERY"/,
      'GET /api/v1/rate/products 400 must document code: "INVALID_QUERY"'
    );

    const resp503 = assertPublicNoStoreApiError(
      productsGet.responses?.['503'],
      'GET /api/v1/rate/products 503'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/products 503 must document code: "SERVICE_UNAVAILABLE"'
    );
  });

  it('matches live versus/route.ts and products/route.ts 400 and 503 error contracts on disk and at runtime', async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const apiRateDir = join(
      testDir,
      '..',
      '..',
      '..',
      'app',
      'api',
      'v1',
      'rate'
    );

    const versusSrc = readFileSync(
      join(apiRateDir, 'versus', 'route.ts'),
      'utf8'
    );
    assert.ok(
      versusSrc.includes("'INVALID_QUERY'") &&
        versusSrc.includes("'Invalid request URL or query parameters'") &&
        versusSrc.includes('Missing or invalid 1v1 pair.'),
      'versus/route.ts must emit HTTP 400 for invalid query URLs and invalid 1v1 pairs'
    );
    assert.ok(
      versusSrc.includes('status: 503') &&
        versusSrc.includes("'Versus comparison is temporarily unavailable'") &&
        versusSrc.includes("'SERVICE_UNAVAILABLE'"),
      'versus/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      versusSrc.includes("'Cache-Control': 'no-store'") &&
        versusSrc.includes("'X-Content-Type-Options': 'nosniff'") &&
        versusSrc.includes('[DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN'),
      'versus/route.ts must emit no-store, nosniff, and unknown freshness on error responses'
    );
    assert.ok(
      versusSrc.includes('versusPlanDegraded') &&
        versusSrc.includes('cacheDegraded'),
      'versus/route.ts must propagate versusPlanDegraded into cacheDegraded'
    );

    // Live GET /api/v1/rate/versus 400 INVALID_QUERY checks
    const versusInvalidUrlRequests: NextRequest[] = [
      {
        url: '//evil.example/api/v1/rate/versus?pair=a-vs-b',
      } as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/versus?pair=a-vs-b&pad=${'x'.repeat(8_200)}`,
      } as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/versus?${Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&')}`,
      } as NextRequest,
      {
        url: 'https://rate.vn/api/v1/rate/versus?pair=a-vs-b\u0007',
      } as NextRequest,
    ];
    for (const req of versusInvalidUrlRequests) {
      const res = await versusRoute.GET(req);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-rate-data-freshness'), 'unknown');
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid request URL or query parameters');
      assert.equal(body.code, 'INVALID_QUERY');
    }

    // Live GET /api/v1/rate/versus 400 invalid/insufficient comparison slugs
    const invalidPairRes = await versusRoute.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/versus?slugA=same-slug&slugB=same-slug'
      )
    );
    assert.equal(invalidPairRes.status, 400);
    assert.equal(invalidPairRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      invalidPairRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    assert.equal(
      invalidPairRes.headers.get('x-rate-data-freshness'),
      'unknown'
    );
    const invalidPairBody = (await invalidPairRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
    };
    assert.equal(invalidPairBody.ok, false);
    assert.match(String(invalidPairBody.error ?? ''), /1v1 pair/i);
    assert.equal(invalidPairBody.code, 'INVALID_QUERY');

    // Live GET /api/v1/rate/products source + runtime 400 INVALID_QUERY checks
    const productsSrc = readFileSync(
      join(apiRateDir, 'products', 'route.ts'),
      'utf8'
    );
    assert.ok(
      productsSrc.includes("'INVALID_QUERY'") &&
        productsSrc.includes("'Invalid request URL or query parameters'"),
      'products/route.ts must emit HTTP 400 Invalid request URL or query parameters with code INVALID_QUERY'
    );
    assert.ok(
      productsSrc.includes('status: 503') &&
        productsSrc.includes("'Products catalog is temporarily unavailable'") &&
        productsSrc.includes("'SERVICE_UNAVAILABLE'"),
      'products/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );

    const productsInvalidUrlRequests: NextRequest[] = [
      {
        url: '//evil.example/api/v1/rate/products?category=smartphones',
      } as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/products?category=smartphones&pad=${'x'.repeat(8_200)}`,
      } as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/products?${Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&')}`,
      } as NextRequest,
      {
        url: 'http://[invalid-host/api/v1/rate/products',
      } as NextRequest,
    ];
    for (const req of productsInvalidUrlRequests) {
      const res = await productsRoute.GET(req);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-rate-data-freshness'), 'unknown');
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid request URL or query parameters');
      assert.equal(body.code, 'INVALID_QUERY');
    }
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
      livePaths['/api/v1/rate/versus']?.get?.responses,
      directPaths['/api/v1/rate/versus']?.get?.responses
    );
    assert.deepEqual(
      livePaths['/api/v1/rate/products']?.get?.responses,
      directPaths['/api/v1/rate/products']?.get?.responses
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
      'Serialized OpenAPI spec must contain zero /10 or thang 10 rating copy'
    );
  });
});
