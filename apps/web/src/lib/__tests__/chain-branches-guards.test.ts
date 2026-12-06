import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHoleWatch } from './sparse-guard';
import {
  DEFAULT_CHAIN_BRANCHES_LIMIT,
  EMPTY_CHAIN_BRANCHES_PAYLOAD,
  EMPTY_PLACE_LOCATION_FACETS,
  getCachedChainBranchCountsBatch,
  getCachedChainBranches,
  getCachedPlaceLocationFacets,
  getChainBranchCountsBatch,
  getChainBranches,
  getChainItemIdsBySector,
  getChainSectorFacets,
  getPlaceItemIdsByLocation,
  getPlaceLocationFacets,
  intersectItemIdFilters,
  normalizeChainBranchesPayload,
  normalizeChainSectorFacets,
  normalizePlaceLocationFacetsPayload,
  resolvePublishedChainItemBySlug,
  type ChainBranchesClient,
  type ChainBranchesQuery,
  type GetChainBranchesOptions,
} from '@/lib/chain-branches';
import { RateDataUnavailableError } from '@/lib/rate-api';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const CHAIN_UUID = '11111111-1111-4111-8111-111111113121';
const BRANCH_UUID_1 = '22222222-2222-4222-8222-222222223121';
const BRANCH_UUID_2 = '33333333-3333-4333-8333-333333333121';
const CHAINS_CAT_UUID = '44444444-4444-4444-8444-444444443121';
const BANKS_CAT_UUID = '55555555-5555-4555-8555-555555553121';

const VALID_PROVINCE = { code: 'ho-chi-minh', count: 12 };
const VALID_DISTRICT = {
  code: 'quan-1',
  province_code: 'ho-chi-minh',
  count: 5,
};
const VALID_BRANCH = {
  item_id: BRANCH_UUID_1,
  slug: 'highlands-dong-khoi',
  name: 'Highlands Coffee Dong Khoi',
  category_slug: 'cafes',
  thumbnail_url: 'https://cdn.example.com/highlands.jpg',
  rating_score: 4.5,
  user_rating_weighted: 4.4,
  authentic_review_count: 18,
  expert_rating: 8.4,
  expert_source_count: 2,
  address: '100 Dong Khoi, Quan 1',
  province_code: 'ho-chi-minh',
  district_code: 'quan-1',
  price_min: 45000,
  price_max: 75000,
  price_tier: '$$',
  price_unit: 'vnd_per_person',
  opening_hours: '07:00-22:30',
  phone: '+84 28 3823 0000',
  star_rating: 4.5,
};
const VALID_SECTOR = {
  sector_slug: 'cafes',
  sector_name: 'Cafes',
  chain_count: 4,
  branch_count: 42,
};

class FakeChainRecord {
  id = CHAIN_UUID;
  item_id = BRANCH_UUID_1;
  slug = 'highlands-coffee';
  name = 'Highlands Coffee';
  category_id = CHAINS_CAT_UUID;
  code = 'ho-chi-minh';
  province_code = 'ho-chi-minh';
  district_code = 'quan-1';
  count = 5;
  total = 5;
  filtered_total = 5;
  limit = 24;
  offset = 0;
  provinces = [VALID_PROVINCE];
  districts = [VALID_DISTRICT];
  branches = [VALID_BRANCH];
  sector_slug = 'cafes';
  sector_name = 'Cafes';
  chain_count = 4;
  branch_count = 42;
  provinceCode = 'ho-chi-minh';
  districtCode = 'quan-1';
  sort = 'expert_desc';
  target_item_id = CHAIN_UUID;
  source_item_id = BRANCH_UUID_1;
}

function makeThrowingRecord(keys: string[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`boom:${key}`);
      },
    });
  }
  return obj;
}

type StubTableHandler = (
  table: string,
  filters: Record<string, unknown>
) => {
  data: unknown;
  error: { code?: string; message: string } | null;
};

class StubChainBranchesQuery implements ChainBranchesQuery {
  private readonly filters: Record<string, unknown> = Object.create(
    null
  ) as Record<string, unknown>;

  constructor(
    private readonly table: string,
    private readonly handler: StubTableHandler
  ) {}

