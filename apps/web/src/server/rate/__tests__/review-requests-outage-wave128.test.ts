import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { GET as getRequestsRoute } from '@/app/api/v1/rate/requests/route';
import { POST as postMyWatchesRoute } from '@/app/api/v1/rate/requests/my-watches/route';
import {
  createReviewRequest,
  getReviewRequestsWriteAvailabilityResult,
  listCallerWatchedRequestIds,
  listReviewRequests,
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
  toggleReviewRequestWatch,
  validateReviewRequestPostgrestEnvelope,
  type ReviewRequestsSchemaClient,
} from '../review-requests';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5108';
const PROFILE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5108';
const REQUEST_ID = '11111111-1111-4111-8111-111111115108';
const ITEM_ID = '22222222-2222-4222-8222-222222225108';

const SAMPLE_REQUEST_ROW = {
  id: REQUEST_ID,
  requester_profile_id: PROFILE_ID,
  item_id: null,
  requested_title: 'Sony WH-1000XM6',
  source_url: 'https://shopee.vn/sony-wh-1000xm6',
  category_slug: 'audio',
  question_note: 'How is call quality in windy conditions?',
  bounty_rate: 0,
  watcher_count: 3,
  status: 'open',
  fulfilled_review_id: null,
  created_at: '2026-12-26T10:00:00.000Z',
};

const SAMPLE_PROFILE_ROW = {
  id: PROFILE_ID,
  slug: 'wave-128-tester',
  display_name: 'Wave 128 Tester',
  rank_tier: 'gold',
  level: 10,
  identity_level: 2,
};

interface MockQueryContext {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly head: boolean;
  readonly hasIn: boolean;
  readonly terminal: 'single' | 'maybeSingle' | 'then';
  readonly payload?: Record<string, unknown>;
  readonly eqs: ReadonlyArray<readonly [string, unknown]>;
}

