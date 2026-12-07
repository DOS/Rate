import test from 'node:test';
import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import type { RateItem, RateItemVariant } from '../../../lib/rate-api';
import {
  buildApiItemFields,
  chooseItemVariant,
  itemProductPath,
  listApiItems,
  resolveApiItemContext,
  resolveListingItemContext,
  toApiItem,
  type ApiItemContext,
  type ItemApiDeps,
} from '../item-api';
import {
  getCachedItemLinksForMasters,
  getItemBrandFacets,
  getItemCatalogPage,
  getItemCount,
  getItemSlugByVariantSlug,
  getItemSlugsFor,
  groupCatalogRowsByItemWithStatus,
  whenItemModel,
  type ItemDirectoryDeps,
} from '../item-directory';
import {
  resolveCompareSlugs,
  resolveCompareTargets,
  resolveVersusPlan,
  resolveWatchlistSlug,
  type ItemCompareClient,
  type ItemCompareDeps,
} from '../item-compare';
import {
  getCachedCatalogSlugResolution,
  getCachedCategorySlugById,
  getCachedItemBySlug,
  getCachedItemVariants,
  resolveItemRoute,
  type ItemRouteDeps,
} from '../item-route';
import {
  itemSlugFromVariantSlug,
  planItemRoute,
  resolveWebItemModelMode,
  sanitizeVariantParam,
} from '../item-model';
import { parseCompareSlugs } from '../compare-selection';

const SPARSE_LEN = 10_000_000;

function createRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function createThrowingGetterObject(
  keys: readonly string[]
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`hostile getter triggered for ${key}`);
      },
    });
  }
  return obj;
}

function createHoleWatchedSparseArray<T>(
  length: number,
  entries: ReadonlyArray<readonly [number, T]>
): { array: T[]; probedHoles: string[] } {
  const target = new Array<T>(length);
  for (const [index, value] of entries) {
    target[index] = value;
  }
  const probedHoles: string[] = [];
  const isNumericIndex = (prop: string | symbol): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);

  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      if (
        isNumericIndex(prop) &&
        !Object.prototype.hasOwnProperty.call(t, prop)
      ) {
        probedHoles.push(`get:${prop}`);
      }
      return Reflect.get(t, prop, receiver);
    },
    has(t, prop) {
      if (
        isNumericIndex(prop) &&
        !Object.prototype.hasOwnProperty.call(t, prop)
      ) {
        probedHoles.push(`has:${prop}`);
      }
      return Reflect.has(t, prop);
    },
    getOwnPropertyDescriptor(t, prop) {
      if (
        isNumericIndex(prop) &&
        !Object.prototype.hasOwnProperty.call(t, prop)
      ) {
        probedHoles.push(`desc:${prop}`);
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
  });

  return { array: proxy, probedHoles };
}

