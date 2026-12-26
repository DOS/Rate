import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { ProductPointsDeps } from '../product-points';

Object.assign(globalThis, { AsyncLocalStorage });

let rateApi!: typeof import('@/lib/rate-api');
let productPoints!: typeof import('../product-points');

before(async () => {
  rateApi = await import('@/lib/rate-api');
  productPoints = await import('../product-points');
});

afterEach(() => {
  rateApi.resetRateClientForTests();
});

const MASTER_ID = '11111111-1111-4111-8111-111111115246';
const ITEM_ID = '22222222-2222-4222-8222-222222225246';
const PAGE_SIZE = 1000;

type QueryPath = 'points' | 'reviews' | 'master' | 'item-direct';
const PAGED_PATHS = ['points', 'reviews', 'item-direct'] as const;
const QUERY_PATHS: readonly QueryPath[] = [...PAGED_PATHS, 'master'];

const NON_ACTIONABLE_STATUSES = [
  0, 100, 103, 199, 204, 205, 300, 304, 399, 429, 500, 503, 599,
] as const;
const SPOOFED_CODES = ['42P01', '42703', 'PGRST204', 'PGRST103'] as const;

function pointRow(id: string): Record<string, unknown> {
  return {
    id,
    master_id: MASTER_ID,
    criterion_key: 'battery',
    kind: 'pro',
    label: 'Pin dung lau ca ngay',
    support: 2,
    reviewer_count: 3,
    has_expert: false,
    first_seen: '2026-11-01T00:00:00Z',
    last_seen: '2026-11-02T00:00:00Z',
    method: 'ai',
    updated_at: '2026-11-03T00:00:00Z',
  };
}

function reviewRow(id: string): Record<string, unknown> {
  return {
    id,
    reviewer_type: 'user',
    helpfulness_weight: 1,
    created_at: '2026-11-01T12:00:00Z',
    platform_created_at: '2026-11-01T12:00:00Z',
    criteria_version: 1,
    review_points: [
      {
        id: `${id}-pt`,
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dung lau ca ngay',
        method: 'writer',
        created_at: '2026-11-01T12:00:00Z',
      },
    ],
    review_flags: { include_in_rating: true, verdict: 'authentic' },
  };
}

type Responder = (path: QueryPath, from: number) => unknown;

/** Runs every query through `respond`; `undefined` means the healthy answer. */
function makeClient(
  respond: Responder,
  calls: Array<{ path: QueryPath; from: number }> = []
): NonNullable<ProductPointsDeps['client']> {
  const healthy = (path: QueryPath): unknown => {
    if (path === 'master') {
      return { data: { item_id: ITEM_ID }, error: null, status: 200 };
    }
    const row =
      path === 'points'
        ? pointRow('pt-1')
        : reviewRow(path === 'reviews' ? 'rev-1' : 'rev-direct');
    return { data: [row], error: null, status: 200, count: 1 };
  };
  const client = {
    from(table: string) {
      let itemDirect = false;
      const run = async (from: number) => {
        const path: QueryPath =
          table === 'product_points'
            ? 'points'
            : table === 'master_products'
              ? 'master'
              : itemDirect
                ? 'item-direct'
                : 'reviews';
        calls.push({ path, from });
        const answer = respond(path, from);
        return answer === undefined ? healthy(path) : answer;
      };
      const builder = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        filter: () => builder,
        lte: () => builder,
        order: () => builder,
        is: () => {
          itemDirect = true;
          return builder;
        },
        range: (from: number) => run(from),
        maybeSingle: () => run(0),
      };
      return builder;
    },
  };
  return client as unknown as NonNullable<ProductPointsDeps['client']>;
}

const read = (client: NonNullable<ProductPointsDeps['client']>) =>
  productPoints.getMasterProductPoints(MASTER_ID, 'smartphones', null, {
    client,
  });

async function assertUnavailable(
  target: QueryPath,
  envelope: unknown,
  label: string,
  message?: RegExp
): Promise<void> {
  const calls: Array<{ path: QueryPath; from: number }> = [];
  await assert.rejects(
    () => read(makeClient((p) => (p === target ? envelope : undefined), calls)),
    (err: unknown) => {
      assert.ok(err instanceof rateApi.RateDataUnavailableError, label);
      if (message) assert.match(err.message, message, label);
      return true;
    },
    `${target}: ${label} must reject`
  );
  assert.equal(calls.at(-1)?.path, target, `${target}: ${label} failed early`);
}

