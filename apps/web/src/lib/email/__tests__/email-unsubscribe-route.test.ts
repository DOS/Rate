import assert from 'node:assert/strict';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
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
  purpose: 'onboarding' | 'marketing' = 'onboarding',
  uid: string = TEST_USER_ID
): string {
  return signEmailUnsubscribeToken(
    {
      uid,
      purpose,
      iat: 1_766_000_000,
    },
    TEST_SECRET
  );
}

function makeUuidForIndex(index: number): string {
  const suffix = index.toString(16).padStart(12, '0');
  return `11111111-2222-4333-8444-${suffix}`;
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

  // 8. Both IP rate limiter (on unverified/malformed POSTs) and per-UID rate limiter (on valid POSTs) return 429
  {
    const req = new Request('https://rate.vn/api/v1/rate/email/unsubscribe', {
      method: 'POST',
    });
    const res = await handleEmailUnsubscribePost(req, {
      env: makeEnv(),
      rateLimiter: { allow: () => false },
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('retry-after'), '60');
    assert.equal(res.headers.get('ratelimit-limit'), '120');
    assert.equal(res.headers.get('ratelimit-remaining'), '0');
    assert.equal(res.headers.get('ratelimit-reset'), '60');
    assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');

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
    assert.equal(uidRes.headers.get('cache-control'), 'no-store');
    assert.equal(uidRes.headers.get('retry-after'), '60');
    assert.equal(uidRes.headers.get('ratelimit-limit'), '20');
    assert.equal(uidRes.headers.get('ratelimit-remaining'), '0');
    assert.equal(uidRes.headers.get('ratelimit-reset'), '60');
    assert.equal(uidRes.headers.get('ratelimit-policy'), '20;w=60');
  }

  // 9. Burst valid RFC 8058 One-Click POSTs from a shared mail-provider egress IP across >120 distinct verified users succeed without IP throttling
  {
    const ipLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 120,
      maxBuckets: 1_000,
    });
    const uidLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 20,
      maxBuckets: 1_000,
    });
    const sharedProviderIp = '209.85.220.41';
    let webhookCalls = 0;

    for (let i = 1; i <= 130; i += 1) {
      const userToken = makeValidToken('onboarding', makeUuidForIndex(i));
      const req = new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(userToken)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': sharedProviderIp,
          },
          body: 'List-Unsubscribe=One-Click',
        }
      );
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ipLimiter,
        uidRateLimiter: uidLimiter,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => {
          webhookCalls += 1;
          return new Response('ok', { status: 200 });
        },
      });
      assert.equal(res.status, 200);
    }
    assert.equal(webhookCalls, 130);
    assert.equal(ipLimiter.peek(sharedProviderIp).remaining, 120);

    // Clean IP with valid RFC 8058 token succeeds via non-mutating peek without ever calling ipLimiter.allow()
    const extraToken = makeValidToken('onboarding', makeUuidForIndex(999));
    let ipAllowCalled = false;
    const resCleanPeek = await handleEmailUnsubscribePost(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(extraToken)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': sharedProviderIp,
          },
          body: 'List-Unsubscribe=One-Click',
        }
      ),
      {
        env: makeEnv(),
        rateLimiter: {
          peek: () => ({
            allowed: true,
            limit: 120,
            remaining: 120,
            resetSeconds: 60,
          }),
          allow: () => {
            ipAllowCalled = true;
            return false;
          },
        },
        uidRateLimiter: uidLimiter,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => new Response('ok', { status: 200 }),
      }
    );
    assert.equal(resCleanPeek.status, 200);
    assert.equal(ipAllowCalled, false);
  }

  // 10. Repeated invalid-token or malformed POSTs from one IP are throttled with 429
  {
    const ipLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 3,
      maxBuckets: 100,
    });
    const abusiveIp = '198.51.100.42';
    const invalidToken = `${token}tampered`;

    for (let i = 0; i < 3; i += 1) {
      const res = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(invalidToken)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'x-forwarded-for': abusiveIp,
            },
            body: 'List-Unsubscribe=One-Click',
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: ipLimiter,
          uidRateLimiter: ALLOW_ALL_LIMITER,
        }
      );
      assert.equal(res.status, 400);
    }

    const throttledInvalidRes = await handleEmailUnsubscribePost(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(invalidToken)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': abusiveIp,
          },
          body: 'List-Unsubscribe=One-Click',
        }
      ),
      {
        env: makeEnv(),
        rateLimiter: ipLimiter,
        uidRateLimiter: ALLOW_ALL_LIMITER,
      }
    );
    assert.equal(throttledInvalidRes.status, 429);
    assert.equal(throttledInvalidRes.headers.get('cache-control'), 'no-store');
    assert.equal(throttledInvalidRes.headers.get('retry-after'), '60');
    assert.equal(throttledInvalidRes.headers.get('ratelimit-limit'), '120');
    assert.equal(throttledInvalidRes.headers.get('ratelimit-remaining'), '0');
    assert.equal(throttledInvalidRes.headers.get('ratelimit-reset'), '60');
    assert.equal(
      throttledInvalidRes.headers.get('ratelimit-policy'),
      '120;w=60'
    );

    // Malformed body attempts from a second IP are also throttled after maxRequests
    const malformedIp = '198.51.100.43';
    for (let i = 0; i < 3; i += 1) {
      const res = await handleEmailUnsubscribePost(
        new Request('https://rate.vn/api/v1/rate/email/unsubscribe', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': malformedIp,
          },
          body: 'not-one-click=1',
        }),
        {
          env: makeEnv(),
          rateLimiter: ipLimiter,
          uidRateLimiter: ALLOW_ALL_LIMITER,
        }
      );
      assert.equal(res.status, 400);
    }
    const throttledMalformedRes = await handleEmailUnsubscribePost(
      new Request('https://rate.vn/api/v1/rate/email/unsubscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': malformedIp,
        },
        body: 'not-one-click=1',
      }),
      {
        env: makeEnv(),
        rateLimiter: ipLimiter,
        uidRateLimiter: ALLOW_ALL_LIMITER,
      }
    );
    assert.equal(throttledMalformedRes.status, 429);
  }

  // 11. Per-UID throttling caps repeated valid POSTs for the same user at 20/min without affecting other users on the same IP
  {
    const uidLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 20,
      maxBuckets: 100,
    });
    const sharedIp = '209.85.220.42';
    const targetToken = makeValidToken('onboarding', makeUuidForIndex(200));
    const otherToken = makeValidToken('onboarding', makeUuidForIndex(201));
    let webhookCalls = 0;

    for (let i = 0; i < 20; i += 1) {
      const res = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(targetToken)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'x-forwarded-for': sharedIp,
            },
            body: 'List-Unsubscribe=One-Click',
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: uidLimiter,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: async () => {
            webhookCalls += 1;
            return new Response('ok', { status: 200 });
          },
        }
      );
      assert.equal(res.status, 200);
    }
    assert.equal(webhookCalls, 20);

    // 21st request for the same uid returns 429 and does NOT hit the webhook
    const throttledUidRes = await handleEmailUnsubscribePost(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(targetToken)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': sharedIp,
          },
          body: 'List-Unsubscribe=One-Click',
        }
      ),
      {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: uidLimiter,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => {
          webhookCalls += 1;
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(throttledUidRes.status, 429);
    assert.equal(throttledUidRes.headers.get('cache-control'), 'no-store');
    assert.equal(throttledUidRes.headers.get('retry-after'), '60');
    assert.equal(throttledUidRes.headers.get('ratelimit-limit'), '20');
    assert.equal(throttledUidRes.headers.get('ratelimit-remaining'), '0');
    assert.equal(throttledUidRes.headers.get('ratelimit-reset'), '60');
    assert.equal(throttledUidRes.headers.get('ratelimit-policy'), '20;w=60');
    assert.equal(webhookCalls, 20);

    // A distinct verified user on the same shared IP still succeeds
    const otherUserRes = await handleEmailUnsubscribePost(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(otherToken)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': sharedIp,
          },
          body: 'List-Unsubscribe=One-Click',
        }
      ),
      {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: uidLimiter,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => {
          webhookCalls += 1;
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(otherUserRes.status, 200);
    assert.equal(webhookCalls, 21);
  }

  // 12. Browser cross-site guard rejects Sec-Fetch-Site: cross-site on one-click POSTs while preserving absent, same-origin, and none
  {
    for (const badSecFetchSite of [
      'cross-site',
      '  Cross-Site  ',
      'cross-site, same-origin',
    ]) {
      let fetchCalled = false;
      const req = new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Sec-Fetch-Site': badSecFetchSite,
            Origin: 'https://evil.example',
          },
          body: 'List-Unsubscribe=One-Click',
        }
      );
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: ALLOW_ALL_LIMITER,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('ok', { status: 200 });
        },
      });
      assert.equal(res.status, 403);
      assert.equal(fetchCalled, false);
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(json.code, 'CROSS_SITE');
    }

    // Multipart one-click POST with Sec-Fetch-Site: cross-site is also rejected 403
    {
      const boundary = '----RateCrossSiteBoundary';
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="List-Unsubscribe"',
        '',
        'One-Click',
        `--${boundary}--`,
        '',
      ].join('\r\n');
      let fetchCalled = false;
      const res = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': `multipart/form-data; boundary=${boundary}`,
              'Sec-Fetch-Site': 'cross-site',
            },
            body,
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response('ok', { status: 200 });
          },
        }
      );
      assert.equal(res.status, 403);
      assert.equal(fetchCalled, false);
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(json.code, 'CROSS_SITE');
    }

    // Cross-site one-click POSTs consume the per-IP unverified rate limiter
    {
      const res = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'Sec-Fetch-Site': 'cross-site',
            },
            body: 'List-Unsubscribe=One-Click',
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: { allow: () => false },
          uidRateLimiter: ALLOW_ALL_LIMITER,
        }
      );
      assert.equal(res.status, 429);
    }

    // Server-to-server (no Sec-Fetch-Site) and same-origin / none are accepted
    for (const secFetchSite of [null, 'same-origin', 'none'] as const) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
      };
      if (secFetchSite !== null) {
        headers['Sec-Fetch-Site'] = secFetchSite;
      }
      const res = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
          {
            method: 'POST',
            headers,
            body: 'List-Unsubscribe=One-Click',
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: ALLOW_ALL_LIMITER,
          uidRateLimiter: ALLOW_ALL_LIMITER,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: async () => new Response('ok', { status: 200 }),
        }
      );
      assert.equal(res.status, 200);
    }
  }

  // 13. Pre-body gating: throttled IPs, throttled verified UIDs, and cross-site one-click POSTs never consume the request body stream
  {
    const makeThrowingBodyStream = (onPull: () => void) =>
      new ReadableStream<Uint8Array>(
        {
          pull() {
            onPull();
            throw new Error('body stream must not be read');
          },
        },
        { highWaterMark: 0 }
      );

    // 13a. Throttled IP with invalid/missing token returns 429 before reading body
    {
      let bodyReadAttempted = false;
      const req = new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(`${token}bad`)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: makeThrowingBodyStream(() => {
            bodyReadAttempted = true;
          }),
          // @ts-expect-error Node fetch RequestInit supports duplex for streaming bodies
          duplex: 'half',
        }
      );
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: { allow: () => false },
        uidRateLimiter: ALLOW_ALL_LIMITER,
      });
      assert.equal(res.status, 429);
      assert.equal(bodyReadAttempted, false);
      assert.equal(req.bodyUsed, false);
    }

    // 13b. Already-throttled verified UID on RFC 8058 One-Click POST returns 429 before reading body (via non-mutating peek)
    {
      let bodyReadAttempted = false;
      const exhaustedUidLimiter = new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 1,
        maxBuckets: 100,
      });
      assert.equal(exhaustedUidLimiter.allow(TEST_USER_ID), true);
      const req = new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: makeThrowingBodyStream(() => {
            bodyReadAttempted = true;
          }),
          // @ts-expect-error Node fetch RequestInit supports duplex for streaming bodies
          duplex: 'half',
        }
      );
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: exhaustedUidLimiter,
      });
      assert.equal(res.status, 429);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('retry-after'), '60');
      assert.equal(res.headers.get('ratelimit-limit'), '20');
      assert.equal(res.headers.get('ratelimit-remaining'), '0');
      assert.equal(res.headers.get('ratelimit-reset'), '60');
      assert.equal(res.headers.get('ratelimit-policy'), '20;w=60');
      assert.equal(bodyReadAttempted, false);
      assert.equal(req.bodyUsed, false);
    }

    // 13c. Cross-site one-click POST with valid query token returns 403 CROSS_SITE before reading body and does not consume uidLimiter
    {
      let bodyReadAttempted = false;
      let uidLimiterCalled = false;
      const req = new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Sec-Fetch-Site': 'cross-site',
          },
          body: makeThrowingBodyStream(() => {
            bodyReadAttempted = true;
          }),
          // @ts-expect-error Node fetch RequestInit supports duplex for streaming bodies
          duplex: 'half',
        }
      );
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: ALLOW_ALL_LIMITER,
        uidRateLimiter: {
          allow: () => {
            uidLimiterCalled = true;
            return true;
          },
        },
      });
      assert.equal(res.status, 403);
      assert.equal(bodyReadAttempted, false);
      assert.equal(req.bodyUsed, false);
      assert.equal(uidLimiterCalled, false);
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(json.code, 'CROSS_SITE');
    }

    // 13d. Already-exhausted IP on pre-verified RFC 8058 One-Click POST returns 429 before reading body (via non-mutating ipLimiter.peek)
    {
      let bodyReadAttempted = false;
      let uidLimiterCalled = false;
      let fetchCalled = false;
      const exhaustedIp = '198.51.100.77';
      const exhaustedIpLimiter = new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 1,
        maxBuckets: 100,
      });
      assert.equal(exhaustedIpLimiter.allow(exhaustedIp), true);
      const req = new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': exhaustedIp,
          },
          body: makeThrowingBodyStream(() => {
            bodyReadAttempted = true;
          }),
          // @ts-expect-error Node fetch RequestInit supports duplex for streaming bodies
          duplex: 'half',
        }
      );
      const res = await handleEmailUnsubscribePost(req, {
        env: makeEnv(),
        rateLimiter: exhaustedIpLimiter,
        uidRateLimiter: {
          allow: () => {
            uidLimiterCalled = true;
            return true;
          },
        },
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('ok', { status: 200 });
        },
      });
      assert.equal(res.status, 429);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('retry-after'), '60');
      assert.equal(res.headers.get('ratelimit-limit'), '120');
      assert.equal(res.headers.get('ratelimit-remaining'), '0');
      assert.equal(res.headers.get('ratelimit-reset'), '60');
      assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');
      assert.equal(bodyReadAttempted, false);
      assert.equal(req.bodyUsed, false);
      assert.equal(uidLimiterCalled, false);
      assert.equal(fetchCalled, false);
    }
  }

  // 14. Deferred uidLimiter charge: malformed POST bodies with a valid query token NEVER exhaust uidLimiter, charge IP limiter instead, and valid POSTs charge uidLimiter exactly once
  {
    const victimUid = makeUuidForIndex(500);
    const victimToken = makeValidToken('onboarding', victimUid);
    const uidLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 20,
      maxBuckets: 100,
    });
    let uidAllowCalls = 0;
    const trackedUidLimiter = {
      peek: (key: string) => uidLimiter.peek(key),
      allow: (key: string) => {
        uidAllowCalls += 1;
        return uidLimiter.allow(key);
      },
    };
    const ipLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 3,
      maxBuckets: 100,
    });

    // 14a. Repeated malformed form POSTs (missing List-Unsubscribe=One-Click, oversized Content-Length, bad multipart) from different IPs never charge uidLimiter
    for (let i = 0; i < 25; i += 1) {
      const attackerIp = `198.51.100.${10 + i}`;
      const res = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(victimToken)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'x-forwarded-for': attackerIp,
            },
            body: 'not-one-click=1',
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: ipLimiter,
          uidRateLimiter: trackedUidLimiter,
          dnsLookup: PUBLIC_DNS_LOOKUP,
        }
      );
      assert.equal(res.status, 400);
    }

    // Oversized Content-Length with valid query token returns 413 without consuming body stream or charging uidLimiter
    {
      let bodyPulled = false;
      const oversizedStream = new ReadableStream<Uint8Array>(
        {
          pull() {
            bodyPulled = true;
            throw new Error('oversized body stream must not be read');
          },
        },
        { highWaterMark: 0 }
      );
      const oversizedRes = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(victimToken)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'Content-Length': '5000',
              'x-forwarded-for': '198.51.100.90',
            },
            body: oversizedStream,
            // @ts-expect-error Node fetch RequestInit supports duplex for streaming bodies
            duplex: 'half',
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: ipLimiter,
          uidRateLimiter: trackedUidLimiter,
          dnsLookup: PUBLIC_DNS_LOOKUP,
        }
      );
      assert.equal(oversizedRes.status, 413);
      assert.equal(bodyPulled, false);
    }

    // Unsupported Content-Type with valid query token does not charge uidLimiter
    {
      const unsupportedRes = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(victimToken)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'text/plain',
              'x-forwarded-for': '198.51.100.91',
            },
            body: 'List-Unsubscribe=One-Click',
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: ipLimiter,
          uidRateLimiter: trackedUidLimiter,
          dnsLookup: PUBLIC_DNS_LOOKUP,
        }
      );
      assert.equal(unsupportedRes.status, 400);
    }

    assert.equal(uidAllowCalls, 0);
    assert.equal(uidLimiter.peek(victimUid).remaining, 20);

    // 14b. Repeated malformed form POSTs with valid query token from one IP ARE throttled by per-IP limiter at 429 without charging uidLimiter
    const repeatAttackerIp = '198.51.100.99';
    for (let i = 0; i < 3; i += 1) {
      const res = await handleEmailUnsubscribePost(
        new Request(
          `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(victimToken)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'x-forwarded-for': repeatAttackerIp,
            },
            body: 'bad-body=1',
          }
        ),
        {
          env: makeEnv(),
          rateLimiter: ipLimiter,
          uidRateLimiter: trackedUidLimiter,
          dnsLookup: PUBLIC_DNS_LOOKUP,
        }
      );
      assert.equal(res.status, 400);
    }
    const throttledMalformedWithValidToken = await handleEmailUnsubscribePost(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(victimToken)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': repeatAttackerIp,
          },
          body: 'bad-body=1',
        }
      ),
      {
        env: makeEnv(),
        rateLimiter: ipLimiter,
        uidRateLimiter: trackedUidLimiter,
        dnsLookup: PUBLIC_DNS_LOOKUP,
      }
    );
    assert.equal(throttledMalformedWithValidToken.status, 429);
    assert.equal(
      throttledMalformedWithValidToken.headers.get('cache-control'),
      'no-store'
    );
    assert.equal(
      throttledMalformedWithValidToken.headers.get('retry-after'),
      '60'
    );
    assert.equal(
      throttledMalformedWithValidToken.headers.get('ratelimit-limit'),
      '120'
    );
    assert.equal(
      throttledMalformedWithValidToken.headers.get('ratelimit-remaining'),
      '0'
    );
    assert.equal(
      throttledMalformedWithValidToken.headers.get('ratelimit-reset'),
      '60'
    );
    assert.equal(
      throttledMalformedWithValidToken.headers.get('ratelimit-policy'),
      '120;w=60'
    );
    assert.equal(uidAllowCalls, 0);
    assert.equal(uidLimiter.peek(victimUid).remaining, 20);

    // 14c. Exhausted IP with valid RFC 8058 One-Click POST is rejected pre-body with 429, while a clean IP succeeds, charges uidLimiter once, and consumes zero IP quota
    let webhookCalls = 0;
    const exhaustedIpValidOneClickRes = await handleEmailUnsubscribePost(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(victimToken)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': repeatAttackerIp,
          },
          body: 'List-Unsubscribe=One-Click',
        }
      ),
      {
        env: makeEnv(),
        rateLimiter: ipLimiter,
        uidRateLimiter: trackedUidLimiter,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => {
          webhookCalls += 1;
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(exhaustedIpValidOneClickRes.status, 429);
    assert.equal(webhookCalls, 0);
    assert.equal(uidAllowCalls, 0);
    assert.equal(uidLimiter.peek(victimUid).remaining, 20);

    const cleanProviderIp = '209.85.220.43';
    const validOneClickRes = await handleEmailUnsubscribePost(
      new Request(
        `https://rate.vn/api/v1/rate/email/unsubscribe?token=${encodeURIComponent(victimToken)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': cleanProviderIp,
          },
          body: 'List-Unsubscribe=One-Click',
        }
      ),
      {
        env: makeEnv(),
        rateLimiter: ipLimiter,
        uidRateLimiter: trackedUidLimiter,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => {
          webhookCalls += 1;
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(validOneClickRes.status, 200);
    assert.equal(webhookCalls, 1);
    assert.equal(uidAllowCalls, 1);
    assert.equal(uidLimiter.peek(victimUid).remaining, 19);
    assert.equal(ipLimiter.peek(cleanProviderIp).remaining, 3);

    // 14d. Valid same-origin JSON POST also charges uidLimiter exactly once
    const validJsonRes = await handleEmailUnsubscribePost(
      new Request('https://rate.vn/api/v1/rate/email/unsubscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://rate.vn',
          Host: 'rate.vn',
          'Sec-Fetch-Site': 'same-origin',
          'x-forwarded-for': '198.51.100.120',
        },
        body: JSON.stringify({ token: victimToken }),
      }),
      {
        env: makeEnv(),
        rateLimiter: ipLimiter,
        uidRateLimiter: trackedUidLimiter,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async () => {
          webhookCalls += 1;
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(validJsonRes.status, 200);
    assert.equal(webhookCalls, 2);
    assert.equal(uidAllowCalls, 2);
    assert.equal(uidLimiter.peek(victimUid).remaining, 18);
  }

  console.warn('✅ email-unsubscribe-route.test.ts passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
