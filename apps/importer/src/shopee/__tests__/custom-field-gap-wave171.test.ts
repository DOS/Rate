import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_CUSTOM_FIELD_STRING_LENGTH } from '@repo/shared-data/rules';
import {
  attributeCustomFields,
  coerceAttributeValue,
  planCustomFieldGapFill,
  resolveMarketplaceConsensus,
  storedCustomFieldKeys,
  type GapListing,
  type GapMaster,
  type PlanCustomFieldGapFillOptions,
} from '../custom-field-gap.js';

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/u;

function valueDesc(value: unknown): PropertyDescriptor {
  const d = Object.create(null) as PropertyDescriptor;
  d.value = value;
  d.configurable = true;
  d.writable = true;
  return d;
}

function setterDesc(set: (v: unknown) => void): PropertyDescriptor {
  const d = Object.create(null) as PropertyDescriptor;
  d.set = set;
  d.configurable = true;
  return d;
}

function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor>,
  arrayEntries: Record<string | number, PropertyDescriptor>,
  fn: () => T
): T {
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  try {
    for (const [key, desc] of Object.entries(arrayEntries)) {
      Object.defineProperty(Array.prototype, key, desc);
    }
    for (const [key, desc] of Object.entries(objectEntries)) {
      Object.defineProperty(Object.prototype, key, desc);
    }
    return fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, prev);
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.get = () => {
    throw new Error(`getter ${key} exploded`);
  };
  Object.defineProperty(target, key, desc);
  return target;
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

function makeThrowingPrototypeProxy(): unknown {
  return new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf exploded');
      },
    }
  );
}

