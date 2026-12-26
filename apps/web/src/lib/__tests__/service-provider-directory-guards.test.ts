import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHoleWatch } from './sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  getCachedProviderServiceCountsBatch,
  getHostingProviderItemIdsByType,
  getHostingProviderTypeFacets,
  getProviderServiceCountsBatch,
  getTelecomProviderItemIdsByType,
  getTelecomProviderTypeFacets,
  normalizeHostingProviderTypeFacets,
  normalizeTelecomProviderTypeFacets,
  sanitizeHostingProviderType,
  sanitizeTelecomProviderType,
  type ServiceProviderDirectoryClient,
  type ServiceProviderDirectoryQuery,
} from '@/lib/service-provider-directory';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const CAT_HOSTING_ID = 'cccc1111-1111-4111-8111-000000003120';
const CAT_VPS_ID = 'cccc2222-1111-4111-8111-000000003120';
const ORG_ID = '11111111-1111-4111-8111-000000003120';
const PLAN_ID_1 = '22222222-1111-4111-8111-000000003120';
const PLAN_ID_2 = '22222222-2222-4222-8222-000000003120';
const HOSTING_ITEM_ID = 'aaaa1111-1111-4111-8111-000000003120';
const TELECOM_ITEM_ID = 'bbbb1111-1111-4111-8111-000000003120';

function createStubClient(handlers: {
  rpc?: (
    fn: string,
    params?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
  }>;
  from?: (table: string) => ServiceProviderDirectoryQuery;
}): ServiceProviderDirectoryClient {
  return {
    rpc(fn, params) {
      if (handlers.rpc) return handlers.rpc(fn, params);
      return Promise.resolve({ data: [], error: null });
    },
    from(table) {
      if (handlers.from) return handlers.from(table);
      throw new Error(`Unexpected table read: ${table}`);
    },
  };
}

function makeStubQuery(
  exec: (state: {
    eqs: Record<string, unknown>;
    ins: Record<string, readonly unknown[]>;
  }) => Promise<{
    data: unknown[] | null;
    error: { message: string; code?: string; status?: number } | null;
  }>
): ServiceProviderDirectoryQuery {
  const state: {
    eqs: Record<string, unknown>;
    ins: Record<string, readonly unknown[]>;
  } = {
    eqs: {},
    ins: {},
  };
  const q: ServiceProviderDirectoryQuery = {
    select() {
      return q;
    },
    eq(column, value) {
      state.eqs[column] = value;
      return q;
    },
    in(column, values) {
      state.ins[column] = values;
      return q;
    },
    order() {
      return q;
    },
    range() {
      return q;
    },
    then(onfulfilled, onrejected) {
      return exec(state).then(onfulfilled, onrejected);
    },
  };
  return q;
}

