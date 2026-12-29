/**
 * Regression suite for DOS/Rate#5871 (Wave 186):
 * Synchronizes the OpenAPI 3.1.0 specification in apps/web/src/server/rate/openapi.ts
 * (and live /api/v1/rate/openapi + /api/v1/rate/openapi.json endpoints) for
 * GET /api/v1/rate/places/{id}/google-photos with the Wave 185 hardened route
 * (PR #5866: place-google-photos-api.ts and places/[id]/google-photos/route.ts):
 * - Fail-fast URL/query bounds (<= 8,192 chars, <= 64 query params, http:/https:,
 *   rejecting protocol-relative //, backslash /\/\, ASCII control chars, and raw
 *   UTF-16 lone surrogates) returning 400 ApiError (code: "INVALID_QUERY") before
 *   charging the 12/min rate limiter.
 * - Cache-Control: private, no-store, max-age=0 and X-Content-Type-Options: nosniff
 *   across all 200, 400, 404, and 429 responses.
 * - Strict 404 schema { error: "Not found" } with no fabricated code: "NOT_FOUND"
 *   or ok: false.
 * - Exact 429 ApiError (code: "RATE_LIMIT_EXCEEDED") headers: Cache-Control,
 *   X-Content-Type-Options, Retry-After (60), RateLimit-Limit (12),
 *   RateLimit-Remaining (0), RateLimit-Reset (60), RateLimit-Policy (12;w=60),
 *   and Access-Control-Expose-Headers (including RateLimit-Policy).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import {
  handleGooglePhotosRequest,
  type GalleryDeps,
} from '@/server/rate/place-google-photos-api';
import * as googlePhotosRoute from '@/app/api/v1/rate/places/[id]/google-photos/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const OPENAPI_PATH = '/api/v1/rate/places/{id}/google-photos';
const PLACE_ID = '11111111-1111-4111-8111-111111111111';
const BASE_URL = `https://rate.vn/api/v1/rate/places/${PLACE_ID}/google-photos`;
const EXPECTED_CACHE_CONTROL = 'private, no-store, max-age=0';
const EXPECTED_EXPOSE_HEADERS =
  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';
const EXPECTED_STATUSES = ['200', '400', '404', '429'] as const;

interface OpenApiHeaderDoc {
  description?: string;
  schema?: { type?: string; example?: string | number };
}

interface OpenApiJsonSchemaDoc {
  $ref?: string;
  type?: string | string[];
  format?: string;
  required?: string[];
  example?: string | number | boolean;
  properties?: Record<string, OpenApiJsonSchemaDoc>;
  items?: OpenApiJsonSchemaDoc;
}

interface OpenApiResponseDoc {
  description?: string;
  headers?: Record<string, OpenApiHeaderDoc>;
  content?: Record<string, { schema?: OpenApiJsonSchemaDoc }>;
}

interface OpenApiOperationDoc {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: Array<{
    name?: string;
    in?: string;
    required?: boolean;
    description?: string;
    schema?: {
      type?: string;
      format?: string;
      enum?: string[];
      default?: string;
    };
  }>;
  responses?: Record<string, OpenApiResponseDoc>;
}

interface OpenApiSpecShape {
  openapi?: string;
  paths?: Record<string, { get?: OpenApiOperationDoc }>;
}

function assertCleanCopyStrings(value: unknown, trail: string): void {
  if (typeof value === 'string') {
    assert.equal(
      EM_EN_DASH_RE.test(value),
      false,
      `${trail} must not contain Unicode em/en-dashes`
    );
    assert.equal(
      TEN_POINT_RE.test(value),
      false,
      `${trail} must not contain /10 or thang 10 rating copy`
    );
    assert.equal(
      LONE_SURROGATE_RE.test(value),
      false,
      `${trail} must not contain raw UTF-16 lone surrogates`
    );
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertCleanCopyStrings(value[i], `${trail}[${i}]`);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assertCleanCopyStrings(k, `${trail}.<key:${k}>`);
      assertCleanCopyStrings(v, `${trail}.${k}`);
    }
  }
}

function assertNoStoreAndNosniffHeaders(
  headers: Record<string, OpenApiHeaderDoc> | undefined,
  label: string,
  omitRateLimitPolicy = true
): void {
  assert.ok(headers, `${label}: headers must be defined`);
  assert.equal(
    headers['Cache-Control']?.schema?.example,
    EXPECTED_CACHE_CONTROL,
    `${label}: Cache-Control example must be ${EXPECTED_CACHE_CONTROL}`
  );
  assert.equal(
    headers['X-Content-Type-Options']?.schema?.example,
    'nosniff',
    `${label}: X-Content-Type-Options example must be nosniff`
  );
  if (omitRateLimitPolicy) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(headers, 'RateLimit-Policy'),
      false,
      `${label}: RateLimit-Policy must be omitted`
    );
  }
}

function assertGooglePhotosOpenApiContract(
  op: OpenApiOperationDoc | undefined,
  sourceLabel: string
): void {
  assert.ok(op, `${sourceLabel}: GET ${OPENAPI_PATH} must exist`);
  assert.equal(op.operationId, 'getPlaceGooglePhotos');

  // Parameters stay aligned with route.ts and place-google-photos-api.ts
  const idParam = op.parameters?.find((p) => p.name === 'id');
  assert.ok(idParam, `${sourceLabel}: id path parameter must exist`);
  assert.equal(idParam.in, 'path');
  assert.equal(idParam.required, true);
  assert.equal(idParam.schema?.type, 'string');
  assert.equal(idParam.schema?.format, 'uuid');

  const skipParam = op.parameters?.find((p) => p.name === 'skip');
  assert.ok(skipParam, `${sourceLabel}: skip query parameter must exist`);
  assert.equal(skipParam.in, 'query');
  assert.equal(skipParam.required, false);
  assert.deepEqual(skipParam.schema?.enum, ['0', '1']);
  assert.equal(skipParam.schema?.default, '0');

  // Operation description documents fail-fast bounds, nosniff, private no-store,
  // 404 body shape, and 429 headers (including RateLimit-Policy: 12;w=60).
  const desc = op.description ?? '';
  assert.match(desc, /8,192/, `${sourceLabel}: description mentions 8,192`);
  assert.match(desc, /64/, `${sourceLabel}: description mentions 64 params`);
  assert.match(desc, /http:/, `${sourceLabel}: description mentions http:`);
  assert.match(desc, /https:/, `${sourceLabel}: description mentions https:`);
  assert.match(
    desc,
    /protocol-relative/i,
    `${sourceLabel}: description mentions protocol-relative`
  );
  assert.ok(
    desc.includes('//'),
    `${sourceLabel}: description mentions // protocol-relative prefix`
  );
  assert.match(
    desc,
    /backslash/i,
    `${sourceLabel}: description mentions backslash`
  );
  assert.ok(
    desc.includes('/\\') && desc.includes('\\'),
    `${sourceLabel}: description mentions /\\ and \\ backslash prefixes`
  );
  assert.match(
    desc,
    /control char/i,
    `${sourceLabel}: description mentions control chars`
  );
  assert.match(
    desc,
    /lone surrogate/i,
    `${sourceLabel}: description mentions lone surrogates`
  );
  assert.match(
    desc,
    /before charging/i,
    `${sourceLabel}: description mentions fail-fast before charging limiter`
  );
  assert.match(
    desc,
    /12\/min/i,
    `${sourceLabel}: description mentions 12/min rate limiter`
  );
  assert.match(
    desc,
    /INVALID_QUERY/,
    `${sourceLabel}: description mentions INVALID_QUERY`
  );
  assert.match(
    desc,
    /X-Content-Type-Options:\s*nosniff/,
    `${sourceLabel}: description mentions X-Content-Type-Options: nosniff`
  );
  assert.match(
    desc,
    /Cache-Control:\s*private, no-store, max-age=0/,
    `${sourceLabel}: description mentions Cache-Control: private, no-store, max-age=0`
  );
  assert.match(
    desc,
    /Not found/,
    `${sourceLabel}: description mentions 404 Not found body`
  );
  assert.doesNotMatch(
    desc,
    /NOT_FOUND/,
    `${sourceLabel}: description must not mention fabricated code NOT_FOUND`
  );
  assert.match(
    desc,
    /RATE_LIMIT_EXCEEDED/,
    `${sourceLabel}: description mentions RATE_LIMIT_EXCEEDED`
  );
  assert.match(
    desc,
    /Access-Control-Expose-Headers/,
    `${sourceLabel}: description mentions Access-Control-Expose-Headers`
  );
  assert.match(
    desc,
    /RateLimit-Policy:\s*12;w=60/,
    `${sourceLabel}: description documents RateLimit-Policy: 12;w=60`
  );

  // Exact documented response codes
  const responses = op.responses ?? {};
  assert.deepEqual(
    Object.keys(responses).sort(),
    [...EXPECTED_STATUSES],
    `${sourceLabel}: documented status codes must be exactly 200, 400, 404, 429`
  );

  // 200 response contract
  const resp200 = responses['200'];
  assert.ok(resp200, `${sourceLabel}: 200 response must exist`);
  assertNoStoreAndNosniffHeaders(resp200.headers, `${sourceLabel} 200`);
  assert.deepEqual(Object.keys(resp200.headers ?? {}).sort(), [
    'Cache-Control',
    'X-Content-Type-Options',
  ]);
  const schema200 = resp200.content?.['application/json']?.schema;
  assert.equal(schema200?.type, 'object');
  assert.deepEqual(schema200?.required, ['photos', 'mapsUri']);
  assert.equal(schema200?.properties?.photos?.type, 'array');
  assert.deepEqual(schema200?.properties?.mapsUri?.type, ['string', 'null']);
  assert.deepEqual(schema200?.properties?.photos?.items?.required, [
    'uri',
    'attributions',
  ]);

  // 400 response contract (ApiError with INVALID_QUERY)
  const resp400 = responses['400'];
  assert.ok(resp400, `${sourceLabel}: 400 response must exist`);
  assert.match(
    resp400.description ?? '',
    /INVALID_QUERY/,
    `${sourceLabel} 400: description must mention INVALID_QUERY`
  );
  assert.match(
    resp400.description ?? '',
    /8,192/,
    `${sourceLabel} 400: description must mention 8,192 char limit`
  );
  assert.match(
    resp400.description ?? '',
    /64/,
    `${sourceLabel} 400: description must mention 64 param limit`
  );
  assertNoStoreAndNosniffHeaders(resp400.headers, `${sourceLabel} 400`);
  assert.deepEqual(Object.keys(resp400.headers ?? {}).sort(), [
    'Cache-Control',
    'X-Content-Type-Options',
  ]);
  assert.equal(
    resp400.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError',
    `${sourceLabel} 400: schema must reference ApiError`
  );

  // 404 response contract: exact { error: "Not found" } schema (no ApiError,
  // no fabricated code: "NOT_FOUND" or ok: false)
  const resp404 = responses['404'];
  assert.ok(resp404, `${sourceLabel}: 404 response must exist`);
  assert.doesNotMatch(
    resp404.description ?? '',
    /NOT_FOUND|ok:\s*false/i,
    `${sourceLabel} 404: description must not fabricate NOT_FOUND or ok: false`
  );
  assertNoStoreAndNosniffHeaders(resp404.headers, `${sourceLabel} 404`);
  assert.deepEqual(Object.keys(resp404.headers ?? {}).sort(), [
    'Cache-Control',
    'X-Content-Type-Options',
  ]);
  const schema404 = resp404.content?.['application/json']?.schema;
  assert.equal(
    schema404?.$ref,
    undefined,
    `${sourceLabel} 404: must not reference ApiError`
  );
  assert.deepEqual(
    schema404,
    {
      type: 'object',
      required: ['error'],
      properties: {
        error: { type: 'string', example: 'Not found' },
      },
    },
    `${sourceLabel} 404: schema must match live { error: "Not found" } exactly`
  );

  // 429 response contract (ApiError with RATE_LIMIT_EXCEEDED + exact live headers)
  const resp429 = responses['429'];
  assert.ok(resp429, `${sourceLabel}: 429 response must exist`);
  assert.match(
    resp429.description ?? '',
    /RATE_LIMIT_EXCEEDED/,
    `${sourceLabel} 429: description must mention RATE_LIMIT_EXCEEDED`
  );
  assert.match(
    resp429.description ?? '',
    /RateLimit-Policy:\s*12;w=60/,
    `${sourceLabel} 429: description must document RateLimit-Policy: 12;w=60`
  );
  assertNoStoreAndNosniffHeaders(resp429.headers, `${sourceLabel} 429`, false);
  assert.deepEqual(
    Object.keys(resp429.headers ?? {}).sort(),
    [
      'Access-Control-Expose-Headers',
      'Cache-Control',
      'RateLimit-Limit',
      'RateLimit-Policy',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'Retry-After',
      'X-Content-Type-Options',
    ],
    `${sourceLabel} 429: header set must match live route exactly (including RateLimit-Policy)`
  );
  assert.equal(resp429.headers?.['Retry-After']?.schema?.type, 'integer');
  assert.equal(resp429.headers?.['Retry-After']?.schema?.example, 60);
  assert.equal(resp429.headers?.['RateLimit-Limit']?.schema?.type, 'integer');
  assert.equal(resp429.headers?.['RateLimit-Limit']?.schema?.example, 12);
  assert.equal(
    resp429.headers?.['RateLimit-Remaining']?.schema?.type,
    'integer'
  );
  assert.equal(resp429.headers?.['RateLimit-Remaining']?.schema?.example, 0);
  assert.equal(resp429.headers?.['RateLimit-Reset']?.schema?.type, 'integer');
  assert.equal(resp429.headers?.['RateLimit-Reset']?.schema?.example, 60);
  assert.equal(resp429.headers?.['RateLimit-Policy']?.schema?.type, 'string');
  assert.equal(
    resp429.headers?.['RateLimit-Policy']?.schema?.example,
    '12;w=60'
  );
  assert.equal(
    resp429.headers?.['Access-Control-Expose-Headers']?.schema?.type,
    'string'
  );
  assert.equal(
    resp429.headers?.['Access-Control-Expose-Headers']?.schema?.example,
    EXPECTED_EXPOSE_HEADERS
  );
  assert.equal(
    resp429.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError',
    `${sourceLabel} 429: schema must reference ApiError`
  );

  // Copy hygiene: zero em/en-dashes, zero /10 copy, zero lone surrogates
  assertCleanCopyStrings(op, `${sourceLabel} ${OPENAPI_PATH}`);
}

describe('Wave 186: OpenAPI parity for GET /api/v1/rate/places/{id}/google-photos (DOS/Rate#5871)', () => {
  it('matches all Wave 185 hardened contracts in buildRateOpenApiSpec, /openapi, and /openapi.json', async () => {
    const builtSpec = buildRateOpenApiSpec(
      'https://rate.vn'
    ) as unknown as OpenApiSpecShape;
    assertGooglePhotosOpenApiContract(
      builtSpec.paths?.[OPENAPI_PATH]?.get,
      'buildRateOpenApiSpec'
    );

    const openapiRes = await openapiRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/openapi')
    );
    assert.equal(openapiRes.status, 200);
    const liveOpenApiSpec = (await openapiRes.json()) as OpenApiSpecShape;
    assertGooglePhotosOpenApiContract(
      liveOpenApiSpec.paths?.[OPENAPI_PATH]?.get,
      '/api/v1/rate/openapi'
    );

    const openapiJsonRes = await openapiJsonRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
    );
    assert.equal(openapiJsonRes.status, 200);
    const liveOpenApiJsonSpec =
      (await openapiJsonRes.json()) as OpenApiSpecShape;
    assertGooglePhotosOpenApiContract(
      liveOpenApiJsonSpec.paths?.[OPENAPI_PATH]?.get,
      '/api/v1/rate/openapi.json'
    );

    assert.deepEqual(
      liveOpenApiSpec.paths?.[OPENAPI_PATH]?.get,
      builtSpec.paths?.[OPENAPI_PATH]?.get,
      '/api/v1/rate/openapi must preserve places/{id}/google-photos spec verbatim'
    );
    assert.deepEqual(
      liveOpenApiJsonSpec.paths?.[OPENAPI_PATH]?.get,
      builtSpec.paths?.[OPENAPI_PATH]?.get,
      '/api/v1/rate/openapi.json must preserve places/{id}/google-photos spec verbatim'
    );

    // Non-regression guard: excluding places/{id}/google-photos from default
    // PUBLIC_RATE_LIMIT_RESPONSE_HEADERS injection must not affect sibling
    // public catalog GET 200 endpoints.
    const products200Headers =
      builtSpec.paths?.['/api/v1/rate/products']?.get?.responses?.['200']
        ?.headers;
    assert.equal(
      products200Headers?.['RateLimit-Limit']?.schema?.example,
      120,
      'sibling public GET /api/v1/rate/products 200 must keep RateLimit-Limit: 120'
    );
    assert.equal(
      products200Headers?.['RateLimit-Policy']?.schema?.example,
      '120;w=60',
      'sibling public GET /api/v1/rate/products 200 must keep RateLimit-Policy: 120;w=60'
    );
  });

  it('enforces live handleGooglePhotosRequest and route.ts parity across 200, 400, 404, and 429', async () => {
    const spec = buildRateOpenApiSpec(
      'https://rate.vn'
    ) as unknown as OpenApiSpecShape;
    const responses = spec.paths?.[OPENAPI_PATH]?.get?.responses ?? {};

    await withQuietConsole(async () => {
      // 1. Live 200 response parity (populated gallery + empty fail-open)
      const okDeps: GalleryDeps = {
        allow: () => true,
        checkRateLimit: () => ({
          allowed: true,
          limit: 12,
          remaining: 11,
          resetSeconds: 60,
        }),
        loadPlace: async () => ({
          googlePlaceId: 'ChIJ_wave186_test_place',
          storedPhotoCount: 0,
          approvedPhotoCount: 0,
        }),
        fetchPhotos: async () => ({
          photos: [
            {
              uri: 'https://places.googleapis.com/v1/places/test/photos/1/media',
              width: 1200,
              height: 800,
              attributions: [
                {
                  name: 'Google Contributor',
                  url: 'https://maps.google.com/maps/contrib/123',
                },
              ],
            },
          ],
          mapsUri:
            'https://www.google.com/maps/search/?api=1&query_place_id=ChIJ_wave186_test_place',
        }),
      };

      const res200 = await handleGooglePhotosRequest(
        new Request(`${BASE_URL}?skip=1`),
        PLACE_ID,
        okDeps
      );
      assert.equal(res200.status, 200);
      assert.equal(
        res200.headers.get('cache-control'),
        responses['200']?.headers?.['Cache-Control']?.schema?.example
      );
      assert.equal(
        res200.headers.get('x-content-type-options'),
        responses['200']?.headers?.['X-Content-Type-Options']?.schema?.example
      );
      assert.equal(res200.headers.get('ratelimit-limit'), null);
      assert.equal(res200.headers.get('ratelimit-remaining'), null);
      assert.equal(res200.headers.get('ratelimit-reset'), null);
      assert.equal(res200.headers.get('ratelimit-policy'), null);
      const body200 = (await res200.json()) as {
        photos: Array<{
          uri: string;
          width: number | null;
          height: number | null;
          attributions: Array<{ name: string; url: string | null }>;
        }>;
        mapsUri: string | null;
      };
      assert.deepEqual(Object.keys(body200).sort(), ['mapsUri', 'photos']);
      assert.equal(body200.photos.length, 1);
      assert.equal(typeof body200.photos[0]?.uri, 'string');
      assert.equal(body200.photos[0]?.width, 1200);
      assert.equal(body200.photos[0]?.height, 800);
      assert.equal(
        body200.photos[0]?.attributions[0]?.name,
        'Google Contributor'
      );
      assert.equal(typeof body200.mapsUri, 'string');

      // Empty fail-open 200 parity when loadPlace throws
      const failOpenRes200 = await handleGooglePhotosRequest(
        new Request(BASE_URL),
        PLACE_ID,
        {
          allow: () => true,
          checkRateLimit: () => ({
            allowed: true,
            limit: 12,
            remaining: 11,
            resetSeconds: 60,
          }),
          loadPlace: async () => {
            throw new Error('simulated upstream DB outage');
          },
          fetchPhotos: async () => null,
        }
      );
      assert.equal(failOpenRes200.status, 200);
      assert.equal(
        failOpenRes200.headers.get('cache-control'),
        responses['200']?.headers?.['Cache-Control']?.schema?.example
      );
      assert.equal(
        failOpenRes200.headers.get('x-content-type-options'),
        responses['200']?.headers?.['X-Content-Type-Options']?.schema?.example
      );
      assert.equal(failOpenRes200.headers.get('ratelimit-limit'), null);
      assert.equal(failOpenRes200.headers.get('ratelimit-policy'), null);
      const failOpenBody = (await failOpenRes200.json()) as Record<
        string,
        unknown
      >;
      assert.deepEqual(failOpenBody, { photos: [], mapsUri: null });

      // 2. Live 400 INVALID_QUERY fail-fast parity across all documented URL/query bounds
      let limiterCallsOnInvalidUrl = 0;
      const failFastDeps: GalleryDeps = {
        allow: () => {
          limiterCallsOnInvalidUrl += 1;
          return true;
        },
        checkRateLimit: () => {
          limiterCallsOnInvalidUrl += 1;
          return { allowed: true, limit: 12, remaining: 11, resetSeconds: 60 };
        },
        loadPlace: async () => {
          throw new Error('loadPlace must not run on invalid URL');
        },
        fetchPhotos: async () => {
          throw new Error('fetchPhotos must not run on invalid URL');
        },
      };

      const tooManyParams = Array.from(
        { length: 65 },
        (_, idx) => `p${idx}=1`
      ).join('&');
      const invalidRequests: Array<{ label: string; request: unknown }> = [
        {
          label: 'URL exceeding 8,192 chars',
          request: {
            url: `${BASE_URL}?pad=${'a'.repeat(8_200)}`,
            headers: new Headers(),
          },
        },
        {
          label: 'more than 64 query params',
          request: {
            url: `${BASE_URL}?${tooManyParams}`,
            headers: new Headers(),
          },
        },
        {
          label: 'non-http(s) scheme',
          request: {
            url: `ftp://rate.vn/api/v1/rate/places/${PLACE_ID}/google-photos`,
            headers: new Headers(),
          },
        },
        {
          label: 'protocol-relative // prefix',
          request: {
            url: `//evil.example/api/v1/rate/places/${PLACE_ID}/google-photos`,
            headers: new Headers(),
          },
        },
        {
          label: 'backslash /\\ prefix',
          request: {
            url: `/\\evil.example/api/v1/rate/places/${PLACE_ID}/google-photos`,
            headers: new Headers(),
          },
        },
        {
          label: 'leading backslash \\ prefix',
          request: {
            url: `\\evil.example/api/v1/rate/places/${PLACE_ID}/google-photos`,
            headers: new Headers(),
          },
        },
        {
          label: 'ASCII control character',
          request: {
            url: `${BASE_URL}?skip=0\u0007`,
            headers: new Headers(),
          },
        },
        {
          label: 'raw UTF-16 lone surrogate',
          request: {
            url: `${BASE_URL}?skip=\uD800`,
            headers: new Headers(),
          },
        },
      ];

      for (const { label, request } of invalidRequests) {
        const res400 = await handleGooglePhotosRequest(
          request as Request,
          PLACE_ID,
          failFastDeps
        );
        assert.equal(res400.status, 400, `Expected 400 for ${label}`);
        assert.equal(
          res400.headers.get('cache-control'),
          responses['400']?.headers?.['Cache-Control']?.schema?.example,
          `400 Cache-Control parity for ${label}`
        );
        assert.equal(
          res400.headers.get('x-content-type-options'),
          responses['400']?.headers?.['X-Content-Type-Options']?.schema
            ?.example,
          `400 nosniff parity for ${label}`
        );
        assert.equal(
          res400.headers.get('ratelimit-policy'),
          null,
          `400 must omit RateLimit-Policy for ${label}`
        );
        const body400 = (await res400.json()) as Record<string, unknown>;
        assert.equal(body400.ok, false, `400 ok=false for ${label}`);
        assert.equal(
          body400.code,
          'INVALID_QUERY',
          `400 code=INVALID_QUERY for ${label}`
        );
        assert.equal(
          typeof body400.error,
          'string',
          `400 string error for ${label}`
        );
      }
      assert.equal(
        limiterCallsOnInvalidUrl,
        0,
        'Rate limiter must never be charged on fail-fast 400 URL/query rejections'
      );

      // 3. Live 404 parity: exact { error: "Not found" } (no code, no ok)
      const notFoundDeps: GalleryDeps = {
        allow: () => true,
        checkRateLimit: () => ({
          allowed: true,
          limit: 12,
          remaining: 11,
          resetSeconds: 60,
        }),
        loadPlace: async () => null,
        fetchPhotos: async () => null,
      };
      const notFoundResponses = [
        {
          label: 'invalid UUID',
          res: await handleGooglePhotosRequest(
            new Request(BASE_URL),
            'not-a-uuid',
            notFoundDeps
          ),
        },
        {
          label: 'unpublished or missing place',
          res: await handleGooglePhotosRequest(
            new Request(BASE_URL),
            PLACE_ID,
            notFoundDeps
          ),
        },
        {
          label: 'route.ts malformed context',
          res: await googlePhotosRoute.GET(
            new Request(BASE_URL),
            null as unknown as { params: Promise<{ id: string }> }
          ),
        },
      ];

      const expected404Example =
        responses['404']?.content?.['application/json']?.schema?.properties
          ?.error?.example;
      for (const { label, res } of notFoundResponses) {
        assert.equal(res.status, 404, `Expected 404 for ${label}`);
        assert.equal(
          res.headers.get('cache-control'),
          responses['404']?.headers?.['Cache-Control']?.schema?.example,
          `404 Cache-Control parity for ${label}`
        );
        assert.equal(
          res.headers.get('x-content-type-options'),
          responses['404']?.headers?.['X-Content-Type-Options']?.schema
            ?.example,
          `404 nosniff parity for ${label}`
        );
        assert.equal(
          res.headers.get('ratelimit-policy'),
          null,
          `404 must omit RateLimit-Policy for ${label}`
        );
        const body404 = (await res.json()) as Record<string, unknown>;
        assert.deepEqual(
          Object.keys(body404),
          ['error'],
          `404 body keys must be strictly ["error"] for ${label}`
        );
        assert.equal(
          body404.error,
          expected404Example,
          `404 body error must equal documented example for ${label}`
        );
        assert.equal(
          'code' in body404,
          false,
          `404 must not set code for ${label}`
        );
        assert.equal(
          'ok' in body404,
          false,
          `404 must not set ok for ${label}`
        );
      }

      // 4. Live 429 parity via real 12/min BoundedSlidingWindowRateLimiter
      const limiter = new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 12,
        maxBuckets: 100,
      });
      const rateLimitDeps: GalleryDeps = {
        allow: (key) => limiter.allow(key),
        checkRateLimit: (key) => limiter.check(key),
        loadPlace: async () => null,
        fetchPhotos: async () => null,
      };
      let res429: Response | null = null;
      for (let i = 0; i < 13; i += 1) {
        const res = await handleGooglePhotosRequest(
          new Request(BASE_URL, {
            headers: { 'x-forwarded-for': '198.51.186.42' },
          }),
          PLACE_ID,
          rateLimitDeps
        );
        if (res.status === 429) {
          res429 = res;
          break;
        }
      }
      assert.ok(res429, 'Expected 429 on 13th request within 60s window');
      assert.equal(
        res429.headers.get('cache-control'),
        responses['429']?.headers?.['Cache-Control']?.schema?.example
      );
      assert.equal(
        res429.headers.get('x-content-type-options'),
        responses['429']?.headers?.['X-Content-Type-Options']?.schema?.example
      );
      assert.equal(
        res429.headers.get('ratelimit-limit'),
        String(responses['429']?.headers?.['RateLimit-Limit']?.schema?.example)
      );
      assert.equal(
        res429.headers.get('ratelimit-remaining'),
        String(
          responses['429']?.headers?.['RateLimit-Remaining']?.schema?.example
        )
      );
      const retryAfter = Number(res429.headers.get('retry-after'));
      const rateLimitReset = Number(res429.headers.get('ratelimit-reset'));
      assert.ok(
        Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60,
        `429 Retry-After must be a positive integer <= 60, got ${retryAfter}`
      );
      assert.equal(
        rateLimitReset,
        retryAfter,
        '429 RateLimit-Reset must match Retry-After'
      );
      assert.equal(
        res429.headers.get('access-control-expose-headers'),
        responses['429']?.headers?.['Access-Control-Expose-Headers']?.schema
          ?.example
      );
      assert.equal(
        res429.headers.get('ratelimit-policy'),
        responses['429']?.headers?.['RateLimit-Policy']?.schema?.example,
        '429 must emit RateLimit-Policy: 12;w=60 matching OpenAPI'
      );
      // Mid-window 429 (resetSeconds shrunk to 35) must still emit fixed 12;w=60 policy
      const midWindow429 = await handleGooglePhotosRequest(
        new Request(BASE_URL, {
          headers: { 'x-forwarded-for': '198.51.186.43' },
        }),
        PLACE_ID,
        {
          allow: () => false,
          checkRateLimit: () => ({
            allowed: false,
            limit: 12,
            remaining: 0,
            resetSeconds: 35,
          }),
          loadPlace: async () => null,
          fetchPhotos: async () => null,
        }
      );
      assert.equal(midWindow429.status, 429);
      assert.equal(midWindow429.headers.get('retry-after'), '35');
      assert.equal(midWindow429.headers.get('ratelimit-reset'), '35');
      assert.equal(
        midWindow429.headers.get('ratelimit-policy'),
        responses['429']?.headers?.['RateLimit-Policy']?.schema?.example,
        'mid-window 429 must keep fixed RateLimit-Policy: 12;w=60'
      );
      assert.equal(
        midWindow429.headers.get('access-control-expose-headers'),
        responses['429']?.headers?.['Access-Control-Expose-Headers']?.schema
          ?.example
      );
      const body429 = (await res429.json()) as Record<string, unknown>;
      assert.equal(body429.ok, false);
      assert.equal(body429.code, 'RATE_LIMIT_EXCEEDED');
      assert.match(String(body429.error), /12 gallery opens per minute/i);
    });
  });
});
