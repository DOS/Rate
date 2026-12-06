import assert from 'node:assert/strict';
import {
  EXTENSION_EXTRACTOR_SOURCES,
  EXTENSION_MARKETPLACES,
  EXTENSION_MARKETPLACE_HOSTS,
  EXTENSION_OBSERVATION_LIMITS,
  EXTENSION_OBSERVATION_VERSION,
  EXTENSION_STOCK_STATES,
  isExtensionMarketplaceHost,
  parseExtensionObservationV1,
  type ExtensionObservationField,
  type ExtensionObservationV1,
} from '../rules/index.js';

const NOW_MS = Date.parse('2026-11-04T10:00:00Z');

function makeValidObservation(): ExtensionObservationV1 {
  return {
    schema_version: 1,
    marketplace: 'shopee',
    listing_url: 'https://shopee.vn/iphone-16-i.123.456',
    external_item_id: '456',
    external_shop_id: '123',
    sku_id: '789',
    variant_label: 'Black, 128GB',
    price_vnd: 19_990_000,
    list_price_vnd: 22_990_000,
    stock_state: 'in_stock',
    stock_qty: 12,
    observed_at: '2026-11-04T09:59:00Z',
    extractor: { source: 'json_ld', extension_version: '2.1.0' },
  };
}

function testFrozenConstants(): void {
  assert.equal(EXTENSION_OBSERVATION_VERSION, 1);
  assert.equal(Object.isFrozen(EXTENSION_OBSERVATION_LIMITS), true);
  assert.equal(Object.isFrozen(EXTENSION_MARKETPLACES), true);
  assert.equal(Object.isFrozen(EXTENSION_STOCK_STATES), true);
  assert.equal(Object.isFrozen(EXTENSION_EXTRACTOR_SOURCES), true);
  assert.equal(Object.isFrozen(EXTENSION_MARKETPLACE_HOSTS), true);
  for (const marketplace of EXTENSION_MARKETPLACES) {
    assert.equal(
      Object.isFrozen(EXTENSION_MARKETPLACE_HOSTS[marketplace]),
      true,
      `host list for ${marketplace} must be frozen`
    );
  }
}

function testValidAndNullPrototypeInputs(): void {
  const valid = makeValidObservation();
  const res = parseExtensionObservationV1(valid, NOW_MS);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.value, valid);
  }

  // Null-prototype plain records are accepted for both observation and extractor.
  const nullExtractor = Object.assign(Object.create(null), valid.extractor);
  const nullObs = Object.assign(Object.create(null), {
    ...valid,
    extractor: nullExtractor,
  });
  const nullRes = parseExtensionObservationV1(nullObs, NOW_MS);
  assert.equal(nullRes.ok, true);
  if (nullRes.ok) {
    assert.deepEqual(nullRes.value, valid);
  }

  // Negative zero stock_qty normalizes to +0.
  const negZeroRes = parseExtensionObservationV1(
    { ...valid, stock_qty: -0 },
    NOW_MS
  );
  assert.equal(negZeroRes.ok, true);
  if (negZeroRes.ok) {
    assert.equal(Object.is(negZeroRes.value.stock_qty, 0), true);
  }

  // Valid astral emoji code points are counted by code point, not UTF-16 units.
  const emoji120 = '😀'.repeat(EXTENSION_OBSERVATION_LIMITS.variantMax);
  assert.equal(emoji120.length, EXTENSION_OBSERVATION_LIMITS.variantMax * 2);
  assert.equal(
    parseExtensionObservationV1({ ...valid, variant_label: emoji120 }, NOW_MS)
      .ok,
    true
  );
  const emoji121 = '😀'.repeat(EXTENSION_OBSERVATION_LIMITS.variantMax + 1);
  assert.deepEqual(
    parseExtensionObservationV1({ ...valid, variant_label: emoji121 }, NOW_MS),
    { ok: false, field: 'variant_label' }
  );
}

