import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import {
  resetRateClientForTests,
  type CatalogSlugResolution,
  type RateItem,
  type RateItemVariant,
} from '@/lib/rate-api';
import {
  resolveCompareSlugs,
  resolveCompareTargets,
  resolveVersusPlan,
  resolveWatchlistSlug,
  type ItemCompareClient,
  type ItemCompareDeps,
} from '../item-compare';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const CAT_PHONE = '55555555-5555-4555-8555-555555555551';
const CAT_LAPTOP = '55555555-5555-4555-8555-555555555552';

const ITEM_IPHONE_ID = '11111111-1111-4111-8111-111111111101';
const ITEM_GALAXY_ID = '11111111-1111-4111-8111-111111111102';
const ITEM_LAPTOP_ID = '11111111-1111-4111-8111-111111111103';
const ITEM_SHARED_ID = '11111111-1111-4111-8111-111111111104';

const V_IPHONE_128 = '22222222-2222-4222-8222-222222222101';
const V_IPHONE_256 = '22222222-2222-4222-8222-222222222102';
const V_IPHONE_RETIRED = '22222222-2222-4222-8222-222222222103';
const V_GALAXY_256 = '22222222-2222-4222-8222-222222222201';
const V_LAPTOP_512 = '22222222-2222-4222-8222-222222222301';
const V_SHARED_STD = '22222222-2222-4222-8222-222222222401';

