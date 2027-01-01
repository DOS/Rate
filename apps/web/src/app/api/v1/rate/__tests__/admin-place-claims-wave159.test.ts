import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  PLACE_CLAIM_REVIEWED_BY_MAX,
  PLACE_CLAIM_REVIEW_NOTE_MAX,
  resetPlaceClaimsRateLimitersForTests,
  resetPlaceClaimsTestOverrides,
  setPlaceClaimsTestOverrides,
  verifyOwnPendingDnsTxtClaim,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import { merchantCacheTag } from '@/server/rate/cache-tags';
import * as adminPlaceClaimsRoute from '../admin/place-claims/route';

const { GET, OPTIONS, PATCH } = adminPlaceClaimsRoute;

const ADMIN_SECRET = 'test-admin-place-claims-wave159-secret-5519';
const CLAIM_ID = '66666666-6666-4666-8666-666666665519';
const ITEM_ID = '99999999-9999-4999-8999-999999995519';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5519';
const FIXED_ISO = '2026-12-27T04:00:00.000Z';
const DISALLOWED_ORIGIN = 'https://evil.example';
const ALLOWED_ORIGIN = 'https://rate.vn';
const LIST_TIMEOUT_MS = 10_000;
const REVIEW_TIMEOUT_MS = 15_000;

interface CapturedQuery {
  readonly table: string;
  readonly op: 'select' | 'update';
  readonly eqFilters: ReadonlyMap<string, unknown>;
  readonly limitValue: number | null;
  readonly updatePayload: Record<string, unknown> | null;
}