function makeMockSchemaClient(
  handler: (ctx: MockQueryContext) => unknown
): ReviewRequestsSchemaClient {
  return {
    from(table: string) {
      let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
      let head = false;
      let hasIn = false;
      let payload: Record<string, unknown> | undefined;
      const eqs: Array<readonly [string, unknown]> = [];

      const exec = (terminal: 'single' | 'maybeSingle' | 'then') => {
        try {
          return Promise.resolve(
            handler({ table, op, head, hasIn, terminal, payload, eqs })
          );
        } catch (err) {
          return Promise.reject(err);
        }
      };

      const builder: Record<string, unknown> = {
        select(_cols: string, opts?: { head?: boolean }) {
          if (opts?.head) head = true;
          return builder;
        },
        insert(values: Record<string, unknown>) {
          op = 'insert';
          payload = values;
          return builder;
        },
        update(values: Record<string, unknown>) {
          op = 'update';
          payload = values;
          return builder;
        },
        delete() {
          op = 'delete';
          return builder;
        },
        eq(col: string, val: unknown) {
          eqs.push([col, val]);
          return builder;
        },
        gt: () => builder,
        in() {
          hasIn = true;
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => exec('maybeSingle'),
        single: () => exec('single'),
        then(
          onFulfilled?: (v: unknown) => unknown,
          onRejected?: (e: unknown) => unknown
        ) {
          return exec('then').then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  } as unknown as ReviewRequestsSchemaClient;
}

function makeThrowingGetterEnvelope(key: string): Record<string, unknown> {
  const obj: Record<string, unknown> = { data: [], error: null, status: 200 };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom reading ${key}`);
    },
  });
  return obj;
}

function makeRevokedProxyEnvelope(): unknown {
  const rev = Proxy.revocable({ data: [], error: null, status: 200 }, {});
  rev.revoke();
  return rev.proxy;
}

const READ_OUTAGE_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly envelope: unknown;
}> = [
  {
    label: 'status 0 error-less',
    envelope: { data: null, error: null, status: 0 },
  },
  {
    label: 'status 0 with empty array',
    envelope: { data: [], error: null, status: 0 },
  },
  {
    label: 'status 0 poisoned PGRST205',
    envelope: {
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
      status: 0,
    },
  },
  {
    label: 'status 204 null data',
    envelope: { data: null, error: null, status: 204 },
  },
  {
    label: 'status 204 empty array',
    envelope: { data: [], error: null, status: 204 },
  },
  {
    label: 'status 429 error-less',
    envelope: { data: null, error: null, status: 429 },
  },
  {
    label: 'status 429 poisoned 42P01',
    envelope: {
      data: null,
      error: {
        code: '42P01',
        message: 'relation "rate.review_requests" does not exist',
      },
      status: 429,
    },
  },
  {
    label: 'status 199 error-less',
    envelope: { data: null, error: null, status: 199 },
  },
  {
    label: 'status 302 error-less',
    envelope: { data: null, error: null, status: 302 },
  },
  {
    label: 'status 400 error-less',
    envelope: { data: null, error: null, status: 400 },
  },
  {
    label: 'status 403 error-less',
    envelope: { data: null, error: null, status: 403 },
  },
  {
    label: 'status 404 error-less',
    envelope: { data: null, error: null, status: 404 },
  },
  {
    label: 'status 500 error-less',
    envelope: { data: null, error: null, status: 500 },
  },
  {
    label: 'status 502 error-less',
    envelope: { data: null, error: null, status: 502 },
  },
  {
    label: 'status 503 error-less',
    envelope: { data: null, error: null, status: 503 },
  },
  {
    label: 'status 503 poisoned PGRST205',
    envelope: {
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
      status: 503,
    },
  },
  {
    label: 'status NaN',
    envelope: { data: [], error: null, status: Number.NaN },
  },
  {
    label: 'status float 200.5',
    envelope: { data: [], error: null, status: 200.5 },
  },
  {
    label: 'status null',
    envelope: { data: [], error: null, status: null },
  },
  {
    label: 'status negative',
    envelope: { data: [], error: null, status: -1 },
  },
  {
    label: 'non-object null envelope',
    envelope: null,
  },
  {
    label: 'array envelope',
    envelope: [],
  },
  {
    label: 'empty object envelope',
    envelope: {},
  },
  {
    label: 'throwing status getter',
    envelope: makeThrowingGetterEnvelope('status'),
  },
  {
    label: 'revoked proxy envelope',
    envelope: makeRevokedProxyEnvelope(),
  },
];

beforeEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

afterEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

describe('validateReviewRequestPostgrestEnvelope (DOS/Rate#5108)', () => {
  it('preserves compatibility when status is undefined in unit-test mocks', () => {
    const arrRes = validateReviewRequestPostgrestEnvelope(
      { data: [{ id: '1' }], error: null },
      { expectArray: true }
    );
    assert.equal(arrRes.ok, true);
    if (arrRes.ok) {
      assert.equal(arrRes.status, null);
      assert.equal(arrRes.data.length, 1);
    }

    const singleNull = validateReviewRequestPostgrestEnvelope(
      { data: null, error: null },
      { expectArray: false }
    );
    assert.equal(singleNull.ok, true);
    if (singleNull.ok) {
      assert.equal(singleNull.data, null);
      assert.equal(singleNull.status, null);
    }

    const singleObj = validateReviewRequestPostgrestEnvelope(
      { data: { id: '1' }, error: null },
      { expectArray: false }
    );
    assert.equal(singleObj.ok, true);

    const countRes = validateReviewRequestPostgrestEnvelope(
      { data: null, error: null, count: 0 },
      { expectCount: true }
    );
    assert.equal(countRes.ok, true);
    if (countRes.ok) {
      assert.equal(countRes.count, 0);
    }

    const voidRes = validateReviewRequestPostgrestEnvelope(
      { error: null },
      { expectArray: null }
    );
    assert.equal(voidRes.ok, true);
  });

  it('rejects 204 on reads, single/returning, and count queries but allows 204 on non-returning mutations', () => {
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: [], error: null, status: 204 },
        { expectArray: true }
      ).ok,
      false
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: null, error: null, status: 204 },
        { expectArray: false }
      ).ok,
      false
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: null, error: null, count: 5, status: 204 },
        { expectCount: true }
      ).ok,
      false
    );

    const nonReturning204 = validateReviewRequestPostgrestEnvelope(
      { data: null, error: null, status: 204 },
      { expectArray: null }
    );
    assert.equal(nonReturning204.ok, true);
    if (nonReturning204.ok) {
      assert.equal(nonReturning204.status, 204);
    }

    const nonReturning204NoData = validateReviewRequestPostgrestEnvelope(
      { error: null, status: 204 },
      { expectArray: null }
    );
    assert.equal(nonReturning204NoData.ok, true);

    // 204 with error or primitive data still fails closed even on non-returning mutations
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: null, error: { message: 'err' }, status: 204 },
        { expectArray: null }
      ).ok,
      false
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: 'corrupt', error: null, status: 204 },
        { expectArray: null }
      ).ok,
      false
    );
  });

  it('rejects invalid statuses and malformed data/count shapes', () => {
    const badStatuses: unknown[] = [
      0,
      '0',
      99,
      100,
      199,
      300,
      302,
      400,
      401,
      403,
      404,
      429,
      '429',
      500,
      502,
      503,
      504,
      600,
      -1,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      true,
      '200x',
      '',
      {},
    ];
    for (const status of badStatuses) {
      assert.equal(
        validateReviewRequestPostgrestEnvelope(
          { data: [], error: null, status },
          { expectArray: true }
        ).ok,
        false,
        `expectArray:true must reject status=${String(status)}`
      );
      assert.equal(
        validateReviewRequestPostgrestEnvelope(
          { data: null, error: null, status },
          { expectArray: null }
        ).ok,
        false,
        `expectArray:null must reject status=${String(status)}`
      );
    }

    // Malformed data shapes
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: null, error: null, status: 200 },
        { expectArray: true }
      ).ok,
      false
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: {}, error: null, status: 200 },
        { expectArray: true }
      ).ok,
      false
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: [], error: null, status: 200 },
        { expectArray: false }
      ).ok,
      false
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: 'oops', error: null, status: 200 },
        { expectArray: false }
      ).ok,
      false
    );

    // Malformed count shapes
    for (const badCount of [null, undefined, -1, 1.5, Number.NaN, '5', {}]) {
      assert.equal(
        validateReviewRequestPostgrestEnvelope(
          { data: null, error: null, count: badCount, status: 200 },
          { expectCount: true }
        ).ok,
        false,
        `expectCount:true must reject count=${String(badCount)}`
      );
    }
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: 'bad', error: null, count: 3, status: 200 },
        { expectCount: true }
      ).ok,
      false
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: [], error: null, count: Number.NaN, status: 200 },
        { expectArray: true }
      ).ok,
      false
    );

    // Non-object, array, empty, revoked proxy, and throwing-getter envelopes
    for (const badEnv of [
      null,
      undefined,
      'string',
      42,
      [],
      {},
      makeRevokedProxyEnvelope(),
      makeThrowingGetterEnvelope('status'),
      makeThrowingGetterEnvelope('error'),
      makeThrowingGetterEnvelope('data'),
      makeThrowingGetterEnvelope('count'),
    ]) {
      const res = validateReviewRequestPostgrestEnvelope(badEnv, {
        expectArray: true,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.malformed, true);
      }
    }
  });
});

describe('listReviewRequests & GET /api/v1/rate/requests outage cache-poisoning guards (DOS/Rate#5108)', () => {
  it('marks primary read outages and malformed shapes as degraded + primaryReadFailed and serves Cache-Control: no-store', async () => {
    const primaryBadCases: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      ...READ_OUTAGE_ENVELOPES,
      {
        label: 'null data on 200 array read',
        envelope: { data: null, error: null, status: 200 },
      },
      {
        label: 'object data on 200 array read',
        envelope: { data: { id: REQUEST_ID }, error: null, status: 200 },
      },
      {
        label: 'malformed count NaN on 200 array read',
        envelope: { data: [], error: null, count: Number.NaN, status: 200 },
      },
    ];

    for (const tc of primaryBadCases) {
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests' && !ctx.head) {
          return tc.envelope;
        }
        if (ctx.table === 'review_requests' && ctx.head) {
          return { data: null, error: null, count: 0, status: 200 };
        }
        return { data: [], error: null, status: 200 };
      });

      const listed = await listReviewRequests({ sort: 'hot', client });
      assert.equal(listed.ok, true, tc.label);
      assert.equal(listed.degraded, true, `${tc.label}: degraded must be true`);
      assert.equal(
        listed.primaryReadFailed,
        true,
        `${tc.label}: primaryReadFailed must be true`
      );
      assert.equal(
        listed.schemaReady,
        true,
        `${tc.label}: outage must not masquerade as schemaReady=false`
      );
      assert.deepEqual(listed.requests, [], tc.label);

      setReviewRequestsTestOverrides({ readClient: client });
      const res = await getRequestsRoute(
        new NextRequest('http://localhost/api/v1/rate/requests?sort=hot')
      );
      assert.equal(res.status, 200, tc.label);
      assert.equal(
        res.headers.get('cache-control'),
        'no-store',
        `${tc.label}: GET /api/v1/rate/requests must serve no-store`
      );
      const body = (await res.json()) as {
        degraded: boolean;
        primary_read_failed: boolean;
      };
      assert.equal(body.degraded, true, tc.label);
      assert.equal(body.primary_read_failed, true, tc.label);
      resetReviewRequestsTestOverrides();
    }
  });

  it('marks auxiliary openCount, topRespondents, and requester-profile outages as degraded with Cache-Control: no-store', async () => {
    const auxOutages: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      { label: 'status 0', envelope: { data: null, error: null, status: 0 } },
      {
        label: 'status 204',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'status 429',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'status 403 error-less',
        envelope: { data: null, error: null, status: 403 },
      },
      {
        label: 'status 503 error-less',
        envelope: { data: null, error: null, status: 503 },
      },
      {
        label: 'status NaN',
        envelope: { data: [], error: null, status: Number.NaN },
      },
    ];

    for (const auxTarget of ['openCount', 'top', 'prof'] as const) {
      for (const tc of auxOutages) {
        const client = makeMockSchemaClient((ctx) => {
          if (ctx.table === 'review_requests' && !ctx.head) {
            return {
              data: [SAMPLE_REQUEST_ROW],
              error: null,
              count: 1,
              status: 200,
            };
          }
          if (ctx.table === 'review_requests' && ctx.head) {
            return auxTarget === 'openCount'
              ? tc.envelope
              : { data: null, error: null, count: 12, status: 200 };
          }
          if (ctx.table === 'reviewer_profiles' && !ctx.hasIn) {
            return auxTarget === 'top'
              ? tc.envelope
              : { data: [], error: null, status: 200 };
          }
          if (ctx.table === 'reviewer_profiles' && ctx.hasIn) {
            return auxTarget === 'prof'
              ? tc.envelope
              : { data: [SAMPLE_PROFILE_ROW], error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        });

        setReviewRequestsTestOverrides({ readClient: client });
        const res = await getRequestsRoute(
          new NextRequest('http://localhost/api/v1/rate/requests?sort=hot')
        );
        assert.equal(res.status, 200, `${auxTarget}:${tc.label}`);
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${auxTarget}:${tc.label} must serve no-store`
        );
        const body = (await res.json()) as {
          degraded: boolean;
          primary_read_failed: boolean;
        };
        assert.equal(body.degraded, true, `${auxTarget}:${tc.label}`);
        assert.equal(
          body.primary_read_failed,
          false,
          `${auxTarget}:${tc.label}`
        );
        resetReviewRequestsTestOverrides();
      }
    }

    // Malformed count shapes on openCountRes also force degraded: true
    for (const badCountEnv of [
      { data: null, error: null, count: null, status: 200 },
      { data: null, error: null, count: Number.NaN, status: 200 },
      { data: null, error: null, count: -2, status: 200 },
      { data: null, error: null, count: '9', status: 200 },
      { data: 'bad', error: null, count: 1, status: 200 },
    ]) {
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests' && !ctx.head) {
          return { data: [], error: null, count: 0, status: 200 };
        }
        if (ctx.table === 'review_requests' && ctx.head) {
          return badCountEnv;
        }
        return { data: [], error: null, status: 200 };
      });
      const listed = await listReviewRequests({ sort: 'hot', client });
      assert.equal(listed.degraded, true);
      assert.equal(listed.primaryReadFailed, false);
    }

    // Positive control: healthy empty list IS cacheable
    const healthyEmptyClient = makeMockSchemaClient((ctx) => {
      if (ctx.table === 'review_requests' && ctx.head) {
        return { data: null, error: null, count: 0, status: 200 };
      }
      return { data: [], error: null, status: 200 };
    });
    setReviewRequestsTestOverrides({ readClient: healthyEmptyClient });
    const okRes = await getRequestsRoute(
      new NextRequest('http://localhost/api/v1/rate/requests?sort=hot')
    );
    assert.equal(okRes.status, 200);
    assert.equal(
      okRes.headers.get('cache-control'),
      'public, s-maxage=30, stale-while-revalidate=60'
    );
  });
});

