import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, before, describe, it } from 'node:test';
import type {
  MasterProduct,
  MerchantOffer,
  RateSchemaClient,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

Object.assign(globalThis, { AsyncLocalStorage });

type NextServerModule = typeof import('next/server');
type RateApiModule = typeof import('@/lib/rate-api');
type ComboCartModule = typeof import('../combo-cart');
type ComboCartRouteModule = typeof import('@/app/api/v1/rate/combo-cart/route');

let NextRequestCtor!: NextServerModule['NextRequest'];
let rateApi!: RateApiModule;
let comboCart!: ComboCartModule;
let comboCartRoute!: ComboCartRouteModule;

const prevItemModelEnv = process.env.RATE_ITEM_MODEL;

before(async () => {
  ({ NextRequest: NextRequestCtor } = await import('next/server'));
  rateApi = await import('@/lib/rate-api');
  comboCart = await import('../combo-cart');
  comboCartRoute = await import('@/app/api/v1/rate/combo-cart/route');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
  if (prevItemModelEnv === undefined) {
    delete process.env.RATE_ITEM_MODEL;
  } else {
    process.env.RATE_ITEM_MODEL = prevItemModelEnv;
  }
});

const MASTER_A_ID = '11111111-1111-4111-8111-111111115373';
const MASTER_B_ID = '22222222-2222-4222-8222-222222225373';
const CATEGORY_A_ID = '33333333-3333-4333-8333-333333335373';
const CATEGORY_B_ID = '44444444-4444-4444-8444-444444445373';
const OFFER_A_ID = '55555555-5555-4555-8555-555555555373';
const OFFER_B_ID = '66666666-6666-4666-8666-666666665373';
const MERCHANT_A_ID = '77777777-7777-4777-8777-777777775373';
const MERCHANT_B_ID = '88888888-8888-4888-8888-888888885373';

interface RecordedQueryState {
  table: string;
  selectCols: string;
  eqs: Map<string, unknown>;
  ins: Map<string, readonly unknown[]>;
  rangeFrom: number;
  isMaybeSingle: boolean;
  isSingle: boolean;
}

function makeQueryClient(
  exec: (state: RecordedQueryState) => Promise<unknown> | unknown
): RateSchemaClient {
  return {
    rpc() {
      return Promise.resolve({ data: [], error: null, status: 200 });
    },
    from(table: string) {
      const state: RecordedQueryState = {
        table,
        selectCols: '',
        eqs: new Map(),
        ins: new Map(),
        rangeFrom: 0,
        isMaybeSingle: false,
        isSingle: false,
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
        ilike() {
          return builder;
        },
        contains() {
          return builder;
        },
        or() {
          return builder;
        },
        is() {
          return builder;
        },
        neq() {
          return builder;
        },
        gt() {
          return builder;
        },
        gte() {
          return builder;
        },
        lt() {
          return builder;
        },
        lte() {
          return builder;
        },
        not() {
          return builder;
        },
        filter() {
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          return builder;
        },
        range(fromIdx: number) {
          state.rangeFrom = fromIdx;
          return builder;
        },
        maybeSingle() {
          state.isMaybeSingle = true;
          return Promise.resolve().then(() => exec(state));
        },
        single() {
          state.isSingle = true;
          return Promise.resolve().then(() => exec(state));
        },
        then(
          onFulfilled?: (val: unknown) => unknown,
          onRejected?: (err: unknown) => unknown
        ) {
          return Promise.resolve()
            .then(() => exec(state))
            .then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

function makeMaster(
  id: string,
  slug: string,
  categoryId: string
): MasterProduct {
  return {
    id,
    slug,
    name: `Wave 148 ${slug}`,
    brand: 'Acme',
    model: slug,
    category_id: categoryId,
    entity_type: 'product',
    status: 'published',
    min_price: 5_000_000,
    max_price: 20_000_000,
    merchant_count: 2,
    metadata: {},
    specifications: {},
    updated_at: '2026-12-26T00:00:00Z',
  } as unknown as MasterProduct;
}

function makeOffer(
  id: string,
  merchantId: string | null,
  merchantName: string,
  platform: string,
  priceCurrent: number
): MerchantOffer {
  return {
    id,
    platform,
    title: `${merchantName} offer ${id}`,
    price_current: priceCurrent,
    price_original: null,
    availability: 'in_stock',
    observed_at: new Date(Date.now() - 86_400_000).toISOString(),
    url: `https://${platform}.vn/item/${id}`,
    merchant: merchantId
      ? {
          id: merchantId,
          name: merchantName,
          platform,
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 30 },
        }
      : null,
  } as unknown as MerchantOffer;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeOwnProtoObject(
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
  });
  return obj;
}

const masterA = makeMaster(MASTER_A_ID, 'wave148-combo-phone', CATEGORY_A_ID);
const masterB = makeMaster(MASTER_B_ID, 'wave148-combo-buds', CATEGORY_B_ID);
const offerA = makeOffer(
  OFFER_A_ID,
  MERCHANT_A_ID,
  'Wave 148 Official Store',
  'shopee',
  15_000_000
);
const offerB = makeOffer(
  OFFER_B_ID,
  MERCHANT_A_ID,
  'Wave 148 Official Store',
  'shopee',
  4_500_000
);

function makeBaseReaders(
  overrides: Partial<import('../combo-cart').ComboCartDataReaders> = {}
) {
  return {
    resolveWatchlistSlugResult: async () => ({
      target: null,
      itemModelActive: false,
      degraded: false,
    }),
    getCachedMasterProductBySlug: async (slug: string) =>
      slug === masterA.slug ? masterA : slug === masterB.slug ? masterB : null,
    getMasterProductOffersBatch: async () =>
      new Map<string, MerchantOffer[]>([
        [MASTER_A_ID, [offerA]],
        [MASTER_B_ID, [offerB]],
      ]),
    getCachedMerchantProfileById: async () => null,
    getCachedCategorySlugById: async () => new Map<string, string>(),
    ...overrides,
  };
}

describe('Wave 148: combo-cart envelope hardening & merchant profile outage tracking (#5373)', () => {
  it('preserves server-only boundary and source hygiene invariants in combo-cart.ts', () => {
    const src = readFileSync(
      new URL('../combo-cart.ts', import.meta.url),
      'utf8'
    );
    assert.equal(src.startsWith("import 'server-only';"), true);
    assert.equal(src.includes('\u2014') || src.includes('\u2013'), false);
    assert.equal(src.includes('@repo/shared-data/server'), false);
    assert.equal(src.includes('SUPABASE_SECRET_KEY'), false);
    assert.equal(/Math\.min\(\s*\.\.\./.test(src), false);
    assert.equal(/Math\.max\(\s*\.\.\./.test(src), false);
  });

  it('fails closed (degraded: true) on 1xx, 204, 205, 3xx, -0, and invalid/control-char status strings in uncached categories lookup', async () => {
    const badStatusCases: ReadonlyArray<{ label: string; envelope: unknown }> =
      [
        // 1xx numeric and stringified
        {
          label: 'numeric 100 with null data',
          envelope: { data: null, error: null, status: 100 },
        },
        {
          label: 'numeric 101 with valid row',
          envelope: { data: { slug: 'smartphones' }, error: null, status: 101 },
        },
        {
          label: 'numeric 103 Early Hints',
          envelope: { data: null, error: null, status: 103 },
        },
        {
          label: 'numeric 199',
          envelope: { data: null, error: null, status: 199 },
        },
        {
          label: 'string 100',
          envelope: { data: null, error: null, status: '100' },
        },
        {
          label: 'string 103 padded',
          envelope: {
            data: { slug: 'smartphones' },
            error: null,
            status: ' 103 ',
          },
        },
        // 204 and 205 Reset Content
        {
          label: 'numeric 204',
          envelope: { data: null, error: null, status: 204 },
        },
        {
          label: 'numeric 205 with null data',
          envelope: { data: null, error: null, status: 205 },
        },
        {
          label: 'numeric 205 with valid row',
          envelope: { data: { slug: 'smartphones' }, error: null, status: 205 },
        },
        {
          label: 'string 205',
          envelope: { data: null, error: null, status: '205' },
        },
        {
          label: 'string 205 padded',
          envelope: {
            data: { slug: 'smartphones' },
            error: null,
            status: ' 205 ',
          },
        },
        // 3xx numeric and stringified
        {
          label: 'numeric 300',
          envelope: { data: null, error: null, status: 300 },
        },
        {
          label: 'numeric 301',
          envelope: { data: null, error: null, status: 301 },
        },
        {
          label: 'numeric 302 with valid row',
          envelope: { data: { slug: 'smartphones' }, error: null, status: 302 },
        },
        {
          label: 'numeric 304 Not Modified',
          envelope: { data: null, error: null, status: 304 },
        },
        {
          label: 'numeric 307 Temporary Redirect',
          envelope: { data: null, error: null, status: 307 },
        },
        {
          label: 'numeric 308 Permanent Redirect',
          envelope: { data: null, error: null, status: 308 },
        },
        {
          label: 'numeric 399',
          envelope: { data: null, error: null, status: 399 },
        },
        {
          label: 'string 302',
          envelope: { data: null, error: null, status: '302' },
        },
        {
          label: 'string 304',
          envelope: {
            data: { slug: 'smartphones' },
            error: null,
            status: '304',
          },
        },
        // -0 and out-of-range numeric statuses
        {
          label: 'negative zero -0',
          envelope: { data: null, error: null, status: -0 },
        },
        {
          label: 'zero 0',
          envelope: { data: null, error: null, status: 0 },
        },
        {
          label: 'NaN',
          envelope: { data: null, error: null, status: Number.NaN },
        },
        {
          label: 'Infinity',
          envelope: {
            data: null,
            error: null,
            status: Number.POSITIVE_INFINITY,
          },
        },
        // Control chars, lone surrogates, non-ASCII whitespace, and invalid strings
        {
          label: 'leading newline string 200',
          envelope: { data: null, error: null, status: '\n200' },
        },
        {
          label: 'trailing CR string 200',
          envelope: { data: null, error: null, status: '200\r' },
        },
        {
          label: 'tab-prefixed string 200',
          envelope: { data: null, error: null, status: '\t200' },
        },
        {
          label: 'NUL-suffixed string 200',
          envelope: { data: null, error: null, status: '200\u0000' },
        },
        {
          label: 'DEL-suffixed string 200',
          envelope: { data: null, error: null, status: '200\u007F' },
        },
        {
          label: 'NBSP-prefixed string 200',
          envelope: { data: null, error: null, status: '\u00A0200' },
        },
        {
          label: 'BOM-prefixed string 200',
          envelope: { data: null, error: null, status: '\uFEFF200' },
        },
        {
          label: 'lone surrogate string 200',
          envelope: { data: null, error: null, status: '200\uD800' },
        },
        {
          label: 'oversized padded string 200',
          envelope: { data: null, error: null, status: `${' '.repeat(32)}200` },
        },
        {
          label: 'string -0',
          envelope: { data: null, error: null, status: '-0' },
        },
        {
          label: 'string +200',
          envelope: { data: null, error: null, status: '+200' },
        },
        {
          label: 'string 0200',
          envelope: { data: null, error: null, status: '0200' },
        },
        {
          label: 'null status',
          envelope: { data: null, error: null, status: null },
        },
        {
          label: 'object status',
          envelope: { data: null, error: null, status: { code: 200 } },
        },
      ];

    for (const tc of badStatusCases) {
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
        makeBaseReaders()
      );
      assert.equal(res.ok, true, tc.label);
      if (res.ok) {
        assert.equal(
          res.degraded,
          true,
          `${tc.label} must fail closed with degraded: true`
        );
      }
    }
  });

  it('fails closed (degraded: true) on data: undefined and non-null categories rows with missing/non-string/empty/unsafe/lone-surrogate/control-char slug', async () => {
    const throwingSlugRow: Record<string, unknown> = {};
    Object.defineProperty(throwingSlugRow, 'slug', {
      enumerable: true,
      get() {
        throw new Error('throwing slug getter');
      },
    });

    const badPayloadCases: ReadonlyArray<{ label: string; envelope: unknown }> =
      [
        {
          label: 'explicit data: undefined on 200',
          envelope: { data: undefined, error: null, status: 200 },
        },
        {
          label: 'missing data field on 200',
          envelope: { error: null, status: 200 },
        },
        {
          label: 'array data payload',
          envelope: {
            data: [{ slug: 'smartphones' }],
            error: null,
            status: 200,
          },
        },
        {
          label: 'primitive string data payload',
          envelope: { data: 'smartphones', error: null, status: 200 },
        },
        {
          label: 'revoked Proxy data payload',
          envelope: { data: makeRevokedProxy(), error: null, status: 200 },
        },
        {
          label: 'envelope with own __proto__',
          envelope: makeOwnProtoObject({
            data: { slug: 'smartphones' },
            error: null,
            status: 200,
          }),
        },
        {
          label: 'row with own __proto__',
          envelope: {
            data: makeOwnProtoObject({ slug: 'smartphones' }),
            error: null,
            status: 200,
          },
        },
        {
          label: 'matched row missing slug',
          envelope: { data: {}, error: null, status: 200 },
        },
        {
          label: 'matched row with slug: undefined',
          envelope: { data: { slug: undefined }, error: null, status: 200 },
        },
        {
          label: 'matched row with slug: null',
          envelope: { data: { slug: null }, error: null, status: 200 },
        },
        {
          label: 'matched row with numeric slug',
          envelope: { data: { slug: 123 }, error: null, status: 200 },
        },
        {
          label: 'matched row with array slug',
          envelope: {
            data: { slug: ['smartphones'] },
            error: null,
            status: 200,
          },
        },
        {
          label: 'matched row with empty slug',
          envelope: { data: { slug: '' }, error: null, status: 200 },
        },
        {
          label: 'matched row with whitespace-only slug',
          envelope: { data: { slug: '   ' }, error: null, status: 200 },
        },
        {
          label: 'matched row with __proto__ slug',
          envelope: { data: { slug: '__proto__' }, error: null, status: 200 },
        },
        {
          label: 'matched row with constructor slug',
          envelope: { data: { slug: 'constructor' }, error: null, status: 200 },
        },
        {
          label: 'matched row with prototype slug',
          envelope: { data: { slug: 'prototype' }, error: null, status: 200 },
        },
        {
          label: 'matched row with toString slug',
          envelope: { data: { slug: 'toString' }, error: null, status: 200 },
        },
        {
          label: 'matched row with null token slug',
          envelope: { data: { slug: 'null' }, error: null, status: 200 },
        },
        {
          label: 'matched row with path traversal slug',
          envelope: {
            data: { slug: '../smartphones' },
            error: null,
            status: 200,
          },
        },
        {
          label: 'matched row with slash slug',
          envelope: {
            data: { slug: 'smart/phones' },
            error: null,
            status: 200,
          },
        },
        {
          label: 'matched row with high lone surrogate slug',
          envelope: {
            data: { slug: 'smartphones\uD800' },
            error: null,
            status: 200,
          },
        },
        {
          label: 'matched row with low lone surrogate slug',
          envelope: {
            data: { slug: '\uDC00smartphones' },
            error: null,
            status: 200,
          },
        },
        {
          label: 'matched row with control char slug',
          envelope: {
            data: { slug: 'smartphones\u0000' },
            error: null,
            status: 200,
          },
        },
        {
          label: 'matched row with oversized slug',
          envelope: {
            data: { slug: 'a'.repeat(300) },
            error: null,
            status: 200,
          },
        },
        {
          label: 'matched row with throwing slug getter',
          envelope: { data: throwingSlugRow, error: null, status: 200 },
        },
      ];

    const proto = Object.prototype as Record<string, unknown>;
    const prevSlugDesc = Object.getOwnPropertyDescriptor(proto, 'slug');
    Object.defineProperty(proto, 'slug', {
      value: 'smartphones',
      writable: true,
      configurable: true,
    });

    try {
      for (const tc of badPayloadCases) {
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
          makeBaseReaders()
        );
        assert.equal(res.ok, true, tc.label);
        if (res.ok) {
          assert.equal(
            res.degraded,
            true,
            `${tc.label} must fail closed with degraded: true`
          );
        }
      }
    } finally {
      if (prevSlugDesc) {
        Object.defineProperty(proto, 'slug', prevSlugDesc);
      } else {
        delete proto.slug;
      }
    }
  });

  it('keeps genuine 200 null miss and valid 200/206 slug rows non-degraded (degraded: false)', async () => {
    const healthyEnvelopes: ReadonlyArray<{
      label: string;
      envelope: unknown;
    }> = [
      {
        label: 'explicit 200 null miss',
        envelope: { data: null, error: null, status: 200 },
      },
      {
        label: 'valid 200 slug row',
        envelope: { data: { slug: 'smartphones' }, error: null, status: 200 },
      },
      {
        label: 'valid string 200 slug row',
        envelope: {
          data: { slug: 'smartphones' },
          error: null,
          status: '200',
        },
      },
      {
        label: 'valid 206 partial content slug row',
        envelope: { data: { slug: 'smartphones' }, error: null, status: 206 },
      },
      {
        label: 'valid row with omitted status',
        envelope: { data: { slug: 'smartphones' }, error: null },
      },
    ];

    for (const tc of healthyEnvelopes) {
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
        makeBaseReaders()
      );
      assert.equal(res.ok, true, tc.label);
      if (res.ok) {
        assert.equal(
          res.degraded,
          false,
          `${tc.label} must stay degraded: false`
        );
      }
    }
  });

  it('tracks merchantProfileDegraded when getCachedMerchantProfileById rejects or throws, distinct from legitimate null return', async () => {
    const baseCategoryMap = new Map<string, string>([
      [CATEGORY_A_ID, 'smartphones'],
      [CATEGORY_B_ID, 'earbuds'],
    ]);

    // 1. Async rejection (e.g. RateDataUnavailableError outage) -> degraded: true, cart_only_unverified
    const asyncRejectRes = await comboCart.executeComboCartOptimization(
      { items: [masterA.slug, masterB.slug] },
      makeBaseReaders({
        getCachedCategorySlugById: async () => baseCategoryMap,
        getCachedMerchantProfileById: async () => {
          throw new rateApi.RateDataUnavailableError('merchant profile', {
            message: 'HTTP 503',
          });
        },
      })
    );
    assert.equal(asyncRejectRes.ok, true);
    if (asyncRejectRes.ok) {
      assert.equal(asyncRejectRes.degraded, true);
      const badge = asyncRejectRes.data.merchantBadges[0];
      assert.ok(badge);
      assert.equal(badge.auditScope, 'cart_only_unverified');
      assert.equal(badge.verifiedSafe, false);
      assert.ok(badge.failedReasons.includes('missing_fake_discount_audit'));
    }

    // 2. Synchronous throw -> degraded: true, cart_only_unverified
    const syncThrowRes = await comboCart.executeComboCartOptimization(
      { items: [masterA.slug, masterB.slug] },
      makeBaseReaders({
        getCachedCategorySlugById: async () => baseCategoryMap,
        getCachedMerchantProfileById: () => {
          throw new Error('sync merchant profile failure');
        },
      })
    );
    assert.equal(syncThrowRes.ok, true);
    if (syncThrowRes.ok) {
      assert.equal(syncThrowRes.degraded, true);
      assert.equal(
        syncThrowRes.data.merchantBadges[0]?.auditScope,
        'cart_only_unverified'
      );
    }

    // 3. Multi-merchant plan: one resolves cleanly, second rejects -> degraded: true
    const offerBMerchantB = makeOffer(
      OFFER_B_ID,
      MERCHANT_B_ID,
      'Wave 148 Second Mall',
      'lazada',
      3_900_000
    );
    const partialOutageRes = await comboCart.executeComboCartOptimization(
      { items: [masterA.slug, masterB.slug], shippingVnd: 0 },
      makeBaseReaders({
        getCachedCategorySlugById: async () => baseCategoryMap,
        getMasterProductOffersBatch: async () =>
          new Map<string, MerchantOffer[]>([
            [MASTER_A_ID, [offerA]],
            [MASTER_B_ID, [offerBMerchantB]],
          ]),
        getCachedMerchantProfileById: async (merchantId) => {
          if (merchantId === MERCHANT_A_ID) {
            return {
              listings: [
                {
                  id: OFFER_A_ID,
                  platform: 'shopee',
                  price_current: 15_000_000,
                  price_original: null,
                  availability: 'in_stock',
                  observed_at: new Date(Date.now() - 86_400_000).toISOString(),
                  discount_analysis: null,
                },
              ],
            } as unknown as Awaited<
              ReturnType<
                NonNullable<
                  import('../combo-cart').ComboCartDataReaders['getCachedMerchantProfileById']
                >
              >
            >;
          }
          throw new Error('ECONNRESET merchant B');
        },
      })
    );
    assert.equal(partialOutageRes.ok, true);
    if (partialOutageRes.ok) {
      assert.equal(partialOutageRes.degraded, true);
      const badgeA = partialOutageRes.data.merchantBadges.find(
        (b) => b.merchantId === MERCHANT_A_ID
      );
      const badgeB = partialOutageRes.data.merchantBadges.find(
        (b) => b.merchantId === MERCHANT_B_ID
      );
      assert.equal(badgeA?.auditScope, 'merchant_wide');
      assert.equal(badgeB?.auditScope, 'cart_only_unverified');
    }

    // 4. Legitimate null return (merchant has no profile) -> degraded: false
    const cleanNullRes = await comboCart.executeComboCartOptimization(
      { items: [masterA.slug, masterB.slug] },
      makeBaseReaders({
        getCachedCategorySlugById: async () => baseCategoryMap,
        getCachedMerchantProfileById: async () => null,
      })
    );
    assert.equal(cleanNullRes.ok, true);
    if (cleanNullRes.ok) {
      assert.equal(cleanNullRes.degraded, false);
      assert.equal(
        cleanNullRes.data.merchantBadges[0]?.auditScope,
        'cart_only_unverified'
      );
    }

    // 5. Legitimate profile return -> degraded: false, merchant_wide
    const healthyProfileRes = await comboCart.executeComboCartOptimization(
      { items: [masterA.slug, masterB.slug] },
      makeBaseReaders({
        getCachedCategorySlugById: async () => baseCategoryMap,
        getCachedMerchantProfileById: async () =>
          ({
            listings: [
              {
                id: OFFER_A_ID,
                platform: 'shopee',
                price_current: 15_000_000,
                price_original: null,
                availability: 'in_stock',
                observed_at: new Date(Date.now() - 86_400_000).toISOString(),
                discount_analysis: null,
              },
            ],
          }) as unknown as Awaited<
            ReturnType<
              NonNullable<
                import('../combo-cart').ComboCartDataReaders['getCachedMerchantProfileById']
              >
            >
          >,
      })
    );
    assert.equal(healthyProfileRes.ok, true);
    if (healthyProfileRes.ok) {
      assert.equal(healthyProfileRes.degraded, false);
      assert.equal(
        healthyProfileRes.data.merchantBadges[0]?.auditScope,
        'merchant_wide'
      );
    }
  });

  it('GET /api/v1/rate/combo-cart emits Cache-Control: no-store on 1xx/205/3xx/malformed category envelopes and merchant profile outages', async () => {
    process.env.RATE_ITEM_MODEL = '0';
    const observedAt = new Date(Date.now() - 86_400_000).toISOString();

    const trustOfferRows = [
      {
        id: OFFER_A_ID,
        cluster_id: MASTER_A_ID,
        merchant_id: MERCHANT_A_ID,
        platform: 'shopee',
        platform_item_id: 'item-w148-a',
        title: 'Wave 148 Phone Official',
        price_current: 15_000_000,
        price_original: null,
        stock: 10,
        historical_sold: 50,
        rating_star: 4.9,
        rating_count: 100,
        url: 'https://shopee.vn/item/w148-a',
        availability: 'in_stock',
        observed_at: observedAt,
        merchant_name: 'Wave 148 Official Store',
        merchant_is_official: true,
        merchant_location: 'TP.HCM',
        threat_risk_score: 5,
        threat_source: 'dosafe',
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 30 },
      },
      {
        id: OFFER_B_ID,
        cluster_id: MASTER_B_ID,
        merchant_id: MERCHANT_A_ID,
        platform: 'shopee',
        platform_item_id: 'item-w148-b',
        title: 'Wave 148 Buds Official',
        price_current: 4_500_000,
        price_original: null,
        stock: 10,
        historical_sold: 50,
        rating_star: 4.9,
        rating_count: 100,
        url: 'https://shopee.vn/item/w148-b',
        availability: 'in_stock',
        observed_at: observedAt,
        merchant_name: 'Wave 148 Official Store',
        merchant_is_official: true,
        merchant_location: 'TP.HCM',
        threat_risk_score: 5,
        threat_source: 'dosafe',
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 30 },
      },
    ];

    const makeRouteClient = (options: {
      categoryFallbackEnvelope: unknown;
      merchantEnvelope: unknown;
    }) =>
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
        if (state.table === 'v_products_with_merchant_trust') {
          if (state.rangeFrom > 0) {
            return { data: [], error: null, status: 200 };
          }
          const clusterIds = state.ins.get('cluster_id') ?? [];
          return {
            data: trustOfferRows.filter((r) =>
              clusterIds.includes(r.cluster_id)
            ),
            error: null,
            status: 200,
          };
        }
        if (state.table === 'products') {
          return { data: [], error: null, status: 200, count: 0 };
        }
        if (state.table === 'merchants') {
          if (state.isMaybeSingle) return options.merchantEnvelope;
          return { data: [], error: null, status: 200 };
        }
        if (state.table === 'categories') {
          if (state.isMaybeSingle) return options.categoryFallbackEnvelope;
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
      categoryFallbackEnvelope: unknown;
      merchantEnvelope: unknown;
      expectedCacheControl: string;
    }> = [
      {
        label: 'category fallback HTTP 100',
        categoryFallbackEnvelope: { data: null, error: null, status: 100 },
        merchantEnvelope: { data: null, error: null, status: 200 },
        expectedCacheControl: 'no-store',
      },
      {
        label: 'category fallback HTTP 205',
        categoryFallbackEnvelope: { data: null, error: null, status: 205 },
        merchantEnvelope: { data: null, error: null, status: 200 },
        expectedCacheControl: 'no-store',
      },
      {
        label: 'category fallback HTTP 302',
        categoryFallbackEnvelope: {
          data: { slug: 'smartphones' },
          error: null,
          status: 302,
        },
        merchantEnvelope: { data: null, error: null, status: 200 },
        expectedCacheControl: 'no-store',
      },
      {
        label: 'category fallback data: undefined',
        categoryFallbackEnvelope: { data: undefined, error: null, status: 200 },
        merchantEnvelope: { data: null, error: null, status: 200 },
        expectedCacheControl: 'no-store',
      },
      {
        label: 'category fallback lone-surrogate slug',
        categoryFallbackEnvelope: {
          data: { slug: 'smartphones\uD800' },
          error: null,
          status: 200,
        },
        merchantEnvelope: { data: null, error: null, status: 200 },
        expectedCacheControl: 'no-store',
      },
      {
        label: 'merchant profile DB outage HTTP 503',
        categoryFallbackEnvelope: {
          data: { slug: 'smartphones' },
          error: null,
          status: 200,
        },
        merchantEnvelope: {
          data: null,
          error: { message: 'upstream unavailable' },
          status: 503,
        },
        expectedCacheControl: 'no-store',
      },
      {
        label: 'clean category 200 null + clean merchant profile 200 null',
        categoryFallbackEnvelope: { data: null, error: null, status: 200 },
        merchantEnvelope: { data: null, error: null, status: 200 },
        expectedCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
      },
    ];

    await withQuietConsole(async () => {
      for (let i = 0; i < routeCases.length; i += 1) {
        const tc = routeCases[i]!;
        rateApi.setRateClientForTests(
          makeRouteClient({
            categoryFallbackEnvelope: tc.categoryFallbackEnvelope,
            merchantEnvelope: tc.merchantEnvelope,
          })
        );
        const res = await comboCartRoute.GET(
          new NextRequestCtor(
            `https://rate.vn/api/v1/rate/combo-cart?items=${masterA.slug},${masterB.slug}`,
            { headers: { 'x-forwarded-for': `198.51.100.${150 + i}` } }
          )
        );
        if (res.status !== 200) {
          assert.fail(`${tc.label}: HTTP ${res.status} ${await res.text()}`);
        }
        assert.equal(res.status, 200, tc.label);
        assert.equal(
          res.headers.get('cache-control'),
          tc.expectedCacheControl,
          tc.label
        );
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            singleStoreBest: unknown;
            merchantBadges: Array<{ auditScope: string }>;
          };
        };
        assert.equal(body.ok, true, tc.label);
        assert.notEqual(body.data.singleStoreBest, null, tc.label);
        assert.equal(
          body.data.merchantBadges[0]?.auditScope,
          'cart_only_unverified',
          tc.label
        );
      }
    });
  });
});
