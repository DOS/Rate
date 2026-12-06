import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHoleWatch } from './sparse-guard';
import {
  EMPTY_ITEM_RELATIONS,
  getCachedCategoryRelationFacets,
  getCachedItemRelations,
  getItemIdsByRelationFilters,
  isItemRelationsMissingSchemaError,
  normalizeCategoryRelationFacets,
  normalizeItemRelationsPayload,
  parseActiveRelationFilters,
  sanitizeRelationCategorySlug,
  sanitizeRelationSlug,
  sanitizeRelationSourceUrl,
  sanitizeRelationUuid,
} from '@/lib/item-relations';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const DEV_ID = '11111111-1111-4111-8111-111111113078';
const PROJECT_ID = '22222222-2222-4222-8222-222222223078';
const REL_ID = '33333333-3333-4333-8333-333333333078';

const VALID_FORWARD_ENTRY = {
  id: REL_ID,
  relation_type: 'developed_by',
  forward_label_vi: 'Developer VI',
  forward_label_en: 'Developer',
  is_clickable_field: true,
  display_order: 1,
  role_label: 'Lead',
  phase_or_scope: 'Phase 1',
  is_primary: true,
  sort_order: 0,
  confidence: 0.9,
  source_url: 'https://example.com/dev',
  item: {
    id: DEV_ID,
    item_key: 'real-estate-developers:vinhomes',
    slug: 'vinhomes',
    name: 'Vinhomes',
    brand: 'Vinhomes',
    category_slug: 'real-estate-developers',
    category_name: 'Developers',
    entity_type: 'organization',
    thumbnail: 'https://cdn.example.com/vinhomes.png',
    expert_rating: 4.5,
    user_rating_weighted: 4.2,
    rating_score: 4.3,
    authentic_review_count: 12,
  },
};

const VALID_REVERSE_ENTRY = {
  id: REL_ID,
  relation_type: 'developed_by',
  reverse_label_vi: 'Projects VI',
  reverse_label_en: 'Developed Projects',
  display_order: 1,
  role_label: null,
  phase_or_scope: null,
  is_primary: true,
  sort_order: 0,
  confidence: 1,
  source_url: null,
  item: {
    id: PROJECT_ID,
    slug: 'vinhomes-grand-park',
    name: 'Vinhomes Grand Park',
    entity_type: 'place',
    expert_rating: 4.1,
    user_rating_weighted: 4.0,
    rating_score: 4.05,
    authentic_review_count: 8,
    min_price: 2_000_000_000,
    max_price: 5_000_000_000,
  },
};

const VALID_STATS_ENTRY = {
  relation_type: 'developed_by',
  reverse_label_vi: 'Projects VI',
  reverse_label_en: 'Developed Projects',
  display_order: 1,
  item_count: 3,
  relation_count: 4,
  avg_expert_rating: 4.3,
  avg_user_rating: 4.1,
  total_authentic_reviews: 25,
};

const VALID_FACET_TARGET = {
  item_id: DEV_ID,
  slug: 'vinhomes',
  name: 'Vinhomes',
  category_slug: 'real-estate-developers',
  expert_rating: 4.5,
  rating_score: 4.3,
  count: 6,
};

const VALID_FACET_ENTRY = {
  relation_type: 'developed_by',
  forward_label_vi: 'Developer VI',
  forward_label_en: 'Developer',
  display_order: 1,
  targets: [VALID_FACET_TARGET],
};

