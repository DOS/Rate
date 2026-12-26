import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type {
  PublicBusinessDetail,
  PublicBusinessProfile,
} from '@/lib/business-directory';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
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
  setBusinessesTestOverrides,
  updateOwnerBusiness,
  updateOwnerBusinessListing,
  validateBusinessPostgrestEnvelope,
  type BusinessesClient,
} from '../businesses';
import { handleMcpHttpPost, type McpDataReaders } from '../mcp';

Object.assign(globalThis, { AsyncLocalStorage });

const FIXED_ISO = '2026-12-26T02:30:00.000Z';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5014';
const BIZ_ID = '11111111-1111-4111-8111-111111115014';
const LISTING_ID = '22222222-2222-4222-8222-222222225014';
const ITEM_ID = '33333333-3333-4333-8333-333333335014';
const MASTER_ID = '44444444-4444-4444-8444-444444445014';
const CAT_ID = '55555555-5555-4555-8555-555555555014';
const REVIEW_ID = '66666666-6666-4666-8666-666666665014';
const PRODUCT_ID = '77777777-7777-4777-8777-777777775014';
const CLAIM_ID = '88888888-8888-4888-8888-888888885014';

const SAMPLE_BUSINESS_ROW: Record<string, unknown> = {
  id: BIZ_ID,
  slug: 'wave121-biz-vn',
  name: 'Wave 121 Verified Store',
  legal_name: 'Wave 121 Verified Store JSC',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor'],
  country_code: 'VN',
  website_url: 'https://wave121-biz.vn',
  primary_domain: 'wave121-biz.vn',
  additional_domains: [],
  contact_email: 'ops@wave121-biz.vn',
  contact_phone: null,
  tax_id: null,
  logo_url: null,
  description: 'Verified consumer electronics retailer.',
  verification_status: 'verified',
  domain_verified_at: FIXED_ISO,
  verified_at: FIXED_ISO,
  verified_by: 'admin',
  created_by: USER_ID,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const SAMPLE_PUBLIC_BUSINESS: PublicBusinessProfile = {
  id: BIZ_ID,
  slug: 'wave121-biz-vn',
  name: 'Wave 121 Verified Store',
  legal_name: 'Wave 121 Verified Store JSC',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor'],
  country_code: 'VN',
  website_url: 'https://wave121-biz.vn',
  primary_domain: 'wave121-biz.vn',
  additional_domains: [],
  logo_url: null,
  description: 'Verified consumer electronics retailer.',
  verification_status: 'verified',
  domain_verified_at: FIXED_ISO,
  verified_at: FIXED_ISO,
  approved_listing_count: 1,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const SAMPLE_PUBLIC_DETAIL: PublicBusinessDetail = {
  business: SAMPLE_PUBLIC_BUSINESS,
  listings: [],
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
  title: 'Wave 121 Flagship Phone',
  category_slug: 'smartphones',
  summary: 'Official VN/A unit',
  website_url: 'https://wave121-biz.vn/phone',
  address: null,
  province: null,
  price_vnd: 25_000_000,
  status: 'draft',
  moderation_note: null,
  reviewed_by: null,
  reviewed_at: null,
  created_by: USER_ID,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });
}

function makeMcpRequest(payload: unknown): NextRequest {
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-forwarded-for': '203.0.113.121',
    },
    body: JSON.stringify(payload),
  });
}

