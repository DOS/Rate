/**
 * Hardening tests for DOS/Rate#2977: prototype pollution, throwing getters,
 * sparse arrays, null-prototype inputs, non-plain objects, unsafe keys,
 * toJSON hijacking, lone UTF-16 surrogates, and oversized payloads for
 * review-ai-prompt.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REVIEW_AI_MODELS,
  REVIEW_AI_PROMPT_VERSION,
  aiCategoryOpen,
  batchCostUsd,
  checkReviewPoints,
  evidenceForm,
  evidenceMatch,
  isReviewAiModel,
  reserveUsd,
  reviewAiInstructions,
  reviewAiOutputSchema,
  reviewAiUserMessage,
  reviewLanguage,
  reviewTextHash,
  substantiveText,
  textQualifies,
  unaccentedForm,
  type ReviewAiModel,
} from '../review-ai-prompt.js';

const SAMPLE_REVIEW = 'Pin xài cả ngày vẫn còn 30%, mà ra nắng hơi khó nhìn. Camera chụp đêm ổn.';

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
    for (const key of Reflect.ownKeys(arrayEntries)) {
      Object.defineProperty(
        Array.prototype,
        key,
        toSafeDescriptor((arrayEntries as Record<PropertyKey, unknown>)[key])
      );
    }
    for (const key of Reflect.ownKeys(objectEntries)) {
      Object.defineProperty(
        Object.prototype,
        key,
        toSafeDescriptor((objectEntries as Record<PropertyKey, unknown>)[key])
      );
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

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

test('REVIEW_AI_PROMPT_VERSION, REVIEW_AI_MODELS, isReviewAiModel, and aiCategoryOpen stay immutable and guarded', async () => {
  assert.equal(REVIEW_AI_PROMPT_VERSION, 'v1');
  assert.equal(Object.isFrozen(REVIEW_AI_MODELS), true);
  assert.equal(Object.isFrozen(REVIEW_AI_MODELS.dos), true);
  assert.equal(Object.isFrozen(REVIEW_AI_MODELS['qwen3.8-max']), true);

  for (const badModel of [
    null,
    undefined,
    123,
    {},
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'gpt-5',
  ]) {
    assert.equal(isReviewAiModel(badModel), false);
  }
  assert.equal(isReviewAiModel('dos'), true);
  assert.equal(isReviewAiModel('qwen3.8-max'), true);

  for (const badSlug of [
    null,
    undefined,
    123,
    {},
    '__proto__',
    'constructor',
    'toString',
    'services',
    'banks',
    'unknown-category',
  ]) {
    assert.equal(aiCategoryOpen(badSlug as unknown as string), false);
  }
  assert.equal(aiCategoryOpen('smartphones'), true);

  await withPollutedPrototypes(
    {
      'polluted-model': { input: 99, output: 99, monthlyCapUsd: 99 },
      'polluted-cat': true,
    },
    {},
    () => {
      assert.equal(isReviewAiModel('polluted-model'), false);
      assert.equal(aiCategoryOpen('polluted-cat'), false);
    }
  );
});

test('reviewTextHash, substantiveText, reviewLanguage, textQualifies, and evidence helpers fail safely on non-strings and lone surrogates', () => {
  const hostileStringLike = {
    normalize() {
      throw new Error('hostile normalize called');
    },
    toString() {
      throw new Error('hostile toString called');
    },
  };

  for (const badText of [null, undefined, 42, {}, [], hostileStringLike]) {
    assert.throws(() => reviewTextHash(badText as unknown as string), TypeError);
    assert.equal(substantiveText(badText as unknown as string), '');
    assert.equal(reviewLanguage(badText as unknown as string), null);
    assert.equal(textQualifies(badText as unknown as string), false);
    assert.equal(evidenceForm(badText as unknown as string), '');
    assert.equal(unaccentedForm(badText as unknown as string), '');
    assert.equal(evidenceMatch(badText as unknown as string, 'pin xai'), null);
    assert.equal(evidenceMatch(SAMPLE_REVIEW, badText as unknown as string), null);
  }

  // Lone UTF-16 surrogates are healed cleanly without throwing.
  const hashHealed = reviewTextHash('pin trau \uD800');
  assert.equal(hashHealed, reviewTextHash('pin trau \uFFFD'));
  assert.equal(
    (substantiveText('pin   trau \uD800') as string & { isWellFormed(): boolean }).isWellFormed(),
    true
  );
  assert.equal(
    (evidenceForm('Pin trau \uD800') as string & { isWellFormed(): boolean }).isWellFormed(),
    true
  );
  assert.equal(
    (unaccentedForm('Pin trâu \uD800') as string & { isWellFormed(): boolean }).isWellFormed(),
    true
  );
});

test('reviewAiInstructions and reviewAiOutputSchema resist prototype pollution, unsafe slugs, and toJSON hijacking', async () => {
  const baselineSmartphonesInstructions = reviewAiInstructions('smartphones');
  const baselineFallbackInstructions = reviewAiInstructions('');
  const baselineSchemaJson = JSON.stringify(reviewAiOutputSchema('smartphones'));

  const throwingSlug = {
    toString() {
      throw new Error('slug toString boom');
    },
  };
  for (const unsafeSlug of [
    null,
    undefined,
    123,
    {},
    throwingSlug,
    '__proto__',
    'constructor',
    'prototype',
    'toString',
  ]) {
    const inst = reviewAiInstructions(unsafeSlug as unknown as string);
    assert.equal(inst, baselineFallbackInstructions);
    const schemaJson = JSON.stringify(reviewAiOutputSchema(unsafeSlug as unknown as string));
    assert.equal(schemaJson, baselineSchemaJson);
  }

  // Polluted Object.prototype and Array.prototype cannot leak hints, examples, or toJSON overrides.
  await withPollutedPrototypes(
    {
      toJSON: () => ({ hijacked: true }),
      restaurants: 'HIJACKED_RESTAURANT_EXAMPLE',
      services: 'HIJACKED_SERVICE_EXAMPLE',
      smartphones: 'HIJACKED_PHONE_EXAMPLE',
      battery: 'HIJACKED_BATTERY_HINT',
      key: 'hijacked_key',
      label: { vi: 'Hijacked' },
    },
    {
      toJSON: () => ['hijacked-array'],
      0: 'HIJACKED_ARRAY_0',
    },
    () => {
      assert.equal(reviewAiInstructions('smartphones'), baselineSmartphonesInstructions);
      assert.equal(reviewAiInstructions('__proto__'), baselineFallbackInstructions);
      assert.doesNotMatch(reviewAiInstructions('restaurants'), /HIJACKED/);
      assert.doesNotMatch(reviewAiInstructions('services'), /HIJACKED/);
      assert.doesNotMatch(reviewAiInstructions('banks'), /HIJACKED/);

      const schema = reviewAiOutputSchema('smartphones');
      assert.equal(JSON.stringify(schema), baselineSchemaJson);
      assert.equal(schema.type, 'object');
      assert.deepEqual(schema.required, ['reviews']);
      assert.equal(schema.additionalProperties, false);
    }
  );
});

test('reviewAiUserMessage guards non-arrays, sparse arrays, throwing getters, non-plain items, lone surrogates, and toJSON pollution', async () => {
  assert.equal(reviewAiUserMessage(null as unknown as []), 'Các review cần đọc (JSON):\n[]');
  assert.equal(reviewAiUserMessage({} as unknown as []), 'Các review cần đọc (JSON):\n[]');

  await withPollutedPrototypes(
    {
      toJSON: () => ({ hijacked: true }),
      ref: 999,
      text: 'polluted review text',
    },
    {
      toJSON: () => ['hijacked-array'],
      0: { ref: 99, text: 'polluted array item' },
    },
    () => {
      const sparseReviews = new Array<{ ref: number; text: string }>(8);
      sparseReviews[1] = nullProto({ ref: 1, text: 'Pin trâu \uD800' });
      sparseReviews[2] = withThrowingGetter({ ref: 2, text: 'bad' }, 'text') as {
        ref: number;
        text: string;
      };
      sparseReviews[3] = Object.create({ ref: 3, text: 'inherited' }) as {
        ref: number;
        text: string;
      };
      sparseReviews[4] = { ref: Number.NaN, text: 'nan ref' };
      sparseReviews[5] = { ref: 1.5, text: 'float ref' };
      sparseReviews[6] = { ref: 2, text: 123 as unknown as string };
      sparseReviews[7] = { ref: 3, text: 'e\u0301p' };
      withThrowingGetter(sparseReviews, 0);

      const message = reviewAiUserMessage(sparseReviews);
      const parsed = JSON.parse(message.split('\n').slice(1).join('\n')) as Array<{
        ref: number;
        text: string;
      }>;
      assert.deepEqual(parsed, [
        { ref: 1, text: 'Pin trâu \uFFFD' },
        { ref: 3, text: 'ép' },
      ]);
      assert.equal((message as string & { isWellFormed(): boolean }).isWellFormed(), true);
    }
  );
});

test('checkReviewPoints guards sparse arrays, throwing getters, non-plain objects, prototype pollution, unsafe keys, and oversized strings', async () => {
  // Non-array raw fails closed cleanly
  for (const badRaw of [null, undefined, 'points', 42, {}, { length: 1, 0: {} }]) {
    const res = checkReviewPoints(SAMPLE_REVIEW, 'smartphones', badRaw);
    assert.deepEqual(res.points, []);
    assert.deepEqual(res.rejected, {
      shape: 0,
      evidence: 0,
      length: 0,
      criterion: 0,
      evasive: 0,
      duplicate: 0,
      too_many: 0,
    });
  }

  // Non-string reviewText / unsafe categorySlug / NaN criteriaVersion do not throw
  const badMeta = checkReviewPoints(
    null as unknown as string,
    '__proto__',
    [
      {
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dùng hết ngày',
        evidence: 'pin xài cả ngày',
      },
    ],
    Number.NaN
  );
  assert.deepEqual(badMeta.points, []);
  assert.equal(badMeta.rejected.evidence, 1);

  const protoThrowProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf exploded');
      },
    }
  );

  // Build polluted environment including Array.prototype[0] getter/setter trap
  await withPollutedPrototypes(
    {
      kind: 'pro',
      criterion_key: 'battery',
      body: 'Polluted prototype point',
      evidence: 'Pin xài cả ngày',
      pro: 99,
      con: 99,
    },
    {
      0: {
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Polluted array element 0',
        evidence: 'Pin xài cả ngày',
      },
      1: {
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Polluted array element 1',
        evidence: 'Pin xài cả ngày',
      },
    },
    () => {
      const sparse = new Array<unknown>(12);
      // 0 is a sparse hole (must NOT hit Array.prototype[0])
      // 1 is a sparse hole (must NOT hit Array.prototype[1])
      // 2 is valid null-prototype object with lone surrogate
      sparse[2] = nullProto({
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dùng hết ngày \uD800',
        evidence: 'Pin xài cả ngày',
      });
      // 3 is inherited prototype object (must be rejected as shape)
      sparse[3] = Object.create({
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dùng ổn định',
        evidence: 'Pin xài cả ngày',
      });
      // 4 is Date instance (shape)
      sparse[4] = new Date();
      // 5 is Array (shape)
      sparse[5] = [];
      // 6 is Proxy with throwing getPrototypeOf (shape)
      sparse[6] = protoThrowProxy;
      // 7 has throwing getter on `kind` (shape)
      sparse[7] = withThrowingGetter(
        { criterion_key: 'battery', body: 'Pin dùng ổn', evidence: 'Pin xài cả ngày' },
        'kind'
      );
      // 8 has unsafe criterion_key `__proto__` (criterion)
      sparse[8] = {
        kind: 'pro',
        criterion_key: '__proto__',
        body: 'Pin dùng ổn',
        evidence: 'Pin xài cả ngày',
      };
      // 9 has oversized body > 16384 chars (length)
      sparse[9] = {
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin '.repeat(5000),
        evidence: 'Pin xài cả ngày',
      };
      // 10 has oversized evidence > 16384 chars (evidence)
      sparse[10] = {
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin rất tốt',
        evidence: 'Pin '.repeat(5000),
      };
      // 11 has throwing index getter (shape)
      withThrowingGetter(sparse, 11);

      const res = checkReviewPoints(SAMPLE_REVIEW, 'smartphones', sparse);
      assert.equal(res.points.length, 1);
      assert.deepEqual(res.points[0], {
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dùng hết ngày \uFFFD',
        evidence: 'Pin xài cả ngày',
        match: 'exact',
      });
      assert.equal(
        (res.points[0]!.body as string & { isWellFormed(): boolean }).isWellFormed(),
        true
      );
      assert.deepEqual(res.rejected, {
        shape: 6,
        evidence: 1,
        length: 1,
        criterion: 1,
        evasive: 0,
        duplicate: 0,
        too_many: 0,
      });
    }
  );
});

test('batchCostUsd and reserveUsd guard non-plain inputs, throwing getters, sparse arrays, and prototype pollution', async () => {
  assert.equal(batchCostUsd('__proto__' as ReviewAiModel, { input_tokens: 1_000_000 }), 0);
  assert.equal(batchCostUsd('dos', null as unknown as Record<string, number>), 0);
  assert.equal(batchCostUsd('dos', [] as unknown as Record<string, number>), 0);
  assert.equal(batchCostUsd('dos', new Date() as unknown as Record<string, number>), 0);
  assert.equal(
    batchCostUsd('dos', Object.create({ input_tokens: 1_000_000 }) as Record<string, number>),
    0
  );

  // Null-prototype usage succeeds; throwing field getter is treated as 0 without crashing
  assert.equal(batchCostUsd('dos', nullProto({ input_tokens: 1_000_000 })), 0.25 * 0.5);
  const throwingUsage = withThrowingGetter({ output_tokens: 1_000_000 }, 'input_tokens');
  assert.equal(batchCostUsd('dos', throwingUsage), 1.5 * 0.5);

  await withPollutedPrototypes(
    {
      input_tokens: 999_999_999,
      output_tokens: 999_999_999,
      cache_read_input_tokens: 999_999_999,
      cache_creation_input_tokens: 999_999_999,
      instructions: 'x'.repeat(10_000),
      message: 'y'.repeat(10_000),
      dos: { input: 999, output: 999, monthlyCapUsd: 999 },
    },
    {
      0: { instructions: 'x'.repeat(10_000), message: 'y'.repeat(10_000) },
    },
    () => {
      assert.equal(batchCostUsd('dos', {}), 0);
      assert.equal(reserveUsd('__proto__' as ReviewAiModel, []), 0);
      assert.equal(reserveUsd('dos', null as unknown as []), 0);

      const sparseReqs = new Array<{ instructions: string; message: string }>(4);
      sparseReqs[1] = nullProto({ instructions: 'abcd', message: 'efgh' });
      sparseReqs[2] = withThrowingGetter({ instructions: 'abcd', message: 'efgh' }, 'message');
      sparseReqs[3] = Object.create({ instructions: 'abcd', message: 'efgh' }) as {
        instructions: string;
        message: string;
      };
      withThrowingGetter(sparseReqs, 0);

      const expected = reserveUsd('dos', [{ instructions: 'abcd', message: 'efgh' }]);
      assert.equal(reserveUsd('dos', sparseReqs), expected);
    }
  );
});
