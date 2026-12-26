import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
} from '../place-photos';
import {
  authenticateReviewRequestUser,
  createReviewRequest,
  getReviewRequestsWriteAvailabilityResult,
  isReviewRequestsWriteAvailable,
  listCallerWatchedRequestIds,
  listReviewRequests,
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
  toggleReviewRequestWatch,
  validateReviewRequestPostgrestEnvelope,
  type ReviewRequestsSchemaClient,
} from '../review-requests';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5229';
const PROFILE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5229';
const REQUEST_ID = '11111111-1111-4111-8111-111111115229';

class CustomEnvelope {
  data: unknown = [];
  error: unknown = null;
  status = 200;
}

class CustomRow {
  id = REQUEST_ID;
  profile_id = PROFILE_ID;
}

class CustomAuthResult {
  ok = true;
  userId = USER_ID;
  email = 'custom@rate.vn';
  user = { id: USER_ID, is_anonymous: false };
  rateClient = {};
}

class CustomUser {
  id = USER_ID;
  is_anonymous = false;
}

interface MockQueryContext {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly head: boolean;
  readonly hasIn: boolean;
  readonly terminal: 'single' | 'maybeSingle' | 'then';
}

function makeMockSchemaClient(
  handler: (ctx: MockQueryContext) => unknown
): ReviewRequestsSchemaClient {
  return {
    from(table: string) {
      let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
      let head = false;
      let hasIn = false;

      const exec = (terminal: 'single' | 'maybeSingle' | 'then') => {
        try {
          return Promise.resolve(handler({ table, op, head, hasIn, terminal }));
        } catch (err) {
          return Promise.reject(err);
        }
      };

      const builder: Record<string, unknown> = {
        select(_cols: string, opts?: { head?: boolean }) {
          if (opts?.head) head = true;
          return builder;
        },
        insert() {
          op = 'insert';
          return builder;
        },
        update() {
          op = 'update';
          return builder;
        },
        delete() {
          op = 'delete';
          return builder;
        },
        eq: () => builder,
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

function makeOwnProtoRecord(
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const rev = Proxy.revocable(target, {});
  rev.revoke();
  return rev.proxy;
}

function makeThrowingGetterObject(
  base: Record<string, unknown>,
  key: string,
  message = `boom reading ${key}`
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(message);
    },
  });
  return obj;
}

function makeThrowingIndexArray(): unknown[] {
  const arr: unknown[] = [{ id: REQUEST_ID }];
  Object.defineProperty(arr, '1', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('boom reading index 1');
    },
  });
  arr.length = 2;
  return arr;
}

