import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  authenticatePlacePhotoUser,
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
import { GET as getAdminPhotos } from '@/app/api/v1/rate/admin/place-photos/route';
import {
  GET as getPhotos,
  POST as postPhoto,
} from '@/app/api/v1/rate/places/[id]/photos/route';
import {
  DELETE as deletePhoto,
  PATCH as patchPhoto,
} from '@/app/api/v1/rate/places/[id]/photos/[photoId]/route';
import { POST as postReport } from '@/app/api/v1/rate/places/[id]/photos/[photoId]/report/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115257';
const PHOTO_ID = '44444444-4444-4444-8444-444444445257';
const REVIEW_ID = '22222222-2222-4222-8222-222222225257';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5257';
const ADMIN_SECRET = 'test-place-photos-wave139-secret-5257';

interface QueryContext {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly head: boolean;
  readonly terminal: 'single' | 'maybeSingle' | 'then';
}

function makeMockClient(
  handler: (ctx: QueryContext) => unknown
): PlacePhotosAdminClient {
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
            return { data: { path }, error: null };
          },
          async remove(paths: string[]) {
            return { data: paths.map((name) => ({ name })), error: null };
          },
        };
      },
    },
  } as unknown as PlacePhotosAdminClient;
}

function makeValidPhotoRow(overrides?: Record<string, unknown>) {
  return {
    id: PHOTO_ID,
    place_id: PLACE_ID,
    uploader_id: USER_ID,
    uploader_display_name: 'Wave 139 Tester',
    source: 'owner',
    review_id: null,
    storage_path: `${PLACE_ID}/${PHOTO_ID}.webp`,
    thumb_storage_path: `${PLACE_ID}/${PHOTO_ID}_thumb.webp`,
    width: 240,
    height: 180,
    status: 'approved',
    is_primary: false,
    moderation_reason: null,
    report_count: 0,
    created_at: '2026-12-26T16:00:00.000Z',
    ...overrides,
  };
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({ status: 503 }, {});
  revoke();
  return proxy;
}

function makeThrowingStatusError(base: Record<string, unknown> = {}): object {
  return Object.defineProperty({ ...base }, 'status', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('error.status getter exploded');
    },
  });
}

class CustomHeadersClass {
  Vary = 'Origin';
  'X-Custom' = 'should-not-copy';
}

class PrototypeStatusError extends Error {
  get status(): number {
    return 503;
  }
}

