/**
 * Regression suite for DOS/Rate#5780 (Wave 179):
 * Synchronizes OpenAPI 3.1 error response contracts with Wave 177/178 hardened
 * route handlers:
 * - GET /api/v1/rate/merchants/directory: documents HTTP 400
 *   (code: "INVALID_QUERY" for malformed, protocol-relative, control-char,
 *   lone-surrogate, oversized > 8,192 char, or > 64 query-param URLs) and
 *   HTTP 503 (code: "SERVICE_UNAVAILABLE" when merchant catalog data is
 *   temporarily unavailable) via publicNoStoreErrorResponse.
 * - GET /api/v1/rate/combo-cart: documents HTTP 503
 *   (code: "SERVICE_UNAVAILABLE" when catalog/offer reads are temporarily
 *   unavailable) via publicNoStoreErrorResponse, and updates HTTP 400 to cover
 *   oversized/malformed request URLs alongside invalid query parameters
 *   (code: "INVALID_QUERY").
 * - GET /api/v1/rate/stats: documents HTTP 400 (code: "INVALID_QUERY" for
 *   oversized > 8,192 char, > 64 query-param, protocol-relative, control-char,
 *   lone-surrogate, or malformed request URLs) and HTTP 503
 *   (code: "SERVICE_UNAVAILABLE" when platform stats data is temporarily
 *   unavailable) via publicNoStoreErrorResponse.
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
import * as merchantsDirectoryRoute from '@/app/api/v1/rate/merchants/directory/route';
import * as comboCartRoute from '@/app/api/v1/rate/combo-cart/route';
import * as statsRoute from '@/app/api/v1/rate/stats/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_MERCHANTS_DIRECTORY_STATUSES = [
  '200',
  '400',
  '500',
  '503',
] as const;
const EXPECTED_COMBO_CART_STATUSES = [
  '200',
  '400',
  '429',
  '500',
  '503',
] as const;
const EXPECTED_STATS_STATUSES = ['200', '400', '500', '503'] as const;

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
    description?: string;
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

function assertInvalidQueryUrlDescription(
  description: string,
  label: string
): void {
  assert.match(
    description,
    /8,192/,
    `${label} must document the 8,192 character URL limit`
  );
  assert.match(
    description,
    /64/,
    `${label} must document the 64 query parameter limit`
  );
  assert.match(
    description,
    /control characters/i,
    `${label} must cover control characters`
  );
  assert.match(
    description,
    /lone surrogates/i,
    `${label} must cover lone surrogates`
  );
  assert.match(
    description,
    /protocol-relative/i,
    `${label} must cover protocol-relative URLs`
  );
  assert.match(description, /malformed/i, `${label} must cover malformed URLs`);
  assert.match(
    description,
    /"INVALID_QUERY"/,
    `${label} must document code: "INVALID_QUERY"`
  );
}

describe('Wave 179 OpenAPI merchants/directory, combo-cart, and stats 400/503 parity (DOS/Rate#5780)', () => {
  it('documents 200, 400, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/merchants/directory', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const directoryGet = paths['/api/v1/rate/merchants/directory']?.get;
    assert.ok(
      directoryGet,
      'GET /api/v1/rate/merchants/directory must exist in OpenAPI spec'
    );

    const statuses = Object.keys(directoryGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_MERCHANTS_DIRECTORY_STATUSES].sort(),
      'GET /api/v1/rate/merchants/directory response status keys must match live handler'
    );

    const resp200 = directoryGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    const resp400 = assertPublicNoStoreApiError(
      directoryGet.responses?.['400'],
      'GET /api/v1/rate/merchants/directory 400'
    );
    assertInvalidQueryUrlDescription(
      resp400.description ?? '',
      'GET /api/v1/rate/merchants/directory 400'
    );

    const resp500 = assertPublicNoStoreApiError(
      directoryGet.responses?.['500'],
      'GET /api/v1/rate/merchants/directory 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/merchants/directory 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      directoryGet.responses?.['503'],
      'GET /api/v1/rate/merchants/directory 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/merchants/directory 503 must describe temporary unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /merchant catalog/i,
      'GET /api/v1/rate/merchants/directory 503 must mention merchant catalog outage'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/merchants/directory 503 must document code: "SERVICE_UNAVAILABLE"'
    );
    assert.match(
      resp503.description ?? '',
      /Cache-Control:\s*no-store/i,
      'GET /api/v1/rate/merchants/directory 503 must mention Cache-Control: no-store'
    );
    assert.match(
      resp503.description ?? '',
      /X-Content-Type-Options:\s*nosniff/i,
      'GET /api/v1/rate/merchants/directory 503 must mention X-Content-Type-Options: nosniff'
    );
  });

  it('documents 200, 400, 429, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/combo-cart', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const comboCartGet = paths['/api/v1/rate/combo-cart']?.get;
    assert.ok(
      comboCartGet,
      'GET /api/v1/rate/combo-cart must exist in OpenAPI spec'
    );

    const statuses = Object.keys(comboCartGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_COMBO_CART_STATUSES].sort(),
      'GET /api/v1/rate/combo-cart response status keys must match live handler'
    );

    const resp200 = comboCartGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    const resp400 = assertPublicNoStoreApiError(
      comboCartGet.responses?.['400'],
      'GET /api/v1/rate/combo-cart 400'
    );
    assert.match(
      resp400.description ?? '',
      /`items`.*`officialOnly`.*`minTrust`.*`maxStores`.*`shippingVnd`/,
      'GET /api/v1/rate/combo-cart 400 must preserve invalid query parameter documentation'
    );
    assertInvalidQueryUrlDescription(
      resp400.description ?? '',
      'GET /api/v1/rate/combo-cart 400'
    );

    const resp429 = assertPublicNoStoreApiError(
      comboCartGet.responses?.['429'],
      'GET /api/v1/rate/combo-cart 429'
    );
    assert.ok(
      resp429.headers?.['Retry-After'],
      'GET /api/v1/rate/combo-cart 429 must document Retry-After'
    );
    assert.match(
      resp429.description ?? '',
      /"RATE_LIMIT_EXCEEDED"/,
      'GET /api/v1/rate/combo-cart 429 must document code: "RATE_LIMIT_EXCEEDED"'
    );

    const resp500 = assertPublicNoStoreApiError(
      comboCartGet.responses?.['500'],
      'GET /api/v1/rate/combo-cart 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/combo-cart 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      comboCartGet.responses?.['503'],
      'GET /api/v1/rate/combo-cart 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/combo-cart 503 must describe temporary unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /catalog or offer/i,
      'GET /api/v1/rate/combo-cart 503 must mention catalog or offer read outage'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/combo-cart 503 must document code: "SERVICE_UNAVAILABLE"'
    );
    assert.match(
      resp503.description ?? '',
      /Cache-Control:\s*no-store/i,
      'GET /api/v1/rate/combo-cart 503 must mention Cache-Control: no-store'
    );
    assert.match(
      resp503.description ?? '',
      /X-Content-Type-Options:\s*nosniff/i,
      'GET /api/v1/rate/combo-cart 503 must mention X-Content-Type-Options: nosniff'
    );
  });

  it('documents 200, 400, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/stats', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const statsGet = paths['/api/v1/rate/stats']?.get;
    assert.ok(statsGet, 'GET /api/v1/rate/stats must exist in OpenAPI spec');

    const statuses = Object.keys(statsGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_STATS_STATUSES].sort(),
      'GET /api/v1/rate/stats response status keys must match live handler'
    );

    const resp200 = statsGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    const resp400 = assertPublicNoStoreApiError(
      statsGet.responses?.['400'],
      'GET /api/v1/rate/stats 400'
    );
    assertInvalidQueryUrlDescription(
      resp400.description ?? '',
      'GET /api/v1/rate/stats 400'
    );

    const resp500 = assertPublicNoStoreApiError(
      statsGet.responses?.['500'],
      'GET /api/v1/rate/stats 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/stats 500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      statsGet.responses?.['503'],
      'GET /api/v1/rate/stats 503'
    );
    assert.match(
      resp503.description ?? '',
      /temporarily unavailable/i,
      'GET /api/v1/rate/stats 503 must describe temporary unavailability'
    );
    assert.match(
      resp503.description ?? '',
      /platform stats/i,
      'GET /api/v1/rate/stats 503 must mention platform stats data outage'
    );
    assert.match(
      resp503.description ?? '',
      /"SERVICE_UNAVAILABLE"/,
      'GET /api/v1/rate/stats 503 must document code: "SERVICE_UNAVAILABLE"'
    );
    assert.match(
      resp503.description ?? '',
      /Cache-Control:\s*no-store/i,
      'GET /api/v1/rate/stats 503 must mention Cache-Control: no-store'
    );
    assert.match(
      resp503.description ?? '',
      /X-Content-Type-Options:\s*nosniff/i,
      'GET /api/v1/rate/stats 503 must mention X-Content-Type-Options: nosniff'
    );
  });

  it('matches live merchants/directory, combo-cart, and stats route contracts on disk and at runtime', async () => {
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

    // 1. merchants/directory/route.ts source + runtime 400 INVALID_QUERY parity
    const directorySrc = readFileSync(
      join(apiRateDir, 'merchants', 'directory', 'route.ts'),
      'utf8'
    );
    assert.ok(
      directorySrc.includes("error: 'Invalid request URL'") &&
        directorySrc.includes("code: 'INVALID_QUERY'") &&
        directorySrc.includes('status: 400'),
      'merchants/directory/route.ts must emit HTTP 400 with code INVALID_QUERY'
    );
    assert.ok(
      directorySrc.includes(
        "error: 'Merchant directory is temporarily unavailable'"
      ) &&
        directorySrc.includes("code: 'SERVICE_UNAVAILABLE'") &&
        directorySrc.includes('status: 503'),
      'merchants/directory/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      directorySrc.includes("'Cache-Control': 'no-store'") &&
        directorySrc.includes("'X-Content-Type-Options': 'nosniff'"),
      'merchants/directory/route.ts must emit no-store and nosniff on error responses'
    );

    const directoryInvalidUrlRequests: NextRequest[] = [
      {
        url: '//evil.example/api/v1/rate/merchants/directory?platform=shopee',
      } as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/merchants/directory?pad=${'x'.repeat(8_200)}`,
      } as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/merchants/directory?${Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&')}`,
      } as NextRequest,
      {
        url: 'https://rate.vn/api/v1/rate/merchants/directory?q=shop\u0007',
      } as NextRequest,
      {
        url: 'https://rate.vn/api/v1/rate/merchants/directory?q=\uD800',
      } as NextRequest,
      {
        url: 'http://[invalid-host/api/v1/rate/merchants/directory',
      } as NextRequest,
    ];
    for (const req of directoryInvalidUrlRequests) {
      const res = await merchantsDirectoryRoute.GET(req);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid request URL');
      assert.equal(body.code, 'INVALID_QUERY');
    }

    // 2. combo-cart/route.ts source + runtime 400 INVALID_QUERY parity
    const comboCartSrc = readFileSync(
      join(apiRateDir, 'combo-cart', 'route.ts'),
      'utf8'
    );
    assert.ok(
      comboCartSrc.includes("'Invalid combo-cart query'") &&
        comboCartSrc.includes("'INVALID_QUERY'") &&
        comboCartSrc.includes('status: 400'),
      'combo-cart/route.ts must emit HTTP 400 with code INVALID_QUERY'
    );
    assert.ok(
      comboCartSrc.includes(
        "'Combo cart optimization is temporarily unavailable'"
      ) &&
        comboCartSrc.includes("'SERVICE_UNAVAILABLE'") &&
        comboCartSrc.includes('status: 503'),
      'combo-cart/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      comboCartSrc.includes("'Cache-Control': 'no-store'") &&
        comboCartSrc.includes("'X-Content-Type-Options': 'nosniff'"),
      'combo-cart/route.ts must emit no-store and nosniff on error responses'
    );

    const comboCartInvalidUrlRequests: NextRequest[] = [
      {
        url: '//evil.example/api/v1/rate/combo-cart?items=a,b',
        headers: new Headers({ 'x-forwarded-for': '198.51.100.11' }),
      } as unknown as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/combo-cart?items=a,b&pad=${'x'.repeat(8_200)}`,
        headers: new Headers({ 'x-forwarded-for': '198.51.100.12' }),
      } as unknown as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/combo-cart?${Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&')}`,
        headers: new Headers({ 'x-forwarded-for': '198.51.100.13' }),
      } as unknown as NextRequest,
      {
        url: 'https://rate.vn/api/v1/rate/combo-cart?items=a,b\u0007',
        headers: new Headers({ 'x-forwarded-for': '198.51.100.14' }),
      } as unknown as NextRequest,
      {
        url: 'https://rate.vn/api/v1/rate/combo-cart?items=\uD800,b',
        headers: new Headers({ 'x-forwarded-for': '198.51.100.15' }),
      } as unknown as NextRequest,
      {
        url: 'http://[invalid-host/api/v1/rate/combo-cart?items=a,b',
        headers: new Headers({ 'x-forwarded-for': '198.51.100.16' }),
      } as unknown as NextRequest,
    ];
    for (const req of comboCartInvalidUrlRequests) {
      const res = await comboCartRoute.GET(req);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid combo-cart query');
      assert.equal(body.code, 'INVALID_QUERY');
    }

    const comboInvalidQueryRes = await comboCartRoute.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/combo-cart?items=only-one-slug',
        { headers: { 'x-forwarded-for': '198.51.100.17' } }
      )
    );
    assert.equal(comboInvalidQueryRes.status, 400);
    assert.equal(comboInvalidQueryRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      comboInvalidQueryRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    const comboInvalidQueryBody = (await comboInvalidQueryRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
    };
    assert.equal(comboInvalidQueryBody.ok, false);
    assert.equal(comboInvalidQueryBody.code, 'INVALID_QUERY');
    assert.equal(typeof comboInvalidQueryBody.error, 'string');
    assert.ok((comboInvalidQueryBody.error as string).length > 0);

    // 3. stats/route.ts source + runtime 400 INVALID_QUERY parity
    const statsSrc = readFileSync(
      join(apiRateDir, 'stats', 'route.ts'),
      'utf8'
    );
    assert.ok(
      statsSrc.includes("'Invalid request query'") &&
        statsSrc.includes("'INVALID_QUERY'") &&
        statsSrc.includes('status: 400'),
      'stats/route.ts must emit HTTP 400 with code INVALID_QUERY'
    );
    assert.ok(
      statsSrc.includes("'Platform stats are temporarily unavailable'") &&
        statsSrc.includes("'SERVICE_UNAVAILABLE'") &&
        statsSrc.includes('status: 503'),
      'stats/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      statsSrc.includes("'Cache-Control': 'no-store'") &&
        statsSrc.includes("'X-Content-Type-Options': 'nosniff'"),
      'stats/route.ts must emit no-store and nosniff on error responses'
    );

    const statsInvalidUrlRequests: Request[] = [
      {
        url: '//evil.example/api/v1/rate/stats?locale=vi',
      } as Request,
      {
        url: `https://rate.vn/api/v1/rate/stats?pad=${'x'.repeat(8_200)}`,
      } as Request,
      {
        url: `https://rate.vn/api/v1/rate/stats?${Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&')}`,
      } as Request,
      {
        url: 'https://rate.vn/api/v1/rate/stats?locale=vi\u0007',
      } as Request,
      {
        url: 'https://rate.vn/api/v1/rate/stats?locale=\uD800',
      } as Request,
      {
        url: 'http://[invalid-host/api/v1/rate/stats',
      } as Request,
    ];
    for (const req of statsInvalidUrlRequests) {
      const res = await statsRoute.GET(req);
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
      livePaths['/api/v1/rate/merchants/directory']?.get,
      directPaths['/api/v1/rate/merchants/directory']?.get
    );
    assert.deepEqual(
      livePaths['/api/v1/rate/combo-cart']?.get?.responses,
      directPaths['/api/v1/rate/combo-cart']?.get?.responses
    );
    assert.deepEqual(
      livePaths['/api/v1/rate/stats']?.get,
      directPaths['/api/v1/rate/stats']?.get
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
