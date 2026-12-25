import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import {
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
} from '../place-photos';
import {
  buildBaselineReviewerSlug,
  createReviewRequest,
  deriveBaselineReviewerDisplayName,
  getReviewRequestsWriteAvailabilityResult,
  isReviewRequestsWriteAvailable,
  isValidUuid,
  listCallerWatchedRequestIds,
  listReviewRequests,
  normalizeRequestSort,
  parseRequestSourceUrl,
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  sanitizeRequestInput,
  setReviewRequestsTestOverrides,
  toggleReviewRequestWatch,
  type ReviewRequestsSchemaClient,
} from '../review-requests';

function makeErrorClient(
  error: Record<string, unknown>
): ReviewRequestsSchemaClient {
  const result = Promise.resolve({ data: null, error, count: null });
  const builder: Record<string, unknown> = {};
  const chainMethods = [
    'select',
    'insert',
    'update',
    'delete',
    'eq',
    'gt',
    'in',
    'order',
    'limit',
  ];
  for (const method of chainMethods) {
    builder[method] = () => builder;
  }
  builder.maybeSingle = () => result;
  builder.single = () => result;
  builder.then = result.then.bind(result);
  return {
    from: () => builder,
  } as unknown as ReviewRequestsSchemaClient;
}

/**
 * Sentinel user-scoped client that throws if ANY write/read method is invoked on it.
 * Proves that write mutations strictly use the server admin (service_role) client
 * rather than `caller.rateClient` (DOS/Rate#3710).
 */
function makeForbiddenCallerRateClient(): unknown {
  return {
    from(table: string) {
      throw new Error(
        `FORBIDDEN: caller.rateClient.from(${table}) must never be called for service-role-only writes`
      );
    },
  };
}

// 1. URL SSRF & scheme validation
{
  const shopee = parseRequestSourceUrl(
    'https://www.shopee.vn/May-pha-ca-phe-Breville-Barista-Express-BES870-i.12345.67890'
  );
  assert.ok(shopee, 'Valid Shopee HTTPS URL should parse');
  assert.equal(shopee.hostname, 'shopee.vn');
  assert.equal(
    shopee.suggestedTitle,
    'May pha ca phe Breville Barista Express BES870'
  );

  const rootOnly = parseRequestSourceUrl('https://lazada.vn/');
  assert.ok(rootOnly, 'Root URL should parse');
  assert.equal(rootOnly.hostname, 'lazada.vn');
  assert.equal(rootOnly.suggestedTitle, 'lazada.vn');

  const encodedControls = parseRequestSourceUrl(
    'https://shopee.vn/Sony%00WH%07-1000XM6'
  );
  assert.ok(
    encodedControls,
    'URL with percent-encoded controls should parse safely'
  );
  assert.equal(
    /\p{Cc}/u.test(encodedControls.suggestedTitle),
    false,
    'suggestedTitle must strip percent-encoded control characters'
  );
  assert.equal(encodedControls.suggestedTitle, 'Sony WH 1000XM6');

  const blockedUrls = [
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'http://localhost/admin',
    'http://sub.localhost:3000/test',
    'http://127.0.0.1/secret',
    'http://127.0.1.1:8080/a',
    'http://10.0.0.5/internal',
    'http://192.168.1.1/router',
    'http://169.254.169.254/latest/meta-data/',
    'http://172.16.0.1/private',
    'http://[::1]/loopback',
    'http://[::ffff:127.0.0.1]/mapped',
    'http://2130706433/int-ip',
    'http://0x7f000001/hex-ip',
    'http://0177.0.0.1/octal-ip',
    'http://intranet/admin',
    'https://user:pass@shopee.vn/item',
    'https://shopee.vn/item\nInjected',
    `https://shopee.vn/item\uD800bad`,
    '',
    'not-a-url',
  ];

  for (const bad of blockedUrls) {
    assert.equal(
      parseRequestSourceUrl(bad),
      null,
      `Expected URL to be rejected: ${JSON.stringify(bad)}`
    );
  }
}

// 2. Sort normalization
{
  assert.equal(normalizeRequestSort('hot'), 'hot');
  assert.equal(normalizeRequestSort('BOUNTY'), 'bounty');
  assert.equal(normalizeRequestSort(' newest '), 'newest');
  assert.equal(normalizeRequestSort('answered'), 'answered');
  assert.equal(normalizeRequestSort('invalid'), 'hot');
  assert.equal(normalizeRequestSort(null), 'hot');
  assert.equal(normalizeRequestSort(undefined), 'hot');
}

// 3. Input bounds & sanitization
{
  const validFromUrl = sanitizeRequestInput({
    source_url: 'https://shopee.vn/Sony-WH-1000XM6-i.11.22',
    question_note: '  Does ANC work well in cafes?  ',
    bounty_rate: 50,
  });
  assert.equal(validFromUrl.ok, true);
  if (validFromUrl.ok) {
    assert.equal(validFromUrl.data.requested_title, 'Sony WH 1000XM6');
    assert.equal(validFromUrl.data.bounty_rate, 50);
    assert.equal(
      validFromUrl.data.question_note,
      'Does ANC work well in cafes?'
    );
  }

  const tooLongTitle = sanitizeRequestInput({
    requested_title: 'A'.repeat(201),
  });
  assert.equal(tooLongTitle.ok, false);

  const tooLongNote = sanitizeRequestInput({
    requested_title: 'Sony WH-1000XM6',
    question_note: 'B'.repeat(1001),
  });
  assert.equal(tooLongNote.ok, false);

  const negativeBounty = sanitizeRequestInput({
    requested_title: 'Sony WH-1000XM6',
    bounty_rate: -10,
  });
  assert.equal(negativeBounty.ok, false);

  const overMaxBounty = sanitizeRequestInput({
    requested_title: 'Sony WH-1000XM6',
    bounty_rate: 1001,
  });
  assert.equal(overMaxBounty.ok, false);

  const maxBountyOk = sanitizeRequestInput({
    requested_title: 'Sony WH-1000XM6',
    bounty_rate: 1000,
  });
  assert.equal(maxBountyOk.ok, true);

  const ssrfPayload = sanitizeRequestInput({
    source_url: 'http://169.254.169.254/latest/meta-data/',
    requested_title: 'Metadata',
  });
  assert.equal(ssrfPayload.ok, false);

  const badItemId = sanitizeRequestInput({
    requested_title: 'Sony WH-1000XM6',
    item_id: 'not-a-uuid',
  });
  assert.equal(badItemId.ok, false);
}

// 4. UUID validation
{
  assert.equal(isValidUuid('11111111-2222-3333-4444-555555555555'), true);
  assert.equal(isValidUuid('not-a-uuid'), false);
  assert.equal(isValidUuid(''), false);
}

