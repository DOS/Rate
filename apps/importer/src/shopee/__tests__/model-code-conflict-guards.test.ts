import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS } from './timing.js';
import test from 'node:test';
import {
  detectFuzzyIdentityConflict,
  extractAirConditionerCapacityHp,
  extractExplicitScreenSizeInches,
  extractModelCodeTokens,
  stripGiftSuffix,
} from '../model-code-conflict.js';

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const objectProto = Object.prototype as Record<string, unknown>;
  const arrayProto = Array.prototype as unknown as Record<number, unknown>;
  const savedObj = new Map<string, PropertyDescriptor | undefined>();
  const savedArr = new Map<number, PropertyDescriptor | undefined>();

  for (const [key, value] of Object.entries(objectProps)) {
    savedObj.set(key, Object.getOwnPropertyDescriptor(objectProto, key));
    Object.defineProperty(
      objectProto,
      key,
      Object.assign(Object.create(null), {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    );
  }
  for (const [indexKey, value] of Object.entries(arrayProps)) {
    const idx = Number(indexKey);
    savedArr.set(idx, Object.getOwnPropertyDescriptor(arrayProto, idx));
    Object.defineProperty(
      arrayProto,
      idx,
      Object.assign(Object.create(null), {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      })
    );
  }

  try {
    await fn();
  } finally {
    for (const [key, desc] of savedObj.entries()) {
      if (desc) {
        Object.defineProperty(objectProto, key, Object.assign(Object.create(null), desc));
      } else {
        Reflect.deleteProperty(objectProto, key);
      }
    }
    for (const [idx, desc] of savedArr.entries()) {
      if (desc) {
        Object.defineProperty(arrayProto, idx, Object.assign(Object.create(null), desc));
      } else {
        Reflect.deleteProperty(arrayProto, idx);
      }
    }
  }
}

function makeThrowingGetterObject(
  base: Record<string, unknown>,
  throwingKeys: string[]
): Record<string, unknown> {
  const target: Record<string, unknown> = { ...base };
  for (const key of throwingKeys) {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`Throwing getter accessed for ${key}`);
      },
    });
  }
  return target;
}

test('string helpers guard non-string inputs safely without coercion or throwing', () => {
  const throwingPrimitiveCoercer = {
    get toString() {
      throw new Error('unexpected toString getter');
    },
    get valueOf() {
      throw new Error('unexpected valueOf getter');
    },
  };
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('proxy trap triggered');
      },
    }
  );

  const nonStrings: unknown[] = [
    null,
    undefined,
    123,
    0,
    Number.NaN,
    true,
    false,
    {},
    [],
    ['Smart Tivi Samsung UA55M8XHA'],
    new Date(),
    new Map(),
    new Set(['UA55M8XHA']),
    new String('Samsung UA55M8XHA'),
    Symbol('title'),
    throwingPrimitiveCoercer,
    throwingProxy,
  ];

  for (const bad of nonStrings) {
    assert.equal(stripGiftSuffix(bad as string), '');
    assert.deepEqual(extractModelCodeTokens(bad as string), []);
    assert.equal(extractExplicitScreenSizeInches(bad as string), null);
    assert.equal(extractExplicitScreenSizeInches(bad as string, { categorySlug: 'tvs' }), null);
    assert.equal(extractAirConditionerCapacityHp(bad as string), null);
    assert.equal(
      extractAirConditionerCapacityHp(bad as string, { categorySlug: 'air-conditioners' }),
      null
    );
  }
});

