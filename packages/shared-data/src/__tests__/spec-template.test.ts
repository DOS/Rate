import assert from 'node:assert/strict';
import {
  applyCategorySpecTemplate,
  getCategorySpecTemplate,
  specFieldApplies,
  type CategoryScopedSpecs,
  type CategorySpecTemplate,
  type SpecGroupKey,
} from '../rules/index.js';

function assertDeepFrozenTemplate(
  slug: string,
  template: CategorySpecTemplate
): void {
  assert.equal(
    Object.isFrozen(template),
    true,
    `${slug} template must be frozen`
  );
  assert.equal(
    Object.isFrozen(template.groups),
    true,
    `${slug} groups must be frozen`
  );
  assert.equal(
    Object.isFrozen(template.keySpecs),
    true,
    `${slug} keySpecs must be frozen`
  );
  assert.equal(
    Object.isFrozen(template.hiddenFields),
    true,
    `${slug} hiddenFields must be frozen`
  );
  assert.equal(
    Object.isFrozen(template.displayHiddenFields),
    true,
    `${slug} displayHiddenFields must be frozen`
  );
  for (const [group, fields] of Object.entries(template.hiddenFields)) {
    assert.equal(
      Object.isFrozen(fields),
      true,
      `${slug} hiddenFields.${group} must be frozen`
    );
  }
  for (const [group, fields] of Object.entries(template.displayHiddenFields)) {
    assert.equal(
      Object.isFrozen(fields),
      true,
      `${slug} displayHiddenFields.${group} must be frozen`
    );
  }
}

function testFrozenTemplates(): void {
  const slugs = [
    'smartphones',
    'tablets',
    'laptops',
    'smartwatches',
    'earbuds',
    'tvs',
    'air-conditioners',
    'refrigerators',
    'washing-machines',
    'air-purifiers',
    'monitors',
    'cameras',
    'restaurants',
    'vps-hosting',
    'unknown-slug',
  ];
  for (const slug of slugs) {
    assertDeepFrozenTemplate(slug, getCategorySpecTemplate(slug));
  }
  const watchTemplate = getCategorySpecTemplate('smartwatches');
  assert.throws(() => {
    (watchTemplate as { ram: boolean }).ram = false;
  }, TypeError);
  assert.throws(() => {
    (watchTemplate.groups as string[]).push('camera');
  }, TypeError);
  assert.throws(() => {
    (watchTemplate.displayHiddenFields.cellular as string[]).push('technology');
  }, TypeError);
}

