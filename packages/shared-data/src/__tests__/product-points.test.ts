import assert from 'node:assert/strict';
import {
  aggregateProductPoints,
  assignPointCriterion,
  decayedWeight,
  pointTokens,
  wordOverlap,
  type PointLine,
  type ProductPointsOptions,
} from '../rules/index.js';

const NOW = new Date('2026-12-06T00:00:00Z');
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

let seq = 0;
function makeLine(
  writerId: string,
  kind: 'pro' | 'con',
  body: string,
  extra: Partial<PointLine> = {}
): PointLine {
  seq += 1;
  return {
    id: `pp-${seq}`,
    reviewId: `rev-${writerId}-${seq}`,
    writerId,
    kind,
    criterionKey: null,
    body,
    weight: 1,
    isExpert: false,
    writtenAt: NOW.toISOString(),
    ...extra,
  };
}

function testObjectPrototypePollutionGuards(): void {
  const proto = Object.prototype as Record<string, unknown>;
  const pollutedKeys = [
    'isExpert',
    'method',
    'hideAiLines',
    'weight',
    'kind',
    'id',
    'reviewId',
    'writerId',
    'body',
    'writtenAt',
    'criterionKey',
    'criteriaVersion',
    'battery',
    'inheritedKey',
  ] as const;

  try {
    proto.isExpert = true;
    proto.method = 'ai';
    proto.hideAiLines = true;
    proto.weight = 3;
    proto.kind = 'pro';
    proto.id = 'proto-id';
    proto.reviewId = 'proto-rev';
    proto.writerId = 'proto-writer';
    proto.body = 'Pin trau dung ca ngay';
    proto.writtenAt = NOW.toISOString();
    proto.criterionKey = 'camera';
    proto.criteriaVersion = 1;
    proto.battery = ['fake'];
    proto.inheritedKey = 'leak';

    // Writer lines without explicit isExpert or method must not inherit polluted values.
    const w1 = {
      id: 'own-1',
      reviewId: 'r-1',
      writerId: 'u-1',
      kind: 'pro',
      criterionKey: null,
      body: 'Pin trâu dùng cả ngày',
      weight: 1,
      writtenAt: NOW.toISOString(),
    } as unknown as PointLine;
    const w2 = {
      id: 'own-2',
      reviewId: 'r-2',
      writerId: 'u-2',
      kind: 'pro',
      criterionKey: null,
      body: 'Pin trâu dùng cả ngày',
      weight: 1,
      writtenAt: NOW.toISOString(),
    } as unknown as PointLine;
    const ai1 = makeLine('shop-1', 'pro', 'Pin trâu dùng cả ngày', {
      method: 'ai',
    });
    // Empty object must not inherit required fields from Object.prototype.
    const emptyLine = {} as unknown as PointLine;

    const result = aggregateProductPoints(
      'smartphones',
      [emptyLine, w1, w2, ai1],
      NOW,
      {}
    );

    assert.equal(result.clusters.length, 1);
    const cluster = result.clusters[0]!;
    assert.equal(cluster.hasExpert, false);
    assert.equal(cluster.reviewerCount, 3);
    assert.equal(cluster.aiReviewerCount, 1);
    assert.equal(result.reviewCount, 3);
    assert.equal(result.aiReviewCount, 1);
    assert.equal(Object.getPrototypeOf(result.byCriterion), null);
    assert.equal(
      (result.byCriterion as Record<string, unknown>).inheritedKey,
      undefined
    );
    assert.equal(result.byCriterion.battery?.pros.length, 1);

    // assignPointCriterion must ignore polluted prototype keys.
    for (const badKey of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'inheritedKey',
    ]) {
      assert.equal(
        assignPointCriterion('smartphones', badKey, 'hộp đẹp giao nhanh'),
        null
      );
      assert.equal(
        assignPointCriterion(badKey, null, 'hộp đẹp giao nhanh'),
        null
      );
    }
  } finally {
    for (const key of pollutedKeys) {
      delete proto[key];
    }
  }
}

