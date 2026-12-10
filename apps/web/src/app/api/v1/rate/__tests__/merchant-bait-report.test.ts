import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';

process.env.NEXT_PUBLIC_SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'anon-test-key';

const VALID_MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function assertPrivateNoStore(res: Response, label: string) {
  const cc = (res.headers.get('cache-control') || '').toLowerCase();
  assert.ok(
    cc.includes('private') && cc.includes('no-store'),
    `${label}: expected private, no-store, got "${cc}"`
  );
}

test('OPTIONS bait-report enforces strict CORS allowlist and private no-store', async () => {
  const { OPTIONS } = await import('../merchants/[id]/bait-report/route');

  const webRes = await OPTIONS(
    new NextRequest(
      `https://rate.vn/api/v1/rate/merchants/${VALID_MERCHANT_ID}/bait-report`,
      { method: 'OPTIONS', headers: { Origin: 'https://rate.vn' } }
    )
  );
  assert.equal(webRes.status, 204);
  assertPrivateNoStore(webRes, 'OPTIONS web');
  assert.equal(
    webRes.headers.get('access-control-allow-origin'),
    'https://rate.vn'
  );
  assert.equal(webRes.headers.get('access-control-allow-credentials'), 'true');

  const extRes = await OPTIONS(
    new NextRequest(
      `https://rate.vn/api/v1/rate/merchants/${VALID_MERCHANT_ID}/bait-report`,
      { method: 'OPTIONS', headers: { Origin: EXT_ORIGIN } }
    )
  );
  assert.equal(extRes.status, 204);
  assertPrivateNoStore(extRes, 'OPTIONS extension');
  assert.equal(extRes.headers.get('access-control-allow-origin'), EXT_ORIGIN);

  const evilRes = await OPTIONS(
    new NextRequest(
      `https://rate.vn/api/v1/rate/merchants/${VALID_MERCHANT_ID}/bait-report`,
      { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }
    )
  );
  assert.equal(evilRes.status, 403);
  assertPrivateNoStore(evilRes, 'OPTIONS evil');
  assert.equal(evilRes.headers.get('access-control-allow-origin'), null);
});

test('GET and POST bait-report reject unknown origins, missing extension header, invalid IDs, and unauthenticated requests', async () => {
  const { GET, POST } = await import('../merchants/[id]/bait-report/route');

  const evilPost = await POST(
    new NextRequest(
      `https://rate.vn/api/v1/rate/merchants/${VALID_MERCHANT_ID}/bait-report`,
      {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'messaged_out_of_stock' }),
      }
    ),
    { params: Promise.resolve({ id: VALID_MERCHANT_ID }) }
  );
  assert.equal(evilPost.status, 403);
  assertPrivateNoStore(evilPost, 'POST evil origin');

  const extMissingHeader = await POST(
    new NextRequest(
      `https://rate.vn/api/v1/rate/merchants/${VALID_MERCHANT_ID}/bait-report`,
      {
        method: 'POST',
        headers: {
          Origin: EXT_ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'messaged_out_of_stock' }),
      }
    ),
    { params: Promise.resolve({ id: VALID_MERCHANT_ID }) }
  );
  assert.equal(extMissingHeader.status, 400);
  assertPrivateNoStore(extMissingHeader, 'POST extension missing version');

  const badIdGet = await GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/merchants/not-a-uuid/bait-report',
      { method: 'GET' }
    ),
    { params: Promise.resolve({ id: 'not-a-uuid' }) }
  );
  assert.equal(badIdGet.status, 400);
  assertPrivateNoStore(badIdGet, 'GET bad id');

  const unauthPost = await POST(
    new NextRequest(
      `https://rate.vn/api/v1/rate/merchants/${VALID_MERCHANT_ID}/bait-report`,
      {
        method: 'POST',
        headers: {
          Origin: 'https://rate.vn',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'messaged_out_of_stock' }),
      }
    ),
    { params: Promise.resolve({ id: VALID_MERCHANT_ID }) }
  );
  assert.equal(unauthPost.status, 401);
  assertPrivateNoStore(unauthPost, 'POST unauth');
});