// 5. Fail-open behavior when PostgREST returns PGRST205 / 404 / 42P01
async function runAsyncTests() {
  const missingTableErrors = [
    { code: 'PGRST205', message: 'Could not find the table in schema cache' },
    { status: 404, message: 'Not Found' },
    {
      code: '42P01',
      message: 'relation "rate.review_requests" does not exist',
    },
  ];

  for (const err of missingTableErrors) {
    const client = makeErrorClient(err);
    setReviewRequestsTestOverrides({ adminClient: client });

    const listed = await listReviewRequests({ sort: 'hot', client });
    assert.equal(listed.ok, true);
    assert.equal(listed.schemaReady, false);
    assert.equal(listed.degraded, true);
    assert.deepEqual(listed.requests, []);
    assert.equal(listed.totalOpenCount, 0);

    const created = await createReviewRequest(
      {
        userId: '00000000-0000-0000-0000-000000000001',
        rateClient: makeForbiddenCallerRateClient(),
      },
      { requested_title: 'Breville Barista Express', bounty_rate: 0 }
    );
    assert.equal(created.ok, false);
    if (!created.ok) {
      assert.equal(created.status, 503);
      assert.equal(created.code, 'SCHEMA_NOT_READY');
    }

    const watched = await toggleReviewRequestWatch(
      {
        userId: '00000000-0000-0000-0000-000000000001',
        rateClient: makeForbiddenCallerRateClient(),
      },
      '11111111-2222-3333-4444-555555555555'
    );
    assert.equal(watched.ok, false);
    if (!watched.ok) {
      assert.equal(watched.status, 503);
      assert.equal(watched.code, 'SCHEMA_NOT_READY');
    }
  }
  resetReviewRequestsTestOverrides();

  // Fail closed with 503 WRITE_UNAVAILABLE when server admin client is unconfigured
  {
    setReviewRequestsTestOverrides({ adminClient: null });
    const created = await createReviewRequest(
      {
        userId: '00000000-0000-0000-0000-000000000001',
        rateClient: makeForbiddenCallerRateClient(),
      },
      { requested_title: 'Breville Barista Express', bounty_rate: 0 }
    );
    assert.equal(created.ok, false);
    if (!created.ok) {
      assert.equal(created.status, 503);
      assert.equal(created.code, 'WRITE_UNAVAILABLE');
    }

    // Unbacked bounty_rate > 0 must be rejected with 400 BOUNTY_NOT_ENABLED before touching DB
    const unbackedBounty = await createReviewRequest(
      {
        userId: '00000000-0000-0000-0000-000000000001',
        rateClient: makeForbiddenCallerRateClient(),
      },
      { requested_title: 'Breville Barista Express', bounty_rate: 1000 }
    );
    assert.equal(unbackedBounty.ok, false);
    if (!unbackedBounty.ok) {
      assert.equal(unbackedBounty.status, 400);
      assert.equal(unbackedBounty.code, 'BOUNTY_NOT_ENABLED');
    }

    const watched = await toggleReviewRequestWatch(
      {
        userId: '00000000-0000-0000-0000-000000000001',
        rateClient: makeForbiddenCallerRateClient(),
      },
      '11111111-2222-3333-4444-555555555555'
    );
    assert.equal(watched.ok, false);
    if (!watched.ok) {
      assert.equal(watched.status, 503);
      assert.equal(watched.code, 'WRITE_UNAVAILABLE');
    }
    resetReviewRequestsTestOverrides();
  }

  // Invalid UUID on watch returns 400
  const invalidWatch = await toggleReviewRequestWatch(
    {
      userId: '00000000-0000-0000-0000-000000000001',
      rateClient: makeForbiddenCallerRateClient(),
    },
    'bad-id'
  );
  assert.equal(invalidWatch.ok, false);
  if (!invalidWatch.ok) {
    assert.equal(invalidWatch.status, 400);
  }

  // 5b. PII-safe display_name and slug derivation (never leaks raw email or user_id)
  {
    assert.equal(
      deriveBaselineReviewerDisplayName({
        email: 'secret.person+tag@company.vn',
        user: { user_metadata: { full_name: 'Nguyễn Minh Khoa' } },
      }),
      'Nguyễn Minh Khoa'
    );
    // Email stored in user_metadata.full_name must NOT leak local part or domain -> neutral fallback
    const fromMetaEmail = deriveBaselineReviewerDisplayName({
      email: 'fallback@example.com',
      user: { user_metadata: { full_name: '0901234567+work@secret-corp.vn' } },
    });
    assert.equal(fromMetaEmail, 'Rate Member');

    // Email local part mirrored into user_metadata.full_name (e.g. by signup fallback) must ALSO be rejected
    assert.equal(
      deriveBaselineReviewerDisplayName({
        email: '0901234567@corp.vn',
        user: { user_metadata: { full_name: '0901234567' } },
      }),
      'Rate Member'
    );
    assert.equal(
      deriveBaselineReviewerDisplayName({
        email: 'linh.pham+tag@gmail.com',
        user: { user_metadata: { full_name: 'linh.pham' } },
      }),
      'Rate Member'
    );

    // Only login email provided -> NEVER publish local part (may contain phone/employee ID)
    const fromEmail = deriveBaselineReviewerDisplayName({
      email: 'linh.pham+promo@gmail.com',
    });
    assert.equal(fromEmail, 'Rate Member');

    // Empty caller -> safe fallback
    assert.equal(
      deriveBaselineReviewerDisplayName({ email: 'a@b.co' }),
      'Rate Member'
    );
    assert.equal(deriveBaselineReviewerDisplayName({}), 'Rate Member');

    // Slug format & Vietnamese diacritic normalization
    const vnSlug = buildBaselineReviewerSlug('Nguyễn Đắc Minh');
    assert.match(vnSlug, /^nguyen-dac-minh-[0-9a-f]{8}$/);
    assert.ok(vnSlug.length <= 80);

    const defaultSlug = buildBaselineReviewerSlug('Rate Member');
    assert.match(defaultSlug, /^member-[0-9a-f]{8}$/);

    const unsafeSlug = buildBaselineReviewerSlug('__proto__');
    assert.match(unsafeSlug, /^member-[0-9a-f]{8}$/);

    // Surrogate-pair truncation boundary: emoji spanning UTF-16 index 79-80 must not leave a trailing lone surrogate
    const boundaryName = deriveBaselineReviewerDisplayName({
      user: { user_metadata: { full_name: `${'A'.repeat(79)}🔥` } },
    });
    assert.equal(boundaryName, 'A'.repeat(79));
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        boundaryName
      ),
      false,
      'Display name must never end with a lone UTF-16 surrogate'
    );
  }

  // Guard: public listReviewRequests must never query reviewer_profile_bindings or user_id
  const source = readFileSync(
    join(__dirname, '..', 'review-requests.ts'),
    'utf8'
  );
  const listFnStart = source.indexOf(
    'export async function listReviewRequests'
  );
  const createFnStart = source.indexOf(
    'export async function createReviewRequest'
  );
  assert.ok(listFnStart > 0 && createFnStart > listFnStart);
  const listFnSource = source.slice(listFnStart, createFnStart);
  assert.equal(
    listFnSource.includes('reviewer_profile_bindings'),
    false,
    'Public listReviewRequests must never query reviewer_profile_bindings'
  );
  assert.equal(
    listFnSource.includes('user_id'),
    false,
    'Public listReviewRequests must never reference user_id'
  );

  // 6. Service-role admin writes, profile auto-provisioning, race handling & watcher_count sync
  interface RecordedCall {
    table: string;
    op: 'select' | 'insert' | 'update' | 'delete';
    selectOpts?: { count?: string; head?: boolean };
    payload?: Record<string, unknown>;
    eqs: Array<[string, unknown]>;
  }

  function makeStatefulAdminClient(opts: {
    bindingProfileId: string | null;
    winningProfileIdOnRace?: string;
    failProfileSlugConflictTimes?: number;
    failBindingInsertError?: Record<string, unknown>;
    requestExists?: boolean;
    existingWatcher: boolean;
    failCountRead?: boolean;
    watcherCountAfter?: number;
    insertWatchError?: Record<string, unknown>;
  }) {
    const calls: RecordedCall[] = [];
    let currentBindingProfileId = opts.bindingProfileId;
    let remainingSlugConflicts = opts.failProfileSlugConflictTimes ?? 0;
    let provisionedProfile: Record<string, unknown> | null = null;
    let profileSeq = 0;

    return {
      calls,
      client: {
        from(table: string) {
          const call: RecordedCall = { table, op: 'select', eqs: [] };
          calls.push(call);
          const execute = () => {
            if (table === 'reviewer_profile_bindings') {
              if (call.op === 'select') {
                return Promise.resolve({
                  data: currentBindingProfileId
                    ? { profile_id: currentBindingProfileId }
                    : null,
                  error: null,
                });
              }
              if (call.op === 'insert') {
                if (opts.failBindingInsertError) {
                  if (
                    opts.failBindingInsertError.code === '23505' &&
                    opts.winningProfileIdOnRace
                  ) {
                    currentBindingProfileId = opts.winningProfileIdOnRace;
                  }
                  return Promise.resolve({
                    data: null,
                    error: opts.failBindingInsertError,
                  });
                }
                const pid = String(call.payload?.profile_id ?? '');
                currentBindingProfileId = pid;
                return Promise.resolve({
                  data: { profile_id: pid },
                  error: null,
                });
              }
            }

            if (table === 'reviewer_profiles') {
              if (call.op === 'insert') {
                if (remainingSlugConflicts > 0) {
                  remainingSlugConflicts -= 1;
                  return Promise.resolve({
                    data: null,
                    error: {
                      code: '23505',
                      message:
                        'duplicate key value violates unique constraint "reviewer_profiles_slug_key"',
                    },
                  });
                }
                profileSeq += 1;
                const newId = `77777777-8888-4999-8aaa-00000000000${profileSeq}`;
                provisionedProfile = {
                  id: newId,
                  slug: call.payload?.slug,
                  display_name: call.payload?.display_name,
                  rank_tier: 'bronze',
                  level: 1,
                  identity_level: call.payload?.identity_level ?? 0,
                };
                return Promise.resolve({
                  data: { id: newId },
                  error: null,
                });
              }
              if (call.op === 'delete') {
                return Promise.resolve({ data: null, error: null });
              }
              const lookupId = call.eqs.find(([c]) => c === 'id')?.[1];
              if (provisionedProfile && provisionedProfile.id === lookupId) {
                return Promise.resolve({
                  data: provisionedProfile,
                  error: null,
                });
              }
              return Promise.resolve({
                data: currentBindingProfileId
                  ? {
                      id: currentBindingProfileId,
                      slug: 'minh-khoa',
                      display_name: 'Minh Khoa N.',
                      rank_tier: 'gold',
                      level: 14,
                      identity_level: 2,
                    }
                  : null,
                error: null,
              });
            }

            if (table === 'review_requests' && call.op === 'insert') {
              return Promise.resolve({
                data: {
                  id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                  requester_profile_id:
                    call.payload?.requester_profile_id ?? null,
                  item_id: null,
                  requested_title: call.payload?.requested_title ?? 'Untitled',
                  source_url: call.payload?.source_url ?? null,
                  category_slug: call.payload?.category_slug ?? null,
                  question_note: call.payload?.question_note ?? null,
                  bounty_rate: call.payload?.bounty_rate ?? 0,
                  watcher_count: 1,
                  status: 'open',
                  fulfilled_review_id: null,
                  created_at: '2026-12-10T02:00:00.000Z',
                },
                error: null,
              });
            }

            if (table === 'review_requests' && call.op === 'select') {
              if (opts.requestExists === false) {
                return Promise.resolve({ data: null, error: null });
              }
              return Promise.resolve({
                data: {
                  id: '11111111-2222-3333-4444-555555555555',
                  watcher_count: 1,
                },
                error: null,
              });
            }

            if (table === 'review_requests' && call.op === 'update') {
              return Promise.resolve({
                data: [{ watcher_count: call.payload?.watcher_count ?? 0 }],
                error: null,
              });
            }

            if (table === 'review_request_watchers') {
              if (call.op === 'select' && call.selectOpts?.head) {
                if (opts.failCountRead) {
                  return Promise.resolve({
                    data: null,
                    error: { code: '57014', message: 'statement timeout' },
                    count: null,
                  });
                }
                return Promise.resolve({
                  data: null,
                  error: null,
                  count: opts.watcherCountAfter ?? 5,
                });
              }
              if (call.op === 'select') {
                return Promise.resolve({
                  data: opts.existingWatcher
                    ? { request_id: '11111111-2222-3333-4444-555555555555' }
                    : null,
                  error: null,
                });
              }
              if (call.op === 'insert' && opts.insertWatchError) {
                return Promise.resolve({
                  data: null,
                  error: opts.insertWatchError,
                });
              }
              return Promise.resolve({ data: null, error: null });
            }

            return Promise.resolve({ data: null, error: null });
          };

          const builder: Record<string, unknown> = {
            select(
              _cols: string,
              selectOpts?: { count?: string; head?: boolean }
            ) {
              if (selectOpts) call.selectOpts = selectOpts;
              return builder;
            },
            insert(values: Record<string, unknown>) {
              call.op = 'insert';
              call.payload = values;
              return builder;
            },
            update(values: Record<string, unknown>) {
              call.op = 'update';
              call.payload = values;
              return builder;
            },
            delete() {
              call.op = 'delete';
              return builder;
            },
            eq(col: string, val: unknown) {
              call.eqs.push([col, val]);
              return builder;
            },
            maybeSingle() {
              return execute();
            },
            single() {
              return execute();
            },
            then(
              onFulfilled?: (v: unknown) => unknown,
              onRejected?: (e: unknown) => unknown
            ) {
              return execute().then(onFulfilled, onRejected);
            },
          };
          return builder;
        },
      } as unknown as ReviewRequestsSchemaClient,
    };
  }

  const userId = '00000000-0000-0000-0000-000000000099';
  const profileId = '99999999-8888-7777-6666-555555555555';
  const requestId = '11111111-2222-3333-4444-555555555555';

  // 6a. createReviewRequest uses admin client (never caller.rateClient), sets requester_profile_id, and seeds initial watcher
  {
    const mock = makeStatefulAdminClient({
      bindingProfileId: profileId,
      existingWatcher: false,
    });
    setReviewRequestsTestOverrides({ adminClient: mock.client });

    const res = await createReviewRequest(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      { requested_title: 'Breville Barista Express', bounty_rate: 0 }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.request.requester_profile_id, profileId);
      assert.ok(res.request.requester, 'requester should be populated on 201');
      assert.equal(res.request.requester?.slug, 'minh-khoa');
      assert.equal(res.request.requester?.identity_level, 'phone');
    }
    const insertCall = mock.calls.find(
      (c) => c.table === 'review_requests' && c.op === 'insert'
    );
    assert.equal(insertCall?.payload?.requester_profile_id, profileId);

    const seedWatchCall = mock.calls.find(
      (c) => c.table === 'review_request_watchers' && c.op === 'insert'
    );
    assert.deepEqual(seedWatchCall?.payload, {
      request_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      profile_id: profileId,
    });
    resetReviewRequestsTestOverrides();
  }

  // 6b. Missing reviewer_profile_bindings auto-provisions baseline rate_member profile + binding (with slug conflict retry)
  {
    const mock = makeStatefulAdminClient({
      bindingProfileId: null,
      failProfileSlugConflictTimes: 1,
      existingWatcher: false,
    });
    setReviewRequestsTestOverrides({ adminClient: mock.client });

    const res = await createReviewRequest(
      {
        userId,
        email: 'lan.anh+vip@example.com',
        user: {
          email: 'lan.anh+vip@example.com',
          email_confirmed_at: '2026-12-01T00:00:00Z',
          user_metadata: {},
        },
        rateClient: makeForbiddenCallerRateClient(),
      },
      { requested_title: 'Breville Barista Express' }
    );
    assert.equal(res.ok, true);
    const profileInserts = mock.calls.filter(
      (c) => c.table === 'reviewer_profiles' && c.op === 'insert'
    );
    assert.equal(
      profileInserts.length,
      2,
      'Should retry profile insert once on 23505 slug collision'
    );
    const createdPayload = profileInserts[1]?.payload;
    assert.equal(createdPayload?.profile_kind, 'rate_member');
    assert.equal(createdPayload?.display_name, 'Rate Member');
    assert.equal(createdPayload?.identity_level, 1);
    assert.match(String(createdPayload?.slug), /^member-[0-9a-f]{8}$/);
    assert.equal(String(createdPayload?.display_name).includes('@'), false);
    assert.equal(String(createdPayload?.slug).includes('lan'), false);
    assert.equal(String(createdPayload?.slug).includes('@'), false);

    const bindInsert = mock.calls.find(
      (c) => c.table === 'reviewer_profile_bindings' && c.op === 'insert'
    );
    assert.equal(bindInsert?.payload?.user_id, userId);
    assert.equal(
      bindInsert?.payload?.email_verified_at,
      '2026-12-01T00:00:00.000Z'
    );
    resetReviewRequestsTestOverrides();
  }

  // 6b-race. Concurrent 23505 on reviewer_profile_bindings cleans up orphan profile and re-selects winning binding
  {
    const winningProfileId = '88888888-7777-4666-8555-444444444444';
    const mock = makeStatefulAdminClient({
      bindingProfileId: null,
      winningProfileIdOnRace: winningProfileId,
      failBindingInsertError: {
        code: '23505',
        message:
          'duplicate key value violates unique constraint "reviewer_profile_bindings_user_id_key"',
      },
      existingWatcher: false,
    });
    setReviewRequestsTestOverrides({ adminClient: mock.client });

    const res = await createReviewRequest(
      {
        userId,
        email: 'race@example.com',
        rateClient: makeForbiddenCallerRateClient(),
      },
      { requested_title: 'Concurrent Review Request' }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.request.requester_profile_id, winningProfileId);
    }
    const orphanCleanup = mock.calls.find(
      (c) => c.table === 'reviewer_profiles' && c.op === 'delete'
    );
    assert.ok(
      orphanCleanup,
      'Orphan reviewer_profiles row must be deleted after 23505 binding race'
    );
    assert.deepEqual(orphanCleanup?.eqs, [
      ['id', '77777777-8888-4999-8aaa-000000000001'],
    ]);
    resetReviewRequestsTestOverrides();
  }

  // 6b-3. Foreign key violation (23503) on invalid item_id / category_slug maps to 400 INVALID_REFERENCE (not 503)
  {
    const fkClient = {
      from(table: string) {
        const q: Record<string, unknown> = {
          select: () => q,
          insert: () => q,
          eq: () => q,
          async maybeSingle() {
            if (table === 'reviewer_profile_bindings') {
              return { data: { profile_id: profileId }, error: null };
            }
            return { data: null, error: null };
          },
          async single() {
            if (table === 'review_requests') {
              return {
                data: null,
                error: {
                  code: '23503',
                  message: 'violates foreign key constraint',
                },
              };
            }
            return { data: null, error: null };
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: fkClient });

    const fkRes = await createReviewRequest(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      {
        requested_title: 'Product with invalid category',
        category_slug: 'nonexistent-category',
      }
    );
    assert.equal(fkRes.ok, false);
    if (!fkRes.ok) {
      assert.equal(fkRes.status, 400);
      assert.equal(fkRes.code, 'INVALID_REFERENCE');
    }
    resetReviewRequestsTestOverrides();
  }

  // 6b-4. Thrown binding insert still cleans up orphan profile and returns 503 WRITE_UNAVAILABLE (not SCHEMA_NOT_READY)
  {
    const deletedProfileIds: string[] = [];
    const throwingBindClient = {
      from(table: string) {
        let mode: 'select' | 'insert' | 'delete' = 'select';
        const q: Record<string, unknown> = {
          select: () => q,
          insert: () => {
            mode = 'insert';
            return q;
          },
          delete: () => {
            mode = 'delete';
            return q;
          },
          eq: (_col: string, val: unknown) => {
            if (table === 'reviewer_profiles' && mode === 'delete') {
              deletedProfileIds.push(String(val));
            }
            return q;
          },
          async maybeSingle() {
            return { data: null, error: null };
          },
          async single() {
            if (table === 'reviewer_profiles') {
              return {
                data: { id: 'orphan-profile-id-throw' },
                error: null,
              };
            }
            if (table === 'reviewer_profile_bindings') {
              throw new Error('transient network timeout');
            }
            return { data: null, error: null };
          },
          then(onfulfilled?: (v: unknown) => unknown) {
            return Promise.resolve({ data: null, error: null }).then(
              onfulfilled
            );
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: throwingBindClient });

    const res = await createReviewRequest(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      { requested_title: 'Transient binding throw test' }
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 503);
      assert.equal(res.code, 'WRITE_UNAVAILABLE');
    }
    assert.deepEqual(deletedProfileIds, ['orphan-profile-id-throw']);
    resetReviewRequestsTestOverrides();
  }

  // 6b-5. Ambiguous transport throw where binding ACTUALLY committed keeps the profile and succeeds (never cascade-deletes!)
  {
    const deletedProfileIds: string[] = [];
    let bindingSelectCount = 0;
    const committedOnThrowClient = {
      from(table: string) {
        let mode: 'select' | 'insert' | 'delete' = 'select';
        const q: Record<string, unknown> = {
          select: () => q,
          insert: () => {
            mode = 'insert';
            return q;
          },
          delete: () => {
            mode = 'delete';
            return q;
          },
          eq: (_col: string, val: unknown) => {
            if (table === 'reviewer_profiles' && mode === 'delete') {
              deletedProfileIds.push(String(val));
            }
            return q;
          },
          async maybeSingle() {
            if (table === 'reviewer_profile_bindings') {
              bindingSelectCount += 1;
              // 1st lookup: not found before insert; 2nd lookup after throw: committed!
              if (bindingSelectCount === 1) {
                return { data: null, error: null };
              }
              return {
                data: { profile_id: 'committed-profile-id' },
                error: null,
              };
            }
            if (table === 'reviewer_profiles') {
              return {
                data: {
                  id: 'committed-profile-id',
                  slug: 'member-deadbeef',
                  display_name: 'Rate Member',
                  rank_tier: 'bronze',
                  level: 1,
                  identity_level: 0,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          async single() {
            if (table === 'reviewer_profiles') {
              return { data: { id: 'committed-profile-id' }, error: null };
            }
            if (table === 'reviewer_profile_bindings') {
              throw new Error('socket hang up after DB commit');
            }
            if (table === 'review_requests') {
              return {
                data: {
                  id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                  requester_profile_id: 'committed-profile-id',
                  item_id: null,
                  requested_title: 'Committed binding recovery test',
                  source_url: null,
                  category_slug: null,
                  question_note: null,
                  bounty_rate: 0,
                  watcher_count: 1,
                  status: 'open',
                  fulfilled_review_id: null,
                  created_at: '2026-12-12T00:00:00.000Z',
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          then(onfulfilled?: (v: unknown) => unknown) {
            return Promise.resolve({ data: null, error: null }).then(
              onfulfilled
            );
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: committedOnThrowClient });

    const res = await createReviewRequest(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      { requested_title: 'Committed binding recovery test' }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.request.requester_profile_id, 'committed-profile-id');
      assert.equal(res.watching, true);
    }
    assert.deepEqual(
      deletedProfileIds,
      [],
      'Committed profile must NEVER be deleted after an ambiguous transport throw'
    );
    resetReviewRequestsTestOverrides();
  }

  // 6b-5b. Resolved PostgREST fetch failure ({ error, status: 0 }, non-throwing) where binding ACTUALLY committed ALSO keeps profile!
  {
    const deletedProfileIds: string[] = [];
    let bindingSelectCount = 0;
    const resolvedFetchFailClient = {
      from(table: string) {
        let mode: 'select' | 'insert' | 'delete' = 'select';
        const q: Record<string, unknown> = {
          select: () => q,
          insert: () => {
            mode = 'insert';
            return q;
          },
          delete: () => {
            mode = 'delete';
            return q;
          },
          eq: (_col: string, val: unknown) => {
            if (table === 'reviewer_profiles' && mode === 'delete') {
              deletedProfileIds.push(String(val));
            }
            return q;
          },
          async maybeSingle() {
            if (table === 'reviewer_profile_bindings') {
              bindingSelectCount += 1;
              if (bindingSelectCount === 1) {
                return { data: null, error: null };
              }
              return {
                data: { profile_id: 'committed-after-status-0' },
                error: null,
              };
            }
            if (table === 'reviewer_profiles') {
              return {
                data: {
                  id: 'committed-after-status-0',
                  slug: 'member-cafebabe',
                  display_name: 'Rate Member',
                  rank_tier: 'bronze',
                  level: 1,
                  identity_level: 0,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          async single() {
            if (table === 'reviewer_profiles') {
              return {
                data: { id: 'committed-after-status-0' },
                error: null,
              };
            }
            if (table === 'reviewer_profile_bindings') {
              // PostgREST resolves fetch errors as `{ data: null, error, status: 0 }` without throwing
              return {
                data: null,
                error: { status: 0, message: 'TypeError: fetch failed' },
              };
            }
            if (table === 'review_requests') {
              return {
                data: {
                  id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                  requester_profile_id: 'committed-after-status-0',
                  item_id: null,
                  requested_title: 'Resolved fetch error recovery test',
                  source_url: null,
                  category_slug: null,
                  question_note: null,
                  bounty_rate: 0,
                  watcher_count: 1,
                  status: 'open',
                  fulfilled_review_id: null,
                  created_at: '2026-12-12T00:00:00.000Z',
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          then(onfulfilled?: (v: unknown) => unknown) {
            return Promise.resolve({ data: null, error: null }).then(
              onfulfilled
            );
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: resolvedFetchFailClient });

    const res = await createReviewRequest(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      { requested_title: 'Resolved fetch error recovery test' }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(
        res.request.requester_profile_id,
        'committed-after-status-0'
      );
    }
    assert.deepEqual(
      deletedProfileIds,
      [],
      'Committed profile must NEVER be deleted on resolved PostgREST fetch failure'
    );
    resetReviewRequestsTestOverrides();
  }

  // 6b-7. Explicit unwatch (desiredWatch: false) for an unbound user is a clean no-op without provisioning a public reviewer profile
  {
    const requestId = '11111111-1111-4111-8111-111111111111';
    const insertedTables: string[] = [];
    const unboundUnwatchClient = {
      from(table: string) {
        const q: Record<string, unknown> = {
          select: () => q,
          insert: () => {
            insertedTables.push(table);
            return q;
          },
          eq: () => q,
          async maybeSingle() {
            if (table === 'review_requests') {
              return {
                data: { id: requestId, watcher_count: 3 },
                error: null,
              };
            }
            if (table === 'reviewer_profile_bindings') {
              return { data: null, error: null };
            }
            return { data: null, error: null };
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: unboundUnwatchClient });

    const res = await toggleReviewRequestWatch(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      requestId,
      { desiredWatch: false }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.watching, false);
      assert.equal(res.watcherCount, 3);
    }
    assert.deepEqual(
      insertedTables,
      [],
      'Explicit unwatch for an unbound user must never insert into reviewer_profiles or reviewer_profile_bindings'
    );
    resetReviewRequestsTestOverrides();
  }

  // 6b-8. listCallerWatchedRequestIds returns 503 SCHEMA_NOT_READY on 42501 permission denied instead of empty 200
  {
    const deniedAdminClient = {
      from() {
        const q: Record<string, unknown> = {
          select: () => q,
          eq: () => q,
          in: () => q,
          async maybeSingle() {
            return {
              data: null,
              error: {
                code: '42501',
                message:
                  'permission denied for table reviewer_profile_bindings',
              },
            };
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: deniedAdminClient });

    const res = await listCallerWatchedRequestIds({ userId }, [
      '11111111-1111-4111-8111-111111111111',
    ]);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 503);
      assert.equal(res.code, 'SCHEMA_NOT_READY');
    }
    resetReviewRequestsTestOverrides();
  }

  // 6b-6. Initial watcher seed failure reports watching=false and reconciles watcher_count to 0
  {
    const mock = makeStatefulAdminClient({
      bindingProfileId: profileId,
      existingWatcher: false,
      insertWatchError: { code: '57014', message: 'statement timeout' },
      watcherCountAfter: 0,
    });
    setReviewRequestsTestOverrides({ adminClient: mock.client });

    const res = await createReviewRequest(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      { requested_title: 'Seed watch failure test' }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.watching, false);
      assert.equal(res.request.watcher_count, 0);
    }
    resetReviewRequestsTestOverrides();
  }

  // 6c. toggleReviewRequestWatch (watch) inserts via admin client, syncs watcher_count, and preserves null on count read failure
  {
    const mock = makeStatefulAdminClient({
      bindingProfileId: profileId,
      existingWatcher: false,
      failCountRead: true,
    });
    setReviewRequestsTestOverrides({ adminClient: mock.client });

    const res = await toggleReviewRequestWatch(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      requestId
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.watching, true);
      assert.equal(
        res.watcherCount,
        null,
        'Failed follow-up count read must return null instead of fabricating 1/0'
      );
    }
    const lookupCall = mock.calls.find(
      (c) =>
        c.table === 'review_request_watchers' &&
        c.op === 'select' &&
        !c.selectOpts?.head
    );
    assert.deepEqual(lookupCall?.eqs, [
      ['request_id', requestId],
      ['profile_id', profileId],
    ]);
    const insertCall = mock.calls.find(
      (c) => c.table === 'review_request_watchers' && c.op === 'insert'
    );
    assert.deepEqual(insertCall?.payload, {
      request_id: requestId,
      profile_id: profileId,
    });
    resetReviewRequestsTestOverrides();
  }

  // 6d. toggleReviewRequestWatch (unwatch) scopes delete by request_id + profile_id and updates review_requests.watcher_count
  {
    const mock = makeStatefulAdminClient({
      bindingProfileId: profileId,
      existingWatcher: true,
      watcherCountAfter: 46,
    });
    setReviewRequestsTestOverrides({ adminClient: mock.client });

    const res = await toggleReviewRequestWatch(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      requestId
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.watching, false);
      assert.equal(res.watcherCount, 46);
    }
    const deleteCall = mock.calls.find(
      (c) => c.table === 'review_request_watchers' && c.op === 'delete'
    );
    assert.deepEqual(deleteCall?.eqs, [
      ['request_id', requestId],
      ['profile_id', profileId],
    ]);
    const syncUpdate = mock.calls.find(
      (c) => c.table === 'review_requests' && c.op === 'update'
    );
    assert.deepEqual(syncUpdate?.payload, { watcher_count: 46 });
    assert.deepEqual(syncUpdate?.eqs, [
      ['id', requestId],
      ['watcher_count', 1],
    ]);
    resetReviewRequestsTestOverrides();
  }

  // 6e. toggleReviewRequestWatch returns 404 BEFORE provisioning a public profile for an unbound user
  {
    const mock = makeStatefulAdminClient({
      bindingProfileId: null,
      requestExists: false,
      existingWatcher: false,
    });
    setReviewRequestsTestOverrides({ adminClient: mock.client });

    const res = await toggleReviewRequestWatch(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      requestId
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 404);
      assert.equal(res.code, 'REQUEST_NOT_FOUND');
    }
    assert.equal(
      mock.calls.some(
        (c) =>
          c.table === 'reviewer_profiles' ||
          c.table === 'reviewer_profile_bindings'
      ),
      false,
      'Nonexistent watch target (404) must never provision a public reviewer profile'
    );
    resetReviewRequestsTestOverrides();
  }

  // 6e-cas. Concurrent watcher_count CAS miss retries and NEVER overwrites newer count (3) with stale count (2)
  {
    let storedWatcherCount = 1;
    let exactCountRead = 0;
    const attemptedUpdates: Array<{ set: number; expected: number }> = [];
    const casClient = {
      from(table: string) {
        let mode: 'select' | 'insert' | 'update' = 'select';
        let selectOpts: { head?: boolean } | undefined;
        let payload: Record<string, unknown> | null = null;
        const eqs: Array<[string, unknown]> = [];
        const run = async () => {
          if (table === 'review_requests' && mode === 'select') {
            return {
              data: { id: requestId, watcher_count: storedWatcherCount },
              error: null,
            };
          }
          if (table === 'reviewer_profile_bindings') {
            return { data: { profile_id: profileId }, error: null };
          }
          if (table === 'review_request_watchers' && mode === 'select') {
            if (selectOpts?.head) {
              exactCountRead += 1;
              if (exactCountRead === 1) {
                // Simulate concurrent writer updating storedWatcherCount to 3 before our CAS update lands
                storedWatcherCount = 3;
                return { data: null, error: null, count: 2 };
              }
              return { data: null, error: null, count: 3 };
            }
            return { data: null, error: null };
          }
          if (table === 'review_request_watchers' && mode === 'insert') {
            return { data: null, error: null };
          }
          if (table === 'review_requests' && mode === 'update') {
            const expected = Number(
              eqs.find(([c]) => c === 'watcher_count')?.[1]
            );
            const next = Number(payload?.watcher_count);
            attemptedUpdates.push({ set: next, expected });
            if (storedWatcherCount === expected) {
              storedWatcherCount = next;
              return { data: [{ watcher_count: next }], error: null };
            }
            // CAS miss: 0 rows updated
            return { data: [], error: null };
          }
          return { data: null, error: null };
        };
        const q: Record<string, unknown> = {
          select(_cols: string, opts?: { head?: boolean }) {
            selectOpts = opts;
            return q;
          },
          insert(v: Record<string, unknown>) {
            mode = 'insert';
            payload = v;
            return q;
          },
          update(v: Record<string, unknown>) {
            mode = 'update';
            payload = v;
            return q;
          },
          eq(c: string, v: unknown) {
            eqs.push([c, v]);
            return q;
          },
          maybeSingle: () => run(),
          single: () => run(),
          then(onfulfilled?: (v: unknown) => unknown) {
            return run().then(onfulfilled);
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: casClient });

    const res = await toggleReviewRequestWatch(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      requestId
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.watching, true);
      assert.equal(res.watcherCount, 3);
    }
    assert.equal(
      storedWatcherCount,
      3,
      'Stale watcher_count=2 must never overwrite newer watcher_count=3'
    );
    assert.deepEqual(attemptedUpdates, [{ set: 2, expected: 1 }]);
    resetReviewRequestsTestOverrides();
  }

  // 6e-aba. Cross-instance ABA watch/unwatch race (delayed CAS 1->2 after unwatch drops live count back to 1) is detected by post-CAS verification and repaired to 1
  {
    let storedWatcherCount = 1;
    let exactCountRead = 0;
    const attemptedUpdates: Array<{ set: number; expected: number }> = [];
    const abaClient = {
      from(table: string) {
        let mode: 'select' | 'insert' | 'update' = 'select';
        let selectOpts: { head?: boolean } | undefined;
        let payload: Record<string, unknown> | null = null;
        const eqs: Array<[string, unknown]> = [];
        const run = async () => {
          if (table === 'review_requests' && mode === 'select') {
            return {
              data: { id: requestId, watcher_count: storedWatcherCount },
              error: null,
            };
          }
          if (table === 'reviewer_profile_bindings') {
            return { data: { profile_id: profileId }, error: null };
          }
          if (table === 'review_request_watchers' && mode === 'select') {
            if (selectOpts?.head) {
              exactCountRead += 1;
              // Read 1 (before CAS): live count is 2 while stored is 1.
              // Another instance unwatches before CAS commits, dropping live
              // count back to 1 while stored stays 1 -> our delayed CAS 1->2
              // succeeds, then post-CAS verify (Read 2) observes 1 !== 2 and
              // triggers a repair CAS 2->1; Read 3 confirms 1 === 1.
              return {
                data: null,
                error: null,
                count: exactCountRead === 1 ? 2 : 1,
              };
            }
            return { data: null, error: null };
          }
          if (table === 'review_request_watchers' && mode === 'insert') {
            return { data: null, error: null };
          }
          if (table === 'review_requests' && mode === 'update') {
            const expected = Number(
              eqs.find(([c]) => c === 'watcher_count')?.[1]
            );
            const next = Number(payload?.watcher_count);
            attemptedUpdates.push({ set: next, expected });
            if (storedWatcherCount === expected) {
              storedWatcherCount = next;
              return { data: [{ watcher_count: next }], error: null };
            }
            return { data: [], error: null };
          }
          return { data: null, error: null };
        };
        const q: Record<string, unknown> = {
          select(_cols: string, opts?: { head?: boolean }) {
            selectOpts = opts;
            return q;
          },
          insert(v: Record<string, unknown>) {
            mode = 'insert';
            payload = v;
            return q;
          },
          update(v: Record<string, unknown>) {
            mode = 'update';
            payload = v;
            return q;
          },
          eq(c: string, v: unknown) {
            eqs.push([c, v]);
            return q;
          },
          maybeSingle: () => run(),
          single: () => run(),
          then(onfulfilled?: (v: unknown) => unknown) {
            return run().then(onfulfilled);
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: abaClient });

    const res = await toggleReviewRequestWatch(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      requestId,
      { desiredWatch: true }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.watching, true);
      assert.equal(res.watcherCount, 1);
    }
    assert.equal(
      storedWatcherCount,
      1,
      'Post-CAS verification must repair ABA stale overwrite (1->2) back to 1'
    );
    assert.deepEqual(attemptedUpdates, [
      { set: 2, expected: 1 },
      { set: 1, expected: 2 },
    ]);
    resetReviewRequestsTestOverrides();
  }

  // 6e-ref. createReviewRequest rejects nonexistent/unpublished item_id, invalid category_slug, and percent-expanded >2048 URL BEFORE provisioning a public reviewer profile
  {
    const touchedTables: string[] = [];
    const seenItemEqs: Array<[string, unknown]> = [];
    const missingRefClient = {
      from(table: string) {
        touchedTables.push(table);
        const q: Record<string, unknown> = {
          select: () => q,
          insert: () => q,
          eq(col: string, val: unknown) {
            if (table === 'items') seenItemEqs.push([col, val]);
            return q;
          },
          async maybeSingle() {
            return { data: null, error: null };
          },
          async single() {
            return { data: null, error: null };
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: missingRefClient });

    const badItemRes = await createReviewRequest(
      {
        userId,
        email: 'first@example.com',
        user: { user_metadata: { full_name: 'Private Name' } },
        rateClient: makeForbiddenCallerRateClient(),
      },
      {
        requested_title: 'Test stale or draft item_id',
        item_id: '22222222-2222-4222-8222-222222222222',
      }
    );
    assert.equal(badItemRes.ok, false);
    if (!badItemRes.ok) {
      assert.equal(badItemRes.status, 400);
      assert.equal(badItemRes.code, 'INVALID_REFERENCE');
    }
    assert.deepEqual(
      touchedTables,
      ['items'],
      'Invalid or draft item_id must fail before provisioning reviewer_profiles or bindings'
    );
    assert.deepEqual(
      seenItemEqs,
      [
        ['id', '22222222-2222-4222-8222-222222222222'],
        ['status', 'published'],
      ],
      'Item reference lookup must enforce status = published'
    );

    touchedTables.length = 0;
    const badCatRes = await createReviewRequest(
      {
        userId,
        email: 'first@example.com',
        user: { user_metadata: { full_name: 'Private Name' } },
        rateClient: makeForbiddenCallerRateClient(),
      },
      {
        requested_title: 'Test invalid category_slug',
        category_slug: 'nonexistent-category',
      }
    );
    assert.equal(badCatRes.ok, false);
    if (!badCatRes.ok) {
      assert.equal(badCatRes.status, 400);
      assert.equal(badCatRes.code, 'INVALID_REFERENCE');
    }
    assert.deepEqual(
      touchedTables,
      ['categories'],
      'Invalid category_slug must fail before provisioning reviewer_profiles or bindings'
    );

    // Unicode URL under 2,048 raw chars whose percent-encoded href exceeds 2,048 must return 400 before touching DB
    touchedTables.length = 0;
    const expandedUnicodeUrl = `https://example.com/${'ệ'.repeat(300)}`;
    assert.ok(expandedUnicodeUrl.length < 2048);
    assert.ok(new URL(expandedUnicodeUrl).href.length > 2048);
    assert.equal(parseRequestSourceUrl(expandedUnicodeUrl), null);
    const expandedUrlRes = await createReviewRequest(
      {
        userId,
        email: 'first@example.com',
        user: { user_metadata: { full_name: 'Private Name' } },
        rateClient: makeForbiddenCallerRateClient(),
      },
      {
        requested_title: 'Unicode URL overflow',
        source_url: expandedUnicodeUrl,
      }
    );
    assert.equal(expandedUrlRes.ok, false);
    if (!expandedUrlRes.ok) {
      assert.equal(expandedUrlRes.status, 400);
      assert.equal(expandedUrlRes.code, 'INVALID_INPUT');
    }
    assert.deepEqual(
      touchedTables,
      [],
      'Percent-expanded >2048 URL must be rejected before any DB call or profile provisioning'
    );
    resetReviewRequestsTestOverrides();
  }

  // 6e-create-race. createReviewRequest reconciles watcher_count even after successful initial seed (concurrent watch during create)
  {
    let storedCount = 1;
    const concurrentCreateClient = {
      from(table: string) {
        let mode: 'select' | 'insert' | 'update' = 'select';
        let selectOpts: { head?: boolean } | undefined;
        let payload: Record<string, unknown> | null = null;
        const eqs: Array<[string, unknown]> = [];
        const run = async () => {
          if (table === 'reviewer_profile_bindings') {
            return { data: { profile_id: profileId }, error: null };
          }
          if (table === 'review_requests' && mode === 'insert') {
            return {
              data: {
                id: requestId,
                requester_profile_id: profileId,
                item_id: null,
                requested_title: 'Concurrent watch on create',
                source_url: null,
                category_slug: null,
                question_note: null,
                bounty_rate: 0,
                watcher_count: 1,
                status: 'open',
                fulfilled_review_id: null,
                created_at: '2026-12-12T00:00:00.000Z',
              },
              error: null,
            };
          }
          if (table === 'reviewer_profiles' && mode === 'select') {
            return { data: null, error: null };
          }
          if (table === 'review_request_watchers' && mode === 'insert') {
            return { data: null, error: null };
          }
          if (table === 'review_requests' && mode === 'select') {
            return { data: { watcher_count: storedCount }, error: null };
          }
          if (
            table === 'review_request_watchers' &&
            mode === 'select' &&
            selectOpts?.head
          ) {
            // Another user watched before our seed finished -> 2 live watchers
            return { data: null, error: null, count: 2 };
          }
          if (table === 'review_requests' && mode === 'update') {
            const expected = Number(
              eqs.find(([c]) => c === 'watcher_count')?.[1]
            );
            const next = Number(payload?.watcher_count);
            if (storedCount === expected) {
              storedCount = next;
              return { data: [{ watcher_count: next }], error: null };
            }
            return { data: [], error: null };
          }
          return { data: null, error: null };
        };
        const q: Record<string, unknown> = {
          select(_cols: string, opts?: { head?: boolean }) {
            selectOpts = opts;
            return q;
          },
          insert(v: Record<string, unknown>) {
            mode = 'insert';
            payload = v;
            return q;
          },
          update(v: Record<string, unknown>) {
            mode = 'update';
            payload = v;
            return q;
          },
          eq(c: string, v: unknown) {
            eqs.push([c, v]);
            return q;
          },
          maybeSingle: () => run(),
          single: () => run(),
          then(onfulfilled?: (v: unknown) => unknown) {
            return run().then(onfulfilled);
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: concurrentCreateClient });

    const res = await createReviewRequest(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      { requested_title: 'Concurrent watch on create' }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.watching, true);
      assert.equal(res.request.watcher_count, 2);
    }
    assert.equal(
      storedCount,
      2,
      'createReviewRequest must reconcile watcher_count to 2 when another user watched during creation'
    );
    resetReviewRequestsTestOverrides();
  }

  // 6e-probe. isReviewRequestsWriteAvailable probes reviewer_profile_bindings and fails closed on revoked credentials
  {
    assert.equal(await isReviewRequestsWriteAvailable({ client: null }), false);
    const revokedClient = {
      from() {
        const q: Record<string, unknown> = {
          select: () => q,
          async limit() {
            return {
              data: null,
              error: { code: '42501', message: 'permission denied' },
            };
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    assert.equal(
      await isReviewRequestsWriteAvailable({ client: revokedClient }),
      false
    );
    const okClient = {
      from(table: string) {
        assert.equal(table, 'reviewer_profile_bindings');
        const q: Record<string, unknown> = {
          select: () => q,
          async limit() {
            return { data: [], error: null };
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    assert.equal(
      await isReviewRequestsWriteAvailable({ client: okClient }),
      true
    );
  }

  // 6e-probe-outage. getReviewRequestsWriteAvailabilityResult separates transient outages from missing schema/config and never poisons cache (DOS/Rate#4923)
  {
    assert.deepEqual(
      await getReviewRequestsWriteAvailabilityResult({ client: null }),
      { enabled: false, degraded: false }
    );

    const makeRealSupabaseProbeClient = (
      responder: () => Promise<Response>
    ): ReviewRequestsSchemaClient =>
      createClient('https://stub.supabase.test', 'service-role-test-key', {
        global: {
          fetch: (async () => responder()) as typeof globalThis.fetch,
        },
      }).schema('rate') as unknown as ReviewRequestsSchemaClient;

    // Missing schema & revoked permission errors -> non-degraded false
    for (const code of ['PGRST205', '42P01', '42703', 'PGRST204', '42501']) {
      const client = makeRealSupabaseProbeClient(
        async () =>
          new Response(
            JSON.stringify({ code, message: `non-outage ${code}` }),
            {
              status: code === '42501' ? 403 : 404,
              headers: { 'content-type': 'application/json' },
            }
          )
      );
      assert.deepEqual(
        await getReviewRequestsWriteAvailabilityResult({ client }),
        { enabled: false, degraded: false },
        `${code} must return non-degraded false`
      );
    }

    // Revoked/rotated admin key & code-less HTTP 401/403/404 responses on real @supabase/supabase-js
    // (HTTP status lives on top-level res.status, not res.error.status) -> non-degraded false
    const authAndMissingHttpCases: Array<[string, () => Promise<Response>]> = [
      [
        '401-invalid-api-key',
        async () =>
          new Response(
            JSON.stringify({
              message: 'Invalid API key',
              hint: 'Double check your Supabase key',
            }),
            { status: 401, headers: { 'content-type': 'application/json' } }
          ),
      ],
      [
        '401-PGRST301',
        async () =>
          new Response(
            JSON.stringify({
              code: 'PGRST301',
              message: 'JWT expired',
            }),
            { status: 401, headers: { 'content-type': 'application/json' } }
          ),
      ],
      [
        '403-codeless',
        async () =>
          new Response(JSON.stringify({ message: 'Forbidden' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          }),
      ],
      [
        '404-codeless',
        async () =>
          new Response(JSON.stringify({ message: 'Not Found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      ],
    ];
    for (const [label, responder] of authAndMissingHttpCases) {
      const client = makeRealSupabaseProbeClient(responder);
      assert.deepEqual(
        await getReviewRequestsWriteAvailabilityResult({ client }),
        { enabled: false, degraded: false },
        `${label} must return non-degraded false`
      );
    }

    // Transient DB outages (57014, PGRST002, HTTP 503, network throw) -> degraded true, legacy boolean stays false
    const transientResponders: Array<[string, () => Promise<Response>]> = [
      [
        '57014',
        async () =>
          new Response(
            JSON.stringify({
              code: '57014',
              message: 'canceling statement due to statement timeout',
            }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          ),
      ],
      [
        'PGRST002',
        async () =>
          new Response(
            JSON.stringify({
              code: 'PGRST002',
              message:
                'Could not query the database for the schema cache. Retrying.',
            }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          ),
      ],
      ['http502', async () => new Response('Bad Gateway', { status: 502 })],
      [
        'network',
        async () => {
          throw new TypeError('fetch failed');
        },
      ],
    ];
    for (const [label, responder] of transientResponders) {
      const client = makeRealSupabaseProbeClient(responder);
      assert.deepEqual(
        await getReviewRequestsWriteAvailabilityResult({ client }),
        { enabled: false, degraded: true },
        `${label} must report degraded: true`
      );
      assert.equal(await isReviewRequestsWriteAvailable({ client }), false);
    }

    // Explicit HTTP 503 status error object also reports degraded: true
    assert.deepEqual(
      await getReviewRequestsWriteAvailabilityResult({
        client: makeErrorClient({
          status: 503,
          message: 'Service Unavailable',
        }),
      }),
      { enabled: false, degraded: true }
    );

    // Cache non-poisoning under default cache path (both runtime URL and CI placeholder URL)
    try {
      for (const testUrl of [
        'https://stub-cache.supabase.test',
        'https://example.supabase.co',
      ]) {
        resetPlacePhotosTestOverrides();
        resetReviewRequestsTestOverrides();

        let callCount = 0;
        let failFirst = true;
        const stubAdminClient = createClient(testUrl, 'service-role-test-key', {
          global: {
            fetch: (async () => {
              callCount += 1;
              if (failFirst) {
                return new Response(
                  JSON.stringify({
                    code: '57014',
                    message: 'canceling statement due to statement timeout',
                  }),
                  {
                    status: 500,
                    headers: { 'content-type': 'application/json' },
                  }
                );
              }
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }) as typeof globalThis.fetch,
          },
        });
        setPlacePhotosTestOverrides({
          adminClient: stubAdminClient as never,
        });

        // First call fails transiently (legacy boolean caller must NOT poison cache either)
        assert.equal(await isReviewRequestsWriteAvailable(), false);
        assert.equal(callCount, 1);

        // Second call still degraded -> still not cached
        assert.deepEqual(await getReviewRequestsWriteAvailabilityResult(), {
          enabled: false,
          degraded: true,
        });
        assert.equal(callCount, 2);

        // DB recovers -> third call probes live and succeeds immediately
        failFirst = false;
        assert.deepEqual(await getReviewRequestsWriteAvailabilityResult(), {
          enabled: true,
          degraded: false,
        });
        assert.equal(callCount, 3);

        // Fourth call served from cache without hitting fetch again
        assert.deepEqual(await getReviewRequestsWriteAvailabilityResult(), {
          enabled: true,
          degraded: false,
        });
        assert.equal(callCount, 3);
      }
    } finally {
      resetPlacePhotosTestOverrides();
      resetReviewRequestsTestOverrides();
    }
  }

  // 6g. listCallerWatchedRequestIds returns watched IDs for bound caller and empty (without provisioning) for unbound caller
  {
    const unboundCalls: string[] = [];
    const unboundClient = {
      from(table: string) {
        unboundCalls.push(table);
        const q: Record<string, unknown> = {
          select: () => q,
          eq: () => q,
          in: () => q,
          async maybeSingle() {
            return { data: null, error: null };
          },
        };
        return q;
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({ adminClient: unboundClient });

    const unboundRes = await listCallerWatchedRequestIds({ userId }, [
      requestId,
    ]);
    assert.equal(unboundRes.ok, true);
    if (unboundRes.ok) {
      assert.deepEqual(unboundRes.watchedIds, []);
    }
    assert.deepEqual(
      unboundCalls,
      ['reviewer_profile_bindings'],
      'Unbound caller lookup must not provision a reviewer profile'
    );

    const invalidIdsRes = await listCallerWatchedRequestIds({ userId }, [
      'not-a-uuid',
    ]);
    assert.equal(invalidIdsRes.ok, false);
    if (!invalidIdsRes.ok) {
      assert.equal(invalidIdsRes.status, 400);
    }
    resetReviewRequestsTestOverrides();
  }

  // 6f. toggleReviewRequestWatch handles concurrent 23505 insert idempotently
  {
    const mock = makeStatefulAdminClient({
      bindingProfileId: profileId,
      existingWatcher: false,
      insertWatchError: { code: '23505', message: 'duplicate key' },
      watcherCountAfter: 3,
    });
    setReviewRequestsTestOverrides({ adminClient: mock.client });

    const res = await toggleReviewRequestWatch(
      { userId, rateClient: makeForbiddenCallerRateClient() },
      requestId
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.watching, true);
      assert.equal(res.watcherCount, 3);
    }
    resetReviewRequestsTestOverrides();
  }

  // 6h. listReviewRequests degraded flag & auxiliary query warning semantics (DOS/Rate#4063)
  {
    const sampleRequestRow = {
      id: requestId,
      requester_profile_id: profileId,
      item_id: null,
      requested_title: 'Sony WH-1000XM6',
      source_url: 'https://shopee.vn/sony-wh-1000xm6',
      category_slug: 'audio',
      question_note: 'How is the mic quality?',
      bounty_rate: 0,
      watcher_count: 7,
      status: 'open',
      fulfilled_review_id: null,
      created_at: '2026-12-10T02:00:00.000Z',
    };
    const topProfileRow = {
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      slug: 'top-reviewer',
      display_name: 'Top Reviewer',
      rank_tier: 'gold',
      level: 20,
      identity_level: 2,
    };
    const requesterProfileRow = {
      id: profileId,
      slug: 'requester-one',
      display_name: 'Requester One',
      rank_tier: 'silver',
      level: 5,
      identity_level: 1,
    };

    function makeListMockClient(opts: {
      listMode?:
        'ok' | 'error' | 'missing_schema' | 'throw' | 'throw_missing_schema';
      openCountMode?: 'ok' | 'error' | 'reject';
      topMode?: 'ok' | 'error' | 'reject';
      profMode?: 'ok' | 'error' | 'throw';
    }): ReviewRequestsSchemaClient {
      return {
        from(table: string) {
          if (table === 'review_requests' && opts.listMode === 'throw') {
            throw new Error('simulated transport throw on review_requests');
          }
          if (
            table === 'review_requests' &&
            opts.listMode === 'throw_missing_schema'
          ) {
            throw Object.assign(
              new Error('relation "rate.review_requests" does not exist'),
              { code: '42P01' }
            );
          }
          let isHead = false;
          let hasIn = false;
          const run = () => {
            if (table === 'review_requests' && isHead) {
              if (opts.openCountMode === 'reject') {
                return Promise.reject(new Error('open count transport drop'));
              }
              if (opts.openCountMode === 'error') {
                return Promise.resolve({
                  data: null,
                  error: { code: '57014', message: 'statement timeout' },
                  count: null,
                });
              }
              return Promise.resolve({ data: null, error: null, count: 42 });
            }
            if (table === 'review_requests') {
              if (opts.listMode === 'missing_schema') {
                return Promise.resolve({
                  data: null,
                  error: {
                    code: 'PGRST205',
                    message: 'Could not find the table in schema cache',
                  },
                  count: null,
                });
              }
              if (opts.listMode === 'error') {
                return Promise.resolve({
                  data: null,
                  error: { code: '57014', message: 'primary list timeout' },
                  count: null,
                });
              }
              return Promise.resolve({
                data: [sampleRequestRow],
                error: null,
                count: 1,
              });
            }
            if (table === 'reviewer_profiles' && hasIn) {
              if (opts.profMode === 'throw') {
                return Promise.reject(new Error('profile batch lookup threw'));
              }
              if (opts.profMode === 'error') {
                return Promise.resolve({
                  data: null,
                  error: { code: '57014', message: 'profiles lookup timeout' },
                  count: null,
                });
              }
              return Promise.resolve({
                data: [requesterProfileRow],
                error: null,
              });
            }
            if (table === 'reviewer_profiles') {
              if (opts.topMode === 'reject') {
                return Promise.reject(new Error('top respondents threw'));
              }
              if (opts.topMode === 'error') {
                return Promise.resolve({
                  data: null,
                  error: { code: '57014', message: 'top respondents timeout' },
                  count: null,
                });
              }
              return Promise.resolve({
                data: [topProfileRow],
                error: null,
              });
            }
            return Promise.resolve({ data: [], error: null, count: 0 });
          };
          const builder: Record<string, unknown> = {
            select(_cols: string, selectOpts?: { head?: boolean }) {
              if (selectOpts?.head) isHead = true;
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
            maybeSingle: () => run(),
            single: () => run(),
            then(
              onFulfilled?: (v: unknown) => unknown,
              onRejected?: (e: unknown) => unknown
            ) {
              return run().then(onFulfilled, onRejected);
            },
          };
          return builder;
        },
      } as unknown as ReviewRequestsSchemaClient;
    }

    const captureWarns = async <T>(
      fn: () => Promise<T>
    ): Promise<{ result: T; warns: string[] }> => {
      const origError = console.error;
      const warns: string[] = [];
      console.error = (...args: unknown[]) => {
        const line = args.map(String).join(' ');
        if (line.includes('"level":"warn"')) {
          warns.push(line);
        }
      };
      try {
        const result = await fn();
        return { result, warns };
      } finally {
        console.error = origError;
      }
    };

    // Healthy read -> schemaReady: true, degraded: false, zero warnings
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({ sort: 'hot', client: makeListMockClient({}) })
      );
      assert.equal(result.ok, true);
      assert.equal(result.schemaReady, true);
      assert.equal(result.degraded, false);
      assert.equal(result.totalOpenCount, 42);
      assert.equal(result.topRespondents.length, 1);
      assert.equal(result.requests.length, 1);
      assert.equal(result.requests[0]?.requester?.slug, 'requester-one');
      assert.equal(warns.length, 0);
    }

    // Missing client -> schemaReady: false, degraded: true
    {
      const listed = await listReviewRequests({ sort: 'hot', client: null });
      assert.equal(listed.ok, true);
      assert.equal(listed.schemaReady, false);
      assert.equal(listed.degraded, true);
    }

    // Transient primary list query error -> schemaReady: true, degraded: true, warning logged
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({ listMode: 'error' }),
        })
      );
      assert.equal(result.schemaReady, true);
      assert.equal(result.degraded, true);
      assert.deepEqual(result.requests, []);
      assert.ok(
        warns.some((w) => w.includes('listReviewRequests query error'))
      );
    }

    // Genuine missing-relation primary query error -> schemaReady: false, degraded: true, zero warnings
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({ listMode: 'missing_schema' }),
        })
      );
      assert.equal(result.schemaReady, false);
      assert.equal(result.degraded, true);
      assert.deepEqual(result.requests, []);
      assert.equal(warns.length, 0);
    }

    // Caught transient throw on primary query -> schemaReady: true, degraded: true, warning logged
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({ listMode: 'throw' }),
        })
      );
      assert.equal(result.schemaReady, true);
      assert.equal(result.degraded, true);
      assert.deepEqual(result.requests, []);
      assert.ok(
        warns.some((w) => w.includes('listReviewRequests failed open'))
      );
    }

    // Caught missing-relation throw on primary query -> schemaReady: false, degraded: true, zero warnings
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({ listMode: 'throw_missing_schema' }),
        })
      );
      assert.equal(result.schemaReady, false);
      assert.equal(result.degraded, true);
      assert.deepEqual(result.requests, []);
      assert.equal(warns.length, 0);
    }

    // Auxiliary openCountRes.error -> schemaReady: true, degraded: true, warns, falls back count
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({ openCountMode: 'error' }),
        })
      );
      assert.equal(result.schemaReady, true);
      assert.equal(result.degraded, true);
      assert.equal(result.requests.length, 1);
      assert.equal(result.totalOpenCount, 1);
      assert.ok(
        warns.some((w) =>
          w.includes('listReviewRequests openCount query error')
        )
      );
    }

    // Auxiliary topRes.error -> schemaReady: true, degraded: true, warns, keeps requests
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({ topMode: 'error' }),
        })
      );
      assert.equal(result.schemaReady, true);
      assert.equal(result.degraded, true);
      assert.equal(result.requests.length, 1);
      assert.deepEqual(result.topRespondents, []);
      assert.ok(
        warns.some((w) =>
          w.includes('listReviewRequests topRespondents query error')
        )
      );
    }

    // Auxiliary profRes.error -> schemaReady: true, degraded: true, warns, keeps requests with null requester
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({ profMode: 'error' }),
        })
      );
      assert.equal(result.schemaReady, true);
      assert.equal(result.degraded, true);
      assert.equal(result.requests.length, 1);
      assert.equal(result.requests[0]?.requester, null);
      assert.ok(
        warns.some((w) =>
          w.includes('listReviewRequests requester profiles query error')
        )
      );
    }

    // Auxiliary profRes throw -> schemaReady: true, degraded: true, warns, keeps requests
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({ profMode: 'throw' }),
        })
      );
      assert.equal(result.schemaReady, true);
      assert.equal(result.degraded, true);
      assert.equal(result.requests.length, 1);
      assert.equal(result.requests[0]?.requester, null);
      assert.ok(
        warns.some((w) =>
          w.includes('listReviewRequests requester profiles query threw')
        )
      );
    }

    // Auxiliary openCount/top rejection -> schemaReady: true, degraded: true, warns, keeps primary requests
    {
      const { result, warns } = await captureWarns(() =>
        listReviewRequests({
          sort: 'hot',
          client: makeListMockClient({
            openCountMode: 'reject',
            topMode: 'reject',
          }),
        })
      );
      assert.equal(result.schemaReady, true);
      assert.equal(result.degraded, true);
      assert.equal(result.requests.length, 1);
      assert.equal(result.totalOpenCount, 1);
      assert.deepEqual(result.topRespondents, []);
      assert.ok(warns.length >= 2);
    }
  }

  resetReviewRequestsRateLimitersForTests();
  console.log('✅ review-requests server suite passed');
}

void runAsyncTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
