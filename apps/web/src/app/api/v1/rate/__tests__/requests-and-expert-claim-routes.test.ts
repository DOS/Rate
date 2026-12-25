import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@supabase/supabase-js';
import {
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
  type ReviewRequestsSchemaClient,
} from '@/server/rate/review-requests';
import {
  resetReviewerProfilesRateLimitersForTests,
  resetReviewerProfilesTestOverrides,
  setReviewerProfilesTestOverrides,
} from '@/server/rate/reviewer-profiles';
import type {
  AuthenticatedRateRequest,
  RejectedRateRequest,
} from '@/server/rate/request-auth';
import {
  OPTIONS as optionsMyWatches,
  POST as postMyWatches,
} from '../requests/my-watches/route';
import {
  GET as getReviewRequests,
  OPTIONS as optionsReviewRequest,
  POST as postReviewRequest,
} from '../requests/route';
import { GET as getMarkdown } from '../markdown/route';
import {
  OPTIONS as optionsWatchRequest,
  POST as postWatchRequest,
} from '../requests/[id]/watch/route';
import {
  OPTIONS as optionsExpertClaim,
  POST as postExpertClaim,
} from '../reviewers/[slug]/claim/route';

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

function makeForbiddenRateClient(): AuthenticatedRateRequest['rateClient'] {
  return {
    from(table: string) {
      throw new Error(
        `Authenticated caller.rateClient must never be queried for writes (attempted table=${table})`
      );
    },
  } as unknown as AuthenticatedRateRequest['rateClient'];
}

function makeFakeUser(
  userId: string,
  email: string,
  fullName?: string,
  options?: { isAnonymous?: boolean }
): User {
  return {
    id: userId,
    email,
    app_metadata: {},
    user_metadata: fullName ? { full_name: fullName } : {},
    aud: 'authenticated',
    is_anonymous: options?.isAnonymous === true,
    created_at: '2026-12-01T00:00:00.000Z',
  } as User;
}

function makeAuthSuccess(
  userId: string,
  email: string,
  fullName?: string,
  options?: { isAnonymous?: boolean }
): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email,
    user: makeFakeUser(userId, email, fullName, options),
    rateClient: makeForbiddenRateClient(),
  };
}

function makeAuthReject(headers?: Record<string, string>): RejectedRateRequest {
  return {
    ok: false,
    response: NextResponse.json(
      { ok: false, error: 'Sign in to continue.' },
      {
        status: 401,
        headers: headers ?? { 'Cache-Control': 'private, no-store' },
      }
    ),
  };
}

function assertPrivateNoStore(res: Response, label: string) {
  const header = res.headers.get('cache-control') ?? '';
  const directives = header
    .toLowerCase()
    .split(',')
    .map((p) => p.trim());
  assert.ok(
    directives.includes('no-store') && directives.includes('private'),
    `${label}: expected private, no-store Cache-Control, got "${header}"`
  );
}

interface InMemoryReviewRequestsDb {
  profiles: Array<Record<string, unknown>>;
  bindings: Array<Record<string, unknown>>;
  requests: Array<Record<string, unknown>>;
  watchers: Array<{ request_id: string; profile_id: string }>;
}

