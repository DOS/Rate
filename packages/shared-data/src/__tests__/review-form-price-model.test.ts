import assert from 'node:assert/strict';
import {
  EARBUDS_TITLE_REGEX,
  ITEM_KEY_PATTERN,
  MAX_MODEL_KEY_LENGTH,
  MINIMUM_APPLIANCE_PRICE_FLOOR_VND,
  MINIMUM_DEVICE_PRICE_FLOOR_VND,
  MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  MINIMUM_RETAIL_CONSUMABLE_PRICE_FLOOR_VND,
  MODEL_KEY_PATTERN,
  RESERVED_EXPLICIT_VARIANT_KEYS,
  SIZED_VARIANT_KEY_PATTERN,
  VARIANT_KEY_PATTERN,
  WEB_SAFE_VARIANT_KEY_PATTERN,
  comparablePoint,
  composeModelKey,
  hasContent,
  isEvasiveCon,
  isExplicitServiceModelKey,
  isItemKey,
  isModelKey,
  isSizedVariantKey,
  isVariantKey,
  isWebSafeVariantKey,
  minimumListingPriceVnd,
  splitModelKey,
  storedPoint,
  validateReviewText,
  type MinimumListingPriceOptions,
  type ReviewText,
} from '../rules/index.js';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeHostileObject(): Record<string, unknown> {
  return {
    toString(): string {
      throw new Error('hostile toString');
    },
    valueOf(): number {
      throw new Error('hostile valueOf');
    },
    toJSON(): string {
      throw new Error('hostile toJSON');
    },
  };
}

function makeValidReview(): ReviewText {
  return {
    verdict: 'Pin dung on dinh, man hinh dep va cam nam thoai mai ca ngay.',
    pros: ['Pin dung lau ca ngay', 'Man hinh sang ro ngoai troi'],
    cons: ['Sac hoi cham so voi doi thu'],
  };
}

