/**
 * DOS/Rate#5150: `AiReviewAnalyzer` must fail closed on malformed PostgREST envelopes and on
 * error-less non-2xx statuses, so an outage can never overwrite flags owned by another detector
 * or report a write that did not happen.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AiReviewAnalyzer,
  ANALYZER_PRESERVED_DETECTORS,
  type ReviewInputItem,
} from '../ai-review-analyzer.js';
import type { RateSupabaseClient } from '../types.js';

type Op =
  | 'review_flags.select'
  | 'review_flags.upsert'
  | 'reviews.update'
  | 'review_analysis.upsert'
  | 'master_products.update'
  | 'review_votes.delete'
  | 'review_votes.upsert'
  | 'rpc.refresh_master_product_rating'
  | 'rpc.refresh_item_stats';

type Responder = (from: number) => unknown;

const REVIEWS: ReviewInputItem[] = [1, 2].map(n => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  rating_star: 5,
  comment: `Detailed buyer review #${n}: battery lasts all day and the screen is sharp.`,
}));

const PRESERVED_ROW = {
  review_id: REVIEWS[0]!.id,
  detector: ANALYZER_PRESERVED_DETECTORS[0]!,
  verdict: 'fake',
  flag_category: 'seeding_fake',
  include_in_rating: false,
  fake_probability: 0.95,
};

/** Records each executed operation and answers with the override, or a valid response. */
function makeClient(overrides: Partial<Record<Op, Responder>> = {}, withRpc = true) {
  const calls: Op[] = [];
  const upsertedFlagIds: string[] = [];
  const run = async (op: Op, from = 0): Promise<unknown> => {
    calls.push(op);
    const override = overrides[op];
    if (override) return override(from);
    return op === 'review_flags.select'
      ? { data: [], error: null, count: 0, status: 200 }
      : { data: null, error: null, status: 204 };
  };
  const client = {
    from(table: string) {
      return {
        select() {
          let from = 0;
          const builder = {
            in: () => builder,
            order: () => builder,
            range(start: number) {
              from = start;
              return builder;
            },
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              run(`${table}.select` as Op, from).then(resolve, reject),
          };
          return builder;
        },
        upsert(rows: unknown) {
          if (table === 'review_flags') {
            upsertedFlagIds.push(...(rows as Array<{ review_id: string }>).map(r => r.review_id));
          }
          return run(`${table}.upsert` as Op);
        },
        update: () => ({ eq: () => run(`${table}.update` as Op) }),
        delete: () => ({ eq: () => ({ eq: () => run(`${table}.delete` as Op) }) }),
      };
    },
    ...(withRpc ? { rpc: (name: string) => run(`rpc.${name}` as Op) } : {}),
  } as unknown as RateSupabaseClient;
  return { client, calls, upsertedFlagIds };
}

function persist(client: RateSupabaseClient, target: { masterId?: string; itemId?: string } = {}) {
  return new AiReviewAnalyzer({ provider: 'openai', apiKey: '' }).persistAnalysisToSupabase(
    client,
    { productId: 'prod-1', reviews: REVIEWS, ...target }
  );
}

function throwingGetter(key: string, rest: Record<string, unknown> = {}): unknown {
  return Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    get() {
      throw new Error(`${key} getter`);
    },
  });
}

