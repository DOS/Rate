/**
 * Guard unit tests for:
 * - apps/web/src/app/api/v1/rate/extension/ingest/route.ts
 * - apps/web/src/app/api/v1/rate/extension/lookup/route.ts
 * - apps/web/src/app/api/v1/rate/extension/submitter/route.ts
 * - apps/web/src/app/api/v1/rate/extension/observation/route.ts
 *
 * Covers Next.js App Router export surface, prototype pollution, revoked
 * Proxies, sparse arrays (with createHoleWatch, zero tight wall-clock
 * assertions), throwing getters, -0/non-finite numbers, lone UTF-16
 * surrogates, display_name additive fields, and strict 5-star ratings.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const INGEST_KEY = 'a'.repeat(40);
const NETWORK_SALT = 'b'.repeat(24);
const SUBMITTER_ID = '11111111-2222-4333-8444-555555555555';
const MASTER_ID = '22222222-2222-4222-8222-222222222128';
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

let lastRpcName = '';
let lastRpcBody: Record<string, unknown> | null = null;
let rpcResponder: (
  rpcName: string,
  body: Record<string, unknown> | null
) => { status: number; json: unknown } = (rpcName) => {
  if (rpcName === 'register_extension_submitter') {
    return { status: 200, json: SUBMITTER_ID };
  }
  if (rpcName === 'delete_extension_submitter') {
    return { status: 200, json: 0 };
  }
  if (rpcName === 'submit_extension_observation') {
    return { status: 200, json: { status: 'quarantined' } };
  }
  if (rpcName === 'enqueue_crowd_verify_signal') {
    return {
      status: 200,
      json: {
        job_id: '33333333-3333-4333-8333-333333333333',
        job_state: 'queued',
      },
    };
  }
  if (rpcName === 'search_master_products') {
    return { status: 200, json: catalogRows };
  }
  return { status: 200, json: [] };
};

let catalogRows: Array<Record<string, unknown>> = [];
let trustOfferRows: Array<Record<string, unknown>> = [];

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function createStubFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(urlStr);

    if (url.pathname.includes('/rest/v1/rpc/')) {
      const rpcName = url.pathname.split('/rest/v1/rpc/')[1] ?? '';
      let parsedBody: Record<string, unknown> | null = null;
      if (typeof init?.body === 'string') {
        try {
          parsedBody = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          parsedBody = null;
        }
      }
      lastRpcName = rpcName;
      lastRpcBody = parsedBody;
      const reply = rpcResponder(rpcName, parsedBody);
      return jsonResponse(reply.status, reply.json);
    }

    if (url.pathname === '/rest/v1/v_products_with_merchant_trust') {
      const from = Number(url.searchParams.get('offset') ?? 0);
      const total = trustOfferRows.length;
      if (from > 0 || total === 0) {
        return jsonResponse(200, [], { 'content-range': `*/${total}` });
      }
      return jsonResponse(200, trustOfferRows, {
        'content-range': `0-${total - 1}/${total}`,
      });
    }

    if (url.pathname === '/rest/v1/price_history') {
      return jsonResponse(200, []);
    }

    return jsonResponse(200, []);
  }) as typeof fetch;
}

function makeDescriptor(value: unknown): PropertyDescriptor {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

async function withPollutedPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const keys = Object.keys(props);
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, makeDescriptor(props[key]));
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
}

function makeValidObservation() {
  return {
    schema_version: 1,
    marketplace: 'shopee',
    listing_url: 'https://shopee.vn/iphone-16-i.123.456',
    external_item_id: '456',
    external_shop_id: '123',
    sku_id: '789',
    variant_label: 'Black, 128GB',
    price_vnd: 19_990_000,
    list_price_vnd: 22_990_000,
    stock_state: 'in_stock',
    stock_qty: 12,
    observed_at: new Date().toISOString(),
    extractor: { source: 'json_ld', extension_version: '2.1.0' },
  };
}

let ipCounter = 1;
function nextIp(): string {
  ipCounter += 1;
  return `198.51.100.${(ipCounter % 200) + 10}`;
}

async function main(): Promise<void> {
  const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const origAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const origObsEnabled = process.env.RATE_EXTENSION_OBSERVATIONS;
  const origIngestKey = process.env.RATE_EXTENSION_INGEST_KEY;
  const origSalt = process.env.RATE_NETWORK_HASH_SALT;
  const origFetch = globalThis.fetch;

  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
  process.env.RATE_EXTENSION_OBSERVATIONS = '1';
  process.env.RATE_EXTENSION_INGEST_KEY = INGEST_KEY;
  process.env.RATE_NETWORK_HASH_SALT = NETWORK_SALT;
  globalThis.fetch = createStubFetch();

  try {
    const ingestRoute =
      await import('@/app/api/v1/rate/extension/ingest/route');
    const lookupRoute =
      await import('@/app/api/v1/rate/extension/lookup/route');
    const submitterRoute =
      await import('@/app/api/v1/rate/extension/submitter/route');
    const observationRoute =
      await import('@/app/api/v1/rate/extension/observation/route');

    // 1. Next.js 16 App Router export surface: zero added non-route exports
    assert.deepEqual(
      Object.keys(ingestRoute).sort(),
      ['OPTIONS', 'POST'],
      'extension/ingest/route.ts must only export OPTIONS and POST'
    );
    assert.deepEqual(
      Object.keys(lookupRoute).sort(),
      ['GET', 'OPTIONS'],
      'extension/lookup/route.ts must only export GET and OPTIONS'
    );
    assert.deepEqual(
      Object.keys(submitterRoute).sort(),
      ['DELETE', 'OPTIONS', 'POST'],
      'extension/submitter/route.ts must only export DELETE, OPTIONS, and POST'
    );
    assert.deepEqual(
      Object.keys(observationRoute).sort(),
      ['OPTIONS', 'POST'],
      'extension/observation/route.ts must only export OPTIONS and POST'
    );

    // 2. OPTIONS handlers preserve 204 and CORS headers (and handle revoked Proxy)
    {
      const ingestOpt = await ingestRoute.OPTIONS();
      assert.equal(ingestOpt.status, 204);
      assert.equal(ingestOpt.headers.get('access-control-allow-origin'), '*');
      assert.equal(ingestOpt.headers.get('cache-control'), 'no-store');

      const lookupOpt = await lookupRoute.OPTIONS();
      assert.equal(lookupOpt.status, 204);
      assert.equal(lookupOpt.headers.get('access-control-allow-origin'), '*');

      const extReq = new Request(
        'https://rate.vn/api/v1/rate/extension/submitter',
        {
          method: 'OPTIONS',
          headers: { origin: EXT_ORIGIN },
        }
      );
      const subOpt = submitterRoute.OPTIONS(extReq);
      assert.equal(subOpt.status, 204);
      assert.equal(
        subOpt.headers.get('access-control-allow-origin'),
        EXT_ORIGIN
      );

      const obsOpt = observationRoute.OPTIONS(extReq);
      assert.equal(obsOpt.status, 204);
      assert.equal(
        obsOpt.headers.get('access-control-allow-origin'),
        EXT_ORIGIN
      );

      const { proxy: revokedReq, revoke } = Proxy.revocable({}, {});
      revoke();
      const subRevokedOpt = submitterRoute.OPTIONS(
        revokedReq as unknown as Request
      );
      assert.equal(subRevokedOpt.status, 204);
      const obsRevokedOpt = observationRoute.OPTIONS(
        revokedReq as unknown as Request
      );
      assert.equal(obsRevokedOpt.status, 204);
    }

    // 3. POST /api/v1/rate/extension/ingest: lone surrogates, -0, __proto__, prototype pollution, sparse array, revoked Proxy
    {
      const rawJson =
        '{"__proto__":{"polluted":true},"platform":"shopee","externalItemId":"item-999\\uD800",' +
        '"url":"https://shopee.vn/iphone-16-i.123.999\\uDC00","title":"Apple iPhone 16 128GB\\uD800",' +
        '"selectedVariant":"Black 128GB\\uDC00","price":21990000,"ratingStar":-0,"ratingCount":-0,' +
        '"userConsentOptIn":true}';
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/extension/ingest',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': nextIp(),
          },
          body: rawJson,
        }
      );
      const res = await ingestRoute.POST(req);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(
        Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'),
        false,
        '__proto__ key must never pollute Object.prototype'
      );
      const json = (await res.json()) as { ok: boolean };
      assert.equal(json.ok, true);

      // Prototype pollution must not supply missing required fields
      const emptyReq = new NextRequest(
        'https://rate.vn/api/v1/rate/extension/ingest',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': nextIp(),
          },
          body: '{}',
        }
      );
      await withPollutedPrototype(
        {
          platform: 'shopee',
          externalItemId: '999',
          url: 'https://shopee.vn/iphone-16-i.123.999',
          title: 'Polluted Title',
          price: 1000000,
          userConsentOptIn: true,
        },
        async () => {
          const emptyRes = await ingestRoute.POST(emptyReq);
          assert.equal(
            emptyRes.status,
            400,
            'empty body must fail validation even under Object.prototype pollution'
          );
        }
      );

      // Sparse array inside JSON body must not scan holes
      const holeWatch = createHoleWatch();
      const sparseExtra = new Array<string>(10_000_000);
      sparseExtra[0] = 'present\uD800';
      const trackedSparse = holeWatch.track(sparseExtra);
      const origJsonParse = JSON.parse;
      JSON.parse = ((
        text: string,
        reviver?: (k: string, v: unknown) => unknown
      ) => {
        const parsed = origJsonParse(text, reviver);
        if (parsed && typeof parsed === 'object' && 'sparseMarker' in parsed) {
          (parsed as Record<string, unknown>).extra = trackedSparse;
        }
        return parsed;
      }) as typeof JSON.parse;
      try {
        const sparseReq = new NextRequest(
          'https://rate.vn/api/v1/rate/extension/ingest',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': nextIp(),
            },
            body: JSON.stringify({
              sparseMarker: true,
              platform: 'shopee',
              externalItemId: 'item-sparse-1',
              url: 'https://shopee.vn/iphone-16-i.123.1001',
              title: 'Apple iPhone 16 128GB',
              price: 21_990_000,
              userConsentOptIn: true,
            }),
          }
        );
        const sparseRes = await ingestRoute.POST(sparseReq);
        assert.equal(sparseRes.status, 200);
        holeWatch.assertNoHoleScan();
      } finally {
        JSON.parse = origJsonParse;
      }

      // Invalid URL without platform/externalItemId preserves rejected_invalid_url contract
      const badUrlReq = new NextRequest(
        'https://rate.vn/api/v1/rate/extension/ingest',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': nextIp(),
          },
          body: JSON.stringify({
            url: 'https://example.com/not-a-store',
            title: 'Random Page Title',
            price: 1_000_000,
            userConsentOptIn: true,
          }),
        }
      );
      const badUrlRes = await ingestRoute.POST(badUrlReq);
      assert.equal(badUrlRes.status, 200);
      const badUrlJson = (await badUrlRes.json()) as {
        ok: boolean;
        data: { accepted: boolean; jobState: string };
      };
      assert.equal(badUrlJson.ok, true);
      assert.equal(badUrlJson.data.accepted, false);
      assert.equal(badUrlJson.data.jobState, 'rejected_invalid_url');

      // Revoked Proxy request returns 500 with no-store instead of throwing
      const { proxy: revokedReq, revoke } = Proxy.revocable({}, {});
      revoke();
      const revokedRes = await ingestRoute.POST(
        revokedReq as unknown as NextRequest
      );
      assert.equal(revokedRes.status, 500);
      assert.equal(revokedRes.headers.get('cache-control'), 'no-store');
      assert.equal(revokedRes.headers.get('access-control-allow-origin'), '*');
    }

    // 4. GET /api/v1/rate/extension/lookup: lone surrogates, display_name, 5-star ratings, sparse offers, prototype pollution, revoked Proxy
    {
      // Missing params preserves 400 + capabilities + no-store
      const missingRes = await lookupRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/extension/lookup', {
          headers: { 'x-forwarded-for': nextIp() },
        })
      );
      assert.equal(missingRes.status, 400);
      assert.equal(missingRes.headers.get('cache-control'), 'no-store');
      const missingBody = (await missingRes.json()) as {
        ok: boolean;
        capabilities: unknown;
      };
      assert.equal(missingBody.ok, false);
      assert.ok(missingBody.capabilities);

      catalogRows = [
        {
          id: MASTER_ID,
          slug: 'apple-iphone-16-128gb',
          name: 'Apple iPhone 16 128GB',
          brand: 'Apple',
          model: 'iPhone 16',
          status: 'published',
          storage_gb: 128,
          ram_gb: 8,
          min_price: 21_990_000,
          max_price: 23_990_000,
          merchant_count: 1,
          total_reviews: 20,
          authentic_review_count: 18,
          rating_score: 4.35,
          specifications: { category_slug: 'smartphones' },
          key_specs: {},
        },
      ];
      trustOfferRows = [
        {
          id: '44444444-4444-4444-8444-444444444001',
          cluster_id: MASTER_ID,
          merchant_id: 'm-1',
          platform: 'cellphones',
          title: 'Apple iPhone 16 128GB',
          price_current: 21_990_000,
          price_original: 23_990_000,
          currency: 'VND',
          stock: 10,
          rating_star: 4.8,
          rating_count: 100,
          url: 'https://cellphones.com.vn/iphone-16-128gb.html',
          merchant_name: 'CellphoneS',
          merchant_is_official: true,
          threat_risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
        },
      ];

      // Lone UTF-16 surrogates in query params + locale + -0 price
      const loneLookupRes = await lookupRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/extension/lookup?title=Apple%20iPhone%2016%20128GB%ED%A0%80&locale=en%ED%B0%80&mode=pill&price=-0',
          { headers: { 'x-forwarded-for': nextIp() } }
        )
      );
      assert.equal(loneLookupRes.status, 200);
      assert.equal(
        loneLookupRes.headers.get('cache-control'),
        'public, s-maxage=30, stale-while-revalidate=120'
      );
      const loneLookupBody = (await loneLookupRes.json()) as {
        ok: boolean;
        data: {
          masterProduct: {
            display_name?: string;
            rating_score?: number | null;
            rating_score_5?: number | null;
          } | null;
        };
      };
      assert.equal(loneLookupBody.ok, true);
      assert.ok(loneLookupBody.data.masterProduct);
      assert.equal(
        typeof loneLookupBody.data.masterProduct?.display_name,
        'string'
      );
      assert.equal(loneLookupBody.data.masterProduct?.rating_score, 4.35);
      assert.equal(loneLookupBody.data.masterProduct?.rating_score_5, 4.4);

      // Prototype pollution must not leak or break lookup
      const pollutedReq = new NextRequest(
        'https://rate.vn/api/v1/rate/extension/lookup?title=Apple+iPhone+16+128GB&mode=pill',
        { headers: { 'x-forwarded-for': nextIp() } }
      );
      await withPollutedPrototype(
        {
          masterProduct: { id: 'polluted' },
          allOffers: [{ id: 'polluted' }],
          merchantProfile: { id: 'polluted' },
        },
        async () => {
          const pollutedRes = await lookupRoute.GET(pollutedReq);
          assert.equal(pollutedRes.status, 200);
          const pollutedBody = (await pollutedRes.json()) as {
            ok: boolean;
            data: { masterProduct: { id: string } | null };
          };
          assert.equal(pollutedBody.ok, true);
          assert.equal(pollutedBody.data.masterProduct?.id, MASTER_ID);
        }
      );

      // Revoked Proxy request returns 500 with no-store
      const { proxy: revokedReq, revoke } = Proxy.revocable({}, {});
      revoke();
      const revokedLookupRes = await lookupRoute.GET(
        revokedReq as unknown as NextRequest
      );
      assert.equal(revokedLookupRes.status, 500);
      assert.equal(revokedLookupRes.headers.get('cache-control'), 'no-store');
    }

    // 5. POST & DELETE /api/v1/rate/extension/submitter
    {
      // Disabled returns 404 even for revoked Proxy
      process.env.RATE_EXTENSION_OBSERVATIONS = '0';
      const { proxy: revokedDisabled, revoke: revokeDisabled } =
        Proxy.revocable({}, {});
      revokeDisabled();
      const disabledPost = await submitterRoute.POST(
        revokedDisabled as unknown as Request
      );
      assert.equal(disabledPost.status, 404);
      const disabledDel = await submitterRoute.DELETE(
        revokedDisabled as unknown as Request
      );
      assert.equal(disabledDel.status, 404);
      process.env.RATE_EXTENSION_OBSERVATIONS = '1';

      // Web page origin refused with 403
      const webOriginReq = new Request(
        'https://rate.vn/api/v1/rate/extension/submitter',
        {
          method: 'POST',
          headers: {
            origin: 'https://evil.example',
            'x-forwarded-for': nextIp(),
          },
        }
      );
      const webOriginRes = await submitterRoute.POST(webOriginReq);
      assert.equal(webOriginRes.status, 403);

      // Revoked Proxy POST returns 502 instead of throwing
      const { proxy: revokedPostReq, revoke: revokePost } = Proxy.revocable(
        {},
        {}
      );
      revokePost();
      const revokedPostRes = await submitterRoute.POST(
        revokedPostReq as unknown as Request
      );
      assert.equal(revokedPostRes.status, 502);

      // Throwing headers getter on Request returns 502 instead of throwing
      const throwingHeadersReq = new Request(
        'https://rate.vn/api/v1/rate/extension/submitter',
        { method: 'POST' }
      );
      Object.defineProperty(throwingHeadersReq, 'headers', {
        get() {
          throw new Error('hostile headers getter');
        },
        configurable: true,
      });
      const throwingHeadersRes = await submitterRoute.POST(throwingHeadersReq);
      assert.equal(throwingHeadersRes.status, 502);

      // Valid POST with lone surrogate in RPC response UUID gets sanitized and succeeds
      const origResponder = rpcResponder;
      rpcResponder = (rpcName, body) => {
        if (rpcName === 'register_extension_submitter') {
          return { status: 200, json: `${SUBMITTER_ID}\uD800` };
        }
        return origResponder(rpcName, body);
      };
      try {
        const okPostRes = await submitterRoute.POST(
          new Request('https://rate.vn/api/v1/rate/extension/submitter', {
            method: 'POST',
            headers: {
              origin: EXT_ORIGIN,
              'x-forwarded-for': nextIp(),
            },
          })
        );
        assert.equal(okPostRes.status, 200);
        const okPostBody = (await okPostRes.json()) as {
          ok: boolean;
          submitterId: string;
        };
        assert.equal(okPostBody.ok, true);
        assert.equal(okPostBody.submitterId, SUBMITTER_ID);
      } finally {
        rpcResponder = origResponder;
      }

      // DELETE: prototype pollution must NOT supply submitterId
      const emptyDelReq = new Request(
        'https://rate.vn/api/v1/rate/extension/submitter',
        {
          method: 'DELETE',
          headers: {
            origin: EXT_ORIGIN,
            'content-type': 'application/json',
            'x-forwarded-for': nextIp(),
          },
          body: '{}',
        }
      );
      await withPollutedPrototype({ submitterId: SUBMITTER_ID }, async () => {
        const emptyDelRes = await submitterRoute.DELETE(emptyDelReq);
        assert.equal(emptyDelRes.status, 400);
        const emptyDelBody = (await emptyDelRes.json()) as { code: string };
        assert.equal(emptyDelBody.code, 'INVALID_SUBMITTER');
      });

      // DELETE: lone surrogate in submitterId + __proto__ + sparse array (createHoleWatch)
      const holeWatch = createHoleWatch();
      const sparseExtra = new Array<string>(10_000_000);
      sparseExtra[0] = 'x';
      const trackedSparse = holeWatch.track(sparseExtra);
      const origJsonParse = JSON.parse;
      JSON.parse = ((
        text: string,
        reviver?: (k: string, v: unknown) => unknown
      ) => {
        const parsed = origJsonParse(text, reviver);
        if (parsed && typeof parsed === 'object' && 'sparseDel' in parsed) {
          (parsed as Record<string, unknown>).extra = trackedSparse;
        }
        return parsed;
      }) as typeof JSON.parse;
      try {
        const delRes = await submitterRoute.DELETE(
          new Request('https://rate.vn/api/v1/rate/extension/submitter', {
            method: 'DELETE',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': nextIp(),
            },
            body: `{"__proto__":{"pwned":1},"sparseDel":true,"submitterId":"${SUBMITTER_ID}\\uD800"}`,
          })
        );
        assert.equal(delRes.status, 200);
        assert.equal(lastRpcName, 'delete_extension_submitter');
        assert.equal(lastRpcBody?.p_submitter_id, SUBMITTER_ID);
        holeWatch.assertNoHoleScan();
      } finally {
        JSON.parse = origJsonParse;
      }

      // DELETE: revoked Proxy returns 415 instead of throwing
      const { proxy: revokedDel, revoke: revokeDel } = Proxy.revocable({}, {});
      revokeDel();
      const revokedDelRes = await submitterRoute.DELETE(
        revokedDel as unknown as Request
      );
      assert.equal(revokedDelRes.status, 415);

      // POST 429 emits RateLimit-Policy: 10;w=60 and exposes it via CORS
      const postRateLimitIp = nextIp();
      for (let i = 0; i < 10; i += 1) {
        const res = await submitterRoute.POST(
          new Request('https://rate.vn/api/v1/rate/extension/submitter', {
            method: 'POST',
            headers: {
              origin: EXT_ORIGIN,
              'x-forwarded-for': postRateLimitIp,
            },
          })
        );
        assert.equal(res.status, 200);
      }
      const postLimitedRes = await submitterRoute.POST(
        new Request('https://rate.vn/api/v1/rate/extension/submitter', {
          method: 'POST',
          headers: {
            origin: EXT_ORIGIN,
            'x-forwarded-for': postRateLimitIp,
          },
        })
      );
      assert.equal(postLimitedRes.status, 429);
      assert.equal(postLimitedRes.headers.get('ratelimit-policy'), '10;w=60');
      assert.equal(postLimitedRes.headers.get('ratelimit-limit'), '10');
      assert.equal(postLimitedRes.headers.get('ratelimit-remaining'), '0');
      assert.equal(
        postLimitedRes.headers.get('access-control-allow-origin'),
        EXT_ORIGIN
      );
      assert.equal(postLimitedRes.headers.get('cache-control'), 'no-store');
      const postExposeHeaders = (
        postLimitedRes.headers.get('access-control-expose-headers') ?? ''
      )
        .split(',')
        .map((h) => h.trim().toLowerCase());
      assert.equal(postExposeHeaders.includes('ratelimit-policy'), true);

      // DELETE 429 emits RateLimit-Policy: 10;w=60 and exposes it via CORS
      const delRateLimitIp = nextIp();
      for (let i = 0; i < 10; i += 1) {
        const res = await submitterRoute.DELETE(
          new Request('https://rate.vn/api/v1/rate/extension/submitter', {
            method: 'DELETE',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': delRateLimitIp,
            },
            body: '{}',
          })
        );
        assert.equal(res.status, 400);
      }
      const delLimitedRes = await submitterRoute.DELETE(
        new Request('https://rate.vn/api/v1/rate/extension/submitter', {
          method: 'DELETE',
          headers: {
            origin: EXT_ORIGIN,
            'content-type': 'application/json',
            'x-forwarded-for': delRateLimitIp,
          },
          body: '{}',
        })
      );
      assert.equal(delLimitedRes.status, 429);
      assert.equal(delLimitedRes.headers.get('ratelimit-policy'), '10;w=60');
      assert.equal(delLimitedRes.headers.get('ratelimit-limit'), '10');
      assert.equal(delLimitedRes.headers.get('ratelimit-remaining'), '0');
      assert.equal(
        delLimitedRes.headers.get('access-control-allow-origin'),
        EXT_ORIGIN
      );
      assert.equal(delLimitedRes.headers.get('cache-control'), 'no-store');
      const delExposeHeaders = (
        delLimitedRes.headers.get('access-control-expose-headers') ?? ''
      )
        .split(',')
        .map((h) => h.trim().toLowerCase());
      assert.equal(delExposeHeaders.includes('ratelimit-policy'), true);
    }

    // 6. POST /api/v1/rate/extension/observation
    {
      // Revoked Proxy returns 415 instead of throwing
      const { proxy: revokedObs, revoke: revokeObs } = Proxy.revocable({}, {});
      revokeObs();
      const revokedObsRes = await observationRoute.POST(
        revokedObs as unknown as Request
      );
      assert.equal(revokedObsRes.status, 415);

      // Web page origin refused with 403
      const webObsRes = await observationRoute.POST(
        new Request('https://rate.vn/api/v1/rate/extension/observation', {
          method: 'POST',
          headers: {
            origin: 'https://evil.example',
            'content-type': 'application/json',
            'x-forwarded-for': nextIp(),
          },
          body: '{}',
        })
      );
      assert.equal(webObsRes.status, 403);

      // Prototype pollution must NOT supply submitterId, observation, or status='quarantined'
      const emptyObsReq = new Request(
        'https://rate.vn/api/v1/rate/extension/observation',
        {
          method: 'POST',
          headers: {
            origin: EXT_ORIGIN,
            'content-type': 'application/json',
            'x-forwarded-for': nextIp(),
          },
          body: '{}',
        }
      );
      const validObsReq = new Request(
        'https://rate.vn/api/v1/rate/extension/observation',
        {
          method: 'POST',
          headers: {
            origin: EXT_ORIGIN,
            'content-type': 'application/json',
            'x-forwarded-for': nextIp(),
          },
          body: JSON.stringify({
            submitterId: SUBMITTER_ID,
            observation: makeValidObservation(),
          }),
        }
      );
      await withPollutedPrototype(
        {
          submitterId: SUBMITTER_ID,
          observation: makeValidObservation(),
          status: 'quarantined',
        },
        async () => {
          const emptyObsRes = await observationRoute.POST(emptyObsReq);
          assert.equal(emptyObsRes.status, 400);
          const emptyObsBody = (await emptyObsRes.json()) as { code: string };
          assert.equal(emptyObsBody.code, 'INVALID_SUBMITTER');

          // When RPC returns {}, polluted Object.prototype.status must NOT leak 'quarantined'
          const origResponder = rpcResponder;
          rpcResponder = (rpcName, body) => {
            if (rpcName === 'submit_extension_observation') {
              return { status: 200, json: {} };
            }
            return origResponder(rpcName, body);
          };
          try {
            const validObsRes = await observationRoute.POST(validObsReq);
            assert.equal(validObsRes.status, 200);
            const validObsBody = (await validObsRes.json()) as {
              ok: boolean;
              status: string;
            };
            assert.equal(validObsBody.ok, true);
            assert.equal(
              validObsBody.status,
              'received',
              'polluted Object.prototype.status must not spoof quarantined'
            );
          } finally {
            rpcResponder = origResponder;
          }
        }
      );

      // Lone surrogates + __proto__ + sparse array (createHoleWatch) in observation body
      const holeWatch = createHoleWatch();
      const sparseExtra = new Array<string>(10_000_000);
      sparseExtra[0] = 'ok\uD800';
      const trackedSparse = holeWatch.track(sparseExtra);
      const origJsonParse = JSON.parse;
      JSON.parse = ((
        text: string,
        reviver?: (k: string, v: unknown) => unknown
      ) => {
        const parsed = origJsonParse(text, reviver);
        if (parsed && typeof parsed === 'object' && 'sparseObs' in parsed) {
          (parsed as Record<string, unknown>).extra = trackedSparse;
        }
        return parsed;
      }) as typeof JSON.parse;
      try {
        const obs = makeValidObservation();
        obs.variant_label = 'Black\uD800, 128GB\uDC00';
        const sparseObsRes = await observationRoute.POST(
          new Request('https://rate.vn/api/v1/rate/extension/observation', {
            method: 'POST',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': nextIp(),
            },
            body: JSON.stringify({
              sparseObs: true,
              submitterId: `${SUBMITTER_ID}\uD800`,
              observation: obs,
            }),
          })
        );
        assert.equal(sparseObsRes.status, 200);
        const sparseObsBody = (await sparseObsRes.json()) as {
          ok: boolean;
          status: string;
        };
        assert.equal(sparseObsBody.ok, true);
        assert.equal(sparseObsBody.status, 'quarantined');
        assert.equal(lastRpcName, 'submit_extension_observation');
        assert.equal(lastRpcBody?.p_submitter_id, SUBMITTER_ID);
        holeWatch.assertNoHoleScan();
      } finally {
        JSON.parse = origJsonParse;
      }

      // POST 429 emits RateLimit-Policy: 60;w=60 and exposes it via CORS
      const obsRateLimitIp = nextIp();
      for (let i = 0; i < 60; i += 1) {
        const res = await observationRoute.POST(
          new Request('https://rate.vn/api/v1/rate/extension/observation', {
            method: 'POST',
            headers: {
              origin: EXT_ORIGIN,
              'content-type': 'application/json',
              'x-forwarded-for': obsRateLimitIp,
            },
            body: '{}',
          })
        );
        assert.equal(res.status, 400);
      }
      const obsLimitedRes = await observationRoute.POST(
        new Request('https://rate.vn/api/v1/rate/extension/observation', {
          method: 'POST',
          headers: {
            origin: EXT_ORIGIN,
            'content-type': 'application/json',
            'x-forwarded-for': obsRateLimitIp,
          },
          body: '{}',
        })
      );
      assert.equal(obsLimitedRes.status, 429);
      assert.equal(obsLimitedRes.headers.get('ratelimit-policy'), '60;w=60');
      assert.equal(obsLimitedRes.headers.get('ratelimit-limit'), '60');
      assert.equal(obsLimitedRes.headers.get('ratelimit-remaining'), '0');
      assert.equal(
        obsLimitedRes.headers.get('access-control-allow-origin'),
        EXT_ORIGIN
      );
      assert.equal(obsLimitedRes.headers.get('cache-control'), 'no-store');
      const obsExposeHeaders = (
        obsLimitedRes.headers.get('access-control-expose-headers') ?? ''
      )
        .split(',')
        .map((h) => h.trim().toLowerCase());
      assert.equal(obsExposeHeaders.includes('ratelimit-policy'), true);
    }

    console.log('extension-routes-guards.test.ts: all assertions passed');
  } finally {
    globalThis.fetch = origFetch;
    if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
    if (origAnon === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origAnon;
    if (origObsEnabled === undefined)
      delete process.env.RATE_EXTENSION_OBSERVATIONS;
    else process.env.RATE_EXTENSION_OBSERVATIONS = origObsEnabled;
    if (origIngestKey === undefined)
      delete process.env.RATE_EXTENSION_INGEST_KEY;
    else process.env.RATE_EXTENSION_INGEST_KEY = origIngestKey;
    if (origSalt === undefined) delete process.env.RATE_NETWORK_HASH_SALT;
    else process.env.RATE_NETWORK_HASH_SALT = origSalt;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
