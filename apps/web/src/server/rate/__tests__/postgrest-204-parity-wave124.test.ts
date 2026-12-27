import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { buildOriginAttestationPayload } from '@/lib/product-origin-attestation';
import type {
  MasterProduct,
  MerchantOffer,
  RateSchemaClient,
} from '@/lib/rate-api';
import type { ItemCompareClient } from '../item-compare';
import type { ProductPointsDeps } from '../product-points';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

Object.assign(globalThis, { AsyncLocalStorage });

type NextServerModule = typeof import('next/server');
type RateApiModule = typeof import('@/lib/rate-api');
type ProductPointsModule = typeof import('../product-points');
type ItemCompareModule = typeof import('../item-compare');
type ComboCartModule = typeof import('../combo-cart');
type ComboCartRouteModule = typeof import('@/app/api/v1/rate/combo-cart/route');
type OriginEvidenceRouteModule =
  typeof import('@/app/api/v1/rate/origin-evidence/[uid]/route');

let NextRequestCtor!: NextServerModule['NextRequest'];
let rateApi!: RateApiModule;
let productPoints!: ProductPointsModule;
let itemCompare!: ItemCompareModule;
let comboCart!: ComboCartModule;
let comboCartRoute!: ComboCartRouteModule;
let originEvidenceRoute!: OriginEvidenceRouteModule;

before(async () => {
  ({ NextRequest: NextRequestCtor } = await import('next/server'));
  rateApi = await import('@/lib/rate-api');
  productPoints = await import('../product-points');
  itemCompare = await import('../item-compare');
  comboCart = await import('../combo-cart');
  comboCartRoute = await import('@/app/api/v1/rate/combo-cart/route');
  originEvidenceRoute =
    await import('@/app/api/v1/rate/origin-evidence/[uid]/route');
});

const MASTER_ID = '11111111-1111-4111-8111-111111115051';
const ITEM_ID = '22222222-2222-4222-8222-222222225051';
const VARIANT_ID = '33333333-3333-4333-8333-333333335051';
const CATEGORY_A_ID = '44444444-4444-4444-8444-444444445051';
const CATEGORY_B_ID = '55555555-5555-4555-8555-555555555051';
const COMBO_MASTER_A_ID = '66666666-6666-4666-8666-666666665051';
const COMBO_MASTER_B_ID = '77777777-7777-4777-8777-777777775051';
const OFFER_A_ID = '88888888-8888-4888-8888-888888885051';
const OFFER_B_ID = '99999999-9999-4999-8999-999999995051';
const MERCHANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5051';

const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a25051';