async function postMcp(
  payload: unknown,
  readers?: Partial<McpDataReaders>
): Promise<{
  status: number;
  json: Record<string, unknown>;
}> {
  const res = await handleMcpHttpPost(makeMcpRequest(payload), {
    ...(readers ? { readers } : {}),
    rateLimiter: makeFreshLimiter(),
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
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

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

afterEach(() => {
  resetBusinessesTestOverrides();
});

describe('MCP business outage surfacing (DOS/Rate#5014)', () => {
  it('surfaces upstream outage (-32603) for rate://business/{slug} instead of -32002 not_found', async () => {
    setBusinessesTestOverrides({
      readClient: makeMockClient(() => ({
        data: null,
        error: null,
        status: 503,
      })),
    });

    const defaultOutage = await postMcp({
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: 'rate://business/wave121-biz-vn' },
    });
    const defaultErr = defaultOutage.json.error as Record<string, unknown>;
    assert.equal(defaultErr.code, -32603);
    assert.match(String(defaultErr.message), /Temporary service error/i);

    const injectedOutage = await postMcp(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: 'rate://business/wave121-biz-vn' },
      },
      {
        getPublicBusinessDetailResult: async () => ({ status: 'degraded' }),
        nowIso: () => FIXED_ISO,
      }
    );
    const injectedErr = injectedOutage.json.error as Record<string, unknown>;
    assert.equal(injectedErr.code, -32603);

    const notFoundRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'rate://business/missing-biz-vn' },
      },
      {
        getPublicBusinessDetailResult: async () => ({ status: 'not_found' }),
        nowIso: () => FIXED_ISO,
      }
    );
    const notFoundErr = notFoundRes.json.error as Record<string, unknown>;
    assert.equal(notFoundErr.code, -32002);
  });

  it('preserves backwards compatibility for custom readers.getPublicBusinessDetail in resource and tool', async () => {
    const resourceRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'rate://business/wave121-biz-vn' },
      },
      {
        getPublicBusinessDetail: async (slug) =>
          slug === 'wave121-biz-vn' ? SAMPLE_PUBLIC_DETAIL : null,
        getPublicBusinessOrganizationRating: async () => ({
          '@type': 'AggregateRating',
          ratingValue: 4.8,
          bestRating: 5,
          worstRating: 1,
          reviewCount: 42,
        }),
        nowIso: () => FIXED_ISO,
      }
    );
    assert.equal(resourceRes.json.error, undefined);
    const contents = (
      resourceRes.json.result as { contents: Array<{ text: string }> }
    ).contents;
    assert.match(contents[0]!.text, /Wave 121 Verified Store/);

    const toolRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'get_business_profile',
          arguments: { slug: 'wave121-biz-vn' },
        },
      },
      {
        getPublicBusinessDetail: async (slug) =>
          slug === 'wave121-biz-vn' ? SAMPLE_PUBLIC_DETAIL : null,
        getPublicBusinessOrganizationRating: async () => ({
          '@type': 'AggregateRating',
          ratingValue: 4.8,
          bestRating: 5,
          worstRating: 1,
          reviewCount: 42,
        }),
        nowIso: () => FIXED_ISO,
      }
    );
    const toolResult = toolRes.json.result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
    assert.notEqual(toolResult.isError, true);
    assert.equal(toolResult.structuredContent.ok, true);
    assert.equal(toolResult.structuredContent.found, true);
    assert.equal(toolResult.structuredContent.degraded, undefined);
    assert.deepEqual(toolResult.structuredContent.aggregate_rating_5, {
      rating_5: 4.8,
      rating_display: '★ 4.8/5',
      authentic_review_count: 42,
    });
  });

  it('surfaces outage error for get_business_profile when detailResult is degraded and marks partial degradation cleanly', async () => {
    setBusinessesTestOverrides({
      readClient: makeMockClient(() => ({
        data: null,
        error: null,
        status: 503,
      })),
    });

    const outageRes = await postMcp({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'get_business_profile',
        arguments: { slug: 'wave121-biz-vn' },
      },
    });
    const outageResult = outageRes.json.result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
    assert.equal(outageResult.isError, true);
    assert.equal(outageResult.structuredContent.ok, false);
    assert.equal(outageResult.structuredContent.found, undefined);

    const partialRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'get_business_profile',
          arguments: { slug: 'wave121-biz-vn' },
        },
      },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: SAMPLE_PUBLIC_DETAIL,
          degraded: true,
        }),
        getPublicBusinessOrganizationRatingResult: async () => ({
          rating: null,
          degraded: true,
        }),
        nowIso: () => FIXED_ISO,
      }
    );
    const partialResult = partialRes.json.result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
    assert.notEqual(partialResult.isError, true);
    assert.equal(partialResult.structuredContent.ok, true);
    assert.equal(partialResult.structuredContent.found, true);
    assert.equal(partialResult.structuredContent.degraded, true);
  });

  it('throws RateDataUnavailableError for degraded zero-business search and flags degraded + total_is_exact=false on partial enrichment degradation', async () => {
    setBusinessesTestOverrides({
      readClient: makeMockClient(() => ({
        data: [],
        error: null,
        status: 503,
      })),
    });

    const zeroOutage = await postMcp({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { limit: 5 },
      },
    });
    const zeroResult = zeroOutage.json.result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
    assert.equal(zeroResult.isError, true);
    assert.equal(zeroResult.structuredContent.ok, false);

    // Primary businesses query returns 200 with rows, secondary listings count returns 503.
    setBusinessesTestOverrides({
      readClient: makeMockClient(({ table }) => {
        if (table === 'businesses') {
          return {
            data: [SAMPLE_BUSINESS_ROW],
            count: 1,
            error: null,
            status: 200,
          };
        }
        if (table === 'business_listings') {
          return { data: [], error: null, status: 503 };
        }
        return { data: [], error: null, status: 200 };
      }),
    });

    const partialRes = await postMcp({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { limit: 5 },
      },
    });
    const partialResult = partialRes.json.result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
    assert.notEqual(partialResult.isError, true);
    assert.equal(partialResult.structuredContent.ok, true);
    assert.equal(partialResult.structuredContent.count, 1);
    assert.equal(partialResult.structuredContent.degraded, true);
    assert.equal(partialResult.structuredContent.total_is_exact, false);

    // Multi-page country filter where page 2 fails completely must not mark exhausted/exact.
    let callCount = 0;
    const pagedRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'search_verified_businesses',
          arguments: { country: 'VN', limit: 5 },
        },
      },
      {
        listPublicBusinesses: async () => {
          callCount += 1;
          if (callCount === 1) {
            return {
              businesses: Array.from({ length: 50 }, (_, idx) => ({
                ...SAMPLE_PUBLIC_BUSINESS,
                id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
                slug: `wave121-biz-${idx + 1}`,
                country_code: idx < 2 ? 'VN' : 'US',
              })),
              total: 100,
            };
          }
          return { businesses: [], total: 0, degraded: true };
        },
        nowIso: () => FIXED_ISO,
      }
    );
    const pagedResult = pagedRes.json.result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
    assert.notEqual(pagedResult.isError, true);
    assert.equal(pagedResult.structuredContent.ok, true);
    assert.equal(pagedResult.structuredContent.count, 2);
    assert.equal(pagedResult.structuredContent.degraded, true);
    assert.equal(pagedResult.structuredContent.total_is_exact, false);
    assert.equal(pagedResult.structuredContent.scan_truncated, true);
    assert.equal(pagedResult.structuredContent.has_more, true);

    // Healthy empty directory remains ok: true with total_is_exact: true and no degraded flag.
    setBusinessesTestOverrides({
      readClient: makeMockClient(() => ({
        data: [],
        count: 0,
        error: null,
        status: 200,
      })),
    });
    const healthyEmpty = await postMcp({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { limit: 5 },
      },
    });
    const healthyEmptyResult = healthyEmpty.json.result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
    assert.notEqual(healthyEmptyResult.isError, true);
    assert.equal(healthyEmptyResult.structuredContent.ok, true);
    assert.equal(healthyEmptyResult.structuredContent.count, 0);
    assert.equal(healthyEmptyResult.structuredContent.total_is_exact, true);
    assert.equal(healthyEmptyResult.structuredContent.degraded, undefined);
  });
});

