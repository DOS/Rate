import assert from 'node:assert/strict';
import dns from 'node:dns';
import { NextRequest } from 'next/server';
import { signAlertUnsubscribeToken } from '@/lib/alert-unsubscribe-token';
import { unsubscribePostRateLimiter } from '@/lib/alert-unsubscribe-webhook';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import * as watchlistRouteModule from '../watchlist/route';
import * as unsubscribeRouteModule from '../watchlist/unsubscribe/route';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const GOOD_TOKEN = 'good-watchlist-guard-token';
const HMAC_FIXTURE_INPUT = '0123456789abcdef'.repeat(2);
const USER = {
  id: '11111111-2222-4333-8444-555555555555',
  email: 'guard-tester@rate.test',
};
const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-555555555555';
const RETAIL_MASTER_ID = '99999999-8888-4777-8666-555555555555';
const RETAIL_SLUG = 'apple-iphone-16-128gb';

function toNullProtoDescriptor(desc: PropertyDescriptor): PropertyDescriptor {
  const out = Object.create(null) as PropertyDescriptor;
  if ('value' in desc) out.value = desc.value;
  if ('writable' in desc) out.writable = desc.writable;
  if ('get' in desc) out.get = desc.get;
  if ('set' in desc) out.set = desc.set;
  if ('enumerable' in desc) out.enumerable = desc.enumerable;
  if ('configurable' in desc) out.configurable = desc.configurable;
  return out;
}

