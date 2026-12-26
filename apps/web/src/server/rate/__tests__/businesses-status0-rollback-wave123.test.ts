import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { isMissingSchemaTableError } from '@/lib/isr-guards';
import {
  createOwnerBusiness,
  createOwnerBusinessListing,
  getOwnerBusinessWorkspace,
  listAdminBusinessListings,
  listAdminBusinesses,
  listOwnerBusinessListings,
  moderateAdminBusiness,
  moderateAdminBusinessListing,
  replyToBusinessReview,
  resetBusinessesTestOverrides,
  updateOwnerBusiness,
  updateOwnerBusinessListing,
  validateBusinessPostgrestEnvelope,
  type BusinessesClient,
} from '../businesses';
import { isSchemaUnavailableError } from '../place-photos';

Object.assign(globalThis, { AsyncLocalStorage });

const FIXED_ISO = '2026-12-26T04:15:00.000Z';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5039';
const BIZ_ID = '11111111-1111-4111-8111-111111115039';
const LISTING_ID = '22222222-2222-4222-8222-222222225039';
const ITEM_ID = '33333333-3333-4333-8333-333333335039';
const MASTER_ID = '44444444-4444-4444-8444-444444445039';
const REVIEW_ID = '66666666-6666-4666-8666-666666665039';

const SAMPLE_BUSINESS_ROW: Record<string, unknown> = {
  id: BIZ_ID,
  slug: 'wave123-biz-vn',
  name: 'Wave 123 Store',
  legal_name: 'Wave 123 Store JSC',
  primary_type: 'seller',
  business_roles: ['seller'],
  country_code: 'VN',
  website_url: 'https://wave123-biz.vn',
  primary_domain: 'wave123-biz.vn',
  additional_domains: [],
  contact_email: 'ops@wave123-biz.vn',
  contact_phone: null,
  tax_id: null,
  logo_url: null,
  description: 'Wave 123 verified retailer.',
  verification_status: 'verified',
  domain_verified_at: FIXED_ISO,
  verified_at: FIXED_ISO,
  verified_by: 'admin',
  created_by: USER_ID,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const SAMPLE_LISTING_ROW: Record<string, unknown> = {
  id: LISTING_ID,
  business_id: BIZ_ID,
  item_id: ITEM_ID,
  master_product_id: MASTER_ID,
  merchant_id: null,
  claim_id: null,
  listing_kind: 'product',
  relationship_role: 'authorized_seller',
  title: 'Wave 123 Phone',
  category_slug: 'smartphones',
  summary: 'Official unit',
  website_url: 'https://wave123-biz.vn/phone',
  address: null,
  province: null,
  price_vnd: 20_000_000,
  status: 'draft',
  moderation_note: null,
  reviewed_by: null,
  reviewed_at: null,
  created_by: USER_ID,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const VALID_CREATE_INPUT = {
  name: 'Wave 123 New Shop',
  primary_type: 'seller',
  website_url: 'https://wave123-new-shop.vn',
};

interface QueryInvocation {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly callIndex: number;
  readonly isSingle: boolean;
  readonly isMaybeSingle: boolean;
}

function makeMockClient(
  handler: (ctx: QueryInvocation) => unknown
): BusinessesClient {
  const callCounts = new Map<string, number>();

  return {
    schema() {
      return {
        from(table: string) {
          let op: 'select' | 'insert' | 'update' | 'delete' = 'select';

          const exec = (isSingle: boolean, isMaybeSingle: boolean) => {
            const key = `${table}:${op}`;
            const callIndex = (callCounts.get(key) ?? 0) + 1;
            callCounts.set(key, callIndex);
            try {
              return Promise.resolve(
                handler({
                  table,
                  op,
                  callIndex,
                  isSingle,
                  isMaybeSingle,
                })
              );
            } catch (err) {
              return Promise.reject(err);
            }
          };

          const builder: Record<string, unknown> = {
            select: () => builder,
            insert: () => {
              op = 'insert';
              return builder;
            },
            update: () => {
              op = 'update';
              return builder;
            },
            delete: () => {
              op = 'delete';
              return builder;
            },
            eq: () => builder,
            neq: () => builder,
            in: () => builder,
            is: () => builder,
            gt: () => builder,
            or: () => builder,
            overlaps: () => builder,
            order: () => builder,
            range: () => exec(false, false),
            limit: () => builder,
            single: () => exec(true, false),
            maybeSingle: () => exec(false, true),
            then: (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown
            ) => exec(false, false).then(onFulfilled, onRejected),
          };
          return builder;
        },
      };
    },
  } as unknown as BusinessesClient;
}

async function captureConsoleErrors<T>(
  fn: () => Promise<T>
): Promise<{ result: T; entries: Array<Record<string, unknown>> }> {
  const rawLines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    rawLines.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const result = await fn();
    const entries = rawLines.map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { raw: line };
      }
    });
    return { result, entries };
  } finally {
    console.error = original;
  }
}