  select(): ChainBranchesQuery {
    return this;
  }

  eq(col: string, val: unknown): ChainBranchesQuery {
    this.filters[col] = val;
    return this;
  }

  in(col: string, vals: readonly unknown[]): ChainBranchesQuery {
    this.filters[col] = vals;
    return this;
  }

  order(): ChainBranchesQuery {
    return this;
  }

  range(): ChainBranchesQuery {
    return this;
  }

  maybeSingle() {
    return Promise.resolve(this.handler(this.table, this.filters));
  }

  then<
    TResult1 = {
      data: unknown[] | null;
      error: { message: string; code?: string } | null;
    },
    TResult2 = never,
  >(
    onfulfilled?:
      | ((value: {
          data: unknown[] | null;
          error: { message: string; code?: string } | null;
        }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(
      this.handler(this.table, this.filters) as {
        data: unknown[] | null;
        error: { code?: string; message: string } | null;
      }
    ).then(onfulfilled, onrejected);
  }
}

function makeStubClient(
  handler: StubTableHandler,
  rpcHandler?: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { code?: string; message: string } | null;
  }>
): ChainBranchesClient {
  return {
    rpc: rpcHandler ?? (async () => ({ data: null, error: null })),
    from: (table: string) => new StubChainBranchesQuery(table, handler),
  };
}

describe('chain-branches prototype and facet guards (DOS/Rate#3121)', () => {
  it('stays client-safe with zero node:* imports and zero em/en-dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.resolve(dir, '../chain-branches.ts'), 'utf8');
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, custom protos, revoked Proxies)', async () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      total: 5,
      filtered_total: 5,
      provinces: [VALID_PROVINCE],
      districts: [VALID_DISTRICT],
      branches: [VALID_BRANCH],
      code: 'ho-chi-minh',
      province_code: 'ho-chi-minh',
      count: 5,
      sector_slug: 'cafes',
      chain_count: 4,
      id: CHAIN_UUID,
      slug: 'highlands-coffee',
      category_id: CHAINS_CAT_UUID,
      name: 'Highlands Coffee',
    });
    const mapObj = Object.assign(new Map(), {
      provinces: [VALID_PROVINCE],
      code: 'ho-chi-minh',
      sector_slug: 'cafes',
      chain_count: 4,
    });
    const setObj = Object.assign(new Set(), {
      districts: [VALID_DISTRICT],
      code: 'quan-1',
      province_code: 'ho-chi-minh',
    });
    const regexObj = Object.assign(/abc/, {
      provinces: [VALID_PROVINCE],
      branches: [VALID_BRANCH],
    });
    const classObj = new FakeChainRecord();
    const customProtoObj = Object.assign(Object.create({ inherited: true }), {
      provinces: [VALID_PROVINCE],
      districts: [VALID_DISTRICT],
      branches: [VALID_BRANCH],
      code: 'ho-chi-minh',
      province_code: 'ho-chi-minh',
      count: 5,
      sector_slug: 'cafes',
      chain_count: 4,
    });

    const badRecords = [
      null,
      undefined,
      42,
      'text',
      true,
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      customProtoObj,
      revObj.proxy,
    ];

    for (const bad of badRecords) {
      assert.deepEqual(
        normalizeChainBranchesPayload(bad),
        EMPTY_CHAIN_BRANCHES_PAYLOAD
      );
      assert.deepEqual(
        normalizeChainBranchesPayload({
          provinces: [bad],
          districts: [bad],
          branches: [bad],
        }),
        EMPTY_CHAIN_BRANCHES_PAYLOAD
      );
      assert.deepEqual(
        normalizePlaceLocationFacetsPayload(bad),
        EMPTY_PLACE_LOCATION_FACETS
      );
      assert.deepEqual(
        normalizePlaceLocationFacetsPayload({
          provinces: [bad],
          districts: [bad],
        }),
        EMPTY_PLACE_LOCATION_FACETS
      );
      assert.deepEqual(normalizeChainSectorFacets([bad]), []);
      assert.deepEqual(
        intersectItemIdFilters(bad as unknown as readonly string[]),
        bad === undefined ? undefined : []
      );
    }

