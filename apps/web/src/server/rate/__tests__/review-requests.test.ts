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

  // Guard: never query reviewer_profile_bindings or leak user_id in server module
  const source = readFileSync(
    join(__dirname, '..', 'review-requests.ts'),
    'utf8'
  );
  assert.equal(
    source.includes('reviewer_profile_bindings'),
    false,
    'Public server module must never query reviewer_profile_bindings'
  );
  assert.equal(
    source.includes('user_id'),
    false,
    'Public server module must never select or leak user_id'
  );

  console.log('✅ review-requests server suite passed');
}

void runAsyncTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