class FakeRelationObject {
  code = 'PGRST202';
  message = 'missing';
  forward = [VALID_FORWARD_ENTRY];
  reverse = [VALID_REVERSE_ENTRY];
  reverse_stats = [VALID_STATS_ENTRY];
  relation_type = 'developed_by';
  item = VALID_FORWARD_ENTRY.item;
  id = DEV_ID;
  item_id = DEV_ID;
  slug = 'vinhomes';
  name = 'Vinhomes';
  count = 5;
  item_count = 3;
  targets = [VALID_FACET_TARGET];
  rel_developed_by = 'vinhomes';
  developed_by = ['vinhomes'];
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

describe('item-relations prototype and graph guards (DOS/Rate#3078)', () => {
  it('stays client-safe with zero node:* imports and zero em/en-dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.resolve(dir, '../item-relations.ts'), 'utf8');
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, custom protos, revoked Proxies)', async () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      code: 'PGRST202',
      forward: [VALID_FORWARD_ENTRY],
      reverse: [VALID_REVERSE_ENTRY],
      reverse_stats: [VALID_STATS_ENTRY],
      relation_type: 'developed_by',
      item: VALID_FORWARD_ENTRY.item,
      id: DEV_ID,
      item_id: DEV_ID,
      slug: 'vinhomes',
      name: 'Vinhomes',
      count: 5,
      item_count: 2,
      targets: [VALID_FACET_TARGET],
      rel_developed_by: 'vinhomes',
      developed_by: ['vinhomes'],
    });
    const mapObj = Object.assign(new Map(), {
      code: 'PGRST202',
      rel_developed_by: 'vinhomes',
      developed_by: ['vinhomes'],
      relation_type: 'developed_by',
      item: VALID_FORWARD_ENTRY.item,
    });
    const setObj = Object.assign(new Set(), {
      code: '42P01',
      rel_developed_by: 'vinhomes',
    });
    const regexObj = Object.assign(/abc/, {
      code: '42883',
      rel_developed_by: 'vinhomes',
    });
    const classObj = new FakeRelationObject();
    const customProtoObj = Object.assign(Object.create({ inherited: true }), {
      code: 'PGRST202',
      relation_type: 'developed_by',
      item: VALID_FORWARD_ENTRY.item,
      rel_developed_by: 'vinhomes',
      developed_by: ['vinhomes'],
    });

    const badRecords = [
      null,
      undefined,
      42,
      'text',
      true,
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      customProtoObj,
      revObj.proxy,
    ];

    for (const bad of badRecords) {
      assert.equal(isItemRelationsMissingSchemaError(bad), false);
      assert.deepEqual(
        normalizeItemRelationsPayload(bad),
        EMPTY_ITEM_RELATIONS
      );
      assert.deepEqual(
        normalizeItemRelationsPayload({
          forward: [bad, { ...VALID_FORWARD_ENTRY, item: bad }],
          reverse: [bad, { ...VALID_REVERSE_ENTRY, item: bad }],
          reverse_stats: [bad],
        }),
        EMPTY_ITEM_RELATIONS
      );
      assert.deepEqual(
        normalizeCategoryRelationFacets([
          bad,
          { ...VALID_FACET_ENTRY, targets: [bad] },
        ]),
        []
      );
      assert.deepEqual(
        parseActiveRelationFilters(
          bad as unknown as Record<string, string | string[] | undefined>
        ),
        {}
      );
      assert.deepEqual(
        await getItemIdsByRelationFilters(
          bad as unknown as Record<string, readonly string[]>
        ),
        []
      );
    }

