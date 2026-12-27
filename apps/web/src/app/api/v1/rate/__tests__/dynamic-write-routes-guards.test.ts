/**
 * Behavioral hardening tests for the 5 dynamic-param rate write routes (DOS/Rate#4083):
 * - apps/web/src/app/api/v1/rate/places/[id]/photos/route.ts (OPTIONS, GET, POST)
 * - apps/web/src/app/api/v1/rate/business/reviews/[reviewId]/reply/route.ts (OPTIONS, POST)
 * - apps/web/src/app/api/v1/rate/requests/[id]/watch/route.ts (OPTIONS, POST)
 * - apps/web/src/app/api/v1/rate/reviewers/[slug]/claim/route.ts (OPTIONS, POST)
 * - apps/web/src/app/api/v1/rate/products/[slug]/social-link/route.ts (OPTIONS, GET, POST)
 *
 * Verifies top-level try/catch guards, rejected/malformed context.params handling,
 * sanitized 500 envelopes without leaking internal details, PlacePhotoValidationError
 * message sanitization, guaranteed storage cleanup on DB/post-upload throw, and
 * Cache-Control: private, no-store + route CORS headers across all error paths.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import sharp from 'sharp';
import {
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import { PlacePhotoValidationError } from '@/server/rate/place-photo-processor';
import {
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import {
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
  type ReviewRequestsSchemaClient,
} from '@/server/rate/review-requests';
import {
  resetReviewerProfilesRateLimitersForTests,
  resetReviewerProfilesTestOverrides,
  setReviewerProfilesTestOverrides,
} from '@/server/rate/reviewer-profiles';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as businessReplyRoute from '../business/reviews/[reviewId]/reply/route';
import * as placePhotosRoute from '../places/[id]/photos/route';
import * as productSocialLinkRoute from '../products/[slug]/social-link/route';
import * as requestWatchRoute from '../requests/[id]/watch/route';
import * as reviewerClaimRoute from '../reviewers/[slug]/claim/route';

const PLACE_ID = '11111111-1111-4111-8111-111111111111';
const REVIEW_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444';
const SUBMISSION_ID = '55555555-5555-4555-8555-555555555555';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ALLOWED_ORIGIN = 'https://rate.vn';
const EXTENSION_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const SENSITIVE_SENTINELS = [
  '10.42.0.19',
  'pg-internal.dos.local',
  's3cr3t_db_pass',
  'SELECT * FROM rate.',
  'ECONNREFUSED',
  'at Object.<anonymous>',
  'route-params-secret-boom',
];

const VALID_NEXT_ROUTE_EXPORTS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'runtime',
  'dynamic',
  'dynamicParams',
  'revalidate',
  'fetchCache',
  'preferredRegion',
  'maxDuration',
]);

function makeSensitiveError(prefix: string): Error {
  const err = new Error(
    `${prefix}: ECONNREFUSED 10.42.0.19:5432 postgres://admin:s3cr3t_db_pass@pg-internal.dos.local/rate SELECT * FROM rate.place_photos`
  );
  err.stack = `Error: ${err.message}\n    at Object.<anonymous> (/srv/app/internal/db.ts:99:11)`;
  return err;
}

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'tester@example.com',
    user: {
      id: userId,
      email: 'tester@example.com',
      app_metadata: {},
      user_metadata: { display_name: 'Tester' },
      aud: 'authenticated',
      is_anonymous: false,
      email_confirmed_at: '2025-01-01T00:00:00.000Z',
      created_at: '2025-01-01T00:00:00.000Z',
    } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function assertPrivateNoStore(res: Response, label: string): void {
  const cc = res.headers.get('cache-control') ?? '';
  const directives = cc
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  assert.ok(
    directives.includes('private') && directives.includes('no-store'),
    `${label}: expected Cache-Control to include private and no-store, got "${cc}"`
  );
  for (const forbidden of [
    'public',
    's-maxage',
    'stale-while-revalidate',
    'stale-if-error',
    'immutable',
  ]) {
    assert.ok(
      !directives.some((d) => d === forbidden || d.startsWith(`${forbidden}=`)),
      `${label}: unexpected caching directive "${forbidden}" in "${cc}"`
    );
  }
}

function assertNoSensitiveLeak(bodyText: string, label: string): void {
  for (const sentinel of SENSITIVE_SENTINELS) {
    assert.ok(
      !bodyText.includes(sentinel),
      `${label}: response leaked sensitive token "${sentinel}": ${bodyText}`
    );
  }
}

async function assertSanitizedInternalError(
  res: Response,
  label: string
): Promise<void> {
  assert.equal(res.status, 500, `${label}: expected HTTP 500`);
  assertPrivateNoStore(res, label);
  const rawText = await res.text();
  assertNoSensitiveLeak(rawText, label);
  const json = JSON.parse(rawText) as Record<string, unknown>;
  assert.deepEqual(
    json,
    {
      ok: false,
      error: 'Internal server error',
      code: 'INTERNAL_ERROR',
    },
    `${label}: expected sanitized INTERNAL_ERROR payload`
  );
}

async function createSampleJpegBuffer(): Promise<Buffer> {
  return sharp({
    create: {
      width: 120,
      height: 120,
      channels: 3,
      background: { r: 30, g: 120, b: 180 },
    },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
}

describe('Next.js route export hygiene across all 5 hardened routes', () => {
  it('exports only valid Next.js route handlers and config keys', () => {
    const modules: Array<[string, Record<string, unknown>]> = [
      ['places/[id]/photos', placePhotosRoute],
      ['business/reviews/[reviewId]/reply', businessReplyRoute],
      ['requests/[id]/watch', requestWatchRoute],
      ['reviewers/[slug]/claim', reviewerClaimRoute],
      ['products/[slug]/social-link', productSocialLinkRoute],
    ];
    for (const [name, mod] of modules) {
      for (const key of Object.keys(mod)) {
        assert.ok(
          VALID_NEXT_ROUTE_EXPORTS.has(key),
          `${name}: unexpected non-Next.js export "${key}"`
        );
      }
    }
  });
});

describe('places/[id]/photos/route.ts hardening (DOS/Rate#4083)', () => {
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL =
      'https://gulptwduchsjcsbndmua.supabase.co';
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
  });

  it('OPTIONS catches unexpected header throws with sanitized 500 and private no-store', async () => {
    const brokenReq = {
      headers: {
        get() {
          throw makeSensitiveError('photos_options_headers_boom');
        },
      },
    } as unknown as NextRequest;

    const res = await placePhotosRoute.OPTIONS(brokenReq);
    await assertSanitizedInternalError(res, 'places photos OPTIONS throw');
  });

  it('GET handles rejected and malformed context.params with 400, CORS, and private no-store', async () => {
    const rejectedRes = await placePhotosRoute.GET(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        headers: { Origin: ALLOWED_ORIGIN },
      }),
      {
        params: Promise.reject(makeSensitiveError('route-params-secret-boom')),
      }
    );
    assert.equal(rejectedRes.status, 400);
    assertPrivateNoStore(rejectedRes, 'places photos GET rejected params');
    assert.equal(
      rejectedRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    const rejectedText = await rejectedRes.text();
    assertNoSensitiveLeak(rejectedText, 'places photos GET rejected params');
    assert.equal(
      (JSON.parse(rejectedText) as { code?: string }).code,
      'INVALID_PLACE_ID'
    );

    const inheritedParams = Object.create({ id: PLACE_ID }) as { id: string };
    for (const badParams of [
      null,
      [],
      { id: 123 },
      inheritedParams,
    ] as unknown[]) {
      const res = await placePhotosRoute.GET(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
          { headers: { Origin: ALLOWED_ORIGIN } }
        ),
        { params: Promise.resolve(badParams as { id: string }) }
      );
      assert.equal(res.status, 400);
      assertPrivateNoStore(res, 'places photos GET malformed params');
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );
    }
  });

  it('GET catches throwing auth and DB mocks with sanitized 500, CORS, and private no-store', async () => {
    const stubReadClient = {
      schema() {
        return {
          from() {
            throw makeSensitiveError('places_photos_get_db_boom');
          },
        };
      },
    } as unknown as PlacePhotosAdminClient;

    setPlacePhotosTestOverrides({
      readClient: stubReadClient,
      authenticate: async () => {
        throw makeSensitiveError('places_photos_get_auth_boom');
      },
    });

    const authThrowRes = await placePhotosRoute.GET(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        headers: {
          Origin: ALLOWED_ORIGIN,
          Authorization: 'Bearer fake-token',
        },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(
      authThrowRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    await assertSanitizedInternalError(authThrowRes, 'places photos GET auth');

    setPlacePhotosTestOverrides({
      readClient: stubReadClient,
      authenticate: async () => makeAuthOk(),
    });
    const dbThrowRes = await placePhotosRoute.GET(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        headers: { Origin: ALLOWED_ORIGIN },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(
      dbThrowRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    await assertSanitizedInternalError(dbThrowRes, 'places photos GET db');
  });

  it('POST handles rejected context.params, throwing auth, and throwing DB with sanitized responses', async () => {
    const rejectedRes = await placePhotosRoute.POST(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN },
      }),
      {
        params: Promise.reject(makeSensitiveError('route-params-secret-boom')),
      }
    );
    assert.equal(rejectedRes.status, 400);
    assertPrivateNoStore(rejectedRes, 'places photos POST rejected params');
    assert.equal(
      rejectedRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    const rejectedText = await rejectedRes.text();
    assertNoSensitiveLeak(rejectedText, 'places photos POST rejected params');

    setPlacePhotosTestOverrides({
      authenticate: async () => {
        throw makeSensitiveError('places_photos_post_auth_boom');
      },
    });
    const authThrowRes = await placePhotosRoute.POST(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN },
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(
      authThrowRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    await assertSanitizedInternalError(
      authThrowRes,
      'places photos POST auth throw'
    );

    const throwingCountAdminClient = {
      schema() {
        return {
          from(table: string) {
            const builder: Record<string, unknown> = {
              select() {
                if (table === 'place_photos') {
                  throw makeSensitiveError('places_photos_post_count_boom');
                }
                return builder;
              },
              eq() {
                return builder;
              },
              async maybeSingle() {
                if (table === 'place_details') {
                  return { data: { master_id: PLACE_ID }, error: null };
                }
                if (table === 'master_products') {
                  return {
                    data: { id: PLACE_ID, item_id: PLACE_ID },
                    error: null,
                  };
                }
                if (table === 'reviews') {
                  return {
                    data: {
                      id: REVIEW_ID,
                      item_id: PLACE_ID,
                      product_id: null,
                    },
                    error: null,
                  };
                }
                if (table === 'review_authors') {
                  return {
                    data: { review_id: REVIEW_ID, author_user_id: USER_ID },
                    error: null,
                  };
                }
                return { data: null, error: null };
              },
            };
            return builder;
          },
        };
      },
    } as unknown as PlacePhotosAdminClient;

    setPlacePhotosTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: throwingCountAdminClient,
    });
    const jpeg = await createSampleJpegBuffer();
    const formData = new FormData();
    formData.set('rights_granted', 'true');
    formData.set('review_id', REVIEW_ID);
    formData.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    const dbThrowRes = await placePhotosRoute.POST(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN },
        body: formData,
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(
      dbThrowRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    await assertSanitizedInternalError(
      dbThrowRes,
      'places photos POST db throw'
    );
  });

  it('POST sanitizes PlacePhotoValidationError messages (strips control chars, lone surrogates, bounds length)', async () => {
    const placeExistsClient = {
      schema() {
        return {
          from(table: string) {
            const builder: Record<string, unknown> = {
              select() {
                return builder;
              },
              eq() {
                return builder;
              },
              async maybeSingle() {
                if (table === 'place_details') {
                  return { data: { master_id: PLACE_ID }, error: null };
                }
                return { data: null, error: null };
              },
            };
            return builder;
          },
        };
      },
    } as unknown as PlacePhotosAdminClient;

    setPlacePhotosTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: placeExistsClient,
    });

    const dirtyMessage = `Invalid\u0000\u0007\r\n image \uD800header\uDC00 ${'a'.repeat(320)}`;
    const mockFormData = {
      get(key: string) {
        if (key === 'rights_granted') return 'true';
        if (key === 'source') return 'review';
        if (key === 'review_id') return null;
        if (key === 'file') {
          return {
            size: 1024,
            async arrayBuffer() {
              throw new PlacePhotoValidationError(
                'INVALID_IMAGE',
                400,
                dirtyMessage
              );
            },
          };
        }
        return null;
      },
    };
    const mockReq = {
      headers: new Headers({ Origin: ALLOWED_ORIGIN }),
      async formData() {
        return mockFormData as unknown as FormData;
      },
    } as unknown as NextRequest;

    const res = await placePhotosRoute.POST(mockReq, {
      params: Promise.resolve({ id: PLACE_ID }),
    });
    assert.equal(res.status, 400);
    assertPrivateNoStore(res, 'places photos POST sanitized validation error');
    assert.equal(
      res.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    const json = (await res.json()) as {
      ok: boolean;
      error: string;
      code: string;
    };
    assert.equal(json.ok, false);
    assert.equal(json.code, 'INVALID_IMAGE');
    assert.ok(
      json.error.length > 0 && json.error.length <= 240,
      `expected bounded length <= 240, got ${json.error.length}`
    );
    assert.ok(
      !/\p{Cc}/u.test(json.error),
      `expected control characters stripped, got ${JSON.stringify(json.error)}`
    );
    assert.ok(
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        json.error
      ),
      'expected lone surrogates stripped'
    );
    assert.ok(json.error.startsWith('Invalid image header '));
  });

  it('POST guarantees uploaded storage cleanup when DB insert or thumb upload throws unexpectedly', async () => {
    const jpeg = await createSampleJpegBuffer();

    const makeUploadScenario = (options: {
      throwOnThumbUpload?: boolean;
      throwOnDbInsert?: boolean;
      throwOnCleanupRemove?: boolean;
    }) => {
      const uploaded = new Set<string>();
      const removedCalls: string[][] = [];

      const adminClient = {
        schema() {
          return {
            from(table: string) {
              let mode: 'select' | 'insert' | 'delete' = 'select';
              const builder: Record<string, unknown> = {
                select() {
                  return builder;
                },
                insert() {
                  mode = 'insert';
                  return builder;
                },
                delete() {
                  mode = 'delete';
                  return builder;
                },
                eq() {
                  return builder;
                },
                async maybeSingle() {
                  if (table === 'place_details') {
                    return { data: { master_id: PLACE_ID }, error: null };
                  }
                  return { data: null, error: null };
                },
                async single() {
                  if (
                    table === 'place_photos' &&
                    mode === 'insert' &&
                    options.throwOnDbInsert
                  ) {
                    throw makeSensitiveError('place_photos_insert_crash');
                  }
                  return { data: null, error: null };
                },
                then(
                  resolve: (val: unknown) => unknown,
                  reject?: (err: unknown) => unknown
                ) {
                  const result =
                    table === 'place_photos' && mode === 'delete'
                      ? { data: null, error: null, status: 200 }
                      : { data: null, error: null, status: 200 };
                  return Promise.resolve(result).then(resolve, reject);
                },
              };
              return builder;
            },
          };
        },
        storage: {
          from() {
            let uploadCount = 0;
            return {
              async upload(path: string) {
                uploadCount += 1;
                if (options.throwOnThumbUpload && uploadCount === 2) {
                  throw makeSensitiveError('thumb_upload_crash');
                }
                uploaded.add(path);
                return { data: { path }, error: null };
              },
              async remove(paths: string[]) {
                removedCalls.push([...paths]);
                if (options.throwOnCleanupRemove) {
                  throw makeSensitiveError('storage_remove_crash');
                }
                for (const p of paths) {
                  uploaded.delete(p);
                }
                return { data: paths.map((name) => ({ name })), error: null };
              },
            };
          },
        },
      } as unknown as PlacePhotosAdminClient;

      return { adminClient, uploaded, removedCalls };
    };

    // Scenario 1: DB insert throws unexpectedly -> both main + thumb objects cleaned up
    const dbCrash = makeUploadScenario({ throwOnDbInsert: true });
    setPlacePhotosTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: dbCrash.adminClient,
    });
    const fd1 = new FormData();
    fd1.set('rights_granted', 'true');
    fd1.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    const dbCrashRes = await placePhotosRoute.POST(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN },
        body: fd1,
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    assert.equal(
      dbCrashRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    await assertSanitizedInternalError(
      dbCrashRes,
      'places photos POST DB insert throw'
    );
    assert.equal(
      dbCrash.uploaded.size,
      0,
      'both main and thumbnail objects must be cleaned up after DB insert throw'
    );
    assert.equal(dbCrash.removedCalls.length, 1);
    assert.equal(dbCrash.removedCalls[0]?.length, 2);

    // Scenario 2: thumb upload throws unexpectedly -> main object cleaned up
    const thumbCrash = makeUploadScenario({ throwOnThumbUpload: true });
    setPlacePhotosTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: thumbCrash.adminClient,
    });
    const fd2 = new FormData();
    fd2.set('rights_granted', 'true');
    fd2.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    const thumbCrashRes = await placePhotosRoute.POST(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN },
        body: fd2,
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    await assertSanitizedInternalError(
      thumbCrashRes,
      'places photos POST thumb upload throw'
    );
    assert.equal(
      thumbCrash.uploaded.size,
      0,
      'main and thumbnail paths must be cleaned up when thumbnail upload throws'
    );
    assert.equal(thumbCrash.removedCalls.length, 1);
    assert.equal(thumbCrash.removedCalls[0]?.length, 2);

    // Scenario 3: DB insert throws AND storage cleanup also throws -> still sanitized 500
    const doubleCrash = makeUploadScenario({
      throwOnDbInsert: true,
      throwOnCleanupRemove: true,
    });
    setPlacePhotosTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: doubleCrash.adminClient,
    });
    const fd3 = new FormData();
    fd3.set('rights_granted', 'true');
    fd3.set(
      'file',
      new File([new Uint8Array(jpeg)], 'cafe.jpg', { type: 'image/jpeg' })
    );
    const doubleCrashRes = await placePhotosRoute.POST(
      new NextRequest(`https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN },
        body: fd3,
      }),
      { params: Promise.resolve({ id: PLACE_ID }) }
    );
    await assertSanitizedInternalError(
      doubleCrashRes,
      'places photos POST DB + cleanup double throw'
    );
    assert.equal(doubleCrash.removedCalls.length, 1);
  });
});

describe('business/reviews/[reviewId]/reply/route.ts hardening (DOS/Rate#4083)', () => {
  beforeEach(() => {
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
  });

  afterEach(() => {
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
  });

  it('OPTIONS catches unexpected header throws with sanitized 500 and private no-store', async () => {
    const brokenReq = {
      headers: {
        get() {
          throw makeSensitiveError('biz_reply_options_boom');
        },
      },
    } as unknown as NextRequest;

    const res = await businessReplyRoute.OPTIONS(brokenReq);
    await assertSanitizedInternalError(res, 'business reply OPTIONS throw');
  });

  it('POST handles rejected/malformed context.params with 400, CORS, and private no-store', async () => {
    const rejectedRes = await businessReplyRoute.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
        { method: 'POST', headers: { Origin: ALLOWED_ORIGIN } }
      ),
      {
        params: Promise.reject(makeSensitiveError('route-params-secret-boom')),
      }
    );
    assert.equal(rejectedRes.status, 400);
    assertPrivateNoStore(rejectedRes, 'business reply POST rejected params');
    assert.equal(
      rejectedRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    const raw = await rejectedRes.text();
    assertNoSensitiveLeak(raw, 'business reply POST rejected params');
    assert.equal(
      (JSON.parse(raw) as { code?: string }).code,
      'INVALID_REVIEW_ID'
    );

    const inherited = Object.create({ reviewId: REVIEW_ID }) as {
      reviewId: string;
    };
    for (const badParams of [
      null,
      [],
      { reviewId: 'not-a-uuid' },
      inherited,
    ] as unknown[]) {
      const res = await businessReplyRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
          { method: 'POST', headers: { Origin: ALLOWED_ORIGIN } }
        ),
        { params: Promise.resolve(badParams as { reviewId: string }) }
      );
      assert.equal(res.status, 400);
      assertPrivateNoStore(res, 'business reply POST malformed params');
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );
    }
  });

  it('POST catches throwing auth, throwing DB client, and hostile body mocks cleanly', async () => {
    setBusinessesTestOverrides({
      authenticate: async () => {
        throw makeSensitiveError('biz_reply_auth_boom');
      },
    });
    const authThrowRes = await businessReplyRoute.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
        { method: 'POST', headers: { Origin: ALLOWED_ORIGIN } }
      ),
      { params: Promise.resolve({ reviewId: REVIEW_ID }) }
    );
    assert.equal(
      authThrowRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    await assertSanitizedInternalError(
      authThrowRes,
      'business reply POST auth throw'
    );

    // Throwing DB client (throws inside replyToBusinessReview)
    const throwingClient = {
      schema() {
        throw makeSensitiveError('biz_reply_db_boom');
      },
    } as unknown as BusinessesClient;
    setBusinessesTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: throwingClient,
    });
    const dbThrowRes = await businessReplyRoute.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
        {
          method: 'POST',
          headers: {
            Origin: ALLOWED_ORIGIN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            seller_reply: 'Thank you for sharing your honest review.',
          }),
        }
      ),
      { params: Promise.resolve({ reviewId: REVIEW_ID }) }
    );
    assert.equal(dbThrowRes.status, 500);
    assertPrivateNoStore(dbThrowRes, 'business reply POST db throw');
    assert.equal(
      dbThrowRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    const dbText = await dbThrowRes.text();
    assertNoSensitiveLeak(dbText, 'business reply POST db throw');

    // Hostile body mock (throwing stream reader propagates out of readBoundedJsonBody)
    // must be caught by top-level try/catch and return sanitized 500 INTERNAL_ERROR
    const hostileBodyReq = {
      headers: new Headers({ Origin: ALLOWED_ORIGIN }),
      body: {
        getReader() {
          return {
            async read() {
              throw makeSensitiveError('biz_reply_body_boom');
            },
            async cancel() {},
          };
        },
      },
    } as unknown as NextRequest;
    const bodyErrRes = await businessReplyRoute.POST(hostileBodyReq, {
      params: Promise.resolve({ reviewId: REVIEW_ID }),
    });
    assert.equal(
      bodyErrRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    await assertSanitizedInternalError(
      bodyErrRes,
      'business reply POST hostile body'
    );
  });
});

describe('requests/[id]/watch/route.ts hardening (DOS/Rate#4083)', () => {
  beforeEach(() => {
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
  });

  afterEach(() => {
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
  });

  it('POST handles rejected and malformed context.params with 400, CORS, and private no-store', async () => {
    const rejectedRes = await requestWatchRoute.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
        { method: 'POST' }
      ),
      {
        params: Promise.reject(makeSensitiveError('route-params-secret-boom')),
      }
    );
    assert.equal(rejectedRes.status, 400);
    assertPrivateNoStore(rejectedRes, 'requests watch POST rejected params');
    assert.equal(rejectedRes.headers.get('access-control-allow-origin'), '*');
    const raw = await rejectedRes.text();
    assertNoSensitiveLeak(raw, 'requests watch POST rejected params');
    assert.equal((JSON.parse(raw) as { code?: string }).code, 'INVALID_ID');

    const inherited = Object.create({ id: REQUEST_ID }) as { id: string };
    for (const badParams of [null, [], { id: 42 }, inherited] as unknown[]) {
      const res = await requestWatchRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
          { method: 'POST' }
        ),
        { params: Promise.resolve(badParams as { id: string }) }
      );
      assert.equal(res.status, 400);
      assertPrivateNoStore(res, 'requests watch POST malformed params');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
    }
  });

  it('POST catches throwing auth, throwing body stream/text, and throwing DB with sanitized 500', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async () => {
        throw makeSensitiveError('watch_auth_boom');
      },
    });
    const authThrowRes = await requestWatchRoute.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
        { method: 'POST' }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.equal(authThrowRes.headers.get('access-control-allow-origin'), '*');
    await assertSanitizedInternalError(
      authThrowRes,
      'requests watch POST auth throw'
    );

    // Throwing readable stream body
    let cancelCalled = false;
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
    });
    const streamThrowReq = {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      body: {
        getReader() {
          return {
            async read() {
              throw makeSensitiveError('watch_stream_boom');
            },
            async cancel() {
              cancelCalled = true;
            },
          };
        },
      },
    } as unknown as NextRequest;
    const streamThrowRes = await requestWatchRoute.POST(streamThrowReq, {
      params: Promise.resolve({ id: REQUEST_ID }),
    });
    assert.equal(
      streamThrowRes.headers.get('access-control-allow-origin'),
      '*'
    );
    await assertSanitizedInternalError(
      streamThrowRes,
      'requests watch POST stream throw'
    );
    assert.equal(
      cancelCalled,
      true,
      'reader.cancel() must be invoked when stream read throws'
    );

    // Throwing request.text() fallback when body is null
    const textThrowReq = {
      headers: new Headers(),
      body: null,
      async text() {
        throw makeSensitiveError('watch_text_boom');
      },
    } as unknown as NextRequest;
    const textThrowRes = await requestWatchRoute.POST(textThrowReq, {
      params: Promise.resolve({ id: REQUEST_ID }),
    });
    assert.equal(textThrowRes.headers.get('access-control-allow-origin'), '*');
    await assertSanitizedInternalError(
      textThrowRes,
      'requests watch POST text() throw'
    );

    // Throwing DB mock (toggleReviewRequestWatch fails closed with 503 or top-level 500, zero leak)
    const throwingDb = {
      from() {
        throw makeSensitiveError('watch_db_boom');
      },
    } as unknown as ReviewRequestsSchemaClient;
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: throwingDb,
    });
    const dbThrowRes = await requestWatchRoute.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
        { method: 'POST' }
      ),
      { params: Promise.resolve({ id: REQUEST_ID }) }
    );
    assert.ok(dbThrowRes.status === 503 || dbThrowRes.status === 500);
    assertPrivateNoStore(dbThrowRes, 'requests watch POST db throw');
    assert.equal(dbThrowRes.headers.get('access-control-allow-origin'), '*');
    assertNoSensitiveLeak(
      await dbThrowRes.text(),
      'requests watch POST db throw'
    );
  });
});

describe('reviewers/[slug]/claim/route.ts hardening (DOS/Rate#4083)', () => {
  beforeEach(() => {
    resetReviewerProfilesTestOverrides();
    resetReviewerProfilesRateLimitersForTests();
  });

  afterEach(() => {
    resetReviewerProfilesTestOverrides();
    resetReviewerProfilesRateLimitersForTests();
  });

  it('POST handles rejected and malformed context.params with 400, CORS, and private no-store', async () => {
    const rejectedRes = await reviewerClaimRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/reviewers/rtings/claim', {
        method: 'POST',
      }),
      {
        params: Promise.reject(makeSensitiveError('route-params-secret-boom')),
      }
    );
    assert.equal(rejectedRes.status, 400);
    assertPrivateNoStore(rejectedRes, 'reviewer claim POST rejected params');
    assert.equal(rejectedRes.headers.get('access-control-allow-origin'), '*');
    const raw = await rejectedRes.text();
    assertNoSensitiveLeak(raw, 'reviewer claim POST rejected params');
    assert.equal((JSON.parse(raw) as { code?: string }).code, 'INVALID_SLUG');

    const inherited = Object.create({ slug: 'rtings' }) as { slug: string };
    for (const badParams of [
      null,
      [],
      { slug: 'INVALID SLUG!!' },
      inherited,
    ] as unknown[]) {
      const res = await reviewerClaimRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/reviewers/rtings/claim', {
          method: 'POST',
        }),
        { params: Promise.resolve(badParams as { slug: string }) }
      );
      assert.equal(res.status, 400);
      assertPrivateNoStore(res, 'reviewer claim POST malformed params');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
    }
  });

  it('POST catches throwing auth, throwing DB, and hostile body mocks with sanitized responses', async () => {
    setReviewerProfilesTestOverrides({
      authenticate: async () => {
        throw makeSensitiveError('reviewer_claim_auth_boom');
      },
    });
    const authThrowRes = await reviewerClaimRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/reviewers/rtings/claim', {
        method: 'POST',
      }),
      { params: Promise.resolve({ slug: 'rtings' }) }
    );
    assert.equal(authThrowRes.headers.get('access-control-allow-origin'), '*');
    await assertSanitizedInternalError(
      authThrowRes,
      'reviewer claim POST auth throw'
    );

    const throwingClient = {
      from() {
        throw makeSensitiveError('reviewer_claim_db_boom');
      },
    };
    setReviewerProfilesTestOverrides({
      authenticate: async () => makeAuthOk(),
      publicClient: throwingClient as never,
      adminClient: throwingClient as never,
      claimEnabled: true,
    });
    const dbThrowRes = await reviewerClaimRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/reviewers/rtings/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'email_domain',
          contactEmail: 'editor@rtings.com',
        }),
      }),
      { params: Promise.resolve({ slug: 'rtings' }) }
    );
    assert.equal(dbThrowRes.status, 503);
    assertPrivateNoStore(dbThrowRes, 'reviewer claim POST db throw');
    assert.equal(dbThrowRes.headers.get('access-control-allow-origin'), '*');
    assertNoSensitiveLeak(
      await dbThrowRes.text(),
      'reviewer claim POST db throw'
    );

    // Hostile body mock (throwing stream reader propagates out of readBoundedJsonBody)
    // must be caught by top-level try/catch and return sanitized 500 INTERNAL_ERROR
    setReviewerProfilesTestOverrides({
      authenticate: async () => makeAuthOk(),
      publicClient: null,
      adminClient: null,
      claimEnabled: true,
    });
    const hostileBodyReq = {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      body: {
        getReader() {
          return {
            async read() {
              throw makeSensitiveError('reviewer_claim_body_boom');
            },
            async cancel() {},
          };
        },
      },
    } as unknown as Request;
    const bodyErrRes = await reviewerClaimRoute.POST(hostileBodyReq, {
      params: Promise.resolve({ slug: 'rtings' }),
    });
    assert.equal(bodyErrRes.headers.get('access-control-allow-origin'), '*');
    await assertSanitizedInternalError(
      bodyErrRes,
      'reviewer claim POST hostile body'
    );
  });

  it('POST forces Cache-Control: private, no-store on rejected auth responses', async () => {
    setReviewerProfilesTestOverrides({
      authenticate: async () => ({
        ok: false,
        response: NextResponse.json(
          { ok: false, error: 'Unauthorized' },
          { status: 401 }
        ),
      }),
    });
    const res = await reviewerClaimRoute.POST(
      new NextRequest('https://rate.vn/api/v1/rate/reviewers/rtings/claim', {
        method: 'POST',
      }),
      { params: Promise.resolve({ slug: 'rtings' }) }
    );
    assert.equal(res.status, 401);
    assertPrivateNoStore(res, 'reviewer claim POST 401 forced no-store');
  });
});

describe('products/[slug]/social-link/route.ts hardening (DOS/Rate#4083)', () => {
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL =
      'https://gulptwduchsjcsbndmua.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
  });

  afterEach(() => {
    globalThis.fetch = prevFetch;
    if (prevSupabaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
    }
    if (prevAnonKey === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnonKey;
    }
  });

  it('OPTIONS catches unexpected header throws with sanitized 500 and private no-store', async () => {
    const brokenReq = {
      headers: {
        get() {
          throw makeSensitiveError('social_link_options_boom');
        },
      },
    } as unknown as NextRequest;

    const res = await productSocialLinkRoute.OPTIONS(brokenReq);
    await assertSanitizedInternalError(res, 'social-link OPTIONS throw');
  });

  it('GET and POST handle rejected and malformed context.params with 400, CORS, and private no-store', async () => {
    for (const [label, handler, method] of [
      ['GET', productSocialLinkRoute.GET, 'GET'],
      ['POST', productSocialLinkRoute.POST, 'POST'],
    ] as const) {
      const rejectedRes = await handler(
        new NextRequest(
          `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
          { method, headers: { Origin: ALLOWED_ORIGIN } }
        ),
        {
          params: Promise.reject(
            makeSensitiveError('route-params-secret-boom')
          ),
        }
      );
      assert.equal(rejectedRes.status, 400);
      assertPrivateNoStore(rejectedRes, `social-link ${label} rejected params`);
      assert.equal(
        rejectedRes.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );
      const raw = await rejectedRes.text();
      assertNoSensitiveLeak(raw, `social-link ${label} rejected params`);
      assert.equal((JSON.parse(raw) as { code?: string }).code, 'INVALID_ID');

      const inherited = Object.create({ slug: PRODUCT_ID }) as { slug: string };
      for (const badParams of [
        null,
        [],
        { slug: 'not-a-uuid' },
        inherited,
      ] as unknown[]) {
        const res = await handler(
          new NextRequest(
            `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
            { method, headers: { Origin: ALLOWED_ORIGIN } }
          ),
          { params: Promise.resolve(badParams as { slug: string }) }
        );
        assert.equal(res.status, 400);
        assertPrivateNoStore(res, `social-link ${label} malformed params`);
        assert.equal(
          res.headers.get('access-control-allow-origin'),
          ALLOWED_ORIGIN
        );
      }
    }
  });

  it('GET and POST catch unexpected runtime throws after CORS resolution with sanitized 500 and CORS', async () => {
    for (const [label, handler] of [
      ['GET', productSocialLinkRoute.GET],
      ['POST', productSocialLinkRoute.POST],
    ] as const) {
      const throwingExtHeaderReq = {
        headers: {
          get(name: string) {
            if (name.toLowerCase() === 'origin') return EXTENSION_ORIGIN;
            throw makeSensitiveError(`social_link_${label}_header_boom`);
          },
        },
      } as unknown as NextRequest;

      const res = await handler(throwingExtHeaderReq, {
        params: Promise.resolve({ slug: PRODUCT_ID }),
      });
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        EXTENSION_ORIGIN
      );
      await assertSanitizedInternalError(
        res,
        `social-link ${label} header throw`
      );
    }
  });

  it('GET and POST retract/submit never leak internal DB errors when upstream fetch fails', async () => {
    const eligibleUserPayload = {
      id: USER_ID,
      email: 'eligible@example.com',
      is_anonymous: false,
      email_confirmed_at: '2025-01-01T00:00:00.000Z',
      created_at: '2025-01-01T00:00:00.000Z',
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/v1/user')) {
        return new Response(JSON.stringify(eligibleUserPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw makeSensitiveError('social_reviews_fetch_boom');
    }) as typeof fetch;

    // GET degrades cleanly without leaking internal error details
    const getRes = await productSocialLinkRoute.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
        {
          method: 'GET',
          headers: {
            Origin: ALLOWED_ORIGIN,
            Authorization: 'Bearer test-token-4083',
          },
        }
      ),
      { params: Promise.resolve({ slug: PRODUCT_ID }) }
    );
    assert.equal(getRes.status, 503);
    assertPrivateNoStore(getRes, 'social-link GET upstream failure');
    assert.equal(
      getRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    assertNoSensitiveLeak(
      await getRes.text(),
      'social-link GET upstream failure'
    );

    // POST retract handles upstream DB failure safely without leaking internal details
    const retractRes = await productSocialLinkRoute.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
        {
          method: 'POST',
          headers: {
            Origin: ALLOWED_ORIGIN,
            Authorization: 'Bearer test-token-4083',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'retract',
            submission_id: SUBMISSION_ID,
          }),
        }
      ),
      { params: Promise.resolve({ slug: PRODUCT_ID }) }
    );
    assert.equal(retractRes.status, 503);
    assertPrivateNoStore(retractRes, 'social-link POST retract upstream error');
    assert.equal(
      retractRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    assertNoSensitiveLeak(
      await retractRes.text(),
      'social-link POST retract upstream error'
    );

    // POST submit handles upstream DB failure safely without leaking internal details
    const submitRes = await productSocialLinkRoute.POST(
      new NextRequest(
        `https://rate.vn/api/v1/rate/products/${PRODUCT_ID}/social-link`,
        {
          method: 'POST',
          headers: {
            Origin: ALLOWED_ORIGIN,
            Authorization: 'Bearer test-token-4083',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          }),
        }
      ),
      { params: Promise.resolve({ slug: PRODUCT_ID }) }
    );
    assert.equal(submitRes.status, 503);
    assertPrivateNoStore(submitRes, 'social-link POST submit upstream error');
    assert.equal(
      submitRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    assertNoSensitiveLeak(
      await submitRes.text(),
      'social-link POST submit upstream error'
    );

    // POST throwing body stream after auth must be caught by top-level try/catch -> 500 INTERNAL_ERROR
    const throwingBodyReq = {
      headers: new Headers({
        Origin: ALLOWED_ORIGIN,
        Authorization: 'Bearer test-token-4083',
        'Content-Type': 'application/json',
      }),
      body: {
        getReader() {
          return {
            async read() {
              throw makeSensitiveError('social_link_post_body_boom');
            },
            async cancel() {},
          };
        },
      },
    } as unknown as NextRequest;
    const bodyThrowRes = await productSocialLinkRoute.POST(throwingBodyReq, {
      params: Promise.resolve({ slug: PRODUCT_ID }),
    });
    assert.equal(
      bodyThrowRes.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    await assertSanitizedInternalError(
      bodyThrowRes,
      'social-link POST throwing body stream'
    );
  });
});
