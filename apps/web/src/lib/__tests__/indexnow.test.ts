import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  INDEXNOW_ENDPOINT,
  INDEXNOW_HOST,
  INDEXNOW_KEY_LOCATION,
  INDEXNOW_MAX_URLS_PER_BATCH,
  buildIndexNowUrlsFromRevalidation,
  getConfiguredIndexNowKey,
  isValidIndexNowKey,
  notifyIndexNow,
  releaseIndexNowCooldownUrls,
  resetIndexNowCooldownForTests,
  sanitizeIndexNowUrl,
  sanitizeIndexNowUrls,
  selectIndexNowUrlsWithCooldown,
  submitIndexNowUrls,
} from '@/lib/indexnow';
import * as indexNowKeyRoute from '@/app/indexnow-key.txt/route';
import { POST as revalidatePost } from '@/app/api/v1/rate/revalidate/route';

const VALID_KEY = 'test-indexnow-key-4506';

const prevIndexNowKey = process.env.INDEXNOW_KEY;
const prevRevalidateSecret = process.env.RATE_REVALIDATE_SECRET;
const originalFetch = globalThis.fetch;

afterEach(() => {
  if (prevIndexNowKey === undefined) {
    delete process.env.INDEXNOW_KEY;
  } else {
    process.env.INDEXNOW_KEY = prevIndexNowKey;
  }
  if (prevRevalidateSecret === undefined) {
    delete process.env.RATE_REVALIDATE_SECRET;
  } else {
    process.env.RATE_REVALIDATE_SECRET = prevRevalidateSecret;
  }
  globalThis.fetch = originalFetch;
  resetIndexNowCooldownForTests();
});

describe('IndexNow key validation & env gating (DOS/Rate#4506)', () => {
  it('validates IndexNow key format strictly per spec (8-128 alphanumeric/hyphen chars)', () => {
    assert.equal(isValidIndexNowKey(VALID_KEY), true);
    assert.equal(isValidIndexNowKey('rate-vn-key-2026'), true);
    assert.equal(isValidIndexNowKey('a'.repeat(8)), true);
    assert.equal(isValidIndexNowKey('A9-z0'.repeat(25)), true);

    for (const bad of [
      '',
      'short77',
      'a'.repeat(129),
      'has space 1234',
      'bad_underscore_1234',
      'bad/slash/1234',
      'bad\nnewline1234',
      'lone\uD800surrogate1234',
      null,
      undefined,
      12345678,
    ]) {
      assert.equal(
        isValidIndexNowKey(bad),
        false,
        `expected invalid: ${String(bad)}`
      );
    }
  });

  it('reads INDEXNOW_KEY safely and ignores inherited prototype properties', () => {
    assert.equal(getConfiguredIndexNowKey({}), null);
    assert.equal(getConfiguredIndexNowKey({ INDEXNOW_KEY: '   ' }), null);
    assert.equal(getConfiguredIndexNowKey({ INDEXNOW_KEY: 'short' }), null);
    assert.equal(
      getConfiguredIndexNowKey({ INDEXNOW_KEY: `  ${VALID_KEY}  ` }),
      VALID_KEY
    );

    const inherited = Object.create({ INDEXNOW_KEY: VALID_KEY }) as Record<
      string,
      string | undefined
    >;
    assert.equal(getConfiguredIndexNowKey(inherited), null);
  });
});

