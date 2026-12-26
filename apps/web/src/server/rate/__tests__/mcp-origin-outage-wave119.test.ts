import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type MasterProduct,
  type RateSchemaClient,
} from '@/lib/rate-api';
import {
  computeGtinCheckDigit,
  resetOriginSchemaCacheForTests,
  type GtinCatalogLookupResult,
  type ProductCertificationRecord,
  type ProductIdentifierRecord,
} from '@/lib/product-origin-profile';
import type { ProductAttestationSummary } from '@/lib/product-origin-verify-client';
import {
  MAX_MCP_BODY_BYTES,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';

const FIXED_NOW_ISO = '2026-12-26T01:45:00.000Z';
const SAMPLE_MP_ID = '11111111-1111-4111-8111-111111114984';
const SAMPLE_UID =
  '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
const SAMPLE_TX =
  '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;
const SAMPLE_SCHEMA_UID =
  '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' as const;
const SAMPLE_HASH =
  '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' as const;

const VALID_VN_EAN13 = `893850597419${computeGtinCheckDigit('893850597419')}`;

const SAMPLE_PRODUCT: MasterProduct = {
  id: SAMPLE_MP_ID,
  slug: 'apple-iphone-16-pro-max-256gb',
  name: 'iPhone 16 Pro Max 256GB',
  brand: 'Apple',
  category_id: 'cat-smartphones',
  category_slug: 'smartphones',
  status: 'published',
  rating_score: 4.7,
  user_rating_weighted: 4.7,
  average_rating: 4.7,
  expert_rating: 9.2,
  total_reviews: 420,
  authentic_review_count: 380,
  min_price: 29_990_000,
  max_price: 34_990_000,
  merchant_count: 12,
  created_at: FIXED_NOW_ISO,
  updated_at: FIXED_NOW_ISO,
} as unknown as MasterProduct;

const SAMPLE_GTIN_IDENTIFIER: ProductIdentifierRecord = {
  id: '22222222-2222-4222-8222-222222224984',
  masterProductId: SAMPLE_MP_ID,
  itemId: null,
  identifierType: 'ean13',
  identifierValue: VALID_VN_EAN13,
  normalizedValue: VALID_VN_EAN13,
  marketCode: 'VN/A',
  gs1PrefixCountry: 'Vietnam',
  countryOfOrigin: 'CN',
  authorizedDistributor: 'Apple Vietnam LLC',
  provenance: 'brand_official',
  sourceUrl: 'https://www.apple.com/vn/iphone-16-pro/',
  verifiedAt: FIXED_NOW_ISO,
};

const SAMPLE_MPN_IDENTIFIER: ProductIdentifierRecord = {
  id: '33333333-3333-4333-8333-333333334984',
  masterProductId: SAMPLE_MP_ID,
  itemId: null,
  identifierType: 'brand_mpn',
  identifierValue: 'MYX03VN/A',
  normalizedValue: 'MYX03VN/A',
  marketCode: 'VN/A',
  gs1PrefixCountry: null,
  countryOfOrigin: 'CN',
  authorizedDistributor: 'Apple Vietnam LLC',
  provenance: 'brand_official',
  sourceUrl: null,
  verifiedAt: FIXED_NOW_ISO,
};

const SAMPLE_CERT: ProductCertificationRecord = {
  id: '44444444-4444-4444-8444-444444444984',
  masterProductId: SAMPLE_MP_ID,
  itemId: null,
  certType: 'vn_cr_ict',
  certNumber: 'C012345678926AA04A2',
  issuingAuthority: 'VNTA',
  holderName: 'Apple Vietnam LLC',
  holderBusinessId: null,
  issuedAt: '2026-09-01',
  expiresAt: '2029-09-01',
  vietnameseSubLabelRequired: true,
  officialLookupUrl: 'https://vnta.gov.vn',
  verificationStatus: 'authority_matched',
  provenance: 'regulatory_registry',
  notes: 'Public CR ICT compliance certificate',
};

const SAMPLE_ATTESTATION: ProductAttestationSummary = {
  attestationUid: SAMPLE_UID,
  chainId: 7979,
  schemaUid: SAMPLE_SCHEMA_UID,
  evidenceBundleHash: SAMPLE_HASH,
  txHash: SAMPLE_TX,
  verifierTier: 3,
  activeCertCount: 1,
  status: 'active',
  revokedAt: null,
  revocationReason: null,
  supersededByUid: null,
  expiresAt: '2029-09-01T00:00:00.000Z',
};

const SAMPLE_GTIN_MATCH: GtinCatalogLookupResult = {
  matched: true,
  schemaReady: true,
  gtin: VALID_VN_EAN13,
  gtinKind: 'ean13',
  match: {
    masterProductId: SAMPLE_PRODUCT.id,
    slug: SAMPLE_PRODUCT.slug,
    name: SAMPLE_PRODUCT.name,
    brand: SAMPLE_PRODUCT.brand ?? null,
    categorySlug: 'smartphones',
    href: '/smartphones/apple-iphone-16-pro-max-256gb',
    thumbnailUrl: null,
    userRating5: 4.7,
    expertRating5: 4.6,
    totalReviews: 380,
    minPriceVnd: 29_990_000,
    merchantCount: 12,
    matchedIdentifier: SAMPLE_GTIN_IDENTIFIER,
    certifications: [SAMPLE_CERT],
    attestation: SAMPLE_ATTESTATION,
  },
};

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });
}