function makeThrowingLengthArray(): unknown[] {
  return new Proxy([{ id: REQUEST_ID }], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('boom reading length');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeNullProtoRecord(
  entries: Record<string, unknown>
): Record<string, unknown> {
  return Object.assign(Object.create(null) as Record<string, unknown>, entries);
}

beforeEach(() => {
  resetPlacePhotosTestOverrides();
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

afterEach(() => {
  resetPlacePhotosTestOverrides();
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

describe('validateReviewRequestPostgrestEnvelope Wave 137 hardening (DOS/Rate#5229)', () => {
  it('rejects non-plain envelopes, own __proto__, revoked proxies, and throwing getters', () => {
    const dateEnv = Object.assign(new Date(), {
      data: [],
      error: null,
      status: 200,
    });
    const mapEnv = Object.assign(new Map(), {
      data: [],
      error: null,
      status: 200,
    });
    const setEnv = Object.assign(new Set(), {
      data: [],
      error: null,
      status: 200,
    });
    const regexEnv = Object.assign(/rate/, {
      data: [],
      error: null,
      status: 200,
    });
    const errEnv = Object.assign(new Error('not-envelope'), {
      data: [],
      error: null,
      status: 200,
    });

    const malformedEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      { label: 'Date instance', value: dateEnv },
      { label: 'Map instance', value: mapEnv },
      { label: 'Set instance', value: setEnv },
      { label: 'RegExp instance', value: regexEnv },
      { label: 'Error instance', value: errEnv },
      { label: 'custom class instance', value: new CustomEnvelope() },
      {
        label: 'defined own __proto__',
        value: makeOwnProtoRecord({ data: [], error: null, status: 200 }),
      },
      {
        label: 'JSON.parse own __proto__',
        value: JSON.parse(
          '{"__proto__":{"admin":true},"data":[],"error":null,"status":200}'
        ),
      },
      {
        label: 'revoked proxy envelope',
        value: makeRevokedProxy({ data: [], error: null, status: 200 }),
      },
      {
        label: 'throwing status getter',
        value: makeThrowingGetterObject({ data: [], error: null }, 'status'),
      },
      {
        label: 'throwing error getter',
        value: makeThrowingGetterObject({ data: [], status: 200 }, 'error'),
      },
      {
        label: 'throwing data getter',
        value: makeThrowingGetterObject({ error: null, status: 200 }, 'data'),
      },
      {
        label: 'throwing count getter',
        value: makeThrowingGetterObject(
          { data: [], error: null, status: 200 },
          'count'
        ),
      },
    ];

    for (const tc of malformedEnvelopes) {
      for (const opts of [
        { expectArray: true } as const,
        { expectArray: false } as const,
        { expectArray: null } as const,
        { expectCount: true } as const,
      ]) {
        const res = validateReviewRequestPostgrestEnvelope(
          tc.value,
          opts as never
        );
        assert.equal(res.ok, false, `${tc.label} must fail`);
        if (!res.ok) {
          assert.equal(res.malformed, true, `${tc.label} must be malformed`);
          assert.equal(res.status, null, `${tc.label} status must be null`);
        }
      }
    }

    // Positive control: null-prototype plain envelope and rows pass
    const nullProtoEnvelope = makeNullProtoRecord({
      data: [makeNullProtoRecord({ id: REQUEST_ID })],
      error: null,
      status: 200,
    });
    const okArr = validateReviewRequestPostgrestEnvelope(nullProtoEnvelope, {
      expectArray: true,
    });
    assert.equal(okArr.ok, true);
    if (okArr.ok) {
      assert.equal(okArr.data.length, 1);
    }
  });

  it('rejects -0 and malformed statuses as malformed', () => {
    const badStatuses: ReadonlyArray<unknown> = [
      -0,
      '-0',
      -1,
      99,
      600,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      '',
      '200x',
      '+200',
      '099',
      '600',
      {},
      true,
    ];

    for (const status of badStatuses) {
      const res = validateReviewRequestPostgrestEnvelope(
        { data: [], error: null, status },
        { expectArray: true }
      );
      assert.equal(res.ok, false, `status=${String(status)} must fail`);
      if (!res.ok) {
        assert.equal(
          res.malformed,
          true,
          `status=${String(status)} must set malformed=true`
        );
      }
    }
  });

  it('rejects HTTP 1xx, 205, and 3xx unconditionally (error-less and poisoned errors) across all modes', () => {
    const statuses: ReadonlyArray<{
      readonly raw: number | string;
      readonly expected: number;
    }> = [
      { raw: 100, expected: 100 },
      { raw: 102, expected: 102 },
      { raw: 103, expected: 103 },
      { raw: 199, expected: 199 },
      { raw: '100', expected: 100 },
      { raw: 205, expected: 205 },
      { raw: '205', expected: 205 },
      { raw: 300, expected: 300 },
      { raw: 301, expected: 301 },
      { raw: 302, expected: 302 },
      { raw: 304, expected: 304 },
      { raw: 307, expected: 307 },
      { raw: 308, expected: 308 },
      { raw: 399, expected: 399 },
      { raw: '302', expected: 302 },
    ];

    const poisonedErrors: ReadonlyArray<{
      readonly label: string;
      readonly error: unknown;
    }> = [
      {
        label: 'PGRST205',
        error: { code: 'PGRST205', message: 'Could not find the table' },
      },
      {
        label: '42P01',
        error: { code: '42P01', message: 'relation does not exist' },
      },
      {
        label: '401 status',
        error: { status: 401, message: 'Invalid API key' },
      },
      {
        label: '401 code',
        error: { code: '401', message: 'Unauthorized' },
      },
      {
        label: '403 status',
        error: { status: 403, message: 'Forbidden' },
      },
      {
        label: 'PGRST301',
        error: { code: 'PGRST301', message: 'JWT expired' },
      },
      {
        label: '23505 unique',
        error: { code: '23505', message: 'duplicate key value' },
      },
      {
        label: '23503 fk',
        error: { code: '23503', message: 'foreign key violation' },
      },
    ];

    for (const st of statuses) {
      // Error-less
      for (const mode of [
        {
          label: 'expectArray:true',
          opts: { expectArray: true } as const,
          data: [],
        },
        {
          label: 'expectArray:false',
          opts: { expectArray: false } as const,
          data: null,
        },
        {
          label: 'expectArray:null',
          opts: { expectArray: null } as const,
          data: null,
        },
        {
          label: 'expectCount:true',
          opts: { expectCount: true } as const,
          data: null,
          count: 0,
        },
      ]) {
        const res = validateReviewRequestPostgrestEnvelope(
          {
            data: mode.data,
            error: null,
            status: st.raw,
            ...('count' in mode ? { count: mode.count } : {}),
          },
          mode.opts as never
        );
        assert.equal(
          res.ok,
          false,
          `${mode.label} status=${st.raw} error-less`
        );
        if (!res.ok) {
          assert.equal(res.status, st.expected);
          assert.equal(res.malformed, false);
          assert.equal(res.errorLessNon2xx, true);
        }
      }

      // Poisoned error-bearing
      for (const poisoned of poisonedErrors) {
        const res = validateReviewRequestPostgrestEnvelope(
          { data: null, error: poisoned.error, status: st.raw },
          { expectArray: true }
        );
        assert.equal(
          res.ok,
          false,
          `status=${st.raw} poisoned=${poisoned.label}`
        );
        if (!res.ok) {
          assert.equal(res.status, st.expected);
          assert.equal(res.malformed, false);
          assert.equal(res.errorLessNon2xx, false);
          assert.ok(
            res.error instanceof Error,
            `status=${st.raw} poisoned=${poisoned.label} must strip poisoned error`
          );
          assert.match(res.error.message, new RegExp(`HTTP ${st.expected}`));
        }
      }
    }

    // Error-bearing HTTP 204 fails closed even on non-returning writes (expectArray: null)
    for (const poisoned of poisonedErrors) {
      const res = validateReviewRequestPostgrestEnvelope(
        { data: null, error: poisoned.error, status: 204 },
        { expectArray: null }
      );
      assert.equal(res.ok, false, `204 poisoned=${poisoned.label}`);
      if (!res.ok) {
        assert.equal(res.status, 204);
        assert.equal(res.malformed, false);
        assert.ok(res.error instanceof Error);
      }
    }

    // Positive controls: status: undefined compatibility & error-less 204 on expectArray: null
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: [{ id: REQUEST_ID }], error: null },
        { expectArray: true }
      ).ok,
      true
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: null, error: null, status: 204 },
        { expectArray: null }
      ).ok,
      true
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { error: null, status: 204 },
        { expectArray: null }
      ).ok,
      true
    );
  });

  it('validates dense plain-record arrays, plain single/void objects, and non-null count arrays', () => {
    const sparse = new Array<unknown>(2);
    sparse[0] = { id: REQUEST_ID };

    const leadingHole: unknown[] = [];
    leadingHole[1] = { id: REQUEST_ID };

    const badArrays: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      { label: 'sparse trailing hole', value: sparse },
      { label: 'sparse leading hole', value: leadingHole },
      { label: 'throwing index getter', value: makeThrowingIndexArray() },
      { label: 'throwing length proxy', value: makeThrowingLengthArray() },
      { label: 'revoked proxy array', value: makeRevokedProxy([{ id: '1' }]) },
      { label: 'primitive element', value: ['row'] },
      { label: 'null element', value: [null] },
      { label: 'nested array element', value: [[{ id: '1' }]] },
      { label: 'Date row', value: [new Date()] },
      { label: 'Map row', value: [new Map()] },
      { label: 'RegExp row', value: [/abc/] },
      { label: 'custom class row', value: [new CustomRow()] },
      {
        label: 'row with own __proto__',
        value: [makeOwnProtoRecord({ id: REQUEST_ID })],
      },
      {
        label: 'JSON.parse row with own __proto__',
        value: [JSON.parse('{"__proto__":{},"id":"1"}')],
      },
      {
        label: 'row is revoked proxy',
        value: [makeRevokedProxy({ id: REQUEST_ID })],
      },
    ];

    for (const tc of badArrays) {
      const arrRes = validateReviewRequestPostgrestEnvelope(
        { data: tc.value, error: null, status: 200 },
        { expectArray: true }
      );
      assert.equal(arrRes.ok, false, `expectArray:true ${tc.label}`);
      if (!arrRes.ok) assert.equal(arrRes.malformed, true);

      const voidRes = validateReviewRequestPostgrestEnvelope(
        { data: tc.value, error: null, status: 200 },
        { expectArray: null }
      );
      assert.equal(voidRes.ok, false, `expectArray:null ${tc.label}`);
      if (!voidRes.ok) assert.equal(voidRes.malformed, true);

      const countRes = validateReviewRequestPostgrestEnvelope(
        { data: tc.value, error: null, count: 1, status: 200 },
        { expectCount: true }
      );
      assert.equal(countRes.ok, false, `expectCount:true ${tc.label}`);
      if (!countRes.ok) assert.equal(countRes.malformed, true);
    }

    // Non-plain single objects rejected on expectArray: false and expectArray: null
    const badObjects: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      { label: 'Date', value: new Date() },
      { label: 'Map', value: new Map() },
      { label: 'RegExp', value: /test/ },
      { label: 'custom class', value: new CustomRow() },
      { label: 'own __proto__', value: makeOwnProtoRecord({ id: REQUEST_ID }) },
      { label: 'revoked proxy', value: makeRevokedProxy({ id: REQUEST_ID }) },
    ];

    for (const tc of badObjects) {
      const singleRes = validateReviewRequestPostgrestEnvelope(
        { data: tc.value, error: null, status: 200 },
        { expectArray: false }
      );
      assert.equal(singleRes.ok, false, `expectArray:false ${tc.label}`);
      if (!singleRes.ok) assert.equal(singleRes.malformed, true);

      const voidRes = validateReviewRequestPostgrestEnvelope(
        { data: tc.value, error: null, status: 200 },
        { expectArray: null }
      );
      assert.equal(voidRes.ok, false, `expectArray:null ${tc.label}`);
      if (!voidRes.ok) assert.equal(voidRes.malformed, true);
    }

    // Positive controls for count with valid plain-record array or null
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: [{ id: REQUEST_ID }], error: null, count: 1, status: 200 },
        { expectCount: true }
      ).ok,
      true
    );
    assert.equal(
      validateReviewRequestPostgrestEnvelope(
        { data: null, error: null, count: 0, status: 200 },
        { expectCount: true }
      ).ok,
      true
    );
  });
});

