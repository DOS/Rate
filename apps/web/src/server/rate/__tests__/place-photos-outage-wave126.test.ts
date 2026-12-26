import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import sharp from 'sharp';
import {
  PLACE_PHOTO_REPORT_RATE_LIMIT,
  PLACE_PHOTO_UPLOAD_RATE_LIMIT,
  isSchemaUnavailableError,
  isSchemaUnavailablePlacePhotoFailure,
  placePhotoPostgrestFailureStatus,
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
  validatePlacePhotoPostgrestEnvelope,
  verifyVerifiedPlaceOwner,
  type PlacePhotosAdminClient,
} from '../place-photos';
import {
  GET as getAdminPhotos,
  PATCH as patchAdminPhoto,
} from '@/app/api/v1/rate/admin/place-photos/route';
import {
  GET as getPhotos,
  POST as postPhoto,
} from '@/app/api/v1/rate/places/[id]/photos/route';
import {
  DELETE as deletePhoto,
  PATCH as patchPhoto,
} from '@/app/api/v1/rate/places/[id]/photos/[photoId]/route';
import { POST as postReport } from '@/app/api/v1/rate/places/[id]/photos/[photoId]/report/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115078';
const ITEM_ID = '99999999-9999-4999-8999-999999995078';
const PHOTO_ID = '44444444-4444-4444-8444-444444445078';
const REVIEW_ID = '22222222-2222-4222-8222-222222225078';
const PRODUCT_ID = '33333333-3333-4333-8333-333333335078';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5078';
const ADMIN_SECRET = 'test-place-photos-wave126-secret-5078';

interface QueryContext {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly head: boolean;
  readonly terminal: 'single' | 'maybeSingle' | 'then';
}

