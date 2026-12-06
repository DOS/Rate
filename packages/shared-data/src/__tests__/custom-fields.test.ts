import assert from 'node:assert/strict';
import {
  BANK_BRANCHES_CUSTOM_FIELD_KEYS,
  BANK_BRANCH_SERVICE_CODES,
  BANK_BRANCH_TYPE_CODES,
  BANKS_CUSTOM_FIELD_KEYS,
  BANK_TYPE_CODES,
  HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS,
  HOSTING_PROVIDER_TYPE_CODES,
  LONE_SURROGATE_RE,
  MAX_CUSTOM_FIELD_ABS_NUMBER,
  MAX_CUSTOM_FIELD_KEY_LENGTH,
  MAX_CUSTOM_FIELD_LIST_ITEM_LENGTH,
  MAX_CUSTOM_FIELD_LIST_ITEMS,
  MAX_CUSTOM_FIELD_STRING_LENGTH,
  MAX_CUSTOM_FIELDS,
  REAL_ESTATE_CUSTOM_FIELD_KEYS,
  REAL_ESTATE_LEGAL_STATUS_CODES,
  TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS,
  TELECOM_PROVIDER_TYPE_CODES,
  mergeCustomFields,
  sanitizeCustomFieldKey,
  sanitizeCustomFieldValue,
  sanitizeCustomFields,
} from '../rules/index.js';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function testFrozenConstants(): void {
  assert.equal(Object.isFrozen(REAL_ESTATE_LEGAL_STATUS_CODES), true);
  assert.equal(Object.isFrozen(REAL_ESTATE_CUSTOM_FIELD_KEYS), true);
  for (const keys of Object.values(REAL_ESTATE_CUSTOM_FIELD_KEYS)) {
    assert.equal(Object.isFrozen(keys), true);
  }
  assert.equal(Object.isFrozen(BANK_TYPE_CODES), true);
  assert.equal(Object.isFrozen(BANKS_CUSTOM_FIELD_KEYS), true);
  assert.equal(Object.isFrozen(BANK_BRANCH_TYPE_CODES), true);
  assert.equal(Object.isFrozen(BANK_BRANCH_SERVICE_CODES), true);
  assert.equal(Object.isFrozen(BANK_BRANCHES_CUSTOM_FIELD_KEYS), true);
  assert.equal(Object.isFrozen(HOSTING_PROVIDER_TYPE_CODES), true);
  assert.equal(Object.isFrozen(HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS), true);
  assert.equal(Object.isFrozen(TELECOM_PROVIDER_TYPE_CODES), true);
  assert.equal(Object.isFrozen(TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS), true);
}

function testValidBehavior(): void {
  assert.equal(sanitizeCustomFieldKey('skin_type'), 'skin_type');
  assert.equal(sanitizeCustomFieldKey('skinType'), 'skin_type');
  assert.equal(sanitizeCustomFieldKey('Skin Type'), 'skin_type');
  assert.equal(sanitizeCustomFieldKey('Độ-Phủ'), 'do_phu');
  assert.equal(sanitizeCustomFieldKey('___capacity_btu___'), 'capacity_btu');
  assert.equal(
    sanitizeCustomFieldKey('a'.repeat(MAX_CUSTOM_FIELD_KEY_LENGTH + 10)),
    'a'.repeat(MAX_CUSTOM_FIELD_KEY_LENGTH)
  );
  assert.equal(sanitizeCustomFieldKey('123_invalid'), null);
  assert.equal(sanitizeCustomFieldKey('---'), null);

  assert.equal(sanitizeCustomFieldValue(true), true);
  assert.equal(sanitizeCustomFieldValue(false), false);
  assert.equal(sanitizeCustomFieldValue(12000), 12000);
  assert.equal(Object.is(sanitizeCustomFieldValue(-0), 0), true);
  assert.equal(
    sanitizeCustomFieldValue(MAX_CUSTOM_FIELD_ABS_NUMBER),
    MAX_CUSTOM_FIELD_ABS_NUMBER
  );
  assert.equal(
    sanitizeCustomFieldValue(-MAX_CUSTOM_FIELD_ABS_NUMBER),
    -MAX_CUSTOM_FIELD_ABS_NUMBER
  );
  assert.equal(sanitizeCustomFieldValue('  da\u0000 dầu  mụn '), 'da dầu mụn');
  assert.deepEqual(sanitizeCustomFieldValue(['a', 'a', 42, -0, '  b  ', '']), [
    'a',
    '42',
    '0',
    'b',
  ]);

  const fiftyFive = Array.from({ length: 55 }, (_, i) => `item_${i}`);
  const boundedList = sanitizeCustomFieldValue(fiftyFive);
  assert.equal(Array.isArray(boundedList), true);
  assert.equal((boundedList as string[]).length, MAX_CUSTOM_FIELD_LIST_ITEMS);

  assert.deepEqual(
    sanitizeCustomFields({
      skinType: 'oily',
      skin_type: 'dry',
      capacity_btu: 9000,
      inverter: true,
    }),
    {
      skin_type: 'oily',
      capacity_btu: 9000,
      inverter: true,
    }
  );

  // mergeCustomFields clones arrays so mutating the output does not mutate inputs.
  const baseTags = ['a', 'b'];
  const incomingTags = ['c', 'd'];
  const merged = mergeCustomFields(
    { tags: baseTags, keep: 1 },
    { other: incomingTags, keep: 2 }
  );
  assert.deepEqual(merged, {
    tags: ['a', 'b'],
    keep: 2,
    other: ['c', 'd'],
  });
  (merged!.tags as string[]).push('mutated');
  (merged!.other as string[]).push('mutated');
  assert.deepEqual(baseTags, ['a', 'b']);
  assert.deepEqual(incomingTags, ['c', 'd']);

  // Max fields bound is preserved across sanitize and merge.
  const overLimit = Object.fromEntries(
    Array.from({ length: MAX_CUSTOM_FIELDS + 10 }, (_, i) => [`k_${i}`, i])
  );
  assert.equal(
    Object.keys(sanitizeCustomFields(overLimit) ?? {}).length,
    MAX_CUSTOM_FIELDS
  );
}

