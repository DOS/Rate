import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import {
  ENTITY_MATCH_ACCEPT_THRESHOLD,
  ENTITY_MATCH_CANDIDATE_FLOOR,
  EntityMatcher,
  MAX_ENTITY_IMAGES,
  itemSlugFromExplicitItemKey,
  sanitizeHttpUrl,
  sanitizeHttpUrlList,
  sanitizeMatcherEntityId,
  toBoundedPositiveInt,
  toBoundedPositiveNumber,
} from '../entity-matcher.js';
import type { NormalizedProductCandidate } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';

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
        Object.defineProperty(objectProto, key, Object.assign(Object.create(null), desc));
      } else {
        delete objectProto[key];
      }
    }
    for (const [idx, desc] of savedArr.entries()) {
      if (desc) {
        Object.defineProperty(arrayProto, idx, Object.assign(Object.create(null), desc));
      } else {
        delete arrayProto[idx];
      }
    }
  }
}

function makeThrowingGetterObject(
  base: Record<string, unknown>,
  throwingKeys: string[]
): Record<string, unknown> {
  const target: Record<string, unknown> = { ...base };
  for (const key of throwingKeys) {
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

class MockClassQueryBuilder {
  private op: 'select' | 'upsert' | 'update' = 'select';
  private selectCols = '';
  private filters: Array<[string, unknown]> = [];
  private payload: Record<string, unknown> | undefined;

  constructor(
    private readonly table: string,
    private readonly handler: (call: {
      table: string;
      op: 'select' | 'upsert' | 'update';
      selectCols: string;
      filters: Array<[string, unknown]>;
      payload?: Record<string, unknown>;
    }) => { data: unknown; error: { message: string; code?: string } | null }
  ) {}

  select(cols: string) {
    this.selectCols = cols;
    return this;
  }

  upsert(payload: Record<string, unknown>) {
    this.op = 'upsert';
    this.payload = payload;
    return this;
  }

  update(payload: Record<string, unknown>) {
    this.op = 'update';
    this.payload = payload;
    return this;
  }

  eq(col: string, val: unknown) {
    this.filters.push([col, val]);
    return this;
  }

  limit(_n: number) {
    return Promise.resolve(this.run());
  }

  maybeSingle() {
    return Promise.resolve(this.run());
  }

  then(
    resolve: (res: { data: unknown; error: { message: string; code?: string } | null }) => unknown,
    reject?: (err: unknown) => unknown
  ) {
    return Promise.resolve(this.run()).then(resolve, reject);
  }

  private run() {
    return this.handler({
      table: this.table,
      op: this.op,
      selectCols: this.selectCols,
      filters: this.filters,
      payload: this.payload,
    });
  }
}

class MockClassSupabaseClient {
  public readonly capturedFromTables: string[] = [];
  public readonly capturedRpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  public readonly capturedPayloads: Array<{
    table: string;
    op: 'upsert' | 'update';
    payload: Record<string, unknown>;
  }> = [];

  constructor(
    private readonly queryHandler: (call: {
      table: string;
      op: 'select' | 'upsert' | 'update';
      selectCols: string;
      filters: Array<[string, unknown]>;
      payload?: Record<string, unknown>;
    }) => { data: unknown; error: { message: string; code?: string } | null },
    private readonly rpcHandler: (
      fn: string,
      args: Record<string, unknown>
    ) => { data: unknown; error: { message: string; code?: string } | null } = () => ({
      data: [],
      error: null,
    })
  ) {}

  from(table: string) {
    this.capturedFromTables.push(table);
    return new MockClassQueryBuilder(table, call => {
      if ((call.op === 'upsert' || call.op === 'update') && call.payload) {
        this.capturedPayloads.push({ table: call.table, op: call.op, payload: call.payload });
      }
      return this.queryHandler(call);
    });
  }

  rpc(fn: string, args: Record<string, unknown>) {
    this.capturedRpcCalls.push({ fn, args });
    return Promise.resolve(this.rpcHandler(fn, args));
  }
}

class MockClassEnricher {
  public calls = 0;

  async enrichCandidate<T>(candidate: T): Promise<T> {
    this.calls += 1;
    return candidate;
  }

  async fetchSpecsFromAi(): Promise<Record<string, unknown> | null> {
    this.calls += 1;
    return null;
  }
}

function makeCandidate(
  overrides: Partial<NormalizedProductCandidate> = {}
): NormalizedProductCandidate {
  return {
    category_slug: 'smartphones',
    entity_type: 'product',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    variant_name: '256GB',
    model_key: 'apple:iphone-16-pro:256gb',
    item_key: 'apple:iphone-16-pro',
    variant_key: '256gb',
    name: 'Apple iPhone 16 Pro 256GB',
    slug: 'apple-iphone-16-pro-256gb',
    storage_gb: 256,
    ram_gb: 8,
    screen_size_inch: 6.3,
    battery_mah: 3582,
    has_5g: true,
    needs_review: false,
    condition: 'new',
    origin: 'official_vna',
    colors: ['Natural Titanium'],
    images: ['https://rate.vn/img/iphone-16-pro.png'],
    specifications: { category_slug: 'smartphones' },
    key_specs: { storage: '256GB' },
    is_benchmark_enriched: true,
    spec_source: 'benchmark_registry',
    ...overrides,
  };
}

test('constants stay identical', () => {
  assert.equal(ENTITY_MATCH_CANDIDATE_FLOOR, 0.65);
  assert.equal(ENTITY_MATCH_ACCEPT_THRESHOLD, 0.7);
  assert.equal(MAX_ENTITY_IMAGES, 50);
});

test('itemSlugFromExplicitItemKey guards non-strings, control chars, and unsafe object keys', () => {
  for (const bad of [null, undefined, 42, true, {}, [], Symbol('slug')]) {
    assert.equal(itemSlugFromExplicitItemKey(bad as unknown as string), '');
  }
  for (const unsafe of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'CONSTRUCTOR',
    '__constructor__',
    'constructor\u0000',
    'toString\n',
  ]) {
    assert.equal(itemSlugFromExplicitItemKey(unsafe), '', `expected empty slug for ${unsafe}`);
  }
  assert.equal(itemSlugFromExplicitItemKey('hostvn\u0000:vps\r\n-hosting'), 'hostvn-vps-hosting');
  assert.equal(itemSlugFromExplicitItemKey('hostvn:vps-hosting'), 'hostvn-vps-hosting');
});

test('sanitizeMatcherEntityId guards non-strings, unsafe keys, control chars, and invalid bounds', () => {
  for (const bad of [
    null,
    undefined,
    true,
    false,
    {},
    [],
    0,
    -10,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'id\u0000bad',
    'id\u0085bad',
    'id with space',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'TOSTRING',
  ]) {
    assert.equal(sanitizeMatcherEntityId(bad), '');
  }

  for (const badMax of [
    0,
    -5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    null as unknown as number,
    '128' as unknown as number,
  ]) {
    assert.equal(sanitizeMatcherEntityId('valid-id-1', badMax), '');
  }

  assert.equal(sanitizeMatcherEntityId('  item-123  '), 'item-123');
  assert.equal(sanitizeMatcherEntityId(42), '42');
});

test('sanitizeHttpUrl and sanitizeHttpUrlList guard non-strings, unsafe hosts, sparse arrays, and Array.prototype pollution', async () => {
  for (const bad of [
    null,
    undefined,
    123,
    {},
    [],
    '\u0000https://rate.vn/a.png',
    '\nhttps://rate.vn/a.png',
    'https://rate.vn/\u0085a.png',
    'https://__proto__/a.png',
    'https://constructor/a.png',
    'https://prototype/a.png',
    'javascript:alert(1)',
    'ftp://rate.vn/a.png',
    'https://user:pass@rate.vn/a.png',
    'https://rate.vn:8443/a.png',
  ]) {
    assert.equal(sanitizeHttpUrl(bad), null);
  }

  const validUrl = sanitizeHttpUrl('  https://rate.vn/img/phone.png  ');
  assert.ok(validUrl);
  const parsed = new URL(validUrl);
  assert.equal(parsed.protocol, 'https:');
  assert.equal(parsed.hostname, 'rate.vn');

  for (const nonArr of [null, undefined, {}, 'https://rate.vn/img/a.png', 123]) {
    assert.deepEqual(sanitizeHttpUrlList(nonArr), []);
  }

  await withPollutedPrototypes(
    {},
    {
      0: 'https://evil.example/polluted-0.png',
      1: 'https://evil.example/polluted-1.png',
    },
    () => {
      const sparse: string[] = [];
      sparse[2] = 'https://rate.vn/img/real-2.png';
      sparse[4] = 'https://rate.vn/img/real-4.png';
      Object.defineProperty(sparse, 3, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('throwing element getter');
        },
      });
      const result = sanitizeHttpUrlList(sparse);
      assert.deepEqual(result, [
        'https://rate.vn/img/real-2.png',
        'https://rate.vn/img/real-4.png',
      ]);
      for (const entry of result) {
        const u = new URL(entry);
        assert.equal(u.protocol, 'https:');
        assert.equal(u.hostname, 'rate.vn');
      }
    }
  );
});

