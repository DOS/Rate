import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ImporterStructuredLogger,
  MAX_LOG_META_KEYS,
  MAX_LOG_STRING_LENGTH,
  computeImporterAlgorithmMetadata,
  computeRetryDelayMs,
  createImporterLogger,
  errorDetail,
  redactSensitiveString,
  sanitizeAiGeneratedText,
  sanitizeImporterIdentifier,
  sanitizeLogMeta,
} from '../logger.js';

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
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

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

test('sanitizeImporterIdentifier and sanitizeAiGeneratedText guard maxLen bounds, non-strings, unsafe keys, and control chars', () => {
  for (const badMaxLen of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -5,
    0.5,
  ]) {
    assert.equal(sanitizeImporterIdentifier('algo-v1', badMaxLen), 'algo-v1');
    assert.equal(sanitizeAiGeneratedText('Clean review text', badMaxLen), 'Clean review text');
  }

  assert.equal(sanitizeImporterIdentifier('a'.repeat(400), Number.POSITIVE_INFINITY).length, 128);
  assert.equal(sanitizeImporterIdentifier('a'.repeat(400), 1000).length, 256);

  for (const nonString of [null, undefined, 42, true, Symbol('id'), { toString: () => 'x' }]) {
    assert.equal(sanitizeImporterIdentifier(nonString, 64), '');
    assert.equal(sanitizeAiGeneratedText(nonString, 100), '');
  }

  for (const unsafe of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'toLocaleString',
    'isPrototypeOf',
    'propertyIsEnumerable',
    '\u0000toString\u0085 ',
  ]) {
    assert.equal(sanitizeImporterIdentifier(unsafe, 64), '');
  }

  assert.equal(sanitizeImporterIdentifier('\u0000\u0007my-algo\u0085 ', 64), 'my-algo');
  assert.equal(sanitizeAiGeneratedText('Good\u0000\u0085phone\u0007', 100), 'Good phone');
});

test('computeRetryDelayMs clamps NaN, Infinity, negative inputs, and throwing/invalid randomFn deterministically', () => {
  const cases: Array<[number, number, number, () => number]> = [
    [Number.NaN, Number.NaN, Number.NaN, () => Number.NaN],
    [
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      () => Number.POSITIVE_INFINITY,
    ],
    [Number.NEGATIVE_INFINITY, -100, -50, () => -5],
    [-3, 0, 0, () => 2.5],
    [0.5, 0.5, 0.5, () => 0],
    [
      '2' as unknown as number,
      '100' as unknown as number,
      '500' as unknown as number,
      null as unknown as () => number,
    ],
    [
      2,
      200,
      1000,
      () => {
        throw new Error('rng exploded');
      },
    ],
  ];

  for (const [attempt, base, max, rng] of cases) {
    const delay = computeRetryDelayMs(attempt, base, max, rng);
    assert.equal(Number.isInteger(delay), true);
    assert.equal(delay >= 0, true);
    assert.equal(Number.isFinite(delay), true);
  }

  assert.equal(
    computeRetryDelayMs(1, 200, 1000, () => 0.5),
    computeRetryDelayMs(1, 200, 1000, () => 0.5)
  );
  assert.equal(computeRetryDelayMs(5, 1e12, 1e12, () => 0.99) <= 3_600_000, true);
});

test('redactSensitiveString guards non-string inputs and bounds output length', () => {
  const throwingToString = {
    toString() {
      throw new Error('toString exploded');
    },
  };
  for (const bad of [null, undefined, 123, false, Symbol('secret'), {}, [], throwingToString]) {
    assert.equal(redactSensitiveString(bad), '');
  }

  const longInput = 'a'.repeat(MAX_LOG_STRING_LENGTH + 500);
  assert.equal(redactSensitiveString(longInput).length, MAX_LOG_STRING_LENGTH);
  assert.equal(redactSensitiveString('user alice@example.com'), 'user a***@example.com');
});