describe('IndexNow URL sanitization & batch filtering (DOS/Rate#4506)', () => {
  it('accepts canonical public rate.vn URLs and relative paths, normalizing trailing slashes', () => {
    assert.equal(sanitizeIndexNowUrl('/'), 'https://rate.vn/');
    assert.equal(sanitizeIndexNowUrl('/deals'), 'https://rate.vn/deals');
    assert.equal(sanitizeIndexNowUrl('/deals/'), 'https://rate.vn/deals');
    assert.equal(
      sanitizeIndexNowUrl('/smartphones/iphone-16-pro-max'),
      'https://rate.vn/smartphones/iphone-16-pro-max'
    );
    assert.equal(
      sanitizeIndexNowUrl('/compare/iphone-16-pro-vs-galaxy-s25-ultra'),
      'https://rate.vn/compare/iphone-16-pro-vs-galaxy-s25-ultra'
    );
    assert.equal(
      sanitizeIndexNowUrl('/businesses'),
      'https://rate.vn/businesses'
    );
    assert.equal(
      sanitizeIndexNowUrl('/businesses/fptshop-com-vn'),
      'https://rate.vn/businesses/fptshop-com-vn'
    );
    assert.equal(
      sanitizeIndexNowUrl('HTTPS://RATE.VN/laptops/macbook-air-m4/'),
      'https://rate.vn/laptops/macbook-air-m4'
    );
  });

  it('rejects private paths, non-canonical hosts, locale prefixes, queries, and traversal', () => {
    const rejected = [
      '',
      '   ',
      'http://rate.vn/deals',
      'https://www.rate.vn/deals',
      'https://api.rate.vn/deals',
      'https://mcp.rate.vn/deals',
      'https://evil.example/deals',
      'https://user:pass@rate.vn/deals',
      'https://rate.vn:8443/deals',
      'https://rate.vn/deals?cat=smartphones',
      'https://rate.vn/businesses?q=fpt',
      'https://rate.vn/deals#live-coupons',
      '/admin',
      '/admin/businesses',
      '/api/v1/rate/deals',
      '/email/unsubscribe',
      '/auth/callback',
      '/account/settings',
      '/business',
      '/business/listings',
      '/watchlist',
      '/monitoring',
      '/_next/static/chunk.js',
      '/.well-known/indexnow-key.txt',
      '/indexnow-key.txt',
      '/vi',
      '/vi/deals',
      '/en/smartphones/iphone-16',
      '/cs/deals',
      '//evil.example/deals',
      '/smartphones/../admin',
      'https://rate.vn/smartphones/../admin',
      '/smartphones/%2e%2e/admin',
      '/smartphones/foo\\bar',
      '/smartphones/__proto__/test',
      '/deals\nnewline',
      '/deals\uD800bad',
    ];

    for (const candidate of rejected) {
      assert.equal(
        sanitizeIndexNowUrl(candidate),
        null,
        `expected rejected URL: ${candidate}`
      );
    }
  });

  it('deduplicates, caps batch size, and ignores sparse array holes safely', () => {
    const sparse: unknown[] = [];
    sparse[0] = '/deals';
    sparse[2] = 'https://rate.vn/deals/';
    sparse[5] = '/admin/secret';
    sparse[7] = '/smartphones/iphone-16';
    assert.deepEqual(sanitizeIndexNowUrls(sparse), [
      'https://rate.vn/deals',
      'https://rate.vn/smartphones/iphone-16',
    ]);

    const many = Array.from(
      { length: INDEXNOW_MAX_URLS_PER_BATCH + 25 },
      (_, idx) => `/smartphones/device-${idx}`
    );
    assert.equal(
      sanitizeIndexNowUrls(many).length,
      INDEXNOW_MAX_URLS_PER_BATCH
    );
    assert.equal(sanitizeIndexNowUrls(many, { maxUrls: 5 }).length, 5);
  });

  it('builds canonical IndexNow URLs from revalidation paths, categories, and tags', () => {
    const urls = buildIndexNowUrlsFromRevalidation({
      paths: [
        '/smartphones/iphone-16-pro',
        '/admin/internal',
        '/compare/a-vs-b',
      ],
      categories: ['smartphones', 'not-a-real-category', 'laptops'],
      tags: ['rate:deals', 'rate:businesses', 'rate:products'],
    });
    assert.deepEqual(urls, [
      'https://rate.vn/smartphones/iphone-16-pro',
      'https://rate.vn/compare/a-vs-b',
      'https://rate.vn/smartphones',
      'https://rate.vn/laptops',
      'https://rate.vn/deals',
      'https://rate.vn/businesses',
    ]);
  });
});