function testSparseArraysAndArrayPrototypePollution(): void {
  const arrProto = Array.prototype as unknown as Record<number, unknown>;
  const original0 = Object.getOwnPropertyDescriptor(Array.prototype, 0);

  try {
    // Pollute Array.prototype[0] with a valid PointLine.
    Object.defineProperty(arrProto, 0, {
      value: makeLine('polluted-writer', 'pro', 'Pin trâu dùng cả ngày'),
      configurable: true,
      writable: true,
    });

    const sparseLines: PointLine[] = [];
    sparseLines[2] = makeLine('u-1', 'pro', 'Pin trâu dùng cả ngày');
    sparseLines[4] = makeLine('u-2', 'pro', 'Pin trâu dùng cả ngày');

    const result = aggregateProductPoints('smartphones', sparseLines, NOW);
    assert.equal(result.clusters.length, 1);
    assert.equal(result.clusters[0]!.reviewerCount, 2);
    assert.equal(result.reviewCount, 2);

    // Pollute Array.prototype[0] with a string token and test sparse wordOverlap.
    Object.defineProperty(arrProto, 0, {
      value: 'pin',
      configurable: true,
      writable: true,
    });
    const sparseA: string[] = [];
    sparseA[2] = 'camera';
    const sparseB: string[] = [];
    sparseB[1] = 'pin';
    assert.equal(wordOverlap(sparseA, sparseB), 0);

    const sparseC: string[] = [];
    sparseC[3] = 'camera';
    assert.equal(wordOverlap(sparseA, sparseC), 1);
  } finally {
    if (original0) {
      Object.defineProperty(Array.prototype, 0, original0);
    } else {
      delete arrProto[0];
    }
  }
}

