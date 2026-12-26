import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { GET as getPublicBusinessDetailRoute } from '@/app/api/v1/rate/businesses/[slug]/route';
import { isMissingSchemaTableError } from '@/lib/isr-guards';
import {
  createOwnerBusiness,
  createOwnerBusinessListing,
  getOwnerBusinessWorkspace,
  getPublicBusinessDetailResult,
  listAdminBusinessListings,
  listAdminBusinesses,
  listOwnerBusinessListings,
  moderateAdminBusiness,
  moderateAdminBusinessListing,
  replyToBusinessReview,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  updateOwnerBusiness,
  updateOwnerBusinessListing,
  validateBusinessPostgrestEnvelope,
  type BusinessesClient,
} from '../businesses';
import {
  isSchemaUnavailableError,
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
} from '../place-photos';

Object.assign(globalThis, { AsyncLocalStorage });

const FIXED_ISO = '2026-12-26T04:45:00.000Z';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5053';
const BIZ_ID = '11111111-1111-4111-8111-111111115053';
const LISTING_ID = '22222222-2222-4222-8222-222222225053';
const ITEM_ID = '33333333-3333-4333-8333-333333335053';
const MASTER_ID = '44444444-4444-4444-8444-444444445053';
const REVIEW_ID = '66666666-6666-4666-8666-666666665053';