    // Revoked Proxy arrays and non-array collections
    for (const badArr of [revArr.proxy, dateObj, mapObj, setObj, null, 123]) {
      assert.deepEqual(
        normalizeChainBranchesPayload({
          provinces: badArr,
          districts: badArr,
          branches: badArr,
        }),
        EMPTY_CHAIN_BRANCHES_PAYLOAD
      );
      assert.deepEqual(
        normalizePlaceLocationFacetsPayload({
          provinces: badArr,
          districts: badArr,
        }),
        EMPTY_PLACE_LOCATION_FACETS
      );
      assert.deepEqual(normalizeChainSectorFacets(badArr), []);
      assert.deepEqual(
        intersectItemIdFilters(badArr as unknown as readonly string[]),
        []
      );
      const counts = await getChainBranchCountsBatch(
        badArr as unknown as readonly string[]
      );
      assert.equal(Object.getPrototypeOf(counts), null);
      assert.equal(Object.keys(counts).length, 0);

      const cachedCounts = await getCachedChainBranchCountsBatch(
        badArr as unknown as readonly string[]
      );
      assert.equal(Object.getPrototypeOf(cachedCounts), null);
      assert.equal(Object.keys(cachedCounts).length, 0);
    }

    // Non-plain options to getChainBranches are safely ignored
    let capturedArgs: Record<string, unknown> = {};
    const rpcClient = makeStubClient(
      () => ({ data: null, error: null }),
      async (_fn, args = {}) => {
        capturedArgs = args;
        return { data: classObj, error: null };
      }
    );
    const branchRes = await getChainBranches(
      CHAIN_UUID,
      classObj as unknown as GetChainBranchesOptions,
      { client: rpcClient }
    );
    assert.deepEqual(branchRes, EMPTY_CHAIN_BRANCHES_PAYLOAD);
    assert.equal(capturedArgs.p_province_code, undefined);
    assert.equal(capturedArgs.p_district_code, undefined);
    assert.equal(capturedArgs.p_sort, 'rating_desc');
    assert.equal(capturedArgs.p_limit, DEFAULT_CHAIN_BRANCHES_LIMIT);
    assert.equal(capturedArgs.p_offset, 0);

    // Non-plain DB rows in resolvePublishedChainItemBySlug are rejected
    const nonPlainRowClient = makeStubClient((table) =>
      table === 'categories'
        ? { data: [classObj], error: null }
        : { data: classObj, error: null }
    );
    assert.equal(
      await resolvePublishedChainItemBySlug('highlands-coffee', {
        client: nonPlainRowClient,
      }),
      null
    );

    // Non-plain DB rows in getChainBranchCountsBatch are rejected
    const nonPlainCountsClient = makeStubClient((table) => {
      if (table === 'categories') return { data: classObj, error: null };
      return { data: [classObj], error: null };
    });
    const nonPlainCounts = await getChainBranchCountsBatch(
      ['highlands-coffee'],
      { client: nonPlainCountsClient }
    );
    assert.equal(Object.getPrototypeOf(nonPlainCounts), null);
    assert.equal(Object.keys(nonPlainCounts).length, 0);

