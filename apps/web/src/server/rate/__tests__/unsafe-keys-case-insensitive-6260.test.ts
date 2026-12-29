import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { fileURLToPath } from 'node:url';
import type * as LookupRouteModule from '@/app/api/v1/rate/lookup/route';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  executeBuyOrWaitAdvice,
  isBuyOrWaitTransientOutageError,
  type BuyOrWaitDataReaders,
} from '../buy-or-wait';
import {
  handleItemViewTelemetryPost,
  resetItemViewTelemetryStateForTests,
  type ItemViewRateSchemaClient,
} from '../item-view-telemetry';
import { isValidReviewerSlug } from '../reviewer-profiles';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../..');

const TARGET_FILES = [
  'src/app/api/v1/rate/lookup/route.ts',
  'src/server/rate/buy-or-wait.ts',
  'src/server/rate/reviewer-profiles.ts',
  'src/server/rate/item-view-telemetry.ts',
] as const;

const UNSAFE_VARIANTS = [
  '__proto__',
  'constructor',
  'prototype',
  '__PROTO__',
  'Constructor',
  'Prototype',
] as const;

const OBJECT_PROTO_METHOD_VARIANTS = [
  'toString',
  'TOSTRING',
  'toLocaleString',
  'TOLOCALESTRING',
  'valueOf',
  'VALUEOF',
  'hasOwnProperty',
  'HASOWNPROPERTY',
  'isPrototypeOf',
  'ISPROTOTYPEOF',
  'propertyIsEnumerable',
  'PROPERTYISENUMERABLE',
] as const;

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAMPLE_ITEM_ID = '11111111-2222-4333-8444-555555555555';

function extractUnsafeKeysSet(source: string, relPath: string): Set<string> {
  const match = source.match(
    /const\s+UNSAFE_KEYS\s*:\s*ReadonlySet<string>\s*=\s*new\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\)/
  );
  assert.ok(match, `${relPath}: expected UNSAFE_KEYS set declaration`);
  const rawList = match[1];
  assert.ok(rawList !== undefined, `${relPath}: empty UNSAFE_KEYS set body`);
  const entries: string[] = [];
  for (const m of rawList.matchAll(/'([^']+)'/g)) {
    if (m[1] !== undefined) entries.push(m[1]);
  }
  assert.ok(
    entries.length >= 3,
    `${relPath}: expected at least 3 entries in UNSAFE_KEYS`
  );
  return new Set(entries);
}

function withPatchedModules<T>(
  moduleId: string,
  mocks: Record<string, unknown>,
  fn: (mod: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const resolvedPath = require.resolve(moduleId);
  const prevEntry = require.cache[resolvedPath];
  delete require.cache[resolvedPath];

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
      const isolated = require(resolvedPath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[resolvedPath] = prevEntry;
      } else {
        delete require.cache[resolvedPath];
      }
    }
  })();
}

function makeObjectWithOwnKey(
  key: string,
  enumerable: boolean
): Record<string, unknown> {
  const obj: Record<string, unknown> = {
    allowed: true,
    limit: 30,
    remaining: 29,
    resetSeconds: 60,
  };
  Object.defineProperty(obj, key, {
    value: { polluted: true },
    enumerable,
    writable: true,
    configurable: true,
  });
  return obj;
}

const SURROGATE_FOLDED_FILES = new Set<string>([
  'src/server/rate/buy-or-wait.ts',
  'src/server/rate/reviewer-profiles.ts',
  'src/server/rate/item-view-telemetry.ts',
]);

