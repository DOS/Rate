import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { fileURLToPath } from 'node:url';
import type * as OpenSearchXmlRouteModule from '../../../../opensearch.xml/route';
import type * as DisplayNameModule from '../display-name';
import type * as ObservationRouteModule from '../extension/observation/route';
import type * as SubmitterRouteModule from '../extension/submitter/route';
import type * as RevalidateRouteModule from '../revalidate/route';
import type * as MyIdsRouteModule from '../reviews/my-ids/route';
import type * as ReviewsRouteModule from '../reviews/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../../../..');

const TARGET_FILES = [
  'src/app/opensearch.xml/route.ts',
  'src/app/api/v1/rate/display-name.ts',
  'src/app/api/v1/rate/reviews/route.ts',
  'src/app/api/v1/rate/reviews/my-ids/route.ts',
  'src/app/api/v1/rate/extension/observation/route.ts',
  'src/app/api/v1/rate/extension/submitter/route.ts',
  'src/app/api/v1/rate/revalidate/route.ts',
] as const;

const UNSAFE_VARIANTS = [
  '__proto__',
  'constructor',
  'prototype',
  '__PROTO__',
  'Constructor',
  'Prototype',
  '__PRO\uD800TO__',
  'con\uD800structor',
  'Pro\uD800totype',
] as const;

const VALID_UUID_1 = '11111111-1111-4111-8111-000000006274';
const VALID_UUID_2 = '22222222-2222-4222-8222-000000006274';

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

function unsafeEntries(
  value: unknown = { polluted: true }
): Array<readonly [string, unknown]> {
  return UNSAFE_VARIANTS.map((variant) => [variant, value] as const);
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
  return `198.51.103.${(ipSeq % 240) + 10}`;
}

