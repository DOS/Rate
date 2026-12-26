import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MasterProduct, MerchantOffer } from '@/lib/rate-api';
import {
  EXTENSION_CAPABILITY_MATRIX,
  buildCandidateExternalItemIds,
  canonicalizeProductUrl,
  detectAccessoryOrJunk,
  detectPlatformFromInput,
  doesOfferUrlMatchCandidateIds,
  evaluateExtensionPriceVerdict,
  evaluateInspectListingVerdict,
  extractKeywordFromProductUrl,
  extractStorageAndAmbiguity,
  getExtensionPlatformCapability,
  ingestExtensionCrowdSignal,
  isValidExternalEntityId,
  lookupExtensionProduct,
  resolveExtensionEntityType,
  type CrowdIngestRpcClient,
  type ExtensionLookupReaders,
} from '../extension';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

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

function makeThrowingGetterObject(keys: string[]): Record<string, unknown> {
  const target: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`Throwing getter accessed for ${key}`);
      },
    });
  }
  return target;
}

function makeOffer(
  id: string,
  priceCurrent: number,
  overrides: Partial<MerchantOffer> = {}
): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    url: `https://shopee.vn/product/100/${id}`,
    price_current: priceCurrent,
    price_original: null,
    availability: 'in_stock',
    observed_at: new Date().toISOString(),
    merchant: {
      id: `merchant-${id}`,
      name: `Shop ${id}`,
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 1000,
      location: 'HCM',
      risk_score: 5,
    },
    ...overrides,
  } as MerchantOffer;
}

function makeMaster(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: '11111111-1111-4111-8111-111111110001',
    slug: 'apple-iphone-16-256gb',
    name: 'Apple iPhone 16 256GB',
    brand: 'Apple',
    model: 'iPhone 16',
    model_key: 'apple:iphone-16:256gb',
    category_id: 'cat-phones',
    storage_gb: 256,
    ram_gb: 8,
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 3,
    total_reviews: 20,
    authentic_review_count: 18,
    status: 'published',
    specifications: { category_slug: 'smartphones' },
    metadata: { category_slug: 'smartphones' },
    key_specs: {},
    images: [],
    ...overrides,
  } as unknown as MasterProduct;
}

test('getExtensionPlatformCapability blocks unsafe keys, control chars, and non-strings', () => {
  assert.equal(
    getExtensionPlatformCapability('shopee'),
    EXTENSION_CAPABILITY_MATRIX.shopee
  );
  assert.equal(
    getExtensionPlatformCapability('anphatpc'),
    EXTENSION_CAPABILITY_MATRIX.anphatpc
  );

  const invalidKeys: unknown[] = [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'toLocaleString',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'shopee\u0000',
    'shopee\n',
    '',
    'unknown',
    null,
    undefined,
    123,
    true,
    new Date(),
    new Map(),
    ['shopee'],
    Object.create(null),
    { toString: () => 'shopee' },
  ];

  for (const key of invalidKeys) {
    assert.equal(getExtensionPlatformCapability(key), null);
  }
});

