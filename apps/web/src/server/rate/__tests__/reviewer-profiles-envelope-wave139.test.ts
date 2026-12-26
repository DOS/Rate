import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { POST as postExpertClaim } from '@/app/api/v1/rate/reviewers/[slug]/claim/route';
import {
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
} from '../place-photos';
import {
  authenticateReviewerClaimUser,
  getExpertClaimAvailabilityResult,
  getPublicReviewerProfile,
  initiateExpertClaim,
  isExpertClaimEnabled,
  isMissingReviewerSchemaError,
  listPublicReviewerSitemapRows,
  resetReviewerProfilesRateLimitersForTests,
  resetReviewerProfilesTestOverrides,
  setReviewerProfilesTestOverrides,
  validateReviewerPostgrestEnvelope,
} from '../reviewer-profiles';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5259';

class CustomEnvelope {
  data: unknown = [];
  error: unknown = null;
  status = 200;
}

class CustomRow {
  id = 'row-custom-1';
  slug = 'rtings';
}

class CustomAuthResult {
  ok = true;
  userId = USER_ID;
  email = 'editor@rtings.com';
  user = { id: USER_ID, is_anonymous: false };
  rateClient = {};
}

class CustomUser {
  id = USER_ID;
  is_anonymous = false;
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
  const arr: unknown[] = [{ id: 'row-1', slug: 'rtings' }];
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
  return new Proxy([{ id: 'row-1', slug: 'rtings' }], {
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

function makeMemberProfileRow(overrides?: Record<string, unknown>) {
  return {
    id: 'prof-member-5259',
    slug: 'minh-khoa',
    display_name: 'Minh Khoa',
    avatar_url: null,
    bio: 'Reviewer',
    profile_kind: 'rate_member',
    identity_level: 2,
    expert_source_id: null,
    trust_xp: 1200,
    level: 7,
    rank_tier: 'silver',
    created_at: '2026-10-01T00:00:00Z',
    ...overrides,
  };
}

function makeExpertSourceRow() {
  return {
    id: 'src-rtings',
    slug: 'rtings',
    name: 'RTINGS.com',
    domain: 'rtings.com',
    source_kind: 'lab_benchmark',
    is_active: true,
  };
}

function makeHealthyExpertPublicClient() {
  return {
    from(table: string) {
      if (table === 'reviewer_profiles') {
        const b = {
          select: () => b,
          eq: () => b,
          limit: async () => ({ data: [], error: null, status: 200 }),
        };
        return b;
      }
      if (table === 'expert_sources') {
        const b = {
          select: () => b,
          eq: () => b,
          limit: async () => ({
            data: [makeExpertSourceRow()],
            error: null,
            status: 200,
          }),
        };
        return b;
      }
      const b = {
        select: () => b,
        eq: () => b,
        order: () => b,
        limit: async () => ({ data: [], error: null, count: 0, status: 200 }),
      };
      return b;
    },
  };
}

function assertPrivateNoStore(res: Response, label: string): void {
  const directives = (res.headers.get('cache-control') ?? '')
    .toLowerCase()
    .split(',')
    .map((part) => part.trim());
  assert.ok(
    directives.includes('private') && directives.includes('no-store'),
    `${label}: expected Cache-Control: private, no-store, got "${res.headers.get('cache-control')}"`
  );
}

beforeEach(() => {
  resetReviewerProfilesTestOverrides();
  resetReviewerProfilesRateLimitersForTests();
  resetPlacePhotosTestOverrides();
});

afterEach(() => {
  resetReviewerProfilesTestOverrides();
  resetReviewerProfilesRateLimitersForTests();
  resetPlacePhotosTestOverrides();
});

describe('validateReviewerPostgrestEnvelope Wave 139 hardening (DOS/Rate#5259)', () => {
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
      for (const expectData of ['array', 'object'] as const) {
        const res = validateReviewerPostgrestEnvelope(tc.value, {
          expectData,
        } as never);
        assert.equal(res.ok, false, `${tc.label} (${expectData}) must fail`);
        if (!res.ok) {
          assert.equal(res.malformed, true, `${tc.label} must be malformed`);
          assert.equal(res.status, null, `${tc.label} status must be null`);
        }
      }
    }

    // Positive control: null-prototype envelopes and rows pass
    const nullProtoArr = makeNullProtoRecord({
      data: [makeNullProtoRecord({ id: 'row-1', slug: 'rtings' })],
      error: null,
      status: 200,
    });
    const arrOk = validateReviewerPostgrestEnvelope(nullProtoArr, {
      expectData: 'array',
    });
    assert.equal(arrOk.ok, true);
    if (arrOk.ok) {
      assert.equal(arrOk.data.length, 1);
    }

    const nullProtoObj = makeNullProtoRecord({
      data: makeNullProtoRecord({ id: 'claim-1' }),
      error: null,
      status: 201,
    });
    const objOk = validateReviewerPostgrestEnvelope(nullProtoObj, {
      expectData: 'object',
    });
    assert.equal(objOk.ok, true);
    if (objOk.ok) {
      assert.equal(objOk.data.id, 'claim-1');
    }
  });

  it('keeps rejecting stringified top-level status values including "200" and explicitly rejects HTTP 205', () => {
    for (const badStatus of ['200', '201', '205', '0', '429', '503', -0]) {
      const arrRes = validateReviewerPostgrestEnvelope(
        { data: [], error: null, status: badStatus },
        { expectData: 'array' }
      );
      assert.equal(
        arrRes.ok,
        false,
        `array mode must reject status=${Object.is(badStatus, -0) ? '-0' : String(badStatus)}`
      );
      if (!arrRes.ok) {
        assert.equal(arrRes.malformed, true);
      }

      const objRes = validateReviewerPostgrestEnvelope(
        { data: { id: 'claim-1' }, error: null, status: badStatus },
        { expectData: 'object' }
      );
      assert.equal(
        objRes.ok,
        false,
        `object mode must reject status=${Object.is(badStatus, -0) ? '-0' : String(badStatus)}`
      );
      if (!objRes.ok) {
        assert.equal(objRes.malformed, true);
      }
    }

    // Error-less HTTP 205 fails closed across array and object modes
    const arr205 = validateReviewerPostgrestEnvelope(
      { data: [], error: null, status: 205 },
      { expectData: 'array' }
    );
    assert.equal(arr205.ok, false);
    if (!arr205.ok) {
      assert.equal(arr205.status, 205);
      assert.equal(arr205.malformed, false);
      assert.equal(arr205.errorLessNon2xx, true);
      assert.ok(arr205.error instanceof Error);
      assert.match(arr205.error.message, /HTTP 205/);
    }

    const obj205 = validateReviewerPostgrestEnvelope(
      { data: { id: 'claim-1' }, error: null, status: 205 },
      { expectData: 'object' }
    );
    assert.equal(obj205.ok, false);
    if (!obj205.ok) {
      assert.equal(obj205.status, 205);
      assert.equal(obj205.malformed, false);
      assert.equal(obj205.errorLessNon2xx, true);
      assert.ok(obj205.error instanceof Error);
      assert.match(obj205.error.message, /HTTP 205/);
    }

    // Poisoned schema/probe errors on HTTP 205 are stripped to a safe HTTP 205 Error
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
        label: '42501',
        error: { code: '42501', message: 'permission denied' },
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
        label: 'PGRST301',
        error: { code: 'PGRST301', message: 'JWT expired' },
      },
      {
        label: '403 status',
        error: { status: 403, message: 'Forbidden' },
      },
      {
        label: 'array error',
        error: Object.assign([], { code: 'PGRST205' }),
      },
      {
        label: 'revoked proxy error',
        error: makeRevokedProxy({ code: 'PGRST205' }),
      },
    ];

    for (const tc of poisonedErrors) {
      const res = validateReviewerPostgrestEnvelope(
        { data: null, error: tc.error, status: 205 },
        { expectData: 'array' }
      );
      assert.equal(res.ok, false, `205 poisoned=${tc.label}`);
      if (!res.ok) {
        assert.equal(res.status, 205);
        assert.equal(res.malformed, false);
        assert.equal(res.errorLessNon2xx, false);
        assert.ok(
          res.error instanceof Error,
          `205 poisoned=${tc.label} must strip poisoned error`
        );
        assert.match(res.error.message, /HTTP 205/);
      }
    }
  });

  it('validates dense plain-record arrays, plain object rows, and rejects malformed error objects', () => {
    const sparseTrailing = new Array<unknown>(2);
    sparseTrailing[0] = { id: 'row-1' };

    const sparseLeading: unknown[] = [];
    sparseLeading[1] = { id: 'row-1' };

    const badArrays: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      { label: 'sparse trailing hole', value: sparseTrailing },
      { label: 'sparse leading hole', value: sparseLeading },
      { label: 'throwing index getter', value: makeThrowingIndexArray() },
      { label: 'throwing length proxy', value: makeThrowingLengthArray() },
      { label: 'revoked proxy array', value: makeRevokedProxy([{ id: '1' }]) },
      { label: 'primitive row', value: ['row'] },
      { label: 'null row', value: [null] },
      { label: 'nested array row', value: [[{ id: '1' }]] },
      { label: 'Date row', value: [new Date()] },
      { label: 'Map row', value: [new Map()] },
      { label: 'RegExp row', value: [/abc/] },
      { label: 'custom class row', value: [new CustomRow()] },
      {
        label: 'row with defined own __proto__',
        value: [makeOwnProtoRecord({ id: '1' })],
      },
      {
        label: 'row with JSON.parse own __proto__',
        value: [JSON.parse('{"__proto__":{},"id":"1"}')],
      },
      {
        label: 'revoked proxy row',
        value: [makeRevokedProxy({ id: '1' })],
      },
    ];

    for (const tc of badArrays) {
      const res = validateReviewerPostgrestEnvelope(
        { data: tc.value, error: null, status: 200 },
        { expectData: 'array' }
      );
      assert.equal(res.ok, false, `array mode must reject ${tc.label}`);
      if (!res.ok) {
        assert.equal(res.malformed, true, `${tc.label} must be malformed`);
      }
    }

    const badObjects: ReadonlyArray<{
      readonly label: string;
      readonly value: unknown;
    }> = [
      { label: 'Date', value: new Date() },
      { label: 'Map', value: new Map() },
      { label: 'Set', value: new Set() },
      { label: 'RegExp', value: /test/ },
      { label: 'Error', value: new Error('not-row') },
      { label: 'custom class', value: new CustomRow() },
      {
        label: 'defined own __proto__',
        value: makeOwnProtoRecord({ id: 'claim-1' }),
      },
      {
        label: 'JSON.parse own __proto__',
        value: JSON.parse('{"__proto__":{},"id":"claim-1"}'),
      },
      {
        label: 'revoked proxy',
        value: makeRevokedProxy({ id: 'claim-1' }),
      },
    ];

    for (const tc of badObjects) {
      const res = validateReviewerPostgrestEnvelope(
        { data: tc.value, error: null, status: 201 },
        { expectData: 'object' }
      );
      assert.equal(res.ok, false, `object mode must reject ${tc.label}`);
      if (!res.ok) {
        assert.equal(res.malformed, true, `${tc.label} must be malformed`);
      }
    }

    // Malformed error objects (array, revoked proxy, primitive) fail closed as malformed
    for (const badErr of [
      Object.assign([], { code: 'PGRST205' }),
      makeRevokedProxy({ code: 'PGRST205' }),
      'raw string error',
      404,
    ]) {
      const res = validateReviewerPostgrestEnvelope(
        { data: null, error: badErr, status: 404 },
        { expectData: 'array' }
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.malformed, true);
        assert.ok(res.error instanceof Error);
      }
    }
  });
});

