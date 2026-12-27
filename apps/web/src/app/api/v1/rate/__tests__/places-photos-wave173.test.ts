import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import {
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  validatePlacePhotoPostgrestEnvelope as realValidatePlacePhotoPostgrestEnvelope,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as placesPhotosRoute from '../places/[id]/photos/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115701';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5701';
const OWNER_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5701';
const ALLOWED_ORIGIN = 'https://rate.vn';

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'wave173@rate.vn',
    user: {
      id: userId,
      email: 'wave173@rate.vn',
      user_metadata: { display_name: 'Wave 173 Uploader' },
    } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

let cachedJpeg: Buffer | null = null;
async function getSampleJpeg(): Promise<Buffer> {
  if (!cachedJpeg) {
    cachedJpeg = await sharp({
      create: {
        width: 120,
        height: 90,
        channels: 3,
        background: { r: 64, g: 148, b: 112 },
      },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
  }
  return cachedJpeg;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    { ok: false, status: 400, error: { code: '23503' }, malformed: false },
    {}
  );
  revoke();
  return proxy;
}

function makeThrowingEnvelopeProxy(): unknown {
  return new Proxy(
    { ok: false, status: 400, error: { code: '23503' }, malformed: false },
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error(`proxy get(${String(prop)}) boom`);
      },
      getPrototypeOf() {
        throw new Error('proxy getPrototypeOf boom');
      },
      getOwnPropertyDescriptor() {
        throw new Error('proxy getOwnPropertyDescriptor boom');
      },
    }
  );
}

function makeContext(placeId: string = PLACE_ID): {
  params: Promise<{ id: string }>;
} {
  return { params: Promise.resolve({ id: placeId }) };
}

function assertSecurityHeaders(response: Response, label: string): void {
  assert.equal(
    response.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    response.headers.get('vary'),
    'Origin',
    `${label}: expected Vary: Origin`
  );
  assert.equal(
    response.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    response.headers.get('access-control-allow-origin'),
    ALLOWED_ORIGIN,
    `${label}: expected allowed CORS origin`
  );
}

async function makeValidUploadRequest(options?: {
  readonly source?: 'review' | 'owner';
}): Promise<NextRequest> {
  const bytes = new Uint8Array(await getSampleJpeg());
  const fd = new FormData();
  fd.set('rights_granted', 'true');
  fd.set('source', options?.source ?? 'review');
  fd.set(
    'file',
    new File([bytes as unknown as BlobPart], 'place-photo.jpg', {
      type: 'image/jpeg',
    })
  );
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
    {
      method: 'POST',
      headers: {
        origin: ALLOWED_ORIGIN,
        authorization: 'Bearer token-wave173',
      },
      body: fd,
    }
  );
}

interface RouteModuleStubs {
  placePhotos?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof placesPhotosRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../places/[id]/photos/route');
  const realPlacePhotos = require('@/server/rate/place-photos') as Record<
    string,
    unknown
  >;
  const realLogger = require('@/lib/logger') as Record<string, unknown>;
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
    if (req === '@/server/rate/place-photos' && stubs.placePhotos) {
      return { ...realPlacePhotos, ...stubs.placePhotos };
    }
    if (req === '@/lib/logger' && stubs.logger) {
      return { ...realLogger, ...stubs.logger };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../places/[id]/photos/route') as typeof placesPhotosRoute;
    await fn(isolatedRoute);
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    }
  }
}

interface RecordedLogEntry {
  readonly message: string;
  readonly meta?: Record<string, unknown>;
}

interface HarnessOptions {
  readonly insertBehavior?: (
    payload: Record<string, unknown>,
    rows: Map<string, Record<string, unknown>>
  ) => Promise<unknown> | unknown;
  readonly deleteBehavior?: (
    deletedId: string,
    rows: Map<string, Record<string, unknown>>
  ) => Promise<unknown> | unknown;
  readonly removeBehavior?: (paths: string[]) => Promise<unknown> | unknown;
}

