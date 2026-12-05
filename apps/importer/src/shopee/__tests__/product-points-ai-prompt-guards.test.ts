/**
 * Hardening tests for DOS/Rate#2947: prototype pollution, throwing getters,
 * sparse arrays, null-prototype inputs, non-plain objects, unsafe keys,
 * non-finite numbers, malformed/oversized LLM JSON payloads, and dist exports
 * for product-points-ai-prompt.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import type { PointCluster, PointKind, PointLine } from '@repo/shared-data/rules';
import {
  PRODUCT_POINTS_AI_SCHEMA,
  buildProductPointsAiMessages,
  formatGroundedProductVerdict,
  mergeAndSelectAiProductPoints,
  parseProductPointsAiResponse,
  resolveGroundedClusterLabel,
  type AiClusterRewrite,
} from '../product-points-ai-prompt.js';

const NOW = new Date('2026-11-14T10:00:00.000Z');

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  if (Object.hasOwn(objectEntries, 'then')) {
    throw new Error('Never define "then" on Object.prototype across await/node:test.');
  }
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  const toSafeDescriptor = (raw: unknown): PropertyDescriptor => {
    const d = Object.create(null) as PropertyDescriptor;
    if (
      raw &&
      typeof raw === 'object' &&
      (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
    ) {
      const src = raw as PropertyDescriptor;
      if (Object.hasOwn(src, 'configurable')) d.configurable = src.configurable;
      if (Object.hasOwn(src, 'enumerable')) d.enumerable = src.enumerable;
      if (Object.hasOwn(src, 'writable')) d.writable = src.writable;
      if (Object.hasOwn(src, 'value')) d.value = src.value;
      if (Object.hasOwn(src, 'get')) d.get = src.get;
      if (Object.hasOwn(src, 'set')) d.set = src.set;
      return d;
    }
    d.value = raw;
    d.configurable = true;
    d.writable = true;
    return d;
  };

  try {
    for (const [key, raw] of Object.entries(arrayEntries)) {
      Object.defineProperty(Array.prototype, key, toSafeDescriptor(raw));
    }
    for (const [key, raw] of Object.entries(objectEntries)) {
      Object.defineProperty(Object.prototype, key, toSafeDescriptor(raw));
    }
    return await fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
}

function withThrowingGetter<T extends object>(target: T, key: string | number): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${String(key)} exploded`);
    },
  });
  return target;
}

class CustomCluster {
  key = 'custom:pro:1';
  criterionKey = 'battery';
  kind = 'pro' as const;
  label = 'pin trau dung lau';
  support = 2;
  reviewerCount = 2;
  aiReviewerCount = 0;
  hasExpert = false;
  firstSeen = NOW;
  lastSeen = NOW;
  lineIds = ['l1', 'l2'];
  visible = true;
}

class CustomLine {
  id = 'l1';
  reviewId = 'r1';
  writerId = 'w1';
  kind = 'pro' as const;
  criterionKey = 'battery';
  body = 'pin trau dung lau';
  weight = 1;
  isExpert = false;
  writtenAt = NOW;
  method = 'writer' as const;
}

class CustomReadonlyMap {
  constructor(private readonly entry: PointLine) {}

  get(id: string): PointLine | undefined {
    return id === this.entry.id ? this.entry : undefined;
  }
}

function makeLine(
  id: string,
  writerId: string,
  kind: PointKind,
  criterionKey: string | null,
  body: string,
  overrides: Partial<PointLine> = {}
): PointLine {
  return {
    id,
    reviewId: writerId,
    writerId,
    kind,
    criterionKey,
    body,
    weight: 1,
    isExpert: false,
    writtenAt: NOW,
    method: 'writer',
    ...overrides,
  };
}

function makeCluster(
  key: string,
  criterionKey: string | null,
  kind: PointKind,
  label: string,
  lineIds: string[],
  overrides: Partial<PointCluster> = {}
): PointCluster {
  return {
    key,
    criterionKey,
    kind,
    label,
    support: 2,
    reviewerCount: 2,
    aiReviewerCount: 0,
    hasExpert: false,
    firstSeen: NOW,
    lastSeen: NOW,
    lineIds,
    visible: true,
    ...overrides,
  };
}

test('resolveGroundedClusterLabel guards sparse rawLines, throwing getters, non-strings, invalid kind, oversized input, and Array.prototype pollution', async () => {
  // Non-string rawClusterLabel falls back safely without throwing on .trim()
  for (const badFallback of [null, undefined, 42, {}, []]) {
    assert.equal(
      resolveGroundedClusterLabel(null, badFallback as unknown as string, ['pin trau'], 'pro'),
      ''
    );
  }

  // Non-array rawLines fails closed to rawClusterLabel
  for (const badLines of [null, undefined, 42, 'pin trau', {}, { length: 1, 0: 'pin trau' }]) {
    assert.equal(
      resolveGroundedClusterLabel(
        'Pin trau dung lau',
        'pin trau',
        badLines as unknown as readonly string[],
        'pro'
      ),
      'pin trau'
    );
  }

  // Invalid kind falls back safely
  assert.equal(
    resolveGroundedClusterLabel(
      'Pin trau dung lau',
      'pin trau',
      ['pin trau dung lau'],
      'neutral' as unknown as PointKind
    ),
    'pin trau'
  );

  // Oversized aiSentence (> 16384 chars) falls back without scanning full string
  assert.equal(
    resolveGroundedClusterLabel(
      `${'pin trau '.repeat(2500)}[link-removed]`,
      'pin trau',
      ['pin trau'],
      'pro'
    ),
    'pin trau'
  );

  // Lone UTF-16 surrogates in rawClusterLabel are healed
  const healedFallback = resolveGroundedClusterLabel(null, 'pin trau \uD800', ['pin trau'], 'pro');
  assert.equal((healedFallback as string & { isWellFormed(): boolean }).isWellFormed(), true);

  // Sparse rawLines + polluted Array.prototype[0] cannot supply tokens/digits
  await withPollutedPrototypes(
    {},
    {
      0: 'pin trau dung lau 67W',
      1: 'sac nhanh 67W',
    },
    () => {
      const sparseLines = new Array<string>(2);
      assert.equal(
        resolveGroundedClusterLabel('Pin trau dung lau 67W', 'pin trau', sparseLines, 'pro'),
        'pin trau'
      );

      // Array with throwing index getter and non-string items still uses valid dense string elements
      const mixedLines = ['pin trau dung lau', 123, null, {}] as unknown as string[];
      withThrowingGetter(mixedLines, 2);
      assert.equal(
        resolveGroundedClusterLabel('Pin trau dung lau', 'pin trau', mixedLines, 'pro'),
        'Pin trau dung lau'
      );
    }
  );
});

test('mergeAndSelectAiProductPoints guards invalid now, non-plain/null-proto inputs, sparse arrays, throwing getters, prototype pollution, and non-finite numbers', async () => {
  const emptyByCritCheck = (res: ReturnType<typeof mergeAndSelectAiProductPoints>) => {
    assert.deepEqual(res.shown, []);
    assert.deepEqual(res.summary, { pros: [], cons: [] });
    assert.equal(Object.getPrototypeOf(res.byCriterion), null);
    assert.equal(Object.keys(res.byCriterion).length, 0);
  };

  // Invalid `now` fails closed cleanly
  for (const badNow of [
    new Date('invalid'),
    null,
    undefined,
    '2026-11-14T10:00:00.000Z',
    123,
    {},
  ]) {
    emptyByCritCheck(mergeAndSelectAiProductPoints([], [], [], badNow as unknown as Date));
  }

  // Non-array clusters/lines/rewrites fail safely
  emptyByCritCheck(
    mergeAndSelectAiProductPoints(
      null as unknown as PointCluster[],
      null as unknown as PointLine[],
      null as unknown as AiClusterRewrite[],
      NOW
    )
  );

  // Non-plain and malformed clusters/lines/rewrites are skipped; valid null-prototype entries succeed
  const validLine1 = Object.assign(
    Object.create(null),
    makeLine('l1', 'w1', 'pro', 'battery', 'pin trau dung lau')
  ) as PointLine;
  const validLine2 = Object.assign(
    Object.create(null),
    makeLine('l2', 'w2', 'pro', 'battery', 'pin trau dung lau')
  ) as PointLine;
  const badWeightLine = makeLine('l3', 'w3', 'pro', 'battery', 'pin trau dung lau', {
    weight: Number.NaN,
  });
  const infWeightLine = makeLine('l4', 'w4', 'pro', 'battery', 'pin trau dung lau', {
    weight: Number.POSITIVE_INFINITY,
  });
  const badDateLine = makeLine('l5', 'w5', 'pro', 'battery', 'pin trau dung lau', {
    writtenAt: 'not-a-date',
  });
  const ctrlDateLine = makeLine('l6', 'w6', 'pro', 'battery', 'pin trau dung lau', {
    writtenAt: '2026-11-14T10:00:00Z\u0000',
  });
  const throwingLine = withThrowingGetter(
    makeLine('l-throw', 'w7', 'pro', 'battery', 'pin trau') as unknown as Record<string, unknown>,
    'weight'
  );

  const nullProtoCluster = Object.assign(
    Object.create(null),
    makeCluster('battery:pro:l1', 'battery', 'pro', 'pin trau dung lau', [
      'l1',
      'l2',
      'l3',
      'l4',
      'l5',
      'l6',
      'l-throw',
    ])
  ) as PointCluster;
  // Cluster with non-finite stats / invalid lastSeen is sanitized cleanly before rankClusters
  const secondNullProtoCluster = Object.assign(
    Object.create(null),
    makeCluster('battery:pro:l2', 'battery', 'pro', 'pin ben ca ngay', ['l1', 'l2'], {
      support: Number.NaN,
      reviewerCount: Number.POSITIVE_INFINITY,
      lastSeen: new Date('invalid'),
    })
  ) as PointCluster;
  const throwingCluster = withThrowingGetter(
    makeCluster('bad:pro:1', 'battery', 'pro', 'ok', ['l1']) as unknown as Record<string, unknown>,
    'visible'
  );
  const protoThrowProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf trap exploded');
      },
    }
  );

  const sparseClusters = new Array<PointCluster>(8);
  sparseClusters[1] = nullProtoCluster;
  sparseClusters[2] = secondNullProtoCluster;
  sparseClusters[3] = new CustomCluster() as unknown as PointCluster;
  sparseClusters[4] = throwingCluster as unknown as PointCluster;
  sparseClusters[5] = new Date() as unknown as PointCluster;
  sparseClusters[6] = protoThrowProxy as unknown as PointCluster;

  const sparseLines = new Array<PointLine>(10);
  sparseLines[1] = validLine1;
  sparseLines[2] = validLine2;
  sparseLines[3] = badWeightLine;
  sparseLines[4] = infWeightLine;
  sparseLines[5] = badDateLine;
  sparseLines[6] = ctrlDateLine;
  sparseLines[7] = new CustomLine() as unknown as PointLine;
  sparseLines[8] = throwingLine as unknown as PointLine;

  const throwingRewrite = withThrowingGetter(
    { clusterKeys: ['battery:pro:l2'] } as Record<string, unknown>,
    'sentence'
  );
  const nullProtoRewrite = Object.assign(Object.create(null), {
    clusterKeys: ['battery:pro:l1'],
    sentence: 'Pin trau dung bền lau',
  }) as AiClusterRewrite;

  const throwingIndexClusters: PointCluster[] = [nullProtoCluster];
  withThrowingGetter(throwingIndexClusters, 0);
  emptyByCritCheck(
    mergeAndSelectAiProductPoints(throwingIndexClusters, [validLine1, validLine2], [], NOW)
  );

  await withPollutedPrototypes(
    {
      visible: true,
      key: 'polluted:pro:1',
      kind: 'pro',
      label: 'Polluted prototype cluster',
      lineIds: ['l1', 'l2'],
      clusterKeys: ['battery:pro:l2'],
      sentence: 'Polluted prototype sentence',
      weight: 99,
      writerId: 'polluted-writer',
      writtenAt: NOW,
      isExpert: true,
      method: 'writer',
    },
    {
      0: makeCluster('arr-proto:pro:0', 'battery', 'pro', 'polluted-arr-0', ['l1', 'l2']),
      1: 'polluted-arr-elem',
    },
    () => {
      const merged = mergeAndSelectAiProductPoints(
        sparseClusters,
        sparseLines,
        [
          null as unknown as AiClusterRewrite,
          throwingRewrite as unknown as AiClusterRewrite,
          nullProtoRewrite,
          {} as unknown as AiClusterRewrite,
        ],
        NOW
      );
      assert.equal(Object.getPrototypeOf(merged.byCriterion), null);
      assert.equal(merged.byCriterion.battery?.pros.length, 2);
      assert.equal(merged.byCriterion.battery?.pros[0]?.label, 'Pin trau dung bền lau');
      assert.equal(merged.byCriterion.battery?.pros[1]?.label, 'pin ben ca ngay');
      assert.equal(merged.byCriterion.battery?.pros[0]?.reviewerCount, 2);
      assert.equal(merged.byCriterion.battery?.pros[0]?.support, 2);
      assert.equal(merged.shown.length, 2);
    }
  );
});

test('mergeAndSelectAiProductPoints preserves unsafe criterion keys on null-prototype byCriterion without polluting Object.prototype', () => {
  const unsafeCrits = ['__proto__', 'constructor', 'prototype', 'toString'] as const;
  const lines: PointLine[] = [];
  const clusters: PointCluster[] = [];
  unsafeCrits.forEach((crit, i) => {
    const id1 = `u-${i}-1`;
    const id2 = `u-${i}-2`;
    lines.push(
      makeLine(id1, 'w1', 'pro', crit, 'pin trau dung lau'),
      makeLine(id2, 'w2', 'pro', crit, 'pin trau dung lau')
    );
    clusters.push(makeCluster(`k-${i}`, crit, 'pro', 'pin trau dung lau', [id1, id2]));
  });

  const merged = mergeAndSelectAiProductPoints(clusters, lines, [], NOW);
  assert.equal(Object.getPrototypeOf(merged.byCriterion), null);
  for (const crit of unsafeCrits) {
    assert.equal(merged.byCriterion[crit]?.pros.length, 1);
  }
  assert.equal(({} as Record<string, unknown>).pros, undefined);
});

test('formatGroundedProductVerdict guards non-plain inputs, invalid dates/counts, sparse summaries, throwing getters, oversized verdicts, and prototype pollution', async () => {
  const validPro = makeCluster('battery:pro:1', 'battery', 'pro', 'Pin trau dung lau', ['l1']);
  const validCon = makeCluster('thermals:con:1', 'thermals', 'con', 'May hoi nong', ['l2']);

  for (const badInput of [
    null,
    undefined,
    'verdict',
    42,
    [],
    new Date(),
    new Map(),
    new CustomCluster(),
  ]) {
    assert.equal(
      formatGroundedProductVerdict(
        badInput as unknown as Parameters<typeof formatGroundedProductVerdict>[0]
      ),
      null
    );
  }

  // Invalid reviewCount or updatedAt returns null
  for (const badCount of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '2',
  ]) {
    assert.equal(
      formatGroundedProductVerdict({
        summary: { pros: [validPro], cons: [] },
        reviewCount: badCount as unknown as number,
        updatedAt: NOW,
      }),
      null
    );
  }

  for (const badDate of [new Date('invalid'), null, undefined, '2026-11-14', {}]) {
    assert.equal(
      formatGroundedProductVerdict({
        summary: { pros: [validPro], cons: [] },
        reviewCount: 3,
        updatedAt: badDate as unknown as Date,
      }),
      null
    );
  }

  // Throwing getters on required fields return null; throwing getter on aiVerdict falls back
  for (const reqField of ['reviewCount', 'updatedAt', 'summary'] as const) {
    const obj: Record<string, unknown> = {
      summary: { pros: [validPro], cons: [] },
      reviewCount: 3,
      updatedAt: NOW,
    };
    withThrowingGetter(obj, reqField);
    assert.equal(
      formatGroundedProductVerdict(
        obj as unknown as Parameters<typeof formatGroundedProductVerdict>[0]
      ),
      null
    );
  }

  const throwingAiVerdictObj: Record<string, unknown> = {
    summary: { pros: [validPro], cons: [validCon] },
    reviewCount: 4,
    updatedAt: NOW,
  };
  withThrowingGetter(throwingAiVerdictObj, 'aiVerdict');
  assert.equal(
    formatGroundedProductVerdict(
      throwingAiVerdictObj as unknown as Parameters<typeof formatGroundedProductVerdict>[0]
    ),
    'Điểm cộng: Pin trau dung lau. Điểm trừ: May hoi nong. Cập nhật 14/11/2026 - Tóm tắt từ 4 review'
  );

  // Oversized aiVerdict (> 16384 chars) falls back safely
  assert.equal(
    formatGroundedProductVerdict({
      aiVerdict: `${'Pin trau dung lau '.repeat(1200)}[link-removed]`,
      summary: { pros: [validPro], cons: [] },
      reviewCount: 2,
      updatedAt: NOW,
    }),
    'Điểm cộng: Pin trau dung lau. Cập nhật 14/11/2026 - Tóm tắt từ 2 review'
  );

  // Sparse summary arrays, throwing cluster label getter, null-prototype input, and polluted prototypes
  await withPollutedPrototypes(
    {
      aiVerdict: 'Pin trau dung lau.',
      reviewCount: 99,
      updatedAt: NOW,
      summary: { pros: [validPro], cons: [] },
      pros: [validPro],
      cons: [validCon],
      label: 'Polluted label',
    },
    {
      0: validPro,
    },
    () => {
      // Empty summary object cannot inherit Object.prototype.pros
      assert.equal(
        formatGroundedProductVerdict({
          summary: {} as unknown as { pros: PointCluster[]; cons: PointCluster[] },
          reviewCount: 2,
          updatedAt: NOW,
        }),
        null
      );

      // Sparse pros/cons with throwing cluster getter skips holes and poisoned entries
      const sparsePros = new Array<PointCluster>(3);
      sparsePros[1] = withThrowingGetter(
        {} as Record<string, unknown>,
        'label'
      ) as unknown as PointCluster;
      sparsePros[2] = Object.assign(Object.create(null), validPro) as PointCluster;
      const nullProtoInput = Object.assign(Object.create(null), {
        aiVerdict: 'Pin trau dung lau \uD800',
        summary: Object.assign(Object.create(null), {
          pros: sparsePros,
          cons: [],
        }),
        reviewCount: 5,
        updatedAt: NOW,
      }) as Parameters<typeof formatGroundedProductVerdict>[0];

      const out = formatGroundedProductVerdict(nullProtoInput);
      assert.ok(out);
      assert.equal((out as string & { isWellFormed(): boolean }).isWellFormed(), true);
      assert.ok(out.endsWith('Cập nhật 14/11/2026 - Tóm tắt từ 5 review'));
    }
  );
});

test('buildProductPointsAiMessages guards invalid categorySlug, sparse clusters/lineIds, throwing getters, non-Map linesById, and prototype pollution', async () => {
  const validCluster = Object.assign(
    Object.create(null),
    makeCluster('battery:pro:1', 'battery', 'pro', 'pin trau \uD800', ['l1', 'l2', 'l-missing'])
  ) as PointCluster;
  const sparseClusters = new Array<PointCluster>(4);
  sparseClusters[1] = validCluster;
  sparseClusters[2] = withThrowingGetter(
    makeCluster('throw:pro:1', 'battery', 'pro', 'bad', ['l1']) as unknown as Record<
      string,
      unknown
    >,
    'label'
  ) as unknown as PointCluster;
  sparseClusters[3] = new CustomCluster() as unknown as PointCluster;

  const validLine = Object.assign(
    Object.create(null),
    makeLine('l1', 'w1', 'pro', 'battery', 'pin trau ca ngay \uD800')
  ) as PointLine;
  const throwingBodyLine = withThrowingGetter(
    makeLine('l2', 'w2', 'pro', 'battery', 'ok') as unknown as Record<string, unknown>,
    'body'
  ) as unknown as PointLine;

  const linesMap = new Map<string, PointLine>([
    ['l1', validLine],
    ['l2', throwingBodyLine],
  ]);

  await withPollutedPrototypes(
    {
      visible: true,
      key: 'polluted-key',
      criterionKey: 'polluted',
      kind: 'pro',
      label: 'polluted label',
      lineIds: ['l1'],
      body: 'polluted body',
      get: () => ({ body: 'polluted map get' }),
    },
    {
      0: validCluster,
    },
    () => {
      // Non-Map {} linesById does NOT invoke polluted Object.prototype.get
      const msgsWithPlainObjMap = buildProductPointsAiMessages(
        123 as unknown as string,
        sparseClusters,
        {} as unknown as ReadonlyMap<string, PointLine>
      );
      const parsedPlain = JSON.parse(msgsWithPlainObjMap[1].content) as {
        clusters: Array<{ key: string; label: string; samples: string[] }>;
      };
      assert.equal(parsedPlain.clusters.length, 1);
      assert.equal(parsedPlain.clusters[0]?.key, 'battery:pro:1');
      assert.equal(parsedPlain.clusters[0]?.samples.length, 0);
      assert.equal(
        (parsedPlain.clusters[0]!.label as string & { isWellFormed(): boolean }).isWellFormed(),
        true
      );

      // Real Map works even when Object.prototype.get is polluted, and skips throwing line.body
      const msgsWithRealMap = buildProductPointsAiMessages('smartphones', sparseClusters, linesMap);
      const parsedReal = JSON.parse(msgsWithRealMap[1].content) as {
        clusters: Array<{ key: string; samples: string[] }>;
      };
      assert.equal(parsedReal.clusters.length, 1);
      assert.equal(parsedReal.clusters[0]?.samples.length, 1);
      assert.equal(
        (
          parsedReal.clusters[0]!.samples[0]! as string & { isWellFormed(): boolean }
        ).isWellFormed(),
        true
      );

      // Custom class-based ReadonlyMap works cleanly
      const msgsWithCustomMap = buildProductPointsAiMessages(
        'smartphones',
        [validCluster],
        new CustomReadonlyMap(validLine) as unknown as ReadonlyMap<string, PointLine>
      );
      const parsedCustom = JSON.parse(msgsWithCustomMap[1].content) as {
        clusters: Array<{ samples: string[] }>;
      };
      assert.equal(parsedCustom.clusters[0]?.samples.length, 1);
    }
  );
});

test('parseProductPointsAiResponse guards huge payloads, prototype keys in JSON.parse, prototype pollution, and malformed JSON', async () => {
  // Huge payload (> 1,000,000 chars) is rejected before JSON.parse
  const hugePayload = `{"groups":[],"verdict":"${'a'.repeat(1_000_050)}"}`;
  assert.throws(() => parseProductPointsAiResponse(hugePayload), /exceeds maximum allowed size/);

  // Prototype keys inside JSON payload do not leak or poison parsed output
  const protoJson =
    '{"__proto__":{"groups":[{"cluster_keys":["evil"],"sentence":"evil"}],"verdict":"evil"},' +
    '"constructor":{"prototype":{"pwn":true}},' +
    '"prototype":{"pwn":true},' +
    '"toString":"evil",' +
    '"groups":[{"__proto__":{"sentence":"evil"},"constructor":{"x":1},"cluster_keys":["c1",123,"c2"],"sentence":"Pin trau dung lau"},' +
    '{"__proto__":{"cluster_keys":["evil"]}}],' +
    '"verdict":"Pin trau dung lau."}';

  const parsedProto = parseProductPointsAiResponse(protoJson);
  assert.deepEqual(parsedProto, {
    rewrites: [
      { clusterKeys: ['c1', 'c2'], sentence: 'Pin trau dung lau' },
      { clusterKeys: [], sentence: null },
    ],
    verdict: 'Pin trau dung lau.',
  });
  assert.equal(({} as Record<string, unknown>).pwn, undefined);

  // Object.prototype and Array.prototype pollution cannot affect parsing
  await withPollutedPrototypes(
    {
      groups: [{ cluster_keys: ['spoof'], sentence: 'spoof' }],
      verdict: 'spoof verdict',
      cluster_keys: ['spoof'],
      sentence: 'spoof sentence',
    },
    {
      0: { cluster_keys: ['spoof-0'], sentence: 'spoof-0' },
      1: { cluster_keys: ['spoof'], sentence: 'spoof' },
    },
    () => {
      const parsed = parseProductPointsAiResponse(
        JSON.stringify({
          groups: [{ cluster_keys: ['k1'], sentence: 'Pin ben on dinh' }, null, {}],
        })
      );
      assert.deepEqual(parsed, {
        rewrites: [
          { clusterKeys: ['k1'], sentence: 'Pin ben on dinh' },
          { clusterKeys: [], sentence: null },
        ],
        verdict: null,
      });
    }
  );
});

test('@repo/crawlers/shopee/product-points-ai-prompt dist export and schema are intact', async () => {
  assert.equal(PRODUCT_POINTS_AI_SCHEMA.type, 'json_schema');
  assert.equal(PRODUCT_POINTS_AI_SCHEMA.json_schema.name, 'product_points_rewording');
  assert.equal(PRODUCT_POINTS_AI_SCHEMA.json_schema.strict, true);
  assert.deepEqual(PRODUCT_POINTS_AI_SCHEMA.json_schema.schema.required, ['groups', 'verdict']);

  const resolved = import.meta.resolve('@repo/crawlers/shopee/product-points-ai-prompt');
  assert.ok(resolved.endsWith('/dist/shopee/product-points-ai-prompt.js'));

  const require = createRequire(import.meta.url);
  const pkgDir = require.resolve('@repo/crawlers/package.json').replace(/package\.json$/, '');
  const distJsPath = `${pkgDir}dist/shopee/product-points-ai-prompt.js`;
  const distDtsPath = `${pkgDir}dist/shopee/product-points-ai-prompt.d.ts`;

  if (fs.existsSync(distJsPath)) {
    assert.ok(
      fs.existsSync(distDtsPath),
      'Missing type declarations: dist/shopee/product-points-ai-prompt.d.ts'
    );
    const distPrompt = await import('@repo/crawlers/shopee/product-points-ai-prompt');
    assert.deepEqual(distPrompt.PRODUCT_POINTS_AI_SCHEMA, PRODUCT_POINTS_AI_SCHEMA);
    for (const fnName of [
      'resolveGroundedClusterLabel',
      'mergeAndSelectAiProductPoints',
      'formatGroundedProductVerdict',
      'buildProductPointsAiMessages',
      'parseProductPointsAiResponse',
    ] as const) {
      assert.equal(typeof distPrompt[fnName], 'function', `dist export missing ${fnName}`);
    }
  }
});
