import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  PLACE_PHOTO_MODERATION_REASON_MAX,
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import * as adminPlacePhotosRoute from '../admin/place-photos/route';

const { GET, OPTIONS, PATCH } = adminPlacePhotosRoute;

const ADMIN_SECRET = 'test-admin-place-photos-wave162-secret-5556';
const PLACE_ID = '11111111-1111-4111-8111-111111115556';
const PHOTO_ID = '22222222-2222-4222-8222-222222225556';
const USER_ID = '33333333-3333-4333-8333-333333335556';
const FIXED_ISO = '2026-12-27T05:00:00.000Z';
const DISALLOWED_ORIGIN = 'https://evil.example';
const ALLOWED_ORIGIN = 'https://rate.vn';
const STORAGE_REMOVE_TIMEOUT_MS = 5_000;

interface CapturedQuery {
  readonly table: string;
  readonly op: 'select' | 'update' | 'delete';
  readonly eqFilters: ReadonlyMap<string, unknown>;
  readonly gtFilters: ReadonlyMap<string, unknown>;
  readonly orExprs: readonly string[];
  readonly limitValue: number | null;
  readonly updatePayload: Record<string, unknown> | null;
}

function makeHealthyPhotoRow(
  overrides?: Partial<Record<string, unknown>>
): Record<string, unknown> {
  return {
    id: PHOTO_ID,
    place_id: PLACE_ID,
    uploader_id: USER_ID,
    uploader_display_name: 'Wave 162 Tester',
    source: 'review',
    review_id: null,
    storage_path: `${PLACE_ID}/${PHOTO_ID}.webp`,
    thumb_storage_path: `${PLACE_ID}/${PHOTO_ID}_thumb.webp`,
    width: 1200,
    height: 800,
    status: 'pending',
    is_primary: false,
    moderation_reason: null,
    report_count: 1,
    created_at: FIXED_ISO,
    ...overrides,
  };
}

function createCapturingAdminClient(
  handler: (query: CapturedQuery) => unknown | Promise<unknown>,
  options?: {
    readonly captured?: CapturedQuery[];
    readonly storage?: unknown;
    readonly removed?: string[][];
  }
): PlacePhotosAdminClient {
  const captured = options?.captured ?? [];
  const removed = options?.removed ?? [];

  const defaultStorage = {
    from() {
      return {
        async remove(paths: string[]) {
          removed.push([...paths]);
          return { data: paths.map((name) => ({ name })), error: null };
        },
      };
    },
  };

  const client: Record<string, unknown> = {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'update' | 'delete' = 'select';
          const eqFilters = new Map<string, unknown>();
          const gtFilters = new Map<string, unknown>();
          const orExprs: string[] = [];
          let limitValue: number | null = null;
          let updatePayload: Record<string, unknown> | null = null;

          const run = () => {
            const snapshot: CapturedQuery = {
              table,
              op,
              eqFilters: new Map(eqFilters),
              gtFilters: new Map(gtFilters),
              orExprs: [...orExprs],
              limitValue,
              updatePayload,
            };
            captured.push(snapshot);
            try {
              return Promise.resolve(handler(snapshot));
            } catch (err) {
              return Promise.reject(err);
            }
          };

          const builder: Record<string, unknown> = {
            select: () => builder,
            update: (payload: Record<string, unknown>) => {
              op = 'update';
              updatePayload = payload;
              return builder;
            },
            delete: () => {
              op = 'delete';
              return builder;
            },
            eq: (col: string, val: unknown) => {
              eqFilters.set(col, val);
              return builder;
            },
            gt: (col: string, val: unknown) => {
              gtFilters.set(col, val);
              return builder;
            },
            in: () => builder,
            or: (expr: string) => {
              orExprs.push(expr);
              return builder;
            },
            order: () => builder,
            limit: (n: number) => {
              limitValue = n;
              return builder;
            },
            single: () => run(),
            maybeSingle: () => run(),
            then: (
              onFulfilled?: (val: unknown) => unknown,
              onRejected?: (err: unknown) => unknown
            ) => run().then(onFulfilled, onRejected),
          };

          return builder;
        },
      };
    },
    storage: options && 'storage' in options ? options.storage : defaultStorage,
  };

  return client as unknown as PlacePhotosAdminClient;
}

function assertSecurityHeaders(res: Response, label: string): void {
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
}

function makeAuthorizedGet(
  url = 'https://rate.vn/api/v1/rate/admin/place-photos',
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest(url, {
    method: 'GET',
    headers: {
      'X-Rate-Moderation-Secret': ADMIN_SECRET,
      ...extraHeaders,
    },
  });
}