describe('getReviewRequestsWriteAvailabilityResult cache non-poisoning on 1xx/205/3xx (DOS/Rate#5229)', () => {
  it('treats 1xx, 205, 3xx (error-less and poisoned) and non-plain envelopes as degraded without caching enabled: false', async () => {
    const nonCachingProbeEnvelopes: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      {
        label: '100 error-less',
        envelope: { data: [], error: null, status: 100 },
      },
      {
        label: '102 poisoned PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 102,
        },
      },
      {
        label: '103 poisoned 401',
        envelope: {
          data: null,
          error: { status: 401, message: 'Invalid API key' },
          status: 103,
        },
      },
      {
        label: '205 error-less',
        envelope: { data: [], error: null, status: 205 },
      },
      {
        label: '205 poisoned PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 205,
        },
      },
      {
        label: '205 poisoned 42P01',
        envelope: {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 205,
        },
      },
      {
        label: '205 poisoned 401 PGRST301',
        envelope: {
          data: null,
          error: { code: 'PGRST301', status: 401, message: 'JWT expired' },
          status: 205,
        },
      },
      {
        label: '205 poisoned 403',
        envelope: {
          data: null,
          error: { code: '403', status: 403, message: 'Forbidden' },
          status: 205,
        },
      },
      {
        label: '302 error-less',
        envelope: { data: [], error: null, status: 302 },
      },
      {
        label: '304 poisoned PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 304,
        },
      },
      {
        label: '307 poisoned 403',
        envelope: {
          data: null,
          error: { status: 403, message: 'Forbidden' },
          status: 307,
        },
      },
      {
        label: '308 poisoned 401',
        envelope: {
          data: null,
          error: { status: 401, message: 'Unauthorized' },
          status: 308,
        },
      },
      {
        label: 'Date envelope',
        envelope: Object.assign(new Date(), {
          data: [],
          error: null,
          status: 200,
        }),
      },
      {
        label: 'sparse row array',
        envelope: { data: new Array(1), error: null, status: 200 },
      },
      {
        label: 'non-plain row in probe',
        envelope: { data: [new CustomRow()], error: null, status: 200 },
      },
      {
        label: 'status -0',
        envelope: { data: [], error: null, status: -0 },
      },
      {
        label: 'error with status 205 and no top-level status',
        envelope: {
          data: null,
          error: { status: 205, code: 'PGRST205', message: 'Reset Content' },
        },
      },
    ];

    for (const tc of nonCachingProbeEnvelopes) {
      resetPlacePhotosTestOverrides();
      resetReviewRequestsTestOverrides();

      let probeCalls = 0;
      let shouldFail = true;

      const schemaClient = makeMockSchemaClient(() => {
        probeCalls += 1;
        if (shouldFail) {
          return tc.envelope;
        }
        return { data: [], error: null, status: 200 };
      });
      setPlacePhotosTestOverrides({
        adminClient: {
          schema: () => schemaClient,
        } as never,
      });

      // First call fails transiently -> degraded: true, must NOT cache enabled: false
      assert.deepEqual(
        await getReviewRequestsWriteAvailabilityResult(),
        { enabled: false, degraded: true },
        `${tc.label}: first call must be degraded`
      );
      assert.equal(probeCalls, 1, tc.label);

      // Legacy boolean helper also sees false and does NOT cache it
      assert.equal(await isReviewRequestsWriteAvailable(), false, tc.label);
      assert.equal(probeCalls, 2, tc.label);

      // Recovery: next call immediately probes live and succeeds
      shouldFail = false;
      assert.deepEqual(
        await getReviewRequestsWriteAvailabilityResult(),
        { enabled: true, degraded: false },
        `${tc.label}: recovery call must succeed immediately without stale cache`
      );
      assert.equal(probeCalls, 3, tc.label);

      // Healthy result IS cached
      assert.deepEqual(
        await getReviewRequestsWriteAvailabilityResult(),
        { enabled: true, degraded: false },
        `${tc.label}: healthy result should be cached`
      );
      assert.equal(probeCalls, 3, tc.label);
    }

    // Thrown error objects with status 1xx/205/3xx + poisoned codes also stay degraded and uncached
    for (const thrown of [
      { status: 102, code: 'PGRST205', message: 'Could not find the table' },
      { status: 205, code: '42P01', message: 'relation does not exist' },
      { status: 205, code: '401', message: 'Invalid API key' },
      { status: 302, code: '403', message: 'Forbidden' },
      { status: '205', code: 'PGRST205', message: 'Reset Content' },
    ]) {
      resetPlacePhotosTestOverrides();
      resetReviewRequestsTestOverrides();
      let calls = 0;
      let shouldThrow = true;
      const schemaClient = makeMockSchemaClient(() => {
        calls += 1;
        if (shouldThrow) throw thrown;
        return { data: [], error: null, status: 200 };
      });
      setPlacePhotosTestOverrides({
        adminClient: { schema: () => schemaClient } as never,
      });

      assert.deepEqual(await getReviewRequestsWriteAvailabilityResult(), {
        enabled: false,
        degraded: true,
      });
      assert.equal(calls, 1);

      shouldThrow = false;
      assert.deepEqual(await getReviewRequestsWriteAvailabilityResult(), {
        enabled: true,
        degraded: false,
      });
      assert.equal(calls, 2);
    }
  });

  it('prevents 1xx/205/3xx poisoned envelopes and non-plain rows from masquerading as schema-not-ready in reads and writes', async () => {
    const poisonedOutages = [
      {
        label: '205 poisoned PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 205,
        },
      },
      {
        label: '302 poisoned 42P01',
        envelope: {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 302,
        },
      },
      {
        label: '103 poisoned 42501',
        envelope: {
          data: null,
          error: { code: '42501', message: 'permission denied' },
          status: 103,
        },
      },
      {
        label: 'non-plain row array',
        envelope: { data: [new CustomRow()], error: null, status: 200 },
      },
      {
        label: 'non-plain single record',
        envelope: { data: new CustomRow(), error: null, status: 200 },
      },
    ];

    for (const tc of poisonedOutages) {
      const client = makeMockSchemaClient(() => tc.envelope);
      setReviewRequestsTestOverrides({
        adminClient: client,
        readClient: client,
      });

      const listed = await listReviewRequests({ sort: 'hot', client });
      assert.equal(listed.ok, true, tc.label);
      assert.equal(listed.degraded, true, tc.label);
      assert.equal(listed.primaryReadFailed, true, tc.label);
      assert.equal(
        listed.schemaReady,
        true,
        `${tc.label}: must not masquerade as schemaReady=false`
      );

      const created = await createReviewRequest(
        { userId: USER_ID },
        { requested_title: 'Wave 137 request', bounty_rate: 0 }
      );
      assert.equal(created.ok, false, tc.label);
      if (!created.ok) {
        assert.equal(created.status, 503, tc.label);
        assert.equal(created.code, 'WRITE_UNAVAILABLE', tc.label);
      }

      const watched = await toggleReviewRequestWatch(
        { userId: USER_ID },
        REQUEST_ID
      );
      assert.equal(watched.ok, false, tc.label);
      if (!watched.ok) {
        assert.equal(watched.status, 503, tc.label);
        assert.equal(watched.code, 'WATCH_UNAVAILABLE', tc.label);
      }

      const myWatches = await listCallerWatchedRequestIds({ userId: USER_ID }, [
        REQUEST_ID,
      ]);
      assert.equal(myWatches.ok, false, tc.label);
      if (!myWatches.ok) {
        assert.equal(myWatches.status, 503, tc.label);
        assert.equal(myWatches.code, 'WATCH_LOOKUP_UNAVAILABLE', tc.label);
      }

      resetReviewRequestsTestOverrides();
    }
  });
});