describe('isMissingReviewerSchemaError outage & hostile error hardening (DOS/Rate#5259)', () => {
  it('rejects 0, 1xx, 204, 205, 3xx, 429, >=500, stringified/invalid statuses, throwing getters, arrays, and revoked proxies', () => {
    const outageOrInvalidStatuses: ReadonlyArray<unknown> = [
      0,
      100,
      102,
      199,
      204,
      205,
      300,
      302,
      304,
      307,
      308,
      429,
      500,
      502,
      503,
      504,
      '0',
      '100',
      '204',
      '205',
      '302',
      '429',
      '503',
      -0,
      '-0',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      200.5,
      404.5,
      -1,
      99,
      600,
      '',
      'abc',
      '+404',
      true,
      {},
    ];

    for (const status of outageOrInvalidStatuses) {
      const label = Object.is(status, -0) ? '-0' : String(status);
      assert.equal(
        isMissingReviewerSchemaError({
          code: 'PGRST205',
          status,
          message: 'Could not find the table',
        }),
        false,
        `error.status=${label} must return false`
      );
      assert.equal(
        isMissingReviewerSchemaError(
          {
            code: 'PGRST205',
            message: 'Could not find the table',
          },
          status
        ),
        false,
        `responseStatus=${label} must return false`
      );
    }

    // Throwing getters on status, code, or message fail closed
    assert.equal(
      isMissingReviewerSchemaError(
        makeThrowingGetterObject(
          { code: 'PGRST205', message: 'Could not find the table' },
          'status'
        )
      ),
      false
    );
    assert.equal(
      isMissingReviewerSchemaError(
        makeThrowingGetterObject({ status: 404 }, 'code')
      ),
      false
    );
    assert.equal(
      isMissingReviewerSchemaError(makeThrowingGetterObject({}, 'message')),
      false
    );

    // Array and revoked proxy error objects fail closed
    assert.equal(
      isMissingReviewerSchemaError(
        Object.assign([], { code: 'PGRST205', message: 'table missing' })
      ),
      false
    );
    assert.equal(
      isMissingReviewerSchemaError(makeRevokedProxy({ code: 'PGRST205' })),
      false
    );

    // Positive controls
    assert.equal(
      isMissingReviewerSchemaError({ code: 'PGRST205', status: 404 }),
      true
    );
    assert.equal(
      isMissingReviewerSchemaError({ code: '42P01', status: '404' }),
      true
    );
    assert.equal(
      isMissingReviewerSchemaError({ message: 'Not Found' }, 404),
      true
    );
  });
});