function testThrowingGetters(): void {
  const valid1 = makeLine('u-1', 'pro', 'Pin trâu dùng cả ngày');
  const valid2 = makeLine('u-2', 'pro', 'Pin trâu dùng cả ngày');

  // Array with a throwing getter at index 0.
  const linesWithThrowingIndex: PointLine[] = [valid1, valid2];
  linesWithThrowingIndex.length = 3;
  Object.defineProperty(linesWithThrowingIndex, 2, {
    get() {
      throw new Error('index getter boom');
    },
    enumerable: true,
    configurable: true,
  });
  const fromThrowingIndex = aggregateProductPoints(
    'smartphones',
    linesWithThrowingIndex,
    NOW
  );
  assert.equal(fromThrowingIndex.clusters.length, 1);
  assert.equal(fromThrowingIndex.clusters[0]!.reviewerCount, 2);

  // PointLine with throwing getters on each property individually.
  const fields: readonly (keyof PointLine)[] = [
    'id',
    'reviewId',
    'writerId',
    'kind',
    'criterionKey',
    'body',
    'weight',
    'isExpert',
    'writtenAt',
    'method',
    'criteriaVersion',
  ];
  const throwingLines: PointLine[] = fields.map((field) => {
    const base = makeLine(`bad-${field}`, 'pro', 'Pin trâu dùng cả ngày');
    Object.defineProperty(base, field, {
      get() {
        throw new Error(`getter boom on ${field}`);
      },
      enumerable: true,
      configurable: true,
    });
    return base;
  });

  const result = aggregateProductPoints(
    'smartphones',
    [...throwingLines, valid1, valid2],
    NOW
  );
  assert.equal(result.clusters.length, 1);
  assert.equal(result.clusters[0]!.reviewerCount, 2);

  // Single-read getter guarantee: getter that throws on second read still succeeds.
  let bodyReads = 0;
  let weightReads = 0;
  const onceLine = makeLine('once-1', 'pro', 'Pin trâu dùng cả ngày');
  Object.defineProperty(onceLine, 'body', {
    get() {
      bodyReads += 1;
      if (bodyReads > 1) throw new Error('body read more than once');
      return 'Pin trâu dùng cả ngày';
    },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(onceLine, 'weight', {
    get() {
      weightReads += 1;
      if (weightReads > 1) throw new Error('weight read more than once');
      return 1;
    },
    enumerable: true,
    configurable: true,
  });
  const onceResult = aggregateProductPoints(
    'smartphones',
    [onceLine, valid2],
    NOW
  );
  assert.equal(onceResult.clusters.length, 1);
  assert.equal(onceResult.clusters[0]!.reviewerCount, 2);
  assert.equal(bodyReads, 1);
  assert.equal(weightReads, 1);

  // Options with throwing getter on hideAiLines.
  const badOptions: ProductPointsOptions = {};
  Object.defineProperty(badOptions, 'hideAiLines', {
    get() {
      throw new Error('options getter boom');
    },
    enumerable: true,
    configurable: true,
  });
  const aiLine = makeLine('shop-1', 'pro', 'Pin trâu dùng cả ngày', {
    method: 'ai',
  });
  const withBadOptions = aggregateProductPoints(
    'smartphones',
    [valid1, aiLine],
    NOW,
    badOptions
  );
  assert.equal(withBadOptions.clusters.length, 1);
  assert.equal(withBadOptions.clusters[0]!.reviewerCount, 2);

  // wordOverlap with throwing getter on array index.
  const badTokens: string[] = ['pin'];
  badTokens.length = 2;
  Object.defineProperty(badTokens, 1, {
    get() {
      throw new Error('token getter boom');
    },
    enumerable: true,
    configurable: true,
  });
  assert.equal(wordOverlap(badTokens, ['pin']), 1);

  // Date with throwing getTime override.
  const poisonedDate = new Date(NOW.getTime());
  Object.defineProperty(poisonedDate, 'getTime', {
    get() {
      throw new Error('getTime getter boom');
    },
    configurable: true,
  });
  assert.equal(decayedWeight(1, poisonedDate, NOW), 1);
  assert.equal(decayedWeight(1, NOW, poisonedDate), 1);
  const withPoisonedNow = aggregateProductPoints(
    'smartphones',
    [valid1, valid2],
    poisonedDate
  );
  assert.equal(withPoisonedNow.clusters.length, 1);
}

function testLoneUtf16Surrogates(): void {
  // pointTokens strips lone surrogates and keeps valid surrogate pairs intact.
  assert.deepEqual(pointTokens('Pin \uD800 trâu \uDC00 dùng cả ngày'), [
    'pin',
    'trâu',
    'dùng',
    'cả',
    'ngày',
  ]);
  assert.deepEqual(pointTokens('Pin trâu 🔋'), ['pin', 'trâu']);

  // wordOverlap strips lone surrogates and ignores resulting empty tokens.
  assert.equal(wordOverlap(['pin', '\uD800'], ['pin']), 1);
  assert.equal(wordOverlap(['\uD800'], ['\uDC00']), 0);

  // assignPointCriterion rejects lone-surrogate criterionKey and slug.
  assert.equal(
    assignPointCriterion('smartphones', 'battery\uD800', 'Camera chụp đẹp'),
    'camera'
  );
  assert.equal(
    assignPointCriterion('tvs\uD800', null, 'Chơi game PS5 mượt mà'),
    'performance'
  );

  // aggregateProductPoints drops lines with lone surrogates in id/reviewId/writerId
  // and strips lone surrogates from body/label.
  const badId = makeLine('u-bad-id', 'pro', 'Pin trâu dùng cả ngày', {
    id: 'id-\uD800-bad',
  });
  const badReviewId = makeLine('u-bad-rev', 'pro', 'Pin trâu dùng cả ngày', {
    reviewId: 'rev-\uDC00-bad',
  });
  const badWriter = makeLine('writer-\uD800', 'pro', 'Pin trâu dùng cả ngày');
  const dirtyBody1 = makeLine('u-1', 'pro', 'Pin \uD800 trâu dùng cả ngày');
  const dirtyBody2 = makeLine('u-2', 'pro', 'Pin \uDC00 trâu dùng cả ngày');

  const result = aggregateProductPoints(
    'smartphones',
    [badId, badReviewId, badWriter, dirtyBody1, dirtyBody2],
    NOW
  );
  assert.equal(result.clusters.length, 1);
  assert.equal(result.clusters[0]!.reviewerCount, 2);
  assert.equal(LONE_SURROGATE_RE.test(result.clusters[0]!.label), false);
  assert.equal(result.clusters[0]!.label, 'Pin trâu dùng cả ngày');
}

function testMalformedAndNonPlainInputs(): void {
  // pointTokens with non-string inputs including Symbol and null-proto objects.
  const throwingToString = {
    toString() {
      throw new Error('toString boom');
    },
  };
  for (const badText of [
    null,
    undefined,
    123,
    true,
    Symbol('x'),
    Object.create(null),
    throwingToString,
  ]) {
    assert.deepEqual(pointTokens(badText as unknown as string), []);
  }

  // wordOverlap with non-array and mixed-type inputs.
  assert.equal(wordOverlap(null as unknown as string[], ['pin']), 0);
  assert.equal(wordOverlap(['pin'], {} as unknown as string[]), 0);
  assert.equal(
    wordOverlap([123, null, 'pin'] as unknown as string[], ['pin']),
    1
  );

  // assignPointCriterion with malformed inputs.
  assert.equal(
    assignPointCriterion(
      123 as unknown as string,
      null,
      null as unknown as string
    ),
    null
  );
  assert.equal(
    assignPointCriterion(
      'smartphones',
      null,
      throwingToString as unknown as string
    ),
    null
  );
  assert.equal(
    assignPointCriterion('tvs', null, 'Chơi game PS5 mượt mà', Number.NaN),
    'gaming'
  );
  assert.equal(
    assignPointCriterion('tvs', null, 'Chơi game PS5 mượt mà', -1),
    'gaming'
  );

  // decayedWeight with malformed inputs.
  assert.equal(decayedWeight(Number.NaN, NOW, NOW), 0);
  assert.equal(decayedWeight(Number.POSITIVE_INFINITY, NOW, NOW), 0);
  assert.equal(decayedWeight('1' as unknown as number, NOW, NOW), 0);
  assert.equal(decayedWeight(1, new Date(Number.NaN), NOW), 0);
  assert.equal(decayedWeight(1, NOW, new Date(Number.NaN)), 0);
  assert.equal(decayedWeight(1, null as unknown as Date, NOW), 0);
  assert.equal(decayedWeight(1, NOW, NOW.toISOString() as unknown as Date), 0);

  // aggregateProductPoints with non-array lines and invalid now.
  const nonArrayRes = aggregateProductPoints(
    'smartphones',
    null as unknown as PointLine[],
    NOW
  );
  assert.equal(nonArrayRes.clusters.length, 0);
  assert.equal(Object.getPrototypeOf(nonArrayRes.byCriterion), null);
  assert.equal(nonArrayRes.updatedAt, NOW);

  const invalidNowRes = aggregateProductPoints(
    'smartphones',
    [makeLine('u-1', 'pro', 'Pin trâu dùng cả ngày')],
    new Date(Number.NaN)
  );
  assert.equal(invalidNowRes.clusters.length, 0);
  assert.equal(Number.isNaN(invalidNowRes.updatedAt.getTime()), true);

  const nonDateNowRes = aggregateProductPoints(
    'smartphones',
    [makeLine('u-1', 'pro', 'Pin trâu dùng cả ngày')],
    NOW.toISOString() as unknown as Date
  );
  assert.equal(nonDateNowRes.clusters.length, 0);
  assert.equal(Number.isNaN(nonDateNowRes.updatedAt.getTime()), true);

  // Non-plain PointLine elements (class instances, arrays, primitives, null) are skipped;
  // null-prototype plain PointLine and options are accepted.
  class FakeLine {
    id = 'fake-1';
    reviewId = 'fake-rev-1';
    writerId = 'fake-w-1';
    kind = 'pro' as const;
    criterionKey = null;
    body = 'Pin trâu dùng cả ngày';
    weight = 1;
    isExpert = false;
    writtenAt = NOW.toISOString();
  }
  const nullProtoLine = Object.assign(
    Object.create(null) as Record<string, unknown>,
    makeLine('u-null-1', 'pro', 'Pin trâu dùng cả ngày')
  ) as unknown as PointLine;
  const nullProtoLine2 = Object.assign(
    Object.create(null) as Record<string, unknown>,
    makeLine('u-null-2', 'pro', 'Pin trâu dùng cả ngày')
  ) as unknown as PointLine;
  const nonBoolExpert = makeLine(
    'u-nonbool',
    'pro',
    'Màn hình sáng ngoài trời',
    {
      isExpert: 'yes' as unknown as boolean,
    }
  );
  const emptyId = makeLine('u-empty-id', 'pro', 'Pin trâu dùng cả ngày', {
    id: '   ',
  });
  const emptyRev = makeLine('u-empty-rev', 'pro', 'Pin trâu dùng cả ngày', {
    reviewId: '',
  });
  const nonStringBody = makeLine(
    'u-bad-body',
    'pro',
    1234567 as unknown as string
  );

  const mixed = aggregateProductPoints(
    'smartphones',
    [
      null as unknown as PointLine,
      undefined as unknown as PointLine,
      42 as unknown as PointLine,
      [] as unknown as PointLine,
      new Date() as unknown as PointLine,
      new FakeLine() as unknown as PointLine,
      emptyId,
      emptyRev,
      nonStringBody,
      nullProtoLine,
      nullProtoLine2,
      nonBoolExpert,
    ],
    NOW,
    Object.assign(Object.create(null) as Record<string, unknown>, {
      hideAiLines: false,
    }) as ProductPointsOptions
  );
  assert.equal(mixed.clusters.length, 2);
  const batteryCluster = mixed.clusters.find(
    (cl) => cl.criterionKey === 'battery'
  )!;
  assert.equal(batteryCluster.reviewerCount, 2);
  assert.equal(batteryCluster.visible, true);
  const displayCluster = mixed.clusters.find(
    (cl) => cl.criterionKey === 'display'
  )!;
  assert.equal(displayCluster.hasExpert, false);
  assert.equal(displayCluster.visible, false);
}

testObjectPrototypePollutionGuards();
testSparseArraysAndArrayPrototypePollution();
testThrowingGetters();
testLoneUtf16Surrogates();
testMalformedAndNonPlainInputs();
console.warn('shared-data product-points guard tests passed');