test('string helpers strip control chars and cap oversized inputs safely', () => {
  const cleanedGift = stripGiftSuffix('Smart Tivi Samsung\u0000\u0007 55 inch\nquà tặng loa\u007f');
  assert.equal(cleanedGift, 'Smart Tivi Samsung 55 inch');
  assert.equal(/\p{Cc}/u.test(cleanedGift), false);

  const cleanedTitleOnly = stripGiftSuffix('Tivi Sony\t55 inch\u0000\u0085');
  assert.equal(cleanedTitleOnly, 'Tivi Sony 55 inch');
  assert.equal(/\p{Cc}/u.test(cleanedTitleOnly), false);

  assert.deepEqual(extractModelCodeTokens('Man hinh Dell\nU2724\u0000D\u0007'), ['u2724d']);
  assert.equal(extractExplicitScreenSizeInches('Samsung\tUA55\u0000M8XHA\u007f'), 55);
  assert.equal(extractExplicitScreenSizeInches('MacBook Air\n15.6\u0000 inch M3'), 15.6);

  // Oversized strings (including leading null bytes and adversarial patterns) stay bounded and fast.
  const oversizedChecks = (count: number, checkValues: boolean): void => {
    const nulls = '\u0000'.repeat(count);
    const oversized = [
      stripGiftSuffix(nulls),
      extractModelCodeTokens(`${nulls}Dell U2724D`),
      extractExplicitScreenSizeInches(`${' '.repeat(count)}55 inch`),
      stripGiftSuffix(`${'a'.repeat(count / 2)} quà tặng loa`),
    ];
    if (!checkValues) return;
    assert.equal(oversized[0], '');
    assert.deepEqual(oversized[1], []);
    assert.equal(oversized[2], null);
    assert.equal((oversized[3] as string).length, 2000);
  };
  oversizedChecks(100_000, true);
  assert.deepEqual(extractModelCodeTokens(`${'\u0000'.repeat(1000)}Dell U2724D`), ['u2724d']);
  // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
  assertLinearTime(
    'oversized input handling',
    count => () => oversizedChecks(count, false),
    100_000,
    REDOS_LINEAR_OPTIONS
  );
  // The helpers cut their input at 2000 characters: a second check at the cut keeps a quadratic
  // pass after it visible.
  assertLinearTime(
    'oversized input handling at the input cut',
    count => () => oversizedChecks(count, false),
    2_000,
    REDOS_LINEAR_OPTIONS
  );
});

test('extractExplicitScreenSizeInches and detectFuzzyIdentityConflict block Object.prototype and Array.prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      title: 'Smart Tivi Samsung UA65M8XHA',
      model: 'UA65M8XHA',
      rawTitle: 'Smart Tivi Samsung 65 inch',
      categorySlug: 'laptops',
      category: 'laptops',
      brand: 'samsung',
      name: 'Smart Tivi Samsung UA65M8XHA',
      key: 'samsung:ua65m8xha:unknown',
      modelCodes: ['ua65m8xha'],
      screenSizeInches: 65,
      variantKey: 'unknown',
      u2724d: 'polluted',
      '0': 'ua65m8xha',
      '1': 'ua75m8xha',
    },
    {
      0: 'ua65m8xha',
      1: 'ua75m8xha',
    },
    () => {
      // options.categorySlug must not inherit polluted Object.prototype.categorySlug ('laptops').
      assert.equal(extractExplicitScreenSizeInches('Samsung UA55M8XHA', {}), 55);

      // Empty match or empty candidate must not inherit polluted title/name/key/model/rawTitle.
      assert.equal(
        detectFuzzyIdentityConflict({ title: 'Smart Tivi Samsung UA55M8XHA' }, {}),
        null
      );
      assert.equal(
        detectFuzzyIdentityConflict({ title: '' }, { name: 'Smart Tivi Samsung UA55M8XHA' }),
        null
      );

      // TV conflict still triggers when candidate omits categorySlug despite polluted Object.prototype.categorySlug.
      const tvConflict = detectFuzzyIdentityConflict(
        { title: 'Smart Tivi Samsung UA55M8XHA' },
        { name: 'Smart Tivi Samsung UA65M8XHA' }
      );
      assert.deepEqual(tvConflict, {
        kind: 'screen_size',
        candidateValue: '55inch',
        matchValue: '65inch',
      });

      // Compatible match must not be poisoned by Array.prototype[0]/[1] or Object.prototype[0]/[1].
      assert.equal(
        detectFuzzyIdentityConflict(
          { title: 'Samsung UA55M8XHA' },
          { name: 'Smart TV Samsung 55 inch 4K UA55M8XHA' }
        ),
        null
      );

      // Token Set lookups do not collide with Object.prototype keys.
      assert.deepEqual(
        extractModelCodeTokens('constructor __proto__ toString valueOf hasOwnProperty Dell U2724D'),
        ['u2724d']
      );
    }
  );
});