describe('submitIndexNowUrls non-blocking & fail-open behavior (DOS/Rate#4506)', () => {
  it('no-ops cleanly without network calls when INDEXNOW_KEY is unset or invalid', async () => {
    delete process.env.INDEXNOW_KEY;
    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls += 1;
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const missingRes = await submitIndexNowUrls(['/deals'], {
      fetchFn: mockFetch,
    });
    assert.deepEqual(missingRes, {
      ok: true,
      skipped: true,
      reason: 'missing_key',
      submittedCount: 0,
    });

    const invalidRes = await submitIndexNowUrls(['/deals'], {
      apiKey: 'bad key!',
      fetchFn: mockFetch,
    });
    assert.deepEqual(invalidRes, {
      ok: true,
      skipped: true,
      reason: 'invalid_key',
      submittedCount: 0,
    });

    const noUrlsRes = await notifyIndexNow(
      ['/admin/secret', 'http://evil.com'],
      {
        apiKey: VALID_KEY,
        fetchFn: mockFetch,
      }
    );
    assert.deepEqual(noUrlsRes, {
      ok: true,
      skipped: true,
      reason: 'no_valid_urls',
      submittedCount: 0,
    });
    assert.equal(fetchCalls, 0);
  });

  it('posts expected IndexNow JSON payload with keyLocation and accepts 200/202', async () => {
    const calls: Array<{
      url: string;
      method: string | undefined;
      redirect: RequestRedirect | undefined;
      body: Record<string, unknown>;
      hasSignal: boolean;
    }> = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        redirect: init?.redirect,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        hasSignal: Boolean(init?.signal),
      });
      return new Response(null, { status: 202 });
    }) as typeof fetch;

    const result = await submitIndexNowUrls(
      ['/deals', '/smartphones/iphone-16', '/admin/ignore'],
      { apiKey: VALID_KEY, fetchFn: mockFetch }
    );
    assert.deepEqual(result, {
      ok: true,
      skipped: false,
      status: 202,
      submittedCount: 2,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, INDEXNOW_ENDPOINT);
    assert.equal(calls[0]?.method, 'POST');
    assert.equal(calls[0]?.redirect, 'error');
    assert.equal(calls[0]?.hasSignal, true);
    assert.deepEqual(calls[0]?.body, {
      host: INDEXNOW_HOST,
      key: VALID_KEY,
      keyLocation: INDEXNOW_KEY_LOCATION,
      urlList: [
        'https://rate.vn/deals',
        'https://rate.vn/smartphones/iphone-16',
      ],
    });
  });

  it('fails open on HTTP errors, network errors, and timeouts without throwing', async () => {
    const httpErrRes = await submitIndexNowUrls(['/deals'], {
      apiKey: VALID_KEY,
      fetchFn: (async () =>
        new Response('err', { status: 429 })) as typeof fetch,
    });
    assert.deepEqual(httpErrRes, {
      ok: false,
      skipped: false,
      reason: 'http_error',
      status: 429,
      submittedCount: 0,
    });

    const netErrRes = await submitIndexNowUrls(['/deals'], {
      apiKey: VALID_KEY,
      fetchFn: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    assert.deepEqual(netErrRes, {
      ok: false,
      skipped: false,
      reason: 'network_error',
      submittedCount: 0,
    });

    const timeoutRes = await submitIndexNowUrls(['/deals'], {
      apiKey: VALID_KEY,
      timeoutMs: 100,
      fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          // Node.js AbortSignal.timeout() uses an unref'd timer, so keep a
          // ref'd timer active in the mock just like an open network socket.
          const socketKeepAlive = setTimeout(() => {
            reject(new Error('Expected AbortSignal.timeout to fire first'));
          }, 2_000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(socketKeepAlive);
            reject(init.signal?.reason ?? new Error('Timeout'));
          });
        })) as typeof fetch,
    });
    assert.deepEqual(timeoutRes, {
      ok: false,
      skipped: false,
      reason: 'network_error',
      submittedCount: 0,
    });
  });
});

describe('/indexnow-key.txt root verification route (DOS/Rate#4506)', () => {
  it('exports only dynamic and GET', () => {
    assert.deepEqual(Object.keys(indexNowKeyRoute).sort(), ['GET', 'dynamic']);
    assert.equal(indexNowKeyRoute.dynamic, 'force-dynamic');
  });

  it('returns 404 when INDEXNOW_KEY is unset or invalid, and 200 text/plain when valid', async () => {
    delete process.env.INDEXNOW_KEY;
    const unsetRes = await indexNowKeyRoute.GET();
    assert.equal(unsetRes.status, 404);
    assert.equal(unsetRes.headers.get('cache-control'), 'no-store');
    assert.equal(unsetRes.headers.get('x-content-type-options'), 'nosniff');

    process.env.INDEXNOW_KEY = 'invalid key!';
    const badRes = await indexNowKeyRoute.GET();
    assert.equal(badRes.status, 404);

    process.env.INDEXNOW_KEY = `  ${VALID_KEY}  `;
    const okRes = await indexNowKeyRoute.GET();
    assert.equal(okRes.status, 200);
    assert.equal(
      okRes.headers.get('content-type'),
      'text/plain; charset=utf-8'
    );
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await okRes.text(), VALID_KEY);
  });
});

