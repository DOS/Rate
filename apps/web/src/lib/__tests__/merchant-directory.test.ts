import assert from 'node:assert/strict';
import {
  DEFAULT_MERCHANT_DIRECTORY_FILTERS,
  MERCHANT_INITIAL_SSR_SIZE,
  MERCHANT_PAGE_SIZE,
  MULTI_SELLER_MARKETPLACE_PLATFORMS,
  filterMerchantDirectory,
  getPopulatedMarketplacePlatforms,
  isMultiSellerMarketplace,
  merchantDirectoryFilterParams,
  pageMerchantDirectory,
  parseMerchantDirectoryFilters,
  summarizeMerchantDirectory,
  type MerchantDirectoryFilters,
} from '../merchant-directory';
import type { MerchantSummary } from '../rate-domain';

function makeNullProtoRecord(
  entries: Record<string, unknown>
): Record<string, unknown> {
  const obj = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(entries)) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return obj;
}

function makeNullProtoMerchant(
  overrides: Record<string, unknown> = {}
): MerchantSummary {
  const base: Record<string, unknown> = {
    id: 'm-1',
    platform: 'shopee',
    platform_shop_id: 'shop-1',
    name: 'Alpha Shop',
    slug: 'alpha-shop',
    url: null,
    is_official: false,
    rating_star: 4.8,
    follower_count: 100,
    dosafe_risk_score: 5,
    review_risk_score: 10,
    risk_score: 10,
    trust_score: 90,
    product_count: 20,
    min_price: null,
    max_price: null,
    review_risk_breakdown: makeNullProtoRecord({ total_reviews: 15 }),
    updated_at: null,
  };
  return makeNullProtoRecord({
    ...base,
    ...overrides,
  }) as unknown as MerchantSummary;
}