function makeHealthyClaimRow(
  overrides?: Partial<Record<string, unknown>>
): Record<string, unknown> {
  return {
    id: CLAIM_ID,
    item_id: ITEM_ID,
    merchant_id: null,
    claimant_user_id: USER_ID,
    business_email: 'owner@phohanoi.vn',
    verification_method: 'manual_docs',
    verification_token_hash: 'deadbeef'.repeat(8),
    status: 'pending',
    verified_at: null,
    revoked_at: null,
    reviewed_by: null,
    metadata: { evidence_note: 'Business license attached' },
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

function createCapturingAdminClient(
  handler: (query: CapturedQuery) => unknown | Promise<unknown>,
  captured: CapturedQuery[] = []
): PlaceClaimsAdminClient {
  return {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'update' = 'select';
          const eqFilters = new Map<string, unknown>();
          let limitValue: number | null = null;
          let updatePayload: Record<string, unknown> | null = null;

          const run = () => {
            const snapshot: CapturedQuery = {
              table,
              op,
              eqFilters: new Map(eqFilters),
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
            eq: (col: string, val: unknown) => {
              eqFilters.set(col, val);
              return builder;
            },
            neq: () => builder,
            in: () => builder,
            is: () => builder,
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
  } as unknown as PlaceClaimsAdminClient;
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
  url = 'https://rate.vn/api/v1/rate/admin/place-claims',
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
  return new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
    method: 'PATCH',
    headers: {
      'X-Rate-Moderation-Secret': ADMIN_SECRET,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('Wave 159: admin/place-claims route hardening (DOS/Rate#5519)', () => {
  const prevModSecret = process.env.RATE_MODERATION_ADMIN_SECRET;
  const prevRevSecret = process.env.RATE_REVALIDATE_SECRET;

  beforeEach(() => {
    process.env.RATE_MODERATION_ADMIN_SECRET = ADMIN_SECRET;
    resetPlaceClaimsTestOverrides();
    resetPlaceClaimsRateLimitersForTests();
  });

  afterEach(() => {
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

  it('exports strictly GET, OPTIONS, and PATCH', () => {
    assert.deepEqual(Object.keys(adminPlaceClaimsRoute).sort(), [
      'GET',
      'OPTIONS',
      'PATCH',
    ]);
  });

  describe('CORS origin enforcement and security headers', () => {
    it('rejects disallowed Origin on GET, PATCH, and OPTIONS with 403 ORIGIN_NOT_ALLOWED and nosniff before auth checks', async () => {
      // Remove admin secrets to prove origin is rejected before probing secret config
      delete process.env.RATE_MODERATION_ADMIN_SECRET;
      delete process.env.RATE_REVALIDATE_SECRET;

      const disallowedOrigins = [
        DISALLOWED_ORIGIN,
        'https://rate.vn.evil.example',
        'null',
      ];

      for (const badOrigin of disallowedOrigins) {
        const optRes = await OPTIONS(
          new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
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
          new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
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
          new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
            method: 'PATCH',
            headers: {
              Origin: badOrigin,
              'X-Rate-Moderation-Secret': ADMIN_SECRET,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ claim_id: CLAIM_ID, status: 'verified' }),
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
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'business_claims' && q.op === 'select') {
            return { data: [makeHealthyClaimRow()], error: null, status: 200 };
          }
          if (q.table === 'business_claims' && q.op === 'update') {
            return {
              data: makeHealthyClaimRow({
                status: 'rejected',
                reviewed_by: 'ops',
              }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const optRes = await OPTIONS(
        new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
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
        makeAuthorizedGet('https://rate.vn/api/v1/rate/admin/place-claims', {
          Origin: ALLOWED_ORIGIN,
        })
      );
      assert.equal(getRes.status, 200);
      assertSecurityHeaders(getRes, 'GET allowed origin');
      assert.equal(
        getRes.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );

      // Update mock for single fetch + update in PATCH
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'business_claims' && q.op === 'select') {
            return { data: makeHealthyClaimRow(), error: null, status: 200 };
          }
          if (q.table === 'business_claims' && q.op === 'update') {
            return {
              data: makeHealthyClaimRow({
                status: 'rejected',
                reviewed_by: 'ops',
              }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const patchRes = await PATCH(
        makeAuthorizedPatch(
          { claim_id: CLAIM_ID, status: 'rejected', reviewed_by: 'ops' },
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

    it('includes X-Content-Type-Options: nosniff on fallback 500 and handles immutable/throwing response headers in ensurePrivateNoStore', async () => {
      // 1. Throwing request triggers FALLBACK_NO_STORE_HEADERS
      const throwingReq = {
        method: 'GET',
        url: 'https://rate.vn/api/v1/rate/admin/place-claims',
        headers: {
          get() {
            throw new Error('sensitive-db-secret');
          },
        },
      } as unknown as NextRequest;

      const errRes = await GET(throwingReq);
      assert.equal(errRes.status, 500);
      assertSecurityHeaders(errRes, 'GET fallback 500');
      assert.equal(errRes.headers.get('vary'), 'Origin');
      const errText = await errRes.text();
      assert.ok(!errText.includes('sensitive-db-secret'));

      // 2. Simulate immutable Headers on first .set() call inside ensurePrivateNoStore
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
          new NextRequest('https://rate.vn/api/v1/rate/admin/place-claims', {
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
    });
  });

  describe('Safe URL/query extraction and strict limit/status parsing in GET', () => {
    it('supports standard Fetch Request without nextUrl and applies status + limit', async () => {
      const captured: CapturedQuery[] = [];
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(
          () => ({ data: [], error: null, status: 200 }),
          captured
        ),
      });

      const stdRequest = new Request(
        'https://rate.vn/api/v1/rate/admin/place-claims?status=verified&limit=17',
        {
          method: 'GET',
          headers: { 'X-Rate-Moderation-Secret': ADMIN_SECRET },
        }
      );
      assert.equal('nextUrl' in stdRequest, false);

      const res = await GET(stdRequest as unknown as NextRequest);
      assert.equal(res.status, 200);
      assertSecurityHeaders(res, 'GET standard Request');
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.eqFilters.get('status'), 'verified');
      assert.equal(captured[0]!.limitValue, 17);
    });

    it('falls back cleanly when nextUrl getter throws and rejects malformed/hostile URLs with 400 INVALID_QUERY', async () => {
      const captured: CapturedQuery[] = [];
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(
          () => ({ data: [], error: null, status: 200 }),
          captured
        ),
      });

      // nextUrl throws, url is valid -> falls back to request.url
      const reqWithThrowingNextUrl = {
        method: 'GET',
        url: 'https://rate.vn/api/v1/rate/admin/place-claims?status=pending&limit=9',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        get nextUrl() {
          throw new Error('nextUrl exploded');
        },
      } as unknown as NextRequest;

      const fallbackRes = await GET(reqWithThrowingNextUrl);
      assert.equal(fallbackRes.status, 200);
      assertSecurityHeaders(fallbackRes, 'GET nextUrl throwing fallback');
      assert.equal(captured[0]!.eqFilters.get('status'), 'pending');
      assert.equal(captured[0]!.limitValue, 9);

      // Both nextUrl and url throwing -> 400 INVALID_QUERY
      const reqBothThrowing = {
        method: 'GET',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        get url() {
          throw new Error('url exploded');
        },
        get nextUrl() {
          throw new Error('nextUrl exploded');
        },
      } as unknown as NextRequest;

      const bothRes = await GET(reqBothThrowing);
      assert.equal(bothRes.status, 400);
      assertSecurityHeaders(bothRes, 'GET both url/nextUrl throwing');
      assert.equal(
        ((await bothRes.json()) as { code: string }).code,
        'INVALID_QUERY'
      );

      // Unparseable URL string -> 400 INVALID_QUERY
      const badUrlReq = {
        method: 'GET',
        url: 'http://[::1',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
      } as unknown as NextRequest;
      const badUrlRes = await GET(badUrlReq);
      assert.equal(badUrlRes.status, 400);
      assert.equal(
        ((await badUrlRes.json()) as { code: string }).code,
        'INVALID_QUERY'
      );
    });

    it('rejects overlong URLs (> 2048 chars) and excessive query param counts (> 32) with 400 INVALID_QUERY', async () => {
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [],
          error: null,
          status: 200,
        })),
      });

      const overlongUrl = `https://rate.vn/api/v1/rate/admin/place-claims?pad=${'a'.repeat(2_050)}`;
      const overlongRes = await GET(makeAuthorizedGet(overlongUrl));
      assert.equal(overlongRes.status, 400);
      assertSecurityHeaders(overlongRes, 'GET overlong URL');
      assert.equal(
        ((await overlongRes.json()) as { code: string }).code,
        'INVALID_QUERY'
      );

      // Overlong synthetic nextUrl.searchParams without href
      const syntheticOverlong = {
        method: 'GET',
        headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
        nextUrl: {
          searchParams: new URLSearchParams({ pad: 'z'.repeat(2_100) }),
        },
      } as unknown as NextRequest;
      const synthRes = await GET(syntheticOverlong);
      assert.equal(synthRes.status, 400);
      assert.equal(
        ((await synthRes.json()) as { code: string }).code,
        'INVALID_QUERY'
      );

      // 33 query params -> rejected
      const tooManyParams = Array.from(
        { length: 33 },
        (_, i) => `k${i}=1`
      ).join('&');
      const manyRes = await GET(
        makeAuthorizedGet(
          `https://rate.vn/api/v1/rate/admin/place-claims?${tooManyParams}`
        )
      );
      assert.equal(manyRes.status, 400);
      assertSecurityHeaders(manyRes, 'GET too many query params');
      assert.equal(
        ((await manyRes.json()) as { code: string }).code,
        'INVALID_QUERY'
      );

      // 32 query params -> accepted
      const exactParams = Array.from({ length: 32 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const exactRes = await GET(
        makeAuthorizedGet(
          `https://rate.vn/api/v1/rate/admin/place-claims?${exactParams}`
        )
      );
      assert.equal(exactRes.status, 200);
    });

    it('strictly parses limit with /^-?\\d+$/ clamped to [1..100] and falls back to 50 on garbage inputs', async () => {
      const cases: ReadonlyArray<readonly [string, number]> = [
        ['1', 1],
        ['25', 25],
        ['100', 100],
        ['0', 1],
        ['-5', 1],
        ['-999999', 1],
        ['101', 100],
        ['999999', 100],
        ['25abc', 50],
        ['12.5', 50],
        ['1e2', 50],
        ['0x10', 50],
        ['%2B20', 50],
        ['NaN', 50],
        ['Infinity', 50],
        ['', 50],
        ['   ', 50],
        ['10%0A', 50],
        ['10%00', 50],
        ['9'.repeat(20), 50],
      ];

      for (const [rawLimit, expected] of cases) {
        const captured: CapturedQuery[] = [];
        setPlaceClaimsTestOverrides({
          adminClient: createCapturingAdminClient(
            () => ({ data: [], error: null, status: 200 }),
            captured
          ),
        });

        const res = await GET(
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/place-claims?limit=${rawLimit}`
          )
        );
        assert.equal(res.status, 200, `limit=${rawLimit} should return 200`);
        assertSecurityHeaders(res, `GET limit=${rawLimit}`);
        assert.equal(
          captured[0]!.limitValue,
          expected,
          `limit=${rawLimit}: expected ${expected}, got ${captured[0]!.limitValue}`
        );
      }

      // Lone surrogate in limit via synthetic searchParams falls back to 50
      const capturedSurrogate: CapturedQuery[] = [];
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(
          () => ({ data: [], error: null, status: 200 }),
          capturedSurrogate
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

    it('rejects control chars, lone surrogates, and overlong strings in GET status filter with 400 INVALID_STATUS', async () => {
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [],
          error: null,
          status: 200,
        })),
      });

      const badUrlStatuses = [
        'pending%00',
        'pending%0A',
        '%09pending',
        'pending%0D',
        'a'.repeat(65),
        'unknown_status',
      ];

      for (const rawStatus of badUrlStatuses) {
        const res = await GET(
          makeAuthorizedGet(
            `https://rate.vn/api/v1/rate/admin/place-claims?status=${rawStatus}`
          )
        );
        assert.equal(res.status, 400, `status=${rawStatus} should return 400`);
        assertSecurityHeaders(res, `GET bad status ${rawStatus}`);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_STATUS'
        );
      }

      // Lone surrogate in status via synthetic searchParams
      for (const badRaw of ['pending\uD800', 'pending\uDC00']) {
        const syntheticReq = {
          method: 'GET',
          headers: new Headers({ 'X-Rate-Moderation-Secret': ADMIN_SECRET }),
          nextUrl: {
            searchParams: {
              entries: () => [['status', badRaw]][Symbol.iterator](),
            },
          },
        } as unknown as NextRequest;
        const res = await GET(syntheticReq);
        assert.equal(res.status, 400);
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_STATUS'
        );
      }
    });
  });

  describe('Strict PATCH JSON body and field validation', () => {
    it('rejects non-string/non-null reviewed_by and note with 400 INVALID_REVIEWED_BY / INVALID_NOTE instead of coercing to null', async () => {
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: makeHealthyClaimRow(),
          error: null,
          status: 200,
        })),
      });

      const nonStrings: readonly unknown[] = [123, true, false, {}, ['ops']];

      for (const badVal of nonStrings) {
        const resBy = await PATCH(
          makeAuthorizedPatch({
            claim_id: CLAIM_ID,
            status: 'verified',
            reviewed_by: badVal,
          })
        );
        assert.equal(
          resBy.status,
          400,
          `reviewed_by=${JSON.stringify(badVal)} must return 400`
        );
        assertSecurityHeaders(resBy, 'PATCH non-string reviewed_by');
        assert.equal(
          ((await resBy.json()) as { code: string }).code,
          'INVALID_REVIEWED_BY'
        );

        const resNote = await PATCH(
          makeAuthorizedPatch({
            claim_id: CLAIM_ID,
            status: 'verified',
            note: badVal,
          })
        );
        assert.equal(
          resNote.status,
          400,
          `note=${JSON.stringify(badVal)} must return 400`
        );
        assertSecurityHeaders(resNote, 'PATCH non-string note');
        assert.equal(
          ((await resNote.json()) as { code: string }).code,
          'INVALID_NOTE'
        );
      }

      // Explicitly null reviewed_by and note are accepted
      const captured: CapturedQuery[] = [];
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.op === 'select') {
            return { data: makeHealthyClaimRow(), error: null, status: 200 };
          }
          return {
            data: makeHealthyClaimRow({
              status: 'rejected',
              reviewed_by: 'admin',
            }),
            error: null,
            status: 200,
          };
        }, captured),
      });

      const nullOkRes = await PATCH(
        makeAuthorizedPatch({
          claim_id: CLAIM_ID,
          status: 'rejected',
          reviewed_by: null,
          note: null,
        })
      );
      assert.equal(nullOkRes.status, 200);
      assertSecurityHeaders(nullOkRes, 'PATCH explicit null fields');
    });

    it('rejects control chars, lone surrogates, and overlong strings in claim_id, status, reviewed_by, and note', async () => {
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: makeHealthyClaimRow(),
          error: null,
          status: 200,
        })),
      });

      const fieldCases: ReadonlyArray<{
        readonly label: string;
        readonly body: Record<string, unknown>;
        readonly expectedCode: string;
      }> = [
        {
          label: 'claim_id with newline',
          body: { claim_id: `${CLAIM_ID}\n`, status: 'rejected' },
          expectedCode: 'INVALID_CLAIM_ID',
        },
        {
          label: 'claim_id with null byte',
          body: { claim_id: `${CLAIM_ID}\x00`, status: 'rejected' },
          expectedCode: 'INVALID_CLAIM_ID',
        },
        {
          label: 'claim_id with lone surrogate',
          body: { claim_id: `${CLAIM_ID}\uD800`, status: 'rejected' },
          expectedCode: 'INVALID_CLAIM_ID',
        },
        {
          label: 'overlong claim_id',
          body: {
            claim_id: `${' '.repeat(40)}${CLAIM_ID}`,
            status: 'rejected',
          },
          expectedCode: 'INVALID_CLAIM_ID',
        },
        {
          label: 'status with CR/LF',
          body: { claim_id: CLAIM_ID, status: 'rejected\r\n' },
          expectedCode: 'INVALID_STATUS',
        },
        {
          label: 'status with lone surrogate',
          body: { claim_id: CLAIM_ID, status: 'rejected\uDC00' },
          expectedCode: 'INVALID_STATUS',
        },
        {
          label: 'overlong status',
          body: { claim_id: CLAIM_ID, status: 'a'.repeat(65) },
          expectedCode: 'INVALID_STATUS',
        },
        {
          label: 'reviewed_by with control char',
          body: {
            claim_id: CLAIM_ID,
            status: 'rejected',
            reviewed_by: 'ops\nalice',
          },
          expectedCode: 'INVALID_REVIEWED_BY',
        },
        {
          label: 'reviewed_by with lone surrogate',
          body: {
            claim_id: CLAIM_ID,
            status: 'rejected',
            reviewed_by: 'ops\uD800alice',
          },
          expectedCode: 'INVALID_REVIEWED_BY',
        },
        {
          label: 'overlong reviewed_by',
          body: {
            claim_id: CLAIM_ID,
            status: 'rejected',
            reviewed_by: 'a'.repeat(PLACE_CLAIM_REVIEWED_BY_MAX + 1),
          },
          expectedCode: 'INVALID_REVIEWED_BY',
        },
        {
          label: 'note with control char',
          body: {
            claim_id: CLAIM_ID,
            status: 'rejected',
            note: 'Line1\x00Line2',
          },
          expectedCode: 'INVALID_NOTE',
        },
        {
          label: 'note with tab/newline',
          body: {
            claim_id: CLAIM_ID,
            status: 'rejected',
            note: 'Line1\nLine2',
          },
          expectedCode: 'INVALID_NOTE',
        },
        {
          label: 'note with lone surrogate',
          body: {
            claim_id: CLAIM_ID,
            status: 'rejected',
            note: 'Bad\uD800note',
          },
          expectedCode: 'INVALID_NOTE',
        },
        {
          label: 'overlong note',
          body: {
            claim_id: CLAIM_ID,
            status: 'rejected',
            note: 'n'.repeat(PLACE_CLAIM_REVIEW_NOTE_MAX + 1),
          },
          expectedCode: 'INVALID_NOTE',
        },
      ];

      for (const tc of fieldCases) {
        const res = await PATCH(makeAuthorizedPatch(tc.body));
        assert.equal(res.status, 400, `${tc.label}: expected 400`);
        assertSecurityHeaders(res, `PATCH ${tc.label}`);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, tc.expectedCode, `${tc.label}: wrong code`);
      }

      // Valid exact-max strings with valid Unicode surrogate-pair emoji pass
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.op === 'select') {
            return { data: makeHealthyClaimRow(), error: null, status: 200 };
          }
          return {
            data: makeHealthyClaimRow({
              status: 'rejected',
              reviewed_by: 'ops-việt ✅',
            }),
            error: null,
            status: 200,
          };
        }),
      });
      const validMaxRes = await PATCH(
        makeAuthorizedPatch({
          claim_id: CLAIM_ID,
          status: 'rejected',
          reviewed_by: 'r'.repeat(PLACE_CLAIM_REVIEWED_BY_MAX),
          note: `${'n'.repeat(PLACE_CLAIM_REVIEW_NOTE_MAX - 2)}🏪`,
        })
      );
      assert.equal(validMaxRes.status, 200);
      assertSecurityHeaders(validMaxRes, 'PATCH valid max lengths');
    });

    it('rejects prototype-polluted JSON bodies, non-plain payloads, hostile getters, write-only accessors, and ignores inherited props', async () => {
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.op === 'select') {
            return { data: makeHealthyClaimRow(), error: null, status: 200 };
          }
          return {
            data: makeHealthyClaimRow({
              status: 'rejected',
              reviewed_by: 'admin',
            }),
            error: null,
            status: 200,
          };
        }),
      });

      // 1. Prototype-polluted raw JSON string (`__proto__` own property)
      const protoRes = await PATCH(
        makeAuthorizedPatch(
          `{"__proto__":{"polluted":true},"claim_id":"${CLAIM_ID}","status":"rejected"}`
        )
      );
      assert.equal(protoRes.status, 400);
      assertSecurityHeaders(protoRes, 'PATCH __proto__ body');
      assert.equal(
        ((await protoRes.json()) as { code: string }).code,
        'INVALID_BODY'
      );

      // 2. Hostile parsed objects via JSON.parse override
      const origJsonParse = JSON.parse;
      const runWithParsedValue = async (value: unknown): Promise<Response> => {
        JSON.parse = (() => value) as typeof JSON.parse;
        try {
          return await PATCH(makeAuthorizedPatch('{}'));
        } finally {
          JSON.parse = origJsonParse;
        }
      };

      // Non-plain objects -> 400 INVALID_BODY
      class CustomBody {
        claim_id = CLAIM_ID;
        status = 'rejected';
      }
      const { proxy: revokedProxy, revoke } = Proxy.revocable(
        { claim_id: CLAIM_ID, status: 'rejected' },
        {}
      );
      revoke();

      for (const nonPlain of [
        new Date(),
        new Map(),
        new CustomBody(),
        Object.create({ claim_id: CLAIM_ID, status: 'rejected' }),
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

      // Hostile throwing getters on each field -> 400 without leaking error text
      const makeThrowingField = (
        field: 'claim_id' | 'status' | 'reviewed_by' | 'note'
      ) => {
        const base: Record<string, unknown> = {
          claim_id: CLAIM_ID,
          status: 'rejected',
        };
        Object.defineProperty(base, field, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`secret-getter-explosion-${field}`);
          },
        });
        return base;
      };

      const getterExpectations: ReadonlyArray<
        readonly ['claim_id' | 'status' | 'reviewed_by' | 'note', string]
      > = [
        ['claim_id', 'INVALID_CLAIM_ID'],
        ['status', 'INVALID_STATUS'],
        ['reviewed_by', 'INVALID_REVIEWED_BY'],
        ['note', 'INVALID_NOTE'],
      ];

      for (const [field, expectedCode] of getterExpectations) {
        const res = await runWithParsedValue(makeThrowingField(field));
        assert.equal(res.status, 400, `throwing ${field} getter must be 400`);
        assertSecurityHeaders(res, `PATCH throwing ${field}`);
        const text = await res.text();
        assert.ok(!text.includes('secret-getter-explosion'));
        const json = JSON.parse(text) as { code: string };
        assert.equal(json.code, expectedCode);
      }

      // Write-only accessor (setter without getter) on reviewed_by -> 400 INVALID_REVIEWED_BY
      const writeOnlyObj: Record<string, unknown> = {
        claim_id: CLAIM_ID,
        status: 'rejected',
      };
      Object.defineProperty(writeOnlyObj, 'reviewed_by', {
        enumerable: true,
        configurable: true,
        set() {
          // write-only
        },
      });
      const writeOnlyRes = await runWithParsedValue(writeOnlyObj);
      assert.equal(writeOnlyRes.status, 400);
      assert.equal(
        ((await writeOnlyRes.json()) as { code: string }).code,
        'INVALID_REVIEWED_BY'
      );

      // Prototype-inherited reviewed_by / note on Object.prototype are ignored via Object.hasOwn
      const captured: CapturedQuery[] = [];
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient((q) => {
          if (q.op === 'select') {
            return { data: makeHealthyClaimRow(), error: null, status: 200 };
          }
          return {
            data: makeHealthyClaimRow({
              status: 'rejected',
              reviewed_by: 'admin',
            }),
            error: null,
            status: 200,
          };
        }, captured),
      });

      const proto = Object.prototype as Record<string, unknown>;
      proto.reviewed_by = 'spoofed-from-proto';
      proto.note = 'spoofed-note-from-proto';
      try {
        const res = await PATCH(
          makeAuthorizedPatch({ claim_id: CLAIM_ID, status: 'rejected' })
        );
        assert.equal(res.status, 200);
        const updateQuery = captured.find((q) => q.op === 'update');
        assert.ok(updateQuery);
        assert.equal(updateQuery.updatePayload?.reviewed_by, 'admin');
        const meta = updateQuery.updatePayload?.metadata as
          Record<string, unknown> | undefined;
        assert.equal(meta?.review_note, undefined);
      } finally {
        delete proto.reviewed_by;
        delete proto.note;
      }
    });

    it('returns 413 PAYLOAD_TOO_LARGE with private no-store and nosniff when PATCH body exceeds 8192 bytes', async () => {
      const oversized = JSON.stringify({
        claim_id: CLAIM_ID,
        status: 'rejected',
        note: 'x'.repeat(9_000),
      });
      const res = await PATCH(makeAuthorizedPatch(oversized));
      assert.equal(res.status, 413);
      assertSecurityHeaders(res, 'PATCH 413');
      assert.equal(
        ((await res.json()) as { code: string }).code,
        'PAYLOAD_TOO_LARGE'
      );
    });
  });

  describe('Upstream timeouts and service response sanitization', () => {
    it('returns 503 UPSTREAM_TIMEOUT when listAdminPlaceClaims hangs past timeout and absorbs late rejection', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.after(() => t.mock.timers.reset());

      const lateRef: { reject: ((err: Error) => void) | null } = {
        reject: null,
      };
      let markQueryStarted!: () => void;
      const queryStarted = new Promise<void>((resolve) => {
        markQueryStarted = resolve;
      });
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(() => {
          markQueryStarted();
          return new Promise((_resolve, reject) => {
            lateRef.reject = reject;
          });
        }),
      });

      const pendingRes = GET(makeAuthorizedGet());
      await queryStarted;
      t.mock.timers.tick(LIST_TIMEOUT_MS);

      const res = await pendingRes;
      assert.equal(res.status, 503);
      assertSecurityHeaders(res, 'GET upstream timeout');
      const body = (await res.json()) as {
        ok: boolean;
        code: string;
        error: string;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'UPSTREAM_TIMEOUT');

      // Trigger late rejection after timeout to ensure no unhandledRejection
      lateRef.reject?.(new Error('late upstream failure after timeout'));
      await Promise.resolve();
    });

    it('returns 503 UPSTREAM_TIMEOUT when reviewAdminPlaceClaim hangs past timeout and absorbs late rejection', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.after(() => t.mock.timers.reset());

      const lateRef: { reject: ((err: Error) => void) | null } = {
        reject: null,
      };
      let markQueryStarted!: () => void;
      const queryStarted = new Promise<void>((resolve) => {
        markQueryStarted = resolve;
      });
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(() => {
          markQueryStarted();
          return new Promise((_resolve, reject) => {
            lateRef.reject = reject;
          });
        }),
      });

      const pendingRes = PATCH(
        makeAuthorizedPatch({ claim_id: CLAIM_ID, status: 'rejected' })
      );
      await queryStarted;
      t.mock.timers.tick(REVIEW_TIMEOUT_MS);

      const res = await pendingRes;
      assert.equal(res.status, 503);
      assertSecurityHeaders(res, 'PATCH upstream timeout');
      const body = (await res.json()) as {
        ok: boolean;
        code: string;
        error: string;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'UPSTREAM_TIMEOUT');

      lateRef.reject?.(new Error('late review rejection after timeout'));
      await Promise.resolve();
    });

    it('sanitizes control chars, lone surrogates, and overlong text in service error messages', async () => {
      const hostileStatus = `bad\r\nHeader: evil\x00\uD800${'z'.repeat(300)}`;
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: makeHealthyClaimRow({ status: hostileStatus }),
          error: null,
          status: 200,
        })),
      });

      const res = await PATCH(
        makeAuthorizedPatch({ claim_id: CLAIM_ID, status: 'verified' })
      );
      assert.equal(res.status, 409);
      assertSecurityHeaders(res, 'PATCH sanitized service error');
      const body = (await res.json()) as {
        ok: boolean;
        code: string;
        error: string;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_STATE_TRANSITION');
      assert.ok(
        body.error.length <= 240,
        `error too long: ${body.error.length}`
      );
      assert.equal(/[\p{Cc}]/u.test(body.error), false);
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          body.error
        ),
        false
      );
    });

    it('returns 503 with nosniff when upstream DB returns malformed non-plain rows', async () => {
      setPlaceClaimsTestOverrides({
        adminClient: createCapturingAdminClient(() => ({
          data: [new Date()],
          error: null,
          status: 200,
        })),
      });

      const getRes = await GET(makeAuthorizedGet());
      assert.equal(getRes.status, 503);
      assertSecurityHeaders(getRes, 'GET malformed DB rows');
      assert.equal(
        ((await getRes.json()) as { code: string }).code,
        'QUERY_FAILED'
      );

      const patchRes = await PATCH(
        makeAuthorizedPatch({ claim_id: CLAIM_ID, status: 'rejected' })
      );
      assert.equal(patchRes.status, 503);
      assertSecurityHeaders(patchRes, 'PATCH malformed DB row');
      assert.equal(
        ((await patchRes.json()) as { code: string }).code,
        'QUERY_FAILED'
      );
    });
  });

  describe('Wave 275 / DOS/Rate#7164: merchant_id lookup & cache revalidation', () => {
    const MERCHANT_A = '11111111-1111-4111-8111-111111117164';
    const MERCHANT_B = '22222222-2222-4222-8222-222222227164';

    it('invalidates merchantCacheTag with expire:0 on verify and revoke, dedupes identical IDs, and swallows revalidateTag errors', async () => {
      const revalidated: Array<[string, unknown]> = [];

      // 1. Verify claim with pre-existing merchant_id -> revalidates tag once
      setPlaceClaimsTestOverrides({
        revalidateTag: (tag, profile) => {
          revalidated.push([tag, profile]);
        },
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'business_claims' && q.op === 'select') {
            if (q.eqFilters.get('id') === CLAIM_ID) {
              return {
                data: makeHealthyClaimRow({
                  status: 'pending',
                  merchant_id: MERCHANT_A,
                }),
                error: null,
                status: 200,
              };
            }
            return { data: [], error: null, status: 200 };
          }
          if (q.table === 'business_claims' && q.op === 'update') {
            return {
              data: makeHealthyClaimRow({
                status: 'verified',
                merchant_id: MERCHANT_A,
                verified_at: FIXED_ISO,
              }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const verifyRes = await PATCH(
        makeAuthorizedPatch({ claim_id: CLAIM_ID, status: 'verified' })
      );
      assert.equal(verifyRes.status, 200);
      assert.deepEqual(revalidated, [
        [merchantCacheTag(MERCHANT_A), { expire: 0 }],
      ]);

      // 2. Revoke claim whose pre-update and post-update merchant_id differ -> both invalidated
      revalidated.length = 0;
      setPlaceClaimsTestOverrides({
        revalidateTag: (tag, profile) => {
          revalidated.push([tag, profile]);
        },
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'business_claims' && q.op === 'select') {
            return {
              data: makeHealthyClaimRow({
                status: 'verified',
                merchant_id: MERCHANT_A,
              }),
              error: null,
              status: 200,
            };
          }
          if (q.table === 'business_claims' && q.op === 'update') {
            return {
              data: makeHealthyClaimRow({
                status: 'revoked',
                merchant_id: MERCHANT_B,
                revoked_at: FIXED_ISO,
              }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const revokeRes = await PATCH(
        makeAuthorizedPatch({ claim_id: CLAIM_ID, status: 'revoked' })
      );
      assert.equal(revokeRes.status, 200);
      assert.deepEqual(revalidated, [
        [merchantCacheTag(MERCHANT_A), { expire: 0 }],
        [merchantCacheTag(MERCHANT_B), { expire: 0 }],
      ]);

      // 3. Throwing revalidateTag never turns a committed update into 500
      setPlaceClaimsTestOverrides({
        revalidateTag: () => {
          throw new Error('static generation store missing');
        },
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'business_claims' && q.op === 'select') {
            return {
              data: makeHealthyClaimRow({
                status: 'verified',
                merchant_id: MERCHANT_A,
              }),
              error: null,
              status: 200,
            };
          }
          return {
            data: makeHealthyClaimRow({
              status: 'revoked',
              merchant_id: MERCHANT_A,
              revoked_at: FIXED_ISO,
            }),
            error: null,
            status: 200,
          };
        }),
      });

      const throwingRes = await PATCH(
        makeAuthorizedPatch({ claim_id: CLAIM_ID, status: 'revoked' })
      );
      assert.equal(throwingRes.status, 200);
    });

    it('resolves merchant_id from unique rate.merchants row on verify, ignores claimant input, and skips ambiguous/missing/error lookups', async () => {
      const revalidated: Array<[string, unknown]> = [];
      const captured: CapturedQuery[] = [];

      // Case 1: unique valid UUID match sets updateFields.merchant_id and revalidates tag
      setPlaceClaimsTestOverrides({
        revalidateTag: (tag, profile) => {
          revalidated.push([tag, profile]);
        },
        adminClient: createCapturingAdminClient((q) => {
          if (q.table === 'business_claims' && q.op === 'select') {
            if (q.eqFilters.get('id') === CLAIM_ID) {
              return {
                data: makeHealthyClaimRow({
                  status: 'pending',
                  merchant_id: null,
                  item_id: ITEM_ID,
                }),
                error: null,
                status: 200,
              };
            }
            return { data: [], error: null, status: 200 };
          }
          if (q.table === 'merchants' && q.op === 'select') {
            return {
              data: [{ id: MERCHANT_A }],
              error: null,
              status: 200,
            };
          }
          if (q.table === 'business_claims' && q.op === 'update') {
            return {
              data: makeHealthyClaimRow({
                status: 'verified',
                merchant_id: q.updatePayload?.merchant_id ?? null,
                verified_at: FIXED_ISO,
              }),
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }, captured),
      });

      // Pass a spoofed merchant_id in PATCH body to confirm it is never trusted
      const uniqueRes = await PATCH(
        makeAuthorizedPatch({
          claim_id: CLAIM_ID,
          status: 'verified',
          merchant_id: MERCHANT_B,
        })
      );
      assert.equal(uniqueRes.status, 200);
      const merchantQuery = captured.find((q) => q.table === 'merchants');
      assert.ok(merchantQuery);
      assert.equal(merchantQuery.eqFilters.get('item_id'), ITEM_ID);
      assert.equal(merchantQuery.limitValue, 2);
      const updateQuery = captured.find((q) => q.op === 'update');
      assert.equal(updateQuery?.updatePayload?.merchant_id, MERCHANT_A);
      assert.deepEqual(revalidated, [
        [merchantCacheTag(MERCHANT_A), { expire: 0 }],
      ]);

      // Case 2: ambiguous (2 rows), missing (0 rows), invalid UUID, and missing column (42703) all proceed unlinked with 200
      const nonUniqueResponses: Array<[string, () => unknown]> = [
        [
          'ambiguous 2 rows',
          () => ({
            data: [{ id: MERCHANT_A }, { id: MERCHANT_B }],
            error: null,
            status: 200,
          }),
        ],
        ['missing 0 rows', () => ({ data: [], error: null, status: 200 })],
        [
          'invalid UUID',
          () => ({ data: [{ id: 'not-a-uuid' }], error: null, status: 200 }),
        ],
        [
          'DB missing column error (42703)',
          () => ({
            data: null,
            error: { code: '42703', message: 'column item_id does not exist' },
            status: 400,
          }),
        ],
      ];

      for (const [label, merchantHandler] of nonUniqueResponses) {
        const innerCaptured: CapturedQuery[] = [];
        revalidated.length = 0;
        setPlaceClaimsTestOverrides({
          revalidateTag: (tag, profile) => {
            revalidated.push([tag, profile]);
          },
          adminClient: createCapturingAdminClient((q) => {
            if (q.table === 'business_claims' && q.op === 'select') {
              if (q.eqFilters.get('id') === CLAIM_ID) {
                return {
                  data: makeHealthyClaimRow({
                    status: 'pending',
                    merchant_id: null,
                    item_id: ITEM_ID,
                  }),
                  error: null,
                  status: 200,
                };
              }
              return { data: [], error: null, status: 200 };
            }
            if (q.table === 'merchants' && q.op === 'select') {
              return merchantHandler();
            }
            if (q.table === 'business_claims' && q.op === 'update') {
              return {
                data: makeHealthyClaimRow({
                  status: 'verified',
                  merchant_id: null,
                  verified_at: FIXED_ISO,
                }),
                error: null,
                status: 200,
              };
            }
            return { data: [], error: null, status: 200 };
          }, innerCaptured),
        });

        const res = await PATCH(
          makeAuthorizedPatch({
            claim_id: CLAIM_ID,
            status: 'verified',
            merchant_id: MERCHANT_B,
          })
        );
        assert.equal(res.status, 200, `${label}: verification must succeed`);
        const innerUpdate = innerCaptured.find((q) => q.op === 'update');
        assert.equal(
          Object.hasOwn(innerUpdate?.updatePayload ?? {}, 'merchant_id'),
          false,
          `${label}: must not set merchant_id`
        );
        assert.deepEqual(revalidated, [], `${label}: no merchant tag to purge`);
      }

      // Case 3: transient failures (503, thrown network error) return retryable 503 WITHOUT executing update
      const transientResponses: Array<[string, () => unknown]> = [
        [
          'HTTP 503 error',
          () => ({
            data: null,
            error: { message: 'upstream unavailable' },
            status: 503,
          }),
        ],
        [
          'thrown network error',
          () => {
            throw new Error('merchants lookup reset');
          },
        ],
      ];

      for (const [label, merchantHandler] of transientResponses) {
        const innerCaptured: CapturedQuery[] = [];
        revalidated.length = 0;
        setPlaceClaimsTestOverrides({
          revalidateTag: (tag, profile) => {
            revalidated.push([tag, profile]);
          },
          adminClient: createCapturingAdminClient((q) => {
            if (q.table === 'business_claims' && q.op === 'select') {
              if (q.eqFilters.get('id') === CLAIM_ID) {
                return {
                  data: makeHealthyClaimRow({
                    status: 'pending',
                    merchant_id: null,
                    item_id: ITEM_ID,
                  }),
                  error: null,
                  status: 200,
                };
              }
              return { data: [], error: null, status: 200 };
            }
            if (q.table === 'merchants' && q.op === 'select') {
              return merchantHandler();
            }
            return { data: [], error: null, status: 200 };
          }, innerCaptured),
        });

        const res = await PATCH(
          makeAuthorizedPatch({
            claim_id: CLAIM_ID,
            status: 'verified',
          })
        );
        assert.equal(
          res.status,
          503,
          `${label}: must return retryable 503 before updating claim`
        );
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'QUERY_FAILED'
        );
        assert.equal(
          innerCaptured.some((q) => q.op === 'update'),
          false,
          `${label}: must not update claim when merchant lookup fails transiently`
        );
        assert.deepEqual(revalidated, [], `${label}: no merchant tag to purge`);
      }
    });

    it('resolves merchant_id and invalidates cache tag in verifyOwnPendingDnsTxtClaim, and returns 503 on transient lookup error', async () => {
      const PLACE_ID = '33333333-3333-4333-8333-333333337164';
      const DNS_TOKEN = 'wave275dnstoken0123456789abcdef';
      const DNS_TOKEN_HASH = createHash('sha256')
        .update(DNS_TOKEN)
        .digest('hex');

      const revalidated: Array<[string, unknown]> = [];
      const captured: CapturedQuery[] = [];
      const dnsClient = createCapturingAdminClient((q) => {
        if (q.table === 'place_details') {
          return {
            data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
            error: null,
            status: 200,
          };
        }
        if (q.table === 'master_products') {
          return {
            data: { id: PLACE_ID, item_id: ITEM_ID },
            error: null,
            status: 200,
          };
        }
        if (q.table === 'business_claims' && q.op === 'select') {
          if (q.eqFilters.get('verification_method') === 'dns_txt') {
            return {
              data: [
                makeHealthyClaimRow({
                  status: 'pending',
                  merchant_id: null,
                  verification_method: 'dns_txt',
                  verification_token_hash: DNS_TOKEN_HASH,
                  metadata: { dns_txt_host: 'phohanoi.vn' },
                }),
              ],
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }
        if (q.table === 'merchants' && q.op === 'select') {
          return { data: [{ id: MERCHANT_A }], error: null, status: 200 };
        }
        if (q.table === 'business_claims' && q.op === 'update') {
          return {
            data: makeHealthyClaimRow({
              status: 'verified',
              merchant_id: q.updatePayload?.merchant_id ?? null,
              verification_method: 'dns_txt',
              verified_at: FIXED_ISO,
            }),
            error: null,
            status: 200,
          };
        }
        return { data: [], error: null, status: 200 };
      }, captured);

      setPlaceClaimsTestOverrides({
        resolveTxt: async () => [[`rate-verify=${DNS_TOKEN}`]],
        revalidateTag: (tag, profile) => {
          revalidated.push([tag, profile]);
        },
      });

      const okOutcome = await verifyOwnPendingDnsTxtClaim(dnsClient, {
        placeId: PLACE_ID,
        userId: USER_ID,
      });
      assert.equal(okOutcome.ok, true);
      if (okOutcome.ok) {
        assert.equal(okOutcome.claim.merchant_id, MERCHANT_A);
      }
      const updateQuery = captured.find((q) => q.op === 'update');
      assert.equal(updateQuery?.updatePayload?.merchant_id, MERCHANT_A);
      assert.deepEqual(revalidated, [
        [merchantCacheTag(MERCHANT_A), { expire: 0 }],
      ]);

      // Transient error on merchants lookup returns retryable 503 without updating claim
      const errCaptured: CapturedQuery[] = [];
      revalidated.length = 0;
      const errDnsClient = createCapturingAdminClient((q) => {
        if (q.table === 'place_details') {
          return {
            data: { master_id: PLACE_ID, website: 'https://phohanoi.vn' },
            error: null,
            status: 200,
          };
        }
        if (q.table === 'master_products') {
          return {
            data: { id: PLACE_ID, item_id: ITEM_ID },
            error: null,
            status: 200,
          };
        }
        if (q.table === 'business_claims' && q.op === 'select') {
          if (q.eqFilters.get('verification_method') === 'dns_txt') {
            return {
              data: [
                makeHealthyClaimRow({
                  status: 'pending',
                  merchant_id: null,
                  verification_method: 'dns_txt',
                  verification_token_hash: DNS_TOKEN_HASH,
                  metadata: { dns_txt_host: 'phohanoi.vn' },
                }),
              ],
              error: null,
              status: 200,
            };
          }
          return { data: [], error: null, status: 200 };
        }
        if (q.table === 'merchants' && q.op === 'select') {
          return {
            data: null,
            error: { message: 'upstream unavailable' },
            status: 503,
          };
        }
        return { data: [], error: null, status: 200 };
      }, errCaptured);

      const errOutcome = await verifyOwnPendingDnsTxtClaim(errDnsClient, {
        placeId: PLACE_ID,
        userId: USER_ID,
      });
      assert.equal(errOutcome.ok, false);
      if (!errOutcome.ok) {
        assert.equal(errOutcome.status, 503);
        assert.equal(errOutcome.code, 'QUERY_FAILED');
      }
      assert.equal(
        errCaptured.some((q) => q.op === 'update'),
        false
      );
      assert.deepEqual(revalidated, []);
    });
  });
});
