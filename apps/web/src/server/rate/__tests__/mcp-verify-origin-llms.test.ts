import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NextRequest } from 'next/server';
import { ItemModelUnavailableError } from '@/lib/rate-api';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  type MasterProduct,
} from '@/lib/rate-domain';
import {
  computeGtinCheckDigit,
  type GtinCatalogLookupResult,
  type ProductCertificationRecord,
  type ProductIdentifierRecord,
  type ProductOriginProfile,
} from '@/lib/product-origin-profile';
import type { ProductAttestationSummary } from '@/lib/product-origin-verify-client';
import {
  renderInspectMarkdown,
  renderProductMarkdown,
} from '@/lib/markdown-view';
import { normalizeMcpToolTag } from '../agent-telemetry';
import {
  MCP_SUPPORTED_CATEGORY_COUNT,
  MCP_TOOL_DEFINITIONS,
  VerifyProductOriginInputSchema,
  buildRateApiCatalogLinkset,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  defaultLookupOriginByMpnOrCode,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';

const FIXED_NOW_ISO = '2026-12-20T07:00:00.000Z';
const TEN_SCALE_FORBIDDEN_RE =
  /(?:\d+(?:\.\d+)?\s*\/\s*10\b|\bout of 10\b|\bthang (?:điểm )?10\b)/i;
const DASH_FORBIDDEN_RE = /[\u2013\u2014]/;

function makeValidEan13(first12: string): string {
  const check = computeGtinCheckDigit(first12);
  assert.notEqual(check, null, `invalid EAN-13 prefix ${first12}`);
  return `${first12}${check}`;
}

function makeValidGtin14(first13: string): string {
  const check = computeGtinCheckDigit(first13);
  assert.notEqual(check, null, `invalid GTIN-14 prefix ${first13}`);
  return `${first13}${check}`;
}

const VALID_VN_EAN13 = makeValidEan13('893850597419');
const VALID_UNMATCHED_JP_EAN13 = makeValidEan13('490123456789');
const VALID_GTIN14 = makeValidGtin14('1893850597419');
const VALID_VN_EAN8 = `8934588${computeGtinCheckDigit('8934588')}`;
const VALID_PADDED_VN_EAN8_GTIN14 = VALID_VN_EAN8.padStart(14, '0');
const SAMPLE_UID =
  '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
const SAMPLE_TX =
  '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;
const SAMPLE_SCHEMA_UID =
  '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' as const;
const SAMPLE_HASH =
  '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' as const;

const SAMPLE_PRODUCT: MasterProduct = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'apple-iphone-16-pro-max-256gb',
  name: 'iPhone 16 Pro Max 256GB',
  brand: 'Apple',
  category_id: 'cat-smartphones',
  category_slug: 'smartphones',
  status: 'published',
  rating_score: 4.7,
  user_rating_weighted: 4.7,
  average_rating: 4.7,
  expert_rating: 9.2,
  total_reviews: 420,
  authentic_review_count: 380,
  min_price: 29_990_000,
  max_price: 34_990_000,
  merchant_count: 12,
  created_at: FIXED_NOW_ISO,
  updated_at: FIXED_NOW_ISO,
} as unknown as MasterProduct;

const SAMPLE_GTIN_IDENTIFIER: ProductIdentifierRecord = {
  id: '22222222-2222-4222-8222-222222222222',
  masterProductId: SAMPLE_PRODUCT.id,
  itemId: null,
  identifierType: 'ean13',
  identifierValue: VALID_VN_EAN13,
  normalizedValue: VALID_VN_EAN13,
  marketCode: 'VN/A',
  gs1PrefixCountry: 'Vietnam',
  countryOfOrigin: 'CN',
  authorizedDistributor: 'Apple Vietnam LLC',
  provenance: 'brand_official',
  sourceUrl: 'https://www.apple.com/vn/iphone-16-pro/',
  verifiedAt: FIXED_NOW_ISO,
};

const SAMPLE_MPN_IDENTIFIER: ProductIdentifierRecord = {
  id: '33333333-3333-4333-8333-333333333333',
  masterProductId: SAMPLE_PRODUCT.id,
  itemId: null,
  identifierType: 'brand_mpn',
  identifierValue: 'MYX03VN/A',
  normalizedValue: 'MYX03VN/A',
  marketCode: 'VN/A',
  gs1PrefixCountry: null,
  countryOfOrigin: 'CN',
  authorizedDistributor: 'Apple Vietnam LLC',
  provenance: 'brand_official',
  sourceUrl: null,
  verifiedAt: FIXED_NOW_ISO,
};

const SAMPLE_CERT: ProductCertificationRecord = {
  id: '44444444-4444-4444-8444-444444444444',
  masterProductId: SAMPLE_PRODUCT.id,
  itemId: null,
  certType: 'vn_cr_ict',
  certNumber: 'C012345678926AA04A2',
  issuingAuthority: 'VNTA (Ministry of Information and Communications)',
  holderName: 'Apple Vietnam LLC',
  holderBusinessId: null,
  issuedAt: '2026-09-01',
  expiresAt: '2029-09-01',
  vietnameseSubLabelRequired: true,
  officialLookupUrl: 'https://vnta.gov.vn',
  verificationStatus: 'authority_matched',
  provenance: 'regulatory_registry',
  notes: 'Public CR ICT compliance certificate',
};

const SAMPLE_ATTESTATION: ProductAttestationSummary = {
  attestationUid: SAMPLE_UID,
  chainId: 7979,
  schemaUid: SAMPLE_SCHEMA_UID,
  evidenceBundleHash: SAMPLE_HASH,
  txHash: SAMPLE_TX,
  verifierTier: 3,
  activeCertCount: 1,
  status: 'active',
  revokedAt: null,
  revocationReason: null,
  supersededByUid: null,
  expiresAt: '2029-09-01T00:00:00.000Z',
};

const SAMPLE_ORIGIN_PROFILE: ProductOriginProfile = {
  identifiers: [SAMPLE_GTIN_IDENTIFIER, SAMPLE_MPN_IDENTIFIER],
  certifications: [SAMPLE_CERT],
  attestation: SAMPLE_ATTESTATION,
  originProfile: null,
  schemaReady: true,
};

