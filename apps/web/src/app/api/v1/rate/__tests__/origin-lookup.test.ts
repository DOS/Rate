import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { resetOriginSchemaCacheForTests } from '@/lib/product-origin-profile';
import { resetRateClientForTests } from '@/lib/rate-api';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import * as route from '../origin-lookup/route';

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
    resetOriginSchemaCacheForTests();
  }
}

describe('GET /api/v1/rate/origin-lookup (DOS/Rate#4334)', () => {
  beforeEach(() => {
    resetOriginSchemaCacheForTests();
  });

  afterEach(() => {
    resetOriginSchemaCacheForTests();
  });
  it('returns 204 CORS headers on OPTIONS', async () => {
    const res = await route.OPTIONS();
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  it('strictly rejects 15-digit IMEI, IMEI-prefixed strings, and serial numbers with 400 + no-store', async () => {
    for (const [code, expectedCode] of [
      ['356938035643809', 'IMEI_NOT_ALLOWED'],
      ['IMEI:356938035643809', 'IMEI_NOT_ALLOWED'],
      ['3569380356438091', 'IMEI_NOT_ALLOWED'],
      ['F2LZN123ABCD', 'INVALID_GTIN'],
      ['8934563138164', 'INVALID_GTIN'],
      ['', 'INVALID_GTIN'],
    ] as const) {
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/origin-lookup?code=${encodeURIComponent(code)}`,
        { headers: { 'x-forwarded-for': '203.0.113.10' } }
      );
      const res = await route.GET(req);
      assert.equal(res.status, 400, `code=${code} should return 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as {
        ok: boolean;
        code: string;
        error: string;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, expectedCode);
    }
  });

  it('returns 200 graceful fallback when origin tables are not rolled out yet (PGRST205)', async () => {
    await withStubbedSupabase(
      () =>
        jsonResponse(404, {
          code: 'PGRST205',
          message:
            'Could not find the table rate.product_identifiers in the schema cache',
        }),
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.11' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=120'
        );
        const body = (await res.json()) as {
          ok: boolean;
          data: { matched: boolean; schemaReady: boolean; gtin: string };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, false);
        assert.equal(body.data.schemaReady, false);
        assert.equal(body.data.gtin, '8934563138165');
      }
    );
  });

  it('returns 200 matched master product summary with strictly 5-star ratings only', async () => {
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000000099',
              master_product_id: '22222222-2222-4222-8222-222222222221',
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: 'VN/A',
              gs1_prefix_country: 'VN',
              country_of_origin: 'CN',
              authorized_distributor: 'Apple Vietnam LLC',
              provenance: 'brand_official',
              source_url: 'https://www.apple.com/vn/',
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: '22222222-2222-4222-8222-222222222221',
              slug: 'iphone-16-pro-max-256gb',
              name: 'iPhone 16 Pro Max 256GB',
              brand: 'Apple',
              model: 'iPhone 16 Pro Max',
              category_id: null,
              status: 'published',
              rating_score: 4.8,
              user_rating_weighted: 4.8,
              average_rating: 4.8,
              expert_rating: 8.6,
              total_reviews: 25,
              authentic_review_count: 24,
              min_price: 28990000,
              merchant_count: 5,
              thumbnail: 'https://cdn.rate.vn/products/iphone-16-pro-max.webp',
              images: null,
              metadata: { category_slug: 'smartphones' },
              specifications: { category_slug: 'smartphones' },
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_certifications') {
          return jsonResponse(200, []);
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.12' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=900'
        );
        const text = await res.text();
        assert.equal(text.includes('expert_score_10'), false);
        assert.equal(text.includes('expertRating10'), false);
        const body = JSON.parse(text) as {
          ok: boolean;
          data: {
            matched: boolean;
            schemaReady: boolean;
            match: {
              slug: string;
              thumbnailUrl: string | null;
              merchantCount: number | null;
              userRating5: number | null;
              expertRating5: number | null;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.equal(body.data.schemaReady, true);
        assert.equal(body.data.match.slug, 'iphone-16-pro-max-256gb');
        assert.equal(
          body.data.match.thumbnailUrl,
          'https://cdn.rate.vn/products/iphone-16-pro-max.webp'
        );
        assert.equal(body.data.match.merchantCount, 5);
        assert.equal(body.data.match.userRating5, 4.8);
        assert.equal(body.data.match.expertRating5, 4.3);
      }
    );
  });

  it('returns 500 on 42703 column-drift errors instead of silently degrading as schemaReady: false (DOS/Rate#4349)', async () => {
    await withStubbedSupabase(
      () =>
        jsonResponse(400, {
          code: '42703',
          message: 'column product_identifiers.market_code does not exist',
        }),
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.13' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }
    );
  });

  it('lowers matched CDN cache to s-maxage=60, stale-while-revalidate=60 when certifications are present and orders cert query deterministically (DOS/Rate#4356)', async () => {
    let certRequestUrl: URL | null = null;
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000000199',
              master_product_id: '22222222-2222-4222-8222-222222222199',
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: 'VN/A',
              gs1_prefix_country: 'VN',
              country_of_origin: 'VN',
              authorized_distributor: 'Official VN',
              provenance: 'brand_official',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: '22222222-2222-4222-8222-222222222199',
              slug: 'certified-serum-50ml',
              name: 'Certified Serum 50ml',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.6,
              user_rating_weighted: 4.6,
              average_rating: 4.6,
              expert_rating: null,
              total_reviews: 12,
              authentic_review_count: 12,
              min_price: 450000,
              merchant_count: 3,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'cosmetics' },
              specifications: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_certifications') {
          certRequestUrl = url;
          return jsonResponse(200, [
            {
              id: '20000000-0000-4000-8000-000000000199',
              master_product_id: '22222222-2222-4222-8222-222222222199',
              item_id: null,
              cert_type: 'vn_cbmp',
              cert_number: '123456/26/CBMP-QLD',
              issuing_authority: 'DAV (MOH Vietnam)',
              holder_name: 'RateBrand VN',
              holder_business_id: null,
              issued_at: '2026-01-10',
              expires_at: '2031-01-10',
              vietnamese_sub_label_required: true,
              official_lookup_url: 'https://dav.gov.vn/lookup',
              verification_status: 'authority_matched',
              provenance: 'regulatory_registry',
              notes: null,
            },
          ]);
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.14' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=60'
        );
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matched: boolean;
            schemaReady: boolean;
            match: { certifications: { certNumber: string }[] };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.equal(body.data.match.certifications.length, 1);
        assert.equal(
          body.data.match.certifications[0]?.certNumber,
          '123456/26/CBMP-QLD'
        );
        assert.ok(certRequestUrl);
        assert.equal(certRequestUrl.searchParams.get('limit'), '50');
        assert.equal(
          certRequestUrl.searchParams.get('order'),
          'verification_status.asc,id.asc'
        );
      }
    );
  });

  it('keeps standard 300s CDN cache for unmatched schema-ready lookups and short-circuits repeated PGRST205 lookups within TTL (DOS/Rate#4356)', async () => {
    await withStubbedSupabase(
      () => jsonResponse(200, []),
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.15' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=900'
        );
      }
    );

    let fetchCalls = 0;
    await withStubbedSupabase(
      () => {
        fetchCalls += 1;
        return jsonResponse(404, {
          code: 'PGRST205',
          message:
            'Could not find the table rate.product_identifiers in the schema cache',
        });
      },
      async () => {
        const req1 = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.16' } }
        );
        const res1 = await route.GET(req1);
        assert.equal(res1.status, 200);
        assert.equal(
          res1.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=120'
        );
        assert.equal(fetchCalls, 1);

        const req2 = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.17' } }
        );
        const res2 = await route.GET(req2);
        assert.equal(res2.status, 200);
        assert.equal(
          res2.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=120'
        );
        assert.equal(fetchCalls, 1);
      }
    );
  });

  it('exposes optional DOS Chain attestation summary with 60s CDN cache and degrades gracefully on PGRST205 (DOS/Rate#4365)', async () => {
    const sampleUid =
      '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c';
    const sampleSchemaUid =
      '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001';
    const sampleBundleHash =
      '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8';
    const sampleTxHash =
      '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f';

    // 1. With active DOS Chain attestation row (and zero certifications): lowers cache to 60s and returns attestation
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000000299',
              master_product_id: '22222222-2222-4222-8222-222222222299',
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: 'VN/A',
              gs1_prefix_country: 'VN',
              country_of_origin: 'CN',
              authorized_distributor: 'Apple Vietnam LLC',
              provenance: 'brand_official',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: '22222222-2222-4222-8222-222222222299',
              slug: 'attested-device',
              name: 'Attested Device',
              brand: 'Apple',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.9,
              user_rating_weighted: 4.9,
              average_rating: 4.9,
              expert_rating: 9.0,
              total_reviews: 40,
              authentic_review_count: 40,
              min_price: 25990000,
              merchant_count: 4,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'smartphones' },
              specifications: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_attestations') {
          return jsonResponse(200, [
            {
              attestation_uid: sampleUid,
              chain_id: 7979,
              schema_uid: sampleSchemaUid,
              evidence_bundle_hash: sampleBundleHash,
              tx_hash: sampleTxHash,
              verifier_tier: 1,
              active_cert_count: 1,
              status: 'active',
              revoked_at: null,
              revocation_reason: null,
              superseded_by_uid: null,
              expires_at: '2028-12-19T00:00:00Z',
              created_at: '2026-12-19T00:00:00Z',
            },
          ]);
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.18' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=60'
        );
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matched: boolean;
            match: {
              attestation: {
                attestationUid: string;
                chainId: number;
                status: string;
              } | null;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.equal(body.data.match.attestation?.attestationUid, sampleUid);
        assert.equal(body.data.match.attestation?.chainId, 7979);
        assert.equal(body.data.match.attestation?.status, 'active');
      }
    );

    // 2. When product_attestations returns PGRST205, lookup still returns 200 matched with attestation: null
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000000299',
              master_product_id: '22222222-2222-4222-8222-222222222299',
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: 'VN/A',
              gs1_prefix_country: 'VN',
              country_of_origin: 'CN',
              authorized_distributor: null,
              provenance: 'brand_official',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: '22222222-2222-4222-8222-222222222299',
              slug: 'pre-att-table-device',
              name: 'Pre Att Table Device',
              brand: 'Apple',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.7,
              user_rating_weighted: 4.7,
              average_rating: 4.7,
              expert_rating: null,
              total_reviews: 5,
              authentic_review_count: 5,
              min_price: 20000000,
              merchant_count: 2,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'smartphones' },
              specifications: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_attestations') {
          return jsonResponse(404, {
            code: 'PGRST205',
            message:
              'Could not find the table rate.product_attestations in the schema cache',
          });
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.19' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matched: boolean;
            schemaReady: boolean;
            match: { attestation: unknown };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.equal(body.data.schemaReady, true);
        assert.equal(body.data.match.attestation, null);
      }
    );
  });

  it('sets Cache-Control: no-store when fresh=1 is passed so live verification bypasses edge CDN cache (DOS/Rate#4374)', async () => {
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000000399',
              master_product_id: '22222222-2222-4222-8222-222222222399',
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: 'VN/A',
              gs1_prefix_country: 'VN',
              country_of_origin: 'CN',
              authorized_distributor: null,
              provenance: 'brand_official',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: '22222222-2222-4222-8222-222222222399',
              slug: 'fresh-check-device',
              name: 'Fresh Check Device',
              brand: 'Apple',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.8,
              user_rating_weighted: 4.8,
              average_rating: 4.8,
              expert_rating: null,
              total_reviews: 10,
              authentic_review_count: 10,
              min_price: 20000000,
              merchant_count: 2,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'smartphones' },
              specifications: null,
            },
          ]);
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
          { headers: { 'x-forwarded-for': '203.0.113.20' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('ratelimit-limit'), '10');
        assert.equal(res.headers.get('ratelimit-policy'), '10;w=60');
      }
    );
  });

  it('enforces a dedicated stricter 10 req/min rate limit on ?fresh=1 CDN bypass while preserving 429/Retry-After and normal cached lookups (DOS/Rate#4385)', async () => {
    await withStubbedSupabase(
      () => jsonResponse(200, []),
      async () => {
        const attackerIp = '203.0.113.21';
        for (let i = 0; i < 10; i += 1) {
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
            { headers: { 'x-forwarded-for': attackerIp } }
          );
          const res = await route.GET(req);
          assert.equal(res.status, 200, `fresh request #${i + 1} should pass`);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('ratelimit-limit'), '10');
          assert.equal(res.headers.get('ratelimit-remaining'), String(9 - i));
        }

        // 11th ?fresh=1 request hits the dedicated 10 req/min wall with 429 + no-store + Retry-After
        const blockedReq = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
          { headers: { 'x-forwarded-for': attackerIp } }
        );
        const blockedRes = await route.GET(blockedReq);
        assert.equal(blockedRes.status, 429);
        assert.equal(blockedRes.headers.get('cache-control'), 'no-store');
        assert.equal(blockedRes.headers.get('ratelimit-limit'), '10');
        assert.equal(blockedRes.headers.get('ratelimit-remaining'), '0');
        const retryAfter = Number(blockedRes.headers.get('retry-after'));
        assert.ok(
          Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 60
        );
        assert.ok(
          blockedRes.headers
            .get('access-control-expose-headers')
            ?.includes('Retry-After')
        );
        const blockedBody = (await blockedRes.json()) as {
          ok: boolean;
          code: string;
        };
        assert.equal(blockedBody.ok, false);
        assert.equal(blockedBody.code, 'RATE_LIMIT_EXCEEDED');

        // Normal cached lookup from the same IP still passes (inspect bucket has remaining capacity)
        const cachedReq = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': attackerIp } }
        );
        const cachedRes = await route.GET(cachedReq);
        assert.equal(cachedRes.status, 200);
        assert.equal(
          cachedRes.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=900'
        );
        assert.equal(cachedRes.headers.get('ratelimit-limit'), '30');

        // Different IP still has its own fresh=1 bucket
        const otherIpReq = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
          { headers: { 'x-forwarded-for': '203.0.113.22' } }
        );
        const otherIpRes = await route.GET(otherIpReq);
        assert.equal(otherIpRes.status, 200);
        assert.equal(otherIpRes.headers.get('cache-control'), 'no-store');
        assert.equal(otherIpRes.headers.get('ratelimit-remaining'), '9');
      }
    );
  });

  it('emits consistent tighter-bucket headers when general inspect quota is tighter than ?fresh=1 (DOS/Rate#4385)', async () => {
    await withStubbedSupabase(
      () => jsonResponse(200, []),
      async () => {
        const heavyIp = '203.0.113.23';
        for (let i = 0; i < 25; i += 1) {
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
            { headers: { 'x-forwarded-for': heavyIp } }
          );
          const res = await route.GET(req);
          assert.equal(res.status, 200);
        }

        // Now inspect has 5 remaining (becomes 4 after this request) while fresh has 10 (becomes 9).
        // The response must emit consistent RateLimit-Limit/Policy/Remaining from the tighter inspect bucket.
        const freshReq = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
          { headers: { 'x-forwarded-for': heavyIp } }
        );
        const freshRes = await route.GET(freshReq);
        assert.equal(freshRes.status, 200);
        assert.equal(freshRes.headers.get('cache-control'), 'no-store');
        assert.equal(freshRes.headers.get('ratelimit-limit'), '30');
        assert.equal(freshRes.headers.get('ratelimit-policy'), '30;w=60');
        assert.equal(freshRes.headers.get('ratelimit-remaining'), '4');
      }
    );
  });

  it('validates GTIN before consuming ?fresh=1 quota so invalid/IMEI requests return 400 without burning the 10 req/min live budget (DOS/Rate#4390)', async () => {
    let supabaseCalls = 0;
    await withStubbedSupabase(
      () => {
        supabaseCalls += 1;
        return jsonResponse(200, []);
      },
      async () => {
        const clientIp = '203.0.113.24';
        const invalidCases = [
          ['', 'INVALID_GTIN'],
          ['356938035643809', 'IMEI_NOT_ALLOWED'],
          ['IMEI:356938035643809', 'IMEI_NOT_ALLOWED'],
          ['3569380356438091', 'IMEI_NOT_ALLOWED'],
          ['8934563138164', 'INVALID_GTIN'],
          ['F2LZN123ABCD', 'INVALID_GTIN'],
          ['1234', 'INVALID_GTIN'],
        ] as const;

        // Send 7 malformed/IMEI ?fresh=1 requests (including missing code)
        for (const [code, expectedCode] of invalidCases) {
          const url =
            code === ''
              ? 'https://rate.vn/api/v1/rate/origin-lookup?fresh=1'
              : `https://rate.vn/api/v1/rate/origin-lookup?code=${encodeURIComponent(code)}&fresh=1`;
          const req = new NextRequest(url, {
            headers: { 'x-forwarded-for': clientIp },
          });
          const res = await route.GET(req);
          assert.equal(
            res.status,
            400,
            `fresh invalid code=${code} must return 400`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
          // General inspect limiter (30/min) applies, NOT the 10/min fresh limiter
          assert.equal(res.headers.get('ratelimit-limit'), '30');
          assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, expectedCode);
        }
        assert.equal(
          supabaseCalls,
          0,
          'invalid ?fresh=1 requests must never hit Supabase'
        );

        // All 10 valid ?fresh=1 requests from the exact same IP must still succeed
        for (let i = 0; i < 10; i += 1) {
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
            { headers: { 'x-forwarded-for': clientIp } }
          );
          const res = await route.GET(req);
          assert.equal(
            res.status,
            200,
            `valid fresh request #${i + 1} must still have full fresh quota`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('ratelimit-limit'), '10');
          assert.equal(res.headers.get('ratelimit-remaining'), String(9 - i));
        }

        // 11th valid ?fresh=1 request hits the 10/min live quota wall
        const blockedReq = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
          { headers: { 'x-forwarded-for': clientIp } }
        );
        const blockedRes = await route.GET(blockedReq);
        assert.equal(blockedRes.status, 429);
        assert.equal(blockedRes.headers.get('ratelimit-limit'), '10');
        assert.equal(blockedRes.headers.get('ratelimit-remaining'), '0');
      }
    );
  });

  it('does not charge general inspect quota when valid ?fresh=1 requests hit 429, while invalid ?fresh=1 still charges inspect and returns 400 (DOS/Rate#4395)', async () => {
    let supabaseCalls = 0;
    await withStubbedSupabase(
      () => {
        supabaseCalls += 1;
        return jsonResponse(200, []);
      },
      async () => {
        const clientIp = '203.0.113.25';

        // 1. Consume all 10 valid ?fresh=1 requests (uses 10/10 fresh + 10/30 inspect)
        for (let i = 0; i < 10; i += 1) {
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
            { headers: { 'x-forwarded-for': clientIp } }
          );
          const res = await route.GET(req);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('ratelimit-limit'), '10');
          assert.equal(res.headers.get('ratelimit-remaining'), String(9 - i));
        }
        assert.equal(supabaseCalls, 10);

        // 2. Burst 25 more valid ?fresh=1 requests that all hit 429 on fresh limiter;
        //    none of these may charge inspectRateLimiter or hit Supabase.
        for (let i = 0; i < 25; i += 1) {
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
            { headers: { 'x-forwarded-for': clientIp } }
          );
          const res = await route.GET(req);
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('ratelimit-limit'), '10');
          assert.equal(res.headers.get('ratelimit-remaining'), '0');
        }
        assert.equal(
          supabaseCalls,
          10,
          'throttled ?fresh=1 burst must never hit Supabase'
        );

        // 3. All 20 remaining normal cached lookups (30 - 10) from the exact same IP must still pass!
        for (let i = 0; i < 20; i += 1) {
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
            { headers: { 'x-forwarded-for': clientIp } }
          );
          const res = await route.GET(req);
          assert.equal(
            res.status,
            200,
            `cached lookup #${i + 1} must retain full remaining inspect quota after ?fresh=1 429 burst`
          );
          assert.equal(res.headers.get('ratelimit-limit'), '30');
        }

        // 4. Only the 21st cached lookup (31st inspect call) hits the 30/min inspect wall
        const inspectBlockedRes = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
            { headers: { 'x-forwarded-for': clientIp } }
          )
        );
        assert.equal(inspectBlockedRes.status, 429);
        assert.equal(inspectBlockedRes.headers.get('ratelimit-limit'), '30');
        assert.equal(inspectBlockedRes.headers.get('ratelimit-remaining'), '0');

        // 5. Invalid ?fresh=1 once inspect quota is exhausted also returns 429 from inspectRateLimiter
        const invalidAfterExhaustionRes = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=BAD&fresh=1',
            { headers: { 'x-forwarded-for': clientIp } }
          )
        );
        assert.equal(invalidAfterExhaustionRes.status, 429);
        assert.equal(
          invalidAfterExhaustionRes.headers.get('ratelimit-limit'),
          '30'
        );

        // 6. Reverse direction: when inspect quota is exhausted first on another IP,
        //    valid ?fresh=1 fails with inspect 429 via peek() without charging the fresh bucket
        const inspectFirstIp = '203.0.113.26';
        for (let i = 0; i < 30; i += 1) {
          const res = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
              { headers: { 'x-forwarded-for': inspectFirstIp } }
            )
          );
          assert.equal(res.status, 200);
        }
        const blockedFreshByInspect = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
            { headers: { 'x-forwarded-for': inspectFirstIp } }
          )
        );
        assert.equal(blockedFreshByInspect.status, 429);
        assert.equal(
          blockedFreshByInspect.headers.get('ratelimit-limit'),
          '30'
        );
        assert.equal(
          blockedFreshByInspect.headers.get('ratelimit-remaining'),
          '0'
        );

        // 7. Direct unit check of BoundedSlidingWindowRateLimiter.peek() non-mutating semantics
        const limiter = new BoundedSlidingWindowRateLimiter({
          windowMs: 60_000,
          maxRequests: 2,
          maxBuckets: 10,
        });
        const t0 = 1_700_000_000_000;
        const p0 = limiter.peek('ip:1', t0);
        assert.equal(p0.allowed, true);
        assert.equal(p0.remaining, 2);
        assert.equal(limiter.size, 0, 'peek() must not allocate buckets');

        assert.equal(limiter.check('ip:1', t0).allowed, true);
        assert.equal(limiter.check('ip:1', t0 + 1_000).allowed, true);
        const pFull = limiter.peek('ip:1', t0 + 2_000);
        assert.equal(pFull.allowed, false);
        assert.equal(pFull.remaining, 0);
        assert.equal(pFull.resetSeconds, 58);

        const pExpired = limiter.peek('ip:1', t0 + 60_000);
        assert.equal(pExpired.allowed, true);
        assert.equal(pExpired.remaining, 2);
      }
    );
  });

  it('includes standalone product_origin_profiles in matched response and degrades gracefully on PGRST205 (DOS/Rate#4714)', async () => {
    const masterId = '22222222-2222-4222-8222-222222224714';

    // 1. Resolved standalone originProfile returned alongside matched identifier
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000004714',
              master_product_id: masterId,
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: null,
              gs1_prefix_country: 'VN',
              country_of_origin: null,
              authorized_distributor: null,
              provenance: 'open_catalog',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: masterId,
              slug: 'origin-profile-product',
              name: 'Origin Profile Product',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              average_rating: 4.5,
              expert_rating: null,
              total_reviews: 8,
              authentic_review_count: 8,
              min_price: 500000,
              merchant_count: 3,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'supplements' },
              specifications: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_origin_profiles') {
          return jsonResponse(200, [
            {
              master_product_id: masterId,
              country_of_origin: 'JP',
              origin_status: 'resolved',
              conflicting_countries: [],
              provenance: 'open_catalog',
              source_url: 'https://catalog.example/jp-item',
              source_listing_count: 4,
              verified_at: '2026-12-20T00:00:00Z',
            },
          ]);
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.40' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matched: boolean;
            match: {
              originProfile: {
                countryOfOrigin: string | null;
                originStatus: string;
                conflictingCountries: string[];
                provenance: string;
                sourceListingCount: number;
                sourceUrl: string | null;
              } | null;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.deepEqual(body.data.match.originProfile, {
          masterProductId: masterId,
          countryOfOrigin: 'JP',
          originStatus: 'resolved',
          conflictingCountries: [],
          provenance: 'open_catalog',
          sourceUrl: 'https://catalog.example/jp-item',
          sourceListingCount: 4,
          verifiedAt: '2026-12-20T00:00:00Z',
        });
      }
    );

    // 2. When product_origin_profiles returns PGRST205, lookup still succeeds with originProfile: null
    let originProfileCalls = 0;
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000004715',
              master_product_id: masterId,
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: null,
              gs1_prefix_country: 'VN',
              country_of_origin: 'VN',
              authorized_distributor: null,
              provenance: 'brand_official',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: masterId,
              slug: 'pre-origin-profiles-product',
              name: 'Pre Origin Profiles Product',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              average_rating: 4.5,
              expert_rating: null,
              total_reviews: 4,
              authentic_review_count: 4,
              min_price: 250000,
              merchant_count: 2,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'cosmetics' },
              specifications: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_origin_profiles') {
          originProfileCalls += 1;
          return jsonResponse(404, {
            code: 'PGRST205',
            message:
              'Could not find the table rate.product_origin_profiles in the schema cache',
          });
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req1 = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.41' } }
        );
        const res1 = await route.GET(req1);
        assert.equal(res1.status, 200);
        const body1 = (await res1.json()) as {
          ok: boolean;
          data: {
            matched: boolean;
            schemaReady: boolean;
            match: { originProfile: unknown };
          };
        };
        assert.equal(body1.ok, true);
        assert.equal(body1.data.matched, true);
        assert.equal(body1.data.schemaReady, true);
        assert.equal(body1.data.match.originProfile, null);
        assert.equal(originProfileCalls, 1);

        // Second lookup within TTL skips querying product_origin_profiles
        const req2 = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.42' } }
        );
        const res2 = await route.GET(req2);
        assert.equal(res2.status, 200);
        assert.equal(originProfileCalls, 1);
      }
    );

    // 3. Transient product_origin_profiles error returns 200 with Cache-Control: no-store
    //    so a missing conflict warning is never cached at the edge
    resetOriginSchemaCacheForTests();
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000004716',
              master_product_id: masterId,
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: null,
              gs1_prefix_country: 'VN',
              country_of_origin: null,
              authorized_distributor: null,
              provenance: 'open_catalog',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: masterId,
              slug: 'transient-origin-error-product',
              name: 'Transient Origin Error Product',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              average_rating: 4.5,
              expert_rating: null,
              total_reviews: 4,
              authentic_review_count: 4,
              min_price: 250000,
              merchant_count: 2,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'cosmetics' },
              specifications: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_origin_profiles') {
          return jsonResponse(500, {
            code: '57014',
            message: 'statement timeout',
          });
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.43' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = (await res.json()) as {
          ok: boolean;
          data: { matched: boolean; match: { originProfile: unknown } };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.equal(body.data.match.originProfile, null);
      }
    );
  });

  it('returns Cache-Control: no-store on transient product_certifications HTTP 500 and computes canonical displayOrigin across sibling identifiers (DOS/Rate#4721)', async () => {
    const masterId = '22222222-2222-4222-8222-222222224721';

    // 1. Transient HTTP 500 on product_certifications returns 200 with Cache-Control: no-store
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000004721',
              master_product_id: masterId,
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: null,
              gs1_prefix_country: 'VN',
              country_of_origin: 'VN',
              authorized_distributor: null,
              provenance: 'open_catalog',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: masterId,
              slug: 'cert-500-product',
              name: 'Cert 500 Product',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.6,
              user_rating_weighted: 4.6,
              average_rating: 4.6,
              expert_rating: null,
              total_reviews: 5,
              authentic_review_count: 5,
              min_price: 300000,
              merchant_count: 2,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'supplements' },
              specifications: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_certifications') {
          return jsonResponse(500, {
            code: '57014',
            message: 'statement timeout',
          });
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.44' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matched: boolean;
            match: { certifications: unknown[] };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.deepEqual(body.data.match.certifications, []);
      }
    );

    // 2. Sibling brand_official identifier overrides scanned open_catalog GTIN in displayOrigin
    resetOriginSchemaCacheForTests();
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          if (url.searchParams.has('master_product_id')) {
            return jsonResponse(200, [
              {
                id: '10000000-0000-4000-8000-000000004722',
                master_product_id: masterId,
                item_id: null,
                identifier_type: 'ean13',
                identifier_value: '8934563138165',
                normalized_value: '8934563138165',
                market_code: null,
                gs1_prefix_country: 'VN',
                country_of_origin: 'CN',
                authorized_distributor: null,
                provenance: 'open_catalog',
                source_url: null,
                verified_at: null,
              },
              {
                id: '10000000-0000-4000-8000-000000004723',
                master_product_id: masterId,
                item_id: null,
                identifier_type: 'brand_mpn',
                identifier_value: 'RB-JP-001',
                normalized_value: 'RB-JP-001',
                market_code: 'JP',
                gs1_prefix_country: null,
                country_of_origin: 'JP',
                authorized_distributor: 'RateBrand Official VN',
                provenance: 'brand_official',
                source_url: 'https://brand.example/specs',
                verified_at: '2026-12-20T00:00:00Z',
              },
            ]);
          }
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000004722',
              master_product_id: masterId,
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: null,
              gs1_prefix_country: 'VN',
              country_of_origin: 'CN',
              authorized_distributor: null,
              provenance: 'open_catalog',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: masterId,
              slug: 'sibling-brand-official-product',
              name: 'Sibling Brand Official Product',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.8,
              user_rating_weighted: 4.8,
              average_rating: 4.8,
              expert_rating: null,
              total_reviews: 15,
              authentic_review_count: 15,
              min_price: 990000,
              merchant_count: 4,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'supplements' },
              specifications: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/product_origin_profiles') {
          return jsonResponse(200, [
            {
              master_product_id: masterId,
              country_of_origin: null,
              origin_status: 'conflicted',
              conflicting_countries: ['CN', 'VN'],
              provenance: 'open_catalog',
              source_url: null,
              source_listing_count: 3,
              verified_at: null,
            },
          ]);
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.45' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=900'
        );
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matched: boolean;
            match: {
              matchedIdentifier: {
                provenance: string;
                countryOfOrigin: string | null;
              };
              displayOrigin: {
                status: string;
                countryOfOrigin: string | null;
                provenance: string;
                source: string;
                sourceUrl: string | null;
                sourceListingCount: number | null;
                conflictingCountries: string[];
              } | null;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.equal(
          body.data.match.matchedIdentifier.provenance,
          'open_catalog'
        );
        assert.equal(body.data.match.matchedIdentifier.countryOfOrigin, 'CN');
        assert.deepEqual(body.data.match.displayOrigin, {
          status: 'resolved',
          countryOfOrigin: 'JP',
          provenance: 'brand_official',
          source: 'identifier',
          sourceUrl: 'https://brand.example/specs',
          sourceListingCount: null,
          verifiedAt: '2026-12-20T00:00:00Z',
          conflictingCountries: [],
        });
      }
    );

    // 3. Transient sibling identifiers query error returns 200 with Cache-Control: no-store
    //    and falls back to [matchedIdentifier] for displayOrigin
    resetOriginSchemaCacheForTests();
    await withStubbedSupabase(
      (url) => {
        if (url.pathname === '/rest/v1/product_identifiers') {
          if (url.searchParams.has('master_product_id')) {
            return jsonResponse(500, {
              code: '57014',
              message: 'statement timeout',
            });
          }
          return jsonResponse(200, [
            {
              id: '10000000-0000-4000-8000-000000004724',
              master_product_id: masterId,
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: null,
              gs1_prefix_country: 'VN',
              country_of_origin: 'VN',
              authorized_distributor: null,
              provenance: 'open_catalog',
              source_url: null,
              verified_at: null,
            },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return jsonResponse(200, [
            {
              id: masterId,
              slug: 'sibling-error-fallback-product',
              name: 'Sibling Error Fallback Product',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              average_rating: 4.5,
              expert_rating: null,
              total_reviews: 4,
              authentic_review_count: 4,
              min_price: 250000,
              merchant_count: 2,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'cosmetics' },
              specifications: null,
            },
          ]);
        }
        return jsonResponse(200, []);
      },
      async () => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
          { headers: { 'x-forwarded-for': '203.0.113.46' } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matched: boolean;
            match: {
              displayOrigin: {
                status: string;
                countryOfOrigin: string | null;
                provenance: string;
                source: string;
              } | null;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matched, true);
        assert.equal(body.data.match.displayOrigin?.status, 'resolved');
        assert.equal(body.data.match.displayOrigin?.countryOfOrigin, 'VN');
        assert.equal(body.data.match.displayOrigin?.provenance, 'open_catalog');
        assert.equal(body.data.match.displayOrigin?.source, 'identifier');
      }
    );
  });

  it('sets and exposes RateLimit-Policy on 429 responses for both ?fresh=1 and inspect limiters (DOS/Rate#6403)', async () => {
    await withStubbedSupabase(
      () => jsonResponse(200, []),
      async () => {
        const freshIp = '203.0.113.240';
        let fresh429: Response | null = null;
        for (let i = 0; i < 11; i += 1) {
          const res = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165&fresh=1',
              { headers: { 'x-forwarded-for': freshIp } }
            )
          );
          if (res.status === 429) {
            fresh429 = res;
            break;
          }
        }
        assert.ok(fresh429, 'expected 429 after 10 ?fresh=1 requests');
        assert.equal(fresh429.headers.get('ratelimit-limit'), '10');
        assert.equal(fresh429.headers.get('ratelimit-remaining'), '0');
        assert.equal(fresh429.headers.get('ratelimit-policy'), '10;w=60');
        const freshExposed = (
          fresh429.headers.get('access-control-expose-headers') ?? ''
        )
          .split(',')
          .map((token) => token.trim());
        assert.ok(
          freshExposed.includes('RateLimit-Policy'),
          `expected RateLimit-Policy in Access-Control-Expose-Headers, got: ${freshExposed.join(', ')}`
        );
        assert.ok(freshExposed.includes('Retry-After'));

        const inspectIp = '203.0.113.241';
        let inspect429: Response | null = null;
        for (let i = 0; i < 31; i += 1) {
          const res = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/origin-lookup?code=8934563138165',
              { headers: { 'x-forwarded-for': inspectIp } }
            )
          );
          if (res.status === 429) {
            inspect429 = res;
            break;
          }
        }
        assert.ok(inspect429, 'expected 429 after 30 inspect requests');
        assert.equal(inspect429.headers.get('ratelimit-limit'), '30');
        assert.equal(inspect429.headers.get('ratelimit-remaining'), '0');
        assert.equal(inspect429.headers.get('ratelimit-policy'), '30;w=60');
        const inspectExposed = (
          inspect429.headers.get('access-control-expose-headers') ?? ''
        )
          .split(',')
          .map((token) => token.trim());
        assert.ok(
          inspectExposed.includes('RateLimit-Policy'),
          `expected RateLimit-Policy in Access-Control-Expose-Headers, got: ${inspectExposed.join(', ')}`
        );
        assert.ok(inspectExposed.includes('Retry-After'));
      }
    );
  });
});