describe('Case-insensitive isUnsafeKey guards on v1/discovery routes (DOS/Rate#6274)', () => {
  it('leaves zero direct UNSAFE_KEYS.has(...) calls outside isUnsafeKey across all 7 files', () => {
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

  it('opensearch.xml skips mixed-case and lone-surrogate-collapsed unsafe CORS header keys', async () => {
    const poisonedCorsHeaders = defineOwnProps([
      ['Access-Control-Allow-Origin', '*'],
      ['Access-Control-Allow-Methods', 'GET, OPTIONS'],
      ...unsafeEntries('poisoned'),
    ]);

    await withPatchedModules<typeof OpenSearchXmlRouteModule>(
      '../../../../opensearch.xml/route',
      {
        '@/server/rate/mcp': {
          MCP_DISCOVERY_CORS_HEADERS: poisonedCorsHeaders,
        },
      },
      async (route) => {
        const res = await route.GET();
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        for (const variant of UNSAFE_VARIANTS) {
          if (/[\uD800-\uDFFF]/.test(variant)) continue;
          assert.equal(
            res.headers.get(variant),
            null,
            `opensearch.xml should not emit unsafe header ${variant}`
          );
        }

        const optRes = await route.OPTIONS();
        assert.equal(optRes.status, 204);
        assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
      }
    );
  });

  it('display-name.ts strips lowercase, mixed-case, and lone-surrogate-collapsed unsafe keys', async () => {
    await withPatchedModules<typeof DisplayNameModule>(
      '../display-name',
      {},
      async (mod) => {
        const unsafeProduct = defineOwnProps([
          ['name', 'Apple iPhone 16 Pro'],
          ['brand', 'Apple'],
          ['slug', 'apple-iphone-16-pro'],
          ...unsafeEntries({ polluted: true }),
        ]);

        const out = mod.withApiDisplayName(
          unsafeProduct as unknown as Parameters<
            typeof mod.withApiDisplayName
          >[0],
          'en',
          defineOwnProps([
            ['categorySlug', 'smartphones'],
            ...unsafeEntries('poison'),
          ]) as unknown as Parameters<typeof mod.withApiDisplayName>[2]
        );

        assert.equal(out.name, 'Apple iPhone 16 Pro');
        assert.equal(typeof out.display_name, 'string');
        assert.ok(out.display_name.length > 0);
        assert.equal(
          hasOwnUnsafeVariant(out),
          false,
          'Expected withApiDisplayName to strip all unsafe key variants'
        );
      }
    );
  });

  it('reviews route strips unsafe own keys on GET responses and POST request payloads', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realApiHandler = require('@/server/rate/api-handler') as Record<
      string,
      unknown
    >;
    const realRequestAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;
    const realReviewFormV2 = require('@/lib/review-form-v2') as Record<
      string,
      unknown
    >;
    const realModeration =
      require('@/server/rate/community-review-moderation') as Record<
        string,
        unknown
      >;
    const realRevalidation =
      require('@/server/rate/review-revalidation') as Record<string, unknown>;

    let capturedCriteria: unknown = null;

    const unsafeReview = defineOwnProps([
      ['id', VALID_UUID_1],
      ['rating_star', 5],
      ['comment', 'Very solid phone with great battery life.'],
      ['created_at', '2026-12-27T10:00:00.000Z'],
      ...unsafeEntries({ polluted: true }),
    ]);

    const unsafeSummary = defineOwnProps([
      ['average_rating', 5],
      ['total_reviews', 1],
      ...unsafeEntries({ polluted: true }),
    ]);

    const unsafePostBody = defineOwnProps([
      ['masterProductId', VALID_UUID_1],
      ['ratingStar', 5],
      ['comment', 'Solid hardware and reliable battery performance overall.'],
      [
        'criteriaRatings',
        defineOwnProps([['build_quality', 5], ...unsafeEntries(1)]),
      ],
      ...unsafeEntries({ polluted: true }),
    ]);

    await withPatchedModules<typeof ReviewsRouteModule>(
      '../reviews/route',
      {
        '@/server/rate': {
          ...realServerRate,
          isCachedPublishedMasterProduct: async () => true,
          getCachedMasterProductReviewsPage: async () => ({
            reviews: [unsafeReview],
            totalCount: 1,
            nextCursor: null,
            hasMore: false,
          }),
          getCachedMasterProductReviewSummary: async () => unsafeSummary,
        },
        '@/server/rate/api-handler': {
          ...realApiHandler,
          readBoundedJsonBody: async () => ({
            tooLarge: false,
            value: unsafePostBody,
          }),
        },
        '@/lib/review-form-v2': {
          ...realReviewFormV2,
          isReviewFormV2Enabled: () => false,
        },
        '@/server/rate/request-auth': {
          ...realRequestAuth,
          authenticateRateRequest: async () => ({
            ok: true,
            userId: VALID_UUID_2,
            rateClient: {
              rpc: async (name: string, args: Record<string, unknown>) => {
                if (name === 'submit_community_review') {
                  capturedCriteria = args.p_criteria_ratings;
                }
                return {
                  data: {
                    id: VALID_UUID_1,
                    master_product_id: VALID_UUID_1,
                    rating_star: 5,
                    comment:
                      'Solid hardware and reliable battery performance overall.',
                    author_name: 'Tester',
                    created_at: '2026-12-27T10:00:00.000Z',
                  },
                  error: null,
                  status: 200,
                };
              },
            },
          }),
        },
        '@/server/rate/community-review-moderation': {
          ...realModeration,
          autoModerateCommunityReview: async ({
            review,
          }: {
            review: unknown;
          }) => ({ review, revalidated: true }),
        },
        '@/server/rate/review-revalidation': {
          ...realRevalidation,
          revalidateSubmittedReview: async () => {},
        },
      },
      async (route) => {
        const getReq = new NextRequest(
          `https://rate.vn/api/v1/rate/reviews?masterProductId=${VALID_UUID_1}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const getRes = await route.GET(getReq);
        assert.equal(getRes.status, 200);
        const getBody = (await getRes.json()) as {
          ok: boolean;
          summary: Record<string, unknown>;
          data: Array<Record<string, unknown>>;
        };
        assert.equal(getBody.ok, true);
        assert.equal(hasOwnUnsafeVariant(getBody.summary), false);
        assert.equal(getBody.data.length, 1);
        assert.equal(hasOwnUnsafeVariant(getBody.data[0]), false);

        const postReq = new NextRequest('https://rate.vn/api/v1/rate/reviews', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': nextTestIp(),
          },
          body: '{}',
        });
        const postRes = await route.POST(postReq);
        assert.equal(postRes.status, 200, await postRes.clone().text());
        assert.equal(
          hasOwnUnsafeVariant(capturedCriteria),
          false,
          'Expected POST reviews criteriaRatings to drop all unsafe key variants'
        );
      }
    );
  });

  it('reviews/my-ids ignores unsafe own keys in request body and RPC rows', async () => {
    const realApiHandler = require('@/server/rate/api-handler') as Record<
      string,
      unknown
    >;
    const realRequestAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;

    const bodyValue = defineOwnProps([
      ['ids', [VALID_UUID_1]],
      ...unsafeEntries({ polluted: true }),
    ]);

    await withPatchedModules<typeof MyIdsRouteModule>(
      '../reviews/my-ids/route',
      {
        '@/server/rate/api-handler': {
          ...realApiHandler,
          readBoundedJsonBody: async () =>
            defineOwnProps([
              ['tooLarge', false],
              ['value', bodyValue],
              ...unsafeEntries({ polluted: true }),
            ]),
        },
        '@/server/rate/request-auth': {
          ...realRequestAuth,
          authenticateRateRequest: async () => ({
            ok: true,
            userId: VALID_UUID_2,
            rateClient: {
              rpc: async () =>
                defineOwnProps([
                  [
                    'data',
                    [
                      defineOwnProps([
                        ['review_id', VALID_UUID_1],
                        ...unsafeEntries({ polluted: true }),
                      ]),
                    ],
                  ],
                  ['error', null],
                  ['status', 200],
                  ...unsafeEntries({ polluted: true }),
                ]),
            },
          }),
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/reviews/my-ids',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }
        );
        const res = await route.POST(req);
        assert.equal(res.status, 200);
        const body = (await res.json()) as { ok: boolean; ids: string[] };
        assert.equal(body.ok, true);
        assert.deepEqual(body.ids, [VALID_UUID_1]);
        assert.equal(hasOwnUnsafeVariant(body), false);
      }
    );
  });

  it('extension/observation strips unsafe own keys from request body and RPC result', async () => {
    const realApiHandler = require('@/server/rate/api-handler') as Record<
      string,
      unknown
    >;
    const realExtObs =
      require('@/server/rate/extension-observations') as Record<
        string,
        unknown
      >;
    let capturedObservation: unknown = null;

    const validObservation = defineOwnProps([
      ['schema_version', 1],
      ['marketplace', 'shopee'],
      ['listing_url', 'https://shopee.vn/iphone-16-i.123.456'],
      ['external_item_id', '456'],
      ['external_shop_id', '123'],
      ['sku_id', '789'],
      ['variant_label', 'Black, 128GB'],
      ['price_vnd', 19_990_000],
      ['list_price_vnd', 22_990_000],
      ['stock_state', 'in_stock'],
      ['stock_qty', 12],
      ['observed_at', new Date(Date.now() - 60_000).toISOString()],
      [
        'extractor',
        defineOwnProps([
          ['source', 'json_ld'],
          ['extension_version', '2.1.0'],
          ...unsafeEntries({ polluted: true }),
        ]),
      ],
      ...unsafeEntries({ polluted: true }),
    ]);

    const bodyValue = defineOwnProps([
      ['submitterId', VALID_UUID_1],
      ['observation', validObservation],
      ...unsafeEntries({ polluted: true }),
    ]);

    await withPatchedModules<typeof ObservationRouteModule>(
      '../extension/observation/route',
      {
        '@/server/rate/api-handler': {
          ...realApiHandler,
          readBoundedJsonBody: async () =>
            defineOwnProps([
              ['tooLarge', false],
              ['value', bodyValue],
              ...unsafeEntries({ polluted: true }),
            ]),
        },
        '@/server/rate/extension-observations': {
          ...realExtObs,
          isExtensionObservationsEnabled: () => true,
          ingestKey: () => 'test-ingest-key',
          hasNetworkHashSalt: () => true,
          networkHashFor: () => 'test-network-hash',
          callObservationRpc: async (
            _name: string,
            args: Record<string, unknown>
          ) => {
            capturedObservation = args.p_observation;
            return defineOwnProps([
              [
                'data',
                defineOwnProps([
                  ['status', 'quarantined'],
                  ...unsafeEntries({ polluted: true }),
                ]),
              ],
              ['error', null],
              ...unsafeEntries({ polluted: true }),
            ]);
          },
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/extension/observation',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': nextTestIp(),
            },
            body: '{}',
          }
        );
        const res = await route.POST(req);
        assert.equal(res.status, 200, await res.clone().text());
        const body = (await res.json()) as { ok: boolean; status: string };
        assert.equal(body.ok, true);
        assert.equal(body.status, 'quarantined');
        assert.equal(hasOwnUnsafeVariant(body), false);
        assert.equal(hasOwnUnsafeVariant(capturedObservation), false);
      }
    );
  });

  it('extension/submitter DELETE strips unsafe own keys from request body and RPC result', async () => {
    const realApiHandler = require('@/server/rate/api-handler') as Record<
      string,
      unknown
    >;
    const realExtObs =
      require('@/server/rate/extension-observations') as Record<
        string,
        unknown
      >;

    const bodyValue = defineOwnProps([
      ['submitterId', VALID_UUID_1],
      ...unsafeEntries({ polluted: true }),
    ]);

    await withPatchedModules<typeof SubmitterRouteModule>(
      '../extension/submitter/route',
      {
        '@/server/rate/api-handler': {
          ...realApiHandler,
          readBoundedJsonBody: async () =>
            defineOwnProps([
              ['tooLarge', false],
              ['value', bodyValue],
              ...unsafeEntries({ polluted: true }),
            ]),
        },
        '@/server/rate/extension-observations': {
          ...realExtObs,
          isExtensionObservationsEnabled: () => true,
          callObservationRpc: async () =>
            defineOwnProps([
              ['data', 1],
              ['error', null],
              ...unsafeEntries({ polluted: true }),
            ]),
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/extension/submitter',
          {
            method: 'DELETE',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': nextTestIp(),
            },
            body: '{}',
          }
        );
        const res = await route.DELETE(req);
        assert.equal(res.status, 200, await res.clone().text());
        const body = (await res.json()) as { ok: boolean };
        assert.equal(body.ok, true);
        assert.equal(hasOwnUnsafeVariant(body), false);
      }
    );
  });

  it('revalidate POST strips lowercase, mixed-case, and lone-surrogate-collapsed unsafe keys before strict schema validation', async () => {
    const prevSecret = process.env.RATE_REVALIDATE_SECRET;
    process.env.RATE_REVALIDATE_SECRET = 'test-revalidate-secret-6274';

    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realApiHandler = require('@/server/rate/api-handler') as Record<
      string,
      unknown
    >;

    const bodyValue = defineOwnProps([
      ['tags', ['rate:test-6274']],
      ...unsafeEntries({ polluted: true }),
    ]);

    try {
      await withPatchedModules<typeof RevalidateRouteModule>(
        '../revalidate/route',
        {
          '@/server/rate': {
            ...realServerRate,
            resolveRevalidationTargets: () => ({
              tags: ['rate:test-6274'],
              paths: [],
            }),
          },
          '@/server/rate/api-handler': {
            ...realApiHandler,
            readBoundedJsonBody: async () => ({
              tooLarge: false,
              value: bodyValue,
            }),
          },
        },
        async (route) => {
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/revalidate',
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-rate-revalidate-token': 'test-revalidate-secret-6274',
              },
              body: '{}',
            }
          );
          const res = await route.POST(req);
          assert.equal(res.status, 200, await res.clone().text());
          const body = (await res.json()) as {
            ok: boolean;
            data: { revalidated: boolean; tags: string[] };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.revalidated, true);
          assert.deepEqual(body.data.tags, ['rate:test-6274']);
        }
      );
    } finally {
      if (prevSecret === undefined) {
        delete process.env.RATE_REVALIDATE_SECRET;
      } else {
        process.env.RATE_REVALIDATE_SECRET = prevSecret;
      }
    }
  });
});
