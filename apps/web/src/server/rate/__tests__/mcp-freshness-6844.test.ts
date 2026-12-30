import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import type {
  GtinCatalogLookupResult,
  ProductOriginProfile,
} from '@/lib/product-origin-profile';
import type { ProductAttestationSummary } from '@/lib/product-origin-verify-meta';
import type { MasterProduct } from '@/lib/rate-api';
import type { PublicReviewerProfile } from '@/lib/reviewer-profiles-shared';
import { extractMcpPayloadFreshness } from '../agent-telemetry';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  handleMcpHttpPost,
  type HandleMcpRequestOptions,
  type McpDataReaders,
} from '../mcp';

const NOW_ISO = '2026-12-30T11:30:00.000Z';
const VALID_GTIN_13 = '8938505974194';
const VALID_UID = `0x${'a'.repeat(64)}` as const;
const VALID_TX_HASH = `0x${'b'.repeat(64)}` as const;
const VALID_SCHEMA_UID = `0x${'c'.repeat(64)}` as const;
const VALID_BUNDLE_HASH = `0x${'d'.repeat(64)}` as const;

interface ToolCallEnvelope {
  result: {
    isError?: boolean;
    structuredContent: Record<string, unknown>;
  };
}

let reqCounter = 0;

function makeToolCallRequest(
  name: string,
  args: Record<string, unknown>
): NextRequest {
  reqCounter += 1;
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': `198.51.100.${(reqCounter % 200) + 1}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `freshness-6844-${reqCounter}`,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

function makeBaseOpts(
  overrides: Partial<McpDataReaders>
): HandleMcpRequestOptions {
  const limiter = new BoundedSlidingWindowRateLimiter({
    maxRequests: 1000,
    windowMs: 60_000,
  });
  const baseReaders: Partial<McpDataReaders> = {
    nowIso: () => NOW_ISO,
    getCachedMasterProducts: async () => [],
    getCachedMasterProductBySlug: async () => null,
    resolveCompareTokenTarget: async () => ({
      variantSlug: null,
      itemId: null,
    }),
    getCachedFilteredReviewCountsByMaster: async () => ({}),
    groupCatalogRowsByItem: async (rows) => rows as MasterProduct[],
    getItemSlugsFor: async () => ({}),
    getCachedBankTypeFacets: async () => [],
    resolvePublishedChainItemBySlug: async () => null,
    getCachedChainBranches: async () => ({
      total: 0,
      filtered_total: 0,
      limit: 20,
      offset: 0,
      provinces: [],
      districts: [],
      branches: [],
    }),
    getPlaceLocationFacets: async () => ({ provinces: [], districts: [] }),
    getPublicBusinessDetailResult: async () => ({
      status: 'not_found',
      detail: null,
    }),
    getPublicBusinessOrganizationRatingResult: async () => ({
      rating: null,
      degraded: false,
    }),
    getPublicReviewerProfile: async () => null,
    getProductOriginProfile: async () => ({
      identifiers: [],
      certifications: [],
      attestation: null,
      originProfile: null,
      schemaReady: true,
    }),
    lookupMasterProductByGtin: async () => ({
      matched: false,
      schemaReady: true,
      gtin: VALID_GTIN_13,
      gtinKind: 'ean13',
      match: null,
    }),
    lookupOriginByMpnOrCode: async () => null,
    lookupOriginByAttestationUid: async () => null,
    ...overrides,
  };
  return {
    readers: baseReaders,
    rateLimiter: limiter,
    auditUrlRateLimiter: limiter,
  };
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & Record<string, unknown> = {}
): MasterProduct {
  return {
    id: 'mp-6844-1',
    item_id: 'item-6844-1',
    slug: 'sample-phone',
    name: 'Sample Phone',
    brand: 'Acme',
    category_slug: 'smartphones',
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    expert_rating: 8.2,
    authentic_review_count: 12,
    total_reviews: 12,
    merchant_count: 3,
    min_price: 15_000_000,
    ...overrides,
  } as MasterProduct;
}

function makeBusiness(
  overrides: Partial<PublicBusinessProfile> = {}
): PublicBusinessProfile {
  return {
    id: 'biz-6844-1',
    slug: 'acme-corp',
    name: 'Acme Corp',
    legal_name: 'Acme Corporation',
    primary_type: 'seller',
    business_roles: ['seller'],
    country_code: 'VN',
    website_url: 'https://acme.example',
    primary_domain: 'acme.example',
    additional_domains: [],
    logo_url: null,
    description: 'Verified test business.',
    verification_status: 'verified',
    domain_verified_at: null,
    verified_at: null,
    approved_listing_count: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: undefined as unknown as string,
    ...overrides,
  };
}

function makeReviewer(
  overrides: Partial<PublicReviewerProfile> = {}
): PublicReviewerProfile {
  return {
    slug: 'reviewer-one',
    displayName: 'Reviewer One',
    bio: null,
    profileKind: 'rate_member',
    rankTier: 'silver',
    level: 2,
    trustXp: 150,
    identityLevel: 1,
    identityLevelKey: 'basic',
    reviewWeightVerified: 1.2,
    reviewWeightStandard: 1,
    createdAt: null as unknown as string,
    memberStats: {
      realReviews: 1,
      verifiedOrders: 0,
      helpfulVotes: 0,
      extensionPrices: 0,
    },
    expertSource: null,
    achievements: [],
    recentReviews: [],
    recentExpertScores: [],
    ...overrides,
  } as PublicReviewerProfile;
}

function makeAttestation(
  overrides: Partial<ProductAttestationSummary> = {}
): ProductAttestationSummary {
  return {
    attestationUid: VALID_UID,
    chainId: 7979,
    schemaUid: VALID_SCHEMA_UID,
    evidenceBundleHash: VALID_BUNDLE_HASH,
    txHash: VALID_TX_HASH,
    verifierTier: 2,
    activeCertCount: 1,
    status: 'active',
    revokedAt: null,
    revocationReason: null,
    supersededByUid: null,
    expiresAt: '2030-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  overrides: Partial<McpDataReaders>
): Promise<{
  status: number;
  headerFreshness: string | null;
  isError: boolean;
  data: Record<string, unknown>;
}> {
  const res = await handleMcpHttpPost(
    makeToolCallRequest(name, args),
    makeBaseOpts(overrides)
  );
  const body = (await res.json()) as ToolCallEnvelope;
  return {
    status: res.status,
    headerFreshness: res.headers.get('X-Rate-Data-Freshness'),
    isError: body.result.isError === true,
    data: body.result.structuredContent,
  };
}

describe('DOS/Rate#6844 MCP freshness honesty across 7 read tools', () => {
  it('get_chain_branches emits real chain updated_at when present, else cache_snapshot / unknown', async () => {
    const chainUpdatedAt = '2026-08-10T03:00:00.000Z';

    const notFound = await callTool(
      'get_chain_branches',
      { slug: 'missing-chain', locale: 'en' },
      {}
    );
    assert.equal(notFound.status, 200);
    assert.equal(notFound.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(notFound.data), 'unknown');
    assert.equal(notFound.data.freshness_source, 'cache_snapshot');
    assert.equal(notFound.data.observed_at, NOW_ISO);

    const withTs = await callTool(
      'get_chain_branches',
      { slug: 'coffee-chain', locale: 'en' },
      {
        resolvePublishedChainItemBySlug: async () => ({
          id: 'chain-1',
          slug: 'coffee-chain',
          name: 'Coffee Chain',
          categorySlug: 'chains',
          updated_at: chainUpdatedAt,
        }),
      }
    );
    assert.equal(withTs.status, 200);
    assert.equal(withTs.headerFreshness, chainUpdatedAt);
    assert.equal(extractMcpPayloadFreshness(withTs.data), chainUpdatedAt);
    assert.equal(withTs.data.observed_at, chainUpdatedAt);
    assert.notEqual(withTs.data.observed_at, NOW_ISO);
    assert.equal('freshness_source' in withTs.data, false);

    const withoutTs = await callTool(
      'get_chain_branches',
      { slug: 'coffee-chain', locale: 'en' },
      {
        resolvePublishedChainItemBySlug: async () => ({
          id: 'chain-1',
          slug: 'coffee-chain',
          name: 'Coffee Chain',
          categorySlug: 'chains',
        }),
      }
    );
    assert.equal(withoutTs.status, 200);
    assert.equal(withoutTs.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(withoutTs.data), 'unknown');
    assert.equal(withoutTs.data.freshness_source, 'cache_snapshot');
    assert.equal(withoutTs.data.observed_at, NOW_ISO);
  });

  it('get_place_location_facets is snapshot-only and never leaks wall-clock nowIso', async () => {
    const res = await callTool(
      'get_place_location_facets',
      { category: 'cafes' },
      {
        getPlaceLocationFacets: async () => ({
          provinces: [{ code: 'ho-chi-minh', count: 42 }],
          districts: [],
        }),
      }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(res.data), 'unknown');
    assert.equal(res.data.freshness_source, 'cache_snapshot');
    assert.equal(res.data.observed_at, NOW_ISO);
  });

  it('get_bank_type_facets is snapshot-only and never leaks wall-clock nowIso', async () => {
    const res = await callTool(
      'get_bank_type_facets',
      {},
      {
        getCachedBankTypeFacets: async () => [
          { bank_type: 'joint_stock', bank_count: 18 },
        ],
      }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(res.data), 'unknown');
    assert.equal(res.data.freshness_source, 'cache_snapshot');
    assert.equal(res.data.observed_at, NOW_ISO);
  });

  it('get_business_profile propagates cache_snapshot when business lacks DB timestamps and emits real timestamps when present', async () => {
    const bizUpdatedAt = '2026-09-01T10:00:00.000Z';

    const notFound = await callTool(
      'get_business_profile',
      { slug: 'missing-biz' },
      {}
    );
    assert.equal(notFound.status, 200);
    assert.equal(notFound.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(notFound.data), 'unknown');
    assert.equal(notFound.data.freshness_source, 'cache_snapshot');
    assert.equal(notFound.data.observed_at, NOW_ISO);

    const noDbTs = await callTool(
      'get_business_profile',
      { slug: 'acme-corp' },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: {
            business: makeBusiness({
              updated_at: 'invalid-date' as unknown as string,
              verified_at: null,
            }),
            listings: [],
          },
        }),
      }
    );
    assert.equal(noDbTs.status, 200);
    assert.equal(noDbTs.isError, false);
    assert.equal(noDbTs.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(noDbTs.data), 'unknown');
    assert.equal(noDbTs.data.freshness_source, 'cache_snapshot');
    assert.equal(noDbTs.data.observed_at, NOW_ISO);
    const nestedBiz = noDbTs.data.business as Record<string, unknown>;
    assert.equal(nestedBiz.freshness_source, 'cache_snapshot');

    const withDbTs = await callTool(
      'get_business_profile',
      { slug: 'acme-corp' },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: {
            business: makeBusiness({
              updated_at: bizUpdatedAt,
              verified_at: '2026-05-01T00:00:00.000Z',
            }),
            listings: [],
          },
        }),
      }
    );
    assert.equal(withDbTs.status, 200);
    assert.equal(withDbTs.headerFreshness, bizUpdatedAt);
    assert.equal(extractMcpPayloadFreshness(withDbTs.data), bizUpdatedAt);
    assert.equal(withDbTs.data.observed_at, bizUpdatedAt);
    assert.equal('freshness_source' in withDbTs.data, false);
  });

  it('get_category_leaderboard derives root observed_at from returned ranked products only and falls back to cache_snapshot', async () => {
    const olderUpdatedAt = '2026-07-01T00:00:00.000Z';
    const newestIncludedAt = '2026-09-12T08:30:00.000Z';
    const slicedOutNewerAt = '2026-12-20T00:00:00.000Z';

    const empty = await callTool(
      'get_category_leaderboard',
      { category: 'smartphones', limit: 5 },
      { getCachedMasterProducts: async () => [] }
    );
    assert.equal(empty.status, 200);
    assert.equal(empty.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(empty.data), 'unknown');
    assert.equal(empty.data.freshness_source, 'cache_snapshot');
    assert.equal(empty.data.observed_at, NOW_ISO);

    const noTimestamps = await callTool(
      'get_category_leaderboard',
      { category: 'smartphones', limit: 5 },
      {
        getCachedMasterProducts: async () => [
          makeMasterProduct({
            id: 'mp-no-ts',
            slug: 'no-ts-phone',
            updated_at: 'not-a-timestamp',
          }),
        ],
      }
    );
    assert.equal(noTimestamps.status, 200);
    assert.equal(noTimestamps.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(noTimestamps.data), 'unknown');
    assert.equal(noTimestamps.data.freshness_source, 'cache_snapshot');
    assert.equal(noTimestamps.data.observed_at, NOW_ISO);

    const withTimestamps = await callTool(
      'get_category_leaderboard',
      { category: 'smartphones', limit: 2 },
      {
        getCachedMasterProducts: async () => [
          makeMasterProduct({
            id: 'mp-1',
            slug: 'top-phone',
            name: 'Top Phone',
            rating_score: 4.9,
            user_rating_weighted: 4.9,
            updated_at: olderUpdatedAt,
          }),
          makeMasterProduct({
            id: 'mp-2',
            slug: 'second-phone',
            name: 'Second Phone',
            rating_score: 4.7,
            user_rating_weighted: 4.7,
            price_observed_at: newestIncludedAt,
          }),
          makeMasterProduct({
            id: 'mp-3',
            slug: 'sliced-out-phone',
            name: 'Sliced Out Phone',
            rating_score: 4.1,
            user_rating_weighted: 4.1,
            updated_at: slicedOutNewerAt,
          }),
        ],
      }
    );
    assert.equal(withTimestamps.status, 200);
    assert.equal(withTimestamps.headerFreshness, newestIncludedAt);
    assert.equal(
      extractMcpPayloadFreshness(withTimestamps.data),
      newestIncludedAt
    );
    assert.equal(withTimestamps.data.observed_at, newestIncludedAt);
    assert.equal('freshness_source' in withTimestamps.data, false);
  });

  it('get_reviewer_profile derives root observed_at from real profile timestamps or falls back to cache_snapshot', async () => {
    const profileCreatedAt = '2026-01-15T00:00:00.000Z';
    const newestReviewAt = '2026-10-05T14:20:00.000Z';

    const notFound = await callTool(
      'get_reviewer_profile',
      { slug: 'missing-reviewer' },
      {}
    );
    assert.equal(notFound.status, 200);
    assert.equal(notFound.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(notFound.data), 'unknown');
    assert.equal(notFound.data.freshness_source, 'cache_snapshot');
    assert.equal(notFound.data.observed_at, NOW_ISO);

    const noTimestamps = await callTool(
      'get_reviewer_profile',
      { slug: 'reviewer-one' },
      {
        getPublicReviewerProfile: async () =>
          makeReviewer({ createdAt: 'bad-date' as unknown as string }),
      }
    );
    assert.equal(noTimestamps.status, 200);
    assert.equal(noTimestamps.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(noTimestamps.data), 'unknown');
    assert.equal(noTimestamps.data.freshness_source, 'cache_snapshot');
    assert.equal(noTimestamps.data.observed_at, NOW_ISO);

    const withTimestamps = await callTool(
      'get_reviewer_profile',
      { slug: 'reviewer-one' },
      {
        getPublicReviewerProfile: async () =>
          makeReviewer({
            createdAt: profileCreatedAt,
            recentReviews: [
              {
                id: 'rev-1',
                targetTitle: 'Sample Phone',
                targetHref: '/smartphones/sample-phone',
                rating5: 4.5,
                body: 'Solid battery life.',
                pros: [],
                cons: [],
                verifiedPurchase: true,
                verifiedLabel: 'Verified Buyer',
                weightMultiplier: 1,
                helpfulCount: 3,
                superUpvoteCount: 0,
                createdAt: newestReviewAt,
              },
            ],
          }),
      }
    );
    assert.equal(withTimestamps.status, 200);
    assert.equal(withTimestamps.headerFreshness, newestReviewAt);
    assert.equal(
      extractMcpPayloadFreshness(withTimestamps.data),
      newestReviewAt
    );
    assert.equal(withTimestamps.data.observed_at, newestReviewAt);
    assert.equal('freshness_source' in withTimestamps.data, false);
  });

  it('verify_product_origin uses real origin/product timestamps, ignores future expiresAt, and marks fallback paths cache_snapshot', async () => {
    const originVerifiedAt = '2026-08-22T09:15:00.000Z';
    const productUpdatedAt = '2026-10-01T12:00:00.000Z';
    const identVerifiedAt = '2026-09-10T06:00:00.000Z';

    // Error path (PII rejected)
    const piiErr = await callTool(
      'verify_product_origin',
      { code: '356938035643809' },
      {}
    );
    assert.equal(piiErr.status, 200);
    assert.equal(piiErr.isError, true);
    assert.equal(piiErr.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(piiErr.data, true), 'unknown');
    assert.equal(piiErr.data.freshness_source, 'cache_snapshot');

    // Slug not found
    const slugMissing = await callTool(
      'verify_product_origin',
      { code: 'missing-origin-phone' },
      {}
    );
    assert.equal(slugMissing.status, 200);
    assert.equal(slugMissing.isError, false);
    assert.equal(slugMissing.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(slugMissing.data), 'unknown');
    assert.equal(slugMissing.data.freshness_source, 'cache_snapshot');

    // Slug found with NO real DB timestamps (future attestation.expiresAt must NOT leak)
    const slugNoDbTs = await callTool(
      'verify_product_origin',
      { code: 'sample-phone' },
      {
        getCachedMasterProductBySlug: async () =>
          makeMasterProduct({ slug: 'sample-phone' }),
        getProductOriginProfile: async () => ({
          identifiers: [],
          certifications: [],
          attestation: makeAttestation(),
          originProfile: null,
          schemaReady: true,
        }),
      }
    );
    assert.equal(slugNoDbTs.status, 200);
    assert.equal(slugNoDbTs.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(slugNoDbTs.data), 'unknown');
    assert.equal(slugNoDbTs.data.freshness_source, 'cache_snapshot');
    assert.equal(slugNoDbTs.data.observed_at, NOW_ISO);

    // Slug found with real DB timestamp on product & originProfile
    const slugWithTs = await callTool(
      'verify_product_origin',
      { code: 'sample-phone' },
      {
        getCachedMasterProductBySlug: async () =>
          makeMasterProduct({
            slug: 'sample-phone',
            updated_at: productUpdatedAt,
          }),
        getProductOriginProfile: async (): Promise<ProductOriginProfile> => ({
          identifiers: [
            {
              id: 'ident-1',
              masterProductId: 'mp-6844-1',
              itemId: 'item-6844-1',
              identifierType: 'ean13',
              identifierValue: VALID_GTIN_13,
              normalizedValue: VALID_GTIN_13,
              marketCode: 'VN/A',
              gs1PrefixCountry: 'VN',
              countryOfOrigin: 'VN',
              authorizedDistributor: null,
              provenance: 'brand_official',
              sourceUrl: null,
              verifiedAt: identVerifiedAt,
            },
          ],
          certifications: [],
          attestation: makeAttestation(),
          originProfile: {
            masterProductId: 'mp-6844-1',
            countryOfOrigin: 'VN',
            originStatus: 'resolved',
            conflictingCountries: [],
            provenance: 'brand_official',
            sourceUrl: null,
            sourceListingCount: 1,
            verifiedAt: originVerifiedAt,
          },
          schemaReady: true,
        }),
      }
    );
    assert.equal(slugWithTs.status, 200);
    assert.equal(slugWithTs.headerFreshness, productUpdatedAt);
    assert.equal(extractMcpPayloadFreshness(slugWithTs.data), productUpdatedAt);
    assert.equal(slugWithTs.data.observed_at, productUpdatedAt);
    assert.equal('freshness_source' in slugWithTs.data, false);

    // GTIN not found
    const gtinMissing = await callTool(
      'verify_product_origin',
      { code: VALID_GTIN_13 },
      {}
    );
    assert.equal(gtinMissing.status, 200);
    assert.equal(gtinMissing.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(gtinMissing.data), 'unknown');
    assert.equal(gtinMissing.data.freshness_source, 'cache_snapshot');

    // GTIN found with real identifier.verifiedAt
    const gtinFound = await callTool(
      'verify_product_origin',
      { code: VALID_GTIN_13 },
      {
        lookupMasterProductByGtin:
          async (): Promise<GtinCatalogLookupResult> => ({
            matched: true,
            schemaReady: true,
            gtin: VALID_GTIN_13,
            gtinKind: 'ean13',
            match: {
              masterProductId: 'mp-6844-1',
              slug: 'sample-phone',
              name: 'Sample Phone',
              brand: 'Acme',
              categorySlug: 'smartphones',
              href: '/smartphones/sample-phone',
              thumbnailUrl: null,
              userRating5: 4.5,
              expertRating5: 4.0,
              totalReviews: 10,
              minPriceVnd: 15_000_000,
              merchantCount: 2,
              matchedIdentifier: {
                id: 'ident-1',
                masterProductId: 'mp-6844-1',
                itemId: 'item-6844-1',
                identifierType: 'ean13',
                identifierValue: VALID_GTIN_13,
                normalizedValue: VALID_GTIN_13,
                marketCode: 'VN/A',
                gs1PrefixCountry: 'VN',
                countryOfOrigin: 'VN',
                authorizedDistributor: null,
                provenance: 'brand_official',
                sourceUrl: null,
                verifiedAt: identVerifiedAt,
              },
              certifications: [],
              attestation: null,
              originProfile: null,
              displayOrigin: null,
            },
          }),
      }
    );
    assert.equal(gtinFound.status, 200);
    assert.equal(gtinFound.headerFreshness, identVerifiedAt);
    assert.equal(extractMcpPayloadFreshness(gtinFound.data), identVerifiedAt);
    assert.equal(gtinFound.data.observed_at, identVerifiedAt);
    assert.equal('freshness_source' in gtinFound.data, false);

    // Attestation UID not found
    const uidMissing = await callTool(
      'verify_product_origin',
      { code: VALID_UID },
      {}
    );
    assert.equal(uidMissing.status, 200);
    assert.equal(uidMissing.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(uidMissing.data), 'unknown');
    assert.equal(uidMissing.data.freshness_source, 'cache_snapshot');

    // Attestation UID found with real product timestamp
    const uidFound = await callTool(
      'verify_product_origin',
      { code: VALID_UID },
      {
        lookupOriginByAttestationUid: async () => ({
          attestation: makeAttestation(),
          masterProduct: makeMasterProduct({
            slug: 'sample-phone',
            updated_at: productUpdatedAt,
          }),
        }),
      }
    );
    assert.equal(uidFound.status, 200);
    assert.equal(uidFound.headerFreshness, productUpdatedAt);
    assert.equal(extractMcpPayloadFreshness(uidFound.data), productUpdatedAt);
    assert.equal(uidFound.data.observed_at, productUpdatedAt);
    assert.equal('freshness_source' in uidFound.data, false);
  });
});
