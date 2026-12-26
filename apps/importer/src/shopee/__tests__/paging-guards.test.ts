import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  DEFAULT_FETCH_ALL_MAX_PAGES,
  MAX_FETCH_ALL_PAGE_SIZE,
  MAX_FETCH_ALL_PAGES_CEILING,
  MAX_SHOPEE_ENQUEUE_URL_LENGTH,
  PAGE_ROWS,
  fetchAllPages,
  fetchByKey,
  parseShopeeEnqueueUrl,
  parseStrictMasterUuid,
  resolveBackfillSupabaseTarget,
} from '../paging.js';
import type { RateSupabaseClient } from '../types.js';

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

  const toSafeDescriptor = (raw: unknown): PropertyDescriptor => {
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
  };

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

interface MockCall {
  table: string;
  selectCols: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
}

class MockFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;

  constructor(
    private readonly table: string,
    private readonly selectCols: string,
    private readonly handler: (call: MockCall) => { data: unknown; error: unknown },
    filters: Array<[string, string, unknown]> = []
  ) {
    this.filters = [...filters];
  }

  private pushFilter(op: string, col: string, val: unknown): MockFilterBuilder {
    return new MockFilterBuilder(this.table, this.selectCols, this.handler, [
      ...this.filters,
      [op, col, val],
    ]);
  }

  eq(col: string, val: unknown): MockFilterBuilder {
    return this.pushFilter('eq', col, val);
  }

  in(col: string, vals: unknown[]): MockFilterBuilder {
    return this.pushFilter('in', col, vals);
  }

  gt(col: string, val: unknown): MockFilterBuilder {
    return this.pushFilter('gt', col, val);
  }

  lt(col: string, val: unknown): MockFilterBuilder {
    return this.pushFilter('lt', col, val);
  }

  gte(col: string, val: unknown): MockFilterBuilder {
    return this.pushFilter('gte', col, val);
  }

  lte(col: string, val: unknown): MockFilterBuilder {
    return this.pushFilter('lte', col, val);
  }

  is(col: string, val: unknown): MockFilterBuilder {
    return this.pushFilter('is', col, val);
  }

  not(col: string, op: string, val: unknown): MockFilterBuilder {
    return this.pushFilter(`not.${op}`, col, val);
  }

  order(col: string): MockFilterBuilder {
    const next = new MockFilterBuilder(this.table, this.selectCols, this.handler, this.filters);
    next.orderCol = col;
    return next;
  }

  limit(n: number): Promise<{ data: unknown; error: unknown }> {
    return Promise.resolve(
      this.handler({
        table: this.table,
        selectCols: this.selectCols,
        filters: this.filters,
        orderCol: this.orderCol,
        limitN: n,
      })
    );
  }
}

class MockQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (call: MockCall) => { data: unknown; error: unknown }
  ) {}

  select(cols: string): MockFilterBuilder {
    return new MockFilterBuilder(this.table, cols, this.handler);
  }
}

class MockSupabaseClient {
  public readonly calls: MockCall[] = [];

  constructor(private readonly handler: (call: MockCall) => { data: unknown; error: unknown }) {}

  from(table: string): MockQueryBuilder {
    return new MockQueryBuilder(table, call => {
      this.calls.push(call);
      return this.handler(call);
    });
  }
}

test('exported paging constants keep expected values', () => {
  assert.equal(DEFAULT_FETCH_ALL_MAX_PAGES, 500);
  assert.equal(MAX_FETCH_ALL_PAGE_SIZE, 1000);
  assert.equal(PAGE_ROWS, 1000);
  assert.equal(MAX_FETCH_ALL_PAGES_CEILING, 10_000);
  assert.equal(MAX_SHOPEE_ENQUEUE_URL_LENGTH, 2048);
});

test('parseStrictMasterUuid guards non-string flagName, throwing toString, and control chars', () => {
  const validUuid = 'A0000000-0000-4000-8000-000000000001';
  assert.equal(parseStrictMasterUuid(validUuid), 'a0000000-0000-4000-8000-000000000001');

  assert.throws(
    () => parseStrictMasterUuid('invalid', Symbol('flag') as unknown as string),
    /^Error: --master must be a valid UUID\.$/
  );
  assert.throws(
    () => parseStrictMasterUuid('invalid', null as unknown as string),
    /^Error: --master must be a valid UUID\.$/
  );
  assert.throws(
    () =>
      parseStrictMasterUuid('invalid', {
        toString() {
          throw new Error('toString exploded');
        },
      } as unknown as string),
    /^Error: --master must be a valid UUID\.$/
  );
  assert.throws(
    () => parseStrictMasterUuid('invalid', '\n\u0000--master\u0085id\t'),
    /^Error: --master id must be a valid UUID\.$/
  );
  assert.throws(
    () => parseStrictMasterUuid('invalid', '   \u0000\u0085   '),
    /^Error: --master must be a valid UUID\.$/
  );
  assert.throws(
    () => parseStrictMasterUuid(`${validUuid}\n`, '--target'),
    /^Error: --target must be a valid UUID\.$/
  );
});

