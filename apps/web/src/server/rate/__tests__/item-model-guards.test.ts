import assert from 'node:assert/strict';
import type {
  CatalogSlugResolution,
  RateItem,
  RateItemVariant,
} from '@/lib/rate-api';
import {
  ITEM_MODEL_ENV,
  itemSlugFromVariantSlug,
  planItemRoute,
  resolveWebItemModelMode,
  sanitizeVariantParam,
} from '../item-model';

const ITEM_ID = '11111111-1111-4111-8111-111111112853';
const V128_ID = '22222222-2222-4222-8222-222222220128';
const V256_ID = '22222222-2222-4222-8222-222222220256';
const V512_ID = '22222222-2222-4222-8222-222222220512';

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

function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => void
): void {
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
    fn();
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

function withProcessEnv(
  updates: Record<string, string | undefined>,
  fn: () => void
): void {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(updates)) {
    saved.set(
      key,
      Object.prototype.hasOwnProperty.call(process.env, key)
        ? process.env[key]
        : undefined
    );
  }
  try {
    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fn();
  } finally {
    for (const [key, prev] of saved.entries()) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

function testResolveWebItemModelMode(): void {
  assert.equal(resolveWebItemModelMode(''), 'item');
  assert.equal(resolveWebItemModelMode('off'), 'item');
  assert.equal(resolveWebItemModelMode('on'), 'item');
  assert.equal(resolveWebItemModelMode('ITEM'), 'item');
  assert.equal(resolveWebItemModelMode('nullable_variant'), 'nullable_variant');
  assert.equal(
    resolveWebItemModelMode('  Nullable-Variant  '),
    'nullable_variant'
  );

  // Malformed / non-string raw inputs never trigger coercion or throw.
  for (const badRaw of [
    null,
    123,
    true,
    false,
    [],
    ['nullable_variant'],
    { [ITEM_MODEL_ENV]: 'nullable_variant' },
    Object.create(null),
    { toString: () => 'nullable_variant' },
  ]) {
    assert.equal(resolveWebItemModelMode(badRaw), 'item');
  }

  // Own-property reads from process.env when env is omitted or explicitly passed.
  withProcessEnv({ [ITEM_MODEL_ENV]: 'nullable-variant' }, () => {
    assert.equal(resolveWebItemModelMode(), 'nullable_variant');
    assert.equal(resolveWebItemModelMode(undefined), 'nullable_variant');
    assert.equal(
      resolveWebItemModelMode(undefined, process.env),
      'nullable_variant'
    );
    // Explicit malformed or empty env must not fall back to process.env.
    assert.equal(resolveWebItemModelMode(undefined, {}), 'item');
    assert.equal(resolveWebItemModelMode(undefined, null), 'item');
    assert.equal(resolveWebItemModelMode(undefined, []), 'item');
    assert.equal(
      resolveWebItemModelMode(undefined, 'nullable_variant'),
      'item'
    );
    assert.equal(
      resolveWebItemModelMode(
        undefined,
        new Map([[ITEM_MODEL_ENV, 'nullable_variant']])
      ),
      'item'
    );
    assert.equal(
      resolveWebItemModelMode(
        undefined,
        Object.create({ [ITEM_MODEL_ENV]: 'nullable_variant' })
      ),
      'item'
    );
  });

  // Plain object and Object.create(null) env parity.
  assert.equal(
    resolveWebItemModelMode(undefined, {
      [ITEM_MODEL_ENV]: 'nullable-variant',
    }),
    'nullable_variant'
  );
  assert.equal(
    resolveWebItemModelMode(
      undefined,
      makeNullProto({ [ITEM_MODEL_ENV]: 'nullable-variant' })
    ),
    'nullable_variant'
  );
  assert.equal(
    resolveWebItemModelMode(undefined, {
      [ITEM_MODEL_ENV]: ['nullable_variant'],
    }),
    'item'
  );

  // Object.prototype pollution must not leak through process.env or plain env objects.
  withProcessEnv({ [ITEM_MODEL_ENV]: undefined }, () => {
    withPollutedPrototypes({ [ITEM_MODEL_ENV]: 'nullable_variant' }, {}, () => {
      assert.equal(resolveWebItemModelMode(), 'item');
      assert.equal(resolveWebItemModelMode(undefined), 'item');
      assert.equal(resolveWebItemModelMode(undefined, process.env), 'item');
      assert.equal(resolveWebItemModelMode(undefined, {}), 'item');
      assert.equal(
        resolveWebItemModelMode(undefined, {
          [ITEM_MODEL_ENV]: 'nullable_variant',
        }),
        'nullable_variant'
      );
    });
  });
}

function testSanitizeVariantParam(): void {
  assert.equal(sanitizeVariantParam(' 256GB '), '256gb');
  assert.equal(sanitizeVariantParam('256gb-cellular'), '256gb-cellular');
  assert.equal(sanitizeVariantParam(['STANDARD', '128gb']), 'standard');

  for (const bad of [
    undefined,
    null,
    123,
    true,
    {},
    Object.create(null),
    { toString: () => '256gb' },
    '',
    '   ',
    '../x',
    '-leading-dash',
    'bad_underscore',
    'a'.repeat(42),
  ]) {
    assert.equal(sanitizeVariantParam(bad), null);
  }

  // Prototype keys are rejected (including uppercase variants and array wrappers).
  for (const key of UNSAFE_PROTO_KEYS) {
    assert.equal(sanitizeVariantParam(key), null);
    assert.equal(sanitizeVariantParam(key.toUpperCase()), null);
    assert.equal(sanitizeVariantParam([key]), null);
  }

  // Sparse arrays and empty arrays must ignore Array.prototype[0] pollution.
  withPollutedPrototypes({}, { 0: '128gb' }, () => {
    const sparse: unknown[] = [];
    sparse[1] = '256gb';
    assert.equal(sanitizeVariantParam(sparse), null);
    assert.equal(sanitizeVariantParam([]), null);
    assert.equal(sanitizeVariantParam(['256GB']), '256gb');
  });
}

function testItemSlugFromVariantSlug(): void {
  assert.equal(
    itemSlugFromVariantSlug('apple-iphone-16-1024gb'),
    'apple-iphone-16'
  );
  assert.equal(
    itemSlugFromVariantSlug('  apple-iphone-16-2TB  '),
    'apple-iphone-16'
  );
  assert.equal(
    itemSlugFromVariantSlug('sony-wf-1000xm5-unknown'),
    'sony-wf-1000xm5'
  );
  assert.equal(itemSlugFromVariantSlug('widget-standard'), 'widget');
  assert.equal(
    itemSlugFromVariantSlug('garmin-forerunner-265'),
    'garmin-forerunner-265'
  );

  // Malformed / non-string inputs including Object.create(null) must not throw.
  for (const bad of [
    null,
    undefined,
    0,
    123,
    false,
    [],
    {},
    Object.create(null),
    { toString: () => 'apple-iphone-16-128gb' },
    '',
    '   ',
  ]) {
    assert.equal(itemSlugFromVariantSlug(bad as string), '');
  }

  // Prototype keys and variant-suffixed prototype keys are rejected.
  for (const key of UNSAFE_PROTO_KEYS) {
    assert.equal(itemSlugFromVariantSlug(key), '');
    assert.equal(itemSlugFromVariantSlug(`${key}-128gb`), '');
    assert.equal(itemSlugFromVariantSlug(`${key}-standard`), '');
    assert.equal(itemSlugFromVariantSlug(`${key}-unknown`), '');
  }
}

function testPlanItemRouteParityAndEdgeCases(): void {
  const item = makeItem();
  const v128 = makeVariant(V128_ID, 128);
  const v256 = makeVariant(V256_ID, 256);

  // Object.create(null) parity across render, redirect, and unlinked plans.
  const plainRenderInput = {
    resolution: {
      kind: 'item',
      item,
      variant: null,
    } satisfies CatalogSlugResolution,
    requestedSlug: 'apple-iphone-16',
    requestedVariant: null,
    categoryBasePath: '/smartphones',
    variants: [v128, v256],
    itemCategoryPath: '/smartphones',
  };
  const nullProtoRenderInput = makeNullProto({
    resolution: makeNullProto({
      kind: 'item',
      item: makeNullProto(item),
      variant: null,
    }) as CatalogSlugResolution,
    requestedSlug: 'apple-iphone-16',
    requestedVariant: null,
    categoryBasePath: '/smartphones',
    variants: [makeNullProto(v128), makeNullProto(v256)],
    itemCategoryPath: '/smartphones',
  });
  assert.deepEqual(
    planItemRoute(nullProtoRenderInput),
    planItemRoute(plainRenderInput)
  );

  const plainVariantRedirectInput = {
    resolution: {
      kind: 'variant',
      item,
      variant: v128,
      retired: false,
    } satisfies CatalogSlugResolution,
    requestedSlug: 'apple-iphone-16-128gb',
    requestedVariant: null,
    categoryBasePath: '/tablets',
    variants: [],
    itemCategoryPath: '/smartphones',
  };
  const nullProtoVariantRedirectInput = makeNullProto({
    resolution: makeNullProto({
      kind: 'variant',
      item: makeNullProto(item),
      variant: makeNullProto(v128),
      retired: false,
    }) as CatalogSlugResolution,
    requestedSlug: 'apple-iphone-16-128gb',
    requestedVariant: null,
    categoryBasePath: '/tablets',
    variants: [],
    itemCategoryPath: '/smartphones',
  });
  assert.deepEqual(
    planItemRoute(nullProtoVariantRedirectInput),
    planItemRoute(plainVariantRedirectInput)
  );

  const nullProtoUnlinkedInput = makeNullProto({
    resolution: makeNullProto({
      kind: 'unlinked',
      item: null,
      variant: null,
    }) as CatalogSlugResolution,
    requestedSlug: 'legacy-master',
    requestedVariant: null,
    categoryBasePath: '/smartphones',
    variants: [],
  });
  assert.deepEqual(planItemRoute(nullProtoUnlinkedInput), { kind: 'legacy' });

  // Malformed / non-plain inputs return not_found safely.
  class CustomInput {
    resolution: CatalogSlugResolution = {
      kind: 'item',
      item,
      variant: null,
    };
    requestedSlug = 'apple-iphone-16';
    requestedVariant = null;
    categoryBasePath = '/smartphones';
    variants = [v128, v256];
  }
  for (const badInput of [
    null,
    undefined,
    'apple-iphone-16',
    123,
    [],
    new Map(),
    new CustomInput(),
    Object.create(plainRenderInput),
    { ...plainRenderInput, requestedSlug: '' },
    { ...plainRenderInput, requestedSlug: 123 },
    { ...plainRenderInput, categoryBasePath: null },
    { ...plainRenderInput, itemCategoryPath: 123 },
    { ...plainRenderInput, itemCategoryPath: {} },
    { ...plainRenderInput, variants: null },
    { ...plainRenderInput, variants: { 0: v128 } },
    { ...plainRenderInput, resolution: undefined },
    { ...plainRenderInput, resolution: [] },
    {
      ...plainRenderInput,
      resolution: Object.create({ kind: 'item', item, variant: null }),
    },
    { ...plainRenderInput, resolution: { kind: 'other', item, variant: null } },
    { ...plainRenderInput, resolution: { kind: 'item', item: null } },
    {
      ...plainRenderInput,
      resolution: { kind: 'item', item: Object.create(item), variant: null },
    },
    {
      ...plainRenderInput,
      resolution: { kind: 'variant', item, variant: null, retired: false },
    },
    {
      ...plainRenderInput,
      resolution: {
        kind: 'variant',
        item,
        variant: Object.create(v128),
        retired: false,
      },
    },
  ]) {
    assert.deepEqual(
      planItemRoute(badInput as Parameters<typeof planItemRoute>[0]),
      { kind: 'not_found' }
    );
  }

  // Prototype keys on slug, item, variant, and requestedVariant are rejected or ignored.
  for (const key of UNSAFE_PROTO_KEYS) {
    assert.deepEqual(
      planItemRoute({
        ...plainRenderInput,
        requestedSlug: key,
      }),
      { kind: 'not_found' }
    );
    assert.deepEqual(
      planItemRoute({
        ...plainRenderInput,
        resolution: {
          kind: 'item',
          item: makeItem({ slug: key }),
          variant: null,
        },
      }),
      { kind: 'not_found' }
    );
    assert.deepEqual(
      planItemRoute({
        ...plainRenderInput,
        resolution: {
          kind: 'variant',
          item,
          variant: makeVariant(V128_ID, 128, { variant_key: key }),
          retired: false,
        },
      }),
      { kind: 'not_found' }
    );
    assert.deepEqual(
      planItemRoute({
        ...plainRenderInput,
        resolution: {
          kind: 'variant',
          item,
          variant: makeVariant(V128_ID, 128, { slug: key }),
          retired: false,
        },
      }),
      { kind: 'not_found' }
    );
    assert.deepEqual(
      planItemRoute({
        ...plainRenderInput,
        requestedVariant: key,
        variants: [makeVariant(V128_ID, 128, { variant_key: key }), v256],
      }),
      {
        kind: 'render',
        variantSlug: v256.slug,
        itemSlug: item.slug,
        variantKey: '256gb',
        item,
        variants: [v256],
      }
    );
  }

  // Own unsafe properties on item/variant are stripped from returned records.
  const taintedItem = makeItem();
  Object.defineProperty(taintedItem, 'constructor', {
    value: 'evil',
    enumerable: true,
    configurable: true,
  });
  const taintedVariant = makeVariant(V256_ID, 256);
  Object.defineProperty(taintedVariant, 'toString', {
    value: 'evil',
    enumerable: true,
    configurable: true,
  });
  const cleanPlan = planItemRoute({
    ...plainRenderInput,
    resolution: { kind: 'item', item: taintedItem, variant: null },
    variants: [taintedVariant],
  });
  assert.equal(cleanPlan.kind, 'render');
  if (cleanPlan.kind === 'render') {
    assert.equal(
      Object.prototype.hasOwnProperty.call(cleanPlan.item, 'constructor'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(cleanPlan.variants[0]!, 'toString'),
      false
    );
  }
}

function testPlanItemRouteSparseAndPollution(): void {
  const item = makeItem();
  const v128 = makeVariant(V128_ID, 128);
  const v256 = makeVariant(V256_ID, 256);
  const v512 = makeVariant(V512_ID, 512);
  const pollutedVariant = makeVariant(
    '22222222-2222-4222-8222-222222220999',
    999,
    {
      slug: 'polluted-variant',
      variant_key: '999gb',
    }
  );

  // Sparse arrays, non-plain variant elements, and Array.prototype[0] pollution.
  withPollutedPrototypes({}, { 0: pollutedVariant }, () => {
    const sparseVariants: unknown[] = [];
    sparseVariants[1] = null;
    sparseVariants[2] = 'invalid';
    sparseVariants[3] = Object.create(v512);
    sparseVariants[4] = v128;
    sparseVariants[5] = makeNullProto(v256);
    sparseVariants[6] = makeVariant(V512_ID, 512, { id: 'constructor' });

    const plan = planItemRoute({
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
      categoryBasePath: '/smartphones',
      variants: sparseVariants as RateItemVariant[],
    });
    assert.deepEqual(plan, {
      kind: 'render',
      variantSlug: v256.slug,
      itemSlug: item.slug,
      variantKey: '256gb',
      item,
      variants: [v128, v256],
    });

    // Empty variants array must not pick Array.prototype[0].
    assert.deepEqual(
      planItemRoute({
        resolution: { kind: 'item', item, variant: null },
        requestedSlug: 'apple-iphone-16',
        requestedVariant: null,
        categoryBasePath: '/smartphones',
        variants: [],
      }),
      { kind: 'not_found' }
    );
  });

  // Object.prototype pollution across input, resolution, item, and variants.
  withPollutedPrototypes(
    {
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: '128gb',
      categoryBasePath: '/smartphones',
      itemCategoryPath: '/evil-category',
      variants: [v128, v256],
      kind: 'item',
      item,
      variant: pollutedVariant,
      retired: true,
      slug: 'evil-slug',
      variant_key: '999gb',
      default_variant_id: V128_ID,
      id: V128_ID,
      min_price: 99999999,
    },
    {},
    () => {
      // Empty input object must not inherit any properties from Object.prototype.
      assert.deepEqual(
        planItemRoute({} as Parameters<typeof planItemRoute>[0]),
        { kind: 'not_found' }
      );

      // Empty resolution object must not inherit kind/item.
      assert.deepEqual(
        planItemRoute({
          resolution: {} as CatalogSlugResolution,
          requestedSlug: 'apple-iphone-16',
          requestedVariant: null,
          categoryBasePath: '/smartphones',
          variants: [v128, v256],
        }),
        { kind: 'not_found' }
      );

      // Variant resolution without own retired must not inherit Object.prototype.retired = true.
      assert.deepEqual(
        planItemRoute({
          resolution: {
            kind: 'variant',
            item,
            variant: v128,
          } as CatalogSlugResolution,
          requestedSlug: 'apple-iphone-16-128gb',
          requestedVariant: null,
          categoryBasePath: '/smartphones',
          variants: [],
        }),
        { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' }
      );

      // Missing own requestedVariant, itemCategoryPath, default_variant_id, and min_price
      // must not inherit polluted values from Object.prototype.
      const minimalItem = { id: ITEM_ID, slug: 'apple-iphone-16' } as RateItem;
      const unpricedFirst = {
        id: V128_ID,
        slug: 'apple-iphone-16-128gb',
        variant_key: '128gb',
      } as RateItemVariant;
      const pricedSecond = {
        id: V256_ID,
        slug: 'apple-iphone-16-256gb',
        variant_key: '256gb',
        min_price: 24990000,
      } as RateItemVariant;
      assert.deepEqual(
        planItemRoute({
          resolution: { kind: 'item', item: minimalItem, variant: null },
          requestedSlug: 'apple-iphone-16',
          requestedVariant: null,
          categoryBasePath: '/smartphones',
          variants: [unpricedFirst, pricedSecond],
        }),
        {
          kind: 'render',
          variantSlug: 'apple-iphone-16-256gb',
          itemSlug: 'apple-iphone-16',
          variantKey: '256gb',
          item: minimalItem,
          variants: [unpricedFirst, pricedSecond],
        }
      );
    }
  );
}

function main(): void {
  console.warn('🧪 Server item-model guards suite (DOS/Rate#2853)');
  testResolveWebItemModelMode();
  testSanitizeVariantParam();
  testItemSlugFromVariantSlug();
  testPlanItemRouteParityAndEdgeCases();
  testPlanItemRouteSparseAndPollution();
  console.warn('✅ Server item-model guards suite passed');
}

main();
