import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import type {
  MasterProduct,
  MasterProductPriceHistorySummary,
  MerchantOffer,
  MerchantProfileDetail,
  ReviewAnalysisSummary,
} from '@/lib/rate-api';
import type {
  PublicBusinessDetail,
  PublicBusinessListing,
  PublicBusinessProfile,
} from '@/lib/business-directory';
import type { PublicReviewerProfile } from '@/lib/reviewer-profiles-shared';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_URI_BUSINESS,
  MCP_RESOURCE_TEMPLATE_URI_CATEGORY,
  MCP_RESOURCE_TEMPLATE_URI_CHAIN_BRANCHES,
  MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY,
  MCP_RESOURCE_TEMPLATE_URI_MERCHANT,
  MCP_RESOURCE_TEMPLATE_URI_ORIGIN,
  MCP_RESOURCE_TEMPLATE_URI_PRODUCT,
  MCP_RESOURCE_TEMPLATE_URI_REVIEWER,
  MCP_RESOURCE_TEMPLATE_URI_VERSUS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
  handleMcpHttpPost,
  type HandleMcpRequestOptions,
  type McpDataReaders,
} from '../mcp';
import { GET as getWellKnownMcpRoute } from '../../../app/.well-known/mcp.json/route';
import { GET as getLlmsTxtRoute } from '../../../app/llms.txt/route';
import { GET as getLlmsFullTxtRoute } from '../../../app/llms-full.txt/route';

const FIXED_NOW_ISO = '2026-12-13T04:30:00.000Z';
const TEN_SCALE_FORBIDDEN_RE =
  /(?:\/\s?10(?:\.0)?\b|\bout of 10\b|\b10[- ]point\b|\bthang (?:điểm )?10\b|\/\s*5\s+stars?\b)/i;

function hasCanonicalRateUrl(
  markdown: string,
  expectedPath: string,
  mode: 'exact' | 'prefix' = 'exact',
  expectedParams?: Record<string, string>
): boolean {
  const matches = markdown.match(/https?:\/\/[^\s)>\]`]+/g) ?? [];
  return matches.some((raw) => {
    const cleaned = raw.replace(/[.,;:'"]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.origin !== 'https://rate.vn') return false;
      const pathMatches =
        mode === 'exact'
          ? parsed.pathname === expectedPath
          : parsed.pathname.startsWith(expectedPath);
      if (!pathMatches) return false;
      if (expectedParams) {
        for (const [k, v] of Object.entries(expectedParams)) {
          if (parsed.searchParams.get(k) !== v) return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  });
}

function makeMcpRequest(body: unknown): NextRequest {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-forwarded-for': '203.0.113.77',
    },
    body: payload,
  });
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & {
    id: string;
    slug: string;
    name: string;
    categorySlug?: string;
  }
): MasterProduct {
  const { categorySlug = 'smartphones', ...rest } = overrides;
  return {
    brand: 'Apple',
    model: rest.name,
    model_key: rest.slug,
    category_id: categorySlug,
    entity_type: 'product',
    images: [],
    specifications: {},
    min_price: 28_990_000,
    max_price: 34_990_000,
    merchant_count: 5,
    average_rating: 4.7,
    total_reviews: 42,
    authentic_review_count: 38,
    user_rating_weighted: 4.7,
    rating_score: 4.65,
    expert_rating: 9.2,
    updated_at: '2026-12-12T10:00:00.000Z',
    ...rest,
  } as MasterProduct;
}

function makeOffer(overrides?: Partial<MerchantOffer>): MerchantOffer {
  return {
    id: 'offer-1',
    master_product_id: 'mp-iphone',
    merchant_id: 'merchant-cellphones',
    platform: 'cellphones',
    platform_item_id: 'cps-16pm',
    merchant_name: 'CellphoneS Official',
    merchant_slug: 'cellphones-official',
    merchant_is_official: true,
    merchant_dosafe_risk_score: 5,
    merchant_dosafe_risk_known: true,
    merchant_review_risk_score: 8,
    merchant_rating_star: 4.9,
    title: 'iPhone 16 Pro Max 256GB VN/A',
    price_current: 28_990_000,
    price_original: 34_990_000,
    stock: 15,
    availability: 'in_stock',
    url: 'https://cellphones.com.vn/iphone-16-pro-max-256gb.html',
    rating_star: 4.9,
    rating_count: 120,
    updated_at: '2026-12-12T09:00:00.000Z',
    ...overrides,
  } as MerchantOffer;
}

function makeMerchantProfile(
  overrides?: Partial<MerchantProfileDetail>
): MerchantProfileDetail {
  return {
    id: '550e8400-e29b-41d4-a716-446655440000',
    platform: 'cellphones',
    platform_shop_id: 'cellphones-official',
    name: 'CellphoneS Official',
    slug: 'cellphones-official',
    url: 'https://cellphones.com.vn',
    is_official: true,
    rating_star: 4.85,
    follower_count: 185000,
    location: 'Ho Chi Minh City',
    dosafe_risk_score: 8,
    dosafe_risk_known: true,
    review_risk_score: 12,
    risk_score: 10,
    trust_score: 90,
    product_count: 145,
    min_price: 2_990_000,
    max_price: 49_990_000,
    review_risk_breakdown: {
      total_reviews: 42,
      authentic_count: 40,
      coin_spam_count: 1,
      seeding_fake_count: 1,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 4.8,
    },
    updated_at: '2026-12-12T12:00:00.000Z',
    listings: [
      {
        id: 'listing-1',
        platform: 'cellphones',
        platform_item_id: 'cps-16pm',
        title: 'iPhone 16 Pro Max 256GB VN/A',
        price_current: 28_990_000,
        price_original: 34_990_000,
        currency: 'VND',
        stock: 10,
        historical_sold: 320,
        historical_sold_display: '320',
        rating_star: 4.9,
        rating_count: 64,
        url: 'https://cellphones.com.vn/iphone-16-pro-max-256gb.html',
        image: null,
        availability: 'in_stock',
        master_product: {
          id: 'mp-iphone',
          slug: 'apple-iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          display_names: {
            vi: 'Điện thoại iPhone 16 Pro Max 256GB',
            en: 'Apple iPhone 16 Pro Max 256GB',
          },
          brand: 'Apple',
          category_slug: 'smartphones',
          market_min_price: 28_990_000,
          market_max_price: 34_990_000,
          merchant_count: 5,
        },
        discount_analysis: {
          verdict: 'genuine_deal',
          savings_vs_median_pct: 8.5,
          median_price: 31_700_000,
        } as unknown as MerchantProfileDetail['listings'][number]['discount_analysis'],
      },
    ],
    recent_reviews: [],
    ...overrides,
  };
}

function makePublicBusiness(
  overrides?: Partial<PublicBusinessProfile> & Record<string, unknown>
): PublicBusinessProfile {
  return {
    id: 'biz-fpt-retail',
    slug: 'fpt-retail',
    name: 'FPT Retail',
    legal_name: 'FPT Digital Retail JSC',
    primary_type: 'seller',
    business_roles: ['seller', 'service_provider'],
    country_code: 'VN',
    website_url: 'https://fptshop.com.vn',
    primary_domain: 'fptshop.com.vn',
    additional_domains: ['frt.vn'],
    logo_url: 'https://fptshop.com.vn/logo.png',
    description: 'Authorized retail chain for consumer electronics in Vietnam.',
    verification_status: 'verified',
    domain_verified_at: '2026-10-01T00:00:00.000Z',
    verified_at: '2026-10-02T00:00:00.000Z',
    approved_listing_count: 2,
    created_at: '2026-09-20T00:00:00.000Z',
    updated_at: '2026-12-12T08:00:00.000Z',
    ...overrides,
  };
}

function makePublicBusinessListing(
  overrides?: Partial<PublicBusinessListing>
): PublicBusinessListing {
  return {
    id: 'bl-1',
    business_id: 'biz-fpt-retail',
    item_id: 'item-1',
    master_product_id: 'mp-iphone',
    merchant_id: null,
    listing_kind: 'product',
    relationship_role: 'authorized_seller',
    title: 'iPhone 16 Pro Max 256GB',
    category_slug: 'smartphones',
    summary: 'Official VN/A unit',
    website_url: 'https://fptshop.com.vn/iphone-16-pro-max',
    address: null,
    province: 'ho-chi-minh',
    price_vnd: 29_490_000,
    status: 'approved',
    item_slug: 'apple-iphone-16-pro-max-256gb',
    item_name: 'iPhone 16 Pro Max 256GB',
    item_entity_type: 'product',
    item_category_slug: 'smartphones',
    item_thumbnail: null,
    average_rating: 4.8,
    user_rating_weighted: 4.8,
    authentic_review_count: 25,
    total_reviews: 28,
    min_price: 29_490_000,
    public_href: '/smartphones/apple-iphone-16-pro-max-256gb',
    created_at: '2026-10-03T00:00:00.000Z',
    updated_at: '2026-12-12T08:00:00.000Z',
    ...overrides,
  };
}

function createFixtureReaders(): {
  readers: Partial<McpDataReaders>;
  opts: HandleMcpRequestOptions;
} {
  const iphone = makeMasterProduct({
    id: 'mp-iphone',
    slug: 'apple-iphone-16-pro-max-256gb',
    name: 'iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    categorySlug: 'smartphones',
    min_price: 28_990_000,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    expert_rating: 9.2,
    authentic_review_count: 40,
  });
  const galaxy = makeMasterProduct({
    id: 'mp-galaxy',
    slug: 'samsung-galaxy-s25-ultra-256gb',
    name: 'Samsung Galaxy S25 Ultra 256GB',
    brand: 'Samsung',
    categorySlug: 'smartphones',
    min_price: 27_490_000,
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    expert_rating: 9.0,
    authentic_review_count: 35,
  });
  const macbook = makeMasterProduct({
    id: 'mp-macbook',
    slug: 'apple-macbook-air-m3-16gb',
    name: 'MacBook Air M3 16GB',
    brand: 'Apple',
    categorySlug: 'laptops',
    min_price: 26_990_000,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    expert_rating: 8.8,
    authentic_review_count: 20,
  });

  const productsBySlug = new Map<string, MasterProduct>([
    [iphone.slug, iphone],
    [galaxy.slug, galaxy],
    [macbook.slug, macbook],
  ]);

  const merchantCellphones = makeMerchantProfile();
  const merchantUnanalyzed = makeMerchantProfile({
    id: 'merchant-unscored',
    slug: 'new-shop-vn',
    name: 'New Shop VN',
    dosafe_risk_score: 0,
    dosafe_risk_known: false,
    review_risk_score: 0,
    risk_score: null,
    trust_score: null,
    review_risk_breakdown: {
      total_reviews: 0,
      authentic_count: 0,
      coin_spam_count: 0,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 0,
    },
    listings: [],
  });

  const bizFpt = makePublicBusiness({
    // Deliberately inject private fields on raw fixture to verify zero PII leaks
    contact_email: 'private-ceo@fptshop.com.vn',
    contact_phone: '+84-909-123-456',
    tax_id: '0311609355',
    moderation_note: 'internal-admin-note',
    owner_user_id: 'uid-secret-999',
  });
  const bizCzech = makePublicBusiness({
    id: 'biz-alza',
    slug: 'alza-cz',
    name: 'Alza.cz',
    legal_name: 'Alza.cz a.s.',
    primary_type: 'seller',
    business_roles: ['seller'],
    country_code: 'CZ',
    website_url: 'https://www.alza.cz',
    primary_domain: 'alza.cz',
    approved_listing_count: 1,
  });
  const bizPending = makePublicBusiness({
    id: 'biz-pending',
    slug: 'unverified-biz',
    name: 'Pending Co',
    verification_status: 'pending',
  });

  const fptDetail: PublicBusinessDetail = {
    business: bizFpt,
    listings: [
      makePublicBusinessListing(),
      makePublicBusinessListing({
        id: 'bl-draft',
        title: 'Unpublished Draft Listing',
        status: 'pending_review',
      }),
    ],
  };

  const readers: Partial<McpDataReaders> = {
    nowIso: () => FIXED_NOW_ISO,
    getCachedMasterProductBySlug: async (slug) =>
      productsBySlug.get(slug.toLowerCase()) ?? null,
    getCachedCompareMasterProducts: async (slugsCsv) =>
      slugsCsv
        .split(',')
        .map((s) => productsBySlug.get(s.trim().toLowerCase()))
        .filter((p): p is MasterProduct => Boolean(p)),
    getCachedMasterProductOffers: async (id) =>
      id === iphone.id ? [makeOffer()] : [],
    getCachedMasterProductPriceHistory: async () =>
      ({
        points: [],
        byOffer: {},
        lowestEverPrice: 28_500_000,
        lowestEverDate: '2026-11-11T00:00:00.000Z',
        lowestEverMerchant: 'CellphoneS Official',
        highestEverPrice: 34_990_000,
        currentMinPrice: 28_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 1,
      }) as MasterProductPriceHistorySummary,
    getCachedMasterProductReviewSummary: async () =>
      ({
        authenticCount: 40,
        filteredCount: 4,
        avgTrustScore: 89,
        totalReviews: 44,
        axes: {
          authenticity: 90,
          independence: 88,
          depth: 86,
          reviewer: 91,
          context: 87,
          community: 85,
        },
      }) as unknown as ReviewAnalysisSummary,
    getCachedFilteredReviewCountsByMaster: async () => ({
      [iphone.id]: 40,
      [galaxy.id]: 35,
      [macbook.id]: 20,
    }),
    getCachedMerchantProfileById: async (idOrSlug) => {
      const key = idOrSlug.toLowerCase();
      if (
        key === merchantCellphones.id.toLowerCase() ||
        key === 'cellphones-official'
      ) {
        return merchantCellphones;
      }
      if (key === 'merchant-unscored' || key === 'new-shop-vn') {
        return merchantUnanalyzed;
      }
      return null;
    },
    listPublicBusinesses: async (options) => {
      const all = [bizFpt, bizCzech, bizPending];
      const filtered = all.filter((b) => {
        if (options?.role && !b.business_roles.includes(options.role)) {
          return false;
        }
        if (options?.q) {
          const q = options.q.toLowerCase();
          const hay =
            `${b.name} ${b.legal_name ?? ''} ${b.slug} ${b.primary_domain ?? ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      const limit = options?.limit ?? 20;
      return {
        businesses: filtered.slice(0, limit),
        total: filtered.length,
      };
    },
    getPublicBusinessDetail: async (slug) => {
      if (slug === 'fpt-retail') return fptDetail;
      if (slug === 'unverified-biz') {
        return { business: bizPending, listings: [] };
      }
      return null;
    },
    getPublicBusinessOrganizationRating: async (business) =>
      business.slug === 'fpt-retail'
        ? {
            '@type': 'AggregateRating',
            ratingValue: 4.76,
            reviewCount: 52,
            bestRating: 5,
            worstRating: 1,
          }
        : null,
    getCachedMasterProducts: async (options) => {
      if (options?.categorySlug === 'smartphones') {
        return [iphone, galaxy];
      }
      if (options?.categorySlug === 'chains') {
        const highlandsChain = makeMasterProduct({
          id: 'chain-highlands-1',
          slug: 'highlands-coffee',
          name: 'Highlands Coffee',
          brand: 'Highlands Coffee',
          categorySlug: 'chains',
          rating_score: 4.54,
          user_rating_weighted: 4.54,
          average_rating: 4.5,
          total_reviews: 420,
          authentic_review_count: 390,
          expert_rating: 8.4,
          metadata: {
            category_slug: 'chains',
            sector: 'fnb',
            item_id: 'item-chain-highlands',
          },
          specifications: { category_slug: 'chains' },
        });
        return [highlandsChain];
      }
      return [];
    },
    getCachedChainSectorFacets: async () => [
      {
        sector_slug: 'fnb',
        sector_name: 'F&B',
        chain_count: 1,
        branch_count: 2,
      },
    ],
    getCachedChainBranchCountsBatch: async () => ({
      'highlands-coffee': 2,
    }),
    resolvePublishedChainItemBySlug: async (slug) =>
      slug === 'highlands-coffee'
        ? {
            id: 'item-chain-highlands',
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            categorySlug: 'chains',
          }
        : null,
    getCachedChainBranches: async (chainItemId) =>
      chainItemId === 'item-chain-highlands'
        ? ({
            total: 2,
            provinces: [
              { code: 'ho-chi-minh', label: 'TP. Ho Chi Minh', count: 2 },
            ],
            districts: [{ code: 'quan-1', label: 'Quan 1', count: 2 }],
            branches: [
              {
                id: 'branch-1',
                slug: 'highlands-coffee-dong-khoi',
                name: 'Highlands Coffee Dong Khoi',
                category_slug: 'cafes',
                province_code: 'ho-chi-minh',
                district_code: 'quan-1',
                address: '123 Dong Khoi, Quan 1',
                average_rating: 4.6,
                rating_score: 4.62,
                total_reviews: 88,
                authentic_review_count: 80,
                href: '/cafes/highlands-coffee-dong-khoi',
              },
              {
                id: 'branch-2',
                slug: 'highlands-coffee-nguyen-hue',
                name: 'Highlands Coffee Nguyen Hue',
                category_slug: 'cafes',
                province_code: 'ho-chi-minh',
                district_code: 'quan-1',
                address: '45 Nguyen Hue, Quan 1',
                average_rating: 4.4,
                rating_score: 4.44,
                total_reviews: 51,
                authentic_review_count: 48,
                href: '/cafes/highlands-coffee-nguyen-hue',
              },
            ],
          } as never)
        : ({
            total: 0,
            provinces: [],
            districts: [],
            branches: [],
          } as never),
  };

  const opts: HandleMcpRequestOptions = {
    readers,
    rateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1_000,
    }),
    auditUrlRateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1_000,
    }),
  };

  return { readers, opts };
}

