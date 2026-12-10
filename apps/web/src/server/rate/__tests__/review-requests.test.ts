import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createReviewRequest,
  isValidUuid,
  listReviewRequests,
  normalizeRequestSort,
  parseRequestSourceUrl,
  sanitizeRequestInput,
  toggleReviewRequestWatch,
} from '../review-requests';

function makeErrorClient(error: Record<string, unknown>) {
  const result = Promise.resolve({ data: null, error, count: null });
  const builder: Record<string, unknown> = {};
  const chainMethods = [
    'select',
    'insert',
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
  assert.ok(encodedControls, 'URL with percent-encoded controls should parse safely');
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
    { code: '42P01', message: 'relation "rate.review_requests" does not exist' },
  ];

  for (const err of missingTableErrors) {
    const client = makeErrorClient(err);

    const listed = await listReviewRequests({ sort: 'hot', client });
    assert.equal(listed.ok, true);
    assert.equal(listed.schemaReady, false);
    assert.deepEqual(listed.requests, []);
    assert.equal(listed.totalOpenCount, 0);

    const created = await createReviewRequest(
      { userId: '00000000-0000-0000-0000-000000000001', rateClient: client },
      { requested_title: 'Breville Barista Express', bounty_rate: 20 }
    );
    assert.equal(created.ok, false);
    if (!created.ok) {
      assert.equal(created.status, 503);
      assert.equal(created.code, 'SCHEMA_NOT_READY');
    }

    const watched = await toggleReviewRequestWatch(
      { userId: '00000000-0000-0000-0000-000000000001', rateClient: client },
      '11111111-2222-3333-4444-555555555555'
    );
    assert.equal(watched.ok, false);
    if (!watched.ok) {
      assert.equal(watched.status, 503);
      assert.equal(watched.code, 'SCHEMA_NOT_READY');
    }
  }

  // Invalid UUID on watch returns 400
  const invalidWatch = await toggleReviewRequestWatch(
    {
      userId: '00000000-0000-0000-0000-000000000001',
      rateClient: makeErrorClient({ code: 'PGRST205' }),
    },
    'bad-id'
  );
  assert.equal(invalidWatch.ok, false);
  if (!invalidWatch.ok) {
    assert.equal(invalidWatch.status, 400);
  }

  // Guard: public listReviewRequests must never query reviewer_profile_bindings or user_id
  const source = readFileSync(
    join(__dirname, '..', 'review-requests.ts'),
    'utf8'
  );
  const listFnStart = source.indexOf('export async function listReviewRequests');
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

  // 6. Per-user profile_id scoping on createReviewRequest & toggleReviewRequestWatch
  interface RecordedCall {
    table: string;
    op: 'select' | 'insert' | 'delete';
    payload?: Record<string, unknown>;
    eqs: Array<[string, unknown]>;
  }

  function makeStatefulWriteClient(opts: {
    bindingProfileId: string | null;
    existingWatcher: boolean;
    failCountRead?: boolean;
    watcherCountAfter?: number;
  }) {
    const calls: RecordedCall[] = [];
    return {
      calls,
      client: {
        from(table: string) {
          const call: RecordedCall = { table, op: 'select', eqs: [] };
          calls.push(call);
          const execute = () => {
            if (table === 'reviewer_profile_bindings') {
              return Promise.resolve({
                data: opts.bindingProfileId
                  ? { profile_id: opts.bindingProfileId }
                  : null,
                error: null,
              });
            }
            if (table === 'reviewer_profiles') {
              return Promise.resolve({
                data: opts.bindingProfileId
                  ? {
                      id: opts.bindingProfileId,
                      slug: 'minh-khoa',
                      display_name: 'Minh Khoa N.',
                      rank_tier: 'gold',
                      level: 14,
                      identity_level: 'phone',
                    }
                  : null,
                error: null,
              });
            }
            if (table === 'review_requests' && call.op === 'insert') {
              return Promise.resolve({
                data: {
                  id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                  requester_profile_id: call.payload?.requester_profile_id ?? null,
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
              if (opts.failCountRead) {
                return Promise.resolve({
                  data: null,
                  error: { code: '57014', message: 'statement timeout' },
                });
              }
              return Promise.resolve({
                data: { watcher_count: opts.watcherCountAfter ?? 5 },
                error: null,
              });
            }
            if (table === 'review_request_watchers') {
              if (call.op === 'select') {
                return Promise.resolve({
                  data: opts.existingWatcher
                    ? { request_id: '11111111-2222-3333-4444-555555555555' }
                    : null,
                  error: null,
                });
              }
              return Promise.resolve({ data: null, error: null });
            }
            return Promise.resolve({ data: null, error: null });
          };

          const builder: Record<string, unknown> = {
            select() {
              return builder;
            },
            insert(values: Record<string, unknown>) {
              call.op = 'insert';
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
      },
    };
  }

  const userId = '00000000-0000-0000-0000-000000000099';
  const profileId = '99999999-8888-7777-6666-555555555555';
  const requestId = '11111111-2222-3333-4444-555555555555';

  // 6a. createReviewRequest sets requester_profile_id and enriches requester
  {
    const mock = makeStatefulWriteClient({
      bindingProfileId: profileId,
      existingWatcher: false,
    });
    const res = await createReviewRequest(
      { userId, rateClient: mock.client },
      { requested_title: 'Breville Barista Express', bounty_rate: 50 }
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.request.requester_profile_id, profileId);
      assert.ok(res.request.requester, 'requester should be populated on 201');
      assert.equal(res.request.requester?.slug, 'minh-khoa');
    }
    const insertCall = mock.calls.find(
      (c) => c.table === 'review_requests' && c.op === 'insert'
    );
    assert.equal(insertCall?.payload?.requester_profile_id, profileId);
  }

  // 6b. Missing reviewer_profile_bindings returns 403 PROFILE_REQUIRED
  {
    const mock = makeStatefulWriteClient({
      bindingProfileId: null,
      existingWatcher: false,
    });
    const res = await createReviewRequest(
      { userId, rateClient: mock.client },
      { requested_title: 'Breville Barista Express' }
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 403);
      assert.equal(res.code, 'PROFILE_REQUIRED');
    }
  }

  // 6c. toggleReviewRequestWatch (watch) inserts with profile_id and preserves watcherCount: null on count read failure
  {
    const mock = makeStatefulWriteClient({
      bindingProfileId: profileId,
      existingWatcher: false,
      failCountRead: true,
    });
    const res = await toggleReviewRequestWatch(
      { userId, rateClient: mock.client },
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
      (c) => c.table === 'review_request_watchers' && c.op === 'select'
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
  }

  // 6d. toggleReviewRequestWatch (unwatch) scopes delete by both request_id and profile_id
  {
    const mock = makeStatefulWriteClient({
      bindingProfileId: profileId,
      existingWatcher: true,
      watcherCountAfter: 46,
    });
    const res = await toggleReviewRequestWatch(
      { userId, rateClient: mock.client },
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
  }

  console.log('✅ review-requests server suite passed');
}

void runAsyncTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