test('URL, platform, entity ID, and entityType helpers resist prototype pollution and sparse arrays', async () => {
  await withPollutedPrototypes(
    {
      entity_type: 'organization',
      __proto__: { platform: 'shopee' },
    },
    {
      0: '99999999',
    },
    () => {
      assert.equal(canonicalizeProductUrl(null), null);
      assert.equal(canonicalizeProductUrl(123 as never), null);
      assert.equal(
        canonicalizeProductUrl('https://shopee.vn/item-i.1.2\u0007'),
        null
      );
      assert.equal(
        canonicalizeProductUrl('https://shopee.vn/item-i.1.2?utm_source=test'),
        'https://shopee.vn/item-i.1.2'
      );

      assert.equal(extractKeywordFromProductUrl(null), '');
      assert.equal(extractKeywordFromProductUrl(42 as never), '');
      assert.equal(
        extractKeywordFromProductUrl(
          'https://shopee.vn/Apple-iPhone-16-i.1.2\u0000'
        ),
        ''
      );
      assert.ok(
        extractKeywordFromProductUrl(
          'https://shopee.vn/Apple-iPhone-16-i.1.2'
        ).includes('iPhone 16')
      );

      for (const unsafe of [
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        'hasOwnProperty',
        'shopee\u0001',
      ]) {
        assert.equal(detectPlatformFromInput(unsafe, null), null);
        assert.equal(isValidExternalEntityId(unsafe), false);
      }
      assert.equal(detectPlatformFromInput(123 as never, null), null);
      assert.equal(detectPlatformFromInput('shopee', null), 'shopee');

      assert.equal(isValidExternalEntityId(null as never), false);
      assert.equal(isValidExternalEntityId('29512841920\u0000'), false);
      assert.equal(isValidExternalEntityId('29512841920'), true);

      // Sparse array must not pick up polluted Array.prototype[0].
      const sparseIds: string[] = [];
      sparseIds[2] = '88888888';
      assert.equal(
        doesOfferUrlMatchCandidateIds(
          'https://shopee.vn/product/100/99999999',
          sparseIds
        ),
        false
      );
      assert.equal(
        doesOfferUrlMatchCandidateIds(
          'https://shopee.vn/product/100/88888888',
          sparseIds
        ),
        true
      );
      assert.equal(
        doesOfferUrlMatchCandidateIds(
          'https://shopee.vn/product/100/88888888\u0000',
          sparseIds
        ),
        false
      );
      assert.equal(
        doesOfferUrlMatchCandidateIds(
          'https://shopee.vn/product/100/88888888',
          '88888888' as never
        ),
        false
      );
      assert.equal(
        doesOfferUrlMatchCandidateIds(
          'https://shopee.vn/product/100/88888888',
          null as never
        ),
        false
      );
      const throwingIterable = {
        [Symbol.iterator]() {
          throw new Error('iterator boom');
        },
      };
      assert.equal(
        doesOfferUrlMatchCandidateIds(
          'https://shopee.vn/product/100/88888888',
          throwingIterable
        ),
        false
      );

      // resolveExtensionEntityType ignores polluted Object.prototype.entity_type and non-plain objects.
      assert.equal(resolveExtensionEntityType({}, null), 'product');
      assert.equal(
        resolveExtensionEntityType(new Date() as never, null),
        'product'
      );
      assert.equal(
        resolveExtensionEntityType(new Map() as never, null),
        'product'
      );
      assert.equal(resolveExtensionEntityType(null, 'toString'), 'product');
      assert.equal(resolveExtensionEntityType(null, 'banks\u0000'), 'product');
      assert.equal(
        resolveExtensionEntityType({ entity_type: 'service' }, null),
        'service'
      );
      assert.equal(resolveExtensionEntityType(null, 'banks'), 'organization');
    }
  );
});

test('detectAccessoryOrJunk, extractStorageAndAmbiguity, and buildCandidateExternalItemIds ignore polluted prototypes, non-plain objects, and throwing getters', async () => {
  await withPollutedPrototypes(
    {
      title: 'Op lung iPhone 16 256GB 512GB',
      url: 'https://shopee.vn/op-lung-i.1.2',
      price: 50_000,
      categorySlug: 'banks',
      entityType: 'service',
      currency: 'PCT',
      selectedVariant: '512GB',
      externalId: '29512841920',
      shopId: '88201679',
      platform: 'shopee',
    },
    {},
    () => {
      for (const badInput of [
        null,
        undefined,
        123,
        'str',
        [],
        new Date(),
        new Map(),
      ]) {
        assert.deepEqual(detectAccessoryOrJunk(badInput as never), {
          isAccessory: false,
          reason: null,
          message: null,
        });
        assert.deepEqual(extractStorageAndAmbiguity(badInput as never), {
          storageGb: null,
          hasMultipleStorageInTitle: false,
          detectedCapacities: [],
          cleanModelSearchQuery: '',
        });
        assert.deepEqual(buildCandidateExternalItemIds(badInput as never), []);
      }

      assert.deepEqual(detectAccessoryOrJunk({}), {
        isAccessory: false,
        reason: null,
        message: null,
      });
      assert.deepEqual(extractStorageAndAmbiguity({}), {
        storageGb: null,
        hasMultipleStorageInTitle: false,
        detectedCapacities: [],
        cleanModelSearchQuery: '',
      });
      assert.deepEqual(buildCandidateExternalItemIds({}), []);

      const throwingAccessory = makeThrowingGetterObject([
        'title',
        'url',
        'price',
        'categorySlug',
        'entityType',
        'currency',
      ]);
      assert.deepEqual(detectAccessoryOrJunk(throwingAccessory as never), {
        isAccessory: false,
        reason: null,
        message: null,
      });

      const throwingStorage = makeThrowingGetterObject([
        'title',
        'selectedVariant',
      ]);
      assert.deepEqual(extractStorageAndAmbiguity(throwingStorage as never), {
        storageGb: null,
        hasMultipleStorageInTitle: false,
        detectedCapacities: [],
        cleanModelSearchQuery: '',
      });

      const throwingIds = makeThrowingGetterObject([
        'externalId',
        'shopId',
        'platform',
      ]);
      assert.deepEqual(buildCandidateExternalItemIds(throwingIds as never), []);
    }
  );
});