function testPrototypePollutionAndUnsafeKeys(): void {
  // Unsafe keys are rejected directly and after normalization.
  for (const unsafe of [
    '__proto__',
    'constructor',
    'prototype',
    'Constructor',
    'PROTOTYPE',
    '  constructor  ',
    '__constructor__',
  ]) {
    assert.equal(sanitizeCustomFieldKey(unsafe), null);
  }

  const parsedWithProto = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","skin_type":"oily"}'
  ) as Record<string, unknown>;
  const sanitized = sanitizeCustomFields(parsedWithProto);
  assert.deepEqual(sanitized, { skin_type: 'oily' });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // Polluting Object.prototype with inherited fields, throwing setters, and readonly props.
  const objProto = Object.prototype as Record<string, unknown>;
  Object.defineProperty(objProto, 'inherited_field', {
    value: 'leaked',
    configurable: true,
    writable: true,
    enumerable: true,
  });
  Object.defineProperty(objProto, 'skin_type', {
    get() {
      return 'polluted_getter';
    },
    set() {
      throw new Error('Object.prototype setter should not be invoked');
    },
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(objProto, 'readonly_field', {
    value: 'locked',
    configurable: true,
    writable: false,
    enumerable: false,
  });

  try {
    assert.equal(sanitizeCustomFields({}), undefined);
    assert.deepEqual(
      sanitizeCustomFields({ skin_type: 'oily', readonly_field: 'ok' }),
      { skin_type: 'oily', readonly_field: 'ok' }
    );
    assert.deepEqual(
      mergeCustomFields(
        { skin_type: 'dry', readonly_field: 'v1' },
        { skin_type: 'oily', readonly_field: 'v2' }
      ),
      { skin_type: 'oily', readonly_field: 'v2' }
    );
  } finally {
    delete objProto.inherited_field;
    delete objProto.skin_type;
    delete objProto.readonly_field;
  }

  // Polluting Object.prototype with `get`/`set` must not break Object.defineProperty descriptors.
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
    assert.deepEqual(sanitizeCustomFieldValue(['a', 'b']), ['a', 'b']);
    assert.deepEqual(sanitizeCustomFields({ tags: ['a', 'b'], count: 2 }), {
      tags: ['a', 'b'],
      count: 2,
    });
    assert.deepEqual(
      mergeCustomFields({ tags: ['a'] }, { tags: ['b'], extra: ['c'] }),
      { tags: ['b'], extra: ['c'] }
    );
  } finally {
    delete objProto.get;
    delete objProto.set;
  }
}