afterEach(() => {
  resetBusinessesTestOverrides();
});

describe('validateBusinessPostgrestEnvelope status 0 handling (DOS/Rate#5039)', () => {
  it('preserves status 0 and original network-failure error for numeric 0 and trimmed string 0', () => {
    const fetchErrObj = {
      message: 'TypeError: fetch failed',
      details: 'ECONNRESET',
      hint: '',
      code: '',
    };
    const fetchTypeErr = new TypeError('fetch failed');

    const cases: Array<{
      label: string;
      status: unknown;
      error: unknown;
    }> = [
      { label: 'numeric 0 with object error', status: 0, error: fetchErrObj },
      { label: 'string "0" with Error', status: '0', error: fetchTypeErr },
      {
        label: 'trimmed " 0 " with object error',
        status: ' 0 ',
        error: fetchErrObj,
      },
    ];

    for (const tc of cases) {
      for (const expectArray of [true, false, null] as const) {
        const res = validateBusinessPostgrestEnvelope(
          { data: null, error: tc.error, status: tc.status },
          { expectArray } as { expectArray: true }
        );
        assert.equal(res.ok, false, `${tc.label} (${String(expectArray)})`);
        if (!res.ok) {
          assert.equal(res.status, 0, `${tc.label} must preserve status 0`);
          assert.strictEqual(
            res.error,
            tc.error,
            `${tc.label} must preserve original error`
          );
          assert.equal(isSchemaUnavailableError(res.error), false);
          assert.equal(isMissingSchemaTableError(res.error), false);
        }
      }
    }
  });

  it('rejects error-less status 0 across all data shapes and never passes validation', () => {
    const errorlessCases: unknown[] = [
      { data: [], error: null, status: 0 },
      { data: null, error: null, status: 0 },
      { data: { id: BIZ_ID }, error: null, status: 0 },
      { data: [], error: null, status: '0' },
      { data: null, error: null, status: ' 0 ' },
      { data: [], error: null, status: -0 },
      { error: null, status: 0 },
    ];

    for (const envelope of errorlessCases) {
      for (const expectArray of [true, false, null] as const) {
        const res = validateBusinessPostgrestEnvelope(envelope, {
          expectArray,
        } as { expectArray: true });
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.status, 0);
          assert.equal(isSchemaUnavailableError(res.error), false);
          assert.equal(isMissingSchemaTableError(res.error), false);
        }
      }
    }

    for (const badZeroLike of ['00', '000', '-0', '0.0']) {
      const res = validateBusinessPostgrestEnvelope(
        { data: [], error: null, status: badZeroLike },
        { expectArray: true }
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, null);
      }
    }
  });

  it('never misclassifies status 0 with PGRST205, 42P01, or 404 metadata as missing schema', () => {
    const schemaLikeErrors: unknown[] = [
      { code: 'PGRST205', message: 'Could not find the table rate.businesses' },
      { code: '42P01', message: 'relation "rate.businesses" does not exist' },
      { status: 404, message: 'Not Found' },
      { message: 'relation "rate.businesses" does not exist' },
    ];

    for (const statusVal of [0, '0'] as const) {
      for (const errPayload of schemaLikeErrors) {
        const res = validateBusinessPostgrestEnvelope(
          { data: null, error: errPayload, status: statusVal },
          { expectArray: true }
        );
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.status, 0);
          assert.equal(
            isSchemaUnavailableError(res.error),
            false,
            'status 0 must never classify as schema_unavailable'
          );
          assert.equal(
            isMissingSchemaTableError(res.error),
            false,
            'status 0 must never classify as missing schema table'
          );
        }
      }
    }

    // Genuine 404 PGRST205 remains classified as schema unavailable.
    const genuineMissing = validateBusinessPostgrestEnvelope(
      {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 404,
      },
      { expectArray: true }
    );
    assert.equal(genuineMissing.ok, false);
    if (!genuineMissing.ok) {
      assert.equal(genuineMissing.status, 404);
      assert.equal(isSchemaUnavailableError(genuineMissing.error), true);
      assert.equal(isMissingSchemaTableError(genuineMissing.error), true);
    }
  });
});