function makeReviewRequestsAdminClient(
  db: InMemoryReviewRequestsDb
): ReviewRequestsSchemaClient {
  return {
    from(table: string) {
      let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
      let selectOptions: { count?: string; head?: boolean } | undefined;
      let payload: Record<string, unknown> | null = null;
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];

      const getCollection = (): Array<Record<string, unknown>> => {
        if (table === 'reviewer_profiles') return db.profiles;
        if (table === 'reviewer_profile_bindings') return db.bindings;
        if (table === 'review_requests') return db.requests;
        if (table === 'review_request_watchers') {
          return db.watchers as unknown as Array<Record<string, unknown>>;
        }
        throw new Error(`Unexpected table: ${table}`);
      };

      const execute = async (expectSingle?: 'single' | 'maybeSingle') => {
        const rows = getCollection();

        if (mode === 'select') {
          const matched = rows.filter((row) => filters.every((f) => f(row)));
          if (selectOptions?.head) {
            return { data: null, error: null, count: matched.length };
          }
          if (expectSingle === 'single') {
            if (matched.length !== 1) {
              return {
                data: null,
                error: { code: 'PGRST116', message: 'Row not found' },
              };
            }
            return { data: { ...matched[0] }, error: null };
          }
          if (expectSingle === 'maybeSingle') {
            return { data: matched[0] ? { ...matched[0] } : null, error: null };
          }
          return { data: matched.map((r) => ({ ...r })), error: null };
        }

        if (mode === 'insert') {
          const item = { ...(payload ?? {}) };
          if (table === 'reviewer_profiles') {
            const exists = db.profiles.some((p) => p.slug === item.slug);
            if (exists) {
              return {
                data: null,
                error: { code: '23505', message: 'duplicate slug' },
              };
            }
            const inserted = {
              id: randomUUID(),
              rank_tier: 'bronze',
              level: 1,
              identity_level: 0,
              ...item,
            };
            db.profiles.push(inserted);
            return { data: { ...inserted }, error: null };
          }
          if (table === 'reviewer_profile_bindings') {
            const exists = db.bindings.some((b) => b.user_id === item.user_id);
            if (exists) {
              return {
                data: null,
                error: { code: '23505', message: 'duplicate user_id' },
              };
            }
            db.bindings.push(item);
            return { data: { ...item }, error: null };
          }
          if (table === 'review_requests') {
            const inserted = {
              id: randomUUID(),
              watcher_count: 1,
              status: 'open',
              fulfilled_review_id: null,
              created_at: '2026-12-12T08:00:00.000Z',
              ...item,
            };
            db.requests.push(inserted);
            return { data: { ...inserted }, error: null };
          }
          if (table === 'review_request_watchers') {
            const dup = db.watchers.some(
              (w) =>
                w.request_id === item.request_id &&
                w.profile_id === item.profile_id
            );
            if (dup) {
              return {
                data: null,
                error: { code: '23505', message: 'duplicate watcher' },
              };
            }
            db.watchers.push({
              request_id: String(item.request_id),
              profile_id: String(item.profile_id),
            });
            return { data: { ...item }, error: null };
          }
        }

        if (mode === 'update') {
          const matched = rows.filter((row) => filters.every((f) => f(row)));
          for (const row of matched) {
            Object.assign(row, payload ?? {});
          }
          return { data: matched, error: null };
        }

        if (mode === 'delete') {
          const remaining = rows.filter((row) => !filters.every((f) => f(row)));
          rows.splice(0, rows.length, ...remaining);
          return { data: null, error: null };
        }

        return { data: null, error: null };
      };

      const builder: Record<string, unknown> = {
        select(_cols: string, opts?: { count?: string; head?: boolean }) {
          if (mode !== 'insert' && mode !== 'update') {
            mode = 'select';
          }
          selectOptions = opts;
          return builder;
        },
        insert(values: Record<string, unknown>) {
          mode = 'insert';
          payload = values;
          return builder;
        },
        update(values: Record<string, unknown>) {
          mode = 'update';
          payload = values;
          return builder;
        },
        delete() {
          mode = 'delete';
          return builder;
        },
        eq(col: string, val: unknown) {
          filters.push((row) => row[col] === val);
          return builder;
        },
        gt(col: string, val: unknown) {
          filters.push((row) => Number(row[col]) > Number(val));
          return builder;
        },
        in(col: string, vals: readonly unknown[]) {
          filters.push((row) => vals.includes(row[col]));
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          return builder;
        },
        single() {
          return execute('single');
        },
        maybeSingle() {
          return execute('maybeSingle');
        },
        then(
          onfulfilled?: (v: unknown) => unknown,
          onrejected?: (e: unknown) => unknown
        ) {
          return execute().then(onfulfilled, onrejected);
        },
      };

      return builder as unknown as ReturnType<
        ReviewRequestsSchemaClient['from']
      >;
    },
  };
}

function makeExpertClaimAdminClient(options: { tableMissing: boolean }) {
  const from = (table: string) => {
    const query: Record<string, unknown> = {
      select() {
        return query;
      },
      insert() {
        return query;
      },
      eq() {
        return query;
      },
      in() {
        return query;
      },
      order() {
        return query;
      },
      limit() {
        return query;
      },
      async maybeSingle() {
        if (table === 'reviewer_profiles') {
          return { data: null, error: null };
        }
        if (table === 'expert_sources') {
          return {
            data: {
              id: 'src-rtings',
              slug: 'rtings',
              name: 'RTINGS.com',
              domain: 'rtings.com',
              source_kind: 'lab_benchmark',
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
      async single() {
        if (table === 'expert_claim_requests') {
          if (options.tableMissing) {
            return {
              data: null,
              error: {
                code: 'PGRST205',
                message: 'Could not find table rate.expert_claim_requests',
              },
            };
          }
          return {
            data: { id: 'claim-1', status: 'pending' },
            error: null,
          };
        }
        return { data: null, error: null };
      },
      then(
        onfulfilled?: (v: unknown) => unknown,
        onrejected?: (e: unknown) => unknown
      ) {
        if (table === 'expert_sources') {
          return Promise.resolve({
            data: [
              {
                id: 'src-rtings',
                slug: 'rtings',
                name: 'RTINGS.com',
                domain: 'rtings.com',
                source_kind: 'lab_benchmark',
              },
            ],
            error: null,
          }).then(onfulfilled, onrejected);
        }
        return Promise.resolve({ data: [], error: null, count: 0 }).then(
          onfulfilled,
          onrejected
        );
      },
    };
    return query;
  };
  return { from };
}

beforeEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
  resetReviewerProfilesTestOverrides();
  resetReviewerProfilesRateLimitersForTests();
});

afterEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
  resetReviewerProfilesTestOverrides();
  resetReviewerProfilesRateLimitersForTests();
});