    // Revoked Proxy arrays and non-array collections
    for (const badArr of [revArr.proxy, dateObj, mapObj, setObj, null, 123]) {
      assert.deepEqual(
        normalizeItemRelationsPayload({
          forward: badArr,
          reverse: badArr,
          reverse_stats: badArr,
        }),
        EMPTY_ITEM_RELATIONS
      );
      assert.deepEqual(normalizeCategoryRelationFacets(badArr), []);
      assert.deepEqual(
        normalizeCategoryRelationFacets([
          { ...VALID_FACET_ENTRY, targets: badArr },
        ]),
        []
      );
      assert.deepEqual(
        parseActiveRelationFilters({
          rel_developed_by: badArr as unknown as string[],
        }),
        {}
      );
      assert.deepEqual(
        await getItemIdsByRelationFilters({
          developed_by: badArr as unknown as readonly string[],
        }),
        []
      );
    }
  });

  it('survives throwing getters across records and array slots', async () => {
    const throwingError = makeThrowingRecord(['code', 'message']);
    assert.equal(isItemRelationsMissingSchemaError(throwingError), false);

    const throwingPayload = makeThrowingRecord([
      'forward',
      'reverse',
      'reverse_stats',
    ]);
    assert.deepEqual(
      normalizeItemRelationsPayload(throwingPayload),
      EMPTY_ITEM_RELATIONS
    );

    const throwingEntry = makeThrowingRecord([
      'id',
      'relation_type',
      'item',
      'role_label',
      'phase_or_scope',
      'display_order',
      'sort_order',
      'confidence',
      'source_url',
      'item_count',
    ]);
    const throwingItem = makeThrowingRecord([
      'id',
      'slug',
      'name',
      'expert_rating',
      'min_price',
    ]);

    const throwingSlotArray: unknown[] = [VALID_FORWARD_ENTRY];
    Object.defineProperty(throwingSlotArray, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:slot-1');
      },
    });

    const res = normalizeItemRelationsPayload({
      forward: [
        throwingEntry,
        { ...VALID_FORWARD_ENTRY, item: throwingItem },
        ...throwingSlotArray.slice(0, 0),
      ],
      reverse: [throwingEntry],
      reverse_stats: [throwingEntry],
    });
    assert.deepEqual(res, EMPTY_ITEM_RELATIONS);

    const resWithThrowingSlot = normalizeItemRelationsPayload({
      forward: throwingSlotArray,
      reverse: [],
      reverse_stats: [],
    });
    assert.equal(resWithThrowingSlot.forward.length, 1);
    assert.equal(resWithThrowingSlot.forward[0]!.item.slug, 'vinhomes');

    const throwingFacets: unknown[] = [VALID_FACET_ENTRY];
    Object.defineProperty(throwingFacets, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:facet-1');
      },
    });
    const facets = normalizeCategoryRelationFacets(throwingFacets);
    assert.equal(facets.length, 1);
    assert.equal(facets[0]!.targets[0]!.slug, 'vinhomes');

    const throwingSearch = makeThrowingRecord(['rel_developed_by']);
    assert.deepEqual(
      parseActiveRelationFilters(
        throwingSearch as Record<string, string | string[] | undefined>
      ),
      {}
    );

    const throwingSearchValues: string[] = ['vinhomes'];
    Object.defineProperty(throwingSearchValues, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:search-slot');
      },
    });
    assert.deepEqual(
      parseActiveRelationFilters({ rel_developed_by: throwingSearchValues }),
      { developed_by: ['vinhomes'] }
    );

    const throwingFilters = makeThrowingRecord(['developed_by']);
    assert.deepEqual(
      await getItemIdsByRelationFilters(
        throwingFilters as Record<string, readonly string[]>
      ),
      []
    );
  });

  it('ignores prototype pollution, unsafe keys, Object.prototype.get/set, and Array.prototype index setters', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;

    const keysToRestore: Array<[object, PropertyKey]> = [
      [objProto, 'code'],
      [objProto, 'forward'],
      [objProto, 'reverse'],
      [objProto, 'reverse_stats'],
      [objProto, 'rel_developed_by'],
      [objProto, 'developed_by'],
      [objProto, 'get'],
      [objProto, 'set'],
      [arrProto, '0'],
    ];
    const prevDescriptors = keysToRestore.map(
      ([target, key]) =>
        [target, key, Object.getOwnPropertyDescriptor(target, key)] as const
    );

    try {
      Object.defineProperty(arrProto, '0', {
        configurable: true,
        get() {
          return VALID_FORWARD_ENTRY;
        },
        set() {
          throw new Error('Array.prototype[0] setter trap');
        },
      });
      Object.defineProperty(objProto, 'code', {
        value: 'PGRST202',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'forward', {
        value: [VALID_FORWARD_ENTRY],
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'reverse', {
        value: [VALID_REVERSE_ENTRY],
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'reverse_stats', {
        value: [VALID_STATS_ENTRY],
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'rel_developed_by', {
        value: 'vinhomes',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'developed_by', {
        configurable: true,
        get() {
          return ['polluted'];
        },
        set() {
          throw new Error('Object.prototype.developed_by setter trap');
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

      // Empty plain objects ignore polluted Object.prototype fields
      assert.equal(isItemRelationsMissingSchemaError({}), false);
      assert.deepEqual(normalizeItemRelationsPayload({}), EMPTY_ITEM_RELATIONS);
      assert.deepEqual(parseActiveRelationFilters({}), {});

      // Sparse arrays ignore Array.prototype[0] getter
      const sparseEmpty = new Array(3);
      assert.deepEqual(
        normalizeItemRelationsPayload({
          forward: sparseEmpty,
          reverse: sparseEmpty,
          reverse_stats: sparseEmpty,
        }),
        EMPTY_ITEM_RELATIONS
      );
      assert.deepEqual(normalizeCategoryRelationFacets(sparseEmpty), []);
      assert.deepEqual(
        parseActiveRelationFilters({
          rel_developed_by: sparseEmpty as unknown as string[],
        }),
        {}
      );

      // Valid writes do NOT trigger Array.prototype[0] or Object.prototype.developed_by setters
      const normalized = normalizeItemRelationsPayload({
        forward: [VALID_FORWARD_ENTRY],
        reverse: [VALID_REVERSE_ENTRY],
        reverse_stats: [VALID_STATS_ENTRY],
      });
      assert.equal(normalized.forward.length, 1);
      assert.equal(normalized.reverse.length, 1);
      assert.equal(normalized.reverse_stats.length, 1);

      const facets = normalizeCategoryRelationFacets([VALID_FACET_ENTRY]);
      assert.equal(facets.length, 1);
      assert.equal(facets[0]!.targets.length, 1);

      const parsed = parseActiveRelationFilters({
        rel_developed_by: 'vinhomes',
      });
      assert.deepEqual(parsed, { developed_by: ['vinhomes'] });

      // Unsafe JSON keys do not crash or leak
      const unsafeSearch = JSON.parse(
        '{"__proto__":"vinhomes","constructor":"vinhomes","prototype":"vinhomes","rel_developed_by":"vinhomes"}'
      ) as Record<string, string | string[] | undefined>;
      assert.deepEqual(parseActiveRelationFilters(unsafeSearch), {
        developed_by: ['vinhomes'],
      });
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
    // Counts index reads, not milliseconds (DOS/Rate#3111): a hole scan reads ten million keys.
    const watch = createHoleWatch();
    const rawForward = new Array<unknown>(10_000_000);
    rawForward[9_999_999] = VALID_FORWARD_ENTRY;
    const hugeForward = watch.track(rawForward);
    const rawFacets = new Array<unknown>(10_000_000);
    rawFacets[9_999_999] = VALID_FACET_ENTRY;
    const hugeFacets = watch.track(rawFacets);
    const rawSearchList = new Array<string>(10_000_000);
    rawSearchList[9_999_999] = 'vinhomes';
    const hugeSearchList = watch.track(rawSearchList);

    const payload = normalizeItemRelationsPayload({
      forward: hugeForward,
      reverse: [],
      reverse_stats: [],
    });
    const facets = normalizeCategoryRelationFacets(hugeFacets);
    const parsed = parseActiveRelationFilters({
      rel_developed_by: hugeSearchList,
    });

    assert.equal(payload.forward.length, 1);
    assert.equal(payload.forward[0]!.item.slug, 'vinhomes');
    assert.equal(facets.length, 1);
    assert.equal(facets[0]!.targets[0]!.slug, 'vinhomes');
    assert.deepEqual(parsed, { developed_by: ['vinhomes'] });
    assert.ok(watch.indexReads > 0, 'the tracked arrays were never read');
    watch.assertNoHoleScan();
  });

  it('guards non-finite numbers, -0, hex/octal/binary strings, Symbols, and throwing coercion inputs', () => {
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
      ['vinhomes'],
    ]) {
      assert.equal(sanitizeRelationUuid(bad), '');
      assert.equal(sanitizeRelationSlug(bad), '');
      assert.equal(sanitizeRelationCategorySlug(bad), '');
      assert.equal(sanitizeRelationSourceUrl(bad), null);
    }

    const negZeroAndNonFinite = normalizeItemRelationsPayload({
      forward: [
        {
          ...VALID_FORWARD_ENTRY,
          display_order: -0,
          sort_order: -0,
          confidence: -0,
          item: {
            ...VALID_FORWARD_ENTRY.item,
            expert_rating: Number.NaN,
            user_rating_weighted: Number.POSITIVE_INFINITY,
            rating_score: Number.NEGATIVE_INFINITY,
            authentic_review_count: -0,
          },
        },
      ],
      reverse: [
        {
          ...VALID_REVERSE_ENTRY,
          display_order: Number.POSITIVE_INFINITY,
          sort_order: Number.NaN,
          confidence: '0x1',
          item: {
            ...VALID_REVERSE_ENTRY.item,
            expert_rating: '0x4',
            user_rating_weighted: '0b11',
            rating_score: '0o4',
            authentic_review_count: Number.POSITIVE_INFINITY,
            min_price: -0,
            max_price: Number.NaN,
          },
        },
      ],
      reverse_stats: [
        {
          ...VALID_STATS_ENTRY,
          display_order: -0,
          item_count: 2,
          relation_count: Number.NaN,
          avg_expert_rating: Number.POSITIVE_INFINITY,
          avg_user_rating: -0,
          total_authentic_reviews: -0,
        },
      ],
    });

    const fwd = negZeroAndNonFinite.forward[0]!;
    assert.equal(Object.is(fwd.display_order, 0), true);
    assert.equal(Object.is(fwd.sort_order, 0), true);
    assert.equal(Object.is(fwd.confidence, 0), true);
    assert.equal(fwd.item.expert_rating, null);
    assert.equal(fwd.item.user_rating_weighted, null);
    assert.equal(fwd.item.rating_score, null);
    assert.equal(Object.is(fwd.item.authentic_review_count, 0), true);

    const rev = negZeroAndNonFinite.reverse[0]!;
    assert.equal(rev.confidence, null);
    assert.equal(rev.item.expert_rating, null);
    assert.equal(rev.item.user_rating_weighted, null);
    assert.equal(rev.item.rating_score, null);
    assert.equal(rev.item.authentic_review_count, 0);
    assert.equal(rev.item.min_price, null);
    assert.equal(rev.item.max_price, null);

    const stat = negZeroAndNonFinite.reverse_stats[0]!;
    assert.equal(Object.is(stat.display_order, 0), true);
    assert.equal(stat.relation_count, 2);
    assert.equal(stat.avg_expert_rating, null);
    assert.equal(stat.avg_user_rating, null);
    assert.equal(Object.is(stat.total_authentic_reviews, 0), true);
  });

  it('strips or rejects lone UTF-16 surrogates cleanly with zero stateful regex drift', async () => {
    const highLone = '\uD83D';
    const lowLone = '\uDE00';
    const validEmoji = '\uD83D\uDE00';

    // Repeated calls must behave identically (no /g lastIndex drift)
    for (let i = 0; i < 4; i += 1) {
      assert.equal(sanitizeRelationUuid(`${DEV_ID}${highLone}`), '');
      assert.equal(sanitizeRelationSlug(`vinhomes${highLone}`), '');
      assert.equal(sanitizeRelationCategorySlug(`banks${lowLone}`), '');
      assert.equal(
        sanitizeRelationSourceUrl(`https://example.com/${highLone}`),
        null
      );
      assert.deepEqual(
        await getCachedItemRelations(`${DEV_ID}${highLone}`),
        EMPTY_ITEM_RELATIONS
      );
      assert.deepEqual(
        await getCachedCategoryRelationFacets(`banks${lowLone}`),
        []
      );
    }

    // Surrogate pair right at slice(0, 120) boundary must not leave a trailing lone high surrogate
    const boundaryRole = `${'a'.repeat(119)}${validEmoji}`;
    const normalized = normalizeItemRelationsPayload({
      forward: [
        {
          ...VALID_FORWARD_ENTRY,
          role_label: boundaryRole,
          phase_or_scope: `Phase${highLone} 1${lowLone}`,
          item: {
            ...VALID_FORWARD_ENTRY.item,
            name: `Vinhomes${highLone} ${validEmoji}`,
          },
        },
      ],
      reverse: [],
      reverse_stats: [],
    });

    assert.equal(normalized.forward.length, 1);
    const fwd = normalized.forward[0]!;
    assert.equal(LONE_SURROGATE_RE.test(fwd.role_label ?? ''), false);
    assert.equal(fwd.role_label, 'a'.repeat(119));
    assert.equal(LONE_SURROGATE_RE.test(fwd.phase_or_scope ?? ''), false);
    assert.equal(fwd.phase_or_scope, 'Phase 1');
    assert.equal(LONE_SURROGATE_RE.test(fwd.item.name), false);
    assert.equal(fwd.item.name, `Vinhomes ${validEmoji}`);

    assert.deepEqual(
      parseActiveRelationFilters({
        rel_developed_by: `vinhomes,bad${highLone},masterise-homes`,
      }),
      { developed_by: ['vinhomes', 'masterise-homes'] }
    );
  });

  it('preserves exact behavior for valid plain and null-prototype inputs', () => {
    const nullSearch = Object.create(null) as Record<
      string,
      string | string[] | undefined
    >;
    nullSearch.rel_developed_by = 'vinhomes,masterise-homes';
    assert.deepEqual(parseActiveRelationFilters(nullSearch), {
      developed_by: ['vinhomes', 'masterise-homes'],
    });

    const nullErr = Object.assign(Object.create(null), { code: 'PGRST202' });
    assert.equal(isItemRelationsMissingSchemaError(nullErr), true);

    const payload = normalizeItemRelationsPayload({
      forward: [VALID_FORWARD_ENTRY],
      reverse: [VALID_REVERSE_ENTRY],
      reverse_stats: [VALID_STATS_ENTRY],
    });
    assert.equal(payload.forward.length, 1);
    assert.equal(payload.reverse.length, 1);
    assert.equal(payload.reverse_stats.length, 1);
    assert.equal(payload.forward[0]!.item.slug, 'vinhomes');
    assert.equal(payload.reverse[0]!.item.slug, 'vinhomes-grand-park');
  });
});