function toNullProto<T extends object>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    Object.defineProperty(out, key, {
      value: record[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

function makeItem(
  id: string,
  slug: string,
  categoryId: string | null,
  defaultVariantId: string | null
): RateItem {
  return {
    id,
    item_key: `brand:${slug}`,
    slug,
    name: slug,
    brand: 'Brand',
    model: slug,
    category_id: categoryId,
    default_variant_id: defaultVariantId,
    min_price: 10_000_000,
    max_price: 15_000_000,
    price_variant_count: 2,
    merchant_count: 3,
    listing_count: 4,
    unknown_variant_listing_count: 0,
    updated_at: '2026-11-01T00:00:00Z',
  };
}

function makeVariant(
  id: string,
  itemId: string,
  slug: string,
  variantKey: string,
  storageGb: number | null = null,
  sortOrder: number | null = null
): RateItemVariant {
  return {
    id,
    item_id: itemId,
    slug,
    name: slug,
    variant_key: variantKey,
    variant_name: variantKey.toUpperCase(),
    sort_order: sortOrder,
    storage_gb: storageGb,
    min_price: 10_000_000,
    max_price: 12_000_000,
    merchant_count: 2,
  };
}

const iphoneItem = makeItem(
  ITEM_IPHONE_ID,
  'apple-iphone-16',
  CAT_PHONE,
  V_IPHONE_256
);
const iphone128 = makeVariant(
  V_IPHONE_128,
  ITEM_IPHONE_ID,
  'apple-iphone-16-128gb',
  '128gb',
  128,
  1
);
const iphone256 = makeVariant(
  V_IPHONE_256,
  ITEM_IPHONE_ID,
  'apple-iphone-16-256gb',
  '256gb',
  256,
  2
);
const iphoneRetired = makeVariant(
  V_IPHONE_RETIRED,
  ITEM_IPHONE_ID,
  'apple-iphone-16-unknown',
  'unknown',
  null,
  null
);

const galaxyItem = makeItem(
  ITEM_GALAXY_ID,
  'Galaxy-S25',
  CAT_PHONE,
  V_GALAXY_256
);
const galaxy256 = makeVariant(
  V_GALAXY_256,
  ITEM_GALAXY_ID,
  'galaxy-s25-256gb',
  '256gb',
  256,
  1
);

const laptopItem = makeItem(
  ITEM_LAPTOP_ID,
  'macbook-air-m4',
  CAT_LAPTOP,
  V_LAPTOP_512
);
const laptop512 = makeVariant(
  V_LAPTOP_512,
  ITEM_LAPTOP_ID,
  'macbook-air-m4-512gb',
  '512gb',
  512,
  1
);

const sharedItem = makeItem(
  ITEM_SHARED_ID,
  'pixel-9a',
  CAT_PHONE,
  V_SHARED_STD
);
const sharedStd = makeVariant(
  V_SHARED_STD,
  ITEM_SHARED_ID,
  'pixel-9a',
  'standard',
  null,
  1
);

function buildDefaultDeps(nullProto = false): ItemCompareDeps {
  const resolutions = new Map<string, CatalogSlugResolution>([
    ['apple-iphone-16', { kind: 'item', item: iphoneItem, variant: null }],
    ['apple-iphone-15', { kind: 'item', item: iphoneItem, variant: null }],
    [
      'apple-iphone-16-128gb',
      {
        kind: 'variant',
        item: iphoneItem,
        variant: iphone128,
        retired: false,
      },
    ],
    [
      'apple-iphone-16-256gb',
      {
        kind: 'variant',
        item: iphoneItem,
        variant: iphone256,
        retired: false,
      },
    ],
    [
      'apple-iphone-16-unknown',
      {
        kind: 'variant',
        item: iphoneItem,
        variant: iphoneRetired,
        retired: true,
      },
    ],
    ['Galaxy-S25', { kind: 'item', item: galaxyItem, variant: null }],
    [
      'galaxy-s25-256gb',
      {
        kind: 'variant',
        item: galaxyItem,
        variant: galaxy256,
        retired: false,
      },
    ],
    ['macbook-air-m4', { kind: 'item', item: laptopItem, variant: null }],
    [
      'macbook-air-m4-512gb',
      {
        kind: 'variant',
        item: laptopItem,
        variant: laptop512,
        retired: false,
      },
    ],
    ['pixel-9a', { kind: 'item', item: sharedItem, variant: null }],
    ['unlinked-phone', { kind: 'unlinked', item: null, variant: null }],
  ]);

  const variantsByItem = new Map<string, RateItemVariant[]>([
    [ITEM_IPHONE_ID, [iphone128, iphone256]],
    [ITEM_GALAXY_ID, [galaxy256]],
    [ITEM_LAPTOP_ID, [laptop512]],
    [ITEM_SHARED_ID, [sharedStd]],
  ]);

  const rawDeps: ItemCompareDeps = {
    getCatalogSlugResolution: async (slug) => {
      const hit = resolutions.get(slug) ?? null;
      return hit && nullProto ? toNullProto(hit) : hit;
    },
    getItemVariants: async (item) => {
      const list = variantsByItem.get(item.id) ?? [];
      return nullProto ? list.map((v) => toNullProto(v)) : list;
    },
  };

  return nullProto ? toNullProto(rawDeps) : rawDeps;
}

interface QueryState {
  table: string;
  selectCols: string;
  eqs: Map<string, unknown>;
  ins: Map<string, readonly unknown[]>;
  contains: Map<string, unknown>;
  orders: Array<{ col: string; ascending?: boolean }>;
  limitVal: number | null;
  rangeFrom: number | null;
  rangeTo: number | null;
}

type QueryExecutor = (state: QueryState) => Promise<unknown>;

function makeStubQuery(table: string, exec: QueryExecutor) {
  const state: QueryState = {
    table,
    selectCols: '',
    eqs: new Map(),
    ins: new Map(),
    contains: new Map(),
    orders: [],
    limitVal: null,
    rangeFrom: null,
    rangeTo: null,
  };
  const builder = {
    select(cols: string) {
      state.selectCols = cols;
      return builder;
    },
    eq(col: string, val: unknown) {
      state.eqs.set(col, val);
      return builder;
    },
    in(col: string, vals: readonly unknown[]) {
      state.ins.set(col, vals);
      return builder;
    },
    contains(col: string, val: unknown) {
      state.contains.set(col, val);
      return builder;
    },
    order(col: string, opts?: { ascending?: boolean }) {
      state.orders.push({ col, ascending: opts?.ascending });
      return builder;
    },
    async limit(n: number) {
      state.limitVal = n;
      return exec(state);
    },
    async range(from: number, to: number) {
      state.rangeFrom = from;
      state.rangeTo = to;
      return exec(state);
    },
    async maybeSingle() {
      return exec(state);
    },
  };
  return builder;
}

function makePlainStubClient(
  exec: QueryExecutor,
  nullProto = false
): ItemCompareClient {
  const obj: ItemCompareClient = {
    from(table: string) {
      return makeStubQuery(table, exec);
    },
  };
  return nullProto ? toNullProto(obj) : obj;
}

class ClassSupabaseClient {
  private readonly exec: QueryExecutor;
  private readonly tag: string;

  constructor(exec: QueryExecutor, tag = 'base') {
    this.exec = exec;
    this.tag = tag;
  }

  from(table: string) {
    assert.ok(this.tag.length > 0);
    return makeStubQuery(table, this.exec);
  }
}

class SubclassSupabaseClient extends ClassSupabaseClient {
  constructor(exec: QueryExecutor) {
    super(exec, 'subclass');
  }
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayZeroValue: unknown,
  fn: () => Promise<void> | void
): Promise<void> {
  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  const savedArrayZero = Object.getOwnPropertyDescriptor(Array.prototype, '0');
  try {
    for (const [key, value] of Object.entries(objectProps)) {
      savedObjectDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
    Object.defineProperty(Array.prototype, '0', {
      value: arrayZeroValue,
      configurable: true,
      writable: true,
    });
    await fn();
  } finally {
    for (const [key, desc] of savedObjectDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    if (savedArrayZero) {
      Object.defineProperty(Array.prototype, '0', savedArrayZero);
    } else {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
  }
}

function createCatalogExecutor(nullProtoRows = false): QueryExecutor {
  const items = [iphoneItem, galaxyItem, laptopItem, sharedItem];
  const variants = [
    { ...iphone128, status: 'published' },
    { ...iphone256, status: 'published' },
    { ...iphoneRetired, status: 'archived' },
    { ...galaxy256, status: 'published' },
    { ...laptop512, status: 'published' },
    { ...sharedStd, status: 'published' },
    {
      id: '33333333-3333-4333-8333-333333333301',
      item_id: null,
      slug: 'unlinked-phone',
      name: 'Unlinked Phone',
      variant_key: null,
      status: 'published',
    },
  ];
  const formatRow = <T extends Record<string, unknown>>(row: T): T =>
    nullProtoRows ? toNullProto(row) : row;

  return async (state) => {
    if (state.table === 'items') {
      const slug = state.eqs.get('slug');
      if (typeof slug === 'string') {
        const hit = items.find((i) => i.slug === slug) ?? null;
        return {
          data: hit
            ? formatRow(hit as unknown as Record<string, unknown>)
            : null,
          error: null,
        };
      }
      const id = state.eqs.get('id');
      if (typeof id === 'string') {
        const hit = items.find((i) => i.id === id) ?? null;
        return {
          data: hit
            ? formatRow(hit as unknown as Record<string, unknown>)
            : null,
          error: null,
        };
      }
      const meta = state.contains.get('metadata') as
        { previous_slugs?: string[] } | undefined;
      if (meta?.previous_slugs?.[0] === 'apple-iphone-15') {
        return {
          data: [formatRow(iphoneItem as unknown as Record<string, unknown>)],
          error: null,
        };
      }
      return { data: [], error: null };
    }
    if (state.table === 'master_products') {
      const itemId = state.eqs.get('item_id');
      if (typeof itemId === 'string') {
        const list = variants
          .filter((v) => v.item_id === itemId && v.status === 'published')
          .map((v) => formatRow(v as unknown as Record<string, unknown>));
        return {
          data: state.rangeFrom && state.rangeFrom > 0 ? [] : list,
          error: null,
        };
      }
      const slug = state.eqs.get('slug');
      if (typeof slug === 'string') {
        const hit = variants.find((v) => v.slug === slug) ?? null;
        return {
          data: hit
            ? formatRow(hit as unknown as Record<string, unknown>)
            : null,
          error: null,
        };
      }
    }
    return { data: null, error: null };
  };
}

beforeEach(() => {
  delete process.env.RATE_ITEM_MODEL;
  resetRateClientForTests();
  mock.method(globalThis, 'fetch', async () =>
    Response.json(
      { code: 'PGRST205', message: 'Default fetch disabled in unit test' },
      { status: 404 }
    )
  );
});

afterEach(() => {
  mock.restoreAll();
  resetRateClientForTests();
});

test('resolveCompareTargets and resolveCompareSlugs resolve pins, deduplicate items via Map cache, and handle unlinked pins', async () => {
  let resolutionCalls = 0;
  const baseDeps = buildDefaultDeps(false);
  const deps: ItemCompareDeps = {
    getCatalogSlugResolution: async (slug) => {
      resolutionCalls += 1;
      return baseDeps.getCatalogSlugResolution!(slug);
    },
    getItemVariants: baseDeps.getItemVariants,
  };

  const targets = await resolveCompareTargets(
    [
      'apple-iphone-16@128gb',
      'apple-iphone-16',
      'apple-iphone-16-256gb',
      'Galaxy-S25',
      'unlinked-phone@256gb',
      'unlinked-phone@256gb',
      'unknown-slug',
      'unknown-slug',
    ],
    (raw) =>
      raw === 'unlinked-phone@256gb' ? 'unlinked-phone-256gb' : undefined,
    deps
  );

  assert.deepEqual(targets, [
    { variantSlug: 'apple-iphone-16-128gb', itemId: ITEM_IPHONE_ID },
    { variantSlug: 'galaxy-s25-256gb', itemId: ITEM_GALAXY_ID },
    { variantSlug: 'unlinked-phone-256gb', itemId: null },
    { variantSlug: 'unknown-slug', itemId: null },
  ]);
  // Repeated 'unlinked-phone' and 'unknown-slug' tokens share the per-call Map cache.
  assert.equal(resolutionCalls, 5);

  // Deps can also be passed directly as the 2nd argument to resolveCompareTargets.
  const directDepsTargets = await resolveCompareTargets(
    ['apple-iphone-16', 'macbook-air-m4'],
    baseDeps
  );
  assert.deepEqual(directDepsTargets, [
    { variantSlug: 'apple-iphone-16-256gb', itemId: ITEM_IPHONE_ID },
    { variantSlug: 'macbook-air-m4-512gb', itemId: ITEM_LAPTOP_ID },
  ]);

  assert.deepEqual(
    await resolveCompareSlugs(
      ['apple-iphone-16-unknown', 'Galaxy-S25', 'apple-iphone-15'],
      baseDeps
    ),
    ['apple-iphone-16-256gb', 'galaxy-s25-256gb']
  );
});

test('resolveVersusPlan and resolveWatchlistSlug cover render, redirect, legacy, retired, and shared slugs', async () => {
  const deps = buildDefaultDeps(false);

  assert.deepEqual(
    await resolveVersusPlan('apple-iphone-16', 'macbook-air-m4', deps),
    {
      kind: 'render',
      slugA: 'apple-iphone-16-256gb',
      slugB: 'macbook-air-m4-512gb',
      canonical: '/compare/apple-iphone-16-vs-macbook-air-m4',
    }
  );
  assert.deepEqual(
    await resolveVersusPlan('macbook-air-m4', 'apple-iphone-16-128gb', deps),
    {
      kind: 'redirect',
      to: '/compare/apple-iphone-16-vs-macbook-air-m4',
    }
  );
  assert.deepEqual(
    await resolveVersusPlan(
      'apple-iphone-16-128gb',
      'apple-iphone-16-256gb',
      deps
    ),
    { kind: 'not_found' }
  );
  assert.equal(await resolveVersusPlan('unlinked-a', 'unlinked-b', deps), null);

  assert.deepEqual(await resolveWatchlistSlug('apple-iphone-16', deps), {
    variantSlug: 'apple-iphone-16-256gb',
    itemSlug: 'apple-iphone-16',
    itemCategoryId: CAT_PHONE,
    sizeRequired: true,
  });
  assert.deepEqual(await resolveWatchlistSlug('apple-iphone-16-128gb', deps), {
    variantSlug: 'apple-iphone-16-128gb',
    itemSlug: 'apple-iphone-16',
    itemCategoryId: CAT_PHONE,
    sizeRequired: false,
  });
  assert.deepEqual(
    await resolveWatchlistSlug('apple-iphone-16-unknown', deps),
    {
      variantSlug: 'apple-iphone-16-256gb',
      itemSlug: 'apple-iphone-16',
      itemCategoryId: CAT_PHONE,
      sizeRequired: true,
    }
  );
  assert.deepEqual(await resolveWatchlistSlug('pixel-9a', deps), {
    variantSlug: 'pixel-9a',
    itemSlug: 'pixel-9a',
    itemCategoryId: CAT_PHONE,
    sizeRequired: false,
  });
  assert.equal(await resolveWatchlistSlug('unlinked-phone', deps), null);
});

test('Object.create(null) parity matches plain objects for deps, resolutions, rows, and clients', async () => {
  const plainDeps = buildDefaultDeps(false);
  const nullProtoDeps = buildDefaultDeps(true);

  const tokens = [
    'apple-iphone-16@128gb',
    'Galaxy-S25',
    'unlinked-phone',
    'apple-iphone-15',
  ];
  assert.deepEqual(
    await resolveCompareTargets(tokens, nullProtoDeps),
    await resolveCompareTargets(tokens, plainDeps)
  );
  assert.deepEqual(
    await resolveCompareSlugs(tokens, nullProtoDeps),
    await resolveCompareSlugs(tokens, plainDeps)
  );
  assert.deepEqual(
    await resolveVersusPlan(
      'apple-iphone-16-128gb',
      'macbook-air-m4',
      nullProtoDeps
    ),
    await resolveVersusPlan(
      'apple-iphone-16-128gb',
      'macbook-air-m4',
      plainDeps
    )
  );
  assert.deepEqual(
    await resolveWatchlistSlug('apple-iphone-16', nullProtoDeps),
    await resolveWatchlistSlug('apple-iphone-16', plainDeps)
  );

  // Client / supabase injection: plain stub, Object.create(null) stub, class & subclass SupabaseClient
  const plainClient = makePlainStubClient(createCatalogExecutor(false), false);
  const nullClient = makePlainStubClient(createCatalogExecutor(true), true);
  const classClient = new ClassSupabaseClient(createCatalogExecutor(false));
  const subclassClient = new SubclassSupabaseClient(
    createCatalogExecutor(true)
  );

  const clientVariants: ItemCompareDeps[] = [
    { client: plainClient },
    toNullProto({ client: nullClient }),
    { supabase: classClient },
    toNullProto({ supabase: subclassClient }),
  ];

  const expectedTargets = [
    { variantSlug: 'apple-iphone-16-128gb', itemId: ITEM_IPHONE_ID },
    { variantSlug: 'galaxy-s25-256gb', itemId: ITEM_GALAXY_ID },
    { variantSlug: 'unlinked-phone', itemId: null },
  ];
  for (const clientDeps of clientVariants) {
    assert.deepEqual(
      await resolveCompareTargets(
        ['apple-iphone-16@128gb', 'Galaxy-S25', 'unlinked-phone'],
        clientDeps
      ),
      expectedTargets
    );
    assert.deepEqual(
      await resolveVersusPlan('apple-iphone-15', 'macbook-air-m4', clientDeps),
      {
        kind: 'redirect',
        to: '/compare/apple-iphone-16-vs-macbook-air-m4',
      }
    );
    assert.deepEqual(
      await resolveWatchlistSlug('apple-iphone-16-unknown', clientDeps),
      {
        variantSlug: 'apple-iphone-16-256gb',
        itemSlug: 'apple-iphone-16',
        itemCategoryId: CAT_PHONE,
        sizeRequired: true,
      }
    );
  }
});

test('malformed, array, non-plain inputs, DB rows, sparse arrays, and prototype keys are rejected safely', async () => {
  const validDeps = buildDefaultDeps(false);

  // Non-array tokens and malformed non-string elements
  assert.deepEqual(await resolveCompareTargets(null as never, validDeps), []);
  assert.deepEqual(
    await resolveCompareTargets('apple-iphone-16' as never, validDeps),
    []
  );
  assert.deepEqual(
    await resolveCompareTargets(
      { 0: 'apple-iphone-16', length: 1 } as never,
      validDeps
    ),
    []
  );
  assert.deepEqual(
    await resolveCompareTargets(
      [
        123 as never,
        null as never,
        Object.create(null) as never,
        '   ',
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        'hasOwnProperty',
        'toLocaleString',
        'isPrototypeOf',
        'propertyIsEnumerable',
        '__proto__@128gb',
        'constructor@256gb',
        'apple-iphone-16@toString',
        'apple-iphone-16',
      ],
      validDeps
    ),
    [{ variantSlug: 'apple-iphone-16-256gb', itemId: ITEM_IPHONE_ID }]
  );

  // resolveUnlinkedPin returning prototype keys or non-strings is dropped
  assert.deepEqual(
    await resolveCompareTargets(
      ['unlinked-phone@256gb', 'Galaxy-S25'],
      () => 'constructor',
      validDeps
    ),
    [{ variantSlug: 'galaxy-s25-256gb', itemId: ITEM_GALAXY_ID }]
  );
  assert.deepEqual(
    await resolveCompareTargets(
      ['unlinked-phone@256gb'],
      () => '__proto__',
      validDeps
    ),
    []
  );
  assert.deepEqual(
    await resolveCompareTargets(
      ['unlinked-phone@256gb'],
      'not-a-function' as never,
      validDeps
    ),
    [{ variantSlug: 'unlinked-phone', itemId: null }]
  );

  // resolveVersusPlan and resolveWatchlistSlug reject non-strings and prototype keys
  for (const badSlug of [
    null,
    undefined,
    123,
    [],
    Object.create(null),
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'constructor@128gb',
  ]) {
    assert.deepEqual(
      await resolveVersusPlan(badSlug as never, 'apple-iphone-16', validDeps),
      { kind: 'not_found' }
    );
    assert.deepEqual(
      await resolveVersusPlan('apple-iphone-16', badSlug as never, validDeps),
      { kind: 'not_found' }
    );
    assert.equal(await resolveWatchlistSlug(badSlug as never, validDeps), null);
  }

  // Malformed / non-plain / array / custom-prototype DB rows and resolution objects
  class CustomItem {
    id = ITEM_IPHONE_ID;
    slug = 'apple-iphone-16';
  }
  const malformedDeps: ItemCompareDeps = {
    getCatalogSlugResolution: async (slug) => {
      if (slug === 'array-res') return [] as never;
      if (slug === 'class-res') {
        return { kind: 'item', item: new CustomItem(), variant: null } as never;
      }
      if (slug === 'proto-slug-item') {
        return {
          kind: 'item',
          item: makeItem(ITEM_IPHONE_ID, 'constructor', CAT_PHONE, null),
          variant: null,
        };
      }
      if (slug === 'bad-variant') {
        return {
          kind: 'variant',
          item: iphoneItem,
          variant: [] as never,
          retired: false,
        };
      }
      return null;
    },
    getItemVariants: async () => {
      const sparse: RateItemVariant[] = [];
      sparse[1] = [] as never;
      sparse[2] = new CustomItem() as never;
      sparse[3] = { ...iphone128, slug: 'toString' };
      sparse[4] = toNullProto(iphone256);
      return sparse;
    },
  };

  assert.equal(await resolveWatchlistSlug('array-res', malformedDeps), null);
  assert.equal(await resolveWatchlistSlug('class-res', malformedDeps), null);
  assert.equal(
    await resolveWatchlistSlug('proto-slug-item', malformedDeps),
    null
  );
  assert.equal(await resolveWatchlistSlug('bad-variant', malformedDeps), null);

  // Malformed DB client rows (sparse, arrays, custom class instances)
  const malformedDbClient = makePlainStubClient(async (state) => {
    if (state.table === 'items') {
      if (state.eqs.get('slug') === 'array-row') {
        return { data: [], error: null };
      }
      if (state.eqs.get('slug') === 'custom-row') {
        return { data: new CustomItem(), error: null };
      }
      if (state.eqs.get('slug') === 'apple-iphone-16') {
        return {
          data: toNullProto(iphoneItem as unknown as Record<string, unknown>),
          error: null,
        };
      }
      return { data: null, error: null };
    }
    if (state.table === 'master_products') {
      if (state.eqs.get('item_id') === ITEM_IPHONE_ID) {
        const sparse: unknown[] = [];
        sparse[1] = [] as never;
        sparse[2] = Object.create({
          id: 'inherited',
          item_id: ITEM_IPHONE_ID,
          slug: 'inherited',
          variant_key: '128gb',
        });
        sparse[3] = toNullProto(
          iphone256 as unknown as Record<string, unknown>
        );
        return { data: sparse, error: null };
      }
    }
    return { data: null, error: null };
  });

  assert.equal(
    await resolveWatchlistSlug('array-row', { client: malformedDbClient }),
    null
  );
  assert.equal(
    await resolveWatchlistSlug('custom-row', { client: malformedDbClient }),
    null
  );
  assert.deepEqual(
    await resolveWatchlistSlug('apple-iphone-16', {
      client: malformedDbClient,
    }),
    {
      variantSlug: 'apple-iphone-16-256gb',
      itemSlug: 'apple-iphone-16',
      itemCategoryId: CAT_PHONE,
      sizeRequired: false,
    }
  );

  // Missing-schema / DB error returns null cleanly via whenItemModel
  const missingSchemaClient = makePlainStubClient(async () => ({
    data: null,
    error: toNullProto({ code: 'PGRST205', message: 'table missing' }),
  }));
  assert.equal(
    await resolveCompareTargets(['apple-iphone-16'], {
      client: missingSchemaClient,
    }),
    null
  );
  assert.equal(
    await resolveVersusPlan('apple-iphone-16', 'macbook-air-m4', {
      client: missingSchemaClient,
    }),
    null
  );
  assert.equal(
    await resolveWatchlistSlug('apple-iphone-16', {
      client: missingSchemaClient,
    }),
    null
  );

  // Invalid client objects fail closed (return null via whenItemModel)
  for (const invalidClient of [
    null,
    [],
    new Date(),
    {},
    Object.create(null),
    { from: 'not-a-function' },
  ]) {
    assert.equal(
      await resolveCompareTargets(['apple-iphone-16'], {
        client: invalidClient as never,
      }),
      null
    );
    assert.equal(
      await resolveWatchlistSlug('apple-iphone-16', {
        supabase: invalidClient as never,
      }),
      null
    );
  }

  // Non-plain deps objects are ignored (fall back to default fetch, which is 404 PGRST205 -> null)
  class CustomDeps {
    getCatalogSlugResolution = validDeps.getCatalogSlugResolution;
    getItemVariants = validDeps.getItemVariants;
  }
  assert.equal(
    await resolveCompareTargets(['apple-iphone-16'], new CustomDeps() as never),
    null
  );
  assert.equal(
    await resolveCompareTargets(['apple-iphone-16'], [] as never),
    null
  );
});

test('Object.prototype and Array.prototype[0] pollution cannot leak into item-compare', async () => {
  const pollutedItem = makeItem(
    '99999999-9999-4999-8999-999999999999',
    'polluted-item',
    'polluted-cat',
    'polluted-default-v'
  );
  const pollutedVariant = makeVariant(
    '88888888-8888-4888-8888-888888888888',
    pollutedItem.id,
    'polluted-variant-slug',
    '999gb',
    999,
    1
  );

  await withPollutedPrototypes(
    {
      kind: 'item',
      item: pollutedItem,
      variant: pollutedVariant,
      variants: [pollutedVariant],
      retired: true,
      id: pollutedItem.id,
      item_id: pollutedItem.id,
      slug: 'polluted-slug',
      variant_key: '999gb',
      category_id: 'polluted-cat',
      default_variant_id: 'polluted-default-v',
      data: pollutedItem,
      error: { code: 'PGRST205', message: 'polluted error' },
      code: 'PGRST205',
      message: 'polluted message',
      status: 'archived',
      client: makePlainStubClient(async () => {
        throw new Error('inherited client must not be used');
      }),
      supabase: makePlainStubClient(async () => {
        throw new Error('inherited supabase must not be used');
      }),
      getCatalogSlugResolution: async () => {
        throw new Error('inherited getCatalogSlugResolution must not be used');
      },
      getItemVariants: async () => {
        throw new Error('inherited getItemVariants must not be used');
      },
      from: () => {
        throw new Error('Object.prototype.from must not be resolved');
      },
      select: () => {
        throw new Error('Object.prototype.select must not be resolved');
      },
      eq: () => {
        throw new Error('Object.prototype.eq must not be resolved');
      },
      maybeSingle: () => {
        throw new Error('Object.prototype.maybeSingle must not be resolved');
      },
    },
    'evil-array-zero-token',
    async () => {
      // 1. Sparse tokens array ignores Array.prototype[0]
      const sparseTokens: string[] = [];
      sparseTokens[1] = 'apple-iphone-16';
      const validDeps = buildDefaultDeps(false);
      assert.deepEqual(await resolveCompareTargets(sparseTokens, validDeps), [
        { variantSlug: 'apple-iphone-16-256gb', itemId: ITEM_IPHONE_ID },
      ]);

      // 2. Empty deps {} ignores polluted Object.prototype.client/supabase/getCatalogSlugResolution
      //    (falls back to default fetch, which returns PGRST205 -> null, never throwing).
      assert.equal(await resolveCompareTargets(['apple-iphone-16'], {}), null);

      // 3. Passing `{}` as client does NOT pick up Object.prototype.from
      assert.equal(
        await resolveWatchlistSlug('apple-iphone-16', {
          client: {} as never,
        }),
        null
      );

      // 4. Incomplete query builder does NOT pick up Object.prototype.select/eq/maybeSingle
      const incompleteClient = makePlainStubClient(async () => ({
        data: null,
        error: null,
      }));
      const badQueryClient: ItemCompareClient = {
        from: () => ({}),
      };
      assert.equal(
        await resolveWatchlistSlug('apple-iphone-16', {
          client: badQueryClient,
        }),
        null
      );
      assert.equal(
        await resolveWatchlistSlug('apple-iphone-16', {
          client: incompleteClient,
        }),
        null
      );

      // 5. Missing own category_id / default_variant_id / retired on item/resolution do NOT inherit from Object.prototype
      const minimalItem: RateItem = {
        id: ITEM_IPHONE_ID,
        item_key: 'apple:iphone-16',
        slug: 'apple-iphone-16',
        name: 'Apple iPhone 16',
        brand: 'Apple',
        model: 'iPhone 16',
        category_id: undefined as unknown as string | null,
        default_variant_id: undefined as unknown as string | null,
        min_price: 20_000_000,
        max_price: 25_000_000,
        price_variant_count: 2,
        merchant_count: 2,
        listing_count: 2,
        unknown_variant_listing_count: 0,
        updated_at: null,
      };
      const sparseVariants: RateItemVariant[] = [];
      sparseVariants[1] = iphone128;
      sparseVariants[2] = iphone256;

      const pollutedDeps: ItemCompareDeps = {
        getCatalogSlugResolution: async (slug) => {
          if (slug === 'empty-res') return {} as never;
          if (slug === 'apple-iphone-16') {
            return { kind: 'item', item: minimalItem, variant: null };
          }
          if (slug === 'apple-iphone-16-128gb') {
            return {
              kind: 'variant',
              item: minimalItem,
              variant: iphone128,
            } as unknown as CatalogSlugResolution;
          }
          return null;
        },
        getItemVariants: async () => sparseVariants,
      };

      assert.deepEqual(
        await resolveCompareTargets(['empty-res'], pollutedDeps),
        [{ variantSlug: 'empty-res', itemId: null }]
      );
      assert.deepEqual(
        await resolveWatchlistSlug('apple-iphone-16', pollutedDeps),
        {
          variantSlug: 'apple-iphone-16-128gb',
          itemSlug: 'apple-iphone-16',
          itemCategoryId: null,
          sizeRequired: true,
        }
      );
      assert.deepEqual(
        await resolveWatchlistSlug('apple-iphone-16-128gb', pollutedDeps),
        {
          variantSlug: 'apple-iphone-16-128gb',
          itemSlug: 'apple-iphone-16',
          itemCategoryId: null,
          sizeRequired: false,
        }
      );
    }
  );
});