describe('getExpertClaimAvailabilityResult Wave 139 non-poisoning (DOS/Rate#5259)', () => {
  it('treats 205, non-plain envelopes/rows, and error-carried outage/invalid/throwing statuses as degraded without caching false', async () => {
    const savedFlag = process.env.RATE_EXPERT_CLAIM_ENABLED;
    try {
      const degradedProbes: ReadonlyArray<{
        readonly label: string;
        readonly produce: () => unknown;
      }> = [
        {
          label: '205 error-less',
          produce: () => ({ data: [], error: null, status: 205 }),
        },
        {
          label: '205 poisoned PGRST205',
          produce: () => ({
            data: null,
            error: { code: 'PGRST205', message: 'Could not find the table' },
            status: 205,
          }),
        },
        {
          label: '205 poisoned 42P01',
          produce: () => ({
            data: null,
            error: { code: '42P01', message: 'relation does not exist' },
            status: 205,
          }),
        },
        {
          label: '205 poisoned 401 PGRST301',
          produce: () => ({
            data: null,
            error: { code: 'PGRST301', status: 401, message: 'JWT expired' },
            status: 205,
          }),
        },
        {
          label: 'Date envelope',
          produce: () =>
            Object.assign(new Date(), { data: [], error: null, status: 200 }),
        },
        {
          label: 'own __proto__ envelope',
          produce: () =>
            makeOwnProtoRecord({ data: [], error: null, status: 200 }),
        },
        {
          label: 'sparse row array',
          produce: () => ({ data: new Array(1), error: null, status: 200 }),
        },
        {
          label: 'non-plain row in probe',
          produce: () => ({
            data: [new CustomRow()],
            error: null,
            status: 200,
          }),
        },
        {
          label: 'error-carried status 205',
          produce: () => ({
            data: null,
            error: { status: 205, code: 'PGRST205', message: 'Reset Content' },
          }),
        },
        {
          label: 'error-carried string status "205"',
          produce: () => ({
            data: null,
            error: {
              status: '205',
              code: 'PGRST205',
              message: 'Reset Content',
            },
          }),
        },
        {
          label: 'error-carried string status "0"',
          produce: () => ({
            data: null,
            error: { status: '0', code: '401', message: 'Network error' },
          }),
        },
        {
          label: 'error-carried string status "429"',
          produce: () => ({
            data: null,
            error: { status: '429', code: '401', message: 'Rate limited' },
          }),
        },
        {
          label: 'error-carried NaN status',
          produce: () => ({
            data: null,
            error: {
              status: Number.NaN,
              code: 'PGRST205',
              message: 'Invalid status',
            },
          }),
        },
        {
          label: 'error-carried throwing status getter',
          produce: () => ({
            data: null,
            error: makeThrowingGetterObject(
              { code: 'PGRST205', message: 'table missing' },
              'status'
            ),
          }),
        },
        {
          label: 'thrown error with status "205" and PGRST205',
          produce: () => {
            throw { status: '205', code: 'PGRST205', message: 'Reset Content' };
          },
        },
        {
          label: 'thrown error with throwing status getter',
          produce: () => {
            throw makeThrowingGetterObject(
              { code: '401', message: 'Unauthorized' },
              'status'
            );
          },
        },
        {
          label: 'thrown array error with PGRST205',
          produce: () => {
            throw Object.assign([], { code: 'PGRST205' });
          },
        },
      ];

      for (const tc of degradedProbes) {
        resetReviewerProfilesTestOverrides();
        resetPlacePhotosTestOverrides();
        process.env.RATE_EXPERT_CLAIM_ENABLED = '1';

        let callCount = 0;
        let shouldFail = true;
        const stubAdminClient = {
          schema() {
            return {
              from() {
                return {
                  select() {
                    return {
                      async limit() {
                        callCount += 1;
                        if (shouldFail) {
                          return tc.produce();
                        }
                        return { data: [], error: null, status: 200 };
                      },
                    };
                  },
                };
              },
            };
          },
        };
        setPlacePhotosTestOverrides({
          adminClient: stubAdminClient as never,
        });

        assert.deepEqual(
          await getExpertClaimAvailabilityResult(),
          { enabled: false, degraded: true },
          `${tc.label}: must report degraded`
        );
        assert.equal(callCount, 1, tc.label);

        assert.equal(await isExpertClaimEnabled(), false, tc.label);
        assert.equal(callCount, 2, tc.label);

        // Next healthy probe recovers immediately (no poisoned cache)
        shouldFail = false;
        assert.deepEqual(
          await getExpertClaimAvailabilityResult(),
          { enabled: true, degraded: false },
          `${tc.label}: must recover immediately`
        );
        assert.equal(callCount, 3, tc.label);

        // Healthy result is cached
        assert.deepEqual(await getExpertClaimAvailabilityResult(), {
          enabled: true,
          degraded: false,
        });
        assert.equal(callCount, 3, tc.label);
      }
    } finally {
      if (savedFlag === undefined) {
        delete process.env.RATE_EXPERT_CLAIM_ENABLED;
      } else {
        process.env.RATE_EXPERT_CLAIM_ENABLED = savedFlag;
      }
    }
  });
});