describe('place-photos Wave 139 parity hardening (DOS/Rate#5257)', () => {
  const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;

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
  });

  describe('envelope.error.status outage classification when top-level envelope.status is null', () => {
    const NUMERIC_OUTAGE_ERROR_STATUSES: ReadonlyArray<{
      readonly label: string;
      readonly status: number;
    }> = [
      { label: '0', status: 0 },
      { label: '-0', status: -0 },
      { label: 'NaN', status: Number.NaN },
      { label: 'Infinity', status: Number.POSITIVE_INFINITY },
      { label: '-Infinity', status: Number.NEGATIVE_INFINITY },
      { label: '-1 (negative)', status: -1 },
      { label: '99 (below 100)', status: 99 },
      { label: '100', status: 100 },
      { label: '102', status: 102 },
      { label: '103', status: 103 },
      { label: '199', status: 199 },
      { label: '200.5 (non-integer)', status: 200.5 },
      { label: '204', status: 204 },
      { label: '205', status: 205 },
      { label: '300', status: 300 },
      { label: '301', status: 301 },
      { label: '302', status: 302 },
      { label: '304', status: 304 },
      { label: '307', status: 307 },
      { label: '308', status: 308 },
      { label: '399', status: 399 },
      { label: '404.5 (non-integer)', status: 404.5 },
      { label: '429', status: 429 },
      { label: '500', status: 500 },
      { label: '502', status: 502 },
      { label: '503', status: 503 },
      { label: '504', status: 504 },
      { label: '599', status: 599 },
      { label: '600 (out-of-range)', status: 600 },
      { label: '999 (out-of-range)', status: 999 },
    ];

    const STRING_OUTAGE_ERROR_STATUSES: ReadonlyArray<string> = [
      '0',
      ' 0 ',
      '-0',
      ' -0 ',
      '099',
      '100',
      '102',
      '199',
      '204',
      '205',
      '300',
      '301',
      '302',
      '304',
      '307',
      '308',
      '399',
      '429',
      '500',
      '502',
      '503',
      ' 503 ',
      '504',
      '599',
      '600',
      '999',
    ];

    it('classifies numeric outage and invalid error.status values as 503 outages even when envelope.status is null', () => {
      for (const tc of NUMERIC_OUTAGE_ERROR_STATUSES) {
        for (const errBody of [
          { status: tc.status, message: 'upstream error' },
          {
            code: 'PGRST205',
            status: tc.status,
            message: 'Could not find the table rate.place_photos',
          },
          {
            code: '42P01',
            status: tc.status,
            message: 'relation "rate.place_photos" does not exist',
          },
        ]) {
          const res = validatePlacePhotoPostgrestEnvelope(
            { data: null, error: errBody },
            { expectArray: true }
          );
          assert.equal(res.ok, false, tc.label);
          if (!res.ok) {
            assert.equal(res.status, null, tc.label);
            assert.equal(
              isSchemaUnavailablePlacePhotoFailure(res),
              false,
              `must not treat error.status=${tc.label} as schema_unavailable`
            );
            assert.equal(
              placePhotoPostgrestFailureStatus(res),
              503,
              `must classify error.status=${tc.label} as 503`
            );
          }
        }
      }
    });

    it('classifies stringified outage error.status values as 503 outages even when envelope.status is null', () => {
      for (const rawStatus of STRING_OUTAGE_ERROR_STATUSES) {
        const res = validatePlacePhotoPostgrestEnvelope(
          {
            data: null,
            error: {
              code: 'PGRST205',
              status: rawStatus,
              message: 'Could not find the table rate.place_photos',
            },
          },
          { expectArray: false }
        );
        assert.equal(res.ok, false, rawStatus);
        if (!res.ok) {
          assert.equal(res.status, null, rawStatus);
          assert.equal(
            isSchemaUnavailablePlacePhotoFailure(res),
            false,
            `string error.status=${JSON.stringify(rawStatus)} must not be schema_unavailable`
          );
          assert.equal(
            placePhotoPostgrestFailureStatus(res),
            503,
            `string error.status=${JSON.stringify(rawStatus)} must classify as 503`
          );
        }
      }
    });

    it('treats throwing error.status getters, revoked proxies, prototype-status Error instances, and null-proto outage errors as 503', () => {
      const nullProtoOutage = Object.assign(Object.create(null), {
        code: 'PGRST205',
        status: 503,
      });
      const throwingProxy = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'status') {
              throw new Error('proxy status trap exploded');
            }
            return undefined;
          },
        }
      );

      const hostileErrors: ReadonlyArray<{
        readonly label: string;
        readonly error: unknown;
      }> = [
        {
          label: 'throwing status getter',
          error: makeThrowingStatusError({ code: 'PGRST205' }),
        },
        { label: 'revoked proxy error', error: makeRevokedProxy() },
        { label: 'throwing proxy status trap', error: throwingProxy },
        {
          label: 'Error subclass with prototype status=503',
          error: new PrototypeStatusError('upstream unavailable'),
        },
        {
          label: 'Object.create(null) with status=503',
          error: nullProtoOutage,
        },
      ];

      for (const tc of hostileErrors) {
        const res = validatePlacePhotoPostgrestEnvelope(
          { data: null, error: tc.error },
          { expectArray: true }
        );
        assert.equal(res.ok, false, tc.label);
        if (!res.ok) {
          assert.equal(res.status, null, tc.label);
          assert.equal(
            isSchemaUnavailablePlacePhotoFailure(res),
            false,
            tc.label
          );
          assert.equal(placePhotoPostgrestFailureStatus(res), 503, tc.label);
        }
      }
    });

    it('overrides benign top-level status (200 or 404) when error.status is an outage status', () => {
      for (const topStatus of [200, 404]) {
        const res = validatePlacePhotoPostgrestEnvelope(
          {
            data: null,
            error: {
              code: 'PGRST205',
              status: 503,
              message: 'Could not find the table',
            },
            status: topStatus,
          },
          { expectArray: false }
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(isSchemaUnavailablePlacePhotoFailure(res), false);
          assert.equal(placePhotoPostgrestFailureStatus(res), 503);
        }
      }
    });

    it('preserves accurate classification for genuine non-outage 4xx errors', () => {
      const schemaCases: ReadonlyArray<{
        readonly label: string;
        readonly envelope: unknown;
      }> = [
        {
          label: 'PGRST205 with error.status 404 and null envelope status',
          envelope: {
            data: null,
            error: {
              code: 'PGRST205',
              status: 404,
              message: 'Could not find the table rate.place_photos',
            },
          },
        },
        {
          label: '42P01 with error.status 400 and null envelope status',
          envelope: {
            data: null,
            error: {
              code: '42P01',
              status: 400,
              message: 'relation "rate.place_photos" does not exist',
            },
          },
        },
        {
          label: 'PGRST205 with string error.status "404"',
          envelope: {
            data: null,
            error: {
              code: 'PGRST205',
              status: '404',
              message: 'Could not find the table',
            },
          },
        },
        {
          label: '42P01 with top-level status 404 and no error.status',
          envelope: {
            data: null,
            error: {
              code: '42P01',
              message: 'relation "rate.place_photos" does not exist',
            },
            status: 404,
          },
        },
      ];

      for (const tc of schemaCases) {
        const res = validatePlacePhotoPostgrestEnvelope(tc.envelope, {
          expectArray: true,
        });
        assert.equal(res.ok, false, tc.label);
        if (!res.ok) {
          assert.equal(
            isSchemaUnavailablePlacePhotoFailure(res),
            true,
            tc.label
          );
          assert.equal(placePhotoPostgrestFailureStatus(res), 500, tc.label);
        }
      }

      const dbConstraintCases: ReadonlyArray<{
        readonly label: string;
        readonly envelope: unknown;
      }> = [
        {
          label: '23505 unique violation with error.status 409',
          envelope: {
            data: null,
            error: {
              code: '23505',
              status: 409,
              message: 'duplicate key value violates unique constraint',
            },
          },
        },
        {
          label: '23503 foreign key violation with error.status 400',
          envelope: {
            data: null,
            error: {
              code: '23503',
              status: 400,
              message: 'insert or update violates foreign key constraint',
            },
          },
        },
        {
          label: '22P02 invalid input syntax with error.status 422',
          envelope: {
            data: null,
            error: {
              code: '22P02',
              status: 422,
              message: 'invalid input syntax for type uuid',
            },
          },
        },
        {
          label: '23505 with string error.status "409"',
          envelope: {
            data: null,
            error: {
              code: '23505',
              status: '409',
              message: 'duplicate key',
            },
          },
        },
        {
          label: '23505 with non-HTTP string error.status "CONFLICT"',
          envelope: {
            data: null,
            error: {
              code: '23505',
              status: 'CONFLICT',
              message: 'duplicate key',
            },
          },
        },
        {
          label: '23505 with null error.status',
          envelope: {
            data: null,
            error: {
              code: '23505',
              status: null,
              message: 'duplicate key',
            },
          },
        },
        {
          label: 'primitive string error with null envelope status',
          envelope: {
            data: null,
            error: 'constraint check failed',
          },
        },
      ];

      for (const tc of dbConstraintCases) {
        const res = validatePlacePhotoPostgrestEnvelope(tc.envelope, {
          expectArray: false,
        });
        assert.equal(res.ok, false, tc.label);
        if (!res.ok) {
          assert.equal(
            isSchemaUnavailablePlacePhotoFailure(res),
            false,
            tc.label
          );
          assert.equal(placePhotoPostgrestFailureStatus(res), 500, tc.label);
        }
      }
    });
  });

  describe('sanitized 503 AUTH_UNAVAILABLE headers and fail-closed auth throws', () => {
    it('strips case-insensitive cache-control, prototype keys, and non-string entries while preserving safe headers', async () => {
      setPlacePhotosTestOverrides({
        authenticate: async () => null as never,
      });

      const req = new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          headers: { Authorization: 'Bearer token-wave139' },
        }
      );

      const mixedHeaders: Record<string, unknown> = {
        Vary: 'Origin',
        'X-Request-Id': 'req-5257',
        'cache-control': 'public, max-age=3600',
        'CACHE-CONTROL': 'public, s-maxage=86400',
        constructor: 'evil-ctor',
        prototype: 'evil-proto',
        'X-Numeric': 42,
        'X-Null': null,
        'X-Object': { nested: true },
      };

      const res = await authenticatePlacePhotoUser(
        req,
        'upload place photos',
        mixedHeaders as Record<string, string>
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.response.status, 503);
        assert.equal(
          res.response.headers.get('cache-control'),
          'private, no-store'
        );
        assert.equal(res.response.headers.get('vary'), 'Origin');
        assert.equal(res.response.headers.get('x-request-id'), 'req-5257');
        assert.equal(res.response.headers.get('constructor'), null);
        assert.equal(res.response.headers.get('prototype'), null);
        assert.equal(res.response.headers.get('x-numeric'), null);
        assert.equal(res.response.headers.get('x-null'), null);
        assert.equal(res.response.headers.get('x-object'), null);
        const body = (await res.response.json()) as {
          ok: boolean;
          code: string;
        };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'AUTH_UNAVAILABLE');
      }
    });

    it('guards against non-plain, own-__proto__, revoked-proxy, and throwing header objects', async () => {
      setPlacePhotosTestOverrides({
        authenticate: async () => undefined as never,
      });

      const req = new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          headers: { Authorization: 'Bearer token-wave139' },
        }
      );

      const ownProtoHeaders = Object.defineProperty(
        { Vary: 'Origin' },
        '__proto__',
        {
          value: { polluted: true },
          enumerable: true,
          configurable: true,
          writable: true,
        }
      );

      const throwingHeaderObj = Object.defineProperty(
        { Vary: 'Origin' },
        'X-Explode',
        {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error('header getter exploded');
          },
        }
      );

      const throwingProxyHeaders = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error('header proxy ownKeys exploded');
          },
        }
      );

      const hostileHeaderInputs: ReadonlyArray<{
        readonly label: string;
        readonly headers: unknown;
      }> = [
        { label: 'undefined', headers: undefined },
        { label: 'null', headers: null },
        { label: 'string', headers: 'Vary: Origin' },
        { label: 'array', headers: ['Vary', 'Origin'] },
        { label: 'Date', headers: new Date() },
        { label: 'Map', headers: new Map([['Vary', 'Origin']]) },
        { label: 'Headers instance', headers: new Headers({ Vary: 'Origin' }) },
        { label: 'custom class instance', headers: new CustomHeadersClass() },
        { label: 'object with own __proto__', headers: ownProtoHeaders },
        { label: 'revoked proxy', headers: makeRevokedProxy() },
        { label: 'throwing getter object', headers: throwingHeaderObj },
        { label: 'throwing proxy', headers: throwingProxyHeaders },
      ];

      for (const tc of hostileHeaderInputs) {
        const res = await authenticatePlacePhotoUser(
          req,
          'upload place photos',
          tc.headers as Record<string, string>
        );
        assert.equal(res.ok, false, tc.label);
        if (!res.ok) {
          assert.equal(res.response.status, 503, tc.label);
          assert.equal(
            res.response.headers.get('cache-control'),
            'private, no-store',
            tc.label
          );
          assert.equal(res.response.headers.get('x-custom'), null, tc.label);
          const body = (await res.response.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(body.ok, false, tc.label);
          assert.equal(body.code, 'AUTH_UNAVAILABLE', tc.label);
        }
      }
    });

    it('catches async, sync, and hostile throws from auth provider fail-closed in authenticatePlacePhotoUser and tryAuthenticateOptionalPlacePhotoUser', async () => {
      const req = new NextRequest(
        `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
        {
          headers: { Authorization: 'Bearer token-wave139' },
        }
      );

      const throwingProviders: ReadonlyArray<{
        readonly label: string;
        readonly authenticate: () => never;
      }> = [
        {
          label: 'async Error rejection',
          authenticate: (async () => {
            throw new Error('auth backend network timeout');
          }) as never,
        },
        {
          label: 'synchronous Error throw',
          authenticate: (() => {
            throw new Error('sync auth crash');
          }) as never,
        },
        {
          label: 'thrown revoked proxy',
          authenticate: (async () => {
            throw makeRevokedProxy();
          }) as never,
        },
        {
          label: 'thrown null primitive',
          authenticate: (async () => {
            throw null;
          }) as never,
        },
      ];

      const callerHeaders = {
        Vary: 'Origin',
        'cache-control': 'public, max-age=600',
      };

      for (const tc of throwingProviders) {
        setPlacePhotosTestOverrides({ authenticate: tc.authenticate });

        const authRes = await authenticatePlacePhotoUser(
          req,
          'upload place photos',
          callerHeaders
        );
        assert.equal(authRes.ok, false, tc.label);
        if (!authRes.ok) {
          assert.equal(authRes.response.status, 500, tc.label);
          assert.equal(
            authRes.response.headers.get('cache-control'),
            'private, no-store',
            tc.label
          );
          assert.equal(
            authRes.response.headers.get('vary'),
            'Origin',
            tc.label
          );
          const body = (await authRes.response.json()) as {
            ok: boolean;
            code: string;
            error: string;
          };
          assert.deepEqual(
            body,
            {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            },
            tc.label
          );
        }

        const optRes = await tryAuthenticateOptionalPlacePhotoUser(
          req,
          callerHeaders
        );
        assert.equal(
          optRes,
          null,
          `tryAuthenticateOptionalPlacePhotoUser must return null on ${tc.label}`
        );
      }

      // Throwing provider combined with throwing headers still fails closed cleanly
      const throwingHeaders = Object.defineProperty({}, 'X-Boom', {
        enumerable: true,
        get() {
          throw new Error('headers exploded');
        },
      });
      setPlacePhotosTestOverrides({
        authenticate: async () => {
          throw new Error('auth exploded');
        },
      });
      const combinedRes = await authenticatePlacePhotoUser(
        req,
        'upload place photos',
        throwingHeaders as Record<string, string>
      );
      assert.equal(combinedRes.ok, false);
      if (!combinedRes.ok) {
        assert.equal(combinedRes.response.status, 500);
        assert.equal(
          combinedRes.response.headers.get('cache-control'),
          'private, no-store'
        );
        assert.deepEqual(await combinedRes.response.json(), {
          ok: false,
          error: 'Internal server error',
          code: 'INTERNAL_ERROR',
        });
      }
      assert.equal(
        await tryAuthenticateOptionalPlacePhotoUser(
          req,
          throwingHeaders as Record<string, string>
        ),
        null
      );
    });
  });

  describe('end-to-end helper and route parity behavior', () => {
    it('verifyVerifiedPlaceOwner and verifyReviewForPlaceAndAuthor map error.status outages with null envelope status to 503 / transientOutage', async () => {
      for (const errObj of [
        {
          code: 'PGRST205',
          status: 503,
          message: 'Could not find the table rate.master_products',
        },
        { code: '42P01', status: '429', message: 'rate limited' },
        { status: 0, message: 'network failure' },
        makeThrowingStatusError({ code: 'PGRST205' }),
      ]) {
        const client = makeMockClient(() => ({
          data: null,
          error: errObj,
        }));

        const ownerRes = await verifyVerifiedPlaceOwner(
          client,
          PLACE_ID,
          USER_ID
        );
        assert.equal(ownerRes.ok, false);
        if (!ownerRes.ok) {
          assert.equal(ownerRes.status, 503);
          assert.equal(ownerRes.code, 'QUERY_FAILED');
        }

        const reviewRes = await verifyReviewForPlaceAndAuthor(
          client,
          PLACE_ID,
          REVIEW_ID,
          USER_ID
        );
        assert.equal(reviewRes.ok, false);
        if (!reviewRes.ok) {
          assert.equal(reviewRes.code, 'REVIEW_VERIFICATION_FAILED');
          assert.equal(reviewRes.transientOutage, true);
        }
      }

      // Genuine 409 DB constraint error remains 500 QUERY_FAILED (not 503)
      const constraintClient = makeMockClient(() => ({
        data: null,
        error: { code: '23505', status: 409, message: 'duplicate key' },
      }));
      const constraintOwnerRes = await verifyVerifiedPlaceOwner(
        constraintClient,
        PLACE_ID,
        USER_ID
      );
      assert.equal(constraintOwnerRes.ok, false);
      if (!constraintOwnerRes.ok) {
        assert.equal(constraintOwnerRes.status, 500);
        assert.equal(constraintOwnerRes.code, 'QUERY_FAILED');
      }
    });

    it('GET place-photos returns 503 on error.status outage with null envelope status and degrades gracefully when optional auth throws', async () => {
      const outageClient = makeMockClient(() => ({
        data: null,
        error: {
          code: 'PGRST205',
          status: 503,
          message: 'Could not find the table rate.place_photos',
        },
      }));
      setPlacePhotosTestOverrides({ readClient: outageClient });

      const outageRes = await getPhotos(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assert.equal(outageRes.status, 503);
      const outageBody = (await outageRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(outageBody.ok, false);
      assert.equal(outageBody.code, 'QUERY_FAILED');

      // When optional auth throws on GET with Authorization header, route still returns 200 public photos
      const okClient = makeMockClient(() => ({
        data: [makeValidPhotoRow()],
        error: null,
        status: 200,
      }));
      setPlacePhotosTestOverrides({
        readClient: okClient,
        adminClient: okClient,
        authenticate: async () => {
          throw new Error('optional auth crashed');
        },
      });

      const okRes = await getPhotos(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
          {
            headers: { Authorization: 'Bearer token-wave139' },
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as {
        ok: boolean;
        data: { photos: unknown[] };
      };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.data.photos.length, 1);
    });

    it('authenticated write routes return sanitized 500 INTERNAL_ERROR with private no-store when auth provider throws', async () => {
      setPlacePhotosTestOverrides({
        authenticate: async () => {
          throw new Error('auth provider unavailable');
        },
      });

      const postRes = await postPhoto(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos`,
          {
            method: 'POST',
            headers: { Authorization: 'Bearer token-wave139' },
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assert.equal(postRes.status, 500);
      assert.equal(postRes.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await postRes.json(), {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });

      const patchRes = await patchPhoto(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'PATCH',
            headers: {
              Authorization: 'Bearer token-wave139',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ is_primary: true }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(patchRes.status, 500);
      assert.equal(patchRes.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await patchRes.json(), {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });

      const deleteRes = await deletePhoto(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'DELETE',
            headers: { Authorization: 'Bearer token-wave139' },
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(deleteRes.status, 500);
      assert.equal(deleteRes.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await deleteRes.json(), {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });

      const reportRes = await postReport(
        new NextRequest(
          `http://localhost/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer token-wave139',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ reason: 'spam' }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(reportRes.status, 500);
      assert.equal(reportRes.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await reportRes.json(), {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });
    });

    it('GET admin/place-photos returns 503 QUERY_FAILED when queue query carries error.status outage with null envelope status', async () => {
      const outageClient = makeMockClient(() => ({
        data: null,
        error: {
          code: '42P01',
          status: 503,
          message: 'relation "rate.place_photos" does not exist',
        },
      }));
      setPlacePhotosTestOverrides({ adminClient: outageClient });

      const res = await getAdminPhotos(
        new NextRequest(
          'http://localhost/api/v1/rate/admin/place-photos?status=pending',
          {
            headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
          }
        )
      );
      assert.equal(res.status, 503);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'QUERY_FAILED');
    });
  });
});
