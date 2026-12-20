import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import type {
  RateDataCacheOptions,
  RevalidationTargetsInput,
} from '../cache-tags';

Object.assign(globalThis, { AsyncLocalStorage });

type CacheTagsModule = typeof import('../cache-tags');
let cacheTags!: CacheTagsModule;

const RATE_CACHE_TAGS = {
  PRODUCTS: 'rate:products',
} as const;

function canonicalizeCacheParams(
  ...args: Parameters<CacheTagsModule['canonicalizeCacheParams']>
) {
  return cacheTags.canonicalizeCacheParams(...args);
}

function categoryCacheTag(
  ...args: Parameters<CacheTagsModule['categoryCacheTag']>
) {
  return cacheTags.categoryCacheTag(...args);
}

function isSafeRevalidationPath(
  ...args: Parameters<CacheTagsModule['isSafeRevalidationPath']>
) {
  return cacheTags.isSafeRevalidationPath(...args);
}

function masterReviewsCacheTag(
  ...args: Parameters<CacheTagsModule['masterReviewsCacheTag']>
) {
  return cacheTags.masterReviewsCacheTag(...args);
}

function merchantCacheTag(
  ...args: Parameters<CacheTagsModule['merchantCacheTag']>
) {
  return cacheTags.merchantCacheTag(...args);
}

function productCacheTag(
  ...args: Parameters<CacheTagsModule['productCacheTag']>
) {
  return cacheTags.productCacheTag(...args);
}

function resolveRevalidationTargets(
  ...args: Parameters<CacheTagsModule['resolveRevalidationTargets']>
) {
  return cacheTags.resolveRevalidationTargets(...args);
}

function withRateDataCache<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  keyParts: readonly string[],
  options: RateDataCacheOptions
) {
  return cacheTags.withRateDataCache(fn, keyParts, options);
}

