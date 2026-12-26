import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  type CatalogSlugResolution,
  type RateItem,
  type RateItemVariant,
} from '@/lib/rate-api';
import {
  getCachedCatalogSlugResolution,
  getCachedCategorySlugById,
  getCachedItemBySlug,
  getCachedItemVariants,
  resolveItemRoute,
  type ItemRouteDeps,
} from '../item-route';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

globalThis.fetch = (async () =>
  new Response(JSON.stringify([]), {
    status: 200,
    headers: { 'content-type': 'application/json', 'content-range': '0-0/*' },
  })) as typeof fetch;

const ITEM_ID = '11111111-1111-4111-8111-111111112849';
const V128_ID = '22222222-2222-4222-8222-222222220128';
const V256_ID = '22222222-2222-4222-8222-222222220256';
const CAT_PHONES = '55555555-5555-4555-8555-000000000001';
const CAT_TABLETS = '55555555-5555-4555-8555-000000000002';
const CAT_OTHER = '55555555-5555-4555-8555-000000000003';
const CAT_NEW = '55555555-5555-4555-8555-000000000004';

const UNSAFE_PROTO_KEYS = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
] as const;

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

type CategoryResponseMode =
  | { kind: 'list'; response: unknown }
  | { kind: 'single'; id: string; response: unknown };

function makeStubClient(
  handler: (mode: CategoryResponseMode) => unknown,
  nullProto = false
): NonNullable<ItemRouteDeps['client']> {
  const wrap = <T extends object>(obj: T): T =>
    nullProto ? makeNullProto(obj) : obj;
  return wrap({
    from(table: string) {
      assert.equal(table, 'categories');
      return wrap({
        select(cols: string) {
          if (cols === 'id, slug') {
            return Promise.resolve(handler({ kind: 'list', response: null }));
          }
          return wrap({
            eq(col: string, val: string) {
              assert.equal(col, 'id');
              return wrap({
                maybeSingle() {
                  return Promise.resolve(
                    handler({ kind: 'single', id: val, response: null })
                  );
                },
              });
            },
          });
        },
      });
    },
  }) as unknown as NonNullable<ItemRouteDeps['client']>;
}

class ClassQueryTransform {
  private readonly executor: () => unknown;

  constructor(executor: () => unknown) {
    this.executor = executor;
  }

  maybeSingle(): Promise<unknown> {
    return Promise.resolve(this.executor());
  }
}

class ClassQueryFilter {
  private readonly idResolver: (id: string) => unknown;

  constructor(idResolver: (id: string) => unknown) {
    this.idResolver = idResolver;
  }

  eq(col: string, val: string): ClassQueryTransform {
    assert.equal(col, 'id');
    return new ClassQueryTransform(() => this.idResolver(val));
  }
}

class ClassTableQuery {
  private readonly listResolver: () => unknown;
  private readonly idResolver: (id: string) => unknown;

  constructor(
    listResolver: () => unknown,
    idResolver: (id: string) => unknown
  ) {
    this.listResolver = listResolver;
    this.idResolver = idResolver;
  }

  select(cols: string): unknown {
    if (cols === 'id, slug') {
      return Promise.resolve(this.listResolver());
    }
    return new ClassQueryFilter(this.idResolver);
  }
}

class BaseClassSupabaseClient {
  protected readonly listRows: unknown;
  protected readonly singleRows: Map<string, unknown>;

  constructor(listRows: unknown, singleRows: Map<string, unknown>) {
    this.listRows = listRows;
    this.singleRows = singleRows;
  }

  from(table: string): ClassTableQuery {
    assert.equal(table, 'categories');
    return new ClassTableQuery(
      () => this.listRows,
      (id) => this.singleRows.get(id) ?? { data: null, error: null }
    );
  }
}

class SubClassSupabaseClient extends BaseClassSupabaseClient {}

