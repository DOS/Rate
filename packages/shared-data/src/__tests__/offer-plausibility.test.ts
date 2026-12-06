import assert from 'node:assert/strict';
import {
  MAX_PLAUSIBLE_VND_PRICE,
  hasImplausiblyLowOfferId,
  implausiblyLowIndexes,
  implausiblyLowOfferIds,
  isImplausiblyLowPrice,
  isOfferImplausiblyLowAgainstInStock,
  normalizeOfferId,
  plausibleMinPrice,
  plausibleOffers,
} from '../rules/index.js';

function testNullProtoAndNumberGuards(): void {
  const nullProtoBait = Object.create(null) as {
    id: string;
    price_current: number;
  };
  nullProtoBait.id = '  null-proto-bait\u0000 ';
  nullProtoBait.price_current = 500_000;

  const nullProtoA = Object.create(null) as {
    id: string;
    price_current: number;
  };
  nullProtoA.id = 'np-a';
  nullProtoA.price_current = 3_000_000;

  const nullProtoB = Object.create(null) as {
    id: string;
    price_current: number;
  };
  nullProtoB.id = 'np-b';
  nullProtoB.price_current = 3_100_000;

  const cluster = [nullProtoBait, nullProtoA, nullProtoB];
  const baitIds = implausiblyLowOfferIds(cluster);
  assert.deepEqual([...baitIds], ['null-proto-bait']);
  assert.deepEqual(
    plausibleOffers(cluster).map((o) => o.id),
    ['np-a', 'np-b']
  );
  assert.equal(plausibleMinPrice(500_000, cluster), 3_000_000);
  assert.equal(
    isOfferImplausiblyLowAgainstInStock(nullProtoBait, cluster, baitIds),
    true
  );
  assert.equal(
    isOfferImplausiblyLowAgainstInStock(nullProtoA, cluster, baitIds),
    false
  );
  assert.equal(isImplausiblyLowPrice(500_000, [nullProtoA, nullProtoB]), true);

  // Non-finite, negative, zero, over-ceiling, and non-numeric values are ignored.
  assert.equal(
    implausiblyLowIndexes([
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -0,
      -500_000,
      MAX_PLAUSIBLE_VND_PRICE + 1,
      true as unknown as number,
      '0x100' as unknown as number,
      '0b1010' as unknown as number,
      '0o777' as unknown as number,
      { valueOf: () => 500_000 } as unknown as number,
      3_000_000,
      3_100_000,
    ]).size,
    0
  );
  assert.equal(
    isImplausiblyLowPrice(Number.NaN, [nullProtoA, nullProtoB]),
    false
  );
  assert.equal(
    isImplausiblyLowPrice(Number.POSITIVE_INFINITY, [nullProtoA, nullProtoB]),
    false
  );
  assert.equal(
    isImplausiblyLowPrice(MAX_PLAUSIBLE_VND_PRICE + 1, [
      nullProtoA,
      nullProtoB,
    ]),
    false
  );
  assert.equal(plausibleMinPrice(Number.POSITIVE_INFINITY, []), 0);
  assert.equal(plausibleMinPrice(Number.NEGATIVE_INFINITY, []), 0);
  assert.equal(plausibleMinPrice(MAX_PLAUSIBLE_VND_PRICE + 1, []), 0);
  assert.equal(normalizeOfferId(null), '');
  assert.equal(normalizeOfferId(undefined), '');
  assert.equal(normalizeOfferId({ toString: () => 'valid-id' }), '');
}

function testObjectPrototypePollutionGuards(): void {
  const objProto = Object.prototype as Record<string, unknown>;
  try {
    objProto.price_current = 500_000;
    objProto.id = 'proto-bait';
    objProto.has = () => true;

    const missingPrice = { id: 'missing-price' } as unknown as {
      id: string;
      price_current: number;
    };
    const missingIdBait = { price_current: 500_000 } as unknown as {
      id: string;
      price_current: number;
    };
    const missingIdNormal = { price_current: 3_050_000 } as unknown as {
      id: string;
      price_current: number;
    };
    const realA = { id: 'a', price_current: 3_000_000 };
    const realB = { id: 'b', price_current: 3_100_000 };

    // Missing price_current must NOT inherit Object.prototype.price_current.
    assert.deepEqual(
      [...implausiblyLowOfferIds([missingPrice, realA, realB])],
      []
    );
    assert.equal(plausibleOffers([missingPrice, realA, realB]).length, 3);
    assert.equal(plausibleMinPrice(0, [missingPrice]), 0);
    assert.equal(isImplausiblyLowPrice(500_000, [missingPrice, realA]), false);

    // Missing id must NOT inherit Object.prototype.id.
    assert.deepEqual(
      [...implausiblyLowOfferIds([missingIdBait, realA, realB])],
      []
    );
    const baitSet = new Set(['proto-bait']);
    assert.equal(
      isOfferImplausiblyLowAgainstInStock(
        missingIdNormal,
        [realA, realB],
        baitSet
      ),
      false
    );

    // Object.prototype.has must NOT make arbitrary objects look like ReadonlySet.
    assert.equal(
      hasImplausiblyLowOfferId(
        {} as unknown as ReadonlySet<string>,
        'proto-bait'
      ),
      false
    );
    assert.equal(
      isOfferImplausiblyLowAgainstInStock(
        realA,
        [realA, realB],
        {} as unknown as ReadonlySet<string>
      ),
      false
    );

    // Native Set and custom own-has ReadonlySet still work under pollution.
    assert.equal(hasImplausiblyLowOfferId(baitSet, 'proto-bait'), true);
    assert.equal(hasImplausiblyLowOfferId(baitSet, 'other'), false);
    const customSet = { has: (id: string) => id === 'custom-bait' };
    assert.equal(
      hasImplausiblyLowOfferId(
        customSet as unknown as ReadonlySet<string>,
        'custom-bait'
      ),
      true
    );
    assert.equal(
      hasImplausiblyLowOfferId(
        customSet as unknown as ReadonlySet<string>,
        'other'
      ),
      false
    );
  } finally {
    delete objProto.price_current;
    delete objProto.id;
    delete objProto.has;
  }
}