function makeOriginFakeClient(
  responses: Record<string, unknown>
): RateSchemaClient {
  return {
    from(table: string) {
      const resolveTable = () => {
        const res = Object.hasOwn(responses, table)
          ? responses[table]
          : { data: [], error: null, status: 200 };
        return typeof res === 'function'
          ? (res as () => Promise<unknown>)()
          : Promise.resolve(res);
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        in: () => builder,
        eq: () => builder,
        or: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => resolveTable(),
        then: (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => resolveTable().then(onFulfilled, onRejected),
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function makeBaseReaders(
  overrides: Partial<McpDataReaders> = {}
): Partial<McpDataReaders> {
  return {
    getCachedMasterProducts: async () => [SAMPLE_PRODUCT],
    getCachedMasterProductBySlug: async (slug) =>
      slug === SAMPLE_PRODUCT.slug ? SAMPLE_PRODUCT : null,
    getCachedMasterProductOffers: async () => [],
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary: async () => ({
      total_analyzed: 0,
      authentic_pct: 0,
      suspicious_pct: 0,
      fake_pct: 0,
      pros: [],
      cons: [],
      ai_summary: null,
    }),
    getCachedMasterProductPriceHistory: async () => ({
      points: [],
      byOffer: {},
      lowestEverPrice: null,
      lowestEverDate: null,
      lowestEverMerchant: null,
      highestEverPrice: null,
      currentMinPrice: null,
      averagePrice: null,
      fakeDiscountCount: 0,
      genuineDealCount: 0,
    }),
    getCachedMasterProductExpertCitations: async () => [],
    getCachedMerchantProfileById: async () => null,
    getCachedCategorySlugById: async () => new Map(),
    nowIso: () => FIXED_NOW_ISO,
    ...overrides,
  };
}

async function callVerifyProductOrigin(
  code: string,
  readersOverride: Partial<McpDataReaders> = {}
): Promise<{
  status: number;
  json: {
    result?: {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
  };
}> {
  const req = new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': '203.0.113.119',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'verify_product_origin',
        arguments: { code, locale: 'en' },
      },
    }),
  });

  const res = await handleMcpHttpPost(req, {
    readers: makeBaseReaders(readersOverride),
    rateLimiter: makeFreshLimiter(),
  });

  return {
    status: res.status,
    json: (await res.json()) as {
      result?: {
        isError?: boolean;
        structuredContent: Record<string, unknown>;
      };
    },
  };
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs = 500,
  label = 'operation'
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function makeSyntheticMcpRequest(body: unknown): Request {
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'application/json',
    'x-forwarded-for': '203.0.113.119',
  });
  return { headers, body } as unknown as Request;
}

