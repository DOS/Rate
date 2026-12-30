import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';
import {
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import { createMarkdownNegotiationProof } from '@/lib/markdown-view';
import { PUBLIC_API_MARKDOWN_EXPOSE_HEADERS } from '@/server/rate/api-handler';
import * as markdownRoute from '../markdown/route';

Object.assign(globalThis, { AsyncLocalStorage });

const BASE_URL = 'https://rate.vn/api/v1/rate/markdown';
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;

const PLACE_MASTER_ID = '11111111-1111-4111-8111-111111115847';
const PLACE_MASTER_ROW = {
  id: PLACE_MASTER_ID,
  item_id: null,
  slug: 'katinat-wave184-guard',
  name: 'Katinat Wave184 Guard',
  brand: 'Katinat',
  model: 'Katinat Wave184 Guard',
  category_id: null,
  status: 'published',
  entity_type: 'place',
  rating_score: 4.6,
  user_rating_weighted: 4.6,
  average_rating: 4.6,
  expert_rating: null,
  total_reviews: 32,
  authentic_review_count: 30,
  min_price: 55_000,
  max_price: 85_000,
  merchant_count: 0,
  metadata: { category_slug: 'cafes' },
  specifications: {},
  key_specs: {},
  thumbnail: null,
  images: [],
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-20T00:00:00.000Z',
};

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  const octet3 = Math.floor(ipSeq / 200) % 250;
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${184 + (octet3 % 50)}.${octet4}`;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeDegradedBusinessClient(): BusinessesClient {
  return {
    schema: () => ({
      from: () => {
        const err = { code: '57014', message: 'statement timeout' };
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          in: () => builder,
          gt: () => builder,
          overlaps: () => builder,
          or: () => builder,
          order: () => builder,
          limit: () => Promise.resolve({ data: null, count: null, error: err }),
          range: () => Promise.resolve({ data: null, count: null, error: err }),
          maybeSingle: () => Promise.resolve({ data: null, error: err }),
          then: <TResult1 = unknown>(
            onfulfilled?:
              ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
            onrejected?:
              ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
          ) =>
            Promise.resolve({ data: null, count: null, error: err }).then(
              onfulfilled,
              onrejected
            ),
        };
        return builder;
      },
    }),
  } as unknown as BusinessesClient;
}

function makeEmptyBusinessClient(): BusinessesClient {
  return {
    schema: () => ({
      from: () => {
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          in: () => builder,
          gt: () => builder,
          overlaps: () => builder,
          or: () => builder,
          order: () => builder,
          limit: () => Promise.resolve({ data: [], count: 0, error: null }),
          range: () => Promise.resolve({ data: [], count: 0, error: null }),
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: <TResult1 = unknown>(
            onfulfilled?:
              ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
            onrejected?:
              ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
          ) =>
            Promise.resolve({ data: [], count: 0, error: null }).then(
              onfulfilled,
              onrejected
            ),
        };
        return builder;
      },
    }),
  } as unknown as BusinessesClient;
}

function makePlaceMarkdownClient(placeResponse: unknown): RateSchemaClient {
  return {
    from(table: string) {
      const eqFilters = new Map<string, unknown>();
      const resolveQuery = (single: boolean) => {
        if (table === 'place_details') {
          return Promise.resolve(placeResponse);
        }
        if (table === 'master_products') {
          const slug = eqFilters.get('slug');
          const row = slug === PLACE_MASTER_ROW.slug ? PLACE_MASTER_ROW : null;
          return Promise.resolve({
            data: single ? row : row ? [row] : [],
            error: null,
            status: 200,
          });
        }
        return Promise.resolve({
          data: single ? null : [],
          error: null,
          status: 200,
        });
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq(col: string, val: unknown) {
          eqFilters.set(col, val);
          return builder;
        },
        neq: () => builder,
        gt: () => builder,
        gte: () => builder,
        lt: () => builder,
        lte: () => builder,
        like: () => builder,
        ilike: () => builder,
        in: () => builder,
        is: () => builder,
        not: () => builder,
        or: () => builder,
        filter: () => builder,
        contains: () => builder,
        overlaps: () => builder,
        order: () => builder,
        limit: () => builder,
        range: () => builder,
        single: () => resolveQuery(true),
        maybeSingle: () => resolveQuery(true),
        then: <TResult1 = unknown>(
          onfulfilled?:
            ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?:
            ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
        ) => resolveQuery(false).then(onfulfilled, onrejected),
      };
      return builder;
    },
    rpc: () => Promise.resolve({ data: [], error: null, status: 200 }),
  } as unknown as RateSchemaClient;
}

function assertErrorInvariants(
  res: Response,
  expectedStatus: number,
  label: string
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('x-robots-tag'),
    'noindex',
    `${label}: expected X-Robots-Tag: noindex`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('access-control-allow-methods'),
    'GET, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods`
  );
}