test('evaluateExtensionPriceVerdict blocks prototype pollution, sparse offers, throwing getters, and keeps >1000 offers', async () => {
  await withPollutedPrototypes(
    {
      isAccessory: true,
      accessoryReason: 'Injected accessory',
      isAmbiguousVariant: true,
      observedPrice: 1_000,
      observedOriginalPrice: 999_999_999,
      offers: [makeOffer('proto-offer', 5_000_000)],
      price_current: 1_000_000,
      availability: 'out_of_stock',
      observed_at: '2020-01-01T00:00:00.000Z',
      currency: 'PCT',
      categorySlug: 'bank-savings',
      lowestEverPrice: 500_000,
      highestEverPrice: 600_000,
    },
    {
      0: makeOffer('array-proto-offer', 1_000_000),
    },
    () => {
      // Non-plain params must not read polluted Object.prototype fields.
      for (const badInput of [null, undefined, 42, [], new Date(), new Map()]) {
        const badVerdict = evaluateExtensionPriceVerdict(badInput as never);
        assert.equal(badVerdict.verdict, 'insufficient_data');
        assert.equal(badVerdict.currency, 'VND');
        assert.equal(badVerdict.marketMedianPrice, null);
      }

      // Empty {} must not pick up polluted Object.prototype.isAccessory or polluted offers.
      const emptyVerdict = evaluateExtensionPriceVerdict({} as never);
      assert.equal(emptyVerdict.verdict, 'insufficient_data');
      assert.equal(emptyVerdict.currency, 'VND');
      assert.equal(emptyVerdict.marketMinPrice, null);

      // Throwing getters on params and offers must not throw.
      const throwingParams = makeThrowingGetterObject([
        'isAccessory',
        'offers',
        'observedPrice',
        'priceHistory',
      ]);
      assert.equal(
        evaluateExtensionPriceVerdict(throwingParams as never).verdict,
        'insufficient_data'
      );

      // Sparse offers array with polluted Array.prototype[0] and empty offer {} must ignore both.
      const sparseOffers: MerchantOffer[] = [];
      sparseOffers[1] = makeOffer('o1', 20_000_000);
      sparseOffers[2] = makeOffer('o2', 22_000_000);
      sparseOffers[3] = {} as MerchantOffer;
      sparseOffers[4] = makeThrowingGetterObject([
        'price_current',
        'availability',
      ]) as unknown as MerchantOffer;

      const verdict = evaluateExtensionPriceVerdict({
        isAccessory: false,
        accessoryReason: null,
        isAmbiguousVariant: false,
        observedPrice: 18_500_000,
        observedOriginalPrice: null,
        offers: sparseOffers,
        priceHistory: {} as never,
      });
      assert.equal(verdict.verdict, 'genuine_deal');
      assert.equal(verdict.currency, 'VND');
      assert.equal(verdict.marketMinPrice, 20_000_000);
      assert.equal(verdict.marketMaxPrice, 22_000_000);
      assert.equal(verdict.historicalMinPrice, 20_000_000);
    }
  );

  // Verify >1,000 offers (1,500 offers) are preserved without a 500-item truncation cap.
  const largeOffers: MerchantOffer[] = [];
  for (let i = 0; i < 1_500; i += 1) {
    largeOffers.push(makeOffer(`bulk-${i}`, 20_000_000 + i * 1_000));
  }
  const bulkVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 21_600_000,
    observedOriginalPrice: null,
    offers: largeOffers,
    priceHistory: null,
  });
  assert.equal(bulkVerdict.marketMinPrice, 20_000_000);
  assert.equal(bulkVerdict.marketMaxPrice, 21_499_000);
  assert.equal(bulkVerdict.cheaperOfferCount, 1_500);
});