describe('Wave 138: product-points.ts fails closed on unreliable answers (DOS/Rate#5246)', () => {
  it('reads all four query paths when every answer is healthy', async () => {
    const calls: Array<{ path: QueryPath; from: number }> = [];
    const result = await read(makeClient(() => undefined, calls));
    assert.deepEqual(
      result.rows.map((r) => r.id),
      ['pt-1']
    );
    assert.equal(result.reviewCount, 2);
    assert.deepEqual(
      calls.map((c) => c.path),
      ['points', 'reviews', 'master', 'item-direct']
    );
  });

  it('rejects error-less non-actionable statuses on every path', async () => {
    for (const path of QUERY_PATHS) {
      const data = path === 'master' ? null : [];
      for (const status of NON_ACTIONABLE_STATUSES) {
        for (const value of [status, String(status)]) {
          await assertUnavailable(
            path,
            { data, error: null, status: value },
            `error-less ${typeof value} ${status}`,
            status === 0 ? undefined : new RegExp(`HTTP ${status}`)
          );
        }
      }
    }
  });

  it('never trusts a missing-schema or range code sent with a non-actionable status', async () => {
    for (const path of QUERY_PATHS) {
      for (const status of NON_ACTIONABLE_STATUSES) {
        for (const code of SPOOFED_CODES) {
          for (const value of [status, String(status)]) {
            const label = `${typeof value} ${status} + ${code}`;
            await assertUnavailable(
              path,
              { data: null, error: { code, message: 'x' }, status: value },
              `top-level ${label}`
            );
            await assertUnavailable(
              path,
              { data: null, error: { code, message: 'x', status: value } },
              `error.status ${label}`
            );
            await assertUnavailable(
              path,
              {
                data: null,
                error: { code, message: 'x', status: value },
                status: 400,
              },
              `400 with error.status ${label}`
            );
          }
        }
      }
    }
  });

  it('does not end pagination on PGRST103 with a non-actionable status, but does on 416', async () => {
    for (const target of PAGED_PATHS) {
      const makeRow = target === 'points' ? pointRow : reviewRow;
      const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) =>
        makeRow(`row-${i}`)
      );
      const paged = (secondPage: unknown) =>
        makeClient((path, from) => {
          if (path !== target) return undefined;
          return from === 0
            ? { data: fullPage, error: null, status: 200, count: 2000 }
            : secondPage;
        });
      const error = { code: 'PGRST103', message: 'range not satisfiable' };

      for (const status of NON_ACTIONABLE_STATUSES) {
        for (const secondPage of [
          { data: null, error, status },
          { data: null, error: { ...error, status } },
        ]) {
          await assert.rejects(
            () => read(paged(secondPage)),
            rateApi.RateDataUnavailableError,
            `${target}: page 2 PGRST103 with ${status} must reject`
          );
        }
      }

      const result = await read(paged({ data: null, error, status: 416 }));
      assert.ok(result.rows.length > 0, `${target}: 416 ends the read`);
    }
  });

  it('still treats a missing column on 4xx as an absent optional schema', async () => {
    for (const path of ['master', 'item-direct'] as const) {
      const result = await read(
        makeClient((p) =>
          p === path
            ? {
                data: null,
                error: { code: '42703', message: 'column does not exist' },
                status: 400,
              }
            : undefined
        )
      );
      assert.equal(result.rows.length, 1);
      assert.equal(result.reviewCount, 1);
    }
  });

  it('rejects sparse, unreadable, oversized and non-plain pages', async () => {
    class RowClass {
      id = 'class-row';
    }
    for (const path of PAGED_PATHS) {
      const good = path === 'points' ? pointRow('ok') : reviewRow('ok');
      const revokedRow = Proxy.revocable({}, {});
      revokedRow.revoke();
      const revokedPage = Proxy.revocable<unknown[]>([], {});
      revokedPage.revoke();
      const sparse: unknown[] = [good];
      sparse.length = 3;
      const badLength = (value: unknown) =>
        new Proxy<unknown[]>([good], {
          get: (target, prop, receiver) =>
            prop === 'length' ? value : Reflect.get(target, prop, receiver),
        });

      const pages: Array<[string, unknown]> = [
        ['hole only', new Array(1)],
        ['trailing holes', sparse],
        [
          'throwing index getter',
          Object.defineProperty([good, good], 1, {
            get() {
              throw new Error('SECRET_INDEX');
            },
          }),
        ],
        [
          'throwing length',
          new Proxy<unknown[]>([good], {
            get(target, prop, receiver) {
              if (prop === 'length') throw new Error('SECRET_LENGTH');
              return Reflect.get(target, prop, receiver);
            },
          }),
        ],
        ['fractional length', badLength(1.5)],
        ['negative length', badLength(-1)],
        ['string length', badLength('1')],
        ['oversized page', new Array(50_001).fill(good)],
        ['revoked page', revokedPage.proxy],
        ['array-like object', { 0: good, length: 1 }],
        ...[
          null,
          undefined,
          'row',
          7,
          true,
          new Date(),
          new Map(),
          [good],
          new RowClass(),
          Object.create(good) as unknown,
          revokedRow.proxy,
        ].map((row, i): [string, unknown] => [`bad row #${i}`, [good, row]]),
      ];
      for (const [label, data] of pages) {
        await assertUnavailable(
          path,
          { data, error: null, status: 200, count: 1 },
          label,
          /Malformed database response data/
        );
      }
    }
  });

  it('accepts only null or a plain record from the master item lookup', async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const [label, data] of [
      ['empty array', []],
      ['array of rows', [{ item_id: ITEM_ID }]],
      ['string', ITEM_ID],
      ['empty string', ''],
      ['number', 0],
      ['false', false],
      ['undefined', undefined],
      ['Date', new Date()],
      ['Map', new Map([['item_id', ITEM_ID]])],
      ['delegated record', Object.create({ item_id: ITEM_ID })],
      ['revoked proxy', revoked.proxy],
    ] as Array<[string, unknown]>) {
      await assertUnavailable(
        'master',
        { data, error: null, status: 200 },
        label,
        /Malformed database response data/
      );
    }

    for (const data of [null, {}, { item_id: null }]) {
      const calls: Array<{ path: QueryPath; from: number }> = [];
      const result = await read(
        makeClient(
          (p) =>
            p === 'master' ? { data, error: null, status: 200 } : undefined,
          calls
        )
      );
      assert.equal(result.reviewCount, 1);
      assert.ok(!calls.some((c) => c.path === 'item-direct'));
    }
  });

  it('never stores a failed read in the Data Cache', async () => {
    const globalRecord = globalThis as unknown as Record<string, unknown>;
    const hadOwn = Object.hasOwn(globalRecord, '__incrementalCache');
    const previous = globalRecord.__incrementalCache;
    let writes = 0;
    globalRecord.__incrementalCache = {
      isOnDemandRevalidate: false,
      generateSimpleCacheKey: async (key: string) => key,
      get: async () => null,
      set: async () => {
        writes += 1;
      },
    };
    const readCached = (slug: string, respond: Responder) => {
      rateApi.setRateClientForTests(makeClient(respond));
      return productPoints.getCachedMasterProductPoints(
        MASTER_ID,
        slug,
        'smartphones'
      );
    };
    try {
      let n = 0;
      for (const path of QUERY_PATHS) {
        for (const envelope of [
          { data: null, error: { code: '42703', message: 'x' }, status: 429 },
          { data: null, error: { code: '42P01', message: 'x' }, status: 204 },
          { data: 'not rows', error: null, status: 200 },
        ]) {
          n += 1;
          await assert.rejects(
            () =>
              readCached(`wave138-${n}`, (p) =>
                p === path ? envelope : undefined
              ),
            rateApi.RateDataUnavailableError
          );
        }
      }
      assert.equal(writes, 0);

      const ok = await readCached('wave138-ok', () => undefined);
      assert.equal(ok.reviewCount, 2);
      assert.equal(writes, 1, 'the stub cache does record a healthy read');
    } finally {
      if (hadOwn) globalRecord.__incrementalCache = previous;
      else delete globalRecord.__incrementalCache;
    }
  });
});
