import assert from 'node:assert/strict';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  type MerchantOffer,
  type RateItem,
  type RateItemVariant,
} from '@/lib/rate-api';
import {
  buildApiItemFields,
  chooseItemVariant,
  itemProductPath,
  listApiItems,
  resolveApiItemContext,
  resolveListingItemContext,
  resolveVariantItemContext,
  toApiItem,
  type ApiItemContext,
  type ItemApiDeps,
} from '../item-api';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID_2 = '11111111-1111-4111-8111-111111111112';
const CAT_ID = '55555555-5555-4555-8555-555555555555';
const V128_ID = '22222222-2222-4222-8222-222222222128';
const V256_ID = '22222222-2222-4222-8222-222222222256';
const V256_CELL_ID = '22222222-2222-4222-8222-222222222257';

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

function makeItem(overrides: Record<string, unknown> = {}): RateItem {
  return {
    id: ITEM_ID,
    item_key: 'apple:iphone-16',
    slug: 'apple-iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    model: 'iPhone 16',
    category_id: CAT_ID,
    default_variant_id: V256_ID,
    min_price: 21990000,
    max_price: 25990000,
    price_variant_count: 2,
    merchant_count: 5,
    listing_count: 7,
    unknown_variant_listing_count: 1,
    updated_at: '2026-11-01T00:00:00Z',
    ...overrides,
  } as RateItem;
}

function makeVariant(
  id: string,
  storageGb: number | null,
  variantKey: string,
  overrides: Record<string, unknown> = {}
): RateItemVariant {
  return {
    id,
    item_id: ITEM_ID,
    slug: `apple-iphone-16-${variantKey}`,
    name: `Apple iPhone 16 ${variantKey.toUpperCase()}`,
    variant_key: variantKey,
    variant_name: storageGb ? `${storageGb}GB` : 'Standard',
    sort_order: storageGb ?? 999,
    storage_gb: storageGb,
    min_price: storageGb === 128 ? 21990000 : 24990000,
    max_price: storageGb === 128 ? 22990000 : 25990000,
    merchant_count: 3,
    ...overrides,
  } as RateItemVariant;
}

function makeOffer(
  id: string,
  overrides: Record<string, unknown> = {}
): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    title: 'Apple iPhone 16',
    price_current: 21990000,
    price_original: 24990000,
    currency: 'VND',
    stock: 10,
    rating_star: 4.9,
    rating_count: 20,
    url: 'https://shopee.vn/item-1',
    availability: 'in_stock',
    observed_at: '2026-11-01T00:00:00Z',
    merchant: {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Shopee Mall Store',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 1000,
      location: 'Ho Chi Minh',
      risk_score: 0.1,
      dosafe_risk_score: 0.1,
      review_risk_score: 0.1,
      review_risk_breakdown: { clean: true },
    },
    ...overrides,
  } as MerchantOffer;
}

interface QueryState {
  table: string;
  selectCols: string;
  eqs: Map<string, unknown>;
  ins: Map<string, readonly unknown[]>;
  isNulls: string[];
  nots: Array<{ col: string; op: string; val: unknown }>;
  limit: number | null;
}

type QueryExecutor = (state: QueryState) => Promise<unknown>;