test('errorDetail blocks Object.prototype pollution, supports Error subclasses, and survives throwing getters', async () => {
  await withPollutedPrototypes(
    {
      message: 'polluted-proto-message',
      code: 'POLLUTED_PROTO_CODE',
    },
    {},
    () => {
      assert.equal(errorDetail({}), ': unknown error');
      assert.equal(errorDetail(new Error('real failure')), ': real failure');
      assert.equal(errorDetail(new Error()), ': ');
      assert.equal(errorDetail(null), ': no row returned');
      assert.equal(errorDetail(undefined), ': no row returned');
      assert.equal(errorDetail('raw-string'), ': unknown error');
      assert.equal(errorDetail(['not', 'an', 'error']), ': unknown error');

      class SubclassedError extends Error {
        get code(): string {
          return 'E_SUBCLASS';
        }
      }
      assert.equal(
        errorDetail(new SubclassedError('sub failed')),
        ': sub failed (code E_SUBCLASS)'
      );

      class PostgrestLikeError {
        message = 'duplicate key';
        code = '23505';
      }
      assert.equal(errorDetail(new PostgrestLikeError()), ': duplicate key (code 23505)');

      class ThrowingError extends Error {
        override get message(): string {
          throw new Error('throwing message getter');
        }
        get code(): string {
          throw new Error('throwing code getter');
        }
      }
      assert.equal(errorDetail(new ThrowingError()), ': unknown error');
      const ownThrowingErr = new Error('ignored');
      withThrowingGetter(ownThrowingErr, 'message');
      withThrowingGetter(ownThrowingErr, 'code');
      assert.equal(errorDetail(ownThrowingErr), ': unknown error');

      const throwingPlain = withThrowingGetter(withThrowingGetter({}, 'message'), 'code');
      assert.equal(errorDetail(throwingPlain), ': unknown error');

      const badTypesObj = {
        message: Symbol('msg'),
        code: {
          toString() {
            throw new Error('code toString exploded');
          },
        },
      };
      assert.equal(errorDetail(badTypesObj), ': unknown error');

      const throwingProtoProxy = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('getPrototypeOf trap');
          },
          has() {
            throw new Error('has trap');
          },
          get() {
            throw new Error('get trap');
          },
        }
      );
      assert.equal(errorDetail(throwingProtoProxy), ': unknown error');
    }
  );
});

test('computeImporterAlgorithmMetadata guards prototype pollution, sparse arrays, non-plain objects, circular refs, and throwing getters', async () => {
  await withPollutedPrototypes(
    {
      pollutedKey: 'polluted-value',
      message: 'polluted',
    },
    {
      0: 'array-proto-polluted',
    },
    () => {
      const sparse: unknown[] = [];
      sparse[2] = 'dense-item';
      Object.defineProperty(sparse, 1, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('array index getter exploded');
        },
      });

      const circular: Record<string, unknown> = { ok: 1 };
      circular.self = circular;

      const params = withThrowingGetter(
        {
          normal: 'value',
          sparse,
          circular,
          big: 9007199254740993n,
          sym: Symbol('tag'),
          when: new Date('2026-01-01T00:00:00.000Z'),
          badDate: new Date(Number.NaN),
          mapVal: new Map([['a', 1]]),
          errVal: new Error('inner'),
        },
        'bomb'
      );
      Object.defineProperty(params, 'toString', {
        enumerable: true,
        configurable: true,
        value: 'unsafe-tostring',
      });

      const meta = computeImporterAlgorithmMetadata('scorer', '2.0.0', params);
      assert.equal(meta.algo, 'scorer');
      assert.equal(meta.version, '2.0.0');
      assert.equal(meta.paramsHash.length, 12);

      // Non-plain params must be ignored deterministically and match empty params.
      const baseline = computeImporterAlgorithmMetadata('scorer', '2.0.0', {});
      assert.equal(
        computeImporterAlgorithmMetadata(
          'scorer',
          '2.0.0',
          new Date() as unknown as Record<string, unknown>
        ).paramsHash,
        baseline.paramsHash
      );
      assert.equal(
        computeImporterAlgorithmMetadata(
          'scorer',
          '2.0.0',
          new Map() as unknown as Record<string, unknown>
        ).paramsHash,
        baseline.paramsHash
      );
      assert.equal(
        computeImporterAlgorithmMetadata(
          'scorer',
          '2.0.0',
          null as unknown as Record<string, unknown>
        ).paramsHash,
        baseline.paramsHash
      );

      // Sparse hole pollution must not affect paramsHash.
      const cleanSparseMeta = computeImporterAlgorithmMetadata('scorer', '2.0.0', {
        arr: ['dense-item'],
      });
      const pollutedSparseArr: unknown[] = [];
      pollutedSparseArr[2] = 'dense-item';
      const pollutedSparseMeta = computeImporterAlgorithmMetadata('scorer', '2.0.0', {
        arr: pollutedSparseArr,
      });
      assert.equal(pollutedSparseMeta.paramsHash, cleanSparseMeta.paramsHash);
    }
  );
});