function testSparseArraysAndArrayPrototypePollution(): void {
  const arrProto = Array.prototype as unknown as Record<number, unknown>;
  const objProto = Object.prototype as Record<number, unknown>;

  try {
    arrProto[0] = 500_000;
    objProto[1] = 500_000;

    const sparsePrices = new Array<number>(4);
    sparsePrices[2] = 3_000_000;
    sparsePrices[3] = 3_100_000;
    assert.equal(implausiblyLowIndexes(sparsePrices).size, 0);

    const sparseWithOwnBait = new Array<number>(5);
    sparseWithOwnBait[2] = 500_000;
    sparseWithOwnBait[3] = 3_000_000;
    sparseWithOwnBait[4] = 3_100_000;
    assert.deepEqual([...implausiblyLowIndexes(sparseWithOwnBait)], [2]);
  } finally {
    delete arrProto[0];
    delete objProto[1];
  }

  try {
    arrProto[0] = { id: 'arr-proto-bait', price_current: 500_000 };
    objProto[1] = { id: 'obj-proto-bait', price_current: 500_000 };

    const sparseOffers = new Array<{ id: string; price_current: number }>(4);
    sparseOffers[2] = { id: 'a', price_current: 3_000_000 };
    sparseOffers[3] = { id: 'b', price_current: 3_100_000 };

    assert.deepEqual([...implausiblyLowOfferIds(sparseOffers)], []);
    assert.deepEqual(
      plausibleOffers(sparseOffers).map((o) => o.id),
      ['a', 'b']
    );
    assert.equal(plausibleMinPrice(0, sparseOffers), 3_000_000);
    assert.equal(isImplausiblyLowPrice(500_000, sparseOffers), true);
    assert.equal(
      isOfferImplausiblyLowAgainstInStock(
        { id: 'sold-out', price_current: 500_000 },
        sparseOffers
      ),
      true
    );
    assert.equal(
      isOfferImplausiblyLowAgainstInStock(
        { id: 'arr-proto-bait', price_current: 3_000_000 },
        sparseOffers
      ),
      false
    );
  } finally {
    delete arrProto[0];
    delete objProto[1];
  }
}