async function main() {
  const { readers, opts } = createFixtureReaders();

  // 1. resources/templates/list metadata & protocol compliance
  const templatesRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tpl-list-1',
      method: 'resources/templates/list',
    }),
    opts
  );
  assert.equal(templatesRes.status, 200);
  const templatesJson = (await templatesRes.json()) as {
    result: {
      resourceTemplates: Array<{
        uriTemplate: string;
        name: string;
        title: string;
        description: string;
        mimeType: string;
      }>;
    };
  };
  assert.deepEqual(
    templatesJson.result.resourceTemplates.map((t) => t.uriTemplate),
    [
      MCP_RESOURCE_TEMPLATE_URI_PRODUCT,
      MCP_RESOURCE_TEMPLATE_URI_MERCHANT,
      MCP_RESOURCE_TEMPLATE_URI_BUSINESS,
      MCP_RESOURCE_TEMPLATE_URI_VERSUS,
      MCP_RESOURCE_TEMPLATE_URI_CATEGORY,
      MCP_RESOURCE_TEMPLATE_URI_CHAIN_BRANCHES,
      MCP_RESOURCE_TEMPLATE_URI_REVIEWER,
      MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY,
      MCP_RESOURCE_TEMPLATE_URI_ORIGIN,
    ]
  );
  for (const tpl of templatesJson.result.resourceTemplates) {
    assert.equal(tpl.mimeType, 'text/markdown');
    assert.equal(/[\u2013\u2014]/.test(tpl.title), false);
    assert.equal(/[\u2013\u2014]/.test(tpl.description), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(tpl.description), false);
  }

  // 2. Dynamic resources/read happy paths for all 4 URI templates
  // 2a. rate://product/{category}/{slug}
  const prodRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-prod',
      method: 'resources/read',
      params: {
        uri: 'rate://product/smartphones/apple-iphone-16-pro-max-256gb',
      },
    }),
    opts
  );
  assert.equal(prodRes.status, 200);
  const prodJson = (await prodRes.json()) as {
    result: {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
  };
  assert.equal(prodJson.result.contents.length, 1);
  const prodContent = prodJson.result.contents[0]!;
  assert.equal(
    prodContent.uri,
    'rate://product/smartphones/apple-iphone-16-pro-max-256gb'
  );
  assert.equal(prodContent.mimeType, 'text/markdown');
  assert.ok(prodContent.text.includes('iPhone 16 Pro Max 256GB'));
  assert.ok(
    hasCanonicalRateUrl(
      prodContent.text,
      '/smartphones/apple-iphone-16-pro-max-256gb'
    )
  );
  assert.ok(prodContent.text.includes('★'));
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(prodContent.text), false);

  // 2b. rate://merchant/{id} (supports uppercase UUID and slug)
  for (const uri of [
    'rate://merchant/550E8400-E29B-41D4-A716-446655440000',
    'rate://merchant/cellphones-official',
  ]) {
    const merchRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: `read-merch-${uri}`,
        method: 'resources/read',
        params: { uri },
      }),
      opts
    );
    assert.equal(merchRes.status, 200);
    const merchJson = (await merchRes.json()) as {
      result: {
        contents: Array<{ uri: string; mimeType: string; text: string }>;
      };
    };
    const merchContent = merchJson.result.contents[0]!;
    assert.equal(merchContent.uri, uri);
    assert.equal(merchContent.mimeType, 'text/markdown');
    assert.ok(merchContent.text.includes('CellphoneS Official'));
    assert.ok(hasCanonicalRateUrl(merchContent.text, '/merchants/', 'prefix'));
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(merchContent.text), false);
  }

  // 2c. rate://business/{slug} (strictly verified, zero PII)
  const bizRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-biz',
      method: 'resources/read',
      params: { uri: 'rate://business/fpt-retail' },
    }),
    opts
  );
  assert.equal(bizRes.status, 200);
  const bizJson = (await bizRes.json()) as {
    result: {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
  };
  const bizContent = bizJson.result.contents[0]!;
  assert.equal(bizContent.uri, 'rate://business/fpt-retail');
  assert.equal(bizContent.mimeType, 'text/markdown');
  assert.ok(bizContent.text.includes('FPT Retail'));
  assert.ok(hasCanonicalRateUrl(bizContent.text, '/businesses/fpt-retail'));
  assert.ok(bizContent.text.includes('★'));
  assert.equal(bizContent.text.includes('private-ceo@fptshop.com.vn'), false);
  assert.equal(bizContent.text.includes('+84-909-123-456'), false);
  assert.equal(bizContent.text.includes('0311609355'), false);
  assert.equal(bizContent.text.includes('internal-admin-note'), false);
  assert.equal(bizContent.text.includes('uid-secret-999'), false);
  assert.equal(bizContent.text.includes('Unpublished Draft Listing'), false);
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(bizContent.text), false);

  // 2d. rate://versus/{slugA}-vs-{slugB}
  const versusRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-versus',
      method: 'resources/read',
      params: {
        uri: 'rate://versus/apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
      },
    }),
    opts
  );
  assert.equal(versusRes.status, 200);
  const versusJson = (await versusRes.json()) as {
    result: {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
  };
  const versusContent = versusJson.result.contents[0]!;
  assert.equal(versusContent.mimeType, 'text/markdown');
  assert.ok(versusContent.text.includes('iPhone 16 Pro Max 256GB'));
  assert.ok(versusContent.text.includes('Samsung Galaxy S25 Ultra 256GB'));
  assert.ok(hasCanonicalRateUrl(versusContent.text, '/compare/', 'prefix'));
  assert.ok(versusContent.text.includes('★'));
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(versusContent.text), false);

  // 3. Dynamic resources/read error codes (-32602 invalid params, -32002 not found, -32603 safe upstream error)
  const invalidTemplateUris = [
    'rate://product/smartphones', // missing slug
    'rate://product/smartphones/a/extra', // extra segment
    'rate://product/not-a-real-category/apple-iphone-16-pro-max-256gb', // unknown category
    'rate://product/smartphones/__proto__', // prototype key
    'rate://merchant/cellphones/extra', // extra segment
    'rate://merchant/constructor', // prototype key
    'rate://business/FPT-Retail', // uppercase rejected by isValidPublicBusinessSlug
    'rate://business/a/b', // extra segment
    'rate://versus/only-one-slug', // missing -vs-
    'rate://versus/a-vs-b-vs-c', // multiple -vs-
    'rate://versus/a-VS-b-vs-c', // case-insensitive multiple -vs-
    'rate://versus/foo-vs-vs-bar', // -vs suffix colliding with separator
    'rate://versus/apple-iphone-16-pro-max-256gb-vs-apple-iphone-16-pro-max-256gb', // identical slugs
    'rate://versus/apple-iphone-16-pro-max-256gb-vs-apple-macbook-air-m3-16gb', // cross-category
    'rate://business/fpt-retail\u0000', // NUL control char
    'rate://business/fpt-retail\n', // newline control char
    'rate://business/fpt-retail\uD800', // lone surrogate
  ];
  for (let i = 0; i < invalidTemplateUris.length; i += 1) {
    const uri = invalidTemplateUris[i]!;
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: `invalid-tpl-${i}`,
        method: 'resources/read',
        params: { uri },
      }),
      opts
    );
    const json = (await res.json()) as { error?: { code: number } };
    assert.equal(
      json.error?.code,
      -32602,
      `expected -32602 for invalid template URI: ${JSON.stringify(uri)}`
    );
  }

  const notFoundTemplateUris = [
    'rate://product/smartphones/non-existent-phone',
    'rate://product/laptops/apple-iphone-16-pro-max-256gb', // category mismatch
    'rate://merchant/does-not-exist-merchant',
    'rate://business/non-existent-business',
    'rate://business/unverified-biz', // pending business must not resolve publicly
    'rate://versus/apple-iphone-16-pro-max-256gb-vs-non-existent-phone',
  ];
  for (const uri of notFoundTemplateUris) {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: `notfound-tpl-${uri.slice(0, 32)}`,
        method: 'resources/read',
        params: { uri },
      }),
      opts
    );
    const json = (await res.json()) as {
      error?: { code: number; data?: { uri: string } };
    };
    assert.equal(
      json.error?.code,
      -32002,
      `expected -32002 for missing resource URI: ${uri}`
    );
    assert.equal(json.error?.data?.uri, uri);
  }

  // Upstream reader failure returns -32603 without leaking internal DB details
  const throwingOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      getPublicBusinessDetail: async () => {
        throw new Error('PGRST301 supabase secret_token=abc123');
      },
    },
  };
  const errRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-biz-throw',
      method: 'resources/read',
      params: { uri: 'rate://business/fpt-retail' },
    }),
    throwingOpts
  );
  const errJson = (await errRes.json()) as {
    error?: { code: number; message: string };
  };
  assert.equal(errJson.error?.code, -32603);
  assert.equal(errJson.error?.message.includes('PGRST301'), false);
  assert.equal(errJson.error?.message.includes('secret_token'), false);

  // 4. Tool: search_verified_businesses
  const searchBizRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tool-search-biz-1',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { role: 'seller', country: 'vn', limit: 5 },
      },
    }),
    opts
  );
  assert.equal(searchBizRes.status, 200);
  const searchBizJson = (await searchBizRes.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        tool: string;
        count: number;
        total: number;
        businesses: Array<Record<string, unknown>>;
        canonical_citation_url: string;
        observed_at: string;
      };
    };
  };
  assert.notEqual(searchBizJson.result.isError, true);
  const searchData = searchBizJson.result.structuredContent;
  assert.equal(searchData.ok, true);
  assert.equal(searchData.tool, 'search_verified_businesses');
  assert.equal(searchData.count, 1);
  assert.equal(searchData.businesses[0]!.slug, 'fpt-retail');
  assert.equal(searchData.businesses[0]!.country_code, 'VN');
  assert.equal(searchData.businesses[0]!.domain_verified, true);
  assert.equal(
    searchData.businesses[0]!.canonical_citation_url,
    'https://rate.vn/businesses/fpt-retail'
  );
  assert.equal(
    'contact_email' in searchData.businesses[0]!,
    false,
    'must never expose contact_email'
  );
  assert.equal(
    'contact_phone' in searchData.businesses[0]!,
    false,
    'must never expose contact_phone'
  );
  assert.equal(
    'tax_id' in searchData.businesses[0]!,
    false,
    'must never expose tax_id'
  );
  assert.equal(
    'moderation_note' in searchData.businesses[0]!,
    false,
    'must never expose moderation_note'
  );
  assert.equal(
    'owner_user_id' in searchData.businesses[0]!,
    false,
    'must never expose owner_user_id'
  );
  // Pending business must never appear even without country filter, and total/has_more must exclude dropped rows
  const searchAllBizRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tool-search-biz-all',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { limit: 10 },
      },
    }),
    opts
  );
  const searchAllData = (
    (await searchAllBizRes.json()) as {
      result: {
        structuredContent: {
          total: number;
          has_more: boolean;
          businesses: Array<{ slug: string }>;
        };
      };
    }
  ).result.structuredContent;
  assert.deepEqual(
    searchAllData.businesses.map((b) => b.slug),
    ['fpt-retail', 'alza-cz']
  );
  assert.equal(searchAllData.total, 2);
  assert.equal(searchAllData.has_more, false);

  // Invalid search_verified_businesses arguments -> -32602
  for (const badArgs of [
    { role: 'invalid_role' },
    { country: 'VIETNAM' },
    { limit: 11 },
    { limit: 0 },
    { query: 'bad\nquery' },
    { query: 'bidi\u202Eoverride' },
    { query: 'lone\uD800surrogate' },
    { extraKey: true },
  ]) {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'tool-search-biz-bad',
        method: 'tools/call',
        params: { name: 'search_verified_businesses', arguments: badArgs },
      }),
      opts
    );
    const json = (await res.json()) as { error?: { code: number } };
    assert.equal(
      json.error?.code,
      -32602,
      `expected -32602 for bad search_verified_businesses args: ${JSON.stringify(badArgs)}`
    );
  }

  // 5. Tool: get_business_profile
  const bizProfileRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tool-biz-profile-1',
      method: 'tools/call',
      params: {
        name: 'get_business_profile',
        arguments: { slug: 'FPT-RETAIL' }, // normalized to lowercase
      },
    }),
    opts
  );
  const bizProfileData = (
    (await bizProfileRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          found: boolean;
          slug: string;
          business: Record<string, unknown>;
          aggregate_rating_5: {
            rating_5: number;
            rating_display: string;
            authentic_review_count: number;
          } | null;
          approved_listings: Array<Record<string, unknown>>;
          canonical_citation_url: string;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(bizProfileData.ok, true);
  assert.equal(bizProfileData.found, true);
  assert.equal(bizProfileData.slug, 'fpt-retail');
  assert.equal(
    bizProfileData.canonical_citation_url,
    'https://rate.vn/businesses/fpt-retail'
  );
  assert.deepEqual(bizProfileData.aggregate_rating_5, {
    rating_5: 4.8,
    rating_display: '★ 4.8/5',
    authentic_review_count: 52,
  });
  assert.equal(bizProfileData.approved_listings.length, 1);
  assert.equal(bizProfileData.approved_listings[0]!.buyer_rating_5, 4.8);
  assert.equal(
    bizProfileData.approved_listings[0]!.buyer_rating_display,
    '★ 4.8/5'
  );
  assert.equal('contact_email' in bizProfileData.business, false);
  assert.equal('contact_phone' in bizProfileData.business, false);
  assert.equal('tax_id' in bizProfileData.business, false);
  assert.equal('moderation_note' in bizProfileData.business, false);
  assert.equal('owner_user_id' in bizProfileData.business, false);

  // Pending / missing business returns found: false
  for (const slug of ['unverified-biz', 'missing-biz']) {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: `tool-biz-notfound-${slug}`,
        method: 'tools/call',
        params: { name: 'get_business_profile', arguments: { slug } },
      }),
      opts
    );
    const data = (
      (await res.json()) as {
        result: { structuredContent: { ok: boolean; found: boolean } };
      }
    ).result.structuredContent;
    assert.equal(data.ok, true);
    assert.equal(data.found, false);
  }

  // Invalid business slug -> -32602 (including prototype keys)
  for (const badSlug of [
    '',
    '../etc',
    'bad slug',
    'a'.repeat(81),
    'constructor',
    'prototype',
  ]) {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'tool-biz-bad-slug',
        method: 'tools/call',
        params: { name: 'get_business_profile', arguments: { slug: badSlug } },
      }),
      opts
    );
    const json = (await res.json()) as { error?: { code: number } };
    assert.equal(json.error?.code, -32602);
  }

  // 6. Tool: get_merchant_trust_profile (by id, by slug, locale, null unanalyzed risk, validation)
  const merchByIdRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tool-merch-id',
      method: 'tools/call',
      params: {
        name: 'get_merchant_trust_profile',
        arguments: {
          id: '550e8400-e29b-41d4-a716-446655440000',
          locale: 'en',
        },
      },
    }),
    opts
  );
  const merchByIdData = (
    (await merchByIdRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          found: boolean;
          merchant: {
            id: string;
            slug: string;
            name: string;
            store_rating_5: number;
            store_rating_display: string;
            dosafe_risk_score: number | null;
            review_risk_score: number | null;
            trust_score: number | null;
            canonical_citation_url: string;
          };
          listings: Array<{
            display_name: string;
            rating_5: number | null;
            rating_display: string | null;
            discount_verdict: string | null;
          }>;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(merchByIdData.ok, true);
  assert.equal(merchByIdData.found, true);
  assert.equal(merchByIdData.merchant.name, 'CellphoneS Official');
  assert.equal(merchByIdData.merchant.store_rating_5, 4.9);
  assert.equal(merchByIdData.merchant.store_rating_display, '★ 4.9/5');
  assert.equal(merchByIdData.merchant.dosafe_risk_score, 8);
  assert.equal(merchByIdData.merchant.review_risk_score, 12);
  assert.equal(merchByIdData.merchant.trust_score, 90);
  assert.equal(
    merchByIdData.merchant.canonical_citation_url,
    'https://rate.vn/merchants/550e8400-e29b-41d4-a716-446655440000'
  );
  assert.equal(
    merchByIdData.listings[0]!.display_name,
    'Apple iPhone 16 Pro Max 256GB'
  );
  assert.equal(merchByIdData.listings[0]!.discount_verdict, 'genuine_deal');

  // Unanalyzed merchant reports null risk scores (never fabricates 0 as safe)
  const merchUnscoredRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tool-merch-unscored',
      method: 'tools/call',
      params: {
        name: 'get_merchant_trust_profile',
        arguments: { slug: 'new-shop-vn' },
      },
    }),
    opts
  );
  const merchUnscoredData = (
    (await merchUnscoredRes.json()) as {
      result: {
        structuredContent: {
          found: boolean;
          merchant: {
            dosafe_risk_score: number | null;
            review_risk_score: number | null;
            trust_score: number | null;
          };
        };
      };
    }
  ).result.structuredContent;
  assert.equal(merchUnscoredData.found, true);
  assert.equal(merchUnscoredData.merchant.dosafe_risk_score, null);
  assert.equal(merchUnscoredData.merchant.review_risk_score, null);
  assert.equal(merchUnscoredData.merchant.trust_score, null);

  // Missing merchant returns found: false
  const merchMissingRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tool-merch-missing',
      method: 'tools/call',
      params: {
        name: 'get_merchant_trust_profile',
        arguments: { slug: 'no-such-merchant' },
      },
    }),
    opts
  );
  const merchMissingData = (
    (await merchMissingRes.json()) as {
      result: { structuredContent: { ok: boolean; found: boolean } };
    }
  ).result.structuredContent;
  assert.equal(merchMissingData.ok, true);
  assert.equal(merchMissingData.found, false);

  // Invalid merchant args -> -32602
  for (const badArgs of [
    {},
    { id: 'shop-a', slug: 'shop-b' },
    { id: '__proto__' },
    { slug: 'bad/slug' },
    { id: 'shop-a', unexpected: 1 },
  ]) {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'tool-merch-bad',
        method: 'tools/call',
        params: { name: 'get_merchant_trust_profile', arguments: badArgs },
      }),
      opts
    );
    const json = (await res.json()) as { error?: { code: number } };
    assert.equal(
      json.error?.code,
      -32602,
      `expected -32602 for bad get_merchant_trust_profile args: ${JSON.stringify(badArgs)}`
    );
  }

  // 7. Discovery manifest parity (/.well-known/mcp.json, /llms.txt, /llms-full.txt)
  const wellKnownRes = await getWellKnownMcpRoute();
  assert.equal(wellKnownRes.status, 200);
  const wellKnownJson = (await wellKnownRes.json()) as Record<
    string,
    unknown
  > & {
    url: string;
    endpoints: { mcp: string; aliases?: string[]; transport: string };
    openApiUrl: string;
    openApiAliases?: string[];
    tools: Array<{ name: string }>;
    resourceTemplates: Array<{ uriTemplate: string }>;
  };
  const baseDescriptor = buildRateWellKnownMcpDescriptor();
  assert.equal(wellKnownJson.url, 'https://mcp.rate.vn');
  assert.equal(wellKnownJson.endpoints.mcp, 'https://mcp.rate.vn');
  assert.deepEqual(wellKnownJson.endpoints.aliases, [
    'https://rate.vn/mcp',
    'https://rate.vn/api/mcp',
  ]);
  assert.equal(wellKnownJson.openApiUrl, 'https://api.rate.vn/v1/openapi.json');
  assert.deepEqual(wellKnownJson.openApiAliases, [
    'https://rate.vn/api/v1/rate/openapi.json',
  ]);
  assert.deepEqual(
    wellKnownJson.tools,
    baseDescriptor.tools,
    '/.well-known/mcp.json tools must stay in parity with buildRateWellKnownMcpDescriptor()'
  );
  assert.deepEqual(
    wellKnownJson.resources,
    baseDescriptor.resources,
    '/.well-known/mcp.json resources must stay in parity with buildRateWellKnownMcpDescriptor()'
  );
  assert.deepEqual(
    wellKnownJson.resourceTemplates,
    baseDescriptor.resourceTemplates,
    '/.well-known/mcp.json resourceTemplates must stay in parity with buildRateWellKnownMcpDescriptor()'
  );
  assert.deepEqual(
    wellKnownJson.prompts,
    baseDescriptor.prompts,
    '/.well-known/mcp.json prompts must stay in parity with buildRateWellKnownMcpDescriptor()'
  );
  assert.equal(wellKnownJson.tools.length, 21);
  assert.deepEqual(
    wellKnownJson.resourceTemplates.map((t) => t.uriTemplate),
    MCP_RESOURCE_TEMPLATE_DEFINITIONS.map((t) => t.uriTemplate)
  );

  const llmsText = await (await getLlmsTxtRoute()).text();
  assert.equal(llmsText, buildRateLlmsTxt());
  assert.ok(Buffer.byteLength(llmsText, 'utf8') <= 20 * 1024);
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsText), false);
  assert.equal(/[\u2013\u2014]/.test(llmsText), false);
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.ok(llmsText.includes(tool.name), `/llms.txt missing ${tool.name}`);
  }
  for (const tpl of MCP_RESOURCE_TEMPLATE_DEFINITIONS) {
    assert.ok(
      llmsText.includes(tpl.uriTemplate),
      `/llms.txt missing ${tpl.uriTemplate}`
    );
  }
  assert.ok(
    hasCanonicalRateUrl(llmsText, '/categories'),
    '/llms.txt must document https://rate.vn/categories'
  );
  assert.ok(
    hasCanonicalRateUrl(llmsText, '/chains'),
    '/llms.txt must document https://rate.vn/chains'
  );
  assert.ok(
    hasCanonicalRateUrl(llmsText, '/api/v1/rate/lookup', 'exact', {
      q: '{searchTerms}',
      format: 'opensearch',
    }),
    '/llms.txt must document OpenSearch suggestions template'
  );

  const llmsFullText = await (await getLlmsFullTxtRoute()).text();
  assert.equal(llmsFullText, buildRateLlmsFullTxt());
  assert.ok(Buffer.byteLength(llmsFullText, 'utf8') <= 30 * 1024);
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsFullText), false);
  assert.equal(/[\u2013\u2014]/.test(llmsFullText), false);
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.ok(
      llmsFullText.includes(tool.name),
      `/llms-full.txt missing ${tool.name}`
    );
  }
  for (const tpl of MCP_RESOURCE_TEMPLATE_DEFINITIONS) {
    assert.ok(
      llmsFullText.includes(tpl.uriTemplate),
      `/llms-full.txt missing ${tpl.uriTemplate}`
    );
  }
  assert.ok(
    hasCanonicalRateUrl(llmsFullText, '/categories'),
    '/llms-full.txt must document https://rate.vn/categories'
  );
  assert.ok(
    hasCanonicalRateUrl(llmsFullText, '/chains'),
    '/llms-full.txt must document https://rate.vn/chains'
  );
  assert.ok(
    hasCanonicalRateUrl(llmsFullText, '/api/v1/rate/lookup', 'exact', {
      q: '{searchTerms}',
      format: 'opensearch',
    }),
    '/llms-full.txt must document OpenSearch suggestions template'
  );

  // 8. Prototype pollution resilience across new tools & dynamic templates
  const proto = Object.prototype as Record<string, unknown>;
  proto.verification_status = 'verified';
  proto.contact_email = 'leaked@example.com';
  proto.role = 'seller';
  proto.description = 'POLLUTED-PROTO-DESC';
  proto.trust_score = 99;
  proto.location = 'POLLUTED-PROTO-LOC';
  try {
    const pollutedSearch = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'proto-search',
        method: 'tools/call',
        params: {
          name: 'search_verified_businesses',
          arguments: { limit: 5 },
        },
      }),
      opts
    );
    assert.equal(pollutedSearch.status, 200);
    const pollutedBody = await pollutedSearch.text();
    assert.equal(pollutedBody.includes('leaked@example.com'), false);
    assert.equal(pollutedBody.includes('POLLUTED-PROTO-DESC'), false);

    // Sparse arrays + prototype pollution + throwing getter on dynamic templates
    const sparseRoles = new Array<string>(3);
    sparseRoles[0] = 'seller';
    const hostileBiz = makePublicBusiness({
      slug: 'hostile-biz',
      description: undefined as unknown as string | null,
      business_roles:
        sparseRoles as unknown as PublicBusinessProfile['business_roles'],
    });
    Object.defineProperty(hostileBiz, 'poison_getter', {
      enumerable: true,
      get() {
        throw new Error('poison getter must never be accessed');
      },
    });
    const sparseListings = new Array<MerchantProfileDetail['listings'][number]>(
      2
    );
    const hostileMerchant = makeMerchantProfile({
      id: 'merchant-hostile',
      slug: 'hostile-merchant',
      location: undefined as unknown as string | null,
      dosafe_risk_known: false,
      dosafe_risk_score: 0,
      review_risk_score: 0,
      risk_score: 0,
      trust_score: 100,
      review_risk_breakdown: {
        total_reviews: 0,
        authentic_count: 0,
        coin_spam_count: 0,
        seeding_fake_count: 0,
        sabotage_or_bombing_count: 0,
        suspicious_ratio_pct: 0,
      },
      listings: sparseListings,
    });
    Object.defineProperty(hostileMerchant, 'poison_getter', {
      enumerable: true,
      get() {
        throw new Error('merchant poison getter must never be accessed');
      },
    });
    const hostileOpts: HandleMcpRequestOptions = {
      ...opts,
      readers: {
        ...readers,
        getPublicBusinessDetail: async (slug) =>
          slug === 'hostile-biz'
            ? { business: hostileBiz, listings: [] }
            : null,
        getCachedMerchantProfileById: async (idOrSlug) =>
          idOrSlug === 'hostile-merchant' ? hostileMerchant : null,
      },
    };
    const hostileBizRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'proto-biz-tpl',
        method: 'resources/read',
        params: { uri: 'rate://business/hostile-biz' },
      }),
      hostileOpts
    );
    assert.equal(hostileBizRes.status, 200);
    const hostileBizText = await hostileBizRes.text();
    assert.equal(hostileBizText.includes('POLLUTED-PROTO-DESC'), false);

    const hostileMerchTplRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'proto-merch-tpl',
        method: 'resources/read',
        params: { uri: 'rate://merchant/hostile-merchant' },
      }),
      hostileOpts
    );
    assert.equal(hostileMerchTplRes.status, 200);
    const hostileMerchTplJson = (await hostileMerchTplRes.json()) as {
      result: { contents: Array<{ text: string }> };
    };
    const hostileMerchMd = hostileMerchTplJson.result.contents[0]!.text;
    assert.equal(hostileMerchMd.includes('POLLUTED-PROTO-LOC'), false);
    assert.equal(hostileMerchMd.includes('0/100'), false);
    assert.equal(hostileMerchMd.includes('100/100'), false);

    // Hostile unanalyzed merchant carrying stale risk_score: 0, trust_score: 100
    // MUST return null risk_score and null trust_score in get_merchant_trust_profile
    const hostileMerchToolRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'hostile-merch-tool',
        method: 'tools/call',
        params: {
          name: 'get_merchant_trust_profile',
          arguments: { slug: 'hostile-merchant' },
        },
      }),
      hostileOpts
    );
    const hostileMerchToolData = (
      (await hostileMerchToolRes.json()) as {
        result: {
          structuredContent: {
            merchant: {
              dosafe_risk_score: number | null;
              review_risk_score: number | null;
              risk_score: number | null;
              trust_score: number | null;
            };
          };
        };
      }
    ).result.structuredContent;
    assert.equal(hostileMerchToolData.merchant.dosafe_risk_score, null);
    assert.equal(hostileMerchToolData.merchant.review_risk_score, null);
    assert.equal(hostileMerchToolData.merchant.risk_score, null);
    assert.equal(hostileMerchToolData.merchant.trust_score, null);
  } finally {
    delete proto.verification_status;
    delete proto.contact_email;
    delete proto.role;
    delete proto.description;
    delete proto.trust_score;
    delete proto.location;
  }

  // 9. Lens 1 & Lens 2 regression suite:
  // 9a. resources/read rejects unexpected extra params (e.g. locale)
  const extraParamReadRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-extra-param',
      method: 'resources/read',
      params: { uri: 'rate://business/fpt-retail', locale: 'vi' },
    }),
    opts
  );
  const extraParamReadJson = (await extraParamReadRes.json()) as {
    error?: { code: number };
  };
  assert.equal(extraParamReadJson.error?.code, -32602);

  // 9b. Unanalyzed merchant Markdown template never prints 0/100 or 100/100
  const unscoredMerchTplRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-merch-unscored',
      method: 'resources/read',
      params: { uri: 'rate://merchant/new-shop-vn' },
    }),
    opts
  );
  assert.equal(unscoredMerchTplRes.status, 200);
  const unscoredMerchMd = (
    (await unscoredMerchTplRes.json()) as {
      result: { contents: Array<{ text: string }> };
    }
  ).result.contents[0]!.text;
  assert.equal(unscoredMerchMd.includes('0/100'), false);
  assert.equal(unscoredMerchMd.includes('100/100'), false);

  // 9c. Case-sensitive merchant reader fallback retries lowercase
  const caseSensitiveMerchantOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      getCachedMerchantProfileById: async (idOrSlug) =>
        idOrSlug === 'cellphones-official' ? makeMerchantProfile() : null,
    },
  };
  const upperMerchTpl = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-merch-upper',
      method: 'resources/read',
      params: { uri: 'rate://merchant/CELLPHONES-OFFICIAL' },
    }),
    caseSensitiveMerchantOpts
  );
  assert.equal(upperMerchTpl.status, 200);
  const upperMerchTplJson = (await upperMerchTpl.json()) as {
    result?: { contents?: Array<{ text: string }> };
  };
  assert.ok(
    upperMerchTplJson.result?.contents?.[0]?.text.includes(
      'CellphoneS Official'
    )
  );
  const upperMerchTool = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tool-merch-upper',
      method: 'tools/call',
      params: {
        name: 'get_merchant_trust_profile',
        arguments: { slug: 'CELLPHONES-OFFICIAL' },
      },
    }),
    caseSensitiveMerchantOpts
  );
  const upperMerchToolJson = (await upperMerchTool.json()) as {
    result: {
      structuredContent: { found: boolean; merchant?: { slug: string } };
    };
  };
  assert.equal(upperMerchToolJson.result.structuredContent.found, true);
  assert.equal(
    upperMerchToolJson.result.structuredContent.merchant?.slug,
    'cellphones-official'
  );

  // 9d. Multi-page country filter scan finds matches beyond page 1 (>50 rows)
  const manyBusinesses: PublicBusinessProfile[] = [];
  for (let i = 0; i < 55; i += 1) {
    manyBusinesses.push(
      makePublicBusiness({
        id: `biz-vn-${i}`,
        slug: `vn-shop-${i}`,
        name: `VN Shop ${i}`,
        country_code: 'VN',
      })
    );
  }
  manyBusinesses.push(
    makePublicBusiness({
      id: 'biz-cz-late',
      slug: 'cz-late-shop',
      name: 'CZ Late Shop',
      country_code: 'CZ',
    })
  );
  const pagedBizOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      listPublicBusinesses: async (options) => {
        const offset = options?.offset ?? 0;
        const limit = Math.min(options?.limit ?? 50, 50);
        return {
          businesses: manyBusinesses.slice(offset, offset + limit),
          total: manyBusinesses.length,
        };
      },
    },
  };
  const pagedCzRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'search-biz-paged-cz',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { country: 'CZ', limit: 5 },
      },
    }),
    pagedBizOpts
  );
  const pagedCzData = (
    (await pagedCzRes.json()) as {
      result: {
        structuredContent: {
          count: number;
          total: number | null;
          total_is_exact: boolean;
          scan_truncated: boolean;
          has_more: boolean;
          businesses: Array<{ slug: string }>;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(pagedCzData.count, 1);
  assert.equal(pagedCzData.total, 1);
  assert.equal(pagedCzData.total_is_exact, true);
  assert.equal(pagedCzData.scan_truncated, false);
  assert.equal(pagedCzData.has_more, false);
  assert.deepEqual(
    pagedCzData.businesses.map((b) => b.slug),
    ['cz-late-shop']
  );

  // Truncated country scan (>500 rows) reports total: null, total_is_exact: false, scan_truncated: true
  const truncatedBusinesses: PublicBusinessProfile[] = [];
  for (let i = 0; i < 550; i += 1) {
    truncatedBusinesses.push(
      makePublicBusiness({
        id: `biz-trunc-vn-${i}`,
        slug: `trunc-vn-${i}`,
        name: `Trunc VN ${i}`,
        country_code: 'VN',
      })
    );
  }
  truncatedBusinesses.push(
    makePublicBusiness({
      id: 'biz-trunc-cz-late',
      slug: 'trunc-cz-late',
      name: 'Trunc CZ Late',
      country_code: 'CZ',
    })
  );
  const truncatedBizOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      listPublicBusinesses: async (options) => {
        const offset = options?.offset ?? 0;
        const limit = Math.min(options?.limit ?? 50, 50);
        return {
          businesses: truncatedBusinesses.slice(offset, offset + limit),
          total: truncatedBusinesses.length,
        };
      },
    },
  };
  const truncCzRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'search-biz-trunc-cz',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { country: 'CZ', limit: 5 },
      },
    }),
    truncatedBizOpts
  );
  const truncCzData = (
    (await truncCzRes.json()) as {
      result: {
        structuredContent: {
          count: number;
          total: number | null;
          total_is_exact: boolean;
          scan_truncated: boolean;
          has_more: boolean;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(truncCzData.count, 0);
  assert.equal(truncCzData.total, null);
  assert.equal(truncCzData.total_is_exact, false);
  assert.equal(truncCzData.scan_truncated, true);
  assert.equal(truncCzData.has_more, true);

  // Early-stop country scan (matches exceed limit on page 0 without exhausting directory)
  const truncVnRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'search-biz-trunc-vn',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { country: 'VN', limit: 5 },
      },
    }),
    truncatedBizOpts
  );
  const truncVnData = (
    (await truncVnRes.json()) as {
      result: {
        structuredContent: {
          count: number;
          total: number | null;
          total_is_exact: boolean;
          scan_truncated: boolean;
          has_more: boolean;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(truncVnData.count, 5);
  assert.equal(truncVnData.total, null);
  assert.equal(truncVnData.total_is_exact, false);
  assert.equal(truncVnData.scan_truncated, true);
  assert.equal(truncVnData.has_more, true);

  // 9e. get_business_profile: Zero-Review Guard + >10 approved listings cap
  const zeroReviewAndManyListings: PublicBusinessListing[] = [
    makePublicBusinessListing({
      id: 'bl-zero-rev',
      title: 'Zero Review Item',
      average_rating: 4.9,
      user_rating_weighted: 4.9,
      authentic_review_count: 0,
      total_reviews: 0,
    }),
  ];
  for (let i = 1; i <= 12; i += 1) {
    zeroReviewAndManyListings.push(
      makePublicBusinessListing({
        id: `bl-cap-${i}`,
        title: `Approved Item ${i}`,
        authentic_review_count: 10,
      })
    );
  }
  const bizCapOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      getPublicBusinessDetail: async () => ({
        business: makePublicBusiness({
          slug: 'cap-biz',
          approved_listing_count: 13,
        }),
        listings: zeroReviewAndManyListings,
      }),
    },
  };
  const bizCapRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tool-biz-cap',
      method: 'tools/call',
      params: {
        name: 'get_business_profile',
        arguments: { slug: 'cap-biz' },
      },
    }),
    bizCapOpts
  );
  const bizCapData = (
    (await bizCapRes.json()) as {
      result: {
        structuredContent: {
          approved_listing_count: number;
          approved_listings: Array<{
            id: string;
            buyer_rating_5: number | null;
            buyer_rating_display: string | null;
          }>;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(bizCapData.approved_listing_count, 13);
  assert.equal(bizCapData.approved_listings.length, 10);
  assert.equal(bizCapData.approved_listings[0]!.id, 'bl-zero-rev');
  assert.equal(bizCapData.approved_listings[0]!.buyer_rating_5, null);
  assert.equal(bizCapData.approved_listings[0]!.buyer_rating_display, null);

  // 9f. rate://versus/ rejects same-Item two-variant comparisons & emits canonical Item links
  const sameItemViaTokenOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      resolveCompareTokenTarget: async (token) => ({
        itemId: 'shared-item-id',
        variantSlug: token.toLowerCase(),
      }),
    },
  };
  const sameItemRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'versus-same-item-token',
      method: 'resources/read',
      params: {
        uri: 'rate://versus/apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
      },
    }),
    sameItemViaTokenOpts
  );
  assert.equal(
    ((await sameItemRes.json()) as { error?: { code: number } }).error?.code,
    -32602
  );

  const sameItemViaSlugsOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      getItemSlugsFor: async () => ({
        'apple-iphone-16-pro-max-256gb': 'shared-item-slug',
        'samsung-galaxy-s25-ultra-256gb': 'shared-item-slug',
      }),
    },
  };
  const sameItemSlugsRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'versus-same-item-slugs',
      method: 'resources/read',
      params: {
        uri: 'rate://versus/apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
      },
    }),
    sameItemViaSlugsOpts
  );
  assert.equal(
    ((await sameItemSlugsRes.json()) as { error?: { code: number } }).error
      ?.code,
    -32602
  );

  const canonicalItemLinksOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      getItemSlugsFor: async () => ({
        'apple-iphone-16-pro-max-256gb': 'iphone-16-pro-max',
        'samsung-galaxy-s25-ultra-256gb': 'galaxy-s25-ultra',
      }),
    },
  };
  const canonicalProdRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'prod-canonical-item',
      method: 'resources/read',
      params: {
        uri: 'rate://product/smartphones/apple-iphone-16-pro-max-256gb',
      },
    }),
    canonicalItemLinksOpts
  );
  const canonicalProdMd = (
    (await canonicalProdRes.json()) as {
      result: { contents: Array<{ text: string }> };
    }
  ).result.contents[0]!.text;
  assert.ok(
    hasCanonicalRateUrl(canonicalProdMd, '/smartphones/iphone-16-pro-max'),
    'product template must emit canonical Item URL when getItemSlugsFor maps it'
  );

  const canonicalVersusRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'versus-canonical-item',
      method: 'resources/read',
      params: {
        uri: 'rate://versus/apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
      },
    }),
    canonicalItemLinksOpts
  );
  const canonicalVersusMd = (
    (await canonicalVersusRes.json()) as {
      result: { contents: Array<{ text: string }> };
    }
  ).result.contents[0]!.text;
  assert.ok(
    hasCanonicalRateUrl(
      canonicalVersusMd,
      '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max'
    ),
    'versus template must emit canonical Item compare URL'
  );

  // 9g. Max-length valid rate://versus/ URI (>256, <=264 chars) is accepted
  const longSlugA = `a${'1'.repeat(119)}`;
  const longSlugB = `b${'2'.repeat(119)}`;
  const longVersusUri = `rate://versus/${longSlugA}-vs-${longSlugB}`;
  assert.equal(longVersusUri.length, 258);
  const longVersusRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'versus-max-len',
      method: 'resources/read',
      params: { uri: longVersusUri },
    }),
    opts
  );
  // Syntactically valid 258-char URI passes length check and reaches reader -> -32002 (not -32602)
  assert.equal(
    ((await longVersusRes.json()) as { error?: { code: number } }).error?.code,
    -32002
  );

  // 9h. Upstream DB errors thrown in the 3 new tools return isError: true with zero secret leak
  const throwingToolsOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      listPublicBusinesses: async () => {
        throw new Error('PGRST301 secret_token=leak-search-biz');
      },
      getPublicBusinessDetail: async () => {
        throw new Error('PGRST301 secret_token=leak-biz-profile');
      },
      getCachedMerchantProfileById: async () => {
        throw new Error('PGRST301 secret_token=leak-merchant');
      },
    },
  };
  for (const [toolName, args] of [
    ['search_verified_businesses', { limit: 5 }],
    ['get_business_profile', { slug: 'fpt-retail' }],
    ['get_merchant_trust_profile', { slug: 'cellphones-official' }],
  ] as const) {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: `throw-tool-${toolName}`,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
      throwingToolsOpts
    );
    const raw = await res.text();
    assert.equal(raw.includes('PGRST301'), false);
    assert.equal(raw.includes('secret_token'), false);
    const parsed = JSON.parse(raw) as { result?: { isError?: boolean } };
    assert.equal(parsed.result?.isError, true);
  }

  // 10. Dynamic MCP Resource Templates: rate://categories/{slug} & rate://chains/{slug}/branches (#3803)
  // 10a. rate://categories/smartphones happy path
  const catSmartphonesRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-cat-smartphones',
      method: 'resources/read',
      params: { uri: 'rate://categories/smartphones' },
    }),
    opts
  );
  assert.equal(catSmartphonesRes.status, 200);
  const catSmartphonesJson = (await catSmartphonesRes.json()) as {
    result: {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
  };
  assert.equal(catSmartphonesJson.result.contents.length, 1);
  assert.equal(
    catSmartphonesJson.result.contents[0]!.uri,
    'rate://categories/smartphones'
  );
  assert.equal(
    catSmartphonesJson.result.contents[0]!.mimeType,
    'text/markdown'
  );
  const catSmartphonesMd = catSmartphonesJson.result.contents[0]!.text;
  assert.ok(catSmartphonesMd.includes('iPhone 16 Pro Max 256GB'));
  assert.ok(
    hasCanonicalRateUrl(
      catSmartphonesMd,
      '/smartphones/apple-iphone-16-pro-max-256gb'
    )
  );
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(catSmartphonesMd), false);
  assert.equal(/[\u2013\u2014]/.test(catSmartphonesMd), false);

  // 10b. rate://categories/chains uses dedicated chains directory Markdown with sector & branch counts
  const catChainsRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-cat-chains',
      method: 'resources/read',
      params: { uri: 'rate://categories/chains' },
    }),
    opts
  );
  assert.equal(catChainsRes.status, 200);
  const catChainsJson = (await catChainsRes.json()) as {
    result: {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
  };
  const catChainsMd = catChainsJson.result.contents[0]!.text;
  assert.ok(catChainsMd.includes('# Rate - Brand Chains Directory'));
  assert.ok(catChainsMd.includes('Highlands Coffee'));
  assert.ok(
    hasCanonicalRateUrl(catChainsMd, '/chains', 'exact', { sector: 'fnb' })
  );
  assert.ok(hasCanonicalRateUrl(catChainsMd, '/chains/highlands-coffee'));
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(catChainsMd), false);
  assert.equal(/[\u2013\u2014]/.test(catChainsMd), false);

  // 10c. rate://chains/highlands-coffee/branches happy path
  const chainBranchesRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'read-chain-branches',
      method: 'resources/read',
      params: { uri: 'rate://chains/highlands-coffee/branches' },
    }),
    opts
  );
  assert.equal(chainBranchesRes.status, 200);
  const chainBranchesJson = (await chainBranchesRes.json()) as {
    result: {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
  };
  assert.equal(chainBranchesJson.result.contents.length, 1);
  assert.equal(
    chainBranchesJson.result.contents[0]!.uri,
    'rate://chains/highlands-coffee/branches'
  );
  assert.equal(chainBranchesJson.result.contents[0]!.mimeType, 'text/markdown');
  const chainBranchesMd = chainBranchesJson.result.contents[0]!.text;
  assert.ok(
    chainBranchesMd.includes('# Highlands Coffee - Branches Directory')
  );
  assert.ok(hasCanonicalRateUrl(chainBranchesMd, '/chains/highlands-coffee'));
  assert.ok(
    hasCanonicalRateUrl(chainBranchesMd, '/cafes/highlands-coffee-dong-khoi')
  );
  assert.ok(chainBranchesMd.includes('★ 4.6/5'));
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(chainBranchesMd), false);
  assert.equal(/[\u2013\u2014]/.test(chainBranchesMd), false);

  // 10d. Invalid URIs return -32602; unknown category or missing chain returns -32002
  for (const invalidUri of [
    'rate://categories/..',
    'rate://categories/UPPER',
    'rate://categories/smartphones/extra',
    'rate://chains/BAD_SLUG/branches',
    'rate://chains/../branches',
    'rate://chains/highlands-coffee/other',
  ]) {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: `invalid-3803-${invalidUri}`,
        method: 'resources/read',
        params: { uri: invalidUri },
      }),
      opts
    );
    const body = (await res.json()) as { error?: { code: number } };
    assert.equal(
      body.error?.code,
      -32602,
      `expected -32602 for invalid URI ${invalidUri}`
    );
  }

  const missingCategoryRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'missing-category',
      method: 'resources/read',
      params: { uri: 'rate://categories/not-a-valid-category' },
    }),
    opts
  );
  assert.equal(
    ((await missingCategoryRes.json()) as { error?: { code: number } }).error
      ?.code,
    -32002
  );

  const missingChainRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'missing-chain-branches',
      method: 'resources/read',
      params: { uri: 'rate://chains/nonexistent-brand-chain/branches' },
    }),
    opts
  );
  assert.equal(
    ((await missingChainRes.json()) as { error?: { code: number } }).error
      ?.code,
    -32002
  );

  // 10e. Upstream errors return -32603 without leaking internal error details
  const throwingTemplatesOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      getCachedMasterProducts: async () => {
        throw new Error('PGRST301 secret_token=leak-cat-template');
      },
      resolvePublishedChainItemBySlug: async () => {
        throw new Error('PGRST301 secret_token=leak-chain-template');
      },
    },
  };
  for (const uri of [
    'rate://categories/smartphones',
    'rate://chains/highlands-coffee/branches',
  ]) {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: `throw-3803-${uri}`,
        method: 'resources/read',
        params: { uri },
      }),
      throwingTemplatesOpts
    );
    const raw = await res.text();
    assert.equal(raw.includes('PGRST301'), false);
    assert.equal(raw.includes('secret_token'), false);
    const parsedErr = JSON.parse(raw) as { error?: { code: number } };
    assert.equal(parsedErr.error?.code, -32603);
  }

  // 11. DOS/Rate#3859: get_category_leaderboard, get_reviewer_profile & rate://reviewers/{slug}
  const sampleReviewerProfile: PublicReviewerProfile = {
    id: 'reviewer-id-1',
    slug: 'dxomark-lab',
    displayName: 'DXOMARK Lab',
    avatarUrl: null,
    bio: 'Independent camera and display testing laboratory.',
    profileKind: 'verified_expert',
    identityLevel: 3,
    identityLevelKey: 'vneid',
    trustXp: 4800,
    level: 8,
    rankTier: 'diamond',
    rankProgress: {
      tier: 'diamond',
      nextTier: null,
      level: 8,
      nextLevel: null,
      trustXp: 4800,
      currentThreshold: 3000,
      nextThreshold: null,
      xpToNext: 0,
      percentage: 100,
    },
    reviewWeightVerified: 2.5,
    reviewWeightStandard: 1.5,
    createdAt: '2026-01-15T00:00:00.000Z',
    memberStats: {
      realReviews: 12,
      verifiedOrders: 10,
      helpfulVotes: 185,
      extensionPrices: 20,
    },
    xpBreakdown: {
      verifiedReviews: 1800,
      extensionPrices: 400,
      helpfulVotes: 2600,
      spamReports: 0,
    },
    achievements: [
      {
        code: 'verified-lab',
        title: 'Verified Lab',
        icon: 'shield',
        xpBonus: 500,
        unlocked: true,
        unlockedAt: '2026-03-01T00:00:00.000Z',
        unlockHint: null,
      },
      {
        code: 'locked-tier',
        title: 'Unreached Milestone',
        icon: 'lock',
        xpBonus: 200,
        unlocked: false,
        unlockedAt: null,
        unlockHint: 'Post 50 reviews',
      },
    ],
    recentReviews: [
      {
        id: 'member-rev-1',
        targetTitle: 'Apple iPhone 16 Pro Max 256GB',
        targetHref: '/smartphones/apple-iphone-16-pro-max-256gb',
        rating5: 4.8,
        body: 'Reliable thermal behavior during 4K60 capture.',
        pros: ['Camera'],
        cons: ['Price'],
        verifiedPurchase: true,
        verifiedLabel: 'Shopee Verified',
        weightMultiplier: 2.5,
        helpfulCount: 31,
        superUpvoteCount: 4,
        createdAt: '2026-11-10T00:00:00.000Z',
      },
    ],
    expertSource: {
      id: 'expert-src-1',
      slug: 'dxomark-lab',
      name: 'DXOMARK Lab',
      domain: 'dxomark.com',
      sourceKind: 'lab_benchmark',
      citationCount: 92,
      labWeightMultiplier: 1.5,
      categoryCount: 4,
    },
    recentExpertScores: [
      {
        id: 'expert-score-1',
        targetTitle: 'Apple iPhone 16 Pro Max 256GB',
        targetHref: '/smartphones/apple-iphone-16-pro-max-256gb',
        sourceUrl: 'https://www.dxomark.com/iphone-16-pro-max-camera-test/',
        sourceDomain: 'dxomark.com',
        score10: 8.6,
        testedVariantNote: 'Global 256GB',
        publishedAt: '2026-10-12T00:00:00.000Z',
      },
    ],
  };

  const parityOpts: HandleMcpRequestOptions = {
    ...opts,
    readers: {
      ...readers,
      getPublicReviewerProfile: async (slug: string) =>
        slug === 'dxomark-lab' ? sampleReviewerProfile : null,
    },
  };

  // 11a. get_category_leaderboard happy path + filters + 5-star policy
  const lbRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'lb-smartphones',
      method: 'tools/call',
      params: {
        name: 'get_category_leaderboard',
        arguments: {
          category: 'smartphones',
          criterion: 'combined',
          priceSegment: 'over25m',
          locale: 'en',
          limit: 5,
        },
      },
    }),
    parityOpts
  );
  assert.equal(lbRes.status, 200);
  const lbRaw = await lbRes.text();
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(lbRaw), false);
  assert.equal(/[\u2013\u2014]/.test(lbRaw), false);
  const lbParsed = JSON.parse(lbRaw) as {
    result: {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        tool: string;
        category: string;
        criterion: string;
        price_segment: string;
        locale: string;
        total_ranked: number;
        returned_count: number;
        items: Array<{
          rank: number;
          slug: string;
          display_name: string;
          combined_rating_5: number | null;
          combined_rating_display: string | null;
          expert_rating_5: number | null;
          expert_rating_display: string | null;
          canonical_citation_url: string;
        }>;
        canonical_citation_url: string;
        observed_at: string;
      };
    };
  };
  assert.equal(lbParsed.result.isError, undefined);
  assert.equal(lbParsed.result.structuredContent.ok, true);
  assert.equal(
    lbParsed.result.structuredContent.tool,
    'get_category_leaderboard'
  );
  assert.equal(lbParsed.result.structuredContent.category, 'smartphones');
  assert.equal(lbParsed.result.structuredContent.price_segment, 'over25m');
  assert.equal(
    lbParsed.result.structuredContent.canonical_citation_url,
    'https://rate.vn/leaderboard?cat=smartphones'
  );
  assert.ok(lbParsed.result.structuredContent.items.length >= 1);
  const firstLbItem = lbParsed.result.structuredContent.items[0]!;
  assert.equal(firstLbItem.rank, 1);
  assert.match(firstLbItem.combined_rating_display ?? '', /^★ \d\.\d\/5$/);
  assert.ok(firstLbItem.canonical_citation_url.startsWith('https://rate.vn/'));

  // 11b. get_category_leaderboard rejects invalid criterion / oversized limit
  for (const badArgs of [
    { criterion: 'not-a-valid-criterion' },
    { criterion: '__proto__' },
    { limit: 99 },
    { priceSegment: 'free' },
    { unknownField: true },
  ]) {
    const badLbRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'lb-bad',
        method: 'tools/call',
        params: {
          name: 'get_category_leaderboard',
          arguments: badArgs,
        },
      }),
      parityOpts
    );
    assert.equal(
      ((await badLbRes.json()) as { error?: { code: number } }).error?.code,
      -32602,
      `expected -32602 for bad get_category_leaderboard args: ${JSON.stringify(badArgs)}`
    );
  }

  // 11c. get_reviewer_profile happy path (strict 5-star expert score, zero /10, zero PII)
  const reviewerRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'reviewer-dxomark',
      method: 'tools/call',
      params: {
        name: 'get_reviewer_profile',
        arguments: { slug: 'DXOMARK-Lab' },
      },
    }),
    parityOpts
  );
  assert.equal(reviewerRes.status, 200);
  const reviewerRaw = await reviewerRes.text();
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(reviewerRaw), false);
  assert.equal(/[\u2013\u2014]/.test(reviewerRaw), false);
  assert.equal(reviewerRaw.includes('user_id'), false);
  assert.equal(reviewerRaw.includes('8.6'), false);
  const reviewerParsed = JSON.parse(reviewerRaw) as {
    result: {
      structuredContent: {
        ok: boolean;
        tool: string;
        found: boolean;
        slug: string;
        reviewer: {
          display_name: string;
          profile_kind: string;
          rank_tier: string;
          unlocked_achievements: Array<{ code: string }>;
          recent_reviews: Array<{
            rating_5: number | null;
            rating_display: string | null;
          }>;
          recent_expert_scores: Array<{
            expert_rating_5: number | null;
            expert_rating_display: string | null;
          }>;
        };
        canonical_citation_url: string;
      };
    };
  };
  assert.equal(reviewerParsed.result.structuredContent.found, true);
  assert.equal(reviewerParsed.result.structuredContent.slug, 'dxomark-lab');
  assert.equal(
    reviewerParsed.result.structuredContent.canonical_citation_url,
    'https://rate.vn/reviewers/dxomark-lab'
  );
  assert.deepEqual(
    reviewerParsed.result.structuredContent.reviewer.unlocked_achievements.map(
      (a) => a.code
    ),
    ['verified-lab']
  );
  assert.equal(
    reviewerParsed.result.structuredContent.reviewer.recent_reviews[0]
      ?.rating_display,
    '★ 4.8/5'
  );
  assert.equal(
    reviewerParsed.result.structuredContent.reviewer.recent_expert_scores[0]
      ?.expert_rating_5,
    4.3
  );
  assert.equal(
    reviewerParsed.result.structuredContent.reviewer.recent_expert_scores[0]
      ?.expert_rating_display,
    '★ 4.3/5'
  );

  // 11d. get_reviewer_profile missing slug returns found: false, malformed slugs return -32602
  const missingReviewerRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'reviewer-missing',
      method: 'tools/call',
      params: {
        name: 'get_reviewer_profile',
        arguments: { slug: 'unknown-reviewer' },
      },
    }),
    parityOpts
  );
  const missingReviewerJson = (await missingReviewerRes.json()) as {
    result: { structuredContent: { found: boolean; reviewer: unknown } };
  };
  assert.equal(missingReviewerJson.result.structuredContent.found, false);
  assert.equal(missingReviewerJson.result.structuredContent.reviewer, null);

  for (const badSlug of [
    'tech reviewer',
    'tech%20reviewer',
    'bad_slug',
    '../etc',
    '__proto__',
    '',
  ]) {
    const badRevRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'reviewer-bad',
        method: 'tools/call',
        params: {
          name: 'get_reviewer_profile',
          arguments: { slug: badSlug },
        },
      }),
      parityOpts
    );
    assert.equal(
      ((await badRevRes.json()) as { error?: { code: number } }).error?.code,
      -32602,
      `expected -32602 for bad reviewer slug "${badSlug}"`
    );
  }

  // 11e. rate://reviewers/{slug} dynamic resource template happy path, not found, invalid URI & upstream error
  const reviewerTplRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tpl-reviewer-ok',
      method: 'resources/read',
      params: { uri: 'rate://reviewers/dxomark-lab' },
    }),
    parityOpts
  );
  assert.equal(reviewerTplRes.status, 200);
  const reviewerTplJson = (await reviewerTplRes.json()) as {
    result: {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
  };
  const reviewerTplMd = reviewerTplJson.result.contents[0]!.text;
  assert.equal(
    reviewerTplJson.result.contents[0]!.uri,
    'rate://reviewers/dxomark-lab'
  );
  assert.equal(reviewerTplJson.result.contents[0]!.mimeType, 'text/markdown');
  assert.ok(reviewerTplMd.includes('DXOMARK Lab'));
  assert.ok(reviewerTplMd.includes('★ 4.3/5'));
  assert.equal(reviewerTplMd.includes('8.6'), false);
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(reviewerTplMd), false);
  assert.equal(/[\u2013\u2014]/.test(reviewerTplMd), false);

  const missingReviewerTplRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tpl-reviewer-missing',
      method: 'resources/read',
      params: { uri: 'rate://reviewers/not-found-reviewer' },
    }),
    parityOpts
  );
  assert.equal(
    ((await missingReviewerTplRes.json()) as { error?: { code: number } }).error
      ?.code,
    -32002
  );

  for (const invalidRevUri of [
    'rate://reviewers/DXOMARK-Lab',
    'rate://reviewers/bad_slug',
    'rate://reviewers/a/b',
    'rate://reviewers/__proto__',
  ]) {
    const invalidRevRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'tpl-reviewer-bad',
        method: 'resources/read',
        params: { uri: invalidRevUri },
      }),
      parityOpts
    );
    assert.equal(
      ((await invalidRevRes.json()) as { error?: { code: number } }).error
        ?.code,
      -32602,
      `expected -32602 for invalid reviewer URI ${invalidRevUri}`
    );
  }

  const throwingReviewerOpts: HandleMcpRequestOptions = {
    ...parityOpts,
    readers: {
      ...parityOpts.readers,
      getPublicReviewerProfile: async () => {
        throw new Error('PGRST301 secret_token=leak-reviewer-template');
      },
    },
  };
  const throwingRevTplRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'tpl-reviewer-throw',
      method: 'resources/read',
      params: { uri: 'rate://reviewers/dxomark-lab' },
    }),
    throwingReviewerOpts
  );
  const throwingRevRaw = await throwingRevTplRes.text();
  assert.equal(throwingRevRaw.includes('PGRST301'), false);
  assert.equal(throwingRevRaw.includes('secret_token'), false);
  assert.equal(
    (JSON.parse(throwingRevRaw) as { error?: { code: number } }).error?.code,
    -32603
  );

  // 11f. Review hardening: bank-savings PCT currency (min_price_vnd=null), control-char brand -> null,
  // throwing product getter skipped, item grouping + canonical item slugs, and negative reviewer weights -> null
  const savingsProduct = makeMasterProduct({
    id: 'savings-1',
    slug: 'vietcombank-12m-savings',
    name: 'Vietcombank 12M Online Savings',
    brand: 'Vietcombank',
    category_id: 'cat-bank-savings',
    min_price: 5.8,
    max_price: 6.2,
    metadata: { category_slug: 'bank-savings', currency: 'PCT' },
  });
  const throwingProduct = {
    id: 'bad-prod',
    slug: 'bad-prod',
    name: 'Bad Prod',
  } as Record<string, unknown>;
  Object.defineProperty(throwingProduct, 'specifications', {
    enumerable: true,
    get() {
      throw new Error('boom-spec-getter');
    },
  });
  const negativeWeightReviewer: PublicReviewerProfile = {
    ...sampleReviewerProfile,
    reviewWeightVerified: -2,
    reviewWeightStandard: 0,
    expertSource: {
      ...sampleReviewerProfile.expertSource!,
      labWeightMultiplier: -1.5,
    },
    recentExpertScores: [
      {
        ...sampleReviewerProfile.recentExpertScores[0]!,
        sourceUrl: 'javascript:alert(1)',
      },
    ],
  };

  const hardenedParityOpts: HandleMcpRequestOptions = {
    ...parityOpts,
    readers: {
      ...parityOpts.readers,
      getCachedMasterProducts: async () => [
        throwingProduct as unknown as MasterProduct,
        savingsProduct,
      ],
      groupCatalogRowsByItem: async (rows) => [...rows],
      getItemSlugsFor: async () => ({
        'vietcombank-12m-savings': 'vietcombank-savings-canonical',
      }),
      getPublicReviewerProfile: async () => negativeWeightReviewer,
    },
  };

  const savingsLbRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'lb-savings-hardened',
      method: 'tools/call',
      params: {
        name: 'get_category_leaderboard',
        arguments: {
          category: 'bank-savings',
          brand: '\u0007',
          limit: 5,
        },
      },
    }),
    hardenedParityOpts
  );
  assert.equal(savingsLbRes.status, 200);
  const savingsLbJson = (await savingsLbRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        brand: string | null;
        items: Array<{
          slug: string;
          currency: string;
          min_price: number | null;
          min_price_vnd: number | null;
          canonical_citation_url: string;
        }>;
      };
    };
  };
  assert.equal(savingsLbJson.result.structuredContent.ok, true);
  assert.equal(savingsLbJson.result.structuredContent.brand, null);
  assert.equal(savingsLbJson.result.structuredContent.items.length, 1);
  assert.equal(
    savingsLbJson.result.structuredContent.items[0]!.currency,
    'PCT'
  );
  assert.equal(savingsLbJson.result.structuredContent.items[0]!.min_price, 5.8);
  assert.equal(
    savingsLbJson.result.structuredContent.items[0]!.min_price_vnd,
    null
  );
  assert.equal(
    savingsLbJson.result.structuredContent.items[0]!.canonical_citation_url,
    'https://rate.vn/bank-savings/vietcombank-savings-canonical'
  );

  const negWeightRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'rev-neg-weights',
      method: 'tools/call',
      params: {
        name: 'get_reviewer_profile',
        arguments: { slug: 'dxomark-lab' },
      },
    }),
    hardenedParityOpts
  );
  const negWeightJson = (await negWeightRes.json()) as {
    result: {
      structuredContent: {
        reviewer: {
          review_weight_verified: number | null;
          review_weight_standard: number | null;
          expert_source: { lab_weight_multiplier: number | null } | null;
          recent_expert_scores: Array<{ source_url: string | null }>;
        };
      };
    };
  };
  assert.equal(
    negWeightJson.result.structuredContent.reviewer.review_weight_verified,
    null
  );
  assert.equal(
    negWeightJson.result.structuredContent.reviewer.review_weight_standard,
    null
  );
  assert.equal(
    negWeightJson.result.structuredContent.reviewer.expert_source
      ?.lab_weight_multiplier,
    null
  );
  assert.equal(
    negWeightJson.result.structuredContent.reviewer.recent_expert_scores[0]
      ?.source_url,
    null
  );

  // 12. Regression (#6831): search_verified_businesses reports real DB freshness
  //     timestamps in root observed_at and X-Rate-Data-Freshness instead of nowIso().
  const historicalBizUpdatedAt = '2026-08-15T06:00:00.000Z';
  const olderBizUpdatedAt = '2026-07-01T00:00:00.000Z';
  const verifiedOnlyBizAt = '2026-09-20T12:00:00.000Z';
  const slicedOutNewerBizAt = '2026-12-01T00:00:00.000Z';

  const makeFreshnessOpts = (
    businesses: PublicBusinessProfile[]
  ): HandleMcpRequestOptions => ({
    ...opts,
    readers: {
      ...readers,
      nowIso: () => FIXED_NOW_ISO,
      listPublicBusinesses: async () => ({
        businesses,
        total: businesses.length,
      }),
    },
  });

  // 12a. Historical updated_at vs newer nowIso()
  const singleHistRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'biz-freshness-single-historical',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { limit: 5 },
      },
    }),
    makeFreshnessOpts([
      makePublicBusiness({
        id: 'biz-hist-1',
        slug: 'hist-shop-one',
        updated_at: historicalBizUpdatedAt,
        verified_at: '2026-06-01T00:00:00.000Z',
      }),
    ])
  );
  assert.equal(singleHistRes.status, 200);
  assert.equal(
    singleHistRes.headers.get('X-Rate-Data-Freshness'),
    historicalBizUpdatedAt
  );
  const singleHistData = (
    (await singleHistRes.json()) as {
      result: {
        structuredContent: {
          observed_at: string;
          freshness_source?: string;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(singleHistData.observed_at, historicalBizUpdatedAt);
  assert.notEqual(singleHistData.observed_at, FIXED_NOW_ISO);
  assert.equal('freshness_source' in singleHistData, false);

  // 12b. Mixed real timestamps (updated_at, verified_at-only), missing timestamp,
  //      and a newer business sliced out beyond limit.
  const mixedFreshnessRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'biz-freshness-mixed-bounded',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { limit: 4 },
      },
    }),
    makeFreshnessOpts([
      makePublicBusiness({
        id: 'biz-older',
        slug: 'older-shop',
        updated_at: olderBizUpdatedAt,
        verified_at: '2026-05-01T00:00:00.000Z',
      }),
      makePublicBusiness({
        id: 'biz-hist-2',
        slug: 'hist-shop-two',
        updated_at: historicalBizUpdatedAt,
        verified_at: '2026-06-01T00:00:00.000Z',
      }),
      makePublicBusiness({
        id: 'biz-verified-only',
        slug: 'verified-only-shop',
        updated_at: undefined,
        verified_at: verifiedOnlyBizAt,
      }),
      makePublicBusiness({
        id: 'biz-no-ts',
        slug: 'no-timestamp-shop',
        updated_at: null as unknown as string,
        verified_at: null,
      }),
      makePublicBusiness({
        id: 'biz-sliced-out',
        slug: 'sliced-out-newer-shop',
        updated_at: slicedOutNewerBizAt,
        verified_at: slicedOutNewerBizAt,
      }),
    ])
  );
  assert.equal(mixedFreshnessRes.status, 200);
  assert.equal(
    mixedFreshnessRes.headers.get('X-Rate-Data-Freshness'),
    verifiedOnlyBizAt
  );
  const mixedFreshnessData = (
    (await mixedFreshnessRes.json()) as {
      result: {
        structuredContent: {
          observed_at: string;
          freshness_source?: string;
          businesses: Array<{
            slug: string;
            observed_at: string;
            freshness_source?: string;
          }>;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(mixedFreshnessData.observed_at, verifiedOnlyBizAt);
  assert.equal('freshness_source' in mixedFreshnessData, false);
  const noTsBiz = mixedFreshnessData.businesses.find(
    (b) => b.slug === 'no-timestamp-shop'
  );
  assert.ok(noTsBiz);
  assert.equal(noTsBiz.observed_at, FIXED_NOW_ISO);
  assert.equal(noTsBiz.freshness_source, 'cache_snapshot');

  // 12c. Empty results fall back cleanly with freshness_source: 'cache_snapshot'
  const emptyBizRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'biz-freshness-empty',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { limit: 5 },
      },
    }),
    makeFreshnessOpts([])
  );
  assert.equal(emptyBizRes.status, 200);
  assert.equal(emptyBizRes.headers.get('X-Rate-Data-Freshness'), 'unknown');
  const emptyBizData = (
    (await emptyBizRes.json()) as {
      result: {
        structuredContent: {
          count: number;
          observed_at: string;
          freshness_source?: string;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(emptyBizData.count, 0);
  assert.equal(emptyBizData.observed_at, FIXED_NOW_ISO);
  assert.equal(emptyBizData.freshness_source, 'cache_snapshot');

  // 12d. All returned businesses lacking valid DB timestamps fall back cleanly
  const noDbTsRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'biz-freshness-no-db-ts',
      method: 'tools/call',
      params: {
        name: 'search_verified_businesses',
        arguments: { limit: 5 },
      },
    }),
    makeFreshnessOpts([
      makePublicBusiness({
        id: 'biz-invalid-ts',
        slug: 'invalid-ts-shop',
        updated_at: 'not-a-valid-date',
        verified_at: null,
      }),
    ])
  );
  assert.equal(noDbTsRes.status, 200);
  assert.equal(noDbTsRes.headers.get('X-Rate-Data-Freshness'), 'unknown');
  const noDbTsData = (
    (await noDbTsRes.json()) as {
      result: {
        structuredContent: {
          observed_at: string;
          freshness_source?: string;
          businesses: Array<{ observed_at: string; freshness_source?: string }>;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(noDbTsData.observed_at, FIXED_NOW_ISO);
  assert.equal(noDbTsData.freshness_source, 'cache_snapshot');
  assert.equal(noDbTsData.businesses[0]!.freshness_source, 'cache_snapshot');

  console.warn(
    '✅ mcp-templates-business-tools suite passed (#3769, #3803, #3859)'
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
