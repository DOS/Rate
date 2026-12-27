import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHoleWatch } from './sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import type { MerchantSummary } from '@/lib/rate-domain';
import {
  getBankItemIdsByType,
  getBankProductCountsBatch,
  getBankTypeFacets,
  getCachedBankProductCountsBatch,
  normalizeBankTypeFacets,
  sanitizeBankType,
  type BankDirectoryClient,
  type BankDirectoryQuery,
} from '@/lib/bank-directory';
import {
  DEFAULT_MERCHANT_DIRECTORY_FILTERS,
  filterMerchantDirectory,
  merchantDirectoryFilterParams,
  pageMerchantDirectory,
  parseMerchantDirectoryFilters,
  summarizeMerchantDirectory,
  type MerchantDirectoryFilters,
} from '@/lib/merchant-directory';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const CAT_BANKS_ID = 'cccc1111-1111-4111-8111-000000003131';
const CAT_CARDS_ID = 'cccc2222-1111-4111-8111-000000003131';
const CAT_SAVINGS_ID = 'cccc3333-1111-4111-8111-000000003131';
const BANK_ORG_ID = '11111111-1111-4111-8111-000000003131';
const PRODUCT_ID_1 = '22222222-1111-4111-8111-000000003131';
const PRODUCT_ID_2 = '22222222-2222-4222-8222-000000003131';
const BANK_ITEM_ID_1 = 'aaaa1111-1111-4111-8111-000000003131';
const BANK_ITEM_ID_2 = 'bbbb1111-1111-4111-8111-000000003131';