async function testGetCachedCatalogSlugResolution() {
  const item = makeItem();
  const variant = makeVariant(V128_ID, 128);

  const plainRes = await getCachedCatalogSlugResolution('Apple-iPhone-16', {
    resolveCatalogSlug: async (slug) => {
      assert.equal(slug, 'Apple-iPhone-16');
      return { kind: 'item', item, variant: null };
    },
  });
  assert.deepEqual(plainRes, { kind: 'item', item, variant: null });

  const nullProtoRes = await getCachedCatalogSlugResolution(
    '  apple-iphone-16-128gb  ',
    makeNullProto({
      resolveCatalogSlug: async (slug) => {
        assert.equal(slug, 'apple-iphone-16-128gb');
        return makeNullProto({
          kind: 'variant',
          item: makeNullProto(item),
          variant: makeNullProto(variant),
          retired: true,
        }) as unknown as CatalogSlugResolution;
      },
    })
  );
  assert.deepEqual(nullProtoRes, {
    kind: 'variant',
    item,
    variant,
    retired: true,
  });

  const unlinkedRes = await getCachedCatalogSlugResolution('legacy-slug', {
    resolveCatalogSlug: async () => ({
      kind: 'unlinked',
      item: null,
      variant: null,
    }),
  });
  assert.deepEqual(unlinkedRes, {
    kind: 'unlinked',
    item: null,
    variant: null,
  });

  // Unsafe prototype-key or empty/non-string inputs must short-circuit to null.
  let called = false;
  for (const badSlug of [
    '',
    '   ',
    '\n\t',
    null,
    undefined,
    123,
    {},
    ...UNSAFE_PROTO_KEYS,
    'CONSTRUCTOR',
    'ToString',
  ]) {
    const out = await getCachedCatalogSlugResolution(badSlug as string, {
      resolveCatalogSlug: async () => {
        called = true;
        return { kind: 'item', item, variant: null };
      },
    });
    assert.equal(out, null);
  }
  assert.equal(called, false);

  // Malformed, array, non-plain, and unsafe-key resolutions normalize to null.
  for (const badResolution of [
    null,
    undefined,
    'item',
    [],
    new Date(),
    Object.create({ kind: 'item', item, variant: null }),
    { kind: 'unknown', item, variant: null },
    { kind: 'item', item: null, variant: null },
    { kind: 'item', item: Object.create(item), variant: null },
    { kind: 'item', item: { ...item, id: '__proto__' }, variant: null },
    { kind: 'item', item: { ...item, slug: 'constructor' }, variant: null },
    { kind: 'variant', item, variant: null, retired: false },
    {
      kind: 'variant',
      item,
      variant: { ...variant, variant_key: 'toString' },
      retired: false,
    },
  ]) {
    const out = await getCachedCatalogSlugResolution('apple-iphone-16', {
      resolveCatalogSlug: async () =>
        badResolution as unknown as CatalogSlugResolution,
    });
    assert.equal(out, null);
  }

  // Prototype pollution must not leak into deps, resolution, item, or variant.
  await withPollutedPrototypes(
    {
      resolveCatalogSlug: async () => ({
        kind: 'item',
        item: makeItem({ slug: 'polluted-slug' }),
        variant: null,
      }),
      kind: 'variant',
      retired: true,
      id: 'polluted-id',
      slug: 'polluted-slug',
      category_id: CAT_PHONES,
      default_variant_id: V128_ID,
      variant_key: '512gb',
      min_price: 99999999,
      item,
      variant,
    },
    {},
    async () => {
      // Non-plain deps / Object.create deps must ignore Object.prototype.resolveCatalogSlug.
      assert.equal(
        await getCachedCatalogSlugResolution('apple-iphone-16', {
          resolveCatalogSlug: async () =>
            ({}) as unknown as CatalogSlugResolution,
        }),
        null
      );

      // Variant without own `retired` must not inherit Object.prototype.retired = true.
      const resNoRetired = await getCachedCatalogSlugResolution(
        'apple-iphone-16-128gb',
        {
          resolveCatalogSlug: async () =>
            ({
              kind: 'variant',
              item: {
                id: ITEM_ID,
                slug: 'apple-iphone-16',
              },
              variant: {
                id: V128_ID,
                slug: 'apple-iphone-16-128gb',
                variant_key: '128gb',
              },
            }) as unknown as CatalogSlugResolution,
        }
      );
      assert.ok(resNoRetired);
      assert.equal(resNoRetired.kind, 'variant');
      if (resNoRetired.kind === 'variant') {
        assert.equal(resNoRetired.retired, false);
        assert.equal(resNoRetired.item.category_id, null);
        assert.equal(resNoRetired.item.default_variant_id, null);
        assert.equal(resNoRetired.item.min_price, 0);
        assert.equal(resNoRetired.variant.min_price, 0);
      }

      // Non-plain deps (Object.create / array) must not pick up Object.prototype.resolveCatalogSlug.
      for (const badDeps of [
        [],
        Object.create({
          resolveCatalogSlug: async () => ({
            kind: 'item',
            item,
            variant: null,
          }),
        }),
      ]) {
        const resBadDeps = await getCachedCatalogSlugResolution(
          'nonexistent-slug',
          badDeps as unknown as ItemRouteDeps
        );
        assert.equal(resBadDeps, null);
      }
    }
  );
}