test('fetchAllPages resists Object.prototype and Array.prototype pollution, sparse arrays, and throwing getters', async () => {
  await withPollutedPrototypes(
    {
      error: { message: 'polluted Object.prototype.error' },
      data: [{ id: 'polluted-data-row' }],
      message: 'polluted Object.prototype.message',
    },
    {
      0: { id: 'polluted-hole-0' },
      2: { id: 'polluted-hole-2' },
    },
    async () => {
      // Missing own error/data fields ignore polluted Object.prototype.error/data.
      let callCount = 0;
      const sparsePage = new Array<{ id: string }>(3);
      sparsePage[1] = { id: 'real-row-1' };
      const rows = await fetchAllPages<{ id: string }>('polluted_all', () => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve({ data: sparsePage } as unknown as {
            data: { id: string }[] | null;
            error: null;
          });
        }
        return Promise.resolve({ data: [] } as unknown as {
          data: { id: string }[] | null;
          error: null;
        });
      });
      assert.deepEqual(rows, [{ id: 'real-row-1' }]);

      // Error object missing `message` must not read Object.prototype.message.
      await assert.rejects(
        () =>
          fetchAllPages('err_no_msg', () =>
            Promise.resolve({ data: null, error: {} as unknown as { message: string } })
          ),
        /err_no_msg: unknown error/
      );
    }
  );

  // Throwing getters on page response fail closed without leaking raw getter errors.
  const throwingRes = withThrowingGetter(
    withThrowingGetter({} as Record<string, unknown>, 'data'),
    'error'
  );
  await assert.rejects(
    () =>
      fetchAllPages('throwing_res', () =>
        Promise.resolve(
          throwingRes as unknown as { data: unknown[] | null; error: { message: string } | null }
        )
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /^throwing_res: PostgREST response error getter threw$/);
      assert.ok(!err.message.includes('getter error exploded'));
      assert.ok(!err.message.includes('getter data exploded'));
      return true;
    }
  );

  const throwingMsgErr = withThrowingGetter({} as Record<string, unknown>, 'message');
  await assert.rejects(
    () =>
      fetchAllPages('throwing_err_msg', () =>
        Promise.resolve({ data: null, error: throwingMsgErr as unknown as { message: string } })
      ),
    /throwing_err_msg: unknown error/
  );

  const throwingArr = [{ id: 1 }, { id: 2 }];
  Object.defineProperty(throwingArr, 1, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('array element exploded');
    },
  });
  let pass = 0;
  const survived = await fetchAllPages<{ id: number }>('throwing_elem', () => {
    pass += 1;
    return Promise.resolve({ data: pass === 1 ? throwingArr : [], error: null });
  });
  assert.deepEqual(survived, [{ id: 1 }]);

  // Numeric bounds (NaN, Infinity, <= 0, huge strings) safely fall back.
  const ranges: Array<[number, number]> = [];
  for (const badBound of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -10,
    'NaN',
    'Infinity',
    '-5',
    '0x10',
    '0b10',
    '0o10',
    '9'.repeat(40),
    new Date(),
  ]) {
    ranges.length = 0;
    await fetchAllPages(
      'bounds',
      (from, to) => {
        ranges.push([from, to]);
        return Promise.resolve({ data: [], error: null });
      },
      badBound as unknown as number,
      badBound as unknown as number
    );
    assert.deepEqual(ranges, [[0, MAX_FETCH_ALL_PAGE_SIZE - 1]]);
  }
});