function testSparseHugeArraysAndArrayPrototypePollution(): void {
  // Sparse array with holes skips holes and preserves dense own elements.
  const sparse: unknown[] = [];
  sparse[0] = 'first';
  sparse[500] = 'second';
  assert.deepEqual(sanitizeCustomFieldValue(sparse), ['first', 'second']);

  // Huge sparse array must not hang or exhaust memory.
  const hugeSparse = new Array<unknown>(1_000_000_000);
  assert.equal(sanitizeCustomFieldValue(hugeSparse), undefined);
  assert.equal(sanitizeCustomFields({ tags: hugeSparse }), undefined);

  // Non-index properties attached to arrays must be ignored.
  const withExtraProp = [] as unknown[] & { extra?: unknown };
  withExtraProp.extra = 'injected';
  assert.equal(sanitizeCustomFieldValue(withExtraProp), undefined);

  // Polluting Array.prototype with values and throwing getter/setter must be ignored.
  const arrProto = Array.prototype as unknown as Record<string, unknown>;
  Object.defineProperty(arrProto, '0', {
    value: 'injected_0',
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
    const holes = new Array<unknown>(3);
    holes[2] = 'valid_item';
    assert.deepEqual(sanitizeCustomFieldValue(holes), ['valid_item']);
    assert.deepEqual(sanitizeCustomFields({ tags: holes }), {
      tags: ['valid_item'],
    });
    assert.deepEqual(mergeCustomFields({ tags: holes }, { tags: ['a', 'b'] }), {
      tags: ['a', 'b'],
    });
  } finally {
    delete arrProto['0'];
    delete arrProto['1'];
  }
}

function testRevokedProxiesAndNonPlainObjects(): void {
  const revokedObj = Proxy.revocable({}, {});
  revokedObj.revoke();
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();

  const throwingProtoProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('boom:getPrototypeOf');
      },
    }
  );
  const throwingOwnKeysProxy = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('boom:ownKeys');
      },
    }
  );
  const throwingArrayKeysProxy = new Proxy([] as unknown[], {
    ownKeys() {
      throw new Error('boom:arrayOwnKeys');
    },
  });

  class CustomClass {
    skin_type = 'oily';
  }
  const inheritedRecord = Object.create({ skin_type: 'oily' }) as unknown;

  const nonPlain: unknown[] = [
    null,
    undefined,
    0,
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'text',
    true,
    false,
    Symbol('s'),
    [],
    new Date(),
    new Map([['skin_type', 'oily']]),
    new Set(['oily']),
    /abc/,
    new Error('err'),
    new CustomClass(),
    inheritedRecord,
    revokedObj.proxy,
    revokedArr.proxy,
    throwingProtoProxy,
    throwingOwnKeysProxy,
  ];

  for (const bad of nonPlain) {
    assert.equal(sanitizeCustomFields(bad), undefined);
    assert.equal(mergeCustomFields(bad, bad), undefined);
    if (typeof bad !== 'string') {
      assert.equal(sanitizeCustomFieldKey(bad), null);
    }
  }

  assert.equal(sanitizeCustomFieldValue(revokedObj.proxy), undefined);
  assert.equal(sanitizeCustomFieldValue(revokedArr.proxy), undefined);
  assert.equal(sanitizeCustomFieldValue(throwingArrayKeysProxy), undefined);
  assert.deepEqual(
    sanitizeCustomFieldValue([revokedObj.proxy, revokedArr.proxy, 'ok']),
    ['ok']
  );

  // Null-prototype plain records are valid inputs.
  const nullProtoBase = Object.assign(
    Object.create(null) as Record<string, unknown>,
    { skinType: 'dry', count: 1 }
  );
  const nullProtoIncoming = Object.assign(
    Object.create(null) as Record<string, unknown>,
    { skin_type: 'oily', tags: ['mild'] }
  );
  assert.deepEqual(sanitizeCustomFields(nullProtoBase), {
    skin_type: 'dry',
    count: 1,
  });
  assert.deepEqual(mergeCustomFields(nullProtoBase, nullProtoIncoming), {
    skin_type: 'oily',
    count: 1,
    tags: ['mild'],
  });
}