function createRejectionHarness(opts: HarnessOptions = {}) {
  const events: string[] = [];
  const uploadedPathsSeen: string[] = [];
  const storageObjects = new Set<string>();
  const removedCalls: string[][] = [];
  const dbRows = new Map<string, Record<string, unknown>>();
  const deleteFilterIds: string[] = [];
  const insertedPayloads: Record<string, unknown>[] = [];
  let uploadIndex = 0;

  const adminClient = {
    schema(schemaName: string) {
      return {
        from(table: string) {
          let mode: 'select' | 'insert' | 'delete' = 'select';
          let insertPayload: Record<string, unknown> | null = null;
          const eqFilters: Array<[string, unknown]> = [];

          const builder: Record<string, unknown> = {
            select() {
              return builder;
            },
            insert(payload: Record<string, unknown>) {
              mode = 'insert';
              insertPayload = payload;
              return builder;
            },
            delete() {
              mode = 'delete';
              return builder;
            },
            eq(col: string, val: unknown) {
              eqFilters.push([col, val]);
              return builder;
            },
            async maybeSingle() {
              if (table === 'place_details') {
                return {
                  data: { master_id: PLACE_ID },
                  error: null,
                  status: 200,
                };
              }
              return { data: null, error: null, status: 200 };
            },
            async single() {
              if (
                schemaName === 'rate' &&
                table === 'place_photos' &&
                mode === 'insert' &&
                insertPayload
              ) {
                const photoId = String(insertPayload.id);
                insertedPayloads.push(insertPayload);
                events.push(`db:insert:${photoId}`);
                if (opts.insertBehavior) {
                  return await opts.insertBehavior(insertPayload, dbRows);
                }
                const row = {
                  ...insertPayload,
                  moderation_reason: null,
                  created_at: '2026-12-27T11:45:00.000Z',
                };
                dbRows.set(photoId, row);
                return { data: row, error: null, status: 201 };
              }
              return { data: null, error: null, status: 200 };
            },
            then(
              resolve: (val: unknown) => unknown,
              reject?: (err: unknown) => unknown
            ) {
              const run = async () => {
                if (
                  schemaName === 'rate' &&
                  table === 'place_photos' &&
                  mode === 'delete'
                ) {
                  const idFilter = eqFilters.find(([col]) => col === 'id');
                  const targetId = idFilter ? String(idFilter[1]) : '';
                  deleteFilterIds.push(targetId);
                  events.push(`db:delete:${targetId}`);
                  if (opts.deleteBehavior) {
                    return await opts.deleteBehavior(targetId, dbRows);
                  }
                  dbRows.delete(targetId);
                  return { data: null, error: null, status: 204 };
                }
                return { data: null, error: null, status: 200 };
              };
              return run().then(resolve, reject);
            },
          };

          return builder;
        },
      };
    },
    storage: {
      from() {
        return {
          async upload(path: string) {
            const idx = uploadIndex;
            uploadIndex += 1;
            uploadedPathsSeen.push(path);
            events.push(
              idx === 0
                ? `storage:upload:main:${path}`
                : `storage:upload:thumb:${path}`
            );
            storageObjects.add(path);
            return { data: { path }, error: null };
          },
          async remove(paths: string[]) {
            const copy = [...paths];
            removedCalls.push(copy);
            events.push(`storage:remove:${copy.join(',')}`);
            if (opts.removeBehavior) {
              return await opts.removeBehavior(copy);
            }
            for (const p of copy) {
              storageObjects.delete(p);
            }
            return { data: copy.map((name) => ({ name })), error: null };
          },
        };
      },
    },
  } as unknown as PlacePhotosAdminClient;

  return {
    adminClient,
    events,
    uploadedPathsSeen,
    storageObjects,
    removedCalls,
    dbRows,
    deleteFilterIds,
    insertedPayloads,
  };
}

function makeCaptureLogger() {
  const warns: RecordedLogEntry[] = [];
  const errors: RecordedLogEntry[] = [];
  return {
    warns,
    errors,
    stub: {
      createLogger: () => ({
        warn(message: string, meta?: Record<string, unknown>) {
          warns.push({ message, meta });
        },
        error(message: string, meta?: Record<string, unknown>) {
          errors.push({ message, meta });
        },
        info() {},
        debug() {},
      }),
    },
  };
}