function revokedProxy(target: object): unknown {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

/** Responses no read or write may accept. */
const BAD_ENVELOPES: ReadonlyArray<readonly [string, () => unknown]> = [
  ...[0, 100, 199, 300, 404, 429, 500, 503].map(
    status => [`error-less ${status}`, () => ({ data: null, error: null, status })] as const
  ),
  ...[-0, 999, 200.5, NaN, 'bad', null].map(
    status =>
      [
        `invalid status ${Object.is(status, -0) ? '-0' : String(status)}`,
        () => ({ data: [], error: null, status }),
      ] as const
  ),
  ['null envelope', () => null],
  ['undefined envelope', () => undefined],
  ['string envelope', () => 'upstream unavailable'],
  ['array envelope', () => []],
  ['class instance envelope', () => new Map()],
  ['empty envelope', () => ({})],
  ['status-only envelope', () => ({ status: 200 })],
  ['throwing error getter', () => throwingGetter('error', { data: [], status: 200 })],
  ['throwing status getter', () => throwingGetter('status', { data: [], error: null })],
];

const READ_FAILURE = /\[AiReviewAnalyzer\] Failed to read existing review_flags: \S/;

test('loadPreservedFlags fails closed before any write', async () => {
  const badReads: Array<readonly [string, () => unknown]> = [
    ...BAD_ENVELOPES,
    ...[0, 204, 429, 500, 503].map(
      status =>
        [`error-less ${status} with rows`, () => ({ data: [], error: null, status })] as const
    ),
    ['204 with null data', () => ({ data: null, error: null, status: 204 })],
    ['null data', () => ({ data: null, error: null, status: 200 })],
    ['object data', () => ({ data: {}, error: null, status: 200 })],
    ['missing data', () => ({ error: null, status: 200 })],
    ['throwing data getter', () => throwingGetter('data', { error: null, status: 200 })],
    ['revoked data', () => ({ data: revokedProxy([]), error: null, status: 200 })],
    ['PGRST103 on page 1', () => ({ data: null, error: { code: 'PGRST103' }, status: 416 })],
  ];
  for (const [label, respond] of badReads) {
    const { client, calls } = makeClient({ 'review_flags.select': respond });
    await assert.rejects(() => persist(client), READ_FAILURE, label);
    assert.deepEqual(calls, ['review_flags.select'], `${label}: nothing may be written`);
  }

  // `await` itself throws on a revoked Proxy, so only the outcome is asserted here.
  const { client, calls } = makeClient({ 'review_flags.select': () => revokedProxy({}) });
  await assert.rejects(() => persist(client));
  assert.deepEqual(calls, ['review_flags.select']);
});

test('PGRST103 ends the flag read only past page 1 and with status 416 or none', async () => {
  const pageTwo = (envelope: Record<string, unknown>) =>
    makeClient({
      'review_flags.select': from =>
        from === 0
          ? { data: [PRESERVED_ROW], error: null, status: 200 }
          : { data: null, error: { code: 'PGRST103', message: 'range' }, ...envelope },
    });

  for (const envelope of [{ status: 416 }, {}]) {
    const { client, upsertedFlagIds } = pageTwo(envelope);
    await persist(client);
    assert.deepEqual(upsertedFlagIds, [REVIEWS[1]!.id], 'the preserved flag is not overwritten');
  }
  for (const status of [0, 200, 429, 500, 503, -0, 'bad']) {
    const { client, upsertedFlagIds } = pageTwo({ status });
    await assert.rejects(() => persist(client), READ_FAILURE, `status ${String(status)}`);
    assert.deepEqual(upsertedFlagIds, []);
  }
});

test('a valid flag read keeps preserved flags, with or without a status', async () => {
  for (const envelope of [{ status: 200 }, { status: 206 }, {}]) {
    const { client, upsertedFlagIds } = makeClient({
      'review_flags.select': () => ({ data: [PRESERVED_ROW], error: null, count: 1, ...envelope }),
    });
    await persist(client);
    assert.deepEqual(upsertedFlagIds, [REVIEWS[1]!.id]);
  }
});

const vote = (client: RateSupabaseClient, value: 'up' | null) =>
  new AiReviewAnalyzer({ provider: 'openai', apiKey: '' }).castReviewVote(client, {
    reviewId: 'review-1',
    voterId: 'voter-1',
    vote: value,
  });

const WRITES: ReadonlyArray<{
  op: Op;
  action: string;
  withRpc?: boolean;
  run: (client: RateSupabaseClient) => Promise<unknown>;
}> = [
  { op: 'review_flags.upsert', action: 'upsert review_flags', run: c => persist(c) },
  { op: 'reviews.update', action: 'update review helpfulness_weight', run: c => persist(c) },
  { op: 'review_analysis.upsert', action: 'upsert review_analysis', run: c => persist(c) },
  {
    op: 'rpc.refresh_master_product_rating',
    action: 'refresh master_products rating via RPC',
    run: c => persist(c, { masterId: 'master-1' }),
  },
  {
    op: 'master_products.update',
    action: 'update master_products rating',
    withRpc: false,
    run: c => persist(c, { masterId: 'master-1' }),
  },
  {
    op: 'rpc.refresh_item_stats',
    action: 'refresh the Item rating via RPC',
    run: c => persist(c, { itemId: 'item-1' }),
  },
  { op: 'review_votes.delete', action: 'delete review_vote', run: c => vote(c, null) },
  { op: 'review_votes.upsert', action: 'upsert review_vote', run: c => vote(c, 'up') },
];

for (const { op, action, withRpc, run } of WRITES) {
  test(`${op} fails closed and accepts any 2xx`, async () => {
    const prefix = `[AiReviewAnalyzer] Failed to ${action}: `;
    const failsWith = async (label: string, respond: Responder, detail?: string) => {
      const { client, calls } = makeClient({ [op]: respond }, withRpc);
      await assert.rejects(
        () => run(client),
        (err: unknown) => {
          assert.ok(err instanceof Error, label);
          assert.ok(err.message.startsWith(prefix), `${label}: ${err.message}`);
          assert.doesNotMatch(err.message, /undefined|\[object/, label);
          if (detail !== undefined) assert.equal(err.message, prefix + detail, label);
          return true;
        }
      );
      assert.equal(calls.at(-1), op, `${label}: nothing runs after the failed write`);
    };

    for (const [label, respond] of BAD_ENVELOPES) await failsWith(label, respond);
    await failsWith('error', () => ({ error: { message: 'denied' }, status: 403 }), 'denied');
    await failsWith('error on 2xx', () => ({ error: { message: 'late' }, status: 200 }), 'late');
    for (const error of [{}, { message: 42 }, { message: '' }, throwingGetter('message'), false]) {
      await failsWith('unreadable error message', () => ({ error }), 'unknown error');
    }

    for (const envelope of [{}, { status: 200 }, { status: 201 }, { status: 204 }]) {
      const { client, calls } = makeClient(
        { [op]: () => ({ data: null, error: null, ...envelope }) },
        withRpc
      );
      await run(client);
      assert.ok(calls.includes(op));
    }
  });
}