test('fetchByKey supports class-based Supabase clients and blocks Object/Array prototype poisoning', async () => {
  const dataset = [
    { id: 'row-1', status: 'active', tag: 'a', score: 10 },
    { id: 'row-2', status: 'active', tag: 'b', score: 20 },
    { id: 'row-3', status: 'active', tag: 'a', score: 30 },
    { id: 'row-4', status: 'inactive', tag: 'a', score: 40 },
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
      gt: () => {
        throw new Error('polluted Object.prototype.gt called');
      },
      lt: () => {
        throw new Error('polluted Object.prototype.lt called');
      },
      gte: () => {
        throw new Error('polluted Object.prototype.gte called');
      },
      lte: () => {
        throw new Error('polluted Object.prototype.lte called');
      },
      is: () => {
        throw new Error('polluted Object.prototype.is called');
      },
      not: () => {
        throw new Error('polluted Object.prototype.not called');
      },
      order: () => {
        throw new Error('polluted Object.prototype.order called');
      },
      limit: () => {
        throw new Error('polluted Object.prototype.limit called');
      },
      data: [{ id: 'polluted-data' }],
      error: { message: 'polluted-error' },
      message: 'polluted-message',
      id: 'polluted-cursor-id',
      pageSize: 1,
    },
    {
      0: { id: 'polluted-array-0' },
      1: { id: 'polluted-array-1' },
    },
    async () => {
      const db = new MockSupabaseClient(call => {
        let rows = [...dataset];
        for (const [op, col, val] of call.filters) {
          if (op === 'eq') {
            rows = rows.filter(r => (r as Record<string, unknown>)[col] === val);
          } else if (op === 'in') {
            const allowed = new Set(val as unknown[]);
            rows = rows.filter(r => allowed.has((r as Record<string, unknown>)[col]));
          } else if (op === 'gt') {
            rows = rows.filter(r => String((r as Record<string, unknown>)[col]) > String(val));
          } else if (op === 'gte') {
            rows = rows.filter(r => Number((r as Record<string, unknown>)[col]) >= Number(val));
          } else if (op === 'lte') {
            rows = rows.filter(r => Number((r as Record<string, unknown>)[col]) <= Number(val));
          } else if (op === 'lt') {
            rows = rows.filter(r => Number((r as Record<string, unknown>)[col]) < Number(val));
          } else if (op === 'is') {
            rows = rows.filter(r => (r as Record<string, unknown>)[col] !== val);
          } else if (op.startsWith('not.')) {
            rows = rows.filter(r => (r as Record<string, unknown>)[col] !== val);
          }
        }
        rows.sort((a, b) => a.id.localeCompare(b.id));
        const sliced = rows.slice(0, call.limitN ?? 1000);
        // Inject sparse hole at index 0 on first non-empty response to verify denseArrayElements.
        if (sliced.length > 0) {
          const sparse = new Array<unknown>(sliced.length + 1);
          sliced.forEach((r, idx) => {
            sparse[idx + 1] = r;
          });
          return { data: sparse, error: undefined };
        }
        return { data: [], error: undefined };
      });

      const fetched = await fetchByKey<{ id: string; score: number }>(
        db as unknown as RateSupabaseClient,
        'products',
        'id, score',
        'id',
        query =>
          (query as unknown as MockFilterBuilder)
            .eq('status', 'active')
            .in('tag', ['a', 'b'])
            .gte('score', 10)
            .lte('score', 30)
            .not('status', 'is', null),
        2
      );
      assert.deepEqual(
        fetched.map(r => r.id),
        ['row-1', 'row-2', 'row-3']
      );

      // Plain `{}` options ignores polluted Object.prototype.pageSize=1 and uses PAGE_ROWS.
      const dbOptions = new MockSupabaseClient(call => {
        assert.equal(call.limitN, PAGE_ROWS);
        return { data: [], error: undefined };
      });
      await fetchByKey(
        dbOptions as unknown as RateSupabaseClient,
        'products',
        'id',
        'id',
        q => q,
        {} as unknown as number
      );

      // Missing own `id` on tail row must NOT fall back to polluted Object.prototype.id (no infinite loop!).
      const missingTailIdClient = new MockSupabaseClient(() => ({
        data: [{ other: 'only-other' }],
        error: undefined,
      }));
      await assert.rejects(
        () =>
          fetchByKey(
            missingTailIdClient as unknown as RateSupabaseClient,
            'products',
            'other',
            'id'
          ),
        /products: missing key "id" on page tail row/
      );

      // Non-plain tail row (Date or Object.create({ id: 'inherited' })) must be rejected.
      const inheritedTail = Object.create({ id: 'inherited-id' }) as Record<string, unknown>;
      const inheritedTailClient = new MockSupabaseClient(() => ({
        data: [inheritedTail],
        error: undefined,
      }));
      await assert.rejects(
        () =>
          fetchByKey(inheritedTailClient as unknown as RateSupabaseClient, 'products', 'id', 'id'),
        /products: missing key "id" on page tail row/
      );

      const dateTail = Object.assign(new Date(0), { id: 'date-id' });
      const dateTailClient = new MockSupabaseClient(() => ({
        data: [dateTail],
        error: undefined,
      }));
      await assert.rejects(
        () => fetchByKey(dateTailClient as unknown as RateSupabaseClient, 'products', 'id', 'id'),
        /products: missing key "id" on page tail row/
      );

      // Plain {} client or incomplete builder must be rejected instead of calling Object.prototype methods.
      await assert.rejects(
        () => fetchByKey({} as unknown as RateSupabaseClient, 'products', 'id', 'id'),
        /method "from" is not available/
      );

      const missingEqClient = {
        from: () => ({
          select: () => ({
            order: () => ({
              limit: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        }),
      };
      await assert.rejects(
        () =>
          fetchByKey(missingEqClient as unknown as RateSupabaseClient, 'products', 'id', 'id', q =>
            q.eq('status', 'active')
          ),
        /method "eq" is not available/
      );

      // Throwing getter on supabase.from is not invoked.
      const throwingClient = withThrowingGetter({} as Record<string, unknown>, 'from');
      await assert.rejects(
        () => fetchByKey(throwingClient as unknown as RateSupabaseClient, 'products', 'id', 'id'),
        /method "from" is not available/
      );

      // Real @supabase/supabase-js SupabaseClient + PostgrestClient + PostgrestQueryBuilder + PostgrestFilterBuilder.
      let pageIdx = 0;
      const seenUrls: string[] = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async input => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            seenUrls.push(reqUrl);
            pageIdx += 1;
            const body =
              pageIdx === 1
                ? [{ id: 'real-001' }, { id: 'real-002' }]
                : pageIdx === 2
                  ? [{ id: 'real-003' }]
                  : [];
            return new Response(JSON.stringify(body), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      const realRows = await fetchByKey<{ id: string }>(
        realClient as unknown as RateSupabaseClient,
        'products',
        'id',
        'id',
        query => query.eq('origin', 'crawl'),
        2
      );
      assert.deepEqual(
        realRows.map(r => r.id),
        ['real-001', 'real-002', 'real-003']
      );
      assert.equal(seenUrls.length, 3);
      assert.equal(new URL(seenUrls[0]!).protocol, 'https:');
      assert.equal(new URL(seenUrls[0]!).searchParams.get('origin'), 'eq.crawl');
      assert.equal(new URL(seenUrls[1]!).searchParams.get('id'), 'gt.real-002');
    }
  );
});

test('fetchByKey validates table, key, columns, filter, and tail cursor throwing getters', async () => {
  const okClient = new MockSupabaseClient(() => ({ data: [], error: null }));

  for (const unsafeKey of [
    '',
    '   ',
    'id\u0000',
    'bad key',
    '__proto__',
    'constructor',
    'toString',
  ]) {
    await assert.rejects(
      () => fetchByKey(okClient as unknown as RateSupabaseClient, 'products', 'id', unsafeKey),
      /key must be a non-empty column name/
    );
  }
  for (const unsafeTable of [
    '',
    '   ',
    'products\u0000',
    'bad table',
    '__proto__',
    'constructor',
  ]) {
    await assert.rejects(
      () => fetchByKey(okClient as unknown as RateSupabaseClient, unsafeTable, 'id', 'id'),
      /table must be a non-empty table name/
    );
  }
  await assert.rejects(
    () => fetchByKey(okClient as unknown as RateSupabaseClient, 'products', 'id\u0000', 'id'),
    /columns must be a non-empty string/
  );
  await assert.rejects(
    () =>
      fetchByKey(
        okClient as unknown as RateSupabaseClient,
        'products',
        'id',
        'id',
        null as unknown as never
      ),
    /filter must be a function/
  );

  // Throwing getter on tail row cursor fails closed with clean error.
  const throwingTail = withThrowingGetter({} as Record<string, unknown>, 'id');
  const throwingTailClient = new MockSupabaseClient(() => ({
    data: [throwingTail],
    error: null,
  }));
  await assert.rejects(
    () => fetchByKey(throwingTailClient as unknown as RateSupabaseClient, 'products', 'id', 'id'),
    /products: missing key "id" on page tail row/
  );

  // Invalid numeric pageSize bounds fall back cleanly to PAGE_ROWS.
  for (const badSize of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -1,
    { pageSize: Number.NaN },
    { pageSize: Number.POSITIVE_INFINITY },
    { pageSize: 0 },
    { pageSize: -5 },
    new Date(),
  ]) {
    const checkClient = new MockSupabaseClient(call => {
      assert.equal(call.limitN, PAGE_ROWS);
      return { data: [], error: null };
    });
    await fetchByKey(
      checkClient as unknown as RateSupabaseClient,
      'products',
      'id',
      'id',
      q => q,
      badSize as unknown as number
    );
  }
});

test('parseShopeeEnqueueUrl validates options, control chars, length bounds, and unsafe hostnames', async () => {
  const validUrl = 'https://shopee.vn/product/88201679/27110898667';

  await withPollutedPrototypes(
    {
      maxLength: 5,
    },
    {},
    () => {
      // Polluted Object.prototype.maxLength must be ignored when options is {}.
      const parsed = parseShopeeEnqueueUrl(validUrl, {});
      assert.ok(parsed);
      assert.equal(parsed.shopId, '88201679');
      assert.equal(parsed.itemId, '27110898667');
      assert.equal(new URL(parsed.normalizedUrl).protocol, 'https:');
      assert.equal(new URL(parsed.normalizedUrl).hostname, 'shopee.vn');
    }
  );

  // Non-plain options objects, throwing getters, and invalid maxLength bounds return null.
  const protoThrowProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf exploded');
      },
    }
  );
  for (const badOptions of [
    null,
    'options',
    123,
    true,
    [],
    new Date(),
    new Map(),
    Object.create({ maxLength: 500 }),
    protoThrowProxy,
    { maxLength: Number.NaN },
    { maxLength: Number.POSITIVE_INFINITY },
    { maxLength: Number.NEGATIVE_INFINITY },
    { maxLength: 0 },
    { maxLength: -10 },
    { maxLength: '500' },
    { maxLength: MAX_SHOPEE_ENQUEUE_URL_LENGTH + 1 },
    withThrowingGetter({} as Record<string, unknown>, 'maxLength'),
  ]) {
    assert.equal(parseShopeeEnqueueUrl(validUrl, badOptions as never), null);
  }

  // Enforces explicit maxLength option and oversized rawUrl bounds.
  assert.equal(parseShopeeEnqueueUrl(validUrl, { maxLength: 20 }), null);
  assert.ok(parseShopeeEnqueueUrl(validUrl, { maxLength: 200 }));
  assert.equal(parseShopeeEnqueueUrl(`${validUrl}?x=${'a'.repeat(3000)}`), null);

  // Rejects non-strings, trailing/leading control chars, unsafe hosts, and non-Shopee domains.
  for (const badUrl of [
    null,
    undefined,
    123,
    {},
    `${validUrl}\n`,
    `\r${validUrl}`,
    `${validUrl}\u0000`,
    `${validUrl}\u0085`,
    'https://evilshopee.vn/product/88201679/27110898667',
    'https://shopee.vn./product/88201679/27110898667',
    'https://localhost/product/88201679/27110898667',
    'https://127.0.0.1/product/88201679/27110898667',
  ]) {
    assert.equal(parseShopeeEnqueueUrl(badUrl as unknown as string), null);
  }
});

