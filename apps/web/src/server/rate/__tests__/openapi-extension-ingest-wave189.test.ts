/**
 * Regression suite for DOS/Rate#5918 (Wave 189):
 * Synchronizes the OpenAPI 3.1.0 specification in apps/web/src/server/rate/openapi.ts
 * (and live /api/v1/rate/openapi + /api/v1/rate/openapi.json endpoints) with Wave 188
 * PR #5908's hardened POST /api/v1/rate/extension/ingest route handler:
 * - 200: preserves existing schema properties (ok, data.{accepted, quarantinedForWorker,
 *   jobState, jobId, reason}, additionalProperties: true) + Cache-Control: no-store,
 *   X-Content-Type-Options: nosniff, RateLimit-Limit (15), RateLimit-Remaining (14),
 *   RateLimit-Reset (60), RateLimit-Policy (15;w=60), Access-Control-Expose-Headers.
 * - 400: covers both fail-fast INVALID_QUERY (before charging the 15/min limiter:
 *   <= 8,192 chars, <= 64 params, http:/https:, rejecting //, /\, \, raw/decoded ASCII
 *   control chars, raw UTF-16 lone surrogates, static uncharged policy headers) and
 *   post-limit payload schema rejections (details) with active RateLimit-* headers.
 * - 413 (PAYLOAD_TOO_LARGE): JSON payload > 32,768 bytes with no-store, nosniff,
 *   post-limit RateLimit-* headers, RateLimit-Policy: 15;w=60, and Access-Control-Expose-Headers.
 * - 429 (RATE_LIMIT_EXCEEDED): 15 signals/min per IP per server instance with Retry-After,
 *   RateLimit-Limit (15), RateLimit-Remaining (0), RateLimit-Reset (60),
 *   RateLimit-Policy (15;w=60), Access-Control-Expose-Headers including Retry-After,
 *   Cache-Control: no-store, and X-Content-Type-Options: nosniff.
 * - 500: unexpected internal error with no-store, nosniff, RateLimit-* headers,
 *   RateLimit-Policy: 15;w=60, and Access-Control-Expose-Headers.
 * - 503 (SERVICE_UNAVAILABLE): transient upstream outage with no-store, nosniff,
 *   post-limit RateLimit-* headers, RateLimit-Policy: 15;w=60, and Access-Control-Expose-Headers.
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';
import type * as extensionIngestRouteModule from '@/app/api/v1/rate/extension/ingest/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const INGEST_PATH = '/api/v1/rate/extension/ingest';
const INGEST_BASE_URL = `https://rate.vn${INGEST_PATH}`;

const EXPECTED_INGEST_STATUSES = [
  '200',
  '400',
  '413',
  '429',
  '500',
  '503',
] as const;
const EXPECTED_STANDARD_EXPOSE =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';
const EXPECTED_429_EXPOSE =
  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';

const EXPECTED_STANDARD_HEADER_NAMES = [
  'Access-Control-Expose-Headers',
  'Cache-Control',
  'RateLimit-Limit',
  'RateLimit-Policy',
  'RateLimit-Remaining',
  'RateLimit-Reset',
  'X-Content-Type-Options',
] as const;

const EXPECTED_429_HEADER_NAMES = [
  'Access-Control-Expose-Headers',
  'Cache-Control',
  'RateLimit-Limit',
  'RateLimit-Policy',
  'RateLimit-Remaining',
  'RateLimit-Reset',
  'Retry-After',
  'X-Content-Type-Options',
] as const;

interface OpenApiHeaderDoc {
  description?: string;
  schema?: { type?: string; example?: string | number };
}

interface OpenApiJsonSchemaDoc {
  $ref?: string;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, OpenApiJsonSchemaDoc>;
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
  requestBody?: {
    required?: boolean;
    content?: Record<string, { schema?: OpenApiJsonSchemaDoc }>;
  };
  responses?: Record<string, OpenApiResponseDoc>;
}

interface OpenApiSpecShape {
  openapi?: string;
  paths?: Record<
    string,
    { get?: OpenApiOperationDoc; post?: OpenApiOperationDoc }
  >;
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

function assertIngestBaseHeaders(
  headers: Record<string, OpenApiHeaderDoc> | undefined,
  expectedExpose: string,
  label: string
): void {
  assert.ok(headers, `${label}: headers must be defined`);
  assert.equal(
    headers['Cache-Control']?.schema?.example,
    'no-store',
    `${label}: Cache-Control example must be no-store`
  );
  assert.equal(
    headers['X-Content-Type-Options']?.schema?.example,
    'nosniff',
    `${label}: X-Content-Type-Options example must be nosniff`
  );
  assert.equal(
    headers['RateLimit-Policy']?.schema?.example,
    '15;w=60',
    `${label}: RateLimit-Policy example must be 15;w=60`
  );
  assert.equal(
    headers['RateLimit-Limit']?.schema?.example,
    15,
    `${label}: RateLimit-Limit example must be 15`
  );
  assert.equal(
    headers['RateLimit-Reset']?.schema?.example,
    60,
    `${label}: RateLimit-Reset example must be 60`
  );
  assert.equal(
    headers['Access-Control-Expose-Headers']?.schema?.example,
    expectedExpose,
    `${label}: Access-Control-Expose-Headers example mismatch`
  );
}

function assertExtensionIngestOpenApiContract(
  op: OpenApiOperationDoc | undefined,
  sourceLabel: string
): void {
  assert.ok(op, `${sourceLabel}: POST ${INGEST_PATH} must exist`);
  assert.equal(op.operationId, 'extensionQuarantineIngest');
  assert.equal(
    op.requestBody?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ExtensionQuarantineIngestPayload'
  );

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
  assert.ok(desc.includes('//'), `${sourceLabel}: description mentions //`);
  assert.match(
    desc,
    /backslash/i,
    `${sourceLabel}: description mentions backslash`
  );
  assert.ok(
    desc.includes('/\\') && desc.includes('\\'),
    `${sourceLabel}: description mentions /\\ and \\`
  );
  assert.match(
    desc,
    /decoded query ASCII control/i,
    `${sourceLabel}: description mentions decoded query ASCII control chars`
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
  assert.match(desc, /15\/min/i, `${sourceLabel}: description mentions 15/min`);
  assert.match(
    desc,
    /32,768/,
    `${sourceLabel}: description mentions 32,768-byte cap`
  );
  assert.match(
    desc,
    /INVALID_QUERY/,
    `${sourceLabel}: description mentions INVALID_QUERY`
  );
  assert.match(
    desc,
    /PAYLOAD_TOO_LARGE/,
    `${sourceLabel}: description mentions PAYLOAD_TOO_LARGE`
  );
  assert.match(
    desc,
    /RATE_LIMIT_EXCEEDED/,
    `${sourceLabel}: description mentions RATE_LIMIT_EXCEEDED`
  );
  assert.match(
    desc,
    /SERVICE_UNAVAILABLE/,
    `${sourceLabel}: description mentions SERVICE_UNAVAILABLE`
  );
  assert.match(
    desc,
    /RateLimit-Policy:\s*15;w=60/,
    `${sourceLabel}: description mentions RateLimit-Policy: 15;w=60`
  );
  assert.match(
    desc,
    /Cache-Control:\s*no-store/,
    `${sourceLabel}: description mentions Cache-Control: no-store`
  );
  assert.match(
    desc,
    /X-Content-Type-Options:\s*nosniff/,
    `${sourceLabel}: description mentions X-Content-Type-Options: nosniff`
  );
  assert.match(
    desc,
    /Access-Control-Expose-Headers/,
    `${sourceLabel}: description mentions Access-Control-Expose-Headers`
  );

  const responses = op.responses ?? {};
  assert.deepEqual(
    Object.keys(responses).sort(),
    [...EXPECTED_INGEST_STATUSES],
    `${sourceLabel}: documented status codes must be exactly 200, 400, 413, 429, 500, 503`
  );

  // 200 response contract (preserves existing schema properties)
  const resp200 = responses['200'];
  assert.ok(resp200, `${sourceLabel}: 200 response must exist`);
  assertIngestBaseHeaders(
    resp200.headers,
    EXPECTED_STANDARD_EXPOSE,
    `${sourceLabel} 200`
  );
  assert.equal(resp200.headers?.['RateLimit-Remaining']?.schema?.example, 14);
  assert.deepEqual(
    Object.keys(resp200.headers ?? {}).sort(),
    [...EXPECTED_STANDARD_HEADER_NAMES],
    `${sourceLabel} 200: exact header set`
  );
  const schema200 = resp200.content?.['application/json']?.schema;
  assert.equal(schema200?.type, 'object');
  assert.deepEqual(schema200?.required, ['ok', 'data']);
  assert.equal(schema200?.properties?.ok?.type, 'boolean');
  const data200 = schema200?.properties?.data;
  assert.equal(data200?.type, 'object');
  assert.deepEqual(data200?.required, ['accepted', 'quarantinedForWorker']);
  assert.equal(data200?.additionalProperties, true);
  assert.equal(data200?.properties?.accepted?.type, 'boolean');
  assert.equal(data200?.properties?.quarantinedForWorker?.type, 'boolean');
  assert.deepEqual(data200?.properties?.jobState?.enum, [
    'queued',
    'duplicate',
    'queue_error',
    'skipped',
  ]);
  assert.deepEqual(data200?.properties?.jobId?.type, ['string', 'null']);
  assert.deepEqual(data200?.properties?.reason?.type, ['string', 'null']);

  // 400 response contract (pre-limit INVALID_QUERY + post-limit payload schema details)
  const resp400 = responses['400'];
  assert.ok(resp400, `${sourceLabel}: 400 response must exist`);
  assert.equal(
    resp400.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  const desc400 = resp400.description ?? '';
  assert.match(desc400, /INVALID_QUERY/);
  assert.match(desc400, /8,192/);
  assert.match(desc400, /64/);
  assert.match(desc400, /http:/);
  assert.match(desc400, /https:/);
  assert.ok(desc400.includes('//'));
  assert.ok(desc400.includes('/\\') && desc400.includes('\\'));
  assert.match(desc400, /raw or decoded query ASCII control/i);
  assert.match(desc400, /lone surrogate/i);
  assert.match(desc400, /before charging/i);
  assert.match(desc400, /`details`/);
  assertIngestBaseHeaders(
    resp400.headers,
    EXPECTED_STANDARD_EXPOSE,
    `${sourceLabel} 400`
  );
  assert.equal(resp400.headers?.['RateLimit-Remaining']?.schema?.example, 15);
  assert.deepEqual(
    Object.keys(resp400.headers ?? {}).sort(),
    [...EXPECTED_STANDARD_HEADER_NAMES],
    `${sourceLabel} 400: exact header set`
  );

  // 413 response contract (PAYLOAD_TOO_LARGE > 32,768 bytes)
  const resp413 = responses['413'];
  assert.ok(resp413, `${sourceLabel}: 413 response must exist`);
  assert.equal(
    resp413.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.match(resp413.description ?? '', /PAYLOAD_TOO_LARGE/);
  assert.match(resp413.description ?? '', /32,768/);
  assertIngestBaseHeaders(
    resp413.headers,
    EXPECTED_STANDARD_EXPOSE,
    `${sourceLabel} 413`
  );
  assert.equal(resp413.headers?.['RateLimit-Remaining']?.schema?.example, 14);
  assert.deepEqual(
    Object.keys(resp413.headers ?? {}).sort(),
    [...EXPECTED_STANDARD_HEADER_NAMES],
    `${sourceLabel} 413: exact header set`
  );

  // 429 response contract (RATE_LIMIT_EXCEEDED + Retry-After + expose headers)
  const resp429 = responses['429'];
  assert.ok(resp429, `${sourceLabel}: 429 response must exist`);
  assert.equal(
    resp429.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.match(resp429.description ?? '', /RATE_LIMIT_EXCEEDED/);
  assert.match(resp429.description ?? '', /each server instance/);
  assert.match(resp429.description ?? '', /15 signals\/min/);
  assert.match(resp429.description ?? '', /queue_error/);
  assertIngestBaseHeaders(
    resp429.headers,
    EXPECTED_429_EXPOSE,
    `${sourceLabel} 429`
  );
  assert.equal(resp429.headers?.['Retry-After']?.schema?.example, 60);
  assert.equal(resp429.headers?.['RateLimit-Remaining']?.schema?.example, 0);
  assert.deepEqual(
    Object.keys(resp429.headers ?? {}).sort(),
    [...EXPECTED_429_HEADER_NAMES],
    `${sourceLabel} 429: exact header set`
  );

  // 500 response contract
  const resp500 = responses['500'];
  assert.ok(resp500, `${sourceLabel}: 500 response must exist`);
  assert.equal(
    resp500.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.match(resp500.description ?? '', /internal error/i);
  assertIngestBaseHeaders(
    resp500.headers,
    EXPECTED_STANDARD_EXPOSE,
    `${sourceLabel} 500`
  );
  assert.equal(resp500.headers?.['RateLimit-Remaining']?.schema?.example, 14);
  assert.deepEqual(
    Object.keys(resp500.headers ?? {}).sort(),
    [...EXPECTED_STANDARD_HEADER_NAMES],
    `${sourceLabel} 500: exact header set`
  );

  // 503 response contract (SERVICE_UNAVAILABLE)
  const resp503 = responses['503'];
  assert.ok(resp503, `${sourceLabel}: 503 response must exist`);
  assert.equal(
    resp503.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiError'
  );
  assert.match(resp503.description ?? '', /SERVICE_UNAVAILABLE/);
  assertIngestBaseHeaders(
    resp503.headers,
    EXPECTED_STANDARD_EXPOSE,
    `${sourceLabel} 503`
  );
  assert.equal(resp503.headers?.['RateLimit-Remaining']?.schema?.example, 14);
  assert.deepEqual(
    Object.keys(resp503.headers ?? {}).sort(),
    [...EXPECTED_STANDARD_HEADER_NAMES],
    `${sourceLabel} 503: exact header set`
  );

  assertCleanCopyStrings(op, `${sourceLabel} ${INGEST_PATH}`);
}

function makeValidPayload(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    platform: 'shopee',
    externalItemId: 'item-189',
    externalShopId: 'shop-189',
    url: 'https://shopee.vn/apple-iphone-16-128gb-i.189.189',
    title: 'Apple iPhone 16 128GB',
    selectedVariant: 'Black 128GB',
    price: 21_990_000,
    originalPrice: 22_990_000,
    ratingStar: 4.9,
    ratingCount: 120,
    userConsentOptIn: true,
    ...overrides,
  };
}

function makeStubIngestResult(): Record<string, unknown> {
  return {
    accepted: true,
    quarantinedForWorker: true,
    jobState: 'queued',
    jobId: '33333333-3333-4333-8333-333333333189',
    reason: 'Signal quarantined for verification worker.',
  };
}

function makePostRequest(
  body: string,
  options: { url?: string; ip: string }
): NextRequest {
  return new NextRequest(options.url ?? INGEST_BASE_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': options.ip,
    },
    body,
  });
}

async function withStubbedExtensionIngestRoute(
  stubs: { serverRate?: Record<string, unknown> },
  fn: (route: typeof extensionIngestRouteModule) => Promise<void>
): Promise<void> {
  const routePath =
    require.resolve('../../../app/api/v1/rate/extension/ingest/route');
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
    if (req === '@/server/rate' && stubs.serverRate) {
      return { ...realServerRate, ...stubs.serverRate };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof extensionIngestRouteModule;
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

function assertLiveStandardHeadersMatchSpec(
  res: Response,
  specResp: OpenApiResponseDoc | undefined,
  expectedRemaining: string,
  label: string
): void {
  assert.ok(specResp?.headers, `${label}: spec headers must exist`);
  assert.equal(
    res.headers.get('cache-control'),
    specResp.headers['Cache-Control']?.schema?.example,
    `${label}: Cache-Control parity`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    specResp.headers['X-Content-Type-Options']?.schema?.example,
    `${label}: X-Content-Type-Options parity`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    specResp.headers['RateLimit-Policy']?.schema?.example,
    `${label}: RateLimit-Policy parity`
  );
  assert.equal(
    res.headers.get('ratelimit-limit'),
    String(specResp.headers['RateLimit-Limit']?.schema?.example),
    `${label}: RateLimit-Limit parity`
  );
  assert.equal(
    res.headers.get('ratelimit-remaining'),
    expectedRemaining,
    `${label}: RateLimit-Remaining parity`
  );
  const reset = Number(res.headers.get('ratelimit-reset'));
  assert.ok(
    Number.isInteger(reset) && reset >= 1 && reset <= 60,
    `${label}: RateLimit-Reset must be integer in 1..60`
  );
  assert.equal(
    res.headers.get('access-control-expose-headers'),
    specResp.headers['Access-Control-Expose-Headers']?.schema?.example,
    `${label}: Access-Control-Expose-Headers parity`
  );
  assert.equal(
    res.headers.get('retry-after'),
    null,
    `${label}: non-429 response must omit Retry-After`
  );
}

describe('Wave 189 OpenAPI parity for POST /api/v1/rate/extension/ingest (DOS/Rate#5918)', () => {
  it('verifies buildRateOpenApiSpec and live /openapi + /openapi.json routes match Wave 188 contract', async () => {
    const baseSpec = buildRateOpenApiSpec(
      'https://rate.vn'
    ) as unknown as OpenApiSpecShape;
    assert.equal(baseSpec.openapi, '3.1.0');
    assertExtensionIngestOpenApiContract(
      baseSpec.paths?.[INGEST_PATH]?.post,
      'buildRateOpenApiSpec'
    );

    // Sibling endpoints remain preserved and untouched.
    assert.ok(baseSpec.paths?.['/api/v1/rate/extension/lookup']?.get);
    assert.ok(baseSpec.paths?.['/api/v1/rate/extension/observation']?.post);
    assert.ok(baseSpec.paths?.['/api/v1/rate/extension/submitter']?.post);
    assert.ok(baseSpec.paths?.['/api/v1/rate/rewards/summary']?.get);
    assert.ok(baseSpec.paths?.['/api/v1/rate/markdown']?.get);

    // Live /api/v1/rate/openapi endpoint
    const resOpenApi = await openapiRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/openapi')
    );
    assert.equal(resOpenApi.status, 200);
    const liveSpec1 = (await resOpenApi.json()) as OpenApiSpecShape;
    assertExtensionIngestOpenApiContract(
      liveSpec1.paths?.[INGEST_PATH]?.post,
      'GET /api/v1/rate/openapi'
    );

    // Live /api/v1/rate/openapi.json endpoint
    const resOpenApiJson = await openapiJsonRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
    );
    assert.equal(resOpenApiJson.status, 200);
    const liveSpec2 = (await resOpenApiJson.json()) as OpenApiSpecShape;
    assertExtensionIngestOpenApiContract(
      liveSpec2.paths?.[INGEST_PATH]?.post,
      'GET /api/v1/rate/openapi.json'
    );
  });

  it('verifies live POST /api/v1/rate/extension/ingest runtime parity across 200, 400 (INVALID_QUERY + details), 413, 429, 500, and 503', async () => {
    const spec = buildRateOpenApiSpec(
      'https://rate.vn'
    ) as unknown as OpenApiSpecShape;
    const responses = spec.paths?.[INGEST_PATH]?.post?.responses ?? {};

    let upstreamBehavior: 'ok' | 'unavailable' | 'internal_error' = 'ok';

    await withStubbedExtensionIngestRoute(
      {
        serverRate: {
          ingestExtensionCrowdSignal: async () => {
            if (upstreamBehavior === 'unavailable') {
              throw new RateDataUnavailableError('extension_ingest', {
                message: 'simulated upstream outage',
              });
            }
            if (upstreamBehavior === 'internal_error') {
              throw new Error('unexpected internal crash');
            }
            return makeStubIngestResult();
          },
        },
      },
      async (route) => {
        const validBody = JSON.stringify(makeValidPayload());

        // 1. Live 400 INVALID_QUERY fail-fast parity before charging 15/min limiter
        const invalidIp = '198.51.189.10';
        const tooManyParams = Array.from(
          { length: 65 },
          (_, i) => `k${i}=1`
        ).join('&');
        const invalidRequests: Array<{ label: string; request: unknown }> = [
          {
            label: 'URL exceeding 8,192 chars',
            request: {
              url: `${INGEST_BASE_URL}?pad=${'a'.repeat(8_200)}`,
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'more than 64 query params',
            request: {
              url: `${INGEST_BASE_URL}?${tooManyParams}`,
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'non-http(s) scheme',
            request: {
              url: 'ftp://rate.vn/api/v1/rate/extension/ingest',
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'protocol-relative // prefix',
            request: {
              url: '//evil.example/api/v1/rate/extension/ingest',
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'backslash /\\ prefix',
            request: {
              url: '/\\evil.example/api/v1/rate/extension/ingest',
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'leading backslash \\ prefix',
            request: {
              url: '\\evil.example/api/v1/rate/extension/ingest',
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'raw ASCII control char',
            request: {
              url: `${INGEST_BASE_URL}?ref=ok\u0007`,
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
          {
            label: 'decoded percent-encoded ASCII control char',
            request: makePostRequest(validBody, {
              url: `${INGEST_BASE_URL}?ref=ok%00bad`,
              ip: invalidIp,
            }),
          },
          {
            label: 'raw UTF-16 lone surrogate',
            request: {
              url: `${INGEST_BASE_URL}?ref=\uD800`,
              headers: new Headers({ 'x-forwarded-for': invalidIp }),
            },
          },
        ];

        for (const { label, request } of invalidRequests) {
          const res400 = await route.POST(request as NextRequest);
          assert.equal(res400.status, 400, `Expected 400 for ${label}`);
          assertLiveStandardHeadersMatchSpec(
            res400,
            responses['400'],
            String(
              responses['400']?.headers?.['RateLimit-Remaining']?.schema
                ?.example
            ),
            `400 INVALID_QUERY (${label})`
          );
          assert.equal(res400.headers.get('ratelimit-reset'), '60');
          const body400 = (await res400.json()) as Record<string, unknown>;
          assert.equal(body400.ok, false, `400 ok=false for ${label}`);
          assert.equal(
            body400.code,
            'INVALID_QUERY',
            `400 code=INVALID_QUERY for ${label}`
          );
          assert.equal(typeof body400.error, 'string');
        }

        // 2. Live 200 parity on the same IP proves fail-fast 400s did not charge the 15/min bucket
        upstreamBehavior = 'ok';
        const res200 = await route.POST(
          makePostRequest(validBody, { ip: invalidIp })
        );
        assert.equal(res200.status, 200);
        assertLiveStandardHeadersMatchSpec(
          res200,
          responses['200'],
          String(
            responses['200']?.headers?.['RateLimit-Remaining']?.schema?.example
          ),
          '200 after fail-fast 400s'
        );
        const body200 = (await res200.json()) as {
          ok?: unknown;
          data?: Record<string, unknown>;
        };
        assert.equal(body200.ok, true);
        assert.equal(body200.data?.accepted, true);
        assert.equal(body200.data?.quarantinedForWorker, true);
        assert.equal(body200.data?.jobState, 'queued');
        assert.equal(typeof body200.data?.jobId, 'string');
        assert.equal(typeof body200.data?.reason, 'string');

        // 3. Live 400 payload schema rejection parity (post-limit + details)
        const res400Payload = await route.POST(
          makePostRequest(JSON.stringify({ platform: 'invalid_platform' }), {
            ip: '198.51.189.20',
          })
        );
        assert.equal(res400Payload.status, 400);
        assertLiveStandardHeadersMatchSpec(
          res400Payload,
          responses['400'],
          '14',
          '400 payload schema rejection'
        );
        const body400Payload = (await res400Payload.json()) as Record<
          string,
          unknown
        >;
        assert.equal(body400Payload.ok, false);
        assert.equal(typeof body400Payload.error, 'string');
        assert.ok(
          body400Payload.details && typeof body400Payload.details === 'object',
          '400 payload rejection must include details'
        );

        // 4. Live 413 PAYLOAD_TOO_LARGE parity (> 32,768 bytes)
        const oversizedBody = JSON.stringify({
          ...makeValidPayload(),
          title: 'x'.repeat(33_000),
        });
        assert.ok(Buffer.byteLength(oversizedBody, 'utf8') > 32_768);
        const res413 = await route.POST(
          makePostRequest(oversizedBody, { ip: '198.51.189.30' })
        );
        assert.equal(res413.status, 413);
        assertLiveStandardHeadersMatchSpec(
          res413,
          responses['413'],
          String(
            responses['413']?.headers?.['RateLimit-Remaining']?.schema?.example
          ),
          '413 PAYLOAD_TOO_LARGE'
        );
        const body413 = (await res413.json()) as Record<string, unknown>;
        assert.equal(body413.ok, false);
        assert.equal(body413.code, 'PAYLOAD_TOO_LARGE');
        assert.equal(typeof body413.error, 'string');

        // 5. Live 503 SERVICE_UNAVAILABLE parity on transient upstream outage
        upstreamBehavior = 'unavailable';
        const res503 = await route.POST(
          makePostRequest(validBody, { ip: '198.51.189.40' })
        );
        assert.equal(res503.status, 503);
        assertLiveStandardHeadersMatchSpec(
          res503,
          responses['503'],
          String(
            responses['503']?.headers?.['RateLimit-Remaining']?.schema?.example
          ),
          '503 SERVICE_UNAVAILABLE'
        );
        const body503 = (await res503.json()) as Record<string, unknown>;
        assert.equal(body503.ok, false);
        assert.equal(body503.code, 'SERVICE_UNAVAILABLE');
        assert.equal(typeof body503.error, 'string');

        // 6. Live 500 internal error parity (post-limit)
        upstreamBehavior = 'internal_error';
        const res500 = await route.POST(
          makePostRequest(validBody, { ip: '198.51.189.50' })
        );
        assert.equal(res500.status, 500);
        assertLiveStandardHeadersMatchSpec(
          res500,
          responses['500'],
          String(
            responses['500']?.headers?.['RateLimit-Remaining']?.schema?.example
          ),
          '500 internal error'
        );
        const body500 = (await res500.json()) as Record<string, unknown>;
        assert.equal(body500.ok, false);
        assert.equal(typeof body500.error, 'string');

        // 7. Live 500 pre-limit parity (throwing request getter before rate limiting)
        const throwingReq = Object.defineProperty({}, 'nextUrl', {
          get() {
            throw new Error('request getter exploded');
          },
          configurable: true,
        });
        const res500PreLimit = await route.POST(throwingReq as NextRequest);
        assert.equal(res500PreLimit.status, 500);
        assertLiveStandardHeadersMatchSpec(
          res500PreLimit,
          responses['500'],
          '15',
          '500 pre-limit internal error'
        );

        // 8. Live 429 RATE_LIMIT_EXCEEDED parity after 15 requests in 60s window
        upstreamBehavior = 'ok';
        const limitIp = '198.51.189.60';
        for (let i = 0; i < 15; i += 1) {
          const okRes = await route.POST(
            makePostRequest(validBody, { ip: limitIp })
          );
          assert.equal(okRes.status, 200);
        }
        const res429 = await route.POST(
          makePostRequest(validBody, { ip: limitIp })
        );
        assert.equal(res429.status, 429);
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
          String(
            responses['429']?.headers?.['RateLimit-Limit']?.schema?.example
          )
        );
        assert.equal(
          res429.headers.get('ratelimit-remaining'),
          String(
            responses['429']?.headers?.['RateLimit-Remaining']?.schema?.example
          )
        );
        assert.equal(
          res429.headers.get('ratelimit-policy'),
          responses['429']?.headers?.['RateLimit-Policy']?.schema?.example
        );
        assert.equal(
          res429.headers.get('access-control-expose-headers'),
          responses['429']?.headers?.['Access-Control-Expose-Headers']?.schema
            ?.example
        );
        const retryAfter = Number(res429.headers.get('retry-after'));
        const reset429 = Number(res429.headers.get('ratelimit-reset'));
        assert.ok(
          Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60
        );
        assert.equal(reset429, retryAfter);
        const body429 = (await res429.json()) as Record<string, unknown>;
        assert.equal(body429.ok, false);
        assert.equal(body429.code, 'RATE_LIMIT_EXCEEDED');
        assert.equal(typeof body429.error, 'string');
      }
    );
  });
});
