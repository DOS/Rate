import assert from 'node:assert/strict';
import {
  CATEGORY_FILTER_SCHEMAS,
  formatStorageLabel,
  getCategoryFilterSchema,
  localizeCategoryFilterSchema,
  type CategoryFilterSchema,
} from '../category-filters';

const echoT = (key: string): string => key;

function toNullProtoSchema(schema: CategoryFilterSchema): CategoryFilterSchema {
  const nullProto = Object.assign(Object.create(null), schema) as Record<
    string,
    unknown
  >;
  nullProto.defaultBrands = [...schema.defaultBrands];
  nullProto.ramOptionsGb = [...schema.ramOptionsGb];
  nullProto.storageOptionsGb = [...schema.storageOptionsGb];
  nullProto.priceRangeMillion = Object.assign(
    Object.create(null),
    schema.priceRangeMillion
  );
  nullProto.pricePresets = schema.pricePresets.map((preset) =>
    Object.assign(Object.create(null), preset)
  );
  nullProto.featureCheckboxes = schema.featureCheckboxes.map((feat) =>
    Object.assign(Object.create(null), feat)
  );
  return nullProto as unknown as CategoryFilterSchema;
}

function main() {
  console.warn('Testing category-filters guards (DOS/Rate#2783)');

  const expectedDefaultLocalized = localizeCategoryFilterSchema(
    getCategoryFilterSchema('smartphones'),
    echoT
  );

  // 1. Non-record and array-shaped schema inputs fall back to DEFAULT_SMARTPHONE_SCHEMA
  {
    const laptopsSchema = getCategoryFilterSchema('laptops');
    const expandoArraySchema = Object.assign([], laptopsSchema);

    for (const badSchema of [
      null,
      undefined,
      'laptops',
      42,
      true,
      [],
      expandoArraySchema,
    ]) {
      const result = localizeCategoryFilterSchema(
        badSchema as unknown as CategoryFilterSchema,
        echoT
      );
      assert.deepEqual(result, expectedDefaultLocalized);
    }
  }

  // 2. Non-record and array-shaped pricePresets / featureCheckboxes entries are rejected cleanly
  {
    const base = getCategoryFilterSchema('smartphones');
    const expandoPreset = Object.assign([], {
      id: 'under-7m',
      label: 'Expando Preset',
      minVnd: 0,
      maxVnd: 7_000_000,
    });
    const expandoFeature = Object.assign([], {
      key: 'has5g',
      label: 'Expando Feature',
      fieldGroup: 'cellular',
      description: 'Expando Desc',
    });

    const dirtySchema = {
      ...base,
      pricePresets: [
        null,
        undefined,
        'under-7m',
        123,
        [],
        expandoPreset,
        base.pricePresets[0],
      ],
      featureCheckboxes: [
        null,
        undefined,
        'has5g',
        false,
        [],
        expandoFeature,
        base.featureCheckboxes[0],
      ],
    } as unknown as CategoryFilterSchema;

    const localized = localizeCategoryFilterSchema(dirtySchema, echoT);
    assert.deepEqual(localized.pricePresets, [
      {
        ...base.pricePresets[0],
        label: 'schemas.smartphones.presets.under-7m',
      },
    ]);
    assert.deepEqual(localized.featureCheckboxes, [
      {
        ...base.featureCheckboxes[0],
        label: 'schemas.smartphones.features.has5g.label',
        description: 'schemas.smartphones.features.has5g.desc',
      },
    ]);

    // Non-array pricePresets / featureCheckboxes fall back to category defaults
    const nonArrayListsSchema = {
      ...base,
      pricePresets: { 0: base.pricePresets[0] },
      featureCheckboxes: 'not-an-array',
    } as unknown as CategoryFilterSchema;
    assert.deepEqual(
      localizeCategoryFilterSchema(nonArrayListsSchema, echoT),
      expectedDefaultLocalized
    );
  }

  // 3. Prototype-inherited properties on schema, presets, and featureCheckboxes are ignored
  {
    const hotelsSchema = getCategoryFilterSchema('hotels');
    const protoOnlySchema = Object.create({
      categorySlug: 'hotels',
      directorySlug: 'places',
      pricePresets: hotelsSchema.pricePresets,
      featureCheckboxes: [
        {
          key: 'has5g',
          label: 'Proto 5G',
          fieldGroup: 'cellular',
          description: 'Proto Desc',
        },
      ],
    }) as CategoryFilterSchema;

    const localizedProtoOnly = localizeCategoryFilterSchema(
      protoOnlySchema,
      echoT
    );
    assert.deepEqual(localizedProtoOnly, expectedDefaultLocalized);

    // Mixed own + inherited schema ignores inherited directorySlug and lists
    const mixedSchema = Object.assign(
      Object.create({
        directorySlug: 'places',
        pricePresets: [
          { id: 'proto-preset', label: 'Proto', minVnd: 0, maxVnd: 1000 },
        ],
        featureCheckboxes: [
          {
            key: 'has5g',
            label: 'Proto 5G',
            fieldGroup: 'cellular',
            description: 'Proto',
          },
        ],
      }),
      {
        categorySlug: 'laptops',
      }
    ) as CategoryFilterSchema;

    const localizedMixed = localizeCategoryFilterSchema(mixedSchema, echoT);
    assert.equal(localizedMixed.directoryName, 'schemas.directoryTech');
    assert.equal(localizedMixed.categoryTitle, 'schemas.laptops.title');
    assert.deepEqual(
      localizedMixed.pricePresets,
      localizeCategoryFilterSchema(getCategoryFilterSchema('laptops'), echoT)
        .pricePresets
    );

    // Preset and feature entries inheriting id / key ignore inherited id / key
    const protoPreset = Object.assign(
      Object.create({
        id: 'under-7m',
        minVnd: 0,
        maxVnd: 7_000_000,
      }),
      {
        maxVnd: 5_000_000,
      }
    );
    const protoFeature = Object.assign(
      Object.create({
        key: 'has5g',
        fieldGroup: 'cellular',
      }),
      {
        fieldGroup: 'display',
      }
    );

    const localizedEntryProto = localizeCategoryFilterSchema(
      {
        ...getCategoryFilterSchema('smartphones'),
        pricePresets: [protoPreset],
        featureCheckboxes: [protoFeature],
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.deepEqual(localizedEntryProto.pricePresets, [
      {
        id: '',
        label: 'schemas.smartphones.presets.',
        maxVnd: 5_000_000,
      } as unknown as CategoryFilterSchema['pricePresets'][number],
    ]);
    assert.deepEqual(localizedEntryProto.featureCheckboxes, [
      {
        key: '',
        label: 'schemas.smartphones.features..label',
        description: 'schemas.smartphones.features..desc',
        fieldGroup: 'display',
      } as unknown as CategoryFilterSchema['featureCheckboxes'][number],
    ]);
  }

  // 4. Own unsafe keys (__proto__, constructor, prototype) are stripped cleanly
  {
    const base = getCategoryFilterSchema('smartphones');
    const jsonWithUnsafe = JSON.parse(
      JSON.stringify({
        ...base,
        pricePresets: [base.pricePresets[0]],
        featureCheckboxes: [base.featureCheckboxes[0]],
      }).replace(
        '"categorySlug":',
        '"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","categorySlug":'
      )
    ) as Record<string, unknown>;

    const presetObj = (
      jsonWithUnsafe.pricePresets as Record<string, unknown>[]
    )[0]!;
    Object.defineProperty(presetObj, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(presetObj, 'constructor', {
      value: 'bad',
      enumerable: true,
      configurable: true,
    });
    presetObj.prototype = 'bad';

    const featureObj = (
      jsonWithUnsafe.featureCheckboxes as Record<string, unknown>[]
    )[0]!;
    Object.defineProperty(featureObj, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(featureObj, 'constructor', {
      value: 'bad',
      enumerable: true,
      configurable: true,
    });
    featureObj.prototype = 'bad';

    const sanitized = localizeCategoryFilterSchema(
      jsonWithUnsafe as unknown as CategoryFilterSchema,
      echoT
    );
    assert.equal(Object.hasOwn(sanitized, '__proto__'), false);
    assert.equal(Object.hasOwn(sanitized, 'constructor'), false);
    assert.equal(Object.hasOwn(sanitized, 'prototype'), false);
    assert.equal(Object.hasOwn(sanitized.pricePresets[0]!, '__proto__'), false);
    assert.equal(
      Object.hasOwn(sanitized.pricePresets[0]!, 'constructor'),
      false
    );
    assert.equal(Object.hasOwn(sanitized.pricePresets[0]!, 'prototype'), false);
    assert.equal(
      Object.hasOwn(sanitized.featureCheckboxes[0]!, '__proto__'),
      false
    );
    assert.equal(
      Object.hasOwn(sanitized.featureCheckboxes[0]!, 'constructor'),
      false
    );
    assert.equal(
      Object.hasOwn(sanitized.featureCheckboxes[0]!, 'prototype'),
      false
    );
  }

  // 5. Valid Object.create(null) schemas, presets, and features localize with exact parity
  {
    const slugs = Object.keys(CATEGORY_FILTER_SCHEMAS);
    const sampleSlugs = [
      'smartphones',
      'laptops',
      'vps-hosting',
      'cosmetics',
      'hotels',
      'banks',
    ].filter((s) => slugs.includes(s));

    for (const slug of sampleSlugs) {
      const plainSchema = getCategoryFilterSchema(slug);
      const nullProtoSchema = toNullProtoSchema(plainSchema);
      assert.deepEqual(
        localizeCategoryFilterSchema(nullProtoSchema, echoT),
        localizeCategoryFilterSchema(plainSchema, echoT)
      );
    }
  }

  // 6. getCategoryFilterSchema & formatStorageLabel hardening checks
  {
    const badSlugFallback = getCategoryFilterSchema([] as unknown as string, [
      '__proto__',
      'constructor',
      'prototype',
      'Sony',
      'sony',
    ]);
    assert.equal(badSlugFallback.categorySlug, 'smartphones');
    assert.equal(badSlugFallback.defaultBrands.includes('Sony'), true);
    assert.equal(badSlugFallback.defaultBrands.includes('__proto__'), false);
    assert.equal(badSlugFallback.defaultBrands.includes('constructor'), false);
    assert.equal(badSlugFallback.defaultBrands.includes('prototype'), false);

    const nonArrayDynamic = getCategoryFilterSchema('laptops', {
      0: 'BadBrand',
    } as unknown as string[]);
    assert.equal(nonArrayDynamic.categorySlug, 'laptops');
    assert.equal(nonArrayDynamic.defaultBrands.includes('BadBrand'), false);

    const mixedDynamic = getCategoryFilterSchema('laptops', [
      Object.assign([], { 0: 'Expando' }) as unknown as string,
      null as unknown as string,
      '  Framework\u0007  ',
    ]);
    assert.equal(mixedDynamic.defaultBrands.includes('Framework'), true);

    assert.equal(formatStorageLabel([] as unknown as number), '0GB');
    assert.equal(
      formatStorageLabel(Object.create(null) as unknown as number),
      '0GB'
    );
    assert.equal(formatStorageLabel('0x100' as unknown as number), '0GB');
    assert.equal(formatStorageLabel(256), '256GB');
    assert.equal(formatStorageLabel(2048), '2TB');
  }

  // 7. Non-array/mixed array fields, partial/non-numeric priceRangeMillion,
  //    and invalid categorySlug / directorySlug fallbacks in localizeCategoryFilterSchema
  {
    const smartphonesBase = getCategoryFilterSchema('smartphones');
    const laptopsBase = getCategoryFilterSchema('laptops');
    const hotelsBase = getCategoryFilterSchema('hotels');

    // Non-array defaultBrands, ramOptionsGb, storageOptionsGb fall back to category defaults
    const nonArrayFields = localizeCategoryFilterSchema(
      {
        ...laptopsBase,
        defaultBrands: { 0: 'Apple' },
        ramOptionsGb: '16',
        storageOptionsGb: null,
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.deepEqual(nonArrayFields.defaultBrands, laptopsBase.defaultBrands);
    assert.deepEqual(nonArrayFields.ramOptionsGb, laptopsBase.ramOptionsGb);
    assert.deepEqual(
      nonArrayFields.storageOptionsGb,
      laptopsBase.storageOptionsGb
    );

    // Mixed-type entries in defaultBrands, ramOptionsGb, storageOptionsGb are filtered cleanly
    const mixedArrayFields = localizeCategoryFilterSchema(
      {
        ...smartphonesBase,
        defaultBrands: ['Apple', 123, null, {}, [], 'Samsung'],
        ramOptionsGb: [8, '16', Number.NaN, Number.POSITIVE_INFINITY, null, 12],
        storageOptionsGb: [
          128,
          Number.NEGATIVE_INFINITY,
          Number.NaN,
          '256',
          {},
          512,
        ],
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.deepEqual(mixedArrayFields.defaultBrands, ['Apple', 'Samsung']);
    assert.deepEqual(mixedArrayFields.ramOptionsGb, [8, 12]);
    assert.deepEqual(mixedArrayFields.storageOptionsGb, [128, 512]);

    // Partial or non-numeric priceRangeMillion falls back per field
    const partialPriceRange = localizeCategoryFilterSchema(
      {
        ...laptopsBase,
        priceRangeMillion: {
          min: 5,
          max: Number.NaN,
          step: '2',
        },
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.deepEqual(partialPriceRange.priceRangeMillion, {
      min: 5,
      max: laptopsBase.priceRangeMillion.max,
      step: laptopsBase.priceRangeMillion.step,
    });

    // Non-record / array-shaped / prototype-only priceRangeMillion falls back cleanly
    const expandoPriceRange = Object.assign([], { min: 1, max: 99, step: 5 });
    for (const badRange of [null, '1-50', [], expandoPriceRange]) {
      const res = localizeCategoryFilterSchema(
        {
          ...laptopsBase,
          priceRangeMillion: badRange,
        } as unknown as CategoryFilterSchema,
        echoT
      );
      assert.deepEqual(res.priceRangeMillion, laptopsBase.priceRangeMillion);
    }

    const protoPriceRange = Object.create({
      min: 9,
      max: 99,
      step: 9,
    });
    const protoRangeRes = localizeCategoryFilterSchema(
      {
        ...laptopsBase,
        priceRangeMillion: protoPriceRange,
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.deepEqual(
      protoRangeRes.priceRangeMillion,
      laptopsBase.priceRangeMillion
    );

    // Invalid categorySlug and invalid directorySlug normalize cleanly in the returned object
    const invalidSlugRes = localizeCategoryFilterSchema(
      {
        ...smartphonesBase,
        categorySlug: '__proto__',
        directorySlug: 'not_a_directory',
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.equal(invalidSlugRes.categorySlug, 'smartphones');
    assert.equal(invalidSlugRes.directorySlug, 'tech_electronics');
    assert.equal(invalidSlugRes.directoryName, 'schemas.directoryTech');
    assert.equal(invalidSlugRes.categoryTitle, 'schemas.smartphones.title');

    // Invalid directorySlug on a non-tech schema falls back to that category's directorySlug & directoryName
    const invalidHotelDirRes = localizeCategoryFilterSchema(
      {
        ...hotelsBase,
        directorySlug: 'bogus_directory',
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.equal(invalidHotelDirRes.categorySlug, 'hotels');
    assert.equal(invalidHotelDirRes.directorySlug, 'places');
    assert.equal(invalidHotelDirRes.directoryName, 'schemas.directoryPlaces');
  }

  console.warn('All category-filters guard tests passed');
}

main();
