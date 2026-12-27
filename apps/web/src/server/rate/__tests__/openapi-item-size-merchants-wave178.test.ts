/**
 * Regression suite for DOS/Rate#5767 (Wave 178):
 * Synchronizes OpenAPI 3.1 contracts with Wave 176 hardened route handlers:
 * - GET /api/v1/rate/item-size/{slug}: updates description to reflect 404 for
 *   missing/unpublished/unlinked variants and 503 (SERVICE_UNAVAILABLE) for
 *   upstream data outages, updates 400 to cover both invalid product slugs and
 *   oversized/over-parameter/control-char/lone-surrogate/protocol-relative/
 *   malformed query URLs (code: "INVALID_QUERY"), and adds 503
 *   (code: "SERVICE_UNAVAILABLE", Cache-Control: no-store) via
 *   publicNoStoreErrorResponse.
 * - GET /api/v1/rate/merchants/{id}: adds optional pagination query parameters
 *   offset (integer, 0..50000, default 0) and limit (integer, 1..100,
 *   default 10), updates 400 to cover both invalid merchant identifiers and
 *   code: "INVALID_QUERY", and adds 503 (code: "SERVICE_UNAVAILABLE",
 *   Cache-Control: no-store) via publicNoStoreErrorResponse.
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
import * as itemSizeRoute from '@/app/api/v1/rate/item-size/[slug]/route';
import * as merchantByIdRoute from '@/app/api/v1/rate/merchants/[id]/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_STATUSES = ['200', '400', '404', '500', '503'] as const;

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

interface OpenApiParamShape {
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: {
    type?: string;
    minimum?: number;
    maximum?: number;
    default?: unknown;
    enum?: string[];
  };
}

interface OpenApiPathItemShape {
  get?: {
    description?: string;
    parameters?: OpenApiParamShape[];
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

describe('Wave 178 OpenAPI item-size/{slug} and merchants/{id} parity (DOS/Rate#5767)', () => {
  it('documents 200, 400, 404, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/item-size/{slug}', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const itemSizeGet = paths['/api/v1/rate/item-size/{slug}']?.get;
    assert.ok(
      itemSizeGet,
      'GET /api/v1/rate/item-size/{slug} must exist in OpenAPI spec'
    );

    const desc = itemSizeGet.description ?? '';
    assert.match(
      desc,
      /404.*(?:missing|unpublished|unlinked)/i,
      'GET /api/v1/rate/item-size/{slug} description must document 404 for missing/unpublished/unlinked variants'
    );
    assert.match(
      desc,
      /503.*SERVICE_UNAVAILABLE/i,
      'GET /api/v1/rate/item-size/{slug} description must document 503 SERVICE_UNAVAILABLE for upstream outages'
    );
    assert.equal(
      EM_EN_DASH_RE.test(desc),
      false,
      'GET /api/v1/rate/item-size/{slug} description must not contain em/en-dashes'
    );

    const statuses = Object.keys(itemSizeGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_STATUSES].sort(),
      'GET /api/v1/rate/item-size/{slug} response status keys must match live handler'
    );

    const resp200 = itemSizeGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=300, stale-while-revalidate=600'
    );

    const resp400 = assertPublicNoStoreApiError(
      itemSizeGet.responses?.['400'],
      'GET /api/v1/rate/item-size/{slug} 400'
    );
    assert.match(
      resp400.description ?? '',
      /invalid product slug/i,
      'GET /api/v1/rate/item-size/{slug} 400 must cover invalid product slugs'
    );
    assert.match(
      resp400.description ?? '',
      /8,192/,
      'GET /api/v1/rate/item-size/{slug} 400 must document the 8,192 character URL limit'
    );
    assert.match(
      resp400.description ?? '',
      /64/,
      'GET /api/v1/rate/item-size/{slug} 400 must document the 64 query parameter limit'
    );
    assert.match(
      resp400.description ?? '',
      /control characters/i,
      'GET /api/v1/rate/item-size/{slug} 400 must cover control characters'
    );
    assert.match(
      resp400.description ?? '',
      /lone surrogates/i,
      'GET /api/v1/rate/item-size/{slug} 400 must cover lone surrogates'
    );
    assert.match(
      resp400.description ?? '',
      /protocol-relative/i,
      'GET /api/v1/rate/item-size/{slug} 400 must cover protocol-relative URLs'
    );
    assert.match(
      resp400.description ?? '',
      /malformed/i,
      'GET /api/v1/rate/item-size/{slug} 400 must cover malformed URLs'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_QUERY"/,
      'GET /api/v1/rate/item-size/{slug} 400 must document code: "INVALID_QUERY"'
    );

    const resp404 = assertPublicNoStoreApiError(
      itemSizeGet.responses?.['404'],
      'GET /api/v1/rate/item-size/{slug} 404'
    );
    assert.match(
      resp404.description ?? '',
      /"NOT_FOUND"/,
      'GET /api/v1/rate/item-size/{slug} 404 must document code: "NOT_FOUND"'
    );

    const resp500 = assertPublicNoStoreApiError(
      itemSizeGet.responses?.['500'],
      'GET /api/v1/rate/item-size/{slug} 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/item-size/{slug} 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      itemSizeGet.responses?.['503'],
      'GET /api/v1/rate/item-size/{slug} 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/item-size/{slug} 503 must describe temporary unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/item-size/{slug} 503 must document code: "SERVICE_UNAVAILABLE"'
    );
    assert.match(
      resp503.description ?? '',
      /Cache-Control:\s*no-store/i,
      'GET /api/v1/rate/item-size/{slug} 503 must mention Cache-Control: no-store'
    );
  });

  it('documents offset/limit pagination, 400 INVALID_QUERY, and 503 SERVICE_UNAVAILABLE on GET /api/v1/rate/merchants/{id}', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const merchantGet = paths['/api/v1/rate/merchants/{id}']?.get;
    assert.ok(
      merchantGet,
      'GET /api/v1/rate/merchants/{id} must exist in OpenAPI spec'
    );

    const desc = merchantGet.description ?? '';
    for (const pattern of [
      /\?locale=vi\|en/,
      /listings\[\]\.master_product/,
      /display_name/,
      /recent_reviews\[\]/,
      /product_display_name/,
      /product_title/,
    ]) {
      assert.match(desc, pattern);
    }
    assert.equal(
      EM_EN_DASH_RE.test(desc),
      false,
      'GET /api/v1/rate/merchants/{id} description must not contain em/en-dashes'
    );

    const offsetParam = merchantGet.parameters?.find(
      (p) => p.name === 'offset'
    );
    assert.ok(
      offsetParam,
      'GET /api/v1/rate/merchants/{id} must declare offset query parameter'
    );
    assert.equal(offsetParam.in, 'query');
    assert.equal(offsetParam.required, false);
    assert.equal(offsetParam.schema?.type, 'integer');
    assert.equal(offsetParam.schema?.minimum, 0);
    assert.equal(offsetParam.schema?.maximum, 50000);
    assert.equal(offsetParam.schema?.default, 0);
    assert.equal(EM_EN_DASH_RE.test(offsetParam.description ?? ''), false);

    const limitParam = merchantGet.parameters?.find((p) => p.name === 'limit');
    assert.ok(
      limitParam,
      'GET /api/v1/rate/merchants/{id} must declare limit query parameter'
    );
    assert.equal(limitParam.in, 'query');
    assert.equal(limitParam.required, false);
    assert.equal(limitParam.schema?.type, 'integer');
    assert.equal(limitParam.schema?.minimum, 1);
    assert.equal(limitParam.schema?.maximum, 100);
    assert.equal(limitParam.schema?.default, 10);
    assert.equal(EM_EN_DASH_RE.test(limitParam.description ?? ''), false);

    const statuses = Object.keys(merchantGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_STATUSES].sort(),
      'GET /api/v1/rate/merchants/{id} response status keys must match live handler'
    );

    const resp200 = merchantGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    const resp400 = assertPublicNoStoreApiError(
      merchantGet.responses?.['400'],
      'GET /api/v1/rate/merchants/{id} 400'
    );
    assert.match(
      resp400.description ?? '',
      /invalid merchant identifier/i,
      'GET /api/v1/rate/merchants/{id} 400 must cover invalid merchant identifiers'
    );
    assert.match(
      resp400.description ?? '',
      /8,192/,
      'GET /api/v1/rate/merchants/{id} 400 must document the 8,192 character URL limit'
    );
    assert.match(
      resp400.description ?? '',
      /64/,
      'GET /api/v1/rate/merchants/{id} 400 must document the 64 query parameter limit'
    );
    assert.match(
      resp400.description ?? '',
      /control characters/i,
      'GET /api/v1/rate/merchants/{id} 400 must cover control characters'
    );
    assert.match(
      resp400.description ?? '',
      /lone surrogates/i,
      'GET /api/v1/rate/merchants/{id} 400 must cover lone surrogates'
    );
    assert.match(
      resp400.description ?? '',
      /protocol-relative/i,
      'GET /api/v1/rate/merchants/{id} 400 must cover protocol-relative URLs'
    );
    assert.match(
      resp400.description ?? '',
      /malformed/i,
      'GET /api/v1/rate/merchants/{id} 400 must cover malformed URLs'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_QUERY"/,
      'GET /api/v1/rate/merchants/{id} 400 must document code: "INVALID_QUERY"'
    );

    const resp404 = assertPublicNoStoreApiError(
      merchantGet.responses?.['404'],
      'GET /api/v1/rate/merchants/{id} 404'
    );
    assert.match(
      resp404.description ?? '',
      /"NOT_FOUND"/,
      'GET /api/v1/rate/merchants/{id} 404 must document code: "NOT_FOUND"'
    );

    const resp500 = assertPublicNoStoreApiError(
      merchantGet.responses?.['500'],
      'GET /api/v1/rate/merchants/{id} 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/merchants/{id} 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      merchantGet.responses?.['503'],
      'GET /api/v1/rate/merchants/{id} 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/merchants/{id} 503 must describe temporary unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/merchants/{id} 503 must document code: "SERVICE_UNAVAILABLE"'
    );
    assert.match(
      resp503.description ?? '',
      /Cache-Control:\s*no-store/i,
      'GET /api/v1/rate/merchants/{id} 503 must mention Cache-Control: no-store'
    );
  });

  it('matches live item-size/[slug]/route.ts and merchants/[id]/route.ts contracts on disk and at runtime', async () => {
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

    const itemSizeSrc = readFileSync(
      join(apiRateDir, 'item-size', '[slug]', 'route.ts'),
      'utf8'
    );
    assert.ok(
      itemSizeSrc.includes("'INVALID_QUERY'") &&
        itemSizeSrc.includes("'Invalid request query'") &&
        itemSizeSrc.includes("'Invalid product slug'"),
      'item-size/[slug]/route.ts must emit HTTP 400 for invalid query URLs and invalid product slugs'
    );
    assert.ok(
      itemSizeSrc.includes('status: 503') &&
        itemSizeSrc.includes("'Item size detail is temporarily unavailable'") &&
        itemSizeSrc.includes("'SERVICE_UNAVAILABLE'"),
      'item-size/[slug]/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      itemSizeSrc.includes("'Cache-Control': 'no-store'") &&
        itemSizeSrc.includes("'X-Content-Type-Options': 'nosniff'"),
      'item-size/[slug]/route.ts must emit no-store and nosniff on error responses'
    );

    const itemSizeInvalidUrlRequests: Request[] = [
      {
        url: '//evil.example/api/v1/rate/item-size/iphone-16-256gb',
      } as Request,
      {
        url: `https://rate.vn/api/v1/rate/item-size/iphone-16-256gb?pad=${'x'.repeat(8_200)}`,
      } as Request,
      {
        url: `https://rate.vn/api/v1/rate/item-size/iphone-16-256gb?${Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&')}`,
      } as Request,
      {
        url: 'https://rate.vn/api/v1/rate/item-size/iphone-16-256gb?locale=vi\u0007',
      } as Request,
      {
        url: 'https://rate.vn/api/v1/rate/item-size/iphone-16-256gb?locale=\uD800',
      } as Request,
      {
        url: 'http://[invalid-host/api/v1/rate/item-size/iphone-16-256gb',
      } as Request,
    ];
    for (const req of itemSizeInvalidUrlRequests) {
      const res = await itemSizeRoute.GET(req, {
        params: Promise.resolve({ slug: 'iphone-16-256gb' }),
      });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid request query');
      assert.equal(body.code, 'INVALID_QUERY');
    }

    for (const badSlug of ['../etc/passwd', '__proto__', 'bad slug!']) {
      const res = await itemSizeRoute.GET(
        new Request('https://rate.vn/api/v1/rate/item-size/bad-slug?locale=en'),
        { params: Promise.resolve({ slug: badSlug }) }
      );
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid product slug');
      assert.equal(body.code, undefined);
    }

    const merchantSrc = readFileSync(
      join(apiRateDir, 'merchants', '[id]', 'route.ts'),
      'utf8'
    );
    assert.ok(
      merchantSrc.includes("'INVALID_QUERY'") &&
        merchantSrc.includes("'Invalid request query'") &&
        merchantSrc.includes("'Invalid merchant identifier'"),
      'merchants/[id]/route.ts must emit HTTP 400 for invalid query URLs and invalid merchant identifiers'
    );
    assert.ok(
      merchantSrc.includes('status: 503') &&
        merchantSrc.includes("'Merchant profile is temporarily unavailable'") &&
        merchantSrc.includes("'SERVICE_UNAVAILABLE'"),
      'merchants/[id]/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      merchantSrc.includes('MAX_PROFILE_ARRAY_ITEMS = 50_000') &&
        merchantSrc.includes('DEFAULT_OVERFLOW_LISTINGS_LIMIT = 10') &&
        merchantSrc.includes('MAX_OVERFLOW_LISTINGS_LIMIT = 100'),
      'merchants/[id]/route.ts pagination bounds must match OpenAPI offset (0..50000) and limit (1..100, default 10)'
    );
    assert.ok(
      merchantSrc.includes("'Cache-Control': 'no-store'") &&
        merchantSrc.includes("'X-Content-Type-Options': 'nosniff'"),
      'merchants/[id]/route.ts must emit no-store and nosniff on error responses'
    );

    const merchantInvalidUrlRequests: Request[] = [
      {
        url: '//evil.example/api/v1/rate/merchants/shop-123',
      } as Request,
      {
        url: `https://rate.vn/api/v1/rate/merchants/shop-123?pad=${'x'.repeat(8_200)}`,
      } as Request,
      {
        url: `https://rate.vn/api/v1/rate/merchants/shop-123?${Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&')}`,
      } as Request,
      {
        url: 'https://rate.vn/api/v1/rate/merchants/shop-123?locale=vi\u0007',
      } as Request,
      {
        url: 'https://rate.vn/api/v1/rate/merchants/shop-123?locale=\uD800',
      } as Request,
      {
        url: 'http://[invalid-host/api/v1/rate/merchants/shop-123',
      } as Request,
    ];
    for (const req of merchantInvalidUrlRequests) {
      const res = await merchantByIdRoute.GET(req, {
        params: Promise.resolve({ id: 'shop-123' }),
      });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid request query');
      assert.equal(body.code, 'INVALID_QUERY');
    }

    for (const badId of ['../evil', '__proto__', 'bad id!']) {
      const res = await merchantByIdRoute.GET(
        new Request(
          'https://rate.vn/api/v1/rate/merchants/bad-id?offset=0&limit=10'
        ),
        { params: Promise.resolve({ id: badId }) }
      );
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid merchant identifier');
      assert.equal(body.code, undefined);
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
      livePaths['/api/v1/rate/item-size/{slug}']?.get,
      directPaths['/api/v1/rate/item-size/{slug}']?.get
    );
    assert.deepEqual(
      livePaths['/api/v1/rate/merchants/{id}']?.get,
      directPaths['/api/v1/rate/merchants/{id}']?.get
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