describe('authenticateReviewRequestUser malformed/throwing auth envelope hardening (DOS/Rate#5229)', () => {
  const req = new NextRequest('https://rate.vn/api/v1/rate/requests', {
    method: 'POST',
  });

  async function assertSanitizedAuthFailure(
    result: Awaited<ReturnType<typeof authenticateReviewRequestUser>>,
    label: string,
    expectedCors?: string
  ): Promise<void> {
    assert.equal(result.ok, false, `${label}: must fail closed`);
    if (result.ok) return;
    assert.ok(
      result.response.status === 500 || result.response.status === 503,
      `${label}: expected 500 or 503, got ${result.response.status}`
    );
    assert.equal(
      result.response.headers.get('cache-control'),
      'private, no-store',
      `${label}: Cache-Control must be private, no-store`
    );
    if (expectedCors !== undefined) {
      assert.equal(
        result.response.headers.get('access-control-allow-origin'),
        expectedCors,
        `${label}: expected CORS header preserved`
      );
    }
    const rawText = await result.response.text();
    assert.ok(
      !rawText.includes('SECRET_LEAK'),
      `${label}: must not leak error`
    );
    const body = JSON.parse(rawText) as Record<string, unknown>;
    assert.equal(body.ok, false, label);
    assert.equal(body.code, 'INTERNAL_ERROR', label);
  }

  it('fails closed with sanitized 500 private, no-store on non-plain auth envelopes, throwing getters, and thrown auth errors', async () => {
    const badAuthResults: ReadonlyArray<{
      readonly label: string;
      readonly produce: () => unknown;
    }> = [
      { label: 'null result', produce: () => null },
      { label: 'undefined result', produce: () => undefined },
      { label: 'primitive string result', produce: () => 'ok' },
      { label: 'array result', produce: () => [] },
      { label: 'Date result', produce: () => new Date() },
      { label: 'Map result', produce: () => new Map() },
      { label: 'RegExp result', produce: () => /ok/ },
      { label: 'custom class result', produce: () => new CustomAuthResult() },
      {
        label: 'auth envelope with own __proto__',
        produce: () =>
          makeOwnProtoRecord({
            ok: true,
            userId: USER_ID,
            email: 'a@rate.vn',
            user: { id: USER_ID, is_anonymous: false },
            rateClient: {},
          }),
      },
      {
        label: 'revoked proxy auth envelope',
        produce: () =>
          makeRevokedProxy({
            ok: true,
            userId: USER_ID,
            email: 'a@rate.vn',
            user: { id: USER_ID, is_anonymous: false },
            rateClient: {},
          }),
      },
      {
        label: 'throwing ok getter',
        produce: () =>
          makeThrowingGetterObject(
            { userId: USER_ID, user: { id: USER_ID } },
            'ok',
            'SECRET_LEAK ok getter'
          ),
      },
      {
        label: 'non-boolean ok value',
        produce: () => ({
          ok: 'yes',
          userId: USER_ID,
          user: { id: USER_ID },
        }),
      },
      {
        label: 'ok: false with non-Response response',
        produce: () => ({ ok: false, response: { status: 401 } }),
      },
      {
        label: 'ok: false with revoked proxy response',
        produce: () => ({ ok: false, response: makeRevokedProxy({}) }),
      },
      {
        label: 'ok: false with throwing response getter',
        produce: () =>
          makeThrowingGetterObject(
            { ok: false },
            'response',
            'SECRET_LEAK response getter'
          ),
      },
      {
        label: 'ok: true with throwing userId getter',
        produce: () =>
          makeThrowingGetterObject(
            { ok: true, email: null, user: { id: USER_ID }, rateClient: {} },
            'userId',
            'SECRET_LEAK userId getter'
          ),
      },
      {
        label: 'ok: true with blank userId',
        produce: () => ({
          ok: true,
          userId: '   ',
          email: null,
          user: { id: USER_ID },
          rateClient: {},
        }),
      },
      {
        label: 'ok: true with throwing user getter',
        produce: () =>
          makeThrowingGetterObject(
            { ok: true, userId: USER_ID, email: null, rateClient: {} },
            'user',
            'SECRET_LEAK user getter'
          ),
      },
      {
        label: 'ok: true with non-plain Date user',
        produce: () => ({
          ok: true,
          userId: USER_ID,
          email: null,
          user: new Date(),
          rateClient: {},
        }),
      },
      {
        label: 'ok: true with custom class user',
        produce: () => ({
          ok: true,
          userId: USER_ID,
          email: null,
          user: new CustomUser(),
          rateClient: {},
        }),
      },
      {
        label: 'ok: true with own __proto__ user',
        produce: () => ({
          ok: true,
          userId: USER_ID,
          email: null,
          user: makeOwnProtoRecord({ id: USER_ID, is_anonymous: false }),
          rateClient: {},
        }),
      },
      {
        label: 'ok: true with revoked proxy user',
        produce: () => ({
          ok: true,
          userId: USER_ID,
          email: null,
          user: makeRevokedProxy({ id: USER_ID, is_anonymous: false }),
          rateClient: {},
        }),
      },
      {
        label: 'ok: true with throwing is_anonymous getter',
        produce: () => ({
          ok: true,
          userId: USER_ID,
          email: null,
          user: makeThrowingGetterObject(
            { id: USER_ID },
            'is_anonymous',
            'SECRET_LEAK is_anonymous getter'
          ),
          rateClient: {},
        }),
      },
      {
        label: 'ok: true with non-boolean is_anonymous string',
        produce: () => ({
          ok: true,
          userId: USER_ID,
          email: null,
          user: { id: USER_ID, is_anonymous: 'true' },
          rateClient: {},
        }),
      },
      {
        label: 'auth provider throws synchronously/asynchronously',
        produce: () => {
          throw new Error('SECRET_LEAK provider crash');
        },
      },
    ];

    for (const tc of badAuthResults) {
      setReviewRequestsTestOverrides({
        authenticate: (async () => tc.produce()) as never,
      });

      const res = await authenticateReviewRequestUser(req, 'test action', {
        'Access-Control-Allow-Origin': '*',
        'cache-control': 'public, max-age=3600',
      });
      await assertSanitizedAuthFailure(res, tc.label, '*');
      resetReviewRequestsTestOverrides();
    }
  });

  it('preserves valid authenticated users, 403 ANONYMOUS_NOT_ALLOWED, valid rejections, and materializes one-shot getters', async () => {
    // Valid full user (is_anonymous omitted, false, null, or null-prototype user)
    for (const user of [
      { id: USER_ID, email: 'ok@rate.vn' },
      { id: USER_ID, email: 'ok@rate.vn', is_anonymous: false },
      { id: USER_ID, email: 'ok@rate.vn', is_anonymous: null },
      makeNullProtoRecord({ id: USER_ID, is_anonymous: false }),
    ]) {
      setReviewRequestsTestOverrides({
        authenticate: (async () => ({
          ok: true,
          userId: USER_ID,
          email: 'ok@rate.vn',
          user,
          rateClient: {},
        })) as never,
      });
      const res = await authenticateReviewRequestUser(req, 'create a request');
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.userId, USER_ID);
        assert.equal(res.email, 'ok@rate.vn');
      }
    }

    // Anonymous user returns 403 ANONYMOUS_NOT_ALLOWED with private, no-store
    setReviewRequestsTestOverrides({
      authenticate: (async () => ({
        ok: true,
        userId: USER_ID,
        email: null,
        user: { id: USER_ID, is_anonymous: true },
        rateClient: {},
      })) as never,
    });
    const anonRes = await authenticateReviewRequestUser(
      req,
      'create a review request',
      { 'Access-Control-Allow-Origin': '*' }
    );
    assert.equal(anonRes.ok, false);
    if (!anonRes.ok) {
      assert.equal(anonRes.response.status, 403);
      assert.equal(
        anonRes.response.headers.get('cache-control'),
        'private, no-store'
      );
      const body = (await anonRes.response.json()) as { code?: string };
      assert.equal(body.code, 'ANONYMOUS_NOT_ALLOWED');
    }

    // Valid rejection passes through unchanged
    setReviewRequestsTestOverrides({
      authenticate: async () => ({
        ok: false,
        response: NextResponse.json(
          { ok: false, code: 'AUTH_REQUIRED', error: 'Sign in' },
          { status: 401, headers: { 'Cache-Control': 'private, no-store' } }
        ),
      }),
    });
    const rejRes = await authenticateReviewRequestUser(req, 'watch a request');
    assert.equal(rejRes.ok, false);
    if (!rejRes.ok) {
      assert.equal(rejRes.response.status, 401);
    }

    // One-shot getters on rawAuth are materialized so downstream reads never re-throw
    let okReads = 0;
    let userIdReads = 0;
    const oneShotAuth: Record<string, unknown> = {
      email: 'oneshot@rate.vn',
      user: { id: USER_ID, is_anonymous: false },
      rateClient: {},
    };
    Object.defineProperty(oneShotAuth, 'ok', {
      enumerable: true,
      get() {
        okReads += 1;
        if (okReads > 1) throw new Error('second ok read');
        return true;
      },
    });
    Object.defineProperty(oneShotAuth, 'userId', {
      enumerable: true,
      get() {
        userIdReads += 1;
        if (userIdReads > 1) throw new Error('second userId read');
        return USER_ID;
      },
    });
    setReviewRequestsTestOverrides({
      authenticate: (async () => oneShotAuth) as never,
    });
    const materialized = await authenticateReviewRequestUser(
      req,
      'create a review request'
    );
    assert.equal(materialized.ok, true);
    if (materialized.ok) {
      assert.equal(materialized.userId, USER_ID);
      assert.equal(materialized.userId, USER_ID);
    }
  });
});