describe('getReviewRequestsWriteAvailabilityResult outage validation (DOS/Rate#5108)', () => {
  it('treats 0, 204, 429, error-less 4xx/5xx, NaN status, and malformed shapes as degraded without enabling writes', async () => {
    for (const tc of [
      ...READ_OUTAGE_ENVELOPES,
      {
        label: '429 poisoned with 42501',
        envelope: {
          data: null,
          error: { code: '42501', message: 'permission denied' },
          status: 429,
        },
      },
      {
        label: 'object data on 200 probe',
        envelope: {
          data: { profile_id: PROFILE_ID },
          error: null,
          status: 200,
        },
      },
    ]) {
      const client = makeMockSchemaClient(() => tc.envelope);
      const result = await getReviewRequestsWriteAvailabilityResult({
        client,
        bypassCache: true,
      });
      assert.deepEqual(
        result,
        { enabled: false, degraded: true },
        `${tc.label} must return { enabled: false, degraded: true }`
      );
    }
  });
});

describe('resolveCallerProfileId & createReviewRequest fail-closed outage handling (DOS/Rate#5108)', () => {
  it('fails closed with 503 WRITE_UNAVAILABLE without creating duplicate profiles on binding lookup outages', async () => {
    const badBindingEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      ...READ_OUTAGE_ENVELOPES,
      {
        label: 'array data on maybeSingle',
        envelope: { data: [], error: null, status: 200 },
      },
      {
        label: 'malformed object missing profile_id',
        envelope: { data: {}, error: null, status: 200 },
      },
    ];

    for (const tc of badBindingEnvelopes) {
      const mutatedTables: string[] = [];
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.op !== 'select') {
          mutatedTables.push(`${ctx.table}:${ctx.op}`);
        }
        if (ctx.table === 'reviewer_profile_bindings') {
          return tc.envelope;
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Test binding outage guard', bounty_rate: 0 }
      );
      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WRITE_UNAVAILABLE', tc.label);
      }
      assert.deepEqual(
        mutatedTables,
        [],
        `${tc.label}: must NEVER insert reviewer_profiles or bindings when binding lookup failed`
      );
      resetReviewRequestsTestOverrides();
    }
  });

  it('fails closed with 503 on profile insert outage and does not retry poisoned 23505 under 503/429/0', async () => {
    for (const tc of [
      {
        label: 'profile insert status 204',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'profile insert status 0',
        envelope: { data: null, error: null, status: 0 },
      },
      {
        label: 'profile insert status 429',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'profile insert status 503 with poisoned 23505',
        envelope: {
          data: null,
          error: { code: '23505', message: 'duplicate key' },
          status: 503,
        },
      },
      {
        label: 'profile insert status 429 with poisoned 23505',
        envelope: {
          data: null,
          error: { code: '23505', message: 'duplicate key' },
          status: 429,
        },
      },
      {
        label: 'profile insert status 201 malformed empty object',
        envelope: { data: {}, error: null, status: 201 },
      },
    ]) {
      let profileInsertAttempts = 0;
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          profileInsertAttempts += 1;
          return tc.envelope;
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Test profile insert outage', bounty_rate: 0 }
      );
      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WRITE_UNAVAILABLE', tc.label);
      }
      assert.equal(
        profileInsertAttempts,
        1,
        `${tc.label}: must not retry slug provisioning on outage`
      );
      resetReviewRequestsTestOverrides();
    }
  });

  it('verifies ownership and cleans up orphan profile on binding insert 0/204/429/400/503/null-data (never returns fake ok)', async () => {
    for (const tc of [
      { label: 'status 0', envelope: { data: null, error: null, status: 0 } },
      {
        label: 'status 204',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'status 429',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'status 400 error-less',
        envelope: { data: null, error: null, status: 400 },
      },
      {
        label: 'status 201 null data',
        envelope: { data: null, error: null, status: 201 },
      },
      {
        label: 'status 201 mismatched profile_id',
        envelope: {
          data: { profile_id: 'other-id' },
          error: null,
          status: 201,
        },
      },
    ]) {
      let orphanDeleteCalled = 0;
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          return { data: { id: PROFILE_ID }, error: null, status: 201 };
        }
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'insert') {
          return tc.envelope;
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
          orphanDeleteCalled += 1;
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Test binding insert outage', bounty_rate: 0 }
      );
      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WRITE_UNAVAILABLE', tc.label);
      }
      assert.equal(
        orphanDeleteCalled,
        1,
        `${tc.label}: must verify and clean up uncommitted orphan profile`
      );
      resetReviewRequestsTestOverrides();
    }
  });

  it('returns 503 WRITE_UNAVAILABLE (never 400 INVALID_REFERENCE) on item_id and category_slug lookup outages', async () => {
    const refOutages: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      { label: 'status 0', envelope: { data: null, error: null, status: 0 } },
      {
        label: 'status 204',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'status 429',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'status 400 error-less',
        envelope: { data: null, error: null, status: 400 },
      },
      {
        label: 'status 404 error-less',
        envelope: { data: null, error: null, status: 404 },
      },
      {
        label: 'status 503 error-less',
        envelope: { data: null, error: null, status: 503 },
      },
      {
        label: 'status NaN',
        envelope: { data: null, error: null, status: Number.NaN },
      },
      {
        label: 'array data on maybeSingle',
        envelope: { data: [], error: null, status: 200 },
      },
      {
        label: 'empty object missing expected column',
        envelope: { data: {}, error: null, status: 200 },
      },
    ];

    for (const refKind of ['item', 'category'] as const) {
      for (const tc of refOutages) {
        const touchedTables: string[] = [];
        const client = makeMockSchemaClient((ctx) => {
          touchedTables.push(ctx.table);
          if (refKind === 'item' && ctx.table === 'items') {
            return tc.envelope;
          }
          if (refKind === 'category' && ctx.table === 'categories') {
            return tc.envelope;
          }
          return { data: null, error: null, status: 200 };
        });
        setReviewRequestsTestOverrides({ adminClient: client });

        const res = await createReviewRequest(
          { userId: USER_ID },
          refKind === 'item'
            ? { requested_title: 'Item ref outage', item_id: ITEM_ID }
            : { requested_title: 'Category ref outage', category_slug: 'audio' }
        );
        assert.equal(res.ok, false, `${refKind}:${tc.label}`);
        if (!res.ok) {
          assert.equal(res.status, 503, `${refKind}:${tc.label}`);
          assert.equal(res.code, 'WRITE_UNAVAILABLE', `${refKind}:${tc.label}`);
        }
        assert.deepEqual(
          touchedTables,
          [refKind === 'item' ? 'items' : 'categories'],
          `${refKind}:${tc.label}: must fail before touching profile tables`
        );
        resetReviewRequestsTestOverrides();
      }
    }
  });

  it('returns 503 on review_requests insert outages (including poisoned 23503) and validates seedWatchRes allowing 204', async () => {
    for (const tc of [
      { label: 'status 0', envelope: { data: null, error: null, status: 0 } },
      {
        label: 'status 204',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'status 429',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'status 503 poisoned 23503',
        envelope: {
          data: null,
          error: { code: '23503', message: 'fk violation' },
          status: 503,
        },
      },
      {
        label: 'status 429 poisoned 23503',
        envelope: {
          data: null,
          error: { code: '23503', message: 'fk violation' },
          status: 429,
        },
      },
      {
        label: 'status 201 array data',
        envelope: { data: [SAMPLE_REQUEST_ROW], error: null, status: 201 },
      },
    ]) {
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings') {
          return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_requests' && ctx.op === 'insert') {
          return tc.envelope;
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Insert outage test', bounty_rate: 0 }
      );
      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WRITE_UNAVAILABLE', tc.label);
      }
      resetReviewRequestsTestOverrides();
    }

    // Seed watch: 204 succeeds (watching: true), while 0/429/503/poisoned-23505 reports watching: false
    const makeSeedClient = (seedEnvelope: unknown, liveCount: number) =>
      makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings') {
          return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_requests' && ctx.op === 'insert') {
          return { data: SAMPLE_REQUEST_ROW, error: null, status: 201 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'select') {
          return { data: SAMPLE_PROFILE_ROW, error: null, status: 200 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.op === 'insert') {
          return seedEnvelope;
        }
        if (ctx.table === 'review_requests' && ctx.op === 'select') {
          return { data: { watcher_count: 1 }, error: null, status: 200 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.head) {
          return { data: null, error: null, count: liveCount, status: 200 };
        }
        if (ctx.table === 'review_requests' && ctx.op === 'update') {
          return {
            data: [{ watcher_count: liveCount }],
            error: null,
            status: 200,
          };
        }
        return { data: null, error: null, status: 200 };
      });

    setReviewRequestsTestOverrides({
      adminClient: makeSeedClient({ data: null, error: null, status: 204 }, 1),
    });
    const seed204 = await createReviewRequest(
      { userId: USER_ID },
      { requested_title: 'Seed 204 allowed', bounty_rate: 0 }
    );
    assert.equal(seed204.ok, true);
    if (seed204.ok) {
      assert.equal(seed204.watching, true);
      assert.equal(seed204.request.watcher_count, 1);
    }

    for (const badSeed of [
      { data: null, error: null, status: 0 },
      { data: null, error: null, status: 429 },
      { data: null, error: null, status: 503 },
      { data: null, error: { code: '23505' }, status: 503 },
    ]) {
      setReviewRequestsTestOverrides({
        adminClient: makeSeedClient(badSeed, 0),
      });
      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Seed outage rejected', bounty_rate: 0 }
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.watching, false);
        assert.equal(res.request.watcher_count, 0);
      }
    }
  });
});

