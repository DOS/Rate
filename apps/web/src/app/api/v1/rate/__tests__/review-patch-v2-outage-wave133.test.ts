/**
 * Wave 133 regression tests (DOS/Rate#5173):
 * Verifies that `PATCH /api/v1/rate/reviews/[id]` fails closed with HTTP 503
 * `SERVICE_UNAVAILABLE` (with `Cache-Control: private, no-store` and CORS
 * headers) whenever `getCachedPublishedMasterProductCategory` throws, rejects,
 * or resolves to a malformed lookup envelope, while never invoking
 * `edit_community_review` RPC and preserving HTTP 404 `NOT_FOUND`, HTTP 400
 * `INVALID_REVIEW`, valid v1/v2 edits, and `DELETE` behavior.
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { SupabaseClient } from '@supabase/supabase-js';
import { RateDataUnavailableError } from '@/lib/rate-api';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-517300000001';
const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-517300000001';
const EXPECTED_OUTAGE_ERROR =
  'Dịch vụ chỉnh sửa đánh giá tạm thời không khả dụng, vui lòng thử lại sau.';

const originalFetch = globalThis.fetch;
const originalSchema = SupabaseClient.prototype.schema;
const originalConsoleError = console.error;

let tokenCounter = 0;
function nextToken(): string {
  tokenCounter += 1;
  return `wave133-token-${tokenCounter}`;
}

function userIdForToken(token: string): string {
  const num = token.replace(/\D+/g, '').padStart(12, '0').slice(-12);
  return `11111111-2222-4333-8444-${num}`;
}

let masterIdCounter = 0;
function nextMasterId(): string {
  masterIdCounter += 1;
  return `99999999-8888-4777-8666-5173${String(masterIdCounter).padStart(8, '0')}`;
}

function makeMutationRecord(masterProductId: string): Record<string, unknown> {
  return {
    id: REVIEW_ID,
    master_product_id: masterProductId,
    author_name: 'Tester',
    rating_star: 5,
    comment: 'Solid product with great daily performance.',
    reviewer_type: 'user',
    criteria_ratings: {
      performance: 4.5,
      camera: 4,
      battery: 5,
      display: 4,
      value: 4,
    },
    verdict: 'unanalyzed',
    flag_verdict: 'unanalyzed',
    flag_category: null,
    include_in_rating: false,
    helpfulness_weight: 0,
    created_at: '2026-12-26T00:00:00Z',
  };
}

function makeValidV2PatchBody(
  masterProductId?: string
): Record<string, unknown> {
  return {
    ...(masterProductId ? { masterProductId } : {}),
    formVersion: 2,
    criteriaRatings: {
      performance: 4.5,
      camera: 4,
      battery: 5,
      display: 4,
      value: 4,
    },
    verdict: 'Very solid option for everyday photography and battery life.',
    pros: ['Long battery life across a full day of mixed usage'],
    cons: ['Price is slightly high compared to peers'],
  };
}

function makeInvalidV2PatchBody(
  masterProductId: string
): Record<string, unknown> {
  return {
    masterProductId,
    formVersion: 2,
    criteriaRatings: {
      performance: null,
      camera: null,
      battery: null,
      display: null,
      value: null,
    },
    verdict: 'ok',
    pros: [],
    cons: [],
  };
}

function makeValidV1PatchBody(
  masterProductId?: string
): Record<string, unknown> {
  return {
    ...(masterProductId ? { masterProductId } : {}),
    ratingStar: 4,
    comment: 'Updated review after a full month of daily usage.',
    criteriaRatings: {
      screen: 4,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
  };
}

let categoryFetchOverride:
  | ((
      masterId: string,
      isSingleObject: boolean
    ) => Response | Promise<Response>)
  | null = null;

let directRpcOverride:
  ((rpcName: string, args: unknown) => unknown | Promise<unknown>) | null =
  null;

let seenRpcNames: string[] = [];

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  const payload = status === 204 || body === null ? null : JSON.stringify(body);
  return new Response(payload, {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function installFetchStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(urlStr);
    if (url.origin !== 'https://stub.supabase.test') {
      return originalFetch(input, init);
    }

    const headers = new Headers(init?.headers);
    const isSingleObject =
      headers.get('accept')?.includes('application/vnd.pgrst.object+json') ??
      false;

    if (url.pathname.endsWith('/auth/v1/user')) {
      const auth = headers.get('authorization') ?? '';
      if (auth.startsWith('Bearer wave133-token-')) {
        const token = auth.slice('Bearer '.length);
        return jsonResponse(200, {
          id: userIdForToken(token),
          email: 'wave133@rate.test',
          aud: 'authenticated',
          role: 'authenticated',
          email_confirmed_at: '2025-01-01T00:00:00Z',
          created_at: '2025-01-01T00:00:00Z',
          is_anonymous: false,
        });
      }
      return jsonResponse(401, { message: 'invalid jwt' });
    }

    if (url.pathname.includes('/rest/v1/rpc/')) {
      const rpcName = url.pathname.split('/rest/v1/rpc/')[1] ?? '';
      seenRpcNames.push(rpcName);
      if (rpcName === 'delete_community_review') {
        return jsonResponse(200, {
          id: REVIEW_ID,
          master_product_id: '99999999-8888-4777-8666-517300000000',
          item_id: null,
        });
      }
      return jsonResponse(
        200,
        makeMutationRecord('99999999-8888-4777-8666-517300000000')
      );
    }

    if (url.pathname.endsWith('/rest/v1/categories')) {
      const rows = [{ id: PHONES_CATEGORY_ID, slug: 'smartphones' }];
      return jsonResponse(200, isSingleObject ? rows[0] : rows);
    }

    if (url.pathname.endsWith('/rest/v1/master_products')) {
      const idFilter = url.searchParams.get('id') ?? '';
      const masterId = idFilter.startsWith('eq.') ? idFilter.slice(3) : '';
      if (
        categoryFetchOverride &&
        url.searchParams.get('status') === 'eq.published'
      ) {
        return categoryFetchOverride(masterId, isSingleObject);
      }
      const row = {
        id: masterId,
        slug: `product-${masterId.slice(-8)}`,
        category_id: PHONES_CATEGORY_ID,
        status: 'published',
      };
      return jsonResponse(200, isSingleObject ? row : [row]);
    }

    return jsonResponse(200, isSingleObject ? null : []);
  }) as typeof fetch;
}

function installSchemaStub(): void {
  SupabaseClient.prototype.schema = function patchedSchema(
    this: SupabaseClient,
    schemaName: string
  ) {
    const realClient = originalSchema.call(this, schemaName);
    const wrapper = Object.create(realClient) as typeof realClient;
    wrapper.rpc = ((rpcName: string, args: unknown) => {
      if (directRpcOverride) {
        const override = directRpcOverride;
        seenRpcNames.push(rpcName);
        return Promise.resolve().then(() => override(rpcName, args));
      }
      return realClient.rpc(rpcName as never, args as never);
    }) as typeof realClient.rpc;
    return wrapper;
  } as typeof SupabaseClient.prototype.schema;
}

function makePatchRequest(body: unknown): NextRequest {
  return new NextRequest(`https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${nextToken()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function makeDeleteRequest(): NextRequest {
  return new NextRequest(`https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${nextToken()}`,
    },
  });
}

function routeContext(): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id: REVIEW_ID }) };
}

async function assertServiceUnavailable(
  res: Response,
  label: string
): Promise<void> {
  assert.equal(
    res.status,
    503,
    `${label}: expected HTTP 503 SERVICE_UNAVAILABLE, got ${res.status}`
  );
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: must include Cache-Control: private, no-store`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: must include REVIEW_ITEM_CORS_HEADERS`
  );
  assert.equal(
    res.headers.get('access-control-allow-methods'),
    'PATCH, DELETE, OPTIONS',
    `${label}: must include PATCH, DELETE, OPTIONS CORS methods`
  );
  const body = (await res.json()) as {
    ok?: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(body.ok, false, `${label}: ok must be false`);
  assert.equal(
    body.code,
    'SERVICE_UNAVAILABLE',
    `${label}: code must be SERVICE_UNAVAILABLE`
  );
  assert.equal(
    body.error,
    EXPECTED_OUTAGE_ERROR,
    `${label}: error message must match edit service unavailable copy`
  );
  assert.equal(
    seenRpcNames.length,
    0,
    `${label}: must never call edit_community_review RPC on lookup failure`
  );
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void>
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

async function withIsolatedCategoryLookup(
  lookupImpl: (masterProductId: string) => unknown,
  fn: (
    route: typeof import('@/app/api/v1/rate/reviews/[id]/route')
  ) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../reviews/[id]/route');
  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function (
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === '@/server/rate') {
      return {
        getCachedPublishedMasterProductCategory: (masterProductId: string) =>
          lookupImpl(masterProductId),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../reviews/[id]/route') as typeof import('@/app/api/v1/rate/reviews/[id]/route');
    await fn(isolatedRoute);
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    }
  }
}

describe('PATCH /api/v1/rate/reviews/[id] category lookup outage guards (DOS/Rate#5173)', () => {
  let reviewItemRoute: typeof import('@/app/api/v1/rate/reviews/[id]/route');

  beforeEach(async () => {
    categoryFetchOverride = null;
    directRpcOverride = null;
    seenRpcNames = [];
    installFetchStub();
    installSchemaStub();
    reviewItemRoute = await import('@/app/api/v1/rate/reviews/[id]/route');
  });

  afterEach(() => {
    categoryFetchOverride = null;
    directRpcOverride = null;
    globalThis.fetch = originalFetch;
    SupabaseClient.prototype.schema = originalSchema;
    console.error = originalConsoleError;
  });

  it('preserves the exact Next.js 16 route export surface', () => {
    assert.deepEqual(Object.keys(reviewItemRoute).sort(), [
      'DELETE',
      'OPTIONS',
      'PATCH',
    ]);
  });

  it('returns 503 SERVICE_UNAVAILABLE on RateDataUnavailableError and transport failures through real category cache lookup', async () => {
    // 1. PostgREST 503 outage -> RateDataUnavailableError -> 503 SERVICE_UNAVAILABLE
    {
      const masterId = nextMasterId();
      const capturedLogs: string[] = [];
      console.error = (...args: unknown[]) => {
        capturedLogs.push(args.map((a) => String(a)).join(' '));
      };
      categoryFetchOverride = () =>
        jsonResponse(503, { code: 'PGRST002', message: 'schema cache outage' });
      seenRpcNames = [];
      const res = await reviewItemRoute.PATCH(
        makePatchRequest(makeValidV2PatchBody(masterId)),
        routeContext()
      );
      console.error = originalConsoleError;

      await assertServiceUnavailable(res, 'PostgREST 503 outage');
      const parsedLog = capturedLogs
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.scope === 'api.reviews.item');
      assert.ok(parsedLog, 'must emit structured api.reviews.item error log');
      assert.equal(
        parsedLog.isRateDataUnavailable,
        true,
        'RateDataUnavailableError outage must log isRateDataUnavailable: true'
      );
      assert.ok(parsedLog.error, 'log must include serialized error');
    }

    // 2. Network / transport rejection -> 503 SERVICE_UNAVAILABLE
    {
      const masterId = nextMasterId();
      categoryFetchOverride = () =>
        Promise.reject(new TypeError('fetch failed: ECONNRESET'));
      seenRpcNames = [];
      const res = await reviewItemRoute.PATCH(
        makePatchRequest(makeValidV2PatchBody(masterId)),
        routeContext()
      );
      await assertServiceUnavailable(res, 'transport error');
    }
  });

  it('returns 503 SERVICE_UNAVAILABLE on direct RateDataUnavailableError, generic throws, and every malformed resolved lookup envelope', async () => {
    let nextLookupOutcome: () => unknown = () => ({
      published: true,
      category: 'smartphones',
    });

    await withIsolatedCategoryLookup(
      () => nextLookupOutcome(),
      async (isolatedRoute) => {
        // Direct RateDataUnavailableError rejection logs isRateDataUnavailable: true
        {
          const capturedLogs: string[] = [];
          console.error = (...args: unknown[]) => {
            capturedLogs.push(args.map((a) => String(a)).join(' '));
          };
          nextLookupOutcome = () =>
            Promise.reject(
              new RateDataUnavailableError('master_products', {
                message: 'PGRST002: schema cache unavailable',
              })
            );
          seenRpcNames = [];
          const res = await isolatedRoute.PATCH(
            makePatchRequest(makeValidV2PatchBody(nextMasterId())),
            routeContext()
          );
          console.error = originalConsoleError;
          await assertServiceUnavailable(
            res,
            'direct RateDataUnavailableError'
          );
          const parsedLog = capturedLogs
            .map((line) => {
              try {
                return JSON.parse(line) as Record<string, unknown>;
              } catch {
                return null;
              }
            })
            .find((entry) => entry?.scope === 'api.reviews.item');
          assert.ok(parsedLog);
          assert.equal(parsedLog.isRateDataUnavailable, true);
          assert.ok(parsedLog.error);
        }

        // Generic transport error rejection logs isRateDataUnavailable: false
        {
          const capturedLogs: string[] = [];
          console.error = (...args: unknown[]) => {
            capturedLogs.push(args.map((a) => String(a)).join(' '));
          };
          nextLookupOutcome = () =>
            Promise.reject(new Error('socket hang up during lookup'));
          seenRpcNames = [];
          const res = await isolatedRoute.PATCH(
            makePatchRequest(makeValidV2PatchBody(nextMasterId())),
            routeContext()
          );
          console.error = originalConsoleError;
          await assertServiceUnavailable(res, 'generic rejected Error');
          const parsedLog = capturedLogs
            .map((line) => {
              try {
                return JSON.parse(line) as Record<string, unknown>;
              } catch {
                return null;
              }
            })
            .find((entry) => entry?.scope === 'api.reviews.item');
          assert.ok(parsedLog);
          assert.equal(parsedLog.isRateDataUnavailable, false);
          assert.ok(parsedLog.error);
        }

        const malformedCases: ReadonlyArray<[string, () => unknown]> = [
          [
            'synchronous throw',
            () => {
              throw new Error('sync category lookup boom');
            },
          ],
          ['null envelope', () => Promise.resolve(null)],
          ['undefined envelope', () => Promise.resolve(undefined)],
          ['string primitive', () => Promise.resolve('smartphones')],
          ['number primitive', () => Promise.resolve(42)],
          ['boolean primitive', () => Promise.resolve(true)],
          ['array envelope', () => Promise.resolve([])],
          ['Date instance', () => Promise.resolve(new Date())],
          [
            'non-plain prototype chain',
            () =>
              Promise.resolve(
                Object.create({ published: true, category: 'smartphones' })
              ),
          ],
          ['empty object missing published', () => Promise.resolve({})],
          [
            'non-boolean string published',
            () =>
              Promise.resolve({ published: 'yes', category: 'smartphones' }),
          ],
          [
            'non-boolean numeric published',
            () => Promise.resolve({ published: 1, category: 'smartphones' }),
          ],
          [
            'null published',
            () => Promise.resolve({ published: null, category: null }),
          ],
          [
            'numeric category with published true',
            () => Promise.resolve({ published: true, category: 123 }),
          ],
          [
            'numeric category with published false (must be 503, not 404)',
            () => Promise.resolve({ published: false, category: 123 }),
          ],
          [
            'object category',
            () => Promise.resolve({ published: true, category: {} }),
          ],
          [
            'array category',
            () =>
              Promise.resolve({ published: true, category: ['smartphones'] }),
          ],
          [
            'boolean category',
            () => Promise.resolve({ published: true, category: false }),
          ],
          [
            'throwing published getter',
            () => {
              const obj: Record<string, unknown> = { category: 'smartphones' };
              Object.defineProperty(obj, 'published', {
                enumerable: true,
                configurable: true,
                get() {
                  throw new Error('published getter exploded');
                },
              });
              return Promise.resolve(obj);
            },
          ],
          [
            'throwing category getter when published true',
            () => {
              const obj: Record<string, unknown> = { published: true };
              Object.defineProperty(obj, 'category', {
                enumerable: true,
                configurable: true,
                get() {
                  throw new Error('category getter exploded');
                },
              });
              return Promise.resolve(obj);
            },
          ],
          [
            'throwing category getter when published false (must be 503, not 404)',
            () => {
              const obj: Record<string, unknown> = { published: false };
              Object.defineProperty(obj, 'category', {
                enumerable: true,
                configurable: true,
                get() {
                  throw new Error('category getter exploded on unpublished');
                },
              });
              return Promise.resolve(obj);
            },
          ],
          [
            'revoked Proxy',
            () => {
              const { proxy, revoke } = Proxy.revocable(
                { published: true, category: 'smartphones' },
                {}
              );
              revoke();
              return Promise.resolve(proxy);
            },
          ],
          [
            'Proxy with throwing ownKeys trap',
            () =>
              Promise.resolve(
                new Proxy(
                  { published: true, category: 'smartphones' },
                  {
                    ownKeys() {
                      throw new Error('ownKeys trap exploded');
                    },
                  }
                )
              ),
          ],
          [
            'Proxy with throwing getOwnPropertyDescriptor trap',
            () =>
              Promise.resolve(
                new Proxy(
                  { published: true, category: 'smartphones' },
                  {
                    getOwnPropertyDescriptor() {
                      throw new Error('descriptor trap exploded');
                    },
                  }
                )
              ),
          ],
        ];

        for (const [label, factory] of malformedCases) {
          nextLookupOutcome = factory;
          seenRpcNames = [];
          const res = await isolatedRoute.PATCH(
            makePatchRequest(makeValidV2PatchBody(nextMasterId())),
            routeContext()
          );
          await assertServiceUnavailable(res, `malformed lookup: ${label}`);
        }

        // Polluted Object.prototype must not forge own published/category fields
        await withPollutedObjectPrototype(
          { published: true, category: 'smartphones' },
          async () => {
            nextLookupOutcome = () => Promise.resolve({});
            seenRpcNames = [];
            const res = await isolatedRoute.PATCH(
              makePatchRequest(makeValidV2PatchBody(nextMasterId())),
              routeContext()
            );
            await assertServiceUnavailable(
              res,
              'empty object under polluted Object.prototype'
            );
          }
        );

        // Genuine { published: false, category: null } (and null-prototype equivalent) -> 404 NOT_FOUND
        for (const [label, value] of [
          ['plain unpublished', { published: false, category: null }],
          [
            'null-prototype unpublished',
            Object.assign(Object.create(null) as Record<string, unknown>, {
              published: false,
              category: null,
            }),
          ],
        ] as const) {
          nextLookupOutcome = () => Promise.resolve(value);
          seenRpcNames = [];
          const res = await isolatedRoute.PATCH(
            makePatchRequest(makeValidV2PatchBody(nextMasterId())),
            routeContext()
          );
          assert.equal(res.status, 404, `${label}: expected HTTP 404`);
          assert.equal(res.headers.get('cache-control'), 'private, no-store');
          const body = (await res.json()) as { ok?: boolean; code?: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'NOT_FOUND');
          assert.equal(seenRpcNames.length, 0);
        }

        // Valid { published: true, category: null | undefined | omitted } skips criteria check and calls RPC
        for (const [label, value] of [
          ['null category', { published: true, category: null }],
          ['undefined category', { published: true, category: undefined }],
          ['omitted category', { published: true }],
        ] as const) {
          await withPollutedObjectPrototype({ category: 123 }, async () => {
            const masterId = nextMasterId();
            nextLookupOutcome = () => Promise.resolve(value);
            directRpcOverride = () => ({
              data: makeMutationRecord(masterId),
              error: null,
              status: 200,
            });
            seenRpcNames = [];
            const res = await isolatedRoute.PATCH(
              makePatchRequest(makeValidV2PatchBody(masterId)),
              routeContext()
            );
            assert.equal(res.status, 200, `${label}: expected HTTP 200`);
            assert.deepEqual(seenRpcNames, ['edit_community_review']);
          });
        }

        // Valid { published: true, category: 'smartphones' } validates v2 fields and runs RPC
        {
          const masterId = nextMasterId();
          nextLookupOutcome = () =>
            Promise.resolve({ published: true, category: 'smartphones' });
          directRpcOverride = () => ({
            data: makeMutationRecord(masterId),
            error: null,
            status: 200,
          });
          seenRpcNames = [];
          const invalidRes = await isolatedRoute.PATCH(
            makePatchRequest(makeInvalidV2PatchBody(masterId)),
            routeContext()
          );
          assert.equal(invalidRes.status, 400);
          assert.equal(
            invalidRes.headers.get('cache-control'),
            'private, no-store'
          );
          assert.equal(
            ((await invalidRes.json()) as { code?: string }).code,
            'INVALID_REVIEW'
          );
          assert.equal(seenRpcNames.length, 0);

          seenRpcNames = [];
          const validRes = await isolatedRoute.PATCH(
            makePatchRequest(makeValidV2PatchBody(masterId)),
            routeContext()
          );
          assert.equal(validRes.status, 200);
          assert.deepEqual(seenRpcNames, ['edit_community_review']);
        }
      }
    );
  });

  it('preserves 404 NOT_FOUND, 400 INVALID_REVIEW, valid v1/v2 edits, and DELETE through real lookup path', async () => {
    // 1. Genuine unpublished product -> 404 NOT_FOUND, zero RPC calls
    {
      const masterId = nextMasterId();
      categoryFetchOverride = () => jsonResponse(200, null);
      seenRpcNames = [];
      const res = await reviewItemRoute.PATCH(
        makePatchRequest(makeValidV2PatchBody(masterId)),
        routeContext()
      );
      assert.equal(res.status, 404);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok?: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'NOT_FOUND');
      assert.equal(seenRpcNames.length, 0);
    }

    // 2. Published smartphones product with invalid v2 criteria -> 400 INVALID_REVIEW
    {
      const masterId = nextMasterId();
      categoryFetchOverride = null;
      seenRpcNames = [];
      const res = await reviewItemRoute.PATCH(
        makePatchRequest(makeInvalidV2PatchBody(masterId)),
        routeContext()
      );
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as {
        ok?: boolean;
        code?: string;
        fieldErrors?: unknown[];
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_REVIEW');
      assert.ok(Array.isArray(body.fieldErrors) && body.fieldErrors.length > 0);
      assert.equal(seenRpcNames.length, 0);
    }

    // 3. Published smartphones product with valid v2 body -> 200 and edit_community_review RPC
    {
      const masterId = nextMasterId();
      categoryFetchOverride = null;
      directRpcOverride = () => ({
        data: makeMutationRecord(masterId),
        error: null,
        status: 200,
      });
      seenRpcNames = [];
      const res = await reviewItemRoute.PATCH(
        makePatchRequest(makeValidV2PatchBody(masterId)),
        routeContext()
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(seenRpcNames, ['edit_community_review']);
    }

    // 4. V2 edit without masterProductId skips category lookup even during catalog outage
    {
      categoryFetchOverride = () =>
        jsonResponse(503, {
          code: 'PGRST002',
          message: 'should not be called',
        });
      directRpcOverride = () => ({
        data: makeMutationRecord('99999999-8888-4777-8666-517300000000'),
        error: null,
        status: 200,
      });
      seenRpcNames = [];
      const res = await reviewItemRoute.PATCH(
        makePatchRequest(makeValidV2PatchBody()),
        routeContext()
      );
      assert.equal(res.status, 200);
      assert.deepEqual(seenRpcNames, ['edit_community_review']);
    }

    // 5. V1 edit with masterProductId skips category lookup even during catalog outage
    {
      const masterId = nextMasterId();
      categoryFetchOverride = () =>
        jsonResponse(503, {
          code: 'PGRST002',
          message: 'should not be called',
        });
      directRpcOverride = () => ({
        data: makeMutationRecord(masterId),
        error: null,
        status: 200,
      });
      seenRpcNames = [];
      const res = await reviewItemRoute.PATCH(
        makePatchRequest(makeValidV1PatchBody(masterId)),
        routeContext()
      );
      assert.equal(res.status, 200);
      assert.deepEqual(seenRpcNames, ['edit_community_review']);
    }

    // 6. DELETE route preserves normal behavior
    {
      const masterId = nextMasterId();
      directRpcOverride = () => ({
        data: { id: REVIEW_ID, master_product_id: masterId, item_id: null },
        error: null,
        status: 200,
      });
      seenRpcNames = [];
      const res = await reviewItemRoute.DELETE(
        makeDeleteRequest(),
        routeContext()
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(seenRpcNames, ['delete_community_review']);
    }
  });
});