function testNonFiniteNumbersThrowingGettersAndHostileCoercion(): void {
  // Non-finite and out-of-range numbers are rejected as scalars and inside arrays.
  for (const badNum of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    MAX_CUSTOM_FIELD_ABS_NUMBER + 1,
    -(MAX_CUSTOM_FIELD_ABS_NUMBER + 1),
    1e20,
    -1e20,
  ]) {
    assert.equal(sanitizeCustomFieldValue(badNum), undefined);
    assert.equal(sanitizeCustomFieldValue([badNum]), undefined);
  }

  // Throwing getter on object property skips that property and keeps sibling valid ones.
  const hostileRecord: Record<string, unknown> = {
    good_before: 'ok',
  };
  Object.defineProperty(hostileRecord, 'bad_getter', {
    enumerable: true,
    get() {
      throw new Error('boom:bad_getter');
    },
  });
  Object.defineProperty(hostileRecord, 'skinType', {
    enumerable: true,
    get() {
      throw new Error('boom:skinType');
    },
  });
  hostileRecord.skin_type = 'oily';
  hostileRecord.good_after = 42;
  assert.deepEqual(sanitizeCustomFields(hostileRecord), {
    good_before: 'ok',
    skin_type: 'oily',
    good_after: 42,
  });

  // Throwing getter on an array slot skips that slot and keeps valid slots.
  const hostileArray: unknown[] = ['first', 'placeholder', 'third'];
  Object.defineProperty(hostileArray, '1', {
    enumerable: true,
    get() {
      throw new Error('boom:slot1');
    },
  });
  assert.deepEqual(sanitizeCustomFieldValue(hostileArray), ['first', 'third']);

  // Hostile toString/valueOf and null-prototype objects never throw.
  const hostileCoercion = {
    toString() {
      throw new Error('boom:toString');
    },
    valueOf() {
      throw new Error('boom:valueOf');
    },
  };
  const nullProtoEmpty = Object.create(null) as unknown;

  assert.equal(sanitizeCustomFieldKey(hostileCoercion), null);
  assert.equal(sanitizeCustomFieldKey(nullProtoEmpty), null);
  assert.equal(sanitizeCustomFieldValue(hostileCoercion), undefined);
  assert.equal(sanitizeCustomFieldValue(nullProtoEmpty), undefined);
  assert.deepEqual(
    sanitizeCustomFieldValue([hostileCoercion, nullProtoEmpty, 'safe']),
    ['safe']
  );
  assert.equal(
    sanitizeCustomFields({
      a: hostileCoercion,
      b: nullProtoEmpty,
    }),
    undefined
  );
}

function testLoneSurrogates(): void {
  // Keys with lone surrogates are cleaned safely without leaving surrogates.
  assert.equal(sanitizeCustomFieldKey('\uD800'), null);
  assert.equal(sanitizeCustomFieldKey('\uDC00\uD800'), null);
  assert.equal(sanitizeCustomFieldKey('skin\uD800Type'), 'skin_type');
  assert.equal(sanitizeCustomFieldKey('\uD83D_key_\uDC00'), 'key');

  // Scalar strings and array items strip lone surrogates while keeping valid astral pairs.
  assert.equal(sanitizeCustomFieldValue('\uD800'), undefined);
  assert.equal(sanitizeCustomFieldValue('\uDC00\uD800'), undefined);
  const cleanedScalar = sanitizeCustomFieldValue('pin \uD800trâu \uDC00😀');
  assert.equal(cleanedScalar, 'pin trâu 😀');
  assert.equal(HAS_LONE_SURROGATE_RE.test(cleanedScalar as string), false);

  const cleanedList = sanitizeCustomFieldValue([
    '\uD800',
    '\uDC00\uD800',
    'a\uD800b 😀',
  ]);
  assert.deepEqual(cleanedList, ['ab 😀']);
  assert.equal(
    HAS_LONE_SURROGATE_RE.test((cleanedList as string[])[0]!),
    false
  );

  // Astral pairs straddling length caps are never split into lone surrogates.
  const scalarCap = sanitizeCustomFieldValue(
    'a'.repeat(MAX_CUSTOM_FIELD_STRING_LENGTH - 1) + '😀'
  ) as string;
  assert.equal(scalarCap.length, MAX_CUSTOM_FIELD_STRING_LENGTH - 1);
  assert.equal(HAS_LONE_SURROGATE_RE.test(scalarCap), false);

  const itemCap = sanitizeCustomFieldValue([
    'a'.repeat(MAX_CUSTOM_FIELD_LIST_ITEM_LENGTH - 1) + '😀',
  ]) as string[];
  assert.equal(itemCap[0]!.length, MAX_CUSTOM_FIELD_LIST_ITEM_LENGTH - 1);
  assert.equal(HAS_LONE_SURROGATE_RE.test(itemCap[0]!), false);

  // Mutating exported LONE_SURROGATE_RE.lastIndex does not affect sanitization.
  LONE_SURROGATE_RE.lastIndex = 99;
  assert.equal(sanitizeCustomFieldValue('ok\uD800text'), 'oktext');
}

testFrozenConstants();
testValidBehavior();
testPrototypePollutionAndUnsafeKeys();
testSparseHugeArraysAndArrayPrototypePollution();
testRevokedProxiesAndNonPlainObjects();
testNonFiniteNumbersThrowingGettersAndHostileCoercion();
testLoneSurrogates();
console.warn('shared-data custom-fields tests passed');