describe('GET /api/v1/rate/requests', () => {
  it('emits public CDN Cache-Control on healthy 200 reads and preserves CORS/RateLimit headers', async () => {
    const db: InMemoryReviewRequestsDb = {
      profiles: [
        {
          id: 'prof-1',
          slug: 'minh-anh-1111',
          display_name: 'Minh Anh',
          rank_tier: 'silver',
          level: 3,
          identity_level: 1,
        },
      ],
      bindings: [],
      requests: [
        {
          id: REQUEST_ID,
          requester_profile_id: 'prof-1',
          item_id: null,
          requested_title: 'Sony WH-1000XM6',
          source_url: null,
          category_slug: 'headphones',
          question_note: 'How is ANC on flights?',
          bounty_rate: 0,
          watcher_count: 5,
          status: 'open',
          fulfilled_review_id: null,
          created_at: '2026-12-14T08:00:00.000Z',
        },
      ],
      watchers: [],
    };
    setReviewRequestsTestOverrides({
      readClient: makeReviewRequestsAdminClient(db),
    });

    const res = await getReviewRequests(
      new NextRequest('https://rate.vn/api/v1/rate/requests?sort=hot&limit=10')
    );
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('cache-control'),
      'public, s-maxage=30, stale-while-revalidate=60'
    );
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('ratelimit-limit'), '120');
    const json = (await res.json()) as {
      ok: boolean;
      schema_ready: boolean;
      total_open_count: number;
      requests: Array<{ id: string }>;
    };
    assert.equal(json.ok, true);
    assert.equal(json.schema_ready, true);
    assert.equal(json.total_open_count, 1);
    assert.equal(json.requests.length, 1);
    assert.equal(json.requests[0]?.id, REQUEST_ID);
  });

  it('emits Cache-Control: no-store when degraded (schemaReady: false) on null client or DB error', async () => {
    setReviewRequestsTestOverrides({ readClient: null });
    const nullClientRes = await getReviewRequests(
      new NextRequest('https://rate.vn/api/v1/rate/requests')
    );
    assert.equal(nullClientRes.status, 200);
    assert.equal(nullClientRes.headers.get('cache-control'), 'no-store');
    assert.equal(nullClientRes.headers.get('access-control-allow-origin'), '*');
    const nullClientJson = (await nullClientRes.json()) as {
      ok: boolean;
      schema_ready: boolean;
    };
    assert.equal(nullClientJson.ok, true);
    assert.equal(nullClientJson.schema_ready, false);

    const errorReadClient: ReviewRequestsSchemaClient = {
      from() {
        const builder: Record<string, unknown> = {
          select() {
            return builder;
          },
          eq() {
            return builder;
          },
          gt() {
            return builder;
          },
          in() {
            return builder;
          },
          order() {
            return builder;
          },
          limit() {
            return builder;
          },
          maybeSingle: async () => ({
            data: null,
            error: { code: '42P01', message: 'relation does not exist' },
          }),
          single: async () => ({
            data: null,
            error: { code: '42P01', message: 'relation does not exist' },
          }),
          then(onFulfilled?: (v: unknown) => unknown) {
            return Promise.resolve({
              data: null,
              error: { code: '42P01', message: 'relation does not exist' },
            }).then(onFulfilled);
          },
        };
        return builder as unknown as ReturnType<
          ReviewRequestsSchemaClient['from']
        >;
      },
    };
    setReviewRequestsTestOverrides({ readClient: errorReadClient });

    const dbErrRes = await getReviewRequests(
      new NextRequest('https://rate.vn/api/v1/rate/requests?sort=newest')
    );
    assert.equal(dbErrRes.status, 200);
    assert.equal(dbErrRes.headers.get('cache-control'), 'no-store');
    const dbErrJson = (await dbErrRes.json()) as {
      ok: boolean;
      schema_ready: boolean;
    };
    assert.equal(dbErrJson.ok, true);
    assert.equal(dbErrJson.schema_ready, false);
  });

  it('returns 500 with Cache-Control: no-store and no internal detail leakage when GET throws', async () => {
    const brokenReq = {
      url: 'not-a-valid-url',
      headers: new Headers(),
    } as unknown as NextRequest;

    const res = await getReviewRequests(brokenReq);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const json = (await res.json()) as { ok: boolean; error: string };
    assert.equal(json.ok, false);
    assert.equal(json.error, 'Failed to load review requests');
  });
});

/**
 * Healthy `review_requests` rows with one failing auxiliary read, which is what
 * makes `listReviewRequests` return `schemaReady: true, degraded: true`.
 */