describe('getPublicReviewerProfile, listPublicReviewerSitemapRows, and initiateExpertClaim Wave 139 guards (DOS/Rate#5259)', () => {
  it('throws RateDataUnavailableError on 205, non-plain envelopes/rows, and error-carried outage statuses in profile and sitemap readers', async () => {
    const wave139Outages: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      {
        label: '205 error-less',
        envelope: { data: [], error: null, status: 205 },
      },
      {
        label: '205 poisoned PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 205,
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
        label: 'own __proto__ envelope',
        envelope: makeOwnProtoRecord({ data: [], error: null, status: 200 }),
      },
      {
        label: 'error with status "205" and PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', status: '205', message: 'table missing' },
        },
      },
      {
        label: 'error with throwing status getter',
        envelope: {
          data: null,
          error: makeThrowingGetterObject(
            { code: 'PGRST205', message: 'table missing' },
            'status'
          ),
        },
      },
      {
        label: 'array error with PGRST205',
        envelope: {
          data: null,
          error: Object.assign([], { code: 'PGRST205' }),
          status: 404,
        },
      },
    ];

    for (const tc of wave139Outages) {
      const client = {
        from() {
          const b = {
            select: () => b,
            eq: () => b,
            order: () => b,
            limit: async () => tc.envelope,
            range: async () => tc.envelope,
          };
          return b;
        },
      };

      await assert.rejects(
        () => getPublicReviewerProfile('minh-khoa', { client }),
        RateDataUnavailableError,
        `getPublicReviewerProfile must throw on ${tc.label}`
      );

      await assert.rejects(
        () =>
          listPublicReviewerSitemapRows(20, {
            client,
            throwOnRuntimeError: true,
          }),
        RateDataUnavailableError,
        `listPublicReviewerSitemapRows must throw on ${tc.label}`
      );
    }

    // Strict row validation in getPublicReviewerProfile (sparse array, non-plain row, own __proto__ row)
    for (const badData of [
      new Array(1),
      [new CustomRow()],
      [makeOwnProtoRecord(makeMemberProfileRow())],
      makeThrowingIndexArray(),
      makeThrowingLengthArray(),
    ]) {
      const badRowClient = {
        from() {
          const b = {
            select: () => b,
            eq: () => b,
            limit: async () => ({ data: badData, error: null, status: 200 }),
          };
          return b;
        },
      };
      await assert.rejects(
        () => getPublicReviewerProfile('minh-khoa', { client: badRowClient }),
        RateDataUnavailableError
      );
    }

    // Thrown error with stringified outage status "205" on sitemap query fails closed
    const throwingSitemapClient = {
      from() {
        const b = {
          select: () => b,
          eq: () => b,
          order: () => b,
          range: async () => {
            throw { code: 'PGRST205', status: '205', message: 'Reset Content' };
          },
        };
        return b;
      },
    };
    await assert.rejects(
      () =>
        listPublicReviewerSitemapRows(20, {
          client: throwingSitemapClient,
          throwOnRuntimeError: true,
        }),
      RateDataUnavailableError
    );
  });

  it('returns 503 SERVICE_UNAVAILABLE on 205, non-plain envelopes/rows, and error-carried outage statuses in initiateExpertClaim', async () => {
    const publicClient = makeHealthyExpertPublicClient();

    const badInserts: ReadonlyArray<{
      readonly label: string;
      readonly run: () => Promise<unknown>;
    }> = [
      {
        label: '205 error-less',
        run: async () => ({
          data: { id: 'claim-1' },
          error: null,
          status: 205,
        }),
      },
      {
        label: '205 poisoned PGRST205',
        run: async () => ({
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 205,
        }),
      },
      {
        label: '205 poisoned 42501',
        run: async () => ({
          data: null,
          error: { code: '42501', message: 'permission denied' },
          status: 205,
        }),
      },
      {
        label: 'Date envelope',
        run: async () =>
          Object.assign(new Date(), {
            data: { id: 'claim-1' },
            error: null,
            status: 201,
          }),
      },
      {
        label: 'custom class data row',
        run: async () => ({
          data: new CustomRow(),
          error: null,
          status: 201,
        }),
      },
      {
        label: 'own __proto__ data row',
        run: async () => ({
          data: makeOwnProtoRecord({ id: 'claim-1' }),
          error: null,
          status: 201,
        }),
      },
      {
        label: 'error-carried string status "205" with 42501',
        run: async () => ({
          data: null,
          error: { code: '42501', status: '205', message: 'permission denied' },
          status: 403,
        }),
      },
      {
        label: 'error-carried status 0 with 23505',
        run: async () => ({
          data: null,
          error: { code: '23505', status: 0, message: 'duplicate' },
          status: 409,
        }),
      },
      {
        label: 'error-carried throwing status getter with PGRST205',
        run: async () => ({
          data: null,
          error: makeThrowingGetterObject(
            { code: 'PGRST205', message: 'table missing' },
            'status'
          ),
          status: 404,
        }),
      },
      {
        label: 'thrown 42501 with string outage status "503"',
        run: async () => {
          throw { code: '42501', status: '503', message: 'permission denied' };
        },
      },
    ];

    for (const tc of badInserts) {
      const adminClient = {
        from() {
          return {
            insert() {
              return {
                select() {
                  return {
                    single: tc.run,
                  };
                },
              };
            },
          };
        },
      };

      const res = await initiateExpertClaim(
        { userId: USER_ID },
        'rtings',
        { method: 'email_domain', contactEmail: 'editor@rtings.com' },
        { publicClient, adminClient, flagEnabled: true }
      );
      assert.equal(res.ok, false, tc.label);
      assert.equal(res.status, 503, tc.label);
      assert.equal(res.code, 'SERVICE_UNAVAILABLE', tc.label);
    }
  });
});