test('toBoundedPositiveInt and toBoundedPositiveNumber guard non-primitives, NaN/Infinity, and invalid bounds', () => {
  for (const badVal of [
    null,
    undefined,
    true,
    false,
    {},
    [],
    { valueOf: () => 8 },
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '0',
    '-5',
    'NaN',
    'Infinity',
    '0x10',
    '9'.repeat(100),
  ]) {
    assert.equal(toBoundedPositiveInt(badVal, 2048), null);
    assert.equal(toBoundedPositiveNumber(badVal, 120), null);
  }

  for (const badMax of [
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    null as unknown as number,
  ]) {
    assert.equal(toBoundedPositiveInt(8, badMax), null);
    assert.equal(toBoundedPositiveNumber(6.5, badMax), null);
  }

  assert.equal(toBoundedPositiveInt('16', 2048), 16);
  assert.equal(toBoundedPositiveInt(16.5, 2048), null);
  assert.equal(toBoundedPositiveNumber('6.75', 120), 6.75);
});

test('EntityMatcher constructor guards options and blocks Object.prototype method hijacking', async () => {
  await withPollutedPrototypes(
    {
      itemModel: 'nullable_variant',
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      rpc: () => {
        throw new Error('polluted Object.prototype.rpc called');
      },
      enrichCandidate: () => {
        throw new Error('polluted Object.prototype.enrichCandidate called');
      },
      fetchSpecsFromAi: () => {
        throw new Error('polluted Object.prototype.fetchSpecsFromAi called');
      },
    },
    {},
    async () => {
      const m1 = new EntityMatcher({} as unknown as RateSupabaseClient, undefined, {});
      assert.equal(m1.itemModel, 'item');

      const m2 = new EntityMatcher(
        {} as unknown as RateSupabaseClient,
        undefined,
        new Date() as unknown as { itemModel?: 'item' | 'nullable_variant' }
      );
      assert.equal(m2.itemModel, 'item');

      const throwingOptions = makeThrowingGetterObject({}, ['itemModel']);
      const m3 = new EntityMatcher(
        {} as unknown as RateSupabaseClient,
        undefined,
        throwingOptions as unknown as { itemModel?: 'item' | 'nullable_variant' }
      );
      assert.equal(m3.itemModel, 'item');

      await assert.rejects(
        () => m1.resolveOrCreateMasterProduct(makeCandidate()),
        /supabase\.from method is not available/
      );
      await assert.rejects(
        () => m1.enrichMasterProductById('master-1'),
        /supabase\.from method is not available/
      );
    }
  );
});