function createStubBankClient(handlers: {
  rpc?: (
    fn: string,
    params?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
  }>;
  from?: (table: string) => BankDirectoryQuery;
}): BankDirectoryClient {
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
): BankDirectoryQuery {
  const state: {
    eqs: Record<string, unknown>;
    ins: Record<string, readonly unknown[]>;
  } = {
    eqs: {},
    ins: {},
  };
  const q: BankDirectoryQuery = {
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

class FakeBankRecord {
  bank_type = 'state_owned';
  bank_count = 5;
  count = 5;
  item_id = BANK_ITEM_ID_1;
  id = CAT_BANKS_ID;
  slug = 'banks';
  target_item_id = BANK_ORG_ID;
  source_item_id = PRODUCT_ID_1;
  category_id = CAT_CARDS_ID;
  code = 'PGRST202';
  status = 404;
  message = 'schema cache miss';
  data = [{ bank_type: 'state_owned', count: 5 }];
  error = null;
}

class FakeMerchantRecord {
  id = 'class-merchant';
  platform = 'shopee';
  platform_shop_id = 'shop-class';
  name = 'Class Merchant';
  slug = 'class-merchant';
  is_official = true;
  trust_score = 95;
  review_risk_score = 5;
  product_count = 50;
  follower_count = 5000;
  review_risk_breakdown = { total_reviews: 20 };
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

function makeMerchant(
  overrides: Record<string, unknown> = {}
): MerchantSummary {
  return {
    id: 'm-1',
    platform: 'shopee',
    platform_shop_id: 'shop-1',
    name: 'Alpha Shop',
    slug: 'alpha-shop',
    url: null,
    is_official: true,
    rating_star: 4.8,
    follower_count: 1000,
    dosafe_risk_score: 5,
    review_risk_score: 10,
    risk_score: 10,
    trust_score: 90,
    product_count: 25,
    min_price: null,
    max_price: null,
    review_risk_breakdown: { total_reviews: 20 },
    updated_at: null,
    ...overrides,
  } as unknown as MerchantSummary;
}

describe('merchant-directory and bank-directory hardening guards (DOS/Rate#3131)', () => {
  it('stays client-safe with zero node:* imports and zero em/en-dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const relPath of [
      '../merchant-directory.ts',
      '../bank-directory.ts',
    ]) {
      const src = readFileSync(path.resolve(dir, relPath), 'utf8');
      assert.doesNotMatch(src, /['"]node:/);
      assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
    }
  });

  describe('bank-directory guards', () => {
    it('accepts class-instance SupabaseClient, rejects { client: {} } under polluted Object.prototype, and preserves non-plain DB errors', async () => {
      class ClassSupabaseBankClient implements BankDirectoryClient {
        async rpc(fn: string) {
          if (fn === 'get_bank_type_facets') {
            return {
              data: [{ bank_type: 'state_owned', count: 4 }],
              error: null,
            };
          }
          return { data: [{ item_id: BANK_ITEM_ID_1 }], error: null };
        }
        from(table: string): BankDirectoryQuery {
          return makeStubQuery(async (state) => {
            if (table === 'categories') {
              return {
                data: [
                  { id: CAT_BANKS_ID, slug: 'banks' },
                  { id: CAT_CARDS_ID, slug: 'credit-cards' },
                  { id: CAT_SAVINGS_ID, slug: 'bank-savings' },
                ],
                error: null,
              };
            }
            if (table === 'items' && state.eqs.category_id === CAT_BANKS_ID) {
              return {
                data: [{ id: BANK_ORG_ID, slug: 'vietcombank' }],
                error: null,
              };
            }
            if (table === 'item_relations') {
              return {
                data: [
                  { target_item_id: BANK_ORG_ID, source_item_id: PRODUCT_ID_1 },
                ],
                error: null,
              };
            }
            if (table === 'items') {
              return {
                data: [{ id: PRODUCT_ID_1, category_id: CAT_CARDS_ID }],
                error: null,
              };
            }
            return { data: [], error: null };
          });
        }
      }

      const classClient = new ClassSupabaseBankClient();
      assert.deepEqual(await getBankTypeFacets({ client: classClient }), [
        { bank_type: 'state_owned', bank_count: 4 },
      ]);
      assert.deepEqual(
        await getBankItemIdsByType('state_owned', { client: classClient }),
        [BANK_ITEM_ID_1]
      );
      const classCounts = await getBankProductCountsBatch(['vietcombank'], {
        client: classClient,
      });
      assert.equal(Object.getPrototypeOf(classCounts), null);
      assert.equal(classCounts.vietcombank, 1);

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
          getBankTypeFacets({ client: {} as BankDirectoryClient })
        );
        await assert.rejects(() =>
          getBankProductCountsBatch(['vietcombank'], {
            client: {} as BankDirectoryClient,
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

      // Truthy non-plain DB errors (Error instance, string, lone-surrogate Error, revoked Proxy)
      const errInstanceClient = createStubBankClient({
        rpc: async () => ({
          data: null,
          error: new Error('bank db down') as unknown as { message: string },
        }),
      });
      await assert.rejects(
        () => getBankTypeFacets({ client: errInstanceClient }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          err.message.includes('bank db down')
      );

      const errStringClient = createStubBankClient({
        rpc: async () => ({
          data: null,
          error: 'bank timeout' as unknown as { message: string },
        }),
      });
      await assert.rejects(
        () => getBankItemIdsByType('state_owned', { client: errStringClient }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          err.message.includes('bank timeout')
      );

      const errSurrogateClient = createStubBankClient({
        rpc: async () => ({
          data: null,
          error: new Error('bank\uD83D failure\uDE00') as unknown as {
            message: string;
          },
        }),
      });
      await assert.rejects(
        () => getBankTypeFacets({ client: errSurrogateClient }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          !LONE_SURROGATE_RE.test(err.message) &&
          err.message.includes('bank failure')
      );

      // PostgrestError-like Error instance with missing-schema code degrades cleanly to []
      const missingSchemaErr = Object.assign(new Error('missing rpc'), {
        code: 'PGRST202',
      });
      const missingSchemaClient = createStubBankClient({
        rpc: async () => ({
          data: null,
          error: missingSchemaErr as unknown as { message: string },
        }),
      });
      assert.deepEqual(
        await getBankTypeFacets({ client: missingSchemaClient }),
        []
      );

      // Revoked Proxy DB error rejects cleanly with RateDataUnavailableError
      const revErr = Proxy.revocable({}, {});
      revErr.revoke();
      const revokedErrClient = createStubBankClient({
        rpc: async () => ({
          data: null,
          error: revErr.proxy as unknown as { message: string },
        }),
      });
      await assert.rejects(
        () => getBankTypeFacets({ client: revokedErrClient }),
        RateDataUnavailableError
      );
    });

    it('rejects non-plain records, revoked Proxies, and survives throwing getters', async () => {
      const revObj = Proxy.revocable({}, {});
      revObj.revoke();
      const revArr = Proxy.revocable([], {});
      revArr.revoke();

      const badRecords: unknown[] = [
        null,
        undefined,
        42,
        'text',
        true,
        Object.assign(new Date(), { bank_type: 'state_owned', count: 5 }),
        Object.assign(new Map(), { bank_type: 'joint_stock', count: 4 }),
        Object.assign(new Set(), { bank_type: 'foreign', count: 3 }),
        Object.assign(/abc/, { bank_type: 'digital_bank', count: 2 }),
        new FakeBankRecord(),
        Object.assign(Object.create({ inherited: true }), {
          bank_type: 'state_owned',
          count: 7,
        }),
        revObj.proxy,
      ];

      assert.deepEqual(normalizeBankTypeFacets(badRecords), []);

      for (const badArr of [revArr.proxy, new Date(), new Map(), null, 123]) {
        assert.deepEqual(normalizeBankTypeFacets(badArr), []);
        const counts = await getBankProductCountsBatch(
          badArr as unknown as readonly string[],
          { client: createStubBankClient({}) }
        );
        assert.equal(Object.getPrototypeOf(counts), null);
        assert.equal(Object.keys(counts).length, 0);

        const cachedCounts = await getCachedBankProductCountsBatch(
          badArr as unknown as readonly string[]
        );
        assert.equal(Object.getPrototypeOf(cachedCounts), null);
        assert.equal(Object.keys(cachedCounts).length, 0);
      }

      // Throwing getters on facet rows, array slots, and RPC errors
      const throwingFacetRow = makeThrowingRecord([
        'bank_type',
        'bank_count',
        'count',
      ]);
      assert.deepEqual(
        normalizeBankTypeFacets([
          throwingFacetRow,
          { bank_type: 'state_owned', bank_count: 4 },
        ]),
        [{ bank_type: 'state_owned', bank_count: 4 }]
      );

      const throwingArray = makeThrowingSlotArray({
        bank_type: 'digital_bank',
        count: 3,
      });
      assert.deepEqual(normalizeBankTypeFacets(throwingArray), [
        { bank_type: 'digital_bank', bank_count: 3 },
      ]);

      const throwingErrClient = createStubBankClient({
        rpc: async () => ({
          data: null,
          error: makeThrowingRecord([
            'code',
            'message',
            'status',
          ]) as unknown as {
            message: string;
          },
        }),
      });
      await assert.rejects(
        () => getBankTypeFacets({ client: throwingErrClient }),
        RateDataUnavailableError
      );
    });

    it('ignores prototype pollution, Object.prototype.get/set, and Array.prototype[0] setters', async () => {
      const objProto = Object.prototype as Record<string, unknown>;
      const arrProto = Array.prototype as unknown as Record<string, unknown>;
      const keysToRestore: Array<[object, PropertyKey]> = [
        [objProto, 'bank_type'],
        [objProto, 'bank_count'],
        [objProto, 'item_id'],
        [objProto, 'get'],
        [objProto, 'set'],
        [arrProto, '0'],
      ];
      const prevDescriptors = keysToRestore.map(
        ([target, key]) =>
          [target, key, Object.getOwnPropertyDescriptor(target, key)] as const
      );

      const stubClient = createStubBankClient({
        rpc: async () => ({
          data: [{ item_id: BANK_ITEM_ID_1 }],
          error: null,
        }),
        from: (table) =>
          makeStubQuery(async (state) => {
            if (table === 'categories') {
              return {
                data: [
                  { id: CAT_BANKS_ID, slug: 'banks' },
                  { id: CAT_CARDS_ID, slug: 'credit-cards' },
                ],
                error: null,
              };
            }
            if (table === 'items' && state.eqs.category_id === CAT_BANKS_ID) {
              return {
                data: [{ id: BANK_ORG_ID, slug: 'vietcombank' }],
                error: null,
              };
            }
            if (table === 'item_relations') {
              return {
                data: [
                  { target_item_id: BANK_ORG_ID, source_item_id: PRODUCT_ID_1 },
                ],
                error: null,
              };
            }
            if (table === 'items') {
              return {
                data: [{ id: PRODUCT_ID_1, category_id: CAT_CARDS_ID }],
                error: null,
              };
            }
            return { data: [], error: null };
          }),
      });

      let sparseResult: unknown;
      let facets: unknown;
      let ids: unknown;
      let counts: Record<string, number> | undefined;

      try {
        Object.defineProperty(arrProto, '0', {
          configurable: true,
          get() {
            return { bank_type: 'foreign', bank_count: 99 };
          },
          set() {
            throw new Error('Array.prototype[0] setter trap');
          },
        });
        Object.defineProperty(objProto, 'bank_type', {
          value: 'foreign',
          writable: true,
          configurable: true,
        });
        Object.defineProperty(objProto, 'bank_count', {
          value: 99,
          writable: true,
          configurable: true,
        });
        Object.defineProperty(objProto, 'item_id', {
          value: BANK_ITEM_ID_2,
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

        sparseResult = normalizeBankTypeFacets(new Array(3));
        facets = normalizeBankTypeFacets([
          {},
          { bank_type: 'state_owned', bank_count: 4 },
        ]);
      } finally {
        for (const [target, key, desc] of prevDescriptors) {
          if (desc) Object.defineProperty(target, key, desc);
          else delete (target as Record<PropertyKey, unknown>)[key];
        }
      }

      try {
        Object.defineProperty(objProto, 'item_id', {
          value: BANK_ITEM_ID_2,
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

        ids = await getBankItemIdsByType('state_owned', { client: stubClient });
        counts = await getBankProductCountsBatch(['vietcombank'], {
          client: stubClient,
        });
      } finally {
        for (const [target, key, desc] of prevDescriptors) {
          if (desc) Object.defineProperty(target, key, desc);
          else delete (target as Record<PropertyKey, unknown>)[key];
        }
      }

      assert.deepEqual(sparseResult, []);
      assert.deepEqual(facets, [{ bank_type: 'state_owned', bank_count: 4 }]);
      assert.deepEqual(ids, [BANK_ITEM_ID_1]);
      assert.ok(counts);
      assert.equal(Object.getPrototypeOf(counts), null);
      assert.equal(counts.vietcombank, 1);
    });

    it('handles sparse huge arrays without scanning holes', async () => {
      const watch = createHoleWatch();

      const rawFacets = new Array<unknown>(10_000_000);
      rawFacets[9_999_999] = { bank_type: 'state_owned', count: 4 };
      const hugeFacets = watch.track(rawFacets);

      const rawUuids = new Array<unknown>(10_000_000);
      rawUuids[9_999_999] = { item_id: BANK_ITEM_ID_1 };
      const hugeUuids = watch.track(rawUuids);

      const rawSlugs = new Array<string>(10_000_000);
      rawSlugs[9_999_999] = 'vietcombank';
      const hugeSlugs = watch.track(rawSlugs);

      const rawInvalidSlugs = new Array<string>(10_000_000);
      rawInvalidSlugs[9_999_999] = '__proto__';
      const hugeInvalidSlugs = watch.track(rawInvalidSlugs);

      const rawCatRows = new Array<unknown>(10_000_000);
      rawCatRows[9_999_998] = { id: CAT_BANKS_ID, slug: 'banks' };
      rawCatRows[9_999_999] = { id: CAT_CARDS_ID, slug: 'credit-cards' };
      const hugeCatRows = watch.track(rawCatRows);

      const rawBankRows = new Array<unknown>(10_000_000);
      rawBankRows[9_999_999] = { id: BANK_ORG_ID, slug: 'vietcombank' };
      const hugeBankRows = watch.track(rawBankRows);

      const rawRelRows = new Array<unknown>(10_000_000);
      rawRelRows[9_999_999] = {
        target_item_id: BANK_ORG_ID,
        source_item_id: PRODUCT_ID_1,
      };
      const hugeRelRows = watch.track(rawRelRows);

      const rawSourceRows = new Array<unknown>(10_000_000);
      rawSourceRows[9_999_999] = {
        id: PRODUCT_ID_1,
        category_id: CAT_CARDS_ID,
      };
      const hugeSourceRows = watch.track(rawSourceRows);

      const sparseClient = createStubBankClient({
        rpc: async () => ({ data: hugeUuids, error: null }),
        from: (table) =>
          makeStubQuery(async (state) => {
            if (table === 'categories')
              return { data: hugeCatRows, error: null };
            if (table === 'items' && state.eqs.category_id === CAT_BANKS_ID) {
              return { data: hugeBankRows, error: null };
            }
            if (table === 'item_relations') {
              return { data: hugeRelRows, error: null };
            }
            if (table === 'items') {
              return { data: hugeSourceRows, error: null };
            }
            return { data: [], error: null };
          }),
      });

      const denseClient = createStubBankClient({
        rpc: async () => ({ data: [{ item_id: BANK_ITEM_ID_1 }], error: null }),
        from: (table) =>
          makeStubQuery(async (state) => {
            if (table === 'categories') {
              return {
                data: [
                  { id: CAT_BANKS_ID, slug: 'banks' },
                  { id: CAT_CARDS_ID, slug: 'credit-cards' },
                ],
                error: null,
              };
            }
            if (table === 'items' && state.eqs.category_id === CAT_BANKS_ID) {
              return {
                data: [{ id: BANK_ORG_ID, slug: 'vietcombank' }],
                error: null,
              };
            }
            if (table === 'item_relations') {
              return {
                data: [
                  { target_item_id: BANK_ORG_ID, source_item_id: PRODUCT_ID_1 },
                ],
                error: null,
              };
            }
            if (table === 'items') {
              return {
                data: [{ id: PRODUCT_ID_1, category_id: CAT_CARDS_ID }],
                error: null,
              };
            }
            return { data: [], error: null };
          }),
      });

      assert.deepEqual(normalizeBankTypeFacets(hugeFacets), [
        { bank_type: 'state_owned', bank_count: 4 },
      ]);
      // Sparse PostgREST data payloads fail closed in O(present keys) without scanning holes (#5411).
      await assert.rejects(
        () => getBankItemIdsByType('state_owned', { client: sparseClient }),
        RateDataUnavailableError
      );
      await assert.rejects(
        () => getBankProductCountsBatch(hugeSlugs, { client: sparseClient }),
        RateDataUnavailableError
      );
      // Sparse caller slug input succeeds against dense DB rows without scanning holes.
      const counts = await getBankProductCountsBatch(hugeSlugs, {
        client: denseClient,
      });
      assert.equal(counts.vietcombank, 1);

      const cachedEmpty =
        await getCachedBankProductCountsBatch(hugeInvalidSlugs);
      assert.equal(Object.keys(cachedEmpty).length, 0);

      assert.ok(watch.indexReads > 0, 'tracked arrays must be read');
      watch.assertNoHoleScan();
    });

    it('guards -0, NaN, Infinity, non-decimal prefixes, Symbols, and lone surrogates', async () => {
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
        `5\uD83D`,
        '',
        '   ',
        Symbol('s'),
        true,
        10n,
        throwingCoerce,
        {},
        [5],
      ];

      assert.deepEqual(
        normalizeBankTypeFacets(
          badCounts.map((count) => ({ bank_type: 'state_owned', count }))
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
        ['state_owned'],
        'state_owned\uD83D',
      ]) {
        assert.equal(sanitizeBankType(bad), null);
      }

      // Valid decimal string & null-prototype parity
      const nullFacet = Object.assign(Object.create(null), {
        bank_type: 'joint_stock',
        count: '12.8',
      });
      assert.deepEqual(normalizeBankTypeFacets([nullFacet]), [
        { bank_type: 'joint_stock', bank_count: 12 },
      ]);
      assert.equal(PRODUCT_ID_2.length, 36);
    });
  });

  describe('merchant-directory guards', () => {
    it('rejects non-plain records, revoked Proxies, and survives throwing getters and callbacks', () => {
      const revObj = Proxy.revocable({}, {});
      revObj.revoke();
      const revArr = Proxy.revocable([], {});
      revArr.revoke();

      // Throwing getter callback in parseMerchantDirectoryFilters
      assert.deepEqual(
        parseMerchantDirectoryFilters(() => {
          throw new Error('boom:get');
        }),
        DEFAULT_MERCHANT_DIRECTORY_FILTERS
      );

      // Revoked Proxy and throwing getters on filters
      assert.equal(
        merchantDirectoryFilterParams(
          revObj.proxy as unknown as MerchantDirectoryFilters
        ).toString(),
        ''
      );
      const throwingFilters = makeThrowingRecord([
        'query',
        'platform',
        'officialOnly',
        'riskTier',
        'seedingTier',
        'sortBy',
      ]) as unknown as MerchantDirectoryFilters;
      assert.equal(
        merchantDirectoryFilterParams(throwingFilters).toString(),
        ''
      );

      // Built-ins, class instances, and revoked Proxies are excluded from merchants
      const badMerchants: unknown[] = [
        null,
        undefined,
        123,
        'merchant',
        Object.assign(new Date(), {
          id: 'date',
          platform: 'shopee',
          trust_score: 90,
        }),
        Object.assign(new Map(), {
          id: 'map',
          platform: 'shopee',
          trust_score: 90,
        }),
        Object.assign(new Set(), {
          id: 'set',
          platform: 'shopee',
          trust_score: 90,
        }),
        Object.assign(/abc/, {
          id: 're',
          platform: 'shopee',
          trust_score: 90,
        }),
        new FakeMerchantRecord(),
        revObj.proxy,
      ];

      const validMerchant = makeMerchant({ id: 'valid-1' });
      const summary = summarizeMerchantDirectory([
        ...(badMerchants as MerchantSummary[]),
        validMerchant,
      ]);
      assert.equal(summary.total, 1);
      assert.equal(summary.official, 1);
      assert.equal(summary.safe, 1);
      assert.equal(summary.avgTrust, 90);
      assert.deepEqual(summary.platformCounts, { shopee: 1 });

      const filtered = filterMerchantDirectory(
        [...(badMerchants as MerchantSummary[]), validMerchant],
        throwingFilters
      );
      assert.equal(filtered.length, 1);
      assert.equal((filtered[0] as unknown as { id: string }).id, 'valid-1');

      // Revoked Proxy array returns empty results cleanly
      assert.deepEqual(
        summarizeMerchantDirectory(
          revArr.proxy as unknown as MerchantSummary[]
        ),
        {
          total: 0,
          official: 0,
          safe: 0,
          avgTrust: null,
          platformCounts: {},
        }
      );
      assert.deepEqual(
        filterMerchantDirectory(
          revArr.proxy as unknown as MerchantSummary[],
          DEFAULT_MERCHANT_DIRECTORY_FILTERS
        ),
        []
      );
      assert.deepEqual(
        pageMerchantDirectory(
          revArr.proxy as unknown as MerchantSummary[],
          DEFAULT_MERCHANT_DIRECTORY_FILTERS,
          0,
          10
        ),
        { items: [], matched: 0, offset: 0 }
      );

      // Throwing getters on merchant fields and array slots
      const throwingMerchant = makeThrowingRecord([
        'platform',
        'is_official',
        'trust_score',
        'review_risk_score',
        'review_risk_breakdown',
        'product_count',
        'follower_count',
        'name',
        'platform_shop_id',
        'slug',
      ]) as unknown as MerchantSummary;
      const throwingSlotMerchants = makeThrowingSlotArray(
        validMerchant
      ) as MerchantSummary[];

      const slotSummary = summarizeMerchantDirectory(throwingSlotMerchants);
      assert.equal(slotSummary.total, 1);
      const throwingSummary = summarizeMerchantDirectory([
        throwingMerchant,
        validMerchant,
      ]);
      assert.equal(throwingSummary.total, 2);
      assert.equal(throwingSummary.official, 1);
      assert.equal(throwingSummary.safe, 1);

      const throwingFiltered = filterMerchantDirectory(
        [throwingMerchant, validMerchant],
        {
          ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
          query: 'alpha',
          platform: 'shopee',
          officialOnly: true,
          riskTier: 'safe',
          seedingTier: 'low',
          sortBy: 'seeding_asc',
        }
      );
      assert.equal(throwingFiltered.length, 1);
      assert.equal(
        (throwingFiltered[0] as unknown as { id: string }).id,
        'valid-1'
      );
    });

    it('ignores prototype pollution, Object.prototype.get/set, and Array.prototype[0] setters', () => {
      const objProto = Object.prototype as Record<string, unknown>;
      const arrProto = Array.prototype as unknown as Record<string, unknown>;
      const keysToRestore: Array<[object, PropertyKey]> = [
        [objProto, 'platform'],
        [objProto, 'is_official'],
        [objProto, 'trust_score'],
        [objProto, 'shopee'],
        [objProto, 'get'],
        [objProto, 'set'],
        [arrProto, '0'],
      ];
      const prevDescriptors = keysToRestore.map(
        ([target, key]) =>
          [target, key, Object.getOwnPropertyDescriptor(target, key)] as const
      );

      const validMerchant = makeMerchant({ id: 'pollute-safe' });
      let summaryResult:
        ReturnType<typeof summarizeMerchantDirectory> | undefined;
      let pageResult: ReturnType<typeof pageMerchantDirectory> | undefined;

      try {
        Object.defineProperty(arrProto, '0', {
          configurable: true,
          get() {
            return makeMerchant({ id: 'from-proto' });
          },
          set() {
            throw new Error('Array.prototype[0] setter trap');
          },
        });
        Object.defineProperty(objProto, 'platform', {
          value: 'lazada',
          writable: true,
          configurable: true,
        });
        Object.defineProperty(objProto, 'is_official', {
          value: true,
          writable: true,
          configurable: true,
        });
        Object.defineProperty(objProto, 'trust_score', {
          value: 99,
          writable: true,
          configurable: true,
        });
        Object.defineProperty(objProto, 'shopee', {
          configurable: true,
          set() {
            throw new Error('Object.prototype.shopee setter trap');
          },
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

        assert.equal(summarizeMerchantDirectory(new Array(3)).total, 0);
        summaryResult = summarizeMerchantDirectory([
          {} as MerchantSummary,
          validMerchant,
        ]);
        pageResult = pageMerchantDirectory(
          [validMerchant],
          DEFAULT_MERCHANT_DIRECTORY_FILTERS,
          0,
          10
        );
      } finally {
        for (const [target, key, desc] of prevDescriptors) {
          if (desc) Object.defineProperty(target, key, desc);
          else delete (target as Record<PropertyKey, unknown>)[key];
        }
      }

      assert.ok(summaryResult);
      assert.equal(summaryResult.total, 2);
      assert.equal(summaryResult.official, 1);
      assert.equal(summaryResult.safe, 1);
      assert.equal(summaryResult.avgTrust, 90);
      assert.deepEqual(summaryResult.platformCounts, { shopee: 1 });
      assert.ok(pageResult);
      assert.equal(pageResult.matched, 1);
      assert.equal(pageResult.items.length, 1);
    });

    it('handles sparse huge arrays without scanning holes', () => {
      const watch = createHoleWatch();

      const rawMerchants = new Array<MerchantSummary>(10_000_000);
      rawMerchants[9_999_999] = makeMerchant({ id: 'sparse-hit' });
      const hugeMerchants = watch.track(rawMerchants);

      const summary = summarizeMerchantDirectory(hugeMerchants);
      assert.equal(summary.total, 1);
      assert.equal(summary.safe, 1);

      const filtered = filterMerchantDirectory(
        hugeMerchants,
        DEFAULT_MERCHANT_DIRECTORY_FILTERS
      );
      assert.equal(filtered.length, 1);
      assert.equal((filtered[0] as unknown as { id: string }).id, 'sparse-hit');

      const page = pageMerchantDirectory(
        hugeMerchants,
        DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        0,
        10
      );
      assert.equal(page.matched, 1);
      assert.equal(page.items.length, 1);

      assert.ok(watch.indexReads > 0, 'tracked sparse array must be read');
      watch.assertNoHoleScan();
    });

    it('normalizes -0, rejects NaN/Infinity/hex strings, and sanitizes lone surrogates', () => {
      const mBadNums = makeMerchant({
        id: 'bad-nums',
        trust_score: -0,
        review_risk_score: Number.NaN,
        product_count: '0x10',
        follower_count: Number.POSITIVE_INFINITY,
        review_risk_breakdown: { total_reviews: Symbol('sym') },
      });
      const mNaN = makeMerchant({
        id: 'nan-trust',
        trust_score: Number.NaN,
        review_risk_score: Number.NEGATIVE_INFINITY,
        product_count: -0,
        follower_count: '0b1010',
      });

      const summary = summarizeMerchantDirectory([mBadNums, mNaN]);
      assert.equal(summary.total, 2);
      assert.equal(summary.avgTrust, 0);
      assert.equal(Object.is(summary.avgTrust, -0), false);

      const page = pageMerchantDirectory(
        [mBadNums, mNaN],
        DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        -0,
        -0
      );
      assert.equal(page.offset, 0);
      assert.equal(Object.is(page.offset, -0), false);
      assert.equal(page.items.length, 0);
      assert.equal(page.matched, 2);

      // Lone surrogates in query are stripped cleanly and repeatedly without regex drift
      for (let i = 0; i < 4; i += 1) {
        const parsed = parseMerchantDirectoryFilters((k) =>
          k === 'q' ? 'Anker\uD83D Mall\uDE00' : null
        );
        assert.equal(parsed.query, 'Anker Mall');
        assert.equal(LONE_SURROGATE_RE.test(parsed.query), false);

        const params = merchantDirectoryFilterParams({
          ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
          query: 'Anker\uD83D Mall\uDE00',
        });
        assert.equal(params.get('q'), 'Anker Mall');
      }
    });
  });
});