describe('toggleReviewRequestWatch & syncReviewRequestWatcherCount outage guards (DOS/Rate#5108)', () => {
  it('returns 503 WATCH_UNAVAILABLE (never 404 REQUEST_NOT_FOUND) on target lookup outages', async () => {
    for (const tc of [
      ...READ_OUTAGE_ENVELOPES,
      {
        label: 'array data on target lookup',
        envelope: { data: [], error: null, status: 200 },
      },
      {
        label: 'malformed object missing id',
        envelope: { data: { watcher_count: 3 }, error: null, status: 200 },
      },
    ]) {
      const client = makeMockSchemaClient(() => tc.envelope);
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID
      );
      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WATCH_UNAVAILABLE', tc.label);
      }
      resetReviewRequestsTestOverrides();
    }
  });

  it('returns 503 WATCH_UNAVAILABLE (never fake 200) on explicit unwatch binding lookup outages', async () => {
    for (const tc of [
      { label: 'status 0', envelope: { data: null, error: null, status: 0 } },
      {
        label: 'status 204',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'status 429',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'status 403 error-less',
        envelope: { data: null, error: null, status: 403 },
      },
      {
        label: 'status 503 error-less',
        envelope: { data: null, error: null, status: 503 },
      },
      {
        label: 'malformed binding row',
        envelope: { data: {}, error: null, status: 200 },
      },
    ]) {
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests') {
          return {
            data: { id: REQUEST_ID, watcher_count: 4 },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'reviewer_profile_bindings') {
          return tc.envelope;
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID,
        { desiredWatch: false }
      );
      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WATCH_UNAVAILABLE', tc.label);
      }
      resetReviewRequestsTestOverrides();
    }
  });

  it('allows 204 on non-returning watch insert/delete while failing closed with 503 on 0/429/4xx/5xx/poisoned codes', async () => {
    const makeMutationClient = (
      mode: 'insert' | 'delete',
      mutationEnvelope: unknown
    ) =>
      makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests' && ctx.op === 'select') {
          return {
            data: { id: REQUEST_ID, watcher_count: 1 },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'reviewer_profile_bindings') {
          return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.op === mode) {
          return mutationEnvelope;
        }
        if (ctx.table === 'review_request_watchers' && ctx.head) {
          return {
            data: null,
            error: null,
            count: mode === 'insert' ? 2 : 0,
            status: 200,
          };
        }
        if (ctx.table === 'review_requests' && ctx.op === 'update') {
          return {
            data: [{ watcher_count: mode === 'insert' ? 2 : 0 }],
            error: null,
            status: 200,
          };
        }
        return { data: null, error: null, status: 200 };
      });

    // 204 is valid on non-returning delete and insert
    setReviewRequestsTestOverrides({
      adminClient: makeMutationClient('delete', {
        data: null,
        error: null,
        status: 204,
      }),
    });
    const del204 = await toggleReviewRequestWatch(
      { userId: USER_ID },
      REQUEST_ID,
      { desiredWatch: false }
    );
    assert.equal(del204.ok, true);
    if (del204.ok) {
      assert.equal(del204.watching, false);
      assert.equal(del204.watcherCount, 0);
    }

    setReviewRequestsTestOverrides({
      adminClient: makeMutationClient('insert', {
        data: null,
        error: null,
        status: 204,
      }),
    });
    const ins204 = await toggleReviewRequestWatch(
      { userId: USER_ID },
      REQUEST_ID,
      { desiredWatch: true }
    );
    assert.equal(ins204.ok, true);
    if (ins204.ok) {
      assert.equal(ins204.watching, true);
      assert.equal(ins204.watcherCount, 2);
    }

    // Outages on delete & insert fail closed with 503 (never fake 200 or false 404)
    const badMutationEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      { label: 'status 0', envelope: { data: null, error: null, status: 0 } },
      {
        label: 'status 429',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'status 400 error-less',
        envelope: { data: null, error: null, status: 400 },
      },
      {
        label: 'status 403 error-less',
        envelope: { data: null, error: null, status: 403 },
      },
      {
        label: 'status 503 error-less',
        envelope: { data: null, error: null, status: 503 },
      },
      {
        label: 'status 503 poisoned 23505',
        envelope: {
          data: null,
          error: { code: '23505', message: 'dup' },
          status: 503,
        },
      },
      {
        label: 'status 503 poisoned 23503',
        envelope: {
          data: null,
          error: { code: '23503', message: 'fk' },
          status: 503,
        },
      },
      {
        label: 'status 429 poisoned 23503',
        envelope: {
          data: null,
          error: { code: '23503', message: 'fk' },
          status: 429,
        },
      },
      {
        label: 'status NaN',
        envelope: { data: null, error: null, status: Number.NaN },
      },
    ];

    for (const mode of ['insert', 'delete'] as const) {
      for (const tc of badMutationEnvelopes) {
        setReviewRequestsTestOverrides({
          adminClient: makeMutationClient(mode, tc.envelope),
        });
        const res = await toggleReviewRequestWatch(
          { userId: USER_ID },
          REQUEST_ID,
          { desiredWatch: mode === 'insert' }
        );
        assert.equal(res.ok, false, `${mode}:${tc.label}`);
        if (!res.ok) {
          assert.equal(res.status, 503, `${mode}:${tc.label}`);
          assert.equal(res.code, 'WATCH_UNAVAILABLE', `${mode}:${tc.label}`);
        }
      }
    }
  });

  it('returns 503 WATCH_UNAVAILABLE on existing-watcher toggle lookup outages without falling through to insert', async () => {
    for (const tc of [
      { label: 'status 0', envelope: { data: null, error: null, status: 0 } },
      {
        label: 'status 204',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'status 429',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'status 403 error-less',
        envelope: { data: null, error: null, status: 403 },
      },
      {
        label: 'status 503 error-less',
        envelope: { data: null, error: null, status: 503 },
      },
      {
        label: 'array data on maybeSingle',
        envelope: { data: [], error: null, status: 200 },
      },
      {
        label: 'malformed object missing request_id',
        envelope: { data: {}, error: null, status: 200 },
      },
    ]) {
      let watcherMutations = 0;
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests') {
          return {
            data: { id: REQUEST_ID, watcher_count: 2 },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'reviewer_profile_bindings') {
          return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.op === 'select') {
          return tc.envelope;
        }
        if (ctx.table === 'review_request_watchers') {
          watcherMutations += 1;
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID
      );
      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WATCH_UNAVAILABLE', tc.label);
      }
      assert.equal(
        watcherMutations,
        0,
        `${tc.label}: must not insert or delete watcher when lookup failed`
      );
      resetReviewRequestsTestOverrides();
    }
  });

  it('fails closed in syncReviewRequestWatcherCount on 0/204/429/5xx/malformed count or update without overwriting stored count or spinning CAS', async () => {
    // 0. Outage or malformed stored count on currentRes returns watcherCount: null without reading exact count or updating
    for (const badCurrentRes of [
      { data: null, error: null, status: 0 },
      { data: null, error: null, status: 204 },
      { data: null, error: null, status: 429 },
      { data: { watcher_count: 5 }, error: null, status: 503 },
      { data: { watcher_count: 'corrupt' }, error: null, status: 200 },
    ]) {
      let requestSelectCount = 0;
      let headReadCalls = 0;
      let updateCalls = 0;
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests' && ctx.op === 'select') {
          requestSelectCount += 1;
          if (requestSelectCount === 1) {
            return {
              data: { id: REQUEST_ID, watcher_count: 5 },
              error: null,
              status: 200,
            };
          }
          return badCurrentRes;
        }
        if (ctx.table === 'reviewer_profile_bindings') {
          return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.op === 'insert') {
          return { data: null, error: null, status: 204 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.head) {
          headReadCalls += 1;
          return { data: null, error: null, count: 6, status: 200 };
        }
        if (ctx.table === 'review_requests' && ctx.op === 'update') {
          updateCalls += 1;
          return { data: [{ watcher_count: 6 }], error: null, status: 200 };
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID,
        { desiredWatch: true }
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.watcherCount, null);
      }
      assert.equal(headReadCalls, 0);
      assert.equal(updateCalls, 0);
    }

    // 1. Outage or malformed count on exactCountRes returns watcherCount: null and NEVER updates review_requests
    for (const badCountRes of [
      { data: null, error: null, count: 0, status: 0 },
      { data: null, error: null, count: 0, status: 204 },
      { data: null, error: null, count: 0, status: 429 },
      { data: null, error: null, count: 0, status: 503 },
      { data: null, error: null, count: Number.NaN, status: 200 },
      { data: null, error: null, count: -1, status: 200 },
      { data: null, error: null, count: 2.5, status: 200 },
    ]) {
      let updateCalls = 0;
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests' && ctx.op === 'select') {
          return {
            data: { id: REQUEST_ID, watcher_count: 5 },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'reviewer_profile_bindings') {
          return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.op === 'insert') {
          return { data: null, error: null, status: 204 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.head) {
          return badCountRes;
        }
        if (ctx.table === 'review_requests' && ctx.op === 'update') {
          updateCalls += 1;
          return { data: [{ watcher_count: 0 }], error: null, status: 200 };
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID,
        { desiredWatch: true }
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.watching, true);
        assert.equal(res.watcherCount, null);
      }
      assert.equal(
        updateCalls,
        0,
        'Must never overwrite review_requests.watcher_count on count outage'
      );
    }

    // 2. Outage on CAS updateRes (including status 204 or 503 with empty array) exits immediately without spinning 6 retries
    for (const badUpdateRes of [
      { data: [], error: null, status: 0 },
      { data: [], error: null, status: 204 },
      { data: [], error: null, status: 429 },
      { data: [], error: null, status: 503 },
      { data: [{ watcher_count: 6 }], error: null, status: 503 },
      { data: 'corrupt', error: null, status: 200 },
    ]) {
      let updateCalls = 0;
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests' && ctx.op === 'select') {
          return {
            data: { id: REQUEST_ID, watcher_count: 5 },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'reviewer_profile_bindings') {
          return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.op === 'insert') {
          return { data: null, error: null, status: 204 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.head) {
          return { data: null, error: null, count: 6, status: 200 };
        }
        if (ctx.table === 'review_requests' && ctx.op === 'update') {
          updateCalls += 1;
          return badUpdateRes;
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID,
        { desiredWatch: true }
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.watcherCount, null);
      }
      assert.equal(
        updateCalls,
        1,
        'CAS update outage must stop immediately instead of spinning 6 retries'
      );
    }

    // 3. Outage on post-CAS verifyCountRes returns committed count without triggering a bogus repair write
    {
      let headReads = 0;
      let updateCalls = 0;
      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests' && ctx.op === 'select') {
          return {
            data: { id: REQUEST_ID, watcher_count: 5 },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'reviewer_profile_bindings') {
          return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.op === 'insert') {
          return { data: null, error: null, status: 204 };
        }
        if (ctx.table === 'review_request_watchers' && ctx.head) {
          headReads += 1;
          if (headReads === 1) {
            return { data: null, error: null, count: 6, status: 200 };
          }
          return { data: null, error: null, count: 0, status: 204 };
        }
        if (ctx.table === 'review_requests' && ctx.op === 'update') {
          updateCalls += 1;
          return { data: [{ watcher_count: 6 }], error: null, status: 200 };
        }
        return { data: null, error: null, status: 200 };
      });
      setReviewRequestsTestOverrides({ adminClient: client });

      const res = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID,
        { desiredWatch: true }
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.watcherCount, 6);
      }
      assert.equal(
        updateCalls,
        1,
        'Post-CAS verify 204 must not trigger a bogus repair write back to 0'
      );
    }
  });
});