test('evaluateInspectListingVerdict blocks prototype pollution, sparse arrays, and non-plain objects', async () => {
  await withPollutedPrototypes(
    {
      entity_type: 'organization',
      categorySlug: 'banks',
      currency: 'PCT',
      title: 'Op lung gia re',
      matchedType: 'product_listing',
      matchedOffer: makeOffer('proto-matched', 1_000_000),
      allOffers: [makeOffer('proto-all', 1_000_000)],
      availability: 'out_of_stock',
      price_current: 1_000_000,
      lowestEverPrice: 500_000,
    },
    {
      0: makeOffer('arr-proto', 1_000_000),
    },
    () => {
      for (const badInput of [
        null,
        undefined,
        'x',
        [],
        new Date(),
        new Map(),
      ]) {
        const res = evaluateInspectListingVerdict(badInput as never);
        assert.equal(res.entityType, 'product');
        assert.equal(res.gatekeeper.isAccessory, false);
        assert.equal(res.priceVerdict.verdict, 'insufficient_data');
      }

      const sparseAllOffers: MerchantOffer[] = [];
      sparseAllOffers[1] = makeOffer('real-1', 20_000_000);
      sparseAllOffers[2] = makeOffer('real-2', 22_000_000);

      const cleanRes = evaluateInspectListingVerdict({
        inspection: {
          matchedType: 'master_product',
          matchedOffer: null,
          allOffers: sparseAllOffers,
          priceHistory: {} as never,
        },
        masterProduct: {
          name: 'Apple iPhone 16 256GB',
          entity_type: undefined,
        },
        url: 'https://shopee.vn/Apple-iPhone-16-256GB-i.1.2',
        fallbackTitle: 'Apple iPhone 16 256GB',
        queryPrice: null,
        observedPrice: 20_000_000,
        observedOriginalPrice: 0,
      });

      assert.equal(cleanRes.entityType, 'product');
      assert.equal(cleanRes.gatekeeper.isAccessory, false);
      assert.equal(cleanRes.priceVerdict.currency, 'VND');
      assert.equal(cleanRes.priceVerdict.marketMinPrice, 20_000_000);
      assert.equal(cleanRes.priceVerdict.marketMaxPrice, 22_000_000);
    }
  );
});