    // Cached entrypoints degrade cleanly on invalid identifiers without hitting DB
    assert.deepEqual(
      await getCachedChainBranches(
        null,
        revObj.proxy as GetChainBranchesOptions
      ),
      EMPTY_CHAIN_BRANCHES_PAYLOAD
    );
    assert.deepEqual(
      await getCachedPlaceLocationFacets(null, 'ho-chi-minh'),
      EMPTY_PLACE_LOCATION_FACETS
    );
  });

  it('survives throwing getters across records, array slots, options, and error objects', async () => {
    const throwingPayload = makeThrowingRecord([
      'total',
      'filtered_total',
      'limit',
      'offset',
      'provinces',
      'districts',
      'branches',
    ]);
    assert.deepEqual(
      normalizeChainBranchesPayload(throwingPayload),
      EMPTY_CHAIN_BRANCHES_PAYLOAD
    );
    assert.deepEqual(
      normalizePlaceLocationFacetsPayload(throwingPayload),
      EMPTY_PLACE_LOCATION_FACETS
    );

    const throwingFacet = makeThrowingRecord([
      'code',
      'province_code',
      'count',
      'sector_slug',
      'sector_name',
      'chain_count',
      'branch_count',
    ]);
    const throwingBranch = makeThrowingRecord([
      'item_id',
      'slug',
      'name',
      'category_slug',
      'thumbnail_url',
      'rating_score',
      'address',
    ]);

    const throwingSlotBranches: unknown[] = [VALID_BRANCH];
    Object.defineProperty(throwingSlotBranches, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:branch-slot');
      },
    });
    const throwingSlotSectors: unknown[] = [VALID_SECTOR];
    Object.defineProperty(throwingSlotSectors, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:sector-slot');
      },
    });

    const normalized = normalizeChainBranchesPayload({
      provinces: [throwingFacet, VALID_PROVINCE],
      districts: [throwingFacet, VALID_DISTRICT],
      branches: throwingSlotBranches,
    });
    assert.equal(normalized.provinces.length, 1);
    assert.equal(normalized.districts.length, 1);
    assert.equal(normalized.branches.length, 1);
    assert.equal(normalized.branches[0]!.slug, 'highlands-dong-khoi');

    assert.deepEqual(
      normalizeChainBranchesPayload({ branches: [throwingBranch] }),
      EMPTY_CHAIN_BRANCHES_PAYLOAD
    );

    const sectors = normalizeChainSectorFacets(throwingSlotSectors);
    assert.equal(sectors.length, 1);
    assert.equal(sectors[0]!.sector_slug, 'cafes');

    const throwingIds: string[] = [BRANCH_UUID_1];
    Object.defineProperty(throwingIds, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:id-slot');
      },
    });
    assert.deepEqual(
      intersectItemIdFilters(throwingIds, [BRANCH_UUID_1, BRANCH_UUID_2]),
      [BRANCH_UUID_1]
    );

    // Throwing options and throwing RPC error object
    const throwingOptions = makeThrowingRecord([
      'provinceCode',
      'districtCode',
      'sort',
      'limit',
      'offset',
    ]);
    const throwingError = makeThrowingRecord(['code', 'message']);
    const errorRpcClient = makeStubClient(
      () => ({ data: null, error: null }),
      async () => ({
        data: null,
        error: throwingError as { code?: string; message: string },
      })
    );
    await assert.rejects(
      () =>
        getChainBranches(
          CHAIN_UUID,
          throwingOptions as GetChainBranchesOptions,
          { client: errorRpcClient }
        ),
      RateDataUnavailableError
    );

    // Throwing DB row in resolvePublishedChainItemBySlug
    const throwingItemRow = makeThrowingRecord([
      'id',
      'slug',
      'name',
      'category_id',
    ]);
    const throwingDbClient = makeStubClient((table) =>
      table === 'categories'
        ? { data: [{ id: CHAINS_CAT_UUID, slug: 'chains' }], error: null }
        : { data: throwingItemRow, error: null }
    );
    assert.equal(
      await resolvePublishedChainItemBySlug('highlands-coffee', {
        client: throwingDbClient,
      }),
      null
    );

    // Throwing slug slot in getChainBranchCountsBatch
    const throwingSlugs: string[] = ['highlands-coffee'];
    Object.defineProperty(throwingSlugs, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:slug-slot');
      },
    });
    const countsClient = makeStubClient((table, filters) => {
      if (table === 'categories') {
        return { data: { id: CHAINS_CAT_UUID }, error: null };
      }
      if (table === 'items') {
        if (Array.isArray(filters.id)) {
          return { data: [{ id: BRANCH_UUID_1 }], error: null };
        }
        return {
          data: [{ id: CHAIN_UUID, slug: 'highlands-coffee' }],
          error: null,
        };
      }
      return {
        data: [{ target_item_id: CHAIN_UUID, source_item_id: BRANCH_UUID_1 }],
        error: null,
      };
    });
    const batchCounts = await getChainBranchCountsBatch(throwingSlugs, {
      client: countsClient,
    });
    assert.equal(batchCounts['highlands-coffee'], 1);
  });

  it('ignores prototype pollution, unsafe keys, Object.prototype.get/set, and Array.prototype index setters', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;

    const keysToRestore: Array<[object, PropertyKey]> = [
      [objProto, 'provinces'],
      [objProto, 'districts'],
      [objProto, 'branches'],
      [objProto, 'total'],
      [objProto, 'filtered_total'],
      [objProto, 'code'],
      [objProto, 'province_code'],
      [objProto, 'count'],
      [objProto, 'sector_slug'],
      [objProto, 'chain_count'],
      [objProto, 'provinceCode'],
      [objProto, 'districtCode'],
      [objProto, 'sort'],
      [objProto, 'get'],
      [objProto, 'set'],
      [arrProto, '0'],
    ];
    const prevDescriptors = keysToRestore.map(
      ([target, key]) =>
        [target, key, Object.getOwnPropertyDescriptor(target, key)] as const
    );

    try {
      Object.defineProperty(arrProto, '0', {
        configurable: true,
        get() {
          return VALID_BRANCH;
        },
        set() {
          throw new Error('Array.prototype[0] setter trap');
        },
      });
      for (const [key, value] of [
        ['provinces', [VALID_PROVINCE]],
        ['districts', [VALID_DISTRICT]],
        ['branches', [VALID_BRANCH]],
        ['total', 99],
        ['filtered_total', 99],
        ['code', 'ho-chi-minh'],
        ['province_code', 'ho-chi-minh'],
        ['count', 99],
        ['sector_slug', 'cafes'],
        ['chain_count', 99],
        ['provinceCode', 'ho-chi-minh'],
        ['districtCode', 'quan-1'],
        ['sort', 'name_asc'],
      ] as const) {
        Object.defineProperty(objProto, key, {
          value,
          writable: true,
          configurable: true,
        });
      }

      const getDesc = Object.create(null) as PropertyDescriptor;
      getDesc.value = () => {
        throw new Error('Object.prototype.get trap');
      };
      getDesc.writable = true;
      getDesc.configurable = true;
      Object.defineProperty(objProto, 'get', getDesc);

      const setDesc = Object.create(null) as PropertyDescriptor;
      setDesc.value = () => {
        throw new Error('Object.prototype.set trap');
      };
      setDesc.writable = true;
      setDesc.configurable = true;
      Object.defineProperty(objProto, 'set', setDesc);

      // Empty plain objects ignore polluted Object.prototype fields
      assert.deepEqual(
        normalizeChainBranchesPayload({}),
        EMPTY_CHAIN_BRANCHES_PAYLOAD
      );
      assert.deepEqual(
        normalizePlaceLocationFacetsPayload({}),
        EMPTY_PLACE_LOCATION_FACETS
      );

      // Sparse arrays ignore Array.prototype[0] getter
      const sparseEmpty = new Array(3);
      assert.deepEqual(
        normalizeChainBranchesPayload({
          provinces: sparseEmpty,
          districts: sparseEmpty,
          branches: sparseEmpty,
        }),
        EMPTY_CHAIN_BRANCHES_PAYLOAD
      );
      assert.deepEqual(normalizeChainSectorFacets(sparseEmpty), []);
      assert.deepEqual(
        intersectItemIdFilters(sparseEmpty as unknown as readonly string[]),
        []
      );

      // Valid writes do NOT trigger Array.prototype[0] setter or Object.prototype.get/set traps
      const normalized = normalizeChainBranchesPayload({
        total: 1,
        filtered_total: 1,
        provinces: [VALID_PROVINCE],
        districts: [VALID_DISTRICT],
        branches: [
          VALID_BRANCH,
          {
            ...VALID_BRANCH,
            item_id: BRANCH_UUID_2,
            thumbnail_url: 'javascript:alert(1)',
          },
        ],
      });
      assert.equal(normalized.provinces.length, 1);
      assert.equal(normalized.districts.length, 1);
      assert.equal(normalized.branches.length, 2);
      assert.equal(
        normalized.branches[0]!.thumbnail_url,
        'https://cdn.example.com/highlands.jpg'
      );
      assert.equal(normalized.branches[1]!.thumbnail_url, null);

      const sectors = normalizeChainSectorFacets([VALID_SECTOR]);
      assert.equal(sectors.length, 1);
      assert.equal(sectors[0]!.sector_slug, 'cafes');

      assert.deepEqual(
        intersectItemIdFilters([BRANCH_UUID_2, BRANCH_UUID_1], [BRANCH_UUID_1]),
        [BRANCH_UUID_1]
      );
    } finally {
      for (const [target, key, desc] of prevDescriptors) {
        if (desc) {
          Object.defineProperty(target, key, desc);
        } else {
          delete (target as Record<PropertyKey, unknown>)[key];
        }
      }
    }
  });

  it('strips unsafe keys (__proto__, constructor, prototype) in getChainBranchCountsBatch', async () => {
    const unsafeClient = makeStubClient((table, filters) => {
      if (table === 'categories') {
        return { data: { id: CHAINS_CAT_UUID }, error: null };
      }
      if (table === 'items') {
        if (Array.isArray(filters.id)) {
          return { data: [{ id: BRANCH_UUID_1 }], error: null };
        }
        return {
          data: [
            { id: CHAIN_UUID, slug: 'highlands-coffee' },
            { id: BRANCH_UUID_2, slug: 'constructor' },
            { id: BANKS_CAT_UUID, slug: 'prototype' },
          ],
          error: null,
        };
      }
      return {
        data: [
          { target_item_id: CHAIN_UUID, source_item_id: BRANCH_UUID_1 },
          { target_item_id: BRANCH_UUID_2, source_item_id: BRANCH_UUID_1 },
          { target_item_id: BANKS_CAT_UUID, source_item_id: BRANCH_UUID_1 },
        ],
        error: null,
      };
    });
    const counts = await getChainBranchCountsBatch(
      ['highlands-coffee', '__proto__', 'constructor', 'prototype'],
      { client: unsafeClient }
    );
    assert.equal(Object.getPrototypeOf(counts), null);
    assert.equal(counts['highlands-coffee'], 1);
    assert.equal(Object.hasOwn(counts, 'constructor'), false);
    assert.equal(Object.hasOwn(counts, 'prototype'), false);
    assert.equal(Object.hasOwn(counts, '__proto__'), false);
  });

  it('handles sparse huge arrays without scanning holes', async () => {
    // Counts index reads deterministically via createHoleWatch (DOS/Rate#3111).
    const watch = createHoleWatch();

    const rawBranches = new Array<unknown>(10_000_000);
    rawBranches[9_999_999] = VALID_BRANCH;
    const hugeBranches = watch.track(rawBranches);

    const rawProvinces = new Array<unknown>(10_000_000);
    rawProvinces[9_999_999] = VALID_PROVINCE;
    const hugeProvinces = watch.track(rawProvinces);

    const rawDistricts = new Array<unknown>(10_000_000);
    rawDistricts[9_999_999] = VALID_DISTRICT;
    const hugeDistricts = watch.track(rawDistricts);

    const rawSectors = new Array<unknown>(10_000_000);
    rawSectors[9_999_999] = VALID_SECTOR;
    const hugeSectors = watch.track(rawSectors);

    const rawIdsA = new Array<string>(10_000_000);
    rawIdsA[9_999_999] = BRANCH_UUID_1;
    const hugeIdsA = watch.track(rawIdsA);

    const rawIdsB = new Array<string>(10_000_000);
    rawIdsB[9_999_999] = BRANCH_UUID_1;
    const hugeIdsB = watch.track(rawIdsB);

    const rawSlugs = new Array<string>(10_000_000);
    rawSlugs[9_999_999] = 'highlands-coffee';
    const hugeSlugs = watch.track(rawSlugs);

    const payload = normalizeChainBranchesPayload({
      provinces: hugeProvinces,
      districts: hugeDistricts,
      branches: hugeBranches,
    });
    const placeFacets = normalizePlaceLocationFacetsPayload({
      provinces: hugeProvinces,
      districts: hugeDistricts,
    });
    const sectors = normalizeChainSectorFacets(hugeSectors);
    const intersected = intersectItemIdFilters(hugeIdsA, hugeIdsB);

    const sparseDbClient = makeStubClient((table, filters) => {
      if (table === 'categories') {
        return { data: { id: CHAINS_CAT_UUID }, error: null };
      }
      if (table === 'items') {
        if (Array.isArray(filters.id)) {
          return { data: [{ id: BRANCH_UUID_1 }], error: null };
        }
        return {
          data: [{ id: CHAIN_UUID, slug: 'highlands-coffee' }],
          error: null,
        };
      }
      return {
        data: [{ target_item_id: CHAIN_UUID, source_item_id: BRANCH_UUID_1 }],
        error: null,
      };
    });
    const counts = await getChainBranchCountsBatch(hugeSlugs, {
      client: sparseDbClient,
    });

    assert.equal(payload.branches.length, 1);
    assert.equal(payload.provinces.length, 1);
    assert.equal(payload.districts.length, 1);
    assert.equal(placeFacets.provinces.length, 1);
    assert.equal(placeFacets.districts.length, 1);
    assert.equal(sectors.length, 1);
    assert.deepEqual(intersected, [BRANCH_UUID_1]);
    assert.equal(counts['highlands-coffee'], 1);
    assert.ok(watch.indexReads > 0, 'the tracked arrays were never read');
    watch.assertNoHoleScan();
  });

  it('guards non-finite numbers, -0, hex/octal/binary strings, Symbols, and throwing coercion inputs', () => {
    const throwingCoerce = {
      valueOf() {
        throw new Error('boom:valueOf');
      },
      toString() {
        throw new Error('boom:toString');
      },
    };

    const payload = normalizeChainBranchesPayload({
      total: -0,
      filtered_total: Number.NaN,
      limit: Number.POSITIVE_INFINITY,
      offset: -0,
      provinces: [{ code: 'ho-chi-minh', count: -0 }],
      districts: [
        { code: 'quan-1', province_code: 'ho-chi-minh', count: '0x10' },
      ],
      branches: [
        {
          ...VALID_BRANCH,
          rating_score: Number.NaN,
          user_rating_weighted: Number.POSITIVE_INFINITY,
          authentic_review_count: -0,
          expert_rating: Number.NEGATIVE_INFINITY,
          expert_source_count: '0b101',
          price_min: '0o77',
          price_max: throwingCoerce,
          star_rating: Symbol('star'),
        },
        {
          ...VALID_BRANCH,
          item_id: BRANCH_UUID_2,
          slug: 'string-nums',
          rating_score: '4.25',
          user_rating_weighted: '8.8',
          authentic_review_count: '12',
          expert_rating: '84',
          expert_source_count: '3',
          price_min: '50000',
          price_max: '100000',
          star_rating: '90',
        },
      ],
    });

    assert.ok(Object.is(payload.offset, 0));
    assert.equal(payload.limit, DEFAULT_CHAIN_BRANCHES_LIMIT);
    assert.ok(Object.is(payload.provinces[0]!.count, 0));
    assert.ok(Object.is(payload.districts[0]!.count, 0));

    const first = payload.branches[0]!;
    assert.equal(first.rating_score, null);
    assert.equal(first.user_rating_weighted, null);
    assert.ok(Object.is(first.authentic_review_count, 0));
    assert.equal(first.expert_rating, null);
    assert.ok(Object.is(first.expert_source_count, 0));
    assert.equal(first.price_min, null);
    assert.equal(first.price_max, null);
    assert.equal(first.star_rating, null);

    const second = payload.branches[1]!;
    assert.equal(second.rating_score, 4.25);
    assert.equal(second.user_rating_weighted, 4.4);
    assert.equal(second.authentic_review_count, 12);
    assert.equal(second.expert_rating, 8.4);
    assert.equal(second.expert_source_count, 3);
    assert.equal(second.price_min, 50000);
    assert.equal(second.price_max, 100000);
    assert.equal(second.star_rating, 4.5);
  });

  it('strips or rejects lone UTF-16 surrogates while preserving valid emoji pairs (stateless regex)', async () => {
    const loneHigh = 'Cafe \uD800 Saigon';
    const loneLow = 'Address \uDC00 Q1';
    const emojiEdge = `${'A'.repeat(199)}\uD83D\uDE00`;

    // Call twice to prove stateless .test() has no /g lastIndex drift
    for (let run = 0; run < 2; run += 1) {
      const payload = normalizeChainBranchesPayload({
        provinces: [
          { code: 'ho-chi-minh\uD800', count: 5 },
          { code: 'ho-chi-minh', count: 5 },
        ],
        districts: [
          { code: 'quan-1\uDC00', province_code: 'ho-chi-minh', count: 2 },
          { code: 'quan-1', province_code: 'ho-chi-minh\uD800', count: 2 },
          { code: 'quan-1', province_code: 'ho-chi-minh', count: 2 },
        ],
        branches: [
          {
            ...VALID_BRANCH,
            name: loneHigh,
            address: loneLow,
            opening_hours: '08:00\uD800-22:00',
            phone: '+84\uDC00123456',
            thumbnail_url: 'https://cdn.example.com/a\uD800.jpg',
            province_code: 'ho-chi-minh\uD800',
            district_code: 'quan-1\uDC00',
            price_tier: '$$\uD800',
            price_unit: 'vnd_per_person\uDC00',
          },
          {
            ...VALID_BRANCH,
            item_id: BRANCH_UUID_2,
            slug: 'emoji-slice-test',
            name: emojiEdge,
          },
        ],
      });

      assert.equal(payload.provinces.length, 1);
      assert.equal(payload.provinces[0]!.code, 'ho-chi-minh');
      assert.equal(payload.districts.length, 1);
      assert.equal(payload.districts[0]!.code, 'quan-1');

      const b0 = payload.branches[0]!;
      assert.equal(b0.name, 'Cafe Saigon');
      assert.equal(b0.address, 'Address Q1');
      assert.equal(LONE_SURROGATE_RE.test(b0.name), false);
      assert.equal(LONE_SURROGATE_RE.test(b0.address ?? ''), false);
      assert.equal(LONE_SURROGATE_RE.test(b0.opening_hours ?? ''), false);
      assert.equal(LONE_SURROGATE_RE.test(b0.phone ?? ''), false);
      assert.equal(b0.thumbnail_url, null);
      assert.equal(b0.province_code, null);
      assert.equal(b0.district_code, null);
      assert.equal(b0.price_tier, null);
      assert.equal(b0.price_unit, null);

      const b1 = payload.branches[1]!;
      assert.equal(LONE_SURROGATE_RE.test(b1.name), false);
      assert.equal(b1.name, 'A'.repeat(199));

      const sectors = normalizeChainSectorFacets([
        {
          sector_slug: 'cafes\uD800',
          sector_name: 'Bad',
          chain_count: 2,
          branch_count: 5,
        },
        {
          sector_slug: 'cafes',
          sector_name: 'Cafe \uD83D\uDE00 \uD800 Spot',
          chain_count: 3,
          branch_count: 10,
        },
      ]);
      assert.equal(sectors.length, 1);
      assert.equal(sectors[0]!.sector_name, 'Cafe \uD83D\uDE00 Spot');
      assert.equal(LONE_SURROGATE_RE.test(sectors[0]!.sector_name), false);
    }

    // RPC readers reject lone-surrogate province/category inputs cleanly
    let rpcCalled = false;
    const guardClient = makeStubClient(
      () => ({ data: null, error: null }),
      async () => {
        rpcCalled = true;
        return { data: [], error: null };
      }
    );
    assert.deepEqual(
      await getPlaceItemIdsByLocation('cafes', 'ho-chi-minh\uD800', null, {
        client: guardClient,
      }),
      []
    );
    assert.deepEqual(
      await getChainItemIdsBySector('cafes\uD800', { client: guardClient }),
      []
    );
    assert.equal(rpcCalled, false);

    assert.deepEqual(
      await getPlaceLocationFacets('cafes', 'ho-chi-minh\uD800', {
        client: guardClient,
      }),
      EMPTY_PLACE_LOCATION_FACETS
    );
    assert.deepEqual(await getChainSectorFacets({ client: guardClient }), []);
  });
});