function testObjectPrototypePollution(): void {
  const valid = makeValidObservation();
  const objProto = Object.prototype as Record<string, unknown>;
  const pollutedEntries: [string, unknown][] = [
    ['schema_version', 1],
    ['marketplace', 'shopee'],
    ['listing_url', 'https://shopee.vn/iphone-16-i.123.456'],
    ['external_item_id', '456'],
    ['external_shop_id', '123'],
    ['sku_id', '789'],
    ['variant_label', 'Black, 128GB'],
    ['price_vnd', 19_990_000],
    ['list_price_vnd', 22_990_000],
    ['stock_state', 'in_stock'],
    ['stock_qty', 12],
    ['observed_at', '2026-11-04T09:59:00Z'],
    ['extractor', { source: 'json_ld', extension_version: '2.1.0' }],
    ['source', 'json_ld'],
    ['extension_version', '2.1.0'],
    ['evilmarket', ['evil.com']],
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
    // Empty object must not inherit polluted observation fields.
    assert.deepEqual(parseExtensionObservationV1({}, NOW_MS), {
      ok: false,
      field: 'schema_version',
    });

    // Empty extractor must not inherit polluted source/extension_version.
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, extractor: {} }, NOW_MS),
      { ok: false, field: 'extractor.source' }
    );

    // Polluted marketplace key on Object.prototype must not pass host check.
    assert.equal(
      isExtensionMarketplaceHost('evilmarket' as never, 'evil.com'),
      false
    );
    assert.deepEqual(
      parseExtensionObservationV1(
        {
          ...valid,
          marketplace: 'evilmarket',
          listing_url: 'https://evil.com/item',
        },
        NOW_MS
      ),
      { ok: false, field: 'marketplace' }
    );
  } finally {
    for (const [key] of pollutedEntries) {
      delete objProto[key];
    }
  }

  // Polluting Object.prototype with get/set descriptors must not break parsing or host checks.
  const defineNullDesc = (value: unknown): PropertyDescriptor => {
    const desc = Object.create(null) as PropertyDescriptor;
    desc.value = value;
    desc.configurable = true;
    desc.writable = true;
    desc.enumerable = false;
    return desc;
  };
  try {
    Object.defineProperty(
      objProto,
      'get',
      defineNullDesc(() => 'polluted')
    );
    Object.defineProperty(
      objProto,
      'set',
      defineNullDesc(() => undefined)
    );
    assert.equal(parseExtensionObservationV1(valid, NOW_MS).ok, true);
    assert.equal(isExtensionMarketplaceHost('shopee', 'shopee.vn'), true);
  } finally {
    delete objProto.get;
    delete objProto.set;
  }

  // Own enumerable unsafe keys on observation or extractor must be rejected.
  for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
    const obsWithUnsafe: Record<string, unknown> = { ...valid };
    Object.defineProperty(obsWithUnsafe, unsafeKey, {
      value: 'x',
      enumerable: true,
      configurable: true,
    });
    assert.deepEqual(parseExtensionObservationV1(obsWithUnsafe, NOW_MS), {
      ok: false,
      field: 'observation',
    });

    const extWithUnsafe: Record<string, unknown> = { ...valid.extractor };
    Object.defineProperty(extWithUnsafe, unsafeKey, {
      value: 'x',
      enumerable: true,
      configurable: true,
    });
    assert.deepEqual(
      parseExtensionObservationV1(
        { ...valid, extractor: extWithUnsafe },
        NOW_MS
      ),
      { ok: false, field: 'extractor' }
    );
  }
}

function testRevokedAndHostileProxies(): void {
  const valid = makeValidObservation();
  const revokedObj = Proxy.revocable({}, {});
  revokedObj.revoke();
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();

  assert.deepEqual(parseExtensionObservationV1(revokedObj.proxy, NOW_MS), {
    ok: false,
    field: 'observation',
  });
  assert.deepEqual(parseExtensionObservationV1(revokedArr.proxy, NOW_MS), {
    ok: false,
    field: 'observation',
  });
  assert.deepEqual(
    parseExtensionObservationV1(
      { ...valid, extractor: revokedObj.proxy },
      NOW_MS
    ),
    { ok: false, field: 'extractor' }
  );
  assert.deepEqual(
    parseExtensionObservationV1(
      { ...valid, extractor: revokedArr.proxy },
      NOW_MS
    ),
    { ok: false, field: 'extractor' }
  );
  assert.equal(
    isExtensionMarketplaceHost(revokedObj.proxy as never, 'shopee.vn'),
    false
  );
  assert.equal(
    isExtensionMarketplaceHost('shopee', revokedArr.proxy as never),
    false
  );

  // Proxy throwing in getPrototypeOf trap.
  const throwingProtoProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('boom:getPrototypeOf');
      },
    }
  );
  assert.deepEqual(parseExtensionObservationV1(throwingProtoProxy, NOW_MS), {
    ok: false,
    field: 'observation',
  });

  // Proxy throwing in ownKeys trap.
  const throwingKeysProxy = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('boom:ownKeys');
      },
    }
  );
  assert.deepEqual(parseExtensionObservationV1(throwingKeysProxy, NOW_MS), {
    ok: false,
    field: 'observation',
  });
  assert.deepEqual(
    parseExtensionObservationV1(
      { ...valid, extractor: throwingKeysProxy },
      NOW_MS
    ),
    { ok: false, field: 'extractor' }
  );

  // Proxy throwing in getOwnPropertyDescriptor trap.
  const throwingDescProxy = new Proxy(
    { ...valid },
    {
      getOwnPropertyDescriptor() {
        throw new Error('boom:getOwnPropertyDescriptor');
      },
    }
  );
  assert.deepEqual(parseExtensionObservationV1(throwingDescProxy, NOW_MS), {
    ok: false,
    field: 'observation',
  });
}

