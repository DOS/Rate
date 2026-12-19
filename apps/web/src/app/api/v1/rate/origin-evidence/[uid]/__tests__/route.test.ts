import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  buildOriginAttestationPayload,
  computeSha256Hex,
} from '@/lib/product-origin-attestation';
import { resetRateClientForTests } from '@/lib/rate-api';
import * as route from '../route';

const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c';

const SAMPLE_BUILT = buildOriginAttestationPayload({
  masterProductId: '22222222-2222-4222-8222-222222222221',
  gtin14: '8934563138165',
  originCountry: 'VN',
  dosOrgId: '99999999-9999-4999-8999-999999999991',
  enterpriseTaxId: '0312345678',
  now: 1_800_000_000,
  verifiedAt: 1_800_000_000,
  expirationTime: 1_802_592_000,
  certifications: [
    {
      certType: 'vn_cbmp',
      certNumber: 'CBMP-001/26/CBMP-QLD',
      issuingAuthority: 'Drug Administration of Vietnam (DAV)',
      holderName: 'Cong ty TNHH DermoPure Viet Nam',
      issuedAt: '2026-01-15',
      expiresAt: '2030-01-15',
      officialLookupUrl: 'https://dav.gov.vn/tra-cuu-my-pham',
      verificationStatus: 'authority_matched',
      provenance: 'regulatory_registry',
    },
  ],
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withStubbedSupabase<T>(
  handler: (url: URL) => Response,
  fn: () => Promise<T>
): Promise<T> {
  const prevFetch = globalThis.fetch;
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'stub-anon-key';
  resetRateClientForTests();

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );
    return handler(url);
  }) as typeof fetch;

  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
    resetRateClientForTests();
  }
}