class FakeDirectoryRecord {
  provider_type = 'vn_hosting_vps';
  hosting_provider_type = 'vn_hosting_vps';
  telecom_provider_type = 'full_service_carrier';
  item_count = 5;
  provider_count = 5;
  count = 5;
  item_id = HOSTING_ITEM_ID;
  id = CAT_HOSTING_ID;
  slug = 'hosting-providers';
  target_item_id = ORG_ID;
  source_item_id = PLAN_ID_1;
  category_id = CAT_VPS_ID;
  code = 'PGRST202';
  status = 404;
  message = 'schema cache miss';
  data = [{ provider_type: 'vn_hosting_vps', item_count: 5 }];
  error = null;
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

function makeThrowingSlotArray(firstValid: unknown): unknown[] {
  const arr: unknown[] = [firstValid];
  Object.defineProperty(arr, 1, {
    enumerable: true,
    get() {
      throw new Error('boom:slot-1');
    },
  });
  return arr;
}

describe('service-provider-directory prototype and filter guards (DOS/Rate#3120)', () => {
  it('stays client-safe with zero node:* imports and zero em/en-dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.resolve(dir, '../service-provider-directory.ts'),
      'utf8'
    );
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, custom protos, revoked Proxies)', async () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      provider_type: 'vn_hosting_vps',
      telecom_provider_type: 'full_service_carrier',
      item_count: 5,
      item_id: HOSTING_ITEM_ID,
      id: CAT_HOSTING_ID,
      slug: 'hosting-providers',
      target_item_id: ORG_ID,
      source_item_id: PLAN_ID_1,
      category_id: CAT_VPS_ID,
      data: [{ provider_type: 'vn_hosting_vps', item_count: 5 }],
      error: null,
    });
    const mapObj = Object.assign(new Map(), {
      provider_type: 'global_cloud',
      item_count: 4,
      item_id: HOSTING_ITEM_ID,
    });
    const setObj = Object.assign(new Set(), {
      provider_type: 'fixed_isp',
      item_count: 3,
      item_id: TELECOM_ITEM_ID,
    });
    const regexObj = Object.assign(/abc/, {
      provider_type: 'mobile_mvno',
      item_count: 2,
      item_id: TELECOM_ITEM_ID,
    });
    const classObj = new FakeDirectoryRecord();
    const customProtoObj = Object.assign(Object.create({ inherited: true }), {
      provider_type: 'vn_hosting_vps',
      telecom_provider_type: 'full_service_carrier',
      item_count: 7,
      item_id: HOSTING_ITEM_ID,
      id: ORG_ID,
      slug: 'vinahost',
      target_item_id: ORG_ID,
      source_item_id: PLAN_ID_1,
      category_id: CAT_VPS_ID,
    });

    const badRecords: unknown[] = [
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

    assert.deepEqual(normalizeHostingProviderTypeFacets(badRecords), []);
    assert.deepEqual(normalizeTelecomProviderTypeFacets(badRecords), []);

    for (const bad of badRecords) {
      assert.deepEqual(normalizeHostingProviderTypeFacets(bad), []);
      assert.deepEqual(normalizeTelecomProviderTypeFacets(bad), []);

      // Non-array RPC data payloads (including null/undefined, primitives,
      // built-ins, class instances, custom protos, and revoked Proxies) fail
      // closed with RateDataUnavailableError (#5029, #5412).
      const badDataClient = createStubClient({
        rpc: async () => ({ data: bad, error: null }),
      });
      await assert.rejects(
        () => getHostingProviderTypeFacets({ client: badDataClient }),
        RateDataUnavailableError
      );
      await assert.rejects(
        () => getTelecomProviderTypeFacets({ client: badDataClient }),
        RateDataUnavailableError
      );
      await assert.rejects(
        () =>
          getTelecomProviderItemIdsByType('full_service_carrier', {
            client: badDataClient,
          }),
        RateDataUnavailableError
      );

      // Non-plain RPC response wrapper fails closed with RateDataUnavailableError (#4937)
      // (excluding revoked Proxy, which JS Promise resolution rejects on .then lookup)
      if (bad !== revObj.proxy) {
        const badRespClient = createStubClient({
          rpc: async () => bad as unknown as { data: unknown; error: null },
        });
        await assert.rejects(
          () => getHostingProviderTypeFacets({ client: badRespClient }),
          RateDataUnavailableError
        );
        await assert.rejects(
          () => getTelecomProviderTypeFacets({ client: badRespClient }),
          RateDataUnavailableError
        );
        await assert.rejects(
          () =>
            getTelecomProviderItemIdsByType('full_service_carrier', {
              client: badRespClient,
            }),
          RateDataUnavailableError
        );
      }
    }

    // Non-plain rows inside RPC UUID list are ignored
    const badUuidRowsClient = createStubClient({
      rpc: async () => ({ data: badRecords, error: null }),
    });
    assert.deepEqual(
      await getHostingProviderItemIdsByType('vn_hosting_vps', {
        client: badUuidRowsClient,
      }),
      []
    );

    // Revoked Proxy arrays and non-array inputs for facets, RPCs & batch counts
    for (const badArr of [revArr.proxy, dateObj, mapObj, setObj, null, 123]) {
      assert.deepEqual(normalizeHostingProviderTypeFacets(badArr), []);
      assert.deepEqual(normalizeTelecomProviderTypeFacets(badArr), []);
      const badArrClient = createStubClient({
        rpc: async () => ({ data: badArr, error: null }),
      });
      // Non-array and revoked-Proxy RPC data payloads must fail closed (#5029, #5412)
      await assert.rejects(
        () =>
          getHostingProviderItemIdsByType('vn_hosting_vps', {
            client: badArrClient,
          }),
        RateDataUnavailableError
      );
      const counts = await getProviderServiceCountsBatch(
        'hosting-providers',
        badArr as unknown as readonly string[],
        { client: createStubClient({}) }
      );
      assert.equal(Object.getPrototypeOf(counts), null);
      assert.equal(Object.keys(counts).length, 0);

      const cachedCounts = await getCachedProviderServiceCountsBatch(
        'hosting-providers',
        badArr as unknown as readonly string[]
      );
      assert.equal(Object.getPrototypeOf(cachedCounts), null);
      assert.equal(Object.keys(cachedCounts).length, 0);
    }

    // Non-plain DB rows inside getProviderServiceCountsBatch are skipped cleanly
    const mixedBatchClient = createStubClient({
      from: (table) =>
        makeStubQuery(async (state) => {
          if (table === 'categories') {
            return {
              data: [
                ...badRecords,
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_HOSTING_ID) {
            return {
              data: [...badRecords, { id: ORG_ID, slug: 'vinahost' }],
              error: null,
            };
          }
          if (table === 'item_relations') {
            return {
              data: [
                ...badRecords,
                { target_item_id: ORG_ID, source_item_id: PLAN_ID_1 },
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_VPS_ID) {
            return {
              data: [...badRecords, { id: PLAN_ID_1, category_id: CAT_VPS_ID }],
              error: null,
            };
          }
          return { data: [], error: null };
        }),
    });
    const counts = await getProviderServiceCountsBatch(
      'hosting-providers',
      ['vinahost'],
      { client: mixedBatchClient }
    );
    assert.equal(Object.getPrototypeOf(counts), null);
    assert.equal(counts.vinahost, 1);
  });

  it('survives throwing getters across records, RPC errors, and array slots', async () => {
    const throwingFacetRow = makeThrowingRecord([
      'provider_type',
      'hosting_provider_type',
      'telecom_provider_type',
      'item_count',
      'provider_count',
      'count',
    ]);
    assert.deepEqual(
      normalizeHostingProviderTypeFacets([
        throwingFacetRow,
        { provider_type: 'vn_hosting_vps', item_count: 4 },
      ]),
      [{ hosting_provider_type: 'vn_hosting_vps', provider_count: 4 }]
    );

    const throwingFacetArray = makeThrowingSlotArray({
      provider_type: 'full_service_carrier',
      item_count: 3,
    });
    assert.deepEqual(normalizeTelecomProviderTypeFacets(throwingFacetArray), [
      { telecom_provider_type: 'full_service_carrier', provider_count: 3 },
    ]);

    const throwingUuidRow = makeThrowingRecord(['item_id', 'id']);
    const throwingUuidArray = makeThrowingSlotArray(HOSTING_ITEM_ID);
    const throwingRpcClient = createStubClient({
      rpc: async (fn) => {
        if (fn === 'get_hosting_provider_item_ids_by_type') {
          return { data: throwingUuidArray, error: null };
        }
        return { data: [throwingUuidRow, TELECOM_ITEM_ID], error: null };
      },
    });
    // Throwing element getters on RPC data arrays fail closed (#5412),
    // while dense arrays containing records with throwing properties skip bad rows safely.
    await assert.rejects(
      () =>
        getHostingProviderItemIdsByType('vn_hosting_vps', {
          client: throwingRpcClient,
        }),
      RateDataUnavailableError
    );
    assert.deepEqual(
      await getTelecomProviderItemIdsByType('full_service_carrier', {
        client: throwingRpcClient,
      }),
      [TELECOM_ITEM_ID]
    );

    // Throwing getters on error record still throw RateDataUnavailableError cleanly
    const throwingErrorClient = createStubClient({
      rpc: async () => ({
        data: null,
        error: makeThrowingRecord(['code', 'message', 'status']) as unknown as {
          message: string;
        },
      }),
    });
    await assert.rejects(
      () => getHostingProviderTypeFacets({ client: throwingErrorClient }),
      RateDataUnavailableError
    );

    // Throwing slot in caller providerSlugs still survives cleanly,
    // while throwing element getters on DB result arrays fail closed (#5412).
    const throwingSlugs = makeThrowingSlotArray('vinahost') as string[];
    const throwingBatchClient = createStubClient({
      from: (table) =>
        makeStubQuery(async (state) => {
          if (table === 'categories') {
            return {
              data: [
                makeThrowingRecord(['id', 'slug']),
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_HOSTING_ID) {
            return {
              data: makeThrowingSlotArray({ id: ORG_ID, slug: 'vinahost' }),
              error: null,
            };
          }
          if (table === 'item_relations') {
            return {
              data: makeThrowingSlotArray({
                target_item_id: ORG_ID,
                source_item_id: PLAN_ID_1,
              }),
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_VPS_ID) {
            return {
              data: makeThrowingSlotArray({
                id: PLAN_ID_1,
                category_id: CAT_VPS_ID,
              }),
              error: null,
            };
          }
          return { data: [], error: null };
        }),
    });
    await assert.rejects(
      () =>
        getProviderServiceCountsBatch('hosting-providers', throwingSlugs, {
          client: throwingBatchClient,
        }),
      RateDataUnavailableError
    );

    // Caller-supplied providerSlugs with a throwing slot still works against healthy DB arrays
    const healthyBatchClient = createStubClient({
      from: (table) =>
        makeStubQuery(async (state) => {
          if (table === 'categories') {
            return {
              data: [
                makeThrowingRecord(['id', 'slug']),
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_HOSTING_ID) {
            return {
              data: [{ id: ORG_ID, slug: 'vinahost' }],
              error: null,
            };
          }
          if (table === 'item_relations') {
            return {
              data: [{ target_item_id: ORG_ID, source_item_id: PLAN_ID_1 }],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_VPS_ID) {
            return {
              data: [{ id: PLAN_ID_1, category_id: CAT_VPS_ID }],
              error: null,
            };
          }
          return { data: [], error: null };
        }),
    });
    const counts = await getProviderServiceCountsBatch(
      'hosting-providers',
      throwingSlugs,
      { client: healthyBatchClient }
    );
    assert.equal(counts.vinahost, 1);
  });

  it('ignores prototype pollution, Object.prototype.get/set, and Array.prototype index setters', async () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;

    const keysToRestore: Array<[object, PropertyKey]> = [
      [objProto, 'provider_type'],
      [objProto, 'item_count'],
      [objProto, 'item_id'],
      [objProto, 'get'],
      [objProto, 'set'],
      [arrProto, '0'],
    ];
    const prevDescriptors = keysToRestore.map(
      ([target, key]) =>
        [target, key, Object.getOwnPropertyDescriptor(target, key)] as const
    );

    const stubClient = createStubClient({
      rpc: async () => ({
        data: [{ item_id: HOSTING_ITEM_ID }],
        error: null,
      }),
      from: (table) =>
        makeStubQuery(async (state) => {
          if (table === 'categories') {
            return {
              data: [
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_HOSTING_ID) {
            return { data: [{ id: ORG_ID, slug: 'vinahost' }], error: null };
          }
          if (table === 'item_relations') {
            return {
              data: [{ target_item_id: ORG_ID, source_item_id: PLAN_ID_1 }],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_VPS_ID) {
            return {
              data: [{ id: PLAN_ID_1, category_id: CAT_VPS_ID }],
              error: null,
            };
          }
          return { data: [], error: null };
        }),
    });

    let sparseHostingResult: unknown;
    let sparseTelecomResult: unknown;
    let facets: unknown;
    let ids: unknown;
    let counts: Record<string, number> | undefined;

    try {
      Object.defineProperty(arrProto, '0', {
        configurable: true,
        get() {
          return { provider_type: 'global_cloud', item_count: 99 };
        },
        set() {
          throw new Error('Array.prototype[0] setter trap');
        },
      });
      Object.defineProperty(objProto, 'provider_type', {
        value: 'global_cloud',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'item_count', {
        value: 99,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'item_id', {
        value: TELECOM_ITEM_ID,
        writable: true,
        configurable: true,
      });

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

      // Sparse empty array ignores Array.prototype[0] getter
      const sparseEmpty = new Array(3);
      sparseHostingResult = normalizeHostingProviderTypeFacets(sparseEmpty);
      sparseTelecomResult = normalizeTelecomProviderTypeFacets(sparseEmpty);

      // Valid writes do NOT trigger Array.prototype[0] setter or Object.prototype.get/set descriptor traps
      facets = normalizeHostingProviderTypeFacets([
        {},
        { provider_type: 'vn_hosting_vps', item_count: 6 },
      ]);
    } finally {
      for (const [target, key, desc] of prevDescriptors) {
        if (desc) {
          Object.defineProperty(target, key, desc);
        } else {
          delete (target as Record<PropertyKey, unknown>)[key];
        }
      }
    }

    // Async RPC & batch counts under Object.prototype.get/set + domain-key pollution
    // (kept separate from Array.prototype[0] across await because Node's test runner
    // uses Array.prototype.push inside async test harness hooks).
    try {
      Object.defineProperty(objProto, 'provider_type', {
        value: 'global_cloud',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'item_count', {
        value: 99,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'item_id', {
        value: TELECOM_ITEM_ID,
        writable: true,
        configurable: true,
      });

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

      ids = await getHostingProviderItemIdsByType('vn_hosting_vps', {
        client: stubClient,
      });

      counts = await getProviderServiceCountsBatch(
        'hosting-providers',
        ['vinahost'],
        { client: stubClient }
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

    assert.deepEqual(sparseHostingResult, []);
    assert.deepEqual(sparseTelecomResult, []);
    assert.deepEqual(facets, [
      { hosting_provider_type: 'vn_hosting_vps', provider_count: 6 },
    ]);
    assert.deepEqual(ids, [HOSTING_ITEM_ID]);
    assert.ok(counts);
    assert.equal(Object.getPrototypeOf(counts), null);
    assert.equal(counts.vinahost, 1);
  });

  it('handles sparse huge arrays without scanning holes', async () => {
    // Counts index reads, not milliseconds (DOS/Rate#3111): a hole scan reads ten million keys.
    const watch = createHoleWatch();

    const rawHostingFacets = new Array<unknown>(10_000_000);
    rawHostingFacets[9_999_999] = {
      provider_type: 'vn_hosting_vps',
      item_count: 5,
    };
    const hugeHostingFacets = watch.track(rawHostingFacets);

    const rawTelecomFacets = new Array<unknown>(10_000_000);
    rawTelecomFacets[9_999_999] = {
      provider_type: 'fixed_isp',
      item_count: 2,
    };
    const hugeTelecomFacets = watch.track(rawTelecomFacets);

    const rawUuids = new Array<unknown>(10_000_000);
    rawUuids[9_999_999] = { item_id: HOSTING_ITEM_ID };
    const hugeUuids = watch.track(rawUuids);

    const rawSlugs = new Array<string>(10_000_000);
    rawSlugs[9_999_999] = 'vinahost';
    const hugeSlugs = watch.track(rawSlugs);

    const rawInvalidSlugs = new Array<string>(10_000_000);
    rawInvalidSlugs[9_999_999] = '__proto__';
    const hugeInvalidSlugs = watch.track(rawInvalidSlugs);

    const rawCatRows = new Array<unknown>(10_000_000);
    rawCatRows[9_999_998] = { id: CAT_HOSTING_ID, slug: 'hosting-providers' };
    rawCatRows[9_999_999] = { id: CAT_VPS_ID, slug: 'vps-hosting' };
    const hugeCatRows = watch.track(rawCatRows);

    const rawOrgRows = new Array<unknown>(10_000_000);
    rawOrgRows[9_999_999] = { id: ORG_ID, slug: 'vinahost' };
    const hugeOrgRows = watch.track(rawOrgRows);

    const rawRelRows = new Array<unknown>(10_000_000);
    rawRelRows[9_999_999] = {
      target_item_id: ORG_ID,
      source_item_id: PLAN_ID_1,
    };
    const hugeRelRows = watch.track(rawRelRows);

    const rawSourceRows = new Array<unknown>(10_000_000);
    rawSourceRows[9_999_999] = { id: PLAN_ID_1, category_id: CAT_VPS_ID };
    const hugeSourceRows = watch.track(rawSourceRows);

    const sparseClient = createStubClient({
      rpc: async () => ({ data: hugeUuids, error: null }),
      from: (table) =>
        makeStubQuery(async (state) => {
          if (table === 'categories') return { data: hugeCatRows, error: null };
          if (table === 'items' && state.eqs.category_id === CAT_HOSTING_ID) {
            return { data: hugeOrgRows, error: null };
          }
          if (table === 'item_relations') {
            return { data: hugeRelRows, error: null };
          }
          if (table === 'items' && state.eqs.category_id === CAT_VPS_ID) {
            return { data: hugeSourceRows, error: null };
          }
          return { data: [], error: null };
        }),
    });

    assert.deepEqual(normalizeHostingProviderTypeFacets(hugeHostingFacets), [
      { hosting_provider_type: 'vn_hosting_vps', provider_count: 5 },
    ]);
    assert.deepEqual(normalizeTelecomProviderTypeFacets(hugeTelecomFacets), [
      { telecom_provider_type: 'fixed_isp', provider_count: 2 },
    ]);
    // Sparse PostgREST data arrays fail closed in O(present keys) without scanning holes (#5412),
    // while pure normalizers and caller-supplied sparse providerSlugs remain sparse-safe.
    await assert.rejects(
      () =>
        getHostingProviderItemIdsByType('vn_hosting_vps', {
          client: sparseClient,
        }),
      RateDataUnavailableError
    );
    await assert.rejects(
      () =>
        getProviderServiceCountsBatch('hosting-providers', hugeSlugs, {
          client: sparseClient,
        }),
      RateDataUnavailableError
    );

    const denseCountsClient = createStubClient({
      from: (table) =>
        makeStubQuery(async (state) => {
          if (table === 'categories') {
            return {
              data: [
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_HOSTING_ID) {
            return { data: [{ id: ORG_ID, slug: 'vinahost' }], error: null };
          }
          if (table === 'item_relations') {
            return {
              data: [{ target_item_id: ORG_ID, source_item_id: PLAN_ID_1 }],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_VPS_ID) {
            return {
              data: [{ id: PLAN_ID_1, category_id: CAT_VPS_ID }],
              error: null,
            };
          }
          return { data: [], error: null };
        }),
    });
    const counts = await getProviderServiceCountsBatch(
      'hosting-providers',
      hugeSlugs,
      { client: denseCountsClient }
    );
    assert.equal(counts.vinahost, 1);

    const cachedEmpty = await getCachedProviderServiceCountsBatch(
      'hosting-providers',
      hugeInvalidSlugs
    );
    assert.equal(Object.keys(cachedEmpty).length, 0);

    assert.ok(watch.indexReads > 0, 'the tracked arrays were never read');
    watch.assertNoHoleScan();
  });

  it('guards non-finite numbers, -0, hex/octal/binary strings, Symbols, and throwing coercion inputs', async () => {
    const throwingCoerce = {
      valueOf() {
        throw new Error('boom:valueOf');
      },
      toString() {
        throw new Error('boom:toString');
      },
    };

    const badCounts: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      0,
      -5,
      0.9,
      '0x10',
      '0X10',
      '0b1010',
      '0o12',
      '+0x10',
      '1'.repeat(40),
      '',
      '   ',
      Symbol('s'),
      true,
      false,
      10n,
      throwingCoerce,
      {},
      [5],
    ];

    assert.deepEqual(
      normalizeHostingProviderTypeFacets(
        badCounts.map((item_count) => ({
          provider_type: 'vn_hosting_vps',
          item_count,
        }))
      ),
      []
    );

    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -0,
      Symbol('s'),
      10n,
      throwingCoerce,
      {},
      ['vn_hosting_vps'],
    ]) {
      assert.equal(sanitizeHostingProviderType(bad), null);
      assert.equal(sanitizeTelecomProviderType(bad), null);
      assert.deepEqual(
        await getHostingProviderItemIdsByType(bad as unknown as string, {
          client: createStubClient({}),
        }),
        []
      );
    }
  });

  it('strips or rejects lone UTF-16 surrogates cleanly with zero stateful regex drift', async () => {
    const highLone = '\uD83D';
    const lowLone = '\uDE00';

    // Repeated calls must behave identically (no /g lastIndex drift)
    for (let i = 0; i < 4; i += 1) {
      assert.equal(
        sanitizeHostingProviderType(`vn_hosting_vps${highLone}`),
        null
      );
      assert.equal(
        sanitizeTelecomProviderType(`full_service_carrier${lowLone}`),
        null
      );
      assert.deepEqual(
        normalizeHostingProviderTypeFacets([
          { provider_type: 'vn_hosting_vps', item_count: `5${highLone}` },
          { provider_type: `global_cloud${lowLone}`, item_count: 3 },
        ]),
        []
      );
    }

    // Error messages containing lone surrogates are sanitized before throwing RateDataUnavailableError
    const surrogateErrClient = createStubClient({
      rpc: async () => ({
        data: null,
        error: {
          code: '500',
          message: `db${highLone} failure${lowLone}`,
        },
      }),
    });
    await assert.rejects(
      () => getHostingProviderTypeFacets({ client: surrogateErrClient }),
      (err: unknown) =>
        err instanceof RateDataUnavailableError &&
        !LONE_SURROGATE_RE.test(err.message) &&
        err.message.includes('db failure')
    );

    // Category rows with lone surrogates in slug are rejected
    const surrogateCatClient = createStubClient({
      from: (table) =>
        makeStubQuery(async () => {
          if (table === 'categories') {
            return {
              data: [
                { id: CAT_HOSTING_ID, slug: `hosting-providers${highLone}` },
                { id: CAT_VPS_ID, slug: `vps-hosting${lowLone}` },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        }),
    });
    const counts = await getProviderServiceCountsBatch(
      'hosting-providers',
      ['vinahost'],
      { client: surrogateCatClient }
    );
    assert.equal(Object.keys(counts).length, 0);
  });

  it('preserves exact behavior for valid plain and null-prototype inputs', async () => {
    const nullFacet = Object.assign(Object.create(null), {
      provider_type: 'global_cloud',
      item_count: '4.9',
    });
    const plainFacet = {
      hosting_provider_type: 'vn_hosting_vps',
      provider_count: 7,
    };
    const dupFacet = {
      provider_type: 'vn_hosting_vps',
      count: 3,
    };
    assert.deepEqual(
      normalizeHostingProviderTypeFacets([nullFacet, dupFacet, plainFacet]),
      [
        { hosting_provider_type: 'vn_hosting_vps', provider_count: 7 },
        { hosting_provider_type: 'global_cloud', provider_count: 4 },
      ]
    );

    const nullCountsClient = createStubClient({
      from: (table) =>
        makeStubQuery(async (state) => {
          if (table === 'categories') {
            return {
              data: [
                Object.assign(Object.create(null), {
                  id: CAT_HOSTING_ID,
                  slug: 'hosting-providers',
                }),
                Object.assign(Object.create(null), {
                  id: CAT_VPS_ID,
                  slug: 'vps-hosting',
                }),
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_HOSTING_ID) {
            return {
              data: [
                Object.assign(Object.create(null), {
                  id: ORG_ID,
                  slug: 'vinahost',
                }),
              ],
              error: null,
            };
          }
          if (table === 'item_relations') {
            return {
              data: [
                Object.assign(Object.create(null), {
                  target_item_id: ORG_ID,
                  source_item_id: PLAN_ID_1,
                }),
                Object.assign(Object.create(null), {
                  target_item_id: ORG_ID,
                  source_item_id: PLAN_ID_2,
                }),
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_VPS_ID) {
            return {
              data: [
                Object.assign(Object.create(null), {
                  id: PLAN_ID_1,
                  category_id: CAT_VPS_ID,
                }),
                Object.assign(Object.create(null), {
                  id: PLAN_ID_2,
                  category_id: CAT_VPS_ID,
                }),
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        }),
    });

    const counts = await getProviderServiceCountsBatch(
      'hosting-providers',
      ['vinahost'],
      Object.assign(Object.create(null), { client: nullCountsClient })
    );
    assert.equal(Object.getPrototypeOf(counts), null);
    assert.equal(counts.vinahost, 2);
  });

  it('accepts class-instance clients, ignores polluted Object.prototype.rpc/from, and preserves non-plain DB errors', async () => {
    class ClassSupabaseClient implements ServiceProviderDirectoryClient {
      async rpc(fn: string) {
        if (fn === 'get_hosting_provider_type_facets') {
          return {
            data: [{ provider_type: 'vn_hosting_vps', item_count: 5 }],
            error: null,
          };
        }
        return { data: [{ item_id: HOSTING_ITEM_ID }], error: null };
      }
      from(table: string): ServiceProviderDirectoryQuery {
        return makeStubQuery(async (state) => {
          if (table === 'categories') {
            return {
              data: [
                { id: CAT_HOSTING_ID, slug: 'hosting-providers' },
                { id: CAT_VPS_ID, slug: 'vps-hosting' },
              ],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_HOSTING_ID) {
            return { data: [{ id: ORG_ID, slug: 'vinahost' }], error: null };
          }
          if (table === 'item_relations') {
            return {
              data: [{ target_item_id: ORG_ID, source_item_id: PLAN_ID_1 }],
              error: null,
            };
          }
          if (table === 'items' && state.eqs.category_id === CAT_VPS_ID) {
            return {
              data: [{ id: PLAN_ID_1, category_id: CAT_VPS_ID }],
              error: null,
            };
          }
          return { data: [], error: null };
        });
      }
    }

    const classClient = new ClassSupabaseClient();
    assert.deepEqual(
      await getHostingProviderTypeFacets({ client: classClient }),
      [{ hosting_provider_type: 'vn_hosting_vps', provider_count: 5 }]
    );
    assert.deepEqual(
      await getHostingProviderItemIdsByType('vn_hosting_vps', {
        client: classClient,
      }),
      [HOSTING_ITEM_ID]
    );
    const classCounts = await getProviderServiceCountsBatch(
      'hosting-providers',
      ['vinahost'],
      { client: classClient }
    );
    assert.equal(classCounts.vinahost, 1);

    // Polluted Object.prototype.rpc / from must NOT be invoked via { client: {} }
    const objProto = Object.prototype as Record<string, unknown>;
    const prevRpc = Object.getOwnPropertyDescriptor(objProto, 'rpc');
    const prevFrom = Object.getOwnPropertyDescriptor(objProto, 'from');
    let pollutedRpcCalled = false;
    let pollutedFromCalled = false;
    try {
      Object.defineProperty(objProto, 'rpc', {
        configurable: true,
        writable: true,
        value: async () => {
          pollutedRpcCalled = true;
          return { data: [], error: null };
        },
      });
      Object.defineProperty(objProto, 'from', {
        configurable: true,
        writable: true,
        value: () => {
          pollutedFromCalled = true;
          return makeStubQuery(async () => ({ data: [], error: null }));
        },
      });

      await assert.rejects(() =>
        getHostingProviderTypeFacets({
          client: {} as ServiceProviderDirectoryClient,
        })
      );
      await assert.rejects(() =>
        getProviderServiceCountsBatch('hosting-providers', ['vinahost'], {
          client: {} as ServiceProviderDirectoryClient,
        })
      );
      assert.equal(pollutedRpcCalled, false);
      assert.equal(pollutedFromCalled, false);
    } finally {
      if (prevRpc) Object.defineProperty(objProto, 'rpc', prevRpc);
      else delete objProto.rpc;
      if (prevFrom) Object.defineProperty(objProto, 'from', prevFrom);
      else delete objProto.from;
    }

    // Non-plain truthy DB errors (Error instance, string, lone-surrogate Error) must throw RateDataUnavailableError
    const errInstanceClient = createStubClient({
      rpc: async () => ({
        data: null,
        error: new Error('db down') as unknown as { message: string },
      }),
    });
    await assert.rejects(
      () => getHostingProviderTypeFacets({ client: errInstanceClient }),
      (err: unknown) =>
        err instanceof RateDataUnavailableError &&
        err.message.includes('db down')
    );

    const errStringClient = createStubClient({
      rpc: async () => ({
        data: null,
        error: 'db timeout' as unknown as { message: string },
      }),
    });
    await assert.rejects(
      () => getTelecomProviderTypeFacets({ client: errStringClient }),
      (err: unknown) =>
        err instanceof RateDataUnavailableError &&
        err.message.includes('db timeout')
    );

    const errSurrogateInstanceClient = createStubClient({
      rpc: async () => ({
        data: null,
        error: new Error('db\uD83D down\uDE00') as unknown as {
          message: string;
        },
      }),
    });
    await assert.rejects(
      () =>
        getHostingProviderTypeFacets({ client: errSurrogateInstanceClient }),
      (err: unknown) =>
        err instanceof RateDataUnavailableError &&
        !LONE_SURROGATE_RE.test(err.message) &&
        err.message.includes('db down')
    );

    // PostgrestError-like Error instance with missing-schema code still degrades cleanly to []
    const missingSchemaErrInstance = Object.assign(new Error('missing rpc'), {
      code: 'PGRST202',
    });
    const missingSchemaClient = createStubClient({
      rpc: async () => ({
        data: null,
        error: missingSchemaErrInstance as unknown as { message: string },
      }),
    });
    assert.deepEqual(
      await getHostingProviderTypeFacets({ client: missingSchemaClient }),
      []
    );

    // Revoked Proxy as DB error must reject cleanly with RateDataUnavailableError (no uncaught TypeError)
    const revErr = Proxy.revocable({}, {});
    revErr.revoke();
    const revokedErrorClient = createStubClient({
      rpc: async () => ({
        data: null,
        error: revErr.proxy as unknown as { message: string },
      }),
    });
    await assert.rejects(
      () => getHostingProviderTypeFacets({ client: revokedErrorClient }),
      RateDataUnavailableError
    );
  });
});
