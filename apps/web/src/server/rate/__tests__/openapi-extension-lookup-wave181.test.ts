/**
 * Regression suite for DOS/Rate#5806 (Wave 181):
 * Synchronizes OpenAPI 3.1 error response contracts and locale parameter bounds
 * for GET /api/v1/rate/extension/lookup with the Wave 180 hardened route
 * handler (DOS/Rate#5802):
 * - Documents maxLength: 64 on DISPLAY_LOCALE_PARAM (locale query parameter).
 * - Documents HTTP 400 covering both missing lookup parameters (url, title, or
 *   externalId, returning capabilities) and invalid, oversized, or malformed
 *   request URLs (over 8,192 characters, over 64 query parameters,
 *   protocol-relative, non-http:/https: scheme, ASCII control characters, or
 *   raw UTF-16 lone surrogates; code: "INVALID_QUERY", Cache-Control: no-store,
 *   X-Content-Type-Options: nosniff).
 * - Documents HTTP 503 (code: "SERVICE_UNAVAILABLE") for temporary upstream
 *   catalog/lookup outages with Cache-Control: no-store and
 *   X-Content-Type-Options: nosniff semantics via publicNoStoreErrorResponse.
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
import { RateDataUnavailableError } from '@/lib/rate-api';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import * as extensionLookupRoute from '@/app/api/v1/rate/extension/lookup/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const BASE_URL = 'https://rate.vn/api/v1/rate/extension/lookup';
const EXPECTED_EXTENSION_LOOKUP_STATUSES = [
  '200',
  '400',
  '429',
  '500',
  '503',
] as const;

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.100.${(ipSeq % 200) + 10}`;
}

interface OpenApiParameterShape {
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: {
    type?: string;
    enum?: string[];
    default?: string | number | boolean;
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

async function withStubbedExtensionLookupRoute(
  serverRateOverrides: Record<string, unknown>,
  fn: (route: typeof extensionLookupRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('@/app/api/v1/rate/extension/lookup/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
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
    if (req === '@/server/rate') {
      return { ...realServerRate, ...serverRateOverrides };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof extensionLookupRoute;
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

describe('Wave 181 OpenAPI extension/lookup 400 and 503 parity (DOS/Rate#5806)', () => {
  it('documents locale maxLength 64 and 200, 400, 429, 500, 503 with Cache-Control and ApiError refs', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const lookupGet = paths['/api/v1/rate/extension/lookup']?.get;
    assert.ok(
      lookupGet,
      'GET /api/v1/rate/extension/lookup must exist in OpenAPI spec'
    );

    const localeParam = lookupGet.parameters?.find((p) => p.name === 'locale');
    assert.ok(localeParam, 'locale query parameter must be documented');
    assert.equal(localeParam.in, 'query');
    assert.notEqual(localeParam.required, true);
    assert.equal(localeParam.schema?.type, 'string');
    assert.deepEqual(localeParam.schema?.enum, ['vi', 'en']);
    assert.equal(localeParam.schema?.default, 'vi');
    assert.equal(
      localeParam.schema?.maxLength,
      64,
      'locale query parameter must document maxLength: 64'
    );
    assert.match(
      localeParam.description ?? '',
      /\b64\b/,
      'locale parameter description must mention the 64-character bound'
    );
    assert.equal(
      EM_EN_DASH_RE.test(localeParam.description ?? ''),
      false,
      'locale parameter description must not contain em/en-dashes'
    );

    const statuses = Object.keys(lookupGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_EXTENSION_LOOKUP_STATUSES].sort(),
      'GET /api/v1/rate/extension/lookup response status keys must match live handler'
    );

    const resp200 = lookupGet.responses?.['200'];
    assert.equal(
      resp200?.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=30, stale-while-revalidate=120'
    );

    const resp400 = assertPublicNoStoreApiError(
      lookupGet.responses?.['400'],
      'GET /api/v1/rate/extension/lookup 400'
    );
    const desc400 = resp400.description ?? '';
    assert.match(
      desc400,
      /`url`.*`title`.*`externalId`/i,
      '400 must document missing url, title, or externalId lookup parameters'
    );
    assert.match(
      desc400,
      /capabilities/i,
      '400 must document the capabilities field returned for missing lookup parameters'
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
      '400 must cover ASCII control characters'
    );
    assert.match(
      desc400,
      /lone surrogates/i,
      '400 must cover raw UTF-16 lone surrogates'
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

    const resp429 = assertPublicNoStoreApiError(
      lookupGet.responses?.['429'],
      'GET /api/v1/rate/extension/lookup 429'
    );
    assert.match(
      resp429.description ?? '',
      /"RATE_LIMIT_EXCEEDED"/,
      '429 must document code: "RATE_LIMIT_EXCEEDED"'
    );
    assert.equal(resp429.headers?.['Retry-After']?.schema?.example, 60);
    assert.equal(resp429.headers?.['RateLimit-Limit']?.schema?.example, 60);
    assert.equal(resp429.headers?.['RateLimit-Remaining']?.schema?.example, 0);
    assert.equal(resp429.headers?.['RateLimit-Reset']?.schema?.example, 60);
    assert.equal(
      resp429.headers?.['RateLimit-Policy']?.schema?.example,
      '60;w=60'
    );

    const resp500 = assertPublicNoStoreApiError(
      lookupGet.responses?.['500'],
      'GET /api/v1/rate/extension/lookup 500'
    );
    assert.doesNotMatch(
      resp500.description ?? '',
      /\bcode:\s*"/i,
      '500 must not fabricate an unemitted error code'
    );

    const resp503 = assertPublicNoStoreApiError(
      lookupGet.responses?.['503'],
      'GET /api/v1/rate/extension/lookup 503'
    );
    const desc503 = resp503.description ?? '';
    assert.match(
      desc503,
      /temporarily unavailable/i,
      '503 must describe temporary unavailability'
    );
    assert.match(
      desc503,
      /catalog|lookup/i,
      '503 must mention upstream catalog/lookup outage'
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

  it('matches live extension/lookup route contracts on disk and at runtime', async () => {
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
      'extension',
      'lookup',
      'route.ts'
    );
    const routeSrc = readFileSync(routePath, 'utf8');

    assert.ok(
      routeSrc.includes('MAX_REQUEST_URL_LENGTH = 8_192') &&
        routeSrc.includes('MAX_QUERY_PARAMS = 64') &&
        routeSrc.includes('MAX_LOCALE_PARAM_LENGTH = 64'),
      'extension/lookup/route.ts must enforce 8,192 char URL, 64 query param, and 64 char locale bounds'
    );
    assert.ok(
      routeSrc.includes("'INVALID_QUERY'") && routeSrc.includes('status: 400'),
      'extension/lookup/route.ts must emit HTTP 400 with code INVALID_QUERY'
    );
    assert.ok(
      routeSrc.includes("'Extension lookup is temporarily unavailable'") &&
        routeSrc.includes("'SERVICE_UNAVAILABLE'") &&
        routeSrc.includes('status: 503'),
      'extension/lookup/route.ts must emit HTTP 503 with code SERVICE_UNAVAILABLE'
    );
    assert.ok(
      routeSrc.includes("'Cache-Control': 'no-store'") &&
        routeSrc.includes("'X-Content-Type-Options': 'nosniff'"),
      'extension/lookup/route.ts must emit no-store and nosniff on error responses'
    );

    // 1. Oversized (> 8,192 chars), > 64 query params, protocol-relative,
    // non-http(s), control-char, lone-surrogate, and malformed URLs return 400 INVALID_QUERY
    const invalidUrlCases: Array<{ label: string; url: string }> = [
      {
        label: 'oversized URL (> 8,192 chars)',
        url: `${BASE_URL}?title=${'x'.repeat(8_200)}`,
      },
      {
        label: 'too many query parameters (> 64)',
        url: `${BASE_URL}?${Array.from({ length: 65 }, (_, i) => `k${i}=1`).join('&')}`,
      },
      {
        label: 'protocol-relative URL',
        url: '//evil.example/api/v1/rate/extension/lookup?title=Phone',
      },
      {
        label: 'non-http:/https: scheme',
        url: 'ftp://rate.vn/api/v1/rate/extension/lookup?title=Phone',
      },
      {
        label: 'ASCII control character',
        url: `${BASE_URL}?title=Phone\u0007`,
      },
      {
        label: 'raw UTF-16 lone surrogate',
        url: `${BASE_URL}?title=Phone\uD800`,
      },
      {
        label: 'malformed URL',
        url: 'http://[invalid-host/api/v1/rate/extension/lookup?title=Phone',
      },
    ];

    for (const testCase of invalidUrlCases) {
      const req = {
        url: testCase.url,
        headers: new Headers({ 'x-forwarded-for': nextIp() }),
      } as unknown as NextRequest;
      const res = await extensionLookupRoute.GET(req);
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

    // 2. Missing lookup parameters (no url, title, or externalId) return 400 with capabilities
    const missingRes = await extensionLookupRoute.GET(
      new NextRequest(`${BASE_URL}?mode=pill`, {
        headers: { 'x-forwarded-for': nextIp() },
      })
    );
    assert.equal(missingRes.status, 400);
    assert.equal(missingRes.headers.get('cache-control'), 'no-store');
    assert.equal(missingRes.headers.get('x-content-type-options'), 'nosniff');
    const missingBody = (await missingRes.json()) as {
      ok?: unknown;
      error?: unknown;
      code?: unknown;
      capabilities?: Record<string, unknown>;
    };
    assert.equal(missingBody.ok, false);
    assert.equal(
      missingBody.error,
      'At least one of ?url=, ?title=, or ?externalId= must be provided.'
    );
    assert.equal(missingBody.code, undefined);
    assert.ok(
      missingBody.capabilities && typeof missingBody.capabilities === 'object',
      'missing-param 400 must include capabilities matrix'
    );
    assert.ok(
      Object.hasOwn(missingBody.capabilities, 'shopee'),
      'missing-param 400 capabilities must include supported platforms'
    );

    // 3. Upstream catalog/lookup outage returns 503 SERVICE_UNAVAILABLE
    await withStubbedExtensionLookupRoute(
      {
        lookupExtensionProduct: async () => {
          throw new RateDataUnavailableError('extension lookup', {
            message: 'upstream catalog read unavailable',
          });
        },
      },
      async (route) => {
        const outageRes = await route.GET(
          new NextRequest(`${BASE_URL}?title=Apple+iPhone+16&mode=pill`, {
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
          'Extension lookup is temporarily unavailable'
        );
        assert.equal(outageBody.code, 'SERVICE_UNAVAILABLE');
      }
    );

    // 4. Unexpected error returns 500 without a fabricated code
    await withStubbedExtensionLookupRoute(
      {
        lookupExtensionProduct: async () => {
          throw new Error('boom');
        },
      },
      async (route) => {
        const unexpectedRes = await route.GET(
          new NextRequest(`${BASE_URL}?title=Apple+iPhone+16&mode=pill`, {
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
          'Failed to lookup extension product'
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
      livePaths['/api/v1/rate/extension/lookup']?.get,
      directPaths['/api/v1/rate/extension/lookup']?.get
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
