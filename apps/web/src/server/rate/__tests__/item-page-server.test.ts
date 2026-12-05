import assert from 'node:assert/strict';
import type {
  CatalogSlugResolution,
  MasterProduct,
  MasterProductPriceHistorySummary,
  MerchantOffer,
  RateItem,
  RateItemVariant,
} from '@/lib/rate-api';
import { ItemModelUnavailableError } from '@/lib/rate-api';
import type { RadarSignal } from '@/lib/deal-radar';
import {
  itemSizePanelBytes,
  loadItemPageContext,
  loadItemSizePanel,
  pickRenderedSize,
  type ItemPageDeps,
  type ItemPageVariant,
} from '../item-page';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const ITEM_ID = '11111111-1111-4111-8111-111111112825';
const V128_ID = '22222222-2222-4222-8222-222222220128';
const V256_ID = '22222222-2222-4222-8222-222222220256';
const OFFER_1_ID = '33333333-3333-4333-8333-333333330001';
const OFFER_2_ID = '33333333-3333-4333-8333-333333330002';

function makeNullProto<T extends object>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  const savedArrayDescs = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, value] of Object.entries(objectProps)) {
      savedObjectDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    for (const [indexKey, value] of Object.entries(arrayProps)) {
      savedArrayDescs.set(
        indexKey,
        Object.getOwnPropertyDescriptor(Array.prototype, indexKey)
      );
      Object.defineProperty(Array.prototype, indexKey, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    await fn();
  } finally {
    for (const [key, desc] of savedObjectDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    for (const [indexKey, desc] of savedArrayDescs.entries()) {
      if (desc) {
        Object.defineProperty(Array.prototype, indexKey, desc);
      } else {
        delete (Array.prototype as unknown as Record<string, unknown>)[
          indexKey
        ];
      }
    }
  }
}

function makeItem(overrides: Record<string, unknown> = {}): RateItem {
  return {
    id: ITEM_ID,
    item_key: 'apple:iphone-16',
    slug: 'apple-iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    model: 'iPhone 16',
    category_id: null,
    default_variant_id: V256_ID,
    min_price: 21990000,
    max_price: 25990000,
    price_variant_count: 2,
    merchant_count: 3,
    listing_count: 4,
    unknown_variant_listing_count: 1,
    updated_at: '2026-11-01T00:00:00Z',
    ...overrides,
  } as RateItem;
}

function makeVariant(
  id: string,
  storageGb: number,
  overrides: Record<string, unknown> = {}
): RateItemVariant {
  const key = `${storageGb}gb`;
  return {
    id,
    item_id: ITEM_ID,
    slug: `apple-iphone-16-${key}`,
    name: `Apple iPhone 16 ${storageGb}GB`,
    variant_key: key,
    variant_name: `${storageGb}GB`,
    sort_order: storageGb,
    storage_gb: storageGb,
    min_price: storageGb === 128 ? 21990000 : 24990000,
    max_price: storageGb === 128 ? 22990000 : 25990000,
    merchant_count: 2,
    ...overrides,
  } as RateItemVariant;
}

function makeProduct(
  id: string,
  slug: string,
  overrides: Record<string, unknown> = {}
): MasterProduct {
  return {
    id,
    slug,
    name: 'Apple iPhone 16 128GB',
    brand: 'Apple',
    model_key: 'apple:iphone-16:128gb',
    min_price: 21990000,
    max_price: 22990000,
    merchant_count: 2,
    thumbnail: 'https://cdn.rate.test/iphone16.jpg',
    images: ['https://cdn.rate.test/iphone16.jpg'],
    metadata: {},
    specifications: {},
    ...overrides,
  } as unknown as MasterProduct;
}

function makeOffer(
  id: string,
  overrides: Record<string, unknown> = {}
): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    title: 'Dien thoai Apple iPhone 16 Chinh hang',
    price_current: 21990000,
    price_original: 24990000,
    currency: 'VND',
    stock: 5,
    rating_star: 4.9,
    rating_count: 15,
    url: 'https://shopee.test/item-1',
    availability: 'in_stock',
    observed_at: new Date().toISOString(),
    merchant: {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Shopee Mall',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 1000,
      location: 'Ho Chi Minh',
      risk_score: 0.1,
      dosafe_risk_score: 0.1,
      review_risk_score: 0.1,
      review_risk_breakdown: { clean: true },
    },
    ...overrides,
  } as MerchantOffer;
}