describe('GET /api/v1/rate/origin-evidence/[uid] (DOS/Rate#4358)', () => {
  it('returns 204 CORS headers exposing X-Content-SHA256 on OPTIONS', async () => {
    const res = await route.OPTIONS();
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(
      res.headers
        .get('access-control-expose-headers')
        ?.includes('X-Content-SHA256')
    );
  });

  it('rejects invalid UID formats with 400 + Cache-Control: no-store', async () => {
    for (const badUid of [
      '',
      'not-a-uid',
      '0x1234',
      SAMPLE_UID.slice(2),
      `${SAMPLE_UID}ff`,
      `${SAMPLE_UID}.txt`,
      `${SAMPLE_UID}.json.json`,
      `../${SAMPLE_UID}.json`,
    ]) {
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/origin-evidence/${encodeURIComponent(badUid)}`,
        { headers: { 'x-forwarded-for': '203.0.113.20' } }
      );
      const res = await route.GET(req, {
        params: Promise.resolve({ uid: badUid }),
      });
      assert.equal(res.status, 400, `uid=${badUid} must return 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_ATTESTATION_UID');
    }
  });

  it('returns graceful 404 with short CDN cache when table does not exist yet (PGRST205 / 42P01)', async () => {
    for (const missingErr of [
      {
        code: 'PGRST205',
        message:
          'Could not find the table rate.product_attestations in the schema cache',
      },
      {
        code: '42P01',
        message: 'relation "rate.product_attestations" does not exist',
      },
    ]) {
      await withStubbedSupabase(
        () => jsonResponse(404, missingErr),
        async () => {
          const req = new NextRequest(
            `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
            { headers: { 'x-forwarded-for': '203.0.113.21' } }
          );
          const res = await route.GET(req, {
            params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
          });
          assert.equal(res.status, 404);
          assert.equal(
            res.headers.get('cache-control'),
            'public, s-maxage=60, stale-while-revalidate=120'
          );
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'EVIDENCE_NOT_FOUND');
        }
      );
    }
  });

  it('returns 404 with short CDN cache when attestation row is not found', async () => {
    await withStubbedSupabase(
      () =>
        new Response(JSON.stringify(null), {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.pgrst.object+json' },
        }),
      async () => {
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}`,
          { headers: { 'x-forwarded-for': '203.0.113.22' } }
        );
        const res = await route.GET(req, {
          params: Promise.resolve({ uid: SAMPLE_UID }),
        });
        assert.equal(res.status, 404);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=120'
        );
      }
    );
  });

  it('returns 500 on column-drift errors (42703) instead of swallowing them as 404', async () => {
    await withStubbedSupabase(
      () =>
        jsonResponse(400, {
          code: '42703',
          message:
            'column product_attestations.canonical_jcs_bytes does not exist',
        }),
      async () => {
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          { headers: { 'x-forwarded-for': '203.0.113.23' } }
        );
        const res = await route.GET(req, {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }
    );
  });

  it('fails closed with 500 when stored canonical_jcs_bytes SHA-256 mismatches evidence_bundle_hash', async () => {
    const tamperedBytes = SAMPLE_BUILT.canonicalJcsJson.replace('"VN"', '"US"');
    await withStubbedSupabase(
      () =>
        jsonResponse(200, {
          attestation_uid: SAMPLE_UID,
          evidence_bundle_hash: SAMPLE_BUILT.payload.certBundleHash,
          canonical_jcs_bytes: tamperedBytes,
        }),
      async () => {
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          { headers: { 'x-forwarded-for': '203.0.113.24' } }
        );
        const res = await route.GET(req, {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'EVIDENCE_INTEGRITY_MISMATCH');
      }
    );
  });

  it('serves exact immutable canonical_jcs_bytes verbatim with SHA-256 header for both bare UID and .json suffix', async () => {
    const queriedUrls: URL[] = [];
    await withStubbedSupabase(
      (url) => {
        queriedUrls.push(url);
        return jsonResponse(200, {
          attestation_uid: SAMPLE_UID,
          evidence_bundle_hash: SAMPLE_BUILT.payload.certBundleHash,
          canonical_jcs_bytes: SAMPLE_BUILT.canonicalJcsJson,
        });
      },
      async () => {
        const upperUidParam = `${SAMPLE_UID.toUpperCase().replace('0X', '0x')}.json`;
        for (const uidParam of [SAMPLE_UID, upperUidParam]) {
          const req = new NextRequest(
            `https://rate.vn/api/v1/rate/origin-evidence/${uidParam}`,
            { headers: { 'x-forwarded-for': '203.0.113.25' } }
          );
          const res = await route.GET(req, {
            params: Promise.resolve({ uid: uidParam }),
          });
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('content-type'),
            'application/json; charset=utf-8'
          );
          assert.equal(
            res.headers.get('cache-control'),
            'public, max-age=31536000, immutable'
          );
          assert.equal(
            res.headers.get('x-content-sha256'),
            SAMPLE_BUILT.payload.certBundleHash
          );
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('access-control-allow-origin'), '*');

          const buf = new Uint8Array(await res.arrayBuffer());
          assert.equal(
            computeSha256Hex(buf),
            SAMPLE_BUILT.payload.certBundleHash
          );
          // Verbatim raw bytes: zero re-serialization or pretty-printing.
          assert.equal(
            Buffer.from(buf).toString('utf8'),
            SAMPLE_BUILT.canonicalJcsJson
          );
        }
      }
    );

    assert.equal(queriedUrls.length, 2);
    for (const url of queriedUrls) {
      assert.equal(url.pathname, '/rest/v1/product_attestations');
      assert.equal(url.searchParams.get('chain_id'), 'eq.7979');
      assert.equal(url.searchParams.get('attestation_uid'), `eq.${SAMPLE_UID}`);
    }
  });

  it('filters by chain_id for ?chain=mainnet|testnet|7979|3939 (DOS/Rate#4366)', async () => {
    const cases: Array<{ query: string; expectedChainId: string }> = [
      { query: '', expectedChainId: 'eq.7979' },
      { query: '?chain=mainnet', expectedChainId: 'eq.7979' },
      { query: '?chain=MAINNET', expectedChainId: 'eq.7979' },
      { query: '?chain=7979', expectedChainId: 'eq.7979' },
      { query: '?chain=testnet', expectedChainId: 'eq.3939' },
      { query: '?chain=Testnet', expectedChainId: 'eq.3939' },
      { query: '?chain=3939', expectedChainId: 'eq.3939' },
    ];

    for (const [idx, testCase] of cases.entries()) {
      const queriedUrls: URL[] = [];
      await withStubbedSupabase(
        (url) => {
          queriedUrls.push(url);
          return jsonResponse(200, {
            attestation_uid: SAMPLE_UID,
            evidence_bundle_hash: SAMPLE_BUILT.payload.certBundleHash,
            canonical_jcs_bytes: SAMPLE_BUILT.canonicalJcsJson,
          });
        },
        async () => {
          const req = new NextRequest(
            `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json${testCase.query}`,
            { headers: { 'x-forwarded-for': `203.0.113.${30 + idx}` } }
          );
          const res = await route.GET(req, {
            params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
          });
          assert.equal(
            res.status,
            200,
            `query=${testCase.query} must return 200`
          );
        }
      );
      assert.equal(queriedUrls.length, 1);
      assert.equal(
        queriedUrls[0]?.searchParams.get('chain_id'),
        testCase.expectedChainId,
        `query=${testCase.query} must filter chain_id=${testCase.expectedChainId}`
      );
      assert.equal(
        queriedUrls[0]?.searchParams.get('attestation_uid'),
        `eq.${SAMPLE_UID}`
      );
    }
  });

  it('rejects invalid or duplicate ?chain query parameters with 400 INVALID_CHAIN_PARAM + Cache-Control: no-store', async () => {
    const invalidQueries = [
      '?chain=',
      '?chain=sepolia',
      '?chain=1',
      '?chain=7979.0',
      '?chain=0x1f2b',
      '?chain=mainnet&chain=testnet',
    ];
    for (const [idx, query] of invalidQueries.entries()) {
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json${query}`,
        { headers: { 'x-forwarded-for': `203.0.113.${50 + idx}` } }
      );
      const res = await route.GET(req, {
        params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
      });
      assert.equal(res.status, 400, `query=${query} must return 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_CHAIN_PARAM');
    }
  });
});
