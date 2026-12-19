import assert from 'node:assert/strict';
import {
  handleEmailUnsubscribeGet,
  handleEmailUnsubscribePost,
} from '../email-unsubscribe-handler';
import {
  signEmailUnsubscribeToken,
  verifyEmailUnsubscribeWebhookSignature,
} from '../email-unsubscribe-token';

const TEST_SECRET = ['a1b2c3d4', 'e5f60718'].join('').repeat(2);
const TEST_USER_ID = '11111111-2222-4333-8444-555555555555';
const WEBHOOK_URL =
  'https://example-project.supabase.co/functions/v1/rate-email-unsubscribe';
const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];
const PRIVATE_DNS_LOOKUP = async () => [{ address: '127.0.0.1', family: 4 }];
const ALLOW_ALL_LIMITER = { allow: () => true };

function makeValidToken(
  purpose: 'onboarding' | 'marketing' = 'onboarding'
): string {
  return signEmailUnsubscribeToken(
    {
      uid: TEST_USER_ID,
      purpose,
      iat: 1_766_000_000,
    },
    TEST_SECRET
  );
}

function makeEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    APP_PUBLIC_URL: 'https://rate.vn',
    RATE_EMAIL_UNSUBSCRIBE_SECRET: TEST_SECRET,
    RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: WEBHOOK_URL,
    ...overrides,
  };
}

async function runTests() {
  const token = makeValidToken();

  // 1. GET is scanner-safe: verifies token, NEVER calls webhook fetch, redirects 303 cleanly
  for (const [localeParam, expectedPath, expectedLang] of [
    ['vi', '/vi/email/unsubscribed', null],
    ['en', '/en/email/unsubscribed', null],
    ['cs', '/email/unsubscribed', 'cs'],
    ['', '/email/unsubscribed', null],
  ] as const) {
    let fetchCalled = false;
    const reqUrl = new URL('https://rate.vn/api/v1/rate/email/unsubscribe');
    reqUrl.searchParams.set('token', token);
    if (localeParam) reqUrl.searchParams.set('locale', localeParam);

    const res = await handleEmailUnsubscribeGet(
      new Request(reqUrl.toString()),
      {
        env: makeEnv(),
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(fetchCalled, false);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const location = res.headers.get('location') ?? '';
    const parsedLocation = new URL(location);
    assert.equal(parsedLocation.origin, 'https://rate.vn');
    assert.equal(parsedLocation.pathname, expectedPath);
    assert.equal(parsedLocation.searchParams.get('token'), token);
    assert.equal(parsedLocation.searchParams.get('lang'), expectedLang);
    // Zero email PII in redirect URL
    assert.equal(location.includes('@'), false);
  }

  // 2. GET rejects tampered token with 400 and missing secret with 503
  {
    const res = await handleEmailUnsubscribeGet(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token + 'x')}`
      ),
      { env: makeEnv() }
    );
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  {
    const res = await handleEmailUnsubscribeGet(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`
      ),
      { env: makeEnv({ RATE_EMAIL_UNSUBSCRIBE_SECRET: '' }) }
    );
    assert.equal(res.status, 503);
  }

  // 3. POST RFC 8058 One-Click form-urlencoded -> verifies token, signs webhook with rate-email-unsub-webhook-v1., returns 200
  {
    let webhookCalledUrl = '';
    let webhookBody = '';
    let webhookSig = '';
    const req = new Request(
      `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'List-Unsubscribe=One-Click',
      }
    );
    const res = await handleEmailUnsubscribePost(req, {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: PUBLIC_DNS_LOOKUP,
      nowIso: () => '2026-12-19T12:00:00.000Z',
      fetchImpl: async (url, init) => {
        webhookCalledUrl = String(url);
        webhookBody = String(init?.body ?? '');
        const headers = init?.headers as Record<string, string>;
        webhookSig = headers['X-Rate-Unsubscribe-Signature'] ?? '';
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(webhookCalledUrl, WEBHOOK_URL);
    assert.equal(
      verifyEmailUnsubscribeWebhookSignature(
        webhookBody,
        webhookSig,
        TEST_SECRET
      ),
      true
    );
    assert.deepEqual(JSON.parse(webhookBody), {
      uid: TEST_USER_ID,
      purpose: 'onboarding',
      unsubscribedAt: '2026-12-19T12:00:00.000Z',
    });
    const json = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(json, {
      ok: true,
      unsubscribed: true,
      purpose: 'onboarding',
    });
  }

  // 4. POST RFC 8058 One-Click multipart/form-data
  {
    const boundary = '----RateTestBoundary';
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="List-Unsubscribe"',
      '',
      'One-Click',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const req = new Request(
      `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
      }
    );
    const res = await handleEmailUnsubscribePost(req, {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: PUBLIC_DNS_LOOKUP,
      fetchImpl: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(res.status, 200);
  }

  // 5. POST same-origin JSON confirm button succeeds; cross-site JSON rejected 403
  {
    const sameOriginReq = new Request(
      'https://rate.vn/api/v1/rate/email/unsubscribe',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://rate.vn',
          Host: 'rate.vn',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ token }),
      }
    );
    const okRes = await handleEmailUnsubscribePost(sameOriginReq, {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: PUBLIC_DNS_LOOKUP,
      fetchImpl: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(okRes.status, 200);

    const crossSiteReq = new Request(
      'https://rate.vn/api/v1/rate/email/unsubscribe',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          Host: 'rate.vn',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ token }),
      }
    );
    const blockedRes = await handleEmailUnsubscribePost(crossSiteReq, {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });
    assert.equal(blockedRes.status, 403);
  }

  // 6. Fail closed (503) when webhook URL is missing or resolves to a private IP
  {
    const req = new Request(
      `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }
    );
    const missingWebhookRes = await handleEmailUnsubscribePost(req, {
      env: makeEnv({ RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL: '' }),
      rateLimiter: ALLOW_ALL_LIMITER,
    });
    assert.equal(missingWebhookRes.status, 503);

    const privateIpReq = new Request(
      `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }
    );
    const privateIpRes = await handleEmailUnsubscribePost(privateIpReq, {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: PRIVATE_DNS_LOOKUP,
    });
    assert.equal(privateIpRes.status, 503);
  }

  // 7. Webhook non-2xx -> 502 PERSIST_FAILED
  {
    const req = new Request(
      `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }
    );
    const res = await handleEmailUnsubscribePost(req, {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      dnsLookup: PUBLIC_DNS_LOOKUP,
      fetchImpl: async () => new Response('upstream error', { status: 500 }),
    });
    assert.equal(res.status, 502);
    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(json.code, 'PERSIST_FAILED');
  }

  // 8. Both IP rate limiter and per-UID rate limiter return 429
  {
    const req = new Request('https://rate.vn/api/v1/rate/email/unsubscribe', {
      method: 'POST',
    });
    const res = await handleEmailUnsubscribePost(req, {
      env: makeEnv(),
      rateLimiter: { allow: () => false },
    });
    assert.equal(res.status, 429);

    const uidReq = new Request(
      `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }
    );
    const uidRes = await handleEmailUnsubscribePost(uidReq, {
      env: makeEnv(),
      rateLimiter: ALLOW_ALL_LIMITER,
      uidRateLimiter: { allow: () => false },
    });
    assert.equal(uidRes.status, 429);
  }

  console.warn('✅ email-unsubscribe-route.test.ts passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
