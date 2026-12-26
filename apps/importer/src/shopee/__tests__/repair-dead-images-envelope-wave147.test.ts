/**
 * DOS/Rate#5364 (Wave 147): harden PostgREST envelopes, query-await safety,
 * deterministic listing pagination, and write verification in
 * `repair-dead-images.ts` while preserving all legacy guard invariants.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { ImageProbe } from '../image-probe.js';
import { planDeadImageRepairs, repairDeadImagesWith } from '../jobs/repair-dead-images.js';
import type { RateSupabaseClient } from '../types.js';

const DEAD_URL = 'https://c.example/dead.png';
const LIVE_URL = 'https://m.example/live.png';

const probeDead: ImageProbe = async url => (url === DEAD_URL ? 'dead' : 'ok');

const FIXABLE_MASTER = {
  id: 'm1',
  slug: 'fixable-master',
  model_key: 'brand:fixable:1',
  images: [DEAD_URL],
  thumbnail: DEAD_URL,
};

const FIXABLE_MASTER_2 = {
  id: 'm2',
  slug: 'second-master',
  model_key: 'brand:second:2',
  images: [DEAD_URL],
  thumbnail: DEAD_URL,
};

const HEALTHY_LISTING = { images: [LIVE_URL] };

interface RecordedOp {
  readonly op: 'select' | 'update';
  readonly table: string;
  readonly filters: ReadonlyArray<readonly [string, string, unknown]>;
  readonly orders: ReadonlyArray<readonly [string, unknown]>;
  readonly rangeBounds?: readonly [number, number];
}

function makeClient(
  handler: (op: RecordedOp) => unknown,
  opts: { rawSync?: boolean; forbidSelectOnUpdate?: boolean } = {}
): RateSupabaseClient & { readonly ops: RecordedOp[] } {
  const ops: RecordedOp[] = [];
  const makeBuilder = (
    op: 'select' | 'update',
    table: string,
    filters: Array<readonly [string, string, unknown]> = [],
    orders: Array<readonly [string, unknown]> = [],
    rangeBounds?: readonly [number, number]
  ): Record<string, unknown> => {
    const dispatch = (): unknown => {
      const rec: RecordedOp = {
        op,
        table,
        filters: [...filters],
        orders: [...orders],
        ...(rangeBounds ? { rangeBounds } : {}),
      };
      ops.push(rec);
      const result = handler(rec);
      if (opts.rawSync) {
        return result;
      }
      return {
        then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          return Promise.resolve(result).then(onFulfilled, onRejected);
        },
      };
    };

    const builder: Record<string, unknown> = {
      select() {
        if (op === 'update' && opts.forbidSelectOnUpdate) {
          throw new Error('Unexpected .select() chained onto update query');
        }
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push(['eq', col, val]);
        if (op === 'update' && filters.length === 2) {
          return dispatch();
        }
        return builder;
      },
      order(col: string, orderOpts?: unknown) {
        orders.push([col, orderOpts]);
        return builder;
      },
      range(from: number, to: number) {
        rangeBounds = [from, to];
        return dispatch();
      },
    };
    return builder;
  };

  return {
    ops,
    from(table: string) {
      return {
        select() {
          return makeBuilder('select', table);
        },
        update() {
          return makeBuilder('update', table);
        },
      };
    },
  } as unknown as RateSupabaseClient & { readonly ops: RecordedOp[] };
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.get = () => {
    throw new Error(`getter ${key} exploded`);
  };
  Object.defineProperty(target, key, desc);
  return target;
}

describe('Wave 147: awaitQueryResult guards revoked Proxies and accessor-only then traps', () => {
  it('fails closed on revoked Proxy envelopes returned synchronously on reads and writes', async () => {
    const makeRevoked = () => {
      const { proxy, revoke } = Proxy.revocable({ data: [FIXABLE_MASTER], error: null }, {});
      revoke();
      return proxy;
    };

    const masterClient = makeClient(() => makeRevoked(), { rawSync: true });
    await assert.rejects(
      () => planDeadImageRepairs(masterClient, probeDead),
      /Failed to read master_products: PostgREST returned a malformed response envelope/
    );

    const listingClient = makeClient(
      op => {
        if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
        return makeRevoked();
      },
      { rawSync: true }
    );
    await assert.rejects(
      () => planDeadImageRepairs(listingClient, probeDead),
      /Failed to read listings of fixable-master: PostgREST returned a malformed response envelope/
    );

    const writeClient = makeClient(
      op => {
        if (op.op === 'update') return makeRevoked();
        if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
        return { data: [HEALTHY_LISTING], error: null };
      },
      { rawSync: true }
    );
    await assert.rejects(
      () => repairDeadImagesWith(writeClient, { apply: true, expect: 1 }, probeDead),
      /Updating fixable-master failed: PostgREST returned a malformed response envelope \(0 written before it\)/
    );

    // Revoked function Proxy also fails closed without throwing raw TypeError.
    const makeRevokedFn = () => {
      const { proxy, revoke } = Proxy.revocable(() => ({ data: [], error: null }), {});
      revoke();
      return proxy;
    };
    const fnProxyClient = makeClient(() => makeRevokedFn(), { rawSync: true });
    await assert.rejects(
      () => planDeadImageRepairs(fnProxyClient, probeDead),
      /Failed to read master_products: PostgREST returned a malformed response envelope/
    );
  });

  it('rejects accessor-only then traps (own getter, own setter, prototype getter) without invoking getters', async () => {
    let getterInvoked = 0;
    const withOwnThenGetter = () => {
      const obj = { data: [FIXABLE_MASTER], error: null };
      Object.defineProperty(obj, 'then', {
        configurable: true,
        get() {
          getterInvoked += 1;
          throw new Error('then getter must not run');
        },
      });
      return obj;
    };

    const ownGetterClient = makeClient(() => withOwnThenGetter(), { rawSync: true });
    await assert.rejects(
      () => planDeadImageRepairs(ownGetterClient, probeDead),
      /Failed to read master_products: PostgREST returned a malformed response envelope/
    );
    assert.equal(getterInvoked, 0);

    const withSetterOnlyThen = () => {
      const obj = { data: [FIXABLE_MASTER], error: null };
      Object.defineProperty(obj, 'then', {
        configurable: true,
        set() {
          // setter-only accessor
        },
      });
      return obj;
    };

    // Both synchronous and Promise-wrapped setter-only then traps fail closed.
    const syncSetterClient = makeClient(() => withSetterOnlyThen(), { rawSync: true });
    await assert.rejects(
      () => planDeadImageRepairs(syncSetterClient, probeDead),
      /Failed to read master_products: PostgREST returned a malformed response envelope/
    );

    const asyncSetterClient = makeClient(() => withSetterOnlyThen(), { rawSync: false });
    await assert.rejects(
      () => planDeadImageRepairs(asyncSetterClient, probeDead),
      /Failed to read master_products: PostgREST returned a malformed response envelope/
    );

    class ProtoThenTrap {
      data = [FIXABLE_MASTER];
      error = null;
      get then(): unknown {
        getterInvoked += 1;
        throw new Error('proto then getter must not run');
      }
    }
    const protoGetterClient = makeClient(() => new ProtoThenTrap(), { rawSync: true });
    await assert.rejects(
      () => planDeadImageRepairs(protoGetterClient, probeDead),
      /Failed to read master_products: PostgREST returned a malformed response envelope/
    );
    assert.equal(getterInvoked, 0);
  });
});

describe('Wave 147: malformed, non-plain, empty, throwing, and falsy-error envelopes fail closed', () => {
  class CustomEnvelope {
    data = [FIXABLE_MASTER];
    error = null;
  }

  const sharedMalformedCases = (): ReadonlyArray<readonly [string, () => unknown]> => [
    ['null', () => null],
    ['undefined', () => undefined],
    ['string primitive', () => 'ok'],
    ['number primitive', () => 200],
    ['boolean primitive', () => true],
    ['symbol primitive', () => Symbol('env')],
    ['array', () => [FIXABLE_MASTER]],
    ['Date instance', () => new Date()],
    ['Map instance', () => new Map([['data', [FIXABLE_MASTER]]])],
    ['RegExp instance', () => /ok/],
    ['class instance', () => new CustomEnvelope()],
    ['empty object {}', () => ({})],
    ['status-only { status: 200 }', () => ({ status: 200 })],
    ['status-only { status: 204 }', () => ({ status: 204 })],
    ['error undefined without data', () => ({ error: undefined })],
    ['data undefined { data: undefined, error: null }', () => ({ data: undefined, error: null })],
    [
      'own __proto__ property',
      () =>
        Object.defineProperty({ data: [FIXABLE_MASTER], error: null }, '__proto__', {
          value: {},
          enumerable: true,
        }),
    ],
    [
      'Proxy with throwing ownKeys',
      () =>
        new Proxy(
          { data: [FIXABLE_MASTER], error: null },
          {
            ownKeys() {
              throw new Error('ownKeys exploded');
            },
          }
        ),
    ],
    [
      'Proxy with throwing getPrototypeOf',
      () =>
        new Proxy(
          { data: [FIXABLE_MASTER], error: null },
          {
            getPrototypeOf() {
              throw new Error('getPrototypeOf exploded');
            },
          }
        ),
    ],
    [
      'Proxy with throwing getOwnPropertyDescriptor',
      () =>
        new Proxy(
          { data: [FIXABLE_MASTER], error: null },
          {
            getOwnPropertyDescriptor() {
              throw new Error('desc exploded');
            },
          }
        ),
    ],
    ['throwing data getter', () => withThrowingGetter({ error: null }, 'data')],
    ['throwing status getter', () => withThrowingGetter({ data: [], error: null }, 'status')],
    ['throwing error getter', () => withThrowingGetter({ data: [] }, 'error')],
    ['falsy error false', () => ({ data: [FIXABLE_MASTER], error: false })],
    ['falsy error 0', () => ({ data: [FIXABLE_MASTER], error: 0 })],
    ['falsy error -0', () => ({ data: [FIXABLE_MASTER], error: -0 })],
    ['falsy error empty string', () => ({ data: [FIXABLE_MASTER], error: '' })],
    ['falsy error control-only string', () => ({ data: [FIXABLE_MASTER], error: ' \n\t\u0000 ' })],
    ['falsy error NaN', () => ({ data: [FIXABLE_MASTER], error: Number.NaN })],
    ['falsy error 0n', () => ({ data: [FIXABLE_MASTER], error: 0n })],
    ['error object with details fallback', () => ({ data: [], error: { details: 'db down' } })],
    ['error object with code fallback', () => ({ data: [], error: { code: 'PGRST500' } })],
  ];

  it('rejects every malformed envelope on master_products read, listings read, and update write', async () => {
    for (const [label, makeBad] of sharedMalformedCases()) {
      const masterClient = makeClient(() => makeBad());
      await assert.rejects(
        () => planDeadImageRepairs(masterClient, probeDead),
        /Failed to read master_products:/,
        `master_products read should reject ${label}`
      );

      const listingClient = makeClient(op => {
        if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
        return makeBad();
      });
      await assert.rejects(
        () => planDeadImageRepairs(listingClient, probeDead),
        /Failed to read listings of fixable-master:/,
        `listings read should reject ${label}`
      );

      const writeClient = makeClient(op => {
        if (op.op === 'update') return makeBad();
        if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
        return { data: [HEALTHY_LISTING], error: null };
      });
      await assert.rejects(
        () => repairDeadImagesWith(writeClient, { apply: true, expect: 1 }, probeDead),
        /Updating fixable-master failed:.*\(0 written before it\)/,
        `update write should reject ${label}`
      );
    }
  });

  it('rejects { error: null } (missing data) on reads while allowing it on writes', async () => {
    const readMissingData = makeClient(() => ({ error: null }));
    await assert.rejects(
      () => planDeadImageRepairs(readMissingData, probeDead),
      /Failed to read master_products: PostgREST returned a response without data/
    );

    const writeOmittedData = makeClient(
      op => {
        if (op.op === 'update') return { error: null };
        if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
        return { data: [HEALTHY_LISTING], error: null };
      },
      { forbidSelectOnUpdate: true }
    );
    const res = await repairDeadImagesWith(writeOmittedData, { apply: true, expect: 1 }, probeDead);
    assert.equal(res.written, 1);
  });

  it('accepts null-prototype envelopes on reads and writes', async () => {
    const client = makeClient(
      op => {
        if (op.op === 'update') return nullProto({ data: null, error: null, status: 204 });
        if (op.table === 'master_products') {
          return nullProto({ data: [FIXABLE_MASTER], error: null, status: 200 });
        }
        return nullProto({ data: [HEALTHY_LISTING], error: null, status: 206 });
      },
      { forbidSelectOnUpdate: true }
    );
    const res = await repairDeadImagesWith(client, { apply: true, expect: 1 }, probeDead);
    assert.equal(res.scanned, 1);
    assert.equal(res.written, 1);
  });
});

describe('Wave 147: HTTP status validation distinguishes reads vs writes', () => {
  const invalidStatuses: ReadonlyArray<readonly [string, unknown]> = [
    ['0', 0],
    ['-0', -0],
    ['-1', -1],
    ['100', 100],
    ['101', 101],
    ['199', 199],
    ['205', 205],
    ['300', 300],
    ['301', 301],
    ['302', 302],
    ['304', 304],
    ['307', 307],
    ['400', 400],
    ['401', 401],
    ['403', 403],
    ['404', 404],
    ['429', 429],
    ['500', 500],
    ['502', 502],
    ['503', 503],
    ['504', 504],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['float 200.5', 200.5],
    ['string "200"', '200'],
    ['control-char string "200\\r\\n"', '200\r\n'],
    ['invalid string "ok\\u0000"', 'ok\u0000'],
    ['null', null],
    ['boolean true', true],
    ['object {}', {}],
  ];

  it('rejects all invalid/non-2xx/205 statuses on reads and writes, and rejects 204 on reads', async () => {
    for (const [label, badStatus] of [...invalidStatuses, ['204', 204] as const]) {
      const masterClient = makeClient(() => ({
        data: [FIXABLE_MASTER],
        error: null,
        status: badStatus,
      }));
      await assert.rejects(
        () => planDeadImageRepairs(masterClient, probeDead),
        /Failed to read master_products: PostgREST returned (?:invalid HTTP status|HTTP status)/,
        `master_products read should reject status ${label}`
      );

      const listingClient = makeClient(op => {
        if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
        return { data: [HEALTHY_LISTING], error: null, status: badStatus };
      });
      await assert.rejects(
        () => planDeadImageRepairs(listingClient, probeDead),
        /Failed to read listings of fixable-master: PostgREST returned (?:invalid HTTP status|HTTP status)/,
        `listings read should reject status ${label}`
      );
    }

    for (const [label, badStatus] of invalidStatuses) {
      const writeClient = makeClient(op => {
        if (op.op === 'update') return { data: null, error: null, status: badStatus };
        if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
        return { data: [HEALTHY_LISTING], error: null };
      });
      await assert.rejects(
        () => repairDeadImagesWith(writeClient, { apply: true, expect: 1 }, probeDead),
        /Updating fixable-master failed: PostgREST returned (?:invalid HTTP status|HTTP status)/,
        `update write should reject status ${label}`
      );
    }
  });

  it('accepts HTTP 204 on writes with { data: null, error: null, status: 204 } and { error: null, status: 204 }', async () => {
    for (const envelope of [
      { data: null, error: null, status: 204 },
      { error: null, status: 204 },
      { data: null, status: 204 },
    ]) {
      const client = makeClient(
        op => {
          if (op.op === 'update') return envelope;
          if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
          return { data: [HEALTHY_LISTING], error: null };
        },
        { forbidSelectOnUpdate: true }
      );
      const res = await repairDeadImagesWith(client, { apply: true, expect: 1 }, probeDead);
      assert.equal(res.written, 1);
    }
  });

  it('handles real @supabase/supabase-js HTTP 204 on GET as failure while allowing HTTP 204 on PATCH', async () => {
    const makeRealClient = (
      masterGetRes: () => Response,
      productsGetRes: () => Response,
      patchRes: () => Response,
      seenUrls?: string[]
    ) =>
      createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            seenUrls?.push(`${(init?.method ?? 'GET').toUpperCase()} ${reqUrl}`);
            const parsedUrl = new URL(reqUrl);
            const pathTail = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            if (pathTail === 'master_products' && method === 'PATCH') return patchRes();
            if (pathTail === 'master_products' && method === 'GET') return masterGetRes();
            if (pathTail === 'products' && method === 'GET') return productsGetRes();
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate') as unknown as RateSupabaseClient;

    const okMasterGet = () =>
      new Response(JSON.stringify([FIXABLE_MASTER]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const okProductsGet = () =>
      new Response(JSON.stringify([HEALTHY_LISTING]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const okPatch204 = () => new Response(null, { status: 204 });

    // GET /master_products 204 fails closed.
    await assert.rejects(
      () =>
        planDeadImageRepairs(
          makeRealClient(() => new Response(null, { status: 204 }), okProductsGet, okPatch204),
          probeDead
        ),
      /Failed to read master_products: PostgREST returned HTTP status 204/
    );

    // GET /products 204 fails closed.
    await assert.rejects(
      () =>
        planDeadImageRepairs(
          makeRealClient(okMasterGet, () => new Response(null, { status: 204 }), okPatch204),
          probeDead
        ),
      /Failed to read listings of fixable-master: PostgREST returned HTTP status 204/
    );

    // PATCH /master_products 205 fails closed.
    await assert.rejects(
      () =>
        repairDeadImagesWith(
          makeRealClient(okMasterGet, okProductsGet, () => new Response(null, { status: 205 })),
          { apply: true, expect: 1 },
          probeDead
        ),
      /Updating fixable-master failed: PostgREST returned HTTP status 205 \(0 written before it\)/
    );

    // PATCH /master_products 204 succeeds and listing GET includes deterministic id.asc tie-breaker.
    const seenUrls: string[] = [];
    const okRes = await repairDeadImagesWith(
      makeRealClient(okMasterGet, okProductsGet, okPatch204, seenUrls),
      { apply: true, expect: 1 },
      probeDead
    );
    assert.equal(okRes.written, 1);
    const productsGetUrl = seenUrls.find(u => u.startsWith('GET ') && u.includes('/products?'));
    assert.ok(productsGetUrl, 'expected GET /products request');
    const orderParam = new URL(productsGetUrl.slice(4)).searchParams.get('order');
    assert.equal(orderParam, 'last_crawled_at.desc.nullslast,id.asc');
  });
});

describe('Wave 147: non-array read pages and deterministic listing ordering', () => {
  const nonArrayValues: ReadonlyArray<readonly [string, () => unknown]> = [
    ['null', () => null],
    ['plain object', () => ({ id: 'm1' })],
    ['string', () => '[]'],
    ['number', () => 0],
    ['boolean', () => false],
    ['Date', () => new Date()],
    [
      'revoked Array Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable([FIXABLE_MASTER], {});
        revoke();
        return proxy;
      },
    ],
    [
      'Array Proxy with throwing length getter',
      () =>
        new Proxy([FIXABLE_MASTER], {
          get(target, prop, receiver) {
            if (prop === 'length') throw new Error('length exploded');
            return Reflect.get(target, prop, receiver);
          },
        }),
    ],
  ];

  it('rejects non-array data on master_products read (page 1 and page 2) instead of terminating pagination early', async () => {
    for (const [label, makeNonArray] of nonArrayValues) {
      const page1Client = makeClient(() => ({ data: makeNonArray(), error: null, status: 200 }));
      await assert.rejects(
        () => planDeadImageRepairs(page1Client, probeDead),
        /Failed to read master_products: PostgREST (?:returned non-array data|response data length getter threw)/,
        `master_products page 1 should reject ${label}`
      );
    }

    // Page 1 returns 1000 rows, page 2 returns data: null -> must throw, not return 1000 rows.
    const fullPage = Array.from({ length: 1000 }, (_, i) => ({
      id: `m-${i}`,
      slug: `slug-${i}`,
      images: [LIVE_URL],
      thumbnail: LIVE_URL,
    }));
    const page2TruncatedClient = makeClient(op => {
      const [from] = op.rangeBounds ?? [0, 999];
      if (from === 0) return { data: fullPage, error: null, status: 206 };
      return { data: null, error: null, status: 200 };
    });
    await assert.rejects(
      () => planDeadImageRepairs(page2TruncatedClient, probeDead),
      /Failed to read master_products: PostgREST returned non-array data/
    );
  });

  it('rejects non-array data on products listing read (page 1 and page 2) instead of terminating early', async () => {
    for (const [label, makeNonArray] of nonArrayValues) {
      const page1Client = makeClient(op => {
        if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
        return { data: makeNonArray(), error: null, status: 200 };
      });
      await assert.rejects(
        () => planDeadImageRepairs(page1Client, probeDead),
        /Failed to read listings of fixable-master: PostgREST (?:returned non-array data|response data length getter threw)/,
        `products listing page 1 should reject ${label}`
      );
    }

    // Page 1 returns 100 dead listings, page 2 returns data: {} -> must throw.
    const hundredDeadListings = Array.from({ length: 100 }, () => ({ images: [DEAD_URL] }));
    const page2ListingClient = makeClient(op => {
      if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
      const [from] = op.rangeBounds ?? [0, 99];
      if (from === 0) return { data: hundredDeadListings, error: null, status: 206 };
      return { data: { images: [LIVE_URL] }, error: null, status: 200 };
    });
    await assert.rejects(
      () => planDeadImageRepairs(page2ListingClient, probeDead),
      /Failed to read listings of fixable-master: PostgREST returned non-array data/
    );
  });

  it('chains deterministic .order("id", { ascending: true }) tie-breaker on products listing query when chainable', async () => {
    const client = makeClient(op => {
      if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
      return { data: [HEALTHY_LISTING], error: null };
    });
    const plan = await planDeadImageRepairs(client, probeDead);
    assert.equal(plan.replace.length, 1);

    const listingOp = client.ops.find(op => op.table === 'products');
    assert.ok(listingOp, 'expected products listing query');
    assert.deepEqual(listingOp.orders, [
      ['last_crawled_at', { ascending: false, nullsFirst: false }],
      ['id', { ascending: true }],
    ]);
  });

  it('falls back cleanly when .order() returns a non-chainable range-only object even under Object.prototype.order pollution', async () => {
    const prevOrder = Object.getOwnPropertyDescriptor(Object.prototype, 'order');
    Object.defineProperty(Object.prototype, 'order', {
      configurable: true,
      writable: true,
      value() {
        throw new Error('polluted Object.prototype.order must not be called');
      },
    });
    try {
      const minimalClient = {
        from(table: string) {
          return {
            select() {
              if (table === 'master_products') {
                return {
                  eq: () => ({
                    eq: () => ({
                      order: () => ({
                        range: () => Promise.resolve({ data: [FIXABLE_MASTER], error: null }),
                      }),
                    }),
                  }),
                };
              }
              return {
                eq: () => ({
                  order: () => ({
                    // Intentionally no `.order` method on this stage: only `.range`.
                    range: () => Promise.resolve({ data: [HEALTHY_LISTING], error: null }),
                  }),
                }),
              };
            },
          };
        },
      } as unknown as RateSupabaseClient;

      const plan = await planDeadImageRepairs(minimalClient, probeDead);
      assert.equal(plan.replace.length, 1);
      assert.equal(plan.replace[0]!.plan.thumbnail, LIVE_URL);
    } finally {
      if (prevOrder) Object.defineProperty(Object.prototype, 'order', prevOrder);
      else Reflect.deleteProperty(Object.prototype, 'order');
    }
  });
});

describe('Wave 147: write path verification on 200 array responses and partial-write accounting', () => {
  it('accepts 200 array response with a single matching row or single plain row without id', async () => {
    for (const data of [[{ id: 'm1' }], [{ slug: 'fixable-master' }]]) {
      const client = makeClient(
        op => {
          if (op.op === 'update') return { data, error: null, status: 200 };
          if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
          return { data: [HEALTHY_LISTING], error: null };
        },
        { forbidSelectOnUpdate: true }
      );
      const res = await repairDeadImagesWith(client, { apply: true, expect: 1 }, probeDead);
      assert.equal(res.written, 1);
    }
  });

  it('rejects empty arrays, multi-row arrays, mismatched ids, non-plain rows, sparse arrays, and non-array data on writes', async () => {
    const badWritePayloads: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
      ['empty array data: []', () => [], /matched 0 rows/],
      ['two rows', () => [{ id: 'm1' }, { id: 'm2' }], /returned 2 rows \(expected 1\)/],
      ['mismatched row id', () => [{ id: 'other-id' }], /mismatched row id/],
      ['null row id', () => [{ id: null }], /mismatched row id/],
      ['undefined row id', () => [{ id: undefined }], /mismatched row id/],
      ['throwing row id getter', () => [withThrowingGetter({}, 'id')], /unreadable id/],
      ['null row element', () => [null], /non-plain row/],
      ['primitive row element', () => ['m1'], /non-plain row/],
      ['Date row element', () => [new Date()], /non-plain row/],
      ['sparse 1-slot array', () => new Array<unknown>(1), /sparse row/],
      ['string non-array data', () => 'ok', /unexpected non-array data/],
      ['plain object non-array data', () => ({ id: 'm1' }), /unexpected non-array data/],
      ['number non-array data', () => 1, /unexpected non-array data/],
      [
        'revoked Proxy non-array data',
        () => {
          const { proxy, revoke } = Proxy.revocable([{ id: 'm1' }], {});
          revoke();
          return proxy;
        },
        /unexpected non-array data/,
      ],
      [
        'throwing length getter on array data',
        () =>
          new Proxy([{ id: 'm1' }], {
            get(target, prop, receiver) {
              if (prop === 'length') throw new Error('length exploded');
              return Reflect.get(target, prop, receiver);
            },
          }),
        /data length getter threw/,
      ],
    ];

    for (const [label, makeData, pattern] of badWritePayloads) {
      const client = makeClient(
        op => {
          if (op.op === 'update') return { data: makeData(), error: null, status: 200 };
          if (op.table === 'master_products') return { data: [FIXABLE_MASTER], error: null };
          return { data: [HEALTHY_LISTING], error: null };
        },
        { forbidSelectOnUpdate: true }
      );
      await assert.rejects(
        () => repairDeadImagesWith(client, { apply: true, expect: 1 }, probeDead),
        pattern,
        `write should fail closed on ${label}`
      );
    }
  });

  it('reports exact prior written count when a later master write fails closed', async () => {
    let updateCalls = 0;
    const client = makeClient(
      op => {
        if (op.op === 'update') {
          updateCalls += 1;
          if (updateCalls === 1) {
            return { data: [{ id: 'm1' }], error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        }
        if (op.table === 'master_products') {
          return { data: [FIXABLE_MASTER, FIXABLE_MASTER_2], error: null };
        }
        return { data: [HEALTHY_LISTING], error: null };
      },
      { forbidSelectOnUpdate: true }
    );

    await assert.rejects(
      () => repairDeadImagesWith(client, { apply: true, expect: 2 }, probeDead),
      /Updating second-master failed: PostgREST update matched 0 rows \(1 written before it\)/
    );
    assert.equal(updateCalls, 2);
  });
});
