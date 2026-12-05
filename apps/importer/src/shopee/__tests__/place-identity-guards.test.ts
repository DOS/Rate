/**
 * Hardening tests for DOS/Rate#2925: prototype pollution, sparse arrays,
 * non-plain objects, throwing getters, unsafe keys, control chars, and
 * class-based SupabaseClient compatibility in place-identity and place-identity-db.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UNRESOLVED_PROVINCE_CODE,
  findPlaceIdentityMatches,
  pickPlaceSurvivor,
  placeIdentityKey,
  planPlaceDuplicateMerges,
  type PlaceIdentityRow,
} from '../place-identity.js';
import {
  readPublishedPlaceIdentityRows,
  warnPlaceIdentityDuplicates,
} from '../place-identity-db.js';
import type { RateSupabaseClient } from '../types.js';

const ADDR = '15 Đồng Khởi, Bến Nghé, Quận 1, Thành phố Hồ Chí Minh';

function makePlace(over: Partial<PlaceIdentityRow> & { id: string }): PlaceIdentityRow {
  return {
    modelKey: `place:adora-hotel:${over.provinceCode ?? 'hcm'}-${over.id}`,
    slug: `adora-hotel-${over.provinceCode ?? 'hcm'}-${over.id}`,
    name: 'Adora Ben Thanh Hotel',
    categoryId: 'cat-hotels',
    provinceCode: 'hcm',
    address: ADDR,
    geohash7: null,
    createdAt: '2026-11-01T00:00:00Z',
    ...over,
  };
}

class CustomPlaceRow {
  id = 'custom-1';
  modelKey = 'place:adora-hotel:hcm-custom-1';
  slug = 'adora-hotel-hcm-custom-1';
  name = 'Adora Ben Thanh Hotel';
  categoryId = 'cat-hotels';
  provinceCode = 'hcm';
  address = ADDR;
  geohash7 = null;
  createdAt = '2026-11-01T00:00:00Z';
}

function toSafeDescriptor(raw: unknown): PropertyDescriptor {
  const d = Object.create(null) as PropertyDescriptor;
  if (
    raw &&
    typeof raw === 'object' &&
    (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
  ) {
    const src = raw as PropertyDescriptor;
    if (Object.hasOwn(src, 'configurable')) d.configurable = src.configurable;
    if (Object.hasOwn(src, 'enumerable')) d.enumerable = src.enumerable;
    if (Object.hasOwn(src, 'writable')) d.writable = src.writable;
    if (Object.hasOwn(src, 'value')) d.value = src.value;
    if (Object.hasOwn(src, 'get')) d.get = src.get;
    if (Object.hasOwn(src, 'set')) d.set = src.set;
    return d;
  }
  d.value = raw;
  d.configurable = true;
  d.writable = true;
  return d;
}

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  try {
    for (const [key, raw] of Object.entries(arrayEntries)) {
      Object.defineProperty(Array.prototype, key, toSafeDescriptor(raw));
    }
    for (const [key, raw] of Object.entries(objectEntries)) {
      Object.defineProperty(Object.prototype, key, toSafeDescriptor(raw));
    }
    return await fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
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

interface DbCall {
  table: string;
  selectCols: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  range?: [number, number];
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;

  constructor(
    private readonly table: string,
    private readonly selectCols: string,
    private readonly handler: (call: DbCall) => { data: unknown; error: unknown },
    filters: Array<[string, string, unknown]> = []
  ) {
    this.filters = [...filters];
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    const next = new MockClassFilterBuilder(this.table, this.selectCols, this.handler, [
      ...this.filters,
      ['eq', col, val],
    ]);
    next.orderCol = this.orderCol;
    return next;
  }

  in(col: string, vals: unknown[]): MockClassFilterBuilder {
    const next = new MockClassFilterBuilder(this.table, this.selectCols, this.handler, [
      ...this.filters,
      ['in', col, vals],
    ]);
    next.orderCol = this.orderCol;
    return next;
  }

  order(col: string): MockClassFilterBuilder {
    const next = new MockClassFilterBuilder(
      this.table,
      this.selectCols,
      this.handler,
      this.filters
    );
    next.orderCol = col;
    return next;
  }

  range(from: number, to: number): Promise<{ data: unknown; error: unknown }> {
    return Promise.resolve(
      this.handler({
        table: this.table,
        selectCols: this.selectCols,
        filters: this.filters,
        orderCol: this.orderCol,
        range: [from, to],
      })
    );
  }

  then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
    onfulfilled?:
      ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(
      this.handler({
        table: this.table,
        selectCols: this.selectCols,
        filters: this.filters,
        orderCol: this.orderCol,
      })
    ).then(onfulfilled, onrejected);
  }
}

class MockClassQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (call: DbCall) => { data: unknown; error: unknown }
  ) {}

  select(cols: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(this.table, cols, this.handler);
  }
}

class MockClassSupabaseClient {
  public readonly calls: DbCall[] = [];

  constructor(private readonly handler: (call: DbCall) => { data: unknown; error: unknown }) {}

  from(table: string): MockClassQueryBuilder {
    return new MockClassQueryBuilder(table, call => {
      this.calls.push(call);
      return this.handler(call);
    });
  }
}

test('placeIdentityKey guards non-strings, non-plain values, throwing coercers, and control chars', () => {
  const throwingCoercer = {
    get toString() {
      throw new Error('toString should not be called');
    },
    get valueOf() {
      throw new Error('valueOf should not be called');
    },
  };
  const badValues: unknown[] = [
    null,
    undefined,
    123,
    true,
    false,
    {},
    [],
    new Date(),
    new Map(),
    new Set(),
    Symbol('place'),
    throwingCoercer,
    '',
    '   ',
    '\u0000',
    '\u0000\r\n\t\u0085',
  ];
  for (const bad of badValues) {
    assert.equal(placeIdentityKey(bad as unknown as string, ADDR), null);
    assert.equal(placeIdentityKey('Adora Ben Thanh Hotel', bad as unknown as string), null);
  }
  assert.equal(
    placeIdentityKey('Adora\u0000 Ben-Thanh\u0085 Hotel', `${ADDR}\r\n`),
    placeIdentityKey('Adora Ben Thanh Hotel', ADDR)
  );
});

test('pickPlaceSurvivor, planPlaceDuplicateMerges, and findPlaceIdentityMatches guard non-arrays, sparse arrays, non-plain rows, and throwing getters', async () => {
  const located = makePlace({ id: 'a1', provinceCode: 'hcm', createdAt: '2026-11-02T00:00:00Z' });
  const copy = makePlace({
    id: 'b2',
    provinceCode: UNRESOLVED_PROVINCE_CODE,
    createdAt: '2026-11-01T00:00:00Z',
  });

  const nonArrays: unknown[] = [
    null,
    undefined,
    'not-an-array',
    42,
    true,
    { length: 1, 0: located },
    new Map([[0, located]]),
    new Date(),
  ];
  for (const bad of nonArrays) {
    assert.throws(
      () => pickPlaceSurvivor(bad as unknown as PlaceIdentityRow[]),
      /pickPlaceSurvivor needs at least one row/
    );
    assert.deepEqual(planPlaceDuplicateMerges(bad as unknown as PlaceIdentityRow[]), {
      groups: [],
      pairs: [],
      skipped: [],
    });
    assert.deepEqual(findPlaceIdentityMatches(copy, bad as unknown as PlaceIdentityRow[]), []);
  }

  assert.throws(() => pickPlaceSurvivor([]), /pickPlaceSurvivor needs at least one row/);

  const nonPlainRows: unknown[] = [
    null,
    undefined,
    'row',
    123,
    [],
    new Date(),
    new Map(),
    new CustomPlaceRow(),
    { ...located, id: 123 },
    { ...located, id: 'bad\u0000id' },
    { ...located, slug: 'bad\u0000slug' },
    { ...located, modelKey: 'bad\u0000key' },
    { ...located, categoryId: 'bad\u0000cat' },
    { ...located, provinceCode: 'bad\u0000prov' },
    { ...located, address: 999 },
    { ...located, geohash7: 999 },
    { ...located, geohash7: 'w3g\u00001e' },
    { ...located, createdAt: 999 },
    withThrowingGetter({ ...located }, 'provinceCode'),
    withThrowingGetter({ ...located }, 'address'),
    withThrowingGetter({ ...located }, 'slug'),
  ];

  for (const badRow of nonPlainRows) {
    assert.deepEqual(
      findPlaceIdentityMatches(badRow as unknown as PlaceIdentityRow, [located, copy]),
      []
    );
  }

  await withPollutedPrototypes(
    {
      id: 'polluted-id',
      modelKey: 'place:polluted:hcm-polluted',
      slug: 'polluted-slug',
      name: 'Adora Ben Thanh Hotel',
      categoryId: 'cat-hotels',
      provinceCode: 'hcm',
      address: ADDR,
      geohash7: 'w3gvk9z',
      createdAt: '2000-01-01T00:00:00Z',
    },
    {
      0: makePlace({
        id: 'hole-polluted',
        provinceCode: 'hcm',
        createdAt: '1999-01-01T00:00:00Z',
      }),
    },
    () => {
      const sparseWithBadEntries = new Array<unknown>(nonPlainRows.length + 4);
      sparseWithBadEntries[1] = {};
      sparseWithBadEntries[2] = copy;
      nonPlainRows.forEach((bad, idx) => {
        sparseWithBadEntries[idx + 3] = bad;
      });
      sparseWithBadEntries[sparseWithBadEntries.length - 1] = located;

      // Also test a throwing index getter inside an array.
      Object.defineProperty(sparseWithBadEntries, 0, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error('index 0 exploded');
        },
      });

      const survivor = pickPlaceSurvivor(sparseWithBadEntries as unknown as PlaceIdentityRow[]);
      assert.equal(survivor.id, 'a1');

      const plan = planPlaceDuplicateMerges(sparseWithBadEntries as unknown as PlaceIdentityRow[]);
      const baseline = planPlaceDuplicateMerges([copy, located]);
      assert.deepEqual(plan, baseline);
      assert.equal(plan.groups.length, 1);
      assert.equal(plan.pairs.length, 1);
      assert.equal(plan.pairs[0]!.oldKey, copy.modelKey);
      assert.equal(plan.pairs[0]!.newKey, located.modelKey);

      // Omitted optional geohash7 must not read polluted Object.prototype.geohash7.
      const cleanNoGeo = {
        id: 'no-geo-1',
        modelKey: 'place:adora:vn-no-geo-1',
        slug: 'adora-vn-no-geo-1',
        name: 'Adora Ben Thanh Hotel',
        categoryId: 'cat-hotels',
        provinceCode: 'vn',
        address: ADDR,
        createdAt: '2026-11-01T00:00:00Z',
      } as unknown as PlaceIdentityRow;
      const matches = findPlaceIdentityMatches(
        cleanNoGeo,
        sparseWithBadEntries as unknown as PlaceIdentityRow[]
      );
      assert.deepEqual(
        matches.map(m => m.id),
        ['b2', 'a1']
      );

      // Array Proxy with throwing length getter fails closed.
      const throwingLengthArray = new Proxy([] as unknown[], {
        get(_target, prop) {
          if (prop === 'length') {
            throw new Error('length getter exploded');
          }
          return undefined;
        },
      });
      assert.throws(
        () => pickPlaceSurvivor(throwingLengthArray as unknown as PlaceIdentityRow[]),
        /pickPlaceSurvivor needs at least one row/
      );
    }
  );
});

test('planPlaceDuplicateMerges and findPlaceIdentityMatches handle unsafe object keys via Map and Set', () => {
  const unsafeCategories = ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty'];
  const rows: PlaceIdentityRow[] = [];
  for (const cat of unsafeCategories) {
    rows.push(
      makePlace({
        id: `${cat}-1`,
        categoryId: cat,
        provinceCode: 'hcm',
        slug: `${cat}-hcm`,
        modelKey: `place:${cat}:hcm-1`,
      }),
      makePlace({
        id: `${cat}-2`,
        categoryId: cat,
        provinceCode: 'vn',
        slug: `${cat}-vn`,
        modelKey: `place:${cat}:vn-2`,
      })
    );
  }
  const plan = planPlaceDuplicateMerges(rows);
  assert.equal(plan.groups.length, unsafeCategories.length);
  assert.equal(plan.pairs.length, unsafeCategories.length);
  assert.deepEqual(plan.skipped, []);

  for (const cat of unsafeCategories) {
    const subject = rows.find(r => r.id === `${cat}-2`)!;
    const matches = findPlaceIdentityMatches(subject, rows);
    assert.deepEqual(
      matches.map(m => m.id),
      [`${cat}-1`]
    );
  }
});

test('readPublishedPlaceIdentityRows and warnPlaceIdentityDuplicates support class-based SupabaseClient and resist prototype pollution', async () => {
  const located = makePlace({ id: 'm1', provinceCode: 'hcm', createdAt: '2026-11-02T00:00:00Z' });
  const copy = makePlace({ id: 'm2', provinceCode: 'vn', createdAt: '2026-11-01T00:00:00Z' });
  const unrelated = makePlace({
    id: 'm3',
    name: 'Caravelle Saigon',
    address: '19 Lam Sơn, Bến Nghé, Quận 1, Thành phố Hồ Chí Minh',
  });

  const masterRows = [
    {
      id: located.id,
      model_key: located.modelKey,
      slug: located.slug,
      name: located.name,
      category_id: located.categoryId,
      created_at: located.createdAt,
      status: 'published',
      entity_type: 'place',
    },
    {
      id: copy.id,
      model_key: copy.modelKey,
      slug: copy.slug,
      name: copy.name,
      category_id: copy.categoryId,
      created_at: copy.createdAt,
      status: 'published',
      entity_type: 'place',
    },
    {
      id: unrelated.id,
      model_key: unrelated.modelKey,
      slug: unrelated.slug,
      name: unrelated.name,
      category_id: unrelated.categoryId,
      created_at: unrelated.createdAt,
      status: 'published',
      entity_type: 'place',
    },
  ];
  const detailRows = [
    {
      master_id: located.id,
      province_code: located.provinceCode,
      address: located.address,
      geohash7: located.geohash7,
    },
    {
      master_id: copy.id,
      province_code: copy.provinceCode,
      address: copy.address,
      geohash7: copy.geohash7,
    },
    {
      master_id: unrelated.id,
      province_code: unrelated.provinceCode,
      address: unrelated.address,
      geohash7: unrelated.geohash7,
    },
  ];

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      in: () => {
        throw new Error('polluted Object.prototype.in called');
      },
      order: () => {
        throw new Error('polluted Object.prototype.order called');
      },
      range: () => {
        throw new Error('polluted Object.prototype.range called');
      },
      error: { message: 'polluted Object.prototype.error' },
      data: [{ id: 'polluted-master' }],
      status: 'published',
      geohash7: 'w3gvk9z',
    },
    {
      0: {
        id: 'polluted-hole-master',
        model_key: 'place:polluted:hcm-hole',
        slug: 'polluted-hole',
        name: 'Adora Ben Thanh Hotel',
        category_id: 'cat-hotels',
        created_at: '2026-01-01T00:00:00Z',
        status: 'published',
      },
    },
    async () => {
      const db = new MockClassSupabaseClient(call => {
        if (call.table === 'master_products') {
          const inVals = call.filters.find(([op]) => op === 'in')?.[2] as string[] | undefined;
          let matched = masterRows;
          if (inVals) {
            const idSet = new Set(inVals);
            matched = matched.filter(r => idSet.has(r.id));
          }
          // Inject sparse hole, non-plain Date row, throwing-getter row, and missing-id row.
          const sparse = new Array<unknown>(matched.length + 5);
          sparse[1] = new Date();
          sparse[2] = withThrowingGetter({ ...matched[0] }, 'id');
          sparse[3] = { model_key: 'missing-id' };
          matched.forEach((row, idx) => {
            sparse[idx + 4] = row;
          });
          const [from, to] =
            Object.hasOwn(call, 'range') && call.range ? call.range : [0, sparse.length - 1];
          return { data: sparse.slice(from, to + 1), error: undefined };
        }
        if (call.table === 'place_details') {
          const eqAddr = call.filters.find(([op, col]) => op === 'eq' && col === 'address')?.[2];
          let matched = detailRows;
          if (typeof eqAddr === 'string') {
            matched = matched.filter(d => d.address === eqAddr);
          }
          const sparse = new Array<unknown>(matched.length + 2);
          sparse[1] = new CustomPlaceRow();
          matched.forEach((row, idx) => {
            sparse[idx + 2] = row;
          });
          const [from, to] =
            Object.hasOwn(call, 'range') && call.range ? call.range : [0, sparse.length - 1];
          return { data: sparse.slice(from, to + 1), error: undefined };
        }
        return { data: [], error: null };
      });

      const published = await readPublishedPlaceIdentityRows(db as unknown as RateSupabaseClient);
      assert.deepEqual(
        published.map(r => r.id),
        ['m1', 'm2', 'm3']
      );
      const plan = planPlaceDuplicateMerges(published);
      assert.equal(plan.groups.length, 1);
      assert.equal(plan.pairs[0]!.oldKey, copy.modelKey);
      assert.equal(plan.pairs[0]!.newKey, located.modelKey);

      const dupSlugs = await warnPlaceIdentityDuplicates(
        db as unknown as RateSupabaseClient,
        copy.id,
        ADDR
      );
      assert.deepEqual(dupSlugs, [located.slug]);

      // Invalid masterId or control-char / non-string address returns [] without hitting DB.
      const beforeCalls = db.calls.length;
      assert.deepEqual(
        await warnPlaceIdentityDuplicates(db as unknown as RateSupabaseClient, 'bad\u0000id', ADDR),
        []
      );
      assert.deepEqual(
        await warnPlaceIdentityDuplicates(
          db as unknown as RateSupabaseClient,
          copy.id,
          '\u0000\r\n'
        ),
        []
      );
      assert.deepEqual(
        await warnPlaceIdentityDuplicates(
          db as unknown as RateSupabaseClient,
          copy.id,
          123 as unknown as string
        ),
        []
      );
      assert.equal(db.calls.length, beforeCalls);

      // Plain {} client must be rejected instead of calling polluted Object.prototype.from.
      await assert.rejects(
        () => readPublishedPlaceIdentityRows({} as unknown as RateSupabaseClient),
        /method "from" is not available/
      );
      // warnPlaceIdentityDuplicates is best-effort and never throws on invalid client or throwing getter.
      assert.deepEqual(
        await warnPlaceIdentityDuplicates({} as unknown as RateSupabaseClient, copy.id, ADDR),
        []
      );
      const throwingClient = withThrowingGetter({} as Record<string, unknown>, 'from');
      await assert.rejects(
        () => readPublishedPlaceIdentityRows(throwingClient as unknown as RateSupabaseClient),
        /method "from" is not available/
      );
      assert.deepEqual(
        await warnPlaceIdentityDuplicates(
          throwingClient as unknown as RateSupabaseClient,
          copy.id,
          ADDR
        ),
        []
      );

      // Error object on Supabase response is read safely via ownProp and sanitized.
      const errClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: { message: 'db\u0000timeout' },
      }));
      await assert.rejects(
        () => readPublishedPlaceIdentityRows(errClient as unknown as RateSupabaseClient),
        /Failed to read place masters: db timeout/
      );
      assert.deepEqual(
        await warnPlaceIdentityDuplicates(
          errClient as unknown as RateSupabaseClient,
          copy.id,
          ADDR
        ),
        []
      );
    }
  );

  // A non-thenable builder result ({}, Object.create(null), or plain class instance without .then)
  // is rejected cleanly without hanging or falling back to prototype properties.
  class NonThenableQueryResult {}
  for (const nonThenableResult of [{}, Object.create(null), new NonThenableQueryResult()]) {
    const nonThenableClient = {
      from() {
        const builder = {
          select: () => builder,
          eq: () => builder,
          in: () => nonThenableResult,
          order: () => builder,
          range: () => nonThenableResult,
        };
        return builder;
      },
    } as unknown as RateSupabaseClient;

    await assert.rejects(
      () => readPublishedPlaceIdentityRows(nonThenableClient),
      /method "then" is not available/
    );
    assert.deepEqual(await warnPlaceIdentityDuplicates(nonThenableClient, copy.id, ADDR), []);
  }
});
