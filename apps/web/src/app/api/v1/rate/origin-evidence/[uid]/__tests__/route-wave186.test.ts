import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import {
  buildOriginAttestationPayload,
  computeSha256Hex,
} from '@/lib/product-origin-attestation';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import * as originEvidenceRoute from '../route';

Object.assign(globalThis, { AsyncLocalStorage });

const EM_EN_DASH_RE = /[\u2013\u2014]/;

const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a25872';
const BASE_URL = `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`;

const SAMPLE_ATTESTATION = buildOriginAttestationPayload({
  masterProductId: '11111111-1111-4111-8111-111111115872',
  gtin14: '8934563138165',
  originCountry: 'VN',
  dosOrgId: '22222222-2222-4222-8222-222222225872',
  enterpriseTaxId: '0312345678',
  now: 1_800_000_000,
  verifiedAt: 1_800_000_000,
  expirationTime: 1_802_592_000,
  certifications: [
    {
      certType: 'vn_cbmp',
      certNumber: 'CBMP-5872/26/CBMP-QLD',
      issuingAuthority: 'Drug Administration of Vietnam (DAV)',
      holderName: 'Cong ty TNHH Rate Wave 186',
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
  const octet3 = 186 + (Math.floor(ipSeq / 200) % 50);
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${octet3}.${octet4}`;
}

function makeValidContext(uid = `${SAMPLE_UID}.json`) {
  return { params: Promise.resolve({ uid }) };
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeOriginEvidenceClient(
  resolveResult: () => Promise<unknown> | unknown
): RateSchemaClient {
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: () => builder,
    maybeSingle: () => {
      try {
        return Promise.resolve(resolveResult());
      } catch (err) {
        return Promise.reject(err);
      }
    },
  };
  return {
    from: () => builder,
  } as unknown as RateSchemaClient;
}

async function assert503Unavailable(
  res: Response,
  label: string
): Promise<void> {
  assert.equal(res.status, 503, `${label}: expected HTTP 503`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '30;w=60',
    `${label}: expected RateLimit-Policy: 30;w=60`
  );
  const body = (await res.json()) as {
    ok?: unknown;
    code?: unknown;
    error?: unknown;
  };
  assert.deepEqual(
    body,
    {
      ok: false,
      code: 'SERVICE_UNAVAILABLE',
      error: 'Attestation evidence is temporarily unavailable',
    },
    `${label}: unexpected 503 payload`
  );
}

async function assert500Internal(res: Response, label: string): Promise<void> {
  assert.equal(res.status, 500, `${label}: expected HTTP 500`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  const body = (await res.json()) as {
    ok?: unknown;
    code?: unknown;
    error?: unknown;
  };
  assert.equal(body.ok, false, `${label}: body.ok must be false`);
  assert.notEqual(
    body.code,
    'SERVICE_UNAVAILABLE',
    `${label}: 500 must not emit SERVICE_UNAVAILABLE`
  );
}

async function withPollutedObjectProto(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(entries);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, entries[key]!);
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
});

describe('Wave 186: GET /api/v1/rate/origin-evidence/[uid] PostgREST/network 503 classification and control-char query parity (DOS/Rate#5872)', () => {
  it('classifies PostgREST HTTP 502, 503, and 504 envelopes (with and without error) as 503 SERVICE_UNAVAILABLE', async () => {
    const gatewayCases: ReadonlyArray<{ label: string; response: unknown }> = [
      {
        label: 'error-less numeric 502',
        response: { data: null, error: null, status: 502 },
      },
      {
        label: 'error-less numeric 503',
        response: { data: null, error: null, status: 503 },
      },
      {
        label: 'error-less numeric 504',
        response: { data: null, error: null, status: 504 },
      },
      {
        label: 'error-less string "502"',
        response: { data: null, error: null, status: '502' },
      },
      {
        label: 'error-less padded string " 503 "',
        response: { data: null, error: null, status: ' 503 ' },
      },
      {
        label: 'error-less string "504"',
        response: { data: null, error: null, status: '504' },
      },
      {
        label: '502 with explicit gateway error object',
        response: {
          data: null,
          error: { message: 'Bad Gateway' },
          status: 502,
        },
      },
      {
        label: '503 with explicit PGRST002 schema cache error',
        response: {
          data: null,
          error: {
            code: 'PGRST002',
            message: 'Could not query the database for the schema cache',
          },
          status: 503,
        },
      },
      {
        label: '504 with explicit gateway timeout error',
        response: {
          data: null,
          error: { message: 'Gateway Timeout' },
          status: 504,
        },
      },
      {
        label: '503 paired with valid data row still fails closed as 503',
        response: {
          data: VALID_ATTESTATION_ROW,
          error: null,
          status: 503,
        },
      },
      {
        label: '503 paired with PGRST205 never degrades to 404',
        response: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 503,
        },
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of gatewayCases) {
        setRateClientForTests(makeOriginEvidenceClient(() => tc.response));
        const res = await originEvidenceRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          makeValidContext()
        );
        await assert503Unavailable(res, tc.label);
      }
    });
  });

  it('classifies PGRST002 and transient Postgres outage SQLSTATEs (57P01, 57P02, 57P03, 53300, 57014, 08001, 08006) as 503 SERVICE_UNAVAILABLE', async () => {
    const outageCodes = [
      'PGRST002',
      '57P01',
      '57P02',
      '57P03',
      '53300',
      '57014',
      '08001',
      '08006',
    ] as const;

    await withQuietConsole(async () => {
      for (const code of outageCodes) {
        for (const status of [500, 503, undefined] as const) {
          const envelope =
            status === undefined
              ? {
                  data: null,
                  error: { code, message: `transient ${code} outage` },
                }
              : {
                  data: null,
                  error: { code, message: `transient ${code} outage` },
                  status,
                };
          setRateClientForTests(makeOriginEvidenceClient(() => envelope));
          const res = await originEvidenceRoute.GET(
            new NextRequest(BASE_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeValidContext()
          );
          await assert503Unavailable(
            res,
            `envelope code=${code} status=${String(status)}`
          );
        }

        // Also classify thrown/rejected outage codes in catch branch
        setRateClientForTests(
          makeOriginEvidenceClient(() =>
            Promise.reject(Object.assign(new Error(`thrown ${code}`), { code }))
          )
        );
        const catchRes = await originEvidenceRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          makeValidContext()
        );
        await assert503Unavailable(catchRes, `catch code=${code}`);
      }

      // Lowercase SQLSTATE / code trimming parity
      setRateClientForTests(
        makeOriginEvidenceClient(() => ({
          data: null,
          error: { code: ' 57p01 ', message: 'terminating connection' },
          status: 500,
        }))
      );
      const lowerRes = await originEvidenceRoute.GET(
        new NextRequest(BASE_URL, {
          headers: { 'x-forwarded-for': nextIp() },
        }),
        makeValidContext()
      );
      await assert503Unavailable(lowerRes, 'trimmed lowercase 57p01');
    });
  });

  it('accepts status 0 / "0" with explicit network error as 503 while keeping error-less status 0, -0, and status 0 + PGRST205 fail-closed as 500', async () => {
    const statusZeroOutages: ReadonlyArray<{
      label: string;
      response: unknown;
    }> = [
      {
        label: 'postgrest-js numeric status 0 with fetch failed error',
        response: {
          data: null,
          error: {
            message: 'TypeError: fetch failed',
            details: 'Caused by: Error: read ECONNRESET (ECONNRESET)',
            hint: '',
            code: '',
          },
          status: 0,
        },
      },
      {
        label: 'string status "0" with explicit network error',
        response: {
          data: null,
          error: {
            message: 'FetchError: network timeout',
            code: '',
          },
          status: '0',
        },
      },
      {
        label: 'padded string status " 0 " with error without code',
        response: {
          data: null,
          error: { message: 'Socket closed unexpectedly' },
          status: ' 0 ',
        },
      },
      {
        label: 'numeric status 0 with AbortError DOMException',
        response: {
          data: null,
          error: new DOMException('The operation was aborted', 'AbortError'),
          status: 0,
        },
      },
    ];

    const statusZeroFailClosed: ReadonlyArray<{
      label: string;
      response: unknown;
    }> = [
      {
        label: 'error-less numeric status 0',
        response: { data: null, error: null, status: 0 },
      },
      {
        label: 'error-less string status "0"',
        response: { data: null, error: null, status: '0' },
      },
      {
        label: 'error-less numeric status 0 with valid row',
        response: { data: VALID_ATTESTATION_ROW, error: null, status: 0 },
      },
      {
        label: 'negative zero -0 with explicit error',
        response: {
          data: null,
          error: { message: 'TypeError: fetch failed', code: '' },
          status: -0,
        },
      },
      {
        label: 'string "00" with explicit error',
        response: {
          data: null,
          error: { message: 'TypeError: fetch failed', code: '' },
          status: '00',
        },
      },
      {
        label: 'string "0" paired with non-outage PGRST205 code',
        response: {
          data: null,
          error: {
            code: 'PGRST205',
            message: 'Could not find the table rate.product_attestations',
          },
          status: '0',
        },
      },
      {
        label: 'numeric 0 paired with revoked Proxy error',
        response: {
          data: null,
          error: makeRevokedProxy({ message: 'TypeError: fetch failed' }),
          status: 0,
        },
      },
      {
        label: 'numeric 0 paired with empty object error',
        response: { data: null, error: {}, status: 0 },
      },
      {
        label: 'numeric 0 paired with non-Error Date object',
        response: { data: null, error: new Date(), status: 0 },
      },
      {
        label: 'numeric 0 paired with non-Error Map object',
        response: { data: null, error: new Map(), status: 0 },
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of statusZeroOutages) {
        setRateClientForTests(makeOriginEvidenceClient(() => tc.response));
        const res = await originEvidenceRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          makeValidContext()
        );
        await assert503Unavailable(res, tc.label);
      }

      for (const tc of statusZeroFailClosed) {
        setRateClientForTests(makeOriginEvidenceClient(() => tc.response));
        const res = await originEvidenceRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          makeValidContext()
        );
        await assert500Internal(res, tc.label);
      }
    });
  });

  it('classifies thrown fetch/network errors, cause chains, and unconfigured Supabase client env as 503 SERVICE_UNAVAILABLE', async () => {
    const fetchFailedWithCause = new TypeError('fetch failed', {
      cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    });
    const wrappedCauseOnly = new Error('upstream request rejected', {
      cause: Object.assign(new Error('connect failed'), {
        code: 'ECONNREFUSED',
      }),
    });

    const thrownOutages: ReadonlyArray<[string, unknown]> = [
      ['TypeError fetch failed', new TypeError('fetch failed')],
      ['TypeError fetch failed with ECONNRESET cause', fetchFailedWithCause],
      ['wrapped error with ECONNREFUSED cause', wrappedCauseOnly],
      [
        'DOMException AbortError',
        new DOMException('The operation was aborted', 'AbortError'),
      ],
      [
        'Error with code ECONNRESET',
        Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
      ],
      [
        'Error with code ETIMEDOUT',
        Object.assign(new Error('connection timed out'), { code: 'ETIMEDOUT' }),
      ],
      [
        'Error with code ENOTFOUND',
        Object.assign(new Error('dns lookup failed'), { code: 'ENOTFOUND' }),
      ],
      [
        'Error with code ECONNREFUSED',
        Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }),
      ],
      [
        'Error message containing ETIMEDOUT',
        new Error('connect ETIMEDOUT 198.51.100.1:443'),
      ],
      [
        'RateDataUnavailableError instance',
        new RateDataUnavailableError('origin_evidence', {
          message: 'replica offline',
        }),
      ],
    ];

    await withQuietConsole(async () => {
      for (const [label, err] of thrownOutages) {
        setRateClientForTests(
          makeOriginEvidenceClient(() => Promise.reject(err))
        );
        const res = await originEvidenceRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          makeValidContext()
        );
        await assert503Unavailable(res, label);
      }

      // Real unconfigured Supabase client throw from getRateClient()
      const prevPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevUrl = process.env.SUPABASE_URL;
      const prevPublicKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      const prevKey = process.env.SUPABASE_ANON_KEY;
      try {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        delete process.env.SUPABASE_URL;
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        delete process.env.SUPABASE_ANON_KEY;
        setRateClientForTests(null);
        resetRateClientForTests();

        const res = await originEvidenceRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          makeValidContext()
        );
        await assert503Unavailable(
          res,
          'real unconfigured getRateClient() env error'
        );
      } finally {
        if (prevPublicUrl === undefined) {
          delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        } else {
          process.env.NEXT_PUBLIC_SUPABASE_URL = prevPublicUrl;
        }
        if (prevUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = prevUrl;
        if (prevPublicKey === undefined) {
          delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        } else {
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevPublicKey;
        }
        if (prevKey === undefined) delete process.env.SUPABASE_ANON_KEY;
        else process.env.SUPABASE_ANON_KEY = prevKey;
        resetRateClientForTests();
      }
    });
  });

  it('keeps non-outage 500, malformed envelopes, integrity mismatch, hostile errors, circular causes, proto pollution, and pre-upstream throws at 500, and preserves PGRST205/42P01 404', async () => {
    const throwingCodeErr = Object.defineProperty({}, 'code', {
      enumerable: true,
      get() {
        throw new Error('throwing code getter');
      },
    });
    const throwingMessageErr = Object.defineProperty(
      { code: 'PGRST002' },
      'message',
      {
        enumerable: true,
        get() {
          throw new Error('throwing message getter');
        },
      }
    );
    const circularErr: Record<string, unknown> = {
      message: 'non-transient loop',
    };
    circularErr.cause = circularErr;

    const ownProtoOutageErr: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"code":"PGRST002","message":"outage"}'
    );

    const failClosed500Envelopes: ReadonlyArray<{
      label: string;
      response: unknown;
    }> = [
      {
        label: 'error-less HTTP 500',
        response: { data: null, error: null, status: 500 },
      },
      {
        label: 'non-transient DB 500 (42703 column drift)',
        response: {
          data: null,
          error: {
            code: '42703',
            message: 'column canonical_jcs_bytes does not exist',
          },
          status: 500,
        },
      },
      {
        label: 'non-transient DB 500 (22P02 invalid syntax)',
        response: {
          data: null,
          error: { code: '22P02', message: 'invalid input syntax' },
          status: 500,
        },
      },
      {
        label: 'malformed null envelope',
        response: null,
      },
      {
        label: 'integrity hash mismatch',
        response: {
          data: {
            ...VALID_ATTESTATION_ROW,
            canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson.replace(
              '"VN"',
              '"US"'
            ),
          },
          error: null,
          status: 200,
        },
      },
      {
        label: '503 paired with throwing code getter error',
        response: { data: null, error: throwingCodeErr, status: 503 },
      },
      {
        label: '503 paired with throwing message getter error',
        response: { data: null, error: throwingMessageErr, status: 503 },
      },
      {
        label: '503 paired with revoked Proxy error',
        response: {
          data: null,
          error: makeRevokedProxy({ code: 'PGRST002' }),
          status: 503,
        },
      },
      {
        label: '500 paired with circular cause non-outage error',
        response: { data: null, error: circularErr, status: 500 },
      },
      {
        label: '500 paired with own __proto__ PGRST002 error',
        response: { data: null, error: ownProtoOutageErr, status: 500 },
      },
      {
        label:
          '500 paired with explicit non-transient 22P02 whose message mentions ECONNRESET',
        response: {
          data: null,
          error: {
            code: '22P02',
            message: 'invalid input syntax: "ECONNRESET"',
          },
          status: 500,
        },
      },
      {
        label: '500 paired with PGRST002 whose cause is a revoked Proxy',
        response: {
          data: null,
          error: {
            code: 'PGRST002',
            cause: makeRevokedProxy({ message: 'nested' }),
          },
          status: 500,
        },
      },
      {
        label: '503 paired with revoked function Proxy error',
        response: {
          data: null,
          error: makeRevokedProxy(() => undefined),
          status: 503,
        },
      },
      {
        label: '503 paired with primitive boolean false error',
        response: { data: null, error: false, status: 503 },
      },
      {
        label: '503 paired with empty string error',
        response: { data: null, error: '', status: 503 },
      },
      {
        label: 'contradictory status 200 with RateDataUnavailableError',
        response: {
          data: null,
          error: new RateDataUnavailableError('db', { message: 'odd' }),
          status: 200,
        },
      },
      {
        label: 'contradictory status 404 with PGRST002',
        response: {
          data: null,
          error: { code: 'PGRST002', message: 'schema cache' },
          status: 404,
        },
      },
      {
        label: 'contradictory status 429 with 57014',
        response: {
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 429,
        },
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of failClosed500Envelopes) {
        setRateClientForTests(makeOriginEvidenceClient(() => tc.response));
        const res = await originEvidenceRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          makeValidContext()
        );
        await assert500Internal(res, tc.label);
      }

      // Hostile pre-upstream request.headers getter throwing TypeError('fetch failed')
      // must NOT spoof 503 SERVICE_UNAVAILABLE.
      const hostilePreUpstreamReq = {
        get headers() {
          throw new TypeError('fetch failed');
        },
        url: BASE_URL,
      } as unknown as NextRequest;
      const preUpstreamRes = await originEvidenceRoute.GET(
        hostilePreUpstreamReq,
        makeValidContext()
      );
      await assert500Internal(
        preUpstreamRes,
        'hostile pre-upstream headers getter throwing fetch failed'
      );

      // Object.prototype pollution of code/name/message cannot spoof 503
      await withPollutedObjectProto(
        {
          code: {
            value: 'PGRST002',
            writable: true,
            enumerable: true,
            configurable: true,
          },
          name: {
            value: 'AbortError',
            writable: true,
            enumerable: true,
            configurable: true,
          },
          message: {
            value: 'fetch failed',
            writable: true,
            enumerable: true,
            configurable: true,
          },
        },
        async () => {
          setRateClientForTests(
            makeOriginEvidenceClient(() => ({
              data: null,
              error: {},
              status: 500,
            }))
          );
          const pollutedRes = await originEvidenceRoute.GET(
            new NextRequest(BASE_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeValidContext()
          );
          await assert500Internal(
            pollutedRes,
            'polluted Object.prototype error fields must not spoof 503'
          );
        }
      );

      // Genuine pre-rollout PGRST205 (404) and 42P01 (400) remain 404 with 60s CDN cache
      for (const missingEnv of [
        {
          data: null,
          error: {
            code: 'PGRST205',
            message:
              'Could not find the table rate.product_attestations in the schema cache',
          },
          status: 404,
        },
        {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.product_attestations" does not exist',
          },
          status: 400,
        },
      ]) {
        setRateClientForTests(makeOriginEvidenceClient(() => missingEnv));
        const res404 = await originEvidenceRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          makeValidContext()
        );
        assert.equal(res404.status, 404);
        assert.equal(
          res404.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=120'
        );
        const body = (await res404.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'EVIDENCE_NOT_FOUND');
      }
    });
  });

  it('rejects percent-encoded %00/%0A and nextUrl.searchParams control-char query entries with 400 INVALID_QUERY without charging inspectRateLimiter', async () => {
    let queryCalls = 0;
    setRateClientForTests(
      makeOriginEvidenceClient(() => {
        queryCalls += 1;
        return {
          data: VALID_ATTESTATION_ROW,
          error: null,
          status: 200,
        };
      })
    );

    const sharedIp = nextIp();
    const mkHeaders = () => new Headers({ 'x-forwarded-for': sharedIp });

    const controlCharRequests: ReadonlyArray<[string, NextRequest]> = [
      [
        'percent-encoded %00 in query value on NextRequest',
        new NextRequest(`${BASE_URL}?chain=mainnet%00`, {
          headers: mkHeaders(),
        }),
      ],
      [
        'percent-encoded %0A in query value on NextRequest',
        new NextRequest(`${BASE_URL}?chain=mainnet%0A`, {
          headers: mkHeaders(),
        }),
      ],
      [
        'percent-encoded %0D in query value on NextRequest',
        new NextRequest(`${BASE_URL}?foo=bar%0Dbaz`, {
          headers: mkHeaders(),
        }),
      ],
      [
        'percent-encoded %00 in query key on NextRequest',
        new NextRequest(`${BASE_URL}?ch%00ain=mainnet`, {
          headers: mkHeaders(),
        }),
      ],
      [
        'percent-encoded %0A in query key on request.url',
        {
          headers: mkHeaders(),
          url: `${BASE_URL}?foo%0Abar=1`,
        } as unknown as NextRequest,
      ],
      [
        'percent-encoded %00 in nextUrl.href',
        {
          headers: mkHeaders(),
          nextUrl: {
            href: `${BASE_URL}?chain=mainnet%00`,
            searchParams: new URLSearchParams('chain=mainnet'),
          },
          url: BASE_URL,
        } as unknown as NextRequest,
      ],
      [
        'percent-encoded %09 (TAB) in ignored __proto__ value',
        new NextRequest(`${BASE_URL}?__proto__=val%09ue`, {
          headers: mkHeaders(),
        }),
      ],
      [
        'percent-encoded %7F (DEL) in empty-key value',
        new NextRequest(`${BASE_URL}?=bad%7Fval`, {
          headers: mkHeaders(),
        }),
      ],
      [
        'NUL control char in nextUrl.searchParams value',
        {
          headers: mkHeaders(),
          nextUrl: {
            href: BASE_URL,
            searchParams: {
              entries: () => [['chain', 'mainnet\u0000']],
            },
          },
          url: BASE_URL,
        } as unknown as NextRequest,
      ],
      [
        'LF control char in nextUrl.searchParams key',
        {
          headers: mkHeaders(),
          nextUrl: {
            href: BASE_URL,
            searchParams: {
              entries: () => [['chain\n', 'mainnet']],
            },
          },
          url: BASE_URL,
        } as unknown as NextRequest,
      ],
      [
        'CR control char in URLSearchParams instance on nextUrl.searchParams',
        {
          headers: mkHeaders(),
          nextUrl: {
            href: BASE_URL,
            searchParams: new URLSearchParams({ extra: 'a\rb' }),
          },
          url: BASE_URL,
        } as unknown as NextRequest,
      ],
    ];

    // Send 33 invalid requests (exceeding the 30/min inspectRateLimiter limit)
    // to prove none of them charge the rate limiter.
    for (let round = 0; round < 3; round += 1) {
      for (const [label, req] of controlCharRequests) {
        const res = await originEvidenceRoute.GET(req, makeValidContext());
        assert.equal(
          res.status,
          400,
          `${label} (round ${round}): expected 400`
        );
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
        assert.equal(
          res.headers.get('ratelimit-remaining'),
          '30',
          `${label}: must fail fast before decrementing inspectRateLimiter`
        );
        assert.deepEqual(await res.json(), {
          ok: false,
          code: 'INVALID_QUERY',
          error: 'Invalid request query',
        });
      }
    }

    assert.equal(
      queryCalls,
      0,
      'rejected control-char queries must never reach Supabase'
    );

    // Same IP still has untouched inspect quota and serves 200 immutable verbatim bytes.
    const validRes = await originEvidenceRoute.GET(
      new NextRequest(BASE_URL, { headers: mkHeaders() }),
      makeValidContext()
    );
    assert.equal(validRes.status, 200);
    assert.equal(
      computeSha256Hex(new Uint8Array(await validRes.arrayBuffer())),
      SAMPLE_ATTESTATION.payload.certBundleHash
    );
    assert.equal(queryCalls, 1);
  });

  it('keeps route.ts and route-wave186.test.ts free of Unicode em/en-dashes', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const routeSrc = readFileSync(join(testDir, '..', 'route.ts'), 'utf8');
    const testSrc = readFileSync(
      join(testDir, 'route-wave186.test.ts'),
      'utf8'
    );
    assert.equal(
      EM_EN_DASH_RE.test(routeSrc),
      false,
      'route.ts must not contain U+2013 or U+2014'
    );
    assert.equal(
      EM_EN_DASH_RE.test(testSrc),
      false,
      'route-wave186.test.ts must not contain U+2013 or U+2014'
    );
  });
});