describe('listCallerWatchedRequestIds & POST /api/v1/rate/requests/my-watches outage guards (DOS/Rate#5108)', () => {
  it('fails closed with 503 WATCH_LOOKUP_UNAVAILABLE (never fake 200 empty array) on binding or watcher lookup outages', async () => {
    for (const stage of ['binding', 'watchers'] as const) {
      const cases =
        stage === 'binding'
          ? [
              ...READ_OUTAGE_ENVELOPES,
              {
                label: 'array data on binding lookup',
                envelope: { data: [], error: null, status: 200 },
              },
              {
                label: 'malformed object missing profile_id',
                envelope: { data: {}, error: null, status: 200 },
              },
            ]
          : [
              ...READ_OUTAGE_ENVELOPES,
              {
                label: 'null data on watchers array lookup',
                envelope: { data: null, error: null, status: 200 },
              },
              {
                label: 'object data on watchers array lookup',
                envelope: {
                  data: { request_id: REQUEST_ID },
                  error: null,
                  status: 200,
                },
              },
            ];

      for (const tc of cases) {
        const client = makeMockSchemaClient((ctx) => {
          if (ctx.table === 'reviewer_profile_bindings') {
            return stage === 'binding'
              ? tc.envelope
              : { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
          }
          if (ctx.table === 'review_request_watchers') {
            return stage === 'watchers'
              ? tc.envelope
              : { data: [], error: null, status: 200 };
          }
          return { data: null, error: null, status: 200 };
        });
        setReviewRequestsTestOverrides({ adminClient: client });

        const res = await listCallerWatchedRequestIds({ userId: USER_ID }, [
          REQUEST_ID,
        ]);
        assert.equal(res.ok, false, `${stage}:${tc.label}`);
        if (!res.ok) {
          assert.equal(res.status, 503, `${stage}:${tc.label}`);
          assert.equal(
            res.code,
            'WATCH_LOOKUP_UNAVAILABLE',
            `${stage}:${tc.label}`
          );
        }
        resetReviewRequestsTestOverrides();
      }
    }

    // End-to-end route verification on POST /api/v1/rate/requests/my-watches
    const routeClient = makeMockSchemaClient((ctx) => {
      if (ctx.table === 'reviewer_profile_bindings') {
        return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
      }
      return { data: null, error: null, status: 204 };
    });
    setReviewRequestsTestOverrides({
      adminClient: routeClient,
      authenticate: async () => ({
        ok: true,
        userId: USER_ID,
        email: 'tester@example.com',
        user: { id: USER_ID, email: 'tester@example.com' } as never,
        rateClient: {} as never,
      }),
    });

    const routeRes = await postMyWatchesRoute(
      new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer token-5108',
        },
        body: JSON.stringify({ ids: [REQUEST_ID] }),
      })
    );
    assert.equal(routeRes.status, 503);
    assert.equal(routeRes.headers.get('cache-control'), 'private, no-store');
    const json = (await routeRes.json()) as { ok: boolean; code: string };
    assert.equal(json.ok, false);
    assert.equal(json.code, 'WATCH_LOOKUP_UNAVAILABLE');
  });
});
