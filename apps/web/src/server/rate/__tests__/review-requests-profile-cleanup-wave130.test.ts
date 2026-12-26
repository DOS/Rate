import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  createReviewRequest,
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
  toggleReviewRequestWatch,
  type ReviewRequestsSchemaClient,
} from '../review-requests';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5136';
const REQUEST_ID = '11111111-1111-4111-8111-111111115136';
const MOCK_RETURNED_PROFILE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5136';
const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface MockQueryContext {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly head: boolean;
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
      let payload: Record<string, unknown> | undefined;
      const eqs: Array<readonly [string, unknown]> = [];

      const exec = (terminal: 'single' | 'maybeSingle' | 'then') => {
        try {
          return Promise.resolve(
            handler({ table, op, head, terminal, payload, eqs })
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
        in: () => builder,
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

function makeThrowingIdRow(): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  Object.defineProperty(row, 'id', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('boom reading id');
    },
  });
  return row;
}

beforeEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

afterEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

describe('resolveCallerProfileId orphan profile cleanup on ambiguous provision failures (DOS/Rate#5136)', () => {
  it('pre-generates a UUIDv4 id on insert and preserves using the returned idProp.value when insert succeeds', async () => {
    const insertedPayloads: Array<Record<string, unknown>> = [];
    const bindingPayloads: Array<Record<string, unknown>> = [];
    const deletedEqs: Array<ReadonlyArray<readonly [string, unknown]>> = [];

    const client = makeMockSchemaClient((ctx) => {
      if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
        return { data: null, error: null, status: 200 };
      }
      if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
        if (ctx.payload) insertedPayloads.push(ctx.payload);
        return {
          data: { id: MOCK_RETURNED_PROFILE_ID },
          error: null,
          status: 201,
        };
      }
      if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
        deletedEqs.push(ctx.eqs);
        return { data: null, error: null, status: 204 };
      }
      if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'insert') {
        if (ctx.payload) bindingPayloads.push(ctx.payload);
        return {
          data: { profile_id: MOCK_RETURNED_PROFILE_ID },
          error: null,
          status: 201,
        };
      }
      if (ctx.table === 'review_requests' && ctx.op === 'insert') {
        return {
          data: {
            id: REQUEST_ID,
            requester_profile_id: MOCK_RETURNED_PROFILE_ID,
            item_id: null,
            requested_title: 'Sony WH-1000XM6',
            source_url: null,
            category_slug: null,
            question_note: null,
            bounty_rate: 0,
            watcher_count: 1,
            status: 'open',
            fulfilled_review_id: null,
            created_at: '2026-12-26T12:00:00.000Z',
          },
          error: null,
          status: 201,
        };
      }
      if (ctx.table === 'reviewer_profiles' && ctx.op === 'select') {
        return {
          data: {
            id: MOCK_RETURNED_PROFILE_ID,
            slug: 'rate-member-1234',
            display_name: 'Rate Member',
            rank_tier: 'bronze',
            level: 1,
            identity_level: 0,
          },
          error: null,
          status: 200,
        };
      }
      if (ctx.table === 'review_request_watchers' && ctx.op === 'insert') {
        return { data: null, error: null, status: 204 };
      }
      if (ctx.table === 'review_requests' && ctx.op === 'select') {
        return { data: { watcher_count: 1 }, error: null, status: 200 };
      }
      if (ctx.table === 'review_request_watchers' && ctx.head) {
        return { data: null, error: null, count: 1, status: 200 };
      }
      return { data: null, error: null, status: 200 };
    });

    setReviewRequestsTestOverrides({ adminClient: client });
    const res = await createReviewRequest(
      { userId: USER_ID },
      { requested_title: 'Sony WH-1000XM6', bounty_rate: 0 }
    );

    assert.equal(res.ok, true);
    assert.equal(insertedPayloads.length, 1);
    const candidateId = insertedPayloads[0]?.id;
    assert.equal(typeof candidateId, 'string');
    assert.match(String(candidateId), UUID_V4_REGEX);
    assert.equal(insertedPayloads[0]?.profile_kind, 'rate_member');
    assert.equal(insertedPayloads[0]?.is_public, true);
    assert.equal(bindingPayloads[0]?.profile_id, MOCK_RETURNED_PROFILE_ID);
    assert.deepEqual(deletedEqs, []);
  });

  it('cleans up orphan profile by candidateProfileId on thrown transport errors without retrying', async () => {
    const thrownCases: ReadonlyArray<{
      readonly label: string;
      readonly error: unknown;
    }> = [
      { label: 'plain transport Error', error: new Error('socket hang up') },
      {
        label: 'coded transport error',
        error: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
      },
      {
        label: 'poisoned PGRST205 with outage status 503',
        error: {
          code: 'PGRST205',
          status: 503,
          message: 'Could not find the table in schema cache',
        },
      },
      { label: 'non-Error string throw', error: 'upstream reset' },
    ];

    for (const tc of thrownCases) {
      const insertedIds: string[] = [];
      const deletedEqs: Array<ReadonlyArray<readonly [string, unknown]>> = [];
      let bindingInsertCalls = 0;

      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          insertedIds.push(String(ctx.payload?.id ?? ''));
          throw tc.error;
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
          deletedEqs.push(ctx.eqs);
          return { data: null, error: null, status: 204 };
        }
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'insert') {
          bindingInsertCalls += 1;
          return { data: null, error: null, status: 201 };
        }
        return { data: null, error: null, status: 200 };
      });

      setReviewRequestsTestOverrides({ adminClient: client });
      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Thrown insert cleanup test', bounty_rate: 0 }
      );

      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WRITE_UNAVAILABLE', tc.label);
      }
      assert.equal(
        insertedIds.length,
        1,
        `${tc.label}: must not retry slug provisioning after thrown insert error`
      );
      assert.match(insertedIds[0] ?? '', UUID_V4_REGEX, tc.label);
      assert.deepEqual(
        deletedEqs,
        [[['id', insertedIds[0]]]],
        `${tc.label}: must delete orphan profile using exact candidateProfileId`
      );
      assert.equal(bindingInsertCalls, 0, tc.label);
      resetReviewRequestsTestOverrides();
    }

    // Verify watch provisioning path also cleans up on thrown profile insert error
    {
      const insertedIds: string[] = [];
      const deletedEqs: Array<ReadonlyArray<readonly [string, unknown]>> = [];

      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'review_requests' && ctx.op === 'select') {
          return {
            data: { id: REQUEST_ID, watcher_count: 1 },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          insertedIds.push(String(ctx.payload?.id ?? ''));
          throw new Error('fetch failed');
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
          deletedEqs.push(ctx.eqs);
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      });

      setReviewRequestsTestOverrides({ adminClient: client });
      const res = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID,
        { desiredWatch: true }
      );

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 503);
        assert.equal(res.code, 'WRITE_UNAVAILABLE');
      }
      assert.equal(insertedIds.length, 1);
      assert.deepEqual(deletedEqs, [[['id', insertedIds[0]]]]);
    }
  });

  it('cleans up orphan profile by candidateProfileId on ambiguous non-ok envelopes (0, 500, 503, 204, 429, malformed, non-23505) without retrying', async () => {
    const ambiguousEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      {
        label: 'status 0 error-less',
        envelope: { data: null, error: null, status: 0 },
      },
      {
        label: 'status 0 with transport error',
        envelope: {
          data: null,
          error: { message: 'TypeError: fetch failed' },
          status: 0,
        },
      },
      {
        label: 'status 500',
        envelope: {
          data: null,
          error: { message: 'Internal Server Error' },
          status: 500,
        },
      },
      {
        label: 'status 503 error-less',
        envelope: { data: null, error: null, status: 503 },
      },
      {
        label: 'status 503 poisoned 23505',
        envelope: {
          data: null,
          error: { code: '23505', message: 'duplicate key' },
          status: 503,
        },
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
        label: 'status 204',
        envelope: { data: null, error: null, status: 204 },
      },
      {
        label: 'status 429 error-less',
        envelope: { data: null, error: null, status: 429 },
      },
      {
        label: 'status 429 poisoned 23505',
        envelope: {
          data: null,
          error: { code: '23505', message: 'duplicate key' },
          status: 429,
        },
      },
      {
        label: 'malformed null envelope',
        envelope: null,
      },
      {
        label: 'malformed empty object envelope',
        envelope: {},
      },
      {
        label: 'malformed NaN status',
        envelope: { data: null, error: null, status: Number.NaN },
      },
      {
        label: 'non-23505 statement timeout error',
        envelope: {
          data: null,
          error: {
            code: '57014',
            message: 'canceling statement due to timeout',
          },
          status: 400,
        },
      },
    ];

    for (const tc of ambiguousEnvelopes) {
      const insertedIds: string[] = [];
      const deletedEqs: Array<ReadonlyArray<readonly [string, unknown]>> = [];
      let bindingInsertCalls = 0;

      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          insertedIds.push(String(ctx.payload?.id ?? ''));
          return tc.envelope;
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
          deletedEqs.push(ctx.eqs);
          return { data: null, error: null, status: 204 };
        }
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'insert') {
          bindingInsertCalls += 1;
          return { data: null, error: null, status: 201 };
        }
        return { data: null, error: null, status: 200 };
      });

      setReviewRequestsTestOverrides({ adminClient: client });
      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Ambiguous envelope cleanup test', bounty_rate: 0 }
      );

      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WRITE_UNAVAILABLE', tc.label);
      }
      assert.equal(
        insertedIds.length,
        1,
        `${tc.label}: must not retry slug provisioning`
      );
      assert.match(insertedIds[0] ?? '', UUID_V4_REGEX, tc.label);
      assert.deepEqual(
        deletedEqs,
        [[['id', insertedIds[0]]]],
        `${tc.label}: must clean up exact candidateProfileId`
      );
      assert.equal(bindingInsertCalls, 0, tc.label);
      resetReviewRequestsTestOverrides();
    }
  });

  it('cleans up orphan profile by candidateProfileId on 2xx responses missing a usable id (201 data:null, 201 data:{}, blank/non-string/throwing id)', async () => {
    const missingIdEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      {
        label: '201 data: null',
        envelope: { data: null, error: null, status: 201 },
      },
      {
        label: '201 data: {}',
        envelope: { data: {}, error: null, status: 201 },
      },
      {
        label: '201 data: { id: "" }',
        envelope: { data: { id: '' }, error: null, status: 201 },
      },
      {
        label: '201 data: { id: "   " }',
        envelope: { data: { id: '   ' }, error: null, status: 201 },
      },
      {
        label: '201 data: { id: 123 }',
        envelope: { data: { id: 123 }, error: null, status: 201 },
      },
      {
        label: '201 throwing id getter',
        envelope: { data: makeThrowingIdRow(), error: null, status: 201 },
      },
    ];

    for (const tc of missingIdEnvelopes) {
      const insertedIds: string[] = [];
      const deletedEqs: Array<ReadonlyArray<readonly [string, unknown]>> = [];
      let bindingInsertCalls = 0;

      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          insertedIds.push(String(ctx.payload?.id ?? ''));
          return tc.envelope;
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
          deletedEqs.push(ctx.eqs);
          return { data: null, error: null, status: 204 };
        }
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'insert') {
          bindingInsertCalls += 1;
          return { data: null, error: null, status: 201 };
        }
        return { data: null, error: null, status: 200 };
      });

      setReviewRequestsTestOverrides({ adminClient: client });
      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Missing id 2xx cleanup test', bounty_rate: 0 }
      );

      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'WRITE_UNAVAILABLE', tc.label);
      }
      assert.equal(insertedIds.length, 1, tc.label);
      assert.match(insertedIds[0] ?? '', UUID_V4_REGEX, tc.label);
      assert.deepEqual(
        deletedEqs,
        [[['id', insertedIds[0]]]],
        `${tc.label}: must clean up exact candidateProfileId`
      );
      assert.equal(bindingInsertCalls, 0, tc.label);
      resetReviewRequestsTestOverrides();
    }
  });

  it('does NOT delete on 23505 slug collision, retries with a fresh candidateProfileId and slug, and only cleans up the later failed attempt', async () => {
    // 1. 23505 on attempt 1 followed by 503 on attempt 2: only attempt 2 id is deleted
    {
      const insertedPayloads: Array<Record<string, unknown>> = [];
      const deletedEqs: Array<ReadonlyArray<readonly [string, unknown]>> = [];

      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          if (ctx.payload) insertedPayloads.push(ctx.payload);
          if (insertedPayloads.length === 1) {
            return {
              data: null,
              error: {
                code: '23505',
                message:
                  'duplicate key value violates unique constraint "reviewer_profiles_slug_key"',
              },
              status: 409,
            };
          }
          return { data: null, error: null, status: 503 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
          deletedEqs.push(ctx.eqs);
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      });

      setReviewRequestsTestOverrides({ adminClient: client });
      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Collision then 503 test', bounty_rate: 0 }
      );

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 503);
        assert.equal(res.code, 'WRITE_UNAVAILABLE');
      }
      assert.equal(insertedPayloads.length, 2);
      const firstId = String(insertedPayloads[0]?.id ?? '');
      const secondId = String(insertedPayloads[1]?.id ?? '');
      assert.match(firstId, UUID_V4_REGEX);
      assert.match(secondId, UUID_V4_REGEX);
      assert.notEqual(
        firstId,
        secondId,
        'Each provision attempt must pre-generate a fresh UUIDv4 candidateProfileId'
      );
      assert.notEqual(
        insertedPayloads[0]?.slug,
        insertedPayloads[1]?.slug,
        'Retry after 23505 must generate a fresh slug'
      );
      assert.deepEqual(
        deletedEqs,
        [[['id', secondId]]],
        'Must never delete the 23505 attempt id; must delete only the ambiguous 503 attempt id'
      );
      resetReviewRequestsTestOverrides();
    }

    // 2. All attempts exhaust with 23505: zero deletes issued
    {
      const insertedIds: string[] = [];
      let deleteCalls = 0;

      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          insertedIds.push(String(ctx.payload?.id ?? ''));
          return {
            data: null,
            error: {
              code: '23505',
              message:
                'duplicate key value violates unique constraint "reviewer_profiles_slug_key"',
            },
            status: 409,
          };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
          deleteCalls += 1;
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      });

      setReviewRequestsTestOverrides({ adminClient: client });
      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Exhausted 23505 collisions test', bounty_rate: 0 }
      );

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 503);
        assert.equal(res.code, 'WRITE_UNAVAILABLE');
      }
      assert.equal(insertedIds.length, 5);
      assert.equal(new Set(insertedIds).size, 5);
      for (const id of insertedIds) {
        assert.match(id, UUID_V4_REGEX);
      }
      assert.equal(deleteCalls, 0);
    }
  });

  it('does NOT delete on SCHEMA_NOT_READY (resolved or thrown 42P01 / PGRST205)', async () => {
    const schemaCases: ReadonlyArray<{
      readonly label: string;
      readonly mode: 'resolve' | 'throw';
      readonly value: unknown;
    }> = [
      {
        label: 'resolved 42P01',
        mode: 'resolve',
        value: {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.reviewer_profiles" does not exist',
          },
          status: 400,
        },
      },
      {
        label: 'resolved PGRST205',
        mode: 'resolve',
        value: {
          data: null,
          error: {
            code: 'PGRST205',
            message: 'Could not find the table in schema cache',
          },
          status: 404,
        },
      },
      {
        label: 'thrown 42P01',
        mode: 'throw',
        value: {
          code: '42P01',
          message: 'relation "rate.reviewer_profiles" does not exist',
        },
      },
      {
        label: 'thrown PGRST205',
        mode: 'throw',
        value: {
          code: 'PGRST205',
          message: 'Could not find the table in schema cache',
        },
      },
    ];

    for (const tc of schemaCases) {
      let insertCalls = 0;
      let deleteCalls = 0;

      const client = makeMockSchemaClient((ctx) => {
        if (ctx.table === 'reviewer_profile_bindings' && ctx.op === 'select') {
          return { data: null, error: null, status: 200 };
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
          insertCalls += 1;
          if (tc.mode === 'throw') {
            throw tc.value;
          }
          return tc.value;
        }
        if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
          deleteCalls += 1;
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      });

      setReviewRequestsTestOverrides({ adminClient: client });
      const res = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Schema not ready no cleanup test', bounty_rate: 0 }
      );

      assert.equal(res.ok, false, tc.label);
      if (!res.ok) {
        assert.equal(res.status, 503, tc.label);
        assert.equal(res.code, 'SCHEMA_NOT_READY', tc.label);
      }
      assert.equal(insertCalls, 1, tc.label);
      assert.equal(
        deleteCalls,
        0,
        `${tc.label}: must never issue delete on SCHEMA_NOT_READY`
      );
      resetReviewRequestsTestOverrides();
    }
  });

  it('swallows cleanup errors and throws so 503 WRITE_UNAVAILABLE is never masked', async () => {
    const insertFailureModes: ReadonlyArray<{
      readonly label: string;
      readonly mode: 'throw' | 'resolve';
      readonly value: unknown;
    }> = [
      {
        label: 'thrown insert error',
        mode: 'throw',
        value: new Error('ECONNRESET'),
      },
      {
        label: 'resolved 500 insert error',
        mode: 'resolve',
        value: { data: null, error: { message: 'boom' }, status: 500 },
      },
      {
        label: 'resolved 201 data:null',
        mode: 'resolve',
        value: { data: null, error: null, status: 201 },
      },
    ];

    const cleanupFailureModes: ReadonlyArray<{
      readonly label: string;
      readonly mode: 'throw' | 'resolve';
      readonly value: unknown;
    }> = [
      {
        label: 'cleanup throws',
        mode: 'throw',
        value: new Error('delete socket hang up'),
      },
      {
        label: 'cleanup returns 503 error',
        mode: 'resolve',
        value: {
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 503,
        },
      },
      {
        label: 'cleanup returns status 0',
        mode: 'resolve',
        value: { data: null, error: null, status: 0 },
      },
      {
        label: 'cleanup returns malformed null envelope',
        mode: 'resolve',
        value: null,
      },
    ];

    for (const insertCase of insertFailureModes) {
      for (const cleanupCase of cleanupFailureModes) {
        const label = `${insertCase.label} + ${cleanupCase.label}`;
        const insertedIds: string[] = [];
        const deletedEqs: Array<ReadonlyArray<readonly [string, unknown]>> = [];

        const client = makeMockSchemaClient((ctx) => {
          if (
            ctx.table === 'reviewer_profile_bindings' &&
            ctx.op === 'select'
          ) {
            return { data: null, error: null, status: 200 };
          }
          if (ctx.table === 'reviewer_profiles' && ctx.op === 'insert') {
            insertedIds.push(String(ctx.payload?.id ?? ''));
            if (insertCase.mode === 'throw') {
              throw insertCase.value;
            }
            return insertCase.value;
          }
          if (ctx.table === 'reviewer_profiles' && ctx.op === 'delete') {
            deletedEqs.push(ctx.eqs);
            if (cleanupCase.mode === 'throw') {
              throw cleanupCase.value;
            }
            return cleanupCase.value;
          }
          return { data: null, error: null, status: 200 };
        });

        setReviewRequestsTestOverrides({ adminClient: client });
        const res = await createReviewRequest(
          { userId: USER_ID },
          { requested_title: 'Cleanup failure swallow test', bounty_rate: 0 }
        );

        assert.equal(res.ok, false, label);
        if (!res.ok) {
          assert.equal(res.status, 503, label);
          assert.equal(res.code, 'WRITE_UNAVAILABLE', label);
        }
        assert.equal(insertedIds.length, 1, label);
        assert.deepEqual(deletedEqs, [[['id', insertedIds[0]]]], label);
        resetReviewRequestsTestOverrides();
      }
    }
  });
});
