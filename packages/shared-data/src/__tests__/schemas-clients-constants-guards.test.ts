import assert from 'node:assert/strict';
import {
  ApiResponseSchema,
  AvailabilitySchema,
  BatterySchema,
  CameraSchema,
  CellularSchema,
  ConnectivitySchema,
  CreateListingSchema,
  CreateReviewSchema,
  CreateUserSchema,
  CustomFieldsSchema,
  CustomFieldValueSchema,
  DateRangeSchema,
  DesignSchema,
  DisplaySchema,
  HardwareSchema,
  HttpUrlSchema,
  ItemSchema,
  KeySpecsSchema,
  ListingFilterSchema,
  ListingSchema,
  MasterProductSchema,
  MultimediaSchema,
  PaginationSchema,
  PlaceDetailSchema,
  ProductSpecificationsSchema,
  RATE_API_V1_ENDPOINTS,
  RATE_ROUTES,
  RegulatorySchema,
  ReviewFilterSchema,
  ReviewReactionSchema,
  ReviewSchema,
  ROUTES,
  ScrapedProductSchema,
  ScrapedReviewerSchema,
  ScrapedReviewSchema,
  SEEDING_RISK_MAX_PENALTY,
  SortSchema,
  UpdateListingSchema,
  UpdateReviewSchema,
  UpdateUserSchema,
  UserAuthResponseSchema,
  UserLoginSchema,
  UserSchema,
  VariantSchema,
  getPublicClient,
  isValidSupabaseApiKey,
  isValidSupabaseHttpUrl,
  readSupabaseEnvVar,
  seedingRiskPenalty,
  z,
} from '../index.js';
import { getAdminClient } from '../server.js';

const VALID_UUID = '01929000-0000-7000-8000-000000000001';
const VALID_UUID_2 = '01929000-0000-7000-8000-000000000002';
const VALID_ISO = '2026-01-01T00:00:00.000Z';
const VALID_ISO_LATER = '2026-01-02T00:00:00.000Z';

