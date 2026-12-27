/**
 * Regression suite for DOS/Rate#5793 (Wave 180):
 * Synchronizes OpenAPI 3.1 error response contracts and path parameter bounds
 * for GET /api/v1/rate/chains/{slug}/branches with the Wave 179 hardened route
 * handler (DOS/Rate#5789):
 * - Documents maxLength: 512 on the slug path parameter.
 * - Documents HTTP 400 (code: "INVALID_QUERY") for invalid or oversized (> 512
 *   characters) chain/bank slugs, invalid query parameters, and oversized or
 *   malformed request URLs (over 8,192 characters, over 64 query parameters,
 *   protocol-relative, non-http:/https: scheme, control characters, or lone
 *   UTF-16 surrogates) with Cache-Control: no-store and
 *   X-Content-Type-Options: nosniff semantics.
 * - Documents HTTP 503 (code: "SERVICE_UNAVAILABLE") for temporary upstream
 *   chain or branch data outages with Cache-Control: no-store and
 *   X-Content-Type-Options: nosniff semantics via publicNoStoreErrorResponse.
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
import { RateDataUnavailableError } from '@/lib/rate-api';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import { handleChainBranchesGet } from '@/server/rate/chain-branches-api';
import * as chainBranchesRoute from '@/app/api/v1/rate/chains/[slug]/branches/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EXPECTED_CHAIN_BRANCHES_STATUSES = [
  '200',
  '400',
  '404',
  '500',
  '503',
] as const;

interface OpenApiParameterShape {
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: {
    type?: string;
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

describe('Wave 180 OpenAPI chains/{slug}/branches 400 and 503 parity (DOS/Rate#5793)', () => {
  it('documents slug maxLength 512 and 200, 400, 404, 500, 503 with Cache-Control and ApiError refs', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const branchesGet = paths['/api/v1/rate/chains/{slug}/branches']?.get;
    assert.ok(
      branchesGet,
      'GET /api/v1/rate/chains/{slug}/branches must exist in OpenAPI spec'
    );

    const slugParam = branchesGet.parameters?.find((p) => p.name === 'slug');
    assert.ok(slugParam, 'slug path parameter must be documented');
    assert.equal(slugParam.in, 'path');
    assert.equal(slugParam.required, true);
    assert.equal(slugParam.schema?.type, 'string');
    assert.equal(
      slugParam.schema?.maxLength,
      512,
      'slug path parameter must document maxLength: 512'
    );

    const statuses = Object.keys(branchesGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_CHAIN_BRANCHES_STATUSES].sort(),
      'GET /api/v1/rate/chains/{slug}/branches response status keys must match live handler'
    );

    const resp200 = branchesGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=300, stale-while-revalidate=600'
    );

    const resp400 = assertPublicNoStoreApiError(
      branchesGet.responses?.['400'],
      'GET /api/v1/rate/chains/{slug}/branches 400'
    );
    const desc400 = resp400.description ?? '';
    assert.match(desc400, /512/, '400 must document the 512 char slug bound');
    assert.match(
      desc400,
      /chain or bank slug/i,
      '400 must cover invalid or oversized chain/bank slugs'
    );
    assert.match(
      desc400,
      /query parameter/i,
      '400 must cover invalid query parameters'
    );
    assert.match(
      desc400,
      /8,192/,
      '400 must document the 8,192 character URL limit'
    );
    assert.match(
      desc400,
      /64/,
      '400 must document the 64 query parameter limit'
    );
    assert.match(
      desc400,
      /protocol-relative/i,
      '400 must cover protocol-relative URLs'
    );
    assert.match(
      desc400,
      /http:.*https:/i,
      '400 must cover non-http:/https: schemes'
    );
    assert.match(
      desc400,
      /control characters/i,
      '400 must cover control characters'
    );
    assert.match(
      desc400,
      /lone UTF-16 surrogates/i,
      '400 must cover lone UTF-16 surrogates'
    );
    assert.match(
      desc400,
      /"INVALID_QUERY"/,
      '400 must document code: "INVALID_QUERY"'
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

    const resp404 = assertPublicNoStoreApiError(
      branchesGet.responses?.['404'],
      'GET /api/v1/rate/chains/{slug}/branches 404'
    );
    assert.match(
      resp404.description ?? '',
      /"NOT_FOUND"/,
      '404 must document code: "NOT_FOUND"'
    );

    const resp500 = assertPublicNoStoreApiError(
      branchesGet.responses?.['500'],
      'GET /api/v1/rate/chains/{slug}/branches 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      '500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      branchesGet.responses?.['503'],
      'GET /api/v1/rate/chains/{slug}/branches 503'
    );
    const desc503 = resp503.description ?? '';
    assert.match(
      desc503,
      /temporarily unavailable/i,
      '503 must describe temporary unavailability'
    );
    assert.match(
      desc503,
      /chain or branch data/i,
      '503 must mention upstream chain or branch data outage'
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

  it('matches live chains/[slug]/branches route and handler contracts on disk and at runtime', async () => {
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
      'chains',
      '[slug]',
      'branches',
      'route.ts'
    );
    const handlerPath = join(testDir, '..', 'chain-branches-api.ts');

    const routeSrc = readFileSync(routePath, 'utf8');
    const handlerSrc = readFileSync(handlerPath, 'utf8');

    for (const [label, src] of [
      ['chains/[slug]/branches/route.ts', routeSrc],
      ['chain-branches-api.ts', handlerSrc],
    ] as const) {
      assert.ok(
        src.includes('MAX_SLUG_INPUT_LENGTH = 512'),
        `${label} must enforce MAX_SLUG_INPUT_LENGTH = 512`
      );
      assert.ok(
        src.includes('MAX_REQUEST_URL_LENGTH = 8_192') &&
          src.includes('MAX_QUERY_PARAMS = 64'),
        `${label} must enforce 8,192 char URL and 64 query param bounds`
      );
      assert.ok(
        src.includes("'INVALID_QUERY'") && src.includes('status: 400'),
        `${label} must emit HTTP 400 with code INVALID_QUERY`
      );
      assert.ok(
        src.includes("'Chain branches are temporarily unavailable'") &&
          src.includes("'SERVICE_UNAVAILABLE'") &&
          src.includes('status: 503'),
        `${label} must emit HTTP 503 with code SERVICE_UNAVAILABLE`
      );
      assert.ok(
        src.includes("'Cache-Control': 'no-store'") &&
          src.includes("'X-Content-Type-Options': 'nosniff'"),
        `${label} must emit no-store and nosniff on error responses`
      );
    }

    // 1. Oversized (> 512 chars) and invalid slugs return 400 INVALID_QUERY
    const invalidSlugs = ['a'.repeat(513), '__proto__', '../bad', ''];
    for (const badSlug of invalidSlugs) {
      const res = await chainBranchesRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
        ),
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
      assert.equal(body.error, 'Invalid chain slug');
      assert.equal(body.code, 'INVALID_QUERY');
    }

    // 2. Oversized, protocol-relative, non-http(s), control-char, lone-surrogate, and malformed URLs return 400 INVALID_QUERY
    const invalidUrlRequests: NextRequest[] = [
      {
        url: '//evil.example/api/v1/rate/chains/highlands-coffee/branches',
      } as NextRequest,
      {
        url: 'ftp://rate.vn/api/v1/rate/chains/highlands-coffee/branches',
      } as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?pad=${'x'.repeat(8_200)}`,
      } as NextRequest,
      {
        url: `https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?${Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&')}`,
      } as NextRequest,
      {
        url: 'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?sort=rating_desc\u0007',
      } as NextRequest,
      {
        url: 'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?province=\uD800',
      } as NextRequest,
      {
        url: 'http://[invalid-host/api/v1/rate/chains/highlands-coffee/branches',
      } as NextRequest,
    ];
    for (const req of invalidUrlRequests) {
      const res = await chainBranchesRoute.GET(req, {
        params: Promise.resolve({ slug: 'highlands-coffee' }),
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
      assert.equal(body.error, 'Invalid request URL');
      assert.equal(body.code, 'INVALID_QUERY');
    }

    // 3. Invalid query parameter returns 400 INVALID_QUERY
    const badQueryRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?limit=999'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => null,
      }
    );
    assert.equal(badQueryRes.status, 400);
    assert.equal(badQueryRes.headers.get('cache-control'), 'no-store');
    assert.equal(badQueryRes.headers.get('x-content-type-options'), 'nosniff');
    const badQueryBody = (await badQueryRes.json()) as {
      ok?: unknown;
      code?: unknown;
    };
    assert.equal(badQueryBody.ok, false);
    assert.equal(badQueryBody.code, 'INVALID_QUERY');

    // 4. Unknown chain returns 404 NOT_FOUND
    const notFoundRes = await handleChainBranchesGet(
      new Request('https://rate.vn/api/v1/rate/chains/unknown-chain/branches'),
      { params: Promise.resolve({ slug: 'unknown-chain' }) },
      {
        resolveChain: async () => null,
      }
    );
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');
    assert.equal(notFoundRes.headers.get('x-content-type-options'), 'nosniff');
    const notFoundBody = (await notFoundRes.json()) as {
      ok?: unknown;
      code?: unknown;
    };
    assert.equal(notFoundBody.ok, false);
    assert.equal(notFoundBody.code, 'NOT_FOUND');

    // 5. Upstream outage returns 503 SERVICE_UNAVAILABLE
    const outageRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => {
          throw new RateDataUnavailableError('chain branches', {
            message: 'upstream schema cache unavailable',
          });
        },
      }
    );
    assert.equal(outageRes.status, 503);
    assert.equal(outageRes.headers.get('cache-control'), 'no-store');
    assert.equal(outageRes.headers.get('x-content-type-options'), 'nosniff');
    const outageBody = (await outageRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
    };
    assert.equal(outageBody.ok, false);
    assert.equal(
      outageBody.error,
      'Chain branches are temporarily unavailable'
    );
    assert.equal(outageBody.code, 'SERVICE_UNAVAILABLE');

    // 6. Unexpected error returns 500 without a fabricated code
    const unexpectedRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => {
          throw new Error('boom');
        },
      }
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
    assert.equal(unexpectedBody.error, 'Failed to load chain branches');
    assert.equal(unexpectedBody.code, undefined);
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
      livePaths['/api/v1/rate/chains/{slug}/branches']?.get,
      directPaths['/api/v1/rate/chains/{slug}/branches']?.get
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