test('detectFuzzyIdentityConflict and options reject non-plain objects and sparse arrays while accepting null-prototype records', async () => {
  class CandidateClass {
    title = 'Smart Tivi Samsung UA55M8XHA';
  }
  class MatchClass {
    name = 'Smart Tivi Samsung UA65M8XHA';
  }

  const dateCandidate = Object.assign(new Date(), { title: 'Smart Tivi Samsung UA55M8XHA' });
  const mapMatch = Object.assign(new Map(), { name: 'Smart Tivi Samsung UA65M8XHA' });
  const sparseTitle = new Array<string>(2);
  sparseTitle[1] = 'Smart Tivi Samsung UA65M8XHA';

  const getProtoThrowsProxy = new Proxy(
    { title: 'Smart Tivi Samsung UA55M8XHA' },
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf trap failed');
      },
    }
  );

  await withPollutedPrototypes(
    { categorySlug: 'laptops' },
    { 0: 'Smart Tivi Samsung UA55M8XHA' },
    () => {
      for (const badCandidate of [
        null,
        undefined,
        'Smart Tivi Samsung UA55M8XHA',
        123,
        true,
        [],
        sparseTitle,
        dateCandidate,
        new Map(),
        new Set(),
        new RegExp('ua55'),
        new CandidateClass(),
        getProtoThrowsProxy,
      ]) {
        assert.equal(
          detectFuzzyIdentityConflict(badCandidate as { title: string }, {
            name: 'Smart Tivi Samsung UA65M8XHA',
          }),
          null
        );
      }

      for (const badMatch of [
        null,
        undefined,
        'Smart Tivi Samsung UA65M8XHA',
        456,
        false,
        [],
        sparseTitle,
        new Date(),
        mapMatch,
        new Set(),
        new MatchClass(),
        getProtoThrowsProxy,
      ]) {
        assert.equal(
          detectFuzzyIdentityConflict(
            { title: 'Smart Tivi Samsung UA55M8XHA' },
            badMatch as { name?: string }
          ),
          null
        );
      }

      // Sparse arrays passed as field values are rejected without reading Array.prototype[0].
      assert.equal(
        detectFuzzyIdentityConflict(
          { title: sparseTitle as unknown as string },
          { name: 'Smart Tivi Samsung UA65M8XHA' }
        ),
        null
      );

      // Non-plain options objects are ignored safely.
      assert.equal(
        extractExplicitScreenSizeInches(
          'Samsung UA55M8XHA',
          new Date() as unknown as { categorySlug?: string }
        ),
        55
      );
      assert.equal(
        extractExplicitScreenSizeInches('Samsung UA55M8XHA', ['laptops'] as unknown as {
          categorySlug?: string;
        }),
        55
      );
      assert.equal(
        extractExplicitScreenSizeInches(
          'Samsung UA55M8XHA',
          getProtoThrowsProxy as unknown as { categorySlug?: string }
        ),
        55
      );
    }
  );

  // Null-prototype records remain supported.
  const nullProtoCandidate = Object.assign(Object.create(null) as Record<string, unknown>, {
    title: 'Smart Tivi Samsung UA55M8XHA',
    categorySlug: 'tvs',
  }) as { title: string; categorySlug?: string | null };
  const nullProtoMatch = Object.assign(Object.create(null) as Record<string, unknown>, {
    name: 'Smart Tivi Samsung UA65M8XHA',
  }) as { name?: string | null };

  assert.deepEqual(detectFuzzyIdentityConflict(nullProtoCandidate, nullProtoMatch), {
    kind: 'screen_size',
    candidateValue: '55inch',
    matchValue: '65inch',
  });
});

