/**
 * Guard unit tests for:
 * - apps/web/src/app/api/v1/rate/reviews/route.ts
 * - apps/web/src/app/api/v1/rate/reviews/[id]/route.ts
 * - apps/web/src/app/api/reviews/[id]/vote/route.ts
 *
 * Covers Next.js App Router export surface, prototype pollution, revoked
 * Proxies, sparse arrays (with createHoleWatch, zero tight wall-clock
 * assertions), throwing getters, -0/non-finite numbers, and lone UTF-16
 * surrogates.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const GOOD_TOKEN = 'good-guards-user-token';
const USER_ID = '11111111-2222-4333-8444-555555555555';
const MASTER_ID = '99999999-8888-4777-8666-555555555555';
const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ITEM_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const PRODUCT_ID = 'cccccccc-dddd-4eee-8fff-111111111111';
const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-555555555555';

const ELIGIBLE_USER = {
  id: USER_ID,
  email: 'voter@rate.test',
  email_confirmed_at: '2025-01-01T00:00:00Z',
  created_at: '2025-01-01T00:00:00Z',
  is_anonymous: false,
};

let lastRpcBody: Record<string, unknown> | null = null;
function getLastRpcBody(): Record<string, unknown> | null {
  return lastRpcBody;
}
let rpcResponder: (
  rpcName: string,
  body: Record<string, unknown> | null
) => { status: number; json: unknown } = () => ({
  status: 200,
  json: {
    id: REVIEW_ID,
    master_product_id: MASTER_ID,
    author_name: 'Tester',
    rating_star: 5,
    comment: 'A valid community review with enough characters.',
    reviewer_type: 'user',
    criteria_ratings: {
      screen: 5,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
    verdict: 'unanalyzed',
    flag_category: null,
    include_in_rating: false,
    helpfulness_weight: 1,
    created_at: '2026-12-04T00:00:00Z',
  },
});

let voteReviewRowResponder: () => unknown = () => ({
  id: REVIEW_ID,
  upvotes: 3,
  downvotes: 1,
  report_count: 0,
  helpfulness_weight: 1.5,
});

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

    if (url.pathname.endsWith('/auth/v1/user')) {
      const headers = new Headers(init?.headers);
      if (headers.get('authorization') === `Bearer ${GOOD_TOKEN}`) {
        return jsonResponse(200, ELIGIBLE_USER);
      }
      return jsonResponse(401, { message: 'invalid jwt' });
    }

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
      lastRpcBody = parsedBody;
      const reply = rpcResponder(rpcName, parsedBody);
      return jsonResponse(reply.status, reply.json);
    }

    if (url.pathname.endsWith('/rest/v1/categories')) {
      return jsonResponse(200, [
        { id: PHONES_CATEGORY_ID, slug: 'dien-thoai' },
      ]);
    }

    if (url.pathname.endsWith('/rest/v1/master_products')) {
      const select = url.searchParams.get('select') ?? '';
      const itemIdFilter = url.searchParams.get('item_id');
      if (itemIdFilter) {
        return jsonResponse(200, [{ id: MASTER_ID, slug: 'test-phone-guard' }]);
      }
      if (select.includes('category_id')) {
        return jsonResponse(200, {
          id: MASTER_ID,
          slug: 'test-phone-guard',
          category_id: PHONES_CATEGORY_ID,
          status: 'published',
        });
      }
      return jsonResponse(200, {
        id: MASTER_ID,
        slug: 'test-phone-guard',
        item_id: ITEM_ID,
        entity_type: 'product',
        min_price: 10_000_000,
        merchant_count: 2,
      });
    }

    if (url.pathname.endsWith('/rest/v1/products')) {
      const select = url.searchParams.get('select') ?? '';
      if (select.includes('cluster_id')) {
        return jsonResponse(200, { cluster_id: MASTER_ID });
      }
      return jsonResponse(200, []);
    }

    if (url.pathname.endsWith('/rest/v1/items')) {
      return jsonResponse(200, { slug: 'test-item-guard' });
    }

    if (url.pathname.endsWith('/rest/v1/review_votes')) {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        return jsonResponse(200, null);
      }
      return jsonResponse(201, []);
    }

    if (url.pathname.endsWith('/rest/v1/reviews')) {
      const select = url.searchParams.get('select') ?? '';
      if (select.includes('upvotes')) {
        return jsonResponse(200, voteReviewRowResponder());
      }
      if (select.includes('product_id')) {
        return jsonResponse(200, {
          product_id: PRODUCT_ID,
          item_id: ITEM_ID,
        });
      }
      return jsonResponse(200, []);
    }

    return jsonResponse(200, []);
  }) as typeof fetch;
}

function makeAuthedRequest(
  url: string,
  method: string,
  body?: unknown
): NextRequest {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${GOOD_TOKEN}`,
    'x-forwarded-for': '203.0.113.77',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  return new NextRequest(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function withPollutedPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const keys = Object.keys(props);
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
}

async function main() {
  const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const origAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const origV2 = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
  const origFetch = globalThis.fetch;

  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
  process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';
  globalThis.fetch = createStubFetch();

  try {
    const reviewsRoute = await import('@/app/api/v1/rate/reviews/route');
    const reviewItemRoute =
      await import('@/app/api/v1/rate/reviews/[id]/route');
    const voteRoute = await import('@/app/api/reviews/[id]/vote/route');

    // 1. Export surface checks (Next.js 16 App Router rule: no added non-route exports)
    assert.deepEqual(
      Object.keys(reviewsRoute).sort(),
      ['GET', 'OPTIONS', 'POST', 'toReviewItem'],
      'reviews/route.ts must not add any non-route named exports'
    );
    assert.deepEqual(
      Object.keys(reviewItemRoute).sort(),
      ['DELETE', 'OPTIONS', 'PATCH'],
      'reviews/[id]/route.ts must only export valid Next.js route handlers'
    );
    assert.deepEqual(
      Object.keys(voteRoute).sort(),
      ['OPTIONS', 'POST', 'evaluateVoterEligibility'],
      'reviews/[id]/vote/route.ts must not add any non-route named exports'
    );

    // 2. OPTIONS handlers preserve 204 and CORS headers
    for (const [label, handler] of [
      ['reviews', reviewsRoute.OPTIONS],
      ['reviews/[id]', reviewItemRoute.OPTIONS],
      ['reviews/[id]/vote', voteRoute.OPTIONS],
    ] as const) {
      const res = await handler();
      assert.equal(res.status, 204, `${label} OPTIONS must return 204`);
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        '*',
        `${label} OPTIONS must keep CORS origin`
      );
    }

    // 3. GET /api/v1/rate/reviews with lone UTF-16 surrogates & revoked Proxy request
    {
      const loneReq = new NextRequest(
        'https://rate.vn/api/v1/rate/reviews?slug=bad%ED%A0%80slug&v=%ED%B0%80',
        { headers: { 'x-forwarded-for': '198.51.100.10' } }
      );
      const loneRes = await reviewsRoute.GET(loneReq);
      assert.ok(
        loneRes.status === 400 || loneRes.status === 404,
        `GET with lone surrogates must fail cleanly (got ${loneRes.status})`
      );
      assert.equal(loneRes.headers.get('cache-control'), 'no-store');

      const { proxy: revokedReq, revoke } = Proxy.revocable({}, {});
      revoke();
      const revokedRes = await reviewsRoute.GET(
        revokedReq as unknown as NextRequest
      );
      assert.equal(
        revokedRes.status,
        500,
        'GET with revoked Proxy request must return 500 instead of throwing'
      );
      assert.equal(revokedRes.headers.get('cache-control'), 'no-store');
    }

    // 4. POST /api/v1/rate/reviews: prototype pollution, lone surrogates, -0, revoked Proxy
    {
      const rawJson = JSON.stringify({
        masterProductId: MASTER_ID,
        authorName: 'Alice\uD800Test',
        variation: 'Black\uDC00Edition',
        ratingStar: -0,
        comment: 'Great phone battery\uD800 and crisp screen display!',
        criteriaRatings: { screen: 5, battery: 4 },
      }).replace(
        '"criteriaRatings":{',
        '"__proto__":{"polluted":true},"criteriaRatings":{"__proto__":1,'
      );
      const req = new NextRequest('https://rate.vn/api/v1/rate/reviews', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${GOOD_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: rawJson,
      });
      lastRpcBody = null;
      const res = await reviewsRoute.POST(req);
      assert.equal(res.status, 200);
      assert.equal(
        Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'),
        false,
        'POST must never pollute Object.prototype'
      );
      const rpcBody = getLastRpcBody();
      assert.ok(rpcBody, 'POST must invoke submit_community_review RPC');
      assert.equal(rpcBody.p_author_name, 'AliceTest');
      assert.equal(rpcBody.p_variation, 'BlackEdition');
      assert.equal(
        rpcBody.p_comment,
        'Great phone battery and crisp screen display!'
      );
      assert.equal(
        Object.is(rpcBody.p_rating_star, 1),
        true,
        '-0 ratingStar must normalize and clamp to 1'
      );
    }

    // 5. POST /api/v1/rate/reviews under polluted Object.prototype
    await withPollutedPrototype(
      { formVersion: 2, id: 'polluted-id', item_id: ITEM_ID },
      async () => {
        const origRpc = rpcResponder;
        rpcResponder = () => ({ status: 200, json: {} });
        try {
          const req = makeAuthedRequest(
            'https://rate.vn/api/v1/rate/reviews',
            'POST',
            {
              masterProductId: MASTER_ID,
              ratingStar: 4,
              comment: 'Solid build quality and very fast charging speed.',
            }
          );
          const res = await reviewsRoute.POST(req);
          assert.equal(
            res.status,
            502,
            'POST must reject rpcData missing own id even when Object.prototype.id is polluted'
          );
          const body = (await res.json()) as { code?: string };
          assert.equal(body.code, 'PERSIST_FAILED');
        } finally {
          rpcResponder = origRpc;
        }
      }
    );

    // 6. POST /api/v1/rate/reviews sparse-array guard (no hole scanning)
    {
      const holeWatch = createHoleWatch();
      const sparsePros = new Array<string>(10_000_000);
      sparsePros[0] = 'Fast performance';
      const trackedPros = holeWatch.track(sparsePros);

      const origJsonParse = JSON.parse;
      const origV2Env = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
      process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '1';
      JSON.parse = ((
        text: string,
        reviver?: (k: string, v: unknown) => unknown
      ) => {
        if (text.includes('sparse-placeholder')) {
          return {
            masterProductId: MASTER_ID,
            formVersion: 2,
            criteriaRatings: { screen: 5 },
            verdict: 'Very good phone\uD800',
            pros: trackedPros,
            cons: ['Slightly heavy'],
          };
        }
        return origJsonParse(text, reviver);
      }) as typeof JSON.parse;
      try {
        const req = makeAuthedRequest(
          'https://rate.vn/api/v1/rate/reviews',
          'POST',
          { marker: 'sparse-placeholder' }
        );
        const res = await reviewsRoute.POST(req);
        assert.ok(
          res.status === 200 || res.status === 400,
          `Sparse array v2 POST must return cleanly (got ${res.status})`
        );
        holeWatch.assertNoHoleScan();
      } finally {
        JSON.parse = origJsonParse;
        if (origV2Env === undefined) {
          delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
        } else {
          process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = origV2Env;
        }
      }
    }

    // 7. PATCH & DELETE /api/v1/rate/reviews/[id]: rejecting/revoked params, lone surrogates
    {
      const req = makeAuthedRequest(
        `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
        'PATCH',
        { ratingStar: 5 }
      );
      const rejectRes = await reviewItemRoute.PATCH(req, {
        params: Promise.reject(new Error('params failed')),
      });
      assert.equal(rejectRes.status, 400);
      assert.equal(
        ((await rejectRes.json()) as { code?: string }).code,
        'INVALID_REVIEW_ID'
      );

      const { proxy: revokedParams, revoke } = Proxy.revocable(
        { id: REVIEW_ID },
        {}
      );
      revoke();
      const revokedRes = await reviewItemRoute.DELETE(
        makeAuthedRequest(
          `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
          'DELETE'
        ),
        { params: Promise.resolve(revokedParams as { id: string }) }
      );
      assert.equal(revokedRes.status, 400);
      assert.equal(
        ((await revokedRes.json()) as { code?: string }).code,
        'INVALID_REVIEW_ID'
      );

      // Throwing context.params getter on PATCH and DELETE must return sanitized 500 with private, no-store
      const throwingContext = Object.defineProperty({}, 'params', {
        get() {
          throw new Error('sensitive context.params getter failure');
        },
      }) as { params: Promise<{ id: string }> };

      const patchThrowCtxRes = await reviewItemRoute.PATCH(
        makeAuthedRequest(
          `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
          'PATCH',
          { ratingStar: 5 }
        ),
        throwingContext
      );
      assert.equal(patchThrowCtxRes.status, 500);
      assert.equal(
        patchThrowCtxRes.headers.get('cache-control'),
        'private, no-store'
      );
      const patchThrowCtxBody = (await patchThrowCtxRes.json()) as {
        ok: boolean;
        error?: string;
      };
      assert.equal(patchThrowCtxBody.ok, false);
      assert.ok(
        !JSON.stringify(patchThrowCtxBody).includes('sensitive context.params')
      );

      const deleteThrowCtxRes = await reviewItemRoute.DELETE(
        makeAuthedRequest(
          `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
          'DELETE'
        ),
        throwingContext
      );
      assert.equal(deleteThrowCtxRes.status, 500);
      assert.equal(
        deleteThrowCtxRes.headers.get('cache-control'),
        'private, no-store'
      );
      const deleteThrowCtxBody = (await deleteThrowCtxRes.json()) as {
        ok: boolean;
        error?: string;
      };
      assert.equal(deleteThrowCtxBody.ok, false);
      assert.ok(
        !JSON.stringify(deleteThrowCtxBody).includes('sensitive context.params')
      );

      // Lone surrogate in route param id and comment/variation is sanitized
      lastRpcBody = null;
      const patchRes = await reviewItemRoute.PATCH(
        makeAuthedRequest(
          `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
          'PATCH',
          {
            ratingStar: 5,
            comment: 'Updated review comment\uD800 with enough length.',
            variation: 'Blue\uDC00',
          }
        ),
        { params: Promise.resolve({ id: `${REVIEW_ID}\uD800` }) }
      );
      assert.equal(patchRes.status, 200);
      const patchRpcBody = getLastRpcBody();
      assert.ok(patchRpcBody);
      assert.equal(patchRpcBody.p_review_id, REVIEW_ID);
      assert.equal(
        patchRpcBody.p_comment,
        'Updated review comment with enough length.'
      );
      assert.equal(patchRpcBody.p_variation, 'Blue');
    }

    // 8. PATCH /api/v1/rate/reviews/[id] under polluted Object.prototype (verdict/pros/id)
    await withPollutedPrototype(
      { verdict: 'polluted', pros: ['x'], id: 'polluted-id' },
      async () => {
        // V1 edit must NOT be misrouted to V2 by Object.prototype.verdict
        const res = await reviewItemRoute.PATCH(
          makeAuthedRequest(
            `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
            'PATCH',
            { ratingStar: 4 }
          ),
          { params: Promise.resolve({ id: REVIEW_ID }) }
        );
        assert.equal(
          res.status,
          200,
          'V1 PATCH must stay on V1 path when Object.prototype.verdict is polluted'
        );

        // Empty rpcData must fail with 502 even when Object.prototype.id is polluted
        const origRpc = rpcResponder;
        rpcResponder = () => ({ status: 200, json: {} });
        try {
          const badRes = await reviewItemRoute.PATCH(
            makeAuthedRequest(
              `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
              'PATCH',
              { ratingStar: 4 }
            ),
            { params: Promise.resolve({ id: REVIEW_ID }) }
          );
          assert.equal(badRes.status, 502);
        } finally {
          rpcResponder = origRpc;
        }
      }
    );

    // 9. PATCH /api/v1/rate/reviews/[id] sparse array guard
    {
      const holeWatch = createHoleWatch();
      const sparseCons = new Array<string>(10_000_000);
      sparseCons[0] = 'Camera is average';
      const trackedCons = holeWatch.track(sparseCons);

      const origJsonParse = JSON.parse;
      JSON.parse = ((
        text: string,
        reviver?: (k: string, v: unknown) => unknown
      ) => {
        if (text.includes('sparse-patch-placeholder')) {
          return {
            formVersion: 2,
            criteriaRatings: { screen: 4 },
            verdict: 'Good overall value',
            pros: ['Nice display'],
            cons: trackedCons,
          };
        }
        return origJsonParse(text, reviver);
      }) as typeof JSON.parse;
      try {
        const res = await reviewItemRoute.PATCH(
          makeAuthedRequest(
            `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
            'PATCH',
            { marker: 'sparse-patch-placeholder' }
          ),
          { params: Promise.resolve({ id: REVIEW_ID }) }
        );
        assert.equal(res.status, 200);
        holeWatch.assertNoHoleScan();
      } finally {
        JSON.parse = origJsonParse;
      }
    }

    // 10. DELETE /api/v1/rate/reviews/[id] with non-plain rpcData fails closed (#5137)
    {
      const origRpc = rpcResponder;
      rpcResponder = () => ({ status: 200, json: ['unexpected-array'] });
      try {
        const res = await reviewItemRoute.DELETE(
          makeAuthedRequest(
            `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`,
            'DELETE'
          ),
          { params: Promise.resolve({ id: REVIEW_ID }) }
        );
        assert.equal(res.status, 502);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        const body = (await res.json()) as {
          ok: boolean;
          code?: string;
        };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'PERSIST_FAILED');
      } finally {
        rpcResponder = origRpc;
      }
    }

    // 11. evaluateVoterEligibility guards: revoked Proxy, throwing getters, prototype pollution, lone surrogates
    {
      const { proxy: revokedUser, revoke } = Proxy.revocable(ELIGIBLE_USER, {});
      revoke();
      assert.equal(
        voteRoute.evaluateVoterEligibility(
          revokedUser as unknown as typeof ELIGIBLE_USER
        ).eligible,
        false,
        'Revoked Proxy user must fail closed'
      );

      const throwingUser = Object.defineProperty({}, 'created_at', {
        get() {
          throw new Error('getter exploded');
        },
        enumerable: true,
        configurable: true,
      });
      assert.equal(
        voteRoute.evaluateVoterEligibility(throwingUser).eligible,
        false,
        'Throwing getter on user must fail closed'
      );

      await withPollutedPrototype(
        {
          email_confirmed_at: '2025-01-01T00:00:00Z',
          created_at: '2025-01-01T00:00:00Z',
        },
        () => {
          assert.equal(
            voteRoute.evaluateVoterEligibility({}).eligible,
            false,
            'Empty user object must not inherit eligibility from Object.prototype'
          );
        }
      );

      assert.equal(
        voteRoute.evaluateVoterEligibility({
          email_confirmed_at: '2025-01-01T00:00:00Z\uD800',
          created_at: '2025-01-01T00:00:00Z\uDC00',
          is_anonymous: false,
        }).eligible,
        true,
        'Lone surrogates in valid timestamps must be sanitized cleanly'
      );
    }

    // 12. POST /api/reviews/[id]/vote: rejecting params, -0/non-finite counts, sparse linkedMasters
    {
      const rejectRes = await voteRoute.POST(
        makeAuthedRequest(
          `https://rate.vn/api/reviews/${REVIEW_ID}/vote`,
          'POST',
          { voteType: 'up' }
        ),
        { params: Promise.reject(new Error('bad params')) }
      );
      assert.equal(rejectRes.status, 400);
      assert.equal(rejectRes.headers.get('cache-control'), 'private, no-store');

      // Throwing context.params getter on POST /api/reviews/[id]/vote must return sanitized 500 with private, no-store
      const throwingVoteContext = Object.defineProperty({}, 'params', {
        get() {
          throw new Error('sensitive vote context.params getter failure');
        },
      }) as { params: Promise<{ id: string }> };
      const voteThrowCtxRes = await voteRoute.POST(
        makeAuthedRequest(
          `https://rate.vn/api/reviews/${REVIEW_ID}/vote`,
          'POST',
          { voteType: 'up' }
        ),
        throwingVoteContext
      );
      assert.equal(voteThrowCtxRes.status, 500);
      assert.equal(
        voteThrowCtxRes.headers.get('cache-control'),
        'private, no-store'
      );
      const voteThrowCtxBody = (await voteThrowCtxRes.json()) as {
        ok: boolean;
        error?: string;
      };
      assert.equal(voteThrowCtxBody.ok, false);
      assert.equal(voteThrowCtxBody.error, 'Failed to vote on review');
      assert.ok(
        !JSON.stringify(voteThrowCtxBody).includes('sensitive vote context')
      );

      // -0, NaN, Infinity counts normalize to safe non-negative finite numbers (+0)
      const origVoteRow = voteReviewRowResponder;
      voteReviewRowResponder = () => ({
        id: REVIEW_ID,
        upvotes: -0,
        downvotes: -5,
        report_count: 'NaN',
        helpfulness_weight: -0,
      });
      try {
        const res = await voteRoute.POST(
          makeAuthedRequest(
            `https://rate.vn/api/reviews/${REVIEW_ID}/vote`,
            'POST',
            { voteType: 'up' }
          ),
          { params: Promise.resolve({ id: `${REVIEW_ID}\uD800` }) }
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          upvotes: number;
          downvotes: number;
          reports: number;
          helpfulnessWeight: number;
        };
        assert.equal(Object.is(body.upvotes, 0), true);
        assert.equal(Object.is(body.downvotes, 0), true);
        assert.equal(Object.is(body.reports, 0), true);
        assert.equal(Object.is(body.helpfulnessWeight, 0), true);
      } finally {
        voteReviewRowResponder = origVoteRow;
      }

      // Sparse linkedMasters array during cache revalidation must not scan holes
      const holeWatch = createHoleWatch();
      const sparseMasters = new Array<{ id: string; slug: string }>(10_000_000);
      sparseMasters[0] = { id: MASTER_ID, slug: 'sparse-master-slug' };
      const trackedMasters = holeWatch.track(sparseMasters);

      const origJsonParse = JSON.parse;
      JSON.parse = ((
        text: string,
        reviver?: (k: string, v: unknown) => unknown
      ) => {
        const parsed = origJsonParse(text, reviver);
        if (
          Array.isArray(parsed) &&
          parsed.length === 1 &&
          parsed[0] &&
          typeof parsed[0] === 'object' &&
          (parsed[0] as Record<string, unknown>).slug === 'test-phone-guard'
        ) {
          return trackedMasters;
        }
        return parsed;
      }) as typeof JSON.parse;
      try {
        const res = await voteRoute.POST(
          makeAuthedRequest(
            `https://rate.vn/api/reviews/${REVIEW_ID}/vote`,
            'POST',
            { voteType: 'down' }
          ),
          { params: Promise.resolve({ id: REVIEW_ID }) }
        );
        assert.equal(res.status, 200);
        holeWatch.assertNoHoleScan();
      } finally {
        JSON.parse = origJsonParse;
      }
    }

    console.log('reviews-routes-guards.test.ts: all assertions passed');
  } finally {
    globalThis.fetch = origFetch;
    if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
    if (origAnon === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origAnon;
    if (origV2 === undefined)
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    else process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = origV2;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