describe('Case-insensitive unsafe-key hardening (DOS/Rate#6260)', () => {
  it('uses canonical lowercase UNSAFE_KEYS and case-insensitive isUnsafeKey across all 4 target files', () => {
    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');

      const directCalls = [...source.matchAll(/UNSAFE_KEYS\.has\(/g)];
      if (SURROGATE_FOLDED_FILES.has(relPath)) {
        assert.equal(
          directCalls.length,
          2,
          `${relPath}: expected exactly 2 UNSAFE_KEYS.has(...) calls inside isUnsafeKey, found ${directCalls.length}`
        );

        assert.match(
          source,
          /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{[\s\S]*?UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\)[\s\S]*?sanitizeLoneSurrogates\(key\)[\s\S]*?UNSAFE_KEYS\.has\(cleaned\.toLowerCase\(\)\)/,
          `${relPath}: missing canonical case-insensitive + surrogate-cleaned isUnsafeKey helper`
        );
      } else {
        assert.equal(
          directCalls.length,
          1,
          `${relPath}: expected exactly 1 UNSAFE_KEYS.has(...) inside isUnsafeKey, found ${directCalls.length}`
        );

        assert.match(
          source,
          /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{\s*return\s+UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\);\s*\}/,
          `${relPath}: missing canonical case-insensitive isUnsafeKey helper`
        );
      }

      const unsafeSet = extractUnsafeKeysSet(source, relPath);
      for (const entry of unsafeSet) {
        assert.equal(
          entry,
          entry.toLowerCase(),
          `${relPath}: UNSAFE_KEYS entry "${entry}" must be lowercase for key.toLowerCase() lookup`
        );
      }

      for (const variant of UNSAFE_VARIANTS) {
        assert.equal(
          unsafeSet.has(variant.toLowerCase()),
          true,
          `${relPath}: expected UNSAFE_KEYS to block ${variant}`
        );
      }

      if (relPath === 'src/server/rate/item-view-telemetry.ts') {
        for (const variant of OBJECT_PROTO_METHOD_VARIANTS) {
          assert.equal(
            unsafeSet.has(variant.toLowerCase()),
            true,
            `${relPath}: expected UNSAFE_KEYS to block ${variant}`
          );
        }
      }
    }
  });

  it('lookup normalizeRateLimitCheck fails closed on mixed-case unsafe own keys and throwing ownKeys proxy', async () => {
    const realApiHandler = require('@/server/rate/api-handler') as Record<
      string,
      unknown
    >;
    const realServerRate = require('@/server/rate') as Record<string, unknown>;

    let nextRateLimitResult: unknown = {
      allowed: true,
      limit: 30,
      remaining: 29,
      resetSeconds: 60,
    };

    await withPatchedModules<typeof LookupRouteModule>(
      '@/app/api/v1/rate/lookup/route',
      {
        '@/server/rate/api-handler': {
          ...realApiHandler,
          inspectRateLimiter: {
            check: () => nextRateLimitResult,
          },
        },
        '@/server/rate': {
          ...realServerRate,
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'search_suggestions',
            masterProduct: null,
            suggestions: [],
            matchedOffer: null,
            allOffers: [],
            merchantProfile: null,
          }),
        },
      },
      async (route) => {
        for (const enumerable of [true, false]) {
          for (const variant of UNSAFE_VARIANTS) {
            nextRateLimitResult = makeObjectWithOwnKey(variant, enumerable);
            const req = new NextRequest(
              'https://rate.vn/api/v1/rate/lookup?q=safe-phone',
              { headers: { 'x-forwarded-for': '198.51.100.42' } }
            );
            const res = await route.GET(req);
            assert.equal(
              res.status,
              500,
              `${variant} (enumerable=${String(enumerable)}): expected 500 fail-closed`
            );
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            const body = (await res.json()) as { ok: boolean; error: string };
            assert.equal(body.ok, false);
            assert.equal(body.error, 'Failed to lookup product or shop URL');
          }
        }

        nextRateLimitResult = new Proxy(
          { allowed: true, limit: 30, remaining: 29, resetSeconds: 60 },
          {
            ownKeys() {
              throw new Error('ownKeys exploded');
            },
          }
        );
        const proxyReq = new NextRequest(
          'https://rate.vn/api/v1/rate/lookup?q=safe-phone',
          { headers: { 'x-forwarded-for': '198.51.100.43' } }
        );
        const proxyRes = await route.GET(proxyReq);
        assert.equal(proxyRes.status, 500);
        assert.equal(proxyRes.headers.get('cache-control'), 'no-store');

        nextRateLimitResult = {
          allowed: true,
          limit: 30,
          remaining: 29,
          resetSeconds: 60,
        };
        const okReq = new NextRequest(
          'https://rate.vn/api/v1/rate/lookup?q=safe-phone',
          { headers: { 'x-forwarded-for': '198.51.100.44' } }
        );
        const okRes = await route.GET(okReq);
        assert.equal(okRes.status, 200);
      }
    );
  });

  it('reviewer-profiles rejects lowercase and mixed-case unsafe slugs', () => {
    for (const variant of UNSAFE_VARIANTS) {
      assert.equal(
        isValidReviewerSlug(variant),
        false,
        `expected isValidReviewerSlug("${variant}") to be false`
      );
    }
    assert.equal(isValidReviewerSlug('valid-reviewer-slug'), true);
  });

  it('buy-or-wait keeps safe own/error property reads working after isUnsafeKey refactor', async () => {
    assert.equal(
      isBuyOrWaitTransientOutageError(
        Object.assign(new Error('gateway'), { status: 503 })
      ),
      true
    );
    const readers: BuyOrWaitDataReaders = {
      getCachedMasterProductBySlug: async () => null,
      getCachedMasterProductOffers: async () => [],
      getCachedMasterProductPriceHistoryWindow: async () => ({
        points: [],
        byOffer: {},
        lowestEverPrice: null,
        lowestEverDate: null,
        lowestEverMerchant: null,
        highestEverPrice: null,
        currentMinPrice: null,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
        windowTruncated: false,
      }),
      getCachedMasterProductReviewSummary: async () => ({
        total_analyzed: 0,
        authentic_pct: 0,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: '',
      }),
      now: () => Date.parse('2026-12-28T00:00:00.000Z'),
    };
    const result = await executeBuyOrWaitAdvice(
      { slug: 'missing-product' },
      readers
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'NOT_FOUND');
    }
  });

  it('item-view-telemetry rejects lowercase and mixed-case unsafe payload keys including Object.prototype names', async () => {
    resetItemViewTelemetryStateForTests();
    const rateSchema = {
      from: () => {
        throw new Error('should not query DB for rejected unsafe payload');
      },
      rpc: async () => {
        throw new Error('should not call RPC for rejected unsafe payload');
      },
    } as unknown as ItemViewRateSchemaClient;

    const variants = [
      ...UNSAFE_VARIANTS,
      'toString',
      'TOSTRING',
      'hasOwnProperty',
      'HASOWNPROPERTY',
    ];

    for (let i = 0; i < variants.length; i += 1) {
      const variant = variants[i];
      const rawBody = `{"itemId":"${SAMPLE_ITEM_ID}","categorySlug":"smartphones","${variant}":1}`;
      const req = new Request(
        'https://rate.vn/api/v1/rate/telemetry/item-view',
        {
          method: 'POST',
          headers: {
            Origin: 'https://rate.vn',
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
            'User-Agent': BROWSER_UA,
            'X-Forwarded-For': `198.51.102.${i + 10}`,
          },
          body: rawBody,
        }
      );
      const res = await handleItemViewTelemetryPost(req, {
        getAdminClient: () => ({ schema: () => rateSchema }),
        rateLimiter: new BoundedSlidingWindowRateLimiter({
          maxRequests: 100,
          windowMs: 60_000,
          maxBuckets: 100,
        }),
      });
      assert.equal(res.status, 400, `${variant}: expected HTTP 400`);
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Request body contains unknown properties.');
    }
  });
});