function testReviewFormPrototypeAndProxyGuards(): void {
  const valid = makeValidReview();
  assert.deepEqual(validateReviewText(valid), []);

  // Null-prototype plain record is accepted.
  const nullReview = Object.assign(Object.create(null), valid) as ReviewText;
  assert.deepEqual(validateReviewText(nullReview), []);

  // Object.prototype pollution must not leak into empty review objects.
  const objProto = Object.prototype as Record<string, unknown>;
  const pollutedKeys: [string, unknown][] = [
    ['verdict', valid.verdict],
    ['pros', valid.pros],
    ['cons', valid.cons],
  ];
  for (const [k, v] of pollutedKeys) {
    Object.defineProperty(objProto, k, {
      value: v,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  try {
    assert.deepEqual(validateReviewText({} as ReviewText), [
      { kind: 'verdict_length', length: 0 },
      { kind: 'points_count', list: 'pros', count: 0 },
      { kind: 'points_count', list: 'cons', count: 0 },
    ]);
  } finally {
    for (const [k] of pollutedKeys) {
      delete objProto[k];
    }
  }

  // Object.prototype.get / set pollution must not break internal array writes.
  const getDesc = Object.create(null) as PropertyDescriptor;
  getDesc.value = () => 'polluted';
  getDesc.configurable = true;
  getDesc.writable = true;
  const setDesc = Object.create(null) as PropertyDescriptor;
  setDesc.value = () => {
    throw new Error('polluted descriptor setter');
  };
  setDesc.configurable = true;
  setDesc.writable = true;
  Object.defineProperty(objProto, 'get', getDesc);
  Object.defineProperty(objProto, 'set', setDesc);
  try {
    assert.deepEqual(validateReviewText(valid), []);
    assert.equal(
      validateReviewText({ verdict: 'Ngan', pros: [], cons: [] }).length,
      3
    );
  } finally {
    delete objProto.get;
    delete objProto.set;
  }

  // Array.prototype pollution and huge sparse arrays.
  const arrProto = Array.prototype as unknown as Record<number, unknown>;
  Object.defineProperty(arrProto, 0, {
    value: 'Pin trau lam luon',
    configurable: true,
    writable: true,
  });
  try {
    const sparse = new Array<string>(1_000_000);
    const start = Date.now();
    const issues = validateReviewText({
      verdict: valid.verdict,
      pros: sparse,
      cons: sparse,
    });
    assert.ok(Date.now() - start < 1000, 'huge sparse array must be O(1)');
    assert.deepEqual(issues, [
      { kind: 'points_count', list: 'pros', count: 0 },
      { kind: 'points_count', list: 'cons', count: 0 },
    ]);
  } finally {
    delete arrProto[0];
  }

  // Revoked proxies, non-plain objects, throwing getters, and hostile values.
  const revokedObj = makeRevokedProxy({ ...valid });
  const revokedArr = makeRevokedProxy(['Pin dung lau']);
  assert.deepEqual(validateReviewText(revokedObj), [
    { kind: 'verdict_length', length: 0 },
    { kind: 'points_count', list: 'pros', count: 0 },
    { kind: 'points_count', list: 'cons', count: 0 },
  ]);
  assert.deepEqual(
    validateReviewText({
      verdict: valid.verdict,
      pros: revokedArr,
      cons: revokedArr,
    }),
    [
      { kind: 'points_count', list: 'pros', count: 0 },
      { kind: 'points_count', list: 'cons', count: 0 },
    ]
  );

  for (const nonPlain of [
    new Date(),
    new Map(),
    new Set(),
    /regex/,
    ['a'],
    42,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Symbol('review'),
  ]) {
    assert.deepEqual(validateReviewText(nonPlain as unknown as ReviewText), [
      { kind: 'verdict_length', length: 0 },
      { kind: 'points_count', list: 'pros', count: 0 },
      { kind: 'points_count', list: 'cons', count: 0 },
    ]);
  }

  // Throwing getters on review properties and array slots.
  const throwingReview = {} as ReviewText;
  Object.defineProperty(throwingReview, 'verdict', {
    get() {
      throw new Error('verdict getter boom');
    },
    enumerable: true,
  });
  Object.defineProperty(throwingReview, 'pros', {
    get() {
      throw new Error('pros getter boom');
    },
    enumerable: true,
  });
  Object.defineProperty(throwingReview, 'cons', {
    get() {
      throw new Error('cons getter boom');
    },
    enumerable: true,
  });
  assert.deepEqual(validateReviewText(throwingReview), [
    { kind: 'verdict_length', length: 0 },
    { kind: 'points_count', list: 'pros', count: 0 },
    { kind: 'points_count', list: 'cons', count: 0 },
  ]);

  const throwingSlotPros: string[] = ['Pin dung lau ca ngay'];
  Object.defineProperty(throwingSlotPros, 1, {
    get() {
      throw new Error('slot getter boom');
    },
    enumerable: true,
    configurable: true,
  });
  assert.deepEqual(
    validateReviewText({
      verdict: valid.verdict,
      pros: throwingSlotPros,
      cons: valid.cons,
    }),
    [{ kind: 'point_length', list: 'pros', index: 1 }]
  );

  // Hostile non-string text values never throw in text helpers.
  for (const bad of [
    null,
    undefined,
    123,
    Number.NaN,
    Symbol('x'),
    Object.create(null),
    makeHostileObject(),
    makeRevokedProxy({}),
  ]) {
    assert.equal(comparablePoint(bad as unknown as string), '');
    assert.equal(storedPoint(bad as unknown as string), '');
    assert.equal(hasContent(bad as unknown as string), false);
    assert.equal(isEvasiveCon(bad as unknown as string), true);
  }

  // Lone UTF-16 surrogates are stripped while valid astral emoji stay intact.
  assert.equal(storedPoint('Pin \ud83d tot \ude00'), 'Pin  tot');
  assert.equal(comparablePoint('Pin \ud800 tot \udc00'), 'pin tot');
  assert.equal(storedPoint('Pin tot 😀'), 'Pin tot 😀');
  assert.equal(hasContent('\ud800\ud800\ud800'), false);
}

function testListingPriceFloorGuards(): void {
  // Exported RegExp keeps writable lastIndex (Zod v4 compat), while internal matching stays isolated.
  EARBUDS_TITLE_REGEX.lastIndex = 0;

  // Baseline valid behavior.
  assert.equal(
    minimumListingPriceVnd(['iPhone 16 Pro Max']),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(['Samsung Galaxy Buds3 Pro']),
    MINIMUM_EARBUDS_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(['Sony WH-1000XM5 tai nghe']),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(['Xiaomi Purifier'], {
      categorySlug: 'air-purifiers',
    }),
    MINIMUM_APPLIANCE_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(['Serum'], { categorySlug: 'cosmetics' }),
    MINIMUM_RETAIL_CONSUMABLE_PRICE_FLOOR_VND
  );
  assert.equal(minimumListingPriceVnd(['Savings'], { currency: 'pct' }), 0);

  // Null-prototype options record works identically.
  const nullOpts = Object.assign(Object.create(null), {
    categorySlug: 'earbuds',
  }) as MinimumListingPriceOptions;
  assert.equal(
    minimumListingPriceVnd(['Unknown title'], nullOpts),
    MINIMUM_EARBUDS_PRICE_FLOOR_VND
  );

  // Object.prototype pollution must not leak into options.
  const objProto = Object.prototype as Record<string, unknown>;
  const pollutedOpts: [string, unknown][] = [
    ['entityType', 'service'],
    ['currency', 'PCT'],
    ['categorySlug', 'services'],
  ];
  for (const [k, v] of pollutedOpts) {
    Object.defineProperty(objProto, k, {
      value: v,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  try {
    assert.equal(
      minimumListingPriceVnd(['iPhone 16 Pro Max'], {}),
      MINIMUM_DEVICE_PRICE_FLOOR_VND
    );
  } finally {
    for (const [k] of pollutedOpts) {
      delete objProto[k];
    }
  }

  // Object.prototype.get / set pollution must not break joinOwnTexts.
  const floorGetDesc = Object.create(null) as PropertyDescriptor;
  floorGetDesc.value = () => 'polluted';
  floorGetDesc.configurable = true;
  floorGetDesc.writable = true;
  const floorSetDesc = Object.create(null) as PropertyDescriptor;
  floorSetDesc.value = () => {
    throw new Error('polluted descriptor setter');
  };
  floorSetDesc.configurable = true;
  floorSetDesc.writable = true;
  Object.defineProperty(objProto, 'get', floorGetDesc);
  Object.defineProperty(objProto, 'set', floorSetDesc);
  try {
    assert.equal(
      minimumListingPriceVnd(['Apple AirPods Pro 2']),
      MINIMUM_EARBUDS_PRICE_FLOOR_VND
    );
  } finally {
    delete objProto.get;
    delete objProto.set;
  }

  // Array.prototype pollution and huge sparse arrays.
  const arrProto = Array.prototype as unknown as Record<number, unknown>;
  Object.defineProperty(arrProto, 0, {
    value: 'Galaxy Buds3 Pro',
    configurable: true,
    writable: true,
  });
  try {
    const sparse = new Array<string>(1_000_000);
    const start = Date.now();
    const floor = minimumListingPriceVnd(sparse);
    assert.ok(Date.now() - start < 1000, 'huge sparse array must be O(1)');
    assert.equal(floor, MINIMUM_DEVICE_PRICE_FLOOR_VND);
  } finally {
    delete arrProto[0];
  }

  // Revoked proxies, throwing getters, non-plain options, hostile texts.
  const revokedTexts = makeRevokedProxy(['Galaxy Buds3']);
  const revokedOpts = makeRevokedProxy({ entityType: 'service' as const });
  assert.equal(
    minimumListingPriceVnd(revokedTexts),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(['iPhone 16'], revokedOpts),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );

  const throwingOpts = {} as MinimumListingPriceOptions;
  for (const key of ['entityType', 'currency', 'categorySlug'] as const) {
    Object.defineProperty(throwingOpts, key, {
      get() {
        throw new Error(`${key} getter boom`);
      },
      enumerable: true,
    });
  }
  assert.equal(
    minimumListingPriceVnd(['iPhone 16'], throwingOpts),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );

  // Non-string option fields and non-plain option containers must not throw.
  assert.equal(
    minimumListingPriceVnd(['iPhone 16'], {
      categorySlug: 123 as unknown as string,
      currency: makeHostileObject() as unknown as string,
      entityType: Symbol('service') as unknown as 'service',
    }),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  for (const badOpts of [
    new Date(),
    new Map(),
    ['service'],
    'service',
    42,
    Number.NaN,
  ]) {
    assert.equal(
      minimumListingPriceVnd(
        ['iPhone 16'],
        badOpts as unknown as MinimumListingPriceOptions
      ),
      MINIMUM_DEVICE_PRICE_FLOOR_VND
    );
  }

  // Hostile texts array entries (throwing slot, Symbol, null-proto, hostile toString).
  const hostileTexts: unknown[] = [
    null,
    undefined,
    123,
    Symbol('buds'),
    Object.create(null),
    makeHostileObject(),
    'Apple AirPods Pro 2',
  ];
  Object.defineProperty(hostileTexts, 7, {
    get() {
      throw new Error('text slot boom');
    },
    enumerable: true,
    configurable: true,
  });
  assert.equal(
    minimumListingPriceVnd(hostileTexts as unknown as string[]),
    MINIMUM_EARBUDS_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(null as unknown as string[]),
    MINIMUM_DEVICE_PRICE_FLOOR_VND
  );

  // Lone UTF-16 surrogates in categorySlug, currency, and texts.
  assert.equal(
    minimumListingPriceVnd(['iPhone 16'], { categorySlug: '\ud800earbuds' }),
    MINIMUM_EARBUDS_PRICE_FLOOR_VND
  );
  assert.equal(
    minimumListingPriceVnd(['iPhone 16'], { currency: 'p\udc00ct' }),
    0
  );
  assert.equal(
    minimumListingPriceVnd(['Apple Air\ud800Pods Pro 2']),
    MINIMUM_EARBUDS_PRICE_FLOOR_VND
  );
}

function testModelKeyGuards(): void {
  // Exported reserved set is frozen; exported RegExps stay Zod v4 compatible (writable lastIndex).
  assert.equal(Object.isFrozen(RESERVED_EXPLICIT_VARIANT_KEYS), true);
  ITEM_KEY_PATTERN.lastIndex = 0;
  VARIANT_KEY_PATTERN.lastIndex = 0;
  MODEL_KEY_PATTERN.lastIndex = 0;
  SIZED_VARIANT_KEY_PATTERN.lastIndex = 0;
  WEB_SAFE_VARIANT_KEY_PATTERN.lastIndex = 0;

  // Valid keys preserve exact behavior.
  assert.equal(isItemKey('apple:iphone-16-pro'), true);
  assert.equal(isVariantKey('256gb'), true);
  assert.equal(isModelKey('apple:iphone-16-pro:256gb'), true);
  assert.equal(isSizedVariantKey('256gb'), true);
  assert.equal(isSizedVariantKey('2tb'), true);
  assert.equal(isWebSafeVariantKey('cloud-16gb'), true);
  assert.equal(
    isExplicitServiceModelKey('hostvn:vps-hosting:cloud-16gb'),
    true
  );
  assert.deepEqual(splitModelKey('apple:iphone-16-pro:256gb'), {
    itemKey: 'apple:iphone-16-pro',
    variantKey: '256gb',
  });
  assert.equal(
    composeModelKey('apple:iphone-16-pro', '256gb'),
    'apple:iphone-16-pro:256gb'
  );

  // Prototype-polluting keys must be rejected in every segment.
  for (const unsafe of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(isItemKey(`${unsafe}:model`), false, `brand ${unsafe}`);
    assert.equal(isItemKey(`apple:${unsafe}`), false, `model ${unsafe}`);
    assert.equal(isVariantKey(unsafe), false, `variant ${unsafe}`);
    assert.equal(isWebSafeVariantKey(unsafe), false, `web-safe ${unsafe}`);
    assert.equal(
      isModelKey(`${unsafe}:model:256gb`),
      false,
      `model_key brand ${unsafe}`
    );
    assert.equal(
      isModelKey(`apple:${unsafe}:256gb`),
      false,
      `model_key model ${unsafe}`
    );
    assert.equal(
      isModelKey(`apple:model:${unsafe}`),
      false,
      `model_key variant ${unsafe}`
    );
    assert.equal(
      isExplicitServiceModelKey(`apple:model:${unsafe}`),
      false,
      `explicit ${unsafe}`
    );
    assert.equal(splitModelKey(`apple:model:${unsafe}`), null);
    assert.throws(
      () => composeModelKey(`${unsafe}:model`, '256gb'),
      RangeError
    );
    assert.throws(() => composeModelKey('apple:model', unsafe), RangeError);
  }

  // Oversized sized-variant keys are bounded by MAX_MODEL_KEY_LENGTH.
  assert.equal(
    isSizedVariantKey(`${'1'.repeat(MAX_MODEL_KEY_LENGTH)}gb`),
    false
  );

  // Lone UTF-16 surrogates are rejected.
  assert.equal(isItemKey('apple:iphone\ud800'), false);
  assert.equal(isVariantKey('256gb\udc00'), false);
  assert.equal(isModelKey('apple:iphone:256gb\ud800'), false);
  assert.equal(splitModelKey('apple:iphone:256gb\ud800'), null);

  // Hostile non-string inputs never throw unexpected errors; composeModelKey always throws RangeError.
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const hostileValues: unknown[] = [
    null,
    undefined,
    42,
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    123n,
    Symbol('key'),
    Object.create(null),
    circular,
    makeHostileObject(),
    makeRevokedProxy({}),
  ];

  for (const bad of hostileValues) {
    assert.equal(isItemKey(bad), false);
    assert.equal(isVariantKey(bad), false);
    assert.equal(isModelKey(bad), false);
    assert.equal(isSizedVariantKey(bad), false);
    assert.equal(isWebSafeVariantKey(bad), false);
    assert.equal(isExplicitServiceModelKey(bad), false);
    assert.equal(splitModelKey(bad as unknown as string), null);
    assert.throws(
      () => composeModelKey(bad as unknown as string, '256gb'),
      RangeError
    );
    assert.throws(
      () => composeModelKey('apple:iphone-16', bad as unknown as string),
      RangeError
    );
  }
}

testReviewFormPrototypeAndProxyGuards();
testListingPriceFloorGuards();
testModelKeyGuards();
console.log('review-form-price-model tests passed');