async function testGetCachedItemBySlug() {
  const item = makeItem({ category_id: CAT_PHONES });

  const plainOut = await getCachedItemBySlug('  Apple-iPhone-16\u0000 ', {
    getItemBySlug: async (slug) => {
      assert.equal(slug, 'apple-iphone-16');
      return item;
    },
  });
  assert.deepEqual(plainOut, item);

  const nullProtoOut = await getCachedItemBySlug(
    'apple-iphone-16',
    makeNullProto({
      getItemBySlug: async () => makeNullProto(item),
    })
  );
  assert.deepEqual(nullProtoOut, item);

  // Disallowed / unsafe prototype keys must short-circuit to null.
  let called = false;
  for (const badSlug of [
    '',
    '   ',
    'null',
    'undefined',
    '000',
    '../etc',
    ...UNSAFE_PROTO_KEYS,
    'hasOwnProperty',
    'VALUEOF',
    null,
    123,
  ]) {
    const out = await getCachedItemBySlug(badSlug as string, {
      getItemBySlug: async () => {
        called = true;
        return item;
      },
    });
    assert.equal(out, null);
  }
  assert.equal(called, false);

  // Malformed rows or unsafe prototype keys in id/slug return null; unsafe category_id becomes null.
  for (const badRow of [
    null,
    undefined,
    [],
    Object.create(item),
    { ...item, id: 'prototype' },
    { ...item, slug: 'valueOf' },
  ]) {
    assert.equal(
      await getCachedItemBySlug('apple-iphone-16', {
        getItemBySlug: async () => badRow as unknown as RateItem,
      }),
      null
    );
  }

  const sanitizedCategory = await getCachedItemBySlug('apple-iphone-16', {
    getItemBySlug: async () =>
      makeItem({
        category_id: '__proto__',
        default_variant_id: 'constructor',
      }),
  });
  assert.ok(sanitizedCategory);
  assert.equal(sanitizedCategory.category_id, null);
  assert.equal(sanitizedCategory.default_variant_id, null);

  await withPollutedPrototypes(
    {
      id: 'polluted-id',
      slug: 'polluted-slug',
      category_id: CAT_PHONES,
      min_price: 999,
      getItemBySlug: async () => item,
    },
    {},
    async () => {
      assert.equal(
        await getCachedItemBySlug('apple-iphone-16', {
          getItemBySlug: async () => ({}) as unknown as RateItem,
        }),
        null
      );
      const sparseItem = await getCachedItemBySlug('apple-iphone-16', {
        getItemBySlug: async () =>
          ({
            id: ITEM_ID,
            slug: 'apple-iphone-16',
          }) as unknown as RateItem,
      });
      assert.ok(sparseItem);
      assert.equal(sparseItem.category_id, null);
      assert.equal(sparseItem.min_price, 0);
    }
  );
}

async function testGetCachedItemVariants() {
  const item = makeItem();
  const v128 = makeVariant(V128_ID, 128);
  const v256 = makeVariant(V256_ID, 256);

  const plainOut = await getCachedItemVariants(item, {
    getItemVariants: async (id) => {
      assert.equal(id, ITEM_ID);
      return [v128, v256];
    },
  });
  assert.deepEqual(plainOut, [v128, v256]);

  const nullProtoOut = await getCachedItemVariants(
    makeNullProto(item),
    makeNullProto({
      getItemVariants: async () => [makeNullProto(v128)],
    })
  );
  assert.deepEqual(nullProtoOut, [v128]);

  // Non-plain item, missing id, or unsafe prototype key id returns [].
  let called = false;
  for (const badItem of [
    null,
    undefined,
    [],
    Object.create(item),
    {},
    { id: '', slug: 'apple-iphone-16' },
    ...UNSAFE_PROTO_KEYS.map((k) => ({ id: k, slug: 'apple-iphone-16' })),
  ]) {
    const out = await getCachedItemVariants(badItem as RateItem, {
      getItemVariants: async () => {
        called = true;
        return [v128];
      },
    });
    assert.deepEqual(out, []);
  }
  assert.equal(called, false);

  // Sparse arrays, non-plain rows, unsafe variant keys, and Array.prototype[0] / Object.prototype pollution.
  await withPollutedPrototypes(
    {
      id: 'polluted-var-id',
      slug: 'polluted-var-slug',
      variant_key: '512gb',
      min_price: 8888,
      item_id: '__proto__',
    },
    {
      0: makeVariant('99999999-9999-4999-8999-999999999999', 512),
    },
    async () => {
      const sparse = new Array<unknown>(9);
      sparse[1] = v256;
      sparse[2] = {
        id: V128_ID,
        slug: 'apple-iphone-16-128gb',
        variant_key: '128gb',
      };
      sparse[3] = null;
      sparse[4] = [];
      sparse[5] = Object.create(v128);
      sparse[6] = { ...v128, variant_key: 'hasOwnProperty' };
      sparse[7] = { ...v128, id: 'constructor' };

      const out = await getCachedItemVariants(item, {
        getItemVariants: async () => sparse as unknown as RateItemVariant[],
      });
      assert.equal(out.length, 2);
      assert.equal(out[0]?.id, V256_ID);
      assert.equal(out[1]?.id, V128_ID);
      assert.equal(out[1]?.min_price, 0);
      assert.equal(out[1]?.item_id, '');

      // Empty item must not inherit Object.prototype.id.
      assert.deepEqual(
        await getCachedItemVariants({} as RateItem, {
          getItemVariants: async () => [v128],
        }),
        []
      );
    }
  );
}

