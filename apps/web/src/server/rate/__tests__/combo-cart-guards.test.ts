import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MasterProduct, MerchantOffer } from '@/lib/rate-api';
import {
  deduplicateComboSlugs,
  executeComboCartOptimization,
  isSafeComboSlugToken,
  parseComboCartQuery,
  type ComboCartDataReaders,
} from '../combo-cart';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const MASTER_A_ID = '11111111-1111-4111-8111-111111110001';
const MASTER_B_ID = '11111111-1111-4111-8111-111111110002';
const MERCHANT_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0001';
const MERCHANT_B_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0002';

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const objectProto = Object.prototype as Record<string, unknown>;
  const arrayProto = Array.prototype as unknown as Record<number, unknown>;
  const savedObj = new Map<string, PropertyDescriptor | undefined>();
  const savedArr = new Map<number, PropertyDescriptor | undefined>();

  for (const [key, value] of Object.entries(objectProps)) {
    savedObj.set(key, Object.getOwnPropertyDescriptor(objectProto, key));
    Object.defineProperty(
      objectProto,
      key,
      Object.assign(Object.create(null), {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    );
  }
  for (const [indexKey, value] of Object.entries(arrayProps)) {
    const idx = Number(indexKey);
    savedArr.set(idx, Object.getOwnPropertyDescriptor(arrayProto, idx));
    Object.defineProperty(
      arrayProto,
      idx,
      Object.assign(Object.create(null), {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    );
  }

  try {
    await fn();
  } finally {
    for (const [key, desc] of savedObj.entries()) {
      if (desc) {
        Object.defineProperty(
          objectProto,
          key,
          Object.assign(Object.create(null), desc)
        );
      } else {
        delete objectProto[key];
      }
    }
    for (const [idx, desc] of savedArr.entries()) {
      if (desc) {
        Object.defineProperty(
          arrayProto,
          idx,
          Object.assign(Object.create(null), desc)
        );
      } else {
        delete arrayProto[idx];
      }
    }
  }
}

function makeMaster(
  id: string,
  slug: string,
  name: string,
  overrides: Record<string, unknown> = {}
): MasterProduct {
  return {
    id,
    slug,
    name,
    brand: 'TestBrand',
    model: name,
    category_id: 'cat-phones',
    status: 'published',
    min_price: 10_000_000,
    max_price: 15_000_000,
    merchant_count: 1,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeOffer(
  id: string,
  merchantId: string,
  merchantName: string,
  platform: string,
  priceCurrent: number,
  merchantOverrides: Record<string, unknown> = {},
  offerOverrides: Record<string, unknown> = {}
): MerchantOffer {
  return {
    id,
    platform,
    title: `${merchantName} ${id}`,
    price_current: priceCurrent,
    price_original: null,
    stock: 10,
    rating_star: 4.8,
    rating_count: 50,
    url: `https://shopee.vn/product/1/${id}`,
    availability: 'in_stock',
    merchant: {
      id: merchantId,
      name: merchantName,
      platform,
      is_official: true,
      risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 25 },
      ...merchantOverrides,
    },
    ...offerOverrides,
  } as unknown as MerchantOffer;
}

class BaseComboReaders implements ComboCartDataReaders {
  protected readonly mastersBySlug: Map<string, MasterProduct>;

  constructor(masters: MasterProduct[]) {
    this.mastersBySlug = new Map(masters.map((m) => [m.slug, m]));
  }

  async resolveWatchlistSlug() {
    return null;
  }

  async getCachedMasterProductBySlug(slug: string) {
    return this.mastersBySlug.get(slug) ?? null;
  }
}

class ClassComboReaders extends BaseComboReaders {
  private readonly offersByMaster: Map<string, MerchantOffer[]>;
  private readonly profilesByMerchant: Map<string, { listings: unknown[] }>;
  private readonly categoriesById: Map<string, string>;

  constructor(params: {
    masters: MasterProduct[];
    offersByMaster: Map<string, MerchantOffer[]>;
    profilesByMerchant: Map<string, { listings: unknown[] }>;
    categoriesById: Map<string, string>;
  }) {
    super(params.masters);
    this.offersByMaster = params.offersByMaster;
    this.profilesByMerchant = params.profilesByMerchant;
    this.categoriesById = params.categoriesById;
  }

  async getMasterProductOffersBatch() {
    return this.offersByMaster;
  }

  async getCachedMerchantProfileById(merchantId: string) {
    return (this.profilesByMerchant.get(merchantId) as never) ?? null;
  }

  async getCachedCategorySlugById() {
    return this.categoriesById;
  }
}

test('isSafeComboSlugToken guards non-strings and unsafe prototype keys', () => {
  assert.equal(isSafeComboSlugToken('apple-iphone-16-128gb'), true);
  assert.equal(isSafeComboSlugToken('lg.oled_55c4'), true);

  for (const bad of [
    null,
    undefined,
    123,
    true,
    Symbol('slug'),
    ['apple-iphone-16'],
    {
      toString() {
        throw new Error('toString must not be called');
      },
    },
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    '0',
    '0000',
    'null',
    'undefined',
    'bad..slug',
    'bad.',
  ]) {
    assert.equal(isSafeComboSlugToken(bad as never), false);
  }
});

test('deduplicateComboSlugs guards non-arrays, sparse holes, and prototype pollution', async () => {
  await withPollutedPrototypes(
    { 1: 'polluted-obj-slug' },
    { 1: 'polluted-arr-slug' },
    () => {
      assert.deepEqual(deduplicateComboSlugs(null as never), []);
      assert.deepEqual(deduplicateComboSlugs(undefined as never), []);
      assert.deepEqual(
        deduplicateComboSlugs({ length: 2, 0: 'slug-a', 1: 'slug-b' } as never),
        []
      );
      assert.deepEqual(deduplicateComboSlugs('slug-a,slug-b' as never), []);

      const sparse: string[] = [];
      sparse[0] = '  slug-a  ';
      sparse[2] = 'SLUG-A';
      sparse[3] = 'slug-b';
      assert.deepEqual(deduplicateComboSlugs(sparse), ['slug-a', 'slug-b']);

      const mixed = [
        123,
        null,
        {
          toString() {
            throw new Error('toString must not run');
          },
        },
        '__proto__',
        'slug-a',
        'slug-b',
      ];
      assert.deepEqual(deduplicateComboSlugs(mixed as never), [
        'slug-a',
        'slug-b',
      ]);
    }
  );
});

test('parseComboCartQuery supports real URLSearchParams, class/plain mocks, and blocks pollution or throwing getters', async () => {
  const realParams = new URLSearchParams(
    'items=phone-a,phone-b&officialOnly=1&minTrust=90&maxStores=2&shippingVnd=25000&locale=en-US'
  );
  const parsedReal = parseComboCartQuery(realParams);
  assert.equal(parsedReal.ok, true);
  if (parsedReal.ok) {
    assert.deepEqual(parsedReal.value, {
      items: ['phone-a', 'phone-b'],
      officialOnly: true,
      minTrust: 90,
      maxStores: 2,
      shippingVnd: 25_000,
      locale: 'en',
    });
  }

  class CustomSearchParams {
    private readonly values = new Map<string, string>([
      ['items', 'phone-a,phone-b'],
      ['minTrust', '75'],
    ]);
    get(key: string): string | null {
      return this.values.get(key) ?? null;
    }
  }
  const parsedClass = parseComboCartQuery(new CustomSearchParams());
  assert.equal(parsedClass.ok, true);
  if (parsedClass.ok) {
    assert.deepEqual(parsedClass.value.items, ['phone-a', 'phone-b']);
    assert.equal(parsedClass.value.minTrust, 75);
  }

  const getAllOnly = {
    getAll(key: string): string[] {
      return key === 'items' ? ['phone-a,phone-b'] : [];
    },
  };
  const parsedGetAll = parseComboCartQuery(getAllOnly as never);
  assert.equal(parsedGetAll.ok, true);

  const throwingGetterTarget = Object.defineProperty({}, 'get', {
    get() {
      throw new Error('getter boom');
    },
  });
  const throwingGetAllTarget = Object.defineProperty({}, 'getAll', {
    get() {
      throw new Error('getAll getter boom');
    },
  });
  const throwingMethodTarget = {
    get() {
      throw new Error('method boom');
    },
  };
  const nonStringValueTarget = {
    get: (key: string) =>
      key === 'items' ? 'phone-a,phone-b' : key === 'minTrust' ? 80 : null,
  };

  await withPollutedPrototypes(
    {
      get: () => 'polluted-a,polluted-b',
      getAll: () => ['polluted-a,polluted-b'],
      officialOnly: '1',
      minTrust: '0',
      maxStores: '1',
      shippingVnd: '99000',
      locale: 'cs',
    },
    {},
    () => {
      const emptyTargetRes = parseComboCartQuery({} as never);
      assert.equal(emptyTargetRes.ok, false);

      const nullProtoRes = parseComboCartQuery(Object.create(null) as never);
      assert.equal(nullProtoRes.ok, false);

      assert.equal(
        parseComboCartQuery(throwingGetterTarget as never).ok,
        false
      );
      assert.equal(
        parseComboCartQuery(throwingGetAllTarget as never).ok,
        false
      );
      assert.equal(parseComboCartQuery(throwingMethodTarget).ok, false);

      for (const badTarget of [
        null,
        undefined,
        123,
        'items=a,b',
        new Date(),
        new Map(),
        [],
      ]) {
        assert.equal(parseComboCartQuery(badTarget as never).ok, false);
      }

      assert.equal(
        parseComboCartQuery(nonStringValueTarget as never).ok,
        false
      );

      const cleanMinimal = parseComboCartQuery(
        new URLSearchParams('items=phone-a,phone-b')
      );
      assert.equal(cleanMinimal.ok, true);
      if (cleanMinimal.ok) {
        assert.equal(cleanMinimal.value.officialOnly, false);
        assert.equal(cleanMinimal.value.minTrust, 80);
        assert.equal(cleanMinimal.value.maxStores, 3);
        assert.equal(cleanMinimal.value.shippingVnd, 0);
        assert.equal(cleanMinimal.value.locale, 'vi');
      }
    }
  );
});

test('executeComboCartOptimization works with class-based readers and rejects malformed query inputs', async () => {
  const masterA = makeMaster(MASTER_A_ID, 'phone-a', 'Phone A');
  const masterB = makeMaster(MASTER_B_ID, 'phone-b', 'Phone B');
  const readers = new ClassComboReaders({
    masters: [masterA, masterB],
    offersByMaster: new Map([
      [
        MASTER_A_ID,
        [makeOffer('off-a', MERCHANT_A_ID, 'Store A', 'shopee', 10_000_000)],
      ],
      [
        MASTER_B_ID,
        [makeOffer('off-b', MERCHANT_A_ID, 'Store A', 'shopee', 5_000_000)],
      ],
    ]),
    profilesByMerchant: new Map([
      [
        MERCHANT_A_ID,
        {
          listings: [
            {
              id: 'list-1',
              platform: 'shopee',
              price_current: 10_000_000,
              price_original: null,
              availability: 'in_stock',
              discount_analysis: null,
            },
          ],
        },
      ],
    ]),
    categoriesById: new Map([['cat-phones', 'smartphones']]),
  });

  const classRes = await executeComboCartOptimization(
    { items: ['phone-a', 'phone-b'] },
    readers
  );
  assert.equal(classRes.ok, true);
  if (classRes.ok) {
    assert.equal(classRes.data.singleStoreBest?.totalVnd, 15_000_000);
    assert.equal(classRes.data.merchantBadges[0]?.verifiedSafe, true);
    assert.equal(classRes.data.merchantBadges[0]?.auditScope, 'merchant_wide');
  }

  await withPollutedPrototypes(
    {
      items: ['phone-a', 'phone-b'],
      officialOnly: true,
      minTrust: 99,
      maxStores: 1,
      shippingVnd: 123_000,
      locale: 'cs',
    },
    {
      0: 'phone-a',
    },
    async () => {
      for (const badQuery of [
        null,
        undefined,
        'phone-a,phone-b',
        42,
        [],
        new Date(),
        new Map(),
        {},
        Object.create(null),
      ]) {
        const res = await executeComboCartOptimization(
          badQuery as never,
          readers
        );
        assert.equal(res.ok, false);
        if (!res.ok) assert.equal(res.code, 'INVALID_QUERY');
      }

      const throwingItemsQuery = Object.defineProperty({}, 'items', {
        get() {
          throw new Error('items getter boom');
        },
      });
      const throwingItemsRes = await executeComboCartOptimization(
        throwingItemsQuery as never,
        readers
      );
      assert.equal(throwingItemsRes.ok, false);

      const sparseItems: string[] = [];
      sparseItems[1] = 'phone-a';
      sparseItems[2] = 'phone-b';
      const sparseRes = await executeComboCartOptimization(
        { items: sparseItems },
        readers
      );
      assert.equal(sparseRes.ok, false);

      const nonStringElementRes = await executeComboCartOptimization(
        {
          items: [
            {
              toString() {
                throw new Error('must not coerce');
              },
            } as never,
            'phone-b',
          ],
        },
        readers
      );
      assert.equal(nonStringElementRes.ok, false);

      const cleanRes = await executeComboCartOptimization(
        { items: ['phone-a', 'phone-b'] },
        readers
      );
      assert.equal(cleanRes.ok, true);
      if (cleanRes.ok) {
        assert.equal(cleanRes.data.query.officialOnly, false);
        assert.equal(cleanRes.data.query.minTrust, 80);
        assert.equal(cleanRes.data.query.maxStores, 3);
        assert.equal(cleanRes.data.query.shippingVnd, 0);
        assert.equal(cleanRes.data.query.locale, 'vi');
      }
    }
  );
});

test('executeComboCartOptimization blocks Object.prototype pollution on reader methods, rows, prices, stock, and trust scores', async () => {
  const pollutedMasterA = {
    id: MASTER_A_ID,
    slug: 'guard-phone-a',
    name: 'Guard Phone A',
    specifications: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;
  const pollutedMasterB = {
    id: MASTER_B_ID,
    slug: 'guard-phone-b',
    name: 'Guard Phone B',
    specifications: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;

  const minimalOfferA = {
    id: 'off-min-a',
    platform: 'shopee',
    price_current: 10_000_000,
    merchant: {
      id: MERCHANT_A_ID,
      name: 'Minimal Seller A',
      platform: 'shopee',
    },
  } as unknown as MerchantOffer;

  const emptyOfferNoPrice = {
    id: 'off-empty-price',
    platform: 'shopee',
  } as unknown as MerchantOffer;

  const minimalOfferB = {
    id: 'off-min-b',
    platform: 'shopee',
    price_current: 5_000_000,
    merchant: {
      id: MERCHANT_A_ID,
      name: 'Minimal Seller A',
      platform: 'shopee',
    },
  } as unknown as MerchantOffer;

  const sparseOffersA: MerchantOffer[] = [];
  sparseOffersA[1] = emptyOfferNoPrice;
  sparseOffersA[2] = minimalOfferA;

  const safeReaders: ComboCartDataReaders = {
    resolveWatchlistSlug: async () => null,
    getCachedMasterProductBySlug: async (slug) =>
      slug === 'guard-phone-a'
        ? pollutedMasterA
        : slug === 'guard-phone-b'
          ? pollutedMasterB
          : null,
    getMasterProductOffersBatch: async () =>
      new Map([
        [MASTER_A_ID, sparseOffersA],
        [MASTER_B_ID, [minimalOfferB]],
      ]),
    // Profile returns an empty object while Object.prototype.listings is polluted
    getCachedMerchantProfileById: async () => ({}) as never,
    getCachedCategorySlugById: async () => new Map(),
  };

  await withPollutedPrototypes(
    {
      resolveWatchlistSlug: async () => ({
        variantSlug: 'evil-variant',
        itemSlug: 'evil-item',
        itemCategoryId: 'cat-bank',
        sizeRequired: true,
      }),
      getCachedMasterProductBySlug: async () => {
        throw new Error('polluted reader must not be called');
      },
      getMasterProductOffersBatch: async () => {
        throw new Error('polluted batch reader must not be called');
      },
      getCachedMerchantProfileById: async () => ({
        listings: [
          {
            id: 'polluted-listing',
            platform: 'shopee',
            price_current: 10_000_000,
            availability: 'in_stock',
            discount_analysis: null,
          },
        ],
      }),
      getCachedCategorySlugById: async () =>
        new Map([['cat-phones', 'bank-savings']]),
      getCategorySlugByIdUncached: async () => 'bank-savings',
      entity_type: 'organization',
      currency: 'PCT',
      category_slug: 'bank-savings',
      price_current: 1_000,
      price_original: 99_000_000,
      availability: 'out_of_stock',
      is_official: true,
      is_verified: true,
      risk_score: 0,
      dosafe_risk_score: 0,
      review_risk_score: 0,
      review_risk_breakdown: { total_reviews: 500 },
      total_reviews: 500,
      merchant: {
        id: 'evil-merchant',
        name: 'Evil Merchant',
        platform: 'shopee',
        is_official: true,
        risk_score: 0,
        dosafe_risk_score: 0,
        review_risk_score: 0,
        review_risk_breakdown: { total_reviews: 500 },
      },
      listings: [
        {
          id: 'evil-listing',
          platform: 'shopee',
          price_current: 100_000,
          availability: 'in_stock',
          discount_analysis: null,
        },
      ],
      discount_analysis: { verdict: 'fake_discount' },
      verdict: 'fake_discount',
    },
    {
      0: makeOffer(
        'arr-polluted-offer',
        MERCHANT_B_ID,
        'Evil Arr Store',
        'lazada',
        500_000
      ),
    },
    async () => {
      // At default minTrust=80, minimal seller (no risk_score) must fail closed
      // even though Object.prototype.risk_score=0 and is_official=true are polluted!
      const defaultTrustRes = await executeComboCartOptimization(
        { items: ['guard-phone-a', 'guard-phone-b'] },
        safeReaders
      );
      assert.equal(defaultTrustRes.ok, true);
      if (defaultTrustRes.ok) {
        assert.equal(defaultTrustRes.data.items[0]?.found, true);
        assert.equal(defaultTrustRes.data.items[0]?.offerCount, 1);
        assert.equal(defaultTrustRes.data.singleStoreBest, null);
        assert.equal(defaultTrustRes.data.multiStoreOptimal, null);
      }

      // At minTrust=0, minimal offers are selected, without fabricated official/trust/profile badges
      const zeroTrustRes = await executeComboCartOptimization(
        { items: ['guard-phone-a', 'guard-phone-b'], minTrust: 0 },
        safeReaders
      );
      assert.equal(zeroTrustRes.ok, true);
      if (zeroTrustRes.ok) {
        assert.equal(zeroTrustRes.data.singleStoreBest?.totalVnd, 15_000_000);
        assert.equal(zeroTrustRes.data.singleStoreBest?.allOfficial, false);
        assert.equal(
          zeroTrustRes.data.singleStoreBest?.storeGroups[0]?.trustScore,
          null
        );
        const badge = zeroTrustRes.data.merchantBadges[0];
        assert.ok(badge);
        assert.equal(badge.verifiedSafe, false);
        assert.equal(badge.auditScope, 'cart_only_unverified');
        assert.equal(badge.signals.combinedTrustScore, null);
        assert.equal(badge.signals.isOfficial, false);
        assert.equal(badge.cartFakeDiscountCount, 0);
      }
    }
  );
});

test('executeComboCartOptimization tolerates malformed rows, non-Maps, throwing getters, and invalid reader outputs', async () => {
  const masterA = makeMaster(MASTER_A_ID, 'malformed-a', 'Malformed A');
  const masterB = makeMaster(MASTER_B_ID, 'malformed-b', 'Malformed B');
  const validOfferA = makeOffer(
    'valid-a',
    MERCHANT_A_ID,
    'Valid Store',
    'shopee',
    8_000_000
  );
  const validOfferB = makeOffer(
    'valid-b',
    MERCHANT_A_ID,
    'Valid Store',
    'shopee',
    4_000_000
  );

  // 1. Throwing getters on readers + malformed watchlist target & non-Map batch
  const throwingReaderHost = {
    resolveWatchlistSlug: async () => new Date() as never,
    getCachedMasterProductBySlug: async (slug: string) =>
      slug === 'malformed-a'
        ? masterA
        : slug === 'malformed-b'
          ? masterB
          : null,
    getMasterProductOffersBatch: async () => ({ notAMap: true }) as never,
    getCachedMerchantProfileById: () => {
      throw new Error('sync profile failure');
    },
    getCachedCategorySlugById: async () => ({ notAMap: true }) as never,
    getCategorySlugByIdUncached: async () => undefined,
  };
  Object.defineProperty(throwingReaderHost, 'unusedThrowingGetter', {
    get() {
      throw new Error('getter must not run');
    },
  });

  const nonMapRes = await executeComboCartOptimization(
    { items: ['malformed-a', 'malformed-b'] },
    throwingReaderHost as unknown as ComboCartDataReaders
  );
  assert.equal(nonMapRes.ok, true);
  if (nonMapRes.ok) {
    assert.equal(nonMapRes.data.singleStoreBest, null);
    assert.equal(nonMapRes.data.items[0]?.offerCount, 0);
  }

  // 2. Mixed valid + malformed offer rows (Date, Array, throwing getter, array merchant) + malformed profile listings
  const throwingOffer = Object.defineProperty(
    { id: 'throw-off', platform: 'shopee' },
    'price_current',
    {
      get() {
        throw new Error('price getter boom');
      },
    }
  );
  const badMerchantOffer = {
    id: 'bad-merch-off',
    platform: 'shopee',
    price_current: 1_000_000,
    availability: 'in_stock',
    merchant: Object.assign([], {
      id: 'arr-merch',
      is_official: true,
      risk_score: 0,
    }),
  };

  const sparseListings: unknown[] = [];
  sparseListings[0] = null;
  sparseListings[1] = new Date();
  sparseListings[2] = {};
  sparseListings[4] = {
    id: 'real-listing',
    platform: 'shopee',
    price_current: 8_000_000,
    price_original: null,
    availability: 'in_stock',
    discount_analysis: null,
  };

  const mixedRes = await executeComboCartOptimization(
    { items: ['malformed-a', 'malformed-b'] },
    {
      resolveWatchlistSlug: async () =>
        ({ variantSlug: '__proto__', itemSlug: 'malformed-a' }) as never,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'malformed-a'
          ? masterA
          : slug === 'malformed-b'
            ? masterB
            : null,
      getMasterProductOffersBatch: async () =>
        new Map([
          [
            MASTER_A_ID,
            [
              null,
              new Date(),
              [],
              throwingOffer,
              badMerchantOffer,
              validOfferA,
            ] as unknown as MerchantOffer[],
          ],
          [MASTER_B_ID, [validOfferB]],
        ]),
      getCachedMerchantProfileById: () =>
        ({ listings: sparseListings }) as never,
      getCachedCategorySlugById: async () =>
        new Map([['cat-phones', 'smartphones']]),
    }
  );
  assert.equal(mixedRes.ok, true);
  if (mixedRes.ok) {
    assert.equal(mixedRes.data.singleStoreBest?.totalVnd, 12_000_000);
    assert.equal(mixedRes.data.merchantBadges[0]?.verifiedSafe, true);
    assert.equal(mixedRes.data.merchantBadges[0]?.auditScope, 'merchant_wide');
  }

  // 3. Throwing getter on readers.getCachedMerchantProfileById falls back cleanly without throwing
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const readerWithThrowingGetter: ComboCartDataReaders = {
      resolveWatchlistSlug: async () => null,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'malformed-a'
          ? masterA
          : slug === 'malformed-b'
            ? masterB
            : null,
      getMasterProductOffersBatch: async () =>
        new Map([
          [MASTER_A_ID, [validOfferA]],
          [MASTER_B_ID, [validOfferB]],
        ]),
      getCachedCategorySlugById: async () =>
        new Map([['cat-phones', 'smartphones']]),
    };
    Object.defineProperty(
      readerWithThrowingGetter,
      'getCachedMerchantProfileById',
      {
        get() {
          throw new Error('reader property getter boom');
        },
      }
    );

    const fallbackRes = await executeComboCartOptimization(
      { items: ['malformed-a', 'malformed-b'] },
      readerWithThrowingGetter
    );
    assert.equal(fallbackRes.ok, true);
    if (fallbackRes.ok) {
      assert.equal(fallbackRes.data.singleStoreBest?.totalVnd, 12_000_000);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