function testSparseArraysAndArrayPrototypePollution(): void {
  const valid = makeValidObservation();
  const hugeSparse = new Array<unknown>(1_000_000_000);

  assert.deepEqual(parseExtensionObservationV1(hugeSparse, NOW_MS), {
    ok: false,
    field: 'observation',
  });
  assert.deepEqual(
    parseExtensionObservationV1({ ...valid, extractor: hugeSparse }, NOW_MS),
    { ok: false, field: 'extractor' }
  );
  assert.equal(
    isExtensionMarketplaceHost(hugeSparse as never, 'shopee.vn'),
    false
  );
  assert.equal(
    isExtensionMarketplaceHost('shopee', hugeSparse as never),
    false
  );

  const arrProto = Array.prototype as unknown as Record<string, unknown>;
  Object.defineProperty(arrProto, '0', {
    value: 'shopee.vn',
    configurable: true,
    writable: true,
    enumerable: false,
  });
  Object.defineProperty(arrProto, '1', {
    get() {
      throw new Error('Array.prototype getter should not be invoked');
    },
    set() {
      throw new Error('Array.prototype setter should not be invoked');
    },
    configurable: true,
    enumerable: false,
  });

  try {
    assert.equal(parseExtensionObservationV1(valid, NOW_MS).ok, true);
    assert.equal(isExtensionMarketplaceHost('shopee', 'shopee.vn'), true);
    assert.equal(isExtensionMarketplaceHost('lazada', 'www.lazada.vn'), true);
    assert.deepEqual(parseExtensionObservationV1(hugeSparse, NOW_MS), {
      ok: false,
      field: 'observation',
    });
  } finally {
    delete arrProto['0'];
    delete arrProto['1'];
  }
}

function testNonFiniteNumbersAndNonPlainObjects(): void {
  const valid = makeValidObservation();

  // Non-finite nowMs must fail closed on observed_at instead of bypassing window checks.
  for (const badNow of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '2026-11-04T10:00:00Z' as unknown as number,
    null as unknown as number,
  ]) {
    assert.deepEqual(parseExtensionObservationV1(valid, badNow), {
      ok: false,
      field: 'observed_at',
    });
  }

  // Non-finite numbers in numeric fields.
  for (const badNum of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, schema_version: badNum }, NOW_MS),
      { ok: false, field: 'schema_version' }
    );
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, price_vnd: badNum }, NOW_MS),
      { ok: false, field: 'price_vnd' }
    );
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, list_price_vnd: badNum }, NOW_MS),
      { ok: false, field: 'list_price_vnd' }
    );
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, stock_qty: badNum }, NOW_MS),
      { ok: false, field: 'stock_qty' }
    );
  }

  // Non-plain objects must be rejected for observation and extractor.
  class CustomObs {
    schema_version = 1;
  }
  const inheritedObs = Object.create(valid);
  const inheritedExt = Object.create(valid.extractor);
  for (const nonPlain of [
    new Date(),
    new Map(),
    new Set(),
    /shopee/,
    new CustomObs(),
    inheritedObs,
  ]) {
    assert.deepEqual(parseExtensionObservationV1(nonPlain, NOW_MS), {
      ok: false,
      field: 'observation',
    });
  }
  for (const nonPlainExt of [
    new Date(),
    new Map(),
    new Set(),
    /json_ld/,
    new CustomObs(),
    inheritedExt,
  ]) {
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, extractor: nonPlainExt }, NOW_MS),
      { ok: false, field: 'extractor' }
    );
  }
}

