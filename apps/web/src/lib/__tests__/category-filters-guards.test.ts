import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatStorageLabel,
  getCategoryFilterSchema,
  localizeCategoryFilterSchema,
  type CategoryFilterSchema,
} from '@/lib/category-filters';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const echoT = (key: string): string => key;

class FakeSchemaRecord {
  categorySlug = 'laptops';
  directorySlug = 'tech_electronics';
  defaultBrands = ['Apple'];
  ramOptionsGb = [16];
  storageOptionsGb = [512];
  priceRangeMillion = { min: 1, max: 99, step: 2 };
  pricePresets = [{ id: 'fake', label: 'Fake', minVnd: 0, maxVnd: 1_000_000 }];
  featureCheckboxes = [
    {
      key: 'has5g',
      label: 'Fake',
      fieldGroup: 'cellular',
      description: 'Fake',
    },
  ];
}

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

describe('category-filters guards (DOS/Rate#3130)', () => {
  it('stays client-safe with zero node:* imports, server imports, dashes, or /10 displays', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.resolve(dir, '../category-filters.ts'),
      'utf8'
    );
    assert.doesNotMatch(src, /['"]node:/, 'must not import node:*');
    assert.doesNotMatch(
      src,
      /\bfrom\s+['"][^'"]*server\/rate/,
      'must not import server/rate'
    );
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&mdash;|&ndash;/,
      'must not contain em/en dashes'
    );
    assert.doesNotMatch(src, /\/10\b/, 'must not contain /10 rating displays');
  });

  it('rejects non-plain records, class instances, built-ins, and revoked Proxies', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const base = getCategoryFilterSchema('smartphones');
    const expectedDefault = localizeCategoryFilterSchema(base, echoT);

    const dateObj = Object.assign(new Date(), { categorySlug: 'laptops' });
    const mapObj = Object.assign(new Map(), { categorySlug: 'laptops' });
    const setObj = Object.assign(new Set(), { categorySlug: 'laptops' });
    const regexObj = Object.assign(/laptops/, { categorySlug: 'laptops' });
    const errObj = Object.assign(new Error('boom'), {
      categorySlug: 'laptops',
    });
    const classObj = new FakeSchemaRecord();

    for (const bad of [
      null,
      undefined,
      0,
      'laptops',
      true,
      [],
      dateObj,
      mapObj,
      setObj,
      regexObj,
      errObj,
      classObj,
      revObj.proxy,
      revArr.proxy,
    ]) {
      assert.deepEqual(
        localizeCategoryFilterSchema(
          bad as unknown as CategoryFilterSchema,
          echoT
        ),
        expectedDefault
      );
      assert.equal(
        getCategoryFilterSchema(
          (bad === 'laptops' ? '__proto__' : bad) as unknown as string,
          bad as unknown as string[]
        ).categorySlug,
        'smartphones'
      );
      assert.equal(formatStorageLabel(bad as unknown as number), '0GB');
    }

    // Revoked Proxies and built-ins inside nested fields fall back safely
    const laptopsBase = getCategoryFilterSchema('laptops');
    const nestedBad = localizeCategoryFilterSchema(
      {
        ...laptopsBase,
        defaultBrands: revArr.proxy,
        ramOptionsGb: revArr.proxy,
        storageOptionsGb: revArr.proxy,
        priceRangeMillion: revObj.proxy,
        pricePresets: [
          revObj.proxy,
          dateObj,
          classObj,
          laptopsBase.pricePresets[0],
        ],
        featureCheckboxes: [
          revObj.proxy,
          mapObj,
          classObj,
          laptopsBase.featureCheckboxes[0],
        ],
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.deepEqual(nestedBad.defaultBrands, laptopsBase.defaultBrands);
    assert.deepEqual(nestedBad.ramOptionsGb, laptopsBase.ramOptionsGb);
    assert.deepEqual(nestedBad.storageOptionsGb, laptopsBase.storageOptionsGb);
    assert.deepEqual(
      nestedBad.priceRangeMillion,
      laptopsBase.priceRangeMillion
    );
    assert.equal(nestedBad.pricePresets.length, 1);
    assert.equal(nestedBad.featureCheckboxes.length, 1);
  });

  it('survives throwing getters, hostile Proxy traps, and malformed translator functions', () => {
    const laptopsBase = getCategoryFilterSchema('laptops');

    const throwingSchema: Record<string, unknown> = {
      categorySlug: 'laptops',
    };
    for (const key of [
      'directorySlug',
      'defaultBrands',
      'ramOptionsGb',
      'storageOptionsGb',
      'priceRangeMillion',
      'pricePresets',
      'featureCheckboxes',
    ]) {
      defineRaw(throwingSchema, key, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error(`getter boom: ${key}`);
        },
      });
    }

    const res = localizeCategoryFilterSchema(
      throwingSchema as unknown as CategoryFilterSchema,
      echoT
    );
    assert.equal(res.categorySlug, 'laptops');
    assert.deepEqual(res.defaultBrands, laptopsBase.defaultBrands);
    assert.deepEqual(res.ramOptionsGb, laptopsBase.ramOptionsGb);
    assert.deepEqual(res.storageOptionsGb, laptopsBase.storageOptionsGb);
    assert.deepEqual(res.priceRangeMillion, laptopsBase.priceRangeMillion);
    assert.equal(res.pricePresets.length, laptopsBase.pricePresets.length);
    assert.equal(
      res.featureCheckboxes.length,
      laptopsBase.featureCheckboxes.length
    );

    // Individual throwing getters on array slots and preset/feature keys are skipped cleanly
    const throwingBrands: unknown[] = ['Apple', undefined, 'Dell'];
    defineRaw(throwingBrands, 1, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('slot boom');
      },
    });

    const throwingPreset: Record<string, unknown> = {
      id: 'under-15m',
      minVnd: 0,
      maxVnd: 15_000_000,
    };
    defineRaw(throwingPreset, 'evil', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('preset getter boom');
      },
    });

    const throwingRange: Record<string, unknown> = { min: 2 };
    defineRaw(throwingRange, 'max', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('range getter boom');
      },
    });

    const dynamicRes = getCategoryFilterSchema(
      'laptops',
      throwingBrands as string[]
    );
    assert.equal(dynamicRes.defaultBrands.includes('Apple'), true);
    assert.equal(dynamicRes.defaultBrands.includes('Dell'), true);

    const partialRes = localizeCategoryFilterSchema(
      {
        ...laptopsBase,
        defaultBrands: throwingBrands,
        priceRangeMillion: throwingRange,
        pricePresets: [throwingPreset],
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.deepEqual(partialRes.defaultBrands, ['Apple', 'Dell']);
    assert.equal(partialRes.priceRangeMillion.min, 2);
    assert.equal(
      partialRes.priceRangeMillion.max,
      laptopsBase.priceRangeMillion.max
    );
    assert.equal(partialRes.pricePresets.length, 1);
    assert.equal(partialRes.pricePresets[0]!.id, 'under-15m');

    // Hostile Proxy traps (getPrototypeOf / ownKeys / length throwing)
    const hostileProto = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('getPrototypeOf boom');
        },
      }
    );
    assert.equal(
      localizeCategoryFilterSchema(
        hostileProto as unknown as CategoryFilterSchema,
        echoT
      ).categorySlug,
      'smartphones'
    );

    const hostileOwnKeys = new Proxy([], {
      ownKeys() {
        throw new Error('ownKeys boom');
      },
    });
    assert.equal(
      getCategoryFilterSchema('laptops', hostileOwnKeys as unknown as string[])
        .categorySlug,
      'laptops'
    );

    // Malformed / throwing translator function falls back to key
    const throwingT = (): string => {
      throw new Error('i18n boom');
    };
    const nonStringT = (() => 12345) as unknown as (k: string) => string;
    const fromThrowingT = localizeCategoryFilterSchema(laptopsBase, throwingT);
    const fromNonFnT = localizeCategoryFilterSchema(
      laptopsBase,
      null as unknown as (k: string) => string
    );
    const fromNonStringT = localizeCategoryFilterSchema(
      laptopsBase,
      nonStringT
    );
    assert.equal(fromThrowingT.categoryTitle, 'schemas.laptops.title');
    assert.equal(fromNonFnT.categoryTitle, 'schemas.laptops.title');
    assert.equal(fromNonStringT.categoryTitle, 'schemas.laptops.title');
  });

  it('does not scan holes on huge sparse arrays', () => {
    const watch = createHoleWatch();

    const sparseDynamic = new Array<string>(10_000_000);
    sparseDynamic[5_000_000] = 'Framework';
    const trackedDynamic = watch.track(sparseDynamic);

    const schema = getCategoryFilterSchema('laptops', trackedDynamic);
    assert.equal(schema.defaultBrands.includes('Framework'), true);

    const sparseBrands = new Array<string>(10_000_000);
    sparseBrands[7_500_000] = 'Lenovo';
    const sparseRam = new Array<number>(10_000_000);
    sparseRam[3_000_000] = 32;
    const sparseStorage = new Array<number>(10_000_000);
    sparseStorage[4_000_000] = 1024;
    const sparsePresets = new Array<
      CategoryFilterSchema['pricePresets'][number]
    >(10_000_000);
    sparsePresets[9_000_000] = {
      id: 'under-15m',
      label: 'Under 15M',
      minVnd: 0,
      maxVnd: 15_000_000,
    };
    const sparseFeatures = new Array<
      CategoryFilterSchema['featureCheckboxes'][number]
    >(10_000_000);
    sparseFeatures[8_000_000] = {
      key: 'highRefresh',
      label: '120Hz',
      fieldGroup: 'display',
      description: 'High refresh',
    };

    const localized = localizeCategoryFilterSchema(
      {
        ...schema,
        defaultBrands: watch.track(sparseBrands),
        ramOptionsGb: watch.track(sparseRam),
        storageOptionsGb: watch.track(sparseStorage),
        pricePresets: watch.track(sparsePresets),
        featureCheckboxes: watch.track(sparseFeatures),
      },
      echoT
    );

    assert.deepEqual(localized.defaultBrands, ['Lenovo']);
    assert.deepEqual(localized.ramOptionsGb, [32]);
    assert.deepEqual(localized.storageOptionsGb, [1024]);
    assert.equal(localized.pricePresets.length, 1);
    assert.equal(localized.pricePresets[0]!.id, 'under-15m');
    assert.equal(localized.featureCheckboxes.length, 1);
    assert.equal(localized.featureCheckboxes[0]!.key, 'highRefresh');

    watch.assertNoHoleScan();
  });

  it('survives Object.prototype pollution with throwing setters and getters', () => {
    const pollutedKeys = [
      '0',
      'id',
      'key',
      'label',
      'description',
      'minVnd',
      'maxVnd',
      'min',
      'max',
      'step',
      'categorySlug',
      'directorySlug',
      'defaultBrands',
      'ramOptionsGb',
      'storageOptionsGb',
      'priceRangeMillion',
      'pricePresets',
      'featureCheckboxes',
      'get',
      'set',
      'polluted',
    ];
    const proto = Object.prototype as Record<string, unknown>;
    for (const k of pollutedKeys) {
      defineRaw(proto, k, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error(`Object.prototype.${k} getter invoked`);
        },
        set() {
          throw new Error(`Object.prototype.${k} setter invoked`);
        },
      });
    }

    try {
      const schema = getCategoryFilterSchema('smartphones', [
        'Nothing',
        '__proto__',
        'constructor',
        'prototype',
      ]);
      assert.equal(schema.categorySlug, 'smartphones');
      assert.equal(schema.defaultBrands.includes('Nothing'), true);

      const localized = localizeCategoryFilterSchema(schema, echoT);
      assert.equal(localized.categorySlug, 'smartphones');
      assert.equal(localized.defaultBrands.includes('Nothing'), true);
      assert.equal(localized.pricePresets.length > 0, true);
      assert.equal(localized.featureCheckboxes.length > 0, true);
      assert.equal(Object.hasOwn(localized, 'polluted'), false);

      assert.equal(formatStorageLabel(512), '512GB');
      assert.equal(formatStorageLabel(2048), '2TB');
    } finally {
      for (const k of pollutedKeys) {
        Reflect.deleteProperty(proto, k);
      }
    }
  });

  it('normalizes -0 and rejects NaN, Infinity, and malformed numbers', () => {
    const base = getCategoryFilterSchema('smartphones');
    const localized = localizeCategoryFilterSchema(
      {
        ...base,
        ramOptionsGb: [
          -0,
          8,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          -Infinity,
          16,
        ],
        storageOptionsGb: [-0, 128, Number.NaN, Number.POSITIVE_INFINITY],
        priceRangeMillion: {
          min: -0,
          max: Number.NaN,
          step: Number.POSITIVE_INFINITY,
        },
        pricePresets: [
          {
            id: 'under-7m',
            label: 'Under 7M',
            minVnd: -0,
            maxVnd: Number.POSITIVE_INFINITY,
          },
        ],
      } as unknown as CategoryFilterSchema,
      echoT
    );

    assert.deepEqual(localized.ramOptionsGb, [0, 8, 16]);
    assert.equal(Object.is(localized.ramOptionsGb[0], 0), true);
    assert.equal(Object.is(localized.ramOptionsGb[0], -0), false);

    assert.deepEqual(localized.storageOptionsGb, [0, 128]);
    assert.equal(Object.is(localized.storageOptionsGb[0], 0), true);

    assert.equal(Object.is(localized.priceRangeMillion.min, 0), true);
    assert.equal(localized.priceRangeMillion.max, base.priceRangeMillion.max);
    assert.equal(localized.priceRangeMillion.step, base.priceRangeMillion.step);

    assert.equal(Object.is(localized.pricePresets[0]!.minVnd, 0), true);
    assert.equal(Object.hasOwn(localized.pricePresets[0]!, 'maxVnd'), false);

    // formatStorageLabel guards
    for (const bad of [
      -0,
      0,
      -256,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1_048_577,
      '-0',
      '0',
      '-128',
      'NaN',
      'Infinity',
      '0x100',
      '0b100',
      '0o100',
      '1'.repeat(40),
      Symbol('gb'),
    ]) {
      assert.equal(formatStorageLabel(bad as unknown as number), '0GB');
    }
    assert.equal(formatStorageLabel(256), '256GB');
    assert.equal(formatStorageLabel('256' as unknown as number), '256GB');
    assert.equal(formatStorageLabel(1024), '1TB');
    assert.equal(formatStorageLabel(1536), '1.5TB');
    assert.equal(formatStorageLabel('2048' as unknown as number), '2TB');
  });

  it('sanitizes lone surrogates and keeps regex checks stateless across repeated calls', () => {
    const schema1 = getCategoryFilterSchema('smartphones\uD800', [
      'OnePlus\uD800',
      '\uDC00Nothing',
      `${'A'.repeat(127)}\uD83D\uDCF1`,
    ]);
    const schema2 = getCategoryFilterSchema('smartphones\uD800', [
      'OnePlus\uD800',
      '\uDC00Nothing',
    ]);
    assert.equal(schema1.categorySlug, 'smartphones');
    assert.equal(schema2.categorySlug, 'smartphones');
    assert.equal(schema1.defaultBrands.includes('OnePlus'), true);
    assert.equal(schema1.defaultBrands.includes('Nothing'), true);
    for (const brand of schema1.defaultBrands) {
      assert.equal(LONE_SURROGATE_RE.test(brand), false);
    }

    const localized = localizeCategoryFilterSchema(
      {
        ...schema1,
        defaultBrands: ['Apple\uD800', '\uDC00Samsung'],
        pricePresets: [
          {
            id: 'under-7m\uD800',
            label: 'Bad\uDC00',
            minVnd: 0,
            maxVnd: 7_000_000,
          },
        ],
        featureCheckboxes: [
          {
            key: 'has5g\uDC00' as CategoryFilterSchema['featureCheckboxes'][number]['key'],
            label: '5G',
            fieldGroup: 'cellular',
            description: 'Desc',
          },
        ],
      },
      (key) => `${key}\uD800`
    );

    assert.deepEqual(localized.defaultBrands, ['Apple', 'Samsung']);
    assert.equal(localized.pricePresets[0]!.id, 'under-7m');
    assert.equal(localized.featureCheckboxes[0]!.key, 'has5g');
    assert.equal(LONE_SURROGATE_RE.test(localized.categoryTitle), false);
    assert.equal(
      LONE_SURROGATE_RE.test(localized.pricePresets[0]!.label),
      false
    );
    assert.equal(
      LONE_SURROGATE_RE.test(localized.featureCheckboxes[0]!.description),
      false
    );

    // Repeated calls with hex/octal prefixes remain stateless
    assert.equal(formatStorageLabel('0x100' as unknown as number), '0GB');
    assert.equal(formatStorageLabel('0x100' as unknown as number), '0GB');
    assert.equal(formatStorageLabel('128\uD800' as unknown as number), '128GB');
  });
});