const SAMPLE_BUSINESS_ROW: Record<string, unknown> = {
  id: BIZ_ID,
  slug: 'wave124-biz-vn',
  name: 'Wave 124 Store',
  legal_name: 'Wave 124 Store JSC',
  primary_type: 'seller',
  business_roles: ['seller'],
  country_code: 'VN',
  website_url: 'https://wave124-biz.vn',
  primary_domain: 'wave124-biz.vn',
  additional_domains: [],
  contact_email: 'ops@wave124-biz.vn',
  contact_phone: null,
  tax_id: null,
  logo_url: null,
  description: 'Wave 124 verified retailer.',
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
  title: 'Wave 124 Phone',
  category_slug: 'smartphones',
  summary: 'Official unit',
  website_url: 'https://wave124-biz.vn/phone',
  address: null,
  province: null,
  price_vnd: 21_000_000,
  status: 'draft',
  moderation_note: null,
  reviewed_by: null,
  reviewed_at: null,
  created_by: USER_ID,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const VALID_CREATE_INPUT = {
  name: 'Wave 124 New Shop',
  primary_type: 'seller',
  website_url: 'https://wave124-new-shop.vn',
};

function makeUuid(prefix: string, index: number): string {
  return `${prefix}-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

interface QueryInvocation {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update' | 'delete';
  readonly callIndex: number;
  readonly isSingle: boolean;
  readonly isMaybeSingle: boolean;
  readonly eqFilters: ReadonlyMap<string, unknown>;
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
          const eqFilters = new Map<string, unknown>();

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
                  eqFilters,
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
            eq: (col: string, val: unknown) => {
              eqFilters.set(col, val);
              return builder;
            },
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
  resetPlacePhotosTestOverrides();
});

describe('validateBusinessPostgrestEnvelope HTTP 204 handling (DOS/Rate#5053)', () => {
  it('rejects status 204 on read/returning queries (expectArray: false | true) across payload shapes and string forms', () => {
    const envelopes: Array<{ label: string; value: unknown }> = [
      {
        label: 'null data numeric 204',
        value: { data: null, error: null, status: 204 },
      },
      {
        label: 'empty array numeric 204',
        value: { data: [], error: null, status: 204 },
      },
      {
        label: 'object data numeric 204',
        value: { data: { id: BIZ_ID }, error: null, status: 204 },
      },
      {
        label: 'null data string "204"',
        value: { data: null, error: null, status: '204' },
      },
      {
        label: 'trimmed string " 204 "',
        value: { data: [], error: null, status: ' 204 ' },
      },
      {
        label: 'missing data with status 204',
        value: { error: null, status: 204 },
      },
      {
        label: 'status 204 paired with PGRST205 error',
        value: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 204,
        },
      },
      {
        label: 'status 204 paired with 42P01 error',
        value: {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "rate.businesses" does not exist',
          },
          status: 204,
        },
      },
    ];

    for (const tc of envelopes) {
      for (const expectArray of [false, true] as const) {
        const res = validateBusinessPostgrestEnvelope(tc.value, {
          expectArray,
        } as { expectArray: true });
        assert.equal(
          res.ok,
          false,
          `${tc.label} must fail for expectArray=${String(expectArray)}`
        );
        if (!res.ok) {
          assert.equal(res.status, 204, tc.label);
          assert.ok(res.error instanceof Error, tc.label);
          assert.equal(
            res.error.message,
            'PostgREST upstream returned HTTP 204.',
            tc.label
          );
          assert.equal(isSchemaUnavailableError(res.error), false, tc.label);
          assert.equal(isMissingSchemaTableError(res.error), false, tc.label);
        }
      }
    }
  });

  it('keeps status 204 valid for { expectArray: null } minimal writes and rollback deletes', () => {
    for (const statusVal of [204, '204'] as const) {
      const res = validateBusinessPostgrestEnvelope(
        { data: null, error: null, status: statusVal },
        { expectArray: null }
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.data, null);
        assert.equal(res.count, null);
        assert.equal(res.status, 204);
      }
    }

    // Missing data property or non-null error still fails for expectArray: null.
    const missingData = validateBusinessPostgrestEnvelope(
      { error: null, status: 204 },
      { expectArray: null }
    );
    assert.equal(missingData.ok, false);

    const errored204 = validateBusinessPostgrestEnvelope(
      {
        data: null,
        error: { code: '42501', message: 'permission denied' },
        status: 204,
      },
      { expectArray: null }
    );
    assert.equal(errored204.ok, false);
    if (!errored204.ok) {
      assert.equal(errored204.status, 204);
    }
  });
});

describe('getOwnerBusinessWorkspace outage status propagation (DOS/Rate#5053)', () => {
  const transientStatuses: Array<{ label: string; status: number | string }> = [
    { label: 'numeric 0', status: 0 },
    { label: 'string "0"', status: '0' },
    { label: 'HTTP 204', status: 204 },
    { label: 'string "204"', status: '204' },
    { label: 'HTTP 429', status: 429 },
    { label: 'HTTP 502', status: 502 },
    { label: 'HTTP 503', status: 503 },
    { label: 'HTTP 504', status: 504 },
  ];

  it('returns 503 when business_members, businesses, or business_listings fail with 0, 204, 429, 502, 503, or 504', async () => {
    for (const tc of transientStatuses) {
      const outageEnvelope = {
        data: null,
        error:
          tc.status === 204 || tc.status === '204'
            ? null
            : { message: `upstream failure ${String(tc.status)}` },
        status: tc.status,
      };

      const membersRes = await getOwnerBusinessWorkspace(
        makeMockClient(({ table }) => {
          if (table === 'business_members') return outageEnvelope;
          return { data: [], error: null, status: 200 };
        }),
        USER_ID
      );
      assert.equal(membersRes.ok, false, `members ${tc.label}`);
      if (!membersRes.ok) {
        assert.equal(membersRes.status, 503, `members ${tc.label}`);
        assert.equal(
          membersRes.code,
          'WORKSPACE_QUERY_FAILED',
          `members ${tc.label}`
        );
      }

      const bizRes = await getOwnerBusinessWorkspace(
        makeMockClient(({ table }) => {
          if (table === 'business_members') {
            return {
              data: [{ business_id: BIZ_ID, role: 'owner', status: 'active' }],
              error: null,
              status: 200,
            };
          }
          if (table === 'businesses') return outageEnvelope;
          return { data: [], error: null, status: 200 };
        }),
        USER_ID
      );
      assert.equal(bizRes.ok, false, `businesses ${tc.label}`);
      if (!bizRes.ok) {
        assert.equal(bizRes.status, 503, `businesses ${tc.label}`);
        assert.equal(
          bizRes.code,
          'BUSINESS_QUERY_FAILED',
          `businesses ${tc.label}`
        );
      }

      const listingsRes = await getOwnerBusinessWorkspace(
        makeMockClient(({ table }) => {
          if (table === 'business_members') {
            return {
              data: [{ business_id: BIZ_ID, role: 'owner', status: 'active' }],
              error: null,
              status: 200,
            };
          }
          if (table === 'businesses') {
            return { data: [SAMPLE_BUSINESS_ROW], error: null, status: 200 };
          }
          if (table === 'business_listings') return outageEnvelope;
          return { data: [], error: null, status: 200 };
        }),
        USER_ID
      );
      assert.equal(listingsRes.ok, false, `listings ${tc.label}`);
      if (!listingsRes.ok) {
        assert.equal(listingsRes.status, 503, `listings ${tc.label}`);
        assert.equal(
          listingsRes.code,
          'BUSINESS_LISTINGS_QUERY_FAILED',
          `listings ${tc.label}`
        );
      }
    }
  });

  it('propagates 503 from mid-chunk / page-2 failures in workspace pagination helpers', async () => {
    const memberRows = Array.from({ length: 120 }, (_, i) => ({
      business_id: makeUuid('10000001', i + 1),
      role: 'owner',
      status: 'active',
    }));

    // Chunk 2 of fetchOwnerBusinessesByIds hits HTTP 429 -> 503
    const bizChunk429 = await getOwnerBusinessWorkspace(
      makeMockClient(({ table, callIndex }) => {
        if (table === 'business_members') {
          return { data: memberRows, error: null, status: 200 };
        }
        if (table === 'businesses') {
          if (callIndex === 2) {
            return {
              data: null,
              error: { message: 'rate limited' },
              status: 429,
            };
          }
          return { data: [SAMPLE_BUSINESS_ROW], error: null, status: 200 };
        }
        return { data: [], error: null, status: 200 };
      }),
      USER_ID
    );
    assert.equal(bizChunk429.ok, false);
    if (!bizChunk429.ok) {
      assert.equal(bizChunk429.status, 503);
      assert.equal(bizChunk429.code, 'BUSINESS_QUERY_FAILED');
    }

    // Page 2 of fetchAllOwnerWorkspaceListings hits HTTP 504 -> 503
    const fullListingsPage = Array.from({ length: 1_000 }, (_, i) => ({
      id: makeUuid('20000001', i + 1),
      business_id: BIZ_ID,
      item_id: null,
      title: `Listing ${i + 1}`,
      status: 'approved',
    }));
    const listingsPage2Res = await getOwnerBusinessWorkspace(
      makeMockClient(({ table, callIndex }) => {
        if (table === 'business_members') {
          return {
            data: [{ business_id: BIZ_ID, role: 'owner', status: 'active' }],
            error: null,
            status: 200,
          };
        }
        if (table === 'businesses') {
          return { data: [SAMPLE_BUSINESS_ROW], error: null, status: 200 };
        }
        if (table === 'business_listings') {
          if (callIndex === 1) {
            return { data: fullListingsPage, error: null, status: 200 };
          }
          return { data: null, error: null, status: 504 };
        }
        return { data: [], error: null, status: 200 };
      }),
      USER_ID
    );
    assert.equal(listingsPage2Res.ok, false);
    if (!listingsPage2Res.ok) {
      assert.equal(listingsPage2Res.status, 503);
      assert.equal(listingsPage2Res.code, 'BUSINESS_LISTINGS_QUERY_FAILED');
    }
  });

  it('returns 500 on non-transient errors and cursor-stall errors across workspace helpers', async () => {
    for (const nonTransient of [
      {
        label: 'HTTP 400',
        envelope: {
          data: null,
          error: { code: '22P02', message: 'bad uuid' },
          status: 400,
        },
      },
      {
        label: 'HTTP 500',
        envelope: {
          data: null,
          error: { message: 'internal error' },
          status: 500,
        },
      },
      {
        label: 'omitted status',
        envelope: { data: null, error: { code: '57014', message: 'timeout' } },
      },
    ]) {
      const membersRes = await getOwnerBusinessWorkspace(
        makeMockClient(({ table }) => {
          if (table === 'business_members') return nonTransient.envelope;
          return { data: [], error: null, status: 200 };
        }),
        USER_ID
      );
      assert.equal(membersRes.ok, false, `members ${nonTransient.label}`);
      if (!membersRes.ok) {
        assert.equal(membersRes.status, 500, `members ${nonTransient.label}`);
        assert.equal(membersRes.code, 'WORKSPACE_QUERY_FAILED');
      }

      const bizRes = await getOwnerBusinessWorkspace(
        makeMockClient(({ table }) => {
          if (table === 'business_members') {
            return {
              data: [{ business_id: BIZ_ID, role: 'owner', status: 'active' }],
              error: null,
              status: 200,
            };
          }
          if (table === 'businesses') return nonTransient.envelope;
          return { data: [], error: null, status: 200 };
        }),
        USER_ID
      );
      assert.equal(bizRes.ok, false, `businesses ${nonTransient.label}`);
      if (!bizRes.ok) {
        assert.equal(bizRes.status, 500, `businesses ${nonTransient.label}`);
        assert.equal(bizRes.code, 'BUSINESS_QUERY_FAILED');
      }

      const listingsRes = await getOwnerBusinessWorkspace(
        makeMockClient(({ table }) => {
          if (table === 'business_members') {
            return {
              data: [{ business_id: BIZ_ID, role: 'owner', status: 'active' }],
              error: null,
              status: 200,
            };
          }
          if (table === 'businesses') {
            return { data: [SAMPLE_BUSINESS_ROW], error: null, status: 200 };
          }
          if (table === 'business_listings') return nonTransient.envelope;
          return { data: [], error: null, status: 200 };
        }),
        USER_ID
      );
      assert.equal(listingsRes.ok, false, `listings ${nonTransient.label}`);
      if (!listingsRes.ok) {
        assert.equal(listingsRes.status, 500, `listings ${nonTransient.label}`);
        assert.equal(listingsRes.code, 'BUSINESS_LISTINGS_QUERY_FAILED');
      }
    }

    // Cursor stall on business_members returns status: null -> 500
    const stalledMembers = Array.from({ length: 1_000 }, (_, i) => ({
      business_id: makeUuid('30000001', i + 1),
      role: 'owner',
      status: 'active',
    }));
    const stalledMembersRes = await getOwnerBusinessWorkspace(
      makeMockClient(({ table }) => {
        if (table === 'business_members') {
          return { data: stalledMembers, error: null, status: 200 };
        }
        return { data: [], error: null, status: 200 };
      }),
      USER_ID
    );
    assert.equal(stalledMembersRes.ok, false);
    if (!stalledMembersRes.ok) {
      assert.equal(stalledMembersRes.status, 500);
      assert.equal(stalledMembersRes.code, 'WORKSPACE_QUERY_FAILED');
    }

    // Cursor stall on business_listings returns status: null -> 500
    const stalledListings = Array.from({ length: 1_000 }, (_, i) => ({
      id: makeUuid('40000001', i + 1),
      business_id: BIZ_ID,
      item_id: null,
      title: `Stalled ${i + 1}`,
      status: 'approved',
    }));
    const stalledListingsRes = await getOwnerBusinessWorkspace(
      makeMockClient(({ table }) => {
        if (table === 'business_members') {
          return {
            data: [{ business_id: BIZ_ID, role: 'owner', status: 'active' }],
            error: null,
            status: 200,
          };
        }
        if (table === 'businesses') {
          return { data: [SAMPLE_BUSINESS_ROW], error: null, status: 200 };
        }
        if (table === 'business_listings') {
          return { data: stalledListings, error: null, status: 200 };
        }
        return { data: [], error: null, status: 200 };
      }),
      USER_ID
    );
    assert.equal(stalledListingsRes.ok, false);
    if (!stalledListingsRes.ok) {
      assert.equal(stalledListingsRes.status, 500);
      assert.equal(stalledListingsRes.code, 'BUSINESS_LISTINGS_QUERY_FAILED');
    }
  });

  it('fails closed with 503 when business_claims returns status 204 instead of failing open', async () => {
    for (const claimsEnvelope of [
      { data: null, error: null, status: 204 },
      {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 204,
      },
    ]) {
      const res = await getOwnerBusinessWorkspace(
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
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 503);
        assert.equal(res.code, 'LEGACY_CLAIMS_QUERY_FAILED');
      }
    }
  });
});

describe('.maybeSingle() and service lookups fail closed on HTTP 204 (DOS/Rate#5053)', () => {
  it('getPublicBusinessDetailResult returns degraded (HTTP 503 no-store) on 204 slug or domain lookup instead of not_found', async () => {
    // 1. Slug lookup returns 204
    setPlacePhotosTestOverrides({
      readClient: makeMockClient(({ table }) => {
        if (table === 'businesses') {
          return { data: null, error: null, status: 204 };
        }
        return { data: [], error: null, status: 200 };
      }),
    });

    const slug = 'wave124-slug-204';
    const slugResult = await getPublicBusinessDetailResult(slug);
    assert.equal(slugResult.status, 'degraded');

    const slugReq = new NextRequest(
      `https://rate.vn/api/v1/rate/businesses/${slug}`
    );
    const slugHttp = await getPublicBusinessDetailRoute(slugReq, {
      params: Promise.resolve({ slug }),
    });
    assert.equal(slugHttp.status, 503);
    assert.equal(slugHttp.headers.get('cache-control'), 'no-store');

    // 2. Domain lookup returns 204
    setPlacePhotosTestOverrides({
      readClient: makeMockClient(({ table, eqFilters }) => {
        if (table === 'businesses' && eqFilters.has('primary_domain')) {
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      }),
    });

    const domain = 'wave124-domain-204.vn';
    const domainResult = await getPublicBusinessDetailResult(domain);
    assert.equal(domainResult.status, 'degraded');

    const domainReq = new NextRequest(
      `https://rate.vn/api/v1/rate/businesses/${domain}`
    );
    const domainHttp = await getPublicBusinessDetailRoute(domainReq, {
      params: Promise.resolve({ slug: domain }),
    });
    assert.equal(domainHttp.status, 503);
    assert.equal(domainHttp.headers.get('cache-control'), 'no-store');
  });

  it('getActiveMembership callers fail closed with 503 on status 204 instead of 403 not_member', async () => {
    const member204Client = makeMockClient(({ table }) => {
      if (table === 'business_members') {
        return { data: null, error: null, status: 204 };
      }
      if (table === 'business_listings') {
        return { data: SAMPLE_LISTING_ROW, error: null, status: 200 };
      }
      if (table === 'reviews') {
        return {
          data: { id: REVIEW_ID, item_id: ITEM_ID, product_id: null },
          error: null,
          status: 200,
        };
      }
      return { data: null, error: null, status: 200 };
    });

    const updateBizRes = await updateOwnerBusiness(member204Client, USER_ID, {
      business_id: BIZ_ID,
      name: 'Updated Wave 124 Store',
    });
    assert.equal(updateBizRes.ok, false);
    if (!updateBizRes.ok) {
      assert.equal(updateBizRes.status, 503);
      assert.equal(updateBizRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const listListingsRes = await listOwnerBusinessListings(
      member204Client,
      USER_ID,
      { businessId: BIZ_ID }
    );
    assert.equal(listListingsRes.ok, false);
    if (!listListingsRes.ok) {
      assert.equal(listListingsRes.status, 503);
      assert.equal(listListingsRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const createListingRes = await createOwnerBusinessListing(
      member204Client,
      USER_ID,
      {
        business_id: BIZ_ID,
        listing_kind: 'product',
        relationship_role: 'authorized_seller',
        title: 'Wave 124 Listing',
      }
    );
    assert.equal(createListingRes.ok, false);
    if (!createListingRes.ok) {
      assert.equal(createListingRes.status, 503);
      assert.equal(createListingRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const updateListingRes = await updateOwnerBusinessListing(
      member204Client,
      USER_ID,
      {
        listing_id: LISTING_ID,
        title: 'Updated Wave 124 Listing',
      }
    );
    assert.equal(updateListingRes.ok, false);
    if (!updateListingRes.ok) {
      assert.equal(updateListingRes.status, 503);
      assert.equal(updateListingRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const replyRes = await replyToBusinessReview(
      member204Client,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_ID,
        seller_reply: 'Thank you for sharing your verified purchase feedback.',
      }
    );
    assert.equal(replyRes.ok, false);
    if (!replyRes.ok) {
      assert.equal(replyRes.status, 503);
      assert.equal(replyRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    // Genuine HTTP 200 null membership still returns 403 BUSINESS_FORBIDDEN.
    const notMemberRes = await updateOwnerBusiness(
      makeMockClient(() => ({ data: null, error: null, status: 200 })),
      USER_ID,
      { business_id: BIZ_ID, name: 'Updated Wave 124 Store' }
    );
    assert.equal(notMemberRes.ok, false);
    if (!notMemberRes.ok) {
      assert.equal(notMemberRes.status, 403);
      assert.equal(notMemberRes.code, 'BUSINESS_FORBIDDEN');
    }
  });

  it('maps HTTP 204 read/returning outages to 503 across owner and admin operations', async () => {
    const status204Envelope = { data: null, error: null, status: 204 };

    const domainRes = await createOwnerBusiness(
      makeMockClient(() => status204Envelope),
      USER_ID,
      VALID_CREATE_INPUT
    );
    assert.equal(domainRes.ok, false);
    if (!domainRes.ok) {
      assert.equal(domainRes.status, 503);
      assert.equal(domainRes.code, 'DOMAIN_CHECK_FAILED');
    }

    const adminBizRes = await listAdminBusinesses(
      makeMockClient(() => status204Envelope)
    );
    assert.equal(adminBizRes.ok, false);
    if (!adminBizRes.ok) {
      assert.equal(adminBizRes.status, 503);
      assert.equal(adminBizRes.code, 'ADMIN_BUSINESSES_QUERY_FAILED');
    }

    const adminListingsRes = await listAdminBusinessListings(
      makeMockClient(() => status204Envelope)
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
          : status204Envelope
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
          : status204Envelope
      ),
      { listingId: LISTING_ID, status: 'approved' }
    );
    assert.equal(modListingRes.ok, false);
    if (!modListingRes.ok) {
      assert.equal(modListingRes.status, 503);
      assert.equal(modListingRes.code, 'ADMIN_LISTING_MODERATE_FAILED');
    }
  });

  it('preserves HTTP 204 minimal writes and rollback delete() behavior in createOwnerBusiness', async () => {
    setBusinessesTestOverrides({ revalidateTag: () => {} });

    // 1. Minimal business_members insert returning 204 succeeds.
    const createOk = await createOwnerBusiness(
      makeMockClient(({ table, op }) => {
        if (table === 'businesses' && op === 'select') {
          return { data: [], error: null, status: 200 };
        }
        if (table === 'businesses' && op === 'insert') {
          return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
        }
        if (table === 'business_members' && op === 'insert') {
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      }),
      USER_ID,
      VALID_CREATE_INPUT
    );
    assert.equal(createOk.ok, true);

    // 2. Rollback delete returning 204 succeeds and reports reverted without logging error.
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
              error: { message: 'upstream timeout' },
              status: 504,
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
});