function makePriceHistory(
  offerId: string,
  overrides: Record<string, unknown> = {}
): MasterProductPriceHistorySummary {
  return {
    points: [
      {
        id: 1,
        product_id: V128_ID,
        merchant_name: 'Shopee Mall',
        platform: 'shopee',
        is_official: true,
        price: 21990000,
        price_original: 24990000,
        currency: 'VND',
        recorded_at: '2026-11-01T00:00:00Z',
        source: 'crawler',
      },
    ],
    byOffer: {
      [offerId]: {
        product_id: offerId,
        merchant_name: 'Shopee Mall',
        platform: 'shopee',
        price_current: 21990000,
        price_original: 24990000,
        currency: 'VND',
        claimed_discount_pct: 12,
        real_discount_vs_median_pct: 4,
        historical_min_price: 21990000,
        historical_max_price: 24990000,
        historical_median_price: 22990000,
        observation_count: 10,
        verdict: 'genuine_deal',
        badge_label: 'All-time low',
        explanation: 'Genuine low price',
      },
    },
    lowestEverPrice: 21990000,
    lowestEverDate: '2026-11-01',
    lowestEverMerchant: 'Shopee Mall',
    highestEverPrice: 24990000,
    currentMinPrice: 21990000,
    fakeDiscountCount: 0,
    genuineDealCount: 1,
    ...overrides,
  } as MasterProductPriceHistorySummary;
}

function makeRadarSignal(overrides: Record<string, unknown> = {}): RadarSignal {
  return {
    verdict: 'genuine_deal',
    currency: 'VND',
    savingsPct: 12,
    fakeMarkupPct: 0,
    spreadPct: 5,
    genuineDeal: null,
    fakeSaleTrap: null,
    priceSpread: null,
    ...overrides,
  };
}

async function testPickRenderedSize(): Promise<void> {
  const v128: ItemPageVariant = {
    variant: makeVariant(V128_ID, 128),
    product: makeProduct(V128_ID, 'apple-iphone-16-128gb', { min_price: 0 }),
    offers: [],
    priceHistory: makePriceHistory(OFFER_1_ID),
    radarSignal: makeRadarSignal(),
  };
  const v256: ItemPageVariant = {
    variant: makeVariant(V256_ID, 256),
    product: makeProduct(V256_ID, 'apple-iphone-16-256gb', {
      min_price: 24990000,
    }),
    offers: [],
    priceHistory: makePriceHistory(OFFER_2_ID),
    radarSignal: makeRadarSignal(),
  };

  // Preserves exact reference identity and priority order.
  assert.equal(pickRenderedSize([v128, v256], 'apple-iphone-16-128gb'), v128);
  assert.equal(pickRenderedSize([v128, v256], 'missing-slug'), v256);
  const vUnpricedOnly: ItemPageVariant = {
    variant: makeVariant(V128_ID, 128),
    product: makeProduct(V128_ID, 'apple-iphone-16-128gb', { min_price: 0 }),
    offers: [],
    priceHistory: makePriceHistory(OFFER_1_ID),
    radarSignal: makeRadarSignal(),
  };
  assert.equal(
    pickRenderedSize([vUnpricedOnly], 'missing-slug'),
    vUnpricedOnly
  );
  assert.equal(pickRenderedSize([], 'apple-iphone-16-128gb'), null);

  // Null-prototype parity.
  const nullV128 = makeNullProto({
    variant: makeNullProto({ slug: 'apple-iphone-16-128gb' }),
    product: makeNullProto({ min_price: 0 }),
  }) as unknown as ItemPageVariant;
  const nullV256 = makeNullProto({
    variant: makeNullProto({ slug: 'apple-iphone-16-256gb' }),
    product: makeNullProto({ min_price: 24990000 }),
  }) as unknown as ItemPageVariant;
  assert.equal(
    pickRenderedSize([nullV128, nullV256], 'apple-iphone-16-128gb'),
    nullV128
  );
  assert.equal(
    pickRenderedSize([nullV128, nullV256], 'missing-slug'),
    nullV256
  );

  // Dynamic prototype keys must never match Object.prototype properties.
  for (const protoKey of [
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
  ]) {
    assert.equal(pickRenderedSize([v128, v256], protoKey), v256);
  }

  // Rejects non-array, non-plain objects, primitives, and custom prototypes.
  const customProtoEntry = Object.create({
    variant: { slug: 'apple-iphone-16-128gb' },
    product: { min_price: 21990000 },
  });
  assert.equal(pickRenderedSize('not-an-array' as never, 'x'), null);
  assert.equal(
    pickRenderedSize(
      [
        null,
        undefined,
        'str',
        123,
        [],
        new Date(),
        new Map(),
        customProtoEntry,
        { variant: [], product: { min_price: 100 } },
        { variant: { slug: '' }, product: { min_price: 100 } },
        { variant: { slug: 'ok' }, product: new Date() },
        v256,
      ] as unknown as ItemPageVariant[],
      'apple-iphone-16-128gb'
    ),
    v256
  );

  // Sparse arrays and Object.prototype / Array.prototype[0] pollution.
  await withPollutedPrototypes(
    {
      slug: 'polluted-slug',
      min_price: 999999,
      variant: { slug: 'polluted-variant' },
      product: { min_price: 999999 },
    },
    {
      0: {
        variant: { slug: 'polluted-zero' },
        product: { min_price: 999999 },
      },
    },
    () => {
      const sparse: ItemPageVariant[] = [];
      sparse[1] = v128;
      sparse[2] = v256;

      assert.equal(pickRenderedSize(sparse, 'polluted-zero'), v256);
      assert.equal(pickRenderedSize(sparse, 'polluted-slug'), v256);
      assert.equal(pickRenderedSize(sparse, 'apple-iphone-16-128gb'), v128);

      const emptyPropsEntry = {
        variant: {},
        product: {},
      } as unknown as ItemPageVariant;
      assert.equal(pickRenderedSize([emptyPropsEntry], 'polluted-slug'), null);
    }
  );
}

