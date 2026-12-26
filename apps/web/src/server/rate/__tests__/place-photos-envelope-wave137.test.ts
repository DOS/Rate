import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import sharp from 'sharp';
import {
  authenticatePlacePhotoUser,
  batchLookupPlaceSummaries,
  checkPlaceExists,
  isSchemaUnavailableError,
  isSchemaUnavailablePlacePhotoFailure,
  placePhotoPostgrestFailureStatus,
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
  tryAuthenticateOptionalPlacePhotoUser,
  validatePlacePhotoPostgrestEnvelope,
  verifyReviewForPlaceAndAuthor,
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

const PLACE_ID = '11111111-1111-4111-8111-111111115228';
const ITEM_ID = '99999999-9999-4999-8999-999999995228';
const PHOTO_ID = '44444444-4444-4444-8444-444444445228';
const REVIEW_ID = '22222222-2222-4222-8222-222222225228';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5228';
const ADMIN_SECRET = 'test-place-photos-wave137-secret-5228';

class CustomEnvelopeClass {
  data: unknown;
  error: unknown;
  count: unknown;
  status: number;
  constructor(data: unknown, status = 200, count: unknown = null) {
    this.data = data;
    this.error = null;
    this.count = count;
    this.status = status;
  }
}

class CustomRowClass {
  id = PHOTO_ID;
  place_id = PLACE_ID;
  master_id = PLACE_ID;
}

class CustomAuthResult {
  ok = true;
  userId = USER_ID;
  email = 'custom@example.com';
  user = { id: USER_ID };
  rateClient = {};
}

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
    email: 'wave137@example.com',
    user: {
      id: userId,
      email: 'wave137@example.com',
      user_metadata: { display_name: 'Wave 137 Tester' },
    } as never,
    rateClient: {} as never,
  });
}

function makeValidPhotoRow(overrides?: Record<string, unknown>) {
  return {
    id: PHOTO_ID,
    place_id: PLACE_ID,
    uploader_id: USER_ID,
    uploader_display_name: 'Wave 137 Tester',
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
    created_at: '2026-12-26T15:00:00.000Z',
    ...overrides,
  };
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    { data: [], error: null, count: 0, status: 200 },
    {}
  );
  revoke();
  return proxy;
}