const SAMPLE_ATTESTATION = buildOriginAttestationPayload({
  masterProductId: MASTER_ID,
  gtin14: '8934563138165',
  originCountry: 'VN',
  dosOrgId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5051',
  enterpriseTaxId: '0312345678',
  now: 1_800_000_000,
  verifiedAt: 1_800_000_000,
  expirationTime: 1_802_592_000,
  certifications: [
    {
      certType: 'vn_cbmp',
      certNumber: 'CBMP-5051/26/CBMP-QLD',
      issuingAuthority: 'Drug Administration of Vietnam (DAV)',
      holderName: 'Cong ty TNHH Rate Wave 124',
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

const SAMPLE_POINT_ROW = {
  id: 'pt-5051-1',
  master_id: MASTER_ID,
  criterion_key: 'battery',
  kind: 'pro',
  label: 'Strong two-day battery life',
  support: 3.5,
  reviewer_count: 5,
  has_expert: true,
  first_seen: '2026-12-01T00:00:00Z',
  last_seen: '2026-12-20T00:00:00Z',
  method: 'ai',
  updated_at: '2026-12-20T00:00:00Z',
};

const SAMPLE_ITEM_ROW = {
  id: ITEM_ID,
  item_key: 'acme:wave124-phone',
  slug: 'wave124-phone',
  name: 'Wave 124 Phone',
  brand: 'Acme',
  model: 'Wave 124',
  category_id: CATEGORY_A_ID,
  default_variant_id: VARIANT_ID,
  min_price: 15_000_000,
  max_price: 18_000_000,
  price_variant_count: 1,
  merchant_count: 2,
  listing_count: 2,
  unknown_variant_listing_count: 0,
  updated_at: '2026-12-20T00:00:00Z',
  entity_type: 'product',
};

const SAMPLE_VARIANT_ROW = {
  id: VARIANT_ID,
  item_id: ITEM_ID,
  slug: 'wave124-phone-256gb',
  name: 'Wave 124 Phone 256GB',
  variant_key: '256gb',
  variant_name: '256GB',
  sort_order: 1,
  storage_gb: 256,
  min_price: 15_000_000,
  max_price: 18_000_000,
  merchant_count: 2,
  status: 'published',
};

const prevItemModelEnv = process.env.RATE_ITEM_MODEL;

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
  if (prevItemModelEnv === undefined) {
    delete process.env.RATE_ITEM_MODEL;
  } else {
    process.env.RATE_ITEM_MODEL = prevItemModelEnv;
  }
});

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

interface RecordedQueryState {
  table: string;
  selectCols: string;
  eqs: Map<string, unknown>;
  ins: Map<string, readonly unknown[]>;
  isNulls: string[];
  filters: Array<{ col: string; op: string; val: unknown }>;
  contains: Array<{ col: string; val: unknown }>;
  rangeFrom: number;
  isMaybeSingle: boolean;
  isLimit: boolean;
}

function makeQueryClient(
  exec: (state: RecordedQueryState) => Promise<unknown> | unknown
): RateSchemaClient {
  return {
    from(table: string) {
      const state: RecordedQueryState = {
        table,
        selectCols: '',
        eqs: new Map(),
        ins: new Map(),
        isNulls: [],
        filters: [],
        contains: [],
        rangeFrom: 0,
        isMaybeSingle: false,
        isLimit: false,
      };
      const builder: Record<string, unknown> = {
        select(cols: string) {
          state.selectCols = cols;
          return builder;
        },
        eq(col: string, val: unknown) {
          state.eqs.set(col, val);
          return builder;
        },
        in(col: string, vals: readonly unknown[]) {
          state.ins.set(col, vals);
          return builder;
        },
        is(col: string) {
          state.isNulls.push(col);
          return builder;
        },
        filter(col: string, op: string, val: unknown) {
          state.filters.push({ col, op, val });
          return builder;
        },
        contains(col: string, val: unknown) {
          state.contains.push({ col, val });
          return builder;
        },
        lte() {
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          state.isLimit = true;
          return Promise.resolve(exec(state));
        },
        range(from: number) {
          state.rangeFrom = from;
          return Promise.resolve(exec(state));
        },
        maybeSingle() {
          state.isMaybeSingle = true;
          return Promise.resolve(exec(state));
        },
        then(
          onFulfilled?: (val: unknown) => unknown,
          onRejected?: (err: unknown) => unknown
        ) {
          return Promise.resolve(exec(state)).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function makeComboMaster(
  id: string,
  slug: string,
  categoryId: string
): MasterProduct {
  return {
    id,
    slug,
    name: slug,
    brand: 'Acme',
    model: slug,
    category_id: categoryId,
    status: 'published',
    min_price: 5_000_000,
    max_price: 5_500_000,
    merchant_count: 1,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    expert_rating: null,
    total_reviews: 10,
    authentic_review_count: 10,
    metadata: {},
    specifications: {},
    updated_at: '2026-12-20T00:00:00Z',
  } as unknown as MasterProduct;
}

function makeComboOffer(id: string, masterId: string): MerchantOffer {
  return {
    id,
    product_id: id,
    cluster_id: masterId,
    price: 5_000_000,
    price_original: 5_500_000,
    currency: 'VND',
    availability: 'in_stock',
    url: `https://shop.example.com/${masterId}`,
    updated_at: '2026-12-20T00:00:00Z',
    merchant: {
      id: MERCHANT_ID,
      name: 'Acme Official Store',
      platform: 'shopee',
      is_official: true,
      trust_score: 92,
    },
  } as unknown as MerchantOffer;
}

function makeThrowingGetterEnvelope(prop: 'status' | 'error' | 'data'): object {
  const obj: Record<string, unknown> = { data: null, error: null, status: 200 };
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

describe('Wave 124 PostgREST HTTP 204 and invalid-status parity (DOS/Rate#5051)', () => {
  describe('product-points.ts', () => {
    it('throws RateDataUnavailableError with HTTP 204 on status 204 across all 4 query paths', async () => {
      const status204Envelopes: ReadonlyArray<{
        label: string;
        envelope: unknown;
      }> = [
        {
          label: 'numeric 204 with null data',
          envelope: { data: null, error: null, status: 204 },
        },
        {
          label: 'numeric 204 with empty array data',
          envelope: { data: [], error: null, status: 204 },
        },
        {
          label: 'string 204 with null data',
          envelope: { data: null, error: null, status: '204' },
        },
      ];

      for (const tc of status204Envelopes) {
        // 1. product_points paged query
        const pointsClient = makeQueryClient((state) => {
          if (state.table === 'product_points') return tc.envelope;
          return { data: [], error: null, status: 200 };
        }) as unknown as NonNullable<ProductPointsDeps['client']>;

        await assert.rejects(
          () =>
            productPoints.getMasterProductPoints(
              MASTER_ID,
              'smartphones',
              null,
              { client: pointsClient }
            ),
          (err: unknown) => {
            assert.ok(err instanceof rateApi.RateDataUnavailableError);
            assert.match(err.message, /HTTP 204/);
            return true;
          },
          `product_points query (${tc.label}) must reject with HTTP 204`
        );

        // 2. product-scoped reviews paged query
        const reviewsClient = makeQueryClient((state) => {
          if (state.table === 'product_points') {
            return {
              data: state.rangeFrom === 0 ? [SAMPLE_POINT_ROW] : [],
              error: null,
              status: 200,
              count: 1,
            };
          }
          if (
            state.table === 'reviews' &&
            !state.isNulls.includes('product_id')
          ) {
            return tc.envelope;
          }
          return { data: [], error: null, status: 200 };
        }) as unknown as NonNullable<ProductPointsDeps['client']>;

        await assert.rejects(
          () =>
            productPoints.getMasterProductPoints(
              MASTER_ID,
              'smartphones',
              null,
              { client: reviewsClient }
            ),
          (err: unknown) => {
            assert.ok(err instanceof rateApi.RateDataUnavailableError);
            assert.match(err.message, /HTTP 204/);
            return true;
          },
          `product reviews query (${tc.label}) must reject with HTTP 204`
        );

        // 3. master_products item_id .maybeSingle() lookup
        const masterLookupClient = makeQueryClient((state) => {
          if (state.table === 'product_points') {
            return {
              data: state.rangeFrom === 0 ? [SAMPLE_POINT_ROW] : [],
              error: null,
              status: 200,
              count: 1,
            };
          }
          if (state.table === 'reviews') {
            return { data: [], error: null, status: 200, count: 0 };
          }
          if (state.table === 'master_products') {
            return tc.envelope;
          }
          return { data: [], error: null, status: 200 };
        }) as unknown as NonNullable<ProductPointsDeps['client']>;

        await assert.rejects(
          () =>
            productPoints.getMasterProductPoints(
              MASTER_ID,
              'smartphones',
              null,
              { client: masterLookupClient }
            ),
          (err: unknown) => {
            assert.ok(err instanceof rateApi.RateDataUnavailableError);
            assert.match(err.message, /HTTP 204/);
            return true;
          },
          `master_products item lookup (${tc.label}) must reject with HTTP 204`
        );

        // 4. item-direct reviews paged query (ignoreMissingSchema: true)
        const itemDirectClient = makeQueryClient((state) => {
          if (state.table === 'product_points') {
            return {
              data: state.rangeFrom === 0 ? [SAMPLE_POINT_ROW] : [],
              error: null,
              status: 200,
              count: 1,
            };
          }
          if (
            state.table === 'reviews' &&
            state.isNulls.includes('product_id')
          ) {
            return tc.envelope;
          }
          if (state.table === 'reviews') {
            return { data: [], error: null, status: 200, count: 0 };
          }
          return { data: [], error: null, status: 200 };
        }) as unknown as NonNullable<ProductPointsDeps['client']>;

        await assert.rejects(
          () =>
            productPoints.getMasterProductPoints(
              MASTER_ID,
              'smartphones',
              ITEM_ID,
              { client: itemDirectClient }
            ),
          (err: unknown) => {
            assert.ok(err instanceof rateApi.RateDataUnavailableError);
            assert.match(err.message, /HTTP 204/);
            return true;
          },
          `item-direct reviews query (${tc.label}) must reject with HTTP 204`
        );
      }
    });

    it('rejects error-less 4xx, status 0, invalid statuses, and missing data, and never caches 204 in Data Cache', async () => {
      const badEnvelopes: ReadonlyArray<{ label: string; envelope: unknown }> =
        [
          {
            label: 'error-less 401',
            envelope: { data: null, error: null, status: 401 },
          },
          {
            label: 'error-less 403',
            envelope: { data: null, error: null, status: 403 },
          },
          {
            label: 'error-less 429',
            envelope: { data: null, error: null, status: 429 },
          },
          {
            label: 'status 0',
            envelope: { data: null, error: null, status: 0 },
          },
          {
            label: 'status 99',
            envelope: { data: null, error: null, status: 99 },
          },
          {
            label: 'status 600',
            envelope: { data: null, error: null, status: 600 },
          },
          {
            label: 'float status',
            envelope: { data: null, error: null, status: 200.5 },
          },
          {
            label: 'string bad status',
            envelope: { data: null, error: null, status: 'bad' },
          },
          {
            label: 'missing data field',
            envelope: { error: null, status: 200 },
          },
        ];

      for (const tc of badEnvelopes) {
        const client = makeQueryClient(
          () => tc.envelope
        ) as unknown as NonNullable<ProductPointsDeps['client']>;
        await assert.rejects(
          () =>
            productPoints.getMasterProductPoints(
              MASTER_ID,
              'smartphones',
              null,
              { client }
            ),
          rateApi.RateDataUnavailableError,
          `${tc.label} must throw RateDataUnavailableError`
        );
      }

      await withStubIncrementalCache(async (trace) => {
        rateApi.setRateClientForTests(
          makeQueryClient(() => ({ data: null, error: null, status: 204 }))
        );
        await assert.rejects(
          () =>
            productPoints.getCachedMasterProductPoints(
              MASTER_ID,
              'wave124-phone',
              'smartphones'
            ),
          (err: unknown) => {
            assert.ok(err instanceof rateApi.RateDataUnavailableError);
            assert.match(err.message, /HTTP 204/);
            return true;
          }
        );
        assert.equal(
          trace.sets.length,
          0,
          '204 failure must not populate Data Cache'
        );
      });
    });
  });

  describe('item-compare.ts', () => {
    it('rejects status 204 with RateDataUnavailableError (HTTP 204) and surfaces degraded: true across all query paths', async () => {
      process.env.RATE_ITEM_MODEL = '1';

      const checkDegradedWithHttp204 = async (
        label: string,
        run: () => Promise<{
          readonly itemModelActive: boolean;
          readonly degraded: boolean;
        }>
      ) => {
        const capturedErrors: string[] = [];
        const origError = console.error;
        console.error = (...args: unknown[]) => {
          capturedErrors.push(args.map((a) => String(a)).join(' '));
        };
        try {
          const res = await run();
          assert.equal(
            res.itemModelActive,
            true,
            `${label} must keep itemModelActive=true`
          );
          assert.equal(res.degraded, true, `${label} must set degraded=true`);
          assert.ok(
            capturedErrors.some((line) => line.includes('HTTP 204')),
            `${label} must throw RateDataUnavailableError mentioning HTTP 204`
          );
        } finally {
          console.error = origError;
        }
      };

      for (const envelope of [
        { data: null, error: null, status: 204 },
        { data: null, error: null, status: '204' },
      ]) {
        // 1. items lookup by slug (readItemWithClient)
        const itemLookupClient = makeQueryClient((state) => {
          if (state.table === 'items' && state.isMaybeSingle) return envelope;
          return { data: null, error: null, status: 200 };
        }) as unknown as ItemCompareClient;

        await checkDegradedWithHttp204(
          `items lookup (${String(envelope.status)})`,
          () =>
            itemCompare.resolveWatchlistSlugResult('wave124-phone', {
              client: itemLookupClient,
            })
        );

        await checkDegradedWithHttp204(
          `compare targets items lookup (${String(envelope.status)})`,
          () =>
            itemCompare.resolveCompareTargetsResult(['wave124-phone'], {
              client: itemLookupClient,
            })
        );

        await checkDegradedWithHttp204(
          `versus plan items lookup (${String(envelope.status)})`,
          () =>
            itemCompare.resolveVersusPlanResult(
              'wave124-phone',
              'wave124-phone-2',
              { client: itemLookupClient }
            )
        );

        // 2. master_products variants range query (getItemVariantsWithClient)
        const variantsClient = makeQueryClient((state) => {
          if (state.table === 'items' && state.isMaybeSingle) {
            return { data: SAMPLE_ITEM_ROW, error: null, status: 200 };
          }
          if (state.table === 'master_products' && !state.isMaybeSingle) {
            return envelope;
          }
          return { data: null, error: null, status: 200 };
        }) as unknown as ItemCompareClient;

        await checkDegradedWithHttp204(
          `variants range lookup (${String(envelope.status)})`,
          () =>
            itemCompare.resolveWatchlistSlugResult('wave124-phone', {
              client: variantsClient,
            })
        );

        // 3. master_products single variant lookup (resolveCatalogSlugWithClient)
        const singleVariantClient = makeQueryClient((state) => {
          if (state.table === 'items' && state.isMaybeSingle) {
            return { data: null, error: null, status: 200 };
          }
          if (state.table === 'master_products' && state.isMaybeSingle) {
            return envelope;
          }
          return { data: [], error: null, status: 200 };
        }) as unknown as ItemCompareClient;

        await checkDegradedWithHttp204(
          `variant maybeSingle lookup (${String(envelope.status)})`,
          () =>
            itemCompare.resolveWatchlistSlugResult('wave124-phone-256gb', {
              client: singleVariantClient,
            })
        );

        // 4. items previous_slugs lookup (getItemByPreviousSlugWithClient)
        const prevSlugClient = makeQueryClient((state) => {
          if (state.table === 'items' && state.isLimit) {
            return envelope;
          }
          return { data: null, error: null, status: 200 };
        }) as unknown as ItemCompareClient;

        await checkDegradedWithHttp204(
          `previous_slug lookup (${String(envelope.status)})`,
          () =>
            itemCompare.resolveWatchlistSlugResult('old-wave124-phone', {
              client: prevSlugClient,
            })
        );
      }
    });

    it('rejects error-less 4xx, status 0, invalid statuses, and missing data while preserving clean 200', async () => {
      process.env.RATE_ITEM_MODEL = '1';

      const badEnvelopes: ReadonlyArray<{ label: string; envelope: unknown }> =
        [
          {
            label: 'error-less 401',
            envelope: { data: null, error: null, status: 401 },
          },
          {
            label: 'error-less 403',
            envelope: { data: null, error: null, status: 403 },
          },
          {
            label: 'error-less 429',
            envelope: { data: null, error: null, status: 429 },
          },
          {
            label: 'status 0',
            envelope: { data: null, error: null, status: 0 },
          },
          {
            label: 'status 99',
            envelope: { data: null, error: null, status: 99 },
          },
          {
            label: 'status 600',
            envelope: { data: null, error: null, status: 600 },
          },
          {
            label: 'invalid string status',
            envelope: { data: null, error: null, status: 'bad' },
          },
          {
            label: 'missing data field',
            envelope: { error: null, status: 200 },
          },
        ];

      await withQuietConsole(async () => {
        for (const tc of badEnvelopes) {
          const client = makeQueryClient(
            () => tc.envelope
          ) as unknown as ItemCompareClient;
          const res = await itemCompare.resolveWatchlistSlugResult(
            'wave124-phone',
            { client }
          );
          assert.equal(res.itemModelActive, true, tc.label);
          assert.equal(res.degraded, true, `${tc.label} must degrade`);
          assert.equal(res.target, null, tc.label);
        }
      });

      const healthyClient = makeQueryClient((state) => {
        if (state.table === 'items' && state.isMaybeSingle) {
          return { data: SAMPLE_ITEM_ROW, error: null, status: 200 };
        }
        if (state.table === 'master_products' && !state.isMaybeSingle) {
          return {
            data: state.rangeFrom === 0 ? [SAMPLE_VARIANT_ROW] : [],
            error: null,
            status: 200,
          };
        }
        return { data: null, error: null, status: 200 };
      }) as unknown as ItemCompareClient;

      const healthyRes = await itemCompare.resolveWatchlistSlugResult(
        'wave124-phone',
        { client: healthyClient }
      );
      assert.equal(healthyRes.itemModelActive, true);
      assert.equal(healthyRes.degraded, false);
      assert.equal(healthyRes.target?.variantSlug, 'wave124-phone-256gb');

      const cleanMissClient = makeQueryClient((state) => {
        if (state.table === 'items' && state.isLimit) {
          return { data: [], error: null, status: 200 };
        }
        return { data: null, error: null, status: 200 };
      }) as unknown as ItemCompareClient;

      const cleanMiss = await itemCompare.resolveWatchlistSlugResult(
        'unknown-wave124-slug',
        { client: cleanMissClient }
      );
      assert.equal(cleanMiss.itemModelActive, true);
      assert.equal(cleanMiss.degraded, false);
      assert.equal(cleanMiss.target, null);
    });
  });

  describe('combo-cart.ts', () => {
    const masterA = makeComboMaster(
      COMBO_MASTER_A_ID,
      'wave124-combo-phone',
      CATEGORY_A_ID
    );
    const masterB = makeComboMaster(
      COMBO_MASTER_B_ID,
      'wave124-combo-buds',
      CATEGORY_B_ID
    );
    const offerA = makeComboOffer(OFFER_A_ID, COMBO_MASTER_A_ID);
    const offerB = makeComboOffer(OFFER_B_ID, COMBO_MASTER_B_ID);

    function makeComboReaders() {
      return {
        resolveWatchlistSlugResult: async () => ({
          target: null,
          itemModelActive: false,
          degraded: false,
        }),
        getCachedMasterProductBySlug: async (slug: string) =>
          slug === masterA.slug
            ? masterA
            : slug === masterB.slug
              ? masterB
              : null,
        getMasterProductOffersBatch: async () =>
          new Map<string, MerchantOffer[]>([
            [COMBO_MASTER_A_ID, [offerA]],
            [COMBO_MASTER_B_ID, [offerB]],
          ]),
        getCachedMerchantProfileById: async () => null,
        getCachedCategorySlugById: async () => new Map<string, string>(),
      };
    }

    it('throws RateDataUnavailableError and sets degraded: true on status 204, missing data, error-less 4xx, and invalid statuses in uncached categories lookup', async () => {
      const failClosedEnvelopes: ReadonlyArray<{
        label: string;
        envelope: unknown;
      }> = [
        {
          label: 'status 204 null data',
          envelope: { data: null, error: null, status: 204 },
        },
        {
          label: 'status string 204 null data',
          envelope: { data: null, error: null, status: '204' },
        },
        {
          label: 'missing data field on 200',
          envelope: { error: null, status: 200 },
        },
        {
          label: 'error-less 401',
          envelope: { data: null, error: null, status: 401 },
        },
        {
          label: 'error-less 403',
          envelope: { data: null, error: null, status: 403 },
        },
        {
          label: 'error-less 429',
          envelope: { data: null, error: null, status: 429 },
        },
        {
          label: 'status 0',
          envelope: { data: null, error: null, status: 0 },
        },
        {
          label: 'status 99',
          envelope: { data: null, error: null, status: 99 },
        },
        {
          label: 'status 600',
          envelope: { data: null, error: null, status: 600 },
        },
        {
          label: 'float status 200.5',
          envelope: { data: null, error: null, status: 200.5 },
        },
        {
          label: 'string bad status',
          envelope: { data: null, error: null, status: 'bad' },
        },
      ];

      for (const tc of failClosedEnvelopes) {
        rateApi.setRateClientForTests(
          makeQueryClient((state) => {
            if (state.table === 'categories' && state.isMaybeSingle) {
              return tc.envelope;
            }
            return { data: [], error: null, status: 200 };
          })
        );

        const res = await comboCart.executeComboCartOptimization(
          { items: [masterA.slug, masterB.slug] },
          makeComboReaders()
        );
        assert.equal(res.ok, true, tc.label);
        if (res.ok) {
          assert.equal(
            res.degraded,
            true,
            `${tc.label} must mark combo-cart result as degraded`
          );
        }
      }

      // Healthy 200 null and healthy 200 slug stay non-degraded.
      for (const healthyEnvelope of [
        { data: null, error: null, status: 200 },
        { data: { slug: 'smartphones' }, error: null, status: 200 },
      ]) {
        rateApi.setRateClientForTests(
          makeQueryClient((state) => {
            if (state.table === 'categories' && state.isMaybeSingle) {
              return healthyEnvelope;
            }
            return { data: [], error: null, status: 200 };
          })
        );

        const res = await comboCart.executeComboCartOptimization(
          { items: [masterA.slug, masterB.slug] },
          makeComboReaders()
        );
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.degraded, false);
        }
      }
    });

    it('GET /api/v1/rate/combo-cart emits Cache-Control: no-store when categories fallback returns 204 or omits data', async () => {
      process.env.RATE_ITEM_MODEL = '0';

      const makeRouteClient = (fallbackEnvelope: unknown) =>
        makeQueryClient((state) => {
          if (state.table === 'master_products') {
            const slug = state.eqs.get('slug');
            const row =
              slug === masterA.slug
                ? masterA
                : slug === masterB.slug
                  ? masterB
                  : null;
            return {
              data: state.isMaybeSingle ? row : row ? [row] : [],
              error: null,
              status: 200,
            };
          }
          if (state.table === 'products') {
            return { data: [], error: null, status: 200 };
          }
          if (state.table === 'categories') {
            if (state.isMaybeSingle) return fallbackEnvelope;
            return { data: [], error: null, status: 200 };
          }
          return {
            data: state.isMaybeSingle ? null : [],
            error: null,
            status: 200,
          };
        });

      const routeCases: ReadonlyArray<{
        label: string;
        envelope: unknown;
        expectedCacheControl: string;
      }> = [
        {
          label: 'status 204 fallback',
          envelope: { data: null, error: null, status: 204 },
          expectedCacheControl: 'no-store',
        },
        {
          label: 'missing data field fallback',
          envelope: { error: null, status: 200 },
          expectedCacheControl: 'no-store',
        },
        {
          label: 'clean 200 null fallback',
          envelope: { data: null, error: null, status: 200 },
          expectedCacheControl:
            'public, s-maxage=60, stale-while-revalidate=300',
        },
      ];

      for (let i = 0; i < routeCases.length; i += 1) {
        const tc = routeCases[i]!;
        rateApi.setRateClientForTests(makeRouteClient(tc.envelope));
        const res = await comboCartRoute.GET(
          new NextRequestCtor(
            `https://rate.vn/api/v1/rate/combo-cart?items=${masterA.slug},${masterB.slug}`,
            { headers: { 'x-forwarded-for': `198.51.100.${100 + i}` } }
          )
        );
        assert.equal(res.status, 200, tc.label);
        assert.equal(
          res.headers.get('cache-control'),
          tc.expectedCacheControl,
          tc.label
        );
      }
    });
  });

  describe('GET /api/v1/rate/origin-evidence/[uid]', () => {
    it('returns HTTP 500 with Cache-Control: no-store on 204, error-less 4xx, status 0, invalid statuses, 5xx+PGRST205, and missing data', async () => {
      const failClosedCases: ReadonlyArray<{
        label: string;
        response: unknown;
        expectedStatus?: 500 | 503;
      }> = [
        {
          label: 'error-less numeric 204',
          response: { data: null, error: null, status: 204 },
        },
        {
          label: 'error-less string 204',
          response: { data: null, error: null, status: '204' },
        },
        {
          label: 'error-less 204 even with row payload',
          response: { data: VALID_ATTESTATION_ROW, error: null, status: 204 },
        },
        {
          label: 'error-less 400',
          response: { data: null, error: null, status: 400 },
        },
        {
          label: 'error-less 401',
          response: { data: null, error: null, status: 401 },
        },
        {
          label: 'error-less 403',
          response: { data: null, error: null, status: 403 },
        },
        {
          label: 'error-less 404',
          response: { data: null, error: null, status: 404 },
        },
        {
          label: 'error-less 429',
          response: { data: null, error: null, status: 429 },
        },
        {
          label: 'error-less string 429',
          response: { data: null, error: null, status: '429' },
        },
        {
          label: 'error-less status 0',
          response: { data: null, error: null, status: 0 },
        },
        {
          label:
            'status 0 with PGRST205 must not mask transport failure as 404',
          response: {
            data: null,
            error: {
              code: 'PGRST205',
              message: 'Could not find the table rate.product_attestations',
            },
            status: 0,
          },
        },
        {
          label: 'invalid status 99',
          response: { data: null, error: null, status: 99 },
        },
        {
          label: 'invalid status 600',
          response: { data: null, error: null, status: 600 },
        },
        {
          label: 'invalid float status 200.5',
          response: { data: null, error: null, status: 200.5 },
        },
        {
          label: 'invalid NaN status',
          response: { data: null, error: null, status: Number.NaN },
        },
        {
          label: 'invalid string bad status',
          response: { data: null, error: null, status: 'bad' },
        },
        {
          label: 'invalid string bad status with PGRST205',
          response: {
            data: null,
            error: {
              code: 'PGRST205',
              message: 'Could not find the table rate.product_attestations',
            },
            status: 'bad',
          },
        },
        {
          label: 'invalid null status',
          response: { data: null, error: null, status: null },
        },
        {
          label: 'status 503 with PGRST205 must not mask outage as 404',
          response: {
            data: null,
            error: {
              code: 'PGRST205',
              message: 'Could not find the table rate.product_attestations',
            },
            status: 503,
          },
          expectedStatus: 503 as const,
        },
        {
          label: 'status string 502 with 42P01 must not mask outage as 404',
          response: {
            data: null,
            error: {
              code: '42P01',
              message: 'relation "rate.product_attestations" does not exist',
            },
            status: '502',
          },
          expectedStatus: 503 as const,
        },
        {
          label: 'missing data field with null error on 200',
          response: { error: null, status: 200 },
        },
        {
          label: 'falsy empty string error on 200',
          response: { data: null, error: '', status: 200 },
        },
        {
          label: 'falsy boolean false error on 200',
          response: { data: null, error: false, status: 200 },
        },
        {
          label: 'non-plain Date envelope',
          response: new Date(),
        },
        {
          label: 'throwing getter on status',
          response: makeThrowingGetterEnvelope('status'),
        },
        {
          label: 'revoked Proxy envelope',
          response: makeRevokedProxy(),
        },
      ];

      await withQuietConsole(async () => {
        for (let i = 0; i < failClosedCases.length; i += 1) {
          const tc = failClosedCases[i]!;
          const expectedStatus = tc.expectedStatus ?? 500;
          rateApi.setRateClientForTests(makeQueryClient(() => tc.response));
          const req = new NextRequestCtor(
            `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
            { headers: { 'x-forwarded-for': `203.0.113.${120 + i}` } }
          );
          const res = await originEvidenceRoute.GET(req, {
            params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
          });
          assert.equal(
            res.status,
            expectedStatus,
            `${tc.label} must return HTTP ${expectedStatus}`
          );
          assert.equal(
            res.headers.get('cache-control'),
            'no-store',
            `${tc.label} must set Cache-Control: no-store`
          );
          assert.equal(
            res.headers.get('x-content-type-options'),
            'nosniff',
            `${tc.label} must set X-Content-Type-Options: nosniff`
          );
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            '*',
            `${tc.label} must include public CORS headers`
          );
          if (expectedStatus === 503) {
            const body = (await res.json()) as {
              ok?: unknown;
              code?: unknown;
            };
            assert.equal(body.ok, false);
            assert.equal(body.code, 'SERVICE_UNAVAILABLE');
          }
        }
      });
    });

    it('preserves 404 with s-maxage=60 on clean 200-null and genuine 404 PGRST205/42P01, and 200 immutable on valid row', async () => {
      const notFoundCases: ReadonlyArray<{ label: string; response: unknown }> =
        [
          {
            label: 'clean 200 null',
            response: { data: null, error: null, status: 200 },
          },
          {
            label: 'clean omitted-status null',
            response: { data: null, error: null },
          },
          {
            label: 'genuine 404 PGRST205',
            response: {
              data: null,
              error: {
                code: 'PGRST205',
                message:
                  'Could not find the table rate.product_attestations in the schema cache',
              },
              status: 404,
            },
          },
          {
            label: 'genuine string 404 PGRST205',
            response: {
              data: null,
              error: {
                code: 'PGRST205',
                message:
                  'Could not find the table rate.product_attestations in the schema cache',
              },
              status: '404',
            },
          },
          {
            label: 'genuine 404 42P01',
            response: {
              data: null,
              error: {
                code: '42P01',
                message: 'relation "rate.product_attestations" does not exist',
              },
              status: 404,
            },
          },
        ];

      for (let i = 0; i < notFoundCases.length; i += 1) {
        const tc = notFoundCases[i]!;
        rateApi.setRateClientForTests(makeQueryClient(() => tc.response));
        const req = new NextRequestCtor(
          `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          { headers: { 'x-forwarded-for': `203.0.113.${200 + i}` } }
        );
        const res = await originEvidenceRoute.GET(req, {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assert.equal(res.status, 404, `${tc.label} must return HTTP 404`);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=120',
          `${tc.label} must preserve 60s CDN cache`
        );
      }

      // Valid row on 200 and '200' -> 200 immutable
      for (const [idx, status] of ([200, '200'] as const).entries()) {
        rateApi.setRateClientForTests(
          makeQueryClient(() => ({
            data: VALID_ATTESTATION_ROW,
            error: null,
            status,
          }))
        );
        const req = new NextRequestCtor(
          `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
          { headers: { 'x-forwarded-for': `203.0.113.${220 + idx}` } }
        );
        const res = await originEvidenceRoute.GET(req, {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, max-age=31536000, immutable'
        );
        assert.equal(
          res.headers.get('x-content-sha256'),
          SAMPLE_ATTESTATION.payload.certBundleHash
        );
      }
    });
  });
});
