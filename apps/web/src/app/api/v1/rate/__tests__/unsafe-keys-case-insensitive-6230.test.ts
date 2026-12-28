import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { fileURLToPath } from 'node:url';
import type * as ChainBranchesRouteModule from '../chains/[slug]/branches/route';
import type * as LookupRouteModule from '../lookup/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../../../..');

const TARGET_FILES = [
  'src/app/api/v1/rate/lookup/route.ts',
  'src/app/api/v1/rate/chains/[slug]/branches/route.ts',
] as const;

const UNSAFE_VARIANTS = [
  '__proto__',
  'constructor',
  'prototype',
  '__PROTO__',
  'Constructor',
  'Prototype',
] as const;

function defineOwnProps(
  entries: ReadonlyArray<readonly [string, unknown]>
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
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

let ipSeq = 1;
function nextTestIp(): string {
  ipSeq += 1;
  return `198.51.101.${(ipSeq % 240) + 10}`;
}

describe('Case-insensitive isUnsafeKey guards (DOS/Rate#6230)', () => {
  it('leaves zero direct UNSAFE_KEYS.has(...) calls outside isUnsafeKey across lookup and chain branches routes', () => {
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
    }
  });

  it('lookup route strips mixed-case and lowercase unsafe own keys from result data and ignores unsafe query params', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const observedAt = '2026-12-27T10:00:00.000Z';

    const unsafeResult = defineOwnProps([
      ['matchedType', 'search_suggestions'],
      ['masterProduct', null],
      ['suggestions', []],
      ['matchedOffer', null],
      ['allOffers', []],
      ['merchantProfile', null],
      ['safeMeta', 'ok'],
      ['updated_at', observedAt],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    await withPatchedModules<typeof LookupRouteModule>(
      '../lookup/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedInspectProductOrShopUrl: async () => unsafeResult,
        },
      },
      async (route) => {
        const queryEntries: Array<[string, string]> = [
          ['q', 'safe-phone'],
          ...UNSAFE_VARIANTS.map(
            (variant) => [variant, 'polluted'] as [string, string]
          ),
        ];
        const query = new URLSearchParams(queryEntries);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/lookup?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const origAppend = URLSearchParams.prototype.append;
        const appendedKeys: string[] = [];
        URLSearchParams.prototype.append = function patchedAppend(
          this: URLSearchParams,
          name: string,
          value: string
        ): void {
          appendedKeys.push(name);
          return origAppend.call(this, name, value);
        };
        let res: Response;
        try {
          res = await route.GET(req);
        } finally {
          URLSearchParams.prototype.append = origAppend;
        }
        assert.equal(res.status, 200);
        assert.ok(
          appendedKeys.includes('q'),
          'Expected sanitizeSearchParamsStrict to append safe key q'
        );
        for (const variant of UNSAFE_VARIANTS) {
          assert.equal(
            appendedKeys.includes(variant),
            false,
            `Expected sanitizeSearchParamsStrict to skip unsafe query key ${variant}`
          );
        }
        const body = (await res.json()) as {
          ok: boolean;
          data: Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.safeMeta, 'ok');
        assert.equal(
          hasOwnUnsafeVariant(body.data),
          false,
          'Expected lookup data to omit both mixed-case and lowercase unsafe keys'
        );

        const missingQParams = new URLSearchParams(
          UNSAFE_VARIANTS.map(
            (variant) => [variant, 'polluted'] as [string, string]
          )
        );
        const missingQReq = new NextRequest(
          `https://rate.vn/api/v1/rate/lookup?${missingQParams.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const missingQRes = await route.GET(missingQReq);
        assert.equal(missingQRes.status, 400);
      }
    );
  });

  it('lookup OpenSearch route rejects mixed-case and lowercase unsafe canonicalHrefs keys and merchant IDs identically', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const observedAt = '2026-12-27T11:00:00.000Z';

    for (const variant of UNSAFE_VARIANTS) {
      const canonicalHrefs = defineOwnProps([
        [variant, '/smartphones/poisoned-href'],
      ]);
      const product = {
        id: variant,
        slug: 'safe-opensearch-phone',
        name: `Safe Phone ${variant}`,
        brand: 'TestBrand',
        category_slug: 'smartphones',
        rating_score: 4.5,
        authentic_review_count: 12,
        updated_at: observedAt,
      };
      const merchantProfile = {
        id: variant,
        shop_name: `Unsafe Merchant ${variant}`,
        platform: 'shopee',
        rating_star: 4.8,
        review_risk_breakdown: { total_reviews: 5 },
      };

      await withPatchedModules<typeof LookupRouteModule>(
        '../lookup/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedInspectProductOrShopUrl: async () => ({
              matchedType: 'search_suggestions',
              masterProduct: product,
              suggestions: [],
              matchedOffer: null,
              allOffers: [],
              merchantProfile,
              canonicalHrefs,
            }),
          },
        },
        async (route) => {
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/lookup?q=safe&format=opensearch',
            { headers: { 'x-forwarded-for': nextTestIp() } }
          );
          const res = await route.GET(req);
          assert.equal(res.status, 200);
          const tuple = (await res.json()) as [
            string,
            string[],
            string[],
            string[],
          ];
          const [, completions, , urls] = tuple;
          assert.deepEqual(
            urls,
            ['https://rate.vn/smartphones/safe-opensearch-phone'],
            `${variant}: expected poisoned canonicalHrefs lookup and unsafe merchant ID to be rejected`
          );
          assert.deepEqual(completions, [`Safe Phone ${variant}`]);
        }
      );
    }

    await withPatchedModules<typeof LookupRouteModule>(
      '../lookup/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'search_suggestions',
            masterProduct: null,
            suggestions: [],
            matchedOffer: null,
            allOffers: [],
            merchantProfile: {
              id: 'safe-merchant-6230',
              shop_name: 'Safe Merchant 6230',
              platform: 'shopee',
              rating_star: 4.8,
              review_risk_breakdown: { total_reviews: 5 },
            },
            canonicalHrefs: {},
          }),
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/lookup?q=safe&format=opensearch',
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        const tuple = (await res.json()) as [
          string,
          string[],
          string[],
          string[],
        ];
        assert.deepEqual(tuple[3], [
          'https://rate.vn/merchants/safe-merchant-6230',
        ]);
      }
    );
  });

  it('chains/[slug]/branches route rejects mixed-case and lowercase unsafe slugs identically and ignores unsafe context/query keys', async () => {
    const realChainBranchesApi =
      require('@/server/rate/chain-branches-api') as Record<string, unknown>;
    let capturedSlug: string | null = null;
    let capturedQueryKeys: string[] = [];

    await withPatchedModules<typeof ChainBranchesRouteModule>(
      '../chains/[slug]/branches/route',
      {
        '@/server/rate/chain-branches-api': {
          ...realChainBranchesApi,
          handleChainBranchesGet: async (
            req: Request,
            ctx: { params: Promise<{ slug: string }> }
          ) => {
            const params = await ctx.params;
            capturedSlug = params.slug;
            capturedQueryKeys = [...new URL(req.url).searchParams.keys()];
            return NextResponse.json({ ok: true, data: { branches: [] } });
          },
        },
      },
      async (route) => {
        const baselineResponses: Array<{
          variant: string;
          status: number;
          body: unknown;
        }> = [];
        for (const variant of UNSAFE_VARIANTS) {
          const req = new NextRequest(
            `https://rate.vn/api/v1/rate/chains/${encodeURIComponent(variant)}/branches`
          );
          const ctx = { params: Promise.resolve({ slug: variant }) };
          const res = await route.GET(req, ctx);
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.equal(
            res.status,
            400,
            `${variant}: expected 400 Invalid chain slug`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INVALID_QUERY');
          baselineResponses.push({ variant, status: res.status, body });
        }

        const firstBody = baselineResponses[0]?.body;
        for (const entry of baselineResponses) {
          assert.deepEqual(
            entry.body,
            firstBody,
            `${entry.variant}: expected identical rejection payload to __proto__`
          );
        }
        assert.equal(
          capturedSlug,
          null,
          'Expected unsafe slugs never to reach handleChainBranchesGet'
        );

        const unsafeQuery = new URLSearchParams([
          ['province', 'ho-chi-minh'],
          ...UNSAFE_VARIANTS.map(
            (variant) => [variant, 'polluted'] as [string, string]
          ),
        ]);
        const validReq = new NextRequest(
          `https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?${unsafeQuery.toString()}`
        );
        const unsafeParams = defineOwnProps([
          ['slug', 'highlands-coffee'],
          ...UNSAFE_VARIANTS.map(
            (variant) =>
              [variant, 'polluted-slug'] as readonly [string, unknown]
          ),
        ]);
        const unsafeCtx = defineOwnProps([
          ['params', Promise.resolve(unsafeParams)],
          ...UNSAFE_VARIANTS.map(
            (variant) => [variant, 'polluted-ctx'] as readonly [string, unknown]
          ),
        ]) as unknown as { params: Promise<{ slug: string }> };

        const validRes = await route.GET(validReq, unsafeCtx);
        assert.equal(validRes.status, 200);
        assert.equal(capturedSlug, 'highlands-coffee');
        assert.deepEqual(capturedQueryKeys, ['province']);
      }
    );
  });
});