describe('businesses.ts owner/workspace/admin PostgREST envelope guards (DOS/Rate#5014)', () => {
  it('validates void mutation envelopes (expectArray: null) without false rejections or false passes', () => {
    assert.equal(
      validateBusinessPostgrestEnvelope(
        { data: null, error: null, status: 201 },
        { expectArray: null }
      ).ok,
      true
    );
    assert.equal(
      validateBusinessPostgrestEnvelope(
        { data: [{ id: BIZ_ID }], error: null, status: 200 },
        { expectArray: null }
      ).ok,
      true
    );
    assert.equal(
      validateBusinessPostgrestEnvelope(
        { data: { id: BIZ_ID }, error: null, status: 200 },
        { expectArray: null }
      ).ok,
      true
    );

    for (const bad of [
      null,
      {},
      { error: null, status: 204 },
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 500 },
      { data: '<html>502</html>', error: null, status: 200 },
      { data: makeRevokedProxy(), error: null, status: 200 },
    ]) {
      assert.equal(
        validateBusinessPostgrestEnvelope(bad, { expectArray: null }).ok,
        false
      );
    }
  });

  it('distinguishes upstream unavailability from non-membership across getActiveMembership callers', async () => {
    const member503 = makeMockClient(({ table }) => {
      if (table === 'business_members') {
        return { data: null, error: null, status: 503 };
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

    const updateBizRes = await updateOwnerBusiness(member503, USER_ID, {
      business_id: BIZ_ID,
      name: 'Updated Name',
    });
    assert.equal(updateBizRes.ok, false);
    if (!updateBizRes.ok) {
      assert.equal(updateBizRes.status, 503);
      assert.equal(updateBizRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const listListingsRes = await listOwnerBusinessListings(
      member503,
      USER_ID,
      { businessId: BIZ_ID }
    );
    assert.equal(listListingsRes.ok, false);
    if (!listListingsRes.ok) {
      assert.equal(listListingsRes.status, 503);
      assert.equal(listListingsRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const createListingRes = await createOwnerBusinessListing(
      member503,
      USER_ID,
      {
        business_id: BIZ_ID,
        listing_kind: 'product',
        relationship_role: 'authorized_seller',
        title: 'Test Listing',
      }
    );
    assert.equal(createListingRes.ok, false);
    if (!createListingRes.ok) {
      assert.equal(createListingRes.status, 503);
      assert.equal(createListingRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const updateListingRes = await updateOwnerBusinessListing(
      member503,
      USER_ID,
      {
        listing_id: LISTING_ID,
        title: 'Updated Listing Title',
      }
    );
    assert.equal(updateListingRes.ok, false);
    if (!updateListingRes.ok) {
      assert.equal(updateListingRes.status, 503);
      assert.equal(updateListingRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    const replyRes = await replyToBusinessReview(
      member503,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BIZ_ID,
        seller_reply: 'Thank you for your detailed review of our store.',
      }
    );
    assert.equal(replyRes.ok, false);
    if (!replyRes.ok) {
      assert.equal(replyRes.status, 503);
      assert.equal(replyRes.code, 'BUSINESS_MEMBERSHIP_QUERY_FAILED');
    }

    // Genuine non-membership on HTTP 200 still yields 403.
    const notMemberClient = makeMockClient(({ table }) => {
      if (table === 'business_members') {
        return { data: null, error: null, status: 200 };
      }
      return { data: null, error: null, status: 200 };
    });
    const forbiddenRes = await updateOwnerBusiness(notMemberClient, USER_ID, {
      business_id: BIZ_ID,
      name: 'Updated Name',
    });
    assert.equal(forbiddenRes.ok, false);
    if (!forbiddenRes.ok) {
      assert.equal(forbiddenRes.status, 403);
      assert.equal(forbiddenRes.code, 'BUSINESS_FORBIDDEN');
    }

    // updateOwnerBusinessListing preserves 503 schema_unavailable when business_members table is missing.
    const schemaMissingClient = makeMockClient(({ table }) => {
      if (table === 'business_listings') {
        return { data: SAMPLE_LISTING_ROW, error: null, status: 200 };
      }
      if (table === 'business_members') {
        return {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 404,
        };
      }
      return { data: null, error: null, status: 200 };
    });
    const schemaRes = await updateOwnerBusinessListing(
      schemaMissingClient,
      USER_ID,
      { listing_id: LISTING_ID, title: 'Updated Listing Title' }
    );
    assert.equal(schemaRes.ok, false);
    if (!schemaRes.ok) {
      assert.equal(schemaRes.status, 503);
      assert.equal(schemaRes.code, 'schema_unavailable');
    }
  });

  it('guards getOwnerBusinessWorkspace legacy business_claims against error-less 503 while failing open on missing schema', async () => {
    const claims503Client = makeMockClient(({ table }) => {
      if (table === 'business_members') {
        return { data: [], error: null, status: 200 };
      }
      if (table === 'business_claims') {
        return { data: [], error: null, status: 503 };
      }
      return { data: [], error: null, status: 200 };
    });
    const outageRes = await getOwnerBusinessWorkspace(claims503Client, USER_ID);
    assert.equal(outageRes.ok, false);
    if (!outageRes.ok) {
      assert.equal(outageRes.status, 503);
      assert.equal(outageRes.code, 'LEGACY_CLAIMS_QUERY_FAILED');
    }

    const claimsSchemaMissingClient = makeMockClient(({ table }) => {
      if (table === 'business_members') {
        return { data: [], error: null, status: 200 };
      }
      if (table === 'business_claims') {
        return {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
          status: 404,
        };
      }
      return { data: [], error: null, status: 200 };
    });
    const missingRes = await getOwnerBusinessWorkspace(
      claimsSchemaMissingClient,
      USER_ID
    );
    assert.equal(missingRes.ok, true);
    if (missingRes.ok) {
      assert.deepEqual(missingRes.legacy_claims, []);
    }
  });

  it('guards createOwnerBusiness domain check, insert, and member insert rollback on error-less 5xx', async () => {
    const validInput = {
      name: 'Wave 121 New Shop',
      primary_type: 'seller',
      website_url: 'https://wave121-new-shop.vn',
    };

    const domain503 = await createOwnerBusiness(
      makeMockClient(() => ({ data: [], error: null, status: 503 })),
      USER_ID,
      validInput
    );
    assert.equal(domain503.ok, false);
    if (!domain503.ok) {
      assert.equal(domain503.status, 503);
      assert.equal(domain503.code, 'DOMAIN_CHECK_FAILED');
    }

    const insert503 = await createOwnerBusiness(
      makeMockClient(({ table, op }) => {
        if (table === 'businesses' && op === 'select') {
          return { data: [], error: null, status: 200 };
        }
        return { data: null, error: null, status: 503 };
      }),
      USER_ID,
      validInput
    );
    assert.equal(insert503.ok, false);
    if (!insert503.ok) {
      assert.equal(insert503.status, 503);
      assert.equal(insert503.code, 'BUSINESS_CREATE_FAILED');
    }

    let rollbackDeleted = false;
    const member503 = await createOwnerBusiness(
      makeMockClient(({ table, op }) => {
        if (table === 'businesses' && op === 'select') {
          return { data: [], error: null, status: 200 };
        }
        if (table === 'businesses' && op === 'insert') {
          return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
        }
        if (table === 'business_members' && op === 'insert') {
          return { data: null, error: null, status: 503 };
        }
        if (table === 'businesses' && op === 'delete') {
          rollbackDeleted = true;
          return { data: null, error: null, status: 204 };
        }
        return { data: null, error: null, status: 200 };
      }),
      USER_ID,
      validInput
    );
    assert.equal(rollbackDeleted, true);
    assert.equal(member503.ok, false);
    if (!member503.ok) {
      assert.equal(member503.status, 503);
      assert.equal(member503.code, 'BUSINESS_MEMBER_CREATE_FAILED');
    }

    // Real Supabase void insert response ({ data: null, error: null, status: 201 }) succeeds.
    const createOk = await createOwnerBusiness(
      makeMockClient(({ table, op }) => {
        if (table === 'businesses' && op === 'select') {
          return { data: [], error: null, status: 200 };
        }
        if (table === 'businesses' && op === 'insert') {
          return { data: SAMPLE_BUSINESS_ROW, error: null, status: 201 };
        }
        if (table === 'business_members' && op === 'insert') {
          return { data: null, error: null, status: 201 };
        }
        return { data: null, error: null, status: 200 };
      }),
      USER_ID,
      validInput
    );
    assert.equal(createOk.ok, true);
  });

  it('guards updateOwnerBusiness current fetch, domain conflict check, and update against error-less 5xx and malformed envelopes', async () => {
    const current503 = await updateOwnerBusiness(
      makeMockClient(({ table }) => {
        if (table === 'business_members') {
          return {
            data: { role: 'owner', status: 'active' },
            error: null,
            status: 200,
          };
        }
        return { data: null, error: null, status: 503 };
      }),
      USER_ID,
      { business_id: BIZ_ID, name: 'Renamed Store' }
    );
    assert.equal(current503.ok, false);
    if (!current503.ok) {
      assert.equal(current503.status, 503);
      assert.equal(current503.code, 'BUSINESS_QUERY_FAILED');
    }

    const domainConflict503 = await updateOwnerBusiness(
      makeMockClient(({ table, isMaybeSingle }) => {
        if (table === 'business_members') {
          return {
            data: { role: 'owner', status: 'active' },
            error: null,
            status: 200,
          };
        }
        if (table === 'businesses' && isMaybeSingle) {
          return { data: SAMPLE_BUSINESS_ROW, error: null, status: 200 };
        }
        return { data: [], error: null, status: 503 };
      }),
      USER_ID,
      { business_id: BIZ_ID, website_url: 'https://new-domain-wave121.vn' }
    );
    assert.equal(domainConflict503.ok, false);
    if (!domainConflict503.ok) {
      assert.equal(domainConflict503.status, 503);
      assert.equal(domainConflict503.code, 'DOMAIN_CHECK_FAILED');
    }

    const updateNullRow = await updateOwnerBusiness(
      makeMockClient(({ table, op }) => {
        if (table === 'business_members') {
          return {
            data: { role: 'owner', status: 'active' },
            error: null,
            status: 200,
          };
        }
        if (table === 'businesses' && op === 'select') {
          return { data: SAMPLE_BUSINESS_ROW, error: null, status: 200 };
        }
        return { data: null, error: null, status: 500 };
      }),
      USER_ID,
      { business_id: BIZ_ID, name: 'Renamed Store' }
    );
    assert.equal(updateNullRow.ok, false);
    if (!updateNullRow.ok) {
      assert.equal(updateNullRow.status, 500);
      assert.equal(updateNullRow.code, 'BUSINESS_UPDATE_FAILED');
    }
  });

  it('guards listOwnerBusinessListings, createOwnerBusinessListing, and updateOwnerBusinessListing queries', async () => {
    const list503 = await listOwnerBusinessListings(
      makeMockClient(({ table }) => {
        if (table === 'business_members') {
          return {
            data: { role: 'owner', status: 'active' },
            error: null,
            status: 200,
          };
        }
        return { data: [], error: null, status: 503 };
      }),
      USER_ID,
      { businessId: BIZ_ID }
    );
    assert.equal(list503.ok, false);
    if (!list503.ok) {
      assert.equal(list503.status, 503);
      assert.equal(list503.code, 'LISTINGS_QUERY_FAILED');
    }

    const linkInput = {
      business_id: BIZ_ID,
      item_id: ITEM_ID,
      relationship_role: 'authorized_seller',
    };

    const failStageCodes: Array<{ table: string; expectedCode: string }> = [
      { table: 'items', expectedCode: 'ITEM_LOOKUP_FAILED' },
      { table: 'categories', expectedCode: 'CATEGORY_LOOKUP_FAILED' },
      {
        table: 'master_products',
        expectedCode: 'MASTER_PRODUCT_LOOKUP_FAILED',
      },
      { table: 'businesses', expectedCode: 'BUSINESS_QUERY_FAILED' },
      { table: 'business_claims', expectedCode: 'CLAIM_LOOKUP_FAILED' },
      { table: 'business_listings', expectedCode: 'LISTING_CREATE_FAILED' },
    ];

    for (const stage of failStageCodes) {
      const res = await createOwnerBusinessListing(
        makeMockClient(({ table }) => {
          if (table === stage.table) {
            return { data: null, error: null, status: 503 };
          }
          if (table === 'business_members') {
            return {
              data: { role: 'owner', status: 'active' },
              error: null,
              status: 200,
            };
          }
          if (table === 'items') {
            return {
              data: {
                id: ITEM_ID,
                slug: 'wave121-phone',
                name: 'Wave 121 Phone',
                entity_type: 'product',
                category_id: CAT_ID,
              },
              error: null,
              status: 200,
            };
          }
          if (table === 'categories') {
            return { data: { slug: 'smartphones' }, error: null, status: 200 };
          }
          if (table === 'master_products') {
            return { data: { id: MASTER_ID }, error: null, status: 200 };
          }
          if (table === 'businesses') {
            return {
              data: { verification_status: 'verified' },
              error: null,
              status: 200,
            };
          }
          if (table === 'business_claims') {
            return {
              data: { id: CLAIM_ID, status: 'verified' },
              error: null,
              status: 200,
            };
          }
          return { data: SAMPLE_LISTING_ROW, error: null, status: 200 };
        }),
        USER_ID,
        linkInput
      );
      assert.equal(res.ok, false, `expected failure for stage ${stage.table}`);
      if (!res.ok) {
        assert.equal(res.status, 503, `stage ${stage.table}`);
        assert.equal(res.code, stage.expectedCode, `stage ${stage.table}`);
      }
    }

    const updateFetch503 = await updateOwnerBusinessListing(
      makeMockClient(() => ({ data: null, error: null, status: 503 })),
      USER_ID,
      { listing_id: LISTING_ID, title: 'Edited Title' }
    );
    assert.equal(updateFetch503.ok, false);
    if (!updateFetch503.ok) {
      assert.equal(updateFetch503.status, 503);
      assert.equal(updateFetch503.code, 'LISTING_QUERY_FAILED');
    }

    const updateWrite503 = await updateOwnerBusinessListing(
      makeMockClient(({ table, op }) => {
        if (table === 'business_listings' && op === 'select') {
          return { data: SAMPLE_LISTING_ROW, error: null, status: 200 };
        }
        if (table === 'business_members') {
          return {
            data: { role: 'owner', status: 'active' },
            error: null,
            status: 200,
          };
        }
        return { data: null, error: null, status: 503 };
      }),
      USER_ID,
      { listing_id: LISTING_ID, title: 'Edited Title' }
    );
    assert.equal(updateWrite503.ok, false);
    if (!updateWrite503.ok) {
      assert.equal(updateWrite503.status, 503);
      assert.equal(updateWrite503.code, 'LISTING_UPDATE_FAILED');
    }
  });

  it('guards all 6 PostgREST queries in replyToBusinessReview against false 403/404 on error-less 503', async () => {
    const replyText = 'Thank you for your feedback on this verified product.';
    const stages: Array<{
      name: string;
      failTable: string;
      failOp?: 'select' | 'update';
      expectedCode: string;
    }> = [
      {
        name: 'reviews fetch',
        failTable: 'reviews',
        failOp: 'select',
        expectedCode: 'REVIEW_QUERY_FAILED',
      },
      {
        name: 'products fetch',
        failTable: 'products',
        expectedCode: 'REVIEW_PRODUCT_QUERY_FAILED',
      },
      {
        name: 'businesses verification fetch',
        failTable: 'businesses',
        expectedCode: 'BUSINESS_QUERY_FAILED',
      },
      {
        name: 'business_listings auth fetch',
        failTable: 'business_listings',
        expectedCode: 'REVIEW_REPLY_AUTH_QUERY_FAILED',
      },
      {
        name: 'business_claims fallback fetch',
        failTable: 'business_claims',
        expectedCode: 'REVIEW_REPLY_AUTH_QUERY_FAILED',
      },
      {
        name: 'reviews update',
        failTable: 'reviews',
        failOp: 'update',
        expectedCode: 'REVIEW_REPLY_FAILED',
      },
    ];

    for (const stage of stages) {
      const res = await replyToBusinessReview(
        makeMockClient(({ table, op }) => {
          if (
            table === stage.failTable &&
            (!stage.failOp || op === stage.failOp)
          ) {
            return { data: null, error: null, status: 503 };
          }
          if (table === 'reviews' && op === 'select') {
            return {
              data: { id: REVIEW_ID, item_id: ITEM_ID, product_id: PRODUCT_ID },
              error: null,
              status: 200,
            };
          }
          if (table === 'products') {
            return {
              data: {
                item_id: ITEM_ID,
                merchant_id: null,
                cluster_id: MASTER_ID,
              },
              error: null,
              status: 200,
            };
          }
          if (table === 'business_members') {
            return {
              data: { role: 'owner', status: 'active' },
              error: null,
              status: 200,
            };
          }
          if (table === 'businesses') {
            return {
              data: { verification_status: 'verified' },
              error: null,
              status: 200,
            };
          }
          if (table === 'business_listings') {
            // Return empty array when testing business_claims fallback so fallback executes.
            return {
              data:
                stage.failTable === 'business_claims'
                  ? []
                  : [{ id: LISTING_ID }],
              error: null,
              status: 200,
            };
          }
          if (table === 'business_claims') {
            return { data: [], error: null, status: 200 };
          }
          return { data: null, error: null, status: 200 };
        }),
        USER_ID,
        REVIEW_ID,
        { business_id: BIZ_ID, seller_reply: replyText }
      );

      assert.equal(res.ok, false, `stage ${stage.name} must fail closed`);
      if (!res.ok) {
        assert.equal(res.status, 503, `stage ${stage.name}`);
        assert.equal(res.code, stage.expectedCode, `stage ${stage.name}`);
      }
    }
  });

  it('guards listAdminBusinesses, listAdminBusinessListings, moderateAdminBusiness, and moderateAdminBusinessListing', async () => {
    const adminBiz503 = await listAdminBusinesses(
      makeMockClient(() => ({ data: [], error: null, status: 503 }))
    );
    assert.equal(adminBiz503.ok, false);
    if (!adminBiz503.ok) {
      assert.equal(adminBiz503.status, 503);
      assert.equal(adminBiz503.code, 'ADMIN_BUSINESSES_QUERY_FAILED');
    }

    const adminBizMalformed = await listAdminBusinesses(
      makeMockClient(() => ({ data: 'bad', error: null, status: 200 }))
    );
    assert.equal(adminBizMalformed.ok, false);
    if (!adminBizMalformed.ok) {
      assert.equal(adminBizMalformed.status, 500);
      assert.equal(adminBizMalformed.code, 'ADMIN_BUSINESSES_QUERY_FAILED');
    }

    const adminListings503 = await listAdminBusinessListings(
      makeMockClient(() => ({ data: [], error: null, status: 503 }))
    );
    assert.equal(adminListings503.ok, false);
    if (!adminListings503.ok) {
      assert.equal(adminListings503.status, 503);
      assert.equal(adminListings503.code, 'ADMIN_LISTINGS_QUERY_FAILED');
    }

    const adminListingsBizMeta503 = await listAdminBusinessListings(
      makeMockClient(({ table }) => {
        if (table === 'business_listings') {
          return { data: [SAMPLE_LISTING_ROW], error: null, status: 200 };
        }
        return { data: [], error: null, status: 503 };
      })
    );
    assert.equal(adminListingsBizMeta503.ok, false);
    if (!adminListingsBizMeta503.ok) {
      assert.equal(adminListingsBizMeta503.status, 503);
      assert.equal(adminListingsBizMeta503.code, 'ADMIN_LISTINGS_QUERY_FAILED');
    }

    const modBizFetch503 = await moderateAdminBusiness(
      makeMockClient(() => ({ data: null, error: null, status: 503 })),
      { businessId: BIZ_ID, status: 'verified' }
    );
    assert.equal(modBizFetch503.ok, false);
    if (!modBizFetch503.ok) {
      assert.equal(modBizFetch503.status, 503);
      assert.equal(modBizFetch503.code, 'ADMIN_BUSINESS_MODERATE_FAILED');
    }

    const modBizUpdate503 = await moderateAdminBusiness(
      makeMockClient(({ op }) =>
        op === 'select'
          ? { data: SAMPLE_BUSINESS_ROW, error: null, status: 200 }
          : { data: null, error: null, status: 503 }
      ),
      { businessId: BIZ_ID, status: 'verified' }
    );
    assert.equal(modBizUpdate503.ok, false);
    if (!modBizUpdate503.ok) {
      assert.equal(modBizUpdate503.status, 503);
      assert.equal(modBizUpdate503.code, 'ADMIN_BUSINESS_MODERATE_FAILED');
    }

    const modListingFetch503 = await moderateAdminBusinessListing(
      makeMockClient(() => ({ data: null, error: null, status: 503 })),
      { listingId: LISTING_ID, status: 'approved' }
    );
    assert.equal(modListingFetch503.ok, false);
    if (!modListingFetch503.ok) {
      assert.equal(modListingFetch503.status, 503);
      assert.equal(modListingFetch503.code, 'ADMIN_LISTING_MODERATE_FAILED');
    }

    const modListingUpdate503 = await moderateAdminBusinessListing(
      makeMockClient(({ op }) =>
        op === 'select'
          ? { data: SAMPLE_LISTING_ROW, error: null, status: 200 }
          : { data: null, error: null, status: 503 }
      ),
      { listingId: LISTING_ID, status: 'approved' }
    );
    assert.equal(modListingUpdate503.ok, false);
    if (!modListingUpdate503.ok) {
      assert.equal(modListingUpdate503.status, 503);
      assert.equal(modListingUpdate503.code, 'ADMIN_LISTING_MODERATE_FAILED');
    }
  });
});
