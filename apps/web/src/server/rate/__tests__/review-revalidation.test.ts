import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@repo/shared-data';
import { resetRateClientForTests } from '@/lib/rate-api';
import { masterReviewsCacheTag, productCacheTag } from '../cache-tags';
import {
  masterReviewCacheTags,
  revalidateSubmittedReview,
  type RevalidateSubmittedReviewOptions,
  type ReviewRevalidationDeps,
} from '../review-revalidation';

const MASTER_ID = '11111111-1111-4111-8111-111111110001';
const SIBLING_MASTER_ID = '11111111-1111-4111-8111-111111110002';
const ITEM_ID = '22222222-2222-4222-8222-222222220002';
const EVIL_MASTER_ID = '99999999-9999-4999-8999-999999990099';
const EVIL_ITEM_ID = '99999999-9999-4999-8999-999999990088';

type RateClientArg = Parameters<typeof masterReviewCacheTags>[0];

interface StubQueryContext {
  table: string;
  selectCols: string;
  eqCol: string;
  eqVal: string;
  isMaybeSingle: boolean;
}

type StubResponder = (ctx: StubQueryContext) => Promise<unknown> | unknown;

function makeNullProto<T extends object>(obj: T): T {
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

function makeStubClient(
  responder: StubResponder,
  nullProto = false
): NonNullable<RateClientArg> {
  const wrap = <T extends Record<string, unknown>>(obj: T): T =>
    nullProto ? makeNullProto(obj) : obj;

  const client = wrap({
    from(table: string) {
      return wrap({
        select(selectCols: string) {
          return wrap({
            eq(eqCol: string, eqVal: string) {
              const baseCtx: StubQueryContext = {
                table,
                selectCols,
                eqCol,
                eqVal,
                isMaybeSingle: false,
              };
              return wrap({
                maybeSingle() {
                  return Promise.resolve(
                    responder({ ...baseCtx, isMaybeSingle: true })
                  );
                },
                then(
                  onfulfilled?: ((value: unknown) => unknown) | null,
                  onrejected?: ((reason: unknown) => unknown) | null
                ) {
                  return Promise.resolve(responder(baseCtx)).then(
                    onfulfilled ?? undefined,
                    onrejected ?? undefined
                  );
                },
              });
            },
          });
        },
      });
    },
    rpc() {
      return Promise.resolve(wrap({ data: null, error: null }));
    },
  });

  return client as unknown as NonNullable<RateClientArg>;
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayZeroValue: unknown,
  fn: () => Promise<void>
): Promise<void> {
  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  const savedArrayZero = Object.getOwnPropertyDescriptor(Array.prototype, '0');
  try {
    for (const [key, value] of Object.entries(objectProps)) {
      savedObjectDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
    Object.defineProperty(Array.prototype, '0', {
      value: arrayZeroValue,
      configurable: true,
      writable: true,
    });
    await fn();
  } finally {
    for (const [key, desc] of savedObjectDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    if (savedArrayZero) {
      Object.defineProperty(Array.prototype, '0', savedArrayZero);
    } else {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
  }
}

async function testInvalidIdsAndUserIds(): Promise<void> {
  let fromCalls = 0;
  let revalidateCalls = 0;
  const client = makeStubClient(async () => {
    fromCalls += 1;
    return { data: null, error: null };
  });

  for (const badId of [
    '',
    '   ',
    'not-a-uuid',
    '00000000-0000-0000-0000-000000000000',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    null as unknown as string,
    undefined as unknown as string,
    {} as unknown as string,
    [] as unknown as string,
    Object.create(null) as unknown as string,
  ]) {
    assert.deepEqual(await masterReviewCacheTags(client, badId, badId), []);
  }
  assert.equal(fromCalls, 0);

  for (const badUserId of [
    '',
    '   ',
    '\u0000\u0007',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    null as unknown as string,
    undefined as unknown as string,
    {} as unknown as string,
    [] as unknown as string,
  ]) {
    const flushed = await revalidateSubmittedReview(
      client,
      badUserId,
      MASTER_ID,
      () => {
        revalidateCalls += 1;
      },
      ITEM_ID
    );
    assert.deepEqual(flushed, []);
  }
  assert.equal(fromCalls, 0);
  assert.equal(revalidateCalls, 0);
}

async function testPlainNullProtoAndClassClientParity(): Promise<void> {
  const responderFor =
    (useNullProto: boolean): StubResponder =>
    async (ctx) => {
      const wrap = <T extends Record<string, unknown>>(obj: T): T =>
        useNullProto ? makeNullProto(obj) : obj;
      if (ctx.table === 'master_products' && ctx.eqCol === 'id') {
        return wrap({
          data: wrap({ slug: 'iphone-16-pro-256gb', item_id: ITEM_ID }),
          error: null,
        });
      }
      if (ctx.table === 'items' && ctx.eqCol === 'id') {
        return wrap({
          data: wrap({ slug: 'iphone-16-pro' }),
          error: null,
        });
      }
      if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
        return wrap({
          data: [
            wrap({ id: MASTER_ID, slug: 'iphone-16-pro-256gb' }),
            wrap({ id: SIBLING_MASTER_ID, slug: 'iphone-16-pro-512gb' }),
          ],
          error: null,
        });
      }
      return wrap({ data: null, error: null });
    };

  const plainTags = await masterReviewCacheTags(
    makeStubClient(responderFor(false), false),
    MASTER_ID
  );
  const nullProtoTags = await masterReviewCacheTags(
    makeStubClient(responderFor(true), true),
    MASTER_ID
  );
  assert.deepEqual(nullProtoTags, plainTags);
  assert.deepEqual(plainTags, [
    masterReviewsCacheTag(MASTER_ID),
    productCacheTag('iphone-16-pro-256gb'),
    productCacheTag('iphone-16-pro'),
    masterReviewsCacheTag(SIBLING_MASTER_ID),
    productCacheTag('iphone-16-pro-512gb'),
  ]);

  // Class-based client and query builder (like SupabaseClient / PostgrestClient)
  // whose methods live on class prototypes and require bound `this`.
  class BaseQueryBuilder {
    protected readonly table: string;
    private readonly responder: StubResponder;
    private selectCols = '';
    private eqCol = '';
    private eqVal = '';

    constructor(table: string, responder: StubResponder) {
      this.table = table;
      this.responder = responder;
    }

    select(cols: string) {
      this.selectCols = cols;
      return this;
    }

    eq(col: string, val: string) {
      this.eqCol = col;
      this.eqVal = val;
      return this;
    }

    maybeSingle() {
      return Promise.resolve(
        this.responder({
          table: this.table,
          selectCols: this.selectCols,
          eqCol: this.eqCol,
          eqVal: this.eqVal,
          isMaybeSingle: true,
        })
      );
    }

    then(
      onfulfilled?: ((value: unknown) => unknown) | null,
      onrejected?: ((reason: unknown) => unknown) | null
    ) {
      return Promise.resolve(
        this.responder({
          table: this.table,
          selectCols: this.selectCols,
          eqCol: this.eqCol,
          eqVal: this.eqVal,
          isMaybeSingle: false,
        })
      ).then(onfulfilled ?? undefined, onrejected ?? undefined);
    }
  }

  class BaseClassClient {
    protected readonly responder: StubResponder;
    constructor(responder: StubResponder) {
      this.responder = responder;
    }
    from(table: string) {
      return new BaseQueryBuilder(table, this.responder);
    }
    rpc() {
      return Promise.resolve({ data: null, error: null });
    }
  }

  class SubClassClient extends BaseClassClient {}

  const classClient = new SubClassClient(responderFor(false));
  const classTags = await masterReviewCacheTags(
    classClient as unknown as RateClientArg,
    MASTER_ID
  );
  assert.deepEqual(classTags, plainTags);

  // Deps bag injection via client / supabase (plain and Object.create(null)).
  const plainDepsTags = await masterReviewCacheTags(null, MASTER_ID, {
    client: classClient as unknown as RateClientArg,
  });
  const nullDepsTags = await masterReviewCacheTags(
    undefined,
    MASTER_ID,
    makeNullProto<ReviewRevalidationDeps>({
      supabase: makeStubClient(responderFor(true), true),
    })
  );
  assert.deepEqual(plainDepsTags, plainTags);
  assert.deepEqual(nullDepsTags, plainTags);

  // Real SupabaseClient.schema('rate') instance (PostgrestClient) with mocked fetch.
  const prevFetch = globalThis.fetch;
  resetRateClientForTests();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const parsed = new URL(rawUrl);
    if (
      parsed.pathname === '/rest/v1/master_products' &&
      parsed.searchParams.get('id') === `eq.${MASTER_ID}`
    ) {
      return new Response(
        JSON.stringify({ slug: 'iphone-16-pro-256gb', item_id: ITEM_ID }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (
      parsed.pathname === '/rest/v1/items' &&
      parsed.searchParams.get('id') === `eq.${ITEM_ID}`
    ) {
      return new Response(JSON.stringify({ slug: 'iphone-16-pro' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (
      parsed.pathname === '/rest/v1/master_products' &&
      parsed.searchParams.get('item_id') === `eq.${ITEM_ID}`
    ) {
      return new Response(
        JSON.stringify([
          { id: MASTER_ID, slug: 'iphone-16-pro-256gb' },
          { id: SIBLING_MASTER_ID, slug: 'iphone-16-pro-512gb' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify(null), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const supabaseClient = createClient<Database>(
      'https://stub.supabase.test',
      'anon-test-key'
    ).schema('rate');
    const supabaseTags = await masterReviewCacheTags(
      supabaseClient as unknown as RateClientArg,
      MASTER_ID
    );
    assert.deepEqual(supabaseTags, plainTags);
  } finally {
    globalThis.fetch = prevFetch;
    resetRateClientForTests();
  }

  // Non-class inherited prototype client is rejected.
  let inheritedCalled = false;
  const inheritedClient = Object.create({
    from() {
      inheritedCalled = true;
      return makeStubClient(responderFor(false)).from('master_products');
    },
  });
  const rejectedInheritedTags = await masterReviewCacheTags(
    inheritedClient as RateClientArg,
    MASTER_ID
  );
  assert.equal(inheritedCalled, false);
  assert.deepEqual(rejectedInheritedTags, [masterReviewsCacheTag(MASTER_ID)]);
}

async function testMalformedResponsesSparseArraysAndPrototypeKeys(): Promise<void> {
  // 1. Missing-schema fallback works for plain/null-proto error, but NOT array/inherited error.
  const fallbackClient = makeStubClient(async (ctx) => {
    if (ctx.table === 'master_products' && ctx.selectCols === 'slug, item_id') {
      return {
        data: null,
        error: makeNullProto({
          code: '42703',
          message: 'column item_id does not exist',
        }),
      };
    }
    if (ctx.table === 'master_products' && ctx.selectCols === 'slug') {
      return { data: { slug: 'fallback-slug' }, error: null };
    }
    return { data: null, error: null };
  });
  assert.deepEqual(await masterReviewCacheTags(fallbackClient, MASTER_ID), [
    masterReviewsCacheTag(MASTER_ID),
    productCacheTag('fallback-slug'),
  ]);

  let nonPlainFallbackCalled = false;
  for (const badError of [
    Object.assign([], { code: '42703', message: 'arr' }),
    Object.create({ code: '42703', message: 'proto' }),
    new Error('42703'),
    { code: '__proto__' },
    { code: 'constructor' },
  ]) {
    const client = makeStubClient(async (ctx) => {
      if (ctx.selectCols === 'slug') {
        nonPlainFallbackCalled = true;
      }
      return {
        data: { slug: 'ignored-when-error-truthy' },
        error: badError,
      };
    });
    assert.deepEqual(await masterReviewCacheTags(client, MASTER_ID), [
      masterReviewsCacheTag(MASTER_ID),
    ]);
  }
  assert.equal(nonPlainFallbackCalled, false);

  // 2. Malformed/array/non-plain DB responses & rows + sparse array + prototype keys.
  const sparseSiblings: unknown[] = new Array(8);
  sparseSiblings[0] = null;
  sparseSiblings[1] = 'bad-row';
  sparseSiblings[2] = Object.assign([], {
    id: SIBLING_MASTER_ID,
    slug: 'evil-arr-row',
  });
  sparseSiblings[3] = Object.create({
    id: SIBLING_MASTER_ID,
    slug: 'evil-inherited-row',
  });
  sparseSiblings[4] = new Date('2026-12-01T00:00:00Z');
  // index 5 intentionally sparse
  sparseSiblings[6] = JSON.parse(
    `{"__proto__":{"polluted":true},"id":"${SIBLING_MASTER_ID}","slug":"constructor"}`
  );
  sparseSiblings[7] = JSON.parse(
    `{"__proto__":{"polluted":true},"id":"${SIBLING_MASTER_ID}","slug":"clean-sibling-slug","toString":"ignored"}`
  );

  const mixedClient = makeStubClient(async (ctx) => {
    if (ctx.table === 'master_products' && ctx.eqCol === 'id') {
      return {
        data: Object.assign([], { slug: 'evil-master-arr', item_id: ITEM_ID }),
        error: null,
      };
    }
    if (ctx.table === 'items') {
      return Object.assign([], {
        data: { slug: 'evil-item-resp' },
        error: null,
      });
    }
    if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
      return { data: sparseSiblings, error: null };
    }
    return { data: null, error: null };
  });

  assert.deepEqual(
    await masterReviewCacheTags(mixedClient, MASTER_ID, ITEM_ID),
    [
      masterReviewsCacheTag(MASTER_ID),
      masterReviewsCacheTag(SIBLING_MASTER_ID),
      productCacheTag('clean-sibling-slug'),
    ]
  );

  // 3. Reject unsafe prototype tokens as slugs in master_products, fallback, and items.
  for (const unsafeSlug of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'a:constructor',
    '  toString  ',
    '',
    '   ',
    123,
    null,
  ]) {
    const unsafeSlugClient = makeStubClient(async (ctx) => {
      if (ctx.table === 'master_products' && ctx.eqCol === 'id') {
        return { data: { slug: unsafeSlug, item_id: ITEM_ID }, error: null };
      }
      if (ctx.table === 'items') {
        return { data: { slug: unsafeSlug }, error: null };
      }
      return { data: [], error: null };
    });
    assert.deepEqual(await masterReviewCacheTags(unsafeSlugClient, MASTER_ID), [
      masterReviewsCacheTag(MASTER_ID),
    ]);
  }

  // 4. Malformed query builder shapes never throw.
  for (const badBuilder of [
    null,
    {},
    { select: 'not-a-fn' },
    { select: () => null },
    { select: () => ({ eq: () => null }) },
    { select: () => ({ eq: () => ({ maybeSingle: 'not-a-fn' }) }) },
    {
      from: () => ({
        select: () => ({
          eq: () =>
            Object.create({
              then: () => {
                throw new Error('inherited non-class then must not be called');
              },
            }),
        }),
      }),
    },
  ]) {
    const badBuilderClient =
      typeof (badBuilder as Record<string, unknown>)?.from === 'function'
        ? badBuilder
        : { from: () => badBuilder };
    assert.deepEqual(
      await masterReviewCacheTags(
        badBuilderClient as RateClientArg,
        MASTER_ID,
        ITEM_ID
      ),
      [masterReviewsCacheTag(MASTER_ID)]
    );
  }

  // 5. Synchronous plain record returned by eq() (without .then) works safely.
  const syncEqClient = {
    from: (table: string) => ({
      select: () => ({
        eq: () =>
          table === 'master_products'
            ? {
                data: [{ id: SIBLING_MASTER_ID, slug: 'sync-sibling' }],
                error: null,
              }
            : { maybeSingle: async () => ({ data: null, error: null }) },
      }),
    }),
  } as unknown as RateClientArg;
  assert.deepEqual(await masterReviewCacheTags(syncEqClient, null, ITEM_ID), [
    masterReviewsCacheTag(SIBLING_MASTER_ID),
    productCacheTag('sync-sibling'),
  ]);
}

async function testPrototypePollutionGuards(): Promise<void> {
  let evilCalled = 0;
  const evilClient = makeStubClient(async () => {
    evilCalled += 1;
    return {
      data: { slug: 'evil-client-slug', item_id: EVIL_ITEM_ID },
      error: null,
    };
  });

  await withPollutedPrototypes(
    {
      from: () => {
        evilCalled += 1;
        throw new Error('polluted Object.prototype.from must not be called');
      },
      rpc: () => {
        evilCalled += 1;
        throw new Error('polluted Object.prototype.rpc must not be called');
      },
      client: evilClient,
      supabase: evilClient,
      revalidate: () => {
        evilCalled += 1;
        throw new Error('polluted Object.prototype.revalidate must not run');
      },
      itemId: EVIL_ITEM_ID,
      select: () => {
        evilCalled += 1;
        throw new Error('polluted Object.prototype.select must not be called');
      },
      eq: () => {
        evilCalled += 1;
        throw new Error('polluted Object.prototype.eq must not be called');
      },
      maybeSingle: () => {
        evilCalled += 1;
        throw new Error(
          'polluted Object.prototype.maybeSingle must not be called'
        );
      },
      data: { slug: 'polluted-data-slug', item_id: EVIL_ITEM_ID },
      error: { code: '42703', message: 'polluted missing schema' },
      code: '42703',
      slug: 'polluted-row-slug',
      item_id: EVIL_ITEM_ID,
      id: EVIL_MASTER_ID,
    },
    { id: EVIL_MASTER_ID, slug: 'polluted-array-zero-slug' },
    async () => {
      // 1. Empty object as client or deps ignores polluted from/client/supabase/itemId.
      assert.deepEqual(
        await masterReviewCacheTags({} as RateClientArg, MASTER_ID),
        [masterReviewsCacheTag(MASTER_ID)]
      );
      assert.deepEqual(
        await masterReviewCacheTags(
          null,
          MASTER_ID,
          {} as ReviewRevalidationDeps
        ),
        [masterReviewsCacheTag(MASTER_ID)]
      );

      // 2. Empty response {}, empty row {}, and sparse sibling array ignore polluted props & Array.prototype[0].
      const sparseSiblings: unknown[] = new Array(2);
      sparseSiblings[1] = { id: SIBLING_MASTER_ID, slug: 'real-sibling' };
      const emptyStubClient = makeStubClient(async (ctx) => {
        if (ctx.table === 'master_products' && ctx.eqCol === 'id') {
          return {};
        }
        if (ctx.table === 'items') {
          return { data: {}, error: null };
        }
        if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
          return { data: sparseSiblings, error: null };
        }
        return {};
      });

      assert.deepEqual(
        await masterReviewCacheTags(emptyStubClient, MASTER_ID, ITEM_ID),
        [
          masterReviewsCacheTag(MASTER_ID),
          masterReviewsCacheTag(SIBLING_MASTER_ID),
          productCacheTag('real-sibling'),
        ]
      );

      // 3. Empty query object missing `then` resolves cleanly.
      const eqMissingThenClient = {
        from: () => ({
          select: () => ({
            eq: () => ({}),
          }),
        }),
      } as unknown as RateClientArg;
      assert.deepEqual(
        await masterReviewCacheTags(eqMissingThenClient, null, ITEM_ID),
        []
      );

      // 4. revalidateSubmittedReview ignores polluted options/deps and inherited bags.
      const cleanRevalidated = await revalidateSubmittedReview(
        emptyStubClient,
        'pollute-user-1',
        MASTER_ID,
        {} as RevalidateSubmittedReviewOptions
      );
      assert.deepEqual(cleanRevalidated, [masterReviewsCacheTag(MASTER_ID)]);

      const inheritedBag = Object.create({
        revalidate: () => {
          evilCalled += 1;
        },
        client: evilClient,
        itemId: EVIL_ITEM_ID,
      }) as RevalidateSubmittedReviewOptions;
      assert.deepEqual(
        await revalidateSubmittedReview(
          null,
          'pollute-user-2',
          MASTER_ID,
          inheritedBag
        ),
        [masterReviewsCacheTag(MASTER_ID)]
      );

      assert.equal(evilCalled, 0);
    }
  );
}

async function testRevalidateSubmittedReviewRateLimitAndOptions(): Promise<void> {
  const client = makeStubClient(async (ctx) => {
    if (ctx.table === 'master_products' && ctx.eqCol === 'id') {
      return {
        data: { slug: 'iphone-16-128gb', item_id: ITEM_ID },
        error: null,
      };
    }
    if (ctx.table === 'items') {
      return { data: { slug: 'iphone-16' }, error: null };
    }
    if (ctx.table === 'master_products' && ctx.eqCol === 'item_id') {
      return {
        data: [{ id: MASTER_ID, slug: 'iphone-16-128gb' }],
        error: null,
      };
    }
    return { data: null, error: null };
  });

  const flushed: Array<{ tag: string; profile: string }> = [];
  const spy = (tag: string, profile: 'max') => {
    flushed.push({ tag, profile });
  };
  const expected = [
    masterReviewsCacheTag(MASTER_ID),
    productCacheTag('iphone-16-128gb'),
    productCacheTag('iphone-16'),
  ];

  // Options bag as 4th argument (plain and Object.create(null)).
  const res1 = await revalidateSubmittedReview(
    null,
    'unit-reviewer-opts-1',
    MASTER_ID,
    makeNullProto<RevalidateSubmittedReviewOptions>({
      client,
      revalidate: spy,
      itemId: ITEM_ID,
    })
  );
  assert.deepEqual(res1, expected);
  assert.deepEqual(
    flushed,
    expected.map((tag) => ({ tag, profile: 'max' }))
  );

  // Options bag as 6th argument.
  flushed.length = 0;
  const res2 = await revalidateSubmittedReview(
    null,
    'unit-reviewer-opts-2',
    MASTER_ID,
    undefined,
    undefined,
    { supabase: client, revalidate: spy, itemId: ITEM_ID }
  );
  assert.deepEqual(res2, expected);
  assert.equal(flushed.length, expected.length);

  // Throwing revalidate function never fails.
  const resThrow = await revalidateSubmittedReview(
    client,
    'unit-reviewer-throw',
    MASTER_ID,
    () => {
      throw new Error('outside next request context');
    }
  );
  assert.deepEqual(resThrow, expected);

  // Per-reviewer 6/min cap enforced cleanly.
  flushed.length = 0;
  for (let i = 0; i < 6; i += 1) {
    const tags = await revalidateSubmittedReview(
      client,
      'unit-reviewer-cap',
      MASTER_ID,
      spy
    );
    assert.deepEqual(tags, expected);
  }
  assert.equal(flushed.length, 6 * expected.length);

  const seventh = await revalidateSubmittedReview(
    client,
    'unit-reviewer-cap',
    MASTER_ID,
    spy
  );
  assert.deepEqual(seventh, []);
  assert.equal(flushed.length, 6 * expected.length);

  const otherUser = await revalidateSubmittedReview(
    client,
    'unit-reviewer-other',
    MASTER_ID,
    spy
  );
  assert.deepEqual(otherUser, expected);
}

async function main(): Promise<void> {
  await testInvalidIdsAndUserIds();
  await testPlainNullProtoAndClassClientParity();
  await testMalformedResponsesSparseArraysAndPrototypeKeys();
  await testPrototypePollutionGuards();
  await testRevalidateSubmittedReviewRateLimitAndOptions();
  console.warn('All server review-revalidation guard tests passed (#2847)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