function main() {
  // 1. parseMerchantDirectoryFilters handles non-function getters and rejects unsafe platforms.
  assert.deepEqual(
    parseMerchantDirectoryFilters(
      'not-a-fn' as unknown as (key: string) => string | null
    ),
    DEFAULT_MERCHANT_DIRECTORY_FILTERS
  );
  const parsed = parseMerchantDirectoryFilters((key) => {
    const map: Record<string, string> = {
      q: '  Apple\u0000  Store  ',
      platform: 'TIKI',
      official: '1',
      risk: 'SAFE',
      seeding: 'LOW',
      sort: 'PRODUCTS_DESC',
    };
    return map[key] ?? null;
  });
  assert.deepEqual(parsed, {
    query: 'Apple Store',
    platform: 'tiki',
    officialOnly: true,
    riskTier: 'safe',
    seedingTier: 'low',
    sortBy: 'products_desc',
  });
  assert.equal(
    parseMerchantDirectoryFilters((k) =>
      k === 'platform' ? '__proto__' : null
    ).platform,
    'all'
  );

  // 2. merchantDirectoryFilterParams ignores arrays, primitives, and prototype-inherited fields.
  const arrayWithFilterProps = Object.assign([], {
    query: 'tiki',
    platform: 'shopee',
    officialOnly: true,
    riskTier: 'safe',
    seedingTier: 'low',
    sortBy: 'products_desc',
  }) as unknown as MerchantDirectoryFilters;
  assert.equal(
    merchantDirectoryFilterParams(arrayWithFilterProps).toString(),
    ''
  );
  assert.equal(
    merchantDirectoryFilterParams(
      null as unknown as MerchantDirectoryFilters
    ).toString(),
    ''
  );
  assert.equal(
    merchantDirectoryFilterParams(
      'shopee' as unknown as MerchantDirectoryFilters
    ).toString(),
    ''
  );

  const inheritedFilters = Object.create({
    query: 'tiki',
    platform: 'shopee',
    officialOnly: true,
    riskTier: 'safe',
    seedingTier: 'low',
    sortBy: 'products_desc',
  }) as MerchantDirectoryFilters;
  assert.equal(merchantDirectoryFilterParams(inheritedFilters).toString(), '');

  const nullProtoFilters = makeNullProtoRecord({
    query: '  Anker\u0007   Mall  ',
    platform: 'SHOPEE',
    officialOnly: true,
    riskTier: 'safe',
    seedingTier: 'low',
    sortBy: 'followers_desc',
  }) as unknown as MerchantDirectoryFilters;
  const serialized = merchantDirectoryFilterParams(nullProtoFilters);
  assert.equal(serialized.get('q'), 'Anker Mall');
  assert.equal(serialized.get('platform'), 'shopee');
  assert.equal(serialized.get('official'), 'true');
  assert.equal(serialized.get('risk'), 'safe');
  assert.equal(serialized.get('seeding'), 'low');
  assert.equal(serialized.get('sort'), 'followers_desc');

  // 3. summarizeMerchantDirectory ignores array entries and inherited merchant fields.
  const arrayMerchant = Object.assign([], {
    id: 'arr',
    platform: 'shopee',
    is_official: true,
    trust_score: 95,
  }) as unknown as MerchantSummary;
  const inheritedMerchant = Object.create({
    id: 'proto',
    platform: 'tiki',
    is_official: true,
    trust_score: 95,
  }) as MerchantSummary;
  const nullProtoOfficial = makeNullProtoMerchant({
    id: 'np-1',
    platform: 'shopee',
    is_official: 1,
    trust_score: 88,
  });
  const nullProtoUnscored = makeNullProtoMerchant({
    id: 'np-2',
    platform: 'lazada',
    is_official: 'TRUE',
    trust_score: null,
  });
  const nullProtoUnsafePlatform = makeNullProtoMerchant({
    id: 'np-3',
    platform: 'constructor',
    is_official: false,
    trust_score: 60,
  });

  const summary = summarizeMerchantDirectory([
    arrayMerchant,
    null as unknown as MerchantSummary,
    'bad' as unknown as MerchantSummary,
    inheritedMerchant,
    nullProtoOfficial,
    nullProtoUnscored,
    nullProtoUnsafePlatform,
  ]);
  assert.equal(summary.total, 4);
  assert.equal(summary.official, 2);
  assert.equal(summary.safe, 1);
  assert.equal(summary.avgTrust, 74);
  assert.deepEqual(summary.platformCounts, { shopee: 1, lazada: 1 });
  assert.equal(Object.hasOwn(summary.platformCounts, 'constructor'), false);
  assert.equal(Object.hasOwn(summary.platformCounts, 'tiki'), false);

  assert.deepEqual(
    summarizeMerchantDirectory('not-an-array' as unknown as MerchantSummary[]),
    {
      total: 0,
      official: 0,
      safe: 0,
      avgTrust: null,
      platformCounts: {},
    }
  );

  // 4. filterMerchantDirectory ignores array entries and prototype-inherited filter/merchant properties.
  const shopA = makeNullProtoMerchant({
    id: 'a',
    platform: 'shopee',
    platform_shop_id: 'shop-a',
    name: 'Anker Official',
    slug: 'anker-official',
    is_official: true,
    trust_score: 92,
    review_risk_score: 8,
    product_count: 50,
    follower_count: 5_000,
    review_risk_breakdown: makeNullProtoRecord({ total_reviews: 25 }),
  });
  const shopB = makeNullProtoMerchant({
    id: 'b',
    platform: 'lazada',
    platform_shop_id: 'shop-b',
    name: 'Beta Flagship',
    slug: 'beta-flagship',
    is_official: false,
    trust_score: 70,
    review_risk_score: 25,
    product_count: 120,
    follower_count: 9_000,
    review_risk_breakdown: makeNullProtoRecord({ total_reviews: 40 }),
  });
  const shopCNoReviews = makeNullProtoMerchant({
    id: 'c',
    platform: 'tiki',
    platform_shop_id: 'shop-c',
    name: 'Gamma Store',
    slug: 'gamma-store',
    is_official: false,
    trust_score: 50,
    review_risk_score: 2,
    product_count: 10,
    follower_count: 200,
    // Inherited total_reviews=50 must be ignored; only own property counts.
    review_risk_breakdown: Object.create({ total_reviews: 50 }),
  });
  const shopDZeroReviews = makeNullProtoMerchant({
    id: 'd',
    platform: 'shopee',
    platform_shop_id: 'shop-d',
    name: 'Delta Store',
    slug: 'delta-store',
    is_official: false,
    trust_score: 85,
    review_risk_score: 3,
    product_count: 5,
    follower_count: 100,
    review_risk_breakdown: makeNullProtoRecord({ total_reviews: 0 }),
  });
  const inheritedRichMerchant = Object.create({
    id: 'inherited-rich',
    platform: 'shopee',
    platform_shop_id: 'anker-inherited',
    name: 'Anker Inherited',
    slug: 'anker-inherited',
    is_official: true,
    trust_score: 99,
    review_risk_score: 1,
    product_count: 999,
    follower_count: 999_999,
    review_risk_breakdown: { total_reviews: 500 },
  }) as MerchantSummary;
  Object.defineProperty(inheritedRichMerchant, 'id', {
    value: 'inherited-rich',
    enumerable: true,
  });

  // Array-shaped filters and inherited filters fall back to defaults (return all non-array records, trust_desc).
  const withInheritedFilter = filterMerchantDirectory(
    [arrayMerchant, shopCNoReviews, shopB, shopA, inheritedRichMerchant],
    inheritedFilters
  );
  assert.deepEqual(
    withInheritedFilter.map((m) => (m as unknown as { id: string }).id),
    ['a', 'b', 'c', 'inherited-rich']
  );

  // Filtering by query, platform, officialOnly, riskTier, seedingTier with Object.create(null) filters
  // excludes inheritedRichMerchant because its matching fields are on the prototype.
  const filteredOfficialShopee = filterMerchantDirectory(
    [arrayMerchant, shopA, shopB, shopCNoReviews, inheritedRichMerchant],
    makeNullProtoRecord({
      query: 'Anker',
      platform: 'shopee',
      officialOnly: true,
      riskTier: 'safe',
      seedingTier: 'low',
      sortBy: 'trust_desc',
    }) as unknown as MerchantDirectoryFilters
  );
  assert.deepEqual(
    filteredOfficialShopee.map((m) => (m as unknown as { id: string }).id),
    ['a']
  );

  // Inherited total_reviews: 0 on an object prototype cannot suppress a store, while
  // own total_reviews: 0 on Object.create(null) keeps shopDZeroReviews out of seedingTier='low'.
  const inheritedZeroBreakdown = makeNullProtoMerchant({
    id: 'e',
    platform: 'shopee',
    trust_score: 82,
    review_risk_score: 5,
    review_risk_breakdown: Object.create({ total_reviews: 0 }),
  });
  const arrayBreakdown = makeNullProtoMerchant({
    id: 'f',
    platform: 'shopee',
    trust_score: 81,
    review_risk_score: 6,
    review_risk_breakdown: Object.assign([], { total_reviews: 0 }),
  });
  const lowSeeding = filterMerchantDirectory(
    [shopA, shopDZeroReviews, inheritedZeroBreakdown, arrayBreakdown],
    makeNullProtoRecord({
      ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
      seedingTier: 'low',
      sortBy: 'seeding_asc',
    }) as unknown as MerchantDirectoryFilters
  );
  assert.deepEqual(
    lowSeeding.map((m) => (m as unknown as { id: string }).id),
    ['e', 'f', 'a']
  );

  // Sorting modes work accurately on Object.create(null) merchants and ignore inherited sort keys.
  assert.deepEqual(
    filterMerchantDirectory(
      [shopA, shopB, shopCNoReviews, inheritedRichMerchant],
      makeNullProtoRecord({
        ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        sortBy: 'products_desc',
      }) as unknown as MerchantDirectoryFilters
    ).map((m) => (m as unknown as { id: string }).id),
    ['b', 'a', 'c', 'inherited-rich']
  );
  assert.deepEqual(
    filterMerchantDirectory(
      [shopA, shopB, shopCNoReviews, inheritedRichMerchant],
      makeNullProtoRecord({
        ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        sortBy: 'followers_desc',
      }) as unknown as MerchantDirectoryFilters
    ).map((m) => (m as unknown as { id: string }).id),
    ['b', 'a', 'c', 'inherited-rich']
  );
  assert.deepEqual(
    filterMerchantDirectory(
      [shopDZeroReviews, shopB, shopA],
      makeNullProtoRecord({
        ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        sortBy: 'seeding_asc',
      }) as unknown as MerchantDirectoryFilters
    ).map((m) => (m as unknown as { id: string }).id),
    ['a', 'b', 'd']
  );

  // Risk tier filtering checks warning & moderate properly.
  assert.deepEqual(
    filterMerchantDirectory(
      [shopA, shopB, shopCNoReviews, inheritedRichMerchant],
      makeNullProtoRecord({
        ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        riskTier: 'moderate',
      }) as unknown as MerchantDirectoryFilters
    ).map((m) => (m as unknown as { id: string }).id),
    ['b']
  );
  assert.deepEqual(
    filterMerchantDirectory(
      [shopA, shopB, shopCNoReviews, inheritedRichMerchant],
      makeNullProtoRecord({
        ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        riskTier: 'warning',
      }) as unknown as MerchantDirectoryFilters
    ).map((m) => (m as unknown as { id: string }).id),
    ['c']
  );

  // 5. pageMerchantDirectory slices safely and clamps invalid offsets/limits.
  const page = pageMerchantDirectory(
    [arrayMerchant, shopA, shopB, shopCNoReviews],
    arrayWithFilterProps,
    1,
    1
  );
  assert.equal(page.matched, 3);
  assert.equal(page.offset, 1);
  assert.deepEqual(
    page.items.map((m) => (m as unknown as { id: string }).id),
    ['b']
  );

  const fallbackPage = pageMerchantDirectory(
    [shopA, shopB],
    DEFAULT_MERCHANT_DIRECTORY_FILTERS,
    -5,
    Number.NaN
  );
  assert.equal(fallbackPage.offset, 0);
  assert.equal(fallbackPage.matched, 2);
  assert.equal(fallbackPage.items.length, 2);
  assert.ok(MERCHANT_PAGE_SIZE > 0);
  assert.equal(MERCHANT_INITIAL_SSR_SIZE, 15);

  // 6. Multi-seller marketplace allowlist and populated filter pills (#3783).
  assert.deepEqual(
    [...MULTI_SELLER_MARKETPLACE_PLATFORMS],
    ['shopee', 'lazada', 'tiki', 'tiktok']
  );
  assert.equal(isMultiSellerMarketplace('shopee'), true);
  assert.equal(isMultiSellerMarketplace('  Lazada '), true);
  assert.equal(isMultiSellerMarketplace('tiki'), true);
  assert.equal(isMultiSellerMarketplace('tiktok'), true);
  assert.equal(isMultiSellerMarketplace('tgdd'), false);
  assert.equal(isMultiSellerMarketplace('cellphones'), false);
  assert.equal(isMultiSellerMarketplace('fptshop'), false);
  assert.equal(isMultiSellerMarketplace('hoangha'), false);
  assert.equal(isMultiSellerMarketplace('__proto__'), false);
  assert.equal(isMultiSellerMarketplace(null), false);

  assert.deepEqual(
    getPopulatedMarketplacePlatforms({
      tiki: 43,
      tgdd: 1,
      cellphones: 1,
      fptshop: 1,
      hoangha: 1,
      shopee: 37,
      tiktok: 0,
      lazada: 23,
    }),
    ['shopee', 'lazada', 'tiki']
  );

  assert.deepEqual(
    getPopulatedMarketplacePlatforms(
      new Map<string, number>([
        ['tiktok', 5],
        ['shopee', 0],
        ['lazada', -2],
        ['tiki', Number.NaN],
        ['tgdd', 10],
      ])
    ),
    ['tiktok']
  );

  // Prototype-inherited counts, revoked proxies, and throwing getters must be handled safely.
  const inheritedCounts = Object.create({
    shopee: 10,
    lazada: 5,
  }) as Record<string, number>;
  assert.deepEqual(getPopulatedMarketplacePlatforms(inheritedCounts), []);
  assert.deepEqual(getPopulatedMarketplacePlatforms(null), []);
  assert.deepEqual(getPopulatedMarketplacePlatforms(undefined), []);

  const { proxy: revokedCounts, revoke } = Proxy.revocable({ shopee: 10 }, {});
  revoke();
  assert.deepEqual(
    getPopulatedMarketplacePlatforms(
      revokedCounts as unknown as Record<string, number>
    ),
    []
  );

  const throwingCounts: Record<string, number> = {
    tiki: 5,
  };
  Object.defineProperty(throwingCounts, 'shopee', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.deepEqual(getPopulatedMarketplacePlatforms(throwingCounts), ['tiki']);

  const nullProtoCounts = makeNullProtoRecord({
    lazada: 9,
    tgdd: 3,
  }) as unknown as Record<string, number>;
  assert.deepEqual(getPopulatedMarketplacePlatforms(nullProtoCounts), [
    'lazada',
  ]);

  console.log(
    '  ✅ merchant-directory plain-record & own-property guard suite passed (DOS/Rate#2764, #3783)'
  );
}

main();