test('EntityMatcher supports class-based SupabaseClient and Enricher under Object/Array prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      rpc: () => {
        throw new Error('polluted Object.prototype.rpc called');
      },
      itemIdHint: 'polluted-item-hint',
      explicit_service_key: true,
      needs_review: true,
      metadata: { polluted: true },
      id: 'polluted-id',
      item_key: 'polluted:key',
      category_id: 'polluted-cat',
      status: 'archived',
      name: 'Polluted Name',
      model_key: 'polluted:model:key',
      specifications: { polluted: true },
      key_specs: { polluted: true },
    },
    {
      0: 'https://evil.example/polluted-img.png',
      1: 'PollutedColor',
    },
    async () => {
      const db = new MockClassSupabaseClient(
        call => {
          if (call.table === 'items' && call.op === 'select') {
            return { data: null, error: null };
          }
          if (call.table === 'master_products' && call.op === 'upsert') {
            return { data: [{ id: 'created-class-master' }], error: null };
          }
          if (call.table === 'master_products' && call.op === 'select') {
            // Only the item_id lookup has a row; the Tier 1 model_key lookup finds none
            const found = call.selectCols === 'item_id';
            return { data: found ? { item_id: 'created-class-item' } : null, error: null };
          }
          return { data: null, error: null };
        },
        () => ({ data: [], error: null })
      );
      const enricher = new MockClassEnricher();
      const matcher = new EntityMatcher(
        db as unknown as RateSupabaseClient,
        enricher as unknown as AiSpecEnricher,
        { itemModel: 'item' }
      );

      const sparseImages: string[] = [];
      sparseImages[2] = 'https://rate.vn/img/clean-2.png';
      const sparseColors: string[] = [];
      sparseColors[2] = 'Black';

      const candidate = makeCandidate({
        images: sparseImages,
        colors: sparseColors,
      });
      const result = await matcher.resolveItemAndVariant(candidate, undefined, undefined, {});
      assert.deepEqual(result, {
        itemId: 'created-class-item',
        masterId: 'created-class-master',
        isNew: true,
        variantSource: 'title',
      });
      assert.equal(enricher.calls, 1);
      assert.equal(db.capturedPayloads.length, 1);
      const upserted = db.capturedPayloads[0]!.payload;
      assert.equal(upserted.status, 'published');
      assert.deepEqual(upserted.images, ['https://rate.vn/img/clean-2.png']);
      assert.equal(upserted.thumbnail, 'https://rate.vn/img/clean-2.png');
      assert.deepEqual(upserted.colors, ['Black']);
      assert.equal(Object.hasOwn(upserted, 'metadata'), false);

      // Empty images array must yield thumbnail: null even when Array.prototype[0] is polluted
      await matcher.resolveOrCreateMasterProduct(makeCandidate({ images: [], colors: [] }));
      const emptyImgUpserted = db.capturedPayloads[1]!.payload;
      assert.deepEqual(emptyImgUpserted.images, []);
      assert.equal(emptyImgUpserted.thumbnail, null);
      assert.deepEqual(emptyImgUpserted.colors, []);
    }
  );
});

