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
  defaultLookupOriginByAttestationUid,
  defaultLookupOriginByMpnOrCode,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';

const FIXED_NOW_ISO = '2026-12-25T10:00:00.000Z';
const SAMPLE_MP_ID = '11111111-1111-4111-8111-111111114968';
const SAMPLE_IDENT_ID = '22222222-2222-4222-8222-222222224968';
const SAMPLE_UID =
  '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
const SAMPLE_TX =
  '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;
const SAMPLE_SCHEMA_UID =
  '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' as const;
const SAMPLE_HASH =
  '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' as const;

const SAMPLE_IDENTIFIER_ROW = {
  id: SAMPLE_IDENT_ID,
  master_product_id: SAMPLE_MP_ID,
  item_id: null,
  identifier_type: 'brand_mpn',
  identifier_value: 'MYX03VN/A',
  normalized_value: 'MYX03VN/A',
  market_code: 'VN/A',
  gs1_prefix_country: null,
  country_of_origin: 'CN',
  authorized_distributor: 'Apple Vietnam LLC',
  provenance: 'brand_official',
  source_url: 'https://www.apple.com/vn/',
  verified_at: FIXED_NOW_ISO,
  created_at: FIXED_NOW_ISO,
};

const SAMPLE_ATTESTATION_ROW = {
  master_product_id: SAMPLE_MP_ID,
  attestation_uid: SAMPLE_UID,
  chain_id: 7979,
  schema_uid: SAMPLE_SCHEMA_UID,
  evidence_bundle_hash: SAMPLE_HASH,
  tx_hash: SAMPLE_TX,
  verifier_tier: 1,
  active_cert_count: 1,
  status: 'active',
  revoked_at: null,
  revocation_reason: null,
  superseded_by_uid: null,
  expires_at: null,
  created_at: FIXED_NOW_ISO,
};

