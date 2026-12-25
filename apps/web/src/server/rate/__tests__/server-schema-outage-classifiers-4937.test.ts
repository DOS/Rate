import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  checkPlaceExists,
  isSchemaUnavailableError,
  verifyReviewForPlaceAndAuthor,
  type PlacePhotosAdminClient,
} from '../place-photos';
import {
  isMissingReviewRequestsSchemaError,
  listReviewRequests,
  type ReviewRequestsSchemaClient,
} from '../review-requests';
import {
  getPublicReviewerProfile,
  initiateExpertClaim,
  isMissingReviewerSchemaError,
  listPublicReviewerSitemapRows,
} from '../reviewer-profiles';

const PLACE_ID = '11111111-1111-4111-8111-111111114937';
const REVIEW_ID = '22222222-2222-4222-8222-222222224937';
const USER_ID = '33333333-3333-4333-8333-333333334937';

describe('place-photos isSchemaUnavailableError hardening (DOS/Rate#4937)', () => {
  it('rejects PGRST002, 26000, 42501, and HTTP status >= 500 before substring matching', () => {
    assert.equal(
      isSchemaUnavailableError(
        {
          code: 'PGRST002',
          message:
            'Could not query the database for the schema cache. Retrying.',
        },
        503
      ),
      false
    );
    assert.equal(
      isSchemaUnavailableError({
        code: ' pgrst002 ',
        message: 'Could not query the database for the schema cache. Retrying.',
      }),
      false
    );
    assert.equal(
      isSchemaUnavailableError({
        code: '26000',
        message: 'prepared statement "p1" does not exist',
      }),
      false
    );
    assert.equal(
      isSchemaUnavailableError({
        message: 'prepared statement "p1" does not exist',
      }),
      false
    );
    assert.equal(
      isSchemaUnavailableError({
        message: 'Could not query the database for the schema cache. Retrying.',
      }),
      false
    );
    assert.equal(
      isSchemaUnavailableError({
        code: '42501',
        message: 'permission denied',
      }),
      false
    );
    for (const status of [500, 502, 503, 504]) {
      assert.equal(
        isSchemaUnavailableError(
          {
            message:
              'Could not find the table rate.place_photos in schema cache',
          },
          status
        ),
        false,
        `envelope status ${status} must be rejected`
      );
      assert.equal(
        isSchemaUnavailableError({
          code: 'PGRST205',
          status,
          message: 'Could not find the table',
        }),
        false,
        `error.status ${status} must be rejected`
      );
    }

    // Legitimate missing schema errors still classify as true
    assert.equal(isSchemaUnavailableError({ code: ' pgrst205 ' }), true);
    assert.equal(isSchemaUnavailableError({ code: '42p01' }), true);
    assert.equal(isSchemaUnavailableError({ code: '42703' }), true);
    assert.equal(
      isSchemaUnavailableError({
        message: 'relation "rate.place_photos" does not exist',
      }),
      true
    );
    assert.equal(isSchemaUnavailableError({ message: 'Not found' }, 404), true);
  });

  it('forwards envelope status in checkPlaceExists and verifyReviewForPlaceAndAuthor', async () => {
    const makePlaceClient = (res: {
      data: unknown;
      error: Record<string, unknown> | null;
      status?: number;
    }): PlacePhotosAdminClient =>
      ({
        schema: () => ({
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => res,
              }),
            }),
          }),
        }),
      }) as unknown as PlacePhotosAdminClient;

    // Envelope 503 with missing-table-like wording must NOT classify as schemaUnavailable
    const existsRes = await checkPlaceExists(
      makePlaceClient({
        data: null,
        error: {
          message: 'Could not find the table in schema cache',
        },
        status: 503,
      }),
      PLACE_ID
    );
    assert.deepEqual(existsRes, { exists: false, schemaUnavailable: false });

    // PGRST002 / 26000 in verifyReviewForPlaceAndAuthor returns 500 REVIEW_VERIFICATION_FAILED, not 503 schema_unavailable
    for (const err of [
      {
        code: 'PGRST002',
        message: 'Could not query the database for the schema cache. Retrying.',
      },
      {
        code: '26000',
        message: 'prepared statement "p1" does not exist',
      },
    ]) {
      const verifyRes = await verifyReviewForPlaceAndAuthor(
        makePlaceClient({ data: null, error: err, status: 503 }),
        PLACE_ID,
        REVIEW_ID,
        USER_ID
      );
      assert.equal(verifyRes.ok, false);
      if (!verifyRes.ok) {
        assert.equal(verifyRes.status, 500);
        assert.equal(verifyRes.code, 'REVIEW_VERIFICATION_FAILED');
      }
    }
  });
});