async function testItemSizePanelBytes(): Promise<void> {
  const offer = makeOffer(OFFER_1_ID, {
    title: 'Dien thoai tieng Viet co dau',
  });
  const history = makePriceHistory(OFFER_1_ID);
  const plainVariant: ItemPageVariant = {
    variant: makeVariant(V128_ID, 128),
    product: makeProduct(V128_ID, 'apple-iphone-16-128gb'),
    offers: [offer],
    priceHistory: history,
    radarSignal: makeRadarSignal(),
  };
  const nullVariant = makeNullProto({
    variant: makeNullProto(makeVariant(V128_ID, 128)),
    product: makeNullProto(makeProduct(V128_ID, 'apple-iphone-16-128gb')),
    offers: [makeNullProto(offer)],
    priceHistory: makeNullProto(history),
    radarSignal: makeNullProto(makeRadarSignal()),
  }) as unknown as ItemPageVariant;

  const plainBytes = itemSizePanelBytes([plainVariant]);
  const nullBytes = itemSizePanelBytes([nullVariant]);
  assert.ok(plainBytes > 0);
  assert.equal(nullBytes, plainBytes);
  assert.equal(itemSizePanelBytes('not-array' as never), 0);

  // Sparse arrays, missing properties, circular/BigInt payloads, and prototype pollution.
  await withPollutedPrototypes(
    {
      offers: [makeOffer('polluted-offer')],
      priceHistory: makePriceHistory('polluted-offer'),
    },
    {
      0: makeOffer('polluted-index-zero'),
    },
    () => {
      const sparseVariants: ItemPageVariant[] = [];
      const sparseOffers: MerchantOffer[] = [];
      sparseOffers[1] = offer;
      sparseVariants[1] = {
        ...plainVariant,
        offers: sparseOffers,
      };
      // Only offers[1] is dense; offers[0] from Array.prototype[0] is ignored.
      assert.equal(itemSizePanelBytes(sparseVariants), plainBytes);

      // Empty objects should not inherit Object.prototype.offers or priceHistory.
      const emptyBytes = itemSizePanelBytes([{} as ItemPageVariant]);
      assert.equal(
        emptyBytes,
        Buffer.byteLength('[]', 'utf8') + Buffer.byteLength('{}', 'utf8')
      );

      // Non-plain elements are skipped.
      assert.equal(
        itemSizePanelBytes([
          null,
          new Date(),
          [],
          Object.create({ offers: [offer], priceHistory: history }),
        ] as unknown as ItemPageVariant[]),
        0
      );

      // Non-serializable BigInt inside priceHistory falls back cleanly.
      const bigIntHistory = {
        points: [],
        byOffer: {},
        extra: 10n,
      } as unknown as MasterProductPriceHistorySummary;
      const bytesWithBigInt = itemSizePanelBytes([
        {
          ...plainVariant,
          offers: [],
          priceHistory: bigIntHistory,
        },
      ]);
      assert.ok(bytesWithBigInt >= Buffer.byteLength('[]{}', 'utf8'));
    }
  );
}

