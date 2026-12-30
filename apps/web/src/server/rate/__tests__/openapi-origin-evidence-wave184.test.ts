/**
 * Regression suite for DOS/Rate#5845 (Wave 184):
 * Synchronizes OpenAPI 3.1 error response contracts, parameter bounds, and
 * header semantics for GET /api/v1/rate/origin-evidence/{uid} with the Wave 183
 * hardened route handler (PR #5839):
 * - Updates uid path parameter maxLength from 71 to 128 to match
 *   MAX_RAW_UID_LENGTH = 128 in origin-evidence/[uid]/route.ts.
 * - Updates operation description and 200/404 header notes to document
 *   fail-fast 400 INVALID_QUERY URL bounds (<= 8,192 chars, <= 64 query params,
 *   http:/https: scheme, no protocol-relative/backslash prefix, no ASCII
 *   control chars or raw UTF-16 lone surrogates, evaluated before charging rate
 *   limit), 503 SERVICE_UNAVAILABLE (Cache-Control: no-store),
 *   X-Content-Type-Options: nosniff, and shared 30 req/min (RateLimit-Policy:
 *   30;w=60).
 * - Updates 400 response description to cover INVALID_QUERY alongside
 *   INVALID_ATTESTATION_UID and INVALID_CHAIN_PARAM, plus Cache-Control:
 *   no-store and X-Content-Type-Options: nosniff.
 * - Adds 503 response (publicNoStoreErrorResponse, code: "SERVICE_UNAVAILABLE",
 *   Cache-Control: no-store, X-Content-Type-Options: nosniff, RateLimit-Policy:
 *   30;w=60).
 *
 * Also verifies live /api/v1/rate/openapi and /api/v1/rate/openapi.json stay
 * deep-equal with zero em/en-dashes, zero lone surrogates, and zero /10 copy.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { buildOriginAttestationPayload } from '@/lib/product-origin-attestation';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import * as originEvidenceRoute from '@/app/api/v1/rate/origin-evidence/[uid]/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';
import * as openapiJsonRoute from '@/app/api/v1/rate/openapi.json/route';

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a25845';
const BASE_URL = `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`;
const EXPECTED_ORIGIN_EVIDENCE_GET_STATUSES = [
  '200',
  '400',
  '404',
  '429',
  '500',
  '503',
] as const;

const SAMPLE_ATTESTATION = buildOriginAttestationPayload({
  masterProductId: '11111111-1111-4111-8111-111111115845',
  gtin14: '8934563138165',
  originCountry: 'VN',
  dosOrgId: '22222222-2222-4222-8222-222222225845',
  enterpriseTaxId: '0312345678',
  now: 1_800_000_000,
  verifiedAt: 1_800_000_000,
  expirationTime: 1_802_592_000,
  certifications: [
    {
      certType: 'vn_cbmp',
      certNumber: 'CBMP-5845/26/CBMP-QLD',
      issuingAuthority: 'Drug Administration of Vietnam (DAV)',
      holderName: 'Cong ty TNHH Rate Wave 184',
      issuedAt: '2026-01-15',
      expiresAt: '2030-01-15',
      officialLookupUrl: 'https://dav.gov.vn/tra-cuu-my-pham',
      verificationStatus: 'authority_matched',
      provenance: 'regulatory_registry',
    },
  ],
});

const VALID_ATTESTATION_ROW = {
  attestation_uid: SAMPLE_UID,
  evidence_bundle_hash: SAMPLE_ATTESTATION.payload.certBundleHash,
  canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson,
};

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.184.${(ipSeq % 200) + 10}`;
}

function makeOriginEvidenceClient(
  resolveResult: (
    filters: Record<string, unknown>
  ) => Promise<unknown> | unknown
): RateSchemaClient {
  return {
    from: () => {
      const filters: Record<string, unknown> = {};
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          return builder;
        },
        maybeSingle: () => {
          try {
            return Promise.resolve(resolveResult(filters));
          } catch (err) {
            return Promise.reject(err);
          }
        },
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function makeValidContext(uid = `${SAMPLE_UID}.json`) {
  return { params: Promise.resolve({ uid }) };
}

interface OpenApiParameterShape {
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: {
    type?: string;
    format?: string;
    enum?: string[];
    default?: string | number | boolean;
    minimum?: number;
    maximum?: number;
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
    operationId?: string;
    summary?: string;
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

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
});

describe('Wave 184 OpenAPI rate/origin-evidence 400, 503, and param bounds parity (DOS/Rate#5845)', () => {
  it('documents uid maxLength 128, operation URL/rate-limit/nosniff semantics, and 200/400/404/429/500/503 responses', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const paths = spec.paths as Record<string, OpenApiPathItemShape>;
    const originEvidenceGet = paths['/api/v1/rate/origin-evidence/{uid}']?.get;
    assert.ok(
      originEvidenceGet,
      'GET /api/v1/rate/origin-evidence/{uid} must exist in OpenAPI spec'
    );

    const opDesc = originEvidenceGet.description ?? '';
    assert.equal(
      EM_EN_DASH_RE.test(opDesc),
      false,
      'operation description must not contain em/en-dashes'
    );
    assert.match(
      opDesc,
      /128/,
      'operation description must mention the 128 raw character uid bound'
    );
    assert.match(
      opDesc,
      /INVALID_QUERY/,
      'operation description must mention INVALID_QUERY'
    );
    assert.match(
      opDesc,
      /8,192/,
      'operation description must document <= 8,192 character URL bound'
    );
    assert.match(
      opDesc,
      /64 query parameters/i,
      'operation description must document <= 64 query parameters bound'
    );
    assert.match(
      opDesc,
      /http:.*https:/i,
      'operation description must document http:/https: scheme bound'
    );
    assert.match(
      opDesc,
      /protocol-relative/i,
      'operation description must mention protocol-relative rejection'
    );
    assert.match(
      opDesc,
      /backslash/i,
      'operation description must mention backslash prefix rejection'
    );
    assert.match(
      opDesc,
      /control characters/i,
      'operation description must mention ASCII control characters'
    );
    assert.match(
      opDesc,
      /lone surrogates/i,
      'operation description must mention raw UTF-16 lone surrogates'
    );
    assert.match(
      opDesc,
      /before charging the rate limiter/i,
      'operation description must state fail-fast URL validation runs before charging rate limit'
    );
    assert.match(
      opDesc,
      /30 requests per minute/i,
      'operation description must document shared 30 req/min rate limit'
    );
    assert.match(
      opDesc,
      /\/lookup/,
      'operation description must mention /lookup in shared limiter'
    );
    assert.match(
      opDesc,
      /\/inspect/,
      'operation description must mention /inspect in shared limiter'
    );
    assert.match(
      opDesc,
      /\/origin-lookup/,
      'operation description must mention /origin-lookup in shared limiter'
    );
    assert.match(
      opDesc,
      /RateLimit-Policy:\s*30;w=60/,
      'operation description must document RateLimit-Policy: 30;w=60'
    );
    assert.match(
      opDesc,
      /503.*SERVICE_UNAVAILABLE/i,
      'operation description must document 503 SERVICE_UNAVAILABLE'
    );
    assert.match(
      opDesc,
      /Cache-Control:\s*no-store/i,
      'operation description must mention Cache-Control: no-store'
    );
    assert.match(
      opDesc,
      /X-Content-Type-Options:\s*nosniff/i,
      'operation description must document X-Content-Type-Options: nosniff'
    );

    const params = originEvidenceGet.parameters ?? [];
    const uidParam = params.find((p) => p.name === 'uid');
    assert.ok(uidParam, 'uid path parameter must be documented');
    assert.equal(uidParam.in, 'path');
    assert.equal(uidParam.required, true);
    assert.equal(uidParam.schema?.type, 'string');
    assert.equal(
      uidParam.schema?.maxLength,
      128,
      'uid path parameter must document maxLength: 128 to match MAX_RAW_UID_LENGTH'
    );
    assert.equal(
      EM_EN_DASH_RE.test(uidParam.description ?? ''),
      false,
      'uid parameter description must not contain em/en-dashes'
    );
    assert.match(
      uidParam.description ?? '',
      /128/,
      'uid parameter description must mention max 128 characters'
    );
    assert.match(
      uidParam.description ?? '',
      /INVALID_ATTESTATION_UID/,
      'uid parameter description must mention INVALID_ATTESTATION_UID'
    );

    const chainParam = params.find((p) => p.name === 'chain');
    assert.ok(chainParam, 'chain query parameter must be documented');
    assert.equal(chainParam.in, 'query');
    assert.equal(chainParam.required, false);
    assert.deepEqual(chainParam.schema?.enum, [
      'mainnet',
      'testnet',
      '7979',
      '3939',
    ]);
    assert.equal(chainParam.schema?.default, 'mainnet');
    assert.equal(
      EM_EN_DASH_RE.test(chainParam.description ?? ''),
      false,
      'chain parameter description must not contain em/en-dashes'
    );

    const statuses = Object.keys(originEvidenceGet.responses ?? {}).sort();
    assert.deepEqual(
      statuses,
      [...EXPECTED_ORIGIN_EVIDENCE_GET_STATUSES].sort(),
      'GET /api/v1/rate/origin-evidence/{uid} response status keys must match live handler'
    );

    const resp200 = originEvidenceGet.responses?.['200'];
    assert.ok(resp200, '200 response must be documented');
    assert.match(
      resp200.description ?? '',
      /X-Content-Type-Options:\s*nosniff/i,
      '200 description must mention X-Content-Type-Options: nosniff'
    );
    assert.match(
      resp200.description ?? '',
      /RateLimit-Policy:\s*30;w=60/,
      '200 description must mention RateLimit-Policy: 30;w=60'
    );
    assert.equal(
      resp200.headers?.['Cache-Control']?.schema?.example,
      'public, max-age=31536000, immutable'
    );
    assert.match(
      resp200.headers?.['Cache-Control']?.description ?? '',
      /400, 429, 500, and 503 responses return `no-store`/,
      '200 Cache-Control header description must mention 503 returning no-store'
    );
    assert.equal(
      resp200.headers?.['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.equal(
      resp200.headers?.['RateLimit-Policy']?.schema?.example,
      '30;w=60'
    );
    assert.ok(resp200.headers?.['X-Content-SHA256']);

    const resp400 = assertPublicNoStoreApiError(
      originEvidenceGet.responses?.['400'],
      'GET /api/v1/rate/origin-evidence/{uid} 400'
    );
    const desc400 = resp400.description ?? '';
    assert.match(
      desc400,
      /"INVALID_QUERY"/,
      '400 must document code: "INVALID_QUERY"'
    );
    assert.match(
      desc400,
      /"INVALID_ATTESTATION_UID"/,
      '400 must document code: "INVALID_ATTESTATION_UID"'
    );
    assert.match(
      desc400,
      /"INVALID_CHAIN_PARAM"/,
      '400 must document code: "INVALID_CHAIN_PARAM"'
    );
    assert.match(
      desc400,
      /8,192/,
      '400 must document the 8,192 character URL limit'
    );
    assert.match(
      desc400,
      /64 query parameters/i,
      '400 must document the 64 query parameter limit'
    );
    assert.match(
      desc400,
      /protocol-relative/i,
      '400 must cover protocol-relative URLs'
    );
    assert.match(
      desc400,
      /backslash/i,
      '400 must cover backslash-prefixed URLs'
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
      /before charging the rate limit/i,
      '400 must document fail-fast evaluation before charging the rate limit'
    );
    assert.match(
      desc400,
      /128 raw characters/i,
      '400 must document the 128 raw character uid limit'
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
    assert.match(
      desc400,
      /RateLimit-Policy:\s*30;w=60/,
      '400 must mention RateLimit-Policy: 30;w=60'
    );

    const resp404 = originEvidenceGet.responses?.['404'];
    assert.ok(resp404, '404 response must be documented');
    assert.equal(
      EM_EN_DASH_RE.test(resp404.description ?? ''),
      false,
      '404 description must not contain em/en-dashes'
    );
    assert.match(
      resp404.description ?? '',
      /"EVIDENCE_NOT_FOUND"/,
      '404 must document code: "EVIDENCE_NOT_FOUND"'
    );
    assert.match(
      resp404.description ?? '',
      /X-Content-Type-Options:\s*nosniff/i,
      '404 description must mention X-Content-Type-Options: nosniff'
    );
    assert.match(
      resp404.description ?? '',
      /RateLimit-Policy:\s*30;w=60/,
      '404 description must mention RateLimit-Policy: 30;w=60'
    );
    assert.equal(
      resp404.headers?.['Cache-Control']?.schema?.example,
      'public, s-maxage=60, stale-while-revalidate=120'
    );
    assert.equal(
      resp404.headers?.['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.equal(
      resp404.headers?.['RateLimit-Policy']?.schema?.example,
      '30;w=60'
    );
    assert.equal(
      resp404.content?.['application/json']?.schema?.$ref,
      '#/components/schemas/ApiError'
    );

    const resp429 = assertPublicNoStoreApiError(
      originEvidenceGet.responses?.['429'],
      'GET /api/v1/rate/origin-evidence/{uid} 429'
    );
    const desc429 = resp429.description ?? '';
    assert.match(
      desc429,
      /"RATE_LIMIT_EXCEEDED"/,
      '429 must document code: "RATE_LIMIT_EXCEEDED"'
    );
    assert.match(
      desc429,
      /\/origin-evidence\/\{uid\}/,
      '429 must mention /origin-evidence/{uid}'
    );
    assert.equal(resp429.headers?.['Retry-After']?.schema?.example, 60);
    assert.equal(resp429.headers?.['RateLimit-Limit']?.schema?.example, 30);
    assert.equal(resp429.headers?.['RateLimit-Remaining']?.schema?.example, 0);
    assert.equal(resp429.headers?.['RateLimit-Reset']?.schema?.example, 60);
    assert.equal(
      resp429.headers?.['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.equal(
      resp429.headers?.['RateLimit-Policy']?.schema?.example,
      '30;w=60',
      '429 must document RateLimit-Policy: 30;w=60 to match buildNullProtoRateLimitResponse'
    );
    assert.equal(
      resp429.headers?.['X-Rate-Data-Freshness']?.schema?.example,
      'unknown',
      '429 must document X-Rate-Data-Freshness: unknown to match buildNullProtoRateLimitResponse'
    );
    assert.equal(
      resp429.headers?.['Access-Control-Expose-Headers']?.schema?.example,
      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness',
      '429 must document Access-Control-Expose-Headers to match buildNullProtoRateLimitResponse'
    );
    assert.match(
      desc429,
      /RateLimit-Policy:\s*30;w=60/,
      '429 description must document RateLimit-Policy: 30;w=60'
    );

    const resp500 = assertPublicNoStoreApiError(
      originEvidenceGet.responses?.['500'],
      'GET /api/v1/rate/origin-evidence/{uid} 500'
    );
    const desc500 = resp500.description ?? '';
    assert.match(
      desc500,
      /"EVIDENCE_INTEGRITY_MISMATCH"/,
      '500 must document code: "EVIDENCE_INTEGRITY_MISMATCH"'
    );
    assert.match(
      desc500,
      /Cache-Control:\s*no-store/i,
      '500 must mention Cache-Control: no-store'
    );
    assert.match(
      desc500,
      /X-Content-Type-Options:\s*nosniff/i,
      '500 must mention X-Content-Type-Options: nosniff'
    );
    assert.match(
      desc500,
      /RateLimit-Policy:\s*30;w=60/,
      '500 must mention RateLimit-Policy: 30;w=60'
    );

    const resp503 = assertPublicNoStoreApiError(
      originEvidenceGet.responses?.['503'],
      'GET /api/v1/rate/origin-evidence/{uid} 503'
    );
    const desc503 = resp503.description ?? '';
    assert.match(
      desc503,
      /temporarily unavailable/i,
      '503 must describe temporary unavailability'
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
    assert.match(
      desc503,
      /RateLimit-Policy:\s*30;w=60/,
      '503 must mention RateLimit-Policy: 30;w=60'
    );
  });

  it('matches live origin-evidence/[uid]/route.ts bounds and contracts on disk and at runtime', async () => {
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
      'origin-evidence',
      '[uid]',
      'route.ts'
    );
    const routeSrc = readFileSync(routePath, 'utf8');

    assert.ok(
      routeSrc.includes('MAX_RAW_UID_LENGTH = 128'),
      'origin-evidence/[uid]/route.ts must enforce MAX_RAW_UID_LENGTH = 128'
    );
    assert.ok(
      routeSrc.includes('MAX_REQUEST_URL_LENGTH = 8_192') &&
        routeSrc.includes('MAX_QUERY_PARAMS = 64'),
      'origin-evidence/[uid]/route.ts must enforce 8,192 char URL and 64 query param bounds'
    );
    assert.ok(
      routeSrc.includes('INSPECT_ORIGIN_EVIDENCE_MAX_REQUESTS = 30') &&
        routeSrc.includes('INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS = 60'),
      'origin-evidence/[uid]/route.ts must enforce 30 req/min (60s window) inspect cap'
    );
    assert.ok(
      routeSrc.includes("'INVALID_QUERY'") &&
        routeSrc.includes("'INVALID_ATTESTATION_UID'") &&
        routeSrc.includes("'INVALID_CHAIN_PARAM'") &&
        routeSrc.includes("'EVIDENCE_NOT_FOUND'") &&
        routeSrc.includes("'EVIDENCE_INTEGRITY_MISMATCH'") &&
        routeSrc.includes("'SERVICE_UNAVAILABLE'"),
      'origin-evidence/[uid]/route.ts must emit all documented error codes'
    );
    assert.ok(
      routeSrc.includes("'Cache-Control': 'no-store'") &&
        routeSrc.includes("'X-Content-Type-Options': 'nosniff'"),
      'origin-evidence/[uid]/route.ts must emit no-store and nosniff on error responses'
    );

    // 1. Fail-fast 400 INVALID_QUERY on malformed/bounded URLs (evaluated before rate limit)
    const invalidUrlCases: Array<{ label: string; url: string }> = [
      {
        label: 'oversized URL (> 8,192 chars)',
        url: `${BASE_URL}?pad=${'x'.repeat(8_200)}`,
      },
      {
        label: 'too many query parameters (> 64)',
        url: `${BASE_URL}?${Array.from({ length: 65 }, (_, i) => `k${i}=1`).join('&')}`,
      },
      {
        label: 'protocol-relative URL',
        url: `//evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
      },
      {
        label: 'slash-backslash URL',
        url: `/\\evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
      },
      {
        label: 'leading backslash URL',
        url: `\\evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
      },
      {
        label: 'non-http:/https: scheme',
        url: `ftp://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
      },
      {
        label: 'ASCII control character',
        url: `${BASE_URL}?chain=mainnet\u0007`,
      },
      {
        label: 'raw UTF-16 lone surrogate',
        url: `${BASE_URL}?chain=mainnet\uD800`,
      },
      {
        label: 'malformed URL',
        url: `http://[invalid-host/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
      },
    ];

    for (const testCase of invalidUrlCases) {
      const req = {
        url: testCase.url,
        headers: new Headers({ 'x-forwarded-for': nextIp() }),
      } as unknown as NextRequest;
      const res = await originEvidenceRoute.GET(req, makeValidContext());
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
      assert.equal(
        res.headers.get('ratelimit-policy'),
        '30;w=60',
        `${testCase.label}: expected RateLimit-Policy: 30;w=60`
      );
      assert.equal(
        res.headers.get('ratelimit-remaining'),
        '30',
        `${testCase.label}: fail-fast INVALID_QUERY must advertise full uncharged quota (30)`
      );
      const body = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid request query');
      assert.equal(body.code, 'INVALID_QUERY');
    }

    // Confirm > 30 fail-fast INVALID_QUERY calls from one IP do not exhaust its 30 req/min quota
    setRateClientForTests(
      makeOriginEvidenceClient(() => ({
        data: VALID_ATTESTATION_ROW,
        error: null,
        status: 200,
      }))
    );
    const failFastIp = nextIp();
    for (let i = 0; i < 35; i += 1) {
      const badReq = {
        url: `//evil.example/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
        headers: new Headers({ 'x-forwarded-for': failFastIp }),
      } as unknown as NextRequest;
      const badRes = await originEvidenceRoute.GET(badReq, makeValidContext());
      assert.equal(badRes.status, 400);
    }
    const okAfterFailFast = await originEvidenceRoute.GET(
      new NextRequest(BASE_URL, {
        headers: { 'x-forwarded-for': failFastIp },
      }),
      makeValidContext()
    );
    assert.equal(okAfterFailFast.status, 200);
    assert.equal(
      okAfterFailFast.headers.get('cache-control'),
      'public, max-age=31536000, immutable'
    );
    assert.equal(
      okAfterFailFast.headers.get('x-content-type-options'),
      'nosniff'
    );
    assert.equal(okAfterFailFast.headers.get('ratelimit-policy'), '30;w=60');
    assert.equal(
      okAfterFailFast.headers.get('x-content-sha256'),
      SAMPLE_ATTESTATION.payload.certBundleHash
    );
    assert.equal(
      await okAfterFailFast.text(),
      SAMPLE_ATTESTATION.canonicalJcsJson
    );

    // 2. 400 INVALID_ATTESTATION_UID (including > 128 raw chars) & INVALID_CHAIN_PARAM
    const invalidUidCases: Array<{ label: string; uid: string }> = [
      { label: 'over 128 raw chars (129 chars)', uid: `0x${'a'.repeat(127)}` },
      { label: 'exact 128 raw chars non-hex64', uid: `0x${'a'.repeat(126)}` },
      { label: 'short hex uid', uid: '0x1234' },
      { label: 'uid with control char', uid: `${SAMPLE_UID}\u0007` },
      { label: 'uid with lone surrogate', uid: `${SAMPLE_UID}\uD800` },
      { label: 'unsafe key uid', uid: '__proto__' },
    ];
    for (const testCase of invalidUidCases) {
      const res = await originEvidenceRoute.GET(
        new NextRequest(BASE_URL, {
          headers: { 'x-forwarded-for': nextIp() },
        }),
        makeValidContext(testCase.uid)
      );
      assert.equal(res.status, 400, `${testCase.label}: expected 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
      const body = (await res.json()) as { ok?: unknown; code?: unknown };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_ATTESTATION_UID');
    }

    const invalidChainCases = [
      `${BASE_URL}?chain=sepolia`,
      `${BASE_URL}?chain=`,
      `${BASE_URL}?chain=mainnet&chain=testnet`,
    ];
    for (const url of invalidChainCases) {
      const res = await originEvidenceRoute.GET(
        new NextRequest(url, {
          headers: { 'x-forwarded-for': nextIp() },
        }),
        makeValidContext()
      );
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
      const body = (await res.json()) as { ok?: unknown; code?: unknown };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_CHAIN_PARAM');
    }

    // 3. 404 EVIDENCE_NOT_FOUND with short CDN cache, nosniff, and RateLimit-Policy
    setRateClientForTests(
      makeOriginEvidenceClient(() => ({
        data: null,
        error: null,
        status: 200,
      }))
    );
    const notFoundRes = await originEvidenceRoute.GET(
      new NextRequest(BASE_URL, {
        headers: { 'x-forwarded-for': nextIp() },
      }),
      makeValidContext()
    );
    assert.equal(notFoundRes.status, 404);
    assert.equal(
      notFoundRes.headers.get('cache-control'),
      'public, s-maxage=60, stale-while-revalidate=120'
    );
    assert.equal(notFoundRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(notFoundRes.headers.get('ratelimit-policy'), '30;w=60');
    const notFoundBody = (await notFoundRes.json()) as {
      ok?: unknown;
      code?: unknown;
    };
    assert.equal(notFoundBody.ok, false);
    assert.equal(notFoundBody.code, 'EVIDENCE_NOT_FOUND');

    // 4. 503 SERVICE_UNAVAILABLE on upstream data outage
    await withQuietConsole(async () => {
      setRateClientForTests(
        makeOriginEvidenceClient(() => {
          throw new RateDataUnavailableError('origin evidence', {
            message: 'upstream attestation storage unavailable',
          });
        })
      );
      const outageRes = await originEvidenceRoute.GET(
        new NextRequest(BASE_URL, {
          headers: { 'x-forwarded-for': nextIp() },
        }),
        makeValidContext()
      );
      assert.equal(outageRes.status, 503);
      assert.equal(outageRes.headers.get('cache-control'), 'no-store');
      assert.equal(outageRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(outageRes.headers.get('ratelimit-policy'), '30;w=60');
      const outageBody = (await outageRes.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(outageBody.ok, false);
      assert.equal(
        outageBody.error,
        'Attestation evidence is temporarily unavailable'
      );
      assert.equal(outageBody.code, 'SERVICE_UNAVAILABLE');

      // 5. 500 EVIDENCE_INTEGRITY_MISMATCH and unexpected 500 without fabricated code
      setRateClientForTests(
        makeOriginEvidenceClient(() => ({
          data: {
            ...VALID_ATTESTATION_ROW,
            evidence_bundle_hash: `0x${'f'.repeat(64)}`,
          },
          error: null,
          status: 200,
        }))
      );
      const mismatchRes = await originEvidenceRoute.GET(
        new NextRequest(BASE_URL, {
          headers: { 'x-forwarded-for': nextIp() },
        }),
        makeValidContext()
      );
      assert.equal(mismatchRes.status, 500);
      assert.equal(mismatchRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        mismatchRes.headers.get('x-content-type-options'),
        'nosniff'
      );
      assert.equal(mismatchRes.headers.get('ratelimit-policy'), '30;w=60');
      const mismatchBody = (await mismatchRes.json()) as {
        ok?: unknown;
        code?: unknown;
      };
      assert.equal(mismatchBody.ok, false);
      assert.equal(mismatchBody.code, 'EVIDENCE_INTEGRITY_MISMATCH');

      setRateClientForTests(
        makeOriginEvidenceClient(() => {
          throw new Error('unexpected evidence failure');
        })
      );
      const unexpectedRes = await originEvidenceRoute.GET(
        new NextRequest(BASE_URL, {
          headers: { 'x-forwarded-for': nextIp() },
        }),
        makeValidContext()
      );
      assert.equal(unexpectedRes.status, 500);
      assert.equal(unexpectedRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        unexpectedRes.headers.get('x-content-type-options'),
        'nosniff'
      );
      assert.equal(unexpectedRes.headers.get('ratelimit-policy'), '30;w=60');
      const unexpectedBody = (await unexpectedRes.json()) as {
        ok?: unknown;
        error?: unknown;
        code?: unknown;
      };
      assert.equal(unexpectedBody.ok, false);
      assert.equal(unexpectedBody.error, 'Failed to load attestation evidence');
      assert.equal(unexpectedBody.code, undefined);
    });

    // 6. 429 RATE_LIMIT_EXCEEDED after 30 requests per minute from same client IP
    setRateClientForTests(
      makeOriginEvidenceClient(() => ({
        data: VALID_ATTESTATION_ROW,
        error: null,
        status: 200,
      }))
    );
    const rateLimitedIp = nextIp();
    for (let i = 0; i < 30; i += 1) {
      const res = await originEvidenceRoute.GET(
        new NextRequest(BASE_URL, {
          headers: { 'x-forwarded-for': rateLimitedIp },
        }),
        makeValidContext()
      );
      assert.equal(res.status, 200, `request #${i + 1} should succeed`);
    }
    const rlRes = await originEvidenceRoute.GET(
      new NextRequest(BASE_URL, {
        headers: { 'x-forwarded-for': rateLimitedIp },
      }),
      makeValidContext()
    );
    assert.equal(rlRes.status, 429);
    assert.equal(rlRes.headers.get('cache-control'), 'no-store');
    assert.equal(rlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rlRes.headers.get('ratelimit-policy'), '30;w=60');
    const rlExposed = (rlRes.headers.get('access-control-expose-headers') ?? '')
      .split(',')
      .map((token) => token.trim());
    assert.ok(rlExposed.includes('RateLimit-Policy'));
    assert.ok(rlExposed.includes('Retry-After'));
    assert.ok(rlExposed.includes('X-Rate-Data-Freshness'));
    assert.equal(rlRes.headers.get('ratelimit-limit'), '30');
    assert.equal(rlRes.headers.get('ratelimit-remaining'), '0');
    assert.ok(Number(rlRes.headers.get('ratelimit-reset')) >= 1);
    assert.ok(Number(rlRes.headers.get('retry-after')) >= 1);
    const rlBody = (await rlRes.json()) as { ok?: unknown; code?: unknown };
    assert.equal(rlBody.ok, false);
    assert.equal(rlBody.code, 'RATE_LIMIT_EXCEEDED');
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
      livePaths['/api/v1/rate/origin-evidence/{uid}']?.get,
      directPaths['/api/v1/rate/origin-evidence/{uid}']?.get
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
      'Serialized OpenAPI spec must contain zero 10-point rating copy'
    );
  });
});
