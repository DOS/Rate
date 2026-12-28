import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { fileURLToPath } from 'node:url';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import type * as BaitReportRouteModule from '../merchants/[id]/bait-report/route';
import type * as MyValuesRouteModule from '../reviews/my-values/route';
import type * as WatchlistRouteModule from '../watchlist/route';
import type * as UnsubscribeRouteModule from '../watchlist/unsubscribe/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../../../..');

const TARGET_FILES = [
  'src/app/api/v1/rate/watchlist/route.ts',
  'src/app/api/v1/rate/watchlist/unsubscribe/route.ts',
  'src/app/api/v1/rate/merchants/[id]/bait-report/route.ts',
  'src/app/api/v1/rate/reviews/my-values/route.ts',
] as const;

const MIXED_UNSAFE_VARIANTS = [
  '__PROTO__',
  'Constructor',
  'Prototype',
] as const;

const UNSAFE_VARIANTS = [
  '__proto__',
  'constructor',
  'prototype',
  ...MIXED_UNSAFE_VARIANTS,
] as const;

const TEST_SECRET = ['0123456789abcdef', 'fedcba9876543210'].join('');
const VALID_MERCHANT_ID = '11111111-1111-4111-8111-111111116275';
const VALID_REVIEW_ID = 'aaaaaaaa-1111-4111-8111-000000006275';
const VALID_ALERT_ID = '22222222-2222-4222-8222-222222226275';
const VALID_MASTER_ID = '33333333-3333-4333-8333-333333336275';
const VALID_CATEGORY_ID = '44444444-4444-4444-8444-444444446275';

function defineOwnProps(
  entries: ReadonlyArray<readonly [string, unknown]>,
  options?: { readonly enumerable?: boolean }
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  const enumerable = options?.enumerable ?? true;
  for (const [key, value] of entries) {
    Object.defineProperty(obj, key, {
      value,
      enumerable,
      writable: true,
      configurable: true,
    });
  }
  return obj;
}

function attachUnsafeGetters(
  obj: Record<string, unknown>,
  keys: readonly string[],
  accessed: string[]
): Record<string, unknown> {
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      get() {
        accessed.push(key);
        return { polluted: true };
      },
      enumerable: true,
      configurable: true,
    });
  }
  return obj;
}

function hasOwnUnsafeVariant(obj: unknown): boolean {
  if (obj === null || typeof obj !== 'object') return false;
  for (const key of UNSAFE_VARIANTS) {
    if (Object.hasOwn(obj, key)) return true;
  }
  return false;
}

function makeThrowingOwnKeysProxy(target: Record<string, unknown>): object {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function withPatchedModules<T>(
  routeRelPath: string,
  mocks: Record<string, unknown>,
  fn: (route: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve(routeRelPath);
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (Object.hasOwn(mocks, req)) {
      return mocks[req];
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(routePath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[routePath] = prevEntry;
      } else {
        delete require.cache[routePath];
      }
    }
  })();
}

function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void>
): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    prev.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return (async () => {
    try {
      await fn();
    } finally {
      for (const [key, value] of prev.entries()) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  })();
}

let ipSeq = 1;
function nextTestIp(): string {
  ipSeq += 1;
  return `198.51.103.${(ipSeq % 240) + 10}`;
}

