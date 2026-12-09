/**
 * Hardening tests for DOS/Rate#3242:
 * - shopee-to-supabase.ts & jobs/publish-masters.ts
 * - Plain-record checks, safeGetOwn, null-prototype setOwnProperty, UNSAFE_KEYS stripping
 * - Revoked Proxy, throwing getter, and Object.prototype pollution/setter-trap isolation
 * - Deterministic Proxy hole-watch assertions for dense own-index array iteration
 * - Bounded string lengths, lone UTF-16 surrogate sanitization, surrogate-pair clipping
 * - NaN / Infinity / -0 numeric guards and safe URL validation
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProductSpecifications } from '@repo/shared-data';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  ShopeeIngestionPipeline,
  hasPopulatedSpecificationGroups,
  normalizeScrapedProductPrices,
  platformReviewIdFor,
  sanitizeIngestionEntityId,
  titleNamesStorage,
  titleStorageSizesGb,
  upsertPlaceDetails,
} from '../shopee-to-supabase.js';
import {
  crawledPublishBlockers,
  isCrawledPublishArgs,
  parsePublishMastersArgs,
  publishBlockers,
  runCrawledPublish,
  runPublishMastersCli,
  type CrawledMasterRow,
  type CrawledPublishContext,
} from '../jobs/publish-masters.js';
import type { RateSupabaseClient, ShopeeProduct, ShopeeReview } from '../types.js';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeHoleWatchSparseArray<T>(
  length: number,
  entries: ReadonlyArray<readonly [number, T]>
): { array: T[]; probedHoles: string[] } {
  const backing = new Array<T>(length);
  const populated = new Set<string>();
  for (const [idx, val] of entries) {
    backing[idx] = val;
    populated.add(String(idx));
  }
  const probedHoles: string[] = [];
  const isIndexKey = (prop: PropertyKey): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);

  const proxy = new Proxy(backing, {
    get(target, prop, receiver) {
      if (isIndexKey(prop) && !populated.has(prop)) {
        probedHoles.push(`get:${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isIndexKey(prop) && !populated.has(prop)) {
        probedHoles.push(`has:${prop}`);
      }
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isIndexKey(prop) && !populated.has(prop)) {
        probedHoles.push(`desc:${prop}`);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return { array: proxy, probedHoles };
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

async function withPollutedObjectPrototype<T>(
  descriptors: Record<string, PropertyDescriptor>,
  fn: () => Promise<T> | T
): Promise<T> {
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(descriptors)) {
    prev.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  try {
    for (const [key, desc] of Object.entries(descriptors)) {
      Object.defineProperty(Object.prototype, key, desc);
    }
    return await fn();
  } finally {
    for (const [key, oldDesc] of prev.entries()) {
      if (oldDesc) {
        Object.defineProperty(Object.prototype, key, oldDesc);
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
  }
}

function makeBaseProduct(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'item-3242',
    shopId: 'shop-3242',
    title: 'Apple iPhone 16 Pro Max 256GB',
    description: 'Clean description',
    priceMin: 28_990_000,
    priceMax: 29_990_000,
    priceBeforeDiscount: 31_990_000,
    currency: 'VND',
    stock: 10,
    historicalSold: 50,
    ratingStar: 4.8,
    ratingCount: 25,
    images: ['https://cdn.rate.vn/products/ip16.jpg'],
    models: [{ modelId: 'm-1', name: '256GB Titanium', price: 28_990_000, stock: 10 }],
    attributes: [{ name: 'RAM', value: '8GB' }],
    shop: {
      shopId: 'shop-3242',
      name: 'Official Store',
      isMall: true,
      ratingStar: 4.9,
      followerCount: 1000,
      location: 'Ho Chi Minh City',
      url: 'https://shopee.vn/official-store',
    },
    reviews: [],
    url: 'https://shopee.vn/product/shop-3242/item-3242',
    ...overrides,
  };
}

function makeValidSpecs(): ProductSpecifications {
  return {
    category_slug: 'tvs',
    availability: { status: 'Available' },
    display: { size_inch: 55, panel_type: 'OLED', resolution: '4K' },
    design: { weight_g: 14500 },
    connectivity: { wifi: 'Wi-Fi 6' },
  } as unknown as ProductSpecifications;
}

test('sanitizeIngestionEntityId rejects unsafe keys, lone surrogates, non-finite numbers, and revoked Proxies', () => {
  assert.equal(sanitizeIngestionEntityId(null), null);
  assert.equal(sanitizeIngestionEntityId(undefined), null);
  assert.equal(sanitizeIngestionEntityId(makeRevokedProxy({})), null);
  assert.equal(sanitizeIngestionEntityId(Number.NaN), null);
  assert.equal(sanitizeIngestionEntityId(Number.POSITIVE_INFINITY), null);
  assert.equal(sanitizeIngestionEntityId(-0), null);
  assert.equal(sanitizeIngestionEntityId('__proto__'), null);
  assert.equal(sanitizeIngestionEntityId('constructor'), null);
  assert.equal(sanitizeIngestionEntityId('prototype'), null);
  assert.equal(sanitizeIngestionEntityId('toString'), null);
  assert.equal(sanitizeIngestionEntityId('hasOwnProperty'), null);
  assert.equal(sanitizeIngestionEntityId('id-\uD800-bad'), null);
  assert.equal(sanitizeIngestionEntityId('id-\uDC00-bad'), null);
  assert.equal(sanitizeIngestionEntityId('a'.repeat(1000), 128), null);
  assert.equal(sanitizeIngestionEntityId('item-3242'), 'item-3242');
  assert.equal(sanitizeIngestionEntityId(12345), '12345');
});

test('platformReviewIdFor isolates non-plain objects, revoked Proxies, throwing getters, pollution, and lone surrogates', async () => {
  const revoked = makeRevokedProxy({} as ShopeeReview);
  assert.match(platformReviewIdFor(revoked), /^rv-[0-9a-f]{64}$/);
  assert.match(platformReviewIdFor(new Date() as unknown as ShopeeReview), /^rv-[0-9a-f]{64}$/);
  assert.match(platformReviewIdFor(null as unknown as ShopeeReview), /^rv-[0-9a-f]{64}$/);

  const throwing = withThrowingGetter(
    withThrowingGetter({ author: 'Alice' } as unknown as ShopeeReview, 'reviewId'),
    'comment'
  );
  assert.match(platformReviewIdFor(throwing), /^rv-[0-9a-f]{64}$/);

  const negZero = platformReviewIdFor({
    author: 'A',
    ratingStar: -0,
    comment: 'ok',
  } as unknown as ShopeeReview);
  const posZero = platformReviewIdFor({
    author: 'A',
    ratingStar: 0,
    comment: 'ok',
  } as unknown as ShopeeReview);
  assert.equal(negZero, posZero);

  // Surrogate pair preservation + lone surrogate stripping
  const withLone = platformReviewIdFor({
    author: 'User\uD800Name',
    ratingStar: 5,
    comment: 'Great \uD83D\uDE00\uDC00',
  } as unknown as ShopeeReview);
  const cleaned = platformReviewIdFor({
    author: 'UserName',
    ratingStar: 5,
    comment: 'Great \uD83D\uDE00',
  } as unknown as ShopeeReview);
  assert.equal(withLone, cleaned);

  await withPollutedObjectPrototype(
    {
      reviewId: { value: 'polluted-review-id', configurable: true, writable: true },
    },
    () => {
      const id = platformReviewIdFor({
        author: 'Bob',
        ratingStar: 4,
        comment: 'Good',
      } as unknown as ShopeeReview);
      assert.notEqual(id, 'polluted-review-id');
      assert.match(id, /^rv-[0-9a-f]{64}$/);
    }
  );
});

test('titleStorageSizesGb and titleNamesStorage guard non-strings, lone surrogates, and non-finite storageGb', () => {
  assert.deepEqual(titleStorageSizesGb(null as unknown as string), []);
  assert.deepEqual(titleStorageSizesGb(makeRevokedProxy({}) as unknown as string), []);
  assert.deepEqual(titleStorageSizesGb('iPhone 16 \uD800 256GB \uDC00'), [256]);
  assert.equal(titleNamesStorage('iPhone 16 256GB', Number.NaN), false);
  assert.equal(titleNamesStorage('iPhone 16 256GB', Number.POSITIVE_INFINITY), false);
  assert.equal(titleNamesStorage('iPhone 16 256GB', -0), false);
  assert.equal(titleNamesStorage('iPhone 16 256GB', 256), true);
});

test('hasPopulatedSpecificationGroups isolates pollution, revoked Proxies, throwing getters, and sparse holes', async () => {
  assert.equal(hasPopulatedSpecificationGroups(null), false);
  assert.equal(hasPopulatedSpecificationGroups(new Date()), false);
  assert.equal(hasPopulatedSpecificationGroups(new Map()), false);
  assert.equal(hasPopulatedSpecificationGroups(makeRevokedProxy({})), false);

  const throwingGroup = withThrowingGetter({}, 'hardware');
  assert.equal(hasPopulatedSpecificationGroups(throwingGroup), false);

  const throwingField = { hardware: withThrowingGetter({}, 'chipset') };
  assert.equal(hasPopulatedSpecificationGroups(throwingField), false);

  const { array: sparseColors, probedHoles } = makeHoleWatchSparseArray<string>(50_000, [
    [0, ''],
    [49_999, 'Titanium'],
  ]);
  assert.equal(hasPopulatedSpecificationGroups({ design: { colors: sparseColors } }), true);
  assert.deepEqual(probedHoles, []);

  // Valid surrogate pair is preserved; lone-surrogate-only strings are not populated values
  assert.equal(hasPopulatedSpecificationGroups({ hardware: { chipset: '\uD800\uDC00' } }), true);
  assert.equal(hasPopulatedSpecificationGroups({ hardware: { chipset: '\uD800' } }), false);
  assert.equal(hasPopulatedSpecificationGroups({ hardware: { chipset: '\uDC00' } }), false);

  await withPollutedObjectPrototype(
    {
      hardware: { value: { chipset: 'Polluted CPU' }, configurable: true, writable: true },
    },
    () => {
      assert.equal(hasPopulatedSpecificationGroups({}), false);
    }
  );
});

test('normalizeScrapedProductPrices guards non-plain inputs, setter pollution, sparse holes, -0/NaN/Infinity, lone surrogates, and URLs', async () => {
  assert.throws(() => normalizeScrapedProductPrices(null as unknown as ShopeeProduct));
  assert.throws(() => normalizeScrapedProductPrices(new Date() as unknown as ShopeeProduct));
  assert.throws(() =>
    normalizeScrapedProductPrices(makeRevokedProxy({}) as unknown as ShopeeProduct)
  );

  const { array: sparseImages, probedHoles: imgHoles } = makeHoleWatchSparseArray<string>(25_000, [
    [0, 'https://cdn.rate.vn/a.jpg'],
    [1, 'javascript:alert(1)'],
    [2, 'https://user:pass@cdn.rate.vn/secret.jpg'],
    [3, 'https://cdn.rate.vn/bad-\uD800.jpg'],
    [24_999, 'https://cdn.rate.vn/b.jpg'],
  ]);
  const { array: sparseModels, probedHoles: modelHoles } = makeHoleWatchSparseArray<
    ShopeeProduct['models'][number]
  >(25_000, [
    [
      0,
      Object.defineProperty(
        { modelId: 'm1', name: 'Model\uD800 A', price: 100_000, stock: 5 },
        '__proto__',
        { value: { polluted: true }, enumerable: true, configurable: true }
      ) as ShopeeProduct['models'][number],
    ],
    [24_999, { modelId: 'm2', name: 'Invalid', price: Number.POSITIVE_INFINITY, stock: 1 }],
  ]);
  const { array: sparseReviews, probedHoles: reviewHoles } = makeHoleWatchSparseArray<ShopeeReview>(
    25_000,
    [
      [
        0,
        {
          reviewId: 'rev-1',
          author: 'Alice\uD800',
          authorAvatar: 'https://user:pass@cdn.rate.vn/avatar.jpg',
          ratingStar: -0,
          comment: 'Nice \uD83D\uDE00\uDC00',
          variation: 'Blue\uD800',
          createdAt: '2026-12-01T00:00:00Z',
          images: ['https://cdn.rate.vn/r1.jpg', 'file:///etc/passwd'],
          reviewer: {
            verifiedPurchase: true,
            profileUrl: 'javascript:void(0)',
          },
        },
      ],
    ]
  );

  // Surrogate pair right at clipping boundary for brand (120 UTF-16 code units)
  const emojiBrand = 'A'.repeat(119) + '\uD83D\uDE00' + 'tail';

  const input = makeBaseProduct({
    title: 'Phone \uD800 Title \uD83D\uDE00\uDC00',
    brand: emojiBrand,
    priceMin: -0,
    priceMax: Number.NaN,
    priceBeforeDiscount: Number.POSITIVE_INFINITY,
    historicalSold: -0,
    ratingStar: -0,
    ratingCount: Number.NEGATIVE_INFINITY,
    images: sparseImages,
    models: sparseModels,
    reviews: sparseReviews,
    shop: {
      shopId: 'shop-1',
      name: 'Shop\uD800 Name',
      isMall: true,
      ratingStar: 4.5,
      followerCount: 10,
      location: 'Hanoi\uDC00',
      url: 'https://user:secret@shopee.vn/shop',
    },
    metadata: Object.defineProperty({ custom_fields: { note: 'ok\uD800' } }, 'constructor', {
      value: { evil: true },
      enumerable: true,
      configurable: true,
    }) as unknown as Record<string, unknown>,
  });
  Object.defineProperty(input, '__proto__', {
    value: { pollutedRoot: true },
    enumerable: true,
    configurable: true,
  });

  const setterTriggered: string[] = [];
  await withPollutedObjectPrototype(
    {
      priceMin: {
        set() {
          setterTriggered.push('priceMin');
        },
        get() {
          return 999_999;
        },
        configurable: true,
      },
      currency: {
        set() {
          setterTriggered.push('currency');
        },
        get() {
          return 'PCT';
        },
        configurable: true,
      },
    },
    () => {
      const normalized = normalizeScrapedProductPrices(input);
      assert.deepEqual(setterTriggered, []);
      assert.deepEqual(imgHoles, []);
      assert.deepEqual(modelHoles, []);
      assert.deepEqual(reviewHoles, []);

      assert.equal(Object.is(normalized.priceMin, 0), true);
      assert.equal(Object.is(normalized.priceMax, 0), true);
      assert.equal(normalized.priceBeforeDiscount, undefined);
      assert.equal(Object.is(normalized.historicalSold, 0), true);
      assert.equal(Object.is(normalized.ratingStar, 0), true);
      assert.equal(Object.is(normalized.ratingCount, 0), true);

      assert.equal(normalized.title, 'Phone  Title \uD83D\uDE00');
      assert.equal(normalized.brand, 'A'.repeat(119));
      assert.deepEqual(normalized.images, [
        'https://cdn.rate.vn/a.jpg',
        'https://cdn.rate.vn/b.jpg',
      ]);
      assert.equal(normalized.shop.url, undefined);
      assert.equal(normalized.shop.name, 'Shop Name');
      assert.equal(normalized.shop.location, 'Hanoi');
      assert.equal(normalized.models.length, 1);
      assert.equal(normalized.models[0]!.name, 'Model A');
      assert.equal(Object.hasOwn(normalized.models[0]!, '__proto__'), false);
      assert.equal(Object.hasOwn(normalized, '__proto__'), false);
      assert.equal(
        Object.hasOwn(normalized.metadata as Record<string, unknown>, 'constructor'),
        false
      );

      assert.equal(normalized.reviews.length, 1);
      assert.equal(normalized.reviews[0]!.author, 'Alice');
      assert.equal(normalized.reviews[0]!.authorAvatar, undefined);
      assert.equal(Object.is(normalized.reviews[0]!.ratingStar, 0), true);
      assert.deepEqual(normalized.reviews[0]!.images, ['https://cdn.rate.vn/r1.jpg']);
      assert.equal(normalized.reviews[0]!.reviewer?.profileUrl, undefined);
    }
  );
});

test('upsertPlaceDetails rejects revoked Proxy / non-plain input and strips unsafe keys, lone surrogates, and -0', async () => {
  const upsertedRows: Array<Record<string, unknown>> = [];
  const stubClient = {
    from(table: string) {
      if (table === 'place_details') {
        return {
          upsert(row: Record<string, unknown>) {
            upsertedRows.push(row);
            return Promise.resolve({ data: [row], error: null });
          },
          select() {
            return {
              eq() {
                return {
                  maybeSingle() {
                    return Promise.resolve({ data: null, error: null });
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return {
                maybeSingle() {
                  return Promise.resolve({ data: null, error: null });
                },
                limit() {
                  return Promise.resolve({ data: [], error: null });
                },
              };
            },
          };
        },
      };
    },
  } as unknown as RateSupabaseClient;

  await assert.rejects(
    upsertPlaceDetails(stubClient, makeRevokedProxy({}) as never),
    /plain details object/
  );
  await assert.rejects(upsertPlaceDetails(stubClient, new Date() as never), /plain details object/);

  const sourceIds = Object.defineProperty({ osm: 'node/123' }, '__proto__', {
    value: { bad: true },
    enumerable: true,
    configurable: true,
  });
  await upsertPlaceDetails(stubClient, {
    masterId: '11111111-1111-4111-8111-111111111111',
    placeKey: 'brand:hcm:branch-1',
    branchGroupKey: 'brand-branch',
    provinceCode: 'hcm',
    geoLat: -0,
    geoLng: -0,
    overtureConfidence: -0,
    address: '123 Le Loi\uD800, District 1',
    website: 'https://example.com/place',
    starRating: 4,
    sourceIds,
  });

  assert.equal(upsertedRows.length, 1);
  assert.equal(Object.is(upsertedRows[0]!.geo_lat, 0), true);
  assert.equal(Object.is(upsertedRows[0]!.geo_lng, 0), true);
  assert.equal(Object.is(upsertedRows[0]!.overture_confidence, 0), true);
  assert.equal(upsertedRows[0]!.address, '123 Le Loi, District 1');
  assert.equal(
    Object.hasOwn(upsertedRows[0]!.source_ids as Record<string, unknown>, '__proto__'),
    false
  );
});

test('ShopeeIngestionPipeline constructor isolates non-plain config and revoked Proxy', () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SECRET_KEY;
  try {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
    assert.throws(
      () => new ShopeeIngestionPipeline(makeRevokedProxy({}) as never),
      /Missing SUPABASE_URL/
    );
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SECRET_KEY = prevKey;
  }
});

test('publish-masters isolates revoked Proxies across all exported guards', async () => {
  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy<string[]>([]);

  assert.throws(() => parsePublishMastersArgs(revokedArr), /CLI arguments must be an array/);
  assert.equal(isCrawledPublishArgs(revokedObj as never), false);
  assert.deepEqual(publishBlockers(revokedObj as never, {} as FlagshipDeviceSeed, 'cat-1'), [
    'master row must be a plain object',
  ]);
  assert.deepEqual(crawledPublishBlockers(revokedObj as never, { categorySlug: 'tvs' }), [
    'master row must be a plain object',
  ]);
  assert.deepEqual(crawledPublishBlockers({} as CrawledMasterRow, revokedObj as never), [
    'publish context must be a plain object',
  ]);
  await assert.rejects(
    runCrawledPublish({} as RateSupabaseClient, revokedObj as never),
    /CrawledPublishOptions must be a plain object/
  );
  await assert.rejects(
    runPublishMastersCli(revokedArr, revokedObj as never),
    /CLI arguments must be an array/
  );
});

test('publish-masters sparse arrays never probe holes (deterministic Proxy hole-watch)', () => {
  // 1. parsePublishMastersArgs
  const { array: sparseArgv, probedHoles: argvHoles } = makeHoleWatchSparseArray<string>(5_000, [
    [0, '--crawled'],
    [4_999, '--category'],
  ]);
  assert.throws(() => parsePublishMastersArgs(sparseArgv), /sparse holes/);
  assert.deepEqual(argvHoles, []);

  // 2. publishBlockers row.images
  const { array: sparseRowImgs, probedHoles: rowImgHoles } = makeHoleWatchSparseArray<string>(50, [
    [0, 'https://cdn.rate.vn/devices/sample.jpg'],
    [49, 'https://cdn.rate.vn/devices/sample-2.jpg'],
  ]);
  const seed: FlagshipDeviceSeed = {
    model_key: 'apple:iphone-16:128gb',
    slug: 'iphone-16-128gb',
    name: 'iPhone 16 128GB',
    brand: 'Apple',
    categorySlug: 'smartphones',
    images: ['https://cdn.rate.vn/devices/sample.jpg'],
    specifications: makeValidSpecs(),
  } as unknown as FlagshipDeviceSeed;
  const seedProblems = publishBlockers(
    {
      id: 'm-1',
      model_key: seed.model_key,
      slug: seed.slug,
      status: 'draft',
      category_id: 'cat-phone',
      images: sparseRowImgs,
      thumbnail: seed.images[0],
      specifications: makeValidSpecs(),
    },
    seed,
    'cat-phone'
  );
  assert.ok(seedProblems.some(p => p.includes('images')));
  assert.deepEqual(rowImgHoles, []);

  // 3. crawledPublishBlockers listings + images
  const { array: sparseListings, probedHoles: listingHoles } = makeHoleWatchSparseArray<
    Record<string, unknown>
  >(10_000, [
    [0, { origin: 'crawl', price_current: 15_000_000, currency: 'VND', availability: 'in_stock' }],
  ]);
  const { array: sparseCrawledImgs, probedHoles: crawledImgHoles } =
    makeHoleWatchSparseArray<string>(50, [[0, 'https://cdn.rate.vn/tvs/a.jpg']]);
  const row: CrawledMasterRow = {
    id: 'm-tv-1',
    model_key: 'lg:oled55c4:55inch',
    slug: 'lg-oled55c4-55inch',
    name: 'LG OLED 55 C4',
    brand: 'LG',
    status: 'draft',
    category_id: 'cat-tv',
    entity_type: 'product',
    images: sparseCrawledImgs,
    thumbnail: 'https://cdn.rate.vn/tvs/a.jpg',
    specifications: makeValidSpecs(),
  };
  const ctx: CrawledPublishContext = {
    categorySlug: 'tvs',
    listings: sparseListings as never,
  };
  const crawledProblems = crawledPublishBlockers(row, ctx);
  assert.deepEqual(listingHoles, []);
  assert.deepEqual(crawledImgHoles, []);
  assert.ok(
    crawledProblems.some(p => p.includes('images must contain only valid HTTP/HTTPS URLs'))
  );
});

test('publish-masters rejects lone surrogates, credential URLs, and handles -0/NaN/Infinity safely', () => {
  assert.throws(
    () => parsePublishMastersArgs(['--only', 'apple:iphone-16\uD800:128gb']),
    /invalid characters/
  );

  const row: CrawledMasterRow = {
    id: 'm-tv-2',
    model_key: 'lg:oled55c4\uD800:55inch',
    slug: 'lg-oled55c4-55inch',
    name: 'LG\uDC00 TV',
    brand: 'LG\uD800',
    status: 'draft',
    category_id: 'cat-tv',
    entity_type: 'product',
    images: ['https://user:pass@cdn.rate.vn/tvs/a.jpg', 'https://cdn.rate.vn/bad-\uD800.jpg'],
    thumbnail: 'https://user:pass@cdn.rate.vn/tvs/a.jpg',
    specifications: makeValidSpecs(),
  };
  const problems = crawledPublishBlockers(row, {
    categorySlug: 'tvs',
    activeListingCount: Number.NaN,
    listings: [
      { origin: 'crawl', price_current: -0, currency: 'VND', availability: 'in_stock' },
      { origin: 'crawl', price_current: Number.POSITIVE_INFINITY, currency: 'VND' },
    ],
  });
  assert.ok(problems.includes('missing model_key'));
  assert.ok(problems.includes('missing name'));
  assert.ok(problems.includes('missing brand'));
  assert.ok(problems.includes('missing or invalid HTTP/HTTPS thumbnail'));
  assert.ok(problems.includes('images must contain only valid HTTP/HTTPS URLs'));
  // Price never gates, so the -0 / Infinity crawl listings count as a crawled listing.
  assert.ok(!problems.some(p => p.includes('crawled (origin="crawl")')));
});
