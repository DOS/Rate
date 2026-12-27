import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import {
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as placesPhotosRoute from '../places/[id]/photos/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115675';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5675';
const OWNER_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5675';
const ALLOWED_ORIGIN = 'https://rate.vn';

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'wave171@rate.vn',
    user: {
      id: userId,
      email: 'wave171@rate.vn',
      user_metadata: { display_name: 'Wave 171 Uploader' },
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
        background: { r: 42, g: 118, b: 164 },
      },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
  }
  return cachedJpeg;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    { data: null, error: null, status: 200 },
    {}
  );
  revoke();
  return proxy;
}

function makeThrowingEnvelopeProxy(): unknown {
  return new Proxy(
    { data: null, error: null, status: 200 },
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
    new File([bytes as unknown as BlobPart], 'cafe.jpg', {
      type: 'image/jpeg',
    })
  );
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
    {
      method: 'POST',
      headers: {
        origin: ALLOWED_ORIGIN,
        authorization: 'Bearer token-wave171',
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
  readonly mainUploadBehavior?: (path: string) => Promise<unknown> | unknown;
  readonly thumbUploadBehavior?: (path: string) => Promise<unknown> | unknown;
  readonly insertBehavior?: (
    payload: Record<string, unknown>,
    rows: Map<string, Record<string, unknown>>
  ) => Promise<unknown> | unknown;
  readonly deleteBehavior?: (
    deletedId: string,
    rows: Map<string, Record<string, unknown>>
  ) => Promise<unknown> | unknown;
  readonly omitDeleteMethod?: boolean;
}

function createRollbackHarness(opts: HarnessOptions = {}) {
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
                  created_at: '2026-12-27T10:30:00.000Z',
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

          if (!opts.omitDeleteMethod) {
            builder.delete = () => {
              mode = 'delete';
              return builder;
            };
          }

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
            if (idx === 0 && opts.mainUploadBehavior) {
              return await opts.mainUploadBehavior(path);
            }
            if (idx === 1 && opts.thumbUploadBehavior) {
              return await opts.thumbUploadBehavior(path);
            }
            return { data: { path }, error: null };
          },
          async remove(paths: string[]) {
            const copy = [...paths];
            removedCalls.push(copy);
            events.push(`storage:remove:${copy.join(',')}`);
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

describe('Wave 171: place photos rollback ordering and pre-upload path tracking (DOS/Rate#5675)', () => {
  it('exports strictly OPTIONS, GET, and POST with zero helper exports', () => {
    assert.deepEqual(Object.keys(placesPhotosRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
    ]);
  });

  describe('1. Pre-upload path tracking and Storage cleanup on upload errors, throws, and malformed envelopes', () => {
    it('tracks storagePath BEFORE main upload and cleans it up on error or malformed envelope without touching DB', async () => {
      const mainFailureEnvelopes: ReadonlyArray<{
        readonly label: string;
        readonly result: unknown;
      }> = [
        {
          label: 'storage error object',
          result: { data: null, error: { message: 'upstream timeout' } },
        },
        { label: 'null envelope', result: null },
        { label: 'empty envelope', result: {} },
        { label: 'array envelope', result: [] },
        { label: 'throwing proxy', result: makeThrowingEnvelopeProxy() },
        {
          label: 'own __proto__ envelope',
          result: JSON.parse(
            '{"__proto__":{"polluted":true},"data":{"path":"a"},"error":null}'
          ),
        },
      ];

      for (const tc of mainFailureEnvelopes) {
        const harness = createRollbackHarness({
          mainUploadBehavior: () => tc.result,
        });
        await withStubbedRouteDeps(
          { placePhotos: makeBasePlacePhotosStubs(harness.adminClient) },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, 502, tc.label);
            assertSecurityHeaders(res, `main upload ${tc.label}`);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'STORAGE_UPLOAD_FAILED',
              tc.label
            );
            assert.equal(harness.uploadedPathsSeen.length, 1, tc.label);
            assert.equal(harness.removedCalls.length, 1, tc.label);
            assert.deepEqual(
              harness.removedCalls[0],
              [harness.uploadedPathsSeen[0]],
              `must clean up main storagePath on ${tc.label}`
            );
            assert.equal(harness.storageObjects.size, 0, tc.label);
            assert.equal(
              harness.deleteFilterIds.length,
              0,
              'must never issue DB delete when insertAttempted is false'
            );
          }
        );
      }
    });

    it('cleans up main storagePath in top-level catch when main upload throws after partial/ambiguous write', async () => {
      const harness = createRollbackHarness({
        mainUploadBehavior: () => {
          throw new Error('ECONNRESET during main upload');
        },
      });
      await withStubbedRouteDeps(
        { placePhotos: makeBasePlacePhotosStubs(harness.adminClient) },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'main upload throw');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
          assert.equal(harness.uploadedPathsSeen.length, 1);
          assert.equal(harness.removedCalls.length, 1);
          assert.deepEqual(harness.removedCalls[0], [
            harness.uploadedPathsSeen[0],
          ]);
          assert.equal(harness.storageObjects.size, 0);
          assert.equal(harness.deleteFilterIds.length, 0);
        }
      );
    });

    it('tracks thumbStoragePath BEFORE thumb upload and cleans up both paths on error, malformed envelope, or throw', async () => {
      const thumbFailureCases: ReadonlyArray<{
        readonly label: string;
        readonly expectedStatus: number;
        readonly expectedCode: string;
        readonly behavior: () => unknown;
      }> = [
        {
          label: 'thumb storage error',
          expectedStatus: 502,
          expectedCode: 'STORAGE_UPLOAD_FAILED',
          behavior: () => ({
            data: null,
            error: { message: 'thumb upload 502' },
          }),
        },
        {
          label: 'thumb malformed null',
          expectedStatus: 502,
          expectedCode: 'STORAGE_UPLOAD_FAILED',
          behavior: () => null,
        },
        {
          label: 'thumb throwing proxy',
          expectedStatus: 502,
          expectedCode: 'STORAGE_UPLOAD_FAILED',
          behavior: () => makeThrowingEnvelopeProxy(),
        },
        {
          label: 'thumb upload throws',
          expectedStatus: 500,
          expectedCode: 'INTERNAL_ERROR',
          behavior: () => {
            throw new Error('socket hang up during thumb upload');
          },
        },
      ];

      for (const tc of thumbFailureCases) {
        const harness = createRollbackHarness({
          thumbUploadBehavior: tc.behavior,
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
            assert.equal(harness.uploadedPathsSeen.length, 2, tc.label);
            assert.equal(harness.removedCalls.length, 1, tc.label);
            assert.deepEqual(
              harness.removedCalls[0],
              harness.uploadedPathsSeen,
              `must clean up both [storagePath, thumbStoragePath] on ${tc.label}`
            );
            assert.equal(harness.storageObjects.size, 0, tc.label);
            assert.equal(harness.deleteFilterIds.length, 0, tc.label);
          }
        );
      }
    });
  });

  describe('2. DB row rollback strictly BEFORE Storage cleanup on !insertOk, !photoItem, and catch', () => {
    it('deletes rate.place_photos by id = photoId FIRST and THEN removes Storage objects on !insertOk', async () => {
      const harness = createRollbackHarness({
        insertBehavior: (payload, rows) => {
          // Simulate ambiguous 503 after Postgres actually committed the approved owner row.
          rows.set(String(payload.id), { ...payload });
          return { data: null, error: null, status: 503 };
        },
      });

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
          assert.equal(res.status, 503);
          assertSecurityHeaders(res, '!insertOk rollback ordering');
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'QUERY_FAILED'
          );

          const photoId = String(harness.insertedPayloads[0]?.id);
          assert.ok(photoId.length > 0);
          assert.deepEqual(harness.deleteFilterIds, [photoId]);
          assert.equal(harness.dbRows.size, 0);
          assert.equal(harness.removedCalls.length, 1);
          assert.deepEqual(harness.removedCalls[0], harness.uploadedPathsSeen);
          assert.equal(harness.storageObjects.size, 0);

          const deleteIdx = harness.events.findIndex((e) =>
            e.startsWith('db:delete:')
          );
          const removeIdx = harness.events.findIndex((e) =>
            e.startsWith('storage:remove:')
          );
          assert.ok(deleteIdx >= 0, 'expected db:delete event');
          assert.ok(removeIdx >= 0, 'expected storage:remove event');
          assert.ok(
            deleteIdx < removeIdx,
            `db:delete (${deleteIdx}) must execute BEFORE storage:remove (${removeIdx})`
          );
        }
      );
    });

    it('deletes committed approved owner row FIRST and THEN removes Storage objects when !photoItem (toPlacePhotoApiItem returns null or throws)', async () => {
      for (const tc of [
        {
          label: 'toPlacePhotoApiItem returns null',
          toPlacePhotoApiItem: () => null,
        },
        {
          label: 'toPlacePhotoApiItem throws',
          toPlacePhotoApiItem: () => {
            throw new Error('serializer failure');
          },
        },
        {
          label: 'toPlacePhotoApiItem returns non-plain object',
          toPlacePhotoApiItem: () => new Date(),
        },
      ]) {
        const harness = createRollbackHarness();
        await withStubbedRouteDeps(
          {
            placePhotos: makeBasePlacePhotosStubs(harness.adminClient, {
              authenticatePlacePhotoUser: async () => makeAuthOk(OWNER_USER_ID),
              toPlacePhotoApiItem: tc.toPlacePhotoApiItem,
            }),
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest({ source: 'owner' }),
              makeContext()
            );
            assert.equal(res.status, 503, tc.label);
            assertSecurityHeaders(res, `!photoItem (${tc.label})`);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'QUERY_FAILED',
              tc.label
            );

            const photoId = String(harness.insertedPayloads[0]?.id);
            assert.equal(harness.insertedPayloads[0]?.status, 'approved');
            assert.deepEqual(harness.deleteFilterIds, [photoId], tc.label);
            assert.equal(
              harness.dbRows.size,
              0,
              `committed approved owner row must be deleted (${tc.label})`
            );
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
              `db:delete must happen strictly before storage:remove (${tc.label})`
            );
          }
        );
      }
    });

    it('deletes committed DB row FIRST and THEN removes Storage objects in top-level catch when insert rejects after commit', async () => {
      const harness = createRollbackHarness({
        insertBehavior: (payload, rows) => {
          // Simulate row committed on DB before network transport rejects.
          rows.set(String(payload.id), { ...payload });
          throw new Error('ECONNRESET after commit');
        },
      });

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
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'catch rollback ordering');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });

          const photoId = String(harness.insertedPayloads[0]?.id);
          assert.deepEqual(harness.deleteFilterIds, [photoId]);
          assert.equal(harness.dbRows.size, 0);
          assert.equal(harness.removedCalls.length, 1);
          assert.deepEqual(harness.removedCalls[0], harness.uploadedPathsSeen);
          assert.equal(harness.storageObjects.size, 0);

          const deleteIdx = harness.events.findIndex((e) =>
            e.startsWith('db:delete:')
          );
          const removeIdx = harness.events.findIndex((e) =>
            e.startsWith('storage:remove:')
          );
          assert.ok(deleteIdx >= 0 && removeIdx > deleteIdx);
        }
      );
    });
  });

  describe('3. Preserving Storage objects and logging photoId when DB row rollback fails or is ambiguous', () => {
    const deleteFailureModes: ReadonlyArray<{
      readonly label: string;
      readonly deleteBehavior?: () => unknown;
      readonly omitDeleteMethod?: boolean;
    }> = [
      {
        label: 'PostgREST error envelope',
        deleteBehavior: () => ({
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 500,
        }),
      },
      {
        label: 'error-less HTTP 503',
        deleteBehavior: () => ({ data: null, error: null, status: 503 }),
      },
      {
        label: 'error-less HTTP 0 transport failure',
        deleteBehavior: () => ({ data: null, error: null, status: 0 }),
      },
      {
        label: 'error-less HTTP 205',
        deleteBehavior: () => ({ data: null, error: null, status: 205 }),
      },
      {
        label: 'error-less HTTP 302',
        deleteBehavior: () => ({ data: null, error: null, status: 302 }),
      },
      {
        label: 'HTTP 429 rate limit',
        deleteBehavior: () => ({ data: null, error: null, status: 429 }),
      },
      {
        label: 'malformed null envelope',
        deleteBehavior: () => null,
      },
      {
        label: 'malformed empty envelope',
        deleteBehavior: () => ({}),
      },
      {
        label: 'revoked proxy envelope',
        deleteBehavior: () => makeRevokedProxy(),
      },
      {
        label: 'throwing proxy envelope',
        deleteBehavior: () => makeThrowingEnvelopeProxy(),
      },
      {
        label: 'delete rejects with network error',
        deleteBehavior: () => {
          throw new Error('delete transport failure');
        },
      },
      {
        label: 'missing delete method on builder',
        omitDeleteMethod: true,
      },
    ];

    it('preserves Storage objects and logs photoId on !photoItem whenever DB row delete fails or is ambiguous', async () => {
      for (const mode of deleteFailureModes) {
        const logger = makeCaptureLogger();
        const harness = createRollbackHarness({
          deleteBehavior: mode.deleteBehavior,
          omitDeleteMethod: mode.omitDeleteMethod,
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
            assert.equal(res.status, 503, mode.label);
            assertSecurityHeaders(res, `!photoItem preserve (${mode.label})`);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'QUERY_FAILED',
              mode.label
            );

            const photoId = String(harness.insertedPayloads[0]?.id);
            assert.equal(
              harness.dbRows.has(photoId),
              true,
              `committed row remains in DB (${mode.label})`
            );
            assert.equal(
              harness.removedCalls.length,
              0,
              `storage.remove MUST NOT run when DB delete failed (${mode.label})`
            );
            assert.equal(
              harness.storageObjects.size,
              2,
              `both Storage objects MUST be preserved (${mode.label})`
            );
            assert.ok(
              logger.warns.some((w) => w.meta?.photoId === photoId),
              `must log photoId for reconciliation (${mode.label})`
            );
          }
        );
      }
    });

    it('preserves Storage objects and logs photoId on !insertOk and top-level catch when DB row delete fails', async () => {
      // 1. !insertOk + delete failure
      const logger1 = makeCaptureLogger();
      const harness1 = createRollbackHarness({
        insertBehavior: (payload, rows) => {
          rows.set(String(payload.id), { ...payload });
          return { data: null, error: null, status: 503 };
        },
        deleteBehavior: () => ({
          data: null,
          error: { code: '57014', message: 'statement timeout' },
          status: 503,
        }),
      });
      await withStubbedRouteDeps(
        {
          placePhotos: makeBasePlacePhotosStubs(harness1.adminClient),
          logger: logger1.stub,
        },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 503);
          assertSecurityHeaders(res, '!insertOk preserve storage');
          const photoId = String(harness1.insertedPayloads[0]?.id);
          assert.equal(harness1.removedCalls.length, 0);
          assert.equal(harness1.storageObjects.size, 2);
          assert.ok(logger1.warns.some((w) => w.meta?.photoId === photoId));
        }
      );

      // 2. Top-level catch + delete throws + throwing logger -> still preserves Storage & returns sanitized 500
      const harness2 = createRollbackHarness({
        insertBehavior: (payload, rows) => {
          rows.set(String(payload.id), { ...payload });
          throw new Error('insert network drop');
        },
        deleteBehavior: () => {
          throw new Error('delete network drop');
        },
      });
      await withStubbedRouteDeps(
        {
          placePhotos: makeBasePlacePhotosStubs(harness2.adminClient),
          logger: {
            createLogger: () => ({
              warn() {
                throw new Error('warn exploded');
              },
              error() {
                throw new Error('error exploded');
              },
              info() {},
              debug() {},
            }),
            serializeError() {
              throw new Error('serializeError exploded');
            },
          },
        },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest({ source: 'owner' }),
            makeContext()
          );
          assert.equal(res.status, 500);
          assertSecurityHeaders(
            res,
            'catch preserve storage + throwing logger'
          );
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
          assert.equal(harness2.removedCalls.length, 0);
          assert.equal(harness2.storageObjects.size, 2);
          assert.equal(harness2.dbRows.size, 1);
        }
      );
    });
  });

  describe('4. Positive control: successful uploads keep DB row and Storage objects untouched', () => {
    it('returns 201 and invokes neither DB rollback nor Storage remove when insert and serialization succeed', async () => {
      const harness = createRollbackHarness();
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
          assertSecurityHeaders(res, 'POST owner upload 201');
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