function makeAuthorizedPatch(
  body: unknown,
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
    method: 'PATCH',
    headers: {
      'X-Rate-Moderation-Secret': ADMIN_SECRET,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

interface PlacePhotosServiceStubs {
  batchLookupPlaceSummaries?: (...args: unknown[]) => unknown;
  buildPlacePhotosResponseHeaders?: (...args: unknown[]) => unknown;
  sanitizePlacePhotoText?: (...args: unknown[]) => unknown;
  validatePlacePhotoPostgrestEnvelope?: (...args: unknown[]) => unknown;
}

async function withStubbedPlacePhotosModule(
  stubs: PlacePhotosServiceStubs,
  fn: (route: typeof adminPlacePhotosRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../admin/place-photos/route');
  const realPlacePhotos = require('@/server/rate/place-photos') as Record<
    string,
    unknown
  >;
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
  ) {
    if (req === '@/server/rate/place-photos') {
      return {
        ...realPlacePhotos,
        ...stubs,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../admin/place-photos/route') as typeof adminPlacePhotosRoute;
    await fn(isolatedRoute);
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    }
  }
}

describe('Wave 162: admin/place-photos route hardening (DOS/Rate#5556)', () => {
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;
  const prevRevSecret = process.env.RATE_REVALIDATE_SECRET;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL =
      'https://gulptwduchsjcsbndmua.supabase.co';
    process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
    resetPlacePhotosTestOverrides();
    resetPlacePhotoRateLimitersForTests();
  });

  afterEach(() => {
    resetPlacePhotosTestOverrides();
    resetPlacePhotoRateLimitersForTests();
    if (prevSupabaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
    }
    if (prevModSecret === undefined) {
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
    } else {
      process.env.RATE_MODERATION_ADMIN_SECRET = prevModSecret;
    }
    if (prevRevSecret === undefined) {
      delete process.env.RATE_REVALIDATE_SECRET;
    } else {
      process.env.RATE_REVALIDATE_SECRET = prevRevSecret;
    }
  });

  it('exports strictly GET, OPTIONS, and PATCH', () => {
    assert.deepEqual(Object.keys(adminPlacePhotosRoute).sort(), [
      'GET',
      'OPTIONS',
      'PATCH',
    ]);
  });

  describe('1. CORS Origin allowlist, security headers, and guarded error logging', () => {
    it('rejects disallowed Origin on OPTIONS, GET, and PATCH with 403 ORIGIN_NOT_ALLOWED before auth checks', async () => {
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
      delete process.env.RATE_REVALIDATE_SECRET;

      const disallowedOrigins = [
        DISALLOWED_ORIGIN,
        'https://rate.vn.evil.example',
        'null',
      ];

      for (const badOrigin of disallowedOrigins) {
        const optRes = await OPTIONS(
          new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
            method: 'OPTIONS',
            headers: { Origin: badOrigin },
          })
        );
        assert.equal(optRes.status, 403);
        assertSecurityHeaders(optRes, `OPTIONS bad origin ${badOrigin}`);
        assert.equal(optRes.headers.get('access-control-allow-origin'), null);
        assert.equal(
          ((await optRes.json()) as { code: string }).code,
          'ORIGIN_NOT_ALLOWED'
        );

        const getRes = await GET(
          new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
            method: 'GET',
            headers: {
              Origin: badOrigin,
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
            },
          })
        );
        assert.equal(getRes.status, 403);
        assertSecurityHeaders(getRes, `GET bad origin ${badOrigin}`);
        assert.equal(getRes.headers.get('access-control-allow-origin'), null);
        assert.equal(
          ((await getRes.json()) as { code: string }).code,
          'ORIGIN_NOT_ALLOWED'
        );

        const patchRes = await PATCH(
          new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
            method: 'PATCH',
            headers: {
              Origin: badOrigin,
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ photo_id: PHOTO_ID, action: 'approve' }),
          })
        );
        assert.equal(patchRes.status, 403);
        assertSecurityHeaders(patchRes, `PATCH bad origin ${badOrigin}`);
        assert.equal(patchRes.headers.get('access-control-allow-origin'), null);
        assert.equal(
          ((await patchRes.json()) as { code: string }).code,
          'ORIGIN_NOT_ALLOWED'
        );
      }
    });

    it('allows permitted Origin with CORS + private no-store + nosniff on OPTIONS, GET, and PATCH', async () => {
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'place_photos' && q.op === 'select') {
            return { data: [makeHealthyPhotoRow()], error: null, status: 200 };
          }
          if (q.table === 'master_products') {
            return {
              data: [{ id: PLACE_ID, name: 'Pho Ha Noi', slug: 'pho-ha-noi' }],
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const optRes = await OPTIONS(
        new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
          method: 'OPTIONS',
          headers: { Origin: ALLOWED_ORIGIN },
        })
      );
      assert.equal(optRes.status, 204);
      assertSecurityHeaders(optRes, 'OPTIONS allowed origin');
      assert.equal(
        optRes.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );

      const getRes = await GET(
        makeAuthorizedGet('https://rate.vn/api/v1/rate/admin/place-photos', {
          Origin: ALLOWED_ORIGIN,
        })
      );
      assert.equal(getRes.status, 200);
      assertSecurityHeaders(getRes, 'GET allowed origin');
      assert.equal(
        getRes.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );

      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'place_photos' && q.op === 'select') {
            return { data: makeHealthyPhotoRow(), error: null, status: 200 };
          }
          if (q.table === 'place_photos' && q.op === 'update') {
            return {
              data: makeHealthyPhotoRow({ status: 'approved' }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const patchRes = await PATCH(
        makeAuthorizedPatch(
          { photo_id: PHOTO_ID, action: 'approve' },
          { Origin: ALLOWED_ORIGIN }
        )
      );
      assert.equal(patchRes.status, 200);
      assertSecurityHeaders(patchRes, 'PATCH allowed origin');
      assert.equal(
        patchRes.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );
    });

    it('sanitizes Cache-Control / nosniff headers, handles immutable headers in ensurePrivateNoStore, and survives adversarial logger throws', async () => {
      // 1a. Case-variant Cache-Control / X-Content-Type-Options and control-char values are sanitized while valid CORS headers stay intact
      setPlacePhotosTestOverrides({ adminClient: null });
      await withStubbedPlacePhotosModule(
        {
          buildPlacePhotosResponseHeaders: () => ({
            origin: ALLOWED_ORIGIN,
            originAllowed: true,
            headers: {
              'cache-control': 'public, max-age=86400',
              'CACHE-CONTROL': 'public, s-maxage=9999',
              'x-content-type-options': 'invalid',
              'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
              'X-Bad-Control': 'bad\r\nheader',
            },
          }),
        },
        async (route) => {
          const res = await route.GET(
            makeAuthorizedGet(
              'https://rate.vn/api/v1/rate/admin/place-photos',
              { Origin: ALLOWED_ORIGIN }
            )
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'sanitized header builder');
          assert.equal(res.headers.get('vary'), 'Origin');
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            ALLOWED_ORIGIN
          );
          assert.equal(res.headers.get('x-bad-control'), null);
        }
      );

      // 1b. Prototype-polluted header object from builder is rejected fail-closed with safe fallback headers
      await withStubbedPlacePhotosModule(
        {
          buildPlacePhotosResponseHeaders: () => ({
            origin: ALLOWED_ORIGIN,
            originAllowed: true,
            headers: {
              'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
              constructor: 'evil',
            },
          }),
        },
        async (route) => {
          const res = await route.GET(
            makeAuthorizedGet(
              'https://rate.vn/api/v1/rate/admin/place-photos',
              { Origin: ALLOWED_ORIGIN }
            )
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'polluted header builder fallback');
          assert.equal(res.headers.get('vary'), 'Origin');
          assert.equal(res.headers.get('constructor'), null);
          assert.equal(res.headers.get('access-control-allow-origin'), null);
        }
      );

      // 2. Immutable headers clone path in ensurePrivateNoStore
      const origSet = Headers.prototype.set;
      let threwOnce = false;
      Headers.prototype.set = function patchedSet(name: string, value: string) {
        if (!threwOnce && name.toLowerCase() === 'cache-control') {
          threwOnce = true;
          throw new TypeError('Headers are immutable');
        }
        return origSet.call(this, name, value);
      };
      try {
        const res = await OPTIONS(
          new NextRequest('https://rate.vn/api/v1/rate/admin/place-photos', {
            method: 'OPTIONS',
            headers: { Origin: ALLOWED_ORIGIN },
          })
        );
        assert.equal(threwOnce, true);
        assert.equal(res.status, 204);
        assertSecurityHeaders(res, 'OPTIONS immutable headers clone');
      } finally {
        Headers.prototype.set = origSet;
      }

      // 3. Adversarial thrown revoked Proxy + throwing console.error in catch blocks
      const origConsoleError = console.error;
      console.error = () => {
        throw new Error('logger sink failed');
      };
      try {
        const { proxy: revokedErr, revoke } = Proxy.revocable(
          new Error('sensitive-db-secret-5556'),
          {}
        );
        revoke();

        const throwingReq = {
          method: 'GET',
          url: 'https://rate.vn/api/v1/rate/admin/place-photos',
          headers: {
            get() {
              throw revokedErr;
            },
          },
        } as unknown as NextRequest;

        const errRes = await GET(throwingReq);
        assert.equal(errRes.status, 500);
        assertSecurityHeaders(errRes, 'GET adversarial throw 500');
        assert.equal(errRes.headers.get('vary'), 'Origin');
        const bodyText = await errRes.text();
        assert.ok(!bodyText.includes('sensitive-db-secret-5556'));
        assert.equal(
          (JSON.parse(bodyText) as { code: string }).code,
          'INTERNAL_ERROR'
        );

        // PATCH DB rejection with broken console.error still returns sanitized 500 with CORS
        setPlacePhotosTestOverrides({
          adminClient: createCapturingAdminClient(() => {
            throw revokedErr;
          }),
        });
        const patchErrRes = await PATCH(
          makeAuthorizedPatch(
            { photo_id: PHOTO_ID, action: 'approve' },
            { Origin: ALLOWED_ORIGIN }
          )
        );
        assert.equal(patchErrRes.status, 500);
        assertSecurityHeaders(patchErrRes, 'PATCH adversarial throw 500');
        assert.equal(
          patchErrRes.headers.get('access-control-allow-origin'),
          ALLOWED_ORIGIN
        );
        assert.equal(
          ((await patchErrRes.json()) as { code: string }).code,
          'INTERNAL_ERROR'
        );
      } finally {
        console.error = origConsoleError;
      }
    });
  });

  describe('2. Safe URL/query extraction, strict integer limit, and validated filter in GET', () => {
    it('supports standard Fetch Request without nextUrl and falls back cleanly when nextUrl throws or lacks searchParams', async () => {
      const captured: CapturedQuery[] = [];
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(
          () => ({ data: [], error: null, status: 200 }),
          { captured }
        ),
      });

      const stdRequest = new Request(
        'https://rate.vn/api/v1/rate/admin/place-photos?filter=reported&limit=17',
        {
          method: 'GET',
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      );
      assert.equal('nextUrl' in stdRequest, false);

      const stdRes = await GET(stdRequest as unknown as NextRequest);
      assert.equal(stdRes.status, 200);
      assertSecurityHeaders(stdRes, 'GET standard Request');
      assert.equal(captured[0]!.gtFilters.get('report_count'), 0);
      assert.equal(captured[0]!.limitValue, 17);

      const throwingNextUrlReq = {
        method: 'GET',
        url: 'https://rate.vn/api/v1/rate/admin/place-photos?filter=approved&limit=9',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        get nextUrl() {
          throw new Error('nextUrl exploded');
        },
      } as unknown as NextRequest;

      const fallbackRes = await GET(throwingNextUrlReq);
      assert.equal(fallbackRes.status, 200);
      assertSecurityHeaders(fallbackRes, 'GET throwing nextUrl fallback');
      assert.equal(captured[1]!.eqFilters.get('status'), 'approved');
      assert.equal(captured[1]!.limitValue, 9);

      const emptyNextUrlReq = {
        method: 'GET',
        url: 'https://rate.vn/api/v1/rate/admin/place-photos?filter=rejected&limit=11',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        nextUrl: {},
      } as unknown as NextRequest;

      const emptyNextRes = await GET(emptyNextUrlReq);
      assert.equal(emptyNextRes.status, 200);
      assert.equal(captured[2]!.eqFilters.get('status'), 'rejected');
      assert.equal(captured[2]!.limitValue, 11);
    });

    it('rejects overlong URLs, excessive query params (> 32), malformed URLs, and throwing searchParams entries with 400 INVALID_QUERY', async () => {
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [],
          error: null,
          status: 200,
        })),
      });

      const badQueryRequests: ReadonlyArray<readonly [string, NextRequest]> = [
        [
          'malformed URL',
          {
            method: 'GET',
            url: 'http://[::1',
            headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
          } as unknown as NextRequest,
        ],
        [
          'non-string url',
          {
            method: 'GET',
            url: 12345,
            headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
          } as unknown as NextRequest,
        ],
        [
          'overlong URL (> 2048 chars)',
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/place-photos?pad=${'a'.repeat(2_050)}`
          ),
        ],
        [
          'synthetic overlong searchParams',
          {
            method: 'GET',
            headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
            nextUrl: {
              searchParams: new URLSearchParams({ pad: 'z'.repeat(2_100) }),
            },
          } as unknown as NextRequest,
        ],
        [
          '33 query params (> 32)',
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/place-photos?${Array.from({ length: 33 }, (_, i) => `k${i}=1`).join('&')}`
          ),
        ],
        [
          'throwing searchParams.entries()',
          {
            method: 'GET',
            headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
            nextUrl: {
              searchParams: {
                entries() {
                  throw new Error('entries exploded');
                },
              },
            },
          } as unknown as NextRequest,
        ],
        [
          'control char in url',
          {
            method: 'GET',
            url: 'https://rate.vn/api/v1/rate/admin/place-photos?filter=pending\u0000',
            headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
          } as unknown as NextRequest,
        ],
      ];

      for (const [label, req] of badQueryRequests) {
        const res = await GET(req);
        assert.equal(res.status, 400, `${label}: expected 400`);
        assertSecurityHeaders(res, `GET ${label}`);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_QUERY',
          label
        );
      }

      // Exactly 32 query params is accepted
      const exact32 = Array.from({ length: 32 }, (_, i) => `k${i}=1`).join('&');
      const okRes = await GET(
        makeAuthorizedGet(
          `https://rate.vn/api/v1/rate/admin/place-photos?${exact32}`
        )
      );
      assert.equal(okRes.status, 200);
      assertSecurityHeaders(okRes, 'GET exact 32 params');
    });

    it('strictly parses integer limit (rejecting "10abc" and non-integers to default 50) and clamps [1, 100]', async () => {
      const cases: ReadonlyArray<readonly [string, number]> = [
        ['1', 1],
        ['25', 25],
        ['100', 100],
        ['0', 1],
        ['-5', 1],
        ['-999999', 1],
        ['101', 100],
        ['999999', 100],
        ['%2042%20', 42],
        ['10abc', 50],
        ['25xyz', 50],
        ['12.5', 50],
        ['1e2', 50],
        ['0x10', 50],
        ['%2B20', 50],
        ['NaN', 50],
        ['Infinity', 50],
        ['', 50],
        ['%20%20%20', 50],
        ['10%0A', 50],
        ['10%00', 50],
        ['9'.repeat(20), 50],
      ];

      for (const [rawLimit, expected] of cases) {
        const captured: CapturedQuery[] = [];
        setPlacePhotosTestOverrides({
          adminClient: createCapturingAdminClient(
            () => ({ data: [], error: null, status: 200 }),
            { captured }
          ),
        });

        const res = await GET(
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/place-photos?limit=${rawLimit}`
          )
        );
        assert.equal(res.status, 200, `limit=${rawLimit} must return 200`);
        assertSecurityHeaders(res, `GET limit=${rawLimit}`);
        assert.equal(
          captured[0]!.limitValue,
          expected,
          `limit=${rawLimit}: expected ${expected}, got ${captured[0]!.limitValue}`
        );
      }

      // Lone surrogate in limit via synthetic searchParams falls back to 50
      const capturedSurrogate: CapturedQuery[] = [];
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(
          () => ({ data: [], error: null, status: 200 }),
          { captured: capturedSurrogate }
        ),
      });
      const surrogateReq = {
        method: 'GET',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        nextUrl: {
          searchParams: {
            entries: () => [['limit', '15\uD800']][Symbol.iterator](),
          },
        },
      } as unknown as NextRequest;
      const surrogateRes = await GET(surrogateReq);
      assert.equal(surrogateRes.status, 200);
      assert.equal(capturedSurrogate[0]!.limitValue, 50);
    });

    it('validates and bounds GET filter parameter cleanly', async () => {
      const validFilters = [
        'queue',
        'pending',
        'reported',
        'approved',
        'rejected',
        '',
      ] as const;

      for (const filter of validFilters) {
        const captured: CapturedQuery[] = [];
        setPlacePhotosTestOverrides({
          adminClient: createCapturingAdminClient(
            () => ({ data: [], error: null, status: 200 }),
            { captured }
          ),
        });

        const res = await GET(
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/place-photos?filter=${filter}`
          )
        );
        assert.equal(res.status, 200, `filter=${filter} must return 200`);
        assertSecurityHeaders(res, `GET filter=${filter}`);
        assert.equal(captured.length, 1);
        if (
          filter === 'pending' ||
          filter === 'approved' ||
          filter === 'rejected'
        ) {
          assert.equal(captured[0]!.eqFilters.get('status'), filter);
        } else if (filter === 'reported') {
          assert.equal(captured[0]!.gtFilters.get('report_count'), 0);
        } else {
          assert.deepEqual(captured[0]!.orExprs, [
            'status.eq.pending,report_count.gt.0',
          ]);
        }
      }

      const invalidFilters = [
        'unknown',
        'PENDING',
        'all',
        'pending\n',
        'pending\u0000',
        'queue\uD800',
        '\uDC00pending',
        'a'.repeat(33),
      ];

      for (const badFilter of invalidFilters) {
        const req = {
          method: 'GET',
          headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
          nextUrl: {
            searchParams: {
              entries: () => [['filter', badFilter]][Symbol.iterator](),
            },
          },
        } as unknown as NextRequest;

        const res = await GET(req);
        assert.equal(
          res.status,
          400,
          `filter=${JSON.stringify(badFilter)} must return 400`
        );
        assertSecurityHeaders(
          res,
          `GET bad filter ${JSON.stringify(badFilter)}`
        );
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_FILTER'
        );
      }
    });
  });

  describe('3. Strict PATCH body guards, prototype-key rejection, and raw moderation_reason cap', () => {
    it('rejects prototype-polluted JSON, non-plain payloads, throwing getters, and write-only accessors with 400 INVALID_BODY', async () => {
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: makeHealthyPhotoRow(),
          error: null,
          status: 200,
        })),
      });

      const pollutedBodies = [
        `{"__proto__":{"polluted":true},"photo_id":"${PHOTO_ID}","action":"approve"}`,
        `{"constructor":{"prototype":{"polluted":true}},"photo_id":"${PHOTO_ID}","action":"approve"}`,
        `{"prototype":{"polluted":true},"photo_id":"${PHOTO_ID}","action":"approve"}`,
      ];

      for (const rawJson of pollutedBodies) {
        const res = await PATCH(makeAuthorizedPatch(rawJson));
        assert.equal(res.status, 400);
        assertSecurityHeaders(res, 'PATCH polluted JSON');
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      const origJsonParse = JSON.parse;
      const runWithParsedValue = async (value: unknown): Promise<Response> => {
        JSON.parse = (() => value) as typeof JSON.parse;
        try {
          return await PATCH(makeAuthorizedPatch('{}'));
        } finally {
          JSON.parse = origJsonParse;
        }
      };

      class CustomPayload {
        photo_id = PHOTO_ID;
        action = 'approve';
      }
      const { proxy: revokedProxy, revoke } = Proxy.revocable(
        { photo_id: PHOTO_ID, action: 'approve' },
        {}
      );
      revoke();

      for (const nonPlain of [
        null,
        'string',
        42,
        [],
        new Date(),
        new Map(),
        new CustomPayload(),
        Object.create({ photo_id: PHOTO_ID, action: 'approve' }),
        revokedProxy,
      ]) {
        const res = await runWithParsedValue(nonPlain);
        assert.equal(res.status, 400);
        assertSecurityHeaders(res, 'PATCH non-plain body');
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      for (const field of [
        'photo_id',
        'action',
        'moderation_reason',
      ] as const) {
        const hostile: Record<string, unknown> = {
          photo_id: PHOTO_ID,
          action: 'reject',
          moderation_reason: 'Off-topic',
        };
        Object.defineProperty(hostile, field, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`secret-getter-explosion-${field}`);
          },
        });
        const res = await runWithParsedValue(hostile);
        assert.equal(res.status, 400, `throwing ${field} getter must be 400`);
        assertSecurityHeaders(res, `PATCH throwing ${field}`);
        const text = await res.text();
        assert.ok(!text.includes('secret-getter-explosion'));
        assert.equal(
          (JSON.parse(text) as { code: string }).code,
          'INVALID_BODY'
        );
      }

      const writeOnlyObj: Record<string, unknown> = {
        photo_id: PHOTO_ID,
        action: 'reject',
      };
      Object.defineProperty(writeOnlyObj, 'moderation_reason', {
        enumerable: true,
        configurable: true,
        set() {
          // write-only
        },
      });
      const writeOnlyRes = await runWithParsedValue(writeOnlyObj);
      assert.equal(writeOnlyRes.status, 400);
      assertSecurityHeaders(writeOnlyRes, 'PATCH write-only accessor');
      assert.equal(
        ((await writeOnlyRes.json()) as { code: string }).code,
        'INVALID_BODY'
      );
    });

    it('ignores prototype-inherited fields, rejects invalid field types/chars, and caps raw moderation_reason before sanitizePlacePhotoText', async () => {
      const captured: CapturedQuery[] = [];
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(
          (q) => {
            if (q.op === 'select') {
              return { data: makeHealthyPhotoRow(), error: null, status: 200 };
            }
            return {
              data: makeHealthyPhotoRow({
                status: 'rejected',
                moderation_reason:
                  q.updatePayload?.moderation_reason ?? 'Rejected by moderator',
              }),
              error: null,
              status: 200,
            };
          },
          { captured }
        ),
      });

      // 1. Inherited moderation_reason on Object.prototype is ignored via Object.hasOwn
      const proto = Object.prototype as Record<string, unknown>;
      proto.moderation_reason = 'spoofed-from-proto';
      try {
        const res = await PATCH(
          makeAuthorizedPatch({ photo_id: PHOTO_ID, action: 'reject' })
        );
        assert.equal(res.status, 200);
        const upd = captured.find((q) => q.op === 'update');
        assert.ok(upd);
        assert.equal(
          upd.updatePayload?.moderation_reason,
          'Rejected by moderator'
        );
      } finally {
        delete proto.moderation_reason;
      }

      // 2. Rejects control chars, lone surrogates, and overlong photo_id / action
      const invalidFieldCases: ReadonlyArray<{
        readonly label: string;
        readonly body: Record<string, unknown>;
        readonly expectedCode: string;
      }> = [
        {
          label: 'photo_id with newline',
          body: { photo_id: `${PHOTO_ID}\n`, action: 'approve' },
          expectedCode: 'INVALID_PHOTO_ID',
        },
        {
          label: 'photo_id with lone surrogate',
          body: { photo_id: `${PHOTO_ID}\uD800`, action: 'approve' },
          expectedCode: 'INVALID_PHOTO_ID',
        },
        {
          label: 'overlong photo_id',
          body: { photo_id: `${' '.repeat(40)}${PHOTO_ID}`, action: 'approve' },
          expectedCode: 'INVALID_PHOTO_ID',
        },
        {
          label: 'action with control char',
          body: { photo_id: PHOTO_ID, action: 'approve\u0000' },
          expectedCode: 'INVALID_ACTION',
        },
        {
          label: 'action with lone surrogate',
          body: { photo_id: PHOTO_ID, action: 'reject\uDC00' },
          expectedCode: 'INVALID_ACTION',
        },
        {
          label: 'overlong action',
          body: { photo_id: PHOTO_ID, action: 'a'.repeat(33) },
          expectedCode: 'INVALID_ACTION',
        },
        {
          label: 'non-string moderation_reason number',
          body: {
            photo_id: PHOTO_ID,
            action: 'reject',
            moderation_reason: 123,
          },
          expectedCode: 'INVALID_MODERATION_REASON',
        },
        {
          label: 'non-string moderation_reason object',
          body: {
            photo_id: PHOTO_ID,
            action: 'reject',
            moderation_reason: { reason: 'bad' },
          },
          expectedCode: 'INVALID_MODERATION_REASON',
        },
        {
          label: 'non-string moderation_reason array',
          body: {
            photo_id: PHOTO_ID,
            action: 'reject',
            moderation_reason: ['bad'],
          },
          expectedCode: 'INVALID_MODERATION_REASON',
        },
      ];

      for (const tc of invalidFieldCases) {
        const res = await PATCH(makeAuthorizedPatch(tc.body));
        assert.equal(res.status, 400, `${tc.label}: expected 400`);
        assertSecurityHeaders(res, `PATCH ${tc.label}`);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          tc.expectedCode,
          tc.label
        );
      }

      // 3. Caps raw moderation_reason BEFORE sanitizePlacePhotoText is invoked and avoids splitting emoji pairs
      const seenRawLengths: number[] = [];
      const realPlacePhotos = require('@/server/rate/place-photos') as {
        sanitizePlacePhotoText: (v: string, maxLen: number) => string;
      };
      const origJsonParse = JSON.parse;
      const hugeRawReason = `${'x'.repeat(PLACE_PHOTO_MODERATION_REASON_MAX - 1)}🔥${'y'.repeat(50_000)}`;

      await withStubbedPlacePhotosModule(
        {
          sanitizePlacePhotoText: (raw: unknown, maxLen: unknown) => {
            if (typeof raw === 'string') {
              seenRawLengths.push(raw.length);
            }
            return realPlacePhotos.sanitizePlacePhotoText(
              String(raw),
              Number(maxLen)
            );
          },
        },
        async (route) => {
          captured.length = 0;
          JSON.parse = (() => ({
            photo_id: PHOTO_ID,
            action: 'reject',
            moderation_reason: hugeRawReason,
          })) as typeof JSON.parse;
          try {
            const res = await route.PATCH(makeAuthorizedPatch('{}'));
            assert.equal(res.status, 200);
            assertSecurityHeaders(res, 'PATCH capped raw moderation_reason');
          } finally {
            JSON.parse = origJsonParse;
          }
        }
      );

      assert.equal(seenRawLengths.length, 1);
      assert.ok(
        seenRawLengths[0]! <= PLACE_PHOTO_MODERATION_REASON_MAX * 4,
        `expected raw moderation_reason capped before sanitizePlacePhotoText, got ${seenRawLengths[0]}`
      );
      const cappedUpdate = captured.find((q) => q.op === 'update');
      const storedReason = String(
        cappedUpdate?.updatePayload?.moderation_reason
      );
      assert.ok(storedReason.length <= PLACE_PHOTO_MODERATION_REASON_MAX);
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          storedReason
        ),
        false,
        'truncated moderation_reason must not contain lone surrogate'
      );

      // 4. Control-char-only / null moderation_reason falls back to default on reject
      for (const emptyReason of [null, '   ', '\u0000\u0007\n\t', '\uD800']) {
        captured.length = 0;
        const res = await PATCH(
          makeAuthorizedPatch({
            photo_id: PHOTO_ID,
            action: 'reject',
            moderation_reason: emptyReason,
          })
        );
        assert.equal(res.status, 200);
        const upd = captured.find((q) => q.op === 'update');
        assert.equal(
          upd?.updatePayload?.moderation_reason,
          'Rejected by moderator'
        );
      }

      // 5. Oversized PATCH body (> 8192 bytes) returns 413 with nosniff + private no-store
      const oversizedRes = await PATCH(
        makeAuthorizedPatch(
          JSON.stringify({
            photo_id: PHOTO_ID,
            action: 'reject',
            moderation_reason: 'r'.repeat(9_000),
          })
        )
      );
      assert.equal(oversizedRes.status, 413);
      assertSecurityHeaders(oversizedRes, 'PATCH 413');
      assert.equal(
        ((await oversizedRes.json()) as { code: string }).code,
        'PAYLOAD_TOO_LARGE'
      );
    });
  });

  describe('4. Bounded queueEnvelope.data rows and hardened batchLookupPlaceSummaries Map/getter reads', () => {
    it('rejects oversized (> 500), sparse, non-plain, or unsafe-key queueEnvelope.data arrays with 503 QUERY_FAILED', async () => {
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [],
          error: null,
          status: 200,
        })),
      });

      const oversizedRows = Array.from({ length: 501 }, () =>
        makeHealthyPhotoRow()
      );
      const sparseRows = new Array(2);
      sparseRows[1] = makeHealthyPhotoRow();
      const throwingLengthProxy = new Proxy([] as unknown[], {
        get(target, prop, receiver) {
          if (prop === 'length') {
            throw new Error('length exploded');
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const ownConstructorRow = Object.defineProperty(
        makeHealthyPhotoRow(),
        'constructor',
        {
          value: 'evil',
          enumerable: true,
          configurable: true,
          writable: true,
        }
      );

      const hostileDataPayloads: ReadonlyArray<readonly [string, unknown]> = [
        ['oversized 501 rows', oversizedRows],
        ['sparse array', sparseRows],
        ['non-array object', { rows: [] }],
        ['non-plain Date row', [new Date()]],
        ['row with own constructor key', [ownConstructorRow]],
        ['throwing length proxy', throwingLengthProxy],
      ];

      for (const [label, hostileData] of hostileDataPayloads) {
        await withStubbedPlacePhotosModule(
          {
            validatePlacePhotoPostgrestEnvelope: () => ({
              ok: true,
              data: hostileData,
              count: null,
              status: 200,
            }),
          },
          async (route) => {
            const res = await route.GET(makeAuthorizedGet());
            assert.equal(res.status, 503, `${label}: expected 503`);
            assertSecurityHeaders(res, `GET ${label}`);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'QUERY_FAILED',
              label
            );
          }
        );
      }
    });

    it('validates batchLookupPlaceSummaries returns a Map and reads place_title/place_slug via safe own-property guards', async () => {
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [makeHealthyPhotoRow()],
          error: null,
          status: 200,
        })),
      });

      // 1. Non-Map return values and throws degrade gracefully to null metadata with HTTP 200
      const { proxy: revokedMap, revoke } = Proxy.revocable(new Map(), {});
      revoke();
      const nonMapReturns: ReadonlyArray<readonly [string, unknown]> = [
        ['null', null],
        ['undefined', undefined],
        ['plain object', { [PLACE_ID]: { place_title: 'x', place_slug: 'y' } }],
        ['array', []],
        ['Set', new Set()],
        ['fake map-like object', { get: () => ({ place_title: 'spoof' }) }],
        ['revoked Map proxy', revokedMap],
      ];

      for (const [label, badReturn] of nonMapReturns) {
        await withStubbedPlacePhotosModule(
          { batchLookupPlaceSummaries: async () => badReturn },
          async (route) => {
            const res = await route.GET(makeAuthorizedGet());
            assert.equal(res.status, 200, `${label}: expected 200`);
            assertSecurityHeaders(res, `GET non-Map summary ${label}`);
            const body = (await res.json()) as {
              ok: boolean;
              data: {
                photos: Array<{
                  place_title: string | null;
                  place_slug: string | null;
                }>;
              };
            };
            assert.equal(body.ok, true);
            assert.equal(body.data.photos.length, 1);
            assert.equal(body.data.photos[0]?.place_title, null);
            assert.equal(body.data.photos[0]?.place_slug, null);
          }
        );
      }

      // 2. Hostile Map entries (throwing getters, write-only accessors, shadowed .get, inherited prototype props, control chars)
      const shadowedGetMap = new Map<string, unknown>([
        [
          PLACE_ID.toLowerCase(),
          { place_title: 'Legit Cafe', place_slug: 'legit-cafe' },
        ],
      ]);
      Object.defineProperty(shadowedGetMap, 'get', {
        value() {
          throw new Error('shadowed map.get exploded');
        },
      });
      await withStubbedPlacePhotosModule(
        { batchLookupPlaceSummaries: async () => shadowedGetMap },
        async (route) => {
          const res = await route.GET(makeAuthorizedGet());
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            data: {
              photos: Array<{
                place_title: string | null;
                place_slug: string | null;
              }>;
            };
          };
          assert.equal(body.data.photos[0]?.place_title, 'Legit Cafe');
          assert.equal(body.data.photos[0]?.place_slug, 'legit-cafe');
        }
      );

      const throwingSummary = {};
      Object.defineProperty(throwingSummary, 'place_title', {
        enumerable: true,
        get() {
          throw new Error('title getter exploded');
        },
      });
      Object.defineProperty(throwingSummary, 'place_slug', {
        enumerable: true,
        set() {
          // write-only
        },
      });

      const hostileEntries: ReadonlyArray<readonly [string, unknown]> = [
        ['throwing/write-only getters', throwingSummary],
        ['non-plain Date entry', new Date()],
        [
          'control chars and lone surrogates',
          { place_title: 'Bad\u0000Title', place_slug: 'bad\uD800slug' },
        ],
        [
          'own __proto__ summary',
          Object.defineProperty(
            { place_title: 'X', place_slug: 'y' },
            '__proto__',
            { value: {}, enumerable: true, configurable: true }
          ),
        ],
      ];

      for (const [label, entry] of hostileEntries) {
        const hostileMap = new Map<string, unknown>([
          [PLACE_ID.toLowerCase(), entry],
        ]);
        await withStubbedPlacePhotosModule(
          { batchLookupPlaceSummaries: async () => hostileMap },
          async (route) => {
            const res = await route.GET(makeAuthorizedGet());
            assert.equal(res.status, 200, `${label}: expected 200`);
            const body = (await res.json()) as {
              data: {
                photos: Array<{
                  place_title: string | null;
                  place_slug: string | null;
                }>;
              };
            };
            assert.equal(body.data.photos[0]?.place_title, null, label);
            assert.equal(body.data.photos[0]?.place_slug, null, label);
          }
        );
      }

      // Inherited Object.prototype.place_title / place_slug must not leak into summary
      const emptyEntryMap = new Map<string, unknown>([
        [PLACE_ID.toLowerCase(), {}],
      ]);
      await withStubbedPlacePhotosModule(
        { batchLookupPlaceSummaries: async () => emptyEntryMap },
        async (route) => {
          const proto = Object.prototype as Record<string, unknown>;
          proto.place_title = 'Spoofed Proto Title';
          proto.place_slug = 'spoofed-proto-slug';
          try {
            const res = await route.GET(makeAuthorizedGet());
            assert.equal(res.status, 200);
            const body = (await res.json()) as {
              data: {
                photos: Array<{
                  place_title: string | null;
                  place_slug: string | null;
                }>;
              };
            };
            assert.equal(body.data.photos[0]?.place_title, null);
            assert.equal(body.data.photos[0]?.place_slug, null);
          } finally {
            delete proto.place_title;
            delete proto.place_slug;
          }
        }
      );
    });
  });

  describe('5. Delete storage path validation and timeout-bounded, throw-safe storage cleanup', () => {
    it('rejects traversal, control-char, lone-surrogate, non-own, and malformed storage paths while deduplicating valid paths', async () => {
      const invalidPaths = [
        '../secret/file.webp',
        `${PLACE_ID}/../../etc/passwd`,
        `${PLACE_ID}/photo\u0000.webp`,
        `${PLACE_ID}/photo\n.webp`,
        `${PLACE_ID}/photo\uD800.webp`,
        `/${PLACE_ID}/photo.webp`,
        `${PLACE_ID}\\photo.webp`,
        `${PLACE_ID}/${'a'.repeat(520)}.webp`,
        '',
        123,
      ];

      for (const badPath of invalidPaths) {
        const removed: string[][] = [];
        const validThumb = `${PLACE_ID}/${PHOTO_ID}_thumb.webp`;
        setPlacePhotosTestOverrides({
          adminClient: createCapturingAdminClient(
            (q) =>
              q.op === 'select'
                ? {
                    data: makeHealthyPhotoRow({
                      storage_path: badPath,
                      thumb_storage_path: validThumb,
                    }),
                    error: null,
                    status: 200,
                  }
                : { data: null, error: null, status: 204 },
            { removed }
          ),
        });

        const res = await PATCH(
          makeAuthorizedPatch({ photo_id: PHOTO_ID, action: 'delete' })
        );
        assert.equal(res.status, 200, `badPath=${JSON.stringify(badPath)}`);
        assertSecurityHeaders(res, 'PATCH delete invalid storage_path');
        assert.deepEqual(
          removed,
          [[validThumb]],
          `invalid storage_path ${JSON.stringify(badPath)} must never be passed to storage.remove`
        );
      }

      // Inherited Object.prototype.storage_path is ignored and storage.remove is skipped when no valid own paths exist
      const proto = Object.prototype as Record<string, unknown>;
      proto.storage_path = `${PLACE_ID}/spoofed-proto.webp`;
      try {
        const removed: string[][] = [];
        setPlacePhotosTestOverrides({
          adminClient: createCapturingAdminClient(
            (q) =>
              q.op === 'select'
                ? {
                    data: { id: PHOTO_ID, place_id: PLACE_ID },
                    error: null,
                    status: 200,
                  }
                : { data: null, error: null, status: 204 },
            { removed }
          ),
        });

        const res = await PATCH(
          makeAuthorizedPatch({ photo_id: PHOTO_ID, action: 'delete' })
        );
        assert.equal(res.status, 200);
        assert.equal(removed.length, 0);
      } finally {
        delete proto.storage_path;
      }

      // Duplicate identical paths are deduplicated
      const dedupRemoved: string[][] = [];
      const samePath = `${PLACE_ID}/${PHOTO_ID}.webp`;
      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(
          (q) =>
            q.op === 'select'
              ? {
                  data: makeHealthyPhotoRow({
                    storage_path: samePath,
                    thumb_storage_path: samePath,
                  }),
                  error: null,
                  status: 200,
                }
              : { data: null, error: null, status: 204 },
          { removed: dedupRemoved }
        ),
      });
      const dedupRes = await PATCH(
        makeAuthorizedPatch({ photo_id: PHOTO_ID, action: 'delete' })
      );
      assert.equal(dedupRes.status, 200);
      assert.deepEqual(dedupRemoved, [[samePath]]);
    });

    it('guards against synchronous throws, missing storage methods, async rejections, and error payloads without turning delete into 500', async () => {
      const storageCases: ReadonlyArray<readonly [string, unknown]> = [
        ['null storage', null],
        ['missing from()', {}],
        [
          'from() throws synchronously',
          {
            from() {
              throw new Error('storage.from sync boom');
            },
          },
        ],
        [
          'from() returns null',
          {
            from: () => null,
          },
        ],
        [
          'remove() throws synchronously',
          {
            from: () => ({
              remove() {
                throw new Error('storage.remove sync boom');
              },
            }),
          },
        ],
        [
          'remove() rejects asynchronously',
          {
            from: () => ({
              remove: () =>
                Promise.reject(new Error('storage.remove async fail')),
            }),
          },
        ],
        [
          'remove() resolves with error field',
          {
            from: () => ({
              remove: async () => ({
                data: null,
                error: { message: 'bucket busy' },
              }),
            }),
          },
        ],
      ];

      for (const [label, storageStub] of storageCases) {
        setPlacePhotosTestOverrides({
          adminClient: createCapturingAdminClient(
            (q) =>
              q.op === 'select'
                ? { data: makeHealthyPhotoRow(), error: null, status: 200 }
                : { data: null, error: null, status: 204 },
            { storage: storageStub }
          ),
        });

        const res = await PATCH(
          makeAuthorizedPatch({ photo_id: PHOTO_ID, action: 'delete' })
        );
        assert.equal(
          res.status,
          200,
          `${label}: completed DB delete must return 200`
        );
        assertSecurityHeaders(res, `PATCH delete ${label}`);
        assert.deepEqual(await res.json(), {
          ok: true,
          data: { deleted: true, id: PHOTO_ID },
        });
      }
    });

    it('enforces bounded timeout on hanging storage.remove and absorbs late rejection without unhandled rejection', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.after(() => t.mock.timers.reset());

      const lateRef: { reject: ((err: Error) => void) | null } = {
        reject: null,
      };
      let markRemoveStarted!: () => void;
      const removeStarted = new Promise<void>((resolve) => {
        markRemoveStarted = resolve;
      });

      setPlacePhotosTestOverrides({
        adminClient: createCapturingAdminClient(
          (q) =>
            q.op === 'select'
              ? { data: makeHealthyPhotoRow(), error: null, status: 200 }
              : { data: null, error: null, status: 204 },
          {
            storage: {
              from: () => ({
                remove: () => {
                  markRemoveStarted();
                  return new Promise((_resolve, reject) => {
                    lateRef.reject = reject;
                  });
                },
              }),
            },
          }
        ),
      });

      const pendingRes = PATCH(
        makeAuthorizedPatch({ photo_id: PHOTO_ID, action: 'delete' })
      );
      await removeStarted;
      t.mock.timers.tick(STORAGE_REMOVE_TIMEOUT_MS);

      const res = await pendingRes;
      assert.equal(res.status, 200);
      assertSecurityHeaders(res, 'PATCH delete storage timeout');
      assert.deepEqual(await res.json(), {
        ok: true,
        data: { deleted: true, id: PHOTO_ID },
      });

      // Late rejection after timeout must be absorbed cleanly
      lateRef.reject?.(new Error('late storage error after timeout'));
      await Promise.resolve();
    });
  });
});
