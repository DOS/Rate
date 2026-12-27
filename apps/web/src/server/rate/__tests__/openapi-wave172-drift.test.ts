/**
 * Regression suite for DOS/Rate#5691 (Wave 172):
 * Synchronizes OpenAPI 3.1 error response contracts on public routes:
 * - GET /api/v1/rate/compare: 503 with Cache-Control: no-store and ApiError ref
 * - GET /api/v1/rate/lookup: 503 with Cache-Control: no-store and ApiError ref
 * - GET /api/v1/rate/inspect: 503 with Cache-Control: no-store and ApiError ref
 * - GET /api/v1/rate/merchants: 503 with Cache-Control: no-store and ApiError ref,
 *   plus 400 covering both unknown `platform` filter values and malformed/invalid request URLs
 * - GET /api/v1/rate/businesses: 400 covering `code: "INVALID_QUERY"` alongside
 *   `"INVALID_TYPE"` and `"INVALID_ROLE"`
 *
 * Also verifies live /api/v1/rate/openapi and /api/v1/rate/openapi.json stay
 * deep-equal with zero em/en-dashes, zero lone surrogates, and zero /10 strings.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const ROUTES_WITH_NEW_503 = [
  {
    apiPath: '/api/v1/rate/compare',
    routeRelPath: 'compare/route.ts',
    expectedStatuses: ['200', '400', '500', '503'],
    expected503Message: 'Product comparison is temporarily unavailable',
  },
  {
    apiPath: '/api/v1/rate/lookup',
    routeRelPath: 'lookup/route.ts',
    expectedStatuses: ['200', '400', '429', '500', '503'],
    expected503Message: 'Rate lookup service is temporarily unavailable',
  },
  {
    apiPath: '/api/v1/rate/inspect',
    routeRelPath: 'inspect/route.ts',
    expectedStatuses: ['200', '400', '429', '500', '503'],
    expected503Message: 'Rate inspection service is temporarily unavailable',
  },
  {
    apiPath: '/api/v1/rate/merchants',
    routeRelPath: 'merchants/route.ts',
    expectedStatuses: ['200', '400', '500', '503'],
    expected503Message: 'Merchants list is temporarily unavailable',
  },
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

describe('Wave 172 OpenAPI drift sync for 503 and INVALID_QUERY responses (DOS/Rate#5691)', () => {
  it('documents 503 no-store ApiError responses on /compare, /lookup, /inspect, and /merchants', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;

    for (const route of ROUTES_WITH_NEW_503) {
      const getOp = paths[route.apiPath]?.get;
      assert.ok(getOp, `GET ${route.apiPath} must exist in OpenAPI spec`);

      const statuses = Object.keys(getOp.responses ?? {}).sort();
      assert.deepEqual(
        statuses,
        [...route.expectedStatuses].sort(),
        `GET ${route.apiPath} response status keys must match live handler`
      );

      const resp503 = assertPublicNoStoreApiError(
        getOp.responses?.['503'],
        `GET ${route.apiPath} 503`
      );
      assert.match(
        resp503.description ?? '',
        /temporarily unavailable/i,
        `GET ${route.apiPath} 503 description must describe temporary unavailability`
      );
      assert.doesNotMatch(
        resp503.description ?? '',
        /\bcode:\s*"/i,
        `GET ${route.apiPath} 503 must not fabricate an unemitted error code`
      );
    }
  });

  it('documents malformed/invalid request URL alongside unknown platform on GET /api/v1/rate/merchants 400', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const resp400 = assertPublicNoStoreApiError(
      paths['/api/v1/rate/merchants']?.get?.responses?.['400'],
      'GET /api/v1/rate/merchants 400'
    );

    assert.match(
      resp400.description ?? '',
      /`platform`/,
      'GET /api/v1/rate/merchants 400 must cover unknown platform filter values'
    );
    assert.match(
      resp400.description ?? '',
      /(?:malformed|invalid).*request URL/i,
      'GET /api/v1/rate/merchants 400 must cover malformed/invalid request URLs'
    );
    assert.doesNotMatch(
      resp400.description ?? '',
      /\bcode:\s*"/i,
      'GET /api/v1/rate/merchants 400 must not fabricate an unemitted error code'
    );
  });

  it('documents INVALID_QUERY alongside INVALID_TYPE and INVALID_ROLE on GET /api/v1/rate/businesses 400', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const responses = paths['/api/v1/rate/businesses']?.get?.responses;
    const resp400 = assertPublicNoStoreApiError(
      responses?.['400'],
      'GET /api/v1/rate/businesses 400'
    );

    assert.match(
      resp400.description ?? '',
      /"INVALID_QUERY"/,
      'GET /api/v1/rate/businesses 400 must include INVALID_QUERY'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_TYPE"/,
      'GET /api/v1/rate/businesses 400 must include INVALID_TYPE'
    );
    assert.match(
      resp400.description ?? '',
      /"INVALID_ROLE"/,
      'GET /api/v1/rate/businesses 400 must include INVALID_ROLE'
    );
    assert.equal(
      responses?.['503'],
      undefined,
      'GET /api/v1/rate/businesses degrades via HTTP 200 degraded=true and must not claim 503'
    );
  });

  it('matches live route handler error contracts on disk across all 5 routes', () => {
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

    for (const route of ROUTES_WITH_NEW_503) {
      const src = readFileSync(join(apiRateDir, route.routeRelPath), 'utf8');
      assert.ok(
        src.includes('503') && src.includes(route.expected503Message),
        `${route.routeRelPath} must still emit 503 "${route.expected503Message}"`
      );
      assert.ok(
        src.includes('no-store'),
        `${route.routeRelPath} must emit Cache-Control: no-store on errors`
      );
    }

    const merchantsSrc = readFileSync(
      join(apiRateDir, 'merchants/route.ts'),
      'utf8'
    );
    assert.ok(
      merchantsSrc.includes("'Invalid request URL'") &&
        merchantsSrc.includes("'Unknown platform'"),
      'merchants/route.ts must emit 400 for both Invalid request URL and Unknown platform'
    );

    const businessesSrc = readFileSync(
      join(apiRateDir, 'businesses/route.ts'),
      'utf8'
    );
    for (const code of ['INVALID_QUERY', 'INVALID_TYPE', 'INVALID_ROLE']) {
      assert.ok(
        businessesSrc.includes(`'${code}'`),
        `businesses/route.ts must still emit 400 code ${code}`
      );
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

    const targetApiPaths = [
      '/api/v1/rate/compare',
      '/api/v1/rate/lookup',
      '/api/v1/rate/inspect',
      '/api/v1/rate/merchants',
      '/api/v1/rate/businesses',
    ] as const;

    for (const apiPath of targetApiPaths) {
      assert.deepEqual(
        livePaths[apiPath]?.get?.responses,
        directPaths[apiPath]?.get?.responses,
        `Live /openapi responses for GET ${apiPath} must match buildRateOpenApiSpec()`
      );
    }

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