test('resolveBackfillSupabaseTarget rejects non-strings, control chars, oversized inputs, and unsafe hostnames', () => {
  for (const badUrl of [
    null,
    undefined,
    123,
    {},
    '',
    '   ',
    'https://example.supabase.co\n',
    '\thttps://example.supabase.co',
    'https://example.supabase.co\u0000',
    'https://example.supabase.co\u0085',
    `https://example.supabase.co/${'a'.repeat(4096)}`,
  ]) {
    assert.throws(
      () => resolveBackfillSupabaseTarget(badUrl as unknown as string),
      /Missing or malformed SUPABASE_URL in environment\./
    );
  }

  for (const badHostUrl of [
    'https://0.0.0.0:54321',
    'https://[::]:54321',
    'https://internal-db:54321',
    'https://.example.supabase.co',
    'https://example.supabase.co.',
    'https://example..supabase.co',
  ]) {
    assert.throws(
      () => resolveBackfillSupabaseTarget(badHostUrl),
      /SUPABASE_URL is missing or has an invalid hostname\./
    );
  }

  const ipv6Loopback = resolveBackfillSupabaseTarget('http://[::1]:54321/rest/v1');
  assert.equal(new URL(ipv6Loopback.url).protocol, 'http:');
  assert.equal(ipv6Loopback.host, '[::1]:54321');
});