test('lookupExtensionProduct validates params and injected plain/class readers while ignoring prototype pollution', async () => {
  const pollutedReader = async () => {
    throw new Error('Polluted Object.prototype reader must never be invoked');
  };

  await withPollutedPrototypes(
    {
      mode: 'pill',
      title: 'Op lung iPhone 16',
      price: 50_000,
      category_slug: 'banks',
      currency: 'PCT',
      entity_type: 'organization',
      is_verified: true,
      merchant: { id: 'evil-m', name: 'Evil', is_verified: true },
      availability: 'out_of_stock',
      price_current: 1_000_000,
      getMasterProducts: pollutedReader,
      getMasterProductBySlug: pollutedReader,
      getRateClient: pollutedReader,
      getMasterProductOffers: pollutedReader,
      getMerchantsList: pollutedReader,
    },
    {
      0: makeOffer('arr-proto-offer', 500_000),
    },
    async () => {
      // Non-plain params safely yield not_found without invoking polluted Object.prototype readers.
      const badParamsRes = await lookupExtensionProduct(
        new Date() as never,
        {}
      );
      assert.equal(badParamsRes.matchStatus, 'not_found');
      assert.equal(badParamsRes.masterProduct, null);

      const master = makeMaster({
        metadata: {},
        specifications: {},
        entity_type: undefined,
      });
      const sparseOffers: MerchantOffer[] = [];
      sparseOffers[1] = makeOffer('offer-1', 21_000_000, {
        merchant: {
          id: 'm-1',
          name: 'Verified Store',
          platform: 'shopee',
          is_official: true,
          rating_star: 4.9,
          follower_count: 500,
          location: 'HCM',
          risk_score: 5,
        } as MerchantOffer['merchant'],
      });

      class ClassBasedReaders implements ExtensionLookupReaders {
        private readonly masterRow: MasterProduct;
        constructor(masterRow: MasterProduct) {
          this.masterRow = masterRow;
        }
        async getMasterProducts() {
          return [this.masterRow];
        }
        async getMasterProductBySlug() {
          return null;
        }
        getRateClient() {
          return null as never;
        }
        async resolveListingItemContext() {
          return null;
        }
        async resolveVariantItemContext() {
          return null;
        }
        async getMasterProductOffers() {
          return sparseOffers;
        }
        async getMasterProductPriceHistory() {
          return {
            lowestEverPrice: 19_500_000,
            highestEverPrice: 23_000_000,
            lowestEverDate: null,
            lowestEverMerchant: null,
            currentMinPrice: 21_000_000,
            currentMedianPrice: 21_000_000,
            currentMaxPrice: 21_000_000,
            fakeDiscountCount: 0,
            genuineDealCount: 0,
            byOffer: {},
            points: [],
          };
        }
        async getMasterProductReviews() {
          return [];
        }
        async getMasterProductReviewSummary() {
          return {
            total_analyzed: 0,
            authentic_pct: 100,
            suspicious_pct: 0,
            fake_pct: 0,
            pros: [],
            cons: [],
            ai_summary: null,
          };
        }
        async getMerchantsList() {
          return [
            {
              id: 'm-1',
              name: 'Verified Store',
              platform: 'shopee',
              is_official: true,
              rating_star: 4.9,
              follower_count: 500,
              location: 'HCM',
              risk_score: 5,
            } as never,
          ];
        }
        async getItemSlugsFor() {
          return {};
        }
      }

      const classReaders = new ClassBasedReaders(master);
      const res = await lookupExtensionProduct(
        {
          title: 'Apple iPhone 16 256GB',
          mode: 'full',
        },
        classReaders
      );

      assert.equal(res.matchStatus, 'canonical_model');
      assert.equal(res.entityType, 'product');
      assert.equal(res.currency, 'VND');
      assert.equal(res.allOffers.length, 1);
      assert.equal(res.allOffers[0]?.id, 'offer-1');
      assert.equal(res.allOffers[0]?.price_current, 21_000_000);
      assert.equal(
        (res.allOffers[0]?.merchant as { is_verified?: unknown })?.is_verified,
        undefined
      );
      assert.equal(
        (res.merchantProfile as { is_verified?: unknown } | null)?.is_verified,
        undefined
      );
      assert.equal(res.priceAssessment?.currency, 'VND');
    }
  );
});