test('EntityMatcher rejects non-plain candidate objects and safely handles throwing getters and unsafe nested keys', async () => {
  const db = new MockClassSupabaseClient(call => {
    if (call.table === 'master_products' && call.op === 'select') {
      return { data: null, error: null };
    }
    if (call.table === 'master_products' && call.op === 'upsert') {
      return { data: [{ id: 'safe-master-1' }], error: null };
    }
    return { data: null, error: null };
  });
  const enricher = new MockClassEnricher();
  const matcher = new EntityMatcher(
    db as unknown as RateSupabaseClient,
    enricher as unknown as AiSpecEnricher
  );

  for (const nonPlain of [null, undefined, 'str', 123, [], new Date(), new Map()]) {
    await assert.rejects(
      () => matcher.resolveOrCreateMasterProduct(nonPlain as unknown as NormalizedProductCandidate),
      /candidate must be a non-null object/
    );
  }

  const throwingModelKey = makeThrowingGetterObject({}, ['model_key']);
  await assert.rejects(
    () =>
      matcher.resolveOrCreateMasterProduct(
        throwingModelKey as unknown as NormalizedProductCandidate
      ),
    /candidate\.model_key must be a non-empty string/
  );

  const nestedUnsafeMetadata: Record<string, unknown> = { safeKey: 'ok' };
  Object.defineProperty(nestedUnsafeMetadata, 'constructor', {
    value: { evil: true },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(nestedUnsafeMetadata, 'toString', {
    value: 'evil',
    enumerable: true,
    configurable: true,
  });

  const candidateWithThrowingOptional = makeThrowingGetterObject(
    {
      ...makeCandidate(),
      metadata: nestedUnsafeMetadata,
    },
    ['description', 'extraUnused']
  );

  const res = await matcher.resolveOrCreateMasterProduct(
    candidateWithThrowingOptional as unknown as NormalizedProductCandidate
  );
  assert.deepEqual(res, { masterId: 'safe-master-1', isNew: true });

  const upsertedMetadata = db.capturedPayloads[0]!.payload.metadata as Record<string, unknown>;
  assert.equal(upsertedMetadata.safeKey, 'ok');
  assert.equal(Object.hasOwn(upsertedMetadata, 'constructor'), false);
  assert.equal(Object.hasOwn(upsertedMetadata, 'toString'), false);
});

test('EntityMatcher guards DB rows, RPC arrays, and enrichMasterProductById against non-plain values, throwing getters, and prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      id: 'polluted-row-id',
      name: 'Polluted Row Name',
      model_key: 'polluted:row:key',
      specifications: { category_slug: 'earbuds' },
      key_specs: { polluted: 'yes' },
      has_5g: true,
    },
    {
      0: { master_id: 'polluted-rpc-id', name: 'Apple iPhone 16 Pro 256GB', similarity: 0.99 },
      1: 'PollutedColor',
    },
    async () => {
      const throwingIdRow = makeThrowingGetterObject({ similarity: 0.95 }, ['master_id']);
      const throwingNameAmbiguousRow = makeThrowingGetterObject(
        { master_id: 'fuzzy-throwing-name', similarity: 0.68 },
        ['name']
      );
      const sparseFuzzy: unknown[] = [];
      sparseFuzzy[2] = new Date();
      sparseFuzzy[3] = throwingIdRow;
      sparseFuzzy[4] = throwingNameAmbiguousRow;

      let exactRow: unknown = new Date();
      const db = new MockClassSupabaseClient(
        call => {
          if (call.table === 'master_products' && call.op === 'select') {
            if (call.selectCols.includes('model_key')) {
              return { data: exactRow, error: null };
            }
            return {
              data: makeThrowingGetterObject(
                {
                  id: 'master-enrich-1',
                  brand: 'Apple',
                  model: 'iPhone 16 Pro',
                  name: 'Apple iPhone 16 Pro 256GB',
                  storage_gb: 256,
                  ram_gb: 8,
                  specifications: { category_slug: 'smartphones' },
                  key_specs: {},
                  colors: [],
                },
                ['description', 'category_id']
              ),
              error: null,
            };
          }
          if (call.table === 'master_products' && call.op === 'upsert') {
            return { data: [{ id: 'seeded-after-sparse-rpc' }], error: null };
          }
          return { data: null, error: null };
        },
        () => ({ data: sparseFuzzy, error: null })
      );

      const enricher = {
        async enrichCandidate<T>(c: T) {
          return c;
        },
        async fetchSpecsFromAi() {
          // Returning a non-plain object should fail closed cleanly to false
          return new Map() as unknown as Record<string, unknown>;
        },
      } as unknown as AiSpecEnricher;

      const matcher = new EntityMatcher(db as unknown as RateSupabaseClient, enricher);
      // A non-plain Date row is neither an exact match nor "not found" (DOS/Rate#5162)
      await assert.rejects(
        matcher.resolveOrCreateMasterProduct(makeCandidate()),
        /Tier 1 exact lookup failed: PostgREST returned a malformed row/
      );
      exactRow = null;
      const matchRes = await matcher.resolveOrCreateMasterProduct(makeCandidate());
      assert.deepEqual(matchRes, { masterId: 'seeded-after-sparse-rpc', isNew: true });

      const enrichRes = await matcher.enrichMasterProductById('master-enrich-1');
      assert.equal(enrichRes, false);
    }
  );
});