describe('Owner and admin service paths return 503 on status 0 network failures (DOS/Rate#5039)', () => {
  const networkFailureEnvelope = {
    data: null,
    error: { message: 'TypeError: fetch failed', details: 'ECONNRESET' },
    status: 0,
  };

  it('maps status 0 and string "0" to HTTP 503 across owner service operations', async () => {
    const domainRes = await createOwnerBusiness(
      makeMockClient(() => networkFailureEnvelope),
      USER_ID,
      VALID_CREATE_INPUT
    );
    assert.equal(domainRes.ok, false);
    if (!domainRes.ok) {
      assert.equal(domainRes.status, 503);
      assert.equal(domainRes.code, 'DOMAIN_CHECK_FAILED');
    }

    const insertRes = await createOwnerBusiness(
      makeMockClient(({ table, op }) => {
        if (table === 'businesses' && op === 'select') {
          return { data: [], error: null, status: 200 };
        }
        return { ...networkFailureEnvelope, status: '0' };
      }),
      USER_ID,
      VALID_CREATE_INPUT
    );
    assert.equal(insertRes.ok, false);
    if (!insertRes.ok) {
      assert.equal(insertRes.status, 503);
      assert.equal(insertRes.code, 'BUSINESS_CREATE_FAILED');
    }

    const updateBizRes = await updateOwnerBusiness(
      makeMockClient(({ table }) => {
        if (table === 'business_members') return networkFailureEnvelope;
        return { data: SAMPLE_BUSINESS_ROW, error: null, status: 200 };
      }),
      USER_ID,
      { business_id: BIZ_ID, name: 'Renamed Wave 123 Store' }
    );
    assert.equal(updateBizRes.ok, false);
    if (!updateBizRes.ok) {
      assert.equal(updateBizRes.status, 503);
      assert.equal(updateBizRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const listListingsRes = await listOwnerBusinessListings(
      makeMockClient(({ table }) => {
        if (table === 'business_members') {
          return {
            data: { role: 'owner', status: 'active' },
            error: null,
            status: 200,
          };
        }
        return networkFailureEnvelope;
      }),
      USER_ID,
      { businessId: BIZ_ID }
    );
    assert.equal(listListingsRes.ok, false);
    if (!listListingsRes.ok) {
      assert.equal(listListingsRes.status, 503);
      assert.equal(listListingsRes.code, 'LISTINGS_QUERY_FAILED');
    }

    const createListingRes = await createOwnerBusinessListing(
      makeMockClient(({ table }) => {
        if (table === 'business_members') {
          return {
            data: { role: 'owner', status: 'active' },
            error: null,
            status: 200,
          };
        }
        return networkFailureEnvelope;
      }),
      USER_ID,
      {
        business_id: BIZ_ID,
        item_id: ITEM_ID,
        relationship_role: 'authorized_seller',
      }
    );
    assert.equal(createListingRes.ok, false);
    if (!createListingRes.ok) {
      assert.equal(createListingRes.status, 503);
      assert.equal(createListingRes.code, 'ITEM_LOOKUP_FAILED');
    }

    const updateListingRes = await updateOwnerBusinessListing(
      makeMockClient(() => networkFailureEnvelope),
      USER_ID,
      { listing_id: LISTING_ID, title: 'Updated Wave 123 Phone' }
    );
    assert.equal(updateListingRes.ok, false);
    if (!updateListingRes.ok) {
      assert.equal(updateListingRes.status, 503);
      assert.equal(updateListingRes.code, 'LISTING_QUERY_FAILED');
    }

    const replyRes = await replyToBusinessReview(
      makeMockClient(() => networkFailureEnvelope),
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_ID,
        seller_reply: 'Thank you for sharing your review with our team.',
      }
    );
    assert.equal(replyRes.ok, false);
    if (!replyRes.ok) {
      assert.equal(replyRes.status, 503);
      assert.equal(replyRes.code, 'REVIEW_QUERY_FAILED');
    }

    // Legacy claims in getOwnerBusinessWorkspace must fail closed with 503 on
    // both status: 0 network failure and status: 0 + PGRST205 (never fail open).
    for (const claimsEnvelope of [
      networkFailureEnvelope,
      {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 0,
      },
    ]) {
      const workspaceRes = await getOwnerBusinessWorkspace(
        makeMockClient(({ table }) => {
          if (table === 'business_members') {
            return { data: [], error: null, status: 200 };
          }
          if (table === 'business_claims') {
            return claimsEnvelope;
          }
          return { data: [], error: null, status: 200 };
        }),
        USER_ID
      );
      assert.equal(workspaceRes.ok, false);
      if (!workspaceRes.ok) {
        assert.equal(workspaceRes.status, 503);
        assert.equal(workspaceRes.code, 'LEGACY_CLAIMS_QUERY_FAILED');
      }
    }
  });

  it('maps status 0 to HTTP 503 across admin service operations and prevents PGRST205 misclassification', async () => {
    const adminBizRes = await listAdminBusinesses(
      makeMockClient(() => networkFailureEnvelope)
    );
    assert.equal(adminBizRes.ok, false);
    if (!adminBizRes.ok) {
      assert.equal(adminBizRes.status, 503);
      assert.equal(adminBizRes.code, 'ADMIN_BUSINESSES_QUERY_FAILED');
    }

    const adminBizPgrst205Status0 = await listAdminBusinesses(
      makeMockClient(() => ({
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 0,
      }))
    );
    assert.equal(adminBizPgrst205Status0.ok, false);
    if (!adminBizPgrst205Status0.ok) {
      assert.equal(adminBizPgrst205Status0.status, 503);
      assert.equal(
        adminBizPgrst205Status0.code,
        'ADMIN_BUSINESSES_QUERY_FAILED'
      );
    }

    const adminListingsRes = await listAdminBusinessListings(
      makeMockClient(() => ({ ...networkFailureEnvelope, status: '0' }))
    );
    assert.equal(adminListingsRes.ok, false);
    if (!adminListingsRes.ok) {
      assert.equal(adminListingsRes.status, 503);
      assert.equal(adminListingsRes.code, 'ADMIN_LISTINGS_QUERY_FAILED');
    }

    const modBizRes = await moderateAdminBusiness(
      makeMockClient(({ op }) =>
        op === 'select'
          ? { data: SAMPLE_BUSINESS_ROW, error: null, status: 200 }
          : networkFailureEnvelope
      ),
      { businessId: BIZ_ID, status: 'verified' }
    );
    assert.equal(modBizRes.ok, false);
    if (!modBizRes.ok) {
      assert.equal(modBizRes.status, 503);
      assert.equal(modBizRes.code, 'ADMIN_BUSINESS_MODERATE_FAILED');
    }

    const modListingRes = await moderateAdminBusinessListing(
      makeMockClient(({ op }) =>
        op === 'select'
          ? { data: SAMPLE_LISTING_ROW, error: null, status: 200 }
          : networkFailureEnvelope
      ),
      { listingId: LISTING_ID, status: 'approved' }
    );
    assert.equal(modListingRes.ok, false);
    if (!modListingRes.ok) {
      assert.equal(modListingRes.status, 503);
      assert.equal(modListingRes.code, 'ADMIN_LISTING_MODERATE_FAILED');
    }
  });
});

describe('createOwnerBusiness rollback inspection and structured logging (DOS/Rate#5039)', () => {
  it('reports reverted message without logging an error only when rollback delete validates ok', async () => {
    const { result, entries } = await captureConsoleErrors(() =>
      createOwnerBusiness(
        makeMockClient(({ table, op }) => {
          if (table === 'businesses' && op === 'select') {
            return { data: [], error: null, status: 200 };
          }
          if (table === 'businesses' && op === 'insert') {
            return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
          }
          if (table === 'business_members' && op === 'insert') {
            return {
              data: null,
              error: { message: 'TypeError: fetch failed' },
              status: 0,
            };
          }
          if (table === 'businesses' && op === 'delete') {
            return { data: null, error: null, status: 204 };
          }
          return { data: null, error: null, status: 200 };
        }),
        USER_ID,
        VALID_CREATE_INPUT
      )
    );

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 503);
      assert.equal(result.code, 'BUSINESS_MEMBER_CREATE_FAILED');
      assert.equal(
        result.error,
        'Failed to assign owner membership; business creation reverted.'
      );
    }
    assert.equal(entries.length, 0);
  });

  it('logs businessId and avoids claiming reverted when rollback returns an envelope error', async () => {
    const { result, entries } = await captureConsoleErrors(() =>
      createOwnerBusiness(
        makeMockClient(({ table, op }) => {
          if (table === 'businesses' && op === 'select') {
            return { data: [], error: null, status: 200 };
          }
          if (table === 'businesses' && op === 'insert') {
            return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
          }
          if (table === 'business_members' && op === 'insert') {
            return {
              data: null,
              error: { code: '23503', message: 'foreign key violation' },
              status: 400,
            };
          }
          if (table === 'businesses' && op === 'delete') {
            return {
              data: null,
              error: { code: '42501', message: 'permission denied for delete' },
              status: 403,
            };
          }
          return { data: null, error: null, status: 200 };
        }),
        USER_ID,
        VALID_CREATE_INPUT
      )
    );

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 500);
      assert.equal(result.code, 'BUSINESS_MEMBER_CREATE_FAILED');
      assert.doesNotMatch(result.error, /reverted/i);
    }
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.level, 'error');
    assert.equal(entries[0]?.scope, 'server.rate.businesses');
    assert.equal(entries[0]?.businessId, BIZ_ID);
    assert.equal(entries[0]?.rollbackStatus, 403);
    assert.equal(
      (entries[0]?.error as Record<string, unknown> | undefined)?.code,
      '42501'
    );
  });

  it('returns 503 and logs businessId when member insert is non-retryable but rollback hits status 503 or status 0', async () => {
    for (const scenario of [
      {
        label: 'error-less 503 rollback',
        rollbackEnvelope: { data: null, error: null, status: 503 },
        expectedRollbackStatus: 503,
      },
      {
        label: 'status 0 network failure rollback',
        rollbackEnvelope: {
          data: null,
          error: { message: 'TypeError: fetch failed' },
          status: 0,
        },
        expectedRollbackStatus: 0,
      },
    ]) {
      const { result, entries } = await captureConsoleErrors(() =>
        createOwnerBusiness(
          makeMockClient(({ table, op }) => {
            if (table === 'businesses' && op === 'select') {
              return { data: [], error: null, status: 200 };
            }
            if (table === 'businesses' && op === 'insert') {
              return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
            }
            if (table === 'business_members' && op === 'insert') {
              return {
                data: null,
                error: { code: '23503', message: 'foreign key violation' },
                status: 400,
              };
            }
            if (table === 'businesses' && op === 'delete') {
              return scenario.rollbackEnvelope;
            }
            return { data: null, error: null, status: 200 };
          }),
          USER_ID,
          VALID_CREATE_INPUT
        )
      );

      assert.equal(result.ok, false, scenario.label);
      if (!result.ok) {
        assert.equal(result.status, 503, scenario.label);
        assert.equal(
          result.code,
          'BUSINESS_MEMBER_CREATE_FAILED',
          scenario.label
        );
        assert.doesNotMatch(result.error, /reverted/i, scenario.label);
      }
      assert.equal(entries.length, 1, scenario.label);
      assert.equal(entries[0]?.businessId, BIZ_ID, scenario.label);
      assert.equal(
        entries[0]?.rollbackStatus,
        scenario.expectedRollbackStatus,
        scenario.label
      );
      assert.ok(entries[0]?.error, scenario.label);
    }
  });

  it('logs businessId and avoids claiming reverted when rollback delete throws an exception', async () => {
    const { result: res503, entries: entries503 } = await captureConsoleErrors(
      () =>
        createOwnerBusiness(
          makeMockClient(({ table, op }) => {
            if (table === 'businesses' && op === 'select') {
              return { data: [], error: null, status: 200 };
            }
            if (table === 'businesses' && op === 'insert') {
              return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
            }
            if (table === 'business_members' && op === 'insert') {
              return {
                data: null,
                error: { message: 'TypeError: fetch failed' },
                status: 0,
              };
            }
            if (table === 'businesses' && op === 'delete') {
              throw new Error('socket hang up');
            }
            return { data: null, error: null, status: 200 };
          }),
          USER_ID,
          VALID_CREATE_INPUT
        )
    );

    assert.equal(res503.ok, false);
    if (!res503.ok) {
      assert.equal(res503.status, 503);
      assert.equal(res503.code, 'BUSINESS_MEMBER_CREATE_FAILED');
      assert.doesNotMatch(res503.error, /reverted/i);
    }
    assert.equal(entries503.length, 1);
    assert.equal(entries503[0]?.businessId, BIZ_ID);
    assert.equal(entries503[0]?.rollbackStatus, null);
    assert.match(
      String(
        (entries503[0]?.error as Record<string, unknown> | undefined)
          ?.message ?? ''
      ),
      /socket hang up/i
    );

    const { result: res500, entries: entries500 } = await captureConsoleErrors(
      () =>
        createOwnerBusiness(
          makeMockClient(({ table, op }) => {
            if (table === 'businesses' && op === 'select') {
              return { data: [], error: null, status: 200 };
            }
            if (table === 'businesses' && op === 'insert') {
              return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
            }
            if (table === 'business_members' && op === 'insert') {
              return {
                data: null,
                error: { message: 'unexpected db error' },
                status: 500,
              };
            }
            if (table === 'businesses' && op === 'delete') {
              throw new Error('connection terminated');
            }
            return { data: null, error: null, status: 200 };
          }),
          USER_ID,
          VALID_CREATE_INPUT
        )
    );

    assert.equal(res500.ok, false);
    if (!res500.ok) {
      assert.equal(res500.status, 500);
      assert.equal(res500.code, 'BUSINESS_MEMBER_CREATE_FAILED');
      assert.doesNotMatch(res500.error, /reverted/i);
    }
    assert.equal(entries500.length, 1);
    assert.equal(entries500[0]?.businessId, BIZ_ID);
  });

  it('logs rollback failure even when member insert failed with schema_unavailable', async () => {
    const { result, entries } = await captureConsoleErrors(() =>
      createOwnerBusiness(
        makeMockClient(({ table, op }) => {
          if (table === 'businesses' && op === 'select') {
            return { data: [], error: null, status: 200 };
          }
          if (table === 'businesses' && op === 'insert') {
            return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
          }
          if (table === 'business_members' && op === 'insert') {
            return {
              data: null,
              error: {
                code: '42P01',
                message: 'relation "rate.business_members" does not exist',
              },
              status: 404,
            };
          }
          if (table === 'businesses' && op === 'delete') {
            return { data: null, error: null, status: 503 };
          }
          return { data: null, error: null, status: 200 };
        }),
        USER_ID,
        VALID_CREATE_INPUT
      )
    );

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 503);
      assert.equal(result.code, 'schema_unavailable');
    }
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.businessId, BIZ_ID);
    assert.equal(entries[0]?.rollbackStatus, 503);
  });
});