async function testGetCachedCategorySlugById() {
  const validRows = [
    { id: CAT_PHONES, slug: 'smartphones' },
    { id: CAT_TABLETS, slug: 'tablets' },
  ];

  // Plain stub client & null-proto stub client & `supabase` alias parity.
  const plainClient = makeStubClient(
    () => ({ data: validRows, error: null }),
    false
  );
  const nullClient = makeStubClient(
    () =>
      makeNullProto({
        data: validRows.map((r) => makeNullProto(r)),
        error: null,
      }),
    true
  );

  const mapPlain = await getCachedCategorySlugById({ client: plainClient });
  const mapNull = await getCachedCategorySlugById(
    makeNullProto({ supabase: nullClient })
  );
  assert.deepEqual(
    [...mapPlain.entries()],
    [
      [CAT_PHONES, 'smartphones'],
      [CAT_TABLETS, 'tablets'],
    ]
  );
  assert.deepEqual([...mapNull.entries()], [...mapPlain.entries()]);

  // Class-based client (including inherited method on BaseClassSupabaseClient) binds `this`.
  const classClient = new SubClassSupabaseClient(
    { data: validRows, error: null },
    new Map()
  );
  const mapClass = await getCachedCategorySlugById({
    client: classClient as unknown as NonNullable<ItemRouteDeps['client']>,
  });
  assert.deepEqual([...mapClass.entries()], [...mapPlain.entries()]);

  // Real SupabaseClient prototype resolution works up to method lookup without throwing on constructor check.
  const realClient = createClient(
    'https://stub.supabase.test',
    'anon-test-key'
  );
  assert.equal(typeof realClient.from, 'function');

  // DB error (plain object, Error instance, string error) throws RateDataUnavailableError safely.
  for (const errVal of [
    { code: 'PGRST500', message: 'db down' },
    new Error('network timeout'),
    'string failure',
  ]) {
    await assert.rejects(
      () =>
        getCachedCategorySlugById({
          client: makeStubClient(() => ({ data: null, error: errVal })),
        }),
      RateDataUnavailableError
    );
  }

  // Non-plain / Object.create({ from }) / polluted Object.prototype.from rejected.
  await withPollutedPrototypes(
    {
      from: () => ({
        select: async () => ({
          data: [{ id: 'polluted-cat', slug: 'smartphones' }],
          error: null,
        }),
      }),
      data: [{ id: 'polluted-cat', slug: 'smartphones' }],
      error: { message: 'polluted error' },
      id: 'polluted-id',
      slug: 'polluted-slug',
      message: 'polluted message',
    },
    {
      0: { id: 'polluted-idx-0', slug: 'smartphones' },
    },
    async () => {
      // `{}` client must not inherit Object.prototype.from.
      await assert.rejects(
        () =>
          getCachedCategorySlugById({
            client: {} as unknown as NonNullable<ItemRouteDeps['client']>,
          }),
        RateDataUnavailableError
      );

      // `Object.create({ from })` without a class constructor must be rejected.
      await assert.rejects(
        () =>
          getCachedCategorySlugById({
            client: Object.create({
              from: () => ({
                select: async () => ({ data: validRows, error: null }),
              }),
            }),
          }),
        RateDataUnavailableError
      );

      // Malformed / non-plain / array DB response envelopes fail closed with RateDataUnavailableError (#4954).
      for (const badEnvelope of [
        null,
        undefined,
        [],
        Object.create({ data: validRows, error: null }),
      ]) {
        await assert.rejects(
          () =>
            getCachedCategorySlugById({
              client: makeStubClient(() => badEnvelope),
            }),
          RateDataUnavailableError
        );
      }

      // Empty plain `{}` envelope fails closed with RateDataUnavailableError
      // instead of reading polluted Object.prototype.data / error or caching
      // an empty category map (DOS/Rate#5038).
      await assert.rejects(
        () =>
          getCachedCategorySlugById({
            client: makeStubClient(() => ({})),
          }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          /Empty database response envelope/i.test(err.message) &&
          !/polluted/i.test(err.message)
      );

      // Sparse data array, unsafe prototype keys, and missing own fields are filtered safely.
      const sparseRows = new Array<unknown>(5);
      sparseRows[1] = { id: CAT_PHONES, slug: 'smartphones' };
      sparseRows[2] = null;
      sparseRows[3] = [];
      sparseRows[4] = {};
      sparseRows.push(Object.create({ id: CAT_TABLETS, slug: 'tablets' }));
      for (const k of UNSAFE_PROTO_KEYS) {
        sparseRows.push({ id: k, slug: 'smartphones' });
        sparseRows.push({ id: CAT_TABLETS, slug: k });
      }
      const filteredMap = await getCachedCategorySlugById({
        client: makeStubClient(() => ({
          data: sparseRows,
          error: null,
        })),
      });
      assert.deepEqual(
        [...filteredMap.entries()],
        [[CAT_PHONES, 'smartphones']]
      );
      assert.equal(filteredMap.has('__proto__'), false);
      assert.equal(filteredMap.has('constructor'), false);
      assert.equal(filteredMap.has('toString'), false);
    }
  );
}

async function testResolveItemRoute() {
  const item = makeItem({ category_id: CAT_PHONES });
  const v128 = makeVariant(V128_ID, 128);
  const v256 = makeVariant(V256_ID, 256);

  const baseClient = makeStubClient((mode) => {
    if (mode.kind === 'list') {
      return {
        data: [
          { id: CAT_PHONES, slug: 'smartphones' },
          { id: CAT_OTHER, slug: 'printers' },
        ],
        error: null,
      };
    }
    if (mode.id === CAT_NEW) {
      return { data: { slug: 'tablets' }, error: null };
    }
    return { data: null, error: null };
  });

  const makeDeps = (
    resolution: CatalogSlugResolution | null,
    client = baseClient
  ): ItemRouteDeps => ({
    client,
    resolveCatalogSlug: async () => resolution,
    getItemVariants: async () => [v128, v256],
  });

  // 1. Item URL under matching category renders default variant (256gb).
  assert.deepEqual(
    await resolveItemRoute(
      { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
      makeDeps({ kind: 'item', item, variant: null })
    ),
    {
      kind: 'render',
      variantSlug: v256.slug,
      itemSlug: item.slug,
      variantKey: '256gb',
      item,
      variants: [v128, v256],
    }
  );

  // 2. Object.create(null) input parity + uncached category fallback via class-based client.
  const newCatItem = makeItem({ category_id: CAT_NEW });
  const classClient = new SubClassSupabaseClient(
    { data: [{ id: CAT_PHONES, slug: 'smartphones' }], error: null },
    new Map([[CAT_NEW, { data: { slug: 'tablets' }, error: null }]])
  );
  assert.deepEqual(
    await resolveItemRoute(
      makeNullProto({
        slug: 'apple-iphone-16',
        categoryBasePath: '/smartphones',
      }),
      makeDeps(
        { kind: 'item', item: newCatItem, variant: null },
        classClient as unknown as NonNullable<ItemRouteDeps['client']>
      )
    ),
    { kind: 'redirect', to: '/tablets/apple-iphone-16' }
  );

  // 3. Variant URL redirects with ?v=, retired variant redirects without ?v=.
  assert.deepEqual(
    await resolveItemRoute(
      { slug: 'apple-iphone-16-128gb', categoryBasePath: '/tablets' },
      makeDeps({ kind: 'variant', item, variant: v128, retired: false })
    ),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' }
  );
  assert.deepEqual(
    await resolveItemRoute(
      { slug: 'apple-iphone-16-unknown', categoryBasePath: '/smartphones' },
      makeDeps({
        kind: 'variant',
        item,
        variant: {
          ...v128,
          slug: 'apple-iphone-16-unknown',
          variant_key: 'unknown',
        },
        retired: true,
      })
    ),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16' }
  );

  // 4. Non-catalogue category returns not_found.
  assert.deepEqual(
    await resolveItemRoute(
      { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
      makeDeps({
        kind: 'item',
        item: makeItem({ category_id: CAT_OTHER }),
        variant: null,
      })
    ),
    { kind: 'not_found' }
  );

  // 5. Unlinked master returns null (legacy route).
  assert.equal(
    await resolveItemRoute(
      { slug: 'legacy-master', categoryBasePath: '/smartphones' },
      makeDeps({ kind: 'unlinked', item: null, variant: null })
    ),
    null
  );

  // 6. ItemModelUnavailableError returns null; other errors rethrow.
  assert.equal(
    await resolveItemRoute(
      { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
      {
        resolveCatalogSlug: async () => {
          throw new ItemModelUnavailableError('items', {
            code: 'PGRST205',
            message: 'missing',
          });
        },
      }
    ),
    null
  );
  await assert.rejects(
    () =>
      resolveItemRoute(
        { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
        {
          resolveCatalogSlug: async () => {
            throw new RateDataUnavailableError('items', {
              message: 'boom',
            });
          },
        }
      ),
    RateDataUnavailableError
  );

  // 7. Malformed / non-plain / unsafe-key inputs return not_found without throwing.
  for (const badInput of [
    null,
    undefined,
    [],
    'apple-iphone-16',
    Object.create({
      slug: 'apple-iphone-16',
      categoryBasePath: '/smartphones',
    }),
    ...UNSAFE_PROTO_KEYS.map((k) => ({
      slug: k,
      categoryBasePath: '/smartphones',
    })),
  ]) {
    assert.deepEqual(
      await resolveItemRoute(
        badInput as { slug: string; categoryBasePath: string },
        makeDeps({ kind: 'item', item, variant: null })
      ),
      { kind: 'not_found' }
    );
  }

  // 8. Prototype pollution on input, category fallback, and resolution is blocked.
  await withPollutedPrototypes(
    {
      slug: 'apple-iphone-16',
      categoryBasePath: '/tablets',
      kind: 'item',
      item: makeItem({ category_id: CAT_PHONES }),
    },
    {},
    async () => {
      // Empty input object must not read Object.prototype.slug or Object.prototype.categoryBasePath.
      assert.deepEqual(
        await resolveItemRoute(
          {} as { slug: string; categoryBasePath: string },
          makeDeps({ kind: 'item', item, variant: null })
        ),
        { kind: 'not_found' }
      );

      // Input with unsafe categoryBasePath (`//evil.com`) sanitizes categoryBasePath to '' and uses item category.
      assert.deepEqual(
        await resolveItemRoute(
          { slug: 'apple-iphone-16', categoryBasePath: '//evil.com' },
          makeDeps({ kind: 'item', item, variant: null })
        ),
        { kind: 'redirect', to: '/smartphones/apple-iphone-16' }
      );

      // Uncached category lookup returning empty `{}` must not inherit Object.prototype.slug = 'apple-iphone-16'.
      const emptyFallbackClient = makeStubClient((mode) => {
        if (mode.kind === 'list') return { data: [], error: null };
        return { data: {}, error: null };
      });
      assert.deepEqual(
        await resolveItemRoute(
          { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
          makeDeps(
            { kind: 'item', item: newCatItem, variant: null },
            emptyFallbackClient
          )
        ),
        { kind: 'not_found' }
      );

      // Uncached category lookup error propagates RateDataUnavailableError.
      const errorFallbackClient = makeStubClient((mode) => {
        if (mode.kind === 'list') return { data: [], error: null };
        return { data: null, error: { code: '500', message: 'lookup failed' } };
      });
      await assert.rejects(
        () =>
          resolveItemRoute(
            { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
            makeDeps(
              { kind: 'item', item: newCatItem, variant: null },
              errorFallbackClient
            )
          ),
        RateDataUnavailableError
      );
    }
  );
}

async function main() {
  console.warn('🧪 Server item-route guards suite (DOS/Rate#2849)');
  await testGetCachedCatalogSlugResolution();
  await testGetCachedItemBySlug();
  await testGetCachedItemVariants();
  await testGetCachedCategorySlugById();
  await testResolveItemRoute();
  console.warn('✅ Server item-route guards suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