interface MarkdownRouteStubs {
  serverRate?: Record<string, unknown>;
  businesses?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedMarkdownRoute(
  stubs: MarkdownRouteStubs,
  fn: (route: typeof markdownRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../markdown/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realBusinesses = require('@/server/rate/businesses') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate' && stubs.serverRate) {
      return { ...realServerRate, ...stubs.serverRate };
    }
    if (req === '@/server/rate/businesses' && stubs.businesses) {
      return { ...realBusinesses, ...stubs.businesses };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof markdownRoute;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

async function withPollutedObjectProto(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(entries);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, entries[key]!);
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
  resetBusinessesTestOverrides();
});

describe('Wave 184: GET /api/v1/rate/markdown 503 outages, URL bounds, nosniff, and null-proto hardening (DOS/Rate#5847)', () => {
  it('preserves exact Next.js App Router export surface (GET and OPTIONS only)', () => {
    assert.deepEqual(Object.keys(markdownRoute).sort(), ['GET', 'OPTIONS']);
    assert.equal(typeof markdownRoute.GET, 'function');
    assert.equal(typeof markdownRoute.OPTIONS, 'function');
  });

  describe('1. Hardened OPTIONS preflight and null-prototype envelopes/headers/ResponseInit across 200, 400, 404, 429, 500, 503', () => {
    it('emits nosniff and RateLimit-Policy: 120;w=60 on OPTIONS 204 without Cache-Control, uses null-proto init/headers, and survives immutable headers', async () => {
      const capturedInits: Array<ResponseInit | undefined> = [];
      class CapturingOptionsResponse extends NextResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          capturedInits.push(init);
          super(body, init);
        }
      }

      await withStubbedMarkdownRoute(
        { nextServer: { NextResponse: CapturingOptionsResponse } },
        async (route) => {
          const res = await route.OPTIONS();
          assert.equal(res.status, 204);
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(
            res.headers.get('access-control-allow-methods'),
            'GET, OPTIONS'
          );
          assert.equal(
            res.headers.get('access-control-expose-headers'),
            PUBLIC_API_MARKDOWN_EXPOSE_HEADERS
          );
          assert.equal(
            res.headers.get('content-signal'),
            'ai-train=yes, search=yes, ai-input=yes'
          );
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');
          assert.equal(res.headers.get('ratelimit-limit'), '120');
          assert.equal(res.headers.get('cache-control'), null);

          const init = capturedInits.at(-1);
          assert.ok(init);
          assert.equal(
            Object.getPrototypeOf(init),
            null,
            'OPTIONS ResponseInit must have null prototype'
          );
          assert.equal(
            Object.getPrototypeOf(init.headers),
            null,
            'OPTIONS headers map must have null prototype'
          );
        }
      );

      class ImmutableOptionsResponse extends NextResponse {
        override get headers(): Headers {
          const base = super.headers;
          return new Proxy(base, {
            get(target, prop) {
              if (prop === 'set') {
                return () => {
                  throw new TypeError('Headers are immutable');
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
      }

      await withStubbedMarkdownRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(
            immutableRes.headers.get('ratelimit-policy'),
            '120;w=60'
          );
          assert.equal(immutableRes.headers.get('cache-control'), null);
        }
      );
    });

    it('emits nosniff and null-prototype bodies, headers, and ResponseInit across 200, 400, 404, 429 (direct + combo), 500, and 503', async () => {
      const capturedJsonBodies: unknown[] = [];
      const capturedJsonInits: Array<ResponseInit | undefined> = [];
      const capturedRawInits: Array<ResponseInit | undefined> = [];

      class CapturingNextResponse extends NextResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          capturedRawInits.push(init);
          super(body, init);
        }
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedJsonBodies.push(body);
          capturedJsonInits.push(init);
          return NextResponse.json(body, init);
        }
      }

      setBusinessesTestOverrides({ readClient: makeEmptyBusinessClient() });

      await withStubbedMarkdownRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          // 1. 200 static Markdown response
          const res200 = await route.GET(
            new NextRequest(`${BASE_URL}?path=/compare&locale=en`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res200.headers.get('content-type'),
            'text/markdown; charset=utf-8'
          );
          assert.equal(
            res200.headers.get('access-control-expose-headers'),
            'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness, Content-Signal, X-Markdown-Tokens'
          );
          const init200 = capturedRawInits.at(-1);
          assert.ok(init200);
          assert.equal(Object.getPrototypeOf(init200), null);
          assert.equal(Object.getPrototypeOf(init200.headers), null);
          const md200 = await res200.text();
          assert.equal(EM_EN_DASH_RE.test(md200), false);
          assert.equal(TEN_POINT_RE.test(md200), false);
          assert.equal(HAS_LONE_SURROGATE_RE.test(md200), false);

          // 2. 200 negotiated + cookie-customized Markdown response
          const negProof = createMarkdownNegotiationProof(
            '/compare',
            'en',
            true
          );
          const res200Cookie = await route.GET(
            new NextRequest(`${BASE_URL}?path=/compare&locale=en`, {
              headers: {
                'x-forwarded-for': nextIp(),
                'x-rate-markdown-negotiated': negProof,
                'x-rate-markdown-cookie-locale': '1',
              },
            })
          );
          assert.equal(res200Cookie.status, 200);
          assert.equal(
            res200Cookie.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(
            res200Cookie.headers.get('cache-control'),
            'private, no-store'
          );

          // 3. 400 INVALID_QUERY (malformed URL)
          const res400Url = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            url: '//evil.example/api/v1/rate/markdown?path=/compare',
          } as unknown as NextRequest);
          assertErrorInvariants(res400Url, 400, '400 INVALID_QUERY');
          assert.equal(res400Url.headers.get('ratelimit-policy'), '120;w=60');
          assert.equal(Object.getPrototypeOf(capturedJsonBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedJsonInits.at(-1)), null);
          assert.equal(
            Object.getPrototypeOf(capturedJsonInits.at(-1)?.headers),
            null
          );
          assert.deepEqual(await res400Url.json(), {
            ok: false,
            code: 'INVALID_QUERY',
            error: 'Invalid request query',
          });

          // 4. 400 invalid path
          const res400Path = await route.GET(
            new NextRequest(`${BASE_URL}?path=/__proto__`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorInvariants(res400Path, 400, '400 invalid path');
          assert.equal(
            res400Path.headers.get('access-control-expose-headers'),
            'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
          );
          assert.equal(res400Path.headers.get('vary'), 'Accept');
          assert.equal(Object.getPrototypeOf(capturedJsonBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedJsonInits.at(-1)), null);
          assert.equal(
            Object.getPrototypeOf(capturedJsonInits.at(-1)?.headers),
            null
          );
          assert.deepEqual(await res400Path.json(), {
            ok: false,
            code: 'INVALID_QUERY',
            error: 'Invalid or non-negotiable path parameter',
          });

          // 5. 400 invalid combo-cart query
          const res400Combo = await route.GET(
            new NextRequest(
              `${BASE_URL}?path=/combo-cart&items=single-slug&locale=en`,
              { headers: { 'x-forwarded-for': nextIp() } }
            )
          );
          assertErrorInvariants(res400Combo, 400, '400 invalid combo-cart');
          assert.equal(res400Combo.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(Object.getPrototypeOf(capturedJsonBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedJsonInits.at(-1)), null);
          assert.equal(
            Object.getPrototypeOf(capturedJsonInits.at(-1)?.headers),
            null
          );
          const comboErrBody = (await res400Combo.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(comboErrBody.ok, false);
          assert.equal(comboErrBody.code, 'INVALID_QUERY');

          // 6. 404 Markdown not found
          const res404 = await route.GET(
            new NextRequest(
              `${BASE_URL}?path=/businesses/missing-wave184-biz&locale=en`,
              { headers: { 'x-forwarded-for': nextIp() } }
            )
          );
          assertErrorInvariants(res404, 404, '404 Markdown not found');
          assert.equal(
            res404.headers.get('content-type'),
            'text/markdown; charset=utf-8'
          );
          assert.equal(
            res404.headers.get('access-control-expose-headers'),
            'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness, Content-Signal, X-Markdown-Tokens'
          );
          assert.equal(res404.headers.get('vary'), 'Accept, Accept-Language');
          assert.equal(
            res404.headers.get('content-signal'),
            'ai-train=yes, search=yes, ai-input=yes'
          );
          assert.match(
            res404.headers.get('x-markdown-tokens') ?? '',
            /^[1-9]\d*$/
          );
          const init404 = capturedRawInits.at(-1);
          assert.ok(init404);
          assert.equal(Object.getPrototypeOf(init404), null);
          assert.equal(Object.getPrototypeOf(init404.headers), null);
          const md404 = await res404.text();
          assert.equal(EM_EN_DASH_RE.test(md404), false);
          assert.equal(TEN_POINT_RE.test(md404), false);

          // 7. 503 degraded business detail lookup includes code: SERVICE_UNAVAILABLE + nosniff
          setBusinessesTestOverrides({
            readClient: makeDegradedBusinessClient(),
          });
          const res503Biz = await route.GET(
            new NextRequest(
              `${BASE_URL}?path=/businesses/degraded-wave184-biz&locale=en`,
              { headers: { 'x-forwarded-for': nextIp() } }
            )
          );
          assertErrorInvariants(res503Biz, 503, '503 degraded business');
          assert.equal(Object.getPrototypeOf(capturedJsonBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedJsonInits.at(-1)), null);
          assert.equal(
            Object.getPrototypeOf(capturedJsonInits.at(-1)?.headers),
            null
          );
          assert.deepEqual(await res503Biz.json(), {
            ok: false,
            code: 'SERVICE_UNAVAILABLE',
            error: 'Business directory is temporarily unavailable',
          });

          // 8. 429 RATE_LIMIT_EXCEEDED on direct (120/min) and combo-cart (60/min) limiters
          const origNow = Date.now;
          const pinnedNow = origNow();
          Date.now = () => pinnedNow;
          try {
            const directBurstIp = nextIp();
            let direct429: Response | null = null;
            for (let i = 0; i < 121; i += 1) {
              const r = await route.GET(
                new NextRequest(`${BASE_URL}?path=/compare&locale=en`, {
                  headers: { 'x-forwarded-for': directBurstIp },
                })
              );
              if (r.status === 429) {
                direct429 = r;
                break;
              }
            }
            assert.ok(direct429, 'expected 429 after 120 direct requests');
            assertErrorInvariants(direct429, 429, '429 direct limiter');
            assert.equal(direct429.headers.get('ratelimit-limit'), '120');
            assert.equal(direct429.headers.get('ratelimit-remaining'), '0');
            assert.equal(direct429.headers.get('ratelimit-policy'), '120;w=60');
            assert.equal(
              direct429.headers.get('x-rate-data-freshness'),
              'unknown'
            );
            assert.ok(Number(direct429.headers.get('retry-after')) >= 1);
            assert.equal(
              direct429.headers.get('access-control-expose-headers'),
              'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
            );
            assert.equal(
              Object.getPrototypeOf(capturedJsonBodies.at(-1)),
              null
            );
            assert.equal(Object.getPrototypeOf(capturedJsonInits.at(-1)), null);
            assert.equal(
              Object.getPrototypeOf(capturedJsonInits.at(-1)?.headers),
              null
            );
            assert.deepEqual(await direct429.json(), {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              error: 'Too many Markdown API requests. Please retry shortly.',
            });

            const comboBurstIp = nextIp();
            let combo429: Response | null = null;
            for (let i = 0; i < 61; i += 1) {
              const r = await route.GET(
                new NextRequest(
                  `${BASE_URL}?path=/combo-cart&items=only-one&locale=en`,
                  { headers: { 'x-forwarded-for': comboBurstIp } }
                )
              );
              if (r.status === 429) {
                combo429 = r;
                break;
              }
            }
            assert.ok(combo429, 'expected 429 after 60 combo-cart requests');
            assertErrorInvariants(combo429, 429, '429 combo-cart limiter');
            assert.equal(combo429.headers.get('ratelimit-limit'), '60');
            assert.equal(combo429.headers.get('ratelimit-remaining'), '0');
            assert.equal(combo429.headers.get('ratelimit-policy'), '60;w=60');
            assert.equal(
              combo429.headers.get('x-rate-data-freshness'),
              'unknown'
            );
            assert.equal(
              combo429.headers.get('access-control-expose-headers'),
              'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
            );
            assert.ok(Number(combo429.headers.get('retry-after')) >= 1);
            assert.equal(
              Object.getPrototypeOf(capturedJsonBodies.at(-1)),
              null
            );
            assert.equal(Object.getPrototypeOf(capturedJsonInits.at(-1)), null);
            assert.equal(
              Object.getPrototypeOf(capturedJsonInits.at(-1)?.headers),
              null
            );
            assert.deepEqual(await combo429.json(), {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              error:
                'Too many combo-cart optimization requests. Please retry shortly.',
            });
          } finally {
            Date.now = origNow;
          }
        }
      );
    });
  });

  describe('2. Guarded 503 SERVICE_UNAVAILABLE vs 500 error handling and Wave 118 preservation', () => {
    it('maps RateDataUnavailableError instances, cross-realm, and null-proto outage errors to 503 SERVICE_UNAVAILABLE with null-proto body/headers/init', async () => {
      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('markdown', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.master_products" unavailable',
          },
        ],
        [
          'null-proto cross-realm RateDataUnavailableError object',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: 'statement timeout',
          }),
        ],
      ];

      for (const [label, outageErr] of outageErrors) {
        const capturedBodies: unknown[] = [];
        const capturedInits: Array<ResponseInit | undefined> = [];
        class CapturingNextResponse extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            capturedBodies.push(body);
            capturedInits.push(init);
            return NextResponse.json(body, init);
          }
        }

        await withStubbedMarkdownRoute(
          {
            serverRate: {
              getCachedMasterProducts: async () => {
                throw outageErr;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?path=/smartphones&locale=en`, {
                headers: { 'x-forwarded-for': nextIp() },
              })
            );
            assertErrorInvariants(res, 503, label);
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
            assert.equal(
              Object.getPrototypeOf(capturedInits.at(-1)?.headers),
              null
            );
            const body = (await res.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.deepEqual(body, {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: 'Markdown view is temporarily unavailable',
            });
            assert.equal(
              /PGRST|relation|schema|timeout/i.test(body.error),
              false
            );
          }
        );
      }
    });

    it('keeps non-outage errors, hostile errors, and throwing outage guard at 500 with fixed message and null-proto body/headers/init', async () => {
      const throwingNameObj = Object.defineProperty({}, 'name', {
        enumerable: true,
        get() {
          throw new Error('hostile name getter');
        },
      });
      const revokedErr = makeRevokedProxy({
        name: 'RateDataUnavailableError',
      });

      const nonOutageErrors: Array<[string, unknown]> = [
        [
          'plain PGRST503 object without RateDataUnavailableError name',
          { code: 'PGRST503', status: 503, message: 'Upstream timeout' },
        ],
        ['generic Error', new Error('PGRST999 unexpected database failure')],
        ['throwing name getter object', throwingNameObj],
        ['revoked Proxy error', revokedErr],
      ];

      for (const [label, err] of nonOutageErrors) {
        const capturedBodies: unknown[] = [];
        const capturedInits: Array<ResponseInit | undefined> = [];
        class CapturingNextResponse extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            capturedBodies.push(body);
            capturedInits.push(init);
            return NextResponse.json(body, init);
          }
        }

        await withStubbedMarkdownRoute(
          {
            serverRate: {
              getCachedMasterProducts: async () => {
                throw err;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?path=/smartphones&locale=en`, {
                headers: { 'x-forwarded-for': nextIp() },
              })
            );
            assertErrorInvariants(res, 500, label);
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
            assert.equal(
              Object.getPrototypeOf(capturedInits.at(-1)?.headers),
              null
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              code: 'INTERNAL_ERROR',
              error: 'Failed to render Markdown view',
            });
          }
        );
      }