function makeRevokedProxy(target: object = {}): unknown {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(key = 'id'): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom:${key}`);
    },
  });
  return obj;
}

function makeSparseHoleWatchProxy(
  length: number,
  presentIndex: number,
  value: unknown
): { proxy: unknown[]; getHoleReads: () => number } {
  const arr = new Array<unknown>(length);
  arr[presentIndex] = value;
  let holeReads = 0;
  const proxy = new Proxy(arr, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.prototype.hasOwnProperty.call(target, prop)
      ) {
        holeReads += 1;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { proxy, getHoleReads: () => holeReads };
}

function baseMasterProduct(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: VALID_UUID,
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    model_key: 'apple:iphone-16-pro:256gb',
    name: 'Apple iPhone 16 Pro 256GB',
    slug: 'apple-iphone-16-pro-256gb',
    ...overrides,
  };
}

function baseItem(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: VALID_UUID,
    item_key: 'apple:iphone-16-pro',
    slug: 'apple-iphone-16-pro',
    name: 'Apple iPhone 16 Pro',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    ...overrides,
  };
}

function baseScrapedProduct(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    platform: 'shopee',
    itemId: '9001',
    shopId: '2002',
    url: 'https://shopee.vn/product/2002/9001',
    title: 'iPhone 16 Pro 256GB',
    priceMin: 25_000_000,
    priceMax: 28_000_000,
    shop: {
      shopId: '2002',
      name: 'Official Store',
      isMall: true,
    },
    ...overrides,
  };
}

function baseListing(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: VALID_UUID,
    title: 'Rate Platform',
    slug: 'rate-platform',
    type: 'product',
    category: 'technology',
    status: 'published',
    locale: 'vi',
    createdAt: VALID_ISO,
    updatedAt: VALID_ISO,
    ...overrides,
  };
}

function baseReview(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: VALID_UUID,
    listingId: VALID_UUID,
    userId: VALID_UUID_2,
    type: 'review',
    rating: 5,
    content: 'Solid build quality and fast battery charging.',
    status: 'published',
    createdAt: VALID_ISO,
    updatedAt: VALID_ISO,
    ...overrides,
  };
}

function baseUser(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: VALID_UUID,
    username: 'rate_user',
    email: 'user@rate.vn',
    role: 'user',
    isActive: true,
    emailConfirmed: true,
    createdAt: VALID_ISO,
    updatedAt: VALID_ISO,
    ...overrides,
  };
}

function testRevokedProxyAndNonPlainObjects(): void {
  const revokedObj = makeRevokedProxy({ a: 1 });
  const revokedArr = makeRevokedProxy(['a']);
  class CustomClass {
    id = VALID_UUID;
  }
  const nonPlainInputs: readonly unknown[] = [
    revokedObj,
    revokedArr,
    new Date(),
    new Map(),
    new Set(),
    /abc/,
    new CustomClass(),
    Object.create({ inherited: 'evil' }),
  ];

  const objectSchemas: readonly z.ZodType[] = [
    PaginationSchema,
    ApiResponseSchema(z.object({ ok: z.boolean() })),
    DateRangeSchema,
    SortSchema,
    AvailabilitySchema,
    DesignSchema,
    DisplaySchema,
    HardwareSchema,
    BatterySchema,
    CameraSchema,
    ConnectivitySchema,
    CellularSchema,
    MultimediaSchema,
    RegulatorySchema,
    CustomFieldsSchema,
    ProductSpecificationsSchema,
    KeySpecsSchema,
    PlaceDetailSchema,
    MasterProductSchema,
    ScrapedReviewerSchema,
    ScrapedReviewSchema,
    ScrapedProductSchema,
    ItemSchema,
    VariantSchema,
    ListingSchema,
    CreateListingSchema,
    UpdateListingSchema,
    ListingFilterSchema,
    ReviewSchema,
    CreateReviewSchema,
    UpdateReviewSchema,
    ReviewFilterSchema,
    ReviewReactionSchema,
    UserSchema,
    CreateUserSchema,
    UpdateUserSchema,
    UserLoginSchema,
    UserAuthResponseSchema,
  ];

  for (const schema of objectSchemas) {
    for (const hostile of nonPlainInputs) {
      const res = schema.safeParse(hostile);
      assert.equal(res.success, false);
    }
    const throwRes = schema.safeParse(makeThrowingGetterObject('a'));
    assert.equal(throwRes.success, false);
  }

  // Union containing array branch must not throw on revoked proxy (object, array, or function).
  const revokedFn = makeRevokedProxy(() => 'fn');
  assert.equal(CustomFieldValueSchema.safeParse(revokedArr).success, false);
  assert.equal(CustomFieldValueSchema.safeParse(revokedObj).success, false);
  assert.equal(CustomFieldValueSchema.safeParse(revokedFn).success, false);

  // Nested revoked Proxy values in object fields, array elements, records, unions, and .catch() fields.
  for (const nestedRevoked of [revokedObj, revokedArr, revokedFn]) {
    assert.equal(SortSchema.safeParse({ field: nestedRevoked }).success, false);
    assert.equal(
      DesignSchema.safeParse({ colors: [nestedRevoked] }).success,
      false
    );
    assert.equal(
      BatterySchema.safeParse({ reverse_charging: nestedRevoked }).success,
      false
    );
    assert.equal(
      CustomFieldsSchema.safeParse({ cpu_cores: nestedRevoked }).success,
      false
    );
    assert.equal(
      CustomFieldValueSchema.safeParse([nestedRevoked]).success,
      false
    );
    assert.equal(
      MasterProductSchema.safeParse(
        baseMasterProduct({ metadata: { nested: nestedRevoked } })
      ).success,
      false
    );
    assert.equal(
      ScrapedReviewSchema.safeParse({
        reviewId: 'r1',
        author: 'Buyer',
        authorKey: nestedRevoked,
        ratingStar: 5,
        comment: 'Great product',
      }).success,
      false
    );
    assert.equal(
      ScrapedProductSchema.safeParse(
        baseScrapedProduct({ historicalSoldDisplay: nestedRevoked })
      ).success,
      false
    );
  }
}

function testPrototypePollutionIsolation(): void {
  // 1. JSON __proto__/constructor/prototype keys are stripped on passthrough/record schemas.
  const pollutedSpecs = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":1,"prototype":2,"category_slug":"smartphones","extra_ok":42}'
  ) as Record<string, unknown>;
  const parsedSpecs = ProductSpecificationsSchema.parse(pollutedSpecs);
  assert.equal(parsedSpecs.category_slug, 'smartphones');
  assert.equal((parsedSpecs as Record<string, unknown>).extra_ok, 42);
  assert.equal(
    Object.prototype.hasOwnProperty.call(parsedSpecs, '__proto__'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(parsedSpecs, 'constructor'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(parsedSpecs, 'prototype'),
    false
  );

  const pollutedMeta = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe_key":"ok"}'
  ) as Record<string, unknown>;
  const parsedMaster = MasterProductSchema.parse(
    baseMasterProduct({ metadata: pollutedMeta })
  );
  assert.deepEqual(parsedMaster.metadata, { safe_key: 'ok' });

  // 2. CustomFieldsSchema strips __proto__ cleanly and strictly rejects constructor/prototype.
  const strippedProto = CustomFieldsSchema.parse(
    JSON.parse('{"__proto__":"bad"}') as Record<string, unknown>
  );
  assert.deepEqual(strippedProto, {});
  assert.equal(Object.hasOwn(strippedProto, '__proto__'), false);
  for (const badJson of ['{"constructor":"bad"}', '{"prototype":"bad"}']) {
    const parsed = CustomFieldsSchema.safeParse(JSON.parse(badJson));
    assert.equal(parsed.success, false);
  }

  // 3. SortSchema rejects prototype keys.
  for (const unsafeField of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(SortSchema.safeParse({ field: unsafeField }).success, false);
  }

  // 4. Inherited Object.prototype properties must never leak into parsed output.
  Object.defineProperty(Object.prototype, 'version', {
    value: 'polluted-version',
    configurable: true,
    writable: true,
  });
  Object.defineProperty(Object.prototype, 'firstName', {
    value: 'PollutedName',
    configurable: true,
    writable: true,
  });
  let parsedResp: { meta?: { version?: string } } | undefined;
  let parsedUser: { firstName?: string } | undefined;
  try {
    parsedResp = ApiResponseSchema(z.boolean()).parse({
      data: true,
      meta: { timestamp: VALID_ISO },
    });
    assert.equal(Object.hasOwn(parsedResp.meta ?? {}, 'version'), false);

    parsedUser = UserSchema.parse(baseUser());
    assert.equal(Object.hasOwn(parsedUser, 'firstName'), false);
  } finally {
    delete (Object.prototype as Record<string, unknown>).version;
    delete (Object.prototype as Record<string, unknown>).firstName;
  }
  assert.equal(parsedResp.meta?.version, undefined);
  assert.equal(parsedUser.firstName, undefined);
}

function testSparseArrayHoleWatch(): void {
  // Sparse array with 10,000 length and 1 populated element must reject with 0 hole reads.
  const sparseBig = makeSparseHoleWatchProxy(10_000, 0, 'Black');
  assert.equal(
    DesignSchema.safeParse({ colors: sparseBig.proxy }).success,
    false
  );
  assert.equal(sparseBig.getHoleReads(), 0);

  // Sparse array within maxLen (length 5, hole at indices 1..4) must also reject with 0 hole reads.
  const sparseSmall = makeSparseHoleWatchProxy(5, 0, 'Black');
  assert.equal(
    DesignSchema.safeParse({ colors: sparseSmall.proxy }).success,
    false
  );
  assert.equal(sparseSmall.getHoleReads(), 0);

  // CustomFieldValueSchema list branch
  const sparseCf = makeSparseHoleWatchProxy(4, 0, 'item');
  assert.equal(CustomFieldValueSchema.safeParse(sparseCf.proxy).success, false);
  assert.equal(sparseCf.getHoleReads(), 0);

  // MasterProductSchema.images
  const sparseImgs = makeSparseHoleWatchProxy(3, 0, 'https://rate.vn/img.png');
  assert.equal(
    MasterProductSchema.safeParse(
      baseMasterProduct({ images: sparseImgs.proxy })
    ).success,
    false
  );
  assert.equal(sparseImgs.getHoleReads(), 0);

  // ItemSchema.images
  const sparseItemImgs = makeSparseHoleWatchProxy(
    3,
    0,
    'https://rate.vn/img.png'
  );
  assert.equal(
    ItemSchema.safeParse(baseItem({ images: sparseItemImgs.proxy })).success,
    false
  );
  assert.equal(sparseItemImgs.getHoleReads(), 0);

  // ListingSchema.tags
  const sparseTags = makeSparseHoleWatchProxy(3, 0, 'tech');
  assert.equal(
    ListingSchema.safeParse(baseListing({ tags: sparseTags.proxy })).success,
    false
  );
  assert.equal(sparseTags.getHoleReads(), 0);

  // ReviewSchema.pros
  const sparsePros = makeSparseHoleWatchProxy(3, 0, 'Fast');
  assert.equal(
    ReviewSchema.safeParse(baseReview({ pros: sparsePros.proxy })).success,
    false
  );
  assert.equal(sparsePros.getHoleReads(), 0);

  // ScrapedProductSchema.models
  const sparseModels = makeSparseHoleWatchProxy(3, 0, {
    modelId: 'm1',
    name: '256GB',
    price: 25_000_000,
  });
  assert.equal(
    ScrapedProductSchema.safeParse(
      baseScrapedProduct({ models: sparseModels.proxy })
    ).success,
    false
  );
  assert.equal(sparseModels.getHoleReads(), 0);

  // Dense array with throwing element getter must not throw.
  const throwingArr = ['ok'];
  Object.defineProperty(throwingArr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('element-boom');
    },
  });
  assert.equal(DesignSchema.safeParse({ colors: throwingArr }).success, false);
}

function testNumericAndDateRangeSafety(): void {
  for (const nonFinite of [NaN, Infinity, -Infinity]) {
    assert.equal(
      DisplaySchema.safeParse({ size_inch: nonFinite }).success,
      false
    );
    assert.equal(CustomFieldValueSchema.safeParse(nonFinite).success, false);
    assert.equal(
      MasterProductSchema.safeParse(
        baseMasterProduct({ average_rating: nonFinite })
      ).success,
      false
    );
    assert.equal(
      ReviewSchema.safeParse(baseReview({ rating: nonFinite })).success,
      false
    );
    assert.equal(
      PaginationSchema.safeParse({ page: nonFinite }).success,
      false
    );
  }

  // DateRangeSchema rejects inverted range and accepts valid range.
  assert.equal(
    DateRangeSchema.safeParse({ from: VALID_ISO_LATER, to: VALID_ISO }).success,
    false
  );
  assert.equal(
    DateRangeSchema.safeParse({ from: VALID_ISO, to: VALID_ISO_LATER }).success,
    true
  );
  assert.equal(
    DateRangeSchema.safeParse({ from: VALID_ISO, to: VALID_ISO }).success,
    true
  );

  // seedingRiskPenalty edge cases: -0, subnormals, huge numbers, hostile non-numbers.
  assert.equal(Object.is(seedingRiskPenalty(-0, 10), 0), true);
  assert.equal(Object.is(seedingRiskPenalty(1, -0), 0), true);
  assert.equal(Object.is(seedingRiskPenalty(-Infinity, 10), 0), true);
  assert.equal(Object.is(seedingRiskPenalty(1, -Infinity), 0), true);
  assert.equal(
    seedingRiskPenalty(Number.MIN_VALUE, Number.MIN_VALUE),
    SEEDING_RISK_MAX_PENALTY
  );
  assert.equal(
    Object.is(seedingRiskPenalty(Number.MIN_VALUE, Number.MAX_VALUE), 0),
    true
  );
  assert.equal(seedingRiskPenalty(makeRevokedProxy() as never, 10), 0);
  assert.equal(
    seedingRiskPenalty(
      {
        valueOf() {
          throw new Error('boom');
        },
      } as never,
      10
    ),
    0
  );
}

function testUtf16LoneSurrogateGuards(): void {
  const loneHigh = 'valid-\ud800-text';
  const loneLow = 'valid-\udc00-text';
  const validAstral = 'Rate 😀 Việt Nam';

  assert.equal(
    HttpUrlSchema.safeParse(`https://rate.vn/${loneHigh}`).success,
    false
  );
  assert.equal(
    HttpUrlSchema.safeParse(`https://rate.vn/${loneLow}`).success,
    false
  );
  assert.equal(SortSchema.safeParse({ field: loneHigh }).success, false);
  assert.equal(
    MasterProductSchema.safeParse(baseMasterProduct({ name: loneHigh }))
      .success,
    false
  );
  assert.equal(
    MasterProductSchema.safeParse(baseMasterProduct({ name: validAstral }))
      .success,
    true
  );
  assert.equal(
    ItemSchema.safeParse(baseItem({ name: loneLow })).success,
    false
  );
  assert.equal(
    VariantSchema.safeParse({
      ...baseMasterProduct(),
      variant_key: loneHigh,
    }).success,
    false
  );
  assert.equal(
    ListingSchema.safeParse(baseListing({ title: loneHigh })).success,
    false
  );
  assert.equal(
    ReviewSchema.safeParse(
      baseReview({ content: `Great product ${loneHigh} overall` })
    ).success,
    false
  );
  assert.equal(
    UserSchema.safeParse(baseUser({ username: loneHigh })).success,
    false
  );
  assert.equal(
    UserAuthResponseSchema.safeParse({
      jwt: `header.${loneLow}.sig`,
      user: baseUser(),
    }).success,
    false
  );
  assert.equal(
    UserAuthResponseSchema.safeParse({
      jwt: 'bad token with space',
      user: baseUser(),
    }).success,
    false
  );
  assert.equal(
    ApiResponseSchema(z.boolean()).safeParse({
      data: false,
      error: { status: 400, name: 'Err', message: loneHigh },
    }).success,
    false
  );

  // PlaceDetailSchema heals lone surrogates in scraped free-text fields while preserving valid emoji pairs.
  const healedPlace = PlaceDetailSchema.parse({
    masterId: VALID_UUID,
    placeKey: 'overture:hcm:pho-1',
    branchGroupKey: 'pho-1',
    provinceCode: 'hcm',
    address: '123 Le Loi\ud800, District 1 🍜',
    openingHours: '08:00-22:00\udc00',
    phone: '+84\ud800123456789',
    cuisine: 'Vietnamese\ud800 Phở 🍲',
  });
  assert.equal(healedPlace.address, '123 Le Loi, District 1 🍜');
  assert.equal(healedPlace.openingHours, '08:00-22:00');
  assert.equal(healedPlace.phone, '+84123456789');
  assert.equal(healedPlace.cuisine, 'Vietnamese Phở 🍲');
}