function makePartialReadClient(
  failing: 'none' | 'profiles' | 'openCount'
): ReviewRequestsSchemaClient {
  const healthy = makeReviewRequestsAdminClient({
    profiles: [],
    bindings: [],
    requests: [
      {
        id: REQUEST_ID,
        requester_profile_id: null,
        requested_title: 'Sony WH-1000XM6',
        category_slug: 'headphones',
        watcher_count: 5,
        status: 'open',
        created_at: '2026-12-14T08:00:00.000Z',
      },
    ],
    watchers: [],
  });
  const failed = {
    data: null,
    error: { code: '57014', message: 'canceling statement due to timeout' },
    count: null,
  };
  const failingBuilder: Record<string, unknown> = {
    select: () => failingBuilder,
    eq: () => failingBuilder,
    in: () => failingBuilder,
    order: () => failingBuilder,
    limit: () => failingBuilder,
    then: (onFulfilled?: (v: unknown) => unknown) =>
      Promise.resolve(failed).then(onFulfilled),
  };
  return {
    from(table: string) {
      const builder = healthy.from(table);
      if (failing === 'profiles' && table === 'reviewer_profiles') {
        return failingBuilder as unknown as typeof builder;
      }
      if (failing === 'openCount' && table === 'review_requests') {
        const target = builder as unknown as {
          select: (cols: string, opts?: { head?: boolean }) => unknown;
        };
        const select = target.select;
        target.select = (cols, opts) =>
          opts?.head ? failingBuilder : select(cols, opts);
      }
      return builder;
    },
  };
}

describe('Partial review request reads (schemaReady: true, degraded: true)', () => {
  const routes = [
    {
      name: 'GET /api/v1/rate/requests',
      load: () =>
        getReviewRequests(
          new NextRequest('https://rate.vn/api/v1/rate/requests?sort=hot')
        ),
      healthyCacheControl: 'public, s-maxage=30, stale-while-revalidate=60',
    },
    {
      name: 'GET /api/v1/rate/markdown?path=/requests',
      load: () =>
        getMarkdown(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/requests&locale=en'
          )
        ),
      healthyCacheControl: 'public, s-maxage=300, stale-while-revalidate=3600',
    },
  ];

  for (const route of routes) {
    for (const failing of ['profiles', 'openCount'] as const) {
      it(`${route.name} is no-store but still serves rows when the ${failing} read fails`, async () => {
        setReviewRequestsTestOverrides({
          readClient: makePartialReadClient(failing),
        });
        const res = await route.load();
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.match(await res.text(), /Sony WH-1000XM6/);
      });
    }

    it(`${route.name} keeps public caching when every read succeeds`, async () => {
      setReviewRequestsTestOverrides({
        readClient: makePartialReadClient('none'),
      });
      const res = await route.load();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), route.healthyCacheControl);
      assert.match(await res.text(), /Sony WH-1000XM6/);
    });

    it(`${route.name} is no-store when the schema is not ready`, async () => {
      setReviewRequestsTestOverrides({ readClient: null });
      const res = await route.load();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    });
  }
});

describe('POST /api/v1/rate/requests', () => {
  it('OPTIONS advertises GET, POST, OPTIONS in Access-Control-Allow-Methods and omits Cache-Control', () => {
    const res = optionsReviewRequest();
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('cache-control'), null);
    assert.equal(
      res.headers.get('access-control-allow-methods'),
      'GET, POST, OPTIONS'
    );
  });

  it('returns 401 with private, no-store when unauthenticated', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async (_req, _action, headers) => makeAuthReject(headers),
      adminClient: null,
    });

    const res = await postReviewRequest(
      new NextRequest('http://localhost/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requested_title: 'Breville Barista Express' }),
      })
    );
    assert.equal(res.status, 401);
    assertPrivateNoStore(res, 'requests POST 401');
  });

  it('fails closed with 503 WRITE_UNAVAILABLE when admin client is not configured', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthSuccess(USER_A, 'linh@example.com'),
      adminClient: null,
    });

    const res = await postReviewRequest(
      new NextRequest('http://localhost/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requested_title: 'Breville Barista Express' }),
      })
    );
    assert.equal(res.status, 503);
    assertPrivateNoStore(res, 'requests POST 503');
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'WRITE_UNAVAILABLE');
  });

  it('creates review requests via admin client, enforces 10/10m per-user rate limit with Retry-After, and isolates other users', async () => {
    const db: InMemoryReviewRequestsDb = {
      profiles: [],
      bindings: [],
      requests: [],
      watchers: [],
    };
    let activeUser = USER_A;

    setReviewRequestsTestOverrides({
      authenticate: async () =>
        makeAuthSuccess(
          activeUser,
          activeUser === USER_A ? 'linh@example.com' : 'khanh@example.com',
          activeUser === USER_A ? 'Linh Pham' : 'Khanh Tran'
        ),
      adminClient: makeReviewRequestsAdminClient(db),
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= 10; i += 1) {
        const res = await postReviewRequest(
          new NextRequest('http://localhost/api/v1/rate/requests', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requested_title: `Review request item ${i}`,
            }),
          })
        );
        assert.equal(res.status, 201, `request #${i} should succeed`);
        assertPrivateNoStore(res, `requests POST 201 #${i}`);
        const createdJson = (await res.json()) as {
          ok: boolean;
          watching: boolean;
        };
        assert.equal(createdJson.ok, true);
        assert.equal(createdJson.watching, true);
      }
      assert.equal(db.profiles.length, 1);
      assert.equal(db.bindings.length, 1);
      assert.equal(db.requests.length, 10);
      assert.equal(db.watchers.length, 10);

      // 11th request from USER_A must return 429 + Retry-After
      const throttled = await postReviewRequest(
        new NextRequest('http://localhost/api/v1/rate/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requested_title: 'One too many requests' }),
        })
      );
      assert.equal(throttled.status, 429);
      assertPrivateNoStore(throttled, 'requests POST 429');
      assert.equal(
        throttled.headers.get('retry-after'),
        '600',
        '429 must include Retry-After: 600 matching the 10-minute window'
      );
      const throttledBody = (await throttled.json()) as {
        ok?: boolean;
        code?: string;
      };
      assert.equal(throttledBody.ok, false);
      assert.equal(throttledBody.code, 'RATE_LIMIT_EXCEEDED');
    } finally {
      Date.now = originalNow;
    }

    // USER_B has an independent quota bucket, ignores spoofed profile/status, and rejects unbacked bounty
    activeUser = USER_B;
    const bountyRejected = await postReviewRequest(
      new NextRequest('http://localhost/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requested_title: 'Fake bounty request',
          bounty_rate: 100,
        }),
      })
    );
    assert.equal(bountyRejected.status, 400);
    const bountyBody = (await bountyRejected.json()) as { code?: string };
    assert.equal(bountyBody.code, 'BOUNTY_NOT_ENABLED');

    const otherUserRes = await postReviewRequest(
      new NextRequest('http://localhost/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requested_title: 'User B review request',
          requester_profile_id: '00000000-0000-4000-8000-999999999999',
          user_id: USER_A,
          status: 'fulfilled',
        }),
      })
    );
    assert.equal(otherUserRes.status, 201);
    const otherUserJson = (await otherUserRes.json()) as {
      request: { requester_profile_id: string; status: string };
    };
    assert.notEqual(
      otherUserJson.request.requester_profile_id,
      '00000000-0000-4000-8000-999999999999'
    );
    assert.equal(otherUserJson.request.status, 'open');
    assert.equal(db.profiles.length, 2);
  });
});