function testThrowingGettersAndHostileCoercion(): void {
  const valid = makeValidObservation();

  const topFields: (keyof ExtensionObservationV1)[] = [
    'schema_version',
    'marketplace',
    'listing_url',
    'external_item_id',
    'external_shop_id',
    'sku_id',
    'variant_label',
    'price_vnd',
    'list_price_vnd',
    'stock_state',
    'stock_qty',
    'observed_at',
    'extractor',
  ];

  for (const field of topFields) {
    const hostile: Record<string, unknown> = { ...valid };
    Object.defineProperty(hostile, field, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`boom:${field}`);
      },
    });
    assert.deepEqual(parseExtensionObservationV1(hostile, NOW_MS), {
      ok: false,
      field,
    });
  }

  const extractorFields: Array<
    ['source' | 'extension_version', ExtensionObservationField]
  > = [
    ['source', 'extractor.source'],
    ['extension_version', 'extractor.extension_version'],
  ];
  for (const [key, expectedField] of extractorFields) {
    const hostileExt: Record<string, unknown> = { ...valid.extractor };
    Object.defineProperty(hostileExt, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`boom:${key}`);
      },
    });
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, extractor: hostileExt }, NOW_MS),
      { ok: false, field: expectedField }
    );
  }

  const throwingCoercible = {
    toString() {
      throw new Error('boom:toString');
    },
    valueOf() {
      throw new Error('boom:valueOf');
    },
  };
  assert.equal(
    isExtensionMarketplaceHost(throwingCoercible as never, 'shopee.vn'),
    false
  );
  assert.equal(
    isExtensionMarketplaceHost('shopee', throwingCoercible as never),
    false
  );
  assert.deepEqual(
    parseExtensionObservationV1(
      { ...valid, listing_url: throwingCoercible },
      NOW_MS
    ),
    { ok: false, field: 'listing_url' }
  );
  assert.deepEqual(
    parseExtensionObservationV1(
      { ...valid, price_vnd: throwingCoercible },
      NOW_MS
    ),
    { ok: false, field: 'price_vnd' }
  );
  assert.deepEqual(
    parseExtensionObservationV1(
      { ...valid, observed_at: throwingCoercible },
      NOW_MS
    ),
    { ok: false, field: 'observed_at' }
  );
}

function testLoneSurrogatesAndOversizedStrings(): void {
  const valid = makeValidObservation();
  const loneSamples = ['\uD800', '\uDC00', '\uDC00\uD800', 'a\uD800b'];

  for (const bad of loneSamples) {
    assert.deepEqual(
      parseExtensionObservationV1(
        { ...valid, listing_url: `https://shopee.vn/item-${bad}` },
        NOW_MS
      ),
      { ok: false, field: 'listing_url' }
    );
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, variant_label: bad }, NOW_MS),
      { ok: false, field: 'variant_label' }
    );
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, external_item_id: bad }, NOW_MS),
      { ok: false, field: 'external_item_id' }
    );
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, external_shop_id: bad }, NOW_MS),
      { ok: false, field: 'external_shop_id' }
    );
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, sku_id: bad }, NOW_MS),
      { ok: false, field: 'sku_id' }
    );
    assert.deepEqual(
      parseExtensionObservationV1({ ...valid, observed_at: bad }, NOW_MS),
      { ok: false, field: 'observed_at' }
    );
    assert.deepEqual(
      parseExtensionObservationV1(
        { ...valid, extractor: { ...valid.extractor, extension_version: bad } },
        NOW_MS
      ),
      { ok: false, field: 'extractor.extension_version' }
    );
    assert.equal(
      isExtensionMarketplaceHost('shopee', `shopee.vn${bad}`),
      false
    );
    assert.equal(isExtensionMarketplaceHost(bad as never, 'shopee.vn'), false);
  }

  // Oversized strings fail closed quickly.
  assert.deepEqual(
    parseExtensionObservationV1(
      { ...valid, listing_url: `https://shopee.vn/${'a'.repeat(50_000)}` },
      NOW_MS
    ),
    { ok: false, field: 'listing_url' }
  );
  assert.deepEqual(
    parseExtensionObservationV1(
      { ...valid, variant_label: 'a'.repeat(50_000) },
      NOW_MS
    ),
    { ok: false, field: 'variant_label' }
  );
  assert.equal(
    isExtensionMarketplaceHost('lazada', `${'a'.repeat(300)}.lazada.vn`),
    false
  );
}

testFrozenConstants();
testValidAndNullPrototypeInputs();
testObjectPrototypePollution();
testRevokedAndHostileProxies();
testSparseArraysAndArrayPrototypePollution();
testNonFiniteNumbersAndNonPlainObjects();
testThrowingGettersAndHostileCoercion();
testLoneSurrogatesAndOversizedStrings();
console.warn('shared-data extension-observation tests passed');
