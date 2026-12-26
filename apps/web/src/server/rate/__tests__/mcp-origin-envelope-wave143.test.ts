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

const FIXED_NOW_ISO = '2026-12-26T19:30:00.000Z';
const SAMPLE_MP_ID = '11111111-1111-4111-8111-111111115309';
const SAMPLE_IDENT_ID = '22222222-2222-4222-8222-222222225309';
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

class CustomEnvelopeClass {
  data: unknown = [];
  error: unknown = null;
  status = 200;
}

class CustomRowClass {
  id = SAMPLE_MP_ID;
  slug = 'apple-iphone-16-pro-max-256gb';
}

class CustomErrorClass {
  code = 'PGRST205';
  message = 'Could not find the table';
}

class SubArray<T> extends Array<T> {}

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

function makeRevokedEnvelopeProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          revoke();
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function makeRevokedValueProxy(target: object): unknown {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeOwnKeysThrowingProxy(target: object): unknown {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function makeThrowingProp(
  base: Record<string, unknown>,
  key: string
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${key}`);
    },
  });
  return obj;
}

function makeOwnProtoRecord(
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

function makeThrowingArrayElement(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('throwing array element getter');
    },
  });
  arr.length = 1;
  return arr;
}

function makeNullProtoRecord(
  entries: Record<string, unknown>
): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(entries)) {
    out[k] = v;
  }
  return out;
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
      fakeDiscountCount: 0,
      genuineDealCount: 0,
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
      'x-forwarded-for': '203.0.113.143',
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

async function assertAllFourQueriesThrowUnavailable(
  payload: unknown,
  label: string
): Promise<void> {
  await assert.rejects(
    () =>
      defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeOriginFakeClient({
          product_identifiers: payload,
        }),
      }),
    (err: unknown) => err instanceof RateDataUnavailableError,
    `MPN product_identifiers (${label}) must throw RateDataUnavailableError`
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
          master_products: payload,
        }),
      }),
    (err: unknown) => err instanceof RateDataUnavailableError,
    `MPN master_products (${label}) must throw RateDataUnavailableError`
  );

  await assert.rejects(
    () =>
      defaultLookupOriginByAttestationUid(SAMPLE_UID, {
        client: makeOriginFakeClient({
          product_attestations: payload,
        }),
      }),
    (err: unknown) => err instanceof RateDataUnavailableError,
    `UID product_attestations (${label}) must throw RateDataUnavailableError`
  );

  await assert.rejects(
    () =>
      defaultLookupOriginByAttestationUid(SAMPLE_UID, {
        client: makeOriginFakeClient({
          product_attestations: {
            data: [SAMPLE_ATTESTATION_ROW],
            error: null,
            status: 200,
          },
          master_products: payload,
        }),
      }),
    (err: unknown) => err instanceof RateDataUnavailableError,
    `UID master_products.maybeSingle (${label}) must throw RateDataUnavailableError`
  );
}

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
});

describe('Wave 143: MCP origin envelope, status, error.status, and data shape hardening (DOS/Rate#5309)', () => {
  it('rejects non-plain, malformed, own-__proto__, revoked-proxy, and throwing-getter envelopes across all 4 DB queries', async () => {
    const malformedEnvelopes: ReadonlyArray<{
      label: string;
      payload: unknown;
    }> = [
      { label: 'null', payload: null },
      { label: 'undefined', payload: undefined },
      { label: 'string primitive', payload: 'ok' },
      { label: 'number primitive', payload: 200 },
      { label: 'boolean primitive', payload: true },
      { label: 'array', payload: [] },
      {
        label: 'Date instance',
        payload: Object.assign(new Date(), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Map instance',
        payload: Object.assign(new Map(), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Set instance',
        payload: Object.assign(new Set(), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'RegExp instance',
        payload: Object.assign(/ok/, {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'Error instance',
        payload: Object.assign(new Error('not an envelope'), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      { label: 'custom class instance', payload: new CustomEnvelopeClass() },
      {
        label: 'own __proto__ property',
        payload: makeOwnProtoRecord({ data: [], error: null, status: 200 }),
      },
      { label: 'empty object', payload: {} },
      { label: 'status-only object', payload: { status: 200 } },
      {
        label: 'missing data with error: null',
        payload: { error: null, status: 200 },
      },
      {
        label: 'falsy error: false',
        payload: { data: [], error: false, status: 200 },
      },
      {
        label: 'falsy error: empty string',
        payload: { data: [], error: '', status: 200 },
      },
      {
        label: 'falsy error: 0',
        payload: { data: [], error: 0, status: 200 },
      },
      {
        label: 'falsy error: NaN',
        payload: { data: [], error: Number.NaN, status: 200 },
      },
      {
        label: 'throwing status getter',
        payload: makeThrowingProp({ data: [], error: null }, 'status'),
      },
      {
        label: 'throwing error getter',
        payload: makeThrowingProp({ data: [], status: 200 }, 'error'),
      },
      {
        label: 'throwing data getter',
        payload: makeThrowingProp({ error: null, status: 200 }, 'data'),
      },
      {
        label: 'hostile ownKeys proxy',
        payload: makeOwnKeysThrowingProxy({
          data: [],
          error: null,
          status: 200,
        }),
      },
    ];

    for (const tc of malformedEnvelopes) {
      await assertAllFourQueriesThrowUnavailable(tc.payload, tc.label);
    }

    // Revoked proxy envelope must also fail closed across all 4 queries.
    await assert.rejects(
      () =>
        defaultLookupOriginByMpnOrCode('MYX03VN/A', {
          client: makeOriginFakeClient({
            product_identifiers: () =>
              Promise.resolve(makeRevokedEnvelopeProxy()),
          }),
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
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
            master_products: () => Promise.resolve(makeRevokedEnvelopeProxy()),
          }),
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    await assert.rejects(
      () =>
        defaultLookupOriginByAttestationUid(SAMPLE_UID, {
          client: makeOriginFakeClient({
            product_attestations: () =>
              Promise.resolve(makeRevokedEnvelopeProxy()),
          }),
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    await assert.rejects(
      () =>
        defaultLookupOriginByAttestationUid(SAMPLE_UID, {
          client: makeOriginFakeClient({
            product_attestations: {
              data: [SAMPLE_ATTESTATION_ROW],
              error: null,
              status: 200,
            },
            master_products: () => Promise.resolve(makeRevokedEnvelopeProxy()),
          }),
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
  });

  it('fails closed on error-less HTTP 0, -0, 1xx, 204, 205, 3xx, 4xx, 429, 5xx, and invalid statuses across all 4 DB queries', async () => {
    const rejectedStatuses: ReadonlyArray<{ label: string; status: unknown }> =
      [
        { label: '0', status: 0 },
        { label: '-0', status: -0 },
        { label: 'NaN', status: Number.NaN },
        { label: 'Infinity', status: Number.POSITIVE_INFINITY },
        { label: '-Infinity', status: Number.NEGATIVE_INFINITY },
        { label: 'non-integer 200.5', status: 200.5 },
        { label: 'negative -200', status: -200 },
        { label: 'out-of-range 99', status: 99 },
        { label: 'out-of-range 600', status: 600 },
        { label: 'null status', status: null },
        { label: 'boolean status', status: true },
        { label: 'object status', status: {} },
        { label: 'empty string status', status: '' },
        { label: 'whitespace string status', status: '   ' },
        { label: 'string 0', status: '0' },
        { label: 'string 000', status: '000' },
        { label: 'string -0', status: '-0' },
        { label: 'string 099', status: '099' },
        { label: 'string 600', status: '600' },
        { label: 'string 200.0', status: '200.0' },
        { label: 'string 200abc', status: '200abc' },
        { label: 'string 200 with newline', status: '200\n' },
        { label: 'string 200 with tab', status: '200\t' },
        { label: 'string 200 with lone surrogate', status: '200\uD800' },
        { label: 'overlong padded status', status: `${' '.repeat(20)}200` },
        { label: 'HTTP 100', status: 100 },
        { label: 'HTTP 101', status: 101 },
        { label: 'HTTP 103', status: 103 },
        { label: 'string HTTP 100', status: '100' },
        { label: 'HTTP 204', status: 204 },
        { label: 'HTTP 205', status: 205 },
        { label: 'string HTTP 204', status: '204' },
        { label: 'string HTTP 205', status: '205' },
        { label: 'HTTP 301', status: 301 },
        { label: 'HTTP 302', status: 302 },
        { label: 'HTTP 304', status: 304 },
        { label: 'HTTP 307', status: 307 },
        { label: 'HTTP 308', status: 308 },
        { label: 'string HTTP 302', status: '302' },
        { label: 'HTTP 400', status: 400 },
        { label: 'HTTP 401', status: 401 },
        { label: 'HTTP 403', status: 403 },
        { label: 'HTTP 404', status: 404 },
        { label: 'HTTP 429', status: 429 },
        { label: 'string HTTP 404', status: '404' },
        { label: 'string HTTP 429', status: '429' },
        { label: 'HTTP 500', status: 500 },
        { label: 'HTTP 502', status: 502 },
        { label: 'HTTP 503', status: 503 },
        { label: 'HTTP 504', status: 504 },
        { label: 'string HTTP 503', status: '503' },
      ];

    for (const tc of rejectedStatuses) {
      await assertAllFourQueriesThrowUnavailable(
        { data: [], error: null, status: tc.status },
        `error-less status ${tc.label}`
      );
    }

    // Valid error-less 200, 206, space-padded ' 200 ', and omitted status succeed.
    for (const goodStatus of [200, 206, ' 200 ', undefined]) {
      const mpnEnv =
        goodStatus === undefined
          ? { data: [SAMPLE_IDENTIFIER_ROW], error: null }
          : { data: [SAMPLE_IDENTIFIER_ROW], error: null, status: goodStatus };
      const mpEnv =
        goodStatus === undefined
          ? { data: [SAMPLE_MASTER_PRODUCT], error: null }
          : { data: [SAMPLE_MASTER_PRODUCT], error: null, status: goodStatus };
      const mpnFound = await defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeOriginFakeClient({
          product_identifiers: mpnEnv,
          master_products: mpEnv,
        }),
      });
      assert.ok(mpnFound && !('ambiguous' in mpnFound));
      assert.equal(mpnFound.masterProduct.id, SAMPLE_MP_ID);

      const attEnv =
        goodStatus === undefined
          ? { data: [SAMPLE_ATTESTATION_ROW], error: null }
          : { data: [SAMPLE_ATTESTATION_ROW], error: null, status: goodStatus };
      const mpSingleEnv =
        goodStatus === undefined
          ? { data: SAMPLE_MASTER_PRODUCT, error: null }
          : { data: SAMPLE_MASTER_PRODUCT, error: null, status: goodStatus };
      const uidFound = await defaultLookupOriginByAttestationUid(SAMPLE_UID, {
        client: makeOriginFakeClient({
          product_attestations: attEnv,
          master_products: mpSingleEnv,
        }),
      });
      assert.ok(uidFound);
      assert.equal(uidFound.masterProduct?.id, SAMPLE_MP_ID);
    }
  });

  it('inspects error.status, error shape, and throwing error getters so outage errors never degrade to schema-missing null', async () => {
    const outageErrorStatuses: ReadonlyArray<{
      label: string;
      status: unknown;
    }> = [
      { label: '503', status: 503 },
      { label: '502 string', status: '502' },
      { label: '429', status: 429 },
      { label: '429 string', status: '429' },
      { label: '0', status: 0 },
      { label: '-0', status: -0 },
      { label: '100', status: 100 },
      { label: '200', status: 200 },
      { label: '204', status: 204 },
      { label: '205', status: 205 },
      { label: '302', status: 302 },
      { label: '401', status: 401 },
      { label: '403', status: 403 },
      { label: '408', status: 408 },
      { label: 'NaN', status: Number.NaN },
      { label: 'bad string', status: 'bad' },
      { label: 'null', status: null },
    ];

    for (const code of ['PGRST205', '42P01'] as const) {
      for (const tc of outageErrorStatuses) {
        // Outage status on error.status with omitted envelope status
        await assertAllFourQueriesThrowUnavailable(
          { data: null, error: { code, status: tc.status } },
          `${code} with error.status=${tc.label} and omitted envelope status`
        );

        // Outage status on error.status even when envelope status is 404
        await assertAllFourQueriesThrowUnavailable(
          { data: null, error: { code, status: tc.status }, status: 404 },
          `${code} with error.status=${tc.label} and envelope status=404`
        );

        // Outage status on envelope status even when error.status is 404
        await assertAllFourQueriesThrowUnavailable(
          { data: null, error: { code, status: 404 }, status: tc.status },
          `${code} with envelope status=${tc.label} and error.status=404`
        );
      }
    }

    // Throwing getters on error.status, error.code, error.name, error.message
    for (const prop of ['status', 'code', 'name', 'message'] as const) {
      await assertAllFourQueriesThrowUnavailable(
        {
          data: null,
          error: makeThrowingProp(
            { code: 'PGRST205', message: 'Could not find the table' },
            prop
          ),
        },
        `throwing error.${prop} getter`
      );
    }

    // Non-plain / hostile error objects (even if carrying PGRST205) must fail closed
    const badErrors: ReadonlyArray<{ label: string; error: unknown }> = [
      { label: 'string error', error: 'PGRST205' },
      { label: 'numeric error', error: 503 },
      { label: 'boolean true error', error: true },
      { label: 'array error', error: ['PGRST205'] },
      {
        label: 'Date error',
        error: Object.assign(new Date(), { code: 'PGRST205' }),
      },
      {
        label: 'Map error',
        error: Object.assign(new Map(), { code: 'PGRST205' }),
      },
      {
        label: 'Set error',
        error: Object.assign(new Set(), { code: 'PGRST205' }),
      },
      {
        label: 'RegExp error',
        error: Object.assign(/PGRST205/, { code: 'PGRST205' }),
      },
      { label: 'custom class error', error: new CustomErrorClass() },
      {
        label: 'own __proto__ error',
        error: makeOwnProtoRecord({ code: 'PGRST205' }),
      },
      {
        label: 'revoked proxy error',
        error: makeRevokedValueProxy({ code: 'PGRST205' }),
      },
      {
        label: 'hostile ownKeys proxy error',
        error: makeOwnKeysThrowingProxy({ code: 'PGRST205' }),
      },
    ];
    for (const tc of badErrors) {
      await assertAllFourQueriesThrowUnavailable(
        { data: null, error: tc.error },
        tc.label
      );
    }

    // Directly rejected client promise with PGRST205 + outage status must NOT degrade to null
    for (const outageStatus of [
      429, 0, -0, 100, 204, 205, 302, 401, 403, 503,
    ]) {
      await assert.rejects(() =>
        defaultLookupOriginByMpnOrCode('MYX03VN/A', {
          client: makeOriginFakeClient({
            product_identifiers: async () => {
              throw { code: 'PGRST205', status: outageStatus };
            },
          }),
        })
      );
      await assert.rejects(() =>
        defaultLookupOriginByAttestationUid(SAMPLE_UID, {
          client: makeOriginFakeClient({
            product_attestations: async () => {
              throw { code: 'PGRST205', status: outageStatus };
            },
          }),
        })
      );
    }
  });

  it('enforces plain Array.prototype list data on the 3 list queries and explicit null or plain record on master_products.maybeSingle()', async () => {
    const subArr = new SubArray<Record<string, unknown>>();
    subArr.push(SAMPLE_IDENTIFIER_ROW);

    const nullProtoArr = Object.setPrototypeOf([], null);

    const ownProtoArr: unknown[] = [];
    Object.defineProperty(ownProtoArr, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const sparseWithHole: unknown[] = [];
    sparseWithHole[1] = SAMPLE_IDENTIFIER_ROW;

    const badListDataCases: ReadonlyArray<{ label: string; data: unknown }> = [
      { label: 'null', data: null },
      { label: 'undefined', data: undefined },
      { label: 'string', data: '[]' },
      { label: 'number', data: 0 },
      { label: 'plain object', data: SAMPLE_IDENTIFIER_ROW },
      { label: 'Array subclass', data: subArr },
      { label: 'null-prototype array', data: nullProtoArr },
      { label: 'array with own __proto__', data: ownProtoArr },
      { label: 'revoked proxy array', data: makeRevokedValueProxy([]) },
      {
        label: 'hostile ownKeys proxy array',
        data: makeOwnKeysThrowingProxy([SAMPLE_IDENTIFIER_ROW]),
      },
      { label: 'empty sparse array', data: new Array(3) },
      { label: 'sparse array with leading hole', data: sparseWithHole },
      {
        label: 'throwing array element getter',
        data: makeThrowingArrayElement(),
      },
      { label: 'array with null element', data: [null] },
      { label: 'array with primitive element', data: ['row'] },
      { label: 'array with Date element', data: [new Date()] },
      {
        label: 'array with custom class element',
        data: [new CustomRowClass()],
      },
      {
        label: 'array with own __proto__ element',
        data: [makeOwnProtoRecord(SAMPLE_IDENTIFIER_ROW)],
      },
      {
        label: 'array with hostile ownKeys proxy element',
        data: [makeOwnKeysThrowingProxy(SAMPLE_IDENTIFIER_ROW)],
      },
    ];

    for (const tc of badListDataCases) {
      const payload = { data: tc.data, error: null, status: 200 };
      await assert.rejects(
        () =>
          defaultLookupOriginByMpnOrCode('MYX03VN/A', {
            client: makeOriginFakeClient({ product_identifiers: payload }),
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `product_identifiers list data (${tc.label}) must throw RateDataUnavailableError`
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
              master_products: payload,
            }),
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `MPN master_products list data (${tc.label}) must throw RateDataUnavailableError`
      );
      await assert.rejects(
        () =>
          defaultLookupOriginByAttestationUid(SAMPLE_UID, {
            client: makeOriginFakeClient({ product_attestations: payload }),
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `product_attestations list data (${tc.label}) must throw RateDataUnavailableError`
      );
    }

    // master_products.maybeSingle() rejects missing data, data: undefined, and non-plain records
    const badMaybeSinglePayloads: ReadonlyArray<{
      label: string;
      payload: unknown;
    }> = [
      { label: 'missing data', payload: { error: null, status: 200 } },
      {
        label: 'explicit data: undefined',
        payload: { data: undefined, error: null, status: 200 },
      },
      {
        label: 'array data',
        payload: { data: [SAMPLE_MASTER_PRODUCT], error: null, status: 200 },
      },
      {
        label: 'string data',
        payload: { data: 'ok', error: null, status: 200 },
      },
      {
        label: 'Date data',
        payload: { data: new Date(), error: null, status: 200 },
      },
      {
        label: 'Map data',
        payload: { data: new Map(), error: null, status: 200 },
      },
      {
        label: 'Error data',
        payload: { data: new Error('nope'), error: null, status: 200 },
      },
      {
        label: 'custom class data',
        payload: { data: new CustomRowClass(), error: null, status: 200 },
      },
      {
        label: 'own __proto__ data',
        payload: {
          data: makeOwnProtoRecord(
            SAMPLE_MASTER_PRODUCT as unknown as Record<string, unknown>
          ),
          error: null,
          status: 200,
        },
      },
      {
        label: 'revoked proxy data',
        payload: {
          data: makeRevokedValueProxy(SAMPLE_MASTER_PRODUCT),
          error: null,
          status: 200,
        },
      },
      {
        label: 'hostile ownKeys proxy data',
        payload: {
          data: makeOwnKeysThrowingProxy(SAMPLE_MASTER_PRODUCT),
          error: null,
          status: 200,
        },
      },
    ];

    for (const tc of badMaybeSinglePayloads) {
      await assert.rejects(
        () =>
          defaultLookupOriginByAttestationUid(SAMPLE_UID, {
            client: makeOriginFakeClient({
              product_attestations: {
                data: [SAMPLE_ATTESTATION_ROW],
                error: null,
                status: 200,
              },
              master_products: tc.payload,
            }),
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `master_products.maybeSingle (${tc.label}) must throw RateDataUnavailableError`
      );
    }

    // Explicit own data: null with status: 200 on .maybeSingle() still returns null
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

    // Null-prototype envelopes and rows remain valid plain records
    const nullProtoFound = await defaultLookupOriginByAttestationUid(
      SAMPLE_UID,
      {
        client: makeOriginFakeClient({
          product_attestations: makeNullProtoRecord({
            data: [makeNullProtoRecord(SAMPLE_ATTESTATION_ROW)],
            error: null,
            status: 200,
          }),
          master_products: makeNullProtoRecord({
            data: makeNullProtoRecord(
              SAMPLE_MASTER_PRODUCT as unknown as Record<string, unknown>
            ),
            error: null,
            status: 200,
          }),
        }),
      }
    );
    assert.ok(nullProtoFound);
    assert.equal(nullProtoFound.masterProduct?.id, SAMPLE_MP_ID);
  });

  it('preserves strict reference equality for omitted-status PG errors, genuine schema-missing null fallbacks, and prototype pollution immunity', async () => {
    const timeoutErr = {
      code: '57014',
      message: 'canceling statement due to statement timeout',
    };
    await assert.rejects(
      defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeOriginFakeClient({
          product_identifiers: { data: null, error: timeoutErr },
        }),
      }),
      (err: unknown) => err === timeoutErr
    );

    const poolErr = {
      code: '53300',
      message: 'too many connections for role',
    };
    await assert.rejects(
      defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeOriginFakeClient({
          product_identifiers: { data: [SAMPLE_IDENTIFIER_ROW], error: null },
          master_products: { data: null, error: poolErr },
        }),
      }),
      (err: unknown) => err === poolErr
    );

    await assert.rejects(
      defaultLookupOriginByAttestationUid(SAMPLE_UID, {
        client: makeOriginFakeClient({
          product_attestations: { data: null, error: timeoutErr },
        }),
      }),
      (err: unknown) => err === timeoutErr
    );

    await assert.rejects(
      defaultLookupOriginByAttestationUid(SAMPLE_UID, {
        client: makeOriginFakeClient({
          product_attestations: { data: [SAMPLE_ATTESTATION_ROW], error: null },
          master_products: { data: null, error: poolErr },
        }),
      }),
      (err: unknown) => err === poolErr
    );

    // Genuine schema-missing (42P01/PGRST205 with omitted status or status: 404) returns null
    const schemaCases: ReadonlyArray<Record<string, unknown>> = [
      {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
      },
      {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 404,
      },
      {
        data: null,
        error: {
          code: '42P01',
          message: 'relation "rate.product_identifiers" does not exist',
        },
      },
      {
        data: null,
        error: {
          code: '42P01',
          message: 'relation "rate.product_identifiers" does not exist',
        },
        status: 404,
      },
    ];
    for (const payload of schemaCases) {
      assert.equal(
        await defaultLookupOriginByMpnOrCode('MYX03VN/A', {
          client: makeOriginFakeClient({ product_identifiers: payload }),
        }),
        null
      );
      assert.equal(
        await defaultLookupOriginByAttestationUid(SAMPLE_UID, {
          client: makeOriginFakeClient({ product_attestations: payload }),
        }),
        null
      );
    }

    // Object.prototype pollution immunity: inherited status/error/data must be ignored
    const proto = Object.prototype as Record<string, unknown>;
    const savedStatus = Object.getOwnPropertyDescriptor(proto, 'status');
    const savedError = Object.getOwnPropertyDescriptor(proto, 'error');
    const savedData = Object.getOwnPropertyDescriptor(proto, 'data');
    try {
      Object.defineProperty(proto, 'status', {
        value: 503,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(proto, 'error', {
        value: { code: '57014', message: 'polluted' },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(proto, 'data', {
        value: 'polluted',
        configurable: true,
        writable: true,
      });

      const found = await defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeOriginFakeClient({
          product_identifiers: { data: [SAMPLE_IDENTIFIER_ROW] },
          master_products: { data: [SAMPLE_MASTER_PRODUCT] },
        }),
      });
      assert.ok(found && !('ambiguous' in found));
      assert.equal(found.masterProduct.id, SAMPLE_MP_ID);
    } finally {
      if (savedStatus) Object.defineProperty(proto, 'status', savedStatus);
      else delete proto.status;
      if (savedError) Object.defineProperty(proto, 'error', savedError);
      else delete proto.error;
      if (savedData) Object.defineProperty(proto, 'data', savedData);
      else delete proto.data;
    }
  });

  it('verify_product_origin returns isError: true on non-2xx, 204/205, 429, error.status outage, and malformed data envelopes across MPN and UID lookups', async () => {
    const outageCases: ReadonlyArray<{ label: string; payload: unknown }> = [
      {
        label: 'error-less 204',
        payload: { data: [], error: null, status: 204 },
      },
      {
        label: 'error-less 205',
        payload: { data: [], error: null, status: 205 },
      },
      {
        label: 'error-less 302',
        payload: { data: [], error: null, status: 302 },
      },
      {
        label: 'error-less 401',
        payload: { data: [], error: null, status: 401 },
      },
      {
        label: 'error-less 403',
        payload: { data: [], error: null, status: 403 },
      },
      {
        label: 'error-less 404',
        payload: { data: [], error: null, status: 404 },
      },
      {
        label: 'error-less 429',
        payload: { data: [], error: null, status: 429 },
      },
      { label: 'error-less 0', payload: { data: [], error: null, status: 0 } },
      {
        label: 'error-less -0',
        payload: { data: [], error: null, status: -0 },
      },
      {
        label: 'PGRST205 with error.status 429',
        payload: { data: null, error: { code: 'PGRST205', status: 429 } },
      },
      {
        label: 'null data on list query',
        payload: { data: null, error: null, status: 200 },
      },
      {
        label: 'missing data on list query',
        payload: { error: null, status: 200 },
      },
      {
        label: 'Date envelope',
        payload: Object.assign(new Date(), {
          data: [],
          error: null,
          status: 200,
        }),
      },
    ];

    for (const tc of outageCases) {
      setRateClientForTests(
        makeOriginFakeClient({ product_identifiers: tc.payload })
      );
      const mpnRes = await callVerifyProductOrigin('MYX03VN/A');
      assert.equal(mpnRes.status, 200, `MPN ${tc.label} HTTP status`);
      assert.equal(
        mpnRes.json.result?.isError,
        true,
        `MPN ${tc.label} must return isError: true`
      );
      assert.equal(mpnRes.json.result?.structuredContent.ok, false);
      assert.equal(mpnRes.json.result?.structuredContent.found, undefined);

      setRateClientForTests(
        makeOriginFakeClient({ product_attestations: tc.payload })
      );
      const uidRes = await callVerifyProductOrigin(SAMPLE_UID);
      assert.equal(uidRes.status, 200, `UID ${tc.label} HTTP status`);
      assert.equal(
        uidRes.json.result?.isError,
        true,
        `UID ${tc.label} must return isError: true`
      );
      assert.equal(uidRes.json.result?.structuredContent.ok, false);
      assert.equal(uidRes.json.result?.structuredContent.found, undefined);
    }

    // UID master_products.maybeSingle() with data: undefined fails closed with isError: true
    setRateClientForTests(
      makeOriginFakeClient({
        product_attestations: {
          data: [SAMPLE_ATTESTATION_ROW],
          error: null,
          status: 200,
        },
        master_products: { data: undefined, error: null, status: 200 },
      })
    );
    const uidUndefinedRowRes = await callVerifyProductOrigin(SAMPLE_UID);
    assert.equal(uidUndefinedRowRes.status, 200);
    assert.equal(uidUndefinedRowRes.json.result?.isError, true);
    assert.equal(uidUndefinedRowRes.json.result?.structuredContent.ok, false);
    assert.equal(
      uidUndefinedRowRes.json.result?.structuredContent.found,
      undefined
    );
  });
});