describe('POST /api/v1/rate/revalidate IndexNow integration (DOS/Rate#4506)', () => {
  it('skips IndexNow when INDEXNOW_KEY is unset', async () => {
    process.env.RATE_REVALIDATE_SECRET = 'test-secret-4506';
    delete process.env.INDEXNOW_KEY;
    let indexNowHits = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === INDEXNOW_ENDPOINT) {
        indexNowHits += 1;
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const res = await revalidatePost(
      new NextRequest('https://rate.vn/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': 'test-secret-4506',
        },
        body: JSON.stringify({
          paths: ['/smartphones/iphone-16-pro'],
          categories: ['smartphones'],
        }),
      })
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { indexNow: { scheduled: boolean; count: number } };
    };
    assert.equal(body.ok, true);
    assert.deepEqual(body.data.indexNow, { scheduled: false, count: 0 });
    assert.equal(indexNowHits, 0);
  });

  it('schedules non-blocking IndexNow push when INDEXNOW_KEY is set and suppresses duplicates after 200/202 success', async () => {
    process.env.RATE_REVALIDATE_SECRET = 'test-secret-4506';
    process.env.INDEXNOW_KEY = VALID_KEY;

    let capturedBody: Record<string, unknown> | null = null;
    let resolvePushCalled!: () => void;
    const pushCalled = new Promise<void>((resolve) => {
      resolvePushCalled = resolve;
    });

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      if (String(input) === INDEXNOW_ENDPOINT) {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        resolvePushCalled();
        return new Response(null, { status: 202 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const res = await revalidatePost(
      new NextRequest('https://rate.vn/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': 'test-secret-4506',
        },
        body: JSON.stringify({
          paths: ['/smartphones/iphone-16-pro', '/admin/private'],
          categories: ['smartphones'],
          tags: ['rate:deals'],
        }),
      })
    );

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { indexNow: { scheduled: boolean; count: number } };
    };
    assert.equal(body.ok, true);
    assert.deepEqual(body.data.indexNow, { scheduled: true, count: 3 });

    await pushCalled;
    // Allow microtasks from submitIndexNowUrls().then(...) to settle.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(capturedBody, {
      host: INDEXNOW_HOST,
      key: VALID_KEY,
      keyLocation: INDEXNOW_KEY_LOCATION,
      urlList: [
        'https://rate.vn/smartphones/iphone-16-pro',
        'https://rate.vn/smartphones',
        'https://rate.vn/deals',
      ],
    });

    // Cooldown suppresses duplicate pushes for the same URLs within the window after success.
    const dupRes = await revalidatePost(
      new NextRequest('https://rate.vn/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': 'test-secret-4506',
        },
        body: JSON.stringify({
          paths: ['/smartphones/iphone-16-pro'],
          tags: ['rate:deals'],
        }),
      })
    );
    assert.equal(dupRes.status, 200);
    const dupBody = (await dupRes.json()) as {
      ok: boolean;
      data: { indexNow: { scheduled: boolean; count: number } };
    };
    assert.deepEqual(dupBody.data.indexNow, { scheduled: false, count: 0 });
  });

  it('releases cooldown on failed IndexNow pushes (network error, HTTP 500, HTTP 429) while deduplicating in-flight pushes (DOS/Rate#4514)', async () => {
    process.env.RATE_REVALIDATE_SECRET = 'test-secret-4506';
    process.env.INDEXNOW_KEY = VALID_KEY;

    let releaseFirstPush!: () => void;
    const firstPushHold = new Promise<void>((resolve) => {
      releaseFirstPush = resolve;
    });
    let indexNowCalls = 0;
    let mode: 'hang_then_network_error' | 'http_429' | 'http_500' | 'ok' =
      'hang_then_network_error';

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === INDEXNOW_ENDPOINT) {
        indexNowCalls += 1;
        if (mode === 'hang_then_network_error') {
          await firstPushHold;
          throw new Error('IndexNow temporarily unreachable');
        }
        if (mode === 'http_429') {
          return new Response('Too Many Requests', { status: 429 });
        }
        if (mode === 'http_500') {
          return new Response('Internal Server Error', { status: 500 });
        }
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const makeReq = () =>
      new NextRequest('https://rate.vn/api/v1/rate/revalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Revalidate-Token': 'test-secret-4506',
        },
        body: JSON.stringify({
          paths: ['/smartphones/iphone-16-pro'],
          tags: ['rate:deals'],
        }),
      });

    // 1. First request schedules push; while in-flight, concurrent duplicate is suppressed.
    const firstRes = await revalidatePost(makeReq());
    assert.equal(firstRes.status, 200);
    assert.deepEqual(
      ((await firstRes.json()) as { data: { indexNow: unknown } }).data
        .indexNow,
      { scheduled: true, count: 2 }
    );

    const inflightDupRes = await revalidatePost(makeReq());
    assert.equal(inflightDupRes.status, 200);
    assert.deepEqual(
      ((await inflightDupRes.json()) as { data: { indexNow: unknown } }).data
        .indexNow,
      { scheduled: false, count: 0 }
    );
    assert.equal(indexNowCalls, 1);

    // 2. Network error settles and releases cooldown so next revalidation retries.
    releaseFirstPush();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    mode = 'http_429';
    const afterNetErrRes = await revalidatePost(makeReq());
    assert.equal(afterNetErrRes.status, 200);
    assert.deepEqual(
      ((await afterNetErrRes.json()) as { data: { indexNow: unknown } }).data
        .indexNow,
      { scheduled: true, count: 2 }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(indexNowCalls, 2);

    // 3. HTTP 429 also releases cooldown so next revalidation retries.
    mode = 'http_500';
    const after429Res = await revalidatePost(makeReq());
    assert.equal(after429Res.status, 200);
    assert.deepEqual(
      ((await after429Res.json()) as { data: { indexNow: unknown } }).data
        .indexNow,
      { scheduled: true, count: 2 }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(indexNowCalls, 3);

    // 4. HTTP 500 releases cooldown, then HTTP 200 commits cooldown cleanly.
    mode = 'ok';
    const after500Res = await revalidatePost(makeReq());
    assert.equal(after500Res.status, 200);
    assert.deepEqual(
      ((await after500Res.json()) as { data: { indexNow: unknown } }).data
        .indexNow,
      { scheduled: true, count: 2 }
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(indexNowCalls, 4);

    // 5. After 200 OK, subsequent revalidation stays suppressed by 15m cooldown.
    const afterOkRes = await revalidatePost(makeReq());
    assert.equal(afterOkRes.status, 200);
    assert.deepEqual(
      ((await afterOkRes.json()) as { data: { indexNow: unknown } }).data
        .indexNow,
      { scheduled: false, count: 0 }
    );
    assert.equal(indexNowCalls, 4);
  });

  it('releaseIndexNowCooldownUrls guards against clearing a newer timestamp via CAS check (DOS/Rate#4514)', () => {
    const first = selectIndexNowUrlsWithCooldown(['/deals'], {
      cooldownMs: 60_000,
      nowMs: 10_000,
    });
    assert.deepEqual(first, ['https://rate.vn/deals']);

    // Stale timestamp must NOT clear the 10_000 reservation.
    releaseIndexNowCooldownUrls(['/deals'], 5_000);
    assert.deepEqual(
      selectIndexNowUrlsWithCooldown(['/deals'], {
        cooldownMs: 60_000,
        nowMs: 20_000,
      }),
      []
    );

    // Matching timestamp clears the reservation cleanly.
    releaseIndexNowCooldownUrls(['/deals'], 10_000);
    assert.deepEqual(
      selectIndexNowUrlsWithCooldown(['/deals'], {
        cooldownMs: 60_000,
        nowMs: 20_000,
      }),
      ['https://rate.vn/deals']
    );
  });

  it('allows URLs again once cooldown window expires', () => {
    const first = selectIndexNowUrlsWithCooldown(['/deals'], {
      cooldownMs: 60_000,
      nowMs: 1_000,
    });
    assert.deepEqual(first, ['https://rate.vn/deals']);

    const within = selectIndexNowUrlsWithCooldown(['/deals'], {
      cooldownMs: 60_000,
      nowMs: 30_000,
    });
    assert.deepEqual(within, []);

    const afterWindow = selectIndexNowUrlsWithCooldown(['/deals'], {
      cooldownMs: 60_000,
      nowMs: 61_001,
    });
    assert.deepEqual(afterWindow, ['https://rate.vn/deals']);
  });
});