async function testLoadItemPageContext(): Promise<void> {
  const item = makeItem();
  const v128 = makeVariant(V128_ID, 128);
  const v256 = makeVariant(V256_ID, 256);
  const offer1 = makeOffer(OFFER_1_ID);
  const unknownOffer = makeOffer(OFFER_2_ID, { price_current: 20500000 });

  const makeDeps = (nullProto = false): ItemPageDeps => {
    const raw: ItemPageDeps = {
      getMasterProductBySlug: async (slug) => {
        if (slug === v128.slug) return makeProduct(V128_ID, v128.slug);
        if (slug === v256.slug) throw new Error('simulated variant error');
        return null;
      },
      getMasterProductOffers: async () => [offer1],
      getMasterProductPriceHistory: async () => makePriceHistory(OFFER_1_ID),
      getItemUnknownVariantOffers: async () => [unknownOffer],
      getUnknownPriceHistory: async () => ({
        [OFFER_2_ID]: makePriceHistory(OFFER_2_ID).byOffer[OFFER_2_ID]!,
      }),
      computeRadarSignal: () => makeRadarSignal(),
    };
    return nullProto ? makeNullProto(raw) : raw;
  };

  const plainResult = await loadItemPageContext(
    item,
    [v128, v256],
    makeDeps(false)
  );
  assert.equal(plainResult.item.slug, 'apple-iphone-16');
  assert.equal(plainResult.variants.length, 1);
  assert.equal(plainResult.variants[0]?.variant.slug, v128.slug);
  assert.equal(plainResult.unknownOffers.length, 1);
  assert.ok(OFFER_2_ID in plainResult.unknownByOffer);

  // Null-prototype parity across item, variants, product, offers, history, radar, deps.
  const nullDeps = makeNullProto<ItemPageDeps>({
    getMasterProductBySlug: async (slug) => {
      if (slug === v128.slug) {
        return makeNullProto(
          makeProduct(V128_ID, v128.slug, {
            metadata: makeNullProto({ vn_sale_state: 'discontinued' }),
            specifications: makeNullProto({
              availability: makeNullProto({ status: 'Discontinued' }),
            }),
          })
        );
      }
      return null;
    },
    getMasterProductOffers: async () => [
      makeNullProto({
        ...offer1,
        merchant: makeNullProto(offer1.merchant),
      }),
    ],
    getMasterProductPriceHistory: async () =>
      makeNullProto({
        ...makePriceHistory(OFFER_1_ID),
        byOffer: makeNullProto({
          [OFFER_1_ID]: makeNullProto(
            makePriceHistory(OFFER_1_ID).byOffer[OFFER_1_ID]!
          ),
        }),
      }),
    getItemUnknownVariantOffers: async () => [makeNullProto(unknownOffer)],
    getUnknownPriceHistory: async () =>
      makeNullProto({
        [OFFER_2_ID]: makeNullProto(
          makePriceHistory(OFFER_2_ID).byOffer[OFFER_2_ID]!
        ),
      }),
    computeRadarSignal: () => makeNullProto(makeRadarSignal()),
  });

  const nullResult = await loadItemPageContext(
    makeNullProto(item),
    [makeNullProto(v128)],
    nullDeps
  );
  assert.equal(nullResult.item.id, ITEM_ID);
  assert.equal(nullResult.variants.length, 1);
  assert.equal(nullResult.variants[0]?.product.slug, v128.slug);
  assert.equal(nullResult.variants[0]?.offers.length, 1);
  assert.ok(OFFER_1_ID in nullResult.variants[0]!.priceHistory.byOffer);
  assert.ok(OFFER_2_ID in nullResult.unknownByOffer);

  // Malformed item returns empty safe context.
  for (const badItem of [
    null,
    undefined,
    'str',
    123,
    [],
    new Date(),
    new Map(),
    Object.create({ id: ITEM_ID, slug: 'apple-iphone-16' }),
    { id: '', slug: 'apple-iphone-16' },
    { id: ITEM_ID, slug: '' },
  ]) {
    const empty = await loadItemPageContext(
      badItem as RateItem,
      [v128],
      makeDeps(false)
    );
    assert.equal(empty.item.id, '');
    assert.deepEqual(empty.variants, []);
    assert.deepEqual(empty.unknownOffers, []);
    assert.deepEqual(empty.unknownByOffer, {});
  }

  // Malformed DB/RPC responses, prototype keys in byOffer, sparse arrays, and polluted prototypes.
  await withPollutedPrototypes(
    {
      id: 'polluted-id',
      slug: 'polluted-slug',
      kind: 'variant',
      getMasterProductBySlug: () => {
        throw new Error('must not invoke polluted dep');
      },
      pollutedOfferKey: {
        verdict: 'genuine_all_time_low',
      },
    },
    {
      0: makeOffer('polluted-offer-zero'),
    },
    async () => {
      const sparseVariants: RateItemVariant[] = [];
      sparseVariants[1] = v128;
      sparseVariants[2] = { id: '', slug: 'missing-id' } as RateItemVariant;
      sparseVariants[3] = new Date() as unknown as RateItemVariant;

      const sparseOffers: MerchantOffer[] = [];
      sparseOffers[1] = offer1;
      sparseOffers[2] = { title: 'no-id' } as MerchantOffer;

      const badByOffer: Record<string, unknown> = {
        constructor: { verdict: 'bad' },
        toString: { verdict: 'bad' },
        notAPlainEntry: new Date(),
        [OFFER_1_ID]: {
          offer_id: OFFER_1_ID,
          current_price: 21990000,
          verdict: 'genuine_deal',
        },
      };
      // Attach own __proto__ property safely via defineProperty so prototype stays Object.prototype.
      Object.defineProperty(badByOffer, '__proto__', {
        value: { verdict: 'bad' },
        enumerable: true,
        configurable: true,
      });

      const malformedDeps: ItemPageDeps = {
        getMasterProductBySlug: async (slug) => {
          if (slug === v128.slug) {
            return makeProduct(V128_ID, v128.slug, {
              images: (() => {
                const imgs: string[] = [];
                imgs[1] = 'https://cdn.rate.test/img1.jpg';
                return imgs;
              })(),
              metadata: new Date(),
              specifications: ['not-plain'],
            });
          }
          return {} as MasterProduct;
        },
        getMasterProductOffers: async () => sparseOffers,
        getMasterProductPriceHistory: async () =>
          ({
            points: [null, new Date(), { date: '2026-11-01', minPrice: 100 }],
            byOffer: badByOffer,
            lowestEverPrice: 'bad-number',
            fakeDiscountCount: Number.NaN,
          }) as unknown as MasterProductPriceHistorySummary,
        getItemUnknownVariantOffers: async () => sparseOffers,
        getUnknownPriceHistory: async () =>
          badByOffer as unknown as MasterProductPriceHistorySummary['byOffer'],
        computeRadarSignal: () => new Date() as unknown as RadarSignal,
      };

      const res = await loadItemPageContext(
        item,
        sparseVariants,
        malformedDeps
      );
      assert.equal(res.variants.length, 1);
      const loadedV = res.variants[0]!;
      assert.deepEqual(loadedV.product.images, [
        'https://cdn.rate.test/img1.jpg',
      ]);
      assert.deepEqual(loadedV.product.metadata, {});
      assert.deepEqual(loadedV.product.specifications, {});
      assert.equal(loadedV.offers.length, 1);
      assert.equal(loadedV.offers[0]?.id, OFFER_1_ID);
      assert.equal(loadedV.priceHistory.points.length, 1);
      assert.equal(loadedV.priceHistory.lowestEverPrice, null);
      assert.equal(loadedV.priceHistory.fakeDiscountCount, 0);
      assert.deepEqual(Object.keys(loadedV.priceHistory.byOffer), [OFFER_1_ID]);
      assert.equal(loadedV.radarSignal.verdict, 'none');

      assert.equal(res.unknownOffers.length, 1);
      assert.equal(res.unknownOffers[0]?.id, OFFER_1_ID);
      assert.deepEqual(Object.keys(res.unknownByOffer), [OFFER_1_ID]);
      assert.equal(
        Object.prototype.hasOwnProperty.call(
          res.unknownByOffer,
          'pollutedOfferKey'
        ),
        false
      );

      // Plain-record error objects and non-plain error values in rejections must not throw.
      const errorRes = await loadItemPageContext(item, [v128], {
        getMasterProductBySlug: async () => {
          throw makeNullProto({ code: 'PGRST500', message: 'db timeout' });
        },
        getItemUnknownVariantOffers: async () => {
          throw { message: 'unknown offers failed' };
        },
      });
      assert.deepEqual(errorRes.variants, []);
      assert.deepEqual(errorRes.unknownOffers, []);
      assert.deepEqual(errorRes.unknownByOffer, {});

      // Non-plain deps bag is ignored instead of invoking polluted prototype methods.
      const nonPlainDeps = new Map() as unknown as ItemPageDeps;
      const nonPlainCtx = await loadItemPageContext(
        { id: '', slug: '' } as RateItem,
        [],
        nonPlainDeps
      );
      assert.equal(nonPlainCtx.item.id, '');
    }
  );
}