test('sanitizeLogMeta handles prototype pollution, sparse arrays, circular refs, throwing proxies, unsafe keys, non-plain objects, and caps', async () => {
  await withPollutedPrototypes(
    {
      name: 'PollutedName',
      message: 'PollutedMessage',
      extraProtoProp: 'should-not-appear',
    },
    {
      0: 'array-proto-polluted-0',
      1: 'array-proto-polluted-1',
    },
    () => {
      const sparse: unknown[] = [];
      sparse[2] = 'real-item';
      Object.defineProperty(sparse, 1, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('sparse getter exploded');
        },
      });

      const circular: Record<string, unknown> = { label: 'root' };
      circular.self = circular;

      const shared = { tag: 'shared' };

      class CustomNonPlain {
        get secret(): string {
          throw new Error('custom getter exploded');
        }
      }

      class ThrowingSubError extends Error {
        override get name(): string {
          throw new Error('name getter exploded');
        }
        override get message(): string {
          throw new Error('message getter exploded');
        }
      }

      const throwingOwnKeysProxy = new Proxy(
        { a: 1 },
        {
          ownKeys() {
            throw new Error('ownKeys trap');
          },
        }
      );

      const throwingGetProtoProxy = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('getPrototypeOf trap');
          },
        }
      );

      const throwingGetProxy = new Proxy(
        { safeKey: 'hidden' },
        {
          get() {
            throw new Error('get trap');
          },
        }
      );

      const input: Record<string, unknown> = withThrowingGetter(
        {
          sparse,
          circular,
          refA: shared,
          refB: shared,
          sym: Symbol('local-sym'),
          big: 12345678901234567890n,
          validDate: new Date('2026-06-01T12:00:00.000Z'),
          invalidDate: new Date(Number.NaN),
          mapVal: new Map([['k', 'v']]),
          setVal: new Set(['a']),
          errVal: new TypeError('bad arg alice@example.com'),
          throwingErr: new ThrowingSubError(),
          throwingOwnErr: withThrowingGetter(
            withThrowingGetter(new Error('ignored'), 'name'),
            'message'
          ),
          customObj: new CustomNonPlain(),
          throwingOwnKeysProxy,
          throwingGetProtoProxy,
          throwingGetProxy,
          longStr: 'x'.repeat(MAX_LOG_STRING_LENGTH + 250),
        },
        'explodingField'
      );

      for (const unsafeKey of [
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        'hasOwnProperty',
        '\u0000toString',
        'VALUEOF',
      ]) {
        Object.defineProperty(input, unsafeKey, {
          enumerable: true,
          configurable: true,
          value: 'evil',
        });
      }

      const out = sanitizeLogMeta(input) as Record<string, unknown>;
      assert.equal(Object.hasOwn(out, 'extraProtoProp'), false);
      for (const unsafeKey of [
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        'hasOwnProperty',
        'VALUEOF',
      ]) {
        assert.equal(Object.hasOwn(out, unsafeKey), false);
      }

      assert.deepEqual(out.sparse, ['real-item']);
      assert.deepEqual(out.circular, { label: 'root', self: '[Circular]' });
      assert.deepEqual(out.refA, { tag: 'shared' });
      assert.deepEqual(out.refB, { tag: 'shared' });
      assert.equal(out.sym, 'Symbol(local-sym)');
      assert.equal(out.big, '12345678901234567890');
      assert.equal(out.validDate, '2026-06-01T12:00:00.000Z');
      assert.equal(out.invalidDate, '[InvalidDate]');
      assert.equal(out.mapVal, '[Map]');
      assert.equal(out.setVal, '[Set]');
      assert.deepEqual(out.errVal, { name: 'TypeError', message: 'bad arg a***@example.com' });
      assert.deepEqual(out.throwingErr, { name: 'Error', message: '' });
      assert.deepEqual(out.throwingOwnErr, { name: 'Error', message: '' });
      assert.equal(out.customObj, '[NonPlainObject]');
      assert.deepEqual(out.throwingOwnKeysProxy, {});
      assert.equal(out.throwingGetProtoProxy, '[NonPlainObject]');
      assert.deepEqual(out.throwingGetProxy, { safeKey: undefined });
      assert.equal((out.longStr as string).length, MAX_LOG_STRING_LENGTH);
      assert.equal(out.explodingField, undefined);

      // Verify MAX_LOG_META_KEYS cap.
      const manyKeys: Record<string, number> = {};
      for (let i = 0; i < MAX_LOG_META_KEYS + 25; i += 1) {
        manyKeys[`k_${i}`] = i;
      }
      const capped = sanitizeLogMeta(manyKeys) as Record<string, unknown>;
      assert.equal(Object.keys(capped).length, MAX_LOG_META_KEYS);

      // Verify serialized JSON never throws.
      assert.doesNotThrow(() => JSON.stringify(out));
    }
  );
});