function makeOwnProtoObject(base: Record<string, unknown> = {}): object {
  return Object.defineProperty({ ...base }, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function makeThrowingPropObject(
  prop: string,
  base: Record<string, unknown> = {}
): object {
  return Object.defineProperty({ ...base }, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter for ${prop} exploded`);
    },
  });
}

function makeSparseArray(withTrailingValidRow = false): unknown[] {
  const arr: unknown[] = [];
  if (withTrailingValidRow) {
    arr.length = 2;
    arr[1] = { id: PHOTO_ID };
  } else {
    arr.length = 1;
  }
  return arr;
}

function makeTrailingHoleArray(): unknown[] {
  const arr: unknown[] = [{ id: PHOTO_ID }];
  arr.length = 2;
  return arr;
}

function makeThrowingIndexArray(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('row index 0 getter exploded');
    },
  });
  return arr;
}

function makeThrowingLengthArrayProxy(): unknown {
  return new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('length trap exploded');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeThrowingEnvelopeProxy(): unknown {
  return new Proxy(
    { data: [], error: null, count: 0, status: 200 },
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error(`proxy get(${String(prop)}) exploded`);
      },
      getPrototypeOf() {
        throw new Error('proxy getPrototypeOf exploded');
      },
      getOwnPropertyDescriptor() {
        throw new Error('proxy getOwnPropertyDescriptor exploded');
      },
    }
  );
}

let cachedJpeg: Buffer | null = null;
async function getSampleJpeg(): Promise<Buffer> {
  if (!cachedJpeg) {
    cachedJpeg = await sharp({
      create: {
        width: 120,
        height: 90,
        channels: 3,
        background: { r: 20, g: 140, b: 90 },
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
      headers: { Authorization: 'Bearer token-wave137' },
      body: fd,
    }
  );
}

const UNCONDITIONAL_OUTAGE_STATUSES: ReadonlyArray<number | string> = [
  0,
  100,
  102,
  103,
  199,
  205,
  300,
  301,
  302,
  304,
  307,
  308,
  429,
  500,
  502,
  503,
  504,
  599,
  '0',
  '100',
  '102',
  '205',
  '301',
  '302',
  '304',
  '307',
  '429',
  '502',
  '503',
  '504',
];

const POISONED_SCHEMA_ERRORS: ReadonlyArray<{
  readonly label: string;
  readonly error: Record<string, unknown>;
}> = [
  {
    label: 'PGRST205',
    error: {
      code: 'PGRST205',
      message: 'Could not find the table rate.place_photos in the schema cache',
    },
  },
  {
    label: '42P01',
    error: {
      code: '42P01',
      message: 'relation "rate.place_photos" does not exist',
    },
  },
  {
    label: 'PGRST205 with status 302',
    error: {
      code: 'PGRST205',
      status: 302,
      message: 'Could not find the table',
    },
  },
  {
    label: 'status 404 without code',
    error: {
      status: 404,
      message: 'Not found',
    },
  },
];

describe('place-photos Wave 137 envelope, status, row-shape, count, and auth hardening (DOS/Rate#5228)', () => {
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

  describe('non-plain envelopes, own __proto__, revoked proxies, and throwing getters', () => {
    it('rejects all non-plain or unreadable envelopes across every validator mode', () => {
      const throwingProtoProxy = new Proxy(
        { data: [], error: null, status: 200 },
        {
          getPrototypeOf() {
            throw new Error('getPrototypeOf exploded');
          },
        }
      );
      const throwingOwnDescProxy = new Proxy(
        { data: [], error: null, status: 200 },
        {
          getOwnPropertyDescriptor() {
            throw new Error('getOwnPropertyDescriptor exploded');
          },
        }
      );

      const nonPlainEnvelopes: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        { label: 'null', value: null },
        { label: 'undefined', value: undefined },
        { label: 'string', value: '<html>502</html>' },
        { label: 'number', value: 200 },
        { label: 'boolean', value: true },
        { label: 'array', value: [] },
        { label: 'Date', value: new Date() },
        { label: 'Map', value: new Map([['data', []]]) },
        { label: 'Set', value: new Set() },
        { label: 'RegExp', value: /ok/ },
        { label: 'Error', value: new Error('boom') },
        { label: 'custom class instance', value: new CustomEnvelopeClass([]) },
        {
          label: 'own __proto__ envelope',
          value: makeOwnProtoObject({
            data: [],
            error: null,
            count: 0,
            status: 200,
          }),
        },
        { label: 'revoked proxy', value: makeRevokedProxy() },
        { label: 'throwing getPrototypeOf proxy', value: throwingProtoProxy },
        {
          label: 'throwing getOwnPropertyDescriptor proxy',
          value: throwingOwnDescProxy,
        },
        {
          label: 'throwing status getter',
          value: makeThrowingPropObject('status', {
            data: [],
            error: null,
            count: 0,
          }),
        },
        {
          label: 'throwing error getter',
          value: makeThrowingPropObject('error', {
            data: [],
            count: 0,
            status: 200,
          }),
        },
        {
          label: 'throwing data getter',
          value: makeThrowingPropObject('data', {
            error: null,
            count: 0,
            status: 200,
          }),
        },
        {
          label: 'throwing count getter',
          value: makeThrowingPropObject('count', {
            data: [],
            error: null,
            status: 200,
          }),
        },
        { label: 'empty plain object', value: {} },
      ];

      const modes = [
        { expectArray: true } as const,
        { expectArray: false } as const,
        { expectArray: null } as const,
        { expectCount: true } as const,
      ];

      for (const tc of nonPlainEnvelopes) {
        for (const mode of modes) {
          const res = validatePlacePhotoPostgrestEnvelope(
            tc.value,
            mode as { readonly expectArray: true }
          );
          assert.equal(
            res.ok,
            false,
            `${tc.label} (${JSON.stringify(mode)}) must fail closed`
          );
          if (!res.ok) {
            assert.equal(res.malformed, true, tc.label);
            assert.equal(res.errorLessNon2xx, false, tc.label);
            assert.equal(res.status, null, tc.label);
            assert.equal(
              isSchemaUnavailablePlacePhotoFailure(res),
              false,
              tc.label
            );
            assert.equal(placePhotoPostgrestFailureStatus(res), 503, tc.label);
          }
        }
      }
    });

    it('accepts null-prototype envelopes and rows cleanly', () => {
      const nullProtoRow = Object.create(null) as Record<string, unknown>;
      nullProtoRow.id = PHOTO_ID;

      const nullProtoEnvelope = Object.create(null) as Record<string, unknown>;
      nullProtoEnvelope.data = [nullProtoRow];
      nullProtoEnvelope.error = null;
      nullProtoEnvelope.status = 200;

      const res = validatePlacePhotoPostgrestEnvelope(nullProtoEnvelope, {
        expectArray: true,
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.data.length, 1);
        assert.equal((res.data[0] as Record<string, unknown>).id, PHOTO_ID);
      }
    });
  });

  describe('1xx, 204, 205, 3xx, 0, 429, >= 500, and invalid statuses', () => {
    it('fails closed with 503 on all 1xx, 205, 3xx, 0, 429, and >= 500 responses (error-less, poisoned schema errors, and generic errors)', () => {
      const modes = [
        { label: 'expectArray:true', opts: { expectArray: true } as const },
        { label: 'expectArray:false', opts: { expectArray: false } as const },
        { label: 'expectArray:null', opts: { expectArray: null } as const },
        { label: 'expectCount:true', opts: { expectCount: true } as const },
      ];

      for (const status of UNCONDITIONAL_OUTAGE_STATUSES) {
        const expectedNumericStatus = Number(status);
        for (const mode of modes) {
          // 1) Error-less response (even with valid data/count)
          const errorLess = validatePlacePhotoPostgrestEnvelope(
            {
              data: mode.label === 'expectArray:true' ? [] : null,
              count: 0,
              error: null,
              status,
            },
            mode.opts as { readonly expectArray: true }
          );
          assert.equal(
            errorLess.ok,
            false,
            `error-less status ${status} (${mode.label}) must fail`
          );
          if (!errorLess.ok) {
            assert.equal(errorLess.status, expectedNumericStatus);
            assert.equal(errorLess.malformed, false);
            assert.equal(errorLess.errorLessNon2xx, true);
            assert.equal(
              isSchemaUnavailablePlacePhotoFailure(errorLess),
              false
            );
            assert.equal(isSchemaUnavailableError(errorLess.error), false);
            assert.equal(placePhotoPostgrestFailureStatus(errorLess), 503);
          }

          // 2) Poisoned schema-unavailable errors must be scrubbed and fail closed with 503
          for (const poisoned of POISONED_SCHEMA_ERRORS) {
            const res = validatePlacePhotoPostgrestEnvelope(
              {
                data: null,
                count: 0,
                error: poisoned.error,
                status,
              },
              mode.opts as { readonly expectArray: true }
            );
            assert.equal(
              res.ok,
              false,
              `poisoned ${poisoned.label} on status ${status} (${mode.label}) must fail`
            );
            if (!res.ok) {
              assert.equal(res.status, expectedNumericStatus);
              assert.equal(res.malformed, false);
              assert.equal(res.errorLessNon2xx, false);
              assert.ok(
                res.error instanceof Error,
                `poisoned ${poisoned.label} on status ${status} must be scrubbed to Error`
              );
              assert.equal(isSchemaUnavailablePlacePhotoFailure(res), false);
              assert.equal(isSchemaUnavailableError(res.error), false);
              assert.equal(placePhotoPostgrestFailureStatus(res), 503);
            }
          }

          // 3) Generic non-schema error preserves payload and still maps to 503
          const genericErr = { code: '57014', message: 'statement timeout' };
          const withGeneric = validatePlacePhotoPostgrestEnvelope(
            {
              data: null,
              error: genericErr,
              status,
            },
            mode.opts as { readonly expectArray: true }
          );
          assert.equal(withGeneric.ok, false);
          if (!withGeneric.ok) {
            assert.equal(withGeneric.status, expectedNumericStatus);
            assert.equal(withGeneric.malformed, false);
            assert.equal(withGeneric.errorLessNon2xx, false);
            assert.equal(withGeneric.error, genericErr);
            assert.equal(
              isSchemaUnavailablePlacePhotoFailure(withGeneric),
              false
            );
            assert.equal(placePhotoPostgrestFailureStatus(withGeneric), 503);
          }
        }
      }
    });

    it('rejects HTTP 204 on reads/returning/count and error-bearing void writes while allowing error-less void writes', () => {
      for (const mode of [
        { expectArray: true } as const,
        { expectArray: false } as const,
        { expectCount: true } as const,
      ]) {
        const res = validatePlacePhotoPostgrestEnvelope(
          { data: null, count: 0, error: null, status: 204 },
          mode as { readonly expectArray: true }
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.status, 204);
          assert.equal(res.errorLessNon2xx, true);
          assert.equal(isSchemaUnavailablePlacePhotoFailure(res), false);
          assert.equal(placePhotoPostgrestFailureStatus(res), 503);
        }

        const poisoned = validatePlacePhotoPostgrestEnvelope(
          {
            data: null,
            count: 0,
            error: { code: 'PGRST205', message: 'Could not find the table' },
            status: 204,
          },
          mode as { readonly expectArray: true }
        );
        assert.equal(poisoned.ok, false);
        if (!poisoned.ok) {
          assert.equal(poisoned.status, 204);
          assert.equal(poisoned.errorLessNon2xx, false);
          assert.ok(poisoned.error instanceof Error);
          assert.equal(isSchemaUnavailablePlacePhotoFailure(poisoned), false);
          assert.equal(placePhotoPostgrestFailureStatus(poisoned), 503);
        }
      }

      // Error-less 204 on void writes remains valid
      const okVoid = validatePlacePhotoPostgrestEnvelope(
        { data: null, error: null, status: 204 },
        { expectArray: null }
      );
      assert.equal(okVoid.ok, true);
      if (okVoid.ok) {
        assert.equal(okVoid.status, 204);
        assert.equal(okVoid.data, null);
      }

      // Error-bearing 204 on void writes fails closed with 503 and scrubs poisoned PGRST205
      const voidPoisoned = validatePlacePhotoPostgrestEnvelope(
        {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 204,
        },
        { expectArray: null }
      );
      assert.equal(voidPoisoned.ok, false);
      if (!voidPoisoned.ok) {
        assert.equal(voidPoisoned.status, 204);
        assert.equal(voidPoisoned.errorLessNon2xx, false);
        assert.ok(voidPoisoned.error instanceof Error);
        assert.equal(isSchemaUnavailablePlacePhotoFailure(voidPoisoned), false);
        assert.equal(placePhotoPostgrestFailureStatus(voidPoisoned), 503);
      }
    });

    it('rejects -0 and invalid status types while preserving status: undefined compatibility', () => {
      const invalidStatuses: unknown[] = [
        -0,
        '-0',
        -1,
        99,
        600,
        200.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        null,
        '',
        '099',
        '600',
        '000',
        '200 OK',
        '+200',
        true,
        false,
        {},
        [],
      ];

      for (const badStatus of invalidStatuses) {
        const res = validatePlacePhotoPostgrestEnvelope(
          { data: [], error: null, status: badStatus },
          { expectArray: true }
        );
        assert.equal(
          res.ok,
          false,
          `status ${String(badStatus)} (${Object.is(badStatus, -0) ? '-0' : typeof badStatus}) must be rejected`
        );
        if (!res.ok) {
          assert.equal(res.malformed, true);
          assert.equal(res.status, null);
          assert.equal(isSchemaUnavailablePlacePhotoFailure(res), false);
          assert.equal(placePhotoPostgrestFailureStatus(res), 503);
        }
      }

      // status: undefined remains valid across all modes for existing mocks
      const undefArr = validatePlacePhotoPostgrestEnvelope(
        { data: [{ id: PHOTO_ID }], error: null },
        { expectArray: true }
      );
      assert.equal(undefArr.ok, true);
      if (undefArr.ok) {
        assert.equal(undefArr.status, null);
      }

      const undefSingle = validatePlacePhotoPostgrestEnvelope(
        { data: { id: PHOTO_ID }, error: null, status: undefined },
        { expectArray: false }
      );
      assert.equal(undefSingle.ok, true);

      const undefVoid = validatePlacePhotoPostgrestEnvelope(
        { error: null },
        { expectArray: null }
      );
      assert.equal(undefVoid.ok, true);

      const undefCount = validatePlacePhotoPostgrestEnvelope(
        { data: null, count: 3, error: null },
        { expectCount: true }
      );
      assert.equal(undefCount.ok, true);
      if (undefCount.ok) {
        assert.equal(undefCount.count, 3);
      }
    });

    it('rejects error-less 4xx as 503 while preserving genuine 4xx schema-unavailable and 500 DB errors', () => {
      for (const status of [400, 401, 403, 404]) {
        const res = validatePlacePhotoPostgrestEnvelope(
          { data: null, error: null, status },
          { expectArray: true }
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.status, status);
          assert.equal(res.errorLessNon2xx, true);
          assert.equal(isSchemaUnavailablePlacePhotoFailure(res), false);
          assert.equal(placePhotoPostgrestFailureStatus(res), 503);
        }
      }

      const genuineSchema = validatePlacePhotoPostgrestEnvelope(
        {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 404,
        },
        { expectArray: true }
      );
      assert.equal(genuineSchema.ok, false);
      if (!genuineSchema.ok) {
        assert.equal(genuineSchema.errorLessNon2xx, false);
        assert.equal(isSchemaUnavailablePlacePhotoFailure(genuineSchema), true);
      }

      const genuineDb = validatePlacePhotoPostgrestEnvelope(
        {
          data: null,
          error: { code: '23505', message: 'duplicate key value' },
          status: 409,
        },
        { expectArray: null }
      );
      assert.equal(genuineDb.ok, false);
      if (!genuineDb.ok) {
        assert.equal(genuineDb.errorLessNon2xx, false);
        assert.equal(isSchemaUnavailablePlacePhotoFailure(genuineDb), false);
        assert.equal(placePhotoPostgrestFailureStatus(genuineDb), 500);
      }
    });
  });

  describe('row-shape, dense plain-record arrays, and strict count validation', () => {
    it('rejects sparse arrays, throwing index getters, non-plain elements, and own __proto__ in expectArray:true, expectArray:null, and expectCount:true', () => {
      const badArrays: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        { label: 'sparse single hole', value: makeSparseArray(false) },
        { label: 'sparse leading hole', value: makeSparseArray(true) },
        { label: 'sparse trailing hole', value: makeTrailingHoleArray() },
        { label: 'throwing index getter', value: makeThrowingIndexArray() },
        {
          label: 'throwing length proxy',
          value: makeThrowingLengthArrayProxy(),
        },
        { label: 'Date row', value: [new Date()] },
        { label: 'Map row', value: [new Map()] },
        { label: 'RegExp row', value: [/photo/] },
        { label: 'custom class row', value: [new CustomRowClass()] },
        { label: 'null row', value: [null] },
        { label: 'primitive row', value: ['row'] },
        { label: 'nested array row', value: [[]] },
        {
          label: 'own __proto__ row',
          value: [makeOwnProtoObject({ id: PHOTO_ID })],
        },
        { label: 'revoked proxy row', value: [makeRevokedProxy()] },
      ];

      for (const tc of badArrays) {
        const arrRes = validatePlacePhotoPostgrestEnvelope(
          { data: tc.value, error: null, status: 200 },
          { expectArray: true }
        );
        assert.equal(arrRes.ok, false, `expectArray:true ${tc.label}`);
        if (!arrRes.ok) {
          assert.equal(arrRes.malformed, true);
          assert.equal(placePhotoPostgrestFailureStatus(arrRes), 503);
        }

        const voidRes = validatePlacePhotoPostgrestEnvelope(
          { data: tc.value, error: null, status: 200 },
          { expectArray: null }
        );
        assert.equal(voidRes.ok, false, `expectArray:null ${tc.label}`);
        if (!voidRes.ok) {
          assert.equal(voidRes.malformed, true);
          assert.equal(placePhotoPostgrestFailureStatus(voidRes), 503);
        }

        const countRes = validatePlacePhotoPostgrestEnvelope(
          { data: tc.value, count: 1, error: null, status: 200 },
          { expectCount: true }
        );
        assert.equal(countRes.ok, false, `expectCount:true ${tc.label}`);
        if (!countRes.ok) {
          assert.equal(countRes.malformed, true);
          assert.equal(placePhotoPostgrestFailureStatus(countRes), 503);
        }
      }

      // Valid dense plain-record array in expectCount:true succeeds
      const okCountWithRows = validatePlacePhotoPostgrestEnvelope(
        { data: [{ id: PHOTO_ID }], count: 1, error: null, status: 200 },
        { expectCount: true }
      );
      assert.equal(okCountWithRows.ok, true);
      if (okCountWithRows.ok) {
        assert.equal(okCountWithRows.count, 1);
        assert.equal(okCountWithRows.data, null);
      }
    });

    it('rejects non-plain objects and own __proto__ in expectArray:false and expectArray:null', () => {
      const badPayloads: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        { label: 'Date', value: new Date() },
        { label: 'Map', value: new Map() },
        { label: 'RegExp', value: /row/ },
        { label: 'custom class', value: new CustomRowClass() },
        {
          label: 'own __proto__ object',
          value: makeOwnProtoObject({ id: PHOTO_ID }),
        },
        { label: 'revoked proxy', value: makeRevokedProxy() },
        { label: 'primitive string', value: 'row' },
      ];

      for (const tc of badPayloads) {
        for (const mode of [
          { expectArray: false } as const,
          { expectArray: null } as const,
        ]) {
          const res = validatePlacePhotoPostgrestEnvelope(
            { data: tc.value, error: null, status: 200 },
            mode as { readonly expectArray: false }
          );
          assert.equal(
            res.ok,
            false,
            `${tc.label} (${JSON.stringify(mode)}) must fail`
          );
          if (!res.ok) {
            assert.equal(res.malformed, true);
            assert.equal(placePhotoPostgrestFailureStatus(res), 503);
          }
        }
      }
    });

    it('fails closed on invalid non-null count values across all modes and normalizes -0 to 0', () => {
      const invalidCounts: unknown[] = [
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        '0',
        '5',
        true,
        false,
        {},
        [],
      ];

      const modeCases = [
        {
          label: 'expectArray:true',
          base: { data: [], error: null, status: 200 },
          opts: { expectArray: true } as const,
        },
        {
          label: 'expectArray:false',
          base: { data: null, error: null, status: 200 },
          opts: { expectArray: false } as const,
        },
        {
          label: 'expectArray:null',
          base: { error: null, status: 204 },
          opts: { expectArray: null } as const,
        },
        {
          label: 'expectCount:true',
          base: { data: null, error: null, status: 200 },
          opts: { expectCount: true } as const,
        },
      ];

      for (const mc of modeCases) {
        // -0 normalizes to +0
        const negZeroRes = validatePlacePhotoPostgrestEnvelope(
          { ...mc.base, count: -0 },
          mc.opts as { readonly expectArray: true }
        );
        assert.equal(negZeroRes.ok, true, `${mc.label} count:-0 should pass`);
        if (negZeroRes.ok) {
          assert.equal(
            Object.is(negZeroRes.count, 0),
            true,
            `${mc.label} count:-0 must normalize to +0`
          );
        }

        // Invalid counts always fail closed as malformed -> 503
        for (const badCount of invalidCounts) {
          const badRes = validatePlacePhotoPostgrestEnvelope(
            { ...mc.base, count: badCount },
            mc.opts as { readonly expectArray: true }
          );
          assert.equal(
            badRes.ok,
            false,
            `${mc.label} count=${String(badCount)} must fail`
          );
          if (!badRes.ok) {
            assert.equal(badRes.malformed, true);
            assert.equal(isSchemaUnavailablePlacePhotoFailure(badRes), false);
            assert.equal(placePhotoPostgrestFailureStatus(badRes), 503);
          }
        }
      }
    });
  });

  describe('classifier hardening: isSchemaUnavailableError, isSchemaUnavailablePlacePhotoFailure, and placePhotoPostgrestFailureStatus', () => {
    it('never misclassifies 1xx, 204, 205, 3xx, 0, 429, >= 500, or invalid statuses as schema-unavailable and maps all to 503', () => {
      const outageStatuses: ReadonlyArray<number> = [
        0,
        -0,
        100,
        102,
        199,
        204,
        205,
        300,
        301,
        302,
        304,
        307,
        308,
        429,
        500,
        502,
        503,
        504,
        599,
        Number.NaN,
        Number.POSITIVE_INFINITY,
      ];

      for (const status of outageStatuses) {
        // Direct isSchemaUnavailableError via responseStatus and error.status
        assert.equal(
          isSchemaUnavailableError(
            { code: 'PGRST205', message: 'Could not find the table' },
            status
          ),
          false,
          `isSchemaUnavailableError responseStatus=${status}`
        );
        assert.equal(
          isSchemaUnavailableError({
            code: '42P01',
            status,
            message: 'relation "rate.place_photos" does not exist',
          }),
          false,
          `isSchemaUnavailableError error.status=${status}`
        );

        // Failure envelope classifiers
        const failure = {
          ok: false as const,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status,
          malformed: false,
          errorLessNon2xx: false,
        };
        assert.equal(
          isSchemaUnavailablePlacePhotoFailure(failure),
          false,
          `isSchemaUnavailablePlacePhotoFailure status=${status}`
        );
        assert.equal(
          placePhotoPostgrestFailureStatus(failure),
          503,
          `placePhotoPostgrestFailureStatus status=${status}`
        );
      }

      // String outage statuses in isSchemaUnavailableError
      for (const statusStr of [
        '0',
        '-0',
        '100',
        '204',
        '205',
        '302',
        '429',
        '503',
      ]) {
        assert.equal(
          isSchemaUnavailableError({ code: 'PGRST205' }, statusStr),
          false,
          `responseStatus="${statusStr}"`
        );
        assert.equal(
          isSchemaUnavailableError({ code: 'PGRST205', status: statusStr }),
          false,
          `error.status="${statusStr}"`
        );
      }

      // Throwing getters and array errors fail closed in isSchemaUnavailableError
      assert.equal(isSchemaUnavailableError([]), false);
      assert.equal(
        isSchemaUnavailableError(
          makeThrowingPropObject('status', { code: 'PGRST205' })
        ),
        false
      );
      assert.equal(
        isSchemaUnavailableError(
          makeThrowingPropObject('message', { code: 'PGRST205' })
        ),
        false
      );
      assert.equal(isSchemaUnavailableError(makeRevokedProxy()), false);

      // malformed and errorLessNon2xx always return false / 503 even with 404 + PGRST205
      for (const synthetic of [
        {
          ok: false as const,
          error: { code: 'PGRST205' },
          status: 404,
          malformed: true,
          errorLessNon2xx: false,
        },
        {
          ok: false as const,
          error: { code: 'PGRST205' },
          status: 404,
          malformed: false,
          errorLessNon2xx: true,
        },
      ]) {
        assert.equal(isSchemaUnavailablePlacePhotoFailure(synthetic), false);
        assert.equal(placePhotoPostgrestFailureStatus(synthetic), 503);
      }
    });
  });

  describe('authenticatePlacePhotoUser and tryAuthenticateOptionalPlacePhotoUser auth envelope guards', () => {
    it('fails closed with 503 AUTH_UNAVAILABLE on non-plain, throwing, or malformed auth result envelopes', async () => {
      const badAuthResults: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        { label: 'null', value: null },
        { label: 'undefined', value: undefined },
        { label: 'string', value: 'authenticated' },
        { label: 'array', value: [] },
        { label: 'Date', value: new Date() },
        { label: 'Map', value: new Map() },
        { label: 'RegExp', value: /auth/ },
        { label: 'custom class', value: new CustomAuthResult() },
        {
          label: 'own __proto__',
          value: makeOwnProtoObject({ ok: true, userId: USER_ID }),
        },
        {
          label: 'throwing proxy envelope',
          value: makeThrowingEnvelopeProxy(),
        },
        {
          label: 'ok:true with revoked proxy user',
          value: { ok: true, userId: USER_ID, user: makeRevokedProxy() },
        },
        {
          label: 'throwing ok getter',
          value: makeThrowingPropObject('ok', { userId: USER_ID }),
        },
        {
          label: 'throwing userId getter',
          value: makeThrowingPropObject('userId', { ok: true }),
        },
        {
          label: 'throwing email getter',
          value: makeThrowingPropObject('email', { ok: true, userId: USER_ID }),
        },
        {
          label: 'throwing user getter',
          value: makeThrowingPropObject('user', { ok: true, userId: USER_ID }),
        },
        {
          label: 'throwing response getter',
          value: makeThrowingPropObject('response', { ok: false }),
        },
        {
          label: 'ok:true with empty userId',
          value: { ok: true, userId: '   ' },
        },
        {
          label: 'ok:true with numeric userId',
          value: { ok: true, userId: 42 },
        },
        {
          label: 'ok:true with non-plain user',
          value: { ok: true, userId: USER_ID, user: new Date() },
        },
        {
          label: 'ok:true with non-string email',
          value: { ok: true, userId: USER_ID, email: 123 },
        },
        {
          label: 'ok:false without Response instance',
          value: { ok: false, response: { status: 401 } },
        },
        {
          label: 'ok:false with null response',
          value: { ok: false, response: null },
        },
      ];

      const headers = { 'Cache-Control': 'private, no-store', Vary: 'Origin' };
      const req = new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          headers: { Authorization: 'Bearer test-token' },
        }
      );

      for (const tc of badAuthResults) {
        setPlacePhotosTestOverrides({
          authenticate: async () => tc.value as never,
        });

        const authRes = await authenticatePlacePhotoUser(
          req,
          'upload place photos',
          headers
        );
        assert.equal(
          authRes.ok,
          false,
          `authenticatePlacePhotoUser must reject ${tc.label}`
        );
        if (!authRes.ok) {
          assert.equal(authRes.response.status, 503, tc.label);
          assert.equal(
            authRes.response.headers.get('cache-control'),
            'private, no-store'
          );
          const body = (await authRes.response.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'AUTH_UNAVAILABLE', tc.label);
        }

        const optRes = await tryAuthenticateOptionalPlacePhotoUser(
          req,
          headers
        );
        assert.equal(
          optRes,
          null,
          `tryAuthenticateOptionalPlacePhotoUser must return null for ${tc.label}`
        );
      }

      // Valid plain ok:true and ok:false envelopes still pass through
      setPlacePhotosTestOverrides({ authenticate: makeAuthStub() });
      const okAuth = await authenticatePlacePhotoUser(
        req,
        'upload place photos',
        headers
      );
      assert.equal(okAuth.ok, true);
      if (okAuth.ok) {
        assert.equal(okAuth.userId, USER_ID);
      }
      const okOpt = await tryAuthenticateOptionalPlacePhotoUser(req, headers);
      assert.equal(okOpt?.userId, USER_ID);

      setPlacePhotosTestOverrides({
        authenticate: async () => ({
          ok: false as const,
          response: NextResponse.json(
            { ok: false, error: 'Unauthorized', code: 'AUTH_INVALID' },
            { status: 401, headers }
          ),
        }),
      });
      const rejectedAuth = await authenticatePlacePhotoUser(
        req,
        'upload place photos',
        headers
      );
      assert.equal(rejectedAuth.ok, false);
      if (!rejectedAuth.ok) {
        assert.equal(rejectedAuth.response.status, 401);
      }
    });
  });

  describe('end-to-end route and helper fail-closed behavior on Wave 137 vectors', () => {
    const WAVE137_ROUTE_VECTORS: ReadonlyArray<{
      readonly label: string;
      readonly envelope: unknown;
    }> = [
      {
        label: 'HTTP 100 error-less',
        envelope: { data: [], error: null, status: 100 },
      },
      {
        label: 'HTTP 102 poisoned PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 102,
        },
      },
      {
        label: 'HTTP 205 error-less',
        envelope: { data: [], error: null, status: 205 },
      },
      {
        label: 'HTTP 205 poisoned 42P01',
        envelope: {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.place_photos" does not exist',
          },
          status: 205,
        },
      },
      {
        label: 'HTTP 302 error-less',
        envelope: { data: [], error: null, status: 302 },
      },
      {
        label: 'HTTP 304 poisoned PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 304,
        },
      },
      {
        label: 'HTTP 307 poisoned 42P01',
        envelope: {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 307,
        },
      },
      { label: 'custom class envelope', envelope: new CustomEnvelopeClass([]) },
      { label: 'Date envelope', envelope: new Date() },
      {
        label: 'own __proto__ envelope',
        envelope: makeOwnProtoObject({ data: [], error: null, status: 200 }),
      },
      {
        label: 'throwing proxy envelope',
        envelope: makeThrowingEnvelopeProxy(),
      },
      {
        label: 'revoked proxy row',
        envelope: { data: [makeRevokedProxy()], error: null, status: 200 },
      },
      {
        label: 'invalid status -0',
        envelope: { data: [], error: null, status: -0 },
      },
      {
        label: 'invalid count -1',
        envelope: { data: [], count: -1, error: null, status: 200 },
      },
      {
        label: 'sparse rows array',
        envelope: { data: makeSparseArray(true), error: null, status: 200 },
      },
      {
        label: 'own __proto__ row',
        envelope: {
          data: [makeOwnProtoObject(makeValidPhotoRow())],
          error: null,
          status: 200,
        },
      },
      {
        label: 'non-plain Date row',
        envelope: { data: [new Date()], error: null, status: 200 },
      },
    ];

    it('GET /api/v1/rate/places/[id]/photos returns 503 QUERY_FAILED instead of 200 [] on all Wave 137 vectors', async () => {
      for (const tc of WAVE137_ROUTE_VECTORS) {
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
        assert.equal(json.code, 'QUERY_FAILED', tc.label);
      }
    });

    it('GET /api/v1/rate/places/[id]/photos degrades optional auth cleanly when auth returns a non-plain envelope', async () => {
      setPlacePhotosTestOverrides({
        authenticate: async () => new CustomAuthResult() as never,
        readClient: makeMockClient(() => ({
          data: [makeValidPhotoRow()],
          error: null,
          status: 200,
        })),
      });

      const res = await getPhotos(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
          { headers: { Authorization: 'Bearer token-wave137' } }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        ok: boolean;
        data: { photos: unknown[]; my_photos: unknown[] };
      };
      assert.equal(json.ok, true);
      assert.equal(json.data.photos.length, 1);
      assert.equal(json.data.my_photos.length, 0);
    });

    it('POST /api/v1/rate/places/[id]/photos fails closed with 503 across auth, place check, owner check, review check, count check, and insert', async () => {
      // 1) Malformed auth envelope -> 503 AUTH_UNAVAILABLE
      setPlacePhotosTestOverrides({
        authenticate: async () => makeThrowingEnvelopeProxy() as never,
        adminClient: makeMockClient(() => ({
          data: null,
          error: null,
          status: 200,
        })),
      });
      const badAuthRes = await postPhoto(await makeUploadRequest(), {
        params: Promise.resolve({ id: PLACE_ID }),
      });
      assert.equal(badAuthRes.status, 503);
      assert.equal(
        ((await badAuthRes.json()) as { code: string }).code,
        'AUTH_UNAVAILABLE'
      );

      // 2) checkPlaceExists on 100/205/302 poisoned PGRST205 & non-plain row -> 503 PLACE_LOOKUP_FAILED
      const singleVectors: ReadonlyArray<{ label: string; envelope: unknown }> =
        [
          {
            label: '100 poisoned PGRST205',
            envelope: {
              data: null,
              error: { code: 'PGRST205', message: 'Could not find the table' },
              status: 100,
            },
          },
          {
            label: '205 poisoned 42P01',
            envelope: {
              data: null,
              error: { code: '42P01', message: 'relation does not exist' },
              status: 205,
            },
          },
          {
            label: '302 poisoned PGRST205',
            envelope: {
              data: null,
              error: { code: 'PGRST205', message: 'Could not find the table' },
              status: 302,
            },
          },
          {
            label: 'non-plain Date data',
            envelope: { data: new Date(), error: null, status: 200 },
          },
          {
            label: 'own __proto__ row',
            envelope: {
              data: makeOwnProtoObject({ master_id: PLACE_ID }),
              error: null,
              status: 200,
            },
          },
        ];

      for (const tc of singleVectors) {
        resetPlacePhotoRateLimitersForTests();
        const client = makeMockClient(() => tc.envelope);
        const existsRes = await checkPlaceExists(client, PLACE_ID);
        assert.deepEqual(
          existsRes,
          { exists: false, schemaUnavailable: false, lookupFailed: true },
          `checkPlaceExists (${tc.label})`
        );

        setPlacePhotosTestOverrides({
          authenticate: makeAuthStub(),
          adminClient: client,
        });
        const res = await postPhoto(await makeUploadRequest(), {
          params: Promise.resolve({ id: PLACE_ID }),
        });
        assert.equal(res.status, 503, `POST place check (${tc.label})`);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'PLACE_LOOKUP_FAILED'
        );
      }

      // 3) verifyVerifiedPlaceOwner & verifyReviewForPlaceAndAuthor on 205/302 poisoned PGRST205
      for (const status of [100, 205, 302]) {
        const poisoned = {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status,
        };

        const ownerClient = makeMockClient((ctx) => {
          if (ctx.table === 'master_products') {
            return { data: { item_id: ITEM_ID }, error: null, status: 200 };
          }
          return poisoned;
        });
        const ownerRes = await verifyVerifiedPlaceOwner(
          ownerClient,
          PLACE_ID,
          USER_ID
        );
        assert.equal(ownerRes.ok, false);
        if (!ownerRes.ok) {
          assert.equal(ownerRes.status, 503);
          assert.equal(ownerRes.code, 'QUERY_FAILED');
        }

        const reviewClient = makeMockClient(() => poisoned);
        const reviewRes = await verifyReviewForPlaceAndAuthor(
          reviewClient,
          PLACE_ID,
          REVIEW_ID,
          USER_ID
        );
        assert.equal(reviewRes.ok, false);
        if (!reviewRes.ok) {
          assert.equal(reviewRes.transientOutage, true);
          assert.equal(reviewRes.code, 'REVIEW_VERIFICATION_FAILED');
        }
      }

      // 4) 6-photo cap count query on 205 / 302 poisoned PGRST205 / non-plain count data -> 503 and zero uploads
      for (const tc of [
        {
          label: '205 poisoned PGRST205',
          envelope: {
            data: null,
            count: 0,
            error: { code: 'PGRST205', message: 'Could not find the table' },
            status: 205,
          },
        },
        {
          label: '302 error-less',
          envelope: { data: null, count: 0, error: null, status: 302 },
        },
        {
          label: 'count with non-plain array element',
          envelope: { data: [new Date()], count: 1, error: null, status: 200 },
        },
      ]) {
        resetPlacePhotoRateLimitersForTests();
        const uploaded = new Set<string>();
        setPlacePhotosTestOverrides({
          authenticate: makeAuthStub(),
          adminClient: makeMockClient(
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
          ),
        });
        const res = await postPhoto(
          await makeUploadRequest({ source: 'review', reviewId: REVIEW_ID }),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(res.status, 503, `count check (${tc.label})`);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'QUERY_FAILED'
        );
        assert.equal(uploaded.size, 0);
      }

      // 5) Metadata insert returning HTTP 205 cleans up Storage and returns 503
      resetPlacePhotoRateLimitersForTests();
      const uploaded = new Set<string>();
      const removed: string[][] = [];
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: makeMockClient(
          (ctx) => {
            if (ctx.table === 'place_details') {
              return {
                data: { master_id: PLACE_ID },
                error: null,
                status: 200,
              };
            }
            if (ctx.table === 'place_photos' && ctx.op === 'insert') {
              return {
                data: null,
                error: {
                  code: 'PGRST205',
                  message: 'Could not find the table',
                },
                status: 205,
              };
            }
            return { data: null, error: null, status: 200 };
          },
          { uploaded, removed }
        ),
      });
      const insert205Res = await postPhoto(await makeUploadRequest(), {
        params: Promise.resolve({ id: PLACE_ID }),
      });
      assert.equal(insert205Res.status, 503);
      assert.equal(removed.length, 1);
      assert.equal(uploaded.size, 0);
    });

    it('PATCH/DELETE photo item, POST photo report, and GET/PATCH admin place-photos fail closed with 503 on 1xx/205/3xx and non-plain envelopes', async () => {
      const poisoned302 = {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 302,
      };

      // PATCH /places/[id]/photos/[photoId]
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: makeMockClient((ctx) => {
          if (ctx.table === 'master_products') {
            return { data: { item_id: ITEM_ID }, error: null, status: 200 };
          }
          if (ctx.table === 'business_claims') {
            return { data: [{ id: 'claim-1' }], error: null, status: 200 };
          }
          return poisoned302;
        }),
      });
      const patchRes = await patchPhoto(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'PATCH',
            headers: {
              Authorization: 'Bearer token-wave137',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ is_primary: true }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(patchRes.status, 503);
      assert.equal(
        ((await patchRes.json()) as { code: string }).code,
        'QUERY_FAILED'
      );

      // DELETE /places/[id]/photos/[photoId] with poisoned 205 on delete
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: makeMockClient((ctx) => {
          if (ctx.op === 'select') {
            return { data: makeValidPhotoRow(), error: null, status: 200 };
          }
          return {
            data: null,
            error: { code: '42P01', message: 'relation does not exist' },
            status: 205,
          };
        }),
      });
      const deleteRes = await deletePhoto(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'DELETE',
            headers: { Authorization: 'Bearer token-wave137' },
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(deleteRes.status, 503);
      assert.equal(
        ((await deleteRes.json()) as { code: string }).code,
        'QUERY_FAILED'
      );

      // POST /places/[id]/photos/[photoId]/report with poisoned 100 on insert
      setPlacePhotosTestOverrides({
        authenticate: makeAuthStub(),
        adminClient: makeMockClient((ctx) => {
          if (ctx.table === 'place_photos') {
            return { data: makeValidPhotoRow(), error: null, status: 200 };
          }
          return {
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 100,
          };
        }),
      });
      const reportRes = await postReport(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer token-wave137',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ reason: 'spam' }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(reportRes.status, 503);
      assert.equal(
        ((await reportRes.json()) as { code: string }).code,
        'QUERY_FAILED'
      );

      // GET /admin/place-photos on 205, 302 poisoned PGRST205, and sparse array -> 503
      for (const tc of WAVE137_ROUTE_VECTORS.slice(0, 8)) {
        setPlacePhotosTestOverrides({
          adminClient: makeMockClient(() => tc.envelope),
        });
        const adminGetRes = await getAdminPhotos(
          new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
            headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
          })
        );
        assert.equal(
          adminGetRes.status,
          503,
          `GET admin place-photos (${tc.label}) must be 503`
        );
        assert.equal(
          ((await adminGetRes.json()) as { code: string }).code,
          'QUERY_FAILED'
        );
      }

      // PATCH /admin/place-photos on 205 poisoned PGRST205 -> 503
      setPlacePhotosTestOverrides({
        adminClient: makeMockClient(() => ({
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 205,
        })),
      });
      const adminPatchRes = await patchAdminPhoto(
        new NextRequest('http://localhost/api/v1/rate/admin/place-photos', {
          method: 'PATCH',
          headers: {
            'X-Rate-Moderation-Secret': ADMIN_SECRET,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ photo_id: PHOTO_ID, action: 'approve' }),
        })
      );
      assert.equal(adminPatchRes.status, 503);
      assert.equal(
        ((await adminPatchRes.json()) as { code: string }).code,
        'QUERY_FAILED'
      );

      // batchLookupPlaceSummaries fails closed (empty map, never throws) on Wave 137 vectors
      for (const tc of [
        { data: makeSparseArray(true), error: null, status: 200 },
        {
          data: [makeOwnProtoObject({ id: PLACE_ID })],
          error: null,
          status: 200,
        },
        { data: null, error: null, status: 205 },
        new CustomEnvelopeClass([]),
      ]) {
        const summaries = await batchLookupPlaceSummaries(
          makeMockClient(() => tc),
          'master_products',
          [PLACE_ID]
        );
        assert.equal(summaries.size, 0);
      }
    });
  });
});