test('detectFuzzyIdentityConflict and options survive throwing getters and unsafe keys', () => {
  const throwingCandidate = makeThrowingGetterObject({ title: 'Smart Tivi Samsung UA55M8XHA' }, [
    'model',
    'rawTitle',
    'categorySlug',
  ]) as { title: string; model?: string; rawTitle?: string; categorySlug?: string };

  const throwingAllCandidate = makeThrowingGetterObject({}, [
    'title',
    'model',
    'rawTitle',
    'categorySlug',
  ]) as { title: string };

  const throwingMatch = makeThrowingGetterObject({}, ['name', 'key']) as {
    name?: string;
    key?: string;
  };

  const throwingOptions = makeThrowingGetterObject({}, ['categorySlug']) as {
    categorySlug?: string;
  };

  assert.equal(extractExplicitScreenSizeInches('Samsung UA55M8XHA', throwingOptions), 55);
  assert.equal(
    detectFuzzyIdentityConflict(throwingAllCandidate, { name: 'Smart Tivi Samsung UA65M8XHA' }),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict({ title: 'Smart Tivi Samsung UA55M8XHA' }, throwingMatch),
    null
  );
  assert.deepEqual(
    detectFuzzyIdentityConflict(throwingCandidate, { name: 'Smart Tivi Samsung UA65M8XHA' }),
    {
      kind: 'screen_size',
      candidateValue: '55inch',
      matchValue: '65inch',
    }
  );

  // Own unsafe keys on candidate/match objects do not throw or break valid field reads.
  const unsafeCandidate: Record<string, unknown> = {
    title: 'Man hinh Dell U2424H',
    constructor: 'evil',
    prototype: 'evil',
    toString: 'evil',
    valueOf: 'evil',
    hasOwnProperty: 'evil',
  };
  Object.defineProperty(unsafeCandidate, '__proto__', {
    value: 'evil',
    enumerable: true,
    configurable: true,
    writable: true,
  });

  const unsafeMatch: Record<string, unknown> = {
    name: 'Man hinh Dell',
    key: 'dell:u2724d',
    constructor: 'evil',
    toString: 'evil',
  };
  Object.defineProperty(unsafeMatch, '__proto__', {
    value: 'evil',
    enumerable: true,
    configurable: true,
    writable: true,
  });

  assert.deepEqual(
    detectFuzzyIdentityConflict(
      unsafeCandidate as { title: string },
      unsafeMatch as { name?: string; key?: string }
    ),
    {
      kind: 'model_code',
      candidateValue: 'u2424h',
      matchValue: 'u2724d',
    }
  );
});

test('hardened helpers maintain exact conflict and non-conflict parity', () => {
  assert.deepEqual(
    detectFuzzyIdentityConflict(
      { title: 'Apple MacBook Air 13 inch M3' },
      { name: 'Apple MacBook Air 15 inch M3' }
    ),
    {
      kind: 'screen_size',
      candidateValue: '13inch',
      matchValue: '15inch',
    }
  );

  assert.deepEqual(
    detectFuzzyIdentityConflict(
      { title: 'Tai nghe Sony WH-1000XM4' },
      { name: 'Tai nghe Sony WH-1000XM5' }
    ),
    {
      kind: 'model_code',
      candidateValue: 'wh1000xm4',
      matchValue: 'wh1000xm5',
    }
  );

  assert.deepEqual(
    detectFuzzyIdentityConflict(
      { title: 'Tivi Sharp 2T-C32BD1X', categorySlug: 'tvs' },
      { name: 'Tivi Sharp', key: 'sharp:2t-c42bd1x' }
    ),
    {
      kind: 'screen_size',
      candidateValue: '32inch',
      matchValue: '42inch',
    }
  );

  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Smart Tivi Samsung UA55M8XHA' },
      { name: 'Smart Tivi Samsung UA55M8XHAXXV' }
    ),
    null
  );

  assert.equal(
    detectFuzzyIdentityConflict(
      {
        title: 'Smart Tivi Samsung',
        rawTitle: 'Smart Tivi Samsung UA55M8XHA tặng loa 65 inch',
      },
      { name: 'Smart Tivi Samsung UA55M8XHA' }
    ),
    null
  );

  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Laptop Dell Inspiron 15.6 inch Windows 11 24H2', categorySlug: 'laptops' },
      { name: 'Laptop Dell Inspiron 15.6 inch' }
    ),
    null
  );
});

