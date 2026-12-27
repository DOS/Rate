/**
 * Regression suite for DOS/Rate#5717 (Wave 174):
 * Synchronizes OpenAPI 3.1 error response contracts with live hardened route handlers:
 * - GET /api/v1/rate/products: adds 503 via publicNoStoreErrorResponse
 *   (Cache-Control: no-store, ApiError schema ref, code: "SERVICE_UNAVAILABLE")
 *   while keeping 400 aligned with live invalid query parameter validation.
 * - GET /api/v1/rate/places/{id}/photos: adds 500 and 503 ApiError responses.
 * - POST /api/v1/rate/places/{id}/photos: adds 500 and 502 (STORAGE_UPLOAD_FAILED)
 *   ApiError responses alongside existing 201/400/401/403/404/413/429/503 responses.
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
import * as productsRoute from '@/app/api/v1/rate/products/route';
import * as placePhotosRoute from '@/app/api/v1/rate/places/[id]/photos/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_PRODUCTS_GET_STATUSES = [
  '200',
  '400',
  '429',
  '500',
  '503',
] as const;
const EXPECTED_PLACE_PHOTOS_GET_STATUSES = [
  '200',
  '400',
  '500',
  '503',
] as const;
const EXPECTED_PLACE_PHOTOS_POST_STATUSES = [
  '201',
  '400',
  '401',
  '403',
  '404',
  '413',
  '429',
  '500',
  '502',
  '503',
] as const;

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
  post?: {
    responses?: Record<string, OpenApiErrorResponseShape>;
  };
}

function assertApiErrorResponse(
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
    response.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError',
    `${label} must reference #/components/schemas/ApiError`
  );
  return response;
}

function assertPublicNoStoreApiError(
  response: OpenApiErrorResponseShape | undefined,
  label: string
): OpenApiErrorResponseShape {
  const checked = assertApiErrorResponse(response, label);
  assert.equal(
    checked.headers?.['Cache-Control']?.schema?.example,
    'no-store',
    `${label} must document Cache-Control: no-store`
  );
  return checked;
}

describe('Wave 174 OpenAPI products 503 and place photos 500/502/503 parity (DOS/Rate#5717)', () => {
  it('documents 200, 400, 429, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/products', () => {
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
      [...EXPECTED_PRODUCTS_GET_STATUSES].sort(),
      'GET /api/v1/rate/products response status keys must match live handler'
    );

    const resp200 = productsGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    const resp400 = assertPublicNoStoreApiError(
      productsGet.responses?.['400'],
      'GET /api/v1/rate/products 400'
    );
    assert.match(
      resp400.description ?? '',
      /invalid category|price range|filter/i,
      'GET /api/v1/rate/products 400 must describe invalid query parameter filters'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_QUERY"/,
      'GET /api/v1/rate/products 400 must document code: "INVALID_QUERY" for malformed/oversized URLs'
    );

    const resp429 = assertPublicNoStoreApiError(
      productsGet.responses?.['429'],
      'GET /api/v1/rate/products 429'
    );
    assert.ok(resp429.headers?.['Retry-After']);

    const resp500 = assertPublicNoStoreApiError(
      productsGet.responses?.['500'],
      'GET /api/v1/rate/products 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/products 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      productsGet.responses?.['503'],
      'GET /api/v1/rate/products 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/products 503 must describe temporary catalog unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/products 503 must document code: "SERVICE_UNAVAILABLE"'
    );
  });

  it('documents 200, 400, 500, 503 on GET and 201, 400, 401, 403, 404, 413, 429, 500, 502, 503 on POST /api/v1/rate/places/{id}/photos', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const photosPath = paths['/api/v1/rate/places/{id}/photos'];
    assert.ok(
      photosPath?.get,
      'GET /api/v1/rate/places/{id}/photos must exist in OpenAPI spec'
    );
    assert.ok(
      photosPath?.post,
      'POST /api/v1/rate/places/{id}/photos must exist in OpenAPI spec'
    );

    assert.deepEqual(
      Object.keys(photosPath.get.responses ?? {}).sort(),
      [...EXPECTED_PLACE_PHOTOS_GET_STATUSES].sort(),
      'GET /api/v1/rate/places/{id}/photos response status keys must match live handler'
    );

    for (const status of ['400', '500', '503'] as const) {
      assertApiErrorResponse(
        photosPath.get.responses?.[status],
        `GET /api/v1/rate/places/{id}/photos ${status}`
      );
    }
    assert.match(
      photosPath.get.responses?.['500']?.description ?? '',
      /"INTERNAL_ERROR"/,
      'GET /api/v1/rate/places/{id}/photos 500 must document INTERNAL_ERROR'
    );
    assert.match(
      photosPath.get.responses?.['503']?.description ?? '',
      /unavailable/i,
      'GET /api/v1/rate/places/{id}/photos 503 must describe temporary unavailability'
    );

    assert.deepEqual(
      Object.keys(photosPath.post.responses ?? {}).sort(),
      [...EXPECTED_PLACE_PHOTOS_POST_STATUSES].sort(),
      'POST /api/v1/rate/places/{id}/photos response status keys must match live handler'
    );

    for (const status of [
      '400',
      '401',
      '403',
      '404',
      '413',
      '429',
      '500',
      '502',
      '503',
    ] as const) {
      assertApiErrorResponse(
        photosPath.post.responses?.[status],
        `POST /api/v1/rate/places/{id}/photos ${status}`
      );
    }
    for (const code of [
      'DB_INSERT_FAILED',
      'QUERY_FAILED',
      'COUNT_FAILED',
      'REVIEW_VERIFICATION_FAILED',
      'INTERNAL_ERROR',
    ] as const) {
      assert.match(
        photosPath.post.responses?.['500']?.description ?? '',
        new RegExp(`"${code}"`),
        `POST /api/v1/rate/places/{id}/photos 500 must document ${code}`
      );
    }
    assert.match(
      photosPath.post.responses?.['502']?.description ?? '',
      /"STORAGE_UPLOAD_FAILED"/,
      'POST /api/v1/rate/places/{id}/photos 502 must document STORAGE_UPLOAD_FAILED'
    );
    assert.match(
      photosPath.post.responses?.['503']?.description ?? '',
      /unavailable/i,
      'POST /api/v1/rate/places/{id}/photos 503 must describe schema/service unavailability'
    );
  });

  it('matches live products/route.ts and places/[id]/photos/route.ts error contracts on disk and at runtime', async () => {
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

    const productsSrc = readFileSync(
      join(apiRateDir, 'products', 'route.ts'),
      'utf8'
    );
    assert.ok(
      productsSrc.includes('status: 503') &&
        productsSrc.includes("'Products catalog is temporarily unavailable'") &&
        productsSrc.includes("'SERVICE_UNAVAILABLE'"),
      'products/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      productsSrc.includes('500') &&
        productsSrc.includes("'Failed to fetch products catalog'"),
      'products/route.ts must emit HTTP 500 Failed to fetch products catalog'
    );
    assert.ok(
      productsSrc.includes("'Cache-Control', 'no-store'") ||
        productsSrc.includes("'Cache-Control': 'no-store'"),
      'products/route.ts must emit Cache-Control: no-store on error responses'
    );

    const invalidRangeRes = await productsRoute.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/products?category=smartphones&minPrice=5000000&maxPrice=1000000'
      )
    );
    assert.equal(invalidRangeRes.status, 400);
    assert.equal(invalidRangeRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      invalidRangeRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    const invalidRangeBody = (await invalidRangeRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
    };
    assert.equal(invalidRangeBody.ok, false);
    assert.equal(typeof invalidRangeBody.error, 'string');
    assert.equal(invalidRangeBody.code, undefined);

    const photosSrc = readFileSync(
      join(apiRateDir, 'places', '[id]', 'photos', 'route.ts'),
      'utf8'
    );
    assert.ok(
      photosSrc.includes("code: 'INTERNAL_ERROR'") &&
        photosSrc.includes('status: 500') &&
        photosSrc.includes("'COUNT_FAILED'") &&
        photosSrc.includes("'DB_INSERT_FAILED'"),
      'places/[id]/photos/route.ts must emit HTTP 500 INTERNAL_ERROR, COUNT_FAILED, and DB_INSERT_FAILED'
    );
    assert.ok(
      photosSrc.includes("code: 'STORAGE_UPLOAD_FAILED'") &&
        photosSrc.includes('status: 502'),
      'places/[id]/photos/route.ts must emit HTTP 502 STORAGE_UPLOAD_FAILED'
    );
    assert.ok(
      photosSrc.includes('status: 503') &&
        photosSrc.includes("code: 'QUERY_FAILED'") &&
        photosSrc.includes("code: 'schema_unavailable'"),
      'places/[id]/photos/route.ts must emit HTTP 503 QUERY_FAILED and schema_unavailable'
    );

    const invalidPlaceRes = await placePhotosRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/places/not-a-uuid/photos'),
      { params: Promise.resolve({ id: 'not-a-uuid' }) }
    );
    assert.equal(invalidPlaceRes.status, 400);
    assert.equal(
      invalidPlaceRes.headers.get('cache-control'),
      'private, no-store'
    );
    assert.equal(
      invalidPlaceRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    const invalidPlaceBody = (await invalidPlaceRes.json()) as {
      ok?: unknown;
      code?: unknown;
    };
    assert.equal(invalidPlaceBody.ok, false);
    assert.equal(invalidPlaceBody.code, 'INVALID_PLACE_ID');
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
      livePaths['/api/v1/rate/products']?.get?.responses,
      directPaths['/api/v1/rate/products']?.get?.responses
    );
    assert.deepEqual(
      livePaths['/api/v1/rate/places/{id}/photos']?.get?.responses,
      directPaths['/api/v1/rate/places/{id}/photos']?.get?.responses
    );
    assert.deepEqual(
      livePaths['/api/v1/rate/places/{id}/photos']?.post?.responses,
      directPaths['/api/v1/rate/places/{id}/photos']?.post?.responses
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