const SAMPLE_MASTER_PRODUCT: MasterProduct = {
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

type FakeResponse = unknown | (() => Promise<unknown>);

function makeOriginFakeClient(
  responses: Record<string, FakeResponse>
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
        order: () => builder,
        limit: () => resolveTable(),
        maybeSingle: () => resolveTable(),
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function makeThrowingGetterObject(prop: 'status' | 'error' | 'data'): object {
  const obj: Record<string, unknown> = { data: [], error: null, status: 200 };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${prop}`);
    },
  });
  return obj;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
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
  const readers: Partial<McpDataReaders> = {
    getCachedMasterProducts: async () => [],
    getCachedMasterProductBySlug: async () => null,
    getCachedMasterProductOffers: async () => [],
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary: async () => ({
      total_analyzed: 0,
      authentic_pct: 0,
      suspicious_pct: 0,
      fake_pct: 0,
      pros: [],
      cons: [],
      ai_summary: '',
    }),
    getCachedMasterProductPriceHistory: async () => ({
      points: [],
      byOffer: {},
      currentMinPrice: null,
      lowestEverPrice: null,
      lowestEverDate: null,
      lowestEverMerchant: null,
      highestEverPrice: null,
      priceDropPct: null,
      fakeDiscountCount: 0,
      genuineDealCount: 0,
      daysTracked: 0,
      totalDataPoints: 0,
    }),
    getCachedMasterProductExpertCitations: async () => [],
    getCachedMerchantProfileById: async () => null,
    getCachedCategorySlugById: async () => new Map(),
    getProductOriginProfile: async () => ({
      identifiers: [],
      certifications: [],
      attestation: null,
      originProfile: null,
      schemaReady: true,
    }),
    nowIso: () => FIXED_NOW_ISO,
    ...readersOverride,
  };

  const req = new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': '203.0.113.118',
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
    readers,
    rateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 100,
    }),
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

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
});

describe('MCP origin lookup 5xx and envelope guards (DOS/Rate#4968)', () => {
  it('defaultLookupOriginByMpnOrCode rejects PGRST205/42P01 with status 503, error-less 5xx, malformed envelopes, and non-array data on product_identifiers and master_products', async () => {
    const outagePayloads: Array<{ label: string; payload: unknown }> = [
      {
        label: 'PGRST205 with envelope status 503',
        payload: { data: null, error: { code: 'PGRST205' }, status: 503 },
      },
      {
        label: 'PGRST205 with error.status 503',
        payload: {
          data: null,
          error: { code: 'PGRST205', status: 503 },
          status: 503,
        },
      },
      {
        label: '42P01 with string envelope status 503',
        payload: {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: '503',
        },
      },
      {
        label: 'error-less 503 with null data',
        payload: { data: null, error: null, status: 503 },
      },
      {
        label: 'error-less 502 with empty array data',
        payload: { data: [], error: null, status: 502 },
      },
      {
        label: 'error-less string 504',
        payload: { data: [], error: null, status: '504' },
      },
      { label: 'null envelope', payload: null },
      { label: 'array envelope', payload: [] },
      { label: 'empty object envelope', payload: {} },
      {
        label: 'throwing getter on status',
        payload: makeThrowingGetterObject('status'),
      },
      {
        label: 'throwing getter on data',
        payload: makeThrowingGetterObject('data'),
      },
      {
        label: 'non-array object data',
        payload: { data: { unexpected: true }, error: null, status: 200 },
      },
      {
        label: 'non-array string data',
        payload: {
          data: '<html>502 Bad Gateway</html>',
          error: null,
          status: 200,
        },
      },
      {
        label: 'non-array numeric data',
        payload: { data: 0, error: null, status: 200 },
      },
    ];

    for (const testCase of outagePayloads) {
      await assert.rejects(
        () =>
          defaultLookupOriginByMpnOrCode('MYX03VN/A', {
            client: makeOriginFakeClient({
              product_identifiers: testCase.payload,
            }),
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `product_identifiers ${testCase.label} must throw RateDataUnavailableError`
      );

      await assert.rejects(
        () =>
          defaultLookupOriginByMpnOrCode('MYX03VN/A', {
            client: makeOriginFakeClient({
              product_identifiers: {
                data: [SAMPLE_IDENTIFIER_ROW],
                error: null,
                status: 200,
              },
              master_products: testCase.payload,
            }),
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `master_products ${testCase.label} must throw RateDataUnavailableError`
      );
    }

    // Revoked Proxy envelope also fails closed (rejects).
    await assert.rejects(() =>
      defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeOriginFakeClient({
          product_identifiers: makeRevokedProxy(),
        }),
      })
    );
    await assert.rejects(() =>
      defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeOriginFakeClient({
          product_identifiers: {
            data: [SAMPLE_IDENTIFIER_ROW],
            error: null,
            status: 200,
          },
          master_products: makeRevokedProxy(),
        }),
      })
    );

    // Genuine pre-rollout schema-missing (404) still degrades to null.
    const schemaMissing = await defaultLookupOriginByMpnOrCode('MYX03VN/A', {
      client: makeOriginFakeClient({
        product_identifiers: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 404,
        },
      }),
    });
    assert.equal(schemaMissing, null);
  });

  it('defaultLookupOriginByAttestationUid rejects PGRST205+503, error-less 5xx, malformed envelopes, non-array/non-object data, and thrown DB errors on both tables', async () => {
    const attestationOutagePayloads: Array<{
      label: string;
      payload: unknown;
    }> = [
      {
        label: 'PGRST205 with envelope status 503',
        payload: { data: null, error: { code: 'PGRST205' }, status: 503 },
      },
      {
        label: 'PGRST205 with error.status 503',
        payload: {
          data: null,
          error: { code: 'PGRST205', status: 503 },
        },
      },
      {
        label: 'error-less 503',
        payload: { data: null, error: null, status: 503 },
      },
      {
        label: 'error-less string 502 with empty array',
        payload: { data: [], error: null, status: '502' },
      },
      {
        label: '57014 statement timeout',
        payload: {
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 400,
        },
      },
      { label: 'null envelope', payload: null },
      { label: 'empty envelope', payload: {} },
      {
        label: 'throwing getter envelope',
        payload: makeThrowingGetterObject('error'),
      },
      { label: 'revoked proxy envelope', payload: makeRevokedProxy() },
      {
        label: 'non-array string data',
        payload: { data: '<html>503</html>', error: null, status: 200 },
      },
      {
        label: 'non-array object data',
        payload: { data: { id: 'bad' }, error: null, status: 200 },
      },
    ];

    for (const testCase of attestationOutagePayloads) {
      await assert.rejects(
        () =>
          defaultLookupOriginByAttestationUid(SAMPLE_UID, {
            client: makeOriginFakeClient({
              product_attestations: testCase.payload,
            }),
          }),
        `product_attestations ${testCase.label} must reject`
      );
    }

    const masterProductOutagePayloads: Array<{
      label: string;
      payload: unknown;
    }> = [
      {
        label: 'PGRST205 with envelope status 503',
        payload: { data: null, error: { code: 'PGRST205' }, status: 503 },
      },
      {
        label: 'error-less 503',
        payload: { data: null, error: null, status: 503 },
      },
      {
        label: 'error-less string 504',
        payload: { data: null, error: null, status: '504' },
      },
      {
        label: '53300 pool exhaustion',
        payload: {
          data: null,
          error: { code: '53300', message: 'too many connections' },
        },
      },
      { label: 'null envelope', payload: null },
      { label: 'empty envelope', payload: {} },
      {
        label: 'non-object string data',
        payload: { data: '<html>503</html>', error: null, status: 200 },
      },
      {
        label: 'array data for maybeSingle',
        payload: { data: [SAMPLE_MASTER_PRODUCT], error: null, status: 200 },
      },
    ];

    for (const testCase of masterProductOutagePayloads) {
      await assert.rejects(
        () =>
          defaultLookupOriginByAttestationUid(SAMPLE_UID, {
            client: makeOriginFakeClient({
              product_attestations: {
                data: [SAMPLE_ATTESTATION_ROW],
                error: null,
                status: 200,
              },
              master_products: testCase.payload,
            }),
          }),
        `master_products ${testCase.label} must reject`
      );
    }

    // Thrown network error must propagate rather than returning null.
    await assert.rejects(
      () =>
        defaultLookupOriginByAttestationUid(SAMPLE_UID, {
          client: makeOriginFakeClient({
            product_attestations: async () => {
              throw new Error('ECONNRESET contacting PostgREST');
            },
          }),
        }),
      /ECONNRESET/
    );

    // Genuine schema-missing (404) degrades gracefully to null.
    const schemaMissing = await defaultLookupOriginByAttestationUid(
      SAMPLE_UID,
      {
        client: makeOriginFakeClient({
          product_attestations: {
            data: null,
            error: { code: 'PGRST205', message: 'Could not find the table' },
            status: 404,
          },
        }),
      }
    );
    assert.equal(schemaMissing, null);

    // Genuine unpublished master_product (data: null, status: 200) degrades to null.
    const unpublished = await defaultLookupOriginByAttestationUid(SAMPLE_UID, {
      client: makeOriginFakeClient({
        product_attestations: {
          data: [SAMPLE_ATTESTATION_ROW],
          error: null,
          status: 200,
        },
        master_products: { data: null, error: null, status: 200 },
      }),
    });
    assert.equal(unpublished, null);

    // Healthy 200 resolves attestation and published master product.
    const healthy = await defaultLookupOriginByAttestationUid(SAMPLE_UID, {
      client: makeOriginFakeClient({
        product_attestations: {
          data: [SAMPLE_ATTESTATION_ROW],
          error: null,
          status: 200,
        },
        master_products: {
          data: SAMPLE_MASTER_PRODUCT,
          error: null,
          status: 200,
        },
      }),
    });
    assert.ok(healthy);
    assert.equal(healthy.attestation.attestationUid, SAMPLE_UID);
    assert.equal(healthy.masterProduct?.id, SAMPLE_MP_ID);
  });

  it('verify_product_origin returns isError: true on UID and MPN 5xx outages and degrades to found: false only on genuine schema-missing errors', async () => {
    // 1. Default UID lookup hitting error-less 503 via getRateClient() -> isError: true
    setRateClientForTests(
      makeOriginFakeClient({
        product_attestations: { data: null, error: null, status: 503 },
      })
    );
    const uidErrorless503 = await callVerifyProductOrigin(SAMPLE_UID);
    assert.equal(uidErrorless503.status, 200);
    assert.equal(uidErrorless503.json.result?.isError, true);
    assert.equal(uidErrorless503.json.result?.structuredContent.ok, false);
    assert.equal(
      uidErrorless503.json.result?.structuredContent.found,
      undefined
    );

    // 2. Default UID lookup hitting { code: 'PGRST205' } with status: 503 -> isError: true
    setRateClientForTests(
      makeOriginFakeClient({
        product_attestations: {
          data: null,
          error: { code: 'PGRST205' },
          status: 503,
        },
      })
    );
    const uidPgrst205On503 = await callVerifyProductOrigin(SAMPLE_UID);
    assert.equal(uidPgrst205On503.status, 200);
    assert.equal(uidPgrst205On503.json.result?.isError, true);
    assert.equal(uidPgrst205On503.json.result?.structuredContent.ok, false);
    assert.equal(
      uidPgrst205On503.json.result?.structuredContent.found,
      undefined
    );

    // 3. Injected lookupOriginByAttestationUid throwing real DB outage -> isError: true
    const uidThrownOutage = await callVerifyProductOrigin(SAMPLE_UID, {
      lookupOriginByAttestationUid: async () => {
        throw new Error('simulated PostgREST 57014 outage');
      },
    });
    assert.equal(uidThrownOutage.status, 200);
    assert.equal(uidThrownOutage.json.result?.isError, true);
    assert.equal(uidThrownOutage.json.result?.structuredContent.ok, false);
    assert.equal(
      JSON.stringify(uidThrownOutage.json.result?.structuredContent).includes(
        '57014'
      ),
      false
    );

    // 4. Injected lookupOriginByAttestationUid throwing genuine schema-missing -> found: false
    const uidSchemaMissing = await callVerifyProductOrigin(SAMPLE_UID, {
      lookupOriginByAttestationUid: async () => {
        throw { code: 'PGRST205', status: 404 };
      },
    });
    assert.equal(uidSchemaMissing.status, 200);
    assert.equal(uidSchemaMissing.json.result?.isError, undefined);
    assert.equal(uidSchemaMissing.json.result?.structuredContent.ok, true);
    assert.equal(uidSchemaMissing.json.result?.structuredContent.found, false);
    assert.equal(
      uidSchemaMissing.json.result?.structuredContent.lookup_kind,
      'origin_uid'
    );

    // 5. Default MPN lookup hitting error-less 503 via getRateClient() -> isError: true
    setRateClientForTests(
      makeOriginFakeClient({
        product_identifiers: { data: null, error: null, status: 503 },
      })
    );
    const mpnErrorless503 = await callVerifyProductOrigin('MYX03VN/A');
    assert.equal(mpnErrorless503.status, 200);
    assert.equal(mpnErrorless503.json.result?.isError, true);
    assert.equal(mpnErrorless503.json.result?.structuredContent.ok, false);
    assert.equal(
      mpnErrorless503.json.result?.structuredContent.found,
      undefined
    );
  });
});