describe('POST /api/v1/rate/requests/[id]/watch', () => {
  it('OPTIONS advertises POST, OPTIONS with private, no-store', () => {
    const res = optionsWatchRequest();
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get('access-control-allow-methods'),
      'POST, OPTIONS'
    );
    assertPrivateNoStore(res, 'watch OPTIONS');
  });

  it('returns 401 when unauthenticated and 503 WRITE_UNAVAILABLE when admin client is null', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async (_req, _action, headers) => makeAuthReject(headers),
      adminClient: null,
    });
    const unauth = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        { method: 'POST' }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(unauth.status, 401);
    assertPrivateNoStore(unauth, 'watch POST 401');

    setReviewRequestsTestOverrides({
      authenticate: async () =>
        makeAuthSuccess(USER_A, 'watcher-a@example.com'),
      adminClient: null,
    });
    const unconfigured = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        { method: 'POST' }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(unconfigured.status, 503);
    assertPrivateNoStore(unconfigured, 'watch POST 503');
    const unconfiguredBody = (await unconfigured.json()) as { code?: string };
    assert.equal(unconfiguredBody.code, 'WRITE_UNAVAILABLE');
  });

  it('returns 400 with private, no-store for invalid UUID', async () => {
    const res = await postWatchRequest(
      new NextRequest(
        'http://localhost/api/v1/rate/requests/not-a-uuid/watch',
        {
          method: 'POST',
        }
      ),
      { params: Promise.resolve({ id: 'not-a-uuid' }) }
    );
    assert.equal(res.status, 400);
    assertPrivateNoStore(res, 'watch POST 400');
  });

  it('toggles watch state via admin client, updates watcher_count, enforces 30/min rate limit with Retry-After, and isolates other users', async () => {
    const db: InMemoryReviewRequestsDb = {
      profiles: [
        {
          id: 'prof-owner',
          slug: 'owner-11111111',
          display_name: 'Owner',
          rank_tier: 'bronze',
          level: 1,
          identity_level: 0,
        },
      ],
      bindings: [
        {
          profile_id: 'prof-owner',
          user_id: '00000000-0000-4000-8000-000000000001',
        },
      ],
      requests: [
        {
          id: REQUEST_ID,
          requester_profile_id: 'prof-owner',
          requested_title: 'Breville Barista Express',
          watcher_count: 1,
          status: 'open',
        },
      ],
      watchers: [{ request_id: REQUEST_ID, profile_id: 'prof-owner' }],
    };
    let activeUser = USER_A;

    setReviewRequestsTestOverrides({
      authenticate: async () =>
        makeAuthSuccess(
          activeUser,
          activeUser === USER_A
            ? 'watcher-a@example.com'
            : 'watcher-b@example.com'
        ),
      adminClient: makeReviewRequestsAdminClient(db),
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= 30; i += 1) {
        const res = await postWatchRequest(
          new NextRequest(
            `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
            { method: 'POST' }
          ),
          { params: Promise.resolve({ id: REQUEST_ID }) }
        );
        assert.equal(res.status, 200, `watch toggle #${i} should succeed`);
        assertPrivateNoStore(res, `watch POST 200 #${i}`);
        const json = (await res.json()) as {
          ok: boolean;
          watching: boolean;
          watcher_count: number;
        };
        assert.equal(json.ok, true);
        const expectedWatching = i % 2 === 1;
        assert.equal(json.watching, expectedWatching);
        assert.equal(json.watcher_count, expectedWatching ? 2 : 1);
      }

      // 31st toggle by USER_A returns 429 + Retry-After
      const throttled = await postWatchRequest(
        new NextRequest(
          `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
          { method: 'POST' }
        ),
        { params: Promise.resolve({ id: REQUEST_ID }) }
      );
      assert.equal(throttled.status, 429);
      assertPrivateNoStore(throttled, 'watch POST 429');
      assert.equal(
        throttled.headers.get('retry-after'),
        '60',
        '429 must include Retry-After: 60 matching the 1-minute window'
      );
      const throttledBody = (await throttled.json()) as {
        ok?: boolean;
        code?: string;
      };
      assert.equal(throttledBody.ok, false);
      assert.equal(throttledBody.code, 'RATE_LIMIT_EXCEEDED');
    } finally {
      Date.now = originalNow;
    }

    // USER_B still succeeds independently
    activeUser = USER_B;
    const otherUserRes = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        { method: 'POST' }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(otherUserRes.status, 200);
    const otherJson = (await otherUserRes.json()) as {
      watching: boolean;
      watcher_count: number;
    };
    assert.equal(otherJson.watching, true);
    assert.equal(otherJson.watcher_count, 2);

    // Explicit desiredWatch: { watch: true } is idempotent (calling twice never unwatches)
    const idempotentWatch = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ watch: true }),
        }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(idempotentWatch.status, 200);
    const idempotentWatchJson = (await idempotentWatch.json()) as {
      watching: boolean;
      watcher_count: number;
    };
    assert.equal(idempotentWatchJson.watching, true);
    assert.equal(idempotentWatchJson.watcher_count, 2);

    // Explicit desiredWatch: { watch: false } unwatches cleanly
    const explicitUnwatch = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ watch: false }),
        }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(explicitUnwatch.status, 200);
    const explicitUnwatchJson = (await explicitUnwatch.json()) as {
      watching: boolean;
      watcher_count: number;
    };
    assert.equal(explicitUnwatchJson.watching, false);
    assert.equal(explicitUnwatchJson.watcher_count, 1);

    // Malformed JSON or non-object JSON payload must return 400 (never fall through to legacy toggle)
    const malformedJsonRes = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{invalid-json',
        }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(malformedJsonRes.status, 400);
    assertPrivateNoStore(malformedJsonRes, 'watch POST 400 malformed JSON');

    const arrayJsonRes = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify([true]),
        }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(arrayJsonRes.status, 400);
    assertPrivateNoStore(arrayJsonRes, 'watch POST 400 array JSON');

    // Empty body WITH Content-Type: application/json must still work as legacy toggle (not 400)
    const emptyBodyWithJsonHeader = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(emptyBodyWithJsonHeader.status, 200);
    const emptyBodyJson = (await emptyBodyWithJsonHeader.json()) as {
      watching: boolean;
      watcher_count: number;
    };
    assert.equal(emptyBodyJson.watching, true);
    assert.equal(emptyBodyJson.watcher_count, 2);

    // Non-empty JSON `{ "watch": false }` WITHOUT Content-Type: application/json must still honor watch: false (never toggle on!)
    const unwatchNoJsonHeader = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ watch: false }),
        }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(unwatchNoJsonHeader.status, 200);
    const unwatchNoJsonHeaderBody = (await unwatchNoJsonHeader.json()) as {
      watching: boolean;
      watcher_count: number;
    };
    assert.equal(unwatchNoJsonHeaderBody.watching, false);
    assert.equal(unwatchNoJsonHeaderBody.watcher_count, 1);

    // Unsupported non-empty non-JSON payload without JSON header must return 400 (never silently toggle)
    const nonJsonPayloadRes = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: 'watch=false',
        }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(nonJsonPayloadRes.status, 400);
    assertPrivateNoStore(nonJsonPayloadRes, 'watch POST 400 non-JSON text');

    // Oversized body (> 2,048 bytes) without JSON Content-Type must return 413
    const oversizedNoHeader = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: 'x'.repeat(2_049),
        }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(oversizedNoHeader.status, 413);
    assertPrivateNoStore(oversizedNoHeader, 'watch POST 413 oversized');
  });
});

describe('POST /api/v1/rate/requests/my-watches', () => {
  it('OPTIONS advertises POST, OPTIONS with private, no-store', () => {
    const res = optionsMyWatches();
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get('access-control-allow-methods'),
      'POST, OPTIONS'
    );
    assertPrivateNoStore(res, 'my-watches OPTIONS');
  });

  it('returns 401 when unauthenticated and 400 on invalid ids payload', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async (_req, _action, headers) => makeAuthReject(headers),
      adminClient: null,
    });
    const unauth = await postMyWatches(
      new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [REQUEST_ID] }),
      })
    );
    assert.equal(unauth.status, 401);
    assertPrivateNoStore(unauth, 'my-watches POST 401');

    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthSuccess(USER_A, 'user-a@example.com'),
      adminClient: null,
    });
    const invalid = await postMyWatches(
      new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['not-a-uuid'] }),
      })
    );
    assert.equal(invalid.status, 400);
    assertPrivateNoStore(invalid, 'my-watches POST 400');
  });

  it('restores caller watched IDs across page reload without exposing profile_id or provisioning profiles', async () => {
    const db: InMemoryReviewRequestsDb = {
      profiles: [],
      bindings: [],
      requests: [],
      watchers: [],
    };
    let activeUser = USER_A;

    setReviewRequestsTestOverrides({
      authenticate: async () =>
        makeAuthSuccess(
          activeUser,
          activeUser === USER_A ? 'a@example.com' : 'b@example.com'
        ),
      adminClient: makeReviewRequestsAdminClient(db),
    });

    // Unbound USER_B gets empty watched_ids without creating any profile
    activeUser = USER_B;
    const emptyRes = await postMyWatches(
      new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [REQUEST_ID] }),
      })
    );
    assert.equal(emptyRes.status, 200);
    assertPrivateNoStore(emptyRes, 'my-watches POST 200 empty');
    const emptyJson = (await emptyRes.json()) as {
      ok: boolean;
      watched_ids: string[];
    };
    assert.equal(emptyJson.ok, true);
    assert.deepEqual(emptyJson.watched_ids, []);
    assert.equal(db.profiles.length, 0);

    // USER_A creates a request, then reloads and queries my-watches -> sees their request ID
    activeUser = USER_A;
    const createRes = await postReviewRequest(
      new NextRequest('http://localhost/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requested_title: 'Reload watch persistence' }),
      })
    );
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      request: { id: string };
      watching: boolean;
    };
    assert.equal(created.watching, true);

    const reloadRes = await postMyWatches(
      new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [created.request.id, REQUEST_ID] }),
      })
    );
    assert.equal(reloadRes.status, 200);
    assertPrivateNoStore(reloadRes, 'my-watches POST 200 hydrated');
    const reloadJson = (await reloadRes.json()) as Record<string, unknown>;
    assert.deepEqual(reloadJson.watched_ids, [created.request.id]);
    assert.equal('profile_id' in reloadJson, false);
    assert.equal('user_id' in reloadJson, false);
  });

  it('enforces 60/min per-user rate limit with Retry-After and isolates other users', async () => {
    const db: InMemoryReviewRequestsDb = {
      profiles: [],
      bindings: [],
      requests: [],
      watchers: [],
    };
    let activeUser = USER_A;

    setReviewRequestsTestOverrides({
      authenticate: async () =>
        makeAuthSuccess(
          activeUser,
          activeUser === USER_A ? 'a@example.com' : 'b@example.com'
        ),
      adminClient: makeReviewRequestsAdminClient(db),
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= 60; i += 1) {
        const res = await postMyWatches(
          new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [REQUEST_ID] }),
          })
        );
        assert.equal(res.status, 200, `my-watches call #${i} should succeed`);
      }

      const throttled = await postMyWatches(
        new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [REQUEST_ID] }),
        })
      );
      assert.equal(throttled.status, 429);
      assertPrivateNoStore(throttled, 'my-watches POST 429');
      assert.equal(throttled.headers.get('retry-after'), '60');
    } finally {
      Date.now = originalNow;
    }

    activeUser = USER_B;
    const otherUser = await postMyWatches(
      new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [REQUEST_ID] }),
      })
    );
    assert.equal(otherUser.status, 200);
  });
});