function makeNullProto<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  const savedArrayDescs = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, value] of Object.entries(objectProps)) {
      savedObjectDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    for (const [indexKey, value] of Object.entries(arrayProps)) {
      savedArrayDescs.set(
        indexKey,
        Object.getOwnPropertyDescriptor(Array.prototype, indexKey)
      );
      Object.defineProperty(Array.prototype, indexKey, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    await fn();
  } finally {
    for (const [key, desc] of savedObjectDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    for (const [indexKey, desc] of savedArrayDescs.entries()) {
      if (desc) {
        Object.defineProperty(Array.prototype, indexKey, desc);
      } else {
        delete (Array.prototype as unknown as Record<string, unknown>)[
          indexKey
        ];
      }
    }
  }
}

interface CapturedCacheInvocation {
  invocationKey: string;
  revalidate: unknown;
  tags: unknown;
}

async function withStubIncrementalCache(
  fn: (captured: CapturedCacheInvocation[]) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const captured: CapturedCacheInvocation[] = [];
  const store = new Map<string, unknown>();

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(
      cacheKey: string,
      ctx: { revalidate?: unknown; tags?: unknown }
    ): Promise<unknown> {
      captured.push({
        invocationKey: cacheKey,
        revalidate: ctx?.revalidate,
        tags: ctx?.tags,
      });
      if (!store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(store.get(cacheKey)),
          },
        },
      };
    },
    async set(cacheKey: string, data: { body?: string }): Promise<void> {
      if (typeof data?.body === 'string') {
        store.set(cacheKey, JSON.parse(data.body));
      }
    },
  };

  try {
    await fn(captured);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

function testCacheTagBuilders(): void {
  assert.equal(Object.isFrozen(cacheTags.RATE_CACHE_TAGS), true);
  assert.equal(cacheTags.RATE_CACHE_TAGS.PRODUCTS, 'rate:products');
  assert.equal(cacheTags.RATE_CACHE_TAGS.CATEGORIES, 'rate:categories');
  assert.equal(cacheTags.RATE_CACHE_TAGS.OFFERS, 'rate:offers');
  assert.equal(cacheTags.RATE_CACHE_TAGS.REVIEWS, 'rate:reviews');
  assert.equal(cacheTags.RATE_CACHE_TAGS.PRICE_HISTORY, 'rate:price-history');
  assert.equal(cacheTags.RATE_CACHE_TAGS.MERCHANTS, 'rate:merchants');
  assert.equal(cacheTags.RATE_CACHE_TAGS.BUSINESSES, 'rate:businesses');
  assert.equal(cacheTags.RATE_CACHE_TAGS.STATS, 'rate:stats');
  assert.equal(cacheTags.RATE_CACHE_TAGS.DEALS, 'rate:deals');

  assert.equal(
    productCacheTag('  Apple-iPhone-16-Pro\u0000\u0007 '),
    'rate:product:apple-iphone-16-pro'
  );
  assert.equal(
    masterReviewsCacheTag('  11111111-1111-4111-8111-111111110001\u0000 '),
    'rate:reviews:11111111-1111-4111-8111-111111110001'
  );
  assert.equal(
    categoryCacheTag('  Smartphones\u0085 '),
    'rate:category:smartphones'
  );
  assert.equal(
    merchantCacheTag('  Shopee:88201679\u0007 '),
    'rate:merchant:shopee:88201679'
  );
  assert.equal(
    cacheTags.businessCacheTag('  FPTShop-Com-Vn\u0007 '),
    'rate:business:fptshop-com-vn'
  );

  assert.equal(
    productCacheTag(`slug-${'a'.repeat(200)}`).length,
    'rate:product:'.length + 120
  );
  assert.equal(
    categoryCacheTag(`cat-${'a'.repeat(120)}`).length,
    'rate:category:'.length + 60
  );

  // Non-string and Object.create(null) inputs must not coerce or throw.
  const hostileToString = {
    toString() {
      throw new Error('should not coerce');
    },
  };
  for (const badInput of [
    null,
    undefined,
    123,
    true,
    ['iphone'],
    Object.create(null),
    hostileToString,
  ]) {
    assert.equal(
      productCacheTag(badInput as unknown as string),
      'rate:product:'
    );
    assert.equal(
      masterReviewsCacheTag(badInput as unknown as string),
      'rate:reviews:'
    );
    assert.equal(
      categoryCacheTag(badInput as unknown as string),
      'rate:category:'
    );
    assert.equal(
      merchantCacheTag(badInput as unknown as string),
      'rate:merchant:'
    );
  }

  // Prototype-like tokens and segments are cleared.
  for (const protoToken of [
    '__proto__',
    '  __PROTO__\u0000  ',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'shopee:__proto__',
    'shopee:constructor',
    'shopee:toString',
  ]) {
    assert.equal(productCacheTag(protoToken), 'rate:product:');
    assert.equal(masterReviewsCacheTag(protoToken), 'rate:reviews:');
    assert.equal(categoryCacheTag(protoToken), 'rate:category:');
    assert.equal(merchantCacheTag(protoToken), 'rate:merchant:');
  }
}

function testCanonicalizeCacheParams(): void {
  assert.equal(canonicalizeCacheParams(null), '{}');
  assert.equal(canonicalizeCacheParams(undefined), '{}');
  assert.equal(
    canonicalizeCacheParams('  hello\u0000world  '),
    '"  helloworld  "'
  );
  assert.equal(
    canonicalizeCacheParams('a'.repeat(600)),
    JSON.stringify('a'.repeat(500))
  );
  assert.equal(canonicalizeCacheParams(42), '42');
  assert.equal(canonicalizeCacheParams(Number.NaN), 'null');
  assert.equal(canonicalizeCacheParams(Number.POSITIVE_INFINITY), 'null');
  assert.equal(
    canonicalizeCacheParams(BigInt('9007199254740993')),
    '"9007199254740993"'
  );
  assert.equal(canonicalizeCacheParams(true), 'true');
  assert.equal(canonicalizeCacheParams(false), 'false');
  assert.equal(
    canonicalizeCacheParams(() => 1),
    'null'
  );
  assert.equal(canonicalizeCacheParams(Symbol('s')), 'null');

  // Key order independence and undefined omission.
  assert.equal(
    canonicalizeCacheParams({ b: 2, a: 1, skip: undefined }),
    canonicalizeCacheParams({ a: 1, b: 2 })
  );

  // Circular and max depth guards.
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  assert.equal(canonicalizeCacheParams(cyclic), '{"a":1,"self":"[Circular]"}');

  let nested: Record<string, unknown> = { leaf: 'ok' };
  for (let i = 0; i < 10; i += 1) {
    nested = { child: nested };
  }
  assert.equal(canonicalizeCacheParams(nested).includes('"[MaxDepth]"'), true);

  // Non-plain objects are rejected safely.
  class CustomBox {
    x = 1;
  }
  assert.equal(canonicalizeCacheParams(new Date('2026-01-01T00:00:00Z')), '{}');
  assert.equal(canonicalizeCacheParams(new Map([['a', 1]])), '{}');
  assert.equal(canonicalizeCacheParams(new Set([1, 2])), '{}');
  assert.equal(canonicalizeCacheParams(/abc/), '{}');
  assert.equal(canonicalizeCacheParams(new CustomBox()), '{}');
  assert.equal(
    canonicalizeCacheParams({
      ok: 'yes',
      d: new Date('2026-01-01T00:00:00Z'),
      m: new Map([['k', 'v']]),
      box: new CustomBox(),
    }),
    '{"box":null,"d":null,"m":null,"ok":"yes"}'
  );

  // Object.create(null) parity with plain objects (top-level and nested).
  const plain = {
    z: [1, { k: 'v' }],
    a: 'first',
  };
  const nullProto = makeNullProto({
    a: 'first',
    z: [1, makeNullProto({ k: 'v' })],
  });
  assert.equal(
    canonicalizeCacheParams(nullProto),
    canonicalizeCacheParams(plain)
  );

  // Prototype-like keys are stripped on both plain objects and null-proto records.
  const withProtoKeys = JSON.parse(
    '{"a":1,"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","toString":"bad","valueOf":9,"hasOwnProperty":false}'
  ) as Record<string, unknown>;
  assert.equal(canonicalizeCacheParams(withProtoKeys), '{"a":1}');

  const nullProtoWithUnsafe = makeNullProto({
    a: 1,
    constructor: 'bad',
    prototype: 'bad',
    toString: 'bad',
    valueOf: 9,
    hasOwnProperty: false,
  });
  Object.defineProperty(nullProtoWithUnsafe, '__proto__', {
    value: 'bad',
    enumerable: true,
    configurable: true,
  });
  assert.equal(canonicalizeCacheParams(nullProtoWithUnsafe), '{"a":1}');

  // Key length (> 128) and entry count (> 60) limits.
  const manyKeys: Record<string, number> = {};
  for (let i = 0; i < 80; i += 1) {
    manyKeys[`k${String(i).padStart(2, '0')}`] = i;
  }
  manyKeys['long_'.padEnd(130, 'x')] = 999;
  const parsedMany = JSON.parse(canonicalizeCacheParams(manyKeys)) as Record<
    string,
    number
  >;
  assert.equal(Object.keys(parsedMany).length, 60);
  assert.equal('k00' in parsedMany, true);
  assert.equal('k79' in parsedMany, false);
}

function testIsSafeRevalidationPath(): void {
  assert.equal(isSafeRevalidationPath('/'), true);
  assert.equal(
    isSafeRevalidationPath('  /smartphones/apple-iphone-16-256gb  '),
    true
  );
  assert.equal(isSafeRevalidationPath('/lego-constructor-set'), true);

  for (const unsafe of [
    '',
    '   ',
    'smartphones/iphone-16',
    '//evil.example/path',
    '/smartphones\\admin',
    '/smartphones?foo=1',
    '/smartphones#hash',
    '/smartphones/iphone 16',
    '/smartphones\u0007bell',
    '/smartphones\u0085/iphone',
    '/smartphones/../admin',
    '/smartphones/./iphone',
    '/.',
    '/..',
    '/smartphones/%2e%2e/admin',
    '/smartphones/%2fadmin',
    '/smartphones/%5cadmin',
    '/smartphones/%00admin',
    `/${'a'.repeat(201)}`,
    '/__proto__',
    '/smartphones/__proto__/x',
    '/constructor',
    '/prototype',
    '/toString',
    '/valueOf',
    '/hasOwnProperty',
  ]) {
    assert.equal(
      isSafeRevalidationPath(unsafe),
      false,
      `Expected unsafe path to be rejected: ${JSON.stringify(unsafe)}`
    );
  }

  for (const nonString of [
    null,
    undefined,
    42,
    ['/smartphones'],
    { path: '/smartphones' },
    Object.create(null),
  ]) {
    assert.equal(isSafeRevalidationPath(nonString as unknown as string), false);
  }
}

function testResolveRevalidationTargets(): void {
  const valid = resolveRevalidationTargets({
    tags: ['  RATE:PRODUCTS  ', 'rate:product:iphone-16', 'arbitrary-tag'],
    slugs: ['apple-iphone-16-256gb', '../bad', '000'],
    categories: ['smartphones', 'bad/cat'],
    merchants: ['shopee:88201679', ':bad', 'bad:'],
    paths: ['/smartphones/apple-iphone-16-256gb', '//evil.example'],
  });
  assert.equal(valid.tags.includes('rate:products'), true);
  assert.equal(valid.tags.includes('rate:product:iphone-16'), true);
  assert.equal(valid.tags.includes('rate:product:apple-iphone-16-256gb'), true);
  assert.equal(valid.tags.includes('rate:product:apple-iphone-16'), true);
  assert.equal(valid.tags.includes('rate:category:smartphones'), true);
  assert.equal(valid.tags.includes('rate:merchant:shopee:88201679'), true);
  assert.equal(valid.tags.includes('arbitrary-tag'), false);
  assert.deepEqual(valid.paths, ['/smartphones/apple-iphone-16-256gb']);

  // Object.create(null) parity.
  const plainInput: RevalidationTargetsInput = {
    tags: ['rate:deals'],
    slugs: ['samsung-galaxy-s24'],
    categories: ['tablets'],
    merchants: ['tiki:12345'],
    paths: ['/tablets/ipad-air'],
  };
  const nullProtoInput = makeNullProto({
    tags: ['rate:deals'],
    slugs: ['samsung-galaxy-s24'],
    categories: ['tablets'],
    merchants: ['tiki:12345'],
    paths: ['/tablets/ipad-air'],
  }) as unknown as RevalidationTargetsInput;
  assert.deepEqual(
    resolveRevalidationTargets(nullProtoInput),
    resolveRevalidationTargets(plainInput)
  );

  // Non-plain and malformed inputs.
  class CustomTargets {
    tags = ['rate:products'];
    paths = ['/smartphones'];
  }
  for (const badInput of [
    null,
    undefined,
    'rate:products',
    123,
    ['rate:products'],
    new Date(),
    new Map([['tags', ['rate:products']]]),
    new CustomTargets(),
  ]) {
    assert.deepEqual(
      resolveRevalidationTargets(
        badInput as unknown as RevalidationTargetsInput
      ),
      { tags: [], paths: [] }
    );
  }

  // Array-like objects and non-string array entries are ignored.
  assert.deepEqual(
    resolveRevalidationTargets({
      tags: { 0: 'rate:products', length: 1 } as unknown as string[],
      slugs: [123, null, undefined, { a: 1 }] as unknown as string[],
      paths: [123, Object.create(null)] as unknown as string[],
    }),
    { tags: [], paths: [] }
  );

  // Prototype-like keys across all target fields.
  const protoResult = resolveRevalidationTargets({
    tags: [
      'rate:__proto__',
      'rate:constructor',
      'rate:prototype',
      'rate:toString',
      'rate:valueOf',
      'rate:hasOwnProperty',
      'rate:product:toString',
      'rate:merchant:shopee:hasOwnProperty',
    ],
    slugs: [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
    ],
    categories: [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
    ],
    merchants: [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'shopee:toString',
    ],
    paths: [
      '/__proto__',
      '/constructor',
      '/prototype',
      '/toString',
      '/valueOf',
      '/hasOwnProperty',
    ],
  });
  assert.deepEqual(protoResult, { tags: [], paths: [] });
}

async function testPrototypePollutionGuards(): Promise<void> {
  const sparseTags = new Array<string>(2);
  sparseTags[1] = 'rate:deals';
  const sparseSlugs = new Array<string>(2);
  sparseSlugs[1] = 'iphone-16';
  const sparseCategories = new Array<string>(2);
  sparseCategories[1] = 'laptops';
  const sparseMerchants = new Array<string>(2);
  sparseMerchants[1] = 'fptshop:99';
  const sparsePaths = new Array<string>(2);
  sparsePaths[1] = '/laptops/macbook-air';
  const sparseParams = new Array<unknown>(2);
  sparseParams[1] = 'ok';

  await withPollutedPrototypes(
    {
      injectedKey: 'evil',
      tags: ['rate:products', 'rate:offers'],
      slugs: ['polluted-slug'],
      categories: ['polluted-cat'],
      merchants: ['polluted:1'],
      paths: ['/polluted-path'],
      revalidate: 10,
    },
    {
      0: 'rate:products',
    },
    async () => {
      // canonicalizeCacheParams ignores Object.prototype properties and Array.prototype[0].
      assert.equal(canonicalizeCacheParams({}), '{}');
      assert.equal(canonicalizeCacheParams(Object.create(null)), '{}');
      assert.equal(canonicalizeCacheParams({ a: 1 }), '{"a":1}');
      assert.equal(canonicalizeCacheParams(sparseParams), '[null,"ok"]');

      // resolveRevalidationTargets ignores Object.prototype fields when missing on input.
      assert.deepEqual(resolveRevalidationTargets({}), {
        tags: [],
        paths: [],
      });
      assert.deepEqual(
        resolveRevalidationTargets(
          Object.create(null) as RevalidationTargetsInput
        ),
        { tags: [], paths: [] }
      );

      // Sparse arrays do not pick up Array.prototype[0].
      const fromSparse = resolveRevalidationTargets({
        tags: sparseTags,
        slugs: sparseSlugs,
        categories: sparseCategories,
        merchants: sparseMerchants,
        paths: sparsePaths,
      });
      assert.equal(fromSparse.tags.includes('rate:deals'), true);
      assert.equal(fromSparse.tags.includes('rate:product:iphone-16'), true);
      assert.equal(fromSparse.tags.includes('rate:category:laptops'), true);
      assert.equal(fromSparse.tags.includes('rate:merchant:fptshop:99'), true);
      assert.deepEqual(fromSparse.paths, ['/laptops/macbook-air']);
    }
  );

  // Also test Array.prototype[0] polluted with a path string specifically.
  await withPollutedPrototypes(
    {},
    { 0: '/injected-from-array-proto' },
    async () => {
      const onlySparsePaths = new Array<string>(2);
      onlySparsePaths[1] = '/smartphones/valid';
      const result = resolveRevalidationTargets({ paths: onlySparsePaths });
      assert.deepEqual(result.paths, ['/smartphones/valid']);
    }
  );
}

async function testWithRateDataCache(): Promise<void> {
  assert.throws(
    () =>
      withRateDataCache(null as unknown as () => Promise<string>, ['k'], {
        revalidate: 60,
        tags: [],
      }),
    TypeError
  );

  // Standalone fallback outside Next.js incrementalCache runtime.
  let calls = 0;
  const wrapped = withRateDataCache(
    async (slug: string) => {
      calls += 1;
      return `ok:${slug}`;
    },
    ['rate-test-cache-tags'],
    { revalidate: 120, tags: [RATE_CACHE_TAGS.PRODUCTS] }
  );
  assert.equal(await wrapped('iphone-16'), 'ok:iphone-16');
  assert.equal(calls, 1);

  // Non-incrementalCache errors must still propagate.
  const failing = withRateDataCache(
    async () => {
      throw new Error('upstream database timeout');
    },
    ['rate-test-cache-tags-err'],
    { revalidate: 120, tags: [RATE_CACHE_TAGS.PRODUCTS] }
  );
  await assert.rejects(failing(), /upstream database timeout/);

  // Verify sanitized keyParts and options passed to unstable_cache via __incrementalCache stub.
  await withStubIncrementalCache(async (captured) => {
    const sparseKeys = new Array<string>(3);
    sparseKeys[1] = 'valid-key\u0000';
    sparseKeys[2] = '__proto__';

    const sparseTags = new Array<string>(4);
    sparseTags[1] = '  rate:products\u0007  ';
    sparseTags[2] = 'rate:product:__proto__';
    sparseTags[3] = 'toString';

    await withPollutedPrototypes(
      {
        revalidate: 15,
        tags: ['rate:polluted'],
      },
      {
        0: 'rate:evil-array-proto',
      },
      async () => {
        const nullProtoOptions = makeNullProto({
          revalidate: 90,
          tags: sparseTags,
        }) as unknown as RateDataCacheOptions;

        const fnWithNullProto = withRateDataCache(
          async (n: number) => n * 2,
          sparseKeys,
          nullProtoOptions
        );
        assert.equal(await fnWithNullProto(21), 42);

        // Second call hits stub incrementalCache.
        assert.equal(await fnWithNullProto(21), 42);

        const fnWithBadOptions = withRateDataCache(
          async () => 'defaulted',
          'not-an-array' as unknown as string[],
          {
            revalidate: 0,
            tags: 'not-an-array' as unknown as string[],
          } as RateDataCacheOptions
        );
        assert.equal(await fnWithBadOptions(), 'defaulted');

        const fnWithInheritedPollutedOptions = withRateDataCache(
          async () => 'clean-default',
          ['clean-key'],
          {} as RateDataCacheOptions
        );
        assert.equal(await fnWithInheritedPollutedOptions(), 'clean-default');
      }
    );

    assert.equal(captured.length, 4);
    const first = captured[0];
    const third = captured[2];
    const fourth = captured[3];
    assert.ok(first);
    assert.ok(third);
    assert.ok(fourth);

    assert.equal(first.revalidate, 90);
    assert.deepEqual(first.tags, ['rate:products']);
    assert.equal(first.invocationKey.includes('valid-key'), true);
    assert.equal(first.invocationKey.includes('rate:evil-array-proto'), false);
    assert.equal(first.invocationKey.includes('__proto__'), false);

    assert.equal(third.revalidate, 300);
    assert.deepEqual(third.tags, []);

    assert.equal(fourth.revalidate, 300);
    assert.deepEqual(fourth.tags, []);
  });
}

async function main(): Promise<void> {
  cacheTags = await import('../cache-tags');
  testCacheTagBuilders();
  testCanonicalizeCacheParams();
  testIsSafeRevalidationPath();
  testResolveRevalidationTargets();
  await testPrototypePollutionGuards();
  await testWithRateDataCache();
  console.warn('All server cache-tags guard tests passed (#2818)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