function testThrowingGettersAndHostileProxies(): void {
  const realA = { id: 'a', price_current: 3_000_000 };
  const realB = { id: 'b', price_current: 3_100_000 };

  const throwingPriceOffer = {
    id: 'throw-price',
    get price_current(): number {
      throw new Error('price_current getter exploded');
    },
  };
  const throwingIdBaitOffer = {
    get id(): string {
      throw new Error('id getter exploded');
    },
    price_current: 500_000,
  };

  assert.deepEqual(
    [...implausiblyLowOfferIds([throwingPriceOffer, realA, realB])],
    []
  );
  assert.equal(plausibleOffers([throwingPriceOffer, realA, realB]).length, 3);
  assert.equal(
    plausibleMinPrice(0, [throwingPriceOffer, realA, realB]),
    3_000_000
  );
  assert.equal(
    isImplausiblyLowPrice(500_000, [throwingPriceOffer, realA, realB]),
    true
  );

  // Throwing id getter does not crash; bait offer is still dropped from plausibleOffers
  // and still flagged by price in isOfferImplausiblyLowAgainstInStock.
  assert.deepEqual(
    [...implausiblyLowOfferIds([throwingIdBaitOffer, realA, realB])],
    []
  );
  assert.deepEqual(
    plausibleOffers([throwingIdBaitOffer, realA, realB]).map((o) => o.id),
    ['a', 'b']
  );
  assert.equal(
    isOfferImplausiblyLowAgainstInStock(throwingIdBaitOffer, [realA, realB]),
    true
  );
  assert.equal(
    isOfferImplausiblyLowAgainstInStock(throwingPriceOffer, [
      throwingPriceOffer,
      realA,
      realB,
    ]),
    false
  );

  // Array with a throwing element getter at index 0.
  const hostilePrices: number[] = [0, 500_000, 3_000_000, 3_100_000];
  Object.defineProperty(hostilePrices, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('index 0 getter exploded');
    },
  });
  assert.deepEqual([...implausiblyLowIndexes(hostilePrices)], [1]);

  const hostileOffers: { id: string; price_current: number }[] = [
    realA,
    { id: 'bait', price_current: 500_000 },
    realA,
    realB,
  ];
  Object.defineProperty(hostileOffers, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('offer index 0 getter exploded');
    },
  });
  assert.deepEqual([...implausiblyLowOfferIds(hostileOffers)], ['bait']);
  assert.deepEqual(
    plausibleOffers(hostileOffers).map((o) => o.id),
    ['a', 'b']
  );
  assert.equal(plausibleMinPrice(0, hostileOffers), 3_000_000);
  assert.equal(isImplausiblyLowPrice(500_000, hostileOffers), true);

  // Throwing flaggedIds getter and throwing has() method.
  const throwingHasGetter = {};
  Object.defineProperty(throwingHasGetter, 'has', {
    enumerable: true,
    get() {
      throw new Error('has getter exploded');
    },
  });
  assert.equal(
    hasImplausiblyLowOfferId(
      throwingHasGetter as unknown as ReadonlySet<string>,
      'bait'
    ),
    false
  );
  const throwingHasMethod = {
    has(): boolean {
      throw new Error('has() exploded');
    },
  };
  assert.equal(
    hasImplausiblyLowOfferId(
      throwingHasMethod as unknown as ReadonlySet<string>,
      'bait'
    ),
    false
  );
  assert.equal(
    isOfferImplausiblyLowAgainstInStock(
      { id: 'bait', price_current: 500_000 },
      [realA, realB],
      throwingHasMethod as unknown as ReadonlySet<string>
    ),
    true
  );

  // Hostile Proxy throwing on getPrototypeOf and own-property traps.
  const hostileProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf exploded');
      },
      getOwnPropertyDescriptor() {
        throw new Error('getOwnPropertyDescriptor exploded');
      },
    }
  ) as unknown as { id: string; price_current: number };
  assert.deepEqual(
    plausibleOffers([hostileProxy, realA, realB]).map((o) => o.id),
    ['a', 'b']
  );
  assert.equal(
    isOfferImplausiblyLowAgainstInStock(hostileProxy, [realA, realB]),
    false
  );
}

function testMalformedAndNonPlainInputs(): void {
  const realA = { id: 'a', price_current: 3_000_000 };
  const realB = { id: 'b', price_current: 3_100_000 };

  // Non-array inputs.
  const arrayLike = { length: 3, 0: 500_000, 1: 3_000_000, 2: 3_100_000 };
  for (const badArr of [null, undefined, {}, '123', 42, new Set(), arrayLike]) {
    assert.equal(implausiblyLowIndexes(badArr as never).size, 0);
    assert.deepEqual(plausibleOffers(badArr as never), []);
    assert.equal(implausiblyLowOfferIds(badArr as never).size, 0);
    assert.equal(isImplausiblyLowPrice(500_000, badArr as never), false);
    assert.equal(plausibleMinPrice(2_500_000, badArr as never), 2_500_000);
    assert.equal(
      isOfferImplausiblyLowAgainstInStock(
        { id: 'x', price_current: 500_000 },
        badArr as never
      ),
      false
    );
  }

  // Non-plain objects with own or inherited price_current/id are rejected.
  class CustomOffer {
    id = 'class-bait';
    price_current = 500_000;
  }
  const dateWithProps = Object.assign(new Date(), {
    id: 'date-bait',
    price_current: 500_000,
  });
  const inheritedRecord = Object.create({
    id: 'inherited-bait',
    price_current: 500_000,
  });
  const mapWithProps = Object.assign(new Map(), {
    id: 'map-bait',
    price_current: 500_000,
  });

  const mixed = [
    null,
    undefined,
    'string',
    123,
    [],
    new CustomOffer(),
    dateWithProps,
    inheritedRecord,
    mapWithProps,
    realA,
    realB,
  ] as unknown as { id: string; price_current: number }[];

  assert.deepEqual(
    plausibleOffers(mixed).map((o) => o.id),
    ['a', 'b']
  );
  assert.deepEqual([...implausiblyLowOfferIds(mixed)], []);
  assert.equal(plausibleMinPrice(0, mixed), 3_000_000);
  assert.equal(
    isOfferImplausiblyLowAgainstInStock(
      new CustomOffer(),
      [realA, realB],
      new Set(['class-bait'])
    ),
    false
  );
  assert.equal(
    isOfferImplausiblyLowAgainstInStock(
      dateWithProps as unknown as { id: string; price_current: number },
      [realA, realB]
    ),
    false
  );
  assert.equal(
    hasImplausiblyLowOfferId(
      new Map([['bait', true]]) as unknown as ReadonlySet<string>,
      'bait'
    ),
    false
  );
}

testNullProtoAndNumberGuards();
testObjectPrototypePollutionGuards();
testSparseArraysAndArrayPrototypePollution();
testThrowingGettersAndHostileProxies();
testMalformedAndNonPlainInputs();
console.warn('shared-data offer-plausibility tests passed');