describe('authenticateReviewerClaimUser Wave 139 auth hardening (DOS/Rate#5259)', () => {
  const req = new NextRequest(
    'https://rate.vn/api/v1/rate/reviewers/rtings/claim',
    { method: 'POST' }
  );

  async function assertSanitizedInternalError(
    result: Awaited<ReturnType<typeof authenticateReviewerClaimUser>>,
    label: string,
    expectedCors?: string
  ): Promise<void> {
    assert.equal(result.ok, false, `${label}: must fail closed`);
    if (result.ok) return;
    assert.equal(
      result.response.status,
      500,
      `${label}: expected 500 INTERNAL_ERROR`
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
    assert.equal(
      rawText.includes('SECRET_LEAK'),
      false,
      `${label}: must not leak internal error message`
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
            email: 'editor@rtings.com',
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
            email: 'editor@rtings.com',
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
        label: 'ok: true with non-string email',
        produce: () => ({
          ok: true,
          userId: USER_ID,
          email: 42,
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
        label: 'auth provider throws Error',
        produce: () => {
          throw new Error('SECRET_LEAK provider crash');
        },
      },
    ];

    for (const tc of badAuthResults) {
      setReviewerProfilesTestOverrides({
        authenticate: (async () => tc.produce()) as never,
      });

      const res = await authenticateReviewerClaimUser(
        req,
        'claim an expert profile',
        {
          'Access-Control-Allow-Origin': '*',
          'cache-control': 'public, max-age=3600',
        }
      );
      await assertSanitizedInternalError(res, tc.label, '*');
      resetReviewerProfilesTestOverrides();
    }
  });

  it('sanitizes headers on 403 ANONYMOUS_NOT_ALLOWED and 500/503 auth failures, preserves valid users, and materializes one-shot getters', async () => {
    // Valid full users (omitted, false, null, null-prototype)
    for (const user of [
      { id: USER_ID, email: 'editor@rtings.com' },
      { id: USER_ID, email: 'editor@rtings.com', is_anonymous: false },
      { id: USER_ID, email: 'editor@rtings.com', is_anonymous: null },
      makeNullProtoRecord({ id: USER_ID, is_anonymous: false }),
    ]) {
      setReviewerProfilesTestOverrides({
        authenticate: (async () => ({
          ok: true,
          userId: USER_ID,
          email: 'editor@rtings.com',
          user,
          rateClient: {},
        })) as never,
      });
      const res = await authenticateReviewerClaimUser(
        req,
        'claim an expert profile'
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.userId, USER_ID);
        assert.equal(res.email, 'editor@rtings.com');
      }
    }

    // Anonymous user gets sanitized 403 ANONYMOUS_NOT_ALLOWED stripping case-insensitive cache-control & unsafe header keys
    setReviewerProfilesTestOverrides({
      authenticate: (async () => ({
        ok: true,
        userId: USER_ID,
        email: null,
        user: { id: USER_ID, is_anonymous: true },
        rateClient: {},
      })) as never,
    });
    const anonHeaders = {
      'Access-Control-Allow-Origin': '*',
      'CACHE-CONTROL': 'public, s-maxage=900',
      constructor: 'polluted',
      prototype: 'polluted',
    };
    const anonRes = await authenticateReviewerClaimUser(
      req,
      'claim an expert profile',
      anonHeaders
    );
    assert.equal(anonRes.ok, false);
    if (!anonRes.ok) {
      assert.equal(anonRes.response.status, 403);
      assert.equal(
        anonRes.response.headers.get('cache-control'),
        'private, no-store'
      );
      assert.equal(
        anonRes.response.headers.get('access-control-allow-origin'),
        '*'
      );
      assert.equal(anonRes.response.headers.get('constructor'), null);
      assert.equal(anonRes.response.headers.get('prototype'), null);
      const body = (await anonRes.response.json()) as { code?: string };
      assert.equal(body.code, 'ANONYMOUS_NOT_ALLOWED');
    }

    // Poisoned own-__proto__ headers map falls back to private, no-store cleanly
    const poisonedHeaders = makeOwnProtoRecord({
      'Access-Control-Allow-Origin': 'https://evil.example',
      'cache-control': 'public, max-age=999',
    }) as Record<string, string>;
    const anonPoisonedRes = await authenticateReviewerClaimUser(
      req,
      'claim an expert profile',
      poisonedHeaders
    );
    assert.equal(anonPoisonedRes.ok, false);
    if (!anonPoisonedRes.ok) {
      assert.equal(anonPoisonedRes.response.status, 403);
      assert.equal(
        anonPoisonedRes.response.headers.get('cache-control'),
        'private, no-store'
      );
      assert.equal(
        anonPoisonedRes.response.headers.get('access-control-allow-origin'),
        null
      );
    }

    // Thrown RateDataUnavailableError returns sanitized 503 SERVICE_UNAVAILABLE
    setReviewerProfilesTestOverrides({
      authenticate: async () => {
        throw new RateDataUnavailableError('SECRET_LEAK outage', null);
      },
    });
    const unavailRes = await authenticateReviewerClaimUser(
      req,
      'claim an expert profile',
      {
        'Access-Control-Allow-Origin': '*',
        'cache-control': 'public, max-age=60',
      }
    );
    assert.equal(unavailRes.ok, false);
    if (!unavailRes.ok) {
      assert.equal(unavailRes.response.status, 503);
      assert.equal(
        unavailRes.response.headers.get('cache-control'),
        'private, no-store'
      );
      assert.equal(
        unavailRes.response.headers.get('access-control-allow-origin'),
        '*'
      );
      const rawText = await unavailRes.response.text();
      assert.equal(rawText.includes('SECRET_LEAK'), false);
      const body = JSON.parse(rawText) as { code?: string };
      assert.equal(body.code, 'SERVICE_UNAVAILABLE');
    }

    // Valid rejection passes through unchanged
    setReviewerProfilesTestOverrides({
      authenticate: async () => ({
        ok: false,
        response: NextResponse.json(
          { ok: false, code: 'AUTH_REQUIRED', error: 'Sign in' },
          { status: 401, headers: { 'Cache-Control': 'private, no-store' } }
        ),
      }),
    });
    const rejRes = await authenticateReviewerClaimUser(
      req,
      'claim an expert profile'
    );
    assert.equal(rejRes.ok, false);
    if (!rejRes.ok) {
      assert.equal(rejRes.response.status, 401);
    }

    // One-shot getters on rawAuth are materialized so downstream reads never re-throw
    let okReads = 0;
    let userIdReads = 0;
    const oneShotAuth: Record<string, unknown> = {
      email: 'oneshot@rtings.com',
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
    setReviewerProfilesTestOverrides({
      authenticate: (async () => oneShotAuth) as never,
    });
    const materialized = await authenticateReviewerClaimUser(
      req,
      'claim an expert profile'
    );
    assert.equal(materialized.ok, true);
    if (materialized.ok) {
      assert.equal(materialized.userId, USER_ID);
      assert.equal(materialized.userId, USER_ID);
    }
  });

  it('POST /api/v1/rate/reviewers/[slug]/claim fails closed with sanitized 500 on malformed or throwing auth provider', async () => {
    for (const tc of [
      {
        label: 'malformed auth envelope',
        authenticate: async () => new CustomAuthResult() as never,
      },
      {
        label: 'throwing auth provider',
        authenticate: async () => {
          throw new Error('SECRET_LEAK auth failure');
        },
      },
    ]) {
      setReviewerProfilesTestOverrides({
        authenticate: tc.authenticate,
      });

      const res = await postExpertClaim(
        new NextRequest('http://localhost/api/v1/rate/reviewers/rtings/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            method: 'email_domain',
            contactEmail: 'editor@rtings.com',
          }),
        }),
        { params: Promise.resolve({ slug: 'rtings' }) }
      );
      assert.equal(res.status, 500, tc.label);
      assertPrivateNoStore(res, tc.label);
      assert.ok(res.headers.get('ratelimit-limit'), tc.label);
      const raw = await res.text();
      assert.equal(raw.includes('SECRET_LEAK'), false, tc.label);
      const json = JSON.parse(raw) as { ok: boolean; code: string };
      assert.equal(json.ok, false, tc.label);
      assert.equal(json.code, 'INTERNAL_ERROR', tc.label);
    }
  });
});
