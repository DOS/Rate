import assert from 'node:assert/strict';
import {
  BANK_BRANCH_RATING_CRITERIA_CATEGORIES,
  BANK_RATING_CRITERIA_CATEGORIES,
  CHAIN_RATING_CRITERIA_CATEGORIES,
  HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES,
  MAX_SKIPPED_CRITERIA,
  RATING_CRITERIA_ALL_CATEGORIES,
  RATING_CRITERIA_CATEGORIES,
  RATING_CRITERIA_V7_VERSION,
  RATING_CRITERIA_V8_VERSION,
  RATING_CRITERIA_VERSION,
  RATING_CRITERION_KEYS,
  RATING_DEVICE_CATEGORIES,
  RATING_USE_CASE_PRESET_IDS,
  REAL_ESTATE_RATING_CRITERIA_CATEGORIES,
  TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES,
  V3_RATING_CRITERIA_CATEGORIES,
  V4_RATING_CRITERIA_CATEGORIES,
  V5_RATING_CRITERIA_CATEGORIES,
  V6_RATING_CRITERIA_CATEGORIES,
  V7_RATING_CRITERIA_CATEGORIES,
  V8_RATING_CRITERIA_CATEGORIES,
  getRatingCriteria,
  getRatingCriteriaVersion,
  getRatingCriteriaVersions,
  getRatingCriterionLabel,
  getRatingUseCasePresetLabel,
  getRatingUseCasePresets,
  hasRatingCriteria,
  isRatingCriterionKey,
  isUseCasePresetId,
  mapLegacyCriteriaRatings,
  validateCriteriaRatings,
  weightedReviewStar,
  type CriteriaRatings,
  type RatingCriterion,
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

function makeValidSmartphoneRatings(): CriteriaRatings {
  return {
    camera: 4.5,
    battery: 4,
    display: 4.5,
    performance: 5,
    design: 4,
    software: 4,
    value: 5,
  };
}

function testValidLookupsAndScoring(): void {
  assert.equal(hasRatingCriteria('smartphones'), true);
  assert.equal(hasRatingCriteria('earbuds'), true);
  assert.equal(hasRatingCriteria('real-estate-projects'), true);
  assert.equal(hasRatingCriteria('unknown-cat'), false);
  assert.equal(hasRatingCriteria(' SmartPhones '), false);
  assert.equal(hasRatingCriteria(null), false);
  assert.equal(hasRatingCriteria(undefined), false);

  assert.equal(
    getRatingCriteriaVersion('smartphones'),
    RATING_CRITERIA_V7_VERSION
  );
  assert.equal(
    getRatingCriteriaVersion('  SMARTPHONES\u0000 '),
    RATING_CRITERIA_V7_VERSION
  );
  assert.equal(
    getRatingCriteriaVersion('air-conditioners'),
    RATING_CRITERIA_V8_VERSION
  );
  assert.equal(
    getRatingCriteriaVersion('smartwatches'),
    RATING_CRITERIA_VERSION
  );
  assert.equal(getRatingCriteriaVersion(null), RATING_CRITERIA_VERSION);

  assert.deepEqual(getRatingCriteriaVersions('smartphones'), [1, 7]);
  assert.deepEqual(getRatingCriteriaVersions('air-conditioners'), [2, 8]);
  assert.deepEqual(getRatingCriteriaVersions('smartwatches'), [1]);
  assert.deepEqual(getRatingCriteriaVersions('unknown-cat'), []);

  const phoneV7 = getRatingCriteria('smartphones');
  const phoneV1 = getRatingCriteria('smartphones', 1);
  assert.notEqual(phoneV7, phoneV1);
  assert.equal(getRatingCriteria('unknown-cat'), phoneV7);
  assert.equal(getRatingCriteria('smartphones', 99), phoneV7);
  assert.equal(getRatingCriteria('smartphones', NaN), phoneV7);
  assert.equal(getRatingCriteria('smartphones', Infinity), phoneV7);
  assert.equal(getRatingCriteria('smartphones', -Infinity), phoneV7);
  assert.equal(getRatingCriteria('smartphones', -0), phoneV7);
  assert.equal(getRatingCriteria('smartphones', 1.5), phoneV7);

  assert.equal(isRatingCriterionKey('camera'), true);
  assert.equal(isRatingCriterionKey('value'), true);
  assert.equal(isRatingCriterionKey('__proto__'), false);
  assert.equal(isRatingCriterionKey('toString'), false);

  assert.equal(isUseCasePresetId('default'), true);
  assert.equal(isUseCasePresetId('gaming'), true);
  assert.equal(isUseCasePresetId('__proto__'), false);
  assert.equal(isUseCasePresetId('constructor'), false);

  const valid = makeValidSmartphoneRatings();
  assert.deepEqual(validateCriteriaRatings('smartphones', valid), []);
  const nullProto = Object.assign(
    Object.create(null),
    valid
  ) as CriteriaRatings;
  assert.deepEqual(validateCriteriaRatings('smartphones', nullProto), []);

  const star = weightedReviewStar('smartphones', valid);
  assert.equal(typeof star, 'number');
  assert.ok(star !== null && star >= 4 && star <= 5);
  assert.equal(weightedReviewStar('smartphones', nullProto), star);

  const mapped = mapLegacyCriteriaRatings(' Earbuds ', {
    screen: 4.2,
    camera: 3.8,
    battery: 4.5,
    value: 5,
    performance: 5,
  });
  assert.deepEqual(mapped, {
    sound: 4.2,
    anc: 3.8,
    battery: 4.5,
    value: 5,
  });

  const presets = getRatingUseCasePresets('smartphones');
  assert.ok(presets.length >= 5);
  assert.equal(getRatingUseCasePresets('unknown-cat'), presets);
  assert.equal(
    getRatingUseCasePresetLabel(presets[0]!, 'vi'),
    presets[0]!.label.vi
  );
  assert.equal(
    getRatingUseCasePresetLabel(presets[0]!, 'en-US'),
    presets[0]!.label.en
  );
  assert.equal(
    getRatingUseCasePresetLabel(presets[0]!, 'cs-CZ'),
    presets[0]!.label.cs
  );
  assert.equal(
    getRatingUseCasePresetLabel(presets[0]!, null),
    presets[0]!.label.vi
  );
  assert.equal(
    getRatingUseCasePresetLabel(presets[0]!, 'fr'),
    presets[0]!.label.en
  );
}

function testPrototypePollutionAndUnsafeKeys(): void {
  const unsafeKeys = [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
  ];
  const phoneCriteria = getRatingCriteria('smartphones');
  const phonePresets = getRatingUseCasePresets('smartphones');
  for (const key of unsafeKeys) {
    assert.equal(hasRatingCriteria(key), false, key);
    assert.equal(getRatingCriteria(key), phoneCriteria, key);
    assert.deepEqual(getRatingCriteriaVersions(key), [], key);
    assert.equal(getRatingUseCasePresets(key), phonePresets, key);
    assert.equal(isRatingCriterionKey(key), false, key);
    assert.equal(isUseCasePresetId(key), false, key);
    assert.deepEqual(
      mapLegacyCriteriaRatings(key, { value: 5 }),
      { value: 5 },
      key
    );
  }

  // Own "__proto__" key parsed from JSON must be reported as unknown_key.
  const protoOwnRatings = JSON.parse(
    '{"__proto__": 5, "value": 5, "camera": 4, "battery": 4, "display": 4, "performance": 4}'
  ) as CriteriaRatings;
  assert.deepEqual(validateCriteriaRatings('smartphones', protoOwnRatings), [
    { kind: 'unknown_key', key: '__proto__' },
  ]);

  // Inherited Object.prototype properties must never leak into ratings, legacy, or labels.
  const objProto = Object.prototype as Record<string, unknown>;
  const polluted: [string, unknown][] = [
    ['camera', 5],
    ['battery', 5],
    ['display', 5],
    ['performance', 5],
    ['design', 5],
    ['software', 5],
    ['value', 5],
    ['screen', 5],
    ['label', { vi: 'Polluted VI', en: 'Polluted EN', cs: 'Polluted CS' }],
    ['vi', 'Polluted VI'],
    ['en', 'Polluted EN'],
    ['cs', 'Polluted CS'],
  ];
  for (const [k, v] of polluted) {
    Object.defineProperty(objProto, k, {
      value: v,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  try {
    const emptyIssues = validateCriteriaRatings('smartphones', {});
    assert.ok(
      emptyIssues.some(
        (issue) => issue.kind === 'missing_required' && issue.key === 'value'
      )
    );
    assert.ok(
      emptyIssues.some(
        (issue) =>
          issue.kind === 'too_many_skipped' &&
          issue.skipped > MAX_SKIPPED_CRITERIA
      )
    );
    assert.equal(weightedReviewStar('smartphones', {}), null);
    assert.deepEqual(mapLegacyCriteriaRatings('smartphones', {}), {});
    assert.equal(
      getRatingCriterionLabel({} as Pick<RatingCriterion, 'label'>, 'vi'),
      ''
    );
    assert.equal(
      getRatingCriterionLabel({ label: {} as RatingCriterion['label'] }, 'vi'),
      ''
    );
    assert.equal(
      getRatingCriterionLabel({ label: {} as RatingCriterion['label'] }, 'en'),
      ''
    );
  } finally {
    for (const [k] of polluted) {
      delete objProto[k];
    }
  }

  // Object.prototype throwing setter on output key must not break mapLegacyCriteriaRatings.
  Object.defineProperty(objProto, 'display', {
    configurable: true,
    set() {
      throw new Error('polluted display setter');
    },
  });
  try {
    assert.deepEqual(mapLegacyCriteriaRatings('smartphones', { screen: 4 }), {
      display: 4,
    });
  } finally {
    delete objProto.display;
  }
}

function testDescriptorAndArrayPrototypePollution(): void {
  const objProto = Object.prototype as Record<string, unknown>;
  const arrProto = Array.prototype as unknown as Record<number, unknown>;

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

  const arrIdxDesc = Object.create(null) as PropertyDescriptor;
  arrIdxDesc.configurable = true;
  arrIdxDesc.set = () => {
    throw new Error('polluted Array.prototype[0] setter');
  };

  Object.defineProperty(objProto, 'get', getDesc);
  Object.defineProperty(objProto, 'set', setDesc);
  Object.defineProperty(arrProto, 0, arrIdxDesc);
  try {
    assert.deepEqual(
      validateCriteriaRatings('smartphones', makeValidSmartphoneRatings()),
      []
    );
    assert.ok(validateCriteriaRatings('smartphones', {}).length >= 2);
    assert.deepEqual(getRatingCriteriaVersions('smartphones'), [1, 7]);
    assert.deepEqual(
      mapLegacyCriteriaRatings('smartphones', { screen: 4, value: 5 }),
      { display: 4, value: 5 }
    );
  } finally {
    delete objProto.get;
    delete objProto.set;
    delete arrProto[0];
  }
}

function testRevokedProxiesNonPlainAndSparseArrays(): void {
  const revokedObj = makeRevokedProxy({ ...makeValidSmartphoneRatings() });
  const revokedLabel = makeRevokedProxy({ vi: 'a', en: 'b', cs: 'c' });
  const revokedStr = makeRevokedProxy({}) as unknown as string;
  const hostile = makeHostileObject();

  // Huge sparse array must be rejected in O(1) without iterating.
  const sparse = new Array<number>(1_000_000);
  const start = Date.now();
  const sparseIssues = validateCriteriaRatings(
    'smartphones',
    sparse as unknown as CriteriaRatings
  );
  assert.ok(Date.now() - start < 1000, 'huge sparse array must be O(1)');
  assert.ok(sparseIssues.some((i) => i.kind === 'missing_required'));
  assert.equal(
    weightedReviewStar('smartphones', sparse as unknown as CriteriaRatings),
    null
  );
  assert.deepEqual(
    mapLegacyCriteriaRatings(
      'smartphones',
      sparse as unknown as Record<string, unknown>
    ),
    {}
  );

  // Revoked proxies, non-plain objects, and primitives never throw.
  const badRecords: unknown[] = [
    revokedObj,
    null,
    undefined,
    42,
    'smartphones',
    true,
    new Date(),
    new Map([['value', 5]]),
    new Set(['value']),
    /smartphones/,
    Object.create({ value: 5 }),
    [5, 5, 5],
  ];
  for (const bad of badRecords) {
    assert.ok(
      validateCriteriaRatings('smartphones', bad as CriteriaRatings).some(
        (i) => i.kind === 'missing_required'
      )
    );
    assert.equal(
      weightedReviewStar('smartphones', bad as CriteriaRatings),
      null
    );
    assert.deepEqual(
      mapLegacyCriteriaRatings('smartphones', bad as Record<string, unknown>),
      {}
    );
    assert.equal(
      getRatingCriterionLabel(bad as Pick<RatingCriterion, 'label'>, 'vi'),
      ''
    );
  }

  assert.equal(
    getRatingCriterionLabel(
      { label: revokedLabel as unknown as RatingCriterion['label'] },
      'en'
    ),
    ''
  );
  assert.equal(
    getRatingCriterionLabel(
      { label: { vi: 'OK', en: 'OK', cs: 'OK' } },
      revokedStr
    ),
    'OK'
  );
  assert.equal(
    getRatingCriterionLabel(
      { label: { vi: 'OK', en: 'OK', cs: 'OK' } },
      hostile as unknown as string
    ),
    'OK'
  );

  assert.equal(hasRatingCriteria(revokedStr), false);
  assert.equal(hasRatingCriteria(hostile as unknown as string), false);
  assert.equal(isRatingCriterionKey(revokedObj), false);
  assert.equal(isRatingCriterionKey(hostile), false);
  assert.equal(isUseCasePresetId(revokedObj), false);
  assert.equal(isUseCasePresetId(hostile), false);
  assert.equal(
    getRatingCriteria(revokedStr, hostile as unknown as number),
    getRatingCriteria('smartphones')
  );
  assert.equal(
    getRatingCriteria(hostile as unknown as string),
    getRatingCriteria('smartphones')
  );
  assert.deepEqual(getRatingCriteriaVersions(revokedStr), []);
  assert.equal(
    getRatingUseCasePresets(revokedStr),
    getRatingUseCasePresets('smartphones')
  );
}

function testThrowingGettersNonFiniteNumbersAndLoneSurrogates(): void {
  // Throwing getters on ratings, legacy, criterion, and label.
  const throwingRatings: Record<string, unknown> = {
    camera: 4,
    battery: 4,
    display: 4,
    performance: 4,
    design: 4,
    software: 4,
  };
  Object.defineProperty(throwingRatings, 'value', {
    enumerable: true,
    get() {
      throw new Error('throwing value getter');
    },
  });
  const throwingIssues = validateCriteriaRatings(
    'smartphones',
    throwingRatings as CriteriaRatings
  );
  assert.deepEqual(throwingIssues, [
    { kind: 'missing_required', key: 'value' },
  ]);
  const weightedWithoutValue = weightedReviewStar(
    'smartphones',
    throwingRatings as CriteriaRatings
  );
  assert.equal(weightedWithoutValue, 4);

  // Proxy with throwing ownKeys trap.
  const hostileKeysProxy = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('hostile ownKeys');
      },
    }
  ) as CriteriaRatings;
  assert.ok(
    validateCriteriaRatings('smartphones', hostileKeysProxy).some(
      (i) => i.kind === 'missing_required'
    )
  );

  // Throwing getter on legacy input.
  const throwingLegacy: Record<string, unknown> = { value: 5 };
  Object.defineProperty(throwingLegacy, 'screen', {
    enumerable: true,
    get() {
      throw new Error('throwing screen getter');
    },
  });
  assert.deepEqual(mapLegacyCriteriaRatings('smartphones', throwingLegacy), {
    value: 5,
  });

  // Throwing getter on criterion.label and label.vi.
  const throwingCriterion = {};
  Object.defineProperty(throwingCriterion, 'label', {
    enumerable: true,
    get() {
      throw new Error('throwing label getter');
    },
  });
  assert.equal(
    getRatingCriterionLabel(
      throwingCriterion as Pick<RatingCriterion, 'label'>,
      'vi'
    ),
    ''
  );
  const throwingLocaleLabel = {};
  Object.defineProperty(throwingLocaleLabel, 'vi', {
    enumerable: true,
    get() {
      throw new Error('throwing vi getter');
    },
  });
  assert.equal(
    getRatingCriterionLabel(
      { label: throwingLocaleLabel as RatingCriterion['label'] },
      'vi'
    ),
    ''
  );

  // Non-finite numbers, -0, and hostile values as star ratings.
  const badStarRatings = {
    camera: NaN,
    battery: Infinity,
    display: -Infinity,
    performance: -0,
    design: 4.3,
    software: makeHostileObject() as unknown as number,
    value: 5,
  } as CriteriaRatings;
  const badStarIssues = validateCriteriaRatings('smartphones', badStarRatings);
  assert.deepEqual(
    badStarIssues.map((i) => (i.kind === 'bad_star' ? i.key : i.kind)),
    ['camera', 'battery', 'display', 'performance', 'design', 'software']
  );
  // weightedReviewStar ignores non-finite / -0 / hostile values and keeps 4.3 and 5.
  const star = weightedReviewStar('smartphones', badStarRatings);
  assert.ok(star !== null && star > 4.3 && star < 5);

  // Lone UTF-16 surrogates in slugs, locales, and custom labels.
  assert.equal(
    getRatingCriteria('\uD800smartphones\uDFFF'),
    getRatingCriteria('smartphones')
  );
  assert.equal(
    getRatingCriteriaVersion('\uD800air-conditioners\uDFFF'),
    RATING_CRITERIA_V8_VERSION
  );
  assert.equal(
    getRatingUseCasePresets('\uD800earbuds\uDFFF'),
    getRatingUseCasePresets('earbuds')
  );
  assert.equal(
    getRatingCriterionLabel(
      { label: { vi: 'Pin\uD800 tốt\uDFFF', en: 'Good', cs: 'Dobré' } },
      '\uD800vi-VN\uDFFF'
    ),
    'Pin tốt'
  );
}

function testDeeplyFrozenExportsAndIsolatedSets(): void {
  assert.equal(Object.isFrozen(RATING_CRITERION_KEYS), true);
  assert.equal(Object.isFrozen(RATING_CRITERIA_CATEGORIES), true);
  assert.equal(Object.isFrozen(RATING_CRITERIA_ALL_CATEGORIES), true);
  assert.equal(Object.isFrozen(RATING_DEVICE_CATEGORIES), true);
  assert.equal(Object.isFrozen(RATING_USE_CASE_PRESET_IDS), true);

  const exportedSets: ReadonlySet<string>[] = [
    V3_RATING_CRITERIA_CATEGORIES,
    V4_RATING_CRITERIA_CATEGORIES,
    V5_RATING_CRITERIA_CATEGORIES,
    V6_RATING_CRITERIA_CATEGORIES,
    V7_RATING_CRITERIA_CATEGORIES,
    V8_RATING_CRITERIA_CATEGORIES,
    REAL_ESTATE_RATING_CRITERIA_CATEGORIES,
    CHAIN_RATING_CRITERIA_CATEGORIES,
    BANK_RATING_CRITERIA_CATEGORIES,
    BANK_BRANCH_RATING_CRITERIA_CATEGORIES,
    HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES,
    TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES,
  ];
  for (const s of exportedSets) {
    assert.equal(Object.isFrozen(s), true);
  }

  const phoneV7 = getRatingCriteria('smartphones');
  assert.equal(Object.isFrozen(phoneV7), true);
  assert.equal(Object.isFrozen(phoneV7[0]), true);
  assert.equal(Object.isFrozen(phoneV7[0]!.label), true);

  const phoneV1 = getRatingCriteria('smartphones', 1);
  assert.equal(Object.isFrozen(phoneV1), true);
  assert.equal(Object.isFrozen(phoneV1[0]), true);
  assert.equal(Object.isFrozen(phoneV1[0]!.label), true);

  const presets = getRatingUseCasePresets('smartphones');
  assert.equal(Object.isFrozen(presets), true);
  assert.equal(Object.isFrozen(presets[0]), true);
  assert.equal(Object.isFrozen(presets[0]!.label), true);
  assert.equal(Object.isFrozen(presets[0]!.weights), true);

  // Even if a hostile caller casts an exported ReadonlySet to Set and clears it,
  // internal version lookup must remain unaffected.
  const v7Mutable = V7_RATING_CRITERIA_CATEGORIES as Set<string>;
  const saved = [...v7Mutable];
  try {
    v7Mutable.clear();
    assert.equal(
      getRatingCriteriaVersion('smartphones'),
      RATING_CRITERIA_V7_VERSION
    );
  } finally {
    for (const slug of saved) {
      v7Mutable.add(slug);
    }
  }
}

testValidLookupsAndScoring();
testPrototypePollutionAndUnsafeKeys();
testDescriptorAndArrayPrototypePollution();
testRevokedProxiesNonPlainAndSparseArrays();
testThrowingGettersNonFiniteNumbersAndLoneSurrogates();
testDeeplyFrozenExportsAndIsolatedSets();
console.log('rating-criteria.test.ts: all tests passed');