function makeStubClient(
  exec: QueryExecutor,
  nullProto = false
): NonNullable<ItemApiDeps['client']> {
  const buildQuery = (table: string) => {
    const state: QueryState = {
      table,
      selectCols: '',
      eqs: new Map(),
      ins: new Map(),
      isNulls: [],
      nots: [],
      limit: null,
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
      is(col: string, _val: null) {
        state.isNulls.push(col);
        return builder;
      },
      not(col: string, op: string, val: unknown) {
        state.nots.push({ col, op, val });
        return builder;
      },
      async limit(n: number) {
        state.limit = n;
        return exec(state);
      },
      async maybeSingle() {
        return exec(state);
      },
    };
    return builder;
  };
  const client = {
    from(table: string) {
      return buildQuery(table);
    },
  };
  return (nullProto ? makeNullProto(client) : client) as unknown as NonNullable<
    ItemApiDeps['client']
  >;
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

async function testToApiItemAndPath(): Promise<void> {
  const plain = makeItem();
  const nullProto = makeNullProto(
    plain as unknown as Record<string, unknown>
  ) as unknown as RateItem;
  const frozen = Object.freeze({ ...plain });

  const expected = {
    id: ITEM_ID,
    item_key: 'apple:iphone-16',
    slug: 'apple-iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    model: 'iPhone 16',
    category_id: CAT_ID,
    min_price: 21990000,
    max_price: 25990000,
    price_variant_count: 2,
    merchant_count: 5,
    listing_count: 7,
    unknown_variant_listing_count: 1,
  };
  assert.deepEqual(toApiItem(plain), expected);
  assert.deepEqual(toApiItem(nullProto), expected);
  assert.deepEqual(toApiItem(frozen), expected);

  // Non-plain and inherited prototypes yield zeroed ApiItem
  const inheritedItem = Object.create(plain) as RateItem;
  const arrayItem = Object.assign([], plain) as unknown as RateItem;
  const zeroed = {
    id: '',
    item_key: '',
    slug: '',
    name: '',
    brand: '',
    model: '',
    category_id: null,
    min_price: 0,
    max_price: 0,
    price_variant_count: 0,
    merchant_count: 0,
    listing_count: 0,
    unknown_variant_listing_count: 0,
  };
  assert.deepEqual(toApiItem(inheritedItem), zeroed);
  assert.deepEqual(toApiItem(arrayItem), zeroed);
  assert.deepEqual(toApiItem(null as unknown as RateItem), zeroed);
  assert.deepEqual(
    toApiItem({
      ...plain,
      min_price: Number.NaN,
      max_price: Number.POSITIVE_INFINITY,
    }),
    { ...expected, min_price: 0, max_price: 0 }
  );

  // itemProductPath formatting and unsafe key/non-string protection
  assert.equal(
    itemProductPath('smartphones', 'apple-iphone-16'),
    '/smartphones/apple-iphone-16'
  );
  assert.equal(
    itemProductPath('/smartphones/', 'apple-iphone-16', '256gb'),
    '/smartphones/apple-iphone-16?v=256gb'
  );
  assert.equal(
    itemProductPath('smartphones', 'apple-iphone-16', '  '),
    '/smartphones/apple-iphone-16'
  );
  assert.equal(
    itemProductPath('smartphones', 'apple-iphone-16', '__proto__'),
    '/smartphones/apple-iphone-16'
  );
  assert.equal(
    itemProductPath('smartphones', 'apple-iphone-16', 'constructor'),
    '/smartphones/apple-iphone-16'
  );
  assert.equal(
    itemProductPath('smartphones', 'apple-iphone-16', null),
    '/smartphones/apple-iphone-16'
  );
  assert.equal(
    itemProductPath('' as string, 'apple-iphone-16', '128gb'),
    '/apple-iphone-16?v=128gb'
  );
  assert.equal(
    itemProductPath(null as unknown as string, undefined as unknown as string),
    '/'
  );
}

async function testChooseItemVariant(): Promise<void> {
  const item = makeItem();
  const v128 = makeVariant(V128_ID, 128, '128gb');
  const v256 = makeVariant(V256_ID, 256, '256gb');
  const v256Cell = makeVariant(V256_CELL_ID, 256, '256gb-cellular');

  const plainContext: ApiItemContext = {
    item,
    variants: [v128, v256],
    selected: v256,
    sizeChosen: false,
  };
  const nullProtoContext = makeNullProto({
    item: makeNullProto(item as unknown as Record<string, unknown>),
    variants: [
      makeNullProto(v128 as unknown as Record<string, unknown>),
      makeNullProto(v256 as unknown as Record<string, unknown>),
    ],
    selected: makeNullProto(v256 as unknown as Record<string, unknown>),
    sizeChosen: false,
  }) as unknown as ApiItemContext;

  const frozenVariants = Object.freeze([
    Object.freeze({ ...v128 }),
    Object.freeze({ ...v256 }),
  ]);
  const frozenContext = Object.freeze({
    item: Object.freeze({ ...item }),
    variants: frozenVariants,
    selected: Object.freeze({ ...v256 }),
    sizeChosen: false,
  }) as unknown as ApiItemContext;

  // 1. Exact listingVariantId wins
  const ownPlain = chooseItemVariant(plainContext, {
    storageGb: 256,
    listingVariantId: V128_ID,
  });
  const ownNullProto = chooseItemVariant(
    nullProtoContext,
    makeNullProto({ storageGb: 256, listingVariantId: V128_ID })
  );
  const ownFrozen = chooseItemVariant(frozenContext, {
    storageGb: 256,
    listingVariantId: V128_ID,
  });
  assert.equal(ownPlain.selected.id, V128_ID);
  assert.equal(ownPlain.sizeChosen, true);
  assert.equal(ownPlain.sizeMismatch, false);
  assert.deepEqual(ownNullProto, ownPlain);
  assert.deepEqual(ownFrozen, ownPlain);

  // 2. Unique storageGb match wins
  const sized = chooseItemVariant(plainContext, {
    storageGb: 128,
    listingVariantId: null,
  });
  assert.equal(sized.selected.id, V128_ID);
  assert.equal(sized.sizeChosen, true);
  assert.equal(sized.sizeMismatch, false);

  // 3. Missing storageGb sets sizeMismatch = true
  const missingSize = chooseItemVariant(plainContext, {
    storageGb: 512,
    listingVariantId: null,
  });
  assert.equal(missingSize.selected.id, V256_ID);
  assert.equal(missingSize.sizeChosen, false);
  assert.equal(missingSize.sizeMismatch, true);

  // 4. Ambiguous storageGb (2 variants with 256GB) leaves sizeChosen = false and sizeMismatch = false
  const ambiguousContext: ApiItemContext = {
    item,
    variants: [v128, v256, v256Cell],
    selected: v256,
    sizeChosen: false,
  };
  const ambiguous = chooseItemVariant(ambiguousContext, {
    storageGb: 256,
    listingVariantId: null,
  });
  assert.equal(ambiguous.sizeChosen, false);
  assert.equal(ambiguous.sizeMismatch, false);

  // 5. Single-variant Item selects its only variant even with null storageGb
  const singleContext: ApiItemContext = {
    item,
    variants: [v128],
    selected: v128,
    sizeChosen: false,
  };
  const single = chooseItemVariant(singleContext, {
    storageGb: null,
    listingVariantId: null,
  });
  assert.equal(single.selected.id, V128_ID);
  assert.equal(single.sizeChosen, true);
  assert.equal(single.sizeMismatch, false);

  // 6. Sparse array and non-plain entries in variants are safely skipped
  const sparseVariants: unknown[] = [];
  sparseVariants[1] = Object.create(v128); // non-plain inherited
  sparseVariants[2] = Object.assign([], v128); // array
  sparseVariants[3] = v256;
  const fromSparse = chooseItemVariant(
    {
      item,
      variants: sparseVariants as RateItemVariant[],
      selected: v256,
      sizeChosen: false,
    },
    { storageGb: null, listingVariantId: null }
  );
  assert.equal(fromSparse.variants.length, 1);
  assert.equal(fromSparse.selected.id, V256_ID);
  assert.equal(fromSparse.sizeChosen, true);
}

async function testResolveApiItemContextAndBuildFields(): Promise<void> {
  const item = makeItem();
  const v128 = makeVariant(V128_ID, 128, '128gb');
  const v256 = makeVariant(V256_ID, 256, '256gb');
  const unknownOffer = makeOffer('offer-1');

  const buildDeps = (useNullProto: boolean): ItemApiDeps => {
    const wrap = <T extends object>(obj: T): T =>
      useNullProto ? makeNullProto(obj) : obj;
    const baseDeps: ItemApiDeps = {
      resolveCatalogSlug: async (slug) => {
        if (slug === 'apple-iphone-16') {
          return wrap({
            kind: 'item' as const,
            item: wrap(item),
            variant: null,
          });
        }
        if (slug === 'apple-iphone-16-128gb') {
          return wrap({
            kind: 'variant' as const,
            item: wrap(item),
            variant: wrap(v128),
            retired: false,
          });
        }
        if (slug === 'apple-iphone-16-retired') {
          return wrap({
            kind: 'variant' as const,
            item: wrap(item),
            variant: wrap(v128),
            retired: true,
          });
        }
        if (slug === 'unlinked-phone') {
          return wrap({ kind: 'unlinked' as const, item: null, variant: null });
        }
        return null;
      },
      getItemVariants: async () => [wrap(v128), wrap(v256)],
      getItemOffers: async () =>
        wrap({
          byVariant: new Map<string, MerchantOffer[]>(),
          unknownVariant: [wrap(unknownOffer)],
        }),
    };
    return wrap(baseDeps);
  };

  const plainDeps = buildDeps(false);
  const nullProtoDeps = buildDeps(true);

  // Item slug with ?v=128gb
  const ctxPlain = await resolveApiItemContext(
    'apple-iphone-16',
    '128gb',
    plainDeps
  );
  const ctxNullProto = await resolveApiItemContext(
    'apple-iphone-16',
    '128gb',
    nullProtoDeps
  );
  assert.ok(ctxPlain);
  assert.equal(ctxPlain.selected.id, V128_ID);
  assert.equal(ctxPlain.sizeChosen, true);
  assert.deepEqual(ctxNullProto, ctxPlain);

  // Item slug without ?v= selects default_variant_id (v256)
  const ctxDefault = await resolveApiItemContext(
    'apple-iphone-16',
    undefined,
    plainDeps
  );
  assert.equal(ctxDefault?.selected.id, V256_ID);
  assert.equal(ctxDefault?.sizeChosen, false);

  // Variant slug selects its own variant
  const ctxVariantSlug = await resolveApiItemContext(
    'apple-iphone-16-128gb',
    undefined,
    plainDeps
  );
  assert.equal(ctxVariantSlug?.selected.id, V128_ID);
  assert.equal(ctxVariantSlug?.sizeChosen, true);

  // Retired variant slug falls back to default_variant_id with sizeChosen = false
  const ctxRetired = await resolveApiItemContext(
    'apple-iphone-16-retired',
    undefined,
    plainDeps
  );
  assert.equal(ctxRetired?.selected.id, V256_ID);
  assert.equal(ctxRetired?.sizeChosen, false);

  // Unlinked and unsafe prototype slugs return null
  assert.equal(
    await resolveApiItemContext('unlinked-phone', undefined, plainDeps),
    null
  );
  assert.equal(
    await resolveApiItemContext('__proto__', undefined, plainDeps),
    null
  );
  assert.equal(
    await resolveApiItemContext('constructor', undefined, plainDeps),
    null
  );
  assert.equal(
    await resolveApiItemContext('prototype', undefined, plainDeps),
    null
  );
  assert.equal(await resolveApiItemContext('   ', undefined, plainDeps), null);

  // buildApiItemFields parity + stripping prototype keys from offers
  const pollutedOfferJson = JSON.parse(
    '{"id":"offer-json","platform":"shopee","title":"Safe","price_current":100,"price_original":null,"stock":1,"rating_star":5,"rating_count":1,"url":"https://shopee.vn/1","__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","merchant":{"id":"m1","name":"Shop","platform":"shopee","is_official":true,"rating_star":5,"follower_count":1,"location":null,"risk_score":null,"dosafe_risk_score":null,"review_risk_score":null,"review_risk_breakdown":{"__proto__":{"p":1},"ok":true}}}'
  ) as MerchantOffer;
  const fieldsPlain = await buildApiItemFields(ctxPlain, plainDeps);
  const fieldsNullProto = await buildApiItemFields(
    ctxNullProto!,
    nullProtoDeps
  );
  assert.deepEqual(fieldsNullProto, fieldsPlain);
  assert.equal(fieldsPlain?.selected_variant, '128gb');
  assert.equal(fieldsPlain?.variants.length, 2);
  assert.equal(fieldsPlain?.unknown_variant_offers.length, 1);

  const fieldsWithStrippedOffer = await buildApiItemFields(ctxPlain, {
    getItemOffers: async () => ({
      byVariant: new Map(),
      unknownVariant: [
        null as unknown as MerchantOffer,
        Object.assign([], unknownOffer) as unknown as MerchantOffer,
        Object.create(unknownOffer) as MerchantOffer,
        pollutedOfferJson,
      ],
    }),
  });
  assert.equal(fieldsWithStrippedOffer?.unknown_variant_offers.length, 1);
  const copiedOffer = fieldsWithStrippedOffer!.unknown_variant_offers[0]!;
  assert.equal(
    Object.prototype.hasOwnProperty.call(copiedOffer, '__proto__'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(copiedOffer, 'constructor'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(copiedOffer, 'prototype'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      copiedOffer.merchant.review_risk_breakdown!,
      '__proto__'
    ),
    false
  );

  // ItemModelUnavailableError returns null cleanly
  const unavailableDeps: ItemApiDeps = {
    resolveCatalogSlug: async () => {
      throw new ItemModelUnavailableError('items', {
        code: 'PGRST205',
        message: 'missing',
      });
    },
    getItemOffers: async () => {
      throw new ItemModelUnavailableError('offers', {
        code: '42703',
        message: 'missing col',
      });
    },
  };
  assert.equal(
    await resolveApiItemContext('apple-iphone-16', undefined, unavailableDeps),
    null
  );
  assert.equal(await buildApiItemFields(ctxPlain, unavailableDeps), null);

  // resolveVariantItemContext delegates through resolveApiItemContext + chooseItemVariant
  const resolvedVariantCtx = await resolveVariantItemContext(
    'apple-iphone-16',
    128,
    null,
    plainDeps
  );
  assert.equal(resolvedVariantCtx?.selected.id, V128_ID);
  assert.equal(resolvedVariantCtx?.sizeChosen, true);
  assert.equal(
    await resolveVariantItemContext('unlinked-phone', 128, null, plainDeps),
    null
  );

  // Prototype keys as variant_key / id work cleanly through Map lookups
  const protoVariant = makeVariant('constructor', 64, 'toString');
  const protoCtx = await resolveApiItemContext('apple-iphone-16', undefined, {
    resolveCatalogSlug: async () => ({
      kind: 'item',
      item: makeItem({ default_variant_id: 'constructor' }),
      variant: null,
    }),
    getItemVariants: async () => [protoVariant],
  });
  assert.equal(protoCtx?.selected.id, 'constructor');
  assert.equal(protoCtx?.selected.variant_key, 'toString');
}

async function testResolveListingItemContext(): Promise<void> {
  const item = makeItem();
  const v128 = makeVariant(V128_ID, 128, '128gb');
  const v256 = makeVariant(V256_ID, 256, '256gb');

  const buildListingDeps = (useNullProto: boolean): ItemApiDeps => {
    const wrap = <T extends Record<string, unknown>>(obj: T): T =>
      useNullProto ? makeNullProto(obj) : obj;
    const client = makeStubClient(async (state) => {
      assert.equal(state.table, 'products');
      const rows: unknown[] = [
        null,
        'bad-row',
        Object.assign([], {
          item_id: ITEM_ID_2,
          platform: 'shopee',
          platform_item_id: 'p-1',
        }),
        Object.create({
          item_id: ITEM_ID_2,
          platform: 'shopee',
          platform_item_id: 'p-1',
        }),
        wrap({
          item_id: ITEM_ID_2,
          platform: 'shopee',
          platform_item_id: 'p-2',
        }),
        wrap({ item_id: ITEM_ID, platform: 'shopee', platform_item_id: 'p-1' }),
      ];
      return wrap({ data: rows, error: null });
    }, useNullProto);
    const deps: ItemApiDeps = {
      client,
      getItemById: async (id) =>
        id === ITEM_ID
          ? (wrap(
              item as unknown as Record<string, unknown>
            ) as unknown as RateItem)
          : null,
      getItemVariants: async () => [
        wrap(
          v128 as unknown as Record<string, unknown>
        ) as unknown as RateItemVariant,
        wrap(
          v256 as unknown as Record<string, unknown>
        ) as unknown as RateItemVariant,
      ],
    };
    return useNullProto
      ? (makeNullProto(deps as Record<string, unknown>) as ItemApiDeps)
      : deps;
  };

  // Rank order picks p-1 (ITEM_ID) over p-2 (ITEM_ID_2)
  const plainListing = await resolveListingItemContext(
    ['p-1', 'p-2'],
    'shopee',
    buildListingDeps(false)
  );
  const nullProtoListing = await resolveListingItemContext(
    ['p-1', 'p-2'],
    'shopee',
    buildListingDeps(true)
  );
  assert.ok(plainListing && plainListing !== 'no_variant');
  assert.equal(plainListing.item.id, ITEM_ID);
  assert.equal(plainListing.selected.id, V256_ID);
  assert.equal(plainListing.sizeChosen, false);
  assert.deepEqual(nullProtoListing, plainListing);

  // Prototype keys in platformItemIds work via Map
  const protoIdClient = makeStubClient(async () => ({
    data: [
      { item_id: ITEM_ID_2, platform: 'shopee', platform_item_id: 'toString' },
      { item_id: ITEM_ID, platform: 'shopee', platform_item_id: '__proto__' },
    ],
    error: null,
  }));
  const protoKeyListing = await resolveListingItemContext(
    ['__proto__', 'constructor', 'toString'],
    'shopee',
    {
      client: protoIdClient,
      getItemById: async (id) => (id === ITEM_ID ? item : null),
      getItemVariants: async () => [v128, v256],
    }
  );
  assert.ok(protoKeyListing && protoKeyListing !== 'no_variant');
  assert.equal(protoKeyListing.item.id, ITEM_ID);

  // Item with no published variants returns 'no_variant'
  const noVariantRes = await resolveListingItemContext(['p-1'], 'shopee', {
    client: makeStubClient(async () => ({
      data: [{ item_id: ITEM_ID, platform: 'shopee', platform_item_id: 'p-1' }],
      error: null,
    })),
    getItemById: async () => item,
    getItemVariants: async () => [],
  });
  assert.equal(noVariantRes, 'no_variant');

  // Missing schema error codes degrade to null (plain and null-proto errors)
  for (const code of ['42P01', '42703', 'PGRST204', 'PGRST205']) {
    const missingSchemaRes = await resolveListingItemContext(
      ['p-1'],
      'shopee',
      {
        client: makeStubClient(async () => ({
          data: null,
          error: makeNullProto({ code, message: 'missing schema' }),
        })),
      }
    );
    assert.equal(missingSchemaRes, null);
  }

  // Genuine DB errors, including non-plain / array-shaped errors, throw RateDataUnavailableError
  for (const errorPayload of [
    { code: '57014', message: 'statement timeout' },
    makeNullProto({ code: 'XX000', message: 'internal failure' }),
    ['array-error'],
    'string-error',
  ]) {
    await assert.rejects(
      () =>
        resolveListingItemContext(['p-1'], 'shopee', {
          client: makeStubClient(async () => ({
            data: null,
            error: errorPayload,
          })),
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
  }

  // Malformed non-record DB response envelopes fail closed with RateDataUnavailableError (#4954)
  for (const badEnvelope of [
    null,
    undefined,
    'bad-response',
    ['array-response'],
    Object.create({ data: [{ item_id: ITEM_ID }] }),
  ]) {
    await assert.rejects(
      () =>
        resolveListingItemContext(['p-1'], 'shopee', {
          client: makeStubClient(async () => badEnvelope),
          getItemById: async () => item,
          getItemVariants: async () => [v128],
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
  }

  // Plain envelopes with non-array data fail closed with RateDataUnavailableError (#5296)
  for (const badDataResponse of [
    { data: { item_id: ITEM_ID }, error: null },
    { data: 'not-array', error: null },
  ]) {
    await assert.rejects(
      () =>
        resolveListingItemContext(['p-1'], 'shopee', {
          client: makeStubClient(async () => badDataResponse),
          getItemById: async () => item,
          getItemVariants: async () => [v128],
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
  }
}

async function testListApiItems(): Promise<void> {
  const item1 = makeItem();
  const item2 = makeItem({ id: '__proto__', slug: 'proto-named-item' });
  const v128 = makeVariant(V128_ID, 128, '128gb');
  const vProto = makeVariant('constructor', 256, 'toString', {
    item_id: '__proto__',
  });

  const buildListDeps = (useNullProto: boolean): ItemApiDeps => {
    const wrap = <T extends Record<string, unknown>>(obj: T): T =>
      useNullProto ? makeNullProto(obj) : obj;
    const client = makeStubClient(async (state) => {
      assert.equal(state.table, 'categories');
      if (state.eqs.get('slug') === 'smartphones') {
        return wrap({ data: wrap({ id: CAT_ID }), error: null });
      }
      return wrap({ data: null, error: null });
    }, useNullProto);
    const deps: ItemApiDeps = {
      client,
      listItems: async (params) => {
        if (params.categoryId === CAT_ID) {
          return [
            wrap(
              item1 as unknown as Record<string, unknown>
            ) as unknown as RateItem,
            wrap(
              item2 as unknown as Record<string, unknown>
            ) as unknown as RateItem,
          ];
        }
        return [];
      },
      getItemVariantsBatch: async () =>
        new Map<string, RateItemVariant[]>([
          [
            ITEM_ID,
            [
              wrap(
                v128 as unknown as Record<string, unknown>
              ) as unknown as RateItemVariant,
            ],
          ],
          [
            '__proto__',
            [
              wrap(
                vProto as unknown as Record<string, unknown>
              ) as unknown as RateItemVariant,
            ],
          ],
        ]),
    };
    return useNullProto
      ? (makeNullProto(deps as Record<string, unknown>) as ItemApiDeps)
      : deps;
  };

  const plainRows = await listApiItems(
    'smartphones',
    { limit: 20, offset: 0, brands: ['Apple'] },
    buildListDeps(false)
  );
  const nullProtoRows = await listApiItems(
    'smartphones',
    makeNullProto({ limit: 20, offset: 0, brands: ['Apple'] }),
    buildListDeps(true)
  );
  assert.ok(plainRows);
  assert.equal(plainRows.length, 2);
  assert.equal(plainRows[0]?.variants.length, 1);
  assert.equal(plainRows[1]?.id, '__proto__');
  assert.equal(plainRows[1]?.variants[0]?.variant_key, 'toString');
  assert.deepEqual(nullProtoRows, plainRows);

  // Unknown category or prototype key slug triggers schema probe via listItems and returns []
  let probeCalled = 0;
  const unknownCatRows = await listApiItems(
    '__proto__',
    { limit: 10, offset: 0 },
    {
      client: makeStubClient(async () => {
        throw new Error('categories should not be queried for unsafe slug');
      }),
      listItems: async () => {
        probeCalled += 1;
        return [];
      },
    }
  );
  assert.deepEqual(unknownCatRows, []);
  assert.equal(probeCalled, 1);

  // Malformed category data (array from maybeSingle) fails closed with RateDataUnavailableError (#5296)
  await assert.rejects(
    () =>
      listApiItems(
        'smartphones',
        { limit: 10, offset: 0 },
        {
          client: makeStubClient(async () => ({
            data: [{ id: CAT_ID }], // array from maybeSingle is malformed
            error: null,
          })),
          listItems: async () => {
            probeCalled += 1;
            return [];
          },
        }
      ),
    (err: unknown) => err instanceof RateDataUnavailableError
  );
  assert.equal(probeCalled, 1);

  // Missing Item tables on unknown category returns null via ItemModelUnavailableError
  const missingTablesRes = await listApiItems(
    'unknown-category',
    { limit: 10, offset: 0 },
    {
      client: makeStubClient(async () => ({ data: null, error: null })),
      listItems: async () => {
        throw new ItemModelUnavailableError('items', {
          code: '42P01',
          message: 'missing',
        });
      },
    }
  );
  assert.equal(missingTablesRes, null);

  // Category DB error throws RateDataUnavailableError
  await assert.rejects(
    () =>
      listApiItems(
        'smartphones',
        { limit: 10, offset: 0 },
        {
          client: makeStubClient(async () => ({
            data: null,
            error: makeNullProto({ code: '57014', message: 'timeout' }),
          })),
        }
      ),
    (err: unknown) => err instanceof RateDataUnavailableError
  );

  // Non-Map return from getItemVariantsBatch and malformed items degrade cleanly
  const safeRows = await listApiItems(
    'all',
    { limit: 10, offset: 0 },
    {
      listItems: async () =>
        [
          null,
          Object.assign([], item1),
          Object.create(item1),
          item1,
        ] as unknown as RateItem[],
      getItemVariantsBatch: async () =>
        ({ [ITEM_ID]: [v128] }) as unknown as Map<string, RateItemVariant[]>,
    }
  );
  assert.equal(safeRows?.length, 1);
  assert.deepEqual(safeRows?.[0]?.variants, []);
}

async function testPrototypePollutionResistance(): Promise<void> {
  const item = makeItem();
  const v128 = makeVariant(V128_ID, 128, '128gb');
  const v256 = makeVariant(V256_ID, 256, '256gb');

  const pollutedArrayZero = makeVariant('polluted-v', 512, '512gb');

  await withPollutedPrototypes(
    {
      id: 'polluted-id',
      item_id: 'polluted-item-id',
      slug: 'polluted-slug',
      name: 'Polluted Name',
      brand: 'PollutedBrand',
      model: 'PollutedModel',
      category_id: 'polluted-cat',
      variant_key: 'polluted-key',
      min_price: 999999,
      max_price: 999999,
      data: [{ item_id: 'polluted-item-id', platform_item_id: 'p-1' }],
      error: { code: '42P01', message: 'polluted-error' },
      code: '42P01',
      message: 'polluted-msg',
      unknownVariant: [makeOffer('polluted-offer')],
      storageGb: 999,
      listingVariantId: V128_ID,
      brands: ['PollutedBrand'],
      search: 'polluted',
      from: () => {
        throw new Error('inherited from() must not be trusted');
      },
      client: makeStubClient(async () => {
        throw new Error('inherited client must not be used');
      }),
    },
    pollutedArrayZero,
    async () => {
      // 1. toApiItem ignores Object.prototype properties on sparse/empty record
      const emptyApi = toApiItem({} as RateItem);
      assert.equal(emptyApi.id, '');
      assert.equal(emptyApi.category_id, null);
      assert.equal(emptyApi.min_price, 0);

      // 2. chooseItemVariant ignores polluted page properties and sparse array hole
      const sparseVariants: RateItemVariant[] = [];
      sparseVariants[1] = v256;
      const chosen = chooseItemVariant(
        {
          item,
          variants: sparseVariants,
          selected: v256,
          sizeChosen: false,
        },
        {} as { storageGb: number | null; listingVariantId: string | null }
      );
      assert.equal(chosen.variants.length, 1);
      assert.equal(chosen.selected.id, V256_ID);
      assert.equal(chosen.sizeMismatch, false);

      // 3. resolveApiItemContext ignores sparse rawVariant hole [ , '256gb' ] and sparse variants
      const sparseVarParam: unknown[] = [];
      sparseVarParam[1] = '256gb';
      const ctx = await resolveApiItemContext(
        'apple-iphone-16',
        sparseVarParam,
        {
          resolveCatalogSlug: async () => ({
            kind: 'item',
            item: { ...item, default_variant_id: V128_ID },
            variant: null,
          }),
          getItemVariants: async () => {
            const arr: RateItemVariant[] = [];
            arr[1] = v128;
            arr[2] = v256;
            return arr;
          },
        }
      );
      assert.equal(ctx?.variants.length, 2);
      assert.equal(ctx?.selected.id, V128_ID);
      assert.equal(ctx?.sizeChosen, false);

      // 4. buildApiItemFields ignores Object.prototype.unknownVariant and Array.prototype[0]
      const fields = await buildApiItemFields(ctx!, {
        getItemOffers: async () => {
          const sparseOffers: MerchantOffer[] = [];
          sparseOffers[1] = makeOffer('real-offer');
          return {
            byVariant: new Map(),
            unknownVariant: sparseOffers,
          };
        },
      });
      assert.equal(fields?.unknown_variant_offers.length, 1);
      assert.equal(fields?.unknown_variant_offers[0]?.id, 'real-offer');

      const emptyOffersFields = await buildApiItemFields(ctx!, {
        getItemOffers: async () => ({}) as never,
      });
      assert.deepEqual(emptyOffersFields?.unknown_variant_offers, []);

      // 5. resolveListingItemContext ignores sparse platformItemIds and polluted DB responses
      const sparseIds: string[] = [];
      sparseIds[1] = 'p-real';
      // Empty envelope `{}` fails closed instead of inheriting polluted Object.prototype.data/error
      await assert.rejects(
        () =>
          resolveListingItemContext(sparseIds, 'shopee', {
            client: makeStubClient(async () => ({})),
            getItemById: async () => item,
            getItemVariants: async () => [v128],
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      const listing = await resolveListingItemContext(sparseIds, 'shopee', {
        client: makeStubClient(async () => ({ data: [] })),
        getItemById: async () => item,
        getItemVariants: async () => [v128],
      });
      assert.equal(listing, null);

      const sparseRowsRes = await resolveListingItemContext(
        sparseIds,
        'shopee',
        {
          client: makeStubClient(async () => {
            const sparseRows: unknown[] = [];
            sparseRows[1] = {
              item_id: ITEM_ID,
              platform: 'shopee',
              platform_item_id: 'p-real',
            };
            return { data: sparseRows, error: null };
          }),
          getItemById: async () => item,
          getItemVariants: async () => [v128],
        }
      );
      assert.ok(sparseRowsRes && sparseRowsRes !== 'no_variant');
      assert.equal(sparseRowsRes.item.id, ITEM_ID);

      // 6. listApiItems ignores Object.prototype on DB response, params, and sparse arrays
      let observedSearch: string | undefined;
      let observedBrands: readonly string[] | undefined;
      await assert.rejects(
        () =>
          listApiItems('smartphones', {} as { limit: number; offset: number }, {
            client: makeStubClient(async () => ({})),
            listItems: async () => [],
            getItemVariantsBatch: async () => new Map(),
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      const listRes = await listApiItems(
        'smartphones',
        {} as { limit: number; offset: number },
        {
          client: makeStubClient(async () => ({ data: null })),
          listItems: async (p) => {
            observedSearch = p.search;
            observedBrands = p.brands;
            const sparseItems: RateItem[] = [];
            sparseItems[1] = item;
            return sparseItems;
          },
          getItemVariantsBatch: async () => {
            const sparseBatchVariants: RateItemVariant[] = [];
            sparseBatchVariants[1] = v128;
            return new Map([[ITEM_ID, sparseBatchVariants]]);
          },
        }
      );
      assert.deepEqual(listRes, []);
      assert.equal(observedSearch, undefined);
      assert.equal(observedBrands, undefined);

      const listAllRes = await listApiItems(
        'all',
        {} as { limit: number; offset: number },
        {
          listItems: async (p) => {
            observedSearch = p.search;
            observedBrands = p.brands;
            const sparseItems: RateItem[] = [];
            sparseItems[1] = item;
            return sparseItems;
          },
          getItemVariantsBatch: async () => {
            const sparseBatchVariants: RateItemVariant[] = [];
            sparseBatchVariants[1] = v128;
            return new Map([[ITEM_ID, sparseBatchVariants]]);
          },
        }
      );
      assert.equal(observedSearch, undefined);
      assert.equal(observedBrands, undefined);
      assert.equal(listAllRes?.length, 1);
      assert.equal(listAllRes?.[0]?.variants.length, 1);
      assert.equal(listAllRes?.[0]?.variants[0]?.id, V128_ID);
    }
  );
}

async function run(): Promise<void> {
  await testToApiItemAndPath();
  await testChooseItemVariant();
  await testResolveApiItemContextAndBuildFields();
  await testResolveListingItemContext();
  await testListApiItems();
  await testPrototypePollutionResistance();
  process.stdout.write('✅ item-api guards suite passed\n');
}

run()
  .then(() => {
    console.log('✅ item-api passed');
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