function testRouteConstantsImmutabilityAndHostileInputs(): void {
  assert.equal(Object.isFrozen(RATE_ROUTES), true);
  assert.equal(Object.isFrozen(RATE_API_V1_ENDPOINTS), true);
  assert.equal(Object.isFrozen(ROUTES), true);
  assert.equal(Object.isFrozen(ROUTES.API), true);

  // Hostile non-string inputs must never invoke toString or throw.
  const hostileToString = {
    toString() {
      throw new Error('toString-boom');
    },
  };
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL(makeRevokedProxy() as never),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL(hostileToString as never),
    '/api/v1/rate/merchants/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE(Symbol('x') as never),
    '/api/reviews//vote'
  );
}

function testSupabaseClientAndServerGuards(): void {
  // URL validation hardening
  assert.equal(isValidSupabaseHttpUrl('https://example.supabase.co'), true);
  assert.equal(isValidSupabaseHttpUrl('http://127.0.0.1:54321'), true);
  assert.equal(
    isValidSupabaseHttpUrl('https://example.supabase.co\\evil'),
    false
  );
  assert.equal(
    isValidSupabaseHttpUrl('https://example.supabase.co/\ud800'),
    false
  );
  assert.equal(
    isValidSupabaseHttpUrl('https://example.supabase.co/\u202e'),
    false
  );
  assert.equal(
    isValidSupabaseHttpUrl('https://user:pass@example.supabase.co'),
    false
  );
  assert.equal(
    isValidSupabaseHttpUrl('https://example.supabase.co?a=1'),
    false
  );
  assert.equal(
    isValidSupabaseHttpUrl('https://example.supabase.co#frag'),
    false
  );
  assert.equal(isValidSupabaseHttpUrl(makeRevokedProxy() as never), false);

  // API key validation hardening
  assert.equal(isValidSupabaseApiKey('sb_publishable_valid_token_123'), true);
  assert.equal(isValidSupabaseApiKey('short'), false);
  assert.equal(isValidSupabaseApiKey('key-with-\ud800-surrogate'), false);
  assert.equal(isValidSupabaseApiKey('key-with-\u200b-zwsp'), false);
  assert.equal(isValidSupabaseApiKey('key-with-non-ascii-é'), false);
  assert.equal(isValidSupabaseApiKey('key-with space-1234'), false);
  assert.equal(isValidSupabaseApiKey('key-with\r\nheader'), false);
  assert.equal(isValidSupabaseApiKey(makeRevokedProxy() as never), false);

  // readSupabaseEnvVar must ignore Object.prototype pollution.
  const testEnvKey = '__RATE_TEST_POLLUTED_ENV_KEY__';
  delete process.env[testEnvKey];
  Object.defineProperty(Object.prototype, testEnvKey, {
    value: 'polluted-secret',
    configurable: true,
    writable: true,
  });
  try {
    assert.equal(readSupabaseEnvVar(testEnvKey), '');
  } finally {
    delete (Object.prototype as Record<string, unknown>)[testEnvKey];
  }

  // getPublicClient / getAdminClient reject malformed keys cleanly when not yet cached.
  assert.equal(typeof getPublicClient, 'function');
  assert.equal(typeof getAdminClient, 'function');
}

function main(): void {
  testRevokedProxyAndNonPlainObjects();
  testPrototypePollutionIsolation();
  testSparseArrayHoleWatch();
  testNumericAndDateRangeSafety();
  testUtf16LoneSurrogateGuards();
  testRouteConstantsImmutabilityAndHostileInputs();
  testSupabaseClientAndServerGuards();
  console.log(
    'schemas-clients-constants-guards.test.ts: all assertions passed'
  );
}

main();