test('ingestExtensionCrowdSignal blocks Object.prototype.rpc and polluted fields, and succeeds with class-based CrowdIngestRpcClient', async () => {
  let pollutedRpcCalled = false;

  await withPollutedPrototypes(
    {
      userConsentOptIn: true,
      platform: 'shopee',
      price: 25_000_000,
      error: { code: 'POLLUTED', message: 'polluted error' },
      state: 'polluted_state',
      job_id: 'polluted_job',
      rateClient: {
        rpc: async () => {
          pollutedRpcCalled = true;
          return { data: { state: 'evil', job_id: 'evil' }, error: null };
        },
      },
      rpc: async () => {
        pollutedRpcCalled = true;
        return { data: { state: 'evil', job_id: 'evil' }, error: null };
      },
    },
    {
      0: { state: 'arr_polluted_state', job_id: 'arr_polluted_job' },
    },
    async () => {
      // Missing consent on input must not read polluted Object.prototype.userConsentOptIn.
      const noConsent = await ingestExtensionCrowdSignal({} as never);
      assert.equal(noConsent.accepted, false);
      assert.equal(noConsent.jobState, 'skipped_no_consent');

      for (const badInput of [
        null,
        undefined,
        123,
        [],
        new Date(),
        new Map(),
      ]) {
        const badRes = await ingestExtensionCrowdSignal(badInput as never);
        assert.equal(badRes.accepted, false);
        assert.equal(badRes.jobState, 'skipped_no_consent');
      }

      // Client object without own/class rpc must not call Object.prototype.rpc.
      const blockedProtoRpc = await ingestExtensionCrowdSignal({
        platform: 'shopee',
        externalItemId: '29512841920',
        externalShopId: '88201679',
        url: 'https://shopee.vn/Dien-thoai-Apple-iPhone-16-256GB-i.88201679.29512841920',
        title: 'Apple iPhone 16 256GB',
        price: 25_000_000,
        userConsentOptIn: true,
        rateClient: {} as CrowdIngestRpcClient,
      });
      assert.equal(pollutedRpcCalled, false);
      assert.equal(blockedProtoRpc.accepted, false);
      assert.equal(blockedProtoRpc.jobState, 'queue_error');

      // Empty array RPC data fails closed and must not fall back to Array.prototype[0] (DOS/Rate#5308).
      const emptyArrayRpc = await ingestExtensionCrowdSignal({
        platform: 'shopee',
        externalItemId: '29512841920',
        externalShopId: '88201679',
        url: 'https://shopee.vn/Dien-thoai-Apple-iPhone-16-256GB-i.88201679.29512841920',
        title: 'Apple iPhone 16 256GB',
        price: 25_000_000,
        userConsentOptIn: true,
        rateClient: {
          rpc: async () => ({ data: [], error: null }),
        },
      });
      assert.equal(emptyArrayRpc.accepted, false);
      assert.equal(emptyArrayRpc.jobState, 'queue_error');
      assert.equal(emptyArrayRpc.jobId, null);

      // Throwing getter on input must be safely handled.
      const throwingInput = makeThrowingGetterObject([
        'userConsentOptIn',
        'url',
        'platform',
      ]);
      const throwingRes = await ingestExtensionCrowdSignal(
        throwingInput as never
      );
      assert.equal(throwingRes.accepted, false);
      assert.equal(throwingRes.jobState, 'skipped_no_consent');

      // Class-based CrowdIngestRpcClient (method on prototype) binds `this` and succeeds.
      class ClassBasedCrowdIngestRpcClient implements CrowdIngestRpcClient {
        readonly calls: Array<{ fn: string; itemId: string }> = [];

        async rpc(
          fn: 'enqueue_crowd_verify_signal',
          args: Parameters<CrowdIngestRpcClient['rpc']>[1]
        ) {
          this.calls.push({ fn, itemId: args.p_platform_item_id });
          return {
            data: { state: 'enqueued', job_id: 'job-class-client-1' },
            error: null,
          };
        }
      }

      const classClient = new ClassBasedCrowdIngestRpcClient();
      const classRes = await ingestExtensionCrowdSignal({
        platform: 'shopee',
        externalItemId: '29512841920',
        externalShopId: '88201679',
        url: 'https://shopee.vn/Dien-thoai-Apple-iPhone-16-256GB-i.88201679.29512841920',
        title: 'Apple iPhone 16 256GB',
        price: 25_000_000,
        userConsentOptIn: true,
        rateClient: classClient,
      });
      assert.equal(pollutedRpcCalled, false);
      assert.equal(classRes.accepted, true);
      assert.equal(classRes.quarantinedForWorker, true);
      assert.equal(classRes.jobState, 'enqueued');
      assert.equal(classRes.jobId, 'job-class-client-1');
      assert.deepEqual(classClient.calls, [
        {
          fn: 'enqueue_crowd_verify_signal',
          itemId: '88201679_29512841920',
        },
      ]);
    }
  );
});
