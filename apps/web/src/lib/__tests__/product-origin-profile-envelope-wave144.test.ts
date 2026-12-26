import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';
import { withQuietConsole } from './quiet-console';

Object.assign(globalThis, { AsyncLocalStorage });

type ProductOriginProfileModule = typeof import('@/lib/product-origin-profile');
type RateApiModule = typeof import('@/lib/rate-api');

let originProfile!: ProductOriginProfileModule;
let rateApi!: RateApiModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  originProfile = await import('@/lib/product-origin-profile');
});

const MASTER_ID = '44444444-4444-4444-8444-444444445322';
const ITEM_ID = '55555555-5555-4555-8555-555555555322';
const IDENTIFIER_ID = '66666666-6666-4666-8666-666666665322';
const CERT_ID = '77777777-7777-4777-8777-777777775322';
const VALID_GTIN = '8934563138165';

const SAMPLE_MASTER_ROW = {
  id: MASTER_ID,
  slug: 'wave144-origin-phone',
  name: 'Wave144 Origin Phone',
  brand: 'Acme',
  model: 'W144',
  category_id: null,
  status: 'published',
  thumbnail: 'https://cdn.rate.vn/wave144.jpg',
  images: [],
  rating_score: 4.6,
  user_rating_weighted: 4.6,
  average_rating: 4.6,
  expert_rating: 8.8,
  total_reviews: 30,
  authentic_review_count: 24,
  min_price: 12_000_000,
  merchant_count: 4,
  metadata: { category_slug: 'smartphones' },
  specifications: {},
};

const SAMPLE_IDENTIFIER_ROW = {
  id: IDENTIFIER_ID,
  master_product_id: MASTER_ID,
  item_id: ITEM_ID,
  identifier_type: 'ean13',
  identifier_value: VALID_GTIN,
  normalized_value: VALID_GTIN,
  market_code: 'VN',
  gs1_prefix_country: 'VN',
  country_of_origin: 'VN',
  authorized_distributor: 'Acme Vietnam',
  provenance: 'brand_official',
  source_url: 'https://example.com/origin',
  verified_at: '2026-12-20T00:00:00Z',
  created_at: '2026-12-20T00:00:00Z',
};

const SAMPLE_CERT_ROW = {
  id: CERT_ID,
  master_product_id: MASTER_ID,
  item_id: ITEM_ID,
  cert_type: 'vn_cr_ict',
  cert_number: 'CR-5322-VN',
  issuing_authority: 'VNTA',
  holder_name: 'Acme Vietnam',
  holder_business_id: null,
  issued_at: '2026-01-01',
  expires_at: '2029-01-01',
  vietnamese_sub_label_required: true,
  official_lookup_url: 'https://vnta.gov.vn',
  verification_status: 'authority_matched',
  provenance: 'regulatory_registry',
  notes: null,
};

const SAMPLE_ORIGIN_PROFILE_ROW = {
  master_product_id: MASTER_ID,
  country_of_origin: 'VN',
  origin_status: 'resolved',
  conflicting_countries: [],
  provenance: 'brand_official',
  source_url: 'https://example.com/origin',
  source_listing_count: 3,
  verified_at: '2026-12-20T00:00:00Z',
};

const SAMPLE_ATTESTATION_ROW = {
  attestation_uid:
    '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a25322',
  chain_id: 7979,
  schema_uid:
    '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff5322',
  evidence_bundle_hash:
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  tx_hash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  verifier_tier: 3,
  active_cert_count: 1,
  status: 'active',
  revoked_at: null,
  revocation_reason: null,
  superseded_by_uid: null,
  expires_at: null,
  created_at: '2026-12-20T00:00:00Z',
};

class FakePostgrestError {
  code = 'PGRST205';
  message = 'Could not find the table rate.product_identifiers';
  status = 404;
}

class CustomRowClass {
  id = IDENTIFIER_ID;
  master_product_id = MASTER_ID;
}

class SubclassedArray<T> extends Array<T> {}

class ProtoUnavailableError extends Error {
  code = 'PGRST205';
}
Object.defineProperty(ProtoUnavailableError.prototype, 'name', {
  configurable: true,
  enumerable: false,
  value: 'RateDataUnavailableError',
});

