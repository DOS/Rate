/**
 * Behavioral hardening tests for:
 * - apps/web/src/app/api/v1/rate/places/[id]/photos/[photoId]/route.ts (OPTIONS, PATCH, DELETE)
 * - apps/web/src/app/api/v1/rate/places/[id]/photos/[photoId]/report/route.ts (OPTIONS, POST)
 * - apps/web/src/app/api/v1/rate/places/[id]/claim/route.ts (OPTIONS, GET, POST, PATCH)
 *
 * Verifies top-level try/catch guards, rejected/malformed context.params handling,
 * sanitized 500 JSON responses without leaking internal details, and
 * Cache-Control: private, no-store across all error and sensitive responses.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import {
  resetPlaceClaimsRateLimitersForTests,
  resetPlaceClaimsTestOverrides,
  setPlaceClaimsTestOverrides,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import * as photoItemRoute from '../places/[id]/photos/[photoId]/route';
import * as photoReportRoute from '../places/[id]/photos/[photoId]/report/route';
import * as placeClaimRoute from '../places/[id]/claim/route';

const PLACE_ID = '11111111-1111-4111-8111-111111111111';
const PLACE_ITEM_ID = '99999999-9999-4999-8999-999999999999';
const PHOTO_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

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
    `${prefix}: ECONNREFUSED 10.42.0.19:5432 postgres://admin:s3cr3t_db_pass@pg-internal.dos.local/rate SELECT * FROM rate.business_claims`
  );
  err.stack = `Error: ${err.message}\n    at Object.<anonymous> (/srv/app/internal/db.ts:99:11)`;
  return err;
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

async function assertSanitized500Error(
  res: Response,
  label: string
): Promise<void> {
  assert.equal(res.status, 500, `${label}: expected HTTP 500`);
  assertPrivateNoStore(res, label);
  const rawText = await res.text();
  assertNoSensitiveLeak(rawText, label);
  const json = JSON.parse(rawText) as Record<string, unknown>;
  assert.equal(json.ok, false, `${label}: expected ok=false`);
  assert.equal(typeof json.error, 'string', `${label}: expected string error`);
  assert.equal(typeof json.code, 'string', `${label}: expected string code`);
}

function makeThrowingHeadersRequest(url: string, method: string): NextRequest {
  const req = new NextRequest(url, { method });
  Object.defineProperty(req, 'headers', {
    get() {
      throw makeSensitiveError('headers-access-failed');
    },
  });
  return req;
}

function makeThrowingBodyRequest(
  url: string,
  method: string,
  headers?: Record<string, string>
): NextRequest {
  const req = new NextRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({}),
  });
  Object.defineProperty(req, 'body', {
    get() {
      throw makeSensitiveError('body-stream-failed');
    },
  });
  Object.defineProperty(req, 'text', {
    value: () => Promise.reject(makeSensitiveError('body-text-failed')),
  });
  return req;
}

function makeAuthenticatedStub(userId = USER_ID) {
  return async () => ({
    ok: true as const,
    userId,
    email: 'owner@example.com',
    user: {
      id: userId,
      email: 'owner@example.com',
      app_metadata: {},
      user_metadata: { display_name: 'Owner User' },
      aud: 'authenticated',
      created_at: '2026-01-01T00:00:00.000Z',
    } as never,
    rateClient: {} as never,
  });
}

function makeThrowingClient(tableToThrow?: string): PlacePhotosAdminClient {
  return {
    schema: () => ({
      from: (table: string) => {
        if (!tableToThrow || table === tableToThrow) {
          throw makeSensitiveError(`db-throw-${table}`);
        }
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  limit: async () => ({
                    data: [{ id: 'claim-1' }],
                    error: null,
                  }),
                }),
                maybeSingle: async () => ({
                  data: {
                    id: PHOTO_ID,
                    place_id: PLACE_ID,
                    uploader_id: USER_ID,
                    status: 'approved',
                    is_primary: false,
                    report_count: 0,
                    storage_path: `${PLACE_ID}/${PHOTO_ID}.webp`,
                    thumb_storage_path: `${PLACE_ID}/${PHOTO_ID}-thumb.webp`,
                  },
                  error: null,
                }),
              }),
              maybeSingle: async () => ({
                data:
                  table === 'master_products'
                    ? { item_id: PLACE_ITEM_ID }
                    : table === 'place_details'
                      ? { master_id: PLACE_ID, website: 'https://cafe.vn' }
                      : null,
                error: null,
              }),
            }),
          }),
        };
      },
    }),
    storage: {
      from: () => ({
        remove: async () => {
          throw makeSensitiveError('storage-remove-failed');
        },
      }),
    },
  } as unknown as PlacePhotosAdminClient;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    { id: PLACE_ID, photoId: PHOTO_ID },
    {}
  );
  revoke();
  return proxy;
}

describe('places photos, report & claim route hardening (DOS/Rate#4074)', () => {
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;
  const prevRevSecret = process.env.RATE_REVALIDATE_SECRET;

  beforeEach(() => {
    delete process.env.RATE_MODERATION_ADMIN_SECRET;
    delete process.env.RATE_REVALIDATE_SECRET;
    resetPlacePhotosTestOverrides();
    resetPlacePhotoRateLimitersForTests();
    resetPlaceClaimsTestOverrides();
    resetPlaceClaimsRateLimitersForTests();
  });

  afterEach(() => {
    resetPlacePhotosTestOverrides();
    resetPlacePhotoRateLimitersForTests();
    resetPlaceClaimsTestOverrides();
    resetPlaceClaimsRateLimitersForTests();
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

  it('exports only valid Next.js App Router route symbols', () => {
    for (const [name, mod] of [
      ['places/[id]/photos/[photoId]', photoItemRoute],
      ['places/[id]/photos/[photoId]/report', photoReportRoute],
      ['places/[id]/claim', placeClaimRoute],
    ] as const) {
      const keys = Object.keys(mod);
      assert.ok(keys.length > 0, `${name}: expected route exports`);
      for (const key of keys) {
        assert.ok(
          VALID_NEXT_ROUTE_EXPORTS.has(key),
          `${name}: unexpected non-Next export "${key}"`
        );
      }
    }
  });

  describe('rejected and malformed context.params across all 6 handlers', () => {
    type PhotoContext = { params: Promise<{ id: string; photoId: string }> };
    type ClaimContext = { params: Promise<{ id: string }> };

    const photoParamCases: ReadonlyArray<{
      readonly label: string;
      readonly makeContext: () => PhotoContext;
    }> = [
      {
        label: 'rejected params promise',
        makeContext: () =>
          ({
            params: Promise.reject(
              makeSensitiveError('route-params-secret-boom')
            ),
          }) as unknown as PhotoContext,
      },
      {
        label: 'undefined context',
        makeContext: () => undefined as unknown as PhotoContext,
      },
      {
        label: 'null params payload',
        makeContext: () =>
          ({ params: Promise.resolve(null) }) as unknown as PhotoContext,
      },
      {
        label: 'array params payload',
        makeContext: () =>
          ({
            params: Promise.resolve([PLACE_ID, PHOTO_ID]),
          }) as unknown as PhotoContext,
      },
      {
        label: 'revoked Proxy params payload',
        makeContext: () =>
          ({
            params: Promise.resolve(makeRevokedProxy()),
          }) as unknown as PhotoContext,
      },
      {
        label: 'non-string id and photoId',
        makeContext: () =>
          ({
            params: Promise.resolve({ id: 123, photoId: ['bad'] }),
          }) as unknown as PhotoContext,
      },
      {
        label: 'throwing getter on params.photoId',
        makeContext: () =>
          ({
            params: Promise.resolve({
              id: PLACE_ID,
              get photoId(): string {
                throw makeSensitiveError('route-params-secret-boom');
              },
            }),
          }) as unknown as PhotoContext,
      },
      {
        label: 'prototype-inherited id and photoId',
        makeContext: () =>
          ({
            params: Promise.resolve(
              Object.create({ id: PLACE_ID, photoId: PHOTO_ID })
            ),
          }) as unknown as PhotoContext,
      },
    ];

    const claimParamCases: ReadonlyArray<{
      readonly label: string;
      readonly makeContext: () => ClaimContext;
    }> = [
      {
        label: 'rejected params promise',
        makeContext: () =>
          ({
            params: Promise.reject(
              makeSensitiveError('route-params-secret-boom')
            ),
          }) as unknown as ClaimContext,
      },
      {
        label: 'undefined context',
        makeContext: () => undefined as unknown as ClaimContext,
      },
      {
        label: 'null params payload',
        makeContext: () =>
          ({ params: Promise.resolve(null) }) as unknown as ClaimContext,
      },
      {
        label: 'array params payload',
        makeContext: () =>
          ({ params: Promise.resolve([PLACE_ID]) }) as unknown as ClaimContext,
      },
      {
        label: 'revoked Proxy params payload',
        makeContext: () =>
          ({
            params: Promise.resolve(makeRevokedProxy()),
          }) as unknown as ClaimContext,
      },
      {
        label: 'non-string id',
        makeContext: () =>
          ({
            params: Promise.resolve({ id: { nested: PLACE_ID } }),
          }) as unknown as ClaimContext,
      },
      {
        label: 'throwing getter on params.id',
        makeContext: () =>
          ({
            params: Promise.resolve({
              get id(): string {
                throw makeSensitiveError('route-params-secret-boom');
              },
            }),
          }) as unknown as ClaimContext,
      },
      {
        label: 'prototype-inherited id',
        makeContext: () =>
          ({
            params: Promise.resolve(Object.create({ id: PLACE_ID })),
          }) as unknown as ClaimContext,
      },
    ];

    it('guards PATCH and DELETE on places/[id]/photos/[photoId]', async () => {
      for (const tc of photoParamCases) {
        const patchReq = new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'PATCH',
            headers: {
              Origin: 'https://rate.vn',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ is_primary: true }),
          }
        );
        const patchRes = await photoItemRoute.PATCH(patchReq, tc.makeContext());
        assert.equal(patchRes.status, 400, `PATCH photo (${tc.label})`);
        assertPrivateNoStore(patchRes, `PATCH photo (${tc.label})`);
        assert.equal(
          patchRes.headers.get('access-control-allow-origin'),
          'https://rate.vn'
        );
        const patchText = await patchRes.text();
        assertNoSensitiveLeak(patchText, `PATCH photo (${tc.label})`);
        assert.equal(
          (JSON.parse(patchText) as { code: string }).code,
          'INVALID_ID'
        );

        const delReq = new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'DELETE',
            headers: { Origin: 'https://rate.vn' },
          }
        );
        const delRes = await photoItemRoute.DELETE(delReq, tc.makeContext());
        assert.equal(delRes.status, 400, `DELETE photo (${tc.label})`);
        assertPrivateNoStore(delRes, `DELETE photo (${tc.label})`);
        const delText = await delRes.text();
        assertNoSensitiveLeak(delText, `DELETE photo (${tc.label})`);
        assert.equal(
          (JSON.parse(delText) as { code: string }).code,
          'INVALID_ID'
        );
      }
    });

    it('guards POST on places/[id]/photos/[photoId]/report', async () => {
      for (const tc of photoParamCases) {
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: {
              Origin: 'https://rate.vn',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ reason: 'spam' }),
          }
        );
        const res = await photoReportRoute.POST(req, tc.makeContext());
        assert.equal(res.status, 400, `POST report (${tc.label})`);
        assertPrivateNoStore(res, `POST report (${tc.label})`);
        const text = await res.text();
        assertNoSensitiveLeak(text, `POST report (${tc.label})`);
        assert.equal((JSON.parse(text) as { code: string }).code, 'INVALID_ID');
      }
    });

    it('guards GET, POST, and PATCH on places/[id]/claim', async () => {
      for (const tc of claimParamCases) {
        const getReq = new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'GET',
            headers: { Origin: 'https://rate.vn' },
          }
        );
        const getRes = await placeClaimRoute.GET(getReq, tc.makeContext());
        assert.equal(getRes.status, 400, `GET claim (${tc.label})`);
        assertPrivateNoStore(getRes, `GET claim (${tc.label})`);
        const getText = await getRes.text();
        assertNoSensitiveLeak(getText, `GET claim (${tc.label})`);
        assert.equal(
          (JSON.parse(getText) as { code: string }).code,
          'INVALID_PLACE_ID'
        );

        const postReq = new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'POST',
            headers: {
              Origin: 'https://rate.vn',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              verification_method: 'manual_docs',
              business_email: 'owner@cafe.vn',
            }),
          }
        );
        const postRes = await placeClaimRoute.POST(postReq, tc.makeContext());
        assert.equal(postRes.status, 400, `POST claim (${tc.label})`);
        assertPrivateNoStore(postRes, `POST claim (${tc.label})`);
        const postText = await postRes.text();
        assertNoSensitiveLeak(postText, `POST claim (${tc.label})`);
        assert.equal(
          (JSON.parse(postText) as { code: string }).code,
          'INVALID_PLACE_ID'
        );

        const patchReq = new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'PATCH',
            headers: { Origin: 'https://rate.vn' },
          }
        );
        const patchRes = await placeClaimRoute.PATCH(
          patchReq,
          tc.makeContext()
        );
        assert.equal(patchRes.status, 400, `PATCH claim (${tc.label})`);
        assertPrivateNoStore(patchRes, `PATCH claim (${tc.label})`);
        const patchText = await patchRes.text();
        assertNoSensitiveLeak(patchText, `PATCH claim (${tc.label})`);
        assert.equal(
          (JSON.parse(patchText) as { code: string }).code,
          'INVALID_PLACE_ID'
        );
      }
    });
  });

  describe('unexpected auth throws and Cache-Control hardening across all 6 handlers', () => {
    it('catches auth throws without leaking details and sets private, no-store', async () => {
      const throwingAuth = async () => {
        throw makeSensitiveError('auth-provider-crash');
      };

      setPlacePhotosTestOverrides({
        authenticate: throwingAuth,
        adminClient: makeThrowingClient(),
      });
      setPlaceClaimsTestOverrides({
        authenticate: throwingAuth,
        readClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
        adminClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
      });

      const patchPhotoRes = await photoItemRoute.PATCH(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'PATCH',
            headers: {
              Origin: 'https://rate.vn',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ is_primary: true }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(
        patchPhotoRes,
        'PATCH photo auth throw'
      );
      assert.equal(
        patchPhotoRes.headers.get('access-control-allow-origin'),
        'https://rate.vn'
      );

      const deletePhotoRes = await photoItemRoute.DELETE(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          { method: 'DELETE', headers: { Origin: 'https://rate.vn' } }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(
        deletePhotoRes,
        'DELETE photo auth throw'
      );

      const postReportRes = await photoReportRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: {
              Origin: 'https://rate.vn',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ reason: 'spam' }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(
        postReportRes,
        'POST report auth throw'
      );

      const getClaimRes = await placeClaimRoute.GET(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'GET',
            headers: {
              Origin: 'https://rate.vn',
              Authorization: 'Bearer test-token-123',
            },
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitizedInternalError(getClaimRes, 'GET claim auth throw');

      const postClaimRes = await placeClaimRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'POST',
            headers: {
              Origin: 'https://rate.vn',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              verification_method: 'manual_docs',
              business_email: 'owner@cafe.vn',
            }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitizedInternalError(postClaimRes, 'POST claim auth throw');

      const patchClaimRes = await placeClaimRoute.PATCH(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          { method: 'PATCH', headers: { Origin: 'https://rate.vn' } }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitizedInternalError(
        patchClaimRes,
        'PATCH claim auth throw'
      );
    });

    it('overwrites missing, partial, or conflicting Cache-Control on auth rejections', async () => {
      const headerVariants: ReadonlyArray<Record<string, string> | undefined> =
        [
          undefined,
          { 'Cache-Control': 'no-store' },
          { 'Cache-Control': 'public, max-age=300' },
          { 'Cache-Control': 'public, private, no-store, s-maxage=300' },
        ];

      for (const variant of headerVariants) {
        const label = variant?.['Cache-Control'] ?? 'missing';
        const authRejection = async () => ({
          ok: false as const,
          response: NextResponse.json(
            { ok: false, error: 'Unauthorized', code: 'AUTH_INVALID' },
            { status: 401, ...(variant ? { headers: variant } : {}) }
          ),
        });

        setPlacePhotosTestOverrides({ authenticate: authRejection });
        setPlaceClaimsTestOverrides({
          authenticate: authRejection,
          readClient: makeThrowingClient(
            'business_claims'
          ) as unknown as PlaceClaimsAdminClient,
        });

        const patchPhotoRes = await photoItemRoute.PATCH(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
            { method: 'PATCH' }
          ),
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
        );
        assert.equal(patchPhotoRes.status, 401);
        assertPrivateNoStore(patchPhotoRes, `PATCH photo 401 (${label})`);

        const deletePhotoRes = await photoItemRoute.DELETE(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
            { method: 'DELETE' }
          ),
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
        );
        assert.equal(deletePhotoRes.status, 401);
        assertPrivateNoStore(deletePhotoRes, `DELETE photo 401 (${label})`);

        const postReportRes = await photoReportRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
            { method: 'POST' }
          ),
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
        );
        assert.equal(postReportRes.status, 401);
        assertPrivateNoStore(postReportRes, `POST report 401 (${label})`);

        const getClaimRes = await placeClaimRoute.GET(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
            {
              method: 'GET',
              headers: { Authorization: 'Bearer bad-token' },
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(getClaimRes.status, 401);
        assertPrivateNoStore(getClaimRes, `GET claim 401 (${label})`);

        const postClaimRes = await placeClaimRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
            { method: 'POST' }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(postClaimRes.status, 401);
        assertPrivateNoStore(postClaimRes, `POST claim 401 (${label})`);

        const patchClaimRes = await placeClaimRoute.PATCH(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
            { method: 'PATCH' }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(patchClaimRes.status, 401);
        assertPrivateNoStore(patchClaimRes, `PATCH claim 401 (${label})`);
      }
    });

    it('enforces Cache-Control: private, no-store on 413 payload-too-large and 429 rate-limit responses', async () => {
      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient('place_photos'),
      });
      setPlaceClaimsTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
      });

      const oversizedBody = JSON.stringify({ pad: 'x'.repeat(10_000) });

      const patchPhoto413 = await photoItemRoute.PATCH(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: oversizedBody,
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(patchPhoto413.status, 413);
      assertPrivateNoStore(patchPhoto413, 'PATCH photo 413');

      const postReport413 = await photoReportRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: oversizedBody,
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(postReport413.status, 413);
      assertPrivateNoStore(postReport413, 'POST report 413');

      const postClaim413 = await placeClaimRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: oversizedBody,
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assert.equal(postClaim413.status, 413);
      assertPrivateNoStore(postClaim413, 'POST claim 413');

      resetPlacePhotoRateLimitersForTests();
      let report429: Response | null = null;
      for (let i = 0; i < 16; i += 1) {
        const res = await photoReportRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
        );
        if (res.status === 429) {
          report429 = res;
          break;
        }
      }
      assert.ok(report429, 'expected POST report to hit 429 rate limit');
      assertPrivateNoStore(report429, 'POST report 429');

      resetPlaceClaimsRateLimitersForTests();
      let postClaim429: Response | null = null;
      for (let i = 0; i < 11; i += 1) {
        const res = await placeClaimRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        if (res.status === 429) {
          postClaim429 = res;
          break;
        }
      }
      assert.ok(postClaim429, 'expected POST claim to hit 429 rate limit');
      assertPrivateNoStore(postClaim429, 'POST claim 429');

      resetPlaceClaimsRateLimitersForTests();
      setPlaceClaimsTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: null,
      });
      let patchClaim429: Response | null = null;
      for (let i = 0; i < 16; i += 1) {
        const res = await placeClaimRoute.PATCH(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
            { method: 'PATCH' }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        if (res.status === 429) {
          patchClaim429 = res;
          break;
        }
      }
      assert.ok(patchClaim429, 'expected PATCH claim to hit 429 rate limit');
      assertPrivateNoStore(patchClaim429, 'PATCH claim 429');
    });
  });

  describe('unexpected DB, storage, and request runtime throws across all 6 handlers', () => {
    it('catches DB throws and unserializable update rows on PATCH and DELETE photo without leaking details', async () => {
      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient('place_photos'),
      });

      const patchRes = await photoItemRoute.PATCH(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ is_primary: true }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(patchRes, 'PATCH photo DB throw');

      const deleteRes = await photoItemRoute.DELETE(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          { method: 'DELETE' }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(deleteRes, 'DELETE photo DB throw');

      const updateThrowClient = {
        schema: () => ({
          from: (table: string) => {
            if (table === 'master_products') {
              return {
                select: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: { item_id: PLACE_ITEM_ID },
                      error: null,
                    }),
                  }),
                }),
              };
            }
            if (table === 'business_claims') {
              return {
                select: () => ({
                  eq: () => ({
                    eq: () => ({
                      eq: () => ({
                        limit: async () => ({
                          data: [{ id: 'claim-1' }],
                          error: null,
                        }),
                      }),
                    }),
                  }),
                }),
              };
            }
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: PHOTO_ID,
                        place_id: PLACE_ID,
                        status: 'approved',
                        is_primary: false,
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: () => {
                throw makeSensitiveError('update-primary-db-crash');
              },
            };
          },
        }),
      } as unknown as PlacePhotosAdminClient;

      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: updateThrowClient,
      });

      const patchUpdateThrowRes = await photoItemRoute.PATCH(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ is_primary: false }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(
        patchUpdateThrowRes,
        'PATCH photo update throw'
      );

      const nullUpdatedRowClient = {
        schema: () => ({
          from: (table: string) => {
            if (table === 'master_products') {
              return {
                select: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: { item_id: PLACE_ITEM_ID },
                      error: null,
                    }),
                  }),
                }),
              };
            }
            if (table === 'business_claims') {
              return {
                select: () => ({
                  eq: () => ({
                    eq: () => ({
                      eq: () => ({
                        limit: async () => ({
                          data: [{ id: 'claim-1' }],
                          error: null,
                        }),
                      }),
                    }),
                  }),
                }),
              };
            }
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: PHOTO_ID,
                        place_id: PLACE_ID,
                        status: 'approved',
                        is_primary: false,
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: () => ({
                eq: () => ({
                  eq: () => ({
                    select: () => ({
                      single: async () => ({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            };
          },
        }),
      } as unknown as PlacePhotosAdminClient;

      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: nullUpdatedRowClient,
      });

      const patchNullRowRes = await photoItemRoute.PATCH(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ is_primary: false }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitized500Error(patchNullRowRes, 'PATCH photo null row');
    });

    it('keeps DELETE photo 200 when best-effort storage cleanup throws after row deletion', async () => {
      const client = {
        schema: () => ({
          from: () => ({
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: PHOTO_ID,
                      place_id: PLACE_ID,
                      uploader_id: USER_ID,
                      storage_path: `${PLACE_ID}/${PHOTO_ID}.webp`,
                      thumb_storage_path: `${PLACE_ID}/${PHOTO_ID}-thumb.webp`,
                    },
                    error: null,
                  }),
                }),
              }),
            }),
            delete: () => ({
              eq: () => ({
                eq: async () => ({ error: null }),
              }),
            }),
          }),
        }),
        storage: {
          from: () => ({
            remove: async () => {
              throw makeSensitiveError('storage-cleanup-crash');
            },
          }),
        },
      } as unknown as PlacePhotosAdminClient;

      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: client,
      });

      const res = await photoItemRoute.DELETE(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          { method: 'DELETE' }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(res.status, 200);
      assertPrivateNoStore(res, 'DELETE photo storage throw');
      const json = (await res.json()) as {
        ok: boolean;
        data: { deleted: boolean; id: string };
      };
      assert.deepEqual(json, {
        ok: true,
        data: { deleted: true, id: PHOTO_ID },
      });
    });

    it('catches DB throws on POST report and keeps 201 when post-insert counter update throws', async () => {
      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient('place_photos'),
      });

      const fetchThrowRes = await photoReportRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'spam' }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(
        fetchThrowRes,
        'POST report DB fetch throw'
      );

      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient('place_photo_reports'),
      });

      const insertThrowRes = await photoReportRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'spam' }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(
        insertThrowRes,
        'POST report DB insert throw'
      );

      const postInsertCounterThrowClient = {
        schema: () => ({
          from: (table: string) => {
            if (table === 'place_photos') {
              return {
                select: () => ({
                  eq: () => ({
                    eq: () => ({
                      maybeSingle: async () => ({
                        data: {
                          id: PHOTO_ID,
                          place_id: PLACE_ID,
                          status: 'approved',
                          report_count: 2,
                        },
                        error: null,
                      }),
                    }),
                  }),
                }),
                update: () => {
                  throw makeSensitiveError('report-count-update-crash');
                },
              };
            }
            return {
              insert: async () => ({ error: null }),
            };
          },
        }),
      } as unknown as PlacePhotosAdminClient;

      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: postInsertCounterThrowClient,
      });

      const countThrowRes = await photoReportRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'inappropriate', note: 'blurry' }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      assert.equal(countThrowRes.status, 201);
      assertPrivateNoStore(countThrowRes, 'POST report counter throw');
      const countJson = (await countThrowRes.json()) as {
        ok: boolean;
        data: { reported: boolean; report_count: number };
      };
      assert.equal(countJson.ok, true);
      assert.equal(countJson.data.reported, true);
      assert.equal(countJson.data.report_count, 3);
    });

    it('catches DB throws on GET, POST, and PATCH claim without leaking details', async () => {
      setPlaceClaimsTestOverrides({
        authenticate: makeAuthenticatedStub(),
        readClient: makeThrowingClient(
          'place_details'
        ) as unknown as PlaceClaimsAdminClient,
        adminClient: makeThrowingClient(
          'place_details'
        ) as unknown as PlaceClaimsAdminClient,
      });

      const getPlaceThrowRes = await placeClaimRoute.GET(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          { method: 'GET' }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitized500Error(
        getPlaceThrowRes,
        'GET claim place_details DB throw'
      );

      const postPlaceThrowRes = await placeClaimRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              verification_method: 'manual_docs',
              business_email: 'owner@cafe.vn',
            }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitized500Error(
        postPlaceThrowRes,
        'POST claim place_details DB throw'
      );

      setPlaceClaimsTestOverrides({
        authenticate: makeAuthenticatedStub(),
        readClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
        adminClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
      });

      const postClaimsThrowRes = await placeClaimRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              verification_method: 'manual_docs',
              business_email: 'owner@cafe.vn',
            }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitized500Error(
        postClaimsThrowRes,
        'POST claim business_claims DB throw'
      );

      const patchClaimsThrowRes = await placeClaimRoute.PATCH(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          { method: 'PATCH' }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitized500Error(
        patchClaimsThrowRes,
        'PATCH claim business_claims DB throw'
      );

      const getStatusAuthWithThrowingUserRateClient = async () => ({
        ok: true as const,
        userId: USER_ID,
        email: 'owner@example.com',
        user: {
          id: USER_ID,
          email: 'owner@example.com',
          app_metadata: {},
          user_metadata: {},
          aud: 'authenticated',
          created_at: '2026-01-01T00:00:00.000Z',
        } as never,
        rateClient: {
          from: () => {
            throw makeSensitiveError('user-rate-client-db-crash');
          },
        } as never,
      });

      setPlaceClaimsTestOverrides({
        authenticate: getStatusAuthWithThrowingUserRateClient,
        readClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
        adminClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
      });

      const getUserClaimsThrowRes = await placeClaimRoute.GET(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'GET',
            headers: { Authorization: 'Bearer valid-user-token' },
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitized500Error(
        getUserClaimsThrowRes,
        'GET claim user rateClient DB throw'
      );
    });

    it('catches runtime body/headers throws across all routes and OPTIONS handlers', async () => {
      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient('place_photos'),
      });
      setPlaceClaimsTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
      });

      const patchPhotoBodyThrowRes = await photoItemRoute.PATCH(
        makeThrowingBodyRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
          'PATCH',
          { Origin: 'https://rate.vn' }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(
        patchPhotoBodyThrowRes,
        'PATCH photo body read throw'
      );

      const postReportBodyThrowRes = await photoReportRoute.POST(
        makeThrowingBodyRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
          'POST',
          { Origin: 'https://rate.vn' }
        ),
        { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
      );
      await assertSanitizedInternalError(
        postReportBodyThrowRes,
        'POST report body read throw'
      );

      const postBodyThrowRes = await placeClaimRoute.POST(
        makeThrowingBodyRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          'POST',
          { Origin: 'https://rate.vn' }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitizedInternalError(
        postBodyThrowRes,
        'POST claim body read throw'
      );

      const patchClaimHeadersThrowRes = await placeClaimRoute.PATCH(
        makeThrowingHeadersRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          'PATCH'
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitizedInternalError(
        patchClaimHeadersThrowRes,
        'PATCH claim headers throw'
      );

      const getClaimHeadersThrowRes = await placeClaimRoute.GET(
        makeThrowingHeadersRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          'GET'
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      await assertSanitizedInternalError(
        getClaimHeadersThrowRes,
        'GET claim headers throw'
      );

      for (const [label, handler, url] of [
        [
          'OPTIONS photo item',
          photoItemRoute.OPTIONS,
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
        ],
        [
          'OPTIONS photo report',
          photoReportRoute.OPTIONS,
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
        ],
        [
          'OPTIONS claim',
          placeClaimRoute.OPTIONS,
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
        ],
      ] as const) {
        const optRes = await handler(
          makeThrowingHeadersRequest(url, 'OPTIONS')
        );
        await assertSanitizedInternalError(optRes, `${label} headers throw`);
      }
    });
  });

  describe('origin enforcement and prototype-pollution safety', () => {
    it('rejects disallowed origins with 403 and private, no-store on all write/OPTIONS endpoints', async () => {
      const evilHeaders = { Origin: 'https://evil.example' };
      const photoCtx = {
        params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }),
      };
      const claimCtx = { params: Promise.resolve({ id: PLACE_ID }) };

      const responses: Array<[string, Response]> = [
        [
          'OPTIONS photo',
          await photoItemRoute.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
              { method: 'OPTIONS', headers: evilHeaders }
            )
          ),
        ],
        [
          'PATCH photo',
          await photoItemRoute.PATCH(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
              { method: 'PATCH', headers: evilHeaders }
            ),
            photoCtx
          ),
        ],
        [
          'DELETE photo',
          await photoItemRoute.DELETE(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
              { method: 'DELETE', headers: evilHeaders }
            ),
            photoCtx
          ),
        ],
        [
          'OPTIONS report',
          await photoReportRoute.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
              { method: 'OPTIONS', headers: evilHeaders }
            )
          ),
        ],
        [
          'POST report',
          await photoReportRoute.POST(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
              { method: 'POST', headers: evilHeaders }
            ),
            photoCtx
          ),
        ],
        [
          'OPTIONS claim',
          await placeClaimRoute.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
              { method: 'OPTIONS', headers: evilHeaders }
            )
          ),
        ],
        [
          'POST claim',
          await placeClaimRoute.POST(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
              { method: 'POST', headers: evilHeaders }
            ),
            claimCtx
          ),
        ],
        [
          'PATCH claim',
          await placeClaimRoute.PATCH(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
              { method: 'PATCH', headers: evilHeaders }
            ),
            claimCtx
          ),
        ],
      ];

      for (const [label, res] of responses) {
        assert.equal(res.status, 403, `${label}: expected 403`);
        assertPrivateNoStore(res, `${label}: disallowed origin`);
        assert.equal(res.headers.get('access-control-allow-origin'), null);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'ORIGIN_NOT_ALLOWED');
      }
    });

    it('ignores inherited Object.prototype body properties during validation', async () => {
      setPlacePhotosTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient('place_photos'),
      });
      setPlaceClaimsTestOverrides({
        authenticate: makeAuthenticatedStub(),
        adminClient: makeThrowingClient(
          'business_claims'
        ) as unknown as PlaceClaimsAdminClient,
      });

      const proto = Object.prototype as Record<string, unknown>;
      proto.is_primary = true;
      proto.reason = 'spam';
      proto.note = 123;
      proto.verification_method = 'manual_docs';
      proto.business_email = 'owner@cafe.vn';
      proto.evidence_note = 'injected prototype evidence';

      try {
        const patchPhotoRes = await photoItemRoute.PATCH(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
        );
        assert.equal(patchPhotoRes.status, 400);
        assertPrivateNoStore(patchPhotoRes, 'PATCH photo proto guard');

        const reportRes = await photoReportRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
        );
        assert.equal(reportRes.status, 400);
        assertPrivateNoStore(reportRes, 'POST report proto guard');

        const reportNoteProtoRes = await photoReportRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reason: 'spam' }),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) }
        );
        // Should NOT fail with 400 INVALID_NOTE from inherited proto.note=123;
        // proceeds past validation to DB client (which throws -> 500).
        assert.equal(reportNoteProtoRes.status, 500);
        assertPrivateNoStore(
          reportNoteProtoRes,
          'POST report note proto guard'
        );

        const claimRes = await placeClaimRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(claimRes.status, 400);
        assertPrivateNoStore(claimRes, 'POST claim proto guard');
      } finally {
        delete proto.is_primary;
        delete proto.reason;
        delete proto.note;
        delete proto.verification_method;
        delete proto.business_email;
        delete proto.evidence_note;
      }
    });
  });
});