function testValidAndNullPrototypeInputs(): void {
  const nullSpecs = Object.assign(Object.create(null), {
    cellular: Object.assign(Object.create(null), {
      technology: 'LTE / 5G NR',
      has_5g: true,
      sim_type: 'eSIM (5G RedCap)',
    }),
    hardware: Object.assign(Object.create(null), {
      chipset: 'S10',
      gpu: 'Apple GPU',
    }),
    camera: Object.assign(Object.create(null), {
      main_camera: '12 MP',
    }),
  });
  const nullKeySpecs = Object.assign(Object.create(null), {
    screen: '1.9 inch',
    camera: '12 MP',
    chip: 'S10',
  });
  const nullProduct = Object.assign(Object.create(null), {
    specifications: nullSpecs,
    key_specs: nullKeySpecs,
    ram_gb: 2,
    storage_gb: 64,
    screen_size_inch: 1.9,
    has_5g: true,
  }) as CategoryScopedSpecs;

  const shown = applyCategorySpecTemplate('smartwatches', nullProduct);
  assert.equal(shown.has_5g, false);
  assert.equal(shown.ram_gb, 2);
  assert.equal(shown.storage_gb, 64);
  assert.equal(shown.screen_size_inch, 1.9);
  assert.deepEqual(shown.specifications, {
    cellular: { technology: 'LTE', sim_type: 'eSIM' },
    hardware: { chipset: 'S10' },
  });
  assert.deepEqual(shown.key_specs, { screen: '1.9 inch', chip: 'S10' });

  const nullOptions = Object.assign(Object.create(null), { forStorage: true });
  const stored = applyCategorySpecTemplate(
    'smartwatches',
    nullProduct,
    nullOptions
  );
  assert.equal(stored.has_5g, true);
  assert.deepEqual(stored.specifications, {
    cellular: {
      technology: 'LTE / 5G NR',
      has_5g: true,
      sim_type: 'eSIM (5G RedCap)',
    },
    hardware: { chipset: 'S10', gpu: 'Apple GPU' },
  });

  // Null-prototype custom template works with specFieldApplies.
  const nullTemplate = Object.assign(Object.create(null), {
    groups: ['display', 'hardware'],
    hiddenFields: Object.assign(Object.create(null), {
      hardware: ['gpu'],
    }),
    displayHiddenFields: Object.assign(Object.create(null), {
      display: ['protection'],
    }),
    keySpecs: ['screen'],
    ram: false,
    storage: false,
    screen: true,
    has5g: false,
  }) as CategorySpecTemplate;
  assert.equal(specFieldApplies(nullTemplate, 'display', 'size_inch'), true);
  assert.equal(specFieldApplies(nullTemplate, 'display', 'protection'), false);
  assert.equal(specFieldApplies(nullTemplate, 'hardware', 'gpu'), false);
  assert.equal(specFieldApplies(nullTemplate, 'hardware', 'chipset'), true);
  assert.equal(specFieldApplies(nullTemplate, 'camera', 'main_camera'), false);
}

