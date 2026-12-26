import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { createClient, type User } from '@supabase/supabase-js';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { POST as postExpertClaim } from '@/app/api/v1/rate/reviewers/[slug]/claim/route';
import {
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
} from '../place-photos';
import type { AuthenticatedRateRequest } from '../request-auth';
import {
  getExpertClaimAvailabilityResult,
  getPublicReviewerProfile,
  initiateExpertClaim,
  listPublicReviewerSitemapRows,
  resetReviewerProfilesRateLimitersForTests,
  resetReviewerProfilesTestOverrides,
  setReviewerProfilesTestOverrides,
  validateReviewerPostgrestEnvelope,
} from '../reviewer-profiles';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5125';

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({ data: [], error: null }, {});
  revoke();
  return proxy;
}

function makeThrowingGetterEnvelope(key: string): Record<string, unknown> {
  const obj: Record<string, unknown> = {
    data: [],
    error: null,
    status: 200,
    count: 0,
  };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter on ${key}`);
    },
  });
  return obj;
}

function makeAuthSuccess(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'editor@rtings.com',
    user: {
      id: userId,
      email: 'editor@rtings.com',
      app_metadata: {},
      user_metadata: {},
      aud: 'authenticated',
      is_anonymous: false,
      created_at: '2026-12-01T00:00:00.000Z',
    } as User,
    rateClient: {
      from(table: string) {
        throw new Error(`caller.rateClient.from(${table}) must not be called`);
      },
    } as unknown as AuthenticatedRateRequest['rateClient'],
  };
}

function assertPrivateNoStoreAndRateLimitHeaders(res: Response, label: string) {
  const cacheControl = (res.headers.get('cache-control') ?? '')
    .toLowerCase()
    .split(',')
    .map((part) => part.trim());
  assert.ok(
    cacheControl.includes('private') && cacheControl.includes('no-store'),
    `${label}: expected Cache-Control: private, no-store, got "${res.headers.get('cache-control')}"`
  );
  assert.ok(
    res.headers.get('ratelimit-limit'),
    `${label}: expected RateLimit-Limit header`
  );
  assert.ok(
    res.headers.get('ratelimit-remaining') !== null,
    `${label}: expected RateLimit-Remaining header`
  );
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
            data: [
              {
                id: 'src-rtings',
                slug: 'rtings',
                name: 'RTINGS.com',
                domain: 'rtings.com',
                source_kind: 'lab_benchmark',
                is_active: true,
              },
            ],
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

function makeMemberProfileRow(overrides?: Record<string, unknown>) {
  return {
    id: 'prof-member-1',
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

const ANOMALOUS_READ_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly envelope: unknown;
}> = [
  { label: 'error-less 204', envelope: { data: [], error: null, status: 204 } },
  {
    label: 'error-less 204 null data',
    envelope: { data: null, error: null, status: 204 },
  },
  { label: 'error-less 429', envelope: { data: [], error: null, status: 429 } },
  { label: 'error-less 401', envelope: { data: [], error: null, status: 401 } },
  { label: 'error-less 403', envelope: { data: [], error: null, status: 403 } },
  { label: 'error-less 404', envelope: { data: [], error: null, status: 404 } },
  { label: 'error-less 0', envelope: { data: [], error: null, status: 0 } },
  { label: 'error-less -0', envelope: { data: [], error: null, status: -0 } },
  { label: 'error-less 302', envelope: { data: [], error: null, status: 302 } },
  { label: 'error-less 503', envelope: { data: [], error: null, status: 503 } },
  {
    label: 'invalid NaN status',
    envelope: { data: [], error: null, status: Number.NaN },
  },
  {
    label: 'invalid non-integer status',
    envelope: { data: [], error: null, status: 200.5 },
  },
  {
    label: 'invalid string status',
    envelope: { data: [], error: null, status: '200' },
  },
  {
    label: 'invalid null status',
    envelope: { data: [], error: null, status: null },
  },
  {
    label: 'data: null on 200',
    envelope: { data: null, error: null, status: 200 },
  },
  {
    label: 'data: object on 200',
    envelope: { data: {}, error: null, status: 200 },
  },
  { label: 'null envelope', envelope: null },
  { label: 'undefined envelope', envelope: undefined },
  { label: 'array envelope', envelope: [] },
  { label: 'empty object envelope', envelope: {} },
  { label: 'revoked proxy envelope', envelope: makeRevokedProxy() },
  {
    label: 'throwing status getter',
    envelope: makeThrowingGetterEnvelope('status'),
  },
  {
    label: 'throwing data getter',
    envelope: makeThrowingGetterEnvelope('data'),
  },
  {
    label: 'throwing error getter',
    envelope: makeThrowingGetterEnvelope('error'),
  },
  {
    label: 'spoofed PGRST205 with status 0',
    envelope: {
      data: null,
      error: { code: 'PGRST205', message: 'table missing' },
      status: 0,
    },
  },
  {
    label: 'spoofed PGRST205 with status 429',
    envelope: {
      data: null,
      error: { code: 'PGRST205', message: 'table missing' },
      status: 429,
    },
  },
  {
    label: 'spoofed PGRST205 with status 302',
    envelope: {
      data: null,
      error: { code: 'PGRST205', message: 'table missing' },
      status: 302,
    },
  },
  {
    label: 'spoofed PGRST205 with status 204',
    envelope: {
      data: null,
      error: { code: 'PGRST205', message: 'table missing' },
      status: 204,
    },
  },
];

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

describe('validateReviewerPostgrestEnvelope (DOS/Rate#5125)', () => {
  it('accepts valid 2xx (excluding 204) and mock envelopes without status for array and object modes', () => {
    for (const status of [undefined, 200, 201, 206]) {
      const arrInput =
        status === undefined
          ? { data: [{ slug: 'rtings' }], error: null, count: 5 }
          : { data: [{ slug: 'rtings' }], error: null, count: 5, status };
      const arrRes = validateReviewerPostgrestEnvelope(arrInput, {
        expectData: 'array',
      });
      assert.equal(
        arrRes.ok,
        true,
        `array mode must accept status=${String(status)}`
      );
      if (arrRes.ok) {
        assert.equal(arrRes.data.length, 1);
        assert.equal(arrRes.count, 5);
        assert.equal(arrRes.status, status ?? null);
      }

      const objInput =
        status === undefined
          ? { data: { id: 'claim-1' }, error: null }
          : { data: { id: 'claim-1' }, error: null, status };
      const objRes = validateReviewerPostgrestEnvelope(objInput, {
        expectData: 'object',
      });
      assert.equal(
        objRes.ok,
        true,
        `object mode must accept status=${String(status)}`
      );
      if (objRes.ok) {
        assert.equal(objRes.data.id, 'claim-1');
        assert.equal(objRes.status, status ?? null);
      }
    }
  });

  it('rejects all invalid/non-2xx/204/0/-0/non-number statuses even when error is null', () => {
    const badStatuses: unknown[] = [
      -0,
      0,
      99,
      100,
      199,
      204,
      300,
      302,
      400,
      401,
      403,
      404,
      429,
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
      '200',
      '0',
      '429',
      true,
      {},
    ];
    for (const status of badStatuses) {
      const arrRes = validateReviewerPostgrestEnvelope(
        { data: [], error: null, status },
        { expectData: 'array' }
      );
      assert.equal(
        arrRes.ok,
        false,
        `array mode must reject status=${Object.is(status, -0) ? '-0' : String(status)}`
      );

      const objRes = validateReviewerPostgrestEnvelope(
        { data: { id: 'claim-1' }, error: null, status },
        { expectData: 'object' }
      );
      assert.equal(
        objRes.ok,
        false,
        `object mode must reject status=${Object.is(status, -0) ? '-0' : String(status)}`
      );
    }
  });

  it('rejects malformed envelopes, inherited props, throwing getters, bad counts, and wrong data shapes', () => {
    const inheritedEnvelope = Object.create({
      data: [],
      error: null,
      status: 200,
    });
    for (const badEnv of [
      null,
      undefined,
      'ok',
      42,
      [],
      {},
      { error: null, status: 200 },
      inheritedEnvelope,
      makeRevokedProxy(),
      makeThrowingGetterEnvelope('status'),
      makeThrowingGetterEnvelope('error'),
      makeThrowingGetterEnvelope('data'),
      makeThrowingGetterEnvelope('count'),
    ]) {
      const res = validateReviewerPostgrestEnvelope(badEnv, {
        expectData: 'array',
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.malformed, true);
      }
    }

    for (const badCount of [
      -0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '5',
      {},
    ]) {
      const res = validateReviewerPostgrestEnvelope(
        { data: [], error: null, status: 200, count: badCount },
        { expectData: 'array' }
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.malformed, true);
      }
    }

    // Wrong data shape for object mode (single insert)
    for (const badData of [
      null,
      undefined,
      [],
      'row',
      123,
      makeRevokedProxy(),
    ]) {
      const res = validateReviewerPostgrestEnvelope(
        { data: badData, error: null, status: 201 },
        { expectData: 'object' }
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.malformed, true);
      }
    }
  });
});

describe('listPublicReviewerSitemapRows fail-closed hardening (DOS/Rate#5125)', () => {
  it('throws RateDataUnavailableError on anomalous envelopes in both reviewer_profiles and expert_sources when failClosed is true', async () => {
    for (const tc of ANOMALOUS_READ_ENVELOPES) {
      const badProfilesClient = {
        from(table: string) {
          const b = {
            select: () => b,
            eq: () => b,
            order: () => b,
            range: async () =>
              table === 'reviewer_profiles'
                ? tc.envelope
                : { data: [], error: null, status: 200 },
          };
          return b;
        },
      };
      await assert.rejects(
        () =>
          listPublicReviewerSitemapRows(50, {
            client: badProfilesClient,
            throwOnRuntimeError: true,
          }),
        RateDataUnavailableError,
        `reviewer_profiles must fail closed on ${tc.label}`
      );

      const badSourcesClient = {
        from(table: string) {
          const b = {
            select: () => b,
            eq: () => b,
            order: () => b,
            range: async () =>
              table === 'expert_sources'
                ? tc.envelope
                : {
                    data: [
                      {
                        slug: 'minh-khoa',
                        created_at: '2026-11-01T00:00:00Z',
                      },
                    ],
                    error: null,
                    status: 200,
                  },
          };
          return b;
        },
      };
      await assert.rejects(
        () =>
          listPublicReviewerSitemapRows(50, {
            client: badSourcesClient,
            throwOnRuntimeError: true,
          }),
        RateDataUnavailableError,
        `expert_sources must fail closed on ${tc.label}`
      );
    }
  });

  it('stops cleanly without corrupting rows when failClosed is false and preserves PGRST205 fallback', async () => {
    const partialBuildClient = {
      from(table: string) {
        const b = {
          select: () => b,
          eq: () => b,
          order: () => b,
          range: async () =>
            table === 'reviewer_profiles'
              ? {
                  data: [
                    { slug: 'minh-khoa', created_at: '2026-11-01T00:00:00Z' },
                  ],
                  error: null,
                  status: 200,
                }
              : { data: [], error: null, status: 204 },
        };
        return b;
      },
    };
    const buildRows = await listPublicReviewerSitemapRows(50, {
      client: partialBuildClient,
      throwOnRuntimeError: false,
    });
    assert.deepEqual(buildRows, [
      { slug: 'minh-khoa', created_at: '2026-11-01T00:00:00Z' },
    ]);

    // Confirmed PGRST205 on reviewer_profiles still fails open to expert_sources even when failClosed is true
    const missingProfilesClient = {
      from(table: string) {
        const b = {
          select: () => b,
          eq: () => b,
          order: () => b,
          range: async () =>
            table === 'reviewer_profiles'
              ? {
                  data: null,
                  error: {
                    code: 'PGRST205',
                    message: 'Could not find the table rate.reviewer_profiles',
                  },
                  status: 404,
                }
              : { data: [{ slug: 'rtings' }], error: null, status: 200 },
        };
        return b;
      },
    };
    const fallbackRows = await listPublicReviewerSitemapRows(50, {
      client: missingProfilesClient,
      throwOnRuntimeError: true,
    });
    assert.deepEqual(fallbackRows, [{ slug: 'rtings', created_at: null }]);
  });
});

describe('getExpertClaimAvailabilityResult strict envelope and cache non-poisoning (DOS/Rate#5125)', () => {
  it('never returns or caches enabled: true on 204/429/0/-0/302/invalid-status/malformed probes and recovers on next probe', async () => {
    const savedFlag = process.env.RATE_EXPERT_CLAIM_ENABLED;
    try {
      for (const tc of ANOMALOUS_READ_ENVELOPES) {
        resetReviewerProfilesTestOverrides();
        resetPlacePhotosTestOverrides();
        process.env.RATE_EXPERT_CLAIM_ENABLED = '1';

        let callCount = 0;
        let failFirst = true;
        const stubAdminClient = {
          schema() {
            return {
              from() {
                return {
                  select() {
                    return {
                      async limit() {
                        callCount += 1;
                        if (failFirst) {
                          return tc.envelope;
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

        const first = await getExpertClaimAvailabilityResult();
        assert.deepEqual(
          first,
          { enabled: false, degraded: true },
          `probe must report degraded on ${tc.label}`
        );
        assert.equal(callCount, 1);

        // Next call after outage clears must hit DB immediately (no poisoned cache) and recover
        failFirst = false;
        const recovered = await getExpertClaimAvailabilityResult();
        assert.deepEqual(
          recovered,
          { enabled: true, degraded: false },
          `probe must recover after ${tc.label}`
        );
        assert.equal(callCount, 2);

        // Healthy result is cached
        const cached = await getExpertClaimAvailabilityResult();
        assert.deepEqual(cached, { enabled: true, degraded: false });
        assert.equal(callCount, 2);
      }
    } finally {
      if (savedFlag === undefined) {
        delete process.env.RATE_EXPERT_CLAIM_ENABLED;
      } else {
        process.env.RATE_EXPERT_CLAIM_ENABLED = savedFlag;
      }
    }
  });

  it('preserves deterministic non-outage caching on 401/403/404 with error and missing-schema codes', async () => {
    const savedFlag = process.env.RATE_EXPERT_CLAIM_ENABLED;
    try {
      for (const tc of [
        {
          label: '401 invalid key',
          status: 401,
          body: { message: 'Invalid API key' },
        },
        {
          label: '403 forbidden',
          status: 403,
          body: { message: 'Forbidden' },
        },
        {
          label: '404 PGRST205',
          status: 404,
          body: { code: 'PGRST205', message: 'table not found' },
        },
      ]) {
        resetReviewerProfilesTestOverrides();
        resetPlacePhotosTestOverrides();
        process.env.RATE_EXPERT_CLAIM_ENABLED = '1';

        let callCount = 0;
        const stubAdminClient = createClient(
          'https://stub-claim-nonoutage.supabase.test',
          'service-role-test-key',
          {
            global: {
              fetch: (async () => {
                callCount += 1;
                return new Response(JSON.stringify(tc.body), {
                  status: tc.status,
                  headers: { 'content-type': 'application/json' },
                });
              }) as typeof globalThis.fetch,
            },
          }
        );
        setPlacePhotosTestOverrides({
          adminClient: stubAdminClient as never,
        });

        const first = await getExpertClaimAvailabilityResult();
        assert.deepEqual(first, { enabled: false, degraded: false }, tc.label);
        assert.equal(callCount, 1);

        // Cached as non-outage disabled
        const second = await getExpertClaimAvailabilityResult();
        assert.deepEqual(second, { enabled: false, degraded: false }, tc.label);
        assert.equal(callCount, 1);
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

describe('getPublicReviewerProfile ISR fail-closed guards across all read helpers (DOS/Rate#5125)', () => {
  it('throws RateDataUnavailableError on anomalous envelopes in fetchPublicProfileRow', async () => {
    for (const tc of ANOMALOUS_READ_ENVELOPES) {
      const client = {
        from() {
          const b = {
            select: () => b,
            eq: () => b,
            limit: async () => tc.envelope,
          };
          return b;
        },
      };
      await assert.rejects(
        () => getPublicReviewerProfile('minh-khoa', { client }),
        RateDataUnavailableError,
        `fetchPublicProfileRow must throw on ${tc.label}`
      );
    }
  });

  it('throws RateDataUnavailableError on anomalous envelopes in fetchExpertSourceBySlug', async () => {
    for (const tc of ANOMALOUS_READ_ENVELOPES) {
      const client = {
        from(table: string) {
          const b = {
            select: () => b,
            eq: () => b,
            limit: async () =>
              table === 'reviewer_profiles'
                ? { data: [], error: null, status: 200 }
                : tc.envelope,
          };
          return b;
        },
      };
      await assert.rejects(
        () => getPublicReviewerProfile('rtings', { client }),
        RateDataUnavailableError,
        `fetchExpertSourceBySlug must throw on ${tc.label}`
      );
    }
  });

  it('throws RateDataUnavailableError on anomalous envelopes in fetchExpertSourceById', async () => {
    for (const tc of ANOMALOUS_READ_ENVELOPES) {
      const client = {
        from(table: string) {
          const b = {
            select: () => b,
            eq: () => b,
            limit: async () =>
              table === 'reviewer_profiles'
                ? {
                    data: [
                      makeMemberProfileRow({
                        slug: 'rtings',
                        profile_kind: 'verified_expert',
                        expert_source_id: 'src-rtings',
                      }),
                    ],
                    error: null,
                    status: 200,
                  }
                : tc.envelope,
          };
          return b;
        },
      };
      await assert.rejects(
        () => getPublicReviewerProfile('rtings', { client }),
        RateDataUnavailableError,
        `fetchExpertSourceById must throw on ${tc.label}`
      );
    }
  });

  it('throws RateDataUnavailableError on anomalous envelopes and malformed count in fetchExpertCitationsForSource', async () => {
    const citationCases = [
      ...ANOMALOUS_READ_ENVELOPES,
      {
        label: 'malformed NaN count on 200',
        envelope: { data: [], error: null, count: Number.NaN, status: 200 },
      },
      {
        label: 'malformed negative count on 200',
        envelope: { data: [], error: null, count: -1, status: 200 },
      },
    ];
    for (const tc of citationCases) {
      const client = {
        from(table: string) {
          const b = {
            select: () => b,
            eq: () => b,
            order: () => b,
            limit: async () => {
              if (table === 'reviewer_profiles') {
                return { data: [], error: null, status: 200 };
              }
              if (table === 'expert_sources') {
                return {
                  data: [makeExpertSourceRow()],
                  error: null,
                  status: 200,
                };
              }
              return tc.envelope;
            },
          };
          return b;
        },
      };
      await assert.rejects(
        () => getPublicReviewerProfile('rtings', { client }),
        RateDataUnavailableError,
        `fetchExpertCitationsForSource must throw on ${tc.label}`
      );
    }
  });

  it('throws RateDataUnavailableError when unlockedRes or defsRes has non-array data or anomalous envelope in fetchProfileAchievements', async () => {
    const healthyDef = {
      code: 'first_verified_review',
      title_en: 'First Verified Review',
      title_vi: 'First Verified Review',
      icon: 'shield-check',
      xp_reward: 100,
    };

    for (const tc of ANOMALOUS_READ_ENVELOPES) {
      // Anomalous unlockedRes while defsRes is healthy must throw (never cache falsely locked achievements)
      const badUnlockedClient = {
        from(table: string) {
          const b = {
            select: () => b,
            eq: () => b,
            limit: async () => {
              if (table === 'reviewer_profiles') {
                return {
                  data: [makeMemberProfileRow()],
                  error: null,
                  status: 200,
                };
              }
              if (table === 'profile_achievements') {
                return tc.envelope;
              }
              return { data: [healthyDef], error: null, status: 200 };
            },
          };
          return b;
        },
      };
      await assert.rejects(
        () =>
          getPublicReviewerProfile('minh-khoa', { client: badUnlockedClient }),
        RateDataUnavailableError,
        `fetchProfileAchievements unlockedRes must throw on ${tc.label}`
      );

      // Anomalous defsRes while unlockedRes is healthy must throw
      const badDefsClient = {
        from(table: string) {
          const b = {
            select: () => b,
            eq: () => b,
            limit: async () => {
              if (table === 'reviewer_profiles') {
                return {
                  data: [makeMemberProfileRow()],
                  error: null,
                  status: 200,
                };
              }
              if (table === 'profile_achievements') {
                return { data: [], error: null, status: 200 };
              }
              return tc.envelope;
            },
          };
          return b;
        },
      };
      await assert.rejects(
        () => getPublicReviewerProfile('minh-khoa', { client: badDefsClient }),
        RateDataUnavailableError,
        `fetchProfileAchievements defsRes must throw on ${tc.label}`
      );
    }

    // One missing-schema table + one real outage must still throw RateDataUnavailableError
    const mixedMissingAndOutageClient = {
      from(table: string) {
        const b = {
          select: () => b,
          eq: () => b,
          limit: async () => {
            if (table === 'reviewer_profiles') {
              return {
                data: [makeMemberProfileRow()],
                error: null,
                status: 200,
              };
            }
            if (table === 'profile_achievements') {
              return {
                data: null,
                error: { code: 'PGRST205', message: 'table missing' },
                status: 404,
              };
            }
            return { data: [], error: null, status: 204 };
          },
        };
        return b;
      },
    };
    await assert.rejects(
      () =>
        getPublicReviewerProfile('minh-khoa', {
          client: mixedMissingAndOutageClient,
        }),
      RateDataUnavailableError
    );

    // Genuine missing achievements schema fails open to []
    const missingAchClient = {
      from(table: string) {
        const b = {
          select: () => b,
          eq: () => b,
          limit: async () => {
            if (table === 'reviewer_profiles') {
              return {
                data: [makeMemberProfileRow()],
                error: null,
                status: 200,
              };
            }
            return {
              data: null,
              error: { code: 'PGRST205', message: 'table missing' },
              status: 404,
            };
          },
        };
        return b;
      },
    };
    const profile = await getPublicReviewerProfile('minh-khoa', {
      client: missingAchClient,
    });
    assert.ok(profile);
    assert.deepEqual(profile.achievements, []);
  });
});

describe('initiateExpertClaim and POST /api/v1/rate/reviewers/[slug]/claim hardening (DOS/Rate#5125)', () => {
  it('returns 503 SERVICE_UNAVAILABLE (never 500 or 404) on profile-lookup outage and preserves private no-store + rate-limit headers', async () => {
    for (const tc of [
      {
        label: 'profile 503',
        envelope: { data: null, error: null, status: 503 },
      },
      {
        label: 'profile 204',
        envelope: { data: [], error: null, status: 204 },
      },
      {
        label: 'profile 429',
        envelope: { data: [], error: null, status: 429 },
      },
      { label: 'profile 0', envelope: { data: [], error: null, status: 0 } },
      {
        label: 'profile data:null',
        envelope: { data: null, error: null, status: 200 },
      },
    ]) {
      resetReviewerProfilesRateLimitersForTests();
      const outagePublicClient = {
        from() {
          const b = {
            select: () => b,
            eq: () => b,
            limit: async () => tc.envelope,
          };
          return b;
        },
      };

      const directRes = await initiateExpertClaim(
        { userId: USER_ID },
        'rtings',
        { method: 'email_domain', contactEmail: 'editor@rtings.com' },
        {
          publicClient: outagePublicClient,
          adminClient: null,
          flagEnabled: true,
        }
      );
      assert.equal(directRes.ok, false, tc.label);
      assert.equal(directRes.status, 503, tc.label);
      assert.equal(directRes.code, 'SERVICE_UNAVAILABLE', tc.label);

      setReviewerProfilesTestOverrides({
        authenticate: async () => makeAuthSuccess(),
        publicClient: outagePublicClient,
        adminClient: null,
        claimEnabled: true,
      });
      const routeRes = await postExpertClaim(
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
      assert.equal(routeRes.status, 503, `route ${tc.label}`);
      assertPrivateNoStoreAndRateLimitHeaders(routeRes, `route ${tc.label}`);
      const json = (await routeRes.json()) as {
        ok: boolean;
        code: string;
        error: string;
      };
      assert.equal(json.ok, false);
      assert.equal(json.code, 'SERVICE_UNAVAILABLE');
      assert.ok(typeof json.error === 'string' && json.error.length > 0);
    }
  });

  it('returns 503 SERVICE_UNAVAILABLE on insert outages, network throws, and missing/invalid id rows (never fabricates claim-<slug> with 200)', async () => {
    const publicClient = makeHealthyExpertPublicClient();

    const insertOutageCases: ReadonlyArray<{
      readonly label: string;
      readonly run: () => Promise<unknown>;
    }> = [
      {
        label: 'insert 204',
        run: async () => ({ data: null, error: null, status: 204 }),
      },
      {
        label: 'insert 204 with obj',
        run: async () => ({
          data: { id: 'claim-1' },
          error: null,
          status: 204,
        }),
      },
      {
        label: 'insert 429',
        run: async () => ({ data: null, error: null, status: 429 }),
      },
      {
        label: 'insert 503',
        run: async () => ({ data: null, error: null, status: 503 }),
      },
      {
        label: 'insert 502 with msg',
        run: async () => ({
          data: null,
          error: { message: 'Bad Gateway' },
          status: 502,
        }),
      },
      {
        label: 'insert 500 error-less',
        run: async () => ({ data: null, error: null, status: 500 }),
      },
      {
        label: 'insert 500 PGRST002',
        run: async () => ({
          data: null,
          error: { code: 'PGRST002', message: 'schema cache retry' },
          status: 500,
        }),
      },
      {
        label: 'insert 500 57014 timeout',
        run: async () => ({
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 500,
        }),
      },
      {
        label: 'insert 0 error-less',
        run: async () => ({ data: null, error: null, status: 0 }),
      },
      {
        label: 'insert 0 spoofed PGRST205',
        run: async () => ({
          data: null,
          error: { code: 'PGRST205' },
          status: 0,
        }),
      },
      {
        label: 'insert -0 status',
        run: async () => ({ data: { id: 'claim-1' }, error: null, status: -0 }),
      },
      {
        label: 'insert 302 redirect',
        run: async () => ({
          data: { id: 'claim-1' },
          error: null,
          status: 302,
        }),
      },
      {
        label: 'insert error-less 401',
        run: async () => ({
          data: { id: 'claim-1' },
          error: null,
          status: 401,
        }),
      },
      {
        label: 'insert error-less 403',
        run: async () => ({
          data: { id: 'claim-1' },
          error: null,
          status: 403,
        }),
      },
      {
        label: 'insert invalid string status',
        run: async () => ({
          data: { id: 'claim-1' },
          error: null,
          status: '201',
        }),
      },
      {
        label: 'insert invalid NaN status',
        run: async () => ({
          data: { id: 'claim-1' },
          error: null,
          status: Number.NaN,
        }),
      },
      { label: 'insert null envelope', run: async () => null },
      {
        label: 'insert revoked proxy envelope',
        run: async () => makeRevokedProxy(),
      },
      {
        label: 'insert data: null on 201',
        run: async () => ({ data: null, error: null, status: 201 }),
      },
      {
        label: 'insert data: array on 201',
        run: async () => ({
          data: [{ id: 'claim-1' }],
          error: null,
          status: 201,
        }),
      },
      {
        label: 'insert empty object {} (no id)',
        run: async () => ({ data: {}, error: null, status: 201 }),
      },
      {
        label: 'insert empty string id',
        run: async () => ({ data: { id: '' }, error: null, status: 201 }),
      },
      {
        label: 'insert whitespace id',
        run: async () => ({ data: { id: '   ' }, error: null, status: 201 }),
      },
      {
        label: 'insert non-string id',
        run: async () => ({ data: { id: 12345 }, error: null, status: 201 }),
      },
      {
        label: 'insert throwing id getter',
        run: async () => ({
          data: Object.defineProperty({}, 'id', {
            enumerable: true,
            get() {
              throw new Error('hostile id getter');
            },
          }),
          error: null,
          status: 201,
        }),
      },
      {
        label: 'insert network throw',
        run: async () => {
          throw new TypeError('fetch failed');
        },
      },
    ];

    for (const tc of insertOutageCases) {
      resetReviewerProfilesRateLimitersForTests();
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

      const directRes = await initiateExpertClaim(
        { userId: USER_ID },
        'rtings',
        { method: 'email_domain', contactEmail: 'editor@rtings.com' },
        { publicClient, adminClient, flagEnabled: true }
      );
      assert.equal(directRes.ok, false, tc.label);
      assert.equal(directRes.status, 503, tc.label);
      assert.equal(directRes.code, 'SERVICE_UNAVAILABLE', tc.label);
      assert.equal(directRes.claim, undefined, tc.label);

      setReviewerProfilesTestOverrides({
        authenticate: async () => makeAuthSuccess(),
        publicClient,
        adminClient,
        claimEnabled: true,
      });
      const routeRes = await postExpertClaim(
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
      assert.equal(routeRes.status, 503, `route ${tc.label}`);
      assertPrivateNoStoreAndRateLimitHeaders(routeRes, `route ${tc.label}`);
      const json = (await routeRes.json()) as {
        ok: boolean;
        code: string;
        claim?: unknown;
      };
      assert.equal(json.ok, false);
      assert.equal(json.code, 'SERVICE_UNAVAILABLE');
      assert.equal(json.claim, undefined);
      assert.equal(
        JSON.stringify(json).includes('claim-rtings'),
        false,
        `${tc.label}: must never fabricate claim-rtings`
      );
    }
  });

  it('preserves 503 CLAIM_SCHEMA_PENDING on PGRST205/42P01/42501, 500 CLAIM_INSERT_FAILED on constraint errors, and 200 on valid 201 insert', async () => {
    const publicClient = makeHealthyExpertPublicClient();

    for (const tc of [
      {
        label: 'PGRST205',
        res: {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 404,
        },
        expectedStatus: 503,
        expectedCode: 'CLAIM_SCHEMA_PENDING',
      },
      {
        label: '42P01',
        res: {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 404,
        },
        expectedStatus: 503,
        expectedCode: 'CLAIM_SCHEMA_PENDING',
      },
      {
        label: '42501 on 403',
        res: {
          data: null,
          error: { code: '42501', message: 'permission denied' },
          status: 403,
        },
        expectedStatus: 503,
        expectedCode: 'CLAIM_SCHEMA_PENDING',
      },
      {
        label: '23505 duplicate',
        res: {
          data: null,
          error: { code: '23505', message: 'duplicate key value' },
          status: 409,
        },
        expectedStatus: 500,
        expectedCode: 'CLAIM_INSERT_FAILED',
      },
    ]) {
      const adminClient = {
        from() {
          return {
            insert() {
              return {
                select() {
                  return {
                    single: async () => tc.res,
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
      assert.equal(res.status, tc.expectedStatus, tc.label);
      assert.equal(res.code, tc.expectedCode, tc.label);
    }

    // Valid HTTP 201 insert with persisted row id succeeds with 200 CLAIM_SUBMITTED
    const okAdminClient = {
      from() {
        return {
          insert() {
            return {
              select() {
                return {
                  single: async () => ({
                    data: {
                      id: 'claim-real-uuid-1',
                      created_at: '2026-12-26T10:00:00.000Z',
                    },
                    error: null,
                    status: 201,
                  }),
                };
              },
            };
          },
        };
      },
    };
    setReviewerProfilesTestOverrides({
      authenticate: async () => makeAuthSuccess(),
      publicClient,
      adminClient: okAdminClient,
      claimEnabled: true,
    });
    const okRouteRes = await postExpertClaim(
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
    assert.equal(okRouteRes.status, 200);
    assertPrivateNoStoreAndRateLimitHeaders(okRouteRes, 'route valid 201');
    const okJson = (await okRouteRes.json()) as {
      ok: boolean;
      code: string;
      claim?: { id: string; createdAt: string };
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.code, 'CLAIM_SUBMITTED');
    assert.equal(okJson.claim?.id, 'claim-real-uuid-1');
    assert.equal(okJson.claim?.createdAt, '2026-12-26T10:00:00.000Z');
  });

  it('route catch-all maps thrown RateDataUnavailableError to 503 SERVICE_UNAVAILABLE with private no-store headers', async () => {
    setReviewerProfilesTestOverrides({
      authenticate: async () => {
        throw new RateDataUnavailableError('simulated upstream outage', null);
      },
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
    assert.equal(res.status, 503);
    const cacheControl = (res.headers.get('cache-control') ?? '')
      .toLowerCase()
      .split(',')
      .map((part) => part.trim());
    assert.ok(
      cacheControl.includes('private') && cacheControl.includes('no-store')
    );
    assert.ok(res.headers.get('ratelimit-limit'));
    const json = (await res.json()) as { ok: boolean; code: string };
    assert.equal(json.ok, false);
    assert.equal(json.code, 'SERVICE_UNAVAILABLE');
  });
});