function assertToolOutageError(
  res: {
    status: number;
    json: {
      result?: {
        isError?: boolean;
        structuredContent: Record<string, unknown>;
      };
    };
  },
  forbiddenSubstrings: readonly string[] = []
): void {
  assert.equal(res.status, 200);
  assert.equal(res.json.result?.isError, true);
  assert.equal(res.json.result?.structuredContent.ok, false);
  assert.equal(res.json.result?.structuredContent.found, undefined);
  const serialized = JSON.stringify(res.json.result?.structuredContent ?? {});
  for (const snippet of forbiddenSubstrings) {
    assert.equal(
      serialized.includes(snippet),
      false,
      `outage error payload must not leak "${snippet}"`
    );
  }
}

afterEach(() => {
  resetOriginSchemaCacheForTests();
  setRateClientForTests(null);
  resetRateClientForTests();
});

describe('MCP verify_product_origin outage propagation and non-blocking body cancel (DOS/Rate#4984)', () => {
  it('GTIN branch propagates real DB outages as isError: true while still degrading missing-schema errors to found: false, schema_ready: false', async () => {
    const outageErrors: ReadonlyArray<{
      label: string;
      err: unknown;
      leakToken?: string;
    }> = [
      {
        label: 'RateDataUnavailableError',
        err: new RateDataUnavailableError('product_identifiers', {
          message: 'PostgREST 503 upstream timeout',
        }),
        leakToken: 'PostgREST 503',
      },
      {
        label: 'PGRST205 paired with HTTP 503',
        err: { code: 'PGRST205', status: 503, message: 'Service Unavailable' },
      },
      {
        label: '42P01 paired with string HTTP 502',
        err: { code: '42P01', status: '502', message: 'Bad Gateway' },
      },
      {
        label: 'network ECONNRESET error',
        err: new Error('ECONNRESET contacting PostgREST'),
        leakToken: 'ECONNRESET',
      },
    ];

    for (const tc of outageErrors) {
      const res = await callVerifyProductOrigin(VALID_VN_EAN13, {
        lookupMasterProductByGtin: async () => {
          throw tc.err;
        },
      });
      assertToolOutageError(res, tc.leakToken ? [tc.leakToken] : []);
    }

    // Default lookupMasterProductByGtin hitting error-less 503 via getRateClient() -> isError: true
    setRateClientForTests(
      makeOriginFakeClient({
        product_identifiers: { data: null, error: null, status: 503 },
      })
    );
    const defaultGtin503 = await callVerifyProductOrigin(VALID_VN_EAN13);
    assertToolOutageError(defaultGtin503);

    // Genuine pre-rollout missing-schema errors still degrade to found: false, schema_ready: false
    const missingSchemaErrors: readonly unknown[] = [
      { code: 'PGRST205', status: 404, message: 'Could not find the table' },
      {
        code: '42P01',
        status: 400,
        message: 'relation "rate.product_identifiers" does not exist',
      },
    ];

    for (const err of missingSchemaErrors) {
      const res = await callVerifyProductOrigin(VALID_VN_EAN13, {
        lookupMasterProductByGtin: async () => {
          throw err;
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.result?.isError, undefined);
      const data = res.json.result!.structuredContent;
      assert.equal(data.ok, true);
      assert.equal(data.found, false);
      assert.equal(data.lookup_kind, 'gtin');
      assert.equal(data.schema_ready, false);
      assert.equal(data.gtin, VALID_VN_EAN13);
    }
  });

  it('getProductOriginProfile outages propagate as isError: true in UID, GTIN, slug, and MPN branches while missing-schema errors degrade cleanly', async () => {
    const profileOutages: readonly unknown[] = [
      new RateDataUnavailableError('product_origin_profiles', {
        message: 'statement timeout 57014',
      }),
      { code: 'PGRST205', status: 503, message: 'Service Unavailable' },
      new Error('socket hang up reading origin profile'),
    ];
    const missingSchemaErr = {
      code: 'PGRST205',
      status: 404,
      message: 'Could not find the table',
    };

    // 1. UID branch
    const uidReaders: Partial<McpDataReaders> = {
      lookupOriginByAttestationUid: async () => ({
        attestation: SAMPLE_ATTESTATION,
        masterProduct: SAMPLE_PRODUCT,
      }),
    };
    for (const outageErr of profileOutages) {
      const res = await callVerifyProductOrigin(SAMPLE_UID, {
        ...uidReaders,
        getProductOriginProfile: async () => {
          throw outageErr;
        },
      });
      assertToolOutageError(res, ['57014', 'socket hang up']);
    }
    const uidMissing = await callVerifyProductOrigin(SAMPLE_UID, {
      ...uidReaders,
      getProductOriginProfile: async () => {
        throw missingSchemaErr;
      },
    });
    assert.equal(uidMissing.status, 200);
    assert.equal(uidMissing.json.result?.isError, undefined);
    assert.equal(uidMissing.json.result?.structuredContent.ok, true);
    assert.equal(uidMissing.json.result?.structuredContent.found, true);
    assert.equal(
      uidMissing.json.result?.structuredContent.lookup_kind,
      'origin_uid'
    );
    assert.equal(
      uidMissing.json.result?.structuredContent.origin_status,
      'unknown'
    );
    assert.deepEqual(
      uidMissing.json.result?.structuredContent.regulatory_certifications,
      []
    );
    assert.ok(uidMissing.json.result?.structuredContent.dos_chain_attestation);

    // 2. GTIN branch
    const gtinReaders: Partial<McpDataReaders> = {
      lookupMasterProductByGtin: async () => SAMPLE_GTIN_MATCH,
    };
    for (const outageErr of profileOutages) {
      const res = await callVerifyProductOrigin(VALID_VN_EAN13, {
        ...gtinReaders,
        getProductOriginProfile: async () => {
          throw outageErr;
        },
      });
      assertToolOutageError(res, ['57014', 'socket hang up']);
    }
    const gtinMissing = await callVerifyProductOrigin(VALID_VN_EAN13, {
      ...gtinReaders,
      getProductOriginProfile: async () => {
        throw missingSchemaErr;
      },
    });
    assert.equal(gtinMissing.status, 200);
    assert.equal(gtinMissing.json.result?.isError, undefined);
    assert.equal(gtinMissing.json.result?.structuredContent.ok, true);
    assert.equal(gtinMissing.json.result?.structuredContent.found, true);
    assert.equal(
      gtinMissing.json.result?.structuredContent.lookup_kind,
      'gtin'
    );
    assert.equal(
      gtinMissing.json.result?.structuredContent.origin_country,
      'CN'
    );
    assert.equal(
      gtinMissing.json.result?.structuredContent.origin_status,
      'resolved'
    );

    // 3. Product slug branch
    for (const outageErr of profileOutages) {
      const res = await callVerifyProductOrigin(SAMPLE_PRODUCT.slug, {
        getProductOriginProfile: async () => {
          throw outageErr;
        },
      });
      assertToolOutageError(res, ['57014', 'socket hang up']);
    }
    const slugMissing = await callVerifyProductOrigin(SAMPLE_PRODUCT.slug, {
      getProductOriginProfile: async () => {
        throw missingSchemaErr;
      },
    });
    assert.equal(slugMissing.status, 200);
    assert.equal(slugMissing.json.result?.isError, undefined);
    assert.equal(slugMissing.json.result?.structuredContent.ok, true);
    assert.equal(slugMissing.json.result?.structuredContent.found, true);
    assert.equal(
      slugMissing.json.result?.structuredContent.lookup_kind,
      'product_slug'
    );
    assert.equal(
      slugMissing.json.result?.structuredContent.schema_ready,
      false
    );

    // 4. Brand MPN branch
    const mpnReaders: Partial<McpDataReaders> = {
      getCachedMasterProductBySlug: async () => null,
      lookupOriginByMpnOrCode: async () => ({
        masterProduct: SAMPLE_PRODUCT,
        matchedIdentifier: SAMPLE_MPN_IDENTIFIER,
      }),
    };
    for (const outageErr of profileOutages) {
      const res = await callVerifyProductOrigin('MYX03VN/A', {
        ...mpnReaders,
        getProductOriginProfile: async () => {
          throw outageErr;
        },
      });
      assertToolOutageError(res, ['57014', 'socket hang up']);
    }
    const mpnMissing = await callVerifyProductOrigin('MYX03VN/A', {
      ...mpnReaders,
      getProductOriginProfile: async () => {
        throw missingSchemaErr;
      },
    });
    assert.equal(mpnMissing.status, 200);
    assert.equal(mpnMissing.json.result?.isError, undefined);
    assert.equal(mpnMissing.json.result?.structuredContent.ok, true);
    assert.equal(mpnMissing.json.result?.structuredContent.found, true);
    assert.equal(
      mpnMissing.json.result?.structuredContent.lookup_kind,
      'brand_mpn'
    );
    assert.equal(
      mpnMissing.json.result?.structuredContent.brand_mpn,
      'MYX03VN/A'
    );
    assert.equal(mpnMissing.json.result?.structuredContent.schema_ready, false);
  });

  it('default getProductOriginProfile reader via setRateClientForTests propagates 503 outages across slug, MPN, UID, and GTIN branches and degrades only on missing schema', async () => {
    const productWithItemId: MasterProduct = {
      ...SAMPLE_PRODUCT,
      item_id: '55555555-5555-4555-8555-555555554984',
    } as unknown as MasterProduct;

    // 1. Slug branch (with item_id exercising .or()) hitting 503 on product_identifiers -> isError: true
    resetOriginSchemaCacheForTests();
    setRateClientForTests(
      makeOriginFakeClient({
        product_identifiers: { data: null, error: null, status: 503 },
        product_certifications: { data: [], error: null, status: 200 },
        product_attestations: { data: [], error: null, status: 200 },
        product_origin_profiles: { data: null, error: null, status: 200 },
      })
    );
    const slugId503 = await callVerifyProductOrigin(SAMPLE_PRODUCT.slug, {
      getCachedMasterProductBySlug: async () => productWithItemId,
    });
    assertToolOutageError(slugId503);

    // 2. Slug branch hitting 503 on product_certifications -> isError: true
    resetOriginSchemaCacheForTests();
    setRateClientForTests(
      makeOriginFakeClient({
        product_identifiers: { data: [], error: null, status: 200 },
        product_certifications: { data: null, error: null, status: 503 },
        product_attestations: { data: [], error: null, status: 200 },
        product_origin_profiles: { data: null, error: null, status: 200 },
      })
    );
    const slugCert503 = await callVerifyProductOrigin(SAMPLE_PRODUCT.slug, {
      getCachedMasterProductBySlug: async () => productWithItemId,
    });
    assertToolOutageError(slugCert503);

    // 3. Slug branch hitting genuine missing schema (PGRST205 + 404) -> degrades cleanly
    resetOriginSchemaCacheForTests();
    setRateClientForTests(
      makeOriginFakeClient({
        product_identifiers: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 404,
        },
        product_certifications: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 404,
        },
        product_attestations: { data: [], error: null, status: 200 },
        product_origin_profiles: { data: null, error: null, status: 200 },
      })
    );
    const slugSchemaMissing = await callVerifyProductOrigin(
      SAMPLE_PRODUCT.slug,
      {
        getCachedMasterProductBySlug: async () => productWithItemId,
      }
    );
    assert.equal(slugSchemaMissing.status, 200);
    assert.equal(slugSchemaMissing.json.result?.isError, undefined);
    assert.equal(slugSchemaMissing.json.result?.structuredContent.ok, true);
    assert.equal(slugSchemaMissing.json.result?.structuredContent.found, true);
    assert.equal(
      slugSchemaMissing.json.result?.structuredContent.schema_ready,
      false
    );

    // 4. MPN branch hitting 503 on product_certifications -> isError: true
    resetOriginSchemaCacheForTests();
    setRateClientForTests(
      makeOriginFakeClient({
        product_identifiers: { data: [], error: null, status: 200 },
        product_certifications: { data: null, error: null, status: 503 },
        product_attestations: { data: [], error: null, status: 200 },
        product_origin_profiles: { data: null, error: null, status: 200 },
      })
    );
    const mpnCert503 = await callVerifyProductOrigin('MYX03VN/A', {
      getCachedMasterProductBySlug: async () => null,
      lookupOriginByMpnOrCode: async () => ({
        masterProduct: productWithItemId,
        matchedIdentifier: SAMPLE_MPN_IDENTIFIER,
      }),
    });
    assertToolOutageError(mpnCert503);

    // 5. UID branch hitting 503 on product_identifiers -> isError: true
    resetOriginSchemaCacheForTests();
    setRateClientForTests(
      makeOriginFakeClient({
        product_identifiers: { data: null, error: null, status: 503 },
        product_certifications: { data: [], error: null, status: 200 },
        product_attestations: { data: [], error: null, status: 200 },
        product_origin_profiles: { data: null, error: null, status: 200 },
      })
    );
    const uidId503 = await callVerifyProductOrigin(SAMPLE_UID, {
      lookupOriginByAttestationUid: async () => ({
        attestation: SAMPLE_ATTESTATION,
        masterProduct: productWithItemId,
      }),
    });
    assertToolOutageError(uidId503);

    // 6. GTIN branch (matched) hitting 503 on product_certifications -> isError: true
    resetOriginSchemaCacheForTests();
    setRateClientForTests(
      makeOriginFakeClient({
        product_identifiers: { data: [], error: null, status: 200 },
        product_certifications: { data: null, error: null, status: 503 },
        product_attestations: { data: [], error: null, status: 200 },
        product_origin_profiles: { data: null, error: null, status: 200 },
      })
    );
    const gtinCert503 = await callVerifyProductOrigin(VALID_VN_EAN13, {
      lookupMasterProductByGtin: async () => SAMPLE_GTIN_MATCH,
    });
    assertToolOutageError(gtinCert503);
  });

  it('MCP body reader returns 413 too_large and 400 parse_error promptly when reader.cancel() never settles, throws synchronously, or rejects, and always releases reader lock', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Real ReadableStream exceeding MAX_MCP_BODY_BYTES with never-settling cancel()
      let realOversizedCancelCalled = 0;
      let sentBytes = 0;
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = new Uint8Array(4096).fill(65);
          sentBytes += chunk.byteLength;
          controller.enqueue(chunk);
          if (sentBytes > MAX_MCP_BODY_BYTES * 2) {
            controller.close();
          }
        },
        cancel() {
          realOversizedCancelCalled += 1;
          return new Promise<void>(() => {
            // Intentionally never settles
          });
        },
      });

      const realOversizedReq = makeSyntheticMcpRequest(oversizedStream);
      const realOversizedRes = await raceWithTimeout(
        handleMcpHttpPost(realOversizedReq, {
          readers: makeBaseReaders(),
          rateLimiter: makeFreshLimiter(),
        }),
        500,
        'oversized ReadableStream with never-settling cancel()'
      );
      assert.equal(realOversizedRes.status, 413);
      assert.equal(realOversizedCancelCalled, 1);
      const realOversizedBody = (await realOversizedRes.json()) as {
        error?: { code?: number; data?: { code?: string } };
      };
      assert.equal(realOversizedBody.error?.code, -32600);
      assert.equal(realOversizedBody.error?.data?.code, 'PAYLOAD_TOO_LARGE');

      // 2. Synthetic readers covering all 3 cancel paths (too_large, non-Uint8Array chunk, read error)
      //    across 3 cancel behaviors (never-settling, sync throw, async rejection).
      type CancelMode = 'hang' | 'sync_throw' | 'reject';
      type FailurePath = 'too_large' | 'non_uint8' | 'read_error';

      const cancelModes: readonly CancelMode[] = [
        'hang',
        'sync_throw',
        'reject',
      ];
      const failurePaths: readonly FailurePath[] = [
        'too_large',
        'non_uint8',
        'read_error',
      ];

      for (const pathKind of failurePaths) {
        for (const cancelMode of cancelModes) {
          const events: string[] = [];
          let readCount = 0;
          const reader = {
            async read() {
              readCount += 1;
              if (pathKind === 'too_large') {
                return {
                  done: false,
                  value: new Uint8Array(MAX_MCP_BODY_BYTES + 1).fill(97),
                };
              }
              if (pathKind === 'non_uint8') {
                return {
                  done: false,
                  value: 'invalid-non-uint8-chunk' as unknown as Uint8Array,
                };
              }
              if (readCount === 1) {
                throw new Error('simulated aborted request stream');
              }
              return { done: true, value: undefined };
            },
            cancel() {
              events.push('cancel');
              if (cancelMode === 'hang') {
                return new Promise<void>(() => {});
              }
              if (cancelMode === 'sync_throw') {
                throw new TypeError('sync cancel failure');
              }
              return Promise.reject(new Error('async cancel failure'));
            },
            releaseLock() {
              events.push('releaseLock');
            },
          };

          const req = makeSyntheticMcpRequest({
            getReader: () => reader,
          });
          const res = await raceWithTimeout(
            handleMcpHttpPost(req, {
              readers: makeBaseReaders(),
              rateLimiter: makeFreshLimiter(),
            }),
            500,
            `${pathKind} with ${cancelMode} cancel`
          );

          const expectedStatus = pathKind === 'too_large' ? 413 : 400;
          assert.equal(
            res.status,
            expectedStatus,
            `${pathKind}/${cancelMode} should return HTTP ${expectedStatus}`
          );
          const payload = (await res.json()) as {
            error?: { code?: number };
          };
          assert.equal(
            payload.error?.code,
            pathKind === 'too_large' ? -32600 : -32700
          );
          assert.deepEqual(
            events,
            ['cancel', 'releaseLock'],
            `${pathKind}/${cancelMode} must invoke cancel() once before finally releaseLock()`
          );
        }
      }

      // 3. Normal EOF releases reader lock in finally without calling cancel(),
      //    and a throwing releaseLock() never breaks the response.
      const validBytes = new TextEncoder().encode(
        JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' })
      );
      for (const throwOnRelease of [false, true]) {
        const events: string[] = [];
        let delivered = false;
        const reader = {
          async read() {
            if (!delivered) {
              delivered = true;
              return { done: false, value: validBytes };
            }
            return { done: true, value: undefined };
          },
          cancel() {
            events.push('cancel');
            return Promise.resolve();
          },
          releaseLock() {
            events.push('releaseLock');
            if (throwOnRelease) {
              throw new Error('releaseLock failed');
            }
          },
        };
        const res = await handleMcpHttpPost(
          makeSyntheticMcpRequest({ getReader: () => reader }),
          {
            readers: makeBaseReaders(),
            rateLimiter: makeFreshLimiter(),
          }
        );
        assert.equal(res.status, 200);
        assert.deepEqual(events, ['releaseLock']);
      }

      // Allow microtasks from rejected cancel() promises to settle before asserting zero unhandled rejections.
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(
        unhandledRejections,
        [],
        'non-blocking reader.cancel() rejections must never trigger unhandledRejection'
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
