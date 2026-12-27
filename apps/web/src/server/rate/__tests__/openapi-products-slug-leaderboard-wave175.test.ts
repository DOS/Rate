/**
 * Regression suite for DOS/Rate#5729 (Wave 175):
 * Synchronizes OpenAPI 3.1 error response contracts with Wave 174 hardened
 * route handlers:
 * - GET /api/v1/rate/products/{slug}: updates 400 to cover both invalid
 *   product slug and invalid/oversized/malformed query URLs
 *   (code: "INVALID_QUERY"), and adds 503 (code: "SERVICE_UNAVAILABLE") via
 *   publicNoStoreErrorResponse (Cache-Control: no-store, ApiError schema ref).
 * - GET /api/v1/rate/leaderboard: adds 400 (code: "INVALID_QUERY") and 503
 *   (code: "SERVICE_UNAVAILABLE") via publicNoStoreErrorResponse.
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
import * as productSlugRoute from '@/app/api/v1/rate/products/[slug]/route';
import * as leaderboardRoute from '@/app/api/v1/rate/leaderboard/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_PRODUCT_SLUG_STATUSES = [
  '200',
  '400',
  '404',
  '500',
  '503',
] as const;
const EXPECTED_LEADERBOARD_STATUSES = ['200', '400', '500', '503'] as const;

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

describe('Wave 175 OpenAPI products/{slug} and leaderboard 400/503 parity (DOS/Rate#5729)', () => {
  it('documents 200, 400, 404, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/products/{slug}', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const productSlugGet = paths['/api/v1/rate/products/{slug}']?.get;
    assert.ok(
      productSlugGet,
      'GET /api/v1/rate/products/{slug} must exist in OpenAPI spec'
    );

    const statuses = Object.keys(productSlugGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_PRODUCT_SLUG_STATUSES].sort(),
      'GET /api/v1/rate/products/{slug} response status keys must match live handler'
    );

    const resp200 = productSlugGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    const resp400 = assertPublicNoStoreApiError(
      productSlugGet.responses?.['400'],
      'GET /api/v1/rate/products/{slug} 400'
    );
    assert.match(
      resp400.description ?? '',
      /invalid product slug/i,
      'GET /api/v1/rate/products/{slug} 400 must cover invalid product slug'
    );
    assert.match(
      resp400.description ?? '',
      /query URL/i,
      'GET /api/v1/rate/products/{slug} 400 must cover invalid/oversized/malformed query URLs'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_QUERY"/,
      'GET /api/v1/rate/products/{slug} 400 must document code: "INVALID_QUERY"'
    );

    const resp404 = assertPublicNoStoreApiError(
      productSlugGet.responses?.['404'],
      'GET /api/v1/rate/products/{slug} 404'
    );
    assert.match(
      resp404.description ?? '',
      /"NOT_FOUND"/,
      'GET /api/v1/rate/products/{slug} 404 must document code: "NOT_FOUND"'
    );

    const resp500 = assertPublicNoStoreApiError(
      productSlugGet.responses?.['500'],
      'GET /api/v1/rate/products/{slug} 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/products/{slug} 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      productSlugGet.responses?.['503'],
      'GET /api/v1/rate/products/{slug} 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/products/{slug} 503 must describe temporary unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/products/{slug} 503 must document code: "SERVICE_UNAVAILABLE"'
    );
  });

  it('documents 200, 400, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/leaderboard', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const leaderboardGet = paths['/api/v1/rate/leaderboard']?.get;
    assert.ok(
      leaderboardGet,
      'GET /api/v1/rate/leaderboard must exist in OpenAPI spec'
    );

    const statuses = Object.keys(leaderboardGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_LEADERBOARD_STATUSES].sort(),
      'GET /api/v1/rate/leaderboard response status keys must match live handler'
    );

    const resp200 = leaderboardGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=300, stale-while-revalidate=600'
    );

    const resp400 = assertPublicNoStoreApiError(
      leaderboardGet.responses?.['400'],
      'GET /api/v1/rate/leaderboard 400'
    );
    assert.match(
      resp400.description ?? '',
      /invalid request URL/i,
      'GET /api/v1/rate/leaderboard 400 must describe invalid request URLs'
    );
    assert.match(
      resp400.description ?? '',
      /8,192/,
      'GET /api/v1/rate/leaderboard 400 must document the 8,192 character limit'
    );
    assert.match(
      resp400.description ?? '',
      /64/,
      'GET /api/v1/rate/leaderboard 400 must document the 64 query parameter limit'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_QUERY"/,
      'GET /api/v1/rate/leaderboard 400 must document code: "INVALID_QUERY"'
    );

    const resp500 = assertPublicNoStoreApiError(
      leaderboardGet.responses?.['500'],
      'GET /api/v1/rate/leaderboard 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/leaderboard 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      leaderboardGet.responses?.['503'],
      'GET /api/v1/rate/leaderboard 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/leaderboard 503 must describe temporary leaderboard unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/leaderboard 503 must document code: "SERVICE_UNAVAILABLE"'
    );
  });

  it('matches live products/[slug]/route.ts and leaderboard/route.ts 400 and 503 error contracts on disk and at runtime', async () => {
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

    const productSlugSrc = readFileSync(
      join(apiRateDir, 'products', '[slug]', 'route.ts'),
      'utf8'
    );
    assert.ok(
      productSlugSrc.includes("'INVALID_QUERY'") &&
        productSlugSrc.includes("'Invalid request query'") &&
        productSlugSrc.includes("'Invalid product slug'"),
      'products/[slug]/route.ts must emit HTTP 400 for invalid query and invalid product slug'
    );
    assert.ok(
      productSlugSrc.includes('status: 503') &&
        productSlugSrc.includes(
          "'Product detail is temporarily unavailable'"
        ) &&
        productSlugSrc.includes("'SERVICE_UNAVAILABLE'"),
      'products/[slug]/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      productSlugSrc.includes("'Cache-Control': 'no-store'"),
      'products/[slug]/route.ts must emit Cache-Control: no-store on error responses'
    );

    const invalidQueryRes = await productSlugRoute.GET(
      { url: '//evil.example/api/v1/rate/products/test-slug' } as NextRequest,
      { params: Promise.resolve({ slug: 'test-slug' }) }
    );
    assert.equal(invalidQueryRes.status, 400);
    assert.equal(invalidQueryRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      invalidQueryRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    const invalidQueryBody = (await invalidQueryRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
    };
    assert.equal(invalidQueryBody.ok, false);
    assert.equal(invalidQueryBody.error, 'Invalid request query');
    assert.equal(invalidQueryBody.code, 'INVALID_QUERY');

    const invalidSlugRes = await productSlugRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/products/bad%20slug'),
      { params: Promise.resolve({ slug: 'bad slug!' }) }
    );
    assert.equal(invalidSlugRes.status, 400);
    assert.equal(invalidSlugRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      invalidSlugRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    const invalidSlugBody = (await invalidSlugRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
    };
    assert.equal(invalidSlugBody.ok, false);
    assert.equal(invalidSlugBody.error, 'Invalid product slug');
    assert.equal(invalidSlugBody.code, undefined);

    const leaderboardSrc = readFileSync(
      join(apiRateDir, 'leaderboard', 'route.ts'),
      'utf8'
    );
    assert.ok(
      leaderboardSrc.includes('status: 400') &&
        leaderboardSrc.includes("'Invalid request URL'") &&
        leaderboardSrc.includes("'INVALID_QUERY'"),
      'leaderboard/route.ts must emit HTTP 400 Invalid request URL with code INVALID_QUERY'
    );
    assert.ok(
      leaderboardSrc.includes('status: 503') &&
        leaderboardSrc.includes(
          "'Leaderboard data is temporarily unavailable'"
        ) &&
        leaderboardSrc.includes("'SERVICE_UNAVAILABLE'"),
      'leaderboard/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      leaderboardSrc.includes("'Cache-Control': 'no-store'"),
      'leaderboard/route.ts must emit Cache-Control: no-store on error responses'
    );

    const malformedLeaderboardRes = await leaderboardRoute.GET({
      url: '//evil.example/api/v1/rate/leaderboard',
    } as NextRequest);
    assert.equal(malformedLeaderboardRes.status, 400);
    assert.equal(
      malformedLeaderboardRes.headers.get('cache-control'),
      'no-store'
    );
    assert.equal(
      malformedLeaderboardRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    const malformedLeaderboardBody = (await malformedLeaderboardRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
    };
    assert.equal(malformedLeaderboardBody.ok, false);
    assert.equal(malformedLeaderboardBody.error, 'Invalid request URL');
    assert.equal(malformedLeaderboardBody.code, 'INVALID_QUERY');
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
      livePaths['/api/v1/rate/products/{slug}']?.get?.responses,
      directPaths['/api/v1/rate/products/{slug}']?.get?.responses
    );
    assert.deepEqual(
      livePaths['/api/v1/rate/leaderboard']?.get?.responses,
      directPaths['/api/v1/rate/leaderboard']?.get?.responses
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