function makeOwnProtoObject(
  props: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...props };
  Object.defineProperty(obj, '__proto__', {
    enumerable: true,
    configurable: true,
    value: { polluted: true },
  });
  return obj;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  key: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...extra };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter for ${key}`);
    },
  });
  return obj;
}

function makeThrowingIndexArray(): unknown[] {
  const arr: unknown[] = [null];
  Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('throwing index 0 getter');
    },
  });
  return arr;
}

function makeNonEnumerableIndexArray(row: Record<string, unknown>): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, '0', {
    enumerable: false,
    configurable: true,
    value: row,
  });
  return arr;
}

function makeOwnProtoArray(row: Record<string, unknown>): unknown[] {
  const arr: unknown[] = [row];
  Object.defineProperty(arr, '__proto__', {
    enumerable: true,
    configurable: true,
    value: { polluted: true },
  });
  return arr;
}

interface CacheTrace {
  sets: Array<{ cacheKey: string; value: unknown }>;
  store: Map<string, unknown>;
}

async function withStubIncrementalCache(
  fn: (trace: CacheTrace) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const trace: CacheTrace = {
    sets: [],
    store: new Map<string, unknown>(),
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      if (!trace.store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(trace.store.get(cacheKey)),
          },
        },
      };
    },
    async set(
      cacheKey: string,
      data: { body?: string; data?: { body?: string } }
    ): Promise<void> {
      const rawBody =
        typeof data?.body === 'string'
          ? data.body
          : typeof data?.data?.body === 'string'
            ? data.data.body
            : null;
      if (rawBody !== null) {
        const parsed: unknown = JSON.parse(rawBody);
        trace.sets.push({ cacheKey, value: parsed });
        trace.store.set(cacheKey, parsed);
      }
    },
  };

  try {
    await fn(trace);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

function makeChainClient(
  handler: (table: string, callIndex: number) => unknown
): RateSchemaClient {
  const counts = new Map<string, number>();
  return {
    from(table: string) {
      const callIndex = (counts.get(table) ?? 0) + 1;
      counts.set(table, callIndex);
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ['select', 'eq', 'in', 'or', 'order', 'limit']) {
        builder[method] = chain;
      }
      builder.then = (
        onFulfilled?: (v: unknown) => unknown,
        onRejected?: (e: unknown) => unknown
      ) =>
        Promise.resolve()
          .then(() => handler(table, callIndex))
          .then(onFulfilled, onRejected);
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function healthyEnvelopeForTable(
  table: string,
  masterId = MASTER_ID
): Record<string, unknown> {
  if (table === 'product_identifiers') {
    return {
      data: [{ ...SAMPLE_IDENTIFIER_ROW, master_product_id: masterId }],
      error: null,
      status: 200,
    };
  }
  if (table === 'product_certifications') {
    return {
      data: [{ ...SAMPLE_CERT_ROW, master_product_id: masterId }],
      error: null,
      status: 200,
    };
  }
  if (table === 'product_origin_profiles') {
    return {
      data: [{ ...SAMPLE_ORIGIN_PROFILE_ROW, master_product_id: masterId }],
      error: null,
      status: 200,
    };
  }
  if (table === 'product_attestations') {
    return {
      data: [SAMPLE_ATTESTATION_ROW],
      error: null,
      status: 200,
    };
  }
  if (table === 'master_products') {
    return {
      data: [{ ...SAMPLE_MASTER_ROW, id: masterId }],
      error: null,
      status: 200,
    };
  }
  return { data: [], error: null, status: 200 };
}

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
  originProfile.resetOriginSchemaCacheForTests();
});

describe('Wave 144: product-origin-profile 1xx/205/3xx/429 and non-plain envelope guards (DOS/Rate#5322)', () => {
  it('isOriginSchemaMissingError rejects 1xx/204/205/3xx/401/403/429/5xx, cross-masked statuses, and non-plain non-Error objects while keeping genuine PGRST205/42P01', () => {
    const { isOriginSchemaMissingError } = originProfile;
    // Genuine missing-schema cases stay true
    assert.equal(isOriginSchemaMissingError({ code: 'PGRST205' }), true);
    assert.equal(isOriginSchemaMissingError({ code: '42P01' }, 404), true);
    assert.equal(isOriginSchemaMissingError({ code: 'PGRST205' }, '404'), true);
    assert.equal(
      isOriginSchemaMissingError({ code: '42P01', status: 400 }),
      true
    );
    assert.equal(
      isOriginSchemaMissingError({ code: 'PGRST205', status: '404' }, 404),
      true
    );
    const nullProtoErr = Object.assign(Object.create(null), {
      code: 'PGRST205',
      status: 404,
    });
    assert.equal(isOriginSchemaMissingError(nullProtoErr, 404), true);
    const realErrorWithCode = Object.assign(
      new Error('Could not find the table rate.product_identifiers'),
      { code: 'PGRST205', status: 404 }
    );
    assert.equal(isOriginSchemaMissingError(realErrorWithCode, 404), true);
    const realErrorMessageOnly = new Error(
      'relation "rate.product_origin_profiles" does not exist'
    );
    assert.equal(isOriginSchemaMissingError(realErrorMessageOnly), true);

    // Every disallowed status must return false when set on error.status,
    // responseStatus, OR paired with 404 on the other side (no masking).
    const disallowedStatuses: readonly (number | string)[] = [
      100,
      101,
      102,
      103,
      '100',
      '103',
      204,
      '204',
      205,
      '205',
      300,
      301,
      302,
      304,
      307,
      308,
      '302',
      '307',
      401,
      '401',
      403,
      '403',
      408,
      '408',
      429,
      '429',
      500,
      502,
      503,
      504,
      '503',
    ];

    for (const status of disallowedStatuses) {
      assert.equal(
        isOriginSchemaMissingError({ code: 'PGRST205', status }),
        false,
        `error.status=${String(status)} must return false`
      );
      assert.equal(
        isOriginSchemaMissingError({ code: '42P01' }, status),
        false,
        `responseStatus=${String(status)} must return false`
      );
      assert.equal(
        isOriginSchemaMissingError({ code: 'PGRST205', status: 404 }, status),
        false,
        `error.status=404 must NOT mask responseStatus=${String(status)}`
      );
      assert.equal(
        isOriginSchemaMissingError({ code: '42P01', status }, 404),
        false,
        `responseStatus=404 must NOT mask error.status=${String(status)}`
      );
      assert.equal(
        isOriginSchemaMissingError(
          {
            message: 'relation "rate.product_identifiers" does not exist',
            status: '404',
          },
          status
        ),
        false,
        `message error with error.status="404" must NOT mask responseStatus=${String(status)}`
      );
    }

    // Invalid status formats must return false
    for (const invalidStatus of [
      0,
      -0,
      '0',
      99,
      600,
      200.5,
      '\t404',
      '404\n',
      '404\u0000',
      '404\uD800',
      null,
      Number.NaN,
    ]) {
      assert.equal(
        isOriginSchemaMissingError({ code: 'PGRST205', status: invalidStatus }),
        false,
        `invalid error.status=${String(invalidStatus)} must return false`
      );
      assert.equal(
        isOriginSchemaMissingError({ code: 'PGRST205' }, invalidStatus),
        false,
        `invalid responseStatus=${String(invalidStatus)} must return false`
      );
    }

    // Non-plain non-Error objects and hostile objects must return false
    const nonPlainObjects: ReadonlyArray<{ label: string; value: unknown }> = [
      {
        label: 'Date with PGRST205',
        value: Object.assign(new Date(), {
          code: 'PGRST205',
          message: 'Could not find the table',
        }),
      },
      {
        label: 'Map with 42P01',
        value: Object.assign(new Map(), {
          code: '42P01',
          message: 'relation "rate.x" does not exist',
        }),
      },
      {
        label: 'Set with PGRST205',
        value: Object.assign(new Set(), { code: 'PGRST205' }),
      },
      {
        label: 'RegExp with PGRST205',
        value: Object.assign(/missing/, { code: 'PGRST205' }),
      },
      {
        label: 'custom class instance',
        value: new FakePostgrestError(),
      },
      {
        label: 'prototype-delegated object',
        value: Object.create({ code: 'PGRST205' }),
      },
      {
        label: 'object with own __proto__',
        value: makeOwnProtoObject({ code: 'PGRST205' }),
      },
      {
        label: 'revoked proxy',
        value: makeRevokedProxy(),
      },
      {
        label: 'throwing message getter with PGRST205',
        value: makeThrowingGetterObject('message', { code: 'PGRST205' }),
      },
      {
        label: 'throwing code getter',
        value: makeThrowingGetterObject('code', {
          message: 'Could not find the table',
        }),
      },
      {
        label: 'Error subclass with prototype name RateDataUnavailableError',
        value: new ProtoUnavailableError('Could not find the table'),
      },
    ];

    for (const tc of nonPlainObjects) {
      assert.equal(
        isOriginSchemaMissingError(tc.value, 404),
        false,
        `${tc.label} must return false`
      );
    }
  });

  it('rejects error-less 1xx, 204, 205, 3xx, 401, 403, 429, and 5xx envelopes across all 4 getProductOriginProfile tables without poisoning withRateDataCache or arming missing-schema caches', async () => {
    const {
      getProductOriginProfile,
      getProductOriginProfileResult,
      resetOriginSchemaCacheForTests,
    } = originProfile;
    const { setRateClientForTests } = rateApi;
    const tables = [
      'product_identifiers',
      'product_certifications',
      'product_origin_profiles',
      'product_attestations',
    ] as const;
    const errorlessBadStatuses: readonly (number | string)[] = [
      100,
      103,
      '100',
      204,
      205,
      '205',
      300,
      301,
      302,
      304,
      307,
      308,
      '302',
      401,
      403,
      429,
      '429',
      503,
    ];

    await withQuietConsole(async () => {
      for (let tIdx = 0; tIdx < tables.length; tIdx += 1) {
        const failTable = tables[tIdx]!;
        for (let sIdx = 0; sIdx < errorlessBadStatuses.length; sIdx += 1) {
          const status = errorlessBadStatuses[sIdx]!;
          resetOriginSchemaCacheForTests();
          const uniqueMasterId = `11111111-1111-4111-8111-${String(
            tIdx * 100 + sIdx
          ).padStart(12, '0')}`;

          await withStubIncrementalCache(async (trace) => {
            let healthy = false;
            setRateClientForTests(
              makeChainClient((table) => {
                if (!healthy && table === failTable) {
                  return { data: [], error: null, status };
                }
                return healthyEnvelopeForTable(table, uniqueMasterId);
              })
            );

            const degraded = await getProductOriginProfileResult({
              masterProductId: uniqueMasterId,
            });
            assert.equal(
              degraded.degraded,
              true,
              `${failTable} error-less status=${String(status)} must mark degraded: true`
            );
            assert.equal(
              trace.sets.length,
              0,
              `${failTable} error-less status=${String(status)} must NEVER write to withRateDataCache`
            );

            // Recovery succeeds immediately without resetting negative caches
            healthy = true;
            const recovered = await getProductOriginProfile({
              masterProductId: uniqueMasterId,
            });
            assert.equal(recovered.schemaReady, true);
            assert.equal(recovered.identifiers.length, 1);
            assert.equal(recovered.certifications.length, 1);
            assert.equal(recovered.originProfile?.countryOfOrigin, 'VN');
            assert.equal(recovered.attestation?.status, 'active');
            assert.equal(trace.sets.length, 1);
          });
        }
      }
    });
  });

  it('never falsely arms missing-schema TTL caches or poisons withRateDataCache when PGRST205/42P01 is paired with 1xx/204/205/3xx/401/403/429/503, cross-masked 404, or non-plain errors across all 4 tables', async () => {
    const {
      getProductOriginProfile,
      getProductOriginProfileResult,
      resetOriginSchemaCacheForTests,
    } = originProfile;
    const { setRateClientForTests } = rateApi;
    const tables = [
      'product_identifiers',
      'product_certifications',
      'product_origin_profiles',
      'product_attestations',
    ] as const;

    const maskedErrorEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      {
        label: 'PGRST205 with status 100',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 100,
        },
      },
      {
        label: 'PGRST205 with status 205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 205,
        },
      },
      {
        label: 'PGRST205 with status 302',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 302,
        },
      },
      {
        label: 'PGRST205 with status 401',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 401,
        },
      },
      {
        label: 'PGRST205 with status 403',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 403,
        },
      },
      {
        label: 'PGRST205 with status 429',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 429,
        },
      },
      {
        label: 'error.status 404 masked by responseStatus 429',
        envelope: {
          data: null,
          error: {
            code: 'PGRST205',
            status: 404,
            message: 'Could not find the table',
          },
          status: 429,
        },
      },
      {
        label: 'responseStatus 404 masked by error.status 429',
        envelope: {
          data: null,
          error: {
            code: '42P01',
            status: 429,
            message: 'relation does not exist',
          },
          status: 404,
        },
      },
      {
        label: 'error.status 404 masked by responseStatus 403',
        envelope: {
          data: null,
          error: {
            code: 'PGRST205',
            status: 404,
            message: 'Could not find the table',
          },
          status: 403,
        },
      },
      {
        label: 'error.status 404 masked by responseStatus 302',
        envelope: {
          data: null,
          error: {
            code: 'PGRST205',
            status: 404,
            message: 'Could not find the table',
          },
          status: 302,
        },
      },
      {
        label: 'responseStatus 404 masked by error.status 205',
        envelope: {
          data: null,
          error: {
            code: 'PGRST205',
            status: 205,
            message: 'Could not find the table',
          },
          status: 404,
        },
      },
      {
        label: 'non-plain Date error payload with PGRST205',
        envelope: {
          data: null,
          error: Object.assign(new Date(), { code: 'PGRST205' }),
          status: 404,
        },
      },
      {
        label: 'non-plain Map error payload with 42P01',
        envelope: {
          data: null,
          error: Object.assign(new Map(), { code: '42P01' }),
          status: 404,
        },
      },
      {
        label: 'custom class error payload with PGRST205',
        envelope: {
          data: null,
          error: new FakePostgrestError(),
          status: 404,
        },
      },
    ];

    await withQuietConsole(async () => {
      for (let tIdx = 0; tIdx < tables.length; tIdx += 1) {
        const failTable = tables[tIdx]!;
        for (let cIdx = 0; cIdx < maskedErrorEnvelopes.length; cIdx += 1) {
          const tc = maskedErrorEnvelopes[cIdx]!;
          resetOriginSchemaCacheForTests();
          const uniqueMasterId = `22222222-2222-4222-8222-${String(
            tIdx * 100 + cIdx
          ).padStart(12, '0')}`;

          await withStubIncrementalCache(async (trace) => {
            let healthy = false;
            setRateClientForTests(
              makeChainClient((table) => {
                if (!healthy && table === failTable) {
                  return tc.envelope;
                }
                return healthyEnvelopeForTable(table, uniqueMasterId);
              })
            );

            const degraded = await getProductOriginProfileResult({
              masterProductId: uniqueMasterId,
            });
            assert.equal(
              degraded.degraded,
              true,
              `${failTable} ${tc.label} must mark degraded: true`
            );
            assert.equal(
              trace.sets.length,
              0,
              `${failTable} ${tc.label} must NEVER write into withRateDataCache`
            );

            // Must recover immediately on next request without calling
            // resetOriginSchemaCacheForTests(), proving negative TTL was NOT armed.
            healthy = true;
            const recovered = await getProductOriginProfile({
              masterProductId: uniqueMasterId,
            });
            assert.equal(recovered.schemaReady, true);
            assert.equal(recovered.identifiers.length, 1);
            assert.equal(recovered.certifications.length, 1);
            assert.equal(recovered.originProfile?.countryOfOrigin, 'VN');
            assert.equal(recovered.attestation?.status, 'active');
            assert.equal(trace.sets.length, 1);
          });
        }
      }
    });
  });

  it('rejects non-plain data arrays and corrupted list rows across all 4 getProductOriginProfile tables without poisoning withRateDataCache', async () => {
    const {
      getProductOriginProfile,
      getProductOriginProfileResult,
      resetOriginSchemaCacheForTests,
    } = originProfile;
    const { setRateClientForTests } = rateApi;
    const tables = [
      'product_identifiers',
      'product_certifications',
      'product_origin_profiles',
      'product_attestations',
    ] as const;

    const buildCorruptedListPayloads = (
      validRow: Record<string, unknown>
    ): ReadonlyArray<{ readonly label: string; readonly data: unknown }> => {
      const subArr = new SubclassedArray<unknown>();
      subArr.push(validRow);
      const sparse = new Array(2);
      sparse[0] = validRow;
      return [
        { label: 'subclassed Array', data: subArr },
        {
          label: 'array with own __proto__',
          data: makeOwnProtoArray(validRow),
        },
        { label: 'sparse array', data: sparse },
        {
          label: 'non-enumerable index array',
          data: makeNonEnumerableIndexArray(validRow),
        },
        {
          label: 'throwing index getter array',
          data: makeThrowingIndexArray(),
        },
        { label: 'null row entry', data: [validRow, null] },
        { label: 'undefined row entry', data: [undefined] },
        { label: 'primitive string row entry', data: ['<html>503</html>'] },
        { label: 'nested array row entry', data: [[validRow]] },
        { label: 'Date row entry', data: [new Date()] },
        { label: 'Map row entry', data: [new Map()] },
        { label: 'custom class row entry', data: [new CustomRowClass()] },
        {
          label: 'prototype-delegated row entry',
          data: [Object.create(validRow)],
        },
        {
          label: 'row with own __proto__',
          data: [makeOwnProtoObject(validRow)],
        },
        { label: 'revoked proxy row entry', data: [makeRevokedProxy()] },
      ];
    };

    const validRowForTable = (
      table: (typeof tables)[number],
      masterId: string
    ): Record<string, unknown> => {
      if (table === 'product_identifiers') {
        return { ...SAMPLE_IDENTIFIER_ROW, master_product_id: masterId };
      }
      if (table === 'product_certifications') {
        return { ...SAMPLE_CERT_ROW, master_product_id: masterId };
      }
      if (table === 'product_origin_profiles') {
        return { ...SAMPLE_ORIGIN_PROFILE_ROW, master_product_id: masterId };
      }
      return SAMPLE_ATTESTATION_ROW;
    };

    await withQuietConsole(async () => {
      for (let tIdx = 0; tIdx < tables.length; tIdx += 1) {
        const failTable = tables[tIdx]!;
        const sampleMasterId = `33333333-3333-4333-8333-${String(tIdx).padStart(12, '0')}`;
        const cases = buildCorruptedListPayloads(
          validRowForTable(failTable, sampleMasterId)
        );
        for (let cIdx = 0; cIdx < cases.length; cIdx += 1) {
          const tc = cases[cIdx]!;
          resetOriginSchemaCacheForTests();
          const uniqueMasterId = `33333333-3333-4333-8333-${String(
            tIdx * 100 + cIdx + 1
          ).padStart(12, '0')}`;

          await withStubIncrementalCache(async (trace) => {
            let healthy = false;
            setRateClientForTests(
              makeChainClient((table) => {
                if (!healthy && table === failTable) {
                  return { data: tc.data, error: null, status: 200 };
                }
                return healthyEnvelopeForTable(table, uniqueMasterId);
              })
            );

            const degraded = await getProductOriginProfileResult({
              masterProductId: uniqueMasterId,
            });
            assert.equal(
              degraded.degraded,
              true,
              `${failTable} ${tc.label} must fail closed with degraded: true`
            );
            assert.equal(
              trace.sets.length,
              0,
              `${failTable} ${tc.label} must NEVER write into withRateDataCache`
            );

            healthy = true;
            const recovered = await getProductOriginProfile({
              masterProductId: uniqueMasterId,
            });
            assert.equal(recovered.schemaReady, true);
            assert.equal(trace.sets.length, 1);
          });
        }
      }
    });
  });

  it('lookupMasterProductByGtin fails closed on 1xx/205/3xx/401/403/429, cross-masked errors, non-plain errors, and corrupted list rows across all primary and optional queries', async () => {
    const { lookupMasterProductByGtin, resetOriginSchemaCacheForTests } =
      originProfile;
    const { RateDataUnavailableError } = rateApi;
    const subArr = new SubclassedArray<unknown>();
    subArr.push(SAMPLE_IDENTIFIER_ROW);
    const sparse = new Array(2);
    sparse[0] = SAMPLE_IDENTIFIER_ROW;

    const badEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      {
        label: 'error-less 100',
        envelope: { data: [], error: null, status: 100 },
      },
      {
        label: 'error-less 103',
        envelope: { data: [], error: null, status: '103' },
      },
      {
        label: 'error-less 204',
        envelope: { data: [], error: null, status: 204 },
      },
      {
        label: 'error-less 205',
        envelope: { data: [], error: null, status: 205 },
      },
      {
        label: 'error-less 302',
        envelope: { data: [], error: null, status: 302 },
      },
      {
        label: 'error-less 307',
        envelope: { data: [], error: null, status: '307' },
      },
      {
        label: 'error-less 401',
        envelope: { data: [], error: null, status: 401 },
      },
      {
        label: 'error-less 403',
        envelope: { data: [], error: null, status: 403 },
      },
      {
        label: 'error-less 429',
        envelope: { data: [], error: null, status: 429 },
      },
      {
        label: 'PGRST205 with status 100',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'missing' },
          status: 100,
        },
      },
      {
        label: 'PGRST205 with status 205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'missing' },
          status: 205,
        },
      },
      {
        label: 'PGRST205 with status 302',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'missing' },
          status: 302,
        },
      },
      {
        label: 'PGRST205 with error.status 404 and responseStatus 429',
        envelope: {
          data: null,
          error: { code: 'PGRST205', status: 404, message: 'missing' },
          status: 429,
        },
      },
      {
        label: '42P01 with error.status 429 and responseStatus 404',
        envelope: {
          data: null,
          error: { code: '42P01', status: 429, message: 'missing' },
          status: 404,
        },
      },
      {
        label: 'PGRST205 with error.status 404 and responseStatus 401',
        envelope: {
          data: null,
          error: { code: 'PGRST205', status: 404, message: 'missing' },
          status: 401,
        },
      },
      {
        label: 'PGRST205 with error.status 403 and responseStatus 404',
        envelope: {
          data: null,
          error: { code: 'PGRST205', status: 403, message: 'missing' },
          status: 404,
        },
      },
      {
        label: 'non-plain Date error',
        envelope: {
          data: null,
          error: Object.assign(new Date(), { code: 'PGRST205' }),
          status: 404,
        },
      },
      {
        label: 'custom class error',
        envelope: {
          data: null,
          error: new FakePostgrestError(),
          status: 404,
        },
      },
      {
        label: 'subclassed Array data',
        envelope: { data: subArr, error: null, status: 200 },
      },
      {
        label: 'sparse Array data',
        envelope: { data: sparse, error: null, status: 200 },
      },
      {
        label: 'non-plain Date row in data',
        envelope: { data: [new Date()], error: null, status: 200 },
      },
      {
        label: 'null row in data',
        envelope: { data: [null], error: null, status: 200 },
      },
      {
        label: 'prototype-delegated row in data',
        envelope: {
          data: [Object.create(SAMPLE_IDENTIFIER_ROW)],
          error: null,
          status: 200,
        },
      },
    ];

    await withQuietConsole(async () => {
      // 1. Primary product_identifiers and master_products must throw
      //    RateDataUnavailableError and NEVER arm the missing-schema TTL.
      for (const tc of badEnvelopes) {
        resetOriginSchemaCacheForTests();
        await assert.rejects(
          () =>
            lookupMasterProductByGtin(VALID_GTIN, {
              client: makeChainClient(() => tc.envelope),
            }),
          RateDataUnavailableError,
          `primary product_identifiers ${tc.label} must throw RateDataUnavailableError`
        );

        // Confirm negative cache was NOT armed
        const afterIdFailure = await lookupMasterProductByGtin(VALID_GTIN, {
          client: makeChainClient((table) => healthyEnvelopeForTable(table)),
        });
        assert.equal(afterIdFailure?.matched, true);
        assert.equal(afterIdFailure?.schemaReady, true);

        resetOriginSchemaCacheForTests();
        await assert.rejects(
          () =>
            lookupMasterProductByGtin(VALID_GTIN, {
              client: makeChainClient((table) => {
                if (table === 'master_products') return tc.envelope;
                return healthyEnvelopeForTable(table);
              }),
            }),
          RateDataUnavailableError,
          `primary master_products ${tc.label} must throw RateDataUnavailableError`
        );
      }

      // 2. Optional tables (product_certifications, sibling product_identifiers,
      //    product_origin_profiles, product_attestations) must mark
      //    onCacheability(false) and NEVER arm isolated negative caches.
      const optionalSites = [
        'product_certifications',
        'sibling_identifiers',
        'product_origin_profiles',
        'product_attestations',
      ] as const;

      for (const optSite of optionalSites) {
        for (const tc of badEnvelopes) {
          resetOriginSchemaCacheForTests();
          let cacheableFlag: boolean | null = null;
          const res = await lookupMasterProductByGtin(VALID_GTIN, {
            client: makeChainClient((table, callIndex) => {
              if (
                optSite === 'sibling_identifiers' &&
                table === 'product_identifiers' &&
                callIndex > 1
              ) {
                return tc.envelope;
              }
              if (table === optSite) {
                return tc.envelope;
              }
              return healthyEnvelopeForTable(table);
            }),
            onCacheability: (cacheable) => {
              cacheableFlag = cacheable;
            },
          });

          assert.equal(res?.matched, true);
          assert.equal(
            cacheableFlag,
            false,
            `optional ${optSite} ${tc.label} must mark onCacheability(false)`
          );

          // Confirm isolated negative cache was NOT armed: next lookup with
          // healthy client returns full optional data and cacheable === true.
          let recoveryCacheable: boolean | null = null;
          const recovered = await lookupMasterProductByGtin(VALID_GTIN, {
            client: makeChainClient((table) => healthyEnvelopeForTable(table)),
            onCacheability: (cacheable) => {
              recoveryCacheable = cacheable;
            },
          });
          assert.equal(recovered?.matched, true);
          assert.equal(recoveryCacheable, true);
          assert.equal(recovered?.match.certifications.length, 1);
          assert.equal(recovered?.match.originProfile?.countryOfOrigin, 'VN');
          assert.equal(recovered?.match.attestation?.status, 'active');
        }
      }
    });
  });

  it('never arms missing-schema TTL caches when a query rejects with a non-plain or disallowed-status thrown error', async () => {
    const {
      getProductOriginProfileResult,
      lookupMasterProductByGtin,
      resetOriginSchemaCacheForTests,
    } = originProfile;
    const rejectedErrors: ReadonlyArray<{
      readonly label: string;
      readonly err: unknown;
    }> = [
      {
        label: 'thrown PGRST205 with status 429',
        err: { code: 'PGRST205', status: 429, message: 'Too Many Requests' },
      },
      {
        label: 'thrown 42P01 with status 403',
        err: { code: '42P01', status: 403, message: 'Forbidden' },
      },
      {
        label: 'thrown PGRST205 with status 302',
        err: { code: 'PGRST205', status: 302, message: 'Found' },
      },
      {
        label: 'thrown PGRST205 with status 205',
        err: { code: 'PGRST205', status: 205, message: 'Reset Content' },
      },
      {
        label: 'thrown Date with PGRST205',
        err: Object.assign(new Date(), { code: 'PGRST205' }),
      },
      {
        label: 'thrown Map with 42P01',
        err: Object.assign(new Map(), { code: '42P01' }),
      },
      {
        label: 'thrown custom class with PGRST205',
        err: new FakePostgrestError(),
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of rejectedErrors) {
        resetOriginSchemaCacheForTests();
        const degraded = await getProductOriginProfileResult({
          masterProductId: MASTER_ID,
          client: makeChainClient((table) => {
            if (table === 'product_identifiers') {
              throw tc.err;
            }
            return healthyEnvelopeForTable(table);
          }),
        });
        assert.equal(
          degraded.degraded,
          true,
          `getProductOriginProfileResult ${tc.label} must mark degraded: true`
        );

        // Must NOT have armed missing-schema TTL
        const recovered = await getProductOriginProfileResult({
          masterProductId: MASTER_ID,
          client: makeChainClient((table) => healthyEnvelopeForTable(table)),
        });
        assert.equal(recovered.degraded, false);
        assert.equal(recovered.profile.schemaReady, true);
        assert.equal(recovered.profile.identifiers.length, 1);

        // lookupMasterProductByGtin must also reject and not arm TTL
        resetOriginSchemaCacheForTests();
        await assert.rejects(() =>
          lookupMasterProductByGtin(VALID_GTIN, {
            client: makeChainClient((table) => {
              if (table === 'product_identifiers') {
                throw tc.err;
              }
              return healthyEnvelopeForTable(table);
            }),
          })
        );
        const recoveredLookup = await lookupMasterProductByGtin(VALID_GTIN, {
          client: makeChainClient((table) => healthyEnvelopeForTable(table)),
        });
        assert.equal(recoveredLookup?.matched, true);
      }
    });
  });
});