describe('Anonymous session rejection across all 4 service-role endpoints', () => {
  it('returns 403 ANONYMOUS_NOT_ALLOWED with private, no-store and never touches adminClient', async () => {
    const forbiddenAdminClient = {
      from(table: string) {
        throw new Error(
          `Anonymous user must be rejected before querying adminClient (table=${table})`
        );
      },
    } as unknown as ReviewRequestsSchemaClient;

    setReviewRequestsTestOverrides({
      authenticate: async () =>
        makeAuthSuccess(USER_A, '', undefined, { isAnonymous: true }),
      adminClient: forbiddenAdminClient,
    });
    setReviewerProfilesTestOverrides({
      authenticate: async () =>
        makeAuthSuccess(USER_A, '', undefined, { isAnonymous: true }),
      publicClient: forbiddenAdminClient as never,
      adminClient: forbiddenAdminClient as never,
    });

    const createRes = await postReviewRequest(
      new NextRequest('http://localhost/api/v1/rate/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requested_title: 'Anonymous spam request' }),
      })
    );
    assert.equal(createRes.status, 403);
    assertPrivateNoStore(createRes, 'requests POST 403 anonymous');
    assert.equal(
      ((await createRes.json()) as { code?: string }).code,
      'ANONYMOUS_NOT_ALLOWED'
    );

    const watchRes = await postWatchRequest(
      new NextRequest(
        `http://localhost/api/v1/rate/requests/${REQUEST_ID}/watch`,
        { method: 'POST' }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(watchRes.status, 403);
    assertPrivateNoStore(watchRes, 'watch POST 403 anonymous');
    assert.equal(
      ((await watchRes.json()) as { code?: string }).code,
      'ANONYMOUS_NOT_ALLOWED'
    );

    const myWatchesRes = await postMyWatches(
      new NextRequest('http://localhost/api/v1/rate/requests/my-watches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [REQUEST_ID] }),
      })
    );
    assert.equal(myWatchesRes.status, 403);
    assertPrivateNoStore(myWatchesRes, 'my-watches POST 403 anonymous');
    assert.equal(
      ((await myWatchesRes.json()) as { code?: string }).code,
      'ANONYMOUS_NOT_ALLOWED'
    );

    const claimRes = await postExpertClaim(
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
    assert.equal(claimRes.status, 403);
    assertPrivateNoStore(claimRes, 'claim POST 403 anonymous');
    assert.equal(
      ((await claimRes.json()) as { code?: string }).code,
      'ANONYMOUS_NOT_ALLOWED'
    );
  });
});

describe('POST /api/v1/rate/reviewers/[slug]/claim', () => {
  it('OPTIONS advertises POST, OPTIONS with private, no-store', () => {
    const res = optionsExpertClaim();
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get('access-control-allow-methods'),
      'POST, OPTIONS'
    );
    assertPrivateNoStore(res, 'claim OPTIONS');
  });

  it('returns 401 when unauthenticated and 200 when expert_claim_requests is provisioned', async () => {
    setReviewerProfilesTestOverrides({
      authenticate: async (_req, _action, headers) => makeAuthReject(headers),
      adminClient: null,
    });
    const unauth = await postExpertClaim(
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
    assert.equal(unauth.status, 401);
    assertPrivateNoStore(unauth, 'claim POST 401');

    const readyClient = makeExpertClaimAdminClient({ tableMissing: false });
    // Even with provisioned table, rollout flag off fails closed with 503
    setReviewerProfilesTestOverrides({
      authenticate: async () => makeAuthSuccess(USER_A, 'editor@rtings.com'),
      publicClient: readyClient,
      adminClient: readyClient,
      claimEnabled: false,
    });
    const flagOffRes = await postExpertClaim(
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
    assert.equal(flagOffRes.status, 503);
    assertPrivateNoStore(flagOffRes, 'claim POST 503 flag off');

    setReviewerProfilesTestOverrides({
      authenticate: async () => makeAuthSuccess(USER_A, 'editor@rtings.com'),
      publicClient: readyClient,
      adminClient: readyClient,
      claimEnabled: true,
    });
    const okRes = await postExpertClaim(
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
    assert.equal(okRes.status, 200);
    assertPrivateNoStore(okRes, 'claim POST 200');
    const okJson = (await okRes.json()) as {
      ok: boolean;
      claim?: { id: string };
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.claim?.id, 'claim-1');
  });

  it('fails closed with 503 CLAIM_SCHEMA_PENDING when expert_claim_requests table is missing, enforces 5/10m rate limit with Retry-After, and isolates other users', async () => {
    let activeUser = USER_A;

    const stubClient = makeExpertClaimAdminClient({ tableMissing: true });
    setReviewerProfilesTestOverrides({
      authenticate: async () =>
        makeAuthSuccess(
          activeUser,
          activeUser === USER_A ? 'editor@rtings.com' : 'other@rtings.com'
        ),
      publicClient: stubClient,
      adminClient: stubClient,
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= 5; i += 1) {
        const res = await postExpertClaim(
          new NextRequest(
            'http://localhost/api/v1/rate/reviewers/rtings/claim',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                method: 'email_domain',
                contactEmail: 'editor@rtings.com',
              }),
            }
          ),
          { params: Promise.resolve({ slug: 'rtings' }) }
        );
        assert.equal(
          res.status,
          503,
          `claim attempt #${i} should fail closed with 503`
        );
        assertPrivateNoStore(res, `claim POST 503 #${i}`);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'CLAIM_SCHEMA_PENDING');
      }

      // 6th attempt by USER_A returns 429 + Retry-After
      const throttled = await postExpertClaim(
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
      assert.equal(throttled.status, 429);
      assertPrivateNoStore(throttled, 'claim POST 429');
      assert.equal(
        throttled.headers.get('retry-after'),
        '600',
        '429 must include Retry-After: 600 matching the 10-minute window'
      );
      const throttledBody = (await throttled.json()) as {
        ok?: boolean;
        code?: string;
      };
      assert.equal(throttledBody.ok, false);
      assert.equal(throttledBody.code, 'RATE_LIMIT_EXCEEDED');
    } finally {
      Date.now = originalNow;
    }

    // USER_B still hits 503 (not 429)
    activeUser = USER_B;
    const otherUserRes = await postExpertClaim(
      new NextRequest('http://localhost/api/v1/rate/reviewers/rtings/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'email_domain',
          contactEmail: 'other@rtings.com',
        }),
      }),
      { params: Promise.resolve({ slug: 'rtings' }) }
    );
    assert.equal(otherUserRes.status, 503);
    const otherJson = (await otherUserRes.json()) as { code?: string };
    assert.equal(otherJson.code, 'CLAIM_SCHEMA_PENDING');
  });
});
