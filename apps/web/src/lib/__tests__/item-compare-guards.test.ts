import assert from 'node:assert/strict';
import { createHoleWatch } from './sparse-guard';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareCategoryParam } from '@/lib/compare-params';
import {
  canonicalVersusOrder,
  compareTarget,
  dedupeCompareTargets,
  inPairOrder,
  isParseableVersusPair,
  itemSlugFromProductAnswer,
  lookupSlugAnyCase,
  parseCompareToken,
  pickItemVariant,
  planVersusRoute,
  productFromProductAnswer,
  versusAliasRedirect,
  versusHref,
  type CompareItem,
  type CompareResolution,
  type CompareVariant,
} from '@/lib/item-compare';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const ITEM_16: CompareItem = {
  id: 'item-16',
  slug: 'apple-iphone-16',
  default_variant_id: 'v256',
};
const V_128: CompareVariant = {
  id: 'v128',
  slug: 'apple-iphone-16-128gb',
  variant_key: '128gb',
};
const V_256: CompareVariant = {
  id: 'v256',
  slug: 'apple-iphone-16-256gb',
  variant_key: '256gb',
};
const AS_ITEM: CompareResolution = {
  kind: 'item',
  item: ITEM_16,
  variants: [V_128, V_256],
};

class FakeCompareObject {
  id = 'fake-id';
  slug = 'fake-slug';
  default_variant_id = 'v128';
  variant_key = '128gb';
  variantSlug = 'fake-slug';
  itemId = 'fake-item';
  kind = 'unlinked';
  ok = true;
  data = { item: { slug: 'fake-item' }, product: { slug: 'fake-slug' } };
  category = 'laptops';
  cat = 'earbuds';
  resolution = AS_ITEM;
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

describe('item-compare and compare-params prototype and input guards (DOS/Rate#3057)', () => {
  it('stays client-safe with zero node:* imports and zero em/en-dashes in both modules', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const itemCompareSrc = readFileSync(
      path.resolve(dir, '../item-compare.ts'),
      'utf8'
    );
    const compareParamsSrc = readFileSync(
      path.resolve(dir, '../compare-params.ts'),
      'utf8'
    );
    assert.doesNotMatch(itemCompareSrc, /['"]node:/);
    assert.doesNotMatch(compareParamsSrc, /['"]node:/);
    assert.doesNotMatch(itemCompareSrc, /[\u2013\u2014]|&mdash;|&ndash;/);
    assert.doesNotMatch(compareParamsSrc, /[\u2013\u2014]|&mdash;|&ndash;/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, revoked Proxies)', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      id: 'd1',
      slug: 'date-slug',
      default_variant_id: 'v128',
      variant_key: '128gb',
      variantSlug: 'date-slug',
      itemId: 'item-date',
      kind: 'unlinked',
      ok: true,
      data: { item: { slug: 'date-item' }, product: { slug: 'date-slug' } },
      category: 'laptops',
      cat: 'earbuds',
      resolution: AS_ITEM,
      'apple-iphone-16-128gb': 'date-item',
    });
    const mapObj = Object.assign(new Map(), {
      id: 'm1',
      slug: 'map-slug',
      variantSlug: 'map-slug',
      itemId: null,
      ok: true,
      data: { item: { slug: 'map-item' }, product: { slug: 'map-slug' } },
      category: 'tablets',
      'apple-iphone-16-128gb': 'map-item',
    });
    const setObj = Object.assign(new Set(), {
      slug: 'set-slug',
      category: 'smartwatches',
    });
    const regexObj = Object.assign(/abc/, {
      slug: 'regex-slug',
      cat: 'earbuds',
    });
    const classObj = new FakeCompareObject();

    const badRecords = [
      null,
      undefined,
      42,
      'text',
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revObj.proxy,
    ];

    for (const bad of badRecords) {
      assert.equal(
        compareCategoryParam(bad as unknown as { category?: string }),
        undefined
      );
      assert.equal(
        pickItemVariant(bad as unknown as CompareItem, [V_128], '128gb'),
        null
      );
      assert.equal(
        pickItemVariant(ITEM_16, [bad as unknown as CompareVariant], '128gb'),
        null
      );
      assert.equal(
        compareTarget(bad as unknown as CompareResolution, {
          slug: 'pixel-10',
          variantKey: null,
        }),
        null
      );
      assert.equal(
        compareTarget(
          AS_ITEM,
          bad as unknown as { slug: string; variantKey: null }
        ),
        null
      );
      assert.deepEqual(
        dedupeCompareTargets([
          bad as unknown as { variantSlug: string; itemId: string | null },
        ]),
        []
      );
      assert.deepEqual(
        inPairOrder(
          [bad as unknown as { slug: string }],
          ['fake-slug', 'date-slug']
        ),
        [undefined, undefined]
      );
      assert.deepEqual(
        planVersusRoute(
          bad as unknown as { slug: string; resolution: CompareResolution },
          { slug: 'apple-iphone-16', resolution: AS_ITEM }
        ),
        { kind: 'not_found' }
      );
      assert.equal(
        versusHref(
          'apple-iphone-16-128gb',
          'pixel-10',
          bad as unknown as Record<string, string>
        ),
        '/compare/apple-iphone-16-128gb-vs-pixel-10'
      );
      assert.equal(
        itemSlugFromProductAnswer(bad, 'fallback-slug'),
        'fallback-slug'
      );
      assert.equal(productFromProductAnswer(bad, 'fake-slug'), null);
    }

    // Revoked Proxy arrays and non-array collections
    for (const badArr of [revArr.proxy, dateObj, mapObj, setObj, null, 123]) {
      assert.equal(
        pickItemVariant(
          ITEM_16,
          badArr as unknown as CompareVariant[],
          '128gb'
        ),
        null
      );
      assert.deepEqual(
        dedupeCompareTargets(
          badArr as unknown as { variantSlug: string; itemId: string | null }[]
        ),
        []
      );
      assert.deepEqual(
        inPairOrder(
          badArr as unknown as { slug: string }[],
          badArr as unknown as string[]
        ),
        [undefined, undefined]
      );
      assert.equal(
        compareCategoryParam({
          category: badArr as unknown as string[],
          cat: 'earbuds',
        }),
        'earbuds'
      );
    }
  });

  it('survives throwing getters across records and array slots', () => {
    const throwingItem = makeThrowingRecord([
      'id',
      'slug',
      'default_variant_id',
    ]);
    const throwingVariant = makeThrowingRecord(['id', 'slug', 'variant_key']);
    const throwingResolution = makeThrowingRecord([
      'kind',
      'item',
      'variant',
      'variants',
      'retired',
    ]);
    const throwingToken = makeThrowingRecord(['slug', 'variantKey']);
    const throwingTarget = makeThrowingRecord(['variantSlug', 'itemId']);
    const throwingMap = makeThrowingRecord(['apple-iphone-16-128gb']);
    const throwingAnswer = makeThrowingRecord(['ok', 'data']);
    const throwingParams = makeThrowingRecord(['category', 'cat']);

    assert.equal(
      compareCategoryParam(throwingParams as unknown as { category?: string }),
      undefined
    );
    const throwingCatArr: string[] = [];
    Object.defineProperty(throwingCatArr, 0, {
      enumerable: true,
      get() {
        throw new Error('boom:slot-0');
      },
    });
    assert.equal(
      compareCategoryParam({ category: throwingCatArr, cat: 'laptops' }),
      'laptops'
    );

    assert.equal(
      pickItemVariant(throwingItem as unknown as CompareItem, [V_128], '128gb'),
      V_128
    );
    assert.equal(
      pickItemVariant(
        ITEM_16,
        [throwingVariant as unknown as CompareVariant, V_256],
        '256gb'
      ),
      V_256
    );

    const throwingSlotVariants: CompareVariant[] = [V_128];
    Object.defineProperty(throwingSlotVariants, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:variant-1');
      },
    });
    assert.equal(
      pickItemVariant(ITEM_16, throwingSlotVariants, '128gb'),
      V_128
    );

    assert.equal(
      compareTarget(throwingResolution as unknown as CompareResolution, {
        slug: 'pixel-10',
        variantKey: null,
      }),
      null
    );
    assert.deepEqual(
      compareTarget(
        AS_ITEM,
        throwingToken as unknown as { slug: string; variantKey: string | null }
      ),
      {
        variantSlug: 'apple-iphone-16-256gb',
        itemId: 'item-16',
        itemSlug: 'apple-iphone-16',
      }
    );

    assert.deepEqual(
      dedupeCompareTargets([
        throwingTarget as unknown as {
          variantSlug: string;
          itemId: string | null;
        },
        { variantSlug: 'pixel-10', itemId: null },
      ]),
      [{ variantSlug: 'pixel-10', itemId: null }]
    );

    assert.deepEqual(
      inPairOrder(
        [
          makeThrowingRecord(['slug']) as unknown as { slug: string },
          { slug: 'pixel-10' },
        ],
        ['pixel-10', 'other']
      ),
      [{ slug: 'pixel-10' }, undefined]
    );

    assert.deepEqual(
      planVersusRoute(
        makeThrowingRecord(['slug', 'resolution']) as unknown as {
          slug: string;
          resolution: CompareResolution;
        },
        { slug: 'apple-iphone-16', resolution: AS_ITEM }
      ),
      { kind: 'not_found' }
    );

    assert.equal(
      versusHref(
        'apple-iphone-16-128gb',
        'pixel-10',
        throwingMap as unknown as Record<string, string>
      ),
      '/compare/apple-iphone-16-128gb-vs-pixel-10'
    );
    assert.equal(
      itemSlugFromProductAnswer(throwingAnswer, 'fallback-slug'),
      'fallback-slug'
    );
    assert.equal(productFromProductAnswer(throwingAnswer, 'pixel-10'), null);
  });

  it('ignores prototype pollution, unsafe keys, Object.prototype.get/set, and Array.prototype setters', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;

    const prevDescriptors: Array<
      [object, PropertyKey, PropertyDescriptor | undefined]
    > = [
      [
        objProto,
        'category',
        Object.getOwnPropertyDescriptor(objProto, 'category'),
      ],
      [objProto, 'cat', Object.getOwnPropertyDescriptor(objProto, 'cat')],
      [objProto, 'slug', Object.getOwnPropertyDescriptor(objProto, 'slug')],
      [
        objProto,
        'variantSlug',
        Object.getOwnPropertyDescriptor(objProto, 'variantSlug'),
      ],
      [
        objProto,
        'default_variant_id',
        Object.getOwnPropertyDescriptor(objProto, 'default_variant_id'),
      ],
      [
        objProto,
        'apple-iphone-16-128gb',
        Object.getOwnPropertyDescriptor(objProto, 'apple-iphone-16-128gb'),
      ],
      [objProto, 'get', Object.getOwnPropertyDescriptor(objProto, 'get')],
      [objProto, 'set', Object.getOwnPropertyDescriptor(objProto, 'set')],
      [arrProto, '0', Object.getOwnPropertyDescriptor(arrProto, '0')],
    ];

    try {
      Object.defineProperty(arrProto, '0', {
        configurable: true,
        get() {
          return 'polluted-slot-0';
        },
        set() {
          throw new Error('Array.prototype[0] setter trap');
        },
      });
      Object.defineProperty(objProto, 'category', {
        value: 'polluted-category',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'cat', {
        value: 'polluted-cat',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'slug', {
        value: 'polluted-slug',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'variantSlug', {
        value: 'polluted-variant',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'default_variant_id', {
        value: 'v128',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'apple-iphone-16-128gb', {
        value: 'polluted-item',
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

      // compareCategoryParam ignores Object.prototype.category/cat and Array.prototype[0]
      assert.equal(compareCategoryParam({}), undefined);
      const sparseCat = new Array<string>(3);
      assert.equal(compareCategoryParam({ category: sparseCat }), undefined);

      // pickItemVariant ignores inherited default_variant_id and Array.prototype[0]
      const emptySparseVariants = new Array<CompareVariant>(3);
      assert.equal(pickItemVariant(ITEM_16, emptySparseVariants, null), null);
      assert.equal(
        pickItemVariant(
          { id: 'item-no-default', slug: 'no-default' } as CompareItem,
          [V_256, V_128],
          null
        ),
        V_256
      );

      // dedupeCompareTargets uses appendItem and ignores Array.prototype[0] / Object.prototype.variantSlug
      assert.deepEqual(
        dedupeCompareTargets([
          {} as unknown as { variantSlug: string; itemId: string | null },
          { variantSlug: 'pixel-10', itemId: null },
        ]),
        [{ variantSlug: 'pixel-10', itemId: null }]
      );

      // inPairOrder ignores Array.prototype[0] and Object.prototype.slug
      const sparsePair = new Array<string>(2);
      assert.deepEqual(inPairOrder([{ slug: 'polluted-slot-0' }], sparsePair), [
        undefined,
        undefined,
      ]);
      assert.deepEqual(
        inPairOrder([{} as unknown as { slug: string }], ['polluted-slug']),
        [undefined, undefined]
      );

      // versusHref ignores inherited Object.prototype entries and unsafe keys on plain objects
      assert.equal(
        versusHref('apple-iphone-16-128gb', 'pixel-10', {}),
        '/compare/apple-iphone-16-128gb-vs-pixel-10'
      );
      const parsedUnsafeMap = JSON.parse(
        '{"__proto__":"safe-item","constructor":"safe-item","prototype":"safe-item"}'
      ) as Record<string, string>;
      for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
        assert.equal(
          versusHref(unsafeKey, 'pixel-10', parsedUnsafeMap),
          `/compare/${canonicalVersusOrder(unsafeKey, 'pixel-10').join('-vs-')}`
        );
      }

      // productFromProductAnswer ignores inherited slug
      assert.equal(
        productFromProductAnswer(
          { ok: true, data: { product: {} } },
          'polluted-slug'
        ),
        null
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
  });

  it('handles sparse huge arrays without scanning holes', () => {
    const hugeVariants = new Array<CompareVariant>(10_000_000);
    hugeVariants[9_999_999] = V_128;
    const hugeTargets = new Array<{
      variantSlug: string;
      itemId: string | null;
    }>(10_000_000);
    hugeTargets[9_999_999] = { variantSlug: 'pixel-10', itemId: null };
    const hugeCompared = new Array<{ slug: string }>(10_000_000);
    hugeCompared[9_999_999] = { slug: 'pixel-10' };
    const hugeCategory = new Array<string>(10_000_000);
    hugeCategory[9_999_999] = 'earbuds';

    // Counts index reads, not milliseconds (DOS/Rate#3111).
    const watch = createHoleWatch();
    assert.equal(
      pickItemVariant(ITEM_16, watch.track(hugeVariants), '128gb'),
      V_128
    );
    assert.deepEqual(dedupeCompareTargets(watch.track(hugeTargets)), [
      { variantSlug: 'pixel-10', itemId: null },
    ]);
    assert.deepEqual(
      inPairOrder(watch.track(hugeCompared), ['pixel-10', 'other']),
      [{ slug: 'pixel-10' }, undefined]
    );
    assert.equal(
      compareCategoryParam({ category: watch.track(hugeCategory) }),
      undefined
    );
    assert.ok(watch.indexReads > 0, 'the tracked arrays were never read');
    watch.assertNoHoleScan();
  });

  it('guards non-finite numbers, -0, Symbols, booleans, and throwing valueOf/toString inputs', async () => {
    const throwingCoerce = {
      valueOf() {
        throw new Error('boom:valueOf');
      },
      toString() {
        throw new Error('boom:toString');
      },
    };

    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      Symbol('s'),
      true,
      false,
      10n,
      throwingCoerce,
      {},
      ['apple-iphone-16'],
    ]) {
      assert.deepEqual(parseCompareToken(bad as unknown as string), {
        slug: '',
        variantKey: null,
      });
      assert.deepEqual(
        canonicalVersusOrder(bad as unknown as string, 'pixel-10'),
        ['', 'pixel-10']
      );
      assert.equal(
        isParseableVersusPair(bad as unknown as string, 'pixel-10'),
        false
      );
      assert.equal(
        versusAliasRedirect(bad as unknown as string, '/compare/a-vs-b'),
        null
      );
      assert.equal(
        versusAliasRedirect('a-vs-b', bad as unknown as string),
        null
      );
      assert.deepEqual(
        await lookupSlugAnyCase(bad as unknown as string, async () => null),
        { slug: '', found: null }
      );
      assert.equal(
        productFromProductAnswer(
          { ok: true, data: { product: { slug: 'pixel-10' } } },
          bad as unknown as string
        ),
        null
      );
      assert.equal(
        compareCategoryParam({
          category: (Array.isArray(bad) ? [123] : bad) as unknown as string,
          cat: 'smartphones',
        }),
        'smartphones'
      );
    }

    assert.deepEqual(
      await lookupSlugAnyCase(
        'Apple-iPhone-16',
        null as unknown as (slug: string) => Promise<null>
      ),
      { slug: 'Apple-iPhone-16', found: null }
    );
  });

  it('strips or rejects lone UTF-16 surrogates cleanly with zero stateful regex drift', async () => {
    const highLone = '\uD83D';
    const lowLone = '\uDE00';
    const validEmoji = '\uD83D\uDE00';

    // Repeated calls must behave identically (no /g lastIndex drift)
    for (let i = 0; i < 4; i += 1) {
      assert.equal(
        compareCategoryParam({
          category: `laptops${highLone}`,
          cat: 'earbuds',
        }),
        'earbuds'
      );
      assert.equal(isParseableVersusPair(`alpha${highLone}`, 'beta'), false);
      assert.equal(
        versusAliasRedirect(`a-vs-b${lowLone}`, '/compare/a-vs-b'),
        null
      );
      assert.equal(
        productFromProductAnswer(
          { ok: true, data: { product: { slug: `pixel${highLone}` } } },
          `pixel${highLone}`
        ),
        null
      );
    }

    const parsed = parseCompareToken(
      `apple-iphone-16${highLone}@128gb${lowLone}`
    );
    assert.equal(LONE_SURROGATE_RE.test(parsed.slug), false);
    assert.deepEqual(parsed, { slug: 'apple-iphone-16', variantKey: '128gb' });

    const ordered = canonicalVersusOrder(`alpha${highLone}`, `beta${lowLone}`);
    assert.deepEqual(ordered, ['alpha', 'beta']);

    const lookedUp = await lookupSlugAnyCase(
      `Apple${highLone}-${validEmoji}`,
      async (s) => (s === `Apple-${validEmoji}` ? 'hit' : null)
    );
    assert.deepEqual(lookedUp, {
      slug: `Apple-${validEmoji}`,
      found: 'hit',
    });

    assert.equal(
      itemSlugFromProductAnswer(
        { ok: true, data: { item: { slug: `bad${highLone}` } } },
        `fallback${lowLone}`
      ),
      'fallback'
    );
  });

  it('preserves exact behavior for valid plain and null-prototype inputs', () => {
    const nullParams = Object.create(null) as {
      category?: string;
      cat?: string;
    };
    nullParams.category = 'laptops';
    nullParams.cat = 'earbuds';
    assert.equal(compareCategoryParam(nullParams), 'laptops');

    const nullItem = Object.assign(Object.create(null) as CompareItem, ITEM_16);
    const nullVariant = Object.assign(
      Object.create(null) as CompareVariant,
      V_128
    );
    assert.equal(
      pickItemVariant(nullItem, [nullVariant], '128gb'),
      nullVariant
    );

    assert.deepEqual(
      compareTarget(AS_ITEM, parseCompareToken('apple-iphone-16@128gb')),
      {
        variantSlug: 'apple-iphone-16-128gb',
        itemId: 'item-16',
        itemSlug: 'apple-iphone-16',
      }
    );
    assert.equal(
      versusAliasRedirect('b-vs-a', '/compare/a-vs-b'),
      '/compare/a-vs-b'
    );
    assert.equal(versusAliasRedirect('a-vs-b', '/compare/a-vs-b'), null);
    assert.equal(versusAliasRedirect('b-vs-a', 'a-vs-b'), null);
  });
});