function testObjectPrototypePollution(): void {
  const objProto = Object.prototype as Record<string, unknown>;
  const pollutedEntries: [string, unknown][] = [
    [
      'evilslug',
      {
        groups: [],
        hiddenFields: {},
        displayHiddenFields: {},
        keySpecs: [],
        ram: false,
        storage: false,
        screen: false,
        has5g: false,
      },
    ],
    ['groups', ['display']],
    ['hiddenFields', { display: ['size_inch'] }],
    ['displayHiddenFields', { display: ['resolution'] }],
    ['ram_gb', 16],
    ['storage_gb', 512],
    ['screen_size_inch', 6.7],
    ['has_5g', true],
    ['forStorage', true],
    ['specifications', { display: { size_inch: 6.7 } }],
    ['key_specs', { screen: '6.7 inch' }],
    ['technology', 'LTE / 5G'],
    ['data_speed', '5G NR'],
    ['sim_type', 'eSIM (5G)'],
  ];

  for (const [key, val] of pollutedEntries) {
    Object.defineProperty(objProto, key, {
      value: val,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }

  try {
    const phoneTemplate = getCategorySpecTemplate('smartphones');
    assert.equal(getCategorySpecTemplate('evilslug'), phoneTemplate);

    // Empty object must not inherit polluted template properties.
    assert.equal(specFieldApplies({} as never, 'display', 'size_inch'), false);

    // Custom template without hiddenFields must not inherit polluted hiddenFields.
    const minimalTemplate = {
      groups: ['display'],
    } as unknown as CategorySpecTemplate;
    assert.equal(
      specFieldApplies(minimalTemplate, 'display', 'size_inch'),
      true
    );
    assert.equal(
      specFieldApplies(minimalTemplate, 'display', 'resolution'),
      true
    );

    // Product without flat columns must not pick up inherited columns via `in`.
    const emptyBuds = applyCategorySpecTemplate('earbuds', {});
    assert.equal(Object.hasOwn(emptyBuds, 'ram_gb'), false);
    assert.equal(Object.hasOwn(emptyBuds, 'storage_gb'), false);
    assert.equal(Object.hasOwn(emptyBuds, 'screen_size_inch'), false);
    assert.equal(Object.hasOwn(emptyBuds, 'has_5g'), false);
    assert.equal(Object.hasOwn(emptyBuds, 'specifications'), false);
    assert.equal(Object.hasOwn(emptyBuds, 'key_specs'), false);

    // Empty options object must not inherit polluted forStorage = true.
    const watch = applyCategorySpecTemplate(
      'smartwatches',
      {
        has_5g: true,
        specifications: { cellular: { bands_4g: 'LTE' } },
      },
      {}
    );
    assert.equal(watch.has_5g, false);
    const watchCellular = (
      watch.specifications as { cellular: Record<string, unknown> }
    ).cellular;
    assert.equal(Object.hasOwn(watchCellular, 'technology'), false);
    assert.equal(Object.hasOwn(watchCellular, 'data_speed'), false);
    assert.equal(Object.hasOwn(watchCellular, 'sim_type'), false);
    assert.deepEqual(watchCellular, { bands_4g: 'LTE' });
  } finally {
    for (const [key] of pollutedEntries) {
      delete objProto[key];
    }
  }
}

function testUnsafeKeysDropped(): void {
  const payload = JSON.parse(
    JSON.stringify({
      __proto__: { polluted: true },
      constructor: { polluted: true },
      prototype: { polluted: true },
      ram_gb: 8,
      specifications: {
        __proto__: { evil: 1 },
        constructor: { evil: 2 },
        prototype: { evil: 3 },
        hardware: {
          __proto__: { gpu: 'evil' },
          constructor: 'evil',
          prototype: 'evil',
          chipset: 'H2',
          gpu: 'dropped',
        },
        cellular: {
          __proto__: { has_5g: true },
          technology: 'LTE / 5G',
        },
      },
      key_specs: {
        __proto__: { camera: 'evil' },
        constructor: 'evil',
        prototype: 'evil',
        chip: 'H2',
        camera: 'dropped',
      },
    })
  ) as CategoryScopedSpecs;

  const scoped = applyCategorySpecTemplate('smartwatches', payload);
  assert.equal(Object.getPrototypeOf(scoped), Object.prototype);
  assert.equal(Object.hasOwn(scoped, '__proto__'), false);
  assert.equal(Object.hasOwn(scoped, 'constructor'), false);
  assert.equal(Object.hasOwn(scoped, 'prototype'), false);

  const specs = scoped.specifications as Record<
    string,
    Record<string, unknown>
  >;
  assert.equal(Object.getPrototypeOf(specs), Object.prototype);
  assert.equal(Object.hasOwn(specs, '__proto__'), false);
  assert.equal(Object.hasOwn(specs, 'constructor'), false);
  assert.equal(Object.hasOwn(specs, 'prototype'), false);

  assert.equal(Object.hasOwn(specs.hardware!, '__proto__'), false);
  assert.equal(Object.hasOwn(specs.hardware!, 'constructor'), false);
  assert.equal(Object.hasOwn(specs.hardware!, 'prototype'), false);
  assert.deepEqual(specs.hardware, { chipset: 'H2' });

  assert.equal(Object.hasOwn(specs.cellular!, '__proto__'), false);
  assert.deepEqual(specs.cellular, { technology: 'LTE' });

  const keySpecs = scoped.key_specs as Record<string, unknown>;
  assert.equal(Object.hasOwn(keySpecs, '__proto__'), false);
  assert.equal(Object.hasOwn(keySpecs, 'constructor'), false);
  assert.equal(Object.hasOwn(keySpecs, 'prototype'), false);
  assert.deepEqual(keySpecs, { chip: 'H2' });

  // specFieldApplies rejects unsafe group and field names.
  const phoneTemplate = getCategorySpecTemplate('smartphones');
  for (const unsafe of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(
      specFieldApplies(phoneTemplate, unsafe as SpecGroupKey, 'chipset'),
      false
    );
    assert.equal(specFieldApplies(phoneTemplate, 'hardware', unsafe), false);
  }
}

function testObjectPrototypeDescriptorPollution(): void {
  const objProto = Object.prototype as Record<string, unknown>;
  const trapKeys = [
    'get',
    'set',
    'specifications',
    'key_specs',
    'ram_gb',
    'storage_gb',
    'screen_size_inch',
    'has_5g',
    'cellular',
    'technology',
  ];

  const defineNullProto = (
    target: object,
    key: string,
    props: PropertyDescriptor
  ) => {
    const desc = Object.assign(
      Object.create(null),
      props
    ) as PropertyDescriptor;
    Object.defineProperty(target, key, desc);
  };

  defineNullProto(objProto, 'get', {
    value: () => 'polluted',
    configurable: true,
    writable: true,
    enumerable: false,
  });
  defineNullProto(objProto, 'set', {
    value: () => {
      throw new Error('Object.prototype.set trap triggered');
    },
    configurable: true,
    writable: true,
    enumerable: false,
  });
  for (const key of trapKeys.slice(2)) {
    defineNullProto(objProto, key, {
      get: () => undefined,
      set: () => {
        throw new Error(`Object.prototype.${key} setter trap triggered`);
      },
      configurable: true,
      enumerable: false,
    });
  }

  try {
    const res = applyCategorySpecTemplate('smartwatches', {
      ram_gb: 2,
      storage_gb: 32,
      screen_size_inch: 1.8,
      has_5g: true,
      specifications: {
        cellular: { technology: 'LTE / 5G', has_5g: true },
        hardware: { chipset: 'S9', gpu: 'drop' },
      },
      key_specs: { screen: '1.8"', camera: 'drop' },
    });
    assert.equal(res.ram_gb, 2);
    assert.equal(res.has_5g, false);
    assert.deepEqual(res.specifications, {
      cellular: { technology: 'LTE' },
      hardware: { chipset: 'S9' },
    });
    assert.deepEqual(res.key_specs, { screen: '1.8"' });

    const watchTemplate = getCategorySpecTemplate('smartwatches');
    assert.equal(specFieldApplies(watchTemplate, 'cellular', 'has_5g'), false);
    assert.equal(
      specFieldApplies(watchTemplate, 'cellular', 'technology'),
      true
    );
  } finally {
    for (const key of trapKeys) {
      delete objProto[key];
    }
  }
}

function testRevokedProxies(): void {
  const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
  revokeObj();
  const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable(
    ['display'],
    {}
  );
  revokeArr();

  const phoneTemplate = getCategorySpecTemplate('smartphones');
  assert.equal(getCategorySpecTemplate(revokedObj as never), phoneTemplate);

  assert.equal(
    specFieldApplies(revokedObj as never, 'display', 'size_inch'),
    false
  );
  assert.equal(
    specFieldApplies(
      { groups: revokedArr } as unknown as CategorySpecTemplate,
      'display',
      'size_inch'
    ),
    false
  );
  assert.equal(
    specFieldApplies(
      {
        groups: ['display'],
        hiddenFields: revokedObj,
      } as unknown as CategorySpecTemplate,
      'display',
      'size_inch'
    ),
    false
  );
  assert.equal(
    specFieldApplies(
      {
        groups: ['display'],
        hiddenFields: { display: revokedArr },
      } as unknown as CategorySpecTemplate,
      'display',
      'size_inch'
    ),
    false
  );

  assert.equal(
    applyCategorySpecTemplate('earbuds', revokedObj as never),
    revokedObj
  );
  assert.deepEqual(
    applyCategorySpecTemplate(
      'smartwatches',
      {
        specifications: revokedObj,
        key_specs: revokedObj,
        has_5g: true,
      },
      revokedObj as never
    ),
    {
      specifications: revokedObj,
      key_specs: revokedObj,
      has_5g: false,
    }
  );
  assert.deepEqual(
    applyCategorySpecTemplate('smartwatches', {
      specifications: {
        cellular: revokedObj,
        hardware: revokedObj,
      },
    }),
    {
      specifications: {
        cellular: revokedObj,
        hardware: revokedObj,
      },
    }
  );
}

function testSparseAndHostileArrays(): void {
  const hugeSparse = new Array<string>(1_000_000_000);
  const start = Date.now();
  assert.equal(
    specFieldApplies(
      { groups: hugeSparse } as unknown as CategorySpecTemplate,
      'display',
      'size_inch'
    ),
    false
  );
  assert.equal(
    specFieldApplies(
      {
        groups: ['display'],
        hiddenFields: { display: hugeSparse },
      } as unknown as CategorySpecTemplate,
      'display',
      'size_inch'
    ),
    true
  );
  assert.ok(Date.now() - start < 500, 'sparse array scan must be fast');

  // Array.prototype element pollution must not leak into sparse arrays.
  const arrProto = Array.prototype as unknown as Record<number, unknown>;
  Object.defineProperty(arrProto, 0, {
    value: 'display',
    configurable: true,
    writable: true,
    enumerable: false,
  });
  try {
    const holeyGroups = new Array<string>(1);
    assert.equal(
      specFieldApplies(
        { groups: holeyGroups } as unknown as CategorySpecTemplate,
        'display',
        'size_inch'
      ),
      false
    );
  } finally {
    delete arrProto[0];
  }

  // Throwing getter on array slot fails closed.
  const throwingGroups: string[] = [];
  Object.defineProperty(throwingGroups, 0, {
    enumerable: true,
    get() {
      throw new Error('slot boom');
    },
  });
  assert.equal(
    specFieldApplies(
      { groups: throwingGroups } as unknown as CategorySpecTemplate,
      'display',
      'size_inch'
    ),
    false
  );

  // Proxy array with non-finite length fails closed.
  const badLenProxy = new Proxy([] as string[], {
    get(target, prop, receiver) {
      if (prop === 'length') return Number.NaN;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(
    specFieldApplies(
      { groups: badLenProxy } as unknown as CategorySpecTemplate,
      'display',
      'size_inch'
    ),
    false
  );
}

function testNonFiniteNumbersAndNegativeZero(): void {
  const watch = applyCategorySpecTemplate('smartwatches', {
    ram_gb: Number.NaN,
    storage_gb: Number.POSITIVE_INFINITY,
    screen_size_inch: -0,
    has_5g: true,
  });
  assert.equal(watch.ram_gb, null);
  assert.equal(watch.storage_gb, null);
  assert.equal(Object.is(watch.screen_size_inch, 0), true);
  assert.equal(watch.has_5g, false);

  const watchNegInf = applyCategorySpecTemplate('smartwatches', {
    ram_gb: -0,
    storage_gb: -0,
    screen_size_inch: Number.NEGATIVE_INFINITY,
  });
  assert.equal(Object.is(watchNegInf.ram_gb, 0), true);
  assert.equal(Object.is(watchNegInf.storage_gb, 0), true);
  assert.equal(watchNegInf.screen_size_inch, null);
}

function testNonPlainObjectsAndThrowingGetters(): void {
  class CustomProduct {
    ram_gb = 8;
    has_5g = true;
  }
  const instance = new CustomProduct();
  assert.equal(
    applyCategorySpecTemplate(
      'earbuds',
      instance as unknown as CategoryScopedSpecs
    ),
    instance
  );

  const date = new Date();
  assert.equal(
    applyCategorySpecTemplate(
      'earbuds',
      date as unknown as CategoryScopedSpecs
    ),
    date
  );
  const map = new Map();
  assert.equal(
    applyCategorySpecTemplate('earbuds', map as unknown as CategoryScopedSpecs),
    map
  );
  assert.equal(specFieldApplies(date as never, 'display', 'size_inch'), false);
  assert.equal(specFieldApplies(map as never, 'display', 'size_inch'), false);

  const hostileCoercion = {
    toString() {
      throw new Error('toString boom');
    },
    valueOf() {
      throw new Error('valueOf boom');
    },
  };
  const phoneTemplate = getCategorySpecTemplate('smartphones');
  assert.equal(
    getCategorySpecTemplate(hostileCoercion as never),
    phoneTemplate
  );
  assert.equal(
    specFieldApplies(phoneTemplate, hostileCoercion as never, 'chipset'),
    false
  );
  assert.equal(
    specFieldApplies(phoneTemplate, 'hardware', hostileCoercion as never),
    false
  );

  // Throwing getters on template fail closed.
  const throwingTemplateGroups = {
    get groups() {
      throw new Error('groups boom');
    },
  };
  assert.equal(
    specFieldApplies(throwingTemplateGroups as never, 'display', 'size_inch'),
    false
  );
  const throwingTemplateHidden = {
    groups: ['display'],
    get hiddenFields() {
      throw new Error('hiddenFields boom');
    },
  };
  assert.equal(
    specFieldApplies(throwingTemplateHidden as never, 'display', 'size_inch'),
    false
  );
  const throwingTemplateDisplayHidden = {
    groups: ['display'],
    hiddenFields: {},
    get displayHiddenFields() {
      throw new Error('displayHiddenFields boom');
    },
  };
  assert.equal(
    specFieldApplies(
      throwingTemplateDisplayHidden as never,
      'display',
      'size_inch'
    ),
    false
  );

  // Throwing getters on product, specifications, key_specs, and options do not crash.
  const throwingOptions = {
    get forStorage() {
      throw new Error('options boom');
    },
  };
  const throwingProduct: Record<string, unknown> = {
    has_5g: true,
    specifications: {
      cellular: {
        technology: 'LTE / 5G',
        get boom() {
          throw new Error('cellular boom');
        },
      },
      get badGroup() {
        throw new Error('spec boom');
      },
    },
    key_specs: {
      chip: 'S10',
      get badKey() {
        throw new Error('key_specs boom');
      },
    },
  };
  Object.defineProperty(throwingProduct, 'badTop', {
    enumerable: true,
    get() {
      throw new Error('top boom');
    },
  });
  const cleaned = applyCategorySpecTemplate(
    'smartwatches',
    throwingProduct as CategoryScopedSpecs,
    throwingOptions as never
  );
  assert.equal(cleaned.has_5g, false);
  assert.deepEqual(cleaned.specifications, {
    cellular: { technology: 'LTE' },
  });
  assert.deepEqual(cleaned.key_specs, { chip: 'S10' });
}

function testLoneUtf16Surrogates(): void {
  const phoneTemplate = getCategorySpecTemplate('smartphones');
  assert.equal(getCategorySpecTemplate('earbuds\ud800'), phoneTemplate);
  assert.equal(getCategorySpecTemplate('\udc00earbuds'), phoneTemplate);
  assert.equal(getCategorySpecTemplate('ear\ud83dbuds'), phoneTemplate);

  const watchTemplate = getCategorySpecTemplate('smartwatches');
  assert.equal(
    specFieldApplies(
      watchTemplate,
      'display\ud800' as SpecGroupKey,
      'size_inch'
    ),
    false
  );
  assert.equal(
    specFieldApplies(watchTemplate, 'display', 'size_\udc00inch'),
    false
  );

  // Free-text 5G stripping strips lone surrogates without emitting unpaired halves.
  const watchWithSurrogates = applyCategorySpecTemplate('smartwatches', {
    specifications: {
      cellular: {
        technology: 'LTE / 5G \ud800',
        data_speed: '\udc00 / 5G',
        sim_type: 'eSIM (5G \ud83d)',
      },
    },
  });
  assert.deepEqual(watchWithSurrogates.specifications, {
    cellular: {
      technology: 'LTE',
      sim_type: 'eSIM',
    },
  });
}

function run(): void {
  testFrozenTemplates();
  testValidAndNullPrototypeInputs();
  testObjectPrototypePollution();
  testUnsafeKeysDropped();
  testObjectPrototypeDescriptorPollution();
  testRevokedProxies();
  testSparseAndHostileArrays();
  testNonFiniteNumbersAndNegativeZero();
  testNonPlainObjectsAndThrowingGetters();
  testLoneUtf16Surrogates();
  console.log('spec-template.test.ts: all assertions passed');
}

run();