async function testLoadItemSizePanel(): Promise<void> {
  const v128 = makeVariant(V128_ID, 128);
  const item = makeItem();
  const offer1 = makeOffer(OFFER_1_ID);

  const validResolution: CatalogSlugResolution = {
    kind: 'variant',
    item,
    variant: v128,
    retired: false,
  };

  const makeDeps = (nullProto = false): ItemPageDeps => {
    const raw: ItemPageDeps = {
      getCatalogSlugResolution: async () =>
        nullProto
          ? makeNullProto({
              kind: 'variant' as const,
              item: makeNullProto(item),
              variant: makeNullProto(v128),
              retired: false,
            })
          : validResolution,
      getMasterProductBySlug: async () =>
        nullProto
          ? makeNullProto(
              makeProduct(V128_ID, v128.slug, {
                min_price: 0,
                metadata: makeNullProto({ vn_sale_state: 'coming_soon' }),
                specifications: makeNullProto({
                  availability: makeNullProto({ status: 'Coming soon' }),
                }),
              })
            )
          : makeProduct(V128_ID, v128.slug, {
              min_price: 0,
              metadata: { vn_sale_state: 'coming_soon' },
              specifications: { availability: { status: 'Coming soon' } },
            }),
      getMasterProductOffers: async () =>
        nullProto ? [makeNullProto(offer1)] : [],
      getMasterProductPriceHistory: async () =>
        nullProto
          ? makeNullProto(makePriceHistory(OFFER_1_ID))
          : makePriceHistory(OFFER_1_ID),
      computeRadarSignal: () =>
        nullProto ? makeNullProto(makeRadarSignal()) : makeRadarSignal(),
    };
    return nullProto ? makeNullProto(raw) : raw;
  };

  const panel = await loadItemSizePanel(v128.slug, makeDeps(false));
  assert.ok(panel);
  assert.equal(panel.product.slug, v128.slug);
  assert.equal(panel.saleState, 'coming_soon');
  assert.equal(panel.saleStateKey, 'comingSoon');

  const nullPanel = await loadItemSizePanel(v128.slug, makeDeps(true));
  assert.ok(nullPanel);
  assert.equal(nullPanel.product.slug, v128.slug);
  assert.equal(nullPanel.saleState, 'coming_soon');
  assert.equal(nullPanel.offers.length, 1);

  // Empty slug or missing/retired/non-variant resolutions return null.
  assert.equal(await loadItemSizePanel('   ', makeDeps(false)), null);
  assert.equal(await loadItemSizePanel('' as string, makeDeps(false)), null);

  assert.equal(
    await loadItemSizePanel(v128.slug, {
      getCatalogSlugResolution: async () => {
        throw new ItemModelUnavailableError('catalog', { code: 'PGRST205' });
      },
    }),
    null
  );

  await assert.rejects(
    () =>
      loadItemSizePanel(v128.slug, {
        getCatalogSlugResolution: async () => {
          throw new Error('unexpected rpc error');
        },
      }),
    /unexpected rpc error/
  );

  for (const badResolution of [
    null,
    undefined,
    [],
    new Date(),
    { kind: 'item', item, variant: null },
    { kind: 'unlinked', item: null, variant: null },
    { kind: 'variant', item, variant: v128, retired: true },
    Object.create({ kind: 'variant', item, variant: v128, retired: false }),
  ]) {
    assert.equal(
      await loadItemSizePanel(v128.slug, {
        getCatalogSlugResolution: async () =>
          badResolution as CatalogSlugResolution,
      }),
      null
    );
  }

  // Missing or malformed product returns null.
  assert.equal(
    await loadItemSizePanel(v128.slug, {
      getCatalogSlugResolution: async () => validResolution,
      getMasterProductBySlug: async () => ({}) as MasterProduct,
    }),
    null
  );

  // Prototype pollution must not forge resolution, retired, sale state, thumbnail, or offers.
  await withPollutedPrototypes(
    {
      kind: 'variant',
      retired: true,
      id: 'polluted-id',
      slug: 'polluted-slug',
      vn_sale_state: 'discontinued',
      availability: { status: 'Discontinued' },
      status: 'Discontinued',
      thumbnail: 'https://evil.test/thumb.jpg',
    },
    {
      0: makeOffer('polluted-offer-0'),
    },
    async () => {
      // Empty resolution object must not inherit Object.prototype.kind = 'variant'.
      assert.equal(
        await loadItemSizePanel(v128.slug, {
          getCatalogSlugResolution: async () =>
            ({}) as unknown as CatalogSlugResolution,
        }),
        null
      );

      // Valid resolution without own `retired` must not inherit Object.prototype.retired = true.
      const resNoRetired = await loadItemSizePanel(v128.slug, {
        getCatalogSlugResolution: async () =>
          ({ kind: 'variant' }) as unknown as CatalogSlugResolution,
        getMasterProductBySlug: async () =>
          ({
            id: V128_ID,
            slug: v128.slug,
            name: 'iPhone 16',
            brand: 'Apple',
            model_key: 'apple:iphone-16:128gb',
            min_price: 0,
            max_price: 0,
            merchant_count: 0,
          }) as unknown as MasterProduct,
        getMasterProductOffers: async () => {
          const sparse: MerchantOffer[] = [];
          return sparse;
        },
        getMasterProductPriceHistory: async () => makePriceHistory(OFFER_1_ID),
        computeRadarSignal: () => makeRadarSignal(),
      });
      assert.ok(resNoRetired);
      assert.equal(resNoRetired.saleState, 'not_listed');
      assert.equal(resNoRetired.product.image, null);
      assert.equal(resNoRetired.offers.length, 0);
    }
  );

  // String URL on Array.prototype[0] must not leak into product.image when product has no valid images.
  await withPollutedPrototypes(
    {},
    { 0: 'https://evil.test/polluted-image.jpg' },
    async () => {
      const panelNoImage = await loadItemSizePanel(v128.slug, {
        getCatalogSlugResolution: async () => validResolution,
        getMasterProductBySlug: async () =>
          makeProduct(V128_ID, v128.slug, {
            thumbnail: 'not-a-valid-url',
            images: [],
          }),
        getMasterProductOffers: async () => [],
        getMasterProductPriceHistory: async () => makePriceHistory(OFFER_1_ID),
        computeRadarSignal: () => makeRadarSignal(),
      });
      assert.ok(panelNoImage);
      assert.equal(panelNoImage.product.image, null);
    }
  );
}

async function main() {
  console.warn('🧪 Server item-page guards suite (DOS/Rate#2825)');
  await testPickRenderedSize();
  await testItemSizePanelBytes();
  await testLoadItemPageContext();
  await testLoadItemSizePanel();
  console.warn('✅ Server item-page guards suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
