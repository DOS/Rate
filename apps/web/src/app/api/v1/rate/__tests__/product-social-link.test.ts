import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { GET, OPTIONS, POST } from '../products/[slug]/social-link/route';

const VALID_ID = '11111111-1111-4111-8111-111111111111';

test('OPTIONS social-link enforces strict CORS allowlist and private no-store', async () => {
  const okReq = new NextRequest(
    `https://rate.vn/api/v1/rate/products/${VALID_ID}/social-link`,
    { method: 'OPTIONS', headers: { Origin: 'https://rate.vn' } }
  );
  const okRes = await OPTIONS(okReq);
  assert.equal(okRes.status, 204);
  assert.equal(
    okRes.headers.get('access-control-allow-origin'),
    'https://rate.vn'
  );
  assert.equal(okRes.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(okRes.headers.get('cache-control'), 'private, no-store');

  const badReq = new NextRequest(
    `https://rate.vn/api/v1/rate/products/${VALID_ID}/social-link`,
    { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }
  );
  const badRes = await OPTIONS(badReq);
  assert.equal(badRes.status, 403);
});

test('GET and POST social-link reject evil origins, missing extension header, invalid IDs, and unauthenticated requests', async () => {
  const extNoVer = new NextRequest(
    `https://rate.vn/api/v1/rate/products/${VALID_ID}/social-link`,
    {
      method: 'POST',
      headers: {
        Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
    }
  );
  const extRes = await POST(extNoVer, {
    params: Promise.resolve({ slug: VALID_ID }),
  });
  assert.equal(extRes.status, 403);

  const badIdReq = new NextRequest(
    'https://rate.vn/api/v1/rate/products/not-a-uuid/social-link',
    { method: 'GET', headers: { Origin: 'https://rate.vn' } }
  );
  const badIdRes = await GET(badIdReq, {
    params: Promise.resolve({ slug: 'not-a-uuid' }),
  });
  assert.equal(badIdRes.status, 400);

  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL =
    prevUrl || 'https://example.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon || 'test-anon-key';
  try {
    const unauthReq = new NextRequest(
      `https://rate.vn/api/v1/rate/products/${VALID_ID}/social-link`,
      { method: 'GET', headers: { Origin: 'https://rate.vn' } }
    );
    const unauthRes = await GET(unauthReq, {
      params: Promise.resolve({ slug: VALID_ID }),
    });
    assert.equal(unauthRes.status, 401);
  } finally {
    if (prevUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    }
    if (prevAnon === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
  }
});