test('DOS/Rate#3493: numeric-body SKU path survives prototype pollution and adversarial multi-hyphen chains', async () => {
  await withPollutedPrototypes(
    {
      rap: true,
      rap3001: true,
      '2': 'ml',
    },
    {
      2: 'ml',
    },
    () => {
      assert.deepEqual(extractModelCodeTokens('ROLER RAP-3001'), ['rap3001']);
      assert.deepEqual(extractModelCodeTokens('ROLER RAP-3001-W'), ['rap3001']);
      assert.deepEqual(extractModelCodeTokens('ROLER RAP-3001-WH'), ['rap3001']);
      assert.deepEqual(
        detectFuzzyIdentityConflict(
          { title: 'Máy lọc không khí 2 mặt ROLER RAP-3001' },
          { name: 'Roler RAP-3002D', key: 'roler:rap-3002d:unknown' }
        ),
        {
          kind: 'model_code',
          candidateValue: 'rap3001',
          matchValue: 'rap3002d',
        }
      );
    }
  );

  assertLinearTime(
    'multi-hyphen numeric SKU chain at input cut',
    count => {
      const chain = 'rap-3001-'.repeat(Math.max(1, Math.floor(count / 9)));
      return () => {
        extractModelCodeTokens(chain);
      };
    },
    2_000,
    REDOS_LINEAR_OPTIONS
  );
});

test('DOS/Rate#3493: air-conditioner capacity path resists prototype pollution and runs in linear time', async () => {
  await withPollutedPrototypes(
    {
      categorySlug: 'air-conditioners',
      '9': 99,
      '12': 99,
    },
    {},
    () => {
      // Polluted Object.prototype.categorySlug must not force non-AC titles into AC parsing.
      assert.equal(extractAirConditionerCapacityHp('Laptop HP Pavilion 1.5', {}), null);
      assert.equal(
        extractAirConditionerCapacityHp(
          'Máy lạnh Mijia Pro Eco Star 1.5 HP Inverter 2025 (12K)',
          {}
        ),
        1.5
      );
      assert.deepEqual(
        detectFuzzyIdentityConflict(
          {
            title: 'Xiaomi Mijia Pro Eco Star 1.5',
            rawTitle: 'Máy lạnh Mijia Pro Eco Star 1.5 HP Inverter 2025 (12K)',
            categorySlug: 'air-conditioners',
          },
          { name: 'Xiaomi Mijia Pro Eco Star 1.0' }
        ),
        {
          kind: 'capacity_hp',
          candidateValue: '1.5hp',
          matchValue: '1hp',
        }
      );
    }
  );

  assertLinearTime(
    'air-conditioner capacity extraction at input cut',
    count => {
      const noisy = `Máy lạnh ${'1.5 '.repeat(Math.max(1, Math.floor(count / 4)))}PM 2.5`;
      return () => {
        extractAirConditionerCapacityHp(noisy, { categorySlug: 'air-conditioners' });
      };
    },
    2_000,
    REDOS_LINEAR_OPTIONS
  );
});