function extractFunctionBlock(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `Expected function ${name} to exist`);
  const braceStart = source.indexOf('{', start);
  assert.ok(braceStart >= 0, `Expected opening brace for ${name}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  assert.fail(`Unclosed function body for ${name}`);
}

describe('Case-insensitive unsafe-key guards across watchlist, bait-report, and my-values (DOS/Rate#6275)', () => {
  it('enforces canonical isUnsafeKey and zero direct UNSAFE_KEYS.has or lowercase-only __proto__ checks across all 4 files', () => {
    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');
      const matches = [...source.matchAll(/UNSAFE_KEYS\.has\(/g)];
      assert.equal(
        matches.length,
        1,
        `${relPath}: expected exactly 1 UNSAFE_KEYS.has(...) inside isUnsafeKey, found ${matches.length}`
      );
      assert.match(
        source,
        /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{\s*return\s+UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\);\s*\}/,
        `${relPath}: missing canonical case-insensitive isUnsafeKey helper`
      );
      assert.doesNotMatch(
        source,
        /hasOwn\([^,]+,\s*['"]__proto__['"]\)/,
        `${relPath}: must not contain lowercase-only Object.hasOwn(..., '__proto__')`
      );
      assert.doesNotMatch(
        source,
        /key\s*===\s*['"]__proto__['"]/,
        `${relPath}: must not contain lowercase-only key === '__proto__' check`
      );
    }

    const unsubSource = fs.readFileSync(
      path.join(webRoot, 'src/app/api/v1/rate/watchlist/unsubscribe/route.ts'),
      'utf8'
    );
    const safeHasOwnProtoFn = extractFunctionBlock(
      unsubSource,
      'safeHasOwnProto'
    );
    assert.match(safeHasOwnProtoFn, /try\s*\{[\s\S]*Reflect\.ownKeys\(/);
    assert.match(safeHasOwnProtoFn, /isUnsafeKey\(/);
    assert.match(safeHasOwnProtoFn, /catch\s*\{\s*return\s+true;\s*\}/);

    const baitSource = fs.readFileSync(
      path.join(
        webRoot,
        'src/app/api/v1/rate/merchants/[id]/bait-report/route.ts'
      ),
      'utf8'
    );
    const baitGuardFn = extractFunctionBlock(
      baitSource,
      'hasUnsafeOwnKeyOrWriteOnlyAccessor'
    );
    assert.match(baitGuardFn, /try\s*\{[\s\S]*Reflect\.ownKeys\(/);
    assert.match(baitGuardFn, /isUnsafeKey\(/);
    assert.match(baitGuardFn, /catch\s*\{\s*return\s+true;\s*\}/);
  });

  it('watchlist/route drops mixed-case unsafe slugs and guards RPC envelopes, error objects, and data records', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realItemCompare = require('@/server/rate/item-compare') as Record<
      string,
      unknown
    >;
    const realAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;
    const realDealRadar = require('@/lib/deal-radar') as Record<
      string,
      unknown
    >;

    const accessed: string[] = [];
    let nextRpcResult: unknown = {
      data: attachUnsafeGetters(
        defineOwnProps([
          ['id', VALID_ALERT_ID],
          ['product_slug', 'safe-phone-6275'],
          ['target_price_vnd', 15_000_000],
        ]),
        UNSAFE_VARIANTS,
        accessed
      ),
      error: null,
      status: 200,
    };

    const masterProduct = {
      id: VALID_MASTER_ID,
      slug: 'safe-phone-6275',
      name: 'Safe Phone 6275',
      category_id: VALID_CATEGORY_ID,
      price_vnd: 16_000_000,
      lowest_price_vnd: 15_500_000,
      review_count: 10,
      avg_rating: 4.5,
      updated_at: '2026-12-28T00:00:00.000Z',
    };

    await withQuietConsole(() =>
      withPatchedModules<typeof WatchlistRouteModule>(
        '../watchlist/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedMasterProductBySlug: async () => masterProduct,
            getCachedMasterProductOffers: async () => [],
            getCachedMasterProductsBySlugs: async () => new Map(),
            getCachedOffersByMasterProductId: async () => [],
            getMasterProductOffersBatch: async () => new Map(),
            getCachedCategories: async () => [
              { id: VALID_CATEGORY_ID, slug: 'smartphones' },
            ],
            computeProductRadarSignal: () => realDealRadar.EMPTY_RADAR_SIGNAL,
          },
          '@/server/rate/item-compare': {
            ...realItemCompare,
            resolveWatchlistSlugResult: async () => ({
              target: null,
              degraded: false,
            }),
          },
          '@/server/rate/request-auth': {
            ...realAuth,
            authenticateRateRequest: async () => ({
              ok: true,
              user: { id: 'user-6275' },
              rateClient: {
                rpc: async () => nextRpcResult,
                from: () => ({
                  select: () => ({
                    eq: () => ({
                      maybeSingle: async () => ({ data: null, error: null }),
                    }),
                  }),
                }),
              },
            }),
          },
        },
        async (route) => {
          const unsafeOnlyReq = new NextRequest(
            `https://rate.vn/api/v1/rate/watchlist?slugs=${UNSAFE_VARIANTS.map(encodeURIComponent).join(',')}`,
            { headers: { 'x-forwarded-for': nextTestIp() } }
          );
          const unsafeOnlyRes = await route.GET(unsafeOnlyReq);
          assert.equal(unsafeOnlyRes.status, 200);
          const unsafeOnlyBody = (await unsafeOnlyRes.json()) as {
            ok: boolean;
            count: number;
            items: Record<string, unknown>;
          };
          assert.equal(unsafeOnlyBody.ok, true);
          assert.equal(unsafeOnlyBody.count, 0);
          assert.equal(hasOwnUnsafeVariant(unsafeOnlyBody.items), false);

          const okPostReq = new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist',
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-forwarded-for': nextTestIp(),
              },
              body: JSON.stringify({
                slug: 'safe-phone-6275',
                targetPrice: 15_000_000,
              }),
            }
          );
          const okPostRes = await route.POST(okPostReq);
          assert.equal(okPostRes.status, 200, await okPostRes.clone().text());
          assert.deepEqual(
            accessed,
            [],
            'watchlist/route must skip unsafe keys without invoking getters'
          );
          const okPostBody = (await okPostRes.json()) as {
            ok: boolean;
            data: Record<string, unknown>;
          };
          assert.equal(okPostBody.ok, true);
          assert.equal(okPostBody.data.id, VALID_ALERT_ID);
          assert.equal(hasOwnUnsafeVariant(okPostBody.data), false);

          for (const variant of MIXED_UNSAFE_VARIANTS) {
            const poisonedEnvelope = defineOwnProps([
              ['data', { id: VALID_ALERT_ID }],
              ['error', null],
              ['status', 200],
            ]);
            Object.defineProperty(poisonedEnvelope, variant, {
              value: { polluted: true },
              enumerable: false,
              configurable: true,
            });
            nextRpcResult = poisonedEnvelope;

            const envReq = new NextRequest(
              'https://rate.vn/api/v1/rate/watchlist',
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-forwarded-for': nextTestIp(),
                },
                body: JSON.stringify({
                  slug: 'safe-phone-6275',
                  targetPrice: 15_000_000,
                }),
              }
            );
            const envRes = await route.POST(envReq);
            assert.equal(
              envRes.status,
              502,
              `watchlist/route should fail closed on envelope with non-enumerable ${variant}`
            );

            const poisonedError = Object.assign(new Error('boom'), {
              code: 'PGRST202',
            });
            Object.defineProperty(poisonedError, variant, {
              value: { polluted: true },
              enumerable: false,
              configurable: true,
            });
            nextRpcResult = {
              data: null,
              error: poisonedError,
              status: 400,
            };

            const errReq = new NextRequest(
              'https://rate.vn/api/v1/rate/watchlist',
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-forwarded-for': nextTestIp(),
                },
                body: JSON.stringify({
                  slug: 'safe-phone-6275',
                  targetPrice: 15_000_000,
                }),
              }
            );
            const errRes = await route.POST(errReq);
            assert.equal(
              errRes.status,
              502,
              `watchlist/route should fail closed on error object with non-enumerable ${variant}`
            );
          }
        }
      )
    );
  });

  it('watchlist/unsubscribe rejects mixed-case unsafe JSON keys and fails closed on unsafe or throwing verified payloads', async () => {
    const realToken = require('@/lib/alert-unsubscribe-token') as Record<
      string,
      unknown
    >;
    const realWebhook = require('@/lib/alert-unsubscribe-webhook') as Record<
      string,
      unknown
    >;

    const basePayload = {
      aid: VALID_ALERT_ID,
      email: 'safe-6275@example.com',
      mid: VALID_MASTER_ID,
      iat: Math.floor(Date.now() / 1000) - 30,
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    let nextVerifiedPayload: unknown = basePayload;
    let webhookFetchCalls = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      webhookFetchCalls += 1;
      return new Response('ok', { status: 200 });
    };

    try {
      await withQuietConsole(() =>
        withEnv(
          {
            RATE_ALERT_UNSUBSCRIBE_SECRET: TEST_SECRET,
            RATE_UNSUBSCRIBE_WEBHOOK_URL: 'https://hooks.example.com/rate-6275',
            RESEND_API_KEY: undefined,
            RESEND_AUDIENCE_ID: undefined,
            // Unrelated env vars matching unsafe-key names case-insensitively
            // must not break readEnvProp when reading fixed known env keys.
            CONSTRUCTOR: 'harmless',
            Prototype: 'harmless',
          },
          () =>
            withPatchedModules<typeof UnsubscribeRouteModule>(
              '../watchlist/unsubscribe/route',
              {
                '@/lib/alert-unsubscribe-token': {
                  ...realToken,
                  verifyAlertUnsubscribeToken: () => ({
                    ok: true,
                    payload: nextVerifiedPayload,
                  }),
                },
                '@/lib/alert-unsubscribe-webhook': {
                  ...realWebhook,
                  validatePublicWebhookUrl: async (url: string) => ({
                    ok: true,
                    url,
                  }),
                },
              },
              async (route) => {
                for (const variant of UNSAFE_VARIANTS) {
                  const jsonReq = new NextRequest(
                    'https://rate.vn/api/v1/rate/watchlist/unsubscribe',
                    {
                      method: 'POST',
                      headers: {
                        'content-type': 'application/json',
                        origin: 'https://rate.vn',
                        host: 'rate.vn',
                        'sec-fetch-site': 'same-origin',
                        'x-forwarded-for': nextTestIp(),
                      },
                      body: `{"token":"dummy",${JSON.stringify(variant)}:{"polluted":true}}`,
                    }
                  );
                  const jsonRes = await route.POST(jsonReq);
                  assert.equal(
                    jsonRes.status,
                    400,
                    `unsubscribe should reject JSON key ${variant}`
                  );
                  const jsonBody = (await jsonRes.json()) as { code: string };
                  assert.equal(jsonBody.code, 'INVALID_BODY');
                }

                for (const variant of MIXED_UNSAFE_VARIANTS) {
                  for (const enumerable of [true, false]) {
                    const poisoned = { ...basePayload };
                    Object.defineProperty(poisoned, variant, {
                      value: 'polluted',
                      enumerable,
                      configurable: true,
                    });
                    nextVerifiedPayload = poisoned;

                    const req = new NextRequest(
                      'https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=stub',
                      {
                        method: 'POST',
                        headers: {
                          'content-type': 'application/x-www-form-urlencoded',
                          'x-forwarded-for': nextTestIp(),
                        },
                        body: 'List-Unsubscribe=One-Click',
                      }
                    );
                    const res = await route.POST(req);
                    assert.equal(
                      res.status,
                      502,
                      `unsubscribe should fail closed on verified payload with ${enumerable ? 'enumerable' : 'non-enumerable'} ${variant}`
                    );
                  }
                }

                nextVerifiedPayload = makeThrowingOwnKeysProxy({
                  ...basePayload,
                });
                const proxyReq = new NextRequest(
                  'https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=stub',
                  {
                    method: 'POST',
                    headers: {
                      'content-type': 'application/x-www-form-urlencoded',
                      'x-forwarded-for': nextTestIp(),
                    },
                    body: 'List-Unsubscribe=One-Click',
                  }
                );
                const proxyRes = await route.POST(proxyReq);
                assert.equal(
                  proxyRes.status,
                  502,
                  'unsubscribe should fail closed when Reflect.ownKeys throws on verified payload'
                );
                assert.equal(
                  webhookFetchCalls,
                  0,
                  'unsubscribe must not send webhook when safeHasOwnProto rejects payload'
                );
              }
            )
        )
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('merchants/[id]/bait-report fails closed on mixed-case unsafe own keys and throwing Reflect.ownKeys', async () => {
    const realAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;

    let nextEnvelope: unknown = { data: null, error: null, status: 200 };

    await withQuietConsole(() =>
      withPatchedModules<typeof BaitReportRouteModule>(
        '../merchants/[id]/bait-report/route',
        {
          '@/server/rate/request-auth': {
            ...realAuth,
            authenticateRateRequest: async () => ({
              ok: true,
              user: { id: 'user-6275' },
              rateClient: {
                from: () => ({
                  select: () => ({
                    eq: () => ({
                      eq: () => ({
                        is: () => ({
                          maybeSingle: async () => nextEnvelope,
                        }),
                      }),
                    }),
                  }),
                }),
              },
            }),
          },
        },
        async (route) => {
          const runGet = async () => {
            const req = new NextRequest(
              `https://rate.vn/api/v1/rate/merchants/${VALID_MERCHANT_ID}/bait-report`,
              {
                headers: {
                  origin: 'https://rate.vn',
                  'x-forwarded-for': nextTestIp(),
                },
              }
            );
            return route.GET(req, {
              params: Promise.resolve({ id: VALID_MERCHANT_ID }),
            });
          };

          for (const variant of MIXED_UNSAFE_VARIANTS) {
            for (const enumerable of [true, false]) {
              const poisonedEnv = { data: null, error: null, status: 200 };
              Object.defineProperty(poisonedEnv, variant, {
                value: { polluted: true },
                enumerable,
                configurable: true,
              });
              nextEnvelope = poisonedEnv;

              const envRes = await runGet();
              assert.ok(
                envRes.status >= 500,
                `bait-report should fail closed on envelope with ${enumerable ? 'enumerable' : 'non-enumerable'} ${variant}, got ${envRes.status}`
              );

              const poisonedErr = new Error('db failure');
              Object.defineProperty(poisonedErr, variant, {
                value: { polluted: true },
                enumerable,
                configurable: true,
              });
              nextEnvelope = { data: null, error: poisonedErr, status: 400 };

              const errRes = await runGet();
              assert.ok(
                errRes.status >= 500,
                `bait-report should fail closed on error with ${enumerable ? 'enumerable' : 'non-enumerable'} ${variant}, got ${errRes.status}`
              );
            }
          }

          nextEnvelope = makeThrowingOwnKeysProxy({
            data: null,
            error: null,
            status: 200,
          });
          const proxyRes = await runGet();
          assert.ok(
            proxyRes.status >= 500,
            `bait-report should fail closed when Reflect.ownKeys throws on envelope, got ${proxyRes.status}`
          );
        }
      )
    );
  });

  it('reviews/my-values skips lowercase and mixed-case unsafe keys without invoking getters', async () => {
    const realAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;
    const realValueDisplay = require('@/lib/review-value-display') as Record<
      string,
      unknown
    >;
    const accessed: string[] = [];

    const nested = defineOwnProps([['safe_nested', 'ok']]);
    attachUnsafeGetters(nested, UNSAFE_VARIANTS, accessed);

    const pollutedValue = defineOwnProps([
      ['score', 88],
      ['nested', nested],
    ]);
    attachUnsafeGetters(pollutedValue, UNSAFE_VARIANTS, accessed);

    await withPatchedModules<typeof MyValuesRouteModule>(
      '../reviews/my-values/route',
      {
        '@/server/rate/request-auth': {
          ...realAuth,
          authenticateRateRequest: async () => ({
            ok: true,
            rateClient: {
              rpc: async () => ({
                data: [
                  {
                    review_id: VALID_REVIEW_ID,
                    value_score: 88,
                    value_breakdown: {},
                  },
                ],
                error: null,
              }),
            },
          }),
        },
        '@/lib/review-value-display': {
          ...realValueDisplay,
          parseMyReviewValue: () => pollutedValue,
        },
      },
      async (route) => {
        const req = new Request(
          'https://rate.vn/api/v1/rate/reviews/my-values',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ids: [VALID_REVIEW_ID] }),
          }
        );
        const res = await route.POST(req);
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(
          accessed,
          [],
          'reviews/my-values must skip unsafe keys without invoking getters'
        );
        const body = (await res.json()) as {
          ok: boolean;
          values: Array<{
            id: string;
            score: number;
            nested: Record<string, unknown>;
          }>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.values.length, 1);
        assert.equal(body.values[0]?.id, VALID_REVIEW_ID);
        assert.equal(body.values[0]?.score, 88);
        assert.equal(body.values[0]?.nested.safe_nested, 'ok');
        assert.equal(hasOwnUnsafeVariant(body.values[0]), false);
        assert.equal(hasOwnUnsafeVariant(body.values[0]?.nested), false);
      }
    );
  });
});