function withPollutedObjectPrototype<T>(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = Object.keys(entries);
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const prepared = new Map<string, PropertyDescriptor>();
  for (const key of keys) {
    const prev = Object.getOwnPropertyDescriptor(Object.prototype, key);
    previous.set(key, prev ? toNullProtoDescriptor(prev) : undefined);
    prepared.set(key, toNullProtoDescriptor(entries[key]!));
  }
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, prepared.get(key)!);
  }
  return fn().finally(() => {
    for (const key of keys) {
      const prev = previous.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  });
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function main() {
  console.warn(
    'Testing watchlist and watchlist-unsubscribe route guards (#3188)'
  );

  // 1. Next.js App Router route.ts export surface checks
  assert.deepEqual(
    Object.keys(unsubscribeRouteModule).sort(),
    ['GET', 'OPTIONS', 'POST'],
    'unsubscribe/route.ts must only export valid Next.js HTTP handlers'
  );
  assert.deepEqual(
    Object.keys(watchlistRouteModule).sort(),
    ['GET', 'OPTIONS', 'POST', 'resolveWatchlistMerchantCount'],
    'watchlist/route.ts must not add any new non-route exports'
  );

  // 2. resolveWatchlistMerchantCount guards (-0, non-finite, lone surrogates, prototype pollution)
  const { resolveWatchlistMerchantCount } = watchlistRouteModule;
  const negZeroDirect = resolveWatchlistMerchantCount(-0, 0, 20_000_000);
  assert.equal(Object.is(negZeroDirect, 0), true, '-0 must normalize to +0');
  const negZeroStr = resolveWatchlistMerchantCount('-0', 0, 20_000_000);
  assert.equal(Object.is(negZeroStr, 0), true, '"-0" must normalize to +0');
  assert.equal(
    resolveWatchlistMerchantCount(Number.NaN, 3, 20_000_000),
    3,
    'NaN rawMerchantCount falls back to offers count'
  );
  assert.equal(
    resolveWatchlistMerchantCount(Number.POSITIVE_INFINITY, 3, 20_000_000),
    3,
    'Infinity rawMerchantCount falls back to offers count'
  );
  assert.equal(
    resolveWatchlistMerchantCount(4, Number.NaN, 20_000_000),
    4,
    'NaN plausibleInStockOffersCount is sanitized to 0'
  );
  assert.equal(
    resolveWatchlistMerchantCount(4, 3, -0),
    0,
    '-0 currentMinPrice yields 0'
  );
  assert.equal(
    Object.is(resolveWatchlistMerchantCount(4, 3, -0), 0),
    true,
    '-0 currentMinPrice yields positive +0'
  );
  assert.equal(
    resolveWatchlistMerchantCount(4, 3, Number.NaN),
    0,
    'NaN currentMinPrice yields 0'
  );
  assert.equal(
    resolveWatchlistMerchantCount('5\uD800', 2, 20_000_000),
    2,
    'high lone surrogate in rawMerchantCount falls back to offers count'
  );
  assert.equal(
    resolveWatchlistMerchantCount('\uDC005', 2, 20_000_000),
    2,
    'low lone surrogate in rawMerchantCount falls back to offers count'
  );

  // 3. Setup fetch stub for watchlist route tests
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevUnsubSecret = process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
  const prevWebhookUrl = process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;
  const prevResendKey = process.env.RESEND_API_KEY;
  const prevResendAudience = process.env.RESEND_AUDIENCE_ID;
  const prevAppPublicUrl = process.env.APP_PUBLIC_URL;
  const prevFetch = globalThis.fetch;
  const prevLookup = dns.promises.lookup;

  let rpcJsonBody: string = JSON.stringify({
    id: 'alert-guard-1',
    target_price: 19_000_000,
  });
  let rpcStatus = 200;
  let lastWebhookBody = '';

  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
  process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = HMAC_FIXTURE_INPUT;
  process.env.APP_PUBLIC_URL = 'https://rate.vn';
  delete process.env.RESEND_API_KEY;
  delete process.env.RESEND_AUDIENCE_ID;
  process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL =
    'https://hooks.example.com/unsub-guard';

  (dns.promises as { lookup: unknown }).lookup = async () => [
    { address: '93.184.216.34', family: 4 },
  ];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    if (urlStr === 'https://hooks.example.com/unsub-guard') {
      lastWebhookBody = typeof init?.body === 'string' ? init.body : '';
      return makeJsonResponse(200, { ok: true });
    }

    const parsedUrl = new URL(urlStr);
    const { pathname, searchParams } = parsedUrl;
    const offset = Number(searchParams.get('offset') ?? 0);
    if (offset > 0) return makeJsonResponse(200, []);

    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    if (pathname === '/auth/v1/user') {
      return headers.authorization === `Bearer ${GOOD_TOKEN}`
        ? makeJsonResponse(200, {
            ...USER,
            aud: 'authenticated',
            role: 'authenticated',
          })
        : makeJsonResponse(401, { code: 401, msg: 'invalid JWT' });
    }

    if (pathname.startsWith('/rest/v1/rpc/')) {
      return new Response(rpcJsonBody, {
        status: rpcStatus,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (pathname === '/rest/v1/categories') {
      const rows = [{ id: PHONES_CATEGORY_ID, slug: 'smartphones' }];
      return makeJsonResponse(
        200,
        headers.accept?.includes('application/vnd.pgrst.object+json')
          ? rows[0]
          : rows
      );
    }

    if (pathname === '/rest/v1/items') {
      return makeJsonResponse(
        200,
        headers.accept?.includes('application/vnd.pgrst.object+json')
          ? null
          : []
      );
    }

    if (pathname === '/rest/v1/master_products') {
      const slugFilter = searchParams.get('slug') ?? '';
      if (slugFilter === `eq.${RETAIL_SLUG}`) {
        const product = {
          id: RETAIL_MASTER_ID,
          slug: RETAIL_SLUG,
          name: 'Apple iPhone 16 128GB',
          brand: 'Apple',
          category_id: PHONES_CATEGORY_ID,
          entity_type: 'product',
          min_price: 20_000_000,
          max_price: 22_000_000,
          merchant_count: 2,
          metadata: { category_slug: 'smartphones' },
          status: 'published',
        };
        return makeJsonResponse(
          200,
          headers.accept?.includes('application/vnd.pgrst.object+json')
            ? product
            : [product]
        );
      }
      return makeJsonResponse(
        200,
        headers.accept?.includes('application/vnd.pgrst.object+json')
          ? null
          : []
      );
    }

    if (pathname === '/rest/v1/merchant_listings') {
      return makeJsonResponse(200, [
        {
          id: 'offer-1',
          master_product_id: RETAIL_MASTER_ID,
          platform: 'shopee',
          merchant_name: 'Shopee Mall',
          price: 20_500_000,
          in_stock: true,
          url: 'https://shopee.vn/iphone-16',
        },
      ]);
    }

    return makeJsonResponse(200, []);
  }) as typeof fetch;

  try {
    // 4. Watchlist OPTIONS
    const optRes = await watchlistRouteModule.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(
      optRes.headers.get('access-control-allow-methods'),
      'GET, POST, OPTIONS'
    );

    // 5. Watchlist GET: prototype-pollution slugs & lone surrogates
    const unsafeSlugsRes = await watchlistRouteModule.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/watchlist?slugs=__proto__,constructor,prototype'
      )
    );
    assert.equal(unsafeSlugsRes.status, 200);
    const unsafeSlugsJson = (await unsafeSlugsRes.json()) as {
      ok: boolean;
      count: number;
      items: Record<string, unknown>;
    };
    assert.equal(unsafeSlugsJson.ok, true);
    assert.equal(unsafeSlugsJson.count, 0);
    assert.deepEqual(unsafeSlugsJson.items, {});

    const loneSurrogateSlugRes = await watchlistRouteModule.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/watchlist?slugs=bad\uD800slug,${RETAIL_SLUG}`
      )
    );
    assert.equal(loneSurrogateSlugRes.status, 200);
    const loneSurrogateSlugJson = (await loneSurrogateSlugRes.json()) as {
      ok: boolean;
      count: number;
      items: Record<string, unknown>;
    };
    assert.equal(loneSurrogateSlugJson.ok, true);
    assert.equal(loneSurrogateSlugJson.count, 1);
    assert.equal(Object.hasOwn(loneSurrogateSlugJson.items, RETAIL_SLUG), true);

    // Synchronous Object.prototype.get/set pollution check on resolveWatchlistMerchantCount
    await withPollutedObjectPrototype(
      {
        get: {
          value: () => {
            throw new Error('polluted Object.prototype.get invoked');
          },
          configurable: true,
          writable: true,
        },
        set: {
          value: () => {
            throw new Error('polluted Object.prototype.set invoked');
          },
          configurable: true,
          writable: true,
        },
      },
      async () => {
        assert.equal(resolveWatchlistMerchantCount(5, 2, 20_000_000), 5);
        assert.equal(
          Object.is(resolveWatchlistMerchantCount(-0, 0, 20_000_000), 0),
          true
        );
      }
    );

    // 6. Watchlist GET under Object.prototype pollution
    const holeWatch = createHoleWatch();
    const sparseCheck = holeWatch.track(new Array(5_000_000));
    sparseCheck[4_999_999] = 'sentinel';
    assert.equal(
      Object.getOwnPropertyNames(sparseCheck).includes('4999999'),
      true
    );
    holeWatch.assertNoHoleScan();

    await withPollutedObjectPrototype(
      {
        polluted: {
          value: 'should-not-leak',
          configurable: true,
          writable: true,
        },
        [RETAIL_SLUG]: {
          value: 'polluted-entry',
          configurable: true,
          writable: true,
        },
      },
      async () => {
        const res = await watchlistRouteModule.GET(
          new NextRequest(
            `https://rate.vn/api/v1/rate/watchlist?slugs=${RETAIL_SLUG}`
          )
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=30, stale-while-revalidate=120'
        );
        const body = (await res.json()) as {
          ok: boolean;
          count: number;
          items: Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.count, 1);
        assert.equal(Object.hasOwn(body.items, RETAIL_SLUG), true);
        assert.equal(Object.hasOwn(body.items, 'polluted'), false);
      }
    );

    // 7. Watchlist GET & POST with revoked Proxy request (must never throw)
    const revokedReq = Proxy.revocable({}, {});
    revokedReq.revoke();
    const getRevokedRes = await watchlistRouteModule.GET(
      revokedReq.proxy as unknown as NextRequest
    );
    assert.equal(getRevokedRes.status, 500);
    assert.equal(getRevokedRes.headers.get('cache-control'), 'no-store');

    // Hardened readBoundedJsonBody + authenticateRateRequest fail closed with 401
    const postRevokedRes = await watchlistRouteModule.POST(
      revokedReq.proxy as unknown as NextRequest
    );
    assert.equal(postRevokedRes.status, 401);
    assert.equal(
      postRevokedRes.headers.get('cache-control'),
      'private, no-store'
    );

    // 8. Watchlist POST: prototype pollution keys, Object.prototype inheritance, lone surrogates, -0
    const postAuthHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GOOD_TOKEN}`,
    };

    for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
      const payload = `{"${unsafeKey}":{"polluted":true},"slug":"${RETAIL_SLUG}","targetPrice":19000000}`;
      const res = await watchlistRouteModule.POST(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
          method: 'POST',
          headers: postAuthHeaders,
          body: payload,
        })
      );
      assert.equal(
        res.status,
        400,
        `POST watchlist must reject own key ${unsafeKey}`
      );
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const json = (await res.json()) as { code?: string };
      assert.equal(json.code, 'INVALID_BODY');
    }

    await withPollutedObjectPrototype(
      {
        slug: { value: RETAIL_SLUG, configurable: true, writable: true },
        targetPrice: { value: 19_000_000, configurable: true, writable: true },
      },
      async () => {
        const res = await watchlistRouteModule.POST(
          new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
            method: 'POST',
            headers: postAuthHeaders,
            body: '{}',
          })
        );
        assert.equal(
          res.status,
          400,
          'POST watchlist must not inherit slug/targetPrice from Object.prototype'
        );
      }
    );

    for (const badBody of [
      { slug: `${RETAIL_SLUG}\uD800`, targetPrice: 19_000_000 },
      { slug: RETAIL_SLUG, targetPrice: '19000000\uDC00' },
      { slug: RETAIL_SLUG, targetPrice: -0 },
      { slug: RETAIL_SLUG, targetPrice: '-0' },
      ['not', 'a', 'record'],
      12345,
    ]) {
      const res = await watchlistRouteModule.POST(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
          method: 'POST',
          headers: postAuthHeaders,
          body: JSON.stringify(badBody),
        })
      );
      assert.equal(
        res.status,
        400,
        `POST watchlist must reject invalid body: ${JSON.stringify(badBody)}`
      );
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
    }

    // RPC response with unsafe keys is sanitized without leaking __proto__/constructor/prototype
    rpcStatus = 200;
    rpcJsonBody =
      '{"id":"alert-safe","__proto__":{"pwn":1},"constructor":"bad","prototype":"bad"}';
    const safeRpcRes = await watchlistRouteModule.POST(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
        method: 'POST',
        headers: postAuthHeaders,
        body: JSON.stringify({
          slug: RETAIL_SLUG,
          targetPrice: 19_000_000,
          locale: 'vi\uD800',
        }),
      })
    );
    assert.equal(safeRpcRes.status, 200);
    assert.equal(safeRpcRes.headers.get('cache-control'), 'private, no-store');
    const safeRpcJson = (await safeRpcRes.json()) as {
      ok: boolean;
      persistedInCloud: boolean;
      data: Record<string, unknown>;
    };
    assert.equal(safeRpcJson.ok, true);
    assert.equal(safeRpcJson.persistedInCloud, true);
    assert.equal(safeRpcJson.data.id, 'alert-safe');
    assert.equal(Object.hasOwn(safeRpcJson.data, '__proto__'), false);
    assert.equal(Object.hasOwn(safeRpcJson.data, 'constructor'), false);
    assert.equal(Object.hasOwn(safeRpcJson.data, 'prototype'), false);

    // 9. Unsubscribe route guards
    const validToken = signAlertUnsubscribeToken(
      {
        aid: '11111111-2222-4333-8444-555555555555',
        email: 'buyer@example.com',
        mid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        iat: Math.floor(Date.now() / 1000) - 60,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      HMAC_FIXTURE_INPUT
    );

    const unsubOpt = await unsubscribeRouteModule.OPTIONS();
    assert.equal(unsubOpt.status, 204);
    assert.equal(unsubOpt.headers.get('cache-control'), 'no-store');
    assert.equal(unsubOpt.headers.get('allow'), 'GET, POST, OPTIONS');

    // GET with lone surrogate in token -> 400 MALFORMED_TOKEN
    const unsubGetBadToken = await unsubscribeRouteModule.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${validToken}\uD800`
      )
    );
    assert.equal(unsubGetBadToken.status, 400);
    assert.equal(unsubGetBadToken.headers.get('cache-control'), 'no-store');
    assert.equal(
      ((await unsubGetBadToken.json()) as { code?: string }).code,
      'MALFORMED_TOKEN'
    );

    // GET with lone surrogate in locale -> falls back to /watchlist safely
    const unsubGetBadLocale = await unsubscribeRouteModule.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(validToken)}&locale=en\uDC00`
      )
    );
    assert.equal(unsubGetBadLocale.status, 303);
    assert.equal(unsubGetBadLocale.headers.get('cache-control'), 'no-store');
    const redirectLocation = unsubGetBadLocale.headers.get('location') ?? '';
    assert.equal(
      redirectLocation.startsWith('https://rate.vn/watchlist?unsubscribe='),
      true,
      `Expected fallback /watchlist redirect, got: ${redirectLocation}`
    );

    // GET & POST with revoked Proxy request -> clean 400/500 without throwing
    const unsubGetRevoked = await unsubscribeRouteModule.GET(
      revokedReq.proxy as unknown as NextRequest
    );
    assert.equal(unsubGetRevoked.status, 400);
    assert.equal(unsubGetRevoked.headers.get('cache-control'), 'no-store');
    assert.equal(
      ((await unsubGetRevoked.json()) as { code?: string }).code,
      'MALFORMED_TOKEN'
    );

    const unsubPostRevoked = await unsubscribeRouteModule.POST(
      revokedReq.proxy as unknown as NextRequest
    );
    assert.equal(unsubPostRevoked.status, 500);
    assert.equal(unsubPostRevoked.headers.get('cache-control'), 'no-store');

    // POST JSON with Object.prototype.token polluted and body {} -> 400 INVALID_TOKEN
    unsubscribePostRateLimiter.pruneExpired(Date.now() + 120_000);
    await withPollutedObjectPrototype(
      {
        token: { value: validToken, configurable: true, writable: true },
      },
      async () => {
        const res = await unsubscribeRouteModule.POST(
          new NextRequest('https://rate.vn/api/v1/rate/watchlist/unsubscribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://rate.vn',
              Host: 'rate.vn',
              'Sec-Fetch-Site': 'same-origin',
            },
            body: '{}',
          })
        );
        assert.equal(
          res.status,
          400,
          'POST unsubscribe must not inherit token from Object.prototype'
        );
        assert.equal(
          ((await res.json()) as { code?: string }).code,
          'INVALID_TOKEN'
        );
      }
    );

    // POST JSON with lone surrogate in token -> 400 INVALID_TOKEN
    const unsubPostSurrogateToken = await unsubscribeRouteModule.POST(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/unsubscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://rate.vn',
          Host: 'rate.vn',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ token: `${validToken}\uD800` }),
      })
    );
    assert.equal(unsubPostSurrogateToken.status, 400);
    assert.equal(
      ((await unsubPostSurrogateToken.json()) as { code?: string }).code,
      'INVALID_TOKEN'
    );

    // POST JSON with forbidden prototype keys -> 400 INVALID_BODY
    for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
      const res = await unsubscribeRouteModule.POST(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/unsubscribe', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://rate.vn',
            Host: 'rate.vn',
            'Sec-Fetch-Site': 'same-origin',
          },
          body: `{"${unsafeKey}":{},"token":"${validToken}"}`,
        })
      );
      assert.equal(res.status, 400);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        'INVALID_BODY'
      );
    }

    // POST with non-decimal Content-Length -> 400 INVALID_BODY
    const unsubPostHexLen = await unsubscribeRouteModule.POST(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/unsubscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '0x10',
          Origin: 'https://rate.vn',
          Host: 'rate.vn',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ token: validToken }),
      })
    );
    assert.equal(unsubPostHexLen.status, 400);
    assert.equal(
      ((await unsubPostHexLen.json()) as { code?: string }).code,
      'INVALID_BODY'
    );

    // POST with lone surrogate in form query token -> 400 INVALID_TOKEN or MALFORMED_TOKEN
    const unsubFormBadQuery = await unsubscribeRouteModule.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${validToken}\uDC00`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'List-Unsubscribe=One-Click',
        }
      )
    );
    assert.equal(unsubFormBadQuery.status, 400);
    const unsubFormBadQueryCode = (
      (await unsubFormBadQuery.json()) as { code?: string }
    ).code;
    assert.equal(
      unsubFormBadQueryCode === 'INVALID_TOKEN' ||
        unsubFormBadQueryCode === 'MALFORMED_TOKEN',
      true
    );

    // Valid POST under Object.prototype pollution succeeds and sends clean webhook JSON
    unsubscribePostRateLimiter.pruneExpired(Date.now() + 120_000);
    lastWebhookBody = '';
    await withPollutedObjectPrototype(
      {
        polluted: {
          value: 'should-not-leak',
          configurable: true,
          writable: true,
        },
        event: {
          value: 'hijacked',
          configurable: true,
          writable: true,
        },
      },
      async () => {
        const res = await unsubscribeRouteModule.POST(
          new NextRequest('https://rate.vn/api/v1/rate/watchlist/unsubscribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://rate.vn',
              Host: 'rate.vn',
              'Sec-Fetch-Site': 'same-origin',
            },
            body: JSON.stringify({ token: validToken }),
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const json = (await res.json()) as {
          ok: boolean;
          unsubscribed: boolean;
        };
        assert.equal(json.ok, true);
        assert.equal(json.unsubscribed, true);
        const webhookParsed = JSON.parse(lastWebhookBody) as Record<
          string,
          unknown
        >;
        assert.equal(webhookParsed.event, 'price_alert.unsubscribed');
        assert.equal(webhookParsed.email, 'buyer@example.com');
        assert.equal(Object.hasOwn(webhookParsed, 'polluted'), false);
      }
    );

    console.warn(
      'All watchlist & watchlist-unsubscribe route guard tests passed'
    );
  } finally {
    globalThis.fetch = prevFetch;
    (dns.promises as { lookup: unknown }).lookup = prevLookup;
    unsubscribePostRateLimiter.pruneExpired(Date.now() + 120_000);
    if (prevSupabaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
    }
    if (prevAnonKey === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnonKey;
    }
    if (prevUnsubSecret === undefined) {
      delete process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
    } else {
      process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = prevUnsubSecret;
    }
    if (prevWebhookUrl === undefined) {
      delete process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;
    } else {
      process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = prevWebhookUrl;
    }
    if (prevResendKey === undefined) {
      delete process.env.RESEND_API_KEY;
    } else {
      process.env.RESEND_API_KEY = prevResendKey;
    }
    if (prevResendAudience === undefined) {
      delete process.env.RESEND_AUDIENCE_ID;
    } else {
      process.env.RESEND_AUDIENCE_ID = prevResendAudience;
    }
    if (prevAppPublicUrl === undefined) {
      delete process.env.APP_PUBLIC_URL;
    } else {
      process.env.APP_PUBLIC_URL = prevAppPublicUrl;
    }
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