function makeItem(overrides: Partial<RateItem> = {}): RateItem {
  return {
    id: 'item-1',
    item_key: 'apple:iphone-16',
    slug: 'apple-iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    model: 'iPhone 16',
    category_id: 'cat-smartphones',
    default_variant_id: 'var-128',
    min_price: 20_000_000,
    max_price: 25_000_000,
    price_variant_count: 2,
    merchant_count: 3,
    listing_count: 5,
    unknown_variant_listing_count: 0,
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeVariant(
  overrides: Partial<RateItemVariant> = {}
): RateItemVariant {
  return {
    id: 'var-128',
    item_id: 'item-1',
    slug: 'apple-iphone-16-128gb',
    name: 'Apple iPhone 16 128GB',
    variant_key: '128gb',
    variant_name: '128GB',
    sort_order: 1,
    storage_gb: 128,
    min_price: 20_000_000,
    max_price: 21_000_000,
    merchant_count: 2,
    ...overrides,
  };
}

function makeMasterRow(id: string, slug: string): MasterProduct {
  return {
    id,
    slug,
    name: `Product ${slug}`,
    brand: 'Apple',
    model: slug,
    category_id: 'cat-smartphones',
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 2,
  } as unknown as MasterProduct;
}

async function withPollutedDescriptorPrototype(
  fn: () => Promise<void> | void
): Promise<void> {
  const keys = ['value', 'writable', 'enumerable', 'configurable'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const key of keys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    }
    const valDesc = Object.create(null) as PropertyDescriptor;
    valDesc.value = 'polluted-value';
    valDesc.configurable = true;
    valDesc.writable = true;
    valDesc.enumerable = false;
    Object.defineProperty(Object.prototype, 'value', valDesc);

    const boolDesc = Object.create(null) as PropertyDescriptor;
    boolDesc.value = false;
    boolDesc.configurable = true;
    boolDesc.writable = true;
    boolDesc.enumerable = false;
    Object.defineProperty(Object.prototype, 'writable', boolDesc);
    Object.defineProperty(Object.prototype, 'enumerable', boolDesc);
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

test('revoked Proxy and throwing getters are caught across all 6 modules', async () => {
  const revokedObj = createRevokedProxy({
    id: 'item-1',
    slug: 'apple-iphone-16',
  });
  const revokedArr = createRevokedProxy(['apple-iphone-16']);
  const throwingItem = createThrowingGetterObject([
    'id',
    'slug',
    'name',
    'min_price',
    'max_price',
    'variants',
    'selected',
    'item',
    'client',
    'resolveCatalogSlug',
  ]);

  // item-api.ts
  const emptyApiItem = toApiItem(revokedObj as unknown as RateItem);
  assert.equal(emptyApiItem.id, '');
  assert.equal(emptyApiItem.min_price, 0);

  const throwingApiItem = toApiItem(throwingItem as unknown as RateItem);
  assert.equal(throwingApiItem.id, '');
  assert.equal(throwingApiItem.min_price, 0);

  assert.equal(
    await resolveApiItemContext('apple-iphone-16', revokedArr, {
      resolveCatalogSlug: async () => ({
        kind: 'item',
        item: revokedObj as unknown as RateItem,
        variant: null,
      }),
    }),
    null
  );
  assert.equal(
    await buildApiItemFields(revokedObj as unknown as ApiItemContext),
    null
  );
  const chosenRevoked = chooseItemVariant(
    revokedObj as unknown as ApiItemContext,
    revokedObj as unknown as {
      storageGb: number | null;
      listingVariantId: string | null;
    }
  );
  assert.equal(chosenRevoked.sizeChosen, false);
  assert.equal(chosenRevoked.variants.length, 0);

  assert.equal(
    await resolveListingItemContext(
      revokedArr as unknown as readonly string[],
      null,
      revokedObj as unknown as ItemApiDeps
    ),
    null
  );

  // item-directory.ts
  assert.equal(
    await whenItemModel('revoked', async () => {
      throw revokedObj;
    }),
    null
  );
  const emptyLinks = await getCachedItemLinksForMasters(
    revokedArr as unknown as readonly string[],
    revokedObj as unknown as ItemDirectoryDeps
  );
  assert.equal(emptyLinks.size, 0);

  const groupedRevoked = await groupCatalogRowsByItemWithStatus(
    revokedArr as unknown as readonly MasterProduct[],
    revokedObj as unknown as ItemDirectoryDeps
  );
  assert.deepEqual(groupedRevoked.rows, []);

  assert.equal(
    await getItemCatalogPage(
      async () => [revokedObj as unknown as MasterProduct],
      0,
      10,
      undefined,
      {
        getItemLinksForMasters: async () => new Map(),
      }
    ).then((rows) => rows?.length ?? -1),
    0
  );

  const facetsRevoked = await getItemBrandFacets('cat-1', 'smartphones', {
    getCategoryItemBrandFacets: async () => [revokedObj as never],
  });
  assert.deepEqual(facetsRevoked, { brands: [], categorySlug: 'smartphones' });

  const countRevoked = await getItemCount({
    countPublishedItems: async () => throwingItem as unknown as number,
  });
  assert.equal(countRevoked, 0);

  const slugMapRevoked = await getItemSlugByVariantSlug({
    getItemSlugByVariantSlug: async () => [revokedArr] as never,
  });
  assert.equal(slugMapRevoked?.size, 0);

  // item-compare.ts
  const throwingClient = createThrowingGetterObject(['from']);
  assert.equal(
    await resolveCompareTargets(['apple-iphone-16'], {
      client: throwingClient as unknown as ItemCompareClient,
    }),
    null
  );
  assert.equal(
    await resolveCompareTargets(['apple-iphone-16'], {
      client: revokedObj as unknown as ItemCompareClient,
    }),
    null
  );
  const compareTargetsRevoked = await resolveCompareTargets(
    revokedArr as unknown as readonly string[],
    {
      getCatalogSlugResolution: async () => null,
      getItemVariants: async () => [],
    }
  );
  assert.deepEqual(compareTargetsRevoked, []);

  assert.equal(
    await resolveVersusPlan('a', 'b', {
      client: revokedObj as unknown as ItemCompareClient,
    }),
    null
  );
  assert.equal(
    await resolveWatchlistSlug('a', {
      client: revokedObj as unknown as ItemCompareClient,
    }),
    null
  );

  // item-route.ts
  assert.equal(
    await getCachedCatalogSlugResolution('apple-iphone-16', {
      resolveCatalogSlug: async () => ({
        kind: 'item',
        item: revokedObj as unknown as RateItem,
        variant: null,
      }),
    }),
    null
  );
  assert.equal(
    await getCachedItemBySlug('apple-iphone-16', {
      getItemBySlug: async () => throwingItem as unknown as RateItem,
    }),
    null
  );
  assert.deepEqual(
    await getCachedItemVariants(revokedObj as unknown as RateItem, {
      getItemVariants: async () => [],
    }),
    []
  );
  assert.deepEqual(
    await resolveItemRoute(
      revokedObj as never,
      revokedObj as unknown as ItemRouteDeps
    ),
    { kind: 'not_found' }
  );
  await assert.rejects(
    () =>
      getCachedCategorySlugById({
        client: throwingClient as never,
      }),
    /Categories client is unavailable/
  );

  // item-model.ts
  assert.equal(resolveWebItemModelMode(undefined, revokedObj), 'item');
  assert.equal(
    resolveWebItemModelMode(
      undefined,
      createThrowingGetterObject(['RATE_ITEM_MODEL'])
    ),
    'item'
  );
  assert.equal(sanitizeVariantParam(revokedArr), null);
  assert.deepEqual(planItemRoute(revokedObj as never), { kind: 'not_found' });
  assert.deepEqual(planItemRoute(throwingItem as never), { kind: 'not_found' });

  // compare-selection.ts
  assert.deepEqual(parseCompareSlugs(revokedArr as unknown as string[]), []);
});

test('sparse [1e7] arrays never probe holes across all 6 modules', async () => {
  const item = makeItem();
  const v128 = makeVariant();

  // item-api.ts: rawVariant, variants, unknownVariant, platformItemIds, brands, rawItems
  const sparseRawVariant = createHoleWatchedSparseArray<string>(SPARSE_LEN, [
    [SPARSE_LEN - 1, '128gb'],
  ]);
  const sparseVariants = createHoleWatchedSparseArray<RateItemVariant>(
    SPARSE_LEN,
    [[5_000_000, v128]]
  );
  const sparseOffers = createHoleWatchedSparseArray<Record<string, unknown>>(
    SPARSE_LEN,
    [[9_999_999, { id: 'offer-1', price: 19_000_000 }]]
  );
  const apiCtx = await resolveApiItemContext(
    'apple-iphone-16',
    sparseRawVariant.array,
    {
      resolveCatalogSlug: async () => ({ kind: 'item', item, variant: null }),
      getItemVariants: async () => sparseVariants.array,
    }
  );
  assert.equal(apiCtx?.selected.id, 'var-128');
  assert.deepEqual(sparseRawVariant.probedHoles, []);
  assert.deepEqual(sparseVariants.probedHoles, []);

  const fields = await buildApiItemFields(
    {
      item,
      variants: sparseVariants.array,
      selected: v128,
      sizeChosen: true,
    },
    {
      getItemOffers: async () =>
        ({
          unknownVariant: sparseOffers.array,
        }) as never,
    }
  );
  assert.equal(fields?.unknown_variant_offers.length, 1);
  assert.deepEqual(sparseOffers.probedHoles, []);

  const sparseBrands = createHoleWatchedSparseArray<string>(SPARSE_LEN, [
    [4_000_000, 'Apple'],
  ]);
  const sparseItems = createHoleWatchedSparseArray<RateItem>(SPARSE_LEN, [
    [8_000_000, item],
  ]);
  let capturedBrands: readonly string[] | undefined;
  const listed = await listApiItems(
    'all',
    { brands: sparseBrands.array, limit: 10, offset: 0 },
    {
      listItems: async (p) => {
        capturedBrands = p.brands;
        return sparseItems.array;
      },
      getItemVariantsBatch: async () =>
        new Map([['item-1', sparseVariants.array]]),
    }
  );
  assert.deepEqual(capturedBrands, ['Apple']);
  assert.equal(listed?.length, 1);
  assert.deepEqual(sparseBrands.probedHoles, []);
  assert.deepEqual(sparseItems.probedHoles, []);

  // item-directory.ts: masterIds, rows, slugs, brand facets
  const sparseMasterIds = createHoleWatchedSparseArray<string>(SPARSE_LEN, [
    [7_000_000, 'master-1'],
  ]);
  const links = await getCachedItemLinksForMasters(sparseMasterIds.array, {
    getItemLinksForMasters: async (ids) =>
      new Map(ids.map((id) => [id, { item, variants: [v128] }])),
  });
  assert.equal(links.size, 1);
  assert.deepEqual(sparseMasterIds.probedHoles, []);

  const sparseRows = createHoleWatchedSparseArray<MasterProduct>(SPARSE_LEN, [
    [6_000_000, makeMasterRow('master-1', 'apple-iphone-16-128gb')],
  ]);
  const grouped = await groupCatalogRowsByItemWithStatus(sparseRows.array, {
    getItemLinksForMasters: async () => new Map(),
  });
  assert.equal(grouped.rows.length, 1);
  assert.deepEqual(sparseRows.probedHoles, []);

  const sparseSlugs = createHoleWatchedSparseArray<string>(SPARSE_LEN, [
    [3_000_000, 'apple-iphone-16-128gb'],
  ]);
  const slugMap = await getItemSlugsFor(sparseSlugs.array, undefined, {
    getItemSlugByVariantSlug: async () =>
      new Map([['apple-iphone-16-128gb', 'apple-iphone-16']]),
  });
  assert.deepEqual(slugMap, { 'apple-iphone-16-128gb': 'apple-iphone-16' });
  assert.deepEqual(sparseSlugs.probedHoles, []);

  // item-compare.ts: tokens
  const sparseTokens = createHoleWatchedSparseArray<string>(SPARSE_LEN, [
    [2_000_000, 'apple-iphone-16'],
  ]);
  const compareDeps: ItemCompareDeps = {
    getCatalogSlugResolution: async (slug) =>
      slug === 'apple-iphone-16' ? { kind: 'item', item, variant: null } : null,
    getItemVariants: async () => sparseVariants.array,
  };
  const compareSlugs = await resolveCompareSlugs(
    sparseTokens.array,
    compareDeps
  );
  assert.deepEqual(compareSlugs, ['apple-iphone-16-128gb']);
  assert.deepEqual(sparseTokens.probedHoles, []);

  // item-route.ts: variants
  const routeVariants = await getCachedItemVariants(item, {
    getItemVariants: async () => sparseVariants.array,
  });
  assert.equal(routeVariants.length, 1);
  assert.deepEqual(sparseVariants.probedHoles, []);

  // item-model.ts: sanitizeVariantParam and planItemRoute
  const sparseParam = createHoleWatchedSparseArray<string>(SPARSE_LEN, [
    [9_000_000, '256gb'],
  ]);
  assert.equal(sanitizeVariantParam(sparseParam.array), null);
  assert.deepEqual(sparseParam.probedHoles, []);

  const routePlan = planItemRoute({
    resolution: { kind: 'item', item, variant: null },
    requestedSlug: 'apple-iphone-16',
    requestedVariant: '128gb',
    categoryBasePath: '/smartphones',
    variants: sparseVariants.array,
  });
  assert.equal(routePlan.kind, 'render');
  assert.deepEqual(sparseVariants.probedHoles, []);

  // compare-selection.ts: parseCompareSlugs
  const sparseCsv = createHoleWatchedSparseArray<string>(SPARSE_LEN, [
    [1_000_000, 'apple-iphone-16'],
  ]);
  assert.deepEqual(parseCompareSlugs(sparseCsv.array), []);
  assert.deepEqual(sparseCsv.probedHoles, []);
});

test('Object.create(null) descriptors resist Object.prototype descriptor pollution', async () => {
  const item = makeItem();
  const v128 = makeVariant();
  const offerPayload = JSON.parse(
    '{"id":"offer-1","price":19000000,"__proto__":{"polluted":true},"constructor":"bad","toString":"bad"}'
  ) as Record<string, unknown>;
  const rawRow = JSON.parse(
    '{"id":"m-1","slug":"apple-iphone-16-128gb","name":"iPhone","__proto__":{"x":1},"prototype":"bad"}'
  ) as MasterProduct;
  const offersDep: ItemApiDeps = {
    getItemOffers: async () => ({ unknownVariant: [offerPayload] }) as never,
  };
  const linksDep: ItemDirectoryDeps = {
    getItemLinksForMasters: async () => new Map(),
    getItemSlugByVariantSlug: async () =>
      new Map([['apple-iphone-16-128gb', 'apple-iphone-16']]),
  };

  await withPollutedDescriptorPrototype(async () => {
    // item-api.ts: buildApiItemFields copies unknown_variant_offers with null-proto descriptors
    const fields = await buildApiItemFields(
      { item, variants: [v128], selected: v128, sizeChosen: true },
      offersDep
    );
    assert.equal(fields?.unknown_variant_offers.length, 1);
    const copiedOffer = fields?.unknown_variant_offers[0] as unknown as Record<
      string,
      unknown
    >;
    assert.equal(copiedOffer.id, 'offer-1');
    assert.equal(
      Object.prototype.hasOwnProperty.call(copiedOffer, 'constructor'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(copiedOffer, 'toString'),
      false
    );

    // item-directory.ts: cloneSafeCatalogRow and getItemSlugsFor
    const grouped = await groupCatalogRowsByItemWithStatus([rawRow], linksDep);
    assert.equal(grouped.rows.length, 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(grouped.rows[0], 'prototype'),
      false
    );

    const slugMap = await getItemSlugsFor(
      ['apple-iphone-16-128gb', '__proto__', 'constructor'],
      undefined,
      linksDep
    );
    assert.deepEqual(slugMap, { 'apple-iphone-16-128gb': 'apple-iphone-16' });

    // item-model.ts: planItemRoute copies plain item & variant records
    const plan = planItemRoute({
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: '128gb',
      categoryBasePath: '/smartphones',
      variants: [v128],
    });
    assert.equal(plan.kind, 'render');
  });
});

test('numeric safety rejects NaN, Infinity, negative values, overflow, and normalizes -0', async () => {
  const hostileItem = makeItem({
    min_price: -0,
    max_price: Number.POSITIVE_INFINITY,
    price_variant_count: Number.NaN,
    merchant_count: -5,
    listing_count: Number.MAX_SAFE_INTEGER + 100,
    unknown_variant_listing_count: Number.NEGATIVE_INFINITY,
  });

  const apiItem = toApiItem(hostileItem);
  assert.equal(Object.is(apiItem.min_price, 0), true);
  assert.equal(apiItem.max_price, 0);
  assert.equal(apiItem.price_variant_count, 0);
  assert.equal(apiItem.merchant_count, 0);
  assert.equal(apiItem.listing_count, 0);
  assert.equal(apiItem.unknown_variant_listing_count, 0);

  // listApiItems normalizes hostile numeric list params
  let capturedParams: Record<string, unknown> | undefined;
  await listApiItems(
    'all',
    {
      minPrice: -0,
      maxPrice: Number.NaN,
      limit: Number.POSITIVE_INFINITY,
      offset: -10,
    },
    {
      listItems: async (p) => {
        capturedParams = p as unknown as Record<string, unknown>;
        return [];
      },
      getItemVariantsBatch: async () => new Map(),
    }
  );
  assert.equal(Object.is(capturedParams?.minPrice, 0), true);
  assert.equal(capturedParams?.maxPrice, undefined);
  assert.equal(capturedParams?.limit, 24);
  assert.equal(capturedParams?.offset, 0);

  // item-directory.ts: getItemCount, getItemBrandFacets, getItemCatalogPage
  assert.equal(
    Object.is(await getItemCount({ countPublishedItems: async () => -0 }), 0),
    true
  );
  assert.equal(
    await getItemCount({ countPublishedItems: async () => Number.NaN }),
    0
  );
  assert.equal(
    await getItemCount({
      countPublishedItems: async () => Number.POSITIVE_INFINITY,
    }),
    0
  );
  assert.equal(await getItemCount({ countPublishedItems: async () => -42 }), 0);

  const facets = await getItemBrandFacets('cat-1', 'smartphones', {
    getCategoryItemBrandFacets: async () => [
      { name: 'Apple', count: -0 },
      { name: 'BadNeg', count: -1 },
      { name: 'BadNaN', count: Number.NaN },
      { name: 'BadInf', count: Number.POSITIVE_INFINITY },
    ],
  });
  assert.equal(facets?.brands.length, 1);
  assert.equal(facets?.brands[0]?.name, 'Apple');
  assert.equal(Object.is(facets?.brands[0]?.count, 0), true);

  // getItemCatalogPage offset + limit overflow safety
  const overflowPage = await getItemCatalogPage(
    async () => [makeMasterRow('m-1', 'apple-iphone-16-128gb')],
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    undefined,
    { getItemLinksForMasters: async () => new Map() }
  );
  assert.deepEqual(overflowPage, []);

  // item-route.ts: storage_gb <= 0 and negative prices normalized
  const normalizedVariants = await getCachedItemVariants(makeItem(), {
    getItemVariants: async () => [
      makeVariant({
        storage_gb: -128,
        min_price: -500,
        max_price: Number.NaN,
        merchant_count: -0,
        sort_order: -0,
      }),
    ],
  });
  assert.equal(normalizedVariants.length, 1);
  assert.equal(normalizedVariants[0]?.storage_gb, null);
  assert.equal(normalizedVariants[0]?.min_price, 0);
  assert.equal(normalizedVariants[0]?.max_price, 0);
  assert.equal(Object.is(normalizedVariants[0]?.merchant_count, 0), true);
  assert.equal(Object.is(normalizedVariants[0]?.sort_order, 0), true);
});

test('UTF-16 surrogate safety, lone-surrogate healing/rejection, and bounded variant batches', async () => {
  const loneHigh = 'bad-\uD800-slug';
  const loneLow = 'bad-\uDC00-slug';
  const validEmoji = 'Phone \uD83D\uDE00 Pro';

  // item-api.ts: itemProductPath never throws URIError on lone surrogates
  assert.equal(
    itemProductPath('smartphones', loneHigh, loneLow),
    '/smartphones'
  );
  assert.equal(
    itemProductPath('smartphones', 'apple-iphone-16', loneHigh),
    '/smartphones/apple-iphone-16'
  );

  // toApiItem heals lone surrogates, preserves valid emoji, and truncates safely without splitting pairs
  const boundaryEmoji = `${'a'.repeat(2047)}\uD83D\uDE00`;
  const sanitized = toApiItem(
    makeItem({
      name: `Hi ${loneHigh} ${validEmoji}`,
      brand: boundaryEmoji,
    })
  );
  assert.equal(sanitized.name.includes('\uFFFD'), true);
  assert.equal(sanitized.name.includes('\uD83D\uDE00'), true);
  assert.equal(sanitized.brand.length, 2047);
  assert.equal(sanitized.brand.charCodeAt(sanitized.brand.length - 1), 97);

  // item-directory.ts: getItemBrandFacets truncates categorySlug without splitting a UTF-16 surrogate pair
  const boundaryCategorySlug = `${'a'.repeat(255)}\uD83D\uDE00`;
  const boundaryFacets = await getItemBrandFacets(
    'cat-1',
    boundaryCategorySlug,
    {
      getCategoryItemBrandFacets: async () => [],
    }
  );
  assert.equal(boundaryFacets?.categorySlug.length, 255);
  assert.equal(
    boundaryFacets?.categorySlug.charCodeAt(
      boundaryFacets.categorySlug.length - 1
    ),
    97
  );

  // item-model.ts: rejects lone surrogates without throwing URIError in redirects
  assert.equal(sanitizeVariantParam(loneHigh), null);
  assert.equal(itemSlugFromVariantSlug(loneHigh), '');
  assert.deepEqual(
    planItemRoute({
      resolution: {
        kind: 'item',
        item: makeItem({ slug: loneHigh }),
        variant: null,
      },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
      categoryBasePath: '/smartphones',
      variants: [makeVariant()],
    }),
    { kind: 'not_found' }
  );

  // item-route.ts: rejects lone surrogates in slug and categoryBasePath
  assert.equal(await getCachedCatalogSlugResolution(loneHigh), null);
  assert.equal(await getCachedItemBySlug(loneLow), null);
  assert.deepEqual(
    await resolveItemRoute({
      slug: loneHigh,
      categoryBasePath: '/smartphones',
    }),
    { kind: 'not_found' }
  );

  // item-compare.ts: rejects lone surrogates and caps infinite variant pagination
  assert.deepEqual(
    await resolveVersusPlan(loneHigh, 'apple-iphone-16', {
      getCatalogSlugResolution: async () => null,
      getItemVariants: async () => [],
    }),
    { kind: 'not_found' }
  );
  assert.equal(
    await resolveWatchlistSlug(loneLow, {
      getCatalogSlugResolution: async () => null,
      getItemVariants: async () => [],
    }),
    null
  );

  let rangeCalls = 0;
  const infiniteClient: ItemCompareClient = {
    from(table: string) {
      if (table === 'items') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: makeItem(), error: null }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              order: () => ({
                range: async (start: number) => {
                  rangeCalls += 1;
                  const batch = Array.from({ length: 1000 }, (_, idx) =>
                    makeVariant({
                      id: `v-${start + idx}`,
                      slug: `apple-iphone-16-${start + idx}gb`,
                      variant_key: `${start + idx}gb`,
                    })
                  );
                  return { data: batch, error: null };
                },
              }),
            }),
          }),
        }),
      };
    },
  };
  const targets = await resolveCompareTargets(['apple-iphone-16'], {
    client: infiniteClient,
  });
  assert.ok(Array.isArray(targets));
  // Bounded at MAX_VARIANT_BATCHES (50) per getItemVariantsWithClient call (2 calls: resolve + toCompareResolution)
  assert.equal(rangeCalls, 100);

  // compare-selection.ts: parseCompareSlugs rejects lone surrogates and handles oversized CSV safely
  assert.deepEqual(
    parseCompareSlugs(`${loneHigh},apple-iphone-16,${loneLow},samsung-s25`),
    ['apple-iphone-16', 'samsung-s25']
  );
  const hugeCsv = `apple-iphone-16,${'x,'.repeat(5000)}samsung-s25`;
  const parsedHuge = parseCompareSlugs(hugeCsv);
  assert.equal(parsedHuge.length, 2);
  assert.equal(parsedHuge[0], 'apple-iphone-16');
  assert.equal(parsedHuge[1], 'x');
});