function makeBasePlacePhotosStubs(
  adminClient: PlacePhotosAdminClient,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    authenticatePlacePhotoUser: async () => makeAuthOk(),
    checkPlacePhotoUploadRateLimit: () => ({
      allowed: true,
      limit: 20,
      remaining: 19,
      resetSeconds: 600,
      retryAfterSeconds: 600,
    }),
    getPlacePhotosAdminClient: () => adminClient,
    checkPlaceExists: async () => ({
      exists: true,
      schemaUnavailable: false,
    }),
    verifyVerifiedPlaceOwner: async () => ({
      ok: true,
      isOwner: true,
    }),
    ...overrides,
  };
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL =
    'https://gulptwduchsjcsbndmua.supabase.co';
  resetPlacePhotosTestOverrides();
  resetPlacePhotoRateLimitersForTests();
});

afterEach(() => {
  resetPlacePhotosTestOverrides();
  resetPlacePhotoRateLimitersForTests();
});

describe('Wave 173: definitive DB insert rejection storage cleanup (DOS/Rate#5701)', () => {
  it('keeps route exports strictly OPTIONS, GET, and POST with zero helper exports', () => {
    assert.deepEqual(Object.keys(placesPhotosRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
    ]);
  });

  describe('1. Definitive DB rejections skip doomed DB DELETE and clean up uploaded Storage blobs directly', () => {
    const definitiveCases: ReadonlyArray<{
      readonly label: string;
      readonly rawInsert: Record<string, unknown>;
      readonly expectedStatus: number;
      readonly expectedCode: string;
    }> = [
      {
        label: 'schema_unavailable 42P01 with status omitted (null)',
        rawInsert: {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.place_photos" does not exist',
          },
        },
        expectedStatus: 503,
        expectedCode: 'schema_unavailable',
      },
      {
        label: 'schema_unavailable PGRST205 with HTTP 404',
        rawInsert: {
          data: null,
          error: {
            code: 'PGRST205',
            message: 'Could not find the table rate.place_photos',
          },
          status: 404,
        },
        expectedStatus: 503,
        expectedCode: 'schema_unavailable',
      },
      {
        label: 'schema_unavailable 42703 undefined column with HTTP 400',
        rawInsert: {
          data: null,
          error: {
            code: '42703',
            message: 'column place_photos.thumb_storage_path does not exist',
          },
          status: 400,
        },
        expectedStatus: 503,
        expectedCode: 'schema_unavailable',
      },
      {
        label: 'HTTP 400 check constraint violation (23514)',
        rawInsert: {
          data: null,
          error: {
            code: '23514',
            message: 'new row violates check constraint',
          },
          status: 400,
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'HTTP 401 unauthorized PostgREST error',
        rawInsert: {
          data: null,
          error: {
            code: 'PGRST301',
            message: 'JWT expired',
          },
          status: 401,
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'HTTP 403 RLS / permission denied (42501)',
        rawInsert: {
          data: null,
          error: {
            code: '42501',
            message: 'new row violates row-level security policy',
          },
          status: 403,
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'HTTP 409 foreign key constraint violation (23503)',
        rawInsert: {
          data: null,
          error: {
            code: '23503',
            message:
              'insert or update on table violates foreign key constraint',
          },
          status: 409,
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'HTTP 422 invalid input syntax (22P02)',
        rawInsert: {
          data: null,
          error: {
            code: '22P02',
            message: 'invalid input syntax for type uuid',
          },
          status: 422,
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
    ];

    it('never issues a DB DELETE and always removes [mainPath, thumbPath] even when DELETE would fail', async () => {
      for (const tc of definitiveCases) {
        const harness = createRejectionHarness({
          insertBehavior: () => tc.rawInsert,
          // Simulate a doomed DELETE (same missing table / RLS error) that would have leaked blobs previously.
          deleteBehavior: () => tc.rawInsert,
        });

        await withStubbedRouteDeps(
          { placePhotos: makeBasePlacePhotosStubs(harness.adminClient) },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, tc.expectedStatus, tc.label);
            assertSecurityHeaders(res, tc.label);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              tc.expectedCode,
              tc.label
            );

            assert.equal(
              harness.deleteFilterIds.length,
              0,
              `must skip doomed DB DELETE on ${tc.label}`
            );
            assert.equal(
              harness.uploadedPathsSeen.length,
              2,
              `expected main and thumb upload paths on ${tc.label}`
            );
            assert.equal(
              harness.removedCalls.length,
              1,
              `must invoke storage.remove once on ${tc.label}`
            );
            assert.deepEqual(
              harness.removedCalls[0],
              harness.uploadedPathsSeen,
              `must remove both [mainPath, thumbPath] on ${tc.label}`
            );
            assert.equal(
              harness.storageObjects.size,
              0,
              `storage must have zero leaked blobs on ${tc.label}`
            );
          }
        );
      }
    });

    it('still returns canonical error response if storage.remove throws during definitive rejection cleanup', async () => {
      const harness = createRejectionHarness({
        insertBehavior: () => ({
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.place_photos" does not exist',
          },
        }),
        removeBehavior: () => {
          throw new Error('storage remove transient error');
        },
      });

      await withStubbedRouteDeps(
        { placePhotos: makeBasePlacePhotosStubs(harness.adminClient) },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 503);
          assertSecurityHeaders(
            res,
            'definitive rejection + storage remove throw'
          );
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'schema_unavailable'
          );
          assert.equal(harness.deleteFilterIds.length, 0);
          assert.equal(harness.removedCalls.length, 1);
          assert.deepEqual(harness.removedCalls[0], harness.uploadedPathsSeen);
        }
      );
    });
  });

  describe('2. Ambiguous insert outcomes still run DB DELETE first and preserve Storage on DELETE failure', () => {
    const ambiguousRawInsertCases: ReadonlyArray<{
      readonly label: string;
      readonly rawInsert: unknown;
      readonly expectedStatus: number;
      readonly expectedCode: string;
    }> = [
      {
        label: 'status null with non-schema DB error',
        rawInsert: {
          data: null,
          error: { code: '57014', message: 'statement timeout' },
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'status null with constraint error (missing HTTP status)',
        rawInsert: {
          data: null,
          error: { code: '23505', message: 'duplicate key value' },
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'status 0 transport failure with error',
        rawInsert: {
          data: null,
          error: { message: 'network drop' },
          status: 0,
        },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'status 0 error-less transport failure',
        rawInsert: { data: null, error: null, status: 0 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'status 408 request timeout with error',
        rawInsert: {
          data: null,
          error: { message: 'Request Timeout' },
          status: 408,
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'status 408 request timeout even with forged schema error code',
        rawInsert: {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.place_photos" does not exist',
          },
          status: 408,
        },
        expectedStatus: 503,
        expectedCode: 'schema_unavailable',
      },
      {
        label: 'status 429 rate limit with error',
        rawInsert: {
          data: null,
          error: { message: 'Too Many Requests' },
          status: 429,
        },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'status 429 error-less rate limit',
        rawInsert: { data: null, error: null, status: 429 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'status 500 internal server error',
        rawInsert: {
          data: null,
          error: { code: 'XX000', message: 'internal database error' },
          status: 500,
        },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'status 502 bad gateway',
        rawInsert: { data: null, error: null, status: 502 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'status 503 service unavailable',
        rawInsert: { data: null, error: null, status: 503 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'status 504 gateway timeout with error',
        rawInsert: {
          data: null,
          error: { message: 'upstream timed out' },
          status: 504,
        },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'error-less HTTP 400 (errorLessNon2xx === true)',
        rawInsert: { data: null, error: null, status: 400 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'error-less HTTP 403 (errorLessNon2xx === true)',
        rawInsert: { data: null, error: null, status: 403 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'error-less HTTP 404 (errorLessNon2xx === true)',
        rawInsert: { data: null, error: null, status: 404 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'error-less HTTP 409 (errorLessNon2xx === true)',
        rawInsert: { data: null, error: null, status: 409 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'error-less HTTP 422 (errorLessNon2xx === true)',
        rawInsert: { data: null, error: null, status: 422 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label:
          'HTTP 409 unique violation (23505) preserves delete-first safety',
        rawInsert: {
          data: null,
          error: {
            code: '23505',
            message: 'duplicate key value violates unique constraint',
          },
          status: 409,
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'HTTP 400 with nested outage error.status 503',
        rawInsert: {
          data: null,
          error: { status: 503, message: 'upstream unavailable' },
          status: 400,
        },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'HTTP 400 with nested timeout error.status 408',
        rawInsert: {
          data: null,
          error: { status: 408, message: 'request timeout' },
          status: 400,
        },
        expectedStatus: 500,
        expectedCode: 'DB_INSERT_FAILED',
      },
      {
        label: 'malformed null raw insert envelope',
        rawInsert: null,
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'malformed empty raw insert envelope',
        rawInsert: {},
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'malformed array raw insert envelope',
        rawInsert: [],
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'malformed -0 status raw insert envelope',
        rawInsert: { data: null, error: { code: '23503' }, status: -0 },
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
      {
        label: 'malformed revoked proxy raw insert envelope (throws on await)',
        rawInsert: makeRevokedProxy(),
        expectedStatus: 500,
        expectedCode: 'INTERNAL_ERROR',
      },
      {
        label: 'malformed throwing proxy raw insert envelope',
        rawInsert: makeThrowingEnvelopeProxy(),
        expectedStatus: 503,
        expectedCode: 'QUERY_FAILED',
      },
    ];

    it('preserves Storage objects and logs photoId when DB DELETE fails on ambiguous insert outcomes', async () => {
      for (const tc of ambiguousRawInsertCases) {
        const logger = makeCaptureLogger();
        const harness = createRejectionHarness({
          insertBehavior: (payload, rows) => {
            rows.set(String(payload.id), { ...payload });
            return tc.rawInsert;
          },
          deleteBehavior: () => ({
            data: null,
            error: { code: '57014', message: 'delete statement timeout' },
            status: 503,
          }),
        });

        await withStubbedRouteDeps(
          {
            placePhotos: makeBasePlacePhotosStubs(harness.adminClient),
            logger: logger.stub,
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, tc.expectedStatus, tc.label);
            assertSecurityHeaders(res, tc.label);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              tc.expectedCode,
              tc.label
            );

            const photoId = String(harness.insertedPayloads[0]?.id);
            assert.deepEqual(
              harness.deleteFilterIds,
              [photoId],
              `must attempt DB DELETE on ambiguous case: ${tc.label}`
            );
            assert.equal(
              harness.removedCalls.length,
              0,
              `must preserve Storage blobs when DB DELETE fails on ${tc.label}`
            );
            assert.equal(
              harness.storageObjects.size,
              2,
              `both Storage blobs must remain preserved on ${tc.label}`
            );
            assert.ok(
              logger.warns.some((w) => w.meta?.photoId === photoId),
              `must log photoId warning for reconciliation on ${tc.label}`
            );
          }
        );
      }
    });

    it('runs DB DELETE strictly before Storage cleanup when DB DELETE succeeds on ambiguous outcomes', async () => {
      for (const tc of [
        {
          label: 'status 408 timeout',
          rawInsert: {
            data: null,
            error: { message: 'Request Timeout' },
            status: 408,
          },
        },
        {
          label: 'status 429 rate limit',
          rawInsert: {
            data: null,
            error: { message: 'Too Many Requests' },
            status: 429,
          },
        },
        {
          label: 'status 503 outage',
          rawInsert: { data: null, error: null, status: 503 },
        },
        {
          label: 'error-less 400',
          rawInsert: { data: null, error: null, status: 400 },
        },
      ]) {
        const harness = createRejectionHarness({
          insertBehavior: (payload, rows) => {
            rows.set(String(payload.id), { ...payload });
            return tc.rawInsert;
          },
        });

        await withStubbedRouteDeps(
          { placePhotos: makeBasePlacePhotosStubs(harness.adminClient) },
          async (route) => {
            await route.POST(await makeValidUploadRequest(), makeContext());
            const photoId = String(harness.insertedPayloads[0]?.id);
            assert.deepEqual(harness.deleteFilterIds, [photoId], tc.label);
            assert.equal(harness.dbRows.size, 0, tc.label);
            assert.equal(harness.removedCalls.length, 1, tc.label);
            assert.deepEqual(
              harness.removedCalls[0],
              harness.uploadedPathsSeen,
              tc.label
            );
            assert.equal(harness.storageObjects.size, 0, tc.label);

            const deleteIdx = harness.events.findIndex((e) =>
              e.startsWith('db:delete:')
            );
            const removeIdx = harness.events.findIndex((e) =>
              e.startsWith('storage:remove:')
            );
            assert.ok(
              deleteIdx >= 0 && removeIdx > deleteIdx,
              `db:delete (${deleteIdx}) must execute BEFORE storage:remove (${removeIdx}) on ${tc.label}`
            );
          }
        );
      }
    });
  });

  describe('3. Guarding against malformed validator envelopes, throwing getters, and prototype pollution', () => {
    it('fails closed (runs DB DELETE and preserves Storage on DELETE failure) for hostile validator envelopes', async () => {
      const hostileValidatorEnvelopes: ReadonlyArray<{
        readonly label: string;
        readonly envelope: unknown;
      }> = [
        { label: 'validator returns null (insertOk === null)', envelope: null },
        {
          label: 'validator returns empty object (insertOk === null)',
          envelope: {},
        },
        {
          label: 'validator returns non-boolean ok (insertOk === null)',
          envelope: { ok: 'false', status: 400, error: { code: '23503' } },
        },
        {
          label: 'validator returns revoked proxy',
          envelope: makeRevokedProxy(),
        },
        {
          label: 'validator returns throwing proxy',
          envelope: makeThrowingEnvelopeProxy(),
        },
        {
          label: 'validator returns own __proto__ polluted envelope',
          envelope: JSON.parse(
            '{"__proto__":{"polluted":true},"ok":false,"status":400,"error":{"code":"23503"},"malformed":false,"errorLessNon2xx":false}'
          ),
        },
        {
          label: 'validator returns malformed: true with 400',
          envelope: {
            ok: false,
            status: 400,
            error: { code: '23503' },
            malformed: true,
            errorLessNon2xx: false,
          },
        },
        {
          label: 'validator returns non-boolean malformed',
          envelope: {
            ok: false,
            status: 400,
            error: { code: '23503' },
            malformed: 'false',
            errorLessNon2xx: false,
          },
        },
        {
          label: 'validator returns errorLessNon2xx: true with 400',
          envelope: {
            ok: false,
            status: 400,
            error: new Error('http 400'),
            malformed: false,
            errorLessNon2xx: true,
          },
        },
        {
          label: 'validator returns null error with 400',
          envelope: {
            ok: false,
            status: 400,
            error: null,
            malformed: false,
            errorLessNon2xx: false,
          },
        },
        {
          label: 'validator returns throwing malformed getter',
          envelope: Object.defineProperty(
            {
              ok: false,
              status: 400,
              error: { code: '23503' },
              errorLessNon2xx: false,
            },
            'malformed',
            {
              enumerable: true,
              get() {
                throw new Error('malformed getter boom');
              },
            }
          ),
        },
        {
          label: 'validator returns throwing errorLessNon2xx getter',
          envelope: Object.defineProperty(
            {
              ok: false,
              status: 400,
              error: { code: '23503' },
              malformed: false,
            },
            'errorLessNon2xx',
            {
              enumerable: true,
              get() {
                throw new Error('errorLessNon2xx getter boom');
              },
            }
          ),
        },
        {
          label: 'validator returns throwing error getter',
          envelope: Object.defineProperty(
            {
              ok: false,
              status: 400,
              malformed: false,
              errorLessNon2xx: false,
            },
            'error',
            {
              enumerable: true,
              get() {
                throw new Error('error getter boom');
              },
            }
          ),
        },
        {
          label: 'validator returns throwing status getter with schema error',
          envelope: Object.defineProperty(
            {
              ok: false,
              error: {
                code: '42P01',
                message: 'relation "rate.place_photos" does not exist',
              },
              malformed: false,
              errorLessNon2xx: false,
            },
            'status',
            {
              enumerable: true,
              get() {
                throw new Error('status getter boom');
              },
            }
          ),
        },
        {
          label: 'validator returns throwing error.code getter',
          envelope: {
            ok: false,
            status: 400,
            error: Object.defineProperty(
              { message: 'constraint error' },
              'code',
              {
                enumerable: true,
                get() {
                  throw new Error('error.code getter boom');
                },
              }
            ),
            malformed: false,
            errorLessNon2xx: false,
          },
        },
        {
          label: 'validator returns throwing error.status getter',
          envelope: {
            ok: false,
            status: 400,
            error: Object.defineProperty({ code: '23503' }, 'status', {
              enumerable: true,
              get() {
                throw new Error('error.status getter boom');
              },
            }),
            malformed: false,
            errorLessNon2xx: false,
          },
        },
      ];

      for (const tc of hostileValidatorEnvelopes) {
        let validateCalls = 0;
        const harness = createRejectionHarness({
          deleteBehavior: () => ({
            data: null,
            error: { code: '57014', message: 'delete failed' },
            status: 503,
          }),
        });

        await withStubbedRouteDeps(
          {
            placePhotos: makeBasePlacePhotosStubs(harness.adminClient, {
              validatePlacePhotoPostgrestEnvelope(
                raw: unknown,
                opts: { readonly expectArray: boolean | null }
              ) {
                validateCalls += 1;
                if (validateCalls === 1) {
                  return tc.envelope;
                }
                return realValidatePlacePhotoPostgrestEnvelope(
                  raw,
                  opts as { readonly expectArray: null }
                );
              },
            }),
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.ok(
              res.status === 500 || res.status === 503,
              `${tc.label}: expected 500 or 503, got ${res.status}`
            );
            assertSecurityHeaders(res, tc.label);
            const photoId = String(harness.insertedPayloads[0]?.id);
            assert.deepEqual(
              harness.deleteFilterIds,
              [photoId],
              `must fail closed and attempt DB DELETE on ${tc.label}`
            );
            assert.equal(
              harness.removedCalls.length,
              0,
              `must preserve Storage blobs when DB DELETE fails on ${tc.label}`
            );
            assert.equal(harness.storageObjects.size, 2, tc.label);
          }
        );
      }
    });
  });

  describe('4. Post-insert !photoItem and outer catch block retain delete-first safety', () => {
    it('runs DB DELETE first and preserves Storage on DELETE failure when !photoItem', async () => {
      const logger = makeCaptureLogger();
      const harness = createRejectionHarness({
        deleteBehavior: () => ({
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 503,
        }),
      });

      await withStubbedRouteDeps(
        {
          placePhotos: makeBasePlacePhotosStubs(harness.adminClient, {
            authenticatePlacePhotoUser: async () => makeAuthOk(OWNER_USER_ID),
            toPlacePhotoApiItem: () => null,
          }),
          logger: logger.stub,
        },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest({ source: 'owner' }),
            makeContext()
          );
          assert.equal(res.status, 503);
          assertSecurityHeaders(res, '!photoItem delete failure');
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'QUERY_FAILED'
          );
          const photoId = String(harness.insertedPayloads[0]?.id);
          assert.deepEqual(harness.deleteFilterIds, [photoId]);
          assert.equal(harness.dbRows.has(photoId), true);
          assert.equal(harness.removedCalls.length, 0);
          assert.equal(harness.storageObjects.size, 2);
          assert.ok(logger.warns.some((w) => w.meta?.photoId === photoId));
        }
      );
    });

    it('runs DB DELETE first and preserves Storage on DELETE failure when insert throws to outer catch', async () => {
      const harness = createRejectionHarness({
        insertBehavior: (payload, rows) => {
          rows.set(String(payload.id), { ...payload });
          throw new Error('ECONNRESET after commit');
        },
        deleteBehavior: () => ({
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 503,
        }),
      });

      await withStubbedRouteDeps(
        { placePhotos: makeBasePlacePhotosStubs(harness.adminClient) },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'outer catch delete failure');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
          const photoId = String(harness.insertedPayloads[0]?.id);
          assert.deepEqual(harness.deleteFilterIds, [photoId]);
          assert.equal(harness.dbRows.has(photoId), true);
          assert.equal(harness.removedCalls.length, 0);
          assert.equal(harness.storageObjects.size, 2);
        }
      );
    });
  });

  describe('5. Positive control: successful insert keeps DB row and Storage objects untouched', () => {
    it('returns 201 and invokes neither DB DELETE nor Storage remove on success', async () => {
      const harness = createRejectionHarness();
      await withStubbedRouteDeps(
        {
          placePhotos: makeBasePlacePhotosStubs(harness.adminClient, {
            authenticatePlacePhotoUser: async () => makeAuthOk(OWNER_USER_ID),
          }),
        },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest({ source: 'owner' }),
            makeContext()
          );
          assert.equal(res.status, 201);
          assertSecurityHeaders(res, 'POST 201 positive control');
          const json = (await res.json()) as {
            ok: boolean;
            data: { photo: { id: string; status: string } };
          };
          assert.equal(json.ok, true);
          assert.equal(json.data.photo.status, 'approved');
          assert.equal(harness.dbRows.size, 1);
          assert.equal(harness.storageObjects.size, 2);
          assert.equal(harness.deleteFilterIds.length, 0);
          assert.equal(harness.removedCalls.length, 0);
        }
      );
    });
  });
});