function makeMockClient(
  handler: (ctx: QueryContext) => unknown,
  storageOverrides?: {
    readonly uploaded?: Set<string>;
    readonly removed?: string[][];
    readonly throwOnRemove?: boolean;
  }
): PlacePhotosAdminClient {
  const uploaded = storageOverrides?.uploaded ?? new Set<string>();
  const removed = storageOverrides?.removed ?? [];

  return {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
          let head = false;

          const exec = (terminal: 'single' | 'maybeSingle' | 'then') => {
            try {
              return Promise.resolve(handler({ table, op, head, terminal }));
            } catch (err) {
              return Promise.reject(err);
            }
          };

          const builder: Record<string, unknown> = {
            select(_cols: string, opts?: { head?: boolean }) {
              if (opts?.head) head = true;
              return builder;
            },
            insert() {
              op = 'insert';
              return builder;
            },
            update() {
              op = 'update';
              return builder;
            },
            delete() {
              op = 'delete';
              return builder;
            },
            eq: () => builder,
            gt: () => builder,
            in: () => builder,
            or: () => builder,
            order: () => builder,
            limit: () => builder,
            single: () => exec('single'),
            maybeSingle: () => exec('maybeSingle'),
            then: (
              resolve: (val: unknown) => unknown,
              reject?: (err: unknown) => unknown
            ) => exec('then').then(resolve, reject),
          };
          return builder;
        },
      };
    },
    storage: {
      from() {
        return {
          async upload(path: string) {
            uploaded.add(path);
            return { data: { path }, error: null };
          },
          async remove(paths: string[]) {
            removed.push([...paths]);
            if (storageOverrides?.throwOnRemove) {
              throw new Error('simulated storage cleanup failure');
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
}

function makeAuthStub(userId = USER_ID) {
  return async () => ({
    ok: true as const,
    userId,
    email: 'tester@example.com',
    user: {
      id: userId,
      email: 'tester@example.com',
      user_metadata: { display_name: 'Wave 126 Tester' },
    } as never,
    rateClient: {} as never,
  });
}

function makeValidPhotoRow(overrides?: Record<string, unknown>) {
  return {
    id: PHOTO_ID,
    place_id: PLACE_ID,
    uploader_id: USER_ID,
    uploader_display_name: 'Wave 126 Tester',
    source: 'owner',
    review_id: null,
    storage_path: `${PLACE_ID}/${PHOTO_ID}.webp`,
    thumb_storage_path: `${PLACE_ID}/${PHOTO_ID}_thumb.webp`,
    width: 240,
    height: 180,
    status: 'approved',
    is_primary: false,
    moderation_reason: null,
    report_count: 1,
    created_at: '2026-12-26T08:00:00.000Z',
    ...overrides,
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
        background: { r: 30, g: 120, b: 80 },
      },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
  }
  return cachedJpeg;
}

async function makeUploadRequest(fields?: {
  source?: 'review' | 'owner';
  reviewId?: string;
}): Promise<NextRequest> {
  const jpeg = await getSampleJpeg();
  const fd = new FormData();
  fd.set(
    'file',
    new File([new Uint8Array(jpeg)], 'photo.jpg', { type: 'image/jpeg' })
  );
  fd.set('rights_granted', 'true');
  fd.set('source', fields?.source ?? 'review');
  if (fields?.reviewId) {
    fd.set('review_id', fields.reviewId);
  }
  return new NextRequest(
    `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
    {
      method: 'POST',
      headers: { Authorization: 'Bearer token-126' },
      body: fd,
    }
  );
}

const OUTAGE_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly envelope: unknown;
}> = [
  {
    label: 'status 0 error-less',
    envelope: { data: null, error: null, status: 0 },
  },
  {
    label: 'status 0 poisoned 42P01',
    envelope: {
      data: null,
      error: {
        code: '42P01',
        message: 'relation "rate.place_photos" does not exist',
      },
      status: 0,
    },
  },
  { label: 'status 204', envelope: { data: null, error: null, status: 204 } },
  {
    label: 'status 429 error-less',
    envelope: { data: null, error: null, status: 429 },
  },
  {
    label: 'status 429 poisoned 42P01',
    envelope: {
      data: null,
      error: { code: '42P01', message: 'relation does not exist' },
      status: 429,
    },
  },
  {
    label: 'status 500 error-less',
    envelope: { data: null, error: null, status: 500 },
  },
  {
    label: 'status 502 error-less',
    envelope: { data: null, error: null, status: 502 },
  },
  {
    label: 'status 503 error-less',
    envelope: { data: null, error: null, status: 503 },
  },
  {
    label: 'status 503 poisoned PGRST205',
    envelope: {
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
      status: 503,
    },
  },
  {
    label: 'status 504 error-less',
    envelope: { data: null, error: null, status: 504 },
  },
  {
    label: 'error-less 403 gateway',
    envelope: { data: null, error: null, status: 403 },
  },
  {
    label: 'error-less 302 redirect',
    envelope: { data: null, error: null, status: 302 },
  },
  {
    label: 'malformed HTML string data',
    envelope: { data: '<html>502</html>', error: null, status: 200 },
  },
  { label: 'non-object envelope', envelope: '<html>503</html>' },
  { label: 'empty envelope object', envelope: {} },
];

const VOID_WRITE_OUTAGE_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly envelope: unknown;
}> = OUTAGE_ENVELOPES.filter((tc) => tc.label !== 'status 204');

describe('place-photos PostgREST envelope validation and outage hardening (DOS/Rate#5078)', () => {
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;
  const prevRevalidateSecret = process.env.RATE_REVALIDATE_SECRET;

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
    if (prevRevalidateSecret === undefined) {
      delete process.env.RATE_REVALIDATE_SECRET;
    } else {
      process.env.RATE_REVALIDATE_SECRET = prevRevalidateSecret;
    }
  });

  describe('validatePlacePhotoPostgrestEnvelope unit matrix', () => {
    it('rejects malformed envelopes, throwing getters, revoked proxies, invalid statuses, and unexpected shapes', () => {
      const revoked = Proxy.revocable(
        { data: [], error: null, status: 200 },
        {}
      );
      revoked.revoke();

      const throwingGetter = Object.defineProperty({}, 'data', {
        enumerable: true,
        get() {
          throw new Error('getter explosion');
        },
      });

      const malformedInputs: unknown[] = [
        null,
        undefined,
        '<html>bad gateway</html>',
        42,
        [],
        {},
        revoked.proxy,
        throwingGetter,
        { data: [], error: null, status: Number.NaN },
        { data: [], error: null, status: Number.POSITIVE_INFINITY },
        { data: [], error: null, status: 99 },
        { data: [], error: null, status: 600 },
        { data: [], error: null, status: 200.5 },
        { data: [], error: null, status: null },
        { data: [], error: null, status: '200 OK' },
        { data: { notAnArray: true }, error: null, status: 200 },
        { data: 'string-instead-of-array', error: null, status: 200 },
        { error: null, status: 200 },
      ];

      for (const input of malformedInputs) {
        const res = validatePlacePhotoPostgrestEnvelope(input, {
          expectArray: true,
        });
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.malformed, true);
          assert.equal(isSchemaUnavailablePlacePhotoFailure(res), false);
          assert.equal(placePhotoPostgrestFailureStatus(res), 503);
        }
      }

      // Single-row mode rejects arrays and primitives
      for (const badSingle of [
        { data: [], error: null, status: 200 },
        { data: '<html></html>', error: null, status: 200 },
        { data: 123, error: null, status: 200 },
      ]) {
        const res = validatePlacePhotoPostgrestEnvelope(badSingle, {
          expectArray: false,
        });
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.malformed, true);
          assert.equal(placePhotoPostgrestFailureStatus(res), 503);
        }
      }
    });

    it('enforces exact non-negative integer counts in expectCount mode and rejects 204/0/429/5xx', () => {
      const okZero = validatePlacePhotoPostgrestEnvelope(
        { data: null, count: 0, error: null, status: 200 },
        { expectCount: true }
      );
      assert.equal(okZero.ok, true);
      if (okZero.ok) {
        assert.equal(okZero.count, 0);
      }

      const okSix = validatePlacePhotoPostgrestEnvelope(
        { data: null, count: 6, error: null, status: 200 },
        { expectCount: true }
      );
      assert.equal(okSix.ok, true);
      if (okSix.ok) {
        assert.equal(okSix.count, 6);
      }

      const invalidCounts: unknown[] = [
        { data: null, count: null, error: null, status: 200 },
        { data: null, error: null, status: 200 },
        { data: null, count: '0', error: null, status: 200 },
        { data: null, count: -1, error: null, status: 200 },
        { data: null, count: 1.5, error: null, status: 200 },
        { data: null, count: Number.NaN, error: null, status: 200 },
        { data: '<html></html>', count: 0, error: null, status: 200 },
        { data: null, count: 0, error: null, status: 204 },
        { data: null, count: 0, error: null, status: 0 },
        { data: null, count: 0, error: null, status: 429 },
        { data: null, count: 0, error: null, status: 503 },
      ];

      for (const bad of invalidCounts) {
        const res = validatePlacePhotoPostgrestEnvelope(bad, {
          expectCount: true,
        });
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(placePhotoPostgrestFailureStatus(res), 503);
          assert.equal(isSchemaUnavailablePlacePhotoFailure(res), false);
        }
      }
    });

    it('accepts 204 and error-only success envelopes on void writes while rejecting outages and malformed data', () => {
      const ok204 = validatePlacePhotoPostgrestEnvelope(
        { data: null, error: null, status: 204 },
        { expectArray: null }
      );
      assert.equal(ok204.ok, true);

      const okErrorOnly = validatePlacePhotoPostgrestEnvelope(
        { error: null },
        { expectArray: null }
      );
      assert.equal(okErrorOnly.ok, true);

      for (const tc of VOID_WRITE_OUTAGE_ENVELOPES) {
        const res = validatePlacePhotoPostgrestEnvelope(tc.envelope, {
          expectArray: null,
        });
        assert.equal(res.ok, false, `void write must reject ${tc.label}`);
        if (!res.ok) {
          assert.equal(
            placePhotoPostgrestFailureStatus(res),
            503,
            `void write ${tc.label} must map to 503`
          );
        }
      }
    });

    it('preserves genuine schema_unavailable classification on non-outage responses and scrubs poisoned 5xx schema errors', () => {
      const res = validatePlacePhotoPostgrestEnvelope(
        {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.place_photos" does not exist',
          },
          status: 404,
        },
        { expectArray: true }
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(isSchemaUnavailablePlacePhotoFailure(res), true);
      }

      const poisoned503 = validatePlacePhotoPostgrestEnvelope(
        {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.place_photos" does not exist',
          },
          status: 503,
        },
        { expectArray: true }
      );
      assert.equal(poisoned503.ok, false);
      if (!poisoned503.ok) {
        assert.equal(isSchemaUnavailablePlacePhotoFailure(poisoned503), false);
        assert.equal(isSchemaUnavailableError(poisoned503.error), false);
        assert.equal(placePhotoPostgrestFailureStatus(poisoned503), 503);
      }
    });
  });

  describe('GET /api/v1/rate/places/[id]/photos outage propagation', () => {
    it('returns explicit 503 QUERY_FAILED instead of 200 [] on outages and malformed envelopes', async () => {
      for (const tc of OUTAGE_ENVELOPES) {
        setPlacePhotosTestOverrides({
          readClient: makeMockClient(() => tc.envelope),
        });

        const res = await getPhotos(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(res.status, 503, `GET photos (${tc.label}) must be 503`);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'QUERY_FAILED', `GET photos (${tc.label})`);
      }
    });
  });

  describe('POST /api/v1/rate/places/[id]/photos outage guards, 6-photo cap, cleanup, and RateLimit-Limit', () => {
    it('returns 503 PLACE_LOOKUP_FAILED when place_details hits outages instead of 404', async () => {
      for (const tc of OUTAGE_ENVELOPES) {
        resetPlacePhotoRateLimitersForTests();
        setPlacePhotosTestOverrides({
          authenticate: makeAuthStub(),
          adminClient: makeMockClient(() => tc.envelope),
        });

        const res = await postPhoto(await makeUploadRequest(), {
          params: Promise.resolve({ id: PLACE_ID }),
        });
        assert.equal(
          res.status,
          503,
          `place_details outage (${tc.label}) must be 503`
        );
        const json = (await res.json()) as { code: string };
        assert.equal(json.code, 'PLACE_LOOKUP_FAILED');
      }
    });

    it('returns 503 QUERY_FAILED on owner verification outages instead of 403', async () => {
      for (const failingTable of [
        'master_products',
        'business_claims',
      ] as const) {
        for (const tc of OUTAGE_ENVELOPES) {
          resetPlacePhotoRateLimitersForTests();
          const client = makeMockClient((ctx) => {
            if (ctx.table === 'place_details') {
              return {
                data: { master_id: PLACE_ID },
                error: null,
                status: 200,
              };
            }
            if (ctx.table === failingTable) {
              return tc.envelope;
            }
            if (ctx.table === 'master_products') {
              return { data: { item_id: ITEM_ID }, error: null, status: 200 };
            }
            return { data: [], error: null, status: 200 };
          });

          const helperRes = await verifyVerifiedPlaceOwner(
            client,
            PLACE_ID,
            USER_ID
          );
          assert.equal(helperRes.ok, false);
          if (!helperRes.ok) {
            assert.equal(helperRes.status, 503);
            assert.equal(helperRes.code, 'QUERY_FAILED');
          }

          setPlacePhotosTestOverrides({
            authenticate: makeAuthStub(),
            adminClient: client,
          });
          const res = await postPhoto(
            await makeUploadRequest({ source: 'owner' }),
            { params: Promise.resolve({ id: PLACE_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `owner verify ${failingTable} (${tc.label}) must be 503`
          );
          const json = (await res.json()) as { code: string };
          assert.equal(json.code, 'QUERY_FAILED');
        }
      }
    });

    it('returns 503 REVIEW_VERIFICATION_FAILED on review verification outages across all 4 tables', async () => {
      for (const failingTable of [
        'reviews',
        'master_products',
        'products',
        'review_authors',
      ] as const) {
        for (const tc of [
          OUTAGE_ENVELOPES[0]!, // status 0
          OUTAGE_ENVELOPES[2]!, // status 204
          OUTAGE_ENVELOPES[3]!, // status 429
          OUTAGE_ENVELOPES[7]!, // status 503
          OUTAGE_ENVELOPES[12]!, // malformed HTML
        ]) {
          resetPlacePhotoRateLimitersForTests();
          const client = makeMockClient((ctx) => {
            if (ctx.table === 'place_details') {
              return {
                data: { master_id: PLACE_ID },
                error: null,
                status: 200,
              };
            }
            if (ctx.table === failingTable) {
              return tc.envelope;
            }
            if (ctx.table === 'reviews') {
              return {
                data: { id: REVIEW_ID, item_id: null, product_id: PRODUCT_ID },
                error: null,
                status: 200,
              };
            }
            if (ctx.table === 'master_products') {
              return { data: { item_id: ITEM_ID }, error: null, status: 200 };
            }
            if (ctx.table === 'products') {
              return {
                data: { cluster_id: PLACE_ID, item_id: ITEM_ID },
                error: null,
                status: 200,
              };
            }
            return {
              data: { author_user_id: USER_ID },
              error: null,
              status: 200,
            };
          });

          setPlacePhotosTestOverrides({
            authenticate: makeAuthStub(),
            adminClient: client,
          });

          const res = await postPhoto(
            await makeUploadRequest({ source: 'review', reviewId: REVIEW_ID }),
            { params: Promise.resolve({ id: PLACE_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `review verify ${failingTable} (${tc.label}) must be 503`
          );
          const json = (await res.json()) as { code: string };
          assert.equal(json.code, 'REVIEW_VERIFICATION_FAILED');
        }
      }
    });

    it('blocks uploads with 503 QUERY_FAILED when 6-photo count query suffers outage or null/malformed count', async () => {
      const countFailureCases: ReadonlyArray<{
        readonly label: string;
        readonly envelope: unknown;
      }> = [
        ...OUTAGE_ENVELOPES,
        {
          label: 'status 200 with count null',
          envelope: { data: null, count: null, error: null, status: 200 },
        },
        {
          label: 'status 200 with count missing',
          envelope: { data: null, error: null, status: 200 },
        },
        {
          label: 'status 200 with string count',
          envelope: { data: null, count: '0', error: null, status: 200 },
        },
        {
          label: 'status 204 with count 0',
          envelope: { data: null, count: 0, error: null, status: 204 },
        },
        {
          label: 'status 503 with count 0',
          envelope: { data: null, count: 0, error: null, status: 503 },
        },
      ];

      for (const tc of countFailureCases) {
        resetPlacePhotoRateLimitersForTests();
        const uploaded = new Set<string>();
        const client = makeMockClient(
          (ctx) => {
            if (ctx.table === 'place_details') {
              return {
                data: { master_id: PLACE_ID },
                error: null,
                status: 200,
              };
            }
            if (ctx.table === 'reviews') {
              return {
                data: { id: REVIEW_ID, item_id: ITEM_ID, product_id: null },
                error: null,
                status: 200,
              };
            }
            if (ctx.table === 'master_products') {
              return { data: { item_id: ITEM_ID }, error: null, status: 200 };
            }
            if (ctx.table === 'review_authors') {
              return {
                data: { author_user_id: USER_ID },
                error: null,
                status: 200,
              };
            }
            if (ctx.table === 'place_photos' && ctx.head) {
              return tc.envelope;
            }
            return { data: makeValidPhotoRow(), error: null, status: 201 };
          },
          { uploaded }
        );

        setPlacePhotosTestOverrides({
          authenticate: makeAuthStub(),
          adminClient: client,
        });

        const res = await postPhoto(
          await makeUploadRequest({ source: 'review', reviewId: REVIEW_ID }),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(
          res.status,
          503,
          `6-photo cap count (${tc.label}) must return 503`
        );
        const json = (await res.json()) as { code: string };
        assert.equal(json.code, 'QUERY_FAILED', tc.label);
        assert.equal(
          uploaded.size,
          0,
          `must never upload Storage objects when count check fails (${tc.label})`
        );
      }

      // Healthy count=6 still enforces 400 MAX_PHOTOS_EXCEEDED
      resetPlacePhotoRateLimitersForTests();
      const capClient = makeMockClient((ctx) => {
        if (ctx.table === 'place_details') {
          return { data: { master_id: PLACE_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'reviews') {
          return {
            data: { id: REVIEW_ID, item_id: ITEM_ID, product_id: null },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'master_products') {
          return { data: { item_id: ITEM_ID }, error: null, status: 200 };
        }
        if (ctx.table === 'review_authors') {
          return {
            data: { author_user_id: USER_ID },
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'place_photos' && ctx.head) {
          return { data: null, count: 6, error: null, status: 200 };
        }
        return { data: null, error: null, status: 200 };
      });
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: capClient,
      });
      const capRes = await postPhoto(
        await makeUploadRequest({ source: 'review', reviewId: REVIEW_ID }),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assert.equal(capRes.status, 400);
      assert.equal(
        ((await capRes.json()) as { code: string }).code,
        'MAX_PHOTOS_EXCEEDED'
      );
    });

    it('cleans up uploaded Storage objects and returns 503 when POST metadata insert returns outage or invalid envelope', async () => {
      const insertFailureCases: ReadonlyArray<{
        readonly label: string;
        readonly envelope: unknown;
        readonly throwOnRemove?: boolean;
      }> = [
        ...OUTAGE_ENVELOPES,
        {
          label: 'status 200 null row',
          envelope: { data: null, error: null, status: 200 },
        },
        {
          label: 'status 201 incomplete row missing storage_path',
          envelope: {
            data: { id: PHOTO_ID, place_id: PLACE_ID },
            error: null,
            status: 201,
          },
        },
        {
          label: 'status 503 with cleanup throw',
          envelope: { data: null, error: null, status: 503 },
          throwOnRemove: true,
        },
      ];

      for (const tc of insertFailureCases) {
        resetPlacePhotoRateLimitersForTests();
        const uploaded = new Set<string>();
        const removed: string[][] = [];

        const client = makeMockClient(
          (ctx) => {
            if (ctx.table === 'place_details') {
              return {
                data: { master_id: PLACE_ID },
                error: null,
                status: 200,
              };
            }
            if (ctx.table === 'place_photos' && ctx.op === 'insert') {
              return tc.envelope;
            }
            return { data: null, error: null, status: 200 };
          },
          { uploaded, removed, throwOnRemove: tc.throwOnRemove }
        );

        setPlacePhotosTestOverrides({
          authenticate: makeAuthStub(),
          adminClient: client,
        });

        const res = await postPhoto(await makeUploadRequest(), {
          params: Promise.resolve({ id: PLACE_ID }),
        });
        assert.equal(
          res.status,
          503,
          `POST insert (${tc.label}) must return 503`
        );
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'QUERY_FAILED', tc.label);
        assert.equal(
          removed.length,
          1,
          `POST insert (${tc.label}) must invoke storage.remove once`
        );
        assert.equal(
          removed[0]?.length,
          2,
          `POST insert (${tc.label}) must remove both main and thumbnail objects`
        );
        if (!tc.throwOnRemove) {
          assert.equal(
            uploaded.size,
            0,
            `POST insert (${tc.label}) must leave zero leaked Storage objects`
          );
        }
      }
    });

    it('emits RateLimit-Limit: 20 on POST photo upload 429 responses', async () => {
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: null,
      });

      let rateLimitedRes: NextResponse | null = null;
      for (let i = 0; i < PLACE_PHOTO_UPLOAD_RATE_LIMIT + 1; i += 1) {
        const res = await postPhoto(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
            {
              method: 'POST',
              headers: { Authorization: 'Bearer token-126' },
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        if (res.status === 429) {
          rateLimitedRes = res;
          break;
        }
      }

      assert.ok(rateLimitedRes, 'expected 429 after 20 photo uploads');
      assert.equal(rateLimitedRes.headers.get('ratelimit-limit'), '20');
      assert.equal(rateLimitedRes.headers.get('ratelimit-remaining'), '0');
      const retryAfter = Number(rateLimitedRes.headers.get('retry-after'));
      assert.ok(
        Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 600
      );
      const cc = rateLimitedRes.headers.get('cache-control') ?? '';
      assert.ok(cc.includes('private') && cc.includes('no-store'));
    });
  });

  describe('PATCH & DELETE /api/v1/rate/places/[id]/photos/[photoId] outage propagation', () => {
    it('returns 503 QUERY_FAILED on PATCH owner check, fetch, clear-primary, and update outages', async () => {
      for (const stage of [
        'owner-master',
        'owner-claims',
        'fetch',
        'clear-primary',
        'update',
      ] as const) {
        const cases =
          stage === 'clear-primary'
            ? VOID_WRITE_OUTAGE_ENVELOPES
            : OUTAGE_ENVELOPES;

        for (const tc of cases) {
          const client = makeMockClient((ctx) => {
            if (ctx.table === 'master_products') {
              return stage === 'owner-master'
                ? tc.envelope
                : { data: { item_id: ITEM_ID }, error: null, status: 200 };
            }
            if (ctx.table === 'business_claims') {
              return stage === 'owner-claims'
                ? tc.envelope
                : { data: [{ id: 'claim-1' }], error: null, status: 200 };
            }
            if (ctx.table === 'place_photos' && ctx.op === 'select') {
              return stage === 'fetch'
                ? tc.envelope
                : { data: makeValidPhotoRow(), error: null, status: 200 };
            }
            if (
              ctx.table === 'place_photos' &&
              ctx.op === 'update' &&
              ctx.terminal === 'then'
            ) {
              return stage === 'clear-primary'
                ? tc.envelope
                : { data: null, error: null, status: 204 };
            }
            if (
              ctx.table === 'place_photos' &&
              ctx.op === 'update' &&
              ctx.terminal === 'single'
            ) {
              return stage === 'update'
                ? tc.envelope
                : {
                    data: makeValidPhotoRow({ is_primary: true }),
                    error: null,
                    status: 200,
                  };
            }
            return { data: null, error: null, status: 200 };
          });

          setPlacePhotosTestOverrides({
            authenticate: makeAuthStub(),
            adminClient: client,
          });

          const res = await patchPhoto(
            new NextRequest(
              `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
              {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ is_primary: true }),
              }
            ),
            { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `PATCH photo ${stage} (${tc.label}) must be 503`
          );
          const json = (await res.json()) as { code: string };
          assert.equal(json.code, 'QUERY_FAILED', `${stage} (${tc.label})`);
        }
      }
    });

    it('returns 503 QUERY_FAILED on DELETE fetch/delete outages without deleting Storage, while allowing healthy 204 delete', async () => {
      for (const stage of ['fetch', 'delete'] as const) {
        const cases =
          stage === 'delete' ? VOID_WRITE_OUTAGE_ENVELOPES : OUTAGE_ENVELOPES;
        for (const tc of cases) {
          const removed: string[][] = [];
          const client = makeMockClient(
            (ctx) => {
              if (ctx.op === 'select') {
                return stage === 'fetch'
                  ? tc.envelope
                  : { data: makeValidPhotoRow(), error: null, status: 200 };
              }
              return stage === 'delete'
                ? tc.envelope
                : { data: null, error: null, status: 204 };
            },
            { removed }
          );

          setPlacePhotosTestOverrides({
            authenticate: makeAuthStub(),
            adminClient: client,
          });

          const res = await deletePhoto(
            new NextRequest(
              `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
              { method: 'DELETE' }
            ),
            { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `DELETE photo ${stage} (${tc.label}) must be 503`
          );
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'QUERY_FAILED'
          );
          assert.equal(
            removed.length,
            0,
            `DELETE ${stage} (${tc.label}) must not remove Storage objects`
          );
        }
      }

      // Healthy 204 delete succeeds and removes Storage objects
      const removedOk: string[][] = [];
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: makeMockClient(
          (ctx) =>
            ctx.op === 'select'
              ? { data: makeValidPhotoRow(), error: null, status: 200 }
              : { data: null, error: null, status: 204 },
          { removed: removedOk }
        ),
      });
      const okRes = await deletePhoto(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          { method: 'DELETE' }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(okRes.status, 200);
      assert.equal(removedOk.length, 1);
    });
  });

  describe('POST /api/v1/rate/places/[id]/photos/[photoId]/report outage propagation and RateLimit-Limit', () => {
    it('returns 503 QUERY_FAILED on fetch/insert outages (including poisoned 503+23505) while preserving 409 and healthy 204', async () => {
      for (const stage of ['fetch', 'insert'] as const) {
        const cases =
          stage === 'insert'
            ? [
                ...VOID_WRITE_OUTAGE_ENVELOPES,
                {
                  label: 'status 503 poisoned 23505',
                  envelope: {
                    data: null,
                    error: { code: '23505', message: 'duplicate key' },
                    status: 503,
                  },
                },
              ]
            : OUTAGE_ENVELOPES;

        for (const tc of cases) {
          resetPlacePhotoRateLimitersForTests();
          setPlacePhotosTestOverrides({
            authenticate: makeAuthStub(),
            adminClient: makeMockClient((ctx) => {
              if (ctx.table === 'place_photos' && ctx.op === 'select') {
                return stage === 'fetch'
                  ? tc.envelope
                  : { data: makeValidPhotoRow(), error: null, status: 200 };
              }
              if (ctx.table === 'place_photo_reports' && ctx.op === 'insert') {
                return stage === 'insert'
                  ? tc.envelope
                  : { data: null, error: null, status: 204 };
              }
              return { data: null, error: null, status: 204 };
            }),
          });

          const res = await postReport(
            new NextRequest(
              `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason: 'spam' }),
              }
            ),
            { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
          );
          assert.equal(
            res.status,
            503,
            `POST report ${stage} (${tc.label}) must be 503`
          );
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'QUERY_FAILED'
          );
        }
      }

      // Genuine duplicate key -> 409 ALREADY_REPORTED
      resetPlacePhotoRateLimitersForTests();
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: makeMockClient((ctx) => {
          if (ctx.table === 'place_photos') {
            return { data: makeValidPhotoRow(), error: null, status: 200 };
          }
          return {
            data: null,
            error: { code: '23505', message: 'duplicate key value' },
            status: 409,
          };
        }),
      });
      const dupRes = await postReport(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'spam' }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(dupRes.status, 409);
      assert.equal(
        ((await dupRes.json()) as { code: string }).code,
        'ALREADY_REPORTED'
      );

      // Healthy 204 insert returns 201
      resetPlacePhotoRateLimitersForTests();
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: makeMockClient((ctx) => {
          if (ctx.table === 'place_photos' && ctx.op === 'select') {
            return { data: makeValidPhotoRow(), error: null, status: 200 };
          }
          return { data: null, error: null, status: 204 };
        }),
      });
      const okRes = await postReport(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'spam' }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(okRes.status, 201);
    });

    it('emits RateLimit-Limit: 15 on POST photo report 429 responses', async () => {
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: null,
      });

      let rateLimitedRes: NextResponse | null = null;
      for (let i = 0; i < PLACE_PHOTO_REPORT_RATE_LIMIT + 1; i += 1) {
        const res = await postReport(
          new NextRequest(
            `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reason: 'spam' }),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
        );
        if (res.status === 429) {
          rateLimitedRes = res;
          break;
        }
      }

      assert.ok(rateLimitedRes, 'expected 429 after 15 photo reports');
      assert.equal(rateLimitedRes.headers.get('ratelimit-limit'), '15');
      assert.equal(rateLimitedRes.headers.get('ratelimit-remaining'), '0');
      const retryAfter = Number(rateLimitedRes.headers.get('retry-after'));
      assert.ok(
        Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 600
      );
      const cc = rateLimitedRes.headers.get('cache-control') ?? '';
      assert.ok(cc.includes('private') && cc.includes('no-store'));
    });
  });

  describe('GET & PATCH /api/v1/rate/admin/place-photos outage vs MODERATION_NOT_CONFIGURED', () => {
    it('keeps MODERATION_NOT_CONFIGURED distinct from transient 503 QUERY_FAILED on GET and PATCH', async () => {
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
      delete process.env.RATE_REVALIDATE_SECRET;

      const unconfGet = await getAdminPhotos(
        new NextRequest('http://localhost/api/v1/rate/admin/place-photos')
      );
      assert.equal(unconfGet.status, 503);
      assert.equal(
        ((await unconfGet.json()) as { code: string }).code,
        'MODERATION_NOT_CONFIGURED'
      );

      const unconfPatch = await patchAdminPhoto(
        new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ photo_id: PHOTO_ID, action: 'approve' }),
        })
      );
      assert.equal(unconfPatch.status, 503);
      assert.equal(
        ((await unconfPatch.json()) as { code: string }).code,
        'MODERATION_NOT_CONFIGURED'
      );

      // Now configure secret and simulate PostgREST outages
      process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;

      for (const tc of OUTAGE_ENVELOPES) {
        setPlacePhotosTestOverrides({
          adminClient: makeMockClient(() => tc.envelope),
        });

        const getRes = await getAdminPhotos(
          new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
            headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
          })
        );
        assert.equal(
          getRes.status,
          503,
          `admin GET (${tc.label}) must return 503`
        );
        const getJson = (await getRes.json()) as { ok: boolean; code: string };
        assert.equal(getJson.ok, false);
        assert.equal(getJson.code, 'QUERY_FAILED', `admin GET (${tc.label})`);
      }
    });

    it('returns 503 QUERY_FAILED on admin PATCH fetch, delete, and approve/reject outages without deleting Storage on failed delete', async () => {
      for (const tc of OUTAGE_ENVELOPES) {
        setPlacePhotosTestOverrides({
          adminClient: makeMockClient(() => tc.envelope),
        });
        const fetchRes = await patchAdminPhoto(
          new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
            method: 'PATCH',
            headers: {
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ photo_id: PHOTO_ID, action: 'approve' }),
          })
        );
        assert.equal(fetchRes.status, 503, `admin PATCH fetch (${tc.label})`);
        assert.equal(
          ((await fetchRes.json()) as { code: string }).code,
          'QUERY_FAILED'
        );
      }

      for (const tc of VOID_WRITE_OUTAGE_ENVELOPES) {
        const removed: string[][] = [];
        setPlacePhotosTestOverrides({
          adminClient: makeMockClient(
            (ctx) =>
              ctx.op === 'select'
                ? { data: makeValidPhotoRow(), error: null, status: 200 }
                : tc.envelope,
            { removed }
          ),
        });
        const delRes = await patchAdminPhoto(
          new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
            method: 'PATCH',
            headers: {
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ photo_id: PHOTO_ID, action: 'delete' }),
          })
        );
        assert.equal(delRes.status, 503, `admin PATCH delete (${tc.label})`);
        assert.equal(
          ((await delRes.json()) as { code: string }).code,
          'QUERY_FAILED'
        );
        assert.equal(removed.length, 0);
      }

      for (const tc of [
        ...OUTAGE_ENVELOPES,
        {
          label: 'status 200 null updated row',
          envelope: { data: null, error: null, status: 200 },
        },
        {
          label: 'status 200 incomplete updated row',
          envelope: { data: { id: PHOTO_ID }, error: null, status: 200 },
        },
      ]) {
        setPlacePhotosTestOverrides({
          adminClient: makeMockClient((ctx) =>
            ctx.op === 'select'
              ? { data: makeValidPhotoRow(), error: null, status: 200 }
              : tc.envelope
          ),
        });
        const updRes = await patchAdminPhoto(
          new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
            method: 'PATCH',
            headers: {
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              photo_id: PHOTO_ID,
              action: 'reject',
              moderation_reason: 'Off-topic',
            }),
          })
        );
        assert.equal(updRes.status, 503, `admin PATCH update (${tc.label})`);
        assert.equal(
          ((await updRes.json()) as { code: string }).code,
          'QUERY_FAILED'
        );
      }
    });
  });
});