function makeBaseReaders(
  overrides: Partial<McpDataReaders> = {}
): McpDataReaders {
  return {
    getCachedMasterProducts: async () => [SAMPLE_PRODUCT],
    getCachedMasterProductBySlug: async (slug) =>
      slug === SAMPLE_PRODUCT.slug ? SAMPLE_PRODUCT : null,
    getCachedMasterProductOffers: async () => [],
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary: async () => ({
      total_analyzed: 0,
      authentic_pct: 0,
      suspicious_pct: 0,
      fake_pct: 0,
      pros: [],
      cons: [],
      ai_summary: null,
    }),
    getCachedMasterProductPriceHistory: async () => ({
      points: [],
      byOffer: {},
      lowestEverPrice: null,
      lowestEverDate: null,
      lowestEverMerchant: null,
      highestEverPrice: null,
      currentMinPrice: null,
      averagePrice: null,
      fakeDiscountCount: 0,
      genuineDealCount: 0,
    }),
    getCachedCompareMasterProducts: async () => [],
    getCachedFilteredReviewCountsByMaster: async () => ({}),
    getCachedInspectProductOrShopUrl: async () =>
      ({
        matched: false,
        matchedType: 'none',
        query: '',
        parsedUrl: null,
        masterProduct: null,
        matchedOffer: null,
        merchant: null,
        offers: [],
      }) as unknown as Awaited<
        ReturnType<McpDataReaders['getCachedInspectProductOrShopUrl']>
      >,
    getCrossPlatformDealRadar: async () =>
      ({
        categoryFilter: 'all',
        deals: [],
        priceSpreads: [],
        totalClustersAnalyzed: 0,
        totalOffersAnalyzed: 0,
        totalMerchantsAnalyzed: 0,
        generatedAt: FIXED_NOW_ISO,
      }) as unknown as Awaited<
        ReturnType<McpDataReaders['getCrossPlatformDealRadar']>
      >,
    lookupMasterProductByGtin: async (
      gtin: string
    ): Promise<GtinCatalogLookupResult> => {
      if (gtin === VALID_VN_EAN13) {
        return {
          matched: true,
          schemaReady: true,
          gtin: VALID_VN_EAN13,
          gtinKind: 'ean13',
          match: {
            masterProductId: SAMPLE_PRODUCT.id,
            slug: SAMPLE_PRODUCT.slug,
            name: SAMPLE_PRODUCT.name,
            brand: SAMPLE_PRODUCT.brand ?? null,
            categorySlug: 'smartphones',
            href: '/smartphones/apple-iphone-16-pro-max-256gb',
            thumbnailUrl: null,
            userRating5: 4.7,
            expertRating5: 4.6,
            totalReviews: 380,
            minPriceVnd: 29_990_000,
            merchantCount: 12,
            matchedIdentifier: SAMPLE_GTIN_IDENTIFIER,
            certifications: [SAMPLE_CERT],
            attestation: SAMPLE_ATTESTATION,
          },
        };
      }
      return {
        matched: false,
        schemaReady: true,
        gtin,
        gtinKind: gtin.length === 14 ? 'gtin14' : 'ean13',
        match: null,
      };
    },
    getProductOriginProfile: async ({ masterProductId }) =>
      masterProductId === SAMPLE_PRODUCT.id
        ? SAMPLE_ORIGIN_PROFILE
        : {
            identifiers: [],
            certifications: [],
            attestation: null,
            originProfile: null,
            schemaReady: true,
          },
    lookupOriginByMpnOrCode: async (code) =>
      code.toUpperCase() === 'MYX03VN/A'
        ? {
            masterProduct: SAMPLE_PRODUCT,
            matchedIdentifier: SAMPLE_MPN_IDENTIFIER,
          }
        : null,
    lookupOriginByAttestationUid: async (uid) =>
      uid === SAMPLE_UID
        ? { attestation: SAMPLE_ATTESTATION, masterProduct: SAMPLE_PRODUCT }
        : null,
    nowIso: () => FIXED_NOW_ISO,
    ...overrides,
  };
}

async function callVerifyOrigin(
  args: Record<string, unknown>,
  readersOverrides: Partial<McpDataReaders> = {}
) {
  const req = new NextRequest('https://mcp.rate.vn', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-forwarded-for': '203.0.113.45',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'origin-test',
      method: 'tools/call',
      params: {
        name: 'verify_product_origin',
        arguments: args,
      },
    }),
  });
  const res = await handleMcpHttpPost(req, {
    readers: makeBaseReaders(readersOverrides),
    rateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 100,
    }),
  });
  return {
    status: res.status,
    json: (await res.json()) as {
      result?: {
        isError?: boolean;
        structuredContent: Record<string, unknown>;
        content: Array<{ type: string; text: string }>;
      };
      error?: { code: number; message: string };
    },
  };
}