describe('review-requests isMissingReviewRequestsSchemaError hardening (DOS/Rate#4937)', () => {
  it('rejects PGRST002, 26000, and status >= 500 before substring fallback while keeping 42501/PGRST205', () => {
    assert.equal(
      isMissingReviewRequestsSchemaError(
        {
          code: 'PGRST002',
          message:
            'Could not query the database for the schema cache. Retrying.',
        },
        503
      ),
      false
    );
    assert.equal(
      isMissingReviewRequestsSchemaError({
        code: '26000',
        message: 'prepared statement "s1" does not exist',
      }),
      false
    );
    assert.equal(
      isMissingReviewRequestsSchemaError({
        message: 'prepared statement "s1" does not exist',
      }),
      false
    );
    assert.equal(
      isMissingReviewRequestsSchemaError({
        message: 'Could not query the database for the schema cache. Retrying.',
      }),
      false
    );
    for (const status of [500, 502, 503, 504]) {
      assert.equal(
        isMissingReviewRequestsSchemaError(
          { message: 'Could not find the table in schema cache' },
          status
        ),
        false
      );
      assert.equal(
        isMissingReviewRequestsSchemaError({ code: 'PGRST205' }, status),
        false
      );
    }

    assert.equal(
      isMissingReviewRequestsSchemaError({ code: ' 42501 ' }, 403),
      true
    );
    assert.equal(
      isMissingReviewRequestsSchemaError({ code: ' pgrst205 ' }, 404),
      true
    );
    assert.equal(
      isMissingReviewRequestsSchemaError({
        message: 'relation "rate.review_requests" does not exist',
      }),
      true
    );
  });

  it('keeps schemaReady=true and degraded=true in listReviewRequests on PGRST002, 26000, and envelope 5xx', async () => {
    const makeClient = (res: {
      data: unknown;
      error: Record<string, unknown> | null;
      status?: number;
    }): ReviewRequestsSchemaClient => {
      const promise = Promise.resolve({ ...res, count: null });
      const builder: Record<string, unknown> = {};
      for (const m of [
        'select',
        'insert',
        'update',
        'delete',
        'eq',
        'gt',
        'in',
        'order',
        'limit',
      ]) {
        builder[m] = () => builder;
      }
      builder.maybeSingle = () => promise;
      builder.single = () => promise;
      builder.then = promise.then.bind(promise);
      return { from: () => builder } as unknown as ReviewRequestsSchemaClient;
    };

    for (const res of [
      {
        data: null,
        error: {
          code: 'PGRST002',
          message:
            'Could not query the database for the schema cache. Retrying.',
        },
        status: 503,
      },
      {
        data: null,
        error: {
          code: '26000',
          message: 'prepared statement "p1" does not exist',
        },
        status: 500,
      },
      {
        data: null,
        error: { message: 'Could not find the table in schema cache' },
        status: 502,
      },
      {
        data: null,
        error: null,
        status: 503,
      },
    ]) {
      const listed = await listReviewRequests({
        sort: 'hot',
        client: makeClient(res),
      });
      assert.equal(listed.ok, true);
      assert.equal(listed.schemaReady, true);
      assert.equal(listed.degraded, true);
      assert.equal(listed.primaryReadFailed, true);
    }
  });
});