test('ImporterStructuredLogger and createImporterLogger guard non-plain contexts, prototype pollution, non-string fields, and throwing getters', async () => {
  const prevEnvRunId = process.env.RATE_RUN_ID;
  delete process.env.RATE_RUN_ID;
  try {
    await withPollutedPrototypes(
      {
        component: 'PollutedComp',
        runId: 'polluted-run',
        jobId: 'polluted-job',
        platform: 'polluted-platform',
        RATE_RUN_ID: 'polluted-env-run-id',
      },
      {},
      () => {
        const logger = createImporterLogger('ValidComp');
        const entry = logger.formatEntry('info', 'sync.start', 'ok');
        assert.equal(entry.component, 'ValidComp');
        assert.equal(entry.run_id, null);
        assert.equal(entry.job_id, null);
        assert.equal(entry.platform, null);

        const nonPlainCtxLogger = new ImporterStructuredLogger(
          new Date() as unknown as { component: string }
        );
        const nonPlainEntry = nonPlainCtxLogger.formatEntry('warn', 'evt', 'msg');
        assert.equal(nonPlainEntry.component, 'Importer');
        assert.equal(nonPlainEntry.run_id, null);

        const throwingCtx = withThrowingGetter(
          withThrowingGetter({ component: 'SafeComp', platform: 'shopee' }, 'runId'),
          'jobId'
        );
        const throwingCtxLogger = new ImporterStructuredLogger(
          throwingCtx as unknown as { component: string }
        );
        const throwingCtxEntry = throwingCtxLogger.formatEntry('info', 'evt', 'msg');
        assert.equal(throwingCtxEntry.component, 'SafeComp');
        assert.equal(throwingCtxEntry.run_id, null);
        assert.equal(throwingCtxEntry.job_id, null);
        assert.equal(throwingCtxEntry.platform, 'shopee');

        const childThrowing = throwingCtxLogger.child(
          withThrowingGetter({ jobId: 'job-9' }, 'platform') as unknown as {
            jobId: string;
            platform: string;
          }
        );
        const childEntry = childThrowing.formatEntry('info', 'evt', 'msg');
        assert.equal(childEntry.job_id, 'job-9');
        assert.equal(childEntry.platform, null);

        const nonPlainOverridesLogger = createImporterLogger(
          Symbol('bad-comp') as unknown as string,
          new Map() as unknown as Record<string, string>
        );
        const badMsg = {
          toString() {
            throw new Error('message toString exploded');
          },
        };
        const safeEntry = nonPlainOverridesLogger.formatEntry(
          'error',
          'toString',
          badMsg as unknown as string,
          new Map() as unknown as Record<string, unknown>
        );
        assert.equal(safeEntry.component, 'Importer');
        assert.equal(safeEntry.event, 'importer.event');
        assert.equal(safeEntry.message, '');
        assert.equal(safeEntry.meta, undefined);
        assert.doesNotThrow(() => JSON.stringify(safeEntry));
      }
    );
  } finally {
    if (prevEnvRunId !== undefined) {
      process.env.RATE_RUN_ID = prevEnvRunId;
    } else {
      delete process.env.RATE_RUN_ID;
    }
  }
});