      // Throwing isRateDataUnavailableError guard falls back safely to 500
      const guardBodies: unknown[] = [];
      const guardInits: Array<ResponseInit | undefined> = [];
      class GuardCapture extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          guardBodies.push(body);
          guardInits.push(init);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedMarkdownRoute(
        {
          serverRate: {
            getCachedMasterProducts: async () => {
              throw new RateDataUnavailableError('db', { message: 'down' });
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('outage guard exploded');
            },
          },
          nextServer: { NextResponse: GuardCapture },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?path=/smartphones&locale=en`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorInvariants(res, 500, 'throwing outage guard');
          assert.equal(Object.getPrototypeOf(guardBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(guardInits.at(-1)), null);
          assert.equal(Object.getPrototypeOf(guardInits.at(-1)?.headers), null);
          assert.deepEqual(await res.json(), {
            ok: false,
            code: 'INTERNAL_ERROR',
            error: 'Failed to render Markdown view',
          });
        }
      );
    });

    it('preserves Wave 118 place_details graceful 200 degradation with no-store and nosniff on error-less 503', async () => {
      setRateClientForTests(
        makePlaceMarkdownClient({ data: null, error: null, status: 503 })
      );
      const res = await markdownRoute.GET(
        new NextRequest(
          `${BASE_URL}?path=/cafes/${PLACE_MASTER_ROW.slug}&locale=en`,
          { headers: { 'x-forwarded-for': nextIp() } }
        )
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const md = await res.text();
      assert.equal(EM_EN_DASH_RE.test(md), false);
      assert.equal(TEN_POINT_RE.test(md), false);
    });
  });

  describe('3. Hostile request/header failures return null-proto 500', () => {
    it('does not swallow throwing request.headers/nextUrl/url getters or revoked Proxy requests', async () => {
      const capturedBodies: unknown[] = [];
      const capturedInits: Array<ResponseInit | undefined> = [];
      class HostileCapture extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          capturedInits.push(init);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedMarkdownRoute(
        { nextServer: { NextResponse: HostileCapture } },
        async (route) => {
          const hostileRequests: Array<[string, NextRequest]> = [
            [
              'revoked Proxy request',
              makeRevokedProxy(new NextRequest(`${BASE_URL}?path=/compare`)),
            ],
            [
              'throwing request.headers getter',
              {
                get headers() {
                  throw new Error('hostile headers getter');
                },
                url: `${BASE_URL}?path=/compare`,
              } as unknown as NextRequest,
            ],
            [
              'revoked Proxy request.headers',
              {
                headers: makeRevokedProxy(
                  new Headers({ 'x-forwarded-for': nextIp() })
                ),
                url: `${BASE_URL}?path=/compare`,
              } as unknown as NextRequest,
            ],
            [
              'throwing request.headers.get getter',
              {
                headers: {
                  get get() {
                    throw new Error('hostile headers.get getter');
                  },
                },
                url: `${BASE_URL}?path=/compare`,
              } as unknown as NextRequest,
            ],
            [
              'throwing request.nextUrl getter',
              {
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
                get nextUrl() {
                  throw new Error('hostile nextUrl getter');
                },
              } as unknown as NextRequest,
            ],
            [
              'throwing request.url getter',
              {
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
                nextUrl: {
                  searchParams: new URLSearchParams('path=/compare&locale=en'),
                },
                get url() {
                  throw new Error('hostile request.url getter');
                },
              } as unknown as NextRequest,
            ],
            ['null request', null as unknown as NextRequest],
            ['array request', [] as unknown as NextRequest],
          ];

          for (const [label, req] of hostileRequests) {
            const res = await route.GET(req);
            assertErrorInvariants(res, 500, label);
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
            assert.equal(
              Object.getPrototypeOf(capturedInits.at(-1)?.headers),
              null
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              code: 'INTERNAL_ERROR',
              error: 'Failed to render Markdown view',
            });
          }
        }
      );
    });
  });

  describe('4. Bounded URL and query validation (400 INVALID_QUERY) BEFORE rate limiting', () => {
    it('accepts exact 64 params, 8192-char URL, standard Request, relative URL, and nextUrl.searchParams override priority', async () => {
      // Exact 64 query params
      const params64 = [
        'path=/compare',
        'locale=en',
        ...Array.from({ length: 62 }, (_, i) => `k${i}=1`),
      ].join('&');
      const res64 = await markdownRoute.GET(
        new NextRequest(`${BASE_URL}?${params64}`, {
          headers: { 'x-forwarded-for': nextIp() },
        })
      );
      assert.equal(res64.status, 200);
      assert.equal(res64.headers.get('x-content-type-options'), 'nosniff');

      // Exact 8,192-char URL
      const prefix = `${BASE_URL}?path=/compare&locale=en&pad=`;
      const exactUrl = prefix + 'a'.repeat(8_192 - prefix.length);
      assert.equal(exactUrl.length, 8_192);
      const res8192 = await markdownRoute.GET({
        headers: new Headers({ 'x-forwarded-for': nextIp() }),
        url: exactUrl,
      } as unknown as NextRequest);
      assert.equal(res8192.status, 200);
      assert.equal(res8192.headers.get('x-content-type-options'), 'nosniff');

      // Standard Web Request fallback (no nextUrl)
      const stdReq = new Request(`${BASE_URL}?path=/compare&locale=en`, {
        headers: { 'x-forwarded-for': nextIp() },
      });
      const resStd = await markdownRoute.GET(stdReq);
      assert.equal(resStd.status, 200);
      assert.equal(resStd.headers.get('x-content-type-options'), 'nosniff');

      // Relative URL
      const resRelative = await markdownRoute.GET({
        headers: new Headers({ 'x-forwarded-for': nextIp() }),
        url: '/api/v1/rate/markdown?path=/compare&locale=en',
      } as unknown as NextRequest);
      assert.equal(resRelative.status, 200);
      assert.equal(
        resRelative.headers.get('x-content-type-options'),
        'nosniff'
      );

      // Validated nextUrl.searchParams override priority
      const overrideRes = await markdownRoute.GET({
        headers: new Headers({ 'x-forwarded-for': nextIp() }),
        nextUrl: {
          href: `${BASE_URL}?path=/faq&locale=en`,
          searchParams: new URLSearchParams('path=/compare&locale=en'),
        },
        url: `${BASE_URL}?path=/faq&locale=en`,
      } as unknown as NextRequest);
      assert.equal(overrideRes.status, 200);
      const overrideBody = await overrideRes.text();
      assert.match(overrideBody, /compare/i);

      // Valid nextUrl.href without searchParams or request.url
      const hrefOnlyRes = await markdownRoute.GET({
        headers: new Headers({ 'x-forwarded-for': nextIp() }),
        nextUrl: { href: `${BASE_URL}?path=/compare&locale=en` },
      } as unknown as NextRequest);
      assert.equal(hrefOnlyRes.status, 200);

      // Explicit undefined nextUrl.href stays valid
      const undefHrefRes = await markdownRoute.GET({
        headers: new Headers({ 'x-forwarded-for': nextIp() }),
        nextUrl: {
          href: undefined,
          searchParams: new URLSearchParams('path=/compare&locale=en'),
        },
        url: `${BASE_URL}?path=/faq&locale=en`,
      } as unknown as NextRequest);
      assert.equal(undefHrefRes.status, 200);
    });

    it('rejects >8192-char URLs, >64 params, non-string href/url, protocol-relative, backslash, non-http(s), control chars, and raw lone surrogates with 400 INVALID_QUERY WITHOUT charging rate limiters', async () => {
      const capturedBodies: unknown[] = [];
      const capturedInits: Array<ResponseInit | undefined> = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          capturedInits.push(init);
          return NextResponse.json(body, init);
        }
      }

      const sharedIp = nextIp();
      const mkHeaders = () => new Headers({ 'x-forwarded-for': sharedIp });

      const params65 = [
        'path=/compare',
        ...Array.from({ length: 64 }, (_, i) => `k${i}=1`),
      ].join('&');
      const prefix = `${BASE_URL}?path=/compare&pad=`;
      const overUrl = prefix + 'a'.repeat(8_193 - prefix.length);
      assert.equal(overUrl.length, 8_193);

      const baseInvalidRequests: Array<[string, NextRequest]> = [
        [
          '65 params on NextRequest',
          new NextRequest(`${BASE_URL}?${params65}`, { headers: mkHeaders() }),
        ],
        [
          '65 params on request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.href with empty searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?${params65}`,
              searchParams: new URLSearchParams(),
            },
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.searchParams with valid url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: new URLSearchParams(params65),
            },
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          '8193-char NextRequest',
          new NextRequest(overUrl, { headers: mkHeaders() }),
        ],
        [
          '8193-char request.url',
          { headers: mkHeaders(), url: overUrl } as unknown as NextRequest,
        ],
        [
          '8193-char nextUrl.href with valid searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: overUrl,
              searchParams: new URLSearchParams('path=/compare'),
            },
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 8193-char request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: new URLSearchParams('path=/compare'),
            },
            url: overUrl,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 65-param request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: new URLSearchParams('path=/compare'),
            },
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with protocol-relative request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: new URLSearchParams('path=/compare'),
            },
            url: '//evil.example/api/v1/rate/markdown?path=/compare',
          } as unknown as NextRequest,
        ],
        [
          'non-string nextUrl.href (number)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: 12345,
              searchParams: new URLSearchParams('path=/compare'),
            },
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'non-string nextUrl.href (null)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: null,
              searchParams: new URLSearchParams('path=/compare'),
            },
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'non-string request.url',
          { headers: mkHeaders(), url: 99999 } as unknown as NextRequest,
        ],
        [
          'null nextUrl',
          {
            headers: mkHeaders(),
            nextUrl: null,
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'array nextUrl',
          {
            headers: mkHeaders(),
            nextUrl: [],
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'protocol-relative //',
          {
            headers: mkHeaders(),
            url: '//evil.example/api/v1/rate/markdown?path=/compare',
          } as unknown as NextRequest,
        ],
        [
          'leading-space protocol-relative //',
          {
            headers: mkHeaders(),
            url: '  //evil.example/api/v1/rate/markdown?path=/compare',
          } as unknown as NextRequest,
        ],
        [
          'backslash protocol-relative /\\',
          {
            headers: mkHeaders(),
            url: '/\\evil.example/api/v1/rate/markdown?path=/compare',
          } as unknown as NextRequest,
        ],
        [
          'leading backslash \\',
          {
            headers: mkHeaders(),
            url: '\\evil.example/api/v1/rate/markdown?path=/compare',
          } as unknown as NextRequest,
        ],
        [
          'javascript scheme',
          {
            headers: mkHeaders(),
            url: 'javascript:alert(1)',
          } as unknown as NextRequest,
        ],
        [
          'file scheme',
          {
            headers: mkHeaders(),
            url: 'file:///etc/passwd',
          } as unknown as NextRequest,
        ],
        [
          'ftp scheme',
          {
            headers: mkHeaders(),
            url: 'ftp://example.com/markdown',
          } as unknown as NextRequest,
        ],
        [
          'data scheme',
          {
            headers: mkHeaders(),
            url: 'data:text/plain,hello',
          } as unknown as NextRequest,
        ],
        [
          'CRLF control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?path=/compare\r\nX-Inject: 1`,
          } as unknown as NextRequest,
        ],
        [
          'NUL byte control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?path=/compare\u0000`,
          } as unknown as NextRequest,
        ],
        [
          'TAB control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?path=/compare\t1`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone high surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?path=/compare&locale=en\uD800`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone low surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?path=/compare&locale=en\uDC00`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.href',
          {
            headers: mkHeaders(),
            nextUrl: { href: `${BASE_URL}?path=/compare&locale=en\uD800` },
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?path=/compare`,
              searchParams: {
                entries: () => [
                  ['path', '/compare'],
                  ['locale', 'en\uD800'],
                ],
              },
            },
            url: `${BASE_URL}?path=/compare`,
          } as unknown as NextRequest,
        ],
        [
          'empty URL',
          { headers: mkHeaders(), url: '' } as unknown as NextRequest,
        ],
        [
          'whitespace-only URL',
          { headers: mkHeaders(), url: '   ' } as unknown as NextRequest,
        ],
        [
          'missing url and nextUrl',
          { headers: mkHeaders() } as unknown as NextRequest,
        ],
      ];

      await withStubbedMarkdownRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          // Run > 120 invalid requests from the same IP to prove 120/min limiter is untouched.
          const totalRuns = 125;
          for (let i = 0; i < totalRuns; i += 1) {
            const [label, req] =
              baseInvalidRequests[i % baseInvalidRequests.length]!;
            const res = await route.GET(req);
            assertErrorInvariants(res, 400, `${label} (run ${i})`);
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
            assert.equal(
              Object.getPrototypeOf(capturedInits.at(-1)?.headers),
              null
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              code: 'INVALID_QUERY',
              error: 'Invalid request query',
            });
          }

          // Same IP must still have full untouched quota and succeed with 200
          const validAfterInvalid = await route.GET(
            new NextRequest(`${BASE_URL}?path=/compare&locale=en`, {
              headers: mkHeaders(),
            })
          );
          assert.equal(validAfterInvalid.status, 200);
          assert.equal(
            validAfterInvalid.headers.get('x-content-type-options'),
            'nosniff'
          );
        }
      );
    });
  });

  describe('5. Object.prototype pollution isolation', () => {
    it('ignores polluted Object.prototype properties on request, nextUrl, headers, and ResponseInit', async () => {
      await withPollutedObjectProto(
        {
          nextUrl: {
            value: {
              href: '//evil.example/polluted',
              searchParams: new URLSearchParams('path=/__proto__'),
            },
            writable: true,
            enumerable: true,
            configurable: true,
          },
          url: {
            value: '//evil.example/polluted-url',
            writable: true,
            enumerable: true,
            configurable: true,
          },
          href: {
            value: '//evil.example/polluted-href',
            writable: true,
            enumerable: true,
            configurable: true,
          },
          searchParams: {
            value: new URLSearchParams('path=/__proto__'),
            writable: true,
            enumerable: true,
            configurable: true,
          },
          headers: {
            value: new Headers({ 'x-forwarded-for': '203.0.113.99' }),
            writable: true,
            enumerable: true,
            configurable: true,
          },
          status: {
            value: 503,
            writable: true,
            enumerable: true,
            configurable: true,
          },
          code: {
            value: 'POLLUTED_CODE',
            writable: true,
            enumerable: true,
            configurable: true,
          },
          degraded: {
            value: true,
            writable: true,
            enumerable: true,
            configurable: true,
          },
          extraHeaders: {
            value: {
              'X-Injected': '1',
              'x-content-type-options': 'sniff',
              'cache-control': 'public, max-age=99999',
            },
            writable: true,
            enumerable: true,
            configurable: true,
          },
          cacheControl: {
            value: 'public, max-age=99999',
            writable: true,
            enumerable: true,
            configurable: true,
          },
          isCookieCustomized: {
            value: true,
            writable: true,
            enumerable: true,
            configurable: true,
          },
        },
        async () => {
          const res = await markdownRoute.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {},
            url: '/api/v1/rate/markdown?path=/compare&locale=en',
          } as unknown as NextRequest);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('x-injected'), null);
          assert.equal(
            res.headers.get('cache-control'),
            'public, s-maxage=3600, stale-while-revalidate=86400'
          );
          const body = await res.text();
          assert.equal(EM_EN_DASH_RE.test(body), false);
          assert.equal(TEN_POINT_RE.test(body), false);

          // Dynamic 200 route without explicit cacheControl ignores polluted cacheControl/extraHeaders
          setBusinessesTestOverrides({ readClient: makeEmptyBusinessClient() });
          const dynRes = await markdownRoute.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            url: '/api/v1/rate/markdown?path=/businesses&locale=en',
          } as unknown as NextRequest);
          assert.equal(dynRes.status, 200);
          assert.equal(dynRes.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(dynRes.headers.get('x-injected'), null);
          assert.equal(
            dynRes.headers.get('cache-control'),
            'public, s-maxage=300, stale-while-revalidate=3600'
          );

          // 400 error ignores polluted code and extraHeaders
          const badPathRes = await markdownRoute.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            url: '/api/v1/rate/markdown?path=/__proto__',
          } as unknown as NextRequest);
          assertErrorInvariants(badPathRes, 400, 'polluted 400 invalid path');
          assert.equal(badPathRes.headers.get('x-injected'), null);
          assert.deepEqual(await badPathRes.json(), {
            ok: false,
            code: 'INVALID_QUERY',
            error: 'Invalid or non-negotiable path parameter',
          });

          // 500 error ignores polluted code and extraHeaders
          const err500Res = await markdownRoute.GET(
            null as unknown as NextRequest
          );
          assertErrorInvariants(err500Res, 500, 'polluted 500 error');
          assert.equal(err500Res.headers.get('x-injected'), null);
          assert.deepEqual(await err500Res.json(), {
            ok: false,
            code: 'INTERNAL_ERROR',
            error: 'Failed to render Markdown view',
          });

          const optRes = await markdownRoute.OPTIONS();
          assert.equal(optRes.status, 204);
          assert.equal(
            optRes.headers.get('access-control-expose-headers'),
            PUBLIC_API_MARKDOWN_EXPOSE_HEADERS
          );
          assert.equal(
            optRes.headers.get('content-signal'),
            'ai-train=yes, search=yes, ai-input=yes'
          );
          assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(optRes.headers.get('x-injected'), null);
          assert.equal(optRes.headers.get('ratelimit-policy'), '120;w=60');
        }
      );
    });
  });
});