describe('reviewer-profiles isMissingReviewerSchemaError & envelope status hardening (DOS/Rate#4937)', () => {
  it('rejects any status >= 500, PGRST002, and 26000 in isMissingReviewerSchemaError', () => {
    for (const status of [500, 502, 503, 504]) {
      assert.equal(
        isMissingReviewerSchemaError(
          { message: 'Could not find the table in schema cache' },
          status
        ),
        false,
        `envelope status ${status} must be rejected`
      );
      assert.equal(
        isMissingReviewerSchemaError({
          code: 'PGRST205',
          status,
          message: 'Could not find the table',
        }),
        false,
        `error.status ${status} must be rejected`
      );
    }

    assert.equal(
      isMissingReviewerSchemaError({
        code: 'PGRST002',
        message: 'Could not query the database for the schema cache. Retrying.',
      }),
      false
    );
    assert.equal(
      isMissingReviewerSchemaError({
        code: '26000',
        message: 'prepared statement "p1" does not exist',
      }),
      false
    );
    assert.equal(
      isMissingReviewerSchemaError({
        message: 'prepared statement "p1" does not exist',
      }),
      false
    );
    assert.equal(
      isMissingReviewerSchemaError({ code: ' pgrst205 ' }, 404),
      true
    );
    assert.equal(isMissingReviewerSchemaError({ code: '42p01' }), true);
  });

  it('forwards top-level envelope 5xx and rejects 26000 in getPublicReviewerProfile, listPublicReviewerSitemapRows, and initiateExpertClaim', async () => {
    for (const envelope of [
      {
        data: null,
        error: {
          code: '26000',
          message: 'prepared statement "p_rev" does not exist',
        },
        status: 500,
      },
      {
        data: null,
        error: {
          code: 'PGRST002',
          message:
            'Could not query the database for the schema cache. Retrying.',
        },
        status: 503,
      },
      {
        data: null,
        error: {
          message: 'relation "rate.reviewer_profiles" does not exist',
        },
        status: 502,
      },
      {
        data: null,
        error: null,
        status: 504,
      },
    ]) {
      const outageClient = {
        from() {
          const builder = {
            select: () => builder,
            eq: () => builder,
            order: () => builder,
            range: async () => envelope,
            limit: async () => envelope,
          };
          return builder;
        },
      };

      await assert.rejects(
        () => getPublicReviewerProfile('rtings', { client: outageClient }),
        RateDataUnavailableError
      );

      // In runtime env (not build phase), sitemap rows must also fail closed on 5xx
      const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      const prevPhase = process.env.NEXT_PHASE;
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
      delete process.env.NEXT_PHASE;
      try {
        await assert.rejects(
          () => listPublicReviewerSitemapRows(10, { client: outageClient }),
          RateDataUnavailableError
        );
      } finally {
        if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
        if (prevKey === undefined)
          delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
        if (prevPhase === undefined) delete process.env.NEXT_PHASE;
        else process.env.NEXT_PHASE = prevPhase;
      }
    }

    // initiateExpertClaim: 26000 / 502 returns 500 CLAIM_INSERT_FAILED instead of 503 CLAIM_SCHEMA_PENDING
    const expertPublicClient = {
      from(table: string) {
        if (table === 'expert_sources') {
          const b = {
            select: () => b,
            eq: () => b,
            limit: async () => ({
              data: [
                {
                  id: 'src-rtings',
                  slug: 'rtings',
                  name: 'RTINGS.com',
                  domain: 'rtings.com',
                  source_kind: 'lab_benchmark',
                  is_active: true,
                },
              ],
              error: null,
            }),
          };
          return b;
        }
        const b = {
          select: () => b,
          eq: () => b,
          order: () => b,
          limit: async () => ({ data: [], error: null, count: 0 }),
        };
        return b;
      },
    };
    const admin26000Client = {
      from() {
        return {
          insert() {
            return {
              select() {
                return {
                  single: async () => ({
                    data: null,
                    error: {
                      code: '26000',
                      message: 'prepared statement "p_claim" does not exist',
                    },
                    status: 500,
                  }),
                };
              },
            };
          },
        };
      },
    };
    const claimRes = await initiateExpertClaim(
      { userId: USER_ID },
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      {
        publicClient: expertPublicClient,
        adminClient: admin26000Client,
        flagEnabled: true,
      }
    );
    assert.equal(claimRes.ok, false);
    if (!claimRes.ok) {
      assert.equal(claimRes.status, 500);
      assert.equal(claimRes.code, 'CLAIM_INSERT_FAILED');
    }

    // initiateExpertClaim: 42501 with HTTP 403 still returns 503 CLAIM_SCHEMA_PENDING
    const admin42501Client = {
      from() {
        return {
          insert() {
            return {
              select() {
                return {
                  single: async () => ({
                    data: null,
                    error: {
                      code: ' 42501 ',
                      message: 'permission denied',
                    },
                    status: 403,
                  }),
                };
              },
            };
          },
        };
      },
    };
    const claim42501Res = await initiateExpertClaim(
      { userId: USER_ID },
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      {
        publicClient: expertPublicClient,
        adminClient: admin42501Client,
        flagEnabled: true,
      }
    );
    assert.equal(claim42501Res.ok, false);
    if (!claim42501Res.ok) {
      assert.equal(claim42501Res.status, 503);
      assert.equal(claim42501Res.code, 'CLAIM_SCHEMA_PENDING');
    }
  });
});