describe('DOS/Rate#4503: verify_product_origin MCP tool, canonical llms.txt & Markdown Origin Truth Cards', () => {
  test('registers verify_product_origin with read-only annotations and telemetry tag', () => {
    const def = MCP_TOOL_DEFINITIONS.find(
      (t) => t.name === 'verify_product_origin'
    );
    assert.ok(def, 'verify_product_origin must be registered');
    assert.deepEqual(def.annotations, {
      title: 'Verify Product Origin, Barcode & Certifications',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.equal(
      normalizeMcpToolTag('verify_product_origin', 'tools/call'),
      'verify_product_origin'
    );
  });

  test('verify_product_origin returns full verified origin, GS1 country, certs, DOS Chain attestation, and 5-star ratings for matched GTIN', async () => {
    const { status, json } = await callVerifyOrigin({
      code: VALID_VN_EAN13,
      locale: 'en',
    });
    assert.equal(status, 200);
    assert.equal(json.result?.isError, undefined);
    const data = json.result!.structuredContent;
    assert.equal(data.ok, true);
    assert.equal(data.found, true);
    assert.equal(data.lookup_kind, 'gtin');
    assert.equal(data.gtin, VALID_VN_EAN13);
    assert.equal(data.origin_country, 'CN');
    assert.equal(data.origin_status, 'resolved');
    assert.equal(data.brand_mpn, 'MYX03VN/A');
    assert.equal(
      data.canonical_citation_url,
      'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
    );
    assert.equal(typeof data.attribution_hint, 'string');
    assert.ok(
      (data.attribution_hint as string).includes(
        'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
      )
    );

    const gs1 = data.gs1_country as Record<string, unknown>;
    assert.equal(gs1.prefix, '893');
    assert.equal(gs1.country_code, 'VN');
    assert.match(String(gs1.note), /separate from physical manufacturing/i);

    const product = data.product as Record<string, unknown>;
    assert.equal(product.slug, 'apple-iphone-16-pro-max-256gb');
    assert.equal(product.user_rating_5, 4.7);
    assert.equal(product.expert_rating_5, 4.6);

    const certs = data.regulatory_certifications as Array<
      Record<string, unknown>
    >;
    assert.equal(certs.length, 1);
    assert.equal(certs[0]!.cert_type, 'vn_cr_ict');
    assert.equal(certs[0]!.cert_number, 'C012345678926AA04A2');

    const att = data.dos_chain_attestation as Record<string, unknown>;
    assert.equal(att.attestation_uid, SAMPLE_UID);
    assert.equal(att.status, 'active');
    assert.equal(
      att.evidence_url,
      `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=mainnet`
    );

    const serialized = JSON.stringify(data);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(serialized), false);
    assert.equal(DASH_FORBIDDEN_RE.test(serialized), false);
  });

  test('verify_product_origin decodes GS1 prefix and returns /inspect?tab=origin&q=... when valid GTIN or GTIN-14 has no catalog row', async () => {
    const eanRes = await callVerifyOrigin({ code: VALID_UNMATCHED_JP_EAN13 });
    assert.equal(eanRes.status, 200);
    assert.equal(eanRes.json.result?.isError, undefined);
    const eanData = eanRes.json.result!.structuredContent;
    assert.equal(eanData.ok, true);
    assert.equal(eanData.found, false);
    assert.equal(eanData.gtin, VALID_UNMATCHED_JP_EAN13);
    assert.equal(eanData.origin_country, null);
    assert.equal(eanData.origin_status, 'unknown');
    assert.equal(
      eanData.canonical_citation_url,
      `https://rate.vn/inspect?tab=origin&q=${VALID_UNMATCHED_JP_EAN13}`
    );
    assert.equal(
      (eanData.gs1_country as Record<string, unknown>).country_code,
      'JP'
    );

    const gtin14Res = await callVerifyOrigin({ code: VALID_GTIN14 });
    const gtin14Data = gtin14Res.json.result!.structuredContent;
    assert.equal(gtin14Data.ok, true);
    assert.equal(gtin14Data.found, false);
    assert.equal(gtin14Data.gtin_kind, 'gtin14');
    assert.equal(
      (gtin14Data.gs1_country as Record<string, unknown>).country_code,
      'VN'
    );

    // Zero-padded EAN-8 represented as 14-digit GTIN must decode underlying 893 VN prefix
    const paddedEan8Res = await callVerifyOrigin({
      code: VALID_PADDED_VN_EAN8_GTIN14,
    });
    const paddedEan8Data = paddedEan8Res.json.result!.structuredContent;
    assert.equal(paddedEan8Data.ok, true);
    assert.equal(paddedEan8Data.found, false);
    assert.equal(
      (paddedEan8Data.gs1_country as Record<string, unknown>).country_code,
      'VN'
    );
    assert.equal(
      (paddedEan8Data.gs1_country as Record<string, unknown>).prefix,
      '893'
    );
  });

  test('verify_product_origin GTIN branch falls back to match.originProfile and match.displayOrigin when getProductOriginProfile returns null or empty (DOS/Rate#4726)', async () => {
    const identifierWithoutOrigin: ProductIdentifierRecord = {
      ...SAMPLE_GTIN_IDENTIFIER,
      countryOfOrigin: null,
      provenance: 'open_catalog',
    };

    // Case 1: loadedProfile throws missing-schema error (degrades to null), match.displayOrigin is present (conflicted) -> prefers match.displayOrigin
    const conflictedFallbackRes = await callVerifyOrigin(
      { code: VALID_VN_EAN13 },
      {
        lookupMasterProductByGtin: async () => ({
          matched: true,
          schemaReady: true,
          gtin: VALID_VN_EAN13,
          gtinKind: 'ean13',
          match: {
            masterProductId: SAMPLE_PRODUCT.id,
            slug: SAMPLE_PRODUCT.slug,
            name: SAMPLE_PRODUCT.name,
            brand: SAMPLE_PRODUCT.brand ?? null,
            categorySlug: 'smartphones',
            href: '/smartphones/apple-iphone-16-pro-max-256gb',
            thumbnailUrl: null,
            userRating5: 4.7,
            expertRating5: 4.6,
            totalReviews: 380,
            minPriceVnd: 29_990_000,
            merchantCount: 12,
            matchedIdentifier: SAMPLE_GTIN_IDENTIFIER,
            certifications: [SAMPLE_CERT],
            attestation: SAMPLE_ATTESTATION,
            originProfile: {
              masterProductId: SAMPLE_PRODUCT.id,
              countryOfOrigin: null,
              originStatus: 'conflicted',
              conflictingCountries: ['CN', 'VN'],
              provenance: 'open_catalog',
              sourceUrl: null,
              sourceListingCount: 4,
              verifiedAt: FIXED_NOW_ISO,
            },
            displayOrigin: {
              status: 'conflicted',
              countryOfOrigin: null,
              provenance: 'open_catalog',
              source: 'origin_profile',
              sourceUrl: null,
              sourceListingCount: 4,
              verifiedAt: FIXED_NOW_ISO,
              conflictingCountries: ['CN', 'VN'],
            },
          },
        }),
        getProductOriginProfile: async () => {
          throw {
            code: 'PGRST205',
            status: 404,
            message: 'Could not find the table',
          };
        },
      }
    );
    assert.equal(conflictedFallbackRes.status, 200);
    const conflictedData = conflictedFallbackRes.json.result!.structuredContent;
    assert.equal(conflictedData.found, true);
    assert.equal(conflictedData.origin_country, null);
    assert.equal(conflictedData.origin_status, 'conflicted');
    assert.deepEqual(conflictedData.conflicting_countries, ['CN', 'VN']);
    assert.equal(conflictedData.origin_provenance, 'open_catalog');

    // Case 2: loadedProfile returns empty, match.displayOrigin is absent, match.originProfile is resolved -> preserves match.originProfile
    const originProfileFallbackRes = await callVerifyOrigin(
      { code: VALID_VN_EAN13 },
      {
        lookupMasterProductByGtin: async () => ({
          matched: true,
          schemaReady: true,
          gtin: VALID_VN_EAN13,
          gtinKind: 'ean13',
          match: {
            masterProductId: SAMPLE_PRODUCT.id,
            slug: SAMPLE_PRODUCT.slug,
            name: SAMPLE_PRODUCT.name,
            brand: SAMPLE_PRODUCT.brand ?? null,
            categorySlug: 'smartphones',
            href: '/smartphones/apple-iphone-16-pro-max-256gb',
            thumbnailUrl: null,
            userRating5: 4.7,
            expertRating5: 4.6,
            totalReviews: 380,
            minPriceVnd: 29_990_000,
            merchantCount: 12,
            matchedIdentifier: identifierWithoutOrigin,
            certifications: [SAMPLE_CERT],
            attestation: SAMPLE_ATTESTATION,
            originProfile: {
              masterProductId: SAMPLE_PRODUCT.id,
              countryOfOrigin: 'VN',
              originStatus: 'resolved',
              conflictingCountries: [],
              provenance: 'open_catalog',
              sourceUrl: 'https://example.com/listing',
              sourceListingCount: 3,
              verifiedAt: FIXED_NOW_ISO,
            },
            displayOrigin: null,
          },
        }),
        getProductOriginProfile: async () => ({
          identifiers: [],
          certifications: [],
          attestation: null,
          originProfile: null,
          schemaReady: false,
        }),
      }
    );
    assert.equal(originProfileFallbackRes.status, 200);
    const originProfileData =
      originProfileFallbackRes.json.result!.structuredContent;
    assert.equal(originProfileData.found, true);
    assert.equal(originProfileData.origin_country, 'VN');
    assert.equal(originProfileData.origin_status, 'resolved');
    assert.equal(originProfileData.origin_provenance, 'open_catalog');

    // Case 3: loadedProfile has only countryless identifiers and no originProfile, while match.displayOrigin carries live authoritative origin -> preserves match.displayOrigin
    const partialProfileRes = await callVerifyOrigin(
      { code: VALID_VN_EAN13 },
      {
        lookupMasterProductByGtin: async () => ({
          matched: true,
          schemaReady: true,
          gtin: VALID_VN_EAN13,
          gtinKind: 'ean13',
          match: {
            masterProductId: SAMPLE_PRODUCT.id,
            slug: SAMPLE_PRODUCT.slug,
            name: SAMPLE_PRODUCT.name,
            brand: SAMPLE_PRODUCT.brand ?? null,
            categorySlug: 'smartphones',
            href: '/smartphones/apple-iphone-16-pro-max-256gb',
            thumbnailUrl: null,
            userRating5: 4.7,
            expertRating5: 4.6,
            totalReviews: 380,
            minPriceVnd: 29_990_000,
            merchantCount: 12,
            matchedIdentifier: identifierWithoutOrigin,
            certifications: [SAMPLE_CERT],
            attestation: SAMPLE_ATTESTATION,
            originProfile: {
              masterProductId: SAMPLE_PRODUCT.id,
              countryOfOrigin: 'VN',
              originStatus: 'resolved',
              conflictingCountries: [],
              provenance: 'open_catalog',
              sourceUrl: 'https://example.com/listing',
              sourceListingCount: 3,
              verifiedAt: FIXED_NOW_ISO,
            },
            displayOrigin: {
              status: 'resolved',
              countryOfOrigin: 'CN',
              provenance: 'brand_official',
              source: 'identifier',
              sourceUrl: 'https://www.apple.com/vn/iphone-16-pro/',
              sourceListingCount: null,
              verifiedAt: FIXED_NOW_ISO,
              conflictingCountries: [],
            },
          },
        }),
        getProductOriginProfile: async () => ({
          identifiers: [identifierWithoutOrigin],
          certifications: [],
          attestation: null,
          originProfile: null,
          schemaReady: true,
        }),
      }
    );
    assert.equal(partialProfileRes.status, 200);
    const partialProfileData = partialProfileRes.json.result!.structuredContent;
    assert.equal(partialProfileData.found, true);
    assert.equal(partialProfileData.origin_country, 'CN');
    assert.equal(partialProfileData.origin_status, 'resolved');
    assert.equal(partialProfileData.origin_provenance, 'brand_official');
  });

  test('verify_product_origin resolves by product_slug, brand MPN, and DOS Chain origin_uid, and fails closed on conflicted origin', async () => {
    const slugRes = await callVerifyOrigin({
      code: 'apple-iphone-16-pro-max-256gb',
      locale: 'vi',
    });
    const slugData = slugRes.json.result!.structuredContent;
    assert.equal(slugData.found, true);
    assert.equal(slugData.lookup_kind, 'product_slug');
    assert.equal(slugData.origin_country, 'CN');

    const mpnRes = await callVerifyOrigin({ code: 'MYX03VN/A' });
    const mpnData = mpnRes.json.result!.structuredContent;
    assert.equal(mpnData.found, true);
    assert.equal(mpnData.lookup_kind, 'brand_mpn');
    assert.equal(mpnData.brand_mpn, 'MYX03VN/A');

    const uidRes = await callVerifyOrigin({ code: SAMPLE_UID });
    const uidData = uidRes.json.result!.structuredContent;
    assert.equal(uidData.found, true);
    assert.equal(uidData.lookup_kind, 'origin_uid');
    assert.equal(
      (uidData.dos_chain_attestation as Record<string, unknown>)
        .attestation_uid,
      SAMPLE_UID
    );

    // Fail-closed: unpublished/unlinked attestation UID must not leak attestation hashes
    const unpubUidRes = await callVerifyOrigin(
      { code: SAMPLE_UID },
      {
        lookupOriginByAttestationUid: async () => ({
          attestation: SAMPLE_ATTESTATION,
          masterProduct: null,
        }),
      }
    );
    const unpubUidData = unpubUidRes.json.result!.structuredContent;
    assert.equal(unpubUidData.found, false);
    assert.equal(unpubUidData.dos_chain_attestation, null);

    // Fail-closed: unknown chainId must drop attestation rather than defaulting to mainnet
    const badChainRes = await callVerifyOrigin(
      { code: 'apple-iphone-16-pro-max-256gb' },
      {
        getProductOriginProfile: async () => ({
          ...SAMPLE_ORIGIN_PROFILE,
          attestation: {
            ...SAMPLE_ATTESTATION,
            chainId: 9999 as unknown as 7979,
          },
        }),
      }
    );
    const badChainData = badChainRes.json.result!.structuredContent;
    assert.equal(badChainData.found, true);
    assert.equal(badChainData.dos_chain_attestation, null);

    // Fail-closed: origin_uid lookup with unrecognized chainId returns found: false rather than another attestation
    const badUidChainRes = await callVerifyOrigin(
      { code: SAMPLE_UID },
      {
        lookupOriginByAttestationUid: async () => ({
          attestation: {
            ...SAMPLE_ATTESTATION,
            chainId: 9999 as unknown as 7979,
          },
          masterProduct: SAMPLE_PRODUCT,
        }),
      }
    );
    const badUidChainData = badUidChainRes.json.result!.structuredContent;
    assert.equal(badUidChainData.found, false);
    assert.equal(badUidChainData.dos_chain_attestation, null);

    // Fail-closed: ambiguous code matching multiple products returns AMBIGUOUS_ORIGIN_CODE error
    const ambiguousRes = await callVerifyOrigin(
      { code: 'VN/A' },
      {
        lookupOriginByMpnOrCode: async () => ({
          ambiguous: true,
          matchCount: 4,
        }),
      }
    );
    assert.equal(ambiguousRes.json.result?.isError, true);
    assert.equal(
      ambiguousRes.json.result?.structuredContent.code,
      'AMBIGUOUS_ORIGIN_CODE'
    );

    const conflictedRes = await callVerifyOrigin(
      { code: 'apple-iphone-16-pro-max-256gb' },
      {
        getProductOriginProfile: async () => ({
          identifiers: [],
          certifications: [],
          attestation: null,
          originProfile: {
            masterProductId: SAMPLE_PRODUCT.id,
            countryOfOrigin: null,
            originStatus: 'conflicted',
            conflictingCountries: ['CN', 'VN'],
            provenance: 'open_catalog',
            sourceUrl: null,
            sourceListingCount: 4,
            verifiedAt: FIXED_NOW_ISO,
          },
          schemaReady: true,
        }),
      }
    );
    const conflictedData = conflictedRes.json.result!.structuredContent;
    assert.equal(conflictedData.found, true);
    assert.equal(conflictedData.origin_country, null);
    assert.equal(conflictedData.origin_status, 'conflicted');
    assert.deepEqual(conflictedData.conflicting_countries, ['CN', 'VN']);
  });

  test('verify_product_origin enforces strict Zero-PII rejection without touching DB readers and rejects invalid inputs', async () => {
    let dbTouched = false;
    const guardReaders: Partial<McpDataReaders> = {
      lookupMasterProductByGtin: async () => {
        dbTouched = true;
        return null;
      },
      getCachedMasterProductBySlug: async () => {
        dbTouched = true;
        return null;
      },
      lookupOriginByMpnOrCode: async () => {
        dbTouched = true;
        return null;
      },
      lookupOriginByAttestationUid: async () => {
        dbTouched = true;
        return null;
      },
    };

    for (const piiInput of [
      '356938035643809',
      '3569380356438091',
      '356938.035643809',
      '356938/035643809',
      'IMEI: 356938035643809',
      'SN: C02XYZ12345',
      'S/N: ABC-123456',
      'buyer@example.com',
      '+84901234567',
      'INVOICE: INV-2026-001',
    ]) {
      const { status, json } = await callVerifyOrigin(
        { code: piiInput },
        guardReaders
      );
      assert.equal(status, 200);
      assert.equal(
        json.result?.isError,
        true,
        `expected Zero-PII error for "${piiInput}"`
      );
      assert.equal(
        json.result?.structuredContent.code,
        'PII_IDENTIFIER_REJECTED',
        `expected PII_IDENTIFIER_REJECTED for "${piiInput}"`
      );
      assert.equal(
        json.result?.structuredContent.canonical_citation_url,
        'https://rate.vn/inspect'
      );
    }
    assert.equal(dbTouched, false, 'Zero-PII rejection must not query DB');

    // Invalid GTIN checksum
    const badCheckRes = await callVerifyOrigin({
      code: `${VALID_VN_EAN13.slice(0, 12)}${(Number(VALID_VN_EAN13[12]) + 1) % 10}`,
    });
    assert.equal(badCheckRes.json.result?.isError, true);
    assert.equal(
      badCheckRes.json.result?.structuredContent.code,
      'INVALID_GTIN'
    );

    // Schema-level rejections (-32602)
    for (const badCode of [
      '',
      '   ',
      '__proto__',
      'constructor',
      'a'.repeat(121),
    ]) {
      const { json } = await callVerifyOrigin({ code: badCode });
      assert.equal(
        json.error?.code,
        -32602,
        `expected -32602 for invalid code "${badCode.slice(0, 20)}"`
      );
    }
  });

  test('llms.txt, llms-full.txt, and api-catalog advertise canonical URLs, When to Use Rate, and all 38 categories', () => {
    const llmsTxt = buildRateLlmsTxt();
    const llmsFullTxt = buildRateLlmsFullTxt();
    const catalog = buildRateApiCatalogLinkset();

    assert.ok(
      Buffer.byteLength(llmsTxt, 'utf8') <= 20 * 1024,
      `llms.txt must stay <= 20 KB (got ${Buffer.byteLength(llmsTxt, 'utf8')})`
    );
    assert.ok(
      Buffer.byteLength(llmsFullTxt, 'utf8') <= 29 * 1024,
      `llms-full.txt must stay <= 29 KB headroom guard (got ${Buffer.byteLength(llmsFullTxt, 'utf8')})`
    );

    for (const doc of [llmsTxt, llmsFullTxt]) {
      assert.equal(DASH_FORBIDDEN_RE.test(doc), false);
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(doc), false);
      for (const required of [
        'https://mcp.rate.vn',
        'https://rate.vn/mcp',
        'https://rate.vn/api/mcp',
        'https://api.rate.vn/v1/openapi.json',
        'https://rate.vn/.well-known/mcp/server-card.json',
        'https://rate.vn/.well-known/mcp.json',
        'verify_product_origin',
        '★ X.X/5',
      ]) {
        assert.ok(doc.includes(required), `missing "${required}"`);
      }
      assert.equal(MCP_SUPPORTED_CATEGORY_COUNT, 38);
      for (const catSlug of ALL_CANONICAL_CATEGORY_SLUGS) {
        assert.ok(
          doc.includes(`https://rate.vn/${catSlug}`),
          `missing category link https://rate.vn/${catSlug}`
        );
      }
    }

    assert.ok(
      llmsTxt.includes('https://api.rate.vn/v1/origin-lookup?code=<gtin>')
    );
    assert.ok(
      llmsTxt.includes('https://api.rate.vn/v1/origin-evidence/<uid>.json')
    );
    assert.ok(llmsTxt.includes('https://api.rate.vn/v1/origin-lookup'));
    assert.ok(
      llmsTxt.includes('https://api.rate.vn/v1/origin-evidence/{uid}.json')
    );
    assert.equal(llmsTxt.includes('/api/v1/rate/origin-lookup'), false);
    assert.equal(llmsTxt.includes('/api/v1/rate/origin-evidence'), false);
    assert.ok(llmsFullTxt.includes('https://api.rate.vn/v1/origin-lookup'));
    assert.ok(
      llmsFullTxt.includes('https://api.rate.vn/v1/origin-evidence/{uid}.json')
    );
    assert.equal(llmsFullTxt.includes('/api/v1/rate/origin-lookup'), false);
    assert.equal(llmsFullTxt.includes('/api/v1/rate/origin-evidence'), false);
    assert.ok(
      llmsTxt.includes(
        'https://api.rate.vn/v1/chains/highlands-coffee/branches'
      )
    );
    assert.ok(
      llmsTxt.includes('https://api.rate.vn/v1/chains/{slug}/branches')
    );
    assert.ok(
      llmsFullTxt.includes('https://api.rate.vn/v1/chains/{slug}/branches')
    );
    assert.equal(llmsTxt.includes('/api/v1/rate/chains/'), false);
    assert.equal(llmsFullTxt.includes('/api/v1/rate/chains/'), false);

    assert.ok(llmsTxt.includes('## When to Use Rate'));
    assert.ok(llmsTxt.includes('https://rate.vn/<category>/<slug>'));
    assert.ok(llmsTxt.includes('VN Decree 43'));

    assert.equal(catalog.linkset.length, 3);
    assert.equal(catalog.linkset[0]!.anchor, 'https://api.rate.vn/v1');
    assert.equal(
      catalog.linkset[0]!['service-desc']![0]!.href,
      'https://api.rate.vn/v1/openapi.json'
    );
    assert.equal(catalog.linkset[1]!.anchor, 'https://mcp.rate.vn');
    assert.equal(
      catalog.linkset[1]!['service-desc']![0]!.href,
      'https://rate.vn/.well-known/mcp/server-card.json'
    );
    assert.equal(
      catalog.linkset[1]!['service-doc']![0]!.href,
      'https://rate.vn/mcp'
    );
  });

  test('renderProductMarkdown renders Product Origin & Verification section with fail-closed origin and Zero-PII, and renderInspectMarkdown documents barcode/origin endpoints', () => {
    const mdWithOrigin = renderProductMarkdown({
      locale: 'en',
      observedAt: FIXED_NOW_ISO,
      product: SAMPLE_PRODUCT,
      categorySlug: 'smartphones',
      offers: [],
      originProfile: SAMPLE_ORIGIN_PROFILE,
    });
    assert.equal(DASH_FORBIDDEN_RE.test(mdWithOrigin), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(mdWithOrigin), false);
    assert.ok(mdWithOrigin.includes('## Product Origin & Verification'));
    assert.ok(
      mdWithOrigin.includes(
        '- Country of Origin: CN (Source: `brand_official`)'
      )
    );
    assert.ok(mdWithOrigin.includes(`\`${VALID_VN_EAN13}\``));
    assert.ok(mdWithOrigin.includes('GS1 barcode prefix: Vietnam'));
    assert.ok(mdWithOrigin.includes('`MYX03VN/A`'));
    assert.ok(mdWithOrigin.includes('`vn_cr_ict`: `C012345678926AA04A2`'));
    assert.ok(
      mdWithOrigin.includes(
        `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=mainnet`
      )
    );
    assert.ok(
      mdWithOrigin.includes(
        '- Canonical Citation: https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
      )
    );

    // Fail-closed on conflicted origin + Zero-PII filtering on bad identifier values
    const mdConflicted = renderProductMarkdown({
      locale: 'en',
      observedAt: FIXED_NOW_ISO,
      product: SAMPLE_PRODUCT,
      categorySlug: 'smartphones',
      offers: [],
      originProfile: {
        identifiers: [
          {
            ...SAMPLE_MPN_IDENTIFIER,
            identifierValue: 'owner@example.com',
            normalizedValue: 'owner@example.com',
            countryOfOrigin: null,
          },
        ],
        certifications: [],
        attestation: null,
        originProfile: {
          masterProductId: SAMPLE_PRODUCT.id,
          countryOfOrigin: null,
          originStatus: 'conflicted',
          conflictingCountries: ['CN', 'VN'],
          provenance: 'open_catalog',
          sourceUrl: null,
          sourceListingCount: 3,
          verifiedAt: FIXED_NOW_ISO,
        },
        schemaReady: true,
      },
    });
    assert.equal(mdConflicted.includes('Country of Origin:'), false);
    assert.equal(mdConflicted.includes('owner@example.com'), false);
    assert.equal(
      mdConflicted.includes('## Product Origin & Verification'),
      false
    );

    // Unknown chainId drops attestation and backticks inside inline code spans are stripped
    const mdSanitized = renderProductMarkdown({
      locale: 'en',
      observedAt: FIXED_NOW_ISO,
      product: SAMPLE_PRODUCT,
      categorySlug: 'smartphones',
      offers: [],
      originProfile: {
        identifiers: [
          {
            ...SAMPLE_MPN_IDENTIFIER,
            identifierValue: 'MYX`03VN/A',
            normalizedValue: 'MYX03VN/A',
            countryOfOrigin: null,
          },
        ],
        certifications: [],
        attestation: {
          ...SAMPLE_ATTESTATION,
          chainId: 9999 as unknown as 7979,
        },
        originProfile: null,
        schemaReady: true,
      },
    });
    assert.ok(mdSanitized.includes('- Brand MPN / Market Code: `MYX03VN/A`'));
    assert.equal(mdSanitized.includes('DOS Chain Verification:'), false);

    // Zero-padded EAN-8 GTIN-14 in Markdown decodes to Vietnam (not US/Canada 000)
    const mdPaddedEan8 = renderProductMarkdown({
      locale: 'en',
      observedAt: FIXED_NOW_ISO,
      product: SAMPLE_PRODUCT,
      categorySlug: 'smartphones',
      offers: [],
      originProfile: {
        identifiers: [
          {
            ...SAMPLE_GTIN_IDENTIFIER,
            identifierType: 'gtin14',
            identifierValue: VALID_PADDED_VN_EAN8_GTIN14,
            normalizedValue: VALID_PADDED_VN_EAN8_GTIN14,
            gs1PrefixCountry: null,
            countryOfOrigin: null,
          },
        ],
        certifications: [],
        attestation: null,
        originProfile: null,
        schemaReady: true,
      },
    });
    assert.ok(mdPaddedEan8.includes('GS1 barcode prefix: Vietnam'));

    // Inspect markdown documents barcode/QR/origin verification & canonical MCP/OpenAPI URLs
    const inspectMd = renderInspectMarkdown({
      locale: 'en',
      observedAt: FIXED_NOW_ISO,
      title: 'Rate Inspector',
      subtitle: 'Verify listing URLs, barcodes, and product origin.',
    });
    assert.equal(DASH_FORBIDDEN_RE.test(inspectMd), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(inspectMd), false);
    assert.ok(
      inspectMd.includes('https://api.rate.vn/v1/origin-lookup?code=<gtin>')
    );
    assert.ok(
      inspectMd.includes('https://api.rate.vn/v1/origin-evidence/<uid>.json')
    );
    assert.equal(inspectMd.includes('/api/v1/rate/origin-lookup'), false);
    assert.equal(inspectMd.includes('/api/v1/rate/origin-evidence'), false);
    assert.ok(inspectMd.includes('verify_product_origin'));
    assert.ok(inspectMd.includes('https://mcp.rate.vn'));
    assert.ok(inspectMd.includes('https://api.rate.vn/v1/openapi.json'));
    assert.ok(inspectMd.includes('Zero-PII'));
  });

  test('verify_product_origin degrades gracefully when readByGtin reports missing schema and aligns schema description to brand_mpn/sku (DOS/Rate#4514, #4984)', async () => {
    const { status, json } = await callVerifyOrigin(
      { code: VALID_VN_EAN13, locale: 'en' },
      {
        lookupMasterProductByGtin: async () => {
          throw {
            code: 'PGRST205',
            status: 404,
            message: 'Could not find the table',
          };
        },
      }
    );
    assert.equal(status, 200);
    assert.equal(json.result?.isError, undefined);
    const data = json.result!.structuredContent;
    assert.equal(data.ok, true);
    assert.equal(data.found, false);
    assert.equal(data.lookup_kind, 'gtin');
    assert.equal(data.schema_ready, false);
    assert.equal(data.gtin, VALID_VN_EAN13);
    assert.equal(
      (data.gs1_country as Record<string, unknown>).country_code,
      'VN'
    );
    assert.equal(
      data.canonical_citation_url,
      `https://rate.vn/inspect?tab=origin&q=${VALID_VN_EAN13}`
    );

    const codeDescription =
      VerifyProductOriginInputSchema.shape.code.description ?? '';
    assert.match(codeDescription, /brand MPN or SKU/i);
    assert.doesNotMatch(codeDescription, /MPN\/market code/i);

    const def = MCP_TOOL_DEFINITIONS.find(
      (t) => t.name === 'verify_product_origin'
    );
    assert.ok(def);
    assert.match(def.description, /brand MPN or SKU/i);
  });

  test('defaultLookupOriginByMpnOrCode and verify_product_origin propagate transient DB errors instead of returning false-negative unmatched (DOS/Rate#4898)', async () => {
    type FakeQueryResult = { data: unknown; error: unknown };
    const makeFakeClient = (
      responses: Record<
        string,
        FakeQueryResult | (() => Promise<FakeQueryResult>)
      >
    ) =>
      ({
        from(table: string) {
          const builder: Record<string, unknown> = {
            select() {
              return builder;
            },
            in() {
              return builder;
            },
            eq() {
              return builder;
            },
            order() {
              return builder;
            },
            limit() {
              const res = responses[table] ?? { data: [], error: null };
              return typeof res === 'function' ? res() : Promise.resolve(res);
            },
          };
          return builder;
        },
      }) as unknown as NonNullable<
        Parameters<typeof defaultLookupOriginByMpnOrCode>[1]
      >['client'];

    // 1. Non-schema PostgREST error on product_identifiers must propagate.
    const timeoutErr = {
      code: '57014',
      message: 'canceling statement due to statement timeout',
    };
    await assert.rejects(
      defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeFakeClient({
          product_identifiers: { data: null, error: timeoutErr },
        }),
      }),
      (err: unknown) => err === timeoutErr
    );

    // 2. Non-schema PostgREST error on master_products must propagate.
    const poolErr = {
      code: '53300',
      message: 'too many connections for role',
    };
    await assert.rejects(
      defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeFakeClient({
          product_identifiers: {
            data: [
              {
                id: SAMPLE_MPN_IDENTIFIER.id,
                master_product_id: SAMPLE_PRODUCT.id,
                item_id: null,
                identifier_type: 'brand_mpn',
                identifier_value: 'MYX03VN/A',
                normalized_value: 'MYX03VN/A',
                market_code: 'VN/A',
                gs1_prefix_country: null,
                country_of_origin: 'CN',
                authorized_distributor: 'Apple Vietnam LLC',
                provenance: 'brand_official',
                source_url: null,
                verified_at: FIXED_NOW_ISO,
                created_at: FIXED_NOW_ISO,
              },
            ],
            error: null,
          },
          master_products: { data: null, error: poolErr },
        }),
      }),
      (err: unknown) => err === poolErr
    );

    // 3. Thrown network/transport error must propagate.
    await assert.rejects(
      defaultLookupOriginByMpnOrCode('MYX03VN/A', {
        client: makeFakeClient({
          product_identifiers: async () => {
            throw new Error('ECONNRESET while contacting PostgREST');
          },
        }),
      }),
      /ECONNRESET/
    );

    // 4. Schema-missing errors still degrade to null gracefully.
    for (const schemaErr of [
      {
        code: '42P01',
        message: 'relation "rate.product_identifiers" does not exist',
      },
      {
        code: 'PGRST205',
        message: 'Could not find the table in the schema cache',
      },
    ]) {
      const schemaMissingResult = await defaultLookupOriginByMpnOrCode(
        'MYX03VN/A',
        {
          client: makeFakeClient({
            product_identifiers: { data: null, error: schemaErr },
          }),
        }
      );
      assert.equal(schemaMissingResult, null);
    }

    // 5. Genuine empty lookup still returns null.
    const emptyResult = await defaultLookupOriginByMpnOrCode(
      'UNKNOWN-MPN-4898',
      {
        client: makeFakeClient({
          product_identifiers: { data: [], error: null },
        }),
      }
    );
    assert.equal(emptyResult, null);

    // 6. MCP verify_product_origin surfaces an explicit service error (isError: true, ok: false)
    // when MPN lookup fails transiently instead of returning false-negative found: false.
    for (const mpnCode of ['MYX03VN/A', 'SM-S928B']) {
      const errRes = await callVerifyOrigin(
        { code: mpnCode, locale: 'en' },
        {
          lookupOriginByMpnOrCode: async () => {
            throw new Error('simulated transient PostgREST 57014 outage');
          },
        }
      );
      assert.equal(errRes.status, 200);
      assert.equal(errRes.json.result?.isError, true);
      const errData = errRes.json.result!.structuredContent;
      assert.equal(errData.ok, false);
      assert.equal(errData.found, undefined);
      assert.match(String(errData.error), /Temporary service error/i);
      assert.equal(
        JSON.stringify(errData).includes('57014'),
        false,
        'must not leak internal DB error codes to MCP callers'
      );
    }

    // 7. Genuine MPN not-found in MCP verify_product_origin still returns ok: true, found: false.
    const unmatchedRes = await callVerifyOrigin({
      code: 'UNKNOWN/MPN-4898',
      locale: 'en',
    });
    assert.equal(unmatchedRes.status, 200);
    assert.equal(unmatchedRes.json.result?.isError, undefined);
    const unmatchedData = unmatchedRes.json.result!.structuredContent;
    assert.equal(unmatchedData.ok, true);
    assert.equal(unmatchedData.found, false);
    assert.equal(unmatchedData.lookup_kind, 'brand_mpn');
  });

  test('verify_product_origin propagates transient DB errors on slug and compare-token lookups instead of returning false-negative found: false (DOS/Rate#4908)', async () => {
    // 1. First getCachedMasterProductBySlug(slugLower) outage -> explicit sanitized MCP error
    const firstSlugErrRes = await callVerifyOrigin(
      { code: 'apple-iphone-16-pro-max-256gb', locale: 'en' },
      {
        getCachedMasterProductBySlug: async () => {
          throw new Error('simulated PostgREST 57014 master_products outage');
        },
      }
    );
    assert.equal(firstSlugErrRes.status, 200);
    assert.equal(firstSlugErrRes.json.result?.isError, true);
    const firstSlugErrData = firstSlugErrRes.json.result!.structuredContent;
    assert.equal(firstSlugErrData.ok, false);
    assert.equal(firstSlugErrData.found, undefined);
    assert.match(String(firstSlugErrData.error), /Temporary service error/i);
    assert.equal(JSON.stringify(firstSlugErrData).includes('57014'), false);

    // 2. resolveCompareTokenTarget transient outage -> explicit sanitized MCP error
    const tokenTargetErrRes = await callVerifyOrigin(
      { code: 'apple-iphone-16', locale: 'en' },
      {
        getCachedMasterProductBySlug: async () => null,
        resolveCompareTokenTarget: async () => {
          throw new Error('simulated PostgREST 57014 items outage');
        },
      }
    );
    assert.equal(tokenTargetErrRes.status, 200);
    assert.equal(tokenTargetErrRes.json.result?.isError, true);
    const tokenTargetErrData = tokenTargetErrRes.json.result!.structuredContent;
    assert.equal(tokenTargetErrData.ok, false);
    assert.equal(tokenTargetErrData.found, undefined);
    assert.match(String(tokenTargetErrData.error), /Temporary service error/i);
    assert.equal(JSON.stringify(tokenTargetErrData).includes('57014'), false);

    // 3. Second getCachedMasterProductBySlug(target.variantSlug) outage -> explicit sanitized MCP error
    const secondSlugErrRes = await callVerifyOrigin(
      { code: 'apple-iphone-16', locale: 'en' },
      {
        getCachedMasterProductBySlug: async (slug) => {
          if (slug === 'apple-iphone-16') return null;
          throw new Error('simulated PostgREST 53300 pool exhaustion');
        },
        resolveCompareTokenTarget: async () => ({
          variantSlug: 'apple-iphone-16-256gb',
          itemId: 'item-iphone-16',
        }),
      }
    );
    assert.equal(secondSlugErrRes.status, 200);
    assert.equal(secondSlugErrRes.json.result?.isError, true);
    const secondSlugErrData = secondSlugErrRes.json.result!.structuredContent;
    assert.equal(secondSlugErrData.ok, false);
    assert.equal(secondSlugErrData.found, undefined);
    assert.match(String(secondSlugErrData.error), /Temporary service error/i);
    assert.equal(JSON.stringify(secondSlugErrData).includes('53300'), false);

    // 4. Pre-rollout missing items schema on resolveCompareTokenTarget still fails open cleanly
    for (const schemaErr of [
      new ItemModelUnavailableError('items', {
        code: '42P01',
        message: 'relation "rate.items" does not exist',
      }),
      { code: '42P01', message: 'relation "rate.items" does not exist' },
      { code: 'PGRST205', message: 'Could not find the table' },
    ]) {
      const schemaMissingRes = await callVerifyOrigin(
        { code: 'unknown-slug-4908', locale: 'en' },
        {
          getCachedMasterProductBySlug: async () => null,
          resolveCompareTokenTarget: async () => {
            throw schemaErr;
          },
          lookupOriginByMpnOrCode: async () => null,
        }
      );
      assert.equal(schemaMissingRes.status, 200);
      assert.equal(schemaMissingRes.json.result?.isError, undefined);
      const schemaData = schemaMissingRes.json.result!.structuredContent;
      assert.equal(schemaData.ok, true);
      assert.equal(schemaData.found, false);
    }

    // 5. Genuine unmatched slug still returns ok: true, found: false
    const unmatchedSlugRes = await callVerifyOrigin(
      { code: 'nonexistent-slug-4908', locale: 'en' },
      {
        getCachedMasterProductBySlug: async () => null,
        resolveCompareTokenTarget: async () => ({
          variantSlug: null,
          itemId: null,
        }),
        lookupOriginByMpnOrCode: async () => null,
      }
    );
    assert.equal(unmatchedSlugRes.status, 200);
    assert.equal(unmatchedSlugRes.json.result?.isError, undefined);
    const unmatchedSlugData = unmatchedSlugRes.json.result!.structuredContent;
    assert.equal(unmatchedSlugData.ok, true);
    assert.equal(unmatchedSlugData.found, false);
    assert.equal(unmatchedSlugData.lookup_kind, 'product_slug');
  });
});
