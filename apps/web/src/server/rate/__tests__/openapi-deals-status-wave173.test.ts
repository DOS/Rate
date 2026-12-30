/**
 * Regression suite for DOS/Rate#5704 (Wave 173):
 * Synchronizes OpenAPI 3.1 error response contracts for GET /api/v1/rate/deals
 * with the hardened deals route handler (Wave 172 #5690 / PR #5695):
 * - 400: Invalid request URL (Cache-Control: no-store, ApiError schema ref)
 * - 500: Failed to load Cross-Platform Deal Radar (Cache-Control: no-store, ApiError schema ref)
 * - 503: Deal radar is temporarily unavailable (Cache-Control: no-store, ApiError schema ref)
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
import * as dealsRoute from '@/app/api/v1/rate/deals/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_DEALS_STATUSES = ['200', '400', '500', '503'] as const;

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
  assert.doesNotMatch(
    response.description ?? '',
    /\bcode:\s*"/i,
    `${label} must not fabricate an unemitted error code`
  );
  return response;
}

describe('Wave 173 OpenAPI deals 400 and 503 response parity (DOS/Rate#5704)', () => {
  it('documents 200, 400, 500, and 503 with Cache-Control: no-store and ApiError refs on GET /api/v1/rate/deals', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const dealsGet = paths['/api/v1/rate/deals']?.get;
    assert.ok(dealsGet, 'GET /api/v1/rate/deals must exist in OpenAPI spec');

    const statuses = Object.keys(dealsGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_DEALS_STATUSES].sort(),
      'GET /api/v1/rate/deals response status keys must match live handler'
    );

    const resp200 = dealsGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=120, stale-while-revalidate=300'
    );

    const resp400 = assertPublicNoStoreApiError(
      dealsGet.responses?.['400'],
      'GET /api/v1/rate/deals 400'
    );
    assert.match(
      resp400.description ?? '',
      /invalid request url/i,
      'GET /api/v1/rate/deals 400 description must describe invalid request URLs'
    );

    const resp500 = assertPublicNoStoreApiError(
      dealsGet.responses?.['500'],
      'GET /api/v1/rate/deals 500'
    );
    assert.match(
      resp500.description ?? '',
      /deal radar/i,
      'GET /api/v1/rate/deals 500 description must describe deal radar load failure'
    );

    const resp503 = assertPublicNoStoreApiError(
      dealsGet.responses?.['503'],
      'GET /api/v1/rate/deals 503'
    );
    assert.match(
      resp503.description ?? '',
      /deal radar is temporarily unavailable/i,
      'GET /api/v1/rate/deals 503 description must describe temporary unavailability'
    );
  });

  it('matches live deals/route.ts 400, 500, and 503 no-store ApiError contracts', async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const dealsRoutePath = join(
      testDir,
      '..',
      '..',
      '..',
      'app',
      'api',
      'v1',
      'rate',
      'deals',
      'route.ts'
    );
    const src = readFileSync(dealsRoutePath, 'utf8');

    assert.ok(
      src.includes('400') && src.includes("'Invalid request URL'"),
      'deals/route.ts must emit HTTP 400 Invalid request URL'
    );
    assert.ok(
      src.includes('503') &&
        src.includes("'Deal radar is temporarily unavailable'"),
      'deals/route.ts must emit HTTP 503 Deal radar is temporarily unavailable'
    );
    assert.ok(
      src.includes('500') &&
        src.includes("'Failed to load Cross-Platform Deal Radar'"),
      'deals/route.ts must emit HTTP 500 Failed to load Cross-Platform Deal Radar'
    );
    assert.ok(
      src.includes("'Cache-Control': 'no-store'"),
      'deals/route.ts must emit Cache-Control: no-store on error responses'
    );

    // Runtime verification for hardened 400 invalid URL response
    const malformedRes = await dealsRoute.GET({
      url: 'http://[invalid-host',
    } as unknown as Request);
    assert.equal(malformedRes.status, 400);
    assert.equal(malformedRes.headers.get('cache-control'), 'no-store');
    assert.equal(malformedRes.headers.get('x-content-type-options'), 'nosniff');
    const malformedBody = (await malformedRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
    };
    assert.equal(malformedBody.ok, false);
    assert.equal(malformedBody.error, 'Invalid request URL');
    assert.equal(malformedBody.code, 'INVALID_QUERY');
  });

  it('keeps /api/v1/rate/openapi and /api/v1/rate/openapi.json deep-equal with deals 400/503 and zero em-dashes or /10 copy', async () => {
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
    const liveDealsResponses = (
      spec1.paths as Record<string, OpenApiPathItemShape>
    )['/api/v1/rate/deals']?.get?.responses;
    const directDealsResponses = (
      directSpec.paths as Record<string, OpenApiPathItemShape>
    )['/api/v1/rate/deals']?.get?.responses;

    assert.deepEqual(
      Object.keys(liveDealsResponses ?? {}).sort(),
      [...EXPECTED_DEALS_STATUSES].sort(),
      'Live /openapi GET /api/v1/rate/deals statuses must match expectedStatuses'
    );

    for (const status of ['400', '500', '503'] as const) {
      assert.deepEqual(
        liveDealsResponses?.[status],
        directDealsResponses?.[status],
        `Live /openapi GET /api/v1/rate/deals HTTP ${status} must match buildRateOpenApiSpec()`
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
