import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import { PUBLIC_API_CORS_HEADERS } from '@/server/rate/api-handler';

type OptionsRoute = {
  OPTIONS: (request: NextRequest) => Response | Promise<Response>;
};

const API_ROOT = join(__dirname, '..');

/** Public REST v1 routes that answer `Access-Control-Allow-Origin: *`. */
const WILDCARD_ROUTES = [
  'ai-digest',
  'buy-or-wait',
  'chains/[slug]/branches',
  'combo-cart',
  'compare',
  'deals',
  'inspect',
  'item-size/[slug]',
  'leaderboard',
  'lookup',
  'markdown',
  'merchants',
  'merchants/[id]',
  'merchants/directory',
  'og',
  'openapi',
  'openapi.json',
  'origin-evidence/[uid]',
  'origin-lookup',
  'products',
  'products/[slug]',
  'requests',
  'reviews',
  'stats',
  'versus',
];

function loadRoute(route: string): OptionsRoute {
  return require(join(API_ROOT, route, 'route')) as OptionsRoute;
}

function preflight(route: string): NextRequest {
  return new NextRequest(`https://rate.vn/api/v1/rate/${route}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://rate.vn' },
  });
}

describe('public REST v1 OPTIONS freshness parity (DOS/Rate#6822)', () => {
  for (const route of WILDCARD_ROUTES) {
    it(`OPTIONS ${route} returns 204 with unknown freshness`, async () => {
      const res = await loadRoute(route).OPTIONS(preflight(route));

      assert.equal(res.status, 204);
      assert.equal(await res.text(), '');
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.match(
        res.headers.get('access-control-allow-methods') ?? '',
        /\bOPTIONS\b/
      );
      assert.ok(
        (res.headers.get('access-control-expose-headers') ?? '')
          .split(',')
          .some((name) => name.trim() === DATA_FRESHNESS_HEADER),
        `${route} must expose ${DATA_FRESHNESS_HEADER}`
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    });
  }

  for (const route of ['businesses', 'businesses/[slug]']) {
    it(`OPTIONS ${route} reports unknown freshness only on the 204`, async () => {
      const { OPTIONS } = loadRoute(route);
      const res = await OPTIONS(preflight(route));

      assert.equal(res.status, 204);
      assert.equal(await res.text(), '');
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        'https://rate.vn'
      );
      assert.equal(
        res.headers.get('access-control-expose-headers'),
        DATA_FRESHNESS_HEADER
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);

      const denied = await OPTIONS(
        new NextRequest(`https://rate.vn/api/v1/rate/${route}`, {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil.example' },
        })
      );
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get(DATA_FRESHNESS_HEADER), null);
    });
  }

  it('sets unknown freshness on reviews GET error headers without changing POST headers', async () => {
    const reviewsSrc = readFileSync(
      join(API_ROOT, 'reviews', 'route.ts'),
      'utf8'
    );
    const getErrorMatch = reviewsSrc.match(
      /const\s+REVIEWS_GET_ERROR_HEADERS\b[^=]*=\s*\{([\s\S]*?)\};/
    );
    assert.ok(getErrorMatch, 'REVIEWS_GET_ERROR_HEADERS declaration not found');
    assert.match(
      getErrorMatch[1] ?? '',
      /\[DATA_FRESHNESS_HEADER\]:\s*DATA_FRESHNESS_UNKNOWN/,
      'REVIEWS_GET_ERROR_HEADERS must report unknown freshness'
    );

    const postHeadersMatch = reviewsSrc.match(
      /const\s+REVIEWS_POST_HEADERS\b[^=]*=\s*\{([\s\S]*?)\};/
    );
    assert.ok(postHeadersMatch, 'REVIEWS_POST_HEADERS declaration not found');
    assert.doesNotMatch(
      postHeadersMatch[1] ?? '',
      /DATA_FRESHNESS_HEADER|X-Rate-Data-Freshness/i,
      'REVIEWS_POST_HEADERS must not include freshness header'
    );

    const requestsSrc = readFileSync(
      join(API_ROOT, 'requests', 'route.ts'),
      'utf8'
    );
    const runtimeOptsMatch = requestsSrc.match(
      /function\s+buildRuntimeOptionsHeaders\(\)[^{]*\{([\s\S]*?)\n\}/
    );
    assert.ok(
      runtimeOptsMatch,
      'buildRuntimeOptionsHeaders declaration not found'
    );
    assert.doesNotMatch(
      runtimeOptsMatch[1] ?? '',
      /DATA_FRESHNESS_HEADER|X-Rate-Data-Freshness/i,
      'buildRuntimeOptionsHeaders must not inject freshness header into GET'
    );

    // Stub telemetry wrapper to pass through so we verify the route handler
    // itself emits unknown freshness on GET /reviews error responses.
    const telemetry = require('@/server/rate/agent-telemetry') as Record<
      string,
      unknown
    >;
    const rateServer = require('@/server/rate') as Record<string, unknown>;
    const readLimits = require('@/server/rate/reviews-read-limits') as Record<
      string,
      unknown
    >;
    let rateLimited = false;
    const Module = require('node:module') as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;
    const reviewsRoutePath = require.resolve(
      join(API_ROOT, 'reviews', 'route')
    );
    const cachedReviews = require.cache[reviewsRoutePath];
    delete require.cache[reviewsRoutePath];
    Module._load = function (
      request: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (request === '@/server/rate/agent-telemetry') {
        return {
          ...telemetry,
          withPublicApiTelemetry: (
            _route: string,
            _req: unknown,
            fn: () => Promise<Response>
          ) => fn(),
        };
      }
      if (request === '@/server/rate') {
        return {
          ...rateServer,
          isCachedPublishedMasterProduct: async () => false,
        };
      }
      if (request === '@/server/rate/reviews-read-limits') {
        return {
          ...readLimits,
          checkReviewsReadLimit: () =>
            rateLimited
              ? { allowed: false, limit: 1, message: 'Too many requests' }
              : { allowed: true, limit: 60 },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';

    try {
      const reviewsRoute = require(reviewsRoutePath) as {
        GET: (req: NextRequest) => Promise<Response>;
        POST: (req: NextRequest) => Promise<Response>;
      };

      const badRes = await reviewsRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/reviews', {
          method: 'GET',
        })
      );
      assert.equal(badRes.status, 400);
      assert.equal(
        badRes.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(badRes.headers.get('cache-control'), 'no-store');

      const notFoundRes = await reviewsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/reviews?masterProductId=11111111-1111-4111-8111-111111111111',
          { method: 'GET' }
        )
      );
      assert.equal(notFoundRes.status, 404);
      assert.equal(
        notFoundRes.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');

      rateLimited = true;
      const rlRes = await reviewsRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/reviews?slug=test', {
          method: 'GET',
        })
      );
      rateLimited = false;
      assert.equal(rlRes.status, 429);
      assert.equal(
        rlRes.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(rlRes.headers.get('cache-control'), 'no-store');

      const errRes = await reviewsRoute.GET({
        get nextUrl() {
          throw new Error('synthetic boom');
        },
        headers: new Headers(),
      } as unknown as NextRequest);
      assert.equal(errRes.status, 500);
      assert.equal(
        errRes.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(errRes.headers.get('cache-control'), 'no-store');

      const unavailableErr = Object.assign(new Error('db down'), {
        name: 'RateDataUnavailableError',
        code: 'RATE_DATA_UNAVAILABLE',
      });
      const unavailRes = await reviewsRoute.GET({
        get nextUrl() {
          throw unavailableErr;
        },
        headers: new Headers(),
      } as unknown as NextRequest);
      assert.equal(unavailRes.status, 503);
      assert.equal(
        unavailRes.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(unavailRes.headers.get('cache-control'), 'no-store');

      const postRes = await reviewsRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/reviews', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      );
      assert.equal(postRes.status, 401);
      assert.equal(postRes.headers.get(DATA_FRESHNESS_HEADER), null);
      assert.equal(postRes.headers.get('cache-control'), 'private, no-store');
    } finally {
      Module._load = origLoad;
      if (prevSupabaseUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
      }
      if (prevSupabaseAnonKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupabaseAnonKey;
      }
      if (cachedReviews) {
        require.cache[reviewsRoutePath] = cachedReviews;
      } else {
        delete require.cache[reviewsRoutePath];
      }
    }
  });

  it('keeps the freshness value out of the shared CORS headers', () => {
    assert.equal(
      Object.keys(PUBLIC_API_CORS_HEADERS).some(
        (key) => key.toLowerCase() === DATA_FRESHNESS_HEADER.toLowerCase()
      ),
      false
    );
  });

  it('covers every GET route whose source uses the public CORS headers', () => {
    // Not public read-only routes: they serve per-user data and are outside
    // the DOS/Rate#6822 list.
    const exempt = new Set(['rewards/summary', 'watchlist']);
    const found = readdirSync(API_ROOT, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith(`${sep}route.ts`))
      .filter((file) => {
        const src = readFileSync(join(API_ROOT, file), 'utf8');
        return (
          /\bexport\b[^\n]*\bOPTIONS\b/.test(src) &&
          /\bexport\b[^\n]*\bGET\b/.test(src) &&
          /\bPUBLIC_API_(?:CORS|NOSNIFF)_HEADERS\b/.test(src)
        );
      })
      .map((file) =>
        file
          .split(sep)
          .join('/')
          .replace(/\/route\.ts$/, '')
      )
      .filter((route) => !exempt.has(route));

    assert.ok(found.length > 0);
    assert.deepEqual(
      found.filter((route) => !WILDCARD_ROUTES.includes(route)),
      []
    );
  });
});