describe('custom-field-gap Wave 171 hardening (DOS/Rate#5676)', () => {
  describe('prototype categorySlug and non-plain master guards', () => {
    it('returns empty plan for inherited prototype categorySlug names without crashing', () => {
      for (const slug of [
        'toString',
        'constructor',
        '__proto__',
        'valueOf',
        'hasOwnProperty',
        'prototype',
        'toLocaleString',
      ]) {
        const plan = planCustomFieldGapFill({
          categorySlug: slug,
          name: 'May lanh Daikin 1 HP 9000 BTU',
          listings: [{ metadata: { custom_fields: { capacity_btu: 9000 } } }],
        });
        assert.deepEqual(plan, { add: {}, sources: {} }, `slug ${slug} must fail closed`);
      }
    });

    it('rejects non-plain, null, primitive, class-instance, and throwing-Proxy master inputs', () => {
      class MasterClass {
        categorySlug = 'air-conditioners';
        name = 'May lanh Daikin 1 HP';
      }
      const { proxy: revokedProxy, revoke } = Proxy.revocable(
        { categorySlug: 'air-conditioners', name: 'May lanh Daikin 1 HP' },
        {}
      );
      revoke();

      for (const bad of [
        null,
        undefined,
        'air-conditioners',
        42,
        ['air-conditioners'],
        new Date(),
        new Map([['categorySlug', 'air-conditioners']]),
        /air-conditioners/,
        new MasterClass(),
        makeThrowingPrototypeProxy(),
        revokedProxy,
      ]) {
        assert.deepEqual(planCustomFieldGapFill(bad as unknown as GapMaster), {
          add: {},
          sources: {},
        });
      }
    });

    it('guards throwing getters on master and ignores inherited Object.prototype categorySlug', () => {
      const throwingSlug = withThrowingGetter({ name: 'May lanh 1 HP' }, 'categorySlug');
      assert.deepEqual(planCustomFieldGapFill(throwingSlug as unknown as GapMaster), {
        add: {},
        sources: {},
      });

      const throwingStored = withThrowingGetter(
        {
          categorySlug: 'air-conditioners',
          name: 'May lanh Daikin Inverter 1 HP 9000 BTU',
          listings: [{ metadata: { custom_fields: { capacity_btu: 9000 } } }],
        },
        'storedCustomFields'
      );
      assert.deepEqual(planCustomFieldGapFill(throwingStored as unknown as GapMaster), {
        add: {},
        sources: {},
      });

      withPollutedPrototypes(
        {
          categorySlug: valueDesc('air-conditioners'),
          name: valueDesc('May lanh Daikin Inverter 1 HP 9000 BTU'),
          listings: valueDesc([{ metadata: { custom_fields: { capacity_btu: 9000 } } }]),
          metadataCustomFields: valueDesc({ hp_rating: 1 }),
        },
        {},
        () => {
          // Missing own categorySlug must never inherit Object.prototype.categorySlug.
          assert.deepEqual(planCustomFieldGapFill({} as unknown as GapMaster), {
            add: {},
            sources: {},
          });

          // Null-prototype master still works cleanly under prototype pollution.
          const clean = nullProto<GapMaster>({
            categorySlug: 'air-conditioners',
            name: 'May lanh Casper 1.5 HP',
            listings: [],
          });
          const plan = planCustomFieldGapFill(clean);
          assert.deepEqual(plan.add, { hp_rating: 1.5 });
          assert.equal(plan.sources.hp_rating, 'title');
        }
      );
    });
  });

  describe('guarded listings iterations (non-array, sparse, hostile elements, throwing getters)', () => {
    it('survives non-array listings without crashing and still fills from master sources', () => {
      const { proxy: revokedArr, revoke } = Proxy.revocable<GapListing[]>([], {});
      revoke();

      for (const badListings of [
        'nope',
        123,
        true,
        {},
        { 0: { title: 'May lanh 1 HP' }, length: 1 },
        new Set([{ title: 'May lanh 1 HP' }]),
        new Date(),
        revokedArr,
      ]) {
        const plan = planCustomFieldGapFill({
          categorySlug: 'air-conditioners',
          name: 'May lanh Daikin 1 HP',
          listings: badListings as unknown as readonly GapListing[],
        });
        assert.deepEqual(plan.add, { hp_rating: 1 });
        assert.equal(plan.sources.hp_rating, 'title');
      }
    });

    it('guards sparse holes, Array.prototype pollution, non-plain elements, and throwing getters', () => {
      class ListingClass {
        title = 'May lanh Daikin 2 HP 18000 BTU';
        metadata = { custom_fields: { capacity_btu: 18000 } };
        attributes = [{ name: 'custom:inverter', value: 'true' }];
      }

      withPollutedPrototypes(
        {
          metadata: valueDesc({ custom_fields: { capacity_btu: 24000 } }),
          custom_fields: valueDesc({ hp_rating: 3 }),
          attributes: valueDesc([{ name: 'custom:two_way', value: 'true' }]),
          title: valueDesc('May lanh Polluted 24000 BTU 2 chieu'),
          capacity_btu: setterDesc(() => {
            throw new Error('Object.prototype setter must not fire');
          }),
        },
        {
          0: valueDesc({
            title: 'Polluted index 0 24000 BTU',
            metadata: { custom_fields: { capacity_btu: 24000 } },
            attributes: [{ name: 'custom:inverter', value: 'false' }],
          }),
        },
        () => {
          const sparse = new Array<unknown>(10);
          // index 0 is intentionally a sparse hole
          sparse[1] = null;
          sparse[2] = 42;
          sparse[3] = 'raw string';
          sparse[4] = new Date();
          sparse[5] = new Map();
          sparse[6] = new ListingClass();
          sparse[7] = makeThrowingPrototypeProxy();
          sparse[8] = withThrowingGetter(
            withThrowingGetter(
              withThrowingGetter({} as Record<string, unknown>, 'metadata'),
              'attributes'
            ),
            'title'
          );
          sparse[9] = nullProto<GapListing>({
            title: 'May lanh Daikin 1.5 HP',
            metadata: nullProto({
              custom_fields: nullProto({ capacity_btu: 12000 }),
            }),
            attributes: [nullProto({ name: 'custom:inverter', value: 'true' })],
          });

          // Also add an index with a throwing array element getter on a separate array.
          const withThrowingIndex: unknown[] = [null, sparse[9]];
          withThrowingGetter(withThrowingIndex, '0');

          const planSparse = planCustomFieldGapFill({
            categorySlug: 'air-conditioners',
            name: 'May lanh Daikin',
            listings: sparse as unknown as readonly GapListing[],
          });
          assert.deepEqual(planSparse.add, {
            capacity_btu: 12000,
            inverter: true,
            hp_rating: 1.5,
          });
          assert.equal(planSparse.sources.capacity_btu, 'listing-metadata');
          assert.equal(planSparse.sources.inverter, 'listing-attribute');
          assert.equal(planSparse.sources.hp_rating, 'title');

          const planThrowingIndex = planCustomFieldGapFill({
            categorySlug: 'air-conditioners',
            name: 'May lanh Daikin',
            listings: withThrowingIndex as unknown as readonly GapListing[],
          });
          assert.deepEqual(planThrowingIndex.add, {
            capacity_btu: 12000,
            inverter: true,
            hp_rating: 1.5,
          });
        }
      );

      // Throwing listings.length proxy never crashes.
      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      const planProxy = planCustomFieldGapFill({
        categorySlug: 'air-conditioners',
        name: 'May lanh Casper 1 HP',
        listings: throwingLengthProxy as unknown as readonly GapListing[],
      });
      assert.deepEqual(planProxy.add, { hp_rating: 1 });
    });

    it('isolates throwing metadata.custom_fields getter without losing valid sibling fields', () => {
      const listingWithBadCustomFields = {
        title: 'May lanh LG Inverter 1 HP',
        metadata: withThrowingGetter({}, 'custom_fields'),
        attributes: [{ name: 'custom:capacity_btu', value: '9000' }],
      };
      const plan = planCustomFieldGapFill({
        categorySlug: 'air-conditioners',
        name: 'May lanh LG',
        listings: [listingWithBadCustomFields as unknown as GapListing],
      });
      assert.deepEqual(plan.add, {
        capacity_btu: 9000,
        hp_rating: 1,
        inverter: true,
      });
    });
  });

  describe('cross-alias marketplace consensus conflict detection', () => {
    it('detects conflicts across GAP_KEY_ALIASES (btu vs capacity_btu) and blocks both aliases', () => {
      const result = resolveMarketplaceConsensus([
        { fields: { btu: 9000 }, conflictedKeys: new Set() },
        { fields: { capacity_btu: 12000 }, conflictedKeys: new Set() },
      ]);
      assert.deepEqual(result.agreed, {});
      assert.equal(result.conflictedKeys.has('btu'), true);
      assert.equal(result.conflictedKeys.has('capacity_btu'), true);
    });

    it('agrees cleanly when alias keys report the exact same value', () => {
      const result = resolveMarketplaceConsensus([
        { fields: { btu: 9000 }, conflictedKeys: new Set() },
        { fields: { capacity_btu: 9000 }, conflictedKeys: new Set() },
      ]);
      assert.deepEqual(result.agreed, { capacity_btu: 9000 });
      assert.equal(result.conflictedKeys.size, 0);
    });

    it('propagates conflictedKeys under an alias name to the canonical key and vice versa', () => {
      const result = resolveMarketplaceConsensus([
        { fields: {}, conflictedKeys: new Set(['btu']) },
        { fields: { capacity_btu: 12000, inverter: true }, conflictedKeys: new Set() },
      ]);
      assert.deepEqual(result.agreed, { inverter: true });
      assert.equal(result.conflictedKeys.has('btu'), true);
      assert.equal(result.conflictedKeys.has('capacity_btu'), true);
    });

    it('blocks title fallback for both btu and capacity_btu when listings disagree across aliases', () => {
      let call = 0;
      const plan = planCustomFieldGapFill(
        {
          categorySlug: 'air-conditioners',
          name: 'May lanh Daikin Inverter 9000 BTU 1 HP',
          listings: [
            { title: 'May lanh Daikin 9000 BTU', attributes: [{ name: 'a', value: '1' }] },
            { title: 'May lanh Daikin 12000 BTU', attributes: [{ name: 'b', value: '2' }] },
          ],
        },
        {
          extractMarketplaceAttributes: () => {
            call += 1;
            const fields: Record<string, number> =
              call === 1 ? { btu: 9000 } : { capacity_btu: 12000 };
            return { fields, conflictedKeys: new Set<string>() };
          },
        }
      );
      assert.equal(Object.hasOwn(plan.add, 'btu'), false);
      assert.equal(Object.hasOwn(plan.add, 'capacity_btu'), false);
      assert.equal(plan.add.inverter, true);
      assert.equal(plan.add.hp_rating, 1);
    });

    it('blocks key_specs fallback when marketplace consensus conflicts on TV screen_size_inch', () => {
      let call = 0;
      const plan = planCustomFieldGapFill(
        {
          categorySlug: 'tvs',
          name: 'Smart Tivi Samsung 55 inch 4K',
          keySpecs: { screen: '55"' },
          listings: [{ attributes: [] }, { attributes: [] }],
        },
        {
          extractMarketplaceAttributes: () => {
            call += 1;
            return {
              fields: { screen_size_inch: call === 1 ? 55 : 65 },
              conflictedKeys: new Set(),
            };
          },
        }
      );
      assert.equal(Object.hasOwn(plan.add, 'screen_size_inch'), false);
      assert.equal(plan.add.resolution, '4K');
    });

    it('ignores non-record second argument (safe for runtime extra args)', () => {
      const plan = planCustomFieldGapFill(
        {
          categorySlug: 'air-conditioners',
          name: 'May lanh Casper 1 HP',
          listings: [],
        },
        0 as unknown as PlanCustomFieldGapFillOptions
      );
      assert.deepEqual(plan.add, { hp_rating: 1 });
    });
  });

  describe('attributeCustomFields hardening', () => {
    it('rejects prototype-polluting keys and never pollutes Object.prototype', () => {
      const out = attributeCustomFields([
        { name: 'custom:constructor', value: 'bad' },
        { name: 'custom:prototype', value: 'bad' },
        { name: 'custom:toString', value: 'bad' },
        { name: 'custom:tostring', value: 'bad' },
        { name: 'custom:valueOf', value: 'bad' },
        { name: 'custom:valueof', value: 'bad' },
        { name: 'custom:__proto__', value: 'bad' },
        { name: 'custom:hasOwnProperty', value: 'bad' },
        { name: 'custom:capacity_btu', value: '9000' },
      ]);
      assert.deepEqual(out, { capacity_btu: 9000 });
      assert.equal(Object.hasOwn(out, 'constructor'), false);
      assert.equal(Object.hasOwn(out, 'prototype'), false);
      assert.equal(Object.hasOwn(out, 'toString'), false);
      assert.equal(Object.hasOwn(out, 'valueOf'), false);
      assert.equal(Object.hasOwn(out, '__proto__'), false);
    });

    it('guards sparse arrays, oversized arrays, non-plain items, inherited props, and throwing getters', () => {
      class AttrClass {
        name = 'custom:capacity_btu';
        value = '18000';
      }

      withPollutedPrototypes(
        {
          name: valueDesc('custom:product_form'),
          value: valueDesc('polluted'),
        },
        {
          0: valueDesc({ name: 'custom:capacity_btu', value: '24000' }),
        },
        () => {
          const sparse = new Array<unknown>(8);
          sparse[1] = {};
          sparse[2] = new Date();
          sparse[3] = new Map();
          sparse[4] = new AttrClass();
          sparse[5] = makeThrowingPrototypeProxy();
          sparse[6] = withThrowingGetter({ value: '9000' }, 'name');
          sparse[7] = withThrowingGetter({ name: 'custom:capacity_btu' }, 'value');

          assert.deepEqual(attributeCustomFields(sparse), {});

          const validNullProto = nullProto({ name: 'custom:capacity_btu', value: '12000' });
          assert.deepEqual(attributeCustomFields([validNullProto]), { capacity_btu: 12000 });
        }
      );

      // Oversized array stops at 200 items and skips throwing element getters.
      const huge = new Array<unknown>(250);
      huge[1] = { name: 'custom:capacity_btu', value: '9000' };
      huge[205] = { name: 'custom:hp_rating', value: '2' };
      withThrowingGetter(huge, '0');
      assert.deepEqual(attributeCustomFields(huge), { capacity_btu: 9000 });
    });
  });

  describe('storedCustomFieldKeys hardening', () => {
    it('never adds empty string or unsafe keys and rejects non-plain stored objects', () => {
      const keys = storedCustomFieldKeys({
        '': 'empty',
        '   ': 'spaces',
        '---': 'dashes',
        ___: 'underscores',
        '!!!': 'punct',
        constructor: 'bad',
        prototype: 'bad',
        toString: 'bad',
        valueOf: 'bad',
        Origin_Country: {},
        btu: 9000,
      });
      assert.equal(keys.has(''), false);
      assert.equal(keys.has('   '), false);
      assert.equal(keys.has('constructor'), false);
      assert.equal(keys.has('prototype'), false);
      assert.equal(keys.has('toString'), false);
      assert.equal(keys.has('valueOf'), false);
      assert.equal(keys.has('__proto__'), false);
      assert.equal(keys.has('origin_country'), true);
      assert.equal(keys.has('btu'), true);
      assert.equal(keys.has('capacity_btu'), true);

      class StoredClass {
        capacity_btu = 9000;
      }
      for (const bad of [
        null,
        undefined,
        'x',
        42,
        [],
        new Date(),
        new Map([['capacity_btu', 9000]]),
        /capacity_btu/,
        new StoredClass(),
        makeThrowingPrototypeProxy(),
      ]) {
        assert.equal(storedCustomFieldKeys(bad).size, 0);
      }

      const throwingKeysProxy = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error('ownKeys exploded');
          },
        }
      );
      assert.equal(storedCustomFieldKeys(throwingKeysProxy).size, 0);
    });
  });

  describe('coerceAttributeValue string sanitization and key guards', () => {
    it('strips control chars and lone UTF-16 surrogates, and bounds unbounded lengths', () => {
      assert.equal(coerceAttributeValue('product_form', '  gel\u0000wash\u0007  '), 'gel wash');
      assert.equal(
        coerceAttributeValue('product_form', '\u0000\u0007\u200B\u202E\uFEFF'),
        undefined
      );
      assert.equal(coerceAttributeValue('product_form', 'serum\uD800pro\uDC00'), 'serumpro');
      assert.equal(coerceAttributeValue('product_form', '\uD800'), undefined);
      assert.equal(coerceAttributeValue('product_form', '\uDC00'), undefined);

      // Valid surrogate pairs stay intact; clipping at MAX_CUSTOM_FIELD_STRING_LENGTH never splits them.
      const emoji = '\uD83D\uDE00';
      assert.equal(coerceAttributeValue('product_form', `clean ${emoji}`), `clean ${emoji}`);
      const overlong = 'a'.repeat(5000);
      const bounded = coerceAttributeValue('product_form', overlong);
      assert.equal(typeof bounded, 'string');
      assert.equal((bounded as string).length, MAX_CUSTOM_FIELD_STRING_LENGTH);

      const boundaryEmoji = 'a'.repeat(MAX_CUSTOM_FIELD_STRING_LENGTH - 1) + emoji;
      const clipped = coerceAttributeValue('product_form', boundaryEmoji) as string;
      assert.equal(clipped.length, MAX_CUSTOM_FIELD_STRING_LENGTH - 1);
      assert.equal(LONE_SURROGATE_RE.test(clipped), false);
      assert.equal(CONTROL_CHAR_RE.test(clipped), false);
    });

    it('rejects control chars, lone surrogates, overlong inputs on typed keys and rejects unsafe keys', () => {
      assert.equal(coerceAttributeValue('inverter', 'true\u0000'), undefined);
      assert.equal(coerceAttributeValue('inverter', 'false\u200B'), undefined);
      assert.equal(coerceAttributeValue('capacity_btu', '12000\uD800'), undefined);
      assert.equal(coerceAttributeValue('capacity_btu', `${' '.repeat(600)}12000`), undefined);

      for (const unsafeKey of ['constructor', 'prototype', 'toString', 'valueOf', '__proto__']) {
        assert.equal(coerceAttributeValue(unsafeKey, 'ok'), undefined);
      }
      assert.equal(coerceAttributeValue(123 as unknown as string, 'ok'), undefined);
    });

    it('emits sanitized, bounded string values end-to-end in planCustomFieldGapFill', () => {
      const plan = planCustomFieldGapFill({
        categorySlug: 'cosmetics',
        name: 'San pham duong da',
        listings: [
          {
            attributes: [
              { name: 'custom:product_form', value: 'cleanser\u0000\uD800\u200B gel' },
              { name: 'custom:skin_type', value: 'o'.repeat(2000) },
              { name: 'custom:spf_pa', value: '\u0000\uD800' },
            ],
          },
        ],
      });
      assert.equal(plan.add.product_form, 'cleanser gel');
      assert.equal(typeof plan.add.skin_type, 'string');
      assert.equal((plan.add.skin_type as string).length, MAX_CUSTOM_FIELD_STRING_LENGTH);
      assert.equal(Object.hasOwn(plan.add, 'spf_pa'), false);
    });
  });
});
